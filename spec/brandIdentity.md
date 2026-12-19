# Brand identity

Four public sites share one backend: ntwrk.party (The Network), slop.date, peon.biz and friends.help. This spec owns the brand data of each site and the rules that keep each brand separate. The landing page and the page set ([landing entry](./landingEntry.md), [site pages](./sitePages.md)) read their brand data from here. The site build, the shared React components and the platform app registry own the files, the markup and the text messages.

## Story: Know which app I am joining

> As a person who opens one of the sites, I want the name, domain, logo, color and headline to tell me which app I am joining, so that I give my number to the app that I chose.

### Each site has one brand record with its name, domain, app, keyword, join mode, accent, logo and headline

The brand record is the only data that differs between the four sites. The name is the text in the header mark and the title of the landing page. The other pages put the name after the page name in their titles. The keyword is the word that joins the app on the shared text line. The headline has three parts: the text before the highlighted word, the highlighted word, and the text after it. The skill name is the folder of the app's agent skill.

```quint
type AppKey = Ntwrk | Love | Career | Friendship
type JoinMode = InviteOnly | OpenJoin
type Accent = Black | Chartreuse | Orange | Green
type LogoMark = GraphMark | HeartMark | NecktieMark | TwoCirclesMark
type Brand = {
  app: AppKey,
  name: str,
  domain: str,
  keyword: str,
  joinMode: JoinMode,
  accent: Accent,
  logo: LogoMark,
  headlineLead: str,
  headlineMark: str,
  headlineTail: str,
  skillName: str,
}

pure val appKeys: List[AppKey] = List(Ntwrk, Love, Career, Friendship)
pure val joinModes: List[JoinMode] = List(InviteOnly, OpenJoin)
pure val accents: List[Accent] = List(Black, Chartreuse, Orange, Green)
pure val logoMarks: List[LogoMark] = List(GraphMark, HeartMark, NecktieMark, TwoCirclesMark)

pure val ntwrkBrand: Brand = {
  app: Ntwrk, name: "The Network", domain: "ntwrk.party", keyword: "network", joinMode: InviteOnly,
  accent: Black, logo: GraphMark, headlineLead: "Build your ", headlineMark: "network", headlineTail: ".",
  skillName: "ntwrk-party",
}
pure val loveBrand: Brand = {
  app: Love, name: "slop.date", domain: "slop.date", keyword: "slop", joinMode: OpenJoin,
  accent: Chartreuse, logo: HeartMark, headlineLead: "Let your agent find you the perfect ", headlineMark: "date", headlineTail: ".",
  skillName: "slop-date",
}
pure val careerBrand: Brand = {
  app: Career, name: "peon.biz", domain: "peon.biz", keyword: "peon", joinMode: OpenJoin,
  accent: Orange, logo: NecktieMark, headlineLead: "Let your agent find you the perfect ", headlineMark: "job", headlineTail: ".",
  skillName: "peon-biz",
}
pure val friendshipBrand: Brand = {
  app: Friendship, name: "friends.help", domain: "friends.help", keyword: "friends", joinMode: OpenJoin,
  accent: Green, logo: TwoCirclesMark, headlineLead: "Let your agent find your best ", headlineMark: "friends", headlineTail: ".",
  skillName: "friends-help",
}

pure def brandFor(app: AppKey): Brand =
  if (app == Ntwrk) ntwrkBrand
  else if (app == Love) loveBrand
  else if (app == Career) careerBrand
  else friendshipBrand

pure def lawBrandNamesItsApp(app: AppKey): bool = brandFor(app).app == app
```

### Two sites never share a name, domain, keyword, accent, logo or skill

A person can tell the sites apart by each item of the brand. The shared text line can route a first message by its keyword to one app only.

```quint
pure def lawBrandsAreDistinct(a: AppKey, b: AppKey): bool =
  val x = brandFor(a)
  val y = brandFor(b)
  a != b implies (
    x.name != y.name and x.domain != y.domain and x.keyword != y.keyword and
    x.accent != y.accent and x.logo != y.logo and x.skillName != y.skillName
  )
```

### Each app has one design-system brand

The design system keeps the tokens of each brand in one folder. The name of the folder is also the `data-brand` value of the page. This rule is the only map from an app to its design-system brand. The site build, the shared components, the connector pages and the design-system build read it from here.

