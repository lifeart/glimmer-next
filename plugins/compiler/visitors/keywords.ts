/**
 * Ember keyword helpers (EMBER_KEYWORDS): `mut`.
 *
 * A free `(mut path)` is a call of a helper of the host. Glimmer's `mut` is a
 * reference that reads the path and that `fn` invokes to set it; a call site
 * has one value, so the host has two helpers and the compiler picks one by
 * where the keyword stands: the first argument of `fn` gets the helper whose
 * value is a function that sets the path, any other place the one whose value
 * is the value of the path. The path is passed in one of two forms, as the
 * compat lowering passes it: a getter of the path with the path's text
 * (`$_mut` / `$_set`), or an object and a key (`$_mutGet` / `$_setGet`).
 *
 * `readonly` and `unbound` are ordinary calls of the host's helpers: the
 * value serializer names them (serializers/value.ts buildHelper).
 */

import type { ASTv1 } from '@glimmer/syntax';
import type { CompilerContext, VisitFn } from '../context';
import type { SerializedValue } from '../types';
import { literal, path, helper, getter, raw, isSerializedValue } from '../types';
import { KEYWORD_HELPERS } from '../serializers/symbols';
import { getNodeRange, getPathExpressionString } from './utils';

/**
 * True when `name` is one of Ember's keyword helpers in this template: the
 * host opted in (EMBER_KEYWORDS) and no binding shadows the name.
 */
export function isKeywordHelper(ctx: CompilerContext, name: string): boolean {
  return ctx.flags.EMBER_KEYWORDS === true && !ctx.scopeTracker.hasBinding(name);
}

/**
 * Run `visit` for the argument `param`, the `index`-th of a call of `callee`.
 * The first argument of `fn` (the keyword, or a binding of that name) is
 * marked for the time of the visit: a `(mut path)` that is this argument is
 * the function `fn` calls.
 */
export function visitArgument<T>(
  ctx: CompilerContext,
  callee: string,
  index: number,
  param: object,
  visit: () => T
): T {
  if (ctx.flags.EMBER_KEYWORDS !== true || callee !== 'fn' || index !== 0) {
    return visit();
  }
  const outer = ctx.fnCallback;
  ctx.fnCallback = param;
  try {
    return visit();
  } finally {
    ctx.fnCallback = outer;
  }
}

/**
 * Lower a free `(mut …)` / `{{mut …}}` to a call of the host's helper.
 */
export function visitMut(
  ctx: CompilerContext,
  node: ASTv1.MustacheStatement | ASTv1.SubExpression,
  visit: VisitFn
): SerializedValue {
  const range = getNodeRange(node);
  const pathRange = getNodeRange(node.path);
  const setter = ctx.fnCallback === node;

  const value = (param: ASTv1.Expression): SerializedValue => {
    const result = visit(ctx, param, false);
    if (result === null) return literal(null);
    if (typeof result === 'string') return literal(result);
    if (isSerializedValue(result)) return result;
    return raw(JSON.stringify(result));
  };

  const named = new Map<string, SerializedValue>();
  for (const pair of node.hash.pairs) {
    named.set(pair.key, value(pair.value));
  }

  const call = (name: string, positional: SerializedValue[]): SerializedValue => {
    ctx.usedKeywords.add(name);
    return helper(name, positional, named, range, pathRange);
  };
  const ofPath = setter ? KEYWORD_HELPERS.SET : KEYWORD_HELPERS.MUT;
  const ofKey = setter ? KEYWORD_HELPERS.SET_GET : KEYWORD_HELPERS.MUT_GET;

  const first = node.params[0];
  if (node.params.length === 1 && first !== undefined) {
    // `(mut (get object key))`: the object and the key.
    if (
      first.type === 'SubExpression' &&
      first.path.type === 'PathExpression' &&
      getPathExpressionString(first.path) === 'get'
    ) {
      return call(ofKey, first.params.map(value));
    }
    if (first.type === 'PathExpression') {
      const text = getPathExpressionString(first);
      // A path that starts at `this` or at an argument: a getter of the path
      // and its text.
      if (text.startsWith('this.') || text.startsWith('@')) {
        return call(ofPath, [value(first), literal(text)]);
      }
      // A path that starts at a variable (a block parameter, a `{{#let}}`
      // binding, a variable of the JavaScript scope): the variable and the
      // rest of the path.
      const dot = text.indexOf('.');
      if (dot !== -1 && !text.includes('[') && ctx.scopeTracker.hasBinding(text.slice(0, dot))) {
        const head = getter(path(text.slice(0, dot), false, getNodeRange(first)));
        return call(ofKey, [head, literal(text.slice(dot + 1))]);
      }
    }
  }
  // Anything else is no path: the host refuses it.
  return call(ofPath, node.params.map(value));
}
