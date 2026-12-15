import { describe, expect, test } from "vitest";
import { readBackFacts } from "../src/packs/dating/onboard.ts";

describe("eng-readback-duplicate-seeks", () => {
  test("eng-readback-duplicate-seeks", () => {
    const p = { minor: false, declined: false, seeks: { value: ["woman", "woman", "woman"], confidence: 1 }, interests: [], activities: [], dealbreakers: [] } as never;
    expect(readBackFacts(p)).toEqual([{ field: "seeks", text: "looking for women" }]);
    const all = { minor: false, declined: false, seeks: { value: ["woman", "man", "nonbinary"], confidence: 1 }, interests: [], activities: [], dealbreakers: [] } as never;
    expect(readBackFacts(all)).toEqual([{ field: "seeks", text: "looking for people of any gender" }]);
  });
});
