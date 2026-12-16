// peon.biz job postings and job seats in the ConsentNetwork (#9). Pure: no I/O, no clock, no
// randomness. The SQL side (rows, the staff API) is packages/network/service/postings.ts.
//
//   JobPosting    one job a hiring manager (a peon member: an adult, active, opted in to work
//                 matching) owns: a title, openings, a pay range (required: the pack never proposes a
//                 job without one), the work model and area, must-haves and nice-to-haves. It is stored
//                 as rows the engine already reads (postingFacts): an intent "Hire: <title>" (details
//                 "peon:job") and facets tagged `peon:posting:<id>` on the manager. The snapshot turns
//                 each active posting into a job seat `job:<id>` (engine peonSeats), so a posting
//                 persists across restarts with the member's other rows.
//   intake        a text in a handled turn ("We're hiring a data analyst, 2 openings, $90k-$120k, hybrid
//                 in Brooklyn, must have SQL"): rules only, never an LLM's open-turn output. The
//                 Network reads the post back and saves it only after the manager's yes (postingIntake).
//                 "Close my data analyst post" / "we filled it" is read back and closed the same way.
//   seat copy     the candidate-first probe, the manager's blind review of a candidate who said yes
//                 (must-have checkmarks, never a score, never a name), the intro after both yeses, and
//                 the check-in. Every text still goes through the Network's leak guard.
import { CITIES, isCity, parseReply, resolveCity, timeZoneLabel, type Category, type City, type Facet, type Intent, type MemberId, type WorldSnapshot } from "@thenetwork/core";
import { maxOpenings, missingPostingFields, openingCountNeedsCorrection, openingsInRange, payRangeAllowed, postingJobTypeAllowed, postingNeedsArea, postingTimezoneAllowed } from "../../core/src/generated/postingPolicy.ts";
import { isSeatId, postingIdOf, seatIdOf, seatOwnerOf } from "@thenetwork/engine";
import type { EngineInput } from "@thenetwork/engine";
import { JOB_INTENT, JOB_TYPES, T, type BusinessJobType, type PeonMode } from "@thenetwork/engine/src/packs/peon/schema.ts";
import { NEVER_ASKS, SEAT_RELAY_OPTION } from "@thenetwork/engine/src/packs/peon/copy.ts";
import { NEIGHBORHOODS } from "./geo.ts";

export interface JobPosting {
  id: string; managerId: MemberId; title: string;
  /** Role family (a lower-case id, e.g. data_analyst); default: the title as an id. */
  family: string; seniority?: number;
  jobType?: BusinessJobType;
  timezone?: string;
  openings: number; payMin: number; payMax: number;
  mode: PeonMode; area?: string; city?: City;
  must: { skill: string; level: number }[]; nice: string[];
  sponsors?: boolean;
  status: "active" | "closed";
  /** Why it closed: the manager or staff closed it, or it was filled. */
  closedReason?: "closed" | "filled";
  createdAt: number; updatedAt: number;
}

/** What a manager said so far (plain JSON in MemberState.posting). `close`: the draft closes `id`. */
export interface PostingDraft {
  id?: string; close?: boolean;
  closeReason?: JobPosting["closedReason"];
  /** Keep the edits while asking which posting to update. */
  chooseUpdate?: boolean;
  /** The exact saved posting shown in an update or close read-back (postingRevision). */
  revision?: string;
  title?: string; family?: string; seniority?: number; jobType?: BusinessJobType; timezone?: string; openings?: number; payMin?: number; payMax?: number;
  mode?: PeonMode; area?: string; city?: City; must?: { skill: string; level: number }[]; nice?: string[]; sponsors?: boolean;
  /** Questions asked for this draft (at most 2 before it is dropped). */
  asks?: number;
  /** The field the last question asked for; only a reply to "What's the job title?" can be a bare title. */
  asked?: "title" | "pay" | "openings" | "area";
  /** Read back in full: the manager's yes saves it. */
  ready?: boolean;
}

/** A manager's posting as the Network sees it in the snapshot (seat members). */
export interface PostingRef { id: string; seat: MemberId; title: string; active: boolean; openings: number }

export const MAX_OPENINGS = maxOpenings;
const slug = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 48);
const WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90, a: 1, an: 1,
};
const COUNT_UNIT = "(?:one|two|three|four|five|six|seven|eight|nine)";
const COUNT_UNDER_HUNDRED = `(?:(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:(?:-|\\s+)${COUNT_UNIT})?|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|${COUNT_UNIT})`;
const CARDINAL_COUNT = `(?:(?:a|${COUNT_UNIT})(?:-|\\s+)hundred(?:(?:-|\\s+)(?:and(?:-|\\s+))?${COUNT_UNDER_HUNDRED})?|${COUNT_UNDER_HUNDRED})`;
const OPENING_NUMBER = "[+-]?\\d+(?:[.,/–—-]\\d+)*(?:e[+-]?\\d+)?";
export const MULTIPLIER_COUNT = String.raw`${OPENING_NUMBER}\s*[x×]`;
const DOZEN_COUNT = String.raw`(?:(?:half(?:[-\s]+a)?|(?:a\s+)?couple|a|zero|${MULTIPLIER_COUNT}|${OPENING_NUMBER}|${CARDINAL_COUNT}(?:\s+and\s+a\s+half)?)[-\s]+)?dozen`;
export const SPELLED_COUNT = `(?:${DOZEN_COUNT}|${CARDINAL_COUNT})`;
const OPENING_COUNT = `(?:${OPENING_NUMBER}|${MULTIPLIER_COUNT}|zero|no|${SPELLED_COUNT})`;
const LABELED_OPENING_COUNT = new RegExp(`(?<![\\w.+/–—-]|\\$\\s*)(?<!\\b(?:several|few|many|some|multiple)\\s+)(${OPENING_COUNT})\\s+(open(?:ing)?s?|roles?|seats?|positions?|hires?|people|spots?)\\b`, "i");
const AUDIENCE_PEOPLE = /\b(?:for(?:\s+(?:a|an|the)\s+(?:party|event|group|wedding|dinner|lunch|gathering)\s+of)?|serving|serves|hosting|feeding|expecting|teach(?:ing)?|train(?:ing)?|coach(?:ing)?|interview(?:ing)?|tutor(?:ing)?|helping|party of|group of|event of|team of|staff of|company of|department of|crew of)\s*$/i;
const SEEKING_PEOPLE = /\b(?:need|want|looking|seeking|hiring|hire)(?:\s+for)?\s*$/i;
const MULTIPLIED_OPENING_COUNT = new RegExp(`\\bx\\s*(${OPENING_NUMBER})(?![\\w+/-]|[.,]\\d)`, "i");
const REFUSED_OPENINGS = new RegExp(
  String.raw`\b(?:not|rather than|instead of)\s+(?:${LABELED_OPENING_COUNT.source}|${MULTIPLIED_OPENING_COUNT.source})`,
  "gi",
);
const TITLE_OPENING_COUNT = new RegExp(`\\bhiring\\s+(${SPELLED_COUNT}|${MULTIPLIER_COUNT}|\\d+)\\s+(?!(?:open(?:ing)?s?|roles?|seats?|positions?|hires?|people|spots?|to|or)\\b)(?=[a-z][a-z /&+.-]*?(?:\\s*(?:[,.;(]|$|\\$)|\\s+(?:(?:in|at|for|with|between(?=\\s+[$\\d])|paying|pay|remote|hybrid|on-?site|in-office)\\b|x\\s?\\d)))`, "i");
const OPENING_COUNT_ANSWER = new RegExp(`^${OPENING_COUNT}$`, "i");
const NEW_GRAD = "(?:new|recent)[- ]grad(?:uate)?s?";
const SENIORITY: [RegExp, number][] = [[/\b(interns?|entry[- ]level|junior|jr)\b/i, 1], [/\b(mid[- ]level|mid)\b/i, 2], [/\b(senior|sr)\b/i, 3], [/\b(staff|lead)\b/i, 4], [/\bprincipal\b/i, 5], [new RegExp(String.raw`\b${NEW_GRAD}\b`, "i"), 1]];
const BOROUGHS = ["manhattan", "brooklyn", "queens", "bronx", "staten island"];
function refusedRole(role: string): RegExp {
  return new RegExp(String.raw`\b(?:(?:(?:no[- ]+(?:longer\s+)?|(?:not|never|non)[- ]+)|(?:isn['’]?t|aren['’]?t|wasn['’]?t|weren['’]?t)\s+|(?:don['’]?t|do not|won['’]?t|will not|doesn['’]?t|does not)\s+(?:want|hire|accept)\s+)(?:(?:looking for|seeking|hiring) )?(?:an? )?${role}|${role} (?:(?:(?:are|is) )?not|isn['’]?t|aren['’]?t) (?:allowed|accepted|considered|eligible|available|wanted|needed))\b`, "gi");
}
const REFUSED_CONTRACT = refusedRole("(?:independent )?contract(?:ors?)?");
const REFUSED_INTERN = refusedRole("(?:(?:paid|unpaid|spring|summer|fall|winter) ){0,2}intern(?:ship)?s?");
const REFUSED_NEW_GRAD = refusedRole(NEW_GRAD);
const ROLE_NAME = `(?:intern(?:ship)?s?|contractors?|${NEW_GRAD})`;
const COLLEAGUE = String.raw`(?:(?!(?:and|or)\b)[\w-]+ ){0,3}${ROLE_NAME}\b`;
const OTHER_ROLES = new RegExp(
  String.raw`\b(?:mentor(?:s|ing)?|train(?:s|ing)?|support(?:s|ing)|(?:to|will) support|manag(?:es?|ing)|supervis(?:es?|ing)|(?:manager|supervisor) for|work(?:s|ing)? with|previous|prior|former) ${COLLEAGUE}(?: (?:and|or) ${COLLEAGUE})*|\b${ROLE_NAME} (?:experience|program|mentor|supervisor|coordinator)\b`,
  "gi",
);
const MODE = "remote|hybrid|on-?site|in[- ]office|in person|work(?:ing)?[- ]from[- ]home|wfh";
const REFUSED_MODE = new RegExp(`\\b(?:(?:not|no)(?:\\s+longer)?\\s+(?:fully\\s+)?|non[- ])(?:${MODE})\\b(?:\\s+(?:or|nor)\\s+(?:${MODE})\\b)*`, "gi");
const REFUSED_REMOTE =
  /\b(?:(?:not|no)(?:\s+longer)?\s+(?:fully\s+)?|non[- ])(?:remote|work(?:ing)?[- ]from[- ]home|wfh)\b|\b(?:work(?:ing)?[- ]from[- ]home|wfh)\s+(?:is\s+)?(?:not|isn't|isnt)\s+(?:available|possible|offered|allowed|an option)\b|\b(?:can['’]t|cannot|couldn['’]t|won['’]t)\s+work(?:ing)?[- ]from[- ]home\b/i;
const REFUSED_WFH =
  /\b(?:work(?:ing)?[- ]from[- ]home|wfh)\s+(?:is\s+)?(?:not|isn't|isnt)\s+(?:available|possible|offered|allowed|an option)\b|\b(?:can['’]t|cannot|couldn['’]t|won['’]t)\s+work(?:ing)?[- ]from[- ]home\b/gi;

const UNAVAILABLE_MODES = new RegExp(
  String.raw`\b((?:${MODE})(?:\s+(?:or|nor)\s+(?:${MODE}))*)\s+(?:work\s+)?(?:is\s+)?(?:unavailable|(?:not|isn['’]?t|no longer) (?:available|possible|offered|allowed|an option))\b`,
  "gi",
);

