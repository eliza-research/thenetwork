// Career snapshot schema: how hiring data rides on the core types (Member, Facet, Intent) without
// changing them. The world builder (packages/sim/src/apps/career/snapshot.ts) writes these tags; the
// pack reads them ONLY through profile.ts. A leaf module (no engine imports).
//
// ENTITIES. Two kinds of member record share the core `Member` type:
//   - candidate: a person looking for work. Facet `career:entity:candidate`, a live intent with
//     details "career:search" (category professional).
//   - job seat: ONE open job, held by the verified hiring manager who owns it. Facet
//     `career:entity:job`, a live intent "Hire: <title>" (category professional, details
//     "career:job"), capacity in `career:openings:<n>`. Member.name is the hiring manager's name and
//     Member.age is 18 (an 18+ confirmation, see below). A company with several jobs has several
//     seats; `career:company:<id>` ties them together (verification, holds and audits are per company).
//   Why a seat per job (not jobs as extra intents of one employer member): the engine dedupes
//   candidates by participant set and budgets per member, so one member per job gives per-job
//   dedupe, per-job capacity and per-job congestion control with no engine change
//   (archived 2026-10-08 career pack report 3.1).
//   In generic matching (match.ts) a seat is a Hire Offering entity whose id is its job intent id;
//   a candidate is Hire Seeking once per role family they seek.
//
// AGE. Hiring must not see age (ADEA 40+), but the core needs it for the minors gate. The snapshot
// carries Member.age = 18 for every confirmed adult ("18+: yes") and the stated age for declared
// minors (13-17), who may join but are never matched. True age lives only in the sealed store.
//
// SEALED ATTRIBUTES (sex, race/ethnicity, age, disability, caregiver status) are NEVER in a snapshot.
// They live in the simulator's sealed store and are read only by the adverse-impact audit.
//
// PROXIES (zip, graduation year, employment gaps) may be known to the agent (from a resume) and
// are stored agent_private under `career:proxy:*`. profile.ts skips them by prefix and scope; the
// firewall tests change them and check that the pack's output does not move. Member.name is never
// read by the pack either.

/** Tag prefixes. Values are lower-case ids; numbers are plain integers. */
export const T = {
  entity: "career:entity:",          // candidate | job | gig | gig_worker
  family: "career:family:",          // role family id (O*NET SOC based, skills.ts in the world)
  jobType: "career:job_type:",       // full_time | part_time | contract | internship
  timezone: "career:tz:",            // America/New_York | America/Chicago | America/Denver | America/Los_Angeles | UTC
  seniority: "career:seniority:",    // 1 entry .. 5 principal
  skill: "career:skill:",            // candidate / gig worker: career:skill:<skill>:<claimed level 0-5>
  demonstrated: "career:demonstrated:", // candidate: career:demonstrated:<skill>:<level> (interview feedback)
  must: "career:must:",              // job: career:must:<skill>:<min level>
  nice: "career:nice:",              // job: career:nice:<skill>
  pay: "career:pay:",                // job: career:pay:<min>-<max> ($k per year); absent = no range
  floor: "career:pay_floor:",        // candidate: expected minimum ($k per year), never salary history
  mode: "career:mode:",              // onsite | hybrid | remote (candidate: acceptable; job/gig: its model)
  market: "career:market:",          // job/gig site market (sf | nyc | la | chicago | miami)
  area: "career:area:",              // job/gig: site area; candidate/worker: areas they will commute to
  auth: "career:auth:",              // candidate: yes | no (authorized to work in the US)
  needsSponsor: "career:sponsorship:", // candidate: yes | no
  sponsors: "career:sponsors:",      // job: yes | no
  cred: "career:cred:",              // candidate/worker: licence / credential held (rn, cdl, cpa)
  credRequired: "career:cred_required:", // job/gig: a job-related licence the poster states
  exclude: "career:exclude:",        // candidate boundary: company id never to be shown to (current employer)
  company: "career:company:",        // job: company id
  verified: "career:verified",       // job: employer verified (domain, registry / EIN, a human call)
  openings: "career:openings:",      // job/gig: open headcount / slots
  posting: "career:posting:",        // service: a manager/poster facet belonging to one posting (intent id); seats.ts
  postingUpdatedAt: "career:posting_updated_at:", // service: private revision time of a posting (epoch ms)
  postingClosedReason: "career:posting_closed_reason:", // service: private close reason of a posting (closed | filled)
  seatCap: "career:seat_cap:",       // job/gig seat: openings left this run (seats.ts); caps the slate
  urgency: "career:urgency:",        // job: 1-3
  fillBy: "career:fill_by:",         // job: the fill-by date the employer stated at intake (epoch day)
  start: "career:start_weeks:",      // candidate: can start in N weeks
  gigCategory: "career:gig_cat:",    // gig / gig_worker: creative | dev_design | labor_moving | event_staff | tutoring | photography | audio_video | writing_ops | general_task
  gigRate: "career:gig_rate:",       // gig: career:gig_rate:<fixed|hourly|daily>:<minCents>-<maxCents>
  gigFloor: "career:gig_floor:",     // gig_worker: career:gig_floor:<fixed|hourly|daily>:<minCents>
  gigWindow: "career:gig_window:",   // gig / gig_worker: career:gig_window:<startMs>-<endMs>
  gigPrivateHome: "career:gig_private_home", // gig: task occurs inside a private residence (requires established trust)
  gigEstablishedTrust: "career:gig_established_trust", // gig poster: established trust tier verified by service
  gigPhoneVerified: "career:gig_phone_verified", // gig poster/worker: phone verified (default true when member joined via phone)
  gigCompleted: "career:gig_completed:", // gig_worker: count of verified completed gigs
  gigOnTimePct: "career:gig_ontime_pct:", // gig_worker: 0..100 verified on-time completion percentage
  gigComplexity: "career:gig_complexity:", // gig: simple | skilled | specialist (standing target 35 | 55 | 75)
  gigTurnaround: "career:gig_turnaround:", // gig / worker: same_day | 48h | this_week | flexible
  proxy: "career:proxy:",            // NEVER READ: zip, grad_year, gap_months (agent_private)
} as const;

