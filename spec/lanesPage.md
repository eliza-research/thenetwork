# Manage my lanes page

The `/lanes` page lets a member enable or pause relationship domains (`Dating`, `Friendship`, `Business`) on their Network account, manage adult-only Peon work modes (**Hiring / Seeking** and **Gigs Posting / Taking**), toggle adult-only **Local Exchange**, remove saved tags, and pick quick chips from the age-filtered `TAG_BY_ID` catalog ([tag policy](tagPolicy.md), [local exchange](localExchange.md)). The link is `https://<domain>/lanes`, with no token, no query and no fragment: the authority is a verified site session on the member's phone. The page is on every site ([one-step pages](oneStepPage.md)), tells search engines not to index it, and is never linked from the landing page or footer ([site pages](sitePages.md)). The server owns domain eligibility, age rules, bans, safety holds, and backing membership provisioning ([member domains](memberDomains.md)). For a minor aged 13 to 17, only `Friendship` and teen-allowed `TAG_BY_ID` quick chips are available; adult domains, Peon work modes, and `Local Exchange` stay hidden and blocked by the server. This spec models only what the page shows and what the page lets the person do. The shell sends each server answer to this machine as one event.

**Model header.** The state is the screen, one embedded sign-in sub-flow (`StepSignIn` from the library), the save request that runs, the inline error, the shared notice, and whether the last save succeeded. Each server answer is one variant of `LanesLoadResult` or `LanesSaveAnswer`; the shell maps each status and error code of `GET /api/me/domains?details=1` and `POST /api/me/domains` to one variant. These stay outside the model: the fetch calls, the checkbox state for individual domains, work-mode toggles, the Local Exchange toggle, saved tag removal and `TAG_BY_ID` chip selection, the security check widget, the Cloud redirect, focus and the copy.

## Story: Manage my relationship lanes from a link

> As a member who joined The Network through one brand, I want to open `/lanes`, confirm my phone if needed, and turn relationship lanes on or off, so that I can control which introductions I receive without signing up again.

### The page reads the session and membership when it opens

The page opens and shows a loading step while it reads `GET /api/me/domains?details=1`. A live member opens the lanes editor. A signed-in phone with no Network membership shows the not-member step. A held, quarantined or banned phone shows the held step. A signed-out session goes to the sign-in step and shows any Cloud return error notice (`noticeOnOpen`). When the page cannot read the session, it goes to the sign-in step and says that the server cannot be reached. After loading, the page reads the sign-in mode on any non-loading screen.

```quint
import oneStepPage.* from "./oneStepPage"

type LanesScreen = LanesOpening | LanesLoading | LanesSignIn | LanesChecking | LanesEdit | LanesNotMember | LanesHeld
type LanesPending = LanesIdle | LanesSaving
type LanesError = LanesNoError | LanesBlocked | LanesRequestFailed
type LanesLoadResult = LoadMember | LoadNotMember | LoadHeld | LoadSignedOut | LoadUnreadable
type LanesSaveAnswer = SaveOk | SavePartialBlocked | SaveNotAllowed | SaveReview | SaveNotMember | SaveSignedOut | SaveFailed | SaveUnreachable
type LanesPage = { screen: LanesScreen, signIn: StepSignIn, pending: LanesPending, error: LanesError,
  notice: StepNotice, saved: bool }
pure val initial: LanesPage = { screen: LanesOpening, signIn: signInStart, pending: LanesIdle, error: LanesNoError,
  notice: NoStepNotice, saved: false }

pure val loadResultValues = Set(LoadMember, LoadNotMember, LoadHeld, LoadSignedOut, LoadUnreadable)
pure val saveAnswerValues = Set(SaveOk, SavePartialBlocked, SaveNotAllowed, SaveReview, SaveNotMember, SaveSignedOut, SaveFailed, SaveUnreachable)

pure def canOpenLanesPage(p: LanesPage): bool = p.screen == LanesOpening
pure def openLanesPage(p: LanesPage): LanesPage = { ...p, screen: LanesLoading }

pure def lanesLoadedScreen(loadResult: LanesLoadResult): LanesScreen =
  if (loadResult == LoadMember) LanesEdit
  else if (loadResult == LoadNotMember) LanesNotMember
  else if (loadResult == LoadHeld) LanesHeld
  else LanesSignIn

pure def lanesLoadSession(loadResult: LanesLoadResult): StepSession =
  if (loadResult == LoadSignedOut) SessionSignedOut
  else if (loadResult == LoadUnreadable) SessionUnreadable
  else SessionSignedIn

pure def canLanesLoaded(p: LanesPage): bool = p.screen == LanesLoading
pure def lanesLoaded(p: LanesPage, loadResult: LanesLoadResult, cloudReturn: CloudReturn): LanesPage =
  { ...p, screen: lanesLoadedScreen(loadResult), notice: noticeOnOpen(lanesLoadSession(loadResult), cloudReturn),
    error: LanesNoError, saved: false }

pure def lanesScreenWaiting(p: LanesPage): bool =
  p.screen == LanesOpening or p.screen == LanesLoading or p.screen == LanesChecking
```

