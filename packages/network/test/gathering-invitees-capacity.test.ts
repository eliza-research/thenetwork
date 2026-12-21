import { describe, expect, test, vi } from "vitest";
import { eligibleGatheringInvitees } from "../service/monthly-gathering-priority.ts";

describe("eligibleGatheringInvitees capacity", () => {
  test("a NaN, fractional, or zero capacity invites nobody and never queries", async () => {
    const tx = vi.fn(() => {
      throw new Error("tx must not be queried");
    });
    for (const capacity of [Number.NaN, 1.5, 0, -3]) {
      await expect(eligibleGatheringInvitees(
        tx as never, {} as never, { id: "ntwrk" } as never,
        { id: "gathering-1", revision: 1 } as never, ["member-1"], capacity, 0,
      )).resolves.toEqual([]);
    }
    expect(tx).not.toHaveBeenCalled();
  });
});
