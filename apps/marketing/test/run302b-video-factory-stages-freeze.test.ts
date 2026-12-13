import { describe, expect, test } from "vitest";
import { VIDEO_FACTORY_STAGES } from "../src/video-factory.ts";

describe("video factory stages freeze", () => {
  test("the stage list is frozen", () => {
    expect(Object.isFrozen(VIDEO_FACTORY_STAGES)).toBe(true);
    expect(() => (VIDEO_FACTORY_STAGES as unknown as string[]).push("auto_published")).toThrow();
    expect(VIDEO_FACTORY_STAGES).toContain("qa");
  });
});
