# Local exchange policy

This library holds pure rules for adult local exchange listings, in-search-of (ISO) requests, swaps, and community classifieds on The Network (`ntwrk`). Every listing or ISO requires an adult member, thread-direct command authority, Fair Housing Act (FHA) compliance, quality-tier posting caps, bounded renewals, and review before peer contact.

## Story: Exchange housing, items, rentals, and local services safely among adults

> As an adult Network member, I want to post or seek local housing, items, rentals, and services with clear pricing, safety limits, Fair Housing compliance, and zero minor exposure.

### Local exchange is strictly for adults, direct thread commands, and reviewed peer contact

Only members with a usable adult age (`matchableAge`) may participate in local exchange. Only direct messages written by the member in the conversation thread (`source == "thread"`) may publish, pause, renew, or close a listing; assistant-submitted profile text (`"mcp"`) never publishes a listing directly. Every peer contact generated from local exchange requires review (`exchangeContactRequiresReview == true`). Unvetted childcare and cold paid rideshare are refused subcategories.

```quint
import memberAge as Age from "./memberAge"
import qualityAndLeague as Quality from "./qualityAndLeague"

type ExchangeCategory = ExHousing | ExItems | ExServices | ExRentals | ExCommunityAdult
type ExchangeSubCategory =
  | SubHousingApt
  | SubHousingRoomShared
  | SubHousingRoommateSearch
  | SubHousingSublet
  | SubHousingSwap
  | SubHousingParking
  | SubItemsGeneral
  | SubItemsFree
  | SubItemsTickets
  | SubServicesGeneral
  | SubRentalsGear
  | SubRentalsSpace
  | SubCommunityAdult
  | SubChildcareRefused
  | SubRideshareRefused
type ExchangeMode = ExFree | ExSwap | ExPaidInPerson | ExSplitCost | ExIso
type ExchangeSide = ExOffering | ExSeeking

pure val exchangeContactRequiresReview: bool = true
pure val exchangeMaxRenewals: int = 2
pure val exchangeMaxPriceProbationaryCents: int = 25000
pure val exchangeMaxActiveProbationary: int = 2
pure val exchangeMaxActiveStandard: int = 8
pure val exchangeMaxActiveHighSignal: int = 15

pure def exchangeAgeAllowed(age: int): bool =
  Age::matchableAge(age)

pure def exchangeCommandAllowed(source: str): bool =
  source == "thread"

pure def exchangeSubCategoryRefused(subCat: ExchangeSubCategory): bool =
  subCat == SubChildcareRefused or subCat == SubRideshareRefused

pure val ageValues = Set(12, 13, 17, 18, 28, 121)
pure val sourceValues = Set("thread", "mcp", "webhook", "")

pure def lawMinorNeverInExchange(age: int): bool =
  age < Age::adultAge implies not(exchangeAgeAllowed(age))

pure def lawAssistantNeverPublishesListing(source: str): bool =
  source != "thread" implies not(exchangeCommandAllowed(source))
```

### Shared-living gender preferences, zero-price free/swap modes, tier limits, and renewals obey strict bounds

Under the Fair Housing Act, a gender preference is permitted only for shared living (`SubHousingRoomShared` or `SubHousingRoommateSearch`) and never for whole-unit rentals, sublets, parking, items, services, or rentals. Free and swap listings must have a price of zero cents. Quarantined members cannot post. Probationary members (`Q1Probationary`) cannot post housing or rentals, are capped at 250 US dollars (25,000 cents), and may hold fewer than 2 active listings. Standard members (`Q2Standard`) may hold fewer than 8 active listings, and high-signal members (`Q3HighSignal`) may hold fewer than 15. A listing not removed for safety may renew at most twice. Offering pairs with Seeking, and two Swaps may pair with each other.

```quint
pure def exchangeGenderPrefAllowed(subCat: ExchangeSubCategory): bool =
  subCat == SubHousingRoomShared or subCat == SubHousingRoommateSearch

pure def exchangePriceAllowed(mode: ExchangeMode, priceCents: int): bool =
  if (mode == ExFree or mode == ExSwap) priceCents == 0
  else priceCents >= 0

pure def exchangeListingAllowedForTier(
  qualityBand: Quality::QualityBand,
  priceCents: int,
  category: ExchangeCategory,
  activeCount: int
): bool =
  if (qualityBand == Quality::Q0Quarantine) false
  else if (qualityBand == Quality::Q1Probationary)
    category != ExHousing
      and category != ExRentals
      and priceCents >= 0
      and priceCents <= exchangeMaxPriceProbationaryCents
      and activeCount >= 0
      and activeCount < exchangeMaxActiveProbationary
  else if (qualityBand == Quality::Q2Standard)
    priceCents >= 0 and activeCount >= 0 and activeCount < exchangeMaxActiveStandard
  else
    priceCents >= 0 and activeCount >= 0 and activeCount < exchangeMaxActiveHighSignal

pure def exchangeRenewalAllowed(renewalCount: int, isActiveOrExpired: bool, safetyRemoved: bool): bool =
  not(safetyRemoved) and isActiveOrExpired and renewalCount >= 0 and renewalCount < exchangeMaxRenewals

pure def exchangeSidesCompatible(modeA: ExchangeMode, sideA: ExchangeSide, modeB: ExchangeMode, sideB: ExchangeSide): bool =
  (sideA == ExOffering and sideB == ExSeeking)
    or (sideA == ExSeeking and sideB == ExOffering)
    or (modeA == ExSwap and modeB == ExSwap)

pure val priceCentsValues = Set(-1, 0, 1000, 25000, 25001, 200000)
pure val activeCountValues = Set(-1, 0, 1, 2, 7, 8, 14, 15)
pure val renewalCountValues = Set(-1, 0, 1, 2, 3)

pure def lawFhaGenderPrefOnlySharedLiving(subCat: ExchangeSubCategory): bool =
  exchangeGenderPrefAllowed(subCat) implies (subCat == SubHousingRoomShared or subCat == SubHousingRoommateSearch)

pure def lawProbationaryCannotPostHousingOrRentals(priceCents: int, activeCount: int): bool =
  not(exchangeListingAllowedForTier(Quality::Q1Probationary, priceCents, ExHousing, activeCount))
    and not(exchangeListingAllowedForTier(Quality::Q1Probationary, priceCents, ExRentals, activeCount))

pure def lawFreeOrSwapHasZeroPrice(mode: ExchangeMode, priceCents: int): bool =
  ((mode == ExFree or mode == ExSwap) and exchangePriceAllowed(mode, priceCents)) implies priceCents == 0

pure def lawExchangeSidesSymmetric(modeA: ExchangeMode, sideA: ExchangeSide, modeB: ExchangeMode, sideB: ExchangeSide): bool =
  exchangeSidesCompatible(modeA, sideA, modeB, sideB) iff exchangeSidesCompatible(modeB, sideB, modeA, sideA)
```
