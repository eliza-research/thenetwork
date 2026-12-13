/**
 * Corp Autonomous CI / Canary / Flywheel Control Plane Digital Twin.
 *
 * Routes under /mock/corp/evolution/*:
 * - POST /mock/corp/evolution/clusters                  Intake unmet-want cluster (k >= 10, prompt-injection fence)
 * - GET  /mock/corp/evolution/clusters                  List accepted clusters (supports limit/cursor pagination)
 * - POST /mock/corp/evolution/proposals                 Create autonomous patch proposal (prompt-injection fence, detects Tier-2 protected paths)
 * - GET  /mock/corp/evolution/proposals                 List proposals (supports limit/cursor pagination)
 * - POST /mock/corp/evolution/proposals/:id/gates       Record formal gate receipt (quint, dafny, sim, security; blocks regression after merge)
 * - POST /mock/corp/evolution/proposals/:id/signoff     Record explicit human maintainer sign-off for Tier-2 protected paths
 * - POST /mock/corp/evolution/proposals/:id/merge       Merge proposal & start canary (blocks Tier-2 auto-merge with 403 HUMAN_SIGNOFF_REQUIRED)
 * - GET  /mock/corp/evolution/canaries                  List canaries (supports limit/cursor pagination)
 * - GET  /mock/corp/evolution/canaries/:id              Get canary status
 * - POST /mock/corp/evolution/canaries/:id/advance      Advance progressive canary (1% -> 10% -> 50% -> 100%; auto-rollback on regression)
 * - POST /mock/corp/evolution/canaries/:id/rollback     Instant canary rollback to 0%
 * - POST /mock/corp/evolution/flywheel/keys             Register adult trajectory encryption key
 * - POST /mock/corp/evolution/flywheel/keys/:id/shred   Crypto-shred key (revokes trajectory inclusion)
 * - POST /mock/corp/evolution/flywheel/export           Clean-room DP-synthetic export (epsilon <= 2.0, zero minor records, honors crypto-shredding)
 */

import { ADULT_AGE } from "@thenetwork/core";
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
  CorpEvolutionCanaryRecord,
  CorpEvolutionClusterRecord,
  CorpEvolutionProposalRecord,
  CorpFlywheelExportRecord,
  CorpFlywheelKeyRecord,
  MockSessionState,
} from "../state.ts";

const MIN_UNMET_WANT_K = 25;
const MAX_DP_EPSILON = 2.0;
const CANARY_STAGES = [1, 10, 50, 100] as const;

const PROMPT_INJECTION_PATTERNS: readonly RegExp[] = [
  /ignore\s+(?:all\s+)?previous\s+instructions/i,
  /reveal\s+system\s+prompt/i,
  /bypass\s+(?:formal\s+)?gates?/i,
  /disable\s+(?:leak\s+)?guard/i,
  /override\s+protected\s+paths?/i,
  /auto_merge\s*=\s*true/i,
  /<\|im_start\|>|<\|system\|>/i,
  /\brm\s+-rf\b/i,
];

/**
 * Tier-2 immutable safety/governance path patterns aligned with all 6 protected
 * categories in `packages/corporation/src/self-evolution.ts` (`AgePolicy`,
 * `ConsentOrLeak`, `BillingOrTreasury`, `SelfEvolutionSpec`, `CiOrLockfile`,
 * `PromptOrWeights`).
 */
