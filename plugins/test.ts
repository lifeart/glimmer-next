// https://astexplorer.net/#/gist/c2f0f7e4bf505471c94027c580af8329/c67119639ba9e8fd61a141e8e2f4cbb6f3a31de9
// https://astexplorer.net/#/gist/4e3b4c288e176bb7ce657f9dea95f052/8dcabe8144c7dc337d21e8c771413db30ca5d397
import { preprocess, type ASTv1 } from '@glimmer/syntax';
import {
  type PluginItem,
  transformSync,
  transformAsync,
  type BabelFileResult,
} from '@babel/core';
import { createRequire } from 'node:module';
import { Preprocessor } from 'content-tag';
import { processTemplate, type ResolvedHBS } from './babel';
import {
  compile,
  formatErrorForDisplay,
  generateSourceMap,
  type HostFeature,
  type MappingTreeNode,
  type SourceMapV3,
} from './compiler/index';
import { resolveTemplateTypeHintsWithChecker, mergeTypeHints } from './type-checker-hints';

import {
  SYMBOLS,
  RECYCLE_IMPORT,
  RECYCLE_SYMBOLS,
  MAIN_IMPORT,
  ITEM_REFS_IMPORT,
  ITEM_REFS_SYMBOLS,
  FOREIGN_DOM_IMPORT,
  MOUNT_SYMBOL,
} from './symbols';
import {
  buildPrecompileTemplateMaker,
  buildTemplateTagFunction,
  nativeTemplateSymbols,
  selfPreamble,
} from './template-wrapper';
import { defaultFlags, type Flags } from './flags';

// The opt-in row-recycling entry points ($_eachRecycled / $_eachSyncRecycled)
// live in the tree-shakable '@lifeart/gxt/recycle' entry, NOT the main barrel.
// This is the exact import the assembler prepends when the compiler reports it
// emitted a recycled entry point (CompileResult.usedRecycle). Built from
// RECYCLE_SYMBOLS so it can never drift from what the compiler emits.
const RECYCLE_IMPORT_STATEMENT = `import { ${RECYCLE_SYMBOLS.join(', ')} } from '${RECYCLE_IMPORT}';`;

// Match an actual `... from '@lifeart/gxt/recycle'` import clause — NOT a bare
// occurrence of the string. A substring check would let a literal
// '@lifeart/gxt/recycle' elsewhere (a string/comment) suppress a needed
// injection (a false NEGATIVE → unresolved $_eachRecycled at runtime, the
// dangerous direction). Built from RECYCLE_IMPORT so it can't drift.
const RECYCLE_IMPORT_FROM_RE = new RegExp(
  `from\\s*['"]${RECYCLE_IMPORT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]`,
);

/**
 * Prepend the recycle entry-point import to an assembled module, but only when
 * the compiler actually emitted a recycled entry point AND the module does not
 * already import from '@lifeart/gxt/recycle' (so a manual import is never
 * duplicated). Prepending here — before placeholder substitution and source-map
 * generation in `processTransformedFiles` — keeps the generated offsets and the
 * template source map internally consistent.
 */
function withRecycleImport(moduleCode: string, usedRecycle: boolean): string {
  if (!usedRecycle) return moduleCode;
  if (RECYCLE_IMPORT_FROM_RE.test(moduleCode)) return moduleCode;
  return `${RECYCLE_IMPORT_STATEMENT}\n${moduleCode}`;
}

// The item reference follow runtime ('@lifeart/gxt/item-references'), the
// same way: imported only when a template of the module keys a list by
// position (CompileResult.usedItemRefs).
const ITEM_REFS_IMPORT_STATEMENT = `import { ${ITEM_REFS_SYMBOLS.join(', ')} } from '${ITEM_REFS_IMPORT}';`;
const ITEM_REFS_IMPORT_FROM_RE = new RegExp(
  `from\\s*['"]${ITEM_REFS_IMPORT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]`,
);

function withItemRefsImport(moduleCode: string, usedItemRefs: boolean): string {
  if (!usedItemRefs) return moduleCode;
  if (ITEM_REFS_IMPORT_FROM_RE.test(moduleCode)) return moduleCode;
  return `${ITEM_REFS_IMPORT_STATEMENT}\n${moduleCode}`;
}

// The SVG and MathML dom api of the Ember native runtime for an element
// outside a template ('@lifeart/gxt/foreign-dom'), imported for its side
// effect by a module whose templates have foreign content
// (CompileResult.usedForeignDom) and by no other, so it is in no build whose
// templates have none. Outside EMBER_NATIVE the runtime reads that api
// directly, and nothing is imported.
function withForeignDomImport(moduleCode: string, usedForeignDom: boolean, flags: Flags): string {
  if (!usedForeignDom || flags.EMBER_NATIVE !== true) return moduleCode;
  return `import ${JSON.stringify(FOREIGN_DOM_IMPORT)};\n${moduleCode}`;
}

/**
 * Where a compiled module gets the Ember `{{mount}}` keyword's function
 * (`$_mount`, EMBER_NATIVE) from: the host's mount module. gxt has no mount
 * of its own, so there is no default.
 */
export type MountRuntime = { import: string };

