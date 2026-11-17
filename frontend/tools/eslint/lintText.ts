import path from 'node:path';

import { ESLint, type Linter } from 'eslint';
import tseslint from 'typescript-eslint';

const frontendDir = path.resolve(import.meta.dirname, '../..');

let instance: ESLint | undefined;

/**
 * Lint `code` as if it lived at `filePath` (relative to frontend/) using the real eslint.config.js.
 * The file does not need to exist, so negative fixtures never end up in the normal `yarn lint` run.
 * Type-aware rules are switched off: a virtual file is not part of the TypeScript project.
 */
export async function lintText(code: string, filePath: string): Promise<Linter.LintMessage[]> {
  instance ??= new ESLint({
    cwd: frontendDir,
    overrideConfig: [{ ...tseslint.configs.disableTypeChecked, files: ['**/*.ts', '**/*.tsx'] }],
  });
  const [result] = await instance.lintText(code, { filePath: path.join(frontendDir, filePath) });
  if (result === undefined) throw new Error(`ESLint returned no result for ${filePath}`);
  return result.messages;
}

/** Rule ids (or `parse-error`) of every message, for compact assertions. */
export function ruleIds(messages: Linter.LintMessage[]): string[] {
  return messages.map((m) => m.ruleId ?? `parse-error: ${m.message}`);
}
