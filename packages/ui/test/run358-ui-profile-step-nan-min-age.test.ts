import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("ui-profile-step-nan-min-age", () => {
  test("ui-profile-step-nan-min-age", () => {
    const source = readFileSync(new URL("../src/components/ProfileStep.tsx", import.meta.url), "utf8");
    expect(source).toContain("Math.ceil(minJoinAge)");
    expect(source).toContain("Join at ${shownMinJoinAge}+");
  });
});
