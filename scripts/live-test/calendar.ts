import { Schema } from "effect";
import { APP_IDS, stagingSiteOrigins, type AppId } from "../../packages/platform/src/apps.ts";
import type { ProbeHandler } from "./probes.ts";
import { hasNonLocalHostname, isProductionDomainUrl } from "./safety.ts";
import type { EnvMap } from "./types.ts";

export function isStagedCalendarCase(id: string): boolean {
  return id === "LT-CORE-16" || id === "LT-SITE-10";
}

export function stagedCalendarTarget(env: EnvMap):
  | { kind: "ready"; app: AppId; origin: string }
  | { kind: "blocked"; reason: string } {
  const selected = env.LIVE_TEST_SITE_URL?.trim() || env.LIVE_TEST_BASE_URL?.trim();
  const reason = "Select a configured, non-production HTTPS Pages origin from STAGING_SITE_ORIGINS.";
  if (!selected || isProductionDomainUrl(selected)) return { kind: "blocked", reason };
  try {
    const parsed = new URL(selected);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.search || parsed.hash
      || (parsed.pathname !== "" && parsed.pathname !== "/")) return { kind: "blocked", reason };
    const canonical = `https://${parsed.hostname.replace(/\.+$/, "")}${parsed.port ? `:${parsed.port}` : ""}`;
    const origins = stagingSiteOrigins(env);
    for (const app of APP_IDS) {
      const origin = origins[app];
      if (origin && canonical === origin && hasNonLocalHostname(origin)) {
        return { kind: "ready", app, origin };
      }
    }
  } catch {
    return { kind: "blocked", reason };
  }
  return { kind: "blocked", reason };
}

export const stagedCalendarNegativeProbe: ProbeHandler = async ctx => {
  const site = stagedCalendarTarget(ctx.env);
  if (site.kind === "blocked") return { status: "blocked", summary: site.reason };

  const options = { redirect: "manual", signal: AbortSignal.timeout(15_000) } satisfies RequestInit;
  const [invalid, unsigned] = await Promise.all([
    fetch(site.origin + "/cal/invalid.ics", options),
    fetch(site.origin + "/api/calendar/invite", options),
  ]);
  await Promise.all([invalid.body?.cancel(), unsigned.body?.cancel()]);
  const cache = unsigned.headers.get("cache-control")?.split(",").map(s => s.trim().toLowerCase());
  const unsignedPrivateNoStore = cache?.includes("private") === true && cache.includes("no-store");
  const passed = invalid.status === 404 && unsigned.status === 404 && unsignedPrivateNoStore;
  return {
    status: passed ? "manual_pending" : "failed",
    summary: passed
      ? "Both staged calendar negative controls passed. The private positive staged receipt is pending."
      : "The staged calendar negative controls did not return both expected 404s and private no-store headers.",
    details: {
      app: site.app, origin: site.origin, invalidRevealStatus: invalid.status,
      unsignedRequestStatus: unsigned.status, unsignedPrivateNoStore,
    },
  };
};

const notFound = Schema.Literals([404, 410] as const);
const revision = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/));
const readStagedCalendarReceipt = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({
  app: Schema.Literals(APP_IDS),
  verificationPhase: Schema.Literals([1, 5] as const),
  pagesRevision: revision,
  backendRevision: revision,
  privateReceiptSha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
  revealStatus: Schema.Literal(200),
  requestStatus: Schema.Literal(200),
  revealPostStatus: Schema.Literal(405),
  requestExpiryStatus: notFound,
  revealExpiryStatus: Schema.Literal(404),
  invalidation: Schema.Literals(["reschedule", "cancel"] as const),
  invalidationStatus: notFound,
  privateCalendarHeaders: Schema.Literal(true),
  foldedVevent: Schema.Literal(true),
  noParticipantDetails: Schema.Literal(true),
})), { onExcessProperty: "error" });

export function stagedCalendarReceipt(id: string, notes: string, app: unknown): string | undefined {
  try {
    const receipt = readStagedCalendarReceipt(notes);
    const core = id === "LT-CORE-16";
    if (receipt.app !== app || receipt.invalidation !== (core ? "reschedule" : "cancel")) return undefined;
    if (core && (receipt.requestExpiryStatus !== 404 || receipt.invalidationStatus !== 404)) return undefined;
    if (!core && receipt.verificationPhase !== 5) return undefined;
    return JSON.stringify(receipt);
  } catch {
    return undefined;
  }
}
