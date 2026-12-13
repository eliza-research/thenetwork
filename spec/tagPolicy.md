# Tag policy and lane firewalls

This library holds pure rules for the eighteen canonical tag facets, their privacy scopes, and the firewalls that control where each facet may enter matching. Every rule uses enumerations, integers, and booleans only. Minors never receive adult facets or protected cultural traits, and work and housing lanes never admit protected traits.

## Story: Keep tags private when sensitive and firewalled by lane

> As a member, I want sensitive facts kept private, protected traits kept out of work, housing, and minor matching, and dating preferences kept strictly inside dating.

### Sensitive tags always stay in the private scope

The system assigns every tag a privacy scope. A sensitive tag (health, finances, religion, sexuality, relationship status, or children) always receives `AgentPrivateTag` and never enters `MatchableTag`. A member can keep at most fifty active tags, and a listing can carry at most ten tags.

Count the combined set of saved lane chips and app tags by canonical ID and polarity. A chip has polarity `has`. Count private tags toward the limit. A change can remove tags or update existing ones at the limit. Lock the member before counting and adding. Apply explicit removals before additions. An inferred tag must never replace a confirmed tag.

The lanes page and a connected assistant with profile read access show saved public chips and the current app’s confirmed, matchable `has` tags. Apply age and privacy checks before returning them. Keep inferred and private tags out of those views. A page save must not copy an app-only tag into the shared list. Removing a public chip removes its matching entry for the current app. A direct removal or an approved assistant removal also removes the chip.

```quint
type TagFacet =
  | FacetInterest
  | FacetSkill
  | FacetServiceType
  | FacetJobType
  | FacetGigType
  | FacetWorkMode
  | FacetLanguage
  | FacetNationality
  | FacetEthnicity
  | FacetHousingType
  | FacetPet
  | FacetEventType
  | FacetClassType
  | FacetArtType
  | FacetMusicType
  | FacetRentalCategory
  | FacetDatingPreference
  | FacetLifestyle

type TagScope = MatchableTag | AgentPrivateTag
type TagFilterMode = FilterHard | FilterSoft | FilterInfo
type TagProvenance = ProvenanceExplicit | ProvenanceConnected | ProvenanceInferred | ProvenanceVouched
type TagContext =
  | TagFriend
  | TagDate
  | TagHire
  | TagGig
  | TagCofounder
  | TagIntro
  | TagMentor
  | TagInvest
  | TagExchange
  | TagHousing

pure val maxActiveTagsPerMember: int = 50
pure val maxTagsPerListing: int = 10

pure def tagScopeFor(isSensitive: bool): TagScope =
  if (isSensitive) AgentPrivateTag else MatchableTag

pure def lawSensitiveAlwaysAgentPrivate(isSensitive: bool): bool =
  isSensitive implies tagScopeFor(isSensitive) == AgentPrivateTag
```

### Lane firewalls block protected traits in work, housing, and minor matching

Protected cultural facets (`FacetNationality` and `FacetEthnicity`) are never allowed in work contexts (`TagHire`, `TagGig`, `TagCofounder`), housing (`TagHousing`), general exchange (`TagExchange`), or any minor context. Outside those contexts, a protected cultural facet is allowed only when the member explicitly stated it (`ProvenanceExplicit`) and cultural preference opt-in is enabled. Dating preferences (`FacetDatingPreference`) are allowed only for adults in `TagDate`. Adult-only facets (`FacetDatingPreference`, `FacetJobType`, `FacetGigType`, `FacetServiceType`, `FacetHousingType`, `FacetRentalCategory`) are never allowed for minors. Inferred tags never act as hard filters.

```quint
pure def isProtectedCulturalFacet(facet: TagFacet): bool =
  facet == FacetNationality or facet == FacetEthnicity

pure def isAdultOnlyFacet(facet: TagFacet): bool =
  facet == FacetDatingPreference
    or facet == FacetJobType
    or facet == FacetGigType
    or facet == FacetServiceType
    or facet == FacetHousingType
    or facet == FacetRentalCategory

pure def isWorkContext(ctx: TagContext): bool =
  ctx == TagHire or ctx == TagGig or ctx == TagCofounder

pure def isHousingContext(ctx: TagContext): bool =
  ctx == TagHousing

pure def tagFacetAllowedInLane(
  facet: TagFacet,
  ctx: TagContext,
  filterMode: TagFilterMode,
  provenance: TagProvenance,
  isMinor: bool,
  culturalOptIn: bool
): bool =
  if (filterMode == FilterHard and provenance == ProvenanceInferred) false
  else if (isMinor)
    ctx == TagFriend and not(isAdultOnlyFacet(facet)) and not(isProtectedCulturalFacet(facet))
  else if (facet == FacetDatingPreference)
    ctx == TagDate
  else if (isProtectedCulturalFacet(facet))
    not(isWorkContext(ctx))
      and not(isHousingContext(ctx))
      and ctx != TagExchange
      and culturalOptIn
      and provenance == ProvenanceExplicit
  else if (facet == FacetJobType or facet == FacetGigType)
    isWorkContext(ctx) or ctx == TagIntro or ctx == TagMentor or ctx == TagInvest
  else if (facet == FacetHousingType)
    ctx == TagHousing or ctx == TagExchange or ctx == TagFriend
  else
    true

pure def lawNoProtectedTraitInHousingOrWork(
  facet: TagFacet,
  ctx: TagContext,
  filterMode: TagFilterMode,
  provenance: TagProvenance,
  isMinor: bool,
  culturalOptIn: bool
): bool =
  (isProtectedCulturalFacet(facet) and (isWorkContext(ctx) or isHousingContext(ctx) or ctx == TagExchange))
    implies not(tagFacetAllowedInLane(facet, ctx, filterMode, provenance, isMinor, culturalOptIn))

pure def lawNoAdultFacetForMinors(
  facet: TagFacet,
  ctx: TagContext,
  filterMode: TagFilterMode,
  provenance: TagProvenance,
  culturalOptIn: bool
): bool =
  (isAdultOnlyFacet(facet) or isProtectedCulturalFacet(facet))
    implies not(tagFacetAllowedInLane(facet, ctx, filterMode, provenance, true, culturalOptIn))

pure def lawNoInferredCulturalPref(
  facet: TagFacet,
  ctx: TagContext,
  filterMode: TagFilterMode,
  isMinor: bool,
  culturalOptIn: bool
): bool =
  isProtectedCulturalFacet(facet)
    implies not(tagFacetAllowedInLane(facet, ctx, filterMode, ProvenanceInferred, isMinor, culturalOptIn))

pure def lawDatingPrefOnlyInDate(
  ctx: TagContext,
  filterMode: TagFilterMode,
  provenance: TagProvenance,
  isMinor: bool,
  culturalOptIn: bool
): bool =
  tagFacetAllowedInLane(FacetDatingPreference, ctx, filterMode, provenance, isMinor, culturalOptIn)
    implies (ctx == TagDate and not(isMinor))
```
