import { describe, expect, test } from "vitest";
import { objectiveById } from "../src/packs/network/taxonomy.ts";

describe("objective lookup map is immutable", () => {
  test("objectives cannot be removed through the export", () => {
    expect(() => (objectiveById as Map<string, unknown>).delete("dating")).toThrow();
    expect(objectiveById.get("dating")?.id).toBe("dating");
  });
});
