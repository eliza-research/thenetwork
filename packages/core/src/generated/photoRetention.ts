// GENERATED from spec/photoRetention.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Add and remove photos for private matching / Consent, adult eligibility, and a valid image precede storage (spec/photoRetention.md) */
export type PhotoPhase = "ChoosingChange" | "CheckingUploader" | "ScreeningFile" | "CheckingSlots" | "CleaningImage" | "ReservingRow" | "WritingBytes" | "WritingRow" | "DiscardingUpload" | "RemovingBytes" | "ClearingRating" | "RemovingRow" | "Rerating" | "ChangeFinished" | "UnsupportedApp" | "ConsentMissing" | "SizeExceeded" | "ChangeRefused";
/** Story: Add and remove photos for private matching / Consent, adult eligibility, and a valid image precede storage (spec/photoRetention.md) */
export interface PhotoChange { phase: PhotoPhase; rerateAfterRemoval: boolean }

/** One variant per transition in the spec. */
export type Event =
  | { type: "beginUpload"; appAllowed: boolean; consentCurrent: boolean }
  | { type: "checkUploader"; eligible: boolean }
  | { type: "screenFile"; tooLarge: boolean; typeKnown: boolean }
  | { type: "checkSlots"; available: boolean }
  | { type: "cleanImage"; cleaned: boolean }
  | { type: "reserveRow"; admitted: boolean }
  | { type: "recordUploadBytes" }
  | { type: "recordUploadRow"; confirmed: boolean }
  | { type: "recordUploadDiscard" }
  | { type: "finishRerate" }
  | { type: "beginRemoval"; owned: boolean; rerate: boolean }
  | { type: "recordRatingClear" }
  | { type: "recordRemovedBytes" }
  | { type: "recordRemovedRow" };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/photoRetention.md","transitions":{"beginUpload":"Story: Add and remove photos for private matching / Consent, adult eligibility, and a valid image precede storage","checkUploader":"Story: Add and remove photos for private matching / Consent, adult eligibility, and a valid image precede storage","screenFile":"Story: Add and remove photos for private matching / Consent, adult eligibility, and a valid image precede storage","checkSlots":"Story: Add and remove photos for private matching / Consent, adult eligibility, and a valid image precede storage","cleanImage":"Story: Add and remove photos for private matching / Consent, adult eligibility, and a valid image precede storage","reserveRow":"Story: Add and remove photos for private matching / Reserve the photo row under the person lock before the bytes","recordUploadBytes":"Story: Add and remove photos for private matching / Reserve the photo row under the person lock before the bytes","recordUploadRow":"Story: Add and remove photos for private matching / Reserve the photo row under the person lock before the bytes","recordUploadDiscard":"Story: Add and remove photos for private matching / Reserve the photo row under the person lock before the bytes","finishRerate":"Story: Add and remove photos for private matching / Reserve the photo row under the person lock before the bytes","beginRemoval":"Story: Add and remove photos for private matching / Drop the old rating before erasing bytes and metadata","recordRatingClear":"Story: Add and remove photos for private matching / Drop the old rating before erasing bytes and metadata","recordRemovedBytes":"Story: Add and remove photos for private matching / Drop the old rating before erasing bytes and metadata","recordRemovedRow":"Story: Add and remove photos for private matching / Drop the old rating before erasing bytes and metadata"},"guards":{"beginUpload":"Story: Add and remove photos for private matching / Consent, adult eligibility, and a valid image precede storage","checkUploader":"Story: Add and remove photos for private matching / Consent, adult eligibility, and a valid image precede storage","screenFile":"Story: Add and remove photos for private matching / Consent, adult eligibility, and a valid image precede storage","checkSlots":"Story: Add and remove photos for private matching / Consent, adult eligibility, and a valid image precede storage","cleanImage":"Story: Add and remove photos for private matching / Consent, adult eligibility, and a valid image precede storage","reserveRow":"Story: Add and remove photos for private matching / Reserve the photo row under the person lock before the bytes","recordUploadBytes":"Story: Add and remove photos for private matching / Reserve the photo row under the person lock before the bytes","recordUploadRow":"Story: Add and remove photos for private matching / Reserve the photo row under the person lock before the bytes","recordUploadDiscard":"Story: Add and remove photos for private matching / Reserve the photo row under the person lock before the bytes","finishRerate":"Story: Add and remove photos for private matching / Reserve the photo row under the person lock before the bytes","beginRemoval":"Story: Add and remove photos for private matching / Drop the old rating before erasing bytes and metadata","recordRatingClear":"Story: Add and remove photos for private matching / Drop the old rating before erasing bytes and metadata","recordRemovedBytes":"Story: Add and remove photos for private matching / Drop the old rating before erasing bytes and metadata","recordRemovedRow":"Story: Add and remove photos for private matching / Drop the old rating before erasing bytes and metadata"},"schemas":{"PhotoPhase":"Story: Add and remove photos for private matching / Consent, adult eligibility, and a valid image precede storage","PhotoChange":"Story: Add and remove photos for private matching / Consent, adult eligibility, and a valid image precede storage"}};

