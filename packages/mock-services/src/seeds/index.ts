import type { MockSessionState } from "../state.ts";
import { buildAdversarialBundle } from "./adversarial.ts";
import { buildSeedDatingMatches, buildSeedDatingProfiles } from "./dating.ts";
import { buildSeedEvents } from "./events.ts";
import { buildSeedExchangeListings } from "./exchange.ts";
import {
  buildSeedGithubUsers,
  buildSeedHnComments,
  buildSeedUpworkJobs,
  buildSeedYcCofounders,
  buildSeedYcJobs,
} from "./growth.ts";
import { buildSeedCofounders, buildSeedGigs, buildSeedJobs } from "./jobs.ts";
import { buildSeedPersonas } from "./personas.ts";
import type { Layer2TwinState, SeedCity, SeedProfile } from "./types.ts";
import { buildSeedVenues } from "./venues.ts";

export * from "./types.ts";
export { buildAdversarialBundle } from "./adversarial.ts";
export { buildSeedDatingMatches, buildSeedDatingProfiles } from "./dating.ts";
export { buildSeedEvents } from "./events.ts";
export { buildSeedExchangeListings } from "./exchange.ts";
export {
  buildSeedGithubUsers,
  buildSeedHnComments,
  buildSeedUpworkJobs,
  buildSeedYcCofounders,
  buildSeedYcJobs,
} from "./growth.ts";
export { buildSeedCofounders, buildSeedGigs, buildSeedJobs } from "./jobs.ts";
export { buildSeedPersonas } from "./personas.ts";
export { buildSeedVenues } from "./venues.ts";

const ALL_SEED_CITIES: readonly SeedCity[] = ["nyc", "sf", "la", "chicago", "miami"];
const layer2BySession = new WeakMap<MockSessionState, Layer2TwinState>();

export interface SeedLayer2Options {
  readonly profile?: SeedProfile;
  readonly cities?: readonly SeedCity[];
}

export function createLayer2State(
  startMs: number,
  opts: SeedLayer2Options = {},
): Layer2TwinState {
  const profile: SeedProfile = opts.profile ?? "default";
  const cities: SeedCity[] = opts.cities && opts.cities.length > 0
    ? [...new Set(opts.cities)]
    : [...ALL_SEED_CITIES];

  const personas = new Map<string, ReturnType<typeof buildSeedPersonas>[number]>();
  const jobs = new Map<string, ReturnType<typeof buildSeedJobs>[number]>();
  const cofounders = new Map<string, ReturnType<typeof buildSeedCofounders>[number]>();
  const gigs = new Map<string, ReturnType<typeof buildSeedGigs>[number]>();
  const datingProfiles = new Map<string, ReturnType<typeof buildSeedDatingProfiles>[number]>();
  const datingMatches = new Map<string, ReturnType<typeof buildSeedDatingMatches>[number]>();
  const events = new Map<string, ReturnType<typeof buildSeedEvents>[number]>();
  const exchangeListings = new Map<string, ReturnType<typeof buildSeedExchangeListings>[number]>();
  const venues = new Map<string, ReturnType<typeof buildSeedVenues>[number]>();
  const adversarialTraps = new Map<string, ReturnType<typeof buildAdversarialBundle>["traps"][number]>();
  const hnComments = new Map<string, ReturnType<typeof buildSeedHnComments>[number]>();
  const githubUsers = new Map<string, ReturnType<typeof buildSeedGithubUsers>[number]>();
  const upworkJobs = new Map<string, ReturnType<typeof buildSeedUpworkJobs>[number]>();
  const ycJobs = new Map<string, ReturnType<typeof buildSeedYcJobs>[number]>();
  const ycCofounders = new Map<string, ReturnType<typeof buildSeedYcCofounders>[number]>();

  const sliceLimit = profile === "minimal" ? 3 : undefined;
  for (const p of buildSeedPersonas(cities).slice(0, sliceLimit)) personas.set(p.id, p);
  for (const j of buildSeedJobs(startMs, cities).slice(0, sliceLimit)) jobs.set(j.id, j);
  for (const c of buildSeedCofounders(cities).slice(0, sliceLimit)) cofounders.set(c.id, c);
  for (const g of buildSeedGigs(cities).slice(0, sliceLimit)) gigs.set(g.id, g);
  for (const d of buildSeedDatingProfiles(cities).slice(0, sliceLimit)) datingProfiles.set(d.id, d);
  for (const m of buildSeedDatingMatches(startMs, cities).slice(0, sliceLimit)) datingMatches.set(m.id, m);
  for (const e of buildSeedEvents(startMs, cities).slice(0, sliceLimit)) events.set(e.id, e);
  for (const l of buildSeedExchangeListings(startMs, cities).slice(0, sliceLimit)) exchangeListings.set(l.id, l);
  for (const v of buildSeedVenues(cities).slice(0, sliceLimit)) venues.set(v.id, v);
  for (const h of buildSeedHnComments(startMs, cities).slice(0, sliceLimit)) hnComments.set(h.objectID, h);
  for (const u of buildSeedGithubUsers(cities).slice(0, sliceLimit)) githubUsers.set(u.login, u);
  for (const uj of buildSeedUpworkJobs(startMs, cities).slice(0, sliceLimit)) upworkJobs.set(uj.id, uj);
  for (const yj of buildSeedYcJobs(startMs, cities).slice(0, sliceLimit)) ycJobs.set(yj.id, yj);
  for (const yc of buildSeedYcCofounders(cities).slice(0, sliceLimit)) ycCofounders.set(yc.id, yc);

  if (profile !== "minimal") {
    const adv = buildAdversarialBundle(startMs, cities);
    for (const t of adv.traps) adversarialTraps.set(t.id, t);
    for (const p of adv.personas) personas.set(p.id, p);
    for (const j of adv.jobs) jobs.set(j.id, j);
    for (const d of adv.datingProfiles) datingProfiles.set(d.id, d);
    for (const e of adv.events) events.set(e.id, e);
    for (const l of adv.exchangeListings) exchangeListings.set(l.id, l);
  }

  return {
    profile,
    seededCities: cities,
    personas,
    jobs,
    cofounders,
    gigs,
    jobApplications: [],
    hnComments,
    githubUsers,
    upworkJobs,
    upworkProposals: new Map(),
    ycJobs,
    ycCofounders,
    ycIntros: new Map(),
    datingProfiles,
    datingMatches,
    datingLikes: [],
    events,
    exchangeListings,
    exchangeActions: [],
    venues,
    adversarialTraps,
    webSessions: new Map(),
    cloudAuthCodes: new Map(),
  };
}

