import { describe, expect, test } from "vitest";
import { Trust, type TrustState } from "../src/trust.ts";

const row = (id: string, score: number, level: TrustState[number]["level"]): TrustState[number] => ({
  id: id as TrustState[number]["id"], score, level, events: [], reportsFrom: [], blocksMade: [],
});

describe("Trust.importState", () => {
  test("the level is re-derived from the score, and an imported hold stays held", () => {
    const trust = new Trust();
    trust.importState([
      row("held-by-score", 6, "ok"),
      row("watch-by-score", 4, "ok"),
      row("decayed", 2, "watch"),
      row("staff-hold", 0, "hold"),
      row("plain-ok", 0, "ok"),
    ]);
    expect(trust.level("held-by-score" as never)).toBe("hold");
    expect(trust.ok("held-by-score" as never)).toBe(false);
    expect(trust.level("watch-by-score" as never)).toBe("watch");
    expect(trust.level("decayed" as never)).toBe("ok");
    expect(trust.level("staff-hold" as never)).toBe("hold");
    expect(trust.level("plain-ok" as never)).toBe("ok");
  });
});
