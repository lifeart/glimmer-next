/**
 * Ember template order (EMBER_TEMPLATE_ORDER): a module compiled with the flag
 * imports `$_eager`, which its templates call, from '@lifeart/gxt'; a module
 * compiled without it neither emits nor imports it.
 *
 * `$_eager` is outside the always-on barrel import (plugins/symbols.ts
 * TEMPLATE_ORDER_SYMBOLS), so the module assembler imports it only under the
 * flag (plugins/template-wrapper.ts nativeTemplateSymbols).
 */
import { describe, test, expect } from 'vitest';
import { Preprocessor } from 'content-tag';
import { transform, type TransformResult } from './test';
import { defaultFlags } from './flags';
import { SYMBOLS, TEMPLATE_ORDER_SYMBOLS } from './symbols';

const preprocessor = new Preprocessor();
const preprocess = (source: string, filename: string): string =>
  preprocessor.process(source, { filename }).code;

function compiled(flags: object): string {
  const result = transform(
    preprocess('<template>{{this.title}}<Child /></template>', 'order.gts'),
    'order.gts',
    'development',
    false,
    { ...defaultFlags(), ASYNC_COMPILE_TRANSFORMS: false, ...flags },
  ) as TransformResult;
  return result.code;
}

describe('template order AOT auto-import ($_eager)', () => {
  test('with the flag a module emits and imports $_eager', () => {
    const code = compiled({ EMBER_TEMPLATE_ORDER: true });
    expect(code).toContain('$_eager(() => this.title)');
    expect(code).toMatch(/import\s*\{[^}]*\$_eager[^}]*\}\s*from\s*['"]@lifeart\/gxt['"]/);
  });

  test('without the flag a module does neither', () => {
    expect(compiled({})).not.toContain('$_eager');
  });

  test('$_eager is outside the always-on barrel import', () => {
    expect(TEMPLATE_ORDER_SYMBOLS).toContain('$_eager');
    expect(Object.values(SYMBOLS)).not.toContain('$_eager');
  });
});
