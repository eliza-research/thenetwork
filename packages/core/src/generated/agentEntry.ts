// GENERATED from spec/agentEntry.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny
import { type AppKey as brandIdentity_AppKey, type JoinMode as brandIdentity_JoinMode, type Accent as brandIdentity_Accent, type LogoMark as brandIdentity_LogoMark, type Brand as brandIdentity_Brand, type AccentTokens as brandIdentity_AccentTokens, type Surface as brandIdentity_Surface, type SharedPart as brandIdentity_SharedPart, type StateColor as brandIdentity_StateColor, type MarkFill as brandIdentity_MarkFill, type ColorScheme as brandIdentity_ColorScheme, appKeys as brandIdentity_appKeys, joinModes as brandIdentity_joinModes, accents as brandIdentity_accents, logoMarks as brandIdentity_logoMarks, ntwrkBrand as brandIdentity_ntwrkBrand, loveBrand as brandIdentity_loveBrand, careerBrand as brandIdentity_careerBrand, friendshipBrand as brandIdentity_friendshipBrand, brandFor as brandIdentity_brandFor, lawBrandNamesItsApp as brandIdentity_lawBrandNamesItsApp, lawBrandsAreDistinct as brandIdentity_lawBrandsAreDistinct, designBrandId as brandIdentity_designBrandId, lawDesignBrandIdsAreDistinct as brandIdentity_lawDesignBrandIdsAreDistinct, lawEverySiteIsOpen as brandIdentity_lawEverySiteIsOpen, accentTokens as brandIdentity_accentTokens, lawAccentInkDiffersFromAccent as brandIdentity_lawAccentInkDiffersFromAccent, supportEmail as brandIdentity_supportEmail, agentAccessPage as brandIdentity_agentAccessPage, connectorEndpoint as brandIdentity_connectorEndpoint, openaiConnectorEndpoint as brandIdentity_openaiConnectorEndpoint, hubTextsOnAppSurface as brandIdentity_hubTextsOnAppSurface, isUnifiedAccountSurface as brandIdentity_isUnifiedAccountSurface, lawAppEndpointsAreDistinct as brandIdentity_lawAppEndpointsAreDistinct, lawOnlyTheSkillNamesTheEndpoint as brandIdentity_lawOnlyTheSkillNamesTheEndpoint, mayName as brandIdentity_mayName, lawAppSiteNeverNamesTheNetworkOnBrandSurfaces as brandIdentity_lawAppSiteNeverNamesTheNetworkOnBrandSurfaces, lawUnifiedAccountSurfaceMayNameTheNetwork as brandIdentity_lawUnifiedAccountSurfaceMayNameTheNetwork, lawAppSiteNamesNoOtherApp as brandIdentity_lawAppSiteNamesNoOtherApp, lawHubLandingNamesNoApp as brandIdentity_lawHubLandingNamesNoApp, siteUsesPart as brandIdentity_siteUsesPart, lawSitesShareParts as brandIdentity_lawSitesShareParts, partTokens as brandIdentity_partTokens, lawPartsTakeTheBrandTokens as brandIdentity_lawPartsTakeTheBrandTokens, stateColors as brandIdentity_stateColors, stateToken as brandIdentity_stateToken, nearColorFloorPermille as brandIdentity_nearColorFloorPermille, inverseTextContrastFloorTenths as brandIdentity_inverseTextContrastFloorTenths, inverseEdgeContrastFloorTenths as brandIdentity_inverseEdgeContrastFloorTenths, ringIsTheAccent as brandIdentity_ringIsTheAccent, colorIsClearOfAccent as brandIdentity_colorIsClearOfAccent, hoverFillIsClear as brandIdentity_hoverFillIsClear, inverseIsReadable as brandIdentity_inverseIsReadable, lawRingEqualsTheAccent as brandIdentity_lawRingEqualsTheAccent, lawTheAccentIsNeverClearOfItself as brandIdentity_lawTheAccentIsNeverClearOfItself, lawStateTokensAreDistinct as brandIdentity_lawStateTokensAreDistinct, lawInverseNeedsBothContrasts as brandIdentity_lawInverseNeedsBothContrasts, colorSchemes as brandIdentity_colorSchemes, markTileFill as brandIdentity_markTileFill, faviconMedia as brandIdentity_faviconMedia, lawOnlyTheTwoCirclesTileTakesThePageColor as brandIdentity_lawOnlyTheTwoCirclesTileTakesThePageColor, lawLightFaviconHasNoCondition as brandIdentity_lawLightFaviconHasNoCondition } from "./brandIdentity.ts";

