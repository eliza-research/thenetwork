#!/usr/bin/env -S node --import=tsx
// The SQL migration runner (runbook-real 1.2; platform plan 2.7). One ledger table
// (public.__migrations), one transaction, one advisory lock, so two processes never apply the same
// migration twice.
//   pnpm run db:migrate                  # the local dev database (starts the dev cluster)
//   pnpm run db:migrate -- --url <url>   # another database (local hosts only, as seed.ts)
//
// migrations() lists all baselines and service schemas in execution order.
// Add each schema change in a new numbered migration. Applied migrations keep their original IDs.
import { fileAt } from "../core/src/runtime/files.ts";
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { SQL, lockDatabaseMigrations } from "../core/src/runtime/postgres.ts";

const REPO = resolve(import.meta.dirname, "../..");
export const MIGRATIONS_DIR = join(import.meta.dirname, "migrations");
export const DEV_PG_PORT = Number(process.env.OBSERVATORY_PG_PORT?.trim() || 54339);
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Query parameters that name a different endpoint than the URL authority the
 * local-only CLI guard reads (the same overrides pgEnv honours for libpq tools:
 * host, port and dbname, plus hostaddr and a service definition). A URL that
 * carries one is not the local database its hostname claims, so the CLI
 * refuses it instead of migrating wherever the override points.
 */
const ENDPOINT_OVERRIDES = new Set(["host", "hostaddr", "port", "dbname", "service"]);

export function isLocalMigrateUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (!LOOPBACK.has(parsed.hostname)) return false;
  for (const key of parsed.searchParams.keys()) {
    if (ENDPOINT_OVERRIDES.has(key.toLowerCase())) return false;
  }
  return true;
}

/** Old and new schemas share the role catalog. Coordinate dev schema changes in one database. */
export async function withDevMigrationLock<T>(url: string, action: () => Promise<T>): Promise<T> {
  const coordinator = new URL(url);
  if (!LOOPBACK.has(coordinator.hostname) || Number(coordinator.port) !== DEV_PG_PORT) return action();
  coordinator.pathname = "/postgres";
  const admin = new SQL({ url: coordinator.href, max: 1 });
  try {
    return await admin.begin(async lock => {
      await lock`set local lock_timeout = '60s'`;
      await lock`select pg_advisory_xact_lock(hashtext('thenetwork:dev-pg:roles'))`;
      return action();
    });
  } finally {
    await admin.close();
  }
}

export interface Migration { id: string; file: string; repeatable: boolean }

export function migrations(): Migration[] {
  const files = readdirSync(MIGRATIONS_DIR);
  checkMigrationFileNames(files);
  const numbered = files
    .filter(f => /^\d{4}_[a-z0-9_]+\.sql$/.test(f))
    .sort()
    .map(f => ({ id: f.replace(/\.sql$/, ""), file: join(MIGRATIONS_DIR, f), repeatable: false }));
  checkNumbers(numbered.map(m => m.id));
  return [
    { id: "0001_network_schema", file: join(import.meta.dirname, "schema.sql"), repeatable: true },
    { id: "0002_network_state", file: join(REPO, "packages", "network", "db", "network-state.sql"), repeatable: true },
    ...numbered,
    // The MCP server's OAuth schema (packages/mcp/db/oauth.sql): repeatable, after the roles exist, so a
    // deployed service login never needs CREATE rights (the service no longer creates it at boot there).
    { id: "9001_oauth_schema", file: join(REPO, "packages", "mcp", "db", "oauth.sql"), repeatable: true },
    // The single inbox (packages/notify/db/schema.sql): repeatable and idempotent, grants to network_service.
    { id: "9002_notify_schema", file: join(REPO, "packages", "notify", "db", "schema.sql"), repeatable: true },
    { id: "9003_notify_retention", file: join(REPO, "packages", "notify", "db", "retention.sql"), repeatable: false },
  ];
}

