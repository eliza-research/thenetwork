// The same rules for the in-memory store and the Postgres store (db/schema.sql). The Postgres run
// uses its own database on the local dev cluster (:54339) and is skipped without Postgres.
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { DEV_PG_PORT, devPgUp } from "../../db/dev-pg.ts";
import { pgAvailable } from "../../../apps/observatory/test/pg.ts";
import { MemoryNotifyStore, type NotifyStore } from "../src/index.ts";
import { PgNotifyStore } from "../src/pg-store.ts";

const T0 = Date.UTC(2026, 9, 8, 16);
const base = { app: "friends", eventType: "plan", urgency: "normal" as const, summary: "An update." };

function contract(name: string, make: () => Promise<NotifyStore>) {
  describe(`NotifyStore contract: ${name}`, () => {
    let s: NotifyStore;
    beforeAll(async () => { s = await make(); });

    test("dedupes items and keeps the first", async () => {
      const a = await s.addItem({ ...base, personId: "c1", subjectId: "x" }, T0);
      const b = await s.addItem({ ...base, personId: "c1", subjectId: "x", summary: "other" }, T0 + 1);
      expect(a.created).toBe(true);
      expect(b.created).toBe(false);
      expect(b.item.id).toBe(a.item.id);
      expect(b.item.summary).toBe("An update.");
      expect(a.item.id).toMatch(/^inb_\d+$/);
    });

    test("unseen, expiry, pending people, markSeen", async () => {
      const a = (await s.addItem({ ...base, personId: "c2", subjectId: "a" }, T0)).item;
      await s.addItem({ ...base, personId: "c2", subjectId: "b", expiresAt: T0 + 10 }, T0 + 1);
      expect((await s.unseen("c2", T0 + 5)).map(i => i.subjectId)).toEqual(["a", "b"]);
      expect((await s.unseen("c2", T0 + 10)).map(i => i.subjectId)).toEqual(["a"]);
      expect(await s.peopleWithPending(T0 + 5)).toContain("c2");
      expect(await s.markSeen("c2", "claude", T0 + 20, [a.id])).toEqual([a.id]);
      expect(await s.markSeen("c2", "claude", T0 + 21, [a.id])).toEqual([]);
      const [got] = await s.getItems([a.id]);
      expect(got).toMatchObject({ seenAt: T0 + 20, seenOn: "claude" });
    });

    test("deliveries: once per id, mark items notified, cap window, outcomes", async () => {
      const a = (await s.addItem({ ...base, personId: "c3", subjectId: "a" }, T0)).item;
      const d = { deliveryId: "ntf_c3a", personId: "c3", itemIds: [a.id], target: "imessage" as const, countsTowardCap: true, sentAt: T0 + 100 };
      expect(await s.recordDelivery(d, 2)).toBe(true);
      expect(await s.recordDelivery(d, 2)).toBe(false);
      expect((await s.getItems([a.id]))[0]).toMatchObject({ notifiedAt: T0 + 100, deliveryId: "ntf_c3a" });
      expect(await s.peopleWithPending(T0 + 200)).not.toContain("c3");
      expect(await s.capSendsSince("c3", T0)).toEqual([T0 + 100]);
      expect(await s.capSendsSince("c3", T0 + 101)).toEqual([]);
      expect((await s.getDelivery("ntf_c3a"))!.itemIds).toEqual([a.id]);
      expect((await s.pendingDeliveries("c3")).length).toBe(1);
      expect(await s.actOnDelivery("ntf_c3a", "imessage", T0 + 300)).toBe(true);
      expect(await s.actOnDelivery("ntf_c3a", "imessage", T0 + 301)).toBe(false);
      const b = (await s.addItem({ ...base, personId: "c3", subjectId: "b" }, T0)).item;
      await s.recordDelivery({ ...d, deliveryId: "ntf_c3b", itemIds: [b.id] }, 2);
      const expired = await s.expireDeliveries(T0 + 101, T0 + 400);
      expect(expired.map(x => x.deliveryId)).toContain("ntf_c3b");
      expect((await s.getDelivery("ntf_c3b"))!.outcome).toBe("ignored");
    });

    test("tokens: unique, first redemption kept", async () => {
      const a = (await s.addItem({ ...base, personId: "c4", subjectId: "a" }, T0)).item;
      const t = { token: "T-ABCDEF", personId: "c4", itemIds: [a.id], issuedAt: T0, expiresAt: T0 + 1000 };
      expect(await s.insertToken(t)).toBe(true);
      expect(await s.insertToken({ ...t, personId: "other" })).toBe(false);
      await s.markTokenRedeemed("T-ABCDEF", "chatgpt", T0 + 1);
      await s.markTokenRedeemed("T-ABCDEF", "claude", T0 + 2);
      expect(await s.getToken("T-ABCDEF")).toMatchObject({ personId: "c4", itemIds: [a.id], redeemedAt: T0 + 1, redeemedOn: "chatgpt" });
      expect(await s.getToken("T-ZZZZZZ")).toBeUndefined();
    });

    test("signals reflect only the first outcome of each delivery", async () => {
      const personId = "c5";
      await s.setActive(personId, "claude", true);
      await s.touch(personId, "claude", T0);
      const deliver = async (name: string, target: "claude" | "imessage", sentAt: number) => {
        const item = (await s.addItem({ ...base, personId, subjectId: name }, T0)).item;
        const deliveryId = `ntf_${name}`;
        expect(await s.recordDelivery({ deliveryId, personId, itemIds: [item.id], target, countsTowardCap: false, sentAt }, 2)).toBe(true);
        return deliveryId;
      };
      const ignored = [await deliver("first-unused", "claude", T0), await deliver("second-unused", "claude", T0)];
      const action = await deliver("used", "imessage", T0 + 1);
      expect((await s.expireDeliveries(T0 + 1, T0 + 2)).map(d => d.deliveryId).sort()).toEqual(ignored.sort());
      expect(await s.expireDeliveries(T0 + 1, T0 + 2)).toEqual([]);
      expect((await s.signals(personId))[0]).toMatchObject({ surface: "claude", active: true, ignored: 2, ignoredStreak: 2, lastUsedAt: T0 });
      expect(await s.actOnDelivery(action, "claude", T0 + 3)).toBe(true);
      expect(await s.actOnDelivery(action, "imessage", T0 + 4)).toBe(false);
      expect(await s.signals(personId)).toMatchObject([{ surface: "claude", acted: 1, ignoredStreak: 0, lastUsedAt: T0 + 3 }]);
    });

    test("expiring deliveries sent before the member used the surface again does not restart the streak", async () => {
      const personId = "c6";
      await s.setActive(personId, "claude", true);
      const deliver = async (name: string, sentAt: number) => {
        const item = (await s.addItem({ ...base, personId, subjectId: name }, T0)).item;
        expect(await s.recordDelivery(
          { deliveryId: `ntf_${name}`, personId, itemIds: [item.id], target: "claude", countsTowardCap: false, sentAt }, 2,
        )).toBe(true);
      };
      await deliver("before-use-a", T0);
      await deliver("before-use-b", T0);
      // The member uses Claude again after both sends, before the outcome sweep.
      await s.touch(personId, "claude", T0 + 24 * 3600_000);
      await s.expireDeliveries(T0 + 1, T0 + 73 * 3600_000);
      expect(await s.signals(personId)).toMatchObject(
        [{ surface: "claude", active: true, ignored: 2, ignoredStreak: 0, lastUsedAt: T0 + 24 * 3600_000 }],
      );
      // A delivery sent after that use and left unused still counts toward the streak.
      await deliver("after-use", T0 + 48 * 3600_000);
      await s.expireDeliveries(T0 + 48 * 3600_000 + 1, T0 + 121 * 3600_000);
      expect(await s.signals(personId)).toMatchObject([{ surface: "claude", ignored: 3, ignoredStreak: 1 }]);
    });
  });
}

contract("memory", async () => new MemoryNotifyStore());

if (pgAvailable) {
  const USER = process.env.USER ?? "postgres";
  const db = `notify_test_${process.pid}`;
  let store: PgNotifyStore | undefined;
  const admin = async (q: string) => {
    const sql = new SQL({ url: `postgres://${USER}@localhost:${DEV_PG_PORT}/postgres`, max: 1 });
    try { await sql.unsafe(q); } finally { await sql.close(); }
  };
  contract("postgres", async () => {
    await devPgUp();
    await admin(`drop database if exists ${db} with (force)`);
    await admin(`create database ${db}`);
    store = new PgNotifyStore(`postgres://${USER}@localhost:${DEV_PG_PORT}/${db}`);
    await store.migrate();
    await store.migrate(); // idempotent
    return store;
  });
  afterAll(async () => {
    await store?.close();
    await admin(`drop database if exists ${db} with (force)`);
  });
} else {
  test.skip("NotifyStore contract: postgres (no local Postgres)", () => {});
}
