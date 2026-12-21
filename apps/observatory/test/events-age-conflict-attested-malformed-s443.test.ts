import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: Record<string, unknown>) => ({ type: "age_conflict", at: 0, payload }) as never;
describe("age-conflict attested age in event lines", () => {
  test("a malformed attested age is not stated as a stated-age conflict", () => {
    for (const attestedAge of [null, "12", {}, Number.NaN]) {
      expect(describeEvent(row({ attestedAge })).text).toContain("without a readable stated age");
    }
  });
  test("recorded explicit and non-explicit ages still render", () => {
    expect(describeEvent(row({ attestedAge: 12 })).text).toContain("Stated age conflicts");
    expect(describeEvent(row({})).text).toContain("not as an explicit age");
  });
});