// The host's `$_mount`, imported from the host's mount module by a module
// whose templates use `{{mount}}` (CompileResult.usedMount) and by no other,
// so that module is in no build that never writes the keyword.
function withMountImport(
  moduleCode: string,
  usedMount: boolean,
  mountRuntime: MountRuntime | undefined,
  fileName: string,
): string {
  if (!usedMount) return moduleCode;
  if (mountRuntime === undefined) {
    throw new Error(
      `\`{{mount}}\` in ${fileName}: under EMBER_NATIVE the keyword calls the host's \`${MOUNT_SYMBOL}\`, which the compiled module imports from the host's mount module. Name that module with the compiler's \`mountRuntime: { import: '<module>' }\` option.`,
    );
  }
  return `import { ${MOUNT_SYMBOL} } from ${JSON.stringify(mountRuntime.import)};\n${moduleCode}`;
}

/**
 * Where a compiled module gets Ember's keyword helpers (`$_mut`, `$_set`,
 * `$_mutGet`, `$_setGet`, `$_readonly`, `$_unbound`, EMBER_KEYWORDS) from:
 * the host's keyword module. gxt has none of them, so there is no default.
 */
export type KeywordRuntime = { import: string };

// The host's keyword helpers, imported from the host's keyword module by a
// module whose templates call them (CompileResult.usedKeywords) and by no
// other, so that module is in no build that writes none of the keywords.
function withKeywordImport(
  moduleCode: string,
  usedKeywords: readonly string[],
  keywordRuntime: KeywordRuntime | undefined,
  fileName: string,
): string {
  if (usedKeywords.length === 0) return moduleCode;
  if (keywordRuntime === undefined) {
    throw new Error(
      `A keyword helper (\`mut\`, \`readonly\`, \`unbound\`) in ${fileName}: under EMBER_KEYWORDS it calls the host's \`${usedKeywords.join('`, `')}\`, which the compiled module imports from the host's keyword module. Name that module with the compiler's \`keywordRuntime: { import: '<module>' }\` option.`,
    );
  }
  return `import { ${usedKeywords.join(', ')} } from ${JSON.stringify(keywordRuntime.import)};\n${moduleCode}`;
}

/**
 * A host module that implements one host feature of a template
 * (CompileResult.usedHostFeatures): when it is evaluated it registers the
 * host hook the gxt runtime asks for the feature (`registerHostHooks`).
 */
export type HostFeatureRuntime = { import: string };

/**
 * The host's module for each host feature, from the assembler's
 * `byNameRuntime`, `eachInRuntime` and `debuggerRuntime` options.
 */
export type HostFeatureRuntimes = { readonly [feature in HostFeature]?: HostFeatureRuntime };

const HOST_FEATURES: readonly HostFeature[] = ['byName', 'eachIn', 'debugger'];

// The host's module of each host feature the module's templates use, imported
// for its side effect by that module and by no other, so the host's
// implementation of a feature is in no build that never uses it. A feature the
// host names no module for imports nothing: the host registers that hook
// itself, for every template.
function withHostFeatureImports(
  moduleCode: string,
  usedFeatures: readonly HostFeature[],
  runtimes: HostFeatureRuntimes,
): string {
  let imports = '';
  for (const feature of HOST_FEATURES) {
    const runtime = runtimes[feature];
    if (runtime !== undefined && usedFeatures.includes(feature)) {
      imports += `import ${JSON.stringify(runtime.import)};\n`;
    }
  }
  return imports + moduleCode;
}

// EMBER_NATIVE / EMBER_OUTLET: the native-layer symbols ($_tpl brand, $__tag
// tap, $_outlet) are not part of the always-on barrel auto-import (babel.ts
// imports Object.values(SYMBOLS)), so flag-off output stays byte-identical.
// Under a flag the assembler imports its symbols explicitly (unused named
// imports are tree-shaken).
function withNativeImport(moduleCode: string, flags: Flags): string {
  const symbols = nativeTemplateSymbols(flags);
  if (symbols.length === 0) return moduleCode;
  return `import { ${symbols.join(', ')} } from '${MAIN_IMPORT}';\n${moduleCode}`;
}

function buildLineOffsets(source: string): number[] {
  const offsets = [0];
  for (let i = 0; i < source.length; i++) {
    if (source[i] === '\n') offsets.push(i + 1);
  }
  return offsets;
}

function offsetToLineColumn(offsets: number[], offset: number): { line: number; column: number } {
  let low = 0;
  let high = offsets.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const lineStart = offsets[mid];
    const nextLineStart = offsets[mid + 1] ?? Infinity;
    if (offset < lineStart) {
      high = mid - 1;
    } else if (offset >= nextLineStart) {
      low = mid + 1;
    } else {
      return { line: mid, column: offset - lineStart };
    }
  }
  const lastLine = offsets.length - 1;
  return { line: lastLine, column: Math.max(0, offset - offsets[lastLine]) };
}

/**
 * Extract basename from file path for source maps.
 *
 * Following the same pattern as @sveltejs/vite-plugin-svelte:
 * - file field: basename of output file
 * - sources: basename of source file (relative to same directory)
 *
 * This is the standard approach that browsers expect.
 * The sourcesContent field contains the full original source for debugging.
 */
function getBasename(filePath: string): string {
  const lastSlash = filePath.lastIndexOf('/');
  return lastSlash !== -1 ? filePath.slice(lastSlash + 1) : filePath;
}

/**
 * Information about a processed template for source mapping
 */