/** Reserved numbers: the baselines and the repeatable schemas outside migrations/. */
const RESERVED = new Set(["0001", "0002", "9001", "9002", "9003", "9004", "9005"]);
export function checkMigrationFileNames(files: readonly string[]): void {
  const bad = files.filter(f => /\.sql$/i.test(f) && !/^\d{4}_[a-z0-9_]+\.sql$/.test(f)).sort();
  if (bad.length) throw new Error(`migrations: ${bad.join(", ")} in ${MIGRATIONS_DIR} do not match NNNN_name.sql and would never run. Rename each file to NNNN_name.sql with the next free number.`);
}

/**
 * Refuse two numbered migrations with the same NNNN prefix (two branches that each took the next
 * number), and a numbered file that takes a reserved number. The ledger keys on the full id, so the
 * runner would apply both, but their order would depend only on the name after the prefix. Fix it by
 * giving the later file the next free number. A database that already applied the file under its old
 * id runs it again under the new id, so a renumbered migration must be idempotent (create ... if not
 * exists, on conflict do nothing), or the old ledger row must be renamed in the same change.
 */
export function checkNumbers(ids: string[]): void {
  const seen = new Map<string, string>();
  const bad: string[] = [];
  for (const id of ids) {
    const n = id.slice(0, 4);
    if (RESERVED.has(n)) bad.push(`${id} uses the reserved number ${n}`);
    const prev = seen.get(n);
    if (prev) bad.push(`${prev} and ${id} share the number ${n}`);
    else seen.set(n, id);
  }
  if (bad.length) throw new Error(`migrations: duplicate or reserved numbers in ${MIGRATIONS_DIR}: ${bad.join("; ")}. Give the later file the next free number.`);
}

/**
 * Ledger ids of migrations that moved to a free number when two branches used the same number.
 * A database that applied a file under its old id keeps that row under the new id, so the file does not run twice.
 */
export const RENUMBERED: ReadonlyArray<readonly [string, string]> = [
  ["0073_erasure_ledger", "0074_erasure_ledger"],
  ["0075_photo_reservation", "0076_photo_reservation"],
  ["0076_profile_suggestion_source_time", "0077_profile_suggestion_source_time"],
  ["0077_photo_upload_links", "0078_photo_upload_links"],
  ["0078_person_minor_signals", "0079_person_minor_signals"],
  ["0079_profile_suggestion_legacy_source_time", "0080_profile_suggestion_legacy_source_time"],
  ["0080_agent_opt_out_signals_applied", "0081_agent_opt_out_signals_applied"],
  ["0081_person_birth_readings", "0082_person_birth_readings"],
  ["0082_matching_ages_birth", "0083_matching_ages_birth"],
  ["0083_photo_offers", "0084_photo_offers"],
  ["0084_teen_pool_holds", "0085_teen_pool_holds"],
  ["0085_photo_relay_screen", "0086_photo_relay_screen"],
  ["0086_relay_holds_closed", "0087_relay_holds_closed"],
  ["0087_teen_pair_avoid_phone_move", "0088_teen_pair_avoid_phone_move"],
  ["0088_photo_offer_end_facts", "0089_photo_offer_end_facts"],
  ["0089_review_judgments", "0090_review_judgments"],
  ["0090_console_teen_reads", "0091_console_teen_reads"],
  ["0091_platform_minor_signal_read", "0092_platform_minor_signal_read"],
  ["0092_privacy_support_requests", "0093_privacy_support_requests"],
  ["0093_privacy_replay_stop_and_claim", "0094_privacy_replay_stop_and_claim"],
  ["0094_matching_signup_eligibility", "0095_matching_signup_eligibility"],
  ["0137_monthly_gatherings_multi_city_app", "0139_monthly_gatherings_multi_city_app"],
];

const checksum = (text: string) => createHash("sha256").update(text).digest("hex");

export interface MigrateResult { applied: string[]; skipped: string[] }

