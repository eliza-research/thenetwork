import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { EMULATE_USAGE as usage, runEmulateCommand, type EmulateCliIo } from "../../../.vibestack/packages/vibestack/src/emulate/cli.ts";
import {
  auditExternalServices,
  computeContractHash,
  loadManifest,
  resolveManifestStatus,
  saveManifest,
  type AuditedExternalService,
  type EmulatorEntry,
  type ExternalServiceAudit,
  type ExternalServiceReference,
} from "../../../.vibestack/packages/vibestack/src/emulate/registry.ts";
import { redactStringSecrets } from "../../../.vibestack/packages/vibestack/src/emulate/verify.ts";

const EMULATION_DIR = "packages/test/emulation";
export const EMULATOR_MANIFEST = `${EMULATION_DIR}/emulators/manifest.json`;
const EMULATE_USAGE = usage.replaceAll("emulators/manifest.json", EMULATOR_MANIFEST);
export const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");

export const PRODUCTION_SCAN_DIRS: readonly string[] = [
  "packages/blooio/src",
  "packages/core/src",
  "packages/engine/src",
  "packages/mcp/src",
  "packages/network/src",
  "packages/network/service",
  "packages/notify/src",
  "packages/platform/src",
  "packages/ui/src",
  "apps/observatory/src",
  "apps/observatory/web",
  "apps/site/src",
  "apps/backend",
  "apps/backup",
  "apps/site/deploy",
  "packages/deploy",
];

/** Source files containing static browse-link catalogs, generated prompt URLs, or simulator fixtures rather than outbound HTTP calls. */
const NON_API_CATALOG_FILES = new Set([
  "packages/core/src/exchange.ts",
  "packages/platform/src/external-recs/local-exchange.ts",
  "packages/platform/src/external-recs/simulated.ts",
]);

const IGNORED_SERVICES = new Set([
  "backend",
  "ntwrk",
  "slop",
  "peon",
  "friends",
  "pages",
  "railway",
  "photo-view",
  "chatgpt",
  "claude",
  "cursor",
  "grok",
  "perplexity",
  "resy",
  "opentable",
  "brooklynmuseum",
  "astral",
]);

/** Map fragmented URL/env/SDK slugs to canonical manifest `service` IDs. */
const SERVICE_ALIASES: Readonly<Record<string, string>> = {
  surplusintelligence: "surplus",
  "default-surplus": "surplus",
  "default-openai": "openai",
  "cerebras": "openai",
  "default-cerebras": "openai",
  "llm-self-hosted": "openai",
  "self-hosted-llm": "openai",
  cloudflare: "workers-ai",
  "cloudflare-ai": "workers-ai",
  "twilio-verify": "twilio",
  lu: "luma",
  "luma-api": "luma",
  "luma-web": "luma",
  "meetup-oauth": "meetup",
  "meetup-graphql": "meetup",
  "rentahuman-mcp": "rentahuman",
  "rentahuman-api": "rentahuman",
  "eventbrite-api": "eventbrite",
  "eventbrite-web": "eventbrite",
  eventbriteapi: "eventbrite",
  "www-eventbrite-co-uk": "eventbrite",
  "partiful-web": "partiful",
  "upwork-api": "upwork",
  contra: "upwork",
  "yc-api": "ycombinator",
  yc: "ycombinator",
  workatastartup: "ycombinator",
  "github-api": "github",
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
  "backup-r2": "r2",
  "trajectory-r2": "r2",
  eliza: "eliza-cloud",
  postmark: "email",
  sendgrid: "email",
  "observatory-cf-access": "cf-access",
  "observatory-tile": "openstreetmap",
  openstreetmap: "openstreetmap",
  "osm-tiles": "openstreetmap",
  "tile-openstreetmap": "openstreetmap",
  "telemetry-sink": "webhooks-sink",
  telemetry: "webhooks-sink",
  alert: "webhooks-sink",
  ops: "webhooks-sink",
  backup: "webhooks-sink",
  "public-events": "public-events",
  "turnstile-verify": "turnstile",
  "turnstile-script": "turnstile",
  whatsapp: "channels",
  telegram: "channels",
  daily: "work-comms",
  "work-email": "work-comms",
  "video-meeting": "work-comms",
  runwayml: "runway",
  "runway-api": "runway",
  "heygen-api": "heygen",
  "stripe-identity": "stripe",
};

