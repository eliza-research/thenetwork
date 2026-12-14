import { describe, expect, test } from "vitest";
import { slopJudge } from "../src/packs/dating/judge.ts";

describe("eng-slop-judge-same-participant", () => {
  test("eng-slop-judge-same-participant", () => {
    const gate = slopJudge({} as never).hardGate!;
    expect(gate({} as never, { participants: ["a", "a"], category: "romance" } as never)).toBe("not_one_to_one");
    expect(gate({ input: { members: [], facets: [], intents: [], presence: [], edges: [], now: 0 } } as never, { participants: ["a", "b"], category: "romance" } as never)).toBe("underage");
  });
});
