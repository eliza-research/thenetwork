// spec/interruptionFeedback.md, "Sample a confirmed invitation after its own answer"
// The survey can go out only when the member has no open question. A survey that
// waits in the outbound queue must recheck that at claim time: a member who has
// since been asked a probe question, or who is answering a safety question,
// does not receive the survey on top of it.
import { expect, test } from "vitest";
import { HOUR, SimClock } from "@thenetwork/core";
import type { SendRequest } from "../../blooio/src/types.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import { Mini } from "./mini.ts";

test.skipIf(!pgAvailable)("a queued invitation survey does not arrive while the member has another open question", async () => {
  const url = await migratedDb("interruption_survey_claim");
  const sql = new SQL(url);
  const clock = new SimClock(Date.UTC(2026, 10, 16, 19));
  const app = APPS.friendship;
  const calls: SendRequest[] = [];
  const adapter = new BlooioAdapter({ app: app.id, from: "+12125550980", clock, log: () => {},
    provider: { kind: "sim", async send(request) {
      calls.push(request);
      return { providerMessageId: `sim:${request.idempotencyKey}`, status: "sent", acceptedAt: clock.now() };
    } },
  });
  const service = new NetworkService({ url, clock, photoStorage: null, notify: false, log: () => {}, adapter: () => adapter,
    env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: "synthetic-interruption-survey-claim" },
    networks: [{ id: "friendship:nyc", matchingEnabled: false }], network: { plans: false, growth: false, runHour: 16 },
  });
  try {
    await service.start();
    const members = [];
    for (const [name, e164] of [["Ari", "+12125550981"], ["Bea", "+12125550982"], ["Cal", "+12125550983"]] as const) {
      const joined = await service.accounts.join(app, { e164, personId: null }, { firstName: name, age: 30, consent: { sms: true, wording: app.consent.text } });
      if (!joined.ok) throw new Error(`Fixture join refused for ${name}: ${joined.error}`);
      members.push({ id: joined.membership.memberId, name, e164, age: 30 });
    }
    const [ari, bea, cal] = members as [typeof members[0], typeof members[0], typeof members[0]];
    const mini = new Mini(members, { app: app.id });
    await mini.onboard(ari.id, bea.id, cal.id);
    const first = mini.propose([ari.id, bea.id]);
    const second = mini.propose([cal.id, ari.id]);
    expect(await mini.runUntil(() => mini.net.opps.has(first) && mini.net.opps.has(second))).toBe(true);

    const saved = mini.net.exportState();
    // Each sampled member already answered their invitation; the first pair's
    // opportunity is closed, as after a decline.
    saved.opps.find(o => o.id === first)!.stage = "closed";
    const answeredAt = clock.now() - 25 * HOUR;
    for (const member of saved.members) {
      member.awaiting = undefined;
      member.openAskAt = undefined;
      member.pendingSafety = undefined;
      member.interruptionSurvey = { opportunityId: member.id === cal.id ? second : first, answeredAt };
    }
    const rt = service.runtimeFor(app.id)!;
    await rt.unitOfWork(net => net.importState({ ...net.exportState(), members: saved.members, opps: saved.opps }));
    await adapter.lineSafety("review", "fixture");
    await service.tick();
    const queued = await sql<{ id: string; member_id: string }[]>`select id, member_id from network.messages
      where app_id=${app.id} and direction='outbound' and body like 'Was that invitation worth%' order by member_id`;
    expect(queued).toHaveLength(3);
    for (const row of queued) expect(await adapter.queue.statusOf(row.id)).toBe("retry_scheduled");

    // While the surveys wait, Ari is asked a probe question and Cal is asked
    // who a safety report is about. Bea still has no open question.
    clock.advance(HOUR);
    await rt.unitOfWork(net => {
      const state = net.exportState();
      state.members.find(m => m.id === ari.id)!.awaiting = { kind: "probe", oppId: second, at: clock.now() };
      state.members.find(m => m.id === cal.id)!.pendingSafety = { verb: "report", kind: "other", at: clock.now(), targets: [ari.id] };
      net.importState(state);
    });

    await adapter.queue.setLineSafety(undefined);
    clock.advance(HOUR);
    await rt.deliver();
    await rt.deliver();
    const attempted = () => calls.filter(call => call.text.startsWith("Was that invitation worth")).map(call => call.to);
    for (const row of queued) {
      const [stored] = await sql`select status,note from platform.outbound where id=${row.id}`;
      expect(stored?.status, JSON.stringify(stored)).toBe(row.member_id === bea.id ? "sent" : "suppressed_ineligible");
    }
    expect(attempted()).toEqual([bea.e164]);
  } finally {
    await service.close();
    await sql.close();
    await dropDb(url);
  }
}, 120_000);
