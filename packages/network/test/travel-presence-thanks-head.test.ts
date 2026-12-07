import { describe, expect, it } from "vitest";
import { travelPresenceCommand } from "../service/travel-presence.ts";

// pass3-journeys-coordination.test.ts pins the plain dated statement
// ("I'm visiting SF May 10-14"). A thanks-headed form of the same direct
// first-person statement is the same travel declaration from the member.
describe("travelPresenceCommand with a thanks head", () => {
  const nov2026 = Date.UTC(2026, 10, 30, 16, 0, 0);

  it("reads the dates in a thanks-headed dated travel statement", () => {
    const cases: [string, string, string, string][] = [
      ["thanks, I'll be in Chicago from 2026-12-20 until 2026-12-27", "chicago", "2026-12-20", "2026-12-27"],
      ["thanks， I'll be in Chicago from 2026-12-20 until 2026-12-27", "chicago", "2026-12-20", "2026-12-27"],
      ["thank you, I'll be in Chicago from 2026-12-20 until 2026-12-27", "chicago", "2026-12-20", "2026-12-27"],
      ["thanks so much, I'm visiting SF May 10-14", "sf", "2027-05-10", "2027-05-15"],
      ["thanks a lot, I'll be in NYC Dec 28 to Jan 3, 2027", "nyc", "2026-12-28", "2027-01-04"],
      ["thx, I'm in Miami from 2026-12-20 until 2026-12-27", "miami", "2026-12-20", "2026-12-27"],
      ["I'll be in Chicago from 2026-12-20 until 2026-12-27", "chicago", "2026-12-20", "2026-12-27"],
    ];
    for (const [body, city, from, to] of cases) {
      const cmd = travelPresenceCommand(body, nov2026);
      expect(cmd?.city, body).toBe(city);
      expect(cmd?.dates?.from, body).toBe(from);
      expect(cmd?.dates?.to, body).toBe(to);
    }
  });

  it("quoted, refused, conditional and other-person forms stay unread", () => {
    for (const body of [
      '"thanks, I\'ll be in Chicago from 2026-12-20 until 2026-12-27"',
      "she said thanks, I'll be in Chicago from 2026-12-20 until 2026-12-27",
      "no thanks, I'll be in Chicago from 2026-12-20 until 2026-12-27",
      "no thanks， I'll be in Chicago from 2026-12-20 until 2026-12-27",
      "thanks, she'll be in Chicago from 2026-12-20 until 2026-12-27",
      "thanks， she'll be in Chicago from 2026-12-20 until 2026-12-27",
      "thanks for the trip, I'll be in Chicago from 2026-12-20 until 2026-12-27",
      "thanks, will I be in Chicago from 2026-12-20 until 2026-12-27?",
      "if thanks, I'll be in Chicago from 2026-12-20 until 2026-12-27",
    ]) {
      expect(travelPresenceCommand(body, nov2026), body).toBeUndefined();
    }
  });
});
