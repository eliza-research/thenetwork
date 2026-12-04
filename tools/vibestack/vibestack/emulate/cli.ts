import fs from "node:fs";
import path from "node:path";
import {
  auditExternalServices,
  computeContractHash,
  DEFAULT_MANIFEST_PATH,
  type EmulatorEntry,
  loadManifest,
  resolveManifestStatus,
  saveManifest,
  upsertManifestEntry,
} from "./registry.ts";
import {
  captureExchange,
  type CapturedExchange,
  redactStringSecrets,
  saveCapture,
  verifyEmulatorParity,
} from "./verify.ts";

/** Injectable I/O hooks for testing {@link runEmulateCommand} cleanly. */
export interface EmulateCliIo {
  readonly stdout?: (line: string) => void;
  readonly stderr?: (line: string) => void;
  readonly fetchImpl?: typeof fetch;
}

export const EMULATE_USAGE = `usage: vibestack emulate <command> [options]

Manage, audit, capture, and verify stateful external-service emulators.

Commands:
  audit [--manifest <path>] [--json]
      Scan src/ for external URLs, *_API_KEY/*_BASE_URL env vars, and external SDK imports;
      cross-reference against emulators/manifest.json.

  status [--strict-verified] [--manifest <path>] [--json]
      Show emulator verification status (verified, unverified, stale).
      Exits 0 by default (warnings on unverified/stale); exits 1 with --strict-verified.

  capture --service <name> --url <url> [--method GET] [--header K:V]... [--body JSON] [--out <file>] [--json]
      Perform an opt-in live HTTP request, strictly redact all secrets, and write a contract capture.

  verify --service <name> --capture <file> --emulator-url <url> [--path <path>] [--method <m>] [--header K:V]... [--body JSON] [--allow-extra-keys] [--manifest <path>] [--json]
      Compare a local emulator response against a redacted real-API capture; stamps verified + contractHash on pass.`;

interface ParsedFlags {
  readonly positionals: string[];
  readonly booleans: Set<string>;
  readonly values: Map<string, string[]>;
}

const VALUE_FLAGS = new Set([
  "service",
  "url",
  "method",
  "header",
  "body",
  "out",
  "capture",
  "emulator-url",
  "path",
  "manifest",
  "ignore-key",
]);

function parseFlags(args: readonly string[]): ParsedFlags {
  const positionals: string[] = [];
  const booleans = new Set<string>();
  const values = new Map<string, string[]>();

  const pushValue = (key: string, val: string): void => {
    const list = values.get(key) ?? [];
    list.push(val);
    values.set(key, list);
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const stripped = arg.slice(2);
      const eq = stripped.indexOf("=");
      if (eq >= 0) {
        const key = stripped.slice(0, eq);
        const val = stripped.slice(eq + 1);
        pushValue(key, val);
      } else if (VALUE_FLAGS.has(stripped)) {
        const next = args[i + 1];
        if (next === undefined) throw new Error(`--${stripped} requires a value`);
        pushValue(stripped, next);
        i += 1;
      } else {
        booleans.add(stripped);
      }
      continue;
    }
    if (arg === "-h") {
      booleans.add("help");
      continue;
    }
    positionals.push(arg);
  }
  return { positionals, booleans, values };
}

function getFlag(parsed: ParsedFlags, name: string): string | undefined {
  const list = parsed.values.get(name);
  return list && list.length > 0 ? list[list.length - 1] : undefined;
}

function getAllFlags(parsed: ParsedFlags, name: string): readonly string[] {
  return parsed.values.get(name) ?? [];
}

function parseHeaderFlags(rawHeaders: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of rawHeaders) {
    const colon = raw.indexOf(":");
    if (colon <= 0) throw new Error('Invalid --header flag: expected "Key: Value"');
    const key = raw.slice(0, colon).trim();
    const val = raw.slice(colon + 1).trim();
    if (!key) throw new Error("Invalid --header flag: header name cannot be empty");
    out[key] = val;
  }
  return out;
}

function parseBodyFlag(raw: string | undefined): unknown {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  if (trimmed.startsWith("{") || trimmed.startsWith("[") || trimmed === "null" || trimmed === "true" || trimmed === "false") {
    try {
      return JSON.parse(trimmed) as unknown;
    } catch {
      return raw;
    }
  }
  return raw;
}

function sanitizeFilenameSegment(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "root";
}

function defaultCaptureFile(service: string, method: string, rawUrl: string): string {
  let pathSlug: string;
  try {
    const parsed = new URL(rawUrl);
    pathSlug = sanitizeFilenameSegment(parsed.pathname);
  } catch {
    pathSlug = "endpoint";
  }
  return path.posix.join("emulators", "captures", sanitizeFilenameSegment(service), `${method.toLowerCase()}-${pathSlug}.json`);
}

