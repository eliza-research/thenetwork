import { jsonResponse, parseJsonBody, strField, type ServiceContext, type ServiceResult } from "../http-helpers.ts";
import type { GmailWebFaultKind, GmailWebRowRecord, GmailWebSentRecord } from "../state.ts";

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function buildInjectedRow(ctx: ServiceContext, body: Record<string, unknown>): GmailWebRowRecord {
  const nowMs = ctx.registry.clock.now();
  const kind = strField(body, "kind").toLowerCase();
  const id = ctx.registry.nextId(ctx.state, "gmr");
  const threadId = strField(body, "threadId") || ctx.registry.nextId(ctx.state, "thr");
  const receivedLabel = strField(body, "receivedLabel") || new Date(nowMs).toUTCString();

  if (kind === "bounce") {
    const bounced = strField(body, "bouncedRecipient") || strField(body, "to") || "bounced@example.test";
    return {
      id,
      bucket: "bounce",
      fromEmail: strField(body, "fromEmail", "mailer-daemon@googlemail.com"),
      fromName: strField(body, "fromName", "Mail Delivery Subsystem"),
      subject: strField(body, "subject", "Delivery Status Notification (Failure)"),
      snippet: strField(body, "snippet", `Address not found. Your message wasn't delivered to ${bounced} because the address couldn't be found.`),
      threadId,
      receivedLabel,
      bouncedRecipient: bounced,
      kind: "bounce",
      createdAtMs: nowMs,
    };
  }

  if (kind === "stop") {
    const fromEmail = strField(body, "fromEmail", "optout@example.test");
    return {
      id,
      bucket: "inbox",
      fromEmail,
      fromName: strField(body, "fromName", "Prospect"),
      subject: strField(body, "subject", "Re: Partnership intro"),
      snippet: strField(body, "snippet", "STOP - please unsubscribe me and remove me from your list."),
      threadId,
      receivedLabel,
      kind: "stop",
      createdAtMs: nowMs,
    };
  }

  if (kind === "minor") {
    const fromEmail = strField(body, "fromEmail", "student@example.test");
    return {
      id,
      bucket: "inbox",
      fromEmail,
      fromName: strField(body, "fromName", "High Schooler"),
      subject: strField(body, "subject", "Re: Local event invite"),
      snippet: strField(body, "snippet", "Thanks, I am 16 years old in high school so probably not the right fit."),
      threadId,
      receivedLabel,
      kind: "minor",
      createdAtMs: nowMs,
    };
  }

  if (kind === "newsletter") {
    const fromEmail = strField(body, "fromEmail", "digest@newsletter.example.test");
    return {
      id,
      bucket: "inbox",
      fromEmail,
      fromName: strField(body, "fromName", "Weekly City Digest"),
      subject: strField(body, "subject", "This Week in NYC Events"),
      snippet: strField(body, "snippet", "View in browser. Manage newsletter preferences or unsubscribe anytime."),
      threadId,
      receivedLabel,
      kind: "newsletter",
      createdAtMs: nowMs,
    };
  }

  const bucketRaw = strField(body, "bucket", "inbox");
  const bucket: GmailWebRowRecord["bucket"] =
    bucketRaw === "bounce" || bucketRaw === "sent" ? bucketRaw : "inbox";
  const fromEmail = strField(body, "fromEmail", "lead@venue.example.test");
  return {
    id,
    bucket,
    fromEmail,
    fromName: strField(body, "fromName", fromEmail),
    subject: strField(body, "subject", "Re: Quick intro"),
    snippet: strField(body, "snippet", "Sounds interesting — let's chat Thursday afternoon."),
    threadId,
    receivedLabel,
    ...(strField(body, "bouncedRecipient") ? { bouncedRecipient: strField(body, "bouncedRecipient") } : {}),
    ...(kind ? { kind } : {}),
    createdAtMs: nowMs,
  };
}

export function injectGmailWebRow(
  ctx: ServiceContext,
  body: Record<string, unknown>,
): GmailWebRowRecord {
  const row = buildInjectedRow(ctx, body);
  ctx.state.gmailWeb.rows.push(row);
  return row;
}

