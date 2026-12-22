import { expect, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import { APPS } from "@thenetwork/platform/apps";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { NetworkService } from "../service/service.ts";

async function afterUnlock(first: NetworkService, action: () => Promise<void>, next: () => Promise<void>) {
  const { store } = first.main;
  const lock = store.withLock;
  let ran = false;
  store.withLock = async <T>(fn: () => Promise<T>) => {
    const result = await lock(fn);
    if (!ran) {
      ran = true;
      await next();
    }
    return result;
  };
  try {
    await action();
    expect(ran).toBe(true);
  } finally {
    store.withLock = lock;
  }
}

for (const order of ["automatic hold then lift", "lift then automatic hold", "global staff hold then lift"] as const) {
  test.skipIf(!pgAvailable)(`two replicas preserve quarantine state for ${order}`, async () => {
    const url = await migratedDb("auto_quarantine");
    const clock = new SimClock(Date.UTC(2026, 10, 16, 16));
    const app = APPS.friendship;
    const scope = order === "global staff hold then lift" ? "*" : app.id;
    const staff = { id: "fixture-staff", roles: ["safety" as const], grants: [{ role: "safety" as const, app: scope }], via: "sso" as const };
    const replica = () => new NetworkService({
      url, clock, log: () => {}, photoStorage: null, env: { PLATFORM_ENV: "dev" },
      networks: [{ id: "friendship:nyc", matchingEnabled: false }],
    });
    const a = replica(), b = replica();
    try {
      await a.start();
      await b.start();
      const join = await a.accounts.join(app, { e164: "+12125550144", personId: null },
        { firstName: "Ari", age: 30, consent: { sms: true, wording: app.consent.text } });
      if (!join.ok) throw new Error("Fixture join refused");
      const { memberId, personId } = join.membership;
      const active = async () => !!(await b.accounts.activeSafetyQuarantine(personId));
      const sync = (service: NetworkService) => service["syncAutoSafetyQuarantine"](service.main, memberId);
      const hold = async (service: NetworkService) => {
        await service.main.unitOfWork(net => net.trust.add(memberId, clock.now(), "staff_hold", 6));
        await sync(service);
        expect(await active()).toBe(true);
      };
      const lift = async (service: NetworkService) => {
        expect(await active()).toBe(true);
        clock.advance(1000);
        expect(await service.liftHold(staff, memberId, "Reviewed", service.main)).toEqual({ ok: true });
      };
      if (order === "global staff hold then lift") {
        await afterUnlock(a, async () => {
          expect(await a.hold(staff, a.main, memberId, "Pending review")).toMatchObject({ ok: true });
        }, () => lift(b));
      } else {
        await hold(a);
        if (order === "automatic hold then lift") await afterUnlock(a, () => sync(a), () => lift(b));
        else await afterUnlock(a, () => lift(a), async () => {
          expect(await active()).toBe(false);
          clock.advance(1000);
          await hold(b);
        });
      }
      const held = order === "lift then automatic hold";
      expect(await b.main.readState(net => net.trust.level(memberId))).toBe(held ? "hold" : "ok");
      expect(await active()).toBe(held);
    } finally {
      await Promise.all([a.close(true), b.close(true)]);
      await dropDb(url);
    }
  });
}
