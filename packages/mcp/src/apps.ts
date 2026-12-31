// The public facts about each app that the MCP server may tell an agent (app_info, start_signup).
// Nothing here is about a person. The join mode and the ages come from the platform registry
// (packages/platform/src/apps.ts) when it has the app, so the server and the sites cannot drift.
import { APPS as PLATFORM_APPS, DOMAIN_IDS, isDomainId, localSiteHostMap, siteHostAliases, SUPPORT_EMAIL, type DomainId } from "@thenetwork/platform/apps";
import { APP_IDS as MCP_APP_IDS, isAppId as isMcpAppId, publicAppId, toAppId, LAUNCH_CITIES, type AppId as McpAppId, type CityId } from "../../core/src/types.ts";
import { type AppId as ConnectorApp, type Surface as ConnectorSurface, appListed, appOffered, hostBindsApp } from "@thenetwork/core/rules/connectorTools";
import { appEndpointPath, appOpenAiEndpointPath } from "@thenetwork/core/rules/agentEntry";
import { teenFriendApp } from "@thenetwork/core/rules/matchLane";

export { DOMAIN_IDS, isDomainId, MCP_APP_IDS, isMcpAppId, type DomainId, type McpAppId };

export type Surface = "full" | "openai";

/** The generated app name of each registry id (spec/connectorTools.md:9). */
export const connectorApp: Record<McpAppId, ConnectorApp> = { ntwrk: "Ntwrk", love: "Love", career: "Career", friendship: "Friendship" };

/** The generated surface name of each client surface (spec/connectorTools.md:9). */
export const connectorSurface: Record<Surface, ConnectorSurface> = { full: "FullSurface", openai: "OpenAiSurface" };

export interface McpApp {
  id: McpAppId;
  name: string;
  domain: string;
  /** One line: what the app is for. */
  what: string;
  /** The word a person texts first to join this app. null: no keyword (The Network as a whole). */
  keyword: string | null;
  joinMode: "invite" | "open" | "waitlist";
  ages: { join: number; match: number };
  /** Rules that apply to adults only, in plain words. */
  adultsOnly: string[];
  consent: { text: string; version: string };
  cities: readonly CityId[];
  links: { site: string; join: string; privacy: string; terms: string; smsTerms: string | null; support: string };
  openai: boolean;
}

export const TEEN_FRIEND_RULE = "People under 18 can get friendship introductions only with people aged 13 to 18 born at most 2 years apart. We must verify everyone's age. Before anyone is contacted, an automated review can approve the introduction or hold it for staff.";
export const LOVE_AGE_RULE = "Nobody under 18 is matched for dates or work on this app. Matching on this app is for adults only. People aged 13–17 can choose the separate Friends lane.";
export const WORK_AGE_RULE = "Nobody under 18 is matched for work on this app. Matching on this app is for adults only. People aged 13–17 can choose the separate Friends lane.";

function app(id: McpAppId, what: string, extra: { adultsOnly?: string[]; smsTerms?: boolean } = {}): McpApp {
  const p = PLATFORM_APPS[id];
  const domain = p.domain;
  const site = `https://${domain}`;
  return {
    id, name: id === "ntwrk" ? p.name : domain, domain, what, keyword: id === "ntwrk" ? null : publicAppId(id),
    joinMode: p.joinMode,
    ages: { join: p.minJoinAge, match: p.minMatchAge },
    adultsOnly: [teenFriendApp(id) ? TEEN_FRIEND_RULE : LOVE_AGE_RULE, ...(extra.adultsOnly ?? [])],
    consent: { text: p.consent.text, version: p.consent.version },
    cities: LAUNCH_CITIES,
    links: {
      site, join: `${site}/join`, privacy: `${site}/privacy`, terms: `${site}/terms`,
      smsTerms: extra.smsTerms === false ? null : `${site}/terms#sms`,
      support: `mailto:${SUPPORT_EMAIL}`,
    },
    openai: appOffered(connectorSurface.openai, connectorApp[id]),
  };
}

/** The default registry: the four apps, all powered by The Network. */
export function defaultApps(): Record<McpAppId, McpApp> {
  return {
    ntwrk: app("ntwrk", "The home of every app below: an agent you text that helps with people, plans and events you ask for.", { smsTerms: false }),
    love: app("love", "Dating by text message. A matchmaker suggests one person now and then, and nobody is introduced unless both say yes.", {
      adultsOnly: ["Photos and any rating of looks are for adults (18+) only; the stated age counts (no ID check). They are never asked of, stored for or shown to anyone under 18."],
    }),
    career: app("career", "Work and hiring by text message. It introduces people looking for work to people hiring, and a person makes every decision."),
    friendship: app("friendship", "Friends and plans in NYC, SF, LA, Chicago and Miami by text message, in small groups at public places."),
  };
}

/** The apps that a connection to one app's endpoint on a surface may name, in registry order (spec/connectorTools.md:16). */
export const appsOn = (apps: Record<McpAppId, McpApp>, surface: Surface, host: McpAppId): McpApp[] =>
  MCP_APP_IDS.map(id => apps[id]).filter(a => a && appListed(connectorSurface[surface], connectorApp[host], connectorApp[a.id]));

/** The matching domains that a connection on a surface may advertise or manage (never love on non-love OpenAI surfaces). */
export const domainsOn = (surface: Surface, host: McpAppId): DomainId[] =>
  appListed(connectorSurface[surface], connectorApp[host], connectorApp.love)
    ? [...DOMAIN_IDS]
    : DOMAIN_IDS.filter(d => d !== "love");

/** The default Host header map: each domain, its www name and its Pages name. Dev ports are added by the caller. */
export function defaultHostMap(apps: Record<McpAppId, McpApp>): Record<string, McpAppId> {
  return Object.fromEntries(Object.values(apps).flatMap(app => siteHostAliases(app).map(host => [host, app.id])));
}

export { localSiteHostMap as devHostMap };

export function mcpPath(host: McpAppId, app: McpAppId, surface: Surface): string | undefined {
  if (!hostBindsApp(connectorApp[host], connectorApp[app])) return undefined;
  const key = app === host ? connectorApp.ntwrk : connectorApp[app];
  return surface === "openai" ? appOpenAiEndpointPath(key) : appEndpointPath(key);
}

export function appAtPath(host: McpAppId, path: string): { app: McpAppId; surface: Surface } | undefined {
  const normalized = path.length > 1 ? path.replace(/\/+$/, "") : path;
  const m = /^\/mcp(?:\/([a-z]+))?(\/openai)?$/.exec(normalized);
  if (!m) return undefined;
  const surface: Surface = m[2] ? "openai" : "full";
  if (m[1] === undefined) return { app: host, surface };
  if (m[1] === "openai" && !m[2]) return { app: host, surface: "openai" };
  const app = toAppId(m[1]);
  if (!app || app === host) return undefined;
  return mcpPath(host, app, surface) === normalized ? { app, surface } : undefined;
}