/** Story: Get from an app site or a text into my own agent / The Claude plugin lists four skills and the OpenAI plugin lists three, and every skill uses the ntwrk.party endpoint of its app (spec/agentEntry.md) */
export type Plugin = "ClaudePlugin" | "OpenAiPlugin";
/** Story: Get from an app site or a text into my own agent / The Claude plugin lists four skills and the OpenAI plugin lists three, and every skill uses the ntwrk.party endpoint of its app (spec/agentEntry.md) */
export type McpEndpoint = "NoEndpoint" | "SiteEndpoint" | "OpenAiEndpoint";
/** Story: Get from an app site or a text into my own agent / The entry decides the route, and the agent loads only the app's own skill (spec/agentEntry.md) */
export type EntryKind = "NoEntry" | "FromSite" | "FromClaudePlugin" | "FromOpenAiPlugin" | "FromSkillCatalog" | "FromUpdateLink";
/** Story: Get from an app site or a text into my own agent / The entry decides the route, and the agent loads only the app's own skill (spec/agentEntry.md) */
export type EntryPhase = "NotArrived" | "InAgent" | "FollowingSkill" | "Explaining" | "UpdateShown" | "NothingNewShown" | "NeedsConnection" | "EntryRefused";
/** Story: Get from an app site or a text into my own agent / The entry decides the route, and the agent loads only the app's own skill (spec/agentEntry.md) */
export type Route = "SkillRoute" | "UpdatesRoute" | "NoRoute";
/** Story: Get from an app site or a text into my own agent / The entry decides the route, and the agent loads only the app's own skill (spec/agentEntry.md) */
export interface Entry { phase: EntryPhase; entry: EntryKind; app: brandIdentity_AppKey; skill: string }
/** Story: Get from an app site or a text into my own agent / An update text links to an assistant only when the person uses one (spec/agentEntry.md) */
export type Channel = "IMessage" | "Sms" | "Telegram";
/** Story: Get from an app site or a text into my own agent / An update text links to an assistant only when the person uses one (spec/agentEntry.md) */
export type LinkedAssistant = "ChatGptAssistant" | "ClaudeAssistant" | "GrokAssistant";
/** Story: Get from an app site or a text into my own agent / An update text links to an assistant only when the person uses one (spec/agentEntry.md) */
export type UpdateDelivery = "InThread" | "AssistantLink" | "ButtonPage";

/** One variant per transition in the spec. */
export type Event =
  | { type: "arrive"; entryKind: EntryKind; app: brandIdentity_AppKey }
  | { type: "resolveSkill"; wantsSignup: boolean }
  | { type: "resolveUpdate"; connected: boolean; referenceOwn: boolean };

export const adapter_rules: { readonly source: string; readonly transitions: Readonly<Record<string, string>>; readonly guards: Readonly<Record<string, string>>; readonly schemas: Readonly<Record<string, string>> } = {"source":"spec/agentEntry.md","transitions":{"arrive":"Story: Get from an app site or a text into my own agent / The entry decides the route, and the agent loads only the app's own skill","resolveSkill":"Story: Get from an app site or a text into my own agent / The entry decides the route, and the agent loads only the app's own skill","resolveUpdate":"Story: Get from an app site or a text into my own agent / An update reference shows only the person's own update on their own connection"},"guards":{"arrive":"Story: Get from an app site or a text into my own agent / The entry decides the route, and the agent loads only the app's own skill","resolveSkill":"Story: Get from an app site or a text into my own agent / The entry decides the route, and the agent loads only the app's own skill","resolveUpdate":"Story: Get from an app site or a text into my own agent / An update reference shows only the person's own update on their own connection"},"schemas":{"Plugin":"Story: Get from an app site or a text into my own agent / The Claude plugin lists four skills and the OpenAI plugin lists three, and every skill uses the ntwrk.party endpoint of its app","McpEndpoint":"Story: Get from an app site or a text into my own agent / The Claude plugin lists four skills and the OpenAI plugin lists three, and every skill uses the ntwrk.party endpoint of its app","EntryKind":"Story: Get from an app site or a text into my own agent / The entry decides the route, and the agent loads only the app's own skill","EntryPhase":"Story: Get from an app site or a text into my own agent / The entry decides the route, and the agent loads only the app's own skill","Route":"Story: Get from an app site or a text into my own agent / The entry decides the route, and the agent loads only the app's own skill","Entry":"Story: Get from an app site or a text into my own agent / The entry decides the route, and the agent loads only the app's own skill","Channel":"Story: Get from an app site or a text into my own agent / An update text links to an assistant only when the person uses one","LinkedAssistant":"Story: Get from an app site or a text into my own agent / An update text links to an assistant only when the person uses one","UpdateDelivery":"Story: Get from an app site or a text into my own agent / An update text links to an assistant only when the person uses one"}};

