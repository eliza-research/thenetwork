import { describe, expect, test } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("sim-feedback-gracious-good-company", () => {
  test("sim-feedback-gracious-good-company", () => {
    expect(feedbackReading("she was gracious")?.sentiment).toBe("positive"); expect(feedbackReading("good company all evening")?.sentiment).toBe("positive");
    expect(feedbackReading("great fun")?.sentiment).toBe("positive"); expect(feedbackReading("it was fine")?.sentiment).toBe("neutral");
    expect(feedbackReading("she was not good company")?.sentiment).toBe("negative");
    expect(feedbackReading("he wasn’t gracious at all")?.sentiment).toBe("negative");
    expect(feedbackReading("not gracious, sadly")?.sentiment).toBe("negative");
  });
});
