import argparse
import base64
import json
import os
import sys
import time
from urllib.parse import quote, urlparse

from browser_harness import admin
from browser_harness.helpers import activate_tab, cdp, click_at_xy as click, goto_url, js, new_tab, press_key
from browser_use.browser.local import require_debug_port

DEFAULT_ORIGIN = "https://mail.google.com"
LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}


def is_allowed_origin(raw_url):
    parsed = urlparse(raw_url)
    if parsed.scheme == "https" and parsed.hostname == "mail.google.com":
        return True
    if parsed.scheme in ("http", "https") and parsed.hostname in LOOPBACK_HOSTS:
        return True
    return False


def load_request():
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--action", choices=["status", "draft", "send", "poll"])
    parser.add_argument("--account")
    parser.add_argument("--account-index", type=int)
    parser.add_argument("--base-url")
    parser.add_argument("--mode", choices=["draft", "send"])
    parser.add_argument("--to")
    parser.add_argument("--subject")
    parser.add_argument("--text")
    parser.add_argument("--attachment", action="append", default=[])
    parser.add_argument("--query")
    parser.add_argument("--limit", type=int)
    args, _ = parser.parse_known_args(sys.argv[1:])

    req = {}
    if "payload_b64" in globals():
        req = json.loads(base64.b64decode(globals()["payload_b64"]))
    elif "draft_b64" in globals():
        req = json.loads(base64.b64decode(globals()["draft_b64"]))

    if args.action:
        req["action"] = args.action
    if args.mode:
        req["mode"] = args.mode
    if args.account:
        req["account"] = args.account
    if args.account_index is not None:
        req["accountIndex"] = args.account_index
    if args.base_url:
        req["baseUrl"] = args.base_url
    if args.to:
        req["to"] = args.to
    if args.subject:
        req["subject"] = args.subject
    if args.text:
        req["text"] = args.text
    if args.attachment:
        req["attachments"] = list(req.get("attachments") or []) + args.attachment
    if args.query:
        req["query"] = args.query
    if args.limit is not None:
        req["limit"] = args.limit

    action = req.get("action")
    mode = req.get("mode")
    if not action:
        action = "send" if mode == "send" else "draft"
    if action in ("draft", "send"):
        mode = action
    req["action"] = action
    req["mode"] = mode or "draft"
    origin = (req.get("baseUrl") or DEFAULT_ORIGIN).rstrip("/")
    if not is_allowed_origin(origin):
        raise ValueError("disallowed_gmail_origin")
    req["baseUrl"] = origin
    req["accountIndex"] = req.get("accountIndex")
    req["attachments"] = [p for p in (req.get("attachments") or []) if isinstance(p, str) and p.strip()]
    req["limit"] = max(1, min(50, int(req.get("limit") or 25)))
    return req


