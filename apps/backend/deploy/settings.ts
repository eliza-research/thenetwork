// The deployed Network backend's Cloudflare Container settings check. Import-free so unit tests
// and preflight scripts can validate configuration outside the Workers runtime.

export interface BackendDeployEnv {
  BACKEND_RUNTIME_CONFIG: string;
  PLATFORM_ENV: string;
  BUILD_ID: string;
}

const DATABASES = [
  "DATABASE_URL",
  "NETWORK_DATABASE_URL",
  "MIGRATION_DATABASE_URL",
  "NETWORK_PUBLIC_EVENTS_DATABASE_URL",
  "NETWORK_SERVICE_AUDIT_DATABASE_URL",
] as const;

const DISALLOWED_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isLoopbackOrUnspecifiedIpv4(ip: string): boolean {
  return ip === "0.0.0.0" || /^127\.(?:\d{1,3}\.){2}\d{1,3}$/.test(ip);
}

function isUnreachableDatabaseHost(rawHostname: string): boolean {
  const host = rawHostname.trim().toLowerCase().replace(/^\[/, "").replace(/\]$/, "").replace(/\.+$/, "");
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true;
  if (host === "railway.internal" || host.endsWith(".railway.internal")) return true;
  if (host.includes(":")) {
    let normV6: string;
    try {
      normV6 = new URL(`http://[${host}]`).hostname.replace(/^\[/, "").replace(/\]$/, "").toLowerCase();
    } catch {
      return true;
    }
    if (normV6 === "::" || normV6 === "::1") return true;
    const mapped = normV6.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mapped) {
      const hi = Number.parseInt(mapped[1]!, 16);
      const lo = Number.parseInt(mapped[2]!, 16);
      const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      if (isLoopbackOrUnspecifiedIpv4(ipv4)) return true;
    }
    return false;
  }
  let normalized: string;
  try {
    normalized = new URL(`http://${host}`).hostname.toLowerCase();
  } catch {
    return true;
  }
  if (normalized === "localhost" || normalized.endsWith(".localhost") || normalized.endsWith(".local")) return true;
  if (normalized === "railway.internal" || normalized.endsWith(".railway.internal")) return true;
  if (isLoopbackOrUnspecifiedIpv4(normalized)) return true;
  return false;
}

/** Validates the runtime settings JSON and returns the container environment, or throws. */
export function backendSettings(env: BackendDeployEnv): Record<string, string> {
  if (typeof env.BACKEND_RUNTIME_CONFIG !== "string") {
    throw new Error("BACKEND_RUNTIME_CONFIG must contain valid JSON");
  }
  let config: unknown;
  try {
    config = JSON.parse(env.BACKEND_RUNTIME_CONFIG);
  } catch {
    throw new Error("BACKEND_RUNTIME_CONFIG must contain valid JSON");
  }
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new Error("BACKEND_RUNTIME_CONFIG must be an object");
  }
  const settings: Record<string, string> = {};
  for (const [key, value] of Object.entries(config)) {
    if (typeof value !== "string") throw new Error("Backend settings must be strings");
    if (DISALLOWED_KEYS.has(key)) throw new Error(`Invalid backend setting key: ${key}`);
    if (key.startsWith("RAILWAY_")) continue;
    settings[key] = value;
  }
  if (!["staging", "production"].includes(env.PLATFORM_ENV) || settings.PLATFORM_ENV !== env.PLATFORM_ENV) {
    throw new Error("Backend configuration environment does not match deployment");
  }
  if (!/^[a-f0-9]{40}$/.test(env.BUILD_ID)) {
    throw new Error("BUILD_ID must identify the deployed source commit");
  }
  if (!settings.NETWORK_DATABASE_URL?.trim()) {
    throw new Error("NETWORK_DATABASE_URL is required");
  }
  for (const name of DATABASES) {
    const rawUrl = settings[name];
    if (rawUrl === undefined || rawUrl === "") continue;
    let database: URL;
    try {
      database = new URL(rawUrl);
    } catch {
      throw new Error(`Backend ${name} must be a PostgreSQL connection URL`);
    }
    if (!["postgres:", "postgresql:"].includes(database.protocol) || isUnreachableDatabaseHost(database.hostname)) {
      throw new Error(`Backend ${name} must be externally reachable PostgreSQL`);
    }
  }
  return {
    ...settings,
    NODE_ENV: "production",
    HOST: "0.0.0.0",
    PORT: "8790",
    BUILD_ID: env.BUILD_ID,
  };
}
