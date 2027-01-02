/**
 * DOM - Level 6
 *
 * High-level DOM utilities and component instantiation.
 * This is the main module that ties together all the lower-level modules.
 */

// Import component types from component-class
import { Component, type ComponentReturnType } from './component-class';

// Import from render/destroy modules directly (no late-binding needed)
import { renderElement } from './render-core';
import { destroyElementSync, unregisterFromParent, runDestructors } from './destroy';

// Import Root and resolveRenderable from root module
import { Root, createRoot, resolveRenderable } from './root';
export { Root, createRoot, resolveRenderable };

// Import types
import type { ComponentLike, DOMApi, GenericReturnType, Slots, ComponentRenderTarget } from './types';
import {
  RENDERING_CONTEXT_PROPERTY,
  RENDERED_NODES_PROPERTY,
  COMPONENT_ID_PROPERTY,
  MOUNT_REPARSE_HOOK,
  IN_ELEMENT_DESTINATION,
} from './types';

import {
  AnyCell,
  Cell,
  MergedCell,
  removeOpcode,
  formula,
  bindingValue,
  deepFnValue,
  getTagId,
  tagsFromRange,
  materializeAbsentPathCell,
  registerLeafOwnersForFormula,
  getTracker,
} from '@/core/reactive';
import { opcodeFor, opcodeForValue, opcodeForCreatedContent, checkOpcode, bindOpcode } from '@/core/vm';
import {
  SyncListComponent,
  AsyncListComponent,
  type InverseFn,
} from '@/core/control-flow/list';
// NB: circular-by-design — static-block.ts imports $prop/$attr/$ev back from
// this module (hoisted function declarations, accessed only at call time),
// so the slot-binding semantics can never drift from `_DOM`'s.
import { $_blk, type StaticBlockDef, type StaticBlockSlot } from './static-block';
export { $_blk, type StaticBlockDef, type StaticBlockSlot };
import {
  DestructorFn,
  Destructors,
  registerDestructor,
  registerDestructorBatch,
  releaseDestructors,
} from './glimmer/destroyable';
import { HTMLBrowserDOMApi } from '@/core/dom-api';
import { $_argThunk, isArgThunk, argSource } from '@/core/helpers/-private';
import {
  followSlot,
  itemReads,
  paramRefs,
} from '@/core/item-reference-runtime';
import {
  isFn,
  isPrimitive,
  isTagLike,
  $template,
  setBounds,
  $args,
  $DEBUG_REACTIVE_CONTEXTS,
  IN_SSR_ENV,
  COMPONENTS_HMR,
  isEmpty,
} from './shared';
import { TREE, CHILD, PARENT, cId, addToTree } from './tree';
import { ADDED_TO_TREE_FLAG } from './types';
import { isRehydrationScheduled } from './ssr/rehydration-state';
import { createHotReload } from './hmr';
import { CONSTANTS } from '../../plugins/symbols';
import { initDOM, provideContext, RENDERING_CONTEXT } from './context';
import {
  CONTENT_COMPONENT,
  CONTENT_HELPER,
  CONTENT_HTML,
  CONTENT_TEXT,
  nativeContentKind,
  nativeContentText,
  isContentComponent,
  isNativeRuntime,
  contentBinding,
  setNativeContentBinding,
  stashInitialContent,
  takeInitialContent,
  type ContentKind,
} from './native-content';
import { SVGProvider, HTMLProvider, MathMLProvider, domApiFor } from './provider';
import { NS_HTML } from './namespaces';
import { IfCondition, type IfFunction } from './control-flow/if';

// Import and re-export tracking functions
import {
  pushParentContext,
  popParentContext,
  setParentContext,
  getParentContext,
} from './tracking';
import {
  HOST_HOOKS,
  hostAssertFailed,
  hostNormalizeAttrValue,
  isHostFunctionalHelper,
  markHostFunctionalHelper,
} from '@/core/host-hooks';
export { pushParentContext, popParentContext, setParentContext, getParentContext };


type ShadowRootMode = 'open' | 'closed' | null;
type ModifierFn = (
  element: HTMLElement,
  ...args: unknown[]
) => void | DestructorFn;

type Attr =
  | MergedCell
  | Cell
  | string
  | ((element: HTMLElement, attribute: string) => void);

type TagAttr = [string, Attr];
type TagProp = [string, Attr];
type TagEvent = [string, EventListener | ModifierFn];
type FwType = [TagProp[], TagAttr[], TagEvent[]];
type Props = [TagProp[], TagAttr[], TagEvent[], FwType?];

type InElementFnArg = () => HTMLElement;
type BranchCb = (ctx: IfCondition) => GenericReturnType | Node | null;

// EMPTY DOM PROPS
export const $_edp = [[], [], []] as Props;
export const $_emptySlot = Object.seal(Object.freeze({}));

export const $SLOTS_SYMBOL = Symbol.for('gxt-slots');
export const $PROPS_SYMBOL = Symbol.for('gxt-props');
// Marks glimmer-next-native block wrappers ($_ucw / $_inElement). These
// instances are real, TREE-registered nodes with their own COMPONENT_ID and
// their own CHILD bucket. Consumers (e.g. ember.js' gxt-backend $_tag path)
// that re-stamp arbitrary render contexts with the shared gxt-root id MUST
// skip wrappers carrying this flag — overwriting their id collapses their
// CHILD bucket into the root's, so destroying the wrapper (e.g. an {{#if}}
// branch toggling off) cascades through the ENTIRE root subtree instead of
// just the wrapper's own children. Symbol.for so the contract crosses the
// package boundary (mirrors $SLOTS_SYMBOL / $PROPS_SYMBOL).
export const $BLOCK_WRAPPER_SYMBOL = Symbol.for('gxt-block-wrapper');

/**
 * Set, under the Ember compat build, on the content units of the
 * dynamic-content binding (`createContentUnit`): the render node a content
 * value that is not text renders in. `Symbol.for`, so a host reads it without
 * an import.
 */
export const $CONTENT_UNIT_SYMBOL = Symbol.for('gxt-content-unit');
export const $_SVGProvider = SVGProvider;
export const $_HTMLProvider = HTMLProvider;
export const $_MathMLProvider = MathMLProvider;

const $_className = 'className';

let unstableWrapperId: number = 0;

// Import and re-export $_MANAGERS from manager-integration
import { $_MANAGERS, type ArgLabels } from './manager-integration';
import { recordCreatedElement } from './control-flow/branch-journal';
import {
  $_curry,
  CURRIED_COMPONENT,
  CURRIED_HELPER,
  CURRIED_MODIFIER,
} from './curried';
import { splatLocalPlan } from './splat-local';
export { $_MANAGERS };

// The brand of a compiler-emitted argument getter, and where a write of the
// argument goes (helpers/-private.ts).
export { $_argThunk, isArgThunk, argSource };

export function $_TO_VALUE(reference: unknown) {
  if (isFn(reference)) {
    return resolveRenderable(reference as Function);
  } else {
    return reference;
  }
}

/**
 * Unwrap a helper argument - if it's a getter function, call it to get the actual value.
 * If it's a Tag (reactive cell), get its .value property.
 *
 * Under the Ember dialect (WITH_EMBER_INTEGRATION) the getter is one the
 * compiler branded (`$_argThunk`, serializers/value.ts `brandArgGetter`): any
 * other function — an action, a `(fn)` result — is the argument's value and
 * is passed as it is. A standalone build reads every function without a
 * prototype as a getter (`$__fn` returns a function with one, so a `(fn)`
 * result passed as an argument is not called).
 */
export function $_unwrapHelperArg(value: unknown): unknown {
  return readArgument(
    value,
    typeof value === 'function' &&
      (WITH_EMBER_INTEGRATION ? isArgThunk(value) : !value.prototype),
  );
}

// An argument's value: what `value` returns when it is a getter, else `value`;
// a tag's current value.
function readArgument(value: unknown, isGetter: boolean): unknown {
  if (isGetter) {
    value = (value as () => unknown)();
  }
  if (value !== null && value !== undefined && isTagLike(value)) {
    return (value as { value: unknown }).value;
  }
  return value;
}

/**
 * Component helper - curries a component with pre-bound args.
 * Handles both class/function components and string component names.
 */
export function $_componentHelper(
  params: any[],
  hash: Record<string, unknown>,
  ctx?: unknown,
  site?: number,
) {
  if (EMBER_NATIVE) {
    // Ember native layer (G9): a curried component value, resolved by the host
    // component manager when `$_c` / `$_dc` render it; kept per call site.
    return $_curry(CURRIED_COMPONENT, params, hash, ctx, site) as never;
  }
  const componentFn = $_unwrapHelperArg(params[0]);

  // For string component names, return a special wrapper that will be resolved at render time
  if (typeof componentFn === 'string') {
    // Return the string as the component identifier
    // The component manager will resolve it when $_c is called
    const wrappedComponent = function wrappedStringComponent(args: Record<string, unknown>) {
      const keys = Object.keys(hash);
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        args[key] = $_unwrapHelperArg(hash[key]);
      }
      // Return the string - the manager will handle resolution
      // The args are merged so the resolved component gets them
      return args;
    };
    // Mark the wrapper with the string component name for manager resolution
    (wrappedComponent as any).__stringComponentName = componentFn;
    return wrappedComponent;
  }

  return function wrappedComponent(args: Record<string, unknown>) {
    const keys = Object.keys(hash);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      args[key] = $_unwrapHelperArg(hash[key]);
    }
    // @ts-expect-error dynamic constructor
    return new componentFn(args);
  };
}

/**
 * Modifier helper - curries a modifier with pre-bound args.
 */
export function $_modifierHelper(params: any[], hash: Record<string, unknown>, ctx?: unknown) {
  if (EMBER_NATIVE) {
    // Ember native layer (G9): a curried modifier value, resolved by the host
    // modifier manager when `$_maybeModifier` installs it.
    return $_curry(CURRIED_MODIFIER, params, hash, ctx) as never;
  }
  const modifierFn = unwrapModifierArg(params[0]) as Function;
  const boundParams = params.slice(1);

  // @ts-expect-error EmberFunctionalModifiers global
  if (typeof EmberFunctionalModifiers !== 'undefined' && EmberFunctionalModifiers.has(modifierFn)) {
    function wrappedModifier(node: HTMLElement, _params: any[], _hash: Record<string, unknown>) {
      return $_maybeModifier(modifierFn, node, [...boundParams, ..._params], () => ({
        ...hash,
        ..._hash,
      }));
    }
    // @ts-expect-error EmberFunctionalModifiers global
    EmberFunctionalModifiers.add(wrappedModifier);
    return wrappedModifier;
  }

  return function wrappedModifier(node: HTMLElement, _params: any[], _hash: Record<string, unknown>) {
    const allParams = unwrapModifierArgs([...boundParams, ..._params]);
    const mergedHash = { ...hash, ..._hash };
    return modifierFn(node, allParams, mergedHash);
  };
}

/**
 * Helper helper - curries a helper with pre-bound args.
 */
export function $_helperHelper(
  params: any[],
  hash: Record<string, unknown>,
  ctx?: unknown,
  site?: number,
) {
  if (EMBER_NATIVE) {
    // Ember native layer (G9): a curried helper value, resolved by the host
    // helper manager when `$_maybeHelper` invokes it; kept per call site.
    return $_curry(CURRIED_HELPER, params, hash, ctx, site) as never;
  }
  const helperFn = $_unwrapHelperArg(params[0]) as Function;
  const boundParams = params.slice(1);

  if (WITH_EMBER_INTEGRATION) {
    if ($_MANAGERS.helper.canHandle(helperFn)) {
      return $_MANAGERS.helper.handle(helperFn, boundParams, hash);
    }
  }

  if (isHostFunctionalHelper(helperFn)) {
    function wrappedHelper(_params: any[], _hash: Record<string, unknown>) {
      return $_maybeHelper(helperFn, [...boundParams, ..._params], {
        ...hash,
        ..._hash,
      });
    }
    markHostFunctionalHelper(wrappedHelper);
    return wrappedHelper;
  }

  return function wrappedHelper(_params: any[], _hash: Record<string, unknown>) {
    const allParams = $_unwrapArgs([...boundParams, ..._params]);
    return helperFn(...allParams);
  };
}

/**
 * Resolve a value for attribute/property binding, preserving reactivity.
 */
// What `resolveBindingValue` returns. Under the Ember dialect (EMBER_NATIVE
// or WITH_EMBER_INTEGRATION) a reactive binding that was read here carries
// `first`, the value of that read, for the binding's first apply: Glimmer
// evaluates a binding once when it creates it, and read a second time by the
// opcode, a getter runs twice. (A binding given as a tag was not read: it has
// no `first`. A standalone build returns the two fields, and its opcode reads
// the binding again.)
type BindingValue = { result: unknown; isReactive: boolean; first?: unknown };

// `opcodeFor` for the reactive binding `resolved`: its first apply takes the
// value that was read when it was resolved, where there is one.
function opcodeForBinding(resolved: BindingValue, op: (value: unknown) => void) {
  if ((EMBER_NATIVE || WITH_EMBER_INTEGRATION) && 'first' in resolved) {
    return opcodeForValue(resolved.result as AnyCell, op, resolved.first);
  }
  return opcodeFor(resolved.result as AnyCell, op);
}

// Reads an attribute or property binding's getter: the value it returns under
// the Ember dialect (`bindingValue`: a function is a value there), else
// whatever its getters lead to.
function readBinding(getter: Function): unknown {
  return EMBER_NATIVE || WITH_EMBER_INTEGRATION ? bindingValue(getter) : deepFnValue(getter);
}

// The value of the new binding formula `f`, read as its opcode reads it: in
// the opcode's own frame, rendering and with no tracker, whatever frame the
// binding is created in. That read subscribes the formula to its cells.
// An Ember compat host can create an element inside a computation of its own:
// the computation depends on what the binding read, as it does when the
// binding is read in its frame. (The native runtime's `checkOpcode` adds them
// to the render frame itself.)
function readCreatedBinding(f: MergedCell): unknown {
  let first: unknown;
  checkOpcode(f, (value) => {
    first = value;
  });
  if (!EMBER_NATIVE) {
    const outer = getTracker();
    if (outer !== null && f.relatedCells !== null) {
      f.relatedCells.forEach((cell) => outer.add(cell));
    }
  }
  return first;
}

function resolveBindingValue(
  value: unknown,
  debugName: string
): BindingValue {
  if (isFn(value)) {
    const f = formula(() => readBinding(value as Function), debugName);
    // A fresh formula's `isConst` is the default `false` until its `.value` has
    // been read once during render (the getter populates it as a side effect).
    // Treating any not-yet-computed formula as reactive and registering an opcode
    // is wrong when the binding is an initially-undefined `this.<path>` that
    // reads NO cell: that opcode tracks nothing and never fires on a later
    // `set()`. Force the `isConst` computation, and when it really is const +
    // empty, materialize the leaf cell and re-wrap so the binding becomes
    // genuinely reactive.
    // (Ember dialect: read as an opcode reads it, in the opcode's own frame,
    // which is the read that subscribes the formula to its cells whatever
    // frame the binding is created in; the binding's first apply then takes
    // this value, see `opcodeForBinding`.)
    const v0 =
      EMBER_NATIVE || WITH_EMBER_INTEGRATION
        ? readCreatedBinding(f)
        : f.value; // side effect: computes f.isConst + relatedCells
    if (f.isConst) {
      if (
        (v0 === null || v0 === undefined || v0 === '') &&
        materializeAbsentPathCell(value as Function)
      ) {
        f.destroy();
        const f2 = formula(() => readBinding(value as Function), debugName);
        const v2 =
          EMBER_NATIVE || WITH_EMBER_INTEGRATION ? readCreatedBinding(f2) : f2.value;
        if (!f2.isConst) {
          registerLeafOwnersForFormula(f2);
          return EMBER_NATIVE || WITH_EMBER_INTEGRATION
            ? { result: f2, isReactive: true, first: v2 }
            : { result: f2, isReactive: true };
        }
        // (The Ember dialect takes the value it read; a standalone build
        // reads the constant again.)
        const v2b = EMBER_NATIVE || WITH_EMBER_INTEGRATION ? v2 : f2.value;
        f2.destroy();
        return { result: v2b, isReactive: false };
      }
      f.destroy();
      return { result: v0, isReactive: false };
    }
    // Reactive: register leaf-object owners so a nested-property `set()` on a
    // held object (e.g. `this.nullObject.message`) dirties this cell.
    registerLeafOwnersForFormula(f);
    return EMBER_NATIVE || WITH_EMBER_INTEGRATION
      ? { result: f, isReactive: true, first: v0 }
      : { result: f, isReactive: true };
  }

  const result = $_TO_VALUE(value);
  // null/undefined const bindings (e.g. `data-x={{undefined}}`, or an inlined
  // missing @arg) must resolve as empty — `isTagLike` dereferences its
  // argument and would throw on nullish values. Callers ($attr/$prop) treat
  // the value via isEmpty and skip the write, matching the lazy-getter path.
  if (result !== null && result !== undefined && isTagLike(result)) {
    return { result, isReactive: true };
  }
  return { result, isReactive: false };
}

// Glimmer's GLOBAL_ATTR_OVERRIDES and ATTR_OVERRIDES (@glimmer/runtime
// lib/dom/props.ts): properties written as attributes, on every element
// (`Element#prefix` is read-only; `autocorrect` is a boolean property for an
// "on" / "off" attribute; `style` has its own path in `$prop`) and per tag.
const GLOBAL_ATTR_OVERRIDES = new Set(['prefix', 'autocorrect']);
const ATTR_OVERRIDES: Record<string, Record<string, true> | undefined> = {
  INPUT: { form: true, list: true },
  SELECT: { form: true },
  OPTION: { form: true },
  TEXTAREA: { form: true },
  LABEL: { form: true },
  FIELDSET: { form: true },
  LEGEND: { form: true },
  OBJECT: { form: true },
  OUTPUT: { form: true },
  BUTTON: { form: true },
};

// Ember (native and compat): the text of a bound `style` attribute —
// Glimmer's normalizeValue (null, undefined, false, a function or a value
// without `toString` remove the attribute; `true` is ""), except that an empty
// string removes it too, as gxt's property path always did.
function styleAttributeText(value: unknown): string | null {
  if (value === null || value === undefined || value === false || value === '') return null;
  if (value === true) return '';
  if (typeof value === 'function') return null;
  if (typeof (value as { toString?: unknown }).toString !== 'function') return null;
  return String(value);
}

function prefersAttribute(element: Node, key: string): boolean {
  if (!(key in element)) return true;
  const name = key.toLowerCase();
  if (GLOBAL_ATTR_OVERRIDES.has(name)) return true;
  const tagName = (element as Element).tagName;
  if (tagName === undefined) return false;
  const overrides = ATTR_OVERRIDES[tagName.toUpperCase()];
  return overrides !== undefined && overrides[name] === true;
}

