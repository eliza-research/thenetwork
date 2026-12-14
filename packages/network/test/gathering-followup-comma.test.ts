import { describe, expect, test } from "vitest";
import { gatheringFollowupCommand } from "../service/monthly-gathering-followup.ts";
describe("gatheringFollowupCommand", () => {
  test("a trailing comma does not void the command", () => {
    const ref = "abcdefghijklmnopabcdefghijklmnop";
    expect(gatheringFollowupCommand(`GATHERING ATTENDED ${ref} 2 YES,`)).toMatchObject({ kind: "attendance", yes: true });
  });
});
