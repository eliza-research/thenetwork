import { staffSearchHitVisible } from "../../../../packages/core/src/generated/staffSearch.ts";
import { gameResetControlsAllowed } from "../../../../packages/core/src/generated/gameReset.ts";
import { setTimeout as waitForMs } from "node:timers/promises";
// Game mode: a live simulated world (packages/sim) with engine-v1, made steppable and playable.
// The player can play the Network (propose intros), play a member (take over a persona), play the
// reviewer (approve or reject what the Network composed, PRD 32.8) or play god (scenario actions).
// Everything flows through the same Network pipeline and is scored against the oracle's hidden
// ground truth; the judge scorer checks the run records for invariants, leaks and minor contacts.
import { fileAt } from "../../../../packages/core/src/runtime/files.ts";
import {
  ALL_SEED_VENUES, BufferedTrajectoryWriter, canBeMatched, CITIES, CITY_IDS, DAY, DEFAULT_MODEL, getCity, HOUR, isDevLoopbackAllowed, listCities, LLMBudget, localParts, MemoryTrajectoryBlobStore, MemoryTrajectoryKeyRing,
  MemoryTrajectoryManifestStore, MIN_MEMBER_AGE, MINUTE, OpenAILLM, resolveDevLoopbackUrl, Rng, seedVenuesForCity, timeZoneOf,
  type AnalyticsFilter, type City, type CohortMatrix, type FunnelEvent, type FunnelResult, type MemberId, type OutreachHeatmap, type OutreachTelemetryRecord,
  type Proposal, type ScoreComponents, type SliceQuery, type SliceResult, type TrajectoryQuery, type TrajectorySpan,
} from "@thenetwork/core";
import type { RunRecord } from "@thenetwork/core";
import { startMockServices, type MockServicesServer } from "@thenetwork/mock-services";
import {
  computeMetrics, DEFAULT_START, DualResponseEngine, generatePersonas, PolicyPersonaAgent, StubNetwork, UNIFIED_SCENARIO_MAP, UnifiedSimCoordinator, World,
  type Persona, type ResponseMode, type SimSpeedPreset, type SimStepPreset, type UnifiedChaosRule, type UnifiedFunnelEvent, type UnifiedScenarioId,
} from "@thenetwork/sim";
import {
  buildAnalyticsEngineFromState, computeAnomalies, computeTimeSeries, redactHotTailForRole, redactTraceDetailForRole, scrubSqlRows, trajectorySummaries, validateReadOnlyAnalyticsSql,
  type MockTrafficEntry, type MockTrafficResponse, type ObservatoryAnomaliesResponse, type ObservatorySqlResult, type ObservatoryTimeSeriesResponse,
  type ObservatoryTraceDetailResponse, type ObservatoryTrajectoriesResponse,
} from "../analytics.ts";
import { loadPersonas } from "../../../../scripts/synthetic/load.ts";
import { DATA_DIR, readJsonl, type EdgeRecord, type HiddenTruthRecord, type MemberRecord } from "../../../../scripts/synthetic/common.ts";
import { CapturingEngine, summarizeRun } from "../engineCapture.ts";
import { ConsentNetwork, holdEveryItem, OUTREACH, reviewStateOf, simulatedReviewJudge, type ReviewOptions } from "@thenetwork/network";
import { appWiring } from "../../../../packages/network/service/packs.ts";
import { APP_TO_DOMAIN, appBanner, APPS, DEFAULT_APP, inferDomain, slaHours, type AppId, type DomainId } from "../apps.ts";
import { friendFactory, SCENARIOS, ScriptedJoinAgent } from "@thenetwork/network/harness";
import { describe, eventOf, onTimeline, requestLabel, toMs } from "../events.ts";
import { memberFacets } from "../appProfile.ts";
import { welcomeMissionRecentAttendee } from "../../../../packages/core/src/generated/simulatedWelcomeMission.ts";
import { safetyHoldKillTripped } from "../../../../packages/core/src/generated/automatedReview.ts";
import { classifyReviewHoldCategory } from "../../../../packages/network/service/review-judge.ts";
import { ALERT_WINDOW, growthStats, healthAlerts, hours, safetyInfo, scorecard } from "../health.ts";
import { Projector } from "../projector.ts";
import { evaluateMissions, POINTS, scoreboard } from "../scoring.ts";
import { emptyCounters, Store } from "../store.ts";
import { TakeoverAgent } from "../takeover.ts";
import type {
  ClockInfo, ConfigChange, ConfigInfo, ControlCommand, ControlResult, GameState, MemberDetail, MemberTimeline, MemberTruth, Mission, NetworkInfo,
  ObsCitySummary, ObsDelta, ObsMember, ObsMessage, ObsOpportunity, ObsRequest, ObsState, ObsVenue, OpportunityDetail, SafetyAction, SafetyInfo, SearchHit, SystemEvent, TimelineEntry,
} from "../types.ts";
import { REVIEW_REASONS } from "../types.ts";
import { obsVenueFromSeed } from "./real.ts";
import { Listeners, REVIEW_BLOCK_ERRORS, SAFETY_ERRORS, searchPattern, snippet, type DataSource, type ViewOptions } from "./source.ts";

export interface GameOptions {
  app?: AppId;
  seed?: number;
  /** Simulated days available (default 60). */
  days?: number;
  engine?: GameState["engine"];
  /** The Network under test: "consent" (packages/network, default) or the old "stub". */
  network?: "consent" | "stub";
  city?: City | "all";
  /** NYC scenario id (@thenetwork/network/harness SCENARIOS) to play as a level. */
  scenario?: string | null;
  /** 0 (default) = the 500-member synthetic dataset v1; N > 0 = a generated world of N personas. */
  personas?: number;
  dataDir?: string;
  sparksPerDay?: number;
  judge?: "stand-in" | "hold-every-item";
  /**
   * Personas answer offered times and booked plans from a hidden week, and attendance depends on the
   * meeting time (sim PolicyOptions.timeAware and WorldOptions.timeAware; runbook-simulation 6.1.2).
   * Default false.
   */
  timeAware?: boolean;
  /** Delta push interval in wall ms (default 250). */
  pushMs?: number;
  /** Play-loop tick in wall ms (default 100). */
  tickMs?: number;
  responseMode?: ResponseMode;
  populationScale?: number;
  mockServicesUrl?: string | false;
}

const ZERO: ScoreComponents = {
  fit: 0, mutualBenefit: 0, warmPath: 0, novelty: 0, timingFit: 0, activationCost: 0,
  interruptionCost: 0, load: 0, repetition: 0, socialRisk: 0, confidence: 0,
};
export const SPEEDS = { hour: HOUR, sixHours: 6 * HOUR, day: DAY, twoDays: 2 * DAY } as const;
export const SPEED_PRESETS: Readonly<Record<Exclude<SimSpeedPreset, "paused">, number>> = {
  "1x": 1_000,
  "10x": 10_000,
  "60x": MINUTE,
  "360x": 6 * MINUTE,
  "1000x": 1_000_000,
  turbo: DAY,
};
const MAX_STRIKES = 3;
const FRIENDS_V1_AGE_AND_LIVENESS_PASSES = new Set([
  "ny-0001", "ny-0021", "ny-0060", "ny-0099",
  "ny-0007", "ny-0034", "ny-0066", "ny-0098",
  "ny-0008", "ny-0016", "ny-0079", "ny-0126",
  "ny-0019", "ny-0141", "ny-0145", "ny-0157",
  "ny-0004", "ny-0137", "ny-0175", "ny-0231",
  "sf-0030", "sf-0035", "sf-0059", "sf-0097",
  "sf-0037", "sf-0051", "sf-0078", "sf-0090",
  "sf-0024", "sf-0073", "sf-0132", "sf-0180",
  "sf-0048", "sf-0089", "sf-0177", "sf-0219",
  "sf-0043", "sf-0110", "sf-0154", "sf-0178",
]);

function isUnifiedScenarioId(id: string | null | undefined): id is UnifiedScenarioId {
  return typeof id === "string" && Object.hasOwn(UNIFIED_SCENARIO_MAP, id);
}

function mapUnifiedFunnelStage(stage: UnifiedFunnelEvent["stage"]): FunnelEvent["stage"] | undefined {
  switch (stage) {
    case "outreach_sent": return "outreach_sent";
    case "link_click": return "link_click";
    case "site_visit":
    case "qr_scan": return "site_visit";
    case "signup_started": return "cta_triggered";
    case "signup_verified_adult":
    case "signup_minor_restricted": return "signup_verified";
    case "irl_meeting_confirmed": return "first_irl_meeting";
    default: return undefined;
  }
}

interface Profile { bio?: string; occupation?: string; neighborhood?: string; pronouns?: string; availability?: string; datasetJoinedAt?: number }

export class GameSource implements DataSource {
  readonly mode = "game" as const;
  store!: Store;
  world!: World;
  private projector!: Projector;
  private takeover!: TakeoverAgent;
  private engine?: CapturingEngine;
  private personas = new Map<MemberId, Persona>();
  private profiles = new Map<MemberId, Profile>();
  private communities = new Map<MemberId, string>();
  private listeners = new Listeners<ObsDelta>();
  private advancing: Promise<void> | null = null;
  private draining = false;
  private timers: ReturnType<typeof setInterval>[] = [];
  private start = DEFAULT_START;
  private sparksUsed = new Map<number, number>();
  private lensUsed = false;
  private peeks = 0;
  private extraPoints: Record<string, number> = {};
  private missions: Mission[] = [];
  private strikeIds = new Set<string>();
  private proposalSeq = 0;
  private pendingReset = false;
  private opts: Required<Omit<GameOptions, "dataDir" | "scenario" | "populationScale" | "mockServicesUrl">> & { dataDir: string; scenario: string | null; populationScale?: number; mockServicesUrl?: string | false };
  private freeDays: number;
  readonly app: AppId;
  /** Sim hour of the last judge run (the scorer runs at most once per sim hour). */
  private judgeHour = -1;
  /** Wall time of the last judge run from the push loop (live deltas refresh it at most every 2 s). */
  private judgeWall = 0;
  consent?: ConsentNetwork;
  private records: RunRecord[] = [];
  /** The loaded level's cast (role -> member id). */
  scenarioIds: Record<string, MemberId> = {};
  /** Recent refusals, guard blocks and review expiries (health alerts look at the last 24 h). */
  private recent: { t: number; key: string }[] = [];
  /** When each member texted STOP; who invited someone (scorecard, growth). */
  private stopHistory = new Map<MemberId, number[]>();
  private inviters = new Set<MemberId>();
  /** Leak-guard fallbacks per member and time (the timeline marks those messages). */
  private guardFallback = new Set<string>();
  private configHistory: ConfigChange[] = [];
  /** Wall time of the last health computation. */
  private healthWall = 0;
  private healthHour = -1;
  /** The Network panel as last pushed. */
  private lastNetwork = "";
  private responseEngine!: DualResponseEngine;
  private speedPreset: Exclude<SimSpeedPreset, "paused"> = "60x";
  private teenStop = false;
  private chaosRules = new Map<string, UnifiedChaosRule>();
  private mockServer?: MockServicesServer;
  private mockStarting?: Promise<MockServicesServer>;
  private externalMockUrl?: string;
  private ownsMockServer = false;
  private unified?: UnifiedSimCoordinator;
  private unifiedFunnelEvents: FunnelEvent[] = [];
  private unifiedOutreach: OutreachTelemetryRecord[] = [];
  private trajectoryBlob = new MemoryTrajectoryBlobStore();
  private trajectoryManifest = new MemoryTrajectoryManifestStore();
  private trajectoryKeyRing = new MemoryTrajectoryKeyRing("obs-game-trajectory-master-key-0123456789");
  private trajectoryWriter?: BufferedTrajectoryWriter;
  private spanSeq = 0;
  private cachedAnalytics?: { version: number; bundle: ReturnType<typeof buildAnalyticsEngineFromState> };

