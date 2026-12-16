import { describe, expect, test } from "vitest";
import { feedbackReading } from "../src/snapshot.ts";

describe("sim-feedback-kind-hearted-witty", () => {
  test("sim-feedback-kind-hearted-witty", () => {
    expect(feedbackReading("she was kind-hearted")?.sentiment).toBe("positive"); expect(feedbackReading("witty all evening")?.sentiment).toBe("positive"); expect(feedbackReading("isn't witty")?.sentiment).toBe("negative"); expect(feedbackReading("was not very kind-hearted")?.sentiment).toBe("negative");
    expect(feedbackReading("great fun")?.sentiment).toBe("positive"); expect(feedbackReading("wittily dressed")?.sentiment).toBe("neutral"); expect(feedbackReading("it was fine")?.sentiment).toBe("neutral");
  });
});
