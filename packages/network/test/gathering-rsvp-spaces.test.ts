import { describe, expect, test } from "vitest";
import { gatheringRsvpCommand } from "../service/monthly-gathering-rsvp.ts";
describe("gatheringRsvpCommand", () => {
  test("repeated spaces do not void an RSVP or withdrawal", () => {
    const ref = "abcdefghijklmnopabcdefghijklmnop";
    expect(gatheringRsvpCommand(`RSVP  GATHERING   ${ref}  2  YES`)).toMatchObject({ revision: 2, choice: "attending" });
    expect(gatheringRsvpCommand(`WITHDRAW\tGATHERING  ${ref}   2.`)).toMatchObject({ revision: 2, choice: "withdrawn" });
  });
});
