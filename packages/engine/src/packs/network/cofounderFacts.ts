import { isBusinessDomain, type AppId, type MemberId } from "@thenetwork/core";
import {
  cofounderFactsFit, unstatedCofounderFacts, type CofounderCommitment, type CofounderFacts, type CofounderIdea, type CofounderImportance, type CofounderRisk, type CofounderRole, type CofounderStage,
} from "../../../../core/src/generated/cofounderIntent.ts";
import { standingFacetReadable } from "../../../../core/src/generated/memberStanding.ts";
import type { EntityTags } from "../../match/profile.ts";
import type { World } from "../../world.ts";

const ROLE: Readonly<Record<string, CofounderRole>> = {
  technical: "TechnicalCofounder",
  business: "BusinessCofounder",
  product_design: "ProductDesignCofounder",
  product: "ProductDesignCofounder",
  design: "ProductDesignCofounder",
  gtm_ops: "GtmOpsCofounder",
  gtm: "GtmOpsCofounder",
  ops: "GtmOpsCofounder",
  generalist: "BusinessCofounder",
  both: "BothRoles",
};
const COMMITMENT: Readonly<Record<string, CofounderCommitment>> = {
  full_time_now: "FullTimeNow",
  part_time: "PartTimeNow",
  nights_and_weekends: "NightsAndWeekends",
  nights_weekends: "NightsAndWeekends",
  full_time_later: "FullTimeLater",
  exploring: "Exploring",
};
const IDEA: Readonly<Record<string, CofounderIdea>> = { has_idea: "HasIdea", open: "OpenToIdea", either: "IdeaEither" };
const STAGE: Readonly<Record<string, CofounderStage>> = {
  idea: "IdeaStage",
  prototype: "PrototypeStage",
  launched: "LaunchedStage",
  revenue: "RevenueStage",
};
const RISK: Readonly<Record<string, CofounderRisk>> = {
  bootstrapped: "BootstrappedRisk",
  venture: "VentureScaleRisk",
  venture_scale: "VentureScaleRisk",
  either: "EitherRisk",
};
const COMMITMENT_TAG: Readonly<Record<CofounderCommitment, string>> = {
  FullTimeNow: "full_time_now",
  PartTimeNow: "part_time",
  NightsAndWeekends: "nights_and_weekends",
  FullTimeLater: "full_time_later",
  Exploring: "exploring",
  CommitmentUnstated: "",
};
const STAGE_TAG: Readonly<Record<CofounderStage, string>> = {
  IdeaStage: "idea",
  PrototypeStage: "prototype",
  LaunchedStage: "launched",
  RevenueStage: "revenue",
  StageUnstated: "",
};
const RISK_TAG: Readonly<Record<CofounderRisk, string>> = {
  BootstrappedRisk: "bootstrapped",
  VentureScaleRisk: "venture",
  EitherRisk: "either",
  RiskUnstated: "",
};

export function cofounderFactsOf(w: World, id: MemberId, app: AppId): CofounderFacts {
  const tags = (w.get(id)?.match ?? [])
    .filter(f => (isBusinessDomain(app) ? isBusinessDomain(f.app ?? app) : (f.app ?? app) === app)
      && standingFacetReadable(f.scope, f.provenance, f.confirmedByMember === true, f.sensitive !== undefined, f.inferred === true))
    .flatMap(f => f.tags);
  const entityTags = w.input.entityTags?.[id] ?? [];
  const value = (prefix: string) => tags.find(t => t.startsWith(prefix))?.slice(prefix.length) ?? "";
  const importance = (field: string): CofounderImportance =>
    tags.includes(`cofounder:must:${field}`) ? "MustHave" : tags.includes(`cofounder:prefer:${field}`) ? "Preference" : "DoNotMind";
  const remoteFromFacet = tags.includes("cofounder:remote:ok") || tags.includes("cofounder:remote:yes") || tags.includes("cofounder:remote_ok") || tags.includes("work_mode:remote") || tags.includes("work_mode:remote_only");
  const remoteFromEntity = entityTags.some(t => t.privacyScope !== "agent_private"
    && (t.tagId === "work_mode:remote" || t.tagId === "work_mode:remote_only") && (t.polarity === "has" || t.polarity === "wants" || t.polarity === "offers"));
  // An explicit refusal wins over generic remote-work signals: the intake writes
  // cofounder:remote:no for "not remote", and a work_mode:remote tag from a job
  // context must not reopen cross-city cofounder matching against that answer.
  const remoteRefused = tags.includes("cofounder:remote:no") || tags.includes("cofounder:remote:false")
    || tags.includes("work_mode:in_person_only")
    || entityTags.some(t => t.privacyScope !== "agent_private" && (
      (t.tagId === "work_mode:in_person_only" && (t.polarity === "has" || t.polarity === "wants" || t.polarity === "offers"))
      || ((t.tagId === "work_mode:remote" || t.tagId === "work_mode:remote_only") && t.polarity === "avoids")));
  return {
    ...unstatedCofounderFacts,
    role: ROLE[value("cofounder:role:")] ?? "RoleUnstated", roleImportance: importance("role"),
    commitment: COMMITMENT[value("cofounder:commitment:")] ?? "CommitmentUnstated", commitmentImportance: importance("commitment"),
    idea: IDEA[value("cofounder:idea:")] ?? "IdeaUnstated", ideaImportance: importance("idea"),
    stage: STAGE[value("cofounder:stage:")] ?? "StageUnstated", stageImportance: importance("stage"),
    risk: RISK[value("cofounder:risk:")] ?? "RiskUnstated", riskImportance: importance("risk"),
    remoteOk: !remoteRefused && (remoteFromFacet || remoteFromEntity),
  };
}

