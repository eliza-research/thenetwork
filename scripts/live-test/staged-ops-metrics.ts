import type { ProbeHandler } from "./probes.ts";
import { isProductionDomainUrl } from "./safety.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMetricGroup(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && !("error" in value);
}

function readableGroups({ networks, line, turns, catalog, cost, alerts }: Record<string, unknown>) {
  return {
    networks: Array.isArray(networks) && networks.length > 0 && networks.every(network =>
      isMetricGroup(network) && typeof network.network === "string" && typeof network.app === "string"),
    line: isMetricGroup(line) && Array.isArray(line.restricted) && isRecord(line.leakReview),
    turns: isMetricGroup(turns) && Array.isArray(turns.conditions),
    catalog: isMetricGroup(catalog) && (catalog.lastScanAgeMs === null || Number.isFinite(catalog.lastScanAgeMs)),
    cost: isMetricGroup(cost) && typeof cost.day === "string" && Number.isFinite(cost.totalUsd) &&
      isRecord(cost.byApp) && Array.isArray(cost.budgets),
    alerts: isMetricGroup(alerts) && Array.isArray(alerts.open) && Number.isFinite(alerts.postsLastHour),
  };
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
  const origin = URL.parse(env.LIVE_TEST_BACKEND_URL?.trim() || env.LIVE_TEST_BASE_URL?.trim() || "");
  const loopback = origin && ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname);
  if (!origin || (origin.protocol !== "https:" && !(loopback && origin.protocol === "http:")) ||
      origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash || isProductionDomainUrl(origin.origin)) {
    return { status: "blocked", summary: "Use a non-production HTTPS backend origin or a loopback HTTP fixture." };
  }

  const checks: { name: string; status: number; ok: boolean }[] = [];
  const failed = (summary: string) => ({ status: "failed" as const, summary, details: { origin: origin.origin, checks } });
  const health = await read(origin, "/healthz");
  const build = health.build;
  const healthy = health.status === 200 && health.body.ok === true && health.body.env === "staging" &&
    Boolean(build?.trim()) && health.body.build === build;
  checks.push({ name: "Staging health and build", status: health.status, ok: healthy });
  if (!healthy) return failed("Staging health did not report a matching build.");

  const anonymous = await read(origin, "/ops/metrics");
  const refused = anonymous.status === 401 && anonymous.body.error === "unauthorized" && anonymous.build === build;
  checks.push({ name: "Anonymous metrics refusal", status: anonymous.status, ok: refused });
  if (!refused) return failed("The staging build did not refuse anonymous metrics.");

  const metrics = await read(origin, "/ops/metrics", token);
  const groupChecks = Object.entries(readableGroups(metrics.body));
  const verified = metrics.status === 200 && metrics.body.ok === true && metrics.body.env === "staging" &&
    metrics.build === build && metrics.body.build === build;
  checks.push({ name: "Authenticated metrics and build", status: metrics.status, ok: verified });
  if (!verified) return failed("Authenticated metrics did not confirm the staging build.");
  const missing = groupChecks.filter(([, ok]) => !ok).map(([name]) => name);
  if (missing.length) return failed(`Staging metrics are missing readable groups: ${missing.join(", ")}.`);

  return {
    status: "manual_pending",
    summary: "Staging metrics checks passed. Alert firing, resolution, hourly cap and completed-round heartbeat receipts remain pending.",
    details: { origin: origin.origin, build, groups: groupChecks.map(([name]) => name), checks },
  };
};
