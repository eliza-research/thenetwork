export type CorpServiceKey =
  | "treasury"
  | "sponsorship"
  | "demand_exchange"
  | "compute_pool"
  | "missions"
  | "video_avatar"
  | "evolution"
  | "channels"
  | "gpu"
  | "github";

export interface CorpHttpClientOptions {
  /** Service base URL (e.g. `http://127.0.0.1:4900/mock/corp/treasury`) or root gateway URL (`http://127.0.0.1:4900`). Omit to read from `CORP_*_BASE_URL` env. */
  baseUrl?: string;
  session?: string;
  bearerToken?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface CorpRequestOptions {
  idempotencyKey?: string;
  limit?: number;
  cursor?: string;
  query?: Record<string, string | number | boolean | undefined>;
  headers?: Record<string, string>;
}

export interface CorpPaginationParams {
  limit?: number;
  cursor?: string;
}

export interface CorpHttpResponse<T = Record<string, unknown>> {
  ok: boolean;
  status: number;
  data: T;
  headers: Record<string, string>;
}

const SERVICE_MOCK_PREFIX: Record<CorpServiceKey, string> = {
  treasury: "/mock/corp/treasury",
  sponsorship: "/mock/corp/sponsorship",
  demand_exchange: "/mock/corp/demand-exchange",
  compute_pool: "/mock/corp/compute-pool",
  missions: "/mock/corp/missions",
  video_avatar: "/mock/corp/video-avatar",
  evolution: "/mock/corp/evolution",
  channels: "/mock/corp/channels",
  gpu: "/mock/corp/gpu",
  github: "/mock/corp/github",
};

/**
 * Resolve service base URL from explicit `opts.baseUrl` or the canonical `CORP_*_BASE_URL` env var
 * (referenced explicitly so `pnpm run spec:emulate audit` tracks all 9 corp external services).
 */
export function resolveCorpServiceBaseUrl(service: CorpServiceKey, explicitBaseUrl?: string): string {
  const prefix = SERVICE_MOCK_PREFIX[service];
  let envUrl: string | undefined;
  switch (service) {
    case "treasury":
      envUrl = process.env.CORP_TREASURY_BASE_URL;
      break;
    case "sponsorship":
      envUrl = process.env.CORP_SPONSORSHIP_BASE_URL;
      break;
    case "demand_exchange":
      envUrl = process.env.CORP_DEMAND_EXCHANGE_BASE_URL;
      break;
    case "compute_pool":
      envUrl = process.env.CORP_COMPUTE_POOL_BASE_URL;
      break;
    case "missions":
      envUrl = process.env.CORP_MISSIONS_BASE_URL;
      break;
    case "video_avatar":
      envUrl = process.env.CORP_VIDEO_AVATAR_BASE_URL;
      break;
    case "evolution":
      envUrl = process.env.CORP_EVOLUTION_BASE_URL;
      break;
    case "channels":
      envUrl = process.env.CORP_CHANNELS_BASE_URL;
      break;
    case "gpu":
      envUrl = process.env.CORP_GPU_BASE_URL;
      break;
    case "github":
      envUrl = process.env.CORP_GITHUB_BASE_URL;
      break;
  }

  const raw = (explicitBaseUrl ?? envUrl ?? "").trim().replace(/\/+$/, "");
  if (!raw) {
    throw new Error(`Missing baseUrl for corp service '${service}'; set explicit baseUrl or CORP_*_BASE_URL env var.`);
  }
  if (raw.endsWith(prefix)) {
    return raw;
  }
  try {
    const parsed = new URL(raw);
    // Appending the prefix to the raw string put it inside an existing query/fragment
    // ("https://host?x=1/mock/corp/treasury"); rebuild from origin + path instead.
    if (parsed.pathname === "" || parsed.pathname === "/") {
      return `${parsed.origin}${prefix}`;
    }
    if (parsed.pathname.replace(/\/+$/, "").endsWith(prefix)) {
      return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
    }
  } catch {
    // Keep non-standard base URL as provided.
  }
  return raw;
}

export function appendCorpQueryParams(path: string, reqOpts?: CorpRequestOptions): string {
  if (!reqOpts) return path;
  const params = new URLSearchParams();
  if (reqOpts.limit !== undefined && Number.isFinite(reqOpts.limit)) {
    params.set("limit", String(Math.max(1, Math.trunc(reqOpts.limit))));
  }
  if (reqOpts.cursor !== undefined && reqOpts.cursor.length > 0) {
    params.set("cursor", reqOpts.cursor);
  }
  if (reqOpts.query) {
    for (const [k, v] of Object.entries(reqOpts.query)) {
      if (v !== undefined) params.set(k, String(v));
    }
  }
  const qs = params.toString();
  if (!qs) return path;
  // Query params belong before any fragment, or the server never sees them.
  const hash = path.indexOf("#");
  const base = hash >= 0 ? path.slice(0, hash) : path;
  const fragment = hash >= 0 ? path.slice(hash) : "";
  return `${base}${base.includes("?") ? "&" : "?"}${qs}${fragment}`;
}

export async function corpRequest<T = Record<string, unknown>>(
  opts: CorpHttpClientOptions,
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  path: string,
  body?: Record<string, unknown>,
  reqOpts?: CorpRequestOptions,
): Promise<CorpHttpResponse<T>> {
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const base = (opts.baseUrl ?? "").replace(/\/+$/, "");
  const fullPath = appendCorpQueryParams(path, reqOpts);
  const headers: Record<string, string> = {
    accept: "application/json",
    ...(opts.headers ?? {}),
    ...(reqOpts?.headers ?? {}),
  };
  if (opts.session) {
    headers["x-mock-session"] = opts.session;
  }
  if (opts.bearerToken) {
    headers.authorization = `Bearer ${opts.bearerToken}`;
  }
  if (reqOpts?.idempotencyKey) {
    headers["Idempotency-Key"] = reqOpts.idempotencyKey;
  }
  // Never follow redirects: fetch would replay custom headers such as `x-mock-session` to the
  // redirect target, which the responding server chooses, not the operator who set the base URL.
  const init: RequestInit = { method, headers, redirect: "manual" };
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  if (opts.timeoutMs !== undefined && opts.timeoutMs > 0 && typeof AbortSignal?.timeout === "function") {
    init.signal = AbortSignal.timeout(opts.timeoutMs);
  }

  // The path is always relative to the configured base. An absolute or protocol-relative `path`
  // would otherwise carry this client's bearer token and session header to a host the caller of
  // this function chose, not the operator who configured the base URL.
  const pathOnly = path.split(/[?#]/, 1)[0]!;
  let decodedPath = pathOnly;
  let encodedEscape = /%(?:2e|2f|5c)/i.test(decodedPath);
  for (let round = 0; round < 3 && !encodedEscape; round += 1) {
    try {
      const next = decodeURIComponent(decodedPath);
      if (next === decodedPath) break;
      decodedPath = next;
    } catch {
      break;
    }
    encodedEscape = /%(?:2e|2f|5c)/i.test(decodedPath);
  }
  if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\") || encodedEscape) {
    throw new Error("corpRequest path must be a base-relative path starting with a single '/'.");
  }
  const url = `${base}${fullPath}`;
  const res = await fetchFn(url, init);
  if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400) || res.redirected) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error(`corpRequest refused a redirect response (HTTP ${res.status}); redirects are never followed.`);
  }
  let data: unknown = {};
  const text = await res.text();
  if (text.length > 0) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }
  }
  const respHeaders: Record<string, string> = {};
  res.headers.forEach((value, key) => {
    respHeaders[key.toLowerCase()] = value;
  });
  return {
    ok: res.ok,
    status: res.status,
    data: data as T,
    headers: respHeaders,
  };
}

