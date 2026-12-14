import { createHmac, createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import { DELIVERY_HEADER, SIGNATURE_HEADER, signBlooioPayload } from "@thenetwork/blooio";
import type { MockClockAdapter, MockSessionState, WebhookSubscription } from "./state.ts";

let cachedSendGridKeys: { privateKey: KeyObject; publicKeyPem: string } | undefined;

function getSendGridKeys(): { privateKey: KeyObject; publicKeyPem: string } {
  if (!cachedSendGridKeys) {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    cachedSendGridKeys = {
      privateKey,
      publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    };
  }
  return cachedSendGridKeys;
}

export function getSendGridWebhookPublicKeyPem(): string {
  return getSendGridKeys().publicKeyPem;
}

export function signSendGridPayload(
  timestampSec: number,
  rawBody: string,
  secretOrPrivateKeyPem?: string,
): string {
  const clean = secretOrPrivateKeyPem?.trim();
  if (clean && !clean.includes("PRIVATE KEY")) {
    return createHmac("sha256", clean)
      .update(`${timestampSec}${rawBody}`, "utf8")
      .digest("base64");
  }
  const key =
    clean && clean.includes("PRIVATE KEY")
      ? clean
      : getSendGridKeys().privateKey;
  const signer = createSign("sha256");
  signer.update(`${timestampSec}${rawBody}`, "utf8");
  signer.end();
  return signer.sign(key, "base64");
}

export interface DispatchedWebhookResult {
  deliveryId: string;
  subscriptionId: string;
  service: WebhookSubscription["service"];
  url: string;
  eventType: string;
  ok: boolean;
  status: number;
  error?: string;
}

export function signSvixPayload(
  secret: string,
  msgId: string,
  timestampSec: number,
  rawBody: string,
): string {
  const cleanSecret = secret.startsWith("whsec_") ? secret.slice(6) : secret;
  const key = /^[A-Za-z0-9+/=]+$/.test(cleanSecret) && secret.startsWith("whsec_")
    ? Buffer.from(cleanSecret, "base64")
    : Buffer.from(cleanSecret, "utf8");
  const sig = createHmac("sha256", key)
    .update(`${msgId}.${timestampSec}.${rawBody}`)
    .digest("base64");
  return `v1,${sig}`;
}

export function signLumaPayload(secret: string, rawBody: string): string {
  const hex = createHmac("sha256", secret).update(rawBody).digest("hex");
  return `sha256=${hex}`;
}

export function signDubPayload(secret: string, rawBody: string): string {
  return createHmac("sha256", secret).update(rawBody).digest("hex");
}

export function signStripePayload(secret: string, timestampSec: number, rawBody: string): string {
  if (!Number.isSafeInteger(timestampSec) || timestampSec < 0) {
    throw new RangeError(`stripe timestamp must be whole seconds, got ${timestampSec}`);
  }
  const v1 = createHmac("sha256", secret).update(`${timestampSec}.${rawBody}`).digest("hex");
  return `t=${timestampSec},v1=${v1}`;
}

export function signTwilioSignature(
  authToken: string,
  url: string,
  params: Record<string, string>,
): string {
  const sortedKeys = Object.keys(params).sort();
  let data = url;
  for (const key of sortedKeys) {
    data += key + (params[key] ?? "");
  }
  return createHmac("sha1", authToken).update(data).digest("base64");
}

export function signGenericHmacPayload(secret: string, rawBody: string): string {
  const hex = createHmac("sha256", secret).update(rawBody).digest("hex");
  return `sha256=${hex}`;
}

export function signTremendousPayload(secret: string, rawBody: string): string {
  return signGenericHmacPayload(secret, rawBody);
}

export class WebhookDispatcher {
  private readonly clock: MockClockAdapter;
  private readonly fetchFn: typeof fetch;
  private deliverySeq = 0;
  readonly history: DispatchedWebhookResult[] = [];

  constructor(clock: MockClockAdapter, fetchFn: typeof fetch = fetch) {
    this.clock = clock;
    this.fetchFn = fetchFn;
  }

  async dispatch(
    state: MockSessionState,
    service: WebhookSubscription["service"],
    eventType: string,
    payload: Record<string, unknown> | readonly Record<string, unknown>[],
  ): Promise<DispatchedWebhookResult[]> {
    const subs = [...state.webhooks.values()].filter(
      (sub) =>
        sub.active &&
        sub.service === service &&
        (sub.events.length === 0 || sub.events.includes("*") || sub.events.includes(eventType)),
    );
    if (subs.length === 0) return [];

    const results: DispatchedWebhookResult[] = [];
    for (const sub of subs) {
      const result = await this.deliverToSubscription(state, sub, service, eventType, payload);
      results.push(result);
    }
    return results;
  }

  async dispatchForm(
    state: MockSessionState,
    service: WebhookSubscription["service"],
    eventType: string,
    params: Record<string, string>,
    overrideUrl?: string,
    overrideSecret?: string,
  ): Promise<DispatchedWebhookResult[]> {
    const subs = [...state.webhooks.values()].filter(
      (sub) =>
        sub.active &&
        sub.service === service &&
        (sub.events.length === 0 || sub.events.includes("*") || sub.events.includes(eventType)),
    );
    const targets: Array<{ id: string; url: string; secret: string }> = overrideUrl
      ? [
          {
            id: `direct_${service}`,
            url: overrideUrl,
            secret: overrideSecret ?? subs[0]?.secret ?? "mock-twilio-auth-token",
          },
        ]
      : subs.map((s) => ({ id: s.id, url: s.url, secret: s.secret }));
    if (targets.length === 0) return [];

    const results: DispatchedWebhookResult[] = [];
    for (const target of targets) {
      this.deliverySeq += 1;
      const deliveryId = `whd_${state.seed}_${this.deliverySeq.toString(36).padStart(6, "0")}`;
      const formBody = new URLSearchParams(params).toString();
      const headers: Record<string, string> = {
        "content-type": "application/x-www-form-urlencoded",
        "x-mock-session": state.sessionId,
      };
      if (service === "twilio") {
        headers["x-twilio-signature"] = signTwilioSignature(target.secret, target.url, params);
      } else {
        headers["x-webhook-signature"] = signGenericHmacPayload(target.secret, formBody);
      }

      let ok = false;
      let status = 0;
      let error: string | undefined;
      try {
        const res = await this.fetchFn(target.url, {
          method: "POST",
          headers,
          body: formBody,
          signal: AbortSignal.timeout(5_000),
        });
        status = res.status;
        ok = res.ok;
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }

      const result: DispatchedWebhookResult = {
        deliveryId,
        subscriptionId: target.id,
        service,
        url: target.url,
        eventType,
        ok,
        status,
        ...(error ? { error } : {}),
      };
      this.recordHistory(result);
      results.push(result);
    }
    return results;
  }

  private async deliverToSubscription(
    state: MockSessionState,
    sub: WebhookSubscription,
    service: WebhookSubscription["service"],
    eventType: string,
    payload: Record<string, unknown> | readonly Record<string, unknown>[],
  ): Promise<DispatchedWebhookResult> {
    this.deliverySeq += 1;
    const deliveryId = `whd_${state.seed}_${this.deliverySeq.toString(36).padStart(6, "0")}`;
    let wireBody = JSON.stringify(payload);
    const tsSec = this.clock.unixSec();
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "x-mock-session": state.sessionId,
    };

    if (service === "blooio") {
      headers[SIGNATURE_HEADER] = signBlooioPayload(sub.secret, wireBody, tsSec);
      headers[DELIVERY_HEADER] = deliveryId;
    } else if (service === "resend" || service === "work_comms") {
      headers["svix-id"] = deliveryId;
      headers["svix-timestamp"] = String(tsSec);
      headers["svix-signature"] = signSvixPayload(sub.secret, deliveryId, tsSec, wireBody);
    } else if (service === "luma") {
      const lumaV1 = createHmac("sha256", sub.secret).update(`${tsSec}.${wireBody}`).digest("hex");
      headers["webhook-signature"] = `t=${tsSec},v1=${lumaV1}`;
      headers["webhook-id"] = deliveryId;
      headers["webhook-timestamp"] = String(tsSec);
      headers["x-luma-signature"] = signLumaPayload(sub.secret, wireBody);
      headers["x-luma-timestamp"] = String(tsSec);
    } else if (service === "dub") {
      headers["dub-signature"] = signDubPayload(sub.secret, wireBody);
    } else if (service === "stripe") {
      headers["stripe-signature"] = signStripePayload(sub.secret, tsSec, wireBody);
    } else if (service === "twilio") {
      const formParams: Record<string, string> = {};
      if (!Array.isArray(payload)) {
        for (const [k, v] of Object.entries(payload)) {
          formParams[k] = typeof v === "string" ? v : String(v ?? "");
        }
      }
      wireBody = new URLSearchParams(formParams).toString();
      headers["content-type"] = "application/x-www-form-urlencoded";
      headers["x-twilio-signature"] = signTwilioSignature(sub.secret, sub.url, formParams);
    } else if (service === "sendgrid") {
      if (!Array.isArray(payload)) {
        wireBody = JSON.stringify([payload]);
      }
      headers["x-twilio-email-event-webhook-timestamp"] = String(tsSec);
      headers["x-twilio-email-event-webhook-signature"] = signSendGridPayload(tsSec, wireBody, sub.secret);
    } else if (service === "postmark") {
      const pmHex = createHmac("sha256", sub.secret)
        .update(wireBody)
        .digest("hex");
      headers["x-postmark-signature"] = pmHex;
      headers["x-webhook-signature"] = `sha256=${pmHex}`;
    } else if (service === "rentahuman") {
      headers["x-rentahuman-signature"] = signGenericHmacPayload(sub.secret, wireBody);
      headers["x-webhook-signature"] = headers["x-rentahuman-signature"];
    } else if (service === "tremendous") {
      headers["tremendous-webhook-signature"] = signTremendousPayload(sub.secret, wireBody);
      headers["x-webhook-signature"] = headers["tremendous-webhook-signature"];
    } else {
      headers["x-webhook-signature"] = signGenericHmacPayload(sub.secret, wireBody);
      headers["x-webhook-timestamp"] = String(tsSec);
    }

    let ok = false;
    let status = 0;
    let error: string | undefined;
    try {
      const res = await this.fetchFn(sub.url, {
        method: "POST",
        headers,
        body: wireBody,
        signal: AbortSignal.timeout(5_000),
      });
      status = res.status;
      ok = res.ok;
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }

    const result: DispatchedWebhookResult = {
      deliveryId,
      subscriptionId: sub.id,
      service,
      url: sub.url,
      eventType,
      ok,
      status,
      ...(error ? { error } : {}),
    };
    this.recordHistory(result);
    return result;
  }

  private recordHistory(result: DispatchedWebhookResult): void {
    this.history.push(result);
    if (this.history.length > 2000) {
      this.history.splice(0, this.history.length - 2000);
    }
  }

  clearHistory(): void {
    this.history.length = 0;
  }
}
