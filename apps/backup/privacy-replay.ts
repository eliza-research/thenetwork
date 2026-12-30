import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { publicAppId, toAppId } from "../../packages/core/src/types.ts";
import { SQL } from "../../packages/core/src/runtime/postgres.ts";
import { hasPendingPlatformStopQueue } from "../../packages/core/src/runtime/platform-suppression.ts";
import { managedReplayUsesOriginalReader, replaysErasure, replaysLeave, replaysPermanentProspectSuppression, replaysSourceRow, replaysStop, restoredText, type RestoredTextStatus } from "../../packages/core/src/generated/databaseRestore.ts";
import { GATEWAY_WAITING, WAITING } from "../../packages/blooio/src/outbound-queue.ts";
import { resolveConsent, type ConsentState } from "../../packages/platform/src/consent.ts";
import { migrate } from "../../packages/db/migrate.ts";
import { sameServer } from "./lib.ts";

export interface RestoredTextsResult { textsTaken: number; textsEnded: number }
interface ProspectReplayResult { prospectSuppressions: number; prospectsPurged: number }
export interface PrivacyReplayResult extends RestoredTextsResult, ProspectReplayResult {
  consentEvents: number; bans: number; suppressions: number; erasures: number; leaves: number; stops: number;
}

const SOURCE_TEXT_COLUMNS = ["status", "attempts", "next_attempt_at", "updated_at", "lease_owner", "lease_until", "in_doubt", "provider_message_id",
  "provider_message_ids", "chat_id", "transport", "new_conversation", "reengagement", "person_cap", "sent_at", "delivered_at", "read_at",
  "ended_at", "last_error", "note", "history_recorded", "to_address", "body", "leak_released_by"];

const REPLAY_QUIET_HOLD = `,
  quiet_held = t.quiet_held or coalesce(s.quiet_held, false) or s.status = 'deferred_quiet_hours',
  admission_context_hash = case
    when s.body is null or s.to_address is null then null
    when t.admission_context_hash is not null and s.admission_context_hash is not null
      and t.admission_context_hash <> s.admission_context_hash then null
    when $1::text::jsonb ? 'admission_context_hash' then s.admission_context_hash
    when s.fingerprint = t.fingerprint then t.admission_context_hash
    else null
  end`;

async function supportsQuietHoldReplay(tx: SQL, currentSource: boolean): Promise<boolean> {
  const [{ ready }] = await tx<{ ready: boolean }[]>`select count(*) = 2 as ready from pg_attribute
    where attrelid = 'platform.outbound'::regclass and not attisdropped
      and attname in ('quiet_held', 'admission_context_hash')`;
  if (!ready && currentSource) {
    const migration = new URL("../../packages/db/migrations/0114_outbound_quiet_hold.sql", import.meta.url);
    await tx.unsafe(await readFile(migration, "utf8"));
  }
  return ready || currentSource;
}

const PARKED = ["parked_leak_review"];
const IN_DOUBT = [...GATEWAY_WAITING, "failed_unknown"];
const UNSETTLED = [...WAITING, ...PARKED, ...IN_DOUBT];

function restoredTextStatus(status: string): RestoredTextStatus {
  if (WAITING.includes(status)) return "WaitingText";
  if (PARKED.includes(status)) return "ParkedText";
  if (IN_DOUBT.includes(status)) return "InDoubtText";
  return "SettledText";
}

// spec/databaseRestore.md, "A restored text that is not settled takes the source's outcome, or ends"
async function settleRestoredTexts(tx: SQL, src: SQL | undefined, at: Date): Promise<RestoredTextsResult> {
  const unsettled = await tx`select id, status from platform.outbound where status = any(${UNSETTLED}::text[]) order by id` as { id: string; status: string }[];
  const ids = unsettled.map(r => r.id);
  const source = new Map((src && ids.length
    ? await src<{ id: string; row: string; quiet_fields: boolean }[]>`select id, to_jsonb(o)::text as row,
        to_jsonb(o) ? 'quiet_held' as quiet_fields from platform.outbound o where id = any(${ids}::text[])`
    : []).map(row => [row.id, row] as const));
  const replayQuietHold = source.size > 0 && await supportsQuietHoldReplay(tx, [...source.values()].some(row => row.quiet_fields));
  const ended: string[] = [];
  let textsTaken = 0;
  for (const { id, status } of unsettled) {
    const row = source.get(id);
    switch (restoredText(restoredTextStatus(status), src !== undefined, row !== undefined)) {
      case "TakeSourceText":
        await tx.unsafe(`update platform.outbound t
          set (${SOURCE_TEXT_COLUMNS.join(", ")}) = (${SOURCE_TEXT_COLUMNS.map(column => `s.${column}`).join(", ")})
          ${replayQuietHold ? REPLAY_QUIET_HOLD : ""}
          from jsonb_populate_record(null::platform.outbound, $1::text::jsonb) s where t.id = $2`, [row!.row, id]);
        textsTaken++;
        break;
      case "EndRestoredText": ended.push(id); break;
      case "KeepRestoredText": break;
    }
  }
  if (ended.length) await tx`update platform.outbound set status = 'expired', ended_at = ${at}, updated_at = ${at}, next_attempt_at = ${at},
    lease_owner = null, lease_until = null, to_address = case when member_id is null then null else to_address end,
    body = case when member_id is null then null else body end, note = 'restore: not settled in the source' where id = any(${ended}::text[])`;
  return { textsTaken, textsEnded: ended.length };
}