def build_dom_prelude(target_account, expected_origin, status_only=False):
    identity = r"""
    const expectedOrigin = %s;
    const expectedAccount = %s;
    const visible = element => {
        if (!element) return false;
        const rects = element.getClientRects();
        if (rects.length === 0) return false;
        const box = element.getBoundingClientRect();
        return box.height > 0 && box.width > 0 && getComputedStyle(element).visibility === "visible";
    };
    const takeoverCheck = () => {
        const host = location.hostname.toLowerCase();
        const path = location.pathname.toLowerCase();
        const explicit = document.querySelector('[data-ntwrk-takeover]');
        if (explicit) {
            return {
                status: explicit.getAttribute('data-ntwrk-takeover') || 'needs_takeover',
                reason: explicit.getAttribute('data-ntwrk-reason') || 'challenge_or_captcha_required',
            };
        }
        if (path.includes('/challenge') || document.querySelector('iframe[src*="recaptcha"], #captcha, [id*="captcha"], [class*="captcha"]')) {
            return { status: 'needs_takeover', reason: 'captcha_or_2fa_challenge_detected' };
        }
        const heading = (document.querySelector('h1, #headingText')?.textContent || '').toLowerCase();
        if (host === 'accounts.google.com' && (heading.includes("verify it's you") || heading.includes('unusual activity') || heading.includes('2-step verification'))) {
            return { status: 'needs_takeover', reason: 'google_security_challenge_detected' };
        }
        if (host === 'accounts.google.com' || path.includes('/servicelogin') || path.includes('/signin') || document.querySelector('input[type="password"]')) {
            return { status: 'session_expired', reason: 'gmail_login_required' };
        }
        return null;
    };
    const accounts = [
        ...[...document.querySelectorAll('a[aria-label][href*="SignOutOptions"], a[aria-label^="Google Account:"], [data-ntwrk-gmail-account]')]
            .filter(visible)
            .flatMap(a => {
                const attr = a.getAttribute('data-ntwrk-gmail-account');
                if (attr) return [attr.trim().toLowerCase()];
                const label = a.getAttribute('aria-label') || '';
                const m = label.match(/\(([^()\s]+@[^()\s]+)\)\s*$/);
                return m ? [m[1].toLowerCase()] : [];
            }),
    ].filter((v, i, arr) => arr.indexOf(v) === i);
    const sameOrigin = location.origin === expectedOrigin;
    const matched = sameOrigin &&
        (!expectedAccount || (accounts.length === 1 && accounts[0] === expectedAccount));
    """ % (json.dumps(expected_origin), json.dumps((target_account or "").lower()))
    if status_only:
        return identity
    return identity + r"""
    const visibleDialogs = () => [...document.querySelectorAll('div[role="dialog"], [role="dialog"]')]
        .filter(el => el.getBoundingClientRect().height > 200 && visible(el.querySelector('input[name="subjectbox"]')));
    const targetDialogs = () => {
        const all = visibleDialogs();
        const fresh = all.filter(el => el.getAttribute('data-ntwrk-preexisting') !== '1');
        return fresh.length > 0 ? fresh : all;
    };
    const editor = (() => {
        const ds = targetDialogs();
        return ds.length > 0 ? ds[ds.length - 1] : null;
    })();
    const composeButton = () => {
        const direct = [...document.querySelectorAll('div[gh="cm"], [gh="cm"][role="button"]')].find(visible);
        if (direct) return direct;
        return [...document.querySelectorAll('button, [role="button"]')].find(el => {
            if (!visible(el)) return false;
            const text = (el.textContent || '').trim().toLowerCase();
            const label = (el.getAttribute('aria-label') || '').trim().toLowerCase();
            return text === 'compose' || label === 'compose' || label.startsWith('compose ');
        }) || null;
    };
    const field = name => editor?.querySelector({
        subject: 'input[name="subjectbox"]',
        text: 'div[aria-label="Message Body"][contenteditable="true"], div[aria-label="Message Body"], div[role="textbox"][contenteditable="true"], div[role="textbox"]',
        to: 'input[aria-label="To recipients"], [aria-label="To recipients"] input, [aria-label="To recipients"]',
        send: '[role="button"][aria-label^="Send"], button[aria-label^="Send"]',
    }[name]);
    const recipients = editor ? [...editor.querySelectorAll('[data-hovercard-id]')]
        .map(el => (el.getAttribute('data-hovercard-id') || '').trim().toLowerCase())
        .filter(Boolean) : [];
    const clean = value => (value || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
    """


def evaluate(dom, operation):
    return js(f"(() => {{ {dom} {operation} }})()")


def wait_for(dom, operation, seconds):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        res = evaluate(dom, operation)
        if res:
            return res
        time.sleep(0.2)
    return None


def report(status, payload=None):
    print("NTWRK_GMAIL_DRAFT " + status)
    out = {"status": status}
    if payload:
        out.update(payload)
    print("NTWRK_GMAIL_LOCAL " + json.dumps(out))


def center_of(dom, selector_expr):
    return evaluate(
        dom,
        f"""
        const el = {selector_expr};
        if (!visible(el)) return null;
        el.scrollIntoView({{ block: "center", inline: "center" }});
        const r = el.getBoundingClientRect();
        return {{ x: r.x + r.width / 2, y: r.y + r.height / 2 }};
        """,
    )


