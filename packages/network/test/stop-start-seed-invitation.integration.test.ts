import { describe, expect, test } from "vitest";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { DAY, MINUTE, SimClock } from "@thenetwork/core";
import { signBlooioPayload } from "../../blooio/src/blooio/webhook.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { APPS } from "../../platform/src/apps.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { bridgeContactDigest } from "@thenetwork/core/svc/gtm-bridge";
import { ingestGtmSuppressions, isBridgeDigestSuppressed } from "../service/gtm-bridge.ts";
import { NetworkService, WEBHOOK_PATH } from "../service/service.ts";

const SECRET = "whsec_shared";
const KEY = "shared-suppression-hmac-key-0123456789abcdef0123456789";
const TURN_SECRET = "seed-invitation-turn-secret-0123456789abcdef";
const PHONE = "+12125550101";

// spec/carrierConsent.md, "A global STOP beats an older or simultaneous app opt-in":
// an app opt-in strictly later than STOP permits that app. START is that opt-in, so a
// named invitation for the resumed app must redeem even though the permanent bridge
// suppression digest written by STOP stays in place for cold outreach.
// spec/seedInvitation.md, "Decline and expiry close the invitation": only current
// suppression blocks redemption.
describe.skipIf(!pgAvailable)("STOP, later START, then a seed invitation", () => {
  const cases = [
    ["never stopped", [], true, 200],
    ["STOP only", ["STOP"], true, 400],
    ["STOP then START, bridge digest inactive", ["STOP", "START"], false, 200],
    ["STOP then START, bridge digest active", ["STOP", "START"], true, 200],
    ["STOP, START, then STOP again", ["STOP", "START", "STOP"], true, 400],
    ["START, then STOP", ["START", "STOP"], true, 400],
    ["STOP, AutoGTM suppression of the same digest, then START", ["STOP", "START"], true, 400],
  ] as const;

  cases.forEach(([label, words, digestActive, status], index) => {
    test(label, async () => {
      const url = await migratedDb(`stop_start_invite_${index}`);
      const sql = new SQL({ url, max: 2 });
      const clock = new SimClock(Date.UTC(2026, 9, 9, 16));
      const codes = new Map<string, string>();
      const env = {
        PLATFORM_ENV: "dev",
        SERVICE_TURN_SECRET: TURN_SECRET,
        GTM_SUPPRESSION_HMAC_KEY: digestActive ? KEY : "short",
      };
      const service = new NetworkService({
        url,
        clock,
        instance: "a",
        log: () => {},
        env,
        networks: [{ id: "ntwrk:nyc" }],
        tokens: "admin@ntwrk:seed-admin",
        webhookSecret: SECRET,
        network: { seed: 1 },
        publicApi: {
          otp: {
            name: "fake",
            send: async (phone: string) => {
              codes.set(phone, "123456");
              return { code: "123456" };
            },
          },
          minStartMs: 0,
          minVerifyMs: 0,
        },
        adapter: () => {
          const adapter = new DryRunAdapter(() => {});
          adapter.direct = async () => "dry_run";
          return adapter;
        },
      });
      try {
        await service.start();
        let n = 0;
        for (const body of words) {
          const raw = JSON.stringify({
            id: `evt_${++n}`,
            type: "message.received",
            api_version: "2026-10-01",
            created_at: clock.now(),
            organization_id: "o",
            data: { message_id: `msg_${n}`, sender: PHONE, chat_id: PHONE, text: body, protocol: "imessage" },
          });
          const response = await service.fetch(new Request(`http://127.0.0.1${WEBHOOK_PATH}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-blooio-signature": signBlooioPayload(SECRET, raw, Math.floor(clock.now() / 1000)),
            },
            body: raw,
          }));
          expect(response.status).toBe(200);
          if (label === "STOP, AutoGTM suppression of the same digest, then START" && body === "STOP") {
            // AutoGTM records the same digest after the network STOP row exists;
            // the later START must not resume past the AutoGTM suppression.
            const ingested = await ingestGtmSuppressions(sql, env, {
              digestScheme: "hmac-sha256",
              items: [{
                digest: bridgeContactDigest("phone", PHONE, KEY)!.digest,
                channel: "phone", reason: "stop", permanent: true,
                at: new Date(clock.now()).toISOString(),
              }],
            }, { nowMs: clock.now() });
            expect(ingested).toMatchObject({ ok: true, retained: 1 });
          }
          clock.advance(DAY);
        }

        const seeded = await (await service.fetch(new Request("http://127.0.0.1/apps/ntwrk/invite/seed", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer seed-admin" },
          body: JSON.stringify({
            batchId: "2e43de36-74a3-4e40-96f4-a482a53dc1a8",
            invitations: [{ phone: PHONE, city: "nyc", vouch: "The operator knows this person through a local meetup." }],
          }),
        }))).json() as { invitations: { link: string }[] };
        const inviteToken = new URL(seeded.invitations[0]!.link).hash.slice("#invite=".length);
        clock.advance(MINUTE);

        let cookie = "";
        const call = async (path: string, data: unknown) => {
          const response = await service.publicFetch(new Request(`http://localhost:5101${path}`, {
            method: "POST",
            headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
            body: JSON.stringify(data),
          }));
          cookie = response.headers.get("set-cookie")?.split(";")[0] ?? cookie;
          return { status: response.status, body: await response.json() as Record<string, unknown> };
        };
        await call("/api/auth/otp/start", { phone: PHONE });
        await call("/api/auth/otp/verify", { phone: PHONE, code: codes.get(PHONE) });
        const joined = await call("/api/join", {
          firstName: "Maya",
          age: 30,
          homeCity: "nyc",
          consent: { sms: true, wording: APPS.ntwrk.consent.text },
          inviteToken,
        });
        expect(joined.status).toBe(status);

        if (label === "STOP then START, bridge digest active") {
          const digests = await sql<{ source: string; reason: string; permanent: boolean }[]>`
            select source, reason, permanent from platform.gtm_suppression_digests`;
          expect(digests).toEqual([{ source: "network", reason: "stopped", permanent: true }]);
          expect(await isBridgeDigestSuppressed(sql, env, "phone", PHONE, clock.now())).toBe(true);
        }
        if (label === "STOP, AutoGTM suppression of the same digest, then START") {
          const digests = await sql<{ source: string; reason: string; permanent: boolean }[]>`
            select source, reason, permanent from platform.gtm_suppression_digests`;
          expect(digests).toEqual([{ source: "autogtm", reason: "stop", permanent: true }]);
        }
      } finally {
        await service.close();
        await sql.close();
        await dropDb(url, { force: false });
      }
    }, 120_000);
  });
});
