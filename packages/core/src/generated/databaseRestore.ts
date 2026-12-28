// GENERATED from spec/databaseRestore.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Check a backup by restoring it into a new database / The target must be a valid scratch database name (spec/databaseRestore.md) */
export type RestorePhase = "Starting" | "ReadingManifest" | "CheckingSource" | "CheckingTarget" | "CreatingTarget" | "RestoringDump" | "CheckingCounts" | "ReplayingPrivacy" | "Finished" | "Refused";
/** Story: Check a backup by restoring it into a new database / The target must be a valid scratch database name (spec/databaseRestore.md) */
export type RestoreReason = "NoneYet" | "InvalidTarget" | "UnknownManifest" | "OwnDatabase" | "RolesOnSource" | "NeedsDecryption" | "TargetExists" | "NeedsReplaySource";
/** Story: Check a backup by restoring it into a new database / The target must be a valid scratch database name (spec/databaseRestore.md) */
export interface Restore { phase: RestorePhase; reason: RestoreReason; runRoles: boolean; keepPrivileges: boolean; countsAgree: boolean; replayPrivacy: boolean; privacyReplayed: boolean }
/** Story: Check a backup by restoring it into a new database / Manifest admission refuses source writes and unavailable dump files (spec/databaseRestore.md) */
export interface ManifestFacts { sourceKnown: boolean; sameServer: boolean; ownDatabase: boolean; rolesRequested: boolean; encrypted: boolean; dumpPresent: boolean; keepPrivileges: boolean; replaySource: boolean; sourceLost: boolean }
/** Story: Carry privacy changes made after the backup into the restored database / The backend runs the queued replay at start, and each item by one runner until it holds (spec/databaseRestore.md) */
export type ReplayOutcome = "ReplayApplied" | "ReplayAlreadyApplied" | "ReplayTargetHeld" | "ReplayTargetWithoutPhone" | "ReplayRefused" | "ReplayOperationFailed";
/** Story: Do not send a text again after a restore / A restored text that is not settled takes the source's outcome, or ends (spec/databaseRestore.md) */
export type RestoredText = "KeepRestoredText" | "TakeSourceText" | "EndRestoredText";
/** Story: Do not send a text again after a restore / A restored text that is not settled takes the source's outcome, or ends (spec/databaseRestore.md) */
export type RestoredTextStatus = "SettledText" | "WaitingText" | "ParkedText" | "InDoubtText";
/** Story: Carry privacy changes made after the backup into the restored database / The backend runs the queued replay at start, and each item by one runner until it holds (spec/databaseRestore.md) */
export type ReplayItemDoneReplayOutcome = Extract<ReplayOutcome, "ReplayApplied" | "ReplayAlreadyApplied">;

/** One variant per transition in the spec. */
export type Event =
  | { type: "checkName"; name: string; validName: boolean }
  | { type: "checkVersion"; versionOne: boolean }
  | { type: "checkManifest"; manifest: ManifestFacts }
  | { type: "checkTarget"; targetExists: boolean }
  | { type: "recordCreation" }
  | { type: "recordDump" }
  | { type: "recordCounts"; countsAgree: boolean }
  | { type: "recordPrivacyReplay" };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/databaseRestore.md","transitions":{"checkName":"Story: Check a backup by restoring it into a new database / The target must be a valid scratch database name","checkVersion":"Story: Check a backup by restoring it into a new database / Manifest admission refuses source writes and unavailable dump files","checkManifest":"Story: Check a backup by restoring it into a new database / Manifest admission refuses source writes and unavailable dump files","checkTarget":"Story: Check a backup by restoring it into a new database / Create the database before restoring and compare counts after the dump","recordCreation":"Story: Check a backup by restoring it into a new database / Create the database before restoring and compare counts after the dump","recordDump":"Story: Check a backup by restoring it into a new database / Create the database before restoring and compare counts after the dump","recordCounts":"Story: Check a backup by restoring it into a new database / Create the database before restoring and compare counts after the dump","recordPrivacyReplay":"Story: Check a backup by restoring it into a new database / Create the database before restoring and compare counts after the dump"},"guards":{"checkName":"Story: Check a backup by restoring it into a new database / The target must be a valid scratch database name","checkVersion":"Story: Check a backup by restoring it into a new database / Manifest admission refuses source writes and unavailable dump files","checkManifest":"Story: Check a backup by restoring it into a new database / Manifest admission refuses source writes and unavailable dump files","checkTarget":"Story: Check a backup by restoring it into a new database / Create the database before restoring and compare counts after the dump","recordCreation":"Story: Check a backup by restoring it into a new database / Create the database before restoring and compare counts after the dump","recordDump":"Story: Check a backup by restoring it into a new database / Create the database before restoring and compare counts after the dump","recordCounts":"Story: Check a backup by restoring it into a new database / Create the database before restoring and compare counts after the dump","recordPrivacyReplay":"Story: Check a backup by restoring it into a new database / Create the database before restoring and compare counts after the dump"},"schemas":{"RestorePhase":"Story: Check a backup by restoring it into a new database / The target must be a valid scratch database name","RestoreReason":"Story: Check a backup by restoring it into a new database / The target must be a valid scratch database name","Restore":"Story: Check a backup by restoring it into a new database / The target must be a valid scratch database name","ManifestFacts":"Story: Check a backup by restoring it into a new database / Manifest admission refuses source writes and unavailable dump files","ReplayOutcome":"Story: Carry privacy changes made after the backup into the restored database / The backend runs the queued replay at start, and each item by one runner until it holds","RestoredText":"Story: Do not send a text again after a restore / A restored text that is not settled takes the source's outcome, or ends","RestoredTextStatus":"Story: Do not send a text again after a restore / A restored text that is not settled takes the source's outcome, or ends","ReplayItemDoneReplayOutcome":"Story: Carry privacy changes made after the backup into the restored database / The backend runs the queued replay at start, and each item by one runner until it holds"}};

