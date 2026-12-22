import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: unknown) => ({ type: "proposal_skipped", at: 0, payload }) as never;
describe("proposal skipped reason in event lines", () => {
  test("blank or missing reason is stated as unspecified, not blank", () => {
    expect(describeEvent(row({})).text).toBe("Not sent: unspecified reason");
    expect(describeEvent(row({ reason: "" })).text).toBe("Not sent: unspecified reason");
    expect(describeEvent(row({ reason: "  " })).text).toBe("Not sent: unspecified reason");
    expect(describeEvent(row({ reason: "_" })).text).toBe("Not sent: unspecified reason");
  });
  test("real reason is unchanged", () => {
    expect(describeEvent(row({ reason: "no_candidates" })).text).toBe("Not sent: no candidates");
  });
});
