import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { svcSign } from "../../packages/core/src/svc/svc-auth.ts";
import type { TurnRequest, TurnResponse } from "../../packages/core/src/svc/contract.ts";
import { SQL } from "../../packages/core/src/runtime/postgres.ts";
import { applySchema, DEV_PG_PORT, devPgUp } from "../../packages/db/dev-pg.ts";
import type { GeneratedSecrets, HarnessConfig, HarnessEndpoints, LatencySummary } from "./types.ts";

export function generateLocalSecrets(): GeneratedSecrets {
  const hex = (bytes = 32) => randomBytes(bytes).toString("hex");
  const adminToken = `adm_${hex(20)}`;
  const reviewerToken = `rev_${hex(20)}`;
  const safetyToken = `saf_${hex(20)}`;
  const analystToken = `ana_${hex(20)}`;
  const slopReviewerToken = `srev_${hex(20)}`;
  return {
    platformHashKey: hex(32),
    platformSessionSecret: hex(32),
    platformProxySecret: hex(32),
    serviceTurnSecret: hex(32),
    adminToken,
    reviewerToken,
    safetyToken,
    analystToken,
    slopReviewerToken,
    networkServiceTokens: [
      `admin:${adminToken}`,
      `reviewer:${reviewerToken}`,
      `safety:${safetyToken}`,
      `analyst:${analystToken}`,
      `reviewer@slop:${slopReviewerToken}`,
    ].join(","),
    trajectoryMasterKey: hex(32),
    marketingToken: `mkt_${hex(20)}`,
    marketingWebhookSecret: hex(32),
    marketingUnsubscribeSecret: hex(32),
    observatoryToken: `obs_${hex(20)}`,
    opsMetricsToken: `ops_${hex(20)}`,
    blooioWebhookSecret: `whsec_dev_${hex(16)}`,
    calendarFreeBusySecret: hex(32),
    leakLabelKey: hex(32),
    telemetrySalt: hex(32),
    devOtpCode: "424242",
  };
}

export class LatencyTracker {
  private readonly samples = new Map<string, number[]>();

  record(name: string, ms: number): void {
    const arr = this.samples.get(name) ?? [];
    arr.push(ms);
    this.samples.set(name, arr);
  }

  async time<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const t0 = performance.now();
    try {
      return await fn();
    } finally {
      this.record(name, performance.now() - t0);
    }
  }

  summarize(): LatencySummary[] {
    const out: LatencySummary[] = [];
    for (const [name, vals] of this.samples.entries()) {
      if (vals.length === 0) continue;
      const sorted = [...vals].sort((a, b) => a - b);
      const pct = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))]!;
      const sum = sorted.reduce((a, b) => a + b, 0);
      out.push({
        name,
        samples: sorted.length,
        minMs: Number(sorted[0]!.toFixed(1)),
        p50Ms: Number(pct(0.5).toFixed(1)),
        p95Ms: Number(pct(0.95).toFixed(1)),
        maxMs: Number(sorted[sorted.length - 1]!.toFixed(1)),
        avgMs: Number((sum / sorted.length).toFixed(1)),
      });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }
}

export interface ManagedProcess {
  name: string;
  child: ChildProcess;
  logPath: string;
}

async function waitForHttp(
  url: string,
  opts: { headers?: Record<string, string>; timeoutMs?: number; accept?: number[]; proc?: ManagedProcess } = {},
): Promise<void> {
  const deadline = Date.now() + (opts.timeoutMs ?? 60_000);
  const accept = new Set(opts.accept ?? [200]);
  let lastErr = "no response";
  while (Date.now() < deadline) {
    if (opts.proc && opts.proc.child.exitCode !== null) {
      throw new Error(
        `Process ${opts.proc.name} exited early with code ${opts.proc.child.exitCode}. Log:\n${readLogTail(opts.proc.logPath, 1000)}`,
      );
    }
    try {
      const res = await fetch(url, { headers: opts.headers, signal: AbortSignal.timeout(3_000) });
      if (accept.has(res.status)) return;
      lastErr = `HTTP ${res.status}`;
    } catch (e) {
      lastErr = e instanceof Error ? e.message : String(e);
    }
    await new Promise(r => setTimeout(r, 350));
  }
  throw new Error(`Timed out waiting for ${url} (${lastErr})`);
}