async function phoneOwners(db: SQL, hashes: string[]): Promise<Map<string, string | null>> {
  const rows = await db<{ phone_hash: string; person_id: string }[]>`
    select p.phone_hash, p.id::text as person_id from platform.people p
    where p.phone_hash = any(${db.array(hashes, "text")}) and p.deleted_at is null
      and exists (select 1 from platform.phone_identities ph where ph.person_id = p.id)
  `;
  const owners = new Map<string, string | null>();
  for (const row of rows) {
    owners.set(row.phone_hash, owners.has(row.phone_hash) ? null : row.person_id);
  }
  return owners;
}

interface ReplayEndpoint { host: string; port: string }
const WRONG_MANAGED_REPLAY_READER = "the replay reader connects to the recovered service: set RESTORE_SOURCE_DATABASE_URL to the verified original service";

async function isManagedReplayReader(source: SQL, target: SQL, sourceUrl: string, forkEndpoint: ReplayEndpoint): Promise<boolean> {
  const { hostname: host, port } = new URL(sourceUrl);
  const readerTag = `network-pitr-${randomUUID()}`;
  const [{ pid }] = await source<{ pid: number }[]>`
    select pg_backend_pid() as pid, set_config('application_name', ${readerTag}, true)
  `;
  const [{ samePostmaster }] = await target<{ samePostmaster: boolean }[]>`
    select exists (select 1 from pg_catalog.pg_stat_activity where pid = ${pid} and application_name = ${readerTag}) as "samePostmaster"
  `;
  return managedReplayUsesOriginalReader(sameServer({ host, port }, forkEndpoint), samePostmaster);
}

interface PermanentProspectSuppression {
  city: string; dedupe_hash: string; phone_hash: string | null; reason: string; permanent: boolean; created_at: Date;
}

async function checkProspectSuppressionSource(source: SQL, expectedInArchive: boolean): Promise<boolean> {
  const [table] = await source<{ relation: string | null }[]>`
    select to_regclass('platform.external_prospect_suppressions')::text as relation
  `;
  if (!table?.relation) {
    if (expectedInArchive) throw new Error("the original database is missing the prospect suppression table in the backup");
    return false;
  }
  const [access] = await source<{ complete: boolean }[]>`
    select not row_security_active('platform.external_prospect_suppressions') or (
      coalesce(pg_has_role(current_user, to_regrole('network_prospect_replay_reader'), 'USAGE'), false)
      and exists (
        select 1 from pg_policy
        where polrelid = 'platform.external_prospect_suppressions'::regclass
          and polname = 'permanent_prospect_suppression_replay'
          and polcmd = 'r' and polpermissive
          and to_regrole('network_prospect_replay_reader')::oid = any(polroles)
          and pg_get_expr(polqual, polrelid) = 'permanent'
      )
      and not exists (
        select 1 from pg_policy
        where polrelid = 'platform.external_prospect_suppressions'::regclass
          and polcmd in ('r', '*') and not polpermissive
          and exists (
            select 1 from unnest(polroles) as policy_role
            where case when policy_role = 0 then true else pg_has_role(current_user, policy_role, 'USAGE') end
          )
      )
    ) as complete
  `;
  if (!access?.complete) throw new Error("the replay login cannot read all permanent prospect suppressions");
  await source`select city, dedupe_hash, phone_hash, reason, permanent, created_at
    from platform.external_prospect_suppressions where permanent limit 0`;
  return true;
}