// Exported for the static-block fast path (src/core/static-block.ts), which
// wires cloned-row slot bindings through the EXACT same helpers `_DOM` uses.
export function $prop(
  api: DOMApi,
  element: Node,
  key: string,
  value: unknown,
  destructors: DestructorFn[],
) {
  // Ember (native and compat): Glimmer's normalizeProperty — a name the
  // element has no property for (a custom element's `some-attr`, any attribute
  // unknown to the element) is written as an attribute, never as an expando
  // property, and so is a name Glimmer's ATTR_OVERRIDES prefer as an attribute
  // (`form` / `list` / `prefix` / `autocorrect`: getter-only or quirky
  // properties).
  if ((EMBER_NATIVE || WITH_EMBER_INTEGRATION) && prefersAttribute(element, key)) {
    $attr(api, element as HTMLElement, key, value, destructors);
    return;
  }
  const resolved = resolveBindingValue(value, `${key}-prop`);
  const { result, isReactive } = resolved;

  if (isEmpty(result)) {
    return;
  }

  // Ember (native and compat): Glimmer's normalizeProperty maps `style` to an
  // attribute although the element has a `style` property, so a bound style's
  // text is set as it is (the property would re-serialize it through the
  // CSSOM: `display:flex` → `display: flex;`). The host still normalizes it on
  // its property side (`isProp`): the Ember native host gives Glimmer's DEV
  // style warning there, which a static `style="…"` (an attribute) never gets.
  const styleAttribute = (EMBER_NATIVE || WITH_EMBER_INTEGRATION) && key === 'style';

  // Ember (GH#19219, Glimmer's InputValueDynamicAttribute): a browser does not
  // turn `input.value = ''` into a value attribute when the input's type is set
  // afterwards (Ember applies `type` last) to radio / checkbox, so an
  // `<input>`'s first write of '' also writes the attribute.
  const emptyInputValueAttr =
    (EMBER_NATIVE || WITH_EMBER_INTEGRATION) &&
    key === 'value' &&
    (element as Element).tagName === 'INPUT';
  // Ember (Glimmer's InputValueDynamicAttribute): an update of the `value` of
  // an `<input>` / `<textarea>` compares with the element's CURRENT value —
  // the user may have typed since the last write — and writes when they
  // differ, even when the binding's value did not change. Every other
  // property compares with the value written last (DefaultDynamicProperty).
  const liveInputValue =
    (EMBER_NATIVE || WITH_EMBER_INTEGRATION) &&
    key === 'value' &&
    ((element as Element).tagName === 'INPUT' || (element as Element).tagName === 'TEXTAREA');
  // Ember (native and compat): every other property but `style` (an attribute,
  // above) is Glimmer's DefaultDynamicProperty. A first value of null or
  // undefined is not written. An update to null or undefined assigns it and
  // then removes the attribute of that name: the property write alone leaves
  // the attribute it reflects (`form.action = ''` is `<form action="">`). An
  // `<option>`'s `selected` (Glimmer's OptionSelectedDynamicAttribute) is a
  // boolean with no attribute to remove and keeps the plain write.
  const glimmerProperty =
    (EMBER_NATIVE || WITH_EMBER_INTEGRATION) &&
    !liveInputValue &&
    !(key === 'selected' && (element as Element).tagName === 'OPTION');

  if (isReactive) {
    let prevPropValue: any = undefined;
    let firstWrite = emptyInputValueAttr;
    let written = false;
    destructors.push(
      opcodeForBinding(resolved, (resolvedValue) => {
        // Host normalize seam, prop side (isProp=true). Unregistered =>
        // `hook === null` => `normalized === resolvedValue` (byte-identical).
        // Props apply the returned value as-is (no remove sentinel); hosts
        // mainly need SafeString→string here. Renormalizes on every update.
        // Compile-flag gated: only host-integration builds
        // (WITH_EMBER_INTEGRATION) carry the seam — standalone builds fold the
        // whole consult away (hook = null → dead branch, DCE'd).
        const hook = WITH_EMBER_INTEGRATION ? hostNormalizeAttrValue : null;
        const normalized =
          hook === null ? resolvedValue : hook(key, resolvedValue, element as Element, true);
        if (styleAttribute) {
          const text = styleAttributeText(normalized);
          if (written && text === prevPropValue) return;
          written = true;
          prevPropValue = text;
          if (text === null) {
            (element as HTMLElement).removeAttribute('style');
          } else {
            api.attr(element as HTMLElement, 'style', text);
          }
          return;
        }
        if (glimmerProperty) {
          const nullish = normalized === null || normalized === undefined;
          if (!written) {
            written = true;
            if (nullish) return;
          } else if (normalized === prevPropValue) {
            return;
          }
          prevPropValue = normalized;
          api.prop(element, key, normalized);
          if (nullish) (element as Element).removeAttribute(key);
          return;
        }
        const val = normalized === null ? '' : normalized;
        if (liveInputValue && written) {
          if ((element as HTMLInputElement).value === (val === undefined ? '' : String(val))) {
            prevPropValue = val;
            return;
          }
        } else if (val === prevPropValue) {
          return;
        }
        written = true;
        // When a reactive `style` prop binding transitions to empty, setting
        // `element.style = ''` leaves a stale `style=""` attribute on the
        // in-place element. Ember removes the attribute entirely for empty
        // values, so remove it synchronously here too — the assertion right
        // after `runTask` then sees `attrs: {}` instead of relying on the async
        // MutationObserver fallback.
        if (
          key === 'style' &&
          (val === '' || val === null || val === undefined) &&
          (element as HTMLElement).removeAttribute
        ) {
          prevPropValue = api.prop(element, key, val);
          if ((element as HTMLElement).getAttribute('style') === '') {
            (element as HTMLElement).removeAttribute('style');
          }
          return;
        }
        prevPropValue = api.prop(element, key, val);
        if (firstWrite) {
          firstWrite = false;
          if (resolvedValue === '') {
            api.attr(element as HTMLElement, 'value', '');
          }
        }
      }),
    );
  } else {
    if (isRehydrationScheduled()) {
      return;
    }
    // Host normalize seam, prop side — see the reactive branch above.
    // Compile-flag gated (WITH_EMBER_INTEGRATION): standalone builds DCE this.
    const hook = WITH_EMBER_INTEGRATION ? hostNormalizeAttrValue : null;
    const normalized =
      hook === null ? result : hook(key, result, element as Element, true);
    if (styleAttribute) {
      const text = styleAttributeText(normalized);
      if (text !== null) api.attr(element as HTMLElement, 'style', text);
      return;
    }
    if (glimmerProperty && (normalized === null || normalized === undefined)) {
      return;
    }
    api.prop(element, key, normalized);
    if (emptyInputValueAttr && result === '') {
      api.attr(element as HTMLElement, 'value', '');
    }
  }
}

/**
 * Ember (EMBER_NATIVE or WITH_EMBER_INTEGRATION): an element's `class` with
 * Glimmer's attribute semantics.
 *   - ONE class value is a plain dynamic attribute (the host's
 *     normalizeAttrValue = Glimmer normalizeValue): `null` / `undefined` /
 *     `false` remove the attribute, `''` keeps `class=""`, `true` is `""`.
 *   - SEVERAL (the element's own class and the classes `...attributes`
 *     forwards, in source order) merge like Glimmer's createClassListRef: the
 *     non-empty string values (normalizeStringValue: `null` / `undefined` /
 *     no `toString` are empty) joined by a space — no attribute at all when
 *     every value is empty.
 * The className property path below sets `class=""` (or `"undefined"`) for an
 * empty value instead, and joins empty values into stray spaces.
 */
function nativeClassAttribute(
  api: DOMApi,
  element: HTMLElement,
  classNameModifiers: Attr[],
  destructors: Destructors,
) {
  if (classNameModifiers.length === 1) {
    $nativeClass(api, element, classNameModifiers[0], destructors);
    return;
  }
  $nativeClass(
    api,
    element,
    () => {
      let list = '';
      for (let i = 0; i < classNameModifiers.length; i++) {
        const part = classListPart(classNameModifiers[i]);
        if (part !== '') list = list === '' ? part : `${list} ${part}`;
      }
      return list === '' ? null : list;
    },
    destructors,
  );
}

const NOT_APPLIED = Symbol('not-applied');

/**
 * EMBER_NATIVE `class` binding (also the static-block row path's class slot):
 * `$attr`'s write — normalized by the host, `undefined` removes — except that a
 * reactive re-apply whose normalized value is unchanged writes nothing (the
 * className property path it replaces had the same check). A row's
 * `class={{if (isSelected row) "x"}}` re-evaluates on every selection change;
 * only the rows whose class actually changes touch the DOM.
 */
export function $nativeClass(
  api: DOMApi,
  element: HTMLElement,
  value: unknown,
  destructors: Destructors,
) {
  const resolved = resolveBindingValue(value, 'class-attr');
  const { result, isReactive } = resolved;
  if (!isReactive) {
    // `$attr` reads a function as a binding's getter: one that is the value
    // here is handed over as the value of a getter.
    $attr(api, element, 'class', isFn(result) ? () => result : result, destructors);
    return;
  }
  let applied: unknown = NOT_APPLIED;
  destructors.push(
    opcodeForBinding(resolved, (resolvedValue) => {
      const hook = WITH_EMBER_INTEGRATION ? hostNormalizeAttrValue : null;
      const normalized =
        hook === null ? resolvedValue : hook('class', resolvedValue, element, false);
      if (normalized === applied) return;
      applied = normalized;
      if (normalized === undefined) {
        element.removeAttribute('class');
      } else {
        // @ts-expect-error type casting
        api.attr(element, 'class', normalized);
      }
    }),
  );
}

function classListPart(modifier: Attr): string {
  let value: unknown = isFn(modifier) ? readBinding(modifier) : modifier;
  if (value !== null && value !== undefined && isTagLike(value)) {
    value = (value as AnyCell).value;
  }
  if (
    value === null ||
    value === undefined ||
    typeof (value as { toString?: unknown }).toString !== 'function'
  ) {
    return '';
  }
  return String(value);
}

function mergeClassModifiers(
  api: DOMApi,
  element: Node,
  classNameModifiers: Attr[],
  destructors: Destructors,
) {
  if (classNameModifiers.length === 0) {
    return;
  }
  // Ember (native and compat): `class` is a Glimmer attribute, never the
  // `className` property.
  if (EMBER_NATIVE || WITH_EMBER_INTEGRATION) {
    nativeClassAttribute(api, element as HTMLElement, classNameModifiers, destructors);
    return;
  }
  if (IS_DEV_MODE) {
    $DEBUG_REACTIVE_CONTEXTS.push(`[class]`);
  }
  if (classNameModifiers.length === 1) {
    $prop(api, element, $_className, classNameModifiers[0], destructors);
  } else {
    const formulasToDestroy: MergedCell[] = [];
    const formulas = classNameModifiers.map((modifier) => {
      if (isFn(modifier)) {
        const f = formula(
          () => deepFnValue(modifier),
          'functional modifier for className',
        );
        if (!f.isConst) {
          formulasToDestroy.push(f);
        } else {
          const value = f.value;
          f.destroy();
          return value;
        }
        return f;
      } else {
        return modifier;
      }
    });
    const outerFormula = formula(() => {
      return formulas.join(' ');
    }, (element as HTMLElement).tagName + '.className');
    if (!outerFormula.isConst) {
      formulasToDestroy.push(outerFormula);
    }
    $prop(
      api,
      element,
      $_className,
      outerFormula,
      destructors,
    );
    // Register leaf-object owners for each reactive class-name modifier so a
    // nested-property `set()` on a held object (e.g. `is.enabled` where the
    // binding reads `this.is.enabled`) dirties the modifier cell. The $prop read
    // above has populated each formula's relatedCells.
    for (const f of formulasToDestroy) {
      registerLeafOwnersForFormula(f);
    }
    if (formulasToDestroy.length > 0) {
      destructors.push(() => {
        for (const f of formulasToDestroy) {
          f.destroy();
        }
      });
    }
  }
  if (IS_DEV_MODE) {
    $DEBUG_REACTIVE_CONTEXTS.pop();
  }
}

// Exported for the static-block fast path (see $prop note above).
export function $attr(
  api: DOMApi,
  element: HTMLElement,
  key: string,
  value: unknown,
  destructors: Destructors,
) {
  const resolved = resolveBindingValue(value, `${key}-attr`);
  const { result, isReactive } = resolved;

  if (isEmpty(result)) {
    return;
  }

  if (isReactive) {
    destructors.push(
      opcodeForBinding(resolved, (resolvedValue) => {
        // Host attr-normalization seam (see HostHooks.normalizeAttrValue).
        // Unregistered => `hook === null` => byte-identical original write.
        // Renormalizes on EVERY reactive re-apply, not just initial render.
        // Compile-flag gated: only host-integration builds
        // (WITH_EMBER_INTEGRATION) carry the seam + the removeAttribute
        // sentinel branch — standalone builds fold both away entirely.
        const hook = WITH_EMBER_INTEGRATION ? hostNormalizeAttrValue : null;
        if (hook === null) {
          // @ts-expect-error type casting
          api.attr(element, key, resolvedValue);
          return;
        }
        const normalized = hook(key, resolvedValue, element, false);
        if (normalized === undefined) {
          element.removeAttribute(key);
        } else {
          // @ts-expect-error type casting
          api.attr(element, key, normalized);
        }
      }),
    );
  } else {
    // Host attr-normalization seam — see the reactive branch above.
    // Compile-flag gated (WITH_EMBER_INTEGRATION): standalone builds DCE this.
    const hook = WITH_EMBER_INTEGRATION ? hostNormalizeAttrValue : null;
    if (hook === null) {
      // @ts-expect-error type casting
      api.attr(element, key, result);
    } else {
      const normalized = hook(key, result, element, false);
      if (normalized === undefined) {
        element.removeAttribute(key);
      } else {
        // @ts-expect-error type casting
        api.attr(element, key, normalized);
      }
    }
  }
}

export const EVENT_TYPE = {
  ON_CREATED: '0',
  TEXT_CONTENT: '1',
};

// A modifier's destructor before the modifier returned one.
const NO_MODIFIER_DESTRUCTOR: DestructorFn = () => void 0;

// Exported for the static-block fast path (see $prop note above).
export function $ev(
  api: DOMApi,
  element: HTMLElement,
  eventName: string,
  fn: EventListener | ModifierFn,
  destructors: DestructorFn[],
  // Ember compat, a static block's text slot: the row's render context, which
  // a value that is no text is rendered in.
  contentCtx?: ComponentLike,
) {
  if (eventName === EVENT_TYPE.TEXT_CONTENT) {
    const resolvedHere = isFn(fn);
    const result = resolvedHere ? resolveRenderable(fn as Function) : fn;
    if (isEmpty(result)) {
      return;
    }
    if (isPrimitive(result)) {
      api.textContent(element, result as string);
    } else {
      const bindText = resolvedHere ? opcodeForCreatedContent : opcodeFor;
      if (WITH_EMBER_INTEGRATION && !EMBER_NATIVE && contentCtx !== undefined) {
        if (!isTagLike(result)) {
          // A constant that is no text and nothing the host renders: its
          // text, as dynamic content shows it.
          api.textContent(element, nativeContentText(result));
          return;
        }
        // The value is dynamic content. While it is text the slot stays a
        // text binding on the element: one check of the value, no node and
        // no call of the host. The first value that is no text (trusted HTML,
        // a node, a component, a helper) hands the slot over, once, to the
        // host's content binding, on a text node of the element: it renders
        // that value and every later one, text included. (A text binding
        // shows each of those as its string.)
        let handedOver = false;
        destructors.push(
          bindText(result as AnyCell, (value) => {
            if (handedOver) return;
            if (value !== null && (typeof value === 'object' || typeof value === 'function')) {
              const binding = contentBinding();
              if (binding !== null) {
                handedOver = true;
                api.textContent(element, '');
                const text = api.text('');
                api.insert(element, text);
                // The binding applies this value: it does not read it again.
                stashInitialContent(result as object, value);
                registerDestructor(
                  contentCtx,
                  binding(api, contentCtx, null, text, result as MergedCell),
                );
                return;
              }
            }
            api.textContent(element, String(value ?? ''));
            registerLeafOwnersForFormula(result as MergedCell);
          }),
        );
        return;
      }
      destructors.push(
        bindText(result as AnyCell, (value) => {
          api.textContent(element, String(value ?? ''));
          // Re-register leaf-object owners on every opcode tick.
          // `resolveRenderable` registered owners on first render, but when a
          // parent ref-swaps the held object (`set(context,'page',newPage)`) the
          // formula re-tracks `cellFor(context,'page')` with `_value=newPage`,
          // yet newPage was never registered as that cell's value-owner — so a
          // subsequent `set(newPage,'title',…)` reverse-looks-up nothing and the
          // element's text content (`<h1>{{this.page.title}}</h1>`) stays stale.
          // Re-registering here (idempotent — host dedupes by (obj,key)) picks up
          // the swapped object.
          registerLeafOwnersForFormula(result as MergedCell);
        }),
      );
    }
  } else if (eventName === EVENT_TYPE.ON_CREATED) {
    if (REACTIVE_MODIFIERS) {
      let destructor: DestructorFn = NO_MODIFIER_DESTRUCTOR;
      let isDestroying = false;
      const updatingCell = formula(() => {
        if (isDestroying) {
          return undefined;
        }
        destructor();
        return (fn as ModifierFn)(element);
      }, `${element.tagName}.modifier`);
      const opcodeDestructor = opcodeFor(updatingCell, (dest: any) => {
        if (isFn(dest)) {
          destructor = dest as any;
        }
      });
      if (updatingCell.isConst) {
        // Read no cell: it never runs again. Keep only what it returned — a
        // wrapper closure would share this scope and keep the destroyed
        // formula, its opcode and `fn` alive as long as the owner lives.
        updatingCell.destroy();
        opcodeDestructor();
        if (destructor !== NO_MODIFIER_DESTRUCTOR) {
          destructors.push(destructor);
        }
      } else {
        destructors.push(
          () => {
            isDestroying = true;
            updatingCell.destroy();
          },
          opcodeDestructor,
          () => {
            return destructor();
          },
        );
      }
    } else {
      const destructor = (fn as ModifierFn)(element);
      if (isFn(destructor)) {
        destructors.push(destructor);
      }
    }
  } else {
    if (RUN_EVENT_DESTRUCTORS_FOR_SCOPED_NODES) {
      destructors.push(
        api.addEventListener(element, eventName, fn as EventListener)!,
      );
    } else {
      api.addEventListener(element, eventName, fn as EventListener);
    }
  }
}

let NODE_COUNTER = 0;

export function incrementNodeCounter() {
  NODE_COUNTER++;
}

export function resetNodeCounter() {
  NODE_COUNTER = 0;
}

export function getNodeCounter() {
  return NODE_COUNTER;
}

export function setNodeCounter(n: number): void {
  NODE_COUNTER = n;
}

// A component's `{{else}}` block, `<:else>` and `<:inverse>` are one block,
// which the compiler names `inverse` (as Glimmer, which names it `else`, takes
// either name): `(has-block "else")` looks it up too.
function blockName(name: string) {
  return name === 'else' ? 'inverse' : name;
}

export function $_hasBlock(slots: Record<string, unknown>, name = 'default') {
  const slot = blockName(name);
  return slot in slots && slots[slot] !== undefined;
}

// Whether the block is given with block params: the compiler marks a block
// (`name_: true | false`), and an invocation without the block has no mark,
// which is `false` too — `{{#if (has-block-params)}}` takes the value as its
// condition.
export function $_hasBlockParams(
  slots: Record<string, unknown>,
  slotName = 'default',
) {
  return slots[`${blockName(slotName)}_`] === true;
}

/**
 * Applies the attributes `arr` (skipping the keys `seenKeys` already holds,
 * and claiming the others). With `deferType`, a `type` attribute is not
 * applied but returned, for the caller to apply last (Ember); else null.
 */
