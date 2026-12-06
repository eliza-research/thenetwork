// spec/backendLifecycle.md, "Story: Run one tick per worker at a time"
// spec/backendLifecycle.md, "Story: Drain work before closing the backend"
// spec/cloudSignIn.md, "Story: Use my Cloud identity to sign in to this app"
// spec/oauthGrantIssuance.md, "Story: Connect my agent after I approve access"
import { Effect } from "effect";
import { describe, expect, test } from "vitest";
import { finishBackendShutdown } from "../src/vibe/backendShutdownShell.js";
import { completeCloudSignIn } from "../src/vibe/cloudSignInShell.js";
import { issueConnectorGrant } from "../src/vibe/oauthGrantIssuanceShell.js";
import * as backendLifecycle from "../src/vibe/generated/backendLifecycle.effect.js";
import * as cloudSignIn from "../src/vibe/generated/cloudSignIn.effect.js";
import * as oauthGrantIssuance from "../src/vibe/generated/oauthGrantIssuance.effect.js";

function cancellableDelay(ms: number): { promise: Promise<void>; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settle: (() => void) | undefined;
  const promise = new Promise<void>(resolve => {
    settle = resolve;
    timer = setTimeout(resolve, ms);
  });
  return {
    promise,
    cancel: () => {
      if (timer !== undefined) clearTimeout(timer);
      settle?.();
    },
  };
}

