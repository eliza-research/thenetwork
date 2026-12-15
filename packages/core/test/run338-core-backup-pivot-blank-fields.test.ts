import { describe, expect, test } from "vitest";
import { formatBackupVenuePivot } from "../src/smsCopy.ts";

describe("core-backup-pivot-blank-fields", () => {
  test("core-backup-pivot-blank-fields", () => {
    const text = formatBackupVenuePivot("", "  ", "closed"); expect(text).toContain("a public spot nearby"); expect(text).not.toContain("meet at  instead"); expect(text).not.toContain("Quick pivot:  is");
    expect(formatBackupVenuePivot("Cafe", "Park", "full")).toContain("Cafe is full"); expect(formatBackupVenuePivot("Cafe", "Park", "full")).toContain("meet at Park");
  });
});
