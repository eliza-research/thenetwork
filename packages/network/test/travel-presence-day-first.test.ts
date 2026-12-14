import { describe, expect, it } from "vitest";
import { travelPresenceCommand } from "../service/travel-presence.ts";

describe("travelPresenceCommand day-first natural dates", () => {
  const nov2026 = Date.UTC(2026, 10, 30, 16, 0, 0);

  it("reads a day-first same-month range like the month-first spelling", () => {
    const cmd = travelPresenceCommand("I'll be in Miami 20-27 December", nov2026);
    expect(cmd?.city).toBe("miami");
    expect(cmd?.dates?.from).toBe("2026-12-20");
    expect(cmd?.dates?.to).toBe("2026-12-28");
    const spelled = travelPresenceCommand("I'm visiting SF from 20 December to 27 December", nov2026);
    expect(spelled?.dates?.from).toBe("2026-12-20");
    expect(spelled?.dates?.to).toBe("2026-12-28");
  });

  it("reads a day-first cross-year range with an explicit end year", () => {
    const cmd = travelPresenceCommand("I'll be in NYC 28 December to 3 January, 2027", nov2026);
    expect(cmd?.dates?.from).toBe("2026-12-28");
    expect(cmd?.dates?.to).toBe("2027-01-04");
  });

  it("still asks for dates when a day-first range is reversed", () => {
    const reversed = travelPresenceCommand("I'll be in Miami 27-20 December", nov2026);
    expect(reversed?.city).toBe("miami");
    expect(reversed?.dates).toBeUndefined();
  });
});