function addAttrs(
  api: DOMApi,
  arr: TagAttr[],
  element: HTMLElement,
  seenKeys: Set<string> | null,
  destructors: Destructors,
  deferType = false,
): TagAttr | null {
  let deferred: TagAttr | null = null;
  for (let i = 0; i < arr.length; i++) {
    const key = arr[i][0];
    if (seenKeys !== null) {
      if (seenKeys.has(key)) {
        continue;
      }
      seenKeys.add(key);
    }
    if (deferType && key === 'type') {
      deferred = arr[i];
      continue;
    }
    if (IS_DEV_MODE) {
      $DEBUG_REACTIVE_CONTEXTS.push(`[${key}]`);
    }
    $attr(api, element, key, arr[i][1], destructors);
    if (IS_DEV_MODE) {
      $DEBUG_REACTIVE_CONTEXTS.pop();
    }
  }
  return deferred;
}

function addProperties(
  api: DOMApi,
  properties: TagProp[],
  element: Node,
  seenKeys: Set<string> | null,
  destructors: Destructors,
  classNameModifiers: Attr[],
  setShadowMode: (value: NonNullable<ShadowRootMode>) => void,
) {
  for (let i = 0; i < properties.length; i++) {
    const key = properties[i][0];
    const value = properties[i][1];
    if (key === '') {
      classNameModifiers.push(value);
      continue;
    }
    if (SUPPORT_SHADOW_DOM) {
      if (key === 'shadowrootmode') {
        setShadowMode(value as NonNullable<ShadowRootMode>);
        continue;
      }
    }
    if (seenKeys !== null) {
      if (seenKeys.has(key)) {
        continue;
      }
      seenKeys.add(key);
    }
    if (IS_DEV_MODE) {
      $DEBUG_REACTIVE_CONTEXTS.push(`[${key}]`);
    }
    $prop(api, element, key, value, destructors);
    if (IS_DEV_MODE) {
      $DEBUG_REACTIVE_CONTEXTS.pop();
    }
  }
}

/**
 * Reactive dynamic tag-name wrapper for `$_tag(() => tagName, ...)`
 * (the `(element this.tag)` helper). Builds the element via the normal `_DOM`
 * path with the CURRENT resolved tag-name, then watches the tag-name formula:
 * when it changes, a fresh element is built (re-running the children thunks)
 * and swapped in at a stable anchor, and the old element is torn down with
 * everything that was rendered for it.
 * Returns a carrier (`RENDERED_NODES_PROPERTY`) so the caller's `renderElement`
 * positions the element + anchor like any other component output.
 */
function reactiveTagElement(
  fn: () => string,
  tagProps: Props,
  ctx: any,
  children: (ComponentReturnType | string | Cell | MergedCell | Function)[],
  api: DOMApi,
): any {
  // Subscribe to the tag-name's tracked deps. Pass the RAW resolved value to
  // `_DOM` (no coercion) so `_DOM`'s own validation throws the Ember-compatible
  // assertion for null/undefined/number/boolean tags (the throws-on-* tests).
  const tagCell = formula(() => fn(), 'reactive-element-tag');

  // Collect the top-level DOM nodes a `_DOM` result occupies. For an element it
  // is the element itself; for the empty-tag fragment it is the fragment's
  // children captured BEFORE insertion empties the fragment.
  const topNodesOf = (node: Node): Node[] => {
    if (node && (node as any).nodeType === 11 /* DocumentFragment */) {
      return Array.from((node as DocumentFragment).childNodes);
    }
    return [node];
  };

  // One build of the element, and the render-tree nodes it adds under `ctx`
  // (`built`), which a swap destroys:
  //   - a scope of its own, where `_DOM` registers the element's bindings and
  //     modifiers. It is the active render scope while the children thunks
  //     run, so the control flow at the top of the block they render (a list;
  //     an `{{#if}}` in the Ember dialect), which takes the active scope as
  //     its tree parent, is torn down with the scope;
  //   - what the thunks add under `ctx` themselves: the slot of the block the
  //     element wraps (`() => $_slot(…, ctx)`).
  // A build that throws (an invalid tag name, an error in the block) takes
  // what it added with it.
  const ctxId = ctx[COMPONENT_ID_PROPERTY];
  let built: ComponentLike[] = [];
  const build = (tag: unknown): Node => {
    const known = new Set(CHILD.get(ctxId));
    const added = () => {
      const nodes: ComponentLike[] = [];
      CHILD.get(ctxId)!.forEach((id) => {
        if (!known.has(id)) {
          nodes.push(TREE.get(id)!);
        }
      });
      return nodes;
    };
    const scope: any = {
      [$args]: {},
      [RENDERED_NODES_PROPERTY]: [] as Node[],
      [COMPONENT_ID_PROPERTY]: cId(),
      [RENDERING_CONTEXT_PROPERTY]: (ctx as any)[RENDERING_CONTEXT_PROPERTY] ?? null,
    };
    addToTree(ctx, scope);
    let node: Node;
    setParentContext(scope);
    try {
      node = _DOM(tag as any, tagProps, scope, children);
    } catch (error) {
      const partial = added();
      unregisterFromParent(partial);
      destroyElementSync(partial, false, api);
      throw error;
    } finally {
      setParentContext(null);
    }
    built = added();
    return node;
  };

  const initialTag = tagCell.value;
  const initialTopNodes = topNodesOf(build(initialTag));

  // Carrier holds the live nodes for positioning + teardown by the caller.
  // A trailing anchor comment is the stable swap target.
  const anchor = IS_DEV_MODE ? api.comment('element-tag') : api.comment();
  const carrier: any = {
    [$args]: {},
    [RENDERED_NODES_PROPERTY]: [...initialTopNodes, anchor] as Node[],
    [COMPONENT_ID_PROPERTY]: cId(),
    [RENDERING_CONTEXT_PROPERTY]: null,
  };
  addToTree(ctx, carrier);

  let lastTag: any = initialTag;
  let currentTopNodes: Node[] = initialTopNodes;
  let firstRun = true;

  const destructor = opcodeFor(tagCell, (value: any) => {
    if (firstRun) {
      firstRun = false;
      return;
    }
    // Reference-stable comparison; identical tag-name => nothing to do.
    if (value === lastTag) {
      return;
    }
    lastTag = value;
    const oldBuilt = built;
    const oldTopNodes = currentTopNodes;
    // Determine the live insertion point. Prefer the anchor (a stable trailing
    // comment); if it is detached (some host insertion paths drop trailing
    // anchors), fall back to the old element's parent + next sibling so the new
    // element lands in the same position.
    let parent = api.parent(anchor);
    let insertBefore: Node | null = anchor;
    if (!parent && oldTopNodes.length > 0) {
      const ref = oldTopNodes[0];
      parent = api.parent(ref);
      insertBefore = (ref as any).nextSibling ?? null;
    }
    // Build the replacement BEFORE removing the old nodes so a build-time throw
    // (invalid tag) leaves the existing DOM intact.
    const newTopNodes = topNodesOf(build(value));
    // Insert the new nodes at the live insertion point.
    if (parent) {
      for (let i = 0; i < newTopNodes.length; i++) {
        api.insert(parent, newTopNodes[i], insertBefore);
      }
    }
    // Destroy what the old build rendered (its modifiers, the block and the
    // block's components), then remove its DOM nodes.
    unregisterFromParent(oldBuilt);
    destroyElementSync(oldBuilt, false, api);
    for (let i = 0; i < oldTopNodes.length; i++) {
      const n = oldTopNodes[i];
      if (api.parent(n)) {
        api.destroy(n);
      }
    }
    currentTopNodes = newTopNodes;
    carrier[RENDERED_NODES_PROPERTY] = [...newTopNodes, anchor];
  });

  if (!tagCell.isConst) {
    registerDestructor(ctx, destructor);
    registerDestructor(ctx, () => {
      tagCell.destroy();
    });
  } else {
    tagCell.destroy();
    destructor();
  }

  return carrier;
}

// An element's events: the `...attributes` ones (forwarded modifiers and
// listeners) first, then its own, in source order (`$ev`: listeners,
// modifiers, text content).
function applyElementEvents(
  api: DOMApi,
  element: HTMLElement,
  tagProps: Props,
  destructors: Destructors,
): void {
  const splat = tagProps[3];
  if (typeof splat === 'object') {
    for (let i = 0; i < splat[2].length; i++) {
      $ev(api, element, splat[2][i][0], splat[2][i][1], destructors);
    }
  }
  for (let i = 0; i < tagProps[2].length; i++) {
    $ev(api, element, tagProps[2][i][0], tagProps[2][i][1], destructors);
  }
}

function _DOM(
  tag: string | (() => string),
  tagProps: Props,
  ctx: any,
  children: (ComponentReturnType | string | Cell | MergedCell | Function)[] = [],
): Node {
  NODE_COUNTER++;
  const api = initDOM(ctx);
  if (import.meta.env.DEV) {
    if (!api) {
      console.error('Unable to resolve root rendering context');
    }
  }
  // Reactive dynamic tag-name (`{{#let (element this.tag) as |Tag|}}<Tag>`):
  // the `(element ...)` helper compiles to `$_tag(() => this.tag, ...)`, i.e. a
  // FUNCTION tag. Route a function tag through a reactive wrapper: a `formula`
  // over `() => tag()` subscribes to the tag's tracked deps and an opcode tears
  // down + rebuilds the element (re-running the children thunks) whenever the
  // resolved tag-name changes. A tag that reads no tracked state captures no
  // deps → const → renders once + tears the opcode down (zero overhead, behaves
  // like a static element for `(element "h1")` literals).
  if (typeof tag === 'function') {
    return reactiveTagElement(tag as () => string, tagProps, ctx, children, api);
  }
  // `tag` is guaranteed non-function here (the branch above returned), so it is
  // already the resolved tag value.
  const resolvedTag = tag;
  // Validation for `(element ...)` helper: when the resolved tag is not a
  // non-empty string, surface the Ember-compatible assertion message so
  // assert.throws(/.../) in element-helper tests matches. Static elements
  // always pass `"h1"` / `"div"` literals, so this check is invisible to
  // them. Not gated on IS_DEV_MODE because lib builds tree-shake those.
  if (typeof resolvedTag !== 'string') {
    const detail =
      resolvedTag === null || resolvedTag === undefined || typeof resolvedTag === 'object'
        ? ''
        : ` (you passed \`${resolvedTag}\`)`;
    throw new Error(
      `The argument passed to the \`element\` helper must be a string${detail}`
    );
  }
  // Empty-string tag: `(element "")` renders children without a wrapping
  // element (matches Ember's element-helper semantics — the manager returns
  // null tagName, producing fragment-only output and discarding attributes).
  if (resolvedTag === '') {
    const fragment = api.fragment() as unknown as HTMLElement;
    for (let i = 0; i < children.length; i++) {
      renderElement(api, ctx, fragment, children[i] as any, null, true);
    }
    return fragment;
  }
  const element = api.element(resolvedTag) as HTMLElement;
  if (IS_DEV_MODE) {
    $DEBUG_REACTIVE_CONTEXTS.push(`${resolvedTag}`);
  }
  if (IN_SSR_ENV) {
    api.attr(element, 'data-node-id', String(NODE_COUNTER));
  }
  const destructors: Destructors = [];
  const classNameModifiers: Attr[] = [];
  let hasShadowMode: ShadowRootMode = null;

  const setShadowNode = (value: ShadowRootMode) => {
    hasShadowMode = value;
  };

  // Ember (native and compat): Glimmer applies an element's `type` attribute
  // after its other attributes and properties, on every element (at compile
  // time without `...attributes`, in `ComponentElementOperations.flush` with
  // them): a range input's `value` would otherwise be clamped to the default
  // min/max before `min` / `max` are set, and the attribute order shows in the
  // element's HTML (`<button id="action" type="button">`). Keys are claimed
  // once (`seenKeys`, and the compiler's unique own attributes), so at most one
  // `type` is deferred.
  const deferType = EMBER_NATIVE || WITH_EMBER_INTEGRATION;
  let deferredType: TagAttr | null = null;

  if ($_edp !== tagProps) {
    const hasSplatAttrs = typeof tagProps[3] === 'object';
    // `seenKeys` only deduplicates between statically-emitted props/attrs
    // and splat-attrs that the consumer forwards via `...attributes`. The
    // compiler guarantees uniqueness for the statically-emitted set, so
    // we only need a Set when splat attrs may collide. Passing null
    // signals "no dedup needed" to the inner loops, removing both the
    // Set allocation and the per-key has/add calls.
    const seenKeys: Set<string> | null = hasSplatAttrs ? new Set<string>() : null;
    // Ember (native and compat): Glimmer `...attributes` precedence
    // (splat-local.ts) — the local attributes written AFTER `...attributes` are
    // applied first and claim their keys; class values keep source order
    // (reordered below). Compat Ember's runtime-template wrapper resolves the
    // marker itself and strips it; a build-time template's `$_tag` is this one.
    const emberSplat = EMBER_NATIVE || WITH_EMBER_INTEGRATION;
    let classAfterSplat = true;
    let forwardedClasses = 0;
    if (emberSplat && hasSplatAttrs === true) {
      const plan = splatLocalPlan(tagProps[0], tagProps[1]);
      classAfterSplat = plan !== undefined && plan.classAfterSplat;
      if (plan !== undefined) {
        for (let i = 0; i < plan.keys.length; i++) {
          seenKeys!.add(plan.keys[i]!);
        }
        deferredType =
          addAttrs(api, plan.attrs as TagAttr[], element, null, destructors, deferType) ??
          deferredType;
        addProperties(
          api,
          plan.props as TagProp[],
          element,
          null,
          destructors,
          classNameModifiers,
          setShadowNode,
        );
      }
    }

    // Standalone gxt runs the element's events (its modifiers among them)
    // before its attributes; Ember runs them after (below).
    if (!emberSplat) {
      applyElementEvents(api, element, tagProps, destructors);
    }

    if (hasSplatAttrs === true) {
      deferredType =
        addAttrs(api, tagProps[3]![1], element, seenKeys, destructors, deferType) ??
        deferredType;
    }
    deferredType =
      addAttrs(api, tagProps[1], element, seenKeys, destructors, deferType) ?? deferredType;

    if (hasSplatAttrs === true) {
      addProperties(
        api,
        tagProps[3]![0],
        element,
        seenKeys,
        destructors,
        classNameModifiers,
        setShadowNode,
      );
      if (emberSplat) {
        forwardedClasses = classNameModifiers.length;
      }
    }
    addProperties(
      api,
      tagProps[0],
      element,
      seenKeys,
      destructors,
      classNameModifiers,
      setShadowNode,
    );
    if (emberSplat && !classAfterSplat && forwardedClasses !== 0) {
      // A class written before `...attributes` precedes the forwarded classes.
      classNameModifiers.push(...classNameModifiers.splice(0, forwardedClasses));
    }
  }

  mergeClassModifiers(api, element, classNameModifiers, destructors);

  if (deferredType !== null) {
    if (IS_DEV_MODE) {
      $DEBUG_REACTIVE_CONTEXTS.push('[type]');
    }
    $attr(api, element, 'type', deferredType[1], destructors);
    if (IS_DEV_MODE) {
      $DEBUG_REACTIVE_CONTEXTS.pop();
    }
  }

  // Ember (native and compat): Glimmer installs an element's modifiers after
  // its attributes, properties and classes are set (`type` included), so a
  // modifier sees the element the template describes and what it writes to an
  // attribute stays.
  if ((EMBER_NATIVE || WITH_EMBER_INTEGRATION) && $_edp !== tagProps) {
    applyElementEvents(api, element, tagProps, destructors);
  }

  if (SUPPORT_SHADOW_DOM) {
    let appendRef =
      hasShadowMode !== null
        ? isRehydrationScheduled()
          ? element.shadowRoot
          : element.attachShadow({ mode: hasShadowMode }) || element.shadowRoot
        : element;
    if (import.meta.env.SSR) {
      if (hasShadowMode) {
        const tpl = api.element('template');
        api.attr(tpl, 'shadowrootmode', 'open');
        api.insert(element, tpl);
        renderElement(api, ctx, tpl, children as any, null, true);
      } else {
        renderElement(api, ctx, appendRef!, children as any, null, true);
      }
    } else {
      for (let i = 0; i < children.length; i++) {
        renderElement(api, ctx, appendRef!, children[i] as any, null, true);
      }
    }
  } else {
    for (let i = 0; i < children.length; i++) {
      renderElement(api, ctx, element, children[i] as any, null, true);
    }
  }

  if (destructors.length) {
    // Batch variant avoids `...destructors` spread, which allocates an extra
    // arguments-collected array on every `_DOM` call (per element).
    registerDestructorBatch(ctx, destructors);
  }

  if (IS_DEV_MODE) {
    $DEBUG_REACTIVE_CONTEXTS.pop();
  }
  if (WITH_EMBER_INTEGRATION && !EMBER_NATIVE) {
    // Ember compat: a branch that throws while it renders keeps the elements
    // it built before the error (control-flow/branch-journal.ts).
    recordCreatedElement(element);
  }
  return element;
}

// `{{#in-element}}` render modes — the optional 4th argument to `$_inElement`.
//
// Backwards compatible: a 3-arg call (`mode === undefined`) keeps the historic
// glimmer-next behaviour — APPEND the block body into the target without
// clearing it (`innerHTML=''` on teardown). The mode argument makes the
// Ember/Glimmer `insertBefore=` contract first-class so a host no longer needs
// an out-of-band signalling channel:
//
//   IN_ELEMENT_APPEND (0) — append into the target, DON'T clear it. Ember's
//     `insertBefore=null`. Only the nodes this block rendered are removed on
//     teardown; any pre-existing content of the target is left intact.
//   IN_ELEMENT_CLEAR  (1) — clear the target's existing children, THEN render.
//     Glimmer/Ember default (`{{#in-element dest}}` with no `insertBefore`, or
//     the explicit `insertBefore=undefined`).
//
// A STRING mode carries an unsupported `insertBefore=<non-null>` literal (Ember
// only permits `null`): the runtime throws the Ember-parity assertion in dev
// and falls back to clear/replace in production.
export const IN_ELEMENT_APPEND = 0;
export const IN_ELEMENT_CLEAR = 1;

