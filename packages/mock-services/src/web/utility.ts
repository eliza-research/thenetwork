import { parseFormBody, type ServiceContext, type ServiceResult } from "../http-helpers.ts";
import { getLayer2State } from "../seeds/index.ts";
import {
  escapeHtml,
  htmlResponse,
  redirectResponse,
  renderPage,
} from "./layout.ts";

export async function handleUtilityWeb(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const path = url.pathname;
  const method = req.method.toUpperCase();
  const l2 = getLayer2State(ctx.state);
  const nowMs = ctx.registry.clock.now();

  // ── 1. Twin Webmail Inbox (/web/mail and /web/mail/:id) ─────────────────
  if (path === "/web/mail" || path === "/web/mail/") {
    const toFilter = (url.searchParams.get("to") ?? "").trim().toLowerCase();
    const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
    const emails = [...ctx.state.emailMessages.values()]
      .filter((e) => !toFilter || e.to.some((addr) => addr.toLowerCase().includes(toFilter)))
      .filter((e) => !q || `${e.subject} ${e.text} ${e.from}`.toLowerCase().includes(q))
      .sort((a, b) => b.createdAtMs - a.createdAtMs);

    const rows = emails
      .map(
        (e) => `<article data-email-id="${escapeHtml(e.id)}" data-provider="${escapeHtml(e.provider)}">
          <h2><a href="/web/mail/${escapeHtml(e.id)}">${escapeHtml(e.subject)}</a></h2>
          <p class="meta">From: ${escapeHtml(e.from)} · To: ${escapeHtml(e.to.join(", "))} · Status: ${escapeHtml(e.status)}</p>
          <p>${escapeHtml(e.text)}</p>
        </article>`,
      )
      .join("\n");

    return {
      service: "resend",
      response: htmlResponse(
        renderPage({
          title: "Inbox",
          brand: "Twin Webmail",
          navLinks: [{ href: "/web/mail", label: "All Mail" }],
          body: `<h1>Twin Webmail Inbox</h1>
            <form method="GET" action="/web/mail" aria-label="Filter inbox">
              <label>Recipient (to) <input name="to" value="${escapeHtml(toFilter)}" placeholder="member@ntwrk.local" /></label>
              <label>Search <input name="q" value="${escapeHtml(q)}" placeholder="OTP, magic link, Craigslist..." /></label>
              <button type="submit">Filter Inbox</button>
            </form>
            <section aria-label="Messages">${rows || "<p>Inbox is empty.</p>"}</section>`,
        }),
      ),
    };
  }

  const mailDetail = /^\/web\/mail\/([^/]+)$/.exec(path);
  if (mailDetail) {
    const id = decodeURIComponent(mailDetail[1]!);
    const email = ctx.state.emailMessages.get(id);
    if (!email) {
      return {
        service: "resend",
        response: htmlResponse(renderPage({ title: "Message not found", brand: "Twin Webmail", body: "<h1>Message not found</h1>" }), 404),
      };
    }
    email.opened = true;
    return {
      service: "resend",
      response: htmlResponse(
        renderPage({
          title: email.subject,
          brand: "Twin Webmail",
          navLinks: [{ href: "/web/mail", label: "Back to Inbox" }],
          body: `<article data-email-id="${escapeHtml(email.id)}">
            <h1>${escapeHtml(email.subject)}</h1>
            <p class="meta">From: ${escapeHtml(email.from)} · To: ${escapeHtml(email.to.join(", "))} · Sent: ${escapeHtml(new Date(email.createdAtMs).toISOString())}</p>
            <pre style="white-space:pre-wrap;font-family:inherit">${escapeHtml(email.text)}</pre>
          </article>`,
        }),
      ),
    };
  }

  // ── 2. Eliza Cloud PKCE SSO Consent (/cloud/authorize) ──────────────────
  if (path === "/cloud/authorize") {
    if (method === "POST") {
      const form = await parseFormBody(req);
      const redirectUri = (form.redirect_uri || "http://127.0.0.1:8790/api/auth/cloud/callback").trim();
      const state = form.state || "";
      const codeChallenge = form.code_challenge || "";
      const decision = (form.decision || "approve").toLowerCase();
      const email = (form.email || "member@ntwrk.local").trim();

      let target: URL;
      try {
        target = new URL(redirectUri);
      } catch {
        return {
          service: "ops",
          response: htmlResponse(renderPage({ title: "Invalid redirect", brand: "Eliza Cloud SSO Twin", body: "<h1>Invalid redirect_uri</h1>" }), 400),
        };
      }

      if (decision === "deny") {
        target.searchParams.set("error", "access_denied");
        if (state) target.searchParams.set("state", state);
        return { service: "ops", response: redirectResponse(target.toString(), 302) };
      }

      const code = ctx.registry.nextId(ctx.state, "ec_code");
      l2.cloudAuthCodes.set(code, {
        code,
        email,
        codeChallenge,
        redirectUri,
        createdAtMs: nowMs,
      });
      target.searchParams.set("code", code);
      if (state) target.searchParams.set("state", state);
      return {
        service: "ops",
        response: redirectResponse(target.toString(), 302),
        requestSummary: { op: "cloud_authorize_approve", email },
      };
    }

    const clientId = url.searchParams.get("client_id") ?? "thenetwork-web";
    const redirectUri = url.searchParams.get("redirect_uri") ?? "http://127.0.0.1:8790/api/auth/cloud/callback";
    const state = url.searchParams.get("state") ?? "";
    const codeChallenge = url.searchParams.get("code_challenge") ?? "";
    const scope = url.searchParams.get("scope") ?? "openid profile email";

    return {
      service: "ops",
      response: htmlResponse(
        renderPage({
          title: "Authorize Application",
          brand: "Eliza Cloud SSO Twin",
          body: `<h1>Authorize ${escapeHtml(clientId)}</h1>
            <p class="meta">Requested scopes: ${escapeHtml(scope)}</p>
            <form method="POST" action="/cloud/authorize" aria-label="Eliza Cloud authorization">
              <input type="hidden" name="redirect_uri" value="${escapeHtml(redirectUri)}" />
              <input type="hidden" name="state" value="${escapeHtml(state)}" />
              <input type="hidden" name="code_challenge" value="${escapeHtml(codeChallenge)}" />
              <label>Eliza Cloud Account Email <input name="email" type="email" value="member@ntwrk.local" required /></label>
              <div style="display:flex;gap:10px">
                <button type="submit" name="decision" value="approve">Approve &amp; Continue</button>
                <button type="submit" name="decision" value="deny" style="background:#666;border-color:#666">Deny</button>
              </div>
            </form>`,
        }),
      ),
    };
  }

  return null;
}
