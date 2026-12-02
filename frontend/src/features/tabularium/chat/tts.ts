/**
 * Text-to-speech of a message through the browser's `speechSynthesis` (nothing leaves the device). One utterance at a time: a new
 * one replaces the one being read. Text is read as plain text, so the Markdown marks are removed first.
 */
export function ttsAvailable(): boolean {
  return typeof window !== 'undefined' && 'speechSynthesis' in window && typeof SpeechSynthesisUtterance !== 'undefined';
}

/** The text without the Markdown marks a voice would pronounce (code fences, emphasis, links keep their label). */
export function speakableText(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_~`>#|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Reads `text` aloud in `lang`; returns false when speech is unavailable or there is nothing to read. */
export function speak(text: string, lang: string): boolean {
  if (!ttsAvailable()) return false;
  const clean = speakableText(text);
  if (clean === '') return false;
  const synth = window.speechSynthesis;
  synth.cancel();
  const utterance = new SpeechSynthesisUtterance(clean);
  utterance.lang = lang;
  synth.speak(utterance);
  return true;
}

export function stopSpeaking(): void {
  if (ttsAvailable()) window.speechSynthesis.cancel();
}
