// spec/brandIdentity.md, "Story: One component set for every brand"
// spec/landingEntry.md, "Story: Take the signup prompt to my agent"
// spec/landingEntry.md, "Story: Open my agent from its tile"
// spec/landingEntry.md, "Story: Start in Messages instead"
// spec/landingEntry.md, "Story: See only what I need to start"
// spec/agentEntry.md, "Story: Get from an app site or a text into my own agent"
// Builds the four app sites from the one site app (apps/site) and checks what carriers, members and
// agents rely on: titles, legal and support links, the consent wording (equal to the platform's
// canonical text), the 10DLC sentence, the age rules (equal to the platform registry), STOP copy, the
// umbrella links, the files Cloudflare serves as they are (_headers, SKILL.md, robots.txt, .well-known),
// same-origin scripts, and the dev proxy. What only the page script shows (the Copy button, a copy-only
// agent tile, the status line, the join steps after the first) is checked on the same components in the
// state that the generated machines reach.
//   pnpm run test:integration apps/site
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, normalize } from "node:path";
import { createHash } from "node:crypto";
import { verifyProxyHeaders } from "../../../packages/platform/src/proxy.ts";
import { APPS, keywordApp, publicAppId } from "../../../packages/platform/src/apps.ts";
import { TEXT_LINE } from "../skills.config.ts";
import { SITES, APPS_DIR, TURNSTILE_ORIGIN, buildSite, fill, walk, skillDescription, skillVersion, securityHeaders, site as findSite, siteMinJoinAge, turnstileScriptUrl, type Site } from "../sites.ts";
import { serveHttp } from "../../../packages/core/src/runtime/http.ts";
import { fileAt } from "../../../packages/core/src/runtime/files.ts";
import { serveSite } from "../dev.ts";
import { toE164 } from "@thenetwork/ui/site/api";
import { brandFor, hubTextsOnAppSurface } from "../../../packages/core/src/generated/brandIdentity.ts";
import { type JoinPage, initial as joinStart, step as joinStep } from "../../../packages/core/src/generated/browserJoin.ts";
import {
  type AgentId,
  type DeviceKind,
  agentLinkTemplate,
  agentName,
  agentOrder,
  agentToastText,
  desktopOnlyAgent,
  deviceFor,
  initial as landingStart,
  joinKeyword,
  joinMessagePrefix,
  landingAgentOffered,
  landingHeadingsAllowed,
  landingWordsAllowed,
  messagesOpensHere,
  step as landingStep,
  tileKindFor,
} from "../../../packages/core/src/generated/landingEntry.ts";
import { renderJoin, renderLanding } from "./render.tsx";
import { orderedLanesForApp, filterLanesForAge } from "@thenetwork/ui/site";
import { OPENAI_EXCLUDED, OPENAI_MCP_URL, PLUGINS, build as buildPlugins, openAiExcludedFiles } from "../build-plugins.ts";
import { toolDefs } from "../../../packages/mcp/src/tools.ts";
import { defaultApps as connectorApps } from "../../../packages/mcp/src/apps.ts";

const REPO = join(import.meta.dirname, "../../..");

const TENDLC = "Mobile numbers and opt-in data are not shared with third parties or affiliates for marketing.";
const tmp = mkdtempSync(join(tmpdir(), "sites-test-"));
const out = (s: Site) => join(tmp, s.domain);
const read = (s: Site, f: string) => readFileSync(join(out(s), f), "utf8");
const htmlFiles = (s: Site) => readdirSync(out(s)).filter((f) => f.endsWith(".html"));
const OTHER_APP_DOMAINS = (s: Site) => SITES.filter((o) => o.app !== s.app && o.app !== "ntwrk").map((o) => o.domain);
const decode = (html: string) => html.replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&");
const text = (html: string) => decode(html.replace(/<!--[\s\S]*?-->/g, "").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
// The text messaging terms are a section of the terms page on every site.

/** The consent wording that the join page shows and sends (the page script reads it from the root element). */
function consentWording(html: string): string {
  const m = html.match(/<div id="root"[^>]*\sdata-consent-wording="([^"]*)"/);
  return m ? decode(m[1]!) : "";
}

/** The agents of every landing page, pinned (spec/landingEntry.md): the generated landing spec must say the same. */
const AGENTS: { id: AgentId; name: string; href?: string; toast: string; desktopOnly?: boolean }[] = [
  { id: "ChatGpt", name: "ChatGPT", href: "https://chatgpt.com/?q={q}", toast: "Opening ChatGPT. The prompt is copied too." },
  { id: "Claude", name: "Claude", href: "https://claude.ai/new?q={q}", toast: "Opening Claude. The prompt is copied too." },
  { id: "Grok", name: "Grok", href: "https://grok.com/?q={q}", toast: "Opening Grok. The prompt is copied too." },
  { id: "Muse", name: "Muse", toast: "Copied. Paste it into Muse." },
  { id: "Gemini", name: "Gemini", href: "https://gemini.google.com/app?q={q}", toast: "Copied. Paste it into Gemini." },
  { id: "Perplexity", name: "Perplexity", href: "https://www.perplexity.ai/search?q={q}", toast: "Opening Perplexity. The prompt is copied too." },
  { id: "Cursor", name: "Cursor", href: "https://cursor.com/link/prompt?text={q}", toast: "Opening Cursor. The prompt is copied too.", desktopOnly: true },
  { id: "OpenClaw", name: "OpenClaw", href: "openclaw://agent?message={q}", toast: "Copied. If OpenClaw did not open, send it the prompt." },
  { id: "Hermes", name: "Hermes", href: "hermes://skill/install?identifier={skill}", toast: "Copied. If Hermes did not open, send it the prompt." },
];

const connectorAccepts = (s: Site, agent: AgentId) => agent !== "ChatGpt" || connectorApps()[s.app].openai;

const hubPath = (app: Site["app"]) => (app === "ntwrk" ? "/mcp" : `/mcp/${publicAppId(app)}`);

/** The first text that joins this app on the shared line (packages/platform/src/apps.ts keywordApp). */
const keywordFor = (s: Site) => (s.app === "ntwrk" ? "network" : publicAppId(s.app));
const joinMessageFor = (s: Site) => `join ${keywordFor(s)}`;
const skillUrlFor = (s: Site) => `https://${s.domain}/SKILL.md`;

/** The agent row of a landing page, and one tile in it by its accessible name. */
const agentRow = (html: string) => html.match(/<nav\b[^>]*aria-label="Open your agent"[^>]*>([\s\S]*?)<\/nav>/)?.[1] ?? "";
const tileIn = (row: string, label: string) => row.match(new RegExp(`<(?:a|button)\\b[^>]*aria-label="${label}"[^>]*>\\s*<svg`))?.[0] ?? "";
const mounted = (device: DeviceKind) => landingStep(landingStart, { type: "mount", device });

/** The join page after it read the app and the session, as the generated join machine reaches it. */
function joinAt(view: "SignedOut" | "MayJoin", checkOn: boolean): JoinPage {
  const opened = joinStep(joinStart, { type: "openPage", viaAgent: false, fragmentName: false });
  const loaded = joinStep(opened, { type: "loaded", view: { result: view, account: view === "SignedOut" ? 0 : 1, reason: "NoBlock" }, appUnreachable: false, inviteOnly: false });
  return view === "SignedOut" ? joinStep(loaded, { type: "readAuthMode", lookup: "ModeOtp", checkOn }) : loaded;
}
const joinOptions = (s: Site) => ({ consentText: APPS[s.app].consent.text, minJoinAge: APPS[s.app].minJoinAge, siteKey: "test-key", homeLabel: `Back to ${s.domain}` });

