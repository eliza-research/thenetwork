#!/usr/bin/env -S node --import=tsx

import { parseArgs } from "node:util";
import { RealClock } from "../../../packages/core/src/clock.ts";
import { isLoopbackHttpUrl } from "./compliance-runtime.ts";
import type { HiringRole } from "./crowdsourcing.ts";
import type { MarketingStore } from "./store.ts";

const MAX_GMAIL_SEND_STDIN_BYTES = 24 * 1024;

const VALID_HIRING_ROLES = new Set<HiringRole>([
  "street_fliering",
  "rentahuman_courier",
  "creator_video",
  "agency_booking",
  "event_activation",
]);

const VALID_STORE_COMMANDS = new Set<string>([
  "seed",
  "seed-nyc",
  "status",
  "llm-usage",
  "scan-devices",
  "tick",
  "hire-batch",
  "bd-list",
  "slop-cash-preview",
  "apollo-search",
  "apollo-enrich",
  "intake-audit",
  "serve",
]);

function parseIntFlag(
  raw: string | undefined,
  flagName: string,
  opts?: { min?: number; max?: number },
): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    throw new Error(`${flagName} must be an integer.`);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`${flagName} must be a safe integer.`);
  }
  if (opts?.min !== undefined && parsed < opts.min) {
    throw new Error(`${flagName} must be at least ${opts.min}.`);
  }
  if (opts?.max !== undefined && parsed > opts.max) {
    throw new Error(`${flagName} must be at most ${opts.max}.`);
  }
  return parsed;
}

function parsePositiveIntFlag(
  raw: string | undefined,
  flagName: string,
  opts?: { max?: number },
): number | undefined {
  return parseIntFlag(raw, flagName, { min: 1, max: opts?.max });
}

function parseDayIsoFlag(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    throw new Error("--day must be a valid YYYY-MM-DD calendar date.");
  }
  const parsedMs = Date.parse(`${trimmed}T00:00:00.000Z`);
  if (!Number.isFinite(parsedMs) || new Date(parsedMs).toISOString().slice(0, 10) !== trimmed) {
    throw new Error("--day must be a valid YYYY-MM-DD calendar date.");
  }
  return trimmed;
}

async function readBoundedGmailSendStdin(input: NodeJS.ReadStream): Promise<Record<string, unknown>> {
  const chunks: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of input) {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.from(chunk as Uint8Array);
    length += buffer.length;
    if (length > MAX_GMAIL_SEND_STDIN_BYTES) {
      throw new Error("gmail-send stdin JSON exceeds 24 KiB.");
    }
    chunks.push(buffer);
  }
  let rawText: string;
  try {
    rawText = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)).trim();
  } catch {
    throw new Error("gmail-send stdin must contain valid UTF-8 JSON.");
  }
  if (!rawText) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error("gmail-send stdin must contain valid UTF-8 JSON.");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("gmail-send stdin must be a JSON object.");
  }
  return parsed as Record<string, unknown>;
}

interface ParsedCli {
  command: string;
  positionals: string[];
  json: boolean;
  quick: boolean;
  help: boolean;
  vipBd: boolean;
  expectedEmail: boolean;
  probe: boolean;
  dryRun: boolean;
  emulate: boolean;
  city?: string;
  db?: string;
  seed?: string;
  days?: string;
  limit?: string;
  campaign?: string;
  agent?: string;
  day?: string;
  role?: string;
  budget?: string;
  neighborhood?: string;
  licence?: string;
  name?: string;
  archetype?: string;
  hook?: string;
  task?: string;
  port?: string;
  host?: string;
  platform?: string;
  text?: string;
  email?: string;
  domain?: string;
  linkedin?: string;
  account?: string;
  to?: string;
  subject?: string;
  query?: string;
  driver?: string;
  cdpUrl?: string;
  mode?: string;
  attachments: string[];
}

function parseCliArgs(rawArgv: string[]): ParsedCli {
  const argv = rawArgv[0] === "--" ? rawArgv.slice(1) : rawArgv;
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      help: { type: "boolean", short: "h", default: false },
      json: { type: "boolean", default: false },
      quick: { type: "boolean", default: false },
      "vip-bd": { type: "boolean", default: false },
      "expected-email": { type: "boolean", default: false },
      probe: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      emulate: { type: "boolean", default: false },
      city: { type: "string", short: "c" },
      db: { type: "string" },
      seed: { type: "string" },
      days: { type: "string" },
      limit: { type: "string" },
      campaign: { type: "string" },
      agent: { type: "string" },
      day: { type: "string" },
      role: { type: "string" },
      budget: { type: "string" },
      neighborhood: { type: "string" },
      licence: { type: "string" },
      name: { type: "string" },
      archetype: { type: "string" },
      hook: { type: "string" },
      task: { type: "string" },
      port: { type: "string" },
      host: { type: "string" },
      platform: { type: "string" },
      text: { type: "string" },
      email: { type: "string" },
      domain: { type: "string" },
      linkedin: { type: "string" },
      account: { type: "string" },
      to: { type: "string" },
      subject: { type: "string" },
      query: { type: "string" },
      driver: { type: "string" },
      "cdp-url": { type: "string" },
      mode: { type: "string" },
      attachment: { type: "string", multiple: true },
    },
  });

  return {
    command: positionals[0] ?? "status",
    positionals: positionals.slice(1),
    json: values.json === true,
    quick: values.quick === true,
    help: values.help === true,
    vipBd: values["vip-bd"] === true,
    expectedEmail: values["expected-email"] === true,
    probe: values.probe === true,
    dryRun: values["dry-run"] === true,
    emulate: values.emulate === true,
    city: values.city,
    db: values.db,
    seed: values.seed,
    days: values.days,
    limit: values.limit,
    campaign: values.campaign,
    agent: values.agent,
    day: values.day,
    role: values.role,
    budget: values.budget,
    neighborhood: values.neighborhood,
    licence: values.licence,
    name: values.name,
    archetype: values.archetype,
    hook: values.hook,
    task: values.task,
    port: values.port,
    host: values.host,
    platform: values.platform,
    text: values.text,
    email: values.email,
    domain: values.domain,
    linkedin: values.linkedin,
    account: values.account,
    to: values.to,
    subject: values.subject,
    query: values.query,
    driver: values.driver,
    cdpUrl: values["cdp-url"],
    mode: values.mode,
    attachments: Array.isArray(values.attachment) ? values.attachment : [],
  };
}