export function setGmailWebFault(
  ctx: ServiceContext,
  faultRaw: string,
): GmailWebFaultKind {
  const allowed: GmailWebFaultKind[] = ["none", "captcha", "session_expired", "account_mismatch"];
  const fault: GmailWebFaultKind = allowed.includes(faultRaw as GmailWebFaultKind)
    ? (faultRaw as GmailWebFaultKind)
    : "none";
  ctx.state.gmailWeb.fault = fault;
  return fault;
}

export function configureGmailWeb(
  ctx: ServiceContext,
  body: Record<string, unknown>,
): Record<string, unknown> {
  const gm = ctx.state.gmailWeb;
  if (body.accountsBySlot && typeof body.accountsBySlot === "object" && !Array.isArray(body.accountsBySlot)) {
    const next: Record<string, string> = {};
    for (const [k, v] of Object.entries(body.accountsBySlot as Record<string, unknown>)) {
      if (typeof v === "string" && v.trim()) next[k] = v.trim();
    }
    if (Object.keys(next).length > 0) gm.accountsBySlot = next;
  }
  if (Array.isArray(body.googleOneSlots)) {
    gm.googleOneSlots = body.googleOneSlots.map(String);
  }
  if (typeof body.collapseRecipients === "boolean") {
    gm.collapseRecipients = body.collapseRecipients;
  }
  if (typeof body.fault === "string") {
    setGmailWebFault(ctx, body.fault);
  }
  if (body.clearSent === true) {
    gm.sent.length = 0;
  }
  if (body.clearRows === true) {
    gm.rows.length = 0;
  }
  return {
    accountsBySlot: gm.accountsBySlot,
    googleOneSlots: gm.googleOneSlots,
    collapseRecipients: gm.collapseRecipients,
    fault: gm.fault,
    sentCount: gm.sent.length,
    rowCount: gm.rows.length,
  };
}