/** Apply every pending migration in order, in one transaction under an advisory lock. */
export async function migrate(url: string, opts: { reset?: boolean; lockTimeout?: string; log?: (s: string) => void } = {}): Promise<MigrateResult> {
  const list = migrations();
  const texts = await Promise.all(list.map(m => fileAt(m.file).text()));
  const sql = new SQL({ url, max: 1 });
  const out: MigrateResult = { applied: [], skipped: [] };
  try {
    await withDevMigrationLock(url, () => sql.begin(async tx => {
      // Fail fast instead of waiting forever when another process holds a lock on the schema.
      if (opts.lockTimeout) await tx.unsafe(`set local lock_timeout = '${opts.lockTimeout.replace(/[^0-9a-z]/gi, "")}'`);
      await lockDatabaseMigrations(tx);
      if (opts.reset) await tx.unsafe("drop schema if exists network cascade; drop schema if exists platform cascade; drop schema if exists notify cascade; drop schema if exists marketing cascade; drop schema if exists analytics cascade; drop table if exists public.__migrations");
      await tx.unsafe(`create table if not exists public.__migrations (
        id text primary key, checksum text not null, repeatable boolean not null default false, applied_at timestamptz not null default now())`);
      for (const [from, to] of RENUMBERED.slice().reverse()) {
        await tx`update public.__migrations set id = ${to} where id = ${from}
          and not exists (select 1 from public.__migrations where id = ${to})`;
      }
      const done = new Map<string, string>();
      for (const r of await tx`select id, checksum from public.__migrations`) done.set(r.id, r.checksum);
      for (let i = 0; i < list.length; i++) {
        const m = list[i], sum = checksum(texts[i]);
        const prev = done.get(m.id);
        if (prev === sum || (prev !== undefined && !m.repeatable)) {
          if (prev !== sum) opts.log?.(`warning: ${m.id} changed after it ran; add a new migration instead`);
          out.skipped.push(m.id);
          continue;
        }
        if (m.id === "0136_retire_member_rewards") {
          const guardedTables = [
            "network.capital_events",
            "corp.treasury_ledger",
            "corp.ownership_units",
            "corp.member_assembly_votes",
            "corp.sponsorship_deals",
            "corp.demand_offers",
            "corp.compute_batches",
            "corp.missions",
            "corp.video_sessions",
            "corp.evolution_proposals",
            "corp.flywheel_exports",
            "corp.cost_per_mau_daily",
          ] as const;
          for (const table of guardedTables) {
            const [legacy] = await tx`select to_regclass(${table}) is not null as present`;
            if (!legacy?.present) continue;
            await tx.unsafe(`lock table ${table} in access exclusive mode`);
            const [check] = await tx.unsafe<{ filtered: boolean; populated: boolean }[]>(
              `select row_security_active('${table}') as filtered, exists(select 1 from ${table}) as populated`,
            );
            if (check?.filtered || check?.populated) {
              throw new Error(`Cannot confirm ${table} is empty. Review the existing records before retirement.`);
            }
          }
        }
        await tx.unsafe(texts[i]);
        await tx`insert into public.__migrations (id, checksum, repeatable) values (${m.id}, ${sum}, ${m.repeatable})
          on conflict (id) do update set checksum = excluded.checksum, applied_at = now()`;
        out.applied.push(m.id);
        opts.log?.(`applied ${m.id}`);
      }
    }));
  } finally {
    await sql.close();
  }
  return out;
}

async function runCli(): Promise<void> {
  const { parseArgs } = await import("node:util");
  const { values: a } = parseArgs({ options: { url: { type: "string" }, reset: { type: "boolean", default: false } } });
  const parseHost = (u: string): string | null => {
    try {
      return new URL(u).hostname;
    } catch {
      return null;
    }
  };
  let url = a.url?.trim() || process.env.NETWORK_DATABASE_URL?.trim();
  if (!url) {
    const { DEV_PG_URL, devPgUp } = await import("./dev-pg.ts");
    await devPgUp();
    url = DEV_PG_URL;
  }
  const host = parseHost(url);
  if (!host) {
    console.error("refusing to migrate malformed database URL");
    process.exit(1);
  }
  if (!isLocalMigrateUrl(url)) {
    console.error(`refusing to migrate non-local database ${host}`);
    process.exit(1);
  }
  const r = await migrate(url, { reset: a.reset, log: s => console.log(s) });
  console.log(JSON.stringify(r));
  process.exit(0);
}

if (import.meta.main) {
  void runCli().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