const EXTENDED_ENV_RE =
  /\b([A-Z][A-Z0-9_]{1,40}_(?:CERTS_URL|WEBHOOK_URL|HEARTBEAT_URL|ENDPOINT|MCP_URL|GRAPHQL_URL|FEED_URL|ATTRIBUTION_URL|WDA_URL|ADB_MOCK_URL))\b/g;

const SKIP_WALK_DIRS = new Set(["node_modules", "dist", "gen", ".git", ".cache", ".spec-cache", ".studio", "coverage", "emulators", "test", "tests", "__tests__"]);
const SOURCE_EXT_RE = /\.(?:[mc]?ts|tsx|[mc]?jsx?|vibex?)$/;

function walkFilesForExtendedEnv(root: string, relDir: string, out: string[]): void {
  const fullDir = path.resolve(root, relDir);
  if (!fs.existsSync(fullDir)) return;
  for (const entry of fs.readdirSync(fullDir, { withFileTypes: true })) {
    if (SKIP_WALK_DIRS.has(entry.name)) continue;
    const childRel = normalizePosix(path.posix.join(normalizePosix(relDir), entry.name));
    if (entry.isDirectory()) {
      walkFilesForExtendedEnv(root, childRel, out);
    } else if (entry.isFile() && SOURCE_EXT_RE.test(entry.name) && !entry.name.endsWith(".d.ts") && !TEST_FILE_RE.test(childRel)) {
      out.push(childRel);
    }
  }
}

function inferServiceFromExtendedEnv(envName: string): string {
  if (envName.endsWith("_WDA_URL")) return "wda";
  if (envName.endsWith("_ADB_MOCK_URL")) return "devices";
  const stripped = envName.replace(
    /_(?:CERTS_URL|WEBHOOK_URL|HEARTBEAT_URL|ENDPOINT|MCP_URL|GRAPHQL_URL|FEED_URL|ATTRIBUTION_URL)$/,
    "",
  );
  return stripped.toLowerCase().replaceAll("_", "-").replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
}

function scanExtendedEnvReferences(root: string, scanDirs: readonly string[]): ExternalServiceReference[] {
  const files: string[] = [];
  for (const dir of scanDirs) walkFilesForExtendedEnv(root, dir, files);
  const refs: ExternalServiceReference[] = [];
  for (const relFile of files) {
    const content = fs.readFileSync(path.join(root, relFile), "utf8");
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      const trimmed = line.trim();
      if (trimmed.startsWith("//") || trimmed.startsWith("*")) continue;
      EXTENDED_ENV_RE.lastIndex = 0;
      for (const match of line.matchAll(EXTENDED_ENV_RE)) {
        const envName = match[1]!;
        if (envName.startsWith("USE_")) continue;
        const service = inferServiceFromExtendedEnv(envName);
        if (!service || service === "app" || service === "vite" || service === "public" || service === "node") continue;
        refs.push({ kind: "env", service, value: envName, file: relFile, line: i + 1 });
      }
    }
  }
  return refs;
}

const TEST_FILE_RE = /(?:^|\/)(?:__tests__|tests?)\/|\.(?:test|spec)\.[mc]?[tj]sx?$/i;

function normalizePosix(file: string): string {
  return file.replaceAll("\\", "/").replace(/^\.\//, "");
}

function shouldIgnoreReference(ref: ExternalServiceReference): boolean {
  const file = normalizePosix(ref.file);
  if (TEST_FILE_RE.test(file)) return true;
  if (file.startsWith("packages/core/src/generated/")) return true;
  if (file.startsWith("packages/sim/")) return true;
  if (NON_API_CATALOG_FILES.has(file)) return true;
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
    if (lower.includes("openstreetmap.org")) return "openstreetmap";
    if (lower.includes("api.daily.co")) return "work-comms";
    if (lower.includes("upwork.com") || lower.includes("contra.com")) return "upwork";
    if (lower.includes("ycombinator.com") || lower.includes("workatastartup.com")) return "ycombinator";
  }
  return SERVICE_ALIASES[ref.service] ?? ref.service;
}

