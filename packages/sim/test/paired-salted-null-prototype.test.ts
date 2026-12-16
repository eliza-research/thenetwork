import { describe, expect, it } from "vitest";
import { idsSalted } from "../src/paired.ts";

describe("idsSalted null-prototype records", () => {
  it("salts member ids held in a null-prototype dictionary", () => {
    const counts: Record<string, number> = Object.create(null);
    counts.alice = 3;
    let seen: Record<string, number> | undefined;
    const salted = idsSalted({
      name: "probe",
      propose(ctx: { snapshot: { members: { id: string }[] }; counts: Record<string, number> }) {
        seen = ctx.counts;
        return { picked: ctx.snapshot.members[0]!.id };
      },
    }, 7);
    const out = salted.propose({ snapshot: { members: [{ id: "alice" }] }, counts });
    // The proposer never sees the real id, even as a dictionary key.
    expect(Object.keys(seen!)).not.toContain("alice");
    expect(Object.values(seen!)).toEqual([3]);
    expect(Object.getPrototypeOf(seen!)).toBeNull();
    // Its answer, in alias terms, still maps back to the real member.
    expect(out).toEqual({ picked: "alice" });
    // The caller's dictionary is untouched.
    expect(counts.alice).toBe(3);
  });
});
