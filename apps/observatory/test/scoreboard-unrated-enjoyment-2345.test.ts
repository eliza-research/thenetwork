import { describe, expect, test } from "vitest";
import { scoreboard } from "../src/scoring.ts";

const opp = (enjoyment: Record<string, number>) => ({
  id: "o", kind: "intro", source: "player", generator: "g", city: "nyc", objective: "",
  score: 0, explanations: {}, exploration: false, participants: [], alternates: [],
  state: "COMPLETED", status: {}, enjoyment, createdAt: 0, updatedAt: 0,
});

describe("scoreboard mean enjoyment", () => {
  test("a held meeting nobody rated is not a 0% enjoyment meeting", () => {
    const [line] = scoreboard([opp({ a: 1 }), opp({})] as never);
    expect(line).toMatchObject({ meetings: 2, meanEnjoyment: 1 });
  });

  test("rated meetings still average as before", () => {
    const [line] = scoreboard([opp({ a: 1 }), opp({ a: 0 })] as never);
    expect(line).toMatchObject({ meetings: 2, meanEnjoyment: 0.5 });
  });
});
