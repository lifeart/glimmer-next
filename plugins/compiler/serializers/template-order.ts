/**
 * Ember template order (EMBER_TEMPLATE_ORDER).
 *
 * Glimmer evaluates the content of a template in template order. gxt builds a
 * list of content — a template's top level, an element's children, a block —
 * as an array whose elements, components and blocks are calls, evaluated while
 * the array is built, and whose content mustaches are getters, which the
 * list's consumer reads afterwards: `{{this.title}}<Child />` creates `Child`
 * before it reads `this.title`.
 *
 * With the flag, a content getter that an item running code follows in its
 * list is emitted as `$_eager(() => …)` (src/core/helpers/eager.ts): the
 * runtime reads it where the template has it, and the consumer binds the
 * getter it returns as it binds any content getter. A getter nothing running
 * code follows stays as it is, so a list without such a pair is unchanged.
 */
import type { JSExpression, JSStatement } from '../builder';
import { B } from '../builder';
import type { HBSChild } from '../types';
import { isSerializedValue } from '../types';
import { SYMBOLS } from './symbols';

/** Calls that only read: evaluating one runs code when an argument does. */
const READS: ReadonlySet<string> = new Set([
  SYMBOLS.TAG_TAP,
  SYMBOLS.CELL_FOR,
  SYMBOLS.BLOCK_PARAM_VALUE,
  SYMBOLS.QUOTED_STR,
]);

/** Calls that keep their function argument for later and call nothing. */
const KEEPS: ReadonlySet<string> = new Set([
  SYMBOLS.REF,
  SYMBOLS.CACHED,
  SYMBOLS.NODE_THUNK,
  SYMBOLS.NAMED_BLOCK_THUNK,
  SYMBOLS.ARG_THUNK,
]);

function calleeName(callee: JSExpression): string | null {
  if (callee.type === 'identifier') return callee.name;
  if (callee.type === 'runtimeRef') return callee.symbol;
  return null;
}

/** A dashed or capitalized tag (serializers/element.ts `isLikelyComponent`). */
function isComponentLikeTag(tag: string): boolean {
  const first = tag[0];
  return tag.includes('-') || (first !== undefined && first >= 'A' && first <= 'Z');
}

/** A content mustache as a list holds it: a getter its consumer reads. */
function isContentGetter(expr: JSExpression): boolean {
  return expr.type === 'reactiveGetter' || (expr.type === 'arrow' && expr.params.length === 0);
}

/**
 * Whether evaluating `expr` runs code other than reads of paths: a call of a
 * component, a block, a helper or a modifier. `called` is whether the
 * functions `expr` holds are called with it: an element reads its attribute
 * and content getters and installs its modifiers when it is created, while a
 * getter that is an item of a list is read later, by the list's consumer.
 */
function runsCode(expr: JSExpression, called: boolean): boolean {
  switch (expr.type) {
    case 'literal':
    case 'identifier':
    case 'runtimeRef':
      return false;
    case 'reactiveGetter':
      return called && runsCode(expr.expression, true);
    case 'arrow':
      if (!called) return false;
      return expr.expression ? runsCode(expr.body as JSExpression, true) : true;
    case 'function':
      return called;
    case 'member':
      return (
        runsCode(expr.object, called) ||
        (typeof expr.property !== 'string' && runsCode(expr.property, called))
      );
    case 'array':
    case 'formattedArray':
      return expr.elements.some((element) => runsCode(element, called));
    case 'object':
      return expr.properties.some((property) => runsCode(property.value, called));
    case 'binary':
      return runsCode(expr.left, called) || runsCode(expr.right, called);
    case 'conditional':
      return (
        runsCode(expr.test, called) ||
        runsCode(expr.consequent, called) ||
        runsCode(expr.alternate, called)
      );
    case 'template':
      return expr.expressions.some((part) => runsCode(part, called));
    case 'call': {
      const name = calleeName(expr.callee);
      if (name === null) return true;
      if (KEEPS.has(name)) return false;
      // An element: its tag, attributes, modifiers and children. A
      // component-like tag is a component a compat host invokes by its name.
      if (name === SYMBOLS.TAG) {
        const tag = expr.arguments[0];
        if (
          tag !== undefined &&
          tag.type === 'literal' &&
          typeof tag.value === 'string' &&
          isComponentLikeTag(tag.value)
        ) {
          return true;
        }
        return expr.arguments.some((arg) => runsCode(arg, true));
      }
      // A content getter read in place.
      if (name === SYMBOLS.EAGER) return expr.arguments.some((arg) => runsCode(arg, true));
      if (READS.has(name)) return expr.arguments.some((arg) => runsCode(arg, called));
      return true;
    }
    default:
      return true;
  }
}

