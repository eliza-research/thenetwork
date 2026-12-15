import { describe, expect, it } from "vitest";
import { normalizeMeetupRsvpPoll } from "../src/externalEvents.ts";

describe("RSVP edges with no usable guest id are skipped", () => {
  it("skips RSVP edges where both member.id and node.id are null/empty", () => {
    const responseData = {
      data: {
        event: {
          id: "evt-1",
          status: "upcoming",
          rsvps: {
            edges: [
              { node: { id: null, member: { id: null, name: "Alice" } } },
              { node: { id: "guest-1", member: { id: "m-1", name: "Bob" } } },
            ],
          },
        },
      },
    };
    const result = normalizeMeetupRsvpPoll(responseData);
    // Only the RSVP with a usable id should be present
    expect(result.rsvps.length).toBe(1);
    // member.id takes precedence over node.id
    expect(result.rsvps[0].guestExternalId).toBe("m-1");
  });
  it("skips RSVP edges where both ids are empty strings", () => {
    const responseData = {
      data: {
        event: {
          id: "evt-2",
          status: "upcoming",
          rsvps: {
            edges: [
              { node: { id: "", member: { id: "", name: "Charlie" } } },
            ],
          },
        },
      },
    };
    const result = normalizeMeetupRsvpPoll(responseData);
    expect(result.rsvps.length).toBe(0);
  });
  it("skips RSVP edges where both ids are whitespace-only", () => {
    const responseData = {
      data: {
        event: {
          id: "evt-3",
          status: "upcoming",
          rsvps: {
            edges: [
              { node: { id: "   ", member: { id: "\t ", name: "Dana" } } },
            ],
          },
        },
      },
    };
    const result = normalizeMeetupRsvpPoll(responseData);
    expect(result.rsvps.length).toBe(0);
  });
});
