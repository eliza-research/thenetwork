import { describe, expect, test } from "vitest";
import { activityById } from "../src/packs/network/activities.ts";

describe("activity lookup map is immutable", () => {
  test("activities cannot be removed through the export", () => {
    expect(() => (activityById as Map<string, unknown>).delete("bowling")).toThrow();
    expect(activityById.get("bowling")?.id).toBe("bowling");
  });
});
