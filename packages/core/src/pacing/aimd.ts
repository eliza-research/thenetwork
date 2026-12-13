import type { Clock } from "../clock.ts";

export interface AimdConfig {
  readonly minConcurrency?: number;
  readonly maxConcurrency: number;
  readonly initialConcurrency?: number;
  readonly additiveStep?: number;
  readonly decreaseFactor?: number;
  readonly healthyWindow?: number;
  readonly baselineLatencyMs?: number;
  readonly latencyMultiplier?: number;
  readonly lowRemainingRatio?: number;
  readonly lowRemainingFloor?: number;
}

export interface AimdFeedback {
  readonly ok: boolean;
  readonly status?: number;
  readonly latencyMs?: number;
  readonly retryAfterMs?: number;
  readonly retryAfterHeader?: string | null;
  readonly rateLimitRemaining?: number;
  readonly rateLimitLimit?: number;
  readonly rateLimitResetAtMs?: number;
}

export interface AimdSnapshot {
  readonly concurrency: number;
  readonly paceMultiplier: number;
  readonly healthyStreak: number;
  readonly nextAllowedAtMs: number;
  readonly lastUpdatedAtMs: number;
}

export interface AimdDispatchWindow {
  readonly allowed: boolean;
  readonly waitMs: number;
  readonly concurrency: number;
  readonly paceMultiplier: number;
}

export const MAX_RETRY_AFTER_MS = 900_000;

const wholeAtLeast = (v: number | undefined, min: number, fallback: number): number =>
  v !== undefined && Number.isFinite(v) ? Math.max(min, Math.floor(v)) : fallback;
const finiteAtLeast = (v: number | undefined, min: number, fallback: number): number =>
  v !== undefined && Number.isFinite(v) ? Math.max(min, v) : fallback;

const MONTH_INDEX: Record<string, number> = {
  Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11,
};
const IMF_FIXDATE_RE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} (\d{2}):(\d{2}):(\d{2}) GMT$/;
const RFC850_DATE_RE =
  /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-\d{2} (\d{2}):(\d{2}):(\d{2}) GMT$/;
const ASCTIME_DATE_RE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ( \d|\d{2}) (\d{2}):(\d{2}):(\d{2}) \d{4}$/;

export function parseRetryAfterHeader(
  value: string | null | undefined,
  nowMs: number,
): number | undefined {
  if (!value || !Number.isFinite(nowMs)) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    const delayMs = seconds * 1000;
    return Number.isFinite(delayMs) && delayMs >= 0 ? Math.min(MAX_RETRY_AFTER_MS, Math.ceil(delayMs)) : undefined;
  }
  const dated = IMF_FIXDATE_RE.exec(trimmed) ?? RFC850_DATE_RE.exec(trimmed);
  const asctime = dated ? null : ASCTIME_DATE_RE.exec(trimmed);
  if (!dated && !asctime) return undefined;
  const [, day, month, hour, minute, second] = dated ?? ["", asctime![2], asctime![1], asctime![3], asctime![4], asctime![5]];
  const parsedMs = Date.parse(asctime ? `${trimmed} GMT` : trimmed);
  if (!Number.isFinite(parsedMs)) return undefined;
  const parsed = new Date(parsedMs);
  const rolledOver = parsed.getUTCDate() !== Number(day) || parsed.getUTCMonth() !== MONTH_INDEX[month!]
    || parsed.getUTCHours() !== Number(hour) || parsed.getUTCMinutes() !== Number(minute)
    || parsed.getUTCSeconds() !== Number(second);
  if (rolledOver) return undefined;
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, parsedMs - nowMs));
}

export class AimdController {
  private readonly clock: Clock;
  private readonly minConcurrency: number;
  private readonly maxConcurrency: number;
  private readonly additiveStep: number;
  private readonly decreaseFactor: number;
  private readonly healthyWindow: number;
  private readonly baselineLatencyMs: number;
  private readonly latencyMultiplier: number;
  private readonly lowRemainingRatio: number;
  private readonly lowRemainingFloor: number;

  private concurrency: number;
  private paceMultiplier: number;
  private healthyStreak: number;
  private nextAllowedAtMs: number;
  private lastUpdatedAtMs: number;

