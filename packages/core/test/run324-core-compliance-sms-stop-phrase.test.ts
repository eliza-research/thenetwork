import { describe, expect, test } from "vitest";
import { lintComplianceCopy } from "../src/pacing/compliance.ts";

describe("core-compliance-sms-stop-phrase", () => {
  test("core-compliance-sms-stop-phrase", () => {
    expect(lintComplianceCopy({ channel: "sms", text: "Stop by our studio Saturday for the open house" }).violations).toContain("missing_sms_stop_disclosure");
    expect(lintComplianceCopy({ channel: "sms", text: "Open house Saturday. Reply STOP to end" }).violations).not.toContain("missing_sms_stop_disclosure");
  });
});
