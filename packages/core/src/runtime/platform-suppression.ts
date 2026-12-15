import type { SQL } from "./postgres.ts";

export async function lockPlatformSuppression(tx: SQL, phoneHash: string): Promise<void> {
  if (typeof phoneHash !== "string" || !phoneHash.trim()) throw new Error("platform suppression needs a phone hash");
  phoneHash = phoneHash.trim();
  await tx`select pg_advisory_xact_lock(hashtextextended(${`platform-suppression:${phoneHash}`}, 0))`;
}

export async function hasPendingPlatformStopQueue(tx: SQL): Promise<boolean> {
  const [queue] = await tx<{ present: boolean }[]>`
    select exists (
      select 1 from pg_catalog.pg_class c
      join pg_catalog.pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'marketing' and c.relname = 'pending_platform_stops'
    ) as present
  `;
  return queue?.present ?? false;
}

export async function discardPendingPlatformStop(tx: SQL, phoneHash: string): Promise<void> {
  if (typeof phoneHash !== "string" || !phoneHash.trim()) throw new Error("platform suppression needs a phone hash");
  phoneHash = phoneHash.trim();
  if (await hasPendingPlatformStopQueue(tx)) {
    await tx`delete from marketing.pending_platform_stops where phone_hash = ${phoneHash}`;
  }
}