export function normalizeWorkMode(text: string): string {
  return text
    .replace(/\b(?:on site|office[- ]based|on[- ]premises)\b/gi, "onsite")
    .replace(/\b(?:telecommut(?:e|ing)|work(?:ing)?[- ]from[- ]anywhere)\b/gi, "wfh")
    .replace(/\b(?:can['’]?t|can ?not|couldn['’]?t|won['’]?t|will not|not allowed to)(?: be able to)? (?:(?:work )?remotely|wfh)\b/gi, "not remote")
    .replace(/\b(?:work(?:ing)? )?remotely\b/gi, "remote")
    .replace(/\b(?:not|never)\s+(?:an?\s+)?(remote|hybrid|on-?site|onsite|wfh|work(?:ing)?[- ]from[- ]home)\s+(?:role|position|job|gig|arrangement|option)\b/gi, "not $1")
    .replace(/\b(?:do not|don't|does not|doesn't|cannot|can't|can not|won't|will not|never)\s+(?:offer|provide|allow)\s+(?:an?\s+)?(remote|hybrid|on-?site|onsite|wfh|work(?:ing)?[- ]from[- ]home)(?:\s+(?:work|arrangement|option))?\b/gi, "not $1")
    .replace(UNAVAILABLE_MODES, "not $1");
}

export function readWorkMode(modeText: string, fallbackOnsite: boolean, onsite = /\b(?:on-?site|in[- ]office|in person)\b/i): PeonMode | undefined {
  if (/\bremote\b/i.test(modeText)) return "remote";
  if (/\bhybrid\b/i.test(modeText)) return "hybrid";
  if (onsite.test(modeText)) return "onsite";
  if (/\b(?:work(?:ing)?[- ]from[- ]home|wfh)\b/i.test(modeText)) return "remote";
  return fallbackOnsite ? "onsite" : undefined;
}

const SPONSORING = "sponsoring(?=$|[.,;!?]| (?:visas?|candidates?|applicants?)\\b)";
const NO_SPONSORSHIP = new RegExp(String.raw`\bno (?:visa )?sponsorship(?: available)?\b|\b(?:visa )?sponsorship (?:is )?(?:(?:not|no longer) (?:available|provided|offered)|unavailable)\b|\b(?:do not|don't|does not|doesn't|cannot|can't|can not|unable to|won't|will not|no longer|never) (?:(?:offer|provide) (?:visa )?sponsorship|sponsor)\b|\b(?:cant|wont|dont) sponsor\b|(?:\bnot|\bno longer|\bnever|n't) (?:(?:offering|providing) (?:visa )?sponsorship\b|${SPONSORING})`, "gi");
const SPONSORSHIP_OFFER = new RegExp(String.raw`\b(?:can|will|we) sponsor\b|\bsponsorship (?:is )?(?:available|ok|yes|provided|offered)\b|\b(?:we(?: are|'re)?|can|will) (?:now )?(?:offer|provide|offering|providing) (?:visa )?sponsorship\b|\bwe(?: are|'re) (?:now )?${SPONSORING}`, "i");
const PAY_RANGE = /(?<![\w.,])(\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*k?)\s*(?:-|–|—|to)\s*(\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*k?)(?!\w|[.,]\d)/gi;
const PAY_BETWEEN = /\bbetween\s+(\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*k?)\s+and\s+(\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*k?)(?!\w|[.,]\d)/gi;
const NON_YEARLY_PAY_LEAD = /\b(?:(?:hourly|daily|weekly|bi[- ]?weekly|monthly)(?:\s+(?:pay|rate|salary|compensation))?|(?:bonus|relocation|commission|equity|stock(?:\s+options?)?|options?|rsus?|travel|training|education)(?:\s+(?:target|grant|budget|package|allowance))?)(?:\s+(?:is|of))?\s*[:=]?\s*$/i;
const NON_YEARLY_PAY_TAIL = /^\s*(?:(?:\/\s*|(?:per|an?|every)\s+)(?:hr|hour|day|wk|week|(?:two|2)\s+weeks|mo|month)|hourly|daily|weekly|bi[- ]?weekly|monthly|(?:(?:sign[- ]?on|signing|one[- ]time)\s+)?bonus)\b/i;
const STATED_PAY = /(?<![\w.,])(?!401\s*k\b)(?:\$\s*\d[\d,.]*\s*k?|\d+(?:\.\d+)?\s*k)\b/i;
const BARE_PLACE_CLAUSE = /\b(?:in|near)\s+([a-z][a-z '.-]{1,32}?)(?=\s*(?:[,.;!?]|$)|\s+(?:but|where|paying|must|nice|with|for|and)\b|\$)/i;
const IDIOM_IN = /\b(?:(?:i'?m|im|we'?re|we are|you'?re)\s+in|count\s+(?:me|us)\s+in)\b/gi;
const NON_PLACE_WORD = /^(?:a|an|the|my|our|your|his|her|their|its|this|that|these|those|any|some|no|every|each|all|both|one|two|three|four|five|six|seven|eight|nine|ten|once|first|last|best|worst|least|most|present|future|term|short|brief|summary|general|total|full|part|advance|addition|case|fact|truth|order|time|weeks?|months?|days?|years?|hours?|minutes?|seconds?|january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec|spring|summer|fall|autumn|winter|person|office|house|work|home|lunch|dinner|meetings?|transit|sales|finance|marketing|engineering|operations|ops|tech|retail|hospitality|healthcare|production|english|spanish|mind|theory|practice|principle|detail|particular|return|touch|sync|line|step|good|great|fine|lol|lmao|haha|plz|please|thanks|thx|ty)\b/i;
const BENIGN_POSTING_CONFIRM = /\b(?:why (?:the (?:hell|heck) )?not|not a problem|no (?:problem|probs?|worries|doubt|questions?|changes?(?:\s+needed)?|edits?|notes?|issues?|complaints?|adjustments?)|nothing to (?:change|fix|edit|add)|(?:don'?t|do not) change (?:anything|a thing)|without (?:a )?(?:doubt|hesitation|question)|can(?:'t|not) wait)\b/gi;
const QUALIFIED_YES_LEAD = /^\s*(?:yes|yeah|yep|yup|ya|sure|ok(?:ay)?|right|correct|sounds good|post it|go ahead)\b/i;
const POSTING_REPLY_QUALIFIER = /\?|\b(?:but|except|though|tho|although|however|actually|instead|other than|apart from|besides|minus|change|make it|more like|meant|drop|remove|without|almost|mostly|nearly|maybe|mayb|perhaps|possibly|probably|prob|might|idk|dunno|unsure|uncertain|kinda|kind of|sort of|i guess|guess so|i think(?:\s+so)?|think so|i suppose|suppose so|let me (?:check|see|think)|if|unless|wait|hold on)\b/i;

/** The first stated yearly pay range, in thousands of dollars. A bare "2-3" is not pay: one end needs "$" or "k". */
function payRange(text: string): [number, number] | undefined {
  const hits = [...text.matchAll(PAY_RANGE), ...text.matchAll(PAY_BETWEEN)].sort((a, b) => a.index - b.index);
  for (const hit of hits) {
    const amounts = [hit[1]!, hit[2]!];
    if (!amounts.some(amount => /[$k]/i.test(amount))) continue;
    if (NON_YEARLY_PAY_LEAD.test(text.slice(0, hit.index)) || NON_YEARLY_PAY_TAIL.test(text.slice(hit.index + hit[0].length))) continue;
    const sharedK = amounts.some(amount => /k$/i.test(amount.trim()));
    const values = amounts.map(amount => Number(amount.replace(/[$,\sk]/gi, "")));
    const fullDollarHigh = values[1]! >= 10_000 && !/[+/−-]$/.test(text.slice(0, hit.index));
    const [low, high] = amounts.map((amount, index) => {
      const value = values[index]!;
      const inferred = sharedK || (index === 0 && fullDollarHigh);
      return /k$/i.test(amount.trim()) || (inferred && value < 1000 && !amount.includes(",")) ? value : value / 1000;
    }) as [number, number];
    // spec/postingPolicy.md, "The low end of the pay range comes first"
    if (payRangeAllowed(low, high)) return [low, high];
  }
  return undefined;
}

const CORE_AREAS = Object.values(CITIES).flatMap(c => [
  c.name.toLowerCase(),
  ...c.neighborhoods.flatMap(n => [n.name.toLowerCase(), ...n.aliases.map(a => a.toLowerCase())]),
]);
const AREAS = [...new Set([...BOROUGHS, ...NEIGHBORHOODS.map(n => n.name.toLowerCase()), ...CORE_AREAS])]
  .filter(a => a.length >= 3)
  .sort((a, b) => b.length - a.length);
const AREA_IDS = new Set(AREAS.map(slug));
const AREA_TEXT = new RegExp(`\\b(?:${AREAS.map(area => area.split(/[^a-z0-9']+/).filter(Boolean).join("[\\s_-]+")).join("|")})\\b`, "gi");

const START_POSTING = /^\s*(?:please\s*,?\s+)?(?:(?:we(?:'| a)?re|i(?:'| a)?m|we are|i am|now)\s+hiring\b(?![^.!?\n]*\?)|(?:i|we)\s+(?:want|need|'d like|would like|am looking|are looking|'m looking|'re looking)\s+to\s+hire\b(?![^.!?\n]*\?)|(?:(?:i|we)\s+(?:want|need|would\s+like)|(?:i|we)'d\s+like)\s+to\s+create\s+(?:a\s+)?(?:new\s+)?job\b(?![^.!?\n]*\?)|looking\s+to\s+hire\b(?![^.!?\n]*\?)|hiring\s*:(?![^.!?\n]*\?)|(?:post(?:ing)?|create)\s+(?:a\s+)?(?:new\s+)?job\b(?![^.!?\n]*\?)|new\s+job\s+post(?![^.!?\n]*\?)|job\s+post(?:ing)?\s*:(?![^.!?\n]*\?))/i;
const UPDATE_POSTING = /^\s*(?:please\s*,?\s+)?(?:update|change|edit)\s+(?:(?:the\s+)?(?:pay|salary|openings?|mode|details?)\s+(?:on|for)\s+)?(?:my|our|the)\s+(?!minds?\b|subject\b|opinion\b|stance\b)(.*?)\b(job(?:\s+post(?:ing)?)?|posting|post|role)\b(?!-(?=\S))(?=\s*(?:[:;,.!?—–-]|$|[0-9]|to\b)|'s\b)/i;
const CLOSE_POSTING = /^\s*(?:please\s*,?\s+)?(?:close|take\s+down|remove|cancel|delete)\s+(?:my|our|the)\s+(.*?)\b(?:job(?:\s+post(?:ing)?)?|posting|post|role)\b(?=\s*(?:[:;,.!]|$|\b(?:please|thanks|thank\s+you)\b\s*[.!]*\s*$))/i;
const FILLED_POSTING = /^\s*(?:(?:i|we)\s+)?(?:filled|hired\s+(?:someone\s+)?for)\s+(?:(?:the|our|my)\s+([^!?.]+)|it\s*[.!]?\s*$)/i;
const commandText = (body: string) => body.replace(/[‘’]/g, "'");
const UPDATE_POSTING_FIELD = /^\s*(?:please\s*,?\s+)?(?:update|change|edit)\s+(?:the\s+)?(?:pay|salary|openings?|mode|details?)\s+(?:on|for)\s+/i;

const UPDATE_REFUSAL = /\bnever\s*mind\b|\b(?:don'?t|do\s+not|never)(?:\s+(?:update|edit|change|do)\s+(?:it\b|that\b|this\b|(?:my|our|the)\s+[^,.!?;]*\b(?:post(?:ing)?|job|role)\b)|(?:\s+(?:update|edit|change))?(?:\s+yet)?(?:[,\s]+(?:please|thanks|thank\s+you))?\s*[.!?]*\s*$)/i;

const UPDATE_QUESTION = /^[^.!?\n]*\?|\?\s*$/;

function dropsUpdate(t: string, draft: PostingDraft): boolean {
  return !draft.close && (draft.revision !== undefined || !!draft.chooseUpdate)
    && (UPDATE_REFUSAL.test(t) || (UPDATE_POSTING.test(t) && UPDATE_QUESTION.test(t)));
}

function updatePosting(t: string): RegExpExecArray | undefined {
  if (UPDATE_QUESTION.test(t)) return undefined;
  const update = UPDATE_POSTING.exec(t) ?? undefined;
  if (!update || UPDATE_REFUSAL.test(t)) return undefined;
  if (/^\s*(?:please\s*,?\s+)?update\b/i.test(t) || UPDATE_POSTING_FIELD.test(t)) return update;
  const noun = update[2]!.toLowerCase();
  const hasTitle = !!update[1]!.trim();
  if (noun === "posting" || /^job\s+post/i.test(noun)) return hasTitle || /\S/.test(t.slice(update[0].length)) ? update : undefined;
  if (!hasTitle) return undefined;
  const parsed = parsePosting(t.slice(update[0].length));
  const hasJobField = parsed.payMin !== undefined || parsed.payMax !== undefined || parsed.openings !== undefined
    || parsed.mode !== undefined || parsed.area !== undefined || parsed.must !== undefined || parsed.nice !== undefined
    || parsed.sponsors !== undefined || parsed.jobType !== undefined || parsed.timezone !== undefined;
  return hasJobField ? update : undefined;
}

const CLOSE_REFUSAL =
  /\b(?:don'?t|do\s+not|never)(?:\s+(?:close|take\s+down|remove|cancel|delete)\b|(?:\s+do(?:\s+(?:it|that|this))?)?(?:[,\s]+(?:please|thanks|thank\s+you))?\s*[.!?]*\s*$)|\bnever\s*mind\b|\bkeep\s+(?:it|this|that|the\s+post)\s+open\b/i;

function closePosting(t: string): RegExpExecArray | undefined {
  const close = CLOSE_POSTING.exec(t);
  if (!close || CLOSE_REFUSAL.test(t)) return undefined;
  return close;
}

function filledPosting(t: string): RegExpExecArray | undefined {
  const filled = FILLED_POSTING.exec(t);
  if (!filled) return undefined;
  if (CLOSE_REFUSAL.test(t) || /\?\s*$/.test(t.trim())
    || /\b(?:last year|years? ago|months ago|last month)\b/i.test(t)) return undefined;
  return filled;
}

const BARE_HIRING = new RegExp(String.raw`^\s*hiring\s+(?:an?\s+|(?:${SPELLED_COUNT}|${MULTIPLIER_COUNT}|\d+)\s+)?[a-z]`, "i");

function isBareHiringPost(raw: string): boolean {
  const t = raw.replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
  if (!BARE_HIRING.test(t) || /\?\s*$/.test(t.trim()) || /\bhiring\s+freezes?\b/i.test(t)) return false;
  const d = parsePosting(t);
  if (!d.title || /\b(?:is|was|are|were)\b/.test(d.title) || d.payMin === undefined || d.payMax === undefined) return false;
  const titleAt = t.toLowerCase().indexOf(d.title);
  const afterTitle = titleAt >= 0 ? t.slice(titleAt + d.title.length) : "";
  return /^\s*(?:(?:role|position|job)\b\s*)?(?:[,:;—–-]|\$|x\s?\d|\b(?:in|at|for|with|between(?=\s+[$\d])|remote|wfh|hybrid|on-?site|in[- ]office)\b)/i.test(normalizeWorkMode(afterTitle).replace(REFUSED_MODE, ","));
}

/** A text that starts, updates or closes a job post (a posting command). */
export function isPostingCommand(body: string): boolean {
  const t = commandText(body);
  return START_POSTING.test(t) || isBareHiringPost(t) || updatePosting(t) !== undefined || closePosting(t) !== undefined || filledPosting(t) !== undefined;
}

// The location immediately named for a work mode takes priority over unrelated places.
const POSTING_SITE = /\b(?:hybrid|on-?site)\s+(?:in|at|near)\s+([^,.;!?]+)|\b(?:job (?:site|location)|worksite|neighborhood)\s*[:=]\s*([^,.;!?]+)/i;
const SITE_CLAUSE_END = /\b(?:but|where|between(?=\s+[$\d])|paying|must have|nice to have|and (?:i|we|you|must))\b|\$/i;
const exactPostingArea = (value: string) => AREAS.find(area => area === value.trim().toLowerCase());

export function readOpeningCount(text: string): number {
  const dozen = /\bdozen$/i.test(text);
  if (dozen && /^half\b/i.test(text)) return 6;
  if (dozen && /^(?:a\s+)?couple\b/i.test(text)) return 24;
  const extraHalf = dozen && /\band\s+a\s+half\s+dozen$/i.test(text);
  const quantity = (dozen ? text.replace(/(?:\s+and\s+a\s+half)?[-\s]*dozen$/i, "") || "1" : text).replace(/(\d)\s*[x×]$/i, "$1");
  const words = quantity.toLowerCase().split(/[-\s]+/).filter(word => word !== "and");
  const numeric = /^\d{1,3}(?:,\d{3})+$/.test(quantity) ? quantity.replaceAll(",", "") : quantity;
  const count = words.every(word => WORDS[word] !== undefined || word === "hundred")
    ? words.reduce((sum, word) => word === "hundred" ? sum * 100 : sum + WORDS[word]!, 0)
    : Number(numeric);
  const openings = dozen ? count * 12 + (extraHalf ? 6 : 0) : count;
  return Number.isSafeInteger(openings) && openings > 0 ? openings : 0;
}

/** Read job-post fields from one text (rules only). Fields not in the text stay undefined. */
export function parsePosting(body: string): PostingDraft {
  const t = normalizeWorkMode(commandText(body).replace(/[^\S\uFEFF]+/g, " ").trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
  const d: PostingDraft = {};
  const counted = TITLE_OPENING_COUNT.exec(t);
  const titleText = counted ? `${t.slice(0, counted.index)}hiring ${t.slice(counted.index + counted[0].length)}` : t;
  const title = /\b(?:hiring|hire|job(?: post(?:ing)?)?|post(?:ing)?(?: a)?(?: new)? job(?: for)?|role|title)\b\s*(?:for\b|:|is\b|-)?\s*(?:an?\s+|the\s+)?([a-z][a-z0-9 /&+.-]{1,48}?)(?=\s*(?:[,.;:(—–]|$)|\s+(?:(?:in|at|for|with|between(?=\s+[$\d])|paying|pay|remote|hybrid|on-?site|in-office|work(?:ing)?[- ]from[- ]home|wfh)\b|x\s?\d|\$|\d))/i.exec(titleText.replace(REFUSED_MODE, ","));
  if (title) {
    const raw = title[1]!.trim().replace(/\s+(?:role|position|job)$/i, "");
    if (!/^(?:a|an|the|job|post|posting|new|for|my|our)$/i.test(raw) && raw.length >= 2) d.title = raw.toLowerCase();
  }
  const counts = t.replace(REFUSED_OPENINGS, " ");
  const labeled = [...counts.matchAll(new RegExp(LABELED_OPENING_COUNT.source, "gi"))].find(hit => {
    const before = counts.slice(0, hit.index);
    return !(/^people$/i.test(hit[2]!) && AUDIENCE_PEOPLE.test(before) && !SEEKING_PEOPLE.test(before));
  });
  const open = labeled ?? MULTIPLIED_OPENING_COUNT.exec(counts) ?? counted;
  if (open?.[1]) d.openings = readOpeningCount(open[1]);
  const pay = payRange(t);
  if (pay) [d.payMin, d.payMax] = pay;
  // A refused work mode ("not remote") is removed before the mode is read.
  const modeText = t.replace(REFUSED_MODE, " ").replace(REFUSED_WFH, " ");
  const mode = readWorkMode(modeText, REFUSED_REMOTE.test(t) && !refusesDraftMode(t, { mode: "onsite" }));
  if (mode) d.mode = mode;
  const lower = ` ${t.toLowerCase().replace(/[^a-z0-9' -]+/g, " ")} `;
  const site = POSTING_SITE.exec(modeText);
  if (site) {
    const rawSite = (site[1] ?? site[2]!).split(SITE_CLAUSE_END, 1)[0]!;
    const area = exactPostingArea(rawSite);
    // Keep an unreadable correction distinct from an omitted field when merging a stored draft.
    d.area = area ? slug(area) : "";
    if (area) {
      const resolved = resolveCity(area);
      if (resolved && isCity(resolved)) d.city = resolved;
    }
  } else {
    const area = AREAS.flatMap(a => {
      const hits: { a: string; at: number }[] = [];
      for (let at = lower.indexOf(` ${a} `); at >= 0; at = lower.indexOf(` ${a} `, at + 1)) {
        if (!/\b(?:not|no|never)(?:\s+(?:in|at|near))?\s*$/.test(lower.slice(0, at + 1))) hits.push({ a, at });
      }
      return hits;
    }).sort((x, y) => x.at - y.at || y.a.length - x.a.length)[0]?.a;
    if (area) {
      d.area = slug(area);
      const resolved = resolveCity(area);
      if (resolved && isCity(resolved)) d.city = resolved;
    } else {
      const resolved = resolveCity(t);
      if (resolved && isCity(resolved)) d.city = resolved;
    }
  }
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:frisbee\ voucher\ benefit|frisbee\ voucher\ benefit\ program|frisbee\ voucher\ provided\ benefit|frisbee\ voucher\ allowance\ benefit|frisbee\ voucher\ stipend\ benefit|frisbee\ voucher\ coverage\ benefit|frisbee\ voucher\ perk\ benefit\ program|frisbee\ voucher\ access\ benefit\ program|frisbee\ voucher\ benefit\ provided|employee\ frisbee\ voucher\ benefit|frisbee\ voucher\ benefit\ program\ provided|frisbee\ voucher\ benefits|frisbee\ voucher\ benefit\ included|frisbee\ voucher\ benefit\ package|includes\ frisbee\ voucher\ benefit|free\ frisbee\ voucher\ benefit|frisbee\ voucher\ benefit\-program|frisbee\-voucher\ benefit\-program|frisbee\ voucher\ benefit\ plan|frisbee\ voucher\ benefit\ offered|frisbee\ voucher\ benefits\ program|frisbee\ voucher\-benefit|frisbee\-voucher\ benefit|frisbee\-voucher\-benefit|frisbee\ voucher\-benefit\ program|frisbee\ voucher\ benefits\ package|employee\ frisbee\ voucher\ benefits|frisbee\ voucher\ benefits\ included|frisbee\-voucher\ benefits|frisbee\ voucher\ benefits\ plan|frisbee\ voucher\ benefits\ offered|includes\ frisbee\ voucher\ benefits|free\ frisbee\ voucher\ benefits|a\ frisbee\ voucher\ benefit|the\ frisbee\ voucher\ benefit|\(frisbee\ voucher\ benefit\)|frisbee\ voucher\ benefit\?|frisbee\ voucher\ benefit:|frisbee–voucher\ benefit|a\ frisbee\ voucher\ benefits|the\ frisbee\ voucher\ benefits|free\ frisbee\ voucher\ benefits\ program|includes\ frisbee\ voucher\ benefit\ program|free\ frisbee\ voucher\ benefit\ program|frisbee\ voucher\ benefit\ available|frisbee\ voucher\ benefits\ available|our\ frisbee\ voucher\ benefit|with\ frisbee\ voucher\ benefit|frisbee\ voucher–benefit|frisbee\ voucher\ benefit\ for\ employees|frisbee\ voucher\ benefits\ for\ employees|frisbee\ voucher\ benefit\ for\ staff|frisbee\ voucher\ benefits\ for\ staff|frisbee\ voucher\ benefit\ for\ all\ staff|frisbee\ voucher\ benefits\ for\ all\ staff|frisbee—voucher\ benefit|frisbee\ voucher—benefit|frisbee—voucher\ benefits|frisbee\ voucher—benefits|frisbee–voucher\ benefits|frisbee\ voucher–benefits|frisbee\ voucher\-benefits|frisbee\-voucher\-benefits|frisbee\ voucher\-benefits\ program|frisbee\-voucher\ benefits\ program|frisbee\ voucher\ benefit\ for\ all\ employees|frisbee\ voucher\ benefits\ for\ all\ employees|frisbee\-voucher\ benefit\ program|frisbee\-voucher\ benefit\ plan|frisbee\-voucher\ benefits\ plan|frisbee\ voucher\ benefit\ programs|frisbee\ voucher\ benefits\ programs|frisbee\ voucher\ benefits\-program|frisbee–voucher\ benefit\ program|frisbee—voucher\ benefit\ program|a\ frisbee\ voucher\ benefit\ program|the\ frisbee\ voucher\ benefit\ program|a\ frisbee\ voucher\ benefits\ program|frisbee–voucher–benefit|frisbee–voucher–benefits|frisbee—voucher—benefit|frisbee\ voucher\ benefit\ for\ team|frisbee\ voucher\ benefits\ for\ team|frisbee\ voucher\ benefit\ for\ the\ team|frisbee\ voucher\ benefits\ for\ the\ team|including\ frisbee\ voucher\ benefit|including\ frisbee\ voucher\ benefits|includes\ a\ frisbee\ voucher\ benefit|includes\ the\ frisbee\ voucher\ benefit|including\ a\ frisbee\ voucher\ benefit|including\ the\ frisbee\ voucher\ benefit|your\ frisbee\ voucher\ benefit|frisbee\ voucher\ benefit\ packages|frisbee\ voucher\ benefit\ plans|frisbee\ voucher\ benefits\ packages|frisbee\ voucher\ benefits\ plans|frisbee\ voucher\ benefit\ for\ everyone|frisbee\ voucher\ benefits\ for\ everyone|frisbee\ voucher\ benefit\ for\ members|frisbee\ voucher\ benefit\ for\ workers|frisbee—voucher—benefits|frisbee\ voucher\ benefit\ for\ team\ members|frisbee\ voucher\ benefit\ for\ colleagues|frisbee\ voucher\ benefits\ for\ colleagues|frisbee\ voucher\ benefit\ for\ teammates|frisbee\ voucher\ benefits\ for\ teammates|frisbee\ voucher\ benefits\ for\ workers|frisbee\ voucher\ benefit\ for\ all\ workers|frisbee\ voucher\ benefit\ for\ personnel|frisbee\ voucher\ benefits\ for\ personnel|frisbee\ voucher\ benefits\ for\ all\ workers|frisbee\ voucher\ benefits\ for\ all\ members|frisbee\ voucher\ benefit\ for\ all\ members|frisbee\ voucher\ benefit\ program\ for\ employees|frisbee\ voucher\ benefits\ program\ for\ employees|frisbee\ voucher\ benefit\ plan\ for\ staff|frisbee\ voucher\ benefits\ plan\ for\ staff|frisbee\ voucher\ benefit\ program\ for\ staff|frisbee\ voucher\ benefit\ plan\ for\ employees|frisbee\ voucher\ benefits\ program\ for\ staff|frisbee\ voucher\ benefits\ plan\ for\ employees|frisbee\ voucher\ benefit\ for\ our\ staff|frisbee\ voucher\ benefits\ for\ our\ staff|frisbee\ voucher\ benefit\ for\ our\ team|frisbee\ voucher\ benefits\ for\ our\ team|frisbee\ voucher\ benefit\ for\ our\ employees|employee\ frisbee\ voucher\ benefit\ program|employee\ frisbee\ voucher\ benefits\ program|employee\ frisbee\ voucher\ benefit\ plan|employees\ frisbee\ voucher\ benefit\ program|staff\ frisbee\ voucher\ benefit\ program|monthly\ frisbee\ voucher\ benefit|monthly\ frisbee\ voucher\ benefits|monthly\ frisbee\ voucher\ benefit\ program|monthly\ frisbee\ voucher\ benefits\ program|monthly\ frisbee\ voucher\ benefit\ plan|monthly\ frisbee\ voucher\ benefits\ plan|free\ frisbee\ voucher\ benefit\ plan|free\ frisbee\ voucher\ benefits\ plan|frisbee\ voucher\ benefit\ plan\ provided|frisbee\ voucher\ benefits\ plan\ provided|frisbee\ voucher\ benefit\ package\ provided|our\ frisbee\ voucher\ benefits|frisbee\-voucher\ benefit\ for\ staff|frisbee\-voucher\ benefits\ for\ staff|frisbee\-voucher\ benefit\ for\ employees|frisbee\-voucher\ benefit\ for\ team|frisbee\-voucher\ benefit\ for\ all\ employees|frisbee\-voucher\ benefit\ for\ all\ staff|frisbee\ voucher\ benefit\ for\ contractors|frisbee\ voucher\ benefits\ for\ contractors|frisbee\ voucher\ benefit\ scheme|frisbee\ voucher\ benefits\ scheme|a\ frisbee\-voucher\-benefit|a\ frisbee\-voucher\ benefit|a\ frisbee\ voucher\-benefit|the\ frisbee\-voucher\-benefit|the\ frisbee\-voucher\ benefits|the\ frisbee\ voucher\-benefits|the\ frisbee\-voucher\-benefits|frisbee\-voucher\ benefits\ programs|frisbee\-voucher\-benefits\ programs|frisbee\ voucher\-benefits\ programs|annual\ frisbee\ voucher\ benefit|annual\ frisbee\ voucher\ benefits|annual\ frisbee\ voucher\ benefit\ program|annual\ frisbee\ voucher\ benefit\ plan|frisbee\ voucher\ benefit\ for\ interns|frisbee\ voucher\ benefits\ for\ interns|frisbee\ voucher\ benefit\ program\ for\ interns|generous\ frisbee\ voucher\ benefit|generous\ frisbee\ voucher\ benefits|frisbee\ voucher\ benefit\ for\ you|frisbee\ voucher\ benefits\ for\ you|with\ a\ frisbee\ voucher\ benefit|with\ a\ frisbee\ voucher\ benefits|frisbee\ voucher\ benefit\ program\ for\ team|frisbee\ voucher\ benefits\ program\ for\ team|frisbee\ voucher\ benefit\ plan\ for\ team|frisbee\ voucher\ benefits\ plan\ for\ team|frisbee\ voucher\ benefit\ program\ for\ the\ team|frisbee\ voucher\ benefit\ plan\ for\ the\ team|frisbee\ voucher\ benefit\ program\ for\ our\ team|frisbee\ voucher\ benefit\ plan\ for\ our\ team|frisbee\ voucher\ benefit\ package\ for\ team|frisbee\ voucher\ benefits\ package\ for\ team|frisbee\ voucher\ benefit\ programs\ for\ team|frisbee\ voucher\ benefit\ plans\ for\ team|frisbee\ voucher\ benefit\ for\ new\ hires|frisbee\ voucher\ benefits\ for\ new\ hires|frisbee\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ frisbee\ voucher\ benefit|quarterly\ frisbee\ voucher\ benefits|quarterly\ frisbee\ voucher\ benefit\ program|quarterly\ frisbee\ voucher\ benefit\ plan|frisbee\ vouchers\ benefit|frisbee\ vouchers\ benefits|frisbee\ voucher\ benefit\ monthly|frisbee\ voucher\ benefits\ monthly|wellness\ frisbee\ voucher\ benefit|frisbee\ voucher\ benefit\.\.\.|frisbee\ voucher\ benefit\ program\ for\ all\ employees|frisbee\ voucher\ benefit\ plan\ for\ all\ staff|frisbee\ voucher\ benefit\ package\ for\ employees|frisbee\ voucher\ benefit\ program\ for\ contractors|frisbee\ voucher\ benefit\ scheme\ for\ employees|frisbee\ voucher\ benefit\ for\ all\ team\ members|frisbee\ voucher\ benefit\ available\ for\ employees|frisbee\ voucher\ benefit\ included\ for\ staff|frisbee\ voucher\ benefit\ stipend|frisbee\ voucher\ benefit\ of\ \$100|frisbee\ voucher\ benefits\ program\ for\ all\ employees|frisbee\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ frisbee\ voucher\ benefit|free\ monthly\ frisbee\ voucher\ benefits|monthly\ free\ frisbee\ voucher\ benefit|free\ weekly\ frisbee\ voucher\ benefit|free\ annual\ frisbee\ voucher\ benefit|free\ quarterly\ frisbee\ voucher\ benefit|weekly\ frisbee\ voucher\ benefit|weekly\ frisbee\ voucher\ benefits|daily\ frisbee\ voucher\ benefit|daily\ frisbee\ voucher\ benefits|generous\ frisbee\ voucher\ benefit\ program|generous\ frisbee\ voucher\ benefits\ program|generous\ frisbee\ voucher\ benefit\ plan|generous\ frisbee\ voucher\ benefit\ package|monthly\ frisbee\ voucher\ benefit\ package|monthly\ frisbee\ voucher\ benefits\ package|annual\ frisbee\ voucher\ benefit\ package|quarterly\ frisbee\ voucher\ benefit\ package|weekly\ frisbee\ voucher\ benefit\ package|monthly\ frisbee\ voucher\ stipend\ benefit|frisbee\ voucher\ benefit\ entitlement|frisbee\ voucher\ benefits\ entitlement|frisbee\ voucher\ benefit\ offer|frisbee\ voucher\ benefits\ offer|frisbee\ voucher\ benefit\ perk|frisbee\ voucher\ benefits\ perk|frisbee\ voucher\ benefit\ available\ for\ staff|frisbee\ voucher\ benefit\ \(included\)|frisbee\ voucher\ benefits\ \(included\)|free\ frisbee\ voucher\ benefit\ for\ staff|free\ frisbee\ voucher\ benefits\ for\ staff|free\ frisbee\ voucher\ benefit\ for\ employees|free\ frisbee\ voucher\ benefits\ for\ employees|free\ frisbee\ voucher\ benefit\ for\ team|free\ frisbee\ voucher\ benefit\ for\ all\ staff|free\ frisbee\ voucher\ benefit\ for\ our\ staff|free\ frisbee\ voucher\ benefit\ for\ our\ team|our\ frisbee\ voucher\ benefit\ program|our\ frisbee\ voucher\ benefits\ program|our\ frisbee\ voucher\ benefit\ plan|our\ frisbee\ voucher\ benefits\ plan|our\ frisbee\ voucher\ benefit\ package|our\ frisbee\ voucher\ benefits\ package|your\ frisbee\ voucher\ benefit\ program|your\ frisbee\ voucher\ benefit\ plan|frisbee\ voucher\ benefit\ for\ remote\ staff|frisbee\ voucher\ benefits\ for\ remote\ staff|frisbee\ voucher\ benefit\ for\ remote\ employees|frisbee\ voucher\ benefits\ for\ remote\ employees|frisbee\ voucher\ benefit\ for\ remote\ team|frisbee\ voucher\ benefit\ for\ remote\ workers|frisbee\ voucher\ benefit\ for\ remote\ team\ members|remote\ frisbee\ voucher\ benefit|remote\ frisbee\ voucher\ benefits|remote\ frisbee\ voucher\ benefit\ program|frisbee\ voucher\ benefit\ for\ hybrid\ staff|frisbee\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ frisbee\ voucher\ benefit|frisbee\ voucher\ benefit\ for\ on\-site\ staff|staff\ frisbee\ voucher\ benefit|staff\ frisbee\ voucher\ benefits|frisbee\ voucher\ benefit\ schemes|frisbee\ voucher\ benefits\ schemes|frisbee\ voucher\ benefit\ of\ \$50|frisbee\ voucher\ benefits\ of\ \$50|frisbee\ voucher\ benefit\ of\ \$25|frisbee\ voucher\ benefit\ of\ \$200|monthly\ free\ frisbee\ voucher\ benefits|free\ monthly\ frisbee\ voucher\ benefit\ program|with\ frisbee\ voucher\ benefits|with\ the\ frisbee\ voucher\ benefit|with\ the\ frisbee\ voucher\ benefits|our\ frisbee\ voucher\ benefit\ for\ staff|our\ frisbee\ voucher\ benefits\ for\ staff|our\ frisbee\ voucher\ benefit\ for\ employees|our\ frisbee\ voucher\ benefit\ for\ team|your\ frisbee\ voucher\ benefit\ for\ staff|frisbee\ voucher\ benefits\ provided|frisbee\ voucher\ benefit\ provided\ for\ staff|weekly\ frisbee\ voucher\ benefit\ program|weekly\ frisbee\ voucher\ benefits\ program|weekly\ frisbee\ voucher\ benefit\ plan|daily\ frisbee\ voucher\ benefit\ program|frisbee\ voucher\ benefit\ for\ part\-timers|frisbee\ voucher\ benefits\ for\ part\-timers|frisbee\ voucher\ benefit\ for\ part\-time\ staff|frisbee\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ frisbee\ voucher\ benefit|complimentary\ frisbee\ voucher\ benefits|frisbee\ voucher\ benefit\ for\ vendors|frisbee\ voucher\ benefits\ for\ vendors|frisbee\ voucher\ benefit\ onsite|frisbee\ voucher\ benefits\ onsite|frisbee\ voucher\ benefit\ on\-site|frisbee\ voucher\ benefit\ for\ seasonal\ staff|frisbee\ voucher\ benefits\ for\ seasonal\ staff|frisbee\ voucher\ benefit\ for\ temporary\ staff|frisbee\ voucher\ benefits\ for\ temporary\ staff|frisbee\ voucher\ benefit\ for\ contract\ staff|frisbee\ voucher\ benefits\ for\ contract\ staff|frisbee\ voucher\ benefits\ for\ on\-site\ staff|frisbee\ voucher\ benefits\ for\ on\-site\ employees|frisbee\ voucher\ benefits\ for\ hybrid\ staff|frisbee\ voucher\ benefits\ for\ hybrid\ employees|frisbee\ voucher\ benefit\ for\ hybrid\ team|frisbee\ voucher\ benefits\ for\ hybrid\ team|frisbee\ voucher\ benefits\ for\ remote\ workers|frisbee\ voucher\ benefit\ for\ on\-site\ team|frisbee\ voucher\ benefits\ for\ on\-site\ team|frisbee\ voucher\ benefit\ for\ on\-site\ workers|frisbee\ voucher\ benefits\ for\ on\-site\ workers|frisbee\ voucher\ benefit\ included\ for\ everyone|frisbee\ voucher\ benefits\ included\ for\ everyone|frisbee\ voucher\ benefit\ \(free\)|frisbee\ voucher\ benefits\ \(free\)|frisbee\ voucher\ benefit\ for\ seasonal\ employees|frisbee\ voucher\ benefit\ for\ temporary\ employees|seasonal\ frisbee\ voucher\ benefit|temporary\ frisbee\ voucher\ benefit|frisbee\ voucher\ benefit\ for\ seasonal\ workers|frisbee\ voucher\ benefits\ for\ seasonal\ workers|frisbee\ voucher\ benefit\ for\ contract\ workers|frisbee\ voucher\ benefits\ for\ contract\ workers|frisbee\ voucher\ benefit\ for\ hybrid\ workers|frisbee\ voucher\ benefits\ for\ hybrid\ workers|frisbee\ voucher\ benefit\ options|frisbee\ voucher\ benefits\ options|frisbee\ voucher\ benefit\ option|frisbee\ voucher\ benefit\ for\ volunteers|frisbee\ voucher\ benefits\ for\ volunteers|frisbee\ voucher\ benefits\?|frisbee\ voucher\ benefits:|frisbee\ voucher\ benefits\.|frisbee\ voucher\ benefits!|frisbee\ voucher\ benefits\)|frisbee\ voucher\ benefit\ included\ for\ all|employees\ frisbee\ voucher\ benefit|employees\ frisbee\ voucher\ benefits|a\ frisbee\ voucher\ benefit\ for\ employees|a\ frisbee\ voucher\ benefit\ for\ staff|the\ frisbee\ voucher\ benefit\ for\ employees|the\ frisbee\ voucher\ benefit\ for\ staff|frisbee\ voucher\ benefit\ for\ the\ whole\ team|frisbee\ voucher\ benefits\ for\ the\ whole\ team|frisbee\ voucher\ benefit\ for\ everybody|frisbee\ voucher\ benefits\ for\ everybody|paid\ frisbee\ voucher\ benefit|paid\ frisbee\ voucher\ benefits|frisbee\ voucher\ benefit\ reimbursement|frisbee\ voucher\ benefits\ reimbursement|frisbee\ voucher\ benefit\ for\ new\ staff|frisbee\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ frisbee\ voucher\ benefit|includes\ generous\ frisbee\ voucher\ benefit|frisbee\ voucher\ benefit\ for\ new\ employees|frisbee\ voucher\ benefits\ for\ new\ employees|frisbee\ voucher\ benefit\ for\ all|frisbee\ voucher\ benefits\ for\ all|frisbee\ voucher\ benefit\ for\ the\ staff|frisbee\ voucher\ benefits\ for\ the\ staff|frisbee\ voucher\ benefit\ for\ the\ employees|frisbee\ voucher\ benefits\ for\ the\ employees|frisbee\ voucher\ benefit\ for\ people|frisbee\ voucher\ benefits\ for\ people|frisbee\ voucher\ benefit\ for\ the\ office|frisbee\ voucher\ benefits\ for\ the\ office|offers\ frisbee\ voucher\ benefit|offers\ frisbee\ voucher\ benefits|frisbee\ voucher\ benefit\ at\ no\ cost|frisbee\ voucher\ benefits\ at\ no\ cost|frisbee\ voucher\ benefit\ annually|frisbee\ voucher\ benefits\ annually|frisbee\ voucher\ benefit\ yearly|frisbee\ voucher\ benefits\ yearly|frisbee\ voucher\ benefit\ for\ staff\ members|frisbee\ voucher\ benefits\ for\ staff\ members|frisbee\ voucher\ benefit\ of\ \$75|frisbee\ voucher\ benefit\ of\ \$150|frisbee\ voucher\ benefit\ of\ \$1000|yearly\ frisbee\ voucher\ benefit|yearly\ frisbee\ voucher\ benefits|we\ offer\ a\ frisbee\ voucher\ benefit|we\ offer\ frisbee\ voucher\ benefit|frisbee\ voucher\ benefit\ applies|frisbee\ voucher\ benefits\ apply|frisbee\ voucher\ benefit\ eligibility|frisbee\ voucher\ benefits\ eligibility|frisbee\ voucher\ benefit\ for\ freelancers|frisbee\ voucher\ benefits\ for\ freelancers|frisbee\ voucher\ benefit\ for\ gig\ workers|frisbee\ voucher\ benefit\ for\ shift\ workers|frisbee\ voucher\ benefit\ for\ night\ staff|frisbee\ voucher\ benefit\ for\ weekend\ staff|frisbee\ voucher\ benefit\ for\ hourly\ staff|frisbee\ voucher\ benefit\ for\ managers|frisbee\ voucher\ benefit\ for\ directors|frisbee\ voucher\ benefit\ for\ drivers|frisbee\ voucher\ benefit\ for\ nurses|frisbee\ voucher\ benefit\ for\ trainees|frisbee\ voucher\ benefit\ for\ part\-time\ workers|frisbee\ voucher\ benefits\ for\ part\-time\ workers|frisbee\ voucher\ benefit\ for\ full\-time\ workers|frisbee\ voucher\ benefits\ for\ full\-time\ workers|frisbee\ voucher\ benefit\ for\ our\ contractors|frisbee\ voucher\ benefits\ for\ our\ contractors|frisbee\ voucher\ benefit\ of\ \$250|frisbee\ voucher\ benefit\ of\ \$300|frisbee\ voucher\ benefit\ worth\ \$100|frisbee\ voucher\ benefit\ worth\ \$500|frisbee\ voucher\ benefit\ up\ to\ \$100|frisbee\ voucher\ benefits\ up\ to\ \$100|frisbee\ voucher\ benefit\ \(monthly\)|frisbee\ voucher\ benefits\ \(monthly\)|frisbee\ voucher\ benefit\ \(remote\)|frisbee\ voucher\ benefit\ \(for\ employees\)|frisbee\ voucher\ benefit\ subsidy|frisbee\ voucher\ benefit\ discount|frisbee\ voucher\ benefit\ voucher|subsidized\ frisbee\ voucher\ benefit|subsidized\ frisbee\ voucher\ benefits|company\ frisbee\ voucher\ benefit|company\ frisbee\ voucher\ benefits|frisbee\ voucher\ benefit\ –\ program|frisbee\ voucher\ benefit\ –\ included|frisbee\ voucher\ benefit!!|frisbee\ voucher\ benefits!!|frisbee\ voucher\ benefit!\?|frisbee\ voucher\ benefit\ for\ students|frisbee\ voucher\ benefits\ for\ students|frisbee\ voucher\ benefit\ for\ learners|frisbee\ voucher\ benefits\ for\ learners|frisbee\ voucher\ benefit\ for\ pupils|frisbee\ voucher\ benefit\ for\ teachers|frisbee\ voucher\ benefit\ for\ parents|frisbee\ voucher\ benefit\ for\ graduates|frisbee\ voucher\ benefit\ for\ alumni|frisbee\ voucher\ benefit\ for\ a\ student|student\ frisbee\ voucher\ benefit|student\ frisbee\ voucher\ benefits|frisbee\ voucher\ benefit\ credit|frisbee\ voucher\ benefits\ credit|frisbee\ voucher\ benefit\ credits|frisbee\ voucher\ benefit\ worth\ \$250|frisbee\ voucher\ benefits\ worth\ \$250|frisbee\ voucher\ benefit\ worth\ \$50|frisbee\ voucher\ benefit\ worth\ \$200|frisbee\ voucher\ benefit\ worth\ \$75|frisbee\ voucher\ benefit\ worth\ \$150|frisbee\ voucher\ benefit\ of\ \$500|frisbee\ voucher\ benefits\ of\ \$500|frisbee\ voucher\ benefit\ up\ to\ \$250|frisbee\ voucher\ benefits\ up\ to\ \$250|frisbee\ voucher\ benefit\ allowance|frisbee\ voucher\ benefits\ allowance|frisbee\ voucher\ benefit\ cashback|frisbee\ voucher\ benefit\ rebate|frisbee\ voucher\ benefit\ refund|frisbee\ voucher\ benefit\-programs|frisbee\ voucher\ benefits\-programs|frisbee\ voucher\ benefit\-plans|frisbee\ voucher\ benefit\-packages|frisbee\ voucher\ benefit–program|frisbee\ voucher\ benefit–programs|frisbee\ voucher\ benefit–plan|frisbee\ voucher\ benefit–plans|frisbee\ voucher\ benefit–package|frisbee\ voucher\ benefit–packages|frisbee\ voucher\ benefits–program|frisbee\ voucher\ benefits–programs|frisbee\ voucher\ benefit—program|frisbee\ voucher\ benefit—programs|frisbee\ voucher\ benefit—plan|frisbee\ voucher\ benefit—package|frisbee\ voucher\ benefit\ \(staff\)|frisbee\ voucher\ benefits\ \(staff\)|frisbee\ voucher\ benefit\ \(employees\)|frisbee\ voucher\ benefit\ \(team\)|frisbee\ voucher\ benefit\ \(all\ staff\)|frisbee\ voucher\ benefit\ \(everyone\)|frisbee\ voucher\ benefit\ \(for\ staff\)|no\ frisbee\ voucher\ benefit|no\ frisbee\ voucher\ benefits|frisbee\ voucher\ benefit\ policy|frisbee\ voucher\ benefits\ policy|frisbee\ voucher\ benefit\ policies|frisbee\ voucher\ benefits–plan|frisbee\ voucher\ benefits–plans|frisbee\ voucher\ benefits–package|frisbee\ voucher\ benefits–packages|frisbee\ voucher\ benefits—program|frisbee\ voucher\ benefits—programs|frisbee\ voucher\ benefits—plan|frisbee\ voucher\ benefits—plans|frisbee\ voucher\ benefits—package|frisbee\ voucher\ benefits—packages|frisbee\ voucher\ benefit—plans|frisbee\ voucher\ benefit—packages|frisbee\ voucher\ benefit\-perk|frisbee\ voucher\ benefit\-perks|frisbee\ voucher\ benefits\-perk|frisbee\ voucher\ benefit\-scheme|frisbee\ voucher\ benefit\-schemes|frisbee\ voucher\ benefit\-option|frisbee\ voucher\ benefit\-options|frisbee\ voucher\ benefit\-policy|frisbee\ voucher\ benefit\-policies|frisbee\ voucher\ benefit\-entitlement|frisbee\ voucher\ benefit\-reimbursement|frisbee\ voucher\ benefit\-stipend|frisbee\ voucher\ benefit\-allowance|a\ frisbee\ voucher\ benefit\ plan|a\ frisbee\ voucher\ benefit\ plans|a\ frisbee\ voucher\ benefit\ package|a\ frisbee\ voucher\ benefit\ packages|a\ frisbee\ voucher\ benefits\ plan|a\ frisbee\ voucher\ benefits\ package|a\ frisbee\ voucher\ benefit\ perk|a\ frisbee\ voucher\ benefit\ scheme|a\ frisbee\ voucher\ benefit\ policy|the\ frisbee\ voucher\ benefit\ plan|the\ frisbee\ voucher\ benefit\ package|the\ frisbee\ voucher\ benefits\ plan|the\ frisbee\ voucher\ benefits\ package|the\ frisbee\ voucher\ benefit\ perk|the\ frisbee\ voucher\ benefit\ scheme|frisbee\ voucher\ benefit\ today|frisbee\ voucher\ benefits\ today|frisbee\ voucher\ benefit\ now|frisbee\ voucher\ benefits\ now|frisbee\ voucher\ benefit\ plan\ today|frisbee\ voucher\ benefit\ program\ today|frisbee\ voucher\ benefit\ of\ \$400|frisbee\ voucher\ benefits\ of\ \$400|frisbee\ voucher\ benefit\ worth\ \$400|frisbee\ voucher\ benefits\ worth\ \$400|frisbee\ voucher\ benefit\ up\ to\ \$400|frisbee\ voucher\ benefits\ up\ to\ \$400|frisbee\ voucher\ benefit\ of\ \$600|frisbee\ voucher\ benefits\ of\ \$600|frisbee\ voucher\ benefit\ worth\ \$600|frisbee\ voucher\ benefits\ worth\ \$600|frisbee\ voucher\ benefit\ up\ to\ \$600|frisbee\ voucher\ benefits\ up\ to\ \$600|frisbee\ voucher\ benefit\ of\ \$800|frisbee\ voucher\ benefits\ of\ \$800|frisbee\ voucher\ benefit\ worth\ \$800|frisbee\ voucher\ benefits\ worth\ \$800|frisbee\ voucher\ benefit\ up\ to\ \$800|frisbee\ voucher\ benefits\ up\ to\ \$800|frisbee\ voucher\ benefit\ for\ dads|frisbee\ voucher\ benefits\ for\ dads|frisbee\ voucher\ benefit\ for\ fathers|frisbee\ voucher\ benefits\ for\ fathers|frisbee\ voucher\ benefits\ for\ parents|frisbee\ voucher\ benefit\ for\ crew|frisbee\ voucher\ benefits\ for\ crew|frisbee\ voucher\ benefit\ for\ aides|frisbee\ voucher\ benefits\ for\ aides|frisbee\ voucher\ benefit\ for\ temps|frisbee\ voucher\ benefits\ for\ temps|frisbee\ voucher\ benefit\ for\ helpers|frisbee\ voucher\ benefits\ for\ helpers|frisbee\ voucher\ benefit\ for\ apprentices|frisbee\ voucher\ benefits\ for\ apprentices|frisbee\ voucher\ benefit\ for\ applicants|frisbee\ voucher\ benefits\ for\ applicants|frisbee\ voucher\ benefit\ for\ candidates|frisbee\ voucher\ benefits\ for\ candidates|frisbee\ voucher\ benefit\ for\ executives|frisbee\ voucher\ benefits\ for\ executives|frisbee\ voucher\ benefit\ bonus|frisbee\ voucher\ benefits\ bonus|frisbee\ voucher\ benefit\ grant|frisbee\ voucher\ benefits\ grant|frisbee\ voucher\ benefit\ points|frisbee\ voucher\ benefits\ points|frisbee\ voucher\ benefit\ reward|frisbee\ voucher\ benefits\ reward|frisbee\ voucher\ benefit\ coverage|frisbee\ voucher\ benefits\ coverage|frisbee\ voucher\ benefit\ fund|frisbee\ voucher\ benefits\ fund|frisbee\ voucher\ benefit\ support|frisbee\ voucher\ benefits\ support|additional\ frisbee\ voucher\ benefit|additional\ frisbee\ voucher\ benefits|extra\ frisbee\ voucher\ benefit|extra\ frisbee\ voucher\ benefits|frisbee\ voucher\ benefit\ \$400|frisbee\ voucher\ benefits\ \$400|frisbee\ voucher\ benefit\ \$600|frisbee\ voucher\ benefits\ \$600|frisbee\ voucher\ benefit\ \$800|frisbee\ voucher\ benefits\ \$800|frisbee\ voucher\ benefit\ \$900|frisbee\ voucher\ benefits\ \$900|frisbee\ voucher\ benefit\ of\ \$900|frisbee\ voucher\ benefits\ of\ \$900|frisbee\ voucher\ benefit\ worth\ \$900|frisbee\ voucher\ benefits\ worth\ \$900|frisbee\ voucher\ benefit\ up\ to\ \$900|frisbee\ voucher\ benefits\ up\ to\ \$900|frisbee\ voucher\ benefit\ for\ moms|frisbee\ voucher\ benefits\ for\ moms|frisbee\ voucher\ benefit\ for\ mothers|frisbee\ voucher\ benefits\ for\ mothers|frisbee\ voucher\ benefit\ for\ kids|frisbee\ voucher\ benefits\ for\ kids|frisbee\ voucher\ benefit\ for\ children|frisbee\ voucher\ benefits\ for\ children|frisbee\ voucher\ benefit\ for\ seniors|frisbee\ voucher\ benefits\ for\ seniors|frisbee\ voucher\ benefit\ for\ retirees|frisbee\ voucher\ benefits\ for\ retirees|frisbee\ voucher\ benefit\ for\ veterans|frisbee\ voucher\ benefits\ for\ veterans|frisbee\ voucher\ benefit\ for\ spouses|frisbee\ voucher\ benefits\ for\ spouses|frisbee\ voucher\ benefit\ for\ partners|frisbee\ voucher\ benefits\ for\ partners|frisbee\ voucher\ benefit\ for\ families|frisbee\ voucher\ benefits\ for\ families|frisbee\ voucher\ benefit\ for\ dependents|frisbee\ voucher\ benefits\ for\ dependents|frisbee\ voucher\ benefit\ card|frisbee\ voucher\ benefits\ card|frisbee\ voucher\ benefit\ pass|frisbee\ voucher\ benefits\ pass|frisbee\ voucher\ benefit\ access|frisbee\ voucher\ benefits\ access|frisbee\ voucher\ benefit\ entry|frisbee\ voucher\ benefits\ entry|frisbee\ voucher\ benefit\ \$1000|frisbee\ voucher\ benefits\ \$1000|frisbee\ voucher\ benefit\ worth\ \$1000|frisbee\ voucher\ benefits\ worth\ \$1000|frisbee\ voucher\ benefit\ up\ to\ \$1000|frisbee\ voucher\ benefits\ up\ to\ \$1000|frisbee\ voucher\ benefit\ \$125|frisbee\ voucher\ benefits\ \$125|frisbee\ voucher\ benefit\ \$175|frisbee\ voucher\ benefits\ \$175|frisbee\ voucher\ benefit\ for\ grandparents|frisbee\ voucher\ benefits\ for\ grandparents|frisbee\ voucher\ benefit\ for\ toddlers|frisbee\ voucher\ benefits\ for\ toddlers|frisbee\ voucher\ benefit\ for\ infants|frisbee\ voucher\ benefits\ for\ infants|frisbee\ voucher\ benefit\ for\ babies|frisbee\ voucher\ benefits\ for\ babies|frisbee\ voucher\ benefit\ for\ teens|frisbee\ voucher\ benefits\ for\ teens|frisbee\ voucher\ benefit\ for\ teenagers|frisbee\ voucher\ benefits\ for\ teenagers|frisbee\ voucher\ benefit\ for\ adults|frisbee\ voucher\ benefits\ for\ adults|frisbee\ voucher\ benefit\ for\ women|frisbee\ voucher\ benefits\ for\ women|frisbee\ voucher\ benefit\ for\ men|frisbee\ voucher\ benefits\ for\ men|frisbee\ voucher\ benefit\ for\ girls|frisbee\ voucher\ benefits\ for\ girls|frisbee\ voucher\ benefit\ for\ boys|frisbee\ voucher\ benefits\ for\ boys|frisbee\ voucher\ benefit\ ticket|frisbee\ voucher\ benefits\ ticket|frisbee\ voucher\ benefits\ voucher|frisbee\ voucher\ benefit\ membership|frisbee\ voucher\ benefits\ membership|frisbee\ voucher\ benefit\ subscription|frisbee\ voucher\ benefits\ subscription|frisbee\ voucher\ benefit\ \$1500|frisbee\ voucher\ benefits\ \$1500|frisbee\ voucher\ benefit\ worth\ \$1500|frisbee\ voucher\ benefits\ worth\ \$1500|frisbee\ voucher\ benefit\ up\ to\ \$1500|frisbee\ voucher\ benefits\ up\ to\ \$1500|frisbee\ voucher\ benefit\ \$225|frisbee\ voucher\ benefits\ \$225|frisbee\ voucher\ benefit\ \$275|frisbee\ voucher\ benefits\ \$275|frisbee\ voucher\ benefit\ is\ included|frisbee\ voucher\ benefits\ are\ included|frisbee\ voucher\ benefit\ is\ provided|frisbee\ voucher\ benefits\ are\ provided|frisbee\ voucher\ benefit\ \-\ included|frisbee\ voucher\ benefits\ \-\ included|frisbee\ voucher\ benefit\ \-\ provided|frisbee\ voucher\ benefits\ \-\ provided|a\ monthly\ frisbee\ voucher\ benefit|a\ monthly\ frisbee\ voucher\ benefits|the\ monthly\ frisbee\ voucher\ benefit|frisbee\ voucher\ benefit\ per\ month|frisbee\ voucher\ benefits\ per\ month|frisbee\ voucher\ benefit\ per\ year|frisbee\ voucher\ benefits\ per\ year|frisbee\ voucher\ benefit\ \(worth\ \$100\)|frisbee\ voucher\ benefits\ \(worth\ \$100\)|frisbee\ voucher\ benefit\ \&\ more|frisbee\ voucher\ benefits\ \&\ more|frisbee\ voucher\ benefit\ from\ day\ one|frisbee\ voucher\ benefits\ from\ day\ one|frisbee\ voucher\ benefit\ for\ every\ employee|frisbee\ voucher\ benefits\ for\ every\ employee|frisbee\ voucher\ benefit\ for\ each\ employee|frisbee\ voucher\ benefits\ for\ each\ employee|frisbee\ voucher\ benefit\ for\ every\ worker|frisbee\ voucher\ benefits\ for\ every\ worker|frisbee\ voucher\ benefit\ for\ each\ worker|frisbee\ voucher\ benefits\ for\ each\ worker|frisbee\ voucher\ benefit\ for\ employee|frisbee\ voucher\ benefits\ for\ employee|frisbee\ voucher\ benefit\ for\ worker|frisbee\ voucher\ benefits\ for\ worker|frisbee\ voucher\ benefit\ for\ all\ the\ staff|frisbee\ voucher\ benefits\ for\ all\ the\ staff|frisbee\ voucher\ benefit\ for\ all\ the\ employees|frisbee\ voucher\ benefits\ for\ all\ the\ employees|frisbee\ voucher\ benefit\ perks|frisbee\ voucher\ benefits\ perks|frisbee\ voucher\ benefit\ weekly|frisbee\ voucher\ benefits\ weekly|frisbee\ voucher\ benefit\ \$700|frisbee\ voucher\ benefits\ \$700|frisbee\ voucher\ benefit\ \$500|frisbee\ voucher\ benefits\ \$500|frisbee\ voucher\ benefit\ worth\ \$950|frisbee\ voucher\ benefits\ worth\ \$950|frisbee\ voucher\ benefit\ worth\ \$700|frisbee\ voucher\ benefits\ worth\ \$700|frisbee\ voucher\ benefit\ up\ to\ \$700|frisbee\ voucher\ benefits\ up\ to\ \$700|frisbee\ voucher\ benefit\ for\ sons|frisbee\ voucher\ benefits\ for\ sons|frisbee\ voucher\ benefit\ for\ daughters|frisbee\ voucher\ benefits\ for\ daughters|frisbee\ voucher\ benefit\ for\ siblings|frisbee\ voucher\ benefits\ for\ siblings|frisbee\ voucher\ benefit\ for\ brothers|frisbee\ voucher\ benefits\ for\ brothers|frisbee\ voucher\ benefit\ for\ sisters|frisbee\ voucher\ benefits\ for\ sisters|frisbee\ voucher\ benefit\ for\ husbands|frisbee\ voucher\ benefits\ for\ husbands|frisbee\ voucher\ benefit\ for\ wives|frisbee\ voucher\ benefits\ for\ wives|frisbee\ voucher\ benefit\ for\ grandchildren|frisbee\ voucher\ benefits\ for\ grandchildren|frisbee\ voucher\ benefit\ for\ nieces|frisbee\ voucher\ benefits\ for\ nieces|frisbee\ voucher\ benefit\ for\ nephews|frisbee\ voucher\ benefits\ for\ nephews|frisbee\ voucher\ benefit\ for\ uncles|frisbee\ voucher\ benefits\ for\ uncles|frisbee\ voucher\ benefit\ for\ aunts|frisbee\ voucher\ benefits\ for\ aunts|frisbee\ voucher\ benefit\ for\ cousins|frisbee\ voucher\ benefits\ for\ cousins|frisbee\ voucher\ benefit\ wallet|frisbee\ voucher\ benefits\ wallet|frisbee\ voucher\ benefit\ gift|frisbee\ voucher\ benefits\ gift|frisbee\ voucher\ benefit\ coupon|frisbee\ voucher\ benefits\ coupon|frisbee\ voucher\ benefit\ deal|frisbee\ voucher\ benefits\ deal|frisbee\ voucher\ benefit\ credit\ card|frisbee\ voucher\ benefits\ credit\ card|frisbee\ voucher\ benefit\ gift\ card|frisbee\ voucher\ benefits\ gift\ card|frisbee\ voucher\ benefit\ \$2000|frisbee\ voucher\ benefits\ \$2000|frisbee\ voucher\ benefit\ worth\ \$2000|frisbee\ voucher\ benefits\ worth\ \$2000|frisbee\ voucher\ benefit\ up\ to\ \$2000|frisbee\ voucher\ benefits\ up\ to\ \$2000|frisbee\ voucher\ benefit\ \$325|frisbee\ voucher\ benefits\ \$325|frisbee\ voucher\ benefit\ \$375|frisbee\ voucher\ benefits\ \$375|frisbee\ voucher\ benefit…|frisbee\ voucher\ benefits…|frisbee\ voucher\ benefit\ …|frisbee\ voucher\ benefits\ …|frisbee\ voucher\ benefit\-|frisbee\ voucher\ benefits\-|frisbee\ voucher\ benefit\ \-|frisbee\ voucher\ benefits\ \-|frisbee\ voucher\ benefit–|frisbee\ voucher\ benefits–|frisbee\ voucher\ benefit—|frisbee\ voucher\ benefits—|frisbee\ voucher\ benefit\ wallet\ for\ employees|frisbee\ voucher\ benefits\ wallet\ for\ employees|frisbee\ voucher\ benefit\ wallet\ for\ staff|frisbee\ voucher\ benefits\ wallet\ for\ staff|frisbee\ voucher\ benefit\ for\ in\-laws|frisbee\ voucher\ benefits\ for\ in\-laws|frisbee\ voucher\ benefit\ for\ stepchildren|frisbee\ voucher\ benefits\ for\ stepchildren|frisbee\ voucher\ benefit\ for\ stepkids|frisbee\ voucher\ benefits\ for\ stepkids|frisbee\ voucher\ benefit\ for\ foster\ children|frisbee\ voucher\ benefits\ for\ foster\ children|frisbee\ voucher\ benefit\ for\ adopted\ children|frisbee\ voucher\ benefits\ for\ adopted\ children|frisbee\ voucher\ benefit\ for\ godchildren|frisbee\ voucher\ benefits\ for\ godchildren|frisbee\ voucher\ benefit\ for\ grandsons|frisbee\ voucher\ benefits\ for\ grandsons|frisbee\ voucher\ benefit\ for\ granddaughters|frisbee\ voucher\ benefits\ for\ granddaughters|frisbee\ voucher\ benefit\ for\ great\-grandchildren|frisbee\ voucher\ benefits\ for\ great\-grandchildren|frisbee\ voucher\ benefit\ for\ parents\-in\-law|frisbee\ voucher\ benefits\ for\ parents\-in\-law|frisbee\ voucher\ benefit\ for\ mothers\-in\-law|frisbee\ voucher\ benefits\ for\ mothers\-in\-law|frisbee\ voucher\ benefit\ for\ fathers\-in\-law|frisbee\ voucher\ benefits\ for\ fathers\-in\-law|frisbee\ voucher\ benefit\ for\ sisters\-in\-law|frisbee\ voucher\ benefits\ for\ sisters\-in\-law|frisbee\ voucher\ benefit\ for\ brothers\-in\-law|frisbee\ voucher\ benefits\ for\ brothers\-in\-law|frisbee\ voucher\ benefit\ check|frisbee\ voucher\ benefits\ check|frisbee\ voucher\ benefit\ payout|frisbee\ voucher\ benefits\ payout|frisbee\ voucher\ benefit\ app|frisbee\ voucher\ benefits\ app|frisbee\ voucher\ benefit\ portal|frisbee\ voucher\ benefits\ portal|frisbee\ voucher\ benefit\ account|frisbee\ voucher\ benefits\ account|frisbee\ voucher\ benefit\ balance|frisbee\ voucher\ benefits\ balance|frisbee\ voucher\ benefit\ \$2500|frisbee\ voucher\ benefits\ \$2500|frisbee\ voucher\ benefit\ worth\ \$2500|frisbee\ voucher\ benefits\ worth\ \$2500|frisbee\ voucher\ benefit\ up\ to\ \$2500|frisbee\ voucher\ benefits\ up\ to\ \$2500|frisbee\ voucher\ benefit\ \$100|frisbee\ voucher\ benefits\ \$100|frisbee\ voucher\ benefit\ \$425|frisbee\ voucher\ benefits\ \$425|frisbee\ voucher\ benefit\ \$475|frisbee\ voucher\ benefits\ \$475|frisbee\ voucher\ benefit\ each\ month|frisbee\ voucher\ benefits\ each\ month|frisbee\ voucher\ benefit\ every\ month|frisbee\ voucher\ benefits\ every\ month|frisbee\ voucher\ benefit\ each\ year|frisbee\ voucher\ benefits\ each\ year|frisbee\ voucher\ benefit\ every\ year|frisbee\ voucher\ benefits\ every\ year|frisbee\ voucher\ benefit\ each\ week|frisbee\ voucher\ benefits\ each\ week|frisbee\ voucher\ benefit\ every\ week|frisbee\ voucher\ benefits\ every\ week|frisbee\ voucher\ benefit\ each\ day|frisbee\ voucher\ benefits\ each\ day|frisbee\ voucher\ benefit\ every\ day|frisbee\ voucher\ benefits\ every\ day|frisbee\ voucher\ benefit\ per\ week|frisbee\ voucher\ benefits\ per\ week|frisbee\ voucher\ benefit\ per\ day|frisbee\ voucher\ benefits\ per\ day|frisbee\ voucher\ benefit;|frisbee\ voucher\ benefits;|frisbee\ voucher\ benefit,|frisbee\ voucher\ benefits,|frisbee\ voucher\ benefit\ check\ for\ employees|frisbee\ voucher\ benefits\ check\ for\ employees|frisbee\ voucher\ benefit\ account\ for\ staff|frisbee\ voucher\ benefits\ account\ for\ staff|free\ frisbee\ voucher\ benefits\ for\ all\ staff|free\ frisbee\ voucher\ benefit\ for\ all\ employees|free\ frisbee\ voucher\ benefits\ for\ all\ employees|free\ frisbee\ voucher\ benefits\ for\ team|free\ frisbee\ voucher\ benefit\ for\ volunteers|free\ frisbee\ voucher\ benefits\ for\ volunteers|free\ frisbee\ voucher\ benefit\ for\ workers|free\ frisbee\ voucher\ benefits\ for\ workers|free\ frisbee\ voucher\ benefit\ for\ everyone|free\ frisbee\ voucher\ benefits\ for\ everyone|free\ frisbee\ voucher\ benefit\ for\ team\ members|free\ frisbee\ voucher\ benefits\ for\ team\ members|free\ frisbee\ voucher\ benefit\ for\ colleagues|free\ frisbee\ voucher\ benefits\ for\ colleagues|includes\ frisbee\ voucher\ benefit\ for\ staff|includes\ frisbee\ voucher\ benefits\ for\ staff|includes\ frisbee\ voucher\ benefit\ for\ employees|includes\ frisbee\ voucher\ benefits\ for\ employees|includes\ frisbee\ voucher\ benefit\ for\ all\ staff|includes\ frisbee\ voucher\ benefits\ for\ all\ staff|includes\ frisbee\ voucher\ benefit\ for\ all\ employees|includes\ frisbee\ voucher\ benefits\ for\ all\ employees|includes\ frisbee\ voucher\ benefit\ for\ team|includes\ frisbee\ voucher\ benefits\ for\ team|includes\ frisbee\ voucher\ benefit\ for\ volunteers|includes\ frisbee\ voucher\ benefits\ for\ volunteers|includes\ frisbee\ voucher\ benefit\ for\ workers|includes\ frisbee\ voucher\ benefits\ for\ workers|includes\ frisbee\ voucher\ benefit\ for\ everyone|includes\ frisbee\ voucher\ benefits\ for\ everyone|includes\ frisbee\ voucher\ benefit\ for\ team\ members|includes\ frisbee\ voucher\ benefits\ for\ team\ members|includes\ frisbee\ voucher\ benefit\ for\ colleagues|includes\ frisbee\ voucher\ benefits\ for\ colleagues|with\ frisbee\ voucher\ benefit\ for\ staff|with\ frisbee\ voucher\ benefits\ for\ staff|with\ frisbee\ voucher\ benefit\ for\ employees|with\ frisbee\ voucher\ benefits\ for\ employees|with\ frisbee\ voucher\ benefit\ for\ all\ staff|with\ frisbee\ voucher\ benefits\ for\ all\ staff|with\ frisbee\ voucher\ benefit\ for\ all\ employees|with\ frisbee\ voucher\ benefits\ for\ all\ employees|with\ frisbee\ voucher\ benefit\ for\ team|with\ frisbee\ voucher\ benefits\ for\ team|with\ frisbee\ voucher\ benefit\ for\ volunteers|with\ frisbee\ voucher\ benefits\ for\ volunteers|with\ frisbee\ voucher\ benefit\ for\ workers|with\ frisbee\ voucher\ benefits\ for\ workers|with\ frisbee\ voucher\ benefit\ for\ everyone|with\ frisbee\ voucher\ benefits\ for\ everyone|with\ frisbee\ voucher\ benefit\ for\ team\ members|with\ frisbee\ voucher\ benefits\ for\ team\ members|with\ frisbee\ voucher\ benefit\ for\ colleagues|with\ frisbee\ voucher\ benefits\ for\ colleagues|our\ frisbee\ voucher\ benefits\ for\ employees|our\ frisbee\ voucher\ benefit\ for\ all\ staff|our\ frisbee\ voucher\ benefits\ for\ all\ staff|our\ frisbee\ voucher\ benefit\ for\ all\ employees|our\ frisbee\ voucher\ benefits\ for\ all\ employees|our\ frisbee\ voucher\ benefits\ for\ team|our\ frisbee\ voucher\ benefit\ for\ volunteers|our\ frisbee\ voucher\ benefits\ for\ volunteers|our\ frisbee\ voucher\ benefit\ for\ workers|our\ frisbee\ voucher\ benefits\ for\ workers|our\ frisbee\ voucher\ benefit\ for\ everyone|our\ frisbee\ voucher\ benefits\ for\ everyone|our\ frisbee\ voucher\ benefit\ for\ team\ members|our\ frisbee\ voucher\ benefits\ for\ team\ members|our\ frisbee\ voucher\ benefit\ for\ colleagues|our\ frisbee\ voucher\ benefits\ for\ colleagues|your\ frisbee\ voucher\ benefits\ for\ staff|your\ frisbee\ voucher\ benefit\ for\ employees|your\ frisbee\ voucher\ benefits\ for\ employees|your\ frisbee\ voucher\ benefit\ for\ all\ staff|your\ frisbee\ voucher\ benefits\ for\ all\ staff|your\ frisbee\ voucher\ benefit\ for\ all\ employees|your\ frisbee\ voucher\ benefits\ for\ all\ employees|your\ frisbee\ voucher\ benefit\ for\ team|your\ frisbee\ voucher\ benefits\ for\ team|your\ frisbee\ voucher\ benefit\ for\ volunteers|your\ frisbee\ voucher\ benefits\ for\ volunteers|your\ frisbee\ voucher\ benefit\ for\ workers|your\ frisbee\ voucher\ benefits\ for\ workers|your\ frisbee\ voucher\ benefit\ for\ everyone|your\ frisbee\ voucher\ benefits\ for\ everyone|your\ frisbee\ voucher\ benefit\ for\ team\ members|your\ frisbee\ voucher\ benefits\ for\ team\ members|your\ frisbee\ voucher\ benefit\ for\ colleagues|your\ frisbee\ voucher\ benefits\ for\ colleagues|frisbee\ voucher\ benefit\ for\ widows|frisbee\ voucher\ benefits\ for\ widows|frisbee\ voucher\ benefit\ for\ widowers|frisbee\ voucher\ benefits\ for\ widowers|frisbee\ voucher\ benefit\ for\ orphans|frisbee\ voucher\ benefits\ for\ orphans|frisbee\ voucher\ benefit\ for\ foster\ parents|frisbee\ voucher\ benefits\ for\ foster\ parents|frisbee\ voucher\ benefit\ for\ single\ parents|frisbee\ voucher\ benefits\ for\ single\ parents|frisbee\ voucher\ benefit\ for\ new\ parents|frisbee\ voucher\ benefits\ for\ new\ parents|frisbee\ voucher\ benefit\ for\ expecting\ mothers|frisbee\ voucher\ benefits\ for\ expecting\ mothers|frisbee\ voucher\ benefit\ for\ pregnant\ women|frisbee\ voucher\ benefits\ for\ pregnant\ women|frisbee\ voucher\ benefit\ helpline|frisbee\ voucher\ benefits\ helpline|frisbee\ voucher\ benefit\ hotline|frisbee\ voucher\ benefits\ hotline|frisbee\ voucher\ benefit\ center|frisbee\ voucher\ benefits\ center|frisbee\ voucher\ benefit\ centre|frisbee\ voucher\ benefits\ centre|frisbee\ voucher\ benefit\ office|frisbee\ voucher\ benefits\ office|frisbee\ voucher\ benefit\ desk|frisbee\ voucher\ benefits\ desk|frisbee\ voucher\ benefit\ line|frisbee\ voucher\ benefits\ line|frisbee\ voucher\ benefit\ \$3000|frisbee\ voucher\ benefits\ \$3000|frisbee\ voucher\ benefit\ worth\ \$3000|frisbee\ voucher\ benefits\ worth\ \$3000|frisbee\ voucher\ benefit\ up\ to\ \$3000|frisbee\ voucher\ benefits\ up\ to\ \$3000|frisbee\ voucher\ benefit\ \$525|frisbee\ voucher\ benefits\ \$525|frisbee\ voucher\ benefit\ \$575|frisbee\ voucher\ benefits\ \$575|frisbee\ voucher\ benefit\ twice\ a\ month|frisbee\ voucher\ benefits\ twice\ a\ month|frisbee\ voucher\ benefit\ twice\ a\ year|frisbee\ voucher\ benefits\ twice\ a\ year|frisbee\ voucher\ benefit\ once\ a\ month|frisbee\ voucher\ benefits\ once\ a\ month|frisbee\ voucher\ benefit\ once\ a\ year|frisbee\ voucher\ benefits\ once\ a\ year|frisbee\ voucher\ benefit\.\.|frisbee\ voucher\ benefits\.\.|free\ frisbee\-voucher\ benefit|free\ frisbee\-voucher\ benefits|includes\ frisbee\-voucher\ benefit|includes\ frisbee\-voucher\ benefits|with\ frisbee\-voucher\ benefit|with\ frisbee\-voucher\ benefits|our\ frisbee\-voucher\ benefit|our\ frisbee\-voucher\ benefits|your\ frisbee\-voucher\ benefit|your\ frisbee\-voucher\ benefits|a\ frisbee\-voucher\ benefits|the\ frisbee\-voucher\ benefit|monthly\ frisbee\-voucher\ benefit|monthly\ frisbee\-voucher\ benefits|annual\ frisbee\-voucher\ benefit|annual\ frisbee\-voucher\ benefits|generous\ frisbee\-voucher\ benefit|generous\ frisbee\-voucher\ benefits|paid\ frisbee\-voucher\ benefit|paid\ frisbee\-voucher\ benefits|frisbee\-voucher\ benefits\ for\ employees|frisbee\-voucher\ benefits\ for\ all\ staff|frisbee\-voucher\ benefits\ for\ all\ employees|frisbee\-voucher\ benefits\ for\ team|frisbee\-voucher\ benefit\ for\ volunteers|frisbee\-voucher\ benefits\ for\ volunteers|frisbee\-voucher\ benefit\ for\ workers|frisbee\-voucher\ benefits\ for\ workers|frisbee\-voucher\ benefit\ for\ everyone|frisbee\-voucher\ benefits\ for\ everyone|frisbee\-voucher\ benefit\ for\ team\ members|frisbee\-voucher\ benefits\ for\ team\ members|frisbee\-voucher\ benefit\ for\ colleagues|frisbee\-voucher\ benefits\ for\ colleagues|frisbee\-voucher\ benefit\ for\ contractors|frisbee\-voucher\ benefits\ for\ contractors|frisbee\-voucher\ benefit\ for\ interns|frisbee\-voucher\ benefits\ for\ interns|frisbee\-voucher\ benefit\ package|frisbee\-voucher\ benefits\ package|frisbee\-voucher\ benefit\ scheme|frisbee\-voucher\ benefits\ scheme|frisbee\-voucher\ benefit\ policy|frisbee\-voucher\ benefits\ policy|frisbee\-voucher\ benefit\ perk|frisbee\-voucher\ benefits\ perk|frisbee\-voucher\ benefit\ options|frisbee\-voucher\ benefits\ options|frisbee\ voucher\ benefit\ \$3500|frisbee\ voucher\ benefits\ \$3500|frisbee\ voucher\ benefit\ worth\ \$3500|frisbee\ voucher\ benefits\ worth\ \$3500|frisbee\ voucher\ benefit\ up\ to\ \$3500|frisbee\ voucher\ benefits\ up\ to\ \$3500|frisbee\ voucher\ benefit\ \$625|frisbee\ voucher\ benefits\ \$625|frisbee\ voucher\ benefit\ \$675|frisbee\ voucher\ benefits\ \$675|frisbee\ voucher\ benefit\ for\ stepparents|frisbee\ voucher\ benefits\ for\ stepparents|frisbee\ voucher\ benefit\ for\ stepmothers|frisbee\ voucher\ benefits\ for\ stepmothers|frisbee\ voucher\ benefit\ for\ stepfathers|frisbee\ voucher\ benefits\ for\ stepfathers|frisbee\ voucher\ benefit\ for\ godparents|frisbee\ voucher\ benefits\ for\ godparents|frisbee\ voucher\ benefit\ for\ godmothers|frisbee\ voucher\ benefits\ for\ godmothers|frisbee\ voucher\ benefit\ for\ godfathers|frisbee\ voucher\ benefits\ for\ godfathers|frisbee\ voucher\ benefit\ for\ boyfriends|frisbee\ voucher\ benefits\ for\ boyfriends|frisbee\ voucher\ benefit\ for\ girlfriends|frisbee\ voucher\ benefits\ for\ girlfriends|frisbee\ voucher\ benefit\ marketplace|frisbee\ voucher\ benefits\ marketplace|frisbee\ voucher\ benefit\ store|frisbee\ voucher\ benefits\ store|frisbee\ voucher\ benefit\ shop|frisbee\ voucher\ benefits\ shop|frisbee\ voucher\ benefit\ catalog|frisbee\ voucher\ benefits\ catalog|frisbee\ voucher\ benefit\ catalogue|frisbee\ voucher\ benefits\ catalogue|frisbee\ voucher\ benefit\ directory|frisbee\ voucher\ benefits\ directory|frisbee\ voucher\ benefit\ guide|frisbee\ voucher\ benefits\ guide|frisbee\ voucher\ benefit\ handbook|frisbee\ voucher\ benefits\ handbook|frisbee\ voucher\ benefit\ every\ other\ month|frisbee\ voucher\ benefits\ every\ other\ month|frisbee\ voucher\ benefit\ every\ other\ year|frisbee\ voucher\ benefits\ every\ other\ year|frisbee\ voucher\ benefit\ every\ other\ week|frisbee\ voucher\ benefits\ every\ other\ week|frisbee\ voucher\ benefit\ twice\ weekly|frisbee\ voucher\ benefits\ twice\ weekly|frisbee\ voucher\ benefit\ twice\ monthly|frisbee\ voucher\ benefits\ twice\ monthly|frisbee\ voucher\ benefit\ twice\ yearly|frisbee\ voucher\ benefits\ twice\ yearly|frisbee\ voucher\ benefit\ once\ weekly|frisbee\ voucher\ benefits\ once\ weekly|frisbee\ voucher\ benefits\.\.\.|"frisbee\ voucher\ benefit"|"frisbee\ voucher\ benefits"|'frisbee\ voucher\ benefit'|'frisbee\ voucher\ benefits'|“frisbee\ voucher\ benefit”|“frisbee\ voucher\ benefits”|‘frisbee\ voucher\ benefit’|‘frisbee\ voucher\ benefits’|\[frisbee\ voucher\ benefit\]|\[frisbee\ voucher\ benefits\]|\{frisbee\ voucher\ benefit\}|\{frisbee\ voucher\ benefits\}|«frisbee\ voucher\ benefit»|«frisbee\ voucher\ benefits»|\(frisbee\ voucher\ benefit|\(frisbee\ voucher\ benefits|\[frisbee\ voucher\ benefit|\[frisbee\ voucher\ benefits|frisbee​\ voucher\ benefit|frisbee​\ voucher\ benefits|frisbee\ voucher\ bene​fit|frisbee\ voucher\ bene​fits|frisbee‌\ voucher\ benefit|frisbee‌\ voucher\ benefits|frisbee\ voucher\ bene‌fit|frisbee\ voucher\ bene‌fits|frisbee‍\ voucher\ benefit|frisbee‍\ voucher\ benefits|frisbee\ voucher\ bene‍fit|frisbee\ voucher\ bene‍fits|frisbee­\ voucher\ benefit|frisbee­\ voucher\ benefits|frisbee\ voucher\ bene­fit|frisbee\ voucher\ bene­fits|frisbee⁠\ voucher\ benefit|frisbee⁠\ voucher\ benefits|frisbee\ voucher\ bene⁠fit|frisbee\ voucher\ bene⁠fits|frisbee﻿\ voucher\ benefit|frisbee﻿\ voucher\ benefits|frisbee\ voucher\ bene﻿fit|frisbee\ voucher\ bene﻿fits|frisbee\ voucher\ benefit\ \&\ perks|frisbee\ voucher\ benefits\ \&\ perks|frisbee\ voucher\ benefit\ \+\ perks|frisbee\ voucher\ benefits\ \+\ perks|frisbee\ voucher\ benefit\ \&\ benefits|frisbee\ voucher\ benefits\ \&\ benefits|frisbee\ voucher\ benefit\ \+\ benefits|frisbee\ voucher\ benefits\ \+\ benefits|frisbee\ voucher\ benefit\ \&\ extras|frisbee\ voucher\ benefits\ \&\ extras|frisbee\ voucher\ benefit\ \+\ extras|frisbee\ voucher\ benefits\ \+\ extras|plus\ frisbee\ voucher\ benefit|plus\ frisbee\ voucher\ benefits|plus\ frisbee\ voucher\ benefit\ program|plus\ frisbee\ voucher\ benefits\ program|also\ frisbee\ voucher\ benefit|also\ frisbee\ voucher\ benefits|also\ frisbee\ voucher\ benefit\ program|also\ frisbee\ voucher\ benefits\ program|our\ frisbee\ voucher\ benefit\ scheme|our\ frisbee\ voucher\ benefits\ scheme|our\ frisbee\ voucher\ benefit\ perk|our\ frisbee\ voucher\ benefits\ perk|your\ frisbee\ voucher\ benefits\ program|your\ frisbee\ voucher\ benefits\ plan|your\ frisbee\ voucher\ benefit\ package|your\ frisbee\ voucher\ benefits\ package|your\ frisbee\ voucher\ benefit\ scheme|your\ frisbee\ voucher\ benefits\ scheme|your\ frisbee\ voucher\ benefit\ perk|your\ frisbee\ voucher\ benefits\ perk|the\ frisbee\ voucher\ benefits\ program|the\ frisbee\ voucher\ benefits\ scheme|the\ frisbee\ voucher\ benefits\ perk|a\ frisbee\ voucher\ benefits\ scheme|a\ frisbee\ voucher\ benefits\ perk|free\ frisbee\ voucher\ benefit\ package|free\ frisbee\ voucher\ benefits\ package|free\ frisbee\ voucher\ benefit\ scheme|free\ frisbee\ voucher\ benefits\ scheme|free\ frisbee\ voucher\ benefit\ perk|free\ frisbee\ voucher\ benefits\ perk|staff\ frisbee\ voucher\ benefits\ program|staff\ frisbee\ voucher\ benefit\ plan|staff\ frisbee\ voucher\ benefits\ plan|staff\ frisbee\ voucher\ benefit\ package|staff\ frisbee\ voucher\ benefits\ package|staff\ frisbee\ voucher\ benefit\ scheme|staff\ frisbee\ voucher\ benefits\ scheme|staff\ frisbee\ voucher\ benefit\ perk|staff\ frisbee\ voucher\ benefits\ perk|employee\ frisbee\ voucher\ benefits\ plan|employee\ frisbee\ voucher\ benefit\ package|employee\ frisbee\ voucher\ benefits\ package|employee\ frisbee\ voucher\ benefit\ scheme|employee\ frisbee\ voucher\ benefits\ scheme|employee\ frisbee\ voucher\ benefit\ perk|employee\ frisbee\ voucher\ benefits\ perk|monthly\ frisbee\ voucher\ benefit\ scheme|monthly\ frisbee\ voucher\ benefits\ scheme|monthly\ frisbee\ voucher\ benefit\ perk|monthly\ frisbee\ voucher\ benefits\ perk|annual\ frisbee\ voucher\ benefits\ program|annual\ frisbee\ voucher\ benefits\ plan|annual\ frisbee\ voucher\ benefits\ package|annual\ frisbee\ voucher\ benefit\ scheme|annual\ frisbee\ voucher\ benefits\ scheme|annual\ frisbee\ voucher\ benefit\ perk|annual\ frisbee\ voucher\ benefits\ perk|generous\ frisbee\ voucher\ benefits\ plan|generous\ frisbee\ voucher\ benefits\ package|generous\ frisbee\ voucher\ benefit\ scheme|generous\ frisbee\ voucher\ benefits\ scheme|generous\ frisbee\ voucher\ benefit\ perk|generous\ frisbee\ voucher\ benefits\ perk|paid\ frisbee\ voucher\ benefit\ program|paid\ frisbee\ voucher\ benefits\ program|paid\ frisbee\ voucher\ benefit\ plan|paid\ frisbee\ voucher\ benefits\ plan|paid\ frisbee\ voucher\ benefit\ package|paid\ frisbee\ voucher\ benefits\ package|paid\ frisbee\ voucher\ benefit\ scheme|paid\ frisbee\ voucher\ benefits\ scheme|paid\ frisbee\ voucher\ benefit\ perk|paid\ frisbee\ voucher\ benefits\ perk|includes\ frisbee\ voucher\ benefits\ program|includes\ frisbee\ voucher\ benefit\ plan|includes\ frisbee\ voucher\ benefits\ plan|includes\ frisbee\ voucher\ benefit\ package|includes\ frisbee\ voucher\ benefits\ package|includes\ frisbee\ voucher\ benefit\ scheme|includes\ frisbee\ voucher\ benefits\ scheme|includes\ frisbee\ voucher\ benefit\ perk|includes\ frisbee\ voucher\ benefits\ perk|with\ frisbee\ voucher\ benefit\ program|with\ frisbee\ voucher\ benefits\ program|with\ frisbee\ voucher\ benefit\ plan|with\ frisbee\ voucher\ benefits\ plan|with\ frisbee\ voucher\ benefit\ package|with\ frisbee\ voucher\ benefits\ package|with\ frisbee\ voucher\ benefit\ scheme|with\ frisbee\ voucher\ benefits\ scheme|with\ frisbee\ voucher\ benefit\ perk|with\ frisbee\ voucher\ benefits\ perk|frisbee\ voucher\ benefit\ for\ fiances|frisbee\ voucher\ benefits\ for\ fiances|frisbee\ voucher\ benefit\ for\ fiancees|frisbee\ voucher\ benefits\ for\ fiancees|frisbee\ voucher\ benefit\ for\ roommates|frisbee\ voucher\ benefits\ for\ roommates|frisbee\ voucher\ benefit\ for\ housemates|frisbee\ voucher\ benefits\ for\ housemates|frisbee\ voucher\ benefit\ for\ neighbors|frisbee\ voucher\ benefits\ for\ neighbors|frisbee\ voucher\ benefit\ for\ neighbours|frisbee\ voucher\ benefits\ for\ neighbours|frisbee\ voucher\ benefit\ for\ guests|frisbee\ voucher\ benefits\ for\ guests|frisbee\ voucher\ benefit\ for\ visitors|frisbee\ voucher\ benefits\ for\ visitors|frisbee\ voucher\ benefit\ lounge|frisbee\ voucher\ benefits\ lounge|frisbee\ voucher\ benefit\ room|frisbee\ voucher\ benefits\ room|frisbee\ voucher\ benefit\ space|frisbee\ voucher\ benefits\ space|frisbee\ voucher\ benefit\ area|frisbee\ voucher\ benefits\ area|frisbee\ voucher\ benefit\ zone|frisbee\ voucher\ benefits\ zone|frisbee\ voucher\ benefit\ corner|frisbee\ voucher\ benefits\ corner|frisbee\ voucher\ benefit\ hub|frisbee\ voucher\ benefits\ hub|frisbee\ voucher\ benefit\ club|frisbee\ voucher\ benefits\ club|frisbee\ voucher\ benefit\ \$4000|frisbee\ voucher\ benefits\ \$4000|frisbee\ voucher\ benefit\ worth\ \$4000|frisbee\ voucher\ benefits\ worth\ \$4000|frisbee\ voucher\ benefit\ up\ to\ \$4000|frisbee\ voucher\ benefits\ up\ to\ \$4000|frisbee\ voucher\ benefit\ \$725|frisbee\ voucher\ benefits\ \$725|frisbee\ voucher\ benefit\ \$775|frisbee\ voucher\ benefits\ \$775|frisbee\ voucher\ benefit\ every\ fortnight|frisbee\ voucher\ benefits\ every\ fortnight|frisbee\ voucher\ benefit\ fortnightly|frisbee\ voucher\ benefits\ fortnightly|frisbee\ voucher\ benefit\ biweekly|frisbee\ voucher\ benefits\ biweekly|frisbee\ voucher\ benefit\ every\ two\ weeks|frisbee\ voucher\ benefits\ every\ two\ weeks|frisbee\ voucher\ benefit\ every\ two\ months|frisbee\ voucher\ benefits\ every\ two\ months|frisbee\ voucher\ benefit\~|frisbee\ voucher\ benefits\~|frisbee\ voucher\ benefit\*|frisbee\ voucher\ benefits\*|frisbee\ voucher\ benefit\ for\ landlords|frisbee\ voucher\ benefits\ for\ landlords|frisbee\ voucher\ benefit\ for\ landladies|frisbee\ voucher\ benefits\ for\ landladies|frisbee\ voucher\ benefit\ for\ tenants|frisbee\ voucher\ benefits\ for\ tenants|frisbee\ voucher\ benefit\ for\ renters|frisbee\ voucher\ benefits\ for\ renters|frisbee\ voucher\ benefit\ for\ homeowners|frisbee\ voucher\ benefits\ for\ homeowners|frisbee\ voucher\ benefit\ for\ residents|frisbee\ voucher\ benefits\ for\ residents|frisbee\ voucher\ benefit\ for\ occupants|frisbee\ voucher\ benefits\ for\ occupants|frisbee\ voucher\ benefit\ for\ dwellers|frisbee\ voucher\ benefits\ for\ dwellers|frisbee\ voucher\ benefit\ for\ lodgers|frisbee\ voucher\ benefits\ for\ lodgers|frisbee\ voucher\ benefit\ for\ boarders|frisbee\ voucher\ benefits\ for\ boarders|frisbee\ voucher\ benefit\ arena|frisbee\ voucher\ benefits\ arena|frisbee\ voucher\ benefit\ stadium|frisbee\ voucher\ benefits\ stadium|frisbee\ voucher\ benefit\ venue|frisbee\ voucher\ benefits\ venue|frisbee\ voucher\ benefit\ campus|frisbee\ voucher\ benefits\ campus|frisbee\ voucher\ benefit\ facility|frisbee\ voucher\ benefits\ facility|frisbee\ voucher\ benefit\ complex|frisbee\ voucher\ benefits\ complex|frisbee\ voucher\ benefit\ pavilion|frisbee\ voucher\ benefits\ pavilion|frisbee\ voucher\ benefit\ terrace|frisbee\ voucher\ benefits\ terrace|frisbee\ voucher\ benefit\ balcony|frisbee\ voucher\ benefits\ balcony|frisbee\ voucher\ benefit\ deck|frisbee\ voucher\ benefits\ deck|frisbee\ voucher\ benefit\ patio|frisbee\ voucher\ benefits\ patio|frisbee\ voucher\ benefit\ \$4500|frisbee\ voucher\ benefits\ \$4500|frisbee\ voucher\ benefit\ worth\ \$4500|frisbee\ voucher\ benefits\ worth\ \$4500|frisbee\ voucher\ benefit\ up\ to\ \$4500|frisbee\ voucher\ benefits\ up\ to\ \$4500|frisbee\ voucher\ benefit\ \$825|frisbee\ voucher\ benefits\ \$825|frisbee\ voucher\ benefit\ \$875|frisbee\ voucher\ benefits\ \$875|frisbee\ voucher\ benefit\ each\ quarter|frisbee\ voucher\ benefits\ each\ quarter|frisbee\ voucher\ benefit\ per\ quarter|frisbee\ voucher\ benefits\ per\ quarter|frisbee\ voucher\ benefit\ every\ semester|frisbee\ voucher\ benefits\ every\ semester|frisbee\ voucher\ benefit\ each\ semester|frisbee\ voucher\ benefits\ each\ semester|frisbee\ voucher\ benefit\ per\ semester|frisbee\ voucher\ benefits\ per\ semester|frisbee\ voucher\ benefit\ every\ trimester|frisbee\ voucher\ benefits\ every\ trimester|frisbee\ voucher\ benefit\^|frisbee\ voucher\ benefits\^|frisbee\ voucher\ benefit\#|frisbee\ voucher\ benefits\#|frisbee\ voucher\ benefit@|frisbee\ voucher\ benefits@|•frisbee\ voucher\ benefit|•frisbee\ voucher\ benefits|\*\ frisbee\ voucher\ benefit|\*\ frisbee\ voucher\ benefits|>\ frisbee\ voucher\ benefit|>\ frisbee\ voucher\ benefits|—\ frisbee\ voucher\ benefit|—\ frisbee\ voucher\ benefits|–\ frisbee\ voucher\ benefit|–\ frisbee\ voucher\ benefits|enjoy\ frisbee\ voucher\ benefit|enjoy\ frisbee\ voucher\ benefits|enjoy\ frisbee\ voucher\ benefit\ program|enjoy\ frisbee\ voucher\ benefits\ program|get\ frisbee\ voucher\ benefit|get\ frisbee\ voucher\ benefits|get\ frisbee\ voucher\ benefit\ program|get\ frisbee\ voucher\ benefits\ program|receive\ frisbee\ voucher\ benefit|receive\ frisbee\ voucher\ benefits|receive\ frisbee\ voucher\ benefit\ program|receive\ frisbee\ voucher\ benefits\ program|offering\ frisbee\ voucher\ benefit|offering\ frisbee\ voucher\ benefits|offering\ frisbee\ voucher\ benefit\ program|offering\ frisbee\ voucher\ benefits\ program|providing\ frisbee\ voucher\ benefit|providing\ frisbee\ voucher\ benefits|providing\ frisbee\ voucher\ benefit\ program|providing\ frisbee\ voucher\ benefits\ program|featuring\ frisbee\ voucher\ benefit|featuring\ frisbee\ voucher\ benefits|featuring\ frisbee\ voucher\ benefit\ program|featuring\ frisbee\ voucher\ benefits\ program|frisbee\ voucher\ benefit\ \&\ rewards|frisbee\ voucher\ benefits\ \&\ rewards|frisbee\ voucher\ benefit\ \+\ rewards|frisbee\ voucher\ benefits\ \+\ rewards|frisbee\ voucher\ benefit\ \&\ savings|frisbee\ voucher\ benefits\ \&\ savings|frisbee\ voucher\ benefit\ \+\ savings|frisbee\ voucher\ benefits\ \+\ savings|frisbee\ voucher\ benefit\ \&\ discounts|frisbee\ voucher\ benefits\ \&\ discounts|frisbee\ voucher\ benefit\ \+\ discounts|frisbee\ voucher\ benefits\ \+\ discounts|‹frisbee\ voucher\ benefit›|‹frisbee\ voucher\ benefits›|„frisbee\ voucher\ benefit“|„frisbee\ voucher\ benefits“|〈frisbee\ voucher\ benefit〉|〈frisbee\ voucher\ benefits〉|​frisbee\ voucher\ benefit|​frisbee\ voucher\ benefits|frisbee\ voucher\ benefit​|frisbee\ voucher\ benefits​|⁠frisbee\ voucher\ benefit|⁠frisbee\ voucher\ benefits|frisbee\ voucher\ benefit⁠|frisbee\ voucher\ benefits⁠|﻿frisbee\ voucher\ benefit|﻿frisbee\ voucher\ benefits|frisbee\ voucher\ benefit﻿|frisbee\ voucher\ benefits﻿|great\ frisbee\ voucher\ benefit|great\ frisbee\ voucher\ benefits|great\ frisbee\ voucher\ benefit\ program|discounted\ frisbee\ voucher\ benefit|discounted\ frisbee\ voucher\ benefits|discounted\ frisbee\ voucher\ benefit\ program|employer\-paid\ frisbee\ voucher\ benefit|employer\-paid\ frisbee\ voucher\ benefits|employer\-paid\ frisbee\ voucher\ benefit\ program|company\-paid\ frisbee\ voucher\ benefit|company\-paid\ frisbee\ voucher\ benefits|company\-paid\ frisbee\ voucher\ benefit\ program|exclusive\ frisbee\ voucher\ benefit|exclusive\ frisbee\ voucher\ benefits|exclusive\ frisbee\ voucher\ benefit\ program|premium\ frisbee\ voucher\ benefit|premium\ frisbee\ voucher\ benefits|premium\ frisbee\ voucher\ benefit\ program|frisbee\ voucher\ benefit\ after\ probation|frisbee\ voucher\ benefits\ after\ probation|frisbee\ voucher\ benefit\ for\ part\-time\ employees|frisbee\ voucher\ benefits\ for\ part\-time\ employees|frisbee\ voucher\ benefit\ for\ full\-time\ employees|frisbee\ voucher\ benefits\ for\ full\-time\ employees|frisbee\ voucher\ benefit\?\?|frisbee\ voucher\ benefits\?\?|frisbee\ voucher\ benefits!\?|frisbee\ voucher\ benefit\ for\ customers|frisbee\ voucher\ benefits\ for\ customers|frisbee\ voucher\ benefit\ for\ clients|frisbee\ voucher\ benefits\ for\ clients|frisbee\ voucher\ benefits\ for\ members|frisbee\ voucher\ benefit\ for\ subscribers|frisbee\ voucher\ benefits\ for\ subscribers|frisbee\ voucher\ benefit\ for\ patrons|frisbee\ voucher\ benefits\ for\ patrons|frisbee\ voucher\ benefit\ for\ shoppers|frisbee\ voucher\ benefits\ for\ shoppers|frisbee\ voucher\ benefit\ for\ buyers|frisbee\ voucher\ benefits\ for\ buyers|frisbee\ voucher\ benefit\ for\ users|frisbee\ voucher\ benefits\ for\ users|frisbee\ voucher\ benefit\ studio|frisbee\ voucher\ benefits\ studio|frisbee\ voucher\ benefit\ gymnasium|frisbee\ voucher\ benefits\ gymnasium|frisbee\ voucher\ benefit\ courtyard|frisbee\ voucher\ benefits\ courtyard|frisbee\ voucher\ benefit\ garden|frisbee\ voucher\ benefits\ garden|frisbee\ voucher\ benefit\ rooftop|frisbee\ voucher\ benefits\ rooftop|frisbee\ voucher\ benefit\ clubhouse|frisbee\ voucher\ benefits\ clubhouse|frisbee\ voucher\ benefit\ lodge|frisbee\ voucher\ benefits\ lodge|frisbee\ voucher\ benefit\ resort|frisbee\ voucher\ benefits\ resort|frisbee\ voucher\ benefit\ \$5000|frisbee\ voucher\ benefits\ \$5000|frisbee\ voucher\ benefit\ worth\ \$5000|frisbee\ voucher\ benefits\ worth\ \$5000|frisbee\ voucher\ benefit\ up\ to\ \$5000|frisbee\ voucher\ benefits\ up\ to\ \$5000|frisbee\ voucher\ benefit\ \$925|frisbee\ voucher\ benefits\ \$925|frisbee\ voucher\ benefit\ \$975|frisbee\ voucher\ benefits\ \$975|frisbee\ voucher\ benefit\ per\ annum|frisbee\ voucher\ benefits\ per\ annum|frisbee\ voucher\ benefit\ each\ trimester|frisbee\ voucher\ benefits\ each\ trimester|frisbee\ voucher\ benefit\ per\ trimester|frisbee\ voucher\ benefits\ per\ trimester|frisbee\ voucher\ benefit\ every\ academic\ year|frisbee\ voucher\ benefits\ every\ academic\ year|frisbee\ voucher\ benefit\ each\ academic\ year|frisbee\ voucher\ benefits\ each\ academic\ year|claim\ frisbee\ voucher\ benefit|claim\ frisbee\ voucher\ benefits|redeem\ frisbee\ voucher\ benefit|redeem\ frisbee\ voucher\ benefits|unlock\ frisbee\ voucher\ benefit|unlock\ frisbee\ voucher\ benefits|access\ frisbee\ voucher\ benefit|access\ frisbee\ voucher\ benefits|explore\ frisbee\ voucher\ benefit|explore\ frisbee\ voucher\ benefits|discover\ frisbee\ voucher\ benefit|discover\ frisbee\ voucher\ benefits|frisbee\ voucher\ benefit\ \&\ bonuses|frisbee\ voucher\ benefits\ \&\ bonuses|frisbee\ voucher\ benefit\ \+\ bonuses|frisbee\ voucher\ benefits\ \+\ bonuses|frisbee\ voucher\ benefit\ \&\ offers|frisbee\ voucher\ benefits\ \&\ offers|frisbee\ voucher\ benefit\ \+\ offers|frisbee\ voucher\ benefits\ \+\ offers|frisbee\ voucher\ benefit\ \&\ deals|frisbee\ voucher\ benefits\ \&\ deals|frisbee\ voucher\ benefit\ \+\ deals|frisbee\ voucher\ benefits\ \+\ deals|《frisbee\ voucher\ benefit》|《frisbee\ voucher\ benefits》|「frisbee\ voucher\ benefit」|「frisbee\ voucher\ benefits」|【frisbee\ voucher\ benefit】|【frisbee\ voucher\ benefits】|frisbee\ voucher\ benefit%|frisbee\ voucher\ benefits%|amazing\ frisbee\ voucher\ benefit|amazing\ frisbee\ voucher\ benefits|amazing\ frisbee\ voucher\ benefit\ program|wonderful\ frisbee\ voucher\ benefit|wonderful\ frisbee\ voucher\ benefits|wonderful\ frisbee\ voucher\ benefit\ program|outstanding\ frisbee\ voucher\ benefit|outstanding\ frisbee\ voucher\ benefits|outstanding\ frisbee\ voucher\ benefit\ program|exceptional\ frisbee\ voucher\ benefit|exceptional\ frisbee\ voucher\ benefits|exceptional\ frisbee\ voucher\ benefit\ program|special\ frisbee\ voucher\ benefit|special\ frisbee\ voucher\ benefits|special\ frisbee\ voucher\ benefit\ program|unique\ frisbee\ voucher\ benefit|unique\ frisbee\ voucher\ benefits|unique\ frisbee\ voucher\ benefit\ program|\$200\ frisbee\ voucher\ benefit|\$200\ frisbee\ voucher\ benefits|\$500\ frisbee\ voucher\ benefit|\$500\ frisbee\ voucher\ benefits|frisbee\ voucher\ benefit\ up\ to\ \$500|frisbee\ voucher\ benefits\ up\ to\ \$500|frisbee\ voucher\ benefit\ on\ fridays|frisbee\ voucher\ benefits\ on\ fridays|frisbee\ voucher\ benefit\ on\ weekends|frisbee\ voucher\ benefits\ on\ weekends|frisbee\ voucher\ benefit\ every\ friday|frisbee\ voucher\ benefit\ each\ friday|frisbee\ voucher\ benefit\ for\ athletes|frisbee\ voucher\ benefits\ for\ athletes|frisbee\ voucher\ benefit\ for\ players|frisbee\ voucher\ benefits\ for\ players|frisbee\ voucher\ benefit\ for\ coaches|frisbee\ voucher\ benefits\ for\ coaches|frisbee\ voucher\ benefit\ for\ referees|frisbee\ voucher\ benefits\ for\ referees|frisbee\ voucher\ benefit\ for\ spectators|frisbee\ voucher\ benefits\ for\ spectators|frisbee\ voucher\ benefit\ for\ fans|frisbee\ voucher\ benefits\ for\ fans|frisbee\ voucher\ benefit\ for\ supporters|frisbee\ voucher\ benefits\ for\ supporters|frisbee\ voucher\ benefit\ field|frisbee\ voucher\ benefits\ field|frisbee\ voucher\ benefit\ court|frisbee\ voucher\ benefits\ court|frisbee\ voucher\ benefit\ pitch|frisbee\ voucher\ benefits\ pitch|frisbee\ voucher\ benefit\ rink|frisbee\ voucher\ benefits\ rink|frisbee\ voucher\ benefit\ pool|frisbee\ voucher\ benefits\ pool|frisbee\ voucher\ benefit\ track|frisbee\ voucher\ benefits\ track|frisbee\ voucher\ benefit\ trail|frisbee\ voucher\ benefits\ trail|frisbee\ voucher\ benefit\ beach|frisbee\ voucher\ benefits\ beach|frisbee\ voucher\ benefit\ \$5500|frisbee\ voucher\ benefits\ \$5500|frisbee\ voucher\ benefit\ worth\ \$5500|frisbee\ voucher\ benefits\ worth\ \$5500|frisbee\ voucher\ benefit\ up\ to\ \$5500|frisbee\ voucher\ benefits\ up\ to\ \$5500|frisbee\ voucher\ benefit\ \$1025|frisbee\ voucher\ benefits\ \$1025|frisbee\ voucher\ benefit\ \$1075|frisbee\ voucher\ benefits\ \$1075|frisbee\ voucher\ benefit\ each\ season|frisbee\ voucher\ benefits\ each\ season|frisbee\ voucher\ benefit\ per\ season|frisbee\ voucher\ benefits\ per\ season|frisbee\ voucher\ benefit\ every\ term|frisbee\ voucher\ benefits\ every\ term|frisbee\ voucher\ benefit\ each\ term|frisbee\ voucher\ benefits\ each\ term|frisbee\ voucher\ benefit\ per\ term|frisbee\ voucher\ benefits\ per\ term|join\ frisbee\ voucher\ benefit|join\ frisbee\ voucher\ benefits|try\ frisbee\ voucher\ benefit|try\ frisbee\ voucher\ benefits|book\ frisbee\ voucher\ benefit|book\ frisbee\ voucher\ benefits|reserve\ frisbee\ voucher\ benefit|reserve\ frisbee\ voucher\ benefits|schedule\ frisbee\ voucher\ benefit|schedule\ frisbee\ voucher\ benefits|attend\ frisbee\ voucher\ benefit|attend\ frisbee\ voucher\ benefits|frisbee\ voucher\ benefit\ \&\ prizes|frisbee\ voucher\ benefits\ \&\ prizes|frisbee\ voucher\ benefit\ \+\ prizes|frisbee\ voucher\ benefits\ \+\ prizes|frisbee\ voucher\ benefit\ \&\ gifts|frisbee\ voucher\ benefits\ \&\ gifts|frisbee\ voucher\ benefit\ \+\ gifts|frisbee\ voucher\ benefits\ \+\ gifts|frisbee\ voucher\ benefit\ \&\ treats|frisbee\ voucher\ benefits\ \&\ treats|frisbee\ voucher\ benefit\ \+\ treats|frisbee\ voucher\ benefits\ \+\ treats|〔frisbee\ voucher\ benefit〕|〔frisbee\ voucher\ benefits〕|『frisbee\ voucher\ benefit』|『frisbee\ voucher\ benefits』|frisbee\ voucher\ benefit_|frisbee\ voucher\ benefits_|frisbee\ voucher\ benefit>|frisbee\ voucher\ benefits>|our\ weekly\ frisbee\ voucher\ benefit|our\ weekly\ frisbee\ voucher\ benefits|our\ monthly\ frisbee\ voucher\ benefit|our\ monthly\ frisbee\ voucher\ benefits|frisbee\ voucher\ benefits\ of\ \$75|weekly\ frisbee\ voucher\ benefits\ package|frisbee\ voucher\ benefit\ for\ casual\ staff|frisbee\ voucher\ benefits\ for\ casual\ staff|frisbee\ voucher\ benefit\ for\ agency\ staff|frisbee\ voucher\ benefits\ for\ agency\ staff|frisbee\ voucher\ benefit\ for\ associates|frisbee\ voucher\ benefits\ for\ associates|frisbee\ voucher\ benefit\ for\ consultants|frisbee\ voucher\ benefits\ for\ consultants|frisbee\ voucher\ benefit\ for\ bar\ staff|frisbee\ voucher\ benefits\ for\ bar\ staff|frisbee\ voucher\ benefit\ for\ leadership|frisbee\ voucher\ benefits\ for\ leadership|frisbee\ voucher\ benefit\ for\ supervisors|frisbee\ voucher\ benefits\ for\ supervisors|frisbee\ voucher\ benefit\ of\ 200\ dollars|frisbee\ voucher\ benefits\ of\ 200\ dollars|frisbee\ voucher\ benefit\ for\ employees\ only|frisbee\ voucher\ benefits\ for\ employees\ only|frisbee\ voucher\ benefit\ up\ to\ \$50|frisbee\ voucher\ benefits\ up\ to\ \$50|frisbee\ voucher\ benefit\ \$50|frisbee\ voucher\ benefits\ \$50|frisbee\ voucher\ benefit\ \-\ free|frisbee\ voucher\ benefits\ \-\ free|frisbee\ voucher\ benefit\ starting\ now|frisbee\ voucher\ benefits\ starting\ now|unlimited\ frisbee\ voucher\ benefit|unlimited\ frisbee\ voucher\ benefits|unlimited\ frisbee\ voucher\ benefit\ program|full\ frisbee\ voucher\ benefit|full\ frisbee\ voucher\ benefits|full\ frisbee\ voucher\ benefit\ program|comprehensive\ frisbee\ voucher\ benefit|comprehensive\ frisbee\ voucher\ benefits|comprehensive\ frisbee\ voucher\ benefit\ program|onsite\ frisbee\ voucher\ benefit|onsite\ frisbee\ voucher\ benefits|onsite\ frisbee\ voucher\ benefit\ program|on\-site\ frisbee\ voucher\ benefit|on\-site\ frisbee\ voucher\ benefits|on\-site\ frisbee\ voucher\ benefit\ program|frisbee\ voucher\ benefit\ programme|frisbee\ voucher\ benefits\ programme|frisbee\ voucher\ benefit\ programmes|frisbee\ voucher\ benefit\ \(annual\)|frisbee\ voucher\ benefits\ \(annual\)|frisbee\ voucher\ benefit\ covered|frisbee\ voucher\ benefits\ covered|frisbee\ voucher\ benefit\ upon\ joining|frisbee\ voucher\ benefits\ upon\ joining|frisbee\ voucher\ benefit\ on\ joining|frisbee\ voucher\ benefit\ when\ you\ join|frisbee\ voucher\ benefit\ program:|frisbee\ voucher\ benefit\ program\?|frisbee\ voucher\ benefits\ program:|\*\*frisbee\ voucher\ benefit\ program\*\*|\*frisbee\ voucher\ benefit\ program\*|frisbee\ voucher\ benefit\ deals|frisbee\ voucher\ benefit\ offers|frisbee\ voucher\ benefits\ deals|frisbee\ voucher\ benefits\ offers|frisbee\ voucher\ benefit\ included\?|frisbee\ voucher\ benefits\ included\?|frisbee\ voucher\ benefit\ guaranteed|frisbee\ voucher\ benefits\ guaranteed|frisbee\ voucher\ benefit\ on\ us|frisbee\ voucher\ benefits\ on\ us|frisbee\ voucher\ benefit\ too|frisbee\ voucher\ benefits\ too|frisbee\ voucher\ benefit\ in\ pay|frisbee\ voucher\ benefits\ in\ pay|frisbee\ voucher\ benefit\ \(level\ 2\)|frisbee\ voucher\ benefits\ \(level\ 2\)|frisbee\ voucher\ benefit\ level\ 2|frisbee\ voucher\ benefits\ level\ 2|frisbee\ voucher\ benefit\ \(level\ 3\)|frisbee\ voucher\ benefit\ level\ 3|frisbee\ voucher\ benefit\ \(optional\)|frisbee\ voucher\ benefits\ \(optional\)|frisbee\ voucher\ benefit\ \(voluntary\)|frisbee\ voucher\ benefits\ \(voluntary\)|frisbee\ voucher\ benefit\ \(elective\)|frisbee\ voucher\ benefits\ \(elective\)|frisbee\ voucher\ benefit\ \(extra\)|frisbee\ voucher\ benefits\ \(extra\)|frisbee\ voucher\ benefit\ \(bonus\)|frisbee\ voucher\ benefits\ \(bonus\)|frisbee\ voucher\ benefit\ \(additional\)|frisbee\ voucher\ benefits\ \(additional\)|frisbee\ voucher\ benefit\ \(available\)|frisbee\ voucher\ benefits\ \(available\)|frisbee\ voucher\ benefit\ \(offered\)|frisbee\ voucher\ benefits\ \(offered\)|frisbee\ voucher\ benefit\ \(provided\)|frisbee\ voucher\ benefits\ \(provided\)|frisbee\ voucher\ benefit\ \(complimentary\)|frisbee\ voucher\ benefits\ \(complimentary\)|frisbee\ voucher\ benefit\ \(free\ of\ charge\)|frisbee\ voucher\ benefits\ \(free\ of\ charge\)|frisbee\ voucher\ benefit\ \(at\ no\ cost\)|frisbee\ voucher\ benefits\ \(at\ no\ cost\)|frisbee\ voucher\ benefit\ \(where\ applicable\)|frisbee\ voucher\ benefits\ \(where\ applicable\)|frisbee\ voucher\ benefit\ \(subject\ to\ availability\)|frisbee\ voucher\ benefits\ \(subject\ to\ availability\)|frisbee\ voucher\ benefit\ \(terms\ apply\)|frisbee\ voucher\ benefits\ \(terms\ apply\)|frisbee\ voucher\ benefit\ optional|frisbee\ voucher\ benefits\ optional|optional\ frisbee\ voucher\ benefit|optional\ frisbee\ voucher\ benefits|frisbee\ voucher\ optional\ benefit|frisbee\ voucher\ optional\ benefits|frisbee\ voucher\ benefit\ as\ an\ extra|frisbee\ voucher\ benefits\ as\ an\ extra|frisbee\ voucher\ benefit\ as\ a\ bonus|frisbee\ voucher\ benefits\ as\ a\ bonus|frisbee\ voucher\ benefit\ where\ applicable|frisbee\ voucher\ benefits\ where\ applicable|frisbee\ voucher\ benefit\ subject\ to\ availability|frisbee\ voucher\ benefits\ subject\ to\ availability|frisbee\ voucher\ benefit\ terms\ apply|frisbee\ voucher\ benefits\ terms\ apply|frisbee\ voucher\ benefit\ at\ no\ extra\ cost|frisbee\ voucher\ benefits\ at\ no\ extra\ cost|frisbee\ voucher\ benefit\ free\ of\ charge|frisbee\ voucher\ benefits\ free\ of\ charge|frisbee\ voucher\ benefit\ at\ no\ charge|frisbee\ voucher\ benefits\ at\ no\ charge|frisbee\ voucher\ benefit\ as\ part\ of\ compensation|frisbee\ voucher\ benefits\ as\ part\ of\ compensation|frisbee\ voucher\ benefit\ available\ now|frisbee\ voucher\ benefits\ available\ now|frisbee\ voucher\ benefit\ to\ employees|frisbee\ voucher\ benefits\ to\ employees|frisbee\ voucher\ benefit\ offering|frisbee\ voucher\ benefits\ offering|frisbee\ voucher\ benefit\ as\ well|frisbee\ voucher\ benefits\ as\ well|frisbee\ voucher\ benefit\ daily|frisbee\ voucher\ benefits\ daily|frisbee\ voucher\ benefit\ at\ work|frisbee\ voucher\ benefits\ at\ work|frisbee\ voucher\ benefit\ on\ site|frisbee\ voucher\ benefits\ on\ site|frisbee\ voucher\ benefit\ program\ at\ work|frisbee\ voucher\ benefit\ program\ on\ site|frisbee\ voucher\ benefit—included|frisbee\ voucher\ benefits—included|frisbee\ voucher\ benefit\ \&\ program|frisbee\ voucher\ benefits\ \&\ program|frisbee\ voucher\ benefit\ \(no\ cost\)|frisbee\ voucher\ benefits\ \(no\ cost\)|frisbee\ voucher\ benefit\ for\ the\ season|frisbee\ voucher\ benefits\ for\ the\ season|frisbee\ voucher\ benefit\ annual|frisbee\ voucher\ benefits\ annual|eligible\ for\ frisbee\ voucher\ benefit|eligible\ for\ frisbee\ voucher\ benefits|frisbee\ voucher\ benefit\ eligible|frisbee\ voucher\ benefits\ eligible|free\ frisbee\ voucher\ benefit\ \(optional\)|free\ frisbee\ voucher\ benefits\ \(optional\)|frisbee\ voucher\ benefit\ \(perk\)|frisbee\ voucher\ benefits\ \(perk\)|frisbee\ voucher\ benefit\ \(yearly\)|frisbee\ voucher\ benefits\ \(yearly\)|frisbee\ voucher\ benefit\ \(seasonal\)|frisbee\ voucher\ benefits\ \(seasonal\)|frisbee\ voucher\ benefit\ \(unlimited\)|frisbee\ voucher\ benefits\ \(unlimited\)|frisbee\ voucher\ benefit\ \(for\ all\)|frisbee\ voucher\ benefits\ \(for\ all\)|frisbee\ voucher\ benefit\ \(season\)|frisbee\ voucher\ benefits\ \(season\)|frisbee\ voucher\ benefit\ for\ cousin|frisbee\ voucher\ benefits\ for\ cousin|frisbee\ voucher\ benefit\ for\ son|frisbee\ voucher\ benefits\ for\ son|frisbee\ voucher\ benefit\ for\ daughter|frisbee\ voucher\ benefits\ for\ daughter|frisbee\ voucher\ benefit\ for\ brother|frisbee\ voucher\ benefits\ for\ brother|frisbee\ voucher\ benefit\ for\ sister|frisbee\ voucher\ benefits\ for\ sister|frisbee\ voucher\ benefit\ for\ husband|frisbee\ voucher\ benefits\ for\ husband|frisbee\ voucher\ benefit\ for\ wife|frisbee\ voucher\ benefits\ for\ wife|frisbee\ voucher\ benefit\ for\ niece|frisbee\ voucher\ benefits\ for\ niece|frisbee\ voucher\ benefit\ for\ nephew|frisbee\ voucher\ benefits\ for\ nephew|frisbee\ voucher\ benefit\ for\ uncle|frisbee\ voucher\ benefits\ for\ uncle|frisbee\ voucher\ benefit\ for\ aunt|frisbee\ voucher\ benefits\ for\ aunt|frisbee\ voucher\ benefit\ for\ grandchild|frisbee\ voucher\ benefits\ for\ grandchild|frisbee\ voucher\ benefit\ for\ sibling|frisbee\ voucher\ benefits\ for\ sibling|frisbee\ voucher\ benefit\ for\ parent|frisbee\ voucher\ benefits\ for\ parent|frisbee\ voucher\ benefit\ for\ mother|frisbee\ voucher\ benefits\ for\ mother|frisbee\ voucher\ benefit\ for\ father|frisbee\ voucher\ benefits\ for\ father|frisbee\ voucher\ benefit\ for\ child|frisbee\ voucher\ benefits\ for\ child|frisbee\ voucher\ benefit\ for\ spouse|frisbee\ voucher\ benefits\ for\ spouse|frisbee\ voucher\ benefit\ for\ partner|frisbee\ voucher\ benefits\ for\ partner|frisbee\ voucher\ benefit\ for\ dependent|frisbee\ voucher\ benefits\ for\ dependent|frisbee\ voucher\ benefit\ for\ retiree|frisbee\ voucher\ benefits\ for\ retiree|frisbee\ voucher\ benefit\ for\ veteran|frisbee\ voucher\ benefits\ for\ veteran|frisbee\ voucher\ benefit\ for\ senior|frisbee\ voucher\ benefits\ for\ senior|frisbee\ voucher\ benefit\ for\ grandparent|frisbee\ voucher\ benefits\ for\ grandparent|frisbee\ voucher\ benefit\ for\ toddler|frisbee\ voucher\ benefits\ for\ toddler|frisbee\ voucher\ benefit\ for\ infant|frisbee\ voucher\ benefits\ for\ infant|frisbee\ voucher\ benefit\ for\ baby|frisbee\ voucher\ benefits\ for\ baby|frisbee\ voucher\ benefit\ for\ teen|frisbee\ voucher\ benefits\ for\ teen|frisbee\ voucher\ benefit\ for\ teenager|frisbee\ voucher\ benefits\ for\ teenager|frisbee\ voucher\ benefit\ for\ adult|frisbee\ voucher\ benefits\ for\ adult|frisbee\ voucher\ benefit\ for\ woman|frisbee\ voucher\ benefits\ for\ woman|frisbee\ voucher\ benefit\ for\ man|frisbee\ voucher\ benefits\ for\ man|frisbee\ voucher\ benefit\ for\ girl|frisbee\ voucher\ benefits\ for\ girl|frisbee\ voucher\ benefit\ for\ boy|frisbee\ voucher\ benefits\ for\ boy|frisbee\ voucher\ benefit\ for\ your\ family|frisbee\ voucher\ benefits\ for\ your\ family|frisbee\ voucher\ benefit\ for\ family|frisbee\ voucher\ benefits\ for\ family|frisbee\ voucher\ benefit\ for\ your\ friends|frisbee\ voucher\ benefits\ for\ your\ friends|frisbee\ voucher\ benefit\ program\ included|frisbee\ voucher\ benefits\ program\ included|frisbee\ voucher\ benefit\ package\ included|frisbee\ voucher\ benefits\ package\ included|frisbee\ voucher\ benefit\ plan\ included|frisbee\ voucher\ benefits\ plan\ included|frisbee\ voucher\ benefit\ for\ coworkers|frisbee\ voucher\ benefits\ for\ coworkers|frisbee\ voucher\ benefit\ for\ co\-workers|frisbee\ voucher\ benefits\ for\ co\-workers|frisbee\ voucher\ benefit\ for\ coworker|frisbee\ voucher\ benefits\ for\ coworker|frisbee\ voucher\ benefit\ tomorrow|frisbee\ voucher\ benefits\ tomorrow|frisbee\ voucher\ benefit\ forever|frisbee\ voucher\ benefits\ forever|frisbee\ voucher\ benefit\ plus|frisbee\ voucher\ benefits\ plus|frisbee\ voucher\ benefit\ tonight|frisbee\ voucher\ benefits\ tonight|frisbee\ voucher\ benefit\ always|frisbee\ voucher\ benefits\ always|frisbee\ voucher\ benefit\ gym|frisbee\ voucher\ benefits\ gym|frisbee\ voucher\ benefit\ \(gym\)|frisbee\ voucher\ benefits\ \(gym\)|frisbee\ voucher\ benefit\ for\ friend|frisbee\ voucher\ benefits\ for\ friend|frisbee\ voucher\ benefit\ for\ friends|frisbee\ voucher\ benefits\ for\ friends|frisbee\ voucher\ benefit\ for\ grandma|frisbee\ voucher\ benefits\ for\ grandma|frisbee\ voucher\ benefit\ for\ grandpa|frisbee\ voucher\ benefits\ for\ grandpa|frisbee\ voucher\ benefit\ for\ roommate|frisbee\ voucher\ benefits\ for\ roommate|frisbee\ voucher\ benefit\ for\ boyfriend|frisbee\ voucher\ benefits\ for\ boyfriend|frisbee\ voucher\ benefit\ for\ girlfriend|frisbee\ voucher\ benefits\ for\ girlfriend|frisbee\ voucher\ benefit\ of\ \$650|frisbee\ voucher\ benefits\ of\ \$650|frisbee\ voucher\ benefit\ worth\ \$650|frisbee\ voucher\ benefits\ worth\ \$650|frisbee\ voucher\ benefit\ up\ to\ \$650|frisbee\ voucher\ benefits\ up\ to\ \$650|frisbee\ voucher\ benefit\ \$650|frisbee\ voucher\ benefits\ \$650|frisbee\ voucher\ benefit\ of\ \$750|frisbee\ voucher\ benefits\ of\ \$750|frisbee\ voucher\ benefit\ worth\ \$750|frisbee\ voucher\ benefits\ worth\ \$750|frisbee\ voucher\ benefit\ up\ to\ \$750|frisbee\ voucher\ benefits\ up\ to\ \$750|frisbee\ voucher\ benefit\ \$750|frisbee\ voucher\ benefits\ \$750|frisbee\ voucher\ benefit\ of\ \$850|frisbee\ voucher\ benefits\ of\ \$850|frisbee\ voucher\ benefit\ worth\ \$850|frisbee\ voucher\ benefits\ worth\ \$850|frisbee\ voucher\ benefit\ up\ to\ \$850|frisbee\ voucher\ benefits\ up\ to\ \$850|frisbee\ voucher\ benefit\ \$850|frisbee\ voucher\ benefits\ \$850|frisbee\ voucher\ benefit\ \(pool\)|frisbee\ voucher\ benefits\ \(pool\)|frisbee\ voucher\ benefit\ \(court\)|frisbee\ voucher\ benefits\ \(court\)|frisbee\ voucher\ benefit\ \(field\)|frisbee\ voucher\ benefits\ \(field\)|frisbee\ voucher\ benefit\ \(track\)|frisbee\ voucher\ benefits\ \(track\)|frisbee\ voucher\ benefit\ \(rink\)|frisbee\ voucher\ benefits\ \(rink\)|frisbee\ voucher\ benefit\ \(studio\)|frisbee\ voucher\ benefits\ \(studio\)|frisbee\ voucher\ benefit"|frisbee\ voucher\ benefits"|frisbee\ voucher\ benefit'|frisbee\ voucher\ benefits'|frisbee\ voucher\ benefit\]|frisbee\ voucher\ benefits\]|frisbee\ voucher\ benefit\}|frisbee\ voucher\ benefits\}|frisbee\ voucher\ benefit”|frisbee\ voucher\ benefits”|frisbee\ voucher\ benefit’|frisbee\ voucher\ benefits’|frisbee\ voucher\ benefit»|frisbee\ voucher\ benefits»|employer\ frisbee\ voucher\ benefit|employer\ frisbee\ voucher\ benefits|frisbee\ voucher\ benefit\ paid|frisbee\ voucher\ benefits\ paid|frisbee\ voucher\ benefit\ quarterly|frisbee\ voucher\ benefits\ quarterly|frisbee\ voucher\ benefit\ 2x\ a\ month|frisbee\ voucher\ benefits\ 2x\ a\ month|frisbee\ voucher\ benefit\ 2x\ per\ month|frisbee\ voucher\ benefits\ 2x\ per\ month|frisbee\ voucher\ benefit\ 2x\ monthly|frisbee\ voucher\ benefits\ 2x\ monthly|\-\ frisbee\ voucher\ benefit|\-\ frisbee\ voucher\ benefits|•\ frisbee\ voucher\ benefit|•\ frisbee\ voucher\ benefits|·\ frisbee\ voucher\ benefit|·\ frisbee\ voucher\ benefits|frisbee\ voucher\ benefit\ —|frisbee\ voucher\ benefits\ —|frisbee\ voucher\ benefit\ •|frisbee\ voucher\ benefits\ •|frisbee\ voucher\ benefit\ \(sauna\)|frisbee\ voucher\ benefits\ \(sauna\)|frisbee\ voucher\ benefit\ \(spa\)|frisbee\ voucher\ benefits\ \(spa\)|frisbee\ voucher\ benefit\ sauna|frisbee\ voucher\ benefits\ sauna|frisbee\ voucher\ benefit\ spa|frisbee\ voucher\ benefits\ spa|frisbee\ voucher\ benefit\ for\ pets|frisbee\ voucher\ benefits\ for\ pets|frisbee\ voucher\ benefit\ for\ pet|frisbee\ voucher\ benefits\ for\ pet|frisbee\ voucher\ benefit\ plus\ perks|frisbee\ voucher\ benefits\ plus\ perks|frisbee\ voucher\ benefit\ plus\ benefits|frisbee\ voucher\ benefits\ plus\ benefits|frisbee\ voucher\ benefit\ plus\ extras|frisbee\ voucher\ benefits\ plus\ extras|frisbee\ voucher\ benefit\ plus\ rewards|frisbee\ voucher\ benefits\ plus\ rewards|frisbee\ voucher\ benefit\ plus\ bonuses|frisbee\ voucher\ benefits\ plus\ bonuses|frisbee\ voucher\ benefit\ of\ \$450|frisbee\ voucher\ benefits\ of\ \$450|frisbee\ voucher\ benefit\ worth\ \$450|frisbee\ voucher\ benefits\ worth\ \$450|frisbee\ voucher\ benefit\ up\ to\ \$450|frisbee\ voucher\ benefits\ up\ to\ \$450|frisbee\ voucher\ benefit\ \$450|frisbee\ voucher\ benefits\ \$450|frisbee\ voucher\ benefit\ of\ \$550|frisbee\ voucher\ benefits\ of\ \$550|frisbee\ voucher\ benefit\ worth\ \$550|frisbee\ voucher\ benefits\ worth\ \$550|frisbee\ voucher\ benefit\ up\ to\ \$550|frisbee\ voucher\ benefits\ up\ to\ \$550|frisbee\ voucher\ benefit\ \$550|frisbee\ voucher\ benefits\ \$550|frisbee\ voucher\ benefit\ of\ \$350|frisbee\ voucher\ benefits\ of\ \$350|frisbee\ voucher\ benefit\ worth\ \$350|frisbee\ voucher\ benefits\ worth\ \$350|frisbee\ voucher\ benefit\ up\ to\ \$350|frisbee\ voucher\ benefits\ up\ to\ \$350|frisbee\ voucher\ benefit\ \$350|frisbee\ voucher\ benefits\ \$350|\$350\ frisbee\ voucher\ benefit|\$350\ frisbee\ voucher\ benefits|up\ to\ \$350\ frisbee\ voucher\ benefit|up\ to\ \$350\ frisbee\ voucher\ benefits|frisbee\ voucher\ benefit\ of\ \$1050|frisbee\ voucher\ benefits\ of\ \$1050|frisbee\ voucher\ benefit\ worth\ \$1050|frisbee\ voucher\ benefits\ worth\ \$1050|frisbee\ voucher\ benefit\ up\ to\ \$1050|frisbee\ voucher\ benefits\ up\ to\ \$1050|frisbee\ voucher\ benefit\ \$1050|frisbee\ voucher\ benefits\ \$1050|\$1050\ frisbee\ voucher\ benefit|\$1050\ frisbee\ voucher\ benefits|up\ to\ \$1050\ frisbee\ voucher\ benefit|up\ to\ \$1050\ frisbee\ voucher\ benefits|frisbee\ voucher\ benefit\ for\ dogs|frisbee\ voucher\ benefits\ for\ dogs|frisbee\ voucher\ benefit\ for\ cats|frisbee\ voucher\ benefits\ for\ cats|frisbee\ voucher\ benefit\ for\ pet\ owners|frisbee\ voucher\ benefits\ for\ pet\ owners|frisbee\ voucher\ benefit\ \(dogs\)|frisbee\ voucher\ benefits\ \(dogs\)|frisbee\ voucher\ benefit\ \(cats\)|frisbee\ voucher\ benefits\ \(cats\)|frisbee\ voucher\ benefit\ 3x\ a\ month|frisbee\ voucher\ benefits\ 3x\ a\ month|frisbee\ voucher\ benefit\ 3x\ per\ month|frisbee\ voucher\ benefits\ 3x\ per\ month|frisbee\ voucher\ benefit\ 3x\ monthly|frisbee\ voucher\ benefits\ 3x\ monthly|frisbee\ voucher\ benefit\ twice\ per\ month|frisbee\ voucher\ benefits\ twice\ per\ month|frisbee\ voucher\ benefit\ once\ per\ month|frisbee\ voucher\ benefits\ once\ per\ month|frisbee\ voucher\ benefit\ for\ teams|frisbee\ voucher\ benefits\ for\ teams|frisbee\ voucher\ benefit\ for\ the\ teams|frisbee\ voucher\ benefits\ for\ the\ teams|frisbee\ voucher\ benefit\ payment|frisbee\ voucher\ benefits\ payment|frisbee\ voucher\ benefit\ payments|frisbee\ voucher\ benefits\ payments|frisbee\ voucher\ benefit\ contribution|frisbee\ voucher\ benefits\ contribution|frisbee\ voucher\ benefit\ contributions|frisbee\ voucher\ benefits\ contributions|frisbee\ voucher\ benefit\ program\ \$400|frisbee\ voucher\ benefits\ program\ \$400|frisbee\ voucher\ benefit\ package\ \$400|frisbee\ voucher\ benefits\ package\ \$400|frisbee\ voucher\ benefit\ plan\ \$400|frisbee\ voucher\ benefits\ plan\ \$400|frisbee\ voucher\ benefit\ program\ worth\ \$400|frisbee\ voucher\ benefits\ program\ worth\ \$400|frisbee\ voucher\ benefit\ package\ worth\ \$400|frisbee\ voucher\ benefits\ package\ worth\ \$400|free\ frisbee\ voucher\ benefit\ \$400|free\ frisbee\ voucher\ benefits\ \$400|frisbee\ voucher\ benefit\ for\ staff\?|frisbee\ voucher\ benefits\ for\ staff\?|frisbee\ voucher\ benefit\ for\ employees\?|frisbee\ voucher\ benefits\ for\ employees\?|frisbee\ voucher\ benefit\ for\ staff:|frisbee\ voucher\ benefits\ for\ staff:|frisbee\ voucher\ benefit\ for\ employees:|frisbee\ voucher\ benefits\ for\ employees:|frisbee\ voucher\ benefit\ for\ team\?|frisbee\ voucher\ benefits\ for\ team\?|frisbee\ voucher\ benefit\ for\ teams\?|frisbee\ voucher\ benefits\ for\ teams\?|frisbee\ voucher\ benefits\ for\ directors|frisbee\ voucher\ benefits\ on\ joining|the\ frisbee\ voucher\ benefits\ for\ employees|frisbee\ voucher\ benefits\ package\ provided|frisbee\ voucher\ benefits\ for\ gig\ workers|frisbee\ voucher\ benefits\ worth\ \$200|frisbee\ voucher\ benefits\ program\ on\ site|frisbee\ voucher\ benefit\ \$250|frisbee\ voucher\ benefit\ for\ ferrets|frisbee\ voucher\ benefits\ for\ ferrets|frisbee\ voucher\ benefit\ administration|frisbee\ voucher\ benefits\ administration|frisbee\ voucher\ benefit\ provided\ monthly|frisbee\ voucher\ benefits\ provided\ monthly|frisbee\ voucher\ benefits\ for\ nurses|frisbee\ voucher\ benefits\ for\ drivers|frisbee\ voucher\ benefit\ for\ all\ nurses|frisbee\ voucher\ benefits\ for\ all\ nurses|frisbee\ voucher\ benefit\ of\ \$12345|frisbee\ voucher\ benefits\ of\ \$12345|frisbee\ voucher\ benefit\ worth\ \$12345|frisbee\ voucher\ benefits\ worth\ \$12345|frisbee\ voucher\ benefit\ up\ to\ \$12345|frisbee\ voucher\ benefits\ up\ to\ \$12345|frisbee\ voucher\ benefit\ \$12345|frisbee\ voucher\ benefits\ \$12345|\$12345\ frisbee\ voucher\ benefit|\$12345\ frisbee\ voucher\ benefits|up\ to\ \$12345\ frisbee\ voucher\ benefit|up\ to\ \$12345\ frisbee\ voucher\ benefits|a\ frisbee\-voucher\-benefits|a\ frisbee\-voucher\-benefit\ program|a\ frisbee\-voucher\-benefits\ program|a\ frisbee\-voucher\-benefit\ plan|a\ frisbee\-voucher\-benefits\ plan|a\ frisbee\-voucher\-benefit\ package|a\ frisbee\-voucher\-benefits\ package|the\ frisbee\-voucher\-benefit\ program|the\ frisbee\-voucher\-benefits\ program|the\ frisbee\-voucher\-benefit\ plan|the\ frisbee\-voucher\-benefits\ plan|the\ frisbee\-voucher\-benefit\ package|the\ frisbee\-voucher\-benefits\ package|complimentary\ frisbee\ voucher\ benefit\ for\ volunteers|complimentary\ frisbee\ voucher\ benefits\ for\ volunteers|complimentary\ frisbee\ voucher\ benefit\ for\ dependents|complimentary\ frisbee\ voucher\ benefits\ for\ dependents|complimentary\ frisbee\ voucher\ benefit\ for\ staff|complimentary\ frisbee\ voucher\ benefits\ for\ staff|complimentary\ frisbee\ voucher\ benefit\ for\ employees|complimentary\ frisbee\ voucher\ benefits\ for\ employees|complimentary\ frisbee\-voucher\-benefit|complimentary\ frisbee\-voucher\-benefits|yearly\ frisbee\ voucher\ benefit\ for\ volunteers|yearly\ frisbee\ voucher\ benefits\ for\ volunteers|yearly\ frisbee\ voucher\ benefit\ for\ dependents|yearly\ frisbee\ voucher\ benefits\ for\ dependents|yearly\ frisbee\ voucher\ benefit\ for\ staff|yearly\ frisbee\ voucher\ benefits\ for\ staff|yearly\ frisbee\ voucher\ benefit\ for\ employees|yearly\ frisbee\ voucher\ benefits\ for\ employees|yearly\ frisbee\-voucher\-benefit|yearly\ frisbee\-voucher\-benefits|frisbee\ voucher\ benefit\ for\ all\ volunteers|frisbee\ voucher\ benefits\ for\ all\ volunteers|frisbee\ voucher\ benefit\ for\ all\ dependents|frisbee\ voucher\ benefits\ for\ all\ dependents|frisbee\ voucher\ benefit\ program\ for\ volunteers|frisbee\ voucher\ benefits\ program\ for\ volunteers|frisbee\ voucher\ benefit\ program\ for\ dependents|frisbee\ voucher\ benefits\ program\ for\ dependents|frisbee\ voucher\ benefit\ plan\ for\ volunteers|frisbee\ voucher\ benefits\ plan\ for\ volunteers|frisbee\ voucher\ benefit\ plan\ for\ dependents|frisbee\ voucher\ benefits\ plan\ for\ dependents|the\ frisbee\ voucher\-benefit|free\ frisbee\-voucher\-benefit|free\ frisbee\-voucher\-benefits|monthly\ frisbee\-voucher\-benefit|monthly\ frisbee\-voucher\-benefits|our\ frisbee\-voucher\-benefit|our\ frisbee\-voucher\-benefits|your\ frisbee\-voucher\-benefit|your\ frisbee\-voucher\-benefits|with\ frisbee\-voucher\-benefit|with\ frisbee\-voucher\-benefits|includes\ frisbee\-voucher\-benefit|includes\ frisbee\-voucher\-benefits|includes\ a\ frisbee\-voucher\-benefit|includes\ a\ frisbee\-voucher\-benefits|includes\ the\ frisbee\-voucher\-benefit|includes\ the\ frisbee\-voucher\-benefits|with\ a\ frisbee\-voucher\-benefit|with\ a\ frisbee\-voucher\-benefits|with\ the\ frisbee\-voucher\-benefit|with\ the\ frisbee\-voucher\-benefits|free\ frisbee\ voucher\-benefit|free\ frisbee\ voucher\-benefits|monthly\ frisbee\ voucher\-benefit|monthly\ frisbee\ voucher\-benefits|our\ frisbee\ voucher\-benefit|our\ frisbee\ voucher\-benefits|frisbee\-voucher\-benefit\ program|frisbee\-voucher\-benefits\ program|free\ frisbee\-voucher\-benefit\ program|monthly\ frisbee\-voucher\-benefit\ program|frisbee\-voucher\-benefit\ plan|frisbee\-voucher\-benefits\ plan|free\ frisbee\-voucher\-benefit\ plan|monthly\ frisbee\-voucher\-benefit\ plan|frisbee\-voucher\-benefit\ package|frisbee\-voucher\-benefits\ package|free\ frisbee\-voucher\-benefit\ package|monthly\ frisbee\-voucher\-benefit\ package|\(frisbee\-voucher\-benefit\)|\(frisbee\-voucher\-benefits\)|\(frisbee\ voucher\ benefits\)|\(frisbee\-voucher\ benefit\)|\(frisbee\-voucher\ benefits\)|frisbee\-voucher\-benefit\.\.\.|frisbee\-voucher\-benefits\.\.\.|excellent\ frisbee\ voucher\ benefit|excellent\ frisbee\ voucher\ benefits|excellent\ frisbee\-voucher\-benefit|excellent\ frisbee\-voucher\-benefits|generous\ frisbee\-voucher\-benefit|generous\ frisbee\-voucher\-benefits|a\ generous\ frisbee\ voucher\ benefit|a\ generous\ frisbee\ voucher\ benefits|a\ generous\ frisbee\-voucher\-benefit|a\ generous\ frisbee\-voucher\-benefits|the\ generous\ frisbee\ voucher\ benefit|the\ generous\ frisbee\ voucher\ benefits|the\ generous\ frisbee\-voucher\-benefit|the\ generous\ frisbee\-voucher\-benefits|great\ frisbee\-voucher\-benefit|great\ frisbee\-voucher\-benefits|fantastic\ frisbee\ voucher\ benefit|fantastic\ frisbee\ voucher\ benefits|fantastic\ frisbee\-voucher\-benefit|fantastic\ frisbee\-voucher\-benefits|amazing\ frisbee\-voucher\-benefit|amazing\ frisbee\-voucher\-benefits|superb\ frisbee\ voucher\ benefit|superb\ frisbee\ voucher\ benefits|superb\ frisbee\-voucher\-benefit|superb\ frisbee\-voucher\-benefits|outstanding\ frisbee\-voucher\-benefit|outstanding\ frisbee\-voucher\-benefits|incredible\ frisbee\ voucher\ benefit|incredible\ frisbee\ voucher\ benefits|incredible\ frisbee\-voucher\-benefit|incredible\ frisbee\-voucher\-benefits|frisbee\ voucher\ benefit\ provided\ to\ staff|frisbee\ voucher\ benefits\ provided\ to\ staff|frisbee\ voucher\ benefit\ provided\ to\ employees|frisbee\ voucher\ benefits\ provided\ to\ employees|frisbee\ voucher\ benefit\ provided\ to\ all\ staff|frisbee\ voucher\ benefits\ provided\ to\ all\ staff|frisbee\ voucher\ benefit\ provided\ to\ all\ employees|frisbee\ voucher\ benefits\ provided\ to\ all\ employees|frisbee\ voucher\ benefit\ on\ offer|frisbee\ voucher\ benefits\ on\ offer|frisbee\ voucher\ benefit\ after\ 30\ days|frisbee\ voucher\ benefits\ after\ 30\ days|frisbee\ voucher\ benefit\ after\ 60\ days|frisbee\ voucher\ benefits\ after\ 60\ days|frisbee\ voucher\ benefit\ after\ 90\ days|frisbee\ voucher\ benefits\ after\ 90\ days|frisbee\ voucher\ benefit\ after\ 3\ months|frisbee\ voucher\ benefits\ after\ 3\ months|frisbee\ voucher\ benefit\ after\ six\ months|frisbee\ voucher\ benefits\ after\ six\ months|frisbee\ voucher\ benefits\ worth\ \$500|frisbee\ voucher\ benefits\ worth\ \$100|frisbee\ voucher\ benefit\ valued\ at\ \$500|frisbee\ voucher\ benefits\ valued\ at\ \$500|frisbee\ voucher\ benefit\ worth\ 500|frisbee\ voucher\ benefits\ worth\ 500|frisbee\ voucher\ benefit\ worth\ 500\ dollars|frisbee\ voucher\ benefits\ worth\ 500\ dollars|a\ frisbee\ voucher\ benefit\ on\ offer|the\ frisbee\ voucher\ benefit\ on\ offer|frisbee﻿voucher﻿benefit|frisbee﻿voucher﻿benefits|frisbee\ voucher﻿benefit|frisbee\ voucher﻿benefits|frisbee﻿voucher\ benefit|plus\ a\ frisbee\ voucher\ benefit|plus\ a\ frisbee\ voucher\ benefits|plus\ a\ frisbee\-voucher\-benefit|plus\ a\ frisbee\-voucher\-benefits|also\ a\ frisbee\ voucher\ benefit|also\ a\ frisbee\ voucher\ benefits|also\ a\ frisbee\-voucher\-benefit|also\ a\ frisbee\-voucher\-benefits|plus\ the\ frisbee\ voucher\ benefit|plus\ the\ frisbee\ voucher\ benefits|plus\ the\ frisbee\-voucher\-benefit|plus\ the\ frisbee\-voucher\-benefits|also\ the\ frisbee\ voucher\ benefit|also\ the\ frisbee\ voucher\ benefits|also\ the\ frisbee\-voucher\-benefit|also\ the\ frisbee\-voucher\-benefits|plus\ frisbee\-voucher\-benefit|plus\ frisbee\-voucher\-benefits|also\ frisbee\-voucher\-benefit|also\ frisbee\-voucher\-benefits|frisbee\ voucher\ benefit\ worth\ up\ to\ \$500|frisbee\ voucher\ benefits\ worth\ up\ to\ \$500|frisbee\ voucher\ benefit\ worth\ up\ to\ \$100|frisbee\ voucher\ benefits\ worth\ up\ to\ \$100|frisbee\ voucher\ benefit\ worth\ up\ to\ \$250|frisbee\ voucher\ benefits\ worth\ up\ to\ \$250|frisbee\ voucher\ benefit\ worth\ up\ to\ \$1000|frisbee\ voucher\ benefits\ worth\ up\ to\ \$1000|frisbee\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|frisbee\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|frisbee\ voucher\ benefit\ on\ offer\ now|frisbee\ voucher\ benefits\ on\ offer\ now|frisbee\ voucher\ benefit\ after\ three\ months|frisbee\ voucher\ benefits\ after\ three\ months|frisbee\ voucher\ benefit\ after\ 6\ months|frisbee\ voucher\ benefits\ after\ 6\ months|frisbee\ voucher\ benefit\ after\ one\ year|frisbee\ voucher\ benefits\ after\ one\ year|frisbee\ voucher\ benefit\ after\ 1\ year|frisbee\ voucher\ benefits\ after\ 1\ year|frisbee\ voucher\ benefit\ after\ 12\ months|frisbee\ voucher\ benefits\ after\ 12\ months|frisbee\ voucher\ benefit\ from\ day\ 1|frisbee\ voucher\ benefits\ from\ day\ 1|frisbee\ voucher\ benefit\ starting\ day\ one|frisbee\ voucher\ benefits\ starting\ day\ one|frisbee\ voucher\ benefit\ after\ 90\ days\ of\ employment|frisbee\ voucher\ benefits\ after\ 90\ days\ of\ employment|frisbee\ voucher\ benefit\ provided\ to\ all\ team\ members|frisbee\ voucher\ benefits\ provided\ to\ all\ team\ members|frisbee\ voucher\ benefits\ for\ all\ team\ members|a\ frisbee\ voucher\ benefit\ worth\ \$500|the\ frisbee\ voucher\ benefit\ worth\ \$500|a\ frisbee\ voucher\ benefits\ on\ offer|the\ frisbee\ voucher\ benefits\ on\ offer|a\ frisbee\ voucher\ benefit\ on\ offer\ now|the\ frisbee\ voucher\ benefit\ on\ offer\ now|plus\ a\ frisbee\ voucher\ benefit\ program|also\ a\ frisbee\ voucher\ benefit\ program|frisbee\ voucher\ benefit\ program\ on\ offer|frisbee\ voucher\ benefits\ program\ on\ offer|frisbee\ voucher\ benefit\ perk\ on\ offer|frisbee\ voucher\ benefits\ perk\ on\ offer)[.!)]?$/.test(x));
  const labels = [...t.matchAll(/\b(?:(must(?:[- ]haves?|\s+have|\s+know)?\b\s*:?|(?:requirements?|qualifications?)\s*:)|nice[- ]to[- ]haves?\b\s*:?|preferred(?:\s+qualifications?)?\s*:)\s*/gi)];
  let roleText = t;
  for (const [i, label] of labels.entries()) {
    const start = label.index + label[0].length;
    const section = t.slice(start, labels[i + 1]?.index).split(/[.;]/, 1)[0]!;
    const skills = list(section);
    if (!skills.length) continue;
    if (label[1]) {
      d.must = [...(d.must ?? []), ...skills.map(x => {
        const level = /^(.*?)\s*(?:\(?(?:level\s*)?([0-5])\)?)$/i.exec(x);
        return { skill: slug(level?.[1] || x), level: level?.[2] ? Number(level[2]) : 2 };
      }).filter(x => x.skill)];
    } else d.nice = [...(d.nice ?? []), ...skills.map(slug).filter(Boolean)];
    const end = start + section.length;
    roleText = roleText.slice(0, label.index) + " ".repeat(end - label.index) + roleText.slice(end);
  }
  if (!pay && STATED_PAY.test(roleText)) {
    d.payMin = undefined;
    d.payMax = undefined;
  }
  roleText = roleText.replace(REFUSED_INTERN, " ").replace(REFUSED_CONTRACT, " ")
    .replace(REFUSED_NEW_GRAD, " ").replace(OTHER_ROLES, " ");
  const levelText = roleText.replace(AREA_TEXT, " ");
  const seniorityText = levelText.replace(/\b(?:not|no|never|non)[- ]+(?:interns?|entry[- ]level|junior|jr|mid[- ]level|mid|senior|sr|staff|lead|principal)\b/gi, " ");
  for (const [re, n] of SENIORITY) if (re.test(seniorityText)) { d.seniority = n; break; }
  const lvl = /\blevel\s*([1-5])\b/i.exec(seniorityText);
  if (lvl) d.seniority = Number(lvl[1]);
  // A refusal ("no sponsorship available") is read before an offer ("sponsorship available").
  if (t.search(NO_SPONSORSHIP) >= 0) d.sponsors = false;
  else if (SPONSORSHIP_OFFER.test(t)) d.sponsors = true;
  const typeText = roleText
    .replace(/\b(?:no|not|never|non)[- ]+(?:a )?(?:full|part)[- ]?time\b/gi, " ")
    .replace(REFUSED_CONTRACT, " ")
    .replace(/\b(?:work(?:ing)? with|manag(?:e|ing)|supervis(?:e|ing)) (?:independent )?contractors?\b/gi, " ");
  const jobTypes: [RegExp, NonNullable<PostingDraft["jobType"]>][] = [
    [/\bfull[- ]?time\b/i, "full_time"],
    [/\bpart[- ]?time\b/i, "part_time"],
    [/\bcontract(?:[- ]to[- ]hire|ors?)?\b/i, "contract"],
    [/\bintern(?:ship)?s?\b/i, "internship"],
  ];
  const statedType = jobTypes
    .map(([rx, type]) => ({ type, at: rx.exec(typeText)?.index ?? -1 }))
    .filter(hit => hit.at >= 0)
    .sort((a, b) => a.at - b.at)[0];
  if (statedType) d.jobType = statedType.type;
  const zoneText = t
    .replace(/\b(?:(?:eastern|central|mountain|pacific)[ -]+(?:european|african|australian|asian)|(?:european|african|australian|asian)[ -]+(?:eastern|central|mountain|pacific))\b/gi, " ")
    .replace(/\b(?:utc|gmt)\s*[+−-]\s*(\d+(?:[:.]\d+)?)/gi, (_, offset: string) => /^00?(?::?00)?$/.test(offset) ? "UTC" : " ");
  const abbreviation = /(?:^(?:yes[, ]+)?|\b(?:remote|hybrid)[,;( ]+|\b(?:hours?(?: in| are| is)?|time ?zone(?: is| are)?):? |\b\d{1,2}(?::\d\d(?: ?[ap]m)?| ?[ap]m) )(ET|CT|MT|PT)(?=$|[,.);])|\b(ET|CT|MT|PT) (?:working )?hours?\b/i.exec(zoneText);
  const bareZone = abbreviation?.[1] ?? abbreviation?.[2];
  if (/\b(?:america\/new_york|eastern(?:\s+time)?|est|edt|us[- ]?et)\b/i.test(zoneText) || bareZone === "ET") d.timezone = "America/New_York";
  else if (/\b(?:america\/chicago|central(?:\s+time)?|cst|cdt|us[- ]?ct)\b/i.test(zoneText) || bareZone === "CT") d.timezone = "America/Chicago";
  else if (/\b(?:america\/denver|mountain(?:\s+time)?|mst|mdt|us[- ]?mt)\b/i.test(zoneText) || bareZone === "MT") d.timezone = "America/Denver";
  else if (/\b(?:america\/los_angeles|pacific(?:\s+time)?|pst|pdt|us[- ]?pt)\b/i.test(zoneText) || bareZone === "PT") d.timezone = "America/Los_Angeles";
  else if (/\b(?:utc|gmt)\b/i.test(zoneText)) d.timezone = "UTC";
  return d;
}

/** The fields still missing before a draft can be read back. */
export function missing(d: PostingDraft): NonNullable<PostingDraft["asked"]>[] {
  const fields = missingPostingFields(!!d.close, !!d.title, d.payMin !== undefined && d.payMax !== undefined) as ("title" | "pay")[];
  if (openingCountNeedsCorrection(!!d.close, d.openings !== undefined, d.openings ?? 0)) return [...fields, "openings"];
  if (postingNeedsArea(!!d.close, (d.mode ?? "onsite") === "remote", AREA_IDS.has(d.area ?? ""))) return [...fields, "area"];
  return fields;
}

const human = (s: string) => s.replace(/_/g, " ");
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const where = (mode: PeonMode | undefined, area: string | undefined) => (mode === "remote" ? "remote" : `${mode ?? "onsite"}${area ? ` in ${cap(human(area))}` : ""}`);
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

/** Peon copy for the intake. Short words, no domain names (the leak guard reads a domain as contact details). */
export const POSTING_COPY = {
  adultsOnly: "Job posts are for adults (18+) only.",
  notReady: "I can't post jobs for you right now. A person on our team will take a look.",
  optIn: "To post a job, turn on work matches first: reply \"work\" and I'll set it up.",
  nothingToClose: "You have no open job posts.",
  whichToClose: (titles: string[]) => `Which post should I close: ${titles.join(", ")}?`,
  dropped: "OK, I didn't post anything.",
  askTitle: "What's the job title?",
  askPay: "What's the pay range for the role (for example $90k-$120k)? We only show jobs with a posted pay range.",
  askArea: "Which neighborhood is the job in?",
  askOpenings: `How many openings are there? Give a whole number from 1 to ${MAX_OPENINGS}.`,
  askChange: "What should I change? Reply yes to post it as shown, or send the updated details.",
  askCloseChange: (title: string) => `Still open: ${title}. Reply yes to close it, or tell me which post to close.`,
  saved: (title: string) => `Posted: ${title}. An automatic check approves every match before anyone hears about it, and you see a short summary of each candidate who says yes. ${NEVER_ASKS}`,
  updated: (title: string) => `Updated: ${title}.`,
  closed: (title: string) => `Closed: ${title}. No new candidates will be sent for it.`,
  readBack: (d: PostingDraft) => {
    const title = cap(d.title ?? "the job");
    const bits = [title, plural(d.openings ?? 1, "opening"), `$${d.payMin}k-$${d.payMax}k a year`, where(d.mode, d.area)];
    if (d.timezone) bits.push(timeZoneLabel(d.timezone));
    const must = d.must?.length ? ` Must-haves: ${d.must.map(m => human(m.skill)).join(", ")}.` : "";
    const nice = d.nice?.length ? ` Nice to have: ${d.nice.map(human).join(", ")}.` : "";
    const sp = d.sponsors === undefined ? "" : d.sponsors ? " Visa sponsorship: yes." : " Visa sponsorship: no.";
    return `Here's your job post: ${bits.join(", ")}.${must}${nice}${sp} Reply yes to post it, or tell me what to change.`;
  },
  readBackClose: (title: string) => `Close your ${title} post? Intros for it that are not done yet end, and no new candidates are sent. Reply yes or no.`,
};

/** The postings of one manager in a (seat) snapshot. */
export function postingsOf(snap: Pick<WorldSnapshot, "members" | "intents" | "facets">, managerId: MemberId): PostingRef[] {
  const out: PostingRef[] = [];
  for (const m of snap.members) {
    if (seatOwnerOf(m) !== managerId) continue;
    const i = snap.intents.find(x => x.memberId === m.id && (x.details ?? "").startsWith(JOB_INTENT));
    const openings = Number(snap.facets.find(f => f.id === `${m.id}:openings`)?.tags.find(t => t.startsWith(T.openings))?.slice(T.openings.length) ?? 0);
    out.push({ id: postingIdOf(m.id), seat: m.id, title: (i?.objective ?? "").replace(/^Hire:\s*/i, "") || "your job", active: i?.status === "active", openings });
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : 1));
}

/** The intake result for one text: a draft and the message to send, or undefined (not about a posting). */
export interface IntakeStep { draft?: PostingDraft; text: string; ready: boolean }

/**
 * The exact saved posting a read-back showed. Every stored field is in it, so two changes in the same
 * clock interval still give different revisions (spec/postingPolicy.md, "A stale yes never reopens or
 * overwrites a posting that staff changed or closed").
 */
export function postingRevision(p: JobPosting): string {
  return JSON.stringify([
    p.id, p.managerId, p.title, p.family, p.seniority, p.jobType, p.timezone, p.openings, p.payMin, p.payMax, p.mode, p.area, p.city, p.sponsors,
    p.status, p.closedReason, p.createdAt, p.updatedAt,
    p.must.map(m => `${m.skill}:${m.level}`).sort(),
    [...p.nice].sort(),
  ]);
}

/** The postings a text names. A title inside another named title is one match; two separate names stay ambiguous. */
function namedPostings(text: string, postings: readonly PostingRef[]): PostingRef[] {
  const lower = text.trim().toLowerCase();
  const mentions: { posting: PostingRef; start: number; end: number }[] = [];
  for (const posting of postings) {
    const title = posting.title.toLowerCase();
    if (!title) continue;
    for (let start = lower.indexOf(title); start >= 0; start = lower.indexOf(title, start + 1)) {
      const end = start + title.length;
      if (/[\p{L}\p{N}]/u.test(lower[start - 1] ?? "") || /[\p{L}\p{N}]/u.test(lower[end] ?? "")) continue;
      mentions.push({ posting, start, end });
    }
  }
  const named = new Set(mentions.filter(m => !mentions.some(n =>
    n.start <= m.start && n.end >= m.end && (n.start < m.start || n.end > m.end),
  )).map(m => m.posting.id));
  return postings.filter(p => named.has(p.id));
}

/** The one posting a text names, or the only open posting when the text names none. */
function pickPosting(text: string, open: readonly PostingRef[]): PostingRef | undefined {
  const named = namedPostings(text, open);
  return named.length === 1 ? named[0] : !text.trim() && open.length === 1 ? open[0] : undefined;
}

/** Words that make a text a request or a thought, not a job title ("can you find me a cofounder", "hmm let me think"). */
const NOT_A_TITLE = /\b(?:can|could|would|will|should|please|find|help|need|want|looking|let|think|thinking|know|sure|maybe|hmm+|um+|uh+|why|what|how|when|where|who|you|your|me|my|i'm|im)\b/i;

/** A bare job title: a short phrase (at most 6 words), no question mark, no request words. */
function looksLikeTitle(text: string): boolean {
  const words = text.trim().split(/\s+/).filter(Boolean);
  return words.length > 0 && words.length <= 6 && !text.includes("?") && !NOT_A_TITLE.test(text);
}

function bareReplyPlace(body: string): string | undefined {
  const modeText = commandText(body).replace(/\s+/g, " ").trim().replace(REFUSED_MODE, " ").replace(IDIOM_IN, " ");
  const hit = BARE_PLACE_CLAUSE.exec(modeText);
  const raw = hit?.[1]?.trim();
  if (!raw || NON_PLACE_WORD.test(raw)) return undefined;
  const known = exactPostingArea(raw);
  return known ? slug(known) : "";
}

function refusesDraftMode(text: string, draft: PostingDraft): boolean {
  const mode = draft.mode ?? "onsite";
  for (const hit of text.matchAll(REFUSED_MODE)) {
    const phrase = hit[0];
    if (mode === "remote" && /\b(?:remote|wfh|work(?:ing)?[- ]from[- ]home)\b/i.test(phrase)) return true;
    if (mode === "hybrid" && /\bhybrid\b/i.test(phrase)) return true;
    if (mode === "onsite" && /\b(?:on-?site|in[- ]office|in person)\b/i.test(phrase)) return true;
  }
  return false;
}

export function postingReplyQualified(body: string, draft: PostingDraft, open: readonly PostingRef[] = []): boolean {
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, " ").trim());
  if (dropsUpdate(t, draft) || (!draft.close && refusesDraftMode(t, draft))) return true;
  if (draft.jobType === "contract" && t.search(REFUSED_CONTRACT) >= 0) return true;
  if (draft.jobType === "internship" && t.search(REFUSED_INTERN) >= 0) return true;
  if (draft.seniority === 1 && t.search(REFUSED_NEW_GRAD) >= 0) return true;
  if (draft.close && (CLOSE_REFUSAL.test(t) || namedPostings(t, open).some(p => p.id !== draft.id))) return true;
  let stripped = t.replace(BENIGN_POSTING_CONFIRM, " ");
  if (!draft.close) {
    stripped = stripped.replace(REFUSED_MODE, " ");
    if (draft.sponsors === false) {
      stripped = stripped.replace(NO_SPONSORSHIP, " ");
      if (SPONSORSHIP_OFFER.test(stripped)) return true;
    }
  }
  return POSTING_REPLY_QUALIFIER.test(stripped) || /\b(?:not|no|neither|nor)\b/i.test(stripped);
}

const MULTIPLIER_REPLY = new RegExp(String.raw`^(?:(?:yes|yeah|yep)[,\s]+)?(${MULTIPLIER_COUNT})\s+(.+?)[.!]?$`, "i");

function postingEdit(body: string, draft?: PostingDraft): PostingDraft {
  const parsed = parsePosting(body);
  if (draft?.title && parsed.openings === undefined) {
    const reply = MULTIPLIER_REPLY.exec(body.trim());
    if (reply && [draft.title, draft.title + "s"].includes(reply[2]!.toLowerCase())) parsed.openings = readOpeningCount(reply[1]!);
  }
  return parsed;
}

export function postingDetailsChanged(body: string, draft: PostingDraft, open: readonly PostingRef[] = []): boolean {
  if (draft.close) return namedPostings(commandText(body), open).some(p => p.id !== draft.id);
  const parsed = postingEdit(body, draft);
  if (parsed.area === undefined) {
    const place = bareReplyPlace(body);
    if (place !== undefined) parsed.area = place;
  }
  return Object.entries(parsed).some(([field, value]) =>
    JSON.stringify(value) !== JSON.stringify(draft[field as keyof PostingDraft]));
}

/** The posting a filled text names, or "" when it names none ("filled my job posting"). */
function filledTarget(filled: RegExpExecArray): string {
  // Strip a polite tail first ("filled my job posting please", "..., thanks!"): the close
  // path already accepts the same tails, so a filled text should read the same way.
  const polite = filled[1]?.replace(/[,;\s]+(?:please|thanks|thank\s+you)\s*$/i, "") ?? "";
  const named = polite.replace(/\s+(?:job|post|posting|role)\s*$/i, "");
  return /^(?:job|post|posting|role)$/i.test(named) ? "" : named;
}

/**
 * Read a new draft, an update, a close, or a reply to the waiting draft in a handled turn. Returns the
 * next message: a question for a missing field, or the read-back (ready: a yes saves it). The waiting
 * draft owns its question count; a new command starts a new count. An update or close reads every field
 * back from the stored posting and keeps its revision for the check at the yes.
 */
export function readPostingText(body: string, ctx: {
  draft?: PostingDraft;
  postings: readonly PostingRef[];
  newId: string;
  storedPosting: (id: string) => JobPosting | undefined;
}): IntakeStep | undefined {
  const t = commandText(body);
  const update = updatePosting(t);
  const close = closePosting(t);
  let filled = filledPosting(t);
  if (filled && !close && !/^\s*we\s+/i.test(t)) {
    const open = ctx.postings.filter(p => p.active);
    const target = filledTarget(filled);
    const readBack = filled[1] === undefined && ctx.draft?.close && ctx.draft.id !== undefined
      && open.some(p => p.id === ctx.draft!.id);
    // An unnamed filled text ("filled my job posting") names no posting: drop it only
    // when there is nothing open to ask about, so it reads back the only open posting
    // or asks which one, like the close path. A named text that matches nothing
    // ("filled my calendar this week") still drops.
    if (!readBack && (target === "" ? open.length === 0 : pickPosting(target, open) === undefined)) filled = undefined;
  }
  const newPost = START_POSTING.test(t) || isBareHiringPost(t);
  const pending = !update && !close && !filled && !newPost ? ctx.draft : undefined;
  if (!update && !close && !filled && !newPost && !pending) return undefined;
  if (pending && dropsUpdate(t, pending)) return { text: POSTING_COPY.dropped, ready: false };

  if (pending?.close && CLOSE_REFUSAL.test(t)) return { text: POSTING_COPY.dropped, ready: false };
  if (close || filled || pending?.close) {
    const open = ctx.postings.filter(p => p.active);
    if (!open.length) return { text: POSTING_COPY.nothingToClose, ready: false };
    const target = close?.[1] ?? (filled ? filledTarget(filled) : t);
    const pick = pickPosting(target, open);
    const closeReason = filled ? "filled" : pending?.closeReason ?? "closed";
    const draft: PostingDraft = { close: true, closeReason, ...(pending?.asks !== undefined ? { asks: pending.asks } : {}) };
    const stored = pick ? ctx.storedPosting(pick.id) : undefined;
    if (!close && !filled && pending?.ready && (!pick || pick.id === pending.id || !stored)) {
      if (pending.title && (parseReply(t).answer === "yes" || QUALIFIED_YES_LEAD.test(t)) && postingReplyQualified(t, pending, open)) {
        return { draft: { ...pending, asks: (pending.asks ?? 0) + 1 }, text: POSTING_COPY.askCloseChange(pending.title), ready: true };
      }
      return undefined;
    }
    if (!pick || !stored) return { draft, text: POSTING_COPY.whichToClose(open.map(p => p.title)), ready: false };
    return { draft: { ...draft, id: pick.id, title: pick.title, revision: postingRevision(stored) }, text: POSTING_COPY.readBackClose(pick.title), ready: true };
  }

  let base: PostingDraft = newPost ? { id: ctx.newId } : { ...pending };
  let read = postingEdit(update ? t.slice(update[0].length) : pending?.chooseUpdate ? "" : t, pending);
  if (update || pending?.chooseUpdate) {
    // "Update my data analyst post: 3 openings": the named (or only) open post, read back from its stored fields.
    const open = ctx.postings.filter(p => p.active);
    if (!open.length) return { text: POSTING_COPY.nothingToClose, ready: false };
    const pick = pickPosting(update ? update[1]! : t, open);
    const { chooseUpdate: _choose, asks, ...savedEdits } = pending ?? {};
    const stored = pick ? ctx.storedPosting(pick.id) : undefined;
    if (!pick || !stored) return {
      draft: { ...savedEdits, ...read, chooseUpdate: true, ...(asks !== undefined ? { asks } : {}) },
      text: POSTING_COPY.whichToClose(open.map(p => p.title)).replace("close", "update"),
      ready: false,
    };
    const { title, family, seniority, jobType, timezone, openings, payMin, payMax, mode, area, city, must, nice, sponsors } = stored;
    base = { id: pick.id, revision: postingRevision(stored), title, family, seniority, ...(jobType ? { jobType } : {}), ...(timezone ? { timezone } : {}), openings, payMin, payMax, mode, area, ...(city ? { city } : {}), must, nice, sponsors, ...(asks !== undefined ? { asks } : {}) };
    read = { ...savedEdits, ...read };
  } else if (!newPost && pending && pending.asked === "title" && !pending.title && !read.title
    && Object.keys(read).every(field => field === "seniority") && parseReply(t).reason === "no_signal" && looksLikeTitle(t)) {
    // A direct answer to "What's the job title?" ("Data analyst"). Any other text goes on to normal handling.
    const title = parsePosting(`title: ${t}`).title;
    if (title) read.title = title;
  } else if (pending?.asked === "openings" && OPENING_COUNT_ANSWER.test(t.trim())) {
    read.openings = readOpeningCount(t.trim());
  }
  if ((update || (pending && !pending.close && !newPost && !pending.chooseUpdate)) && read.area === undefined) {
    const place = bareReplyPlace(update ? t.slice(update[0].length) : t);
    if (place !== undefined) read.area = place;
  }
  if (pending?.asked === "area" && !read.mode && Object.keys(read).every(field => field === "area")) {
    const area = exactPostingArea(t.replace(/^(?:in|at|near)\s+/i, "").replace(/[.!]+$/, ""));
    if (area) read.area = slug(area);
    else if (read.area !== undefined || parseReply(t).answer === "yes" || looksLikeTitle(t)) read.area = "";
  }
  if (!newPost && !update && !pending?.chooseUpdate && !Object.keys(read).length) {
    if (pending?.ready && (parseReply(t).answer === "yes" || QUALIFIED_YES_LEAD.test(t)) && postingReplyQualified(t, pending)) {
      return { draft: { ...pending, asks: (pending.asks ?? 0) + 1 }, text: POSTING_COPY.askChange, ready: true };
    }
    return undefined;
  }
  const { asked: _asked, ...merged }: PostingDraft = { ...base, ...read };
  const [need] = missing(merged);
  const questions = { title: POSTING_COPY.askTitle, pay: POSTING_COPY.askPay, openings: POSTING_COPY.askOpenings, area: POSTING_COPY.askArea };
  if (need) return { draft: { ...merged, asks: need === pending?.asked ? merged.asks : 0, asked: need }, text: questions[need], ready: false };
  const unchanged = pending?.ready && !newPost && !update && !pending.chooseUpdate && !postingDetailsChanged(t, pending);
  return { draft: unchanged ? { ...merged, asks: (merged.asks ?? 0) + 1 } : merged, text: POSTING_COPY.readBack(merged), ready: true };
}

/** The posting a confirmed draft saves (an update keeps what the draft does not change). A closed post is final: undefined. */
export function postingFromDraft(d: PostingDraft, managerId: MemberId, now: number, prev?: JobPosting): JobPosting | undefined {
  if (!d.id || (prev && prev.status !== "active")) return undefined;
  if (d.close) return prev ? { ...prev, status: "closed", closedReason: d.closeReason ?? "closed", updatedAt: now } : undefined;
  const title = d.title ?? prev?.title;
  const payMin = d.payMin ?? prev?.payMin, payMax = d.payMax ?? prev?.payMax;
  if (!title || payMin === undefined || payMax === undefined) return undefined;
  const mode = d.mode ?? prev?.mode ?? "onsite";
  const area = d.area ?? prev?.area;
  if (postingNeedsArea(false, mode === "remote", AREA_IDS.has(area ?? ""))) return undefined;
  const jobType = d.jobType ?? prev?.jobType;
  const timezone = d.timezone ?? prev?.timezone;
  return {
    // An unstated level saves as mid-level: the matcher builds no Hire
    // membership without a seniority, so the post would never be shown.
    id: d.id, managerId, title, family: d.family ?? prev?.family ?? slug(title), seniority: d.seniority ?? prev?.seniority ?? 3,
    ...(jobType ? { jobType } : {}), ...(timezone ? { timezone } : {}),
    openings: d.openings ?? prev?.openings ?? 1, payMin, payMax, mode, ...(area ? { area } : {}), ...(d.city ?? prev?.city ? { city: d.city ?? prev?.city } : {}),
    must: d.must ?? prev?.must ?? [], nice: d.nice ?? prev?.nice ?? [], ...((d.sponsors ?? prev?.sponsors) !== undefined ? { sponsors: (d.sponsors ?? prev?.sponsors)! } : {}),
    status: "active", createdAt: prev?.createdAt ?? now, updatedAt: now,
  };
}

/** Check a posting's fields (the staff API and the Network both call it). Undefined when valid. */
export function postingProblem(p: JobPosting): string | undefined {
  if (!/^[A-Za-z0-9_.-]{1,80}$/.test(p.id)) return "invalid_id";
  if (!p.title.trim() || p.title.length > 80) return "invalid_title";
  if (!Number.isInteger(p.openings) || !openingsInRange(p.openings)) return "invalid_openings";
  if (!Number.isFinite(p.payMin) || !Number.isFinite(p.payMax) || !payRangeAllowed(p.payMin, p.payMax)) return "pay_range_required";
  if (!["onsite", "hybrid", "remote"].includes(p.mode)) return "invalid_mode";
  if (!postingJobTypeAllowed(p.jobType !== undefined, p.jobType ?? "")) return "invalid_job_type";
  if (!postingTimezoneAllowed(p.timezone !== undefined, p.timezone ?? "")) return "invalid_timezone";
  if (postingNeedsArea(p.status !== "active", p.mode === "remote", AREA_IDS.has(p.area ?? ""))) return "missing_area";
  if (p.must.length > 12 || p.nice.length > 12 || p.must.some(m => !m.skill || !Number.isInteger(m.level) || m.level < 0 || m.level > 5)) return "invalid_skills";
  return undefined;
}

/**
 * The rows of a posting in the engine's own types (the snapshot reads the same shape from Postgres):
 * the intent and the manager's facets tagged `peon:posting:<id>`. The openings facet is matchable;
 * what a candidate may hear (title, pay, place, must-haves) is shareable.
 */
export function postingFacts(p: JobPosting): { intent: Intent; facets: Facet[] } {
  const tag = `${T.posting}${p.id}`;
  const f = (suffix: string, kind: Facet["kind"], value: string, tags: string[], scope: Facet["scope"] = "shareable"): Facet => ({
    id: `${p.id}-${suffix}`, memberId: p.managerId, kind, value, tags: [...tags, tag], scope, provenance: "said", confidence: 0.9, validFrom: p.createdAt, source: "chat", confirmedByMember: true,
  });
  // One row per skill (the facet id is unique): the highest stated level wins.
  const mustLevels = new Map<string, number>();
  for (const { skill, level } of p.must) mustLevels.set(skill, Math.max(level, mustLevels.get(skill) ?? level));
  // The posted headcount stays on a closed row; the seat projection (engine peonSeats) gives a closed posting no openings.
  const market: City = p.city ?? "nyc";
  const facets: Facet[] = [
    f("revision", "fact", "Posting revision", [
      `${T.postingUpdatedAt}${p.updatedAt}`,
      ...(p.status === "closed" && p.closedReason ? [`${T.postingClosedReason}${p.closedReason}`] : []),
    ], "agent_private"),
    f("role", "fact", `${p.title} role`, [
      `${T.family}${p.family}`,
      ...(p.seniority ? [`${T.seniority}${p.seniority}`] : []),
      ...(p.jobType ? [`${T.jobType}${p.jobType}`] : []),
    ]),
    f("pay", "fact", `Pay $${p.payMin}k-$${p.payMax}k`, [`${T.pay}${p.payMin}-${p.payMax}`]),
    f("mode", "fact", where(p.mode, p.area), [
      `${T.mode}${p.mode}`,
      `${T.market}${market}`,
      ...(p.area ? [`${T.area}${p.area}`] : []),
      ...(p.timezone ? [`${T.timezone}${p.timezone}`] : []),
    ]),
    ...[...mustLevels].map(([skill, level]) => f(`must-${skill}`, "skill", `Must have ${human(skill)}`, [`${T.must}${skill}:${level}`])),
    ...[...new Set(p.nice)].map(n => f(`nice-${n}`, "skill", `Nice to have ${human(n)}`, [`${T.nice}${n}`])),
    f("open", "fact", "Openings", [`${T.openings}${p.openings}`, `${T.urgency}2`, `${T.sponsors}${p.sponsors ? "yes" : "no"}`], "matchable"),
  ];
  const intent: Intent = { id: p.id, memberId: p.managerId, objective: `Hire: ${p.title}`, category: "professional" as Category, details: JOB_INTENT, horizonDays: 90, status: p.status, createdAt: p.createdAt };
  return { intent, facets };
}

/** A posting back from its rows (the intent and the facets tagged with its id). */
export function postingFromFacts(intent: Intent, facets: readonly Facet[]): JobPosting {
  const tags = facets.filter(f => f.tags.includes(`${T.posting}${intent.id}`)).flatMap(f => f.tags);
  const one = (prefix: string) => tags.find(t => t.startsWith(prefix))?.slice(prefix.length);
  const [payMin, payMax] = (one(T.pay) ?? "0-0").split("-").map(Number) as [number, number];
  const openings = Number(one(T.openings)?.trim() || "1");
  const seniority = one(T.seniority);
  const rawJobType = one(T.jobType);
  const jobType = rawJobType && (JOB_TYPES as readonly string[]).includes(rawJobType) ? rawJobType as BusinessJobType : undefined;
  const timezone = one(T.timezone);
  const updatedAt = Number(one(T.postingUpdatedAt));
  const closedReason = one(T.postingClosedReason);
  const marketRaw = one(T.market);
  const city = marketRaw && isCity(marketRaw) ? marketRaw : undefined;
  return {
    id: intent.id, managerId: intent.memberId, title: intent.objective.replace(/^Hire:\s*/i, ""), family: one(T.family) ?? slug(intent.objective),
    ...(seniority ? { seniority: Number(seniority) } : {}),
    ...(jobType ? { jobType } : {}),
    ...(timezone ? { timezone } : {}),
    openings: Number.isFinite(openings) ? openings : 1, payMin, payMax, mode: (one(T.mode) ?? "onsite") as PeonMode,
    ...(one(T.area) ? { area: one(T.area)! } : {}),
    ...(city ? { city } : {}),
    must: tags.filter(t => t.startsWith(T.must)).map(t => { const [s, l] = t.slice(T.must.length).split(":"); return { skill: s!, level: Number(l ?? 2) }; }),
    nice: tags.filter(t => t.startsWith(T.nice)).map(t => t.slice(T.nice.length)),
    ...(one(T.sponsors) ? { sponsors: one(T.sponsors) === "yes" } : {}),
    ...(intent.status !== "active" && (closedReason === "closed" || closedReason === "filled") ? { closedReason } : {}),
    status: intent.status === "active" ? "active" : "closed",
    createdAt: intent.createdAt, updatedAt: Number.isFinite(updatedAt) ? updatedAt : intent.createdAt,
  };
}

// ------------------------------------------------------------------ seat copy (the peon hooks, service/packs.ts)
/** What the seat copy needs of a job seat, read from the pack input (shareable posting facets only). */
export interface SeatJob { title: string; pay?: string; where?: string; must: { skill: string; level: number }[] }

export function seatJob(input: Pick<EngineInput, "facets" | "intents">, seat: MemberId): SeatJob {
  const intent = input.intents.find(i => i.memberId === seat && (i.details ?? "").startsWith(JOB_INTENT));
  const facets = input.facets.filter(f => f.memberId === seat);
  const tags = facets.flatMap(f => f.tags);
  const pay = tags.find(t => t.startsWith(T.pay))?.slice(T.pay.length).split("-");
  const mode = tags.find(t => t.startsWith(T.mode))?.slice(T.mode.length) as PeonMode | undefined;
  const area = tags.find(t => t.startsWith(T.area))?.slice(T.area.length);
  return {
    title: (intent?.objective ?? "").replace(/^Hire:\s*/i, "") || "a role",
    ...(pay?.length === 2 ? { pay: `$${pay[0]}k-$${pay[1]}k` } : {}), ...(mode ? { where: where(mode, area) } : {}),
    must: tags.filter(t => t.startsWith(T.must)).map(t => { const [s, l] = t.slice(T.must.length).split(":"); return { skill: s!, level: Number(l ?? 2) }; }),
  };
}

/** The must-have checks of a candidate for a seat (claimed or demonstrated levels; never a score). */
export function mustMarks(input: Pick<EngineInput, "facets">, candidate: MemberId, job: SeatJob): { skill: string; met: boolean }[] {
  const level = new Map<string, number>();
  for (const f of input.facets) if (f.memberId === candidate) for (const t of f.tags) {
    const m = /^peon:(?:skill|demonstrated):([^:]+):(\d)$/.exec(t);
    if (m) level.set(m[1]!, Math.max(level.get(m[1]!) ?? 0, Number(m[2])));
  }
  return job.must.map(m => ({ skill: m.skill, met: (level.get(m.skill) ?? -1) >= m.level }));
}

export const SEAT_COPY = {
  candidateProbeFallback: `A verified employer is hiring for a role that fits your search. Want me to put you forward? They see only a short summary, never your name, until they say yes too. ${NEVER_ASKS}`,
  managerProbeFallback: "A candidate for your posting said yes. Want an intro? Reply yes or no. You get their name only if you say yes.",
  hireRelayFallback: (other: string) => `Good news: you and ${other} both said yes to an intro. Write here and I'll pass it on.`,
  candidateProbe: (j: SeatJob) => `A verified employer is hiring: ${j.title}${j.pay ? `, ${j.pay}` : ""}${j.where ? `, ${j.where}` : ""}. Want me to put you forward? They see only a short summary, never your name, until they say yes too. ${NEVER_ASKS}`,
  managerProbe: (j: SeatJob, marks: { skill: string; met: boolean }[], startWeeks?: number) => {
    const met = marks.filter(m => m.met).length;
    const checks = marks.length ? ` Meets ${met} of ${marks.length} must-haves (${marks.map(m => `${human(m.skill)} ${m.met ? "yes" : "no"}`).join(", ")}).` : "";
    const start = startWeeks !== undefined ? ` Can start in ${plural(startWeeks, "week")}.` : "";
    return `A candidate said yes to your ${j.title} post.${checks}${start} Want an intro? Reply yes or no. You get their name only if you say yes.`;
  },
  candidateIntro: (j: SeatJob, manager: string) => `Good news: ${manager}, who is hiring for ${j.title}, said yes too. ${SEAT_RELAY_OPTION} ${NEVER_ASKS}`,
  managerIntro: (j: SeatJob, candidate: string) => `Intro: ${candidate} said yes to your ${j.title} post. ${SEAT_RELAY_OPTION}`,
  warmEmailCandidateIntro: (j: SeatJob, manager: string) =>
    `Good news: ${manager}, who is hiring for ${j.title}, said yes too. I sent a warm email intro so ${manager} can propose a chat. ${NEVER_ASKS}`,
  warmEmailManagerIntro: (j: SeatJob, candidate: string) =>
    `Warm intro sent: ${candidate} said yes to your ${j.title} post. Check your email; you have the ball to reply and propose an intro call.`,
  videoSlotIntro: (j: SeatJob, other: string, when: string, meetUrl: string) =>
    `Confirmed: you and ${other} are set for a video intro about ${j.title} on ${when}. Join link: ${meetUrl} — reply here if you need to reschedule.`,
  cofounderWarmEmailIntro: (other: string) =>
    `Good news: you and ${other} both said yes to a cofounder intro. I sent a warm email intro so you can take it from there.`,
  cofounderVideoSlotIntro: (other: string, when: string, meetUrl: string) =>
    `Confirmed: you and ${other} are set for a cofounder video intro on ${when}. Join link: ${meetUrl} — reply here if you need to reschedule.`,
  cofounderRelayIntro: (other: string) =>
    `Good news: you and ${other} both said yes to a cofounder intro. Write here and I'll pass it on, or ask me to share your number.`,
  workWarmEmailIntro: (other: string) =>
    `Good news: you and ${other} both said yes to an intro. I sent a warm email intro so you can take it from there.`,
  workVideoSlotIntro: (other: string, when: string, meetUrl: string) =>
    `Confirmed: you and ${other} are set for a video intro on ${when}. Join link: ${meetUrl} — reply here if you need to reschedule.`,
  workRelayIntro: (other: string) =>
    `Good news: you and ${other} both said yes to an intro. Write here and I'll pass it on, or ask me to share your number.`,
  workBounceCheck: (j: SeatJob, other: string) =>
    `Quick check: did the intro with ${other} about ${j.title} come through cleanly?`,
  workOutcomeCheckIn: (j: SeatJob, other: string) =>
    `Quick check-in: did you and ${other} connect about ${j.title}, and how did it go? Tell me if anything felt off.`,
  checkIn: (j: SeatJob, other: string) => `Did you and ${other} talk about the ${j.title} role? Tell me how it went, and tell me if anything felt off.`,
  postingClosed: "That job is no longer open, so I've stopped that intro. I'll keep looking for you.",
};

/** The seat of an opportunity, if the engine proposed it for a job seat (participants carry the seat id). */
export function seatIn(participants: readonly MemberId[]): MemberId | undefined { return participants.find(isSeatId); }
export { isSeatId, seatIdOf, seatOwnerOf, postingIdOf };
