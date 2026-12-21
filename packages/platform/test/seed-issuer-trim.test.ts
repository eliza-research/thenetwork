import { describe, expect, test } from "vitest";
import { InvitationUnavailable } from "../src/invite-links.ts";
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

  test("rejects blank secrets, non-finite/out-of-range clocks, and blank member ids", async () => {
    expect(() => new SeedInvitations("", () => 0)).toThrow();
    expect(() => new SeedInvitations("   ", () => 0)).toThrow();

    let sqlCalls = 0;
    const tx = Object.assign(
      ((_strings: TemplateStringsArray, ..._values: unknown[]) => {
        sqlCalls += 1;
        return Promise.resolve([]);
      }) as never,
      { array: (v: unknown) => v },
    );

    for (const badNow of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 8.64e15 + 1]) {
      const svc = new SeedInvitations("valid-secret", () => badNow);
      const issued = await svc.issue(tx as never, {
        app: "ntwrk" as never, issuerId: "iss1", requestId: "req1",
        entries: [{ e164: "+12125550144", homeCity: "nyc", vouchNote: "known builder" }],
      });
      expect(issued).toEqual({ kind: "unavailable" });
      expect(await svc.decline(tx as never, { app: "ntwrk" as never, e164: "+12125550144" })).toBe(0);
    }

    const nearMaxSvc = new SeedInvitations("valid-secret", () => 8.64e15);
    expect(await nearMaxSvc.issue(tx as never, {
      app: "ntwrk" as never, issuerId: "iss1", requestId: "req1",
      entries: [{ e164: "+12125550144", homeCity: "nyc", vouchNote: "known builder" }],
    })).toEqual({ kind: "unavailable" });

    const validSvc = new SeedInvitations("valid-secret", () => Date.UTC(2026, 11, 13));
    await expect(validSvc.consume(tx as never, {
      app: "ntwrk" as never,
      referral: { kind: "seed", tokenHash: "h", batchId: "b", issuerId: "i", homeCity: "nyc" },
      e164: "+12125550144",
      memberId: "   ",
    })).rejects.toBeInstanceOf(InvitationUnavailable);
    expect(sqlCalls).toBe(0);
  });
});
