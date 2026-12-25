import type { SQL } from "@thenetwork/core/runtime/postgres";
import { canBeMatched, type AgeSide } from "@thenetwork/core";
import { earliestDayKeyOf, latestDayKeyOf } from "../../core/src/birth-date.ts";
import { groupAgeAllowed, rosterHasMinor, teenReady, teenRosterSizeAllowed } from "@thenetwork/core/rules/friendIntroAge";
import { teenFriendApp, teenFriendCategory } from "@thenetwork/core/rules/matchLane";
import { personMinorSignalOpen } from "@thenetwork/core/rules/safetyCase";
import { storedTeenStop, teenMeetingEndOf, teenRosterWithHost, teenStoredItemShape, type NetworkState } from "../src/network.ts";
import { birthColumns, birthFieldsOf, effectiveAgeOf, type AgeRow } from "./snapshot.ts";

const OPEN = new Set(["review", "probing", "scheduled"]);

type StoredOpp = NetworkState["opps"][number];
type StoredMember = NetworkState["members"][number];
type RosterSide = AgeSide & { id: string; minor: boolean; agePassed: boolean; ageFailed: boolean };

export type StoredTeenStatus = "unmarked" | "adult" | "current" | "failed";

interface TeenReadings { birthKey?: number; birthExact: boolean; ageConflict: boolean; barred: boolean; agePassed: boolean; ageFailed: boolean; minorSignalAt?: number }

export type StoredAgeFlags = Partial<Pick<StoredMember, "minor" | "minorSignal" | "minorReported" | "ageConflict" | "ageUnknown" | "minorClearedAt">>;

export function storedAgeReading(age: number | undefined, flags: StoredAgeFlags, birthConflict: boolean, minorSignalAt: number | undefined) {
  const hasSignal = minorSignalAt !== undefined;
  const signalValid = hasSignal && Number.isSafeInteger(minorSignalAt);
  const clearedValid = flags.minorClearedAt !== undefined && Number.isSafeInteger(flags.minorClearedAt);
  const signal = (hasSignal && (!signalValid || personMinorSignalOpen(true, minorSignalAt, clearedValid, clearedValid ? flags.minorClearedAt! : 0)))
    || flags.minorSignal === true;
  const doubt = birthConflict || flags.ageConflict === true || flags.ageUnknown === true;
  return { signal, doubt, adult: canBeMatched(age) && flags.minor !== true && !signal && !doubt && flags.minorReported !== true };
}

function storedAgeSideOf(st: NetworkState, member: StoredMember, age: number | undefined, r: TeenReadings): AgeSide {
  const { signal, doubt, adult } = storedAgeReading(age, member, r.ageConflict, r.minorSignalAt);
  const held = (st.reports ?? []).some(x => x.subjectId === member.id && (x.status === "open" || x.status === "held"))
    || (st.trust ?? []).some(t => t.id === member.id && t.level === "hold");
  return {
    adult,
    ready: r.birthKey !== undefined
      && teenReady(r.birthExact, doubt, signal, member.minorReported === true, member.olderReported === true, r.barred || held, r.ageFailed, r.agePassed),
    birthKey: r.birthKey ?? 0,
  };
}

async function rosterSides(tx: SQL, app: string, st: NetworkState | undefined, ids: readonly string[], now: number): Promise<RosterSide[]> {
  const rows = await tx<(AgeRow & { id: string; minor_signal_at: Date | null; age_check_failed: boolean; age_check_passed: boolean; banned: boolean | null; staff_held: boolean | null; report_held: boolean | null })[]>`select m.id, a.age as matching_age, a.minor_signal_at, a.age_check_failed, a.age_check_passed,
      ${birthColumns(tx)}, a.teen_pool_barred as ab_teen_pool_barred, a.teen_pool_held as ab_teen_pool_held,
      a.banned, a.staff_held, a.report_held
    from network.members m left join platform.matching_ages a on a.app_id=m.app_id and a.member_id=m.id
    where m.app_id=${app} and m.id in ${tx([...ids])} order by m.id`;
  return ids.map(id => {
    const row = rows.find(r => r.id === id);
    const member = st?.members.find(x => x.id === id);
    const age = row ? effectiveAgeOf(row, now) : undefined;
    const fields = row ? birthFieldsOf(row, now) : undefined;
    const minorSignalAt = row?.minor_signal_at ? new Date(row.minor_signal_at).getTime() : undefined;
    const reading = row ? storedAgeReading(age, member ?? {}, fields?.ageConflict === true, minorSignalAt) : undefined;
    const minor = !row || !reading!.adult;
    const ageFailed = row?.age_check_failed === true;
    const agePassed = row?.age_check_passed === true;
    if (!row || !st || !member || (st.declinedIds ?? []).includes(id)) return { id, adult: false, ready: false, birthKey: 0, minor, ageFailed, agePassed };
    const side = storedAgeSideOf(st, member, age, {
      birthKey: fields!.birthKey, birthExact: fields!.birthExact === true, ageConflict: fields!.ageConflict === true,
      barred: fields!.teenBarred === true || fields!.teenHeld === true || row.banned === true || row.staff_held === true || row.report_held === true, ageFailed, agePassed,
      ...(minorSignalAt !== undefined ? { minorSignalAt } : {}),
    });
    return { ...side, id, minor, ageFailed, agePassed };
  });
}

export async function storedTeenStatus(tx: SQL, app: string, oppId: string, now: number, roster: readonly string[] = []): Promise<{ status: StoredTeenStatus; minor: boolean; contactMinor: boolean; agePassed: boolean; ageFailed: boolean }> {
  if (!Number.isSafeInteger(now) || typeof app !== "string" || !app.trim() || typeof oppId !== "string" || !oppId.trim())
    return { status: "failed", minor: true, contactMinor: roster.length > 0, agePassed: false, ageFailed: false };
  const [saved] = await tx<{ state: NetworkState }[]>`select state from network.network_state
    where app_id=${app} and state->'opps' @> ${tx.json([{ id: oppId }])}::jsonb order by id limit 1`;
  const st = saved?.state;
  const opp: StoredOpp | undefined = st?.opps.find(o => o.id === oppId);
  const marked = !!st && !!opp && opp.teenRuleAt !== undefined;
  if (!marked && !roster.length) return { status: "unmarked", minor: false, contactMinor: false, agePassed: false, ageFailed: false };
  const ids = [...new Set([...(opp ? teenRosterWithHost(opp) : []), ...roster])];
  const sides = ids.length ? await rosterSides(tx, app, st, ids, now) : [];
  const facts = {
    minor: sides.some(x => x.minor),
    contactMinor: sides.some(side => side.minor && roster.includes(side.id)),
    ageFailed: sides.some(side => side.ageFailed),
    agePassed: sides.length > 0 && sides.every(side => side.agePassed),
  };
  if (!st || !opp || !marked) return { status: "unmarked", ...facts };
  if (!rosterHasMinor(sides)) return { status: "adult", ...facts };
  const end = teenMeetingEndOf(opp, now);
  const current = OPEN.has(opp.stage) && teenFriendApp(app) && !storedTeenStop(st) && teenStoredItemShape(app, opp)
    && teenRosterSizeAllowed(true, teenRosterWithHost(opp).length)
    && groupAgeAllowed(true, teenFriendCategory(app, opp.category), earliestDayKeyOf(now), latestDayKeyOf(Math.max(now, end)), sides);
  return { status: current ? "current" : "failed", ...facts };
}
