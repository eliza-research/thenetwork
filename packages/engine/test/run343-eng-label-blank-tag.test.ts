import { describe, expect, test } from "vitest";
import { label } from "../src/genkit.ts";

describe("eng-label-blank-tag", () => {
  test("eng-label-blank-tag", () => {
    expect(label({ scope: "shareable", tags: [" ", "chess"], value: "plays chess" } as never)).toBe("chess");
    expect(label({ scope: "shareable", tags: [], value: "  " } as never)).toBeUndefined();
    expect(label({ scope: "shareable", tags: [], value: "trail running, weekly" } as never)).toBe("trail running");
    expect(label({ scope: "agent_private", tags: ["chess"], value: "x" } as never)).toBeUndefined();
    expect(label({ scope: "shareable", tags: ["\u200B"], value: "Lisbon" } as never)).toBe("Lisbon");
    expect(label({ scope: "shareable", tags: [], value: "\u200B\uFEFF" } as never)).toBeUndefined();
  });
});
