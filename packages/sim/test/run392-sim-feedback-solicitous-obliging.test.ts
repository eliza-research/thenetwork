import { describe, expect, test } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("sim-feedback-solicitous-obliging", () => {
  test("sim-feedback-solicitous-obliging", () => {
    expect(feedbackReading("she was solicitous")?.sentiment).toBe("positive"); expect(feedbackReading("obliging all evening")?.again).toBe(true); expect(feedbackReading("wasn't solicitous")?.sentiment).toBe("negative"); expect(feedbackReading("not very obliging")?.sentiment).toBe("negative");
    expect(feedbackReading("great fun")?.sentiment).toBe("positive"); expect(feedbackReading("solicitously dressed")?.sentiment).toBe("neutral"); expect(feedbackReading("it was fine")?.sentiment).toBe("neutral");
  });
});
