import { describe, expect, test } from "vitest";
import { planExtraction } from "../src/packs/dating/clef-fit/features.ts";

describe("eng-plan-extraction-corrupt-bytes", () => {
  test("eng-plan-extraction-corrupt-bytes", () => {
    const manifest = new Map([["p1", { photo: "p1", subject: "s1", age: 30, ageVerified: true, consent: "release-1" }]]);
    expect(planExtraction([{ id: "p1", bytes: Number.NaN }], manifest, { model: "clef" }).todo).toHaveLength(0);
    expect(planExtraction([{ id: "p1", bytes: -5 }], manifest, { model: "clef" }).todo).toHaveLength(0);
    expect(planExtraction([{ id: "p1", bytes: 10 }], manifest, { model: "clef" }).todo).toHaveLength(1);
  });
});