export interface ThenetworkAuditOptions {
  readonly manifestPath?: string;
  readonly scanDirs?: readonly string[];
}

export interface ManifestEntryExtras {
  readonly aliases?: readonly string[];
  readonly baseUrlEnvs?: readonly string[];
}

/**
 * Read optional `aliases` and `baseUrlEnvs` arrays from raw `emulators/manifest.json` entries.
 * Upstream Vibestack v0.7.0 stripped these fields from `EmulatorEntry`, so the Network reads
 * and preserves them directly around `loadManifest` / `saveManifest`.
 */
export function readManifestEntryExtras(
  root = REPO_ROOT,
  manifestPath = EMULATOR_MANIFEST,
): Map<string, ManifestEntryExtras> {
  const fullPath = path.resolve(root, manifestPath);
  const extras = new Map<string, ManifestEntryExtras>();
  if (!fs.existsSync(fullPath)) return extras;
  const raw = JSON.parse(fs.readFileSync(fullPath, "utf8")) as { entries?: unknown };
  if (!Array.isArray(raw.entries)) return extras;
  for (const item of raw.entries) {
    if (typeof item !== "object" || item === null) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.service !== "string") continue;
    const aliases = Array.isArray(rec.aliases) ? rec.aliases.filter((v): v is string => typeof v === "string") : undefined;
    const baseUrlEnvs = Array.isArray(rec.baseUrlEnvs) ? rec.baseUrlEnvs.filter((v): v is string => typeof v === "string") : undefined;
    if ((aliases && aliases.length > 0) || (baseUrlEnvs && baseUrlEnvs.length > 0)) {
      extras.set(rec.service, {
        ...(aliases && aliases.length > 0 ? { aliases } : {}),
        ...(baseUrlEnvs && baseUrlEnvs.length > 0 ? { baseUrlEnvs } : {}),
      });
    }
  }
  return extras;
}

/**
 * Audit outbound external services across `thenetwork` production code using upstream
 * `vibestack/emulate` scanner, filtering non-API UI/catalog false positives and collapsing
 * multi-slug aliases to canonical `packages/test/emulation/emulators/manifest.json` services.
 */
export function auditThenetworkExternalServices(
  root = REPO_ROOT,
  options?: ThenetworkAuditOptions,
): ExternalServiceAudit {
  const resolvedRoot = path.resolve(root);
  const manifestPath = options?.manifestPath ?? EMULATOR_MANIFEST;
  const scanDirs = options?.scanDirs ?? PRODUCTION_SCAN_DIRS;

  const rawAudit = auditExternalServices(resolvedRoot, { manifestPath, scanDirs });
  const extendedRefs = scanExtendedEnvReferences(resolvedRoot, scanDirs);
  const byService = new Map<string, ExternalServiceReference[]>();

  const ingestRef = (ref: ExternalServiceReference): void => {
    if (shouldIgnoreReference(ref)) return;
    const canonical = canonicalizeService(ref);
    if (IGNORED_SERVICES.has(canonical)) return;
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
  };

  for (const svc of rawAudit.services) {
    for (const ref of svc.references) ingestRef(ref);
  }
  for (const ref of extendedRefs) ingestRef(ref);

  const manifestByService = new Map(rawAudit.manifest.entries.map((entry) => [entry.service, entry]));
  const entryExtras = readManifestEntryExtras(resolvedRoot, manifestPath);
  const services: AuditedExternalService[] = [];
  for (const service of [...byService.keys()].sort()) {
    const references = byService.get(service)!;
    const manifestEntry =
      manifestByService.get(service) ??
      rawAudit.manifest.entries.find((entry) => {
        const extra = entryExtras.get(entry.service);
        return (
          Boolean(extra?.aliases?.includes(service)) ||
          (Boolean(entry.baseUrlEnv) &&
            references.some((ref) => ref.kind === "env" && ref.value === entry.baseUrlEnv)) ||
          Boolean(
            extra?.baseUrlEnvs?.some((envVar) =>
              references.some((ref) => ref.kind === "env" && ref.value === envVar),
            ),
          )
        );
      });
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
    httpClients: rawAudit.httpClients,
    warnings: rawAudit.warnings,
  };
}