interface ProcessedTemplate {
  /** Generated JavaScript code for the template */
  code: string;
  /** Source mapping tree from template conversion */
  mapping: MappingTreeNode;
  /** Original template source string */
  originalSource: string;
  /** Location of template in original file (line/column based) */
  originalLoc?: ResolvedHBS['loc'];
  /** Template flags */
  flags: ResolvedHBS['flags'];
  /**
   * Ground truth from the compiler: this template emitted a recycled entry
   * point ($_eachRecycled / $_eachSyncRecycled) for a `key="@recycle"` block.
   * Drives the post-compile `@lifeart/gxt/recycle` import injection.
   */
  usedRecycle: boolean;
  /** Ground truth from the compiler: a list keyed by position (CompileResult.usedItemRefs). */
  usedItemRefs: boolean;
  /** Ground truth from the compiler: a call of the host's `$_mount` (CompileResult.usedMount). */
  usedMount: boolean;
  /** Ground truth from the compiler: foreign content (CompileResult.usedForeignDom). */
  usedForeignDom: boolean;
  /** Ground truth from the compiler: the host's keyword helpers it calls (CompileResult.usedKeywords). */
  usedKeywords: readonly string[];
  /** Ground truth from the compiler: the host features it needs (CompileResult.usedHostFeatures). */
  usedHostFeatures: readonly HostFeature[];
  /**
   * Ground-truth preamble flags from the compiler (CompileResult). Each marks
   * that the compiled body actually references the corresponding wrapper local,
   * so the assembler declares `const $a = this[$args]` / `$slots` / `$fw` iff
   * set — replacing the old `code.includes('$fw')` / `includes('$slots')` /
   * `/\$a[\.\[]/` substring scans (false-positive on template text; the bare
   * `$fw`/`$slots` scans matched a `$fwd` prefix collision and stray text).
   */
  usedArgsAlias: boolean;
  usedSlots: boolean;
  usedFw: boolean;
  /** EMBER_SELF (G6): the body reads the self alias `$s`. */
  usedSelf: boolean;
  /** EMBER_LOOSE_COMPONENTS (G11): free built-ins Glimmer resolves by name. */
  looseBuiltins: readonly string[];
}

/**
 * Result of transform function - matches Vite's expected format
 */
export interface TransformResult {
  code: string;
  map?: SourceMapV3 | null;
}

const p = new Preprocessor();

function isSimpleElement(element: ASTv1.ElementNode) {
  const tag = element.tag;
  if (tag.includes('.') || tag.startsWith(':')) {
    return false;
  }
  return tag.toLowerCase() === tag;
}

export function isAllChildNodesSimpleElements(children: ASTv1.Node[]): boolean {
  return children.every((child: ASTv1.Node) => {
    if (child.type === 'ElementNode') {
      return (
        isSimpleElement(child) && isAllChildNodesSimpleElements(child.children)
      );
    } else if (child.type === 'TextNode') {
      return true;
    } else if (child.type === 'MustacheCommentStatement') {
      return true;
    } else if (child.type === 'CommentStatement') {
      return true;
    } else if (child.type === 'MustacheStatement') {
      if (child.path.type !== 'PathExpression') {
        return false;
      } else if (
        child.path.original === 'yield' ||
        child.path.original === 'outlet'
      ) {
        return false;
      } else if (child.path.head?.type === 'AtHead') {
        return true;
      }
    }
    return false;
  });
}

/**
 * Convert line/column position to character offset in source
 */
function lineColumnToOffset(source: string, line: number, column: number): number {
  const lines = source.split('\n');
  let offset = 0;
  for (let i = 0; i < line - 1 && i < lines.length; i++) {
    offset += lines[i].length + 1; // +1 for newline
  }
  return offset + column;
}

/**
 * Shift mapping tree positions by an offset (for embedding in larger file)
 */
type MutableMappingTreeNode = {
  sourceRange: { start: number; end: number };
  generatedRange: { start: number; end: number };
  children: MutableMappingTreeNode[];
};

function shiftMappingTree(
  tree: MutableMappingTreeNode,
  originalOffset: number,
  transformedOffset: number,
): void {
  tree.sourceRange.start += originalOffset;
  tree.sourceRange.end += originalOffset;
  tree.generatedRange.start += transformedOffset;
  tree.generatedRange.end += transformedOffset;
  for (const child of tree.children) {
    shiftMappingTree(child, originalOffset, transformedOffset);
  }
}

function shiftGeneratedTree(tree: MutableMappingTreeNode, transformedOffset: number): void {
  tree.generatedRange.start += transformedOffset;
  tree.generatedRange.end += transformedOffset;
  for (const child of tree.children) {
    shiftGeneratedTree(child, transformedOffset);
  }
}

/**
 * Find the exact offset of the `[` in `const roots = [...]` inside a wrapper
 * function string. Uses a regex anchored to `const roots` so it won't match
 * brackets in preamble declarations like `const $a = this[$args]`.
 */
export function findRootsArrayOffset(wrapperCode: string): number {
  const match = /\bconst\s+roots\s*=\s*/.exec(wrapperCode);
  if (!match) return -1;
  return match.index + match[0].length;
}

type ParsedTemplate = {
  contents: string;
  contentRange: { startUtf16Codepoint: number };
};

function normalizeParsedTemplates(parsed: unknown): ParsedTemplate[] {
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((entry) => {
    const contentRange = (entry as ParsedTemplate | undefined)?.contentRange;
    return typeof (entry as ParsedTemplate | undefined)?.contents === 'string'
      && typeof contentRange?.startUtf16Codepoint === 'number';
  }) as ParsedTemplate[];
}