/** Story: Add and remove photos for private matching / Consent, adult eligibility, and a valid image precede storage (spec/photoRetention.md) */
export const initial: PhotoChange = { phase: "ChoosingChange", rerateAfterRemoval: false };
/** Story: Add and remove photos for private matching / The retention tick finishes unfinished photo changes (spec/photoRetention.md) */
export const photoChangeStaleMs: number = 900000;

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: PhotoChange): boolean {
  return true;
}

/** Story: Add and remove photos for private matching / Consent, adult eligibility, and a valid image precede storage (spec/photoRetention.md) @throws {never} */
//@ pure
export function canBeginUpload(c: PhotoChange): boolean {
  return c.phase === "ChoosingChange";
}

/** Story: Add and remove photos for private matching / Consent, adult eligibility, and a valid image precede storage (spec/photoRetention.md) @throws {never} */
//@ pure
export function beginUpload(c: PhotoChange, appAllowed: boolean, consentCurrent: boolean): PhotoChange {
  //@ ensures (inv(c) && canBeginUpload(c)) ==> stepBytesRequireReservedRow(c, "beginUpload", \result)
  //@ ensures (inv(c) && canBeginUpload(c)) ==> stepRowWriteRequiresBytes(c, "beginUpload", \result)
  //@ ensures (inv(c) && canBeginUpload(c)) ==> stepBytesRemovalRequiresRatingClear(c, "beginUpload", \result)
  //@ ensures (inv(c) && canBeginUpload(c)) ==> stepRowRemovalRequiresBytesRemoval(c, "beginUpload", \result)
  return { ...c, phase: !appAllowed ? "UnsupportedApp" : (!consentCurrent ? "ConsentMissing" : "CheckingUploader") };
}

/** Story: Add and remove photos for private matching / Consent, adult eligibility, and a valid image precede storage (spec/photoRetention.md) @throws {never} */
//@ pure
export function canCheckUploader(c: PhotoChange): boolean {
  return c.phase === "CheckingUploader";
}

/** Story: Add and remove photos for private matching / Consent, adult eligibility, and a valid image precede storage (spec/photoRetention.md) @throws {never} */
//@ pure
export function checkUploader(c: PhotoChange, eligible: boolean): PhotoChange {
  //@ ensures (inv(c) && canCheckUploader(c)) ==> stepBytesRequireReservedRow(c, "checkUploader", \result)
  //@ ensures (inv(c) && canCheckUploader(c)) ==> stepRowWriteRequiresBytes(c, "checkUploader", \result)
  //@ ensures (inv(c) && canCheckUploader(c)) ==> stepBytesRemovalRequiresRatingClear(c, "checkUploader", \result)
  //@ ensures (inv(c) && canCheckUploader(c)) ==> stepRowRemovalRequiresBytesRemoval(c, "checkUploader", \result)
  return { ...c, phase: eligible ? "ScreeningFile" : "ChangeRefused" };
}

/** Story: Add and remove photos for private matching / Consent, adult eligibility, and a valid image precede storage (spec/photoRetention.md) @throws {never} */
//@ pure
export function canScreenFile(c: PhotoChange): boolean {
  return c.phase === "ScreeningFile";
}

