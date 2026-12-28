// GENERATED from spec/mutualOpenness.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Meet only people who are open to me / A dating pair is admissible only when each member is inside the other's openness (spec/mutualOpenness.md) */
export type StatedGender = "GenderWoman" | "GenderMan" | "GenderNonbinary" | "GenderUnstated";
/** Story: Meet only people who are open to me / A dating pair is admissible only when each member is inside the other's openness (spec/mutualOpenness.md) */
export type TransStatus = "StatedTrans" | "StatedNotTrans" | "TransNotStated";
/** Story: Meet only people who are open to me / A dating pair is admissible only when each member is inside the other's openness (spec/mutualOpenness.md) */
export type TransOpenness = "OpenToTrans" | "NotOpenToTrans" | "OnlyTrans" | "TransUnanswered";
/** Story: Meet only people who are open to me / A dating pair is admissible only when each member is inside the other's openness (spec/mutualOpenness.md) */
export interface LoveStatement { gender: StatedGender; trans: TransStatus; seeksWomen: boolean; seeksMen: boolean; seeksNonbinary: boolean; shownToWomenSeekers: boolean; shownToMenSeekers: boolean; transOpenness: TransOpenness }
/** Story: Meet only people who are open to me / A dating pair is admissible only when each member is inside the other's openness (spec/mutualOpenness.md) */
export interface LoveSegmentClass { reachesWomenSeekers: boolean; reachesMenSeekers: boolean; reachesNonbinarySeekers: boolean; transStated: boolean }
/** Story: Choose who I make friends with / A friend pair is admissible only when each member is inside the other's friendship openness (spec/mutualOpenness.md) */
export type FriendOpenness = "FriendshipWithWomen" | "FriendshipWithMen" | "FriendshipWithAnyone";
/** Story: Choose who I make friends with / A friend pair is admissible only when each member is inside the other's friendship openness (spec/mutualOpenness.md) */
export interface FriendStatement { friendGender: StatedGender; friendOpenness: FriendOpenness }

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/mutualOpenness.md","transitions":{},"guards":{},"schemas":{"StatedGender":"Story: Meet only people who are open to me / A dating pair is admissible only when each member is inside the other's openness","TransStatus":"Story: Meet only people who are open to me / A dating pair is admissible only when each member is inside the other's openness","TransOpenness":"Story: Meet only people who are open to me / A dating pair is admissible only when each member is inside the other's openness","LoveStatement":"Story: Meet only people who are open to me / A dating pair is admissible only when each member is inside the other's openness","LoveSegmentClass":"Story: Meet only people who are open to me / A dating pair is admissible only when each member is inside the other's openness","FriendOpenness":"Story: Choose who I make friends with / A friend pair is admissible only when each member is inside the other's friendship openness","FriendStatement":"Story: Choose who I make friends with / A friend pair is admissible only when each member is inside the other's friendship openness"}};

/** Story: Meet only people who are open to me / A dating pair is admissible only when each member is inside the other's openness (spec/mutualOpenness.md) */
export const sampleLoveStatement: LoveStatement = { gender: "GenderWoman", trans: "StatedNotTrans", seeksWomen: false, seeksMen: true, seeksNonbinary: false, shownToWomenSeekers: false, shownToMenSeekers: false, transOpenness: "TransUnanswered" };
/** Story: Choose who I make friends with / A friend pair is admissible only when each member is inside the other's friendship openness (spec/mutualOpenness.md) */
export const friendOpennessUnanswered: FriendOpenness = "FriendshipWithAnyone";

/** Story: Meet only people who are open to me / A dating pair is admissible only when each member is inside the other's openness (spec/mutualOpenness.md) @throws {never} */
//@ pure
export function loveSegmentClassOf(m: LoveStatement): LoveSegmentClass {
  return { reachesWomenSeekers: m.gender === "GenderWoman" || (m.gender === "GenderNonbinary" && m.shownToWomenSeekers), reachesMenSeekers: m.gender === "GenderMan" || (m.gender === "GenderNonbinary" && m.shownToMenSeekers), reachesNonbinarySeekers: m.gender === "GenderNonbinary", transStated: m.trans === "StatedTrans" };
}