export function corpServiceRequest<T = Record<string, unknown>>(
  service: CorpServiceKey,
  opts: CorpHttpClientOptions,
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  subPath: string,
  body?: Record<string, unknown>,
  reqOpts?: CorpRequestOptions,
): Promise<CorpHttpResponse<T>> {
  const serviceBase = resolveCorpServiceBaseUrl(service, opts.baseUrl);
  const normalizedSub = subPath.startsWith("/") ? subPath : `/${subPath}`;
  return corpRequest<T>({ ...opts, baseUrl: serviceBase }, method, normalizedSub, body, reqOpts);
}

/** Env-bound client for `/mock/corp/channels/*` (`CORP_CHANNELS_BASE_URL`). */
export class ChannelsHttpClient {
  private readonly opts: CorpHttpClientOptions;

  constructor(opts: CorpHttpClientOptions = {}) {
    this.opts = opts;
  }

  sendUnified(
    payload: {
      to: string;
      body: string;
      channel?: "rcs" | "whatsapp" | "telegram" | "sms";
      rcsCapable?: boolean;
      fallbackOrder?: readonly ("rcs" | "whatsapp" | "telegram" | "sms")[];
      campaignVerified?: boolean;
      templateName?: string;
    },
    reqOpts?: CorpRequestOptions,
  ): Promise<CorpHttpResponse> {
    return corpServiceRequest("channels", this.opts, "POST", "/send", payload, reqOpts);
  }

