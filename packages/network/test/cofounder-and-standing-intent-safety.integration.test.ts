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

describe.skipIf(!pgAvailable)("cofounder intent and standing intent safety/age guards", () => {
  it("blocks cofounder intent creation and standing intent resume/list for staff-held, minor-signal, verify:age:fail, and age-carryover accounts while allowing clean adults", async () => {
    const url = await migratedDb("cofounder_standing_safety");
    const sql = new SQL(url);
    const clock = new SimClock(Date.UTC(2026, 10, 16, 18));
    const app = APPS.career;
    const networkId = "career:nyc";
    const secret = "synthetic-cofounder-standing-secret";
    const calls: SendRequest[] = [];
    const adapter = new BlooioAdapter({
      app: app.id,
      from: "+12125550980",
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
            age: 30,
            homeCity: "nyc",
            neighborhood: "SoHo",
            interests: ["startups"],
            consent: { sms: true, wording: app.consent.text },
          },
        );
        if (!joined.ok) throw new Error(`join failed for ${first}`);
        await adapter.engaged(e164);
        return { personId: joined.membership.personId, memberId: joined.membership.memberId, e164 };
      };

      const clean = await joinAdult("Clean", "+12125550981");
      const held = await joinAdult("Held", "+12125550982");
      const minorSig = await joinAdult("MinorSig", "+12125550983");
      const verifyFail = await joinAdult("VerifyFail", "+12125550984");
      const ageCarry = await joinAdult("AgeCarry", "+12125550985");
      await rt.identities();

      await rt.unitOfWork((net) => {
        const members = (net as unknown as { members: Map<string, { stage: string }> }).members;
        for (const u of [clean, held, minorSig, verifyFail, ageCarry]) {
          const m = members.get(u.memberId);
          if (m) m.stage = "active";
        }
        return true;
      });

      // Apply restrictions
      await sql.begin(async (tx) => {
        await writeStaffHold(tx, held.personId, "career", randomUUID(), clock.now() - 1000);
        await tx`insert into platform.person_minor_signals (person_id, at) values (${minorSig.personId}::uuid, ${new Date(clock.now() - 1000)})`;
        await tx`select set_config('app.app_id', 'career', true)`;
        await tx`
          insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, status)
          values ('career', 'fac_cof_age_fail', ${verifyFail.memberId}, 'verification', 'failed age check', array['verify:age:fail'], 'agent_private', 'vouched', 'confirmed')
        `;
        await tx`insert into platform.age_check_carryovers (person_id, app_id) values (${ageCarry.personId}::uuid, 'career')`;
      });

      // 1. Cofounder intent creation: held, minorSig, verifyFail, ageCarry must NOT save any cofounder intent
      for (const [idx, u] of [held, minorSig, verifyFail, ageCarry].entries()) {
        await say(`cof-blocked-${idx}`, u.e164, "I want a cofounder.");
        const rows = await rt.scoped(
          (tx) => tx`select id from network.intents where app_id = 'career' and member_id = ${u.memberId}`,
        );
        expect(rows.length, `blocked user ${idx} should not create cofounder intent`).toBe(0);
      }

      const handled = (outcome: TurnResponse, label: string): Extract<TurnResponse, { outcome: "handled" }> => {
        expect(outcome.outcome, `${label}: ${JSON.stringify(outcome)}`).toBe("handled");
        if (outcome.outcome !== "handled") throw new Error(`Expected handled outcome for ${label}`);
        return outcome;
      };

      // Clean adult succeeds
      const cleanCof = handled(await say("cof-clean", clean.e164, "I want a cofounder."), "cof-clean");
      expect(cleanCof.reason).toBe("cofounder_intent");
      expect(cleanCof.replies[0]).toContain("I noted your cofounder goal");
      const cleanIntents = await rt.scoped(
        (tx) => tx`select id from network.intents where app_id = 'career' and member_id = ${clean.memberId}`,
      );
      expect(cleanIntents.length).toBe(1);

      // 2. Standing intents: held & minorSig are refused on LIST MY INTENTS; clean succeeds
      const heldList = handled(await say("list-held", held.e164, "LIST MY INTENTS"), "list-held");
      expect(heldList.replyIds).toEqual([]);
      const minorList = handled(await say("list-minor", minorSig.e164, "LIST MY INTENTS"), "list-minor");
      expect(minorList.replyIds).toEqual([]);

      const cleanList = handled(await say("list-clean", clean.e164, "LIST MY INTENTS"), "list-clean");
      expect(cleanList.reason).toBe("standing_intents");
      expect(cleanList.replyIds.length).toBe(1);
    } finally {
      if (loopback) await loopback.stop();
      await service.close().catch(() => {});
      await sql.end({ timeout: 2 });
      await dropDb(url);
    }
  }, 30_000);
});
