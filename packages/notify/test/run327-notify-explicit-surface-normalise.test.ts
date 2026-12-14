import { describe, expect, test } from "vitest";
import { resolveDelivery } from "../src/surface.ts";

describe("notify-explicit-surface-normalise", () => {
  test("notify-explicit-surface-normalise", () => {
    const sig = { surface: "claude", active: true, acted: 1, ignored: 0, ignoredStreak: 0 } as never;
    expect(resolveDelivery({ channel: "imessage", explicit: " Claude " } as never, [sig], 1000)).toMatchObject({ mode: "deeplink", assistant: "claude", reason: "explicit" });
    expect(resolveDelivery({ channel: "imessage", explicit: "claude" }, [sig], 1000)).toMatchObject({ mode: "deeplink", assistant: "claude" });
  });
});
