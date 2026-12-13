import { canBeMatched, DAY, HOUR, type MemberId, type WorldSnapshot } from "@thenetwork/core";
import type { SQL } from "../../core/src/runtime/postgres.ts";
import { availabilityProb, canInterrupt, canSendLogistics, standingFromFacets } from "../../engine/src/attention.ts";
import { resolveConfig, type EngineConfigInput } from "../../engine/src/config.ts";
import { localEmbed } from "../../engine/src/embed.ts";
import { memberReason, pairReason } from "../../engine/src/filters.ts";
import { validityIncludes } from "../../engine/src/interval.ts";
import { buildWorld, pairKey } from "../../engine/src/world.ts";
import type { Accounts } from "../../platform/src/accounts.ts";
import { isAppId, type AppId, type AppInfo } from "../../platform/src/apps.ts";
import { parseHomeHelpDraft, type HomeHelpAuthority, type HomeHelpDraft } from "../src/bounded-help.ts";
import { ALLOWED_CATEGORIES, presentInNyc, storedInviteNoticePartyCurrent, type NetworkState } from "../src/network.ts";
import { NY, OUTREACH } from "../src/outreach.ts";
import { effectiveParticipation, loadSnapshot } from "./snapshot.ts";

export interface BoundedHomeHelpAuthorityDeps {
  accountsFor(tx: SQL): Accounts;
  appInfo(app: AppId): AppInfo;
  routeOfMember(app: AppId, homeCity: string): string | undefined;
  reviewerAuthorized: HomeHelpAuthority["reviewerAuthorized"];
  engineConfig?(app: AppId): EngineConfigInput | undefined;
  now(): number;
}

type PartyRow = Parameters<typeof effectiveParticipation>[0] & {
  id: string;
  person_id: string;
  home_city: string;
  e164: string;
  prefs: unknown;
};
type Party = { row: PartyRow; state: NetworkState; member: NetworkState["members"][number] };

const MAX_EPOCH_MS = 8_640_000_000_000_000;
const MEMBER_ID = /^[A-Za-z0-9][A-Za-z0-9:_-]{0,199}$/;
const STATE_ARRAYS = ["members", "opps", "interactions", "feedback", "declinedIds", "blocks", "avoid", "trust"] as const;

const validEpochMs = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_EPOCH_MS;

const validMemberId = (value: unknown): value is string =>
  typeof value === "string" && MEMBER_ID.test(value);

const validTextToken = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max && value === value.trim() && !/[\u0000-\u001f\u007f]/u.test(value);

const appAllowsHelp = (app: unknown): app is AppId =>
  isAppId(app) && Object.hasOwn(ALLOWED_CATEGORIES, app) && ALLOWED_CATEGORIES[app]?.includes("help") === true;

function readState(input: unknown): NetworkState | undefined {
  let value = input;
  if (typeof input === "string") {
    try { value = JSON.parse(input); } catch { return; }
  }
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return;
    for (const key of STATE_ARRAYS) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !Object.hasOwn(descriptor, "value") || !Array.isArray(descriptor.value)) return;
    }
    return value as NetworkState; // canonical serialization written by the owning Network runtime
  } catch {
    return;
  }
}