/** Story: Check a backup by restoring it into a new database / The target must be a valid scratch database name (spec/databaseRestore.md) */
export const initial: Restore = { phase: "Starting", reason: "NoneYet", runRoles: false, keepPrivileges: false, countsAgree: false, replayPrivacy: false, privacyReplayed: false };
/** Story: Check a backup by restoring it into a new database / The target must be a valid scratch database name (spec/databaseRestore.md) */
export const liveNames: string[] = ["railway", "network", "postgres", "template0", "template1"];
/** Story: Carry privacy changes made after the backup into the restored database / The backend runs the queued replay at start, and each item by one runner until it holds (spec/databaseRestore.md) */
export const replayKindOrder: string[] = ["erase", "leave", "stop", "ban"];
/** Story: Carry privacy changes made after the backup into the restored database / The backend runs the queued replay at start, and each item by one runner until it holds (spec/databaseRestore.md) */
export const replayOperationFailureOutcome: string = "refused:operation_failed";

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: Restore): boolean {
  return alwaysReplayRequestedBeforeFinish(current);
}

/** Story: Check a backup by restoring it into a new database / The target must be a valid scratch database name (spec/databaseRestore.md) @throws {never} */
//@ pure
export function canCheckName(restore: Restore): boolean {
  return restore.phase === "Starting";
}

/** Story: Check a backup by restoring it into a new database / The target must be a valid scratch database name (spec/databaseRestore.md) @throws {never} */
//@ pure
export function checkName(restore: Restore, name: string, validName: boolean): Restore {
  //@ ensures (inv(restore) && canCheckName(restore)) ==> alwaysReplayRequestedBeforeFinish(\result)
  //@ ensures (inv(restore) && canCheckName(restore)) ==> stepCountsFollowRestore(restore, "checkName", \result)
  return validName && !liveNames.includes(name) ? ({ ...restore, phase: "ReadingManifest" } as Restore) : ({ ...restore, phase: "Refused", reason: "InvalidTarget" } as Restore);
}

/** Story: Check a backup by restoring it into a new database / Manifest admission refuses source writes and unavailable dump files (spec/databaseRestore.md) @throws {never} */
//@ pure
export function canCheckVersion(restore: Restore): boolean {
  return restore.phase === "ReadingManifest";
}

/** Story: Check a backup by restoring it into a new database / Manifest admission refuses source writes and unavailable dump files (spec/databaseRestore.md) @throws {never} */
//@ pure
export function checkVersion(restore: Restore, versionOne: boolean): Restore {
  //@ ensures (inv(restore) && canCheckVersion(restore)) ==> alwaysReplayRequestedBeforeFinish(\result)
  //@ ensures (inv(restore) && canCheckVersion(restore)) ==> stepCountsFollowRestore(restore, "checkVersion", \result)
  return versionOne ? ({ ...restore, phase: "CheckingSource" } as Restore) : ({ ...restore, phase: "Refused", reason: "UnknownManifest" } as Restore);
}

/** Story: Check a backup by restoring it into a new database / Manifest admission refuses source writes and unavailable dump files (spec/databaseRestore.md) @throws {never} */
//@ pure
export function canCheckManifest(restore: Restore): boolean {
  return restore.phase === "CheckingSource";
}

/** Story: Check a backup by restoring it into a new database / Manifest admission refuses source writes and unavailable dump files (spec/databaseRestore.md) @throws {never} */
//@ pure
export function checkManifest(restore: Restore, manifest: ManifestFacts): Restore {
  //@ ensures (inv(restore) && canCheckManifest(restore)) ==> alwaysReplayRequestedBeforeFinish(\result)
  //@ ensures (inv(restore) && canCheckManifest(restore)) ==> stepCountsFollowRestore(restore, "checkManifest", \result)
  const local_0 = !manifest.sourceKnown || manifest.sameServer;
  return local_0 && manifest.ownDatabase ? ({ ...restore, phase: "Refused", reason: "OwnDatabase" } as Restore) : (local_0 && manifest.rolesRequested ? ({ ...restore, phase: "Refused", reason: "RolesOnSource" } as Restore) : (manifest.encrypted && !manifest.dumpPresent ? ({ ...restore, phase: "Refused", reason: "NeedsDecryption" } as Restore) : (manifest.keepPrivileges && !(manifest.replaySource || manifest.sourceLost) ? ({ ...restore, phase: "Refused", reason: "NeedsReplaySource" } as Restore) : ({ ...restore, phase: "CheckingTarget", runRoles: manifest.rolesRequested, keepPrivileges: manifest.keepPrivileges, replayPrivacy: manifest.replaySource } as Restore))));
}

