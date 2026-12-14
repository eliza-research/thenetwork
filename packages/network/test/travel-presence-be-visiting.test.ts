import { describe, expect, it } from "vitest";
import { travelPresenceCommand } from "../service/travel-presence.ts";

describe("travelPresenceCommand be-visiting declaration", () => {
  const nov2026 = Date.UTC(2026, 10, 30, 16, 0, 0);

  it("reads the future visiting form like the present one", () => {
    const cmd = travelPresenceCommand("I'll be visiting Miami Dec 20 to 24", nov2026);
    expect(cmd?.city).toBe("miami");
    expect(cmd?.dates?.from).toBe("2026-12-20");
    expect(cmd?.dates?.to).toBe("2026-12-25");
    const going = travelPresenceCommand("I'm going to be in SF Dec 10 to the 14th", nov2026);
    expect(going?.city).toBe("sf");
    expect(going?.dates?.from).toBe("2026-12-10");
    expect(going?.dates?.to).toBe("2026-12-15");
  });

  it("keeps a person, not a city, after visiting unread", () => {
    expect(travelPresenceCommand("I'll be visiting my sister in Miami", nov2026)).toBeUndefined();
  });
});