### The sign-in step confirms the phone and reads the membership again

The sign-in step embeds the shared sign-in. The page reads the sign-in mode on any screen after loading and stays on that screen. The other sign-in events come only on the sign-in step. A verified code moves to the checking step, where the page reads `GET /api/me/domains?details=1` again. A live member opens the lanes editor and clears the notice. A phone with no membership shows the not-member step. A held phone shows the held step. A signed-out or unreadable answer starts the sign-in again with its session notice.

```quint
pure def canMoveLanesSignIn(p: LanesPage, attempt: SignInAttempt): bool =
  signInAttemptAllowed(p.signIn, attempt) and
  (if (attempt.kind == AttemptReadMode) (p.screen != LanesOpening and p.screen != LanesLoading) else p.screen == LanesSignIn)

pure def moveLanesSignIn(p: LanesPage, attempt: SignInAttempt): LanesPage =
  val s = signInMove(p.signIn, attempt)
  { ...p, signIn: s, screen: if (attempt.kind == AttemptAnswerVerify and s.stage == SignInVerified) LanesChecking else p.screen }

pure def lanesSignInAgain(notice: StepNotice, p: LanesPage): LanesPage =
  { ...p, screen: LanesSignIn, signIn: signInAgain(p.signIn), pending: LanesIdle, error: LanesNoError,
    notice: notice, saved: false }

pure def canLanesSessionRead(p: LanesPage): bool = p.screen == LanesChecking
pure def lanesSessionRead(p: LanesPage, loadResult: LanesLoadResult): LanesPage =
  if (loadResult == LoadMember or loadResult == LoadNotMember or loadResult == LoadHeld)
    { ...p, screen: lanesLoadedScreen(loadResult), notice: NoStepNotice, error: LanesNoError, saved: false }
  else lanesSignInAgain(noticeForSession(lanesLoadSession(loadResult)), p)

pure def alwaysLanesSignInConsistent(p: LanesPage): bool = signInConsistent(p.signIn)

pure def alwaysLanesSignInBusyOnlyOnSignIn(p: LanesPage): bool =
  signInBusy(p.signIn) implies p.screen == LanesSignIn
```

### Saving lanes sends one request at a time and reflects the server decision

On the lanes editor, the member can change their selections and press Save while no save request runs. Changing a selection clears the previous saved confirmation and inline error. Pressing Save starts one request to `/api/me/domains`. When the server accepts all changes (`SaveOk`), the page stays on the editor and shows "Saved." When the server applies some changes and blocks others (`SavePartialBlocked`), the page stays on the editor, shows "Saved." and explains what was blocked. When the server blocks every change (`SaveNotAllowed`, such as a minor requesting Dating or Work), the page stays on the editor without showing "Saved." and shows why. A review or hold refusal (`SaveReview`) opens the held step. A removed membership (`SaveNotMember`) opens the not-member step. An ended session (`SaveSignedOut`) starts sign-in again with "session ended". A temporary failure keeps the editor with an error or unreachable notice.

