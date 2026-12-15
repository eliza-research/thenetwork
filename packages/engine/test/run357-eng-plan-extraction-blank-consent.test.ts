import { describe, expect, test } from "vitest";
import { planExtraction } from "../src/packs/dating/clef-fit/features.ts";

describe("eng-plan-extraction-blank-consent", () => {
  test("eng-plan-extraction-blank-consent", () => {
    const row = (consent: string) => new Map([["p1", { photo: "p1", subject: "s1", age: 30, ageVerified: true, consent }]]);
    expect(planExtraction([{ id: "p1", bytes: 10 }], row("   "), { model: "clef" }).skipped["no consent reference"]).toEqual(["p1"]);
    expect(planExtraction([{ id: "p1", bytes: 10 }], row("release-1"), { model: "clef" }).todo).toHaveLength(1);
  });
});
