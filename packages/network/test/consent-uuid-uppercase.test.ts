import { describe, expect, test } from "vitest";
import { BoundedHomeHelpConsent } from "../src/bounded-home-help-consent.ts";

describe("BoundedHomeHelpConsent upper-case UUID", () => {
  test("stage accepts an upper-case plan id like the lower-case form", async () => {
    const id = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE";
    const plan = { app: "ntwrk", id: id.toLowerCase(), revision: 1, requesterId: "owner", helperIds: ["helper"] };
    const tx = (strings: TemplateStringsArray) => {
      const q = strings.join("?");
      if (q.includes("bounded_home_help_consent")) {
        return Promise.resolve([
          { recipient_id: "owner", notice_id: "n1", phase: "Pending", sent_at: null, answered_at: null },
          { recipient_id: "helper", notice_id: "n2", phase: "Pending", sent_at: null, answered_at: null },
        ]);
      }
      return Promise.resolve([{ helper_ids: ["helper"] }]);
    };
    const consent = new BoundedHomeHelpConsent(
      { currentApproval: async () => plan } as never,
      async () => true,
      () => 1,
    );
    await expect(consent.stage(tx as never, { app: "ntwrk" as never, id, revision: 1 })).resolves.toBe(true);
    await expect(consent.stage(tx as never, { app: "ntwrk" as never, id: "not-a-uuid", revision: 1 })).resolves.toBe(false);
  });
});
