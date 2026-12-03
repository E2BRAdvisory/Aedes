// Permissive licenses only, production npm dependencies (RK-10). No third-party tool.
//
//   node scripts/release/check-licenses-npm.mjs [frontend-dir]     default: the frontend/ of this repository, after `yarn install`
//
// Walks the production dependency closure of frontend/package.json through node_modules (same lookup as Node) and checks each
// `license` field against the allow-list. Exit status 0 when every package is permissive, 1 otherwise.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// MIT-0 (MIT No Attribution, OSI approved) is more permissive than MIT: needed by @csstools/color-helpers, a production dependency.
const allowed = new Set(['MIT', 'MIT-0', 'ISC', 'BSD-2-Clause', 'BSD-3-Clause', 'Apache-2.0', '0BSD', 'BlueOak-1.0.0', 'CC0-1.0', 'Unlicense']);
const readPkg = (dir) => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));

// Same lookup as Node: walk up the tree looking for node_modules/<name>.
function locate(name, from) {
  for (let dir = resolve(from); ; dir = dirname(dir)) {
    const candidate = join(dir, 'node_modules', name);
    if (existsSync(join(candidate, 'package.json'))) return candidate;
    if (dir === dirname(dir)) return null;
  }
}

function licenseOf(pkg) {
  if (typeof pkg.license === 'string') return pkg.license;
  if (pkg.license && typeof pkg.license.type === 'string') return pkg.license.type;
  if (Array.isArray(pkg.licenses)) return pkg.licenses.map((l) => (typeof l === 'string' ? l : l.type)).join(' OR ');
  return 'UNKNOWN';
}

// SPDX expression: `A AND B` needs every operand allowed, otherwise any operand is enough (`A OR B`, single id).
function acceptable(expr) {
  const ids = expr.replace(/[()]/g, ' ').split(/\s+(?:AND|OR)\s+/i).map((s) => s.trim()).filter(Boolean);
  return /\sAND\s/i.test(expr) ? ids.every((id) => allowed.has(id)) : ids.some((id) => allowed.has(id));
}

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(process.argv[2] ?? join(here, '..', '..', 'frontend'));
if (!existsSync(join(root, 'node_modules'))) {
  console.error(`check-licenses-npm: ${join(root, 'node_modules')} does not exist: run \`yarn --cwd frontend install --immutable\` first`);
  process.exit(1);
}
const seen = new Map();
const problems = [];
const queue = [{ dir: root }];
while (queue.length > 0) {
  const { dir } = queue.pop();
  const pkg = readPkg(dir);
  const deps = { ...pkg.dependencies, ...pkg.optionalDependencies };
  for (const name of Object.keys(deps)) {
    const found = locate(name, dir);
    if (found === null) {
      // optional dependencies are platform specific (esbuild binaries): absent on this platform is fine
      if (!(name in (pkg.optionalDependencies ?? {}))) problems.push(`${name}: required by ${pkg.name} but not installed`);
      continue;
    }
    if (seen.has(found)) continue;
    const dep = readPkg(found);
    const license = licenseOf(dep);
    seen.set(found, `${dep.name}@${dep.version}`);
    console.log(`${license.padEnd(14)} ${dep.name}@${dep.version}`);
    if (!acceptable(license)) problems.push(`${dep.name}@${dep.version}: license "${license}" is not in the permissive allow-list`);
    queue.push({ dir: found });
  }
}
if (problems.length > 0) {
  for (const p of problems) console.error(`check-licenses-npm: ${p}`);
  process.exit(1);
}
console.log(`${seen.size} production packages, all permissive`);
