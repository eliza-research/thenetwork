import { describe, expect, test } from "vitest";
import { STANDING_COPY } from "../src/standing-intents.ts";

describe("standing plural copy", () => {
  test("several summaries read plural, one stays singular", () => {
    expect(STANDING_COPY.askFirst(["a", "b"])).toContain("are paused");
    expect(STANDING_COPY.askFirst(["a", "b"])).not.toContain("is paused");
    expect(STANDING_COPY.paused(["a", "b"], false)).toContain("for them");
    expect(STANDING_COPY.askFirst(["a"])).toContain("is paused");
    expect(STANDING_COPY.paused(["a"], false)).toContain("for it");
  });
});
