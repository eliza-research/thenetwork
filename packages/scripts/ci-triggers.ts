export const wholeSuiteTriggers = [
  "**/package.json",
  "**/pnpm-lock.yaml",
  "**/vitest.config.*",
  "**/vite.config.*",
  "**/.github/**",
  "**/eliza.lock.json",
  "**/.nvmrc",
  "**/.npmrc",
  "**/*.{json,jsonl,yaml,yml,sql,vibe,py,html,css,toml,sh,txt}",
  "**/Dockerfile*",
  "**/.dockerignore",
  "**/{apps,packages}/**/*.md",
  "**/apps/backend/**",
  "**/service/main.ts",
  "**/cli.ts",
  "**/apps/observatory/src/report.ts",
  "**/apps/observatory/src/server.ts",
  "**/apps/site/**",
  "**/apps/*.*/**",
  "**/packages/ui/src/**",
  "**/packages/design-system/**",
  "**/packages/mock-services/src/**",
  "**/packages/mock-services/twins/**",
  "**/packages/mock-services/emulators/**",
  "**/packages/platform/src/env.ts",
  "**/prototype/**",
  "**/packages/scripts/*.ts",
  "**/packages/mock-services/scripts/**",
  "**/packages/deploy/**",
  "**/packages/db/dev-pg.ts",
  "**/packages/design-system/build.ts",
  "**/packages/eliza-harness/**",
];

export const browserTestDirs = [
  "packages/test/e2e",
  "packages/test/qa",
  "packages/mock-services/e2e",
  "packages/mock-services/twins",
  "packages/mock-services/test",
  "apps/site/test",
] as const;

export function isBrowserTestPath(file: string): boolean {
  return file === "packages/test/prototypes.test.ts" || browserTestDirs.some((dir) => file.startsWith(`${dir}/`));
}