interface LetBlock {
  readonly declarations: readonly JSStatement[];
  readonly content: readonly JSExpression[];
  /** The block with `content` in place of its content. */
  withContent(content: JSExpression[]): JSExpression;
}

/**
 * A `{{#let}}` block as its list holds it (serializers/control.ts buildLet):
 * `...(() => { declarations; return [content]; })()`, whose content joins the
 * list.
 */
function letBlock(expr: JSExpression): LetBlock | null {
  if (expr.type !== 'spread') return null;
  const call = expr.argument;
  if (call.type !== 'call' || call.arguments.length !== 0) return null;
  const fn = call.callee;
  if (fn.type !== 'arrow' || fn.expression) return null;
  const body = fn.body as JSStatement[];
  const last = body[body.length - 1];
  if (last === undefined || last.type !== 'return' || last.argument === undefined) return null;
  const list = last.argument;
  if (list.type !== 'array' && list.type !== 'formattedArray') return null;
  const declarations = body.slice(0, -1);
  return {
    declarations,
    content: list.elements,
    withContent(content) {
      return {
        ...expr,
        argument: {
          ...call,
          callee: {
            ...fn,
            body: [...declarations, { ...last, argument: { ...list, elements: content } }],
          },
        },
      };
    },
  };
}

/** Whether building `block` (its declarations and content) runs code. */
function letRunsCode(block: LetBlock): boolean {
  for (const statement of block.declarations) {
    if (statement.type !== 'varDecl') return true;
    if (statement.init !== undefined && runsCode(statement.init, false)) return true;
  }
  return block.content.some((item) => itemRunsCode(item));
}

/** Whether building the list item `item` runs code. */
function itemRunsCode(item: JSExpression): boolean {
  const block = letBlock(item);
  return block !== null ? letRunsCode(block) : runsCode(item, false);
}

/**
 * The items of a list in template order: every content getter of `items` that
 * an item running code follows — in `items`, or after them when `followed` —
 * read in place (`$_eager`). `isContent(i)` tells a content mustache from any
 * other item; a `{{#let}}` block's content is part of the list.
 */
function ordered(
  items: readonly JSExpression[],
  followed: boolean,
  isContent: (index: number) => boolean
): JSExpression[] {
  const result = items.slice();
  let code = followed;
  for (let i = result.length - 1; i >= 0; i--) {
    const item = result[i]!;
    if (isContent(i) && isContentGetter(item)) {
      if (code) result[i] = B.call(B.id(SYMBOLS.EAGER), [item], item.sourceRange);
      continue;
    }
    const block = letBlock(item);
    if (block !== null) {
      // Every getter among a `{{#let}}` block's items is a content mustache.
      result[i] = block.withContent(ordered(block.content, code, () => true));
      code = code || letRunsCode(block);
      continue;
    }
    code = code || runsCode(item, false);
  }
  return result;
}

/**
 * `built`, the items built from `children` (a `null` for a child that builds
 * nothing), in template order (see above). Returns `built` itself when
 * nothing changes.
 */
export function inTemplateOrder(
  children: readonly HBSChild[],
  built: readonly (JSExpression | null)[]
): readonly (JSExpression | null)[] {
  const indexes: number[] = [];
  const items: JSExpression[] = [];
  built.forEach((item, index) => {
    if (item !== null) {
      indexes.push(index);
      items.push(item);
    }
  });
  const result = ordered(items, false, (i) => isSerializedValue(children[indexes[i]!]));
  if (result.every((item, i) => item === items[i])) return built;
  const next = built.slice();
  result.forEach((item, i) => {
    next[indexes[i]!] = item;
  });
  return next;
}
