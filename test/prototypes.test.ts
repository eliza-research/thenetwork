import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..");
const PROTO_DIR = resolve(ROOT, "prototype");

const CORE_HTML_FILES = ["index.html", "join.html", "auth.html", "observatory.html"] as const;
const ALL_HTML_FILES = [...CORE_HTML_FILES, "marketing.html"] as const;

function readProto(name: string): string {
  return readFileSync(resolve(PROTO_DIR, name), "utf8");
}

function extractInlineScripts(html: string): string[] {
  const scripts: string[] = [];
  const re = /<script(?:\s+[^>]*)?>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html)) !== null) {
    const tagOpen = match[0].slice(0, match[0].indexOf(">") + 1);
    if (/\bsrc\s*=/.test(tagOpen)) continue;
    const body = match[1]?.trim();
    if (body) scripts.push(body);
  }
  return scripts;
}

function extractColorTokensBySelector(css: string): Map<string, Map<string, string>> {
  const result = new Map<string, Map<string, string>>();
  // Parse top-level and @media blocks cleanly
  const stripComments = css.replace(/\/\*[\s\S]*?\*\//g, "");

  function parseBlock(text: string, prefix: string) {
    let i = 0;
    while (i < text.length) {
      const open = text.indexOf("{", i);
      if (open === -1) break;
      const header = text.slice(i, open).trim();
      let depth = 1;
      let j = open + 1;
      while (j < text.length && depth > 0) {
        if (text[j] === "{") depth += 1;
        else if (text[j] === "}") depth -= 1;
        j += 1;
      }
      const body = text.slice(open + 1, j - 1);
      if (header.startsWith("@media")) {
        parseBlock(body, `${header} :: `);
      } else if (header.includes("[data-brand=")) {
        const key = `${prefix}${header.replace(/\s+/g, " ")}`;
        const map = result.get(key) ?? new Map<string, string>();
        for (const decl of body.split(";")) {
          const idx = decl.indexOf(":");
          if (idx === -1) continue;
          const prop = decl.slice(0, idx).trim();
          const val = decl.slice(idx + 1).trim();
          if (prop.startsWith("--") && val.includes("oklch(")) {
            map.set(prop, val);
          }
        }
        if (map.size > 0) result.set(key, map);
      }
      i = j;
    }
  }

  parseBlock(stripComments, "");
  return result;
}

describe("Interactive HTML prototypes", () => {
  it("contains all prototype HTML files plus tokens.css and shared.js", () => {
    for (const file of [...ALL_HTML_FILES, "tokens.css", "shared.js"]) {
      expect(existsSync(resolve(PROTO_DIR, file)), `${file} should exist`).toBe(true);
    }
  });

  it("compiles all inline <script> blocks and shared.js with zero JS syntax errors", () => {
    const sharedJs = readProto("shared.js");
    expect(() => new Function(sharedJs)).not.toThrow();

    for (const file of ALL_HTML_FILES) {
      const html = readProto(file);
      const scripts = extractInlineScripts(html);
      expect(scripts.length, `${file} should contain an inline script`).toBeGreaterThan(0);
      for (const script of scripts) {
        expect(() => new Function(script), `${file} inline script should parse cleanly`).not.toThrow();
      }
    }
  });

  it("matches packages/design-system/generated/brands.css with 0 brand token drift and includes Host Grotesk @font-face", () => {
    const tokensCss = readProto("tokens.css");
    const brandsCss = readFileSync(resolve(ROOT, "packages/design-system/generated/brands.css"), "utf8");
    const fontsCss = readFileSync(resolve(ROOT, "packages/design-system/fonts.css"), "utf8");

    expect(fontsCss).toContain('font-family: "Host Grotesk"');
    expect(tokensCss).toContain("@font-face");
    expect(tokensCss).toContain('font-family: "Host Grotesk"');
    expect(tokensCss).toContain("host-grotesk.woff2");

    // Verify @media (prefers-color-scheme: dark) matches arbitrary [data-brand] ancestors
    for (const brand of ["network", "slop", "friends", "peon"]) {
      expect(tokensCss).toContain(`[data-brand="${brand}"]:not(.light, .light *)`);
    }

    const expected = extractColorTokensBySelector(brandsCss);
    const actual = extractColorTokensBySelector(tokensCss);
    expect(expected.size).toBe(16); // 4 brands x (base + media dark + .light + .dark)

    for (const [selector, expectedTokens] of expected.entries()) {
      const actualTokens = actual.get(selector);
      expect(actualTokens, `Missing selector in prototype/tokens.css: ${selector}`).toBeDefined();
      for (const [prop, val] of expectedTokens.entries()) {
        expect(actualTokens?.get(prop), `Token drift for ${selector} ${prop}`).toBe(val);
      }
    }
  });

  it("has zero hardcoded oklch(...) values outside CSS token definitions", () => {
    for (const file of [...ALL_HTML_FILES, "shared.js"]) {
      const content = readProto(file);
      expect(content, `${file} must not contain raw oklch(...)`).not.toMatch(/oklch\(/);
    }

    // In tokens.css, every oklch(...) occurrence must appear on a custom property (--*) line
    const tokensCss = readProto("tokens.css");
    const badLines = tokensCss
      .split("\n")
      .filter((line) => line.includes("oklch(") && !/^\s*--[a-z0-9-]+\s*:/.test(line));
    expect(badLines, "tokens.css must only use oklch() in CSS custom property definitions").toEqual([]);
  });

  it("computes signupClockDay and ageFromBirthdate in UTC-12 in shared.js", () => {
    const sharedJs = readProto("shared.js");
    const fakeWindow: Record<string, unknown> = { location: { hash: "" } };
    const fn = new Function("window", "document", sharedJs);
    fn(fakeWindow, { documentElement: { setAttribute() {}, classList: { remove() {}, add() {} } } });

    const proto = fakeWindow.NetworkProto as {
      signupClockDay: (ms?: number) => { year: number; month: number; day: number };
      ageFromBirthdate: (dob: string, nowMs?: number) => number | null;
      LANE_ORDER_BY_APP: Record<string, string[]>;
    };

    // 2026-05-10T06:00:00Z is 2026-05-09 18:00 in UTC-12
    const utcMorning = Date.UTC(2026, 4, 10, 6, 0, 0);
    expect(proto.signupClockDay(utcMorning)).toEqual({ year: 2026, month: 5, day: 9 });
    // Someone born 2008-05-10 is still 17 in UTC-12 at 2026-05-10T06:00:00Z
    expect(proto.ageFromBirthdate("2008-05-10", utcMorning)).toBe(17);
    // And turns 18 once UTC-12 reaches 2026-05-10 (at 2026-05-10T12:00:00Z)
    expect(proto.ageFromBirthdate("2008-05-10", Date.UTC(2026, 4, 10, 12, 0, 0))).toBe(18);
    // Future date relative to UTC-12 today is refused
    expect(proto.ageFromBirthdate("2026-05-10", utcMorning)).toBeNull();

    expect(proto.LANE_ORDER_BY_APP.peon).toEqual(["Business", "Friendship", "Dating"]);
    expect(proto.LANE_ORDER_BY_APP.slop).toEqual(["Dating", "Friendship", "Business"]);
    expect(proto.LANE_ORDER_BY_APP.friends).toEqual(["Friendship", "Dating", "Business"]);
    expect(proto.LANE_ORDER_BY_APP.network).toEqual(["Friendship", "Dating", "Business"]);
  });

  it("enforces landingEntry.md and sitePages.md invariants in prototype/index.html", () => {
    const html = readProto("index.html");
    const handleAgentMatch = html.match(/function handleAgent\([\s\S]*?\n      \}/);
    expect(handleAgentMatch).not.toBeNull();
    // stepCopyLabelChangesOnlyByCopy: handleAgent must never assign state.copyState
    expect(handleAgentMatch![0]).not.toMatch(/state\.copyState\s*=/);

    // Link-bearing tiles render real <a href=...> links
    expect(html).toContain('<a class="agent-tile" href=');
    // MacDesktop vs OtherDesktop split
    expect(html).toContain("MacDesktop");
    expect(html).toContain("OtherDesktop");
    expect(html).toContain("messagesOpensHere");
    // alwaysStatusNeedsScript: noscript skips interactive bindings
    expect(html).toContain('if (state.scriptMode === "mounted" && state.page === "landing")');
    // Update handoff /t/T-7F3K9Q uses canonical ref, static <a rel="noreferrer">, Reply by text, no dev copy
    expect(html).toContain("T-7F3K9Q");
    expect(html).not.toContain("UPD-492");
    expect(html).not.toContain("Static handoff page");
    expect(html).toContain('rel="noreferrer"');
    expect(html).toContain("Reply by text");
  });

  it("satisfies browserJoin.md and all 7 one-step page specs in prototype/join.html", () => {
    const html = readProto("join.html");

    // Typing focus fix: data-help-addr input listener must not call render()
    const helpInputBlock = html.match(/helpTextarea\.addEventListener\("input",[\s\S]*?\}\);/);
    expect(helpInputBlock).not.toBeNull();
    expect(helpInputBlock![0]).not.toContain("render()");

    // /join checks
    expect(html).toContain("Join The Network");
    expect(html).toContain("One Network account. Starting with");
    expect(html).toContain("except friendship for ages 13–17");
    expect(html).toContain("/terms#sms");
    expect(html).toContain("/privacy");
    expect(html).toContain("LeftForCloud");
    expect(html).toContain("recordedAgeFloor");
    expect(html).toContain("sign_in_expired");
    expect(html).toContain("sign_in_refused");
    expect(html).toContain("sign_in_unavailable");

    // /photos/view invariants: reportLost NOT on ViewReported, PHOTO LINK + mailto on ViewGone, pointer-events on inner img
    const viewReportedBlock = html.match(/if \(state\.viewScreen === "ViewReported"\)[\s\S]*?\n        \}/);
    expect(viewReportedBlock).not.toBeNull();
    expect(viewReportedBlock![0]).not.toContain("reportLost");
    expect(html).toContain("It stays here on this phone until");
    expect(html).toContain("PHOTO LINK");
    expect(html).toContain("mailto:help@ntwrk.party");
    expect(html).toContain(".view-photo-img");

    // /lanes, /phone, /home-help, /photos/add, /photos/check, /photos/mine completeness
    for (const token of [
      "LanesLoading", "LanesChecking", "SavePartialBlocked", "SaveNotAllowed", "SaveFailed", "SaveUnreachable",
      "PhoneSameNumber", "PhoneRateLimited", "PhoneStartAgain", "PhoneNumberInUse", "phoneReauthNotice", "phoneCloudSignedOut",
      "HelpUnavailable", "Requester", "Helper", "Unknown",
      "PhotoBadLink", "PhotoChecking", "addSomeRefused", 'type="file"',
      "ProposalOpening", "ProposalBadLink", "ProposalOpenFailed", "ProposalShown", "ProposalPicking",
      "ProposalSent", "ProposalClosed", "ProposalLapsed", "ProposalChanged", "ProposalRefused", "ProposalOtherDevice",
      "HoldingsUnavailable", "HoldingsOpenFailed", "Nobody has it.",
    ]) {
      expect(html, `join.html missing required state/control: ${token}`).toContain(token);
    }
    expect(html).not.toContain("No scores are shown.");
    expect(html).not.toContain("in this run");
    expect(html).not.toContain("re-run");
    expect(html).not.toContain("data-check-cancel-pick");

    expect(html).toContain("Jobs, gigs, and cofounders");
    expect(html).not.toContain("Hiring, roles, and cofounders");
    expect(html).toContain("data-work-modes");
    expect(html).toContain("<legend>Work modes</legend>");
    expect(html).toContain('key: "hiring", label: "Hiring"');
    expect(html).toContain('key: "seeking", label: "Seeking"');
    expect(html).toContain('key: "gigs-posting", label: "Gigs Posting"');
    expect(html).toContain('key: "gigs-taking", label: "Gigs Taking"');
    expect(html).toContain('key: "cofounders", label: "Cofounders"');
    expect(html).toContain("showWorkModes = !isMinor && Boolean(state.lanesSelected.Business)");
    expect(html).toContain("data-lanes-disclosure");
    expect(html).toContain('isMinor ? "Tags" : "Tags &amp; local exchange"');
    expect(html).toContain("data-saved-tags");
    expect(html).toContain("data-saved-tag");
    expect(html).toContain("data-tag-chip");
    expect(html).toContain("data-exchange-toggle");
    expect(html).toContain("Local exchange");
    expect(html).toContain("P.tagsForAge(state.lanesAge)");
    expect(html).toContain("P.TAG_BY_ID");
    expect(html).not.toContain("QUICK_TAG_CHIPS");

    const lanesViewSrc = readFileSync(resolve(ROOT, "packages/ui/src/components/LanesPageView.tsx"), "utf8");
    expect(lanesViewSrc).toContain("TAG_BY_ID");
    expect(lanesViewSrc).toContain("isTagVisibleForAge");
    expect(lanesViewSrc).toContain("isProtectedCulturalFacet");
    expect(lanesViewSrc).toContain("node.teenAllowed && node.allAgesSafe");
  });

  it("keeps prototype/shared.js TAG_CATALOG aligned with ontology.ts and has zero dead data-* event listeners across prototype/*.html", async () => {
    const { TAG_BY_ID } = await import("../packages/core/src/tags/ontology.ts");
    const sharedJs = readProto("shared.js");
    const fakeWindow: Record<string, unknown> = { location: { hash: "" } };
    const fn = new Function("window", "document", sharedJs);
    fn(fakeWindow, { documentElement: { setAttribute() {}, classList: { remove() {}, add() {} } } });

    const proto = fakeWindow.NetworkProto as {
      TAG_CATALOG: Array<{ id: string; facet: string; label: string; teenAllowed: boolean; allAgesSafe: boolean }>;
      TAG_BY_ID: Record<string, { id: string; label: string }>;
      tagsForAge: (age: number) => Array<{ id: string }>;
    };

    expect(proto.TAG_CATALOG.length).toBe(18);
    for (const item of proto.TAG_CATALOG) {
      const node = TAG_BY_ID.get(item.id);
      expect(node, `Missing ontology node for ${item.id}`).toBeDefined();
      expect(item.facet).toBe(node!.facet);
      expect(item.teenAllowed).toBe(node!.teenAllowed);
      expect(item.allAgesSafe).toBe(node!.allAgesSafe);
      expect(proto.TAG_BY_ID[item.id]?.label).toBe(item.label);
    }
    expect(proto.tagsForAge(16).map((t) => t.id)).toContain("skill:software_eng");
    expect(proto.tagsForAge(16).map((t) => t.id)).toContain("skill:design");
    expect(proto.tagsForAge(16).map((t) => t.id)).not.toContain("interest:startups");
    expect(proto.tagsForAge(16).map((t) => t.id)).not.toContain("skill:gtm_operator");
    expect(proto.tagsForAge(28).length).toBe(18);

    for (const file of ALL_HTML_FILES) {
      const html = readProto(file);
      const queried = [
        ...html.matchAll(/querySelector(?:All)?\(["'][^"']*\[(data-[a-z0-9-]+)(?:=[^\]]+)?\][^"']*["']\)/g),
      ].map((m) => m[1]!);
      const stripped = html
        .replace(/querySelector(?:All)?\([^)]*\)/g, "")
        .replace(/(?:get|set|has|remove)Attribute\([^)]*\)/g, "");
      const dead = [...new Set(queried)].filter(
        (attr) => !new RegExp(`(?:^|[\\s<])${attr}(?:=|\\s|>|/|["']|\\$\\{|$)`).test(stripped),
      );
      expect(dead, `${file} has dead data-* event listeners`).toEqual([]);
    }
  });

  it("satisfies authorizationPages.md and brand isolation in prototype/auth.html", async () => {
    const html = readProto("auth.html");
    const authSignupSrc = readFileSync(resolve(ROOT, "packages/ui/src/components/AuthSignupView.tsx"), "utf8");
    const { scopeText } = await import("../packages/core/src/generated/authorizationPages.ts");

    expect(html).toContain(scopeText("PhotosUse"));
    expect(html).toContain("Jobs, gigs, and cofounders");
    expect(html).not.toContain("Hiring, roles, and cofounders");

    const teenHint =
      "If you are under 18, we never match you for dates or for work. Friendship introductions on friends.help and the ntwrk Friend lane are only with people aged 13 to 18 within 2 years of your birthday, and may be paused by staff.";
    const isolatedHint =
      "If you are under 18, we never match you for dates or for work. Matching is 18+ only, except friendship for ages 13–17 (with people aged 13 to 18 within 2 years of your birthday, and may be paused by staff).";
    expect(authSignupSrc).toContain(teenHint);
    expect(authSignupSrc).toContain(isolatedHint);
    expect(html).toContain('const teenFriendlyHost = b.id === "friends" || b.id === "network";');
    expect(html).toContain(teenHint);
    expect(html).toContain(isolatedHint);
    for (const domain of ["friends.help", "slop.date", "peon.biz", "ntwrk.party"]) {
      expect(isolatedHint).not.toContain(domain);
    }

    for (const token of [
      "SignupCompleteView", "You're signed up", "Manage your lanes",
      "CloudView", "sign_in_expired", "sign_in_refused", "sign_in_unavailable",
      "LinkInvalidView", "TooManyTriesView", "NotAvailableView", "PageExpiredView",
      "AlreadySignedInView", "CheckNumberView", "ConnectAgainView", "PleaseRetryView",
      "SignupUnavailableView", "SignInUnavailableView", "NotAllowedView",
      "Invitation link (optional)", "Choose your city", "/terms#sms", "/privacy",
      'role="status"', "Sign in first", "Please try again", "signupBirthdateErr",
      'state.brand.joinMode === "InviteOnly" && !state.signupInvite.trim()',
      'appLabel: "The Network"',
      "${assistantLabel} (${g.appLabel})",
    ]) {
      expect(html, `auth.html missing required state/control: ${token}`).toContain(token);
    }
  });

  it("satisfies Observatory staff console requirements in prototype/observatory.html", () => {
    const html = readProto("observatory.html");

    const heldInputBlock = html.match(/heldReasonEl\.addEventListener\("input",[\s\S]*?\}\);/);
    expect(heldInputBlock).not.toBeNull();
    expect(heldInputBlock![0]).not.toContain("render()");

    for (const token of [
      "data-city", "data-dom", "data-member-filter", "data-origin-filter", "data-state-filter",
      "metrics-cohorts", "metrics-heatmap", "metrics-trajectories", "metrics-explorer",
      "metrics-scorecard", "metrics-growth", "metrics-cost-daily",
      'e.key === "n"',
      '["j", "k", "a", "r", "e", "s", "x", "Enter"]',
      "data-stop-reason", "data-teen-reason", "Admin role required to resume",
      "obs-person-lookup-popover", "CityOpsConsole", "post-meeting-reports",
      "Ban phone", "Ban person", "Clear minor", "Held relay", "Leak review",
      "minor-safety-section", "review-edit-form", "review-reroll-form", "review-reject-form",
      "audit-log-panel", "settings-in-force", "gathering-create-form",
      "member-say-form", "world-menu", "member-business-360", "member-connections",
      "member-past-opps", "member-staff-opened",
      "NoRoleView", "ShowLoading", "ShowRetry", "Sign in again", "data-obs-token-input",
      'data-step-sim="1440"', "+1d", '"1000x"', "data-sim-scenario", "Free play",
      "data-response-mode", '["canned", "Canned"]', '["hybrid", "Hybrid"]', '["llm", "LLM"]',
      "data-lab-app-pack", "App pack", 'arm: "Consent"', 'arm: "Push baseline"', 'arm: "Push v2"',
    ]) {
      expect(html, `observatory.html missing required workflow/control: ${token}`).toContain(token);
    }
  });

  it("satisfies Growth Command Center workspaces and workflows in prototype/marketing.html", () => {
    const html = readProto("marketing.html");

    for (const token of [
      "mountProtoDock",
      "mkt-auth-gate", "mkt-connect-btn", "mkt-ws-tabs",
      "mkt-ws-command", "cmd-kpis", "cmd-breaker-alert", "cmd-funnel", "cmd-bandit",
      "cmd-budget-tracks", "cmd-city-readiness", "cmd-llm-burn", "cmd-campaign-controls",
      "mkt-ws-growth", "growth-filters", "growth-velocity", "growth-bandit-tuner",
      "growth-attribution", "growth-heatmap", "growth-desire-lanes", "growth-supply-demand",
      "growth-cohorts", "growth-slice",
      "mkt-ws-outreach", "outreach-subtabs",
      '["bd", "Venues & BD"]', '["vip", "VIP Salons"]', '["video", "Video Factory"]',
      '["inbox", "Outreach & Local Gmail"]', '["ads", "Paid Ads"]',
      "outreach-bd", "outreach-qr-batches", "outreach-vip", "outreach-video",
      "outreach-inbox", "outreach-composer", "outreach-table", "outreach-ads",
      "gmail-connection-panel", "gmail-takeover-alert", "gmail-mismatch-box",
      "gmail-check-btn", "gmail-poll-btn", "gmail-receipt",
      "direct-email-toggle", "use-my-gmail-btn", "submit-outreach-btn",
      "mkt-ws-fieldtrust", "mkt-ws-fleetops",
      "modal-dtmf", "modal-thread", "modal-new-ad", "modal-new-campaign", "modal-add-arm",
      "modal-new-bd", "modal-new-vip", "modal-new-video", "modal-new-task", "modal-add-device",
      "sim-chaos-btn", "sim-chaos-menu",
    ]) {
      expect(html, `marketing.html missing required workflow/control: ${token}`).toContain(token);
    }
  });

  it("blocks DOM XSS via hash view in prototype/auth.html and device host in prototype/marketing.html (#6)", () => {
    // 1. Runtime execution of auth.html with a malicious hash payload
    const sharedJs = readProto("shared.js");
    const authHtml = readProto("auth.html");
    const authScripts = extractInlineScripts(authHtml);
    expect(authScripts.length).toBe(1);

    const payload = '"><img src=x onerror=alert(1)>';
    const appEl = {
      innerHTML: "",
      querySelector: () => null,
      querySelectorAll: () => [],
    };
    const fakeDocument = {
      documentElement: {
        getAttribute: () => "network",
        setAttribute() {},
        classList: { contains: () => false, remove() {}, add() {} },
      },
      body: { appendChild() {} },
      createElement: () => ({
        className: "",
        innerHTML: "",
        textContent: "",
        style: {},
        classList: { contains: () => false, toggle() {}, add() {}, remove() {} },
        setAttribute() {},
        appendChild() {},
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener() {},
      }),
      getElementById: (id: string) => (id === "app" ? appEl : null),
    };
    const fakeWindow: Record<string, unknown> = {
      location: { hash: `#view=${encodeURIComponent(payload)}` },
    };

    new Function("window", "document", sharedJs)(fakeWindow, fakeDocument);
    new Function("window", "document", authScripts[0]!)(fakeWindow, fakeDocument);

    expect(authHtml).toContain("ALLOWED_VIEWS.has(h.view)");
    expect(authHtml).toContain('data-proto-id="auth-stop-${P.escapeHtml(stopKey.toLowerCase())}"');
    expect(appEl.innerHTML).not.toContain("<img src=x");
    expect(appEl.innerHTML).not.toContain("onerror=alert(1)");
    // Unknown hash view stays on default safe view (ConsentView), never reflecting payload
    expect(appEl.innerHTML).toContain("Allow this assistant?");

    // 2. marketing.html escapes device host and platform in Device Telemetry
    const mktHtml = readProto("marketing.html");
    expect(mktHtml).not.toContain("${d.host}");
    expect(mktHtml).toContain("${P.escapeHtml(d.host)}");
    expect(mktHtml).toContain("${P.escapeHtml(String(d.platform || \"\").toUpperCase())}");
  });

  it("wires data-hm-phone and data-scr-reply in marketing.html and re-renders /lanes toggles in join.html (#20)", () => {
    const mktHtml = readProto("marketing.html");
    const saveHumanBlock = mktHtml.match(/querySelector\("\[data-save-human\]"\)\?\.addEventListener\("click",[\s\S]*?\}\);/);
    expect(saveHumanBlock).not.toBeNull();
    expect(saveHumanBlock![0]).toContain("[data-hm-phone]");
    expect(saveHumanBlock![0]).toContain("phone");
    expect(mktHtml).toContain("P.escapeHtml(h.phone)");

    const runScreenBlock = mktHtml.match(/querySelector\("\[data-run-screen\]"\)\?\.addEventListener\("click",[\s\S]*?\}\);/);
    expect(runScreenBlock).not.toBeNull();
    expect(runScreenBlock![0]).toContain("[data-scr-reply]");
    expect(runScreenBlock![0]).toContain("state.suppressions.unshift");
    expect(runScreenBlock![0]).toContain("h.stopped = true");
    expect(runScreenBlock![0]).toContain("h.banned = true");

    const joinHtml = readProto("join.html");
    const workModeBlock = joinHtml.match(/querySelectorAll\("\[data-work-mode\]"\)\.forEach\([\s\S]*?\}\);[\s\n]*\}\);/);
    expect(workModeBlock).not.toBeNull();
    expect(workModeBlock![0]).toContain("render();");

    const exchangeBlock = joinHtml.match(/querySelector\("\[data-exchange-toggle\]"\)\?\.addEventListener\("change",[\s\S]*?\}\);/);
    expect(exchangeBlock).not.toBeNull();
    expect(exchangeBlock![0]).toContain("render();");
  });

  it("preserves open modals on toast expiry and enforces marketingPolicy.md gates in prototype/marketing.html (#21)", () => {
    const mktHtml = readProto("marketing.html");

    // pushToast timeout patches only [data-proto-id="mkt-toaster"] via syncToaster(), never full render()
    const pushToastBlock = mktHtml.match(/function pushToast\([\s\S]*?\n      \}/);
    expect(pushToastBlock).not.toBeNull();
    const timeoutMatch = pushToastBlock![0].match(/setTimeout\(\(\) => \{[\s\S]*?\},/);
    expect(timeoutMatch).not.toBeNull();
    expect(timeoutMatch![0]).toContain("syncToaster()");
    expect(timeoutMatch![0]).not.toContain("render()");
    expect(mktHtml).toContain('document.querySelector(\'[data-proto-id="mkt-toaster"]\')');

    // Outreach submit enforces lockdown, STOP/ban, and Gmail warm-up cap
    const submitOutreachBlock = mktHtml.match(/querySelector\("\[data-submit-outreach\]"\)\?\.addEventListener\("click",[\s\S]*?\n        \}\);/);
    expect(submitOutreachBlock).not.toBeNull();
    expect(submitOutreachBlock![0]).toContain("isLockdownActive()");
    expect(submitOutreachBlock![0]).toContain("isContactBlocked(");
    expect(submitOutreachBlock![0]).toContain("state.gmailWarmupUsed >= state.gmailWarmupCap");

    // Lockdown enforced on daemon tick, agent tick, ad toggle, and ad save
    const daemonTickBlock = mktHtml.match(/querySelector\("\[data-run-daemon-tick\]"\)\?\.addEventListener\("click",[\s\S]*?\}\);/);
    expect(daemonTickBlock).not.toBeNull();
    expect(daemonTickBlock![0]).toContain("isLockdownActive()");

    const tickAgentBlock = mktHtml.match(/querySelectorAll\("\[data-tick-agent\]"\)\.forEach\([\s\S]*?\n        \}\)\);/);
    expect(tickAgentBlock).not.toBeNull();
    expect(tickAgentBlock![0]).toContain("isLockdownActive()");
    expect(tickAgentBlock![0]).toContain("ag.paused");
    expect(tickAgentBlock![0]).toContain("ag.turns >= ag.cap");

    const toggleAdBlock = mktHtml.match(/querySelectorAll\("\[data-toggle-ad\]"\)\.forEach\([\s\S]*?\n        \}\)\);/);
    expect(toggleAdBlock).not.toBeNull();
    expect(toggleAdBlock![0]).toContain("isLockdownActive()");

    const saveAdBlock = mktHtml.match(/querySelector\("\[data-save-ad\]"\)\?\.addEventListener\("click",[\s\S]*?\n        \}\);/);
    expect(saveAdBlock).not.toBeNull();
    expect(saveAdBlock![0]).toContain("isLockdownActive()");

    // Anti-fraud claims enforce VoIP, Sybil quarantine, and W-9 > $500
    const claimActBlock = mktHtml.match(/querySelectorAll\("\[data-claim-act\]"\)\.forEach\([\s\S]*?\n        \}\)\);/);
    expect(claimActBlock).not.toBeNull();
    expect(claimActBlock![0]).toContain("claimApprovalBlockReason(cl)");
    expect(mktHtml).toContain('c.lineType === "voip"');
    expect(mktHtml).toContain('c.status === "quarantined"');
    expect(mktHtml).toContain("c.amountCents > 50000 && !c.hasW9");

    // Proof review enforces FTC, geo, and creator_video likeness release
    const proofActBlock = mktHtml.match(/querySelectorAll\("\[data-proof-act\]"\)\.forEach\([\s\S]*?\n        \}\)\);/);
    expect(proofActBlock).not.toBeNull();
    expect(proofActBlock![0]).toContain("proofApprovalBlockReason(pr)");
    expect(mktHtml).toContain("!pr.geo");
    expect(mktHtml).toContain('pr.kind === "creator_video" && !pr.release');

    // DTMF PIN rejects empty string; BD advance requires DTMF + contract; Video lint/advance enforces FTC
    const dtmfVerifyBlock = mktHtml.match(/querySelector\("\[data-dtmf-verify\]"\)\?\.addEventListener\("click",[\s\S]*?\n        \}\);/);
    expect(dtmfVerifyBlock).not.toBeNull();
    expect(dtmfVerifyBlock![0]).toContain("if (!/^\\d{6}$/.test(pin))");
    expect(dtmfVerifyBlock![0]).not.toContain("if (pin && !/^\\d{6}$/.test(pin))");

    const advBdBlock = mktHtml.match(/querySelectorAll\("\[data-adv-bd\]"\)\.forEach\([\s\S]*?\n        \}\)\);/);
    expect(advBdBlock).not.toBeNull();
    expect(advBdBlock![0]).toContain("bdAdvanceBlockReason(d, nextStage)");

    const lintVidBlock = mktHtml.match(/querySelectorAll\("\[data-lint-vid\]"\)\.forEach\([\s\S]*?\n        \}\)\);/);
    expect(lintVidBlock).not.toBeNull();
    expect(lintVidBlock![0]).toContain("FAIL: Missing FTC #Ad");

    const advVidBlock = mktHtml.match(/querySelectorAll\("\[data-adv-vid\]"\)\.forEach\([\s\S]*?\n        \}\)\);/);
    expect(advVidBlock).not.toBeNull();
    expect(advVidBlock![0]).toContain("videoAdvanceBlockReason(v, nextStage)");
  });

  it("enforces Observatory teen-stop sweep, Inspector Reject navigation, role gates, and join.html /phone rules (#22)", () => {
    const obsHtml = readProto("observatory.html");

    // Teen stop sweep closes open minor opps & approval guards on teenIntrosOn
    const confirmTeenBlock = obsHtml.match(/querySelector\("\[data-confirm-teen\]"\)\?\.addEventListener\("click",[\s\S]*?\n        \}\);/);
    expect(confirmTeenBlock).not.toBeNull();
    expect(confirmTeenBlock![0]).toContain("if (!state.teenIntrosOn)");
    expect(confirmTeenBlock![0]).toContain("o.hasMinor");
    expect(confirmTeenBlock![0]).toContain('o.status = "ReviewStopped"');
    expect(obsHtml).toContain("(!o.hasMinor || state.teenIntrosOn)");

    const approveOppBlock = obsHtml.match(/querySelectorAll\("\[data-approve-opp\]"\)\.forEach\([\s\S]*?\n        \}\);/);
    expect(approveOppBlock).not.toBeNull();
    expect(approveOppBlock![0]).toContain("if (!canApproveOpp(o)) return;");

    // Inspector Reject opens/switches to Review tab and uncollapses drawer
    const openReviewActBlock = obsHtml.match(/querySelectorAll\("\[data-open-review-act\]"\)\.forEach\([\s\S]*?\n        \}\);/);
    expect(openReviewActBlock).not.toBeNull();
    expect(openReviewActBlock![0]).toContain('state.activeTab = "Review"');
    expect(openReviewActBlock![0]).toContain('if (state.drawerSize === "collapsed") state.drawerSize = "compact"');
    expect(openReviewActBlock![0]).toContain("if (!canReviewAct()) return;");

    // Topbar Cross-app and lookup handlers gated on cross_app_safety / admin
    expect(obsHtml).toContain('canOpenCrossApp() ? \'<button type="button" class="btn btn-outline btn-sm" data-toggle-lookup');
    const toggleLookupBlock = obsHtml.match(/querySelectorAll\("\[data-toggle-lookup\]"\)\.forEach\([\s\S]*?\n        \}\);/);
    expect(toggleLookupBlock).not.toBeNull();
    expect(toggleLookupBlock![0]).toContain("if (!canOpenCrossApp()) return;");

    // Keyboard shortcuts gated on WorkspaceView and role
    const keydownBlock = obsHtml.match(/window\.addEventListener\("keydown",[\s\S]*?\n      \}\);/);
    expect(keydownBlock).not.toBeNull();
    expect(keydownBlock![0]).toContain('if (state.consoleView !== "WorkspaceView") return;');
    expect(keydownBlock![0]).toContain('e.key === "a" && canApproveOpp(sel)');
    expect(keydownBlock![0]).toContain('e.key === "r" && canReviewAct()');
    expect(keydownBlock![0]).toContain('e.key === "e" && canReviewAct()');
    expect(keydownBlock![0]).toContain('e.key === "x" && canReviewAct()');
    expect(keydownBlock![0]).toContain('e.key === "s" && canReviewAct()');

    // join.html /phone normalizes 11-digit +1 numbers and routes PhoneStartAgain / PhoneNumberInUse to PhoneNewNumber
    const joinHtml = readProto("join.html");
    const phoneSendBlock = joinHtml.match(/querySelector\("\[data-phone-send-new\]"\)\?\.addEventListener\("click",[\s\S]*?\n        \}\);/);
    expect(phoneSendBlock).not.toBeNull();
    expect(phoneSendBlock![0]).toContain('digits.length === 11 && digits.startsWith("1")');

    const phoneErrPresetBlock = joinHtml.match(/querySelectorAll\("\[data-phone-err-preset\]"\)\.forEach\([\s\S]*?\n          \}\);/);
    expect(phoneErrPresetBlock).not.toBeNull();
    expect(phoneErrPresetBlock![0]).toContain('state.phoneScreen = "PhoneNewNumber";');
    expect(phoneErrPresetBlock![0]).not.toContain('"PhoneCode"');
  });

  it("escapes memberSayText and intake candidate fields and syncs legal copy in prototype/index.html", () => {
    const obsHtml = readProto("observatory.html");
    expect(obsHtml).toContain("P.escapeHtml(state.memberSayText.trim())");

    const mktHtml = readProto("marketing.html");
    expect(mktHtml).toContain("${P.escapeHtml(c.platform)}");
    expect(mktHtml).toContain('${P.escapeHtml(String(c.city || "").toUpperCase())}');
    expect(mktHtml).toContain("${P.escapeHtml(c.targetApp)}");

    const indexHtml = readProto("index.html");
    expect(indexHtml).toContain("Effective November 22, 2026.");
    expect(indexHtml).toContain("age authority");
    expect(indexHtml).toContain("gpt-6-luna");
    expect(indexHtml).toContain("held exceptions");
    expect(indexHtml).not.toContain("STOP ALL");
  });
});
