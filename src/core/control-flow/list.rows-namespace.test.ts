/**
 * The namespace of the rows of an `{{#each}}`: the one in effect where the
 * list renders. A list under an `<svg>` creates SVG rows, under a `<math>`
 * MathML rows, under a `<foreignObject>` HTML rows again; so do the rows it
 * adds later, its `{{else}}` block, the lists in its rows, and the components
 * its rows invoke.
 *
 * Two things decide it. The dom api of the list, which its rows are created
 * with: under the Ember native runtime the compiler hands a list the component
 * whose template holds it, so the api is read at the list's parent in the
 * render tree. And the static-block row path, which parses a row's markup as
 * HTML: it is for a list whose api creates HTML elements.
 *
 * Templates are compiled with the native flags and bound to the main entry,
 * as in in-element-render-node.test.ts.
 */
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import * as main from '../index';
import { Component } from '../component';
import { RENDERED_NODES_PROPERTY, COMPONENT_ID_PROPERTY, addToTree, $template } from '../shared';
import { $SELF } from '../self';
import { cId } from '../tree';
import { $_c, $_args, $_edp, Root, bindNativeContent } from '../dom';
import { createDOMFixture, type DOMFixture } from '../__test-utils__';
import { renderElement } from '../render-core';
import { tagFor, dirtyCell } from '../tags';
import { syncDom } from '../runtime';
import { cell } from '../reactive';
import { setNativeContentBinding } from '../native-content';
import { cleanupFastContext, provideContext, RENDERING_CONTEXT } from '../context';
import { registerItemReferenceRuntime } from '../item-references';
import { ForeignBrowserDOMApi } from '../foreign-api';
import { SyncListComponent } from './list';
import { NS_HTML, NS_MATHML, NS_SVG } from '../namespaces';
import type { StaticBlockDef } from '../static-block';
import { compileTemplateSource } from '../../../plugins/runtime-compiler';

const FLAGS = {
  WITH_EMBER_INTEGRATION: true,
  WITH_HELPER_MANAGER: true,
  WITH_MODIFIER_MANAGER: true,
  FORCE_SYNC_LIST: true,
  EMBER_IN_ELEMENT: true,
  EMBER_NATIVE: true,
  EMBER_SELF: true,
  EMBER_PROPERTY_TAGS: true,
};

const NAMES: Record<string, string> = {
  [NS_HTML]: 'html',
  [NS_SVG]: 'svg',
  [NS_MATHML]: 'mathml',
};

type RuntimeConstants = { EMBER_NATIVE: boolean; WITH_EMBER_INTEGRATION: boolean };
const runtime = globalThis as unknown as RuntimeConstants;

function compileNative(tpl: string, scope: Record<string, unknown> = {}) {
  const bindings = new Set(Object.keys(scope));
  const { source, scopeNames, errors } = compileTemplateSource(tpl, { flags: FLAGS, bindings });
  expect(errors).toHaveLength(0);
  const exported = main as unknown as Record<string, unknown>;
  const names = [...scopeNames, ...bindings];
  // eslint-disable-next-line no-new-func
  return new Function(...names, `"use strict"; return ${source};`)(
    ...scopeNames.map((name) => exported[name]),
    ...[...bindings].map((name) => scope[name]),
  ) as (...args: unknown[]) => unknown;
}

// A component that renders `tpl` with `self` as its `this`.
function withSelf(tpl: unknown, self: object) {
  return function SelfComponent() {
    return { [COMPONENT_ID_PROPERTY]: cId(), [$SELF]: self, [$template]: tpl };
  };
}

// `localName namespace` of every element in `root`, in document order.
function namespaces(root: Element): string[] {
  return Array.from(root.querySelectorAll('*')).map(
    (element) => `${element.localName.toLowerCase()} ${NAMES[element.namespaceURI ?? '']}`,
  );
}

