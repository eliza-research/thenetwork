import { describe, expect, it } from "vitest";
import { VisionLlmAppearanceRater } from "../src/packs/love/appearance.ts";

describe("VisionLlmAppearanceRater incomplete response rejection", () => {
  const adult = { age: 28, ageVerified: true };
  const photos = [{ id: "p1", url: "https://example.org/p1.jpg" }];

  it.each([
    ["missing score fields", JSON.stringify({ confidence: 1 })],
    ["missing overall", JSON.stringify({ face: 0.5, body: 0.2, confidence: 0.9 })],
    ["null score field", JSON.stringify({ face: null, body: 0.2, overall: 0.3, confidence: 0.9 })],
    ["string score field", JSON.stringify({ face: "0.5", body: 0.2, overall: 0.3, confidence: 0.9 })],
    ["boolean score field", JSON.stringify({ face: true, body: 0.2, overall: 0.3, confidence: 0.9 })],
  ])("returns null for %s instead of synthesizing zero ratings", async (_label, payload) => {
    const rater = new VisionLlmAppearanceRater({ chat: async () => payload });
    expect(await rater.rate(adult, photos)).toBeNull();
  });

  it("returns clamped scores when all four numeric fields are present and finite", async () => {
    const rater = new VisionLlmAppearanceRater({
      chat: async () => JSON.stringify({ face: 1.2, body: -0.5, overall: 0.8, confidence: 0.85 }),
    });
    expect(await rater.rate(adult, photos)).toEqual({
      face: 1.2,
      body: -0.5,
      overall: 0.8,
      confidence: 0.85,
      photos: 1,
      model: "vlm-vision-llm",
    });
  });
});
