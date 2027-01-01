import { describe, test, expect } from 'vitest';
import { preprocess } from '@glimmer/syntax';
import { createContext, initializeVisitors } from '../context';
import { visit, visitChildren } from '../visitors';
import { compile } from '../compile';
import {
  isHBSControlExpression,
  isHBSNode,
  isRuntimeTag,
  type ElementNamespace,
  type HBSChild,
} from '../types';
import { SYMBOLS } from '../serializers/symbols';

const PROVIDED: Record<string, ElementNamespace> = {
  [SYMBOLS.HTML_NAMESPACE]: 'html',
  [SYMBOLS.SVG_NAMESPACE]: 'svg',
  [SYMBOLS.MATH_NAMESPACE]: 'mathml',
};

/**
 * The namespace each element of `template` is created in: the one of the
 * namespace provider around it. An element is listed under `#id` when it has
 * an id, under its tag otherwise.
 */
function namespaces(template: string): Record<string, ElementNamespace> {
  const ctx = createContext(template);
  initializeVisitors(ctx, visit, visitChildren);
  const found: Record<string, ElementNamespace> = {};

  const walk = (children: readonly HBSChild[], namespace: ElementNamespace): void => {
    for (const child of children) {
      if (isHBSControlExpression(child)) {
        walk(child.children, namespace);
        walk(child.inverse ?? [], namespace);
      } else if (isHBSNode(child)) {
        if (isRuntimeTag(child.tag)) {
          walk(child.children, PROVIDED[child.tag.symbol] ?? namespace);
          continue;
        }
        const id = child.attributes.find(([name]) => name === 'id')?.[1];
        const key = id !== undefined && id.kind === 'literal' ? `#${id.value}` : child.tag;
        found[key as string] = namespace;
        walk(child.children, namespace);
      }
    }
  };

  walk(visitChildren(ctx, preprocess(template).body), 'html');
  expect(ctx.errors).toEqual([]);
  return found;
}

describe('foreign content: the namespace of an element', () => {
  test('<svg> and <math> start their namespace', () => {
    expect(namespaces('<div><svg><path /></svg><math><mrow /></math><p></p></div>')).toEqual({
      div: 'html',
      svg: 'svg',
      path: 'svg',
      math: 'mathml',
      mrow: 'mathml',
      p: 'html',
    });
  });

  test('the children of an SVG HTML integration point follow the HTML rules', () => {
    expect(
      namespaces(
        '<svg><foreignObject><math><mi id="a">x</mi></math><svg id="b"><circle /></svg><div id="d"></div></foreignObject><desc><math><mrow id="c" /></math></desc></svg>'
      )
    ).toMatchObject({
      foreignObject: 'svg',
      '#a': 'mathml',
      '#b': 'svg',
      circle: 'svg',
      '#d': 'html',
      desc: 'svg',
      '#c': 'mathml',
    });
  });

  test('SVG integration points are matched case-insensitively', () => {
    expect(namespaces('<svg><foreignobject><p></p></foreignobject></svg>')).toMatchObject({
      foreignobject: 'svg',
      p: 'html',
    });
  });

  test('the children of a MathML text integration point follow the HTML rules', () => {
    expect(
      namespaces(
        '<math><mtext><svg id="a"><circle /></svg></mtext><mi><b>x</b></mi><mo><span>+</span></mo><mn><i>1</i></mn><ms><u>s</u></ms><mtext><mglyph></mglyph><malignmark></malignmark><mi id="b">z</mi></mtext></math>'
      )
    ).toMatchObject({
      mtext: 'mathml',
      '#a': 'svg',
      circle: 'svg',
      b: 'html',
      span: 'html',
      i: 'html',
      u: 'html',
      mglyph: 'mathml',
      malignmark: 'mathml',
      '#b': 'html',
    });
  });

  test('the children of <annotation-xml> follow its encoding', () => {
    expect(
      namespaces(
        '<math><semantics><annotation-xml><svg id="a"></svg></annotation-xml><annotation-xml encoding="text/html"><span>x</span></annotation-xml><annotation-xml encoding="application/xhtml+xml"><p>x</p></annotation-xml><annotation-xml encoding="TEXT/HTML"><em>x</em></annotation-xml><annotation-xml encoding="application/mathml+xml"><mi id="b">x</mi></annotation-xml><annotation-xml><mi id="c">x</mi><sVg id="d"></sVg></annotation-xml><annotation-xml encoding={{this.encoding}}><mi id="e">x</mi></annotation-xml></semantics></math>'
      )
    ).toMatchObject({
      'annotation-xml': 'mathml',
      '#a': 'svg',
      span: 'html',
      p: 'html',
      em: 'html',
      '#b': 'mathml',
      '#c': 'mathml',
      '#d': 'svg',
      '#e': 'mathml',
    });
  });

  test('<math> in other SVG elements is SVG, <svg> in other MathML elements is MathML', () => {
    expect(
      namespaces('<svg><g><math id="a"></math></g></svg><math><mrow><svg id="b"></svg></mrow></math>')
    ).toMatchObject({ '#a': 'svg', '#b': 'mathml' });
  });

  test('a block keeps the element it is in', () => {
    expect(
      namespaces(
        '<svg>{{#if this.a}}<g></g>{{else}}<math id="a"></math>{{/if}}<desc>{{#if this.a}}<p></p>{{/if}}</desc></svg>'
      )
    ).toMatchObject({ g: 'svg', '#a': 'svg', p: 'html' });
  });

  test('the elements a component is given are placed as the first ones of a template', () => {
    expect(namespaces('<svg><g><this.Layer><path /><div></div><math></math></this.Layer></g></svg>')).toMatchObject({
      path: 'svg',
      div: 'svg',
      math: 'mathml',
    });
  });

  test('<foreignObject> without an <svg> around it has HTML children', () => {
    expect(namespaces('<foreignObject><div></div><svg><rect /></svg></foreignObject>')).toEqual({
      foreignObject: 'html',
      div: 'html',
      svg: 'svg',
      rect: 'svg',
    });
    expect(compile('<foreignObject><div></div></foreignObject>').code).toContain(
      SYMBOLS.HTML_NAMESPACE
    );
  });

  test('<desc> without an <svg> around it has HTML children, <title> is left as it is', () => {
    expect(namespaces('<desc><b id="x"></b></desc>')).toEqual({ desc: 'html', '#x': 'html' });
    expect(compile('<desc><b></b></desc>').code).toContain(SYMBOLS.HTML_NAMESPACE);
    expect(compile('<title><b></b></title>').code).not.toContain(SYMBOLS.HTML_NAMESPACE);
  });

  test('a namespace provider is only around an element that changes the namespace', () => {
    const count = (code: string, symbol: string) => code.split(`${symbol},`).length - 1;

    const nested = compile('<svg><g><svg><rect /></svg></g></svg>').code;
    expect(count(nested, SYMBOLS.SVG_NAMESPACE)).toBe(1);

    // Text has no namespace.
    const text = compile('<svg><title>Chart</title></svg><math><mi>x</mi></math>').code;
    expect(text).not.toContain(SYMBOLS.HTML_NAMESPACE);
  });
});

