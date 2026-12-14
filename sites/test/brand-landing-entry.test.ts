// spec/brandIdentity.md, "Story: One component set for every brand"
// spec/landingEntry.md, "Story: Take the signup prompt to my agent"
// spec/landingEntry.md, "Story: Open my agent from its tile"
// spec/landingEntry.md, "Story: Start in Messages instead"
// spec/landingEntry.md, "Story: See only what I need to start"
// spec/agentEntry.md, "Story: Get from an app site or a text into my own agent"
import { describe, expect, test } from "vitest";
import {
  accentTokens,
  appKeys,
  brandFor,
  colorIsClearOfAccent,
  faviconMedia,
  hoverFillIsClear,
  inverseIsReadable,
  markTileFill,
  partTokens,
  ringIsTheAccent,
  siteUsesPart,
  stateColors,
  stateToken,
  type SharedPart,
} from "../../packages/core/src/generated/brandIdentity.ts";
import {
  copyLabel,
  initial as landingInitial,
  landingShows,
  messagesFallbackTemplate,
  messagesWaitMs,
  neverOnLanding,
  step as landingStep,
} from "../../packages/core/src/generated/landingEntry.ts";
import {
  initial as entryInitial,
  linkedAssistants,
  routeFor,
  skillFor,
  step as entryStep,
  updateDeliveryFor,
  updateLinkTemplate,
} from "../../packages/core/src/generated/agentEntry.ts";
import { renderLanding } from "../../apps/site/test/render.tsx";
import { TEXT_LINE } from "../skills.config.ts";

describe("brand identity: shared component set, color rules, and favicon media", () => {
  test("every site uses the same parts with brand accent tokens, and only peon adds the browser join flow", () => {
    const sharedParts: SharedPart[] = [
      "PartMark", "PartHeadline", "PartPrompt", "PartAgentRow", "PartMessages",
      "PartStatus", "PartFooter", "PartLegalText", "PartNotFound",
    ];
    for (const app of appKeys) {
      for (const part of sharedParts) {
        expect(siteUsesPart(app, part), `${app} ${part}`).toBe(true);
        expect(partTokens(app, part)).toEqual(accentTokens(brandFor(app).accent));
      }
      expect(siteUsesPart(app, "PartJoinFlow"), app).toBe(app === "Peon");
    }
    expect(markTileFill("GraphMark")).toBe("PrimaryFill");
    expect(markTileFill("HeartMark")).toBe("PrimaryFill");
    expect(markTileFill("NecktieMark")).toBe("PrimaryFill");
    expect(markTileFill("TwoCirclesMark")).toBe("BackgroundFill");
    expect(faviconMedia("LightScheme")).toBe("");
    expect(faviconMedia("DarkScheme")).toBe("(prefers-color-scheme: dark)");

    expect(ringIsTheAccent("oklch(0.5 0.13 150)", "oklch(0.5 0.13 150)")).toBe(true);
    expect(ringIsTheAccent("oklch(0.5 0.13 150)", "oklch(0.2 0.04 62)")).toBe(false);
    expect(colorIsClearOfAccent(99)).toBe(false);
    expect(colorIsClearOfAccent(100)).toBe(true);
    expect(hoverFillIsClear(120, true)).toBe(true);
    expect(hoverFillIsClear(120, false)).toBe(false);
    expect(hoverFillIsClear(50, true)).toBe(false);
    expect(inverseIsReadable(45, 30)).toBe(true);
    expect(inverseIsReadable(44, 30)).toBe(false);
    expect(inverseIsReadable(45, 29)).toBe(false);
    expect(new Set(stateColors.map(stateToken)).size).toBe(4);
  });
});

