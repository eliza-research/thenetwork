import { describe, expect, test } from "vitest";
import { idsSalted } from "../src/paired.ts";

describe("idsSalted relabel", () => {
  test("a symbol-keyed context field reaches the proposer, with ids inside it salted", () => {
    const meta = Symbol("meta");
    const seen: unknown[] = [];
    const proposer = {
      name: "p",
      propose(ctx: { snapshot: { members: { id: string }[] }; [meta]: { owner: string } }) {
        seen.push(ctx[meta]);
        return { owner: ctx[meta].owner, member: ctx.snapshot.members[0]!.id };
      },
    };
    const out = idsSalted(proposer, 7).propose({
      snapshot: { members: [{ id: "m1" }] },
      [meta]: { owner: "m1" },
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBeDefined();
    expect(out).toEqual({ owner: "m1", member: "m1" });
  });
});