/** Story: Meet only people who are open to me / A dating pair is admissible only when each member is inside the other's openness (spec/mutualOpenness.md) @throws {never} */
//@ pure
export function transAnswerAdmits(m: LoveStatement, otherTransStated: boolean): boolean {
  return m.transOpenness === "OpenToTrans" ? true : (m.transOpenness === "OnlyTrans" ? m.trans === "StatedTrans" && otherTransStated : !otherTransStated);
}

/** Story: Meet only people who are open to me / A dating pair is admissible only when each member is inside the other's openness (spec/mutualOpenness.md) @throws {never} */
//@ pure
export function loveClassAdmits(m: LoveStatement, c: LoveSegmentClass): boolean {
  return ((m.seeksWomen && c.reachesWomenSeekers) || (m.seeksMen && c.reachesMenSeekers) || (m.seeksNonbinary && c.reachesNonbinarySeekers)) && transAnswerAdmits(m, c.transStated);
}

/** Story: Meet only people who are open to me / A dating pair is admissible only when each member is inside the other's openness (spec/mutualOpenness.md) @throws {never} */
//@ pure
export function loveOneWayOpen(m: LoveStatement, other: LoveStatement): boolean {
  return loveClassAdmits(m, loveSegmentClassOf(other));
}

/** Story: Meet only people who are open to me / A dating pair is admissible only when each member is inside the other's openness (spec/mutualOpenness.md) @throws {never} */
//@ pure
export function mutuallyOpen(left: LoveStatement, right: LoveStatement): boolean {
  return loveOneWayOpen(left, right) && loveOneWayOpen(right, left);
}

/** Story: Meet only people who are open to me / A dating pair is admissible only when each member is inside the other's openness (spec/mutualOpenness.md) @throws {never} */
//@ pure
export function lawMutualOpennessIsSymmetric(left: LoveStatement, right: LoveStatement): boolean {
  //@ ensures \result === true
  return mutuallyOpen(left, right) === mutuallyOpen(right, left);
}

/** Story: Meet only people who are open to me / A gender outside the other's seeking set is refused (spec/mutualOpenness.md) @throws {never} */
//@ pure
export function lawUnsoughtBinaryGenderIsRefused(left: LoveStatement, right: LoveStatement): boolean {
  //@ ensures \result === true
  return !((right.gender === "GenderWoman" && !left.seeksWomen) || (right.gender === "GenderMan" && !left.seeksMen)) || !mutuallyOpen(left, right);
}

/** Story: Meet only people who are open to me / A gender outside the other's seeking set is refused (spec/mutualOpenness.md) @throws {never} */
//@ pure
export function lawNonbinaryAppearsOnlyWhereChosen(left: LoveStatement, right: LoveStatement): boolean {
  //@ ensures \result === true
  return !(right.gender === "GenderNonbinary" && !left.seeksNonbinary && !(left.seeksWomen && right.shownToWomenSeekers) && !(left.seeksMen && right.shownToMenSeekers)) || !mutuallyOpen(left, right);
}

/** Story: Meet only people who are open to me / A gender outside the other's seeking set is refused (spec/mutualOpenness.md) @throws {never} */
//@ pure
export function lawShownToCountsOnlyForNonbinary(left: LoveStatement, right: LoveStatement): boolean {
  //@ ensures \result === true
  return !(right.gender !== "GenderNonbinary") || mutuallyOpen(left, right) === mutuallyOpen(left, ({ ...right, shownToWomenSeekers: false, shownToMenSeekers: false } as LoveStatement));
}

/** Story: Meet only people who are open to me / A member whose gender is not stated is not admissible in Love (spec/mutualOpenness.md) @throws {never} */
//@ pure
export function lawUnstatedGenderIsNotAdmissible(left: LoveStatement, right: LoveStatement): boolean {
  //@ ensures \result === true
  return !(right.gender === "GenderUnstated") || !mutuallyOpen(left, right);
}

/** Story: Meet only people who are open to me / A member who stated trans meets only members who said they are open (spec/mutualOpenness.md) @throws {never} */
//@ pure
export function lawStatedTransNeedsAnOpenPartner(left: LoveStatement, right: LoveStatement): boolean {
  //@ ensures \result === true
  return !(right.trans === "StatedTrans" && mutuallyOpen(left, right)) || (left.transOpenness === "OpenToTrans" || (left.transOpenness === "OnlyTrans" && left.trans === "StatedTrans"));
}

