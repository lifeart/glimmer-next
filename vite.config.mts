import { PluginOption, defineConfig } from "vite";
import path from "node:path";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { compiler } from "./plugins/compiler.ts";
// import circleDependency from "vite-plugin-circular-dependency";
import dts from "vite-plugin-dts";
import babel from "vite-plugin-babel";
import type * as Babel from "@babel/core";
import { stripGXTDebug } from "./plugins/babel.ts";

// ---------------------------------------------------------------------------
// stripDebugSafe — the ARITY-SAFE subset of `stripGXTDebug`, applied to the
// PUBLISHED lib dist in production.
//
// WHY a subset (the arity-breakage history): the full `stripGXTDebug`
// (plugins/babel.ts) removes the same debug info, but several of its visitors
// change function/constructor ARITY — they POP a parameter or argument:
//   - FunctionDeclaration: pops the trailing param of `cell` / `formula`
//   - ClassMethod (constructor): pops the trailing `debugName` param
//   - AssignmentPattern: removes a `debugName` default param node
//   - NewExpression / CallExpression: POP the trailing debug-name argument
// Applying those to the LIBRARY build breaks the runtime — the GXT-on-Ember
// benchmark vehicle boots to an empty table. (The app build tolerates it via a
// different compile/minify pipeline.) So the lib build historically shipped
// only `stripConsoleOnly`, leaving the debug strings + the `/tests.html`
// `location` read in the published dist.
//
// This plugin keeps EVERYTHING stripGXTDebug removes that is NON-arity-changing
// and, for the debug-name arguments, REPLACES the trailing arg with `void 0`
// INSTEAD OF popping it. Replacing keeps the call/`new` arity byte-identical
// (the callee still receives N arguments; the Nth is just `undefined`, which is
// exactly what these debug-only params already default to and are only read
// under `IS_DEV_MODE`), so the runtime is behaviour-identical aside from the
// dropped debug string. That removes the string literals/templates from the
// bundle without the arity breakage.
//
// Visitors KEPT here:
//   - ExpressionStatement: remove `console.*(...)`           (no arity change)
//   - BinaryExpression: `... === '/tests.html'` -> `false`   (replaceWith; also
//       kills the top-level `location` read in shared.ts that crashed bare
//       `import { cell }` in Node/SSR — ReferenceError: location is not defined)
//   - CallExpression: `cell|formula|resolveRenderable(x, dbg)` (2 args) and
//       `addToTree(a, b, dbg)` (3 args) -> trailing arg replaced with `void 0`
//   - NewExpression: `new Cell|MergedCell|LazyCell(x, dbg)` (2 args) ->
//       trailing arg replaced with `void 0`
// Visitors DELIBERATELY EXCLUDED (they change arity == the known breakage):
//   - FunctionDeclaration (param pop on cell/formula)
//   - ClassMethod (constructor debugName param pop)
//   - AssignmentPattern (debugName default-param removal)
//   - the arg-POP behaviour of NewExpression/CallExpression
// `_debugName` ClassProperty removal is also omitted: the field is declared as
// `_debugName?: string | undefined;` with no initializer, so @babel/preset-
// typescript already emits no runtime code for it — removing it is a no-op, and
// `this._debugName = ...` assignments live inside `if (IS_DEV_MODE)` (folded to
// `false` in the lib build) so they drop anyway.
// ---------------------------------------------------------------------------
function stripDebugSafe({ types: t }: { types: typeof Babel.types }) {
  // `undefined` literal used to replace debug-name args without changing arity.
  const voidExpr = () => t.unaryExpression("void", t.numericLiteral(0));
  // A debug-name argument is only worth replacing if it carries an INLINE string
  // PAYLOAD — a `'...'` literal, a `` `...` `` template, or an `IS_DEV_MODE ? ...`
  // ternary. When the arg is a bare identifier (e.g. `new Cell(value, debugName)`
  // forwarding `cell`'s own param) or already `undefined`/`void 0`, it holds no
  // inline string, so replacing it with `void 0` removes nothing and only ADDS
  // bytes (`void 0` vs a 1-char mangled identifier). Such forwarded params
  // already resolve to `void 0` at their stripped call sites, so leaving them is
  // byte-smaller while staying behaviour- and arity-identical. We therefore only
  // rewrite payload-bearing args.
  const carriesDebugString = (node: any): boolean => {
    if (!node) return false;
    if (node.type === "Identifier") return false; // a reference, no inline string
    if (node.type === "UnaryExpression" && node.operator === "void") return false;
    return true; // string / template literal, ternary, member expr, etc.
  };
  // Replace `args[i]` with `void 0` iff it carries a debug string. Never pops —
  // arity is preserved (the call still receives the same number of arguments).
  const stripArg = (args: any[], i: number) => {
    if (carriesDebugString(args[i])) args[i] = voidExpr();
  };
  return {
    name: "gxt-strip-debug-safe",
    visitor: {
      // Remove `console.log/warn/error/info(...)` expression statements.
      ExpressionStatement(path: any) {
        const expr = path.node.expression;
        if (
          expr &&
          expr.type === "CallExpression" &&
          expr.callee.type === "MemberExpression" &&
          expr.callee.object.name === "console"
        ) {
          path.remove();
        }
      },
      // `location.pathname === '/tests.html'` -> `false`. This is a test-only
      // (in-browser QUnit harness) check; folding it to `false` removes the
      // top-level `location` read that crashed `import` in Node/SSR. A plain
      // replaceWith — no arity change.
      BinaryExpression(path: any) {
        if (t.isLiteral(path.node.right) && path.node.right.value === "/tests.html") {
          path.replaceWith(t.booleanLiteral(false));
        }
      },
      // Replace (NOT pop) the trailing debug-name argument with `void 0`.
      CallExpression(path: any) {
        const callee = path.node.callee;
        if (!callee || callee.type !== "Identifier") return;
        const name = callee.name;
        const args = path.node.arguments;
        if (name === "addToTree" && args.length === 3) {
          stripArg(args, 2);
        } else if (
          (name === "cell" || name === "formula" || name === "resolveRenderable") &&
          args.length === 2
        ) {
          stripArg(args, 1);
        }
      },
      // Replace (NOT pop) the trailing debug-name argument with `void 0`.
      NewExpression(path: any) {
        const callee = path.node.callee;
        if (!callee || callee.type !== "Identifier") return;
        if (
          (callee.name === "Cell" ||
            callee.name === "MergedCell" ||
            callee.name === "LazyCell") &&
          path.node.arguments.length === 2
        ) {
          stripArg(path.node.arguments, 1);
        }
      },
    },
  };
}

