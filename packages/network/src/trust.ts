// Trust and safety state per member (PRD 17, 32.14). A risk score accumulates from abuse signals
// and decays with clean time: one point per 14 days, never below zero. Levels:
//   ok     - score below 3: normal
//   watch  - score 3 to 5: never put into new opportunities (they can still use concierge). Watch
//            lasts until the score decays below 3: 14 days from 3, 28 days from 4, 42 days from 5.
//   hold   - score >= 6: everything paused, open opportunities involving them cancelled, staff review.
//            Holds never decay; only a person lifts them.
// Reports (network-consent-7): each reporter counts once per target, and only when the reporter
// shared an opportunity with the target. Points need corroboration: two distinct such reporters, or
// a target already at risk. So one person, or strangers who know a first name, can never put
// someone on hold. Every report still opens a staff case (the Network does that). A member who
// blocks many people they never met in a short time is flagged as a block abuser; blocking people
// you met (a harassment victim) and reports are not counted (network-consent-14). Inviters are
// accountable: when someone they vouched for reaches hold, the inviter loses invites for 30 days.
import { DAY, type MemberId } from "@thenetwork/core";
import { holdScore, levelForScore, trustDecayDays, trustDecayPoints, watchScore, type TrustLevel as ModelTrustLevel } from "../../core/src/generated/trustLevel.ts";
import type { Abuse } from "./classify.ts";

export type TrustLevel = "ok" | "watch" | "hold";
export interface TrustEvent { at: number; kind: Abuse | "report_received" | "block_abuse" | "invitee_held" | "decay" | "hold_lifted" | "staff_hold"; points: number; by?: MemberId }
export interface TrustRecord {
  score: number; level: TrustLevel; events: TrustEvent[]; reportsFrom: Set<MemberId>; blocksMade: number[];
  /** Members this member blocked without having met them (block abuse counts these once each per window). */
  blockedStrangers?: Set<MemberId>;
  /** When each stranger was last blocked, so the once-each rule is per 14-day window, not forever. */
  blockedStrangerAt?: Map<MemberId, number>;
  heldAt?: number; lastDecay?: number;
}

// spec/trustLevel.md, "Trust scores at three trigger watch and scores at six trigger hold"
export const WATCH = watchScore, HOLD = holdScore;
const STORED_LEVEL = { Ok: "ok", Watch: "watch", Hold: "hold" } as const satisfies Record<ModelTrustLevel, TrustLevel>;
/** A Trust as plain JSON (exportState). */
export type TrustState = { id: MemberId; score: number; level: TrustLevel; events: TrustEvent[]; reportsFrom: MemberId[]; blocksMade: number[]; blockedStrangers?: MemberId[]; blockedStrangerAt?: [MemberId, number][]; heldAt?: number; lastDecay?: number }[];

export class Trust {
  private recs = new Map<MemberId, TrustRecord>();
  /** Fired when a member's level changes (the Network cancels opportunities, tells staff...). */
  onChange?: (id: MemberId, from: TrustLevel, to: TrustLevel, why: string) => void;
  /** Fired for every trust event, before any level change it causes (the Network's safety cases). */
  onEvent?: (id: MemberId, e: TrustEvent) => void;

  get(id: MemberId): TrustRecord {
    let r = this.recs.get(id);
    if (!r) { r = { score: 0, level: "ok", events: [], reportsFrom: new Set(), blocksMade: [] }; this.recs.set(id, r); }
    return r;
  }
  level(id: MemberId): TrustLevel { return this.recs.get(id)?.level ?? "ok"; }
  ok(id: MemberId) { return this.level(id) === "ok"; }
  all() { return this.recs; }
  /** Delete everything held about a member (an under-13 decline keeps nothing), including the reports they made. */
  forget(id: MemberId) {
    this.recs.delete(id);
    for (const r of this.recs.values()) {
      r.reportsFrom.delete(id); r.blockedStrangers?.delete(id);
      const blockedAt = r.blockedStrangerAt?.get(id);
      if (blockedAt !== undefined) {
        r.blockedStrangerAt!.delete(id);
        const at = r.blocksMade.indexOf(blockedAt);
        if (at >= 0) r.blocksMade.splice(at, 1);
      }
      for (const e of r.events) if (e.by === id) delete e.by;
    }
  }

  /**
   * A person lifted a hold (staff only; holds never decay). The score goes to 0 with a "hold_lifted"
   * event that carries the negative points, so the events still add up to the score.
   */
  lift(id: MemberId, now: number): boolean {
    const r = this.recs.get(id);
    if (!r || r.level !== "hold") return false;
    const e: TrustEvent = { at: now, kind: "hold_lifted", points: -r.score };
    r.events.push(e);
    this.onEvent?.(id, e);
    r.score = 0; r.heldAt = undefined; r.lastDecay = now;
    // Old corroboration does not carry over a staff decision: new reports start from zero.
    r.reportsFrom.clear();
    const prev = r.level;
    r.level = "ok";
    this.onChange?.(id, prev, "ok", "hold_lifted");
    return true;
  }

