// ESLint flat config (Task 31, item 17): JavaScript only (.js .mjs .cjs), error-catching rules only, no style rules.
// TypeScript is not linted here: the compiler is strict already (`npm run build` / `npm run typecheck`).
// `eslint:recommended` is the base; the rules that mostly flag deliberate patterns of this code base are switched off
// (best-effort cleanup in `catch {}`, control characters in input filters, unusual whitespace in locale tests).
// Run: `npm run lint` (needs `npm ci --include=dev`).
import js from '@eslint/js'
import globals from 'globals'

export default [
  { ignores: ['**/node_modules/**', '**/dist/**', '.cache/**', '.runtime/**', 'coverage/**', 'vendor/**', 'vendor-patches/**', 'packages/voice/models/**'] },
  {
    files: ['**/*.{js,mjs,cjs}'],
    languageOptions: { ecmaVersion: 'latest', sourceType: 'module', globals: { ...globals.node } },
    rules: {
      ...js.configs.recommended.rules,
      'no-empty': ['error', { allowEmptyCatch: true }],
      'no-unused-vars': ['error', { args: 'none', caughtErrors: 'none', ignoreRestSiblings: true }],
      'no-control-regex': 'off',
      'no-irregular-whitespace': 'off',
      'no-useless-escape': 'off',
      'no-regex-spaces': 'off',
      'no-useless-assignment': 'off',
      'preserve-caught-error': 'off',
    },
  },
  { files: ['**/*.cjs'], languageOptions: { sourceType: 'commonjs' } },
  // The browser panel is a classic script served as is.
  { files: ['packages/voice/src/channels/web-panel/**/*.js'], languageOptions: { sourceType: 'script', globals: { ...globals.browser } } },
  // Harness plugin sources carry build-time placeholders that tools/plugin-build.mjs and tools/plugin-harness replace when the plugin is built.
  { files: ['plugin/**/*.js'], languageOptions: { globals: { __MCMATE_SERVICE__: 'readonly', __MCMATE_KEY_FILE__: 'readonly', __MCMATE_COMMANDS__: 'readonly', __MCMATE_LAUNCH__: 'readonly' } } },
]
