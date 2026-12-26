import { describe, expect, it } from "vitest";
import { formatBackupVenuePivot } from "../src/smsCopy.ts";

describe("formatBackupVenuePivot whitespace opts", () => {
  it("omits whitespace-only address and landmark", () => {
    const text = formatBackupVenuePivot("A", "B", "full", { address: " ", landmark: "  " });
    expect(text).not.toContain("()");
    expect(text).not.toContain("Meet .");
    expect(text).toContain("meet at B instead");
  });
  it("keeps real address and landmark", () => {
    const text = formatBackupVenuePivot("A", "B", "closed", { address: "1 Main St", landmark: "by the door" });
    expect(text).toContain("(1 Main St)");
    expect(text).toContain("Meet by the door.");
  });
});
