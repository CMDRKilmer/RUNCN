import js from '@eslint/js';
import ts from 'typescript-eslint';
import vue from 'eslint-plugin-vue';
import prettier from 'eslint-plugin-prettier/recommended';
import { fileURLToPath } from 'url';
import { dirname } from 'path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

export default ts.config(
  // js
  js.configs.recommended,

  // ts
  ...ts.configs.recommended,
  {
    files: ['**/*.{ts,tsx,mts,cts,vue}'],
    rules: {
      // This check is already provided by TypeScript.
      'no-undef': 'off',
      '@typescript-eslint/strict-boolean-expressions': [
        'error',
        {
          allowAny: true,
          allowNullableBoolean: true,
          allowNullableEnum: false,
          allowNullableNumber: false,
          allowNullableObject: true,
          allowNullableString: true,
          allowNumber: false,
          allowString: true,
        },
      ],
    },
  },

  // vue
  ...vue.configs['flat/recommended'],
  {
    rules: {
      'vue/multi-word-component-names': 'off',
      'vue/require-default-prop': 'off',
      'vue/no-mutating-props': ['error', { shallowOnly: true }],
    },
  },
  {
    files: ['**/*.vue'],
    languageOptions: {
      parserOptions: {
        parser: ts.parser,
        extraFileExtensions: ['.vue'],
      },
    },
  },

  // prettier
  prettier,
  {
    rules: {
      'prettier/prettier': 'warn',
      // eslint-config-prettier disables `curly`, so this rule must come after
      // the `prettier` block. Code blocks are always wrapped in braces, even
      // single-line ones. See docs/contributing.md "Braces and Control Flow".
      curly: ['error', 'all'],
    },
  },

  // other
  {
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.json'],
        tsconfigRootDir: __dirname,
        extraFileExtensions: ['.vue'],
        ecmaVersion: 'latest',
      },
    },
  },

  {
    ignores: [
      // ESLint 不读 .gitignore，非源码目录必须在这里逐个列出，否则本地 lint 会去
      // 扫构建产物和临时脚本：dist-firefox 有数百个 bundle（跑几分钟才结束），
      // .tmp 的临时脚本、.tools 的本地构建辅助脚本不在 tsconfig 的 include 里（直接解析报错）。
      // CI 是全新 checkout，这些目录都不存在，所以只有本地会中招。
      '**/dist/**/*',
      '**/dist-firefox/**/*',
      '.tmp/**/*',
      '.tools/**/*',
      '.worktrees/**/*',
      'eslint.config.mjs',
      'src/types/unimport.d.ts',
      'scripts/**',
      'mcp/**',
      '.venv/**',
    ],
  },
);
