import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: unknown) => ({ type: "opportunity_proposed", at: 0, payload }) as never;
describe("opportunity proposed source and kind in event lines", () => {
  test("blank source or kind falls back instead of blanking the line", () => {
    expect(describeEvent(row({ source: "", kind: "" })).text).toBe("engine proposed a opportunity");
    expect(describeEvent(row({ source: "  ", kind: "_" })).text).toBe("engine proposed a opportunity");
    expect(describeEvent(row({})).text).toBe("engine proposed a opportunity");
  });
  test("real source and kind are unchanged", () => {
    expect(describeEvent(row({ source: "warm_intro", kind: "coffee_chat" })).text).toBe("warm intro proposed a coffee chat");
  });
});
