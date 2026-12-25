import { describe, expect, test } from "vitest";
import {
  createMemoryStripeIdentityStore,
  handleStripeIdentityHttpRequest,
  handleStripeIdentityWebhookEvent,
  signStripeIdentityWebhookPayload,
  STRIPE_IDENTITY_START_PATH,
  verifyStripeIdentityWebhookSignature,
} from "../service/stripe-identity.ts";

const NOW = Date.UTC(2026, 11, 22, 2, 0, 0);
const SECRET = "whsec_test_stripe_identity_hardening_123456";

describe("stripe-identity hardening", () => {
  test("verifyStripeIdentityWebhookSignature fails closed on NaN/Infinity nowMs or toleranceMs", () => {
    const body = JSON.stringify({ id: "evt_1" });
    const sig = signStripeIdentityWebhookPayload(body, SECRET, Math.floor(NOW / 1000) - 3600);

    expect(verifyStripeIdentityWebhookSignature(body, sig, SECRET, Number.NaN)).toEqual({
      ok: false,
      reason: "stale_timestamp",
    });
    expect(verifyStripeIdentityWebhookSignature(body, sig, SECRET, NOW, Number.NaN)).toEqual({
      ok: false,
      reason: "stale_timestamp",
    });
    expect(verifyStripeIdentityWebhookSignature(body, sig, SECRET, NOW, Number.POSITIVE_INFINITY)).toEqual({
      ok: false,
      reason: "stale_timestamp",
    });
    expect(verifyStripeIdentityWebhookSignature(body, sig, SECRET, NOW, -1)).toEqual({
      ok: false,
      reason: "stale_timestamp",
    });
  });

  test("rejects webhook metadata.person_id overriding an existing session owner and guards non-string metadata", async () => {
    const store = createMemoryStripeIdentityStore();
    await store.putSession({
      sessionId: "vs_owner_1",
      personId: "person-a",
      status: "requires_input",
      updatedAtMs: NOW - 5_000,
    });

    await expect(
      handleStripeIdentityWebhookEvent({
        store,
        nowMs: NOW,
        event: {
          id: "evt_spoof",
          type: "identity.verification_session.verified",
          data: {
            object: {
              id: "vs_owner_1",
              status: "verified",
              metadata: { person_id: "person-b" },
              verified_outputs: { dob: { year: 1995, month: 5, day: 10 } },
            },
          },
        },
      }),
    ).rejects.toThrow(/metadata\.person_id mismatch/);

    // Non-string metadata.person_id falls back safely to existing owner without crashing on .trim()
    const nonStringMeta = await handleStripeIdentityWebhookEvent({
      store,
      nowMs: NOW,
      event: {
        id: "evt_num_meta",
        type: "identity.verification_session.canceled",
        data: {
          object: {
            id: "vs_owner_1",
            status: "canceled",
            metadata: { person_id: 12345 as unknown as string },
          },
        },
      },
    });
    expect(nonStringMeta.personId).toBe("person-a");
    expect(nonStringMeta.outcome).toBe("canceled");
  });

  test("canceled sessions are terminal and cannot regress back to requires_input", async () => {
    const store = createMemoryStripeIdentityStore();
    await store.putSession({
      sessionId: "vs_cancel_1",
      personId: "person-c",
      status: "processing",
      updatedAtMs: NOW - 10_000,
    });

    const canceled = await handleStripeIdentityWebhookEvent({
      store,
      nowMs: NOW - 1_000,
      event: {
        id: "evt_cancel",
        type: "identity.verification_session.canceled",
        data: { object: { id: "vs_cancel_1", status: "canceled", metadata: { person_id: "person-c" } } },
      },
    });
    expect(canceled.outcome).toBe("canceled");
    expect(canceled.duplicate).toBe(false);

    const lateRequiresInput = await handleStripeIdentityWebhookEvent({
      store,
      nowMs: NOW,
      event: {
        id: "evt_old_req_input",
        type: "identity.verification_session.requires_input",
        data: { object: { id: "vs_cancel_1", status: "requires_input", metadata: { person_id: "person-c" } } },
      },
    });
    expect(lateRequiresInput.duplicate).toBe(true);
    expect(lateRequiresInput.outcome).toBe("canceled");
    expect(lateRequiresInput.ageTag).toBeNull();
    expect((await store.getSession("vs_cancel_1"))?.status).toBe("canceled");
  });

  test("handleStripeIdentityHttpRequest returns 400 on JSON null or array bodies instead of throwing", async () => {
    const store = createMemoryStripeIdentityStore();
    for (const badBody of ["null", "[]", "123", '"str"']) {
      const res = await handleStripeIdentityHttpRequest(
        new Request(`https://api.example.test${STRIPE_IDENTITY_START_PATH}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: badBody,
        }),
        {
          store,
          stripeSecretKey: "sk_test_123",
          authenticateSession: async () => ({ personId: "person-1" }),
        },
      );
      expect(res?.status).toBe(400);
      expect(await res?.json()).toEqual({ error: "invalid_json" });
    }
  });
});
