import { describe, expect, test } from "vitest";
import { sanitizeArrivalCue } from "../src/meetup-coord.ts";

describe("sanitizeArrivalCue strips accented last names", () => {
  test("names beginning or ending with an accented letter are removed", () => {
    expect(sanitizeArrivalCue("by the door, José", ["José"])).toBe("by the door,");
    expect(sanitizeArrivalCue("by the bar Öztürk", ["Öztürk"])).toBe("by the bar");
    expect(sanitizeArrivalCue("by the door Émile", ["Émile"])).toBe("by the door");
    expect(sanitizeArrivalCue("by the door José", ["José"])).toBe("by the door"); // decomposed e + combining acute in the cue text
  });

  test("plain names still strip and longer names are not carved up", () => {
    expect(sanitizeArrivalCue("wearing a red jacket, Smith", ["Smith"])).toBe("wearing a red jacket,");
    expect(sanitizeArrivalCue("by the door Joséson", ["José"])).toBe("by the door Joséson");
    expect(sanitizeArrivalCue("by the door Smithson", ["Smith"])).toBe("by the door Smithson");
  });
});
