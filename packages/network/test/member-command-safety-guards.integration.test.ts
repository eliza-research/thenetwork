import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { publicAppId, SimClock } from "@thenetwork/core";
import type { SendRequest } from "../../blooio/src/types.ts";
import { serveHttp, type HttpServer } from "../../core/src/runtime/http.ts";
import { TURN_PATH, TURN_RECEIPT_PATH, type TurnReceiptRequest, type TurnRequest, type TurnResponse } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";
import { APPS } from "../../platform/src/apps.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import { writeStaffHold } from "../service/staff-safety-holds.ts";

describe.skipIf(!pgAvailable)("member command safety, child-safety, and signed-turn guards", () => {
  it("blocks fallbackCmd, tagCmd adult/held mutations, and unsigned/held/minor-signal travel & solo commands", async () => {
    const url = await migratedDb("member_cmd_safety");
    const sql = new SQL(url);
    const clock = new SimClock(Date.UTC(2026, 10, 16, 18));
    const app = APPS.friendship;
    const networkId = "friendship:nyc";
    const secret = "synthetic-member-cmd-safety-secret";
    const calls: SendRequest[] = [];
    const adapter = new BlooioAdapter({
      app: app.id,
      from: "+12125550900",
      clock,
      log: () => {},
      provider: {
        kind: "sim",
        send: async (request) => {
          calls.push(request);
          return { providerMessageId: `sim:${request.idempotencyKey}`, status: "sent" };
        },
      },
    });
    const service = new NetworkService({
      url,
      clock,
      log: () => {},
      photoStorage: null,
      adapter: () => adapter,
      notify: false,
      env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: secret },
      reviewJudge: holdEveryItem.judge,
      networks: [{ id: networkId }],
      network: { plans: false, growth: false, maxNewPerDay: 0 },
    });
    let loopback: HttpServer | undefined;
    const request = (path: string, init?: RequestInit) => fetch(new URL(path, loopback!.url), init);
    const post = async (path: string, id: string, value: TurnRequest | TurnReceiptRequest) => {
      const body = JSON.stringify(value);
      const auth = await svcSign(secret, { method: "POST", path, id, body, nowS: Math.floor(clock.now() / 1000) });
      return request(path, { method: "POST", headers: { "content-type": "application/json", ...auth }, body });
    };
    const say = async (messageId: string, from: string, text: string) => {
      const input: TurnRequest = {
        app: publicAppId(app.id),
        from,
        messageId,
        text,
        channel: "blooio",
        transport: "imessage",
        to: null,
        receivedAt: clock.now(),
      };
      const response = await post(TURN_PATH, messageId, input);
      const outcome = (await response.json()) as TurnResponse;
      expect(response.status, `${messageId}: ${JSON.stringify(outcome)}`).toBe(200);
      if (outcome.outcome === "handled" && outcome.replyIds.length) {
        await post(TURN_RECEIPT_PATH, `${messageId}:receipt`, {
          channel: input.channel,
          messageId,
          replyIds: outcome.replyIds,
          outcome: "accepted",
          providerMessageIds: outcome.replyIds.map((id) => `sim:${id}`),
          historyRecorded: true,
        });
      }
      return outcome;
    };

    try {
      await service.start();
      loopback = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: (incoming) => service.fetch(incoming) });
      const rt = service.runtimes.get(networkId)!;

      const joinAdult = async (first: string, e164: string) => {
        const joined = await service.accounts.join(
          app,
          { e164, personId: null },
          {
            firstName: first,
            age: 29,
            homeCity: "nyc",
            neighborhood: "SoHo",
            interests: ["coffee"],
            consent: { sms: true, wording: app.consent.text },
          },
        );
        if (!joined.ok) throw new Error(`join failed for ${first}`);
        await adapter.engaged(e164);
        return { personId: joined.membership.personId, memberId: joined.membership.memberId, e164 };
      };

      const clean = await joinAdult("Clean", "+12125550911");
      const held = await joinAdult("Held", "+12125550912");
      const minorSig = await joinAdult("MinorSig", "+12125550913");
      const verifyFail = await joinAdult("VerifyFail", "+12125550914");
      const ageCarry = await joinAdult("AgeCarry", "+12125550915");
      await rt.identities();

      await rt.unitOfWork((net) => {
        const members = (net as unknown as { members: Map<string, { stage: string }> }).members;
        for (const u of [clean, held, minorSig, verifyFail, ageCarry]) {
          const m = members.get(u.memberId);
          if (m) m.stage = "active";
        }
        return true;
      });

      // Apply safety & age restrictions
      await sql.begin(async (tx) => {
        await writeStaffHold(tx, held.personId, "friendship", randomUUID(), clock.now() - 1000);
        await tx`insert into platform.person_minor_signals (person_id, at) values (${minorSig.personId}::uuid, ${new Date(clock.now() - 1000)})`;
        await tx`select set_config('app.app_id', 'friendship', true)`;
        await tx`
          insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, status)
          values ('friendship', 'fac_cmd_age_fail', ${verifyFail.memberId}, 'verification', 'failed age check', array['verify:age:fail'], 'agent_private', 'vouched', 'confirmed')
        `;
        await tx`insert into platform.age_check_carryovers (person_id, app_id) values (${ageCarry.personId}::uuid, 'friendship')`;
      });

      // Seed active external fallback sessions for clean, held, and minorSig
      const sampleRec = [{
        id: "rec-shared-1",
        provider: "eventbrite",
        title: "SoHo Rooftop Wine Mixer",
        city: "nyc",
        tags: ["wine"],
        simHashHex: "deadbeef1234",
      }];
      await rt.scoped(async (tx) => {
        for (const u of [clean, held, minorSig]) {
          await tx`
            insert into network.external_fallback_sessions
              (app_id, member_id, city, domain, kind, candidate_tags, shown_ids, last_shown, session_offset, updated_at, expires_at)
            values
              ('friendship', ${u.memberId}, 'nyc', 'friendship', 'ExtPublicEvent', array['wine'], array['rec-shared-1'],
               ${JSON.stringify(sampleRec)}::jsonb, 1, ${new Date(clock.now() - 1000)}, ${new Date(clock.now() + 3600_000)})
          `;
        }
      });

      // Spy on fallback provider quarantineKey to verify held/minorSig cannot poison global cache
      const quarantined: string[] = [];
      const fallbackProvider = (service.fallback as unknown as {
        provider: { quarantineKey: (key: string, kind: string, reason: string) => Promise<void> };
      }).provider;
      const origQuarantine = fallbackProvider.quarantineKey.bind(fallbackProvider);
      fallbackProvider.quarantineKey = async (key: string, kind: string, reason: string) => {
        quarantined.push(`${kind}:${key}`);
        return origQuarantine(key, kind, reason);
      };

      const handled = (outcome: TurnResponse, label: string): Extract<TurnResponse, { outcome: "handled" }> => {
        expect(outcome.outcome, `${label}: ${JSON.stringify(outcome)}`).toBe("handled");
        if (outcome.outcome !== "handled") throw new Error(`Expected handled outcome for ${label}`);
        return outcome;
      };

      // 1. fallbackCmd: held and minorSig cannot report/quarantine or fetch more; clean can save
      const heldReport = handled(await say("msg-fb-held", held.e164, "report 1"), "msg-fb-held");
      expect(heldReport.replyIds).toEqual([]);
      const minorReport = handled(await say("msg-fb-minor", minorSig.e164, "report 1"), "msg-fb-minor");
      expect(minorReport.replyIds).toEqual([]);
      expect(quarantined).toEqual([]);

      const cleanSave = handled(await say("msg-fb-clean", clean.e164, "save 1"), "msg-fb-clean");
      expect(cleanSave.replyIds.length).toBe(1);
      expect(cleanSave.replies[0]).toContain("Saved #1");

      // 2. tagCmd: minorSig / verifyFail / ageCarry cannot add 18+ adult tag "natural wine"; held cannot add any tag; clean can
      for (const [idx, u] of [minorSig, verifyFail, ageCarry].entries()) {
        const res = handled(await say(`msg-tag-adult-${idx}`, u.e164, "add tag natural wine"), `msg-tag-adult-${idx}`);
        expect(res.replies[0]).toBe("That tag isn't available for teen accounts.");
        const rows = await rt.scoped(
          (tx) => tx`select tag_id from network.entity_tags where app_id = 'friendship' and member_id = ${u.memberId} and tag_id = 'interest:wine'`,
        );
        expect(rows.length).toBe(0);
      }
      const heldTag = handled(await say("msg-tag-held", held.e164, "add tag hiking"), "msg-tag-held");
      expect(heldTag.replyIds).toEqual([]);
      const heldTags = await rt.scoped(
        (tx) => tx`select tag_id from network.entity_tags where app_id = 'friendship' and member_id = ${held.memberId}`,
      );
      expect(heldTags.length).toBe(0);

      const cleanTag = handled(await say("msg-tag-clean", clean.e164, "add tag natural wine"), "msg-tag-clean");
      expect(cleanTag.replies[0]).toBe("Added tag: natural wine.");

      // 3. Unsigned inbound travel & soloEvents must NOT mutate presence or emit replies without signedMemberTurn
      const beforeCalls = calls.length;
      await service.inbound(
        {
          kind: "message",
          messageId: "unsigned-travel-1",
          channel: "blooio",
          transport: "imessage",
          from: clean.e164,
          to: null,
          chatId: clean.e164,
          isGroup: false,
          text: "I will be in San Francisco from 2026-12-01 until 2026-12-05",
          mediaUrls: [],
          receivedAt: clock.now(),
        },
        { app: "friendship" },
      );
      await service.inbound(
        {
          kind: "message",
          messageId: "unsigned-solo-1",
          channel: "blooio",
          transport: "imessage",
          from: clean.e164,
          to: null,
          chatId: clean.e164,
          isGroup: false,
          text: "what can I do tonight",
          mediaUrls: [],
          receivedAt: clock.now(),
        },
        { app: "friendship" },
      );
      const unsignedPresence = await rt.scoped(
        (tx) => tx`select city from network.presence where app_id = 'friendship' and member_id = ${clean.memberId} and type = 'temporary'`,
      );
      expect(unsignedPresence.length).toBe(0);
      expect(calls.length).toBe(beforeCalls);

      // 4. Signed travel & soloEvents: held blocked from travel/solo, minorSig blocked from solo, clean succeeds on travel
      const heldTravel = handled(await say("msg-tr-held", held.e164, "I will be in San Francisco from 2026-12-01 until 2026-12-05"), "msg-tr-held");
      expect(heldTravel.replyIds).toEqual([]);
      const heldPresence = await rt.scoped(
        (tx) => tx`select city from network.presence where app_id = 'friendship' and member_id = ${held.memberId} and type = 'temporary'`,
      );
      expect(heldPresence.length).toBe(0);

      const minorSolo = handled(await say("msg-solo-minor", minorSig.e164, "what can I do tonight"), "msg-solo-minor");
      expect(minorSolo.replyIds).toEqual([]);

      const cleanTravel = handled(await say("msg-tr-clean", clean.e164, "I will be in San Francisco from 2026-12-01 until 2026-12-05"), "msg-tr-clean");
      expect(cleanTravel.replyIds.length).toBe(1);
      expect(cleanTravel.replies[0]).toContain("Saved in");
      const cleanPresence = await rt.scoped(
        (tx) => tx`select city from network.presence where app_id = 'friendship' and member_id = ${clean.memberId} and type = 'temporary'`,
      );
      expect(cleanPresence.map((r) => r.city)).toEqual(["sf"]);
    } finally {
      if (loopback) await loopback.stop();
      await service.close().catch(() => {});
      await sql.end({ timeout: 2 });
      await dropDb(url);
    }
  }, 30_000);
});
