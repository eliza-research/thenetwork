import { expect, test } from "vitest";
import { HOUR, SimClock } from "@thenetwork/core";
import type { SendRequest } from "../../blooio/src/types.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import { copy } from "../src/copy.ts";
import { crewFormedPrefix } from "../src/network.ts";
import { Mini, type Spec } from "./mini.ts";

test.skipIf(!pgAvailable).each([
  ["reply", "current"],
  ["transactional", "current"],
  ["proactive", "current"],
  ["reply", "ended"],
  ["transactional", "ended"],
  ["proactive", "left"],
] as const)(
  "a queued crew-formed notice rechecks the crew at claim (%s, %s)",
  async (kind, scenario) => {
    const url = await migratedDb(`crew_formed_claim_${kind}_${scenario}`);
    const clock = new SimClock(Date.UTC(2026, 10, 16, 19));
    const app = APPS.friendship;
    const appRuntime = "friendship:nyc";
    const people = [
      { name: "Ari", e164: "+12125550971" },
      { name: "Bren", e164: "+12125550972" },
      { name: "Cory", e164: "+12125550973" },
    ];
    const calls: SendRequest[] = [];
    const adapter = new BlooioAdapter({
      app: app.id,
      from: "+12125550970",
      clock,
      log: () => {},
      provider: {
        kind: "sim",
        send: async request => {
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
      adapter,
      networks: [{ id: appRuntime }],
      env: { PLATFORM_ENV: "dev" },
      network: { plans: false, growth: false },
    });
    try {
      await service.start();
      const rt = service.runtimes.get(appRuntime)!;
      const staff = {
        id: "fixture-staff",
        roles: ["safety" as const],
        grants: [{ role: "safety" as const, app: app.id }],
        via: "sso" as const,
      };
      const members: Spec[] = [];
      for (const { name, e164 } of people) {
        const joined = await service.accounts.join(
          app,
          { e164, personId: null },
          { firstName: name, age: 30, consent: { sms: true, wording: app.consent.text } },
        );
        if (!joined.ok) throw new Error("Fixture join was refused");
        for (const check of ["age", "liveness"] as const) {
          expect(await service.verify(staff, rt, joined.membership.memberId, check, "pass", "fixture verification")).toEqual({ ok: true });
        }
        members.push({ id: joined.membership.memberId, name, age: 30, area: "Greenpoint", interests: ["climbing"] });
        await adapter.engaged(e164);
      }
      const ids = members.map(m => m.id) as [string, string, string];
      const recipient = ids[1];
      const now = clock.now();
      const fixture = new Mini(members, { app: app.id, plans: false, growth: false });
      fixture.clock.set(now);
      fixture.verify(...ids);
      await fixture.onboard(...ids);
      const saved = fixture.net.exportState();

      const crewId = "crew_formed_01";
      const crew = {
        id: crewId,
        activityId: "climbing",
        city: "nyc" as const,
        members: [...ids],
        cadenceDays: 7,
        hostRotation: [...ids],
        sessions: [],
        handedOff: false,
        slot: { start: now },
      };
      const noticeId = `${crewFormedPrefix}${crewId}:${recipient}:1`;
      await adapter.queue.setLineSafety("review");
      await rt.unitOfWork(net => {
        net.importState({
          ...net.exportState(),
          members: saved.members,
          plans: { ...saved.plans!, crews: [crew] },
        });
        rt.unit.sends.push({
          id: noticeId,
          memberId: recipient,
          to: people[1]!.e164,
          body: copy.crewFormed("climbing"),
          kind,
          type: "info",
          proactive: kind === "proactive",
          system: false,
          ts: now,
        });
      });
      expect(await adapter.queue.statusOf(noticeId)).toBe("retry_scheduled");

      if (scenario === "ended") {
        await rt.unitOfWork(net => {
          const current = net.exportState();
          current.plans!.crews = [];
          net.importState(current);
        });
      } else if (scenario === "left") {
        await rt.unitOfWork(net => {
          const current = net.exportState();
          current.plans!.crews[0]!.members = current.plans!.crews[0]!.members.filter(id => id !== recipient);
          net.importState(current);
        });
      }

      await adapter.queue.setLineSafety(undefined);
      clock.advance(HOUR);
      await rt.deliver();
      await rt.deliver();

      const sent = scenario === "current";
      expect(await adapter.queue.statusOf(noticeId)).toBe(sent ? "sent" : "suppressed_ineligible");
      expect(calls.filter(call => call.idempotencyKey === `tn:${noticeId}`)).toHaveLength(sent ? 1 : 0);
    } finally {
      await service.close();
      await dropDb(url);
    }
  },
  120_000,
);
