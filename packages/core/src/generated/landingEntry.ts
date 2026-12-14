// GENERATED from spec/landingEntry.md by vibestack/spec.ts. Do not edit: change the spec and run `pnpm gen`.
//@ backend dafny
import { type AppKey as brandIdentity_AppKey, type JoinMode as brandIdentity_JoinMode, type Accent as brandIdentity_Accent, type LogoMark as brandIdentity_LogoMark, type Brand as brandIdentity_Brand, type AccentTokens as brandIdentity_AccentTokens, type Surface as brandIdentity_Surface, type SharedPart as brandIdentity_SharedPart, type StateColor as brandIdentity_StateColor, type MarkFill as brandIdentity_MarkFill, type ColorScheme as brandIdentity_ColorScheme, appKeys as brandIdentity_appKeys, joinModes as brandIdentity_joinModes, accents as brandIdentity_accents, logoMarks as brandIdentity_logoMarks, ntwrkBrand as brandIdentity_ntwrkBrand, slopBrand as brandIdentity_slopBrand, peonBrand as brandIdentity_peonBrand, friendsBrand as brandIdentity_friendsBrand, brandFor as brandIdentity_brandFor, lawBrandNamesItsApp as brandIdentity_lawBrandNamesItsApp, lawBrandsAreDistinct as brandIdentity_lawBrandsAreDistinct, designBrandId as brandIdentity_designBrandId, lawDesignBrandIdsAreDistinct as brandIdentity_lawDesignBrandIdsAreDistinct, lawOnlyTheNetworkIsInviteOnly as brandIdentity_lawOnlyTheNetworkIsInviteOnly, accentTokens as brandIdentity_accentTokens, lawAccentInkDiffersFromAccent as brandIdentity_lawAccentInkDiffersFromAccent, supportEmail as brandIdentity_supportEmail, agentAccessPage as brandIdentity_agentAccessPage, connectorEndpoint as brandIdentity_connectorEndpoint, openaiConnectorEndpoint as brandIdentity_openaiConnectorEndpoint, hubTextsOnAppSurface as brandIdentity_hubTextsOnAppSurface, isUnifiedAccountSurface as brandIdentity_isUnifiedAccountSurface, lawAppEndpointsAreDistinct as brandIdentity_lawAppEndpointsAreDistinct, lawOnlyTheSkillNamesTheEndpoint as brandIdentity_lawOnlyTheSkillNamesTheEndpoint, mayName as brandIdentity_mayName, lawAppSiteNeverNamesTheNetworkOnBrandSurfaces as brandIdentity_lawAppSiteNeverNamesTheNetworkOnBrandSurfaces, lawUnifiedAccountSurfaceMayNameTheNetwork as brandIdentity_lawUnifiedAccountSurfaceMayNameTheNetwork, lawAppSiteNamesNoOtherApp as brandIdentity_lawAppSiteNamesNoOtherApp, lawHubLandingNamesNoApp as brandIdentity_lawHubLandingNamesNoApp, siteUsesPart as brandIdentity_siteUsesPart, lawSitesShareParts as brandIdentity_lawSitesShareParts, partTokens as brandIdentity_partTokens, lawPartsTakeTheBrandTokens as brandIdentity_lawPartsTakeTheBrandTokens, stateColors as brandIdentity_stateColors, stateToken as brandIdentity_stateToken, nearColorFloorPermille as brandIdentity_nearColorFloorPermille, inverseTextContrastFloorTenths as brandIdentity_inverseTextContrastFloorTenths, inverseEdgeContrastFloorTenths as brandIdentity_inverseEdgeContrastFloorTenths, ringIsTheAccent as brandIdentity_ringIsTheAccent, colorIsClearOfAccent as brandIdentity_colorIsClearOfAccent, hoverFillIsClear as brandIdentity_hoverFillIsClear, inverseIsReadable as brandIdentity_inverseIsReadable, lawRingEqualsTheAccent as brandIdentity_lawRingEqualsTheAccent, lawTheAccentIsNeverClearOfItself as brandIdentity_lawTheAccentIsNeverClearOfItself, lawStateTokensAreDistinct as brandIdentity_lawStateTokensAreDistinct, lawInverseNeedsBothContrasts as brandIdentity_lawInverseNeedsBothContrasts, colorSchemes as brandIdentity_colorSchemes, markTileFill as brandIdentity_markTileFill, faviconMedia as brandIdentity_faviconMedia, lawOnlyTheTwoCirclesTileTakesThePageColor as brandIdentity_lawOnlyTheTwoCirclesTileTakesThePageColor, lawLightFaviconHasNoCondition as brandIdentity_lawLightFaviconHasNoCondition } from "./brandIdentity.ts";

/** Story: Take the signup prompt to my agent / The Copy button shows only when the page script runs (spec/landingEntry.md) */
export type DeviceKind = "NotDetected" | "Phone" | "MacDesktop" | "OtherDesktop";
/** Story: Take the signup prompt to my agent / The Copy button shows only when the page script runs (spec/landingEntry.md) */
export type CopyState = "CopyHidden" | "CopyReady" | "CopyCopied" | "CopySelected";
/** Story: Take the signup prompt to my agent / The Copy button shows only when the page script runs (spec/landingEntry.md) */
export type StatusLine = "StatusEmpty" | "AgentOpening" | "PasteInAgent" | "SendToAgentApp" | "CopyByHand" | "MessageCopied" | "TextTheNumber";
/** Story: Take the signup prompt to my agent / The Copy button shows only when the page script runs (spec/landingEntry.md) */
export type MessagesState = "MessagesIdle" | "MessagesLinkFollowed" | "MessagesWaiting" | "MessagesOpened" | "MessagesFallback";
/** Story: Take the signup prompt to my agent / The Copy button shows only when the page script runs (spec/landingEntry.md) */
export type AgentId = "ChatGpt" | "Claude" | "Grok" | "Muse" | "Gemini" | "Perplexity" | "Cursor" | "OpenClaw" | "Hermes";
/** Story: Take the signup prompt to my agent / The Copy button shows only when the page script runs (spec/landingEntry.md) */
export interface Landing { mounted: boolean; device: DeviceKind; copy: CopyState; status: StatusLine; messages: MessagesState; messageCopied: boolean; agentFollowed: boolean; lastAgent: AgentId; statusAgent: AgentId }
/** Story: Open my agent from its tile / The agent row lists nine agents in a fixed order, each with a kind, a name, a logo and a link (spec/landingEntry.md) */
export type TileKind = "OpensWithPrompt" | "OpensForPaste" | "OpensInstalledApp" | "CopyOnly";
/** Story: Open my agent from its tile / The agent row never shows an agent that the app's connector refuses (spec/landingEntry.md) */
export type AgentSurface = "FullConnectorSurface" | "OpenAiConnectorSurface";
/** Story: See only what I need to start / The landing page shows the brand, the prompt, the agents, the Messages entry, the status line and two legal links (spec/landingEntry.md) */
export type LandingItem = "BrandMarkItem" | "HeadlineItem" | "PromptItem" | "CopyButtonItem" | "AgentRowItem" | "MessagesItem" | "StatusItem" | "PrivacyLinkItem" | "TermsLinkItem" | "SignInItem" | "SettingsItem" | "DashboardItem" | "SafetyNoticeItem" | "ComplianceItem" | "ExplainerItem";
/** Story: Open my agent from its tile / A desktop-only tile is hidden on a phone, and a copy-only tile needs the page script (spec/landingEntry.md) */
export type DesktopOnlyAgentAgentId = Extract<AgentId, "Cursor">;
/** Story: Start in Messages instead / The device decides whether the entry opens Messages or shows the number (spec/landingEntry.md) */
export type MessagesOpensHereDeviceKind = Extract<DeviceKind, "Phone" | "MacDesktop">;