/** Story: Add and remove photos for private matching / Consent, adult eligibility, and a valid image precede storage (spec/photoRetention.md) @throws {never} */
//@ pure
export function screenFile(c: PhotoChange, tooLarge: boolean, typeKnown: boolean): PhotoChange {
  //@ ensures (inv(c) && canScreenFile(c)) ==> stepBytesRequireReservedRow(c, "screenFile", \result)
  //@ ensures (inv(c) && canScreenFile(c)) ==> stepRowWriteRequiresBytes(c, "screenFile", \result)
  //@ ensures (inv(c) && canScreenFile(c)) ==> stepBytesRemovalRequiresRatingClear(c, "screenFile", \result)
  //@ ensures (inv(c) && canScreenFile(c)) ==> stepRowRemovalRequiresBytesRemoval(c, "screenFile", \result)
  return { ...c, phase: tooLarge ? "SizeExceeded" : (typeKnown ? "CheckingSlots" : "ChangeRefused") };
}

/** Story: Add and remove photos for private matching / Consent, adult eligibility, and a valid image precede storage (spec/photoRetention.md) @throws {never} */
//@ pure
export function canCheckSlots(c: PhotoChange): boolean {
  return c.phase === "CheckingSlots";
}

/** Story: Add and remove photos for private matching / Consent, adult eligibility, and a valid image precede storage (spec/photoRetention.md) @throws {never} */
//@ pure
export function checkSlots(c: PhotoChange, available: boolean): PhotoChange {
  //@ ensures (inv(c) && canCheckSlots(c)) ==> stepBytesRequireReservedRow(c, "checkSlots", \result)
  //@ ensures (inv(c) && canCheckSlots(c)) ==> stepRowWriteRequiresBytes(c, "checkSlots", \result)
  //@ ensures (inv(c) && canCheckSlots(c)) ==> stepBytesRemovalRequiresRatingClear(c, "checkSlots", \result)
  //@ ensures (inv(c) && canCheckSlots(c)) ==> stepRowRemovalRequiresBytesRemoval(c, "checkSlots", \result)
  return { ...c, phase: available ? "CleaningImage" : "ChangeRefused" };
}

/** Story: Add and remove photos for private matching / Consent, adult eligibility, and a valid image precede storage (spec/photoRetention.md) @throws {never} */
//@ pure
export function canCleanImage(c: PhotoChange): boolean {
  return c.phase === "CleaningImage";
}

/** Story: Add and remove photos for private matching / Consent, adult eligibility, and a valid image precede storage (spec/photoRetention.md) @throws {never} */
//@ pure
export function cleanImage(c: PhotoChange, cleaned: boolean): PhotoChange {
  //@ ensures (inv(c) && canCleanImage(c)) ==> stepBytesRequireReservedRow(c, "cleanImage", \result)
  //@ ensures (inv(c) && canCleanImage(c)) ==> stepRowWriteRequiresBytes(c, "cleanImage", \result)
  //@ ensures (inv(c) && canCleanImage(c)) ==> stepBytesRemovalRequiresRatingClear(c, "cleanImage", \result)
  //@ ensures (inv(c) && canCleanImage(c)) ==> stepRowRemovalRequiresBytesRemoval(c, "cleanImage", \result)
  return { ...c, phase: cleaned ? "ReservingRow" : "ChangeRefused" };
}

/** Story: Add and remove photos for private matching / Reserve the photo row under the person lock before the bytes (spec/photoRetention.md) @throws {never} */
//@ pure
export function canReserveRow(c: PhotoChange): boolean {
  return c.phase === "ReservingRow";
}

/** Story: Add and remove photos for private matching / Reserve the photo row under the person lock before the bytes (spec/photoRetention.md) @throws {never} */
//@ pure
export function reserveRow(c: PhotoChange, admitted: boolean): PhotoChange {
  //@ ensures (inv(c) && canReserveRow(c)) ==> stepBytesRequireReservedRow(c, "reserveRow", \result)
  //@ ensures (inv(c) && canReserveRow(c)) ==> stepRowWriteRequiresBytes(c, "reserveRow", \result)
  //@ ensures (inv(c) && canReserveRow(c)) ==> stepBytesRemovalRequiresRatingClear(c, "reserveRow", \result)
  //@ ensures (inv(c) && canReserveRow(c)) ==> stepRowRemovalRequiresBytesRemoval(c, "reserveRow", \result)
  return { ...c, phase: admitted ? "WritingBytes" : "ChangeRefused" };
}

/** Story: Add and remove photos for private matching / Reserve the photo row under the person lock before the bytes (spec/photoRetention.md) @throws {never} */
//@ pure
export function canRecordUploadBytes(c: PhotoChange): boolean {
  return c.phase === "WritingBytes";
}