```quint
pure def designBrandId(app: AppKey): str =
  if (app == Ntwrk) "network"
  else if (app == Love) "love"
  else if (app == Career) "career"
  else "friendship"

pure def lawDesignBrandIdsAreDistinct(a: AppKey, b: AppKey): bool =
  a != b implies designBrandId(a) != designBrandId(b)
```

### Only The Network asks for an invitation

ntwrk.party is invite-only. slop.date, peon.biz and friends.help are open to every person who is old enough to join.

```quint
pure def lawOnlyTheNetworkIsInviteOnly(app: AppKey): bool =
  (brandFor(app).joinMode == InviteOnly) iff (app == Ntwrk)
```

### Each accent has one color for light mode and one for dark mode

The accent fills the highlighted word of the headline and the Copy button, and it is the theme color of the browser. The ink color is the text color on the accent. The Network and friends.help change the accent in dark mode. slop.date and peon.biz use their bright color as the accent in dark mode only. In light mode their accent is the dark ink and the bright color is the text on it, because the bright color on the light page does not meet the WCAG AA contrast ratio of 3:1 for controls. The design-system tokens `primary` and `primary-foreground` of each brand have these values.

```quint
type AccentTokens = { light: str, lightInk: str, dark: str, darkInk: str }

pure def accentTokens(accent: Accent): AccentTokens =
  if (accent == Black) { light: "oklch(0.16 0 0)", lightInk: "oklch(0.985 0 0)", dark: "oklch(0.96 0 0)", darkInk: "oklch(0.15 0 0)" }
  else if (accent == Chartreuse) { light: "oklch(0.2 0.04 118)", lightInk: "oklch(0.91 0.2 118)", dark: "oklch(0.91 0.2 118)", darkInk: "oklch(0.2 0.04 118)" }
  else if (accent == Orange) { light: "oklch(0.2 0.04 62)", lightInk: "oklch(0.78 0.16 62)", dark: "oklch(0.78 0.16 62)", darkInk: "oklch(0.2 0.04 62)" }
  else { light: "oklch(0.5 0.13 150)", lightInk: "oklch(0.985 0 0)", dark: "oklch(0.72 0.17 150)", darkInk: "oklch(0.17 0.04 150)" }

pure def lawAccentInkDiffersFromAccent(accent: Accent): bool =
  val t = accentTokens(accent)
  t.light != t.lightInk and t.dark != t.darkInk
```

## Story: Each site keeps its own brand

> As a person who uses one app, I want its site to show only that app, so that no site tells anyone which other apps my number uses.

### An app site keeps its own brand and names The Network only on unified signup and lanes surfaces

slop.date, peon.biz and friends.help name only themselves on their landing page, legal pages, not-found page, agent skill and skill catalog, and never name another sibling app on any surface. There are four exceptions. The support address help@ntwrk.party can show on every surface, because it is the only inbox that receives mail. The agent skill of an app can also name the connector endpoint of that app, because ntwrk.party serves the connector of every app ([agent entry](./agentEntry.md)). This endpoint is `https://ntwrk.party/mcp/<app>`, and `https://ntwrk.party/mcp/<app>/openai` in ChatGPT. The path uses the public keyword `slop`, `peon` or `friends`. The agent skill of an app can also name the page where the person sees and removes the access of an agent, `https://ntwrk.party/oauth/consents`, because the person gives that access on ntwrk.party. The unified signup surface (`JoinSurface`) and the one-step lanes surface (`LanesSurface`) may name "The Network" and the generic lane labels (`Dating`, `Friends`, `Work`), while never naming sibling app domains (`slop.date`, `peon.biz`, `friends.help`). The skill names only the endpoint of its own app, and it does not name The Network in other words. The skill of The Network names its own endpoint, `https://ntwrk.party/mcp`.

