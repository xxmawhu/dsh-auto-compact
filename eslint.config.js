import js from '@eslint/js'

export default [
  {
    ignores: ['node_modules/**', '.var/**', 'log/**', 'tests/.tmp*/**'],
  },
  js.configs.recommended,
  {
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'module',
      globals: {
        AbortController: 'readonly',
        AbortSignal: 'readonly',
        Error: 'readonly',
        Number: 'readonly',
        Object: 'readonly',
        String: 'readonly',
        Symbol: 'readonly',
        WeakMap: 'readonly',
        Set: 'readonly',
        Buffer: 'readonly',
        URL: 'readonly',
        clearTimeout: 'readonly',
        console: 'readonly',
        process: 'readonly',
        setImmediate: 'readonly',
        setTimeout: 'readonly',
      },
    },
  },
]