describe('the namespace of the rows of an {{#each}} (Ember native runtime)', () => {
  let fixture: DOMFixture;
  let savedConstants: RuntimeConstants;

  // Render `tpl` in the fixture's root (the HTML dom api) into its container.
  function render(tpl: unknown) {
    const parent = new Component({});
    parent[RENDERED_NODES_PROPERTY] = [];
    addToTree(fixture.root, parent);
    const instance = $_c(tpl as any, $_args({}, false, $_edp as any), parent);
    renderElement(fixture.api, parent, fixture.container, instance);
    return parent;
  }

  async function set(obj: Record<string, unknown>, key: string, value: unknown) {
    obj[key] = value;
    dirtyCell(tagFor(obj, key));
    await syncDom();
  }

  const rendered = () => namespaces(fixture.container);

  beforeEach(() => {
    savedConstants = {
      EMBER_NATIVE: runtime.EMBER_NATIVE,
      WITH_EMBER_INTEGRATION: runtime.WITH_EMBER_INTEGRATION,
    };
    runtime.WITH_EMBER_INTEGRATION = true;
    runtime.EMBER_NATIVE = true;
    registerItemReferenceRuntime();
    fixture = createDOMFixture();
    setNativeContentBinding(bindNativeContent);
  });

  afterEach(() => {
    setNativeContentBinding(null);
    fixture.cleanup();
    runtime.EMBER_NATIVE = savedConstants.EMBER_NATIVE;
    runtime.WITH_EMBER_INTEGRATION = savedConstants.WITH_EMBER_INTEGRATION;
  });

  // The three ways a list builds its rows: a static row of a list keyed by
  // identity (the static-block path), and the rows of a list keyed by
  // position and of a row that reads its item (the compiled callback).
  for (const [name, each, row] of [
    ['keyed by identity, a static row', '{{#each this.items as |item|}}', '<circle />'],
    ['keyed by position', '{{#each this.items key="@index" as |item|}}', '<circle />'],
    ['a row that reads its item', '{{#each this.items as |item|}}', '<circle r={{item}} />'],
  ] as const) {
    test(`under an <svg> the rows are SVG elements, also the rows added later (${name})`, async () => {
      const self = { items: [1, 2] as unknown[] };
      render(withSelf(compileNative(`<svg>${each}${row}{{/each}}</svg><p></p>`), self));
      expect(rendered()).toEqual(['svg svg', 'circle svg', 'circle svg', 'p html']);

      await set(self, 'items', [1, 2, 3]);
      expect(rendered()).toEqual(['svg svg', 'circle svg', 'circle svg', 'circle svg', 'p html']);

      await set(self, 'items', []);
      await set(self, 'items', [4]);
      expect(rendered()).toEqual(['svg svg', 'circle svg', 'p html']);
    });
  }

  test('the {{else}} block of a list under an <svg> is SVG, and the rows that replace it', async () => {
    const self = { items: [] as unknown[] };
    render(
      withSelf(
        compileNative('<svg>{{#each this.items as |item|}}<circle />{{else}}<rect />{{/each}}</svg>'),
        self,
      ),
    );
    expect(rendered()).toEqual(['svg svg', 'rect svg']);

    await set(self, 'items', [1]);
    expect(rendered()).toEqual(['svg svg', 'circle svg']);

    await set(self, 'items', []);
    expect(rendered()).toEqual(['svg svg', 'rect svg']);
  });

  test('under a <math> the rows are MathML elements', async () => {
    const self = { items: ['x'] as unknown[] };
    render(
      withSelf(
        compileNative('<math>{{#each this.items as |item|}}<mrow><mi>{{item}}</mi></mrow>{{/each}}</math>'),
        self,
      ),
    );
    expect(rendered()).toEqual(['math mathml', 'mrow mathml', 'mi mathml']);

    await set(self, 'items', ['x', 'y']);
    expect(rendered()).toEqual([
      'math mathml',
      'mrow mathml',
      'mi mathml',
      'mrow mathml',
      'mi mathml',
    ]);
  });

  test('under a <foreignObject> the rows are HTML elements', async () => {
    const self = { items: [1] as unknown[] };
    render(
      withSelf(
        compileNative(
          '<svg><foreignObject>{{#each this.items as |item|}}<p><b></b></p>{{/each}}</foreignObject></svg>',
        ),
        self,
      ),
    );
    expect(rendered()).toEqual(['svg svg', 'foreignobject svg', 'p html', 'b html']);

    await set(self, 'items', [1, 2]);
    expect(rendered()).toEqual([
      'svg svg',
      'foreignobject svg',
      'p html',
      'b html',
      'p html',
      'b html',
    ]);
  });

  test('a list in the rows of a list under an <svg> creates SVG rows', async () => {
    const group = { dots: [1] as unknown[] };
    const self = { groups: [group] as unknown[] };
    render(
      withSelf(
        compileNative(
          '<svg>{{#each this.groups as |group|}}<g>{{#each group.dots as |dot|}}<circle />{{/each}}</g>{{/each}}</svg>',
        ),
        self,
      ),
    );
    expect(rendered()).toEqual(['svg svg', 'g svg', 'circle svg']);

    await set(group, 'dots', [1, 2]);
    expect(rendered()).toEqual(['svg svg', 'g svg', 'circle svg', 'circle svg']);

    await set(self, 'groups', [group, { dots: [3] }]);
    expect(rendered()).toEqual([
      'svg svg',
      'g svg',
      'circle svg',
      'circle svg',
      'g svg',
      'circle svg',
    ]);
  });

  test('a row that is a component whose template starts with an SVG element', async () => {
    const Dot = compileNative('<circle /><g></g>');
    const self = { items: [1] as unknown[] };
    render(
      withSelf(compileNative('<svg>{{#each this.items as |item|}}<Dot />{{/each}}</svg>', { Dot }), self),
    );
    expect(rendered()).toEqual(['svg svg', 'circle svg', 'g svg']);

    await set(self, 'items', [1, 2]);
    expect(rendered()).toEqual(['svg svg', 'circle svg', 'g svg', 'circle svg', 'g svg']);
  });

  test('a list in an {{#in-element}} into an <svg> creates SVG rows', async () => {
    const svg = fixture.document.body.appendChild(
      fixture.document.createElementNS(NS_SVG, 'svg'),
    ) as unknown as Element;
    const self = { items: [1] as unknown[] };
    render(
      withSelf(
        compileNative(
          '<p></p>{{#in-element svg}}{{#each this.items as |item|}}<circle />{{/each}}{{/in-element}}',
          { svg },
        ),
        self,
      ),
    );
    expect(namespaces(svg)).toEqual(['circle svg']);

    await set(self, 'items', [1, 2]);
    expect(namespaces(svg)).toEqual(['circle svg', 'circle svg']);
    expect(rendered()).toEqual(['p html']);
  });

  test('a list of HTML rows is as before', async () => {
    const self = { items: [1] as unknown[] };
    render(
      withSelf(compileNative('<ul>{{#each this.items as |item|}}<li><b></b></li>{{/each}}</ul>'), self),
    );
    expect(rendered()).toEqual(['ul html', 'li html', 'b html']);

    await set(self, 'items', [1, 2]);
    expect(rendered()).toEqual(['ul html', 'li html', 'b html', 'li html', 'b html']);
  });
});