```quint
pure def canEditLanes(p: LanesPage): bool = p.screen == LanesEdit and p.pending == LanesIdle
pure def editLanes(p: LanesPage): LanesPage = { ...p, error: LanesNoError, saved: false }

pure def canSubmitLanes(p: LanesPage): bool = p.screen == LanesEdit and p.pending == LanesIdle
pure def submitLanes(p: LanesPage): LanesPage = { ...p, pending: LanesSaving, error: LanesNoError, saved: false }

pure def canAnswerLanesSave(p: LanesPage): bool = p.pending == LanesSaving
pure def answerLanesSave(p: LanesPage, saveAnswer: LanesSaveAnswer): LanesPage =
  val idle = { ...p, pending: LanesIdle }
  if (saveAnswer == SaveOk) { ...idle, error: LanesNoError, notice: NoStepNotice, saved: true }
  else if (saveAnswer == SavePartialBlocked) { ...idle, error: LanesBlocked, notice: NoStepNotice, saved: true }
  else if (saveAnswer == SaveNotAllowed) { ...idle, error: LanesBlocked, notice: NoStepNotice, saved: false }
  else if (saveAnswer == SaveReview) { ...idle, screen: LanesHeld, error: LanesNoError, notice: NoStepNotice, saved: false }
  else if (saveAnswer == SaveNotMember) { ...idle, screen: LanesNotMember, error: LanesNoError, notice: NoStepNotice, saved: false }
  else if (saveAnswer == SaveSignedOut) lanesSignInAgain(StepSessionEnded, idle)
  else if (saveAnswer == SaveFailed) { ...idle, error: LanesRequestFailed, notice: NoStepNotice, saved: false }
  else { ...idle, notice: StepUnreachable, saved: false }

pure def lanesBusy(p: LanesPage): bool = p.pending != LanesIdle

pure def alwaysSavingOnlyOnEdit(p: LanesPage): bool = p.pending == LanesSaving implies p.screen == LanesEdit

pure def alwaysSavedOnlyOnEdit(p: LanesPage): bool = p.saved implies p.screen == LanesEdit

pure def stepOneLanesRequestAtATime(before: LanesPage, after: LanesPage): bool =
  (after.pending != LanesIdle and after.pending != before.pending) implies before.pending == LanesIdle

pure def stepLanesSavedOnlyAfterAnswer(before: LanesPage, via: str, after: LanesPage): bool =
  (after.saved and not(before.saved)) implies (via == "answerLanesSave" and before.pending == LanesSaving)
```

## Story: Reach every outcome on the lanes page

> As a designer of the lanes page, I want every screen, refusal and error to be reachable, so that the design system gives each one a view.

### A person can save lanes, see blocked domains, be held, sign in again or see each error

The page can reach saved, partial block, blocked, not-member, held, signed-out, Cloud sign-in error, unreachable and request-failed states.

```quint
pure def sometimesLanesSaved(p: LanesPage): bool = p.screen == LanesEdit and p.saved and p.error == LanesNoError
pure def sometimesLanesPartialBlocked(p: LanesPage): bool = p.screen == LanesEdit and p.saved and p.error == LanesBlocked
pure def sometimesLanesNotAllowed(p: LanesPage): bool = p.screen == LanesEdit and not(p.saved) and p.error == LanesBlocked
pure def sometimesLanesNotMember(p: LanesPage): bool = p.screen == LanesNotMember
pure def sometimesLanesHeld(p: LanesPage): bool = p.screen == LanesHeld
pure def sometimesLanesSessionEnded(p: LanesPage): bool = p.screen == LanesSignIn and p.notice == StepSessionEnded
pure def sometimesLanesRequestFailed(p: LanesPage): bool = p.screen == LanesEdit and p.error == LanesRequestFailed
pure def sometimesLanesUnreachable(p: LanesPage): bool = p.notice == StepUnreachable
pure def sometimesLanesCloudRefused(p: LanesPage): bool = p.screen == LanesSignIn and p.notice == StepSignInRefused
pure def sometimesLanesCloudExpired(p: LanesPage): bool = p.screen == LanesSignIn and p.notice == StepSignInExpired
pure def sometimesLanesCloudUnavailable(p: LanesPage): bool = p.screen == LanesSignIn and p.notice == StepSignInUnavailable
pure def sometimesLanesLeftForCloud(p: LanesPage): bool = p.screen == LanesSignIn and p.signIn.stage == SignInLeftForCloud
```