async function openStore(
  dbUrl: string | undefined,
  clock: RealClock,
  opts?: { emulate?: boolean },
): Promise<{ store: MarketingStore; mode: "postgres" | "memory" }> {
  const [{ MemoryMarketingStore, PgMarketingStore }, { isDeployedEnvironment }] = await Promise.all([
    import("./store.ts"),
    import("./compliance-runtime.ts"),
  ]);
  const emulateActive = Boolean(opts?.emulate && !isDeployedEnvironment(process.env));
  if (dbUrl && dbUrl.trim().length > 0) {
    const verifiedFiatDestinations = emulateActive
      ? (await import("./server.ts")).createEmulatedFiatDestinations()
      : undefined;
    const store = new PgMarketingStore(dbUrl.trim(), { clock, verifiedFiatDestinations });
    await store.migrate();
    return { store, mode: "postgres" };
  }
  return { store: new MemoryMarketingStore({ clock }), mode: "memory" };
}

function printUsage(): void {
  console.log(
    [
      "Usage: pnpm run marketing:cli -- <command> [options]",
      "",
      "Offline commands (zero Postgres connection):",
      "  cities              List registered global CityPacks, stages, and platform status",
      "  desire-lanes        List all Universal Desire Lanes, apps, and air-gap groups",
      "  sim                 Run offline deterministic multi-city marketing simulation (--quick --seed 1 --days 30)",
      "  doctor              Run offline environment, safety-wall, and configuration diagnostics",
      "  bandit              Run Thompson-Sampling Bandit rebalance preview (--city nyc --seed s1)",
      "  video-lint          Lint starter short-form video scripts (--city nyc)",
      "  vip-invite          Generate & validate a <75-word VIP salon invite (--name ... --archetype ... --city nyc)",
      "  playbook-lint       Lint a draft against one of the 10 platform playbooks (--platform reddit --text ...)",
      "",
      "Local browser commands (Primary Email Rail — gmail_local):",
      "  gmail-status       Inspect local Gmail Chrome/CDP readiness, warmup cap & allowlist (--probe --driver <browser_use|playwright_cdp> --cdp-url <url> --json)",
      "  gmail-draft        Open one compliance-checked email draft for review (--expected-email --driver <...> --cdp-url <...>, JSON on stdin)",
      "  gmail-send         Send or draft one compliance-checked email locally via Gmail (--to ... --subject ... --text ... --mode <draft|send> --driver <...> --cdp-url <...>)",
      "  gmail-poll         Poll local Gmail inbox & mailer-daemon bounces for replies/STOP/underage signals (--limit 25 --driver <...> --cdp-url <...>)",
      "",
      "Store / runtime commands:",
      "  apollo-search       Run 0-credit Apollo people search (--city nyc --archetype startup_founder --limit 10)",
      "  apollo-enrich       Enrich a single work-email VIP contact via Apollo (--name ... --domain ... --linkedin ...)",
      "  intake-audit        List out-of-network intake candidates and quality scores (--city nyc)",
      "  seed                Seed any registered CityPack (--city nyc|sf|la|chicago|miami|austin|london)",
      "  seed-nyc            Alias for `seed --city nyc`",
      "  discover            Run Tier-1 $0 open-web multi-city discovery (--city nyc --limit 10 [--vip-bd])",
      "  status              Show campaign overview, budget burn, agents, devices, adapters & slop.cash status",
      "  llm-usage           Show daily LLM token/cost consumption, Dafny cap status, and recent trajectories",
      "  scan-devices        Probe USB-attached Android & iPhone devices on this MacBook",
      "  tick                Run one autonomous agent orchestration tick (--campaign <id>)",
      "  hire-batch          Generate a compliant Tier-4 hiring packet (--role ... --city nyc --budget 25000)",
      "  bd-list             List BD venue and event-host deals (--city nyc)",
      "  slop-cash-preview   Preview disabled slop.cash hook schema without settling (--task <id>)",
      "  serve               Start the local HTTP Command Center & REST API (--port 4949 --host 127.0.0.1)",
      "",
      "Global options:",
      "  --json              Emit machine-readable JSON output",
      "  --city, -c <code>   City code (nyc, sf, la, chicago, miami, austin, london)",
      "  --db <url>          Postgres connection string (defaults to NETWORK_DATABASE_URL, else in-memory)",
      "  --help, -h          Show this help message",
    ].join("\n"),
  );
}

