export type DevLoopbackEnv = Record<string, string | undefined>;

export function isDevLoopbackAllowed(env: DevLoopbackEnv = process.env): boolean {
  if (env.PLATFORM_ENV !== "dev") return false;
  // A deployed value anywhere in the stack vetoes loopback, even when the
  // platform itself runs as dev: a mixed dev/production deployment must fail
  // closed the same way #1350 did for NODE_ENV=production alone.
  const deployedValues = [env.PLATFORM_ENV, env.MARKETING_ENV, env.NETWORK_ENV, env.NODE_ENV]
    .map(value => value?.trim().toLowerCase())
    .filter((value): value is string => Boolean(value));
  if (deployedValues.some(value => value === "production" || value === "prod" || value === "staging" || value === "stage")) {
    return false;
  }
  return true;
}

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "[::1]" || normalized === "::1";
}

export function devLoopbackUrl(override: string | undefined, env: DevLoopbackEnv = process.env): string | undefined {
  if (!isDevLoopbackAllowed(env)) return undefined;
  const trimmed = override?.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password || !isLoopbackHostname(parsed.hostname)) {
    return undefined;
  }
  return parsed.pathname === "/" && !parsed.search && !parsed.hash ? parsed.origin : parsed.href.replace(/\/+$/, "");
}

export function resolveDevLoopbackUrl(override: string | undefined, defaultUrl: string, env: DevLoopbackEnv = process.env): string {
  return devLoopbackUrl(override, env) ?? defaultUrl;
}

export function devLoopbackOrigin(override: string | undefined, env: DevLoopbackEnv = process.env): string | undefined {
  if (!isDevLoopbackAllowed(env)) return undefined;
  const trimmed = override?.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== "/" ||
    parsed.search ||
    parsed.hash ||
    !isLoopbackHostname(parsed.hostname)
  ) {
    return undefined;
  }
  return parsed.origin;
}

export function resolveDevLoopbackOrigin(override: string | undefined, defaultOrigin: string, env: DevLoopbackEnv = process.env): string {
  return devLoopbackOrigin(override, env) ?? defaultOrigin;
}

export function isDevLoopbackUrl(raw: string, env: DevLoopbackEnv = process.env): boolean {
  return devLoopbackUrl(raw, env) !== undefined;
}
