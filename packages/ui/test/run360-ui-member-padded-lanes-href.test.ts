import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("ui-member-padded-lanes-href", () => {
  test("ui-member-padded-lanes-href", () => {
    { const source = readFileSync(new URL("../src/components/MemberStep.tsx", import.meta.url), "utf8"); expect(source).toContain("lanesHref.trim()"); }
    { expect(source).toContain("MemberStep"); }
  });
});