/** Story: Meet only people who are open to me / A member who stated trans meets only members who said they are open (spec/mutualOpenness.md) @throws {never} */
//@ pure
export function lawUnansweredIsNotOpen(left: LoveStatement, right: LoveStatement): boolean {
  //@ ensures \result === true
  return !(left.transOpenness === "TransUnanswered") || mutuallyOpen(left, right) === mutuallyOpen(({ ...left, transOpenness: "NotOpenToTrans" } as LoveStatement), right);
}

/** Story: Meet only people who are open to me / A member who stated trans meets only members who said they are open (spec/mutualOpenness.md) @throws {never} */
//@ pure
export function lawUnstatedTransIsNotInferred(left: LoveStatement, right: LoveStatement): boolean {
  //@ ensures \result === true
  return mutuallyOpen(left, ({ ...right, trans: "TransNotStated" } as LoveStatement)) === mutuallyOpen(left, ({ ...right, trans: "StatedNotTrans" } as LoveStatement));
}

/** Story: Meet only people who are open to me / Only trans partners is available only to a member who stated trans (spec/mutualOpenness.md) @throws {never} */
//@ pure
export function lawOnlyTransNeedsTwoStatedTransMembers(left: LoveStatement, right: LoveStatement): boolean {
  //@ ensures \result === true
  return !(left.transOpenness === "OnlyTrans" && mutuallyOpen(left, right)) || (left.trans === "StatedTrans" && right.trans === "StatedTrans");
}

/** Story: Meet only people who are open to me / The Love segment never refuses an admissible pair (spec/mutualOpenness.md) @throws {never} */
//@ pure
export function lawOneWayOpennessReadsOnlyTheSegmentClass(left: LoveStatement, right: LoveStatement): boolean {
  //@ ensures \result === true
  return loveOneWayOpen(left, right) === loveOneWayOpen(left, ({ ...right, seeksWomen: !right.seeksWomen, seeksMen: !right.seeksMen, seeksNonbinary: !right.seeksNonbinary, transOpenness: "OpenToTrans" } as LoveStatement));
}

/** Story: Choose who I make friends with / A friend pair is admissible only when each member is inside the other's friendship openness (spec/mutualOpenness.md) @throws {never} */
//@ pure
export function friendAdmits(m: FriendStatement, other: FriendStatement): boolean {
  return m.friendOpenness === "FriendshipWithAnyone" || (m.friendOpenness === "FriendshipWithWomen" && other.friendGender === "GenderWoman") || (m.friendOpenness === "FriendshipWithMen" && other.friendGender === "GenderMan");
}

/** Story: Choose who I make friends with / A friend pair is admissible only when each member is inside the other's friendship openness (spec/mutualOpenness.md) @throws {never} */
//@ pure
export function friendshipMutuallyOpen(first: FriendStatement, second: FriendStatement): boolean {
  return friendAdmits(first, second) && friendAdmits(second, first);
}

/** Story: Choose who I make friends with / A friend pair is admissible only when each member is inside the other's friendship openness (spec/mutualOpenness.md) @throws {never} */
//@ pure
export function lawFriendOpennessIsSymmetric(first: FriendStatement, second: FriendStatement): boolean {
  //@ ensures \result === true
  return friendshipMutuallyOpen(first, second) === friendshipMutuallyOpen(second, first);
}

/** Story: Choose who I make friends with / A friend pair is admissible only when each member is inside the other's friendship openness (spec/mutualOpenness.md) @throws {never} */
//@ pure
export function lawFriendshipWithOneGenderMeetOnlyThatGender(first: FriendStatement, second: FriendStatement): boolean {
  //@ ensures \result === true
  return !friendshipMutuallyOpen(first, second) || ((first.friendOpenness !== "FriendshipWithWomen" || second.friendGender === "GenderWoman") && (first.friendOpenness !== "FriendshipWithMen" || second.friendGender === "GenderMan"));
}

/** Story: Choose who I make friends with / A friend pair is admissible only when each member is inside the other's friendship openness (spec/mutualOpenness.md) @throws {never} */
//@ pure
export function lawFriendshipOpenToAnyoneMeetEachOther(first: FriendStatement, second: FriendStatement): boolean {
  //@ ensures \result === true
  return !(first.friendOpenness === "FriendshipWithAnyone" && second.friendOpenness === "FriendshipWithAnyone") || friendshipMutuallyOpen(first, second);
}
