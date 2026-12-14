import { describe, expect, test } from "vitest";
import { ageBand } from "../src/packs/dating/copy.ts";

describe("engine-age-band-nonfinite", () => {
  test("engine-age-band-nonfinite", () => {
    expect(ageBand(NaN)).toBe("18-19");
    expect(ageBand(23.9)).toBe("early 20s");
    expect(ageBand(29)).toBe("late 20s");
  });
});