async function readProspectSuppressions(source: SQL, expectedInArchive: boolean): Promise<PermanentProspectSuppression[]> {
  if (!await checkProspectSuppressionSource(source, expectedInArchive)) return [];
  return source<PermanentProspectSuppression[]>`
    select distinct on (dedupe_hash) city, dedupe_hash, phone_hash, reason, permanent, created_at
    from platform.external_prospect_suppressions
    where permanent
    order by dedupe_hash, (phone_hash is not null) desc, created_at desc, city
  `;
}

async function prepareProspectSuppressionTarget(target: SQL, targetUrl: string) {
  const [schema] = await target<{ ready: boolean }[]>`
    select exists (
      select 1 from pg_constraint c
      join pg_attribute a on a.attrelid = c.conrelid and a.attname = 'dedupe_hash' and a.attnum = any(c.conkey)
      where c.conrelid = to_regclass('platform.external_prospect_suppressions')
        and c.contype in ('p', 'u') and cardinality(c.conkey) = 1
    ) as ready
  `;
  if (!schema?.ready) await migrate(targetUrl, { lockTimeout: "5s" });
}

async function replayProspectSuppressions(target: SQL, facts: PermanentProspectSuppression[], app: string): Promise<ProspectReplayResult> {
  if (!facts.length) return { prospectSuppressions: 0, prospectsPurged: 0 };
  await target`select set_config('app.current_app', ${app}, true), set_config('app.app_id', ${app}, true)`;
  await target`select pg_advisory_xact_lock(hashtextextended('network:external-prospect-retention', 0))`;
  const prior = new Map((await target<Pick<PermanentProspectSuppression, "dedupe_hash" | "phone_hash" | "permanent">[]>`
    select dedupe_hash, phone_hash, permanent from platform.external_prospect_suppressions
    where dedupe_hash = any(${facts.map(row => row.dedupe_hash)}::text[])
  `).map(row => [row.dedupe_hash, row]));
  const changed = facts.filter(row => {
    const before = prior.get(row.dedupe_hash);
    return replaysPermanentProspectSuppression(row.permanent, before?.permanent ?? false,
      row.phone_hash !== null && row.phone_hash !== before?.phone_hash);
  });
  if (changed.length) await target`
    insert into platform.external_prospect_suppressions as kept
      (city, dedupe_hash, phone_hash, reason, permanent, suppress_until, created_at)
    select city, dedupe_hash, phone_hash, reason, true, null, created_at
    from jsonb_populate_recordset(null::platform.external_prospect_suppressions, ${JSON.stringify(changed)}::text::jsonb)
    on conflict (dedupe_hash) do update set
      phone_hash = coalesce(excluded.phone_hash, kept.phone_hash),
      reason = case when kept.permanent then kept.reason else excluded.reason end,
      permanent = true,
      suppress_until = null
  `;
  const [purge] = await target<{ removed: number }[]>`
    with removed as (
      delete from platform.external_prospects p
      using platform.external_prospect_suppressions s
      where s.permanent and s.dedupe_hash = any(${facts.map(row => row.dedupe_hash)}::text[])
        and (p.dedupe_hash = s.dedupe_hash or p.phone_hash = s.phone_hash)
      returning 1
    )
    select count(*)::int as removed from removed
  `;
  return { prospectSuppressions: changed.length, prospectsPurged: purge?.removed ?? 0 };
}

export async function checkReplaySource(sourceUrl: string, managedFork?: { endpoint: ReplayEndpoint; admin: SQL }, expectsProspectStorage = false): Promise<void> {
  const source = new SQL({ url: sourceUrl, max: 1, connection: { application_name: "network-restore-preflight" } });
  try {
    const readerAllowed = await source.begin(async tx => {
      await tx`set transaction isolation level repeatable read, read only`;
      await tx`select * from platform.consent_events limit 0`;
      await tx`select * from platform.bans limit 0`;
      await tx`select * from platform.suppression limit 0`;
      await tx`select id, person_id from platform.erasure_ledger limit 0`;
      await tx`select person_id, app_id, member_id, state from platform.memberships limit 0`;
      await tx`select id, phone_hash from platform.people limit 0`;
      if (await hasPendingPlatformStopQueue(tx)) {
        await tx`select phone_hash, reason, requested_at, retry_at from marketing.pending_platform_stops limit 0`;
        const [queue] = await tx<{ pending: boolean }[]>`
          select exists (select 1 from marketing.pending_platform_stops) as pending
        `;
        if (queue?.pending) await phoneOwners(tx, []);
      }
      await checkProspectSuppressionSource(tx, expectsProspectStorage);
      return managedFork === undefined || await isManagedReplayReader(tx, managedFork.admin, sourceUrl, managedFork.endpoint);
    }).catch(cause => {
      throw new Error("cannot open the replay source before creating the scratch database: set RESTORE_SOURCE_DATABASE_URL to the original database and verify the replay login can read its privacy records", { cause });
    });
    if (!readerAllowed) throw new Error(WRONG_MANAGED_REPLAY_READER);
  } finally { await source.close(); }
}

