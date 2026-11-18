/** Depth and token budget of a JSON text, checked on the raw characters BEFORE `JSON.parse` (iterative, no recursion). */
export interface JsonBudget {
  readonly depthMax: number;
  readonly tokensMax: number;
}

export function withinJsonBudget(text: string, depthMax: number, tokensMax: number): boolean {
  let depth = 0;
  let tokens = 0;
  let inString = false;
  let inLiteral = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (inString) {
      if (c === 92) i++;
      else if (c === 34) inString = false;
      continue;
    }
    if (c === 34) {
      inString = true;
      inLiteral = false;
      tokens++;
    } else if (c === 91 || c === 123) {
      inLiteral = false;
      tokens++;
      if (++depth > depthMax) return false;
    } else if (c === 93 || c === 125) {
      inLiteral = false;
      depth--;
    } else if (c === 44 || c === 58 || c === 32 || c === 9 || c === 10 || c === 13) {
      inLiteral = false;
    } else if (!inLiteral) {
      inLiteral = true;
      tokens++;
    }
    if (tokens > tokensMax) return false;
  }
  return true;
}
