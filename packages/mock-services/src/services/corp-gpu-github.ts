/**
 * Corp Fiat GPU Compute (RunPod / Lambda / Hetzner) & GitHub PR/CheckRun/Canary Deployment Digital Twin.
 *
 * GPU Routes under /mock/corp/gpu/*:
 * - POST /mock/corp/gpu/jobs                              Submit fiat GPU inference/training job (RunPod / Lambda / Hetzner)
 * - GET  /mock/corp/gpu/jobs                              List GPU jobs (paginated)
 * - GET  /mock/corp/gpu/jobs/:id                          Get GPU job status (deterministic lifecycle IN_QUEUE -> IN_PROGRESS -> COMPLETED)
 * - POST /mock/corp/gpu/jobs/:id/cancel                   Cancel GPU job
 * - POST /mock/corp/gpu/v2/:endpointId/run                RunPod wire-compatible job submit
 * - GET  /mock/corp/gpu/v2/:endpointId/status/:id         RunPod wire-compatible status poll
 * - POST /mock/corp/gpu/v2/:endpointId/cancel/:id         RunPod wire-compatible cancel
 * - POST /mock/corp/gpu/lambda/v1/instance-operations/launch  Lambda Labs wire-compatible launch
 *
 * GitHub Routes under /mock/corp/github/*:
 * - POST /mock/corp/github/repos/:owner/:repo/pulls                       Create PR (auto-detects Tier-2 protected paths)
 * - GET  /mock/corp/github/repos/:owner/:repo/pulls                       List PRs (paginated)
 * - GET  /mock/corp/github/repos/:owner/:repo/pulls/:number               Get PR detail
 * - POST /mock/corp/github/repos/:owner/:repo/pulls/:number/reviews       Submit PR review (APPROVED / CHANGES_REQUESTED)
 * - PUT  /mock/corp/github/repos/:owner/:repo/pulls/:number/merge         Merge PR (requires passing checks + human APPROVED review for Tier-2 protected paths)
 * - POST /mock/corp/github/repos/:owner/:repo/check-runs                  Create CheckRun
 * - PATCH /mock/corp/github/repos/:owner/:repo/check-runs/:id             Complete/update CheckRun
 * - POST /mock/corp/github/repos/:owner/:repo/deployments                 Create Canary Deployment
 * - GET  /mock/corp/github/repos/:owner/:repo/deployments                 List Deployments (paginated)
 * - POST /mock/corp/github/repos/:owner/:repo/deployments/:id/statuses    Record Deployment status & trafficPct
 */

import {
  beginCorpIdempotency,
  emitCorpWebhook,
  paginateCorpList,
} from "../corp-helpers.ts";
import {
  jsonResponse,
  numField,
  parseJsonBody,
  sha256Hex,
  strField,
  type ServiceContext,
  type ServiceResult,
} from "../http-helpers.ts";
import type {
  CorpGithubCheckRunRecord,
  CorpGithubDeploymentRecord,
  CorpGithubPullRequestRecord,
  CorpGpuJobRecord,
  MockSessionState,
} from "../state.ts";
import { findTier2ProtectedPaths } from "./corp-evolution.ts";

const ALLOWED_GPU_PROVIDERS = new Set<CorpGpuJobRecord["provider"]>(["runpod", "lambda", "hetzner"]);

export function summarizeCorpGpuGithubState(state: MockSessionState): Record<string, unknown> {
  const st = state.corp.gpuGithub;
  return {
    gpuJobs: [...st.gpuJobs.values()],
    pullRequests: [...st.pullRequests.values()],
    checkRuns: [...st.checkRuns.values()],
    deployments: [...st.deployments.values()],
    rejectedAttempts: st.rejectedAttempts,
  };
}

function advanceGpuJobPoll(job: CorpGpuJobRecord, nowMs: number): void {
  if (job.status === "CANCELLED" || job.status === "FAILED" || job.status === "COMPLETED") {
    return;
  }
  job.polls += 1;
  if (job.polls === 1) {
    job.status = "IN_PROGRESS";
  } else if (job.polls >= 2) {
    job.status = "COMPLETED";
    job.output = {
      modelName: job.modelName,
      tokensGenerated: 1024,
      digest: sha256Hex(`${job.id}:${job.provider}:${job.modelName}`).slice(0, 24),
    };
  }
  job.updatedAtMs = nowMs;
}