/** Story: Add and remove photos for private matching / Reserve the photo row under the person lock before the bytes (spec/photoRetention.md) @throws {never} */
//@ pure
export function recordUploadBytes(c: PhotoChange): PhotoChange {
  //@ ensures (inv(c) && canRecordUploadBytes(c)) ==> stepBytesRequireReservedRow(c, "recordUploadBytes", \result)
  //@ ensures (inv(c) && canRecordUploadBytes(c)) ==> stepRowWriteRequiresBytes(c, "recordUploadBytes", \result)
  //@ ensures (inv(c) && canRecordUploadBytes(c)) ==> stepBytesRemovalRequiresRatingClear(c, "recordUploadBytes", \result)
  //@ ensures (inv(c) && canRecordUploadBytes(c)) ==> stepRowRemovalRequiresBytesRemoval(c, "recordUploadBytes", \result)
  return { ...c, phase: "WritingRow" };
}

/** Story: Add and remove photos for private matching / Reserve the photo row under the person lock before the bytes (spec/photoRetention.md) @throws {never} */
//@ pure
export function canRecordUploadRow(c: PhotoChange): boolean {
  return c.phase === "WritingRow";
}

/** Story: Add and remove photos for private matching / Reserve the photo row under the person lock before the bytes (spec/photoRetention.md) @throws {never} */
//@ pure
export function recordUploadRow(c: PhotoChange, confirmed: boolean): PhotoChange {
  //@ ensures (inv(c) && canRecordUploadRow(c)) ==> stepBytesRequireReservedRow(c, "recordUploadRow", \result)
  //@ ensures (inv(c) && canRecordUploadRow(c)) ==> stepRowWriteRequiresBytes(c, "recordUploadRow", \result)
  //@ ensures (inv(c) && canRecordUploadRow(c)) ==> stepBytesRemovalRequiresRatingClear(c, "recordUploadRow", \result)
  //@ ensures (inv(c) && canRecordUploadRow(c)) ==> stepRowRemovalRequiresBytesRemoval(c, "recordUploadRow", \result)
  return { ...c, phase: confirmed ? "Rerating" : "DiscardingUpload" };
}

/** Story: Add and remove photos for private matching / Reserve the photo row under the person lock before the bytes (spec/photoRetention.md) @throws {never} */
//@ pure
export function canRecordUploadDiscard(c: PhotoChange): boolean {
  return c.phase === "DiscardingUpload";
}

/** Story: Add and remove photos for private matching / Reserve the photo row under the person lock before the bytes (spec/photoRetention.md) @throws {never} */
//@ pure
export function recordUploadDiscard(c: PhotoChange): PhotoChange {
  //@ ensures (inv(c) && canRecordUploadDiscard(c)) ==> stepBytesRequireReservedRow(c, "recordUploadDiscard", \result)
  //@ ensures (inv(c) && canRecordUploadDiscard(c)) ==> stepRowWriteRequiresBytes(c, "recordUploadDiscard", \result)
  //@ ensures (inv(c) && canRecordUploadDiscard(c)) ==> stepBytesRemovalRequiresRatingClear(c, "recordUploadDiscard", \result)
  //@ ensures (inv(c) && canRecordUploadDiscard(c)) ==> stepRowRemovalRequiresBytesRemoval(c, "recordUploadDiscard", \result)
  return { ...c, phase: "ChangeRefused" };
}

/** Story: Add and remove photos for private matching / Reserve the photo row under the person lock before the bytes (spec/photoRetention.md) @throws {never} */
//@ pure
export function canFinishRerate(c: PhotoChange): boolean {
  return c.phase === "Rerating";
}

/** Story: Add and remove photos for private matching / Reserve the photo row under the person lock before the bytes (spec/photoRetention.md) @throws {never} */
//@ pure
export function finishRerate(c: PhotoChange): PhotoChange {
  //@ ensures (inv(c) && canFinishRerate(c)) ==> stepBytesRequireReservedRow(c, "finishRerate", \result)
  //@ ensures (inv(c) && canFinishRerate(c)) ==> stepRowWriteRequiresBytes(c, "finishRerate", \result)
  //@ ensures (inv(c) && canFinishRerate(c)) ==> stepBytesRemovalRequiresRatingClear(c, "finishRerate", \result)
  //@ ensures (inv(c) && canFinishRerate(c)) ==> stepRowRemovalRequiresBytesRemoval(c, "finishRerate", \result)
  return { ...c, phase: "ChangeFinished" };
}

