import { describe, expect, test } from "vitest";
import { fromLocal } from "../src/time.ts";

describe("fromLocal across a whole-day dateline skip", () => {
  test("a wall time on Pacific/Apia's skipped 2011-12-30 resolves to the first instant after the gap", () => {
    // Apia moved UTC-10 -> UTC+14 at 2011-12-30T10:00Z, so 2011-12-30 never existed locally:
    // 09:59Z was Dec 29 23:59 and 10:00Z was Dec 31 00:00.
    expect(fromLocal(2011, 12, 30, 0.5, "Pacific/Apia")).toBe(Date.UTC(2011, 11, 30, 10, 0));
    expect(fromLocal(2011, 12, 30, 0, "Pacific/Apia")).toBe(Date.UTC(2011, 11, 30, 10, 0));
  });

  test("ordinary Apia days on either side still resolve at their own offset", () => {
    expect(fromLocal(2011, 12, 29, 0.5, "Pacific/Apia")).toBe(Date.UTC(2011, 11, 29, 10, 30));
    expect(fromLocal(2011, 12, 31, 0.5, "Pacific/Apia")).toBe(Date.UTC(2011, 11, 30, 10, 30));
  });
});