/** Story: Check a backup by restoring it into a new database / Manifest admission refuses source writes and unavailable dump files (spec/databaseRestore.md) @throws {never} */
//@ pure
export function shouldApplyRoles(restore: Restore, rolesPresent: boolean): boolean {
  return restore.phase === "RestoringDump" && restore.runRoles && rolesPresent;
}

/** Story: Check a backup by restoring it into a new database / Manifest admission refuses source writes and unavailable dump files (spec/databaseRestore.md) @throws {never} */
//@ pure
export function lawRolesRequireKnownOtherServer(manifest: ManifestFacts): boolean {
  //@ ensures \result === true
  return !checkManifest(({ ...initial, phase: "CheckingSource" } as Restore), manifest).runRoles || (manifest.sourceKnown && !manifest.sameServer);
}

/** Story: Check a backup by restoring it into a new database / Manifest admission refuses source writes and unavailable dump files (spec/databaseRestore.md) @throws {never} */
//@ pure
export function lawRecoveryDecidesPrivacyReplay(manifest: ManifestFacts): boolean {
  //@ ensures \result === true
  return !(manifest.keepPrivileges && checkManifest(({ ...initial, phase: "CheckingSource" } as Restore), manifest).phase === "CheckingTarget") || (manifest.replaySource || manifest.sourceLost);
}

/** Story: Check a backup by restoring it into a new database / Create the database before restoring and compare counts after the dump (spec/databaseRestore.md) @throws {never} */
//@ pure
export function canCheckTarget(restore: Restore): boolean {
  return restore.phase === "CheckingTarget";
}

/** Story: Check a backup by restoring it into a new database / Create the database before restoring and compare counts after the dump (spec/databaseRestore.md) @throws {never} */
//@ pure
export function checkTarget(restore: Restore, targetExists: boolean): Restore {
  //@ ensures (inv(restore) && canCheckTarget(restore)) ==> alwaysReplayRequestedBeforeFinish(\result)
  //@ ensures (inv(restore) && canCheckTarget(restore)) ==> stepCountsFollowRestore(restore, "checkTarget", \result)
  return targetExists ? ({ ...restore, phase: "Refused", reason: "TargetExists" } as Restore) : ({ ...restore, phase: "CreatingTarget" } as Restore);
}

/** Story: Check a backup by restoring it into a new database / Create the database before restoring and compare counts after the dump (spec/databaseRestore.md) @throws {never} */
//@ pure
export function canRecordCreation(restore: Restore): boolean {
  return restore.phase === "CreatingTarget";
}

/** Story: Check a backup by restoring it into a new database / Create the database before restoring and compare counts after the dump (spec/databaseRestore.md) @throws {never} */
//@ pure
export function recordCreation(restore: Restore): Restore {
  //@ ensures (inv(restore) && canRecordCreation(restore)) ==> alwaysReplayRequestedBeforeFinish(\result)
  //@ ensures (inv(restore) && canRecordCreation(restore)) ==> stepCountsFollowRestore(restore, "recordCreation", \result)
  return { ...restore, phase: "RestoringDump" };
}

/** Story: Check a backup by restoring it into a new database / Create the database before restoring and compare counts after the dump (spec/databaseRestore.md) @throws {never} */
//@ pure
export function canRecordDump(restore: Restore): boolean {
  return restore.phase === "RestoringDump";
}

/** Story: Check a backup by restoring it into a new database / Create the database before restoring and compare counts after the dump (spec/databaseRestore.md) @throws {never} */
//@ pure
export function recordDump(restore: Restore): Restore {
  //@ ensures (inv(restore) && canRecordDump(restore)) ==> alwaysReplayRequestedBeforeFinish(\result)
  //@ ensures (inv(restore) && canRecordDump(restore)) ==> stepCountsFollowRestore(restore, "recordDump", \result)
  return { ...restore, phase: "CheckingCounts" };
}

/** Story: Check a backup by restoring it into a new database / Create the database before restoring and compare counts after the dump (spec/databaseRestore.md) @throws {never} */
//@ pure
export function canRecordCounts(restore: Restore): boolean {
  return restore.phase === "CheckingCounts";
}

/** Story: Check a backup by restoring it into a new database / Create the database before restoring and compare counts after the dump (spec/databaseRestore.md) @throws {never} */
//@ pure
export function recordCounts(restore: Restore, countsAgree: boolean): Restore {
  //@ ensures (inv(restore) && canRecordCounts(restore)) ==> alwaysReplayRequestedBeforeFinish(\result)
  //@ ensures (inv(restore) && canRecordCounts(restore)) ==> stepCountsFollowRestore(restore, "recordCounts", \result)
  return { ...restore, phase: restore.replayPrivacy ? "ReplayingPrivacy" : "Finished", countsAgree: countsAgree };
}

/** Story: Check a backup by restoring it into a new database / Create the database before restoring and compare counts after the dump (spec/databaseRestore.md) @throws {never} */
//@ pure
export function canRecordPrivacyReplay(restore: Restore): boolean {
  return restore.phase === "ReplayingPrivacy";
}

