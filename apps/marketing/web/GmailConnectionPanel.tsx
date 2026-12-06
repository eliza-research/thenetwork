import { useEffect, useState, type ReactNode } from "react";
import { Alert, Button, StatusMark } from "@thenetwork/ui";
import { humanize } from "./format.ts";
import { marketingStore, useMarketingStore, type MarketingStoreState } from "./store.ts";

const addresses = { settings: "chrome://inspect/#remote-debugging", Gmail: "https://mail.google.com/" } as const;
type ChromePage = keyof typeof addresses;

export function gmailBrowserReady({ gmailCheck, gmailStatus }: MarketingStoreState) {
  return gmailCheck === "idle" && gmailStatus?.status === "ready" && gmailStatus.ok === true &&
    gmailStatus.cdpConnected === true && Boolean(gmailStatus.account && gmailStatus.checkedAt);
}

const labels: Record<string, string> = {
  local_chrome_required: "Chrome remote debugging unavailable",
  chrome_permission_required: "Allow the connection in Chrome",
  unchecked: "Chrome detected · Gmail account unchecked",
  session_expired: "Sign in to Gmail",
  needs_takeover: "Complete verification in Chrome",
  account_mismatch: "Switch Gmail accounts",
  account_unverified: "Gmail account unverified",
  unconfigured: "Gmail account missing",
  uvx_missing: "Browser driver missing",
  browser_check_failed: "Browser check failed",
};

