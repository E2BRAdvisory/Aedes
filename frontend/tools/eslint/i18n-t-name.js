// @ts-check
/**
 * Custom ESLint rule `aedes/i18n-t-name`.
 *
 * `scripts/i18n-extract.mjs` finds translation keys by looking for calls named `t(...)` (`t('...')`, `i18n.t('...')`).
 * A call through another name (`const { t: tr } = useI18n(); tr('Mute')`, `const tr = i18n.t`) or through an index
 * (`i18n['t']('Mute')`) would be invisible to it: no key, no warning, a hole in `public/lang/en/*.json`.
 * The rule forbids exactly those forms:
 *   - renaming `t` in a destructuring pattern (`{ t: tr }`; `{ t }` and `{ t = fallback }` are fine);
 *   - reading it by index (`x['t']`);
 *   - aliasing a `.t` member (`const tr = x.t`).
 * Scope (eslint.config.js): src/**, tests excluded.
 */

const NAME = 't';

/** @type {import('eslint').Rule.RuleModule} */
const rule = {
  meta: {
    type: 'problem',
    docs: { description: 'Keep the i18n translate function named `t` and reached by name, so that i18n-extract.mjs sees every call.' },
    schema: [],
    messages: {
      renamed: 'Do not rename `t`: scripts/i18n-extract.mjs only extracts calls written as t(...). Destructure it as `{ t }`.',
      indexed: 'Do not reach `t` by index: scripts/i18n-extract.mjs only extracts calls written as t(...) or x.t(...).',
      aliased: 'Do not alias `.t` to another name: scripts/i18n-extract.mjs only extracts calls written as t(...). Use `const { t } = ...`.',
    },
  },
  create(context) {
    return /** @type {any} */ ({
      /** @param {any} node  `{ t: tr }` inside an ObjectPattern */
      Property(node) {
        if (node.parent.type !== 'ObjectPattern' || node.computed) return;
        const key = node.key;
        const isT = (key.type === 'Identifier' && key.name === NAME) || (key.type === 'Literal' && key.value === NAME);
        if (!isT) return;
        const value = node.value;
        const target = value.type === 'AssignmentPattern' ? value.left : value;
        if (target.type === 'Identifier' && target.name === NAME) return;
        context.report({ node, messageId: 'renamed' });
      },
      /** @param {any} node  `x['t']` */
      MemberExpression(node) {
        if (node.computed && node.property.type === 'Literal' && node.property.value === NAME) context.report({ node, messageId: 'indexed' });
      },
      /** @param {any} node  `const tr = x.t` */
      VariableDeclarator(node) {
        const init = node.init;
        if (init === null || init === undefined || init.type !== 'MemberExpression' || init.computed) return;
        if (init.property.type !== 'Identifier' || init.property.name !== NAME) return;
        if (node.id.type === 'Identifier' && node.id.name === NAME) return;
        context.report({ node, messageId: 'aliased' });
      },
    });
  },
};

export default rule;
