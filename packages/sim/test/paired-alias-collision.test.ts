import { describe, expect, test } from "vitest";
import { idsSalted } from "../src/paired.ts";

describe("idsSalted alias collisions", () => {
  test("an alias that equals an existing context key does not merge the two fields", () => {
    // With salt 1 the alias generated for "alice" is "mw8mo6b"; a context
    // that already carries that key must keep both fields through the
    // relabel round trip.
    const ctx = {
      snapshot: { members: [{ id: "alice" }] },
      alice: "member field",
      mw8mo6b: "unrelated field",
    };
    const seen: string[] = [];
    const wrapped = idsSalted(
      {
        name: "echo",
        propose(c: typeof ctx) {
          seen.push(...Object.keys(c));
          return c;
        },
      },
      1,
    );
    const out = wrapped.propose(ctx);
    expect(out.alice).toBe("member field");
    expect(out.mw8mo6b).toBe("unrelated field");
    // Inside propose the member id was salted, not passed through.
    expect(seen).not.toContain("alice");
  });

  test("member ids still round-trip when nothing collides", () => {
    const ctx = { snapshot: { members: [{ id: "alice" }, { id: "bob" }] }, note: "alice and bob" };
    const wrapped = idsSalted({ name: "echo", propose: (c: typeof ctx) => c }, 7);
    expect(wrapped.propose(ctx)).toEqual(ctx);
  });
});
