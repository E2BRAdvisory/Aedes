import { describe, expect, it } from 'vitest';

import { checkByokUrl, matchesPattern, outsideAllowList, PRESETS, presetById } from './presets';

describe('checkByokUrl: the instant feedback of the Custom endpoint tab', () => {
  const strict = { allowHttp: false };
  it('accepts a public https root and nothing is said about private addresses (the server decides)', () => {
    expect(checkByokUrl('https://api.openai.com/v1', strict)).toBeNull();
    expect(checkByokUrl('https://10.0.0.5:8443/v1', strict)).toBeNull();
  });
  it('names the problem', () => {
    expect(checkByokUrl('', strict)).toBe('required');
    expect(checkByokUrl('   ', strict)).toBe('required');
    expect(checkByokUrl('http://<host>:11434/v1', { allowHttp: true })).toBe('placeholder');
    expect(checkByokUrl('not a url', strict)).toBe('invalid');
    expect(checkByokUrl('ftp://x.test', strict)).toBe('scheme');
    expect(checkByokUrl('javascript:alert(1)', strict)).toBe('scheme');
    expect(checkByokUrl('http://ollama.lan:11434/v1', strict)).toBe('scheme');
    expect(checkByokUrl('https://user:pw@x.test/v1', strict)).toBe('userinfo');
    expect(checkByokUrl('https://x.test/v1#frag', strict)).toBe('fragment');
    expect(checkByokUrl('https://x.test/' + 'a'.repeat(2100), strict)).toBe('invalid');
  });
  it('lets http through only when the operator allows it', () => {
    expect(checkByokUrl('http://ollama.lan:11434/v1', { allowHttp: true })).toBeNull();
  });
});

describe('operator patterns', () => {
  it('match the way the config examples read: exact root, one segment, anything below', () => {
    expect(matchesPattern('https://api.openai.com/v1', 'https://api.openai.com/v1')).toBe(true);
    expect(matchesPattern('https://api.openai.com/v1/', 'https://api.openai.com/v1')).toBe(true);
    expect(matchesPattern('https://api.groq.com/openai/v1', 'https://*.groq.com/openai/v1')).toBe(true);
    expect(matchesPattern('https://a.b.groq.com/openai/v1', 'https://*.groq.com/openai/v1')).toBe(true);
    expect(matchesPattern('https://llm.corp.example/team/x/v1', 'https://llm.corp.example/**')).toBe(true);
    expect(matchesPattern('https://evil.test/v1', 'https://api.openai.com/v1')).toBe(false);
    expect(matchesPattern('https://api.openai.com.evil.test/v1', 'https://api.openai.com/v1')).toBe(false);
  });
  it('restrict only when there are patterns', () => {
    expect(outsideAllowList('https://x.test/v1', [])).toBe(false);
    expect(outsideAllowList('https://x.test/v1', ['https://api.openai.com/v1'])).toBe(true);
    expect(outsideAllowList('https://api.openai.com/v1', ['https://api.openai.com/v1'])).toBe(false);
  });
});

describe('presets', () => {
  it('are the ten of the spec, each with a distinct id, and Custom URL is empty', () => {
    expect(PRESETS).toHaveLength(10);
    expect(new Set(PRESETS.map((p) => p.id)).size).toBe(10);
    expect(presetById('custom')?.baseUrl).toBe('');
    expect(presetById('openrouter')?.baseUrl).toBe('https://openrouter.ai/api/v1');
    expect(presetById(null)).toBeUndefined();
  });
});