def navigate_and_match_account(req, dom):
    origin = req["baseUrl"]
    target_account = (req.get("account") or "").strip().lower()
    pinned_slot = req.get("accountIndex")
    slots = [int(pinned_slot)] if pinned_slot is not None else list(range(10))
    if pinned_slot is None and req["action"] == "status" and target_account:
        slots.insert(0, None)
    if req["action"] != "status":
        activate_tab(new_tab())
    saw_other = False
    saw_signin = False
    for idx, slot in enumerate(slots):
        view = "settings/general" if req["action"] == "status" else "inbox"
        account_path = f"/mail/?authuser={quote(target_account, safe='')}" if slot is None else f"/mail/u/{slot}/"
        goto_url(f"{origin}{account_path}#{view}")
        wait_sec = 14 if idx == 0 else 5
        deadline = time.monotonic() + wait_sec
        while time.monotonic() < deadline:
            state = evaluate(
                dom,
                """
                const tk = takeoverCheck();
                if (tk) return { kind: 'takeover', ...tk };
                if (sameOrigin && accounts.length > 1) return { kind: 'ambiguous' };
                if (matched) {
                    const slot = /^\\/mail\\/u\\/(\\d+)\\//.exec(location.pathname)?.[1];
                    return { kind: 'matched', activeAccount: accounts[0], slot: slot === undefined ? null : Number(slot) };
                }
                if (sameOrigin && accounts.length > 0) return { kind: 'other' };
                return null;
                """,
            )
            if state:
                if state["kind"] == "ambiguous":
                    return ("account_unverified", {"slot": slot})
                if state["kind"] == "takeover":
                    if pinned_slot is None and state["status"] == "session_expired":
                        saw_signin = True
                        break
                    return (state["status"], {"reason": state.get("reason"), "slot": slot})
                if state["kind"] == "matched":
                    return ("matched", {"slot": state["slot"] if state.get("slot") is not None else slot, "activeAccount": state.get("activeAccount")})
                if state["kind"] == "other":
                    saw_other = True
                    break
            time.sleep(0.2)
        if pinned_slot is not None:
            break
    if saw_other:
        return ("account_mismatch", {"slot": pinned_slot})
    return ("session_expired" if saw_signin else "account_unverified", {"slot": pinned_slot})


def fill_input_field(dom, name, text):
    coords = center_of(dom, f'field({json.dumps(name)})')
    if not coords:
        return False
    click(coords["x"], coords["y"])
    focused = evaluate(
        dom,
        f"""
        const el = field({json.dumps(name)});
        if (!matched || !visible(el)) return false;
        el.focus();
        if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {{
            el.select();
        }}
        return true;
        """,
    )
    if not focused:
        return False
    cdp("Input.insertText", text=text)
    return True


def fill_body_preserving_signature(dom, text):
    coords = center_of(dom, 'field("text")')
    if not coords:
        return False
    click(coords["x"], coords["y"])
    prepared = evaluate(
        dom,
        """
        const el = field("text");
        if (!matched || !visible(el)) return false;
        el.focus();
        const sig = el.querySelector('.gmail_signature, [data-smartmail="gmail_signature"], .gmail_signature_prefix');
        const selection = getSelection();
        const range = document.createRange();
        if (sig) {
            range.setStart(el, 0);
            range.setEndBefore(sig);
            range.deleteContents();
            const lead = document.createTextNode('');
            el.insertBefore(lead, sig);
            range.setStart(lead, 0);
            range.collapse(true);
            selection.removeAllRanges();
            selection.addRange(range);
        } else {
            range.selectNodeContents(el);
            selection.removeAllRanges();
            selection.addRange(range);
        }
        return true;
        """,
    )
    if not prepared:
        return False
    lines = text.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    for idx, line in enumerate(lines):
        if line:
            cdp("Input.insertText", text=line)
        if idx < len(lines) - 1:
            press_key("Enter")
    if evaluate(dom, 'return !!field("text")?.querySelector(".gmail_signature, [data-smartmail=\\"gmail_signature\\"]");'):
        press_key("Enter")
        press_key("Enter")
    return True


