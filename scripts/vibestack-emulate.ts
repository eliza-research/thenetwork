import path from "node:path";
import { pathToFileURL } from "node:url";
import { EMULATE_USAGE, runEmulateCommand, type EmulateCliIo } from "../tools/vibestack/vibestack/emulate/cli.ts";
import {
  auditExternalServices,
  computeContractHash,
  DEFAULT_MANIFEST_PATH,
  loadManifest,
  resolveManifestStatus,
  saveManifest,
  type AuditedExternalService,
  type ExternalServiceAudit,
  type ExternalServiceReference,
} from "../tools/vibestack/vibestack/emulate/registry.ts";
import { redactStringSecrets } from "../tools/vibestack/vibestack/emulate/verify.ts";

export const REPO_ROOT = path.resolve(import.meta.dirname, "..");

/** Production source directories scanned for outbound external API dependencies. */
export const PRODUCTION_SCAN_DIRS: readonly string[] = [
  "packages/blooio/src",
  "packages/capital/src",
  "packages/core/src",
  "packages/engine/src",
  "packages/mcp/src",
  "packages/network/src",
  "packages/network/service",
  "packages/notify/src",
  "packages/platform/src",
  "packages/ui/src",
  "apps/marketing/src",
  "apps/observatory/src",
  "apps/observatory/web",
  "apps/site/src",
  "deploy",
];

/** Source files containing static browse-link catalogs, generated prompt URLs, or simulator fixtures rather than outbound HTTP calls. */
const NON_API_CATALOG_FILES = new Set([
  "apps/marketing/src/city-registry.ts",
  "apps/marketing/src/sim.ts",
  "packages/core/src/exchange.ts",
  "packages/platform/src/external-recs/local-exchange.ts",
  "packages/platform/src/external-recs/simulated.ts",
]);

/** First-party domains, internal env prefixes, and static UI deep-link hosts that are not outbound external APIs. */
const IGNORED_SERVICES = new Set([
  "ntwrk",
  "slop",
  "peon",
  "friends",
  "pages",
  "ops",
  "railway",
  "photo-view",
  "marketing",
  "marketing-mock",
  "marketing-ops",
  "marketing-public",
  "default-marketing-ops",
  "chatgpt",
  "claude",
  "cursor",
  "grok",
  "perplexity",
  "resy",
  "opentable",
  "brooklynmuseum",
]);

/** Map fragmented URL/env/SDK slugs to canonical manifest `service` IDs. */
const SERVICE_ALIASES: Readonly<Record<string, string>> = {
  surplusintelligence: "surplus",
  "default-surplus": "surplus",
  "default-openai": "openai",
  cloudflare: "workers-ai",
  "cloudflare-ai": "workers-ai",
  "twilio-verify": "twilio",
  lu: "luma",
  "luma-api": "luma",
  "luma-web": "luma",
  "meetup-oauth": "meetup",
  "eventbrite-api": "eventbrite",
  "eventbrite-web": "eventbrite",
  eventbriteapi: "eventbrite",
  "www-eventbrite-co-uk": "eventbrite",
  "partiful-web": "partiful",
  "yelp-api": "yelp",
  "yelp-mcp": "yelp",
  "ats-greenhouse": "greenhouse",
  "ats-lever": "lever",
  "ats-ashby": "ashby",
  ashbyhq: "ashby",
  "adzuna-api": "adzuna",
  "adzuna-default": "adzuna",
  "taskrabbit-api": "taskrabbit",
  "taskrabbit-default": "taskrabbit",
  "thumbtack-api": "thumbtack",
  "thumbtack-default": "thumbtack",
  algolia: "hn-algolia",
  facebook: "meta-ads",
  google: "google-ads",
  "tiktok-ads": "tiktok",
  tiktokapis: "tiktok",
  "reddit-ads": "reddit",
  "x-ads": "x",
  klingai: "kling",
  "4over": "fourover",
  "marketing-gmail": "gmail-web",
  cityofnewyork: "public-events",
  ny: "public-events",
  sfgov: "public-events",
  lacity: "public-events",
  cityofchicago: "public-events",
  austintexas: "public-events",
  miamidade: "public-events",
  "municipal-opendata": "public-events",
  nycgovparks: "public-events",
  aws: "r2",
  eliza: "eliza-cloud",
  postmark: "email",
  sendgrid: "email",
  openstreetmap: "osm-tiles",
  daily: "work-comms",
  "work-email": "work-comms",
  "video-meeting": "work-comms",
  "telemetry-sink": "telemetry",
};

