export type DevLoopbackEnv = Record<string, string | undefined>;

const DEPLOYED_ENV_VALUES = new Set(["production", "prod", "staging", "stage"]);

export function isDevLoopbackAllowed(env: DevLoopbackEnv = process.env): boolean {
  const nodeEnv = env.NODE_ENV?.trim().toLowerCase();
  if (env.PLATFORM_ENV !== "dev" || (nodeEnv && DEPLOYED_ENV_VALUES.has(nodeEnv))) return false;
  const marketingEnv = env.MARKETING_ENV?.trim().toLowerCase();
  const networkEnv = env.NETWORK_ENV?.trim().toLowerCase();
  if ((marketingEnv && DEPLOYED_ENV_VALUES.has(marketingEnv)) || (networkEnv && DEPLOYED_ENV_VALUES.has(networkEnv))) {
    return false;
  }
  return true;
}

/**
 * True when local Simulation Mode or dev/test loopback twins are permitted.
 * Strictly fails closed if ANY environment variable indicates staging or production,
 * or when no explicit non-deployed signal (`PLATFORM_ENV=dev|test|local`, `NODE_ENV=test`,
 * or `SIMULATION_MODE=1`) is set.
 */
export function isSimulationLoopbackAllowed(env: DevLoopbackEnv = process.env): boolean {
  const candidates = [env.PLATFORM_ENV, env.MARKETING_ENV, env.NETWORK_ENV, env.NODE_ENV]
    .map((v) => v?.trim().toLowerCase() ?? "")
    .filter(Boolean);
  if (candidates.some((v) => DEPLOYED_ENV_VALUES.has(v))) return false;
  if (isDevLoopbackAllowed(env)) return true;
  if (env.SIMULATION_MODE?.trim() === "1") return true;
  const platformEnv = env.PLATFORM_ENV?.trim().toLowerCase();
  const nodeEnv = env.NODE_ENV?.trim().toLowerCase();
  return platformEnv === "test" || platformEnv === "local" || nodeEnv === "test";
}

function loopbackOverrideAllowed(env: DevLoopbackEnv): boolean {
  return isDevLoopbackAllowed(env) || (env.SIMULATION_MODE?.trim() === "1" && isSimulationLoopbackAllowed(env));
}

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "[::1]" || normalized === "::1";
}

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

/**
 * The dotted numeric forms a URL parser canonicalises before a hostname check
 * (0x7f.0.0.1, 127.1, 0177.0.0.1, 192.168.257): hex/octal parts and a short
 * final part filling the remaining bytes, per inet_aton/WHATWG IPv4 parsing.
 * Returns "invalid" for an all-numeric dotted host that does not parse, so the
 * caller fails closed instead of reading it as a public name.
 */
function parseRawIpv4(host: string): [number, number, number, number] | "invalid" | null {
  const parts = host.split(".");
  if (parts.length < 2 || parts.length > 4) return parts.length > 4 && parts.every(p => /^(?:0x[0-9a-f]+|\d+)$/.test(p)) ? "invalid" : null;
  if (!parts.every(p => /^(?:0x[0-9a-f]+|\d+)$/.test(p))) return null;
  const nums: number[] = [];
  for (const part of parts) {
    let n: number;
    if (part.startsWith("0x")) n = Number.parseInt(part, 16);
    else if (part.length > 1 && part.startsWith("0")) {
      if (!/^0[0-7]+$/.test(part)) return "invalid";
      n = Number.parseInt(part, 8);
    } else n = Number(part);
    if (!Number.isSafeInteger(n) || n < 0) return "invalid";
    nums.push(n);
  }
  const last = nums[nums.length - 1]!;
  if (nums.slice(0, -1).some(n => n > 255) || last >= 256 ** (5 - nums.length)) return "invalid";
  const octets = nums.slice(0, -1);
  for (let shift = 5 - nums.length - 1; shift >= 0; shift--) octets.push(Math.floor(last / 256 ** shift) % 256);
  return octets as [number, number, number, number];
}

function isPrivateIpv4Octets([a, b, c]: readonly [number, number, number, number]): boolean {
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  return false;
}