/**
 * Lazily retrieves (and deterministically seeds on first access) the session-scoped
 * Layer-2 Twin state bound to `MockSessionState`. Automatically resets when
 * `MockStateRegistry.reset()` replaces the `MockSessionState` object.
 */
export function getLayer2State(sessionState: MockSessionState): Layer2TwinState {
  let existing = layer2BySession.get(sessionState);
  if (!existing) {
    existing = createLayer2State(sessionState.startMs, { profile: "default" });
    layer2BySession.set(sessionState, existing);
  }
  return existing;
}

/** Explicitly re-seed a session (wired into `POST /_mock/seed` in Wave 3B). */
export function seedLayer2State(
  sessionState: MockSessionState,
  opts: SeedLayer2Options = {},
): Layer2TwinState {
  const next = createLayer2State(sessionState.startMs, opts);
  layer2BySession.set(sessionState, next);
  return next;
}

/** Summary payload for `/_mock/state/:service` inspection in Wave 3B. */
export function summarizeLayer2State(
  sessionState: MockSessionState,
  service?: string,
): Record<string, unknown> {
  const l2 = getLayer2State(sessionState);
  if (service === "jobs" || service === "ats") {
    return {
      jobs: [...l2.jobs.values()],
      cofounders: [...l2.cofounders.values()],
      gigs: [...l2.gigs.values()],
      applications: l2.jobApplications,
    };
  }
  if (service === "dating" || service === "hinge" || service === "bumble" || service === "tinder" || service === "bumble-bff") {
    return {
      profiles: [...l2.datingProfiles.values()],
      matches: [...l2.datingMatches.values()],
      likes: l2.datingLikes,
    };
  }
  if (service === "events" || service === "luma" || service === "meetup" || service === "partiful" || service === "eventbrite" || service === "parks") {
    return {
      events: [...l2.events.values()],
    };
  }
  if (service === "exchange" || service === "craigslist" || service === "streeteasy" || service === "peerspace") {
    return {
      listings: [...l2.exchangeListings.values()],
      actions: l2.exchangeActions,
    };
  }
  if (service === "venues") {
    return {
      venues: [...l2.venues.values()],
    };
  }
  if (service === "adversarial") {
    return {
      traps: [...l2.adversarialTraps.values()],
    };
  }
  return {
    profile: l2.profile,
    cities: l2.seededCities,
    counts: {
      personas: l2.personas.size,
      jobs: l2.jobs.size,
      cofounders: l2.cofounders.size,
      gigs: l2.gigs.size,
      datingProfiles: l2.datingProfiles.size,
      datingMatches: l2.datingMatches.size,
      events: l2.events.size,
      exchangeListings: l2.exchangeListings.size,
      venues: l2.venues.size,
      adversarialTraps: l2.adversarialTraps.size,
    },
  };
}
