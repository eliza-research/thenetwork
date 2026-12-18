/** The existing persisted line policy queue, with Cloud as the canonical transport owner. */
import {isDevLoopbackAllowed, isLoopbackHostname} from "@thenetwork/core";
import {ChannelSendError, type SendReceipt, type SendRequest} from "../../blooio/src/types.ts";
import {readCappedText} from "../../platform/src/body.ts";
import {normalizePhone} from "../../platform/src/phone.ts";
import {cloudDeliveryReceiptAllowed, cloudDispatchMayRetry, cloudLookupConfirmsAbsence, cloudReceiptTimeAllowed} from "../../core/src/generated/cloudDeliveryReceipt.ts";
import {DELIVER_PATH, NETWORK_APP_IDS, type DeliverRequest, type NetworkAppId} from "../../core/src/svc/contract.ts";
import {SVC_MAX_SKEW_S, svcSign} from "../../core/src/svc/svc-auth.ts";
import {BlooioAdapter, type BlooioAdapterOptions} from "./channel.ts";

/**
 * Receipt lookup only (never a send) for a deliver whose acceptance is unknown: the same signed body as
 * DELIVER_PATH, the same id. Not in the mirror: upstream contract.ts has no constant for it, but Eliza
 * Cloud serves it (elizaos/eliza develop, packages/cloud/api/internal/network/deliver/receipt/route.ts,
 * handleNetworkDelivery in reconcile-only mode). Proposal for upstream: service/README.md "Contract".
 */
export const DELIVER_RECEIPT_PATH = "/api/internal/network/deliver/receipt";

const MAX_EPOCH_MS = 8_640_000_000_000_000;
const MAX_SVC_UNIX_S = 999_999_999_999;
const MAX_PROVIDER_IDS = 64;
const SCOPE_KINDS = new Set(["reply", "compliance", "proactive", "safety", "transactional"]);

const validId = (value: unknown, max: number): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= max &&
  value === value.trim() &&
  !/[\u0000-\u001f\u007f]/u.test(value);

const validClockMs = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isSafeInteger(value) &&
  value >= 0 &&
  value <= MAX_EPOCH_MS &&
  Math.floor(value / 1000) <= MAX_SVC_UNIX_S;

function readPlainObject(value: unknown): Record<string, unknown> | null {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return null;
    const keys = Reflect.ownKeys(value);
    const out: Record<string, unknown> = Object.create(null);
    for (const key of keys) {
      if (typeof key === "symbol") return null;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) return null;
      out[key] = descriptor.value;
    }
    return out;
  } catch {
    return null;
  }
}

function readPlainStringArray(value: unknown, maxLen: number): string[] | null {
  try {
    if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return null;
    const len = value.length;
    if (len < 1 || len > maxLen) return null;
    const keys = Reflect.ownKeys(value);
    if (keys.length !== len + 1) return null;
    const out: string[] = [];
    for (let i = 0; i < len; i += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(i));
      if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) return null;
      if (typeof descriptor.value !== "string") return null;
      out.push(descriptor.value);
    }
    return out;
  } catch {
    return null;
  }
}

function snapshotEnv(rawEnv: unknown): Record<string, string | undefined> | undefined {
  if (rawEnv === undefined) return undefined;
  let keys: string[];
  try {
    if (!rawEnv || typeof rawEnv !== "object" || Array.isArray(rawEnv)) {
      throw new TypeError("Invalid Cloud delivery environment");
    }
    keys = Object.keys(rawEnv);
  } catch (error) {
    if (error instanceof TypeError) throw error;
    throw new TypeError("Invalid Cloud delivery environment");
  }
  const out: Record<string, string | undefined> = {};
  const src = rawEnv as Record<string, unknown>;
  for (const key of keys) {
    let entry: unknown;
    try {
      entry = src[key];
    } catch {
      throw new TypeError("Invalid Cloud delivery environment");
    }
    if (entry !== undefined && typeof entry !== "string") {
      throw new TypeError("Invalid Cloud delivery environment");
    }
    out[key] = entry;
  }
  return Object.freeze(out);
}