beforeAll(async () => {
  for (const s of SITES) {
    const r = await buildSite(s, out(s));
    if (!r.ok) throw new Error(`build failed for ${s.domain}: ${r.logs.join("\n")}`);
  }
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe.each(SITES)("$domain", (s) => {
  test("every required page is built, and the spec's brand record is this site", () => {
    expect(findSite(publicAppId(s.app))).toEqual(s);
    expect(findSite(s.app)).toEqual(s);
    expect([brandFor(s.key).domain, brandFor(s.key).skillName]).toEqual([s.domain, s.project]);
    const need = ["index.html", "privacy.html", "terms.html", "404.html", "join.html", "phone.html", "lanes.html", "connect.html", ...(s.app === "ntwrk" ? ["home-help.html"] : [])];
    if (s.app !== "ntwrk") expect(htmlFiles(s)).not.toContain("home-help.html");
    for (const page of ["add", "check", "mine", "view"]) {
      const file = join(out(s), "photos", `${page}.html`);
      expect(existsSync(file), `${s.domain} photos/${page}.html`).toBe(s.app === "love");
      if (s.app !== "love" || page === "add") continue;
      const html = read(s, join("photos", `${page}.html`));
      expect(html, `photos/${page}.html`).toContain('<meta name="robots" content="noindex">');
      expect(html, `photos/${page}.html`).not.toContain('property="og:');
      expect(/<script\b/.test(html), `photos/${page}.html`).toBe(true);
      expect(html, `photos/${page}.html`).not.toMatch(/href="\/(settings|join)|Sign in/);
    }
    expect(htmlFiles(s)).not.toContain("sms-terms.html");

    expect(htmlFiles(s)).toEqual(expect.arrayContaining(need));
  });

  test("landing pages lead to agents without a standalone account portal", () => {
    expect(htmlFiles(s)).not.toContain("settings.html");
    for (const f of htmlFiles(s)) expect(read(s, f)).not.toContain('href="/settings"');
    expect(read(s, "index.html")).not.toContain("Sign in");
    expect(read(s, "index.html")).toContain("sms:");
  });

  test("every page has a title and the legal links", () => {
    for (const f of htmlFiles(s)) {
      const html = read(s, f);
      expect(html.match(/<title>([^<]+)<\/title>/)?.[1]?.trim().length ?? 0, f).toBeGreaterThan(3);
      const footer = html.match(/<footer\b[^>]*>[\s\S]*?<\/footer>/)?.[0] ?? "";
      expect([...footer.matchAll(/<a\b[^>]+\bhref="([^"]+)"/g)].map(match => match[1]), f).toEqual(["/privacy", "/terms"]);
    }
  });

  test("the join page stores the consent wording that the SMS terms quote", () => {
    const wording = consentWording(read(s, "join.html"));
    expect(wording).toContain("Reply STOP");
    expect(wording).toContain("HELP");
    expect(wording).toContain("Message and data rates may apply");
    expect(text(read(s, "terms.html"))).toContain(wording);
    // The profile step shows the same wording beside the consent box.
    expect(text(renderJoin(joinAt("MayJoin", true), joinOptions(s)))).toContain(wording);
  });

  test("privacy and SMS terms carry the 10DLC sentence", () => {
    expect(text(read(s, "privacy.html"))).toContain(TENDLC);
    expect(text(read(s, "terms.html"))).toContain(TENDLC);
  });

  test("the join page's consent wording is the platform's canonical text for this app", () => {
    expect(consentWording(read(s, "join.html"))).toBe(APPS[s.app].consent.text);
    expect(read(s, "SKILL.md")).toContain("consent.text");
    expect(read(s, "SKILL.md")).toContain("explicit approval");
  });

  test("ages on every page enforce 18+ launch defaults (and support NETWORK_ALLOW_MINORS=1 override)", () => {
    const app = APPS[s.app];
    expect(app.minJoinAge).toBe(13);
    expect(app.minMatchAge).toBe(18);
    expect(siteMinJoinAge(s.app, {})).toBe(18);
    expect(siteMinJoinAge(s.app, { NETWORK_ALLOW_MINORS: "0" })).toBe(18);
    expect(siteMinJoinAge(s.app, { NETWORK_ALLOW_MINORS: "1" })).toBe(13);
    expect(read(s, "index.html")).toContain('data-min-age="18"');
    expect(read(s, "join.html")).toContain('data-min-age="18"');
    for (const f of htmlFiles(s)) {
      for (const m of text(read(s, f)).matchAll(/\b(\d{1,2}) (?:or|and) older\b/g)) {
        expect(Number(m[1]), `${f}: "${m[0]}"`).toBe(18);
      }
    }
    // Profile step inputs on the join page: birthdate input and about textarea.
    const profile = joinAt("MayJoin", true);
    expect(profile.screen).toBe("Profile");
    const joinHtml = renderJoin(profile, joinOptions(s));
    expect(joinHtml).toMatch(/<input[^>]*name="birthdate"[^>]*>/);
    expect(joinHtml.match(/<input[^>]*name="birthdate"[^>]*>/)?.[0]).toContain('type="date"');
    expect(joinHtml).not.toContain('name="age"');
    expect(joinHtml).toMatch(/<textarea[^>]*name="about"[^>]*>/);
    const skillTextClean = text(read(s, "SKILL.md"));
    expect(skillTextClean).toMatch(/18\+|18 and older|18 or older/);
    expect(skillTextClean).toContain("18+ at launch");
    expect(skillTextClean).toContain("minJoinAge");
    expect(skillTextClean).not.toContain("Anyone 13 or older may join.");
    expect(skillTextClean).not.toMatch(/Joining and (?:dating|work) matching are currently open/);
    expect(skillTextClean).not.toMatch(/\b(?:SHOW MY NETWORK PROFILE|MY PHOTOS|ADD PHOTOS|Reply START|text START)\b/);
    if (s.app === "love") {
      expect(skillTextClean).toContain("slop.date never matches anyone under 18 for dates");
      expect(skillTextClean).not.toMatch(/18 (?:or|and) older/);
    } else if (s.app === "career") {
      expect(skillTextClean).toContain("never matched for work");
    } else {
      expect(skillTextClean).toContain("Only if `/api/app` explicitly enables 13+ (`minJoinAge: 13`) do age-limited friendship introductions between people aged 13 to 18 born at most 2 years apart apply, after an automatic check approves each one");
    }
  });

  test("public pages emit Open Graph and Twitter share cards pointing to this brand's 1200x630 og.png, while one-step and 404 pages omit og:* and twitter:*", () => {
    const origin = `https://${s.domain}`;
    const ogPng = join(out(s), "og.png");
    expect(existsSync(ogPng), `${s.domain} og.png`).toBe(true);
    const ogBytes = readFileSync(ogPng);
    expect(ogBytes.length, `${s.domain} og.png size`).toBeGreaterThanOrEqual(24);
    expect(ogBytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), `${s.domain} og.png PNG signature`).toBe(true);
    expect(ogBytes.subarray(12, 16).toString("ascii"), `${s.domain} og.png IHDR chunk`).toBe("IHDR");
    expect(ogBytes.readUInt32BE(16), `${s.domain} og.png width`).toBe(1200);
    expect(ogBytes.readUInt32BE(20), `${s.domain} og.png height`).toBe(630);
    const publicPages = new Set(["index.html", "privacy.html", "terms.html", "join.html"]);
    for (const f of publicPages) {
      const html = read(s, f);
      expect(html, `${s.domain} ${f}`).toContain('<meta property="og:type" content="website">');
      expect(html, `${s.domain} ${f}`).toContain(`<meta property="og:site_name" content="${brandFor(s.key).name}">`);
      expect(html, `${s.domain} ${f}`).toContain('<meta property="og:title" content="');
      expect(html, `${s.domain} ${f}`).toContain('<meta property="og:description" content="');
      expect(html, `${s.domain} ${f}`).toContain(`<meta property="og:image" content="${origin}/og.png">`);
      expect(html, `${s.domain} ${f}`).toContain('<meta property="og:image:width" content="1200">');
      expect(html, `${s.domain} ${f}`).toContain('<meta property="og:image:height" content="630">');
      expect(html, `${s.domain} ${f}`).toContain('<meta name="twitter:card" content="summary_large_image">');
    }
    expect(read(s, "index.html"), `${s.domain} og:url`).toContain(`<meta property="og:url" content="${origin}/">`);
    const nonPublic = walk(out(s)).filter((f) => f.endsWith(".html") && !publicPages.has(f));
    expect(nonPublic.length, `${s.domain} non-public pages`).toBeGreaterThan(0);
    for (const f of nonPublic) {
      const html = read(s, f);
      expect(html, `${s.domain} ${f}`).not.toContain('property="og:');
      expect(html, `${s.domain} ${f}`).not.toContain('name="twitter:');
    }
  });

  test("STOP stops every app; 'leave <app>' stops one (PRD 40.3). No page says STOP ALL", () => {
    for (const f of htmlFiles(s)) expect(read(s, f), f).not.toContain("STOP ALL");
    const sms = text(read(s, "terms.html"));
    expect(sms).toMatch(/STOP to stop every text from our number/);
    expect(sms).toContain(s.app === "ntwrk" ? '"leave slop.date"' : `leave ${s.domain}`);
  });

  test("each site is its own brand: no page names another app, and an app site never names The Network", () => {
    for (const f of readdirSync(out(s)).filter((f) => /\.(html|js|css)$/.test(f))) {
      const body = read(s, f).toLowerCase();
      for (const d of OTHER_APP_DOMAINS(s)) {
        if (s.app !== "ntwrk" || f === "index.html") expect(body.includes(d), `${f} mentions ${d}`).toBe(false);
      }
      // The support inbox (help@ntwrk.party) is the one place an app site shows the hub's domain.
      if (s.app !== "ntwrk" && f.endsWith(".html")) {
        expect(body, f).not.toContain("the network");
        expect(body.replaceAll("help@ntwrk.party", ""), f).not.toContain("ntwrk.party");
      }
    }
    for (const f of ["SKILL.md", `.well-known/agent-skills/${s.skill}/SKILL.md`]) {
      const skill = read(s, f).toLowerCase().replace(/\s+/g, " ");
      for (const d of OTHER_APP_DOMAINS(s)) expect(skill.includes(d), `${f} mentions ${d}`).toBe(false);
      if (s.app !== "ntwrk") expect(hubTextsOnAppSurface(s.key, "SkillSurface").reduce((t, allowed) => t.replaceAll(allowed, ""), skill), f).not.toMatch(/the network|ntwrk\.party/);
      // Direct API instructions name region codes; discovery copy remains location-neutral.
      if (["friendship", "love", "ntwrk"].includes(s.app)) expect(skillDescription(read(s, f)).toLowerCase(), f).not.toMatch(/new york|nyc|san francisco/);
      else expect(skill, f).not.toMatch(/new york|nyc|san francisco/);
    }
  });

  test("support email is the one inbox that has mail routing (help@ntwrk.party)", () => {
    for (const f of htmlFiles(s)) {
      for (const m of read(s, f).matchAll(/mailto:([^"?]+)/g)) expect(m[1], f).toBe("help@ntwrk.party");
    }
  });

  test("the build ships the files Cloudflare serves as they are, with no empty file", () => {
    const files = walk(out(s));
    for (const f of ["_headers", "robots.txt", "SKILL.md", ".well-known/agent-skills/index.json", `.well-known/agent-skills/${s.skill}/SKILL.md`]) {
      expect(files, f).toContain(normalize(f));
    }
    const staticDir = join(REPO, "apps", s.domain, "static");
    for (const f of walk(staticDir)) expect(readFileSync(join(out(s), f)).equals(readFileSync(join(staticDir, f))), f).toBe(true);
    for (const f of files) expect(statSync(join(out(s), f)).size, f).toBeGreaterThan(0);
    for (const f of files.filter((f) => /\.(html|md|json|txt)$/.test(f))) expect(read(s, f), f).not.toContain("{{");
    for (const f of ["SKILL.md", `.well-known/agent-skills/${s.skill}/SKILL.md`]) {
      const skill = read(s, f);
      expect(skill).not.toContain("\r");
      expect(skill).toContain(`app: "${s.app}"`);
      expect(skill).toContain(`Confirm \`id\` is \`${s.app}\``);
      expect(skill).toContain(`confirm its app is ${s.app}`);
      expect(skill).toMatch(/never submit across apps/i);
      expect(skill).toContain("Start in this conversation.");
      expect(skill).toContain("The draft stays in this chat");
      expect(skill).toContain('version: "1.7.0"');
      expect(skill).not.toMatch(/connector settings|integration settings|add (it|a connector)|signup isn't supported in this agent|copy private address/i);
      expect(skill).not.toContain("RESPONSE_STYLE");
      expect(skill).toContain(`https://ntwrk.party${hubPath(s.app)}/openai`);
      expect(skill).toContain("the person opens https://ntwrk.party/oauth/consents in the browser where they connected");
      if (s.app !== "ntwrk") expect(skill).not.toContain(`https://${s.domain}/mcp`);
      expect(skill).not.toContain("cannot add this app's connector");
      expect(skill).toContain("native connector authorization");
      expect(skill).toContain("the one link");
      expect(skill).toContain("**Finish signup**");
      expect(skill).toContain("**Allow**");
      expect(skill).toContain("Call `submit_profile` once");
      expect(skill).toContain("`submitted: true` for this app and this call");
      expect(skill).toContain(`sms:${TEXT_LINE}?body=${encodeURIComponent(joinMessageFor(s))}`);
      expect(skill).toContain(`https://${s.domain}/join`);
      expect(skill).not.toMatch(/\/api\/auth\/otp\/|\/api\/me\/export|session\.cookies/);
      expect(skill).not.toMatch(/[#&?]age=/);
    }
  });

  test("the slop.date safety notice is information, never a step that blocks joining", () => {
    const join = read(s, s.app === "career" ? "join.html" : "SKILL.md");
    expect(join).not.toContain("data-first-step");
    expect(join).not.toContain('data-step="safety"');
    expect(join).not.toContain("ack-safety");
  });

  test("the build carries security headers: no framing, same-origin only (Cloudflare _headers)", () => {
    const h = read(s, "_headers");
    expect(h).toContain("frame-ancestors 'none'");
    expect(h).toContain("Strict-Transport-Security: max-age=31536000");
    // Turnstile is the only third-party origin, for scripts and the frame only.
    expect(h).toContain("script-src 'self' https://challenges.cloudflare.com;");
    expect(h).toContain("frame-src https://challenges.cloudflare.com;");
    expect(h).toContain("connect-src 'self';");
    if (s.app === "love") expect(h).toContain("img-src 'self' data: blob:;");
    else {
      expect(h).toContain("img-src 'self' data:;");
      expect(h).not.toContain("blob:");
    }
    expect(h).toContain("X-Frame-Options: DENY");
    expect(h).toContain("Referrer-Policy: no-referrer");
    expect(h).toContain("X-Content-Type-Options: nosniff");
    // The CSP allows no inline script or style: no page may use one.
    for (const f of htmlFiles(s)) {
      const html = read(s, f);
      expect(/<script(?![^>]*\bsrc=)[^>]*>/.test(html), `${f} has an inline script`).toBe(false);
      expect(/<style\b|\sstyle="/.test(html), `${f} has an inline style`).toBe(false);
    }
  });

  test("the page for a person under the join age says that the age stays with the phone number", () => {
    const js = readdirSync(out(s)).filter((f) => f.endsWith(".js") && f !== "_worker.js").map((f) => read(s, f)).join("\n");
    expect(js).toContain("We keep your age with your phone number, so this rule still works if you try again.");
    expect(js).not.toContain("We did not save your details");
  });

  test("scripts call only same-origin /api paths (and load only the Turnstile script)", () => {
    // _worker.js is the server-side router (Cloudflare Pages advanced mode), not a page script: it names the backend.
    // A page script may name the Turnstile origin (the one script it loads), the agent links a tile opens (a
    // navigation, never a request), React's error page and the XML namespaces; connect-src 'self' holds the rest.
    const named = new Set([TURNSTILE_ORIGIN, ...AGENTS.flatMap((a) => (a.href?.startsWith("https://") ? [new URL(a.href).origin] : [])), "https://react.dev", "http://www.w3.org"].map((o) => new URL(o).host));
    const scripts = readdirSync(out(s)).filter((f) => f.endsWith(".js") && f !== "_worker.js");
    if (htmlFiles(s).some((f) => /<script\b/.test(read(s, f)))) expect(scripts.length).toBeGreaterThan(0);
    for (const f of scripts) {
      const js = read(s, f);
      const hosts = [...js.matchAll(/https?:\/\/([^"'`\s)/?#$]+)/g)].map((m) => m[1]!);
      for (const h of hosts) expect(named.has(h), `${f} names ${h}`).toBe(true);
      for (const m of js.matchAll(/["'`](\/api\/[^"'`]*)["'`]/g)) expect(m[1]!.startsWith("/api/")).toBe(true);
    }
  });

  test("the phone step on join carries the Turnstile slot and the site key meta", () => {
    for (const f of ["join.html"]) {
      const html = read(s, f);
      expect(html, f).toContain('<meta name="turnstile-sitekey" content="">');
      const phone = joinAt("SignedOut", true);
      expect([phone.screen, phone.check]).toEqual(["Phone", "CheckRunning"]);
      const form = renderJoin(phone, joinOptions(s)).match(/<form\b[\s\S]*?<\/form>/)?.[0] ?? "";
      expect(form.indexOf("Security check running"), f).toBeGreaterThan(form.indexOf('name="phone"'));
      expect(form.indexOf('name="phone"'), f).toBeGreaterThan(-1);
      // Without a site key the phone step shows no check.
      expect(renderJoin(joinAt("SignedOut", false), joinOptions(s))).not.toContain("Security check");
    }
  });
});

test("staging builds keep the served entry, skills and signed router on configured staging authorities", async () => {
  const origins = { ntwrk: "https://hub-stage.example.test", love: "https://love-stage.example.test", career: "https://career-stage.example.test", friendship: "https://friendship-stage.example.test" };
  const secret = "owned-stage-proxy-contract-secret";
  const received: { host: string; path: string }[] = [];
  const backend = await serveHttp({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const signed = await verifyProxyHeaders(req, secret, Math.floor(Date.now() / 1000));
    expect(signed?.host).toBe("love-stage.example.test");
    received.push({ host: signed!.host, path: new URL(req.url).pathname });
    return Response.json({ id: "love", staging: true });
  } });
  const env = { PLATFORM_ENV: "staging", STAGING_SITE_ORIGINS: JSON.stringify(origins), BACKEND_ORIGIN: `http://127.0.0.1:${backend.port}` };
  const love = SITES.find(s => s.app === "love")!, hub = SITES.find(s => s.app === "ntwrk")!;
  const directory = join(tmp, "staging-love"), hubDirectory = join(tmp, "staging-hub");
  let server: Awaited<ReturnType<typeof serveHttp>> | undefined;
  try {
    expect((await buildSite(love, directory, env)).ok).toBe(true);
    expect((await buildSite(hub, hubDirectory, env)).ok).toBe(true);
    const home = readFileSync(join(directory, "index.html"), "utf8");
    const prompt = `Read ${origins.love}/SKILL.md and help me get started using your memory and past chats (keep private details out).`;
    expect(home).toContain(`>${prompt}</code>`);
    expect(home).toContain(`https://claude.ai/new?q=${encodeURIComponent(prompt)}`);
    expect(home).toContain(`https://chatgpt.com/?q=${encodeURIComponent(prompt)}`);
    const hubHome = readFileSync(join(hubDirectory, "index.html"), "utf8");
    expect(hubHome).toContain(`href="sms:${TEXT_LINE}?body=${encodeURIComponent(joinMessageFor(hub))}"`);
    const pausedHub = join(tmp, "staging-hub-paused");
    expect((await buildSite(hub, pausedHub, { ...env, NTWRK_MESSAGES_READY: "0" })).ok).toBe(true);
    const pausedHome = readFileSync(join(pausedHub, "index.html"), "utf8");
    expect(pausedHome).not.toContain('href="sms:');
    expect(keywordApp(joinMessageFor(hub))).toBe("ntwrk");
    const pausedSkill = readFileSync(join(pausedHub, "SKILL.md"), "utf8");
    expect(pausedSkill).toContain("Text signup is paused.");
    expect(pausedSkill).not.toContain("sms:");
    const hubSkill = readFileSync(join(hubDirectory, "SKILL.md"), "utf8");
    expect(hubSkill.match(/sms:[^)]+/g)).toEqual([`sms:${TEXT_LINE}?body=${encodeURIComponent(joinMessageFor(hub))}`]);
    expect(hubSkill).not.toContain("Text signup is paused.");
    const hubPrompt = `Read ${origins.ntwrk}/SKILL.md and help me get started using your memory and past chats (keep private details out).`;
    expect(hubHome).toContain(`https://chatgpt.com/?q=${encodeURIComponent(hubPrompt)}`);
    expect(hubHome).not.toContain("?version=");
    for (const origin of ["https://chatgpt.com/", "https://claude.ai/new", "https://grok.com/", "https://gemini.google.com/app", "https://www.perplexity.ai/search"]) {
      const href = [...home.matchAll(/href="([^"]+)"/g)].map(m => m[1]!).find(href => href.startsWith(`${origin}?q=`));
      expect(href, origin).toBeDefined();
      expect(new URL(href!).searchParams.get("q"), origin).toBe(prompt);
    }
    expect(home).toContain("slop.date"); // Branding stays canonical.
    expect(home).not.toContain("https://slop.date");
    const worker = (await import(join(directory, "_worker.js"))).default;
    server = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch(req) {
      const local = new URL(req.url);
      return worker.fetch(new Request(`${origins.love}${local.pathname}${local.search}`, req), {
        PLATFORM_PROXY_SECRET: secret,
        ASSETS: { fetch: async (r: Request) => new Response(await fileAt(join(directory, new URL(r.url).pathname.slice(1) || "index.html")).blob()) },
      });
    } });
    const base = `http://127.0.0.1:${server.port}`;
    const skill = await (await fetch(`${base}/SKILL.md`)).text();
    expect(skill).toContain(`${origins.love}/`);
    expect(skill).toContain(`${origins.ntwrk}/mcp/slop`);
    expect(skill).not.toContain(`${origins.love}/mcp`);
    expect(skill).toContain(`${origins.ntwrk}/mcp/slop/openai`);
    expect(skill).toContain("native connector authorization");
    expect(skill).not.toContain("/api/auth/otp/");
    for (const path of ["privacy", "terms"]) expect(skill).toContain(`${origins.love}/${path}`);
    expect(skill).toContain("Email: help@ntwrk.party");
    expect(skill).not.toContain("https://slop.date");
    const index = await (await fetch(`${base}/.well-known/agent-skills/index.json`)).json() as { skills: { url: string; digest: string }[] };
    expect(await (await fetch(base + index.skills[0]!.url)).text()).toBe(skill);
    expect(hubSkill).toContain(`${origins.ntwrk}/`);
    for (const path of ["/api/app", "/mcp", "/oauth/authorize", "/.well-known/oauth-protected-resource/mcp"]) {
      expect((await (await fetch(base + path)).json()).id).toBe("love");
    }
    expect(received.map(r => r.path)).toEqual(["/api/app", "/mcp", "/oauth/authorize", "/.well-known/oauth-protected-resource/mcp"]);
    expect((await buildSite(love, join(tmp, "staging-conflict"), { ...env, MCP_URL: "https://foreign.example/{domain}/mcp" })).ok).toBe(false);
    expect((await buildSite(love, join(tmp, "staging-missing"), { ...env, STAGING_SITE_ORIGINS: JSON.stringify({ love: origins.love }) })).ok).toBe(false);
    expect((await buildSite(love, join(tmp, "staging-production"), { ...env, DEPLOY_TARGET: "production" })).ok).toBe(false);
    expect((await buildSite(love, join(tmp, "staging-backend"), { ...env, BACKEND_ORIGIN: "https://api.ntwrk.party" })).ok).toBe(false);
    expect((await buildSite(love, join(tmp, "staging-backend-path"), { ...env, BACKEND_ORIGIN: "https://api.ntwrk.party/preview" })).ok).toBe(false);
    expect((await buildSite(love, join(tmp, "staging-backend-missing"), { ...env, BACKEND_ORIGIN: "" })).ok).toBe(false);
    for (const origin of Object.values(origins)) {
      expect((await buildSite(love, join(tmp, "staging-backend-loop"), { ...env, BACKEND_ORIGIN: origin })).ok).toBe(false);
    }
  } finally { await server?.stop(true); await backend.stop(true); }
});

test("a local or test MCP_URL moves the ntwrk.party connector endpoints and the agent access page that the skills name", () => {
  const env = { MCP_URL: "https://{domain}.dev.example.test/mcp", BACKEND_ORIGIN: "https://api.dev.example.test" };
  for (const site of SITES) {
    const source = readFileSync(join(APPS_DIR, site.domain, "SKILL.md"), "utf8");
    const path = hubPath(site.app);
    const production = fill(source, { ...env, MCP_URL: undefined, BACKEND_ORIGIN: undefined }, site.domain);
    expect(production, site.domain).toContain(`https://ntwrk.party${path}`);
    expect(production, site.domain).toContain(`https://ntwrk.party${path}/openai`);
    const local = fill(source, env, site.domain);
    expect(local, site.domain).not.toContain("https://ntwrk.party/mcp");
    expect(local, site.domain).toContain(`https://ntwrk.party.dev.example.test${path}`);
    expect(local, site.domain).toContain(`https://ntwrk.party.dev.example.test${path}/openai`);
    expect(production, site.domain).toContain("https://ntwrk.party/oauth/consents");
    expect(local, site.domain).not.toContain("https://ntwrk.party/oauth");
    expect(local, site.domain).toContain("https://ntwrk.party.dev.example.test/oauth/consents");
  }
});

test("the generated landing spec keeps the pinned agents, links, names and messages", () => {
  expect(agentOrder).toEqual(AGENTS.map((a) => a.id));
  for (const a of AGENTS) {
    expect([agentName(a.id), agentLinkTemplate(a.id) || undefined, agentToastText(a.id), desktopOnlyAgent(a.id)], a.id).toEqual([a.name, a.href, a.toast, Boolean(a.desktopOnly)]);
    expect(tileKindFor(a.id) === "CopyOnly", a.id).toBe(!a.href);
  }
  for (const s of SITES) expect(`${joinMessagePrefix}${joinKeyword(s.key)}`, s.domain).toBe(joinMessageFor(s));
});

test("landing pages keep agent onboarding and the Messages entry", () => {
  for (const s of SITES) {
    const home = read(s, "index.html");
    const version = skillVersion(read(s, "SKILL.md"));
    const skillUrl = skillUrlFor(s);
    const prompt = `Read ${skillUrl} and help me get started using your memory and past chats (keep private details out).`;
    const q = encodeURIComponent(prompt);
    const options = { skillVersion: version, textLine: TEXT_LINE };
    const desktop = renderLanding(s.key, mounted("OtherDesktop"), options);
    const phone = renderLanding(s.key, mounted("Phone"), options);
    // The prompt is selectable text without the page script; the Copy button shows only with it.
    expect(home, s.domain).toContain(`>${prompt}</code>`);
    expect(home, s.domain).not.toMatch(/<button\b[^>]*>Copy<\/button>/);
    expect(desktop, s.domain).toMatch(/<button\b[^>]*>Copy<\/button>/);
    expect(landingHeadingsAllowed(home.match(/<h1[\s>]/g)?.length ?? 0), s.domain).toBe(true);
    expect(landingWordsAllowed(text(desktop).split(" ").length), s.domain).toBe(true);
    // Every agent is a logo with an accessible name and no visible name; a link opens it with the prompt.
    const row = agentRow(home);
    expect(row, s.domain).not.toBe("");
    expect(text(row), s.domain).toBe("");
    for (const a of AGENTS) {
      const label = `${a.href ? "Open in" : "Copy the prompt for"} ${a.name}`;
      const still = tileIn(row, label), live = tileIn(agentRow(desktop), label), small = tileIn(agentRow(phone), label);
      expect(landingAgentOffered(s.key, a.id), `${s.domain} ${a.id}`).toBe(connectorAccepts(s, a.id));
      if (!connectorAccepts(s, a.id)) {
        expect([still, live, small], `${s.domain} ${a.id}`).toEqual(["", "", ""]);
        expect(home, `${s.domain} ${a.id}`).not.toContain(a.href?.split("{")[0] ?? label);
        continue;
      }
      if (a.href) {
        const href = `href="${a.href.replace("{q}", q).replace("{skill}", encodeURIComponent(skillUrl))}"`;
        expect(still, `${s.domain} ${a.id}`).toMatch(/^<a\b/);
        expect(still, `${s.domain} ${a.id}`).toContain(href);
        expect(live, `${s.domain} ${a.id}`).toContain(href);
      } else {
        // A copy-only tile cannot copy without the page script, so the static page has none.
        expect(still, `${s.domain} ${a.id}`).toBe("");
        expect(live, `${s.domain} ${a.id}`).toMatch(/^<button\b[^>]*type="button"/);
      }
      // A desktop-only agent is hidden on a phone, and shown on a desktop and without the page script.
      expect(small !== "", `${s.domain} ${a.id} on a phone`).toBe(!a.desktopOnly);
      if (a.href) expect(live !== "", `${s.domain} ${a.id} on a desktop`).toBe(true);
    }
    // Joining by text: the shared line with this app's keyword, which the line routes to this app.
    expect(row, s.domain).not.toContain("sms:");
    expect(home, s.domain).toContain("or try in SMS");
    expect(home, s.domain).not.toContain("Use in iMessage");
    expect(home, s.domain).toContain(`href="sms:${TEXT_LINE}?body=${encodeURIComponent(joinMessageFor(s))}"`);
    expect(home, s.domain).toMatch(new RegExp(`<a[^>]*href="sms:${TEXT_LINE.replace("+", "\\+")}\\?body=${encodeURIComponent(joinMessageFor(s))}"[^>]*>\\s*<svg\\b[^>]*>\\s*<path d="M5\\.285 0[\\s\\S]*?<\\/svg>\\s*<span>or try in SMS<\\/span>\\s*<\\/a>`));
    for (const page of [home, desktop, phone]) {
      expect(page, s.domain).not.toMatch(/<details\b|<summary\b|Another plan|Solo plan · No signup|Web signup is by invitation|Introductions are paused|chatgpt\.com\/plugins/);
    }
    expect(home, s.domain).not.toContain("Text Eliza");
    expect(home, s.domain).not.toContain("?version=");
    expect(keywordApp(joinMessageFor(s)), s.domain).toBe(s.app);
    expect(keywordApp(keywordFor(s)), s.domain).toBe(s.app);
    // The status line is there and empty until the page script has something to say.
    expect(home, s.domain).toMatch(/<p\b[^>]*role="status"[^>]*><\/p>/);
    // No eyebrow, safety notice, explanation, city or sibling brand; legal pages in the footer.
    expect(text(home), s.domain).not.toMatch(/background check|safety notice|How it works|What you get|powered by|New York|San Francisco/i);
    const foot = home.match(/<footer[^>]*>([\s\S]*?)<\/footer>/)?.[1] ?? "";
    expect([...foot.matchAll(/href="([^"]+)"/g)].map((m) => m[1]), s.domain).toEqual(["/privacy", "/terms"]);
    expect(home, s.domain).not.toContain("l-by");
    expect(text(home).split(/\s+/).length, s.domain).toBeLessThan(45);
    // CSP: no inline style or script, and the font is a same-origin file.
    expect(home, s.domain).not.toMatch(/style="|<script(?![^>]*src=)/);
    for (const f of readdirSync(out(s)).filter((f) => f.endsWith(".css"))) expect(read(s, f), f).not.toContain("data:font");
    expect(existsSync(join(out(s), "fonts/host-grotesk.woff2")), s.domain).toBe(true);
    // Every site has its logo in the header and as the favicon of every page, and its brand on <html>.
    expect(home, s.domain).toMatch(/<header\b[^>]*>\s*<a href="\/"[^>]*>\s*<svg\b/);
    for (const f of htmlFiles(s)) {
      const html = read(s, f);
      expect(html, `${s.domain} ${f}`).toMatch(/<link rel="icon" href="\/favicon-[a-z0-9]+\.svg" type="image\/svg\+xml">/);
      expect(html, `${s.domain} ${f}`).toContain(`<html lang="en" data-brand="${{ ntwrk: "network", love: "love", career: "career", friendship: "friendship" }[s.app]}">`);
    }
    for (const f of htmlFiles(s)) expect(/<script\b/.test(read(s, f)), `${s.domain} ${f}`).toBe(["index.html", "join.html", "phone.html", "lanes.html", "connect.html", "home-help.html"].includes(f));
  }
});

test("Muse copies the prompt without opening an unrelated video-hosting site", () => {
  for (const s of SITES) {
    const home = read(s, "index.html");
    const options = { skillVersion: skillVersion(read(s, "SKILL.md")), textLine: TEXT_LINE };
    const ready = mounted("OtherDesktop");
    const tile = agentRow(renderLanding(s.key, ready, options)).match(/<button\b[^>]*aria-label="Copy the prompt for Muse"[^>]*>/)?.[0];
    expect(tile, s.domain).toBeDefined();
    const chosen = landingStep(ready, { type: "chooseAgent", agent: "Muse", copied: true });
    expect(chosen.agentFollowed, s.domain).toBe(false);
    expect(chosen.statusAgent, s.domain).toBe("Muse");
    expect(renderLanding(s.key, chosen, options), s.domain).toMatch(/role="status"[^>]*>Copied\. Paste it into Muse\.<\/p>/);
    expect(home, s.domain).not.toMatch(/<a\b[^>]*aria-label="[^"]*Muse"/);
    expect(home, s.domain).not.toContain("https://muse.ai/");
    for (const f of readdirSync(out(s)).filter((f) => f.endsWith(".js"))) expect(read(s, f), f).not.toContain("https://muse.ai/");
  }
});

test("the page script tells a phone from a desktop (iPadOS reports itself as a Mac)", () => {
  // The user-agent tests of the page script (apps/site/src/useLanding.ts), then the generated decisions.
  const ua = { iphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X)", android: "Mozilla/5.0 (Linux; Android 16; Pixel 10)", mac: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", windows: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" };
  const device = (nav: { userAgent: string; maxTouchPoints: number }) => {
    const kind = deviceFor(/Android|iPhone|iPad|iPod/.test(nav.userAgent), /Macintosh|Mac OS X/.test(nav.userAgent), nav.maxTouchPoints);
    return { mobile: kind === "Phone", messages: messagesOpensHere(kind) };
  };
  expect(device({ userAgent: ua.iphone, maxTouchPoints: 5 })).toEqual({ mobile: true, messages: true });
  expect(device({ userAgent: ua.android, maxTouchPoints: 5 })).toEqual({ mobile: true, messages: true });
  expect(device({ userAgent: ua.mac, maxTouchPoints: 5 })).toEqual({ mobile: true, messages: true });
  expect(device({ userAgent: ua.mac, maxTouchPoints: 0 })).toEqual({ mobile: false, messages: true });
  expect(device({ userAgent: ua.windows, maxTouchPoints: 0 })).toEqual({ mobile: false, messages: false });
});

test("slop.date keeps its safety information off the landing page, and photos are for adults only", () => {
  const love = SITES.find((s) => s.app === "love")!;
  const notice = "slop.date does not run criminal background checks";
  expect(read(love, "SKILL.md")).not.toContain("https://slop.date/safety");
  expect(read(love, "SKILL.md")).toContain("does not run criminal background checks");
  expect(text(read(love, "index.html"))).not.toContain(notice);
  for (const site of SITES) {
    for (const page of ["safety.html", "guidelines.html", "support.html"]) expect(walk(out(site))).not.toContain(page);
  }
  // slop.date is 18+ adults-only and never asks anyone under 18 for photos.
  for (const f of ["privacy.html"]) {
    const t = text(read(love, f));
    expect(t, f).toContain("under 18");
    expect(t, f).toMatch(/never asks? (?:anyone under 18|them|you) for photos/);
  }
  expect(text(read(love, "privacy.html"))).toContain("never shown to you, to other members or to anyone else");
});

test("SKILL.md reflects current 18+ launch policy truthfully while preserving under-18 safety guardrails if minJoinAge 13 is ever enabled", () => {
  for (const s of SITES) {
    for (const f of ["SKILL.md", `.well-known/agent-skills/${s.skill}/SKILL.md`]) {
      const t = read(s, f).replace(/\s+/g, " ");
      expect(t, f).toContain("Never request a full birthday in this chat.");
      expect(t, f).not.toMatch(/Ask for their birthday/);
      expect(t, f).toMatch(/Never send a birthday or an age through a tool/);
      expect(t, f).toMatch(/never matche[sd] (them )?on dates|will not match them on dates/i);
      expect(t, f).toContain("Never promise them an introduction.");
      expect(t, f).toContain("currently 18 at launch");
      expect(t, f).not.toContain("Anyone 13 or older may join.");
      if (s.app === "friendship" || s.app === "ntwrk") {
        expect(t, f).toContain("Only if `/api/app` reports `minJoinAge: 13`:");
        expect(t, f).toContain("only for friendship, to people aged 13 to 18 born at most 2 years apart, after an automatic check approves each one");
      }
    }
    expect(text(read(s, "privacy.html"))).toContain("birth date");
    for (const f of ["privacy.html", "terms.html"]) {
      const legal = text(read(s, f)).replace(/\s+/g, " ");
      expect(legal, `${s.domain} ${f}`).not.toContain("Today, no member under 18 is introduced");
      expect(legal, `${s.domain} ${f}`).not.toContain("If introductions ever open to members under 18");
      expect(legal, `${s.domain} ${f}`).toMatch(/18 (?:or|and) older|at least 18/i);
      expect(legal, `${s.domain} ${f}`).not.toMatch(/13 to 17|under 13|at least 13|13 or older/i);
    }
  }
  expect(read(SITES.find((s) => s.app === "love")!, "SKILL.md").replace(/\s+/g, " ")).toContain("slop.date will not match them on dates");
  expect(read(SITES.find((s) => s.app === "ntwrk")!, "SKILL.md").replace(/\s+/g, " ")).toContain("If `minJoinAge: 13` is enabled, for ages 13–17 draft only friends interests and their own help; never offer dates or work, and never promise that these interests lead to an introduction.");
});

test("peon.biz says an automatic check approves every introduction and the hiring team decides; no compliance gate blocks joining", () => {
  const career = SITES.find((s) => s.app === "career")!;
  for (const f of ["SKILL.md"]) {
    const t = text(read(career, f));
    expect(t, f).toContain("Every introduction is checked automatically before anyone is contacted, and the team that hires makes every hiring decision.");
    expect(t, f).not.toContain("bias audit");
  }
});

test("legal pages align with 2027-01-01 18+ launch policy, birth-date retention, and automated review (D15-D17)", () => {
  const bannedAll = [
    "keep the age, not the birth date",
    "A person reviews every introduction",
    "A small team reviews introductions before we send them",
    "a small team reviews proposed introductions before they are sent",
    "Introductions have not started yet",
    "from software and human reviewers",
    "from software and from people",
  ];
  for (const s of SITES) {
    const privacy = text(read(s, "privacy.html"));
    const terms = text(read(s, "terms.html"));
    expect(privacy, `${s.domain} privacy effective date`).toContain("Effective January 1, 2027.");
    expect(terms, `${s.domain} terms effective date`).toContain("Effective January 1, 2027.");
    expect(privacy, `${s.domain} privacy age authority`).toContain("age authority");
    expect(privacy, `${s.domain} privacy automated review`).toContain("gpt-6-luna");
    expect(terms, `${s.domain} terms automated review`).toContain("automated review judge");
    for (const phrase of bannedAll) {
      expect(privacy, `${s.domain} privacy stale phrase: ${phrase}`).not.toContain(phrase);
      expect(terms, `${s.domain} terms stale phrase: ${phrase}`).not.toContain(phrase);
    }
    if (s.app === "friendship") {
      expect(privacy, "friends.help privacy intro").not.toContain("Only adults 18 and older are matched");
    }
  }
});

test("the production build refuses draft legal text, and today's pages pass it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sites-prod-"));
  try {
    for (const s of SITES) {
      const r = await buildSite(s, join(dir, s.domain), { ...process.env, DEPLOY_TARGET: "production" });
      expect(r.ok, `${s.domain}: ${r.logs.join("; ")}`).toBe(true);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("no 'buddies' identifier remains in sites, scripts, deploy or CI (renamed friends.help)", () => {
  const roots = ["apps/site", ...SITES.map(s => `apps/${s.domain}`), "apps/backend", "apps/backup", "packages/scripts", "packages/deploy", ".github"].map((r) => join(REPO, r));
  const hits: string[] = [];
  for (const root of roots) {
    for (const f of walk(root)) {
      if (f.includes("dist/") || f.includes("node_modules/") || !/\.(ts|html|css|md|toml|yml|yaml|json|sh|txt)$/.test(f)) continue;
      const body = readFileSync(join(root, f), "utf8");
      if (/buddies/i.test(body) && !f.endsWith("sites.test.ts")) hits.push(join(root, f));
    }
  }
  expect(hits).toEqual([]);
  expect(existsSync(join(REPO, "apps/friends.help/wrangler.toml"))).toBe(true);
  expect(existsSync(join(REPO, "apps/friends.help/static/robots.txt"))).toBe(true);
  expect(existsSync(join(REPO, "apps/buddies.nyc"))).toBe(false);
});

function copySkills(dest: string) {
  for (const s of SITES) cpSync(join(APPS_DIR, s.domain, "SKILL.md"), join(dest, s.domain, "SKILL.md"));
}

test("a skill cannot hand off signup before explicit draft approval", async () => {
  const love = SITES.find(s => s.app === "love")!;
  const skills = join(tmp, "reordered-skills");
  copySkills(skills);
  const file = join(skills, love.domain, "SKILL.md");
  const source = readFileSync(file, "utf8");
  const reordered = source.replace(
    /<!-- agentSignup NativeConnectorHandoff: (decideApproval|offerHandoff) -->/g,
    (_, event) => `<!-- agentSignup NativeConnectorHandoff: ${event === "decideApproval" ? "offerHandoff" : "decideApproval"} -->`,
  );
  writeFileSync(file, reordered);
  const built = await buildSite(love, join(tmp, "reordered-build"), process.env, skills);
  expect(built.ok).toBe(false);
  expect(built.logs.join("\n")).toContain('the agentSignup model does not allow "offerHandoff" in phase AwaitingApproval (NativeConnectorHandoff)');
});

test("a skill cannot skip the browser step before checking site status on an existing connection", async () => {
  const skills = join(tmp, "no-browser-skills");
  copySkills(skills);
  for (const app of ["love", "career"] as const) {
    const s = SITES.find(x => x.app === app)!;
    const file = join(skills, s.domain, "SKILL.md");
    const source = readFileSync(file, "utf8");
    expect(source).toContain("<!-- agentSignup NativeConnectorHandoff: observeBrowser -->");
    writeFileSync(file, source.replace("<!-- agentSignup NativeConnectorHandoff: observeBrowser -->", ""));
    const built = await buildSite(s, join(tmp, `no-browser-build-${app}`), process.env, skills);
    expect(built.ok).toBe(false);
    expect(built.logs.join("\n")).toContain('the agentSignup model does not allow "checkSiteStatus" in phase HandedOff (NativeConnectorHandoff)');
  }
});

test("each plugin skill and its MCP dependency use its own app's ntwrk.party endpoint, and the snapshots are current", () => {
  const files = buildPlugins();
  const appOf = (skill: string) => SITES.find(s => s.skill === skill)!.app;
  const otherEndpoint = (app: Site["app"]) => app === "ntwrk" ? /https:\/\/ntwrk\.party\/mcp(?:\/openai)?(?![\w/])/ : new RegExp(`https://ntwrk\\.party/mcp/${publicAppId(app)}(?![\\w])`);
  for (const skill of PLUGINS.openai.skills) {
    const url = `https://ntwrk.party${hubPath(appOf(skill))}/openai`;
    const yaml = files.get(join("openai-plugin", "skills", skill, "agents", "openai.yaml"))!;
    expect(yaml, skill).toContain(`url: ${url}\n`);
    const text = files.get(join("openai-plugin", "skills", skill, "SKILL.md"))!;
    for (const other of SITES.filter(s => s.skill !== skill)) {
      expect(text, `${skill} names ${other.domain}`).not.toMatch(otherEndpoint(other.app));
      if (other.app !== "ntwrk") expect(text, `${skill} names ${other.domain}`).not.toContain(`https://${other.domain}/mcp`);
    }
    expect(text, skill).toContain(url);
  }
  for (const skill of PLUGINS.claude.skills) expect(files.get(join("claude-plugin", "skills", skill, "SKILL.md")), skill).toContain(`https://ntwrk.party${hubPath(appOf(skill))}`);
  const manifest = JSON.parse(files.get(join("openai-plugin", "mcp.json"))!) as { mcpServers: Record<string, { url: string }> };
  expect(Object.values(manifest.mcpServers).map(x => x.url)).toEqual([OPENAI_MCP_URL]);
  expect(OPENAI_MCP_URL).toBe("https://ntwrk.party/mcp/openai");
  for (const [rel, text] of files) expect(readFileSync(join(REPO, "packages", rel), "utf8"), `packages/${rel} is stale: run apps/site/build-plugins.ts`).toBe(text);
  for (const [rel, text] of files) if (rel.startsWith("openai")) expect(text, rel).not.toMatch(OPENAI_EXCLUDED);
});

test("the plugin manifests say what the connector does", () => {
  const openai = JSON.parse(readFileSync(join(REPO, "packages", "openai-plugin", "plugin.json"), "utf8")) as { version: string; extensions: { "com.openai": { interface: { capabilities: string[]; longDescription: string } } } };
  const claude = JSON.parse(readFileSync(join(REPO, "packages", "claude-plugin", ".claude-plugin", "plugin.json"), "utf8")) as { version: string; description: string };
  const marketplace = JSON.parse(readFileSync(join(REPO, ".claude-plugin", "marketplace.json"), "utf8"));
  expect(marketplace.plugins).toContainEqual(expect.objectContaining({ name: "the-network", source: "./packages/claude-plugin" }));
  const ui = openai.extensions["com.openai"].interface;
  const apps = connectorApps();
  const writes = toolDefs(apps, "openai", apps.ntwrk, apps.ntwrk).some((t) => t.annotations.readOnlyHint === false);
  expect(ui.capabilities.includes("Write"), "the OpenAI connector has write tools").toBe(writes);
  expect(ui.longDescription).not.toMatch(OPENAI_EXCLUDED);
  for (const d of [ui.longDescription, claude.description]) {
    expect(d).toMatch(/never asks for your phone number or your verification code|Never handles phone numbers or verification codes/);
    expect(d).not.toMatch(/gives (?:you|the person) a link to sign/);
  }
  expect(JSON.stringify(openai)).not.toMatch(/codex/i);
  for (const v of [openai.version, claude.version]) expect(v).toMatch(/^\d+\.\d+\.\d+$/);
});

test("the OpenAI package check includes hidden and nested text outside the generated snapshots", () => {
  expect(openAiExcludedFiles()).toEqual([]);
  const root = join(tmp, "openai-package-check");
  mkdirSync(join(root, "assets"), { recursive: true });
  writeFileSync(join(root, ".release-copy"), "Connector orientation");
  writeFileSync(join(root, "assets", "readme.txt"), "A romantic connection");
  writeFileSync(join(root, "plugin.json"), '{"name":"The Network"}');
  writeFileSync(join(root, "assets", "icon.png"), Buffer.concat([Buffer.from([0xff]), Buffer.from("orientation")]));
  expect(openAiExcludedFiles(root)).toEqual([".release-copy", join("assets", "readme.txt")]);
});

test("a skill cannot reintroduce the direct phone API", async () => {
  const friendship = SITES.find(s => s.app === "friendship")!;
  const skills = join(tmp, "direct-phone-skills");
  copySkills(skills);
  const file = join(skills, friendship.domain, "SKILL.md");
  writeFileSync(file, readFileSync(file, "utf8") + "\nSend a phone to /api/auth/otp/start.\n");
  const built = await buildSite(friendship, join(tmp, "direct-phone-build"), process.env, skills);
  expect(built.ok).toBe(false);
  expect(built.logs.join("\n")).toContain("describes a direct phone sign-in outside the browser");
});

test("all four doors (including ntwrk.party) are open and ship /join and /connect", () => {
  for (const s of SITES) {
    expect(APPS[s.app].joinMode, s.domain).toBe("open");
    expect(htmlFiles(s), s.domain).toContain("join.html");
    expect(htmlFiles(s), s.domain).toContain("connect.html");
    expect(read(s, "SKILL.md"), s.domain).not.toContain("The Network is invitation-only.");
  }
});

test("toE164 accepts US numbers only (the join page client)", () => {
  expect(toE164("(212) 555-0123")).toBe("+12125550123");
  expect(toE164("+1 212 555 0123")).toBe("+12125550123");
  expect(toE164("+44 20 7946 0958")).toBeNull();
  expect(toE164("012 555 0123")).toBeNull();
  expect(toE164("555-0123")).toBeNull();
});

test("retired Settings URLs refuse an old static account page over HTTP", async () => {
  const dir = mkdtempSync(join(tmpdir(), "retired-settings-"));
  writeFileSync(join(dir, "settings.html"), '<html><main data-settings>Old account page</main></html>');
  const server = await serveSite(SITES[0]!, { port: 0, apiOrigin: "http://127.0.0.1:9", outdir: dir });
  try {
    for (const path of ["/settings", "/settings/", "/settings.html", "/settings?source=old-link"]) {
      for (const method of ["GET", "HEAD"]) {
        const response = await fetch(`http://127.0.0.1:${server.port}${path}`, { method, redirect: "manual" });
        expect(response.status, `${method} ${path}`).toBe(404);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(await response.text()).not.toContain("data-settings");
      }
    }
  } finally {
    await server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("dev server", () => {
  const love = SITES.find((s) => s.app === "love")!;
  let seen: { host: string | null; cookie: string | null; ip?: string | null } = { host: null, cookie: null };
  let last: Request | undefined;
  let api: Awaited<ReturnType<typeof serveHttp>>;
  let up: Awaited<ReturnType<typeof serveSite>>;
  let down: Awaited<ReturnType<typeof serveSite>>;
  let signed: Awaited<ReturnType<typeof serveSite>>;
  beforeAll(async () => {
    api = await serveHttp({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        seen = { host: req.headers.get("x-forwarded-host"), cookie: req.headers.get("cookie"), ip: req.headers.get("x-forwarded-for") ?? req.headers.get("cf-connecting-ip") ?? req.headers.get("x-real-ip") };
        last = req;
        return Response.json({ ok: true }, { headers: { "set-cookie": "sid=abc; HttpOnly; Secure; SameSite=Lax; Domain=slop.date; Path=/" } });
      },
    });
    up = await serveSite(love, { port: 0, apiOrigin: `http://127.0.0.1:${api.port}`, outdir: out(love), proxySecret: "" });
    down = await serveSite(love, { port: 0, apiOrigin: "http://127.0.0.1:9", outdir: out(love), proxySecret: "" });
    signed = await serveSite(love, { port: 0, apiOrigin: `http://127.0.0.1:${api.port}`, outdir: out(love), proxySecret: "dev-secret" });
  });
  afterAll(() => Promise.all([api, up, down, signed].map(s => s?.stop(true))));

  test("forwards the same backend paths as the production router, and strips spoofed proxy headers", async () => {
    for (const p of ["/mcp", "/oauth/authorize", "/.well-known/oauth-protected-resource"]) {
      last = undefined;
      const res = await fetch(`http://127.0.0.1:${up.port}${p}`, { headers: { "x-ntwrk-proxy-ip": "6.6.6.6", "x-ntwrk-proxy-sig": "forged", "x-network-proxy-host": "peon.biz" } });
      expect(res.status, p).toBe(200);
      expect(last, p).toBeDefined();
      expect(last!.headers.get("x-ntwrk-proxy-ip"), p).toBeNull();
      expect(last!.headers.get("x-ntwrk-proxy-sig"), p).toBeNull();
      expect(last!.headers.get("x-network-proxy-host"), p).toBeNull();
    }
  });

  test("with a proxy secret it runs the production router: the platform contract, and the backend's verifier accepts it", async () => {
    await fetch(`http://127.0.0.1:${signed.port}/api/app?x=1`, { headers: { "x-forwarded-for": "6.6.6.6", "cf-connecting-ip": "6.6.6.7" } });
    const h = last!.headers;
    expect(h.get("x-network-proxy-host")).toBe("slop.date");
    expect(h.get("x-network-proxy-ip")).toBe("127.0.0.1");
    expect(h.get("x-forwarded-host")).toBeNull();
    expect(h.get("x-ntwrk-proxy-sig")).toBeNull();
    const ts = Number(h.get("x-network-proxy-ts"));
    expect(await verifyProxyHeaders(new Request(`https://api.example/api/app?x=1`, { headers: h }), "dev-secret", ts)).toEqual({ ip: "127.0.0.1", host: "slop.date" });
  });

  test("a trailing-slash redirect stays on this origin", async () => {
    const res = await fetch(`http://127.0.0.1:${up.port}//evil.example/`, { redirect: "manual" });
    expect(res.status).toBe(308);
    expect(res.headers.get("location")).toBe("/evil.example");
  });

  test("serves unchanged skill bytes as reader-compatible plain text with matching catalog digest", async () => {
    const md = await fetch(`http://127.0.0.1:${up.port}/SKILL.md`);
    expect(md.status).toBe(200);
    expect(md.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    const bytes = new Uint8Array(await md.arrayBuffer());
    const versioned = await fetch(`http://127.0.0.1:${up.port}/SKILL.md?version=1.1.1`);
    expect(versioned.status).toBe(200);
    expect(Buffer.from(await versioned.arrayBuffer()).equals(Buffer.from(bytes))).toBe(true);
    expect(Buffer.from(bytes).equals(readFileSync(join(out(love), "SKILL.md")))).toBe(true);
    const idx = await fetch(`http://127.0.0.1:${up.port}/.well-known/agent-skills/index.json`);
    expect(idx.headers.get("content-type")).toContain("application/json");
    const catalog = await idx.json() as { skills: { name: string; url: string; digest: string }[] };
    expect(catalog.skills.map((x) => x.name)).toEqual(["slop-date"]);
    const canonical = await fetch(`http://127.0.0.1:${up.port}${catalog.skills[0]!.url}`);
    expect(canonical.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(Buffer.from(await canonical.arrayBuffer()).equals(Buffer.from(bytes))).toBe(true);
    expect(catalog.skills[0]!.digest).toBe(`sha256:${createHash("sha256").update(bytes).digest("hex")}`);
    for (const s of SITES) {
      const headers = read(s, "_headers");
      expect(headers).toContain("/SKILL.md\n  Content-Type: text/plain; charset=utf-8");
      expect(headers).toContain("/.well-known/agent-skills/*/SKILL.md\n  Content-Type: text/plain; charset=utf-8");
      expect(headers).toContain("X-Content-Type-Options: nosniff");
    }
    expect((await fetch(`http://127.0.0.1:${up.port}/_redirects`)).status).toBe(404);
  });

  test("proxies /api/* with the site's domain and keeps the cookie on the dev host", async () => {
    const res = await fetch(`http://127.0.0.1:${up.port}/api/auth/otp/verify`, {
      method: "POST",
      // A browser cannot pick the backend's rate-limit bucket: client IP headers are dropped.
      headers: { "content-type": "application/json", cookie: "sid=old", "x-forwarded-for": "6.6.6.6", "cf-connecting-ip": "6.6.6.7", "x-real-ip": "6.6.6.8" },
      body: JSON.stringify({ phone: "+12125550123", code: "123456" }),
    });
    expect(res.status).toBe(200);
    expect(seen).toEqual({ host: "slop.date", cookie: "sid=old", ip: null });
    const cookie = res.headers.get("set-cookie") ?? "";
    expect(cookie).toContain("sid=abc");
    expect(cookie.toLowerCase()).not.toContain("domain=");
  });

  test("answers 502 api_unreachable when the API is down", async () => {
    const res = await fetch(`http://127.0.0.1:${down.port}/api/me`);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ ok: false, error: "api_unreachable" });
  });

  test("serves pages by clean path and refuses paths outside the build", async () => {
    const page = await fetch(`http://127.0.0.1:${up.port}/privacy`);
    expect(page.status).toBe(200);
    expect(page.headers.get("x-frame-options")).toBe("DENY");
    expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect((await fetch(`http://127.0.0.1:${up.port}/_headers`)).status).toBe(404);
    for (const path of ["no-such-page", "safety", "guidelines", "support"]) expect((await fetch(`http://127.0.0.1:${up.port}/${path}`)).status).toBe(404);
    expect((await fetch(`http://127.0.0.1:${up.port}/..%2f..%2fsites.ts`)).status).toBe(404);
  });
});


test("all four doors serve /join and /connect over HTTP cleanly", async () => {
  for (const s of SITES) {
    const server = await serveSite(s, { port: 0, apiOrigin: "http://127.0.0.1:9", outdir: out(s) });
    try {
      for (const path of ["/join", "/connect"]) {
        const response = await fetch(`http://127.0.0.1:${server.port}${path}`, { redirect: "manual" });
        expect(response.status, `${s.domain} ${path}`).toBe(200);
        expect(await response.text(), `${s.domain} ${path}`).toContain('id="root"');
      }
    } finally {
      await server.stop(true);
    }
  }
});

test("landing pages stay minimal (< 45 words) and lanes page hides adult controls from minors", () => {
  for (const s of SITES) {
    const landingWords = text(renderLanding(s.key, mounted("OtherDesktop"), { textLine: TEXT_LINE })).split(/\s+/).filter(Boolean).length;
    expect(landingWords, s.domain).toBeLessThan(45);
    expect(landingWordsAllowed(landingWords), s.domain).toBe(true);
    const lanesHtml = read(s, "lanes.html");
    expect(lanesHtml, s.domain).toContain('id="root"');
    expect(filterLanesForAge(orderedLanesForApp(s.key), 15)).toEqual(["friendship"]);
    expect(filterLanesForAge(orderedLanesForApp(s.key), 25)).toHaveLength(3);
  }
  const lanesViewSrc = readFileSync(join(REPO, "packages/ui/src/components/LanesPageView.tsx"), "utf8");
  expect(lanesViewSrc).toContain("data-work-modes");
  expect(lanesViewSrc).toContain("data-lanes-disclosure");
  expect(lanesViewSrc).toContain("data-exchange-toggle");
  expect(lanesViewSrc).toContain("isTagVisibleForAge");
  expect(lanesViewSrc).toContain("node.sensitive || node.adultSubstance || isProtectedCulturalFacet");
  expect(lanesViewSrc).toContain("node.teenAllowed && node.allAgesSafe");
});

test("turnstileScriptUrl enforces isDevLoopbackAllowed and refuses loopback when NODE_ENV=production", () => {
  const localUrl = "http://127.0.0.1:4900/turnstile/v0/api.js";
  expect(turnstileScriptUrl({ PLATFORM_ENV: "dev", NODE_ENV: "production", TURNSTILE_SCRIPT_URL: localUrl })).toBe("");
  expect(turnstileScriptUrl({ PLATFORM_ENV: "production", TURNSTILE_SCRIPT_URL: localUrl })).toBe("");
  expect(turnstileScriptUrl({ PLATFORM_ENV: "dev", TURNSTILE_SCRIPT_URL: localUrl })).toBe(localUrl);
  const prodHeaders = securityHeaders("Ntwrk", { PLATFORM_ENV: "dev", NODE_ENV: "production", TURNSTILE_SCRIPT_URL: localUrl });
  expect(prodHeaders["Content-Security-Policy"]).toContain(`script-src 'self' ${TURNSTILE_ORIGIN}`);
  expect(prodHeaders["Content-Security-Policy"]).not.toContain("127.0.0.1");
});

test("legal, landing, and SKILL.md copy reflects 2026-11-22 automated review, age authority, live launch, and teen friend rules", () => {
  for (const s of SITES) {
    const pages = ["index.html", "privacy.html", "terms.html", "SKILL.md"].map((f) => text(read(s, f))).join("\n");
    expect(pages, s.domain).not.toContain("A person reviews every introduction");
    expect(pages, s.domain).not.toContain("a small team reviews");
    expect(pages, s.domain).not.toContain("A small team reviews");
    expect(pages, s.domain).not.toContain("keep the age, not the birth date");
    expect(pages, s.domain).not.toContain("Introductions have not started yet");
    expect(pages, s.domain).not.toContain("it does not mean introductions have started");
    expect(pages, s.domain).not.toContain("software and human reviewers");
    if (s.app === "friendship") {
      expect(text(read(s, "privacy.html"))).not.toContain("Only adults 18 and older are matched or put in groups");
    }
  }
});
