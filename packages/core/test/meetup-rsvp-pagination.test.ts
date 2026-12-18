import { describe, expect, test } from "vitest";
import { dispatchMeetupPollRsvps } from "../src/externalEvents.ts";

const rsvpEdge = (n: number) => ({
  node: {
    id: `rsvp_${n}`,
    status: "YES",
    updated: "2026-12-01T15:00:00Z",
    member: { id: `mem_${n}`, name: `Member ${n}` },
    answer: { text: "Yes I am 28, love board games" },
  },
});

describe("dispatchMeetupPollRsvps pagination", () => {
  test("follows the RSVP cursor so RSVPs past the first page are recorded", async () => {
    const afters: unknown[] = [];
    const fetchImpl: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        query?: string;
        variables?: { eventId?: string; after?: unknown };
      };
      afters.push(body.variables?.after ?? null);
      expect(body.query).toContain("pageInfo");
      if (!body.variables?.after) {
        return Response.json({
          data: {
            event: {
              id: "meetup_ev_42",
              status: "ACTIVE",
              rsvps: {
                pageInfo: { hasNextPage: true, endCursor: "cursor_50" },
                edges: [rsvpEdge(1), rsvpEdge(50)],
              },
            },
          },
        });
      }
      return Response.json({
        data: {
          event: {
            id: "meetup_ev_42",
            status: "ACTIVE",
            rsvps: {
              pageInfo: { hasNextPage: false, endCursor: "cursor_51" },
              edges: [rsvpEdge(51)],
            },
          },
        },
      });
    };

    const polled = await dispatchMeetupPollRsvps("meetup_ev_42", "oauth_tok_1", { fetchImpl });

    expect(polled.ok).toBe(true);
    if (polled.ok) {
      expect(polled.poll.rsvps.map((r) => r.guestExternalId)).toEqual(["mem_1", "mem_50", "mem_51"]);
    }
    expect(afters).toEqual([null, "cursor_50"]);
  });

  test("stops when the cursor does not advance instead of looping forever", async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return Response.json({
        data: {
          event: {
            id: "meetup_ev_42",
            status: "ACTIVE",
            rsvps: {
              pageInfo: { hasNextPage: true, endCursor: "same_cursor" },
              edges: [rsvpEdge(calls)],
            },
          },
        },
      });
    };

    const polled = await dispatchMeetupPollRsvps("meetup_ev_42", "oauth_tok_1", { fetchImpl });

    expect(polled.ok).toBe(true);
    expect(calls).toBe(2);
  });
});
