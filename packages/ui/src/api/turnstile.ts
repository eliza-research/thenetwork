// spec/browserJoin.md, "The page sends a number only when it is valid and the security check passed"

/** The only third-party origin of the sites; the content security policy allows exactly this one. */
export const turnstileOrigin = "https://challenges.cloudflare.com";

interface TurnstileApi {
  render(element: HTMLElement, options: Readonly<Record<string, unknown>>): string;
  remove(id: string): void;
}

/** What the widget reports: a token for one request, a failure, or an expired token. */
export interface TurnstileCallbacks {
  onPassed: (token: string) => void;
  onFailed: () => void;
  onExpired: () => void;
}

const loadingBySrc = new Map<string, Promise<TurnstileApi | null>>();

function isLoopbackHostname(hostname: string): boolean {
  // Loopback is the whole 127/8 block and every `.localhost` name (RFC 6761), with or
  // without the root dot: a dev page on app.localhost or 127.0.0.2 is still local.
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost") || host === "::1" || host === "[::1]") return true;
  const octets = host.split(".");
  return octets.length === 4
    && octets.every((octet) => /^\d{1,3}$/.test(octet) && Number(octet) <= 255)
    && Number(octets[0]) === 127;
}

export function turnstileScriptSrc(doc: Document = document): string {
  const configured = doc.querySelector<HTMLMetaElement>('meta[name="turnstile-script-url"]')?.content.trim() ?? "";
  const pageHost = doc.defaultView?.location?.hostname ?? (typeof location !== "undefined" ? location.hostname : "");
  if (configured && isLoopbackHostname(pageHost)) {
    try {
      const parsed = new URL(configured);
      if (
        parsed.protocol === "http:" &&
        isLoopbackHostname(parsed.hostname) &&
        !parsed.username &&
        !parsed.password &&
        !parsed.hash &&
        parsed.pathname === "/turnstile/v0/api.js"
      ) {
        return `${parsed.origin}${parsed.pathname}?render=explicit`;
      }
    } catch {
      return `${turnstileOrigin}/turnstile/v0/api.js?render=explicit`;
    }
  }
  return `${turnstileOrigin}/turnstile/v0/api.js?render=explicit`;
}

function load(src: string): Promise<TurnstileApi | null> {
  let pending = loadingBySrc.get(src);
  if (!pending) {
    pending = new Promise((resolve) => {
      const script = document.createElement("script");
      script.src = src;
      script.async = true;
      script.onload = () => {
        const api = (window as unknown as { turnstile?: TurnstileApi }).turnstile ?? null;
        if (!api) {
          script.remove();
          if (loadingBySrc.get(src) === pending) loadingBySrc.delete(src);
        }
        resolve(api);
      };
      script.onerror = () => {
        script.remove();
        if (loadingBySrc.get(src) === pending) loadingBySrc.delete(src);
        resolve(null);
      };
      document.head.append(script);
    });
    loadingBySrc.set(src, pending);
  }
  return pending;
}

/** The site key from `<meta name="turnstile-sitekey">`, or "" when the build had none (the site then has no security check). */
export function turnstileSiteKey(doc: Document = document): string {
  const value = doc.querySelector<HTMLMetaElement>('meta[name="turnstile-sitekey"]')?.content.trim() ?? "";
  return value.startsWith("{{") ? "" : value;
}

/** Shows the widget in the element and returns the function that removes it. A script that does not load counts as a failed check. */
export function mountTurnstile(element: HTMLElement, siteKey: string, callbacks: TurnstileCallbacks): () => void {
  let removed = false;
  let widget: { api: TurnstileApi; id: string } | undefined;
  void load(turnstileScriptSrc(element.ownerDocument)).then((api) => {
    if (removed) return;
    if (!api) {
      callbacks.onFailed();
      return;
    }
    try {
      const id = api.render(element, {
        sitekey: siteKey,
        action: "otp_start",
        callback: callbacks.onPassed,
        "expired-callback": callbacks.onExpired,
        "error-callback": callbacks.onFailed,
      });
      widget = { api, id };
    } catch {
      callbacks.onFailed();
    }
  });
  return () => {
    removed = true;
    if (widget) widget.api.remove(widget.id);
  };
}
