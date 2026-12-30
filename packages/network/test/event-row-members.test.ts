import { describe, expect, test } from "vitest";
import { membersOf } from "../service/event-rows.ts";

describe("membersOf", () => {
  test("only real member ids are named, never phantom stringified values", () => {
    const ids = membersOf({
      actor_type: "agent",
      actor_id: null,
      object_type: "opportunity",
      object_id: "opp1",
      payload: {
        participants: [null, 42, "", "  ", " m1 ", "m2"],
        members: [undefined, "m2", "m3"],
        attendance: { m4: true, "": false },
        memberId: " m5 ",
        from: 7,
      },
    });
    expect(ids).toEqual(["m5", "m1", "m2", "m3", "m4"]);
  });
});
