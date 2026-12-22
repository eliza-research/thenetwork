import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (memberId: string, target: string) => ({ type: "report_received", at: 0, payload: { memberId, target, kind: "no_show", source: "text", met: true } }) as never;
const name = (id: string) => ({ m1: "Ana", m2: "Ben" })[id] ?? id;
describe("report received in event line", () => {
  test("a member who reported themselves is stated as such, not as reporting a namesake", () => {
    expect(describeEvent(row("m1", "m1"), name).text).toContain("Ana reported themselves:");
  });
  test("reporting another member is unchanged", () => {
    expect(describeEvent(row("m1", "m2"), name).text).toContain("Ana reported Ben:");
  });
});
