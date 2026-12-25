/**
 * Whether the connector CSS may be built lazily at import. Only a local dev/test
 * checkout may build: a deployed process (PLATFORM_ENV staging/production, or
 * NODE_ENV=production when PLATFORM_ENV is unset) must serve the CSS it shipped
 * with, never spawn a build at startup.
 */
export function connectorCssAutobuildAllowed(env: Record<string, string | undefined> = process.env): boolean {
  const platformEnv = env.PLATFORM_ENV?.trim().toLowerCase();
  if (platformEnv === "production" || platformEnv === "staging") return false;
  if (env.NODE_ENV?.trim().toLowerCase() === "production") return false;
  return env.CONNECTOR_CSS_AUTOBUILD !== "0";
}
