import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: unknown) => ({ type: "review_invalidated", at: 0, payload }) as never;
describe("review invalidated reason in event lines", () => {
  test("blank or missing reason is stated as unspecified, not blank", () => {
    expect(describeEvent(row({})).text).toBe("Approved, then stopped on the re-check (unspecified reason): nobody contacted");
    expect(describeEvent(row({ reason: "" })).text).toBe("Approved, then stopped on the re-check (unspecified reason): nobody contacted");
    expect(describeEvent(row({ reason: "  " })).text).toBe("Approved, then stopped on the re-check (unspecified reason): nobody contacted");
    expect(describeEvent(row({ reason: "_" })).text).toBe("Approved, then stopped on the re-check (unspecified reason): nobody contacted");
  });
  test("real reason is unchanged", () => {
    expect(describeEvent(row({ reason: "stale_snapshot" })).text).toBe("Approved, then stopped on the re-check (stale snapshot): nobody contacted");
  });
});