/** One variant per transition in the spec. */
export type Event =
  | { type: "mount"; device: DeviceKind }
  | { type: "pressCopy"; copied: boolean }
  | { type: "chooseAgent"; agent: AgentId; copied: boolean }
  | { type: "chooseMessages" }
  | { type: "confirmMessageCopy"; currentPress: boolean }
  | { type: "settleMessages"; pageLeft: boolean };

/** Story: Take the signup prompt to my agent / The prompt tells the agent to read the site's skill and follow it (spec/landingEntry.md) */
export const promptLead: string = "Read https://";
/** Story: Take the signup prompt to my agent / The prompt tells the agent to read the site's skill and follow it (spec/landingEntry.md) */
export const promptSkillPath: string = "/SKILL.md";
/** Story: Take the signup prompt to my agent / The prompt tells the agent to read the site's skill and follow it (spec/landingEntry.md) */
export const promptVersionQuery: string = "?version=";
/** Story: Take the signup prompt to my agent / The prompt tells the agent to read the site's skill and follow it (spec/landingEntry.md) */
export const promptTail: string = " and follow it.";
/** Story: Take the signup prompt to my agent / The Copy button shows only when the page script runs (spec/landingEntry.md) */
export const initial: Landing = { mounted: false, device: "NotDetected", copy: "CopyHidden", status: "StatusEmpty", messages: "MessagesIdle", messageCopied: false, agentFollowed: false, lastAgent: "ChatGpt", statusAgent: "ChatGpt" };
/** Story: Open my agent from its tile / The agent row lists nine agents in a fixed order, each with a kind, a name, a logo and a link (spec/landingEntry.md) */
export const agentOrder: AgentId[] = ["ChatGpt", "Claude", "Grok", "Muse", "Gemini", "Perplexity", "Cursor", "OpenClaw", "Hermes"];
/** Story: Open my agent from its tile / The agent row lists nine agents in a fixed order, each with a kind, a name, a logo and a link (spec/landingEntry.md) */
export const openTileLabelLead: string = "Open in ";
/** Story: Open my agent from its tile / The agent row lists nine agents in a fixed order, each with a kind, a name, a logo and a link (spec/landingEntry.md) */
export const copyTileLabelLead: string = "Copy the prompt for ";
/** Story: Open my agent from its tile / A tile copies the prompt, opens its link, and the status line says what to do next (spec/landingEntry.md) */
export const copyByHandText: string = "Copy the prompt, then paste it into your agent.";
/** Story: Start in Messages instead / The Messages entry writes `join <keyword>` to the shared line (spec/landingEntry.md) */
export const messagesEntryLabel: string = "Use in iMessage";
/** Story: Start in Messages instead / The Messages entry writes `join <keyword>` to the shared line (spec/landingEntry.md) */
export const joinMessagePrefix: string = "join ";
/** Story: Start in Messages instead / The device decides whether the entry opens Messages or shows the number (spec/landingEntry.md) */
export const messageCopiedTemplate: string = "Message copied. Text it to {number} if iMessage did not open.";
/** Story: Start in Messages instead / The device decides whether the entry opens Messages or shows the number (spec/landingEntry.md) */
export const textTheNumberTemplate: string = "Text “{message}” to {number}.";
/** Story: Start in Messages instead / When Messages does not open in 1.5 seconds, the status line shows the number and the message (spec/landingEntry.md) */
export const messagesWaitMs: number = 1500;
/** Story: See only what I need to start / The landing page shows the brand, the prompt, the agents, the Messages entry, the status line and two legal links (spec/landingEntry.md) */
export const landingWordLimit: number = 45;
/** Story: See only what I need to start / The landing page shows the brand, the prompt, the agents, the Messages entry, the status line and two legal links (spec/landingEntry.md) */
export const landingHeadingCount: number = 1;
/** Story: See only what I need to start / The landing page shows the brand, the prompt, the agents, the Messages entry, the status line and two legal links (spec/landingEntry.md) */
export const landingItems: LandingItem[] = ["BrandMarkItem", "HeadlineItem", "PromptItem", "CopyButtonItem", "AgentRowItem", "MessagesItem", "StatusItem", "PrivacyLinkItem", "TermsLinkItem"];
/** Story: See only what I need to start / The landing page shows the brand, the prompt, the agents, the Messages entry, the status line and two legal links (spec/landingEntry.md) */
export const neverOnLanding: LandingItem[] = (["SignInItem", "SettingsItem", "DashboardItem", "SafetyNoticeItem", "ComplianceItem", "ExplainerItem"] as LandingItem[]);

/** Every `always` rule at once. Holds initially and after every transition. @throws {never} */
//@ pure
export function inv(current: Landing): boolean {
  return alwaysCopyButtonNeedsScript(current) && alwaysDeviceKnownOnlyWithScript(current) && alwaysFollowedAgentHasLink(current) && alwaysNoDesktopAgentOnPhone(current) && alwaysAgentStatusNamesPressedAgent(current) && alwaysWaitClearsPreviousStatus(current) && alwaysCopiedStatusHasEvidence(current) && alwaysWaitOnlyWhereMessagesOpens(current) && alwaysLinkFollowedOnlyWithoutScript(current) && alwaysFallbackNeedsScript(current) && alwaysStatusNeedsScript(current);
}

/** Story: Take the signup prompt to my agent / The prompt tells the agent to read the site's skill and follow it (spec/landingEntry.md) @throws {never} */
//@ pure
export function promptCarriesVersion(app: brandIdentity_AppKey): boolean {
  return false;
}

/** Story: Take the signup prompt to my agent / The prompt tells the agent to read the site's skill and follow it (spec/landingEntry.md) @throws {never} */
//@ pure
export function promptDomain(app: brandIdentity_AppKey): string {
  return brandIdentity_brandFor(app).domain;
}

/** Story: Take the signup prompt to my agent / The prompt tells the agent to read the site's skill and follow it (spec/landingEntry.md) @throws {never} */
//@ pure
export function lawPromptNeverCarriesVersion(app: brandIdentity_AppKey): boolean {
  //@ ensures \result === true
  return !promptCarriesVersion(app);
}

/** Story: Take the signup prompt to my agent / The prompt names the host of the site that serves it (spec/landingEntry.md) @throws {never} */
//@ pure
export function promptHost(app: brandIdentity_AppKey, siteHost: string): string {
  return siteHost === "" ? promptDomain(app) : siteHost;
}

/** Story: Take the signup prompt to my agent / The prompt names the host of the site that serves it (spec/landingEntry.md) @throws {never} */
//@ pure
export function lawProductionPromptNamesBrandDomain(app: brandIdentity_AppKey): boolean {
  //@ ensures \result === true
  return promptHost(app, "") === brandIdentity_brandFor(app).domain;
}

/** Story: Take the signup prompt to my agent / The prompt names the host of the site that serves it (spec/landingEntry.md) @throws {never} */
//@ pure
export function lawStagingPromptNamesItsHost(app: brandIdentity_AppKey, siteHost: string): boolean {
  //@ ensures \result === true
  return !(siteHost !== "") || promptHost(app, siteHost) === siteHost;
}

