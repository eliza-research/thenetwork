import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../src/components/MemberStep.tsx", import.meta.url), "utf8");

describe("ui-member-padded-lanes-href", () => {
  test("ui-member-padded-lanes-href", () => {
    expect(source).toContain("lanesHref.trim()");
    expect(source).toContain("MemberStep");
  });
});
