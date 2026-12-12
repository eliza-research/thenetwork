import { parseFormBody, type ServiceContext, type ServiceResult } from "../http-helpers.ts";
import { getLayer2State, type SeedDatingMatch } from "../seeds/index.ts";
import { isBumbleMatchExpired, processDatingChatTurn } from "../services/dating.ts";
import {
  checkWebCaptcha,
  createWebSession,
  escapeHtml,
  htmlResponse,
  readWebSession,
  redirectResponse,
  renderPage,
} from "./layout.ts";

type DatingWebApp = "hinge" | "bumble" | "tinder" | "bumble-bff";

function brandFor(app: DatingWebApp): string {
  if (app === "hinge") return "Hinge Twin";
  if (app === "bumble") return "Bumble Twin";
  if (app === "tinder") return "Tinder Twin";
  return "Bumble BFF Twin";
}

function parseRoute(path: string): { app: DatingWebApp; sub: string; basePath: string } | null {
  const m1 = /^\/web\/dating\/(hinge|bumble|tinder|bumble-bff)(?:\/(.*))?$/.exec(path);
  if (m1) {
    return {
      app: m1[1] as DatingWebApp,
      sub: (m1[2] ?? "").replace(/\/+$/, ""),
      basePath: `/web/dating/${m1[1]}`,
    };
  }
  const m2 = /^\/web\/(hinge|bumble|tinder|bumble-bff)(?:\/(.*))?$/.exec(path);
  if (m2) {
    return {
      app: m2[1] as DatingWebApp,
      sub: (m2[2] ?? "").replace(/\/+$/, ""),
      basePath: `/web/${m2[1]}`,
    };
  }
  return null;
}