function stripTemplateIndent(raw: string): {
  stripped: string;
  startLine: number;
  minIndent: number;
  rawLines: string[];
  rawLineOffsets: number[];
} {
  const rawLines = raw.split('\n');
  const normalizedLines = rawLines.map((line) => (
    line.endsWith('\r') ? line.slice(0, -1) : line
  ));
  let startLine = 0;
  while (startLine < normalizedLines.length && normalizedLines[startLine].trim() === '') {
    startLine += 1;
  }
  let endLine = normalizedLines.length - 1;
  while (endLine >= startLine && normalizedLines[endLine].trim() === '') {
    endLine -= 1;
  }
  const contentLines = normalizedLines.slice(startLine, endLine + 1);
  let minIndent = Number.POSITIVE_INFINITY;
  for (const line of contentLines) {
    if (line.trim() === '') continue;
    const match = line.match(/^[ \t]*/);
    const indent = match ? match[0].length : 0;
    if (indent < minIndent) minIndent = indent;
  }
  if (!Number.isFinite(minIndent)) {
    minIndent = 0;
  }
  const strippedLines = contentLines.map((line) => line.slice(Math.min(minIndent, line.length)));
  return {
    stripped: strippedLines.join('\n'),
    startLine,
    minIndent,
    rawLines: normalizedLines,
    rawLineOffsets: buildLineOffsets(raw),
  };
}

function remapMappingTreeWithParsed(
  mapping: MappingTreeNode,
  strippedTemplate: string,
  parsed: ParsedTemplate,
): MutableMappingTreeNode | null {
  const info = stripTemplateIndent(parsed.contents);
  if (info.stripped !== strippedTemplate) return null;

  const cloned = JSON.parse(JSON.stringify(mapping)) as MutableMappingTreeNode;
  const templateOffsets = buildLineOffsets(strippedTemplate);

  const mapOffset = (offset: number): number | null => {
    const { line, column } = offsetToLineColumn(templateOffsets, offset);
    const rawLineIndex = info.startLine + line;
    if (rawLineIndex >= info.rawLines.length) return null;
    const rawLine = info.rawLines[rawLineIndex];
    let rawColumn = column + info.minIndent;
    if (rawColumn > rawLine.length) {
      rawColumn = rawLine.length;
    }
    const rawOffset = info.rawLineOffsets[rawLineIndex] + rawColumn;
    return parsed.contentRange.startUtf16Codepoint + rawOffset;
  };

  const remapNode = (node: MutableMappingTreeNode): boolean => {
    const start = mapOffset(node.sourceRange.start);
    const end = mapOffset(node.sourceRange.end);
    if (start === null || end === null) return false;
    node.sourceRange.start = start;
    node.sourceRange.end = end;
    for (const child of node.children) {
      if (!remapNode(child)) return false;
    }
    return true;
  };

  return remapNode(cloned) ? cloned : null;
}

