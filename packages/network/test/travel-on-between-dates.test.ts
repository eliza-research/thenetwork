import { describe, expect, it } from "vitest";
import { travelPresenceCommand } from "../service/travel-presence.ts";

describe("travelPresenceCommand natural dates after on or between", () => {
  const oct2026 = Date.UTC(2026, 9, 1, 16, 0, 0);

  it("reads a range that starts with on", () => {
    const same = travelPresenceCommand("I'll be in NYC on Dec 20-23", oct2026);
    expect(same?.dates?.from).toBe("2026-12-20");
    expect(same?.dates?.to).toBe("2026-12-24");

    const two = travelPresenceCommand("I'm in Chicago on Oct 29 to Nov 1.", oct2026);
    expect(two?.dates?.from).toBe("2026-10-29");
    expect(two?.dates?.to).toBe("2026-11-02");
  });

  it("reads between ... and ...", () => {
    const two = travelPresenceCommand("I'll be in SF between Dec 3 and Dec 7", oct2026);
    expect(two?.dates?.from).toBe("2026-12-03");
    expect(two?.dates?.to).toBe("2026-12-08");

    const same = travelPresenceCommand("I'm visiting Miami between December 3rd and 7th", oct2026);
    expect(same?.dates?.from).toBe("2026-12-03");
    expect(same?.dates?.to).toBe("2026-12-08");

    const wrap = travelPresenceCommand("I'll be in LA between Dec 28 and Jan 3", oct2026);
    expect(wrap?.dates?.from).toBe("2026-12-28");
    expect(wrap?.dates?.to).toBe("2027-01-04");
  });

  it("keeps and as a separator only after between", () => {
    const loose = travelPresenceCommand("I'll be in NYC Dec 3 and Dec 7", oct2026);
    expect(loose?.city).toBe("nyc");
    expect(loose?.dates).toBeUndefined();

    const mixed = travelPresenceCommand("I'll be in NYC between Dec 3 to Dec 7", oct2026);
    expect(mixed?.city).toBe("nyc");
    expect(mixed?.dates).toBeUndefined();
  });

  it("still rejects impossible or reversed dates and leaves other ranges unchanged", () => {
    expect(travelPresenceCommand("I'll be in NYC on Feb 30-31", oct2026)).toEqual({ city: "nyc" });
    expect(travelPresenceCommand("I'll be in NYC between June 10 and 5", oct2026)).toEqual({ city: "nyc" });
    const plain = travelPresenceCommand("I'll be in NYC from Dec 20 to Dec 23", oct2026);
    expect(plain?.dates?.from).toBe("2026-12-20");
    expect(plain?.dates?.to).toBe("2026-12-24");
  });
});
