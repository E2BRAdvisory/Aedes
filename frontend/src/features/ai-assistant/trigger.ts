/**
 * The chat trigger of the assistant: `@ai question` or `/ai question`, case-insensitive ([03] 5.1). Entry-bundle code (the composer uses it):
 * nothing but a pattern here, the REST client and the runner load only when a question is really asked.
 */
const TRIGGER = /^\s*(?:@ai|\/ai)(?=\s|$)([\s\S]*)$/i;

/** The question after the trigger ('' for a bare `@ai`), or null when the text is not addressed to the assistant ("@aizen" is a person). */
export function parseAITrigger(text: string): string | null {
  const m = TRIGGER.exec(text);
  return m === null ? null : (m[1] ?? '').trim();
}