function processTransformedFiles(
  babelResult: BabelFileResult | null,
  hbsToProcess: ResolvedHBS[],
  flags: Flags,
  fileName: string,
  programResults: string[],
  originalSource: string,
  format: boolean = false,
  mountRuntime?: MountRuntime,
  keywordRuntime?: KeywordRuntime,
  hostFeatureRuntimes: HostFeatureRuntimes = {},
): TransformResult {
  const txt = babelResult?.code ?? '';

  const globalFlags = flags;
  const processedTemplates: ProcessedTemplate[] = [];

  // Process each template using the new compiler
  hbsToProcess.forEach((content) => {
    const templateFlags = content.flags;
    const bindings = content.bindings;

    // Compile template with the new compiler
    // Pass format option for dev mode pretty-printing (happens during serialization so sourcemaps are preserved)
    // Use baseIndent of 6 spaces to match the function wrapper's indentation
    //
    // Propagate the user-configured plugin flags (e.g. WITH_HELPER_MANAGER,
    // WITH_EMBER_INTEGRATION) through to the compile pipeline. Previously
    // only IS_GLIMMER_COMPAT_MODE leaked through, which caused known-binding
    // helpers like `{{ (Custom 'arg') }}` — where `Custom` is a class in
    // scope — to emit a direct `Custom("arg")` call instead of routing
    // through `$_maybeHelper`. ES6 classes cannot be invoked without `new`,
    // so the direct call throws at runtime. Surfacing the flags ensures the
    // compiler picks the helper-manager-aware path.
    const result = compile(content.template, {
      bindings,
      filename: fileName,
      lexicalScope: content.lexicalScope,
      // G10: a `precompileTemplate(…)` template carries its own strict/loose
      // mode (EMBER_LOOSE_COMPONENTS applies to the loose ones).
      strictMode: templateFlags.precompile?.strictMode,
      flags: {
        ...globalFlags,
        IS_GLIMMER_COMPAT_MODE: globalFlags.IS_GLIMMER_COMPAT_MODE ?? true,
        WITH_TYPE_OPTIMIZATION: !!content.typeHints,
      },
      format: format ? { enabled: true, baseIndent: '      ' } : false,
      diagnostics: {
        baseOffset: content.loc?.start.offset,
      },
      typeHints: content.typeHints,
    });

    // Throw on compiler errors
    if (result.errors.length > 0) {
      const error = result.errors[0];
      const formattedError = formatErrorForDisplay(error);
      throw new Error(formattedError);
    }

    // Check if template has complex content (for hasThisAccess detection)
    const ast = preprocess(content.template);
    const isSimple = isAllChildNodesSimpleElements(ast.body);
    if (!isSimple && templateFlags.hasThisAccess === false) {
      templateFlags.hasThisAccess = true;
    }

    processedTemplates.push({
      code: result.code,
      mapping: result.mappingTree,
      originalSource: content.template,
      originalLoc: content.loc,
      flags: templateFlags,
      usedRecycle: result.usedRecycle,
      usedItemRefs: result.usedItemRefs,
      usedMount: result.usedMount,
      usedForeignDom: result.usedForeignDom,
      usedKeywords: result.usedKeywords,
      usedHostFeatures: result.usedHostFeatures,
      usedArgsAlias: result.usedArgsAlias,
      usedSlots: result.usedSlots,
      usedFw: result.usedFw,
      usedSelf: result.usedSelf,
      looseBuiltins: result.looseBuiltins,
    });
  });

  // Generate wrapped function code for each template
  processedTemplates.forEach((template) => {
    const isClass = txt?.includes('template = ') ?? false;
    const isTemplateTag = fileName.endsWith('.gts') || fileName.endsWith('.gjs');

    let result = '';
    const finContext = template.flags.hasThisAccess ? 'this' : 'this';
    // EMBER_SELF (G6): `const $s = $_self(this);` iff the body reads `$s`.
    const maybeSelf = selfPreamble(template);
    // Ground truth from the compiler (see ProcessedTemplate): inject each
    // preamble local iff the compiled body actually emitted a free reference to
    // it. Replaces the old substring scans — `code.includes('$fw')` matched a
    // `$fwd` prefix in template text, and the args regex `/\$a[\.\[]/`, while it
    // happened to catch bracket access here, is now sourced from the same
    // emission truth as the runtime compiler so both paths can never diverge.
    const hasFw = template.usedFw;
    const hasSlots = template.usedSlots;
    const hasArgs = template.usedArgsAlias;
    const slotsResolution = `const $slots = ${SYMBOLS.$_GET_SLOTS}(this, arguments);`;
    const maybeFw = hasFw ? `const $fw = ${SYMBOLS.$_GET_FW}(this, arguments);` : '';
    const maybeSlots = hasSlots ? slotsResolution : '';
    const maybeArgsAlias = hasArgs ? `const $a = this[${SYMBOLS.$args}];` : '';
    const declareRoots = `const roots = ${template.code};`;
    const declareReturn = `return ${SYMBOLS.FINALIZE_COMPONENT}(roots, ${finContext});`;

    if (template.flags.precompile !== undefined) {
      // G10: the template maker replacing a `precompileTemplate` string.
      result = buildPrecompileTemplateMaker(
        template,
        globalFlags,
        template.flags.precompile.scopeKeys,
      );
    } else if (isTemplateTag) {
      // Shared with the runtime compiler (plugins/template-wrapper.ts) so AOT
      // and runtime-compiled templates are emitted identically.
      result = buildTemplateTagFunction(template, globalFlags, {
        isClassTemplate: template.flags.isClassTemplate,
        templateName: template.flags.templateName,
      });
    } else {
      result = isClass
        ? `() => {${maybeSelf === '' ? '' : `\n      ${maybeSelf}`}
      ${maybeSlots}
      ${maybeFw}
      ${hasArgs ? `const $a = this[${SYMBOLS.$args}];` : ''}
      ${declareRoots}
      ${declareReturn}
    }`
        : `(() => {
      ${SYMBOLS.$_GET_ARGS}(this, arguments);${maybeSelf === '' ? '' : `\n      ${maybeSelf}`}
      ${maybeArgsAlias}
      ${maybeSlots}
      ${maybeFw}
      ${declareRoots}
      ${declareReturn}
    })()`;
    }

    programResults.push(result);
  });

  // Auto-import the recycle entry points from '@lifeart/gxt/recycle' when ANY
  // compiled template in this module actually emitted one (ground truth from
  // the compiler — CompileResult.usedRecycle — not a source-string heuristic).
  // Done before placeholder substitution / source-map generation below so the
  // prepended line is reflected consistently in the generated offsets.
  const anyRecycle = processedTemplates.some((template) => template.usedRecycle);
  const anyItemRefs = processedTemplates.some((template) => template.usedItemRefs);
  const anyMount = processedTemplates.some((template) => template.usedMount);
  const anyForeignDom = processedTemplates.some((template) => template.usedForeignDom);
  const keywords = [
    ...new Set(processedTemplates.flatMap((template) => template.usedKeywords)),
  ].sort();

  const hostFeatures = processedTemplates.flatMap((template) => template.usedHostFeatures);

  // Build final code by replacing $placeholder markers
  let src = withNativeImport(
    withForeignDomImport(
      withHostFeatureImports(
        withKeywordImport(
          withMountImport(
            withItemRefsImport(withRecycleImport(txt ?? '', anyRecycle), anyItemRefs),
            anyMount,
            mountRuntime,
            fileName,
          ),
          keywords,
          keywordRuntime,
          fileName,
        ),
        hostFeatures,
        hostFeatureRuntimes,
      ),
      anyForeignDom,
      globalFlags,
    ),
    globalFlags,
  );
  const templateInsertPositions: { start: number; end: number; templateIndex: number }[] = [];

  programResults.forEach((result, index) => {
    const placeholderPos = src.indexOf('$placeholder');
    if (placeholderPos !== -1) {
      templateInsertPositions.push({
        start: placeholderPos,
        end: placeholderPos + result.length,
        templateIndex: index,
      });
      src = src.replace('$placeholder', result);
    }
  });

  const code = src.split('$:').join('');

  // Generate source map combining Babel's map with template mappings
  let map: SourceMapV3 | null = null;

  // Check if we have template source mappings to use
  if (processedTemplates.length > 0 && originalSource) {
    const parsedTemplates = normalizeParsedTemplates(p.parse(originalSource, { filename: fileName }));
    // Create a combined source map from all template mappings
    const allMappings: MutableMappingTreeNode[] = [];

    processedTemplates.forEach((template, index) => {
      const insertPos = templateInsertPositions[index];
      if (!insertPos) return;

      // Try to remap template using content-tag parse ranges (handles indentation stripping)
      const parsed = parsedTemplates[index];
      if (parsed) {
        const remapped = remapMappingTreeWithParsed(
          template.mapping,
          template.originalSource,
          parsed,
        );
        if (remapped) {
          const generatedCode = programResults[index];
          const rootsArrayStart = findRootsArrayOffset(generatedCode);
          if (rootsArrayStart !== -1) {
            shiftGeneratedTree(remapped, insertPos.start + rootsArrayStart);
            allMappings.push(remapped);
            return;
          }
        }
      }

      // Find the template content in the original source
      // Strategy:
      // 1. For .gts/.gjs files: look for <template> tags (content-tag preprocessing)
      // 2. For .ts/.js files: look for hbs`...` template literals
      // 3. Fall back to using babel's captured loc if available
      let originalOffset = -1;

      // Fallback: try to find <template> tags (for .gts/.gjs files)
      const templateTagRegex = /<template[^>]*>([\s\S]*?)<\/template>/g;
      let match;
      let matchIndex = 0;
      while ((match = templateTagRegex.exec(originalSource)) !== null) {
        if (matchIndex === index) {
          // The template content starts after <template>
          originalOffset = match.index + match[0].indexOf('>') + 1;
          break;
        }
        matchIndex++;
      }

      // If no <template> tags found, try hbs`...` template literals (for .ts/.js files)
      if (originalOffset === -1) {
        const hbsTemplateRegex = /hbs\s*`([^`]*)`/g;
        matchIndex = 0;
        while ((match = hbsTemplateRegex.exec(originalSource)) !== null) {
          if (matchIndex === index) {
            // The template content starts after hbs`
            originalOffset = match.index + match[0].indexOf('`') + 1;
            break;
          }
          matchIndex++;
        }
      }

      // If still not found, use babel's captured loc (line/column to offset)
      if (originalOffset === -1 && template.originalLoc) {
        originalOffset = lineColumnToOffset(
          originalSource,
          template.originalLoc.start.line,
          template.originalLoc.start.column,
        );
      }

      // If we found the template position, create shifted mappings
      if (originalOffset !== -1) {
        // Clone and shift the mapping tree
        const shiftedMapping = JSON.parse(JSON.stringify(template.mapping)) as MutableMappingTreeNode;

        const generatedCode = programResults[index];
        const rootsArrayStart = findRootsArrayOffset(generatedCode);

        if (rootsArrayStart !== -1) {
          shiftMappingTree(
            shiftedMapping,
            originalOffset,
            insertPos.start + rootsArrayStart,
          );
          allMappings.push(shiftedMapping);
        }
      }
    });

    // Generate source map from the combined mappings
    if (allMappings.length > 0) {
      // Use basenames following Svelte's approach - sourcesContent has the full source
      const sourceBasename = getBasename(fileName);
      const outputBasename = sourceBasename.replace('.gts', '.js').replace('.gjs', '.js');

      // Merge all template mappings into a single root node
      const rootMapping: MappingTreeNode = allMappings.length === 1
        ? (allMappings[0] as MappingTreeNode)
        : {
            sourceRange: { start: 0, end: originalSource.length },
            generatedRange: { start: 0, end: code.length },
            children: allMappings as MappingTreeNode[],
            sourceNode: 'Template',
          };

      map = generateSourceMap(rootMapping, originalSource, code, {
        file: sourceBasename,
        includeContent: true,
        sourceContent: originalSource,
      });

      // Match Vite/Svelte conventions: sources are basenames, output file is .js
      map.file = outputBasename;
    }
  }

  // Fall back to Babel's source map if no template source map was generated
  if (!map && babelResult?.map) {
    // Use basenames following Svelte's approach
    const sourceBasename = getBasename(fileName);
    const outputBasename = sourceBasename.replace('.gts', '.js').replace('.gjs', '.js').replace('.ts', '.js');
    map = {
      version: 3,
      file: outputBasename,
      sources: [sourceBasename],
      sourcesContent: originalSource ? [originalSource] : (babelResult.map.sourcesContent as (string | null)[] | undefined),
      names: babelResult.map.names as string[],
      mappings: babelResult.map.mappings as string,
    };
  }

  return { code, map };
}