const isLibBuild = process.env["npm_lifecycle_script"]?.includes("--lib");
const withSourcemaps =
  process.env["npm_lifecycle_script"]?.includes("--with-sourcemaps");
const self = import.meta.url;
const currentPath = path.dirname(fileURLToPath(self));

const plugins: PluginOption[] = [];

if (isLibBuild) {
  // this section responsible for @lifeart/gxt build itself
  // @todo - move to compiler plugin
  // NB: the lib babel block is constructed INSIDE the defineConfig callback
  // (below) so it can read `mode` and strip console.* from the published dist
  // in production. Only the `dts` plugin is mode-independent.
  plugins.push(
    dts({
      insertTypesEntry: true,
      // `@lifeart/gxt/glint` is a types-only entry (opt-in Glint keys,
      // src/core/glint.ts). Write its root `.d.ts` like the lib entries' ones
      // without adding a lib entry: an empty entry chunk would still renumber
      // the shared chunks' export names.
      afterBuild: () => {
        writeFileSync(
          path.join(currentPath, "dist", "glint.d.ts"),
          "export * from './src/core/glint'\n",
        );
      },
      exclude: [
        "src/components/**/*",
        "src/index.ts",
        "src/core/benchmark.ts",
        "src/core/compat.ts",
        "src/core/data.ts",
        "src/core/measure-render.ts",
      ],
    }),
  );
}

