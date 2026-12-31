/**
 * A branch of an `{{#if}}` whose render throws (Ember native runtime).
 *
 * Glimmer destroys what a block rendered when the block's render fails: a
 * component the branch created before the error is destroyed with it. The
 * block has no branch to tear down after a failed render, so nothing
 * remembered those components: their destructors did not run when the
 * condition changed again, nor before the render they are in was destroyed.
 */
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { createDOMFixture, type DOMFixture } from '../__test-utils__';
import { settle, setupRuntimeTemplateGlobals } from '../__test-utils__/list-harness';
import { Component } from '../component';
import { $template, RENDERED_NODES_PROPERTY, addToTree } from '../shared';
import { cell } from '../reactive';
import { template } from '../../../plugins/runtime-compiler';
import { $_c, $_args, $_edp, bindNativeContent } from '../dom';
import { renderElement } from '../render-core';
import { destroyElementSync } from '../destroy';
import { registerDestructor } from '../glimmer/destroyable';
import { setNativeContentBinding } from '../native-content';

type RuntimeConstants = { EMBER_NATIVE: boolean; WITH_EMBER_INTEGRATION: boolean };
const runtime = globalThis as unknown as RuntimeConstants;

describe('an {{#if}} branch whose render throws destroys what it created (Ember native runtime)', () => {
  let fixture: DOMFixture;
  let saved: RuntimeConstants;
  let created: string[];
  let destroyed: string[];

  beforeEach(() => {
    saved = {
      EMBER_NATIVE: runtime.EMBER_NATIVE,
      WITH_EMBER_INTEGRATION: runtime.WITH_EMBER_INTEGRATION,
    };
    runtime.WITH_EMBER_INTEGRATION = true;
    runtime.EMBER_NATIVE = true;
    setNativeContentBinding(bindNativeContent);
    fixture = createDOMFixture();
    setupRuntimeTemplateGlobals();
    created = [];
    destroyed = [];
  });

  afterEach(() => {
    fixture.cleanup();
    setNativeContentBinding(null);
    runtime.EMBER_NATIVE = saved.EMBER_NATIVE;
    runtime.WITH_EMBER_INTEGRATION = saved.WITH_EMBER_INTEGRATION;
  });

  const compile = (tpl: string, scope: Record<string, unknown> = {}) =>
    template(tpl, { flags: {}, scope });

  function recorded(name: string, tpl: string, boom = false) {
    const render = compile(tpl);
    return class Recorded extends Component {
      constructor(args: any) {
        super(args);
        if (boom) throw new Error(`${name} failed`);
        created.push(name);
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

  async function settled(): Promise<unknown> {
    try {
      await settle();
      return null;
    } catch (error) {
      return error;
    }
  }

  test('the components created before the error are destroyed when the render fails', async () => {
    const shown = cell(false);
    const scope = {
      shown,
      First: recorded('First', 'first'),
      Second: recorded('Second', 'second'),
      Boom: recorded('Boom', 'boom', true),
    };
    const destroy = mount('[{{#if shown.value}}<First /><Second /><Boom />{{/if}}]', scope);
    expect(fixture.container.textContent).toBe('[]');

    // Where the error goes is the host's business (a standalone build logs
    // it): the test is about what the failed render leaves behind.
    try {
      shown.update(true);
    } catch {
      // thrown to the writer where the update is synchronous
    }
    await settled();
    expect(created).toEqual(['First', 'Second']);
    expect([...destroyed].sort()).toEqual(['First', 'Second']);
    expect(fixture.container.textContent).toBe('[]');

    destroy();
    expect([...destroyed].sort()).toEqual(['First', 'Second']);
  });

  test('a branch that renders is not touched', async () => {
    const shown = cell(false);
    const scope = { shown, First: recorded('First', 'first'), Second: recorded('Second', 'second') };
    const destroy = mount('[{{#if shown.value}}<First /><Second />{{/if}}]', scope);

    shown.update(true);
    await settle();
    expect(fixture.container.textContent).toBe('[firstsecond]');
    expect(destroyed).toEqual([]);

    shown.update(false);
    await settle();
    expect([...destroyed].sort()).toEqual(['First', 'Second']);
    destroy();
  });
});