describe('the static-block row path of a list', () => {
  let fixture: DOMFixture;

  beforeEach(() => {
    fixture = createDOMFixture();
  });

  afterEach(() => {
    fixture.cleanup();
  });

  const block = {
    slots: [],
    create: () => fixture.document.createElement('li'),
    cloneFrame: () => ({ root: fixture.document.createElement('li'), nodes: [] }),
  } as unknown as StaticBlockDef;

  function list(root: Root) {
    const parent = new Component({});
    parent[RENDERED_NODES_PROPERTY] = [];
    addToTree(root, parent);
    const topMarker = fixture.document.createComment('');
    fixture.container.appendChild(topMarker);
    return new SyncListComponent(
      {
        tag: cell<{ id: number }[]>([]),
        key: 'id',
        ctx: parent,
        ItemComponent: () => [fixture.document.createElement('li')],
        block,
        blockValues: () => [],
      },
      fixture.container,
      topMarker,
    );
  }

  test('is taken by a list whose dom api creates HTML elements', () => {
    expect(list(fixture.root).block).toBe(block);
  });

  test('is not taken by a list whose dom api has a namespace: the markup of a block is parsed as HTML', () => {
    for (const namespace of [NS_SVG, NS_MATHML]) {
      cleanupFastContext();
      const root = new Root(fixture.document);
      provideContext(root, RENDERING_CONTEXT, new ForeignBrowserDOMApi(fixture.document, namespace));
      expect(list(root).block).toBe(null);
    }
  });
});
