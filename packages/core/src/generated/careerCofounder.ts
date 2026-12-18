// GENERATED from spec/careerCofounder.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny



/** Story: Meet another member who wants a cofounder / Two eligible peers must share a home market or both opt in to remote matching (spec/careerCofounder.md) @throws {never} */
//@ pure
export function careerCofounderMayProfile(appMember: boolean, jobSeat: boolean, currentIntent: boolean, professionalOptIn: boolean, acceptsOneToOne: boolean, contactOpen: boolean, noOpenOpportunity: boolean): boolean {
  return appMember && !jobSeat && currentIntent && professionalOptIn && acceptsOneToOne && contactOpen && noOpenOpportunity;
}

/** Story: Meet another member who wants a cofounder / Two eligible peers must share a home market or both opt in to remote matching (spec/careerCofounder.md) @throws {never} */
//@ pure
export function careerCofounderMayPair(firstEligible: boolean, secondEligible: boolean, sameMarket: boolean, firstRemoteOk: boolean, secondRemoteOk: boolean): boolean {
  return firstEligible && secondEligible && (sameMarket || (firstRemoteOk && secondRemoteOk));
}

/** Story: Meet another member who wants a cofounder / Two eligible peers must share a home market or both opt in to remote matching (spec/careerCofounder.md) @throws {never} */
//@ pure
export function lawCofounderRequiresTwoEligiblePeers(appMember: boolean, jobSeat: boolean, currentIntent: boolean, professionalOptIn: boolean, acceptsOneToOne: boolean, contactOpen: boolean, noOpenOpportunity: boolean, secondEligible: boolean, sameMarket: boolean, firstRemoteOk: boolean, secondRemoteOk: boolean): boolean {
  //@ ensures \result === true
  return !careerCofounderMayPair(careerCofounderMayProfile(appMember, jobSeat, currentIntent, professionalOptIn, acceptsOneToOne, contactOpen, noOpenOpportunity), secondEligible, sameMarket, firstRemoteOk, secondRemoteOk) || (appMember && !jobSeat && currentIntent && professionalOptIn && acceptsOneToOne && contactOpen && noOpenOpportunity && secondEligible && (sameMarket || (firstRemoteOk && secondRemoteOk)));
}

/** Story: Meet another member who wants a cofounder / Two eligible peers must share a home market or both opt in to remote matching (spec/careerCofounder.md) @throws {never} */
//@ pure
export function lawCrossMarketCofounderRequiresMutualRemoteOptIn(firstEligible: boolean, secondEligible: boolean, firstRemoteOk: boolean, secondRemoteOk: boolean): boolean {
  //@ ensures \result === true
  return !(!firstRemoteOk || !secondRemoteOk) || !careerCofounderMayPair(firstEligible, secondEligible, false, firstRemoteOk, secondRemoteOk);
}