export function GmailConnectionPanel({ children }: { children?: ReactNode }) {
  const state = useMarketingStore();
  const { gmailStatus: gmail, gmailCheck, gmailCheckError } = state;
  const [opening, setOpening] = useState(false);
  const [resolving, setResolving] = useState(false);
  const [feedback, setFeedback] = useState<{ page: ChromePage; message: string } | null>(null);
  useEffect(() => { void marketingStore.refreshGmailConnection(); }, []);
  const status = gmail?.status;
  const ready = gmailBrowserReady(state);
  const needsTakeover = Boolean(gmail?.needsTakeover || status === "needs_takeover");
  const label = gmailCheck === "verifying" ? "Checking Gmail in Chrome…"
    : gmailCheck === "detecting" ? "Detecting Chrome…"
    : gmailCheckError ? "Connection check unavailable"
    : ready ? "Gmail account verified"
    : status ? labels[status] ?? "Connection unverified" : "Connection unchecked";
  const missingRequirement = status === "unconfigured" || status === "uvx_missing";
  const showSettings = status === "local_chrome_required" || status === "chrome_permission_required" ||
    (missingRequirement && gmail?.cdpReachable === false);
  const showGmail = needsTakeover || status === "session_expired" || status === "account_mismatch" || status === "account_unverified";
  const chromePage = showSettings ? "settings" : showGmail ? "Gmail" : null;
  const instructions = gmailCheckError ?? (status === "local_chrome_required"
    ? "Open Chrome settings and select “Allow remote debugging for this browser instance”. Then check the connection here."
    : status === "unchecked"
      ? "Check the connection to verify the Gmail account. If Chrome asks for permission, select Allow."
      : gmail?.setupHint ?? gmail?.instructions);

  async function openInChrome(page: ChromePage) {
    setOpening(true);
    setFeedback(null);
    try {
      if (page === "settings") await marketingStore.api.openChromeSettings();
      else await marketingStore.api.openGmailAccount();
      setFeedback({ page, message: page === "settings" ? "Settings opened in Chrome." : "Gmail opened in Chrome." });
    } catch {
      setFeedback({ page, message: `Paste the ${page} address into Chrome’s address bar.` });
    } finally {
      setOpening(false);
    }
  }

  async function copyAddress(page: ChromePage) {
    try {
      await navigator.clipboard.writeText(addresses[page]);
      setFeedback({ page, message: page === "settings" ? "Settings address copied." : "Gmail address copied." });
    } catch {
      setFeedback({ page, message: `Select the ${page} address and copy it into Chrome’s address bar.` });
    }
  }

  const warmupText =
    typeof gmail?.warmupCapToday === "number" && typeof gmail?.warmupUsedToday === "number"
      ? typeof gmail.warmupDay === "number"
        ? `Warmup Day ${gmail.warmupDay} · today ${gmail.warmupUsedToday}/${gmail.warmupCapToday}`
        : `Warmup today ${gmail.warmupUsedToday}/${gmail.warmupCapToday}`
      : null;

  return (
    <section aria-label="Local Gmail connection" className="flex flex-col gap-3 rounded-md border border-border bg-card p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-foreground">Local Gmail connection</h2>
        <div role="status">
          <StatusMark tone={ready ? "ok" : needsTakeover ? "destructive" : gmailCheck === "idle" && (gmail || gmailCheckError) ? "warn" : "neutral"} label={label} showLabel />
        </div>
      </div>
      {gmail?.account ? (
        <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
          <span className="break-all font-mono text-foreground">{gmail.account}</span>
          {gmail.driver ? <span>{`Driver: ${humanize(gmail.driver)}`}</span> : null}
          {ready && gmail.checkedAt ? <time dateTime={gmail.checkedAt}>{`Checked ${new Date(gmail.checkedAt).toLocaleString()}`}</time> : null}
          {warmupText ? <span className="tabular-nums">{warmupText}</span> : null}
          <span>{gmail.sendEnabled ? "Direct send enabled" : "Drafts only"}</span>
          {gmail.allowlistMode ? <StatusMark tone="primary" label="Allowlist only" showLabel /> : null}
        </div>
      ) : null}
      {needsTakeover ? (
        <Alert variant="destructive" title="Chrome verification required">
          {`${gmail?.takeoverReason ? `${gmail.takeoverReason}. ` : ""}Complete the sign-in or challenge prompt directly in Chrome, then resolve takeover or check connection.`}
        </Alert>
      ) : null}
      {instructions && !ready && !needsTakeover && gmailCheck !== "verifying" ? <p className="text-sm text-foreground">{instructions}</p> : null}
      {status === "account_mismatch" && gmail?.detectedAccounts && gmail.detectedAccounts.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          <span>Signed in to Chrome as:</span>
          {gmail.detectedAccounts.map((acct) => (
            <code key={acct} className="rounded-sm bg-muted/60 px-1.5 py-0.5 font-mono text-foreground">{acct}</code>
          ))}
        </div>
      ) : null}
      {ready && !gmail?.sendEnabled ? (
        <p className="text-xs text-muted-foreground">
          Direct send is off (drafts only). Set MARKETING_GMAIL_SEND_ENABLED=1, MARKETING_LIVE_SEND=1, and LIVE_TEST_ALLOWLIST_EMAILS (or LIVE_TEST_CONFIRM_LIVE_SEND=1) in .env to enable live sends.
        </p>
      ) : null}
      {missingRequirement ? <p className="text-xs text-muted-foreground">{gmail?.cdpReachable
        ? "Chrome remote debugging detected."
        : "In Chrome settings, select “Allow remote debugging for this browser instance”."}</p> : null}
      {gmailCheck === "verifying" ? <p className="text-sm text-foreground">If Chrome asks for permission, select Allow to finish this check.</p> : null}
      <div className="flex flex-wrap items-center gap-2">
        {status === "uvx_missing" ? <Button asChild size="sm" variant="outline"><a href="https://docs.astral.sh/uv/getting-started/installation/" target="_blank" rel="noopener noreferrer">Install uv</a></Button> : null}
        {chromePage ? <Button size="sm" loading={opening} onClick={() => void openInChrome(chromePage)}>{showSettings ? "Open Chrome settings" : "Open Gmail"}</Button> : null}
        {needsTakeover ? (
          <Button
            size="sm"
            variant="destructive"
            loading={resolving}
            onClick={() => {
              void (async () => {
                setResolving(true);
                setFeedback(null);
                try {
                  await marketingStore.api.resolveGmailTakeover();
                  marketingStore.pushToast("ok", "Cleared Gmail takeover flag — verifying session");
                  await marketingStore.refreshGmailConnection(true);
                } catch (err) {
                  marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Could not resolve Gmail takeover");
                } finally {
                  setResolving(false);
                }
              })();
            }}
          >
            Resolve takeover
          </Button>
        ) : null}
        <Button variant={chromePage || ready ? "outline" : "primary"} size="sm" loading={gmailCheck === "verifying"} onClick={() => {
          setFeedback(null);
          void marketingStore.refreshGmailConnection(true);
        }}>Check connection</Button>
        {children}
      </div>
      {chromePage ? (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <code className="select-all break-all text-muted-foreground">{addresses[chromePage]}</code>
          <Button size="sm" variant="ghost" onClick={() => void copyAddress(chromePage)}>{`Copy ${chromePage} address`}</Button>
          <span role="status" className="text-muted-foreground">{feedback?.page === chromePage ? feedback.message : null}</span>
        </div>
      ) : null}
    </section>
  );
}