export function cofounderRemoteOk(w: World, id: MemberId, app: AppId): boolean {
  return cofounderFactsOf(w, id, app).remoteOk;
}

export function cofounderMustHavesFit(w: World, a: MemberId, b: MemberId, app: AppId): boolean {
  const fa = cofounderFactsOf(w, a, app);
  const fb = cofounderFactsOf(w, b, app);
  if (!cofounderFactsFit(fa, fb)) return false;
  const homeA = w.get(a)?.m.homeCity;
  const homeB = w.get(b)?.m.homeCity;
  if (homeA && homeB && homeA !== homeB && !(fa.remoteOk && fb.remoteOk)) return false;
  return true;
}

export function cofounderFactTags(f: CofounderFacts): Pick<EntityTags, "offers" | "seeks"> {
  const offers: string[] = [], seeks: string[] = [];
  const rated = (i: CofounderImportance) => i !== "DoNotMind";
  if (f.role === "TechnicalCofounder" || f.role === "BothRoles") offers.push("cofounder_role:technical");
  if (f.role === "BusinessCofounder" || f.role === "BothRoles") offers.push("cofounder_role:business");
  if (f.role === "ProductDesignCofounder" || f.role === "BothRoles") offers.push("cofounder_role:product_design");
  if (f.role === "GtmOpsCofounder" || f.role === "BothRoles") offers.push("cofounder_role:gtm_ops");
  if (f.commitment !== "CommitmentUnstated") offers.push(`cofounder_commitment:${COMMITMENT_TAG[f.commitment]}`);
  if (f.idea === "HasIdea" || f.idea === "IdeaEither") offers.push("cofounder_idea:has_idea");
  if (f.idea === "OpenToIdea" || f.idea === "IdeaEither") offers.push("cofounder_idea:open");
  if (f.stage !== "StageUnstated") offers.push(`cofounder_stage:${STAGE_TAG[f.stage]}`);
  if (f.risk !== "RiskUnstated") offers.push(`cofounder_risk:${RISK_TAG[f.risk]}`);
  if (rated(f.roleImportance)) {
    if (f.role === "TechnicalCofounder") seeks.push("cofounder_role:business", "cofounder_role:product_design", "cofounder_role:gtm_ops");
    else if (f.role === "BusinessCofounder" || f.role === "GtmOpsCofounder") seeks.push("cofounder_role:technical", "cofounder_role:product_design");
    else if (f.role === "ProductDesignCofounder") seeks.push("cofounder_role:technical", "cofounder_role:gtm_ops", "cofounder_role:business");
    else if (f.role === "BothRoles") seeks.push("cofounder_role:technical", "cofounder_role:business", "cofounder_role:product_design", "cofounder_role:gtm_ops");
  }
  if (rated(f.commitmentImportance) && f.commitment !== "CommitmentUnstated") seeks.push(`cofounder_commitment:${COMMITMENT_TAG[f.commitment]}`);
  if (rated(f.ideaImportance) && f.idea === "HasIdea") seeks.push("cofounder_idea:open");
  if (rated(f.ideaImportance) && f.idea === "OpenToIdea") seeks.push("cofounder_idea:has_idea");
  if (rated(f.ideaImportance) && f.idea === "IdeaEither") seeks.push("cofounder_idea:has_idea", "cofounder_idea:open");
  if (rated(f.stageImportance) && f.stage !== "StageUnstated") seeks.push(`cofounder_stage:${STAGE_TAG[f.stage]}`);
  if (rated(f.riskImportance) && f.risk === "BootstrappedRisk") seeks.push("cofounder_risk:bootstrapped", "cofounder_risk:either");
  if (rated(f.riskImportance) && f.risk === "VentureScaleRisk") seeks.push("cofounder_risk:venture", "cofounder_risk:either");
  if (rated(f.riskImportance) && f.risk === "EitherRisk") seeks.push("cofounder_risk:bootstrapped", "cofounder_risk:venture", "cofounder_risk:either");
  return { offers, seeks };
}
