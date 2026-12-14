import { describe, expect, test } from "vitest";
import { withPostSelectionJudge } from "../src/config.ts";

describe("engine-post-selection-undefined-override", () => {
  test("engine-post-selection-undefined-override", () => {
    expect(withPostSelectionJudge({}, { minConfidence: undefined }).judge?.postSelection).toMatchObject({ minConfidence: 0.35 });
    expect(withPostSelectionJudge({}, { backups: 2 }).judge?.postSelection).toMatchObject({ backups: 2, minConfidence: 0.35 });
  });
});