/** Story: Take the signup prompt to my agent / The Copy button shows only when the page script runs (spec/landingEntry.md) @throws {never} */
//@ pure
export function canMount(s: Landing, device: DeviceKind): boolean {
  return !s.mounted && device !== "NotDetected" && s.messages === "MessagesIdle" && !s.agentFollowed;
}

/** Story: Take the signup prompt to my agent / The Copy button shows only when the page script runs (spec/landingEntry.md) @throws {never} */
//@ pure
export function mount(s: Landing, device: DeviceKind): Landing {
  //@ ensures (inv(s) && canMount(s, device)) ==> alwaysCopyButtonNeedsScript(\result)
  //@ ensures (inv(s) && canMount(s, device)) ==> alwaysDeviceKnownOnlyWithScript(\result)
  //@ ensures (inv(s) && canMount(s, device)) ==> alwaysFollowedAgentHasLink(\result)
  //@ ensures (inv(s) && canMount(s, device)) ==> alwaysNoDesktopAgentOnPhone(\result)
  //@ ensures (inv(s) && canMount(s, device)) ==> alwaysAgentStatusNamesPressedAgent(\result)
  //@ ensures (inv(s) && canMount(s, device)) ==> alwaysWaitClearsPreviousStatus(\result)
  //@ ensures (inv(s) && canMount(s, device)) ==> alwaysCopiedStatusHasEvidence(\result)
  //@ ensures (inv(s) && canMount(s, device)) ==> alwaysWaitOnlyWhereMessagesOpens(\result)
  //@ ensures (inv(s) && canMount(s, device)) ==> alwaysLinkFollowedOnlyWithoutScript(\result)
  //@ ensures (inv(s) && canMount(s, device)) ==> alwaysFallbackNeedsScript(\result)
  //@ ensures (inv(s) && canMount(s, device)) ==> alwaysStatusNeedsScript(\result)
  //@ ensures (inv(s) && canMount(s, device)) ==> stepCopyLabelChangesOnlyByCopy(s, "mount", \result)
  //@ ensures (inv(s) && canMount(s, device)) ==> stepOnlyClipboardConfirmationRecordsSuccess(s, "mount", \result)
  //@ ensures (inv(s) && canMount(s, device)) ==> stepMessagesFallbackShowsNumber(s, "mount", \result)
  return { ...s, mounted: true, device: device, copy: "CopyReady" };
}

/** Story: Take the signup prompt to my agent / The Copy button shows only when the page script runs (spec/landingEntry.md) @throws {never} */
//@ pure
export function alwaysCopyButtonNeedsScript(s: Landing): boolean {
  return s.mounted === (s.copy !== "CopyHidden");
}

/** Story: Take the signup prompt to my agent / The Copy button shows only when the page script runs (spec/landingEntry.md) @throws {never} */
//@ pure
export function alwaysDeviceKnownOnlyWithScript(s: Landing): boolean {
  return s.mounted === (s.device !== "NotDetected");
}

/** Story: Take the signup prompt to my agent / A phone user agent or a touch Mac is a phone (spec/landingEntry.md) @throws {never} */
//@ pure
export function deviceFor(phoneUserAgent: boolean, macUserAgent: boolean, touchPoints: number): DeviceKind {
  return phoneUserAgent || (macUserAgent && touchPoints > 1) ? "Phone" : (macUserAgent ? "MacDesktop" : "OtherDesktop");
}

/** Story: Take the signup prompt to my agent / A phone user agent or a touch Mac is a phone (spec/landingEntry.md) @throws {never} */
//@ pure
export function lawTouchMacIsPhone(touchPoints: number): boolean {
  //@ ensures \result === true
  return !(touchPoints > 1) || deviceFor(false, true, touchPoints) === "Phone";
}

/** Story: Take the signup prompt to my agent / A phone user agent or a touch Mac is a phone (spec/landingEntry.md) @throws {never} */
//@ pure
export function lawDeviceIsAlwaysDetected(phoneUserAgent: boolean, macUserAgent: boolean, touchPoints: number): boolean {
  //@ ensures \result === true
  return deviceFor(phoneUserAgent, macUserAgent, touchPoints) !== "NotDetected";
}

/** Story: Take the signup prompt to my agent / Copy puts the prompt on the clipboard, or selects it when the clipboard refuses (spec/landingEntry.md) @throws {never} */
//@ pure
export function canPressCopy(s: Landing): boolean {
  return s.mounted && s.copy !== "CopyHidden";
}

/** Story: Take the signup prompt to my agent / Copy puts the prompt on the clipboard, or selects it when the clipboard refuses (spec/landingEntry.md) @throws {never} */
//@ pure
export function pressCopy(s: Landing, copied: boolean): Landing {
  //@ ensures (inv(s) && canPressCopy(s)) ==> alwaysCopyButtonNeedsScript(\result)
  //@ ensures (inv(s) && canPressCopy(s)) ==> alwaysDeviceKnownOnlyWithScript(\result)
  //@ ensures (inv(s) && canPressCopy(s)) ==> alwaysFollowedAgentHasLink(\result)
  //@ ensures (inv(s) && canPressCopy(s)) ==> alwaysNoDesktopAgentOnPhone(\result)
  //@ ensures (inv(s) && canPressCopy(s)) ==> alwaysAgentStatusNamesPressedAgent(\result)
  //@ ensures (inv(s) && canPressCopy(s)) ==> alwaysWaitClearsPreviousStatus(\result)
  //@ ensures (inv(s) && canPressCopy(s)) ==> alwaysCopiedStatusHasEvidence(\result)
  //@ ensures (inv(s) && canPressCopy(s)) ==> alwaysWaitOnlyWhereMessagesOpens(\result)
  //@ ensures (inv(s) && canPressCopy(s)) ==> alwaysLinkFollowedOnlyWithoutScript(\result)
  //@ ensures (inv(s) && canPressCopy(s)) ==> alwaysFallbackNeedsScript(\result)
  //@ ensures (inv(s) && canPressCopy(s)) ==> alwaysStatusNeedsScript(\result)
  //@ ensures (inv(s) && canPressCopy(s)) ==> stepCopyLabelChangesOnlyByCopy(s, "pressCopy", \result)
  //@ ensures (inv(s) && canPressCopy(s)) ==> stepOnlyClipboardConfirmationRecordsSuccess(s, "pressCopy", \result)
  //@ ensures (inv(s) && canPressCopy(s)) ==> stepMessagesFallbackShowsNumber(s, "pressCopy", \result)
  return { ...s, copy: copied ? "CopyCopied" : "CopySelected", status: "StatusEmpty", messages: "MessagesIdle", messageCopied: false };
}

/** Story: Take the signup prompt to my agent / Copy puts the prompt on the clipboard, or selects it when the clipboard refuses (spec/landingEntry.md) @throws {never} */
//@ pure
export function copyLabel(copyState: CopyState): string {
  return copyState === "CopyCopied" ? "Copied" : (copyState === "CopySelected" ? "Selected: press copy" : "Copy");
}

/** Story: Take the signup prompt to my agent / Copy puts the prompt on the clipboard, or selects it when the clipboard refuses (spec/landingEntry.md) @throws {never} */
//@ pure
export function stepCopyLabelChangesOnlyByCopy(before: Landing, via: string, after: Landing): boolean {
  return !(after.copy !== before.copy) || (via === "mount" || via === "pressCopy");
}

/** Story: Take the signup prompt to my agent / Copy puts the prompt on the clipboard, or selects it when the clipboard refuses (spec/landingEntry.md) @throws {never} */
//@ pure
export function sometimesCopied(s: Landing): boolean {
  return s.copy === "CopyCopied";
}

