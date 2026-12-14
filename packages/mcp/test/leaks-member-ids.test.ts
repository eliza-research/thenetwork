import { describe, expect, test } from "vitest";
import { INTERNAL_ID, outputLeaks, passesOutputGate } from "../src/leaks.ts";

// Live member ids are `<app>_<uuid>` (packages/network/service/service.ts join paths:
// ntwrk/slop/peon/friends), the MCP profile-submit row id is `agent_<uuid>`, and a
// staff-created venue id is `venue-<12 hex>`. Those are internal identifiers like the
// mem_/plan_/grant_ ids the output gate already withholds: a summary naming one must
// be withheld whole, never shown to an assistant. The uuid below has hex letters in
// every group, so the phone pattern does not incidentally catch it.
describe("output leak gate: app-prefixed member ids", () => {
  test("blocks ntwrk/slop/peon/friends/agent uuid ids and venue ids", () => {
    const uuid = "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d";
    for (const id of [
      `ntwrk_${uuid}`,
      `slop_${uuid}`,
      `peon_${uuid}`,
      `friends_${uuid}`,
      `agent_${uuid}`,
      "venue-9b1deb4d3b7d",
    ]) {
      const msg = `Reference ${id} is pending.`;
      expect(INTERNAL_ID.test(msg), id).toBe(true);
      expect(passesOutputGate(msg), id).toBe(false);
      expect(outputLeaks(msg), id).toContain("internal_id");
    }
  });

  test("ordinary app prose stays clean", () => {
    expect(passesOutputGate("My friends_help group meets on Saturday.")).toBe(true);
    expect(passesOutputGate("The slop_date plan is set for Saturday.")).toBe(true);
    expect(passesOutputGate("Coffee meetup Saturday at 11 AM in Mission.")).toBe(true);
  });
});