def attach_files_to_visible_dialog(dom, files):
    if not files:
        return True
    marked = evaluate(
        dom,
        """
        if (!editor) return false;
        const inp = editor.querySelector('input[type="file"][name="Filedata"], input[type="file"]');
        if (!inp) return false;
        inp.setAttribute('data-ntwrk-active-file', '1');
        return true;
        """,
    )
    if not marked:
        return False
    doc = cdp("DOM.getDocument", depth=-1)
    found = cdp(
        "DOM.querySelector",
        nodeId=doc["root"]["nodeId"],
        selector='input[data-ntwrk-active-file="1"]',
    )
    node_id = found.get("nodeId") if isinstance(found, dict) else 0
    if not node_id:
        return False
    cdp("DOM.setFileInputFiles", files=list(files), nodeId=node_id)
    ok = wait_for(
        dom,
        r"""
        if (!editor) return false;
        return [...editor.querySelectorAll('*')].some(e => /\.\w+\s*\(\d+[KMG]?B?\)/i.test(e.textContent || ''));
        """,
        8,
    )
    evaluate(dom, 'editor?.querySelector(\'input[data-ntwrk-active-file="1"]\')?.removeAttribute("data-ntwrk-active-file");')
    return bool(ok)


def run_compose(req, dom):
    status, meta = navigate_and_match_account(req, dom)
    if status != "matched":
        return (status, meta)

    evaluate(
        dom,
        """
        for (const d of visibleDialogs()) d.setAttribute('data-ntwrk-preexisting', '1');
        return true;
        """,
    )

    btn = wait_for(dom, "const b = composeButton(); return b ? true : false;", 8)
    if btn:
        coords = center_of(dom, "composeButton()")
        if coords:
            click(coords["x"], coords["y"])
        else:
            evaluate(dom, "const b = composeButton(); if (b) b.click(); return !!b;")
    else:
        press_key("c")

    opened = wait_for(
        dom,
        """
        const ds = visibleDialogs().filter(d => d.getAttribute('data-ntwrk-preexisting') !== '1');
        if (ds.length === 0) return false;
        const d = ds[ds.length - 1];
        return !!d.querySelector('input[name="subjectbox"]') &&
            !!d.querySelector('input[aria-label="To recipients"], [aria-label="To recipients"]') &&
            !!d.querySelector('div[aria-label="Message Body"], div[role="textbox"]');
        """,
        8,
    )
    if not opened:
        press_key("c")
        opened = wait_for(
            dom,
            """
            const ds = visibleDialogs().filter(d => d.getAttribute('data-ntwrk-preexisting') !== '1');
            return ds.length > 0 && !!ds[ds.length - 1].querySelector('input[name="subjectbox"]');
            """,
            4,
        )
    if not opened:
        return ("compose_unavailable", meta)

    subject = req["subject"]
    text = req["text"]
    to_addr = req["to"]

    if not fill_input_field(dom, "subject", subject):
        return ("check_open_draft", {**meta, "reason": "subject_fill_failed"})
    if not fill_body_preserving_signature(dom, text):
        return ("check_open_draft", {**meta, "reason": "body_fill_failed"})

    body_ok = evaluate(
        dom,
        f"""
        const subOk = field("subject")?.value === {json.dumps(subject)};
        const actualBody = clean(field("text")?.innerText || "");
        const expectedBody = clean({json.dumps(text)});
        return matched && subOk && actualBody.includes(expectedBody);
        """,
    )
    if not body_ok:
        return ("check_open_draft", {**meta, "reason": "body_verification_failed"})

    if not fill_input_field(dom, "to", to_addr):
        return ("check_open_draft", {**meta, "reason": "to_fill_failed"})

    sub_coords = center_of(dom, 'field("subject")')
    if sub_coords:
        click(sub_coords["x"], sub_coords["y"])
    else:
        evaluate(dom, 'field("subject")?.focus(); return true;')

    to_lower = json.dumps(to_addr.lower())
    chip_ok = wait_for(
        dom,
        f"""
        const tk = takeoverCheck();
        if (tk) return false;
        const toVal = field("to")?.value || "";
        if (toVal.includes("\\t")) return false;
        return matched && recipients.length === 1 && recipients[0] === {to_lower};
        """,
        8,
    )
    if not chip_ok:
        return ("check_open_draft", {**meta, "reason": "recipient_chip_unverified"})

    if req.get("attachments"):
        if not attach_files_to_visible_dialog(dom, req["attachments"]):
            return ("check_open_draft", {**meta, "reason": "attachment_upload_failed"})

    if req["mode"] != "send":
        return ("open_for_review", {**meta, "mode": "draft"})

    send_coords = center_of(dom, 'field("send")')
    if not send_coords:
        return ("check_open_draft", {**meta, "reason": "send_button_missing"})
    click(send_coords["x"], send_coords["y"])

    sent_result = wait_for(
        dom,
        """
        const tk = takeoverCheck();
        if (tk) return { ok: false, takeover: tk };
        const toast = [...document.querySelectorAll('[role="alert"], span.bAq, [data-ntwrk-sent-toast]')]
            .find(el => visible(el) && /message\\s+sent/i.test(el.textContent || ''));
        const openFresh = visibleDialogs().filter(d => d.getAttribute('data-ntwrk-preexisting') !== '1');
        const link = document.querySelector('a#link_vsm, a[href*="#sent/"], a[data-ntwrk-thread-id]');
        const href = link?.getAttribute('href') || '';
        const attrId = link?.getAttribute('data-ntwrk-thread-id') || toast?.getAttribute('data-ntwrk-thread-id') || '';
        const match = /#(?:sent|all|inbox)\\/([A-Za-z0-9_-]+)/.exec(href);
        const threadId = attrId || (match ? match[1] : null);
        if (toast || openFresh.length === 0) {
            return { ok: true, toast: !!toast, collapsed: openFresh.length === 0, threadId };
        }
        return null;
        """,
        10,
    )
    if not sent_result:
        return ("send_unconfirmed", {**meta, "reason": "send_toast_timeout"})
    if isinstance(sent_result, dict) and sent_result.get("takeover"):
        tk = sent_result["takeover"]
        return (tk.get("status", "needs_takeover"), {**meta, "reason": tk.get("reason")})

    return (
        "sent",
        {
            **meta,
            "mode": "send",
            "threadId": sent_result.get("threadId"),
            "toastConfirmed": bool(sent_result.get("toast")),
        },
    )