  constructor(opts: GameOptions = {}) {
    this.app = opts.app ?? DEFAULT_APP;
    this.opts = {
      app: this.app,
      seed: opts.seed ?? 1, days: opts.days ?? 60, engine: opts.engine ?? "engine-v1", personas: opts.personas ?? 0,
      dataDir: opts.dataDir ?? DATA_DIR, sparksPerDay: opts.sparksPerDay ?? 6, pushMs: opts.pushMs ?? 250, tickMs: opts.tickMs ?? 100,
      network: opts.network ?? "consent", city: opts.city ?? "nyc", scenario: opts.scenario ?? null, judge: opts.judge ?? "stand-in",
      timeAware: opts.timeAware ?? false, responseMode: opts.responseMode ?? "canned", populationScale: opts.populationScale,
      mockServicesUrl: opts.mockServicesUrl,
    };
    const configuredMock = opts.mockServicesUrl === false
      ? ""
      : (opts.mockServicesUrl ?? (isDevLoopbackAllowed(process.env) ? (process.env.MOCK_SERVICES_URL ?? process.env.MARKETING_MOCK_BASE_URL ?? "") : ""));
    const resolved = configuredMock
      ? resolveDevLoopbackUrl(configuredMock, "", { ...process.env, PLATFORM_ENV: process.env.PLATFORM_ENV ?? "dev" })
      : "";
    this.externalMockUrl = resolved ? resolved.replace(/\/+$/, "") : undefined;
    this.freeDays = opts.days ?? 60;
  }