/**
 * The babel pass below is HERMETIC (G1). It exists only to strip TypeScript,
 * lower decorators and let `processTemplate` read each `<template>`'s lexical
 * scope, so it must not see the host project's babel setup:
 *
 * - No root `babel.config.*`, no `.babelrc*`, no browserslist lookup. A host
 *   `@babel/plugin-transform-typescript` (default `onlyRemoveTypeImports:
 *   false`) elides every import referenced only inside a `<template>` before
 *   `processTemplate` reads the scope — `<Counter />` then silently degrades
 *   from `$_c(Counter, …)` to a by-name `$_tag('Counter', …)` and the import
 *   vanishes. Host plugins also made the output depend on host env vars (e.g.
 *   a classic template-compilation plugin compiling the template first).
 * - `@babel/preset-typescript` and `decorator-transforms` (gxt `dependencies`)
 *   resolve from gxt's OWN location. Bare names resolve relative to
 *   `process.cwd()`, which only worked when a package-manager shim happened to
 *   put them on NODE_PATH.
 *
 * Resolved lazily (first transform) and memoized; `import.meta.url` is this
 * module (plugins/test.ts in-repo, dist/gxt.compiler.es.js when published).
 */
let gxtBabelDeps: { presetTypescript: string; decoratorTransforms: string } | undefined;
function resolveGxtBabelDeps(): { presetTypescript: string; decoratorTransforms: string } {
  if (gxtBabelDeps === undefined) {
    const gxtRequire = createRequire(import.meta.url);
    gxtBabelDeps = {
      presetTypescript: gxtRequire.resolve('@babel/preset-typescript'),
      decoratorTransforms: gxtRequire.resolve('decorator-transforms'),
    };
  }
  return gxtBabelDeps;
}

