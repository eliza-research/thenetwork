// spec/authorizationPages.md, "The server reply selects the page view"
import { createHash } from "node:crypto";
import { createElement as h, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { type AuthPage, type Reply, alwaysFieldErrorStaysOnItsPage, initial, isPhoneFieldReply, showReply } from "../../core/src/generated/authorizationPages.ts";
import { adultAge, minMemberAge } from "../../core/src/generated/memberAge.ts";
import type { AppKey } from "../../core/src/generated/brandIdentity.ts";
import { type RemoveReply, canChooseRemoval, canConfirmRemoval, chooseRemoval, confirmRemoval, initial as consentsInitial, load } from "../../core/src/generated/connectedAssistants.ts";
import { brandIdFor } from "../../ui/src/brand/landing.ts";
import { AuthCodeView, type CodeFieldError } from "../../ui/src/components/AuthCodeView.tsx";
import { type AuthMessage, AuthMessageView } from "../../ui/src/components/AuthMessageView.tsx";
import { AuthPhoneView, type PhoneFieldError } from "../../ui/src/components/AuthPhoneView.tsx";
import { AuthShell } from "../../ui/src/components/AuthShell.tsx";
import { AuthSignupView, type AuthSignupViewProps } from "../../ui/src/components/AuthSignupView.tsx";
import { ConnectedAssistantsView } from "../../ui/src/components/ConnectedAssistantsView.tsx";
import { ConsentView } from "../../ui/src/components/ConsentView.tsx";
import { Link } from "../../ui/src/components/Link.tsx";
import { devLoopbackUrl, isLoopbackHostname, isSimulationLoopbackAllowed, type DevLoopbackEnv } from "../../core/src/dev-loopback.ts";
import { connectorApp, type McpApp } from "./apps.ts";
import { connectorCss, styleSource } from "./pages/styles.ts";
import type { Grant, Scope } from "./store.ts";

const TURNSTILE = "https://challenges.cloudflare.com";

export function resolveMcpTurnstileScript(env: DevLoopbackEnv = process.env): { origin: string; scriptSrc: string } {
  const raw = env.TURNSTILE_SCRIPT_URL?.trim();
  const devLoopback = devLoopbackUrl(raw, env);
  if (devLoopback) {
    const parsed = new URL(devLoopback);
    if (
      parsed.protocol === "http:" &&
      !parsed.search &&
      !parsed.hash &&
      parsed.pathname === "/turnstile/v0/api.js"
    ) {
      return { origin: parsed.origin, scriptSrc: `${parsed.origin}${parsed.pathname}` };
    }
  }
  if (raw && isSimulationLoopbackAllowed(env)) {
    try {
      const parsed = new URL(raw);
      if (
        parsed.protocol === "http:" &&
        isLoopbackHostname(parsed.hostname) &&
        !parsed.username &&
        !parsed.password &&
        !parsed.search &&
        !parsed.hash &&
        parsed.pathname === "/turnstile/v0/api.js"
      ) {
        return { origin: parsed.origin, scriptSrc: `${parsed.origin}${parsed.pathname}` };
      }
    } catch {
      return { origin: TURNSTILE, scriptSrc: `${TURNSTILE}/turnstile/v0/api.js` };
    }
  }
  return { origin: TURNSTILE, scriptSrc: `${TURNSTILE}/turnstile/v0/api.js` };
}

export const SIGNUP_LANE_AGE_SCRIPT = String.raw`(function(){
  var b=document.querySelector('input[name="birthdate"]');
  if(!b)return;
  var picker=document.querySelector('[data-lane-picker]');
  var start=document.querySelector('[data-starting-lane]');
  var note=document.querySelector('[data-minor-lane-note]');
  var serverMinor=!!(note&&!note.hidden);
  function update(){
    var m=/^(\d{4})-(\d{2})-(\d{2})$/.exec(b.value.trim());
    var minor=serverMinor, blocked=false;
    if(m){
      var y=+m[1],mo=+m[2],da=+m[3],dt=new Date(Date.UTC(y,mo-1,da));
      if(dt.getUTCFullYear()===y&&dt.getUTCMonth()+1===mo&&dt.getUTCDate()===da){
        var t=new Date(Date.now()-43200000),ty=t.getUTCFullYear(),tm=t.getUTCMonth()+1,td=t.getUTCDate();
        var age=ty-y-(tm<mo||(tm===mo&&td<da)?1:0);
        blocked=age>=0&&age<${minMemberAge};
        minor=serverMinor||(age>=0&&age<${adultAge});
      }
    }
    if(picker)picker.hidden=blocked;
    if(start)start.hidden=blocked||(minor&&start.dataset.startingLane!=="Friends");
    document.querySelectorAll('input[data-lane-checkbox]').forEach(function(cb){
      var locked=blocked||(minor&&cb.value!=="friendship");
      cb.disabled=locked;
      if(locked)cb.checked=false;
      var row=cb.closest('[data-lane-row]');
      if(row){
        row.classList.toggle("opacity-50",locked);
        row.classList.toggle("cursor-not-allowed",locked);
        row.classList.toggle("cursor-pointer",!locked);
      }
      var tag=document.querySelector('[data-lane-adult-only="'+cb.value+'"]');
      if(tag)tag.hidden=!locked;
    });
    if(note)note.hidden=blocked||!minor;
  }
  b.addEventListener("input",update);
  b.addEventListener("change",update);
  update();
})();`;

const SIGNUP_LANE_AGE_SCRIPT_HASH = `'sha256-${createHash("sha256").update(SIGNUP_LANE_AGE_SCRIPT, "utf8").digest("base64")}'`;

/** The brand record of the app that serves the page. */
export function appKeyOf(app: McpApp): AppKey {
  return connectorApp[app.id];
}

export type PageApp = McpApp | { app: McpApp; host: McpApp };

export function pageAppOf(p: PageApp): { app: McpApp; siteOrigin: string } {
  if (!("host" in p)) return { app: p, siteOrigin: "" };
  return { app: p.app, siteOrigin: p.host.id === p.app.id ? "" : new URL(p.app.links.site).origin };
}

interface Respond {
  turnstileSiteKey?: string;
  inlineScript?: { code: string; hash: string };
  formTargets?: string[];
  status?: number;
  env?: Record<string, string | undefined>;
}

function respond(app: McpApp, title: string, view: ReactElement, o: Respond = {}): Response {
  const turnstile = o.turnstileSiteKey ? resolveMcpTurnstileScript(o.env ?? process.env) : undefined;
  const ts = turnstile ? ` ${turnstile.origin}` : "";
  const scriptTokens = [
    ...(turnstile ? [turnstile.origin] : []),
    ...(o.inlineScript ? [o.inlineScript.hash] : []),
  ];
  const scriptSrc = scriptTokens.length > 0 ? ` ${scriptTokens.join(" ")}` : " 'none'";
  const targets = (o.formTargets ?? []).filter(t => t.length > 0 && !/[;,\s\u0000-\u001f\u007f]/.test(t));
  const csp = [
    "default-src 'none'", `style-src ${styleSource}`, "font-src 'self'", "img-src 'self' data:", `script-src${scriptSrc}`, `frame-src${ts || " 'none'"}`,
    `connect-src 'self'${ts}`, `form-action 'self'${targets.map(t => ` ${t}`).join("")}`, "base-uri 'none'", "frame-ancestors 'none'",
  ].join("; ");
  const doc = h("html", { lang: "en", "data-brand": brandIdFor[appKeyOf(app)] },
    h("head", null,
      h("meta", { charSet: "utf-8" }),
      h("meta", { name: "viewport", content: "width=device-width, initial-scale=1" }),
      h("meta", { name: "referrer", content: "no-referrer" }),
      h("title", null, `${title} · ${app.name}`),
      connectorCss ? h("style", { dangerouslySetInnerHTML: { __html: connectorCss } }) : null,
      turnstile ? h("script", { src: turnstile.scriptSrc, async: true, defer: true }) : null),
    h("body", null,
      view,
      o.inlineScript ? h("script", { dangerouslySetInnerHTML: { __html: o.inlineScript.code } }) : null));
  return new Response(`<!doctype html>${renderToStaticMarkup(doc)}`, {
    status: o.status ?? 200,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": csp, "x-frame-options": "DENY", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" },
  });
}