/** Story: Add and remove photos for private matching / Reserve the photo row under the person lock before the bytes (spec/photoRetention.md) @throws {never} */
//@ pure
export function stepBytesRequireReservedRow(before: PhotoChange, via: string, after: PhotoChange): boolean {
  return !(after.phase === "WritingBytes") || (before.phase === "ReservingRow" && via === "reserveRow");
}

/** Story: Add and remove photos for private matching / Reserve the photo row under the person lock before the bytes (spec/photoRetention.md) @throws {never} */
//@ pure
export function stepRowWriteRequiresBytes(before: PhotoChange, via: string, after: PhotoChange): boolean {
  return !(after.phase === "WritingRow") || (before.phase === "WritingBytes" && via === "recordUploadBytes");
}

/** Story: Add and remove photos for private matching / Reserve the photo row under the person lock before the bytes (spec/photoRetention.md) @throws {never} */
//@ pure
export function sometimesDiscardsUpload(c: PhotoChange): boolean {
  return c.phase === "DiscardingUpload";
}

/** Story: Add and remove photos for private matching / Drop the old rating before erasing bytes and metadata (spec/photoRetention.md) @throws {never} */
//@ pure
export function canBeginRemoval(c: PhotoChange): boolean {
  return c.phase === "ChoosingChange";
}

/** Story: Add and remove photos for private matching / Drop the old rating before erasing bytes and metadata (spec/photoRetention.md) @throws {never} */
//@ pure
export function beginRemoval(c: PhotoChange, owned: boolean, rerate: boolean): PhotoChange {
  //@ ensures (inv(c) && canBeginRemoval(c)) ==> stepBytesRequireReservedRow(c, "beginRemoval", \result)
  //@ ensures (inv(c) && canBeginRemoval(c)) ==> stepRowWriteRequiresBytes(c, "beginRemoval", \result)
  //@ ensures (inv(c) && canBeginRemoval(c)) ==> stepBytesRemovalRequiresRatingClear(c, "beginRemoval", \result)
  //@ ensures (inv(c) && canBeginRemoval(c)) ==> stepRowRemovalRequiresBytesRemoval(c, "beginRemoval", \result)
  return { phase: owned ? "ClearingRating" : "ChangeRefused", rerateAfterRemoval: rerate };
}

/** Story: Add and remove photos for private matching / Drop the old rating before erasing bytes and metadata (spec/photoRetention.md) @throws {never} */
//@ pure
export function canRecordRatingClear(c: PhotoChange): boolean {
  return c.phase === "ClearingRating";
}

/** Story: Add and remove photos for private matching / Drop the old rating before erasing bytes and metadata (spec/photoRetention.md) @throws {never} */
//@ pure
export function recordRatingClear(c: PhotoChange): PhotoChange {
  //@ ensures (inv(c) && canRecordRatingClear(c)) ==> stepBytesRequireReservedRow(c, "recordRatingClear", \result)
  //@ ensures (inv(c) && canRecordRatingClear(c)) ==> stepRowWriteRequiresBytes(c, "recordRatingClear", \result)
  //@ ensures (inv(c) && canRecordRatingClear(c)) ==> stepBytesRemovalRequiresRatingClear(c, "recordRatingClear", \result)
  //@ ensures (inv(c) && canRecordRatingClear(c)) ==> stepRowRemovalRequiresBytesRemoval(c, "recordRatingClear", \result)
  return { ...c, phase: "RemovingBytes" };
}

/** Story: Add and remove photos for private matching / Drop the old rating before erasing bytes and metadata (spec/photoRetention.md) @throws {never} */
//@ pure
export function canRecordRemovedBytes(c: PhotoChange): boolean {
  return c.phase === "RemovingBytes";
}

