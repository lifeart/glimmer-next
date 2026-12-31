/**
 * Destroy - Level 3
 *
 * Component destruction and cleanup functions.
 * Imports from Level 0-2 only.
 */

import {
  destroy,
  destroySync,
  isDestructionStarted,
  reportDestructionError,
} from '@/core/glimmer/destroyable';
import {
  RENDERED_NODES_PROPERTY,
  COMPONENT_ID_PROPERTY,
  type DOMApi,
  type ComponentLike,
} from './types';
import { TREE, CHILD, PARENT } from './tree';
import { isArray } from './shared';
import { initDOM } from './context';

/**
 * Iteratively destroys nodes, handling both DOM nodes and nested ComponentReturnType objects.
 * Uses a stack to avoid recursion overhead for deeply nested structures.
 *
 * Optimization: Skips already-disconnected nodes. When a parent DOM node is removed,
 * all its children become disconnected automatically, so we don't need to process them.
 */
function destroyNodes(api: DOMApi, roots: Node | ComponentLike | Array<Node | ComponentLike>): void {
  if (!roots) return;

  // Use stack for iterative processing - avoids recursion overhead
  const stack: Array<Node | ComponentLike | Array<Node | ComponentLike>> = [roots];

  while (stack.length > 0) {
    const current = stack.pop()!;

    if (isArray(current)) {
      // Process array items - push in reverse to maintain order
      for (let i = current.length - 1; i >= 0; i--) {
        const item = current[i];
        if (item) {
          stack.push(item);
        }
      }
    } else {
      // Check if it's a component (has RENDERED_NODES_PROPERTY)
      const renderedNodes = (current as ComponentLike)[RENDERED_NODES_PROPERTY];
      if (renderedNodes !== undefined) {
        // It's a component - push its rendered nodes for processing
        stack.push(renderedNodes);
      } else {
        // It's a DOM node - only destroy if still connected
        // When parent nodes are destroyed, children become disconnected automatically
        const node = current as Node;
        if (node.isConnected) {
          api.destroy(node);
        }
      }
    }
  }
}

/**
 * Synchronously destroy a component or array of components.
 * Used for immediate cleanup when async destruction is not needed.
 */
export function destroyElementSync(
  component: ComponentLike | Node | Array<ComponentLike | Node>,
  skipDom = false,
  api: DOMApi,
): void {
  if (isArray(component)) {
    // Slice to prevent mutation during iteration
    const componentsCopy = component.slice();
    const len = componentsCopy.length;
    // First-error-wins: a throwing destructor on one element must NOT leak the
    // remaining siblings (the dominant high-N {{#each}} clear path). Complete
    // all, re-throw the first error after — matching destroyable.ts semantics so
    // the abort isn't asymmetric between layers.
    let firstError: unknown = undefined;
    for (let i = 0; i < len; i++) {
      try {
        destroyElementSync(componentsCopy[i], skipDom, api);
      } catch (e) {
        if (firstError === undefined) firstError = e;
      }
    }
    // Propagation policy: standalone glimmer-next SWALLOWS (dev-logs) the first
    // error so a throwing teardown can't abort an enclosing flow (master
    // behavior); an Ember host that registered `setDestructionErrorReporter`
    // receives it and may re-throw. (The leak fix — completing every sibling
    // above — is unconditional and unchanged.)
    if (firstError !== undefined) reportDestructionError(firstError);
  } else if (component) {
    // Direct property access is faster than 'in' operator
    const renderedNodes = (component as ComponentLike)[RENDERED_NODES_PROPERTY];
    if (renderedNodes !== undefined) {
      try {
        runDestructorsSync(component as ComponentLike, skipDom, api);
      } catch (e) {
        reportDestructionError(e);
      }
    } else {
      try {
        (api as DOMApi).destroy(component as Node);
      } catch (e) {
        reportDestructionError(e);
      }
    }
  }
}

/**
 * Unregister a component from its parent's child list.
 * Used when relocating components without destroying them.
 */
export function unregisterFromParent(
  component: ComponentLike | Node | Array<ComponentLike | Node>,
): void {
  if (!WITH_CONTEXT_API) {
    return;
  }
  if (isArray(component)) {
    component.forEach(unregisterFromParent);
  } else if (component && RENDERED_NODES_PROPERTY in component) {
    const id = component[COMPONENT_ID_PROPERTY];
    if (id === undefined) {
      return;
    }
    const parentId = PARENT.get(id);
    if (parentId === undefined) {
      return;
    }
    const childSet = CHILD.get(parentId);
    if (childSet !== undefined) {
      if (IS_DEV_MODE) {
        if (!childSet.has(id)) {
          console.warn('TODO: hmr negative index');
        }
      }
      childSet.delete(id);
    }
  }
}

