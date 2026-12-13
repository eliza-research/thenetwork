import { describe, expect, test } from "vitest";
import { scrubTrajectoryValue } from "../src/trajectory/writer.ts";

describe("trajectory scrub apiSecret/accessKey/privateKey", () => {
  test("the compound secret spellings are redacted", () => {
    const result = scrubTrajectoryValue({
      apiSecret: "a",
      accessKey: "b",
      privateKey: "c",
      api_secret: "d",
      note: "keep",
    });
    expect(result.value).toEqual({
      apiSecret: "[redacted]",
      accessKey: "[redacted]",
      privateKey: "[redacted]",
      api_secret: "[redacted]",
      note: "keep",
    });
    expect(result.leakDetected).toBe(true);
  });
});