function buildSafeBaseEnv(config: HarnessConfig, secrets: GeneratedSecrets, dbUrl: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }
  // Fail-closed: NEVER allow real outbound texts, billing, or physical devices during local E2E!
  delete env.NETWORK_CHANNEL;
  delete env.OTP_PROVIDER;
  delete env.MARKETING_LIVE_SEND;
  delete env.MARKETING_LIVE_BILLING;
  delete env.MARKETING_LIVE_DEVICE;
  delete env.NTWRK_ALLOW_DEPLOY;
  delete env.OBSERVATORY_REAL_ONLY;
  delete env.OBSERVATORY_TRUST_CF_ACCESS;
  delete env.NETWORK_CLOUD_AUTH_MODE;
  delete env.NETWORK_CLOUD_AUTH_LOGIN_ORIGIN;
  delete env.NETWORK_CLOUD_AUTH_API_ORIGIN;
  delete env.NETWORK_CLOUD_AUTH_SITE_ORIGIN;
  delete env.NETWORK_CLOUD_AUTH_SERVER_TOKEN;
  delete env.NETWORK_CALENDAR_FREE_BUSY_SECRET;
  if (!env.OPENAI_BASE_URL?.trim()) delete env.OPENAI_BASE_URL;
  if (!env.SURPLUS_BASE_URL?.trim()) delete env.SURPLUS_BASE_URL;

  return {
    ...env,
    NODE_ENV: "development",
    PLATFORM_ENV: "dev",
    NETWORK_DATABASE_URL: dbUrl,
    DATABASE_URL: dbUrl,
    PLATFORM_HASH_KEY: secrets.platformHashKey,
    PLATFORM_SESSION_SECRET: secrets.platformSessionSecret,
    PLATFORM_PROXY_SECRET: secrets.platformProxySecret,
    SERVICE_TURN_SECRET: secrets.serviceTurnSecret,
    NETWORK_SERVICE_TOKENS: secrets.networkServiceTokens,
    NETWORK_SERVICE_TOKEN: secrets.adminToken,
    NETWORK_SERVICE_URL: "http://127.0.0.1:4848",
    TRAJECTORY_MASTER_KEY: secrets.trajectoryMasterKey,
    TRAJECTORY_STORAGE: "local",
    TRAJECTORY_DIR: config.trajectoriesDir,
    PHOTO_STORAGE: "local",
    PHOTO_DIR: config.photosDir,
    PHOTO_VIEW_BASE_URL: "http://127.0.0.1:5102",
    MARKETING_TOKEN: secrets.marketingToken,
    MARKETING_API_TOKEN: secrets.marketingToken,
    MARKETING_WEBHOOK_SECRET: secrets.marketingWebhookSecret,
    MARKETING_UNSUBSCRIBE_SECRET: secrets.marketingUnsubscribeSecret,
    MARKETING_LIVE_AGENTS: "1",
    MARKETING_HOST: "127.0.0.1",
    MARKETING_PORT: "4949",
    MARKETING_OPS_BASE_URL: "http://127.0.0.1:4949",
    MARKETING_MOCK_BASE_URL: "http://127.0.0.1:4990",
    MOCK_SERVICES_HOST: "127.0.0.1",
    MOCK_SERVICES_PORT: "4990",
    MOCK_SERVICES_SEED: "1",
    OBSERVATORY_HOST: "127.0.0.1",
    OBSERVATORY_TOKEN: secrets.observatoryToken,
    OPS_METRICS_TOKEN: secrets.opsMetricsToken,
    BLOOIO_WEBHOOK_SECRET: secrets.blooioWebhookSecret,
    LEAK_LABEL_KEY: secrets.leakLabelKey,
    TELEMETRY_SALT: secrets.telemetrySalt,
    PLATFORM_API_PORT: "8790",
    NETWORK_SERVICE_PORT: "4848",
    PLATFORM_API_ORIGIN: "http://127.0.0.1:8790",
    TELEMETRY_SINK_URL: "http://127.0.0.1:8790/api/dev/telemetry-sink",
    MARKETING_ATTRIBUTION_URL: "http://127.0.0.1:4949/api/attribution",
    PLATFORM_DEV_LIVE_LLM: "1",
    PLATFORM_DEV_OTP_CODE: secrets.devOtpCode,
    PLATFORM_DEV_BYPASS_TURNSTILE: "1",
    PLATFORM_DEV_TEST_IP_HEADER: "1",
    NETWORK_REVIEW_JUDGE_BUDGET_USD: "2.00",
    NETWORK_REVIEW_JUDGE_MAX_REQUESTS: "80",
    NETWORK_ENGINE_JUDGE_BUDGET_USD: "1.50",
    NETWORK_ENGINE_JUDGE_MAX_REQUESTS: "80",
  };
}

export class LocalFullStack {
  readonly processes: ManagedProcess[] = [];
  readonly secrets: GeneratedSecrets;
  readonly endpoints: HarnessEndpoints;
  readonly env: Record<string, string>;
  readonly dbName: string;
  sql!: SQL;

