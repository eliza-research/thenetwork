// PASS 1: the screen (PRD 33.6: "a cheap model pre-screens"). One call per candidate on the
// "public" view (judgeContext.ts buildPublicView: shareable facets, matchable facets marked
// do-not-quote, active intents, presence, stated age, participation state, stated preferences,
// explicit edges; never agent_private / opportunity_specific facets, hidden truth, names or ids).
// The model writes a fact-citing explanation FIRST, then the dealbreaker check, the verdict, the
// confidence (match_probability), and only last a short member-facing "why" (shareable items only).
//
// pass1-screen-v3 (2026-10-07) won on the dev split but lost on the held-out test split
// (archived 2026-10-07 judge v2 report). The engine ships v2.
import type { ChatMessage, LLM, MemberId } from "@thenetwork/core";
import { standingIntentLive } from "../../core/src/standing-intent.ts";
import { attendingRefs, passMessages, ReplyFields, runPass, str, type CitedFact, type JudgeRequest, type PassVerdict } from "./judgeCommon.ts";
import { buildPublicView, screenConfigOf, type PublicView } from "./packs/network/judgeContext.ts";
import type { Candidate } from "./types.ts";
import { judgePackOf } from "./pack.ts";
import { SCREEN_SYSTEM } from "./packs/network/prompts.ts";
import type { World } from "./world.ts";

// The Network's pass-1 prompt moved verbatim to packs/network/prompts.ts (networkPack.judge.screen).
export { SCREEN_PROMPT_VERSION, SCREEN_SYSTEM } from "./packs/network/prompts.ts";

/** Messages for pass 1. Takes ONLY the public view (the refs map is dropped). */
export function screenMessages(view: PublicView, system: string = SCREEN_SYSTEM): ChatMessage[] {
  const { refs: _refs, ...visible } = view;
  return passMessages(system, visible);
}

