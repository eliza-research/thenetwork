import type { ServiceContext, ServiceResult } from "../http-helpers.ts";
import { getLayer2State, type WebSessionRecord } from "../seeds/index.ts";
import type { MockServiceName } from "../state.ts";

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function htmlResponse(
  html: string,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      ...headers,
    },
  });
}

export function redirectResponse(
  location: string,
  status = 303,
  headers: Record<string, string> = {},
): Response {
  return new Response(null, {
    status,
    headers: {
      location,
      "cache-control": "no-store",
      ...headers,
    },
  });
}

export function renderPage(opts: {
  title: string;
  brand: string;
  navLinks?: ReadonlyArray<{ href: string; label: string }>;
  session?: WebSessionRecord | null;
  statusBanner?: string;
  jsonLd?: ReadonlyArray<Record<string, unknown>>;
  body: string;
}): string {
  const navHtml = (opts.navLinks ?? [])
    .map((link) => `<a href="${escapeHtml(link.href)}">${escapeHtml(link.label)}</a>`)
    .join(" ");

  const jsonLdHtml = (opts.jsonLd ?? [])
    .map((obj) => `<script type="application/ld+json">${JSON.stringify(obj).replace(/</g, "\\u003c")}</script>`)
    .join("\n");

  const sessionHtml = opts.session
    ? `<span data-signed-in="${escapeHtml(opts.session.email)}">Signed in as ${escapeHtml(opts.session.handle)}</span>`
    : `<span data-signed-in="false">Guest</span>`;

  const bannerHtml = opts.statusBanner
    ? `<div role="status" class="banner">${escapeHtml(opts.statusBanner)}</div>`
    : "";

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(opts.title)} — ${escapeHtml(opts.brand)}</title>
  <style>
    body{font-family:system-ui,-apple-system,sans-serif;max-width:960px;margin:0 auto;padding:16px;line-height:1.45;color:#111;background:#fafafa}
    header{display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between;border-bottom:1px solid #ddd;padding-bottom:10px;margin-bottom:16px}
    nav{display:flex;flex-wrap:wrap;gap:10px}
    a{color:#0b57d0}
    article,section{background:#fff;border:1px solid #e2e2e2;border-radius:8px;padding:14px;margin-bottom:12px}
    form{display:grid;gap:8px;margin-top:8px}
    label{display:grid;gap:4px;font-weight:600;font-size:14px}
    input,textarea,select,button{font:inherit;padding:6px 8px;border:1px solid #bbb;border-radius:4px}
    button{cursor:pointer;background:#111;color:#fff;border-color:#111;width:fit-content}
    .banner{background:#e8f5e9;border:1px solid #81c784;padding:10px;border-radius:6px;margin-bottom:12px}
    .alert{background:#ffebee;border:1px solid #e57373;padding:10px;border-radius:6px;margin-bottom:12px}
    .meta{color:#555;font-size:13px}
    .badge{display:inline-block;padding:2px 6px;border-radius:4px;background:#eee;font-size:12px;margin-right:6px}
  </style>
  ${jsonLdHtml}
</head>
<body>
  <header>
    <strong>${escapeHtml(opts.brand)}</strong>
    <nav aria-label="Primary">${navHtml}</nav>
    ${sessionHtml}
  </header>
  ${bannerHtml}
  <main>
    ${opts.body}
  </main>
</body>
</html>`;
}

export function readCookie(req: Request, name: string): string | null {
  const header = req.headers.get("cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return null;
}

export function readWebSession(ctx: ServiceContext, req: Request, site: string): WebSessionRecord | null {
  const l2 = getLayer2State(ctx.state);
  const token = readCookie(req, `twin_sess_${site}`);
  if (!token) return null;
  return l2.webSessions.get(token) ?? null;
}

export function createWebSession(
  ctx: ServiceContext,
  site: string,
  email: string,
  handle?: string,
): { session: WebSessionRecord; cookieHeader: string } {
  const l2 = getLayer2State(ctx.state);
  const token = ctx.registry.nextId(ctx.state, `ws_${site}`);
  const cleanEmail = (email.trim() || `user@${site}.local`).toLowerCase();
  const cleanHandle = (handle?.trim() || cleanEmail.split("@")[0] || "member").replace(/^@+/, "").toLowerCase() || "member";
  for (const [oldToken, old] of l2.webSessions) {
    if (old.site === site && old.email.toLowerCase() === cleanEmail) l2.webSessions.delete(oldToken);
  }
  const session: WebSessionRecord = {
    token,
    site,
    email: cleanEmail,
    handle: cleanHandle,
    createdAtMs: ctx.registry.clock.now(),
  };
  l2.webSessions.set(token, session);
  return {
    session,
    cookieHeader: `twin_sess_${site}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax`,
  };
}

export function checkWebCaptcha(
  ctx: ServiceContext,
  service: MockServiceName,
  path: string,
): ServiceResult | null {
  const nowMs = ctx.registry.clock.now();
  const fault =
    ctx.chaos.domainFaultOf(service, path, nowMs, "captcha_wave", ctx.state.sessionId) ??
    (service !== "web" ? ctx.chaos.domainFaultOf("web", path, nowMs, "captcha_wave", ctx.state.sessionId) : null);
  if (!fault) return null;

  const ruleProb = Math.max(0, Math.min(1, fault.rule.probability));
  const faultProb = Math.max(0, Math.min(1, fault.fault.probability));
  const effectiveProb = ruleProb * faultProb;
  if (effectiveProb <= 0) return null;
  if (effectiveProb < 1) {
    ctx.state.seq += 1;
    const rng = ctx.registry.forkRng(ctx.state, "web_captcha", fault.rule.id, service, path, nowMs, ctx.state.seq);
    if (!rng.bool(effectiveProb)) return null;
  }

  const html = renderPage({
    title: "Security verification",
    brand: "Verification Gate",
    body: `<section data-challenge="captcha" aria-label="Security verification">
      <h1>Verify you are human</h1>
      <p>Automated traffic triggered a security verification challenge on ${escapeHtml(path)}.</p>
      <p class="meta">Challenge rule: ${escapeHtml(fault.rule.id)}. Complete verification manually in a visible browser.</p>
    </section>`,
  });

  return {
    service,
    chaosApplied: fault.rule.id,
    response: htmlResponse(html, 403),
    requestSummary: { webCaptcha: true, path },
  };
}

export function formatMoney(cents: number): string {
  if (cents <= 0) return "Free";
  return `$${(cents / 100).toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
}
