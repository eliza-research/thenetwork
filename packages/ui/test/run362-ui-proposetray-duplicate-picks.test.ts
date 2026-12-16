import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
const source = readFileSync(new URL("../src/components/console/ProposeTray.tsx", import.meta.url), "utf8");

describe("ui-proposetray-duplicate-picks", () => {
  test("ui-proposetray-duplicate-picks", () => {
    { expect(source).toContain("new Map(picks.map"); }
    { expect(source).toContain("ProposeTray"); }
  });
});
