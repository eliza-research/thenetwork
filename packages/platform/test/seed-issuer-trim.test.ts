import { describe, expect, test } from "vitest";
import { SeedInvitations } from "../src/seed-invitations.ts";
describe("SeedInvitations issuer trimming", () => {
  test("padded and clean issuer ids derive the same batch", async () => {
    const now = Date.UTC(2026, 11, 13);
    const issue = async (issuerId: string) => {
      const service = new SeedInvitations("test-secret-for-seed-issuer-trim", () => now);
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
      const out = await service.issue(tx as never, {
        app: "ntwrk" as never, issuerId, requestId: "req1",
        entries: [{ e164: "+12125550144", homeCity: "nyc", vouchNote: "known builder" }],
      });
      return { out, calls };
    };
    const padded = await issue(" iss1 ");
    const clean = await issue("iss1");
    expect(padded.out.kind).toBe("issued");
    expect(clean.out.kind).toBe("issued");
    if (padded.out.kind === "issued" && clean.out.kind === "issued") {
      expect(padded.out.batchId).toBe(clean.out.batchId);
    }
    expect(padded.calls[0]?.[2]).toBe("iss1");
  });
});
