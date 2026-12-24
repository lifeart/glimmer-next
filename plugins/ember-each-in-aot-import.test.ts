/**
 * Ember `{{#each-in}}` keyword outside the native layer (EMBER_EACH_IN): a
 * `<template>` of the Ember compat build (WITH_EMBER_INTEGRATION without
 * EMBER_NATIVE) compiles `{{#each-in}}` to an `each` over `$__eachIn(obj, key)`,
 * as under EMBER_NATIVE. Without the flag a hyphenated block is a component
 * invoked by name in compat mode.
 *
 * `$__eachIn` is outside the always-on barrel import (plugins/symbols.ts
 * EACH_IN_SYMBOLS), so the module assembler imports it only under the flag
 * (plugins/template-wrapper.ts nativeTemplateSymbols).
 */
import { describe, test, expect } from 'vitest';
import { Preprocessor } from 'content-tag';
import { transform, type TransformResult } from './test';
import { defaultFlags } from './flags';
import { SYMBOLS, EACH_IN_SYMBOLS } from './symbols';

const preprocessor = new Preprocessor();
const preprocess = (source: string, filename: string): string =>
  preprocessor.process(source, { filename }).code;

const COMPAT = {
  ...defaultFlags(),
  ASYNC_COMPILE_TRANSFORMS: false,
  IS_GLIMMER_COMPAT_MODE: true,
  WITH_EMBER_INTEGRATION: true,
  WITH_HELPER_MANAGER: true,
  WITH_MODIFIER_MANAGER: true,
  FORCE_SYNC_LIST: true,
};

const SOURCE = `const entries = { a: 1 };

export const Entries = <template>{{#each-in entries key="@key" as |key value|}}<li>{{key}}={{value}}</li>{{else}}none{{/each-in}}</template>;
`;

function compiled(flags: object): string {
  const result = transform(
    preprocess(SOURCE, 'entries.gjs'),
    'entries.gjs',
    'production',
    false,
    { ...COMPAT, ...flags },
    SOURCE,
  ) as TransformResult;
  return result.code;
}

describe('EMBER_EACH_IN: {{#each-in}} is the keyword in a compat <template>', () => {
  test('with the flag an each-in is an each over $__eachIn, keyed by its row keys', () => {
    const code = compiled({ EMBER_EACH_IN: true });
    expect(code).toContain('$__eachIn(entries, "@key")');
    expect(code).toContain('$_itemRefKey("@each-in")');
    expect(code).toContain('$_eachSync(');
    expect(code).not.toContain('EachIn');
  });

  test('with the flag a row reads its key and value through the reference to its entry', () => {
    const code = compiled({ EMBER_EACH_IN: true });
    expect(code).toMatch(/\$__entry_\w+\.value\[0\]/);
    expect(code).toMatch(/\$__entry_\w+\.value\[1\]/);
  });

  test('with the flag the module imports $__eachIn and the item reference runtime', () => {
    const code = compiled({ EMBER_EACH_IN: true });
    expect(code).toMatch(/import\s*\{[^}]*\$__eachIn[^}]*\}\s*from\s*['"]@lifeart\/gxt['"]/);
    expect(code).toMatch(
      /import\s*\{[^}]*\$_itemRefKey[^}]*\}\s*from\s*['"]@lifeart\/gxt\/item-references['"]/,
    );
  });

  test('without the flag a module neither emits nor imports $__eachIn', () => {
    const code = compiled({});
    expect(code).not.toContain('$__eachIn');
    expect(code).not.toContain('$_itemRefKey');
  });

  test('$__eachIn is outside the always-on barrel import', () => {
    expect(EACH_IN_SYMBOLS).toContain('$__eachIn');
    expect(Object.values(SYMBOLS)).not.toContain('$__eachIn');
  });
});