  sendSms(
    payload: { to: string; body: string; campaignVerified?: boolean },
    reqOpts?: CorpRequestOptions,
  ): Promise<CorpHttpResponse> {
    return corpServiceRequest("channels", this.opts, "POST", "/sms/send", payload, reqOpts);
  }

  sendRcs(
    payload: { to: string; body: string; rcsCapable?: boolean; fallbackToSms?: boolean },
    reqOpts?: CorpRequestOptions,
  ): Promise<CorpHttpResponse> {
    return corpServiceRequest("channels", this.opts, "POST", "/rcs/send", payload, reqOpts);
  }

  sendWhatsApp(
    payload: { to: string; body?: string; type?: "text" | "template"; templateName?: string },
    reqOpts?: CorpRequestOptions,
  ): Promise<CorpHttpResponse> {
    return corpServiceRequest("channels", this.opts, "POST", "/whatsapp/messages", payload, reqOpts);
  }

  seedWhatsAppWindow(payload: { to: string; lastInboundAtMs?: number }, reqOpts?: CorpRequestOptions): Promise<CorpHttpResponse> {
    return corpServiceRequest("channels", this.opts, "POST", "/whatsapp/window", payload, reqOpts);
  }

  sendTelegram(payload: { to: string; text: string }, reqOpts?: CorpRequestOptions): Promise<CorpHttpResponse> {
    return corpServiceRequest("channels", this.opts, "POST", "/telegram/send", payload, reqOpts);
  }

  recordOptOut(payload: { to: string; action: "stop" | "start" }, reqOpts?: CorpRequestOptions): Promise<CorpHttpResponse> {
    return corpServiceRequest("channels", this.opts, "POST", "/opt-out", payload, reqOpts);
  }

  listOptOuts(pagination?: CorpPaginationParams): Promise<CorpHttpResponse> {
    return corpServiceRequest("channels", this.opts, "GET", "/opt-outs", undefined, pagination);
  }

  recordReceipt(
    messageId: string,
    payload: { status: "sent" | "delivered" | "read" | "failed" },
    reqOpts?: CorpRequestOptions,
  ): Promise<CorpHttpResponse> {
    return corpServiceRequest("channels", this.opts, "POST", `/messages/${encodeURIComponent(messageId)}/receipt`, payload, reqOpts);
  }

  listMessages(pagination?: CorpPaginationParams): Promise<CorpHttpResponse> {
    return corpServiceRequest("channels", this.opts, "GET", "/messages", undefined, pagination);
  }
}

/** Env-bound client for `/mock/corp/gpu/*` (`CORP_GPU_BASE_URL` — RunPod/Lambda/Hetzner fiat GPU). */
export class GpuHttpClient {
  private readonly opts: CorpHttpClientOptions;

  constructor(opts: CorpHttpClientOptions = {}) {
    this.opts = opts;
  }

  submitJob(
    payload: {
      provider: "runpod" | "lambda" | "hetzner";
      kind?: "inference" | "training" | "eval";
      gpuType?: string;
      billingRail?: string;
      modelName?: string;
    },
    reqOpts?: CorpRequestOptions,
  ): Promise<CorpHttpResponse> {
    return corpServiceRequest("gpu", this.opts, "POST", "/jobs", payload, reqOpts);
  }

  listJobs(pagination?: CorpPaginationParams): Promise<CorpHttpResponse> {
    return corpServiceRequest("gpu", this.opts, "GET", "/jobs", undefined, pagination);
  }

  getJob(jobId: string): Promise<CorpHttpResponse> {
    return corpServiceRequest("gpu", this.opts, "GET", `/jobs/${encodeURIComponent(jobId)}`);
  }

