import { describe, expect, test } from "vitest";
import { appearanceLeak } from "../src/packs/dating/appearance.ts";

describe("eng-appearance-leak-stunning", () => {
  test("eng-appearance-leak-stunning", () => {
    expect(appearanceLeak("she is stunning")).not.toBeNull();
    expect(appearanceLeak("total eye candy")).not.toBeNull();
    expect(appearanceLeak("a quiet cafe")).toBeNull();
  });
});
