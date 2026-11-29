import { spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const VIDEO_WIDTH = 1440;
export const VIDEO_HEIGHT = 900;

export interface HudState {
  chapter: number;
  chapterTitle: string;
  step: string;
  detail: string;
  status: "running" | "pass" | "fail";
  llmCalls: number;
  llmCostUsd: number;
  dbRows: number;
  safetyLeaks: number;
}

export interface EvidenceCardData {
  eyebrow: string;
  title: string;
  subtitle: string;
  badges?: Array<{ label: string; tone?: "ok" | "warn" | "bad" | "info" }>;
  sections?: Array<{
    heading: string;
    rows?: Array<{ k: string; v: string; tone?: "ok" | "warn" | "bad" | "info" }>;
    code?: string;
  }>;
}

export interface PlaywrightModule {
  chromium: {
    launch(opts?: Record<string, unknown>): Promise<PlaywrightBrowser>;
  };
}

export interface PlaywrightBrowser {
  newContext(opts?: Record<string, unknown>): Promise<PlaywrightContext>;
  close(): Promise<void>;
}

export interface PlaywrightContext {
  newPage(): Promise<PlaywrightPage>;
  addInitScript(fn: (() => void) | string): Promise<void>;
  setExtraHTTPHeaders(headers: Record<string, string>): Promise<void>;
  cookies(urls?: string | string[]): Promise<Array<{ name: string; value: string; domain: string; path: string }>>;
  clearCookies(): Promise<void>;
  close(): Promise<void>;
}

export interface PlaywrightLocator {
  first(): PlaywrightLocator;
  nth(i: number): PlaywrightLocator;
  or(other: PlaywrightLocator): PlaywrightLocator;
  count(): Promise<number>;
  isVisible(opts?: { timeout?: number }): Promise<boolean>;
  click(opts?: { timeout?: number; force?: boolean }): Promise<void>;
  fill(value: string, opts?: { timeout?: number }): Promise<void>;
  selectOption(value: string | { label?: string; value?: string }, opts?: { timeout?: number }): Promise<string[]>;
  textContent(opts?: { timeout?: number }): Promise<string | null>;
  waitFor(opts?: { state?: "visible" | "hidden" | "attached" | "detached"; timeout?: number }): Promise<void>;
}

export interface PlaywrightPage {
  goto(url: string, opts?: { waitUntil?: "load" | "domcontentloaded" | "networkidle"; timeout?: number }): Promise<unknown>;
  waitForTimeout(ms: number): Promise<void>;
  waitForSelector(selector: string, opts?: { timeout?: number; state?: string }): Promise<unknown>;
  locator(selector: string): PlaywrightLocator;
  getByRole(role: string, opts?: { name?: string | RegExp; exact?: boolean }): PlaywrightLocator;
  getByLabel(text: string | RegExp, opts?: { exact?: boolean }): PlaywrightLocator;
  getByText(text: string | RegExp, opts?: { exact?: boolean }): PlaywrightLocator;
  getByPlaceholder(text: string | RegExp): PlaywrightLocator;
  evaluate<T, A = unknown>(fn: (arg: A) => T, arg?: A): Promise<T>;
  screenshot(opts: { path: string; fullPage?: boolean }): Promise<Buffer>;
  video(): { path(): Promise<string> } | null;
  url(): string;
  close(): Promise<void>;
}

export async function loadPlaywright(repoRoot: string): Promise<PlaywrightModule> {
  const candidates = [
    resolve(repoRoot, "packages/ui/node_modules/playwright/index.mjs"),
    resolve(repoRoot, "node_modules/playwright/index.mjs"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      const mod = (await import(pathToFileURL(candidate).href)) as { default?: PlaywrightModule } & PlaywrightModule;
      return mod.chromium ? mod : mod.default!;
    }
  }
  const mod = (await import("playwright" as string)) as { default?: PlaywrightModule } & PlaywrightModule;
  return mod.chromium ? mod : mod.default!;
}

function escapeHtml(raw: string): string {
  return raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function renderEvidenceHtml(card: EvidenceCardData): string {
  const toneColor = (tone?: "ok" | "warn" | "bad" | "info") => {
    switch (tone) {
      case "ok":
        return "#22c55e";
      case "warn":
        return "#f59e0b";
      case "bad":
        return "#ef4444";
      default:
        return "#60a5fa";
    }
  };
  const badgesHtml = (card.badges ?? [])
    .map(
      b =>
        `<span style="display:inline-flex;align-items:center;gap:6px;padding:6px 12px;border-radius:999px;font-size:13px;font-weight:600;background:rgba(255,255,255,0.06);border:1px solid ${toneColor(b.tone)};color:${toneColor(b.tone)};">${escapeHtml(b.label)}</span>`,
    )
    .join("");
  const sectionsHtml = (card.sections ?? [])
    .map(sec => {
      const rows = (sec.rows ?? [])
        .map(
          r =>
            `<div style="display:flex;justify-content:space-between;gap:16px;padding:8px 0;border-bottom:1px solid rgba(255,255,255,0.08);font-size:14px;"><span style="color:#94a3b8;">${escapeHtml(r.k)}</span><span style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:${r.tone ? toneColor(r.tone) : "#f8fafc"};text-align:right;max-width:65%;word-break:break-word;">${escapeHtml(r.v)}</span></div>`,
        )
        .join("");
      const code = sec.code
        ? `<pre style="margin:10px 0 0;padding:12px 14px;border-radius:10px;background:#020617;border:1px solid rgba(148,163,184,0.22);color:#e2e8f0;font-size:12px;line-height:1.45;white-space:pre-wrap;word-break:break-word;max-height:290px;overflow:hidden;">${escapeHtml(sec.code)}</pre>`
        : "";
      return `<section style="background:rgba(15,23,42,0.86);border:1px solid rgba(148,163,184,0.18);border-radius:14px;padding:18px 20px;"><h2 style="margin:0 0 10px;font-size:15px;letter-spacing:0.04em;text-transform:uppercase;color:#93c5fd;">${escapeHtml(sec.heading)}</h2>${rows}${code}</section>`;
    })
    .join("");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>${escapeHtml(card.title)}</title>
<style>
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; width: 100%; height: 100%; background: radial-gradient(circle at 20% 15%, #172554 0%, #090d1a 55%, #030712 100%); color: #f8fafc; font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif; }
</style>
</head>
<body>
  <main style="max-width:1320px;margin:0 auto;padding:42px 48px 86px;">
    <div style="font-size:13px;letter-spacing:0.14em;text-transform:uppercase;color:#38bdf8;font-weight:700;margin-bottom:10px;">${escapeHtml(card.eyebrow)}</div>
    <h1 style="margin:0 0 10px;font-size:38px;line-height:1.15;font-weight:800;letter-spacing:-0.02em;">${escapeHtml(card.title)}</h1>
    <p style="margin:0 0 22px;font-size:17px;color:#cbd5e1;max-width:960px;line-height:1.45;">${escapeHtml(card.subtitle)}</p>
    ${badgesHtml ? `<div style="display:flex;flex-wrap:wrap;gap:10px;margin-bottom:24px;">${badgesHtml}</div>` : ""}
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(420px,1fr));gap:18px;">${sectionsHtml}</div>
  </main>
</body>
</html>`;
}

export class EvidenceServer {
  private server: Server | undefined;
  private card: EvidenceCardData = {
    eyebrow: "THE NETWORK · LIVE E2E VERIFICATION",
    title: "Initializing Full Live Stack",
    subtitle: "Postgres :54339 · 4 Brand Sites · Shared Backend + MCP · Observatory · Marketing Engine · Real gpt-6-luna",
  };
  port = 0;

  async start(): Promise<string> {
    this.server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(renderEvidenceHtml(this.card));
    });
    await new Promise<void>(resolveReady => this.server!.listen(0, "127.0.0.1", () => resolveReady()));
    const addr = this.server.address();
    this.port = typeof addr === "object" && addr ? addr.port : 0;
    return `http://127.0.0.1:${this.port}`;
  }

  setCard(card: EvidenceCardData): void {
    this.card = card;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>(resolveClosed => this.server!.close(() => resolveClosed()));
    this.server = undefined;
  }
}

const HUD_INIT_SCRIPT = `(() => {
  const render = (s) => {
    let el = document.getElementById("__tn_live_hud__");
    if (!el) {
      el = document.createElement("div");
      el.id = "__tn_live_hud__";
      el.style.cssText = [
        "position:fixed",
        "left:16px",
        "right:16px",
        "bottom:12px",
        "z-index:2147483647",
        "display:flex",
        "align-items:center",
        "justify-content:space-between",
        "gap:14px",
        "padding:10px 16px",
        "border-radius:12px",
        "background:rgba(2,6,23,0.90)",
        "border:1px solid rgba(56,189,248,0.45)",
        "box-shadow:0 8px 30px rgba(0,0,0,0.45)",
        "color:#f8fafc",
        "font-family:-apple-system,BlinkMacSystemFont,Inter,Segoe UI,sans-serif",
        "font-size:12.5px",
        "pointer-events:none",
        "backdrop-filter:blur(8px)",
      ].join(";");
      document.documentElement.appendChild(el);
    }
    const dot = s.status === "pass" ? "#22c55e" : s.status === "fail" ? "#ef4444" : "#38bdf8";
    el.innerHTML =
      '<div style="display:flex;align-items:center;gap:10px;min-width:0;">' +
        '<span style="width:9px;height:9px;border-radius:999px;background:' + dot + ';flex:none;"></span>' +
        '<span style="font-weight:700;color:#38bdf8;white-space:nowrap;">CH ' + s.chapter + '</span>' +
        '<span style="font-weight:600;color:#f8fafc;white-space:nowrap;">' + s.step + '</span>' +
        '<span style="color:#94a3b8;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + s.detail + '</span>' +
      '</div>' +
      '<div style="display:flex;align-items:center;gap:12px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;white-space:nowrap;color:#cbd5e1;">' +
        '<span>gpt-6-luna calls: <b style="color:#f8fafc;">' + s.llmCalls + '</b> ($' + Number(s.llmCostUsd || 0).toFixed(4) + ')</span>' +
        '<span>PG rows: <b style="color:#f8fafc;">' + s.dbRows + '</b></span>' +
        '<span style="color:' + (s.safetyLeaks === 0 ? '#22c55e' : '#ef4444') + ';">Leaks: <b>' + s.safetyLeaks + '</b></span>' +
      '</div>';
  };
  window.__TN_UPDATE_HUD__ = (s) => {
    window.__TN_HUD_STATE__ = s;
    if (document.documentElement) render(s);
  };
  document.addEventListener("DOMContentLoaded", () => {
    if (window.__TN_HUD_STATE__) render(window.__TN_HUD_STATE__);
  });
})();`;

export async function attachHud(context: PlaywrightContext): Promise<void> {
  await context.addInitScript(HUD_INIT_SCRIPT);
}

export async function updateHud(page: PlaywrightPage, state: HudState): Promise<void> {
  await page
    .evaluate((s: HudState) => {
      const w = globalThis as unknown as { __TN_UPDATE_HUD__?: (v: HudState) => void };
      w.__TN_UPDATE_HUD__?.(s);
    }, state)
    .catch(() => {});
}

export async function showEvidenceCard(
  page: PlaywrightPage,
  evidenceServer: EvidenceServer,
  evidenceBase: string,
  card: EvidenceCardData,
  hud: HudState,
  holdMs = 2200,
): Promise<void> {
  evidenceServer.setCard(card);
  await page.goto(`${evidenceBase}/?t=${Date.now()}`, { waitUntil: "domcontentloaded", timeout: 15_000 });
  await updateHud(page, hud);
  if (holdMs > 0) await page.waitForTimeout(holdMs);
}

export function resolveFfmpegPath(): string {
  for (const candidate of ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "ffmpeg"]) {
    const res = spawnSync(candidate, ["-version"], { encoding: "utf8", timeout: 5_000 });
    if (res.status === 0) return candidate;
  }
  throw new Error("ffmpeg binary not found (expected /opt/homebrew/bin/ffmpeg or ffmpeg in PATH)");
}

