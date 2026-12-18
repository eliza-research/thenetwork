import { cloudflareAiToken } from "../../core/src/llm.ts";
import { channelCredentialsMissing, channelSettingInvalid, databaseLogin, minimumSecretLength, sendChannel, workersAiSetupMissing, type LineAndStaffProblems, type SendChannel } from "@thenetwork/core/rules/bootPolicy";
import { parseTokenGrants } from "@thenetwork/platform/staff";
import { networkRoutePolicy } from "./route-authority.ts";

type Env = Record<string, string | undefined>;

export interface LineAndStaffFacts { turnSecretLength: number; staffTokenCount: number; shortestStaffTokenLength: number; turnSecretIsStaffToken: boolean }

export function serviceTokenGrants(value: string | undefined, production: boolean, minLength?: number): ReturnType<typeof parseTokenGrants> {
  return parseTokenGrants(value, { explicitApp: production, minLength, variable: "NETWORK_SERVICE_TOKENS" });
}

export function lineAndStaffFacts(e: Env, production: boolean): LineAndStaffFacts {
  const tokens = [...serviceTokenGrants(e.NETWORK_SERVICE_TOKENS, production).keys()];
  const turnSecret = e.SERVICE_TURN_SECRET ?? "";
  return {
    turnSecretLength: turnSecret.length, staffTokenCount: tokens.length,
    shortestStaffTokenLength: Math.min(...tokens.map(t => t.length), 0x7fffffff),
    turnSecretIsStaffToken: turnSecret !== "" && tokens.includes(turnSecret),
  };
}

export function lineAndStaffMessages(p: LineAndStaffProblems): string[] {
  const out: string[] = [];
  if (p.turnSecretShort) out.push(`SERVICE_TURN_SECRET of at least ${minimumSecretLength} characters (the Eliza gateway's signed routes)`);
  if (p.staffTokensMissing) out.push("NETWORK_SERVICE_TOKENS (the staff API: review and safety)");
  if (p.staffTokenShort) out.push(`every NETWORK_SERVICE_TOKENS token to have at least ${minimumSecretLength} characters`);
  if (p.turnSecretReused) out.push("a SERVICE_TURN_SECRET that is not also a NETWORK_SERVICE_TOKENS token");
  return out;
}

export type ChannelName = "dry-run" | "blooio" | "eliza_cloud";

const CHANNEL_NAMES = {
  DryRunChannel: "dry-run", BlooioChannel: "blooio", ElizaCloudChannel: "eliza_cloud",
} as const satisfies Record<SendChannel, ChannelName>;

export function configuredChannel(e: Env, argv: readonly string[]): ChannelName {
  if (channelSettingInvalid(e.NETWORK_CHANNEL ?? "")) throw new Error(`NETWORK_CHANNEL=${e.NETWORK_CHANNEL} is not blooio or eliza_cloud; leave it empty for dry-run sends`);
  const channel = sendChannel(e.NETWORK_CHANNEL ?? "", argv.includes("--dry-run"), networkRoutePolicy(e) !== undefined);
  // A whitespace-only credential is missing, not configured: it would pass this
  // gate and then fail at the provider, instead of refusing the start here.
  const present = (value: string | undefined) => Boolean(value?.trim());
  if (channelCredentialsMissing(channel, present(e.BLOOIO_API_KEY), present(e.BLOOIO_FROM) || present(e.BLOOIO_FROM_NUMBER),
    present(e.NETWORK_CLOUD_DELIVERY_ORIGIN), (e.SERVICE_TURN_SECRET ?? "").trim().length)) {
    throw new Error(channel === "BlooioChannel" ? "NETWORK_CHANNEL=blooio needs BLOOIO_API_KEY and BLOOIO_FROM"
      : `NETWORK_CHANNEL=eliza_cloud needs NETWORK_CLOUD_DELIVERY_ORIGIN, BLOOIO_FROM and SERVICE_TURN_SECRET of at least ${minimumSecretLength} characters`);
  }
  return CHANNEL_NAMES[channel];
}

export async function serviceLoginProblem(query: (q: string) => Promise<Record<string, unknown>[]>): Promise<string | undefined> {
  const [r] = await query(`select r.rolsuper, r.rolbypassrls,
      exists (select 1 from pg_tables t where t.schemaname in ('platform', 'network') and pg_has_role(current_user, t.tableowner, 'USAGE')) as owner,
      pg_has_role(current_user, 'network_service', 'MEMBER') as member
    from pg_roles r where r.rolname = current_user`);
  if (!r) return "the service login is not a role";
  if (!r.member) return "the service login is not a member of network_service";
  switch (databaseLogin(Boolean(r), Boolean(r.rolsuper), Boolean(r.rolbypassrls), Boolean(r.owner))) {
    case "MissingRole": return "the service login is not a role";
    case "Superuser": return "the service login is a superuser";
    case "BypassRls": return "the service login has BYPASSRLS";
    case "OwnsTables": return "the service login owns (or is a member of the owner of) platform or network tables";
    case "RestrictedRole": return undefined;
  }
}

export function workersAiProblem(deployed: boolean, production: boolean, e: Env): string | undefined {
  return workersAiSetupMissing(deployed, production, Boolean(cloudflareAiToken(e)), Boolean(e.CLOUDFLARE_ACCOUNT_ID?.trim()))
    ? (production ? "CLOUDFLARE_AI_TOKEN and CLOUDFLARE_ACCOUNT_ID (photo ratings and the relay classifier, which production needs)"
      : "CLOUDFLARE_ACCOUNT_ID with CLOUDFLARE_AI_TOKEN (photo ratings and the relay classifier)") : undefined;
}
