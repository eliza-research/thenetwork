// GENERATED from spec/postingPolicy.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny


/** Story: Publish a job with a clear pay range / A posting has between one and fifty openings (spec/postingPolicy.md) */
export const maxOpenings: number = 50;
/** Story: Publish a job with a clear pay range / Optional employment type and timezone must come from supported sets when supplied (spec/postingPolicy.md) */
export const postingJobTypes: string[] = ["full_time", "part_time", "contract", "internship"];
/** Story: Publish a job with a clear pay range / Optional employment type and timezone must come from supported sets when supplied (spec/postingPolicy.md) */
export const postingTimezones: string[] = ["America/New_York", "America/Chicago", "America/Denver", "America/Los_Angeles", "UTC"];
/** Story: Publish a job with a clear pay range / Official Peon jobs and gigs share three places in each city (spec/postingPolicy.md) */
export const officialRoleLimit: number = 3;

/** Story: Only the manager's own text controls a job posting / Only the member's own text in the thread issues a command (spec/postingPolicy.md) @throws {never} */
//@ pure
export function inboundMayCommand(source: string): boolean {
  return source === "thread";
}

/** Story: Only the manager's own text controls a job posting / Only the member's own text in the thread issues a command (spec/postingPolicy.md) @throws {never} */
//@ pure
export function lawAssistantProfileNeverCommands(source: string): boolean {
  //@ ensures \result === true
  return !inboundMayCommand(source) || source !== "mcp";
}

/** Story: Publish a job with a clear pay range / Job drafts need a title and pay range before read-back (spec/postingPolicy.md) @throws {never} */
//@ pure
export function missingPostingFields(isClose: boolean, hasTitle: boolean, hasPay: boolean): string[] {
  return isClose ? ([] as string[]) : (hasTitle ? (hasPay ? ([] as string[]) : (["pay"] as string[])) : (hasPay ? (["title"] as string[]) : (["title", "pay"] as string[])));
}

/** Story: Publish a job with a clear pay range / A post with a workplace needs a supported area (spec/postingPolicy.md) @throws {never} */
//@ pure
export function postingNeedsArea(isClose: boolean, remote: boolean, hasArea: boolean): boolean {
  return !(isClose || remote || hasArea);
}

/** Story: Publish a job with a clear pay range / A post with a workplace needs a supported area (spec/postingPolicy.md) @throws {never} */
//@ pure
export function lawOnsiteDraftWithoutAreaNeedsAnswer(isClose: boolean, remote: boolean): boolean {
  //@ ensures \result === true
  return postingNeedsArea(isClose, remote, false) === !(isClose || remote);
}

/** Story: Publish a job with a clear pay range / A job needs the employer's role level before publication (spec/postingPolicy.md) @throws {never} */
//@ pure
export function postingNeedsLevel(isClose: boolean, level: number): boolean {
  return !isClose && (level < 1 || level > 5);
}

/** Story: Publish a job with a clear pay range / A job needs the employer's role level before publication (spec/postingPolicy.md) @throws {never} */
//@ pure
export function lawPublishedPostingHasLevel(level: number): boolean {
  //@ ensures \result === true
  return !(!postingNeedsLevel(false, level)) || (level >= 1 && level <= 5);
}

/** Story: Publish a job with a clear pay range / A job needs the employer's role level before publication (spec/postingPolicy.md) @throws {never} */
//@ pure
export function lawCloseDoesNotNeedLevel(level: number): boolean {
  //@ ensures \result === true
  return !postingNeedsLevel(true, level);
}

/** Story: Publish a job with a clear pay range / A posting has between one and fifty openings (spec/postingPolicy.md) @throws {never} */
//@ pure
export function openingsInRange(openings: number): boolean {
  return openings >= 1 && openings <= maxOpenings;
}

/** Story: Publish a job with a clear pay range / A posting has between one and fifty openings (spec/postingPolicy.md) @throws {never} */
//@ pure
export function openingCountNeedsCorrection(isClose: boolean, supplied: boolean, openings: number): boolean {
  return !isClose && supplied && !openingsInRange(openings);
}

/** Story: Publish a job with a clear pay range / A posting has between one and fifty openings (spec/postingPolicy.md) @throws {never} */
//@ pure
export function lawOmittedCountUsesDefault(isClose: boolean, openings: number): boolean {
  //@ ensures \result === true
  return !openingCountNeedsCorrection(isClose, false, openings);
}

/** Story: Publish a job with a clear pay range / A posting has between one and fifty openings (spec/postingPolicy.md) @throws {never} */
//@ pure
export function lawInvalidStatedCountNeedsCorrection(openings: number): boolean {
  //@ ensures \result === true
  return !(!openingsInRange(openings)) || openingCountNeedsCorrection(false, true, openings);
}

/** Story: Publish a job with a clear pay range / The low end of the pay range comes first (spec/postingPolicy.md) @throws {never} */
//@ pure
export function payRangeAllowed(low: number, high: number): boolean {
  return low >= 10 && high >= low && high <= 999;
}

/** Story: Publish a job with a clear pay range / The low end of the pay range comes first (spec/postingPolicy.md) @throws {never} */
//@ pure
export function lawPayRangeIsOrdered(low: number, high: number): boolean {
  //@ ensures \result === true
  return !payRangeAllowed(low, high) || low <= high;
}