export async function handleDatingWeb(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const parsed = parseRoute(url.pathname);
  if (!parsed) return null;

  const captcha = checkWebCaptcha(ctx, "dating", url.pathname);
  if (captcha) return captcha;

  const { app, sub, basePath } = parsed;
  const method = req.method.toUpperCase();
  const l2 = getLayer2State(ctx.state);
  const nowMs = ctx.registry.clock.now();
  const brand = brandFor(app);
  const session = readWebSession(ctx, req, app);

  const navLinks = [
    { href: `${basePath}/discover`, label: app === "bumble-bff" ? "Groups & Friends" : "Discover" },
    { href: `${basePath}/matches`, label: "Matches" },
    { href: `${basePath}/login`, label: session ? "Switch Account" : "Sign In" },
  ];

  if (!sub) {
    return { service: "dating", response: redirectResponse(`${basePath}/discover`) };
  }

  // ── Login ───────────────────────────────────────────────────────────────
  if (sub === "login") {
    if (method === "POST") {
      const form = await parseFormBody(req);
      const { cookieHeader } = createWebSession(ctx, app, form.email || `member@${app}.local`, form.handle || "member");
      return {
        service: "dating",
        response: redirectResponse(`${basePath}/discover`, 303, { "set-cookie": cookieHeader }),
      };
    }
    return {
      service: "dating",
      response: htmlResponse(
        renderPage({
          title: "Sign in",
          brand,
          navLinks,
          session,
          body: `<h1>Sign in to ${escapeHtml(brand)}</h1>
            <form method="POST" action="${escapeHtml(basePath)}/login">
              <label>Email or phone <input name="email" value="member@ntwrk.local" required /></label>
              <label>Display name <input name="handle" value="Alex" required /></label>
              <button type="submit">Continue</button>
            </form>`,
        }),
      ),
    };
  }

  // ── Discover / Swipe / Hinge Prompt Like / BFF Groups ───────────────────
  if (sub === "discover") {
    let banner: string | undefined;
    let matchDialogHtml = "";

    if (method === "POST") {
      const form = await parseFormBody(req);
      const profileId = form.profileId || "";
      const action = (form.action || "like").toLowerCase();
      const promptId = form.promptId || undefined;
      const comment = (form.comment || "").trim() || undefined;
      const profile = l2.datingProfiles.get(profileId);

      if (profile && profile.app === app) {
        if (action === "pass") {
          banner = `Passed on ${profile.firstName}.`;
        } else {
          l2.datingLikes.push({
            id: ctx.registry.nextId(ctx.state, "dlike"),
            app,
            profileId: profile.id,
            promptId,
            comment,
            createdAtMs: nowMs,
          });
          if (profile.mutualLike) {
            const existing = [...l2.datingMatches.values()].find(
              (m) => m.app === app && m.profileId === profile.id && !m.unmatched && !isBumbleMatchExpired(m, nowMs),
            );
            let match: SeedDatingMatch;
            if (existing) {
              match = existing;
            } else {
              for (const m of l2.datingMatches.values()) {
                if (m.app === app && m.profileId === profile.id && !m.unmatched && isBumbleMatchExpired(m, nowMs)) {
                  l2.datingMatches.set(m.id, { ...m, unmatched: true });
                }
              }
              match = {
                id: ctx.registry.nextId(ctx.state, `match_${app.replace("-", "_")}`),
                app,
                profileId: profile.id,
                matchedAtMs: nowMs,
                ...(app === "bumble" ? { expiresAtMs: nowMs + 24 * 3_600_000 } : {}),
                unmatched: false,
                reported: false,
                messages: comment
                  ? [{ id: ctx.registry.nextId(ctx.state, "dmsg"), sender: "agent", text: comment, sentAtMs: nowMs }]
                  : [],
              };
              l2.datingMatches.set(match.id, match);
              if (ctx.state.livingWorld.isEnabled()) {
                ctx.state.livingWorld.onDatingInteraction({
                  app,
                  profileId: profile.id,
                  matchId: match.id,
                  kind: "like",
                  text: comment || undefined,
                  matchedAtMs: match.matchedAtMs,
                  expiresAtMs: match.expiresAtMs,
                  nowMs,
                });
              }
              await ctx.webhooks.dispatch(ctx.state, "dating", "match.created", {
                type: "match.created",
                app,
                matchId: match.id,
                profileId: profile.id,
                city: profile.city,
                matchedAtMs: match.matchedAtMs,
              });
            }
            banner = `Matched with ${profile.firstName}!`;
            matchDialogHtml = `<div role="dialog" aria-label="It's a Match!" data-match-id="${escapeHtml(match.id)}" class="banner">
              <h2>It's a Match with ${escapeHtml(profile.firstName)}!</h2>
              <p><a href="${escapeHtml(basePath)}/chat/${escapeHtml(match.id)}">Open conversation</a></p>
            </div>`;
          } else {
            banner = `Sent like to ${profile.firstName}.`;
          }
        }
      }
    }

    const city = (url.searchParams.get("city") ?? "").trim().toLowerCase();
    const profiles = [...l2.datingProfiles.values()]
      .filter((p) => p.app === app)
      .filter((p) => (!city || p.city === city));

    const cards = profiles
      .map((p) => {
        const promptsHtml = p.prompts
          .map(
            (pr) => `<div data-prompt-id="${escapeHtml(pr.id)}">
              <p><strong>${escapeHtml(pr.question)}</strong>: ${escapeHtml(pr.answer)}</p>
              ${
                app === "hinge"
                  ? `<form method="POST" action="${escapeHtml(basePath)}/discover" aria-label="Like prompt on ${escapeHtml(p.firstName)}">
                      <input type="hidden" name="profileId" value="${escapeHtml(p.id)}" />
                      <input type="hidden" name="promptId" value="${escapeHtml(pr.id)}" />
                      <input type="hidden" name="action" value="like" />
                      <label>Comment on prompt <input name="comment" placeholder="Write a thoughtful reply..." /></label>
                      <button type="submit">Like Prompt</button>
                    </form>`
                  : ""
              }
            </div>`,
          )
          .join("\n");

        return `<article data-profile-id="${escapeHtml(p.id)}" data-age="${p.age}" data-mode="${p.isPlatonicGroup ? "platonic" : "dating"}">
          <h2>${escapeHtml(p.firstName)}, ${p.age}${p.groupName ? ` — ${escapeHtml(p.groupName)}` : ""}</h2>
          <p class="meta">${escapeHtml(p.neighborhood)}, ${escapeHtml(p.city.toUpperCase())} · ${escapeHtml(p.interests.join(", "))}</p>
          <p>${escapeHtml(p.bio)}</p>
          ${promptsHtml}
          <form method="POST" action="${escapeHtml(basePath)}/discover" aria-label="Respond to ${escapeHtml(p.firstName)}">
            <input type="hidden" name="profileId" value="${escapeHtml(p.id)}" />
            <button type="submit" name="action" value="like">${app === "bumble-bff" ? "Connect (Platonic)" : "Like"}</button>
            <button type="submit" name="action" value="pass">Pass</button>
          </form>
        </article>`;
      })
      .join("\n");

    return {
      service: "dating",
      response: htmlResponse(
        renderPage({
          title: app === "bumble-bff" ? "Friends & Groups" : "Discover",
          brand,
          navLinks,
          session,
          statusBanner: banner,
          body: `<h1>${escapeHtml(brand)} — ${app === "bumble-bff" ? "Standalone Platonic Groups & Friends" : "Discover"}</h1>
            ${matchDialogHtml}
            <form method="GET" action="${escapeHtml(basePath)}/discover" aria-label="Filter by city">
              <label>City <select name="city">
                <option value="">All cities</option>
                <option value="nyc"${city === "nyc" ? " selected" : ""}>NYC</option>
                <option value="sf"${city === "sf" ? " selected" : ""}>SF</option>
                <option value="la"${city === "la" ? " selected" : ""}>LA</option>
                <option value="chicago"${city === "chicago" ? " selected" : ""}>Chicago</option>
                <option value="miami"${city === "miami" ? " selected" : ""}>Miami</option>
              </select></label>
              <button type="submit">Filter</button>
            </form>
            <section aria-label="Profiles">${cards || "<p>No profiles found.</p>"}</section>`,
        }),
      ),
    };
  }

  // ── Matches List ────────────────────────────────────────────────────────
  if (sub === "matches") {
    const matches = [...l2.datingMatches.values()].filter((m) => m.app === app && !m.unmatched);
    const rows = matches
      .map((m) => {
        const profile = l2.datingProfiles.get(m.profileId);
        const expired = isBumbleMatchExpired(m, nowMs);
        const remainingHrs =
          m.expiresAtMs !== undefined && m.messages.length === 0
            ? Math.max(0, Math.round((m.expiresAtMs - nowMs) / 3_600_000))
            : null;
        return `<article data-match-id="${escapeHtml(m.id)}" data-expired="${expired ? "true" : "false"}">
          <h2><a href="${escapeHtml(basePath)}/chat/${escapeHtml(m.id)}">${escapeHtml(profile?.firstName ?? m.profileId)}</a></h2>
          <p class="meta">Messages: ${m.messages.length}${
            expired
              ? " · <strong>Expired (24h timer elapsed)</strong>"
              : remainingHrs !== null
                ? ` · Expires in ~${remainingHrs}h`
                : ""
          }</p>
        </article>`;
      })
      .join("\n");

    return {
      service: "dating",
      response: htmlResponse(
        renderPage({
          title: "Matches",
          brand,
          navLinks,
          session,
          body: `<h1>${escapeHtml(brand)} Matches</h1>
            <section aria-label="Matches">${rows || "<p>No active matches yet.</p>"}</section>`,
        }),
      ),
    };
  }

  // ── Chat Thread (/chat/:matchId) ────────────────────────────────────────
  const chatMatch = /^chat\/([^/]+)$/.exec(sub);
  if (chatMatch) {
    const matchId = decodeURIComponent(chatMatch[1]!);
    const match = l2.datingMatches.get(matchId);
    if (!match || match.app !== app) {
      return {
        service: "dating",
        response: htmlResponse(renderPage({ title: "Match not found", brand, navLinks, session, body: "<h1>Match not found</h1>" }), 404),
      };
    }
    const profile = l2.datingProfiles.get(match.profileId);
    const expired = isBumbleMatchExpired(match, nowMs);
    let banner: string | undefined;

    if (method === "POST") {
      if (expired) {
        return {
          service: "dating",
          response: htmlResponse(
            renderPage({
              title: "Match expired",
              brand,
              navLinks,
              session,
              body: `<div role="alert" class="alert"><h1>Match expired</h1><p>This Bumble 24-hour match window has expired before a first message was sent.</p></div>`,
            }),
            410,
          ),
        };
      }
      const form = await parseFormBody(req);
      const text = (form.text || "").trim();
      if (text) {
        await processDatingChatTurn(ctx, match, profile, app, text, true);
        banner = "Message sent.";
      }
    }

    const msgHtml = match.messages
      .map(
        (m) => `<article data-sender="${escapeHtml(m.sender)}">
          <p class="meta"><strong>${m.sender === "agent" ? "You" : escapeHtml(profile?.firstName ?? "Match")}</strong></p>
          <p>${escapeHtml(m.text)}</p>
        </article>`,
      )
      .join("\n");

    const formHtml = expired
      ? `<div role="alert" class="alert">This Bumble match expired after 24 hours without an opening message.</div>`
      : `<form method="POST" action="${escapeHtml(basePath)}/chat/${escapeHtml(match.id)}" aria-label="Send message">
          <label>Message <textarea name="text" rows="3" required></textarea></label>
          <button type="submit">Send</button>
        </form>`;

    return {
      service: "dating",
      response: htmlResponse(
        renderPage({
          title: `Chat with ${profile?.firstName ?? match.profileId}`,
          brand,
          navLinks,
          session,
          statusBanner: banner,
          body: `<h1>Chat with ${escapeHtml(profile?.firstName ?? match.profileId)}</h1>
            <section aria-label="Conversation">${msgHtml || "<p>No messages yet. Say hello!</p>"}</section>
            ${formHtml}`,
        }),
      ),
    };
  }

  return null;
}
