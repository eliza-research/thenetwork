import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (memberId: string, by: string) => ({ type: "minor_reported", at: 0, payload: { memberId, by } }) as never;
const name = (id: string) => ({ m1: "Ana", m2: "Ben" })[id] ?? id;
describe("minor reported in event line", () => {
  test("a member reported as under 18 by themselves is stated as such, not as reported by a namesake", () => {
    expect(describeEvent(row("m1", "m1"), name).text).toContain("Ana reported as under 18 by themselves:");
  });
  test("reported by another member is unchanged", () => {
    expect(describeEvent(row("m1", "m2"), name).text).toContain("Ana reported as under 18 by Ben:");
  });
});
