// spec/lanesPage.md, "The page reads the session and membership when it opens"
import type { LanesLoadResult, LanesSaveAnswer } from "../../../core/src/generated/lanesPage.ts";
import { type DomainId, isDomainId } from "../../../core/src/types.ts";
import { type StepAnswer, stepCall } from "./stepPages.ts";

const unreachable = (result: StepAnswer): boolean => !result.reached || result.status === 502 || result.status === 503;

const domainList = (value: unknown): DomainId[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const out: DomainId[] = [];
  for (const item of value) {
    if (isDomainId(item) && !out.includes(item)) out.push(item);
  }
  return out;
};

/** The current Network lanes read from `GET /api/me/domains`. */
export interface LanesReadResult {
  result: LanesLoadResult;
  enabledDomains: DomainId[];
  availableDomains: DomainId[];
}

/**
 * Reads the current authenticated member's lanes (`GET /api/me/domains`).
 * @model spec/lanesPage.md
 */
export async function readLanes(): Promise<LanesReadResult> {
  const result = await stepCall("/api/me/domains", { method: "GET" });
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
  return { result: "LoadMember", enabledDomains, availableDomains };
}

/** The answer to saving lane changes (`POST /api/me/domains`). */
export interface LanesSaveResult {
  answer: LanesSaveAnswer;
  enabledDomains?: DomainId[];
  availableDomains?: DomainId[];
}

/**
 * Saves enabled and disabled lanes (`POST /api/me/domains`).
 * @model spec/lanesPage.md
 */
export async function saveLanes(enable: readonly DomainId[], disable: readonly DomainId[]): Promise<LanesSaveResult> {
  const result = await stepCall("/api/me/domains", { method: "POST", json: { enable: [...enable], disable: [...disable] } });
  if (!result.reached || unreachable(result)) return { answer: "SaveUnreachable" };
  if (result.status === 401) return { answer: "SaveSignedOut" };
  const enabledDomains = domainList(result.data.enabledDomains);
  const availableDomains = domainList(result.data.availableDomains);
  const domains = enabledDomains && availableDomains ? { enabledDomains, availableDomains } : {};
  if (result.status === 200) {
    const blocked = Array.isArray(result.data.blocked) ? result.data.blocked : [];
    return { answer: blocked.length > 0 ? "SavePartialBlocked" : "SaveOk", ...domains };
  }
  if (result.status === 403 && result.code === "review") return { answer: "SaveReview" };
  if (result.status === 403 && result.code === "not_member") return { answer: "SaveNotMember" };
  if (result.status === 403 && result.code === "domain_not_allowed") return { answer: "SaveNotAllowed", ...domains };
  return { answer: "SaveFailed", ...domains };
}