export function $_inElement(
  elementRef: HTMLElement | Cell<HTMLElement> | InElementFnArg,
  roots: (context: Component<any>) => (Node | ComponentReturnType)[],
  ctx: any,
  mode?: number | string,
) {
  // Unsupported `insertBefore=<non-null>` — the compiler passes the received
  // literal as a string mode. Ember only allows `null`: fail fast BEFORE any
  // rendering (mirrors the classic Glimmer build-time assert). Dev throws the
  // parity message; production degrades to the default clear/replace.
  if (typeof mode === 'string') {
    const message = `Can only pass null to insertBefore in in-element, received: ${mode}`;
    if (HOST_HOOKS.assert !== undefined) {
      // The host owns its assertion policy (Ember: `@ember/debug` assert —
      // throws in DEBUG builds, stripped in production).
      HOST_HOOKS.assert(message);
    } else if (IS_DEV_MODE) {
      throw new Error(message);
    }
    mode = IN_ELEMENT_CLEAR;
  }
  // Ember native runtime: the destination is resolved — and the block
  // rendered — when the in-element is MOUNTED (renderElement's mount hook),
  // in document order like Glimmer's append-as-you-go builder, not when the
  // enclosing template function builds its nodes: a destination created by
  // the same render (`document.getElementById(…)`, the root element itself)
  // exists and is in place by then, and content appended to the root element
  // lands after the content rendered before the in-element.
  const deferToMount = isNativeRuntime();
  const api = initDOM(ctx);
  // The render node the block's content goes with: the render context the
  // in-element is written in, or under the Ember native runtime the wrapper
  // below (see `renderInto`).
  let host = ctx;
  return component(
    function UnstableChildWrapper(this: Component<any>) {
      // See $BLOCK_WRAPPER_SYMBOL doc — native wrapper; don't let consumers
      // re-stamp our COMPONENT_ID with their root id. Set BEFORE `$_GET_ARGS`
      // so its `onComponentContextCreated` host-hook fire excludes this wrapper
      // (block wrappers are not user components).
      // @ts-expect-error symbol index
      this[$BLOCK_WRAPPER_SYMBOL] = true;
      $_GET_ARGS(this, arguments);
      if (IS_DEV_MODE) {
        // @ts-expect-error construct signature
        this.debugName = `InElement-${unstableWrapperId++}`;
      }
      // Propagate $_eval from parent context for deferred rendering
      if (WITH_DYNAMIC_EVAL) {
        // @ts-ignore $_eval may exist on ctx
        if (ctx?.$_eval) { this.$_eval = ctx.$_eval; }
      }
      // Ember dialect: an empty comment holds the block's place where it is
      // written, as Glimmer leaves one. It is the wrapper's node, so what the
      // block is written in has a node there: a component whose whole template
      // is the block has bounds, and a list row or a branch that starts or
      // ends with the block has a first and a last node.
      const place: Node[] = EMBER_NATIVE || WITH_EMBER_INTEGRATION ? [api.comment('')] : [];
      if (deferToMount) {
        host = this;
        // @ts-expect-error symbol index
        this[MOUNT_REPARSE_HOOK] = () => {
          // @ts-expect-error symbol index
          this[MOUNT_REPARSE_HOOK] = undefined;
          renderInElementBody();
        };
        return $_fin(place, this);
      }
      renderInElementBody();
      return $_fin(place, this);
    } as unknown as Component<any>,
    {},
    ctx,
  );

  function readDestination(): HTMLElement {
      if (isFn(elementRef)) {
        let result = elementRef();
        if (isFn(result)) {
          result = result();
        }
        if (result !== null && result !== undefined && isTagLike(result)) {
          return result.value;
        }
        return result;
      } else if (elementRef !== null && elementRef !== undefined && isTagLike(elementRef)) {
        return elementRef.value;
      }
      return elementRef;
  }

  // The block follows its destination, as Glimmer's in-element follows its
  // destination reference: when the destination changes, the block is taken
  // out of the old one and rendered again in the new one. It does so when the
  // destination is an expression (`{{#in-element this.target}}`, a cell), and
  // when it is read through a list row's item reference
  // (`{{#in-element item.target}}` in a positional or each-in row that is kept
  // for another item). A destination that reads nothing that can change is
  // read once.
  // Not for an expression under an Ember host outside the native runtime: the
  // block would render again outside of the host's render pass, which the
  // host's own in-element handles.
  function renderInElementBody() {
      const reads = itemReads;
      const appendRef = readDestination();
      const remove = renderInto(appendRef);
      registerDestructor(host, () => remove(false));
      if (
        itemReads !== reads ||
        ((deferToMount || !WITH_EMBER_INTEGRATION) && (isFn(elementRef) || isTagLike(elementRef)))
      ) {
        followDestination(host, readDestination, appendRef, remove, renderInto);
      }
  }

  // Render the block into `appendRef`; returns what takes it out again — and
  // destroys what it rendered, when the block moves to another destination
  // (else the render context's teardown destroys it).
  function renderInto(appendRef: HTMLElement): (destroyContent: boolean) => void {
      if (!appendRef) {
        if (deferToMount) {
          // Glimmer / Ember: a nullish destination is an assertion (a host
          // whose assert returns — a production build — renders nothing).
          const message = 'You cannot pass a null or undefined destination element to in-element';
          if (HOST_HOOKS.assert !== undefined) HOST_HOOKS.assert(message);
          else hostAssertFailed(message);
          return noTeardown;
        }
        if (IS_DEV_MODE) {
          const errMsg = `in-element: target element is null or undefined. isFn: ${isFn(elementRef)}, isTagLike: ${isTagLike(elementRef)}, fnResult: ${isFn(elementRef) ? String(elementRef()) : 'N/A'}`;
          console.error(errMsg);
        }
        return noTeardown;
      }
      // Clear/replace mode (Glimmer/Ember default): remove the target's
      // existing children before rendering our block body.
      if (mode === IN_ELEMENT_CLEAR) {
        appendRef.innerHTML = '';
      }
      // The block renders in a scope of its own, a render node below the
      // in-element, as Glimmer gives an in-element a block of its own. The
      // scope's rendered nodes are the block's nodes in the destination, and
      // no one else's: what the block removes when it leaves (`removeBlock`).
      // They are not rendered nodes of the context the in-element is written
      // in, so the first and the last node of the blocks around it are never
      // read from the destination.
      // Under the Ember native runtime the scope is also the in-element's
      // node in the render tree, with its destination and `insertBefore`:
      // what the block renders is listed there, and not among what the
      // enclosing component renders in place.
      const scope: any = deferToMount
        ? {
            [$args]: mode === IN_ELEMENT_APPEND ? { insertBefore: null } : {},
            [COMPONENT_ID_PROPERTY]: cId(),
            [RENDERED_NODES_PROPERTY]: [],
            [IN_ELEMENT_DESTINATION]: appendRef,
          }
        : {
            [COMPONENT_ID_PROPERTY]: cId(),
            [RENDERED_NODES_PROPERTY]: [],
          };
      if (WITH_DYNAMIC_EVAL) {
        if (ctx?.$_eval) scope.$_eval = ctx.$_eval;
      }
      addToTree(host, scope);
      // The block's elements are children of the destination and take its
      // namespace, as Glimmer's take the one of the element they are
      // appended to: SVG in an `<svg>`, MathML in a `<math>`, HTML in an
      // HTML element, wherever the in-element is written. The scope
      // provides that dom api when the in-element is written under another.
      const destinationApi = domApiFor(appendRef, appendRef.ownerDocument, api);
      if (destinationApi !== api) {
        provideContext(scope, RENDERING_CONTEXT, destinationApi);
      }
      let content;
      if (deferToMount) {
        // The scope is the active render scope while the block renders, as a
        // slot is for its block (`createSlot`): the control flow at the top of
        // the block (`{{#if}}` / `{{#each}}`) takes it as its tree parent.
        pushParentContext(scope);
        try {
          content = $_fin(roots(scope) as never, scope);
        } finally {
          popParentContext();
        }
      } else {
        content = $_fin(roots(scope) as never, scope);
      }
      // It is rendered as a render node: its rendered nodes are the block's
      // roots, with the text nodes of its text and bindings.
      renderElement(api, scope, appendRef, content as never);
      let removed = false;
      return (destroyContent: boolean) => {
        if (removed) return;
        removed = true;
        // The block's nodes leave the destination, from the first to the
        // last, read while its render nodes are alive.
        removeBlock(
          appendRef,
          blockEdge(scope, appendRef, true),
          blockEdge(scope, appendRef, false),
        );
        unregisterFromParent(content as unknown as ComponentLike);
        if (destroyContent) {
          if (!deferToMount) {
            // Outside the Ember native runtime a root of the block may be no
            // tree child of the scope (an Ember host's compiler hands the
            // control flow of a block another context): the roots are
            // destroyed themselves.
            destroyElementSync(
              (scope[RENDERED_NODES_PROPERTY] as Array<ComponentLike | Node>).slice(),
              false,
              api,
            );
          }
          destroyElementSync(content as unknown as ComponentLike, false, api);
        }
      };
  }
}

/**
 * The first (`fromStart`) / last node in `parent` of what the render node
 * `item` renders now: the live edge of a block, as Glimmer's `firstNode()` /
 * `lastNode()` of a block are. A node that is no child of `parent` (any more)
 * is none of them.
 */
function blockEdge(item: unknown, parent: Node, fromStart: boolean): Node | null {
  if (item === null || typeof item !== 'object') return null;
  if (typeof (item as Node).nodeType === 'number') {
    return (item as Node).parentNode === parent ? (item as Node) : null;
  }
  if (!EMBER_NATIVE && 'branchDomNodes' in item) {
    // An `{{#if}}` block outside the Ember native runtime, where its rendered
    // nodes are not kept live: its placeholder is its last node, and the
    // branch it renders now comes before it.
    const block = item as IfCondition;
    return (
      (fromStart
        ? (blockEdge(block.prevComponent, parent, true) ??
          blockEdge(block.branchDomNodes, parent, true))
        : null) ?? blockEdge(block.placeholder, parent, fromStart)
    );
  }
  const list = Array.isArray(item)
    ? item
    : ((item as Record<PropertyKey, unknown>)[RENDERED_NODES_PROPERTY] as unknown[] | undefined);
  if (!Array.isArray(list)) return null;
  const length = list.length;
  for (let i = 0; i < length; i++) {
    const found = blockEdge(list[fromStart ? i : length - 1 - i], parent, fromStart);
    if (found !== null) return found;
  }
  return null;
}

/**
 * Take a block out of `parent`: its nodes from `first` to `last`, as Glimmer
 * clears the bounds of a block. What is in `parent` before the first and
 * after the last node is not the block's, whoever put it there and when (the
 * destination's own content, another `{{#in-element}}` block). A block whose
 * nodes are gone (someone emptied the destination) takes nothing out.
 */
function removeBlock(parent: Node, first: Node | null, last: Node | null): void {
  if (first === null || last === null) return;
  if (first !== last && (first.compareDocumentPosition(last) & 4) === 0) return;
  let node: Node | null = first;
  while (node !== null) {
    const next: Node | null = node.nextSibling;
    parent.removeChild(node);
    if (node === last) return;
    node = next;
  }
}

function noTeardown(): void {}

/**
 * An `{{#in-element}}` block rendered into `current` (`remove` takes it out
 * again) that follows its destination: when `readDestination` gives another
 * one, the block moves there — it is taken out, its content destroyed, and
 * `render` renders it again.
 */
function followDestination(
  ctx: any,
  readDestination: () => HTMLElement,
  current: HTMLElement,
  remove: (destroyContent: boolean) => void,
  render: (destination: HTMLElement) => (destroyContent: boolean) => void,
): void {
  const watch = formula(readDestination, IS_DEV_MODE ? 'in-element:destination' : undefined);
  let first = true;
  const stop = opcodeFor(watch, (next) => {
    if (first) {
      first = false;
      return;
    }
    if (next === current) return;
    remove(true);
    current = next as HTMLElement;
    remove = render(current);
  });
  if (watch.isConst) {
    // The destination reads nothing that can change: there is nothing to
    // follow, and the in-element's own destructor removes the rendering.
    stop();
    watch.destroy();
    return;
  }
  // The block's content in the destination it moved to goes with the render
  // context (the in-element's own destructor removes the first rendering).
  registerDestructor(ctx, stop, () => {
    watch.destroy();
    remove(false);
  });
}

export function $_ucw(
  roots: (context: Component<any>) => (Node | ComponentReturnType)[],
  ctx: any,
): ComponentReturnType {
  return component(
    function UnstableChildWrapper(this: Component<any>) {
      // Tag this as a native block wrapper so consumers don't re-stamp our
      // COMPONENT_ID with their root id (see $BLOCK_WRAPPER_SYMBOL doc). Set
      // BEFORE `$_GET_ARGS` — its `onComponentContextCreated` host-hook fire
      // must exclude this wrapper (not a user component) — and BEFORE the body
      // (`roots(this)`) runs, since the body may invoke a consumer tag-render
      // path that reads this flag off `this` (ctx).
      // @ts-expect-error symbol index
      this[$BLOCK_WRAPPER_SYMBOL] = true;
      $_GET_ARGS(this, arguments);
      if (IS_DEV_MODE) {
        // @ts-expect-error construct signature
        this.debugName = `UnstableChildWrapper-${unstableWrapperId++}`;
      }
      // Propagate $_eval from parent context for deferred rendering
      // This ensures eval-based bindings work inside control flow blocks
      if (WITH_DYNAMIC_EVAL) {
        // @ts-ignore $_eval may exist on ctx
        if (ctx?.$_eval) { this.$_eval = ctx.$_eval; }
      }
      // Seed the wrapper's rendering context from the outer ctx *before* the
      // body runs. Otherwise raw <tag>s emitted directly in an each-body (e.g.
      // `{{#each list as |x|}}<li>...</li>{{/each}}`) call `initDOM(this)`
      // while `this` is not yet in PARENT/TREE (the wrapper is only added to
      // the tree by _component *after* its body returns), so getContext
      // walks an empty parent chain and returns null, crashing in `$_tag`.
      //
      // Resolving via `ctx` (the outer, already-tree-attached component)
      // short-circuits the lookup for all tag children inside the wrapper.
      if (!this[RENDERING_CONTEXT_PROPERTY] && ctx) {
        const resolved = (ctx as any)[RENDERING_CONTEXT_PROPERTY];
        if (resolved) {
          this[RENDERING_CONTEXT_PROPERTY] = resolved as DOMApi;
        } else {
          // Fall back to initDOM on the outer ctx, which walks its own tree.
          try {
            this[RENDERING_CONTEXT_PROPERTY] = initDOM(ctx);
          } catch {
            /* noop — leave unset; body may still succeed */
          }
        }
      }
      try {
        setParentContext(this);
        return $_fin(roots(this), this);
      } finally {
        setParentContext(null);
      }
    } as unknown as Component<any>,
    {},
    ctx,
  ) as ComponentReturnType;
}

// ---------------------------------------------------------------------------
// Node-thunk marker
//
// In Glimmer-compat mode the compiler wraps DOM-producing children of a
// component in a lazy thunk — `() => $_tag(...)`, `() => $_c(...)`,
// `() => $_dc(...)`, `() => $_each(...)` — so they sit alongside plain
// reactive-text getters (`() => this.title`) in the same children array.
// A host (e.g. the Ember integration) that walks such an array must decide,
// for every function it finds, whether to INVOKE it (DOM producer) or wrap it
// in a reactive effect (text getter). Historically that decision was made by
// `fn.toString()` source-sniffing for `$_tag(`/`$_c(`/`$_dc(`/`$_eachSync(`,
// which FALSE-NEGATIVES under production minification because the `$_*`
// imports are renamed to short locals (`a(`, `c(`, …) and the substrings no
// longer appear — a real DOM thunk gets `String()`-ed into the document
// (`[object DocumentFragment]` / lost DOM).
//
// `$_nt` lets the compiler mark the thunk it KNOWS is a node producer, so the
// host reads a stable, minification-proof flag (`isNodeThunk`) instead of the
// source text. The marker is a plain string-keyed property: terser is
// configured with `mangle.properties:false`, so the key survives minification
// verbatim, and the `$_`-prefixed name will not collide with host data.
const NODE_THUNK_FLAG = '$_isNode';

/**
 * Mark `fn` as a node-producing thunk and return it (identity).
 * Emitted by the compiler around component-child DOM producers in compat mode.
 */
export function $_nt<T extends Function>(fn: T): T {
  (fn as any)[NODE_THUNK_FLAG] = true;
  return fn;
}

/**
 * True when `fn` is a thunk the compiler marked as DOM-producing (via `$_nt`).
 * Hosts call this instead of `.toString()` source-sniffing — it is
 * minification-proof.
 */
export function isNodeThunk(fn: unknown): boolean {
  return typeof fn === 'function' && (fn as any)[NODE_THUNK_FLAG] === true;
}

// ---------------------------------------------------------------------------
// Named-block thunk marker
//
// A specialisation of the node-thunk marker for the compat-mode NAMED-BLOCK
// factory child. In Glimmer-compat mode a `<:header …>…</:header>` slot inside
// a component compiles to a lazy thunk producing `$_tag(':header', …)` — the
// `:`-prefixed tag the runtime turns into a `__isNamedBlock` marker object. A
// host (the Ember bridge) that walks a component's children must, for every
// such thunk, (a) recognise it is a named-block factory and (b) learn the slot
// NAME so it can route the block to the right slot. Historically that was done
// by `fn.toString().includes("$_tag(':")` + evaluating the result — the SAME
// minification-fragile source-sniff the plain node-thunk marker retired (the
// `$_*` imports rename to short locals, so `$_tag(':` no longer appears).
//
// `$_nbt(fn, name)` marks the thunk with the slot name in a plain string-keyed
// property (`$_namedBlock`), which — like `$_isNode` — survives terser
// (`mangle.properties:false`). It is a SUPERSET of `$_nt`: it also sets the
// node-thunk flag, because a named-block factory must still be INVOKED (not
// treated as a reactive text getter) to yield its marker object, so
// `isNodeThunk` stays true for it. Hosts read `getNamedBlockName(fn)` for both
// the "is a named block?" decision and the name — one minification-proof
// signal, no source text.
const NAMED_BLOCK_FLAG = '$_namedBlock';

/**
 * Mark `fn` as a named-block factory thunk carrying slot `name`, and return it
 * (identity). Emitted by the compiler around a compat-mode `<:name>` block's
 * `$_tag(':name', …)` producer. Also sets the node-thunk flag ($_nt superset)
 * so `isNodeThunk(fn)` stays true (the factory must be invoked to yield its
 * `__isNamedBlock` marker).
 */
export function $_nbt<T extends Function>(fn: T, name: string): T {
  (fn as any)[NODE_THUNK_FLAG] = true;
  (fn as any)[NAMED_BLOCK_FLAG] = name;
  return fn;
}

/**
 * The slot name of a thunk the compiler marked as a named-block factory (via
 * `$_nbt`), or `null` when `fn` is not a named-block factory. Hosts call this
 * instead of `.toString()` source-sniffing `$_tag(':` — it is
 * minification-proof, and returns the slot name directly.
 */
