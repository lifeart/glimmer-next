/**
 * Ember template-function brand outside the native layer
 * (EMBER_TEMPLATE_BRAND): a template-only `<template>` of the Ember compat
 * build (WITH_EMBER_INTEGRATION without EMBER_NATIVE) is `$_tpl(function …)`,
 * the brand `isTemplateFn` reads, as under EMBER_NATIVE. A class-body template
 * stays unbranded.
 *
 * `$_tpl` is outside the always-on barrel import (plugins/symbols.ts
 * TEMPLATE_BRAND_SYMBOLS), so the module assembler imports it only under the
 * flag (plugins/template-wrapper.ts nativeTemplateSymbols).
 */
import { describe, test, expect } from 'vitest';
import { Preprocessor } from 'content-tag';
import { transform, type TransformResult } from './test';
import { defaultFlags } from './flags';
import { SYMBOLS, TEMPLATE_BRAND_SYMBOLS } from './symbols';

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
};

const SOURCE = `import Component from '@glimmer/component';

export const Hello = <template>Hello, world!</template>;

export default class Greeting extends Component {
  Hello = Hello;
  <template>{{this.Hello}}</template>
}
`;

function compiled(source: string, flags: object): string {
  const result = transform(
    preprocess(source, 'greeting.gjs'),
    'greeting.gjs',
    'production',
    false,
    { ...COMPAT, ...flags },
    source,
  ) as TransformResult;
  return result.code;
}

describe('EMBER_TEMPLATE_BRAND: template-only templates of a compat module are $_tpl-branded', () => {
  test('with the flag a template-only template is branded and named after its binding', () => {
    const code = compiled(SOURCE, { EMBER_TEMPLATE_BRAND: true });
    expect(code).toMatch(/const Hello = \$_tpl\(function Hello\(\)/);
    expect(code).toMatch(/import\s*\{[^}]*\$_tpl[^}]*\}\s*from\s*['"]@lifeart\/gxt['"]/);
  });

  test('with the flag a class-body template stays unbranded', () => {
    const code = compiled(SOURCE, { EMBER_TEMPLATE_BRAND: true });
    expect(code.match(/\$_tpl\(/g)).toHaveLength(1);
    expect(code).not.toMatch(/template\]? = \$_tpl\(/);
  });

  test('with the flag an anonymous default-export template is branded', () => {
    const code = compiled('<template>hi</template>\n', { EMBER_TEMPLATE_BRAND: true });
    expect(code).toMatch(/export default \$_tpl\(function \(\)/);
  });

  test('without the flag a module neither emits nor imports $_tpl', () => {
    const code = compiled(SOURCE, {});
    expect(code).not.toContain('$_tpl');
    expect(code).toMatch(/const Hello = function \(\)/);
  });

  test('$_tpl is outside the always-on barrel import', () => {
    expect(TEMPLATE_BRAND_SYMBOLS).toContain('$_tpl');
    expect(Object.values(SYMBOLS)).not.toContain('$_tpl');
  });
});
