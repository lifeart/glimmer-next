import { type Plugin, type Rollup } from 'vite';
import { Preprocessor } from 'content-tag';
import {
  transform,
  type DecoratorRuntime,
  type HostFeatureRuntime,
  type KeywordRuntime,
  type MountRuntime,
} from './test';
import { type Flags, defaultFlags } from './flags.ts';
import { HMR, fixExportsForHMR, shouldHotReloadFile } from './hmr.ts';

import { stripGXTDebug as stripGXTDebugPlugin } from './babel.ts';
export type {
  TransformResult,
  DecoratorRuntime,
  HostFeatureRuntime,
  KeywordRuntime,
  MountRuntime,
} from './test';

/**
 * Babel plugin that strips gxt debug-only code. Re-exported with a plain
 * plugin-factory type so the published `./compiler` types do not need
 * `@types/babel__core` (`@babel/core` ships no types of its own).
 */
export const stripGXTDebug: (babel: { types: any }) => {
  name: string;
  visitor: Record<string, unknown>;
} = stripGXTDebugPlugin;

// Helper to cast our TransformResult to the `transform` hook's return type.
// Use Rollup's hook type, not Vite's dev-server `TransformResult`: the latter
// carries Rollup's `SourceMap`, whose `sourcesContent` became
// `(string | null)[]` in rollup 4.62.3 and no longer fits the hook's map type.
function toViteResult(result: ReturnType<typeof transform>): Rollup.TransformResult {
  return result as Rollup.TransformResult;
}

const p = new Preprocessor();

/**
 * Detect a genuine `hbs\`...\`` tagged template in a .ts/.js module.
 *
 * The negative lookbehind excludes file-extension / inline-code PROSE in doc
 * comments — `.hbs`, 'hbs', "hbs", \`hbs — which would otherwise route the
 * whole module through the template transform and mangle its exports. A docs
 * sentence like "components were authored in paired \`.hbs\` files" hit
 * exactly this in emberjs/ember.js#21340 (the closing backtick of the
 * inline-code span follows "hbs" directly). Genuine tags are preceded by
 * whitespace, `=`, `(`, `,`, `return`, start-of-file, etc.
 */
