import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("sim-visible-free-duplicate", () => {
  test("sim-visible-free-duplicate", () => {
    const source = readFileSync(new URL("../src/apps/friends/visible.ts", import.meta.url), "utf8");
    expect(source).toContain("!v.free.includes(sl)");
    expect(source).toContain("visibleProfiles");
    expect(source).toContain("v.free.push(sl)");
  });
});
