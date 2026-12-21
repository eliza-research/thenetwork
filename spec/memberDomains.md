# Member domains

One member account can enable one or more relationship domains: `Love`, `Friendship`, and `Career`. Brands (`NtwrkBrand`, `LoveBrand`, `CareerBrand`, `FriendshipBrand`) are entry doors that set default domains at join time. Age eligibility, photo permission, and the business firewall depend on the domain and the member's age.

The platform shell stores enabled domains per person in `platform.member_domains` and checks these generated decisions before enabling a domain, collecting photos, or sharing data across the business firewall.

## Story: Enable domains safely by brand and age

> As a member joining through any brand door, I want only age-appropriate domains enabled by default, and I want domain toggles, photos, and business data isolation to follow strict age and domain rules.

### Each brand maps to its default set of domains

Love defaults to Love. Career defaults to Career. Friendship defaults to Friendship. The Network defaults to Love, Friendship, and Career.

```quint
type Domain = Love | Friendship | Career
type Brand = NtwrkBrand | LoveBrand | CareerBrand | FriendshipBrand

pure def brandDefaultDomains(brand: Brand): Set[Domain] =
  match brand {
    | LoveBrand => Set(Love)
    | CareerBrand => Set(Career)
    | FriendshipBrand => Set(Friendship)
    | NtwrkBrand => Set(Love, Friendship, Career)
  }
```

### Age determines which domains a member may enable

A person under 13 cannot enable any domain and gets an empty default domain set at join. A minor aged 13 through 17 can only enable Friendship; Love and Career stay unavailable. An adult aged 18 or older may enable any domain. Default domains at join filter the brand defaults by age eligibility. A banned or held member cannot enable any domain.

```quint
pure val ageValues = Set(-1, 0, 12, 13, 15, 17, 18, 25, 65)

pure def domainAllowedForAge(domain: Domain, age: int): bool =
  if (age < 13) false
  else if (age >= 18) true
  else domain == Friendship

pure def defaultDomainsForJoin(brand: Brand, age: int): Set[Domain] =
  brandDefaultDomains(brand).filter(d => domainAllowedForAge(d, age))

pure def canEnableDomain(domain: Domain, age: int, banned: bool, held: bool): bool =
  not(banned) and not(held) and domainAllowedForAge(domain, age)

pure def lawUnder13EmptyDefaults(brand: Brand, domain: Domain, age: int): bool =
  age < 13 implies not(defaultDomainsForJoin(brand, age).contains(domain))

pure def lawUnder13CannotEnableAnyDomain(domain: Domain, age: int, banned: bool, held: bool): bool =
  age < 13 implies not(canEnableDomain(domain, age, banned, held))

pure def lawMinorOnlyFriendship(domain: Domain, age: int, banned: bool, held: bool): bool =
  (age >= 13 and age < 18 and canEnableDomain(domain, age, banned, held)) implies domain == Friendship

pure def lawMinorNeverLoveOrCareer(age: int, banned: bool, held: bool): bool =
  (age >= 13 and age < 18) implies (
    not(canEnableDomain(Love, age, banned, held)) and not(canEnableDomain(Career, age, banned, held))
  )

pure def lawMinorDefaultsOnlyFriendship(brand: Brand, domain: Domain, age: int): bool =
  (age >= 13 and age < 18 and defaultDomainsForJoin(brand, age).contains(domain)) implies domain == Friendship

pure def lawBannedOrHeldCannotEnable(domain: Domain, age: int, banned: bool, held: bool): bool =
  (banned or held) implies not(canEnableDomain(domain, age, banned, held))
```

### Signup lane choice respects age eligibility and falls back to brand defaults

A person can choose which domains to enable during signup. The Network connector form starts with no boxes checked unless the person already supplied a choice in a draft or the current form. The form submits the selection even if it is empty. An empty selection pauses introductions. Other brand forms preselect their own default. When the person supplies a domain choice, only age-eligible domains from that choice are enabled. When no choice is supplied, the brand's age-filtered defaults apply. A person under 13 gets an empty domain set regardless of choice, and a minor aged 13 through 17 can get Friendship only.

```quint
pure val chosenValues: Set[Set[Domain]] = Set(
  Set(),
  Set(Love),
  Set(Friendship),
  Set(Career),
  Set(Love, Friendship),
  Set(Friendship, Career),
  Set(Love, Career),
  Set(Love, Friendship, Career)
)

pure def selectedDomainsForJoin(brand: Brand, chosen: Set[Domain], hasChoice: bool, age: int): Set[Domain] =
  if (age < 13) Set()
  else if (hasChoice) chosen.filter(d => domainAllowedForAge(d, age))
  else defaultDomainsForJoin(brand, age)

pure def lawSelectedUnder13AlwaysEmpty(brand: Brand, chosen: Set[Domain], hasChoice: bool, domain: Domain, age: int): bool =
  age < 13 implies not(selectedDomainsForJoin(brand, chosen, hasChoice, age).contains(domain))

pure def lawSelectedMinorOnlyFriendship(brand: Brand, chosen: Set[Domain], hasChoice: bool, domain: Domain, age: int): bool =
  (age >= 13 and age < 18 and selectedDomainsForJoin(brand, chosen, hasChoice, age).contains(domain)) implies domain == Friendship

pure def lawSelectedMatchesAgeFilter(brand: Brand, chosen: Set[Domain], hasChoice: bool, domain: Domain, age: int): bool =
  selectedDomainsForJoin(brand, chosen, hasChoice, age).contains(domain) implies domainAllowedForAge(domain, age)

pure def lawSelectedNoChoiceMatchesDefault(brand: Brand, chosen: Set[Domain], age: int): bool =
  val selected = selectedDomainsForJoin(brand, chosen, false, age)
  val defaults = defaultDomainsForJoin(brand, age)
  selected.subseteq(defaults) and defaults.subseteq(selected)
```

### Photos apply only to adult dating and the business firewall applies only to business

Photos and looks ratings are allowed only in the Love domain for adults aged 18 or older. Minors never get photos in any domain. The business data firewall applies strictly to the Career domain.

```quint
pure def domainAllowsPhotos(domain: Domain, age: int): bool =
  domain == Love and age >= 18

pure def domainRequiresCareerFirewall(domain: Domain): bool =
  domain == Career

pure def lawMinorNeverPhotos(domain: Domain, age: int): bool =
  age < 18 implies not(domainAllowsPhotos(domain, age))

pure def lawPhotosOnlyAdultLove(domain: Domain, age: int): bool =
  domainAllowsPhotos(domain, age) iff (domain == Love and age >= 18)

pure def lawCareerFirewallStrict(domain: Domain): bool =
  domainRequiresCareerFirewall(domain) iff domain == Career
```
