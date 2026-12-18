import type { SQL } from "../../core/src/runtime/postgres.ts";
import { isAppId, type AppId } from "../../platform/src/apps.ts";
import type { BoundedHomeHelpConsent, HomeHelpConsentKey } from "../src/bounded-home-help-consent.ts";
import { boundedHomeHelpConsentCard } from "./bounded-home-help-consent-command.ts";
import { BlooioAdapter } from "./channel.ts";
import type { NetworkRuntime } from "./runtime.ts";

const NOTICE_PREFIX = "home-help-consent:";
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const MEMBER_ID = /^[A-Za-z0-9][A-Za-z0-9:_-]{0,199}$/;
const MAX_EPOCH_MS = 8_640_000_000_000_000;
const MAX_REVISION = 2_147_483_647;

const validEpochMs = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_EPOCH_MS;

const validRevision = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= MAX_REVISION;

const validMemberId = (value: unknown): value is string =>
  typeof value === "string" && MEMBER_ID.test(value);

const validTextToken = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max && value === value.trim() && !/[\u0000-\u001f\u007f]/u.test(value);

function validProviderIds(value: unknown): boolean {
  if (!Array.isArray(value) || value.length < 1 || value.length > 64) return false;
  const seen = new Set<string>();
  for (const id of value) {
    if (!validTextToken(id, 200) || seen.has(id)) return false;
    seen.add(id);
  }
  return true;
}

export function homeHelpNoticeId(deliveryId: string): string | undefined {
  if (typeof deliveryId !== "string" || !deliveryId.startsWith(NOTICE_PREFIX)) return;
  const id = deliveryId.slice(NOTICE_PREFIX.length);
  if (UUID.test(id)) return id;
}

/** Lock the plan's people in the same order as approval before the queue locks the recipient. */
export async function lockHomeHelpNoticeRoster(tx: SQL, app: AppId, noticeId: string, recipient: string): Promise<void> {
  if (!isAppId(app) || typeof noticeId !== "string" || !UUID.test(noticeId) || !validMemberId(recipient)) return;
  await tx`select person.id from network.bounded_home_help_consent notice
    join network.bounded_home_help plan on plan.app_id=notice.app_id and plan.id=notice.plan_id and plan.revision=notice.revision
    join platform.memberships member on member.app_id=plan.app_id and (member.member_id=plan.requester_id or member.member_id=any(plan.helper_ids))
    join platform.people person on person.id=member.person_id
    where notice.app_id=${app} and notice.notice_id=${noticeId}::uuid and notice.recipient_id=${recipient}
    order by person.id for update of person`;
}

/** Restore accepted deliveries from the durable provider receipt, including a worker restart. */
export async function reconcileHomeHelpDelivery(tx: SQL, store: BoundedHomeHelpConsent, app: AppId, recipient?: string, plan?: HomeHelpConsentKey): Promise<void> {
  if (!isAppId(app)) return;
  let recordSentByIdFn: BoundedHomeHelpConsent["recordSentById"];
  let recipientFilter: string | null = null;
  let planIdFilter: string | null = null;
  let planRevisionFilter: number | null = null;
  try {
    if (!store || typeof store !== "object") return;
    const candidateRecordSent = store.recordSentById;
    if (typeof candidateRecordSent !== "function") return;
    recordSentByIdFn = candidateRecordSent;
    if (recipient !== undefined) {
      if (!validMemberId(recipient)) return;
      recipientFilter = recipient;
    }
    if (plan !== undefined) {
      if (!plan || typeof plan !== "object" || Array.isArray(plan)) return;
      const planApp = plan.app;
      const planId = plan.id;
      const planRevision = plan.revision;
      if (planApp !== app || typeof planId !== "string" || !UUID.test(planId) || !validRevision(planRevision)) return;
      planIdFilter = planId;
      planRevisionFilter = planRevision;
    }
  } catch {
    return;
  }
  const rows = await tx<{ notice_id: string; recipient_id: string; sent_at: Date; provider_message_ids: unknown }[]>`select c.notice_id,c.recipient_id,o.sent_at,o.provider_message_ids
    from network.bounded_home_help_consent c join platform.outbound o on o.app_id=c.app_id and o.member_id=c.recipient_id
      and o.id=${NOTICE_PREFIX} || c.notice_id::text
    where c.app_id=${app} and c.phase='Pending' and o.sent_at is not null
      and o.status in ('accepted','sent','delivered','read') and jsonb_typeof(o.provider_message_ids)='array' and jsonb_array_length(o.provider_message_ids)>=1
      and not exists (
        select 1 from jsonb_array_elements(o.provider_message_ids) as elem
        where jsonb_typeof(elem)<>'string' or btrim(elem #>> '{}')='' or (elem #>> '{}')<>btrim(elem #>> '{}')
      )
      and (${recipientFilter}::text is null or c.recipient_id=${recipientFilter})
      and (${planIdFilter}::uuid is null or (c.plan_id=${planIdFilter}::uuid and c.revision=${planRevisionFilter}::int))
    order by o.sent_at,o.id limit 20`;
  for (const row of rows) {
    const sentAt = row.sent_at instanceof Date ? row.sent_at.getTime() : Number.NaN;
    if (!UUID.test(row.notice_id) || !validMemberId(row.recipient_id) || !validEpochMs(sentAt) || !validProviderIds(row.provider_message_ids)) continue;
    await recordSentByIdFn.call(store, tx, app, row.notice_id, row.recipient_id, sentAt);
  }
}

