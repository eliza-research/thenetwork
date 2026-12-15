import { describe, expect, it } from "vitest";
import { travelPresenceCommand } from "../service/travel-presence.ts";

describe("travelPresenceCommand dates followed by why the member is traveling", () => {
  const oct2026 = Date.UTC(2026, 9, 1, 16, 0, 0);

  it("reads the dates before a for clause", () => {
    const work = travelPresenceCommand("I'll be in NYC Dec 20-23 for work", oct2026);
    expect(work?.dates?.from).toBe("2026-12-20");
    expect(work?.dates?.to).toBe("2026-12-24");

    const conference = travelPresenceCommand("I'm in Chicago from Oct 29 to Nov 1 for a conference.", oct2026);
    expect(conference?.dates?.from).toBe("2026-10-29");
    expect(conference?.dates?.to).toBe("2026-11-02");

    const iso = travelPresenceCommand("I will be in SF from 2026-11-03 until 2026-11-07 for my sister's wedding", oct2026);
    expect(iso?.dates?.from).toBe("2026-11-03");
    expect(iso?.dates?.to).toBe("2026-11-07");
  });

  it("does not drop a for clause that holds a number", () => {
    const days = travelPresenceCommand("I'll be in NYC Dec 20 for 3 days", oct2026);
    expect(days?.city).toBe("nyc");
    expect(days?.dates).toBeUndefined();
  });

  it("still asks for dates when there are none or they are invalid", () => {
    expect(travelPresenceCommand("I'll be in NYC for work", oct2026)).toEqual({ city: "nyc" });
    expect(travelPresenceCommand("I'll be in NYC Feb 30-31 for work", oct2026)).toEqual({ city: "nyc" });
  });

  it("treats a following request the same as without the for clause", () => {
    const withPurpose = travelPresenceCommand("I'll be in NYC Dec 20-23 for work, anyone want to grab dinner?", oct2026);
    const without = travelPresenceCommand("I'll be in NYC Dec 20-23, anyone want to grab dinner?", oct2026);
    expect(withPurpose).toEqual(without);
    expect(travelPresenceCommand("I'll be in NYC for work, anyone want to grab dinner?", oct2026)).toBeUndefined();
  });
});