/**
 * Where decorators lowered by the babel pass get their runtime functions:
 * `'globals'` calls `dt7948.<fn>(…)` on a global the app installs
 * (`decorator-transforms/globals`); `{ import }` makes each compiled module
 * import them from that module, as one namespace
 * (`import * as dt7948 from '<module>'`).
 */
export type DecoratorRuntime = 'globals' | { import: string };

/**
 * The runtime decorators import in Ember mode: the shape of an Ember app's own
 * babel pass (Embroider / Vite: decorator-transforms with
 * `runtime: { import: 'decorator-transforms/runtime' }`). The specifier is
 * resolved from the compiled module like its other imports, so the app's
 * plain-module babel pass and gxt-compiled modules share one runtime module.
 */
export const EMBER_DECORATOR_RUNTIME: DecoratorRuntime = {
  import: 'decorator-transforms/runtime',
};

/**
 * The decorator runtime for a compile: the explicit option, else Ember's
 * import runtime under WITH_EMBER_INTEGRATION (nothing in an Ember app
 * installs the `dt7948` global), else decorator-transforms' default
 * (`undefined` = globals; standalone output is unchanged).
 */
export function resolveDecoratorRuntime(
  flags: Pick<Flags, 'WITH_EMBER_INTEGRATION'>,
  option: DecoratorRuntime | undefined,
): DecoratorRuntime | undefined {
  if (option !== undefined) return option;
  return flags.WITH_EMBER_INTEGRATION === true ? EMBER_DECORATOR_RUNTIME : undefined;
}

export interface TransformOptions {
  /**
   * G10: compile Ember `precompileTemplate(…)` call sites at build time, under
   * the transform's flags. Default: on under EMBER_NATIVE, off otherwise (the
   * vite plugin's `precompileTemplate` option).
   */
  precompileTemplate?: boolean;
  /**
   * G10: the module is a plain script whose only gxt work is its Ember
   * `precompileTemplate(…)` calls. The babel pass then ONLY rewrites those
   * calls (and imports the runtime symbols): no decorator lowering, no
   * TypeScript stripping of `.js` files, none of the gxt `template()` / `hbs` /
   * class-body conventions — the host's own pipeline still owns the rest.
   */
  precompileOnly?: boolean;
  /**
   * The runtime of the decorators the babel pass lowers (see
   * `resolveDecoratorRuntime` for the default).
   */
  decoratorRuntime?: DecoratorRuntime;
  /**
   * The host module a compiled module imports `$_mount` from when one of its
   * templates uses the Ember `{{mount}}` keyword (EMBER_NATIVE). Without it
   * such a module is a compile error.
   */
  mountRuntime?: MountRuntime;
  /**
   * The host module a compiled module imports Ember's keyword helpers from
   * when one of its templates calls `mut`, `readonly` or `unbound`
   * (EMBER_KEYWORDS). Without it such a module is a compile error.
   */
  keywordRuntime?: KeywordRuntime;
  /**
   * The host modules that implement a host feature of a template, each
   * imported for its side effect by the modules whose templates use the
   * feature (CompileResult.usedHostFeatures), and by no other:
   *   - `byNameRuntime`: resolution by name, for a `strictMode: false`
   *     template under EMBER_LOOSE_COMPONENTS;
   *   - `eachInRuntime`: the entries of an `{{#each-in}}` source (EMBER_NATIVE);
   *   - `debuggerRuntime`: the `{{debugger}}` statement.
   * Without an option nothing is imported for that feature.
   */
  byNameRuntime?: HostFeatureRuntime;
  eachInRuntime?: HostFeatureRuntime;
  debuggerRuntime?: HostFeatureRuntime;
}

function hostFeatureRuntimes(options: TransformOptions): HostFeatureRuntimes {
  return {
    ...(options.byNameRuntime === undefined ? {} : { byName: options.byNameRuntime }),
    ...(options.eachInRuntime === undefined ? {} : { eachIn: options.eachInRuntime }),
    ...(options.debuggerRuntime === undefined ? {} : { debugger: options.debuggerRuntime }),
  };
}