const pageFor = (reply: Reply, turnstileOn = false): AuthPage => showReply(reply, { ...initial, turnstileOn });

export type PhoneError = Extract<Reply, "ReplyCheckFailed" | "ReplyPhoneInvalid" | "ReplyTooManyCodes" | "ReplySendUnavailable">;

export type PhonePageOptions =
  | { reply: "ReplyCheckFailed"; turnstileSiteKey: string; redirectOrigin?: string; env?: Record<string, string | undefined> }
  | { reply?: Exclude<PhoneError, "ReplyCheckFailed">; turnstileSiteKey?: string; redirectOrigin?: string; env?: Record<string, string | undefined> };

const phoneSendErrors = ["ReplyPhoneInvalid", "ReplyTooManyCodes", "ReplySendUnavailable"] as const satisfies readonly PhoneError[];

export function phoneSendError(reply: Reply): Exclude<PhoneError, "ReplyCheckFailed"> {
  const found = isPhoneFieldReply(reply) ? phoneSendErrors.find(e => e === reply) : undefined;
  if (!found) throw new Error(`The phone page cannot show ${reply}`);
  return found;
}

export function phonePage(at: PageApp, rid: string, o: PhonePageOptions = {}) {
  const { app, siteOrigin } = pageAppOf(at);
  const shown = pageFor(o.reply ?? "ReplyPhone", o.turnstileSiteKey !== undefined);
  if (!alwaysFieldErrorStaysOnItsPage(shown)) throw new Error(`The phone page cannot show ${o.reply} without the security check`);
  const view = h(AuthPhoneView, { app: appKeyOf(app), siteOrigin, rid, fieldError: shown.fieldError as PhoneFieldError, turnstileSiteKey: o.turnstileSiteKey });
  return respond(app, "Sign in", view, { turnstileSiteKey: o.turnstileSiteKey, formTargets: o.redirectOrigin ? [o.redirectOrigin] : [], status: o.reply ? 400 : 200, env: o.env });
}