export interface ScreenVerdict {
  pass: 1;
  reasoning: string;
  citedFacts: CitedFact[];
  dealbreaker: boolean;
  dealbreakerReason?: string;
  verdict: PassVerdict;
  matchProbability: number;
  /** Keyed by participant ref (P1, P2, ...). */
  acceptProbability: Record<string, number>;
  /** Member-facing text (shareable only); must still pass the leak gate before use. */
  memberWhy: string;
  /** The model wrote its explanation before its verdict (JSON key order). */
  reasoningFirst: boolean;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Validate a raw pass-1 reply. Throws on schema errors (counted as parse failures). */
export function parseScreenVerdict(raw: unknown, attending: string[]): ScreenVerdict {
  const f = new ReplyFields(raw, "not an object");
  const o = f.o;
  const reasoning = f.text("reasoning");
  const verdict = f.verdict(false);
  const mp = f.prob("match_probability");
  f.bool("dealbreaker");
  const accObj = isPlainRecord(o.accept_probability) ? o.accept_probability : undefined;
  if (o.accept_probability !== undefined && !accObj) {
    f.errs.push("accept_probability must be an object");
  }
  const acc: Record<string, number> = {};
  for (const r of attending) {
    const val = accObj && Object.hasOwn(accObj, r) ? accObj[r] : undefined;
    const p = f.prob(`accept_probability.${r}`, val);
    if (p !== undefined) {
      Object.defineProperty(acc, r, { value: p, enumerable: true, writable: true, configurable: true });
    }
  }
  const reasoningFirst = f.reasoningFirst();
  if (reasoning && verdict && !reasoningFirst) f.errs.push("reasoning must appear before verdict");
  f.done("schema: ", ", ");
  return {
    pass: 1, reasoning, citedFacts: f.citedFacts(), dealbreaker: o.dealbreaker,
    dealbreakerReason: str(o.dealbreaker_reason, 300) || undefined, verdict: verdict!, matchProbability: mp!,
    acceptProbability: acc, memberWhy: str(o.member_why ?? o.why, 600),
    reasoningFirst,
  };
}

/** Pass-1 decision: yes only if verdict is yes and there is no dealbreaker. */
export const screenDecision = (v: ScreenVerdict) => v.verdict === "yes" && !v.dealbreaker;

/**
 * The snapshot pass 1 reads (engine-pipeline-24): member ids canonical (aliases resolved, as the
 * World does) and only live intents (status active, inside their horizon), so the screen never
 * judges on expired wants or misses an aliased member's facts.
 */
const screenSnapshotCache = new WeakMap<World, World["input"]>();

const SET_MUTATORS = new Set<PropertyKey>(["add", "delete", "clear"]);
const MAP_MUTATORS = new Set<PropertyKey>(["set", "delete", "clear"]);
const DATE_MUTATORS = new Set<PropertyKey>([
  "setTime", "setMilliseconds", "setUTCMilliseconds", "setSeconds", "setUTCSeconds",
  "setMinutes", "setUTCMinutes", "setHours", "setUTCHours", "setDate", "setUTCDate",
  "setMonth", "setUTCMonth", "setFullYear", "setUTCFullYear", "setYear",
]);

function makeImmutableBuiltInProxy<T extends object>(
  copy: T,
  mutators: ReadonlySet<PropertyKey>,
  label: string,
): T {
  return new Proxy(copy, {
    get(target, prop) {
      if (mutators.has(prop)) {
        return () => {
          throw new TypeError(`Cannot mutate frozen ${label}`);
        };
      }
      const val = Reflect.get(target, prop, target);
      return typeof val === "function" ? val.bind(target) : val;
    },
    set() {
      throw new TypeError(`Cannot mutate frozen ${label}`);
    },
    defineProperty() {
      throw new TypeError(`Cannot mutate frozen ${label}`);
    },
    deleteProperty() {
      throw new TypeError(`Cannot mutate frozen ${label}`);
    },
    setPrototypeOf() {
      throw new TypeError(`Cannot mutate frozen ${label}`);
    },
  });
}

function deepFreezeClone<T>(value: T, seen = new WeakMap<object, unknown>()): T {
  if (value === null || typeof value !== "object") return value;
  const obj = value as unknown as object;
  if (seen.has(obj)) return seen.get(obj) as T;
  if (value instanceof Date) {
    const copy = new Date(value.getTime());
    const frozen = makeImmutableBuiltInProxy(copy, DATE_MUTATORS, "Date");
    seen.set(obj, frozen);
    Object.freeze(copy);
    return frozen as unknown as T;
  }
  if (value instanceof RegExp) {
    const copy = new RegExp(value.source, value.flags);
    seen.set(obj, copy);
    return Object.freeze(copy) as unknown as T;
  }
  if (Array.isArray(value)) {
    const copy: unknown[] = [];
    seen.set(obj, copy);
    for (let i = 0; i < value.length; i++) {
      copy[i] = deepFreezeClone(value[i], seen);
    }
    return Object.freeze(copy) as unknown as T;
  }
  if (value instanceof Set) {
    const copy = new Set<unknown>();
    const frozen = makeImmutableBuiltInProxy(copy, SET_MUTATORS, "Set");
    seen.set(obj, frozen);
    for (const item of value) copy.add(deepFreezeClone(item, seen));
    Object.freeze(copy);
    return frozen as unknown as T;
  }
  if (value instanceof Map) {
    const copy = new Map<unknown, unknown>();
    const frozen = makeImmutableBuiltInProxy(copy, MAP_MUTATORS, "Map");
    seen.set(obj, frozen);
    for (const [k, v] of value) copy.set(deepFreezeClone(k, seen), deepFreezeClone(v, seen));
    Object.freeze(copy);
    return frozen as unknown as T;
  }
  const proto = Object.getPrototypeOf(obj);
  const copy = (proto === Object.prototype || proto === null
    ? Object.create(proto)
    : Object.create(proto)) as Record<string, unknown>;
  seen.set(obj, copy);
  for (const [k, v] of Object.entries(obj)) {
    Object.defineProperty(copy, k, {
      value: deepFreezeClone(v, seen),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return Object.freeze(copy) as unknown as T;
}

export function screenSnapshot(w: World): World["input"] {
  const cached = screenSnapshotCache.get(w);
  if (cached) return cached;
  const C = w.canonical, now = w.now;
  const inp = w.input;
  const snap = deepFreezeClone({
    ...inp,
    facets: inp.facets.map(f => ({ ...f, memberId: C(f.memberId) })),
    intents: inp.intents.filter(i => standingIntentLive(i, now)).map(i => ({ ...i, memberId: C(i.memberId) })),
    presence: inp.presence.map(p => ({ ...p, memberId: C(p.memberId) })),
    edges: inp.edges.map(e => ({ ...e, from: C(e.from), to: C(e.to) })),
  }) as World["input"];
  screenSnapshotCache.set(w, snap);
  return snap;
}

export function prepareScreen(w: World, c: Candidate, maxTokens: number, snapshot = screenSnapshot(w)): JudgeRequest<ScreenVerdict> {
  const view = buildPublicView(snapshot, screenConfigOf(w, c));
  const attending = attendingRefs(view.refs, c);
  const screen = judgePackOf(w).screen!;
  return { pass: "screen", version: screen.version, messages: screenMessages(view, screen.system), refs: view.refs,
    settings: { maxTokens }, parse: raw => parseScreenVerdict(raw, attending) };
}

export async function screenOne(w: World, c: Candidate, llm: LLM, maxTokens: number): Promise<{ verdict: ScreenVerdict; refs: Record<string, MemberId> }> {
  const request = prepareScreen(w, c, maxTokens);
  return { verdict: await runPass(llm, request), refs: request.refs };
}