function parseIpv6Hextets(raw: string): number[] | null {
  let host = raw.trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  const zoneIdx = host.indexOf("%");
  if (zoneIdx >= 0) host = host.slice(0, zoneIdx);
  if (!host.includes(":")) return null;

  // Handle embedded IPv4 tail (e.g., ::ffff:127.0.0.1 or 64:ff9b::169.254.169.254).
  const lastColon = host.lastIndexOf(":");
  const tail = host.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = parseIpv4Octets(tail);
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    host = `${host.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const parts = host.split("::");
  if (parts.length > 2) return null;
  const left = parts[0] ? parts[0].split(":") : [];
  const right = parts.length === 2 && parts[1] ? parts[1].split(":") : [];
  if (parts.length === 1 && left.length !== 8) return null;
  const fill = 8 - left.length - right.length;
  if (fill < 0 || (parts.length === 2 && fill === 0)) return null;
  const tokens = parts.length === 2 ? [...left, ...Array<string>(fill).fill("0"), ...right] : left;
  if (tokens.length !== 8) return null;
  const out: number[] = [];
  for (const tok of tokens) {
    if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
    out.push(Number.parseInt(tok, 16));
  }
  return out;
}

/**
 * True when `hostname` names a loopback, link-local, RFC1918, CGNAT, ULA, NAT64, IPv4-mapped,
 * 6to4, Teredo, site-local, multicast, single-label, or internal/local-domain target that must
 * not be reached from public HTTPS webhooks or outbound fetches.
 */
export function isPrivateOrLoopbackHost(hostname: string): boolean {
  const raw = hostname.trim().toLowerCase();
  if (!raw) return true;
  const unbracketed = raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
  const stripped = unbracketed.replace(/\.+$/, "");
  if (!stripped) return true;
  if (
    stripped === "localhost" ||
    stripped.endsWith(".localhost") ||
    stripped.endsWith(".local") ||
    stripped.endsWith(".internal") ||
    stripped === "home.arpa" ||
    stripped.endsWith(".home.arpa") ||
    stripped.endsWith(".invalid") ||
    stripped.endsWith(".test") ||
    stripped.endsWith(".example") ||
    stripped.endsWith(".onion") ||
    stripped.endsWith(".alt")
  ) {
    return true;
  }

  const v4 = parseIpv4Octets(stripped);
  if (v4) return isPrivateIpv4Octets(v4);
  const rawV4 = parseRawIpv4(stripped);
  if (rawV4) return rawV4 === "invalid" ? true : isPrivateIpv4Octets(rawV4);
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(stripped)) return true;

  if (unbracketed.includes(":")) {
    const h = parseIpv6Hextets(unbracketed);
    if (!h) return true; // Fail closed on malformed IPv6 literal.
    const [h0, h1, h2, h3, h4, h5, h6, h7] = h as [number, number, number, number, number, number, number, number];
    // Outside global unicast 2000::/3: reserved, SRv6 SIDs (5f00::/16) and other non-public blocks.
    if ((h0 & 0xe000) !== 0x2000) return true;
    // ::/128, ::1/128, ::/96 (IPv4-compatible)
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) return true;
    // ::ffff:0:0/96 (IPv4-mapped) and ::ffff:0:0:0/96 (SIIT)
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && ((h4 === 0 && h5 === 0xffff) || (h4 === 0xffff && h5 === 0))) return true;
    // 64:ff9b::/96 (NAT64 well-known) and 64:ff9b:1::/48 (NAT64 local-use RFC 8215)
    if (h0 === 0x0064 && h1 === 0xff9b && ((h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) || h2 === 0x0001)) return true;
    // 100::/64 (discard-only)
    if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) return true;
    // 2001::/32 (Teredo), 2001:db8::/32 (documentation), 2002::/16 (6to4)
    if ((h0 === 0x2001 && (h1 === 0 || h1 === 0x0db8)) || h0 === 0x2002) return true;
    // 2001:2::/48 (benchmarking, RFC 5180), 3fff::/20 (documentation, RFC 9637)
    if (h0 === 0x2001 && h1 === 0x0002 && h2 === 0) return true;
    if (h0 === 0x3fff && (h1 & 0xf000) === 0) return true;
    // fc00::/7 (ULA), fe80::/10 (link-local), fec0::/10 (site-local), ff00::/8 (multicast)
    if ((h0 & 0xfe00) === 0xfc00 || (h0 & 0xffc0) === 0xfe80 || (h0 & 0xffc0) === 0xfec0 || (h0 & 0xff00) === 0xff00) return true;
    // Also reject any ::1 / loopback if slipped past above
    if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0 && h6 === 0 && h7 <= 1) return true;
    return false;
  }

  if (!stripped.includes(".")) return true;
  return false;
}

export const isPrivateOrInternalHostname = isPrivateOrLoopbackHost;

export function resolvePublicHttpsUrl(
  raw: string | undefined,
  opts: { allowDevLoopback?: boolean; env?: DevLoopbackEnv } = {},
): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.username || parsed.password) return undefined;
  if (opts.allowDevLoopback && isLoopbackHostname(parsed.hostname)) {
    return isDevLoopbackUrl(trimmed, opts.env) ? parsed.href : undefined;
  }
  if (parsed.protocol !== "https:") return undefined;
  if (isPrivateOrLoopbackHost(parsed.hostname)) return undefined;
  return parsed.href;
}

export function publicHttpsUrl(raw: string | undefined): string | undefined {
  return resolvePublicHttpsUrl(raw);
}

export function devLoopbackUrl(override: string | undefined, env: DevLoopbackEnv = process.env): string | undefined {
  if (!loopbackOverrideAllowed(env)) return undefined;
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

export function devMockServicesBaseUrl(env: DevLoopbackEnv = process.env): string | undefined {
  return devLoopbackUrl(env.MOCK_SERVICES_URL, env) ?? devLoopbackUrl(env.MARKETING_MOCK_BASE_URL, env);
}

export function resolveDevLoopbackUrl(
  override: string | undefined,
  defaultUrl: string,
  env: DevLoopbackEnv = process.env,
  mockPath?: string,
): string {
  const direct = devLoopbackUrl(override, env);
  if (direct) return direct;
  if (mockPath) {
    const mockBase = devMockServicesBaseUrl(env);
    if (mockBase) {
      const cleanPath = mockPath.startsWith("/") ? mockPath : `/${mockPath}`;
      return `${mockBase}${cleanPath}`.replace(/\/+$/, "");
    }
  }
  return defaultUrl;
}

export function devLoopbackOrigin(override: string | undefined, env: DevLoopbackEnv = process.env): string | undefined {
  if (!loopbackOverrideAllowed(env)) return undefined;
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