export function resolveFfprobePath(ffmpegPath: string): string {
  const sibling = ffmpegPath.replace(/ffmpeg$/, "ffprobe");
  const res = spawnSync(sibling, ["-version"], { encoding: "utf8", timeout: 5_000 });
  if (res.status === 0) return sibling;
  return "ffprobe";
}

export function probeDurationMs(ffprobePath: string, videoPath: string): number {
  const res = spawnSync(
    ffprobePath,
    ["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", videoPath],
    { encoding: "utf8", timeout: 15_000 },
  );
  const sec = Number((res.stdout ?? "").trim());
  return Number.isFinite(sec) && sec > 0 ? Math.round(sec * 1000) : 0;
}

export function transcodeChapterMp4(ffmpegPath: string, webmPath: string, mp4Path: string): void {
  mkdirSync(resolve(mp4Path, ".."), { recursive: true });
  const args = [
    "-y",
    "-i",
    webmPath,
    "-f",
    "lavfi",
    "-i",
    "anullsrc=channel_layout=stereo:sample_rate=44100",
    "-shortest",
    "-vf",
    `scale=${VIDEO_WIDTH}:${VIDEO_HEIGHT}:force_original_aspect_ratio=decrease,pad=${VIDEO_WIDTH}:${VIDEO_HEIGHT}:(ow-iw)/2:(oh-ih)/2:color=#030712,fps=30,format=yuv420p`,
    "-c:v",
    "libx264",
    "-preset",
    "fast",
    "-crf",
    "18",
    "-c:a",
    "aac",
    "-b:a",
    "96k",
    "-movflags",
    "+faststart",
    mp4Path,
  ];
  const res = spawnSync(ffmpegPath, args, { encoding: "utf8", timeout: 300_000 });
  if (res.status !== 0) {
    throw new Error(`ffmpeg transcode failed for ${webmPath}: ${(res.stderr ?? "").slice(-600)}`);
  }
}