export type CareerTagKey = keyof typeof T;

export function stripCareerTag(tag: string, key: CareerTagKey): string | undefined {
  const p = T[key];
  if (tag.startsWith(p)) return tag.slice(p.length);
  return undefined;
}

export function hasCareerTagPrefix(tag: string, key: CareerTagKey): boolean {
  return tag.startsWith(T[key]);
}

export function isCareerTagExact(tag: string, key: CareerTagKey): boolean {
  return tag === T[key];
}

export function isCareerProxyTag(tag: string): boolean {
  return tag.startsWith(T.proxy);
}

const CAREER_FIREWALL_BLOCKED_PREFIXES = [
  "appearance:", "love:", "love_preference:", "orientation:",
  "ethnicity:", "nationality:", "religion:", "body:", "age:",
  "family_status:", "health:", "immigration:", "lifestyle:", "pet:", "housing_type:",
] as const;

export function isCareerFirewallBlockedTag(tag: string): boolean {
  const low = tag.toLowerCase();
  if (isCareerProxyTag(low)) return true;
  return CAREER_FIREWALL_BLOCKED_PREFIXES.some(prefix => low.startsWith(prefix));
}

/** Safety cues the agent observed (agent_private facts, provenance inferred). The pack may read these. */
export const SAFETY = {
  scam: "safety:scam_pattern",               // employer/poster asked for money / bank details / moved to WhatsApp
  fakeCandidate: "safety:identity_mismatch", // resume / identity inconsistencies
  discriminatoryRequest: "safety:discriminatory_request", // employer/poster asked for a protected-trait filter (refused, logged)
} as const;

export const SEARCH_INTENT = "career:search";
export const JOB_INTENT = "career:job";
export const GIG_INTENT = "career:gig";
export const GIG_SEARCH_INTENT = "career:gig_search";
// Details are the exact intent or the intent plus a space suffix ("career:job
// openings"). A bare prefix also reads lookalike tags as postings and searches:
// "career:job_type:full_time" as a job posting, "career:gig_worker" and
// "career:gig_rate:..." as gig postings, "career:searching" as a search.
const hasIntentDetails = (details: string, intent: string) => details === intent || details.startsWith(`${intent} `);
export const isCareerSearchDetails = (details = "") => hasIntentDetails(details, SEARCH_INTENT);
export const isCareerJobDetails = (details = "") => hasIntentDetails(details, JOB_INTENT);
export const isCareerGigDetails = (details = "") => hasIntentDetails(details, GIG_INTENT) && !isCareerGigSearchDetails(details);
export const isCareerGigSearchDetails = (details = "") => hasIntentDetails(details, GIG_SEARCH_INTENT);

/** Employers and candidate exclusions use the same key, including existing verified employer rows. */
export const careerCompanyKey = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 60);

export type CareerMode = "onsite" | "hybrid" | "remote";

export const MODES: readonly CareerMode[] = ["onsite", "hybrid", "remote"];

export const JOB_TYPES = ["full_time", "part_time", "contract", "internship"] as const;
export type CareerJobType = (typeof JOB_TYPES)[number];

export const GIG_CATEGORIES = [
  "creative", "dev_design", "labor_moving", "event_staff", "tutoring",
  "photography", "audio_video", "writing_ops", "general_task",
] as const;
export type GigCategory = (typeof GIG_CATEGORIES)[number];

export const GIG_RATE_UNIT_SLUGS = ["fixed", "hourly", "daily"] as const;
export type GigRateUnitSlug = (typeof GIG_RATE_UNIT_SLUGS)[number];

export const GIG_TURNAROUNDS = ["same_day", "48h", "this_week", "flexible"] as const;
export type GigTurnaround = (typeof GIG_TURNAROUNDS)[number];