export default defineConfig(({ mode }) => ({
  plugins: [
    ...plugins,
    isLibBuild
      ? babel({
          filter: /\.ts$/,
          babelConfig: {
            babelrc: false,
            configFile: false,
            presets: [
              [
                "@babel/preset-typescript",
                {
                  allowDeclareFields: true,
                  allExtensions: false,
                },
              ],
            ],
            // Strip debug info from the PUBLISHED lib dist in production via
            // `stripDebugSafe` (defined above). We deliberately do NOT reuse the
            // full `stripGXTDebug`: its param/arg-POPPING visitors change ARITY
            // and BREAK the lib runtime (GXT-on-Ember boots to an empty table).
            // `stripDebugSafe` keeps every non-arity-changing transform and, for
            // the debug-name args, REPLACES the trailing arg with `void 0`
            // instead of popping it — same arity, no string. This also folds the
            // `=== '/tests.html'` test-check to `false`, removing the top-level
            // `location` read that crashed bare `import { cell }` in Node/SSR.
            plugins:
              mode === "production"
                ? [stripDebugSafe]
                : [],
          },
        })
      : babel({
          filter: /\.ts$/,
          babelConfig: {
            babelrc: false,
            configFile: false,
            presets: [
              [
                "@babel/preset-typescript",
                {
                  allowDeclareFields: true,
                  allExtensions: true,
                },
              ],
            ],
            plugins:
              mode === "production"
                ? [stripGXTDebug, ["module:decorator-transforms"]]
                : [["module:decorator-transforms"]],
          },
        }),
    compiler(mode, {
      authorMode: true,
      flags: {
        WITH_DYNAMIC_EVAL: true,
      },
    }),
  ],
  test: {
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      "**/e2e/**",
      "**/cypress/**",
      "**/.{idea,git,cache,output,temp}/**",
      "**/{karma,rollup,webpack,vite,vitest,jest,ava,babel,nyc,cypress,tsup,build}.config.*",
      // Environmental quarantine (coverage run only — see note below).
      // On the Linux CI runner, the v8 coverage provider's source-map source
      // loader (`@vitest/coverage-v8` -> v8-to-istanbul `load()`) reads the
      // `./types` reference pulled in by this tres renderer suite as a FILE,
      // but `./types` resolves to the repo-root `types/` DIRECTORY, throwing
      // `EISDIR: illegal operation on a directory, read ./types` during the
      // suite LOAD (0 tests collected) and failing the whole Vitest job. This
      // read happens in `load()` BEFORE the `coverage.exclude` glob is ever
      // consulted (that gate is in `applyCoverage()`), so a coverage-exclude
      // alone does not prevent it — the suite must not be collected at all
      // under coverage. The tres renderer is a tangential three.js sample
      // that is byte-identical to master (this PR does not touch it) and
      // passes locally on macOS even under full `test:coverage`. We only skip
      // it when coverage is active (the CI gate); a plain `vitest run` still
      // exercises all 203 tres tests locally.
      // NOTE: environmental coverage-instrumentation quarantine, not a
      // behavioural fix.
      ...(process.argv.includes("--coverage")
        ? ["src/core/renderers/tres/**"]
        : []),
    ],
    coverage: {
      provider: "v8",
      reporter: ["json"],
      reportsDirectory: "./coverage/vitest",
      include: ["src/**/*.ts", "plugins/**/*.ts"],
      exclude: [
        "src/components/**",
        "src/server.ts",
        "**/*.d.ts",
        "plugins/**/*.test.ts",
        // Keep the tres tree out of the coverage *report* too. The actual
        // EISDIR quarantine that lets the job run is the `--coverage`-gated
        // entry in `test.exclude` above (the report-level exclude here does
        // not prevent the `load()`-time dir-read). Environmental, tangential.
        "src/core/renderers/tres/**",
      ],
    },
  },
  build: {
    sourcemap: withSourcemaps ? "inline" : undefined,
    lib: isLibBuild
      ? {
          entry: [
            path.join(currentPath, "src", "core", "index.ts"),
            path.join(currentPath, "plugins", "compiler.ts"),
            path.join(currentPath, "plugins", "runtime-compiler.ts"),
            path.join(
              currentPath,
              "src",
              "core",
              "inspector",
              "ember-inspector.ts",
            ),
            path.join(
              currentPath,
              "src",
              "core",
              "glimmer",
              "glimmer-compat.ts",
            ),
            path.join(currentPath, "src", "tests", "utils.ts"),
            path.join(currentPath, "src", "core", "suspense.ts"),
            // Opt-in row recycling (key="@recycle"). Dedicated entry so
            // list-recycle.ts tree-shakes out of the `.` barrel / runtime
            // compiler chunk.
            path.join(currentPath, "src", "core", "recycle.ts"),
            // The item reference follow runtime (a list keyed by position).
            // Dedicated entry so it tree-shakes out of a build without one.
            path.join(currentPath, "src", "core", "item-references.ts"),
            // The SVG and MathML dom api of the Ember native runtime for an
            // element outside a template. Dedicated entry, imported for its
            // side effect, so it tree-shakes out of a build without one.
            path.join(currentPath, "src", "core", "foreign-dom.ts"),
            // The runtime compiler's symbol table and setupGlobalScope, without
            // the compiler: a host that installs the globals for compiled
            // templates imports them from here.
            path.join(currentPath, "src", "core", "runtime-scope.ts"),
          ],
          name: "gxt",
          formats: ["es"],
          fileName: (format, entry) => `gxt.${entry}.${format}.js`,
        }
      : undefined,
    modulePreload: false,
    target: isLibBuild ? "esnext" : "es2015",
    minify: mode === "production" ? "terser" : false,
    rollupOptions: {
      treeshake: "recommended",
      onwarn(warning, warn) {
        // suppress eval warnings (we use it for HMR)
        if (warning.code === "EVAL") return;
        warn(warning);
      },
      input: !isLibBuild
        ? {
            main: "index.html",
            nested: "tests.html",
          }
        : undefined,
      external: isLibBuild
        ? [
            "@babel/core",
            "@babel/preset-typescript",
            "@glimmer/syntax",
            "content-tag",
            "typescript",
            "happy-dom",
            "express",
            "vite",
            "os",
            "path",
            "fs",
            "url",
            "node:os",
            "node:path",
            "node:fs",
            "node:url",
            "module",
            "node:module",
          ]
        : ["happy-dom", "express", "vite"],
    },
    terserOptions:
      mode === "production"
        ? {
            module: true,
            compress: {
              hoist_funs: true,
              inline: 1,
              passes: 3,
              // NOTE: terser's `unsafe` is intentionally OFF.
              //
              // `unsafe` rewrites `String(v)` → `v + ""` (terser
              // lib/compress/index.js, the `case "String"` under the single
              // `compressor.option("unsafe")` gate — there is NO granular
              // sub-option to keep just this rewrite off). That rewrite is a
              // SEMANTICS change, not a size win: `v + ""` uses ToPrimitive
              // with the DEFAULT hint (valueOf preferred over toString) and
              // THROWS on Symbols, whereas `String(v)` uses the string hint
              // (toString) and stringifies Symbols. The shipped runtime relies
              // on `String()` semantics in load-bearing coercion sites
              // (quoted-attr concat `$_qStr`, text-node normalization, list
              // key derivation, …), so the rewrite corrupts rendering of
              // valueOf-bearing objects and Symbol values.
              //
              // `unsafe_symbols` (strip `Symbol("x")` description) is a no-op
              // without `unsafe` (it lives inside the same `unsafe` gate), so
              // it is dropped too. See scripts/verify-dist-string-semantics.mjs
              // for the regression guard.
              computed_props: true,
            },
            mangle: {
              module: true,
              toplevel: true,
              properties: false,
            },
          }
        : {},
  },
  resolve: {
    alias: {
      "@/components": path.join(currentPath, "src", "components"),
      "@/core": path.join(currentPath, "src", "core"),
      "@/services": path.join(currentPath, "src", "services"),
      "@/tests": path.join(currentPath, "src", "tests"),
      "@lifeart/gxt/ember-inspector": path.join(
        currentPath,
        "src",
        "core",
        "inspector",
        "ember-inspector.ts",
      ),
      "@lifeart/gxt/glimmer-compatibility": path.join(
        currentPath,
        "src",
        "core",
        "glimmer",
        "glimmer-compat.ts",
      ),
      "@lifeart/gxt/test-utils": path.join(
        currentPath,
        "src",
        "tests",
        "utils.ts",
      ),
      // Must precede the "@lifeart/gxt" catch-all so the recycle subpath
      // resolves to its dedicated entry (AOT output auto-imports recycle
      // symbols from here when a template uses key="@recycle").
      "@lifeart/gxt/recycle": path.join(
        currentPath,
        "src",
        "core",
        "recycle.ts",
      ),
      "@lifeart/gxt/item-references": path.join(
        currentPath,
        "src",
        "core",
        "item-references.ts",
      ),
      "@lifeart/gxt/foreign-dom": path.join(
        currentPath,
        "src",
        "core",
        "foreign-dom.ts",
      ),
      "@lifeart/gxt/runtime-scope": path.join(
        currentPath,
        "src",
        "core",
        "runtime-scope.ts",
      ),
      "@lifeart/gxt": path.join(currentPath, "src", "core", "index.ts"),
    },
  },
}));