/** Story: Check a backup by restoring it into a new database / Create the database before restoring and compare counts after the dump (spec/databaseRestore.md) @throws {never} */
//@ pure
export function recordPrivacyReplay(restore: Restore): Restore {
  //@ ensures (inv(restore) && canRecordPrivacyReplay(restore)) ==> alwaysReplayRequestedBeforeFinish(\result)
  //@ ensures (inv(restore) && canRecordPrivacyReplay(restore)) ==> stepCountsFollowRestore(restore, "recordPrivacyReplay", \result)
  return { ...restore, phase: "Finished", privacyReplayed: true };
}

/** Story: Check a backup by restoring it into a new database / Create the database before restoring and compare counts after the dump (spec/databaseRestore.md) @throws {never} */
//@ pure
export function stepCountsFollowRestore(before: Restore, via: string, after: Restore): boolean {
  return !(after.phase === "Finished") || ((via === "recordCounts" && before.phase === "CheckingCounts") || (via === "recordPrivacyReplay" && before.phase === "ReplayingPrivacy"));
}

/** Story: Check a backup by restoring it into a new database / Create the database before restoring and compare counts after the dump (spec/databaseRestore.md) @throws {never} */
//@ pure
export function alwaysReplayRequestedBeforeFinish(restore: Restore): boolean {
  return !(restore.phase === "Finished" && restore.replayPrivacy) || restore.privacyReplayed;
}

/** Story: Check a backup by restoring it into a new database / Create the database before restoring and compare counts after the dump (spec/databaseRestore.md) @throws {never} */
//@ pure
export function sometimesFinishes(restore: Restore): boolean {
  return restore.phase === "Finished" && restore.countsAgree;
}

/** Story: Check a backup by restoring it into a new database / Create the database before restoring and compare counts after the dump (spec/databaseRestore.md) @throws {never} */
//@ pure
export function sometimesFinishesAfterReplay(restore: Restore): boolean {
  return restore.phase === "Finished" && restore.privacyReplayed;
}

/** Story: Carry privacy changes made after the backup into the restored database / A managed point-in-time restore reads privacy changes from the original service (spec/databaseRestore.md) @throws {never} */
//@ pure
export function managedForkMatchesManifest(endpointMatches: boolean, systemIdMatches: boolean): boolean {
  return endpointMatches && systemIdMatches;
}

/** Story: Carry privacy changes made after the backup into the restored database / A managed point-in-time restore reads privacy changes from the original service (spec/databaseRestore.md) @throws {never} */
//@ pure
export function managedReplayUsesOriginalReader(usesForkEndpoint: boolean, usesForkPostmaster: boolean): boolean {
  return !(usesForkEndpoint || usesForkPostmaster);
}

/** Story: Carry privacy changes made after the backup into the restored database / A managed point-in-time restore reads privacy changes from the original service (spec/databaseRestore.md) @throws {never} */
//@ pure
export function lawManagedReplayRequiresSeparateReader(usesForkEndpoint: boolean, usesForkPostmaster: boolean): boolean {
  //@ ensures \result === true
  return !managedReplayUsesOriginalReader(usesForkEndpoint, usesForkPostmaster) || (!usesForkEndpoint && !usesForkPostmaster);
}

/** Story: Carry privacy changes made after the backup into the restored database / A source row that the restored database lacks is replayed (spec/databaseRestore.md) @throws {never} */
//@ pure
export function replaysSourceRow(inRestored: boolean): boolean {
  return !inRestored;
}

/** Story: Carry privacy changes made after the backup into the restored database / A source row that the restored database lacks is replayed (spec/databaseRestore.md) @throws {never} */
//@ pure
export function lawReplayCopiesOnlyMissingRows(inRestored: boolean): boolean {
  //@ ensures \result === true
  return !replaysSourceRow(inRestored) || !inRestored;
}

/** Story: Carry privacy changes made after the backup into the restored database / A permanent prospect suppression survives a restore (spec/databaseRestore.md) @throws {never} */
//@ pure
export function replaysPermanentProspectSuppression(sourcePermanent: boolean, restoredPermanent: boolean, phoneHashChanged: boolean): boolean {
  return sourcePermanent && (!restoredPermanent || phoneHashChanged);
}

/** Story: Carry privacy changes made after the backup into the restored database / A permanent prospect suppression survives a restore (spec/databaseRestore.md) @throws {never} */
//@ pure
export function lawReplayLeavesUnchangedPermanentProspectSuppression(restoredPermanent: boolean): boolean {
  //@ ensures \result === true
  return !restoredPermanent || !replaysPermanentProspectSuppression(true, restoredPermanent, false);
}

/** Story: Carry privacy changes made after the backup into the restored database / A permanent prospect suppression survives a restore (spec/databaseRestore.md) @throws {never} */
//@ pure
export function lawReplayExcludesTemporaryProspectSuppression(restoredPermanent: boolean, phoneHashChanged: boolean): boolean {
  //@ ensures \result === true
  return !replaysPermanentProspectSuppression(false, restoredPermanent, phoneHashChanged);
}

/** Story: Carry privacy changes made after the backup into the restored database / An erasure after the backup is replayed (spec/databaseRestore.md) @throws {never} */
//@ pure
export function replaysErasure(erasedAfterBackup: boolean, restoredErased: boolean): boolean {
  return erasedAfterBackup && !restoredErased;
}

