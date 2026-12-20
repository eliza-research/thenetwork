import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
describe("member blocked events", () => {
  test("malformed actor and object ids are not stated as objects", () => {
    const out = describeEvent({ type: "member_blocked", at: 0, actor_id: {}, object_id: {} } as never);
    expect(out.text).toBe("A member blocked a member");
  });
  test("blank ids are not stated as empty", () => {
    const out = describeEvent({ type: "member_blocked", at: 0, actor_id: " ", object_id: "" } as never);
    expect(out.text).toBe("A member blocked a member");
  });
  test("well-formed ids still read as named", () => {
    const out = describeEvent({ type: "member_blocked", at: 0, actor_id: "Ana", object_id: "Ben" } as never);
    expect(out.text).toBe("Ana blocked Ben");
  });
});
