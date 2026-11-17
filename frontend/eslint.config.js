import css from '@eslint/css';
import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import react from 'eslint-plugin-react';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';
import tseslint from 'typescript-eslint';

import { layerConfigs } from './tools/eslint/layers.js';
import i18nTName from './tools/eslint/i18n-t-name.js';
import noRawDesignValues from './tools/eslint/no-raw-design-values.js';

const aedes = { rules: { 'no-raw-design-values': noRawDesignValues, 'i18n-t-name': i18nTName } };

export default defineConfig(
  {
    name: 'aedes/ignores',
    ignores: ['dist/**', 'node_modules/**', '.yarn/**', 'coverage/**', 'playwright-report/**', 'test-results/**'],
  },

  // ---- JavaScript (build script, tools, this file): no type information ----
  {
    name: 'aedes/js',
    files: ['**/*.{js,mjs}'],
    extends: [js.configs.recommended, tseslint.configs.disableTypeChecked],
    languageOptions: { globals: globals.node },
  },

  // ---- TypeScript: strict + type-aware (floating promises matter for WebRTC code) ----
  {
    name: 'aedes/ts',
    files: ['**/*.{ts,tsx}'],
    extends: [js.configs.recommended, ...tseslint.configs.strictTypeChecked],
    languageOptions: {
      globals: { ...globals.browser },
      // two projects: src (DOM, no Node types) and tools/tests/config (Node types)
      parserOptions: { project: ['./tsconfig.json', './tsconfig.node.json'], tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      eqeqeq: ['error', 'always'],
      '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'separate-type-imports' }],
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true }],
      '@typescript-eslint/ban-ts-comment': ['error', { 'ts-ignore': true, 'ts-expect-error': 'allow-with-description', minimumDescriptionLength: 10 }],
    },
  },
  {
    name: 'aedes/node-ts',
    files: ['*.config.ts', 'tests/**/*.ts', 'tools/**/*.ts'],
    languageOptions: { globals: { ...globals.node } },
  },

  // ---- React ----
  {
    name: 'aedes/react',
    files: ['src/**/*.{ts,tsx}'],
    ...react.configs.flat['recommended'],
    settings: { react: { version: 'detect' } },
  },
  {
    name: 'aedes/react-jsx-runtime',
    files: ['src/**/*.{ts,tsx}'],
    ...react.configs.flat['jsx-runtime'],
  },
  {
    name: 'aedes/react-rules',
    files: ['src/**/*.{ts,tsx}'],
    rules: {
      'react/no-danger': 'error',
      'react/prop-types': 'off', // TypeScript types the props
    },
  },

  {
    name: 'aedes/react-hooks',
    files: ['src/**/*.{ts,tsx}'],
    plugins: { 'react-hooks': reactHooks },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'error',
    },
  },

  // ---- Layer boundaries (01 section 2.6) ----
  ...layerConfigs,

  // ---- i18n: the translate function stays `t` (scripts/i18n-extract.mjs finds keys by that name) ----
  {
    name: 'aedes/i18n-t-name',
    files: ['src/**/*.{ts,tsx}'],
    ignores: ['**/*.test.*'],
    plugins: { aedes },
    rules: { 'aedes/i18n-t-name': 'error' },
  },

  // ---- Brand: colours and radii only through tokens.css variables ----
  {
    name: 'aedes/brand-tsx',
    files: ['src/{features,ui,app}/**/*.tsx'],
    ignores: ['**/*.test.*'],
    plugins: { aedes },
    rules: { 'aedes/no-raw-design-values': 'error' },
  },
  {
    name: 'aedes/brand-css',
    files: ['src/**/*.css', 'public/**/*.css'],
    ignores: ['public/tokens.css'],
    plugins: { css, aedes },
    language: 'css/css',
    rules: { 'aedes/no-raw-design-values': 'error' },
  },
);