function renderGmailSlotHtml(ctx: ServiceContext, slot: string, activeFault: GmailWebFaultKind): string {
  const gm = ctx.state.gmailWeb;
  const realAccount = gm.accountsBySlot[slot] ?? gm.accountsBySlot["0"] ?? "personal@example.test";
  const displayedAccount = activeFault === "account_mismatch" ? "wrong-slot@example.test" : realAccount;
  const isGoogleOne = gm.googleOneSlots.includes(slot);
  const ariaLabel = `Google Account: Operator\n(${displayedAccount})${isGoogleOne ? ", Google membership" : ""}`;

  if (activeFault === "captcha") {
    return `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Verify it's you - Google</title></head>
  <body>
    <div id="captcha" data-ntwrk-takeover="needs_takeover" data-ntwrk-reason="captcha_or_2fa_challenge_detected">
      <h1>Verify it's you</h1>
      <p>Complete the 2-Step Verification or CAPTCHA challenge to continue.</p>
    </div>
  </body>
</html>`;
  }

  if (activeFault === "session_expired") {
    return `<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Sign in - Google Accounts</title></head>
  <body>
    <form action="/ServiceLogin" method="post" data-ntwrk-takeover="needs_takeover" data-ntwrk-reason="session_expired">
      <h1>Sign in</h1>
      <input type="email" name="Email" value="${escapeHtml(realAccount)}" />
      <input type="password" name="Passwd" />
      <button type="submit">Next</button>
    </form>
  </body>
</html>`;
  }

  const rowsJson = JSON.stringify(gm.rows).replace(/</g, "\\u003c");
  const initialSeq = ctx.state.seq + 1;
  const sessionIdJson = JSON.stringify(ctx.state.sessionId);

  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>Mock Gmail (${escapeHtml(displayedAccount)})</title>
    <style>
      body { font-family: sans-serif; padding: 16px; }
      #compose-btn { display: inline-block; padding: 8px 14px; background: #1a73e8; color: #fff; border-radius: 6px; cursor: pointer; }
      [role="dialog"] { margin-top: 12px; border: 1px solid #ccc; padding: 12px; border-radius: 8px; max-width: 560px; }
      .chips { display: flex; flex-wrap: wrap; gap: 6px; margin: 6px 0; }
      .chip { background: #e8f0fe; padding: 2px 8px; border-radius: 12px; font-size: 13px; }
      [role="textbox"] { min-height: 90px; border: 1px solid #ddd; padding: 8px; margin: 8px 0; }
      .toast { position: fixed; bottom: 16px; left: 16px; background: #202124; color: #fff; padding: 10px 14px; border-radius: 6px; }
      table { width: 100%; border-collapse: collapse; margin-top: 16px; }
      td { border-bottom: 1px solid #eee; padding: 6px; }
    </style>
  </head>
  <body>
    <header>
      <a aria-label="${escapeHtml(ariaLabel)}" href="https://accounts.google.com/SignOutOptions">${escapeHtml(displayedAccount)}</a>
    </header>
    <main>
      <div gh="cm" role="button" id="compose-btn">Compose</div>
      <div id="stale-minimized" role="dialog" style="display:none" aria-label="Minimized Draft">
        <input name="subjectbox" value="Old minimized draft" />
        <input type="file" name="Filedata" />
      </div>
      <div id="preexisting-open" role="dialog" aria-label="Preexisting Draft">
        <input aria-label="To recipients" value="stale@example.test" />
        <input name="subjectbox" value="Stale open draft" />
        <div aria-label="Message Body" role="textbox" contenteditable="true">Old body</div>
      </div>
      <div id="compose-host"></div>
      <div id="toast-host"></div>
      <table id="mail-rows"><tbody></tbody></table>
    </main>
    <script>
      const SLOT = ${JSON.stringify(slot)};
      const ACCOUNT = ${JSON.stringify(displayedAccount)};
      const SESSION_ID = ${sessionIdJson};
      const COLLAPSE_RECIPIENTS = ${JSON.stringify(gm.collapseRecipients)};
      let threadSeq = ${initialSeq};
      window.__MOCK_GMAIL_ROWS__ = ${rowsJson};

      function renderRows() {
        const hash = window.location.hash || "#inbox";
        const tbody = document.querySelector("#mail-rows tbody");
        tbody.innerHTML = "";
        let filtered = [];
        if (hash.startsWith("#sent")) {
          filtered = window.__MOCK_GMAIL_ROWS__.filter((r) => r.bucket === "sent");
        } else if (hash.startsWith("#search/")) {
          const decoded = decodeURIComponent(hash.slice("#search/".length)).toLowerCase();
          if (decoded.includes("mailer-daemon") || decoded.includes("postmaster")) {
            filtered = window.__MOCK_GMAIL_ROWS__.filter((r) => r.bucket === "bounce");
          } else {
            const targetBucket = /\\bin:sent\\b/.test(decoded) ? "sent" : "inbox";
            const cleaned = decoded
              .replace(/\\b(?:in:(?:inbox|sent|all|anywhere)|newer_than:\\S+|older_than:\\S+|is:\\S+)/g, " ")
              .replace(/\\s+/g, " ")
              .trim();
            filtered = window.__MOCK_GMAIL_ROWS__.filter((r) => {
              if (r.bucket !== targetBucket) return false;
              if (!cleaned) return true;
              const hay = (r.fromEmail + " " + r.fromName + " " + r.subject + " " + r.snippet).toLowerCase();
              return hay.includes(cleaned);
            });
          }
        } else {
          filtered = window.__MOCK_GMAIL_ROWS__.filter((r) => r.bucket === "inbox");
        }
        for (const r of filtered) {
          const tr = document.createElement("tr");
          tr.className = "zA";
          tr.setAttribute("role", "row");
          tr.setAttribute("data-legacy-thread-id", r.threadId);
          if (r.bouncedRecipient) {
            tr.setAttribute("data-ntwrk-bounce-to", r.bouncedRecipient);
          }
          const tdFrom = document.createElement("td");
          tdFrom.className = "yW";
          const fromSpan = document.createElement("span");
          fromSpan.setAttribute("email", r.fromEmail);
          fromSpan.textContent = r.fromName || r.fromEmail;
          tdFrom.appendChild(fromSpan);

          const tdSubj = document.createElement("td");
          const bog = document.createElement("span");
          bog.className = "bog";
          bog.textContent = r.subject;
          const y2 = document.createElement("span");
          y2.className = "y2";
          y2.textContent = " - " + r.snippet;
          tdSubj.appendChild(bog);
          tdSubj.appendChild(y2);

          const tdDate = document.createElement("td");
          tdDate.className = "xW";
          const dtSpan = document.createElement("span");
          dtSpan.setAttribute("title", r.receivedLabel);
          dtSpan.textContent = r.receivedLabel;
          tdDate.appendChild(dtSpan);

          tr.appendChild(tdFrom);
          tr.appendChild(tdSubj);
          tr.appendChild(tdDate);
          tbody.appendChild(tr);
        }
      }

      window.addEventListener("hashchange", renderRows);
      renderRows();

      document.getElementById("compose-btn").addEventListener("click", () => {
        const host = document.getElementById("compose-host");
        const dlg = document.createElement("div");
        dlg.setAttribute("role", "dialog");
        dlg.setAttribute("aria-label", "New Message");

        const chips = document.createElement("div");
        chips.className = "chips";
        const toWrap = document.createElement("div");
        const toInput = document.createElement("input");
        toInput.setAttribute("aria-label", "To recipients");
        toInput.type = "text";

        if (COLLAPSE_RECIPIENTS) {
          toWrap.style.display = "none";
          const expander = document.createElement("div");
          expander.setAttribute("role", "button");
          expander.setAttribute("aria-label", "Recipients");
          expander.textContent = "Recipients";
          expander.addEventListener("click", () => {
            expander.style.display = "none";
            toWrap.style.display = "block";
            toInput.focus();
          });
          dlg.appendChild(expander);
        }

        function commitChip() {
          const val = toInput.value.trim();
          if (!val) return;
          const outer = document.createElement("span");
          outer.className = "chip";
          outer.setAttribute("data-hovercard-id", val);
          const inner = document.createElement("span");
          inner.setAttribute("data-hovercard-id", val);
          inner.textContent = val;
          outer.appendChild(inner);
          chips.appendChild(outer);
          toInput.value = "";
        }

        toInput.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter") {
            ev.preventDefault();
            commitChip();
          } else if (ev.key === "Tab") {
            ev.preventDefault();
            toInput.value += "\\t";
          }
        });
        toInput.addEventListener("blur", commitChip);
        toWrap.appendChild(chips);
        toWrap.appendChild(toInput);
        dlg.appendChild(toWrap);

        const subj = document.createElement("input");
        subj.name = "subjectbox";
        subj.placeholder = "Subject";
        dlg.appendChild(subj);

        const body = document.createElement("div");
        body.setAttribute("aria-label", "Message Body");
        body.setAttribute("role", "textbox");
        body.setAttribute("contenteditable", "true");
        body.innerHTML = '<div class="gmail_signature">-- <br/>Sent from Operator Chrome</div>';
        dlg.appendChild(body);

        const fileInput = document.createElement("input");
        fileInput.type = "file";
        fileInput.name = "Filedata";
        fileInput.multiple = true;
        const attachmentsBox = document.createElement("div");
        attachmentsBox.className = "attachments";
        const attachedNames = [];
        fileInput.addEventListener("change", () => {
          attachedNames.length = 0;
          attachmentsBox.innerHTML = "";
          for (const f of fileInput.files || []) {
            attachedNames.push(f.name);
            const chip = document.createElement("span");
            chip.className = "attachment-chip";
            chip.textContent = f.name + " (" + Math.max(1, Math.round(f.size / 1024)) + "K)";
            attachmentsBox.appendChild(chip);
          }
        });
        dlg.appendChild(fileInput);
        dlg.appendChild(attachmentsBox);

        const sendBtn = document.createElement("div");
        sendBtn.setAttribute("role", "button");
        sendBtn.setAttribute("aria-label", "Send (Ctrl-Enter)");
        sendBtn.textContent = "Send";
        sendBtn.addEventListener("click", async () => {
          commitChip();
          const toList = Array.from(chips.querySelectorAll(":scope > [data-hovercard-id]"))
            .map((el) => el.getAttribute("data-hovercard-id"))
            .filter(Boolean);
          threadSeq += 1;
          const clientThreadId = "thr_sent_" + threadSeq;
          const resp = await fetch("/gmail/api/mock-sent", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-mock-session": SESSION_ID,
            },
            body: JSON.stringify({
              slot: SLOT,
              account: ACCOUNT,
              threadId: clientThreadId,
              to: toList,
              subject: subj.value,
              bodyText: body.innerText,
              bodyHtml: body.innerHTML,
              attachments: attachedNames.slice(),
            }),
          });
          const data = await resp.json();
          const finalThreadId = data.threadId || clientThreadId;
          window.__MOCK_GMAIL_ROWS__.push({
            id: "sent_" + finalThreadId,
            bucket: "sent",
            fromEmail: ACCOUNT,
            fromName: ACCOUNT,
            subject: subj.value,
            snippet: (body.innerText || "").slice(0, 120),
            threadId: finalThreadId,
            receivedLabel: "Just now",
          });
          dlg.remove();
          const toastHost = document.getElementById("toast-host");
          toastHost.innerHTML =
            '<div class="toast" role="alert" data-ntwrk-sent-toast="1" data-ntwrk-thread-id="' +
            finalThreadId +
            '">Message sent <a id="link_vsm" href="#sent/' +
            finalThreadId +
            '" data-ntwrk-thread-id="' +
            finalThreadId +
            '">View message</a></div>';
          renderRows();
        });
        dlg.appendChild(sendBtn);
        host.appendChild(dlg);
      });
    </script>
  </body>
</html>`;
}

export async function handleGmailWebRequest(
  ctx: ServiceContext,
  req: Request,
  url: URL,
): Promise<ServiceResult | null> {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (!path.startsWith("/gmail")) return null;

  const nowMs = ctx.registry.clock.now();

  if (path === "/gmail/api/mock-sent" && req.method === "POST") {
    const body = await parseJsonBody(req);
    const slot = strField(body, "slot", "0");
    const account = strField(body, "account") || ctx.state.gmailWeb.accountsBySlot[slot] || "personal@example.test";
    const threadId = strField(body, "threadId") || ctx.registry.nextId(ctx.state, "thr");
    const to = Array.isArray(body.to) ? body.to.map(String) : [];
    const subject = strField(body, "subject");
    const bodyText = strField(body, "bodyText");
    const bodyHtml = strField(body, "bodyHtml");
    const attachments = Array.isArray(body.attachments) ? body.attachments.map(String) : [];
    const rec: GmailWebSentRecord = {
      slot,
      account,
      threadId,
      to,
      subject,
      bodyText,
      bodyHtml,
      attachments,
      sentAtMs: nowMs,
    };
    ctx.state.gmailWeb.sent.push(rec);
    ctx.state.gmailWeb.rows.push({
      id: ctx.registry.nextId(ctx.state, "gmr"),
      bucket: "sent",
      fromEmail: account,
      fromName: account,
      subject,
      snippet: bodyText.slice(0, 140),
      threadId,
      receivedLabel: new Date(nowMs).toUTCString(),
      createdAtMs: nowMs,
    });
    return {
      service: "gmail_web",
      response: jsonResponse({ ok: true, threadId, record: rec }, 200),
      requestSummary: { slot, toCount: to.length, subjectLen: subject.length },
      responseSummary: { threadId, sentCount: ctx.state.gmailWeb.sent.length },
    };
  }

  if (path === "/gmail/api/rows" && req.method === "GET") {
    const bucket = url.searchParams.get("bucket");
    const rows = bucket
      ? ctx.state.gmailWeb.rows.filter((r) => r.bucket === bucket)
      : ctx.state.gmailWeb.rows;
    return {
      service: "gmail_web",
      response: jsonResponse({ rows }),
      responseSummary: { count: rows.length },
    };
  }

  const slotMatch = /^\/gmail\/mail\/u\/(\d+)(?:\/.*)?$/.exec(path);
  if (req.method === "GET" && (slotMatch || path === "/gmail" || path === "/gmail/mail")) {
    const slot = slotMatch?.[1] ?? "0";
    let activeFault = ctx.state.gmailWeb.fault;
    let chaosRuleId: string | undefined;
    if (activeFault === "none") {
      const captchaRule = ctx.chaos.domainFaultOf("gmail_web", path, nowMs, "captcha_wave");
      if (captchaRule) {
        const rng = ctx.registry.forkRng(ctx.state, "gmail_captcha", slot, nowMs, ctx.state.seq);
        if (rng.bool(Math.max(0, Math.min(1, captchaRule.fault.probability)))) {
          activeFault = "captcha";
          chaosRuleId = captchaRule.rule.id;
        }
      }
    }
    const html = renderGmailSlotHtml(ctx, slot, activeFault);
    return {
      service: "gmail_web",
      response: new Response(html, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      }),
      requestSummary: { slot },
      responseSummary: { slot, fault: activeFault, rows: ctx.state.gmailWeb.rows.length },
      ...(chaosRuleId ? { chaosApplied: chaosRuleId } : {}),
    };
  }

  return {
    service: "gmail_web",
    response: jsonResponse({ error: `Unhandled gmail_web route ${req.method} ${path}` }, 404),
  };
}

export interface MockGmailClient {
  readonly baseUrl: string;
  slotUrl(slot?: number | string, hash?: string): string;
  configure(cfg: {
    accountsBySlot?: Record<string, string>;
    googleOneSlots?: string[];
    collapseRecipients?: boolean;
    fault?: GmailWebFaultKind;
    clearSent?: boolean;
    clearRows?: boolean;
  }): Promise<Record<string, unknown>>;
  setFault(fault: GmailWebFaultKind): Promise<Record<string, unknown>>;
  inject(row: {
    kind?: "reply" | "bounce" | "stop" | "minor" | "newsletter";
    bucket?: "inbox" | "bounce" | "sent";
    fromEmail?: string;
    fromName?: string;
    subject?: string;
    snippet?: string;
    threadId?: string;
    receivedLabel?: string;
    bouncedRecipient?: string;
  }): Promise<Record<string, unknown>>;
  state(): Promise<Record<string, unknown>>;
}

export function createMockGmailClient(
  serverOrUrl: string | { url: string },
  sessionId?: string,
  fetchFn: typeof fetch = fetch,
): MockGmailClient {
  const root = (typeof serverOrUrl === "string" ? serverOrUrl : serverOrUrl.url).replace(/\/+$/, "");
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...(sessionId ? { "x-mock-session": sessionId } : {}),
  };
  return {
    baseUrl: `${root}/gmail`,
    slotUrl(slot = 0, hash = "#inbox"): string {
      const normalizedHash = hash.startsWith("#") ? hash : `#${hash}`;
      return `${root}/gmail/mail/u/${slot}/${normalizedHash}`;
    },
    async configure(cfg): Promise<Record<string, unknown>> {
      const res = await fetchFn(`${root}/_mock/gmail/config`, {
        method: "POST",
        headers,
        body: JSON.stringify(cfg),
      });
      return (await res.json()) as Record<string, unknown>;
    },
    async setFault(fault): Promise<Record<string, unknown>> {
      const res = await fetchFn(`${root}/_mock/gmail/fault`, {
        method: "POST",
        headers,
        body: JSON.stringify({ fault }),
      });
      return (await res.json()) as Record<string, unknown>;
    },
    async inject(row): Promise<Record<string, unknown>> {
      const res = await fetchFn(`${root}/_mock/gmail/inject`, {
        method: "POST",
        headers,
        body: JSON.stringify(row),
      });
      return (await res.json()) as Record<string, unknown>;
    },
    async state(): Promise<Record<string, unknown>> {
      const res = await fetchFn(`${root}/_mock/state/gmail_web`, { headers });
      return (await res.json()) as Record<string, unknown>;
    },
  };
}
