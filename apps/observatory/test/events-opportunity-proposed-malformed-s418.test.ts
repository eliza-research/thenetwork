import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: Record<string, unknown>) => ({ type: "opportunity_proposed", at: 0, payload }) as never;
describe("opportunity-proposed source/kind in event lines", () => {
  test("malformed source/kind fall back to the defaults", () => {
    expect(describeEvent(row({ source: {}, kind: {} })).text).toBe("engine proposed a opportunity");
    expect(describeEvent(row({ source: ["member"], kind: ["dinner"] })).text).toBe("engine proposed a opportunity");
    expect(describeEvent(row({ source: 7, kind: 7 })).text).toBe("engine proposed a opportunity");
    expect(describeEvent(row({ source: "  ", kind: "  " })).text).toBe("engine proposed a opportunity");
    expect(describeEvent(row({})).text).toBe("engine proposed a opportunity");
  });
  test("well-formed source/kind still render", () => {
    expect(describeEvent(row({ source: "member_request", kind: "coffee_chat" })).text).toBe("member request proposed a coffee chat");
  });
});
