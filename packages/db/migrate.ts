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

interface SqlGuardContext { markers: string[] }

function decodeSqlStringEscapes(body: string, kind: string): string {
  if (kind === "e") {
    return body.replace(/\\(x[0-9a-fA-F]{1,2}|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|[0-7]{1,3}|[\s\S])/g, (_match, esc: string) => {
      if (esc[0] === "x" || esc[0] === "u" || esc[0] === "U") return String.fromCodePoint(parseInt(esc.slice(1), 16));
      if (/^[0-7]+$/.test(esc)) return String.fromCodePoint(parseInt(esc, 8));
      const simple: Record<string, string> = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f" };
      return simple[esc] ?? esc;
    });
  }
  if (kind === "u") {
    return body.replace(/\\(\+[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|\\|[\s\S])/g, (_match, esc: string) => {
      if (esc[0] === "+") return String.fromCodePoint(parseInt(esc.slice(1), 16));
      if (/^[0-9a-fA-F]{4}$/.test(esc)) return String.fromCodePoint(parseInt(esc, 16));
      return esc;
    });
  }
  return body;
}

function sqlSegmentBefore(out: string): string {
  return out.slice(out.lastIndexOf(";") + 1);
}

function sqlLiteralIsExecutable(out: string): boolean {
  if (/(?<![A-Za-z0-9_$])(?:do(?:\s+language\s+(?:"(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*))?|as|execute)\s*\(?\s*$/i.test(out)) return true;
  const segment = sqlSegmentBefore(out);
  if (!/(?<![A-Za-z0-9_$])execute(?![A-Za-z0-9_$])/i.test(segment)) return false;
  if (/\|\|\s*$/.test(out)) return true;
  if (!/\b(?:format|concat)\s*\(/i.test(segment)) return false;
  let depth = 0;
  for (const ch of segment) {
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
  }
  return depth > 0;
}

function sqlAssignmentTarget(out: string): string | undefined {
  const segment = sqlSegmentBefore(out);
  const assigned = [...segment.matchAll(/(?:^|[^A-Za-z0-9_$])([A-Za-z_][A-Za-z0-9_$]*)(?:\s+[A-Za-z_][A-Za-z0-9_$]*(?:\s*\([^)]*\))?)?\s*:=/g)];
  if (assigned.length > 0) return assigned[assigned.length - 1]![1]!.toLowerCase();
  const plain = /^\s*(?:declare\s+)?(?:[A-Za-z_][A-Za-z0-9_$]*\s+)?([A-Za-z_][A-Za-z0-9_$]*)\s*=(?!=)/i.exec(segment);
  return plain?.[1]?.toLowerCase();
}

function stripSqlCommentsAndStrings(text: string, ctx: SqlGuardContext): string {
  let out = "";
  let i = 0;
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
      if (sqlLiteralIsExecutable(out)) {
        out += " " + stripSqlCommentsAndStrings(body, ctx) + " ";
      } else if (sqlAssignmentTarget(out)) {
        ctx.markers.push(stripSqlCommentsAndStrings(body, ctx));
        out += "\u0001" + (ctx.markers.length - 1) + "\u0002";
      } else {
        out += " ";
      }
      continue;
    }
    if (text[i] === '"') {
      const unicode = /(?<![A-Za-z0-9_$])[uU]&$/.test(out);
      if (unicode) out = out.slice(0, -2);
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
      out += unicode ? decodeSqlStringEscapes(ident, "u") : ident;
      continue;
    }
    if (text[i] === "'") {
      const prefix = /(?<![A-Za-z0-9_$])([eE]|[uU]&|[bBxX])$/.exec(out);
      const kind = prefix ? (prefix[1]![0]!.toLowerCase() === "e" ? "e" : prefix[1]!.toLowerCase().startsWith("u") ? "u" : "plain") : "plain";
      if (prefix) out = out.slice(0, out.length - prefix[1]!.length);
      i++;
      let body = "";
      while (i < text.length) {
        if (kind === "e" && text[i] === "\\") { body += text.slice(i, i + 2); i += 2; continue; }
        if (text[i] === "'") {
          if (text[i + 1] === "'") { body += "'"; i += 2; continue; }
          i++;
          break;
        }
        body += text[i];
        i++;
      }
      const decoded = decodeSqlStringEscapes(body, kind);
      const joined = /\|\|\s*$/.test(out);
      if (sqlLiteralIsExecutable(out)) {
        if (joined) out = out.replace(/\s*\|\|\s*$/, "");
        out += joined ? stripSqlCommentsAndStrings(decoded, ctx) : " " + stripSqlCommentsAndStrings(decoded, ctx) + " ";
      } else if (sqlAssignmentTarget(out)) {
        ctx.markers.push(stripSqlCommentsAndStrings(decoded, ctx));
        out += "\u0001" + (ctx.markers.length - 1) + "\u0002";
      } else {
        out += " ";
      }
      continue;
    }
    out += text[i];
    i++;
  }
  return out;
}

function expandSqlFormatConcat(text: string): string {
  let result = text;
  for (let round = 0; round < 20; round++) {
    const match = /\b(format|concat)\s*\(/i.exec(result);
    if (!match) break;
    const open = match.index + match[0].length - 1;
    let depth = 0;
    let close = -1;
    const parts: string[] = [];
    let partStart = open + 1;
    for (let i = open; i < result.length; i++) {
      const ch = result[i]!;
      if (ch === "(") depth++;
      else if (ch === ")") {
        depth--;
        if (depth === 0) { close = i; parts.push(result.slice(partStart, i)); break; }
      } else if (ch === "," && depth === 1) {
        parts.push(result.slice(partStart, i));
        partStart = i + 1;
      }
    }
    if (close === -1) break;
    let expanded: string;
    if (match[1]!.toLowerCase() === "concat") {
      expanded = parts.join("");
    } else {
      const args = parts.slice(1);
      let next = 0;
      expanded = (parts[0] ?? "").replace(/%(\d+)\$[IsL]|%[IsL]|%%/g, (whole, pos?: string) => {
        if (whole === "%%") return "%";
        const arg = pos ? args[Number(pos) - 1] : args[next++];
        return arg === undefined ? "" : arg.trim();
      });
    }
    result = result.slice(0, match.index) + " " + expanded + " " + result.slice(close + 1);
  }
  return result;
}

function evalChrExpression(expr: string): number | undefined {
  const cleaned = expr.replace(/::\s*[A-Za-z_][A-Za-z0-9_ ]*/g, "").trim();
  if (!/^[0-9a-fA-FxX+\-*()\s]+$/.test(cleaned)) return undefined;
  let pos = 0;
  function skip(): void { while (cleaned[pos] === " ") pos++; }
  function parseExpr(): number | undefined {
    let value = parseTerm();
    if (value === undefined) return undefined;
    while (true) {
      skip();
      const op = cleaned[pos];
      if (op !== "+" && op !== "-") return value;
      pos++;
      const rhs = parseTerm();
      if (rhs === undefined) return undefined;
      value = op === "+" ? value + rhs : value - rhs;
    }
  }
  function parseTerm(): number | undefined {
    let value = parseFactor();
    if (value === undefined) return undefined;
    while (true) {
      skip();
      if (cleaned[pos] !== "*") return value;
      pos++;
      const rhs = parseFactor();
      if (rhs === undefined) return undefined;
      value = value * rhs;
    }
  }
  function parseFactor(): number | undefined {
    skip();
    if (cleaned[pos] === "(") {
      pos++;
      const value = parseExpr();
      skip();
      if (cleaned[pos] !== ")") return undefined;
      pos++;
      return value;
    }
    if (cleaned[pos] === "-") {
      pos++;
      const value = parseFactor();
      return value === undefined ? undefined : -value;
    }
    const match = /^(?:0[xX][0-9a-fA-F]+|\d+)/.exec(cleaned.slice(pos));
    if (!match) return undefined;
    pos += match[0].length;
    return Number(match[0]);
  }
  const value = parseExpr();
  skip();
  return value !== undefined && pos === cleaned.length ? value : undefined;
}

function decodeChrCalls(segment: string): string {
  let result = "";
  let i = 0;
  while (i < segment.length) {
    const match = /\bchr\s*\(/i.exec(segment.slice(i));
    if (!match) { result += segment.slice(i); break; }
    const start = i + match.index;
    const open = start + match[0].length - 1;
    let depth = 0;
    let close = -1;
    for (let j = open; j < segment.length; j++) {
      if (segment[j] === "(") depth++;
      else if (segment[j] === ")") {
        depth--;
        if (depth === 0) { close = j; break; }
      }
    }
    if (close === -1) { result += segment.slice(i); break; }
    const value = evalChrExpression(segment.slice(open + 1, close));
    result += segment.slice(i, start) + (value !== undefined && value >= 0 && value <= 0x10ffff ? String.fromCodePoint(value) : segment.slice(start, close + 1));
    i = close + 1;
  }
  return result.replace(/\|\|/g, "");
}

export function assertMigrationTextAllowed(text: string, id: string): void {
  const ctx: SqlGuardContext = { markers: [] };
  const stripped = stripSqlCommentsAndStrings(text, ctx);
  const main = expandSqlFormatConcat(stripped.replace(/\u0001\d+\u0002/g, " "));
  const executeSegments = main.match(/\bexecute\b[^;]*/gi) ?? [];
  const executedVars = new Set<string>();
  for (const segment of executeSegments) {
    for (const match of segment.matchAll(/\b([A-Za-z_][A-Za-z0-9_$]*)\b/g)) {
      const name = match[1]!.toLowerCase();
      if (!["execute", "format", "concat", "chr", "using"].includes(name)) executedVars.add(name);
    }
  }
  const appended: string[] = [];
  for (const name of executedVars) {
    const assigned = [...stripped.matchAll(new RegExp("\\b" + name + "\\b(?:\\s+[A-Za-z_][A-Za-z0-9_$]*(?:\\s*\\([^)]*\\))?)?\\s*:=\\s*([^;]*)", "gi"))];
    const plain = [...stripped.matchAll(new RegExp("(?:^|;|\\bbegin\\b|\\bdeclare\\b)\\s*(?:[A-Za-z_][A-Za-z0-9_$]*\\s+)?" + name + "\\s*=(?!=)\\s*([^;]*)", "gi"))];
    const all = [...assigned, ...plain].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    const rhs = all[all.length - 1]?.[1];
    if (rhs === undefined) continue;
    const resolved = rhs.replace(/\u0001(\d+)\u0002/g, (_match, idx: string) => ctx.markers[Number(idx)] ?? " ");
    appended.push(" execute " + decodeChrCalls(expandSqlFormatConcat(resolved)) + ";");
  }
  const decoded = main.replace(/\bexecute\b[^;]*/gi, segment => decodeChrCalls(segment)) + appended.join("");
  const collapsed = main.replace(/\bexecute\b[^;]*/gi, segment => decodeChrCalls(segment).replace(/\s+/g, "")) + appended.join("").replace(/\s+/g, "");
  if (/\bpg_replication_origin_session_reset\s*\(/i.test(decoded) || /pg_replication_origin_session_reset\(/i.test(collapsed)) throw new Error("migration " + id + " calls pg_replication_origin_session_reset and is refused before connecting");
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
