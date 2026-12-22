import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: unknown) => ({ type: "safety_flag", at: 0, payload }) as never;
describe("safety flag kind in event lines", () => {
  test("blank or missing kind is stated as unspecified, not blank", () => {
    expect(describeEvent(row({})).text).toBe("Safety flag: unspecified");
    expect(describeEvent(row({ kind: "" })).text).toBe("Safety flag: unspecified");
    expect(describeEvent(row({ kind: "  " })).text).toBe("Safety flag: unspecified");
    expect(describeEvent(row({ kind: "_" })).text).toBe("Safety flag: unspecified");
  });
  test("real kind is unchanged", () => {
    expect(describeEvent(row({ kind: "stalking_risk" })).text).toBe("Safety flag: stalking risk");
  });
});