/** Resolve the exact signed sender before any direct owner command or response replay. */
export async function boundedHomeHelpSenderCurrent(
  accounts: Pick<Accounts, "activeMembership" | "lowestAge" | "store">, app: AppInfo, sender: { memberId: string; e164: string },
): Promise<boolean> {
  let activeMembershipFn: Accounts["activeMembership"];
  let lowestAgeFn: Accounts["lowestAge"];
  let storeObj: Accounts["store"];
  let minorSignalOpenFn: Accounts["store"]["minorSignalOpen"];
  let appId: unknown;
  let memberId: unknown;
  let e164: unknown;
  try {
    if (!accounts || typeof accounts !== "object" || !app || typeof app !== "object" || !sender || typeof sender !== "object" || Array.isArray(sender)) {
      return false;
    }
    const candidateActiveMembership = accounts.activeMembership;
    const candidateLowestAge = accounts.lowestAge;
    const candidateStore = accounts.store;
    const candidateMinorSignal = candidateStore && typeof candidateStore === "object" ? candidateStore.minorSignalOpen : undefined;
    appId = app.id;
    memberId = sender.memberId;
    e164 = sender.e164;
    if (typeof candidateActiveMembership !== "function" || typeof candidateLowestAge !== "function"
      || !candidateStore || typeof candidateMinorSignal !== "function") {
      return false;
    }
    activeMembershipFn = candidateActiveMembership;
    lowestAgeFn = candidateLowestAge;
    storeObj = candidateStore;
    minorSignalOpenFn = candidateMinorSignal;
  } catch {
    return false;
  }
  if (!appAllowsHelp(appId) || !validMemberId(memberId) || !validTextToken(e164, 64)) return false;
  const bound = await activeMembershipFn.call(accounts, app, { e164, personId: null });
  return bound?.membership.memberId === memberId
    && canBeMatched(await lowestAgeFn.call(accounts, e164, bound.person))
    && !(await minorSignalOpenFn.call(storeObj, bound.person.id));
}

function permitsHelp(prefs: unknown): prefs is { categoriesOptIn: unknown[]; formats?: unknown; onlyWhenAsked?: unknown } {
  try {
    if (!prefs || typeof prefs !== "object" || Array.isArray(prefs)) return false;
    const descriptor = Object.getOwnPropertyDescriptor(prefs, "categoriesOptIn");
    return !!descriptor && Object.hasOwn(descriptor, "value") && Array.isArray(descriptor.value) && descriptor.value.includes("help");
  } catch {
    return false;
  }
}

function participationOf(row: PartyRow, now: number): ReturnType<typeof effectiveParticipation> | undefined {
  const participation = effectiveParticipation(row, now);
  if (row.participation_window !== null && row.participation_window !== undefined && participation.window === null) return;
  return participation;
}

function availableForDraft(party: Party, draft: HomeHelpDraft, snapshot: WorldSnapshot, now: number): boolean {
  const { row, member, state } = party;
  if (!presentInNyc(snapshot, row.id, draft.startsAt, draft.endsAt)) return false;
  const participation = participationOf(row, now);
  if (!participation) return false;
  const { window } = participation;
  if (window && window.state !== "open") {
    const fromMs = window.from === null ? null : Date.parse(window.from);
    const untilMs = window.until === null ? null : Date.parse(window.until);
    if ((fromMs !== null && !Number.isFinite(fromMs)) || (untilMs !== null && !Number.isFinite(untilMs))) return false;
    if ((fromMs === null || fromMs < draft.endsAt) && (untilMs === null || untilMs > draft.startsAt)) return false;
  }

  const booked = state.opps.filter(o => !!o && typeof o === "object" && o.stage === "scheduled" && o.meetingAt !== undefined
    && Number.isFinite(o.meetingAt) && Array.isArray(o.status)
    && o.status.some(entry => Array.isArray(entry) && entry[0] === row.id && entry[1] === "yes"));
  const away = booked.flatMap(o => o.meetingAt === undefined ? [] : [{ start: o.meetingAt - 2 * HOUR, end: o.meetingAt + 3 * HOUR }]);
  const availability = Array.isArray(member.availability) ? member.availability : [];
  const standing = standingFromFacets([
    ...snapshot.facets.filter(facet => facet.memberId === row.id),
    ...(member.standing && Array.isArray(member.standing.tags) && Number.isFinite(member.standing.at)
      ? [{ kind: "availability_pattern", tags: member.standing.tags, observedAt: member.standing.at }]
      : []),
    ...availability
      .filter(a => !!a && typeof a === "object" && Number.isFinite(a.at) && Array.isArray(a.tags) && now - a.at < 7 * DAY)
      .map(a => ({ kind: "availability_pattern", tags: a.tags, observedAt: a.at })),
  ], now);
  // Availability evidence may rule out a window. It never records consent to this plan.
  return availabilityProb({ memberId: row.id, tz: NY, quietHours: member.quietHours, standing, history: member.availHistory, away },
    { start: draft.startsAt, end: draft.endsAt }, now) > 0;
}

