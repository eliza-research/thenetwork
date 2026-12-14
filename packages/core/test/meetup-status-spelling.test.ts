import { describe, expect, test } from "vitest";
import { normalizeMeetupRsvpPoll } from "../src/externalEvents.ts";

const poll = (eventStatus: string, rsvpStatus: string) =>
  normalizeMeetupRsvpPoll({
    data: {
      event: {
        id: "e1",
        status: eventStatus,
        rsvps: {
          edges: [
            {
              node: {
                member: { id: "m1", name: "A B" },
                status: rsvpStatus,
                answer: { text: "yes I am 30 and like hiking a lot" },
              },
            },
          ],
        },
      },
    },
  });

describe("normalizeMeetupRsvpPoll status spelling", () => {
  test("a cancelled event and an attending guest read the same in equivalent spellings", () => {
    for (const status of ["CANCELLED", " cancelled ", "Cancelled-Perm", "autosched-cancelled"]) {
      expect(poll(status, "YES").cancelled).toBe(true);
    }
    for (const status of ["YES", " yes ", "Attending"]) {
      expect(poll("ACTIVE", status).rsvps[0]?.status).toBe("approved");
    }
    expect(poll("ACTIVE", " not-attending ").rsvps[0]?.status).toBe("declined");
    expect(poll("ACTIVE", "Waitlist").rsvps[0]?.status).toBe("waitlist");
  });

  test("an active event and an unknown guest status keep their readings", () => {
    const result = poll("ACTIVE", "MAYBE");
    expect(result.cancelled).toBe(false);
    expect(result.rsvps[0]?.status).toBe("pending_approval");
  });
});