/** Story: Carry privacy changes made after the backup into the restored database / An erasure after the backup is replayed (spec/databaseRestore.md) @throws {never} */
//@ pure
export function lawErasedPersonDoesNotStayLive(erasedAfterBackup: boolean, restoredErased: boolean): boolean {
  //@ ensures \result === true
  return !erasedAfterBackup || (restoredErased || replaysErasure(erasedAfterBackup, restoredErased));
}

/** Story: Carry privacy changes made after the backup into the restored database / An erasure after the backup is replayed (spec/databaseRestore.md) @throws {never} */
//@ pure
export function lawNoErasureNoReplay(restoredErased: boolean): boolean {
  //@ ensures \result === true
  return !replaysErasure(false, restoredErased);
}

/** Story: Carry privacy changes made after the backup into the restored database / A leave after the backup is replayed (spec/databaseRestore.md) @throws {never} */
//@ pure
export function replaysLeave(restoredLive: boolean, sourceHasMembership: boolean, sourceLive: boolean, sameMember: boolean): boolean {
  return restoredLive && sourceHasMembership && !(sourceLive && sameMember);
}

/** Story: Carry privacy changes made after the backup into the restored database / A leave after the backup is replayed (spec/databaseRestore.md) @throws {never} */
//@ pure
export function lawUnchangedMembershipStays(restoredLive: boolean): boolean {
  //@ ensures \result === true
  return !replaysLeave(restoredLive, true, true, true);
}

/** Story: Carry privacy changes made after the backup into the restored database / A leave after the backup is replayed (spec/databaseRestore.md) @throws {never} */
//@ pure
export function lawRemovedMembershipLeavesAgain(sameMember: boolean): boolean {
  //@ ensures \result === true
  return replaysLeave(true, true, false, sameMember);
}

/** Story: Carry privacy changes made after the backup into the restored database / A STOP after the backup is replayed on each membership it still covers (spec/databaseRestore.md) @throws {never} */
//@ pure
export function replaysStop(copiedOptOut: boolean, inScope: boolean, membershipLive: boolean, stillOptedOut: boolean): boolean {
  return copiedOptOut && inScope && membershipLive && stillOptedOut;
}

/** Story: Carry privacy changes made after the backup into the restored database / A STOP after the backup is replayed on each membership it still covers (spec/databaseRestore.md) @throws {never} */
//@ pure
export function lawLaterStartIsKept(copiedOptOut: boolean, inScope: boolean, membershipLive: boolean): boolean {
  //@ ensures \result === true
  return !replaysStop(copiedOptOut, inScope, membershipLive, false);
}

/** Story: Carry privacy changes made after the backup into the restored database / A STOP after the backup is replayed on each membership it still covers (spec/databaseRestore.md) @throws {never} */
//@ pure
export function lawStoppedMembershipStops(membershipLive: boolean): boolean {
  //@ ensures \result === true
  return !membershipLive || replaysStop(true, true, membershipLive, true);
}

/** Story: Carry privacy changes made after the backup into the restored database / A STOP after the backup is replayed on each membership it still covers (spec/databaseRestore.md) @throws {never} */
//@ pure
export function lawStopOutsideScopeStays(stillOptedOut: boolean): boolean {
  //@ ensures \result === true
  return !replaysStop(true, false, true, stillOptedOut);
}

/** Story: Carry privacy changes made after the backup into the restored database / The backend runs a queued erasure or leave only after the connector hooks are registered (spec/databaseRestore.md) @throws {never} */
//@ pure
export function replayStartAllowed(openForgetItem: boolean, connectorSchema: boolean, connectorHooks: boolean): boolean {
  return !(openForgetItem && connectorSchema && !connectorHooks);
}

/** Story: Carry privacy changes made after the backup into the restored database / The backend runs a queued erasure or leave only after the connector hooks are registered (spec/databaseRestore.md) @throws {never} */
//@ pure
export function lawForgetReplayNeedsConnectorHooks(openForgetItem: boolean, connectorHooks: boolean): boolean {
  //@ ensures \result === true
  return !(openForgetItem && !connectorHooks) || !replayStartAllowed(openForgetItem, true, connectorHooks);
}

/** Story: Carry privacy changes made after the backup into the restored database / The backend runs a queued erasure or leave only after the connector hooks are registered (spec/databaseRestore.md) @throws {never} */
//@ pure
export function lawNoConnectorSchemaNoWait(openForgetItem: boolean, connectorHooks: boolean): boolean {
  //@ ensures \result === true
  return replayStartAllowed(openForgetItem, false, connectorHooks);
}

/** Story: Carry privacy changes made after the backup into the restored database / The backend runs the queued replay at start, and each item by one runner until it holds (spec/databaseRestore.md) @throws {never} */
//@ pure
export function replayClaims(done: boolean, activeClaim: boolean, earlierOpen: boolean): boolean {
  return !done && !activeClaim && !earlierOpen;
}

/** Story: Carry privacy changes made after the backup into the restored database / The backend runs the queued replay at start, and each item by one runner until it holds (spec/databaseRestore.md) @throws {never} */
//@ pure
export function replayCanRecordResult(done: boolean, exactClaim: boolean): boolean {
  return !done && exactClaim;
}

