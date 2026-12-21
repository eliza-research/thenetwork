# Matching, interviews, and job seats

## Story: Matching, interviews, and job seats

A member needs a match that fits their app, profile, preferences, and availability.

### Safety rules and reachability

Check candidate eligibility, profile corrections, consent flow, matching budgets, and job-seat capacity. The model defines the checks in `safety`, the reachable states in `witness_*`, and the replay traces in `run` definitions.

The [global selection spec](../selectionRun.md) generates the default selector’s phase and reservation transitions. The [Love assignment spec](../loveAssignment.md) generates the pack’s round and pair reservations. The [Love onboarding spec](../loveOnboarding.md) generates read-back and question routing and confirmation decisions. The [Career capacity spec](../careerCapacity.md) generates the seat occupancy and remaining-capacity rules. This reference model also includes the downstream service gate.

The [candidate screening spec](../candidateScreening.md) generates the ordered hard-check transitions and the first refusal used before scoring.

The [matching question spec](../engineAsks.md) generates Network and Love question eligibility, per-question timing and caps, and the engine's proactive reservations before proposal selection.

In the Date and Hire engine runs, a pair must pass the [pair value gate](../pairValue.md) for its [lane](../matchLane.md) and be kept by a [bounded candidate search](../candidateSearch.md). This model abstracts the scores and the search result. The [candidate pool model](candidate_pool.md) follows search, screening, circles and [global selection](../selectionRun.md).

The age invariant is `teenFriendAgeRule` ([friend introductions with a minor](../friendIntroAge.md)). The model has the staff stop `teenStopped` (false at the start). The love Lovelane is not a friendship lane (`teenFriendLane` is false), so the pair age rule is the adult rule whether or not teen introductions are stopped: a minor is never matched in slop.date (`loveAgeOk`). The ntwrk `Friend` lane is not in this model; slop.date and peon.biz never match a minor (`teenFriendApp` is false for both). The career part of this model has no member ages, so this model makes no claim about peon.biz. The pair prefix of `pairReason` (`pairAgeAllowed`) is the same for every lane; the [engine rules](engine_rules.md) model checks it for a lane that is not a friendship lane (its `romance` category), and `packages/engine/test/career-cofounder.integration.test.ts` ("refuses a minor") covers a peon.biz pair. The teen branch of the rule is checked in the [candidate pool](candidate_pool.md) and [engine rules](engine_rules.md) models. Changed (owner decision 2026-11-22, answers A1 to A5): the age rule allows teen friendship pairs, which no lane of this model offers.

[Standing intent freshness](../standingIntent.md) governs matching
evidence, judgment views, probe order, and cached matching profiles. The [repeat encounter rules](../repeatEncounter.md) require consent tied to the same completed meeting before a repeat candidate exists.

