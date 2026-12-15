import { describe, expect, test } from "vitest";
import { screenSnapshot } from "../src/judgeScreen.ts";

describe("eng-screen-snapshot-member-alias", () => {
  test("eng-screen-snapshot-member-alias", () => {
    const input = { members: [{ id: "phone:ada", age: 30 }, { id: "ada", age: 31 }, { id: "phone:grace", age: 32 }], facets: [], intents: [], presence: [], edges: [] };
    const w = { canonical: (id: string) => id.replace(/^phone:/, ""), now: 1000, input } as never;
    expect(screenSnapshot(w).members.map(m => [m.id, m.age])).toEqual([["ada", 31], ["grace", 32]]);
  });
});
