import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: Record<string, unknown>) => ({ type: "abuse", at: 0, payload }) as never;
describe("abuse kinds in event lines", () => {
  test("malformed or blank kinds are dropped, not stated as objects", () => {
    expect(describeEvent(row({ kinds: [{}, "  ", 7] })).text).toBe("Abuse handled: ?");
    expect(describeEvent(row({ kinds: ["harassment", {}, ""] })).text).toBe("Abuse handled: harassment");
  });
  test("well-formed kinds still render", () => {
    expect(describeEvent(row({ kinds: ["harassment", "threats_made"] })).text).toBe("Abuse handled: harassment, threats made");
  });
});
