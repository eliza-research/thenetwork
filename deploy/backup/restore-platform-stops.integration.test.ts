import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createNetworkCoreBridge } from "../../apps/marketing/src/network-bridge.ts";
import { installPendingPlatformStopQueue } from "../../packages/core/src/runtime/platform-suppression.ts";
import { SQL } from "../../packages/core/src/runtime/postgres.ts";
import { PgPeopleStore } from "../../packages/platform/src/pg-store.ts";
import { dropDb, migratedDb, pgAvailable } from "../../packages/platform/test/pg.ts";
import { backup } from "./backup.ts";
import { restore } from "./restore.ts";

if (!pgAvailable && process.env.REQUIRE_PG === "1") throw new Error("Postgres required");

const oldStop = "a".repeat(64);
const keptStop = "b".repeat(64);
const newStop = "c".repeat(64);
const backedUpAt = new Date("2026-11-28T07:15:00Z");
const changedAt = new Date("2026-11-29T07:15:00Z");

function pendingStops(db: SQL) {
  return db<{ phone_hash: string; reason: string; requested_at: Date; retry_at: Date }[]>`
    select phone_hash, reason, requested_at, retry_at from marketing.pending_platform_stops order by phone_hash
  `;
}

describe.skipIf(!pgAvailable)("Marketing STOP backup recovery", () => {
  const timeout = 180_000;
  const targets: string[] = [];
  let sourceUrl: string;
  let source: SQL;
  let dir: string;
  let legacyDir: string;
  let snapshot: Awaited<ReturnType<typeof pendingStops>>;
  let current: Awaited<ReturnType<typeof pendingStops>>;

  const targetUrl = (name: string) => new URL(`/restore_stop_${process.pid}_${name}`, sourceUrl).href;
  const restoreTo = async (name: string, options: { replayFrom?: string; sourceLost?: boolean; keepPrivileges?: boolean } = {}, fromDir = dir) => {
    const url = targetUrl(name);
    const db = new URL(url).pathname.slice(1);
    targets.push(url);
    const result = await restore({ serverUrl: new URL("/postgres", sourceUrl).href, db, dir: fromDir, ...options });
    expect(result.mismatches).toEqual([]);
    return new SQL(result.url);
  };

  beforeAll(async () => {
    sourceUrl = await migratedDb("restore_stop_queue");
    source = new SQL(sourceUrl);
    dir = await mkdtemp(join(tmpdir(), "restore-stop-queue-"));
    legacyDir = join(dir, "legacy");
    await source`drop table marketing.pending_platform_stops`;
    const legacy = await backup({ url: sourceUrl, outDir: legacyDir, roles: false });
    expect(Object.hasOwn(legacy.manifest.rowCounts, "marketing.pending_platform_stops")).toBe(false);
    await installPendingPlatformStopQueue(source);

    await source`insert into marketing.pending_platform_stops (phone_hash, reason, requested_at, retry_at)
      values (${oldStop}, 'operator_stop', ${backedUpAt}, ${backedUpAt}), (${keptStop}, 'marketing_stop', ${backedUpAt}, ${backedUpAt})`;
    snapshot = await pendingStops(source);
    await backup({ url: sourceUrl, outDir: dir, roles: false });

    await new PgPeopleStore(source).unsuppress(oldStop);
    await source`update marketing.pending_platform_stops set retry_at = ${changedAt} where phone_hash = ${keptStop}`;
    await source`insert into marketing.pending_platform_stops (phone_hash, reason, requested_at, retry_at)
      values (${newStop}, 'rfc8058_unsubscribe', ${changedAt}, ${changedAt})`;
    current = await pendingStops(source);
  }, timeout);

  afterAll(async () => {
    await source?.close();
    for (const url of targets) await dropDb(url);
    if (sourceUrl) await dropDb(sourceUrl);
    if (dir) await rm(dir, { recursive: true, force: true });
  }, timeout);

  test("a real restore runs only source-current Marketing STOPs after checking the dump", async () => {
    const recovered = await restoreTo("recovered", { replayFrom: sourceUrl, keepPrivileges: true });
    try {
      expect(await pendingStops(recovered)).toEqual(current);
      const bridge = createNetworkCoreBridge({ sql: recovered, clock: { now: () => changedAt.getTime() + 1_000 } });
      await bridge.retryPendingPlatformStops?.();
      expect(await recovered`select phone_hash from platform.suppression order by phone_hash`)
        .toEqual([{ phone_hash: keptStop }, { phone_hash: newStop }]);
      expect(await pendingStops(recovered)).toEqual([]);
    } finally { await recovered.close(); }
    expect(await pendingStops(source)).toEqual(current);
  }, timeout);

  test("a scratch drill keeps the snapshot STOPs after checking their row count", async () => {
    const drill = await restoreTo("drill");
    try { expect(await pendingStops(drill)).toEqual(snapshot); }
    finally { await drill.close(); }
  }, timeout);

  test("a source-lost recovery clears runnable snapshot STOPs after checking the dump", async () => {
    const lost = await restoreTo("lost", { sourceLost: true, keepPrivileges: true });
    try { expect(await pendingStops(lost)).toEqual([]); }
    finally { await lost.close(); }
  }, timeout);

  test("recovery to a pre-queue dump installs the queue and copies current STOPs", async () => {
    const legacyTarget = await restoreTo("legacy_target", { replayFrom: sourceUrl, keepPrivileges: true }, legacyDir);
    try { expect(await pendingStops(legacyTarget)).toEqual(current); }
    finally { await legacyTarget.close(); }
  }, timeout);

  test("recovery from a pre-queue source clears runnable snapshot STOPs", async () => {
    const legacy = await restoreTo("legacy", {}, legacyDir);
    await legacy.close();
    const recovered = await restoreTo("legacy_source", { replayFrom: targetUrl("legacy"), keepPrivileges: true });
    try { expect(await pendingStops(recovered)).toEqual([]); }
    finally { await recovered.close(); }
  }, timeout);
});
