/**
 * Ember loose-mode (resolver-mode) resolution — G11, EMBER_LOOSE_COMPONENTS.
 *
 * Only active when `ctx.looseMode` (the EMBER_LOOSE_COMPONENTS flag AND a
 * template compiled with `strictMode: false`). Mirrors Glimmer's loose-mode
 * syntax rules (@glimmer/syntax `loose-resolution.ts`) for names the template
 * has NO lexical binding for:
 *
 *   - `<FooBar>` / `<Foo::Bar>` — uppercase-first — is a component resolved by
 *     name; Ember's `customizeComponentName` dasherization gives the registry
 *     name (`foo-bar`, `foo/bar`, `<XFoo>` → `x-foo`). A lowercase tag
 *     (`<div>`, `<foo-bar>`) is an element;
 *   - `{{#name …}}…{{/name}}` (block) is a component;
 *   - `{{name …}}` in content (append) position is a component OR a helper —
 *     decided by the host at render time (Glimmer resolves it when the template
 *     is first compiled for an owner); with no arguments, a name that is
 *     neither renders nothing;
 *   - sub-expressions / attribute values are helpers and modifiers are
 *     modifiers — those already reach the host managers as name strings;
 *   - a named argument whose value is a bare free name (`@arg={{name}}`) is a
 *     compile error: it reads as a value and as a helper call alike.
 */
import type { ASTv1 } from '@glimmer/syntax';
import type { CompilerContext } from '../context';
import type { SourceRange } from '../types';
import { addError } from '../context';
import { BUILT_IN_HELPER_NAMES } from '../serializers/symbols';
import { hasRealBinding } from './utils';

const SIMPLE_DASHERIZE_REGEXP = /[A-Z]|::/g;
const ALPHA = /[A-Za-z0-9]/;

/**
 * Ember's component-name dasherization (ember-template-compiler
 * `dasherize-component-name.ts`, the `customizeComponentName` hook Ember passes
 * to Glimmer): diverges from `String.dasherize` so `<XFoo />` resolves to
 * `x-foo`; `::` becomes `/`.
 */
export function dasherizeComponentName(name: string): string {
  return name.replace(SIMPLE_DASHERIZE_REGEXP, (char, index: number) => {
    if (char === '::') {
      return '/';
    }
    if (index === 0 || !ALPHA.test(name[index - 1]!)) {
      return char.toLowerCase();
    }
    return `-${char.toLowerCase()}`;
  });
}

/**
 * The registry name of a loose-mode angle-bracket component invocation, or
 * `null` when `tag` is not one (a lexical binding, a path / `@arg` / named
 * block / namespaced element, a lowercase element). A malformed single-colon
 * component name (`<Foo:Bar>`) is a compile error (Ember's assertion).
 */
export function looseComponentTagName(
  ctx: CompilerContext,
  tag: string,
  range?: SourceRange
): string | null {
  if (!ctx.looseMode) return null;
  if (tag.length === 0) return null;
  const first = tag[0]!;
  // Glimmer classifies by the FIRST character: uppercase = component
  // (`<Foo::Bar>` included), anything else (`<foo-bar>`, `<foo::bar>`) = element.
  if (!(first >= 'A' && first <= 'Z')) return null;
  if (tag.includes('.')) return null;
  const isNamespaced = tag.includes('::');
  if (!isNamespaced && hasRealBinding(ctx, tag)) return null;
  if (!isNamespaced && tag.includes(':')) {
    addError(
      ctx,
      `You tried to invoke a component named <${tag} /> in "${ctx.filename ?? '[NO MODULE]'}", but that is not a valid name for a component. Did you mean to use the "::" syntax for nested components?`,
      'E002',
      range
    );
    return null;
  }
  return dasherizeComponentName(tag);
}

/**
 * Block keywords (`{{#if}}`, …) that are never a by-name component.
 */
const LOOSE_BLOCK_KEYWORDS: ReadonlySet<string> = new Set([
  'if',
  'unless',
  'each',
  'each-in',
  'let',
  'with',
  'in-element',
  '-in-element',
  'component',
]);