  constructor(
    private readonly config: HarnessConfig,
    evidenceBase: string,
  ) {
    this.secrets = generateLocalSecrets();
    const user = process.env.USER ?? "postgres";
    this.dbName = "network_live_e2e";
    const dbUrl = `postgres://${user}@127.0.0.1:${DEV_PG_PORT}/${this.dbName}`;
    this.env = buildSafeBaseEnv(config, this.secrets, dbUrl);
    this.endpoints = {
      dbUrl,
      apiBase: "http://127.0.0.1:8790",
      staffBase: "http://127.0.0.1:4848",
      sites: {
        ntwrk: "http://127.0.0.1:5101",
        slop: "http://127.0.0.1:5102",
        peon: "http://127.0.0.1:5103",
        friends: "http://127.0.0.1:5104",
      },
      observatoryBase: "http://127.0.0.1:4747",
      marketingBase: "http://127.0.0.1:4949",
      mockServicesBase: "http://127.0.0.1:4990",
      evidenceBase,
    };
  }

  private spawnNodeScript(name: string, scriptRel: string, extraArgs: string[] = [], extraEnv: Record<string, string> = {}): ManagedProcess {
    const logsDir = join(this.config.outDir, "logs");
    mkdirSync(logsDir, { recursive: true });
    const logPath = join(logsDir, `${name}.log`);
    const out = createWriteStream(logPath, { flags: "w" });
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "--conditions", "eliza-source", scriptRel, ...extraArgs],
      {
        cwd: this.config.repoRoot,
        env: { ...this.env, ...extraEnv },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    child.stdout?.pipe(out);
    child.stderr?.pipe(out);
    const proc: ManagedProcess = { name, child, logPath };
    this.processes.push(proc);
    return proc;
  }

  async boot(): Promise<void> {
    mkdirSync(this.config.trajectoriesDir, { recursive: true });
    mkdirSync(this.config.photosDir, { recursive: true });

    await devPgUp();
    const adminUrl = this.endpoints.dbUrl.replace(/\/[^/]*$/, "/postgres");
    const admin = new SQL(adminUrl);
    try {
      await admin.unsafe(
        `select pg_terminate_backend(pid) from pg_stat_activity where datname = '${this.dbName}' and pid <> pg_backend_pid()`,
      );
      await admin.unsafe(`drop database if exists ${this.dbName}`);
      await admin.unsafe(`create database ${this.dbName}`);
    } finally {
      await admin.close();
    }

    await applySchema(this.endpoints.dbUrl);
    this.sql = new SQL({ url: this.endpoints.dbUrl, max: 4 });

    // Ensure marketing schema exists even if migration runner skipped 9004
    const [{ exists }] = (await this.sql`select to_regclass('marketing.campaigns') is not null as exists`) as { exists: boolean }[];
    if (!exists) {
      const schemaSql = readFileSync(join(this.config.repoRoot, "apps/marketing/db/schema.sql"), "utf8");
      await this.sql.unsafe(schemaSql);
    }

    // 1. Mock services (:4990)
    const mockProc = this.spawnNodeScript("mock-services", "packages/mock-services/src/cli.ts");
    await waitForHttp(`${this.endpoints.mockServicesBase}/_mock/health`, { accept: [200, 404], timeoutMs: 30_000, proc: mockProc });

    // 2. Shared backend + staff API + MCP + 4 brand sites (:8790, :4848, :5101-5104)
    const platProc = this.spawnNodeScript("platform-dev", "scripts/platform-dev.ts");
    await waitForHttp(`${this.endpoints.apiBase}/healthz`, { timeoutMs: 90_000, proc: platProc });
    for (const [app, url] of Object.entries(this.endpoints.sites)) {
      await waitForHttp(url, { timeoutMs: 90_000, proc: platProc }).catch(err => {
        throw new Error(`Site ${app} (${url}) failed to start: ${(err as Error).message}`);
      });
    }

    // 3. Observatory (:4747)
    const obsProc = this.spawnNodeScript(
      "observatory",
      "apps/observatory/src/server.ts",
      ["--port", "4747", "--mode", "game"],
      { PORT: "4747" },
    );
    await waitForHttp(`${this.endpoints.observatoryBase}/api/health`, {
      headers: { Authorization: `Bearer ${this.secrets.observatoryToken}` },
      timeoutMs: 60_000,
      proc: obsProc,
    });

    // 4. Marketing Engine (:4949)
    const mktProc = this.spawnNodeScript("marketing", "apps/marketing/src/server.ts", [], { PORT: "4949" });
    await waitForHttp(`${this.endpoints.marketingBase}/healthz`, { timeoutMs: 60_000, proc: mktProc });
  }

