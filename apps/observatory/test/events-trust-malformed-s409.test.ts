import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";

const row = (payload: Record<string, unknown>) => ({ type: "trust", at: 0, actor_id: "m1", payload }) as never;

describe("trust levels in event lines", () => {
  test("a malformed level reads as unknown, not an object or undefined", () => {
    expect(describeEvent(row({ from: {}, to: "ok", why: "verified" })).text).toBe("Trust UNKNOWN \u2192 OK (verified)");
    expect(describeEvent(row({ from: "ok", why: "verified" })).text).toBe("Trust OK \u2192 UNKNOWN (verified)");
    expect(describeEvent(row({ from: 42, to: null, why: "verified" })).text).toBe("Trust UNKNOWN \u2192 UNKNOWN (verified)");
    expect(describeEvent(row({ from: "  ", to: "ok", why: "verified" })).text).toBe("Trust UNKNOWN \u2192 OK (verified)");
  });
  test("well-formed levels still render upper-case", () => {
    expect(describeEvent(row({ from: "watch", to: "ok", why: "verified" })).text).toBe("Trust WATCH \u2192 OK (verified)");
  });
});
