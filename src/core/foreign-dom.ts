/**
 * `@lifeart/gxt/foreign-dom` — the SVG and MathML dom api of the Ember native
 * runtime, for what renders into an element outside its template.
 *
 * A template names the namespace of its elements from its own tags: an
 * `<svg>` or a `<math>` renders a namespace provider, which creates the dom
 * api of that namespace. The first elements of a template take the namespace
 * of the element they are inserted into, which is known when they render: the
 * target of a root, the destination of an `{{#in-element}}` (`domApiFor`,
 * provider.ts). Under the Ember native runtime that lookup answers with the
 * SVG or MathML api only when this module was evaluated, so a build with no
 * SVG or MathML element in its templates does not carry that api
 * (foreign-api.ts):
 *   - AOT (plugins/test.ts) imports this entry, for its side effect, into a
 *     module whose templates have an element of an SVG or MathML namespace,
 *     or an element that exists in SVG or MathML only
 *     (CompileResult.usedForeignDom), when it compiles with EMBER_NATIVE.
 *   - The runtime compiler imports it (plugins/runtime-compiler.ts), and
 *     `setupGlobalScope` registers the api.
 *   - A build with no such template that renders into an SVG or MathML
 *     element imports it itself. Without it that content is created by the
 *     HTML api.
 * Outside the Ember native runtime `domApiFor` reads `foreignDomApiFor`
 * directly, and importing this entry changes nothing.
 */
import { foreignDomApiFor } from './foreign-api';
import { registerForeignDomApi } from './provider';

registerForeignDomApi(foreignDomApiFor);