export function stitchMasterVideo(
  ffmpegPath: string,
  chapters: Array<{ title: string; mp4Path: string }>,
  masterMp4Path: string,
): { masterMp4Path: string; totalDurationMs: number; sizeBytes: number } {
  const valid = chapters.filter(c => existsSync(c.mp4Path));
  if (valid.length === 0) {
    throw new Error("No chapter MP4 files found to stitch");
  }
  const dir = resolve(masterMp4Path, "..");
  mkdirSync(dir, { recursive: true });
  const ffprobePath = resolveFfprobePath(ffmpegPath);
  const concatPath = join(dir, "concat-list.txt");
  const metaPath = join(dir, "ffmetadata.txt");

  writeFileSync(
    concatPath,
    valid.map(c => `file '${c.mp4Path.replaceAll("'", "'\\''")}'`).join("\n") + "\n",
    "utf8",
  );

  let cursorMs = 0;
  const metaLines = [";FFMETADATA1", "title=The Network Full Live E2E Walkthrough"];
  for (const ch of valid) {
    const dur = Math.max(1000, probeDurationMs(ffprobePath, ch.mp4Path));
    const endMs = cursorMs + dur;
    metaLines.push(
      "[CHAPTER]",
      "TIMEBASE=1/1000",
      `START=${cursorMs}`,
      `END=${endMs}`,
      `title=${ch.title.replaceAll("=", "\\=")}`,
    );
    cursorMs = endMs;
  }
  writeFileSync(metaPath, metaLines.join("\n") + "\n", "utf8");

  const args = [
    "-y",
    "-f",
    "concat",
    "-safe",
    "0",
    "-i",
    concatPath,
    "-i",
    metaPath,
    "-map_metadata",
    "1",
    "-c",
    "copy",
    "-movflags",
    "+faststart",
    masterMp4Path,
  ];
  const res = spawnSync(ffmpegPath, args, { encoding: "utf8", timeout: 300_000 });
  if (res.status !== 0) {
    throw new Error(`ffmpeg concat failed: ${(res.stderr ?? "").slice(-600)}`);
  }
  const sizeBytes = statSync(masterMp4Path).size;
  return { masterMp4Path, totalDurationMs: cursorMs, sizeBytes };
}
