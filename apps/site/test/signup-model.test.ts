import { afterAll, describe, expect, test } from "vitest";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PLUGINS_DIR, SITES, type Site, pluginSignupProblems, replaySignupPaths, signupStepProblems, skillText } from "../sites.ts";
import type { SignupReport } from "../../../packages/core/src/generated/agentSignup.ts";

const tmp = mkdtempSync(join(tmpdir(), "signup-model-test-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const site = (app: string): Site => SITES.find(s => s.app === app)!;

const NATIVE_STOPS: SignupReport[] = [
  "ReportSaved", "ReportUnsupported", "ReportOtherApp", "ReportUnderAge", "ReportDeclined", "ReportSaveUnconfirmed",
  "ReportAlreadyMember", "ReportInviteNeeded", "ReportInviteUnavailable", "ReportOnHold", "ReportStopped", "ReportNotSaved",
];

describe("each served skill replays every path of the unified agentSignup model", () => {
  for (const s of SITES) {
    test(s.domain, () => {
      const { problems, paths } = replaySignupPaths(s, skillText(s.skill));
      expect(problems).toEqual([]);
      const setups = paths.filter(p => p.branch === null).map(p => `${p.setup} ${p.transport} ${p.report}`);
      expect(setups).toEqual([
        "ToolsPresent NativeConnectorHandoff ReportSaved",
        "ConversationOnly ConversationDraft ReportDraftOnly",
      ]);
      expect(new Set(paths.filter(p => p.transport === "NativeConnectorHandoff").map(p => p.report))).toEqual(new Set(NATIVE_STOPS));
      expect(new Set(paths.filter(p => p.transport === "ConversationDraft").map(p => p.report)))
        .toEqual(new Set(["ReportDraftOnly", "ReportUnderAge", "ReportDeclined"]));
    });
  }
});

test("a path below the join age stops, and a teen path ends at the end of its transport", () => {
  for (const s of SITES) {
    const { paths } = replaySignupPaths(s, skillText(s.skill));
    const under13 = paths.filter(p => p.branch?.startsWith("draftProfile(Under13)"));
    expect(under13.length, s.domain).toBeGreaterThan(0);
    for (const p of under13) expect(p.report, `${s.domain} ${p.setup}`).toBe("ReportUnderAge");
    const teen = paths.filter(p => p.branch?.startsWith("draftProfile(Teen)"));
    expect(teen.length, s.domain).toBeGreaterThan(0);
    for (const p of teen) expect(p.report, `${s.domain} ${p.setup}`).toBe(p.transport === "ConversationDraft" ? "ReportDraftOnly" : "ReportSaved");
  }
});

test("a person who asks for changes drafts again, and a person who has not finished in the browser goes back to the browser step", () => {
  for (const s of SITES) {
    const { paths } = replaySignupPaths(s, skillText(s.skill));
    for (const p of paths.filter(x => x.branch?.startsWith("decideApproval(AskChanges)"))) {
      expect(p.report, `${s.domain} ${p.setup}`).toBe(p.transport === "ConversationDraft" ? "ReportDraftOnly" : "ReportSaved");
    }
    expect(paths.some(p => p.branch?.startsWith("observeBrowser(BrowserWaiting, true)") && p.report === "ReportSaved"), s.domain).toBe(true);
    expect(paths.some(p => p.branch?.startsWith("checkSiteStatus(true, SiteNotJoined)") && p.report === "ReportSaveUnconfirmed"), s.domain).toBe(true);
  }
});

test("the existing-connection path cannot check site status before the browser step", () => {
  for (const s of SITES) {
    const text = skillText(s.skill);
    expect(text, s.domain).toMatch(/<!--\s*agentSignup NativeConnectorHandoff:[^>]*\bobserveBrowser\b/);
    const withoutBrowser = text.replace(/<!--\s*agentSignup NativeConnectorHandoff:\s*observeBrowser\s*-->/g, "");
    expect(withoutBrowser).not.toMatch(/\bobserveBrowser\b/);
    expect(signupStepProblems(s, withoutBrowser).join("\n"), s.domain)
      .toContain('the agentSignup model does not allow "checkSiteStatus" in phase HandedOff (NativeConnectorHandoff)');
  }
});

test("every plugin snapshot replays every path of the agentSignup model", () => {
  expect(pluginSignupProblems()).toEqual([]);
});

test("a plugin snapshot that hands off before the draft approval is reported with its plugin path", () => {
  const plugins = join(tmp, "plugins");
  for (const name of ["claude-plugin", "openai-plugin"]) cpSync(join(PLUGINS_DIR, name, "skills"), join(plugins, name, "skills"), { recursive: true });
  const file = join(plugins, "claude-plugin", "skills", "slop-date", "SKILL.md");
  const source = readFileSync(file, "utf8");
  const reordered = source.replace(
    /<!-- agentSignup NativeConnectorHandoff: (decideApproval|offerHandoff) -->/g,
    (_, event) => `<!-- agentSignup NativeConnectorHandoff: ${event === "decideApproval" ? "offerHandoff" : "decideApproval"} -->`,
  );
  expect(reordered).not.toBe(source);
  writeFileSync(file, reordered);
  const problems = pluginSignupProblems(plugins).join("\n");
  expect(problems).toContain("packages/claude-plugin/skills/slop-date/SKILL.md:");
  expect(problems).toContain('the agentSignup model does not allow "offerHandoff" in phase AwaitingApproval (NativeConnectorHandoff)');
  expect(problems).not.toContain("packages/openai-plugin/");
});