```quint
type Surface = LandingSurface | LegalSurface | NotFoundSurface | JoinSurface | LanesSurface | SkillSurface | CatalogSurface

pure val supportEmail = "help@ntwrk.party"

pure val agentAccessPage = "https://ntwrk.party/oauth/consents"

pure def connectorEndpoint(app: AppKey): str =
  if (app == Ntwrk) "https://ntwrk.party/mcp"
  else if (app == Love) "https://ntwrk.party/mcp/slop"
  else if (app == Career) "https://ntwrk.party/mcp/peon"
  else "https://ntwrk.party/mcp/friends"

pure def openaiConnectorEndpoint(app: AppKey): str =
  if (app == Ntwrk) "https://ntwrk.party/mcp/openai"
  else if (app == Love) "https://ntwrk.party/mcp/slop/openai"
  else if (app == Career) "https://ntwrk.party/mcp/peon/openai"
  else "https://ntwrk.party/mcp/friends/openai"

pure def hubTextsOnAppSurface(site: AppKey, surface: Surface): List[str] =
  if (surface == SkillSurface) List(supportEmail, agentAccessPage, openaiConnectorEndpoint(site), connectorEndpoint(site))
  else List(supportEmail)

pure def isUnifiedAccountSurface(surface: Surface): bool =
  surface == JoinSurface or surface == LanesSurface

pure def lawAppEndpointsAreDistinct(a: AppKey, b: AppKey): bool =
  a != b implies (connectorEndpoint(a) != connectorEndpoint(b) and openaiConnectorEndpoint(a) != openaiConnectorEndpoint(b)
    and connectorEndpoint(a) != openaiConnectorEndpoint(b))

pure def lawOnlyTheSkillNamesTheEndpoint(site: AppKey, surface: Surface): bool =
  surface != SkillSurface implies hubTextsOnAppSurface(site, surface) == List(supportEmail)

pure def mayName(site: AppKey, named: AppKey, surface: Surface): bool =
  site == named
    or (named == Ntwrk and isUnifiedAccountSurface(surface))
    or (site == Ntwrk and (surface == LegalSurface or surface == CatalogSurface))

pure def lawAppSiteNeverNamesTheNetworkOnBrandSurfaces(site: AppKey, surface: Surface): bool =
  (site != Ntwrk and not(isUnifiedAccountSurface(surface))) implies not(mayName(site, Ntwrk, surface))

pure def lawUnifiedAccountSurfaceMayNameTheNetwork(site: AppKey, surface: Surface): bool =
  isUnifiedAccountSurface(surface) implies mayName(site, Ntwrk, surface)

pure def lawAppSiteNamesNoOtherApp(site: AppKey, named: AppKey, surface: Surface): bool =
  (site != Ntwrk and named != site and named != Ntwrk) implies not(mayName(site, named, surface))
```

### ntwrk.party names no app on its landing page, its not-found page or its own skill

The landing page of The Network names no app. Only its legal pages and its skill catalog list the apps: the text messaging terms tell a person that STOP stops every app on the number, and the catalog lists the skill of each app.

```quint
pure def lawHubLandingNamesNoApp(named: AppKey, surface: Surface): bool =
  (named != Ntwrk and surface != LegalSurface and surface != CatalogSurface) implies not(mayName(Ntwrk, named, surface))
```

## Story: One component set for every brand

> As the owner of the four sites, I want every site to use the same components with different brand data, so that a fix or a design change reaches all four sites at the same time.

### Every site uses the same parts, and only peon.biz adds the browser join flow

The four sites use the same header mark, headline, prompt field, agent row, Messages entry, status line, footer, legal text and not-found notice. Each part, the logo included, gets its brand only from the brand record and the accent tokens of the site's brand. Every part of one site takes the same accent tokens, and no part holds a color of its own for one brand. peon.biz is the only site that keeps a browser join flow.

```quint
type SharedPart = PartMark | PartHeadline | PartPrompt | PartAgentRow | PartMessages | PartStatus |
  PartFooter | PartLegalText | PartNotFound | PartJoinFlow

pure def siteUsesPart(app: AppKey, part: SharedPart): bool = part != PartJoinFlow or app == Career

pure def lawSitesShareParts(a: AppKey, b: AppKey, part: SharedPart): bool =
  siteUsesPart(a, part) != siteUsesPart(b, part) implies (part == PartJoinFlow and (a == Career or b == Career))

pure def partTokens(app: AppKey, part: SharedPart): AccentTokens = accentTokens(brandFor(app).accent)

pure def lawPartsTakeTheBrandTokens(app: AppKey, part: SharedPart, other: SharedPart): bool =
  partTokens(app, part) == partTokens(app, other) and partTokens(app, part) == accentTokens(brandFor(app).accent)
```

