import { expect, test } from "vitest";
import { DAY, HOUR, MINUTE, SimClock } from "@thenetwork/core";
import type { QueueRow } from "../../blooio/src/outbound-queue.ts";
import type { SendRequest } from "../../blooio/src/types.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import { workBounceKey } from "../src/network.ts";
import { Mini, type Spec } from "./mini.ts";

const SENT_AT = Date.UTC(2026, 10, 10, 19);
const DUE_AT = SENT_AT + 7 * DAY;

test.skipIf(!pgAvailable).each([
  { name: "current reply", kind: "reply" as QueueRow["kind"], claimAt: DUE_AT - 2 * HOUR, mutate: "none" as const, expectedStatus: "sent", sent: true },
  { name: "current transactional", kind: "transactional" as QueueRow["kind"], claimAt: DUE_AT - 2 * HOUR, mutate: "none" as const, expectedStatus: "sent", sent: true },
  { name: "current proactive", kind: "proactive" as QueueRow["kind"], claimAt: DUE_AT - 2 * HOUR, mutate: "none" as const, expectedStatus: "sent", sent: true },
  { name: "outcome window open", kind: "proactive" as QueueRow["kind"], claimAt: DUE_AT, mutate: "none" as const, expectedStatus: "suppressed_ineligible", sent: false },
  { name: "stage done", kind: "transactional" as QueueRow["kind"], claimAt: DUE_AT - 2 * HOUR, mutate: "done" as const, expectedStatus: "expired", sent: false },
  { name: "feedback sent", kind: "transactional" as QueueRow["kind"], claimAt: DUE_AT - 2 * HOUR, mutate: "feedback_sent" as const, expectedStatus: "suppressed_ineligible", sent: false },
  { name: "participant dropped", kind: "reply" as QueueRow["kind"], claimAt: DUE_AT - 2 * HOUR, mutate: "drop_recipient" as const, expectedStatus: "suppressed_ineligible", sent: false },
  { name: "partner declined", kind: "proactive" as QueueRow["kind"], claimAt: DUE_AT - 2 * HOUR, mutate: "drop_partner" as const, expectedStatus: "suppressed_ineligible", sent: false },
])(
  "a queued work-intro bounce check rechecks window, stage, and roster on real Postgres ($name)", async scenario => {
    const url = await migratedDb("work_bounce_claim");
    const clock = new SimClock(DUE_AT - 3 * HOUR);
    const app = APPS.career;
    const appRuntime = "career:nyc";
    const people = [
      { name: "Mira", e164: "+12125550941", email: "mira@example.com" },
      { name: "Noah", e164: "+12125550942", email: "noah@example.com" },
    ];
    const calls: SendRequest[] = [];
    const adapter = new BlooioAdapter({ app: app.id, from: "+12125550940", clock, log: () => {}, provider: {
      kind: "sim", send: async request => {
        calls.push(request);
        return { providerMessageId: `sim:${request.idempotencyKey}`, status: "sent" };
      },
    } });
    const service = new NetworkService({ url, clock, log: () => {}, photoStorage: null, adapter, networks: [{ id: appRuntime }],
      env: { PLATFORM_ENV: "dev" }, network: { plans: false, growth: false } });
    try {
      await service.start();
      const rt = service.runtimes.get(appRuntime)!;
      const members: Spec[] = [];
      const emails: Record<string, string> = {};
      for (const { name, e164, email } of people) {
        const joined = await service.accounts.join(app, { e164, personId: null }, { firstName: name, age: 31, consent: { sms: true, wording: app.consent.text } });
        if (!joined.ok) throw new Error("Fixture join was refused");
        members.push({ id: joined.membership.memberId, name, age: 31, area: "Brooklyn Heights", interests: ["fintech", "systems"], skills: ["rust"], quietHours: [23, 7] });
        emails[joined.membership.memberId] = email;
        await adapter.engaged(e164);
      }
      const ids = members.map(m => m.id) as [string, string];
      const fixture = new Mini(
        members,
        { app: app.id, growth: false, workIntroEmailOf: id => emails[id] },
        { sendWorkEmail: req => ({ delivered: true, sentAt: req.at }) },
      );
      fixture.clock.set(SENT_AT);
      await fixture.onboard(...ids);
      const oppId = fixture.propose(ids, { category: "professional", objective: "Staff backend intro" });
      await fixture.runUntil(() => fixture.net.opps.has(oppId), 2 * DAY);
      await fixture.answerProbes(ids);
      const saved = fixture.net.exportState();
      const opp = saved.opps.find(o => o.id === oppId)!;
      expect(opp.stage).toBe("scheduled");
      opp.workIntro = { ...opp.workIntro!, channel: "WarmEmail", emailSentAt: SENT_AT, followupDueAt: DUE_AT };
      opp.feedbackSent = false;
      opp.finalized = false;

      const noticeId = workBounceKey(oppId, ids[0]);
      const body = "Did the intro to Noah come through?";
      const now = clock.now();
      await adapter.queue.setLineSafety("review");
      await rt.unitOfWork(net => {
        net.importState({ ...net.exportState(), members: saved.members, opps: saved.opps });
        rt.unit.sends.push({
          id: noticeId, memberId: ids[0], to: people[0]!.e164, body, kind: scenario.kind,
          type: "info", oppId, proactive: scenario.kind === "proactive", system: false, ts: now,
        });
      });
      expect(await adapter.queue.statusOf(noticeId)).toBe("retry_scheduled");

      if (scenario.mutate !== "none") {
        await rt.unitOfWork(net => {
          const current = net.exportState();
          const currentOpp = current.opps.find(o => o.id === oppId)!;
          if (scenario.mutate === "done") {
            currentOpp.stage = "done";
            currentOpp.feedbackSent = true;
          } else if (scenario.mutate === "feedback_sent") {
            currentOpp.feedbackSent = true;
          } else if (scenario.mutate === "drop_recipient") {
            currentOpp.participants = [ids[1]];
          } else if (scenario.mutate === "drop_partner") {
            currentOpp.status = currentOpp.status.map(([id, st]) => id === ids[1] ? [id, "no"] : [id, st]);
          }
          net.importState(current);
        });
      }

      await adapter.queue.setLineSafety(undefined);
      clock.advance(scenario.claimAt - clock.now());
      await rt.deliver();
      clock.advance(4 * MINUTE);
      await rt.deliver();
      clock.advance(4 * MINUTE);
      await rt.deliver();
      expect(await adapter.queue.statusOf(noticeId)).toBe(scenario.expectedStatus);
      expect(calls.filter(call => call.idempotencyKey === `tn:${noticeId}`)).toHaveLength(scenario.sent ? 1 : 0);
    } finally {
      await service.close();
      await dropDb(url);
    }
  },
);