async function runOfflineCommand(cli: ParsedCli, clock: RealClock): Promise<boolean> {
  if (cli.command === "help" || cli.help) {
    printUsage();
    return true;
  }

  if (cli.command === "cities") {
    const { listCityPacks } = await import("./city-registry.ts");
    const packs = listCityPacks();
    const rows = packs.map((p) => ({
      code: p.code,
      label: p.label,
      country: p.country,
      currency: p.currency,
      stage: p.stage,
      platformActive: p.platformActive,
      laborClassification: p.legal.laborClassification,
      w2Required: p.legal.w2RequiredForStreetTeams,
      flierLicenceRequired: p.legal.flierLicenceRequired,
      corridors: p.corridors.length,
    }));
    if (cli.json) {
      console.log(JSON.stringify({ ok: true, count: rows.length, cities: rows }, null, 2));
    } else {
      for (const r of rows) {
        console.log(
          `${r.code.padEnd(8)} ${r.label.padEnd(18)} stage=${r.stage.padEnd(18)} platform=${r.platformActive ? "active" : "mkt_only"} labor=${r.laborClassification}`,
        );
      }
    }
    return true;
  }

  if (cli.command === "desire-lanes") {
    const { listDesireLanes } = await import("./desire-lanes.ts");
    const lanes = listDesireLanes();
    const rows = lanes.map((l) => ({
      id: l.id,
      label: l.label,
      launchStatus: l.launchStatus,
      defaultAppId: l.defaultAppId,
      airGapGroup: l.airGapGroup,
      minPaidMarketingAge: l.minPaidMarketingAge,
      outcomeMetric: l.outcomeMetric,
      humanPromise: l.humanPromise,
    }));
    if (cli.json) {
      console.log(JSON.stringify({ ok: true, count: rows.length, lanes: rows }, null, 2));
    } else {
      for (const l of rows) {
        console.log(
          `${String(l.id).padEnd(24)} app=${l.defaultAppId.padEnd(8)} status=${l.launchStatus.padEnd(17)} airgap=${l.airGapGroup}`,
        );
      }
    }
    return true;
  }

  if (cli.command === "sim") {
    const { runMarketingSim } = await import("./sim.ts");
    const parsedSeed = parseIntFlag(cli.seed, "--seed") ?? 1;
    const parsedDays = parsePositiveIntFlag(cli.days, "--days");
    const cities = cli.city
      ? cli.city
          .split(",")
          .map((c) => c.trim().toLowerCase())
          .filter(Boolean)
      : undefined;
    const summary = await runMarketingSim({
      seed: parsedSeed,
      days: parsedDays,
      cities,
      quick: cli.quick,
    });
    if (cli.json) {
      console.log(JSON.stringify({ ok: summary.allBlockingPass, summary }, null, 2));
    } else {
      console.log(
        `Marketing Sim (seed=${summary.seed}, days=${summary.days}, cities=${summary.cities.join("+")}, ${summary.elapsedMs}ms, digest=${summary.digest})`,
      );
      for (const g of summary.gates) {
        const tag = g.pass ? "PASS " : g.blocking ? "FAIL " : "track";
        console.log(`  ${tag} ${g.name}: ${g.detail}`);
      }
      console.log(
        `Result: ${summary.blockingPassed}/${summary.blockingTotal} blocking gates passed`,
      );
    }
    if (!summary.allBlockingPass) process.exitCode = 1;
    return true;
  }

  if (cli.command === "doctor") {
    const [{ listCityPacks }, { listDesireLanes }, { CANONICAL_MARKETING_AGENTS, resolveMarketingOpsBaseUrl }] =
      await Promise.all([
        import("./city-registry.ts"),
        import("./desire-lanes.ts"),
        import("./constants.ts"),
      ]);
    const env = process.env;
    const report = {
      ok: true,
      nodeVersion: process.version,
      databaseConfigured: Boolean(env.NETWORK_DATABASE_URL?.trim() || env.DATABASE_URL?.trim()),
      opsBaseUrl: resolveMarketingOpsBaseUrl(env),
      safetyDefaults: {
        liveSendEnabled: env.MARKETING_LIVE_SEND === "1",
        liveBillingEnabled: env.MARKETING_LIVE_BILLING === "1",
        liveDeviceEnabled: env.MARKETING_LIVE_DEVICE === "1",
        liveAgentsEnabled: env.MARKETING_LIVE_AGENTS === "1",
        slopCashEnabled: env.MARKETING_SLOP_CASH_ENABLED === "1",
        leakLabelKeyConfigured: Boolean(env.LEAK_LABEL_KEY?.trim()),
      },
      llmProviders: {
        surplusKeyConfigured: Boolean(env.SURPLUS_API_KEY?.trim()),
        openaiKeyConfigured: Boolean(env.OPENAI_API_KEY?.trim()),
      },
      registry: {
        citiesCount: listCityPacks().length,
        desireLanesCount: listDesireLanes().length,
        canonicalAgentsCount: CANONICAL_MARKETING_AGENTS.length,
      },
    };
    if (cli.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`Marketing Doctor (Node ${report.nodeVersion})`);
      console.log(`  opsBaseUrl:      ${report.opsBaseUrl}`);
      console.log(`  database:        ${report.databaseConfigured ? "configured" : "in-memory (offline)"}`);
      console.log(`  slopCashEnabled: ${report.safetyDefaults.slopCashEnabled}`);
      console.log(`  liveSend/Bill:   send=${report.safetyDefaults.liveSendEnabled} billing=${report.safetyDefaults.liveBillingEnabled}`);
      console.log(
        `  registry:        ${report.registry.citiesCount} cities, ${report.registry.desireLanesCount} desire lanes, ${report.registry.canonicalAgentsCount} agents`,
      );
    }
    return true;
  }

  if (cli.command === "bandit") {
    const [{ computeBanditAllocations, createDefaultCityBanditArms }, { requireCityPack }] =
      await Promise.all([import("./bandit.ts"), import("./city-registry.ts")]);
    const pack = requireCityPack(cli.city ?? "nyc");
    const nowIso = new Date(clock.now()).toISOString();
    const seed = cli.seed ?? `${pack.code}-cli-1`;
    const campaignId = `camp-${pack.code}-preview`;
    const arms = createDefaultCityBanditArms(campaignId, pack.code, nowIso);
    const rebalance = computeBanditAllocations({
      campaignId,
      arms,
      availableCents: pack.budgetDefaults.monthlyBudgetCents,
      seed,
      nowIso,
      riskDial: "balanced",
      billingArmed: true,
    });
    console.log(JSON.stringify({ mode: "offline", city: pack.code, rebalance }, null, 2));
    return true;
  }

  if (cli.command === "video-lint") {
    const [{ buildStarterScriptsForCity, lintVideoScript }, { requireCityPack }] =
      await Promise.all([import("./video-factory.ts"), import("./city-registry.ts")]);
    const pack = requireCityPack(cli.city ?? "nyc");
    const scripts = buildStarterScriptsForCity(pack.code);
    const results = scripts.map((script) => ({
      id: script.id,
      personaId: script.personaId,
      appId: script.appId,
      title: script.title,
      lint: lintVideoScript(script),
    }));
    const failed = results.filter((r) => !r.lint.pass);
    console.log(
      JSON.stringify(
        {
          mode: "offline",
          city: pack.code,
          total: results.length,
          passed: results.length - failed.length,
          results,
        },
        null,
        2,
      ),
    );
    if (failed.length > 0) process.exitCode = 1;
    return true;
  }

  if (cli.command === "vip-invite") {
    const [{ VipDiscoveryEngine }, { requireCityPack }] = await Promise.all([
      import("./vip-engine.ts"),
      import("./city-registry.ts"),
    ]);
    const pack = requireCityPack(cli.city ?? "nyc");
    const vipEngine = new VipDiscoveryEngine({ clock });
    const invite = vipEngine.buildAndValidateVipInvite({
      firstName: cli.name ?? "Maya",
      archetypeSlug: cli.archetype ?? "oss_maintainer",
      city: pack.code,
      neighborhood: cli.neighborhood ?? pack.corridors[0]?.neighborhood ?? pack.label,
      proofOfWork1Line: cli.hook ?? "your open-source distributed systems benchmarks",
      senderName: "The Operator",
    });
    console.log(JSON.stringify({ mode: "offline", city: pack.code, invite }, null, 2));
    if (!invite.valid) process.exitCode = 1;
    return true;
  }

  if (cli.command === "playbook-lint") {
    const [{ evaluateReportRisk, getPlatformPlaybook }, { parseCanonicalPlatform }] = await Promise.all([
      import("./platform-playbooks.ts"),
      import("./validation.ts"),
    ]);
    const platform = parseCanonicalPlatform(cli.platform ?? "reddit", "platform");
    const text = cli.text ?? "Saw your note on the Brooklyn run club — happy to introduce you to two regulars if helpful.";
    const risk = evaluateReportRisk({
      platform,
      text,
      hasRecipientSpecificReference: true,
      isFirstTouch: true,
    });
    const playbook = getPlatformPlaybook(platform);
    console.log(JSON.stringify({ mode: "offline", platform, category: playbook.category, risk }, null, 2));
    if (!risk.pass) process.exitCode = 1;
    return true;
  }

  if (cli.command === "discover" || cli.command === "discover-nyc") {
    const [{ discoverCityLeads }, { requireCityPack }] = await Promise.all([
      import("./discovery.ts"),
      import("./city-registry.ts"),
    ]);
    const pack = requireCityPack(cli.city ?? "nyc");
    const limit = parsePositiveIntFlag(cli.limit, "--limit", { max: 500 }) ?? 10;
    const result = await discoverCityLeads({
      clock,
      city: pack.code,
      limitPerSource: limit,
      includeVipBdSources: cli.vipBd,
    });
    console.log(JSON.stringify({ mode: "offline", ...result }, null, 2));
    return true;
  }

  return false;
}