describe("landing entry: Copy fallback, agent tile statuses, Messages waiting/settling, and minimal items", () => {
  test("Copy shows Copied on clipboard success and Selected: press copy on refusal", () => {
    const mounted = landingStep(landingInitial, { type: "mount", device: "MacDesktop" });
    const copied = landingStep(mounted, { type: "pressCopy", copied: true });
    const selected = landingStep(mounted, { type: "pressCopy", copied: false });
    expect(copyLabel(copied.copy)).toBe("Copied");
    expect(copyLabel(selected.copy)).toBe("Selected: press copy");
    expect(renderLanding("Ntwrk", copied, { textLine: TEXT_LINE })).toContain(">Copied</button>");
    expect(renderLanding("Ntwrk", selected, { textLine: TEXT_LINE })).toContain(">Selected: press copy</button>");
  });

  test("agent tile renders installed-app and copy-by-hand status lines when pressed", () => {
    const mounted = landingStep(landingInitial, { type: "mount", device: "OtherDesktop" });
    const installed = landingStep(mounted, { type: "chooseAgent", agent: "OpenClaw", copied: true });
    expect(installed.status).toBe("SendToAgentApp");
    expect(renderLanding("Slop", installed, { textLine: TEXT_LINE }))
      .toContain("Copied. If OpenClaw did not open, send it the prompt.");

    const byHand = landingStep(mounted, { type: "chooseAgent", agent: "Claude", copied: false });
    expect(byHand.status).toBe("CopyByHand");
    expect(renderLanding("Slop", byHand, { textLine: TEXT_LINE }))
      .toContain("Copy the prompt, then paste it into your agent.");
  });

  test("Messages entry shows immediate fallback on OtherDesktop and settles after 1500ms or page hide on Phone/Mac", () => {
    expect(messagesWaitMs).toBe(1500);
    // OtherDesktop shows fallback immediately.
    const desktop = landingStep(landingInitial, { type: "mount", device: "OtherDesktop" });
    const desktopFailed = landingStep(desktop, { type: "chooseMessages" });
    const desktopCopied = landingStep(desktopFailed, { type: "confirmMessageCopy", currentPress: true });
    expect(desktopCopied.messages).toBe("MessagesFallback");
    expect(desktopCopied.status).toBe("MessageCopied");
    expect(renderLanding("Friends", desktopCopied, { textLine: TEXT_LINE }))
      .toContain(`Message copied. Text it to ${TEXT_LINE} if iMessage did not open.`);

    expect(desktopFailed.status).toBe("TextTheNumber");
    expect(messagesFallbackTemplate(false)).toBe("Text “{message}” to {number}.");
    expect(renderLanding("Friends", desktopFailed, { textLine: TEXT_LINE }))
      .toContain(`Text “join friends” to ${TEXT_LINE}.`);

    // Phone waits for Messages, then opens if page goes hidden or falls back on timeout.
    const phone = landingStep(landingInitial, { type: "mount", device: "Phone" });
    const pending = landingStep(phone, { type: "chooseMessages" });
    const waiting = landingStep(pending, { type: "confirmMessageCopy", currentPress: true });
    expect(waiting.messages).toBe("MessagesWaiting");
    const opened = landingStep(waiting, { type: "settleMessages", pageLeft: true });
    expect(opened.messages).toBe("MessagesOpened");
    expect(opened.status).toBe("StatusEmpty");
    const timedOut = landingStep(waiting, { type: "settleMessages", pageLeft: false });
    expect(timedOut.messages).toBe("MessagesFallback");
    expect(timedOut.status).toBe("MessageCopied");
    const retried = landingStep(timedOut, { type: "chooseMessages" });
    expect(retried.status).toBe("StatusEmpty");
    expect(landingStep(retried, { type: "confirmMessageCopy", currentPress: false }).messageCopied).toBe(false);
    const switched = landingStep(waiting, { type: "chooseAgent", agent: "ChatGpt", copied: true });
    expect(switched.status).toBe("AgentOpening");
    expect(switched.messages).toBe("MessagesIdle");
    expect(landingStep(waiting, { type: "pressCopy", copied: true }).messages).toBe("MessagesIdle");

    // Never-on-landing items are excluded.
    for (const excluded of neverOnLanding) {
      expect(landingShows(excluded), excluded).toBe(false);
    }
  });
});

describe("agent entry: skill routes, update links, and channel delivery", () => {
  test("site prompts start signup, OpenAI plugin refuses slop, and update references resolve without loading a skill", () => {
    const fromSite = entryStep(entryStep(entryInitial, { type: "arrive", entryKind: "FromSite", app: "Slop" }), { type: "resolveSkill", wantsSignup: false });
    expect(fromSite).toMatchObject({ phase: "FollowingSkill", skill: skillFor("Slop") });

    const fromCatalog = entryStep(entryStep(entryInitial, { type: "arrive", entryKind: "FromSkillCatalog", app: "Peon" }), { type: "resolveSkill", wantsSignup: false });
    expect(fromCatalog).toMatchObject({ phase: "Explaining", skill: skillFor("Peon") });

    expect(routeFor("FromOpenAiPlugin", "Slop")).toBe("NoRoute");
    const refusedSlop = entryStep(entryStep(entryInitial, { type: "arrive", entryKind: "FromOpenAiPlugin", app: "Slop" }), { type: "resolveSkill", wantsSignup: true });
    expect(refusedSlop).toMatchObject({ phase: "EntryRefused", skill: "" });

    const arrivedUpdate = entryStep(entryInitial, { type: "arrive", entryKind: "FromUpdateLink", app: "Ntwrk" });
    expect(entryStep(arrivedUpdate, { type: "resolveUpdate", connected: false, referenceOwn: true })).toMatchObject({ phase: "NeedsConnection", skill: "" });
    expect(entryStep(arrivedUpdate, { type: "resolveUpdate", connected: true, referenceOwn: true })).toMatchObject({ phase: "UpdateShown", skill: "" });
    expect(entryStep(arrivedUpdate, { type: "resolveUpdate", connected: true, referenceOwn: false })).toMatchObject({ phase: "NothingNewShown", skill: "" });

    expect(updateDeliveryFor("IMessage", false)).toBe("InThread");
    expect(updateDeliveryFor("IMessage", true)).toBe("AssistantLink");
    expect(updateDeliveryFor("Sms", true)).toBe("ButtonPage");
    expect(updateDeliveryFor("Telegram", true)).toBe("ButtonPage");

    expect(updateLinkTemplate("ChatGptAssistant")).toBe("https://chatgpt.com/?prompt={q}");
    for (const assistant of linkedAssistants) {
      expect(updateLinkTemplate(assistant)).not.toBe("https://chatgpt.com/?q={q}");
    }
  });
});
