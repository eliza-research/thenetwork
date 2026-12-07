import { describe, expect, it } from "vitest";
import { travelPresenceCommand } from "../service/travel-presence.ts";

describe("travelPresenceCommand polite tail", () => {
  const nov2026 = Date.UTC(2026, 10, 30, 16, 0, 0);

  it("reads the dates in a direct travel statement with a trailing please or thanks", () => {
    const exact = travelPresenceCommand("I'll be in Chicago from 2026-12-20 until 2026-12-27, thanks", nov2026);
    expect(exact?.city).toBe("chicago");
    expect(exact?.dates?.from).toBe("2026-12-20");
    expect(exact?.dates?.to).toBe("2026-12-27");

    const shortThanks = travelPresenceCommand("I'll be in Chicago from 2026-12-20 until 2026-12-27, thx", nov2026);
    expect(shortThanks?.dates?.from).toBe("2026-12-20");
    expect(shortThanks?.dates?.to).toBe("2026-12-27");
    const shortPlease = travelPresenceCommand("I'll be in Chicago from 2026-12-20 until 2026-12-27 pls", nov2026);
    expect(shortPlease?.dates?.from).toBe("2026-12-20");
    expect(shortPlease?.dates?.to).toBe("2026-12-27");

    const natural = travelPresenceCommand("I'm visiting SF May 10-14 please", Date.UTC(2026, 3, 1, 16, 0, 0));
    expect(natural?.city).toBe("sf");
    expect(natural?.dates?.from).toBe("2026-05-10");
    expect(natural?.dates?.to).toBe("2026-05-15");

    const crossYear = travelPresenceCommand("I'll be in NYC Dec 28 to Jan 3, 2027, thank you so much!", nov2026);
    expect(crossYear?.city).toBe("nyc");
    expect(crossYear?.dates?.from).toBe("2026-12-28");
    expect(crossYear?.dates?.to).toBe("2027-01-04");
  });

  it("still rejects questions, conditionals, and other people's trips with a polite tail", () => {
    expect(travelPresenceCommand("Will I be in Chicago from 2026-12-20 until 2026-12-27, thanks?", nov2026)).toBeUndefined();
    expect(travelPresenceCommand("If I'll be in Chicago from 2026-12-20 until 2026-12-27, thanks", nov2026)).toBeUndefined();
    expect(travelPresenceCommand("She'll be in Chicago from 2026-12-20 until 2026-12-27, thanks", nov2026)).toBeUndefined();
    expect(travelPresenceCommand("I'll be in Chicago from 2026-12-20 until 2026-12-27 and book Miami please", nov2026)?.dates).toBeUndefined();
  });
});
