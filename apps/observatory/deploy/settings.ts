// The deployed console's settings check. Import-free, so the ops sim block can run it
// outside the Workers runtime (packages/sim/blocks/ops.ts).

export interface ConsoleDeployEnv { OBSERVATORY_RUNTIME_CONFIG: string; PLATFORM_ENV: string; BUILD_ID: string }

/** Settings that would let a shared secret open member data: the console signs staff in through Cloudflare Access only. */
const REFUSED = ["OBSERVATORY_TOKEN", "OBSERVATORY_TOKENS", "OBSERVATORY_REVEAL_PII"];
/** Database logins the console reads through. */
const DATABASES = [
  "NETWORK_DATABASE_URL", "OBSERVATORY_PLATFORM_DATABASE_URL", "OBSERVATORY_AUDIT_DATABASE_URL",
  "OBSERVATORY_DATABASE_URL_NTWRK", "OBSERVATORY_DATABASE_URL_LOVE", "OBSERVATORY_DATABASE_URL_CAREER", "OBSERVATORY_DATABASE_URL_FRIENDSHIP",
];

/** Validates the runtime settings and returns the container environment, or throws. */
export function consoleSettings(env: ConsoleDeployEnv): Record<string, string> {
  let config: unknown;
  try {
    config = JSON.parse(env.OBSERVATORY_RUNTIME_CONFIG);
  } catch {
    throw new Error("OBSERVATORY_RUNTIME_CONFIG must contain valid JSON");
  }
  if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("OBSERVATORY_RUNTIME_CONFIG must be an object");
  const settings: Record<string, string> = {};
  for (const [key, value] of Object.entries(config)) {
    if (typeof value !== "string") throw new Error("Console settings must be strings");
    if (key.startsWith("RAILWAY_")) continue;
    settings[key] = value;
  }
  if (!["staging", "production"].includes(env.PLATFORM_ENV) || settings.PLATFORM_ENV !== env.PLATFORM_ENV) {
    throw new Error("Console configuration environment does not match deployment");
  }
  if (!/^[a-f0-9]{40}$/.test(env.BUILD_ID)) throw new Error("BUILD_ID must identify the deployed source commit");
  for (const name of REFUSED) if (settings[name]) throw new Error(`${name} is refused on a deployed console (Cloudflare Access only)`);
  if (settings.OBSERVATORY_TRUST_CF_ACCESS !== "1" || !settings.OBSERVATORY_CF_ACCESS_TEAM || !settings.OBSERVATORY_CF_ACCESS_AUD) {
    throw new Error("The console needs OBSERVATORY_TRUST_CF_ACCESS=1 with OBSERVATORY_CF_ACCESS_TEAM and OBSERVATORY_CF_ACCESS_AUD");
  }
  if (!settings.OBSERVATORY_ALLOWED_ORIGINS) throw new Error("OBSERVATORY_ALLOWED_ORIGINS must name the console's Access-protected origin");
  if (!settings.NETWORK_DATABASE_URL) throw new Error("NETWORK_DATABASE_URL is required");
  // The image has no writable directory: the staff audit log must go to its own database login.
  if (!settings.OBSERVATORY_AUDIT_DATABASE_URL) throw new Error("OBSERVATORY_AUDIT_DATABASE_URL is required (the staff audit log)");
  for (const name of DATABASES) {
    if (!settings[name]) continue;
    let database: URL;
    try {
      database = new URL(settings[name]);
    } catch {
      throw new Error(`Console ${name} must be a PostgreSQL connection URL`);
    }
    // A trailing dot names the same host to DNS, so strip it before the suffix checks:
    // postgres.railway.internal. is still the internal host this guard refuses.
    const host = database.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
    // postgres: is a non-special scheme, so the URL parser does not normalize IPv4
    // spellings: inet_aton-style resolvers still read 2130706433, 0x7f000001,
    // 017700000001 and 127.1 as 127.0.0.1, and ::ffff:7f00:1 is IPv4-mapped loopback.
    const mapped = host.match(/^(?:::|(?:0+:){5})ffff:(.+)$/)?.[1];
    const mappedLoopback = mapped !== undefined
      && (/^127\./.test(mapped) || (parseInt(mapped.split(":")[0], 16) >> 8) === 127);
    const parts = host.split(".").map((part) =>
      /^0x[0-9a-f]+$/.test(part) ? parseInt(part, 16)
        : /^0[0-7]*$/.test(part) ? parseInt(part, 8)
          : /^\d+$/.test(part) ? parseInt(part, 10) : NaN);
    const numeric = parts.length <= 4 && parts.every((part) => Number.isSafeInteger(part) && part >= 0)
      && parts.slice(0, -1).every((part) => part < 256)
      && parts[parts.length - 1] < 256 ** (5 - parts.length);
    const numericLoopback = numeric
      && ((parts.length === 1 ? parts[0] >>> 24 : parts[0]) === 127 || parts.every((part) => part === 0));
    const internal = !host || host === "railway.internal" || host.endsWith(".railway.internal")
      || host === "localhost" || host.endsWith(".localhost")
      || host === "::1" || mappedLoopback || numericLoopback;
    if (!["postgres:", "postgresql:"].includes(database.protocol) || internal) {
      throw new Error(`Console ${name} must be externally reachable PostgreSQL`);
    }
  }
  return {
    ...settings,
    OBSERVATORY_REAL_ONLY: "1",
    NODE_ENV: "production",
    OBSERVATORY_HOST: "0.0.0.0",
    PORT: "4747",
    BUILD_ID: env.BUILD_ID,
  };
}
