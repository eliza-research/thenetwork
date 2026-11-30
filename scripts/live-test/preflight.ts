import { createConnection } from "node:net";
import { readMcpStagingSites } from "./mcp-protocol.ts";
import {
  inspectSafetyStatus,
  isProductionDomainUrl,
  parseBudgetConfig,
  selectStagedUpdateHandoffSite,
} from "./safety.ts";
import {
  LOCAL_ACCEPTANCE_PROBES,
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
  const postgresPort = options.postgresPort ?? configuredPostgresPort(env);
  const selected = manifestCases.filter(c => {
    if (options.suite && c.suite !== options.suite) return false;
    if (options.phase !== undefined && c.phase !== options.phase) return false;
    return true;
  });
  const databaseConfigured = Boolean(env.NETWORK_DATABASE_URL?.trim());
  const hasLocalAcceptance = selected.some(def => LOCAL_ACCEPTANCE_PROBES.has(def.probeKey));
  const checkLocal = !options.skipNetworkChecks && (!databaseConfigured || hasLocalAcceptance);
  const localReachable = options.postgresReachableOverride ?? (checkLocal
    ? validLocalPostgresPort(postgresPort) && await checkTcpPort("127.0.0.1", postgresPort)
    : "skipped");
  const postgresReachable = options.postgresReachableOverride ?? (options.skipNetworkChecks ? "skipped"
    : databaseConfigured || localReachable);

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
    if (def.probeKey === "staged_update_handoff_probe") {
      const target = selectStagedUpdateHandoffSite(env);
      if (target.kind === "blocked" && missingEnv.length === 0) reasons.push(target.reason);
    }
    if (def.probeKey === "staged_mcp_protocol_matrix" && missingEnv.length === 0) {
      const sites = readMcpStagingSites(env);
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
    if (LOCAL_ACCEPTANCE_PROBES.has(def.probeKey)) {
      if (!validLocalPostgresPort(postgresPort)) {
        reasons.push("Set OBSERVATORY_PG_PORT to a valid local test port other than the reserved port 54329.");
      } else if (localReachable === false) {
        reasons.push(`Local acceptance requires Postgres on 127.0.0.1:${postgresPort}.`);
      }
    } else if (def.requiresPostgres && postgresReachable === false) {
      reasons.push(`Postgres not reachable on 127.0.0.1:${postgresPort} and NETWORK_DATABASE_URL is unset.`);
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
    if (def.mode === "MANUAL") {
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
      postgresPort,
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
