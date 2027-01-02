import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { createDOMFixture, type DOMFixture } from './__test-utils__';
import { Component } from './component';
import { $template, RENDERED_NODES_PROPERTY, addToTree } from './shared';
import { $_c, $_args } from './dom';
import { renderElement } from './render-core';

describe('component instantiation via Reflect.construct', () => {
  let fixture: DOMFixture;

  beforeEach(() => {
    fixture = createDOMFixture();
  });

  afterEach(() => {
    fixture.cleanup();
  });

  function createParent() {
    const parent = new Component({});
    parent[RENDERED_NODES_PROPERTY] = [];
    addToTree(fixture.root, parent);
    return parent;
  }

  test('instantiates a class component with args, fw, and new.target', () => {
    let receivedArgs: any;
    let receivedFw: any;
    let receivedNewTarget: unknown;
    let createdInstance: unknown;

    class BasicComponent extends Component<{ Args: { label: string } }> {
      constructor(args: any, fw: any) {
        super(args);
        receivedArgs = args;
        receivedFw = fw;
        receivedNewTarget = new.target;
        createdInstance = this;
      }

      [$template] = (() => {
        const el = fixture.document.createElement('span');
        el.textContent = this.args.label;
        return el;
      }) as any;
    }

    const parent = createParent();
    const fwMarker = { marker: 'fw' };
    const args = $_args({ label: 'hello' }, false, fwMarker as any);
    const rendered = $_c(BasicComponent as any, args, parent);
    renderElement(fixture.api, parent, fixture.container, rendered);

    expect(createdInstance).toBeInstanceOf(BasicComponent);
    expect(receivedNewTarget).toBe(BasicComponent);
    expect(receivedArgs).toBe(args);
    expect(receivedArgs.label).toBe('hello');
    expect(receivedFw).toBe(fwMarker);
    expect(fixture.container.textContent).toBe('hello');
  });

  test('instantiates a subclass component preserving new.target and prototype chain', () => {
    let baseNewTarget: unknown;
    let subArgs: any;
    let subFw: any;
    let createdInstance: unknown;

    class BaseComponent extends Component<{ Args: { count: number } }> {
      constructor(args: any, _fw: any) {
        super(args);
        baseNewTarget = new.target;
      }
    }

    class SubComponent extends BaseComponent {
      constructor(args: any, fw: any) {
        super(args, fw);
        subArgs = args;
        subFw = fw;
        createdInstance = this;
      }

      [$template] = (() => {
        const el = fixture.document.createElement('div');
        el.textContent = String(this.args.count * 2);
        return el;
      }) as any;
    }

    const parent = createParent();
    const fwMarker = { marker: 'sub-fw' };
    const args = $_args({ count: 21 }, false, fwMarker as any);
    const rendered = $_c(SubComponent as any, args, parent);
    renderElement(fixture.api, parent, fixture.container, rendered);

    expect(createdInstance).toBeInstanceOf(SubComponent);
    expect(createdInstance).toBeInstanceOf(BaseComponent);
    expect(baseNewTarget).toBe(SubComponent);
    expect(subArgs).toBe(args);
    expect(subFw).toBe(fwMarker);
    expect(fixture.container.textContent).toBe('42');
  });

  test('instantiates a proxied constructor via Reflect.construct construct trap', () => {
    let trapTarget: unknown;
    let trapArgArray: unknown[] = [];
    let trapNewTarget: unknown;
    let constructorNewTarget: unknown;

    class TargetComponent extends Component<{ Args: { text: string } }> {
      constructor(args: any, _fw: any) {
        super(args);
        constructorNewTarget = new.target;
      }

      [$template] = (() => {
        const el = fixture.document.createElement('p');
        el.textContent = this.args.text;
        return el;
      }) as any;
    }

    const ProxiedComponent = new Proxy(TargetComponent, {
      construct(target, argArray, newTarget) {
        trapTarget = target;
        trapArgArray = argArray;
        trapNewTarget = newTarget;
        return Reflect.construct(target, argArray, newTarget);
      },
    });

    const parent = createParent();
    const fwMarker = { marker: 'proxy-fw' };
    const args = $_args({ text: 'proxied' }, false, fwMarker as any);
    const rendered = $_c(ProxiedComponent as any, args, parent);
    renderElement(fixture.api, parent, fixture.container, rendered);

    expect(trapTarget).toBe(TargetComponent);
    expect(trapNewTarget).toBe(ProxiedComponent);
    expect(constructorNewTarget).toBe(ProxiedComponent);
    expect(trapArgArray).toHaveLength(2);
    expect(trapArgArray[0]).toBe(args);
    expect(trapArgArray[1]).toBe(fwMarker);
    expect(fixture.container.textContent).toBe('proxied');
  });

  test('instantiates a constructor returned by a factory function via Reflect.construct', () => {
    let trapCalled = false;
    let receivedArgs: any;
    let receivedFw: any;

    class DeferredComponent extends Component<{ Args: { name: string } }> {
      constructor(args: any, fw: any) {
        super(args);
        receivedArgs = args;
        receivedFw = fw;
      }

      [$template] = (() => {
        const el = fixture.document.createElement('b');
        el.textContent = this.args.name;
        return el;
      }) as any;
    }

    const ProxiedDeferred = new Proxy(DeferredComponent, {
      construct(target, argArray, newTarget) {
        trapCalled = true;
        return Reflect.construct(target, argArray, newTarget);
      },
    });

    const factory = () => ProxiedDeferred;

    const parent = createParent();
    const fwMarker = { marker: 'factory-fw' };
    const args = $_args({ name: 'from-factory' }, false, fwMarker as any);
    const rendered = $_c(factory as any, args, parent);
    renderElement(fixture.api, parent, fixture.container, rendered);

    expect(trapCalled).toBe(true);
    expect(receivedArgs).toBe(args);
    expect(receivedFw).toBe(fwMarker);
    expect(fixture.container.textContent).toBe('from-factory');
  });
});
