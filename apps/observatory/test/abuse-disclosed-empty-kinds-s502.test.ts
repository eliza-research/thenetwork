import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (kinds: unknown) => ({ type: "abuse_disclosed", at: 0, payload: { memberId: "m1", kinds } }) as never;
const name = (id: string) => ({ m1: "Ana" })[id] ?? id;
describe("abuse disclosed in event line", () => {
  test("an empty kinds list is stated as unspecified, not as empty parentheses", () => {
    expect(describeEvent(row([]), name).text).toContain("Ana told us about harm by someone else (unspecified)");
  });
  test("named kinds are unchanged", () => {
    expect(describeEvent(row(["physical_harm"]), name).text).toContain("Ana told us about harm by someone else (physical harm)");
  });
});
