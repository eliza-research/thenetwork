import { describe, expect, test } from "vitest";
import { idsSalted } from "../src/paired.ts";

describe("idsSalted duplicate member listings", () => {
  test("a duplicated member keeps one alias and maps back to itself", () => {
    let seen: string[] = [];
    const proposer = {
      name: "probe",
      propose(ctx: { snapshot: { members: readonly { id: string }[] } }) {
        seen = ctx.snapshot.members.map((m) => m.id);
        return { picked: ctx.snapshot.members[0]!.id };
      },
    };
    const salted = idsSalted(proposer, 7);
    const out = salted.propose({
      snapshot: { members: [{ id: "m1" }, { id: "m1" }, { id: "m2" }] },
    });
    expect(seen[0]).toBe(seen[1]);
    expect(seen[0]).not.toBe("m1");
    expect(seen[2]).not.toBe(seen[0]);
    expect(out).toEqual({ picked: "m1" });
  });
});