/** Story: Carry privacy changes made after the backup into the restored database / The backend runs the queued replay at start, and each item by one runner until it holds (spec/databaseRestore.md) @throws {never} */
//@ pure
export function replayItemDone(result: ReplayOutcome): boolean {
  return result === "ReplayApplied" || result === "ReplayAlreadyApplied";
}

/** Story: Carry privacy changes made after the backup into the restored database / The backend runs the queued replay at start, and each item by one runner until it holds (spec/databaseRestore.md) @throws {never} */
//@ pure
export function replayKeepsOperationFailure(previous: string, result: ReplayOutcome): boolean {
  return previous === replayOperationFailureOutcome && !replayItemDone(result);
}

/** Story: Carry privacy changes made after the backup into the restored database / The backend runs the queued replay at start, and each item by one runner until it holds (spec/databaseRestore.md) @throws {never} */
//@ pure
export function replayReadyAfterBatch(unexpectedOpen: boolean, unresolvedClaim: boolean): boolean {
  return !(unexpectedOpen || unresolvedClaim);
}

/** Story: Carry privacy changes made after the backup into the restored database / The backend runs the queued replay at start, and each item by one runner until it holds (spec/databaseRestore.md) @throws {never} */
//@ pure
export function lawOneRunnerPerItem(done: boolean, earlierOpen: boolean): boolean {
  //@ ensures \result === true
  return !replayClaims(done, true, earlierOpen);
}

/** Story: Carry privacy changes made after the backup into the restored database / The backend runs the queued replay at start, and each item by one runner until it holds (spec/databaseRestore.md) @throws {never} */
//@ pure
export function lawDoneItemRunsOnce(activeClaim: boolean, earlierOpen: boolean): boolean {
  //@ ensures \result === true
  return !replayClaims(true, activeClaim, earlierOpen);
}

/** Story: Carry privacy changes made after the backup into the restored database / The backend runs the queued replay at start, and each item by one runner until it holds (spec/databaseRestore.md) @throws {never} */
//@ pure
export function lawAnEarlierOpenItemPreventsClaim(done: boolean, activeClaim: boolean): boolean {
  //@ ensures \result === true
  return !replayClaims(done, activeClaim, true);
}

/** Story: Carry privacy changes made after the backup into the restored database / The backend runs the queued replay at start, and each item by one runner until it holds (spec/databaseRestore.md) @throws {never} */
//@ pure
export function lawOldClaimCannotRecord(done: boolean): boolean {
  //@ ensures \result === true
  return !replayCanRecordResult(done, false);
}

/** Story: Carry privacy changes made after the backup into the restored database / The backend runs the queued replay at start, and each item by one runner until it holds (spec/databaseRestore.md) @throws {never} */
//@ pure
export function lawSkippedItemStaysOpen(result: ReplayOutcome): boolean {
  //@ ensures \result === true
  return !(result === "ReplayTargetHeld" || result === "ReplayTargetWithoutPhone" || result === "ReplayRefused" || result === "ReplayOperationFailed") || !replayItemDone(result);
}

/** Story: Carry privacy changes made after the backup into the restored database / The backend runs the queued replay at start, and each item by one runner until it holds (spec/databaseRestore.md) @throws {never} */
//@ pure
export function lawFailureStaysUntilDone(result: ReplayOutcome): boolean {
  //@ ensures \result === true
  return replayKeepsOperationFailure(replayOperationFailureOutcome, result) === !replayItemDone(result);
}

/** Story: Carry privacy changes made after the backup into the restored database / The backend runs the queued replay at start, and each item by one runner until it holds (spec/databaseRestore.md) @throws {never} */
//@ pure
export function lawAnOpenFailureBlocksReadiness(unresolvedClaim: boolean): boolean {
  //@ ensures \result === true
  return !replayReadyAfterBatch(true, unresolvedClaim);
}

/** Story: Carry privacy changes made after the backup into the restored database / The backend runs the queued replay at start, and each item by one runner until it holds (spec/databaseRestore.md) @throws {never} */
//@ pure
export function lawAnUnresolvedClaimBlocksReadiness(unexpectedOpen: boolean): boolean {
  //@ ensures \result === true
  return !replayReadyAfterBatch(unexpectedOpen, true);
}

/** Story: Carry privacy changes made after the backup into the restored database / The backend runs the queued replay at start, and each item by one runner until it holds (spec/databaseRestore.md) @throws {never} */
//@ pure
export function lawOrdinaryOpenRefusalsCanStart(result: ReplayOutcome): boolean {
  //@ ensures \result === true
  return !(result === "ReplayTargetHeld" || result === "ReplayTargetWithoutPhone" || result === "ReplayRefused") || replayReadyAfterBatch(false, false);
}

/** Story: Do not send a text again after a restore / A restored text that is not settled takes the source's outcome, or ends (spec/databaseRestore.md) @throws {never} */
//@ pure
export function restoredText(status: RestoredTextStatus, sourceRead: boolean, sourceHasText: boolean): RestoredText {
  return status === "SettledText" ? "KeepRestoredText" : (sourceRead && sourceHasText ? "TakeSourceText" : (status === "InDoubtText" ? "KeepRestoredText" : "EndRestoredText"));
}

