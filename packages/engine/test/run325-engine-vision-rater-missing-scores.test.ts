import { describe, expect, test } from "vitest";
import { VisionLlmAppearanceRater } from "../src/packs/dating/appearance.ts";

describe("engine-vision-rater-missing-scores", () => {
  test("engine-vision-rater-missing-scores", async () => {
    const missing = new VisionLlmAppearanceRater({ chat: async () => JSON.stringify({ confidence: 0.9 }) }); await expect(missing.rate({ age: 30 }, [{ id: "p1", url: "https://example.com/p.jpg" }])).resolves.toBeNull();
    const full = new VisionLlmAppearanceRater({ chat: async () => JSON.stringify({ face: 1, body: 0, overall: 0.5, confidence: 0.9 }) }); await expect(full.rate({ age: 30 }, [{ id: "p1", url: "https://example.com/p.jpg" }])).resolves.toMatchObject({ face: 1, overall: 0.5, confidence: 0.9 });
  });
});