describe("backendShutdownShell.vibe parity with spec/backendLifecycle.md", () => {
  test("clean shutdown drains listeners and in-flight ticks before closing cleanly", async () => {
    // Story: Drain work before closing the backend — The grace period covers listener and work drain
    let state = backendLifecycle.initial;
    const transitions: { before: backendLifecycle.BackendLifecycle; via: string; after: backendLifecycle.BackendLifecycle }[] = [];
    const applyStep = (event: backendLifecycle.Event): backendLifecycle.BackendLifecycle => {
      expect(backendLifecycle.enabled(state, event)).toBe(true);
      const before = state;
      const after = backendLifecycle.step(state, event);
      transitions.push({ before, via: event.type, after });
      state = after;
      return after;
    };

    applyStep({ type: "startTimer", at: 1_000 });
    expect(backendLifecycle.sometimesTimerStarts(state)).toBe(true);
    applyStep({ type: "reserveTick", tickKey: "network:ntwrk" });
    applyStep({ type: "beginShutdown" });
    expect(backendLifecycle.backendAcceptsWork(state)).toBe(false);

    const log: string[] = [];
    const clean = await finishBackendShutdown(250, {
      record(event) {
        log.push(`record:${event.type}${"timedOut" in event ? `:${event.timedOut}` : ""}`);
        return applyStep(event);
      },
      async stopListeners(force) {
        log.push(`stopListeners:${force}`);
      },
      async waitForWork() {
        log.push("waitForWork");
        applyStep({ type: "releaseTick", tickKey: "network:ntwrk" });
      },
      reportTimeout() {
        log.push("reportTimeout");
      },
      async closeService(force) {
        log.push(`closeService:${force}`);
      },
    });

    expect(clean).toBe(true);
    expect(state.phase).toBe("ClosedClean");
    expect(backendLifecycle.shutdownWasClean(state)).toBe(true);
    expect(backendLifecycle.sometimesClosesCleanly(state)).toBe(true);
    expect(backendLifecycle.ticksReleased(state)).toBe(true);
    expect(log).toEqual([
      "stopListeners:false",
      "record:recordListenerDrain",
      "waitForWork",
      "record:settleWorkDrain:false",
      "stopListeners:true",
      "closeService:false",
      "record:recordBackendClose",
    ]);

    for (const t of transitions) {
      expect(backendLifecycle.stepNewTicksRequireServing(t.before, t.via, t.after)).toBe(true);
      expect(backendLifecycle.stepDrainNeverReopens(t.before, t.after)).toBe(true);
      expect(backendLifecycle.stepCleanDrainWaitsForListeners(t.before, t.after)).toBe(true);
      expect(backendLifecycle.stepCleanDrainHasNoTicks(t.before, t.after)).toBe(true);
    }
  });

  test("grace timeout during waitForWork reports timeout, force-stops listeners, force-closes service, and closes timed out", async () => {
    // Story: Drain work before closing the backend — The grace period covers listener and work drain
    let state = backendLifecycle.step(backendLifecycle.initial, { type: "reserveTick", tickKey: "review_judge" });
    state = backendLifecycle.step(state, { type: "beginShutdown" });

    const hungWork = cancellableDelay(5_000);
    const log: string[] = [];
    try {
      const clean = await finishBackendShutdown(25, {
        record(event) {
          expect(backendLifecycle.enabled(state, event)).toBe(true);
          log.push(`record:${event.type}${"timedOut" in event ? `:${event.timedOut}` : ""}`);
          state = backendLifecycle.step(state, event);
          return state;
        },
        async stopListeners(force) {
          log.push(`stopListeners:${force}`);
        },
        async waitForWork() {
          log.push("waitForWork");
          await hungWork.promise;
        },
        reportTimeout() {
          log.push("reportTimeout");
        },
        async closeService(force) {
          log.push(`closeService:${force}`);
        },
      });

      expect(clean).toBe(false);
      expect(state.phase).toBe("ClosedTimedOut");
      expect(backendLifecycle.shutdownWasClean(state)).toBe(false);
      expect(backendLifecycle.sometimesClosesAfterGrace(state)).toBe(true);
      expect(log).toEqual([
        "stopListeners:false",
        "record:recordListenerDrain",
        "waitForWork",
        "record:settleWorkDrain:true",
        "reportTimeout",
        "stopListeners:true",
        "closeService:true",
        "record:recordBackendClose",
      ]);
    } finally {
      hungWork.cancel();
    }
  });

  test("grace timeout during stopListeners(false) skips recordListenerDrain and waitForWork and settles directly from StoppingListeners", async () => {
    // Story: Drain work before closing the backend — The grace period covers listener and work drain
    let state = backendLifecycle.step(backendLifecycle.initial, { type: "beginShutdown" });
    expect(backendLifecycle.canSettleWorkDrain(state, false)).toBe(false);
    expect(backendLifecycle.canSettleWorkDrain(state, true)).toBe(true);

    const hungListener = cancellableDelay(5_000);
    const log: string[] = [];
    try {
      const clean = await finishBackendShutdown(25, {
        record(event) {
          expect(backendLifecycle.enabled(state, event)).toBe(true);
          log.push(`record:${event.type}${"timedOut" in event ? `:${event.timedOut}` : ""}`);
          state = backendLifecycle.step(state, event);
          return state;
        },
        async stopListeners(force) {
          log.push(`stopListeners:${force}`);
          if (!force) await hungListener.promise;
        },
        async waitForWork() {
          log.push("waitForWork");
        },
        reportTimeout() {
          log.push("reportTimeout");
        },
        async closeService(force) {
          log.push(`closeService:${force}`);
        },
      });

      expect(clean).toBe(false);
      expect(state.phase).toBe("ClosedTimedOut");
      expect(log).toEqual([
        "stopListeners:false",
        "record:settleWorkDrain:true",
        "reportTimeout",
        "stopListeners:true",
        "closeService:true",
        "record:recordBackendClose",
      ]);
    } finally {
      hungListener.cancel();
    }
  });

  test("clean drain is refused while a tick reservation remains held, forcing unclean cleanup", async () => {
    // Story: Drain work before closing the backend — stepCleanDrainHasNoTicks
    let state = backendLifecycle.step(backendLifecycle.initial, { type: "reserveTick", tickKey: "catalog_refresh" });
    state = backendLifecycle.step(state, { type: "beginShutdown" });

    const waiting = backendLifecycle.step(state, { type: "recordListenerDrain" });
    expect(backendLifecycle.canSettleWorkDrain(waiting, false)).toBe(false);
    const rejected = await Effect.runPromise(Effect.flip(backendLifecycle.apply(waiting, { type: "settleWorkDrain", timedOut: false })));
    expect(rejected._tag).toBe("Rejected");

    const log: string[] = [];
    const clean = await finishBackendShutdown(250, {
      record(event) {
        log.push(`record:${event.type}`);
        state = backendLifecycle.step(state, event);
        return state;
      },
      async stopListeners(force) {
        log.push(`stopListeners:${force}`);
      },
      async waitForWork() {
        log.push("waitForWork");
        // Tick intentionally not released
      },
      reportTimeout() {
        log.push("reportTimeout");
      },
      async closeService(force) {
        log.push(`closeService:${force}`);
      },
    });

    // Because the tick stayed reserved, step(WaitingForWork, settleWorkDrain(false)) did not enter ClosingClean
    expect(clean).toBe(false);
    expect(state.phase).toBe("WaitingForWork");
    expect(log).toEqual([
      "stopListeners:false",
      "record:recordListenerDrain",
      "waitForWork",
      "record:settleWorkDrain",
      "reportTimeout",
      "stopListeners:true",
      "closeService:true",
      "record:recordBackendClose",
    ]);
  });

  test("tick reservations enforce single-owner keys while serving and refuse new work once draining begins", async () => {
    // Story: Run one tick per worker at a time — Reserve each tick worker before starting its work
    // Story: Run one tick per worker at a time — A timer start records when tick monitoring began
    const s0 = backendLifecycle.initial;
    expect(backendLifecycle.canReserveTick(s0, "inbound")).toBe(true);
    expect(backendLifecycle.canReleaseTick(s0, "inbound")).toBe(false);

    const s1 = backendLifecycle.step(s0, { type: "reserveTick", tickKey: "inbound" });
    expect(backendLifecycle.canReserveTick(s1, "inbound")).toBe(false);
    expect(backendLifecycle.canReserveTick(s1, "notifications")).toBe(true);
    const dupErr = await Effect.runPromise(Effect.flip(backendLifecycle.apply(s1, { type: "reserveTick", tickKey: "inbound" })));
    expect(dupErr._tag).toBe("Rejected");

    const s2 = backendLifecycle.step(s1, { type: "reserveTick", tickKey: "notifications" });
    const s3 = backendLifecycle.step(s2, { type: "releaseTick", tickKey: "inbound" });
    expect(backendLifecycle.canReserveTick(s3, "inbound")).toBe(true);

    const draining = backendLifecycle.step(s3, { type: "beginShutdown" });
    expect(backendLifecycle.canReserveTick(draining, "inbound")).toBe(false);
    expect(backendLifecycle.canStartTimer(draining)).toBe(false);
    expect(backendLifecycle.canBeginShutdown(draining)).toBe(false);
    // Already-reserved ticks can still be released while draining
    expect(backendLifecycle.canReleaseTick(draining, "notifications")).toBe(true);
    const afterRelease = backendLifecycle.step(draining, { type: "releaseTick", tickKey: "notifications" });
    expect(backendLifecycle.ticksReleased(afterRelease)).toBe(true);
  });
});