def scrape_search_rows(dom, limit):
    return evaluate(
        dom,
        f"""
        const rows = [...document.querySelectorAll('tr.zA, [role="row"][data-thread-id], [role="row"][data-legacy-thread-id]')];
        const out = [];
        for (const row of rows.slice(0, {int(limit)})) {{
            const senderEl = row.querySelector('[email], [data-hovercard-id]');
            const fromEmail = (senderEl?.getAttribute('email') || senderEl?.getAttribute('data-hovercard-id') || '').trim().toLowerCase();
            const threadId = row.getAttribute('data-legacy-thread-id') ||
                row.getAttribute('data-thread-id') ||
                row.querySelector('[data-legacy-thread-id]')?.getAttribute('data-legacy-thread-id') ||
                row.querySelector('[data-thread-id]')?.getAttribute('data-thread-id') ||
                row.id ||
                '';
            const subject = (row.querySelector('.bog, [data-ntwrk-subject]')?.textContent || '').trim();
            const snippet = (row.querySelector('.y2, [data-ntwrk-snippet]')?.textContent || '').replace(/^\\s*-\\s*/, '').trim();
            const receivedLabel = (row.querySelector('td.xW span[title], [data-ntwrk-received]')?.getAttribute('title') ||
                row.querySelector('td.xW, [data-ntwrk-received]')?.textContent || '').trim();
            const bouncedRecipient = (row.getAttribute('data-ntwrk-bounce-to') || '').trim().toLowerCase() || null;
            if (!fromEmail && !subject && !snippet) continue;
            out.push({{ threadId, fromEmail, bouncedRecipient, subject, snippet, receivedLabel }});
        }}
        return out;
        """,
    ) or []


