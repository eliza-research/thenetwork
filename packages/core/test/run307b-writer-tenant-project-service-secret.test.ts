import { describe, expect, test } from "vitest";
import { scrubTrajectoryValue } from "../src/trajectory/writer.ts";

describe("trajectory scrub tenant/project/service secret spellings", () => {
  test("cannot be mutated through the export", () => {
    const result = scrubTrajectoryValue({
      tenantSecret: "secret-tenant",
      project_secret: "secret-project",
      "service-secret": "secret-service",
      note: "kept",
    });
    const text = JSON.stringify(result.value);
    expect(text).not.toContain("secret-");
    expect(text).toContain("kept");
  });
});
