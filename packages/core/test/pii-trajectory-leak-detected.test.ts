import { describe, expect, it } from "vitest";
import { scrubTrajectoryValue } from "../src/pii.ts";

describe("scrubTrajectoryValue leak detection", () => {
  it("reports a leak when masking removes a long digit run the contact guard does not flag", () => {
    expect(scrubTrajectoryValue({ note: "order 123456" })).toEqual({
      value: { note: "order [number]" },
      leakDetected: true,
    });
  });

  it("reports no leak for text masking leaves unchanged", () => {
    expect(scrubTrajectoryValue({ note: "order 12345" })).toEqual({
      value: { note: "order 12345" },
      leakDetected: false,
    });
  });
});
