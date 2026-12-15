import { describe, expect, test } from "vitest";
import { resolveDelivery } from "../src/surface.ts";

describe("notify-explicit-streak-nan", () => {
  test("notify-explicit-streak-nan", () => {
    { expect(resolveDelivery({ channel: "imessage", explicit: "claude" }, [{ surface: "claude", active: true, acted: 0, ignored: 0, ignoredStreak: Number.NaN }], 1000).mode).toBe("thread"); }
    { expect(resolveDelivery({ channel: "imessage", explicit: "claude" }, [{ surface: "claude", active: true, acted: 1, ignored: 0, ignoredStreak: 0 }], 1000).mode).toBe("deeplink"); }
  });
});
