/**
 * A list that is empty and gets another empty collection keeps its `{{else}}`
 * block.
 *
 * A list that goes empty clears its parent in bulk when it owns it
 * (`fastCleanup`) and renders its `{{else}}` block. A list that was empty
 * already took the same path: the bulk clear removed the block's nodes, and
 * the block, still held as rendered, was not rendered again — the list showed
 * nothing where it shows its `{{else}}` block.
 */
import { describe, test, expect } from 'vitest';
// The compat test runtime (and with it the main entry) first: vite-node
// populates `export *` namespaces in import order (see
// plugins/__tests__/template-source.test.ts).
import { compileCompat, useEmberCompatRuntime } from './__test-utils__/ember-compat';
import { cell } from './reactive';
import { syncDom } from './runtime';

describe('a list that stays empty keeps its {{else}} block', () => {
  const compat = useEmberCompatRuntime();
  const text = () => compat.fixture.container.textContent;

  async function settle() {
    await syncDom();
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  for (const [name, flags] of [
    ['a sync list', { FORCE_SYNC_LIST: true }],
    ['an async list', { FORCE_SYNC_LIST: false }],
  ] as const) {
    test(`${name} that was rendered empty`, async () => {
      const state = cell<unknown[]>([]);
      compat.render(
        compileCompat(
          '{{#each state.value as |item|}}[{{item}}]{{else}}empty{{/each}}',
          { state },
          flags,
        ),
      );
      expect(text()).toBe('empty');

      state.update([]);
      await settle();
      expect(text()).toBe('empty');

      state.update(['a']);
      await settle();
      expect(text()).toBe('[a]');
    });

    test(`${name} that went empty`, async () => {
      const state = cell<unknown[]>(['a', 'b']);
      compat.render(
        compileCompat(
          '{{#each state.value as |item|}}[{{item}}]{{else}}empty{{/each}}',
          { state },
          flags,
        ),
      );
      expect(text()).toBe('[a][b]');

      state.update([]);
      await settle();
      expect(text()).toBe('empty');

      state.update([]);
      await settle();
      expect(text()).toBe('empty');

      state.update(['c']);
      await settle();
      expect(text()).toBe('[c]');
    });
  }
});
