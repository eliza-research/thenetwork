import { describe, expect, test } from "vitest";
import { planExtraction, type ManifestRow } from "../src/packs/love/clef-fit/features.ts";

const row = (consent: string): ManifestRow => ({
  photo: "p1.jpg",
  subject: "subject_1",
  age: 30,
  ageVerified: true,
  consent,
});

describe("planExtraction consent reference", () => {
  test("a blank consent reference is skipped, not planned", () => {
    const plan = planExtraction([{ id: "p1", bytes: 100 }], new Map([["p1", row("   ")]]), { model: "clef" });
    expect(plan.todo).toEqual([]);
    expect(plan.skipped["no consent reference"]).toEqual(["p1"]);
  });

  test("a stated consent reference is still planned", () => {
    const plan = planExtraction([{ id: "p1", bytes: 100 }], new Map([["p1", row("release-2026-001")]]), { model: "clef" });
    expect(plan.todo.map((t) => t.id)).toEqual(["p1"]);
  });
});