  async signedTurn(req: Omit<TurnRequest, "messageId" | "receivedAt" | "channel" | "transport"> & { messageId?: string; receivedAt?: number; channel?: "blooio" | "twilio"; transport?: "imessage" | "sms" }): Promise<{ status: number; body: TurnResponse | Record<string, unknown> }> {
    const messageId = req.messageId ?? `msg_live_${Date.now()}_${randomBytes(4).toString("hex")}`;
    const payload: TurnRequest = {
      messageId,
      channel: req.channel ?? "blooio",
      from: req.from,
      to: req.to,
      text: req.text,
      transport: req.transport ?? "imessage",
      receivedAt: req.receivedAt ?? Date.now(),
      ...(req.app ? { app: req.app } : {}),
    };
    const raw = JSON.stringify(payload);
    const headers = await svcSign(this.secrets.serviceTurnSecret, {
      method: "POST",
      path: "/internal/turn",
      id: messageId,
      body: raw,
    });
    const res = await fetch(`${this.endpoints.apiBase}/internal/turn`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: raw,
      signal: AbortSignal.timeout(45_000),
    });
    const text = await res.text();
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      parsed = { raw: text };
    }
    return { status: res.status, body: parsed };
  }

  async staffRequest(
    method: "GET" | "POST",
    path: string,
    opts: { body?: unknown; token?: string; headers?: Record<string, string> } = {},
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const token = opts.token ?? this.secrets.adminToken;
    const res = await fetch(`${this.endpoints.staffBase}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
        ...(opts.headers ?? {}),
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: AbortSignal.timeout(90_000),
    });
    const text = await res.text();
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(text) as Record<string, unknown>;
    } catch {
      body = { raw: text };
    }
    return { status: res.status, body };
  }

  async devTick(opts: { app?: string; atMs?: number; matchingWindow?: boolean; forceMatching?: boolean; forcePlans?: boolean } = {}): Promise<{ status: number; body: Record<string, unknown> }> {
    const q = opts.app ? `?app=${encodeURIComponent(opts.app)}` : "";
    const payload = {
      ...(opts.atMs !== undefined ? { atMs: opts.atMs } : {}),
      ...(opts.matchingWindow !== undefined ? { matchingWindow: opts.matchingWindow } : {}),
      forceMatching: opts.forceMatching ?? true,
      forcePlans: opts.forcePlans ?? true,
    };
    const res = await this.staffRequest("POST", `/staff/dev/tick${q}`, { body: payload });
    if (res.status === 404) {
      return this.staffRequest("POST", `/dev/tick${q}`, { body: payload });
    }
    return res;
  }

  async observatoryRequest(
    method: "GET" | "POST" | "DELETE",
    path: string,
    opts: { body?: unknown; token?: string; mode?: "game" | "real" } = {},
  ): Promise<{ status: number; body: unknown }> {
    const token = opts.token ?? this.secrets.observatoryToken;
    const res = await fetch(`${this.endpoints.observatoryBase}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(opts.mode ? { "x-observatory-mode": opts.mode } : {}),
        ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: AbortSignal.timeout(90_000),
    });
    const text = await res.text();
    try {
      return { status: res.status, body: JSON.parse(text) };
    } catch {
      return { status: res.status, body: text };
    }
  }

  async marketingRequest(
    method: "GET" | "POST",
    path: string,
    opts: { body?: unknown; token?: string | null; headers?: Record<string, string> } = {},
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const token = opts.token === null ? undefined : opts.token ?? this.secrets.marketingToken;
    const res = await fetch(`${this.endpoints.marketingBase}${path}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
        ...(opts.headers ?? {}),
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      signal: AbortSignal.timeout(90_000),
    });
    const text = await res.text();
    try {
      return { status: res.status, body: JSON.parse(text) as Record<string, unknown> };
    } catch {
      return { status: res.status, body: { raw: text } };
    }
  }

  async shutdown(): Promise<void> {
    for (const p of [...this.processes].reverse()) {
      try {
        p.child.kill("SIGTERM");
      } catch {}
    }
    await new Promise(r => setTimeout(r, 1200));
    for (const p of this.processes) {
      if (p.child.exitCode === null) {
        try {
          p.child.kill("SIGKILL");
        } catch {}
      }
    }
    if (this.sql) {
      await this.sql.close().catch(() => {});
    }
  }
}

export function isLiveLlmKeyPresent(env: Record<string, string | undefined> = process.env): boolean {
  return Boolean(env.SURPLUS_API_KEY?.trim() || env.OPENAI_API_KEY?.trim());
}

export function readLogTail(logPath: string, maxChars = 1200): string {
  if (!existsSync(logPath)) return "";
  return readFileSync(logPath, "utf8").slice(-maxChars);
}
