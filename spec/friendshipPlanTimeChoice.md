# Agree on a time for a Friendship activity partner plan

The [weekly Friendship planner](friendshipWeek.md) submits compatible activity partners to the [review judge](automatedReview.md). Staff can approve only a proposal that the judge holds. A reviewed partner plan can carry two or three viable windows for the same public activity and venue. The ordinary [plan dispatch](planDispatch.md) and [reply](planDecision.md) gates still apply.

## Story: Choose a time privately with my activity partner

> As a participant in a reviewed activity-partner plan, I want to pick the times that actually work for me before the meeting is set.

### Review fixes the available windows

The reviewed list has two or three windows with positive duration and distinct starts in chronological order. It includes the proposal's primary window. The plan keeps the same activity and public venue for all options. The existing fixed-time journey remains available when the proposal has a single window and no reviewed options list.

```quint
type FriendshipPlanWindow = { start: int, end: int }
type FriendshipPlanWindowCheck = { valid: bool, previousStart: int }
pure val noFriendshipPlanWindow: FriendshipPlanWindow = { start: -1, end: -1 }

pure val earlyPlanWindow: FriendshipPlanWindow = { start: 10, end: 12 }
pure val latePlanWindow: FriendshipPlanWindow = { start: 20, end: 22 }
pure val lastPlanWindow: FriendshipPlanWindow = { start: 30, end: 31 }
pure val differentPlanWindow: FriendshipPlanWindow = { start: 10, end: 13 }
pure val reviewedValues = Set(List(), List(earlyPlanWindow), List(earlyPlanWindow, latePlanWindow),
  List(earlyPlanWindow, latePlanWindow, lastPlanWindow), List(latePlanWindow, earlyPlanWindow), List(earlyPlanWindow, differentPlanWindow))
pure val firstPicksValues = Set(List(), List(earlyPlanWindow), List(latePlanWindow), List(earlyPlanWindow, latePlanWindow), List(differentPlanWindow))
pure val secondPicksValues = firstPicksValues
pure val viableWindowsValues = firstPicksValues

pure def friendPlanWindowOrder(reviewed: List[FriendshipPlanWindow]): FriendshipPlanWindowCheck =
  reviewed.foldl({ valid: true, previousStart: -1 }, (data, window) =>
    { valid: data.valid and data.previousStart < window.start and window.start < window.end, previousStart: window.start })

pure def friendPlanReviewedWindowsValid(reviewed: List[FriendshipPlanWindow]): bool =
  reviewed.length() >= 2 and reviewed.length() <= 3 and friendPlanWindowOrder(reviewed).valid

pure def friendPlanHasWindow(windows: List[FriendshipPlanWindow], startAt: int, endAt: int): bool =
  windows.some(window => window.start == startAt and window.end == endAt)
```

### Only explicit picks from the delivered invitation count

New reviewed invitations use the `friendship-plan-probe:` prefix. An invitation queued before the app rename keeps its `friends-plan-probe:` key for every attempt. Both formats must match the opportunity, review revision, recipient and pending delivery receipt exactly.

The first person sees the viable reviewed options. When they pick times, the second sees only the still-viable options they picked. Labels (A, B and C) keep their meaning even if an option disappears. Ordinals such as “the second one” use the order in the person's own delivered message. Accept explicit keys, unambiguous offered times, or an explicit choice of any offered option. Every positive key in a list must be present in the delivered invitation. When the invitation offers more than one option, an unqualified yes cannot accept any slot. When the invitation offers a single remaining option (`singleOfferedSlot`), an unqualified yes without a negative or counter accepts that single slot. An unoffered time, a counter or a reply without picks cannot accept any slot. A direct no or “none of those work” declines the invitation. Changed (2026-11-27): an unqualified yes on a single remaining offered option now accepts that slot instead of asking the person to repeat it.

```quint
pure val friendPlanProbeDeliveryPrefix = "friendship-plan-probe:"

pure def friendPlanOfferSlotAllowed(reviewedSlot: bool, firstOffer: bool, firstPicked: bool, viable: bool): bool =
  reviewedSlot and (firstOffer or firstPicked) and viable

pure def lawSecondFriendOfferNeedsTheFirstPick(reviewedSlot: bool, viable: bool): bool =
  not(friendPlanOfferSlotAllowed(reviewedSlot, false, false, viable))

type FriendshipPlanTimeReply = AcceptTimeChoices | DeclineTimeChoices | ClarifyTimeChoices

pure def friendPlanReplyChoice(affirmative: bool, negative: bool, explicitPick: bool, counter: bool, pickedCount: int, singleOfferedSlot: bool): FriendshipPlanTimeReply =
  if (counter) ClarifyTimeChoices
  else if (affirmative and not(negative) and ((explicitPick and pickedCount > 0) or (singleOfferedSlot and pickedCount == 1))) AcceptTimeChoices
  else if (negative and not(affirmative)) DeclineTimeChoices
  else ClarifyTimeChoices

pure def lawMultiOptionBareYesCannotPick(pickedCount: int): bool =
  friendPlanReplyChoice(true, false, false, false, pickedCount, false) == ClarifyTimeChoices

pure def lawSingleOptionBareYesAccepts(explicitPick: bool): bool =
  friendPlanReplyChoice(true, false, explicitPick, false, 1, true) == AcceptTimeChoices
```

### Book the earliest current window both chose

Check the exact start and end against the reviewed options and each person's accepted picks. The earliest mutually selected option that still fits wins. With no common current option, leave the plan unbooked. The same reviewed venue, current eligibility, allowance, and consent gates still apply.

```quint
pure def friendPlanEarliestCommon(reviewed: List[FriendshipPlanWindow], firstPicks: List[FriendshipPlanWindow],
    secondPicks: List[FriendshipPlanWindow], viableWindows: List[FriendshipPlanWindow]): FriendshipPlanWindow =
  if (secondPicks.length() == 0 or not(friendPlanReviewedWindowsValid(reviewed))) noFriendshipPlanWindow
  else reviewed.foldl(noFriendshipPlanWindow, (earliest, window) =>
    if (earliest.start < 0 and friendPlanHasWindow(firstPicks, window.start, window.end)
      and friendPlanHasWindow(secondPicks, window.start, window.end)
      and friendPlanHasWindow(viableWindows, window.start, window.end)) window
    else earliest)

pure def lawFriendPlanCannotBookWithoutSecondPick(reviewed: List[FriendshipPlanWindow], firstPicks: List[FriendshipPlanWindow],
    viableWindows: List[FriendshipPlanWindow]): bool =
  friendPlanEarliestCommon(reviewed, firstPicks, List(), viableWindows).start < 0
```
