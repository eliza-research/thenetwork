import { describe, expect, test } from "vitest";
import {
  checkCodeExchange,
  FINISH_SIGNUP_REDIRECT_URI,
  MemoryOAuthStore,
  type AuthCode,
  type AuthRequest,
  type Grant,
  type Token,
} from "./store.ts";

function makeGrant(over: Partial<Grant> = {}): Grant {
  return {
    id: "grant_1",
    clientId: "client_1",
    app: "love",
    phoneKey: "pk_1",
    personId: "person_1",
    scopes: ["profile:read", "profile:write"],
    resource: "https://slop.date/mcp",
    createdAt: 1_000,
    expiresAt: 100_000,
    revokedAt: null,
    ...over,
  };
}

function makeToken(kind: "access" | "refresh", over: Partial<Token> = {}): Token {
  return {
    hash: `hash_${kind}`,
    kind,
    grantId: "grant_1",
    clientId: "client_1",
    app: "love",
    resource: "https://slop.date/mcp",
    scopes: ["profile:read", "profile:write"],
    createdAt: 2_000,
    expiresAt: 50_000,
    revokedAt: null,
    rotatedAt: null,
    ...over,
  };
}

describe("MemoryOAuthStore hardening", () => {
  test("checkCodeExchange rejects mismatched token pair metadata or duplicate token kinds", () => {
    const grant = makeGrant();
    const code: AuthCode = {
      hash: "code_1",
      grantId: grant.id,
      clientId: grant.clientId,
      redirectUri: "https://client.example/cb",
      codeChallenge: "chal",
      resource: grant.resource,
      scopes: grant.scopes,
      createdAt: 1_000,
      expiresAt: 10_000,
      usedAt: null,
    };
    const base = {
      code,
      grant,
      audit: { kind: "token_issued" as const, clientId: grant.clientId, grantId: grant.id, app: grant.app, detail: null },
      now: () => 2_000,
    };

    // Wrong app on refresh token
    expect(
      checkCodeExchange(
        { ...base, tokens: [makeToken("access"), makeToken("refresh", { app: "career" })] },
        code,
        grant,
        2_000,
      ),
    ).toBe("CodeNotCommitted");

    // Two access tokens instead of access + refresh pair
    expect(
      checkCodeExchange(
        { ...base, tokens: [makeToken("access", { hash: "a1" }), makeToken("access", { hash: "a2" })] },
        code,
        grant,
        2_000,
      ),
    ).toBe("CodeNotCommitted");

    // Valid pair succeeds
    expect(
      checkCodeExchange(
        { ...base, tokens: [makeToken("access"), makeToken("refresh")] },
        code,
        grant,
        2_000,
      ),
    ).toBe("CodePairCommitted");
  });

  test("advanceAuthRequest clones handoff so external mutations do not corrupt stored state", async () => {
    const store = new MemoryOAuthStore();
    const req: AuthRequest = {
      id: "req_1",
      browserHash: "bh_1",
      clientId: "client_1",
      app: "love",
      redirectUri: "https://client.example/cb",
      state: "st",
      codeChallenge: "chal",
      scopes: ["profile:read"],
      resource: "https://slop.date/mcp",
      e164: "+12125550100",
      personId: null,
      step: "code",
      createdAt: 1_000,
      expiresAt: 10_000,
    };
    await store.putAuthRequest(req);
    const handoff = { step: "Start" } as unknown as NonNullable<AuthRequest["handoff"]>;
    const ok = await store.advanceAuthRequest(req, { e164: req.e164, personId: null, step: "consent", handoff }, () => 2_000);
    expect(ok).toBe(true);
    (handoff as unknown as Record<string, unknown>).step = "Mutated";
    const stored = await store.getAuthRequest("req_1");
    expect((stored?.handoff as unknown as Record<string, unknown>).step).toBe("Start");
  });

  test("revokeGrant and forgetPerson purge bound signupDrafts and finish-signup step-up requests", async () => {
    const store = new MemoryOAuthStore();
    const g1 = makeGrant({ id: "grant_revoke" });
    await store.putGrant(g1);
    await store.putSignupDraft({ grantId: g1.id, app: "love", phoneKey: g1.phoneKey, fields: { firstName: "Ada" }, expiresAt: 50_000 }, 2_000);
    await store.putAuthRequest({
      id: "stepup_revoke",
      browserHash: "",
      clientId: g1.clientId,
      app: "love",
      redirectUri: FINISH_SIGNUP_REDIRECT_URI,
      state: null,
      codeChallenge: g1.id,
      scopes: g1.scopes,
      resource: g1.resource,
      e164: null,
      personId: null,
      step: "phone",
      createdAt: 2_000,
      expiresAt: 50_000,
    });
    expect(await store.revokeGrant(g1.id, 3_000)).toBe(true);
    expect(store.signupDrafts.has(g1.id)).toBe(false);
    expect(await store.getAuthRequest("stepup_revoke")).toBeUndefined();

    // forgetPerson also removes bound finish-signup requests even when request.personId is null
    const g2 = makeGrant({ id: "grant_forget", personId: "person_forget" });
    await store.putGrant(g2);
    await store.putAuthRequest({
      id: "stepup_forget",
      browserHash: "",
      clientId: g2.clientId,
      app: "love",
      redirectUri: FINISH_SIGNUP_REDIRECT_URI,
      state: null,
      codeChallenge: g2.id,
      scopes: g2.scopes,
      resource: g2.resource,
      e164: null,
      personId: null,
      step: "phone",
      createdAt: 2_000,
      expiresAt: 50_000,
    });
    const removed = await store.forgetPerson("person_forget");
    expect(removed).toHaveLength(1);
    expect(await store.getAuthRequest("stepup_forget")).toBeUndefined();
  });

  test("hit rejects non-positive/non-finite windowMs and isolates buckets when windowMs changes", async () => {
    const store = new MemoryOAuthStore();
    await expect(store.hit("k", 0, 1_000)).rejects.toThrow(RangeError);
    await expect(store.hit("k", -500, 1_000)).rejects.toThrow(RangeError);
    await expect(store.hit("k", Number.NaN, 1_000)).rejects.toThrow(RangeError);
    expect(await store.hit("k", 1_000, 0)).toBe(1);
    expect(await store.hit("k", 5_000, 0)).toBe(1);
  });
});
