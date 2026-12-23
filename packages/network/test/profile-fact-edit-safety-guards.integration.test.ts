import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { TURN_PATH, type TurnRequest, type TurnResponse } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { APPS, type AppId } from "../../platform/src/apps.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";

const START = Date.UTC(2026, 11, 15, 16, 0, 0);
const TURN_SECRET = "turn-secret-profile-fact-safety-0123456789abcdef";

let phoneSeq = 0;
const nextPhone = () => `+1212555${String(9000 + ++phoneSeq).padStart(4, "0")}`;

describe.skipIf(!pgAvailable)("profile fact edit safety, quarantine, carryover, trust-hold, and age-standing guards", () => {
  let url: string;
  let sql: SQL;
  const open: NetworkService[] = [];

  beforeAll(async () => {
    url = await migratedDb("profile_fact_edit_safety");
    sql = new SQL({ url, max: 2 });
  }, 120_000);

  afterAll(async () => {
    await Promise.allSettled(open.map(s => s.close()));
    await sql?.close();
    if (url) await dropDb(url, { force: false });
  });

  async function boot() {
    const clock = new SimClock(START);
    const s = new NetworkService({
      url,
      clock,
      instance: "fact_guard",
      log: () => {},
      env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: TURN_SECRET, NETWORK_QUIET_PROACTIVE: "0" },
      networks: [{ id: "ntwrk:nyc" }],
      tokens: "admin:adm-tok",
      network: { seed: 1 },
      adapter: () => new DryRunAdapter(() => {}),
    });
    open.push(s);
    await s.start();
    return { s, clock };
  }

  async function sendTurn(s: NetworkService, clock: SimClock, input: TurnRequest) {
    const body = JSON.stringify(input);
    const sig = await svcSign(TURN_SECRET, {
      method: "POST",
      path: TURN_PATH,
      id: input.messageId,
      body,
      nowS: Math.floor(clock.now() / 1000),
    });
    return s.fetch(
      new Request(`http://service${TURN_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...sig },
        body,
      }),
    );
  }

  async function joinWithFact(s: NetworkService, clock: SimClock, app: AppId, firstName: string) {
    const e164 = nextPhone();
    const invited = await s.accounts.invite(APPS[app], e164);
    if (!invited) throw new Error("invite failed");
    const joined = await s.accounts.join(
      APPS[app],
      { e164, personId: invited.personId },
      { firstName, age: 30, homeCity: "nyc", consent: { sms: true, wording: APPS[app].consent.text } },
    );
    if (!joined.ok) throw new Error(`join failed: ${joined.error}`);
    const memberId = joined.membership.memberId;
    const factId = `${memberId}:interest:hiking`;
    await sql`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from)
      values (${app}, ${factId}, ${memberId}, 'interest', 'Trail hiking', array['hiking']::text[], 'agent_private', 'said', 'chat', 1, 'confirmed', ${new Date(clock.now())})`;
    return { e164, personId: joined.membership.personId, memberId, factId };
  }

  function extractDraftCode(res: TurnResponse): string | undefined {
    if (res.outcome !== "handled") return undefined;
    return res.replies.join("\n").match(/CONFIRM FACT EDIT (pfc_[a-p]{32})/)?.[1];
  }

  test("blocks safety-held, quarantined, report-carryover, and trust-held accounts from listing, staging, confirming, or replaying fact edits", async () => {
    const { s, clock } = await boot();
    const rt = s.runtimeFor("ntwrk")!;

    const safetyScenarios: {
      name: string;
      corrupt: (u: { personId: string; memberId: string }) => Promise<void>;
    }[] = [
      {
        name: "staff_safety_hold",
        corrupt: async u => {
          await sql`insert into platform.staff_safety_holds (person_id, app_id, decision_id, held_at)
            values (${u.personId}::uuid, 'ntwrk', gen_random_uuid(), ${new Date(clock.now())})`;
        },
      },
      {
        name: "safety_quarantine",
        corrupt: async u => {
          await sql`insert into platform.person_safety_quarantine (person_id, reason, origin_app, origin_ref, active, created_at)
            values (${u.personId}, 'quarantined', 'ntwrk', ${`q-fact-${u.memberId}`}, true, ${clock.now()})`;
        },
      },
      {
        name: "report_safety_carryover",
        corrupt: async u => {
          await sql`insert into platform.report_safety_carryovers (app_id, origin_runtime_id, report_id, person_id)
            values ('ntwrk', 'ntwrk:nyc', ${`rep-fact-${u.memberId}`}, ${u.personId}::uuid)`;
        },
      },
      {
        name: "runtime_trust_hold",
        corrupt: async u => {
          await rt.unitOfWork(net => {
            net.trust.add(u.memberId, clock.now(), "harassment", 10);
          });
        },
      },
    ];

    for (const sc of safetyScenarios) {
      const u = await joinWithFact(s, clock, "ntwrk", "Ari");
      // Stage a remove draft BEFORE safety hold lands
      const stageInput: TurnRequest = {
        from: u.e164,
        messageId: `fact-stage-${sc.name}`,
        text: "REMOVE FACT 1",
        to: null,
        channel: "blooio",
        transport: "imessage",
        receivedAt: clock.now(),
        app: "ntwrk",
      };
      const stageRes = await sendTurn(s, clock, stageInput);
      expect(stageRes.status).toBe(200);
      const code = extractDraftCode((await stageRes.json()) as TurnResponse);
      expect(code, `${sc.name}: clean baseline should stage draft`).toBeDefined();

      // Safety blocker lands before confirm or replay
      await sc.corrupt(u);

      // 1) Replay of staged turn must fail closed (409)
      const replayRes = await sendTurn(s, clock, stageInput);
      expect(replayRes.status, `${sc.name}: replay must fail closed`).toBe(409);

      // 2) Confirming staged removal must NOT delete the fact
      const confirmRes = await sendTurn(s, clock, {
        ...stageInput,
        messageId: `fact-confirm-${sc.name}`,
        text: `CONFIRM FACT EDIT ${code!}`,
      });
      const confirmBody = (await confirmRes.json()) as TurnResponse;
      if (confirmBody.outcome === "handled") {
        expect(confirmBody.replyIds, `${sc.name}: held confirm must not emit reply`).toEqual([]);
      }
      const remaining = await sql`select id from network.facets where app_id = 'ntwrk' and id = ${u.factId}`;
      expect(remaining, `${sc.name}: fact must NOT be deleted while held`).toHaveLength(1);

      // 3) Listing facts while held must emit no replies
      const listRes = await sendTurn(s, clock, {
        ...stageInput,
        messageId: `fact-list-${sc.name}`,
        text: "SHOW MY FACTS",
      });
      const listBody = (await listRes.json()) as TurnResponse;
      if (listBody.outcome === "handled") {
        expect(listBody.replyIds, `${sc.name}: held list must not emit reply`).toEqual([]);
      }
    }
  }, 60_000);

  test("blocks matchable/shareable corrections and scope promotions for minor-signal, age-carryover, and verify:age:fail accounts while still allowing fact removal", async () => {
    const { s, clock } = await boot();

    const ageScenarios: {
      name: string;
      corrupt: (u: { personId: string; memberId: string }) => Promise<void>;
    }[] = [
      {
        name: "minor_signal_open",
        corrupt: async u => {
          await sql`insert into platform.person_minor_signals (person_id, at)
            values (${u.personId}::uuid, ${new Date(clock.now())})`;
        },
      },
      {
        name: "age_check_carryover",
        corrupt: async u => {
          await sql`insert into platform.age_check_carryovers (person_id, app_id)
            values (${u.personId}::uuid, 'ntwrk')`;
        },
      },
      {
        name: "age_check_carryover_cross_app",
        corrupt: async u => {
          await sql`insert into platform.age_check_carryovers (person_id, app_id)
            values (${u.personId}::uuid, 'career')`;
        },
      },
      {
        name: "verify_age_fail",
        corrupt: async u => {
          await sql`insert into network.facets (app_id, id, member_id, kind, value, tags, privacy_scope, provenance, source, confidence, status, valid_from)
            values ('ntwrk', ${`${u.memberId}:age-fail`}, ${u.memberId}, 'fact', 'Age verification failed', array['verify:age:fail']::text[], 'agent_private', 'vouched', 'stripe_identity', 1, 'confirmed', ${new Date(clock.now())})`;
        },
      },
    ];

    for (const sc of ageScenarios) {
      const u = await joinWithFact(s, clock, "ntwrk", "Maya");
      await sc.corrupt(u);

      // 1) Promoting agent_private fact to shareable must be refused
      const scopeRes = await sendTurn(s, clock, {
        from: u.e164,
        messageId: `fact-scope-${sc.name}`,
        text: "SET FACT SCOPE 1 TO shareable",
        to: null,
        channel: "blooio",
        transport: "imessage",
        receivedAt: clock.now(),
        app: "ntwrk",
      });
      const scopeBody = (await scopeRes.json()) as TurnResponse;
      expect(extractDraftCode(scopeBody), `${sc.name}: must not stage shareable scope promotion`).toBeUndefined();

      // 2) Correcting fact value to wine tasting must be refused
      const correctRes = await sendTurn(s, clock, {
        from: u.e164,
        messageId: `fact-correct-${sc.name}`,
        text: "EDIT FACT 1 TO Wine tasting and cocktails",
        to: null,
        channel: "blooio",
        transport: "imessage",
        receivedAt: clock.now(),
        app: "ntwrk",
      });
      const correctBody = (await correctRes.json()) as TurnResponse;
      expect(extractDraftCode(correctBody), `${sc.name}: must not stage fact correction`).toBeUndefined();

      // 3) Removing their own fact is still allowed
      const removeStage = await sendTurn(s, clock, {
        from: u.e164,
        messageId: `fact-remove-stage-${sc.name}`,
        text: "REMOVE FACT 1",
        to: null,
        channel: "blooio",
        transport: "imessage",
        receivedAt: clock.now(),
        app: "ntwrk",
      });
      const removeCode = extractDraftCode((await removeStage.json()) as TurnResponse);
      expect(removeCode, `${sc.name}: own fact removal should still stage`).toBeDefined();
      await sendTurn(s, clock, {
        from: u.e164,
        messageId: `fact-remove-confirm-${sc.name}`,
        text: `CONFIRM FACT EDIT ${removeCode!}`,
        to: null,
        channel: "blooio",
        transport: "imessage",
        receivedAt: clock.now(),
        app: "ntwrk",
      });
      const remaining = await sql`select id from network.facets where app_id = 'ntwrk' and id = ${u.factId}`;
      expect(remaining, `${sc.name}: own fact removal should succeed`).toHaveLength(0);
    }
  }, 60_000);
});
