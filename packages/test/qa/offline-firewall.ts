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

export function isLoopbackOrLocalUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (ALLOWED_LOCAL_PROTOCOLS.has(parsed.protocol)) return true;
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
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
      // A copy: the caller must not be able to erase (or forge) blocked-request
      // evidence before assertZeroExternalRequests reads it.
      return [...blocked];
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
