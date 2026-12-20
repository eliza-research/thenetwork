import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: Record<string, unknown>) => ({ type: "send_deferred", at: 0, payload }) as never;
describe("send-deferred kind in event lines", () => {
  test("malformed kind reads as unspecified", () => {
    for (const kind of [{}, ["probe"], 7, "  ", undefined]) {
      expect(describeEvent(row({ kind })).text).toContain("unspecified waits for quiet hours to end");
    }
  });
  test("well-formed kind still renders", () => {
    expect(describeEvent(row({ kind: "probe" })).text).toContain("probe waits for their send window");
    expect(describeEvent(row({ kind: "weekly_checkin" })).text).toContain("weekly checkin waits");
  });
});
