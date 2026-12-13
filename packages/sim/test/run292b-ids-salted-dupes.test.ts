import { describe, expect, test } from "vitest";
import { idsSalted } from "../src/paired.ts";

describe("idsSalted duplicate members", () => {
  test("a duplicated id is relabelled consistently both ways", () => {
    const seen: string[] = [];
    const wrapped = idsSalted({
      name: "probe",
      propose(ctx: { snapshot: { members: { id: string }[] } }) {
        seen.push(...ctx.snapshot.members.map(m => m.id));
        return ctx.snapshot.members.map(m => m.id);
      },
    }, 7);
    const out = wrapped.propose({ snapshot: { members: [{ id: "a" }, { id: "a" }, { id: "b" }] } });
    expect(seen[0]).toBe(seen[1]);
    expect(seen[0]).not.toBe("a");
    expect(out).toEqual(["a", "a", "b"]);
  });
});
