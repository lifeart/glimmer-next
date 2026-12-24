import { describe, test, expect } from 'vitest';
import { compile } from '../compile';

const COMPAT = { flags: { IS_GLIMMER_COMPAT_MODE: true } } as const;

/**
 * U1 — dynamic component tags whose head is an `@arg` must resolve the head
 * through the args alias ($a) instead of leaking a raw `@identifier` token into
 * the emitted JS (a SyntaxError outside decorator position).
 */
describe('dynamic @-path component tag normalization', () => {
  test('<@model.componentName /> resolves the @-head through $a (no raw @ token)', () => {
    const { code } = compile('<@model.componentName />', COMPAT);
    expect(code).toContain('$a.model.componentName');
    // The raw `@identifier` token must NOT leak into emitted code.
    expect(code).not.toMatch(/@[A-Za-z_$]/);
    // Still a dynamic-component getter call.
    expect(code).toContain('() => $a.model.componentName');
  });

  test('{{component @model.componentName}} normalizes the same way', () => {
    const { code } = compile('{{component @model.componentName}}', COMPAT);
    expect(code).toContain('() => $a.model.componentName');
    expect(code).not.toMatch(/@[A-Za-z_$]/);
  });

  test('@-head with special characters uses bracket notation', () => {
    const { code } = compile('<@weird-name.Foo />', COMPAT);
    expect(code).toContain('() => $a["weird-name"].Foo');
    expect(code).not.toMatch(/@[A-Za-z_$]/);
  });

  test('sibling this-path dynamic tag is unchanged (was already valid)', () => {
    const { code } = compile('<this.foo.Bar />', COMPAT);
    expect(code).toContain('() => this.foo.Bar');
  });
});

/**
 * Ember compat (WITH_EMBER_INTEGRATION): `<@comp>` invokes the component an
 * argument holds — a dynamic component (`$_dc`), as under EMBER_NATIVE —
 * with its block, block params and named blocks. The compat emission was the
 * element `$_tag('@comp', …)`, whose children are element children: block
 * params read `this.v`, a named block became `$_tag(':named', …)`, and the
 * block never reached the component's `{{yield}}`.
 */
describe('Ember compat: `<@comp>` is a dynamic component', () => {
  const EMBER_COMPAT = {
    flags: { IS_GLIMMER_COMPAT_MODE: true, WITH_EMBER_INTEGRATION: true },
  } as const;

  test('block params bind to the yielded values', () => {
    const { code } = compile('<@comp class="r" as |v|>[{{v}}]</@comp>', EMBER_COMPAT);
    expect(code).toContain('$_dc(() => $a.comp');
    expect(code).toMatch(/default: \(ctx0, v\) => \["\[", \(\) => \$__bpv\(v\), "\]"\]/);
    expect(code).not.toContain("$_tag('@comp'");
    expect(code).not.toContain('this.v');
  });

  test('self-closing, text block and named blocks', () => {
    expect(compile('<@comp />', EMBER_COMPAT).code).toContain(
      '$_dc(() => $a.comp, /*#__PURE__*/$_args({}, {}, $_edp), this, undefined, "@comp")',
    );
    expect(compile('<@comp>text</@comp>', EMBER_COMPAT).code).toMatch(/default: ctx0 => \["text"\]/);
    const named = compile('<@comp><:named>x</:named></@comp>', EMBER_COMPAT).code;
    expect(named).toMatch(/named: ctx0 => \["x"\]/);
    expect(named).not.toContain("$_tag(':named'");
  });

  test('the same emission as under EMBER_NATIVE', () => {
    const native = {
      flags: { IS_GLIMMER_COMPAT_MODE: true, WITH_EMBER_INTEGRATION: true, EMBER_NATIVE: true },
    } as const;
    expect(compile('<@comp as |v|>{{v}}</@comp>', EMBER_COMPAT).code).toBe(
      compile('<@comp as |v|>{{v}}</@comp>', native).code
    );
    // Compat also gives a path argument's getter where a write of it goes (a
    // classic component's two-way binding); the native build has no classic
    // components.
    const tpl = '<@comp @a={{this.x}} title="t" />';
    expect(compile(tpl, EMBER_COMPAT).code).toBe(
      compile(tpl, native).code.replace(
        'a: $_argThunk(() => this.x)',
        'a: $_argThunk(() => this.x, () => this, "x")'
      )
    );
  });

  test('standalone gxt is unchanged', () => {
    expect(compile('<@comp />', COMPAT).code).toContain("$_tag('@comp'");
  });
});

/**
 * Ember (compat and native): the block form `{{#@comp}}…{{/@comp}}` invokes
 * the component an argument holds, as `<@comp>…</@comp>` does. A block whose
 * path is an argument with no member was no block the compiler knew (it is not
 * a keyword, has no dot and no dash), and a block with no params was dropped:
 * the template rendered nothing where it invokes the component.
 */
describe('Ember: `{{#@comp}}` is a dynamic component', () => {
  const EMBER_COMPAT = {
    flags: { IS_GLIMMER_COMPAT_MODE: true, WITH_EMBER_INTEGRATION: true },
  } as const;
  const NATIVE = {
    flags: { IS_GLIMMER_COMPAT_MODE: true, WITH_EMBER_INTEGRATION: true, EMBER_NATIVE: true },
  } as const;

  test('the block and its block params are the component\'s default block', () => {
    for (const options of [EMBER_COMPAT, NATIVE]) {
      const { code, errors } = compile('{{#@comp as |v|}}[{{v}}]{{/@comp}}', options);
      expect(errors).toHaveLength(0);
      expect(code).toContain('$_dc(() => $a.comp');
      expect(code).toMatch(/default: \(ctx0, v\) => \["\[", /);
    }
  });

  test('a block without params, and an {{else}} block', () => {
    expect(compile('{{#@comp}}text{{/@comp}}', EMBER_COMPAT).code).toMatch(
      /\$_dc\(\(\) => \$a\.comp[\s\S]*default: ctx0 => \["text"\]/,
    );
    const inverse = compile('{{#@comp}}main{{else}}other{{/@comp}}', EMBER_COMPAT).code;
    expect(inverse).toContain('$_dc(() => $a.comp');
    expect(inverse).toMatch(/inverse: ctx\d+ => \["other"\]/);
  });

  test('an argument whose name has a dash stays the argument', () => {
    const { code } = compile('{{#@my-comp}}text{{/@my-comp}}', EMBER_COMPAT);
    expect(code).toContain('$_dc(() => $a["my-comp"]');
    expect(code).not.toContain('MyComp');
  });

  test('standalone gxt: the block is not a component', () => {
    expect(compile('{{#@comp}}text{{/@comp}}').code).not.toContain('$_dc(');
  });
});

