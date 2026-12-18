// spec/lanesPage.md, "The page reads the session and membership when it opens"
import type { LanesLoadResult, LanesSaveAnswer } from "@thenetwork/core/rules/lanesPage";
import { DEFAULT_MEMBER_WORK_MODES, type DomainId, toDomainId, type MemberWorkModes } from "../../../core/src/types.ts";
import { type StepAnswer, stepCall } from "./stepPages.ts";

const unreachable = (result: StepAnswer): boolean => !result.reached || result.status === 502 || result.status === 503;

const domainList = (value: unknown): DomainId[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const out: DomainId[] = [];
  for (const item of value) {
    const domain = typeof item === "string" ? toDomainId(item) : undefined;
    if (domain && !out.includes(domain)) out.push(domain);
  }
  return out;
};

const parseWorkModes = (value: unknown): MemberWorkModes | undefined => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  return {
    jobsSeeking: typeof raw.jobsSeeking === "boolean" ? raw.jobsSeeking : DEFAULT_MEMBER_WORK_MODES.jobsSeeking,
    jobsOffering: typeof raw.jobsOffering === "boolean" ? raw.jobsOffering : DEFAULT_MEMBER_WORK_MODES.jobsOffering,
    gigsSeeking: typeof raw.gigsSeeking === "boolean" ? raw.gigsSeeking : DEFAULT_MEMBER_WORK_MODES.gigsSeeking,
    gigsOffering: typeof raw.gigsOffering === "boolean" ? raw.gigsOffering : DEFAULT_MEMBER_WORK_MODES.gigsOffering,
    cofounderOpen: typeof raw.cofounderOpen === "boolean" ? raw.cofounderOpen : DEFAULT_MEMBER_WORK_MODES.cofounderOpen,
  };
};

const parseTags = (value: unknown): string[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === "string" && item.trim() && !out.includes(item)) out.push(item);
  }
  return out;
};

/** Optional lane preferences saved alongside domain toggles. */
export interface LanesSaveExtras {
  workModes?: MemberWorkModes;
  exchangeEnabled?: boolean;
  tags?: readonly string[];
}

/** The current Network lanes read from `GET /api/me/domains`. */
export interface LanesReadResult {
  result: LanesLoadResult;
  enabledDomains: DomainId[];
  availableDomains: DomainId[];
  isMinor?: boolean;
  workModes?: MemberWorkModes;
  exchangeEnabled?: boolean;
  tags?: string[];
}

/**
 * Reads the current authenticated member's lanes (`GET /api/me/domains`).
 * @model spec/lanesPage.md
 */
export async function readLanes(): Promise<LanesReadResult> {
  const result = await stepCall("/api/me/domains?details=1", { method: "GET" });
  if (!result.reached || unreachable(result)) return { result: "LoadUnreadable", enabledDomains: [], availableDomains: [] };
  if (result.status === 401) return { result: "LoadSignedOut", enabledDomains: [], availableDomains: [] };
  if (result.status !== 200) return { result: "LoadUnreadable", enabledDomains: [], availableDomains: [] };
  const { hasAccount, held } = result.data;
  const enabledDomains = domainList(result.data.enabledDomains);
  const availableDomains = domainList(result.data.availableDomains);
  if (typeof hasAccount !== "boolean" || typeof held !== "boolean" || !enabledDomains || !availableDomains) {
    return { result: "LoadUnreadable", enabledDomains: [], availableDomains: [] };
  }
  if (held) return { result: "LoadHeld", enabledDomains: [], availableDomains: [] };
  if (!hasAccount) return { result: "LoadNotMember", enabledDomains: [], availableDomains: [] };
  const isMinor = typeof result.data.isMinor === "boolean" ? result.data.isMinor : undefined;
  const workModes = parseWorkModes(result.data.workModes);
  const exchangeEnabled = typeof result.data.exchangeEnabled === "boolean" ? result.data.exchangeEnabled : undefined;
  const tags = parseTags(result.data.tags);
  return {
    result: "LoadMember",
    enabledDomains,
    availableDomains,
    ...(isMinor !== undefined ? { isMinor } : {}),
    ...(workModes ? { workModes } : {}),
    ...(exchangeEnabled !== undefined ? { exchangeEnabled } : {}),
    ...(tags ? { tags } : {}),
  };
}

/** The answer to saving lane changes (`POST /api/me/domains`). */
export interface LanesSaveResult {
  answer: LanesSaveAnswer;
  enabledDomains?: DomainId[];
  availableDomains?: DomainId[];
  isMinor?: boolean;
  workModes?: MemberWorkModes;
  exchangeEnabled?: boolean;
  tags?: string[];
}

/**
 * Saves enabled and disabled lanes (`POST /api/me/domains`).
 * @model spec/lanesPage.md
 */
export async function saveLanes(
  enable: readonly DomainId[],
  disable: readonly DomainId[],
  extras?: LanesSaveExtras,
): Promise<LanesSaveResult> {
  const jsonBody: Record<string, unknown> = {
    enable: [...enable],
    disable: [...disable],
    ...(extras?.workModes ? { workModes: extras.workModes } : {}),
    ...(extras?.exchangeEnabled !== undefined ? { exchangeEnabled: extras.exchangeEnabled } : {}),
    ...(extras?.tags !== undefined ? { tags: [...extras.tags] } : {}),
  };
  const result = await stepCall("/api/me/domains", { method: "POST", json: jsonBody });
  if (!result.reached || unreachable(result)) return { answer: "SaveUnreachable" };
  if (result.status === 401) return { answer: "SaveSignedOut" };
  const enabledDomains = domainList(result.data.enabledDomains);
  const availableDomains = domainList(result.data.availableDomains);
  const isMinor = typeof result.data.isMinor === "boolean" ? result.data.isMinor : undefined;
  const workModes = parseWorkModes(result.data.workModes);
  const exchangeEnabled = typeof result.data.exchangeEnabled === "boolean" ? result.data.exchangeEnabled : undefined;
  const tags = parseTags(result.data.tags);
  const domains = {
    ...(enabledDomains && availableDomains ? { enabledDomains, availableDomains } : {}),
    ...(isMinor !== undefined ? { isMinor } : {}),
    ...(workModes ? { workModes } : {}),
    ...(exchangeEnabled !== undefined ? { exchangeEnabled } : {}),
    ...(tags ? { tags } : {}),
  };
  if (result.status === 200) {
    const blocked = Array.isArray(result.data.blocked) ? result.data.blocked : [];
    return { answer: blocked.length > 0 ? "SavePartialBlocked" : "SaveOk", ...domains };
  }
  if (result.status === 403 && result.code === "review") return { answer: "SaveReview" };
  if (result.status === 403 && result.code === "not_member") return { answer: "SaveNotMember" };
  if (result.status === 403 && result.code === "domain_not_allowed") return { answer: "SaveNotAllowed", ...domains };
  // A member who texted STOP is refused with 403 "stopped" and their stored
  // lanes. That is a blocked save, not a failed request: retrying the same
  // save cannot work until they text START, so it reads as SaveNotAllowed.
  if (result.status === 403 && result.code === "stopped") return { answer: "SaveNotAllowed", ...domains };
  return { answer: "SaveFailed", ...domains };
}