/** Story: Get from an app site or a text into my own agent / The Claude plugin lists four skills and the OpenAI plugin lists three, and every skill uses the ntwrk.party endpoint of its app (spec/agentEntry.md) */
export const endpointHost: brandIdentity_AppKey = "Ntwrk";
/** Story: Get from an app site or a text into my own agent / The Claude plugin lists four skills and the OpenAI plugin lists three, and every skill uses the ntwrk.party endpoint of its app (spec/agentEntry.md) */
export const openAiManifestApp: brandIdentity_AppKey = "Ntwrk";
/** Story: Get from an app site or a text into my own agent / The entry decides the route, and the agent loads only the app's own skill (spec/agentEntry.md) */
export const noSkill: string = "";
/** Story: Get from an app site or a text into my own agent / The entry decides the route, and the agent loads only the app's own skill (spec/agentEntry.md) */
export const initial: Entry = { phase: "NotArrived", entry: "NoEntry", app: "Ntwrk", skill: noSkill };
/** Story: Get from an app site or a text into my own agent / An update text links to an assistant only when the person uses one (spec/agentEntry.md) */
export const updatePromptLead: string = "Ask The Network for update ";
/** Story: Get from an app site or a text into my own agent / An update text links to an assistant only when the person uses one (spec/agentEntry.md) */
export const updateHandoffPrefix: string = "/t/";
/** Story: Get from an app site or a text into my own agent / An update text links to an assistant only when the person uses one (spec/agentEntry.md) */
export const linkedAssistants: LinkedAssistant[] = ["ChatGptAssistant", "ClaudeAssistant", "GrokAssistant"];

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: Entry): boolean {
  return alwaysStartHasNoEntry(current) && alwaysSkillOnlyAfterResolution(current) && alwaysSkillMatchesApp(current) && alwaysOpenAiPluginNeverReachesLove(current) && alwaysSitePromptStartsSignup(current) && alwaysUpdatesOnlyFromReference(current);
}

/** Story: Get from an app site or a text into my own agent / The Claude plugin lists four skills and the OpenAI plugin lists three, and every skill uses the ntwrk.party endpoint of its app (spec/agentEntry.md) @throws {never} */
//@ pure
export function pluginListsSkill(plugin: Plugin, app: brandIdentity_AppKey): boolean {
  return plugin === "ClaudePlugin" || app !== "Love";
}

/** Story: Get from an app site or a text into my own agent / The Claude plugin lists four skills and the OpenAI plugin lists three, and every skill uses the ntwrk.party endpoint of its app (spec/agentEntry.md) @throws {never} */
//@ pure
export function pluginEndpoint(plugin: Plugin, app: brandIdentity_AppKey): McpEndpoint {
  return plugin === "ClaudePlugin" ? "SiteEndpoint" : (app === "Love" ? "NoEndpoint" : "OpenAiEndpoint");
}

/** Story: Get from an app site or a text into my own agent / The Claude plugin lists four skills and the OpenAI plugin lists three, and every skill uses the ntwrk.party endpoint of its app (spec/agentEntry.md) @throws {never} */
//@ pure
export function appEndpointPath(app: brandIdentity_AppKey): string {
  return app === "Ntwrk" ? "/mcp" : (app === "Love" ? "/mcp/slop" : (app === "Career" ? "/mcp/peon" : "/mcp/friends"));
}

