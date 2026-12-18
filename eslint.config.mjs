import js from '@eslint/js';
import ts from 'typescript-eslint';
import vue from 'eslint-plugin-vue';
import prettier from 'eslint-plugin-prettier/recommended';
import { fileURLToPath } from 'url';
import { dirname } from 'path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const repoRules = {
  rules: {
    'no-bad-tag-filter-regex': {
      meta: { type: 'problem', schema: [] },
      create(context) {
        return {
          Literal(node) {
            if (node.regex?.pattern.includes('-->')) {
              context.report({
                node,
                message:
                  'Regex contains a literal "-->"; rewrite it as (?:-{1,2}>|→) to avoid CodeQL js/bad-tag-filter.',
              });
            }
          },
        };
      },
    },
  },
};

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
    plugins: { repo: repoRules },
    rules: {
      'prettier/prettier': 'error',
      'repo/no-bad-tag-filter-regex': 'error',
      'no-restricted-syntax': [
        'error',
        {
          selector: "CallExpression[callee.property.name='forEach']",
          message: 'Use for..of instead of .forEach.',
        },
        {
          selector:
            "TemplateLiteral[expressions.length=1][quasis.0.value.raw=''][quasis.1.value.raw='']",
          message: 'Do not wrap a single variable in a template literal.',
        },
      ],
      // eslint-config-prettier disables `curly`, so this rule must come after
      // the `prettier` block. Code blocks are always wrapped in braces, even
      // single-line ones.
      curly: ['error', 'all'],
    },
  },

  {
    files: [
      'src/core/**/*.{ts,tsx,mts,cts,vue}',
      'src/infrastructure/**/*.{ts,tsx,mts,cts,vue}',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@src/features', '@src/features/**', '**/features', '**/features/**'],
              message: 'core/ and infrastructure/ must not import features/.',
            },
          ],
        },
      ],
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
