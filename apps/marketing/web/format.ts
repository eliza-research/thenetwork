export function formatUsdCents(cents: number | undefined | null): string {
  const raw = typeof cents === "number" && Number.isFinite(cents) ? cents / 100 : 0;
  const val = Object.is(raw, -0) ? 0 : raw;
  const abs = Math.abs(val);
  const rounded = Math.round(abs * 100) / 100;
  // Whole amounts of $100+ stay compact ("$100", "$-150"); anything with cents
  // keeps both decimal places ("$100.50", not "$100.5"), and a value that
  // rounds to zero never shows a minus sign ("$0.00", not "$-0.00").
  const showCents = abs < 100 || !Number.isInteger(rounded);
  const body = (rounded === 0 ? 0 : val).toLocaleString("en-US", {
    minimumFractionDigits: showCents ? 2 : 0,
    maximumFractionDigits: 2,
  });
  return `$${body}`;
}

export function formatMicrosUsd(micros: number | undefined | null): string {
  const usd = typeof micros === "number" && Number.isFinite(micros) ? micros / 1_000_000 : 0;
  const abs = Math.abs(usd);
  // Sub-dollar amounts keep 4 places, but one that rounds up to a dollar
  // ("$1.0000") or down to zero ("$-0.0000") uses the ordinary form.
  const digits = usd === 0 || abs >= 1 || Math.abs(Number(usd.toFixed(4))) >= 1 ? 2 : 4;
  const fixed = usd.toFixed(digits);
  return `$${Number(fixed) === 0 ? Math.abs(Number(fixed)).toFixed(digits) : fixed}`;
}

export function formatDurationMs(ms: number | null | undefined): string | undefined {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return undefined;
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = ms / 3_600_000;
  if (Number(hours.toFixed(1)) < 24) return `${hours.toFixed(1)}h`;
  return `${(ms / 86_400_000).toFixed(1)}d`;
}

export function formatPct(fraction: number): string {
  if (!Number.isFinite(fraction)) return "0%";
  return `${Math.round(fraction * 1000) / 10}%`;
}

const ACRONYMS: Record<string, string> = {
  api: "API",
  bd: "BD",
  cdp: "CDP",
  cta: "CTA",
  d30: "D30",
  ftc: "FTC",
  http: "HTTP",
  irl: "IRL",
  llm: "LLM",
  oss: "OSS",
  pr: "PR",
  qr: "QR",
  sms: "SMS",
  smtp: "SMTP",
  stop: "STOP",
  usdc: "USDC",
  vip: "VIP",
};

export function humanize(value: string): string {
  return value
    .replaceAll("_", " ")
    .replace(/\b[A-Za-z0-9]+\b/g, (word) => {
      const key = word.toLowerCase();
      // Own keys only: "constructor" is inherited from Object.prototype, and
      // returning it would splice the Object constructor's source into the label.
      const upper = Object.hasOwn(ACRONYMS, key) ? ACRONYMS[key] : undefined;
      if (upper) return upper;
      return word.charAt(0).toUpperCase() + word.slice(1);
    });
}

export function triggerDownload(filename: string, content: string, mime: string): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}