/** Story: Get from an app site or a text into my own agent / The Claude plugin lists four skills and the OpenAI plugin lists three, and every skill uses the ntwrk.party endpoint of its app (spec/agentEntry.md) @throws {never} */
//@ pure
export function appOpenAiEndpointPath(app: brandIdentity_AppKey): string {
  return app === "Ntwrk" ? "/mcp/openai" : (app === "Love" ? "/mcp/slop/openai" : (app === "Career" ? "/mcp/peon/openai" : "/mcp/friends/openai"));
}

/** Story: Get from an app site or a text into my own agent / The Claude plugin lists four skills and the OpenAI plugin lists three, and every skill uses the ntwrk.party endpoint of its app (spec/agentEntry.md) @throws {never} */
//@ pure
export function endpointPath(endpoint: McpEndpoint, app: brandIdentity_AppKey): string {
  return endpoint === "SiteEndpoint" ? appEndpointPath(app) : (endpoint === "OpenAiEndpoint" ? appOpenAiEndpointPath(app) : "");
}

/** Story: Get from an app site or a text into my own agent / The Claude plugin lists four skills and the OpenAI plugin lists three, and every skill uses the ntwrk.party endpoint of its app (spec/agentEntry.md) @throws {never} */
//@ pure
export function lawEveryListedSkillHasAnEndpoint(plugin: Plugin, app: brandIdentity_AppKey): boolean {
  //@ ensures \result === true
  return pluginListsSkill(plugin, app) === (endpointPath(pluginEndpoint(plugin, app), app) !== "");
}

/** Story: Get from an app site or a text into my own agent / The Claude plugin lists four skills and the OpenAI plugin lists three, and every skill uses the ntwrk.party endpoint of its app (spec/agentEntry.md) @throws {never} */
//@ pure
export function lawEveryAppHasItsOwnPath(app: brandIdentity_AppKey, other: brandIdentity_AppKey): boolean {
  //@ ensures \result === true
  return !(app !== other) || (appEndpointPath(app) !== appEndpointPath(other) && appOpenAiEndpointPath(app) !== appOpenAiEndpointPath(other));
}

/** Story: Get from an app site or a text into my own agent / The Claude plugin lists four skills and the OpenAI plugin lists three, and every skill uses the ntwrk.party endpoint of its app (spec/agentEntry.md) @throws {never} */
//@ pure
export function lawOpenAiManifestServerIsAListedApp(app: brandIdentity_AppKey): boolean {
  //@ ensures \result === true
  return !(app === openAiManifestApp) || (pluginListsSkill("OpenAiPlugin", app) && pluginEndpoint("OpenAiPlugin", app) === "OpenAiEndpoint");
}

/** Story: Get from an app site or a text into my own agent / The Claude plugin lists four skills and the OpenAI plugin lists three, and every skill uses the ntwrk.party endpoint of its app (spec/agentEntry.md) @throws {never} */
//@ pure
export function lawClaudePluginListsEverySkill(app: brandIdentity_AppKey): boolean {
  //@ ensures \result === true
  return pluginListsSkill("ClaudePlugin", app) && pluginEndpoint("ClaudePlugin", app) === "SiteEndpoint";
}

/** Story: Get from an app site or a text into my own agent / The Claude plugin lists four skills and the OpenAI plugin lists three, and every skill uses the ntwrk.party endpoint of its app (spec/agentEntry.md) @throws {never} */
//@ pure
export function lawOpenAiPluginNeverUsesTheLoveEndpoint(app: brandIdentity_AppKey): boolean {
  //@ ensures \result === true
  return endpointPath(pluginEndpoint("OpenAiPlugin", app), app) !== appOpenAiEndpointPath("Love");
}

/** Story: Get from an app site or a text into my own agent / The Claude plugin lists four skills and the OpenAI plugin lists three, and every skill uses the ntwrk.party endpoint of its app (spec/agentEntry.md) @throws {never} */
//@ pure
export function lawOpenAiPluginOmitsLove(app: brandIdentity_AppKey): boolean {
  //@ ensures \result === true
  return pluginListsSkill("OpenAiPlugin", app) === (app !== "Love") && (pluginEndpoint("OpenAiPlugin", app) === "NoEndpoint") === (app === "Love");
}

