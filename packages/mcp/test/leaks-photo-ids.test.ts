import { describe, expect, test } from "vitest";
import { INTERNAL_ID, outputLeaks, passesOutputGate } from "@thenetwork/core/model-output";

// Photo and photo-relay record ids (packages/platform/src/photos.ts, photo-relay.ts) are
// internal identifiers like the member/plan/grant ids the output gate already withholds:
// a summary naming one must be withheld whole, never shown to an assistant.
describe("output leak gate: photo-relay internal ids", () => {
  test("blocks photo, draft, offer, item, consent and review ids", () => {
    for (const id of [
      "ph_0123456789abcdef01234567",
      "pri_0123456789abcdef0123456789abcdef",
      "pof_offer1234",
      "pdr_draft1234",
      "pcn_consent1234",
      "prc_consent5678",
      "prv_review1234",
    ]) {
      const msg = `Reference ${id} is pending.`;
      expect(INTERNAL_ID.test(msg), id).toBe(true);
      expect(passesOutputGate(msg), id).toBe(false);
      expect(outputLeaks(msg), id).toContain("internal_id");
    }
  });

  test("ordinary photo prose stays clean", () => {
    expect(passesOutputGate("Your photo is ready to share on Saturday.")).toBe(true);
    expect(passesOutputGate("The photo review finished this morning.")).toBe(true);
  });
});
