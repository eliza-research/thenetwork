import { createConnection } from "node:net";
import { BACKEND_HEALTH_CASE_ID } from "./backend-health-receipt.ts";
import { isAbsolute } from "node:path";
import { stagedCalendarTarget } from "./calendar.ts";
import { ACCOUNT_ERASURE_CASE_ID, CORE_SHARED_LINE_CASE_ID, FRIENDSHIP_SIGNED_PLAN_CASE, MATCHMAKER_ROUTING_CASE_ID, TEEN_POLICY_CASE_ID } from "./manifest.ts";
import { PUBLIC_PARKS_CASE_ID } from "./public-parks-receipt.ts";
import { SIGNED_VENUE_CASE_ID } from "./signed-venue-receipt.ts";
import { parseMarketingPersonaPostgresPort } from "./marketing-personas-contract.ts";
import {
  inspectSafetyStatus,
  isProductionDomainUrl,
  parseBudgetConfig,
  readStagingSiteMatrix,
  selectStagedUpdateHandoffSite,
} from "./safety.ts";
import { readOrdinaryStagingSites } from "./site-smoke.ts";
import {
  PHASE_NUMBERS,
  SUITE_NAMES,
  type CaseDefinition,
  type EnvMap,
  type PhaseNumber,
  type PreflightCaseResult,
  type PreflightClassification,
  type PreflightReport,
  type SuiteName,
} from "./types.ts";

export interface PreflightOptions {
  env?: EnvMap;
  suite?: SuiteName;
  phase?: PhaseNumber;
  skipNetworkChecks?: boolean;
  postgresReachableOverride?: boolean;
  postgresPort?: number;
  budgetOverrides?: { limitUsd?: number; maxRequests?: number };
  now?: Date;
}

