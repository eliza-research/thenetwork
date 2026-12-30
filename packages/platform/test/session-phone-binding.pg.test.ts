import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { DAY } from "../../core/src/clock.ts";
import { Accounts } from "../src/accounts.ts";
import { APPS } from "../src/apps.ts";
import { PgPeopleStore } from "../src/pg-store.ts";
import { SessionService } from "../src/sessions.ts";
import { MemoryPeopleStore, type PeopleStore } from "../src/store.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";

function runSuite(name: string, makeStore: () => Promise<{ store: PeopleStore; close?: () => Promise<void> }>) {
  describe(name, () => {
    const app = APPS.love;
    const consent = { sms: true, wording: app.consent.text } as const;
    let store: PeopleStore;
    let close: (() => Promise<void>) | undefined;
    let now = Date.UTC(2026, 10, 21, 15);
    let seq = 0;
    const phone = () => `+1212555${String(7000 + seq++).padStart(4, "0")}`;

    const world = () => {
      const accounts = new Accounts(store, { hashKey: "session-binding-fixture", now: () => now, apps: id => APPS[id] });
      const sessions = new SessionService(store, {
        secret: "session-binding-secret",
        phoneHash: e164 => accounts.phoneHash(e164),
        now: () => now,
      });
      return { accounts, sessions };
    };

    beforeAll(async () => {
      const created = await makeStore();
      store = created.store;
      close = created.close;
    }, 120_000);

    afterAll(async () => { await close?.(); });

    test("held recycled number login does not bind session to previous owner's personId", async () => {
      const { accounts, sessions } = world();
      const number = phone();
      const joined = await accounts.join(app, { e164: number, personId: null }, { firstName: "Ana", age: 31, consent });
      if (!joined.ok) throw new Error(`fixture join failed: ${joined.error}`);

      now += 400 * DAY;
      expect(await accounts.seen(number)).toBe("held");
      expect(await accounts.personFor(number)).toBeUndefined();

      const created = await sessions.create(app.id, number, null);
      const auth = await sessions.authenticate(app.id, created.token, false);
      expect(auth).toBeDefined();
      expect(auth!.session.personId).toBeNull();
    });

    test("delayed login with stale personId cannot authenticate or rotate after confirmNumberChange", async () => {
      const { accounts, sessions } = world();
      const oldPhone = phone();
      const newPhone = phone();
      const joined = await accounts.join(app, { e164: oldPhone, personId: null }, { firstName: "Bea", age: 32, consent });
      if (!joined.ok) throw new Error(`fixture join failed: ${joined.error}`);
      const owner = { e164: oldPhone, personId: joined.membership.personId };

      expect(await accounts.startNumberChange(app, owner, newPhone, true, async () => true)).toEqual({ ok: true });
      expect(await accounts.confirmNumberChange(owner, async () => true)).toEqual({
        ok: true,
        e164: newPhone,
        personId: owner.personId,
      });

      // Simulate an in-flight otp/verify that read owner.personId before confirmNumberChange completed.
      const stale = await sessions.create(app.id, oldPhone, owner.personId);
      expect(await sessions.authenticate(app.id, stale.token, false)).toBeUndefined();

      now += 2 * DAY;
      expect(await sessions.authenticate(app.id, stale.token, true)).toBeUndefined();
    });

    test("existing bound session cannot authenticate or rotate once its phone is placed on hold", async () => {
      const { accounts, sessions } = world();
      const number = phone();
      const joined = await accounts.join(app, { e164: number, personId: null }, { firstName: "Cy", age: 33, consent });
      if (!joined.ok) throw new Error(`fixture join failed: ${joined.error}`);
      const active = await sessions.create(app.id, number, joined.membership.personId);
      expect((await sessions.authenticate(app.id, active.token, false))?.session.personId).toBe(joined.membership.personId);

      await store.setPhoneHold(number, "recycled_number", now);
      expect(await sessions.authenticate(app.id, active.token, false)).toBeUndefined();

      now += 2 * DAY;
      expect(await sessions.authenticate(app.id, active.token, true)).toBeUndefined();
    });
  });
}

runSuite("session phone binding (Memory)", async () => ({ store: new MemoryPeopleStore() }));

if (pgAvailable) {
  runSuite("session phone binding (PostgreSQL)", async () => {
    const url = await migratedDb("session_phone_binding");
    const store = new PgPeopleStore(url);
    return {
      store,
      close: async () => {
        await store.close();
        await dropDb(url);
      },
    };
  });
}
