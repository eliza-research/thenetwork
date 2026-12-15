import { describe, expect, test } from "vitest";
import { lintComplianceCopy } from "../src/pacing/compliance.ts";

describe("core-compliance-channel-case", () => {
  test("core-compliance-channel-case", () => {
    { expect(lintComplianceCopy({ channel: " SMS " as never, text: "hello there" }).violations).toContain("missing_sms_stop_disclosure"); }
    { expect(lintComplianceCopy({ channel: "sms", text: "hello, reply STOP to end" }).ok).toBe(true); }
  });
});
