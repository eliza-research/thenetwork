import { expect, test } from "vitest";
import { HOUR, SimClock } from "@thenetwork/core";
import type { SendRequest } from "../../blooio/src/types.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import { copy } from "../src/copy.ts";
import { noneYetDeliveryKey } from "../src/network.ts";
import { Mini } from "./mini.ts";

test.skipIf(!pgAvailable).each([
  ["reply", "current"],
  ["transactional", "current"],
  ["proactive", "current"],
  ["reply", "withdrawn"],
  ["transactional", "withdrawn"],
  ["proactive", "withdrawn"],
] as const)(
  "a queued none-yet notice rechecks the request at claim (%s, %s)",
  async (kind, scenario) => {
    const url = await migratedDb(`none_yet_claim_${kind}_${scenario}`);
    const clock = new SimClock(Date.UTC(2026, 10, 16, 19));
    const app = APPS.friendship;
    const appRuntime = "friendship:nyc";
    const e164 = "+12125550961";
    const calls: SendRequest[] = [];
    const adapter = new BlooioAdapter({
      app: app.id,
      from: "+12125550960",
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
      const joined = await service.accounts.join(
        app,
        { e164, personId: null },
        { firstName: "Ari", age: 30, consent: { sms: true, wording: app.consent.text } },
      );
      if (!joined.ok) throw new Error("Fixture join was refused");
      const memberId = joined.membership.memberId;
      for (const check of ["age", "liveness"] as const) {
        expect(await service.verify(staff, rt, memberId, check, "pass", "fixture verification")).toEqual({ ok: true });
      }
      await adapter.engaged(e164);

      const now = clock.now();
      const fixture = new Mini([{ id: memberId, name: "Ari", age: 30, area: "Greenpoint", interests: ["climbing"] }], {
        app: app.id,
        plans: false,
        growth: false,
      });
      fixture.clock.set(now);
      fixture.verify(memberId);
      await fixture.onboard(memberId);
      const saved = fixture.net.exportState();

      const requestId = "req_none_yet_1";
      const noticeId = noneYetDeliveryKey(requestId, memberId, 1);
      const body = copy.requestNoneYet("a climbing partner", false);
      await adapter.queue.setLineSafety("review");
      await rt.unitOfWork(net => {
        net.importState({
          ...net.exportState(),
          members: saved.members,
          requests: [
            {
              id: requestId,
              memberId,
              at: now,
              kind: "people",
              category: "hobby",
              tags: ["climbing"],
              outcome: "none",
              toldNone: true,
            },
          ],
        });
        rt.unit.sends.push({
          id: noticeId,
          memberId,
          to: e164,
          body,
          kind,
          type: "info",
          proactive: kind === "proactive",
          system: false,
          ts: now,
        });
      });
      expect(await adapter.queue.statusOf(noticeId)).toBe("retry_scheduled");

      if (scenario === "withdrawn") {
        await rt.unitOfWork(net => {
          const current = net.exportState();
          current.requests[0]!.withdrawn = true;
          current.requests[0]!.closed = true;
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
