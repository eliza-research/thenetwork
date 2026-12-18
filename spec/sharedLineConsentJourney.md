# Shared-line consent journey

An existing adult member starts with consent in love and friendship. The
[carrier-consent rules](carrierConsent.md) govern the STOP wording and
the phone's permission in each app. This journey observes both decisions from the stored ledger
and the consent update the signed turn returns to Eliza. It uses a new
message ID for each text and advances the service clock for each receipt.
A delayed START can carry the same receipt time as the most recent STOP.

## Story: Stop the shared line and resume one app

> As a member of several apps, I want STOP to stop the shared line and
> START to resume only the app I choose.

### STOP on the shared line withdraws every app's permission

The turn returns a global opt-out for the gateway. The normal send fence
then refuses both apps. START later can change one app's consent.
STOP and STOP ALL cover every app on any line, and only "leave <app>"
stops one app. Changed (owner decision of 2026-11-22, which removed
`PLATFORM_STOP_SCOPE`): before, plain STOP on a dedicated line followed
that line's configured scope and could stop one app only; now no setting
narrows STOP, so `stopCoversEveryApp` is removed and the service records
one opt-out for every app. A direct request to stop texts alongside a
separate request to keep calls has the same effect as STOP. The
whole-message forms "QUIT NOW", "END PLEASE" and "por favor basta" also
act as STOP. "I don't want texts anymore" is a direct STOP in the
member's own words.

```quint
import carrierConsent as Carrier from "./carrierConsent"

type AppUnderObservation = Love | Friendship
type StopWording = StopKeyword | StopTextsKeepCalls | QuitNow | EndPlease | StopTextsAnymore | SpanishCourtesyStop
type ConsentUpdate = AllOptedOut | LoveOptedIn | FriendshipOptedIn
type LineConsent = { loveMayText: bool, friendshipMayText: bool }
type Turn = { state: LineConsent, out: List[ConsentUpdate] }

pure val initial: LineConsent = { loveMayText: true, friendshipMayText: true }

pure def canTextStop(s: LineConsent, wording: StopWording): bool = true
pure def textStop(s: LineConsent, wording: StopWording): Turn =
  { state: { loveMayText: false, friendshipMayText: false }, out: List(AllOptedOut) }

pure def sometimesBothAppsStop(s: LineConsent): bool =
  not(s.loveMayText) and not(s.friendshipMayText)
```

### An ambiguous message leaves shared-line consent unchanged

A negation that covers both verbs, an app named in an unsubscribe clause,
and "cancel please" do not count as a STOP for the shared line. The text
reader does not treat a mention of unsubscribing as a STOP command.
A pause until a named time and a refusal of texts about one category
preserve the shared line. The Spanish forms "cancelar por favor" and
"baja ya" leave consent unchanged.

```quint
type OtherWording = CoordinatedNegation | AppNamedInClause | ReportedUnsubscribe | CancelPlease |
  TextsAboutOneCategory | TextsUntilAugust | SpanishCancelPlease | SpanishBajaNow

pure def textOther(s: LineConsent, other: OtherWording): Turn =
  { state: s, out: List() }
```

### A new START permits texts in the chosen app only

START received after STOP can permit texts from the chosen app. START
with the same receipt time as STOP cannot restore a stopped app. If that
app already has a later opt-in, its permission stays in place and the
gateway still gets an app-scoped opt-in with the event's original time.
The driver compares the update's scope and checks its time against the
signed request.

```quint
pure def mayTextAfterStart(alreadyAllowed: bool, sentWithLastStop: bool): bool =
  alreadyAllowed or Carrier::appMayText(true, true, if (sentWithLastStop) 0 else 1, 0)

pure def canTextStart(s: LineConsent, app: AppUnderObservation, sentWithLastStop: bool): bool = true
pure def textStart(s: LineConsent, app: AppUnderObservation, sentWithLastStop: bool): Turn =
  val allowed = mayTextAfterStart(if (app == Love) s.loveMayText else s.friendshipMayText, sentWithLastStop)
  { state: if (app == Love) { ...s, loveMayText: allowed } else { ...s, friendshipMayText: allowed },
    out: if (allowed) List(if (app == Love) LoveOptedIn else FriendshipOptedIn) else List() }

pure def sometimesOnlyLoveResumes(s: LineConsent): bool = s.loveMayText and not(s.friendshipMayText)
pure def sometimesOnlyFriendshipResumes(s: LineConsent): bool = s.friendshipMayText and not(s.loveMayText)

pure def stepOneTextCannotRestoreBoth(before: LineConsent, after: LineConsent): bool =
  (not(before.loveMayText) and not(before.friendshipMayText)) implies not(after.loveMayText and after.friendshipMayText)
```
