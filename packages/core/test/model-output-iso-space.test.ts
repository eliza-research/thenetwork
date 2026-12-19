import { describe, expect, test } from "vitest";
import { outputLeaks } from "../src/model-output-guard.ts";

describe("outputLeaks machine timestamps", () => {
  test("a space-separated ISO timestamp is still a machine timestamp", () => {
    expect(outputLeaks("Meet at 2026-10-08 19:30 sharp")).toContain("iso_timestamp");
    expect(outputLeaks("Meet at 2026-10-08T19:30 sharp")).toContain("iso_timestamp");
  });

  test("a bare date in prose is not flagged as a timestamp", () => {
    expect(outputLeaks("Meet on 2026-10-08 in the evening")).not.toContain("iso_timestamp");
  });
});
