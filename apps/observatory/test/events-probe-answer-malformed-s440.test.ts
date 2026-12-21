import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: Record<string, unknown>) => ({ type: "probe_answer", at: 0, payload }) as never;
describe("probe answer in event lines", () => {
  test("a malformed or missing answer reads as unknown, not available or not", () => {
    expect(describeEvent(row({ memberId: "m1", yes: "false" })).text).toBe("m1: probe answer unknown");
    expect(describeEvent(row({ memberId: "m1", yes: {} })).text).toBe("m1: probe answer unknown");
    expect(describeEvent(row({ memberId: "m1" })).text).toBe("m1: probe answer unknown");
    expect(describeEvent(row({ memberId: "m1", yes: {} })).severity).toBeUndefined();
  });
  test("a malformed expired flag does not hide a recorded answer", () => {
    expect(describeEvent(row({ memberId: "m1", expired: "false", yes: true }))).toMatchObject({ text: "m1: available", severity: "good" });
  });
  test("recorded answers still render", () => {
    expect(describeEvent(row({ memberId: "m1", yes: true, picked: ["a"] }))).toMatchObject({ text: "m1: available · picked a", severity: "good" });
    expect(describeEvent(row({ memberId: "m1", yes: false })).text).toBe("m1: not available");
    expect(describeEvent(row({ memberId: "m1", expired: true })).text).toBe("m1: probe expired unanswered");
  });
});
