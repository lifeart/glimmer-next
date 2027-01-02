/**
 * A function as a content value under a compat host's binding
 * (`nativeDeepFnValue` without the native runtime's binding): a function that
 * is the value of a mustache is a helper without arguments. It is called once,
 * and what it returns is content as Glimmer appends a helper's result: a
 * returned component, helper or function is its text. A getter the compiler
 * made of an argument (`$_argThunk`) is read through, and the native runtime
 * reads a value as it did.
 */
import { afterEach, describe, test, expect, vi } from 'vitest';
import { HOST_HOOKS } from './host-hooks';
import { $_argThunk } from './helpers/-private';
import { nativeDeepFnValue, setNativeContentBinding } from './native-content';

class Hello {
  static toString() {
    return 'Hello component';
  }
}
const helperDefinition = { toString: () => 'helper definition' };
const trusted = { toHTML: () => '<b>html</b>', toString: () => '<b>html</b>' };
const shout = () => 'called';

function classify(value: unknown): 'component' | 'helper' | 'html' | undefined {
  if (value === Hello) return 'component';
  if (value === helperDefinition) return 'helper';
  if (value === trusted) return 'html';
  return undefined;
}

describe('a function as a content value', () => {
  const classifyContent = HOST_HOOKS.classifyContent;

  afterEach(() => {
    HOST_HOOKS.classifyContent = classifyContent;
    setNativeContentBinding(null);
    vi.unstubAllGlobals();
  });

  describe('with a compat host binding', () => {
    test('it is a helper without arguments: called once, its result is content as it is', () => {
      HOST_HOOKS.classifyContent = classify;
      let calls = 0;
      const giveHello = () => {
        calls++;
        return Hello;
      };
      expect(nativeDeepFnValue(() => giveHello)).toBe('Hello component');
      expect(calls).toBe(1);
      expect(nativeDeepFnValue(() => () => helperDefinition)).toBe('helper definition');
      expect(nativeDeepFnValue(() => () => shout)).toBe(String(shout));
      expect(nativeDeepFnValue(() => () => 'text')).toBe('text');
      expect(nativeDeepFnValue(() => () => trusted)).toBe(trusted);
      expect(nativeDeepFnValue(() => () => undefined)).toBe(undefined);
    });

    test('a component or a helper definition is the value', () => {
      HOST_HOOKS.classifyContent = classify;
      expect(nativeDeepFnValue(() => Hello)).toBe(Hello);
      expect(nativeDeepFnValue(() => helperDefinition)).toBe(helperDefinition);
    });

    test('a getter of an argument is read through', () => {
      HOST_HOOKS.classifyContent = classify;
      expect(nativeDeepFnValue(() => $_argThunk(() => Hello))).toBe(Hello);
      expect(nativeDeepFnValue(() => $_argThunk(() => 'text'))).toBe('text');
      const giveHello = () => Hello;
      expect(nativeDeepFnValue(() => $_argThunk(() => giveHello))).toBe('Hello component');
    });
  });

  describe('with the native runtime binding', () => {
    test('thunks are read through and a returned component is the value', () => {
      HOST_HOOKS.classifyContent = classify;
      setNativeContentBinding(() => () => undefined);
      expect(nativeDeepFnValue(() => () => Hello)).toBe(Hello);
      expect(nativeDeepFnValue(() => () => () => 'text')).toBe('text');
      expect(nativeDeepFnValue(() => () => shout)).toBe('called');
    });

    test('a native build reads a value the same way without the binding', () => {
      vi.stubGlobal('EMBER_NATIVE', true);
      HOST_HOOKS.classifyContent = classify;
      expect(nativeDeepFnValue(() => () => Hello)).toBe(Hello);
      expect(nativeDeepFnValue(() => () => shout)).toBe('called');
    });
  });
});
