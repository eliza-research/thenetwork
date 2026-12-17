#!/usr/bin/env -S node --import=tsx
// The SQL migration runner (runbook-real 1.2; platform plan 2.7). One ledger table
// (public.__migrations), one transaction, one advisory lock, so two processes never apply the same
// migration twice.
//   pnpm run db:migrate                  # the local dev database (starts the dev cluster)
//   pnpm run db:migrate -- --url <url>   # another database (local hosts only, as seed.ts)
//
// Order:
//   0001 packages/db/schema.sql       (baseline, repeatable)
//   0002 packages/network/db/network-state.sql    (baseline, repeatable; PgStore.migrate() also runs it)
//   0003+ packages/db/migrations/NNNN_name.sql (each runs once)
//   9001 packages/mcp/db/oauth.sql                 (the MCP OAuth schema; repeatable, last)
// A repeatable baseline runs again when its text changes: both files only create what is missing,
// so they keep working for the code and tests that apply them directly. New changes go in a new
// numbered file in migrations/, never in a baseline.
import { fileAt } from "../core/src/runtime/files.ts";
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { SQL, lockDatabaseMigrations } from "../core/src/runtime/postgres.ts";

const REPO = resolve(import.meta.dirname, "../..");
export const MIGRATIONS_DIR = join(import.meta.dirname, "migrations");
export const DEV_PG_PORT = Number(process.env.OBSERVATORY_PG_PORT?.trim() || 54339);
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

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
 * Ledger ids of migrations that moved to the next free number when 0073_qsm_state_machine_fixes took 0073.
 * A database that applied a file under its old id keeps that row under the new id, so the file does not run twice.
 */
export const RENUMBERED: ReadonlyArray<readonly [string, string]> = [
  ["0073_erasure_ledger", "0074_erasure_ledger"],
  ["0074_capital_event_seq", "0075_capital_event_seq"],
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
];

const checksum = (text: string) => createHash("sha256").update(text).digest("hex");

