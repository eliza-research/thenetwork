import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: unknown) => ({ type: "review_queued", at: 0, payload }) as never;
describe("review queued origin in event lines", () => {
  test("blank or missing origin is stated as unspecified, not blank", () => {
    expect(describeEvent(row({})).text).toBe("Queued for review (unspecified origin); nobody contacted");
    expect(describeEvent(row({ origin: "" })).text).toBe("Queued for review (unspecified origin); nobody contacted");
    expect(describeEvent(row({ origin: "  " })).text).toBe("Queued for review (unspecified origin); nobody contacted");
    expect(describeEvent(row({ origin: "_" })).text).toBe("Queued for review (unspecified origin); nobody contacted");
    expect(describeEvent(row({ rerolled: true })).text).toBe("Re-rolled and queued for review (unspecified origin); nobody contacted");
  });
  test("real origin is unchanged", () => {
    expect(describeEvent(row({ origin: "safety_flag" })).text).toBe("Queued for review (safety flag); nobody contacted");
  });
});