/** Story: Get from an app site or a text into my own agent / The entry decides the route, and the agent loads only the app's own skill (spec/agentEntry.md) @throws {never} */
//@ pure
export function skillFor(app: brandIdentity_AppKey): string {
  return brandIdentity_brandFor(app).skillName;
}

/** Story: Get from an app site or a text into my own agent / The entry decides the route, and the agent loads only the app's own skill (spec/agentEntry.md) @throws {never} */
//@ pure
export function routeFor(entryKind: EntryKind, app: brandIdentity_AppKey): Route {
  return entryKind === "NoEntry" ? "NoRoute" : (entryKind === "FromUpdateLink" ? "UpdatesRoute" : (entryKind === "FromOpenAiPlugin" && app === "Love" ? "NoRoute" : "SkillRoute"));
}

/** Story: Get from an app site or a text into my own agent / The entry decides the route, and the agent loads only the app's own skill (spec/agentEntry.md) @throws {never} */
//@ pure
export function canArrive(s: Entry, entryKind: EntryKind): boolean {
  return s.phase === "NotArrived" && entryKind !== "NoEntry";
}

/** Story: Get from an app site or a text into my own agent / The entry decides the route, and the agent loads only the app's own skill (spec/agentEntry.md) @throws {never} */
//@ pure
export function arrive(s: Entry, entryKind: EntryKind, app: brandIdentity_AppKey): Entry {
  //@ ensures (inv(s) && canArrive(s, entryKind)) ==> alwaysStartHasNoEntry(\result)
  //@ ensures (inv(s) && canArrive(s, entryKind)) ==> alwaysSkillOnlyAfterResolution(\result)
  //@ ensures (inv(s) && canArrive(s, entryKind)) ==> alwaysSkillMatchesApp(\result)
  //@ ensures (inv(s) && canArrive(s, entryKind)) ==> alwaysOpenAiPluginNeverReachesLove(\result)
  //@ ensures (inv(s) && canArrive(s, entryKind)) ==> alwaysSitePromptStartsSignup(\result)
  //@ ensures (inv(s) && canArrive(s, entryKind)) ==> alwaysUpdatesOnlyFromReference(\result)
  //@ ensures (inv(s) && canArrive(s, entryKind)) ==> stepUpdateShownOnlyByTheUpdatesTool(s, "arrive", \result)
  return { ...s, entry: entryKind, app: app, phase: "InAgent" };
}

/** Story: Get from an app site or a text into my own agent / The entry decides the route, and the agent loads only the app's own skill (spec/agentEntry.md) @throws {never} */
//@ pure
export function canResolveSkill(s: Entry): boolean {
  return s.phase === "InAgent" && routeFor(s.entry, s.app) !== "UpdatesRoute";
}

/** Story: Get from an app site or a text into my own agent / The entry decides the route, and the agent loads only the app's own skill (spec/agentEntry.md) @throws {never} */
//@ pure
export function resolveSkill(s: Entry, wantsSignup: boolean): Entry {
  //@ ensures (inv(s) && canResolveSkill(s)) ==> alwaysStartHasNoEntry(\result)
  //@ ensures (inv(s) && canResolveSkill(s)) ==> alwaysSkillOnlyAfterResolution(\result)
  //@ ensures (inv(s) && canResolveSkill(s)) ==> alwaysSkillMatchesApp(\result)
  //@ ensures (inv(s) && canResolveSkill(s)) ==> alwaysOpenAiPluginNeverReachesLove(\result)
  //@ ensures (inv(s) && canResolveSkill(s)) ==> alwaysSitePromptStartsSignup(\result)
  //@ ensures (inv(s) && canResolveSkill(s)) ==> alwaysUpdatesOnlyFromReference(\result)
  //@ ensures (inv(s) && canResolveSkill(s)) ==> stepUpdateShownOnlyByTheUpdatesTool(s, "resolveSkill", \result)
  return routeFor(s.entry, s.app) === "NoRoute" ? ({ ...s, phase: "EntryRefused" } as Entry) : ({ ...s, skill: skillFor(s.app), phase: wantsSignup || s.entry === "FromSite" ? "FollowingSkill" : "Explaining" } as Entry);
}