export class CloudChannelAdapter extends BlooioAdapter {
  override readonly name = "eliza_cloud" as const;
  constructor(options: Omit<BlooioAdapterOptions,"provider"|"app"> & {app:NetworkAppId; origin:string; secret:string; fetch?:typeof fetch}) {
    let app: NetworkAppId;
    let rawOrigin: string;
    let secret: string;
    let fetchImpl: typeof fetch;
    let readClock: () => number;
    let envSnapshot: Record<string, string | undefined> | undefined;
    let from: BlooioAdapterOptions["from"];
    let city: BlooioAdapterOptions["city"];
    let log: BlooioAdapterOptions["log"];
    let limits: BlooioAdapterOptions["limits"];
    let clockObj: BlooioAdapterOptions["clock"];
    try {
      if (!options || typeof options !== "object" || Array.isArray(options)) {
        throw new TypeError("Invalid Cloud delivery options");
      }
      const candidateApp = options.app;
      const candidateOrigin = options.origin;
      const candidateSecret = options.secret;
      const candidateFetch = options.fetch;
      const candidateClock = options.clock;
      const candidateClockNow =
        candidateClock && typeof candidateClock === "object" ? candidateClock.now : undefined;
      const candidateEnv = options.env;
      from = options.from;
      city = options.city;
      log = options.log;
      limits = options.limits;
      if (!NETWORK_APP_IDS.includes(candidateApp)) {
        throw new Error("Cloud delivery needs a valid NetworkAppId");
      }
      if (typeof candidateOrigin !== "string") {
        throw new Error("Cloud delivery needs an exact HTTPS origin or explicit local development origin");
      }
      if (typeof candidateSecret !== "string") {
        throw new Error("Cloud delivery needs SERVICE_TURN_SECRET of at least 32 characters");
      }
      if (candidateFetch !== undefined && typeof candidateFetch !== "function") {
        throw new TypeError("Cloud delivery fetch must be a function");
      }
      if (!candidateClock || typeof candidateClock !== "object" || typeof candidateClockNow !== "function") {
        throw new TypeError("Cloud delivery needs a valid clock");
      }
      envSnapshot = snapshotEnv(candidateEnv);
      app = candidateApp;
      rawOrigin = candidateOrigin;
      secret = candidateSecret;
      fetchImpl = candidateFetch ?? fetch;
      clockObj = candidateClock;
      readClock = () => candidateClockNow.call(candidateClock);
    } catch (error) {
      if (error instanceof Error) throw error;
      throw new Error("Invalid Cloud delivery options");
    }

    let origin: URL;
    try {
      origin = new URL(rawOrigin);
    } catch {
      throw new Error("Cloud delivery needs an exact HTTPS origin or explicit local development origin");
    }
    const loopback=isLoopbackHostname(origin.hostname);
    const protocolOk=loopback ? isDevLoopbackAllowed(envSnapshot) && (origin.protocol==="http:" || origin.protocol==="https:") : origin.protocol==="https:";
    if (!protocolOk || origin.username || origin.password || origin.search || origin.hash || origin.pathname!=="/" || rawOrigin.includes("?") || rawOrigin.includes("#"))
      throw new Error("Cloud delivery needs an exact HTTPS origin or explicit local development origin");
    if (secret.length<32 || !secret.trim() || /[\u0000-\u001f\u007f]/u.test(secret))
      throw new Error("Cloud delivery needs SERVICE_TURN_SECRET of at least 32 characters");
    const isolatedRoutePolicy = envSnapshot?.NETWORK_ROUTE_AUTHORITY_POLICY !== undefined;
    const targetOrigin = origin.origin;

    const post=async(request:SendRequest,receiptOnly:boolean):Promise<SendReceipt>=>{
      let scopeId: string;
      let scopeMemberId: string | null;
      let scopeKind: string;
      let scopeCreatedAt: number;
      let to: string;
      let textBody: string;
      try {
        if (!request || typeof request !== "object" || Array.isArray(request)) {
          throw new ChannelSendError("Cloud delivery needs a canonical text and persisted queue scope","invalid");
        }
        const scope = request.context;
        const candidateTo = request.to;
        const candidateText = request.text;
        const candidateMedia = request.mediaUrls;
        const hasMedia = candidateMedia !== undefined && (!Array.isArray(candidateMedia) || candidateMedia.length > 0);
        if (!scope || typeof scope !== "object" || Array.isArray(scope) || hasMedia) {
          throw new ChannelSendError("Cloud delivery needs a canonical text and persisted queue scope","invalid");
        }
        const candidateId = scope.id;
        const candidateScopeApp = scope.app;
        const candidateMemberId = scope.memberId;
        const candidateKind = scope.kind;
        const candidateCreatedAt = scope.createdAt;
        if (
          candidateScopeApp !== app ||
          !validId(candidateId, 512) ||
          (candidateMemberId !== null && !validId(candidateMemberId, 256)) ||
          typeof candidateKind !== "string" ||
          !SCOPE_KINDS.has(candidateKind) ||
          !validClockMs(candidateCreatedAt) ||
          typeof candidateTo !== "string" ||
          normalizePhone(candidateTo) !== candidateTo ||
          typeof candidateText !== "string" ||
          !candidateText.trim()
        ) {
          throw new ChannelSendError("Cloud delivery needs a canonical text and persisted queue scope","invalid");
        }
        scopeId = candidateId;
        scopeMemberId = candidateMemberId;
        scopeKind = candidateKind;
        scopeCreatedAt = candidateCreatedAt;
        to = candidateTo;
        textBody = candidateText;
      } catch (error) {
        if (error instanceof ChannelSendError) throw error;
        throw new ChannelSendError("Cloud delivery needs a canonical text and persisted queue scope","invalid");
      }
      if (isolatedRoutePolicy)
        throw new ChannelSendError("Isolated route delivery requires its original signed turn authority", "invalid");
      const payload:DeliverRequest={id:scopeId,to,text:textBody,app,memberId:scopeMemberId,channel:"blooio",
        kind:scopeKind==="reply" || scopeKind==="compliance" ? "reply" : scopeId.startsWith("relay:") ? "relay" : "proactive"};
      const path=receiptOnly?DELIVER_RECEIPT_PATH:DELIVER_PATH,body=JSON.stringify(payload);
      let response:Response,value:unknown,signNow:number;
      try {
        const tick = readClock();
        if (!validClockMs(tick)) throw new Error("Invalid Cloud signing clock");
        signNow = tick;
        response=await fetchImpl(`${targetOrigin}${path}`,{method:"POST",body,redirect:"error",signal:AbortSignal.timeout(10_000),
          headers:{"content-type":"application/json",...await svcSign(secret,{method:"POST",path,id:payload.id,body,nowS:Math.floor(signNow/1000)})}});
        const text=await readCappedText(response,64*1024);
        if (text==="too_large") throw new Error("Oversize Cloud receipt");
        value=JSON.parse(text);
      } catch {throw new ChannelSendError("Cloud acceptance is unknown","unknown");}

      let status = 0;
      try {
        status = response.status;
        const result = readPlainObject(value);
        let observedNow: unknown;
        try {
          observedNow = readClock();
        } catch {
          observedNow = undefined;
        }
        const observedMs = validClockMs(observedNow) && observedNow >= signNow ? observedNow : undefined;
        const rawTime = result ? result.acceptedAt : undefined;
        const timestamp = typeof rawTime === "string" ? Date.parse(rawTime) : NaN;
        const canonicalTime = validClockMs(timestamp) && new Date(timestamp).toISOString() === rawTime;
        const validTime = observedMs !== undefined
          ? cloudReceiptTimeAllowed(scopeCreatedAt, observedMs, SVC_MAX_SKEW_S * 1000,
              rawTime !== undefined, canonicalTime, canonicalTime ? timestamp : 0)
          : false;
        const rawIds = result ? readPlainStringArray(result.providerMessageIds, MAX_PROVIDER_IDS) : null;
        const providerIds = rawIds && rawIds.every(id => validId(id, 512)) && new Set(rawIds).size === rawIds.length
          ? rawIds : [];
        const okVal = result ? result.ok : undefined;
        const historyVal = result ? result.history : undefined;
        const replayedVal = result ? result.replayed : undefined;
        const errorVal = result ? result.error : undefined;
        const retryableVal = result ? result.retryable : undefined;
        if (cloudDeliveryReceiptAllowed(status, okVal === true, historyVal === true, providerIds.length > 0,
          typeof replayedVal === "boolean", validTime)) {
          return { providerMessageId: providerIds[0]!, providerMessageIds: [...providerIds], status: "queued", replayed: replayedVal === true,
            ...(canonicalTime ? { acceptedAt: timestamp } : {}), historyRecorded: true };
        }
        const error = typeof errorVal === "string" ? errorVal : "";
        const failed = okVal === false, retryable = retryableVal === true;
        if (cloudLookupConfirmsAbsence(receiptOnly, failed, retryable, status, error))
          throw new ChannelSendError("Cloud never admitted this id","unknown",status,"not_found");
        if (cloudDispatchMayRetry(receiptOnly, failed, retryable, status, error))
          throw new ChannelSendError("Cloud refused admission before dispatch","retryable",status);
        if (!receiptOnly && failed && !retryable) {
          if (error==="opted_out") throw new ChannelSendError("Recipient opted out","blocked",status,"opted_out");
          if ((error==="invalid" || error==="rejected") && [400,401,403,404,409,422].includes(status))
            throw new ChannelSendError("Cloud refused delivery","invalid",status);
        }
        throw new ChannelSendError("Cloud acceptance is unknown","unknown",status);
      } catch (error) {
        if (error instanceof ChannelSendError) throw error;
        throw new ChannelSendError("Cloud acceptance is unknown","unknown",status || undefined);
      }
    };
    super({
      app,
      clock: clockObj,
      ...(from !== undefined ? { from } : {}),
      ...(city !== undefined ? { city } : {}),
      ...(envSnapshot !== undefined ? { env: envSnapshot } : {}),
      ...(log !== undefined ? { log } : {}),
      ...(limits !== undefined ? { limits } : {}),
      provider:{kind:"blooio",send:request=>post(request,false),receipt:request=>post(request,true)},
    });
  }
}
