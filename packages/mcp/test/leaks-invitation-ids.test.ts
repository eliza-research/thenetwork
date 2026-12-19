import { describe, expect, test } from "vitest";
import { INTERNAL_ID, outputLeaks, passesOutputGate } from "@thenetwork/core/model-output";

// Invitation, seed-batch, ban and home-help record ids are internal identifiers
// like the member/plan/grant ids the gate already withholds: a summary naming
// one must be withheld whole, never shown to an assistant.
describe("output leak gate: invitation, ban and home-help record ids", () => {
  test("withholds summaries naming those record ids", () => {
    const ids = [
      // member invitation review (platform/src/invite-links.ts)
      `mir_${"a".repeat(32)}`,
      // expected-invitation confirmation challenge (network/service/expected-invitation-store.ts)
      `mit_${"b".repeat(32)}`,
      // seed invitation batch (platform/src/seed-invitations.ts)
      `sib_${"c".repeat(64)}`,
      // ban record (network/service/service.ts)
      "ban_123e4567-e89b-42d3-a456-426614174000",
      // home-help plan display code (network/service/bounded-home-help-consent-command.ts)
      `hh_${"d".repeat(32)}`,
    ];
    for (const id of ids) {
      const summary = `Reference ${id} is pending.`;
      expect(INTERNAL_ID.test(summary), id).toBe(true);
      expect(passesOutputGate(summary), id).toBe(false);
      expect(outputLeaks(summary), id).toContain("internal_id");
    }
  });

  test("ordinary invitation and home-help prose stays clean", () => {
    for (const summary of [
      "Your invitation is being reviewed and should be ready soon.",
      "The home help visit is confirmed for Saturday morning.",
      "A seed invitation batch was sent to the new members.",
    ]) {
      expect(passesOutputGate(summary), summary).toBe(true);
      expect(outputLeaks(summary), summary).toEqual([]);
    }
  });
});
