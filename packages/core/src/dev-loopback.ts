export type DevLoopbackEnv = Record<string, string | undefined>;

export function isDevLoopbackAllowed(env: DevLoopbackEnv = process.env): boolean {
  return env.PLATFORM_ENV === "dev" && env.NODE_ENV !== "production";
}

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/\.+$/, "");
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "[::1]" || normalized === "::1";
}

function isPrivateIpv4Octets(a: number, b: number): boolean {
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function parseIpv4Octets(host: string): [number, number, number, number] | undefined {
  const parts = host.split(".");
  if (parts.length !== 4) return undefined;
  const nums = parts.map(p => (/^\d{1,3}$/.test(p) ? Number(p) : -1));
  if (nums.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return undefined;
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function isPrivateIpv6Address(host: string): boolean {
  if (host === "::" || host === "::1") return true;
  const mappedDot = /^::(?:ffff:)?(\d+\.\d+\.\d+\.\d+)$/.exec(host);
  if (mappedDot?.[1]) {
    const octets = parseIpv4Octets(mappedDot[1]);
    return octets ? isPrivateIpv4Octets(octets[0], octets[1]) : true;
  }
  const mappedHex = /^::(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (mappedHex?.[1]) {
    const hi = parseInt(mappedHex[1], 16);
    return isPrivateIpv4Octets((hi >> 8) & 0xff, hi & 0xff);
  }
  const nat64Dot = /^64:ff9b::(\d+\.\d+\.\d+\.\d+)$/.exec(host);
  if (nat64Dot?.[1]) {
    const octets = parseIpv4Octets(nat64Dot[1]);
    return octets ? isPrivateIpv4Octets(octets[0], octets[1]) : true;
  }
  const nat64Hex = /^64:ff9b::([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (nat64Hex?.[1]) {
    const hi = parseInt(nat64Hex[1], 16);
    return isPrivateIpv4Octets((hi >> 8) & 0xff, hi & 0xff);
  }
  // NAT64 local-use prefix 64:ff9b:1::/48 (RFC 8215) is not globally
  // reachable, so reject every address under it outright: RFC 6052 puts
  // the embedded IPv4 in different bit positions for the /48, /56 and
  // /64 layouts, so reading only the last 32 bits still lets the other
  // layouts through (a public IPv4 embedded in the prefix is still a
  // private address to reach through the validator). Compare the first
  // three hextets numerically, not as a string prefix: this helper takes
  // a raw hostname, so a zero-padded spelling such as 64:ff9b:0001::/48
  // must be rejected too (URL parsing canonicalises it away on the
  // publicHttpsUrl path, but direct callers are not protected).
  const hextets = host.split(":");
  if (
    hextets.length >= 3 &&
    hextets.slice(0, 3).every((h) => /^[0-9a-f]{1,4}$/.test(h)) &&
    parseInt(hextets[0]!, 16) === 0x64 &&
    parseInt(hextets[1]!, 16) === 0xff9b &&
    parseInt(hextets[2]!, 16) === 0x1
  ) {
    return true;
  }
  const firstHextet = host.split(":")[0] ?? "";
  const firstVal = firstHextet ? parseInt(firstHextet, 16) : 0;
  if ((firstVal & 0xfe00) === 0xfc00) return true;
  if ((firstVal & 0xffc0) === 0xfe80) return true;
  if ((firstVal & 0xffc0) === 0xfec0) return true;
  if ((firstVal & 0xff00) === 0xff00) return true;
  return false;
}

export function isPrivateOrInternalHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/\.+$/, "");
  const bare = normalized.replace(/^\[|\]$/g, "");
  if (!bare) return true;
  if (bare === "localhost" || bare.endsWith(".localhost") || bare.endsWith(".local") || bare.endsWith(".internal")) {
    return true;
  }
  const ipv4 = parseIpv4Octets(bare);
  if (ipv4) return isPrivateIpv4Octets(ipv4[0], ipv4[1]);
  if (bare.includes(":")) return isPrivateIpv6Address(bare);
  if (!bare.includes(".")) return true;
  return false;
}

export function publicHttpsUrl(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) return undefined;
  if (isPrivateOrInternalHostname(parsed.hostname)) return undefined;
  return parsed.href;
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
