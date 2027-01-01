// GENERATED from spec/friendshipPlanningSeats.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny



/** Story: Use a seat only for a plan it can serve / Check the final format and meeting availability (spec/friendshipPlanningSeats.md) @throws {never} */
//@ pure
export function friendshipSeatFitsFormat(startsAsGroup: boolean, finalPair: boolean, pairEligible: boolean): boolean {
  return !(startsAsGroup && finalPair) || pairEligible;
}

/** Story: Use a seat only for a plan it can serve / Check the final format and meeting availability (spec/friendshipPlanningSeats.md) @throws {never} */
//@ pure
export function friendshipCandidateCanMeet(compatible: boolean, sharesTime: boolean): boolean {
  return compatible && sharesTime;
}

/** Story: Use a seat only for a plan it can serve / Check the final format and meeting availability (spec/friendshipPlanningSeats.md) @throws {never} */
//@ pure
export function lawFriendshipTwoSeatsNeedPairEligibility(pairEligible: boolean): boolean {
  //@ ensures \result === true
  return friendshipSeatFitsFormat(true, true, pairEligible) === pairEligible;
}

/** Story: Use a seat only for a plan it can serve / Check the final format and meeting availability (spec/friendshipPlanningSeats.md) @throws {never} */
//@ pure
export function lawFriendshipCandidateNeedsCommonMeeting(compatible: boolean): boolean {
  //@ ensures \result === true
  return !friendshipCandidateCanMeet(compatible, false);
}
