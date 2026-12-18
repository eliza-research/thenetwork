#!/usr/bin/env -S node --import=tsx
// The CLI and its one-tick check use the same local stack and outbound network guard.
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { SimClock } from "../../core/src/index.ts";
import { TwinExternalLeakError } from "@vibestack/thenetwork";
import {
  bootEmulateStack,
  EMULATE_DEFAULT_PORTS,
  EMULATE_DEFAULT_TICK_MS,
  EMULATE_DEFAULT_TIME_SCALE,
  parseEmulatePort,
} from "./emulate-stack.ts";

export interface EmulateDevSmokeResult {
  readonly ok: boolean;
  readonly zeroEgressVerified: boolean;
  readonly worldEnabled: boolean;
  readonly totalPeople: number;
  readonly tickOk: boolean;
  readonly backendHealthStatus: number;
  readonly observatoryStateStatus: number;
}

export async function runEmulateSmoke(
  opts: Pick<EmulateDevCliConfig, "seed" | "timeScale" | "noWorld">,
): Promise<EmulateDevSmokeResult> {
  const stack = await bootEmulateStack({
    ephemeral: true,
    clock: new SimClock(Date.UTC(2026, 9, 5, 14, 0, 0)),
    seed: opts.seed,
    timeScale: opts.timeScale,
    withLivingWorld: !opts.noWorld,
    withSites: false,
  });
  try {
    // Verify strict zero-egress firewall blocks unmapped external internet hosts.
    let zeroEgressVerified = false;
    try {
      await fetch("https://unmapped-emulate-smoke.invalid/probe");
    } catch (err) {
      zeroEgressVerified = err instanceof TwinExternalLeakError;
    }

    const [healthRes, worldStatusRes, obsStateRes] = await Promise.all([
      fetch(`${stack.apiUrl}/healthz`),
      fetch(`${stack.mockUrl}/_mock/world/status`),
      fetch(`${stack.observatoryUrl}/api/state`, {
        headers: { authorization: `Bearer ${stack.tokens.observatory}` },
      }),
    ]);
    const worldStatus = (await worldStatusRes.json()) as { enabled?: boolean; totalPeople?: number };
    const tickRes = await fetch(`${stack.mockUrl}/_mock/world/tick`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ advanceMs: 60_000 }),
    });
    const tickJson = (await tickRes.json()) as { ok?: boolean };

    return {
      ok:
        zeroEgressVerified &&
        healthRes.status === 200 &&
        obsStateRes.status === 200 &&
        worldStatus.enabled === true &&
        (worldStatus.totalPeople ?? 0) >= 100 &&
        tickRes.status === 200 &&
        tickJson.ok === true,
      zeroEgressVerified,
      worldEnabled: worldStatus.enabled === true,
      totalPeople: worldStatus.totalPeople ?? 0,
      tickOk: tickRes.status === 200 && tickJson.ok === true,
      backendHealthStatus: healthRes.status,
      observatoryStateStatus: obsStateRes.status,
    };
  } finally {
    await stack.stop();
  }
}

export interface EmulateDevCliConfig {
  readonly smoke: boolean;
  readonly seed: number;
  readonly mockPort: number;
  readonly apiPort: number;
  readonly staffPort: number;
  readonly observatoryPort: number;
  readonly noSites: boolean;
  readonly noObservatory: boolean;
  readonly noWorld: boolean;
  readonly verbose: boolean;
  readonly tickMs: number;
  readonly timeScale: number;
  readonly help: boolean;
}

function parseEmulatePositiveInt(raw: string | undefined, fallback: number, label: string): number {
  const trimmed = raw?.trim();
  if (!trimmed) return fallback;
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid ${label} value: ${raw} (expected a positive integer)`);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid ${label} value: ${raw} (expected a positive integer)`);
  }
  return parsed;
}

