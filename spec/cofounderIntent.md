# Cofounder standing intent

[Story F9](product/stories.md#story-f9--keep-a-standing-intent) keeps a member's declared professional goal available for later matching.

## Story: Keep looking for a cofounder

> As a Peon or Network member, I want to ask the Network to keep looking for a cofounder and stop when I pause or close the goal.

### Save only the current member's own affirmative goal

Save the goal from the adult member's own affirmative statement in a signed direct turn, in the active, consenting app membership bound to that turn. Peon and Network offer the Cofounder lane. A statement about another person, a negation, a quote, or assistant-submitted profile text does not grant this authority. Record the fixed professional objective, its member-confirmed source, and the signed receipt in one transaction. A receipt replay still requires the same current adult app membership and consent. This action opens no immediate request or proposal. Later matching uses the normal review and consent flow.

```quint
import matchLane as Lane from "./matchLane"

pure val cofounderIntentObjective = "find a cofounder"
pure val cofounderIntentDetails = "cofounder:member-confirmed"

pure def canSaveCofounderIntent(app: str, signedDirect: bool, affirmative: bool, currentAdultMember: bool): bool =
  Lane::laneOffered(app, Lane::Cofounder) and signedDirect and affirmative and currentAdultMember

pure def lawUnsignedTurnCannotSetCofounderIntent(app: str, affirmative: bool, currentAdultMember: bool): bool =
  not(canSaveCofounderIntent(app, false, affirmative, currentAdultMember))

pure def lawCofounderIntentNeedsOwnAffirmation(app: str, signedDirect: bool, currentAdultMember: bool): bool =
  not(canSaveCofounderIntent(app, signedDirect, false, currentAdultMember))
```

### A repeated statement preserves a live or paused goal

A repeated statement does not replace, extend or unpause a live or paused goal. A new affirmative turn after the goal closes or expires can create a fresh intent. Give the new intent its own stable identifier so any prior proposal still refers to the prior intent. Use the existing standing-intent lifetime and pause and close commands.

```quint
import standingIntent as Standing from "./standingIntent"

pure def cofounderIntentBlocksNew(phase: Standing::StandingIntentPhase): bool =
  phase == Standing::IntentLive or phase == Standing::IntentPaused

pure def lawClosedCofounderIntentCanBeReplaced(phase: Standing::StandingIntentPhase): bool =
  phase != Standing::IntentClosed or not(cofounderIntentBlocksNew(phase))
```

## Story: Meet a cofounder as an equal

> As a member looking for a cofounder, I want my stated work facts to decide who I meet, so that we bring different skills and the same commitment, and neither of us is the employer.

### A stated must-have is a hard rule for both cofounders

Each cofounder may state five work facts: a role (technical, business, product/design, go-to-market/ops, or both), a commitment (full time now, part time, nights and weekends, full time later, or exploring), an idea (has an idea, open to an idea, or either), a stage (idea, prototype, launched, or revenue), and a risk profile (bootstrapped, venture scale, or either), plus whether they are open to a remote cofounder (`remoteOk`). For each of the five facts the member may say it is a must-have, a preference, or that they do not mind; a fact that was not rated is "do not mind". A member with a specific role wants any other stated role or a both member; a both member wants any stated role. Commitment and stage want the same stated value. A member with an idea wants a member who is open or either; an open member wants a member with an idea or either; an either member wants any stated idea. A bootstrapped member wants bootstrapped or either; a venture-scale member wants venture scale or either; an either member wants any stated risk profile. A must-have is met only by a stated value that the member wants: a value that was not stated never meets it. A pair is admissible only when each member's must-haves are met by the other. Only these work facts enter the Cofounder lane: no age, gender, orientation, trans status or proxy. The lane stays Peers with no standing offset, so neither member is the employer. Preferences raise the pair value through the lane's complement term (the shell lists a wanted value as a seek and the member's own value as an offer); they never refuse a pair. The shell reads the facts from the member's own matchable facets in the lane's app (`packages/engine/src/packs/network/cofounderFacts.ts`), skipping any inferred, sensitive or private facet by the same readable rule as standing.

```quint
type CofounderRole =
  | TechnicalCofounder
  | BusinessCofounder
  | ProductDesignCofounder
  | GtmOpsCofounder
  | BothRoles
  | RoleUnstated

type CofounderCommitment =
  | FullTimeNow
  | PartTimeNow
  | NightsAndWeekends
  | FullTimeLater
  | Exploring
  | CommitmentUnstated

type CofounderIdea = HasIdea | OpenToIdea | IdeaEither | IdeaUnstated
type CofounderStage = IdeaStage | PrototypeStage | LaunchedStage | RevenueStage | StageUnstated
type CofounderRisk = BootstrappedRisk | VentureScaleRisk | EitherRisk | RiskUnstated
type CofounderImportance = MustHave | Preference | DoNotMind

type CofounderFacts = {
  role: CofounderRole, roleImportance: CofounderImportance,
  commitment: CofounderCommitment, commitmentImportance: CofounderImportance,
  idea: CofounderIdea, ideaImportance: CofounderImportance,
  stage: CofounderStage, stageImportance: CofounderImportance,
  risk: CofounderRisk, riskImportance: CofounderImportance,
  remoteOk: bool,
}

pure def cofounderRoleWanted(mine: CofounderRole, theirs: CofounderRole): bool =
  if (theirs == RoleUnstated) false
  else if (mine == BothRoles or mine == RoleUnstated or theirs == BothRoles) true
  else mine != theirs

pure def cofounderCommitmentWanted(mine: CofounderCommitment, theirs: CofounderCommitment): bool =
  theirs != CommitmentUnstated and (mine == CommitmentUnstated or theirs == mine)

pure def cofounderIdeaWanted(mine: CofounderIdea, theirs: CofounderIdea): bool =
  if (theirs == IdeaUnstated) false
  else if (mine == HasIdea) theirs != HasIdea
  else if (mine == OpenToIdea) theirs != OpenToIdea
  else true

pure def cofounderStageWanted(mine: CofounderStage, theirs: CofounderStage): bool =
  theirs != StageUnstated and (mine == StageUnstated or theirs == mine)

pure def cofounderRiskWanted(mine: CofounderRisk, theirs: CofounderRisk): bool =
  if (theirs == RiskUnstated) false
  else if (mine == BootstrappedRisk) theirs != VentureScaleRisk
  else if (mine == VentureScaleRisk) theirs != BootstrappedRisk
  else true

pure def cofounderMustsMet(m: CofounderFacts, other: CofounderFacts): bool = and {
  m.roleImportance != MustHave or cofounderRoleWanted(m.role, other.role),
  m.commitmentImportance != MustHave or cofounderCommitmentWanted(m.commitment, other.commitment),
  m.ideaImportance != MustHave or cofounderIdeaWanted(m.idea, other.idea),
  m.stageImportance != MustHave or cofounderStageWanted(m.stage, other.stage),
  m.riskImportance != MustHave or cofounderRiskWanted(m.risk, other.risk),
}

pure def cofounderFactsFit(left: CofounderFacts, right: CofounderFacts): bool =
  cofounderMustsMet(left, right) and cofounderMustsMet(right, left)

pure val unstatedCofounderFacts: CofounderFacts = {
  role: RoleUnstated, roleImportance: DoNotMind,
  commitment: CommitmentUnstated, commitmentImportance: DoNotMind,
  idea: IdeaUnstated, ideaImportance: DoNotMind,
  stage: StageUnstated, stageImportance: DoNotMind,
  risk: RiskUnstated, riskImportance: DoNotMind,
  remoteOk: false,
}

pure val leftValues = Set(
  unstatedCofounderFacts,
  { ...unstatedCofounderFacts, role: TechnicalCofounder, roleImportance: MustHave },
  { ...unstatedCofounderFacts, role: TechnicalCofounder, roleImportance: Preference, commitment: FullTimeNow, commitmentImportance: MustHave, stage: PrototypeStage, stageImportance: MustHave },
  { ...unstatedCofounderFacts, role: BusinessCofounder, roleImportance: MustHave, idea: HasIdea, ideaImportance: MustHave, risk: VentureScaleRisk, riskImportance: MustHave },
  { ...unstatedCofounderFacts, role: ProductDesignCofounder, commitment: NightsAndWeekends, idea: OpenToIdea, stage: PrototypeStage, risk: EitherRisk, remoteOk: true },
  { ...unstatedCofounderFacts, role: GtmOpsCofounder, roleImportance: MustHave, commitment: Exploring, stage: LaunchedStage, risk: BootstrappedRisk, riskImportance: MustHave },
  { ...unstatedCofounderFacts, role: BothRoles, roleImportance: MustHave, commitment: PartTimeNow, commitmentImportance: Preference },
  { ...unstatedCofounderFacts, role: TechnicalCofounder, commitment: FullTimeLater, idea: IdeaEither, ideaImportance: MustHave },
)
pure val rightValues = leftValues

pure def lawCofounderFitIsSymmetric(left: CofounderFacts, right: CofounderFacts): bool =
  cofounderFactsFit(left, right) iff cofounderFactsFit(right, left)

pure def lawSameRoleFailsARoleMustHave(left: CofounderFacts, right: CofounderFacts): bool =
  (left.roleImportance == MustHave and left.role == right.role and left.role != BothRoles)
    implies not(cofounderFactsFit(left, right))

pure def lawUnstatedNeverMeetsAMustHave(left: CofounderFacts, right: CofounderFacts): bool =
  ((left.roleImportance == MustHave and right.role == RoleUnstated)
    or (left.commitmentImportance == MustHave and right.commitment == CommitmentUnstated)
    or (left.ideaImportance == MustHave and right.idea == IdeaUnstated)
    or (left.stageImportance == MustHave and right.stage == StageUnstated)
    or (left.riskImportance == MustHave and right.risk == RiskUnstated))
    implies not(cofounderFactsFit(left, right))

pure def lawPreferencesNeverRefuse(left: CofounderFacts, right: CofounderFacts): bool =
  (left.roleImportance != MustHave and left.commitmentImportance != MustHave and left.ideaImportance != MustHave
    and left.stageImportance != MustHave and left.riskImportance != MustHave
    and right.roleImportance != MustHave and right.commitmentImportance != MustHave and right.ideaImportance != MustHave
    and right.stageImportance != MustHave and right.riskImportance != MustHave)
    implies cofounderFactsFit(left, right)
```