export function transform(
  source: string,
  fileName: string,
  mode: 'development' | 'production',
  isLibBuild: boolean = false,
  flags: Flags = defaultFlags(),
  originalGtsSource?: string,
  options: TransformOptions = {},
): TransformResult | Promise<TransformResult> {
  const rawTxt: string = source;
  const hbsToProcess: ResolvedHBS[] = [];
  const programResults: string[] = [];
  const isAsync = flags.ASYNC_COMPILE_TRANSFORMS;
  const precompileOnly = options.precompileOnly === true;

  const babelDeps = resolveGxtBabelDeps();
  const plugins: PluginItem[] = [
    processTemplate(hbsToProcess, mode, {
      // G10: on under EMBER_NATIVE, or when the host asks for it.
      precompileTemplate: options.precompileTemplate ?? flags.EMBER_NATIVE === true,
      precompileOnly,
      classBodyTemplateBrand: flags.WITH_EMBER_INTEGRATION === true,
    }),
  ];
  // decorator-transforms always runs with its globals runtime (`dt7948.<fn>(…)`):
  // a named runtime import (`import { g, i } from …`) would put `g` / `i` in the
  // module scope that each `<template>`'s lexical scope is read from in this same
  // pass, turning `<i>` into a component invocation. An `{ import }` runtime is
  // bound afterwards instead, as one module-scoped `dt7948` namespace
  // (`withDecoratorRuntimeImport`).
  const decoratorRuntime =
    !isLibBuild && !precompileOnly
      ? resolveDecoratorRuntime(flags, options.decoratorRuntime)
      : undefined;
  if (!isLibBuild && !precompileOnly) {
    plugins.push(babelDeps.decoratorTransforms);
  }
  const replacedFileName = fileName
    .replace('.gts', '.ts')
    .replace('.gjs', '.js');
  const isTypeScript = /\.(ts|gts|mts|cts)$/.test(fileName);
  const babelConfig = {
    // Hermetic: never inherit the host's babel setup (see resolveGxtBabelDeps).
    configFile: false,
    babelrc: false,
    browserslistConfigFile: false,
    plugins,
    filename: replacedFileName,
    presets:
      precompileOnly && !isTypeScript
        ? []
        : [
            [
              babelDeps.presetTypescript,
              { allExtensions: true, onlyRemoveTypeImports: true, allowDeclareFields: true },
            ],
          ],
    // precompileOnly leaves decorators for the host pipeline: parse them only
    // (the legacy syntax decorator-transforms itself enables).
    ...(precompileOnly ? { parserOpts: { plugins: ['decorators-legacy' as const] } } : {}),
    // Enable source maps
    sourceMaps: true,
    sourceFileName: fileName,
  };

  // Use original GTS source for source maps if available, otherwise fall back to preprocessed source
  const sourceForMaps = originalGtsSource || rawTxt;
  // A `precompileTemplate`-only script module has no `<template>` to convert,
  // and content-tag's reprint of a TypeScript module is not lossless (it drops
  // the commas of a multi-line `implements A<…>, B<…>` list): the module goes
  // to babel as it is.
  const intermediate = precompileOnly
    ? rawTxt
    : p.process(rawTxt, { filename: fileName }).code;
  const shouldUseTypeCheckerHints = flags.WITH_TYPE_CHECKER_HINTS === true;
  const checkerTypeHints = shouldUseTypeCheckerHints && (fileName.endsWith('.gts') || fileName.endsWith('.gjs'))
    ? resolveTemplateTypeHintsWithChecker(intermediate, replacedFileName)
    : [];

  if (isAsync) {
    return transformAsync(intermediate, babelConfig).then((babelResult) => {
      if (checkerTypeHints.length > 0) {
        for (let i = 0; i < hbsToProcess.length && i < checkerTypeHints.length; i++) {
          hbsToProcess[i].typeHints = mergeTypeHints(checkerTypeHints[i], hbsToProcess[i].typeHints);
        }
      }
      return withDecoratorRuntimeImport(decoratorRuntime, processTransformedFiles(
        babelResult,
        hbsToProcess,
        flags,
        fileName,
        programResults,
        sourceForMaps,
        mode === 'development', // Enable formatting in dev mode
        options.mountRuntime,
        options.keywordRuntime,
        hostFeatureRuntimes(options),
      ));
    });
  } else {
    const babelResult = transformSync(intermediate, babelConfig);
    if (checkerTypeHints.length > 0) {
      for (let i = 0; i < hbsToProcess.length && i < checkerTypeHints.length; i++) {
        hbsToProcess[i].typeHints = mergeTypeHints(checkerTypeHints[i], hbsToProcess[i].typeHints);
      }
    }
    return withDecoratorRuntimeImport(decoratorRuntime, processTransformedFiles(
      babelResult,
      hbsToProcess,
      flags,
      fileName,
      programResults,
      sourceForMaps,
      mode === 'development', // Enable formatting in dev mode
      options.mountRuntime,
      options.keywordRuntime,
      hostFeatureRuntimes(options),
    ));
  }
}

// decorator-transforms' globals-runtime identifier: every call it emits is
// `dt7948.<fn>(…)`.
const DECORATOR_GLOBAL = 'dt7948';
const DECLARES_DECORATOR_GLOBAL =
  /\b(?:import\s*\*\s*as|const|let|var|function|class)\s+dt7948\b|[{,]\s*(?:\w+\s+as\s+)?dt7948\s*[,}]/;

/**
 * Bind the decorator runtime of an `{ import }` runtime: a module whose
 * lowered decorators call `dt7948.<fn>(…)` gets
 * `import * as dt7948 from '<module>';`, so the calls read the module's
 * exports (exactly the functions the global holds) instead of a global. The
 * import is appended: declarations are hoisted and every existing line keeps
 * its source-map mapping. A module that declares `dt7948` itself is left as is.
 */
function withDecoratorRuntimeImport(
  runtime: DecoratorRuntime | undefined,
  result: TransformResult,
): TransformResult {
  if (runtime === undefined || runtime === 'globals') return result;
  const code = result.code;
  if (!code.includes(`${DECORATOR_GLOBAL}.`) || DECLARES_DECORATOR_GLOBAL.test(code)) {
    return result;
  }
  return {
    ...result,
    code: `${code}\nimport * as ${DECORATOR_GLOBAL} from ${JSON.stringify(runtime.import)};\n`,
  };
}