async function main(): Promise<void> {
  const cli = parseCliArgs(process.argv.slice(2));
  const clock = new RealClock();

  if (await runOfflineCommand(cli, clock)) {
    return;
  }

  const validateLoopbackCdpEndpoint = (raw: string, sourceLabel: string): string => {
    const trimmed = raw.trim();
    const parsedCdp = trimmed ? URL.parse(trimmed) : null;
    if (
      !parsedCdp ||
      !isLoopbackHttpUrl(parsedCdp.href) ||
      parsedCdp.username ||
      parsedCdp.password ||
      parsedCdp.search ||
      parsedCdp.hash
    ) {
      throw new Error(`${sourceLabel} must be a loopback HTTP URL without credentials, query, or fragment.`);
    }
    return trimmed;
  };

  const gmailEnvForCli = (): Record<string, string | undefined> => {
    const driver = cli.driver?.trim().toLowerCase();
    if (cli.driver !== undefined && !driver) {
      throw new Error("--driver must be browser_use or playwright_cdp.");
    }
    if (driver && driver !== "browser_use" && driver !== "playwright_cdp") {
      throw new Error("--driver must be browser_use or playwright_cdp.");
    }
    const envCdpRaw = process.env.MARKETING_GMAIL_CDP_URL?.trim();
    const effectiveCdpUrl =
      cli.cdpUrl !== undefined
        ? validateLoopbackCdpEndpoint(cli.cdpUrl, "--cdp-url / MARKETING_GMAIL_CDP_URL")
        : envCdpRaw
          ? validateLoopbackCdpEndpoint(envCdpRaw, "--cdp-url / MARKETING_GMAIL_CDP_URL")
          : undefined;
    return {
      ...process.env,
      MARKETING_GMAIL_CDP_URL: effectiveCdpUrl,
      ...(driver ? { MARKETING_GMAIL_DRIVER: driver } : {}),
    };
  };

  if (cli.command === "gmail-status") {
    const [{ GmailLocalAdapter }, { createNetworkCoreBridge }] = await Promise.all([
      import("./adapters/gmail-draft.ts"),
      import("./network-bridge.ts"),
    ]);
    const env = gmailEnvForCli();
    const dbFlag = cli.db ?? process.env.NETWORK_DATABASE_URL;
    const opened = dbFlag?.trim() ? await openStore(dbFlag, clock) : null;
    try {
      const bridge = opened ? createNetworkCoreBridge({ sql: opened.store.getSql(), clock, env }) : undefined;
      const adapter = new GmailLocalAdapter({
        env,
        clock,
        store: opened?.store,
        runtimeState: opened?.store,
        bridge,
        account: cli.account,
        cdpUrl: env["MARKETING_GMAIL_CDP_URL"],
      });
      await adapter.hydrateFromStore();
      const status = await adapter.getStatus({ probeBrowser: cli.probe });
      if (cli.json) {
        console.log(JSON.stringify(status, null, 2));
      } else {
        console.log(
          `Local Gmail (${status.driver}): configured=${status.configured} account=${status.account ?? "(unset)"} status=${status.status} sendEnabled=${status.sendEnabled} warmup=${status.sentToday}/${status.dailyCap} (day ${status.warmupDay})`,
        );
        if (status.setupHint) console.log(`  hint: ${status.setupHint}`);
      }
      if (!status.configured || status.needsTakeover) process.exitCode = 1;
    } finally {
      if (opened) await opened.store.close();
    }
    return;
  }

  if (cli.command === "gmail-draft") {
    if (!cli.expectedEmail || cli.positionals.length > 0) {
      throw new Error("Use gmail-draft --expected-email with a single message on stdin after confirming the recipient expects it.");
    }
    const [
      { GmailLocalAdapter, openGmailDraft, readGmailDraft },
      { createMarketingLeakGuard },
      { marketingLeakAllowlist },
      { createNetworkCoreBridge },
    ] = await Promise.all([
      import("./adapters/gmail-draft.ts"),
      import("./policy.ts"),
      import("./constants.ts"),
      import("./network-bridge.ts"),
    ]);
    const env = gmailEnvForCli();
    const draft = await readGmailDraft(process.stdin);
    const leakGuard = createMarketingLeakGuard(env, {
      allow: [...marketingLeakAllowlist([draft.account], env)],
    });
    const dbFlag = cli.db ?? process.env.NETWORK_DATABASE_URL;
    const opened = dbFlag?.trim() ? await openStore(dbFlag, clock) : null;
    try {
      const bridge = opened ? createNetworkCoreBridge({ sql: opened.store.getSql(), clock, env }) : undefined;
      const adapter = new GmailLocalAdapter({
        env,
        clock,
        store: opened?.store,
        runtimeState: opened?.store,
        bridge,
        account: draft.account,
        cdpUrl: env["MARKETING_GMAIL_CDP_URL"],
        attachmentRoot: env["MARKETING_GMAIL_ATTACHMENTS_ROOT"],
        requireAttachmentRoot: true,
        leakGuard,
      });
      await adapter.hydrateFromStore();
      const requestedMode = cli.mode?.trim().toLowerCase();
      if (requestedMode && requestedMode !== "draft" && requestedMode !== "send") {
        throw new Error("--mode must be draft or send.");
      }
      const useAdapterDirect =
        env["MARKETING_GMAIL_DRIVER"] === "playwright_cdp" ||
        Boolean(env["MARKETING_GMAIL_CDP_URL"]) ||
        requestedMode === "send" ||
        cli.attachments.length > 0;
      if (useAdapterDirect) {
        const res = await adapter.dispatch({
          account: draft.account,
          to: draft.to,
          subject: draft.subject,
          text: draft.text,
          mode: requestedMode === "send" ? "send" : "draft",
          attachments: cli.attachments,
          isCommercial: false,
          forceDryRun: cli.dryRun,
        });
        if (!res.ok) throw new Error(res.reason);
        console.log(cli.json ? JSON.stringify(res, null, 2) : res.reason);
      } else {
        const precheck = await adapter.dispatch({
          account: draft.account,
          to: draft.to,
          subject: draft.subject,
          text: draft.text,
          mode: "draft",
          isCommercial: false,
          forceDryRun: true,
        });
        if (!precheck.ok) {
          throw new Error(precheck.reason);
        }
        await openGmailDraft(draft);
        console.log(cli.json ? JSON.stringify({ ok: true, status: "open_for_review" }) : "Gmail draft is open for review.");
      }
    } finally {
      if (opened) await opened.store.close();
    }
    return;
  }

  if (cli.command === "gmail-send") {
    const [
      { GmailLocalAdapter },
      { createMarketingLeakGuard },
      { marketingLeakAllowlist },
      { createNetworkCoreBridge },
    ] = await Promise.all([
      import("./adapters/gmail-draft.ts"),
      import("./policy.ts"),
      import("./constants.ts"),
      import("./network-bridge.ts"),
    ]);
    const env = gmailEnvForCli();
    const hasCompleteCliMessageFlags =
      cli.to !== undefined && cli.subject !== undefined && cli.text !== undefined;
    const payload: Record<string, unknown> =
      !process.stdin.isTTY && !hasCompleteCliMessageFlags
        ? await readBoundedGmailSendStdin(process.stdin)
        : {
            account: cli.account,
            to: cli.to,
            subject: cli.subject,
            text: cli.text,
          };
    if (payload["isCommercial"] !== undefined && typeof payload["isCommercial"] !== "boolean") {
      throw new Error("isCommercial must be a boolean.");
    }
    if (payload["isCommercial"] === false && !cli.expectedEmail) {
      throw new Error("Non-commercial gmail-send requires --expected-email confirmation.");
    }
    if (payload["isCold"] !== undefined && typeof payload["isCold"] !== "boolean") {
      throw new Error("isCold must be a boolean.");
    }
    if (
      payload["attachments"] !== undefined &&
      (!Array.isArray(payload["attachments"]) ||
        !payload["attachments"].every((v): v is string => typeof v === "string" && v.trim().length > 0))
    ) {
      throw new Error("attachments must be an array of non-empty file paths.");
    }
    const requestedMode = (cli.mode ?? (typeof payload["mode"] === "string" ? payload["mode"] : undefined))
      ?.trim()
      .toLowerCase();
    if (requestedMode && requestedMode !== "draft" && requestedMode !== "send") {
      throw new Error("--mode must be draft or send.");
    }
    const resolvedMode: "draft" | "send" =
      requestedMode === "draft" || cli.dryRun ? "draft" : "send";
    const dbFlag = cli.db ?? process.env.NETWORK_DATABASE_URL;
    const opened = dbFlag?.trim() ? await openStore(dbFlag, clock) : null;
    try {
      const strField = (key: string, fallback?: string): string =>
        typeof payload[key] === "string" ? payload[key] : (fallback ?? "");
      const accountVal = typeof payload["account"] === "string" ? payload["account"] : cli.account;
      const leakGuard = createMarketingLeakGuard(env, {
        allow: [...marketingLeakAllowlist(accountVal ? [accountVal] : [], env)],
      });
      const bridge = opened ? createNetworkCoreBridge({ sql: opened.store.getSql(), clock, env }) : undefined;
      const adapter = new GmailLocalAdapter({
        env,
        clock,
        store: opened?.store,
        runtimeState: opened?.store,
        bridge,
        account: accountVal,
        cdpUrl: env["MARKETING_GMAIL_CDP_URL"],
        attachmentRoot: env["MARKETING_GMAIL_ATTACHMENTS_ROOT"],
        requireAttachmentRoot: true,
        leakGuard,
      });
      await adapter.hydrateFromStore();
      const payloadAttachments = Array.isArray(payload["attachments"])
        ? payload["attachments"].filter((v): v is string => typeof v === "string")
        : [];
      const attachments = [...payloadAttachments, ...cli.attachments];
      const result = await adapter.dispatch({
        account: accountVal,
        to: strField("to", cli.to),
        subject: strField("subject", cli.subject),
        text: strField("text", cli.text),
        mode: resolvedMode,
        attachments: attachments.length > 0 ? attachments : undefined,
        isCommercial: payload["isCommercial"] === false ? false : !cli.expectedEmail,
        isCold: payload["isCold"] === true,
        campaignId: typeof payload["campaignId"] === "string" ? payload["campaignId"] : cli.campaign,
        forceDryRun: cli.dryRun,
      });
      console.log(
        cli.json
          ? JSON.stringify(result, null, 2)
          : `${result.ok ? "OK" : "BLOCKED"} (${result.mode}/${result.status}): ${result.reason}`,
      );
      if (!result.ok) process.exitCode = 1;
    } finally {
      if (opened) await opened.store.close();
    }
    return;
  }

  if (cli.command === "gmail-poll") {
    const [{ GmailLocalAdapter }, { createNetworkCoreBridge }] = await Promise.all([
      import("./adapters/gmail-draft.ts"),
      import("./network-bridge.ts"),
    ]);
    const env = gmailEnvForCli();
    const limit = parsePositiveIntFlag(cli.limit, "--limit", { max: 50 }) ?? 25;
    const dbFlag = cli.db ?? process.env.NETWORK_DATABASE_URL;
    const opened = dbFlag?.trim() ? await openStore(dbFlag, clock) : null;
    try {
      const bridge = opened ? createNetworkCoreBridge({ sql: opened.store.getSql(), clock, env }) : undefined;
      const adapter = new GmailLocalAdapter({
        env,
        clock,
        store: opened?.store,
        runtimeState: opened?.store,
        bridge,
        account: cli.account,
        cdpUrl: env["MARKETING_GMAIL_CDP_URL"],
      });
      await adapter.hydrateFromStore();
      const result = await adapter.pollInbox({ query: cli.query, limit });
      console.log(
        cli.json
          ? JSON.stringify(result, null, 2)
          : `Gmail poll (${result.status}): scanned=${result.scanned} replies=${result.repliesCount} bounces=${result.bouncesCount} stops=${result.stopsCount} minors=${result.minorsCount}`,
      );
      if (!result.ok) process.exitCode = 1;
    } finally {
      if (opened) await opened.store.close();
    }
    return;
  }

  if (!VALID_STORE_COMMANDS.has(cli.command)) {
    throw new Error(`Unknown command: ${cli.command}`);
  }

  const llmUsageDayIso =
    cli.command === "llm-usage"
      ? (parseDayIsoFlag(cli.day) ?? new Date(clock.now()).toISOString().slice(0, 10))
      : undefined;
  const llmUsageLimit =
    cli.command === "llm-usage"
      ? (parsePositiveIntFlag(cli.limit, "--limit", { max: 200 }) ?? 20)
      : undefined;
  const hireRole: HiringRole | undefined =
    cli.command === "hire-batch"
      ? (() => {
          const rawRole = (cli.role ?? "street_fliering").trim();
          if (!VALID_HIRING_ROLES.has(rawRole as HiringRole)) {
            throw new Error(`--role must be one of: ${[...VALID_HIRING_ROLES].join(", ")}.`);
          }
          return rawRole as HiringRole;
        })()
      : undefined;
  const hireBudgetCents =
    cli.command === "hire-batch"
      ? (parsePositiveIntFlag(cli.budget, "--budget") ?? 25_000)
      : undefined;
  const apolloLimit =
    cli.command === "apollo-search"
      ? (parsePositiveIntFlag(cli.limit, "--limit", { max: 200 }) ?? 10)
      : undefined;
  const intakeLimit =
    cli.command === "intake-audit"
      ? (parsePositiveIntFlag(cli.limit, "--limit", { max: 500 }) ?? 50)
      : undefined;
  const envMarketingPort = process.env.MARKETING_PORT?.trim();
  const rawServePort = cli.port !== undefined ? cli.port : envMarketingPort || undefined;
  const servePort =
    cli.command === "serve"
      ? parseIntFlag(rawServePort, "--port", { min: 0, max: 65_535 })
      : undefined;

  const dbFlag = cli.db ?? process.env.NETWORK_DATABASE_URL;
  const { requireCityPack } = await import("./city-registry.ts");
  const cityPack = requireCityPack(cli.city ?? "nyc");
  const city = cityPack.code;

  const { store, mode } = await openStore(dbFlag, clock, {
    emulate: cli.emulate || process.env.MARKETING_EMULATE === "1",
  });

  try {
    if (cli.command === "seed" || cli.command === "seed-nyc") {
      const { seedCityLaunch } = await import("./city-launch-engine.ts");
      const targetCity = cli.command === "seed-nyc" ? "nyc" : city;
      const seeded = await seedCityLaunch(store, targetCity);
      console.log(JSON.stringify({ ok: true, mode, city: targetCity, seeded }, null, 2));
      return;
    }

    if (cli.command === "status") {
      const [{ seedCityLaunch }, { createPaidAdapterRegistry }, { SlopCashBridge }] =
        await Promise.all([
          import("./city-launch-engine.ts"),
          import("./adapters/paid.ts"),
          import("./slop-cash-bridge.ts"),
        ]);
      if ((await store.listCampaigns()).length === 0 && mode === "memory") {
        await seedCityLaunch(store, city);
      }
      const overview = await store.getOverview();
      const adapters = createPaidAdapterRegistry({ clock }).listStatus();
      const slopCash = new SlopCashBridge({ store, clock }).status();
      console.log(JSON.stringify({ mode, city, overview, adapters, slopCash }, null, 2));
      return;
    }

    if (cli.command === "llm-usage") {
      const [{ DEFAULT_DAILY_COST_CAP_MICROS, DEFAULT_DAILY_TOKEN_CAP }, { evaluateLlmBudget }] =
        await Promise.all([import("./agent-lifecycle.ts"), import("./policy.ts")]);
      const dayIso = llmUsageDayIso!;
      const limit = llmUsageLimit!;
      const [usage, trajectories] = await Promise.all([
        store.getDailyLlmUsage({
          dayIso,
          ...(cli.agent ? { agentId: cli.agent } : {}),
          ...(cli.campaign ? { campaignId: cli.campaign } : {}),
        }),
        store.listLlmTrajectories({
          ...(cli.agent ? { agentId: cli.agent } : {}),
          ...(cli.campaign ? { campaignId: cli.campaign } : {}),
          limit,
        }),
      ]);
      const budgetDecision = evaluateLlmBudget({
        tokensUsedToday: usage.totalTokens,
        estimatedTokens: 0,
        dailyTokenCap: DEFAULT_DAILY_TOKEN_CAP,
        costMicrosToday: usage.costMicros,
        estimatedCostMicros: 0,
        dailyCostCapMicros: DEFAULT_DAILY_COST_CAP_MICROS,
      });
      const payload = {
        mode,
        usage,
        caps: {
          dailyTokenCap: DEFAULT_DAILY_TOKEN_CAP,
          dailyCostCapMicros: DEFAULT_DAILY_COST_CAP_MICROS,
        },
        budgetDecision,
        trajectories,
      };
      if (cli.json) {
        console.log(JSON.stringify(payload, null, 2));
      } else {
        console.log(
          `LLM Usage (${usage.day}, ${mode}): calls=${usage.calls} cached=${usage.cachedCalls} tokens=${usage.totalTokens}/${DEFAULT_DAILY_TOKEN_CAP} cost=$${(usage.costMicros / 1_000_000).toFixed(4)}/$${(DEFAULT_DAILY_COST_CAP_MICROS / 1_000_000).toFixed(2)} allowed=${budgetDecision.allowed}`,
        );
      }
      return;
    }

    if (cli.command === "scan-devices") {
      const { DeviceBridge } = await import("./devices/bridge.ts");
      const bridge = new DeviceBridge({ clock });
      const [scan, diagnostics] = await Promise.all([
        bridge.scanConnectedDevices(),
        bridge.buildSetupDiagnostics(),
      ]);
      console.log(JSON.stringify({ mode, scan, diagnostics }, null, 2));
      return;
    }

    if (cli.command === "tick") {
      const [{ seedCityLaunch }, { AgentLifecycleManager }] = await Promise.all([
        import("./city-launch-engine.ts"),
        import("./agent-lifecycle.ts"),
      ]);
      if ((await store.listCampaigns()).length === 0 && mode === "memory") {
        await seedCityLaunch(store, city);
      }
      const campaigns = await store.listCampaigns({ status: "active" });
      const campaignId = cli.campaign ?? campaigns[0]?.id;
      if (!campaignId) throw new Error("No active campaign found; run `seed` first.");
      const manager = new AgentLifecycleManager({ store, clock });
      const tick = await manager.runAutopilotTick(campaignId);
      console.log(JSON.stringify({ mode, tick }, null, 2));
      return;
    }

    if (cli.command === "hire-batch") {
      const { CrowdsourcingEngine } = await import("./crowdsourcing.ts");
      const role = hireRole!;
      const budgetCents = hireBudgetCents!;
      const engine = new CrowdsourcingEngine({ store, clock });
      const packet = engine.buildHiringPacket(role, city, budgetCents, {
        neighborhood: cli.neighborhood ?? cityPack.corridors[0]?.neighborhood ?? cityPack.label,
        boroughLicenceRef: cli.licence,
      });
      console.log(JSON.stringify({ mode, packet }, null, 2));
      return;
    }

    if (cli.command === "bd-list") {
      const { seedCityLaunch } = await import("./city-launch-engine.ts");
      if ((await store.listCampaigns()).length === 0 && mode === "memory") {
        await seedCityLaunch(store, city);
      }
      const deals = await store.listBdDeals({ city });
      console.log(JSON.stringify({ mode, city, deals }, null, 2));
      return;
    }

    if (cli.command === "slop-cash-preview") {
      const [{ seedCityLaunch }, { SlopCashBridge }] = await Promise.all([
        import("./city-launch-engine.ts"),
        import("./slop-cash-bridge.ts"),
      ]);
      if ((await store.listCampaigns()).length === 0 && mode === "memory") {
        await seedCityLaunch(store, city);
      }
      const tasks = await store.listTasks();
      const taskId = cli.task ?? tasks[0]?.id;
      if (!taskId) {
        throw new Error("No tasks available to preview; run `seed` first.");
      }
      const task = await store.getTask(taskId);
      if (!task) throw new Error(`Task not found: ${taskId}`);
      const bridge = new SlopCashBridge({ store, clock, configEnabled: false });
      const preview = bridge.previewHook(task);
      console.log(JSON.stringify({ mode, status: bridge.status(), preview }, null, 2));
      return;
    }

    if (cli.command === "apollo-search") {
      const { createApolloEnrichmentAdapter } = await import("./adapters/apollo.ts");
      const apollo = createApolloEnrichmentAdapter({ store, clock });
      const res = await apollo.searchPeople({
        city,
        archetypeSlugs: cli.archetype ? [cli.archetype] : undefined,
        perPage: apolloLimit!,
      });
      console.log(JSON.stringify({ mode, ...res }, null, 2));
      return;
    }

    if (cli.command === "apollo-enrich") {
      const { createApolloEnrichmentAdapter } = await import("./adapters/apollo.ts");
      const apollo = createApolloEnrichmentAdapter({ store, clock });
      const parts = (cli.name ?? "Elena Vance").trim().split(/\s+/);
      const res = await apollo.enrichPerson({
        city,
        firstName: parts[0],
        lastName: parts.slice(1).join(" ") || undefined,
        domain: cli.domain,
        linkedinUrl: cli.linkedin,
        email: cli.email,
      });
      console.log(JSON.stringify({ mode, ...res }, null, 2));
      return;
    }

    if (cli.command === "intake-audit") {
      const candidates = await store.listIntakeCandidates({
        city: cli.city ? city : undefined,
        limit: intakeLimit!,
      });
      console.log(JSON.stringify({ mode, city: cli.city ? city : "all", count: candidates.length, candidates }, null, 2));
      return;
    }

    if (cli.command === "serve") {
      const [
        { seedCityLaunch },
        { DEFAULT_MARKETING_HOST, DEFAULT_MARKETING_PORT },
        { createMarketingServer, formatMarketingStartupBanner },
        { isDeployedEnvironment },
      ] = await Promise.all([
        import("./city-launch-engine.ts"),
        import("./constants.ts"),
        import("./server.ts"),
        import("./compliance-runtime.ts"),
      ]);
      const deployed = isDeployedEnvironment(process.env);
      const emulate = !deployed && (cli.emulate || process.env.MARKETING_EMULATE === "1");
      const seedEnv = emulate
        ? { ...process.env, MARKETING_ENV: process.env.MARKETING_ENV || "development", MARKETING_MOCK_LLM: "1" }
        : process.env;
      if ((await store.listCampaigns()).length === 0) {
        const seeded = await seedCityLaunch(store, city, { env: seedEnv });
        if (emulate && !seeded.campaign.billingArmed) {
          await store.setRiskDial(seeded.campaign.id, seeded.campaign.riskDial, true);
        }
      }
      const port = servePort ?? DEFAULT_MARKETING_PORT;
      const started = await createMarketingServer({
        store,
        clock,
        port,
        hostname: cli.host ?? DEFAULT_MARKETING_HOST,
        emulate,
      });
      console.log(
        formatMarketingStartupBanner(
          started.url,
          started.token,
          mode === "postgres" ? "postgres" : "in-memory",
          process.env,
        ),
      );
      if (started.mockBaseUrl) {
        console.log(`Emulated external services: ${started.mockBaseUrl}`);
      }
      await new Promise<void>((resolveDone) => {
        let done = false;
        const stop = async () => {
          if (done) return;
          done = true;
          await started.stop();
          resolveDone();
        };
        process.on("SIGINT", () => void stop());
        process.on("SIGTERM", () => void stop());
      });
      return;
    }

    throw new Error(`Unknown command: ${cli.command}`);
  } finally {
    await store.close();
  }
}

await main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
