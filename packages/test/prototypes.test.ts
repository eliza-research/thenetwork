import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, expect, test } from "vitest";

const REPO = resolve(import.meta.dirname, "../..");
const PROTO_DIR = join(REPO, "prototype");

function extractCssCustomProps(css: string): Map<string, string> {
  const vars = new Map<string, string>();
  let ctx = "root";
  for (const rawLine of css.split("\n")) {
    const line = rawLine.trim();
    if (line.endsWith("{")) {
      ctx = line;
      continue;
    }
    const match = /^(--[a-z0-9-]+):\s*([^;]+);/.exec(line);
    if (match?.[1] && match[2]) {
      vars.set(`${ctx} :: ${match[1]}`, match[2].trim());
    }
  }
  return vars;
}

describe("Prototype design-system parity and Studio asset resolution", () => {
  test("prototype/tokens.css matches every design-system custom property in brands.css", () => {
    const brandsCss = readFileSync(join(REPO, "packages/design-system/generated/brands.css"), "utf8");
    const protoTokensCss = readFileSync(join(PROTO_DIR, "tokens.css"), "utf8");
    const dsVars = extractCssCustomProps(brandsCss);
    const protoVars = extractCssCustomProps(protoTokensCss);
    expect(dsVars.size).toBeGreaterThan(100);
    const diffs: string[] = [];
    for (const [key, value] of dsVars) {
      if (protoVars.get(key) !== value) {
        diffs.push(`${key}: design-system=${value} vs prototype=${protoVars.get(key) ?? "<missing>"}`);
      }
    }
    expect(diffs).toEqual([]);
  });

  test("all local href, src, and url() references in prototype/ resolve inside prototype/", () => {
    const files = readdirSync(PROTO_DIR).filter((f) => /\.(html|css)$/.test(f));
    expect(files.length).toBeGreaterThanOrEqual(6);
    const broken: string[] = [];

    for (const file of files) {
      const fullPath = join(PROTO_DIR, file);
      const text = readFileSync(fullPath, "utf8");
      const refs: string[] = [];

      if (file.endsWith(".css")) {
        for (const m of text.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/g)) {
          if (m[1]) refs.push(m[1].trim());
        }
      } else {
        for (const m of text.matchAll(/\b(?:href|src)=["']([^"'${}]+)["']/g)) {
          if (m[1]) refs.push(m[1].trim());
        }
      }

      for (const ref of refs) {
        if (
          !ref ||
          ref.startsWith("#") ||
          ref.startsWith("http://") ||
          ref.startsWith("https://") ||
          ref.startsWith("mailto:") ||
          ref.startsWith("sms:") ||
          ref.startsWith("data:") ||
          ref.startsWith("javascript:") ||
          ref.startsWith("openclaw:") ||
          ref.startsWith("hermes:")
        ) {
          continue;
        }
        const cleanRef = ref.split(/[?#]/)[0] ?? "";
        if (!cleanRef) continue;
        if (cleanRef.startsWith("/")) {
          // Absolute site paths on prototype HTML links (e.g. /privacy, /terms) are simulated in-page,
          // but stylesheet/font/script assets must resolve locally within prototype/.
          if (/\.(css|js|woff2?|svg|png|jpe?g|webp)$/i.test(cleanRef)) {
            broken.push(`${file}: absolute asset ref "${ref}" will 404 in Studio`);
          }
          continue;
        }
        const resolved = resolve(dirname(fullPath), cleanRef);
        if (!resolved.startsWith(PROTO_DIR + "/") || !existsSync(resolved)) {
          broken.push(`${file}: unresolved local ref "${ref}" -> ${resolved}`);
        }
      }
    }

    expect(broken).toEqual([]);
  });

  test("observatory and marketing prototypes stay synced with recent control-plane surfaces", () => {
    const obsHtml = readFileSync(join(PROTO_DIR, "observatory.html"), "utf8");
    expect(obsHtml).toContain("held-photo-preview-card");
    expect(obsHtml).toContain("obs-emulate-control-plane");
    expect(obsHtml).toContain("Fault Armory");

    const mktHtml = readFileSync(join(PROTO_DIR, "marketing.html"), "utf8");
    expect(mktHtml).toContain("cmd-core-pressure");
    expect(mktHtml).toContain("cmd-attribution-webhook");
    expect(mktHtml).toContain("field-luma-bridge");
    expect(mktHtml).toContain("fleet-emulator-control");
    expect(mktHtml).toContain("SimClock");
  });

  test("escapes memberSayText and intake candidate fields and syncs legal copy in prototype/index.html", () => {
    const obsHtml = readFileSync(join(PROTO_DIR, "observatory.html"), "utf8");
    expect(obsHtml).toContain("P.escapeHtml(state.memberSayText.trim())");

    const mktHtml = readFileSync(join(PROTO_DIR, "marketing.html"), "utf8");
    expect(mktHtml).toContain("${P.escapeHtml(c.platform)}");
    expect(mktHtml).toContain('${P.escapeHtml(String(c.city || "").toUpperCase())}');
    expect(mktHtml).toContain("${P.escapeHtml(c.targetApp)}");

    const indexHtml = readFileSync(join(PROTO_DIR, "index.html"), "utf8");
    expect(indexHtml).toContain("Effective November 22, 2026.");
    expect(indexHtml).toContain("age authority");
    expect(indexHtml).toContain("gpt-6-luna");
    expect(indexHtml).toContain("held exceptions");
    expect(indexHtml).not.toContain("STOP ALL");
  });

  test("every prototype page has a main landmark and the observatory gates city operations tabs by role", () => {
    const pages = readdirSync(PROTO_DIR).filter((f) => f.endsWith(".html"));
    expect(pages.length).toBeGreaterThan(0);
    for (const page of pages) {
      expect(readFileSync(join(PROTO_DIR, page), "utf8"), `${page} must contain a <main> landmark`).toContain("<main");
    }
    const obsHtml = readFileSync(join(PROTO_DIR, "observatory.html"), "utf8");
    expect(obsHtml).toContain("function cityOpsTabs()");
    expect(obsHtml).toContain('if (isAdmin()) tabs.push("Cities")');
    expect(obsHtml).toContain('if (isAdmin() || can("safety")) tabs.push("Venues")');
    expect(obsHtml).toContain('if (isAdmin() || can("reviewer")) tabs.push("Events")');
  });

  test("corporation.html enforces minimal-crypto fiat-first parity across all 8 views, compute TUI, and opaque-origin safety", () => {
    const corpHtml = readFileSync(join(PROTO_DIR, "corporation.html"), "utf8");

    // All 8 data-proto-id views (#treasury through #flywheel) and headers
    for (const viewId of [
      "treasury",
      "sponsorship",
      "exchange",
      "compute",
      "missions",
      "video",
      "evolution",
      "flywheel",
    ]) {
      expect(corpHtml).toContain(`data-proto-id="corp-view-${viewId}"`);
      expect(corpHtml).toContain(`data-proto-id="corp-${viewId}-header"`);
    }

    // Compute TUI surface and double-pay / TOS guards
    expect(corpHtml).toContain('id="corp-compute-tui"');
    expect(corpHtml).toContain('data-proto-id="corp-compute-tui"');
    expect(corpHtml).toContain("CloudGPU");
    expect(corpHtml).toContain("VerifiedBounty");
    expect(corpHtml).toContain("ConsumerOAuthPool");
    expect(corpHtml).toContain("DOUBLE_PAY_BLOCKED");

    // Minimal-crypto fiat-first parity surfaces across F65–F72
    expect(corpHtml).toContain("Perpetual Purpose Trust");
    expect(corpHtml).toContain("Digital Member Assembly");
    expect(corpHtml).toContain("Stripe Connect Express");
    expect(corpHtml).toContain("Tremendous");
    expect(corpHtml).toContain("IntlOssStablecoinOptIn");
    expect(corpHtml).toContain("Reg A+");
    expect(corpHtml).toContain("RULE_152_COOLDOWN_BLOCKED");
    expect(corpHtml).toContain("VenueAdult21");
    expect(corpHtml).toContain("SponsorAlcoholRestricted");
    expect(corpHtml).toContain("corp-exchange-holdout-toggle");
    expect(corpHtml).toContain("10% Permanent Organic Holdout");
    expect(corpHtml).toContain("Tier 4 · D30 Sustained");
    expect(corpHtml).toContain("REG_D_506B_HUMAN_ONLY_BLOCKED");
    expect(corpHtml).toContain("EU AI Act Art. 50");
    for (const tier2Class of [
      "AgePolicy",
      "ConsentOrLeak",
      "BillingOrTreasury",
      "SelfEvolutionSpec",
      "CiOrLockfile",
      "PromptOrWeights",
    ]) {
      expect(corpHtml).toContain(tier2Class);
    }
    expect(corpHtml).toContain(".github/workflows/ci.yml");
    expect(corpHtml).toContain("pnpm-lock.yaml");
    expect(corpHtml).toContain("spec/corpSelfEvolution.md");
    expect(corpHtml).toContain("packages/core/src/policy.ts");
    expect(corpHtml).toContain("Key-Erasure Shredding");
    expect(corpHtml).toContain("FriendshipPrivateDm");
    expect(corpHtml).toContain("LovePrivateDm");
    expect(corpHtml).toContain("ApprovedAdultCoordinationOutcome");
    expect(corpHtml).toContain("f.mau > 60000");
    expect(corpHtml).not.toContain("f.mau >= 60000");
    expect(corpHtml).not.toContain("state.flywheel.mau >= 60000");

    // State mode selector (Live Demo | Empty State | Error/Fault State)
    expect(corpHtml).toContain('data-proto-id="corp-state-mode"');
    expect(corpHtml).toContain("Empty State");
    expect(corpHtml).toContain("Error/Fault State");

    // Zero forbidden Web3/crypto UI terms
    for (const forbiddenTerm of [
      "WY DUNA",
      "Wyoming DUNA",
      "W.S. 17-32-101",
      "Futarchy",
      "DePIN",
      "slop.cash",
      "Akash",
      "Prime Intellect",
      "Crypto-Shred",
    ]) {
      expect(corpHtml, `corporation.html must not contain forbidden Web3 term "${forbiddenTerm}"`).not.toContain(forbiddenTerm);
    }

    // Zero forbidden browser storage / history APIs (opaque-origin safety)
    for (const forbiddenApi of [
      "localStorage",
      "sessionStorage",
      "history.pushState",
      "history.replaceState",
    ]) {
      expect(corpHtml, `corporation.html must not use "${forbiddenApi}"`).not.toContain(forbiddenApi);
    }
  });
});
