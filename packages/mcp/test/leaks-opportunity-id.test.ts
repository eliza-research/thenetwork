import { describe, expect, test } from "vitest";
import { INTERNAL_ID, outputLeaks, passesOutputGate } from "@thenetwork/core/model-output";

// Opportunity ids are minted as `nw-<seed>-<seq>` and scoped per app/city
// (`slop.nw-1-4`, `ntwrk.sf.nw-1-1`) in packages/network/src/network.ts. The
// calendar leak check already treats that shape as an internal id; the MCP
// output gate must withhold a summary naming one too.
describe("output leak gate: opportunity ids", () => {
  test("blocks bare and scoped opportunity ids", () => {
    for (const id of ["nw-1-4", "slop.nw-1-4", "ntwrk.sf.nw-1-1", "friends.miami.nw-42-17"]) {
      const msg = `Reference ${id} is pending.`;
      expect(INTERNAL_ID.test(msg), id).toBe(true);
      expect(passesOutputGate(msg), id).toBe(false);
      expect(outputLeaks(msg), id).toContain("internal_id");
    }
  });

  test("ordinary prose stays clean", () => {
    expect(passesOutputGate("Head northwest on Saturday at 2 PM.")).toBe(true);
    expect(passesOutputGate("The new meetup is booked for Saturday.")).toBe(true);
  });
});
