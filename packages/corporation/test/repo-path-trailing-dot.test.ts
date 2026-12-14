import { expect, test } from "vitest";
import { normalizeRepoPath } from "../src/self-evolution.ts";

test("a dot segment padded with trailing dots or spaces still counts as traversal", () => {
  expect(normalizeRepoPath("a/.. /.. /secret.ts")).toEqual({ normalized: "secret.ts", traversalEscape: true });
  expect(normalizeRepoPath("a/.../b.ts")).toEqual({ normalized: "a/b.ts", traversalEscape: false });
  expect(normalizeRepoPath("packages/core/src/rng.ts")).toEqual({ normalized: "packages/core/src/rng.ts", traversalEscape: false });
});