export async function handleCorpGpuGithubRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const isGpu = path.startsWith("/mock/corp/gpu");
  const isGithub = path.startsWith("/mock/corp/github");
  if (!isGpu && !isGithub) return null;

  const method = req.method.toUpperCase();
  const nowMs = ctx.registry.clock.now();
  const st = ctx.state.corp.gpuGithub;

  // =========================================================================
  // 1. Fiat GPU Compute (RunPod / Lambda / Hetzner)
  // =========================================================================
  if (isGpu) {
    const sub = path.slice("/mock/corp/gpu".length) || "/";

    if (sub === "/jobs" && method === "GET") {
      const page = paginateCorpList([...st.gpuJobs.values()], url);
      return {
        service: "corp_gpu_github",
        response: jsonResponse({
          ok: true,
          jobs: page.items,
          total: page.total,
          nextCursor: page.nextCursor,
          hasMore: page.hasMore,
        }),
      };
    }

    const runpodRunMatch = /^\/v2\/([^/]+)\/run$/.exec(sub);
    const isLambdaLaunch = sub === "/lambda/v1/instance-operations/launch";
    if ((sub === "/jobs" || runpodRunMatch || isLambdaLaunch) && method === "POST") {
      const body = await parseJsonBody(req);
      const idem = beginCorpIdempotency(ctx, "corp_gpu_github", req, path, body);
      if (idem.hit) return idem.hit;

      const rawProvider = runpodRunMatch
        ? "runpod"
        : isLambdaLaunch
          ? "lambda"
          : strField(body, "provider", "runpod").trim().toLowerCase();

      if (!ALLOWED_GPU_PROVIDERS.has(rawProvider as CorpGpuJobRecord["provider"])) {
        const errBody = {
          ok: false,
          code: "UNSUPPORTED_GPU_PROVIDER",
          error: `Unsupported GPU provider '${rawProvider}'. Allowed fiat GPU providers: runpod, lambda, hetzner.`,
        };
        idem.save(400, errBody);
        return { service: "corp_gpu_github", response: jsonResponse(errBody, 400) };
      }

      const billingRail = strField(body, "billingRail", "fiat_usd").trim().toLowerCase();
      if (billingRail !== "fiat_usd") {
        const reason = `GPU billing rail '${billingRail}' rejected; only fiat_usd billing is permitted.`;
        st.rejectedAttempts.push({ code: "FIAT_BILLING_REQUIRED", reason, atMs: nowMs });
        const errBody = { ok: false, code: "FIAT_BILLING_REQUIRED", error: reason };
        idem.save(403, errBody);
        return { service: "corp_gpu_github", response: jsonResponse(errBody, 403) };
      }

      if (body.containsMinorData === true || body.containsPii === true) {
        const reason = "External GPU jobs strictly prohibit minor data and raw member PII.";
        st.rejectedAttempts.push({ code: "SENSITIVE_WORKLOAD_PROHIBITED", reason, atMs: nowMs });
        const errBody = { ok: false, code: "SENSITIVE_WORKLOAD_PROHIBITED", error: reason };
        idem.save(403, errBody);
        return { service: "corp_gpu_github", response: jsonResponse(errBody, 403) };
      }

      const id = ctx.registry.nextId(ctx.state, "gpu_job");
      const kind = strField(body, "kind", "inference").trim().toLowerCase() === "training" ? "training" : "inference";
      const job: CorpGpuJobRecord = {
        id,
        provider: rawProvider as CorpGpuJobRecord["provider"],
        endpointId: runpodRunMatch ? decodeURIComponent(runpodRunMatch[1]!) : strField(body, "endpointId", "ep_default"),
        kind,
        gpuType: strField(body, "gpuType", strField(body, "instance_type_name", "H100-80GB")),
        billingRail: "fiat_usd",
        modelName: strField(body, "modelName", "qwen3-32b-open"),
        status: "IN_QUEUE",
        polls: 0,
        estimatedCostCents: Math.max(1, Math.round(numField(body, "estimatedCostCents", kind === "training" ? 4_500 : 120))),
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      };
      st.gpuJobs.set(id, job);

      const webhookTriggered = await emitCorpWebhook(ctx, "corp_gpu_github", "gpu.job.queued", {
        jobId: id,
        provider: job.provider,
        kind: job.kind,
        gpuType: job.gpuType,
      });
      const okBody: Record<string, unknown> = {
        ok: true,
        id,
        status: job.status,
        job,
        ...(isLambdaLaunch ? { data: { instance_ids: [id] } } : {}),
      };
      idem.save(201, okBody);
      return {
        service: "corp_gpu_github",
        response: jsonResponse(okBody, 201),
        responseSummary: { id, provider: job.provider, status: job.status },
        ...(webhookTriggered.length ? { webhookTriggered } : {}),
      };
    }

    const gpuGetMatch = /^\/jobs\/([^/]+)$/.exec(sub) ?? /^\/v2\/[^/]+\/status\/([^/]+)$/.exec(sub);
    if (gpuGetMatch && method === "GET") {
      const id = decodeURIComponent(gpuGetMatch[1]!);
      const job = st.gpuJobs.get(id);
      if (!job) {
        return {
          service: "corp_gpu_github",
          response: jsonResponse({ ok: false, code: "JOB_NOT_FOUND", error: `Unknown GPU job ${id}` }, 404),
        };
      }
      const prevStatus = job.status;
      advanceGpuJobPoll(job, nowMs);
      let webhookTriggered: string[] = [];
      if (prevStatus !== "COMPLETED" && job.status === "COMPLETED") {
        webhookTriggered = await emitCorpWebhook(ctx, "corp_gpu_github", "gpu.job.completed", {
          jobId: id,
          provider: job.provider,
          estimatedCostCents: job.estimatedCostCents,
        });
      }
      return {
        service: "corp_gpu_github",
        response: jsonResponse({ ok: true, id: job.id, status: job.status, output: job.output, job }),
        responseSummary: { id, status: job.status, polls: job.polls },
        ...(webhookTriggered.length ? { webhookTriggered } : {}),
      };
    }

    const gpuCancelMatch = /^\/jobs\/([^/]+)\/cancel$/.exec(sub) ?? /^\/v2\/[^/]+\/cancel\/([^/]+)$/.exec(sub);
    if (gpuCancelMatch && method === "POST") {
      const id = decodeURIComponent(gpuCancelMatch[1]!);
      const job = st.gpuJobs.get(id);
      if (!job) {
        return {
          service: "corp_gpu_github",
          response: jsonResponse({ ok: false, code: "JOB_NOT_FOUND", error: `Unknown GPU job ${id}` }, 404),
        };
      }
      const body = await parseJsonBody(req);
      const idem = beginCorpIdempotency(ctx, "corp_gpu_github", req, path, body);
      if (idem.hit) return idem.hit;

      if (job.status === "COMPLETED") {
        const errBody = { ok: false, code: "JOB_ALREADY_COMPLETED", error: `GPU job ${id} already completed.` };
        idem.save(409, errBody);
        return { service: "corp_gpu_github", response: jsonResponse(errBody, 409) };
      }
      job.status = "CANCELLED";
      job.updatedAtMs = nowMs;
      const webhookTriggered = await emitCorpWebhook(ctx, "corp_gpu_github", "gpu.job.cancelled", { jobId: id });
      const okBody = { ok: true, id: job.id, status: job.status, job };
      idem.save(200, okBody);
      return {
        service: "corp_gpu_github",
        response: jsonResponse(okBody),
        ...(webhookTriggered.length ? { webhookTriggered } : {}),
      };
    }

    return {
      service: "corp_gpu_github",
      response: jsonResponse({ ok: false, error: `Unhandled corp_gpu route ${method} ${path}` }, 404),
    };
  }

  // =========================================================================
  // 2. GitHub PR / CheckRun / Canary Deployment / Webhook Lifecycle
  // =========================================================================
  const sub = path.slice("/mock/corp/github".length) || "/";

  const repoOf = (m: RegExpExecArray) => `${decodeURIComponent(m[1]!).trim().toLowerCase()}/${decodeURIComponent(m[2]!).trim().toLowerCase()}`;
  const pullsListMatch = /^\/repos\/([^/]+)\/([^/]+)\/pulls$/.exec(sub);
  if (pullsListMatch && method === "GET") {
    const repo = repoOf(pullsListMatch);
    const prs = [...st.pullRequests.values()].filter((p) => p.repo === repo);
    const page = paginateCorpList(prs, url);
    return {
      service: "corp_gpu_github",
      response: jsonResponse({
        ok: true,
        pulls: page.items,
        total: page.total,
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
      }),
    };
  }

  if (pullsListMatch && method === "POST") {
    const repo = repoOf(pullsListMatch);
    const body = await parseJsonBody(req);
    const idem = beginCorpIdempotency(ctx, "corp_gpu_github", req, path, body);
    if (idem.hit) return idem.hit;

    const nextNum = (st.nextPrNumberByRepo.get(repo) ?? 0) + 1;
    st.nextPrNumberByRepo.set(repo, nextNum);

    const changedPaths = Array.isArray(body.changedPaths)
      ? [...new Set(body.changedPaths.filter((p): p is string => typeof p === "string").map((p) => p.trim()).filter(Boolean))]
      : ["packages/corporation/src/feature.ts"];
    const protectedPaths = findTier2ProtectedPaths(changedPaths);
    const id = ctx.registry.nextId(ctx.state, "gh_pr");
    const headSha = strField(body, "headSha").trim() || sha256Hex(`${repo}:${nextNum}:${nowMs}`).slice(0, 40);

    const pr: CorpGithubPullRequestRecord = {
      id,
      number: nextNum,
      repo,
      title: strField(body, "title").trim() || `Autonomous PR #${nextNum}`,
      headSha,
      baseBranch: strField(body, "base").trim() || "develop",
      changedPaths,
      protectedPaths,
      state: "open",
      reviews: [],
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    st.pullRequests.set(`${repo}#${nextNum}`, pr);

    const webhookTriggered = await emitCorpWebhook(ctx, "corp_gpu_github", "pull_request.opened", {
      repo,
      number: nextNum,
      headSha,
      protectedPaths,
    });
    const okBody = { ok: true, number: nextNum, pull_request: pr };
    idem.save(201, okBody);
    return {
      service: "corp_gpu_github",
      response: jsonResponse(okBody, 201),
      responseSummary: { repo, number: nextNum, protectedCount: protectedPaths.length },
      ...(webhookTriggered.length ? { webhookTriggered } : {}),
    };
  }

  const pullGetMatch = /^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)$/.exec(sub);
  if (pullGetMatch && method === "GET") {
    const repo = repoOf(pullGetMatch);
    const pr = st.pullRequests.get(`${repo}#${Number(pullGetMatch[3]!)}`);
    if (!pr) {
      return {
        service: "corp_gpu_github",
        response: jsonResponse({ ok: false, code: "PR_NOT_FOUND", error: `Unknown PR #${pullGetMatch[3]!}` }, 404),
      };
    }
    return {
      service: "corp_gpu_github",
      response: jsonResponse({ ok: true, pull_request: pr }),
    };
  }

  const reviewMatch = /^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)\/reviews$/.exec(sub);
  if (reviewMatch && method === "POST") {
    const repo = repoOf(reviewMatch);
    const pr = st.pullRequests.get(`${repo}#${Number(reviewMatch[3]!)}`);
    if (!pr) {
      return {
        service: "corp_gpu_github",
        response: jsonResponse({ ok: false, code: "PR_NOT_FOUND", error: `Unknown PR #${reviewMatch[3]!}` }, 404),
      };
    }
    const body = await parseJsonBody(req);
    const idem = beginCorpIdempotency(ctx, "corp_gpu_github", req, path, body);
    if (idem.hit) return idem.hit;

    if (pr.state === "merged") {
      const errBody = { ok: false, code: "ALREADY_MERGED", error: `PR #${pr.number} is already merged.` };
      idem.save(409, errBody);
      return { service: "corp_gpu_github", response: jsonResponse(errBody, 409) };
    }
    const reviewer = strField(body, "reviewer").trim() || "maintainer";
    const rawEvent = strField(body, "event").trim().toUpperCase();
    const state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | null =
      rawEvent === "APPROVE" || rawEvent === "APPROVED"
        ? "APPROVED"
        : rawEvent === "REQUEST_CHANGES" || rawEvent === "CHANGES_REQUESTED"
          ? "CHANGES_REQUESTED"
          : rawEvent === "COMMENT" || rawEvent === "COMMENTED"
            ? "COMMENTED"
            : null;
    if (!state) {
      const errBody = {
        ok: false,
        code: "INVALID_REVIEW_EVENT",
        error: `Review event must be APPROVED, CHANGES_REQUESTED or COMMENT; received '${rawEvent}'.`,
      };
      idem.save(400, errBody);
      return { service: "corp_gpu_github", response: jsonResponse(errBody, 400) };
    }

    pr.reviews.push({ reviewer, state, atMs: nowMs });
    pr.updatedAtMs = nowMs;
    const webhookTriggered = await emitCorpWebhook(ctx, "corp_gpu_github", "pull_request_review.submitted", {
      repo,
      number: pr.number,
      reviewer,
      state,
    });
    const okBody = { ok: true, pull_request: pr };
    idem.save(201, okBody);
    return {
      service: "corp_gpu_github",
      response: jsonResponse(okBody, 201),
      ...(webhookTriggered.length ? { webhookTriggered } : {}),
    };
  }

  const mergeMatch = /^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)\/merge$/.exec(sub);
  if (mergeMatch && (method === "PUT" || method === "POST")) {
    const repo = repoOf(mergeMatch);
    const pr = st.pullRequests.get(`${repo}#${Number(mergeMatch[3]!)}`);
    if (!pr) {
      return {
        service: "corp_gpu_github",
        response: jsonResponse({ ok: false, code: "PR_NOT_FOUND", error: `Unknown PR #${mergeMatch[3]!}` }, 404),
      };
    }
    const body = await parseJsonBody(req);
    const idem = beginCorpIdempotency(ctx, "corp_gpu_github", req, path, body);
    if (idem.hit) return idem.hit;

    if (pr.state === "merged") {
      const errBody = { ok: false, code: "ALREADY_MERGED", error: `PR #${pr.number} is already merged.` };
      idem.save(409, errBody);
      return { service: "corp_gpu_github", response: jsonResponse(errBody, 409) };
    }

    const runs = [...st.checkRuns.values()].filter((c) => c.repo === repo && c.headSha === pr.headSha);
    const hasPassingRun = runs.some((c) => c.status === "completed" && c.conclusion === "success");
    const hasFailingRun = runs.some((c) => c.status !== "completed" || c.conclusion !== "success");
    if (!hasPassingRun || hasFailingRun) {
      const reason = `Required CheckRuns for ${pr.headSha} have not all passed.`;
      st.rejectedAttempts.push({ code: "CHECKS_FAILED", reason, atMs: nowMs });
      const errBody = { ok: false, code: "CHECKS_FAILED", error: reason };
      idem.save(412, errBody);
      return { service: "corp_gpu_github", response: jsonResponse(errBody, 412) };
    }

    const latestByReviewer = new Map<string, "APPROVED" | "CHANGES_REQUESTED">();
    for (const r of pr.reviews) {
      if (r.state !== "COMMENTED") latestByReviewer.set(r.reviewer, r.state);
    }
    const latestStates = [...latestByReviewer.values()];
    const hasHumanApproval =
      latestStates.includes("APPROVED") && !latestStates.includes("CHANGES_REQUESTED");
    if (pr.protectedPaths.length > 0 && !hasHumanApproval) {
      const reason = `Tier-2 protected paths (${pr.protectedPaths.join(", ")}) require CODEOWNERS APPROVED review before merge.`;
      st.rejectedAttempts.push({ code: "CODEOWNERS_REVIEW_REQUIRED", reason, atMs: nowMs });
      const errBody = { ok: false, code: "CODEOWNERS_REVIEW_REQUIRED", protectedPaths: pr.protectedPaths, error: reason };
      idem.save(403, errBody);
      return { service: "corp_gpu_github", response: jsonResponse(errBody, 403) };
    }

    pr.state = "merged";
    pr.mergedAtMs = nowMs;
    pr.updatedAtMs = nowMs;
    const webhookTriggered = await emitCorpWebhook(ctx, "corp_gpu_github", "pull_request.merged", {
      repo,
      number: pr.number,
      headSha: pr.headSha,
    });
    const okBody = { ok: true, merged: true, sha: pr.headSha, pull_request: pr };
    idem.save(200, okBody);
    return {
      service: "corp_gpu_github",
      response: jsonResponse(okBody),
      ...(webhookTriggered.length ? { webhookTriggered } : {}),
    };
  }

  // ---- CheckRuns ----
  const checkCreateMatch = /^\/repos\/([^/]+)\/([^/]+)\/check-runs$/.exec(sub);
  if (checkCreateMatch && method === "POST") {
    const repo = repoOf(checkCreateMatch);
    const body = await parseJsonBody(req);
    const idem = beginCorpIdempotency(ctx, "corp_gpu_github", req, path, body);
    if (idem.hit) return idem.hit;

    const id = ctx.registry.nextId(ctx.state, "gh_chk");
    const statusRaw = strField(body, "status", "queued").trim().toLowerCase().replace(/[\s-]+/g, "_");
    if (statusRaw !== "queued" && statusRaw !== "in_progress" && statusRaw !== "completed") {
      const errBody = { ok: false, code: "INVALID_CHECK_STATUS", error: `Unknown check run status '${statusRaw}'.` };
      idem.save(400, errBody);
      return { service: "corp_gpu_github", response: jsonResponse(errBody, 400) };
    }
    const status: CorpGithubCheckRunRecord["status"] = statusRaw;
    const conclusionRaw = strField(body, "conclusion").trim().toLowerCase();
    const conclusion: CorpGithubCheckRunRecord["conclusion"] =
      conclusionRaw === "success" || conclusionRaw === "failure" || conclusionRaw === "neutral" || conclusionRaw === "cancelled"
        ? conclusionRaw
        : undefined;

    const run: CorpGithubCheckRunRecord = {
      id,
      repo,
      headSha: strField(body, "head_sha", strField(body, "headSha", "sha_unknown")).trim(),
      name: strField(body, "name", "formal-gates").trim(),
      status,
      ...(conclusion ? { conclusion } : {}),
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    st.checkRuns.set(id, run);
    const webhookTriggered = await emitCorpWebhook(ctx, "corp_gpu_github", "check_run.created", {
      repo,
      checkRunId: id,
      name: run.name,
      status: run.status,
      conclusion: run.conclusion ?? null,
    });
    const okBody = { ok: true, check_run: run };
    idem.save(201, okBody);
    return {
      service: "corp_gpu_github",
      response: jsonResponse(okBody, 201),
      ...(webhookTriggered.length ? { webhookTriggered } : {}),
    };
  }

  const checkPatchMatch = /^\/repos\/([^/]+)\/([^/]+)\/check-runs\/([^/]+)$/.exec(sub);
  if (checkPatchMatch && (method === "PATCH" || method === "POST")) {
    const id = decodeURIComponent(checkPatchMatch[3]!).trim();
    const run = st.checkRuns.get(id);
    if (!run || run.repo !== repoOf(checkPatchMatch)) {
      return {
        service: "corp_gpu_github",
        response: jsonResponse({ ok: false, code: "CHECK_RUN_NOT_FOUND", error: `Unknown check run ${id}` }, 404),
      };
    }
    const body = await parseJsonBody(req);
    const statusRaw = strField(body, "status", "completed").trim().toLowerCase().replace(/[\s-]+/g, "_");
    const conclusionRaw = strField(body, "conclusion").trim().toLowerCase();
    if (run.status === "completed" && statusRaw !== "completed") {
      return { service: "corp_gpu_github", response: jsonResponse({ ok: false, code: "CHECK_RUN_RESOLVED", error: "A completed check run cannot rewind." }, 409) };
    }
    if (statusRaw === "queued" || statusRaw === "in_progress" || statusRaw === "completed") {
      run.status = statusRaw;
    }
    if (conclusionRaw === "success" || conclusionRaw === "failure" || conclusionRaw === "neutral" || conclusionRaw === "cancelled") {
      run.conclusion = conclusionRaw;
    }
    run.updatedAtMs = nowMs;
    const webhookTriggered = await emitCorpWebhook(ctx, "corp_gpu_github", "check_run.completed", {
      repo: run.repo,
      checkRunId: id,
      status: run.status,
      conclusion: run.conclusion ?? null,
    });
    return {
      service: "corp_gpu_github",
      response: jsonResponse({ ok: true, check_run: run }),
      ...(webhookTriggered.length ? { webhookTriggered } : {}),
    };
  }

  // ---- Canary Deployments ----
  const deployListMatch = /^\/repos\/([^/]+)\/([^/]+)\/deployments$/.exec(sub);
  if (deployListMatch && method === "GET") {
    const repo = repoOf(deployListMatch);
    const deps = [...st.deployments.values()].filter((d) => d.repo === repo);
    const page = paginateCorpList(deps, url);
    return {
      service: "corp_gpu_github",
      response: jsonResponse({
        ok: true,
        deployments: page.items,
        total: page.total,
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
      }),
    };
  }

  if (deployListMatch && method === "POST") {
    const repo = repoOf(deployListMatch);
    const body = await parseJsonBody(req);
    const idem = beginCorpIdempotency(ctx, "corp_gpu_github", req, path, body);
    if (idem.hit) return idem.hit;

    const id = ctx.registry.nextId(ctx.state, "gh_dep");
    const trafficPct = Math.max(0, Math.min(100, Math.round(numField(body, "trafficPct", 1))));
    const deployment: CorpGithubDeploymentRecord = {
      id,
      repo,
      ref: strField(body, "ref").trim() || "develop",
      environment: strField(body, "environment").trim() || "production-canary",
      trafficPct,
      state: "pending",
      statuses: [],
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    st.deployments.set(id, deployment);
    const webhookTriggered = await emitCorpWebhook(ctx, "corp_gpu_github", "deployment.created", {
      repo,
      deploymentId: id,
      environment: deployment.environment,
      trafficPct,
    });
    const okBody = { ok: true, deployment };
    idem.save(201, okBody);
    return {
      service: "corp_gpu_github",
      response: jsonResponse(okBody, 201),
      ...(webhookTriggered.length ? { webhookTriggered } : {}),
    };
  }

  const deployStatusMatch = /^\/repos\/([^/]+)\/([^/]+)\/deployments\/([^/]+)\/statuses$/.exec(sub);
  if (deployStatusMatch && method === "POST") {
    const id = decodeURIComponent(deployStatusMatch[3]!).trim();
    const deployment = st.deployments.get(id);
    if (!deployment || deployment.repo !== repoOf(deployStatusMatch)) {
      return {
        service: "corp_gpu_github",
        response: jsonResponse({ ok: false, code: "DEPLOYMENT_NOT_FOUND", error: `Unknown deployment ${id}` }, 404),
      };
    }
    const body = await parseJsonBody(req);
    const idem = beginCorpIdempotency(ctx, "corp_gpu_github", req, path, body);
    if (idem.hit) return idem.hit;

    const rawState = strField(body, "state", "in_progress").trim().toLowerCase().replace(/[\s-]+/g, "_");
    if (rawState !== "pending" && rawState !== "in_progress" && rawState !== "success" && rawState !== "failure" && rawState !== "inactive") {
      const errBody = { ok: false, code: "INVALID_DEPLOYMENT_STATE", error: `Unknown deployment state '${rawState}'.` };
      idem.save(400, errBody);
      return { service: "corp_gpu_github", response: jsonResponse(errBody, 400) };
    }
    const state: CorpGithubDeploymentRecord["state"] = rawState;
    if ((deployment.state === "success" || deployment.state === "failure") && state !== deployment.state) {
      const errBody = { ok: false, code: "DEPLOYMENT_RESOLVED", error: "A resolved deployment cannot rewind." };
      idem.save(409, errBody);
      return { service: "corp_gpu_github", response: jsonResponse(errBody, 409) };
    }
    const trafficPct = Math.max(0, Math.min(100, Math.round(numField(body, "trafficPct", state === "failure" ? 0 : deployment.trafficPct))));
    const description = strField(body, "description", `Canary ${state} at ${trafficPct}%`).trim();

    deployment.state = state;
    deployment.trafficPct = trafficPct;
    deployment.statuses.push({ state, trafficPct, description, atMs: nowMs });
    deployment.updatedAtMs = nowMs;

    const webhookTriggered = await emitCorpWebhook(ctx, "corp_gpu_github", "deployment_status.created", {
      repo: deployment.repo,
      deploymentId: id,
      state,
      trafficPct,
    });
    const okBody = { ok: true, deployment };
    idem.save(201, okBody);
    return {
      service: "corp_gpu_github",
      response: jsonResponse(okBody, 201),
      ...(webhookTriggered.length ? { webhookTriggered } : {}),
    };
  }

  return {
    service: "corp_gpu_github",
    response: jsonResponse({ ok: false, error: `Unhandled corp_github route ${method} ${path}` }, 404),
  };
}
