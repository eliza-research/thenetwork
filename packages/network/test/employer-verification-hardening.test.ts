import { describe, expect, test } from "vitest";
import type { SQL } from "@thenetwork/core/runtime/postgres";
import {
  companyMatchesWorkEmailDomain,
  EmployerEmailVerifier,
  parseWorkEmail,
} from "../service/employer-verification.ts";

describe("employer-verification hardening", () => {
  test("prevents domain-named companies from matching concatenated lookalike domains", () => {
    expect(companyMatchesWorkEmailDomain("Acme.example", "acmeexample.test")).toEqual({
      ok: false,
      reason: "company_domain_mismatch",
    });
    expect(companyMatchesWorkEmailDomain("Acme.example", "acmeexample.test", "acmeexample.test")).toEqual({
      ok: false,
      reason: "company_domain_mismatch",
    });
    expect(companyMatchesWorkEmailDomain("stripe.com", "stripecom.xyz")).toEqual({
      ok: false,
      reason: "company_domain_mismatch",
    });
    expect(companyMatchesWorkEmailDomain("stripe.com", "stripe.com")).toEqual({
      ok: true,
      matchedDomain: "stripe.com",
    });
    expect(companyMatchesWorkEmailDomain("stripe.com", "eng.stripe.com")).toEqual({
      ok: true,
      matchedDomain: "stripe.com",
    });
    expect(companyMatchesWorkEmailDomain("gmail.com", "gmail.com")).toEqual({
      ok: false,
      reason: "free_email_domain",
    });
    expect(companyMatchesWorkEmailDomain("co", "co.uk")).toEqual({
      ok: false,
      reason: "company_domain_mismatch",
    });
  });

  test("parseWorkEmail requires strict DNS hostnames without URL schemes, paths, ports, or trailing dots", () => {
    expect(parseWorkEmail("alice@https://acme.com")).toBeUndefined();
    expect(parseWorkEmail("alice@acme.com/path?x=1")).toBeUndefined();
    expect(parseWorkEmail("alice@acme.com:443")).toBeUndefined();
    expect(parseWorkEmail("alice@acme.com.")).toBeUndefined();
    expect(parseWorkEmail("alice@www.acme.com")).toEqual({
      email: "alice@www.acme.com",
      local: "alice",
      domain: "www.acme.com",
    });
    expect(parseWorkEmail("Alice@Acme.com")).toEqual({
      email: "alice@acme.com",
      local: "alice",
      domain: "acme.com",
    });
  });

  test("validates constructor bounds and consumes sibling open challenges on confirm to prevent replay", async () => {
    expect(() => new EmployerEmailVerifier({ hashKey: "k", now: () => 1, ttlMs: Number.NaN })).toThrow(RangeError);
    expect(() => new EmployerEmailVerifier({ hashKey: "k", now: () => 1, maxAttempts: 0 })).toThrow(RangeError);
    expect(() => new EmployerEmailVerifier({ hashKey: "k", now: () => 1, hourlyLimit: -1 })).toThrow(RangeError);

    let now = 1_800_000_000_000;
    const codes = ["123456", "234567"];
    const rows: Array<{
      id: string;
      company: string;
      company_domain: string;
      email_domain: string;
      code_hash: string;
      attempts: number;
      expires_at: Date;
      consumed_at: Date | null;
    }> = [];
    const grants: string[] = [];

    const verifier = new EmployerEmailVerifier({
      hashKey: "test-hash-key",
      now: () => now,
      generateCode: () => codes.shift()!,
      transport: { send: async () => ({ ok: true }) },
    });

    const tx = Object.assign(
      async (strings: TemplateStringsArray, ...vals: unknown[]) => {
        const q = strings.join("?").trim().replace(/\s+/g, " ");
        if (q.startsWith("select count")) return [{ n: rows.length }];
        if (q.startsWith("update network.employer_email_verifications set consumed_at = ? where app_id = ? and member_id = ? and email_hash = ? and consumed_at is null and id <>")) {
          const skipId = vals[vals.length - 1];
          for (const r of rows) {
            if (r.consumed_at === null && r.id !== skipId) r.consumed_at = vals[0] as Date;
          }
          return [];
        }
        if (q.startsWith("update network.employer_email_verifications set consumed_at = ? where app_id = ? and member_id = ?")) {
          for (const r of rows) {
            if (r.consumed_at === null) r.consumed_at = vals[0] as Date;
          }
          return [];
        }
        if (q.startsWith("insert into network.employer_email_verifications")) {
          const [, id, , company, company_domain, , email_domain, code_hash, , expires_at] = vals;
          rows.push({
            id: id as string,
            company: company as string,
            company_domain: company_domain as string,
            email_domain: email_domain as string,
            code_hash: code_hash as string,
            attempts: 0,
            expires_at: expires_at as Date,
            consumed_at: null,
          });
          return [];
        }
        if (q.startsWith("select id::text as id")) {
          return rows.filter(r => r.consumed_at === null).slice(-1);
        }
        if (q.startsWith("update network.employer_email_verifications set consumed_at = ?, verified_at = ?")) {
          const id = vals[vals.length - 1];
          const row = rows.find(r => r.id === id && r.consumed_at === null);
          if (!row) return [];
          row.consumed_at = vals[0] as Date;
          return [{ id: row.id }];
        }
        if (q.startsWith("delete from network.facets")) return [];
        if (q.startsWith("insert into network.facets")) {
          grants.push(String(vals[3]));
          return [];
        }
        throw new Error(`unexpected SQL: ${q}`);
      },
      { array: (x: unknown[]) => x },
    ) as unknown as SQL;

    // Simulate two concurrent starts creating two open challenges
    const input = { app: "career" as const, memberId: "m1", company: "Acme Inc", email: "hr@acme.example" };
    await verifier.start(tx, input);
    now += 10;
    const second = await verifier.start(tx, input);
    expect(second.ok).toBe(true);
    // Re-open the first row to emulate concurrent insert interleaving
    rows[0]!.consumed_at = null;
    expect(rows.filter(r => r.consumed_at === null)).toHaveLength(2);

    const firstConfirm = await verifier.confirm(tx, { ...input, code: "234567" });
    expect(firstConfirm.ok).toBe(true);
    expect(rows.filter(r => r.consumed_at === null)).toHaveLength(0);

    // Replaying the superseded OTP must fail closed
    const replay = await verifier.confirm(tx, { ...input, code: "123456" });
    expect(replay).toEqual({ ok: false, error: "no_pending_challenge" });
    expect(grants).toHaveLength(1);
  });
});