export type CodeReply = Extract<Reply, "ReplyCode" | "ReplyCodeRejected" | "ReplyCodeResent" | "ReplyCodeResendRateLimited" | "ReplyCodeResendFailed">;

const codeReplyStatus: Record<CodeReply, number> = {
  ReplyCode: 200,
  ReplyCodeResent: 200,
  ReplyCodeRejected: 400,
  ReplyCodeResendRateLimited: 429,
  ReplyCodeResendFailed: 503,
};

export function codePage(at: PageApp, rid: string, last4: string, o: { reply?: CodeReply; redirectOrigin?: string } = {}) {
  const { app, siteOrigin } = pageAppOf(at);
  const reply = o.reply ?? "ReplyCode";
  const shown = pageFor(reply);
  const view = h(AuthCodeView, { app: appKeyOf(app), siteOrigin, rid, last4, fieldError: shown.fieldError as CodeFieldError });
  return respond(app, "Enter your code", view, { formTargets: o.redirectOrigin ? [o.redirectOrigin] : [], status: codeReplyStatus[reply] });
}

/** One pending OAuth connection, not an account page or a sign-in destination. */
export function consentPage(at: PageApp, rid: string, clientName: string | null, redirectHost: string, redirectOrigin: string, scopes: Scope[],
  o: { unavailable?: boolean; canSignup?: boolean; signupSaved?: boolean; signupApproval?: string } = {}) {
  const { app, siteOrigin } = pageAppOf(at);
  const shown = pageFor(o.unavailable ? "ReplyConsentRetry" : "ReplyConsent");
  const view = h(ConsentView, { app: appKeyOf(app), siteOrigin, view: shown.view === "ConsentRetryView" ? "ConsentRetryView" : "ConsentView", rid,
    clientName, redirectHost, scopes, canSignup: o.canSignup, signupSaved: o.signupSaved, signupApproval: o.signupApproval });
  return respond(app, "Allow access", view, { formTargets: [redirectOrigin], status: o.unavailable ? 503 : 200 });
}

export type SignupPageOptions = Pick<
  AuthSignupViewProps,
  "consent" | "requiresInvitation" | "signupView" | "error" | "birthdateError" | "prefill" | "availableLanes" | "selectedLanes" | "minorOnly"
>;
export type SignupPrefill = NonNullable<AuthSignupViewProps["prefill"]>;

/** The verified browser's transient form for confirming unified Network signup. */
export function signupPage(at: PageApp, rid: string, options: SignupPageOptions) {
  const { app, siteOrigin } = pageAppOf(at);
  return respond(app, "Join The Network", h(AuthSignupView, { app: appKeyOf(app), siteOrigin, rid, ...options }), {
    inlineScript: { code: SIGNUP_LANE_AGE_SCRIPT, hash: SIGNUP_LANE_AGE_SCRIPT_HASH },
    status: options.error || options.birthdateError ? 400 : 200,
  });
}

