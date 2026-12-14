import { describe, expect, test } from "vitest";
import { scrubTrajectoryValue } from "../src/trajectory/writer.ts";

describe("trajectory scrub client/database/vault secret spellings", () => {
  test("cannot be mutated through the export", () => {
    const result = scrubTrajectoryValue({
      clientSecret: "secret-client",
      database_secret: "secret-database",
      "vault-secret": "secret-vault",
      note: "kept",
    });
    const text = JSON.stringify(result.value);
    expect(text).not.toContain("secret-");
    expect(text).toContain("kept");
  });
});
