import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: Record<string, unknown>) => ({ type: "safety_flag", at: 0, actor_id: "m1", payload }) as never;
describe("safety flag kind in event lines", () => {
  test("a malformed kind reads as unspecified", () => {
    expect(describeEvent(row({ kind: {} })).text).toBe("Safety flag: unspecified");
    expect(describeEvent(row({ kind: ["x"] })).text).toBe("Safety flag: unspecified");
    expect(describeEvent(row({ kind: 7 })).text).toBe("Safety flag: unspecified");
    expect(describeEvent(row({})).text).toBe("Safety flag: unspecified");
  });
  test("a well-formed kind still renders", () => {
    expect(describeEvent(row({ kind: "minor_contact" })).text).toBe("Safety flag: minor contact");
  });
});
