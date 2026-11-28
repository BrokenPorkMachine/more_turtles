import js from '@eslint/js';
import globals from 'globals';

export default [
  { ignores: ['node_modules/', 'coverage/'] },
  js.configs.recommended,
  {
    files: ['**/*.js', '**/*.mjs'],
    languageOptions: { ecmaVersion: 2023, sourceType: 'module' },
  },
  {
    files: ['daemon/**/*.js', 'scripts/**/*.mjs', 'install/**/*.js', 'extension/native-host/**/*.js'],
    languageOptions: { globals: globals.node },
  },
  {
    files: ['extension/*.js', 'extension/shared/*.js'],
    languageOptions: { globals: { ...globals.browser, chrome: 'readonly' } },
  },
  {
    files: ['**/test/**/*.js'],
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
  },
];