export function getNamedBlockName(fn: unknown): string | null {
  if (typeof fn === 'function') {
    const name = (fn as any)[NAMED_BLOCK_FLAG];
    if (typeof name === 'string') return name;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Argument-thunk marker
//
// In IS_GLIMMER_COMPAT_MODE a component's named args are built by the compiler
// (`buildArgsObject`) as an object whose reactive values are zero-arg THUNKS —
// `{ title: () => this.title }` — that the arg-access layer (`ArgProxyHandler`
// in prod, the DEV `$_args` getter) INVOKES on read to yield the live value.
//
// The historical arg layer invoked ANY function-valued arg. That cannot tell a
// compiler-emitted reactive thunk (`() => this.title`) apart from a function
// that is itself the arg VALUE — an action/closure passed through from a host
// (the Ember bridge forwards a bound `() => this.incrementProperty(...)`), or
// the bound function a `{{fn}}` / helper result resolves to. Invoking those
// calls the user's action on every arg read (emberjs/ember.js#21340, contextual
// components "renders with dot path and updates attributes": 4/8/15/22
// instead of 1/1/2/3) and loses the function the consumer actually wanted.
//
// `$_argThunk` lets the compiler MARK the thunks it KNOWS are reactive arg
// getters, so the arg layer invokes ONLY branded thunks and passes every other
// function value through unchanged. The marker is a plain string-keyed property
// (like `$_isNode`): terser runs with `mangle.properties:false`, so the key
// survives minification verbatim and the `$_`-prefix will not collide with host
// data. Identity at runtime; a no-op on non-functions so wrapping a folded
// literal/eager value is harmless.
if (IS_DEV_MODE) {
  function buildGraph(
    obj: Record<string, unknown>,
    root: any,
    children: Set<number>,
  ) {
    if (root === null) {
      console.info('root is null', TREE);
      return obj;
    }
    const name =
      root.debugName || root?.constructor?.name || root?.tagName || 'unknown';
    if (children.size === 0) {
      obj[name] = null;
      return obj;
    }
    obj[name] = Array.from(children, (child) => {
      return buildGraph({}, child, CHILD.get(child) ?? new Set());
    });
    return obj;
  }

  function drawTreeToConsole() {
    const rootIds: number[] = [];
    PARENT.forEach((ref, id) => {
      if (ref === null) {
        rootIds.push(id);
      }
    });
    const roots = rootIds.map((id) => TREE.get(id)!);
    const ref = buildGraph(
      {} as Record<string, unknown>,
      roots[0],
      CHILD.get(roots[0]![COMPONENT_ID_PROPERTY]) ?? new Set(),
    );
    console.log(JSON.stringify(ref, null, 2));
  }
  if (!import.meta.env.SSR) {
    window.drawTreeToConsole = drawTreeToConsole;
  }
}

if (!import.meta.env.SSR) {
  if (IS_DEV_MODE) {
    // @ts-expect-error global
    window.utils = {
      runDestructors,
    };
    window.hotReload = createHotReload(component);
  }
}

export function $_GET_SCOPES(hashOrCtx: Record<string, unknown> | any, ctx?: any) {
  // If context is provided, get scope from ctx[$args].$_scope
  if (ctx) {
    const scopeValue = ctx[$args]?.[CONSTANTS.SCOPE_KEY];
    // Support both function-based scope (() => [scope]) and direct scope objects
    if (typeof scopeValue === 'function') {
      return scopeValue() || [];
    }
    return scopeValue ? [scopeValue] : [];
  }
  // Legacy: get scope from hash getter
  return hashOrCtx[CONSTANTS.SCOPE_KEY]?.() || [];
}

// Allocate only when a manager accepts a constructor and the host registry
// does not identify it. Only class syntax is stable across registrations.
let helperClassCache: WeakMap<Function, boolean> | undefined;

function isCompatHelperDefinition(value: Function & { create?: unknown }): boolean {
  const kind = HOST_HOOKS.classifyContent?.(value);
  if (kind === 'helper') return true;
  if (!value.prototype) return false;

  // A content classifier can leave classic helpers unclassified. Their
  // factory and instance methods survive downlevel compilation to ES5.
  if (
    kind == null &&
    typeof value.create === 'function' &&
    typeof value.prototype.compute === 'function'
  ) {
    return true;
  }

  const cache = helperClassCache ??= new WeakMap();
  let isClass = cache.get(value);
  if (isClass === undefined) {
    isClass = /^class\b/.test(Function.prototype.toString.call(value));
    cache.set(value, isClass);
  }
  return isClass;
}

export const $_maybeHelper = (
  value: any,
  args: any[],
  _hashOrCtx?: Record<string, unknown> | any, // Hash object for known bindings, context for unknown, or undefined
  _maybeCtx?: any, // Optional 4th arg: context when 3rd arg is hash for unknown bindings
  _site?: number, // EMBER_NATIVE: per-template call-site index (host per-call-site state)
  _labels?: ArgLabels, // EMBER_ARG_LABELS: the source paths of the arguments
) => {
  // Determine context and hash based on arguments:
  // - 4 args: _hashOrCtx is hash, _maybeCtx is context (unknown binding with named args)
  // - 3 args with context: _hashOrCtx is context (unknown binding without named args)
  // - 3 args with hash: _hashOrCtx is hash (known binding)
  // - 2 args: no hash or context
  const isCtxIn3rd = !_maybeCtx
    && _hashOrCtx
    && typeof _hashOrCtx === 'object'
    && (_hashOrCtx.hasOwnProperty('$_eval')
      || _hashOrCtx.hasOwnProperty($args)
      || _hashOrCtx[$args] !== undefined);
  const _ctx = _maybeCtx ?? (isCtxIn3rd ? _hashOrCtx : undefined);
  // Default _hash to empty object when not provided
  const _hash = _maybeCtx ? _hashOrCtx : (isCtxIn3rd ? {} : (_hashOrCtx ?? {}));
  if (EMBER_NATIVE) {
    // Ember native layer (G4): the host helper manager owns EVERY helper value
    // it claims — plain functions (Ember's default helper manager: positional
    // arguments + the named hash as a trailing argument), setHelperManager /
    // class-based helpers, curried helpers and built-in keyword names. The
    // compiler passes literal-or-thunk arguments, the render context and the
    // call-site index (`$_maybeHelper(ref, [args], {named}, ctx, site)`).
    // An argument-less `{{Comp}}` whose value is a COMPONENT (Glimmer's
    // ambiguous append, G15): the value itself — the content binding renders
    // it as a component instead of invoking it as a helper.
    if (
      args.length === 0 &&
      Object.keys(_hash).length === 0 &&
      isContentComponent(value)
    ) {
      return value;
    }
    if ($_MANAGERS.helper.canHandle(value)) {
      return $_MANAGERS.helper.handle(value, args, _hash, _ctx, _site, _labels);
    }
  }
  if (typeof value === 'function') {
    if (value.helperType === 'ember') {
      // @ts-expect-error amount of args
      const hash = $_args(_hash, false);
      const helper = new value();
      return (...runtimeArgs: any[]) => {
        return helper.compute.call(helper, $_unwrapArgs(runtimeArgs), hash);
      };
    }
    if (isHostFunctionalHelper(value)) {
      // @ts-expect-error amount of args
      const hash = $_args(_hash, false);
      return (...runtimeArgs: any[]) => {
        return value($_unwrapArgs(runtimeArgs), hash);
      };
    }
    // A compat manager may accept every function. Use the host's explicit
    // helper classification so ordinary functions keep their spread arguments.
    if (
      WITH_EMBER_INTEGRATION &&
      !EMBER_NATIVE &&
      $_MANAGERS.helper.canHandle(value) &&
      isCompatHelperDefinition(value)
    ) {
      // With the render context and the site of the call, when it has them (a
      // content unit invoking its helper value passes itself): the host can
      // keep the helper's instance there and destroy it with that context.
      return _ctx === undefined
        ? $_MANAGERS.helper.handle(value, args, _hash)
        : $_MANAGERS.helper.handle(value, args, _hash, _ctx, _site);
    }
    return value(...$_unwrapArgs(args));
  }

  if (WITH_EMBER_INTEGRATION) {
    if ($_MANAGERS.helper.canHandle(value)) {
      return $_MANAGERS.helper.handle(value, args, _hash);
    }
  }

  if (typeof value === 'string') {
    // @ts-expect-error amount of args
    const hash = $_args(_hash, false);

    // Dynamic eval - resolve the value directly (tree-shaken when WITH_DYNAMIC_EVAL=false)
    if (WITH_DYNAMIC_EVAL) {
      // The outer getter from compiled code handles reactivity
      // Check ctx.$_eval first (passed directly, avoids closure overhead)
      // Then fall back to the host hook / globalThis.$_eval for initial render
      // @ts-expect-error $_eval may exist on ctx
      const evalFn = _ctx?.$_eval ?? HOST_HOOKS.dynamicEval ?? globalThis.$_eval;
      if (typeof evalFn === 'function') {
        try {
          const result = evalFn(value);
          // If result is a function (helper), call it with args
          return typeof result === 'function'
            ? result(...$_unwrapArgs(args))
            : result;
        } catch (e) {
          // ReferenceError is expected for undefined variables - suppress silently
          // Other errors may indicate bugs - warn in dev mode
          if (IS_DEV_MODE && !(e instanceof ReferenceError)) {
            console.warn(`[gxt] eval resolution error for "${value}":`, e);
          }
          return undefined;
        }
      }
    }

    const scopes = $_GET_SCOPES(hash, _ctx);
    for (let i = 0; i < scopes.length; i++) {
      const scope = scopes[i];
      if (value in scope) {
        const scopeVal = scope[value];
        return typeof scopeVal === 'function'
          ? scopeVal(...$_unwrapArgs(args))
          : scopeVal;
      }
    }
  }

  return value;
};

// A modifier's argument in gxt's own modifier paths (a curried modifier, a
// modifier no host manager claims): read by shape — every function without a
// prototype is a getter — in every build. (A host manager reads the arguments
// of the modifiers it claims itself.)
// Without the Ember dialect that is the helper argument rule itself.
function unwrapModifierArg(value: unknown): unknown {
  return WITH_EMBER_INTEGRATION
    ? readArgument(value, typeof value === 'function' && !value.prototype)
    : $_unwrapHelperArg(value);
}

function unwrapModifierArgs(args: any[]): any[] {
  return unwrapEach(args, unwrapModifierArg);
}

export function $_unwrapArgs(args: any[]): any[] {
  return unwrapEach(args, $_unwrapHelperArg);
}

function unwrapEach(args: any[], unwrap: (value: unknown) => unknown): any[] {
  for (let i = 0; i < args.length; i++) {
    args[i] = unwrap(args[i]);
  }
  return args;
}

// Host-registerable reporter for component-construction errors. Hosts (e.g.
// the Ember integration) call `setComponentRenderErrorReporter` once at module
// init to be notified when a thrown error from inside `_component(...)` is
// about to be silently recovered with a placeholder. The reporter MAY throw to
// bypass the recovery and propagate the error up to the caller. The reporter
// MUST NOT throw a non-Error; reporter throws of any other type are caught and
// dev-logged so they don't replace the original error path silently.
export type ComponentRenderErrorReporter = (
  error: unknown,
  context: { component: unknown; args: Record<string, unknown> },
) => void;

let _componentRenderErrorReporter: ComponentRenderErrorReporter | null = null;

export function setComponentRenderErrorReporter(reporter: ComponentRenderErrorReporter | null): void {
  _componentRenderErrorReporter = reporter;
}

// `scope`: the render-tree node the component is rendered in, which is its
// tree parent and the active scope while it renders; `ctx` unless the caller
// renders it in a scope of its own (`$_dc`).
function component(
  comp: ComponentReturnType | Component | typeof Component,
  args: Record<string, unknown>,
  ctx: Component<any> | Root,
  scope: ComponentLike = ctx as unknown as ComponentLike,
) {
  let label = IS_DEV_MODE
    ? `${
        // @ts-expect-error debugName may not exist
        comp.debugName || comp.name || comp.constructor.name
      }`
    : '';
  if (TRY_CATCH_ERROR_HANDLING) {
    try {
      if (IS_DEV_MODE) {
        $DEBUG_REACTIVE_CONTEXTS.push(label);
        const getCircularReplacer = () => {
          const seen = new WeakSet();
          return (_: string, value: unknown) => {
            if (typeof value === 'object' && value !== null) {
              if (seen.has(value)) {
                return;
              }
              seen.add(value);
            }
            return value;
          };
        };
        label = `<${label} ${JSON.stringify(args, getCircularReplacer)} />`;
      }
      // @ts-expect-error uniqSymbol as index
      const fw = args[$PROPS_SYMBOL] as unknown as FwType;
      setParentContext(scope);
      return _component(comp, args, fw, ctx, scope);
    } catch (e) {
      if (import.meta.env.SSR) {
        throw e;
      }
      if (isRehydrationScheduled()) {
        throw e;
      }
      // Notify the host-registered reporter (if any) BEFORE the dev/prod
      // recovery substitution. The reporter MAY throw to bypass recovery —
      // a re-throw here propagates out of this catch, replacing the original
      // exception. Hosts use this to maintain integration-side state (queues,
      // counters) and/or to force the original error to surface for
      // `assert.throws`-style tests. No reporter registered = no behavior
      // change (current dev overlay / prod placeholder paths run unchanged).
      if (_componentRenderErrorReporter !== null) {
        _componentRenderErrorReporter(e, { component: comp, args });
      }
      if (IS_DEV_MODE) {
        debugger;
        let ErrorOverlayClass = customElements.get('vite-error-overlay');
        let errorOverlay!: HTMLElement;
        try {
          // @ts-expect-error message may not exist or be read-only
          e.message = `${label}\n${e.message}`;
        } catch {
          // Some errors have read-only message property
        }
        if (!ErrorOverlayClass) {
          errorOverlay = document.createElement('pre');
          // @ts-expect-error stack may not exit
          errorOverlay.textContent = `${label}\n${e.stack ?? e}`;
          errorOverlay.setAttribute(
            'style',
            'color:red;border:1px solid red;padding:10px;background-color:#333;',
          );
        } else {
          errorOverlay = new ErrorOverlayClass(e, true);
        }
        console.error(label, e);

        return {
          [RENDERED_NODES_PROPERTY]: [errorOverlay],
        };
      } else {
        return {
          [RENDERED_NODES_PROPERTY]: [new HTMLBrowserDOMApi(document).text(String((e as unknown as { message: string}).message))],
        };
      }
    } finally {
      setParentContext(null);
      if (IS_DEV_MODE) {
        $DEBUG_REACTIVE_CONTEXTS.pop();
      }
    }
  } else {
    // @ts-expect-error uniqSymbol as index
    const fw = args[$PROPS_SYMBOL] as unknown as FwType;
    // Direct push/pop avoids the per-call branch inside setParentContext.
    // Construction fires once per component; the try/finally still needed
    // so a throwing user constructor doesn't unbalance the parent stack.
    pushParentContext(scope);
    try {
      return _component(comp, args, fw, ctx, scope);
    } finally {
      popParentContext();
    }
  }
}

function _component(
  _comp: ComponentReturnType | Component | typeof Component,
  args: Record<string, unknown>,
  fw: FwType,
  ctx: Component<any> | Root,
  scope: ComponentLike,
) {
  let startTagId = 0;
  if (IS_DEV_MODE) {
    startTagId = getTagId();
  }
  let comp = _comp;
  if (WITH_EMBER_INTEGRATION) {
    if ($_MANAGERS.component.canHandle(_comp)) {
      comp = $_MANAGERS.component.handle(_comp, args, fw, ctx)!;
    }
  }
  if (IS_GLIMMER_COMPAT_MODE) {
    // A component the Ember compat manager rendered on the spot (its
    // template-only components): handle() returns the DOM, a node or an array
    // of nodes, which is the component's output. Constructing it would throw.
    // (The native layer's managers never return DOM; a statement of its own,
    // so that it folds away without WITH_EMBER_INTEGRATION and under
    // EMBER_NATIVE.)
    if (
      WITH_EMBER_INTEGRATION &&
      !EMBER_NATIVE &&
      comp !== _comp &&
      (Array.isArray(comp) || typeof (comp as { nodeType?: unknown }).nodeType === 'number')
    ) {
      return comp;
    }
    // The compat manager's handle() returns a rendering closure for string
    // component names (e.g., $_c('FooBar', ...)). This closure returns DOM
    // nodes directly — it's NOT a constructible class. Detect this case and
    // invoke the closure immediately, returning its result as the component
    // output. Without this, _component tries to construct the closure as a
    // class, which crashes on `$template in instance`.
    if (typeof comp === 'function' && comp !== _comp && comp.prototype === undefined) {
      const result = (comp as any)();
      if (result !== null && result !== undefined && (result instanceof Node || Array.isArray(result) || typeof result !== 'function')) {
        if (IS_DEV_MODE) {
          if (!COMPONENTS_HMR.has(comp as any)) {
            COMPONENTS_HMR.set(comp as any, new Set());
          }
        }
        return result;
      }
    }
  } else {
    if (isTagLike(comp)) {
      comp = comp.value;
    }
  }
  if (IS_DEV_MODE) {
    if (!COMPONENTS_HMR.has(comp as any)) {
      COMPONENTS_HMR.set(comp as any, new Set());
    }
  }
  let instance =
    // @ts-expect-error construct signature
    comp.prototype === undefined
      ? // @ts-expect-error construct signature
        comp(args, fw)
      : // @ts-expect-error construct signature
        new (comp as unknown as Component<any>)(args, fw);
  if (isFn(instance)) {
    instance = new instance(args, fw);
  }
  if ($template in instance) {
    addToTree(scope, instance, 'from $template');
    const result = (
      instance[$template] as unknown as () => ComponentReturnType
    )(
      // @ts-expect-error
      args,
    );
    if (IS_DEV_MODE) {
      // @ts-expect-error new
      instance.debugName = comp.name;
      const bucket = {
        parent: ctx,
        instance: result,
        args,
        tags: tagsFromRange(startTagId),
      };
      COMPONENTS_HMR.get(comp as any)?.add(bucket);
      registerDestructor(ctx, () => {
        COMPONENTS_HMR.get(comp as any)?.delete(bucket);
      });
      setBounds(result);
    }
    return result;
  } else if (instance) {
    addToTree(scope, instance, 'from !$template');

    if (IS_DEV_MODE) {
      setBounds(instance);
    }
  } else {
    if (IS_DEV_MODE) {
      throw new Error(`Unknown Instance`);
    }
  }
  if (IS_DEV_MODE) {
    COMPONENTS_HMR.get(comp as any)?.add({
      parent: ctx,
      instance: instance,
      args,
      tags: tagsFromRange(startTagId),
    });
  }
  return instance;
}

/**
 * Ember dialect (WITH_EMBER_INTEGRATION): a param `createSlot` hands a block as
 * a reference — the formula of a param that can change. The compiler reads
 * every block param of an Ember-dialect slot through `$__bpv`, which reads
 * such a reference and passes any other value as it is. `followsItem`: its
 * value was read through a list row's item reference (`isItemSlotParam`).
 */
class SlotParamReference extends MergedCell {
  followsItem: boolean;
  constructor(fn: () => unknown, followsItem: boolean, debugName?: string) {
    super(fn, debugName);
    this.followsItem = followsItem;
  }
}

/**
 * The value of a block param `param` an Ember-dialect slot function received:
 * the current value of a param reference `createSlot` passed (its read is
 * tracked, so a binding that reads the param follows it), else `param`. As in
 * Glimmer, where a block param is a reference, the block keeps its DOM and
 * component instances when the yielded value changes; only what reads it
 * updates. Without the Ember dialect there are no references: `param` itself.
 */
export function $__bpv(param: unknown): unknown {
  return WITH_EMBER_INTEGRATION && param instanceof SlotParamReference
    ? param.value
    : param;
}

/**
 * Whether `param` is a param reference `createSlot` passed for a value read
 * through a list row's item reference: another item's value can come to stand
 * in it while the block stays. The components the block renders follow it
 * through their arguments; a host that creates a component of the block
 * inside a tracked renderable (Ember compat renders a by-name component of a
 * block as such a thunk) creates it untracked, so that the renderable — and
 * the component — does not depend on what the component read.
 */
export function isItemSlotParam(param: unknown): boolean {
  return WITH_EMBER_INTEGRATION && param instanceof SlotParamReference && param.followsItem;
}

// Whether the params of the slot `createSlot` built last read a list row's
// item reference (`itemReads`).
let slotParamsReadItem = false;

function createSlot(
  value: Slots[string],
  params: () => unknown[],
  name: string,
  ctx: any,
) {
  if (IS_DEV_MODE) {
    $DEBUG_REACTIVE_CONTEXTS.push(`:${name}`);
  }
  const slotContext = {
    [$args]: {},
    [RENDERED_NODES_PROPERTY]: [],
    [COMPONENT_ID_PROPERTY]: cId(),
    [RENDERING_CONTEXT_PROPERTY]: null,
  };
  // @ts-expect-error slot return type
  addToTree(ctx, slotContext);
  const formulasToDestroy: MergedCell[] = [];
  // A computation the slot is built in (a host binding that renders it) and
  // what it read before the params.
  const tracker = WITH_EMBER_INTEGRATION ? getTracker() : null;
  const trackerSize = tracker !== null ? tracker.size : 0;
  // A param read through a list row's item reference (a positional
  // `{{#each}}` or `{{#each-in}}` row, kept while another item comes to stand
  // at it) can be replaced by another object. Only the item reference runtime
  // makes such references; their reads are counted (`itemReads`).
  const reads = itemReads;
  const initial = params();
  const readsItem = itemReads !== reads;
  const paramsArray = initial.map((_, i) => {
    const read = () => params()[i];
    const v = WITH_EMBER_INTEGRATION
      ? new SlotParamReference(read, readsItem, IS_DEV_MODE ? `slot:param:${i}` : undefined)
      : formula(read, `slot:param:${i}`);
    const value = v.value;
    if (v.isConst) {
      v.destroy();
      return value;
    }
    if (typeof value === 'object' && !(WITH_EMBER_INTEGRATION && readsItem)) {
      // An object is passed as the value it has now: the block's reads of its
      // members stay reactive. (A standalone block that reads an item
      // reference is rendered again for another object: the follow runtime's
      // `followSlot`.)
      v.destroy();
      return value;
    }
    // A primitive is passed as its formula, which the block reads where it
    // renders it; under the Ember dialect, an object read through an item
    // reference too, which the block reads through `$__bpv`.
    formulasToDestroy.push(v);
    return v;
  });
  // The item references the params read: the computation the slot is built in
  // does not depend on them, nor on the block's reads of the params (the
  // block follows them through its param references), or another item coming
  // to stand at the row would render the block again — with new component
  // instances, where Glimmer only updates the param. Every other read stays,
  // an item reference the computation read before and one the block reads for
  // a reason of its own.
  const paramReferences =
    tracker !== null && readsItem ? paramRefs!(tracker, trackerSize) : null;
  if (formulasToDestroy.length > 0) {
    registerDestructor(slotContext, () => {
      for (const f of formulasToDestroy) {
        f.destroy();
      }
    });
  }
  let elements: ReturnType<Slots[string]> = [];
  if (value) {
    if (EMBER_NATIVE) {
      // Under the Ember native runtime the slot is the active render scope
      // while its block renders, like every other block scope (an `{{#if}}`
      // branch, a list row, a block wrapper). The control flow at the top of
      // the block (`{{#if}}` / `{{#each}}`, which the compiler hands the
      // component whose template holds the block) takes the active scope as
      // its tree parent when that scope is below the component
      // (`nativeTreeParent`): it belongs to the slot, beside the components
      // of the block, which are created in it. Without this the active scope
      // is the one the yielding component was invoked in, and the block's
      // control flow hangs beside that component: the render tree lists its
      // content outside the component that renders it, and a context the
      // component provides does not reach it.
      pushParentContext(slotContext as unknown as ComponentLike);
      try {
        elements = value(...[slotContext, ...paramsArray]);
      } finally {
        popParentContext();
      }
    } else {
      elements = value(...[slotContext, ...paramsArray]);
    }
  }
  if (paramReferences !== null) {
    for (const reference of paramReferences) tracker!.delete(reference);
  }
  // Set after the block rendered (which may build slots of its own).
  slotParamsReadItem = readsItem;
  if (IS_DEV_MODE) {
    $DEBUG_REACTIVE_CONTEXTS.pop();
    // @ts-expect-error
    slotContext.debugName = `slot:${name}`;
    // @ts-expect-error
    slotContext.debugInfo = {
      parent: ctx,
      params,
      name,
    };
  }

  // @ts-expect-error slot return type
  return $_fin(elements, slotContext);
}

/**
 * Render the block `value` with the yielded `params` (`createSlot`).
 *
 * Under the Ember dialect a param that can change reaches the block as a
 * reference, so the block follows it in place. A standalone block gets an
 * object param as the value it has when it renders; when the params are read
 * through a list row's item reference, the row can be kept for another item,
 * and the item reference follow runtime (`@lifeart/gxt/item-references`, a
 * build has it when a template keys a list by position) renders the block
 * again, in place, whenever an object param is replaced or a param turns from
 * a primitive into an object or back.
 */
function renderSlot(
  value: Slots[string],
  params: () => unknown[],
  name: string,
  ctx: any,
) {
  const result = createSlot(value, params, name, ctx);
  // (Set only when the item reference runtime is installed.)
  return WITH_EMBER_INTEGRATION || !slotParamsReadItem
    ? result
    : followSlot!(
        result as unknown as ComponentLike,
        () => createSlot(value, params, name, ctx) as unknown as ComponentLike,
        params,
        name,
        ctx,
      );
}

function slot(name: string, params: () => unknown[], $slot: Slots, ctx: any) {
  if (!(name in $slot)) {
    const api = initDOM(ctx);
    const slotPlaceholder: Comment = IS_DEV_MODE
      ? api.comment(`slot-{{${name}}}-placeholder`)
      : api.comment('');
    let isRendered = false;
    let isSettled = false;
    let slotValue: Slots[string] = () => [];
    Object.defineProperty($slot, name, {
      set(value: Slots[string]) {
        isSettled = true;
        if (IS_DEV_MODE) {
          if (isRendered) {
            throw new Error(`Slot ${name} is already rendered`);
          }
        }
        slotValue = value;

        const slotRoots = renderSlot(slotValue, params, name, ctx);
        renderElement(
          api,
          ctx,
          api.parent(slotPlaceholder)!,
          slotRoots as any,
          slotPlaceholder,
        );
        isRendered = true;
      },
      get() {
        if (isSettled) {
          return slotValue;
        }
        return undefined;
      },
    });
    return slotPlaceholder;
  }
  return renderSlot($slot[name], params, name, ctx);
}

function getRenderTargets(api: DOMApi, debugName: string) {
  const ifPlaceholder = IS_DEV_MODE ? api.comment(debugName) : api.comment('');
  let outlet = isRehydrationScheduled()
    ? api.parent(ifPlaceholder) || api.fragment()
    : api.fragment();

  if (!ifPlaceholder.isConnected) {
    api.insert(outlet, ifPlaceholder);
  }

  return {
    placeholder: ifPlaceholder,
    outlet,
  };
}

function toNodeReturnType(
  outlet: HTMLElement | DocumentFragment,
  ctx: AsyncListComponent<any> | SyncListComponent<any> | IfCondition,
) {
  return $_fin(Array.from(outlet.childNodes), ctx);
}


function ifCond(
  cell: Cell<boolean> | MergedCell | IfFunction,
  trueBranch: BranchCb,
  falseBranch: BranchCb,
  ctx: Component<any>,
) {
  const api = initDOM(ctx);
  const { outlet, placeholder } = getRenderTargets(api, 'if-entry-placeholder');
  const instance = new IfCondition(
    ctx,
    cell,
    // @ts-expect-error
    outlet,
    placeholder,
    trueBranch,
    falseBranch,
  );
  // When the condition is REACTIVE (can re-enter), register the IfCondition
  // placeholder with the host's list-marker registry so the ember-side
  // `removeGxtArtifacts` keeps it live. In a production gxt build the placeholder
  // is an EMPTY comment (IS_DEV_MODE === false) and removeGxtArtifacts strips
  // empty comments, orphaning it; an orphaned placeholder makes branch re-entry
  // render into the detached `this.target` instead of the live DOM (GH#14284
  // if-in-yielded-block toggle, {{yield}}-in-{{#if}} toggle).
  // Only for non-const conditions: a CONSTANT condition (e.g.
  // `{{#if (has-block)}}`) never re-enters, so its placeholder is pure artifact —
  // keeping it would leave a stray `<!---->` that breaks exact-content assertions
  // (`assertComponentElement(..., { content: 'No' })`). Const ifs let the comment
  // be stripped. `condition.isConst` is reliable here: the constructor's initial
  // `syncState(condition.value)` already evaluated it. The registry hook is a
  // no-op when the host hasn't installed it (standalone glimmer-next).
  {
    const cond = instance.condition as { isConst?: boolean };
    if (cond && cond.isConst !== true) {
      const _reg = HOST_HOOKS.registerListMarker;
      if (_reg) {
        _reg(placeholder);
      }
    }
  }
  // @ts-expect-error outlet
  return toNodeReturnType(outlet, instance);
}

// Static-block fast-path args emitted by the compiler at fixed positional
// slots 7/8 (after the `inverseFn`/`hasIndex` placeholders). See
// src/core/static-block.ts.
type EachBlockValuesFn<T> = (
  item: T,
  index: number | MergedCell,
  ctx: unknown,
) => readonly unknown[];

export function $_eachSync<T extends { id: number }>(
  items: Cell<T[]> | MergedCell,
  fn: (item: T) => Array<ComponentReturnType | Node>,
  key: string | null = null,
  ctx: Component<any>,
  inverseFn?: InverseFn,
  hasIndex?: boolean,
  block?: StaticBlockDef,
  blockValues?: EachBlockValuesFn<T>,
) {
  const api = initDOM(ctx);
  const { outlet, placeholder } = getRenderTargets(
    api,
    'sync-each-placeholder',
  );
  const instance = new SyncListComponent(
    {
      tag: items as Cell<T[]>,
      ItemComponent: fn,
      ctx,
      key,
      inverseFn,
      hasIndex,
      block,
      blockValues,
    },
    // @ts-expect-error outlet
    outlet,
    placeholder,
  );
  // @ts-expect-error outlet
  return toNodeReturnType(outlet, instance);
}

export function $_each<T extends { id: number }>(
  items: Cell<T[]> | MergedCell,
  fn: (item: T) => Array<ComponentReturnType | Node>,
  key: string | null = null,
  ctx: Component<any>,
  inverseFn?: InverseFn,
  hasIndex?: boolean,
  block?: StaticBlockDef,
  blockValues?: EachBlockValuesFn<T>,
) {
  const api = initDOM(ctx);
  const { outlet, placeholder } = getRenderTargets(
    api,
    'async-each-placeholder',
  );
  const instance = new AsyncListComponent(
    {
      tag: items as Cell<T[]>,
      ItemComponent: fn,
      key,
      ctx,
      inverseFn,
      hasIndex,
      block,
      blockValues,
    },
    // @ts-expect-error outlet
    outlet,
    placeholder,
  );
  // @ts-expect-error outlet
  return toNodeReturnType(outlet, instance);
}

// Ember dialect: the key under which an args object `$_args` built gives the
// record it reads — the arguments as the compiler passed them (`argumentOf`).
const ARGS_RECORD = Symbol('args-record');

/**
 * Ember dialect (WITH_EMBER_INTEGRATION): the argument `key` of the args
 * object `args` as the compiler passed it to `$_args` — its getter, branded
 * (`$_argThunk`) with where a write of the argument goes (`argSource`), or its
 * value; `undefined` when `args` is not an args object `$_args` built. A host
 * that writes a two-way bound argument through the args object of a
 * component's caller (Glimmer's `@x` is the caller's reference) finds the
 * caller's own argument's source here.
 */
export function argumentOf(args: object, key: string): unknown {
  if (!WITH_EMBER_INTEGRATION) return undefined;
  const record: unknown = (args as { [ARGS_RECORD]?: unknown })[ARGS_RECORD];
  return typeof record === 'object' && record !== null
    ? (record as Record<string, unknown>)[key]
    : undefined;
}

const ArgProxyHandler: ProxyHandler<{}> = {
  get(target: Record<string, () => unknown>, prop: string | symbol) {
    if (prop in target) {
      const value = target[prop as string];
      if (!isFn(value)) {
        return value;
      }
      // Ember dialect: invoke ONLY compiler-branded reactive arg thunks. A
      // plain function value — a host-forwarded action, a `{{fn}}`/helper bound
      // result — is the arg itself and passes through unchanged
      // (emberjs/ember.js#21340: contextual components, "renders with dot path
      // and updates attributes"). Standalone gxt keeps invoke-every-getter:
      // every arg value there is a compiler getter, so the brand check is
      // skipped.
      if (WITH_EMBER_INTEGRATION && !isArgThunk(value)) {
        return value;
      }
      return value();
    }
    return WITH_EMBER_INTEGRATION && prop === ARGS_RECORD ? target : undefined;
  },
  set() {
    if (IS_DEV_MODE) {
      throw new Error('args are readonly');
    }
    return false;
  },
};

export function $_GET_ARGS(ctx: Component<any>, args: IArguments) {
  ctx[$args] = ctx[$args] || args[0] || {};
  ctx[RENDERED_NODES_PROPERTY] = ctx[RENDERED_NODES_PROPERTY] ?? [];
  ctx[COMPONENT_ID_PROPERTY] = ctx[COMPONENT_ID_PROPERTY] ?? cId();
  // @ts-expect-error - dynamic property
  if (!ctx[ADDED_TO_TREE_FLAG]) {
    addToTree(getParentContext()!, ctx);
  }
  // Announce the freshly-created COMPONENT render context to the host (the
  // component twin of list.ts' per-row `onRowContextCreated`). `$_GET_ARGS` is
  // the seam every compiled component template — class-based AND template-only —
  // runs first, so firing here is once-per-component and BEFORE the component's
  // subtree renders (a parent fires before the children it is about to render).
  // Internal block wrappers ($_ucw/$_inElement) also reach `$_GET_ARGS`; they
  // set `$BLOCK_WRAPPER_SYMBOL` on `this` BEFORE calling us, so the `&&`
  // short-circuit excludes them (each-rows / if-branches never call `$_GET_ARGS`
  // at all — they carry the `onRowContextCreated` seam instead). Zero-cost when
  // unregistered: a single branch-predictable hook-presence read, no allocation.
  if (
    HOST_HOOKS.onComponentContextCreated !== undefined &&
    // @ts-expect-error symbol index
    ctx[$BLOCK_WRAPPER_SYMBOL] !== true
  ) {
    HOST_HOOKS.onComponentContextCreated(ctx as unknown as object);
  }
}

export function $_GET_SLOTS(ctx: any, args: any) {
  return (args[0] || {})[$SLOTS_SYMBOL] || ctx[$args]?.[$SLOTS_SYMBOL] || {};
}

export function $_GET_FW(ctx: any, args: any) {
  return (
    (args[0] || {})[$PROPS_SYMBOL] || ctx[$args]?.[$PROPS_SYMBOL] || undefined
  );
}

export function $_args(
  args: Record<string, unknown>,
  slots: Record<string, () => Array<ComponentReturnType | Node>> | false,
  props: FwType,
) {
  if (IS_GLIMMER_COMPAT_MODE) {
    if (IS_DEV_MODE) {
      const newArgs: Record<string, () => unknown> = {
        [$SLOTS_SYMBOL]: slots ?? {},
        [$PROPS_SYMBOL]: props ?? {},
      };
      if (WITH_EMBER_INTEGRATION) {
        Object.defineProperty(newArgs, ARGS_RECORD, { value: args });
      }
      Object.keys(args).forEach((key) => {
        try {
          Object.defineProperty(newArgs, key, {
            get() {
              const value = args[key];
              if (!isFn(value)) {
                return value;
              }
              // Ember dialect: invoke ONLY compiler-branded reactive arg thunks;
              // pass a plain function value through unchanged
              // (emberjs/ember.js#21340: contextual components, "renders with
              // dot path and updates attributes"). Standalone gxt keeps
              // invoke-every-getter.
              if (WITH_EMBER_INTEGRATION && !isArgThunk(value)) {
                return value;
              }
              return (value as () => unknown)();
            },
            enumerable: true,
          });
        } catch (e) {
          console.error(e);
        }
      });
      return newArgs;
    } else {
      Object.defineProperty(args, $SLOTS_SYMBOL, {
        value: slots ?? {},
        enumerable: false,
      });
      Object.defineProperty(args, $PROPS_SYMBOL, {
        value: props ?? {},
        enumerable: false,
        // Redefinable so `$_dc` can thread forwarded splat attributes into a
        // dynamic component's props tuple (see mergeForwardedProps).
        configurable: true,
        writable: true,
      });
      return new Proxy(args, ArgProxyHandler);
    }
  } else {
    Object.defineProperty(args, $PROPS_SYMBOL, {
      value: props ?? {},
      enumerable: false,
      // Redefinable so `$_dc` can thread forwarded splat attributes into a
      // dynamic component's props tuple (see mergeForwardedProps).
      configurable: true,
      writable: true,
    });
    Object.defineProperty(args, $SLOTS_SYMBOL, {
      value: slots ?? {},
      enumerable: false,
    });
    return args;
  }
}

export const $_if = ifCond;
export const $_slot = slot;
export const $_c = component;

// Merge forwarded attributes (`fw`, the enclosing component's `...attributes`)
// into a dynamic component's own props tuple so the *resolved* component sees
// them the same way a statically-invoked component does. The forwarded parts
// come first (matching the static path's `[...$fw[0], ...ownProps]` ordering).
// The `fw` value parts may be reactive functions; they are copied by reference
// so reactivity is preserved. `args[$PROPS_SYMBOL]` is defined `configurable`
// by `$_args`, so redefining it here works across the dev object / prod proxy /
// non-compat plain-object shapes.
function mergeForwardedProps(
  args: Record<string, unknown>,
  fw: FwType,
): void {
  const own = (args as Record<symbol, unknown>)[$PROPS_SYMBOL] as
    | FwType
    | undefined;
  const merged: FwType = [
    [...(fw[0] || []), ...((own && own[0]) || [])],
    [...(fw[1] || []), ...((own && own[1]) || [])],
    [...(fw[2] || []), ...((own && own[2]) || [])],
  ];
  Object.defineProperty(args, $PROPS_SYMBOL, {
    value: merged,
    enumerable: false,
    configurable: true,
    writable: true,
  });
}

// --- Dynamic-component manager fw derivation (WITH_EMBER_INTEGRATION) --------
//
// When a dynamic tag written with DIRECT attributes — `<param.prop class="x"
// @arg={{y}} {{on "click" z}} />` — resolves (via `$_dc`) to a HOST-MANAGER-
// claimed component, the attributes the compiler put on the tag land in the
// invocation's OWN props tuple `args[$PROPS_SYMBOL]`: the compiler treats the
// dynamic tag as an element, so everything — including `@arg` — is emitted into
// that `[props, attrs, events]` tuple rather than the args hash. A statically-
// invoked component would instead receive `@arg` as a real ARGUMENT and
// class/attrs as forwarded splat (`$fw`). The helpers below re-derive that
// split so the resolved component manager sees the invocation the way a static
// one would. Semantics mirror ember.js' `$_dc_splatfix` compile.ts wrapper
// EXACTLY (so that wrapper can be retired): pure + structural, NO `.toString()`
// source sniffing. Gated at the single `$_dc` call site under
// `WITH_EMBER_INTEGRATION` (standalone builds fold it away); exported for direct
// unit testing since vitest runs with the flag OFF (call site DCE'd there).

/**
 * Predicate replicating ember's `hasSplatProps`: a dynamic-tag props tuple is
 * worth re-deriving only when it carries actual splat props (tuple[0] non-empty)
 * or a NON-`@` forwarded attribute (tuple[1]). A tuple whose only tuple[1]
 * entries are `@`-args — or one carrying only events — is left to the base path
 * (matching the ember wrapper, which does not intervene in those cases).
 */
export function hasDynamicSplatProps(tuple: unknown): boolean {
  return (
    Array.isArray(tuple) &&
    ((Array.isArray(tuple[0]) && tuple[0].length > 0) ||
      (Array.isArray(tuple[1]) &&
        tuple[1].some(
          (e: unknown) =>
            Array.isArray(e) &&
            typeof e[0] === 'string' &&
            !(e[0] as string).startsWith('@'),
        )))
  );
}

/**
 * Split a dynamic-tag props tuple into the manager `fw` tuple + the `@`-prefixed
 * argument entries that must be re-homed onto the component's args. Pure; value
 * functions are copied by reference so reactivity is preserved. Mirrors the
 * split loops in ember.js' `$_dc_splatfix`:
 *   • tuple[0] props  → fw props (''/`class` values nullish-guarded so a
 *                       null/false value renders as '' instead of stringifying)
 *   • tuple[1] attrs  → `@`-prefixed keys become arg getters (value unwrapped if
 *                       a function); the rest stay as fw attrs
 *   • tuple[2] events → fw events (unchanged)
 */
export function deriveManagerFwFromPropsTuple(
  tuple: FwType | undefined | null,
): { fw: FwType; argEntries: Array<[string, () => unknown]> } {
  const fwProps: TagProp[] = [];
  const fwAttrs: TagAttr[] = [];
  const events: TagEvent[] = [];
  const argEntries: Array<[string, () => unknown]> = [];
  if (Array.isArray(tuple)) {
    if (Array.isArray(tuple[0])) {
      for (const entry of tuple[0]) {
        if (!Array.isArray(entry)) continue;
        const key = entry[0];
        if (key === '' || key === 'class') {
          const val: unknown = entry[1];
          const wrapped =
            typeof val === 'function'
              ? () => {
                  const v = (val as () => unknown)();
                  return v == null || v === false ? '' : v;
                }
              : val == null || val === false
                ? ''
                : val;
          fwProps.push([key, wrapped as Attr]);
        } else {
          fwProps.push(entry);
        }
      }
    }
    if (Array.isArray(tuple[1])) {
      for (const entry of tuple[1]) {
        if (!Array.isArray(entry)) continue;
        const key = entry[0];
        if (typeof key === 'string' && key.startsWith('@')) {
          const argName = key.slice(1);
          const val = entry[1];
          argEntries.push([
            argName,
            () => (typeof val === 'function' ? (val as () => unknown)() : val),
          ]);
          continue;
        }
        fwAttrs.push(entry);
      }
    }
    if (Array.isArray(tuple[2])) {
      for (const entry of tuple[2]) {
        if (Array.isArray(entry)) events.push(entry);
      }
    }
  }
  return { fw: [fwProps, fwAttrs, events], argEntries };
}

/**
 * Apply a derived manager fw split to the live `args` object: expose each
 * `@`-arg as an enumerable getter and REPLACE `args[$PROPS_SYMBOL]` with the
 * split fw tuple. The component manager reads `args[$PROPS_SYMBOL]` as its fw
 * fallback and copies `Object.keys(args)` into the render context, so after
 * this the manager sees the args a static invocation would. `$_args` marks
 * `$PROPS_SYMBOL` configurable/writable for exactly this rethread;
 * `defineProperty` forwards through the (trap-less) prod-compat args Proxy to
 * the underlying target, so this is correct for the dev-object / prod-proxy /
 * non-compat plain-object shapes alike. Returns the split fw.
 */
export function applyDynamicManagerFwSplit(
  args: Record<string, unknown>,
  tuple: FwType | undefined | null,
): FwType {
  const { fw, argEntries } = deriveManagerFwFromPropsTuple(tuple);
  for (let i = 0; i < argEntries.length; i++) {
    Object.defineProperty(args, argEntries[i][0], {
      get: argEntries[i][1],
      enumerable: true,
      configurable: true,
    });
  }
  Object.defineProperty(args, $PROPS_SYMBOL, {
    value: fw,
    enumerable: false,
    configurable: true,
    writable: true,
  });
  return fw;
}

// `$_dc` (EMBER_NATIVE): what a nullish dynamic component renders — nothing.
function DC_EMPTY(this: Component<any>) {
  // eslint-disable-next-line prefer-rest-params
  $_GET_ARGS(this, arguments);
  return $_fin([], this);
}

export function $_dc(
  comp: () => ComponentReturnType | Component,
  args: Record<string, unknown>,
  ctx: Component<any>,
  // Optional forwarded-props tuple emitted by the compiler when the dynamic
  // component sits in splat context (`<this.X ...attributes />`). Threaded into
  // the resolved component (and re-applied across swaps, since `args` is reused
  // by the swap branch below). 3-arg call sites are unchanged.
  fw?: FwType,
  // Ember (WITH_EMBER_INTEGRATION emission): the invocation's tag path as
  // written (`this.HelloWorld`, `@Greeting`), for the host's debug tooling;
  // the Ember compat `$_dc` reads it. Not used here.
  _label?: string,
) {
  if (fw != null && args !== null && typeof args === 'object') {
    mergeForwardedProps(args, fw);
  }
  const api = initDOM(ctx);
  const _cmp = formula(comp, 'dynamic-component');
  let result: ComponentReturnType | null = null;
  let ref: unknown = null;
  // WITH_EMBER_INTEGRATION: split the direct-attr props tuple into args + fw the
  // first time this dynamic component resolves to a manager-claimed value (see
  // the derivation helpers above). Guarded so it runs at most ONCE — `args` and
  // its props tuple are reused across component swaps, and the tuple is fixed
  // per invocation, so a single split is correct. Standalone builds fold the
  // whole branch away.
  let splatSplitDone = false;
  // What the definition in place rendered is destroyed when another takes its
  // place. It is rendered in a render scope of its own, a tree child of `ctx`,
  // which is the active scope while the component renders: the control flow
  // at the top of the block the invocation passes (a list; an `{{#if}}` in the
  // Ember dialect), which takes the active scope as its tree parent, belongs
  // to that scope, and is torn down with it. Rendered in `ctx`, it would stay,
  // with the components of its rows and branches, until `ctx` is destroyed,
  // and follow what it read. (Under the Ember native runtime it belongs to
  // the slot the component renders the block in, and goes with the
  // component.) An invocation whose value never changes renders in `ctx`.
  let scope: ComponentLike | null = null;
  // The parent renders the reference this returns (`refResult`), so what the
  // first definition renders binds to the reference: the destructors of its
  // root-level bindings are registered on it, not on the component. They are
  // run when the definition is replaced, and with the invocation. Left
  // registered, a binding of the outgoing component stays subscribed: a later
  // change of its value writes to removed nodes, and a content unit it still
  // holds (EMBER_NATIVE) is torn down by a tree id that the incoming render
  // has been given since, which removes what that render shows.
  // The reference itself is not destroyed: the parent holds it for as long as
  // the invocation lives (a branch or a row destroys it with its other roots).
  const releaseFirst = () => releaseDestructors(refResult);
  const render = (value: any) => {
    if (_cmp.isConst) {
      return component(value, args, ctx);
    }
    scope = {
      [$args]: {},
      [RENDERED_NODES_PROPERTY]: [],
      [COMPONENT_ID_PROPERTY]: cId(),
      [RENDERING_CONTEXT_PROPERTY]: (ctx as any)[RENDERING_CONTEXT_PROPERTY] ?? null,
    } as unknown as ComponentLike;
    addToTree(ctx as unknown as ComponentLike, scope);
    return component(value, args, ctx, scope);
  };
  const destructor = opcodeFor(_cmp, (value: any) => {
    if (EMBER_NATIVE && (value === null || value === undefined)) {
      // Ember native layer: a nullish dynamic component renders nothing
      // (Glimmer) — and stays swappable for a later real definition.
      value = DC_EMPTY;
    }
    if (
      typeof value !== 'function' &&
      // Ember native layer: a definition object the host component manager
      // claims (`templateOnly()`, …) is a component to render, not an
      // already-rendered instance.
      !(EMBER_NATIVE && $_MANAGERS.component.canHandle(value))
    ) {
      result = value;
      // @ts-expect-error typings error
      addToTree(ctx, result, 'from Dynamic component opcode');
      return;
    }
    if (value !== ref) {
      ref = value;
    } else {
      return;
    }
    if (
      WITH_EMBER_INTEGRATION &&
      !splatSplitDone &&
      $_MANAGERS.component.canHandle(value)
    ) {
      splatSplitDone = true;
      const ownTuple = (args as Record<symbol, unknown>)[$PROPS_SYMBOL] as
        | FwType
        | undefined;
      if (hasDynamicSplatProps(ownTuple)) {
        applyDynamicManagerFwSplit(args, ownTuple);
      }
    }
    if (result) {
      const target = result[RENDERED_NODES_PROPERTY].pop();
      const newTarget = IS_DEV_MODE
        ? api.comment('placeholder')
        : api.comment();
      const parent = api.parent(target!)!;
      api.insert(parent, newTarget, target);
      const outgoing = scope;
      releaseFirst();
      unregisterFromParent(result);
      destroyElementSync(result, false, api);
      // The outgoing placeholder was popped off the destroyed result, so its
      // teardown left it in the DOM — one stray anchor per swap. Remove it.
      api.destroy(target!);
      try {
        result = render(value);
        result![RENDERED_NODES_PROPERTY].push(newTarget!);
        renderElement(api, ctx, parent, result, newTarget!);
      } finally {
        // The scope of the outgoing definition, with what its block created
        // in it. It goes once the incoming definition is rendered (the order
        // of `reactiveTagElement`), so the incoming render takes none of the
        // tree ids the outgoing scope releases.
        if (outgoing !== null) {
          unregisterFromParent(outgoing);
          destroyElementSync(outgoing, false, api);
        }
      }
    } else {
      result = render(value);
    }
  });
  if (!_cmp.isConst) {
    result![RENDERED_NODES_PROPERTY].push(
      IS_DEV_MODE ? api.comment('placeholder') : api.comment(),
    );
    registerDestructor(ctx, destructor);
    registerDestructor(ctx, () => {
      _cmp.destroy();
      releaseFirst();
    });
  } else {
    _cmp.destroy();
    destructor();
  }
  const refResult = {
    get [RENDERING_CONTEXT_PROPERTY]() {
      return result![RENDERING_CONTEXT_PROPERTY];
    },
    set [RENDERING_CONTEXT_PROPERTY](value) {
      result![RENDERING_CONTEXT_PROPERTY] =  value;
    },
    get [COMPONENT_ID_PROPERTY]() {
      return result![COMPONENT_ID_PROPERTY];
    },
    set [COMPONENT_ID_PROPERTY](value) {
      result![COMPONENT_ID_PROPERTY] = value;
    },
    get [RENDERED_NODES_PROPERTY]() {
      return result![RENDERED_NODES_PROPERTY];
    },
    set [RENDERED_NODES_PROPERTY](value) {
      result![RENDERED_NODES_PROPERTY] = value;
    },
  };
  return refResult;
}

export const $_component = (component: any) => {
  return component;
};

export const $_maybeModifier = (
  modifier: any,
  element: HTMLElement,
  props: any[],
  hashArgs: () => Record<string, unknown>,
  // EMBER_NATIVE: the enclosing render context (owner / interactivity of the
  // render tree). Never passed by compat / standalone emission.
  ctx?: unknown,
  // EMBER_ARG_LABELS: the source paths of the arguments (compat and native).
  labels?: ArgLabels,
) => {
  if (WITH_EMBER_INTEGRATION) {
    if ($_MANAGERS.modifier.canHandle(modifier)) {
      return $_MANAGERS.modifier.handle(modifier, element, props, hashArgs, ctx, labels);
    }
  }

  if (modifier && typeof modifier === 'function' && 'emberModifier' in modifier) {
    const instance = new modifier();
    instance.modify = instance.modify.bind(instance);
    const destructors: Destructors = [];
    return () => {
      requestAnimationFrame(() => {
        const f = formula(() => {
          const unwrappedProps = unwrapModifierArgs([...props]);
          instance.modify(element, unwrappedProps, hashArgs());
        }, 'class-based modifier');
        destructors.push(
          opcodeFor(f, () => {
            // Modifier opcode executed
          }),
        );
      });
      return () => {
        destructors.forEach((fn) => fn());
        if ('willDestroy' in instance) {
          instance.willDestroy();
        }
        runDestructors(instance);
      };
    };
  }

  // @ts-expect-error EmberFunctionalModifiers global
  if (typeof EmberFunctionalModifiers !== 'undefined' && EmberFunctionalModifiers.has(modifier)) {
    return (element: HTMLElement) => {
      const args = hashArgs();
      const newArgs: Record<string, unknown> = {};
      const keys = Object.keys(args);
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        Object.defineProperty(newArgs, key, {
          enumerable: true,
          get() {
            return unwrapModifierArg(args[key]);
          },
        });
      }
      const unwrappedProps = unwrapModifierArgs([...props]);
      return modifier(element, unwrappedProps, newArgs);
    };
  }

  if (typeof modifier === 'function') {
    return (el: HTMLElement) => {
      const unwrappedProps = unwrapModifierArgs([...props]);
      const hash = hashArgs();
      const unwrappedHash: Record<string, unknown> = {};
      const keys = Object.keys(hash);
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        unwrappedHash[key] = unwrapModifierArg(hash[key]);
      }
      return modifier(el, unwrappedProps, unwrappedHash);
    };
  }

  return modifier;
};

