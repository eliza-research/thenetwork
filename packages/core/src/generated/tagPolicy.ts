// GENERATED from spec/tagPolicy.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny

/** Story: Keep tags private when sensitive and firewalled by lane / Sensitive tags always stay in the private scope (spec/tagPolicy.md) */
export type TagFacet = "FacetInterest" | "FacetSkill" | "FacetServiceType" | "FacetJobType" | "FacetGigType" | "FacetWorkMode" | "FacetLanguage" | "FacetNationality" | "FacetEthnicity" | "FacetHousingType" | "FacetPet" | "FacetEventType" | "FacetClassType" | "FacetArtType" | "FacetMusicType" | "FacetRentalCategory" | "FacetLovePreference" | "FacetLifestyle";
/** Story: Keep tags private when sensitive and firewalled by lane / Sensitive tags always stay in the private scope (spec/tagPolicy.md) */
export type TagScope = "MatchableTag" | "AgentPrivateTag";
/** Story: Keep tags private when sensitive and firewalled by lane / Sensitive tags always stay in the private scope (spec/tagPolicy.md) */
export type TagFilterMode = "FilterHard" | "FilterSoft" | "FilterInfo";
/** Story: Keep tags private when sensitive and firewalled by lane / Sensitive tags always stay in the private scope (spec/tagPolicy.md) */
export type TagProvenance = "ProvenanceExplicit" | "ProvenanceConnected" | "ProvenanceInferred" | "ProvenanceVouched";
/** Story: Keep tags private when sensitive and firewalled by lane / Sensitive tags always stay in the private scope (spec/tagPolicy.md) */
export type TagContext = "TagFriend" | "TagLove" | "TagHire" | "TagGig" | "TagCofounder" | "TagIntro" | "TagMentor" | "TagInvest" | "TagExchange" | "TagHousing";
/** Story: Keep tags private when sensitive and firewalled by lane / Lane firewalls block protected traits in work, housing, and minor matching (spec/tagPolicy.md) */
export type ProtectedCulturalFacetTagFacet = Extract<TagFacet, "FacetNationality" | "FacetEthnicity">;
/** Story: Keep tags private when sensitive and firewalled by lane / Lane firewalls block protected traits in work, housing, and minor matching (spec/tagPolicy.md) */
export type AdultOnlyFacetTagFacet = Extract<TagFacet, "FacetServiceType" | "FacetJobType" | "FacetGigType" | "FacetHousingType" | "FacetRentalCategory" | "FacetLovePreference">;
/** Story: Keep tags private when sensitive and firewalled by lane / Lane firewalls block protected traits in work, housing, and minor matching (spec/tagPolicy.md) */
export type WorkContextTagContext = Extract<TagContext, "TagHire" | "TagGig" | "TagCofounder">;
/** Story: Keep tags private when sensitive and firewalled by lane / Lane firewalls block protected traits in work, housing, and minor matching (spec/tagPolicy.md) */
export type HousingContextTagContext = Extract<TagContext, "TagHousing">;

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/tagPolicy.md","transitions":{},"guards":{},"schemas":{"TagFacet":"Story: Keep tags private when sensitive and firewalled by lane / Sensitive tags always stay in the private scope","TagScope":"Story: Keep tags private when sensitive and firewalled by lane / Sensitive tags always stay in the private scope","TagFilterMode":"Story: Keep tags private when sensitive and firewalled by lane / Sensitive tags always stay in the private scope","TagProvenance":"Story: Keep tags private when sensitive and firewalled by lane / Sensitive tags always stay in the private scope","TagContext":"Story: Keep tags private when sensitive and firewalled by lane / Sensitive tags always stay in the private scope","ProtectedCulturalFacetTagFacet":"Story: Keep tags private when sensitive and firewalled by lane / Lane firewalls block protected traits in work, housing, and minor matching","AdultOnlyFacetTagFacet":"Story: Keep tags private when sensitive and firewalled by lane / Lane firewalls block protected traits in work, housing, and minor matching","WorkContextTagContext":"Story: Keep tags private when sensitive and firewalled by lane / Lane firewalls block protected traits in work, housing, and minor matching","HousingContextTagContext":"Story: Keep tags private when sensitive and firewalled by lane / Lane firewalls block protected traits in work, housing, and minor matching"}};

/** Story: Keep tags private when sensitive and firewalled by lane / Sensitive tags always stay in the private scope (spec/tagPolicy.md) */
export const maxActiveTagsPerMember: number = 50;
/** Story: Keep tags private when sensitive and firewalled by lane / Sensitive tags always stay in the private scope (spec/tagPolicy.md) */
export const maxTagsPerListing: number = 10;

/** Story: Keep tags private when sensitive and firewalled by lane / Sensitive tags always stay in the private scope (spec/tagPolicy.md) @throws {never} */
//@ pure
export function tagScopeFor(isSensitive: boolean): TagScope {
  return isSensitive ? "AgentPrivateTag" : "MatchableTag";
}

/** Story: Keep tags private when sensitive and firewalled by lane / Sensitive tags always stay in the private scope (spec/tagPolicy.md) @throws {never} */
//@ pure
export function lawSensitiveAlwaysAgentPrivate(isSensitive: boolean): boolean {
  //@ ensures \result === true
  return !isSensitive || tagScopeFor(isSensitive) === "AgentPrivateTag";
}