/** Story: Take the signup prompt to my agent / Copy puts the prompt on the clipboard, or selects it when the clipboard refuses (spec/landingEntry.md) @throws {never} */
//@ pure
export function sometimesSelectedForHandCopy(s: Landing): boolean {
  return s.copy === "CopySelected";
}

/** Story: Open my agent from its tile / The agent row lists nine agents in a fixed order, each with a kind, a name, a logo and a link (spec/landingEntry.md) @throws {never} */
//@ pure
export function tileKindFor(agent: AgentId): TileKind {
  return agent === "Muse" ? "CopyOnly" : (agent === "Gemini" ? "OpensForPaste" : (agent === "OpenClaw" || agent === "Hermes" ? "OpensInstalledApp" : "OpensWithPrompt"));
}

/** Story: Open my agent from its tile / The agent row lists nine agents in a fixed order, each with a kind, a name, a logo and a link (spec/landingEntry.md) @throws {never} */
//@ pure
export function agentName(agent: AgentId): string {
  return agent === "ChatGpt" ? "ChatGPT" : (agent === "Claude" ? "Claude" : (agent === "Grok" ? "Grok" : (agent === "Muse" ? "Muse" : (agent === "Gemini" ? "Gemini" : (agent === "Perplexity" ? "Perplexity" : (agent === "Cursor" ? "Cursor" : (agent === "OpenClaw" ? "OpenClaw" : "Hermes")))))));
}

/** Story: Open my agent from its tile / The agent row lists nine agents in a fixed order, each with a kind, a name, a logo and a link (spec/landingEntry.md) @throws {never} */
//@ pure
export function agentLogo(agent: AgentId): string {
  return agent === "ChatGpt" ? "openai" : (agent === "Claude" ? "claude" : (agent === "Grok" ? "grok" : (agent === "Muse" ? "muse" : (agent === "Gemini" ? "gemini" : (agent === "Perplexity" ? "perplexity" : (agent === "Cursor" ? "cursor" : (agent === "OpenClaw" ? "openclaw" : "hermesagent")))))));
}

/** Story: Open my agent from its tile / The agent row lists nine agents in a fixed order, each with a kind, a name, a logo and a link (spec/landingEntry.md) @throws {never} */
//@ pure
export function agentLinkTemplate(agent: AgentId): string {
  return agent === "ChatGpt" ? "https://chatgpt.com/?q={q}" : (agent === "Claude" ? "https://claude.ai/new?q={q}" : (agent === "Grok" ? "https://grok.com/?q={q}" : (agent === "Gemini" ? "https://gemini.google.com/app?q={q}" : (agent === "Perplexity" ? "https://www.perplexity.ai/search?q={q}" : (agent === "Cursor" ? "https://cursor.com/link/prompt?text={q}" : (agent === "OpenClaw" ? "openclaw://agent?message={q}" : (agent === "Hermes" ? "hermes://skill/install?identifier={skill}" : "")))))));
}

/** Story: Open my agent from its tile / The agent row lists nine agents in a fixed order, each with a kind, a name, a logo and a link (spec/landingEntry.md) @throws {never} */
//@ pure
export function tileLabelLead(agent: AgentId): string {
  return tileKindFor(agent) === "CopyOnly" ? copyTileLabelLead : openTileLabelLead;
}

/** Story: Open my agent from its tile / The agent row lists nine agents in a fixed order, each with a kind, a name, a logo and a link (spec/landingEntry.md) @throws {never} */
//@ pure
export function lawOnlyCopyOnlyTilesHaveNoLink(agent: AgentId): boolean {
  //@ ensures \result === true
  return (tileKindFor(agent) === "CopyOnly") === (agentLinkTemplate(agent) === "");
}

/** Story: Open my agent from its tile / The agent row never shows an agent that the app's connector refuses (spec/landingEntry.md) @throws {never} */
//@ pure
export function agentConnectorSurface(agent: AgentId): AgentSurface {
  return agent === "ChatGpt" ? "OpenAiConnectorSurface" : "FullConnectorSurface";
}

/** Story: Open my agent from its tile / The agent row never shows an agent that the app's connector refuses (spec/landingEntry.md) @throws {never} */
//@ pure
export function surfaceServesApp(surface: AgentSurface, app: brandIdentity_AppKey): boolean {
  return (surface === "FullConnectorSurface" || surface === "OpenAiConnectorSurface") && (app === "Ntwrk" || app === "Slop" || app === "Peon" || app === "Friends");
}

/** Story: Open my agent from its tile / The agent row never shows an agent that the app's connector refuses (spec/landingEntry.md) @throws {never} */
//@ pure
export function landingAgentOffered(app: brandIdentity_AppKey, agent: AgentId): boolean {
  return surfaceServesApp(agentConnectorSurface(agent), app);
}

/** Story: Open my agent from its tile / The agent row never shows an agent that the app's connector refuses (spec/landingEntry.md) @throws {never} */
//@ pure
export function lawRefusedAgentIsNeverOffered(app: brandIdentity_AppKey, agent: AgentId): boolean {
  //@ ensures \result === true
  return !(!surfaceServesApp(agentConnectorSurface(agent), app)) || !landingAgentOffered(app, agent);
}

/** Story: Open my agent from its tile / The agent row never shows an agent that the app's connector refuses (spec/landingEntry.md) @throws {never} */
//@ pure
export function lawEveryPageOffersChatGpt(app: brandIdentity_AppKey): boolean {
  //@ ensures \result === true
  return landingAgentOffered(app, "ChatGpt");
}

/** Story: Open my agent from its tile / The agent row never shows an agent that the app's connector refuses (spec/landingEntry.md) @throws {never} */
//@ pure
export function lawOnlyChatGptCanBeRefused(app: brandIdentity_AppKey, agent: AgentId): boolean {
  //@ ensures \result === true
  return !(agent !== "ChatGpt") || landingAgentOffered(app, agent);
}

/** Story: Open my agent from its tile / A desktop-only tile is hidden on a phone, and a copy-only tile needs the page script (spec/landingEntry.md) @throws {never} */
//@ pure
export function desktopOnlyAgent(agent: AgentId): boolean {
  return agent === "Cursor";
}

/** Story: Open my agent from its tile / A desktop-only tile is hidden on a phone, and a copy-only tile needs the page script (spec/landingEntry.md) @throws {never} */
//@ pure
export function tileShown(agent: AgentId, mounted: boolean, device: DeviceKind): boolean {
  return (tileKindFor(agent) !== "CopyOnly" || mounted) && !(desktopOnlyAgent(agent) && device === "Phone");
}

/** Story: Open my agent from its tile / A desktop-only tile is hidden on a phone, and a copy-only tile needs the page script (spec/landingEntry.md) @throws {never} */
//@ pure
export function lawCopyOnlyTileNeedsScript(agent: AgentId, device: DeviceKind): boolean {
  //@ ensures \result === true
  return !(tileKindFor(agent) === "CopyOnly") || !tileShown(agent, false, device);
}

/** Story: Open my agent from its tile / A tile copies the prompt, opens its link, and the status line says what to do next (spec/landingEntry.md) @throws {never} */
//@ pure
export function toastFor(agent: AgentId): StatusLine {
  const local_0: TileKind = tileKindFor(agent);
  return local_0 === "OpensWithPrompt" ? "AgentOpening" : (local_0 === "OpensInstalledApp" ? "SendToAgentApp" : "PasteInAgent");
}

