import { describe, expect, test } from "vitest";
import { membersOf } from "../src/events.ts";

const row = (payload: Record<string, unknown>) => ({
  actor_type: "member", actor_id: "m1", object_type: null, object_id: null, payload,
}) as never;

describe("members named by an event row", () => {
  test("non-string participant and member entries are ignored", () => {
    expect(membersOf(row({ participants: [null, 42, { id: "m9" }, "", "m2"], members: [undefined, true, "m3"] })))
      .toEqual(["m1", "m2", "m3"]);
  });
  test("string entries and attendance keys still count", () => {
    expect(membersOf(row({ participants: ["m2", "m2"], attendance: { m4: "attended" } })))
      .toEqual(["m1", "m2", "m4"]);
  });
});
