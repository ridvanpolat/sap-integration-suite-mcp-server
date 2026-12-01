// ESLint flat configuration: type-aware typescript-eslint rules plus project
// guardrails (no console in src, no raw interpolation into OData/URL templates,
// file-size and complexity limits). Formatting is Prettier's job.
import js from "@eslint/js";
import tseslint from "typescript-eslint";
import prettier from "eslint-config-prettier";

const RAW_INTERPOLATION = [
  {
    // `('${id}')`, `Name='${x}'`: a quote right before an interpolation means the value is pasted into
    // an OData literal or key. Use odataKey(), odataKeyFromInput(), odataEq() or odataString().
    selector: "TemplateLiteral > TemplateElement[tail=false][value.raw=/'$/]",
    message: "Raw interpolation into an OData literal: use the builders in src/core/odata.ts.",
  },
  {
    selector: "CallExpression[callee.name='encodeURIComponent']",
    message: "Use pathSegment() or odataKey() from src/core/odata.ts; they also reject '.' and '..'.",
  },
];

export default tseslint.config(
  { ignores: ["dist/**", "coverage/**", "node_modules/**", "src/generated/**", "specs/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      // tsconfig.test.json covers src, tests, scripts and vitest.config.ts.
      parserOptions: { project: ["./tsconfig.test.json"], tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
      "@typescript-eslint/consistent-type-imports": ["error", { fixStyle: "inline-type-imports" }],
      eqeqeq: ["error", "always"],
    },
  },
  {
    files: ["src/**/*.ts"],
    rules: {
      "no-console": "error",
      complexity: ["error", 30],
      "max-lines": ["error", { max: 500, skipBlankLines: true, skipComments: true }],
      "no-restricted-syntax": ["error", ...RAW_INTERPOLATION],
    },
  },
  {
    files: ["src/core/**/*.ts", "src/config/**/*.ts", "src/transports/**/*.ts", "src/*.ts"],
    rules: { "max-lines": ["error", { max: 400, skipBlankLines: true, skipComments: true }] },
  },
  {
    // Tool handlers dispatch on an `action` enum with one short branch per action: cyclomatic
    // complexity grows with the number of actions, not with nesting. Core code stays at 30.
    files: ["src/domains/**/*.ts"],
    rules: { complexity: ["error", 50] },
  },
  {
    // The builders themselves, and prompt prose that quotes argument values for the model.
    files: ["src/core/odata.ts", "src/domains/*/prompts.ts"],
    rules: { "no-restricted-syntax": "off" },
  },
  {
    files: ["tests/**/*.ts", "scripts/**/*.ts", "*.config.ts", "eslint.config.js"],
    rules: {
      "@typescript-eslint/no-unsafe-assignment": "off",
      "@typescript-eslint/no-unsafe-member-access": "off",
      "@typescript-eslint/no-unsafe-call": "off",
      "@typescript-eslint/no-unsafe-argument": "off",
      "@typescript-eslint/no-unsafe-return": "off",
      "@typescript-eslint/no-unsafe-function-type": "off",
      "@typescript-eslint/no-non-null-assertion": "off",
      "@typescript-eslint/unbound-method": "off",
    },
  },
  { files: ["**/*.js"], ...tseslint.configs.disableTypeChecked },
  prettier,
);