describe("cloudSignInShell.vibe parity with spec/cloudSignIn.md", () => {
  interface TestIdentity {
    e164: string;
    accountId: string;
  }
  interface TestSession {
    token: string;
    personId: string | null;
  }

  const validHandoff = { verifier: "v_123", code: "enso_" + "a".repeat(64), returnPath: "/home-help" };
  const validFacts: cloudSignIn.HandoffFacts = { bindingValid: true, pendingLive: true, codeWellFormed: true };
  const sampleIdentity: TestIdentity = { e164: "+15550109999", accountId: "acct_42" };

  function makeUnreachedEffects() {
    const calls: string[] = [];
    const effects = {
      async exchange(_handoff: typeof validHandoff): Promise<{ accepted: false } | { accepted: true; claims: unknown }> {
        calls.push("exchange");
        return { accepted: true, claims: { e164: sampleIdentity.e164 } };
      },
      parseIdentity(_claims: unknown): TestIdentity | undefined {
        calls.push("parseIdentity");
        return sampleIdentity;
      },
      async phoneAllowed(_e164: string) {
        calls.push("phoneAllowed");
        return true;
      },
      async endPreviousSession() {
        calls.push("endPreviousSession");
      },
      async recordPhoneSeen(_e164: string) {
        calls.push("recordPhoneSeen");
      },
      async findPersonId(_e164: string): Promise<string | null> {
        calls.push("findPersonId");
        return "person_7";
      },
      async createSession(identity: TestIdentity, personId: string | null): Promise<TestSession> {
        calls.push(`createSession:${identity.e164}:${personId}`);
        return { token: "tok_99", personId };
      },
    };
    return { calls, effects };
  }

  test("valid handoff, accepted exchange, valid identity, and eligible phone complete in order and return 303", async () => {
    // Story: Use my Cloud identity to sign in to this app
    const { calls, effects } = makeUnreachedEffects();
    const res = await completeCloudSignIn<TestIdentity, TestSession>(validFacts, validHandoff, effects);

    expect(res).toEqual({
      status: 303,
      returnPath: "/home-help",
      identity: sampleIdentity,
      session: { token: "tok_99", personId: "person_7" },
    });
    expect(calls).toEqual([
      "exchange",
      "parseIdentity",
      "phoneAllowed",
      "endPreviousSession",
      "recordPhoneSeen",
      "findPersonId",
      "createSession:+15550109999:person_7",
    ]);

    // Also succeeds when findPersonId returns null (first-time member)
    const fresh = makeUnreachedEffects();
    fresh.effects.findPersonId = async () => {
      fresh.calls.push("findPersonId");
      return null;
    };
    const resNew = await completeCloudSignIn<TestIdentity, TestSession>(validFacts, { ...validHandoff, returnPath: "/join" }, fresh.effects);
    expect(resNew).toEqual({
      status: 303,
      returnPath: "/join",
      identity: sampleIdentity,
      session: { token: "tok_99", personId: null },
    });
  });

  test("rejects invalid handoff facts or missing handoff with 400 without calling downstream effects", async () => {
    // Story: Use my Cloud identity to sign in to this app — The callback requires a live handoff for this app
    const badCases: { label: string; facts: cloudSignIn.HandoffFacts; handoff: typeof validHandoff | undefined }[] = [
      { label: "bindingValid=false", facts: { ...validFacts, bindingValid: false }, handoff: validHandoff },
      { label: "pendingLive=false", facts: { ...validFacts, pendingLive: false }, handoff: validHandoff },
      { label: "codeWellFormed=false", facts: { ...validFacts, codeWellFormed: false }, handoff: validHandoff },
      { label: "handoff=undefined", facts: validFacts, handoff: undefined },
    ];

    for (const c of badCases) {
      const { calls, effects } = makeUnreachedEffects();
      const res = await completeCloudSignIn<TestIdentity, TestSession>(c.facts, c.handoff, effects);
      expect(res, c.label).toEqual({ status: 400 });
      expect(calls, c.label).toEqual([]);
    }
  });

  test("returns 403 when Cloud refuses the exchange without parsing identity or touching session state", async () => {
    // Story: Use my Cloud identity to sign in to this app — Cloud must accept the exchange and return a live identity
    const { calls, effects } = makeUnreachedEffects();
    effects.exchange = async () => {
      calls.push("exchange");
      return { accepted: false };
    };

    const res = await completeCloudSignIn<TestIdentity, TestSession>(validFacts, validHandoff, effects);
    expect(res).toEqual({ status: 403 });
    expect(calls).toEqual(["exchange"]);
  });

  test("returns 503 when exchange succeeds with null or undefined claims without calling parseIdentity", async () => {
    // Story: Use my Cloud identity to sign in to this app — Cloud must accept the exchange and return a live identity
    for (const claims of [null, undefined]) {
      const { calls, effects } = makeUnreachedEffects();
      effects.exchange = async () => {
        calls.push("exchange");
        return { accepted: true, claims };
      };
      const res = await completeCloudSignIn<TestIdentity, TestSession>(validFacts, validHandoff, effects);
      expect(res).toEqual({ status: 503 });
      expect(calls).toEqual(["exchange"]);
    }
  });

  test("returns 403 when parseIdentity rejects claims without checking phone or creating session", async () => {
    // Story: Use my Cloud identity to sign in to this app — Cloud must accept the exchange and return a live identity
    const { calls, effects } = makeUnreachedEffects();
    effects.parseIdentity = () => {
      calls.push("parseIdentity");
      return undefined;
    };

    const res = await completeCloudSignIn<TestIdentity, TestSession>(validFacts, validHandoff, effects);
    expect(res).toEqual({ status: 403 });
    expect(calls).toEqual(["exchange", "parseIdentity"]);
  });

  test("returns 403 when phone is ineligible without ending previous session or creating a new one", async () => {
    // Story: Use my Cloud identity to sign in to this app — The site checks phone eligibility before issuing a session
    const { calls, effects } = makeUnreachedEffects();
    effects.phoneAllowed = async () => {
      calls.push("phoneAllowed");
      return false;
    };

    const res = await completeCloudSignIn<TestIdentity, TestSession>(validFacts, validHandoff, effects);
    expect(res).toEqual({ status: 403 });
    expect(calls).toEqual(["exchange", "parseIdentity", "phoneAllowed"]);
  });

  test("propagates effect failures and stops before any subsequent step", async () => {
    // Story: Use my Cloud identity to sign in to this app — When a Cloud or storage operation fails, the machine takes no further step
    const { calls: c1, effects: e1 } = makeUnreachedEffects();
    e1.exchange = async () => {
      c1.push("exchange");
      throw new Error("cloud_network_down");
    };
    await expect(completeCloudSignIn<TestIdentity, TestSession>(validFacts, validHandoff, e1)).rejects.toThrow();
    expect(c1).toEqual(["exchange"]);

    const { calls: c2, effects: e2 } = makeUnreachedEffects();
    e2.recordPhoneSeen = async () => {
      c2.push("recordPhoneSeen");
      throw new Error("pg_unavailable");
    };
    await expect(completeCloudSignIn<TestIdentity, TestSession>(validFacts, validHandoff, e2)).rejects.toThrow();
    expect(c2).toEqual(["exchange", "parseIdentity", "phoneAllowed", "endPreviousSession", "recordPhoneSeen"]);
  });

  test("pure rules enforce clock skew, 1-hour proof life, failure codes, return pages, and guard ordering", async () => {
    // Story: Use my Cloud identity to sign in to this app — A completed callback passed each issuance check
    // Story: Use my Cloud identity to sign in to this app — A failed callback returns to the phone page or the home-help page with an error code
    const now = 1_700_000_000_000;
    expect(cloudSignIn.liveBeforeDeadline(now, now)).toBe(false);
    expect(cloudSignIn.lawAnExpiredHandoffIsNeverLive(now)).toBe(true);
    expect(cloudSignIn.liveBeforeDeadline(now - 1, now)).toBe(true);

    // 30s clock skew and 1h proof life boundaries
    expect(cloudSignIn.cloudIdentityTimesValid(now + cloudSignIn.cloudClockSkewMs, now + cloudSignIn.cloudProofLifeMs, now)).toBe(true);
    expect(cloudSignIn.cloudIdentityTimesValid(now + cloudSignIn.cloudClockSkewMs + 1, now + cloudSignIn.cloudProofLifeMs, now)).toBe(false);
    expect(cloudSignIn.cloudIdentityTimesValid(now, now + cloudSignIn.cloudProofLifeMs, now)).toBe(true);
    expect(cloudSignIn.cloudIdentityTimesValid(now, now + cloudSignIn.cloudProofLifeMs + 1, now)).toBe(false);
    expect(cloudSignIn.lawCloudProofLivesAtMostOneHour(now, now)).toBe(true);
    expect(cloudSignIn.lawOneHourProofIsAcceptedWhenIssued(now)).toBe(true);
    expect(cloudSignIn.lawCloudIdentityNeedsFutureExpiry(now, now)).toBe(true);
    expect(cloudSignIn.lawCloudIdentityNeedsPositiveIssueTime(now + 1_000, now)).toBe(true);

    // Session start never in the future
    expect(cloudSignIn.cloudSessionStartedAt(now + 10_000, now)).toBe(now);
    expect(cloudSignIn.cloudSessionStartedAt(now - 10_000, now)).toBe(now - 10_000);
    expect(cloudSignIn.lawSessionStartIsNeverFuture(now + 10_000, now)).toBe(true);

    // Return-page redirect vs JSON and failure code mapping
    expect(cloudSignIn.failedCallbackReturnsToPage("PhoneReturn")).toBe(true);
    expect(cloudSignIn.failedCallbackReturnsToPage("HomeHelpReturn")).toBe(true);
    expect(cloudSignIn.failedCallbackReturnsToPage("JoinReturn")).toBe(false);
    expect(cloudSignIn.failedCallbackReturnsToPage("ConnectorReturn")).toBe(false);
    expect(cloudSignIn.failedCallbackReturnsToPage("NoReturn")).toBe(false);
    expect(cloudSignIn.callbackFailureCode(400)).toBe("sign_in_expired");
    expect(cloudSignIn.callbackFailureCode(403)).toBe("sign_in_refused");
    expect(cloudSignIn.callbackFailureCode(503)).toBe("sign_in_unavailable");
    expect(cloudSignIn.callbackFailureCode(500)).toBe("sign_in_unavailable");
    expect(cloudSignIn.lawFailureCodeIsOneOfThree(400)).toBe(true);

    // Machine rejects skipping steps
    const rejected = await Effect.runPromise(Effect.flip(cloudSignIn.apply(cloudSignIn.initial, { type: "recordSession" })));
    expect(rejected._tag).toBe("Rejected");
    expect(cloudSignIn.alwaysSessionRequiresAcceptedHandoff(cloudSignIn.initial)).toBe(true);
  });
});

