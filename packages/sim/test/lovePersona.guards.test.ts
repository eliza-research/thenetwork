import { describe, expect, it } from "vitest";
import type { LoveCity } from "../src/apps/love/geo.ts";
import {
  generateLovePersonas,
  templateBio,
  zipIn,
} from "../src/apps/love/persona.ts";

describe("love persona generation and helper guards", () => {
  it("deduplicates cities and rejects unknown/empty cities and invalid counts or shares", () => {
    const deduped = generateLovePersonas({
      seed: 7,
      perCity: 4,
      cities: ["nyc", "nyc", "sf"],
    });
    expect(deduped).toHaveLength(8);
    expect(new Set(deduped.map(p => p.id)).size).toBe(8);

    expect(() => generateLovePersonas({ seed: 1, cities: [] })).toThrow(RangeError);
    expect(() =>
      generateLovePersonas({ seed: 1, cities: ["atlantis" as LoveCity] }),
    ).toThrow(RangeError);
    expect(() => generateLovePersonas({ seed: 1, perCity: 0 })).toThrow(RangeError);
    expect(() => generateLovePersonas({ seed: 1, weeks: 0 })).toThrow(RangeError);
    expect(() => generateLovePersonas({ seed: 1, minorShare: 1.5 })).toThrow(RangeError);
    expect(() =>
      generateLovePersonas({
        seed: 1,
        perCity: 10,
        minorShare: 0.6,
        adversaryShares: { romance_scammer: 0.5 },
      }),
    ).toThrow(RangeError);
    expect(() =>
      generateLovePersonas({
        seed: 1,
        perCity: 4,
        richnessMix: { minimal: 0, light: 0, medium: 0, rich: 0, very_rich: 0 },
      }),
    ).toThrow(RangeError);
  });

  it("handles empty activities in templateBio and prototype keys in zipIn without crashing or leaking Object.prototype", () => {
    expect(templateBio("Ada Lovelace", "engineer", "SoHo", ["chess"], [])).toContain(
      "Ideal first date: coffee.",
    );

    const [persona] = generateLovePersonas({ seed: 3, perCity: 2, cities: ["nyc"] });
    expect(zipIn(persona!, "toString" as unknown as LoveCity)).toBe("");
    expect(zipIn(persona!, "sf")).toBe("94103");
  });
});