/** Story: Get from an app site or a text into my own agent / The entry decides the route, and the agent loads only the app's own skill (spec/agentEntry.md) @throws {never} */
//@ pure
export function lawOpenAiPluginHasNoLoveRoute(entryKind: EntryKind): boolean {
  //@ ensures \result === true
  return !(entryKind === "FromOpenAiPlugin") || routeFor(entryKind, "Love") === "NoRoute";
}

/** Story: Get from an app site or a text into my own agent / The entry decides the route, and the agent loads only the app's own skill (spec/agentEntry.md) @throws {never} */
//@ pure
export function lawRouteNeedsAPluginSkill(app: brandIdentity_AppKey): boolean {
  //@ ensures \result === true
  return (routeFor("FromOpenAiPlugin", app) === "SkillRoute") === pluginListsSkill("OpenAiPlugin", app);
}

/** Story: Get from an app site or a text into my own agent / The entry decides the route, and the agent loads only the app's own skill (spec/agentEntry.md) @throws {never} */
//@ pure
export function alwaysStartHasNoEntry(s: Entry): boolean {
  return (s.phase === "NotArrived") === (s.entry === "NoEntry");
}

/** Story: Get from an app site or a text into my own agent / The entry decides the route, and the agent loads only the app's own skill (spec/agentEntry.md) @throws {never} */
//@ pure
export function alwaysSkillOnlyAfterResolution(s: Entry): boolean {
  return !(s.phase !== "FollowingSkill" && s.phase !== "Explaining") || s.skill === noSkill;
}

/** Story: Get from an app site or a text into my own agent / The entry decides the route, and the agent loads only the app's own skill (spec/agentEntry.md) @throws {never} */
//@ pure
export function alwaysSkillMatchesApp(s: Entry): boolean {
  return !(s.phase === "FollowingSkill" || s.phase === "Explaining") || s.skill === skillFor(s.app);
}

/** Story: Get from an app site or a text into my own agent / The entry decides the route, and the agent loads only the app's own skill (spec/agentEntry.md) @throws {never} */
//@ pure
export function alwaysOpenAiPluginNeverReachesLove(s: Entry): boolean {
  return !(s.entry === "FromOpenAiPlugin") || s.skill !== skillFor("Love");
}

/** Story: Get from an app site or a text into my own agent / The entry decides the route, and the agent loads only the app's own skill (spec/agentEntry.md) @throws {never} */
//@ pure
export function alwaysSitePromptStartsSignup(s: Entry): boolean {
  return !(s.entry === "FromSite") || s.phase !== "Explaining";
}

/** Story: Get from an app site or a text into my own agent / An update reference shows only the person's own update on their own connection (spec/agentEntry.md) @throws {never} */
//@ pure
export function canResolveUpdate(s: Entry): boolean {
  return s.phase === "InAgent" && routeFor(s.entry, s.app) === "UpdatesRoute";
}

/** Story: Get from an app site or a text into my own agent / An update reference shows only the person's own update on their own connection (spec/agentEntry.md) @throws {never} */
//@ pure
export function resolveUpdate(s: Entry, connected: boolean, referenceOwn: boolean): Entry {
  //@ ensures (inv(s) && canResolveUpdate(s)) ==> alwaysStartHasNoEntry(\result)
  //@ ensures (inv(s) && canResolveUpdate(s)) ==> alwaysSkillOnlyAfterResolution(\result)
  //@ ensures (inv(s) && canResolveUpdate(s)) ==> alwaysSkillMatchesApp(\result)
  //@ ensures (inv(s) && canResolveUpdate(s)) ==> alwaysOpenAiPluginNeverReachesLove(\result)
  //@ ensures (inv(s) && canResolveUpdate(s)) ==> alwaysSitePromptStartsSignup(\result)
  //@ ensures (inv(s) && canResolveUpdate(s)) ==> alwaysUpdatesOnlyFromReference(\result)
  //@ ensures (inv(s) && canResolveUpdate(s)) ==> stepUpdateShownOnlyByTheUpdatesTool(s, "resolveUpdate", \result)
  return { ...s, phase: !connected ? "NeedsConnection" : (referenceOwn ? "UpdateShown" : "NothingNewShown") };
}

/** Story: Get from an app site or a text into my own agent / An update reference shows only the person's own update on their own connection (spec/agentEntry.md) @throws {never} */
//@ pure
export function alwaysUpdatesOnlyFromReference(s: Entry): boolean {
  return !(s.phase === "UpdateShown" || s.phase === "NothingNewShown" || s.phase === "NeedsConnection") || (s.entry === "FromUpdateLink" && s.skill === noSkill);
}

