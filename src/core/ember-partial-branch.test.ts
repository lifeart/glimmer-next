/**
 * Ember compat: an `{{#if}}` branch that throws while it renders keeps the
 * elements it rendered before the error.
 *
 * Glimmer appends a block's nodes as it renders them, so when a component of
 * a new branch throws in its constructor, the nodes rendered before it stay
 * in the DOM in front of the block's placeholder, and they are removed with
 * the block. `IfCondition.renderState` built the whole branch first and
 * inserted it only after it returned: a throw left only the placeholder.
 *
 * Gated to Ember compat (WITH_EMBER_INTEGRATION without EMBER_NATIVE). Errors
 * propagate there (TRY_CATCH_ERROR_HANDLING is off).
 */
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { compileCompat, useEmberCompatRuntime } from './__test-utils__/ember-compat';
import { cell } from './reactive';
import { syncDom, takeRenderingControl } from './runtime';
import { COMPONENT_ID_PROPERTY, $template } from './shared';
import { cId } from './tree';
import { registerDestructor } from './glimmer/destroyable';
import { destroyElementSync } from './destroy';

type RuntimeConstants = { TRY_CATCH_ERROR_HANDLING: boolean };
const runtime = globalThis as unknown as RuntimeConstants;

function Foo() {
  throw new Error('something went wrong!');
}

async function syncError(): Promise<unknown> {
  try {
    await syncDom();
  } catch (error) {
    return error;
  }
  return undefined;
}

describe('Ember compat: a branch that throws keeps what it rendered before the error', () => {
  const compat = useEmberCompatRuntime();
  let release: () => void;
  let saved: boolean;
  beforeEach(() => {
    saved = runtime.TRY_CATCH_ERROR_HANDLING;
    runtime.TRY_CATCH_ERROR_HANDLING = false;
    release = takeRenderingControl();
  });
  afterEach(() => {
    release();
    runtime.TRY_CATCH_ERROR_HANDLING = saved;
  });
  // The vitest DOM marks each element with a `data-node-id` attribute.
  const html = () => compat.fixture.container.innerHTML.replace(/ data-node-id="\d+"/g, '');

  test('the elements before a component that throws stay, in front of the placeholder', async () => {
    const show = cell(false);
    compat.render(
      compileCompat('{{#if this.show.value}}<div class="first"></div><div class="second"></div><Foo/>{{/if}}', { Foo }),
      { show },
    );
    const placeholder = html();
    show.update(true);
    expect(String(await syncError())).toContain('something went wrong!');
    expect(html()).toBe(`<div class="first"></div><div class="second"></div>${placeholder}`);
  });

  test("a nested component's elements before the error stay", async () => {
    const Bar = compileCompat('<div class="second"><span>x</span></div><Foo/>', { Foo });
    const show = cell(false);
    compat.render(compileCompat('{{#if this.show.value}}<div class="first"></div><Bar/>{{/if}}', { Bar }), { show });
    const placeholder = html();
    show.update(true);
    expect(String(await syncError())).toContain('something went wrong!');
    expect(html()).toBe(`<div class="first"></div><div class="second"><span>x</span></div>${placeholder}`);
  });

  test('the kept elements are removed with the branch', async () => {
    const show = cell(false);
    compat.render(compileCompat('{{#if this.show.value}}<div class="first"></div><Foo/>{{/if}}', { Foo }), { show });
    const placeholder = html();
    show.update(true);
    await syncError();
    expect(html()).toBe(`<div class="first"></div>${placeholder}`);
    show.update(false);
    expect(await syncError()).toBe(undefined);
    expect(html()).toBe(placeholder);
  });

  // A component whose node records its creation and its destruction.
  function recorded(events: string[], name: string) {
    const template = compileCompat(`<span class="${name}"></span>`);
    return function () {
      const node = { [COMPONENT_ID_PROPERTY]: cId(), [$template]: template };
      events.push(`${name} created`);
      registerDestructor(node, () => {
        events.push(`${name} destroyed`);
      });
      return node;
    };
  }

  test('a component rendered before the error is destroyed with the branch', async () => {
    const events: string[] = [];
    const Child = recorded(events, 'child');
    const show = cell(false);
    compat.render(compileCompat('{{#if this.show.value}}<Child/><Foo/>{{/if}}', { Child, Foo }), { show });
    const placeholder = html();
    show.update(true);
    expect(String(await syncError())).toContain('something went wrong!');
    expect(events).toEqual(['child created']);
    show.update(false);
    expect(await syncError()).toBe(undefined);
    expect(events).toEqual(['child created', 'child destroyed']);
    expect(html()).toBe(placeholder);
  });

  test('a component rendered before the error is destroyed with the block', async () => {
    const events: string[] = [];
    const Child = recorded(events, 'child');
    const outer = cell(true);
    const show = cell(false);
    compat.render(
      compileCompat('{{#if this.outer.value}}{{#if this.show.value}}<Child/><Foo/>{{/if}}{{/if}}', { Child, Foo }),
      { outer, show },
    );
    show.update(true);
    expect(String(await syncError())).toContain('something went wrong!');
    outer.update(false);
    expect(await syncError()).toBe(undefined);
    await Promise.resolve();
    expect(events).toEqual(['child created', 'child destroyed']);
  });

  // Glimmer's "throwing an error during component construction does not put
  // result into a bad state" tests check the DOM right after the destroy.
  test('the block is gone when the destroy of its parent returns', async () => {
    const events: string[] = [];
    const Child = recorded(events, 'child');
    const show = cell(false);
    const root = compat.render(
      compileCompat('{{#if this.show.value}}<div class="first"></div><Child/><div class="second"></div><Foo/>{{/if}}', {
        Child,
        Foo,
      }),
      { show },
    );
    show.update(true);
    expect(String(await syncError())).toContain('something went wrong!');
    expect(compat.fixture.container.querySelector('.second')).not.toBe(null);
    destroyElementSync(root, false, compat.fixture.api);
    expect(events).toEqual(['child created', 'child destroyed']);
    for (const name of ['first', 'child', 'second']) {
      expect(compat.fixture.container.querySelector(`.${name}`)).toBe(null);
    }
  });

  test('a branch that renders is unchanged (guard)', async () => {
    const show = cell(false);
    compat.render(compileCompat('{{#if this.show.value}}<div class="first"></div><p>ok</p>{{/if}}'), { show });
    const placeholder = html();
    show.update(true);
    expect(await syncError()).toBe(undefined);
    expect(html()).toBe(`<div class="first"></div><p>ok</p>${placeholder}`);
    show.update(false);
    expect(await syncError()).toBe(undefined);
    expect(html()).toBe(placeholder);
  });
});
