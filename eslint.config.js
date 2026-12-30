import { readFileSync } from "node:fs"
import js from "@eslint/js"
import react from "@eslint-react/eslint-plugin"
import tailwind from "eslint-plugin-better-tailwindcss"
import reactHooks from "eslint-plugin-react-hooks"
import { defineConfig, globalIgnores } from "eslint/config"
import tseslint from "typescript-eslint"
import { designSystem } from "./.vibestack/vibestack/design/eslint.ts"
import { parseTokens } from "./.vibestack/vibestack/design/tokens.ts"

const stack = 'AGENTS.md, "The stack"'
const banned = ["redux", "react-redux", "zustand", "mobx", "jotai", "recoil", "valtio", "xstate", "vue", "svelte", "jest"]
const scopes = ["reduxjs", "angular", "xstate", "vue", "sveltejs", "jest"]
const bannedPattern = `^(?:@(?:${scopes.join("|")})/|(?:${banned.join("|")})(?:[/-]|$))`
const imports = { patterns: [{ regex: bannedPattern, message: `Not part of the stack: ${stack}.` }] }
// no-restricted-imports applies to static imports only, so a dynamic import() or a require() of a
// banned package would lint clean. The same pattern as a selector closes that hole.
const bannedSelector = bannedPattern.replaceAll("/", "\\/")
const bannedLoads = [
  { selector: `ImportExpression[source.value=/${bannedSelector}/]`, message: `Not part of the stack: ${stack}.` },
  { selector: `CallExpression[callee.name="require"][arguments.0.value=/${bannedSelector}/]`, message: `Not part of the stack: ${stack}.` },
]
const ui = ["packages/ui/**/*.{ts,tsx}", "apps/site/src/**/*.{ts,tsx}", "apps/site/{prerender,vite.config}.{ts,tsx}", "apps/site/test/render.tsx"]
const design = "packages/design-system"
const theme = JSON.parse(readFileSync(`${design}/package.json`, "utf8")).exports["./theme.css"]
const tokens = designSystem({ tailwind, tokens: parseTokens(JSON.parse(readFileSync(`${design}/brands/network/tokens.json`, "utf8"))), entryPoint: `${import.meta.dirname}/${design}/${theme}` })
const consoles = { "apps/observatory": ["apps/observatory/web/**/*.{ts,tsx}"], "packages/mcp": ["packages/mcp/src/pages/**/*.{ts,tsx}", "packages/mcp/src/pages.ts"] }

export default defineConfig(
  globalIgnores(["**/node_modules/", "**/dist/", "**/.build/", "**/generated/", "**/storybook-static/", "**/.cache/", "**/gen/", "**/.alchemy/", "**/.wrangler/"]),
  { linterOptions: { reportUnusedDisableDirectives: "error", reportUnusedInlineConfigs: "error" } },
  {
    files: ui,
    extends: [js.configs.recommended, tseslint.configs.recommendedTypeChecked],
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
    rules: {
      "no-restricted-imports": ["error", imports],
      "no-restricted-syntax": ["error", ...bannedLoads],
      "@typescript-eslint/consistent-type-imports": ["error", { fixStyle: "inline-type-imports" }],
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" }],
      "no-warning-comments": ["error", { terms: ["todo", "fixme", "legacy", "deprecated"], location: "anywhere" }],
    },
  },
  {
    files: ui.map((glob) => glob.replace("{ts,tsx}", "tsx")),
    extends: [react.configs["recommended-type-checked"], reactHooks.configs.flat.recommended],
    rules: Object.fromEntries(Object.keys(reactHooks.rules).filter((rule) => `@eslint-react/${rule}` in react.configs["recommended-type-checked"].rules).map((rule) => [`@eslint-react/${rule}`, "off"])),
  },
  {
    files: ui,
    extends: [tokens],
    settings: { "better-tailwindcss": { cwd: "packages/ui" } },
  },
  ...Object.entries(consoles).map(([cwd, files]) => ({
    files,
    extends: [tseslint.configs.base, tokens],
    settings: { "better-tailwindcss": { cwd } },
  })),
  {
    files: ["packages/ui/src/components/AuthPhoneView.tsx"],
    rules: { "better-tailwindcss/no-unknown-classes": ["error", { ignore: ["^cf-turnstile$"] }] },
  },
  { files: ["**/.storybook/**"], extends: [tseslint.configs.disableTypeChecked] },
  {
    // A later no-restricted-syntax replaces an earlier one for the same files, so the banned-load
    // selectors are repeated here for the site files this block also covers.
    files: ui,
    ignores: ["packages/ui/**"],
    rules: {
      "no-restricted-globals": ["error", ...["alert", "confirm", "prompt"].map((name) => ({ name, message: "Use Dialog or Alert from @thenetwork/ui." }))],
      "no-restricted-syntax": ["error", ...bannedLoads, { selector: "JSXOpeningElement[name.name=/^(input|textarea|select)$/]", message: "Use Input, Textarea, Checkbox, RadioGroup or Select from @thenetwork/ui." }],
    },
  },
  {
    files: Object.values(consoles).flat(),
    rules: {
      "no-restricted-globals": ["error", ...["alert", "confirm", "prompt"].map((name) => ({ name, message: "Use Dialog or Alert from @thenetwork/ui." }))],
      "no-restricted-syntax": ["error", { selector: "JSXOpeningElement[name.name=/^(input|textarea|select)$/]", message: "Use Input, Textarea, Checkbox, RadioGroup or Select from @thenetwork/ui." }],
    },
  },
)