function hasCapacity(party: Party, requester: boolean, now: number, ongoingConsent = false): boolean {
  const { row, member, state } = party;
  const conversation = { outboundSinceInbound: member.outbound ?? 0 };
  if (!ongoingConsent && !(requester ? canSendLogistics(conversation) : canInterrupt(conversation))) return false;
  if (state.opps.some(o => !!o && typeof o === "object" && (o.stage === "review" || o.stage === "probing")
    && Array.isArray(o.participants) && o.participants.includes(row.id)
    && (!Array.isArray(o.status) || !o.status.some(entry => Array.isArray(entry) && entry[0] === row.id && ["unavailable", "no", "dropped"].includes(entry[1]))))) {
    return false;
  }
  if (requester || ongoingConsent) return true;
  const current = participationOf(row, now);
  if (!current || !Array.isArray(member.proactive)) return false;
  const budget = OUTREACH.budget[current.state] ?? OUTREACH.budget.normal!;
  return !member.onlyWhenAsked && member.proactive.filter(at => Number.isFinite(at) && now - at < budget.days * DAY).length < budget.n;
}

/** Require the attendance ledger to record both members at the same public meeting. */
async function attendedTogether(tx: SQL, app: AppId, requester: MemberId, helper: MemberId): Promise<boolean> {
  const rows = await tx<{ plan_id: string }[]>`select event->>'planId' as plan_id
    from network.capital_events where app_id=${app} and type='plan_attended' and event->'publicVenue'='true'::jsonb
    and event->>'planId' is not null and (
      (member_id=${requester} and event->'counterparts' @> jsonb_build_array(${helper}::text))
      or (member_id=${helper} and event->'counterparts' @> jsonb_build_array(${requester}::text))
    ) group by event->>'planId' having count(distinct member_id)=2 limit 1`;
  return rows.length > 0;
}