export const $_helper = (helper: any) => {
  return helper;
};

export const $_tag = _DOM;

// Parent tags whose HTML PARSE context decides which child elements survive.
// Mirrors the Ember bridge's `needsHtmlRawReparse` set: a raw `<tr>` parsed in
// a `<div>` context is dropped by the browser tokenizer, but parsed against a
// `<table>` (or `<template>`) it is preserved. When a `{{{expr}}}` sits directly
// inside one of these, `$_html` parses the raw HTML using a scratch element of
// the SAME tag so `<tr>`/`<td>`/`<option>` etc. survive.
const HTML_REPARSE_CONTEXT_TAGS = new Set<string>([
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'colgroup',
  'select',
  'optgroup',
]);

// Resolve the trusted-HTML value to a string. Unwraps nested getter thunks and
// cell-like wrappers, honours a SafeString `.toHTML()`, and normalizes
// null/undefined (and un-stringable objects) to `''`. Mirrors the Ember
// bridge's `getHtml` contract.
function resolveTrustedHtml(getter: unknown): string {
  let raw: unknown = getter;
  while (isFn(raw)) {
    raw = (raw as () => unknown)();
  }
  if (
    raw !== null &&
    typeof raw === 'object' &&
    (raw as { __isCell?: unknown }).__isCell &&
    typeof (raw as { value?: unknown }).value !== 'undefined'
  ) {
    raw = (raw as { value: unknown }).value;
  }
  if (raw === null || raw === undefined) return '';
  const toHTML = (raw as { toHTML?: unknown })?.toHTML;
  if (isFn(toHTML)) {
    return String((toHTML as () => unknown).call(raw));
  }
  // Objects with no `toString` (e.g. `Object.create(null)`) would throw
  // "Cannot convert object to primitive value" — normalize to ''.
  if (typeof raw === 'object' && !isFn((raw as { toString?: unknown }).toString)) {
    return '';
  }
  try {
    return String(raw);
  } catch {
    return '';
  }
}