function stripSqlCommentsAndStrings(text: string): string {
  let out = "";
  let i = 0;
  let formatArgsSeen = 0;
  const inlineFormatArg = (body: string): boolean => {
    const at = out.toLowerCase().lastIndexOf("format(");
    if (at === -1 || !/,\s*[eE]?$/.test(out)) return false;
    if (!/(?:(?<![A-Za-z0-9_])execute\s*\(?\s*|:=\s*|(?:^|;|\bbegin\b)\s*[A-Za-z_][A-Za-z0-9_$]*\s*=\s*)$/i.test(out.slice(0, at))) return false;
    const rest = out.slice(at);
    if (!/%(?:\d+\$)?[sIL]/.test(rest)) return false;
    formatArgsSeen++;
    let match: RegExpExecArray | null = null;
    const positional = /%(\d+)\$([sIL])/g;
    let candidate: RegExpExecArray | null;
    while ((candidate = positional.exec(rest)) !== null) {
      if (Number(candidate[1]) === formatArgsSeen) { match = candidate; break; }
    }
    if (!match) match = /%(?!\d+\$)([sIL])/.exec(rest);
    if (!match) return false;
    const kind = match[2] ?? match[1];
    const value = kind === "L" ? "''" : stripSqlCommentsAndStrings(body);
    out = out.slice(0, at) + rest.slice(0, match.index) + value + rest.slice(match.index + match[0].length) + " ";
    return true;
  };
  while (i < text.length) {
    const two = text.slice(i, i + 2);
    if (two === "--") {
      while (i < text.length && text[i] !== "\n") i++;
      out += " ";
      continue;
    }
    if (two === "/*") {
      let depth = 1;
      i += 2;
      while (i < text.length && depth > 0) {
        if (text.slice(i, i + 2) === "/*") { depth++; i += 2; }
        else if (text.slice(i, i + 2) === "*/") { depth--; i += 2; }
        else i++;
      }
      out += " ";
      continue;
    }
    const dollar = /^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/.exec(text.slice(i));
    if (dollar) {
      const start = i + dollar[0].length;
      const end = text.indexOf(dollar[0], start);
      const body = end === -1 ? text.slice(start) : text.slice(start, end);
      i = end === -1 ? text.length : end + dollar[0].length;
      const executable = /(?<![A-Za-z0-9_])(?:do(?:\s+language\s+(?:"(?:""|[^"])+"|[A-Za-z_][A-Za-z0-9_$]*))?|execute(?:\s*\(\s*)?(?:\s*format\s*\(\s*)?|as)\s*$/i.test(out) || /(?<![A-Za-z0-9_])execute\b[^;]*\|\|\s*$/i.test(out) || /:=\s*$/.test(out) || /(?:^|;|\bbegin\b)\s*[A-Za-z_][A-Za-z0-9_$]*\s*=\s*$/i.test(out) || /\bdeclare\b[^;]*\bdefault\s*$/i.test(out);
      const joined = /\|\|\s*$/.test(out);
      if (executable && joined) out = out.replace(/\s*\|\|\s*$/, "");
      if (/format\s*\(\s*$/i.test(out)) formatArgsSeen = 0;
      if (!executable && inlineFormatArg(body)) continue;
      out += executable ? (joined ? stripSqlCommentsAndStrings(body) : " " + stripSqlCommentsAndStrings(body) + " ") : " ";
      continue;
    }
    if (text[i] === '"') {
      i++;
      let ident = "";
      while (i < text.length) {
        if (text[i] === '"') {
          if (text[i + 1] === '"') { ident += '"'; i += 2; continue; }
          i++;
          break;
        }
        ident += text[i];
        i++;
      }
      if (/(?<![A-Za-z0-9_])[uU]&$/.test(out)) {
        out = out.slice(0, -2);
        ident = ident.replace(/\\\+([0-9A-Fa-f]{6})|\\([0-9A-Fa-f]{4})|\\\\/g, (_match, six: string | undefined, four: string | undefined) => six || four ? String.fromCodePoint(parseInt(six ?? four!, 16)) : "\\");
      }
      out += ident;
      continue;
    }
    if (text[i] === "'") {
      const escaped = /[eE]/.test(text[i - 1] ?? "") && !/[A-Za-z0-9_]/.test(text[i - 2] ?? "");
      i++;
      let body = "";
      while (i < text.length) {
        if (escaped && text[i] === "\\") {
          const rest = text.slice(i + 1);
          const hex = /^x([0-9A-Fa-f]{1,2})/.exec(rest);
          const unicode = /^u([0-9A-Fa-f]{4})/.exec(rest) ?? /^U([0-9A-Fa-f]{8})/.exec(rest);
          const octal = /^([0-7]{1,3})/.exec(rest);
          if (hex) { body += String.fromCodePoint(parseInt(hex[1], 16)); i += 1 + hex[0].length; }
          else if (unicode) { body += String.fromCodePoint(Math.min(parseInt(unicode[1], 16), 0x10ffff)); i += 1 + unicode[0].length; }
          else if (octal) { body += String.fromCodePoint(parseInt(octal[1], 8)); i += 1 + octal[0].length; }
          else { body += text[i + 1] ?? ""; i += 2; }
          continue;
        }
        if (text[i] === "'") {
          if (text[i + 1] === "'") { body += "'"; i += 2; continue; }
          i++;
          break;
        }
        body += text[i];
        i++;
      }
      let chain = /^\s*\|\|\s*(?:[eE]?'((?:''|[^'])*)'|chr\s*\(\s*(\(?\s*(?:0[xX][0-9A-Fa-f]+|[0-9]+)(?:\s*(?:\*|\+|-|\/|%)\s*\(?\s*(?:0[xX][0-9A-Fa-f]+|[0-9]+)\s*\)?|\s*::\s*(?:int|integer|bigint|smallint)\b)*\s*\)?)\s*\))/i.exec(text.slice(i));
      while (chain) {
        body += chain[1] !== undefined ? chain[1].replace(/''/g, "'") : (() => { const code = evalChrExpr(chain[2]); return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : " "; })();
        i += chain[0].length;
        chain = /^\s*\|\|\s*(?:[eE]?'((?:''|[^'])*)'|chr\s*\(\s*(\(?\s*(?:0[xX][0-9A-Fa-f]+|[0-9]+)(?:\s*(?:\*|\+|-|\/|%)\s*\(?\s*(?:0[xX][0-9A-Fa-f]+|[0-9]+)\s*\)?|\s*::\s*(?:int|integer|bigint|smallint)\b)*\s*\)?)\s*\))/i.exec(text.slice(i));
      }
      if (/(?<![A-Za-z0-9_])[uU]&$/.test(out)) {
        out = out.slice(0, -2);
        body = body.replace(/\\\+([0-9A-Fa-f]{6})|\\([0-9A-Fa-f]{4})|\\\\/g, (_match, six: string | undefined, four: string | undefined) => six || four ? String.fromCodePoint(parseInt(six ?? four!, 16)) : "\\");
      }
      const executable = /(?<![A-Za-z0-9_])(?:do(?:\s+language\s+(?:"(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*))?|execute(?:\s*\(\s*)?(?:\s*format\s*\(\s*)?|as)\s*[eE]?$/i.test(out) || /(?<![A-Za-z0-9_])execute\b[^;]*\|\|\s*[eE]?$/i.test(out) || /:=\s*[eE]?$/.test(out) || /(?:^|;|\bbegin\b)\s*[A-Za-z_][A-Za-z0-9_$]*\s*=\s*[eE]?$/i.test(out) || /\bdeclare\b[^;]*\bdefault\s*[eE]?$/i.test(out) || /(?:^|;|\bbegin\b)[^;]*:=[^;]*\|\|\s*[eE]?$/i.test(out);
      const joined = /\|\|\s*[eE]?$/.test(out);
      if (executable && joined) out = out.replace(/\s*\|\|\s*[eE]?$/, "");
      if (/format\s*\(\s*[eE]?$/i.test(out)) formatArgsSeen = 0;
      if (!executable && inlineFormatArg(body)) continue;
      out += executable ? (joined ? stripSqlCommentsAndStrings(body) : " " + stripSqlCommentsAndStrings(body) + " ") : " ";
      continue;
    }
    out += text[i];
    i++;
  }
  return out;
}

function evalChrExpr(expr: string): number {
  let pos = 0;
  function skip(): void { while (pos < expr.length && /\s/.test(expr[pos]!)) pos++; }
  function parseFactor(): number {
    skip();
    let value: number;
    if (expr[pos] === "(") { pos++; value = parseExpr(); skip(); if (expr[pos] === ")") pos++; }
    else if (expr[pos] === "-" || expr[pos] === "+") { const sign = expr[pos] === "-" ? -1 : 1; pos++; value = sign * parseFactor(); }
    else {
      const match = /^(?:0[xX][0-9A-Fa-f]+|[0-9]+)/.exec(expr.slice(pos));
      value = match ? (/^0[xX]/.test(match[0]) ? parseInt(match[0], 16) : Number(match[0])) : Number.NaN;
      pos += match ? match[0].length : 1;
    }
    skip();
    const cast = /^::\s*(?:int|integer|bigint|smallint)\b/i.exec(expr.slice(pos));
    if (cast) pos += cast[0].length;
    return value;
  }
  function parseTerm(): number {
    let value = parseFactor();
    for (;;) {
      skip();
      const op = expr[pos];
      if (op !== "*" && op !== "/" && op !== "%") return value;
      pos++;
      const rhs = parseFactor();
      value = op === "*" ? value * rhs : op === "/" ? Math.trunc(value / rhs) : value % rhs;
    }
  }
  function parseExpr(): number {
    let value = parseTerm();
    for (;;) {
      skip();
      const op = expr[pos];
      if (op !== "+" && op !== "-") return value;
      pos++;
      const rhs = parseTerm();
      value = op === "+" ? value + rhs : value - rhs;
    }
  }
  return parseExpr();
}

function decodeChrCalls(segment: string): string {
  return segment
    .replace(/\bchr\s*\(\s*(\(?\s*(?:0[xX][0-9A-Fa-f]+|[0-9]+)(?:\s*(?:\*|\+|-|\/|%)\s*\(?\s*(?:0[xX][0-9A-Fa-f]+|[0-9]+)\s*\)?|\s*::\s*(?:int|integer|bigint|smallint)\b)*\s*\)?)\s*\)/gi, (_match, expr: string) => { const code = evalChrExpr(expr); return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : " "; })
    .replace(/\|\|/g, "");
}

function literalDecodedCalls(text: string): string {
  const lit = (s: string) => s.replace(/''/g, "'");
  const parts: string[] = [];
  for (const m of text.matchAll(/\breverse\s*\(\s*'((?:''|[^'])*)'\s*\)/gi)) parts.push([...lit(m[1])].reverse().join(""));
  for (const m of text.matchAll(/\btranslate\s*\(\s*'((?:''|[^'])*)'\s*,\s*'((?:''|[^'])*)'\s*,\s*'((?:''|[^'])*)'\s*\)/gi)) {
    const from = lit(m[2]); const to = lit(m[3]);
    parts.push([...lit(m[1])].map(ch => { const at = from.indexOf(ch); return at === -1 ? ch : (to[at] ?? ""); }).join(""));
  }
  for (const m of text.matchAll(/\breplace\s*\(\s*'((?:''|[^'])*)'\s*,\s*'((?:''|[^'])*)'\s*,\s*'((?:''|[^'])*)'\s*\)/gi)) {
    const from = lit(m[2]);
    if (from) parts.push(lit(m[1]).split(from).join(lit(m[3])));
  }
  if (/\bdblink\s*\(/i.test(text)) {
    for (const m of text.matchAll(/'((?:''|[^'])*)'/g)) parts.push(lit(m[1]));
  }
  return parts.join("\n");
}

const DENIED_MIGRATION_FUNCTIONS = ["pg_blocking_pids", "pg_get_wal_replay_pause_state", "pg_current_wal_insert_lsn", "pg_current_wal_flush_lsn", "pg_stat_get_backend_query_start", "pg_stat_get_backend_start", "pg_safe_snapshot_blocking_pids", "pg_snapshot_blocking_pids", "pg_stat_get_db_xact_commit", "pg_stat_get_db_deadlocks", "pg_stat_get_function_calls", "pg_stat_get_analyze_count", "pg_stat_get_last_analyze_time"];

export function assertMigrationTextAllowed(text: string, id: string): void {
  const stripped = stripSqlCommentsAndStrings(text);
  const literalCalls = literalDecodedCalls(text);
  const decoded = stripped.replace(/(?:\bexecute\b|:=)[^;]*/gi, segment => decodeChrCalls(segment));
  const collapsed = decoded.replace(/\s+/g, "\u0001");
  for (const denied of DENIED_MIGRATION_FUNCTIONS) {
    const spaced = denied.split("").join("\\u0001?");
    const tableRef = new RegExp(`\\b(?:create[\\s\\u0001]+table|insert[\\s\\u0001]+into|create[\\s\\u0001]+(?:unique[\\s\\u0001]+)?index[\\s\\u0001]+(?:if[\\s\\u0001]+not[\\s\\u0001]+exists[\\s\\u0001]+)?(?:[A-Za-z_][A-Za-z0-9_]*[\\s\\u0001]+)?on|references|drop[\\s\\u0001]+function|(?:grant|revoke)[^;]*?[\\s\\u0001]on[\\s\\u0001]+function|comment[\\s\\u0001]+on[\\s\\u0001]+function|alter[\\s\\u0001]+function)[\\s\\u0001]+(?:if[\\s\\u0001]+not[\\s\\u0001]+exists[\\s\\u0001]+)?(?:[A-Za-z_][A-Za-z0-9_]*[\\s\\u0001]*\\.[\\s\\u0001]*)?${denied}[\\s\\u0001]*\\(`, "gi");
    const decodedCalls = decoded.replace(tableRef, "table_ref (");
    const collapsedCalls = collapsed.replace(tableRef, "table_ref (");
    const spliced = decodeChrCalls(decodedCalls).replace(/;\s*([A-Za-z_][A-Za-z0-9_$]*)\s*(?::=|=)\s*(?:\1)?\s*/g, "").replace(/\s+/g, "");
    if (new RegExp(`\\b${denied}\\s*\\(`, "i").test(decodedCalls) || new RegExp(`(?<![A-Za-z0-9_])${spaced}\\u0001*\\(`, "i").test(collapsedCalls) || new RegExp(`(?<!_)${denied}\\(`, "i").test(spliced) || new RegExp(`\\b${denied}\\s*\\(`, "i").test(literalCalls)) throw new Error(`migration ${id} calls ${denied} and is refused before connecting`);
  }
}

export interface MigrateResult { applied: string[]; skipped: string[] }

/** Apply every pending migration in order, in one transaction under an advisory lock. */
export async function migrate(url: string, opts: { reset?: boolean; lockTimeout?: string; log?: (s: string) => void } = {}): Promise<MigrateResult> {
  const list = migrations();
  const texts = await Promise.all(list.map(m => fileAt(m.file).text()));
  for (let i = 0; i < list.length; i++) assertMigrationTextAllowed(texts[i], list[i].id);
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
  if (!LOOPBACK.has(host)) {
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
