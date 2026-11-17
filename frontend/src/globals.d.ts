// Side-effect stylesheet imports (`import './Button.css'`): esbuild bundles them into assets/app-<hash>.css,
// Vitest ignores them. `noUncheckedSideEffectImports` needs a declaration for the specifier pattern.
declare module '*.css';
