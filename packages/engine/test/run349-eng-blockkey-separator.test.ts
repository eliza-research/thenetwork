import { describe, expect, test } from "vitest";
import { blockKey } from "../src/match/profile.ts";

describe("eng-blockkey-separator", () => {
  test("eng-blockkey-separator", () => {
    expect(blockKey("Hire" as never, "Offering\u0000x" as never, "nyc" as never)).not.toBe(blockKey("Hire\u0000Offering" as never, "x" as never, "nyc" as never));
    expect(blockKey("Hire" as never, "Offering" as never, "nyc" as never)).toBe(blockKey("Hire" as never, "Offering" as never, "nyc" as never));
  });
});
