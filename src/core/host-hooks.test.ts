import { describe, it, expect, afterEach } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scheduleRevalidate } from './runtime';
import {
  HOST_HOOKS,
  registerHostHooks,
  isHostFunctionalHelper,
  markHostFunctionalHelper,
  type HostHooks,
} from './host-hooks';

function resetHooks() {
  for (const key of Object.keys(HOST_HOOKS)) {
    delete (HOST_HOOKS as Record<string, unknown>)[key];
  }
}

describe('registerHostHooks', () => {
  afterEach(() => {
    resetHooks();
    delete (globalThis as Record<string, unknown>)['EmberFunctionalHelpers'];
  });

  it('merges registered hooks into the slot table', () => {
    const toBool = (v: unknown) => v === 'yes';
    registerHostHooks({ toBool });
    expect(HOST_HOOKS.toBool).toBe(toBool);
  });

  it('later registrations override per-key and keep other keys', () => {
    const first: HostHooks = {
      toBool: () => true,
      scheduleRevalidate: () => {},
    };
    registerHostHooks(first);
    const secondToBool = () => false;
    registerHostHooks({ toBool: secondToBool });
    expect(HOST_HOOKS.toBool).toBe(secondToBool);
    expect(HOST_HOOKS.scheduleRevalidate).toBe(first.scheduleRevalidate);
  });

  it('ignores undefined values instead of clearing a slot', () => {
    const toBool = () => true;
    registerHostHooks({ toBool });
    registerHostHooks({ toBool: undefined });
    expect(HOST_HOOKS.toBool).toBe(toBool);
  });

  describe('functional-helper brand', () => {
    it('prefers the registered hook pair', () => {
      const branded = new WeakSet<object>();
      registerHostHooks({
        isFunctionalHelper: (fn) => branded.has(fn as object),
        markFunctionalHelper: (fn) => void branded.add(fn as object),
      });
      const helper = () => {};
      expect(isHostFunctionalHelper(helper)).toBe(false);
      markHostFunctionalHelper(helper);
      expect(isHostFunctionalHelper(helper)).toBe(true);
    });

    it('falls back to the legacy EmberFunctionalHelpers global Set', () => {
      const legacy = new Set<unknown>();
      (globalThis as Record<string, unknown>)['EmberFunctionalHelpers'] =
        legacy;
      const helper = () => {};
      expect(isHostFunctionalHelper(helper)).toBe(false);
      markHostFunctionalHelper(helper);
      expect(legacy.has(helper)).toBe(true);
      expect(isHostFunctionalHelper(helper)).toBe(true);
    });

    it('is inert when neither hook nor legacy global exists', () => {
      const helper = () => {};
      expect(isHostFunctionalHelper(helper)).toBe(false);
      expect(() => markHostFunctionalHelper(helper)).not.toThrow();
    });
  });
});

// The `globalThis.__gxt*` slots that the host hooks replace. A host registers
// its hooks (`registerHostHooks`); the runtime does not read these.
describe('the globalThis.__gxt* slots the host hooks replace', () => {
  const SLOTS = [
    '__gxtToBool',
    '__gxtExternalSchedule',
    '__gxtRegisterListMarker',
    '__gxtUnregisterListMarker',
    '__gxtRebindEachItem',
    '__gxtRegisterObjectValueOwner',
    '__gxtCurrentTemplateThis',
  ];

  afterEach(() => {
    resetHooks();
    for (const slot of SLOTS) {
      delete (globalThis as Record<string, unknown>)[slot];
    }
  });

  it('no runtime module reads one', () => {
    const core = fileURLToPath(new URL('.', import.meta.url));
    const read = new RegExp(`\\.\\s*(${SLOTS.join('|')})\\b`);
    const found: string[] = [];
    for (const entry of readdirSync(core, { recursive: true }) as string[]) {
      if (!entry.endsWith('.ts') || entry.endsWith('.test.ts')) continue;
      const lines = readFileSync(join(core, entry), 'utf8').split('\n');
      lines.forEach((line, index) => {
        const code = line.trim();
        if (code.startsWith('//') || code.startsWith('*') || code.startsWith('/*')) return;
        if (read.test(code)) found.push(`${entry}:${index + 1}`);
      });
    }
    expect(found).toEqual([]);
  });

  it('scheduleRevalidate does not call globalThis.__gxtExternalSchedule', async () => {
    let legacy = 0;
    (globalThis as Record<string, unknown>).__gxtExternalSchedule = () => {
      legacy++;
    };
    scheduleRevalidate();
    // the built-in scheduler took it: let its microtask run
    await Promise.resolve();
    expect(legacy).toBe(0);

    let hooked = 0;
    registerHostHooks({
      scheduleRevalidate: () => {
        hooked++;
      },
    });
    scheduleRevalidate();
    expect(hooked).toBe(1);
    expect(legacy).toBe(0);
  });
});
