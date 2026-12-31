import { describe, expect, test } from "vitest";
import { kindWeight } from "../src/attention.ts";

describe("kindWeight expected value", () => {
  test("a NaN expected value falls back to the kind weight, not NaN", () => {
    const plain = kindWeight({ kind: "profiling_question" } as never);
    expect(plain).toBeGreaterThan(0);
    expect(kindWeight({ kind: "profiling_question", evi: Number.NaN } as never)).toBe(plain);
    expect(kindWeight({ kind: "reconfirm", evi: Number.POSITIVE_INFINITY } as never))
      .toBe(kindWeight({ kind: "reconfirm" } as never));
  });

  test("a usable expected value still caps the weight, floored at zero", () => {
    expect(kindWeight({ kind: "profiling_question", evi: 0 } as never)).toBe(0);
    expect(kindWeight({ kind: "profiling_question", evi: -1 } as never)).toBe(0);
    expect(kindWeight({ kind: "profiling_question", evi: 0.001 } as never)).toBeLessThanOrEqual(0.001);
  });
});
