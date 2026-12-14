import { describe, expect, test } from "vitest";
import { kindWeight } from "../src/attention.ts";

describe("eng-kind-weight-invalid-evi", () => {
  test("eng-kind-weight-invalid-evi", () => {
    expect(kindWeight({ kind: "profiling_question", evi: Number.NaN })).toBe(kindWeight({ kind: "profiling_question" })); expect(kindWeight({ kind: "reconfirm", evi: -2 })).toBe(0);
    expect(kindWeight({ kind: "profiling_question", evi: 0.01 })).toBeLessThanOrEqual(kindWeight({ kind: "profiling_question" }));
  });
});
