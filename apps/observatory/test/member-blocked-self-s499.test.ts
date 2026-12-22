import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (actor_id: string, object_id: string) => ({ type: "member_blocked", at: 0, actor_id, object_id, payload: {} }) as never;
describe("member blocked in event line", () => {
  test("a member who blocked themselves is stated as such, not as blocking a namesake", () => {
    const e = describeEvent(row("m1", "m1"), id => ({ m1: "Ana" })[id] ?? id);
    expect(e.text).toBe("Ana blocked themselves");
  });
  test("blocking another member is unchanged", () => {
    const e = describeEvent(row("m1", "m2"), id => ({ m1: "Ana", m2: "Ben" })[id] ?? id);
    expect(e.text).toBe("Ana blocked Ben");
  });
});