/** Story: Add and remove photos for private matching / Drop the old rating before erasing bytes and metadata (spec/photoRetention.md) @throws {never} */
//@ pure
export function recordRemovedBytes(c: PhotoChange): PhotoChange {
  //@ ensures (inv(c) && canRecordRemovedBytes(c)) ==> stepBytesRequireReservedRow(c, "recordRemovedBytes", \result)
  //@ ensures (inv(c) && canRecordRemovedBytes(c)) ==> stepRowWriteRequiresBytes(c, "recordRemovedBytes", \result)
  //@ ensures (inv(c) && canRecordRemovedBytes(c)) ==> stepBytesRemovalRequiresRatingClear(c, "recordRemovedBytes", \result)
  //@ ensures (inv(c) && canRecordRemovedBytes(c)) ==> stepRowRemovalRequiresBytesRemoval(c, "recordRemovedBytes", \result)
  return { ...c, phase: "RemovingRow" };
}

/** Story: Add and remove photos for private matching / Drop the old rating before erasing bytes and metadata (spec/photoRetention.md) @throws {never} */
//@ pure
export function canRecordRemovedRow(c: PhotoChange): boolean {
  return c.phase === "RemovingRow";
}

/** Story: Add and remove photos for private matching / Drop the old rating before erasing bytes and metadata (spec/photoRetention.md) @throws {never} */
//@ pure
export function recordRemovedRow(c: PhotoChange): PhotoChange {
  //@ ensures (inv(c) && canRecordRemovedRow(c)) ==> stepBytesRequireReservedRow(c, "recordRemovedRow", \result)
  //@ ensures (inv(c) && canRecordRemovedRow(c)) ==> stepRowWriteRequiresBytes(c, "recordRemovedRow", \result)
  //@ ensures (inv(c) && canRecordRemovedRow(c)) ==> stepBytesRemovalRequiresRatingClear(c, "recordRemovedRow", \result)
  //@ ensures (inv(c) && canRecordRemovedRow(c)) ==> stepRowRemovalRequiresBytesRemoval(c, "recordRemovedRow", \result)
  return { ...c, phase: c.rerateAfterRemoval ? "Rerating" : "ChangeFinished" };
}

/** Story: Add and remove photos for private matching / Drop the old rating before erasing bytes and metadata (spec/photoRetention.md) @throws {never} */
//@ pure
export function stepBytesRemovalRequiresRatingClear(before: PhotoChange, via: string, after: PhotoChange): boolean {
  return !(after.phase === "RemovingBytes") || (before.phase === "ClearingRating" && via === "recordRatingClear");
}

/** Story: Add and remove photos for private matching / Drop the old rating before erasing bytes and metadata (spec/photoRetention.md) @throws {never} */
//@ pure
export function stepRowRemovalRequiresBytesRemoval(before: PhotoChange, via: string, after: PhotoChange): boolean {
  return !(after.phase === "RemovingRow") || (before.phase === "RemovingBytes" && via === "recordRemovedBytes");
}

/** Story: Add and remove photos for private matching / Drop the old rating before erasing bytes and metadata (spec/photoRetention.md) @throws {never} */
//@ pure
export function sometimesCompletesChange(c: PhotoChange): boolean {
  return c.phase === "ChangeFinished";
}

/** Story: Add and remove photos for private matching / Drop the old rating before erasing bytes and metadata (spec/photoRetention.md) @throws {never} */
//@ pure
export function sometimesWritesPhoto(c: PhotoChange): boolean {
  return c.phase === "WritingRow";
}

/** Story: Add and remove photos for private matching / Drop the old rating before erasing bytes and metadata (spec/photoRetention.md) @throws {never} */
//@ pure
export function sometimesRemovesPhoto(c: PhotoChange): boolean {
  return c.phase === "RemovingRow";
}

/** Story: Add and remove photos for private matching / The retention tick finishes unfinished photo changes (spec/photoRetention.md) @throws {never} */
//@ pure
export function unfinishedPhotoDue(reserved: boolean, hidden: boolean, changedAt: number, at: number): boolean {
  return (reserved || hidden) && at >= changedAt && exact_photoRetention(at - changedAt) >= photoChangeStaleMs;
}

/** Story: Add and remove photos for private matching / The retention tick finishes unfinished photo changes (spec/photoRetention.md) @throws {never} */
//@ pure
export function lawStoredPhotoIsNeverSwept(changedAt: number, at: number): boolean {
  //@ ensures \result === true
  return !unfinishedPhotoDue(false, false, changedAt, at);
}