/**
 * How `refreshManifestHashes` treats `status: "verified"` entries whose tracked files changed
 * since the stored `contractHash` was stamped:
 * - `"refuse"` (default): throw `VerifiedHashDriftError` and write nothing.
 * - `"downgrade"`: restamp the hash, set `status: "unverified"`, and clear `verifiedAt` + `verifiedEndpoints`.
 * - `"allow"`: restamp the hash and keep `status: "verified"` (explicit operator override only).
 */
export type VerifiedRefreshPolicy = "refuse" | "downgrade" | "allow";

export interface RefreshManifestHashesOptions {
  readonly verified?: VerifiedRefreshPolicy;
}

export interface RefreshManifestHashesResult {
  /** Total entries in the manifest. */
  readonly total: number;
  /** Services whose `contractHash` changed. */
  readonly changed: readonly string[];
  /** `verified` services whose `contractHash` changed (drifted since verification). */
  readonly verifiedChanged: readonly string[];
  /** Services downgraded from `verified` to `unverified` by this refresh. */
  readonly downgraded: readonly string[];
}

/** Thrown when a refresh would silently restamp `verified` entries whose files changed. */
export class VerifiedHashDriftError extends Error {
  readonly services: readonly string[];
  constructor(services: readonly string[], manifestPath: string) {
    super(
      `refusing to restamp contractHash for ${services.length} verified emulator entr${services.length === 1 ? "y" : "ies"} ` +
        `in ${manifestPath} whose files changed since verification: ${services.join(", ")}. ` +
        "Re-run `emulate verify` against captures to re-verify, pass --downgrade-verified to mark them unverified, " +
        "or pass --allow-verified to keep the verified status without re-verification.",
    );
    this.name = "VerifiedHashDriftError";
    this.services = services;
  }
}

/**
 * Recompute `contractHash` for every entry in `packages/test/emulation/emulators/manifest.json` from current files on disk.
 * Entries stamped `verified` are guarded: see `VerifiedRefreshPolicy`. Nothing is written when the refresh is refused.
 */
export function refreshManifestHashes(
  root = REPO_ROOT,
  manifestPath = EMULATOR_MANIFEST,
  options: RefreshManifestHashesOptions = {},
): RefreshManifestHashesResult {
  const policy = options.verified === undefined ? "refuse" : options.verified;
  if (policy !== "refuse" && policy !== "downgrade" && policy !== "allow") {
    throw new Error(
      `invalid verified refresh policy ${JSON.stringify(policy)}; expected "refuse", "downgrade", or "allow"`,
    );
  }
  const manifest = loadManifest(root, manifestPath);
  const changed: string[] = [];
  const verifiedChanged: string[] = [];
  const downgraded: string[] = [];
  const updatedEntries = manifest.entries.map((entry): EmulatorEntry => {
    const contractHash = computeContractHash(root, entry.files);
    if (contractHash === entry.contractHash) return entry;
    changed.push(entry.service);
    if (entry.status !== "verified") return { ...entry, contractHash };
    verifiedChanged.push(entry.service);
    if (policy !== "downgrade") return { ...entry, contractHash };
    downgraded.push(entry.service);
    const { verifiedAt: _verifiedAt, verifiedEndpoints: _verifiedEndpoints, ...rest } = entry;
    return { ...rest, status: "unverified", contractHash };
  });
  if (policy === "refuse" && verifiedChanged.length > 0) {
    throw new VerifiedHashDriftError(verifiedChanged, manifestPath);
  }
  const fullPath = path.resolve(root, manifestPath);
  if (fs.existsSync(fullPath)) {
    // Patch entries in-place so Network-specific manifest metadata (`envVars`, `aliases`,
    // `baseUrlEnvs`, `ignoredServices`, `ignoredFiles`) stripped by upstream v0.7.0 `saveManifest`
    // is preserved intact.
    const raw = JSON.parse(fs.readFileSync(fullPath, "utf8")) as { entries?: Array<Record<string, unknown>> };
    const byService = new Map(updatedEntries.map((entry) => [entry.service, entry]));
    if (Array.isArray(raw.entries)) {
      const patched = {
        ...raw,
        entries: raw.entries.map((item) => {
          const service = typeof item.service === "string" ? item.service : undefined;
          const next = service ? byService.get(service) : undefined;
          if (!next) return item;
          const out: Record<string, unknown> = { ...item, status: next.status, contractHash: next.contractHash };
          if (next.verifiedAt === undefined) delete out.verifiedAt;
          if (next.verifiedEndpoints === undefined) delete out.verifiedEndpoints;
          return out;
        }),
      };
      fs.writeFileSync(fullPath, `${JSON.stringify(patched, null, 2)}\n`, "utf8");
    } else {
      saveManifest(root, { ...manifest, version: 1, entries: updatedEntries }, manifestPath);
    }
  } else {
    saveManifest(root, { ...manifest, version: 1, entries: updatedEntries }, manifestPath);
  }
  return { total: updatedEntries.length, changed, verifiedChanged, downgraded };
}

