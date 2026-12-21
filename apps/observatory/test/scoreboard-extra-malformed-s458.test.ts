import { describe, expect, it } from "vitest";
import { scoreboard } from "../src/scoring.ts";

describe("scoreboard with malformed extra points", () => {
  it("a NaN or infinite extra tally reads as no extra points", () => {
    expect(scoreboard([], { player: Number.NaN })[0]).toMatchObject({ points: 0, perProposal: 0 });
    expect(scoreboard([], { player: Number.POSITIVE_INFINITY })[0]).toMatchObject({ points: 0, perProposal: 0 });
  });
  it("a real extra tally still counts, penalty included", () => {
    expect(scoreboard([], { player: -25 })[0]).toMatchObject({ points: -25 });
  });
});