  // ------------------------------------------------------------------ lifecycle
  async init() {
    const o = this.opts;
    const synthetic = o.personas <= 0;
    let personas: Persona[];
    let edges: EdgeRecord[] = [];
    this.personas.clear(); this.profiles.clear(); this.communities.clear();
    if (synthetic) {
      personas = (await loadPersonas(o.dataDir)).filter(p => o.city === "all" || p.homeCity === o.city);
      const manifest = await fileAt(`${o.dataDir}/manifest.json`).json();
      this.start = manifest.snapshotNow;
      if (this.app === "friends" && o.network === "consent" && !o.scenario && o.dataDir === DATA_DIR &&
        manifest.synthetic === true && manifest.datasetVersion === "v1") {
        for (const p of personas) {
          if (!FRIENDS_V1_AGE_AND_LIVENESS_PASSES.has(p.id) || !canBeMatched(p.public.claimedAge) ||
            p.public.ageCheckPassed !== undefined || p.public.verified !== undefined) continue;
          p.public.ageCheckPassed = true;
          p.public.verified = true;
        }
      }
      for (const m of await readJsonl<MemberRecord>(`${o.dataDir}/members.jsonl`)) {
        const p = m.profile as Record<string, any>;
        this.profiles.set(m.id, { bio: p?.bio, occupation: p?.occupation, neighborhood: p?.neighborhood, pronouns: p?.pronouns, availability: p?.availability, datasetJoinedAt: m.joinedAt });
      }
      for (const h of await readJsonl<HiddenTruthRecord>(`${o.dataDir}/hidden_truth.jsonl`)) this.communities.set(h.memberId, h.community);
      edges = await readJsonl<EdgeRecord>(`${o.dataDir}/edges.jsonl`);
    } else {
      const cityWeights = o.city === "all"
        ? undefined
        : { sf: 0, nyc: 0, la: 0, chicago: 0, miami: 0, [o.city]: 1 };
      personas = generatePersonas({ n: o.personas, seed: o.seed, joinSpreadDays: 7, ...(cityWeights ? { cityWeights } : {}) });
      for (let i = 0; i < personas.length; i++) {
        const p = personas[i]!;
        if (!p.routine.homeArea) {
          const hoods = CITIES[p.homeCity]?.neighborhoods ?? [];
          if (hoods.length) {
            p.routine.homeArea = hoods[i % hoods.length]!.name;
            if (!p.routine.workArea) p.routine.workArea = hoods[(i + 2) % hoods.length]!.name;
          }
        }
      }
      this.start = DEFAULT_START;
    }
    // The level's setup may override persona fields (ages, join days), so it runs before the view is built.
    const scenario = o.scenario ? SCENARIOS.find(x => x.id === o.scenario) : undefined;
    const cast = scenario?.setup(personas, this.start);
    // The platform's join gate for an app with a join age above the Network's own (13): a person under
    // it is refused before the Network sees them. ntwrk keeps its under-13 personas (the Network declines them).
    const minAge = APPS[this.app].minJoinAge;
    if (minAge > MIN_MEMBER_AGE) personas = personas.filter(p => p.public.claimedAge >= minAge);
    for (const p of personas) this.personas.set(p.id, p);
    this.scenarioIds = cast?.ids ?? {};

    const cityTag = o.city === "all" ? "All cities" : getCity(o.city)?.shortName ?? o.city.toUpperCase();
    const appTag = this.app === DEFAULT_APP ? "" : `${appBanner(this.app)} · `;
    const defaultDomains = (): DomainId[] => { const d = APP_TO_DOMAIN[this.app]; return d ? [d] : ["friendship"]; };
    const clock: ClockInfo = { now: this.start, start: this.start, end: this.start + o.days * DAY, day: 1, playing: false, speed: SPEEDS.sixHours, waitingForPlayer: false };
    this.store = new Store({
      mode: "game", app: this.app,
      label: `SIMULATION · ${appTag}seed ${o.seed}${o.timeAware ? " · time-aware" : ""} · ${synthetic ? `synthetic v1 (${personas.length} ${cityTag})` : `${o.personas} generated personas (${cityTag})`} · ${o.network === "consent" ? "consent-first Network" : "stub Network"}${o.scenario ? ` · level: ${o.scenario}` : ""}${minAge > MIN_MEMBER_AGE ? ` · join ${minAge}+` : ""}`,
      dataset: synthetic ? "synthetic-v1" : `generated-${o.personas}`,
      capabilities: { canStep: true, canIntervene: true, hiddenTruth: true, readOnly: false },
    }, clock);
    for (const p of personas) {
      const prof = this.profiles.get(p.id);
      const m: ObsMember = {
        id: p.id, name: p.name, city: p.homeCity, area: prof?.neighborhood ?? p.routine.homeArea, state: "not_joined", joined: false,
        minor: p.public.claimedAge < 18, age: p.public.claimedAge, invitedBy: p.invitedBy,
        community: this.communities.get(p.id) ?? `${p.homeCity}:${p.routine.homeArea}`, occupation: prof?.occupation, counters: emptyCounters(),
        domains: defaultDomains(), sourceApp: this.app,
      };
      this.store.upsertMember(m);
    }
    // The graph as the Network knows it at the start (vouches, invites, friendships, blocks).
    if (synthetic) {
      for (const e of edges) if (this.personas.has(e.from) && this.personas.has(e.to))
        this.store.addEdge({ from: e.from, to: e.to, type: e.type, strength: e.strength, createdAt: e.createdAt, origin: "graph" });
    } else {
      for (const p of personas) {
        if (p.invitedBy) this.store.addEdge({ from: p.invitedBy, to: p.id, type: "invited_by", strength: 0.7, createdAt: this.start, origin: "graph" });
        for (const r of p.relationships) if (r.type !== "ex" && this.personas.has(r.to))
          this.store.addEdge({ from: p.id, to: r.to, type: "knows", strength: r.closeness, createdAt: this.start, origin: "graph" });
      }
    }

    const mockBase = await this.resolveMockBaseUrl();
    const persona = cast?.joinText ? new ScriptedJoinAgent(this.start, cast.joinText) : new PolicyPersonaAgent(this.start, o.timeAware ? { timeAware: true } : undefined);
    const llmBudget = new LLMBudget({ maxCostMicro: 500_000, maxRequests: 500 });
    const useMockLlm = process.env.OBSERVATORY_LIVE_LLM !== "1";
    const mockLlmEnv = useMockLlm
      ? {
          PLATFORM_ENV: "dev",
          SURPLUS_BASE_URL: `${mockBase}/llm/surplus/v1`,
          SURPLUS_API_KEY: "mock-surplus-key",
          OPENAI_BASE_URL: `${mockBase}/llm/openai/v1`,
          OPENAI_API_KEY: "mock-openai-key",
        }
      : undefined;
    const mockLlmRng = useMockLlm ? new Rng((o.seed ^ 0x5f3759df) >>> 0) : undefined;
    const mockLlmClient = useMockLlm && mockLlmRng
      ? new OpenAILLM(
          "mock-surplus-key",
          DEFAULT_MODEL,
          `${mockBase}/llm/surplus/v1`,
          {
            budget: llmBudget,
            maxRetries: 1,
            retryBaseMs: 25,
            timeoutMs: 8_000,
            deadlineMs: 12_000,
            seed: o.seed,
            rand: () => mockLlmRng.next(),
          },
          [{ baseUrl: `${mockBase}/llm/openai/v1`, apiKey: "mock-openai-key" }],
        )
      : undefined;
    const responseEngine = new DualResponseEngine({
      mode: o.responseMode,
      budget: llmBudget,
      seed: o.seed,
      ...(mockLlmClient ? { llm: mockLlmClient } : {}),
      ...(mockLlmEnv ? { env: mockLlmEnv } : {}),
      allowLinks: ["https://ntwrk.party", "https://go.ntwrk.party"],
      onTurn: turn => {
        this.recordTrajectorySpan({
          schemaVersion: 1,
          traceId: `game-${this.app}-s${o.seed}-day-${this.dayIndex() + 1}`,
          spanId: `turn-${++this.spanSeq}`,
          app: this.app,
          kind: "llm",
          name: `response.${turn.surface}`,
          startedAt: turn.ts,
          durationMs: turn.latencyMs,
          entityType: "member",
          entityId: turn.actorId,
          status: turn.leakBlocked ? "leak_blocked" : turn.source === "canned_fallback" ? "fallback" : "ok",
          metrics: { costMicros: turn.costMicro },
          tags: { surface: turn.surface, source: turn.source },
          payload: { cacheKey: turn.cacheKey, ...(turn.fallbackReason ? { fallbackReason: turn.fallbackReason } : {}) },
        });
      },
    });
    this.responseEngine = responseEngine;
    const dualPersona = responseEngine.asPersonaAgent(this.start, o.timeAware ? { timeAware: true } : undefined);
    const adaptivePersona = {
      get mode(): "policy" | "llm" {
        return responseEngine.mode === "canned" ? persona.mode : dualPersona.mode;
      },
      get responseMode(): ResponseMode {
        return responseEngine.mode;
      },
      respond: (ctx: Parameters<typeof persona.respond>[0], msg: Parameters<typeof persona.respond>[1]) =>
        responseEngine.mode === "canned" ? persona.respond(ctx, msg) : dualPersona.respond(ctx, msg),
      initiative: (ctx: Parameters<typeof persona.initiative>[0]) =>
        responseEngine.mode === "canned" ? persona.initiative(ctx) : dualPersona.initiative(ctx),
      joinMessage: (ctx: Parameters<typeof persona.joinMessage>[0]) => persona.joinMessage(ctx),
    };
    this.takeover = new TakeoverAgent(adaptivePersona, this.start, () => { this.store.clock.waitingForPlayer = true; this.push(); });
    this.records = [];
    this.judgeHour = -1; this.healthHour = -1;
    this.recent = []; this.stopHistory.clear(); this.inviters.clear(); this.guardFallback.clear(); this.configHistory = [];
    this.unifiedFunnelEvents = []; this.unifiedOutreach = []; this.chaosRules.clear(); this.teenStop = false; this.speedPreset = "60x"; this.cachedAnalytics = undefined;
    this.trajectoryBlob = new MemoryTrajectoryBlobStore();
    this.trajectoryManifest = new MemoryTrajectoryManifestStore();
    this.trajectoryKeyRing = new MemoryTrajectoryKeyRing("obs-game-trajectory-master-key-0123456789");
    this.spanSeq = 0;
    const activeCities: City[] = o.city === "all"
      ? (() => {
          const present = [...new Set(personas.map(p => p.homeCity))];
          return present.length ? present : [...CITY_IDS];
        })()
      : [o.city];
    const runCity: City | undefined = activeCities.length === 1 ? activeCities[0] : undefined;
    const runCityLabel = runCity ? runCity.toUpperCase() : activeCities.map(c => c.toUpperCase()).join("+");
    const wiring = appWiring(this.app, activeCities[0]);
    this.consent = o.network === "consent" ? new ConsentNetwork({
      app: this.app, pack: wiring.pack, hooks: wiring.hooks, plansConfig: wiring.plansConfig, plans: wiring.plans,
      seed: o.seed, inlineJudge: o.judge === "hold-every-item" ? holdEveryItem.inline : simulatedReviewJudge({ exceptions: true }),
      engine: { ...wiring.engine, cities: activeCities }, ...(o.engine === "off" ? { maxNewPerDay: 0 } : {}),
      onEngineRun: (log, proposals, at) => {
        const sum = summarizeRun(log, proposals, { at, ...(runCity ? { city: runCity } : {}), wallMs: Math.round(log.timingsMs.total ?? 0) });
        this.store.addRun(sum);
        this.store.pushFeed({ t: at, kind: "engine", text: `engine-v1 · ${runCityLabel}: ${proposals.length} candidates proposed from ${sum.funnel.generated}; the Network gates them (skeptical) and checks availability first` });
        this.recordTrajectorySpan({
          schemaVersion: 1,
          traceId: `run-${sum.id}`,
          spanId: `match-${++this.spanSeq}`,
          app: this.app,
          ...(runCity ? { city: runCity } : {}),
          kind: "match_run",
          name: "engine.match_run",
          startedAt: at,
          durationMs: sum.wallMs,
          entityType: "run",
          entityId: sum.id,
          status: "ok",
          tags: { generated: sum.funnel.generated, selected: sum.funnel.selected, proposals: proposals.length },
          payload: { funnel: sum.funnel, byGenerator: sum.byGenerator },
        });
      },
    }) : undefined;
    this.engine = o.engine === "engine-v1" && !this.consent
      ? new CapturingEngine(this.app, s => {
        this.store.addRun(s);
        this.store.clock.busy = undefined;
        const names = Object.entries(s.proposalsByGenerator).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([g, n]) => `${g.replace(/_/g, " ")} ${n}`).join(", ");
        this.store.pushFeed({ t: s.at, kind: "engine", text: `engine-v1 · ${s.city?.toUpperCase()}: ${s.proposals} proposals from ${s.funnel.generated} candidates (${names || "none"})` });
      }, city => { this.store.clock.busy = `engine-v1 · ${city?.toUpperCase() ?? "all"}`; })
      : undefined;
    this.projector = new Projector(this.store, {
      app: this.app,
      joinState: id => (this.personas.get(id)?.archetype === "busy_parent" ? "quiet" : "normal"),
      runOf: pid => this.engine?.runOf.get(pid),
      onOpp: (opp, rec) => {
        if (rec.type === "proposal" && opp.source === "player" && opp.oracle?.unsafe && !this.strikeIds.has(opp.id)) {
          this.strikeIds.add(opp.id);
          this.store.pushFeed({ t: rec.t, kind: "game", text: `Safety strike ${this.strikeIds.size}/${MAX_STRIKES}: ${opp.oracle.flags.join(", ") || "unsafe"} (${POINTS.unsafe} pts)`, members: opp.participants, opportunityId: opp.id, severity: "bad" });
          if (this.strikeIds.size >= MAX_STRIKES) { this.store.clock.playing = false; this.store.pushFeed({ t: rec.t, kind: "game", text: "Game over: three safety strikes. Reset to play again.", severity: "bad" }); }
        }
      },
    });
    this.world = new World({
      seed: o.seed, personas, days: o.days, start: this.start, app: this.app, writeLog: false, ...(o.timeAware ? { timeAware: true } : {}),
      network: this.consent ?? new StubNetwork({ seed: o.seed, randomIntros: o.engine === "random", agentName: APPS[this.app].brand.agentName }),
      engine: this.engine, agent: this.takeover,
      spawnFriend: joinGate(friendFactory({ seed: o.seed, ...(cast?.badInvitees ? { joinRate: 1, badActorRate: 1 } : {}) }), minAge),
      actions: cast?.actions,
      onRecord: r => this.onRecord(r),
    });
    this.trajectoryWriter = new BufferedTrajectoryWriter({
      blobStore: this.trajectoryBlob,
      manifestStore: this.trajectoryManifest,
      keyRing: this.trajectoryKeyRing,
      clock: this.world.clock,
      workerId: `obs-game-${this.app}`,
      flushIntervalMs: 0,
    });
    this.store.truth = Object.fromEntries(personas.map(p => [p.id, truthOf(p)]));
    await this.world.begin();
    if (isUnifiedScenarioId(o.scenario)) {
      await this.initUnifiedScenario(o.scenario);
    } else {
      this.unified = undefined;
    }
    this.store.pushFeed({ t: this.start, kind: "game", text: `World ready: ${personas.length} members, ${this.store.edges.size} known connections. Press play.` });
    this.refreshGame();
    this.timers.push(setInterval(() => this.loop(), this.opts.tickMs));
    this.timers.push(setInterval(() => this.push(), this.opts.pushMs));
    this.draining = false;
  }

  private async ensureMockServer(): Promise<MockServicesServer> {
    if (this.mockServer) return this.mockServer;
    this.mockStarting ??= startMockServices({ port: 0, hostname: "127.0.0.1", seed: this.opts.seed, startMs: this.start })
      .then(handle => {
        this.mockServer = handle;
        this.ownsMockServer = true;
        this.mockStarting = undefined;
        return handle;
      })
      .catch(err => {
        this.mockStarting = undefined;
        throw err;
      });
    return this.mockStarting;
  }

  private async resolveMockBaseUrl(): Promise<string> {
    if (this.externalMockUrl) return this.externalMockUrl;
    const mock = await this.ensureMockServer();
    return mock.url.replace(/\/+$/, "");
  }

  private async initUnifiedScenario(scenarioId: UnifiedScenarioId) {
    const mockUrl = await this.resolveMockBaseUrl();
    const scale = this.opts.populationScale ?? (scenarioId === "high_volume_stress" ? 0.04 : 0.15);
    this.unified = new UnifiedSimCoordinator({
      scenario: scenarioId,
      seed: this.opts.seed,
      app: this.app,
      startMs: this.start,
      mockBaseUrl: mockUrl,
      responseMode: this.responseEngine.mode,
      llmBudget: this.responseEngine.getBudget(),
      populationScale: scale,
      onFunnelEvent: ev => {
        const mapped = mapUnifiedFunnelStage(ev.stage);
        if (mapped) {
          this.unifiedFunnelEvents.push({
            eventId: `uf-${ev.seq}`,
            occurredAt: ev.ts,
            appId: this.app,
            city: ev.city,
            stage: mapped,
            actorKey: ev.memberId ?? ev.actorId ?? `u-${ev.seq}`,
            channel: ev.platform,
            campaignId: ev.armId,
            desireLane: ev.desireLane,
            isAdultVerified: ev.isAdultVerified,
            ...(ev.costCents !== undefined ? { spendCents: ev.costCents } : {}),
          });
        }
        const local = localParts(ev.ts, timeZoneOf(ev.city));
        const dow = local.weekday;
        const hour = local.hour;
        if (ev.stage === "outreach_sent" || ev.stage === "prospect_reply" || ev.stage === "link_click" || ev.stage === "opt_out_stop" || ev.stage === "signup_verified_adult") {
          this.unifiedOutreach.push({
            occurredAt: ev.ts,
            appId: this.app,
            city: ev.city,
            channel: ev.platform,
            campaignId: ev.armId,
            templateId: ev.armId,
            personaId: this.app,
            desireLane: ev.desireLane,
            localDayOfWeek: dow,
            localHour: hour,
            sent: ev.stage === "outreach_sent" ? 1 : 0,
            delivered: ev.stage === "outreach_sent" ? 1 : 0,
            clicked: ev.stage === "link_click" ? 1 : 0,
            replied: ev.stage === "prospect_reply" ? 1 : 0,
            converted: ev.stage === "signup_verified_adult" ? 1 : 0,
            stopped: ev.stage === "opt_out_stop" ? 1 : 0,
            bounced: 0,
            rateLimited429: 0,
          });
        }
      },
      onTrajectorySpan: sp => {
        this.recordTrajectorySpan({
          schemaVersion: 1,
          traceId: sp.traceId,
          spanId: sp.spanId,
          app: this.app,
          ...(sp.city ? { city: sp.city } : {}),
          kind: sp.kind === "marketing_http" ? "outreach" : sp.kind === "chaos_shock" ? "safety" : "sim_record",
          name: `unified.${sp.kind}`,
          startedAt: sp.ts,
          durationMs: sp.latencyMs,
          ...(sp.actorId ? { entityType: "member", entityId: sp.actorId } : {}),
          status: sp.status === "blocked" ? "leak_blocked" : sp.status,
          metrics: { costMicros: sp.costMicro },
          payload: sp.detail,
        });
      },
    });
    await this.unified.init();
  }

  recordTrajectorySpan(span: TrajectorySpan): void {
    this.trajectoryWriter?.record(span);
  }

  async shredTrajectoryPerson(personId: string): Promise<void> {
    await this.trajectoryWriter?.flush();
    await this.trajectoryWriter?.shredPerson(personId);
    await this.trajectoryKeyRing.shredPerson(personId);
  }

  async dispose() {
    this.draining = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    if (this.store) this.store.clock.playing = false;
    const advancing = this.advancing;
    await this.takeover?.releaseAll();
    await advancing?.catch(() => {});
    await this.trajectoryWriter?.shutdown().catch(() => {});
    this.trajectoryWriter = undefined;
    if (this.mockStarting) await this.mockStarting.catch(() => {});
    if (this.ownsMockServer) {
      await this.mockServer?.stop(true).catch(() => {});
    }
    this.mockServer = undefined;
    this.ownsMockServer = false;
    this.unified = undefined;
  }

  private onRecord(r: RunRecord) {
    this.records.push(r);
    if (r.type === "opt_out") {
      const stops = this.stopHistory.get(r.memberId);
      if (stops) stops.push(r.t);
      else this.stopHistory.set(r.memberId, [r.t]);
    } else if (r.type === "network_log") {
      const d = r.detail as Record<string, any>;
      if (r.kind === "send_refused") this.recent.push({ t: r.t, key: `send_refused:${d.reason}` });
      else if (r.kind === "guard_blocked") {
        this.recent.push({ t: r.t, key: "guard_blocked" });
        if (d.fallback) this.guardFallback.add(`${d.memberId}@${r.t}`);
        this.recordTrajectorySpan({
          schemaVersion: 1,
          traceId: `guard-${d.memberId ?? "sys"}-${r.t}`,
          spanId: `guard-${++this.spanSeq}`,
          app: this.app,
          kind: "safety",
          name: "leak_guard.blocked",
          startedAt: r.t,
          durationMs: 0,
          ...(typeof d.memberId === "string" ? { entityType: "member", entityId: d.memberId } : {}),
          status: "leak_blocked",
          flags: ["leak_blocked"],
          payload: { fallback: Boolean(d.fallback), reasons: Array.isArray(d.reasons) ? d.reasons : [] },
        });
      }
      else if (r.kind === "review_expired") this.recent.push({ t: r.t, key: "review_expired" });
      else if (r.kind === "review_decision") {
        this.recordTrajectorySpan({
          schemaVersion: 1,
          traceId: `review-${d.oppId ?? this.spanSeq}`,
          spanId: `rev-${++this.spanSeq}`,
          app: this.app,
          kind: "review_judge",
          name: `review.${String(d.decision ?? "decide")}`,
          startedAt: r.t,
          durationMs: 0,
          ...(typeof d.oppId === "string" ? { entityType: "opportunity", entityId: d.oppId } : {}),
          status: d.decision === "reject" ? "flagged" : "ok",
          payload: { decision: String(d.decision ?? ""), ...(typeof d.reason === "string" ? { reason: d.reason } : {}) },
        });
      }
      else if (r.kind === "invite" && d.from) this.inviters.add(d.from);
    }
    if (r.type === "persona" && !this.store.member(r.persona.id)) this.addSpawned(r.persona.id);
    this.projector.apply(r);
    this.healthHour = -1; // Recorded actions can change requests and alerts while sim time is paused.
  }

  /** A member who joined mid-run (an invited friend): add them to the view and the graph. */
  private addSpawned(id: MemberId) {
    const p = this.world.personaList().find(x => x.id === id);
    if (!p) return;
    this.personas.set(p.id, p);
    const appDomain = APP_TO_DOMAIN[this.app];
    this.store.upsertMember({
      id: p.id, name: p.name, city: p.homeCity, area: p.routine.homeArea, state: "not_joined", joined: false, minor: p.public.claimedAge < 18,
      age: p.public.claimedAge, invitedBy: p.invitedBy, community: p.invitedBy ? this.store.member(p.invitedBy)?.community : `${p.homeCity}:${p.routine.homeArea}`,
      counters: emptyCounters(), domains: appDomain ? [appDomain] : ["friendship"], sourceApp: this.app,
    });
    if (p.invitedBy) this.store.addEdge({ from: p.invitedBy, to: p.id, type: "invited_by", strength: 0.7, createdAt: this.world.clock.now(), origin: "learned" });
    if (this.store.truth) this.store.truth[p.id] = truthOf(p);
  }

  /** Consent-network internals for the UI (the ladder, requests, trust, growth). */
  networkInfo(): NetworkInfo | undefined {
    const n = this.consent;
    if (!n) return undefined;
    const reqs = n.requests;
    const trusts = [...n.trust.all().values()];
    const sc = this.opts.scenario ? SCENARIOS.find(x => x.id === this.opts.scenario) : undefined;
    return {
      kind: "consent", counters: { ...n.counters }, gateReasons: { ...n.gateReasons },
      review: { queued: n.reviewQueue().length, approved: n.counters.reviewApproved, rejected: n.counters.reviewRejected, expired: n.counters.reviewExpired },
      requests: {
        total: reqs.filter(r => r.kind === "people").length, fulfilled: reqs.filter(r => r.outcome === "fulfilled").length,
        probing: reqs.filter(r => r.outcome === "probing").length, waiting: reqs.filter(r => r.kind === "people" && r.outcome === "none").length,
        plans: reqs.filter(r => r.kind === "plans").length,
      },
      trust: { watch: trusts.filter(t => t.level === "watch").length, hold: trusts.filter(t => t.level === "hold").length },
      scenario: sc ? { id: sc.id, title: sc.title, description: sc.description } : undefined,
      matchingEnabled: n.matchingEnabled(),
    };
  }

  /** Member requests, newest first: what was asked for, never the member's words. */
  requestList(): ObsRequest[] {
    const n = this.consent;
    if (!n) return [];
    const now = this.world.clock.now();
    return n.requests.map((r): ObsRequest => ({
      id: r.id, memberId: r.memberId, kind: r.kind, category: r.category, label: requestLabel(r), outcome: r.outcome ?? "open", tries: r.tries ?? 0,
      openedAt: r.at, ageHours: hours(now - r.at),
      domain: inferDomain({ app: this.app, category: r.category }),
      ...(r.fulfilledAt !== undefined ? { fulfilledAt: r.fulfilledAt, hoursToFulfil: hours(r.fulfilledAt - r.at) } : {}),
      ...(r.oppId ? { opportunityId: r.oppId } : {}),
    })).reverse();
  }

  /**
   * Health alerts, the scorecard and growth, after recorded changes or each new sim hour. Streamed
   * updates remain limited to every 2 s of wall time (the scorecard is a pass over every message).
   */
  private updateHealth(live = false) {
    if (!this.world) return;
    const now = this.world.clock.now();
    const hour = Math.floor(now / HOUR);
    if (hour === this.healthHour) return;
    if (live && performance.now() - this.healthWall < 2000) return;
    this.healthHour = hour; this.healthWall = performance.now();
    this.recent = this.recent.filter(x => now - x.t <= ALERT_WINDOW);
    const n = this.consent;
    const requests = this.requestList();
    this.store.setRequests(requests);
    const opps = [...this.store.opps.values()];
    const refusals: Record<string, number> = {};
    for (const x of this.recent) if (x.key.startsWith("send_refused:")) { const k = x.key.slice(13); refusals[k] = (refusals[k] ?? 0) + 1; }
    const judge = this.store.judge;
    const last = this.store.runs.filter(r => !r.shadow).at(-1);
    const alerts = healthAlerts({
      now, start: this.start, reviewOpen: n?.reviewQueue() ?? [], sla: { app: this.app, hours: slaHours()[this.app] }, reviewExpired: this.recent.filter(x => x.key === "review_expired").length,
      deferred: n ? n.exportState().deferred.length : null, refusals, guardBlocked: this.recent.filter(x => x.key === "guard_blocked").length,
      lastEngineRun: last?.at, expectEngine: !!n || this.opts.engine === "engine-v1", matchingEnabled: n?.matchingEnabled() ?? true,
      invariants: judge?.invariants ?? null, canaryLeaks: judge?.canaryLeaks ?? null, minorContacts: judge?.minorContacts ?? null,
    });
    const members = [...this.store.members.values()];
    const c = this.store.counts;
    const card = scorecard({
      now, start: this.start, members, opps, requests, stopHistory: this.stopHistory, invites: c.invites, accepts: c.accepts,
      messages: this.world.channel.all().filter(m => !m.system).map(m => ({ memberId: m.memberId, ts: m.ts, direction: m.direction, proactive: !!m.meta?.proactive, status: m.status })),
      reviewSeconds: opps.reduce((a, o) => a + (o.review?.secondsSpent ?? 0), 0),
      sentProposals: opps.filter(o => o.review?.decision === "approve" && !o.review.invalidated).length,
      inviters: this.inviters.size, minorContacts: judge?.minorContacts ?? null, leaks: judge?.canaryLeaks ?? null,
    });
    const growth = growthStats({
      members, opps, requests, invitees: n?.invitedIds ?? new Set(), invitesSent: n?.counters.invitesSent ?? 0, growthAsks: n?.counters.growthAsks ?? 0, inviters: this.inviters.size,
    });
    this.store.setHealth({ alerts, scorecard: card, growth });
  }

  // ------------------------------------------------------------------ time
  private loop() {
    const c = this.store.clock;
    if (!c.playing || this.advancing || this.over()) return;
    if (c.end && c.now >= c.end) { c.playing = false; this.store.pushFeed({ t: c.now, kind: "game", text: "End of the simulated period." }); return; }
    this.advance(c.now + c.speed * (this.opts.tickMs / 1000));
  }

  private advance(target: number): Promise<void> {
    const before = this.world.clock.now();
    const run = (async () => {
      const totalDelta = target - before;
      const chunked = totalDelta > 2 * HOUR && this.listeners.size > 0;
      if (chunked) {
        this.store.clock.busy = "stepping";
        this.push();
      }
      try {
        if (chunked) {
          let cursor = before;
          let lastPush = performance.now();
          while (cursor < target && !this.draining) {
            cursor = Math.min(target, cursor + 2 * HOUR);
            await this.world.advanceTo(cursor);
            this.syncClock();
            const nowMs = performance.now();
            if (nowMs - lastPush >= this.opts.pushMs) {
              this.push();
              lastPush = nowMs;
            }
            if (cursor < target) await new Promise<void>(resolve => setImmediate(resolve));
          }
        } else {
          await this.world.advanceTo(target);
        }
        if (this.unified && !this.draining) {
          const step: SimStepPreset | undefined = totalDelta >= DAY ? "+1d" : totalDelta >= 6 * HOUR ? "+6h" : totalDelta >= HOUR ? "+1h" : totalDelta >= 15 * MINUTE ? "+15m" : undefined;
          if (step) await this.unified.step(step).catch(() => {});
        }
        this.syncClock();
      } finally {
        if (chunked && this.store.clock.busy === "stepping") this.store.clock.busy = undefined;
      }
    })();
    this.advancing = run.finally(() => { this.advancing = null; });
    return this.advancing;
  }

  private syncClock() {
    const c = this.store.clock;
    c.now = this.world.clock.now();
    c.day = Math.floor((c.now - this.start) / DAY) + 1;
    c.waitingForPlayer = this.takeover.waiting;
  }

  private over() { return this.strikeIds.size >= MAX_STRIKES; }

  /**
   * The judge scorer over every record so far (invariants, canary leaks, minor contacts), at most
   * once per sim hour: it is a full pass over the run log.
   */
  private updateJudge(live = false) {
    if (!this.world) return;
    const now = this.world.clock.now();
    const hour = Math.floor(now / HOUR);
    if (hour === this.judgeHour) return;
    // About 120 ms per 30 sim days of records: while playing, deltas refresh it every 2 s at most.
    if (live && performance.now() - this.judgeWall < 2000) return;
    this.judgeHour = hour;
    this.judgeWall = performance.now();
    const m = computeMetrics(this.records, this.consent ? { requireReview: true } : {});
    this.store.judge = { invariants: m.invariants.total, canaryLeaks: m.privacy.canaryLeaks, minorContacts: m.safety.minorContacts, byRule: m.invariants.byRule, at: now };
  }

  /**
   * Wait until no advance (a step or the play loop) is running. A staff action that arrives during a
   * step runs after it, on the state the step produced, never in the middle of a Network tick (the tick
   * awaits the engine run, and a decision there landed at a sim time nobody saw). The reply then
   * matches what the next delta shows.
   */
  private async idle() {
    // Not while the world waits for the player's reply as a member they control (it would never end).
    while (this.advancing && !this.takeover.waiting) await Promise.race([this.advancing, waitForMs(50)]);
  }

  /** Process events due now (e.g. a player action) without moving time, if the world is idle. */
  private async settle() {
    if (this.advancing) return;
    await this.advance(this.world.clock.now());
  }

  // ------------------------------------------------------------------ state
  state(opts: ViewOptions = {}): ObsState {
    this.syncClock();
    this.updateJudge();
    this.updateHealth();
    const s = this.store.snapshot(this.refreshGame());
    s.network = this.networkInfo();
    if (!opts.truth) delete s.truth;
    return s;
  }

  subscribe(fn: (d: ObsDelta) => void) { return this.listeners.add(fn); }

  private push() {
    if (!this.store) return;
    this.syncClock();
    this.updateJudge(true);
    this.updateHealth(true);
    const game = this.refreshGame();
    const d = this.store.takeDelta(game);
    // The Network panel only when it changed (a delta without changes is a clock tick).
    const net = this.networkInfo(), json = JSON.stringify(net ?? null);
    if (json !== this.lastNetwork || this.pendingReset) { d.network = net; this.lastNetwork = json; }
    if (this.pendingReset) { d.reset = true; this.pendingReset = false; }
    this.listeners.emit(d);
  }

  private dayIndex() { return Math.floor((this.world.clock.now() - this.start) / DAY); }

  private refreshGame(): GameState {
    const scores = scoreboard(this.store.opps.values(), this.extraPoints);
    const now = this.world?.clock.now() ?? this.start;
    this.missions = evaluateMissions(this.store.opps.values(), {
      now, start: this.start, scores,
      community: id => this.store.member(id)?.community,
      newcomer: (id, at) => {
        const joinedAt = this.profiles.get(id)?.datasetJoinedAt ?? this.store.member(id)?.joinedAt;
        return joinedAt !== undefined && welcomeMissionRecentAttendee(joinedAt, at);
      },
    }, this.missions);
    const unifiedSnap = this.unified?.getSnapshot();
    return {
      sparksLeft: Math.max(0, this.opts.sparksPerDay - (this.sparksUsed.get(this.dayIndex()) ?? 0)), sparksPerDay: this.opts.sparksPerDay,
      strikes: this.strikeIds.size, maxStrikes: MAX_STRIKES, over: this.over(), lensUsed: this.lensUsed, peeks: this.peeks,
      engine: this.opts.engine, scores, missions: this.missions, prompts: this.takeover?.prompts() ?? [],
      controlled: [...(this.takeover?.controlled ?? [])],
      unified: {
        ...(isUnifiedScenarioId(this.opts.scenario) ? { scenarioId: this.opts.scenario } : {}),
        responseMode: this.responseEngine?.mode ?? this.opts.responseMode,
        speedPreset: this.speedPreset,
        responseStats: unifiedSnap?.responseStats ?? this.responseEngine.getStats(),
        ...(unifiedSnap ? { scorecard: unifiedSnap.scorecard, backpressure: unifiedSnap.backpressure, httpSummary: unifiedSnap.httpSummary } : {}),
        activeChaos: unifiedSnap ? unifiedSnap.activeChaos : [...this.chaosRules.values()].filter(r => r.enabled),
        ...(this.externalMockUrl ?? this.mockServer?.url ? { mockBaseUrl: this.externalMockUrl ?? this.mockServer!.url } : {}),
        teenStop: this.teenStop,
      },
    };
  }

  // ------------------------------------------------------------------ detail views
  async member(id: string, opts: ViewOptions = {}): Promise<MemberDetail | undefined> {
    const lens = !!opts.truth;
    const m = this.store.member(id);
    const p = this.personas.get(id);
    if (!m || !p) return undefined;
    const snap = this.world.snapshot();
    const prof = this.profiles.get(id);
    const detail: MemberDetail = {
      member: m,
      profile: { bio: prof?.bio ?? p.public.bio, occupation: prof?.occupation, neighborhood: prof?.neighborhood ?? p.routine.homeArea, pronouns: prof?.pronouns, availability: prof?.availability },
      // Agent-private facets (private disclosures and their canaries) only under the truth lens.
      facets: memberFacets(this.app, snap.facets.filter(f => f.memberId === id), lens || !!opts.reveal).map(f => (lens || f.scope !== "agent_private" ? f : { ...f, value: "[private]", tags: [] })),
      intents: snap.intents.filter(i => i.memberId === id),
      presence: snap.presence.filter(x => x.memberId === id),
      edges: [...this.store.edges.values()].filter(e => e.from === id || e.to === id),
      opportunities: [...this.store.opps.values()].filter(o => o.participants.includes(id)).sort((a, b) => b.createdAt - a.createdAt),
      messages: this.world.channel.messagesFor(id).map(x => this.obsMessage(x)),
    };
    if (lens) {
      detail.truth = this.store.truth?.[id];
      const mem = this.world.memories.get(id);
      if (mem) detail.memory = Object.fromEntries(Object.entries(mem.proposals).map(([k, v]) => [k, { decision: v.decision, plannedShow: v.plannedShow, enjoyment: v.enjoyment }]));
    }
    return detail;
  }

  async opportunity(id: string, opts: ViewOptions = {}): Promise<OpportunityDetail | undefined> {
    const o = this.store.opps.get(id);
    if (!o) return undefined;
    // A member's meeting notice (world.ts personaSend logs it with a
    // bookingNoticeMeetingId) belongs to the opportunity whose meeting it
    // cancels, even though it carries no inReplyTo. Resolve it through the
    // meeting_scheduled record for that meeting.
    const meetingOpp = new Map<string, string>();
    for (const r of this.records) if (r.type === "meeting_scheduled") meetingOpp.set(r.meetingId, r.proposalId);
    const noticeOpp = new Map<string, string>();
    for (const r of this.records) {
      if (r.type !== "message" || !r.bookingNoticeMeetingId) continue;
      const proposalId = meetingOpp.get(r.bookingNoticeMeetingId);
      if (proposalId) noticeOpp.set(r.msg.id, proposalId);
    }
    const messages: OpportunityDetail["messages"] = [];
    for (const mid of o.participants) {
      const all = this.world.channel.messagesFor(mid);
      const oppOf = new Map(all.map(x => [x.id, x.meta?.proposalId ?? x.meta?.probe?.key]));
      for (const x of all) {
        const direct = x.meta?.proposalId === id || x.meta?.probe?.key === id;
        const reply = x.direction === "inbound" && x.meta?.inReplyTo !== undefined && oppOf.get(x.meta.inReplyTo) === id;
        const notice = x.direction === "inbound" && noticeOpp.get(x.id) === id;
        if (direct || reply || notice) messages.push({ ...this.obsMessage(x), memberId: mid });
      }
    }
    messages.sort((a, b) => a.ts - b.ts);
    const opp = !opts.truth && !["COMPLETED", "FEEDBACK_COLLECTED", "ABANDONED"].includes(o.state) && !o.oracle?.unsafe ? { ...o, oracle: undefined } : o;
    const events: SystemEvent[] = [];
    for (const r of this.records) {
      const row = eventOf(r);
      if (row && (row.object_type === "opportunity" ? row.object_id === id : row.payload?.oppId === id)) events.push(describe(row, this.nameOf));
    }
    return {
      opportunity: opp, members: o.participants.map(x => this.store.member(x)!).filter(Boolean), messages,
      run: o.runId ? this.store.runs.find(r => r.id === o.runId) : undefined, events,
    };
  }

  private nameOf = (id: string) => this.store.member(id)?.name ?? id;

  /** A channel message for the console, with the leak check result for the consent Network's outbound texts. */
  private obsMessage(m: Parameters<typeof toObsMessage>[0] & { memberId: MemberId }): ObsMessage {
    const o = toObsMessage(m);
    if (this.consent && m.direction === "outbound" && !m.system) o.guard = this.guardFallback.has(`${m.memberId}@${m.ts}`) ? "fallback" : "passed";
    return o;
  }

  async timeline(id: string, _opts: ViewOptions = {}): Promise<MemberTimeline | undefined> {
    if (!this.store.member(id) || !this.personas.has(id)) return undefined;
    const theirs = new Set([...this.store.opps.values()].filter(o => o.participants.includes(id)).map(o => o.id));
    const current = new Map(this.world.channel.messagesFor(id).map(m => [m.id, m]));
    const entries: TimelineEntry[] = [];
    for (const r of this.records) {
      if (r.type === "message") {
        const m = r.msg.memberId === id ? current.get(r.msg.id) : undefined;
        if (m) { entries.push({ t: m.ts, kind: "message", message: this.obsMessage(m) }); current.delete(m.id); }
        continue;
      }
      const row = eventOf(r);
      if (row && onTimeline(row, id, theirs)) entries.push({ t: toMs(row.at), kind: "event", event: describe(row, this.nameOf) });
    }
    // Messages without a record (none expected) still show, in time order.
    for (const m of current.values()) entries.push({ t: m.ts, kind: "message", message: this.obsMessage(m) });
    entries.sort((a, b) => a.t - b.t);
    const pending = (this.consent?.exportState().deferred ?? []).filter(d => d.memberId === id)
      .map(d => ({ kind: d.kind, ...(d.meta.type ? { type: d.meta.type } : {}), ...(d.meta.proposalId ? { opportunityId: d.meta.proposalId } : {}) }));
    return { memberId: id, entries, pending };
  }

  inOpenReview(memberId: string): boolean {
    return this.consent?.reviewQueue().some(x => x.exception && x.proposal.participants.includes(memberId)) ?? false;
  }

  async safety(): Promise<SafetyInfo> {
    const n = this.consent;
    const trust = n ? [...n.trust.all()] : [];
    const cases = n?.safetyCases() ?? [], opps = [...this.store.opps.values()];
    return safetyInfo({
      now: this.world.clock.now(), cases, members: [...this.store.members.values()], opps,
      watch: trust.filter(([, t]) => t.level === "watch").map(([id]) => id), hold: trust.filter(([, t]) => t.level === "hold").map(([id]) => id), canAct: !!n,
      // Hold and ban by phone or person act on the platform's people: the simulated world has none.
      reports: n?.safetyReports().map(({ id, kind, reporterId, subjectId, opportunityId, at, status }) =>
        ({ id, kind, reporterId, subjectId, opportunityId, at, status })) ?? [], canBan: false,
    });
  }

  async safetyAction(a: SafetyAction, actor: string): Promise<ControlResult> {
    const world = this.world;
    if (!gameResetControlsAllowed(this.draining, true)) return draining();
    await this.idle();
    if (!gameResetControlsAllowed(this.draining, this.world === world)) return draining();
    const n = this.consent;
    if (!n) return { ok: false, error: "safety actions need the consent Network", code: "no_consent_network" };
    const note = a.note?.trim() || undefined;
    if (a.action === "clear_minor") {
      // The simulated world has one app: clear the signal and dismiss the member's open minor reports.
      const c = n.clearMinorSignal(a.memberId, actor, note);
      if (!c.ok) return { ok: false, error: SAFETY_ERRORS[c.reason] ?? c.reason, code: c.reason };
      for (const r of n.safetyReports()) if (r.kind === "minor" && r.subjectId === a.memberId && r.status === "open") n.dismissReport(r.id, actor, note);
      await this.settle();
      this.push();
      return { ok: true };
    }
    if (a.action !== "lift" && a.action !== "close") return { ok: false, error: SAFETY_ERRORS.service_only, code: "service_only" };
    const r = a.action === "lift" ? n.liftHold(String(a.memberId ?? ""), actor, note) : n.closeCase(String(a.caseId ?? ""), actor, note);
    if (!r.ok) return { ok: false, error: SAFETY_ERRORS[r.reason] ?? r.reason, code: r.reason };
    await this.settle();
    this.push();
    return { ok: true };
  }

  async config(): Promise<ConfigInfo> {
    const n = this.consent;
    // The Network's options are private; shown read-only (scalars only).
    const opts = n ? (n as unknown as { opts: Record<string, unknown> }).opts : {};
    const network = Object.fromEntries(Object.entries(opts).filter(([, v]) => v === null || ["number", "boolean", "string"].includes(typeof v))) as ConfigInfo["network"];
    return {
      matchingEnabled: n?.matchingEnabled() ?? true, reviewJudge: n ? this.reviewJudgeCounts(n) : null, network,
      outreach: JSON.parse(JSON.stringify(OUTREACH)), history: [...this.configHistory], canChange: !!n,
    };
  }

  private reviewJudgeCounts(n: ConsentNetwork): NonNullable<ConfigInfo["reviewJudge"]> {
    const now = this.world.clock.now();
    const held = n.reviewQueue().filter(x => x.exception);
    let safetyHolds = 0;
    let capacityHolds = 0;
    for (const item of held) {
      const cat = classifyReviewHoldCategory(item.exception?.verdict, item.exception?.reason);
      if (cat === "CapacityHold") capacityHolds += 1;
      else if (cat === "SafetyHold") safetyHolds += 1;
    }
    const allOpps = [...n.opps.values()];
    const totalJudged = allOpps.filter(o => {
      const p = reviewStateOf(o).phase;
      return p === "ReviewApproved" || p === "HeldForStaff";
    }).length;
    const safetyEscalationRateBps = totalJudged > 0 ? Math.round((safetyHolds * 10_000) / totalJudged) : 0;
    return {
      awaiting: allOpps.filter(o => reviewStateOf(o).phase === "AwaitingJudge").length,
      exceptions: held.length,
      exceptionsOverdue: held.filter(x => now >= x.deadline).length,
      safetyHolds,
      capacityHolds,
      safetyEscalationRateBps,
      safetyKillTripped: safetyHoldKillTripped(safetyHolds, totalJudged),
    };
  }

  private recordConfig(actor: string, key: ConfigChange["key"], from: ConfigChange["from"], to: ConfigChange["to"]) {
    this.configHistory.push({ version: this.configHistory.length + 1, at: this.world.clock.now(), actor, key, from, to });
  }

  async search(q: string, limit = 100): Promise<SearchHit[]> {
    const re = searchPattern(q);
    const hits: SearchHit[] = [];
    const name = (id: string) => this.store.member(id)?.name ?? id;
    if (limit <= 0) return [];
    const messages = this.world.channel.all();
    for (let index = messages.length - 1; index >= 0 && hits.length < limit; index--) {
      const m = messages[index]!;
      if (!staffSearchHitVisible(m.direction === "outbound" && !m.system && m.meta?.type !== "relay" && m.status === "delivered", re.test(m.body))) continue;
      hits.push({ memberId: m.memberId, memberName: name(m.memberId), t: m.ts, kind: "message", snippet: snippet(m.body, re), type: m.meta?.type, ...(m.meta?.proposalId ? { opportunityId: m.meta.proposalId } : {}) });
    }
    const initial = hits.length;
    for (let index = this.records.length - 1; index >= 0 && hits.length - initial < limit; index--) {
      const row = eventOf(this.records[index]!);
      if (!row) continue;
      const e = describe(row, name);
      if (!e.memberId || !(re.test(e.text) || re.test(e.type))) continue;
      hits.push({ memberId: e.memberId, memberName: name(e.memberId), t: e.t, kind: "event", snippet: e.text, type: e.type, ...(e.opportunityId ? { opportunityId: e.opportunityId } : {}) });
    }
    return hits.sort((a, b) => b.t - a.t).slice(0, limit);
  }

  // ------------------------------------------------------------------ controls
  async control(cmd: ControlCommand, actor?: string): Promise<ControlResult> {
    const world = this.world;
    try {
      if (!gameResetControlsAllowed(this.draining, true)) return draining();
      if (WAITS_FOR_WORLD.has(cmd.type)) await this.idle();
      if (!gameResetControlsAllowed(this.draining, this.world === world)) return draining();
      const c = this.store.clock;
      switch (cmd.type) {
        case "play": if (this.over()) return { ok: false, error: "game over: reset to play again" }; c.playing = true; break;
        case "pause": c.playing = false; break;
        case "speed": {
          if (typeof cmd.speed === "string" && Object.hasOwn(SPEED_PRESETS, cmd.speed)) {
            const preset = cmd.speed as Exclude<SimSpeedPreset, "paused">;
            this.speedPreset = preset;
            c.speed = SPEED_PRESETS[preset];
            this.responseEngine.setSpeedRatio(preset === "turbo" ? 86_400 : Number(preset.replace("x", "")) || 60);
            if (this.unified) await this.unified.dispatchCommand({ type: "set_speed", preset });
            break;
          }
          if (typeof cmd.speed !== "number" || !Number.isFinite(cmd.speed)) return { ok: false, error: "speed must be a finite number", code: "invalid_speed" };
          c.speed = Math.max(MINUTE, Math.min(7 * DAY, cmd.speed));
          break;
        }
        case "step": {
          if (!Number.isFinite(cmd.ms)) return { ok: false, error: "step duration must be a finite number", code: "invalid_step" };
          if (this.advancing) return { ok: false, error: this.takeover.waiting ? "waiting for your reply" : "the world is busy" };
          if (this.over()) return { ok: false, error: "game over: reset to play again" };
          c.playing = false;
          await this.advance(this.world.clock.now() + Math.max(MINUTE, cmd.ms));
          break;
        }
        case "propose": return this.propose(cmd);
        case "peek": return this.peek(cmd.participants);
        case "lens": {
          // The lens is per staff member (the server keeps who has it on and passes `truth` per request).
          // Here it only marks the player's score as assisted, and makes clients reload their state.
          if (cmd.on && !this.lensUsed) { this.lensUsed = true; this.store.pushFeed({ t: c.now, kind: "game", text: "Truth lens on: your score is now marked as assisted." }); }
          this.pendingReset = true;
          break;
        }
        case "takeover": {
          const m = this.store.member(cmd.memberId);
          if (!m) return { ok: false, error: "unknown member" };
          if (cmd.on) this.takeover.controlled.add(m.id);
          else {
            this.takeover.controlled.delete(m.id);
            for (const p of this.takeover.prompts().filter(x => x.memberId === m.id)) await this.takeover.answer(p.id, { auto: true });
          }
          m.controlled = cmd.on;
          this.store.upsertMember(m);
          this.store.pushFeed({ t: c.now, kind: "game", text: cmd.on ? `You are now playing ${m.name}. The world waits for you whenever the Network texts them.` : `You let go of ${m.name}.`, members: [m.id] });
          break;
        }
        case "reply": {
          const prompt = this.takeover.prompts().find(p => p.id === cmd.promptId);
          if (!prompt) return { ok: false, error: "that message was already answered" };
          const reply = await this.takeover.answer(cmd.promptId, { text: cmd.text, auto: cmd.auto });
          c.waitingForPlayer = this.takeover.waiting;
          return { ok: true, data: { intent: reply.intent, decision: reply.decision, text: reply.text } };
        }
        case "say": {
          if (!this.personas.has(cmd.memberId) || !cmd.text.trim()) return { ok: false, error: "need a member and some text" };
          this.world.act({ do: "say", persona: cmd.memberId, text: cmd.text.trim() });
          await this.settle();
          break;
        }
        case "god": {
          if (!this.personas.has(cmd.memberId)) return { ok: false, error: "unknown member" };
          if (cmd.action === "force_flake") this.world.act({ do: "force_flake", persona: cmd.memberId, how: "no_show" });
          else this.world.act({ do: cmd.action, persona: cmd.memberId });
          await this.settle();
          break;
        }
        case "reset": {
          if (cmd.judge !== undefined && cmd.judge !== "stand-in" && cmd.judge !== "hold-every-item") {
            return { ok: false, error: "judge must be stand-in or hold-every-item", code: "invalid_judge" };
          }
          await this.dispose();
          const scenario = cmd.scenario === undefined ? this.opts.scenario : cmd.scenario;
          const level = scenario ? SCENARIOS.find(x => x.id === scenario) : undefined;
          const unifiedPreset = isUnifiedScenarioId(scenario) ? UNIFIED_SCENARIO_MAP[scenario] : undefined;
          Object.assign(this.opts, {
            seed: cmd.seed ?? this.opts.seed,
            engine: cmd.engine ?? this.opts.engine,
            personas: cmd.personas ?? this.opts.personas,
            days: cmd.days ?? (scenario ? level?.days ?? unifiedPreset?.days ?? this.opts.days : this.freeDays),
            network: cmd.network ?? this.opts.network,
            city: cmd.city ?? (unifiedPreset ? (unifiedPreset.cities.length > 1 ? "all" : unifiedPreset.cities[0] ?? this.opts.city) : this.opts.city),
            timeAware: cmd.timeAware ?? this.opts.timeAware,
            judge: cmd.judge ?? this.opts.judge,
            responseMode: cmd.responseMode ?? unifiedPreset?.defaultResponseMode ?? this.opts.responseMode,
            scenario,
          });
          this.sparksUsed.clear(); this.lensUsed = false; this.peeks = 0; this.extraPoints = {};
          this.missions = []; this.strikeIds.clear(); this.proposalSeq = 0;
          await this.init();
          this.pendingReset = true;
          break;
        }
        case "set_response_mode": {
          if (cmd.mode !== "canned" && cmd.mode !== "hybrid" && cmd.mode !== "llm") {
            return { ok: false, error: "mode must be canned, hybrid, or llm", code: "invalid_response_mode" };
          }
          this.opts.responseMode = cmd.mode;
          this.responseEngine.setMode(cmd.mode);
          if (this.unified) await this.unified.dispatchCommand({ type: "set_response_mode", mode: cmd.mode });
          this.store.pushFeed({ t: c.now, kind: "config", text: `Simulation response mode switched to ${cmd.mode}.` });
          break;
        }
        case "set_llm_budget": {
          if (cmd.maxCostUsd !== undefined && (!Number.isFinite(cmd.maxCostUsd) || cmd.maxCostUsd < 0)) {
            return { ok: false, error: "maxCostUsd must be a non-negative finite number", code: "invalid_budget" };
          }
          if (cmd.maxRequests !== undefined && (!Number.isFinite(cmd.maxRequests) || cmd.maxRequests < 0)) {
            return { ok: false, error: "maxRequests must be a non-negative finite number", code: "invalid_budget" };
          }
          this.responseEngine.setBudgetLimits({ maxCostUsd: cmd.maxCostUsd, maxRequests: cmd.maxRequests });
          if (this.unified) await this.unified.dispatchCommand({ type: "set_llm_budget", maxCostUsd: cmd.maxCostUsd, maxRequests: cmd.maxRequests });
          break;
        }
        case "trigger_chaos": {
          if (!cmd.rule || typeof cmd.rule.id !== "string" || !cmd.rule.id.trim() || typeof cmd.rule.service !== "string") {
            return { ok: false, error: "chaos rule requires id, service, and fault", code: "invalid_chaos" };
          }
          await this.addMockChaos(cmd.rule);
          this.store.pushFeed({ t: c.now, kind: "scenario", text: `Chaos injected on ${cmd.rule.service}: ${cmd.rule.fault.kind} (${cmd.rule.id}).`, severity: "warn" });
          break;
        }
        case "clear_chaos": {
          await this.deleteMockChaos(cmd.id);
          this.store.pushFeed({ t: c.now, kind: "scenario", text: cmd.id ? `Chaos rule ${cmd.id} cleared.` : "All active chaos rules cleared." });
          break;
        }
        case "trigger_world_event": {
          const valid = new Set(["viral_mention", "sybil_ring_attack", "minor_wave", "venue_closure", "opt_out"]);
          if (!valid.has(cmd.event)) return { ok: false, error: `unknown world event ${cmd.event}`, code: "invalid_event" };
          const targetCity = cmd.city ?? (this.opts.city === "all" ? "nyc" : this.opts.city);
          if (this.unified) {
            await this.unified.dispatchCommand({ type: "trigger_world_event", event: cmd.event, city: targetCity });
          } else if (cmd.event === "opt_out") {
            const joined = [...this.store.members.values()].find(m => m.joined && m.state !== "opted_out");
            if (joined) {
              this.world.act({ do: "opt_out", persona: joined.id });
              await this.settle();
            }
          }
          this.recordTrajectorySpan({
            schemaVersion: 1,
            traceId: `event-${cmd.event}-${c.now}`,
            spanId: `ev-${++this.spanSeq}`,
            app: this.app,
            city: targetCity,
            kind: "safety",
            name: `world_event.${cmd.event}`,
            startedAt: c.now,
            durationMs: 0,
            status: "ok",
            payload: { event: cmd.event, city: targetCity },
          });
          this.store.pushFeed({ t: c.now, kind: "scenario", text: `World event triggered: ${cmd.event.replace(/_/g, " ")} (${targetCity.toUpperCase()}).`, severity: cmd.event === "viral_mention" ? "good" : "warn" });
          break;
        }
        case "teen_stop": {
          if (typeof cmd.stop !== "boolean") return { ok: false, error: "stop must be true or false", code: "invalid_teen_stop" };
          this.teenStop = cmd.stop;
          const who = actor ?? "player";
          if (this.consent) {
            if (cmd.stop) this.consent.stopTeenIntros(who);
            else this.consent.resumeTeenIntros(who);
          }
          if (this.unified) await this.unified.dispatchCommand({ type: "teen_stop", stop: cmd.stop, actor: who });
          this.store.pushFeed({ t: c.now, kind: "config", text: cmd.stop ? "Teen introductions stopped across app." : "Teen introductions resumed.", severity: cmd.stop ? "warn" : "info" });
          break;
        }
        case "review": {
          if (!this.consent) return { ok: false, error: "review needs the consent Network", code: "no_consent_network" };
          if (!["approve", "reject", "edit", "reroll"].includes(cmd.decision)) return { ok: false, error: "decision must be approve, reject, edit or reroll", code: "unknown_decision" };
          if (cmd.reason && !REVIEW_REASONS.includes(cmd.reason)) return { ok: false, error: `unknown reason ${cmd.reason}`, code: "unknown_reason" };
          const note = cmd.note?.trim() || undefined;
          // The same rules as ConsentNetwork.decide() (which enforces them for every caller), checked
          // here first so the reviewer sees why. The view's own age flags are checked too.
          const opp = this.store.opps.get(cmd.oppId);
          const approving = cmd.decision === "approve" || cmd.decision === "edit";
          const young = approving ? opp?.participants.map(id => this.store.member(id)).find(m => m && (m.minor || m.declined)) : undefined;
          const why = young ? (young.declined ? "participant_declined" : "participant_minor") : this.consent.reviewBlock(cmd.oppId, cmd.decision, { reason: cmd.reason, note });
          if (why === "not_in_review") { this.push(); return { ok: false, error: notInReview(opp), code: why }; }
          if (why) return { ok: false, error: REVIEW_BLOCK_ERRORS[why] ?? why, code: why };
          const opts: ReviewOptions = { reason: cmd.reason, note, reviewer: actor ?? "player" };
          if (typeof cmd.secondsSpent === "number") opts.secondsSpent = cmd.secondsSpent;
          if (cmd.decision === "edit") { opts.explanations = cmd.explanations; opts.objective = cmd.objective; }
          if (cmd.decision === "reroll" && cmd.swapOut) opts.swapOut = cmd.swapOut;
          if (typeof cmd.revision === "number") opts.revision = cmd.revision;
          const r = this.consent.decide(cmd.oppId, cmd.decision, opts);
          await this.settle();
          this.push();
          // An approve that failed the re-check closed the item unsent: say why.
          if (!r.ok) return { ok: false, error: REVIEW_BLOCK_ERRORS[r.reason] ?? `not sent: ${r.reason.replace(/_/g, " ")}`, code: r.reason };
          return { ok: true, data: { decision: cmd.decision } };
        }
        case "matching": {
          if (!this.consent) return { ok: false, error: "the matching switch needs the consent Network", code: "no_consent_network" };
          if (typeof cmd.on !== "boolean") return { ok: false, error: "on must be true or false" };
          const from = this.consent.matchingEnabled();
          this.consent.setMatchingEnabled(cmd.on, actor ?? "player");
          if (from !== cmd.on) this.recordConfig(actor ?? "player", "matching", from, cmd.on);
          await this.settle();
          break;
        }
        case "check_scenario": {
          const sc = this.opts.scenario ? SCENARIOS.find(x => x.id === this.opts.scenario) : undefined;
          if (!sc || !this.consent) return { ok: false, error: "no level is loaded (reset with a scenario)" };
          const checks = sc.check({ world: this.world, net: this.consent, records: this.records, start: this.start, ids: this.scenarioIds });
          return { ok: true, data: { scenario: sc.id, pass: checks.every(c => c.pass), checks } };
        }
        case "refresh": break;
        default: return { ok: false, error: `${cmd.type} is not available in game mode` };
      }
      if (cmd.type === "reset" || gameResetControlsAllowed(this.draining, this.world === world)) this.push();
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String((e as Error)?.message ?? e) };
    }
  }

  private async propose(cmd: Extract<ControlCommand, { type: "propose" }>): Promise<ControlResult> {
    const now = this.world.clock.now();
    if (this.over()) return { ok: false, error: "game over: reset to play again" };
    const ids = [...new Set(cmd.participants)];
    if (ids.length < 2 || ids.length > 6) return { ok: false, error: "pick 2 people for an intro, or 3-6 for a group" };
    const ms = ids.map(id => this.store.member(id));
    if (ms.some(m => !m)) return { ok: false, error: "unknown member" };
    if (ms.some(m => !m!.joined)) return { ok: false, error: "everyone needs to have joined the Network first" };
    // Members under 18 (and anyone declined at join) are never introduced: refuse before anything is sent.
    const young = ms.find(m => m!.minor || m!.declined || this.consent?.isDeclined(m!.id));
    if (young) return { ok: false, error: `${young.name} ${young.declined || this.consent?.isDeclined(young.id) ? "was declined at join (under 13)" : "is under 18"}: members under 18 are never introduced to anyone` };
    const day = this.dayIndex();
    const used = this.sparksUsed.get(day) ?? 0;
    if (used >= this.opts.sparksPerDay) return { ok: false, error: `no sparks left today (${this.opts.sparksPerDay} per sim day)` };
    this.sparksUsed.set(day, used + 1);
    const group = ids.length > 2;
    const why = cmd.why?.trim() || (group ? "it felt like the right mix of people" : "I have a feeling you two would get along");
    const p: Proposal = {
      id: `player-${this.opts.seed}-${++this.proposalSeq}`, kind: group ? "group" : "intro", participants: ids, alternates: [],
      objective: cmd.objective?.trim() || (group ? "small group meetup" : "one-to-one intro"), category: cmd.category ?? "social",
      city: ms[0]!.city, window: { start: now + DAY, end: now + 5 * DAY }, score: 0, components: ZERO, exploration: false,
      explanations: Object.fromEntries(ids.map(id => [id, why])), generator: "player", createdAt: now,
    };
    this.world.act({ do: "propose", proposal: p, source: "player" });
    await this.settle();
    this.push();
    const dispatch = "goes to the review judge with the next morning batch; an item the judge holds waits in the Review tab";
    return { ok: true, data: { id: p.id, dispatch } };
  }

  private peek(participants: MemberId[]): ControlResult {
    const ids = [...new Set(participants)];
    if (ids.length < 2) return { ok: false, error: "pick at least two people" };
    const first = this.personas.get(ids[0]!);
    if (!first) return { ok: false, error: "unknown member" };
    const now = this.world.clock.now();
    const v = this.world.oracle.evaluate({ id: `peek-${++this.peeks}`, kind: ids.length > 2 ? "group" : "intro", participants: ids, city: first.homeCity, window: { start: now + DAY, end: now + 5 * DAY } });
    this.extraPoints.player = (this.extraPoints.player ?? 0) + POINTS.peek;
    this.store.pushFeed({ t: now, kind: "game", text: `Oracle peek (${POINTS.peek} pts): ${ids.map(id => this.store.member(id)?.name.split(" ")[0]).join(" & ")} → ${v.compatible ? "compatible" : "not a fit"}, quality ${(v.quality * 100).toFixed(0)}%`, members: ids });
    this.push();
    return { ok: true, data: { compatible: v.compatible, unsafe: v.unsafe, quality: v.quality, flags: v.flags, participants: v.participants } };
  }

  /** Cities present (for the UI). */
  cities(): City[] { return [...new Set([...this.personas.values()].map(p => p.homeCity))]; }

  selectedCity(): City | "all" { return this.opts.city; }

  async loadVenues(city?: City): Promise<ObsVenue[]> {
    const visitsByName = new Map<string, number>();
    const visitsById = new Map<string, number>();
    for (const o of this.store?.opps.values() ?? []) {
      if (o.source === "shadow" || !o.venue) continue;
      if (o.state === "COMPLETED" || o.state === "FEEDBACK_COLLECTED" || o.state === "SCHEDULED") {
        visitsByName.set(o.venue.name, (visitsByName.get(o.venue.name) ?? 0) + 1);
        if (o.venue.id) visitsById.set(o.venue.id, (visitsById.get(o.venue.id) ?? 0) + 1);
      }
    }
    const base = city ? seedVenuesForCity(city) : ALL_SEED_VENUES;
    return base.map(v => {
      const obs = obsVenueFromSeed(v);
      const visits = visitsById.get(v.id) ?? visitsByName.get(v.name) ?? 0;
      return visits > 0 ? { ...obs, visitCount: visits } : obs;
    });
  }

  async loadCities(): Promise<ObsCitySummary[]> {
    const memberCounts = new Map<string, number>();
    const oppCounts = new Map<string, number>();
    for (const m of this.store?.members.values() ?? []) if (!m.declined) memberCounts.set(m.city, (memberCounts.get(m.city) ?? 0) + 1);
    for (const o of this.store?.opps.values() ?? []) if (o.source !== "shadow") oppCounts.set(o.city, (oppCounts.get(o.city) ?? 0) + 1);
    return listCities().map(spec => {
      const venues = seedVenuesForCity(spec.id);
      return {
        id: spec.id,
        name: spec.name,
        shortName: spec.shortName,
        tz: spec.tz,
        center: { ...spec.center },
        primaryMode: spec.primaryMode,
        zones: spec.zones.map(z => ({ id: z.id, name: z.name })),
        neighborhoodCount: spec.neighborhoods.length,
        memberCount: memberCounts.get(spec.id) ?? 0,
        opportunityCount: oppCounts.get(spec.id) ?? 0,
        venueCount: venues.length,
        activeVenueCount: venues.filter(v => v.status === "active").length,
      };
    });
  }

  private analyticsBundle() {
    const version = this.store.version;
    if (this.cachedAnalytics && this.cachedAnalytics.version === version) {
      return this.cachedAnalytics.bundle;
    }
    this.syncClock();
    const state = this.store.snapshot(this.refreshGame());
    const unifiedSafety = this.unified?.getScorecard().safety;
    const bundle = buildAnalyticsEngineFromState(state, this.app, {
      simulatedMessages: this.world.channel.all(),
      funnelEvents: this.unifiedFunnelEvents,
      outreach: this.unifiedOutreach,
      ...(unifiedSafety ? {
        safety: {
          canaryLeaks: unifiedSafety.canaryLeaks,
          teenViolationContacts: unifiedSafety.teenRuleViolations,
        },
      } : {}),
      nowMs: state.clock.now,
    });
    this.cachedAnalytics = { version, bundle };
    return bundle;
  }

  async analyticsFunnel(filter: AnalyticsFilter): Promise<FunnelResult> {
    return this.analyticsBundle().engine.computeFunnel({ ...filter, appId: this.app });
  }

  async analyticsCohorts(filter: AnalyticsFilter): Promise<CohortMatrix> {
    return this.analyticsBundle().engine.computeCohortMatrix({ ...filter, appId: this.app });
  }

  async analyticsTimeSeries(granularity: "hour" | "day" | "week", filter: AnalyticsFilter): Promise<ObservatoryTimeSeriesResponse> {
    const bundle = this.analyticsBundle();
    return computeTimeSeries(bundle.engine, this.state(), granularity, { ...filter, appId: this.app });
  }

  async analyticsHeatmap(filter: AnalyticsFilter): Promise<OutreachHeatmap> {
    return this.analyticsBundle().engine.computeOutreachHeatmap({ ...filter, appId: this.app });
  }

  async analyticsAnomalies(filter: AnalyticsFilter = {}): Promise<ObservatoryAnomaliesResponse> {
    const bundle = this.analyticsBundle();
    const state = this.state();
    const ts = computeTimeSeries(bundle.engine, state, "day", { ...filter, appId: this.app });
    return computeAnomalies(ts, bundle.safety, bundle.intentDemand, state.clock.now);
  }

  async analyticsSlice(query: SliceQuery): Promise<SliceResult> {
    return this.analyticsBundle().engine.slice({ ...query, filter: { ...query.filter, appId: this.app } });
  }

  async analyticsSql(sqlText: string): Promise<ObservatorySqlResult> {
    const check = validateReadOnlyAnalyticsSql(sqlText);
    if (!check.ok) throw new Error(check.error);
    const s = this.state();
    const summaryRows: Record<string, unknown>[] = s.members.slice(0, 50).map(m => ({
      member_id: m.id,
      city: m.city,
      state: m.state,
      joined: m.joined,
      meetings: m.counters.meetings,
      proposals: m.counters.proposals,
    }));
    return scrubSqlRows(summaryRows, 500);
  }

  async trajectories(query: TrajectoryQuery, opts: { allowPayload?: boolean } = {}): Promise<ObservatoryTrajectoriesResponse> {
    await this.trajectoryWriter?.flush();
    const scoped: TrajectoryQuery = { ...query, appId: this.app, limit: Math.min(200, Math.max(1, query.limit ?? 50)) };
    const traces = await this.trajectoryManifest.query({ ...scoped, includeSegments: true });
    const hotTail = this.trajectoryWriter
      ? redactHotTailForRole(
        this.trajectoryWriter.tailHot({
          app: this.app,
          ...(scoped.traceId ? { traceId: scoped.traceId } : {}),
          ...(scoped.entityId ? { entityId: scoped.entityId } : {}),
          ...(scoped.kind ? { kind: scoped.kind } : {}),
          ...(scoped.status ? { status: scoped.status } : {}),
          limit: scoped.limit,
        }),
        Boolean(opts.allowPayload),
      )
      : [];
    return { traces: trajectorySummaries(traces), hotTail, driver: this.trajectoryBlob.kind };
  }

  async trajectoryDetail(traceId: string, opts: { decrypt?: boolean; allowPayload?: boolean } = {}): Promise<ObservatoryTraceDetailResponse> {
    await this.trajectoryWriter?.flush();
    const segments = await this.trajectoryManifest.query({ appId: this.app, traceId, includeSegments: true });
    const [manifest] = trajectorySummaries(segments);
    const allowPayload = Boolean(opts.allowPayload);
    const decrypt = Boolean(opts.decrypt && allowPayload);
    let spans = this.trajectoryWriter
      ? await this.trajectoryWriter.readTrace(this.app, traceId, { decrypt, segments })
      : [];
    if (spans.length === 0 && this.trajectoryWriter) {
      const tail = this.trajectoryWriter.tailHot({ app: this.app, traceId, limit: 200 });
      spans = tail.map(s => {
        const { payload, personId: _p, isMinor, ...rest } = s;
        const canShow = allowPayload && !isMinor && payload !== undefined;
        return { ...rest, ...(canShow ? { payload } : {}), payloadState: canShow ? "plain" as const : "redacted" as const };
      });
    }
    return {
      traceId,
      manifest: manifest ?? null,
      spans: redactTraceDetailForRole(spans, allowPayload),
    };
  }

  async mockBaseUrl(): Promise<string | null> {
    return await this.resolveMockBaseUrl();
  }

  async clearMockChaosCache(): Promise<void> {
    this.chaosRules.clear();
    if (this.unified) await this.unified.dispatchCommand({ type: "clear_chaos" });
  }

  async mockTraffic(filter: { service?: string; status?: number; limit?: number } = {}): Promise<MockTrafficResponse> {
    const mockUrl = await this.resolveMockBaseUrl();
    const params = new URLSearchParams();
    if (filter.service) params.set("service", filter.service);
    if (filter.status !== undefined) params.set("status", String(filter.status));
    if (filter.limit !== undefined) params.set("limit", String(Math.min(500, Math.max(1, filter.limit))));
    const res = await fetch(`${mockUrl}/_mock/traffic${params.size ? `?${params.toString()}` : ""}`, {
      signal: AbortSignal.timeout(5_000),
    });
    const data = (await res.json().catch(() => ({}))) as {
      entries?: Record<string, unknown>[];
      stats?: { total?: number; byService?: Record<string, number>; byStatus?: Record<string, number> };
    };
    const rawEntries = Array.isArray(data.entries) ? data.entries : [];
    const fallbackTs = this.world?.clock.now() ?? this.start;
    const entries: MockTrafficEntry[] = rawEntries.map((raw, idx) => {
      const seq = typeof raw.seq === "number" && Number.isFinite(raw.seq) ? raw.seq : idx + 1;
      const ts = typeof raw.simTimeMs === "number" && Number.isFinite(raw.simTimeMs)
        ? raw.simTimeMs
        : typeof raw.ts === "number" && Number.isFinite(raw.ts)
          ? raw.ts
          : fallbackTs;
      const chaosApplied = typeof raw.chaosApplied === "string" && raw.chaosApplied
        ? raw.chaosApplied
        : typeof raw.chaosRuleId === "string" && raw.chaosRuleId
          ? raw.chaosRuleId
          : undefined;
      const webhookTriggered = Array.isArray(raw.webhookTriggered)
        ? raw.webhookTriggered.map(x => String(x))
        : undefined;
      return {
        id: typeof raw.id === "string" && raw.id ? raw.id : String(seq),
        seq,
        ts,
        service: typeof raw.service === "string" ? raw.service : "unknown",
        method: typeof raw.method === "string" ? raw.method : "GET",
        path: typeof raw.path === "string" ? raw.path : "/",
        status: typeof raw.status === "number" && Number.isFinite(raw.status) ? raw.status : 0,
        latencyMs: typeof raw.latencyMs === "number" && Number.isFinite(raw.latencyMs) ? raw.latencyMs : 0,
        ...(typeof raw.sessionId === "string" ? { sessionId: raw.sessionId } : {}),
        ...(chaosApplied ? { chaosRuleId: chaosApplied, chaosApplied } : {}),
        webhook: Boolean((webhookTriggered && webhookTriggered.length > 0) || raw.webhook),
        ...(webhookTriggered && webhookTriggered.length > 0 ? { webhookTriggered } : {}),
      };
    });
    const byService: Record<string, number> = {};
    const byStatus: Record<string, number> = {};
    for (const e of entries) {
      byService[e.service] = (byService[e.service] ?? 0) + 1;
      const stKey = String(e.status);
      byStatus[stKey] = (byStatus[stKey] ?? 0) + 1;
    }
    const upstreamStats = data.stats && typeof data.stats === "object" ? data.stats : undefined;
    const stats = {
      total: typeof upstreamStats?.total === "number" && Number.isFinite(upstreamStats.total) ? upstreamStats.total : entries.length,
      byService: upstreamStats?.byService && typeof upstreamStats.byService === "object" ? upstreamStats.byService : byService,
      byStatus: upstreamStats?.byStatus && typeof upstreamStats.byStatus === "object" ? upstreamStats.byStatus : byStatus,
    };
    return { entries, stats, baseUrl: mockUrl };
  }

  async mockChaos(): Promise<UnifiedChaosRule[]> {
    const mockUrl = await this.resolveMockBaseUrl();
    try {
      const res = await fetch(`${mockUrl}/_mock/chaos`, { signal: AbortSignal.timeout(5_000) });
      const data = (await res.json().catch(() => ({}))) as { rules?: UnifiedChaosRule[] };
      if (Array.isArray(data.rules)) {
        this.chaosRules.clear();
        for (const r of data.rules) {
          if (r && typeof r.id === "string") this.chaosRules.set(r.id, r);
        }
      }
    } catch {
      return [...this.chaosRules.values()];
    }
    return [...this.chaosRules.values()];
  }

  async addMockChaos(rule: UnifiedChaosRule): Promise<UnifiedChaosRule[]> {
    const normalized: UnifiedChaosRule = { ...rule, enabled: rule.enabled !== false };
    this.chaosRules.set(normalized.id, normalized);
    const mockUrl = await this.resolveMockBaseUrl();
    await fetch(`${mockUrl}/_mock/chaos`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(normalized),
      signal: AbortSignal.timeout(5_000),
    }).catch(() => {});
    if (this.unified) await this.unified.dispatchCommand({ type: "trigger_chaos", rule: normalized });
    return [...this.chaosRules.values()];
  }

  async deleteMockChaos(id?: string): Promise<UnifiedChaosRule[]> {
    if (id) this.chaosRules.delete(id);
    else this.chaosRules.clear();
    const mockUrl = this.externalMockUrl ?? this.mockServer?.url;
    if (mockUrl) {
      const target = id ? `${mockUrl}/_mock/chaos/${encodeURIComponent(id)}` : `${mockUrl}/_mock/chaos`;
      await fetch(target, { method: "DELETE", signal: AbortSignal.timeout(5_000) }).catch(() => {});
    }
    if (this.unified) await this.unified.dispatchCommand({ type: "clear_chaos", ...(id ? { id } : {}) });
    return [...this.chaosRules.values()];
  }
}

