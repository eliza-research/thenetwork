# Plan a date only for a currently eligible pair

## Story: Get a public date plan for a permitted match

> As a member, I want the date planner to honor current safety and participation settings.

### Recheck both members before making a plan

Both people are distinct adults with dating turned on. Neither may be
paused. An active safety hold on either person or a block between them
prevents a plan. Resolve saved aliases before applying these decisions.
A hold starts at its start time and expires at its end time.

```quint
pure def loveDateProfilesAllowed(distinct: bool, bothAdult: bool, bothOptedIn: bool, eitherPaused: bool): bool =
  distinct and bothAdult and bothOptedIn and not(eitherPaused)

pure def loveDatePairAllowed(blocked: bool, held: bool): bool =
  not(blocked or held)

pure def lawLoveDateDoesNotPlanForYoungMembers(distinct: bool, bothOptedIn: bool, eitherPaused: bool): bool =
  not(loveDateProfilesAllowed(distinct, false, bothOptedIn, eitherPaused))

pure def lawLoveDateBlockPreventsPlan(held: bool): bool =
  not(loveDatePairAllowed(true, held))

pure def lawLoveDateHoldPreventsPlan(blocked: bool): bool =
  not(loveDatePairAllowed(blocked, true))
```