const TEST_FILE_RE = /(?:^|\/)(?:__tests__|tests?)\/|\.(?:test|spec)\.[mc]?[tj]sx?$/i;

function normalizePosix(file: string): string {
  return file.replaceAll("\\", "/").replace(/^\.\//, "");
}

function shouldIgnoreReference(ref: ExternalServiceReference): boolean {
  const file = normalizePosix(ref.file);
  if (TEST_FILE_RE.test(file)) return true;
  if (file.startsWith("packages/core/src/generated/")) return true;
  if (file.startsWith("packages/mock-services/") || file.startsWith("packages/sim/")) return true;
  if (NON_API_CATALOG_FILES.has(file)) return true;
  if (file === "packages/platform/src/external-recs/career.ts" && ref.service === "ycombinator" && ref.kind === "url") {
    return true;
  }
  if (IGNORED_SERVICES.has(ref.service)) return true;
  return false;
}

function canonicalizeService(ref: ExternalServiceReference): string {
  if (ref.kind === "url") {
    const lower = ref.value.toLowerCase();
    if (lower.includes("challenges.cloudflare.com")) return "turnstile";
    if (lower.includes("api.cloudflare.com")) return "workers-ai";
    if (lower.includes("mail.google.com")) return "gmail-web";
    if (lower.includes("places.googleapis.com")) return "google-places";
    if (lower.includes("googleads.googleapis.com")) return "google-ads";
    if (lower.includes("graph.facebook.com")) return "meta-ads";
    if (lower.includes("business-api.tiktok.com") || lower.includes("open.tiktokapis.com")) return "tiktok";
    if (lower.includes("ads-api.reddit.com") || lower.includes("oauth.reddit.com") || lower.includes("reddit.com")) return "reddit";
    if (lower.includes("ads-api.x.com") || lower.includes("api.x.com") || lower.includes("api.twitter.com")) return "x";
    if (lower.includes("cloudflareaccess.com")) return "cf-access";
    if (lower.includes("r2.cloudflarestorage.com")) return "r2";
    if (lower.includes("openstreetmap.org")) return "osm-tiles";
    if (lower.includes("api.daily.co")) return "work-comms";
  }
  return SERVICE_ALIASES[ref.service] ?? ref.service;
}

export interface ThenetworkAuditOptions {
  readonly manifestPath?: string;
  readonly scanDirs?: readonly string[];
}

/**
 * Audit outbound external services across `thenetwork` production code using upstream
 * `vibestack/emulate` scanner, filtering non-API UI/catalog false positives and collapsing
 * multi-slug aliases to canonical `emulators/manifest.json` services.
 */
export function auditThenetworkExternalServices(
  root = REPO_ROOT,
  options?: ThenetworkAuditOptions,
): ExternalServiceAudit {
  const resolvedRoot = path.resolve(root);
  const manifestPath = options?.manifestPath ?? DEFAULT_MANIFEST_PATH;
  const scanDirs = options?.scanDirs ?? PRODUCTION_SCAN_DIRS;

  const rawAudit = auditExternalServices(resolvedRoot, { manifestPath, scanDirs });
  const byService = new Map<string, ExternalServiceReference[]>();

  for (const svc of rawAudit.services) {
    for (const ref of svc.references) {
      if (shouldIgnoreReference(ref)) continue;
      const canonical = canonicalizeService(ref);
      if (IGNORED_SERVICES.has(canonical)) continue;
      const normalizedRef: ExternalServiceReference = { ...ref, service: canonical };
      const list = byService.get(canonical) ?? [];
      if (
        !list.some(
          (item) =>
            item.kind === normalizedRef.kind &&
            item.value === normalizedRef.value &&
            item.file === normalizedRef.file &&
            item.line === normalizedRef.line,
        )
      ) {
        list.push(normalizedRef);
        byService.set(canonical, list);
      }
    }
  }

  const manifestByService = new Map(rawAudit.manifest.entries.map((entry) => [entry.service, entry]));
  const services: AuditedExternalService[] = [];
  for (const service of [...byService.keys()].sort()) {
    const references = byService.get(service)!;
    const manifestEntry =
      manifestByService.get(service) ??
      rawAudit.manifest.entries.find(
        (entry) =>
          Boolean(entry.baseUrlEnv) &&
          references.some((ref) => ref.kind === "env" && ref.value === entry.baseUrlEnv),
      );
    services.push({
      service,
      covered: manifestEntry !== undefined,
      ...(manifestEntry ? { manifestEntry } : {}),
      references,
    });
  }

  const covered = services.filter((s) => s.covered);
  const uncovered = services.filter((s) => !s.covered);

  return {
    ok: uncovered.length === 0,
    root: resolvedRoot,
    scannedFiles: rawAudit.scannedFiles,
    manifest: rawAudit.manifest,
    services,
    covered,
    uncovered,
  };
}

/** Recompute `contractHash` for every entry in `emulators/manifest.json` from current files on disk. */
export function refreshManifestHashes(root = REPO_ROOT, manifestPath = DEFAULT_MANIFEST_PATH): number {
  const manifest = loadManifest(root, manifestPath);
  const updatedEntries = manifest.entries.map((entry) => ({
    ...entry,
    contractHash: computeContractHash(root, entry.files),
  }));
  saveManifest(root, { ...manifest, version: 1, entries: updatedEntries }, manifestPath);
  return updatedEntries.length;
}

function extractManifestFlag(args: readonly string[]): string {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--manifest" && args[i + 1]) return args[i + 1]!;
    if (arg.startsWith("--manifest=")) return arg.slice("--manifest=".length);
  }
  return DEFAULT_MANIFEST_PATH;
}

