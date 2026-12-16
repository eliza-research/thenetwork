import { describe, expect, test } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("sim-feedback-easygoing-down-to-earth", () => {
  test("sim-feedback-easygoing-down-to-earth", () => {
    expect(feedbackReading("she was easygoing")?.sentiment).toBe("positive"); expect(feedbackReading("down to earth all evening")?.sentiment).toBe("positive"); expect(feedbackReading("isn't easygoing")?.sentiment).toBe("negative"); expect(feedbackReading("was not very down to earth")?.sentiment).toBe("negative"); expect(feedbackReading("never easygoing")?.sentiment).toBe("negative");
    expect(feedbackReading("great fun")?.sentiment).toBe("positive"); expect(feedbackReading("easygoingly dressed")?.sentiment).toBe("neutral"); expect(feedbackReading("it was fine")?.sentiment).toBe("neutral");
    expect(feedbackReading("not so easygoing")?.sentiment).toBe("negative");
    expect(feedbackReading("hardly down to earth")?.sentiment).toBe("negative");
    expect(feedbackReading("barely easygoing")?.sentiment).toBe("negative");
  });
});
