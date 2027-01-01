/**
 * `@lifeart/gxt/foreign-dom`: the SVG and MathML dom api of the Ember native
 * runtime for an element outside a template is registered when that entry is
 * evaluated, and by `setupGlobalScope`. Nothing else in this file imports the
 * entry, so the first tests see a build without it.
 *
 * Outside the Ember native runtime `domApiFor` needs no registration.
 */
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import './index';
import { domApiFor, registerForeignDomApi } from './provider';
import { setupGlobalScope } from './runtime-scope';
import { createDOMFixture, type DOMFixture } from './__test-utils__';
import { NS_HTML, NS_MATHML, NS_SVG } from './namespaces';

type RuntimeConstants = { EMBER_NATIVE: boolean };
const runtime = globalThis as unknown as RuntimeConstants;

describe('@lifeart/gxt/foreign-dom', () => {
  let fixture: DOMFixture;
  let savedNative: boolean;

  function kind(namespace: string, name: string): string {
    const parent = fixture.document.createElementNS(namespace, name);
    return String(domApiFor(parent, fixture.document));
  }

  beforeEach(() => {
    savedNative = runtime.EMBER_NATIVE;
    fixture = createDOMFixture();
  });

  afterEach(() => {
    fixture.cleanup();
    runtime.EMBER_NATIVE = savedNative;
  });

  test('outside the Ember native runtime an <svg> and a <math> give their api with nothing registered', () => {
    runtime.EMBER_NATIVE = false;
    expect(kind(NS_SVG, 'svg')).toBe('svg:dom-api');
    expect(kind(NS_MATHML, 'math')).toBe('mathml:dom-api');
    expect(kind(NS_SVG, 'foreignObject')).toBe('html:dom-api');
    expect(kind(NS_HTML, 'div')).toBe('html:dom-api');
  });

  test('under the Ember native runtime they give the HTML api until the entry is evaluated', async () => {
    runtime.EMBER_NATIVE = true;
    expect(kind(NS_SVG, 'svg')).toBe('html:dom-api');
    expect(kind(NS_MATHML, 'math')).toBe('html:dom-api');
    expect(kind(NS_HTML, 'div')).toBe('html:dom-api');

    await import('./foreign-dom');
    expect(kind(NS_SVG, 'svg')).toBe('svg:dom-api');
    expect(kind(NS_SVG, 'g')).toBe('svg:dom-api');
    expect(kind(NS_MATHML, 'math')).toBe('mathml:dom-api');
    expect(kind(NS_SVG, 'foreignObject')).toBe('html:dom-api');
    expect(kind(NS_MATHML, 'mi')).toBe('html:dom-api');
    expect(kind(NS_HTML, 'div')).toBe('html:dom-api');
  });

  test('setupGlobalScope registers it', () => {
    runtime.EMBER_NATIVE = true;
    registerForeignDomApi(undefined);
    expect(kind(NS_SVG, 'svg')).toBe('html:dom-api');

    setupGlobalScope();
    expect(kind(NS_SVG, 'svg')).toBe('svg:dom-api');
    expect(kind(NS_MATHML, 'math')).toBe('mathml:dom-api');
  });
});
