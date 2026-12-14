import { describe, expect, test } from "vitest";
import { travelPresenceCommand } from "../service/travel-presence.ts";

describe("travelPresenceCommand headed/flying forms", () => {
  const now = Date.UTC(2026, 11, 14, 16, 0, 0);

  test("headed and flying read like heading, dates included", () => {
    expect(travelPresenceCommand("I'm heading to Miami Dec 20-27", now)?.dates?.from).toBe("2026-12-20");
    const headed = travelPresenceCommand("I'm headed to Miami Dec 20-27", now);
    expect(headed?.city).toBe("miami");
    expect(headed?.dates?.from).toBe("2026-12-20");
    expect(headed?.dates?.to).toBe("2026-12-28");
    const flying = travelPresenceCommand("I'm flying to Chicago Dec 20-27", now);
    expect(flying?.city).toBe("chicago");
    expect(flying?.dates?.from).toBe("2026-12-20");
  });

  test("a negated or overflight form is not a trip", () => {
    expect(travelPresenceCommand("I'm not flying to Miami Dec 20-27", now)).toBeUndefined();
    expect(travelPresenceCommand("I'm flying over Miami Dec 20-27", now)).toBeUndefined();
  });
});
