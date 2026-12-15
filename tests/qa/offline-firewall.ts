export interface OfflineFirewallBlockedRequest {
  url: string;
  method: string;
  resourceType?: string;
}

export interface OfflineFirewallHandle {
  readonly blocked: readonly OfflineFirewallBlockedRequest[];
  reset(): void;
  assertZeroExternalRequests(label?: string): void;
}

export interface OfflineFirewallRouteLike {
  request(): { url(): string; method(): string; resourceType?(): string };
  continue(): Promise<void>;
  abort(errorCode?: string): Promise<void>;
}

export interface OfflineFirewallContextLike {
  route(
    url: string | RegExp,
    handler: (route: OfflineFirewallRouteLike) => Promise<void> | void,
  ): Promise<void>;
}

const ALLOWED_LOCAL_PROTOCOLS = new Set(["data:", "blob:", "about:", "javascript:"]);
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/** Loopback is the whole 127/8 block and every `.localhost` name (RFC 6761), not only 127.0.0.1. */
function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (LOOPBACK_HOSTS.has(host) || host.endsWith(".localhost")) return true;
  const octets = host.split(".");
  return octets.length === 4
    && octets.every((octet) => /^\d{1,3}$/.test(octet) && Number(octet) <= 255)
    && (Number(octets[0]) === 127 || host === "0.0.0.0");
}

export function isLoopbackOrLocalUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (ALLOWED_LOCAL_PROTOCOLS.has(parsed.protocol)) return true;
    return isLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
}

export async function installOfflineFirewall(
  context: OfflineFirewallContextLike,
): Promise<OfflineFirewallHandle> {
  const blocked: OfflineFirewallBlockedRequest[] = [];
  await context.route("**/*", async (route) => {
    const req = route.request();
    const url = req.url();
    if (isLoopbackOrLocalUrl(url)) {
      await route.continue();
      return;
    }
    blocked.push({
      url,
      method: req.method(),
      ...(req.resourceType ? { resourceType: req.resourceType() } : {}),
    });
    await route.abort("blockedbyclient");
  });
  return {
    get blocked() {
      return blocked;
    },
    reset() {
      blocked.length = 0;
    },
    assertZeroExternalRequests(label?: string) {
      if (blocked.length > 0) {
        const prefix = label ? `[${label}] ` : "";
        const summary = blocked.map((r) => `${r.method} ${r.url}`).join(", ");
        throw new Error(`${prefix}Expected zero non-loopback network requests, blocked ${blocked.length}: ${summary}`);
      }
    },
  };
}
