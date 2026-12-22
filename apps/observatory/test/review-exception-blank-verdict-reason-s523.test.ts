import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (payload: unknown) => ({ type: "review_exception", at: 0, payload }) as never;
describe("review exception verdict and reason in event lines", () => {
  test("blank or missing verdict and reason are stated as unspecified, not blank", () => {
    expect(describeEvent(row({})).text).toBe("Held for staff: unspecified verdict (unspecified reason); nobody contacted");
    expect(describeEvent(row({ verdict: "", reason: "  " })).text).toBe("Held for staff: unspecified verdict (unspecified reason); nobody contacted");
    expect(describeEvent(row({ verdict: "_", reason: "_" })).text).toBe("Held for staff: unspecified verdict (unspecified reason); nobody contacted");
  });
  test("real verdict and reason are unchanged", () => {
    expect(describeEvent(row({ verdict: "hold", reason: "stale_snapshot" })).text).toBe("Held for staff: hold (stale snapshot); nobody contacted");
  });
});