/** Story: Do not send a text again after a restore / A restored text that is not settled takes the source's outcome, or ends (spec/databaseRestore.md) @throws {never} */
//@ pure
export function lawWaitingTextNeverStaysAsRestored(sourceRead: boolean, sourceHasText: boolean): boolean {
  //@ ensures \result === true
  return restoredText("WaitingText", sourceRead, sourceHasText) !== "KeepRestoredText" && restoredText("ParkedText", sourceRead, sourceHasText) !== "KeepRestoredText";
}

/** Story: Do not send a text again after a restore / A restored text that is not settled takes the source's outcome, or ends (spec/databaseRestore.md) @throws {never} */
//@ pure
export function lawLostSourceEndsWaitingText(sourceHasText: boolean): boolean {
  //@ ensures \result === true
  return restoredText("WaitingText", false, sourceHasText) === "EndRestoredText" && restoredText("ParkedText", false, sourceHasText) === "EndRestoredText";
}

/** Story: Do not send a text again after a restore / A restored text that is not settled takes the source's outcome, or ends (spec/databaseRestore.md) @throws {never} */
//@ pure
export function lawSettledTextKeepsItsState(sourceRead: boolean, sourceHasText: boolean): boolean {
  //@ ensures \result === true
  return restoredText("SettledText", sourceRead, sourceHasText) === "KeepRestoredText";
}

/** Story: Do not send a text again after a restore / A restored text that is not settled takes the source's outcome, or ends (spec/databaseRestore.md) @throws {never} */
//@ pure
export function lawSourceOutcomeWins(status: RestoredTextStatus): boolean {
  //@ ensures \result === true
  return !(status !== "SettledText") || restoredText(status, true, true) === "TakeSourceText";
}

/** Story: Do not send a text again after a restore / A restored text that is not settled takes the source's outcome, or ends (spec/databaseRestore.md) @throws {never} */
//@ pure
export function lawInDoubtTextNeverEnds(sourceRead: boolean, sourceHasText: boolean): boolean {
  //@ ensures \result === true
  return restoredText("InDoubtText", sourceRead, sourceHasText) !== "EndRestoredText";
}

function adapter_field_databaseRestore(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: Restore, event: Event): boolean {
  if (event.type === "checkName") return canCheckName(current);
  if (event.type === "checkVersion") return canCheckVersion(current);
  if (event.type === "checkManifest") return canCheckManifest(current);
  if (event.type === "checkTarget") return canCheckTarget(current);
  if (event.type === "recordCreation") return canRecordCreation(current);
  if (event.type === "recordDump") return canRecordDump(current);
  if (event.type === "recordCounts") return canRecordCounts(current);
  if (event.type === "recordPrivacyReplay") return canRecordPrivacyReplay(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: Restore, event: Event): Restore {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "checkName") return canCheckName(current) ? checkName(current, event.name, event.validName) : current;
  if (event.type === "checkVersion") return canCheckVersion(current) ? checkVersion(current, event.versionOne) : current;
  if (event.type === "checkManifest") return canCheckManifest(current) ? checkManifest(current, event.manifest) : current;
  if (event.type === "checkTarget") return canCheckTarget(current) ? checkTarget(current, event.targetExists) : current;
  if (event.type === "recordCreation") return canRecordCreation(current) ? recordCreation(current) : current;
  if (event.type === "recordDump") return canRecordDump(current) ? recordDump(current) : current;
  if (event.type === "recordCounts") return canRecordCounts(current) ? recordCounts(current, event.countsAgree) : current;
  if (event.type === "recordPrivacyReplay") return canRecordPrivacyReplay(current) ? recordPrivacyReplay(current) : current;
  return current;
}

/**
 * Turn an untrusted value into an event, or undefined if it is not one. Use it wherever events enter the program:
 * the proofs assume whole numbers and plain data, and this is what makes that true. The result is a fresh copy
 * with exactly the fields the event has, so nothing the caller keeps can change it afterwards. @throws {never}
 */