function resolveEmulatorTarget(
  emulatorUrl: string,
  explicitPath: string | undefined,
  captureUrl: string,
): { readonly origin: string; readonly requestPath: string } {
  const parsedEmu = new URL(emulatorUrl);
  const origin = parsedEmu.origin;
  if (explicitPath) {
    return { origin, requestPath: explicitPath.startsWith("/") ? explicitPath : `/${explicitPath}` };
  }
  if (parsedEmu.pathname && parsedEmu.pathname !== "/") {
    return { origin, requestPath: `${parsedEmu.pathname}${parsedEmu.search}` };
  }
  try {
    const parsedCapture = new URL(captureUrl);
    return { origin, requestPath: `${parsedCapture.pathname}${parsedCapture.search}` };
  } catch {
    return { origin, requestPath: "/" };
  }
}

function envNameForService(service: string): string {
  return `${service.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_BASE_URL`;
}

/** Run `vibestack emulate <audit|status|capture|verify>` and return a process exit code. */
export async function runEmulateCommand(
  args: readonly string[],
  root: string,
  io?: EmulateCliIo,
): Promise<number> {
  const out = io?.stdout ?? ((line: string) => console.log(line));
  const err = io?.stderr ?? ((line: string) => console.error(line));
  const resolvedRoot = path.resolve(root);
  const [subcommand, ...rest] = args;

  if (!subcommand || subcommand === "--help" || subcommand === "-h" || subcommand === "help") {
    out(EMULATE_USAGE);
    return 0;
  }

  const fail = (error: unknown, json: boolean): number => {
    const message = redactStringSecrets(error instanceof Error ? error.message : String(error));
    if (json) out(JSON.stringify({ ok: false, error: message }));
    else err(message);
    return 1;
  };
  const wantsJson = rest.includes("--json");

  let parsed: ParsedFlags;
  try {
    parsed = parseFlags(rest);
  } catch (error) {
    return fail(error, wantsJson);
  }

  if (parsed.booleans.has("help")) {
    out(EMULATE_USAGE);
    return 0;
  }

  const json = parsed.booleans.has("json");
  const manifestPath = getFlag(parsed, "manifest") ?? DEFAULT_MANIFEST_PATH;

  try {
    if (subcommand === "audit") {
      const audit = auditExternalServices(resolvedRoot, { manifestPath });
      if (json) {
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

    if (subcommand === "status") {
      const strictVerified = parsed.booleans.has("strict-verified");
      const manifest = loadManifest(resolvedRoot, manifestPath);
      const status = resolveManifestStatus(resolvedRoot, manifest, manifestPath);
      const hasWarnings = status.summary.unverified > 0 || status.summary.stale > 0;
      const ok = !strictVerified || !hasWarnings;

      if (json) {
        out(
          JSON.stringify(
            {
              ok,
              strictVerified,
              ...status,
            },
            null,
            2,
          ),
        );
      } else {
        out(
          `Emulator status (${status.manifestPath}): ${status.summary.verified} verified, ` +
            `${status.summary.unverified} unverified, ${status.summary.stale} stale`,
        );
        if (status.entries.length === 0) {
          out("  No emulators registered.");
        }
        for (const entry of status.entries) {
          const badge = entry.effectiveStatus === "verified" ? "✓" : "!";
          const detail = entry.reason ? ` — ${entry.reason}` : entry.verifiedAt ? ` (verified ${entry.verifiedAt})` : "";
          out(`  ${badge} ${entry.service} [${entry.effectiveStatus}] (${entry.provider}, ${entry.kind})${detail}`);
        }
        if (hasWarnings) {
          out(
            `\nwarning: ${status.summary.unverified} unverified and ${status.summary.stale} stale emulator(s). ` +
              `Run \`vibestack emulate capture\` + \`vibestack emulate verify\` with local credentials to verify.`,
          );
        }
      }
      return ok ? 0 : 1;
    }

    if (subcommand === "capture") {
      const service = getFlag(parsed, "service");
      const url = getFlag(parsed, "url");
      if (!service) throw new Error("capture requires --service <name>");
      if (!url) throw new Error("capture requires --url <url>");
      const method = (getFlag(parsed, "method") ?? "GET").toUpperCase();
      const headers = parseHeaderFlags(getAllFlags(parsed, "header"));
      const body = parseBodyFlag(getFlag(parsed, "body"));
      const outRel = getFlag(parsed, "out") ?? defaultCaptureFile(service, method, url);
      const outAbs = path.resolve(resolvedRoot, outRel);

      const exchange = await captureExchange({
        method,
        url,
        headers,
        body,
        fetchImpl: io?.fetchImpl,
      });
      saveCapture(outAbs, exchange);

      const result = {
        ok: true,
        service,
        outFile: path.relative(resolvedRoot, outAbs).split(path.sep).join("/"),
        capturedAt: exchange.capturedAt,
        status: exchange.response.status,
        contentType: exchange.shape.contentType,
        shape: exchange.shape,
      };
      if (json) {
        out(JSON.stringify(result, null, 2));
      } else {
        out(`✓ Captured ${method} ${exchange.request.url} -> HTTP ${exchange.response.status} (${exchange.shape.contentType || "unknown"})`);
        out(`  wrote redacted contract capture to ${result.outFile}`);
      }
      return 0;
    }

    if (subcommand === "verify") {
      const service = getFlag(parsed, "service");
      const captureFlag = getFlag(parsed, "capture");
      const emulatorUrl = getFlag(parsed, "emulator-url");
      if (!service) throw new Error("verify requires --service <name>");
      if (!captureFlag) throw new Error("verify requires --capture <file>");
      if (!emulatorUrl) throw new Error("verify requires --emulator-url <url>");

      const captureAbs = path.resolve(resolvedRoot, captureFlag);
      if (!fs.existsSync(captureAbs)) {
        throw new Error(`Capture file not found: ${captureFlag}`);
      }
      const realCapture = JSON.parse(fs.readFileSync(captureAbs, "utf8")) as CapturedExchange;
      const { origin, requestPath } = resolveEmulatorTarget(
        emulatorUrl,
        getFlag(parsed, "path"),
        realCapture.request.url,
      );
      const method = (getFlag(parsed, "method") ?? realCapture.request.method ?? "GET").toUpperCase();
      const headers = parseHeaderFlags(getAllFlags(parsed, "header"));
      const body = parseBodyFlag(getFlag(parsed, "body"));
      const ignoreKeys = getAllFlags(parsed, "ignore-key");
      const allowExtraKeys = parsed.booleans.has("allow-extra-keys");

      const parity = await verifyEmulatorParity({
        realCapture,
        emulatorOrigin: origin,
        path: requestPath,
        method,
        headers,
        body,
        diffOptions: {
          allowExtraKeys,
          ...(ignoreKeys.length > 0 ? { ignoreKeys } : {}),
        },
        fetchImpl: io?.fetchImpl,
      });

      let stampedEntry: EmulatorEntry | undefined;
      if (parity.ok) {
        const manifest = loadManifest(resolvedRoot, manifestPath);
        const existing = manifest.entries.find((e) => e.service === service);
        const files = existing?.files ?? [];
        if (files.length === 0) {
          throw new Error(`Cannot stamp "${service}" as verified without registered emulator files in ${manifestPath}`);
        }
        const contractHash = computeContractHash(resolvedRoot, files);
        const endpointLabel = `${method} ${requestPath.split("?")[0]}`;
        const endpoints = [...new Set([...(existing?.verifiedEndpoints ?? []), endpointLabel])].sort();
        stampedEntry = {
          service,
          kind: existing?.kind ?? "http",
          provider: existing?.provider ?? "vibestack-custom",
          baseUrlEnv: existing?.baseUrlEnv ?? envNameForService(service),
          ...(existing?.baseUrlEnvs ? { baseUrlEnvs: existing.baseUrlEnvs } : {}),
          ...(existing?.envVars ? { envVars: existing.envVars } : {}),
          ...(existing?.aliases ? { aliases: existing.aliases } : {}),
          ...(existing?.docsUrl ? { docsUrl: existing.docsUrl } : {}),
          files,
          status: "verified",
          contractHash,
          verifiedAt: parity.verifiedAt,
          verifiedEndpoints: endpoints,
          ...(existing?.capturesDir
            ? { capturesDir: existing.capturesDir }
            : { capturesDir: path.relative(resolvedRoot, path.dirname(captureAbs)).split(path.sep).join("/") }),
          ...(existing?.notes ? { notes: existing.notes } : {}),
        };
        saveManifest(resolvedRoot, upsertManifestEntry(manifest, stampedEntry), manifestPath);
      }

      if (json) {
        out(
          JSON.stringify(
            {
              ok: parity.ok,
              service,
              emulatorUrl: parity.emulatorUrl,
              method: parity.method,
              verifiedAt: parity.verifiedAt,
              issues: parity.issues,
              ...(stampedEntry ? { manifestEntry: stampedEntry } : {}),
            },
            null,
            2,
          ),
        );
      } else if (parity.ok) {
        out(`✓ Verified ${service} (${method} ${requestPath}) against ${captureFlag}`);
        out(`  stamped verified in ${manifestPath} (contractHash: ${stampedEntry!.contractHash.slice(0, 12)}…)`);
      } else {
        out(`✗ Parity mismatch for ${service} (${method} ${requestPath}):`);
        for (const issue of parity.issues) {
          out(`  - ${issue.message}`);
        }
      }
      return parity.ok ? 0 : 1;
    }
  } catch (error) {
    return fail(error, json);
  }

  err(`unknown emulate command: ${subcommand}\n\n${EMULATE_USAGE}`);
  return 1;
}