describe('foreign content: tags that end it', () => {
  for (const template of [
    '<svg><menu></menu></svg>',
    '<math><menu></menu></math>',
    '<svg><mi><b>x</b></mi></svg>',
    '<svg><dIv></dIv></svg>',
    '<svg><annotation-xml encoding="text/html"><div></div></annotation-xml></svg>',
    '<svg><foreignObject><svg><div></div></svg></foreignObject></svg>',
    '<math>{{#if this.a}}<p></p>{{/if}}</math>',
  ]) {
    test(`${template} is an error`, () => {
      const result = compile(template);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]!.code).toBe('E017');
      expect(result.errors[0]!.message).toMatch(/inside an SVG context/);
    });
  }

  test('the body of a native {{#in-element}} is placed as the first elements of a template are', () => {
    const native = { flags: { EMBER_NATIVE: true, EMBER_IN_ELEMENT: true } as never };
    const template = '<svg>{{#in-element this.dest}}<div></div><svg><rect /></svg>{{/in-element}}</svg>';
    // Under the Ember native runtime the destination decides the namespace.
    const result = compile(template, native);
    expect(result.errors).toEqual([]);
    expect(result.code.split(`${SYMBOLS.SVG_NAMESPACE},`).length - 1).toBe(2);
    // Elsewhere the block keeps the element it is written in.
    const standalone = compile(template);
    expect(standalone.errors).toHaveLength(1);
    expect(standalone.errors[0]!.code).toBe('E017');
  });

  test('the body of an {{#in-element}} a host renders in its destination is placed the same way', () => {
    // EMBER_IN_ELEMENT without the native runtime: the Ember compat backend,
    // whose own `$_inElement` creates the block's elements in the namespace
    // of the destination.
    const compat = { flags: { WITH_EMBER_INTEGRATION: true, EMBER_IN_ELEMENT: true } as never };
    const template = '<svg>{{#in-element this.dest}}<div></div><svg><rect /></svg>{{/in-element}}</svg>';
    const result = compile(template, compat);
    expect(result.errors).toEqual([]);
    // The outer `<svg>` and the one in the block: the block's `<div>` is in
    // no provider of its own.
    expect(result.code.split(`${SYMBOLS.SVG_NAMESPACE},`).length - 1).toBe(2);
    expect(result.code.split(`${SYMBOLS.HTML_NAMESPACE},`).length - 1).toBe(0);
    // A `<foreignObject>` at the top of the block is a child of an SVG
    // destination: its content is HTML, as at the top of a template.
    const integration = compile(
      '<svg>{{#in-element this.dest}}<foreignObject><p></p></foreignObject>{{/in-element}}</svg>',
      compat,
    );
    expect(integration.errors).toEqual([]);
    expect(integration.code.split(`${SYMBOLS.HTML_NAMESPACE},`).length - 1).toBe(1);
    // Without the flag the block keeps the element it is written in.
    const integrationOnly = compile(template, {
      flags: { WITH_EMBER_INTEGRATION: true } as never,
    });
    expect(integrationOnly.errors).toHaveLength(1);
    expect(integrationOnly.errors[0]!.code).toBe('E017');
  });

  test('they are allowed where the HTML rules apply', () => {
    for (const template of [
      '<svg><foreignObject><div><p></p></div></foreignObject></svg>',
      '<math><mtext><b>x</b></mtext></math>',
      '<math><annotation-xml encoding="text/html"><div></div></annotation-xml></math>',
      '<svg><this.Layer><div></div></this.Layer></svg>',
    ]) {
      expect(compile(template).errors, template).toEqual([]);
    }
  });
});