/** Story: Add and remove photos for private matching / The retention tick finishes unfinished photo changes (spec/photoRetention.md) @throws {never} */
//@ pure
export function lawFreshChangeIsLeftToItsRequest(reserved: boolean, hidden: boolean, changedAt: number): boolean {
  //@ ensures \result === true
  return !unfinishedPhotoDue(reserved, hidden, changedAt, exact_photoRetention(exact_photoRetention(changedAt + photoChangeStaleMs) - 1));
}

/** Story: Add and remove photos for private matching / Only a live adult member keeps photos and a rating (spec/photoRetention.md) @throws {never} */
//@ pure
export function photoHoldAllowed(personLive: boolean, adult: boolean, appAdultCheckPassed: boolean, liveMembership: boolean): boolean {
  return personLive && adult && appAdultCheckPassed && liveMembership;
}

/** Story: Add and remove photos for private matching / Only a live adult member keeps photos and a rating (spec/photoRetention.md) @throws {never} */
//@ pure
export function ratingHoldAllowed(photosAllowed: boolean, storedPhotos: number): boolean {
  return photosAllowed && storedPhotos > 0;
}

/** Story: Add and remove photos for private matching / Only a live adult member keeps photos and a rating (spec/photoRetention.md) @throws {never} */
//@ pure
export function lawMinorKeepsNoPhoto(personLive: boolean, appAdultCheckPassed: boolean, liveMembership: boolean): boolean {
  //@ ensures \result === true
  return !photoHoldAllowed(personLive, false, appAdultCheckPassed, liveMembership);
}

/** Story: Add and remove photos for private matching / Only a live adult member keeps photos and a rating (spec/photoRetention.md) @throws {never} */
//@ pure
export function lawFailedAgeCheckKeepsNoPhoto(personLive: boolean, adult: boolean, liveMembership: boolean): boolean {
  //@ ensures \result === true
  return !photoHoldAllowed(personLive, adult, false, liveMembership);
}

/** Story: Add and remove photos for private matching / Only a live adult member keeps photos and a rating (spec/photoRetention.md) @throws {never} */
//@ pure
export function lawRatingNeedsAPhoto(photosAllowed: boolean): boolean {
  //@ ensures \result === true
  return !ratingHoldAllowed(photosAllowed, 0);
}