async function reconcilePendingPlatformStops(target: SQL, source: SQL): Promise<number> {
  const pending = await hasPendingPlatformStopQueue(source)
    ? await source<{ phone_hash: string; reason: string; requested_at: Date; retry_at: Date }[]>`
        select phone_hash, reason, requested_at, retry_at from marketing.pending_platform_stops
      `
    : [];
  if (pending.length > 0) {
    const hashes = pending.map(row => row.phone_hash);
    const [current, restored] = await Promise.all([phoneOwners(source, hashes), phoneOwners(target, hashes)]);
    const conflicts = hashes.filter(hash => current.get(hash) === null || current.get(hash) !== restored.get(hash)).length;
    if (conflicts) {
      throw new Error(`Recovery found a phone assignment conflict in ${conflicts} pending Marketing STOP requests. Use a snapshot with current phone assignments.`);
    }
  }
  if (await hasPendingPlatformStopQueue(target)) await target`delete from marketing.pending_platform_stops`;
  if (pending.length === 0) return 0;
  const inserted = await target`
    insert into platform.suppression (phone_hash, reason, at)
    select phone_hash, reason, requested_at
    from jsonb_to_recordset(${JSON.stringify(pending)}::text::jsonb)
      as pending(phone_hash text, reason text, requested_at timestamptz)
    on conflict (phone_hash) do nothing
    returning phone_hash
  `;
  const pendingHashes = pending.map(row => row.phone_hash);
  await target`delete from platform.pending_texts where phone_hash = any(${pendingHashes}::text[])`;
  return inserted.length;
}

export async function settleRestoredWorkWithoutSource(o: { targetUrl: string; at: Date }): Promise<RestoredTextsResult> {
  const target = new SQL({ url: o.targetUrl, max: 1, connection: { application_name: "network-restore-texts" } });
  try {
    return await target.begin(async tx => {
      if (await hasPendingPlatformStopQueue(tx)) {
        const [{ count }] = await tx<{ count: number }[]>`select count(*)::int as count from marketing.pending_platform_stops`;
        if (count) {
          throw new Error(`Recovery found ${count} pending Marketing STOP requests without a live source. Recover the source to verify them.`);
        }
      }
      return settleRestoredTexts(tx, undefined, o.at);
    });
  }
  finally { await target.close(); }
}

type Row = Record<string, unknown>;
interface MembershipRow { person_id: string; app_id: string; member_id: string; state: string }

async function copyMissing(source: SQL, target: SQL, table: "consent_events" | "bans" | "suppression", key: "id" | "phone_hash",
  adjust: (row: Row) => Row = row => row, keep: (row: Row) => boolean = () => true): Promise<Row[]> {
  const have = new Set((await target.unsafe(`select ${key}::text as k from platform.${table}`) as { k: string }[]).map(r => r.k));
  const rows = (await source.unsafe(`select to_jsonb(t) as row from platform.${table} t order by ${key}`) as { row: Row }[])
    .map(r => r.row).filter(row => replaysSourceRow(have.has(String(row[key])))).map(adjust).filter(keep);
  if (rows.length) await target.unsafe(`insert into platform.${table} select * from jsonb_populate_recordset(null::platform.${table}, $1::text::jsonb)`, [JSON.stringify(rows)]);
  return rows;
}

