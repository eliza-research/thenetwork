import { JOB_INTENT } from "@thenetwork/engine/src/packs/peon/schema.ts";
import { effectiveStandingControl, reconcileLegacyIntent, type IntentControl } from "../../core/src/generated/standingIntentManagement.ts";
import type { SQL } from "../../core/src/runtime/postgres.ts";
import { standingIntentDeadline } from "../../core/src/standing-intent.ts";
import { isAppId } from "../../platform/src/apps.ts";
import type { NetworkState } from "../src/network.ts";

interface IntentRow {
  id: string;
  member_id: string;
  status: string;
  details: string | null;
  created_at: Date;
  horizon_days: number;
  had_row_at_save: boolean;
}

const MAX_TIMESTAMP_MS = 253_402_300_799_999;
const CONTROL_CHAR = /[\u0000-\u001f\u007f]/u;
const LONE_SURROGATE = /(?:[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF])/;

function validTimestamp(at: unknown): at is number {
  return typeof at === "number" && Number.isSafeInteger(at) && at >= 0 && at <= MAX_TIMESTAMP_MS;
}

function cleanToken(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !CONTROL_CHAR.test(value) && !LONE_SURROGATE.test(value);
}

/** Promote the owned relational rows using only controls from the prior saved state. */
export async function reconcileLegacyIntentRows(tx: SQL, app: string, homes: readonly string[], state: NetworkState, now: number, inactive: ReadonlySet<string>): Promise<void> {
  if (!isAppId(app) || !validTimestamp(now) || !state || typeof state !== "object" || Array.isArray(state)) return;
  if (!validTimestamp(state.savedAt) || state.savedAt > now || !Array.isArray(state.members) || !Array.isArray(homes)) return;
  const validHomes = [...new Set(homes.filter(cleanToken))];
  if (!validHomes.length) return;
  const byMember = new Map<string, Map<string, IntentControl>>();
  const ids = new Set<string>();
  for (const member of state.members) {
    if (!member || typeof member !== "object" || Array.isArray(member) || !cleanToken(member.id)) continue;
    if (inactive && typeof inactive.has === "function" && inactive.has(member.id)) continue;
    const rawControls = member.intentControls;
    if (!rawControls || typeof rawControls !== "object" || Array.isArray(rawControls)) continue;
    const controls = byMember.get(member.id) ?? new Map<string, IntentControl>();
    for (const key of Object.keys(rawControls)) {
      if (!Object.hasOwn(rawControls, key) || !key.startsWith("stored:") || key.length === "stored:".length) continue;
      const control = rawControls[key];
      if (control !== "PauseControl" && control !== "CloseControl") continue;
      const id = key.slice("stored:".length);
      if (!cleanToken(id)) continue;
      const previous = controls.get(id);
      const merged = previous ? effectiveStandingControl(previous === "CloseControl" ? "closed" : "active", control) : control;
      controls.set(id, merged);
      ids.add(id);
    }
    if (controls.size) byMember.set(member.id, controls);
  }
  if (!ids.size) return;

  await tx`select set_config('app.age_as_of', ${new Date(now).toISOString()}, true)`;
  const rows = await tx<IntentRow[]>`select i.id, i.member_id, i.status, i.details, i.created_at, i.horizon_days,
      i.created_at <= ${new Date(state.savedAt)} as had_row_at_save
    from network.intents i
    join network.members m on m.app_id = i.app_id and m.id = i.member_id
    join platform.memberships pm on pm.app_id = m.app_id and pm.member_id = m.id and pm.person_id = m.person_id
    join platform.people p on p.id = pm.person_id
    where i.app_id = ${app} and i.id = any(${tx.array([...ids], "TEXT")})
      and m.home_city = any(${tx.array(validHomes, "TEXT")}) and m.account_status = 'active' and not m.opted_out
      and pm.state = 'active' and pm.review is null and p.deleted_at is null
      and exists (select 1 from platform.matching_ages a where a.app_id = m.app_id and a.member_id = m.id
        and not a.banned and not a.staff_held and not a.report_held)
    order by p.id, i.id for update of i, m, pm, p`;
  const updates: { id: string; member_id: string; status: "paused" | "closed"; previous_status: string }[] = [];
  for (const row of rows) {
    const control = byMember.get(row.member_id)?.get(row.id);
    if (!control || !Number.isInteger(row.horizon_days) || row.horizon_days <= 0) continue;
    const createdAtMs = new Date(row.created_at).getTime();
    if (!Number.isFinite(createdAtMs)) continue;
    const deadline = standingIntentDeadline({ createdAt: createdAtMs, horizonDays: row.horizon_days });
    if (!Number.isFinite(deadline)) continue;
    const decision = reconcileLegacyIntent(row.status, control, true, row.had_row_at_save, deadline > now, row.details?.startsWith(JOB_INTENT) ?? false);
    if (decision === "KeepIntentStatus") continue;
    updates.push({
      id: row.id,
      member_id: row.member_id,
      status: decision === "ReconcilePause" ? "paused" : "closed",
      previous_status: row.status,
    });
  }
  if (!updates.length) return;
  await tx`update network.intents i set status = patch.status
    from jsonb_to_recordset(${{ items: updates }}::jsonb -> 'items') as patch(id text, member_id text, status text, previous_status text)
    where i.app_id = ${app} and i.member_id = patch.member_id and i.id = patch.id
      and i.status = patch.previous_status and coalesce(i.details, '') not like ${`${JOB_INTENT}%`}`;
}