function extractManifestFlag(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--manifest" && args[i + 1]) return args[i + 1]!;
    if (arg.startsWith("--manifest=")) return arg.slice("--manifest=".length);
  }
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
      `${EMULATE_USAGE}\n\nAdditional repo command:\n  refresh-hashes [--downgrade-verified | --allow-verified] [--manifest <path>] [--json]\n      Recompute contractHash for every entry in packages/test/emulation/emulators/manifest.json from disk.\n      Refuses (exit 1, nothing written) when a verified entry's files changed since verification.\n      --downgrade-verified  restamp and mark those entries unverified (clears verifiedAt + verifiedEndpoints).\n      --allow-verified      restamp and keep verified status without re-verification (explicit override).`,
    );
    return 0;
  }

  const wantsJson = rest.includes("--json");
  const requestedManifest = extractManifestFlag(rest);
  const manifestPath = requestedManifest ?? EMULATOR_MANIFEST;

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
      const allowVerified = rest.includes("--allow-verified");
      const downgradeVerified = rest.includes("--downgrade-verified");
      if (allowVerified && downgradeVerified) {
        throw new Error("refresh-hashes: --allow-verified and --downgrade-verified are mutually exclusive");
      }
      const result = refreshManifestHashes(root, manifestPath, {
        verified: downgradeVerified ? "downgrade" : allowVerified ? "allow" : "refuse",
      });
      const status = resolveManifestStatus(root, loadManifest(root, manifestPath), manifestPath);
      if (wantsJson) {
        out(
          JSON.stringify(
            {
              ok: true,
              updated: result.total,
              changed: result.changed,
              verifiedChanged: result.verifiedChanged,
              downgraded: result.downgraded,
              summary: status.summary,
            },
            null,
            2,
          ),
        );
      } else {
        out(
          `✓ Refreshed contractHash for ${result.total} emulator entries in ${manifestPath} ` +
            `(changed: ${result.changed.length}, stale: ${status.summary.stale})`,
        );
        if (result.downgraded.length > 0) {
          out(`  downgraded verified -> unverified: ${result.downgraded.join(", ")}`);
        } else if (result.verifiedChanged.length > 0) {
          out(`  warning: kept verified status without re-verification (--allow-verified): ${result.verifiedChanged.join(", ")}`);
        }
      }
      return 0;
    }

    // Vibestack writes a default capture under emulators/ relative to its working root.
    // Preserve repository-relative paths for explicit --out and --manifest arguments.
    if (subcommand === "capture" && !rest.some(arg => arg === "--out" || arg.startsWith("--out="))) {
      // The printed path must also work as --capture from the repository root.
      const write = io?.stdout ?? ((chunk: string) => process.stdout.write(chunk));
      return await runEmulateCommand(cleanedArgs, path.join(root, EMULATION_DIR), {
        ...io,
        stdout: chunk => write(chunk.replace("emulators/captures/", `${EMULATION_DIR}/emulators/captures/`)),
      });
    }
    const argsWithManifest = requestedManifest === undefined
      ? [...cleanedArgs, "--manifest", manifestPath]
      : cleanedArgs;
    return await runEmulateCommand(argsWithManifest, root, io);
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
