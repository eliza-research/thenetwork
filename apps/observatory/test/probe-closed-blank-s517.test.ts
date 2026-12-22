import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: unknown) => ({ type: "probe_closed", at: 0, payload }) as never;
describe("probe closed reason in event lines", () => {
  test("blank reason falls back instead of blanking the line", () => {
    expect(describeEvent(row({ reason: "" })).text).toBe("Check closed: not sent");
    expect(describeEvent(row({ reason: "  " })).text).toBe("Check closed: not sent");
    expect(describeEvent(row({ reason: "_" })).text).toBe("Check closed: not sent");
    expect(describeEvent(row({})).text).toBe("Check closed: not sent");
  });
  test("real reason is unchanged", () => {
    expect(describeEvent(row({ reason: "no_reply" })).text).toBe("Check closed: no reply");
  });
});