export function hasHbsTaggedTemplate(code: string): boolean {
  return /(?<![.\w'"`])hbs\s*`/.test(code);
}

/**
 * G10 pre-filter: a script module that MAY call Ember's `precompileTemplate`
 * (imports `@ember/template-compilation` and mentions the name). Only gates
 * whether the module is parsed — the babel pass then identifies the calls
 * through the import binding (plugins/babel.ts).
 */
export function mayCallPrecompileTemplate(code: string): boolean {
  return code.includes('@ember/template-compilation') && code.includes('precompileTemplate');
}

const extensionsToResolve = [
  '.mjs',
  '.js',
  '.mts',
  '.ts',
  '.jsx',
  '.tsx',
  '.json',
  '.gts',
  '.gjs',
];

const templateFileRegex = /\.(gts|gjs)$/;
const scriptFileRegex = /\.(ts|js)$/;
type Options = {
  authorMode?: boolean;
  disableHMR?: boolean;
  flags?: Partial<Flags>;
  /**
   * The runtime of the decorators lowered in compiled modules: `'globals'`
   * (`dt7948.<fn>(…)`, the app imports `decorator-transforms/globals`) or
   * `{ import: '<module>' }`. Default: `{ import: 'decorator-transforms/runtime' }`
   * under WITH_EMBER_INTEGRATION (as an Ember app's own babel pass does),
   * else `'globals'`.
   */
  decoratorRuntime?: DecoratorRuntime;
  /**
   * The host module a compiled module imports `$_mount` from when one of its
   * templates uses the Ember `{{mount}}` keyword (EMBER_NATIVE):
   * `{ import: '<module>' }`. gxt has no mount of its own, so there is no
   * default: without the option such a module is a compile error. Only a
   * module that uses the keyword imports it.
   */
  mountRuntime?: MountRuntime;
  /**
   * The host module a compiled module imports Ember's keyword helpers from
   * when one of its templates calls `mut`, `readonly` or `unbound`
   * (EMBER_KEYWORDS): `{ import: '<module>' }`. gxt has none of them, so
   * there is no default: without the option such a module is a compile
   * error. Only a module that calls a keyword imports it.
   */
  keywordRuntime?: KeywordRuntime;
  /**
   * Host modules that implement a feature the gxt runtime asks its host for
   * through a host hook, each `{ import: '<module>' }`. A compiled module
   * imports the module for its side effect when one of its templates uses the
   * feature, and no other module does, so a build that never uses a feature
   * does not carry the host's implementation of it. The module registers the
   * hook when it is evaluated (`registerHostHooks`). Without an option nothing
   * is imported for that feature: the host registers the hook itself.
   *   - `byNameRuntime`: resolution by name (`resolveComponentOrHelper`,
   *     `looseBuiltins` and what the host's managers resolve a name with),
   *     for a `strictMode: false` template under EMBER_LOOSE_COMPONENTS;
   *   - `eachInRuntime`: the entries of an `{{#each-in}}` source
   *     (`eachInEntries`, EMBER_NATIVE);
   *   - `debuggerRuntime`: the `{{debugger}}` statement (`debugger`).
   */
  byNameRuntime?: HostFeatureRuntime;
  eachInRuntime?: HostFeatureRuntime;
  debuggerRuntime?: HostFeatureRuntime;
  /**
   * G10: compile Ember `precompileTemplate(…)` call sites (`precompileTemplate`
   * imported from `@ember/template-compilation`, a static template string and
   * static options) at build time, under this plugin's flags: the template
   * string becomes a template maker that the host's runtime
   * `precompileTemplate` receives instead. Default: on under EMBER_NATIVE, off
   * otherwise. A host that compiles its own templates under another dialect
   * (the Ember compat build) turns it on here; `false` turns it off.
   */
  precompileTemplate?: boolean;
};

/** Whether G10 compiles `precompileTemplate` call sites under `flags`. */
function precompileTemplateEnabled(flags: Partial<Flags>, options: Options): boolean {
  return options.precompileTemplate ?? flags.EMBER_NATIVE === true;
}

/**
 * Defaults an Ember consumer (WITH_EMBER_INTEGRATION) gets without setting
 * them: EMBER_PROPERTY_TAGS — every member read of a template path consumes
 * that property's tag (Glimmer's `getProp`), so `set()` /
 * `notifyPropertyChange()` on an untracked property re-renders what read it.
 * An explicit flag value always wins.
 */
function emberDefaultFlags(flags: Partial<Flags> | undefined): Partial<Flags> {
  return flags?.WITH_EMBER_INTEGRATION === true ? { EMBER_PROPERTY_TAGS: true } : {};
}

export function compiler(mode: string, options: Options = {}): Plugin {
  let isLibBuild = false;
  let flags = defaultFlags();
  const baseTransformOptions = {
    ...(options.decoratorRuntime === undefined ? {} : { decoratorRuntime: options.decoratorRuntime }),
    ...(options.mountRuntime === undefined ? {} : { mountRuntime: options.mountRuntime }),
    ...(options.keywordRuntime === undefined ? {} : { keywordRuntime: options.keywordRuntime }),
    ...(options.byNameRuntime === undefined ? {} : { byNameRuntime: options.byNameRuntime }),
    ...(options.eachInRuntime === undefined ? {} : { eachInRuntime: options.eachInRuntime }),
    ...(options.debuggerRuntime === undefined ? {} : { debuggerRuntime: options.debuggerRuntime }),
  };
  return {
    enforce: 'pre',
    name: 'glimmer-next',
    config(config, mode) {
      if (options.authorMode === true) {
        isLibBuild = config.build?.lib !== undefined;
      }
      flags = { ...flags, ...emberDefaultFlags(options.flags), ...(options.flags ?? {}) };
      let defineValues: Record<string, boolean> = flags;
      if (!isLibBuild) {
        defineValues['IS_DEV_MODE'] = mode.mode === 'development';
      } else {
        // For lib builds, define IS_DEV_MODE as false so Rollup can
        // tree-shake debug-only code. Previously this was left undefined,
        // but with the single-chunk build, the core module gets loaded
        // by Node during Vite config resolution.
        //
        // NB: we must NOT inline the full `flags` object here (the
        // `{ ...flags, IS_DEV_MODE: false }` form proposed as a hygiene fix).
        // The lib build's `flags` carries `defaultFlags()` values for the
        // CONSUMER-controlled integration flags (WITH_EMBER_INTEGRATION,
        // WITH_HELPER_MANAGER, WITH_MODIFIER_MANAGER) as `false`. Inlining
        // those into the published runtime dist HARD-CODES them off, which
        // tree-shakes the Ember-integration / helper-manager / modifier-manager
        // code paths OUT of the runtime — breaking every consumer (e.g. Ember)
        // that sets them `true` at its OWN build time. Leaving them undefined
        // is correct: the consumer's `define` inlines them. (Verified: inlining
        // them produced a runtime dom chunk with zero WITH_* branches and the
        // GXT-on-Ember benchmark vehicle failed to boot — empty table.)
        defineValues = { IS_DEV_MODE: false };
      }

      return {
        define: defineValues,
        resolve: {
          extensions: extensionsToResolve,
        },
      };
    },
    transform(code: string, file: string) {
      const transformOptions = {
        ...baseTransformOptions,
        precompileTemplate: precompileTemplateEnabled(flags, options),
      };
      if (templateFileRegex.test(file)) {
        const result = p.process(code, {
          filename: file,
        });
        const intermediate = result.code;

        if (mode === 'development') {
          const shouldHotReload = options.disableHMR
            ? false
            : shouldHotReloadFile(file, code);
          return toViteResult(transform(
            fixExportsForHMR(intermediate) + (shouldHotReload ? HMR : ''),
            file,
            mode as 'development' | 'production',
            isLibBuild,
            flags,
            code, // Pass original source for source maps
            transformOptions,
          ));
        } else {
          return toViteResult(transform(
            intermediate,
            file,
            mode as 'development' | 'production',
            isLibBuild,
            flags,
            code, // Pass original source for source maps
            transformOptions,
          ));
        }
      }
      // Only process .ts/.js files that use hbs tagged templates.
      // Files that merely import from @lifeart/gxt don't need the babel transform
      // (which injects symbol imports that may conflict with existing declarations).
      const hasHbsTemplate = hasHbsTaggedTemplate(code);
      // G10: Ember `precompileTemplate(…)` calls compile at build time too
      // (under EMBER_NATIVE, or with the `precompileTemplate` option).
      const hasPrecompileTemplate =
        transformOptions.precompileTemplate && mayCallPrecompileTemplate(code);
      if (!hasHbsTemplate && !hasPrecompileTemplate) {
        return;
      }
      if (scriptFileRegex.test(file) && !hasHbsTemplate) {
        // A precompileTemplate-only module: compile errors must surface (a
        // skipped module would leave the string to fail at runtime with a
        // misleading "not compiled at build time").
        const result = transform(
          code, file,
          mode as 'development' | 'production',
          false, flags, code,
          { ...transformOptions, precompileOnly: true },
        );
        if (result && typeof (result as Promise<unknown>).then === 'function') {
          return (result as Promise<any>).then((r) => toViteResult(r));
        }
        return toViteResult(result as any);
      }
      if (scriptFileRegex.test(file)) {
        try {
          const result = transform(
            code, file,
            mode as 'development' | 'production',
            false, flags, code,
            transformOptions,
          );
          // Handle async transform (returns Promise on parse error)
          if (result && typeof (result as any).then === 'function') {
            return (result as Promise<any>).then(
              (r) => toViteResult(r),
              () => undefined, // Skip on async error
            );
          }
          return toViteResult(result as any);
        } catch {
          return; // Skip on sync error
        }
      }
      return;
    },
  };
}
