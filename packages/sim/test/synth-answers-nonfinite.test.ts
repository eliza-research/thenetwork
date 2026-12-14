import { describe, expect, test } from "vitest";
import { synthAnswers } from "../src/apps/slop/clefSynth.ts";

describe("synthAnswers non-finite and out-of-range values", () => {
  test("NaN and infinite answers fall back instead of poisoning the answer set", () => {
    const out = synthAnswers({ "gate.one_adult": NaN, "rate.face": Infinity, "body.type=slim": NaN, "body.type=athletic": Infinity });
    expect(out["gate.one_adult"]?.noul).toBe(0.5);
    expect(out["rate.face"]?.score).toBe(3);
    expect(out["body.type"]?.probabilities).toMatchObject({ slim: 0, athletic: 0 });
  });

  test("out-of-range values clamp and plain values pass through", () => {
    const out = synthAnswers({ "gate.one_adult": 2, "gate.face_visible": -1, "rate.face": 0.5, "body.type=slim": 0.25 });
    expect(out["gate.one_adult"]?.noul).toBe(1);
    expect(out["gate.face_visible"]?.noul).toBe(0);
    expect(out["rate.face"]?.score).toBe(3);
    expect(out["body.type"]?.probabilities).toMatchObject({ slim: 0.25, athletic: 0 });
  });
});