  constructor(opts: {
    readonly clock: Clock;
    readonly config: AimdConfig;
    readonly initial?: Partial<AimdSnapshot>;
  }) {
    this.clock = opts.clock;
    this.minConcurrency = wholeAtLeast(opts.config.minConcurrency, 1, 1);
    this.maxConcurrency = Math.max(this.minConcurrency, wholeAtLeast(opts.config.maxConcurrency, 1, this.minConcurrency));
    this.additiveStep = wholeAtLeast(opts.config.additiveStep, 1, 1);
    const factor = opts.config.decreaseFactor ?? 0.5;
    this.decreaseFactor = Number.isFinite(factor) ? Math.max(0.1, Math.min(0.95, factor)) : 0.5;
    this.healthyWindow = wholeAtLeast(opts.config.healthyWindow, 1, 10);
    this.baselineLatencyMs = finiteAtLeast(opts.config.baselineLatencyMs, 50, 1500);
    this.latencyMultiplier = finiteAtLeast(opts.config.latencyMultiplier, 1.1, 2.0);
    this.lowRemainingRatio = Number.isFinite(opts.config.lowRemainingRatio)
      ? Math.max(0.01, Math.min(0.5, opts.config.lowRemainingRatio!)) : 0.1;
    this.lowRemainingFloor = wholeAtLeast(opts.config.lowRemainingFloor, 0, 2);

    const startConcurrency = opts.initial?.concurrency ?? opts.config.initialConcurrency ?? this.minConcurrency;
    this.concurrency = Math.max(this.minConcurrency, Math.min(this.maxConcurrency, wholeAtLeast(startConcurrency, 1, this.minConcurrency)));
    this.paceMultiplier = Number.isFinite(opts.initial?.paceMultiplier)
      ? Math.max(0.1, Math.min(1, opts.initial!.paceMultiplier!)) : 1;
    this.healthyStreak = wholeAtLeast(opts.initial?.healthyStreak, 0, 0);
    this.nextAllowedAtMs = Number.isFinite(opts.initial?.nextAllowedAtMs) ? opts.initial!.nextAllowedAtMs! : 0;
    this.lastUpdatedAtMs = Number.isFinite(opts.initial?.lastUpdatedAtMs) ? opts.initial!.lastUpdatedAtMs! : this.clock.now();
  }

  canDispatch(): AimdDispatchWindow {
    const nowMs = this.clock.now();
    const waitMs = Math.max(0, this.nextAllowedAtMs - nowMs);
    return {
      allowed: waitMs === 0,
      waitMs,
      concurrency: this.concurrency,
      paceMultiplier: this.paceMultiplier,
    };
  }

  record(feedback: AimdFeedback): AimdSnapshot {
    const nowMs = this.clock.now();
    this.lastUpdatedAtMs = nowMs;

    const retryFromHeader = parseRetryAfterHeader(feedback.retryAfterHeader, nowMs);
    const retryDirectMs =
      typeof feedback.retryAfterMs === "number" && Number.isFinite(feedback.retryAfterMs)
        ? Math.min(MAX_RETRY_AFTER_MS, Math.max(0, feedback.retryAfterMs))
        : 0;
    const retryMs = Math.max(retryDirectMs, retryFromHeader ?? 0);
    if (retryMs > 0) {
      this.nextAllowedAtMs = Math.max(this.nextAllowedAtMs, nowMs + retryMs);
    }
    if (
      typeof feedback.rateLimitRemaining === "number" &&
      feedback.rateLimitRemaining <= 0 &&
      typeof feedback.rateLimitResetAtMs === "number" &&
      Number.isFinite(feedback.rateLimitResetAtMs)
    ) {
      this.nextAllowedAtMs = Math.max(
        this.nextAllowedAtMs,
        Math.min(feedback.rateLimitResetAtMs, nowMs + MAX_RETRY_AFTER_MS),
      );
    }

    const isServerOrRateError =
      !feedback.ok &&
      (feedback.status === undefined || feedback.status === 429 || feedback.status >= 500);
    const isLatencySpike =
      typeof feedback.latencyMs === "number" &&
      Number.isFinite(feedback.latencyMs) &&
      feedback.latencyMs > this.baselineLatencyMs * this.latencyMultiplier;
    const isLowHeadroom =
      typeof feedback.rateLimitRemaining === "number" &&
      Number.isFinite(feedback.rateLimitRemaining) &&
      (feedback.rateLimitRemaining <= this.lowRemainingFloor ||
        (typeof feedback.rateLimitLimit === "number" &&
          feedback.rateLimitLimit > 0 &&
          feedback.rateLimitRemaining / feedback.rateLimitLimit < this.lowRemainingRatio));

    if (isServerOrRateError || isLatencySpike || isLowHeadroom) {
      this.concurrency = Math.max(
        this.minConcurrency,
        Math.floor(this.concurrency * this.decreaseFactor),
      );
      this.paceMultiplier = Math.max(
        0.1,
        Number((this.paceMultiplier * this.decreaseFactor).toFixed(4)),
      );
      this.healthyStreak = 0;
      return this.snapshot();
    }

    if (feedback.ok) {
      this.healthyStreak += 1;
      if (this.healthyStreak >= this.healthyWindow) {
        this.concurrency = Math.min(this.maxConcurrency, this.concurrency + this.additiveStep);
        this.paceMultiplier = Math.min(1, Number((this.paceMultiplier + 0.05).toFixed(4)));
        this.healthyStreak = 0;
      }
    }

    return this.snapshot();
  }

  snapshot(): AimdSnapshot {
    return {
      concurrency: this.concurrency,
      paceMultiplier: this.paceMultiplier,
      healthyStreak: this.healthyStreak,
      nextAllowedAtMs: this.nextAllowedAtMs,
      lastUpdatedAtMs: this.lastUpdatedAtMs,
    };
  }
}