//@ skip
export function parseEvent(x: unknown): Event | undefined {
  try {
    if (typeof x !== "object" || x === null || Array.isArray(x)) return undefined;
    const raw = x as Record<string, unknown>;
    const type = Object.hasOwn(raw, "type") ? raw.type : undefined;
    const parse_ManifestFacts = (v: unknown): ManifestFacts | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; const f0_r0 = Object.hasOwn(o0, "sourceKnown") ? o0["sourceKnown"] : undefined; const f0_v0 = typeof f0_r0 === "boolean" ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = Object.hasOwn(o0, "sameServer") ? o0["sameServer"] : undefined; const f0_v1 = typeof f0_r1 === "boolean" ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = Object.hasOwn(o0, "ownDatabase") ? o0["ownDatabase"] : undefined; const f0_v2 = typeof f0_r2 === "boolean" ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = Object.hasOwn(o0, "rolesRequested") ? o0["rolesRequested"] : undefined; const f0_v3 = typeof f0_r3 === "boolean" ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = Object.hasOwn(o0, "encrypted") ? o0["encrypted"] : undefined; const f0_v4 = typeof f0_r4 === "boolean" ? f0_r4 : undefined; if (f0_v4 === undefined) return undefined; const f0_r5 = Object.hasOwn(o0, "dumpPresent") ? o0["dumpPresent"] : undefined; const f0_v5 = typeof f0_r5 === "boolean" ? f0_r5 : undefined; if (f0_v5 === undefined) return undefined; const f0_r6 = Object.hasOwn(o0, "keepPrivileges") ? o0["keepPrivileges"] : undefined; const f0_v6 = typeof f0_r6 === "boolean" ? f0_r6 : undefined; if (f0_v6 === undefined) return undefined; const f0_r7 = Object.hasOwn(o0, "replaySource") ? o0["replaySource"] : undefined; const f0_v7 = typeof f0_r7 === "boolean" ? f0_r7 : undefined; if (f0_v7 === undefined) return undefined; const f0_r8 = Object.hasOwn(o0, "sourceLost") ? o0["sourceLost"] : undefined; const f0_v8 = typeof f0_r8 === "boolean" ? f0_r8 : undefined; if (f0_v8 === undefined) return undefined; return { sourceKnown: f0_v0, sameServer: f0_v1, ownDatabase: f0_v2, rolesRequested: f0_v3, encrypted: f0_v4, dumpPresent: f0_v5, keepPrivileges: f0_v6, replaySource: f0_v7, sourceLost: f0_v8 }; };
    if (type === "checkName") { const r0 = Object.hasOwn(raw, "name") ? raw["name"] : undefined; const p0 = typeof r0 === "string" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "validName") ? raw["validName"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "checkName", name: p0, validName: p1 }; }
    if (type === "checkVersion") { const r0 = Object.hasOwn(raw, "versionOne") ? raw["versionOne"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "checkVersion", versionOne: p0 }; }
    if (type === "checkManifest") { const r0 = Object.hasOwn(raw, "manifest") ? raw["manifest"] : undefined; const p0 = parse_ManifestFacts(r0); if (p0 === undefined) return undefined; return { type: "checkManifest", manifest: p0 }; }
    if (type === "checkTarget") { const r0 = Object.hasOwn(raw, "targetExists") ? raw["targetExists"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "checkTarget", targetExists: p0 }; }
    if (type === "recordCreation") return { type: "recordCreation" };
    if (type === "recordDump") return { type: "recordDump" };
    if (type === "recordCounts") { const r0 = Object.hasOwn(raw, "countsAgree") ? raw["countsAgree"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "recordCounts", countsAgree: p0 }; }
    if (type === "recordPrivacyReplay") return { type: "recordPrivacyReplay" };
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Turn an untrusted value, such as a state loaded from storage, into a state, or undefined if it is not one. It must
 * have exactly the state's shape (no other fields, whole numbers within their declared bounds, sets that hold nothing
 * twice, prototype-free maps) and satisfy every `always` rule. The result is a fresh copy, so nothing the caller
 * keeps can change it afterwards. @throws {never}
 */
//@ skip
export function parseState(x: unknown): Restore | undefined {
  try {
    const parse_Restore = (v: unknown): Restore | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 7) return undefined; const f0_r0 = adapter_field_databaseRestore(o0, "phase"); const f0_v0 = (f0_r0 === "Starting" || f0_r0 === "ReadingManifest" || f0_r0 === "CheckingSource" || f0_r0 === "CheckingTarget" || f0_r0 === "CreatingTarget" || f0_r0 === "RestoringDump" || f0_r0 === "CheckingCounts" || f0_r0 === "ReplayingPrivacy" || f0_r0 === "Finished" || f0_r0 === "Refused") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_databaseRestore(o0, "reason"); const f0_v1 = (f0_r1 === "NoneYet" || f0_r1 === "InvalidTarget" || f0_r1 === "UnknownManifest" || f0_r1 === "OwnDatabase" || f0_r1 === "RolesOnSource" || f0_r1 === "NeedsDecryption" || f0_r1 === "TargetExists" || f0_r1 === "NeedsReplaySource") ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_databaseRestore(o0, "runRoles"); const f0_v2 = typeof f0_r2 === "boolean" ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_databaseRestore(o0, "keepPrivileges"); const f0_v3 = typeof f0_r3 === "boolean" ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = adapter_field_databaseRestore(o0, "countsAgree"); const f0_v4 = typeof f0_r4 === "boolean" ? f0_r4 : undefined; if (f0_v4 === undefined) return undefined; const f0_r5 = adapter_field_databaseRestore(o0, "replayPrivacy"); const f0_v5 = typeof f0_r5 === "boolean" ? f0_r5 : undefined; if (f0_v5 === undefined) return undefined; const f0_r6 = adapter_field_databaseRestore(o0, "privacyReplayed"); const f0_v6 = typeof f0_r6 === "boolean" ? f0_r6 : undefined; if (f0_v6 === undefined) return undefined; return { phase: f0_v0, reason: f0_v1, runRoles: f0_v2, keepPrivileges: f0_v3, countsAgree: f0_v4, replayPrivacy: f0_v5, privacyReplayed: f0_v6 }; };
    const parsed: Restore | undefined = parse_Restore(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): Restore {
  //@ ensures inv(\result)
  return initial;
}
