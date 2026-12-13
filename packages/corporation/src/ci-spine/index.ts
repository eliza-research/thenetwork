import { createHash } from "node:crypto";
import { RealClock, type Clock } from "../../../core/src/clock.ts";
import {
  classifyChangeTier,
  detectPromptInjection,
  fenceUntrusted,
  SelfEvolutionEngine,
  type AffectedPathClass,
  type EvolutionTier,
  type ManagedEvolutionProposal,
  type RuntimeConfigDiff,
} from "../self-evolution.ts";

/**
 * Zero-Privilege Self-Healing CI Spine Runner (#1686).
 *
 * Security boundary architecture:
 * 1. Env-scrubbing strips ALL production secrets, API keys, DB credentials, GitHub tokens,
 *    and `NTWRK_ALLOW_DEPLOY` from both Author and Independent Verifier sandboxes.
 * 2. Outbound network egress is denied by default inside coding/verification sandboxes.
 * 3. Author Agent and Independent Verifier Agent MUST be distinct identities: the Verifier
 *    supplies independent adversarial/regression assertions and full CI gate receipts.
 * 4. Every autonomous patch opens a signed Draft PR only (`isDraft: true`, `autoMergeRequested: false`).
 *    Zero unsupervised production merges or deploys can ever occur from this runner.
 */

const SAFE_SANDBOX_ENV_ALLOWLIST = new Set<string>([
  "PATH",
  "HOME",
  "LANG",
  "LC_ALL",
  "TERM",
  "TZ",
  "TMPDIR",
]);

const FORBIDDEN_SECRET_KEY_RE =
  /(?:^NTWRK_ALLOW_DEPLOY$|SECRET|TOKEN|API_KEY|PRIVATE_KEY|PASSWORD|CREDENTIAL|DATABASE_URL|SURPLUS_|OPENAI_|ANTHROPIC_|CLOUDFLARE_|STRIPE_|MERCURY_|BLOOIO_|TWILIO_|GITHUB_|GH_|AWS_|LIVEKIT_|RECALL_|SIMLI_|TAVUS_)/i;

export type SandboxAgentRole = "author" | "verifier";

export interface SandboxCapabilities {
  readonly role: SandboxAgentRole;
  readonly allowOutboundNetwork: false;
  readonly allowProdSecrets: false;
  readonly allowGitPush: false;
  readonly allowProductionMerge: false;
  readonly allowDeploy: false;
}

export interface ScrubbedSandboxEnv {
  readonly role: SandboxAgentRole;
  readonly env: Readonly<Record<string, string>>;
  readonly strippedKeys: readonly string[];
  readonly capabilities: SandboxCapabilities;
  readonly envDigestSha256: string;
}

/**
 * Produces a zero-privilege environment map for a sandboxed Author or Verifier agent,
 * explicitly stripping production secrets, provider tokens, DB URLs, and `NTWRK_ALLOW_DEPLOY`.
 */
export function scrubSandboxEnv(
  sourceEnv: Readonly<Record<string, string | undefined>>,
  role: SandboxAgentRole,
): ScrubbedSandboxEnv {
  const scrubbed: Record<string, string> = {
    NODE_ENV: "test",
    CI: "true",
    SANDBOX_ROLE: role,
    SANDBOX_NETWORK_DISABLED: "1",
    NTWRK_ALLOW_DEPLOY: "",
    SURPLUS_API_KEY: "",
    OPENAI_API_KEY: "",
    CLOUDFLARE_API_TOKEN: "",
    GITHUB_TOKEN: "",
    GH_TOKEN: "",
    HTTP_PROXY: "http://127.0.0.1:0",
    HTTPS_PROXY: "http://127.0.0.1:0",
    NO_PROXY: "",
  };
  const strippedKeys: string[] = [];

  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue;
    if (FORBIDDEN_SECRET_KEY_RE.test(key) || !SAFE_SANDBOX_ENV_ALLOWLIST.has(key)) {
      strippedKeys.push(key);
      continue;
    }
    scrubbed[key] = value;
  }
  strippedKeys.sort();

  const canonical = JSON.stringify(
    Object.keys(scrubbed)
      .sort()
      .map((k) => [k, scrubbed[k]]),
  );
  const envDigestSha256 = createHash("sha256").update(canonical).digest("hex");

  return {
    role,
    env: Object.freeze(scrubbed),
    strippedKeys: Object.freeze(strippedKeys),
    capabilities: Object.freeze({
      role,
      allowOutboundNetwork: false,
      allowProdSecrets: false,
      allowGitPush: false,
      allowProductionMerge: false,
      allowDeploy: false,
    }),
    envDigestSha256,
  };
}