/**
 * Asynchronously destroy a component or array of components.
 * Waits for all async destructors to complete.
 */
export async function destroyElement(
  component: ComponentLike | Node | Array<ComponentLike | Node>,
  skipDom = false,
  api?: DOMApi,
): Promise<void> {
  if (isArray(component)) {
    // Use for loop and collect promises for better performance
    const promises: Array<Promise<void>> = [];
    const len = component.length;
    for (let i = 0; i < len; i++) {
      promises.push(destroyElement(component[i], skipDom, api));
    }
    await Promise.all(promises);
  } else {
    // Direct property access is faster than 'in' operator
    const renderedNodes = (component as ComponentLike)[RENDERED_NODES_PROPERTY];
    if (renderedNodes !== undefined) {
      const destructors: Array<Promise<void>> = [];
      runDestructors(component as ComponentLike, destructors, skipDom, api);
      await Promise.all(destructors);
    } else {
      try {
        (api as DOMApi).destroy(component as Node);
      } catch (e) {
        throw new Error('unknown branch');
      }
    }
  }
}

/**
 * Synchronously run destructors for a component and its children.
 */
function runDestructorsSync(
  targetNode: ComponentLike,
  skipDom = false,
  api: DOMApi,
): void {
  const stack = [targetNode];

  // First-error-wins: one node's destructor / DOM removal throwing must NOT
  // abort the rest of the teardown stack (sibling subtrees). Children are still
  // pushed even if the current node threw, so the whole tree is walked; the
  // first error is surfaced after the walk completes via the host-policy
  // reporter (swallow+log standalone; host may re-throw).
  let firstError: unknown = undefined;
  while (stack.length > 0) {
    const currentNode = stack.pop()!;
    const nodesToRemove = CHILD.get(currentNode[COMPONENT_ID_PROPERTY]);

    try {
      destroySync(currentNode);
      if (skipDom !== true) {
        destroyNodes(api, currentNode![RENDERED_NODES_PROPERTY]);
      }
    } catch (e) {
      if (firstError === undefined) firstError = e;
    }
    if (nodesToRemove) {
      const first = stack.length;
      for (const childId of nodesToRemove) {
        const instance = TREE.get(childId);
        // Skip if instance doesn't exist or destruction has already started
        if (instance && !isDestructionStarted(instance)) {
          stack.push(instance);
        }
      }
      if (EMBER_NATIVE) {
        // Glimmer destroys the children of a block in the order it created
        // them. The walk takes the last one pushed first: turn the children
        // around, in place, so that the first one created is on top.
        for (let i = first, j = stack.length - 1; i < j; i++, j--) {
          const last = stack[j]!;
          stack[j] = stack[i]!;
          stack[i] = last;
        }
      }
    }
  }
  if (firstError !== undefined) reportDestructionError(firstError);
}

/**
 * Run destructors for a component and its children, collecting async promises.
 */
export function runDestructors(
  target: ComponentLike,
  promises: Array<Promise<void>> = [],
  skipDom = false,
  _api?: DOMApi,
): Array<Promise<void>> {
  const api = _api || initDOM(target);
  const done = runDestructorsInternal(target, skipDom, api);
  if (done) {
    promises.push(done);
  }
  return promises;
}

function runDestructorsInternal(
  target: ComponentLike,
  skipDom: boolean,
  api: DOMApi,
): Promise<void> | null {
  const pending: Array<Promise<void>> = [];
  const childComponents = CHILD.get(target[COMPONENT_ID_PROPERTY]);
  destroy(target, pending);

  if (childComponents) {
    const childComponentsCopy = Array.from(childComponents);
    for (let i = 0; i < childComponentsCopy.length; i++) {
      const instance = TREE.get(childComponentsCopy[i]);
      // Skip if instance doesn't exist or destruction has already started
      if (instance && !isDestructionStarted(instance)) {
        const childDone = runDestructorsInternal(instance, skipDom, api);
        if (childDone) {
          pending.push(childDone);
        }
      }
    }
  }

  if (skipDom === true) {
    if (pending.length === 0) {
      return null;
    }
    if (pending.length === 1) {
      return pending[0]!;
    }
    return Promise.all(pending).then(() => void 0);
  }

  if (pending.length === 0) {
    destroyNodes(api, target[RENDERED_NODES_PROPERTY]);
    return null;
  }

  if (pending.length === 1) {
    return pending[0]!.then(() => {
      destroyNodes(api, target[RENDERED_NODES_PROPERTY]);
    });
  }

  return Promise.all(pending).then(() => {
    destroyNodes(api, target[RENDERED_NODES_PROPERTY]);
  });
}
