import { describe, expect, test } from "vitest";
import { SeedInvitations } from "../src/seed-invitations.ts";
describe("SeedInvitations request trimming", () => {
  test("padded request id and home city derive the same batch", async () => {
    const now = Date.UTC(2026, 11, 13);
    const issue = async (requestId: string, homeCity: string) => {
      const service = new SeedInvitations("test-secret-for-seed-request-trim", () => now);
      const calls: unknown[][] = [];
      const tx = Object.assign(
        ((_strings: TemplateStringsArray, ...values: unknown[]) => {
          calls.push(values);
          if (calls.length === 1) {
            return Promise.resolve([{
              issuer_id: values[2], body_hash: values[3],
              issued_at: new Date(now), expires_at: new Date(now + 86_400_000),
            }]);
          }
          return Promise.resolve([]);
        }) as never,
        { array: (v: unknown) => v },
      );
      return service.issue(tx as never, {
        app: "ntwrk" as never, issuerId: "iss1", requestId,
        entries: [{ e164: "+12125550144", homeCity: homeCity as never, vouchNote: "known builder" }],
      });
    };
    const padded = await issue(" req1 ", " NYC ");
    const clean = await issue("req1", "nyc");
    expect(padded.kind).toBe("issued");
    expect(clean.kind).toBe("issued");
    if (padded.kind === "issued" && clean.kind === "issued") {
      expect(padded.batchId).toBe(clean.batchId);
      expect(padded.links[0]?.homeCity).toBe("nyc");
    }
  });
});