/** Story: Publish a job with a clear pay range / Confirm only the posting shown in the read-back (spec/postingPolicy.md) @throws {never} */
//@ pure
export function confirmPosting(ready: boolean, affirmative: boolean, edited: boolean, revisionMatches: boolean): boolean {
  return ready && affirmative && !edited && revisionMatches;
}

/** Story: Publish a job with a clear pay range / Confirm only the posting shown in the read-back (spec/postingPolicy.md) @throws {never} */
//@ pure
export function lawEditedPostingNeedsReadback(ready: boolean, affirmative: boolean, revisionMatches: boolean): boolean {
  //@ ensures \result === true
  return !confirmPosting(ready, affirmative, true, revisionMatches);
}

/** Story: Publish a job with a clear pay range / Confirm only the posting shown in the read-back (spec/postingPolicy.md) @throws {never} */
//@ pure
export function lawStalePostingCannotBeConfirmed(ready: boolean, affirmative: boolean, edited: boolean): boolean {
  //@ ensures \result === true
  return !confirmPosting(ready, affirmative, edited, false);
}

/** Story: Publish a job with a clear pay range / A stale yes never reopens or overwrites a posting that staff changed or closed (spec/postingPolicy.md) @throws {never} */
//@ pure
export function postingDraftCurrent(readsSavedPosting: boolean, storedExists: boolean, storedOpen: boolean, storedUnchanged: boolean, isClose: boolean): boolean {
  return readsSavedPosting ? storedExists && storedOpen && storedUnchanged : !storedExists && !isClose;
}

/** Story: Publish a job with a clear pay range / A stale yes never reopens or overwrites a posting that staff changed or closed (spec/postingPolicy.md) @throws {never} */
//@ pure
export function lawClosedPostingIsNeverCurrent(readsSavedPosting: boolean, storedUnchanged: boolean, isClose: boolean): boolean {
  //@ ensures \result === true
  return !postingDraftCurrent(readsSavedPosting, true, false, storedUnchanged, isClose);
}

/** Story: Publish a job with a clear pay range / A stale yes never reopens or overwrites a posting that staff changed or closed (spec/postingPolicy.md) @throws {never} */
//@ pure
export function lawChangedPostingIsNeverCurrent(readsSavedPosting: boolean, storedOpen: boolean, isClose: boolean): boolean {
  //@ ensures \result === true
  return !postingDraftCurrent(readsSavedPosting, true, storedOpen, false, isClose);
}

/** Story: Publish a job with a clear pay range / A stale yes never reopens or overwrites a posting that staff changed or closed (spec/postingPolicy.md) @throws {never} */
//@ pure
export function lawNewDraftNeverOverwrites(storedOpen: boolean, storedUnchanged: boolean, isClose: boolean): boolean {
  //@ ensures \result === true
  return !postingDraftCurrent(false, true, storedOpen, storedUnchanged, isClose);
}

/** Story: Publish a job with a clear pay range / Optional employment type and timezone must come from supported sets when supplied (spec/postingPolicy.md) @throws {never} */
//@ pure
export function postingJobTypeAllowed(supplied: boolean, jobType: string): boolean {
  return !supplied || postingJobTypes.includes(jobType);
}

/** Story: Publish a job with a clear pay range / Optional employment type and timezone must come from supported sets when supplied (spec/postingPolicy.md) @throws {never} */
//@ pure
export function postingTimezoneAllowed(supplied: boolean, timezone: string): boolean {
  return !supplied || postingTimezones.includes(timezone);
}

/** Story: Publish a job with a clear pay range / Optional employment type and timezone must come from supported sets when supplied (spec/postingPolicy.md) @throws {never} */
//@ pure
export function lawOmittedJobTypeAllowed(jobType: string): boolean {
  //@ ensures \result === true
  return postingJobTypeAllowed(false, jobType);
}

/** Story: Publish a job with a clear pay range / Optional employment type and timezone must come from supported sets when supplied (spec/postingPolicy.md) @throws {never} */
//@ pure
export function lawOmittedTimezoneAllowed(timezone: string): boolean {
  //@ ensures \result === true
  return postingTimezoneAllowed(false, timezone);
}

/** Story: Publish a job with a clear pay range / Official Peon jobs and gigs share three places in each city (spec/postingPolicy.md) @throws {never} */
//@ pure
export function officialRoleAllowed(otherActive: number): boolean {
  return otherActive >= 0 && otherActive < officialRoleLimit;
}

/** Story: Publish a job with a clear pay range / Official Peon jobs and gigs share three places in each city (spec/postingPolicy.md) @throws {never} */
//@ pure
export function lawNoFourthOfficialRole(otherActive: number): boolean {
  //@ ensures \result === true
  return !officialRoleAllowed(otherActive) || exact_postingPolicy(otherActive + 1) <= 3;
}

/** Story: Publish a job with a clear pay range / Official Peon jobs and gigs share three places in each city (spec/postingPolicy.md) @throws {never} */
//@ pure
export function lawEveryAvailableOfficialPlace(otherActive: number): boolean {
  //@ ensures \result === true
  return !(otherActive >= 0 && otherActive <= 2) || officialRoleAllowed(otherActive);
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_postingPolicy(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError(`an integer result is ${n}, beyond 2^53, where TypeScript cannot hold it exactly`);
  return n === 0 ? 0 : n;
}
