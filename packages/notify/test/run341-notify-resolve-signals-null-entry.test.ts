import { describe, expect, test } from "vitest";
import { resolveDelivery } from "../src/surface.ts";

describe("notify-resolve-signals-null-entry", () => {
  test("notify-resolve-signals-null-entry", () => {
    expect(resolveDelivery({ channel: "imessage" }, [null] as never, 10000).mode).toBe("thread"); expect(resolveDelivery({ channel: "imessage" }, null as never, 10000).mode).toBe("thread");
    expect(resolveDelivery({ channel: "imessage" }, [], 10000).mode).toBe("thread");
  });
});
