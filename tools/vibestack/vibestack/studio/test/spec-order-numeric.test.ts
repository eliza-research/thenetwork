import { expect, test } from "vitest";
import { specOrder } from "../src/markdown.ts";

test("numbered specs list in number order, and a directory index still leads its specs", () => {
  const files = ["spec/10.md", "spec/foo/a.md", "spec/2.md", "spec/foo/index.md", "spec/index.md"];
  expect([...files].sort(specOrder)).toEqual([
    "spec/index.md",
    "spec/2.md",
    "spec/10.md",
    "spec/foo/index.md",
    "spec/foo/a.md",
  ]);
  expect(specOrder("docs/10.md", "docs/2.md", "docs")).toBeGreaterThan(0);
});
