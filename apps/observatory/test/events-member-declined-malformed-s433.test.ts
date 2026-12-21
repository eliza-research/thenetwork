import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
describe("member declined events", () => {
  test("a malformed actor id is not stated as an object", () => {
    const out = describeEvent({ type: "member_declined", at: 0, actor_id: {} } as never);
    expect(out.text).toBe("A member passed");
  });
  test("a blank actor id is not stated as empty", () => {
    const out = describeEvent({ type: "member_declined", at: 0, actor_id: "  " } as never);
    expect(out.text).toBe("A member passed");
  });
  test("a well-formed id still reads as named", () => {
    const out = describeEvent({ type: "member_declined", at: 0, actor_id: "Ana" } as never);
    expect(out.text).toBe("Ana passed");
  });
});