export async function checkTcpPort(host: string, port: number, timeoutMs = 400): Promise<boolean> {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || port === 54329) return false;
  return await new Promise<boolean>(resolve => {
    const socket = createConnection({ host, port });
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

export function localPostgresPort(env: EnvMap, port = Number(env.OBSERVATORY_PG_PORT?.trim() || 54339)): number | undefined {
  return Number.isInteger(port) && port > 0 && port <= 65535 && port !== 54329 ? port : undefined;
}

export function configuredPostgresPort(env: EnvMap): number {
  return Number(env.OBSERVATORY_PG_PORT?.trim() || 54339);
}

export function validLocalPostgresPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535 && port !== 54329;
}
const ENV_VAR_FALLBACKS: Readonly<Record<string, readonly string[]>> = {
  CLOUDFLARE_AI_TOKEN: ["CLOUDFLARE_API_TOKEN"],
};

export function isEnvRequirementSatisfied(requirement: string, env: EnvMap): boolean {
  const alternatives = requirement
    .split("|")
    .map(part => part.trim())
    .filter(Boolean);
  if (alternatives.length === 0) return true;
  return alternatives.some(key => {
    const candidates = [key, ...(ENV_VAR_FALLBACKS[key] ?? [])];
    return candidates.some(candidate => {
      const val = env[candidate];
      return val !== undefined && val.trim() !== "";
    });
  });
}

export function findMissingEnv(requirements: readonly string[], env: EnvMap): string[] {
  const missing: string[] = [];
  for (const req of requirements) {
    if (!isEnvRequirementSatisfied(req, env)) {
      missing.push(req);
    }
  }
  return missing;
}

export async function runPreflight(
  manifestCases: readonly CaseDefinition[],
  options: PreflightOptions = {},
): Promise<PreflightReport> {
  const env = options.env ?? process.env;
  const now = options.now ?? new Date();
  const postgresPort = localPostgresPort(env, options.postgresPort);
  const selected = manifestCases.filter(c =>
    (!options.suite || c.suite === options.suite) && (options.phase === undefined || c.phase === options.phase));
  const hasDatabaseUrl = Boolean(env.NETWORK_DATABASE_URL?.trim());
  const needsLocalPostgres = !hasDatabaseUrl ||
    selected.some(c =>
      c.probeKey === "marketing_cache_acceptance"
      || c.probeKey === "marketing_budget_acceptance"
      || c.probeKey === "marketing_discovery_acceptance"
      || c.probeKey === "marketing_objection_acceptance"
      || c.probeKey === "marketing_lockdown_acceptance"
      || c.probeKey === "marketing_playbook_intake_acceptance"
      || c.probeKey === "marketing_queue_pressure_acceptance"
      || c.probeKey === "observatory_cost_acceptance"
      || c.probeKey === "external_event_review_acceptance"
      || c.probeKey === "venue_catalog_audit"
      || c.probeKey === "day_of_coordination_probe"
      || c.id === FRIENDSHIP_SIGNED_PLAN_CASE
      || c.id === TEEN_POLICY_CASE_ID
      || c.id === CORE_SHARED_LINE_CASE_ID
      || c.id === ACCOUNT_ERASURE_CASE_ID
      || c.id === SIGNED_VENUE_CASE_ID
      || c.id === BACKEND_HEALTH_CASE_ID
      || c.id === MATCHMAKER_ROUTING_CASE_ID
      || c.id === PUBLIC_PARKS_CASE_ID);
  const localPostgresReachable = options.postgresReachableOverride ??
    (options.skipNetworkChecks || !needsLocalPostgres ? "skipped" :
      postgresPort !== undefined && await checkTcpPort("127.0.0.1", postgresPort));
  const postgresReachable = options.postgresReachableOverride ??
    (options.skipNetworkChecks ? "skipped" : hasDatabaseUrl || localPostgresReachable === true);

  const baseUrl = env.LIVE_TEST_BASE_URL?.trim() || undefined;
  const siteUrl = env.LIVE_TEST_SITE_URL?.trim() || undefined;
  const backendUrl = env.LIVE_TEST_BACKEND_URL?.trim() || undefined;
  const effectiveBaseUrl = baseUrl || siteUrl || backendUrl;
  const marketingUrl = env.LIVE_TEST_MARKETING_URL?.trim() || undefined;
  const baseUrlProductionBlocked = [baseUrl, siteUrl, backendUrl].some(
    u => u !== undefined && isProductionDomainUrl(u),
  );
  const marketingUrlProductionBlocked = marketingUrl ? isProductionDomainUrl(marketingUrl) : false;

  const safety = inspectSafetyStatus(env);
  const budgetConfig = parseBudgetConfig(env, options.budgetOverrides);

  const bySuite = Object.fromEntries(
    SUITE_NAMES.map(s => [s, { total: 0, ready: 0, blocked: 0, manual_pending: 0 }]),
  ) as PreflightReport["bySuite"];

  const byPhase = Object.fromEntries(
    PHASE_NUMBERS.map(p => [p, { total: 0, ready: 0, blocked: 0, manual_pending: 0 }]),
  ) as PreflightReport["byPhase"];

  const missingEnvMap = new Map<string, string[]>();
  const caseResults: PreflightCaseResult[] = [];

  let readyCount = 0;
  let blockedCount = 0;
  let manualCount = 0;
  let estimatedTotalMaxUsd = 0;
  let estimatedReadyMaxUsd = 0;

  for (const def of selected) {
    const missingEnv = findMissingEnv(def.requiresEnv, env).filter(
      key => !(key === "LIVE_TEST_BASE_URL" && effectiveBaseUrl),
    );
    const reasons: string[] = [];
    if (def.probeKey === "staged_calendar_negative_controls" && missingEnv.length === 0) {
      const target = stagedCalendarTarget(env);
      if (target.kind === "blocked") reasons.push(target.reason);
    }
    if (def.probeKey === "marketing_personas_live") {
      const port = parseMarketingPersonaPostgresPort(env.OBSERVATORY_PG_PORT);
      if (env.LT_MKT_02_LIVE !== "1") reasons.push("Set LT_MKT_02_LIVE=1 to opt in to the ten paid draft requests.");
      if (env.LT_MKT_02_SURPLUS_ENV_FILE && !isAbsolute(env.LT_MKT_02_SURPLUS_ENV_FILE)) {
        reasons.push("LT_MKT_02_SURPLUS_ENV_FILE must be an absolute path.");
      }
      if (port === undefined) {
        reasons.push("Set OBSERVATORY_PG_PORT to an explicit local test port other than 54329.");
      } else if (env.NETWORK_DATABASE_URL?.trim() && !options.skipNetworkChecks &&
        options.postgresReachableOverride === undefined && !await checkTcpPort("127.0.0.1", port)) {
        reasons.push(`The Marketing qualification requires Postgres on 127.0.0.1:${port}.`);
      }
    }
    if (def.probeKey === "staged_update_handoff_probe") {
      const target = selectStagedUpdateHandoffSite(env);
      if (target.kind === "blocked" && missingEnv.length === 0) reasons.push(target.reason);
    }
    if (def.probeKey === "staged_mcp_protocol_matrix" && missingEnv.length === 0) {
      const sites = readStagingSiteMatrix(env);
      if (sites.kind === "blocked") reasons.push(sites.reason);
    }
    if (def.probeKey === "staged_site_smoke" && missingEnv.length === 0) {
      const sites = readOrdinaryStagingSites(env);
      if (sites.kind === "blocked") reasons.push(sites.reason);
    }

    if (def.requiresBaseUrl && !effectiveBaseUrl) {
      if (!missingEnv.includes("LIVE_TEST_BASE_URL")) missingEnv.push("LIVE_TEST_BASE_URL");
    }
    if (def.requiresMarketingUrl && !marketingUrl) {
      if (!missingEnv.includes("LIVE_TEST_MARKETING_URL")) {
        missingEnv.push("LIVE_TEST_MARKETING_URL");
      }
    }
    if (def.requiresBaseUrl && def.mutating && baseUrlProductionBlocked) {
      reasons.push(`LIVE_TEST_BASE_URL (${effectiveBaseUrl}) is a production domain and case is mutating.`);
    }
    if (def.requiresMarketingUrl && def.mutating && marketingUrlProductionBlocked) {
      reasons.push(
        `LIVE_TEST_MARKETING_URL (${marketingUrl}) is a production domain and case is mutating.`,
      );
    }
    if (def.probeKey === "marketing_cache_acceptance" && (postgresPort === undefined || localPostgresReachable === false)) {
      reasons.push("Use a running local test Postgres on a valid OBSERVATORY_PG_PORT other than 54329.");
    } else if ((def.probeKey === "marketing_budget_acceptance" || def.probeKey === "marketing_lockdown_acceptance") &&
      (postgresPort === undefined || localPostgresReachable === false)) {
      reasons.push(postgresPort === undefined
        ? "Set OBSERVATORY_PG_PORT to a valid local PostgreSQL port other than 54329."
        : `The Marketing fixture needs loopback PostgreSQL on 127.0.0.1:${postgresPort}.`);
    } else if (def.probeKey === "observatory_cost_acceptance" || def.probeKey === "observatory_read_login_acceptance") {
      if (postgresPort === undefined) {
        reasons.push("Set OBSERVATORY_PG_PORT to a valid local test port other than the reserved port 54329.");
      } else if (localPostgresReachable === false) {
        reasons.push(`Local acceptance requires Postgres on 127.0.0.1:${postgresPort}.`);
      }
    } else if (def.probeKey === "venue_catalog_audit" && (postgresPort === undefined || localPostgresReachable === false)) {
      reasons.push("The venue audit needs a running local test Postgres on a valid OBSERVATORY_PG_PORT other than 54329.");
    } else if (def.probeKey === "day_of_coordination_probe" && (postgresPort === undefined || localPostgresReachable === false)) {
      reasons.push(postgresPort === undefined
        ? "Set OBSERVATORY_PG_PORT to a valid local PostgreSQL port other than 54329."
        : "Use a reachable loopback test Postgres on OBSERVATORY_PG_PORT (default 54339).");
    } else if (def.requiresPostgres) {
      const requiresLocalPostgres = def.id === FRIENDSHIP_SIGNED_PLAN_CASE
        || def.id === TEEN_POLICY_CASE_ID
        || def.id === CORE_SHARED_LINE_CASE_ID
        || def.id === ACCOUNT_ERASURE_CASE_ID
        || def.id === SIGNED_VENUE_CASE_ID
        || def.id === BACKEND_HEALTH_CASE_ID
        || def.id === MATCHMAKER_ROUTING_CASE_ID
        || def.id === PUBLIC_PARKS_CASE_ID
        || def.probeKey === "external_event_review_acceptance"
        || def.probeKey === "marketing_discovery_acceptance"
        || def.probeKey === "marketing_playbook_intake_acceptance"
        || def.probeKey === "marketing_queue_pressure_acceptance"
        || def.probeKey === "marketing_objection_acceptance";
      let casePostgresReachable = requiresLocalPostgres ? localPostgresReachable : postgresReachable;
      if (requiresLocalPostgres && options.postgresReachableOverride === undefined && postgresPort === undefined) {
        casePostgresReachable = false;
      }
      if (casePostgresReachable === false) {
        const urlMessage = requiresLocalPostgres ? "." : " and NETWORK_DATABASE_URL is unset.";
        reasons.push(postgresPort === undefined
          ? "Set OBSERVATORY_PG_PORT to a valid local PostgreSQL port other than 54329."
          : `Postgres not reachable on 127.0.0.1:${postgresPort}${urlMessage}`);
      }
    }
    if (def.requiresLiveSendLock && !safety.safeToRunLiveSend) {
      reasons.push(
        "Requires LIVE_TEST_CONFIRM_LIVE_SEND=ALLOWLIST_ONLY and at least one allowlisted recipient.",
      );
    }
    if (safety.safetyError) {
      reasons.push(safety.safetyError);
    }
    if (missingEnv.length > 0) {
      reasons.push(`Missing env: ${missingEnv.join(", ")}`);
    }

    let classification: PreflightClassification;
    if (def.mode === "MANUAL" || def.probeKey === "photo_rating_checklist") {
      classification = missingEnv.length > 0 || reasons.length > 0 ? "blocked" : "manual_pending";
    } else if (def.probeKey === "manual_checklist_probe" && def.mode === "SEMI-AUTO") {
      classification = missingEnv.length > 0 || reasons.length > 0 ? "blocked" : "manual_pending";
    } else if (missingEnv.length > 0 || reasons.length > 0) {
      classification = "blocked";
    } else {
      classification = "ready";
    }

    for (const key of missingEnv) {
      const list = missingEnvMap.get(key) ?? [];
      list.push(def.id);
      missingEnvMap.set(key, list);
    }

    estimatedTotalMaxUsd += def.estimatedMaxUsd;
    if (classification === "ready") {
      readyCount += 1;
      estimatedReadyMaxUsd += def.estimatedMaxUsd;
    } else if (classification === "blocked") {
      blockedCount += 1;
    } else {
      manualCount += 1;
    }

    bySuite[def.suite].total += 1;
    bySuite[def.suite][classification] += 1;
    byPhase[def.phase].total += 1;
    byPhase[def.phase][classification] += 1;

    caseResults.push({
      id: def.id,
      suite: def.suite,
      phase: def.phase,
      mode: def.mode,
      probeKey: def.probeKey,
      classification,
      missingEnv,
      reasons,
      estimatedMaxUsd: def.estimatedMaxUsd,
      mutating: def.mutating,
    });
  }

  const missingEnvSummary = [...missingEnvMap.entries()]
    .map(([key, caseIds]) => ({ key, blockedCases: caseIds.length, caseIds }))
    .sort((a, b) => b.blockedCases - a.blockedCases || a.key.localeCompare(b.key));

  return {
    generatedAt: now.toISOString(),
    filters: {
      ...(options.suite ? { suite: options.suite } : {}),
      ...(options.phase !== undefined ? { phase: options.phase } : {}),
    },
    infrastructure: {
      ...(postgresPort !== undefined ? { postgresPort } : {}),
      postgresReachable,
      ...(baseUrl ? { baseUrl } : {}),
      baseUrlProductionBlocked,
      ...(marketingUrl ? { marketingUrl } : {}),
      marketingUrlProductionBlocked,
    },
    safety,
    budget: {
      limitUsd: budgetConfig.limitUsd,
      maxRequests: budgetConfig.maxRequests,
      estimatedTotalMaxUsd: Number(estimatedTotalMaxUsd.toFixed(4)),
      estimatedReadyMaxUsd: Number(estimatedReadyMaxUsd.toFixed(4)),
    },
    counts: {
      total: selected.length,
      ready: readyCount,
      blocked: blockedCount,
      manual_pending: manualCount,
    },
    bySuite,
    byPhase,
    missingEnvSummary,
    cases: caseResults,
  };
}