  cancelJob(jobId: string, reqOpts?: CorpRequestOptions): Promise<CorpHttpResponse> {
    return corpServiceRequest("gpu", this.opts, "POST", `/jobs/${encodeURIComponent(jobId)}/cancel`, {}, reqOpts);
  }
}

/** Env-bound client for `/mock/corp/github/*` (`CORP_GITHUB_BASE_URL`). */
export class GithubHttpClient {
  private readonly opts: CorpHttpClientOptions;

  constructor(opts: CorpHttpClientOptions = {}) {
    this.opts = opts;
  }

  createPullRequest(
    owner: string,
    repo: string,
    payload: { title: string; body?: string; head?: string; base?: string; changedPaths: readonly string[] },
    reqOpts?: CorpRequestOptions,
  ): Promise<CorpHttpResponse> {
    return corpServiceRequest(
      "github",
      this.opts,
      "POST",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls`,
      payload,
      reqOpts,
    );
  }

  listPullRequests(owner: string, repo: string, pagination?: CorpPaginationParams): Promise<CorpHttpResponse> {
    return corpServiceRequest(
      "github",
      this.opts,
      "GET",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls`,
      undefined,
      pagination,
    );
  }

  getPullRequest(owner: string, repo: string, pullNumber: number): Promise<CorpHttpResponse> {
    return corpServiceRequest(
      "github",
      this.opts,
      "GET",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pullNumber}`,
    );
  }

  submitReview(
    owner: string,
    repo: string,
    pullNumber: number,
    payload: { reviewer: string; event: "APPROVED" | "CHANGES_REQUESTED" | "COMMENT"; body?: string },
    reqOpts?: CorpRequestOptions,
  ): Promise<CorpHttpResponse> {
    return corpServiceRequest(
      "github",
      this.opts,
      "POST",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pullNumber}/reviews`,
      payload,
      reqOpts,
    );
  }

  mergePullRequest(
    owner: string,
    repo: string,
    pullNumber: number,
    payload: Record<string, unknown> = {},
    reqOpts?: CorpRequestOptions,
  ): Promise<CorpHttpResponse> {
    return corpServiceRequest(
      "github",
      this.opts,
      "PUT",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pullNumber}/merge`,
      payload,
      reqOpts,
    );
  }

  createCheckRun(
    owner: string,
    repo: string,
    payload: { head_sha: string; name: string; status: "queued" | "in_progress" | "completed"; conclusion?: string },
    reqOpts?: CorpRequestOptions,
  ): Promise<CorpHttpResponse> {
    return corpServiceRequest(
      "github",
      this.opts,
      "POST",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/check-runs`,
      payload,
      reqOpts,
    );
  }

  updateCheckRun(
    owner: string,
    repo: string,
    checkRunId: string,
    payload: { status?: "queued" | "in_progress" | "completed"; conclusion?: string },
    reqOpts?: CorpRequestOptions,
  ): Promise<CorpHttpResponse> {
    return corpServiceRequest(
      "github",
      this.opts,
      "PATCH",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/check-runs/${encodeURIComponent(checkRunId)}`,
      payload,
      reqOpts,
    );
  }

  createDeployment(
    owner: string,
    repo: string,
    payload: { ref: string; environment?: string; trafficPct?: number },
    reqOpts?: CorpRequestOptions,
  ): Promise<CorpHttpResponse> {
    return corpServiceRequest(
      "github",
      this.opts,
      "POST",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/deployments`,
      payload,
      reqOpts,
    );
  }

  listDeployments(owner: string, repo: string, pagination?: CorpPaginationParams): Promise<CorpHttpResponse> {
    return corpServiceRequest(
      "github",
      this.opts,
      "GET",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/deployments`,
      undefined,
      pagination,
    );
  }

  recordDeploymentStatus(
    owner: string,
    repo: string,
    deploymentId: string,
    payload: { state: "pending" | "in_progress" | "success" | "failure" | "inactive"; trafficPct?: number; description?: string },
    reqOpts?: CorpRequestOptions,
  ): Promise<CorpHttpResponse> {
    return corpServiceRequest(
      "github",
      this.opts,
      "POST",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/deployments/${encodeURIComponent(deploymentId)}/statuses`,
      payload,
      reqOpts,
    );
  }
}
