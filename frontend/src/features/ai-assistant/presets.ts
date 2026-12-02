/**
 * Presets of the "Custom endpoint" tab ([03] 6.3). Every one is reached FROM THE AEDES SERVER, not from the browser: the base URL is a
 * starting point the user edits. Names and URLs are products' public documentation values, written here from scratch.
 */
export type PresetId = 'ollama' | 'vllm' | 'lmstudio' | 'litellm' | 'openrouter' | 'openai' | 'groq' | 'together' | 'mistral' | 'custom';

export interface Preset {
  id: PresetId;
  /** Product name (not translated). */
  label: string;
  baseUrl: string;
  /** What the key looks like, shown as the placeholder ('' = none needed). */
  keyHint: string;
}

export const PRESETS: readonly Preset[] = [
  { id: 'ollama', label: 'Ollama', baseUrl: 'http://<host>:11434/v1', keyHint: '' },
  { id: 'vllm', label: 'vLLM', baseUrl: 'http://<host>:8000/v1', keyHint: '' },
  { id: 'lmstudio', label: 'LM Studio', baseUrl: 'http://<host>:1234/v1', keyHint: '' },
  { id: 'litellm', label: 'LiteLLM', baseUrl: 'https://<host>:4000/v1', keyHint: 'sk-…' },
  { id: 'openrouter', label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', keyHint: 'sk-or-…' },
  { id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', keyHint: 'sk-…' },
  { id: 'groq', label: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', keyHint: 'gsk_…' },
  { id: 'together', label: 'Together', baseUrl: 'https://api.together.xyz/v1', keyHint: '' },
  { id: 'mistral', label: 'Mistral', baseUrl: 'https://api.mistral.ai/v1', keyHint: '' },
  { id: 'custom', label: 'Custom URL', baseUrl: '', keyHint: '' },
];

export const presetById = (id: PresetId | null): Preset | undefined => PRESETS.find((p) => p.id === id);

/** Why a base URL cannot be used ('' is "required"). `null` = acceptable here (the server decides the rest: ports, private addresses). */
export type ByokUrlProblem = 'required' | 'invalid' | 'scheme' | 'userinfo' | 'fragment' | 'placeholder';

export interface ByokUrlPolicy {
  allowHttp: boolean;
  allowedBaseUrlPatterns: readonly string[];
}

/** Client-side mirror of the server's URL policy, for instant feedback only (the server stays authoritative). */
export function checkByokUrl(raw: string, policy: Pick<ByokUrlPolicy, 'allowHttp'>): ByokUrlProblem | null {
  const v = raw.trim();
  if (v === '') return 'required';
  if (/[<>]/.test(v)) return 'placeholder'; // the preset's "<host>" was not replaced
  if (v.length > 2048) return 'invalid';
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return 'invalid';
  }
  if (u.protocol !== 'https:' && !(policy.allowHttp && u.protocol === 'http:')) return 'scheme';
  if (u.username !== '' || u.password !== '') return 'userinfo';
  if (u.hash !== '' || v.includes('#')) return 'fragment';
  if (u.hostname === '') return 'invalid';
  return null;
}

/** An operator pattern (`*` = within a path segment, `**` = anything) against a URL. Used only to warn: the server decides. */
export function matchesPattern(url: string, pattern: string): boolean {
  const norm = (s: string): string => s.replace(/\/+$/, '');
  const source = norm(pattern)
    .split('**')
    .map((part) => part.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*'))
    .join('.*');
  return new RegExp(`^${source}$`).test(norm(url));
}

/** True when the operator restricts the endpoints and none of the patterns accepts `url`. */
export function outsideAllowList(url: string, patterns: readonly string[]): boolean {
  return patterns.length > 0 && !patterns.some((p) => matchesPattern(url.trim(), p));
}