export function createBoundedHomeHelpAuthority(deps: BoundedHomeHelpAuthorityDeps): HomeHelpAuthority {
  let accountsForFn: BoundedHomeHelpAuthorityDeps["accountsFor"];
  let appInfoFn: BoundedHomeHelpAuthorityDeps["appInfo"];
  let routeOfMemberFn: BoundedHomeHelpAuthorityDeps["routeOfMember"];
  let reviewerAuthorizedFn: BoundedHomeHelpAuthorityDeps["reviewerAuthorized"];
  let engineConfigFn: BoundedHomeHelpAuthorityDeps["engineConfig"];
  let readNow: () => number;
  try {
    if (!deps || typeof deps !== "object" || Array.isArray(deps)) {
      throw new TypeError("Invalid BoundedHomeHelpAuthorityDeps");
    }
    const candidateAccountsFor = deps.accountsFor;
    const candidateAppInfo = deps.appInfo;
    const candidateRouteOfMember = deps.routeOfMember;
    const candidateReviewerAuthorized = deps.reviewerAuthorized;
    const candidateEngineConfig = deps.engineConfig;
    const candidateNow = deps.now;
    if (typeof candidateAccountsFor !== "function" || typeof candidateAppInfo !== "function"
      || typeof candidateRouteOfMember !== "function" || typeof candidateReviewerAuthorized !== "function"
      || (candidateEngineConfig !== undefined && typeof candidateEngineConfig !== "function")
      || typeof candidateNow !== "function") {
      throw new TypeError("Invalid BoundedHomeHelpAuthorityDeps");
    }
    accountsForFn = candidateAccountsFor.bind(deps);
    appInfoFn = candidateAppInfo.bind(deps);
    routeOfMemberFn = candidateRouteOfMember.bind(deps);
    reviewerAuthorizedFn = candidateReviewerAuthorized.bind(deps);
    engineConfigFn = candidateEngineConfig?.bind(deps);
    readNow = () => candidateNow.call(deps);
  } catch (error) {
    if (error instanceof Error) throw error;
    throw new TypeError("Invalid BoundedHomeHelpAuthorityDeps");
  }

  async function currentParties(tx: SQL, app: AppId, ids: MemberId[], now: number): Promise<Party[] | undefined> {
    if (!validEpochMs(now) || !appAllowsHelp(app) || ids.length < 1 || !ids.every(validMemberId) || new Set(ids).size !== ids.length) return;
    const rows = await tx<PartyRow[]>`select m.id,m.person_id,m.home_city,m.prefs,m.participation_state,m.participation_window,m.opted_out,
      (select ph.e164 from platform.phone_identities ph where ph.person_id=m.person_id and ph.hold is null
        order by ph.last_seen_at desc nulls last,ph.e164 limit 1) as e164
      from network.members m where m.app_id=${app} and m.id in ${tx(ids)} and m.account_status='active' and not m.opted_out`;
    if (rows.length !== ids.length) return;
    const routes = rows.map(row => validTextToken(row.home_city, 64) ? routeOfMemberFn(app, row.home_city) : undefined);
    if (routes.some(route => !validTextToken(route, 200))) return;
    const stored = await tx<{ id: string; state: unknown }[]>`select id,state from network.network_state where id in ${tx([...new Set(routes)])}`;
    const states = new Map(stored.map(row => [row.id, readState(row.state)]));
    const accounts = accountsForFn(tx), info = appInfoFn(app);
    const parties: Party[] = [];
    for (const [index, row] of rows.entries()) {
      const state = states.get(routes[index] ?? "");
      const member = state?.members.find(candidate => candidate.id === row.id);
      const participation = participationOf(row, now);
      if (!state || !member || !validTextToken(row.person_id, 200) || !validTextToken(row.e164, 64) || !permitsHelp(row.prefs)
        || !participation || participation.state === "paused" || member.stage === "new"
        || !storedInviteNoticePartyCurrent(state, row.id, now) || state.trust.some(trust => trust.id === row.id && trust.level !== "ok")) return;
      const binding = await accounts.activeMembership(info, { e164: row.e164, personId: row.person_id });
      if (
        binding?.membership.memberId !== row.id
        || !canBeMatched(await accounts.lowestAge(row.e164, binding.person))
        || await accounts.store.minorSignalOpen(binding.person.id)
      ) return;
      parties.push({ row, state, member });
    }
    return parties;
  }

  return {
    ownerEligible: async (tx, owner) => {
      let app: unknown;
      let requesterId: unknown;
      let now: number;
      try {
        if (!owner || typeof owner !== "object" || Array.isArray(owner)) return false;
        app = owner.app;
        requesterId = owner.requesterId;
        now = readNow();
      } catch {
        return false;
      }
      if (!appAllowsHelp(app) || !validMemberId(requesterId) || !validEpochMs(now)) return false;
      return !!await currentParties(tx, app, [requesterId], now);
    },
    reviewerAuthorized: async (tx, reviewer) => {
      let app: unknown;
      let staffId: unknown;
      try {
        if (!reviewer || typeof reviewer !== "object" || Array.isArray(reviewer)) return false;
        app = reviewer.app;
        staffId = reviewer.staffId;
      } catch {
        return false;
      }
      if (!isAppId(app) || !validTextToken(staffId, 320)) return false;
      return Boolean(await reviewerAuthorizedFn(tx, { app, staffId }));
    },
    rosterEligibility: async (tx, plan) => {
      const ineligible = { everyoneEligible: false, singletonPreviouslyMet: false };
      let app: AppId;
      let requesterId: string;
      let draft: HomeHelpDraft | undefined;
      let helperIds: string[];
      let ongoingConsent: boolean;
      let now: number;
      try {
        if (!plan || typeof plan !== "object" || Array.isArray(plan)) return ineligible;
        const rawOwner = plan.owner;
        const rawDraft = plan.draft;
        const rawHelpers = plan.helperIds;
        const rawOngoing = plan.ongoingConsent;
        const iterFn = rawHelpers && typeof rawHelpers === "object"
          ? (rawHelpers as Iterable<unknown>)[Symbol.iterator]
          : undefined;
        if (!rawOwner || typeof rawOwner !== "object" || Array.isArray(rawOwner)
          || typeof iterFn !== "function"
          || (rawOngoing !== undefined && typeof rawOngoing !== "boolean")) {
          return ineligible;
        }
        const candidateApp = rawOwner.app;
        const candidateRequesterId = rawOwner.requesterId;
        if (!appAllowsHelp(candidateApp) || !validMemberId(candidateRequesterId)) return ineligible;
        const iterator = iterFn.call(rawHelpers);
        if (!iterator || typeof iterator !== "object" || typeof iterator.next !== "function") return ineligible;
        const collected: string[] = [];
        while (true) {
          const stepResult = iterator.next();
          if (!stepResult || typeof stepResult !== "object") return ineligible;
          if (stepResult.done) break;
          const helperId = stepResult.value;
          if (!validMemberId(helperId) || collected.length >= 3) return ineligible;
          collected.push(helperId);
        }
        draft = parseHomeHelpDraft(rawDraft);
        now = readNow();
        app = candidateApp;
        requesterId = candidateRequesterId;
        helperIds = collected;
        ongoingConsent = rawOngoing ?? false;
      } catch {
        return ineligible;
      }
      const ids = [requesterId, ...helperIds];
      if (!validEpochMs(now) || !draft || draft.startsAt >= draft.endsAt || draft.expiresAt > draft.startsAt
        || draft.effortMinutes * 60_000 > draft.endsAt - draft.startsAt || now >= draft.expiresAt
        || helperIds.length < 1 || helperIds.length > 3 || new Set(ids).size !== ids.length) {
        return ineligible;
      }
      const parties = await currentParties(tx, app, ids, now);
      if (!parties || parties.some(party => !party.state.matchingEnabled)) return ineligible;
      const format = helperIds.length === 1 ? "one_to_one" : "small_group";
      const snapshot = await loadSnapshot(tx, now, { app });
      const picked = new Set(ids);
      const members = snapshot.members.filter(member => picked.has(member.id));
      const facets = snapshot.facets.filter(facet => picked.has(facet.memberId));
      const edges = snapshot.edges.filter(edge => picked.has(edge.from) && picked.has(edge.to));
      const states = [...new Set(parties.map(party => party.state))];
      const interactions = states.flatMap(state => state.interactions);
      const feedback = states.flatMap(state => state.feedback).filter(entry => picked.has(entry.from) && picked.has(entry.about));
      const reliability = Object.fromEntries(parties.map(({ member }) => [member.id,
        { noShows: member.noShows, completedSinceLastNoShow: member.completedSinceNoShow }]));
      const world = buildWorld({ ...snapshot, members, facets, edges, interactions, feedback, reliability, intents: [], events: [] },
        resolveConfig(engineConfigFn?.(app)), localEmbed);

      for (const party of parties) {
        const id = party.row.id, requester = id === requesterId;
        const member = world.get(id)?.m;
        if (!member || !Array.isArray(member.prefs.formats) || !member.prefs.formats.includes(format) || !availableForDraft(party, draft, snapshot, now)
          || !hasCapacity(party, requester, now, ongoingConsent)
          || memberReason(world, id, { category: "help", role: requester ? "seeker" : "helper", format, timeSensitive: true,
            ...(requester ? { ownIntentCreatedAt: now } : {}) })) return ineligible;
        // A skill or an inferred interest is not an offer to help with moving into or out of a home.
        if (!requester && !facets.some(facet => facet.memberId === id && facet.kind === "offer" && facet.provenance === "said"
          && facet.confirmedByMember && (facet.scope === "matchable" || facet.scope === "shareable")
          && facet.tags.includes("moving_help") && validityIncludes(facet, now))) return ineligible;
      }

      for (const [i, first] of ids.entries()) for (const second of ids.slice(i + 1)) {
        const key = pairKey(first, second);
        if (parties.some(party => party.state.blocks.includes(key) || party.state.avoid.includes(key))
          || pairReason(world, first, second, "help")) return ineligible;
      }
      const singleton = helperIds.length === 1 ? helperIds[0] : undefined;
      const singletonPreviouslyMet = !!singleton && (world.edgeHas(requesterId, singleton, "met")
        || await attendedTogether(tx, app, requesterId, singleton));
      return { everyoneEligible: true, singletonPreviouslyMet };
    },
  };
}