/** Story: Open my agent from its tile / A tile copies the prompt, opens its link, and the status line says what to do next (spec/landingEntry.md) @throws {never} */
//@ pure
export function agentToastText(agent: AgentId): string {
  return agent === "ChatGpt" ? "Opening ChatGPT. The prompt is copied too." : (agent === "Claude" ? "Opening Claude. The prompt is copied too." : (agent === "Grok" ? "Opening Grok. The prompt is copied too." : (agent === "Muse" ? "Copied. Paste it into Muse." : (agent === "Gemini" ? "Copied. Paste it into Gemini." : (agent === "Perplexity" ? "Opening Perplexity. The prompt is copied too." : (agent === "Cursor" ? "Opening Cursor. The prompt is copied too." : (agent === "OpenClaw" ? "Copied. If OpenClaw did not open, send it the prompt." : "Copied. If Hermes did not open, send it the prompt.")))))));
}

/** Story: Open my agent from its tile / A tile copies the prompt, opens its link, and the status line says what to do next (spec/landingEntry.md) @throws {never} */
//@ pure
export function canChooseAgent(s: Landing, agent: AgentId): boolean {
  return tileShown(agent, s.mounted, s.device);
}

/** Story: Open my agent from its tile / A tile copies the prompt, opens its link, and the status line says what to do next (spec/landingEntry.md) @throws {never} */
//@ pure
export function chooseAgent(s: Landing, agent: AgentId, copied: boolean): Landing {
  //@ ensures (inv(s) && canChooseAgent(s, agent)) ==> alwaysCopyButtonNeedsScript(\result)
  //@ ensures (inv(s) && canChooseAgent(s, agent)) ==> alwaysDeviceKnownOnlyWithScript(\result)
  //@ ensures (inv(s) && canChooseAgent(s, agent)) ==> alwaysFollowedAgentHasLink(\result)
  //@ ensures (inv(s) && canChooseAgent(s, agent)) ==> alwaysNoDesktopAgentOnPhone(\result)
  //@ ensures (inv(s) && canChooseAgent(s, agent)) ==> alwaysAgentStatusNamesPressedAgent(\result)
  //@ ensures (inv(s) && canChooseAgent(s, agent)) ==> alwaysWaitClearsPreviousStatus(\result)
  //@ ensures (inv(s) && canChooseAgent(s, agent)) ==> alwaysCopiedStatusHasEvidence(\result)
  //@ ensures (inv(s) && canChooseAgent(s, agent)) ==> alwaysWaitOnlyWhereMessagesOpens(\result)
  //@ ensures (inv(s) && canChooseAgent(s, agent)) ==> alwaysLinkFollowedOnlyWithoutScript(\result)
  //@ ensures (inv(s) && canChooseAgent(s, agent)) ==> alwaysFallbackNeedsScript(\result)
  //@ ensures (inv(s) && canChooseAgent(s, agent)) ==> alwaysStatusNeedsScript(\result)
  //@ ensures (inv(s) && canChooseAgent(s, agent)) ==> stepCopyLabelChangesOnlyByCopy(s, "chooseAgent", \result)
  //@ ensures (inv(s) && canChooseAgent(s, agent)) ==> stepOnlyClipboardConfirmationRecordsSuccess(s, "chooseAgent", \result)
  //@ ensures (inv(s) && canChooseAgent(s, agent)) ==> stepMessagesFallbackShowsNumber(s, "chooseAgent", \result)
  const local_1 = tileKindFor(agent) !== "CopyOnly";
  return { ...s, agentFollowed: s.agentFollowed || local_1, messageCopied: false, messages: s.mounted ? "MessagesIdle" : s.messages, lastAgent: local_1 ? agent : s.lastAgent, statusAgent: s.mounted ? agent : s.statusAgent, status: !s.mounted ? s.status : (copied ? toastFor(agent) : "CopyByHand") };
}

/** Story: Open my agent from its tile / A tile copies the prompt, opens its link, and the status line says what to do next (spec/landingEntry.md) @throws {never} */
//@ pure
export function alwaysFollowedAgentHasLink(s: Landing): boolean {
  return !s.agentFollowed || tileKindFor(s.lastAgent) !== "CopyOnly";
}

/** Story: Open my agent from its tile / A tile copies the prompt, opens its link, and the status line says what to do next (spec/landingEntry.md) @throws {never} */
//@ pure
export function alwaysNoDesktopAgentOnPhone(s: Landing): boolean {
  return !(s.agentFollowed && s.device === "Phone") || !desktopOnlyAgent(s.lastAgent);
}

/** Story: Open my agent from its tile / A tile copies the prompt, opens its link, and the status line says what to do next (spec/landingEntry.md) @throws {never} */
//@ pure
export function alwaysAgentStatusNamesPressedAgent(s: Landing): boolean {
  return !(s.status === "AgentOpening" || s.status === "PasteInAgent" || s.status === "SendToAgentApp") || toastFor(s.statusAgent) === s.status;
}

/** Story: Open my agent from its tile / A tile copies the prompt, opens its link, and the status line says what to do next (spec/landingEntry.md) @throws {never} */
//@ pure
export function sometimesAgentOpening(s: Landing): boolean {
  return s.agentFollowed && s.status === "AgentOpening";
}

/** Story: Open my agent from its tile / A tile copies the prompt, opens its link, and the status line says what to do next (spec/landingEntry.md) @throws {never} */
//@ pure
export function sometimesPasteOnlyAgent(s: Landing): boolean {
  return !s.agentFollowed && s.status === "PasteInAgent";
}

/** Story: Open my agent from its tile / A tile copies the prompt, opens its link, and the status line says what to do next (spec/landingEntry.md) @throws {never} */
//@ pure
export function sometimesInstalledAppAgent(s: Landing): boolean {
  return s.status === "SendToAgentApp";
}

/** Story: Open my agent from its tile / A tile copies the prompt, opens its link, and the status line says what to do next (spec/landingEntry.md) @throws {never} */
//@ pure
export function sometimesCopyByHand(s: Landing): boolean {
  return s.status === "CopyByHand";
}

/** Story: Open my agent from its tile / A tile copies the prompt, opens its link, and the status line says what to do next (spec/landingEntry.md) @throws {never} */
//@ pure
export function sometimesAgentWithoutScript(s: Landing): boolean {
  return !s.mounted && s.agentFollowed;
}

/** Story: Start in Messages instead / The Messages entry writes `join <keyword>` to the shared line (spec/landingEntry.md) @throws {never} */
//@ pure
export function joinKeyword(app: brandIdentity_AppKey): string {
  return brandIdentity_brandFor(app).keyword;
}

/** Story: Start in Messages instead / The device decides whether the entry opens Messages or shows the number (spec/landingEntry.md) @throws {never} */
//@ pure
export function messagesOpensHere(device: DeviceKind): boolean {
  return device === "Phone" || device === "MacDesktop";
}

/** Story: Start in Messages instead / The device decides whether the entry opens Messages or shows the number (spec/landingEntry.md) @throws {never} */
//@ pure
export function messagesFallbackStatus(copied: boolean): StatusLine {
  return copied ? "MessageCopied" : "TextTheNumber";
}

/** Story: Start in Messages instead / The device decides whether the entry opens Messages or shows the number (spec/landingEntry.md) @throws {never} */
//@ pure
export function messagesFallbackTemplate(copied: boolean): string {
  return messagesFallbackStatus(copied) === "MessageCopied" ? messageCopiedTemplate : textTheNumberTemplate;
}