  /** Plain JSON for the Network's stored state (Sets become arrays). */
  exportState(): TrustState {
    return [...this.recs].map(([id, r]) => ({ id, score: r.score, level: r.level, events: r.events.map(e => ({ ...e })), reportsFrom: [...r.reportsFrom], blocksMade: [...r.blocksMade], ...(r.blockedStrangers?.size ? { blockedStrangers: [...r.blockedStrangers] } : {}), ...(r.blockedStrangerAt?.size ? { blockedStrangerAt: [...r.blockedStrangerAt] } : {}), heldAt: r.heldAt, lastDecay: r.lastDecay }));
  }
  importState(state: TrustState) {
    this.recs = new Map(state.map(r => {
      const blockedStrangerAt = new Map(r.blockedStrangerAt ?? []);
      // Legacy state (persisted before block times were recorded) has
      // blockedStrangers with no blockedStrangerAt, while blocksMade still
      // holds the timestamps those blocks contributed. Seeding each such
      // stranger at the latest blocksMade time treats them as already
      // counted in the running window, so re-blocking one cannot count the
      // same stranger twice; once 14 days pass from that latest time, every
      // legacy blocksMade entry has expired too and a re-block counts again
      // like any other. With no blocksMade there is no in-window count to
      // double, so nothing is seeded and a re-block counts normally.
      if (r.blockedStrangers?.length && r.blocksMade.length) {
        const latest = Math.max(...r.blocksMade);
        for (const id of r.blockedStrangers) if (!blockedStrangerAt.has(id)) blockedStrangerAt.set(id, latest);
      }
      return [r.id, { score: r.score, level: r.level, events: r.events.map(e => ({ ...e })), reportsFrom: new Set(r.reportsFrom), blocksMade: [...r.blocksMade], ...(r.blockedStrangers?.length ? { blockedStrangers: new Set(r.blockedStrangers) } : {}), ...(blockedStrangerAt.size ? { blockedStrangerAt } : {}), heldAt: r.heldAt ?? undefined, lastDecay: r.lastDecay ?? undefined }] as [MemberId, TrustRecord];
    }));
  }

  add(id: MemberId, now: number, kind: TrustEvent["kind"], points: number, by?: MemberId) {
    const r = this.get(id);
    // Clean time starts again at each new signal (one point per 14 days with no new signal).
    if (points > 0) r.lastDecay = Math.max(r.lastDecay ?? now, now);   // the clean-time clock only moves forward
    else r.lastDecay ??= now;
    r.score += points;
    const e: TrustEvent = { at: now, kind, points, by };
    r.events.push(e);
    this.onEvent?.(id, e);
    this.relevel(id, now, kind);
  }

  /**
   * A member blocked `target`. Blocking someone you met (a counterpart in an opportunity) is never
   * block abuse: a harassment victim may block several people. Blocking the same person again
   * counts once. Three strangers blocked in 14 days is block abuse (the blocker is flagged).
   */
  block(from: MemberId, now: number, o: { target?: MemberId; met?: boolean } = {}) {
    if (o.met) return;
    const r = this.get(from);
    r.blockedStrangers ??= new Set();
    r.blockedStrangerAt ??= new Map();
    if (o.target !== undefined) {
      // Once each per window: a stranger blocked again inside 14 days is
      // the same block, but one blocked again after the window counts
      // toward a new window like any other stranger. The old all-time
      // set made that later block invisible to the abuse count forever.
      const last = r.blockedStrangerAt.get(o.target);
      if (last !== undefined && now - last < 14 * DAY) return;
      r.blockedStrangers.add(o.target);
      r.blockedStrangerAt.set(o.target, now);
    }
    r.blocksMade = [...r.blocksMade.filter(t => now - t < 14 * DAY), now];
    if (r.blocksMade.length === 3) this.add(from, now, "block_abuse", 2);
  }

  /**
   * A report against `target` by `by`. Returns the points it added (0 when it only opened a case).
   * Points need: a credible reporter, a shared interaction (`met`), a reporter not counted before,
   * and corroboration (a second distinct reporter, or a target already at risk).
   */
  report(target: MemberId, by: MemberId, now: number, o: { met?: boolean } = {}): number {
    const r = this.get(target);
    const reporter = this.get(by);
    const reporterCredible = reporter.level === "ok" && reporter.blocksMade.filter(t => now - t < 14 * DAY).length < 3;
    if (!reporterCredible || !o.met) return 0; // a serial reporter's or a stranger's reports don't count toward corroboration
    if (r.reportsFrom.has(by)) return 0; // one weight per reporter
    r.reportsFrom.add(by);
    if (r.reportsFrom.size >= 2 || r.score > 0) { this.add(target, now, "report_received", 3, by); return 3; }
    return 0;
  }

  /** Clean time pays the score down one point per two weeks (never below zero), as a recorded decay event. */
  decay(now: number) {
    for (const [id, r] of this.recs) {
      if (r.lastDecay === undefined) { r.lastDecay = now; continue; }
      const steps = Math.floor((now - r.lastDecay) / (trustDecayDays * DAY));
      if (steps <= 0) continue;
      r.lastDecay += steps * trustDecayDays * DAY;
      // spec/trustLevel.md, "Clean time lowers the score through a recorded decay event"
      const points = trustDecayPoints(r.score, steps, r.level === "hold");
      if (points < 0) this.add(id, now, "decay", points);
    }
  }

  private relevel(id: MemberId, now: number, why: string) {
    const r = this.get(id);
    const prev = r.level;
    const next = STORED_LEVEL[levelForScore(r.score, r.level === "hold")];
    if (next === prev) return;
    r.level = next;
    if (next === "hold") r.heldAt = now;
    this.onChange?.(id, prev, next, why);
  }
}
