import { describe, expect, it } from 'vitest';

import { lintText, ruleIds } from './lintText';

const RULE = 'aedes/i18n-t-name';
const file = 'src/features/limen/Limen.tsx';
const lint = async (code: string, path = file) => ruleIds(await lintText(code, path));

describe('aedes/i18n-t-name', () => {
  it.each([
    ['destructuring `t` from the hook', `const { t } = useI18n();\nexport const a = t('Mute');`],
    ['destructuring `t` with a default', `const { t = fallback } = useI18n();\nexport const a = t('Mute');`],
    ['calling i18n.t', `export const a = i18n.t('Mute');`],
    ['destructuring other members', `const { language, dir } = useI18n();\nexport const a = [language, dir];`],
    ['an object literal with a t property', `export const a = { t: (key: string) => key };`],
    ['an unrelated index access', `export const a = obj['title'];`],
    ['an unrelated alias', `export const a = obj.title;`],
    ['aliasing `.t` to `t`', `const t = i18n.t;\nexport const a = t;`],
  ])('accepts %s', async (_label, code) => {
    expect(await lint(code)).not.toContain(RULE);
  });

  it.each([
    ['renamed in a hook destructuring', `const { t: tr } = useI18n();\nexport const a = tr('Mute');`],
    ['renamed with a default', `const { t: tr = fallback } = useI18n();\nexport const a = tr('Mute');`],
    ['renamed in a parameter', `export const f = ({ t: translate }: { t: (k: string) => string }) => translate('Mute');`],
    ['renamed with a string key', `const { 't': tr } = useI18n();\nexport const a = tr('Mute');`],
    ['reached by index', `export const a = i18n['t']('Mute');`],
    ['aliased member', `const tr = i18n.t;\nexport const a = tr('Mute');`],
  ])('rejects %s', async (_label, code) => {
    expect(await lint(code)).toContain(RULE);
  });

  it('applies to every folder of src (core included) but not to tests or tooling', async () => {
    const code = `const { t: tr } = useI18n();\nexport const a = tr('Mute');`;
    expect(await lint(code, 'src/ui/Button.tsx')).toContain(RULE);
    expect(await lint(code, 'src/app/App.tsx')).toContain(RULE);
    expect(await lint(code, 'src/features/limen/Limen.test.tsx')).not.toContain(RULE);
    expect(await lint(code, 'tools/whatever.ts')).not.toContain(RULE);
  });
});
