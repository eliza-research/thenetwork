import { ageSideOf, localParts, type AgeSide, type Member } from "@thenetwork/core";
import { teenFriendRole, teenIntroShape } from "@thenetwork/core/rules/friendIntroAge";
import { teenFriendCategory, teenFriendLane, teenGenerator, type MatchLane } from "@thenetwork/core/rules/matchLane";
import { teenMeetingAllowed } from "@thenetwork/core/rules/teenIntroSwitch";

export const UNKNOWN_AGE_SIDE: AgeSide = { adult: false, ready: false, birthKey: 0 };

export const ageSideOrUnknown = (m: Member | undefined): AgeSide => (m ? ageSideOf(m) : UNKNOWN_AGE_SIDE);

export interface TeenShapeInput {
  category?: string; lane?: MatchLane; generator?: string; format?: string;
  roles?: Readonly<Record<string, string>>; via?: unknown; anchor?: { type?: string };
}

export function teenShape(app: string, ids: readonly string[], x: TeenShapeInput): { lane: boolean; laneOk: boolean } {
  const lane = x.category !== undefined && teenFriendCategory(app, x.category) && (x.lane === undefined || teenFriendLane(app, x.lane));
  const everyRoleTeen = ids.every(id => { const role = x.roles?.[id]; return role !== undefined && teenFriendRole(role); });
  const laneOk = lane && x.generator !== undefined && teenGenerator(app, x.generator)
    && x.format !== undefined && teenIntroShape(lane, x.format, everyRoleTeen, x.via !== undefined, x.anchor?.type === "event");
  return { lane, laneOk };
}

export const teenMinutesAllowed = (startMinute: number, minutes: number): boolean =>
  teenMeetingAllowed(true, false, startMinute, startMinute + minutes, false);

export function teenWindowAllowed(tz: string, start: number, end: number): boolean {
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return false;
  let local: ReturnType<typeof localParts>;
  try {
    local = localParts(start, tz);
  } catch {
    return false; // an unusable zone cannot prove the meeting is in daytime: fail closed
  }
  const subMinute = (((start % 60_000) + 60_000) % 60_000) / 60_000;
  return teenMinutesAllowed(local.hour * 60 + local.minute + subMinute, (end - start) / 60_000);
}
