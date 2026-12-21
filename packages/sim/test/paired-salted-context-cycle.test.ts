import { describe, expect, test } from "vitest";
import { idsSalted } from "../src/paired.ts";

describe("idsSalted", () => {
  test("shared and circular references in the context keep their shape", () => {
    const shared = { owner: "member-a" };
    const ctx: {
      snapshot: { members: { id: string }[] };
      first: typeof shared;
      second: typeof shared;
      self?: unknown;
    } = { snapshot: { members: [{ id: "member-a" }] }, first: shared, second: shared };
    ctx.self = ctx;
    let seen: typeof ctx | undefined;
    const mechanism = {
      name: "probe",
      propose(c: typeof ctx) {
        seen = c;
        return { owner: c.first.owner, self: c.self === c, shared: c.first === c.second };
      },
    };
    const out = idsSalted(mechanism, 7).propose(ctx);
    expect(seen?.self).toBe(seen);
    expect(seen?.first).toBe(seen?.second);
    expect(seen?.first.owner).not.toBe("member-a");
    expect(out).toEqual({ owner: "member-a", self: true, shared: true });
  });
});
