import { parseFormBody, type ServiceContext, type ServiceResult } from "../http-helpers.ts";
import { getLayer2State } from "../seeds/index.ts";
import { getCitizensRegistry, onCitizenOutboundTouch, resolveCitizen } from "../services/citizens.ts";
import {
  checkWebCaptcha,
  createWebSession,
  escapeHtml,
  htmlResponse,
  readWebSession,
  redirectResponse,
  renderPage,
} from "./layout.ts";

export async function handleProfessionalWeb(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const path = url.pathname;
  const method = req.method.toUpperCase();
  const l2 = getLayer2State(ctx.state);
  const nowMs = ctx.registry.clock.now();

  if (path === "/web/linkedin" || path.startsWith("/web/linkedin/")) {
    const captcha = checkWebCaptcha(ctx, "linkedin", path);
    if (captcha) return captcha;

    const session = readWebSession(ctx, req, "linkedin");
    const navLinks = [
      { href: "/web/linkedin/people", label: "People" },
      { href: "/web/linkedin/jobs", label: "Jobs" },
      { href: "/web/linkedin/messaging", label: "Messaging" },
      { href: "/web/linkedin/login", label: session ? "Switch Account" : "Sign In" },
    ];

    if (path === "/web/linkedin" || path === "/web/linkedin/") {
      return { service: "linkedin", response: redirectResponse("/web/linkedin/jobs") };
    }

    if (path === "/web/linkedin/login") {
      if (method === "POST") {
        const form = await parseFormBody(req);
        const { cookieHeader } = createWebSession(ctx, "linkedin", form.email || "recruiter@ntwrk.local", form.handle);
        return {
          service: "linkedin",
          response: redirectResponse("/web/linkedin/jobs", 303, { "set-cookie": cookieHeader }),
        };
      }
      return {
        service: "linkedin",
        response: htmlResponse(
          renderPage({
            title: "Sign in",
            brand: "LinkedIn Twin",
            navLinks,
            session,
            body: `<h1>Sign in to LinkedIn</h1>
              <form method="POST" action="/web/linkedin/login">
                <label>Email <input name="email" type="email" value="member@ntwrk.local" required /></label>
                <label>Password <input name="password" type="password" value="twin-pass" required /></label>
                <button type="submit">Sign in</button>
              </form>`,
          }),
        ),
      };
    }

    if (path === "/web/linkedin/jobs") {
      const city = (url.searchParams.get("city") ?? "").trim().toLowerCase();
      const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
      const jobs = [...l2.jobs.values()]
        .filter((j) => (!city || j.city === city))
        .filter((j) => !q || `${j.title} ${j.company} ${j.description}`.toLowerCase().includes(q));

      const cards = jobs
        .map(
          (j) => `<article data-job-id="${escapeHtml(j.id)}" data-company="${escapeHtml(j.company)}">
            <h2><a href="/web/linkedin/jobs/${escapeHtml(j.id)}">${escapeHtml(j.title)}</a></h2>
            <p class="meta">${escapeHtml(j.company)} · ${escapeHtml(j.location)}${j.compensation ? ` · ${escapeHtml(j.compensation)}` : ""}</p>
            <p>${escapeHtml(j.description)}</p>
          </article>`,
        )
        .join("\n");

      return {
        service: "linkedin",
        response: htmlResponse(
          renderPage({
            title: "Jobs",
            brand: "LinkedIn Twin",
            navLinks,
            session,
            body: `<h1>LinkedIn Jobs</h1>
              <form method="GET" action="/web/linkedin/jobs" aria-label="Search jobs">
                <label>Keywords <input name="q" value="${escapeHtml(q)}" placeholder="Staff Engineer, Designer..." /></label>
                <label>City <select name="city">
                  <option value="">All cities</option>
                  <option value="nyc"${city === "nyc" ? " selected" : ""}>New York (NYC)</option>
                  <option value="sf"${city === "sf" ? " selected" : ""}>San Francisco (SF)</option>
                  <option value="la"${city === "la" ? " selected" : ""}>Los Angeles (LA)</option>
                  <option value="chicago"${city === "chicago" ? " selected" : ""}>Chicago (CHI)</option>
                  <option value="miami"${city === "miami" ? " selected" : ""}>Miami (MIA)</option>
                </select></label>
                <button type="submit">Search Jobs</button>
              </form>
              <section aria-label="Job results">${cards || "<p>No matching jobs found.</p>"}</section>`,
          }),
        ),
      };
    }

    const jobDetail = /^\/web\/linkedin\/jobs\/([^/]+)$/.exec(path);
    if (jobDetail) {
      const jobId = decodeURIComponent(jobDetail[1]!);
      const job = l2.jobs.get(jobId);
      if (!job) {
        return {
          service: "linkedin",
          response: htmlResponse(renderPage({ title: "Not Found", brand: "LinkedIn Twin", navLinks, session, body: "<h1>Job not found</h1>" }), 404),
        };
      }
      let banner: string | undefined;
      if (method === "POST") {
        const form = await parseFormBody(req);
        l2.jobApplications.push({
          id: ctx.registry.nextId(ctx.state, "li_app"),
          jobId: job.id,
          candidateName: form.candidateName || session?.handle || "Member",
          note: form.note || "",
          createdAtMs: nowMs,
        });
        banner = `Application draft saved for ${job.title} at ${job.company}.`;
      }
      return {
        service: "linkedin",
        response: htmlResponse(
          renderPage({
            title: `${job.title} at ${job.company}`,
            brand: "LinkedIn Twin",
            navLinks,
            session,
            statusBanner: banner,
            body: `<article data-job-id="${escapeHtml(job.id)}">
              <h1>${escapeHtml(job.title)}</h1>
              <p class="meta">${escapeHtml(job.company)} · ${escapeHtml(job.location)} · ${escapeHtml(job.team)}</p>
              <p>${escapeHtml(job.description)}</p>
              <form method="POST" action="/web/linkedin/jobs/${escapeHtml(job.id)}" aria-label="Apply for job">
                <label>Your name <input name="candidateName" value="${escapeHtml(session?.handle ?? "")}" required /></label>
                <label>Note to hiring team <textarea name="note" rows="3" required></textarea></label>
                <button type="submit">Submit Application</button>
              </form>
            </article>`,
          }),
        ),
      };
    }

    if (path === "/web/linkedin/people") {
      const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
      const city = (url.searchParams.get("city") ?? "").trim().toLowerCase();
      const reg = getCitizensRegistry(ctx.state);
      const people = [...reg.citizens.values()]
        .filter((c) => !city || c.city === city)
        .filter((c) => !q || `${c.name} ${c.role} ${c.company} ${c.neighborhood} ${c.city} ${c.identities.linkedinHandle}`.toLowerCase().includes(q))
        .slice(0, 50);

      const cards = people
        .map(
          (c) => `<article data-citizen-id="${escapeHtml(c.citizenId)}" data-linkedin-handle="${escapeHtml(c.identities.linkedinHandle)}">
            <h2><a href="/web/linkedin/in/${escapeHtml(c.identities.linkedinHandle)}">${escapeHtml(c.name)}</a> <span class="badge">${escapeHtml(c.state.linkedinConnection)}</span></h2>
            <p class="meta">${escapeHtml(c.role)} at ${escapeHtml(c.company)} · ${escapeHtml(c.neighborhood)}, ${escapeHtml(c.city.toUpperCase())}</p>
          </article>`,
        )
        .join("\n");

      return {
        service: "linkedin",
        response: htmlResponse(
          renderPage({
            title: "People",
            brand: "LinkedIn Twin",
            navLinks,
            session,
            body: `<h1>LinkedIn People Directory</h1>
              <form method="GET" action="/web/linkedin/people" aria-label="Search people">
                <label>Keywords <input name="q" value="${escapeHtml(q)}" placeholder="Founder, Maya Lin, Coffee..." /></label>
                <label>City <select name="city">
                  <option value="">All cities</option>
                  <option value="nyc"${city === "nyc" ? " selected" : ""}>NYC</option>
                  <option value="sf"${city === "sf" ? " selected" : ""}>SF</option>
                  <option value="la"${city === "la" ? " selected" : ""}>LA</option>
                  <option value="chicago"${city === "chicago" ? " selected" : ""}>Chicago</option>
                  <option value="miami"${city === "miami" ? " selected" : ""}>Miami</option>
                </select></label>
                <button type="submit">Search People</button>
              </form>
              <section aria-label="People results">${cards || "<p>No matching people found.</p>"}</section>`,
          }),
        ),
      };
    }

    const connectMatch = /^\/web\/linkedin\/in\/([^/]+)\/connect$/.exec(path);
    if (connectMatch && method === "POST") {
      const handle = decodeURIComponent(connectMatch[1]!);
      const form = await parseFormBody(req);
      const note = (form.note || "").trim();
      const action = (form.action || "connect").trim().toLowerCase();
      const fromHandle = session?.handle.toLowerCase() ?? "ntwrk_official";
      const citizen = resolveCitizen(ctx.state, { linkedinHandle: handle, citizenId: handle, apolloPersonId: handle });
      if (citizen) {
        if (action === "withdraw") {
          for (const inv of ctx.state.linkedinInvitations.values()) {
            if (inv.fromHandle === fromHandle && inv.toCitizenId === citizen.citizenId && inv.status === "pending") {
              inv.status = "withdrawn";
              inv.updatedAtMs = nowMs;
            }
          }
          const stillPending = [...ctx.state.linkedinInvitations.values()].some(
            inv => inv.toCitizenId === citizen.citizenId && inv.status === "pending",
          );
          if (!stillPending && citizen.state.linkedinConnection === "pending") {
            citizen.state.linkedinConnection = "withdrawn";
          }
        } else if (citizen.state.linkedinConnection !== "1st" && citizen.state.linkedinConnection !== "blocked") {
          const pendingInv = [...ctx.state.linkedinInvitations.values()].find((inv) => {
            if (inv.fromHandle !== fromHandle || inv.status !== "pending") return false;
            if (inv.toCitizenId === citizen.citizenId) return true;
            const invHandle = inv.handle ?? inv.toHandle ?? "";
            return invHandle !== "" && invHandle.toLowerCase() === citizen.identities.linkedinHandle.toLowerCase();
          });
          if (pendingInv) {
            pendingInv.updatedAtMs = nowMs;
          } else {
            const invId = ctx.registry.nextId(ctx.state, "li_inv");
            ctx.state.linkedinInvitations.set(invId, {
              id: invId,
              fromHandle,
              toHandle: citizen.identities.linkedinHandle,
              toCitizenId: citizen.citizenId,
              note,
              status: "pending",
              createdAtMs: nowMs,
              updatedAtMs: nowMs,
            });
            citizen.state.linkedinConnection = "pending";
            onCitizenOutboundTouch(ctx, {
              surface: "linkedin_invite",
              platform: "linkedin",
              citizen,
              senderHandle: fromHandle,
              text: note,
              invitationId: invId,
            });
          }
        }
        return {
          service: "linkedin",
          response: redirectResponse(`/web/linkedin/in/${encodeURIComponent(citizen.identities.linkedinHandle)}`, 303),
        };
      }
      return {
        service: "linkedin",
        response: htmlResponse(renderPage({ title: "Profile not found", brand: "LinkedIn Twin", navLinks, session, body: "<h1>Profile not found</h1>" }), 404),
      };
    }

    const profileMatch = /^\/web\/linkedin\/in\/([^/]+)$/.exec(path);
    if (profileMatch) {
      const rawHandle = decodeURIComponent(profileMatch[1]!);
      const handle = rawHandle.toLowerCase();
      const citizen = resolveCitizen(ctx.state, { linkedinHandle: rawHandle, citizenId: rawHandle, apolloPersonId: rawHandle, linkedinUrl: rawHandle });
      const persona = [...l2.personas.values()].find((p) => p.handle.toLowerCase() === handle || p.id === rawHandle);
      const worldPerson = ctx.state.livingWorld.getPopulation().resolveByAnyIdentifier(rawHandle);
      if (!citizen && !persona && !worldPerson) {
        return {
          service: "linkedin",
          response: htmlResponse(renderPage({ title: "Profile not found", brand: "LinkedIn Twin", navLinks, session, body: "<h1>Profile not found</h1>" }), 404),
        };
      }
      const displayName = citizen?.name ?? worldPerson?.name ?? persona!.fullName;
      const displayHandle = citizen?.identities.linkedinHandle ?? worldPerson?.linkedin.handle ?? persona!.handle;
      const displayRole = citizen?.role ?? worldPerson?.linkedin.title ?? persona!.role;
      const displayCompany = citizen?.company ?? worldPerson?.linkedin.company ?? persona?.company ?? "";
      const displayNeighborhood = citizen?.neighborhood ?? worldPerson?.neighborhood ?? persona!.neighborhood;
      const displayCity = citizen?.city ?? worldPerson?.city ?? persona!.city;
      const displayTags = persona
        ? persona.tags
        : worldPerson
          ? [...worldPerson.interests, ...worldPerson.skills]
          : citizen
            ? [citizen.archetype, citizen.companyDomain]
            : [];

      let banner: string | undefined;
      if (method === "POST") {
        const form = await parseFormBody(req);
        const note = (form.message || form.note || "").trim();
        const invId = ctx.registry.nextId(ctx.state, "li_inv");
        const invitee = worldPerson?.linkedin.urn ?? `urn:li:person:${displayHandle}`;
        ctx.state.linkedinInvitations.set(invId, {
          id: invId,
          invitee,
          handle: displayHandle,
          ...(note ? { message: note } : {}),
          status: "pending",
          createdAtMs: nowMs,
          updatedAtMs: nowMs,
        });
        if (ctx.state.livingWorld.isEnabled()) {
          ctx.state.livingWorld.onLinkedInInvite({
            invitee,
            handle: displayHandle,
            message: note || undefined,
            invitationId: invId,
            nowMs,
          });
        }
        banner = `Connection request sent to ${displayName} (@${displayHandle}).`;
      }

      const existingConn = ctx.state.linkedinConnections.get(displayHandle);
      const latestInv = [...ctx.state.linkedinInvitations.values()]
        .filter((i) => (i.handle ?? i.toHandle ?? "").toLowerCase() === displayHandle.toLowerCase())
        .pop();
      const connStatus =
        citizen?.state.linkedinConnection ??
        (ctx.state.livingWorld.isEnabled() && worldPerson && worldPerson.linkedin.connectionStatus !== "none"
          ? worldPerson.linkedin.connectionStatus
          : undefined) ??
        (existingConn ? "accepted" : latestInv?.status ?? "none");
      const connectControl = citizen
        ? connStatus === "pending"
          ? `<form method="POST" action="/web/linkedin/in/${escapeHtml(displayHandle)}/connect" aria-label="Withdraw connection request">
              <input type="hidden" name="action" value="withdraw" />
              <button type="submit">Withdraw Invitation</button>
            </form>`
          : connStatus === "1st"
            ? `<p class="badge" data-connection-status="1st">1st-degree connection</p>`
            : `<form method="POST" action="/web/linkedin/in/${escapeHtml(displayHandle)}/connect" aria-label="Connect with ${escapeHtml(displayName)}">
                <label>Connection note <input name="note" placeholder="Hi! Would love to connect." /></label>
                <button type="submit">Connect</button>
              </form>`
        : `<form method="POST" action="/web/linkedin/in/${escapeHtml(displayHandle)}" aria-label="Connect with ${escapeHtml(displayName)}">
            <label>Connection note <textarea name="message" rows="2" placeholder="Optional note..."></textarea></label>
            <button type="submit" data-action="connect">${connStatus === "accepted" ? "Connected" : connStatus === "pending" ? "Pending (Resend)" : "Connect"}</button>
          </form>`;
      return {
        service: "linkedin",
        response: htmlResponse(
          renderPage({
            title: displayName,
            brand: "LinkedIn Twin",
            navLinks,
            session,
            statusBanner: banner,
            body: `<article data-profile-handle="${escapeHtml(displayHandle)}" data-connection-status="${escapeHtml(connStatus)}">
              <h1>${escapeHtml(displayName)} <span class="badge">${escapeHtml(connStatus)}</span></h1>
              <p class="meta">${escapeHtml(displayRole)}${displayCompany ? ` at ${escapeHtml(displayCompany)}` : ""} · ${escapeHtml(displayNeighborhood)}, ${escapeHtml(displayCity.toUpperCase())}</p>
              <p data-testid="connection-status">Connection status: <strong>${escapeHtml(connStatus)}</strong></p>
              <p>Tags: ${escapeHtml(displayTags.join(", "))}</p>
              ${connectControl}
              <form method="POST" action="/web/linkedin/messaging" aria-label="Message ${escapeHtml(displayName)}">
                <input type="hidden" name="toHandle" value="${escapeHtml(displayHandle)}" />
                <label>Direct message <textarea name="text" rows="3" required></textarea></label>
                <button type="submit">Send Message</button>
              </form>
            </article>`,
          }),
        ),
      };
    }

    if (path === "/web/linkedin/messaging") {
      let banner: string | undefined;
      if (method === "POST") {
        const form = await parseFormBody(req);
        const toHandle = (form.toHandle || "").trim();
        const text = (form.text || "").trim();
        if (toHandle && text) {
          const citizen = resolveCitizen(ctx.state, { linkedinHandle: toHandle, citizenId: toHandle });
          ctx.state.socialDms.push({
            id: ctx.registry.nextId(ctx.state, "dm_li"),
            platform: "linkedin",
            fromHandle: session?.handle ?? "network_agent",
            toHandle: citizen?.identities.linkedinHandle ?? toHandle,
            text,
            createdAtMs: nowMs,
            delivered: true,
          });
          if (ctx.state.livingWorld.isEnabled()) {
            ctx.state.livingWorld.onLinkedInDm({
              toHandle,
              text,
              nowMs,
            });
          }
          if (citizen) {
            onCitizenOutboundTouch(ctx, {
              surface: "linkedin_dm",
              platform: "linkedin",
              citizen,
              senderHandle: session?.handle ?? "network_agent",
              text,
            });
          }
          banner = `Sent LinkedIn message to @${toHandle}.`;
        }
      }
      const dms = ctx.state.socialDms.filter((d) => d.platform === "linkedin");
      const threadHtml = dms
        .map(
          (d) => `<article data-dm-id="${escapeHtml(d.id)}">
            <p class="meta">From <strong>${escapeHtml(d.fromHandle)}</strong> to <strong>${escapeHtml(d.toHandle)}</strong></p>
            <p>${escapeHtml(d.text)}</p>
          </article>`,
        )
        .join("\n");
      return {
        service: "linkedin",
        response: htmlResponse(
          renderPage({
            title: "Messaging",
            brand: "LinkedIn Twin",
            navLinks,
            session,
            statusBanner: banner,
            body: `<h1>LinkedIn Messaging</h1>
              <form method="POST" action="/web/linkedin/messaging" aria-label="Compose message">
                <label>Recipient handle <input name="toHandle" placeholder="maya_chen" required /></label>
                <label>Message <textarea name="text" rows="3" required></textarea></label>
                <button type="submit">Send Message</button>
              </form>
              <section aria-label="Sent messages">${threadHtml || "<p>No messages yet.</p>"}</section>`,
          }),
        ),
      };
    }
  }

  // ── X Web Twin (/web/x/*) ───────────────────────────────────────────────
  if (path === "/web/x" || path.startsWith("/web/x/")) {
    const captcha = checkWebCaptcha(ctx, "x", path);
    if (captcha) return captcha;

    const session = readWebSession(ctx, req, "x");
    const navLinks = [
      { href: "/web/x/search", label: "Search" },
      { href: "/web/x/messages", label: "Messages" },
      { href: "/web/x/login", label: session ? "Switch Account" : "Log In" },
    ];

    if (path === "/web/x" || path === "/web/x/") {
      return { service: "x", response: redirectResponse("/web/x/search") };
    }

    if (path === "/web/x/login") {
      if (method === "POST") {
        const form = await parseFormBody(req);
        const { cookieHeader } = createWebSession(ctx, "x", form.email || "agent@x.local", form.handle || "ntwrk_bot");
        return {
          service: "x",
          response: redirectResponse("/web/x/search", 303, { "set-cookie": cookieHeader }),
        };
      }
      return {
        service: "x",
        response: htmlResponse(
          renderPage({
            title: "Log in",
            brand: "X Twin",
            navLinks,
            session,
            body: `<h1>Log in to X</h1>
              <form method="POST" action="/web/x/login">
                <label>Handle <input name="handle" value="ntwrk_bot" required /></label>
                <label>Password <input name="password" type="password" value="twin-pass" required /></label>
                <button type="submit">Log in</button>
              </form>`,
          }),
        ),
      };
    }

    if (path === "/web/x/search") {
      let banner: string | undefined;
      if (method === "POST") {
        const form = await parseFormBody(req);
        const text = (form.text || "").trim();
        if (text) {
          const id = ctx.registry.nextId(ctx.state, "tw");
          ctx.state.socialPosts.set(id, {
            id,
            platform: "x",
            authorHandle: session?.handle ?? "ntwrk_bot",
            text,
            createdAtMs: nowMs,
            shadowbanned: false,
            impressions: 120,
            likes: 4,
            replies: 1,
            clicks: 2,
            shares: 0,
            status: "published",
            comments: [],
          });
          banner = "Post published to X timeline.";
        }
      }

      const q = (url.searchParams.get("q") ?? "").trim().toLowerCase();
      const posts = [...ctx.state.socialPosts.values()]
        .filter((p) => p.platform === "x")
        .filter((p) => !q || `${p.authorHandle} ${p.text}`.toLowerCase().includes(q));

      const cofounders = [...l2.cofounders.values()].filter(
        (c) => !q || `${c.name} ${c.handle} ${c.domain} ${c.bio}`.toLowerCase().includes(q),
      );

      const postHtml = posts
        .map(
          (p) => `<article data-post-id="${escapeHtml(p.id)}">
            <p class="meta"><strong>@${escapeHtml(p.authorHandle)}</strong> · <a href="/web/x/post/${escapeHtml(p.id)}">Open thread</a></p>
            <p>${escapeHtml(p.text)}</p>
          </article>`,
        )
        .join("\n");

      const cfHtml = cofounders
        .map(
          (c) => `<article data-cofounder-id="${escapeHtml(c.id)}">
            <p class="meta"><strong>${escapeHtml(c.name)}</strong> (@${escapeHtml(c.handle)}) · ${escapeHtml(c.city.toUpperCase())} · ${escapeHtml(c.role)}</p>
            <p>${escapeHtml(c.bio)}</p>
          </article>`,
        )
        .join("\n");

      return {
        service: "x",
        response: htmlResponse(
          renderPage({
            title: "Search",
            brand: "X Twin",
            navLinks,
            session,
            statusBanner: banner,
            body: `<h1>X Search & Builders</h1>
              <form method="GET" action="/web/x/search" aria-label="Search X">
                <label>Query <input name="q" value="${escapeHtml(q)}" placeholder="cofounder, hiring, nyc..." /></label>
                <button type="submit">Search</button>
              </form>
              <form method="POST" action="/web/x/search" aria-label="Compose post">
                <label>New post <textarea name="text" rows="2" placeholder="What's happening?" required></textarea></label>
                <button type="submit">Post</button>
              </form>
              <section aria-label="Posts">${postHtml || "<p>No live posts match this query yet.</p>"}</section>
              <section aria-label="Cofounder & builder directory"><h2>Founders & Builders</h2>${cfHtml}</section>`,
          }),
        ),
      };
    }

    const postDetail = /^\/web\/x\/post\/([^/]+)$/.exec(path);
    if (postDetail) {
      const id = decodeURIComponent(postDetail[1]!);
      const post = ctx.state.socialPosts.get(id);
      if (!post) {
        return {
          service: "x",
          response: htmlResponse(renderPage({ title: "Post not found", brand: "X Twin", navLinks, session, body: "<h1>Post not found</h1>" }), 404),
        };
      }
      let banner: string | undefined;
      if (method === "POST") {
        const form = await parseFormBody(req);
        const replyText = (form.text || "").trim();
        if (replyText) {
          post.comments.push({
            id: ctx.registry.nextId(ctx.state, "twr"),
            author: session?.handle ?? "ntwrk_bot",
            text: replyText,
            createdAtMs: nowMs,
          });
          post.replies += 1;
          banner = "Reply posted.";
        }
      }
      const repliesHtml = post.comments
        .map((c) => `<article><p class="meta">@${escapeHtml(c.author)}</p><p>${escapeHtml(c.text)}</p></article>`)
        .join("\n");
      return {
        service: "x",
        response: htmlResponse(
          renderPage({
            title: `Post by @${post.authorHandle}`,
            brand: "X Twin",
            navLinks,
            session,
            statusBanner: banner,
            body: `<article data-post-id="${escapeHtml(post.id)}">
              <h1>@${escapeHtml(post.authorHandle)}</h1>
              <p>${escapeHtml(post.text)}</p>
              <form method="POST" action="/web/x/post/${escapeHtml(post.id)}" aria-label="Reply to post">
                <label>Reply <textarea name="text" rows="2" required></textarea></label>
                <button type="submit">Reply</button>
              </form>
            </article>
            <section aria-label="Replies">${repliesHtml || "<p>No replies yet.</p>"}</section>`,
          }),
        ),
      };
    }

    if (path === "/web/x/messages") {
      let banner: string | undefined;
      if (method === "POST") {
        const form = await parseFormBody(req);
        const toHandle = (form.toHandle || "").trim().replace(/^@/, "");
        const text = (form.text || "").trim();
        if (toHandle && text) {
          ctx.state.socialDms.push({
            id: ctx.registry.nextId(ctx.state, "dm_x"),
            platform: "x",
            fromHandle: session?.handle ?? "ntwrk_bot",
            toHandle,
            text,
            createdAtMs: nowMs,
            delivered: true,
          });
          banner = `Sent X DM to @${toHandle}.`;
        }
      }
      const dms = ctx.state.socialDms.filter((d) => d.platform === "x");
      const listHtml = dms
        .map(
          (d) => `<article data-dm-id="${escapeHtml(d.id)}">
            <p class="meta">@${escapeHtml(d.fromHandle)} → @${escapeHtml(d.toHandle)}</p>
            <p>${escapeHtml(d.text)}</p>
          </article>`,
        )
        .join("\n");
      return {
        service: "x",
        response: htmlResponse(
          renderPage({
            title: "Messages",
            brand: "X Twin",
            navLinks,
            session,
            statusBanner: banner,
            body: `<h1>X Direct Messages</h1>
              <form method="POST" action="/web/x/messages" aria-label="Send DM">
                <label>To handle <input name="toHandle" placeholder="alex_builds" required /></label>
                <label>Message <textarea name="text" rows="3" required></textarea></label>
                <button type="submit">Send DM</button>
              </form>
              <section aria-label="DM history">${listHtml || "<p>No direct messages yet.</p>"}</section>`,
          }),
        ),
      };
    }
  }

  return null;
}