/** Story: Start in Messages instead / The device decides whether the entry opens Messages or shows the number (spec/landingEntry.md) @throws {never} */
//@ pure
export function canChooseMessages(s: Landing): boolean {
  return s.messages !== "MessagesWaiting";
}

/** Story: Start in Messages instead / The device decides whether the entry opens Messages or shows the number (spec/landingEntry.md) @throws {never} */
//@ pure
export function chooseMessages(s: Landing): Landing {
  //@ ensures (inv(s) && canChooseMessages(s)) ==> alwaysCopyButtonNeedsScript(\result)
  //@ ensures (inv(s) && canChooseMessages(s)) ==> alwaysDeviceKnownOnlyWithScript(\result)
  //@ ensures (inv(s) && canChooseMessages(s)) ==> alwaysFollowedAgentHasLink(\result)
  //@ ensures (inv(s) && canChooseMessages(s)) ==> alwaysNoDesktopAgentOnPhone(\result)
  //@ ensures (inv(s) && canChooseMessages(s)) ==> alwaysAgentStatusNamesPressedAgent(\result)
  //@ ensures (inv(s) && canChooseMessages(s)) ==> alwaysWaitClearsPreviousStatus(\result)
  //@ ensures (inv(s) && canChooseMessages(s)) ==> alwaysCopiedStatusHasEvidence(\result)
  //@ ensures (inv(s) && canChooseMessages(s)) ==> alwaysWaitOnlyWhereMessagesOpens(\result)
  //@ ensures (inv(s) && canChooseMessages(s)) ==> alwaysLinkFollowedOnlyWithoutScript(\result)
  //@ ensures (inv(s) && canChooseMessages(s)) ==> alwaysFallbackNeedsScript(\result)
  //@ ensures (inv(s) && canChooseMessages(s)) ==> alwaysStatusNeedsScript(\result)
  //@ ensures (inv(s) && canChooseMessages(s)) ==> stepCopyLabelChangesOnlyByCopy(s, "chooseMessages", \result)
  //@ ensures (inv(s) && canChooseMessages(s)) ==> stepOnlyClipboardConfirmationRecordsSuccess(s, "chooseMessages", \result)
  //@ ensures (inv(s) && canChooseMessages(s)) ==> stepMessagesFallbackShowsNumber(s, "chooseMessages", \result)
  return !s.mounted ? ({ ...s, messages: "MessagesLinkFollowed" } as Landing) : (!messagesOpensHere(s.device) ? ({ ...s, messages: "MessagesFallback", messageCopied: false, status: "TextTheNumber" } as Landing) : ({ ...s, messages: "MessagesWaiting", messageCopied: false, status: "StatusEmpty" } as Landing));
}

/** Story: Start in Messages instead / The device decides whether the entry opens Messages or shows the number (spec/landingEntry.md) @throws {never} */
//@ pure
export function alwaysWaitClearsPreviousStatus(s: Landing): boolean {
  return !(s.messages === "MessagesWaiting") || s.status === "StatusEmpty";
}

/** Story: Start in Messages instead / The device decides whether the entry opens Messages or shows the number (spec/landingEntry.md) @throws {never} */
//@ pure
export function alwaysCopiedStatusHasEvidence(s: Landing): boolean {
  return !(s.status === "MessageCopied") || (s.messages === "MessagesFallback" && s.messageCopied);
}

/** Story: Start in Messages instead / The device decides whether the entry opens Messages or shows the number (spec/landingEntry.md) @throws {never} */
//@ pure
export function alwaysWaitOnlyWhereMessagesOpens(s: Landing): boolean {
  return !(s.messages === "MessagesWaiting" || s.messages === "MessagesOpened") || (s.mounted && messagesOpensHere(s.device));
}

/** Story: Start in Messages instead / The device decides whether the entry opens Messages or shows the number (spec/landingEntry.md) @throws {never} */
//@ pure
export function alwaysLinkFollowedOnlyWithoutScript(s: Landing): boolean {
  return !(s.messages === "MessagesLinkFollowed") || !s.mounted;
}

/** Story: Start in Messages instead / The device decides whether the entry opens Messages or shows the number (spec/landingEntry.md) @throws {never} */
//@ pure
export function alwaysFallbackNeedsScript(s: Landing): boolean {
  return !(s.messages === "MessagesFallback") || s.mounted;
}

/** Story: Start in Messages instead / A clipboard confirmation belongs to the current press (spec/landingEntry.md) @throws {never} */
//@ pure
export function canConfirmMessageCopy(s: Landing, currentPress: boolean): boolean {
  return currentPress && !s.messageCopied && (s.messages === "MessagesWaiting" || (s.messages === "MessagesFallback" && s.status === "TextTheNumber"));
}

/** Story: Start in Messages instead / A clipboard confirmation belongs to the current press (spec/landingEntry.md) @throws {never} */
//@ pure
export function confirmMessageCopy(s: Landing, currentPress: boolean): Landing {
  //@ ensures (inv(s) && canConfirmMessageCopy(s, currentPress)) ==> alwaysCopyButtonNeedsScript(\result)
  //@ ensures (inv(s) && canConfirmMessageCopy(s, currentPress)) ==> alwaysDeviceKnownOnlyWithScript(\result)
  //@ ensures (inv(s) && canConfirmMessageCopy(s, currentPress)) ==> alwaysFollowedAgentHasLink(\result)
  //@ ensures (inv(s) && canConfirmMessageCopy(s, currentPress)) ==> alwaysNoDesktopAgentOnPhone(\result)
  //@ ensures (inv(s) && canConfirmMessageCopy(s, currentPress)) ==> alwaysAgentStatusNamesPressedAgent(\result)
  //@ ensures (inv(s) && canConfirmMessageCopy(s, currentPress)) ==> alwaysWaitClearsPreviousStatus(\result)
  //@ ensures (inv(s) && canConfirmMessageCopy(s, currentPress)) ==> alwaysCopiedStatusHasEvidence(\result)
  //@ ensures (inv(s) && canConfirmMessageCopy(s, currentPress)) ==> alwaysWaitOnlyWhereMessagesOpens(\result)
  //@ ensures (inv(s) && canConfirmMessageCopy(s, currentPress)) ==> alwaysLinkFollowedOnlyWithoutScript(\result)
  //@ ensures (inv(s) && canConfirmMessageCopy(s, currentPress)) ==> alwaysFallbackNeedsScript(\result)
  //@ ensures (inv(s) && canConfirmMessageCopy(s, currentPress)) ==> alwaysStatusNeedsScript(\result)
  //@ ensures (inv(s) && canConfirmMessageCopy(s, currentPress)) ==> stepCopyLabelChangesOnlyByCopy(s, "confirmMessageCopy", \result)
  //@ ensures (inv(s) && canConfirmMessageCopy(s, currentPress)) ==> stepOnlyClipboardConfirmationRecordsSuccess(s, "confirmMessageCopy", \result)
  //@ ensures (inv(s) && canConfirmMessageCopy(s, currentPress)) ==> stepMessagesFallbackShowsNumber(s, "confirmMessageCopy", \result)
  return { ...s, messageCopied: true, status: s.messages === "MessagesFallback" ? "MessageCopied" : s.status };
}

/** Story: Start in Messages instead / A clipboard confirmation belongs to the current press (spec/landingEntry.md) @throws {never} */
//@ pure
export function stepOnlyClipboardConfirmationRecordsSuccess(before: Landing, via: string, after: Landing): boolean {
  return !(!before.messageCopied && after.messageCopied) || via === "confirmMessageCopy";
}

