import { describe, expect, test } from "vitest";
import { holdEveryItem } from "../src/reviewJudge.ts";

describe("hold-every-item review judge", () => {
  test("cannot be mutated through the export", () => {
    expect(Object.isFrozen(holdEveryItem)).toBe(true);
  });
});