const DEFAULT_SIGNUP_COMPLETE_TEXT = "Go back to your assistant and continue. You don't need to reconnect.";

export function signupCompletePage(
  at: PageApp,
  textOrOptions?: string | { text?: string; lanesUrl?: string },
  options?: { lanesUrl?: string },
) {
  const { app, siteOrigin } = pageAppOf(at);
  const text = typeof textOrOptions === "string"
    ? textOrOptions
    : textOrOptions?.text ?? DEFAULT_SIGNUP_COMPLETE_TEXT;
  const lanesHref = (typeof textOrOptions === "object" ? textOrOptions?.lanesUrl : undefined) ?? options?.lanesUrl ?? `${siteOrigin}/lanes`;
  return respond(
    app,
    "You're signed up",
    h(
      AuthShell,
      { app: appKeyOf(app), siteOrigin, title: "You're signed up" },
      h("p", null, text),
      h("p", { className: "text-sm text-muted-foreground" }, h(Link, { href: lanesHref }, "Manage your lanes")),
    ),
    { status: 200 },
  );
}

const messageReplies = {
  "This link does not work": "ReplyLinkInvalid",
  "Too many tries": "ReplyTooManyTries",
  "Not available": "ReplyNotAvailable",
  "This page has expired": "ReplyExpired",
  "Already signed in": "ReplyAlreadySignedIn",
  "We need to check this number": "ReplyCheckNumber",
  "Connect again": "ReplyConnectAgain",
  "Please try again": "ReplyRetryLater",
  "Sign-in unavailable": "ReplySignInUnavailable",
  "Not allowed": "ReplyNotAllowed",
} as const satisfies Record<string, Reply>;

/** The heading of a page that stops the connection. */
export type MessageTitle = keyof typeof messageReplies | "Sign in first";

function safeRetryPath(path: string | undefined): string | undefined {
  if (!path || !path.startsWith("/") || path.startsWith("//") || /[\u0000-\u001f\u007f\\]/.test(path)) return undefined;
  return path;
}

export function messagePage(at: PageApp, title: MessageTitle, text: string, status = 400, retryPath?: string) {
  const { app, siteOrigin } = pageAppOf(at);
  const view = title === "Sign in first"
    ? load(consentsInitial, "LoadedSignedOut", 0).view
    : pageFor(title === "Please try again" && !retryPath ? "ReplySignupUnavailable" : messageReplies[title]).view;
  return respond(app, title, h(AuthMessageView, { app: appKeyOf(app), siteOrigin, view: view as AuthMessage, text, retryHref: safeRetryPath(retryPath) }), { status });
}

/**
 * The connected assistants page. `confirmation` identifies the selected grant and the form proof for this browser session;
 * the page then asks the person to confirm the removal of that grant. `removal` is the result of a confirmed removal,
 * and `grants` are the grants that stay after it.
 */
export function consentsPage(
  at: PageApp,
  grants: Array<Grant & { clientName: string | null }>,
  fmt: (ms: number) => string,
  o: { confirmation?: { grantId: string; proof: string }; removal?: Extract<RemoveReply, "Removed" | "NothingRemoved">; lanesUrl?: string } = {},
) {
  const { app, siteOrigin } = pageAppOf(at);
  // spec/connectedAssistants.md, "A confirmed removal shows its result"
  const before = load(consentsInitial, "LoadedList", grants.length + (o.removal === "Removed" ? 1 : 0));
  const asked = canChooseRemoval(before) ? chooseRemoval(before) : before;
  const shown = o.removal === undefined
    ? (o.confirmation !== undefined && grants.some(g => g.id === o.confirmation?.grantId) && canChooseRemoval(before) ? chooseRemoval(before) : before)
    : canConfirmRemoval(asked, grants.length) ? confirmRemoval(asked, o.removal, grants.length) : load(consentsInitial, "LoadedList", grants.length);
  const view = h(ConnectedAssistantsView, {
    app: appKeyOf(app),
    siteOrigin,
    view: shown.view,
    grants: grants.map(g => ({ id: g.id, clientName: g.clientName, allowedOn: fmt(g.createdAt), scopes: g.scopes })),
    notice: shown.notice,
    confirmingGrantId: shown.view === "ConfirmingRemoval" ? o.confirmation?.grantId : undefined,
    removalProof: shown.view === "ConfirmingRemoval" ? o.confirmation?.proof : undefined,
    lanesUrl: o.lanesUrl,
  });
  return respond(app, "Connected assistants", view);
}
