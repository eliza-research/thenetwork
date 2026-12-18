import type { TimeOption } from "@thenetwork/core";
import { attention } from "@thenetwork/engine";
import {
  friendPlanEarliestCommon, friendPlanHasWindow, friendPlanOfferSlotAllowed, friendPlanProbeDeliveryPrefix, friendPlanReplyChoice,
  friendPlanReviewedWindowsValid, type FriendshipPlanWindow,
} from "@thenetwork/core/rules/friendshipPlanTimeChoice";
import { parseProbeReply } from "./classify.ts";

const KEYS = ["a", "b", "c"] as const;
const WHOLE_OFFER_REJECTION = /^(?:(?:sorry|thanks|thank you|yes|yeah|yep|sure|interested|i'?d love to|i would love to)[, ]+(?:but )?)?(?:neither(?: of (?:those|these|them)(?: (?:times|options|slots|days|dates))?| (?:one|option|time|slot|day|date))?(?: (?:really )?(?:works?|does)(?: for me)?| for me)?|none work|(?:those|these) (?:times |options |slots |days |dates )?don'?t work(?: for me)?|(?:both|all)(?: of (?:those|these|them)| the (?:times|options|slots|days|dates)| (?:two|three))? don'?t work(?: for me)?|not (?:those|these) times)(?:[, ]+(?:sorry|thanks|thank you))?[.! ]*$/;
const exactTimes = (window: FriendshipPlanWindow) => Number.isSafeInteger(window.start) && Number.isSafeInteger(window.end);

export function friendshipPlanProbeDeliveryKey(oppId: string, revision: number, memberId: string): string {
  // A revision is a whole count: a fractional, negative or non-finite stored value
  // must name the same delivery as the whole revision it truncates to, never a
  // second key ("2.5", "-1", "NaN") for the same probe.
  const whole = Number.isFinite(revision) && revision > 0 ? Math.trunc(revision) : 0;
  return friendPlanProbeDeliveryPrefix + [oppId, whole, memberId].map(encodeURIComponent).join(":");
}

export function validFriendshipPlanTimeWindows(windows: readonly FriendshipPlanWindow[]): boolean {
  return windows.every(exactTimes) && friendPlanReviewedWindowsValid([...windows]);
}

export function friendshipPlanOfferedWindows(reviewed: readonly FriendshipPlanWindow[], firstPicks?: readonly FriendshipPlanWindow[],
  viable: (window: FriendshipPlanWindow) => boolean = () => true): FriendshipPlanWindow[] {
  if (!validFriendshipPlanTimeWindows(reviewed)) return [];
  const picked = firstPicks?.filter(exactTimes);
  return reviewed.filter(window => friendPlanOfferSlotAllowed(true, picked === undefined,
    picked !== undefined && friendPlanHasWindow(picked, window.start, window.end), viable(window)));
}

/** Keep the reviewed letter even when some options are no longer offered. */
export function friendshipPlanTimeOptions(reviewed: readonly FriendshipPlanWindow[], offered: readonly FriendshipPlanWindow[], tz: string): TimeOption[] {
  if (!validFriendshipPlanTimeWindows(reviewed)) return [];
  const exact = offered.filter(exactTimes);
  return reviewed.flatMap((window, index) => friendPlanHasWindow(exact, window.start, window.end)
    ? [{ ...window, key: KEYS[index]!, label: attention.timeOptionsPhrase([window], tz) }] : []);
}

export function parseFriendshipPlanTimeReply(body: string, offered: readonly TimeOption[], ctx?: { now: number; tz: string }): {
  answer: "yes" | "no" | "unclear"; picks: FriendshipPlanWindow[];
} {
  const validOffer = offered.length > 0 && offered.length <= KEYS.length
    && new Set(offered.map(option => option.key)).size === offered.length
    && offered.every(option => KEYS.some(key => key === option.key) && exactTimes(option) && option.start >= 0 && option.start < option.end);
  if (!validOffer) return { answer: "unclear", picks: [] };
  const parsed = parseProbeReply(body, offered, true, ctx);
  const wholeOfferRefused = parsed.keys.length === 0
    && ((parsed.answer === "yes" && offered.every(option => parsed.refusedKeys?.includes(option.key)))
      || (parsed.answer !== "no"
          && WHOLE_OFFER_REJECTION.test(body.trim().toLowerCase().replace(/[‘’]/g, "'").replace(/\s+/g, " "))));
  if (wholeOfferRefused) return { answer: "no", picks: [] };
  const singleOfferedSlot = offered.length === 1;
  let picks = offered.filter(option => parsed.keys.includes(option.key)).map(({ start, end }) => ({ start, end }));
  let affirmative = parsed.answer === "yes";
  const blockedBareSingleWhy = parsed.why === "slot" || parsed.why === "counter" || parsed.why === "mixed"
    || parsed.why === "conditional" || parsed.why === "hedged" || parsed.why === "refusal";
  if (singleOfferedSlot && !affirmative && parsed.answer === "unclear" && !blockedBareSingleWhy) {
    const loose = parseProbeReply(body, offered, false, ctx);
    if (loose.answer === "yes" && loose.why !== "counter" && loose.keys.length === 1 && loose.keys[0] === offered[0]!.key) {
      affirmative = true;
      picks = [{ start: offered[0]!.start, end: offered[0]!.end }];
    }
  }
  const choice = friendPlanReplyChoice(affirmative, parsed.answer === "no", parsed.explicitTimeSelection === true,
    parsed.why === "counter", picks.length, singleOfferedSlot);
  if (choice === "AcceptTimeChoices") {
    return {
      answer: "yes",
      picks: picks.length ? picks : singleOfferedSlot ? [{ start: offered[0]!.start, end: offered[0]!.end }] : [],
    };
  }
  return { answer: choice === "DeclineTimeChoices" ? "no" : "unclear", picks: [] };
}

export function chooseFriendshipPlanWindow(reviewed: readonly FriendshipPlanWindow[], firstPicks: readonly FriendshipPlanWindow[],
  secondPicks: readonly FriendshipPlanWindow[], viable: (window: FriendshipPlanWindow) => boolean = () => true): FriendshipPlanWindow | undefined {
  if (!validFriendshipPlanTimeWindows(reviewed)) return;
  const selected = friendPlanEarliestCommon([...reviewed], firstPicks.filter(exactTimes), secondPicks.filter(exactTimes), reviewed.filter(viable));
  if (selected.start >= 0) return selected;
}
