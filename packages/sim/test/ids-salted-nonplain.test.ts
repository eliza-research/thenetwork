import { describe, expect, test } from "vitest";
import { idsSalted } from "../src/paired.ts";

class Box {
  constructor(readonly memberId: string) {}
}

describe("idsSalted non-plain objects", () => {
  test("an id inside a class instance is aliased, and restored on the way back", () => {
    let seen: Box | undefined;
    const proposer = {
      name: "p",
      propose(ctx: { snapshot: { members: readonly { id: string }[] }; box: Box }) {
        seen = ctx.box;
        return { chosen: ctx.box.memberId };
      },
    };
    const salted = idsSalted(proposer as never, 7) as typeof proposer;
    const out = salted.propose({ snapshot: { members: [{ id: "mem_1" }] }, box: new Box("mem_1") });
    expect(seen).toBeInstanceOf(Box);
    expect(seen?.memberId).not.toBe("mem_1");
    expect(out).toEqual({ chosen: "mem_1" });
  });
  test("plain objects and arrays are still relabelled", () => {
    const proposer = {
      name: "p",
      propose(ctx: { snapshot: { members: readonly { id: string }[] }; ids: string[] }) {
        return { ids: ctx.ids };
      },
    };
    const salted = idsSalted(proposer as never, 7) as typeof proposer;
    expect(salted.propose({ snapshot: { members: [{ id: "mem_1" }] }, ids: ["mem_1"] })).toEqual({ ids: ["mem_1"] });
  });
});