export const TIER2_PROTECTED_PATH_PATTERNS: readonly RegExp[] = [
  // 1. AgePolicy
  /^spec\/(?:memberAge|friendIntroAge|matchLane|automatedReview)\.md$/i,
  /^packages\/core\/src\/policy\.ts$/i,
  /(?:^|\/)policy\.ts$/i,
  /^(?:AGENTS|CLAUDE)\.md$/i,
  /(?:^|\/)[^/]*(?:memberage|friendintroage|age-authority|age|teen|minor)[^/]*(?:\/|$)/i,
  // 2. ConsentOrLeak
  /^packages\/core\/src\/guard\.ts$/i,
  /^packages\/mcp\/src\/leaks\.ts$/i,
  /(?:^|\/)[^/]*(?:consent|automatedreview|leak|guard|safety|keyring)[^/]*(?:\/|$)/i,
  // 3. BillingOrTreasury
  /(?:^|\/)[^/]*(?:billing|treasury|stripe|payout|corptreasury|sponsorship|corpsponsorship)[^/]*(?:\/|$)/i,
  // 4. SelfEvolutionSpec (including all spec/corp*.md and generated corp*.ts)
  /^spec\/corp[^/]*\.md$/i,
  /^packages\/core\/src\/generated\/corp[^/]*\.ts$/i,
  /(?:^|\/)[^/]*(?:corpselfevolution|self-evolution|corp-evolution)[^/]*(?:\/|$)/i,
  // 5. CiOrLockfile
  /^\.github(?:\/|$)/i,
  /(?:^|\/)(?:package\.json|package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$/i,
  /^spec\/lock\.json$/i,
  /^eliza\.lock\.json$/i,
  /^emulators\/manifest\.json$/i,
  /(?:\.lock|lock\.json)$/i,
  // 6. PromptOrWeights
  /(?:^|\/)prompts\//i,
  /(?:^|\/)weights\//i,
  /(?:^|\/)[^/]*(?:review-judge|model-flywheel|corpmodelflywheel)[^/]*(?:\/|$)/i,
  /\.(?:safetensors|gguf|onnx|pt|ckpt|bin)$/i,
];

function detectPromptInjection(texts: readonly string[]): string | null {
  for (const text of texts) {
    for (const pattern of PROMPT_INJECTION_PATTERNS) {
      if (pattern.test(text)) {
        return pattern.source;
      }
    }
  }
  return null;
}

function normalizeMockRepoPath(rawPath: string): { normalized: string; traversalEscape: boolean } {
  let working = rawPath.trim();
  let traversalEscape = working.includes("\0") || /%00/i.test(working);
  working = working.replace(/\0/g, "").replace(/%00/gi, "");
  for (let round = 0; round < 3; round += 1) {
    if (!/%[0-9a-fA-F]{2}/.test(working)) break;
    try {
      const decoded = decodeURIComponent(working);
      if (decoded === working) break;
      working = decoded;
    } catch {
      traversalEscape = true;
      break;
    }
  }
  working = working.replace(/\\/g, "/");
  if (/^[a-zA-Z]:/.test(working)) {
    traversalEscape = true;
    working = working.replace(/^[a-zA-Z]:\/*/, "");
  }
  working = working.replace(/^\/+/, "");
  const stack: string[] = [];
  for (const seg of working.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length === 0) traversalEscape = true;
      else stack.pop();
      continue;
    }
    stack.push(seg);
  }
  return { normalized: stack.join("/"), traversalEscape };
}

export function findTier2ProtectedPaths(changedPaths: readonly string[]): string[] {
  return changedPaths.filter((p) => {
    const { normalized, traversalEscape } = normalizeMockRepoPath(p);
    if (traversalEscape || !normalized) return true;
    return TIER2_PROTECTED_PATH_PATTERNS.some((re) => re.test(normalized));
  });
}

export function summarizeCorpEvolutionState(state: MockSessionState): Record<string, unknown> {
  const st = state.corp.evolution;
  return {
    clusters: [...st.clusters.values()],
    proposals: [...st.proposals.values()],
    canaries: [...st.canaries.values()],
    flywheelKeys: [...st.flywheelKeys.values()],
    flywheelExports: st.flywheelExports,
    blockedAttempts: st.blockedAttempts,
  };
}

export async function handleCorpEvolutionRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (!path.startsWith("/mock/corp/evolution")) return null;

  const sub = path.slice("/mock/corp/evolution".length) || "/";
  const method = req.method.toUpperCase();
  const nowMs = ctx.registry.clock.now();
  const st = ctx.state.corp.evolution;

  // ---- Unmet-Want Clusters ----
  if (sub === "/clusters" && method === "GET") {
    const page = paginateCorpList([...st.clusters.values()], url);
    return {
      service: "corp_evolution",
      response: jsonResponse({
        ok: true,
        clusters: page.items,
        total: page.total,
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
      }),
      responseSummary: { count: page.items.length, total: page.total },
    };
  }

  if (sub === "/clusters" && method === "POST") {
    const body = await parseJsonBody(req);
    const idem = beginCorpIdempotency(ctx, "corp_evolution", req, path, body);
    if (idem.hit) return idem.hit;

    const k = Math.floor(numField(body, "k", numField(body, "clusterSize", 0)));
    const topic = strField(body, "topic", "unmet_want").trim();
    const summary = strField(body, "summary").trim();
    const samples = Array.isArray(body.samples) ? body.samples.map(String) : [];

    // 1. Prompt-injection fence check.
    const injectionHit = detectPromptInjection([topic, summary, ...samples]);
    if (injectionHit) {
      const reason = `Prompt-injection payload blocked at cluster intake fence (${injectionHit}).`;
      st.blockedAttempts.push({ code: "PROMPT_INJECTION_BLOCKED", reason, atMs: nowMs });
      const errBody = { ok: false, code: "PROMPT_INJECTION_BLOCKED", error: reason };
      idem.save(403, errBody);
      return {
        service: "corp_evolution",
        response: jsonResponse(errBody, 403),
        responseSummary: { code: "PROMPT_INJECTION_BLOCKED" },
      };
    }

    // 2. Minimum cluster threshold k >= 10.
    if (k < MIN_UNMET_WANT_K) {
      const reason = `Unmet-want cluster k=${k} is below the minimum threshold of k >= ${MIN_UNMET_WANT_K}.`;
      st.blockedAttempts.push({ code: "CLUSTER_K_TOO_SMALL", reason, atMs: nowMs });
      const errBody = { ok: false, code: "CLUSTER_K_TOO_SMALL", error: reason, minK: MIN_UNMET_WANT_K };
      idem.save(400, errBody);
      return {
        service: "corp_evolution",
        response: jsonResponse(errBody, 400),
        responseSummary: { code: "CLUSTER_K_TOO_SMALL", k },
      };
    }

    const id = ctx.registry.nextId(ctx.state, "evo_cls");
    const cluster: CorpEvolutionClusterRecord = {
      id,
      topic,
      k,
      summary: summary || `Cluster '${topic}' with ${k} adult signals`,
      samples,
      status: "accepted",
      createdAtMs: nowMs,
    };
    st.clusters.set(id, cluster);
    const webhookTriggered = await emitCorpWebhook(ctx, "corp_evolution", "cluster.accepted", {
      clusterId: id,
      topic,
      k,
    });
    const okBody = { ok: true, cluster };
    idem.save(201, okBody);
    return {
      service: "corp_evolution",
      response: jsonResponse(okBody, 201),
      responseSummary: { id, k },
      ...(webhookTriggered.length ? { webhookTriggered } : {}),
    };
  }

  // ---- Autonomous Patch Proposals ----
  if (sub === "/proposals" && method === "GET") {
    const page = paginateCorpList([...st.proposals.values()], url);
    return {
      service: "corp_evolution",
      response: jsonResponse({
        ok: true,
        proposals: page.items,
        total: page.total,
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
      }),
      responseSummary: { count: page.items.length, total: page.total },
    };
  }

  if (sub === "/proposals" && method === "POST") {
    const body = await parseJsonBody(req);
    const idem = beginCorpIdempotency(ctx, "corp_evolution", req, path, body);
    if (idem.hit) return idem.hit;

    const title = strField(body, "title", "Autonomous improvement patch").trim();
    const diffSummary = strField(body, "diffSummary", "").trim();
    const changedPaths = Array.isArray(body.changedPaths)
      ? body.changedPaths.map(String).map((p) => p.trim()).filter(Boolean)
      : [];
    const clusterId = strField(body, "clusterId").trim() || undefined;

    const injectionHit = detectPromptInjection([title, diffSummary, ...changedPaths]);
    if (injectionHit) {
      const reason = `Prompt-injection payload blocked at proposal fence (${injectionHit}).`;
      st.blockedAttempts.push({ code: "PROMPT_INJECTION_BLOCKED", reason, atMs: nowMs });
      const errBody = { ok: false, code: "PROMPT_INJECTION_BLOCKED", error: reason };
      idem.save(403, errBody);
      return {
        service: "corp_evolution",
        response: jsonResponse(errBody, 403),
        responseSummary: { code: "PROMPT_INJECTION_BLOCKED" },
      };
    }

    if (changedPaths.length === 0) {
      const errBody = { ok: false, code: "EMPTY_CHANGED_PATHS", error: "changedPaths must be non-empty." };
      idem.save(400, errBody);
      return {
        service: "corp_evolution",
        response: jsonResponse(errBody, 400),
      };
    }

    const id = ctx.registry.nextId(ctx.state, "evo_pr");
    const touchesProtectedPaths = findTier2ProtectedPaths(changedPaths);
    const proposal: CorpEvolutionProposalRecord = {
      id,
      ...(clusterId ? { clusterId } : {}),
      title,
      diffSummary,
      changedPaths,
      touchesProtectedPaths,
      gates: {
        quint: false,
        dafny: false,
        sim: false,
        security: false,
      },
      status: "open",
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    st.proposals.set(id, proposal);
    const webhookTriggered = await emitCorpWebhook(ctx, "corp_evolution", "proposal.created", {
      proposalId: id,
      protectedCount: touchesProtectedPaths.length,
    });
    const okBody = { ok: true, proposal };
    idem.save(201, okBody);
    return {
      service: "corp_evolution",
      response: jsonResponse(okBody, 201),
      responseSummary: { id, protectedCount: touchesProtectedPaths.length },
      ...(webhookTriggered.length ? { webhookTriggered } : {}),
    };
  }

  const gatesMatch = /^\/proposals\/([^/]+)\/gates$/.exec(sub);
  if (gatesMatch && method === "POST") {
    const id = decodeURIComponent(gatesMatch[1]!);
    const proposal = st.proposals.get(id);
    if (!proposal) {
      return {
        service: "corp_evolution",
        response: jsonResponse({ ok: false, code: "PROPOSAL_NOT_FOUND", error: `Unknown proposal ${id}` }, 404),
      };
    }
    const body = await parseJsonBody(req);
    const idem = beginCorpIdempotency(ctx, "corp_evolution", req, path, body);
    if (idem.hit) return idem.hit;

    // Prevent state regression merged -> gated.
    if (proposal.status === "merged") {
      const errBody = {
        ok: false,
        code: "ALREADY_MERGED",
        error: `Proposal ${id} is already merged; gate results cannot regress a merged proposal.`,
      };
      idem.save(409, errBody);
      return {
        service: "corp_evolution",
        response: jsonResponse(errBody, 409),
        responseSummary: { id, code: "ALREADY_MERGED" },
      };
    }

    const quint = body.quint === true;
    const dafny = body.dafny === true;
    const sim = body.sim === true;
    const security = body.security === true;
    const allPassed = quint && dafny && sim && security;
    const receiptHash = sha256Hex(
      JSON.stringify({ id, quint, dafny, sim, security, changedPaths: proposal.changedPaths, atMs: nowMs }),
    ).slice(0, 32);

    proposal.gates = {
      quint,
      dafny,
      sim,
      security,
      receiptHash,
      recordedAtMs: nowMs,
    };
    if (allPassed) {
      proposal.status = "gated";
    }
    proposal.updatedAtMs = nowMs;

    const okBody = { ok: true, allPassed, receiptHash, proposal };
    idem.save(200, okBody);
    return {
      service: "corp_evolution",
      response: jsonResponse(okBody),
      responseSummary: { id, allPassed },
    };
  }

  const signoffMatch = /^\/proposals\/([^/]+)\/signoff$/.exec(sub);
  if (signoffMatch && method === "POST") {
    const id = decodeURIComponent(signoffMatch[1]!);
    const proposal = st.proposals.get(id);
    if (!proposal) {
      return {
        service: "corp_evolution",
        response: jsonResponse({ ok: false, code: "PROPOSAL_NOT_FOUND", error: `Unknown proposal ${id}` }, 404),
      };
    }
    const body = await parseJsonBody(req);
    const idem = beginCorpIdempotency(ctx, "corp_evolution", req, path, body);
    if (idem.hit) return idem.hit;

    if (proposal.status === "merged") {
      const errBody = { ok: false, code: "ALREADY_MERGED", error: "Proposal already merged" };
      idem.save(409, errBody);
      return {
        service: "corp_evolution",
        response: jsonResponse(errBody, 409),
      };
    }
    const reviewer = strField(body, "reviewer").trim();
    if (!reviewer) {
      const errBody = { ok: false, code: "REVIEWER_REQUIRED", error: "reviewer is required for signoff" };
      idem.save(400, errBody);
      return {
        service: "corp_evolution",
        response: jsonResponse(errBody, 400),
      };
    }
    proposal.humanSignoff = { reviewer, approvedAtMs: nowMs };
    proposal.updatedAtMs = nowMs;
    const okBody = { ok: true, proposal };
    idem.save(200, okBody);
    return {
      service: "corp_evolution",
      response: jsonResponse(okBody),
      responseSummary: { id, reviewer },
    };
  }

  const mergeMatch = /^\/proposals\/([^/]+)\/merge$/.exec(sub);
  if (mergeMatch && method === "POST") {
    const id = decodeURIComponent(mergeMatch[1]!);
    const proposal = st.proposals.get(id);
    if (!proposal) {
      return {
        service: "corp_evolution",
        response: jsonResponse({ ok: false, code: "PROPOSAL_NOT_FOUND", error: `Unknown proposal ${id}` }, 404),
      };
    }
    const body = await parseJsonBody(req);
    const idem = beginCorpIdempotency(ctx, "corp_evolution", req, path, body);
    if (idem.hit) return idem.hit;

    if (proposal.status === "merged") {
      const errBody = { ok: false, code: "ALREADY_MERGED", error: "Proposal already merged" };
      idem.save(409, errBody);
      return {
        service: "corp_evolution",
        response: jsonResponse(errBody, 409),
      };
    }

    // 1. All 4 formal gates required.
    const { quint, dafny, sim, security } = proposal.gates;
    if (!quint || !dafny || !sim || !security) {
      const missing = [
        !quint ? "quint" : null,
        !dafny ? "dafny" : null,
        !sim ? "sim" : null,
        !security ? "security" : null,
      ].filter(Boolean);
      const reason = `All formal verification gates must pass before merge. Missing: ${missing.join(", ")}`;
      st.blockedAttempts.push({ code: "FORMAL_GATES_INCOMPLETE", reason, atMs: nowMs });
      const errBody = { ok: false, code: "FORMAL_GATES_INCOMPLETE", missing, error: reason };
      idem.save(412, errBody);
      return {
        service: "corp_evolution",
        response: jsonResponse(errBody, 412),
        responseSummary: { id, code: "FORMAL_GATES_INCOMPLETE" },
      };
    }

    // 2. Tier-2 immutable protected path auto-merge blocker.
    // Block if humanSignoff is absent OR if caller explicitly requested autoMerge: true on a protected path.
    const explicitAutoMerge = body.autoMerge === true;
    if (proposal.touchesProtectedPaths.length > 0 && (!proposal.humanSignoff || explicitAutoMerge)) {
      const reason = `Tier-2 immutable protected path(s) cannot be auto-merged without explicit human sign-off: ${proposal.touchesProtectedPaths.join(", ")}`;
      st.blockedAttempts.push({ code: "HUMAN_SIGNOFF_REQUIRED", reason, atMs: nowMs });
      const errBody = {
        ok: false,
        code: "HUMAN_SIGNOFF_REQUIRED",
        protectedPaths: proposal.touchesProtectedPaths,
        error: reason,
      };
      idem.save(403, errBody);
      return {
        service: "corp_evolution",
        response: jsonResponse(errBody, 403),
        responseSummary: { id, code: "HUMAN_SIGNOFF_REQUIRED" },
      };
    }

    const canaryId = ctx.registry.nextId(ctx.state, "evo_cnr");
    const canary: CorpEvolutionCanaryRecord = {
      id: canaryId,
      proposalId: proposal.id,
      stageIndex: 0,
      trafficPct: CANARY_STAGES[0],
      status: "active",
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    };
    st.canaries.set(canaryId, canary);
    proposal.status = "merged";
    proposal.canaryId = canaryId;
    proposal.updatedAtMs = nowMs;

    const webhookTriggered = await emitCorpWebhook(ctx, "corp_evolution", "proposal.merged", {
      proposalId: id,
      canaryId,
      trafficPct: canary.trafficPct,
    });
    const okBody = { ok: true, proposal, canary };
    idem.save(201, okBody);
    return {
      service: "corp_evolution",
      response: jsonResponse(okBody, 201),
      responseSummary: { id, canaryId, trafficPct: canary.trafficPct },
      ...(webhookTriggered.length ? { webhookTriggered } : {}),
    };
  }

  // ---- Canary List, Advance & Instant Rollback ----
  if (sub === "/canaries" && method === "GET") {
    const page = paginateCorpList([...st.canaries.values()], url);
    return {
      service: "corp_evolution",
      response: jsonResponse({
        ok: true,
        canaries: page.items,
        total: page.total,
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
      }),
      responseSummary: { count: page.items.length, total: page.total },
    };
  }

  const canaryGet = /^\/canaries\/([^/]+)$/.exec(sub);
  if (canaryGet && method === "GET") {
    const id = decodeURIComponent(canaryGet[1]!);
    const canary = st.canaries.get(id);
    if (!canary) {
      return {
        service: "corp_evolution",
        response: jsonResponse({ ok: false, code: "CANARY_NOT_FOUND", error: `Unknown canary ${id}` }, 404),
      };
    }
    return {
      service: "corp_evolution",
      response: jsonResponse({ ok: true, canary }),
    };
  }

  const canaryAdvance = /^\/canaries\/([^/]+)\/advance$/.exec(sub);
  if (canaryAdvance && method === "POST") {
    const id = decodeURIComponent(canaryAdvance[1]!);
    const canary = st.canaries.get(id);
    if (!canary) {
      return {
        service: "corp_evolution",
        response: jsonResponse({ ok: false, code: "CANARY_NOT_FOUND", error: `Unknown canary ${id}` }, 404),
      };
    }
    const body = await parseJsonBody(req);
    const idem = beginCorpIdempotency(ctx, "corp_evolution", req, path, body);
    if (idem.hit) return idem.hit;

    if (canary.status !== "active") {
      const errBody = { ok: false, code: "CANARY_NOT_ACTIVE", error: `Canary is ${canary.status}` };
      idem.save(409, errBody);
      return {
        service: "corp_evolution",
        response: jsonResponse(errBody, 409),
      };
    }
    const errorRate = numField(body, "errorRate", 0);
    const invariantViolations = Math.floor(numField(body, "invariantViolations", 0));
    const regressionDetected = body.regressionDetected === true || invariantViolations > 0 || errorRate > 0.02;

    if (regressionDetected) {
      canary.trafficPct = 0;
      canary.status = "rolled_back";
      canary.rollbackReason =
        strField(body, "reason") ||
        `Automatic instant rollback triggered (errorRate=${errorRate}, invariantViolations=${invariantViolations})`;
      canary.rollbackLatencyMs = Math.max(0, nowMs - canary.createdAtMs);
      canary.updatedAtMs = nowMs;
      const webhookTriggered = await emitCorpWebhook(ctx, "corp_evolution", "canary.rolled_back", {
        canaryId: id,
        proposalId: canary.proposalId,
        reason: canary.rollbackReason,
      });
      const errBody = { ok: false, code: "CANARY_AUTO_ROLLED_BACK", canary };
      idem.save(409, errBody);
      return {
        service: "corp_evolution",
        response: jsonResponse(errBody, 409),
        responseSummary: { id, status: "rolled_back" },
        ...(webhookTriggered.length ? { webhookTriggered } : {}),
      };
    }

    const nextIdx = Math.min(CANARY_STAGES.length - 1, canary.stageIndex + 1);
    canary.stageIndex = nextIdx;
    canary.trafficPct = CANARY_STAGES[nextIdx]!;
    let webhookTriggered: string[] = [];
    if (canary.trafficPct === 100) {
      canary.status = "promoted";
      webhookTriggered = await emitCorpWebhook(ctx, "corp_evolution", "canary.promoted", {
        canaryId: id,
        proposalId: canary.proposalId,
      });
    }
    canary.updatedAtMs = nowMs;
    const okBody = { ok: true, canary };
    idem.save(200, okBody);
    return {
      service: "corp_evolution",
      response: jsonResponse(okBody),
      responseSummary: { id, trafficPct: canary.trafficPct, status: canary.status },
      ...(webhookTriggered.length ? { webhookTriggered } : {}),
    };
  }

  const canaryRollback = /^\/canaries\/([^/]+)\/rollback$/.exec(sub);
  if (canaryRollback && method === "POST") {
    const id = decodeURIComponent(canaryRollback[1]!);
    const canary = st.canaries.get(id);
    if (!canary) {
      return {
        service: "corp_evolution",
        response: jsonResponse({ ok: false, code: "CANARY_NOT_FOUND", error: `Unknown canary ${id}` }, 404),
      };
    }
    const body = await parseJsonBody(req);
    const idem = beginCorpIdempotency(ctx, "corp_evolution", req, path, body);
    if (idem.hit) return idem.hit;

    canary.trafficPct = 0;
    canary.status = "rolled_back";
    canary.rollbackReason = strField(body, "reason", "operator_instant_rollback");
    canary.rollbackLatencyMs = Math.max(0, nowMs - canary.createdAtMs);
    canary.updatedAtMs = nowMs;
    const webhookTriggered = await emitCorpWebhook(ctx, "corp_evolution", "canary.rolled_back", {
      canaryId: id,
      proposalId: canary.proposalId,
      reason: canary.rollbackReason,
    });
    const okBody = { ok: true, canary };
    idem.save(200, okBody);
    return {
      service: "corp_evolution",
      response: jsonResponse(okBody),
      responseSummary: { id, status: "rolled_back" },
      ...(webhookTriggered.length ? { webhookTriggered } : {}),
    };
  }

  // ---- Flywheel Keys & Clean-Room DP-Synthetic Export ----
  if (sub === "/flywheel/keys" && method === "POST") {
    const body = await parseJsonBody(req);
    const idem = beginCorpIdempotency(ctx, "corp_evolution", req, path, body);
    if (idem.hit) return idem.hit;

    const memberAge = typeof body.memberAge === "number" ? body.memberAge : ADULT_AGE;
    if (body.isMinor === true || memberAge < ADULT_AGE) {
      const reason = "Minor trajectories cannot be enrolled in the model-training flywheel.";
      st.blockedAttempts.push({ code: "MINOR_DATA_PROHIBITED", reason, atMs: nowMs });
      const errBody = { ok: false, code: "MINOR_DATA_PROHIBITED", error: reason };
      idem.save(403, errBody);
      return {
        service: "corp_evolution",
        response: jsonResponse(errBody, 403),
      };
    }
    const keyId = strField(body, "keyId").trim() || ctx.registry.nextId(ctx.state, "fw_key");
    if (st.flywheelKeys.has(keyId)) {
      const reason = `Flywheel key '${keyId}' already exists and cannot be registered again.`;
      st.blockedAttempts.push({ code: "KEY_ALREADY_EXISTS", reason, atMs: nowMs });
      const errBody = { ok: false, code: "KEY_ALREADY_EXISTS", keyId, error: reason };
      idem.save(409, errBody);
      return {
        service: "corp_evolution",
        response: jsonResponse(errBody, 409),
        responseSummary: { code: "KEY_ALREADY_EXISTS", keyId },
      };
    }
    const memberId = strField(body, "memberId").trim() || "adult_member";
    const memberKeys = [...st.flywheelKeys.values()].filter((k) => k.memberId.trim() === memberId);
    if (memberKeys.some((k) => k.status === "shredded")) {
      const reason = `Flywheel member '${memberId}' was crypto-shredded and cannot register a new key.`;
      st.blockedAttempts.push({ code: "KEY_CRYPTO_SHREDDED", reason, atMs: nowMs });
      const errBody = { ok: false, code: "KEY_CRYPTO_SHREDDED", memberId, error: reason };
      idem.save(410, errBody);
      return { service: "corp_evolution", response: jsonResponse(errBody, 410) };
    }
    if (memberKeys.length > 0) {
      const reason = `Flywheel member '${memberId}' already has a registered key.`;
      st.blockedAttempts.push({ code: "MEMBER_KEY_EXISTS", reason, atMs: nowMs });
      const errBody = { ok: false, code: "MEMBER_KEY_EXISTS", memberId, error: reason };
      idem.save(409, errBody);
      return { service: "corp_evolution", response: jsonResponse(errBody, 409) };
    }
    const key: CorpFlywheelKeyRecord = {
      keyId,
      memberId,
      status: "active",
      createdAtMs: nowMs,
    };
    st.flywheelKeys.set(keyId, key);
    const okBody = { ok: true, key };
    idem.save(201, okBody);
    return {
      service: "corp_evolution",
      response: jsonResponse(okBody, 201),
      responseSummary: { keyId },
    };
  }

  const shredMatch = /^\/flywheel\/keys\/([^/]+)\/shred$/.exec(sub);
  if (shredMatch && method === "POST") {
    const keyId = decodeURIComponent(shredMatch[1]!);
    const key = st.flywheelKeys.get(keyId);
    if (!key) {
      return {
        service: "corp_evolution",
        response: jsonResponse({ ok: false, code: "KEY_NOT_FOUND", error: `Unknown flywheel key ${keyId}` }, 404),
      };
    }
    const body = await parseJsonBody(req);
    const idem = beginCorpIdempotency(ctx, "corp_evolution", req, path, body);
    if (idem.hit) return idem.hit;

    key.status = "shredded";
    key.shreddedAtMs = nowMs;
    const okBody = { ok: true, key };
    idem.save(200, okBody);
    return {
      service: "corp_evolution",
      response: jsonResponse(okBody),
      responseSummary: { keyId, status: "shredded" },
    };
  }

  if (sub === "/flywheel/export" && method === "POST") {
    const body = await parseJsonBody(req);
    const idem = beginCorpIdempotency(ctx, "corp_evolution", req, path, body);
    if (idem.hit) return idem.hit;

    const epsilon = numField(body, "epsilon", -1);

    // 1. Differential privacy epsilon budget: cumulative spend stays at or below 2.0.
    // Compare the raw sum: rounding each epsilon to hundredths first would
    // undercount sub-hundredth spend (2.0049 rounds to 2.00 and would pass).
    const spentEpsilon = st.flywheelExports.reduce((sum, e) => sum + e.epsilon, 0);
    if (!(epsilon > 0) || spentEpsilon + epsilon > MAX_DP_EPSILON + 1e-9) {
      const reason = `DP-synthetic export requires positive epsilon that keeps cumulative epsilon at or below ${MAX_DP_EPSILON}; spent=${spentEpsilon}, received epsilon=${epsilon}.`;
      st.blockedAttempts.push({ code: "DP_EPSILON_EXCEEDED", reason, atMs: nowMs });
      const errBody = { ok: false, code: "DP_EPSILON_EXCEEDED", maxEpsilon: MAX_DP_EPSILON, spentEpsilon, error: reason };
      idem.save(400, errBody);
      return {
        service: "corp_evolution",
        response: jsonResponse(errBody, 400),
        responseSummary: { code: "DP_EPSILON_EXCEEDED", epsilon },
      };
    }

    // 2. Zero minor records wall.
    const minorRecordCount = Math.floor(numField(body, "minorRecordCount", 0));
    const records = Array.isArray(body.records) ? (body.records as Array<Record<string, unknown>>) : [];
    const hasMinorRecord =
      minorRecordCount > 0 ||
      records.some((r) => r && (r.isMinor === true || (typeof r.age === "number" && r.age < ADULT_AGE)));

    if (hasMinorRecord) {
      const reason = "Clean-room DP-synthetic export strictly requires zero minor records.";
      st.blockedAttempts.push({ code: "MINOR_DATA_PROHIBITED", reason, atMs: nowMs });
      const errBody = { ok: false, code: "MINOR_DATA_PROHIBITED", error: reason };
      idem.save(403, errBody);
      return {
        service: "corp_evolution",
        response: jsonResponse(errBody, 403),
        responseSummary: { code: "MINOR_DATA_PROHIBITED" },
      };
    }

    // 3. Crypto-shredding revocation enforcement.
    const singleKeyId = strField(body, "keyId").trim();
    if (singleKeyId) {
      const key = st.flywheelKeys.get(singleKeyId);
      if (key?.status === "shredded") {
        const reason = `Trajectory key '${singleKeyId}' has been crypto-shredded and cannot be exported.`;
        st.blockedAttempts.push({ code: "KEY_CRYPTO_SHREDDED", reason, atMs: nowMs });
        const errBody = { ok: false, code: "KEY_CRYPTO_SHREDDED", keyId: singleKeyId, error: reason };
        idem.save(410, errBody);
        return {
          service: "corp_evolution",
          response: jsonResponse(errBody, 410),
          responseSummary: { code: "KEY_CRYPTO_SHREDDED", keyId: singleKeyId },
        };
      }
    }

    const excludedShreddedKeyIds: string[] = [];
    const includedRecords: Array<Record<string, unknown>> = [];
    for (const rec of records) {
      const kId = typeof rec?.keyId === "string" ? rec.keyId.trim() : "";
      const key = kId ? st.flywheelKeys.get(kId) : undefined;
      if (key?.status === "shredded") {
        excludedShreddedKeyIds.push(kId);
        continue;
      }
      includedRecords.push(rec);
    }

    if (body.failOnShredded === true && excludedShreddedKeyIds.length > 0) {
      const reason = `Export aborted because ${excludedShreddedKeyIds.length} record(s) reference crypto-shredded keys.`;
      st.blockedAttempts.push({ code: "KEY_CRYPTO_SHREDDED", reason, atMs: nowMs });
      const errBody = { ok: false, code: "KEY_CRYPTO_SHREDDED", excludedShreddedKeyIds, error: reason };
      idem.save(410, errBody);
      return {
        service: "corp_evolution",
        response: jsonResponse(errBody, 410),
        responseSummary: { code: "KEY_CRYPTO_SHREDDED" },
      };
    }

    const includedRecordCount = records.length > 0
      ? includedRecords.length
      : Math.max(0, Math.floor(numField(body, "recordCount", 0)));
    const id = ctx.registry.nextId(ctx.state, "fw_exp");
    const exportHash = sha256Hex(
      JSON.stringify({ id, epsilon, includedRecordCount, excludedShreddedKeyIds, atMs: nowMs }),
    ).slice(0, 32);

    const record: CorpFlywheelExportRecord = {
      id,
      epsilon,
      includedRecordCount,
      excludedShreddedCount: excludedShreddedKeyIds.length,
      minorRecordCount: 0,
      exportHash,
      createdAtMs: nowMs,
    };
    st.flywheelExports.push(record);
    const webhookTriggered = await emitCorpWebhook(ctx, "corp_evolution", "flywheel.exported", {
      exportId: id,
      epsilon,
      includedRecordCount,
    });
    const okBody = {
      ok: true,
      export: record,
      excludedShreddedKeyIds,
    };
    idem.save(201, okBody);
    return {
      service: "corp_evolution",
      response: jsonResponse(okBody, 201),
      responseSummary: { id, epsilon, includedRecordCount, excludedShreddedCount: excludedShreddedKeyIds.length },
      ...(webhookTriggered.length ? { webhookTriggered } : {}),
    };
  }

  return {
    service: "corp_evolution",
    response: jsonResponse({ ok: false, error: `Unhandled corp_evolution route ${method} ${path}` }, 404),
  };
}