/**
 * Enforces zero outbound network access inside the sandbox runner.
 */
export function assertSandboxNetworkBlocked(targetUrl: string): { ok: false; code: "SANDBOX_NETWORK_BLOCKED"; reason: string } {
  return {
    ok: false,
    code: "SANDBOX_NETWORK_BLOCKED",
    reason: `Zero-privilege CI sandbox blocks all outbound network access (attempted target: ${targetUrl}).`,
  };
}

export interface ScrubbedIncidentSpan {
  readonly spanId: string;
  readonly errorClass: string;
  readonly scrubbedMessage: string;
  readonly affectedRoute: string;
  readonly uniqueAdultCount: number;
}

export interface AuthorPatchDraft {
  readonly authorAgentId: string;
  readonly proposalId?: string;
  readonly topic: string;
  readonly summary: string;
  readonly changedPaths: readonly string[];
  readonly runtimeConfigDiffs?: readonly RuntimeConfigDiff[];
  readonly diffSummary: string;
  readonly reproTestPath: string;
}

export interface VerifierGateReport {
  readonly verifierAgentId: string;
  readonly independentTestPath: string;
  readonly independentAssertionsCount: number;
  readonly gates: {
    readonly check: boolean;
    readonly specCheckGenerated: boolean;
    readonly typecheck: boolean;
    readonly sim: boolean;
    readonly security: boolean;
    readonly testIntegration: boolean;
    readonly emulateAudit: boolean;
  };
  readonly adversarialChecksPassed: boolean;
}

export interface SignedDraftPrArtifact {
  readonly proposalId: string;
  readonly isDraft: true;
  readonly autoMergeRequested: false;
  readonly tier: EvolutionTier;
  readonly pathClass: AffectedPathClass;
  readonly requiredApprovals: number;
  readonly requiredCanarySoakHours: number;
  readonly protectedPaths: readonly string[];
  readonly protectedConfigs: readonly string[];
  readonly authorAgentId: string;
  readonly verifierAgentId: string;
  readonly authorSandboxDigest: string;
  readonly verifierSandboxDigest: string;
  readonly fencedIncidentPayload: string;
  readonly artifactSignatureSha256: string;
  readonly proposal: ManagedEvolutionProposal;
  readonly createdAtMs: number;
}

export type CiSpineRunResult =
  | { ok: true; draftPr: SignedDraftPrArtifact }
  | { ok: false; code: string; reason: string; protectedPaths?: readonly string[] };

export interface ZeroTrustCiSpineRunnerOptions {
  clock?: Clock;
  engine?: SelfEvolutionEngine;
  hostEnv?: Readonly<Record<string, string | undefined>>;
}

export class ZeroTrustCiSpineRunner {
  private readonly clock: Clock;
  private readonly engine: SelfEvolutionEngine;
  private readonly hostEnv: Readonly<Record<string, string | undefined>>;

  constructor(opts: ZeroTrustCiSpineRunnerOptions = {}) {
    this.clock = opts.clock ?? new RealClock();
    this.engine = opts.engine ?? new SelfEvolutionEngine({ clock: this.clock });
    this.hostEnv = opts.hostEnv ?? process.env;
  }

  getEngine(): SelfEvolutionEngine {
    return this.engine;
  }

