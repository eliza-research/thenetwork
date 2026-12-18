import type { SQL } from "../../core/src/runtime/postgres.ts";
import type { QueueRow, RecipientCheck } from "../../blooio/src/outbound-queue.ts";
import { queuedProbeCurrent } from "../../core/src/generated/probeDispatch.ts";
import { isAppId } from "../../platform/src/apps.ts";

const CONTROL_CHAR = /[\u0000-\u001f\u007f]/u;
const LONE_SURROGATE = /(?:[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF])/;

const cleanToken = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && !CONTROL_CHAR.test(value) && !LONE_SURROGATE.test(value);

interface ProbeRosterRow {
  has_state: boolean;
  has_opp: boolean;
  opp_matches: boolean;
  has_roster: boolean;
  roster: unknown;
  delivery: string | null;
  awaited: string | null;
}

export async function queuedProbeRosterAdmission(tx: SQL, row: QueueRow, runtimeId: string): Promise<RecipientCheck> {
  if (!row.memberId || !row.oppId) return { ok: true };
  const refused: RecipientCheck = { ok: false, reason: "probe_roster_changed" };
  if (!isAppId(row.app) || !cleanToken(row.id) || !cleanToken(row.memberId) || !cleanToken(row.oppId) || !cleanToken(runtimeId)) return refused;
  const [probe] = await tx<ProbeRosterRow[]>`select
      saved.id is not null as has_state,
      coalesce(opp_match.found, false) as has_opp,
      (msg.opportunity_id is null or msg.opportunity_id = ${row.oppId}) as opp_matches,
      coalesce(opp_match.has_roster, false) as has_roster,
      opp_match.roster as roster,
      opp_match.delivery as delivery,
      member_match.awaited as awaited
    from network.messages msg
    left join network.network_state saved on saved.app_id=msg.app_id and saved.id=${runtimeId}
    left join lateral (
      select true as found,
        (elem ? 'roster' and jsonb_typeof(elem->'roster') <> 'null') as has_roster,
        elem->'roster' as roster,
        case when jsonb_typeof(elem->'probeDelivery')='object' then elem->'probeDelivery'->>${row.memberId}::text end as delivery
      from jsonb_array_elements(
        case when jsonb_typeof(saved.state)='object' and jsonb_typeof(saved.state->'opps')='array'
          then saved.state->'opps' else '[]'::jsonb end
      ) as elem
      where jsonb_typeof(elem)='object' and elem->>'id'=${row.oppId}
      limit 1
    ) opp_match on true
    left join lateral (
      select case
        when jsonb_typeof(elem->'awaiting')='object'
          and elem->'awaiting'->>'kind'='probe'
          and elem->'awaiting'->>'oppId'=${row.oppId}
        then elem->'awaiting'->>'probeReceiptId'
      end as awaited
      from jsonb_array_elements(
        case when jsonb_typeof(saved.state)='object' and jsonb_typeof(saved.state->'members')='array'
          then saved.state->'members' else '[]'::jsonb end
      ) as elem
      where jsonb_typeof(elem)='object' and elem->>'id'=${row.memberId}
      limit 1
    ) member_match on true
    where msg.app_id=${row.app} and msg.id=${row.id} and msg.member_id=${row.memberId} and msg.direction='outbound'
      and msg.type in ('probe','scheduling')`;
  if (!probe) return { ok: true };
  if (!probe.has_state || !probe.has_opp || !probe.opp_matches) return refused;
  if (probe.has_roster && (typeof probe.roster !== "number" || !Number.isSafeInteger(probe.roster) || probe.roster < 0)) return refused;
  const roster = probe.has_roster ? (probe.roster as number) : 0;
  const currentTurn = probe.delivery === row.id || probe.awaited === row.id;
  return queuedProbeCurrent(roster !== 0, currentTurn) ? { ok: true } : refused;
}