// spec/databaseRestore.md, "A source row that the restored database lacks is replayed"; spec/databaseRestore.md, "An erasure after the backup is replayed"; spec/databaseRestore.md, "A leave after the backup is replayed"; spec/databaseRestore.md, "A STOP after the backup is replayed on each membership it still covers"
export async function replayPrivacy(o: { sourceUrl: string; targetUrl: string; queuedAt: Date; managedFork?: ReplayEndpoint; expectsProspectStorage?: boolean }): Promise<PrivacyReplayResult> {
  const source = new SQL({ url: o.sourceUrl, max: 1, connection: { application_name: "network-restore-replay" } });
  const target = new SQL({ url: o.targetUrl, max: 1, connection: { application_name: "network-restore-replay" } });
  try {
    return await source.begin(async src => {
      await src`set transaction isolation level repeatable read, read only`;
      if (o.managedFork && !(await isManagedReplayReader(src, target, o.sourceUrl, o.managedFork))) throw new Error(WRONG_MANAGED_REPLAY_READER);
      const prospectSuppressions = await readProspectSuppressions(src, o.expectsProspectStorage ?? false);
      if (prospectSuppressions.length) await prepareProspectSuppressionTarget(target, o.targetUrl);
      return target.begin(async tx => {
        // A restored snapshot may predate the app rename. Use the snapshot's ids for
        // consent scopes, membership comparisons and row-level access until it migrates.
        const [current] = await tx`select 1 from platform.apps where id = 'love'`;
        const restoredApp = (id: string) => {
          const app = toAppId(id);
          if (!app) throw new Error("Unknown app in privacy replay");
          return current ? app : publicAppId(app);
        };
        const consent = await copyMissing(src, tx, "consent_events", "id", row =>
          typeof row.app_id === "string" ? { ...row, app_id: restoredApp(row.app_id) } : row);
        if (consent.length) await tx`select setval(pg_get_serial_sequence('platform.consent_events', 'id'), (select max(id) from platform.consent_events))`;
        const banPeople = (await src`select distinct b.person_id::text as id, p.phone_hash from platform.bans b
          join platform.people p on p.id = b.person_id` as { id: string; phone_hash: string | null }[]);
        const sourceHash = new Map(banPeople.map(r => [r.id, r.phone_hash]));
        const known = new Set((await tx`select id::text from platform.people where id = any(${banPeople.map(r => r.id)}::uuid[])` as { id: string }[]).map(r => r.id));
        const bans = await copyMissing(src, tx, "bans", "id", row => {
          const person = typeof row.person_id === "string" ? row.person_id : null;
          if (person === null || known.has(person)) return { ...row, projection_completed_at: null };
          return { ...row, projection_completed_at: null, person_id: null, phone_hash: row.phone_hash ?? sourceHash.get(person) ?? null };
        }, row => row.person_id !== null || row.phone_hash !== null);
        for (const ban of bans) {
          const banPersonId = typeof ban.person_id === "string" ? ban.person_id : null;
          const banPhoneHash = typeof ban.phone_hash === "string" ? ban.phone_hash : null;
          await tx`update platform.share_grants set revoked_at = ${new Date(String(ban.at))}
            where revoked_at is null
              and (
                person_id = ${banPersonId}::uuid
                or (${banPhoneHash}::text is not null and person_id in (select id from platform.people where phone_hash = ${banPhoneHash}))
              )`;
          await tx`delete from platform.pending_texts where phone_hash = ${banPhoneHash}
            or phone_hash in (select phone_hash from platform.people where id = ${banPersonId}::uuid and phone_hash is not null)`;
        }
        const suppressions = await copyMissing(src, tx, "suppression", "phone_hash");
        const suppressedHashes = suppressions
          .map(row => (typeof row.phone_hash === "string" ? row.phone_hash : null))
          .filter((hash): hash is string => hash !== null);
        if (suppressedHashes.length) {
          await tx`delete from platform.pending_texts where phone_hash = any(${suppressedHashes}::text[])`;
        }
        const pendingStops = await reconcilePendingPlatformStops(tx, src);

        const ledgerHere = new Set((await tx`select id::text from platform.erasure_ledger` as { id: string }[]).map(r => r.id));
        const erasedAfter = [...new Set((await src`select id::text, person_id::text from platform.erasure_ledger order by id` as { id: string; person_id: string }[])
          .filter(r => replaysSourceRow(ledgerHere.has(r.id))).map(r => r.person_id))];
        const liveHere = new Set((await tx`select id::text from platform.people where deleted_at is null and id = any(${erasedAfter}::uuid[])` as { id: string }[]).map(r => r.id));
        const erase = erasedAfter.filter(id => replaysErasure(true, !liveHere.has(id)));

        const live = await tx<MembershipRow[]>`select person_id::text, app_id, member_id, state from platform.memberships where state <> 'removed'`;
        const before = await src<MembershipRow[]>`select person_id::text, app_id, member_id, state from platform.memberships
          where person_id = any(${[...new Set(live.map(m => m.person_id))]}::uuid[])`;
        const sourceOf = new Map(before.map(m => [`${m.person_id}/${restoredApp(m.app_id)}`, m]));
        const leave = live.filter(m => {
          const was = sourceOf.get(`${m.person_id}/${m.app_id}`);
          return replaysLeave(true, !!was, was?.state !== "removed", was?.member_id === m.member_id);
        });

        const stop: MembershipRow[] = [];
        for (const e164 of new Set(consent.filter(e => e.state === "opted_out").map(e => String(e.e164)))) {
          const scopes = new Set(consent.filter(e => e.state === "opted_out" && e.e164 === e164).map(e => typeof e.app_id === "string" ? e.app_id : null));
          const members = await tx<MembershipRow[]>`select m.person_id::text, m.app_id, m.member_id, m.state from platform.phone_identities p
            join platform.people person on person.id = p.person_id and person.deleted_at is null
            join platform.memberships m on m.person_id = p.person_id where p.e164 = ${e164} order by m.app_id`;
          for (const m of members) {
            const last = await tx<{ app_id: string | null; state: ConsentState; at: Date }[]>`
              (select app_id, state, at from platform.consent_events where e164 = ${e164} and app_id = ${m.app_id} order by at desc, id desc limit 1)
              union all
              (select app_id, state, at from platform.consent_events where e164 = ${e164} and app_id is null order by at desc, id desc limit 1)`;
            const event = (r: { state: ConsentState; at: Date }) => ({ e164, app: null, state: r.state, source: "restore", at: new Date(r.at).getTime() });
            const app = last.find(r => r.app_id !== null), global = last.find(r => r.app_id === null);
            const stillOptedOut = resolveConsent({ ...(app ? { app: event(app) } : {}), ...(global ? { global: event(global) } : {}) }) === "opted_out";
            if (replaysStop(true, scopes.has(null) || scopes.has(m.app_id), m.state !== "removed" && m.state !== "invited", stillOptedOut)) stop.push(m);
          }
        }

        const banned = new Set<string>();
        for (const ban of bans) {
          if (typeof ban.person_id === "string") banned.add(ban.person_id);
          if (typeof ban.phone_hash === "string") {
            for (const p of await tx`select id::text from platform.people where phone_hash = ${ban.phone_hash} and deleted_at is null` as { id: string }[]) banned.add(p.id);
          }
        }
        const queue = [
          ...erase.map(person => ({ kind: "erase", person_id: person, app_id: null, member_id: null })),
          ...leave.map(m => ({ kind: "leave", person_id: m.person_id, app_id: m.app_id, member_id: m.member_id })),
          ...stop.map(m => ({ kind: "stop", person_id: m.person_id, app_id: m.app_id, member_id: m.member_id })),
          ...[...banned].map(person => ({ kind: "ban", person_id: person, app_id: null, member_id: null })),
        ];
        for (const q of queue) await tx`insert into platform.privacy_replay (kind, person_id, app_id, member_id, queued_at)
          values (${q.kind}, ${q.person_id}::uuid, ${q.app_id}, ${q.member_id}, ${o.queuedAt}) on conflict do nothing`;
        if (erase.length) {
          await tx`update platform.share_grants set revoked_at = ${o.queuedAt}
            where person_id = any(${erase}::uuid[]) and revoked_at is null`;
          await tx`delete from platform.pending_texts
            where phone_hash in (select phone_hash from platform.people where id = any(${erase}::uuid[]) and phone_hash is not null)`;
          const [analyticsTables] = await tx<{ has_deks: boolean; has_manifests: boolean; has_attribution: boolean }[]>`
            select to_regclass('analytics.trajectory_deks') is not null as has_deks,
                   to_regclass('analytics.trajectory_manifests') is not null as has_manifests,
                   to_regclass('platform.signup_attribution') is not null as has_attribution`;
          if (analyticsTables?.has_deks) await tx`delete from analytics.trajectory_deks where person_id = any(${erase}::uuid[])`;
          if (analyticsTables?.has_manifests) await tx`update analytics.trajectory_manifests set person_id = null where person_id = any(${erase}::uuid[])`;
          if (analyticsTables?.has_attribution) await tx`update platform.signup_attribution set person_id = null where person_id = any(${erase}::uuid[])`;
        }
        const texts = await settleRestoredTexts(tx, src, o.queuedAt);
        const prospects = await replayProspectSuppressions(tx, prospectSuppressions, restoredApp("love"));
        return { consentEvents: consent.length, bans: bans.length, suppressions: suppressions.length + pendingStops, erasures: erase.length, leaves: leave.length, stops: stop.length, ...texts, ...prospects };
      });
    });
  } finally {
    await Promise.all([source.close(), target.close()]);
  }
}
