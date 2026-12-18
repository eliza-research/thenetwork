import { describe, expect, test } from "vitest";
import { resolveDelivery, type SurfaceSignal } from "../src/surface.ts";

const now = Date.UTC(2026, 11, 18, 12);
const claude: SurfaceSignal = {
  surface: "claude", active: true, lastUsedAt: now, acted: 2, ignored: 0, ignoredStreak: 0,
};
const sms: SurfaceSignal = {
  surface: "sms", active: true, acted: 0, ignored: 0, ignoredStreak: 0,
};

describe("resolveDelivery with a duplicated surface signal", () => {
  test("the same assistant twice does not rank against itself and lose its clear lead", () => {
    const single = resolveDelivery({ channel: "sms" }, [sms, claude], now);
    expect(single.mode).toBe("button_page");
    expect(resolveDelivery({ channel: "sms" }, [sms, claude, { ...claude }], now)).toEqual(single);
  });
});
