import type { ProbeHandler } from "./probes.ts";
import { isProductionDomainUrl } from "./safety.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMetricGroup(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && !("error" in value);
}

const metricGroupChecks = Object.entries({
  networks: (value: unknown) => Array.isArray(value) && value.length > 0 && value.every(network =>
    isMetricGroup(network) && typeof network.network === "string" && typeof network.app === "string"),
  line: (value: unknown) => isMetricGroup(value) && Array.isArray(value.restricted) && isRecord(value.leakReview),
  turns: (value: unknown) => isMetricGroup(value) && Array.isArray(value.conditions),
  catalog: (value: unknown) => isMetricGroup(value) && (value.lastScanAgeMs === null || (typeof value.lastScanAgeMs === "number" && Number.isFinite(value.lastScanAgeMs) && value.lastScanAgeMs >= 0)),
  cost: (value: unknown) => isMetricGroup(value) && typeof value.day === "string" && typeof value.totalUsd === "number" && Number.isFinite(value.totalUsd) && value.totalUsd >= 0 &&
    isRecord(value.byApp) && Array.isArray(value.budgets),
  alerts: (value: unknown) => isMetricGroup(value) && Array.isArray(value.open) && typeof value.postsLastHour === "number" && Number.isInteger(value.postsLastHour) && value.postsLastHour >= 0,
});
const healthCheck = { name: "Staging health and build", status: 200 };
const refusalCheck = { name: "Anonymous metrics refusal", status: 401 };
const metricsCheck = { name: "Authenticated metrics and build", status: 200 };
const expectedChecks = [healthCheck, refusalCheck, metricsCheck];

function stagingOrigin(value: string): URL | undefined {
  const origin = URL.parse(value);
  const loopback = origin && ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname);
  if (!origin || (origin.protocol !== "https:" && !(loopback && origin.protocol === "http:")) ||
      origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash || isProductionDomainUrl(origin.origin)) {
    return undefined;
  }
  return origin;
}

export function isVerifiedStagedOpsMetricsReceipt(receipt: unknown): boolean {
  if (!isRecord(receipt) || receipt.id !== "LT-DEPLOY-05" || receipt.probeKey !== "staged_ops_metrics" ||
      receipt.status !== "manual_pending" || receipt.memoizedFromCaseId !== undefined || !isRecord(receipt.details)) {
    return false;
  }
  const { origin, build, groups, checks } = receipt.details;
  return typeof origin === "string" && stagingOrigin(origin)?.origin === origin &&
    typeof build === "string" && Boolean(build.trim()) &&
    Array.isArray(groups) && groups.length === metricGroupChecks.length &&
    metricGroupChecks.every(([name], index) => groups[index] === name) &&
    Array.isArray(checks) && checks.length === expectedChecks.length && expectedChecks.every((expected, index) => {
      const check: unknown = checks[index];
      return isRecord(check) && check.name === expected.name && check.status === expected.status && check.ok === true;
    });
}

async function read(origin: URL, path: string, token?: string) {
  try {
    const response = await fetch(new URL(path, origin), {
      headers: token ? { authorization: `Bearer ${token}` } : undefined,
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
    const body: unknown = await response.json().catch(() => undefined);
    return { status: response.status, build: response.headers.get("x-network-build"), body: isRecord(body) ? body : {} };
  } catch {
    return { status: 0, build: null, body: {} };
  }
}

export const stagedOpsMetrics: ProbeHandler = async ({ env }) => {
  const token = env.OPS_METRICS_TOKEN?.trim();
  if (!token) return { status: "blocked", summary: "Set OPS_METRICS_TOKEN for the staging backend." };
  const origin = stagingOrigin(env.LIVE_TEST_BACKEND_URL?.trim() || env.LIVE_TEST_BASE_URL?.trim() || "");
  if (!origin) return { status: "blocked", summary: "Use a non-production HTTPS backend origin or a loopback HTTP fixture." };

  const checks: { name: string; status: number; ok: boolean }[] = [];
  const failed = (summary: string) => ({ status: "failed" as const, summary, details: { origin: origin.origin, checks } });
  const health = await read(origin, "/healthz");
  const build = health.build;
  const healthy = health.status === healthCheck.status && health.body.ok === true && health.body.env === "staging" &&
    Boolean(build?.trim()) && health.body.build === build;
  checks.push({ name: healthCheck.name, status: health.status, ok: healthy });
  if (!healthy) return failed("Staging health did not report a matching build.");

  const anonymous = await read(origin, "/ops/metrics");
  const refused = anonymous.status === refusalCheck.status && anonymous.body.error === "unauthorized" && anonymous.build === build;
  checks.push({ name: refusalCheck.name, status: anonymous.status, ok: refused });
  if (!refused) return failed("The staging build did not refuse anonymous metrics.");

  const metrics = await read(origin, "/ops/metrics", token);
  const verified = metrics.status === metricsCheck.status && metrics.body.ok === true && metrics.body.env === "staging" &&
    metrics.build === build && metrics.body.build === build;
  checks.push({ name: metricsCheck.name, status: metrics.status, ok: verified });
  if (!verified) return failed("Authenticated metrics did not confirm the staging build.");
  const missing = metricGroupChecks.filter(([name, accepts]) => !accepts(metrics.body[name])).map(([name]) => name);
  if (missing.length) return failed(`Staging metrics are missing readable groups: ${missing.join(", ")}.`);

  return {
    status: "manual_pending",
    summary: "Staging metrics checks passed. Alert firing, resolution, hourly cap and completed-round heartbeat receipts remain pending.",
    details: { origin: origin.origin, build, groups: metricGroupChecks.map(([name]) => name), checks },
  };
};