/** Story: Get from an app site or a text into my own agent / An update reference shows only the person's own update on their own connection (spec/agentEntry.md) @throws {never} */
//@ pure
export function stepUpdateShownOnlyByTheUpdatesTool(before: Entry, via: string, after: Entry): boolean {
  return !(after.phase === "UpdateShown" && before.phase !== "UpdateShown") || via === "resolveUpdate";
}

/** Story: Get from an app site or a text into my own agent / An update text links to an assistant only when the person uses one (spec/agentEntry.md) @throws {never} */
//@ pure
export function updateLinkTemplate(assistant: LinkedAssistant): string {
  return assistant === "ChatGptAssistant" ? "https://chatgpt.com/?prompt={q}" : (assistant === "ClaudeAssistant" ? "https://claude.ai/new?q={q}" : "https://grok.com/?q={q}");
}

/** Story: Get from an app site or a text into my own agent / An update text links to an assistant only when the person uses one (spec/agentEntry.md) @throws {never} */
//@ pure
export function updateDeliveryFor(channel: Channel, assistantUsable: boolean): UpdateDelivery {
  return !assistantUsable ? "InThread" : (channel === "IMessage" ? "AssistantLink" : "ButtonPage");
}

/** Story: Get from an app site or a text into my own agent / An update text links to an assistant only when the person uses one (spec/agentEntry.md) @throws {never} */
//@ pure
export function lawNoAssistantMeansThread(channel: Channel): boolean {
  //@ ensures \result === true
  return updateDeliveryFor(channel, false) === "InThread";
}

/** Story: Get from an app site or a text into my own agent / An update text links to an assistant only when the person uses one (spec/agentEntry.md) @throws {never} */
//@ pure
export function lawOnlyIMessageLinksDirectly(channel: Channel): boolean {
  //@ ensures \result === true
  return (updateDeliveryFor(channel, true) === "AssistantLink") === (channel === "IMessage");
}

/** Story: Get from an app site or a text into my own agent / An update text links to an assistant only when the person uses one (spec/agentEntry.md) @throws {never} */
//@ pure
export function lawChatGptLinkNeverSends(assistant: LinkedAssistant): boolean {
  //@ ensures \result === true
  return updateLinkTemplate(assistant) !== "https://chatgpt.com/?q={q}";
}

/** Story: Get from an app site or a text into my own agent / Every entry can reach its result (spec/agentEntry.md) @throws {never} */
//@ pure
export function sometimesFollowingSkill(s: Entry): boolean {
  return s.phase === "FollowingSkill";
}

/** Story: Get from an app site or a text into my own agent / Every entry can reach its result (spec/agentEntry.md) @throws {never} */
//@ pure
export function sometimesFollowingSkillFromSite(s: Entry): boolean {
  return s.phase === "FollowingSkill" && s.entry === "FromSite";
}

/** Story: Get from an app site or a text into my own agent / Every entry can reach its result (spec/agentEntry.md) @throws {never} */
//@ pure
export function sometimesFollowingSkillFromCatalog(s: Entry): boolean {
  return s.phase === "FollowingSkill" && s.entry === "FromSkillCatalog";
}

/** Story: Get from an app site or a text into my own agent / Every entry can reach its result (spec/agentEntry.md) @throws {never} */
//@ pure
export function sometimesFollowingSkillFromClaudePlugin(s: Entry): boolean {
  return s.phase === "FollowingSkill" && s.entry === "FromClaudePlugin";
}

/** Story: Get from an app site or a text into my own agent / Every entry can reach its result (spec/agentEntry.md) @throws {never} */
//@ pure
export function sometimesFollowingSkillFromOpenAiPlugin(s: Entry): boolean {
  return s.phase === "FollowingSkill" && s.entry === "FromOpenAiPlugin";
}

/** Story: Get from an app site or a text into my own agent / Every entry can reach its result (spec/agentEntry.md) @throws {never} */
//@ pure
export function sometimesExplaining(s: Entry): boolean {
  return s.phase === "Explaining";
}