function adapter_field_photoRetention(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: PhotoChange, event: Event): boolean {
  if (event.type === "beginUpload") return canBeginUpload(current);
  if (event.type === "checkUploader") return canCheckUploader(current);
  if (event.type === "screenFile") return canScreenFile(current);
  if (event.type === "checkSlots") return canCheckSlots(current);
  if (event.type === "cleanImage") return canCleanImage(current);
  if (event.type === "reserveRow") return canReserveRow(current);
  if (event.type === "recordUploadBytes") return canRecordUploadBytes(current);
  if (event.type === "recordUploadRow") return canRecordUploadRow(current);
  if (event.type === "recordUploadDiscard") return canRecordUploadDiscard(current);
  if (event.type === "finishRerate") return canFinishRerate(current);
  if (event.type === "beginRemoval") return canBeginRemoval(current);
  if (event.type === "recordRatingClear") return canRecordRatingClear(current);
  if (event.type === "recordRemovedBytes") return canRecordRemovedBytes(current);
  if (event.type === "recordRemovedRow") return canRecordRemovedRow(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: PhotoChange, event: Event): PhotoChange {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "beginUpload") return canBeginUpload(current) ? beginUpload(current, event.appAllowed, event.consentCurrent) : current;
  if (event.type === "checkUploader") return canCheckUploader(current) ? checkUploader(current, event.eligible) : current;
  if (event.type === "screenFile") return canScreenFile(current) ? screenFile(current, event.tooLarge, event.typeKnown) : current;
  if (event.type === "checkSlots") return canCheckSlots(current) ? checkSlots(current, event.available) : current;
  if (event.type === "cleanImage") return canCleanImage(current) ? cleanImage(current, event.cleaned) : current;
  if (event.type === "reserveRow") return canReserveRow(current) ? reserveRow(current, event.admitted) : current;
  if (event.type === "recordUploadBytes") return canRecordUploadBytes(current) ? recordUploadBytes(current) : current;
  if (event.type === "recordUploadRow") return canRecordUploadRow(current) ? recordUploadRow(current, event.confirmed) : current;
  if (event.type === "recordUploadDiscard") return canRecordUploadDiscard(current) ? recordUploadDiscard(current) : current;
  if (event.type === "finishRerate") return canFinishRerate(current) ? finishRerate(current) : current;
  if (event.type === "beginRemoval") return canBeginRemoval(current) ? beginRemoval(current, event.owned, event.rerate) : current;
  if (event.type === "recordRatingClear") return canRecordRatingClear(current) ? recordRatingClear(current) : current;
  if (event.type === "recordRemovedBytes") return canRecordRemovedBytes(current) ? recordRemovedBytes(current) : current;
  if (event.type === "recordRemovedRow") return canRecordRemovedRow(current) ? recordRemovedRow(current) : current;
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
    if (type === "beginUpload") { const r0 = Object.hasOwn(raw, "appAllowed") ? raw["appAllowed"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "consentCurrent") ? raw["consentCurrent"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "beginUpload", appAllowed: p0, consentCurrent: p1 }; }
    if (type === "checkUploader") { const r0 = Object.hasOwn(raw, "eligible") ? raw["eligible"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "checkUploader", eligible: p0 }; }
    if (type === "screenFile") { const r0 = Object.hasOwn(raw, "tooLarge") ? raw["tooLarge"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "typeKnown") ? raw["typeKnown"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "screenFile", tooLarge: p0, typeKnown: p1 }; }
    if (type === "checkSlots") { const r0 = Object.hasOwn(raw, "available") ? raw["available"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "checkSlots", available: p0 }; }
    if (type === "cleanImage") { const r0 = Object.hasOwn(raw, "cleaned") ? raw["cleaned"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "cleanImage", cleaned: p0 }; }
    if (type === "reserveRow") { const r0 = Object.hasOwn(raw, "admitted") ? raw["admitted"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "reserveRow", admitted: p0 }; }
    if (type === "recordUploadBytes") return { type: "recordUploadBytes" };
    if (type === "recordUploadRow") { const r0 = Object.hasOwn(raw, "confirmed") ? raw["confirmed"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "recordUploadRow", confirmed: p0 }; }
    if (type === "recordUploadDiscard") return { type: "recordUploadDiscard" };
    if (type === "finishRerate") return { type: "finishRerate" };
    if (type === "beginRemoval") { const r0 = Object.hasOwn(raw, "owned") ? raw["owned"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "rerate") ? raw["rerate"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "beginRemoval", owned: p0, rerate: p1 }; }
    if (type === "recordRatingClear") return { type: "recordRatingClear" };
    if (type === "recordRemovedBytes") return { type: "recordRemovedBytes" };
    if (type === "recordRemovedRow") return { type: "recordRemovedRow" };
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
export function parseState(x: unknown): PhotoChange | undefined {
  try {
    const parse_PhotoChange = (v: unknown): PhotoChange | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 2) return undefined; const f0_r0 = adapter_field_photoRetention(o0, "phase"); const f0_v0 = (f0_r0 === "ChoosingChange" || f0_r0 === "CheckingUploader" || f0_r0 === "ScreeningFile" || f0_r0 === "CheckingSlots" || f0_r0 === "CleaningImage" || f0_r0 === "ReservingRow" || f0_r0 === "WritingBytes" || f0_r0 === "WritingRow" || f0_r0 === "DiscardingUpload" || f0_r0 === "RemovingBytes" || f0_r0 === "ClearingRating" || f0_r0 === "RemovingRow" || f0_r0 === "Rerating" || f0_r0 === "ChangeFinished" || f0_r0 === "UnsupportedApp" || f0_r0 === "ConsentMissing" || f0_r0 === "SizeExceeded" || f0_r0 === "ChangeRefused") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_photoRetention(o0, "rerateAfterRemoval"); const f0_v1 = typeof f0_r1 === "boolean" ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; return { phase: f0_v0, rerateAfterRemoval: f0_v1 }; };
    const parsed: PhotoChange | undefined = parse_PhotoChange(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): PhotoChange {
  //@ ensures inv(\result)
  return initial;
}

/** An integer result, which must be exact: past 2^53 a number is rounded, where Quint's and the proof's integers are not. */
export function exact_photoRetention(n: number): number {
  if (!Number.isSafeInteger(n)) throw new RangeError("an integer result is beyond the safe range from -(2^53 - 1) to 2^53 - 1");
  return n === 0 ? 0 : n;
}
