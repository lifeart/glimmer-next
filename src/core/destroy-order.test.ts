/**
 * The order in which the components of a block are destroyed.
 *
 * Glimmer destroys what a block rendered in the order it was created: a
 * component before the components of its own template and block, a sibling
 * before the siblings after it. The synchronous teardown walks the render tree
 * with a stack, which takes the last child of a node first: the siblings of a
 * block were destroyed last to first. Under the Ember native runtime the walk
 * now takes the children in the order they were created; a standalone build
 * and the Ember compat runtime destroy in the order they did.
 */
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { createDOMFixture, type DOMFixture } from './__test-utils__';
import { settle, setupRuntimeTemplateGlobals } from './__test-utils__/list-harness';
import { Component } from './component';
import { $template, RENDERED_NODES_PROPERTY, addToTree } from './shared';
import { cell } from './reactive';
import { template } from '../../plugins/runtime-compiler';
import { $_c, $_args, $_edp, bindNativeContent } from './dom';
import { renderElement } from './render-core';
import { destroyElementSync } from './destroy';
import { registerDestructor } from './glimmer/destroyable';
import { setNativeContentBinding } from './native-content';

type RuntimeConstants = { EMBER_NATIVE: boolean; WITH_EMBER_INTEGRATION: boolean };
const runtime = globalThis as unknown as RuntimeConstants;

for (const mode of [
  { name: 'Ember compat runtime', native: false, order: ['C', 'B', 'A', 'A1'] },
  { name: 'Ember native runtime', native: true, order: ['A', 'A1', 'B', 'C'] },
]) {
  describe(`the components of a block are destroyed in order (${mode.name})`, () => {
    let fixture: DOMFixture;
    let saved: RuntimeConstants;
    let destroyed: string[];

    beforeEach(() => {
      saved = {
        EMBER_NATIVE: runtime.EMBER_NATIVE,
        WITH_EMBER_INTEGRATION: runtime.WITH_EMBER_INTEGRATION,
      };
      runtime.WITH_EMBER_INTEGRATION = true;
      runtime.EMBER_NATIVE = mode.native;
      if (mode.native) setNativeContentBinding(bindNativeContent);
      fixture = createDOMFixture();
      setupRuntimeTemplateGlobals();
      destroyed = [];
    });

    afterEach(() => {
      fixture.cleanup();
      if (mode.native) setNativeContentBinding(null);
      runtime.EMBER_NATIVE = saved.EMBER_NATIVE;
      runtime.WITH_EMBER_INTEGRATION = saved.WITH_EMBER_INTEGRATION;
    });

    const compile = (tpl: string, scope: Record<string, unknown> = {}) =>
      template(tpl, { flags: {}, scope });

    function recorded(name: string, tpl: string, scope: Record<string, unknown> = {}) {
      const render = compile(tpl, scope);
      return class Recorded extends Component {
        constructor(args: any) {
          super(args);
          registerDestructor(this, () => {
            destroyed.push(name);
          });
        }
        [$template] = render;
      };
    }

    function mount(tpl: string, scope: Record<string, unknown>) {
      const parent = new Component({});
      parent[RENDERED_NODES_PROPERTY] = [];
      addToTree(fixture.root, parent);
      const rendered = $_c(compile(tpl, scope) as any, $_args({}, false, $_edp as any), parent);
      renderElement(fixture.api, parent, fixture.container, rendered);
      return () => destroyElementSync(parent, false, fixture.api);
    }

    const scope = () => {
      const A1 = recorded('A1', 'a1');
      return {
        A: recorded('A', '[<A1 />]', { A1 }),
        B: recorded('B', 'b'),
        C: recorded('C', 'c'),
      };
    };

    test('when their {{#if}} block is torn down', async () => {
      const shown = cell(true);
      const destroy = mount('{{#if shown.value}}<A /><B /><C />{{/if}}', { ...scope(), shown });
      expect(fixture.container.textContent).toBe('[a1]bc');

      shown.update(false);
      await settle();
      expect(fixture.container.textContent).toBe('');
      expect(destroyed).toEqual(mode.order);
      destroy();
    });

    test('when the render they are in is destroyed', () => {
      const destroy = mount('<A /><B /><C />', scope());
      expect(fixture.container.textContent).toBe('[a1]bc');

      destroy();
      expect(destroyed).toEqual(mode.order);
    });
  });
}