export function parseEmulateDevCliArgs(
  rawArgs: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): EmulateDevCliConfig {
  const cliArgs = rawArgs[0] === "--" ? [...rawArgs.slice(1)] : [...rawArgs];
  const { values } = parseArgs({
    args: cliArgs,
    options: {
      smoke: { type: "boolean", default: false },
      seed: { type: "string", default: env.MOCK_SERVICES_SEED?.trim() || "1" },
      "mock-port": {
        type: "string",
        default: String(parseEmulatePort(env.MOCK_SERVICES_PORT, EMULATE_DEFAULT_PORTS.mock)),
      },
      "api-port": {
        type: "string",
        default: String(parseEmulatePort(env.PLATFORM_API_PORT, EMULATE_DEFAULT_PORTS.api)),
      },
      "staff-port": {
        type: "string",
        default: String(parseEmulatePort(env.NETWORK_SERVICE_PORT, EMULATE_DEFAULT_PORTS.staff)),
      },
      "observatory-port": {
        type: "string",
        default: String(parseEmulatePort(env.OBSERVATORY_PORT, EMULATE_DEFAULT_PORTS.observatory)),
      },
      "no-sites": { type: "boolean", default: false },
      "no-observatory": { type: "boolean", default: false },
      "no-world": { type: "boolean", default: false },
      verbose: { type: "boolean", default: false },
      "tick-ms": { type: "string", default: String(EMULATE_DEFAULT_TICK_MS) },
      "time-scale": { type: "string", default: String(EMULATE_DEFAULT_TIME_SCALE) },
      help: { type: "boolean", default: false },
    },
    allowPositionals: false,
  });

  const seed = parseEmulatePositiveInt(values.seed, 1, "seed");
  const tickMsRaw = parseEmulatePositiveInt(values["tick-ms"], EMULATE_DEFAULT_TICK_MS, "--tick-ms");
  const timeScaleRaw = parseEmulatePositiveInt(
    values["time-scale"],
    EMULATE_DEFAULT_TIME_SCALE,
    "--time-scale",
  );

  return {
    smoke: Boolean(values.smoke),
    seed,
    mockPort: parseEmulatePort(values["mock-port"], EMULATE_DEFAULT_PORTS.mock),
    apiPort: parseEmulatePort(values["api-port"], EMULATE_DEFAULT_PORTS.api),
    staffPort: parseEmulatePort(values["staff-port"], EMULATE_DEFAULT_PORTS.staff),
    observatoryPort: parseEmulatePort(values["observatory-port"], EMULATE_DEFAULT_PORTS.observatory),
    noSites: Boolean(values["no-sites"]),
    noObservatory: Boolean(values["no-observatory"]),
    noWorld: Boolean(values["no-world"]),
    verbose: Boolean(values.verbose),
    tickMs: Math.max(50, tickMsRaw),
    timeScale: Math.max(1, timeScaleRaw),
    help: Boolean(values.help),
  };
}

const isDirectEntry =
  typeof process !== "undefined" &&
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectEntry) {
  const cli = parseEmulateDevCliArgs(process.argv.slice(2), process.env);

  if (cli.help) {
    console.log(`Usage: pnpm run emulate:dev [options]  (alias: pnpm run dev:emulate)
  --smoke               Boot full stack, run 1 live LivingWorldEngine tick, verify 0 egress, shut down
  --seed N              Deterministic world seed (default: 1)
  --mock-port N         Shared MockServicesServer port (default: ${EMULATE_DEFAULT_PORTS.mock})
  --api-port N          Platform public API / MCP port (default: ${EMULATE_DEFAULT_PORTS.api})
  --staff-port N        Network Service staff API port (default: ${EMULATE_DEFAULT_PORTS.staff})
  --observatory-port N  Observatory port (default: ${EMULATE_DEFAULT_PORTS.observatory})
  --no-sites            Skip spawning the four local site servers
  --no-observatory      Skip the Observatory (interactive mode)
  --no-world            Disable the Living External World engine and world ticker (interactive mode)
  --verbose             Log every HTTP request (interactive mode)
  --tick-ms N           Realtime Living World tick interval in ms (default: ${EMULATE_DEFAULT_TICK_MS})
  --time-scale N        Simulated-ms per real-ms scale factor (default: ${EMULATE_DEFAULT_TIME_SCALE})
  --help                Show this help text`);
    process.exit(0);
  }

  if (cli.smoke) {
    const smokeResult = await runEmulateSmoke(cli);
    console.log(JSON.stringify(smokeResult, null, 2));
    process.exit(smokeResult.ok ? 0 : 1);
  }

  const stack = await bootEmulateStack({
    ephemeral: false,
    seed: cli.seed,
    mockPort: cli.mockPort,
    apiPort: cli.apiPort,
    staffPort: cli.staffPort,
    observatoryPort: cli.observatoryPort,
    withSites: !cli.noSites,
    withObservatory: !cli.noObservatory,
    withLivingWorld: !cli.noWorld,
    tickMs: cli.tickMs,
    timeScale: cli.timeScale,
    verbose: cli.verbose,
  });

  const siteLines = Object.values(stack.sites).map(
    (s) => `  ${s.domain.padEnd(13)} ${s.origin}   MCP: ${s.origin}/mcp`,
  );
  const worldSummary = stack.livingWorldEnabled
    ? `Living World ON (tick=${stack.tickMs}ms, scale=${stack.timeScale}x)`
    : "Living World OFF (--no-world)";
  console.log(
    [
      "",
      `dev:emulate is up (${worldSummary}, zero external egress, zero live API keys)`,
      `  mock services ${stack.mockUrl}  (citizens: /__control/citizens, living-world: /_mock/world/status, health: /_mock/health)`,
      `  platform API  ${stack.apiUrl}  (/api/*, /webhooks/*, /mcp, /oauth/*, /healthz)`,
      `  staff API     ${stack.staffUrl}  (Authorization: Bearer ${stack.tokens.admin})`,
      ...(stack.observatoryOpenUrl ? [`  observatory   ${stack.observatoryOpenUrl}`] : []),
      ...siteLines,
      "",
    ].join("\n"),
  );

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await stack.stop();
    } finally {
      process.exit(0);
    }
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}
