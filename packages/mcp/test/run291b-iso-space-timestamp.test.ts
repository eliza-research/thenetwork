import { describe, expect, it } from "vitest";
import { outputLeaks } from "../src/leaks.ts";

describe("outputLeaks space-separated timestamp", () => {
  it("flags a space-separated ISO timestamp as a machine timestamp", () => {
    expect(outputLeaks("Meet at 2026-10-08 19:30 by the cafe")).toContain("iso_timestamp");
    expect(outputLeaks("Meet at 2026-10-08T19:30 by the cafe")).toContain("iso_timestamp");
  });
});
