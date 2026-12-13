import { describe, expect, test } from "vitest";
import { scrubTrajectoryValue } from "../src/trajectory/writer.ts";

describe("trajectory scrub master key spellings", () => {
  test("masterKey, walletKey and x-client-key values are redacted", () => {
    const result = scrubTrajectoryValue({
      masterKey: "secret-master",
      wallet_key: "secret-wallet",
      "x-client-key": "secret-client",
      note: "kept",
    });
    const text = JSON.stringify(result.value);
    expect(text).not.toContain("secret-");
    expect(text).toContain("kept");
    expect(result.leakDetected).toBe(true);
  });
});