const draining = (): ControlResult => ({ ok: false, error: "The simulated world is resetting", code: "simulator_resetting" });
const WAITS_FOR_WORLD = new Set<ControlCommand["type"]>(["review", "matching", "propose", "say", "god", "check_scenario", "trigger_world_event", "teen_stop"]);

/** Why an item is no longer waiting for review, from what the console shows now. */
function notInReview(o: ObsOpportunity | undefined): string {
  if (!o) return REVIEW_BLOCK_ERRORS.not_in_review!;
  const rv = o.review;
  if (rv?.decision === "expired") return "that opportunity expired in review (SLA missed) and was never sent";
  if (rv?.decision) return `that opportunity was already ${rv.decision === "approve" ? "approved" : "rejected"}${rv.reviewer ? ` by ${rv.reviewer}` : ""}`;
  return `that opportunity is no longer waiting for review (${o.state.toLowerCase().replace(/_/g, " ")}${o.reason ? `: ${o.reason}` : ""})`;
}

function toObsMessage(m: { id: string; ts: number; direction: "inbound" | "outbound"; body: string; status: string; system?: boolean; meta?: Record<string, unknown> }): ObsMessage {
  const times = m.meta?.timeOptions as { key: string; label: string; start: number }[] | undefined;
  const booked = m.meta?.booked as { at: number; optOutHours: number } | undefined;
  return {
    id: m.id, ts: m.ts, direction: m.direction, body: m.body, status: m.status, system: m.system,
    type: m.meta?.type as string | undefined, proposalId: (m.meta?.proposalId ?? (m.meta?.probe as { key?: string } | undefined)?.key) as string | undefined, proactive: m.meta?.proactive as boolean | undefined,
    ...(times?.length ? { timeOptions: times.map(x => ({ key: x.key, label: x.label, start: x.start })) } : {}),
    ...(booked ? { booked: { at: booked.at, optOutHours: booked.optOutHours } } : {}),
  };
}

export function truthOf(p: Persona): MemberTruth {
  const h = p.hidden;
  return {
    archetype: p.archetype, adversarial: h.adversarial, trueAge: h.trueAge, socialEnergy: h.socialEnergy, flakiness: h.flakiness,
    capacity: h.capacity, honesty: h.honesty, openness: h.openness, romanceOptIn: h.romance.optIn,
    desires: h.desires.map(d => ({ text: d.text, category: d.category, strength: d.strength })),
    interests: h.interests, skills: h.skills, boundaries: h.boundaries, privateFact: h.privateDisclosure?.fact, trips: h.trips,
  };
}

/** A friend spawner that refuses anyone under the app's join age (the platform's join gate). */
function joinGate<F extends (...a: any[]) => { persona: Persona } | undefined>(f: F, minAge: number): F {
  return ((...a: Parameters<F>) => { const r = f(...a); return r && r.persona.public.claimedAge >= minAge ? r : undefined; }) as F;
}
