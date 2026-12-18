import { cloudClockSkewMs, cloudIdentityTimesValid, cloudProofLifeMs } from "../generated/cloudSignIn.ts";

/** Domain-separated Network login contract. This grants membership login, never Google/history access. */
export const NETWORK_LOGIN_PATH = "/api/auth/sso-bridge/network";
export const NETWORK_SITES = Object.freeze({ ntwrk: "https://ntwrk.party", slop: "https://slop.date", friends: "https://friends.help", peon: "https://peon.biz" });
export type NetworkLoginApp = keyof typeof NETWORK_SITES;
export const NETWORK_FRESH_PERSON_SITES = Object.freeze({ ntwrk: "https://fresh-person.ntwrk-party-eliza.pages.dev", slop: "https://fresh-person.slop-date-eliza-stage.pages.dev", friends: "https://fresh-person.friends-help-eliza-stage.pages.dev", peon: "https://fresh-person.peon-biz-eliza-stage.pages.dev" });
export type NetworkLoginRealm = "canonical" | "fresh-person-20261015";
export const networkSitesForRealm = (realm: NetworkLoginRealm) => realm === "canonical" ? NETWORK_SITES : realm === "fresh-person-20261015" ? NETWORK_FRESH_PERSON_SITES : undefined;

export interface NetworkLoginTarget {
  app: NetworkLoginApp; realm: NetworkLoginRealm; origin: string; audience: "network-membership-v1"; resource: string; callback: string;
}
export interface NetworkDelegation extends NetworkLoginTarget {
  version: 1; userId: string; organizationId: string; stewardUserId: string; e164: string;
  agentId: string; issuedAt: number; expiresAt: number;
}
/** Network-sealed authority for one OAuth resource; no raw Cloud bearer or phone is stored here. */
export interface CloudGrantAuthority {
  version: 1; app: NetworkLoginApp; resource: string; phoneKey: string; issuedAt: number; expiresAt: number; sealed: string;
}

function isPlainDataRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key === "symbol") return false;
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc || !desc.enumerable || ("get" in desc && desc.get !== undefined) || ("set" in desc && desc.set !== undefined)) {
      return false;
    }
  }
  return true;
}

function hasAsciiControl(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export const networkTarget = (app: NetworkLoginApp, realm: NetworkLoginRealm = "canonical"): NetworkLoginTarget => {
  const sites = networkSitesForRealm(realm);
  if (!sites || !Object.hasOwn(sites, app)) throw Error("Unknown exact Network app/realm");
  return Object.freeze({
    app,
    realm,
    origin: sites[app],
    audience: "network-membership-v1" as const,
    resource: `${sites[app]}/api`,
    callback: `${sites[app]}/api/auth/cloud/callback`,
  });
};

export function parseNetworkTarget(value: unknown): NetworkLoginTarget | undefined {
  if (!isPlainDataRecord(value)) return undefined;
  if (Object.keys(value).sort().join() !== "app,audience,callback,origin,realm,resource") return undefined;
  const { app, realm, origin, audience, resource, callback } = value;
  if (typeof app !== "string" || !Object.hasOwn(NETWORK_SITES, app) || (realm !== "canonical" && realm !== "fresh-person-20261015")) {
    return undefined;
  }
  const target = networkTarget(app as NetworkLoginApp, realm);
  if (target.origin !== origin || target.audience !== audience || target.resource !== resource || target.callback !== callback) {
    return undefined;
  }
  return target;
}

const uuid = (v: unknown): v is string =>
  typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(v);

export function parseNetworkDelegation(value: unknown, expected: NetworkLoginTarget, now: number): NetworkDelegation | undefined {
  if (!isPlainDataRecord(value)) return undefined;
  const target = parseNetworkTarget(expected);
  if (!target) return undefined;
  if (
    Object.keys(value).sort().join() !==
    "agentId,app,audience,callback,e164,expiresAt,issuedAt,organizationId,origin,realm,resource,stewardUserId,userId,version"
  ) {
    return undefined;
  }
  const {
    app,
    realm,
    origin,
    audience,
    resource,
    callback,
    version,
    userId,
    organizationId,
    stewardUserId,
    e164,
    agentId,
    issuedAt,
    expiresAt,
  } = value;
  if (
    version !== 1 ||
    app !== target.app ||
    realm !== target.realm ||
    origin !== target.origin ||
    audience !== target.audience ||
    resource !== target.resource ||
    callback !== target.callback ||
    !uuid(userId) ||
    !uuid(organizationId) ||
    typeof stewardUserId !== "string" ||
    !stewardUserId.trim() ||
    stewardUserId.length > 256 ||
    hasAsciiControl(stewardUserId) ||
    typeof e164 !== "string" ||
    !/^\+[1-9]\d{6,14}$/u.test(e164) ||
    typeof agentId !== "string" ||
    !agentId.startsWith("personal:") ||
    !uuid(agentId.slice("personal:".length)) ||
    !Number.isSafeInteger(now) ||
    now < 0 ||
    !Number.isSafeInteger(now + cloudClockSkewMs) ||
    !Number.isSafeInteger(issuedAt) ||
    (issuedAt as number) <= 0 ||
    !Number.isSafeInteger(expiresAt)
  ) {
    return undefined;
  }
  const issuedAtMs = (issuedAt as number) * 1000;
  if (
    !Number.isSafeInteger(issuedAtMs) ||
    !Number.isSafeInteger(issuedAtMs + cloudProofLifeMs) ||
    !cloudIdentityTimesValid(issuedAtMs, expiresAt as number, now)
  ) {
    return undefined;
  }
  return Object.freeze({
    ...target,
    version: 1 as const,
    userId,
    organizationId,
    stewardUserId,
    e164,
    agentId,
    issuedAt: issuedAt as number,
    expiresAt: expiresAt as number,
  });
}