/** Story: Get from an app site or a text into my own agent / Every entry can reach its result (spec/agentEntry.md) @throws {never} */
//@ pure
export function sometimesUpdateShown(s: Entry): boolean {
  return s.phase === "UpdateShown";
}

/** Story: Get from an app site or a text into my own agent / Every entry can reach its result (spec/agentEntry.md) @throws {never} */
//@ pure
export function sometimesNothingNewShown(s: Entry): boolean {
  return s.phase === "NothingNewShown";
}

/** Story: Get from an app site or a text into my own agent / Every entry can reach its result (spec/agentEntry.md) @throws {never} */
//@ pure
export function sometimesNeedsConnection(s: Entry): boolean {
  return s.phase === "NeedsConnection";
}

/** Story: Get from an app site or a text into my own agent / Every entry can reach its result (spec/agentEntry.md) @throws {never} */
//@ pure
export function sometimesEntryRefused(s: Entry): boolean {
  return s.phase === "EntryRefused";
}

function adapter_field_agentEntry(record: object, key: string | number): unknown {
  const property = Object.getOwnPropertyDescriptor(record, key);
  return property?.enumerable && Object.hasOwn(property, "value") ? property.value : undefined;
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: Entry, event: Event): boolean {
  if (event.type === "arrive") return canArrive(current, event.entryKind);
  if (event.type === "resolveSkill") return canResolveSkill(current);
  if (event.type === "resolveUpdate") return canResolveUpdate(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: Entry, event: Event): Entry {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "arrive") return canArrive(current, event.entryKind) ? arrive(current, event.entryKind, event.app) : current;
  if (event.type === "resolveSkill") return canResolveSkill(current) ? resolveSkill(current, event.wantsSignup) : current;
  if (event.type === "resolveUpdate") return canResolveUpdate(current) ? resolveUpdate(current, event.connected, event.referenceOwn) : current;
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
    if (type === "arrive") { const r0 = Object.hasOwn(raw, "entryKind") ? raw["entryKind"] : undefined; const p0 = (r0 === "NoEntry" || r0 === "FromSite" || r0 === "FromClaudePlugin" || r0 === "FromOpenAiPlugin" || r0 === "FromSkillCatalog" || r0 === "FromUpdateLink") ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "app") ? raw["app"] : undefined; const p1 = (r1 === "Ntwrk" || r1 === "Love" || r1 === "Career" || r1 === "Friendship") ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "arrive", entryKind: p0, app: p1 }; }
    if (type === "resolveSkill") { const r0 = Object.hasOwn(raw, "wantsSignup") ? raw["wantsSignup"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "resolveSkill", wantsSignup: p0 }; }
    if (type === "resolveUpdate") { const r0 = Object.hasOwn(raw, "connected") ? raw["connected"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "referenceOwn") ? raw["referenceOwn"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "resolveUpdate", connected: p0, referenceOwn: p1 }; }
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
export function parseState(x: unknown): Entry | undefined {
  try {
    const parse_Entry = (v: unknown): Entry | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Reflect.ownKeys(o0).length !== 4) return undefined; const f0_r0 = adapter_field_agentEntry(o0, "phase"); const f0_v0 = (f0_r0 === "NotArrived" || f0_r0 === "InAgent" || f0_r0 === "FollowingSkill" || f0_r0 === "Explaining" || f0_r0 === "UpdateShown" || f0_r0 === "NothingNewShown" || f0_r0 === "NeedsConnection" || f0_r0 === "EntryRefused") ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = adapter_field_agentEntry(o0, "entry"); const f0_v1 = (f0_r1 === "NoEntry" || f0_r1 === "FromSite" || f0_r1 === "FromClaudePlugin" || f0_r1 === "FromOpenAiPlugin" || f0_r1 === "FromSkillCatalog" || f0_r1 === "FromUpdateLink") ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = adapter_field_agentEntry(o0, "app"); const f0_v2 = (f0_r2 === "Ntwrk" || f0_r2 === "Love" || f0_r2 === "Career" || f0_r2 === "Friendship") ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = adapter_field_agentEntry(o0, "skill"); const f0_v3 = typeof f0_r3 === "string" ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; return { phase: f0_v0, entry: f0_v1, app: f0_v2, skill: f0_v3 }; };
    const parsed: Entry | undefined = parse_Entry(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): Entry {
  //@ ensures inv(\result)
  return initial;
}