describe("oauthGrantIssuanceShell.vibe parity with spec/oauthGrantIssuance.md", () => {
  interface TestGrant {
    id: string;
    expiresAt: number;
  }

  const baseRequest = { e164: "+15550102222", personId: "person_1" as string | null, expiresAt: 10_000 };

  test("happy path checks liveness, authority, locked approval, and commits atomically", async () => {
    // Story: Connect my agent after I approve access — A successful response follows one atomic commit
    const calls: string[] = [];
    const clocks = [1_000, 1_100, 1_200];
    let tick = 0;

    const result = await issueConnectorGrant<TestGrant>(baseRequest, {
      now: () => {
        const t = clocks[tick++] ?? 1_200;
        calls.push(`now:${t}`);
        return t;
      },
      makeGrant: at => {
        calls.push(`makeGrant:${at}`);
        return { id: "grant_1", expiresAt: at + 60_000 };
      },
      checkAuthority: async grant => {
        calls.push(`checkAuthority:${grant.id}`);
        return "valid";
      },
      prepareIssuance: (grant, at) => {
        calls.push(`prepareIssuance:${grant.id}:${at}`);
        return {
          code: "ntwc_issued_1",
          commit: async (approvalAt, confirm) => {
            calls.push(`commit:${approvalAt}`);
            const ok = await confirm({ e164: baseRequest.e164, personId: baseRequest.personId, expiresAt: baseRequest.expiresAt });
            calls.push(`confirm:${ok}`);
            return ok;
          },
        };
      },
    });

    expect(result).toEqual({ kind: "issued", grant: { id: "grant_1", expiresAt: 61_000 }, code: "ntwc_issued_1" });
    expect(calls).toEqual([
      "now:1000",
      "makeGrant:1000",
      "checkAuthority:grant_1",
      "prepareIssuance:grant_1:1000",
      "now:1100",
      "commit:1100",
      "now:1200",
      "confirm:true",
    ]);

    // Also succeeds when both request and locked approval have personId: null
    const nullPersonRes = await issueConnectorGrant<TestGrant>(
      { e164: "+15550102222", personId: null, expiresAt: 10_000 },
      {
        now: () => 1_000,
        makeGrant: at => ({ id: "grant_null", expiresAt: at + 5_000 }),
        checkAuthority: async () => "valid",
        prepareIssuance: () => ({
          code: "ntwc_null",
          commit: async (_at, confirm) => confirm({ e164: "+15550102222", personId: null, expiresAt: 10_000 }),
        }),
      },
    );
    expect(nullPersonRes).toEqual({ kind: "issued", grant: { id: "grant_null", expiresAt: 6_000 }, code: "ntwc_null" });
  });

  test("expired request at or past deadline returns expired without calling makeGrant, checkAuthority, or prepareIssuance", async () => {
    // Story: Connect my agent after I approve access — An expired request cannot begin issuance
    expect(oauthGrantIssuance.lawDeadlineExcludesExpiry(10_000)).toBe(true);

    for (const nowMs of [10_000, 10_001]) {
      const calls: string[] = [];
      const res = await issueConnectorGrant<TestGrant>(baseRequest, {
        now: () => {
          calls.push(`now:${nowMs}`);
          return nowMs;
        },
        makeGrant: at => {
          calls.push("makeGrant");
          return { id: "g", expiresAt: at + 1_000 };
        },
        checkAuthority: async () => {
          calls.push("checkAuthority");
          return "valid";
        },
        prepareIssuance: () => {
          calls.push("prepareIssuance");
          return { code: "c", commit: async () => true };
        },
      });
      expect(res).toEqual({ kind: "expired" });
      expect(calls).toEqual([`now:${nowMs}`]);
    }
  });

  test("authority unavailable returns retry and authority invalid returns denied before prepareIssuance", async () => {
    // Story: Connect my agent after I approve access — Authority is checked before the consent request is locked
    for (const [status, expected] of [["unavailable", "retry"], ["invalid", "denied"]] as const) {
      const calls: string[] = [];
      const res = await issueConnectorGrant<TestGrant>(baseRequest, {
        now: () => 1_000,
        makeGrant: at => {
          calls.push("makeGrant");
          return { id: "g", expiresAt: at + 5_000 };
        },
        checkAuthority: async () => {
          calls.push(`checkAuthority:${status}`);
          return status;
        },
        prepareIssuance: () => {
          calls.push("prepareIssuance");
          return { code: "c", commit: async () => true };
        },
      });
      expect(res).toEqual({ kind: expected });
      expect(calls).toEqual(["makeGrant", `checkAuthority:${status}`]);
    }
  });

  test("locked approval rejects owner mismatch, expired request, or expired grant and returns expired", async () => {
    // Story: Connect my agent after I approve access — Locked approval must still match the owner and both deadlines
    const cases = [
      {
        label: "different e164",
        checkedAt: 2_000,
        grantExpiresAt: 20_000,
        locked: { e164: "+15550109999", personId: "person_1", expiresAt: 10_000 },
      },
      {
        label: "null e164",
        checkedAt: 2_000,
        grantExpiresAt: 20_000,
        locked: { e164: null, personId: "person_1", expiresAt: 10_000 },
      },
      {
        label: "different personId",
        checkedAt: 2_000,
        grantExpiresAt: 20_000,
        locked: { e164: "+15550102222", personId: "person_other", expiresAt: 10_000 },
      },
      {
        label: "locked request expired at deadline",
        checkedAt: 10_000,
        grantExpiresAt: 20_000,
        locked: { e164: "+15550102222", personId: "person_1", expiresAt: 10_000 },
      },
      {
        label: "pending grant expired at deadline",
        checkedAt: 5_000,
        grantExpiresAt: 5_000,
        locked: { e164: "+15550102222", personId: "person_1", expiresAt: 10_000 },
      },
    ];

    for (const c of cases) {
      let nowCall = 0;
      let confirmResult: boolean | undefined;
      const res = await issueConnectorGrant<TestGrant>(baseRequest, {
        now: () => (nowCall++ < 2 ? 1_000 : c.checkedAt),
        makeGrant: () => ({ id: "g", expiresAt: c.grantExpiresAt }),
        checkAuthority: async () => "valid",
        prepareIssuance: () => ({
          code: "ntwc_nope",
          commit: async (_at, confirm) => {
            confirmResult = await confirm(c.locked);
            return confirmResult;
          },
        }),
      });
      expect(confirmResult, c.label).toBe(false);
      expect(res, c.label).toEqual({ kind: "expired" });
    }
  });

  test("competing approval or erasure returning commit=false without calling confirm yields expired", async () => {
    // Story: Connect my agent after I approve access — A successful response follows one atomic commit
    const res = await issueConnectorGrant<TestGrant>(baseRequest, {
      now: () => 1_000,
      makeGrant: at => ({ id: "g", expiresAt: at + 5_000 }),
      checkAuthority: async () => "valid",
      prepareIssuance: () => ({
        code: "ntwc_raced",
        commit: async () => false,
      }),
    });
    expect(res).toEqual({ kind: "expired" });
  });

  test("storage failures during commit in AwaitingApproval, AwaitingCommit, or ExpiredApproval record RetryIssuance and return retry", async () => {
    // Story: Connect my agent after I approve access — A successful response follows one atomic commit
    const failureModes = [
      {
        label: "throw before confirm (AwaitingApproval)",
        commit: async () => {
          throw new Error("db_lock_timeout");
        },
      },
      {
        label: "throw after confirm=true (AwaitingCommit)",
        commit: async (_at: number, confirm: (a: { e164: string | null; personId: string | null; expiresAt: number }) => Promise<boolean>) => {
          expect(await confirm(baseRequest)).toBe(true);
          throw new Error("db_commit_failed");
        },
      },
      {
        label: "throw after confirm=false (ExpiredApproval)",
        commit: async (_at: number, confirm: (a: { e164: string | null; personId: string | null; expiresAt: number }) => Promise<boolean>) => {
          expect(await confirm({ ...baseRequest, personId: "wrong" })).toBe(false);
          throw new Error("db_rollback_error");
        },
      },
    ];

    for (const mode of failureModes) {
      const res = await issueConnectorGrant<TestGrant>(baseRequest, {
        now: () => 1_000,
        makeGrant: at => ({ id: "g", expiresAt: at + 5_000 }),
        checkAuthority: async () => "valid",
        prepareIssuance: () => ({
          code: "ntwc_retry",
          commit: mode.commit,
        }),
      });
      expect(res, mode.label).toEqual({ kind: "retry" });
    }
  });

  test("pre-commit effect errors unwrap GrantIssuanceIOFailure and rethrow the original cause", async () => {
    // Verifies oauthGrantIssuanceShell.vibe lines 85-88 error unwrapping
    const sentinel = new Error("authority_rpc_crashed");
    await expect(
      issueConnectorGrant<TestGrant>(baseRequest, {
        now: () => 1_000,
        makeGrant: at => ({ id: "g", expiresAt: at + 5_000 }),
        checkAuthority: async () => {
          throw sentinel;
        },
        prepareIssuance: () => ({ code: "c", commit: async () => true }),
      }),
    ).rejects.toBe(sentinel);
  });

  test("machine enforces stepIssuanceFollowsCommit and rejects committing without AwaitingCommit", async () => {
    // Story: Connect my agent after I approve access — An issued grant had current authority, owner and deadlines
    const s1 = oauthGrantIssuance.step(oauthGrantIssuance.initial, { type: "beginApproval", requestLive: true });
    const s2 = oauthGrantIssuance.step(s1, { type: "checkGrantAuthority", authority: "AuthorityValid" });
    expect(s2.phase).toBe("AwaitingApproval");

    // Cannot commit=true before checkLockedApproval succeeds
    expect(oauthGrantIssuance.canRecordCommit(s2, true)).toBe(false);
    const err = await Effect.runPromise(Effect.flip(oauthGrantIssuance.apply(s2, { type: "recordCommit", committed: true })));
    expect(err._tag).toBe("Rejected");

    // Even if a buggy commit implementation ignores confirm=false and returns true, the shell's machine rejects it
    await expect(
      issueConnectorGrant<TestGrant>(baseRequest, {
        now: () => 1_000,
        makeGrant: at => ({ id: "g", expiresAt: at + 5_000 }),
        checkAuthority: async () => "valid",
        prepareIssuance: () => ({
          code: "ntwc_buggy",
          commit: async (_at, confirm) => {
            expect(await confirm({ ...baseRequest, e164: "+15550000000" })).toBe(false);
            return true;
          },
        }),
      }),
    ).rejects.toThrow();

    expect(oauthGrantIssuance.alwaysIssuanceRequiresCurrentApproval(s2)).toBe(true);
  });
});
