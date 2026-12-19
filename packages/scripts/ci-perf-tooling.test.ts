import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { isScalar, parseDocument, visit } from "yaml";
import tsconfig from "../../tsconfig.json" with { type: "json" };
import turbo from "../../turbo.json" with { type: "json" };

test("external GitHub Actions are pinned to a commit SHA", () => {
  const root = join(import.meta.dirname, "../../.github");
  const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter(file => /\.ya?ml$/.test(file));
  expect(files.length).toBeGreaterThan(0);
  for (const file of files) {
    const document = parseDocument(readFileSync(join(root, file), "utf8"));
    expect(document.errors, file).toEqual([]);
    visit(document, {
      Pair(_, { key, value }) {
        if (!isScalar(key) || key.value !== "uses") return;
        const ref = isScalar(value) ? value.value : undefined;
        expect(ref, file).toMatch(/^(?:\.\/|.+@[0-9a-f]{40}$)/);
      },
    });
  }
});

test("Turbo tracks typecheck inputs and outputs for the root and Alchemy", () => {
  const root = turbo.tasks["//#typecheck:root"];
  expect(root.outputs).toContain(".cache/typecheck/root.tsbuildinfo");
  expect(root.inputs).toEqual(expect.arrayContaining(tsconfig.include));

  const alchemy = turbo.tasks["//#typecheck:alchemy"];
  expect(alchemy.outputs).toContain(".cache/typecheck/alchemy.tsbuildinfo");
  expect(alchemy.inputs).toEqual(expect.arrayContaining([
    "apps/site/deploy/router.ts",
    "apps/site/deploy/smoke.ts",
    "packages/platform/src/apps.ts",
    "packages/core/src/**",
    "packages/notify/src/reference.ts",
  ]));
});
