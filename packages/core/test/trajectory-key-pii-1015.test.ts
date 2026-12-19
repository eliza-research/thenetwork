import { describe, expect, it } from "vitest";
import { scrubTrajectoryValue } from "../src/pii.ts";

describe("scrubTrajectoryValue object keys", () => {
  it("masks contact details used as object keys, not just values", () => {
    const byEmail = scrubTrajectoryValue({ "jane@example.com": { note: "hi" } });
    expect(byEmail.leakDetected).toBe(true);
    expect(Object.keys(byEmail.value as object)).toEqual(["[email]"]);
    expect(JSON.stringify(byEmail.value)).not.toContain("jane@example.com");

    const byPhone = scrubTrajectoryValue({ outer: { "212-555-0101": 1 } });
    expect(byPhone.leakDetected).toBe(true);
    expect(JSON.stringify(byPhone.value)).not.toContain("212-555-0101");
  });

  it("controls: ordinary keys and sensitive-key redaction are unchanged", () => {
    const clean = scrubTrajectoryValue({ step: "intro", count: 2 });
    expect(clean).toEqual({ value: { step: "intro", count: 2 }, leakDetected: false });

    const secret = scrubTrajectoryValue({ password: "hunter2" });
    expect(secret).toEqual({ value: { password: "[redacted]" }, leakDetected: true });
  });
});
