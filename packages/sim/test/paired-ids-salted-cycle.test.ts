import { expect, test } from "vitest";
import { idsSalted } from "../src/paired.ts";

test("idsSalted preserves shared and cyclic references while relabelling ids", () => {
  const shared = { owner: "member-a" };
  const ctx: any = {
    snapshot: { members: [{ id: "member-a" }] },
    first: shared,
    second: shared,
  };
  ctx.self = ctx;

  let seenByProposer: any;
  const salted = idsSalted(
    {
      name: "fixture",
      propose(received: any) {
        seenByProposer = received;
        const out: any = { owner: received.first.owner };
        out.self = out;
        return out;
      },
    },
    7,
  );

  const out: any = salted.propose(ctx);
  // The proposer saw one shared object (not two copies), a cycle that
  // resolves to itself, and an alias rather than the real member id.
  expect(seenByProposer.first).toBe(seenByProposer.second);
  expect(seenByProposer.self).toBe(seenByProposer);
  expect(seenByProposer.first.owner).not.toBe("member-a");
  // The result is relabelled back, with its cycle intact.
  expect(out.owner).toBe("member-a");
  expect(out.self).toBe(out);
});