export async function runThenetworkEmulateCli(
  args: readonly string[],
  root = REPO_ROOT,
  io?: EmulateCliIo,
): Promise<number> {
  const out = io?.stdout ?? ((line: string) => console.log(line));
  const err = io?.stderr ?? ((line: string) => console.error(line));
  const cleanedArgs = args[0] === "--" ? args.slice(1) : args;
  const [subcommand, ...rest] = cleanedArgs;

  if (!subcommand || subcommand === "--help" || subcommand === "-h" || subcommand === "help") {
    out(
      `${EMULATE_USAGE}\n\nAdditional repo command:\n  refresh-hashes [--manifest <path>]\n      Recompute contractHash for every entry in emulators/manifest.json from disk.`,
    );
    return 0;
  }

  const wantsJson = rest.includes("--json");
  const manifestPath = extractManifestFlag(rest);

  try {
    if (subcommand === "audit") {
      if (rest.includes("--help") || rest.includes("-h")) {
        out(EMULATE_USAGE);
        return 0;
      }
      const audit = auditThenetworkExternalServices(root, { manifestPath });
      if (wantsJson) {
        out(JSON.stringify(audit, null, 2));
      } else {
        out(`External service audit (${audit.scannedFiles} src files scanned):`);
        if (audit.services.length === 0) {
          out("  No external services detected.");
        }
        for (const svc of audit.covered) {
          const status = svc.manifestEntry?.effectiveStatus ?? "unknown";
          out(`  ✓ ${svc.service} (${status}, ${svc.references.length} ref${svc.references.length === 1 ? "" : "s"})`);
        }
        for (const svc of audit.uncovered) {
          const first = svc.references[0];
          const where = first ? ` — e.g. ${first.file}:${first.line} (${first.kind}: ${first.value})` : "";
          out(`  ✗ ${svc.service} (uncovered${where})`);
        }
        if (audit.uncovered.length > 0) {
          out(`\n${audit.uncovered.length} uncovered external service(s). Register emulators in ${manifestPath}.`);
        }
      }
      return audit.ok ? 0 : 1;
    }

    if (subcommand === "refresh-hashes") {
      const count = refreshManifestHashes(root, manifestPath);
      const status = resolveManifestStatus(root, loadManifest(root, manifestPath), manifestPath);
      if (wantsJson) {
        out(JSON.stringify({ ok: true, updated: count, summary: status.summary }, null, 2));
      } else {
        out(`✓ Refreshed contractHash for ${count} emulator entries in ${manifestPath} (stale: ${status.summary.stale})`);
      }
      return 0;
    }

    return await runEmulateCommand(cleanedArgs, root, io);
  } catch (error) {
    const message = redactStringSecrets(error instanceof Error ? error.message : String(error));
    if (wantsJson) out(JSON.stringify({ ok: false, error: message }));
    else err(message);
    return 1;
  }
}

const invokedHref = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : "";
if (invokedHref === import.meta.url) {
  const code = await runThenetworkEmulateCli(process.argv.slice(2), REPO_ROOT);
  process.exitCode = code;
}