// The value of a trusting mustache: a DOM node (a fragment too) as it is,
// which is rendered itself, as Glimmer inserts it; anything else as its
// trusted HTML (`resolveTrustedHtml`).
function resolveTrustedValue(getter: unknown): string | Node {
  let raw: unknown = getter;
  while (isFn(raw)) {
    raw = (raw as () => unknown)();
  }
  if (raw !== null && typeof raw === 'object' && typeof (raw as Node).nodeType === 'number') {
    return raw as Node;
  }
  return resolveTrustedHtml(raw);
}

// The nodes a trusting mustache renders for `value`: the node itself (the
// children of a fragment, which it gives away when they are inserted), or
// its HTML parsed in the context of `parent`.
function trustedNodes(api: DOMApi, value: string | Node, parent: Element | null): Node[] {
  if (typeof value === 'string') return parseTrustedHtml(api, value, parent);
  return value.nodeType === 11 ? Array.from(value.childNodes) : [value];
}

// The elements an HTML parser keeps only inside a table: parsed with no parent
// (against a `<template>`) they survive, in a parent that is no table context
// the browser drops their tags.
const HTML_TABLE_CONTENT_TAGS = new Set<string>([
  'td',
  'th',
  'tr',
  'tbody',
  'thead',
  'tfoot',
  'caption',
  'col',
  'colgroup',
]);

// The scratch element trusted HTML is parsed in, so that the browser applies
// the parser rules of the place the HTML goes to:
//   - a table-/select-family parent: an element of the same tag (the parser
//     injects `<tbody>`, keeps `<tr>` / `<td>` / `<option>`);
//   - an SVG or MathML parent: an element of the parent's namespace and name,
//     so the content is of that namespace (and the content of a
//     `<foreignObject>` is HTML);
//   - under the Ember native runtime any other HTML parent too, as Glimmer
//     parses trusted HTML in its parent: a `<td>` in a `<div>` loses its tag;
//   - otherwise, and while the parent is not known, a `<template>`, whose
//     "template contents" parsing keeps `<tr>` / `<td>` / `<option>` alive
//     without a table ancestor.
function trustedHtmlContext(api: DOMApi, parent: Element | null): HTMLElement {
  if (parent !== null && parent.tagName) {
    const namespace = parent.namespaceURI;
    if (namespace != null && namespace !== NS_HTML) {
      return parent.ownerDocument.createElementNS(
        namespace,
        parent.localName,
      ) as unknown as HTMLElement;
    }
    const tag = parent.tagName.toLowerCase();
    if (HTML_REPARSE_CONTEXT_TAGS.has(tag)) {
      return api.element(tag) as unknown as HTMLElement;
    }
    // (Not an element of a custom element's tag, whose constructor would run.)
    if (isNativeRuntime() && tag !== 'template' && tag.indexOf('-') === -1) {
      return parent.ownerDocument.createElement(tag);
    }
  }
  return api.element('template') as unknown as HTMLElement;
}

// Whether trusted HTML that was parsed with no parent (`nodes`) parses
// differently in `parent`, see `trustedHtmlContext`.
function needsContextualParse(parent: Element, nodes: Node[]): boolean {
  const tag = parent.tagName ? parent.tagName.toLowerCase() : '';
  if (HTML_REPARSE_CONTEXT_TAGS.has(tag)) return true;
  const namespace = parent.namespaceURI;
  if (namespace != null && namespace !== NS_HTML) return true;
  if (isNativeRuntime()) {
    for (let i = 0; i < nodes.length; i++) {
      const name = (nodes[i] as Element).localName;
      if (name !== undefined && HTML_TABLE_CONTENT_TAGS.has(name)) return true;
    }
  }
  return false;
}

// Parse `html` into a detached list of DOM nodes, in the context of `parent`
// (`trustedHtmlContext`). The returned nodes are detached and ready to be
// moved into the live parent.
function parseTrustedHtml(api: DOMApi, html: string, parent: Element | null): Node[] {
  if (!html) return [];
  const scratch = trustedHtmlContext(api, parent);
  try {
    scratch.innerHTML = html;
  } catch {
    return [];
  }
  // `<template>` places its parsed children on `.content` (a DocumentFragment);
  // a contextual scratch (e.g. `<table>`) holds them as direct children.
  const source: ParentNode =
    ((scratch as unknown as HTMLTemplateElement).content as ParentNode | undefined) ?? scratch;
  const nodes: Node[] = [];
  let child = source.firstChild;
  while (child) {
    const next = child.nextSibling;
    source.removeChild(child);
    nodes.push(child);
    child = next;
  }
  return nodes;
}

