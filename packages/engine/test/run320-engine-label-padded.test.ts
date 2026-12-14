import { describe, expect, test } from "vitest";
import { label } from "../src/genkit.ts";

describe("engine-label-padded", () => {
  test("engine-label-padded", () => {
    expect(label({ scope: "shareable", tags: ["  chess  "], value: "plays" } as never)).toBe("chess");
    expect(label({ scope: "shareable", tags: [], value: "  trail running, weekly" } as never)).toBe("trail running");
    expect(label({ scope: "shareable", tags: ["chess"], value: "plays" } as never)).toBe("chess");
  });
});