/** Story: Start in Messages instead / A clipboard confirmation belongs to the current press (spec/landingEntry.md) @throws {never} */
//@ pure
export function sometimesClipboardBeforeTimeout(s: Landing): boolean {
  return s.messages === "MessagesWaiting" && s.messageCopied;
}

/** Story: Start in Messages instead / When Messages does not open in 1.5 seconds, the status line shows the number and the message (spec/landingEntry.md) @throws {never} */
//@ pure
export function canSettleMessages(s: Landing): boolean {
  return s.messages === "MessagesWaiting";
}

/** Story: Start in Messages instead / When Messages does not open in 1.5 seconds, the status line shows the number and the message (spec/landingEntry.md) @throws {never} */
//@ pure
export function settleMessages(s: Landing, pageLeft: boolean): Landing {
  //@ ensures (inv(s) && canSettleMessages(s)) ==> alwaysCopyButtonNeedsScript(\result)
  //@ ensures (inv(s) && canSettleMessages(s)) ==> alwaysDeviceKnownOnlyWithScript(\result)
  //@ ensures (inv(s) && canSettleMessages(s)) ==> alwaysFollowedAgentHasLink(\result)
  //@ ensures (inv(s) && canSettleMessages(s)) ==> alwaysNoDesktopAgentOnPhone(\result)
  //@ ensures (inv(s) && canSettleMessages(s)) ==> alwaysAgentStatusNamesPressedAgent(\result)
  //@ ensures (inv(s) && canSettleMessages(s)) ==> alwaysWaitClearsPreviousStatus(\result)
  //@ ensures (inv(s) && canSettleMessages(s)) ==> alwaysCopiedStatusHasEvidence(\result)
  //@ ensures (inv(s) && canSettleMessages(s)) ==> alwaysWaitOnlyWhereMessagesOpens(\result)
  //@ ensures (inv(s) && canSettleMessages(s)) ==> alwaysLinkFollowedOnlyWithoutScript(\result)
  //@ ensures (inv(s) && canSettleMessages(s)) ==> alwaysFallbackNeedsScript(\result)
  //@ ensures (inv(s) && canSettleMessages(s)) ==> alwaysStatusNeedsScript(\result)
  //@ ensures (inv(s) && canSettleMessages(s)) ==> stepCopyLabelChangesOnlyByCopy(s, "settleMessages", \result)
  //@ ensures (inv(s) && canSettleMessages(s)) ==> stepOnlyClipboardConfirmationRecordsSuccess(s, "settleMessages", \result)
  //@ ensures (inv(s) && canSettleMessages(s)) ==> stepMessagesFallbackShowsNumber(s, "settleMessages", \result)
  return pageLeft ? ({ ...s, messages: "MessagesOpened" } as Landing) : ({ ...s, messages: "MessagesFallback", status: messagesFallbackStatus(s.messageCopied) } as Landing);
}

/** Story: Start in Messages instead / When Messages does not open in 1.5 seconds, the status line shows the number and the message (spec/landingEntry.md) @throws {never} */
//@ pure
export function stepMessagesFallbackShowsNumber(before: Landing, via: string, after: Landing): boolean {
  return !((via === "chooseMessages" || via === "settleMessages") && after.messages === "MessagesFallback") || (after.status === "MessageCopied" || after.status === "TextTheNumber");
}

/** Story: Start in Messages instead / When Messages does not open in 1.5 seconds, the status line shows the number and the message (spec/landingEntry.md) @throws {never} */
//@ pure
export function leadsToMessagesSettled(s: Landing, later: Landing): boolean {
  return !(s.messages === "MessagesWaiting") || later.messages !== "MessagesWaiting";
}

/** Story: Start in Messages instead / When Messages does not open in 1.5 seconds, the status line shows the number and the message (spec/landingEntry.md) @throws {never} */
//@ pure
export function sometimesMessagesOpened(s: Landing): boolean {
  return s.messages === "MessagesOpened";
}

/** Story: Start in Messages instead / When Messages does not open in 1.5 seconds, the status line shows the number and the message (spec/landingEntry.md) @throws {never} */
//@ pure
export function sometimesMessageCopiedFallback(s: Landing): boolean {
  return s.messages === "MessagesFallback" && s.status === "MessageCopied";
}

/** Story: Start in Messages instead / When Messages does not open in 1.5 seconds, the status line shows the number and the message (spec/landingEntry.md) @throws {never} */
//@ pure
export function sometimesTextTheNumber(s: Landing): boolean {
  return s.status === "TextTheNumber";
}

/** Story: Start in Messages instead / When Messages does not open in 1.5 seconds, the status line shows the number and the message (spec/landingEntry.md) @throws {never} */
//@ pure
export function sometimesMessagesWithoutScript(s: Landing): boolean {
  return s.messages === "MessagesLinkFollowed";
}

/** Story: Start in Messages instead / When Messages does not open in 1.5 seconds, the status line shows the number and the message (spec/landingEntry.md) @throws {never} */
//@ pure
export function sometimesDesktopShowsNumberAtOnce(s: Landing): boolean {
  return s.messages === "MessagesFallback" && s.device === "OtherDesktop";
}

/** Story: See only what I need to start / The landing page shows the brand, the prompt, the agents, the Messages entry, the status line and two legal links (spec/landingEntry.md) @throws {never} */
//@ pure
export function landingWordsAllowed(words: number): boolean {
  return words >= 0 && words < landingWordLimit;
}

/** Story: See only what I need to start / The landing page shows the brand, the prompt, the agents, the Messages entry, the status line and two legal links (spec/landingEntry.md) @throws {never} */
//@ pure
export function landingHeadingsAllowed(headings: number): boolean {
  return headings === landingHeadingCount;
}

/** Story: See only what I need to start / The landing page shows the brand, the prompt, the agents, the Messages entry, the status line and two legal links (spec/landingEntry.md) @throws {never} */
//@ pure
export function landingShows(landingItem: LandingItem): boolean {
  return landingItems.includes(landingItem);
}

/** Story: See only what I need to start / The landing page shows the brand, the prompt, the agents, the Messages entry, the status line and two legal links (spec/landingEntry.md) @throws {never} */
//@ pure
export function lawLandingHasNoAccountPortal(landingItem: LandingItem): boolean {
  //@ ensures \result === true
  return !(landingItem === "SignInItem" || landingItem === "SettingsItem" || landingItem === "DashboardItem") || !landingShows(landingItem);
}

/** Story: See only what I need to start / The landing page shows the brand, the prompt, the agents, the Messages entry, the status line and two legal links (spec/landingEntry.md) @throws {never} */
//@ pure
export function lawLandingHasNoSafetyOrComplianceText(landingItem: LandingItem): boolean {
  //@ ensures \result === true
  return !(landingItem === "SafetyNoticeItem" || landingItem === "ComplianceItem" || landingItem === "ExplainerItem") || !landingShows(landingItem);
}

/** Story: See only what I need to start / The landing page shows the brand, the prompt, the agents, the Messages entry, the status line and two legal links (spec/landingEntry.md) @throws {never} */
//@ pure
export function lawLandingShowsEveryOtherItem(landingItem: LandingItem): boolean {
  //@ ensures \result === true
  return landingShows(landingItem) === !neverOnLanding.includes(landingItem);
}