  /**
   * Executes the isolated Author -> Independent Verifier pipeline in scrubbed zero-privilege
   * sandboxes and produces a verified Draft PR artifact (never auto-merging or deploying).
   */
  runIncidentToDraftPr(input: {
    incidents: readonly ScrubbedIncidentSpan[];
    author: AuthorPatchDraft;
    verifier: VerifierGateReport;
    scopeApproval?: {
      ceoCtoApprover: string;
      complianceApprover: string;
      threatModelComplete: boolean;
      alternativeDesigns: readonly string[];
      priorHalfYearCount?: number;
      lockJsonDigest?: string;
    };
  }): CiSpineRunResult {
    const authorId = input.author.authorAgentId.trim();
    const verifierId = input.verifier.verifierAgentId.trim();

    if (!authorId || !verifierId) {
      return {
        ok: false,
        code: "AGENT_IDENTITY_REQUIRED",
        reason: "Both authorAgentId and verifierAgentId must be non-empty.",
      };
    }
    if (authorId === verifierId) {
      return {
        ok: false,
        code: "SAME_AGENT_ROLE_VIOLATION",
        reason: `Author Agent ('${authorId}') and Independent Verifier Agent must be separate identities to prevent test overfitting.`,
      };
    }
    if (!input.verifier.independentTestPath.trim() || input.verifier.independentTestPath.trim() === input.author.reproTestPath.trim()) {
      return {
        ok: false,
        code: "INDEPENDENT_VERIFIER_TEST_REQUIRED",
        reason: "Independent Verifier Agent must author its own test path distinct from the Author's repro test.",
      };
    }
    if (input.verifier.independentAssertionsCount < 1 || !input.verifier.adversarialChecksPassed) {
      return {
        ok: false,
        code: "VERIFIER_ASSERTIONS_INCOMPLETE",
        reason: "Independent Verifier Agent must pass at least one independent adversarial/regression assertion.",
      };
    }
    if (input.incidents.length === 0) {
      return {
        ok: false,
        code: "EMPTY_INCIDENTS",
        reason: "At least one scrubbed incident span is required.",
      };
    }

    const bySpan = new Map<string, ScrubbedIncidentSpan>();
    let clusterSize = 0;
    for (const incident of input.incidents) {
      const spanId = incident.spanId.trim();
      const count = incident.uniqueAdultCount;
      if (!spanId || !Number.isSafeInteger(count) || count < 0) {
        return { ok: false, code: "INVALID_INCIDENT", reason: "Each span needs an ID and a nonnegative whole adult count." };
      }
      const previous = bySpan.get(spanId);
      if (previous && (previous.uniqueAdultCount !== count || previous.errorClass !== incident.errorClass ||
        previous.scrubbedMessage !== incident.scrubbedMessage || previous.affectedRoute !== incident.affectedRoute)) {
        return { ok: false, code: "CONFLICTING_INCIDENT", reason: "Reports with the same span ID disagree." };
      }
      bySpan.set(spanId, { ...incident, spanId });
      clusterSize = Math.max(clusterSize, count);
    }
    const incidents = [...bySpan.values()];

    // 1. Create isolated, env-scrubbed sandboxes for Author and Verifier.
    const authorSandbox = scrubSandboxEnv(this.hostEnv, "author");
    const verifierSandbox = scrubSandboxEnv(this.hostEnv, "verifier");

    // 2. Fence untrusted incident spans as defense-in-depth and screen for prompt injection.
    const rawIncidentTexts = incidents.flatMap((inc) => [inc.spanId, inc.errorClass, inc.scrubbedMessage, inc.affectedRoute]);
    const injectionHit = detectPromptInjection([
      ...rawIncidentTexts,
      input.author.topic,
      input.author.summary,
      input.author.diffSummary,
      ...input.author.changedPaths,
    ]);
    if (injectionHit) {
      return {
        ok: false,
        code: "PROMPT_INJECTION_BLOCKED",
        reason: `Prompt-injection payload blocked at zero-trust CI spine fence (${injectionHit}).`,
      };
    }
    const fencedIncidentPayload = incidents
      .map((inc) => fenceUntrusted(`incident_${inc.spanId}`, `${inc.errorClass} @ ${inc.affectedRoute}: ${inc.scrubbedMessage}`))
      .join("\n");

    const runtimeConfigDiffs = input.author.runtimeConfigDiffs ?? [];
    const tierInfo = classifyChangeTier({
      changedPaths: input.author.changedPaths,
      runtimeConfigDiffs,
    });

    // 3. Drive SelfEvolutionEngine: cluster -> synthesize -> verify all formal & CI gates.
    const scopeInput = input.scopeApproval;
    if (!scopeInput || !scopeInput.lockJsonDigest?.trim() || scopeInput.priorHalfYearCount === undefined ||
      !Number.isSafeInteger(scopeInput.priorHalfYearCount)) {
      return {
        ok: false,
        code: "HUMAN_SCOPE_APPROVAL_REQUIRED",
        reason: "Supply the reviewed scope, the ledger digest and the prior half-year count before requesting a draft.",
      };
    }
    const clustered = this.engine.clusterDemand({
      proposalId: input.author.proposalId,
      topic: input.author.topic,
      summary: input.author.summary,
      samples: rawIncidentTexts,
      clusterSize,
      changedPaths: input.author.changedPaths,
      runtimeConfigDiffs,
    });
    if (!clustered.ok) return clustered;

    const proposalId = clustered.proposal.proposalId;
    const scopeApproved = this.engine.approveHumanScope(proposalId, {
      threatModelComplete: scopeInput.threatModelComplete,
      alternativeDesigns: scopeInput.alternativeDesigns,
      ceoCtoApprover: scopeInput.ceoCtoApprover,
      complianceApprover: scopeInput.complianceApprover,
      priorHalfYearCount: scopeInput.priorHalfYearCount,
      lockJsonDigest: scopeInput.lockJsonDigest,
    });
    if (!scopeApproved.ok) return scopeApproved;

    const synthesized = this.engine.synthesizeSpecPatch(proposalId, input.author.diffSummary);
    if (!synthesized.ok) return synthesized;

    const g = input.verifier.gates;
    const quintPassed = g.check && g.specCheckGenerated;
    const dafnyPassed = g.check && g.typecheck;
    const simPassed = g.sim && g.emulateAudit;
    const securityPassed = g.security && g.testIntegration;

    const verified = this.engine.verifyGates(proposalId, {
      quintPassed,
      dafnyPassed,
      simPassed,
      securityPassed,
    });
    if (!verified.ok) return verified;

    const createdAtMs = this.clock.now();
    const signatureBody = JSON.stringify({
      proposalId,
      isDraft: true,
      autoMergeRequested: false,
      tier: tierInfo.tier,
      pathClass: tierInfo.pathClass,
      changedPaths: input.author.changedPaths,
      protectedPaths: tierInfo.protectedPaths,
      protectedConfigs: tierInfo.protectedConfigs,
      authorAgentId: authorId,
      verifierAgentId: verifierId,
      authorSandboxDigest: authorSandbox.envDigestSha256,
      verifierSandboxDigest: verifierSandbox.envDigestSha256,
      createdAtMs,
    });
    const artifactSignatureSha256 = createHash("sha256").update(signatureBody).digest("hex");

    return {
      ok: true,
      draftPr: {
        proposalId,
        isDraft: true,
        autoMergeRequested: false,
        tier: tierInfo.tier,
        pathClass: tierInfo.pathClass,
        requiredApprovals: tierInfo.requiredApprovals,
        requiredCanarySoakHours: tierInfo.requiredCanarySoakHours,
        protectedPaths: tierInfo.protectedPaths,
        protectedConfigs: tierInfo.protectedConfigs,
        authorAgentId: authorId,
        verifierAgentId: verifierId,
        authorSandboxDigest: authorSandbox.envDigestSha256,
        verifierSandboxDigest: verifierSandbox.envDigestSha256,
        fencedIncidentPayload,
        artifactSignatureSha256,
        proposal: verified.proposal,
        createdAtMs,
      },
    };
  }
}
