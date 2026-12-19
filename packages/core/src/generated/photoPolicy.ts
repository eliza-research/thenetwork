// GENERATED from spec/photoPolicy.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny


/** Story: Let love use my photos for private matching / Photo intake and rating have separate limits (spec/photoPolicy.md) */
export const uploadMaxBytes: number = 8388608;
/** Story: Let love use my photos for private matching / Photo intake and rating have separate limits (spec/photoPolicy.md) */
export const uploadMaxPerPerson: number = 6;
/** Story: Let love use my photos for private matching / Photo intake and rating have separate limits (spec/photoPolicy.md) */
export const ratingMaxPhotos: number = 4;
/** Story: Let love use my photos for private matching / Photo intake and rating have separate limits (spec/photoPolicy.md) */
export const ratingMaxBytes: number = 4194304;
/** Story: Let love use my photos for private matching / Photo intake and rating have separate limits (spec/photoPolicy.md) */
export const photoMaxPerMessage: number = 4;

/** Story: Let love use my photos for private matching / Only a shared or Love line can accept photos for Love (spec/photoPolicy.md) @throws {never} */
//@ pure
export function textPhotoLineAllowed(sharedLine: boolean, loveLine: boolean): boolean {
  return sharedLine || loveLine;
}

/** Story: Let love use my photos for private matching / Only a shared or Love line can accept photos for Love (spec/photoPolicy.md) @throws {never} */
//@ pure
export function lawDedicatedOtherLineCannotTakeLovePhoto(sharedLine: boolean, loveLine: boolean): boolean {
  //@ ensures \result === true
  return !(!sharedLine && !loveLine) || !textPhotoLineAllowed(sharedLine, loveLine);
}

/** Story: Let love use my photos for private matching / The rater requires an adult age without a failed age check (spec/photoPolicy.md) @throws {never} */
//@ pure
export function photoSubjectAllowed(adult: boolean, ageCheckFailed: boolean): boolean {
  return adult && !ageCheckFailed;
}

/** Story: Let love use my photos for private matching / The rater requires an adult age without a failed age check (spec/photoPolicy.md) @throws {never} */
//@ pure
export function lawRatingRequiresAdult(ageCheckFailed: boolean): boolean {
  //@ ensures \result === true
  return !photoSubjectAllowed(false, ageCheckFailed);
}

/** Story: Let love use my photos for private matching / Photo intake and rating have separate limits (spec/photoPolicy.md) @throws {never} */
//@ pure
export function photoSlotsFull(storedCount: number): boolean {
  return storedCount >= uploadMaxPerPerson;
}