/**
 * True when a block statement `{{#name …}}` with a simple callee is a
 * loose-mode by-name component invocation.
 */
export function isLooseBlockComponent(ctx: CompilerContext, name: string, isSimplePath: boolean): boolean {
  if (!ctx.looseMode || !isSimplePath) return false;
  if (LOOSE_BLOCK_KEYWORDS.has(name)) return false;
  return !hasRealBinding(ctx, name);
}

/**
 * Append-position keywords / built-ins the compiler lowers itself (they never
 * reach the by-name component-or-helper resolution).
 */
const LOOSE_APPEND_KEYWORDS: ReadonlySet<string> = new Set([
  'yield',
  'outlet',
  'unless',
  'unique-id',
  'mount',
  'component',
  'helper',
  'modifier',
  'element',
  'input',
  'textarea',
  'mut',
  'readonly',
  'unbound',
  'debugger',
  'log',
  'has-block',
  'has-block-params',
  'hasBlock',
  'hasBlockParams',
]);

/**
 * True when a content-position mustache `{{name …}}` with a simple callee is
 * a loose-mode by-name component-or-helper invocation.
 */
export function isLooseAppend(ctx: CompilerContext, name: string, isSimplePath: boolean): boolean {
  if (!ctx.looseMode || !isSimplePath || ctx.inAttributeValue || ctx.inAttributeConcat) {
    return false;
  }
  if (LOOSE_APPEND_KEYWORDS.has(name) || BUILT_IN_HELPER_NAMES.has(name)) return false;
  return !hasRealBinding(ctx, name);
}

/**
 * A loose template renders / invokes a dotted path whose head is a free name
 * (`{{hello.world}}`, `{{#hello.world}}`): Glimmer's compile-time error (there
 * is no implicit-this fallback and a free name cannot have members). `null`
 * when the path is fine.
 */
export function looseFreePathError(
  ctx: CompilerContext,
  head: string,
  path: string,
  position: 'append' | 'block'
): string | null {
  if (!ctx.looseMode) return null;
  if (hasRealBinding(ctx, head)) return null;
  return position === 'append'
    ? `You attempted to render a path (\`{{${path}}}\`), but ${head} was not in scope`
    : `You attempted to invoke a path (\`{{#${path}}}\`) but ${head} was not in scope`;
}

/**
 * A loose template passes a bare free name as a named argument
 * (`<Bar @content={{foo}} />`): Glimmer's compile-time error (`checkArgCall`
 * in @glimmer/syntax `v2/normalize.ts`), because the mustache reads as a value
 * passed by reference and as a call of the helper `foo` alike. `null` when the
 * argument is fine: a strict template, a value that is not a mustache
 * (`@a="{{foo}}"`, `@a="text"`), a call with arguments (`{{foo 1}}`,
 * `{{foo a=1}}`), a sub-expression (`{{(foo)}}`), a literal, `this.foo`,
 * `@foo`, a path with members, a name in scope, and `{{has-block}}`.
 */
export function looseArgPathError(ctx: CompilerContext, attr: ASTv1.AttrNode): string | null {
  if (!ctx.looseMode || !attr.name.startsWith('@')) return null;
  const value = attr.value;
  if (value.type !== 'MustacheStatement') return null;
  if (value.params.length !== 0 || value.hash.pairs.length !== 0) return null;
  const path = value.path;
  if (path.type !== 'PathExpression') return null;
  if (path.head.type !== 'VarHead' || path.tail.length > 0) return null;
  const name = path.head.name;
  if (name === 'has-block' || hasRealBinding(ctx, name)) return null;
  return (
    `You attempted to pass a path as argument (\`${attr.name}={{${name}}}\`) but ${name} was not in scope. Try:\n` +
    `* \`${attr.name}={{this.${name}}}\` if this is meant to be a property lookup, or\n` +
    `* \`${attr.name}={{(${name})}}\` if this is meant to invoke the resolved helper, or\n` +
    `* \`${attr.name}={{helper "${name}"}}\` if this is meant to pass the resolved helper by value`
  );
}
