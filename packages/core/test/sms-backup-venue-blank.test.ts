import { describe, expect, test } from "vitest";
import { formatBackupVenuePivot } from "../src/smsCopy.ts";
describe("formatBackupVenuePivot blank venues", () => {
  test("blank venues fall back instead of empty slots", () => {
    expect(formatBackupVenuePivot(" ", "  ", "full")).toContain("the first spot is full, so let's meet at another spot instead.");
    expect(formatBackupVenuePivot("the cafe", "the park", "closed")).toContain("the cafe is closed, so let's meet at the park instead.");
  });
});