/**
 * Trusted-HTML node helper — the first-class runtime behind a compat-mode
 * trusting mustache (`{{{expr}}}`), emitted as `$_html(() => expr, this)`.
 *
 * Returns a live DOM range (a start/end comment-anchor pair carrying its
 * reactive content between them, wrapped in a `RENDERED_NODES_PROPERTY` carrier)
 * whose content is `innerHTML`-parsed from `String(getterValue)`:
 *   - a SafeString value contributes its `.toHTML()`; `null`/`undefined`/an
 *     un-stringable object contribute `''` (empty range),
 *   - the range updates reactively whenever the getter's tracked cells change
 *     (a `formula` + `opcodeFor`, mirroring gxt's reactive text binding),
 *   - CONTEXTUAL PARSE: unlike Ember's out-of-band `RENDERING_CONTEXT` probe,
 *     gxt reads the REAL parent straight off `endAnchor.parentNode`. A reactive
 *     reparse targets the true `<table>`/`<select>` context directly. The
 *     initial mount can't (the parent element isn't built when `$_html` runs, so
 *     the range is staged into the carrier's `RENDERED_NODES` for
 *     `renderElement` to insert): it parses context-neutrally against a
 *     `<template>` — which keeps `<tr>`/`<td>`/`<option>` alive — then, via the
 *     `MOUNT_REPARSE_HOOK` `renderElement` fires once the nodes reach their real
 *     parent, RE-parses against a table-/select-family parent so the browser's
 *     foster-parenting (implicit `<tbody>`, contextual `<td>`) applies, matching
 *     a native in-`<table>` innerHTML assignment.
 *
 * The carrier is a first-class destroyable unit: `destroyElementSync` reclaims
 * the anchors + the current content (so a keyed each-row that yields `{{{v}}}`
 * tears down cleanly, GH#16314), and the opcode is registered as its destructor.
 */
export function $_html(getter: unknown, ctx: any): any {
  const api = initDOM(ctx);
  const startAnchor = api.comment('');
  const endAnchor = api.comment('');
  let contentNodes: Node[] = [];
  let lastHtml: string | Node = '';
  let lastParent: Element | null = null;

  const carrier: any = {
    [$args]: {},
    [COMPONENT_ID_PROPERTY]: cId(),
    [RENDERED_NODES_PROPERTY]: [startAnchor, endAnchor] as Node[],
    [RENDERING_CONTEXT_PROPERTY]: null,
  };
  addToTree(ctx, carrier);

  // Replace the current content between the anchors with a fresh contextual
  // parse of `html` against `parent` (the live parent, known post-mount).
  const renderInto = (html: string | Node, parent: Element | null) => {
    for (const node of contentNodes) {
      if (api.parent(node)) {
        api.destroy(node);
      }
    }
    contentNodes = trustedNodes(api, html, parent);
    if (parent) {
      for (const node of contentNodes) {
        api.insert(parent, node, endAnchor);
      }
    }
    carrier[RENDERED_NODES_PROPERTY] = [startAnchor, ...contentNodes, endAnchor];
    lastHtml = html;
    lastParent = parent;
  };

  // Mount-time contextual reparse. The initial parse (opcode `firstRun`) runs
  // BEFORE the carrier is inserted — its real parent is not created yet (a
  // `<table>{{{tr}}}` compiles to `_DOM('table', …, [$_html(…)])`, and the
  // `$_html(…)` argument is evaluated before `_DOM` builds the `<table>`), so
  // it parses context-neutrally against a `<template>`. That preserves
  // `<tr>`/`<td>`/`<option>` but does NOT apply table foster-parenting — a real
  // browser parsing `<tr>` into a `<template>` yields a BARE `<tr>` with no
  // implicit `<tbody>` (and contextual `<td>` differs), unlike an in-`<table>`
  // innerHTML parse. `renderElement` invokes this hook once the staged nodes
  // are inserted into their real parent, so when that parent is a table-/select-
  // family element we re-parse against the true `<table>`/`<select>` context
  // (via `renderInto` → `parseTrustedHtml`), matching the browser's own
  // `<tbody>`-wrapping / contextual parse. A no-op for every non-context parent
  // (the `<template>` result already matches) and for the reactive path (which
  // already reparses off the now-known `endAnchor.parentNode`).
  carrier[MOUNT_REPARSE_HOOK] = () => {
    const parent = api.parent(endAnchor) as Element | null;
    if (parent === null || parent === lastParent) return;
    // (A node is what it is wherever it goes.)
    if (typeof lastHtml !== 'string' || !needsContextualParse(parent, contentNodes)) return;
    renderInto(lastHtml, parent);
  };

  // Reactive setup mirrors gxt's normal reactive text / renderable binding
  // (`resolveRenderable` / `resolveBindingValue` / `$ev` TEXT_CONTENT) so a
  // trusting mustache participates in the SAME host-bridge reactivity contract
  // the rest of gxt's bindings do:
  //   - a `{{{this.absent}}}` whose getter reads NO cell (undefined at first
  //     eval) yields a `isConst` + empty formula that would set once and never
  //     update. Materialize the leaf cell on the host template `this` (via the
  //     `getCurrentTemplateThis` host hook) and re-wrap, so the re-evaluated
  //     formula tracks a real cell that a later `set(this,'absent',…)` dirties
  //     (Ember content-test "undefined dynamic paths");
  //   - register every leaf OBJECT a tracked cell holds as a value-owner so a
  //     nested `set(leafObj,'k',…)` — e.g. `{{{this.nullObject.message}}}` —
  //     reaches the cell through the host reverse lookup, re-registered per tick
  //     to pick up a parent ref-swap of the held object.
  // Standalone gxt: both host hooks are absent, so this is a pure no-op and the
  // behavior is identical to a plain `formula(() => resolveTrustedHtml(getter))`.
  let htmlFormula = formula(() => resolveTrustedValue(getter), 'trusted-html');
  // Force the `isConst` + `relatedCells` computation in an isolated null-tracker
  // frame via `checkOpcode` (exactly like `resolveRenderable`). A bare `.value`
  // read is unreliable here: `$_html` can run inside a parent tracking frame, and
  // `MergedCell.value` short-circuits (returns `fn()` WITHOUT computing isConst)
  // whenever `currentTracker !== null` — which would leave `isConst` falsely
  // `false` and skip the absent-path materialization below.
  let initialHtml: string | Node = '';
  checkOpcode(htmlFormula, (value) => {
    initialHtml = value as string | Node;
  });
  if (
    htmlFormula.isConst &&
    initialHtml === '' &&
    isFn(getter) &&
    materializeAbsentPathCell(getter as Function)
  ) {
    htmlFormula.destroy();
    htmlFormula = formula(() => resolveTrustedValue(getter), 'trusted-html');
    checkOpcode(htmlFormula, () => void 0); // recompute deps vs the new leaf cell
  }
  registerLeafOwnersForFormula(htmlFormula);

  let firstRun = true;
  const opDestructor = opcodeFor(htmlFormula, (value: unknown) => {
    const html = value as string | Node;
    const parent = api.parent(endAnchor) as Element | null;
    // Re-register leaf-object owners each tick so a parent ref-swap of the held
    // object is picked up by a subsequent nested `set` (mirrors $ev TEXT_CONTENT).
    registerLeafOwnersForFormula(htmlFormula);
    if (firstRun) {
      // Initial mount: the carrier is not inserted yet, so the real parent is
      // unknown. Parse context-neutrally (a `<template>` preserves table/select
      // descendants) and STAGE the nodes in RENDERED_NODES so `renderElement`
      // inserts them into the true parent. `lastParent` stays null so the first
      // post-mount value change reparses against the now-known real parent.
      firstRun = false;
      contentNodes = trustedNodes(api, html, parent);
      carrier[RENDERED_NODES_PROPERTY] = [startAnchor, ...contentNodes, endAnchor];
      lastHtml = html;
      lastParent = parent;
      return;
    }
    if (html === lastHtml && parent === lastParent) {
      return;
    }
    renderInto(html, parent);
  });
  registerDestructor(carrier, opDestructor);

  return carrier;
}

/**
 * Ember `{{outlet}}` (G3): the compiler emits `$_outlet(ctx)` for `{{outlet}}`
 * under the EMBER_OUTLET flag. gxt has no routing of its own — the host owns
 * what an outlet renders. This renders the host's outlet component
 * (`registerHostHooks({ outletComponent })`) through the regular component
 * machinery (`$_c`, no args) with `ctx` — the enclosing template context, or
 * the block context inside a block — as its render-tree parent, so the host
 * component can read its outlet state from that context chain (`getContext`).
 */
export function $_outlet(ctx: Component<any>): ComponentReturnType {
  const outlet = HOST_HOOKS.outletComponent;
  if (outlet === undefined) {
    throw new Error(
      '`{{outlet}}` has no host outlet component: register one with `registerHostHooks({ outletComponent })`.',
    );
  }
  return component(
    outlet as typeof Component,
    $_args({}, false, $_edp as unknown as FwType),
    ctx,
  ) as ComponentReturnType;
}

/**
 * Ember loose-mode built-ins (G11): the wrapper preamble of a LOOSE template
 * that lowered free `array` / `fn` / `hash` / `unique-id` to gxt built-ins —
 * hands the names to `HOST_HOOKS.looseBuiltins` (the host's resolution-time
 * checks) on every render of the template.
 */
export function $_looseBuiltins(ctx: object, names: readonly string[]): void {
  const hook = HOST_HOOKS.looseBuiltins;
  if (hook !== undefined) hook(ctx, names);
}

/**
 * Ember loose-mode ambiguous append (G11): the compiler emits
 * `$_looseAppend("name", [args], {named}, ctx, site, optional)` for a
 * content-position `{{name …}}` in a LOOSE template (EMBER_LOOSE_COMPONENTS +
 * `strictMode: false`) whose callee has no lexical binding. Whether `name` is a
 * component or a helper is registry knowledge only the host has, so it asks
 * `HOST_HOOKS.resolveComponentOrHelper` once per render of the call site
 * (Glimmer resolves it once per template + owner):
 *   - `'component'`: rendered through the component machinery as a child of
 *     `ctx` — `$_c(name, $_args(named))`; positional arguments curry it
 *     (`$_curry`), so the host receives them as the component's positional
 *     arguments;
 *   - `'helper'`: a reactive helper binding, exactly what a helper mustache
 *     compiles to (`() => $_maybeHelper(name, args, named, ctx, site)`);
 *   - `null`: nothing (an `optional` — argument-less — miss).
 * Arguments follow the literal-or-thunk convention of `$_maybeHelper` /
 * component args.
 */
export function $_looseAppend(
  name: string,
  positional: unknown[],
  named: Record<string, unknown>,
  ctx: Component<any>,
  site: number,
  optional: boolean,
): unknown {
  const resolve = HOST_HOOKS.resolveComponentOrHelper;
  if (resolve === undefined) {
    throw new Error(
      `\`{{${name}}}\` in a loose-mode template has no host resolver: register one with \`registerHostHooks({ resolveComponentOrHelper })\`.`,
    );
  }
  const kind = resolve(name, ctx, optional);
  if (kind === 'component') {
    const definition =
      positional.length === 0
        ? name
        : $_curry(CURRIED_COMPONENT, [name, ...positional], {});
    return component(
      definition as unknown as typeof Component,
      $_args(named, {}, $_edp as unknown as FwType),
      ctx,
    );
  }
  if (kind === 'helper') {
    return () => $_maybeHelper(name, positional, named, ctx, site);
  }
  return '';
}

// The content-unit steps of `bindNativeContent`, as module functions: the
// binding's own scope then holds only its state and two closures.

// Puts `to` where `from` is in the owner's rendered nodes (in place: the list
// may be mid-iteration by renderElement).
function swapContentInOwner(owner: ComponentLike | null, from: unknown, to: unknown) {
  if (owner === null) return;
  const nodes = owner[RENDERED_NODES_PROPERTY] as unknown[];
  const index = nodes.indexOf(from);
  if (index !== -1) nodes[index] = to;
}

// Tears a content unit down. The anchor text node stays: only the unit's
// content is removed, and the text node takes the unit's place again.
function removeContentUnit(
  api: DOMApi,
  owner: ComponentLike | null,
  textNode: Node,
  unit: ComponentLike,
) {
  swapContentInOwner(owner, unit, textNode);
  const nodes = unit[RENDERED_NODES_PROPERTY] as unknown[];
  const anchorIndex = nodes.lastIndexOf(textNode);
  if (anchorIndex !== -1) nodes.splice(anchorIndex, 1);
  destroyElementSync(unit, false, api);
}

// A content unit: a render-tree child of `treeParent` that REPLACES the text
// node in the owner's rendered nodes and (once rendered) holds the text node
// as its last node, so moves / first-node lookups / teardown see the content.
function createContentUnit(
  treeParent: ComponentLike,
  owner: ComponentLike | null,
  textNode: Node,
): ComponentLike {
  const created: ComponentLike = {
    [$args]: {},
    [COMPONENT_ID_PROPERTY]: cId(),
    [RENDERED_NODES_PROPERTY]: [],
    [RENDERING_CONTEXT_PROPERTY]: null,
  } as unknown as ComponentLike;
  if (WITH_EMBER_INTEGRATION && !EMBER_NATIVE) {
    // The Ember compat host renders a component that is a content value
    // through its own component manager, which gets the unit as the
    // invocation's context: the mark tells it a content unit from any other
    // render node (a slot context has the same shape).
    (created as unknown as Record<symbol, boolean>)[$CONTENT_UNIT_SYMBOL] = true;
  }
  addToTree(treeParent, created);
  swapContentInOwner(owner, textNode, created);
  return created;
}

// Renders `value` (of kind `next`; `html` is its trusted-HTML string) into
// `unit`, before the anchor text node.
function renderContentUnit(
  api: DOMApi,
  unit: ComponentLike,
  textNode: Node,
  next: ContentKind,
  value: unknown,
  html: unknown,
) {
  const parent = api.parent(textNode) as Node | null;
  if (parent !== null) {
    if (next === CONTENT_COMPONENT) {
      const instance = component(
        value as typeof Component,
        $_args({}, false, $_edp as unknown as FwType),
        unit as Component<any>,
      );
      unit[RENDERED_NODES_PROPERTY].push(instance as never);
      renderElement(api, unit, parent, instance as never, textNode, true);
    } else {
      let content: unknown;
      if (next === CONTENT_HTML) {
        content = parseTrustedHtml(api, html as string, parent as Element);
      } else if (next === CONTENT_HELPER) {
        content = helperContent(value, unit);
      } else if ((value as Node).nodeType === 11) {
        // A DocumentFragment: its children are the content (it empties on insert).
        content = Array.from((value as DocumentFragment).childNodes);
      } else {
        content = value;
      }
      renderElement(api, unit, parent, content as never, textNode);
    }
  }
  unit[RENDERED_NODES_PROPERTY].push(textNode as never);
}

// A helper value's content: its result, reactive inside the unit. (Its own
// function, so only a helper unit allocates the closure's scope.)
function helperContent(value: unknown, unit: ComponentLike) {
  return () => $_maybeHelper(value, [], {}, unit, 0);
}

/**
 * Glimmer dynamic content (G15; the EMBER_NATIVE runtime registers this as the
 * native-content binding, see native-content.ts). Binds the reactive content
 * formula `f` to the already-inserted `textNode`:
 *   - a TEXT value writes the text node (the historic binding);
 *   - a NODE / trusted HTML / COMPONENT / HELPER value renders a content unit —
 *     a render-tree child of `treeParent` holding the rendered nodes — before
 *     the text node (left empty as its anchor), spliced into `owner`'s rendered
 *     nodes just before it so moves, first-node lookups and teardown include it;
 *   - a change of kind or of the rendered value (node / HTML string /
 *     definition identity) destroys the unit and renders the new value; a
 *     helper unit's own result stays reactive inside it.
 *
 * Per binding: one scope and two closures (the opcode and the destructor);
 * the opcode is registered without an unbind closure (`bindOpcode`).
 */
export function bindNativeContent(
  api: DOMApi,
  treeParent: ComponentLike,
  owner: ComponentLike | null,
  textNode: Node,
  f: MergedCell,
): () => void {
  let kind: ContentKind = CONTENT_TEXT;
  let rendered: unknown = undefined;
  let unit: ComponentLike | null = null;

  const apply = (value: unknown) => {
    const next = nativeContentKind(api, value);
    if (next === CONTENT_TEXT) {
      if (kind !== CONTENT_TEXT) {
        if (unit !== null) {
          const current = unit;
          unit = null;
          removeContentUnit(api, owner, textNode, current);
        }
        kind = CONTENT_TEXT;
        rendered = undefined;
      }
      api.textContent(textNode, nativeContentText(value));
      registerLeafOwnersForFormula(f);
      return;
    }
    const identity =
      next === CONTENT_HTML ? resolveTrustedHtml(value) : value;
    if (next === kind && identity === rendered) return;
    if (unit !== null) {
      const current = unit;
      unit = null;
      removeContentUnit(api, owner, textNode, current);
    }
    if (kind === CONTENT_TEXT) api.textContent(textNode, '');
    kind = next;
    rendered = identity;
    unit = createContentUnit(treeParent, owner, textNode);
    renderContentUnit(api, unit, textNode, next, value, identity);
  };
  // Creation applies the value `resolveRenderable` already read (one read per
  // create, Glimmer parity); a formula bound without one is evaluated here.
  const ops = bindOpcode(f, apply, takeInitialContent(f));

  return () => {
    removeOpcode(f, ops, apply);
    if (unit !== null) {
      const current = unit;
      unit = null;
      removeContentUnit(api, owner, textNode, current);
    }
  };
}

// Module-level: the `typeof` guard keeps importing the published dist safe for
// a consumer that does not define the EMBER_NATIVE build constant (it is left
// to the consumer's `define`, like the WITH_* flags).
if (typeof EMBER_NATIVE !== 'undefined' && EMBER_NATIVE) {
  setNativeContentBinding(bindNativeContent);
}

export const $_api = (ctx: any) => initDOM(ctx);

export function $_fin(
  roots: Array<ComponentReturnType | Node>,
  ctx:
    | Component<any>
    | AsyncListComponent<any>
    | SyncListComponent<any>
    | IfCondition,
) {
  if (IS_DEV_MODE) {
    if (!ctx) {
      throw new Error('Components without context is not supported');
    }
  }
  // @ts-expect-error
  ctx[RENDERED_NODES_PROPERTY] = roots;
  return ctx;
}

/**
 * Get the target element for rendering.
 */
export function targetFor(
  outlet: ComponentRenderTarget,
): HTMLElement | DocumentFragment {
  if ('nodeType' in outlet) {
    return outlet as HTMLElement;
  } else {
    return outlet[RENDERED_NODES_PROPERTY][0] as HTMLElement;
  }
}

/**
 * Render a component to a target element.
 * This is the main entry point for rendering an application.
 */
export function renderComponent(
  comp: typeof Component<any>,
  params: {
    owner?: Root;
    args?: Record<string, unknown>;
    element?: ComponentRenderTarget;
    /**
     * Insert the rendered nodes before this child of the target (`null`:
     * append). Omitted: before the target's current last child (historic).
     * Rendering straight into the live target, in document order, lets a
     * template find elements it rendered earlier in the same render.
     */
    nextSibling?: Node | null;
  } = {},
): ComponentReturnType {
  const appRoot = params.owner ?? createRoot();
  const target = params.element ?? document.body;
  const componentArgs = params.args ?? {};

  if (import.meta.env.DEV) {
    if (target === undefined) {
      throw new Error(`Trying to render undefined`);
    }
  }
  const targetElement = targetFor(target);

  // A root that was given no dom api of its own gets the default one, which
  // creates elements in the namespace of the target: SVG in an `<svg>`, MathML
  // in a `<math>`, else HTML. (Its own: `initDOM` would answer with the api of
  // the other live roots.)
  if (!appRoot[RENDERING_CONTEXT_PROPERTY]) {
    provideContext(
      appRoot,
      RENDERING_CONTEXT,
      domApiFor(targetElement, (appRoot as Root).document),
    );
  }

  const instance = component(comp, componentArgs, appRoot) as ComponentReturnType;

  const dom = initDOM(appRoot);
  renderElement(
    dom,
    instance,
    targetElement as unknown as HTMLElement,
    instance as any,
    'nextSibling' in params ? (params.nextSibling ?? null) : targetElement.lastChild,
  );

  return instance;
}