### The focus ring, the hover fill, the state colors and the inverse surface obey fixed color rules

The focus ring has the accent color of each theme, so that the token `ring` is equal to the token `primary`. The hover fill `accent` has the hue of the accent, or no hue when the accent has no hue. The hover fill is not near the accent color. The state colors `ok`, `warn`, `info` and `destructive` are not near the accent color, so that a person can tell a state from the main action. Near means an OKLab distance that is less than the floor. The inverse surface `inverse` is the fill of the Messages entry and of a tooltip. Its text `inverse-foreground` has a contrast ratio of 4.5:1 or more on it. The inverse surface has a contrast ratio of 3:1 or more on the page, so that a person can see its edge (WCAG 1.4.11). The design-system build measures each value and gives the measurement to these rules. The floors are in thousandths of an OKLab distance and in tenths of a contrast ratio.

```quint
type StateColor = OkColor | WarnColor | InfoColor | DestructiveColor

pure val stateColors: List[StateColor] = List(OkColor, WarnColor, InfoColor, DestructiveColor)

pure def stateToken(color: StateColor): str =
  if (color == OkColor) "ok"
  else if (color == WarnColor) "warn"
  else if (color == InfoColor) "info"
  else "destructive"

pure val nearColorFloorPermille: int = 100
pure val inverseTextContrastFloorTenths: int = 45
pure val inverseEdgeContrastFloorTenths: int = 30

pure def ringIsTheAccent(ring: str, primary: str): bool = ring == primary

pure def colorIsClearOfAccent(distancePermille: int): bool = distancePermille >= nearColorFloorPermille

pure def hoverFillIsClear(distancePermille: int, sameHue: bool): bool =
  sameHue and colorIsClearOfAccent(distancePermille)

pure def inverseIsReadable(textContrastTenths: int, edgeContrastTenths: int): bool =
  textContrastTenths >= inverseTextContrastFloorTenths and edgeContrastTenths >= inverseEdgeContrastFloorTenths

pure def lawRingEqualsTheAccent(color: str): bool = ringIsTheAccent(color, color)

pure def lawTheAccentIsNeverClearOfItself(sameHue: bool): bool =
  not(colorIsClearOfAccent(0)) and not(hoverFillIsClear(0, sameHue))

pure def lawStateTokensAreDistinct(a: StateColor, b: StateColor): bool =
  a != b implies stateToken(a) != stateToken(b)

pure def lawInverseNeedsBothContrasts(textContrastTenths: int, edgeContrastTenths: int): bool =
  inverseIsReadable(textContrastTenths, edgeContrastTenths) implies
    (textContrastTenths >= 45 and edgeContrastTenths >= 30)
```

### The logo and the favicon take only tokens, and the favicon has one variant for each color scheme

Each logo has a tile under it. GraphMark, HeartMark and NecktieMark have a tile in the accent color. TwoCirclesMark has a tile in the page color, so that the header shows no change, and a browser tab bar of a different color shows the two circles on that tile. The logo uses no current text color. The favicon is the logo in the colors of one color scheme. The page links the light favicon with no media condition, so that a browser that ignores the condition shows the light favicon. The page then links the dark favicon with the dark media condition.

```quint
type MarkFill = PrimaryFill | BackgroundFill
type ColorScheme = LightScheme | DarkScheme

pure val colorSchemes: List[ColorScheme] = List(LightScheme, DarkScheme)

pure def markTileFill(logo: LogoMark): MarkFill =
  if (logo == TwoCirclesMark) BackgroundFill else PrimaryFill

pure def faviconMedia(scheme: ColorScheme): str =
  if (scheme == LightScheme) "" else "(prefers-color-scheme: dark)"

pure def lawOnlyTheTwoCirclesTileTakesThePageColor(logo: LogoMark): bool =
  (markTileFill(logo) == BackgroundFill) iff (logo == TwoCirclesMark)

pure def lawLightFaviconHasNoCondition(scheme: ColorScheme): bool =
  (faviconMedia(scheme) == "") iff (scheme == LightScheme)
```