/** An approval from before this worker started gets the same consent cycle as a new approval. */
export async function stageApprovedHomeHelp(rt: NetworkRuntime, store: BoundedHomeHelpConsent, now: number): Promise<void> {
  if (!validEpochMs(now)) return;
  let app: AppId;
  let runScoped: NetworkRuntime["scoped"];
  let runStage: BoundedHomeHelpConsent["stage"];
  try {
    if (!rt || typeof rt !== "object" || !store || typeof store !== "object") return;
    const candidateApp = rt.app?.id;
    const candidateScoped = rt.scoped;
    const candidateStage = store.stage;
    if (!isAppId(candidateApp) || typeof candidateScoped !== "function" || typeof candidateStage !== "function") return;
    app = candidateApp;
    runScoped = candidateScoped.bind(rt);
    runStage = candidateStage.bind(store);
  } catch {
    return;
  }
  const keys = await runScoped(tx => tx<{ id: string; revision: number }[]>`select p.id,p.revision from network.bounded_home_help p
    where p.app_id=${app} and p.phase='Approved' and p.expires_at>${new Date(now)} and not exists (
      select 1 from network.bounded_home_help_consent c where c.app_id=p.app_id and c.plan_id=p.id and c.revision=p.revision)
    order by p.expires_at,p.id limit 20`);
  for (const key of keys) {
    if (typeof key.id !== "string" || !UUID.test(key.id) || !validRevision(key.revision)) continue;
    await runScoped(tx => runStage(tx, { app, id: key.id, revision: key.revision }));
  }
}

/** The actual recipient runtime is the sole owner of its outreach counters and stable queue row. */
export async function queueReviewedHomeHelp(rt: NetworkRuntime, store: BoundedHomeHelpConsent, homes: readonly string[], now: number): Promise<void> {
  if (!validEpochMs(now)) return;
  let app: AppId;
  let runScoped: NetworkRuntime["scoped"];
  let runUnitOfWork: NetworkRuntime["unitOfWork"];
  let resolveAddress: NetworkRuntime["addressOf"];
  let readPendingNotice: BoundedHomeHelpConsent["pendingNoticeById"];
  let cleanHomes: string[];
  try {
    if (!rt || typeof rt !== "object" || !store || typeof store !== "object" || !(rt.adapter instanceof BlooioAdapter)) return;
    const candidateApp = rt.app?.id;
    const candidateScoped = rt.scoped;
    const candidateUnitOfWork = rt.unitOfWork;
    const candidateAddressOf = rt.addressOf;
    const candidatePendingNotice = store.pendingNoticeById;
    if (!isAppId(candidateApp) || typeof candidateScoped !== "function" || typeof candidateUnitOfWork !== "function"
      || typeof candidateAddressOf !== "function" || typeof candidatePendingNotice !== "function"
      || !homes || typeof (homes as Iterable<unknown>)[Symbol.iterator] !== "function") {
      return;
    }
    const deduped: string[] = [];
    for (const city of homes) {
      if (validTextToken(city, 64) && !deduped.includes(city)) deduped.push(city);
    }
    if (deduped.length === 0) return;
    app = candidateApp;
    runScoped = candidateScoped.bind(rt);
    runUnitOfWork = candidateUnitOfWork.bind(rt);
    resolveAddress = candidateAddressOf.bind(rt);
    readPendingNotice = candidatePendingNotice.bind(store);
    cleanHomes = deduped;
  } catch {
    return;
  }
  const candidates = await runScoped(tx => tx<{ notice_id: string; recipient_id: string }[]>`select c.notice_id,c.recipient_id
    from network.bounded_home_help_consent c join network.bounded_home_help p on p.app_id=c.app_id and p.id=c.plan_id and p.revision=c.revision
    join network.members member on member.app_id=c.app_id and member.id=c.recipient_id
    where c.app_id=${app} and c.phase='Pending' and p.phase='Approved' and p.expires_at>${new Date(now)} and member.home_city = any(${tx.array(cleanHomes, "TEXT")})
      and (c.recipient_id=p.requester_id or exists (select 1 from network.bounded_home_help_consent owner
        where owner.app_id=c.app_id and owner.plan_id=c.plan_id and owner.revision=c.revision and owner.recipient_id=p.requester_id and owner.phase='Accepted'))
      and not exists (select 1 from network.messages m where m.app_id=c.app_id and m.id=${NOTICE_PREFIX} || c.notice_id::text)
    order by p.expires_at,c.notice_id limit 20`);
  for (const { notice_id: id, recipient_id: recipient } of candidates) {
    if (!UUID.test(id) || !validMemberId(recipient)) continue;
    await runUnitOfWork(async net => {
      const deliveryId = `${NOTICE_PREFIX}${id}`;
      const notice = await runScoped(async tx => {
        const [stored] = await tx`select 1 from network.messages where app_id=${app} and id=${deliveryId}`;
        if (!stored) return readPendingNotice(tx, app, id, recipient);
      });
      if (!notice || notice.app !== app || notice.noticeId !== id || notice.recipientId !== recipient || !validTextToken(resolveAddress(recipient), 64)) return;
      net.askReviewedHomeHelpConsent({ recipientId: recipient, role: notice.role, deliveryId, body: boundedHomeHelpConsentCard(notice) });
    });
  }
}
