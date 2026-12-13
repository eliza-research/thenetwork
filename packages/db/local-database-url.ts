// The effective host(s) of a Postgres connection URL. libpq-style URLs let a
// `host` query parameter override the authority host, the last `host` parameter
// wins, and its value may be a comma-separated list with per-host ports. A
// local-only guard that reads only the authority hostname therefore passes
// `postgres://localhost/db?host=db.example.com`, which connects remotely.
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

function stripPort(host: string): string {
  const trimmed = host.trim().toLowerCase();
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    return end === -1 ? trimmed : trimmed.slice(1, end);
  }
  const firstColon = trimmed.indexOf(":");
  if (firstColon === -1 || firstColon !== trimmed.lastIndexOf(":")) return trimmed;
  return trimmed.slice(0, firstColon);
}

function decodeHost(host: string): string {
  try {
    return decodeURIComponent(host);
  } catch {
    return host;
  }
}

export function databaseUrlHosts(url: string): string[] {
  let parsed: URL;
  try {
    parsed = new URL(url.includes("@/") ? url.replace("@/", "@localhost/") : url);
  } catch {
    return [];
  }
  const hostParams = parsed.searchParams.getAll("host");
  const lastHost = hostParams.at(-1);
  if (lastHost !== undefined && lastHost.trim() !== "") {
    return lastHost
      .split(",")
      .map((host) => stripPort(decodeHost(host)))
      .filter((host) => host !== "");
  }
  if (!parsed.hostname) return [];
  return parsed.hostname
    .split(",")
    .map((host) => stripPort(decodeHost(host)))
    .filter((host) => host !== "");
}

export function isLocalDatabaseUrl(url: string): boolean {
  const hosts = databaseUrlHosts(url);
  return (
    hosts.length > 0 &&
    hosts.every((host) => LOOPBACK_HOSTS.has(host) || host.startsWith("/"))
  );
}
