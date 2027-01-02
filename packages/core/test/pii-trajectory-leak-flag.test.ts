import { describe, expect, it } from "vitest";
import { scrubTrajectoryValue } from "../src/pii.ts";

describe("scrubTrajectoryValue leakDetected reporting", () => {
  it("reports leakDetected when masking SSNs or 6+ digit account/order numbers", () => {
    const ssn = scrubTrajectoryValue({ response: "My SSN is 123-45-6789." });
    expect(ssn).toEqual({ value: { response: "My SSN is [REDACTED_SSN]." }, leakDetected: true });

    const multilineSsn = scrubTrajectoryValue("ssn 123\n45\n6789");
    expect(multilineSsn).toEqual({ value: "ssn [REDACTED_SSN]", leakDetected: true });

    const account = scrubTrajectoryValue({ request: ["Order 98765432 confirmed"] });
    expect(account).toEqual({ value: { request: ["Order [number] confirmed"] }, leakDetected: true });
  });

  it("keeps leakDetected false for clean text, 5-digit ZIP codes, and ISO date lists", () => {
    expect(scrubTrajectoryValue({ text: "Meet near 10001 on 2026-12-08" })).toEqual({
      value: { text: "Meet near 10001 on 2026-12-08" },
      leakDetected: false,
    });
    expect(scrubTrajectoryValue("Years 1996    2000    2004    2008")).toEqual({
      value: "Years 1996    2000    2004    2008",
      leakDetected: false,
    });
  });
});