/** Story: See only what I need to start / The landing page shows the brand, the prompt, the agents, the Messages entry, the status line and two legal links (spec/landingEntry.md) @throws {never} */
//@ pure
export function alwaysStatusNeedsScript(s: Landing): boolean {
  return !(!s.mounted) || s.status === "StatusEmpty";
}

/** Do the rules allow this event in this state? @throws {never} */
//@ pure
export function enabled(current: Landing, event: Event): boolean {
  if (event.type === "mount") return canMount(current, event.device);
  if (event.type === "pressCopy") return canPressCopy(current);
  if (event.type === "chooseAgent") return canChooseAgent(current, event.agent);
  if (event.type === "chooseMessages") return canChooseMessages(current);
  if (event.type === "confirmMessageCopy") return canConfirmMessageCopy(current, event.currentPress);
  if (event.type === "settleMessages") return canSettleMessages(current);
  return false;
}

/** Apply an event. An event the rules do not allow leaves the state unchanged. @throws {never} */
//@ pure
export function step(current: Landing, event: Event): Landing {
  //@ requires inv(current)
  //@ ensures inv(\result)
  if (event.type === "mount") return canMount(current, event.device) ? mount(current, event.device) : current;
  if (event.type === "pressCopy") return canPressCopy(current) ? pressCopy(current, event.copied) : current;
  if (event.type === "chooseAgent") return canChooseAgent(current, event.agent) ? chooseAgent(current, event.agent, event.copied) : current;
  if (event.type === "chooseMessages") return canChooseMessages(current) ? chooseMessages(current) : current;
  if (event.type === "confirmMessageCopy") return canConfirmMessageCopy(current, event.currentPress) ? confirmMessageCopy(current, event.currentPress) : current;
  if (event.type === "settleMessages") return canSettleMessages(current) ? settleMessages(current, event.pageLeft) : current;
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
    if (type === "mount") { const r0 = Object.hasOwn(raw, "device") ? raw["device"] : undefined; const p0 = (r0 === "NotDetected" || r0 === "Phone" || r0 === "MacDesktop" || r0 === "OtherDesktop") ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "mount", device: p0 }; }
    if (type === "pressCopy") { const r0 = Object.hasOwn(raw, "copied") ? raw["copied"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "pressCopy", copied: p0 }; }
    if (type === "chooseAgent") { const r0 = Object.hasOwn(raw, "agent") ? raw["agent"] : undefined; const p0 = (r0 === "ChatGpt" || r0 === "Claude" || r0 === "Grok" || r0 === "Muse" || r0 === "Gemini" || r0 === "Perplexity" || r0 === "Cursor" || r0 === "OpenClaw" || r0 === "Hermes") ? r0 : undefined; if (p0 === undefined) return undefined; const r1 = Object.hasOwn(raw, "copied") ? raw["copied"] : undefined; const p1 = typeof r1 === "boolean" ? r1 : undefined; if (p1 === undefined) return undefined; return { type: "chooseAgent", agent: p0, copied: p1 }; }
    if (type === "chooseMessages") return { type: "chooseMessages" };
    if (type === "confirmMessageCopy") { const r0 = Object.hasOwn(raw, "currentPress") ? raw["currentPress"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "confirmMessageCopy", currentPress: p0 }; }
    if (type === "settleMessages") { const r0 = Object.hasOwn(raw, "pageLeft") ? raw["pageLeft"] : undefined; const p0 = typeof r0 === "boolean" ? r0 : undefined; if (p0 === undefined) return undefined; return { type: "settleMessages", pageLeft: p0 }; }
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
export function parseState(x: unknown): Landing | undefined {
  try {
    const parse_Landing = (v: unknown): Landing | undefined => { if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined; const o0 = v as Record<string, unknown>; if (Object.keys(o0).length !== 9) return undefined; const f0_r0 = Object.hasOwn(o0, "mounted") ? o0["mounted"] : undefined; const f0_v0 = typeof f0_r0 === "boolean" ? f0_r0 : undefined; if (f0_v0 === undefined) return undefined; const f0_r1 = Object.hasOwn(o0, "device") ? o0["device"] : undefined; const f0_v1 = (f0_r1 === "NotDetected" || f0_r1 === "Phone" || f0_r1 === "MacDesktop" || f0_r1 === "OtherDesktop") ? f0_r1 : undefined; if (f0_v1 === undefined) return undefined; const f0_r2 = Object.hasOwn(o0, "copy") ? o0["copy"] : undefined; const f0_v2 = (f0_r2 === "CopyHidden" || f0_r2 === "CopyReady" || f0_r2 === "CopyCopied" || f0_r2 === "CopySelected") ? f0_r2 : undefined; if (f0_v2 === undefined) return undefined; const f0_r3 = Object.hasOwn(o0, "status") ? o0["status"] : undefined; const f0_v3 = (f0_r3 === "StatusEmpty" || f0_r3 === "AgentOpening" || f0_r3 === "PasteInAgent" || f0_r3 === "SendToAgentApp" || f0_r3 === "CopyByHand" || f0_r3 === "MessageCopied" || f0_r3 === "TextTheNumber") ? f0_r3 : undefined; if (f0_v3 === undefined) return undefined; const f0_r4 = Object.hasOwn(o0, "messages") ? o0["messages"] : undefined; const f0_v4 = (f0_r4 === "MessagesIdle" || f0_r4 === "MessagesLinkFollowed" || f0_r4 === "MessagesWaiting" || f0_r4 === "MessagesOpened" || f0_r4 === "MessagesFallback") ? f0_r4 : undefined; if (f0_v4 === undefined) return undefined; const f0_r5 = Object.hasOwn(o0, "messageCopied") ? o0["messageCopied"] : undefined; const f0_v5 = typeof f0_r5 === "boolean" ? f0_r5 : undefined; if (f0_v5 === undefined) return undefined; const f0_r6 = Object.hasOwn(o0, "agentFollowed") ? o0["agentFollowed"] : undefined; const f0_v6 = typeof f0_r6 === "boolean" ? f0_r6 : undefined; if (f0_v6 === undefined) return undefined; const f0_r7 = Object.hasOwn(o0, "lastAgent") ? o0["lastAgent"] : undefined; const f0_v7 = (f0_r7 === "ChatGpt" || f0_r7 === "Claude" || f0_r7 === "Grok" || f0_r7 === "Muse" || f0_r7 === "Gemini" || f0_r7 === "Perplexity" || f0_r7 === "Cursor" || f0_r7 === "OpenClaw" || f0_r7 === "Hermes") ? f0_r7 : undefined; if (f0_v7 === undefined) return undefined; const f0_r8 = Object.hasOwn(o0, "statusAgent") ? o0["statusAgent"] : undefined; const f0_v8 = (f0_r8 === "ChatGpt" || f0_r8 === "Claude" || f0_r8 === "Grok" || f0_r8 === "Muse" || f0_r8 === "Gemini" || f0_r8 === "Perplexity" || f0_r8 === "Cursor" || f0_r8 === "OpenClaw" || f0_r8 === "Hermes") ? f0_r8 : undefined; if (f0_v8 === undefined) return undefined; return { mounted: f0_v0, device: f0_v1, copy: f0_v2, status: f0_v3, messages: f0_v4, messageCopied: f0_v5, agentFollowed: f0_v6, lastAgent: f0_v7, statusAgent: f0_v8 }; };
    const parsed: Landing | undefined = parse_Landing(x);
    return parsed !== undefined && inv(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Proof obligation: the initial state satisfies every `always` rule. */
export function initialHolds(): Landing {
  //@ ensures inv(\result)
  return initial;
}
