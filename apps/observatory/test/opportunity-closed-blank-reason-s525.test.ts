import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: unknown) => ({ type: "opportunity_closed", at: 0, payload }) as never;
describe("opportunity closed reason in event lines", () => {
  test("blank or missing reason is stated as unspecified, not blank", () => {
    expect(describeEvent(row({})).text).toBe("Closed: unspecified reason");
    expect(describeEvent(row({ reason: "" })).text).toBe("Closed: unspecified reason");
    expect(describeEvent(row({ reason: "  " })).text).toBe("Closed: unspecified reason");
    expect(describeEvent(row({ reason: "_" })).text).toBe("Closed: unspecified reason");
  });
  test("real reason is unchanged", () => {
    expect(describeEvent(row({ reason: "no_candidates" })).text).toBe("Closed: no candidates");
  });
});