/** Story: Keep tags private when sensitive and firewalled by lane / Lane firewalls block protected traits in work, housing, and minor matching (spec/tagPolicy.md) @throws {never} */
//@ pure
export function isProtectedCulturalFacet(facet: TagFacet): boolean {
  return facet === "FacetNationality" || facet === "FacetEthnicity";
}

/** Story: Keep tags private when sensitive and firewalled by lane / Lane firewalls block protected traits in work, housing, and minor matching (spec/tagPolicy.md) @throws {never} */
//@ pure
export function isAdultOnlyFacet(facet: TagFacet): boolean {
  return facet === "FacetLovePreference" || facet === "FacetJobType" || facet === "FacetGigType" || facet === "FacetServiceType" || facet === "FacetHousingType" || facet === "FacetRentalCategory";
}

/** Story: Keep tags private when sensitive and firewalled by lane / Lane firewalls block protected traits in work, housing, and minor matching (spec/tagPolicy.md) @throws {never} */
//@ pure
export function isWorkContext(ctx: TagContext): boolean {
  return ctx === "TagHire" || ctx === "TagGig" || ctx === "TagCofounder";
}

/** Story: Keep tags private when sensitive and firewalled by lane / Lane firewalls block protected traits in work, housing, and minor matching (spec/tagPolicy.md) @throws {never} */
//@ pure
export function isHousingContext(ctx: TagContext): boolean {
  return ctx === "TagHousing";
}

/** Story: Keep tags private when sensitive and firewalled by lane / Lane firewalls block protected traits in work, housing, and minor matching (spec/tagPolicy.md) @throws {never} */
//@ pure
export function tagFacetAllowedInLane(facet: TagFacet, ctx: TagContext, filterMode: TagFilterMode, provenance: TagProvenance, isMinor: boolean, culturalOptIn: boolean): boolean {
  return filterMode === "FilterHard" && provenance === "ProvenanceInferred" ? false : (isMinor ? ctx === "TagFriend" && !isAdultOnlyFacet(facet) && !isProtectedCulturalFacet(facet) : (facet === "FacetLovePreference" ? ctx === "TagLove" : (isProtectedCulturalFacet(facet) ? !isWorkContext(ctx) && !isHousingContext(ctx) && ctx !== "TagExchange" && culturalOptIn && provenance === "ProvenanceExplicit" : (facet === "FacetJobType" || facet === "FacetGigType" ? isWorkContext(ctx) || ctx === "TagIntro" || ctx === "TagMentor" || ctx === "TagInvest" : (facet === "FacetHousingType" ? ctx === "TagHousing" || ctx === "TagExchange" || ctx === "TagFriend" : true)))));
}

/** Story: Keep tags private when sensitive and firewalled by lane / Lane firewalls block protected traits in work, housing, and minor matching (spec/tagPolicy.md) @throws {never} */
//@ pure
export function lawNoProtectedTraitInHousingOrWork(facet: TagFacet, ctx: TagContext, filterMode: TagFilterMode, provenance: TagProvenance, isMinor: boolean, culturalOptIn: boolean): boolean {
  //@ ensures \result === true
  return !(isProtectedCulturalFacet(facet) && (isWorkContext(ctx) || isHousingContext(ctx) || ctx === "TagExchange")) || !tagFacetAllowedInLane(facet, ctx, filterMode, provenance, isMinor, culturalOptIn);
}

/** Story: Keep tags private when sensitive and firewalled by lane / Lane firewalls block protected traits in work, housing, and minor matching (spec/tagPolicy.md) @throws {never} */
//@ pure
export function lawNoAdultFacetForMinors(facet: TagFacet, ctx: TagContext, filterMode: TagFilterMode, provenance: TagProvenance, culturalOptIn: boolean): boolean {
  //@ ensures \result === true
  return !(isAdultOnlyFacet(facet) || isProtectedCulturalFacet(facet)) || !tagFacetAllowedInLane(facet, ctx, filterMode, provenance, true, culturalOptIn);
}

/** Story: Keep tags private when sensitive and firewalled by lane / Lane firewalls block protected traits in work, housing, and minor matching (spec/tagPolicy.md) @throws {never} */
//@ pure
export function lawNoInferredCulturalPref(facet: TagFacet, ctx: TagContext, filterMode: TagFilterMode, isMinor: boolean, culturalOptIn: boolean): boolean {
  //@ ensures \result === true
  return !isProtectedCulturalFacet(facet) || !tagFacetAllowedInLane(facet, ctx, filterMode, "ProvenanceInferred", isMinor, culturalOptIn);
}

/** Story: Keep tags private when sensitive and firewalled by lane / Lane firewalls block protected traits in work, housing, and minor matching (spec/tagPolicy.md) @throws {never} */
//@ pure
export function lawLovePrefOnlyInDate(ctx: TagContext, filterMode: TagFilterMode, provenance: TagProvenance, isMinor: boolean, culturalOptIn: boolean): boolean {
  //@ ensures \result === true
  return !tagFacetAllowedInLane("FacetLovePreference", ctx, filterMode, provenance, isMinor, culturalOptIn) || (ctx === "TagLove" && !isMinor);
}