[Booked meeting settlement](../meetingSettlement.md#a-liked-date-paces-new-proposals-from-its-booked-start) supplies the date for Love's proposal pause. The model records the date at the meeting transition and associates accepted feedback with its exact opportunity. It uses one opportunity per pair. The backend regression covers the fallback for older feedback without an opportunity ID.

[Love radius](../loveRadius.md#date-planning-uses-the-matched-members-canonical-profiles) gives matching and the standalone planner the same bounded member-alias rules. The reference trace covers the lookup. The seeded engine test covers cache order and verifies identical plans.

The [profile skill rule](../profileSkillLearning.md) applies to the offline reader. The Network adds eligible skills to the member's matching facets and retains previously learned skills. The model takes the reader's clause evidence as input. The optional model reader has its own prompt and validator and is outside this transition.

The [Love onboarding reader rules](../loveOnboarding.md) distinguish a
possible match's gender and age range from member facts. The resulting
profile state uses only the member's own age for the age gate. A spelled
distance and its equivalent in digits produce the same radius input.

[Job posting policy](../postingPolicy.md#a-post-with-a-workplace-needs-a-supported-area) makes a supported site a condition of in-person read-back and publication. The Career model below covers onsite and hybrid posts. A direct area answer can complete an unconfirmed draft, and an early yes leaves it open. The signed integration also covers an update to remote mode, which does not require a site.

Imported from `quint/matching_engine.qnt` at `30d950e`. See [model index](README.md) for scope and commands.

```quint
// -*- mode: Bluespec; -*-
// quint-check: max-steps=40 max-samples=4000 verify-steps=6
//
// The matching engine and the app packs as the ConsentNetwork drives them (module plan:
// docs/research/2026-11-07-state-machines.md section 6.16). Machines: engine-pipeline, hard-filter-chain,
// love-onboarding, probe-flow, global-selection, judge-passes-and-cache, love-assignment, job-posting,
// job-seat-item, career-candidate-onboarded, career-employer-verified, love-time-venue-booking,
// love-pair-reprobe. See docs/research/quint-findings/matching_engine.md for the original defect fixes.
// The engine runs use the following pack rules.
//   - slop.date: one Date membership per love market of a member that memberReason accepts
//     (packs/love/generators.ts loveVectors.memberships), with the capacity laneLimits(Date).weeklyCapacity
//     minus recentProactive. The one generator turns the Lovelane's search edges into candidates
//     (loveGenerators: w.match.edges). A pair has a value only through match/pair.ts pairValueOf: the pack
//     pair rules (packs/love/rules.ts lovePairRules, the radius in geo.ts), both compatibility estimates at
//     the lane floor and the private rating standings within the band plus the uncertainties. Screening
//     refuses a candidate without a lane or a pair value (filters.ts laneReason). Presence search
//     only checks markets that pass both distance limits, and can fall back within that set
//     (packs/love/geo.ts overlap, geo.ts overlapInMarkets). loveAssign
//     (packs/love/assign.ts) opens round 1 with the exposure floor (policy.ts exposureFloor: floor
//     members, highest carried debt first, each reserve their best edge that fits, up to the floor cap),
//     then runs one greedy pass per round over the edges (scarce members first, then value order), each
//     member once per round and never past the capacity left (hasRoom). Every reservation goes through
//     canReservePair and reservePair; the floor order and cap are shell decisions outside the model.
//   - peon.biz: a job seat is a Hire entity on the Offering side owned by its manager; the level fit is the
//     Hire lane's parity band. The pack refusal is packs/career/selection.ts careerAllows (a slate cap per
//     job and the Hire weekly capacity per candidate), which
//     policy.ts honors in every selection phase.
// The onboarding and posting parts retain earlier line references. Use the function names to find them.
//
// Abstractions (quint/README.md rule 7):
//   - Scores, the orientation check and the readers (extract.ts readMessage, jobs.ts parsePosting) are
//     oracles: a message is one nondeterministic "kind", and the engine picks any eligible pair with a pair
//     value (the bounded search may keep fewer; candidate_pool checks the search itself).
//   - The Date pair value is a fixed oracle: DATE_UNVALUED lists the pairs whose compatibility or private
//     rating standing gives no value. The Hire pair value is the posting's `seniority` flag (the level fits
//     the Hire band) together with the other pack rules.
//   - Time is a day count. Ticks are 1, 3, 7 or 30 days.
//   - love: three adults a, b, c and one member k aged 15. Only b smokes. The five hard fields are two
//     bits: `core` (gender, seeks, age range, distance) and `loc` (a placeable location).
//   - career: one hiring manager with postings A and B. Each posting has one tracked candidate and
//     at most one prior interview. After that interview settles, the tracked candidate represents
//     a different eligible applicant for that posting.
  //   - The engine run and the Network gate of one run are one action (in memory, then one unit).
  //     The standingIntent spec owns evidence-triggered scope and the daily queue shared by those runs.
//
// Values that are not in `safety` (each one names a defect that is not fixed, and why):
//   readBackBeforeMatch (SD-060, skipped: founder decision), readBackHasPath (SD-418, not reproduced:
//   the designed read-back cap), locatedBeforeMatchStrict (the 7-day silent fallback of the SD-209 fix,
//   by design), noBasicsAfterAnswer (the SD-419 fix bounds the ask, it does not remove it),
//   activeIsLive (SD-121, skipped), postedCanMatch (SD-226, skipped).
module matching_engine {

  // ------------------------------------------------------------------ constants
  pure val NONE = -1000
  pure val LOVE_MEMBERS = Set("a", "b", "c", "k")
  pure def canonicalMember(known: Set[str], aliases: str -> str, incoming: str): str =
    0.to(7).fold(incoming, (id, _) => if (known.contains(id) or not(aliases.keys().contains(id))) id else aliases.get(id))

  pure val LOVE_ADULTS = Set("a", "b", "c")
  pure val AGE = Map("a" -> 30, "b" -> 28, "c" -> 32, "k" -> 15)
  pure val SMOKERS = Set("b")
  pure val PAIRS = Set(("a", "b"), ("a", "c"), ("b", "c"), ("a", "k"), ("b", "k"), ("c", "k"))
  // Pairs with no Date pair value (spec/pairValue.md): b and c rate each other below the lane floor.
  pure val DATE_UNVALUED = Set(("b", "c"))
  pure val MAX_ASKS = 2            // extract.ts MAX_ASKS_PER_QUESTION (read-back cap: service/packs.ts); options.ts maxAsksPerField
  pure val REPROBE_DAYS = 7        // packs/love/options.ts reprobeAfterDays (rules.ts already_introduced)
  pure val LIKED_DATE_DAYS = 10    // packs/love/options.ts pacing.likedDateDays
  pure val GATE_DAYS = 60          // network.ts gateReason and pairHistory(a, b, 60) (gate and avoid edges)
  pure val BUDGET_N = 2            // spec/matchLane.md laneLimits(Date).weeklyCapacity 2; outreach budget.normal 2 over 7 days
  pure val BUDGET_DAYS = 7
  pure val SWEEP_DAYS = 3          // network.ts awaiting cleared after 3 days
  pure val SILENT_DAYS = 7         // packs/love/profile.ts SILENT_AFTER_DAYS
  pure val BASICS_EVERY = 21 // packs/love/index.ts
  pure val JUDGE_TTL = 7           // config.ts judge.ttlMs = 7 days for a reused cache
  pure val HORIZON = 90            // jobs.ts intent horizonDays 90; world.ts live intents only
  pure val MAX_NOW = 150
  pure val POSTINGS = Set("A", "B")
  pure val MESSAGE_KINDS = Set("core", "coreChange", "loc", "dbAdd", "dbRemove", "dbNone", "goal", "yes", "no", "nothing")
  pure val FOCI = Set("love", "loveSafety", "career", "careerSafety", "flow", "plan")

  // ------------------------------------------------------------------ types
  type Ob = { core: bool, loc: bool, confirmed: bool, readBacks: int, db: bool, noDb: bool, goal: bool }
  type Opp = { stage: str, at: int, everBooked: bool, meetingAt: int, feedbackFrom: Set[str], likedBy: Set[str] }
  type LoveDate = { meetingAt: int, opportunity: (str, str), liked: bool }
  type Love = {
    minor: str -> bool, held: str -> bool, ob: str -> Ob, tags: str -> Set[str],
    // awaiting: the open wait ("none", "readback", "question"); askedField: what the last ask was about
    // ("none", "readback", "core", "loc", "goal", "db", "basics"); pendingAsk: the last ask is unanswered.
    awaiting: str -> str, awaitingAt: str -> int, pendingAsk: str -> bool, askedField: str -> str,
    // The first love_location ask, and whether any of them was answered (profile.ts silentAsks).
    locAskAt: str -> int, locAnswered: str -> bool,
    lastBasicsAsk: str -> int, basicsAsks: str -> int,
    opp: (str, str) -> Opp, netDeclAt: (str, str) -> int, engDeclAt: (str, str) -> int,
    lastDate: str -> LoveDate,
    // sentTimes: invites sent (the Network budget); billed: per pair, the proposals the engine counts.
    sentTimes: str -> List[int], billed: (str, str) -> List[int],
    judgeOn: bool, judgeLast: (str, str) -> int, judgeCalls: int
  }
  type LoveHist = {
    lostAnswer: bool, matchedUnconfirmed: bool, matchedUnlocated: bool, matchedUnasked: bool,
    matchedMinor: bool, matchedHeld: bool, matchedNoValue: bool, gateDisagree: bool, selectedOverBudget: bool,
    hikeAtNight: bool, bookedConfirmed: bool, judgeRepeat: bool, basicsAfterAnswer: bool, lateRead: bool
  }
  type Posting = { status: str, openings: int, stated: int, reason: str, createdAt: int, version: int, seniority: bool, areaOk: bool }
  type Draft = { kind: str, id: str, openings: int, seniority: bool, areaOk: bool, mustDup: bool, said: str }
  type Seat = { stage: str, reviewedVersion: int, yesVersion: int, acceptedAt: int,
    priorInterview: str, priorAcceptedAt: int, priorFeedbackAt: int }
  type Career = {
    env: str, posting: str -> Posting, draft: Draft, verified: bool, candDraft: bool, candOn: bool, mgrHeld: bool,
    // A no is kept per seat (network.ts seatSide, markDeclined): the pair is (candidate, seat).
    seat: str -> Seat, declAt: str -> int, introduced: Set[str]
  }
  type CareerHist = {
    reopened: bool, openingsLost: bool, mcpConfirmed: bool, filledLost: bool, saveFailed: bool,
    crossJobBlock: bool, engineSelectedHeld: bool, seatFilled: bool, candidateConfirmed: bool
  }
  type Flow = { n: int, stage: str, answers: str -> str }
  type PlanFacts = { minor: bool, budgetFull: bool, reliabilityHold: bool }

  // ------------------------------------------------------------------ state
  var now: int
  var love: Love
  var sh: LoveHist
  var career: Career
  var ph: CareerHist
  var flow: Flow
  var plan: PlanFacts
  var lastAction: str
  // The parts share only `now`, so a trace that steps one part (and time) covers all its behaviours.
  // "loveSafety" is "love" plus holds and late minor ages, "careerSafety" is "career" plus the manager's
  // hold; "love" and "career" leave them out so that deep
  // witnesses stay reachable by random simulation.
  var focus: str
  // spec/teenIntroSwitch.md: the stored staff stop (default false: teen introductions are on from the start).
  var teenStopped: bool

  // ------------------------------------------------------------------ love helpers
  pure val emptyOb: Ob = { core: false, loc: false, confirmed: false, readBacks: 0, db: false, noDb: false, goal: false }
  pure def has(p: (str, str), m: str): bool = p._1 == m or p._2 == m
  pure def isOpen(stage: str): bool = stage == "review" or stage == "probing" or stage == "scheduled"  // network.ts OPEN_STAGES
  pure def window(l: List[int], t: int, days: int): int = l.select(x => t - x < days).length()
  pure def listHas(l: List[int], v: int): bool = l.foldl(false, (acc, x) => acc or x == v)

  // extract.ts mergeReading for one message kind (the reader is the oracle).
  pure def applyKind(o: Ob, k: str): Ob =
    if (k == "core" or k == "coreChange") { ...o, core: true }
    else if (k == "loc") { ...o, loc: true }
    else if (k == "dbAdd") { ...o, db: true, noDb: false }
    else if (k == "dbRemove") { ...o, db: false }               // "smoking is fine": removed, noDealbreakers stays unset
    else if (k == "dbNone") { ...o, db: false, noDb: true }
    else if (k == "goal") { ...o, goal: true }
    else o
  // extract.ts stripMeta: only the hard fields and the age reset a confirmation.
  pure def changedHard(o: Ob, k: str): bool =
    k == "coreChange" or (k == "core" and not(o.core)) or (k == "loc" and not(o.loc))
  // onboard.ts view(): any field change.
  pure def changedAny(o: Ob, k: str): bool =
    changedHard(o, k) or (k == "dbAdd" and not(o.db)) or (k == "dbRemove" and o.db)
    or (k == "dbNone" and (o.db or not(o.noDb))) or (k == "goal" and not(o.goal))
  // The onboarding state after one answer to a wait `aw` (onboard.ts after a read-back, else extract.ts).
  pure def readAnswer(o: Ob, aw: str, k: str): Ob =
    val conf = if (aw == "readback") (if (changedAny(o, k)) false else k == "yes")
               else (if (changedHard(o, k)) false else o.confirmed)
    { ...applyKind(o, k), confirmed: conf }
  // extract.ts loveOnboardTags, then network.ts learnAppTags (keep, replace, add). Fixed (SD-061, 8a14083):
  // `replaces` always holds "love:dealbreaker:" (extract.ts), so a dealbreaker taken back drops its tag.
  pure def tagsAfter(old: Set[str], o: Ob): Set[str] =
    val add = Set("core", "loc", "db:smoker", "goal").filter(t =>
      (t == "core" and o.core) or (t == "loc" and o.loc) or (t == "db:smoker" and o.db) or (t == "goal" and o.goal))
    val replaced = Set("core", "loc", "db:smoker", "goal").filter(t =>
      (t == "core" and o.core) or (t == "loc" and o.loc) or t == "db:smoker" or (t == "goal" and o.goal))
    old.filter(t => not(replaced.contains(t))).union(add)

  def adult(m: str): bool = AGE.get(m) >= 18 and not(love.minor.get(m))
  // spec/friendIntroAge.md pairAgeAllowed in the love Lovelane. Date is not a friendship lane (spec/matchLane.md
  // teenFriendLane), so for both values of teenStopped the rule is the adult rule. The teen branch (a friendship
  // lane) is not in this model: the candidate pool and engine rules models check it.
  def loveAgeOk(x: str, y: str): bool = adult(x) and adult(y)
  def inOpen(m: str): bool = PAIRS.exists(p => has(p, m) and isOpen(love.opp.get(p).stage))
  // world.ts recentProactive: recent proposals minus unsentProposalIds (config.dispatch.billOnlySent; SD-210, SD-262).
  def engineCount(m: str): int = PAIRS.filter(p => has(p, m)).fold(0, (s, p) => s + window(love.billed.get(p), now, BUDGET_DAYS))
  def sentCount(m: str): int = window(love.sentTimes.get(m), now, BUDGET_DAYS)
  // profile.ts silentAsks: a love_location ask at least 7 days old, none of them answered.
  def locSilent(m: str): bool =
    love.locAskAt.get(m) != NONE and not(love.locAnswered.get(m)) and now - love.locAskAt.get(m) >= SILENT_DAYS
  def loveDatePacing(m: str): bool = {
    val date = love.lastDate.get(m)
    date.liked and now - date.meetingAt < LIKED_DATE_DAYS
  }

  // Engine member view: network.ts packInput (adults only), then match/profile.ts buildProfiles and
  // packs/love/generators.ts loveVectors.memberships: a Date membership only when filters.ts memberReason
  // passes (core prefix: minors, holds; packs/love/rules.ts needs_answer: missingFields reads tags, and
  // since 60eecb2 (SD-209) also asks for a location unless the location ask went silent for a week;
  // your_turn: an open opportunity) and the capacity laneLimits(Date).weeklyCapacity - recentProactive is
  // positive. loveAssign hasRoom keeps each member within that capacity (assign.ts, SD-207).
  def engineMemberOk(m: str): bool = all {
    adult(m), not(love.held.get(m)), love.tags.get(m).contains("core"),
    love.tags.get(m).contains("loc") or locSilent(m),
    not(inOpen(m)), not(loveDatePacing(m)), engineCount(m) < BUDGET_N,
  }
  def locUnasked(m: str): bool = not(love.tags.get(m).contains("loc")) and not(locSilent(m))
  // The Network gate: network.ts eligible (minor, hold, busy, overBudget) and gateReason (pair_history 60 days).
  def netMemberOk(m: str): bool = adult(m) and not(love.held.get(m)) and not(inOpen(m)) and sentCount(m) < BUDGET_N
  def pairHistory(p: (str, str)): bool = now - love.netDeclAt.get(p) < GATE_DAYS
  // The one pair gate (match/pair.ts pairValueOf): packs/love/rules.ts already_introduced /
  // reprobe_cooldown (interactions only), dealbreaker on tags, the avoid edges packInput adds for pairs
  // the gate refuses (8e9120e, SD-223), and a Date pair value (DATE_UNVALUED).
  def enginePairOk(p: (str, str)): bool = all {
    not(DATE_UNVALUED.contains(p)),
    not(love.opp.get(p).everBooked),
    now - love.engDeclAt.get(p) >= REPROBE_DAYS,
    not(pairHistory(p)),
    not(love.tags.get(p._1).contains("db:smoker") and SMOKERS.contains(p._2)),
    not(love.tags.get(p._2).contains("db:smoker") and SMOKERS.contains(p._1)),
  }
  def enginePairs: Set[(str, str)] = PAIRS.filter(p => engineMemberOk(p._1) and engineMemberOk(p._2) and enginePairOk(p))

  // ------------------------------------------------------------------ career helpers
  // service.ts registers jobPostingRoutes behind staff auth (f581d75, SD-225): the staff API is served in prod.
  pure val STAFF_API_SERVED = true
  pure val noDraft: Draft = { kind: "none", id: "", openings: 0, seniority: false, areaOk: false, mustDup: false, said: "" }
  pure val noPosting: Posting = { status: "none", openings: 0, stated: 0, reason: "", createdAt: NONE, version: 0, seniority: false, areaOk: false }
  // jobs.ts postingFromFacts and network.ts storedPosting: a closed posting's openings facet is 0, read back as 1.
  pure def storedOpenings(p: Posting): int = if (p.status == "active") p.openings else 1
  def seatDeclined(id: str): bool = now - career.declAt.get(id) < GATE_DAYS
  // spec/careerCapacity.md and network.ts seatView: an unanswered booking projects as accepted.
  pure def bookedSeatOccupancy(seat: Seat): int =
    (if (seat.priorInterview == "accepted" or seat.priorInterview == "completed") 1 else 0)
    + (if (seat.stage == "booked") 1 else 0)
  // Feedback changes occupancy and records its own time. The original application answer still counts.
  def applicationAnswers(seat: Seat): int =
    (if (seat.priorAcceptedAt >= 0 and seat.priorAcceptedAt <= now) 1 else 0)
    + (if (seat.stage == "booked") 1 else 0)
  // career/profile.ts p.open, world.ts live intent, career/rules.ts (job_closed, employer_unverified,
  // locationOk), the Hire level fit (`seniority` abstracts the standing band, spec/matchLane.md), and
  // career_not_onboarded for the candidate. packInput holds the seat with its
  // manager (d2921d3, SD-296), and the (candidate, seat) avoid edge keeps a declined seat out (c05b9b2,
  // SD-439; network.ts markDeclined and gateReason).
  def engineSeatOk(id: str): bool = all {
    career.posting.get(id).status == "active",
    now < career.posting.get(id).createdAt + HORIZON,
    career.posting.get(id).openings > bookedSeatOccupancy(career.seat.get(id)),
    career.verified, career.candOn, not(career.mgrHeld), not(seatDeclined(id)),
    career.posting.get(id).seniority, career.posting.get(id).areaOk,
    not(career.introduced.contains(id)),
  }

  // ------------------------------------------------------------------ probe flow helpers (attention.ts)
  def toProbe(f: Flow): Set[str] =
    if (f.stage == "probing_first") (if (f.answers.get("x") == "pending") Set("x") else Set())
    else if (f.stage == "probing_partners") f.answers.keys().filter(m => f.answers.get(m) == "pending" and m != "x")
    else Set()

  // ------------------------------------------------------------------ plan seat rule (plans.ts, filters.ts memberReason)
  // Fixed (7ca8fa2, SD-206): planMemberReason passes the budgets as `forgive`; the later rules still run.
  pure def planReason(f: PlanFacts): str =
    if (f.minor) "underage" else if (f.reliabilityHold) "reliability_holdout" else ""

  // ------------------------------------------------------------------ init
  action initWith(env: str, judgeOn: bool, f: str): bool = all {
    now' = 0, focus' = f,
    love' = {
      minor: LOVE_MEMBERS.mapBy(m => AGE.get(m) < 18), held: LOVE_MEMBERS.mapBy(m => false),
      ob: LOVE_MEMBERS.mapBy(m => emptyOb), tags: LOVE_MEMBERS.mapBy(m => Set()),
      awaiting: LOVE_MEMBERS.mapBy(m => "none"), awaitingAt: LOVE_MEMBERS.mapBy(m => NONE),
      pendingAsk: LOVE_MEMBERS.mapBy(m => false), askedField: LOVE_MEMBERS.mapBy(m => "none"),
      locAskAt: LOVE_MEMBERS.mapBy(m => NONE), locAnswered: LOVE_MEMBERS.mapBy(m => false),
      lastBasicsAsk: LOVE_MEMBERS.mapBy(m => NONE), basicsAsks: LOVE_MEMBERS.mapBy(m => 0),
      opp: PAIRS.mapBy(p => { stage: "none", at: NONE, everBooked: false, meetingAt: NONE, feedbackFrom: Set(), likedBy: Set() }),
      lastDate: LOVE_MEMBERS.mapBy(_ => { meetingAt: NONE, opportunity: ("a", "b"), liked: false }),
      netDeclAt: PAIRS.mapBy(p => NONE), engDeclAt: PAIRS.mapBy(p => NONE),
      sentTimes: LOVE_MEMBERS.mapBy(m => []), billed: PAIRS.mapBy(p => []),
      judgeOn: judgeOn, judgeLast: PAIRS.mapBy(p => NONE), judgeCalls: 0,
    },
    sh' = {
      lostAnswer: false, matchedUnconfirmed: false, matchedUnlocated: false, matchedUnasked: false,
      matchedMinor: false, matchedHeld: false, matchedNoValue: false, gateDisagree: false, selectedOverBudget: false,
      hikeAtNight: false, bookedConfirmed: false, judgeRepeat: false, basicsAfterAnswer: false, lateRead: false,
    },
    // Career matching runs locally only. "prod" exercises serving ingress, while "harness" can seed candidate rows.
    career' = {
      env: env, posting: POSTINGS.mapBy(p => noPosting), draft: noDraft, verified: false, candDraft: false, candOn: false, mgrHeld: false,
      seat: POSTINGS.mapBy(p => { stage: "none", reviewedVersion: 0, yesVersion: 0, acceptedAt: NONE,
        priorInterview: "none", priorAcceptedAt: NONE, priorFeedbackAt: NONE }), declAt: POSTINGS.mapBy(p => NONE), introduced: Set(),
    },
    ph' = { reopened: false, openingsLost: false, mcpConfirmed: false, filledLost: false, saveFailed: false,
            crossJobBlock: false, engineSelectedHeld: false, seatFilled: false, candidateConfirmed: false },
    flow' = { n: 0, stage: "idle", answers: Set("x", "y").mapBy(m => "none") },
    plan' = { minor: false, budgetFull: false, reliabilityHold: false },
    lastAction' = "init",
    teenStopped' = false,
  }
  action init = {
    nondet env = Set("prod", "harness").oneOf()
    nondet judgeOn = Set(true, false).oneOf()
    nondet f = FOCI.oneOf()
    initWith(env, judgeOn, f)
  }

  action keepLove = all { love' = love, sh' = sh }
  action keepCareer = all { career' = career, ph' = ph }
  action keepOther = all { flow' = flow, plan' = plan, focus' = focus, teenStopped' = teenStopped }

  // ================================================================== love onboarding (love-onboarding)
  // The loop's next message (service/packs.ts next): the read-back while every hard field is set,
  // unconfirmed, asked fewer than MAX_ASKS times and not just answered (`skip`); else a question while a
  // field is missing; else nothing.
  pure def nextMsg(o: Ob, skipReadBack: bool): str =
    if (o.core and o.loc and not(o.confirmed) and o.readBacks < MAX_ASKS and not(skipReadBack)) "readback"
    else if (not(o.core) or not(o.loc) or not(o.goal) or not(o.db or o.noDb)) "question"
    else "none"
  // The answer to what was asked (the reader is an oracle; `answers` false picks any other kind).
  pure def askedKind(o: Ob, aw: str): str =
    if (aw == "readback") "yes" else if (not(o.core)) "core" else if (not(o.loc)) "loc" else if (not(o.goal)) "goal" else "dbNone"
  // The field a message asks about (nextQuestion order: hard fields, goal, dealbreakers).
  pure def fieldOf(o: Ob, msg: str): str =
    if (msg == "readback") "readback" else if (askedKind(o, "question") == "dbNone") "db" else askedKind(o, "question")
  // Send `msg` to m: a read-back counts on the cap (markAsked); either one is an open question
  // (network.ts deferred "ask" hook: an AskRecord with the reason, awaiting interview).
  def sendTo(s: Love, m: str, o: Ob, msg: str): Love =
    if (msg == "none") { ...s, ob: s.ob.set(m, o), awaiting: s.awaiting.set(m, "none"), pendingAsk: s.pendingAsk.set(m, false) }
    else {
      val f = fieldOf(o, msg)
      { ...s, ob: s.ob.set(m, if (msg == "readback") { ...o, readBacks: o.readBacks + 1 } else o),
        awaiting: s.awaiting.set(m, msg), awaitingAt: s.awaitingAt.set(m, now), pendingAsk: s.pendingAsk.set(m, true),
        askedField: s.askedField.set(m, f),
        locAskAt: if (f == "loc" and s.locAskAt.get(m) == NONE) s.locAskAt.set(m, now) else s.locAskAt }
    }

  // One inbound text of member m. With an open question (awaiting), the onboarding loop reads it
  // (network.ts onAskAnswer, service/packs.ts), the tags are persisted at once (learnAppTags), and
  // the same turn sends the loop's next message (onboardNext with skip = the answered question).
  // Fixed (461b02e, SD-427): with nothing awaited, network.ts lateAnswer (1168-1179) still reads the text as the
  // answer to the last unanswered ask when that reading changes the onboarding state.
  action memberSays(m: str, answers: bool, k0: str): bool = all {
    adult(m),
    val o = love.ob.get(m)
    val aw = love.awaiting.get(m)
    val effAw = if (aw != "none") aw else if (love.askedField.get(m) == "readback") "readback" else "question"
    val k = if (answers) askedKind(o, effAw) else k0
    val o2 = readAnswer(o, effAw, k)
    val late = aw == "none" and love.pendingAsk.get(m) and o2 != o
    val read = aw != "none" or late
    if (not(read)) all {
      love' = love,
      sh' = { ...sh, lostAnswer: sh.lostAnswer or (love.pendingAsk.get(m) and o2 != o) },
    } else {
      val msg = nextMsg(o2, effAw == "readback")
      val s1 = { ...love, tags: love.tags.set(m, tagsAfter(love.tags.get(m), o2)),
                 locAnswered: if (love.askedField.get(m) == "loc") love.locAnswered.set(m, true) else love.locAnswered }
      all { love' = sendTo(s1, m, o2, msg), sh' = { ...sh, lateRead: sh.lateRead or late } }
    },
    keepCareer, keepOther, now' = now, lastAction' = "memberSays",
  }

  // The first question after the age question, or an engine ask that the loop answers with its own
  // next message (network.ts onInterviewAnswer, sendAsks without skip).
  action agentNext(m: str): bool = all {
    adult(m), love.awaiting.get(m) == "none",
    val o = love.ob.get(m)
    val msg = nextMsg(o, false)
    all { msg != "none", love' = sendTo(love, m, o, msg) },
    sh' = sh, keepCareer, keepOther, now' = now, lastAction' = "agentNext",
  }

  // network.ts tick: each tick clears an interview or read-back wait older than 3 days (the ask stays unanswered).
  action sweep(m: str): bool = all {
    love.awaiting.get(m) != "none", now - love.awaitingAt.get(m) > SWEEP_DAYS,
    love' = { ...love, awaiting: love.awaiting.set(m, "none") },
    sh' = sh, keepCareer, keepOther, now' = now, lastAction' = "sweep",
  }

  // A member states an age under 18 later (the lowest age wins, AGENTS.md platform decision 1).
  action statesMinorAge(m: str): bool = all {
    not(love.minor.get(m)),
    love' = { ...love, minor: love.minor.set(m, true) },
    sh' = sh, keepCareer, keepOther, now' = now, lastAction' = "statesMinorAge",
  }
  // spec/teenIntroSwitch.md: one staff member stops teen introductions, and one admin turns them on again.
  action setTeenStop(v: bool): bool = all {
    teenStopped != v, teenStopped' = v,
    keepLove, keepCareer, flow' = flow, plan' = plan, focus' = focus, now' = now, lastAction' = "setTeenStop",
  }
  // Trust or report hold (network.ts packInput holds), placed or lifted by another actor.
  action setHold(m: str, h: bool): bool = all {
    love' = { ...love, held: love.held.set(m, h) },
    sh' = sh, keepCareer, keepOther, now' = now, lastAction' = "setHold",
  }

  // packs/love/index.ts extraAsks love_basics, sent by network.ts sendAsks when the loop has nothing
  // left to ask. needsBasics (rules.ts) reads tags only: a member who said "no dealbreakers" has no
  // dealbreaker tag and no politics value. Fixed (45c479e, SD-419): at most maxAsksPerField asks.
  def basicsAskDue(m: str): bool = all {
    adult(m), not(love.held.get(m)), love.tags.get(m).contains("core"), love.awaiting.get(m) == "none",
    not(love.tags.get(m).contains("goal")) or not(love.tags.get(m).contains("db:smoker")),
    nextMsg(love.ob.get(m), false) == "none",
    now - love.lastBasicsAsk.get(m) >= BASICS_EVERY,
    love.basicsAsks.get(m) < MAX_ASKS,
  }
  action engineBasicsAsk(m: str): bool = all {
    basicsAskDue(m),
    love' = { ...love, lastBasicsAsk: love.lastBasicsAsk.set(m, now), basicsAsks: love.basicsAsks.setBy(m, n => n + 1),
              awaiting: love.awaiting.set(m, "question"), awaitingAt: love.awaitingAt.set(m, now),
              pendingAsk: love.pendingAsk.set(m, true), askedField: love.askedField.set(m, "basics") },
    // The loop has nothing left, so the member answered goal and dealbreakers already.
    sh' = { ...sh, basicsAfterAnswer: true },
    keepCareer, keepOther, now' = now, lastAction' = "engineBasicsAsk",
  }

  // ================================================================== love daily run (engine-pipeline, global-selection, love-assignment)
  // network.ts runMatching: runEngine on packInput, then gateReason per proposal, then submit to review.
  // The engine's pick among the eligible pairs with a pair value is the score oracle (the Lovelane's
  // search edges, then loveAssign: the round-1 exposure floor, then the greedy walk in value order).
  action loveRunWithPrompt(p: (str, str), unchangedPrompt: Set[(str, str)]): bool = all {
    enginePairs.contains(p),
    val gateOk = netMemberOk(p._1) and netMemberOk(p._2) and not(pairHistory(p))
    // The shell compares the exact prepared request and reference bindings. The model gets that
    // comparison as an input. An eligible pair with different evidence can need a fresh judgment.
    val reusable = enginePairs.filter(q => unchangedPrompt.contains(q) and love.judgeLast.get(q) != NONE
      and now >= love.judgeLast.get(q) and now - love.judgeLast.get(q) < JUDGE_TTL)
    val judged = if (love.judgeOn) enginePairs.exclude(reusable) else Set()
    all {
      love' = { ...love,
        opp: if (gateOk) love.opp.set(p, { ...love.opp.get(p), stage: "review", at: now }) else love.opp,
        billed: if (gateOk) love.billed.setBy(p, l => l.append(now)) else love.billed,
        judgeLast: PAIRS.mapBy(q => if (judged.contains(q)) now else love.judgeLast.get(q)),
        judgeCalls: love.judgeCalls + judged.size(),
      },
      sh' = { ...sh,
        matchedUnconfirmed: sh.matchedUnconfirmed or (gateOk and not(love.ob.get(p._1).confirmed and love.ob.get(p._2).confirmed)),
        matchedUnlocated: sh.matchedUnlocated or (gateOk and not(love.tags.get(p._1).contains("loc") and love.tags.get(p._2).contains("loc"))),
        matchedUnasked: sh.matchedUnasked or (gateOk and (locUnasked(p._1) or locUnasked(p._2))),
        matchedMinor: sh.matchedMinor or (gateOk and not(loveAgeOk(p._1, p._2))),
        matchedHeld: sh.matchedHeld or (gateOk and (love.held.get(p._1) or love.held.get(p._2))),
        matchedNoValue: sh.matchedNoValue or (gateOk and DATE_UNVALUED.contains(p)),
        gateDisagree: sh.gateDisagree or pairHistory(p),
        selectedOverBudget: sh.selectedOverBudget or engineCount(p._1) >= BUDGET_N or engineCount(p._2) >= BUDGET_N,
        judgeRepeat: sh.judgeRepeat or judged.exists(q => reusable.contains(q)),
      },
    },
    keepCareer, keepOther, now' = now, lastAction' = "loveDailyRun",
  }
  action loveDailyRun(p: (str, str)): bool = loveRunWithPrompt(p, Set())

  // network.ts review (owner decision 2026-11-22, D15 to D17: recordJudgment by the review judge, or decide by
  // staff for an item the judge held): approve begins the probe (the first member's invite counts on the budget,
  // outreach.ts); reject, or SLA expiry of a held item, closes it unsent and marks the pair declined (an
  // avoid edge for 60 days). Abstraction: the judge here always answers before the deadline, so the model has no
  // expiry of an item that still waits for the judge (the code closes it without the decline mark). Fixed (3c059f6, SD-210 and SD-262): the item is in unsentProposalIds, so the engine
  // no longer counts it (the model drops the proposal's own billed entry).
  action loveReview(p: (str, str), approve: bool): bool = all {
    love.opp.get(p).stage == "review",
    if (approve) all {
      love' = { ...love, opp: love.opp.set(p, { ...love.opp.get(p), stage: "probing" }), sentTimes: love.sentTimes.setBy(p._1, l => l.append(now)) },
    } else all {
      love' = { ...love, opp: love.opp.set(p, { ...love.opp.get(p), stage: "rejected" }), netDeclAt: love.netDeclAt.set(p, now),
                billed: love.billed.setBy(p, l => l.select(x => x != love.opp.get(p).at)) },
    },
    sh' = sh, keepCareer, keepOther, now' = now, lastAction' = "loveReview",
  }

  // Probe outcome (probe first, then the partner). A no is an interaction the engine sees (7-day reprobe)
  // and a Network decline (60 days, an avoid edge). Both yes: the booked date. Fixed (8f3673a, SD-443):
  // plan.ts keeps only the day slots for a daytime activity (hike).
  action loveProbe(p: (str, str), outcome: str, activity: str, slot: str): bool = all {
    love.opp.get(p).stage == "probing",
    if (outcome == "yes") all {
      activity != "hike" or slot == "day",
      love' = { ...love, opp: love.opp.set(p, { ...love.opp.get(p), stage: "scheduled", everBooked: true }),
                sentTimes: love.sentTimes.setBy(p._2, l => l.append(now)) },
      sh' = { ...sh, hikeAtNight: sh.hikeAtNight or (activity == "hike" and slot == "eve"),
              bookedConfirmed: sh.bookedConfirmed or (love.ob.get(p._1).confirmed and love.ob.get(p._2).confirmed) },
    } else all {
      love' = { ...love, opp: love.opp.set(p, { ...love.opp.get(p), stage: "declined" }),
                netDeclAt: love.netDeclAt.set(p, now), engDeclAt: love.engDeclAt.set(p, now) },
      sh' = sh,
    },
    keepCareer, keepOther, now' = now, lastAction' = "loveProbe",
  }

  action loveMeet(p: (str, str)): bool = all {
    love.opp.get(p).stage == "scheduled",
    love' = { ...love, opp: love.opp.set(p, { ...love.opp.get(p), stage: "met", meetingAt: now }) },
    sh' = sh, keepCareer, keepOther, now' = now, lastAction' = "loveMeet",
  }

  // This transition receives each member's first accepted feedback and its exact booked opportunity.
  action loveFeedback(p: (str, str), from: str, liked: bool): bool = {
    val o = love.opp.get(p)
    all {
      o.stage == "met", has(p, from), not(o.feedbackFrom.contains(from)), now - o.meetingAt < 7,
      love' = { ...love,
        opp: love.opp.set(p, { ...o, feedbackFrom: o.feedbackFrom.union(Set(from)),
                              likedBy: if (liked) o.likedBy.union(Set(from)) else o.likedBy }),
        lastDate: LOVE_MEMBERS.mapBy(m => {
          val prior = love.lastDate.get(m)
          if (not(has(p, m)) or prior.meetingAt > o.meetingAt
              or (prior.meetingAt == o.meetingAt and (prior.opportunity != p or m != from))) prior
          else { meetingAt: o.meetingAt, opportunity: p, liked: m == from and liked }
        }) },
      sh' = sh, keepCareer, keepOther, now' = now, lastAction' = "loveFeedback",
    }
  }

  // ================================================================== career postings (job-posting)
  // network.ts postingTurn: a draft starts with a posting command in the manager's own text. `dup`: the
  // text repeats a must-have; parsePosting keeps the first of each (jobs.ts, 6e5a4c4, SD-227).
  action mgrDraftNew(id: str, openings: int, sen: bool, area: bool, dup: bool): bool = all {
    career.draft.kind == "none", career.posting.get(id).status == "none", not(career.mgrHeld),
    career' = { ...career, draft: { kind: "new", id: id, openings: openings, seniority: sen, areaOk: area, mustDup: dup, said: "" } },
    ph' = ph, keepLove, keepOther, now' = now, lastAction' = "mgrDraftNew",
  }
  action mgrDraftUpdate(id: str, openings: int): bool = all {
    career.draft.kind == "none", career.posting.get(id).status == "active", not(career.mgrHeld),
    career' = { ...career, draft: { ...noDraft, kind: "update", id: id, openings: openings, areaOk: career.posting.get(id).areaOk } },
    ph' = ph, keepLove, keepOther, now' = now, lastAction' = "mgrDraftUpdate",
  }
  action mgrAreaReply: bool = all {
    Set("new", "update").contains(career.draft.kind), not(career.draft.areaOk),
    career' = { ...career, draft: { ...career.draft, areaOk: true } },
    ph' = ph, keepLove, keepOther, now' = now, lastAction' = "mgrAreaReply",
  }
  // "Close my data analyst post" or "we filled it" (jobs.ts readPostingText; FILLED_COMMAND sets `filled`).
  action mgrDraftClose(id: str, said: str): bool = all {
    career.draft.kind == "none", career.posting.get(id).status == "active",
    career' = { ...career, draft: { ...noDraft, kind: "close", id: id, said: said } },
    ph' = ph, keepLove, keepOther, now' = now, lastAction' = "mgrDraftClose",
  }
  action mgrNo: bool = all {
    career.draft.kind != "none",
    career' = { ...career, draft: noDraft },
    ph' = ph, keepLove, keepOther, now' = now, lastAction' = "mgrNo",
  }

  // End a posting's seat items that are not booked (network.ts endSeat).
  pure def endSeat(s: Seat): Seat = if (s.stage == "review" or s.stage == "probing" or s.stage == "candYes") { ...s, stage: "closed" } else s

  // A "yes" to the read-back. `src` "sms" is the manager's own text; "mcp" is a profile from the member's
  // assistant. Fixed (7c08084, SD-042; again for PER31): the member turn in network.ts sends "mcp" text to
  // learnAssistantProfile before postingTurn (spec/postingPolicy.md "Only the member's own text in the
  // thread issues a command"), so an "mcp" yes leaves the draft and the postings as they are, and an
  // "mcp" text never starts or closes a draft (mgrDraftNew, mgrDraftUpdate and mgrDraftClose model only
  // the manager's own text).
  // The manager's yes: postingFromDraft (jobs.ts, transitions.ts postingAction) on the stored posting, then applyPosting, then
  // savePosting in the unit's transaction. Fixed (ce667b2, SD-114): a stored posting that is not active
  // is final (jobs.ts: no posting, the draft is dropped). Fixed (dc84661, SD-327): closedReason
  // "filled" for "we filled it" (jobs.ts).
  action mgrYes(src: str): bool = all {
    career.draft.kind != "none",
    val d = career.draft
    val prev = career.posting.get(d.id)
    val isClose = d.kind == "close"
    val isFinal = prev.status != "none" and prev.status != "active"
    val openings = if (d.openings > 0) d.openings else if (prev.status == "none") 1 else storedOpenings(prev)
    val stated = if (d.openings > 0) d.openings else if (prev.status == "none") 1 else prev.stated
    val saved: Posting =
      if (isClose) { ...prev, status: "closed", reason: if (d.said == "filled") "filled" else "closed", version: prev.version + 1 }
      else { status: "active", openings: openings, stated: stated, reason: "",
             createdAt: if (prev.status == "none") now else prev.createdAt, version: prev.version + 1,
             seniority: if (d.kind == "new") d.seniority else prev.seniority, areaOk: d.areaOk }
    val needsSite = not(isClose or d.areaOk)
    val refused = not(isClose) and (career.mgrHeld or needsSite)                        // managerProblem
    val saves = src == "sms" and not(isFinal) and not(refused)
    val postings = if (saves) career.posting.set(d.id, saved) else career.posting
    all {
      career' = if (src == "mcp" or needsSite) career else { ...career, draft: noDraft, posting: postings,
        seat: if (isClose and saves) career.seat.setBy(d.id, endSeat) else career.seat },
      ph' = { ...ph,
        mcpConfirmed: ph.mcpConfirmed or (src == "mcp" and postings != career.posting),
        filledLost: ph.filledLost or (saves and isClose and d.said == "filled" and saved.reason != "filled"),
        saveFailed: ph.saveFailed or (saves and postings.get(d.id).status == "none"),
        reopened: ph.reopened or (saves and not(isClose) and prev.status == "closed"),
        openingsLost: ph.openingsLost or (saves and not(isClose) and openings != stated),
      },
    },
    keepLove, keepOther, now' = now, lastAction' = "mgrYes",
  }

  // Staff postings API (postings.ts), served by the service since f581d75 (SD-225).
  action staffClose(id: str, reason: str): bool = all {
    STAFF_API_SERVED, career.posting.get(id).status != "none",
    val prev = career.posting.get(id)
    career' = { ...career, posting: career.posting.set(id, { ...prev, status: "closed", reason: reason, version: prev.version + 1 }),
              seat: career.seat.setBy(id, endSeat) },
    ph' = ph, keepLove, keepOther, now' = now, lastAction' = "staffClose",
  }
  // POST /postings with an existing id. Fixed (ce667b2, SD-114): a posting that is not active is refused
  // with 409 posting_closed (postings.ts).
  action staffSave(id: str, openings: int): bool = all {
    STAFF_API_SERVED, career.posting.get(id).status != "none", not(career.mgrHeld),
    val prev = career.posting.get(id)
    val ok = prev.status == "active"
    val o = if (openings > 0) openings else storedOpenings(prev)
    val st = if (openings > 0) openings else prev.stated
    all {
      career' = if (ok) { ...career, posting: career.posting.set(id, { ...prev, status: "active", openings: o, stated: st, reason: "", version: prev.version + 1 }) } else career,
      ph' = { ...ph, reopened: ph.reopened or (ok and prev.status == "closed"), openingsLost: ph.openingsLost or (ok and o != st) },
    },
    keepLove, keepOther, now' = now, lastAction' = "staffSave",
  }
  action staffVerify: bool = all {
    STAFF_API_SERVED, not(career.mgrHeld),
    career' = { ...career, verified: true },
    ph' = ph, keepLove, keepOther, now' = now, lastAction' = "staffVerify",
  }
  // Older harnesses still seed rows to cover multiple seats without the candidate conversation.
  action harnessCandidate: bool = all {
    career.env == "harness",
    career' = { ...career, candOn: true },
    ph' = ph, keepLove, keepOther, now' = now, lastAction' = "harnessCandidate",
  }
  // spec/careerCandidateSearch.md owns the exact 15-minute command and eligible owner check. These are oracles at this scale.
  action candidateDraft(owner: bool): bool = all {
    career.env == "prod", owner,
    career' = { ...career, candDraft: true },
    ph' = ph, keepLove, keepOther, now' = now, lastAction' = "candidateDraft",
  }
  action candidateConfirm(exactAndCurrent: bool): bool = all {
    career.env == "prod", career.candDraft,
    career' = if (exactAndCurrent) { ...career, candDraft: false, candOn: true } else career,
    ph' = { ...ph, candidateConfirmed: ph.candidateConfirmed or exactAndCurrent },
    keepLove, keepOther, now' = now, lastAction' = "candidateConfirm",
  }
  action setMgrHold(h: bool): bool = all {
    career' = { ...career, mgrHeld: h },
    ph' = ph, keepLove, keepOther, now' = now, lastAction' = "setMgrHold",
  }

  // ================================================================== career engine run and seat items (job-seat-item)
  // runMatching for career: the engine proposes (candidate, seat) from the Hire lane's edges; seatRoute swaps
  // in the manager; gateReason checks the manager (managerProblem) and pair_history on the seat.
  action careerEngineRun(id: str): bool = all {
    engineSeatOk(id),
    val gateOk = not(career.mgrHeld) and not(seatDeclined(id))
    all {
      career' = { ...career,
        seat: if (gateOk) career.seat.set(id, { ...career.seat.get(id), stage: "review", reviewedVersion: career.posting.get(id).version,
          yesVersion: 0, acceptedAt: NONE }) else career.seat,
        introduced: if (gateOk) career.introduced.union(Set(id)) else career.introduced },
      ph' = { ...ph,
        engineSelectedHeld: ph.engineSelectedHeld or career.mgrHeld,
        crossJobBlock: ph.crossJobBlock or (not(gateOk) and not(seatDeclined(id)) and POSTINGS.exists(o => o != id and seatDeclined(o))) },
    },
    keepLove, keepOther, now' = now, lastAction' = "careerEngineRun",
  }
  // careerHireDispatch.md also binds the exact search and current company exclusion. candOn abstracts search authority here.
  val reviewedHireCurrent = POSTINGS.filter(id => career.candOn and career.verified and not(career.mgrHeld)
    and career.posting.get(id).status == "active" and career.posting.get(id).version == career.seat.get(id).reviewedVersion)
  // A no (review reject, candidate no, manager no) marks (candidate, seat) declined (network.ts markDeclined with seatSide).
  action seatReview(id: str, approve: bool): bool = all {
    career.seat.get(id).stage == "review",
    career' = { ...career, seat: career.seat.set(id, { ...career.seat.get(id), stage: if (approve and reviewedHireCurrent.contains(id)) "probing" else "closed" }),
              declAt: if (approve) career.declAt else career.declAt.set(id, now) },
    ph' = ph, keepLove, keepOther, now' = now, lastAction' = "seatReview",
  }
  action candAnswer(id: str, yes: bool): bool = all {
    career.seat.get(id).stage == "probing",
    val seat = career.seat.get(id)
    val accepted = yes and reviewedHireCurrent.contains(id)
    all {
    career' = { ...career,
      seat: career.seat.set(id, if (accepted) { ...seat, stage: "candYes", yesVersion: career.posting.get(id).version } else { ...seat, stage: "closed" }),
      declAt: if (yes) career.declAt else career.declAt.set(id, now) },
    ph' = ph, keepLove, keepOther, now' = now, lastAction' = "candAnswer",
    },
  }
  action mgrAnswer(id: str, yes: bool): bool = all {
    career.seat.get(id).stage == "candYes",
    val seat = career.seat.get(id)
    val accepted = yes and reviewedHireCurrent.contains(id) and seat.yesVersion == seat.reviewedVersion
    all {
    career' = { ...career, seat: career.seat.set(id, { ...seat, stage: if (accepted) "booked" else "closed",
              acceptedAt: if (accepted) now else NONE }),
              declAt: if (yes) career.declAt else career.declAt.set(id, now) },
    ph' = { ...ph, seatFilled: ph.seatFilled or accepted },
    keepLove, keepOther, now' = now, lastAction' = "mgrAnswer",
    },
  }

  // The qualifying Career feedback prompt binds the report to this booked interview. Silence
  // keeps the synthetic acceptance.
  action retainInterviewDisposition(id: str, disposition: str): bool = {
    val seat = career.seat.get(id)
    all {
      seat.stage == "booked",
      seat.priorInterview == "none",
      Set("no_show", "completed", "accepted").contains(disposition),
      disposition == "accepted" or now > seat.acceptedAt,
      career' = { ...career, seat: career.seat.set(id, { ...seat, stage: "none", acceptedAt: NONE, priorInterview: disposition,
        priorAcceptedAt: seat.acceptedAt, priorFeedbackAt: if (disposition == "accepted") NONE else now }),
        introduced: career.introduced.exclude(Set(id)) },
      ph' = ph, keepLove, keepOther, now' = now, lastAction' = "retainInterviewDisposition",
    }
  }

  // ================================================================== probe flow library (probe-flow)
  // startProbeFlow with a pair or a one-participant kind (attention.ts; network_growth size [1,1]).
  action flowStart(n: int): bool = all {
    flow.stage == "idle" or flow.stage == "closed" or flow.stage == "revealed",
    flow' = { n: n, stage: "probing_first", answers: Set("x", "y").mapBy(m => if (m == "x" or n == 2) "pending" else "none") },
    keepLove, keepCareer, plan' = plan, focus' = focus, teenStopped' = teenStopped, now' = now, lastAction' = "flowStart",
  }
  // Fixed (dcf24da, SD-063): attention.ts, the first member's yes reveals a flow with no partners.
  action flowAnswer(m: str, yes: bool): bool = all {
    toProbe(flow).contains(m),
    val answers = flow.answers.set(m, if (yes) "yes" else "no")
    val stage = if (m == "x") (if (not(yes)) "closed" else if (flow.n == 2) "probing_partners" else "revealed")
                else (if (yes and answers.get("x") == "yes") "revealed" else "closed")
    flow' = { ...flow, answers: answers, stage: stage },
    keepLove, keepCareer, plan' = plan, focus' = focus, teenStopped' = teenStopped, now' = now, lastAction' = "flowAnswer",
  }

  // ================================================================== plan seat facts (hard-filter-chain)
  action setPlanFacts(mi: bool, b: bool, r: bool): bool = all {
    plan' = { minor: mi, budgetFull: b, reliabilityHold: r },
    keepLove, keepCareer, flow' = flow, focus' = focus, teenStopped' = teenStopped, now' = now, lastAction' = "setPlanFacts",
  }

  // ================================================================== time
  action tick(d: int): bool = all {
    now + d <= MAX_NOW,
    now' = now + d,
    // network.ts checkSeats closes unbooked items if the posting ends or the booked count fills it.
    career' = { ...career, seat: POSTINGS.mapBy(id => {
      val posting = career.posting.get(id)
      val seat = career.seat.get(id)
      if (posting.status != "active" or bookedSeatOccupancy(seat) >= posting.openings) endSeat(seat) else seat
    }) },
    ph' = ph, keepLove, keepOther, lastAction' = "tick",
  }

  // ================================================================== step
  action loveStep(safetyEvents: bool): bool = any {
    nondet m = LOVE_ADULTS.oneOf()
    nondet ans = Set(true, false).oneOf()
    nondet k = MESSAGE_KINDS.oneOf()
    any { memberSays(m, ans, k), agentNext(m), sweep(m), engineBasicsAsk(m) },
    nondet m = LOVE_MEMBERS.oneOf()
    nondet h = Set(true, false).oneOf()
    all { safetyEvents, any { statesMinorAge(m), setHold(m, h), setTeenStop(h) } },
    nondet p = PAIRS.oneOf()
    nondet ok = Set(true, false).oneOf()
    nondet out = Set("yes", "no").oneOf()
    nondet act = Set("hike", "drinks").oneOf()
    nondet slot = Set("day", "eve").oneOf()
    nondet respondent = Set(p._1, p._2).oneOf()
    any { loveDailyRun(p), loveReview(p, ok), loveProbe(p, out, act, slot), loveMeet(p), loveFeedback(p, respondent, ok) },
    nondet d = Set(1, 3, 7, 30).oneOf()
    tick(d),
  }
  action careerReplyStep(id: str, agree: bool): bool =
    any { careerEngineRun(id), seatReview(id, agree), candAnswer(id, agree), mgrAnswer(id, agree) }

  action careerStep(safetyEvents: bool): bool = {
    nondet id = POSTINGS.oneOf()
    nondet n = Set(0, 1, 2, 3).oneOf()
    nondet b1 = Set(true, false).oneOf()
    nondet b2 = Set(true, false).oneOf()
    nondet b3 = Set(true, false).oneOf()
    nondet src = Set("sms", "mcp").oneOf()
    nondet said = Set("filled", "closed").oneOf()
    any {
      any { all { n > 0, mgrDraftNew(id, n, b1, b2, b3) }, mgrDraftUpdate(id, n), mgrDraftClose(id, said), mgrAreaReply, mgrNo, mgrYes(src) },
      any { staffClose(id, said), staffSave(id, n), staffVerify, harnessCandidate, all { safetyEvents, setMgrHold(b1) } },
      any { candidateDraft(b1), candidateConfirm(b2) },
      if (ph.seatFilled) {
        val disposition = if (b2) "no_show" else if (b3) "completed" else "accepted"
        any { careerReplyStep(id, b1), retainInterviewDisposition(id, disposition) }
      } else careerReplyStep(id, b1),
      nondet d = Set(1, 3, 7, 30).oneOf()
      tick(d),
    }
  }
  action flowStep = {
    nondet fm = Set("x", "y").oneOf()
    nondet fn = Set(1, 2).oneOf()
    nondet fy = Set(true, false).oneOf()
    nondet d = Set(1, 3, 7, 30).oneOf()
    any { flowStart(fn), flowAnswer(fm, fy), tick(d) }
  }
  action planStep = {
    nondet b1 = Set(true, false).oneOf()
    nondet b2 = Set(true, false).oneOf()
    nondet b3 = Set(true, false).oneOf()
    nondet d = Set(1, 3, 7, 30).oneOf()
    any { setPlanFacts(b1, b2, b3), tick(d) }
  }
  action step = any {
    all { focus == "love", loveStep(false) },
    all { focus == "loveSafety", loveStep(true) },
    all { focus == "career", careerStep(false) },
    all { focus == "careerSafety", careerStep(true) },
    all { focus == "flow", flowStep },
    all { focus == "plan", planStep },
  }

  // ================================================================== invariants
  // Each holds by a rule, not by the code. The register id is the defect a violation reproduced before its fix.

  // Owner decision 2026-11-22 (spec/friendIntroAge.md): a pair with a minor needs a friendship lane, so a
  // minor is never matched in the love Lovelane, whether or not teen introductions are stopped; filters.ts isMinorAge (no
  // profile, the pairReason prefix).
  val teenFriendAgeRule = not(sh.matchedMinor)
  // AGENTS.md "Keep every safety guard": a held member is never put in a new opportunity (filters.ts
  // memberReason safety_hold, profile.ts sendTimeReason, network.ts packInput holds).
  val heldNeverCandidate = not(sh.matchedHeld)
  // spec/pairValue.md lawNoOneSidedPair and lawParityHolds: a proposed pair has a pair value (match/pair.ts
  // pairValueOf, filters.ts laneReason no_pair_value).
  val proposedPairValued = not(sh.matchedNoValue)
  // extract.ts HARD_FIELDS includes location; rules.ts hard filters run before scoring: the engine asks
  // for a location before it proposes the member. SD-209.
  val locatedBeforeMatch = not(sh.matchedUnasked)
  // apphooks.ts and network.ts learnAppTags: the tags are what the member said; newer replace older. SD-061.
  val deletedFieldClearsTag = LOVE_MEMBERS.forall(m => love.tags.get(m).contains("db:smoker") == love.ob.get(m).db)
  // service/packs.ts: every answer goes to the onboarding loop. SD-427.
  val answersReachLoop = not(sh.lostAnswer)
  // onboard.ts ("undefined when there is nothing left to ask"), index.ts one compatibility
  // message: the basics ask terminates (at most the per-question cap). SD-419.
  val askTerminates = LOVE_MEMBERS.forall(m => love.basicsAsks.get(m) <= MAX_ASKS)
  // network.ts "a no is remembered for the pair: never probed again for a while, from any path";
  // the engine's view of a pair must agree with the gate, or the gate drops its pick every day. SD-223.
  val engineAgreesWithGate = not(sh.gateDisagree)
  // world.ts "proposals the Network never sent neither count against budgets nor block the pair";
  // LOVE_ENGINE_CONFIG dispatch.billOnlySent. SD-262, SD-210.
  val unsentNotBilled = PAIRS.forall(p => love.opp.get(p).stage == "rejected" implies not(listHas(love.billed.get(p), love.opp.get(p).at)))
  // PRD 40.3 caps; the Lovelane's weekly capacity (2) per member, minus recent proactive sends
  // (loveVectors.memberships capacity, loveAssign hasRoom). SD-207.
  val budgetAcrossAssign = not(sh.selectedOverBudget)
  // service/packs.ts "a daytime hike"; packs/love/plan.ts PUBLIC_VENUE trailhead daytime. SD-443.
  val activityFitsSlot = not(sh.hikeAtNight)
  val lawKnownDatePacingUsesBooking = LOVE_MEMBERS.forall(m => {
    val latest = love.lastDate.get(m)
    latest.liked implies love.opp.get(latest.opportunity).meetingAt == latest.meetingAt
      and (now - latest.meetingAt < LIKED_DATE_DAYS implies not(engineMemberOk(m)))
  })
  val lawFeedbackForAnotherDateCannotPace = LOVE_MEMBERS.forall(m => {
    val latest = love.lastDate.get(m)
    latest.liked implies love.opp.get(latest.opportunity).likedBy.contains(m)
  })

  // jobs.ts closedReason; jobs.ts "no new candidates are sent": a closed post stays closed. SD-114.
  val closedTerminal = not(ph.reopened)
  // jobs.ts "an update keeps what the draft does not change". SD-114.
  val openingsPreserved = not(ph.openingsLost)
  // jobs.ts "rules only, never an LLM's open-turn output ... saved only after the manager's yes";
  // only the member's own text answers. SD-042.
  val confirmedInOwnThread = not(ph.mcpConfirmed)
  // jobs.ts: "we filled it" closes as filled. SD-327.
  val filledRecorded = not(ph.filledLost)
  // postingProblem accepts it and the member hears "Posted": the rows must commit. SD-227.
  val acceptedPostingPersists = not(ph.saveFailed)
  val candidateProfileRequiresConfirmation = (career.env == "prod" and career.candOn) implies ph.candidateConfirmed
  val hireBookingMatchesApprovedPosting = POSTINGS.forall(id =>
    career.seat.get(id).stage == "booked" implies career.seat.get(id).yesVersion == career.seat.get(id).reviewedVersion)
  // A no is about one job (seat copy jobs.ts); the engine keys it by seat. SD-439.
  val declineScopedToJob = not(ph.crossJobBlock)
  // A held manager's seat is never selected (filters.ts memberReason safety_hold; managerProblem). SD-296.
  val engineNeverSelectsHeld = not(ph.engineSelectedHeld)
  // network.ts checkSeats: a seat is never booked past its openings.
  val seatCapacity = POSTINGS.forall(id => career.seat.get(id).stage == "booked" implies career.posting.get(id).openings >= 1)
  val lawMissedInterviewDoesNotFillOpening = POSTINGS.forall(id => {
    val seat = career.seat.get(id)
    seat.priorInterview == "no_show" implies bookedSeatOccupancy(seat) == (if (seat.stage == "booked") 1 else 0)
  })
  val lawPendingReviewDoesNotFillOpening = POSTINGS.forall(id => {
    val seat = career.seat.get(id)
    seat.stage == "review" and seat.priorInterview == "none" implies bookedSeatOccupancy(seat) == 0
  })
  val lawCareerAcceptanceIsVisibleAtItsRecordedTime = POSTINGS.forall(id => {
    val seat = career.seat.get(id)
    seat.priorFeedbackAt >= 0 implies seat.priorAcceptedAt >= 0 and seat.priorAcceptedAt < seat.priorFeedbackAt
      and applicationAnswers(seat) == 1 + (if (seat.stage == "booked") 1 else 0)
  })

  // attention.ts "nobody is named before everyone needed said yes": a flow still probing has someone to ask. SD-063.
  val probeFlowProgresses = (flow.stage == "probing_first" or flow.stage == "probing_partners") implies toProbe(flow).size() > 0
  // plans.ts "minors, paused, safety holds, ... and the reliability hold-out all exclude". SD-206.
  val planSeatHonorsHoldout = (plan.minor implies planReason(plan) == "underage") and (plan.reliabilityHold implies planReason(plan) != "")
  val judgeCacheReused = not(sh.judgeRepeat)

  val safety = all {
    teenFriendAgeRule, heldNeverCandidate, proposedPairValued, locatedBeforeMatch, deletedFieldClearsTag,
    answersReachLoop, askTerminates, engineAgreesWithGate, unsentNotBilled, budgetAcrossAssign,
    activityFitsSlot, lawKnownDatePacingUsesBooking, lawFeedbackForAnotherDateCannotPace,
    closedTerminal, openingsPreserved, confirmedInOwnThread, filledRecorded, acceptedPostingPersists,
    declineScopedToJob, engineNeverSelectsHeld, seatCapacity, candidateProfileRequiresConfirmation, hireBookingMatchesApprovedPosting,
    lawMissedInterviewDoesNotFillOpening, lawPendingReviewDoesNotFillOpening, lawCareerAcceptanceIsVisibleAtItsRecordedTime,
    probeFlowProgresses, planSeatHonorsHoldout, judgeCacheReused,
  }

  // ================================================================== known open defects (not in `safety`)
  // Each value is violated on the current code. Each one is kept out of `safety` for the reason given.

  // SD-060 (skipped: founder decision). onboard.ts and extract.ts: matchable needs the read-back.
  // Nothing on the match path reads LoveOnboarding.confirmed. Gating on it would lock out members who
  // onboard only through their AI assistant (no thread read-back; AGENTS.md platform decision 10).
  val readBackBeforeMatch = not(sh.matchedUnconfirmed)
  // SD-418 (not reproduced as a harm). onboard.ts says "the service reads back again" after a
  // correction; the MAX_ASKS_PER_QUESTION cap stops at two read-backs by design, and no production code
  // reads `confirmed` (see SD-060).
  val readBackHasPath = LOVE_MEMBERS.forall(m =>
    val o = love.ob.get(m)
    (adult(m) and o.core and o.loc and not(o.confirmed) and love.awaiting.get(m) != "readback") implies o.readBacks < MAX_ASKS)
  // The SD-209 fix keeps the 7-day silent fallback (rules.ts, the same as for an unknown zip: "never a
  // lockout"): a member who leaves the location question unanswered for a week is matched at the market
  // anchor cell. By design in the fix; a change needs a founder decision.
  val locatedBeforeMatchStrict = not(sh.matchedUnlocated)
  // The SD-419 fix bounds the basics ask with the per-question cap (two asks). needsBasics still reads
  // tags only, so a member who said "no dealbreakers" gets up to two basics asks. Changing needsBasics
  // changes who is asked, which the fix did not do.
  val noBasicsAfterAnswer = not(sh.basicsAfterAnswer)
  // SD-121 (skipped: founder decision on posting expiry). jobs.ts: an active posting is a job seat
  // the engine can match; after 90 days the intent is dropped and nobody is told.
  val activeIsLive = POSTINGS.forall(id => career.posting.get(id).status == "active" implies now < career.posting.get(id).createdAt + HORIZON)
  // SD-226 (skipped: founder decision, intake questions or matching rules). jobs.ts copy "Posted": a job
  // saved must be able to pass the pack's own filters (the Hire band, locationOk).
  val postedCanMatch = POSTINGS.forall(id => career.posting.get(id).status == "active" implies (career.posting.get(id).seniority and career.posting.get(id).areaOk))

  // ================================================================== witnesses (must be reachable)
  val witness_readBackConfirmed = not(LOVE_MEMBERS.exists(m => love.ob.get(m).confirmed))
  val witness_matchedAfterConfirm = not(sh.bookedConfirmed)
  val witness_postingActive = not(POSTINGS.exists(id => career.posting.get(id).status == "active"))
  val witness_postingFilled = not(ph.seatFilled)
  val witness_flowRevealed = flow.stage != "revealed"
  val witness_probeDeclined = not(PAIRS.exists(p => love.opp.get(p).stage == "declined"))
  // SD-225: in prod, staff can verify an employer (the staff API is served).
  val witness_prodEmployerVerified = not(career.env == "prod" and career.verified)
  // SD-114 and SD-327: a posting closed as filled by the manager's text.
  val witness_postingClosedFilled = not(POSTINGS.exists(id => career.posting.get(id).status == "closed" and career.posting.get(id).reason == "filled"))
  // SD-427: a late answer (after the sweep) is read by the loop.
  val witness_lateAnswerRead = not(sh.lateRead)

  // ================================================================== runs (traces from the code and the tests)
  action say(m: str, k: str): bool = memberSays(m, false, k)
  action hardFields(m: str): bool = agentNext(m).then(say(m, "core")).then(say(m, "loc"))

  // Onboarding to a confirmed read-back (docs/results/2026-10-09-love-onboarding.md).
  pure def profileSkillsAfter(learned: Set[str], skill: str, quoted: bool, anotherPerson: bool, sought: bool, ownClaim: bool): Set[str] =
    if (not(quoted or anotherPerson) and (not(sought) or ownClaim)) learned.union(Set(skill)) else learned

  run offlineProfileSkillOwnershipTest =
    initWith("prod", false, "flow").expect(and {
      profileSkillsAfter(Set("climbing"), "design", false, false, true, false) == Set("climbing"),
      profileSkillsAfter(Set("climbing"), "design", true, false, false, true) == Set("climbing"),
      profileSkillsAfter(Set("climbing"), "design", false, true, false, false) == Set("climbing"),
      profileSkillsAfter(Set("climbing"), "design", false, false, true, true) == Set("climbing", "design"),
      profileSkillsAfter(Set("climbing"), "design", false, false, false, false) == Set("climbing", "design"),
    })

  run datePlanUsesCanonicalMemberTest =
    initWith("prod", false, "love")
      .expect({
        val known = Set("a", "b")
        val aliases = Map("legacy" -> "previous", "previous" -> "a", "a" -> "b", "cycleA" -> "cycleB", "cycleB" -> "cycleA")
        canonicalMember(known, aliases, "legacy") == "a" and canonicalMember(known, aliases, "a") == "a"
          and canonicalMember(known, aliases, "cycleA") == "cycleA"
          and canonicalMember(known, aliases, "unknown") == "unknown"
      })

  run readBackTest = initWith("prod", false, "love")
    .then(agentNext("a")).then(say("a", "core")).then(say("a", "loc"))
    .expect(love.awaiting.get("a") == "readback" and love.ob.get("a").readBacks == 1)
    .then(say("a", "yes")).expect(love.ob.get("a").confirmed and love.awaiting.get("a") == "question")

  // SD-060 (skipped): both members state every hard field and never answer the read-back; the next run proposes them.
  run unconfirmedMatchTest = initWith("prod", false, "love")
    .then(hardFields("a")).then(hardFields("b"))
    .then(loveDailyRun(("a", "b"))).expect(not(readBackBeforeMatch) and love.opp.get(("a", "b")).stage == "review" and safety)

  // SD-209 fixed (love-location.integration.test.ts): without a location the pair is not proposed; once
  // each member gives one, it is.
  run locationAskedTest = initWith("prod", false, "love")
    .then(agentNext("a")).then(say("a", "core")).then(agentNext("b")).then(say("b", "core"))
    .expect(love.askedField.get("a") == "loc" and not(enginePairs.contains(("a", "b"))))
    .then(say("a", "loc")).then(say("b", "loc"))
    .expect(enginePairs.contains(("a", "b")))
    .then(loveDailyRun(("a", "b"))).expect(locatedBeforeMatch and locatedBeforeMatchStrict)

  // The SD-209 fix's silent fallback: the location question unanswered for 7 days, then the pair is proposed.
  run locationSilentTest = initWith("prod", false, "love")
    .then(agentNext("a")).then(say("a", "core")).then(agentNext("b")).then(say("b", "core"))
    .then(tick(3)).expect(not(enginePairs.contains(("a", "b"))))
    .then(tick(7)).then(loveDailyRun(("a", "b")))
    .expect(locatedBeforeMatch and not(locatedBeforeMatchStrict))

  // SD-061 fixed (love-onboard-tags.integration.test.ts): "no smokers", then "smoking is fine": no tag.
  run deletedDealbreakerTest = initWith("prod", false, "love")
    .then(agentNext("a")).then(say("a", "dbAdd")).expect(love.tags.get("a").contains("db:smoker"))
    .then(say("a", "dbRemove"))
    .expect(not(love.ob.get("a").db) and not(love.tags.get("a").contains("db:smoker")) and deletedFieldClearsTag)

  // The dealbreaker taken back no longer filters: a and b (a smoker) can be proposed.
  run takenBackDealbreakerTest = initWith("prod", false, "love")
    .then(agentNext("a")).then(say("a", "dbAdd")).then(say("a", "dbRemove")).then(say("a", "core")).then(say("a", "loc"))
    .then(hardFields("b"))
    .expect(enginePairs.contains(("a", "b")))

  // SD-418 (not reproduced as a harm): two read-backs answered with corrections; no third read-back.
  run readBackCapTest = initWith("prod", false, "love")
    .then(agentNext("a")).then(say("a", "core")).then(say("a", "loc"))
    .then(say("a", "coreChange")).then(say("a", "goal")).then(say("a", "coreChange"))
    .expect(not(readBackHasPath) and love.ob.get("a").readBacks == 2 and love.awaiting.get("a") == "question")

  // SD-427 fixed (love-late-answer.integration.test.ts): a question sent, four days of silence, the
  // sweep, then the answer: it is still read, and the loop sends its next question.
  run sweptAnswerTest = initWith("prod", false, "love")
    .then(agentNext("a")).then(tick(3)).then(tick(1)).then(sweep("a"))
    .expect(love.awaiting.get("a") == "none" and love.pendingAsk.get("a"))
    .then(say("a", "core"))
    .expect(answersReachLoop and love.ob.get("a").core and love.tags.get("a").contains("core") and love.awaiting.get("a") == "question")

  // A late text that changes nothing is not read as the answer (lateAnswer returns undefined).
  run lateNothingTest = initWith("prod", false, "love")
    .then(agentNext("a")).then(tick(3)).then(tick(1)).then(sweep("a")).then(say("a", "nothing"))
    .expect(love.awaiting.get("a") == "none" and love.pendingAsk.get("a") and answersReachLoop)

  // SD-223 fixed (love-declined-pair.integration.test.ts): a probe no at day 0; on day 7 the engine no
  // longer picks the pair (avoid edge for 60 days); on day 60 it may again.
  run reprobeGateTest = initWith("prod", false, "love")
    .then(hardFields("a")).then(hardFields("b"))
    .then(loveDailyRun(("a", "b"))).then(loveReview(("a", "b"), true)).then(loveProbe(("a", "b"), "no", "drinks", "eve"))
    .then(tick(7)).expect(not(enginePairs.contains(("a", "b"))))
    .then(tick(30)).then(tick(30)).expect(enginePairs.contains(("a", "b")))
    .then(loveDailyRun(("a", "b"))).expect(engineAgreesWithGate and love.opp.get(("a", "b")).stage == "review")

  // SD-223 through a review reject: the engine does not pick the pair the next day.
  run rejectAvoidTest = initWith("prod", false, "love")
    .then(hardFields("a")).then(hardFields("b"))
    .then(loveDailyRun(("a", "b"))).then(loveReview(("a", "b"), false)).then(tick(1))
    .expect(not(enginePairs.contains(("a", "b"))) and engineAgreesWithGate)

  // SD-262 and SD-210 fixed (engine-unsent.integration.test.ts): a proposal rejected in review is not billed.
  run rejectedBilledTest = initWith("prod", false, "love")
    .then(hardFields("a")).then(hardFields("b"))
    .then(loveDailyRun(("a", "b"))).expect(engineCount("a") == 1)
    .then(loveReview(("a", "b"), false))
    .expect(unsentNotBilled and engineCount("a") == 0 and sentCount("a") == 0)

  // Matched after both read-backs were confirmed; booked.
  run confirmedMatchTest = initWith("prod", false, "love")
    .then(hardFields("a")).then(say("a", "yes")).then(hardFields("b")).then(say("b", "yes"))
    .then(loveDailyRun(("a", "b"))).then(loveReview(("a", "b"), true)).then(loveProbe(("a", "b"), "yes", "drinks", "eve"))
    .expect(not(witness_matchedAfterConfirm) and safety)

  run lovePacingUsesBookedStartTest = initWith("prod", false, "love")
    .then(hardFields("a")).then(hardFields("b")).then(hardFields("c"))
    .then(loveDailyRun(("a", "b"))).then(loveReview(("a", "b"), true)).then(loveProbe(("a", "b"), "yes", "drinks", "eve"))
    .then(tick(1)).then(loveMeet(("a", "b")))
    .then(tick(1)).then(loveFeedback(("a", "b"), "a", true))
    .then(tick(1)).then(loveFeedback(("a", "b"), "b", false))
    .then(tick(7)).expect(loveDatePacing("a") and not(loveDatePacing("b")) and lawKnownDatePacingUsesBooking)
    .then(tick(1)).expect(not(loveDatePacing("a")) and enginePairs.contains(("a", "c")))

  run loveLateFeedbackKeepsSourceMeetingTest = initWith("prod", false, "love")
    .then(hardFields("a")).then(hardFields("b")).then(hardFields("c"))
    .then(loveDailyRun(("a", "b"))).then(loveReview(("a", "b"), true)).then(loveProbe(("a", "b"), "yes", "drinks", "eve"))
    .then(tick(1)).then(loveMeet(("a", "b"))).then(loveFeedback(("a", "b"), "b", false))
    .then(loveDailyRun(("a", "c"))).then(loveReview(("a", "c"), true)).then(loveProbe(("a", "c"), "yes", "drinks", "eve"))
    .then(tick(3)).then(loveMeet(("a", "c")))
    .then(loveFeedback(("a", "b"), "a", true)).then(tick(1)).then(loveFeedback(("a", "c"), "c", false))
    .expect(love.lastDate.get("a").opportunity == ("a", "c") and not(loveDatePacing("a")) and lawFeedbackForAnotherDateCannotPace)
    .then(loveFeedback(("a", "c"), "a", true)).expect(loveDatePacing("a") and lawFeedbackForAnotherDateCannotPace)

  // SD-207 fixed (packages/sim/blocks/love.ts gate): two proposals for a in one week (both sent); a is not
  // usable in selection until the budget period ends.
  run overBudgetTest = initWith("prod", false, "love")
    .then(hardFields("a")).then(hardFields("b")).then(hardFields("c"))
    .then(loveDailyRun(("a", "b"))).then(loveReview(("a", "b"), true)).then(loveProbe(("a", "b"), "no", "drinks", "eve"))
    .then(loveDailyRun(("a", "c"))).then(loveReview(("a", "c"), true)).then(loveProbe(("a", "c"), "no", "drinks", "eve"))
    .expect(engineCount("a") == 2 and not(inOpen("a")) and not(engineMemberOk("a")) and budgetAcrossAssign)
    .then(tick(7)).expect(engineCount("a") == 0 and engineMemberOk("a"))

  // An equivalent request reuses a verdict. With no Date pair value, (b,c) never reaches judgment.
  run judgeCacheReuseTest = initWith("prod", true, "love")
    .then(hardFields("a")).then(hardFields("b")).then(hardFields("c"))
    .then(loveDailyRun(("a", "b"))).then(loveReview(("a", "b"), false))
    .expect(love.judgeLast.get(("a", "c")) == 0 and love.judgeLast.get(("b", "c")) == NONE and love.judgeCalls == 2)
    .then(loveRunWithPrompt(("a", "c"), PAIRS))
    .expect(love.judgeLast.get(("a", "c")) == 0 and love.judgeCalls == 2 and safety)

  // Changed evidence requires a fresh judgment even when the previous verdict is still within its TTL.
  run judgeCacheChangedPromptTest = initWith("prod", true, "love")
    .then(hardFields("a")).then(hardFields("b")).then(hardFields("c"))
    .then(loveDailyRun(("a", "b"))).then(loveReview(("a", "b"), false))
    .expect(love.judgeLast.get(("a", "c")) == 0 and love.judgeCalls == 2)
    .then(tick(1)).then(loveDailyRun(("a", "c")))
    .expect(love.judgeLast.get(("a", "c")) == 1 and love.judgeCalls > 2 and safety)

  // The one pair gate: b and c both onboarded, but their pair has no Date pair value, so it is never proposed.
  run noPairValueTest = initWith("prod", false, "love")
    .then(hardFields("b")).then(hardFields("c"))
    .expect(engineMemberOk("b") and engineMemberOk("c") and not(enginePairs.contains(("b", "c"))))
    .then(loveDailyRun(("b", "c"))).fail()
  // SD-443 fixed (love-hike-slot.integration.test.ts): a booked hike has a day slot only.
  run hikeSlotTest = initWith("prod", false, "love")
    .then(hardFields("a")).then(hardFields("b"))
    .then(loveDailyRun(("a", "b"))).then(loveReview(("a", "b"), true))
    .then(loveProbe(("a", "b"), "yes", "hike", "day"))
    .expect(love.opp.get(("a", "b")).stage == "scheduled" and activityFitsSlot)

  // A minor (k) never enters the engine input, whatever k says.
  run minorExcludedTest = initWith("prod", false, "love")
    .then(hardFields("a")).expect(not(PAIRS.exists(p => has(p, "k") and enginePairs.contains(p))))

  // Teen introductions are on from the start, and slop.date still never matches the minor k (Date is not a
  // friendship lane).
  run teenSwitchLoveTest = initWith("prod", false, "love")
    .then(hardFields("a")).expect(not(PAIRS.exists(p => has(p, "k") and enginePairs.contains(p))) and safety)

  // SD-042 fixed (career-posting-lifecycle.integration.test.ts): the assistant's "yes" does not post.
  run inPersonPostingNeedsSiteTest = initWith("prod", false, "career")
    .then(mgrDraftNew("A", 1, true, false, false)).then(mgrYes("sms"))
    .expect(career.posting.get("A").status == "none" and career.draft.kind == "new")
    .then(mgrAreaReply).then(mgrYes("sms"))
    .expect(career.posting.get("A").status == "active" and career.posting.get("A").areaOk and safety)

  run mcpPostingTest = initWith("prod", false, "career")
    .then(mgrDraftNew("A", 2, true, true, false)).then(mgrYes("mcp"))
    .expect(career.posting.get("A").status == "none" and career.draft.kind == "new" and confirmedInOwnThread)
    .then(mgrYes("sms")).expect(career.posting.get("A").status == "active")

  // SD-114 fixed (career-posting-lifecycle.integration.test.ts): close as filled, then a staff save with the
  // id is refused; the posting stays closed with 0 openings.
  run staffReopenTest = initWith("prod", false, "career")
    .then(mgrDraftNew("A", 2, true, true, false)).then(mgrYes("sms"))
    .then(staffClose("A", "filled")).then(staffSave("A", 0))
    .expect(career.posting.get("A").status == "closed" and closedTerminal and openingsPreserved)

  // SD-114 fixed: a stale update draft confirmed after a staff close is dropped.
  run staleDraftTest = initWith("prod", false, "career")
    .then(mgrDraftNew("A", 2, true, true, false)).then(mgrYes("sms"))
    .then(mgrDraftUpdate("A", 3)).then(staffClose("A", "closed")).then(mgrYes("sms"))
    .expect(career.posting.get("A").status == "closed" and career.draft.kind == "none" and closedTerminal)

  // SD-327 fixed (career-filled-close.test.ts): "we filled it" is saved as closedReason "filled".
  run filledTest = initWith("prod", false, "career")
    .then(mgrDraftNew("A", 1, true, true, false)).then(mgrYes("sms"))
    .then(mgrDraftClose("A", "filled")).then(mgrYes("sms"))
    .expect(career.posting.get("A").reason == "filled" and filledRecorded and not(witness_postingClosedFilled))

  // SD-227 fixed (career-posting-machine.integration.test.ts): a repeated must-have is saved once.
  run dupMustTest = initWith("prod", false, "career").then(mgrDraftNew("A", 1, true, true, true)).then(mgrYes("sms"))
    .expect(acceptedPostingPersists and career.posting.get("A").status == "active")

  // SD-225 fixed (career-posting-machine.integration.test.ts): staff verify an employer in prod.
  run prodVerifyTest = initWith("prod", false, "career").then(staffVerify).expect(not(witness_prodEmployerVerified))

  // SD-224: serving ingress supplies the candidate profile after their exact approval.
  run prodCandidateTest = initWith("prod", false, "career").then(candidateDraft(true)).then(candidateConfirm(false))
    .expect(not(career.candOn)).then(candidateConfirm(true)).expect(career.candOn and candidateProfileRequiresConfirmation)

  // SD-121 (skipped): posted on day 0, still active on day 90 and later; the engine no longer sees a live intent.
  run silentExpiryTest = initWith("prod", false, "career").then(mgrDraftNew("A", 1, true, true, false)).then(mgrYes("sms"))
    .then(tick(30)).then(tick(30)).then(tick(30)).expect(not(activeIsLive))

  // SD-440: a later edit cannot authorize contact based on a candidate's earlier yes.
  run staleYesTest = initWith("harness", false, "career")
    .then(mgrDraftNew("A", 1, true, true, false)).then(mgrYes("sms")).then(staffVerify).then(harnessCandidate)
    .then(careerEngineRun("A")).then(seatReview("A", true)).then(candAnswer("A", true))
    .then(mgrDraftUpdate("A", 0)).then(mgrYes("sms")).then(mgrAnswer("A", true))
    .expect(career.seat.get("A").stage == "closed" and hireBookingMatchesApprovedPosting)

  // SD-439 fixed (packages/sim/blocks/career-seats.ts gate; harness): the candidate says no to job A; job B of the
  // same manager still gets an item, and job A does not come back.
  run crossJobTest = initWith("harness", false, "career")
    .then(mgrDraftNew("A", 1, true, true, false)).then(mgrYes("sms"))
    .then(mgrDraftNew("B", 1, true, true, false)).then(mgrYes("sms"))
    .then(staffVerify).then(harnessCandidate)
    .then(careerEngineRun("A")).then(seatReview("A", true)).then(candAnswer("A", false))
    .then(careerEngineRun("B"))
    .expect(declineScopedToJob and career.seat.get("B").stage == "review" and not(engineSeatOk("A")))

  // SD-296 fixed (career-held-seat.integration.test.ts; harness): the manager is on hold; the seat is held in the engine input.
  run heldSeatTest = initWith("harness", false, "career")
    .then(mgrDraftNew("A", 1, true, true, false)).then(mgrYes("sms")).then(staffVerify).then(harnessCandidate)
    .expect(engineSeatOk("A"))
    .then(setMgrHold(true)).expect(not(engineSeatOk("A")) and engineNeverSelectsHeld)

  // A posting fills (harness): candidate yes, manager yes.
  run postingFillsTest = initWith("harness", false, "career")
    .then(mgrDraftNew("A", 1, true, true, false)).then(mgrYes("sms")).then(staffVerify).then(harnessCandidate)
    .then(careerEngineRun("A")).then(seatReview("A", true)).then(candAnswer("A", true)).then(mgrAnswer("A", true))
    .expect(not(witness_postingFilled))

  run missedInterviewReplacementTest = initWith("harness", false, "career")
    .then(mgrDraftNew("A", 1, true, true, false)).then(mgrYes("sms")).then(staffVerify).then(harnessCandidate)
    .then(careerEngineRun("A")).then(seatReview("A", true)).then(candAnswer("A", true)).then(mgrAnswer("A", true))
    .then(tick(1)).then(retainInterviewDisposition("A", "no_show")).then(careerEngineRun("A")).then(tick(1))
    .expect(career.seat.get("A").stage == "review" and lawMissedInterviewDoesNotFillOpening and applicationAnswers(career.seat.get("A")) == 1)
    .then(seatReview("A", true)).then(candAnswer("A", true)).then(mgrAnswer("A", true))
    .expect(bookedSeatOccupancy(career.seat.get("A")) == 1)

  run completedInterviewKeepsOpeningTest = initWith("harness", false, "career")
    .then(mgrDraftNew("A", 1, true, true, false)).then(mgrYes("sms")).then(staffVerify).then(harnessCandidate)
    .then(careerEngineRun("A")).then(seatReview("A", true)).then(candAnswer("A", true)).then(mgrAnswer("A", true))
    .then(tick(1)).then(retainInterviewDisposition("A", "completed"))
    .expect(not(engineSeatOk("A")) and lawCareerAcceptanceIsVisibleAtItsRecordedTime and applicationAnswers(career.seat.get("A")) == 1)

  run unansweredInterviewKeepsOpeningTest = initWith("harness", false, "career")
    .then(mgrDraftNew("A", 1, true, true, false)).then(mgrYes("sms")).then(staffVerify).then(harnessCandidate)
    .then(careerEngineRun("A")).then(seatReview("A", true)).then(candAnswer("A", true)).then(mgrAnswer("A", true))
    .then(retainInterviewDisposition("A", "accepted")).expect(not(engineSeatOk("A")))

  // SD-063 fixed (packages/sim/blocks/conformance.ts gate): a one-participant flow is revealed on its yes.
  run oneParticipantFlowTest = initWith("prod", false, "flow").then(flowStart(1)).then(flowAnswer("x", true))
    .expect(flow.stage == "revealed" and probeFlowProgresses)

  // A pair flow reveals on two yeses.
  run pairFlowTest = initWith("prod", false, "flow").then(flowStart(2)).then(flowAnswer("x", true))
    .expect(flow.stage == "probing_partners").then(flowAnswer("y", true))
    .expect(flow.stage == "revealed")

  // SD-206 fixed (packages/sim/blocks/conformance.ts gate): at the weekly budget and in the reliability hold-out.
  run planHoldoutTest = initWith("prod", false, "plan").then(setPlanFacts(false, true, true))
    .expect(planReason(plan) == "reliability_holdout" and planSeatHonorsHoldout)
    .then(setPlanFacts(false, true, false)).expect(planReason(plan) == "")

  // SD-419 fixed (love-compat-asks.integration.test.ts): goal and "no dealbreakers" answered and
  // confirmed; the engine asks the basics at most twice, 21 days apart.
  run basicsLoopTest = initWith("prod", false, "love")
    .then(agentNext("a")).then(say("a", "core")).then(say("a", "goal")).then(say("a", "dbNone")).then(say("a", "loc"))
    .then(say("a", "yes")).expect(love.awaiting.get("a") == "none")
    .then(engineBasicsAsk("a")).then(say("a", "dbNone"))
    .then(tick(30)).then(engineBasicsAsk("a")).then(say("a", "dbNone"))
    .then(tick(30)).expect(love.basicsAsks.get("a") == 2 and not(basicsAskDue("a")) and askTerminates and not(noBasicsAfterAnswer))
}
```