def run_poll(req, dom):
    status, meta = navigate_and_match_account(req, dom)
    if status != "matched":
        return (status, meta)

    slot = meta.get("slot", 0)
    origin = req["baseUrl"]
    limit = req["limit"]
    inbox_query = req.get("query") or "in:inbox newer_than:7d"
    bounce_query = "(from:mailer-daemon OR from:postmaster) newer_than:7d"

    seen = {}
    for q in (inbox_query, bounce_query):
        goto_url(f"{origin}/mail/u/{slot}/#search/{quote(q, safe='')}")
        wait_for(
            dom,
            'return !!takeoverCheck() || !!document.querySelector(\'table[role="grid"], [role="main"], tr.zA\');',
            6,
        )
        tk = evaluate(dom, "return takeoverCheck();")
        if tk:
            return (tk.get("status", "needs_takeover"), {**meta, "reason": tk.get("reason")})
        time.sleep(0.4)
        for row in scrape_search_rows(dom, limit):
            key = row.get("threadId") or f"{row.get('fromEmail')}:{row.get('subject')}"
            if key not in seen:
                seen[key] = row

    return ("polled", {**meta, "messages": list(seen.values())[:limit]})


def run_status(req, dom):
    status, meta = navigate_and_match_account(req, dom)
    if status == "matched":
        return ("ready", {**meta, "cdpConnected": True})
    return (status, {**meta, "cdpConnected": True})


def run_request(req):
    dom = build_dom_prelude(req.get("account"), req["baseUrl"], req["action"] == "status")
    is_loopback = urlparse(req["baseUrl"]).hostname in LOOPBACK_HOSTS
    pending_approval = False
    try:
        if not is_loopback:
            require_debug_port()
        try:
            admin.ensure_daemon(wait=6 if req["action"] == "status" else 35)
        except RuntimeError as err:
            diagnostic = str(err)
            if diagnostic.startswith("permission-blocked:"):
                pending_approval = req["action"] == "status" and "left running" in diagnostic
                report("chrome_permission_required", {"cdpConnected": False})
            else:
                unavailable = diagnostic.startswith(("remote-debugging-setup:", "chrome-not-running:"))
                report("local_chrome_required" if unavailable or req["action"] != "status" else "browser_check_failed", {"cdpConnected": False})
            return
        expected_kind = "cdp" if os.environ.get("BU_CDP_URL") else "local"
        if not is_loopback and admin.daemon_browser_kind() != expected_kind:
            report("local_chrome_required", {"cdpConnected": False})
            return
        action = req["action"]
        if action == "status":
            status, payload = run_status(req, dom)
        elif action == "poll":
            status, payload = run_poll(req, dom)
        else:
            status, payload = run_compose(req, dom)
        report(status, payload)
    except Exception as err:
        if str(err).startswith("remote-debugging-setup:"):
            report("local_chrome_required", {"cdpConnected": False})
        else:
            fallback = {"send": "send_unconfirmed", "status": "account_unverified"}.get(req["action"], "check_open_draft")
            report(fallback, {"reason": "driver_exception"})
    finally:
        if not pending_approval:
            admin.restart_daemon()


def main():
    req = load_request()
    if req["action"] != "status":
        run_request(req)
        return
    with open(os.path.join(os.environ["BH_RUNTIME_DIR"], "account-check.lock"), "a+b") as lock:
        try:
            if os.name == "nt":
                import msvcrt
                lock.seek(0)
                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            report("account_unverified", {"reason": "account_check_in_progress"})
            return
        run_request(req)


main()
