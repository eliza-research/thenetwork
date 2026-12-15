import { describe, expect, test } from "vitest";
import { resolveDelivery } from "../src/surface.ts";

describe("notify-resolve-prefs-null", () => {
  test("notify-resolve-prefs-null", () => {
    { expect(() => resolveDelivery(null as never, [], 10000)).toThrow(/prefs need a known channel/); }
    { expect(() => resolveDelivery({ channel: "bogus" } as never, [], 10000)).toThrow(/known channel/); }
    { expect(() => resolveDelivery({ channel: "" } as never, [], 10000)).toThrow(/known channel/); }
    { expect(resolveDelivery({ channel: "imessage" }, [], 10000).mode).toBe("thread"); }
  });
});
