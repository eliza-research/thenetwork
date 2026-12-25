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

/** Validates the runtime settings JSON and returns the container environment, or throws. */
export function backendSettings(env: BackendDeployEnv): Record<string, string> {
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
    if (key.startsWith("RAILWAY_")) continue;
    settings[key] = value;
  }
  if (!["staging", "production"].includes(env.PLATFORM_ENV) || settings.PLATFORM_ENV !== env.PLATFORM_ENV) {
    throw new Error("Backend configuration environment does not match deployment");
  }
  if (!/^[a-f0-9]{40}$/.test(env.BUILD_ID)) {
    throw new Error("BUILD_ID must identify the deployed source commit");
  }
  if (!settings.NETWORK_DATABASE_URL) {
    throw new Error("NETWORK_DATABASE_URL is required");
  }
  for (const name of DATABASES) {
    if (!settings[name]) continue;
    let database: URL;
    try {
      database = new URL(settings[name]);
    } catch {
      throw new Error(`Backend ${name} must be a PostgreSQL connection URL`);
    }
    const host = database.hostname.toLowerCase().replace(/\.+$/, "");
    const nonExternalHost =
      !host
      || host === "localhost"
      || host.endsWith(".localhost")
      || host === "0.0.0.0"
      || host === "127.0.0.1"
      || host.startsWith("127.")
      || host === "[::1]"
      || host === "[::]"
      || host === "railway.internal"
      || host.endsWith(".railway.internal")
      || host.endsWith(".internal")
      || host.endsWith(".local");
    if (!["postgres:", "postgresql:"].includes(database.protocol) || nonExternalHost) {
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
