# Matching information questions

The [matching engine flow model](models/matching_engine.md) follows questions for missing matching information. The engine collects suggestions from the current app pack before it selects proposals. Slop owns dating preference questions under the [matching lane rules](matchLane.md). The shell supplies stored question history, profile facts, market membership, and existing eligibility checks. When Slop selects both compatibility questions, the shell adds the basics question before the type question. The service applies its own admission rules when it sends questions.

## Story: Ask for the information needed to find a match

> As a member, I want questions about missing matching information at a reasonable pace.

### An enabled run considers adults in a supported market

Read the pack's question switch once for the run. An active run lets the pack consider adults who are in one of its markets. Each question the pack selects reserves one proactive slot in proposal selection. A pack can select multiple questions for one member. Publishing ends the run.

```quint
type QuestionPhase = AwaitingOptions | PlanningQuestions | QuestionsPublished
type AskRun = { phase: QuestionPhase, counts: str -> int }

pure val initial: AskRun = { phase: AwaitingOptions, counts: Map() }

pure def canSetAvailability(s: AskRun): bool = s.phase == AwaitingOptions
pure def setAvailability(s: AskRun, configured: bool): AskRun =
  { ...s, phase: if (configured) PlanningQuestions else QuestionsPublished }

pure def questionSubjectAllowed(s: AskRun, adult: bool, supportedMarket: bool): bool =
  s.phase == PlanningQuestions and adult and supportedMarket

pure def countReservedQuestions(s: AskRun, memberId: str): int =
  s.counts.getOr(memberId, 0)

pure def canReserveQuestion(s: AskRun, memberId: str, adult: bool, supportedMarket: bool): bool =
  questionSubjectAllowed(s, adult, supportedMarket)
pure def reserveQuestion(s: AskRun, memberId: str, adult: bool, supportedMarket: bool): AskRun =
  { ...s, counts: s.counts.put(memberId, countReservedQuestions(s, memberId) + 1) }

pure def canPublishQuestions(s: AskRun): bool = s.phase == PlanningQuestions
pure def publishQuestions(s: AskRun): AskRun = { ...s, phase: QuestionsPublished }

pure def countPublishedQuestions(s: AskRun, memberId: str): int =
  if (s.phase == QuestionsPublished) countReservedQuestions(s, memberId) else 0

pure val memberIdValues = Set("a", "b")

pure def stepPublishedQuestionsStayClosed(before: AskRun, after: AskRun): bool =
  before.phase == QuestionsPublished implies after == before

pure def sometimesPublishesQuestions(s: AskRun): bool =
  s.phase == QuestionsPublished and countReservedQuestions(s, "a") > 0
```

### Slop finishes required questions before proposing optional ones

Consider an adult profile with dating opt-in that is active and clear of holds. Ask about missing matching fields, seven days apart per question, while their individual ask count remains below the configured positive cap. Zero disables that cap. The optional questions become eligible after the required fields are complete.

```quint
type SlopQuestionTrack = RequiredQuestions | OptionalQuestions
pure val requiredQuestionWaitMs = 604800000

pure def slopQuestionSubject(adult: bool, optedIn: bool, paused: bool, held: bool): bool =
  adult and optedIn and not(paused) and not(held)

pure def slopQuestionTrack(missingFields: bool): SlopQuestionTrack =
  if (missingFields) RequiredQuestions else OptionalQuestions

pure def requiredQuestionDue(elapsedMs: int, asked: int, cap: int): bool =
  elapsedMs >= requiredQuestionWaitMs and not(cap > 0 and asked >= cap)
```

### Slop can offer a wider radius or ask about compatibility

Offer a wider dating radius once when widening is enabled, the member's pool is small enough, and the current radius is narrower than the offered radius. With compatibility questions enabled, consider each question for its own missing information. Each question waits 21 days before it can be repeated. The type question also needs its own switch.

```quint
pure val compatibilityWaitMs = 1814400000

pure def wideningPoolEligible(wideningEnabled: bool, degree: int, maximumDegree: int): bool =
  wideningEnabled and degree <= maximumDegree

pure def widerRadiusQuestion(radius: int, offeredRadius: int, alreadyAsked: bool): bool =
  radius < offeredRadius and not(alreadyAsked)

pure def compatibilityQuestionDue(elapsedMs: int): bool = elapsedMs >= compatibilityWaitMs

pure def compatibilityTypeQuestionDue(typeEnabled: bool, typeMissing: bool, elapsedMs: int): bool =
  typeEnabled and typeMissing and compatibilityQuestionDue(elapsedMs)

pure def lawTypeQuestionNeedsItsSwitch(typeMissing: bool, elapsedMs: int): bool =
  not(compatibilityTypeQuestionDue(false, typeMissing, elapsedMs))
```

### Leave room for a date when more than one optional question is due

For a member with a candidate in the dating pool, use the slots left after recent proposals. Give the first due question priority. Offer another optional question only if a slot will remain for a date. Consider wider radius first, then basics, then type. A deferred question has no reservation or history entry. If the member has no candidate, keep all due questions available. The service still admits at most one question per member in seven days.

```quint
pure def slopOptionalQuestionAllowed(hasCandidate: bool, available: int, planned: int): bool =
  not(hasCandidate) or (planned < available and (planned == 0 or planned + 1 < available))

pure def lawExtraQuestionLeavesDateRoom(available: int, planned: int): bool =
  (planned > 0 and slopOptionalQuestionAllowed(true, available, planned)) implies planned + 1 < available
```

### A queued question still belongs to the member's open turn

An engine follow-up that had to wait can go out only while its exact message is the member's open question in this app. After the member writes, asks to pause, starts a different question, or becomes ineligible, suppress the stale message. Recheck the saved question and the current account under the outbound claim lock. A question stops waiting after the same 24 hours used for the [probe question hold](probeDispatch.md#wait-for-the-members-send-window-and-current-availability). Replies in a current onboarding conversation follow their own path.

```quint
import probeDispatch as Probe from "./probeDispatch"

pure val engineQuestionDeliveryPrefix = "engine-question:"

pure def queuedEngineQuestionAllowed(exactQuestion: bool, memberEligible: bool, askedAt: int, now: int): bool =
  exactQuestion and memberEligible and askedAt >= 0 and askedAt <= now and now - askedAt < Probe::questionHoldMs

pure def lawEngineQuestionNeedsOpenTurn(memberEligible: bool, askedAt: int, now: int): bool =
  not(queuedEngineQuestionAllowed(false, memberEligible, askedAt, now))
```
