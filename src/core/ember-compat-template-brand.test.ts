/**
 * Ember compat (WITH_EMBER_INTEGRATION without EMBER_NATIVE): a template-only
 * template compiled with the EMBER_TEMPLATE_BRAND flag, which the compat build
 * sets for the `<template>`s the gxt plugin compiles at build time, is a
 * branded template function (`isTemplateFn`).
 *
 * A content mustache whose value is one renders it as a component through the
 * dynamic-content binding the host registers (`contentBinding`), and renders
 * what the value is after it changes. Unbranded, the template is a plain
 * function, which the binding calls as a getter, without a render context.
 */
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
// The compat test runtime (and with it the main entry) first: vite-node
// populates `export *` namespaces in import order (see
// plugins/__tests__/template-source.test.ts).
import { compileCompat, useEmberCompatRuntime } from './__test-utils__/ember-compat';
import { cell } from './reactive';
import { syncDom } from './runtime';
import { bindNativeContent } from './dom';
import { HOST_HOOKS, registerHostHooks } from './host-hooks';
import { isNativeRuntime } from './native-content';
import { isTemplateFn } from './template-fn';

const BRAND = { EMBER_TEMPLATE_BRAND: true };

// The HTML of the nodes of `parent` without comments (gxt marks blocks with
// comments).
function htmlOf(parent: Node): string {
  let html = '';
  parent.childNodes.forEach((node) => {
    if (node.nodeType === 3) {
      html += node.nodeValue ?? '';
    } else if (node.nodeType === 1) {
      const element = node as Element;
      const tag = element.localName;
      html += `<${tag}>${htmlOf(element)}</${tag}>`;
    }
  });
  return html;
}

function clearHooks() {
  delete (HOST_HOOKS as Record<string, unknown>).contentBinding;
  delete (HOST_HOOKS as Record<string, unknown>).classifyContent;
}

describe('Ember compat: a branded template-only template as content (EMBER_TEMPLATE_BRAND)', () => {
  const compat = useEmberCompatRuntime();
  beforeEach(clearHooks);
  afterEach(clearHooks);

  const html = () => htmlOf(compat.fixture.container);

  test('a template compiled with the flag is a template function, without it a plain one', () => {
    expect(isTemplateFn(compileCompat('Hello', {}, BRAND))).toBe(true);
    expect(isTemplateFn(compileCompat('Hello'))).toBe(false);
  });

  test('the value of a content mustache renders as a component, and follows its value', async () => {
    registerHostHooks({ contentBinding: bindNativeContent });
    const Hello = compileCompat('Hello, <b>world</b>!', {}, BRAND);
    const Bye = compileCompat('<i>Bye</i>', {}, BRAND);
    const state = cell<unknown>(Hello);
    compat.render(compileCompat('[{{state.value}}]', { state }, BRAND));
    expect(html()).toBe('[Hello, <b>world</b>!]');

    state.update(Bye);
    await syncDom();
    expect(html()).toBe('[<i>Bye</i>]');

    state.update('text');
    await syncDom();
    expect(html()).toBe('[text]');

    state.update(Hello);
    await syncDom();
    expect(html()).toBe('[Hello, <b>world</b>!]');
    expect(isNativeRuntime()).toBe(false);
  });

  test('a template read from the scope renders in a block', async () => {
    registerHostHooks({ contentBinding: bindNativeContent });
    const Hello = compileCompat('<b>Hello</b>', {}, BRAND);
    const show = cell(true);
    compat.render(compileCompat('{{#if show.value}}{{Hello}}{{/if}}', { show, Hello }, BRAND));
    expect(html()).toBe('<b>Hello</b>');

    show.update(false);
    await syncDom();
    expect(html()).toBe('');

    show.update(true);
    await syncDom();
    expect(html()).toBe('<b>Hello</b>');
  });
});
