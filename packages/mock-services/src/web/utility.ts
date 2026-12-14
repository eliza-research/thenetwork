import type { ServiceContext, ServiceResult } from "../http-helpers.ts";
import {
  escapeHtml,
  htmlResponse,
  renderPage,
} from "./layout.ts";

export async function handleUtilityWeb(
  ctx: ServiceContext,
  _req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const path = url.pathname;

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
    let id: string;
    try { id = decodeURIComponent(mailDetail[1]!); } catch { return { service: "resend", response: htmlResponse(renderPage({ title: "Message not found", brand: "Twin Webmail", body: "<h1>Message not found</h1>" }), 404) }; }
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

  return null;
}
