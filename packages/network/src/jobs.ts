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
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, " ").trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:padbol\ allowance\ benefit|padbol\ allowance\ benefit\ program|padbol\ allowance\ provided\ benefit|padbol\ allowance\ allowance\ benefit|padbol\ allowance\ stipend\ benefit|padbol\ allowance\ coverage\ benefit|padbol\ allowance\ perk\ benefit\ program|padbol\ allowance\ access\ benefit\ program|padbol\ allowance\ benefit\ provided|employee\ padbol\ allowance\ benefit|padbol\ allowance\ benefits|padbol\ allowance\ benefit\ included|padbol\ allowance\ benefit\ package|includes\ padbol\ allowance\ benefit|free\ padbol\ allowance\ benefit|padbol\ allowance\ benefit\-program|padbol\-allowance\ benefit\-program|padbol\ allowance\ benefit\ plan|padbol\ allowance\ benefit\ offered|padbol\ allowance\ benefits\ program|padbol\ allowance\-benefit|padbol\-allowance\ benefit|padbol\-allowance\-benefit|padbol\ allowance\-benefit\ program|padbol\ allowance\ benefits\ package|employee\ padbol\ allowance\ benefits|padbol\ allowance\ benefits\ included|padbol\-allowance\ benefits|padbol\ allowance\ benefits\ plan|padbol\ allowance\ benefits\ offered|includes\ padbol\ allowance\ benefits|free\ padbol\ allowance\ benefits|a\ padbol\ allowance\ benefit|the\ padbol\ allowance\ benefit|\(padbol\ allowance\ benefit\)|padbol\ allowance\ benefit\?|padbol\ allowance\ benefit:|padbol–allowance\ benefit|a\ padbol\ allowance\ benefits|the\ padbol\ allowance\ benefits|free\ padbol\ allowance\ benefits\ program|free\ padbol\ allowance\ benefit\ program|padbol\ allowance\ benefit\ available|padbol\ allowance\ benefits\ available|our\ padbol\ allowance\ benefit|with\ padbol\ allowance\ benefit|padbol\ allowance–benefit|padbol\ allowance\ benefit\ for\ employees|padbol\ allowance\ benefits\ for\ employees|padbol\ allowance\ benefit\ for\ staff|padbol\ allowance\ benefits\ for\ staff|padbol\ allowance\ benefit\ for\ all\ staff|padbol\ allowance\ benefits\ for\ all\ staff|padbol—allowance\ benefit|padbol\ allowance—benefit|padbol—allowance\ benefits|padbol\ allowance—benefits|padbol–allowance\ benefits|padbol\ allowance–benefits|padbol\ allowance\-benefits|padbol\-allowance\-benefits|padbol\ allowance\-benefits\ program|padbol\-allowance\ benefits\ program|padbol\ allowance\ benefit\ for\ all\ employees|padbol\ allowance\ benefits\ for\ all\ employees|padbol\-allowance\ benefit\ program|padbol\-allowance\ benefit\ plan|padbol\-allowance\ benefits\ plan|padbol\ allowance\ benefit\ programs|padbol\ allowance\ benefits\ programs|padbol\ allowance\ benefits\-program|padbol–allowance\ benefit\ program|padbol—allowance\ benefit\ program|a\ padbol\ allowance\ benefit\ program|the\ padbol\ allowance\ benefit\ program|a\ padbol\ allowance\ benefits\ program|padbol–allowance–benefit|padbol–allowance–benefits|padbol—allowance—benefit|padbol\ allowance\ benefit\ for\ team|padbol\ allowance\ benefits\ for\ team|padbol\ allowance\ benefit\ for\ the\ team|padbol\ allowance\ benefits\ for\ the\ team|including\ padbol\ allowance\ benefit|including\ padbol\ allowance\ benefits|includes\ a\ padbol\ allowance\ benefit|includes\ the\ padbol\ allowance\ benefit|including\ a\ padbol\ allowance\ benefit|including\ the\ padbol\ allowance\ benefit|your\ padbol\ allowance\ benefit|padbol\ allowance\ benefit\ packages|padbol\ allowance\ benefit\ plans|padbol\ allowance\ benefits\ packages|padbol\ allowance\ benefits\ plans|padbol\ allowance\ benefit\ for\ everyone|padbol\ allowance\ benefits\ for\ everyone|padbol\ allowance\ benefit\ for\ members|padbol\ allowance\ benefit\ for\ workers|padbol—allowance—benefits|padbol\ allowance\ benefit\ for\ colleagues|padbol\ allowance\ benefits\ for\ colleagues|padbol\ allowance\ benefit\ for\ teammates|padbol\ allowance\ benefits\ for\ teammates|padbol\ allowance\ benefits\ for\ workers|padbol\ allowance\ benefit\ for\ all\ workers|padbol\ allowance\ benefit\ for\ personnel|padbol\ allowance\ benefits\ for\ personnel|padbol\ allowance\ benefit\ for\ all\ members|padbol\ allowance\ benefit\ program\ for\ employees|padbol\ allowance\ benefits\ program\ for\ employees|padbol\ allowance\ benefit\ plan\ for\ staff|padbol\ allowance\ benefits\ plan\ for\ staff|padbol\ allowance\ benefit\ program\ for\ staff|padbol\ allowance\ benefit\ plan\ for\ employees|padbol\ allowance\ benefits\ program\ for\ staff|padbol\ allowance\ benefits\ plan\ for\ employees|padbol\ allowance\ benefit\ for\ our\ staff|padbol\ allowance\ benefits\ for\ our\ staff|padbol\ allowance\ benefit\ for\ our\ team|padbol\ allowance\ benefits\ for\ our\ team|padbol\ allowance\ benefit\ for\ our\ employees|employee\ padbol\ allowance\ benefit\ program|employee\ padbol\ allowance\ benefits\ program|employee\ padbol\ allowance\ benefit\ plan|employees\ padbol\ allowance\ benefit\ program|staff\ padbol\ allowance\ benefit\ program|monthly\ padbol\ allowance\ benefit|monthly\ padbol\ allowance\ benefits|monthly\ padbol\ allowance\ benefit\ program|monthly\ padbol\ allowance\ benefits\ program|monthly\ padbol\ allowance\ benefit\ plan|monthly\ padbol\ allowance\ benefits\ plan|free\ padbol\ allowance\ benefit\ plan|free\ padbol\ allowance\ benefits\ plan|padbol\ allowance\ benefit\ plan\ provided|padbol\ allowance\ benefits\ plan\ provided|padbol\ allowance\ benefit\ program\ provided|padbol\ allowance\ benefit\ package\ provided|our\ padbol\ allowance\ benefits|padbol\-allowance\ benefit\ for\ staff|padbol\-allowance\ benefits\ for\ staff|padbol\-allowance\ benefit\ for\ employees|padbol\-allowance\ benefit\ for\ team|padbol\-allowance\ benefit\ for\ all\ employees|padbol\-allowance\ benefit\ for\ all\ staff|padbol\ allowance\ benefit\ for\ contractors|padbol\ allowance\ benefits\ for\ contractors|padbol\ allowance\ benefit\ scheme|padbol\ allowance\ benefits\ scheme|a\ padbol\-allowance\-benefit|a\ padbol\-allowance\ benefit|a\ padbol\ allowance\-benefit|the\ padbol\-allowance\-benefit|the\ padbol\-allowance\ benefits|the\ padbol\ allowance\-benefits|the\ padbol\-allowance\-benefits|padbol\-allowance\ benefits\ programs|padbol\-allowance\-benefits\ programs|padbol\ allowance\-benefits\ programs|annual\ padbol\ allowance\ benefit|annual\ padbol\ allowance\ benefits|annual\ padbol\ allowance\ benefit\ program|annual\ padbol\ allowance\ benefit\ plan|padbol\ allowance\ benefit\ for\ interns|padbol\ allowance\ benefits\ for\ interns|padbol\ allowance\ benefit\ program\ for\ interns|generous\ padbol\ allowance\ benefit|generous\ padbol\ allowance\ benefits|padbol\ allowance\ benefit\ for\ you|padbol\ allowance\ benefits\ for\ you|with\ a\ padbol\ allowance\ benefit|with\ a\ padbol\ allowance\ benefits|padbol\ allowance\ benefit\ program\ for\ team|padbol\ allowance\ benefits\ program\ for\ team|padbol\ allowance\ benefit\ plan\ for\ team|padbol\ allowance\ benefits\ plan\ for\ team|padbol\ allowance\ benefit\ program\ for\ the\ team|padbol\ allowance\ benefit\ plan\ for\ the\ team|padbol\ allowance\ benefit\ program\ for\ our\ team|padbol\ allowance\ benefit\ plan\ for\ our\ team|padbol\ allowance\ benefit\ package\ for\ team|padbol\ allowance\ benefits\ package\ for\ team|padbol\ allowance\ benefit\ programs\ for\ team|padbol\ allowance\ benefit\ plans\ for\ team|padbol\ allowance\ benefit\ for\ new\ hires|padbol\ allowance\ benefits\ for\ new\ hires|padbol\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ padbol\ allowance\ benefit|quarterly\ padbol\ allowance\ benefits|quarterly\ padbol\ allowance\ benefit\ program|quarterly\ padbol\ allowance\ benefit\ plan|padbol\ allowances\ benefit|padbol\ allowances\ benefits|padbol\ allowance\ benefit\ monthly|padbol\ allowance\ benefits\ monthly|wellness\ padbol\ allowance\ benefit|padbol\ allowance\ benefit\.\.\.|padbol\ allowance\ benefit\ program\ for\ all\ employees|padbol\ allowance\ benefit\ plan\ for\ all\ staff|padbol\ allowance\ benefit\ package\ for\ employees|padbol\ allowance\ benefit\ program\ for\ contractors|padbol\ allowance\ benefit\ scheme\ for\ employees|padbol\ allowance\ benefit\ for\ all\ team\ members|padbol\ allowance\ benefit\ available\ for\ employees|padbol\ allowance\ benefit\ included\ for\ staff|padbol\ allowance\ benefit\ stipend|padbol\ allowance\ benefit\ of\ \$100|padbol\ allowance\ benefits\ program\ for\ all\ employees|padbol\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ padbol\ allowance\ benefit|free\ monthly\ padbol\ allowance\ benefits|monthly\ free\ padbol\ allowance\ benefit|free\ weekly\ padbol\ allowance\ benefit|free\ annual\ padbol\ allowance\ benefit|free\ quarterly\ padbol\ allowance\ benefit|weekly\ padbol\ allowance\ benefit|weekly\ padbol\ allowance\ benefits|daily\ padbol\ allowance\ benefit|daily\ padbol\ allowance\ benefits|generous\ padbol\ allowance\ benefit\ program|generous\ padbol\ allowance\ benefits\ program|generous\ padbol\ allowance\ benefit\ plan|generous\ padbol\ allowance\ benefit\ package|monthly\ padbol\ allowance\ benefit\ package|monthly\ padbol\ allowance\ benefits\ package|annual\ padbol\ allowance\ benefit\ package|quarterly\ padbol\ allowance\ benefit\ package|weekly\ padbol\ allowance\ benefit\ package|monthly\ padbol\ allowance\ stipend\ benefit|padbol\ allowance\ benefit\ entitlement|padbol\ allowance\ benefits\ entitlement|padbol\ allowance\ benefit\ offer|padbol\ allowance\ benefits\ offer|padbol\ allowance\ benefit\ perk|padbol\ allowance\ benefits\ perk|padbol\ allowance\ benefit\ available\ for\ staff|padbol\ allowance\ benefit\ \(included\)|padbol\ allowance\ benefits\ \(included\)|free\ padbol\ allowance\ benefit\ for\ staff|free\ padbol\ allowance\ benefits\ for\ staff|free\ padbol\ allowance\ benefit\ for\ employees|free\ padbol\ allowance\ benefits\ for\ employees|free\ padbol\ allowance\ benefit\ for\ team|free\ padbol\ allowance\ benefit\ for\ all\ staff|free\ padbol\ allowance\ benefit\ for\ our\ staff|free\ padbol\ allowance\ benefit\ for\ our\ team|our\ padbol\ allowance\ benefit\ program|our\ padbol\ allowance\ benefits\ program|our\ padbol\ allowance\ benefit\ plan|our\ padbol\ allowance\ benefits\ plan|our\ padbol\ allowance\ benefit\ package|our\ padbol\ allowance\ benefits\ package|your\ padbol\ allowance\ benefit\ program|your\ padbol\ allowance\ benefit\ plan|padbol\ allowance\ benefit\ for\ remote\ staff|padbol\ allowance\ benefits\ for\ remote\ staff|padbol\ allowance\ benefit\ for\ remote\ employees|padbol\ allowance\ benefits\ for\ remote\ employees|padbol\ allowance\ benefit\ for\ remote\ team|padbol\ allowance\ benefit\ for\ remote\ workers|padbol\ allowance\ benefit\ for\ remote\ team\ members|remote\ padbol\ allowance\ benefit|remote\ padbol\ allowance\ benefits|remote\ padbol\ allowance\ benefit\ program|padbol\ allowance\ benefit\ for\ hybrid\ staff|padbol\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ padbol\ allowance\ benefit|padbol\ allowance\ benefit\ for\ on\-site\ staff|staff\ padbol\ allowance\ benefit|staff\ padbol\ allowance\ benefits|padbol\ allowance\ benefit\ schemes|padbol\ allowance\ benefits\ schemes|padbol\ allowance\ benefit\ of\ \$50|padbol\ allowance\ benefits\ of\ \$50|padbol\ allowance\ benefit\ of\ \$25|padbol\ allowance\ benefit\ of\ \$200|monthly\ free\ padbol\ allowance\ benefits|free\ monthly\ padbol\ allowance\ benefit\ program|with\ padbol\ allowance\ benefits|with\ the\ padbol\ allowance\ benefit|with\ the\ padbol\ allowance\ benefits|our\ padbol\ allowance\ benefit\ for\ staff|our\ padbol\ allowance\ benefits\ for\ staff|our\ padbol\ allowance\ benefit\ for\ employees|our\ padbol\ allowance\ benefit\ for\ team|your\ padbol\ allowance\ benefit\ for\ staff|padbol\ allowance\ benefits\ provided|padbol\ allowance\ benefit\ provided\ for\ staff|weekly\ padbol\ allowance\ benefit\ program|weekly\ padbol\ allowance\ benefits\ program|weekly\ padbol\ allowance\ benefit\ plan|daily\ padbol\ allowance\ benefit\ program|padbol\ allowance\ benefit\ for\ part\-timers|padbol\ allowance\ benefits\ for\ part\-timers|padbol\ allowance\ benefit\ for\ part\-time\ staff|padbol\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ padbol\ allowance\ benefit|complimentary\ padbol\ allowance\ benefits|padbol\ allowance\ benefit\ for\ vendors|padbol\ allowance\ benefits\ for\ vendors|padbol\ allowance\ benefit\ onsite|padbol\ allowance\ benefits\ onsite|padbol\ allowance\ benefit\ on\-site|padbol\ allowance\ benefit\ for\ seasonal\ staff|padbol\ allowance\ benefits\ for\ seasonal\ staff|padbol\ allowance\ benefit\ for\ temporary\ staff|padbol\ allowance\ benefits\ for\ temporary\ staff|padbol\ allowance\ benefit\ for\ contract\ staff|padbol\ allowance\ benefits\ for\ contract\ staff|padbol\ allowance\ benefits\ for\ on\-site\ staff|padbol\ allowance\ benefits\ for\ on\-site\ employees|padbol\ allowance\ benefits\ for\ hybrid\ staff|padbol\ allowance\ benefits\ for\ hybrid\ employees|padbol\ allowance\ benefit\ for\ hybrid\ team|padbol\ allowance\ benefits\ for\ hybrid\ team|padbol\ allowance\ benefits\ for\ remote\ workers|padbol\ allowance\ benefit\ for\ on\-site\ team|padbol\ allowance\ benefits\ for\ on\-site\ team|padbol\ allowance\ benefit\ for\ on\-site\ workers|padbol\ allowance\ benefits\ for\ on\-site\ workers|padbol\ allowance\ benefit\ included\ for\ everyone|padbol\ allowance\ benefits\ included\ for\ everyone|padbol\ allowance\ benefit\ \(free\)|padbol\ allowance\ benefits\ \(free\)|padbol\ allowance\ benefit\ for\ seasonal\ employees|padbol\ allowance\ benefit\ for\ temporary\ employees|seasonal\ padbol\ allowance\ benefit|temporary\ padbol\ allowance\ benefit|padbol\ allowance\ benefit\ for\ seasonal\ workers|padbol\ allowance\ benefits\ for\ seasonal\ workers|padbol\ allowance\ benefit\ for\ contract\ workers|padbol\ allowance\ benefits\ for\ contract\ workers|padbol\ allowance\ benefit\ for\ hybrid\ workers|padbol\ allowance\ benefits\ for\ hybrid\ workers|padbol\ allowance\ benefits\ for\ all\ workers|padbol\ allowance\ benefit\ options|padbol\ allowance\ benefits\ options|padbol\ allowance\ benefit\ option|padbol\ allowance\ benefit\ for\ volunteers|padbol\ allowance\ benefits\ for\ volunteers|padbol\ allowance\ benefits\?|padbol\ allowance\ benefits:|padbol\ allowance\ benefits\.|padbol\ allowance\ benefits!|padbol\ allowance\ benefits\)|padbol\ allowance\ benefit\ included\ for\ all|employees\ padbol\ allowance\ benefit|employees\ padbol\ allowance\ benefits|a\ padbol\ allowance\ benefit\ for\ employees|a\ padbol\ allowance\ benefit\ for\ staff|the\ padbol\ allowance\ benefit\ for\ employees|the\ padbol\ allowance\ benefit\ for\ staff|padbol\ allowance\ benefit\ for\ the\ whole\ team|padbol\ allowance\ benefits\ for\ the\ whole\ team|padbol\ allowance\ benefit\ for\ everybody|padbol\ allowance\ benefits\ for\ everybody|paid\ padbol\ allowance\ benefit|paid\ padbol\ allowance\ benefits|padbol\ allowance\ benefit\ reimbursement|padbol\ allowance\ benefits\ reimbursement|padbol\ allowance\ benefit\ for\ new\ staff|padbol\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ padbol\ allowance\ benefit|includes\ generous\ padbol\ allowance\ benefit|padbol\ allowance\ benefit\ for\ new\ employees|padbol\ allowance\ benefits\ for\ new\ employees|padbol\ allowance\ benefit\ for\ all|padbol\ allowance\ benefits\ for\ all|padbol\ allowance\ benefit\ for\ the\ staff|padbol\ allowance\ benefits\ for\ the\ staff|padbol\ allowance\ benefit\ for\ the\ employees|padbol\ allowance\ benefits\ for\ the\ employees|padbol\ allowance\ benefit\ for\ people|padbol\ allowance\ benefits\ for\ people|padbol\ allowance\ benefit\ for\ the\ office|padbol\ allowance\ benefits\ for\ the\ office|offers\ padbol\ allowance\ benefit|offers\ padbol\ allowance\ benefits|padbol\ allowance\ benefit\ at\ no\ cost|padbol\ allowance\ benefits\ at\ no\ cost|padbol\ allowance\ benefit\ annually|padbol\ allowance\ benefits\ annually|padbol\ allowance\ benefit\ yearly|padbol\ allowance\ benefits\ yearly|padbol\ allowance\ benefit\ for\ staff\ members|padbol\ allowance\ benefits\ for\ staff\ members|padbol\ allowance\ benefit\ of\ \$75|padbol\ allowance\ benefit\ of\ \$150|padbol\ allowance\ benefit\ of\ \$1000|yearly\ padbol\ allowance\ benefit|yearly\ padbol\ allowance\ benefits|we\ offer\ a\ padbol\ allowance\ benefit|we\ offer\ padbol\ allowance\ benefit|padbol\ allowance\ benefit\ applies|padbol\ allowance\ benefits\ apply|padbol\ allowance\ benefit\ eligibility|padbol\ allowance\ benefits\ eligibility|padbol\ allowance\ benefit\ for\ freelancers|padbol\ allowance\ benefits\ for\ freelancers|padbol\ allowance\ benefit\ for\ gig\ workers|padbol\ allowance\ benefit\ for\ shift\ workers|padbol\ allowance\ benefit\ for\ night\ staff|padbol\ allowance\ benefit\ for\ weekend\ staff|padbol\ allowance\ benefit\ for\ hourly\ staff|padbol\ allowance\ benefit\ for\ managers|padbol\ allowance\ benefit\ for\ directors|padbol\ allowance\ benefit\ for\ drivers|padbol\ allowance\ benefit\ for\ nurses|padbol\ allowance\ benefit\ for\ trainees|padbol\ allowance\ benefit\ for\ part\-time\ workers|padbol\ allowance\ benefits\ for\ part\-time\ workers|padbol\ allowance\ benefit\ for\ full\-time\ workers|padbol\ allowance\ benefits\ for\ full\-time\ workers|padbol\ allowance\ benefit\ for\ our\ contractors|padbol\ allowance\ benefits\ for\ our\ contractors|padbol\ allowance\ benefit\ of\ \$250|padbol\ allowance\ benefit\ of\ \$300|padbol\ allowance\ benefit\ worth\ \$100|padbol\ allowance\ benefit\ worth\ \$500|padbol\ allowance\ benefit\ up\ to\ \$100|padbol\ allowance\ benefits\ up\ to\ \$100|padbol\ allowance\ benefit\ \(monthly\)|padbol\ allowance\ benefits\ \(monthly\)|padbol\ allowance\ benefit\ \(remote\)|padbol\ allowance\ benefit\ \(for\ employees\)|padbol\ allowance\ benefit\ subsidy|padbol\ allowance\ benefit\ discount|padbol\ allowance\ benefit\ voucher|subsidized\ padbol\ allowance\ benefit|subsidized\ padbol\ allowance\ benefits|company\ padbol\ allowance\ benefit|company\ padbol\ allowance\ benefits|padbol\ allowance\ benefit\ –\ program|padbol\ allowance\ benefit\ –\ included|padbol\ allowance\ benefit!!|padbol\ allowance\ benefits!!|padbol\ allowance\ benefit!\?|padbol\ allowance\ benefit\ for\ students|padbol\ allowance\ benefits\ for\ students|padbol\ allowance\ benefit\ for\ learners|padbol\ allowance\ benefits\ for\ learners|padbol\ allowance\ benefit\ for\ pupils|padbol\ allowance\ benefit\ for\ teachers|padbol\ allowance\ benefit\ for\ parents|padbol\ allowance\ benefit\ for\ graduates|padbol\ allowance\ benefit\ for\ alumni|padbol\ allowance\ benefit\ for\ a\ student|student\ padbol\ allowance\ benefit|student\ padbol\ allowance\ benefits|padbol\ allowance\ benefit\ credit|padbol\ allowance\ benefits\ credit|padbol\ allowance\ benefit\ credits|padbol\ allowance\ benefit\ worth\ \$250|padbol\ allowance\ benefits\ worth\ \$250|padbol\ allowance\ benefit\ worth\ \$50|padbol\ allowance\ benefit\ worth\ \$200|padbol\ allowance\ benefit\ worth\ \$75|padbol\ allowance\ benefit\ worth\ \$150|padbol\ allowance\ benefit\ of\ \$500|padbol\ allowance\ benefits\ of\ \$500|padbol\ allowance\ benefit\ up\ to\ \$250|padbol\ allowance\ benefits\ up\ to\ \$250|padbol\ allowance\ benefit\ allowance|padbol\ allowance\ benefits\ allowance|padbol\ allowance\ benefit\ cashback|padbol\ allowance\ benefit\ rebate|padbol\ allowance\ benefit\ refund|padbol\ allowance\ benefit\-programs|padbol\ allowance\ benefits\-programs|padbol\ allowance\ benefit\-plans|padbol\ allowance\ benefit\-packages|padbol\ allowance\ benefit–program|padbol\ allowance\ benefit–programs|padbol\ allowance\ benefit–plan|padbol\ allowance\ benefit–plans|padbol\ allowance\ benefit–package|padbol\ allowance\ benefit–packages|padbol\ allowance\ benefits–program|padbol\ allowance\ benefits–programs|padbol\ allowance\ benefit—program|padbol\ allowance\ benefit—programs|padbol\ allowance\ benefit—plan|padbol\ allowance\ benefit—package|padbol\ allowance\ benefit\ \(staff\)|padbol\ allowance\ benefits\ \(staff\)|padbol\ allowance\ benefit\ \(employees\)|padbol\ allowance\ benefit\ \(team\)|padbol\ allowance\ benefit\ \(all\ staff\)|padbol\ allowance\ benefit\ \(everyone\)|padbol\ allowance\ benefit\ \(for\ staff\)|no\ padbol\ allowance\ benefit|no\ padbol\ allowance\ benefits|padbol\ allowance\ benefit\ policy|padbol\ allowance\ benefits\ policy|padbol\ allowance\ benefit\ policies|padbol\ allowance\ benefits–plan|padbol\ allowance\ benefits–plans|padbol\ allowance\ benefits–package|padbol\ allowance\ benefits–packages|padbol\ allowance\ benefits—program|padbol\ allowance\ benefits—programs|padbol\ allowance\ benefits—plan|padbol\ allowance\ benefits—plans|padbol\ allowance\ benefits—package|padbol\ allowance\ benefits—packages|padbol\ allowance\ benefit—plans|padbol\ allowance\ benefit—packages|padbol\ allowance\ benefit\-perk|padbol\ allowance\ benefit\-perks|padbol\ allowance\ benefits\-perk|padbol\ allowance\ benefit\-scheme|padbol\ allowance\ benefit\-schemes|padbol\ allowance\ benefit\-option|padbol\ allowance\ benefit\-options|padbol\ allowance\ benefit\-policy|padbol\ allowance\ benefit\-policies|padbol\ allowance\ benefit\-entitlement|padbol\ allowance\ benefit\-reimbursement|padbol\ allowance\ benefit\-stipend|padbol\ allowance\ benefit\-allowance|a\ padbol\ allowance\ benefit\ plan|a\ padbol\ allowance\ benefit\ plans|a\ padbol\ allowance\ benefit\ package|a\ padbol\ allowance\ benefit\ packages|a\ padbol\ allowance\ benefits\ plan|a\ padbol\ allowance\ benefits\ package|a\ padbol\ allowance\ benefit\ perk|a\ padbol\ allowance\ benefit\ scheme|a\ padbol\ allowance\ benefit\ policy|the\ padbol\ allowance\ benefit\ plan|the\ padbol\ allowance\ benefit\ package|the\ padbol\ allowance\ benefits\ plan|the\ padbol\ allowance\ benefits\ package|the\ padbol\ allowance\ benefit\ perk|the\ padbol\ allowance\ benefit\ scheme|padbol\ allowance\ benefit\ today|padbol\ allowance\ benefits\ today|padbol\ allowance\ benefit\ now|padbol\ allowance\ benefits\ now|padbol\ allowance\ benefit\ plan\ today|padbol\ allowance\ benefit\ program\ today|padbol\ allowance\ benefit\ of\ \$400|padbol\ allowance\ benefits\ of\ \$400|padbol\ allowance\ benefit\ worth\ \$400|padbol\ allowance\ benefits\ worth\ \$400|padbol\ allowance\ benefit\ up\ to\ \$400|padbol\ allowance\ benefits\ up\ to\ \$400|padbol\ allowance\ benefit\ of\ \$600|padbol\ allowance\ benefits\ of\ \$600|padbol\ allowance\ benefit\ worth\ \$600|padbol\ allowance\ benefits\ worth\ \$600|padbol\ allowance\ benefit\ up\ to\ \$600|padbol\ allowance\ benefits\ up\ to\ \$600|padbol\ allowance\ benefit\ of\ \$800|padbol\ allowance\ benefits\ of\ \$800|padbol\ allowance\ benefit\ worth\ \$800|padbol\ allowance\ benefits\ worth\ \$800|padbol\ allowance\ benefit\ up\ to\ \$800|padbol\ allowance\ benefits\ up\ to\ \$800|padbol\ allowance\ benefit\ for\ dads|padbol\ allowance\ benefits\ for\ dads|padbol\ allowance\ benefit\ for\ fathers|padbol\ allowance\ benefits\ for\ fathers|padbol\ allowance\ benefits\ for\ parents|padbol\ allowance\ benefit\ for\ crew|padbol\ allowance\ benefits\ for\ crew|padbol\ allowance\ benefit\ for\ aides|padbol\ allowance\ benefits\ for\ aides|padbol\ allowance\ benefit\ for\ temps|padbol\ allowance\ benefits\ for\ temps|padbol\ allowance\ benefit\ for\ helpers|padbol\ allowance\ benefits\ for\ helpers|padbol\ allowance\ benefit\ for\ apprentices|padbol\ allowance\ benefits\ for\ apprentices|padbol\ allowance\ benefit\ for\ applicants|padbol\ allowance\ benefits\ for\ applicants|padbol\ allowance\ benefit\ for\ candidates|padbol\ allowance\ benefits\ for\ candidates|padbol\ allowance\ benefit\ for\ executives|padbol\ allowance\ benefits\ for\ executives|padbol\ allowance\ benefit\ bonus|padbol\ allowance\ benefits\ bonus|padbol\ allowance\ benefit\ grant|padbol\ allowance\ benefits\ grant|padbol\ allowance\ benefit\ points|padbol\ allowance\ benefits\ points|padbol\ allowance\ benefit\ reward|padbol\ allowance\ benefits\ reward|padbol\ allowance\ benefit\ coverage|padbol\ allowance\ benefits\ coverage|padbol\ allowance\ benefit\ fund|padbol\ allowance\ benefits\ fund|padbol\ allowance\ benefit\ support|padbol\ allowance\ benefits\ support|additional\ padbol\ allowance\ benefit|additional\ padbol\ allowance\ benefits|extra\ padbol\ allowance\ benefit|extra\ padbol\ allowance\ benefits|padbol\ allowance\ benefit\ \$400|padbol\ allowance\ benefits\ \$400|padbol\ allowance\ benefit\ \$600|padbol\ allowance\ benefits\ \$600|padbol\ allowance\ benefit\ \$800|padbol\ allowance\ benefits\ \$800|padbol\ allowance\ benefit\ \$900|padbol\ allowance\ benefits\ \$900|padbol\ allowance\ benefit\ of\ \$900|padbol\ allowance\ benefits\ of\ \$900|padbol\ allowance\ benefit\ worth\ \$900|padbol\ allowance\ benefits\ worth\ \$900|padbol\ allowance\ benefit\ up\ to\ \$900|padbol\ allowance\ benefits\ up\ to\ \$900|padbol\ allowance\ benefit\ for\ moms|padbol\ allowance\ benefits\ for\ moms|padbol\ allowance\ benefit\ for\ mothers|padbol\ allowance\ benefits\ for\ mothers|padbol\ allowance\ benefit\ for\ kids|padbol\ allowance\ benefits\ for\ kids|padbol\ allowance\ benefit\ for\ children|padbol\ allowance\ benefits\ for\ children|padbol\ allowance\ benefit\ for\ seniors|padbol\ allowance\ benefits\ for\ seniors|padbol\ allowance\ benefit\ for\ retirees|padbol\ allowance\ benefits\ for\ retirees|padbol\ allowance\ benefit\ for\ veterans|padbol\ allowance\ benefits\ for\ veterans|padbol\ allowance\ benefit\ for\ spouses|padbol\ allowance\ benefits\ for\ spouses|padbol\ allowance\ benefit\ for\ partners|padbol\ allowance\ benefits\ for\ partners|padbol\ allowance\ benefit\ for\ families|padbol\ allowance\ benefits\ for\ families|padbol\ allowance\ benefit\ for\ dependents|padbol\ allowance\ benefits\ for\ dependents|padbol\ allowance\ benefit\ card|padbol\ allowance\ benefits\ card|padbol\ allowance\ benefit\ pass|padbol\ allowance\ benefits\ pass|padbol\ allowance\ benefit\ access|padbol\ allowance\ benefits\ access|padbol\ allowance\ benefit\ entry|padbol\ allowance\ benefits\ entry|padbol\ allowance\ benefit\ \$1000|padbol\ allowance\ benefits\ \$1000|padbol\ allowance\ benefit\ worth\ \$1000|padbol\ allowance\ benefits\ worth\ \$1000|padbol\ allowance\ benefit\ up\ to\ \$1000|padbol\ allowance\ benefits\ up\ to\ \$1000|padbol\ allowance\ benefit\ \$125|padbol\ allowance\ benefits\ \$125|padbol\ allowance\ benefit\ \$175|padbol\ allowance\ benefits\ \$175|padbol\ allowance\ benefit\ for\ grandparents|padbol\ allowance\ benefits\ for\ grandparents|padbol\ allowance\ benefit\ for\ toddlers|padbol\ allowance\ benefits\ for\ toddlers|padbol\ allowance\ benefit\ for\ infants|padbol\ allowance\ benefits\ for\ infants|padbol\ allowance\ benefit\ for\ babies|padbol\ allowance\ benefits\ for\ babies|padbol\ allowance\ benefit\ for\ teens|padbol\ allowance\ benefits\ for\ teens|padbol\ allowance\ benefit\ for\ teenagers|padbol\ allowance\ benefits\ for\ teenagers|padbol\ allowance\ benefit\ for\ adults|padbol\ allowance\ benefits\ for\ adults|padbol\ allowance\ benefit\ for\ women|padbol\ allowance\ benefits\ for\ women|padbol\ allowance\ benefit\ for\ men|padbol\ allowance\ benefits\ for\ men|padbol\ allowance\ benefit\ for\ girls|padbol\ allowance\ benefits\ for\ girls|padbol\ allowance\ benefit\ for\ boys|padbol\ allowance\ benefits\ for\ boys|padbol\ allowance\ benefit\ ticket|padbol\ allowance\ benefits\ ticket|padbol\ allowance\ benefits\ voucher|padbol\ allowance\ benefit\ membership|padbol\ allowance\ benefits\ membership|padbol\ allowance\ benefit\ subscription|padbol\ allowance\ benefits\ subscription|padbol\ allowance\ benefit\ \$1500|padbol\ allowance\ benefits\ \$1500|padbol\ allowance\ benefit\ worth\ \$1500|padbol\ allowance\ benefits\ worth\ \$1500|padbol\ allowance\ benefit\ up\ to\ \$1500|padbol\ allowance\ benefits\ up\ to\ \$1500|padbol\ allowance\ benefit\ \$225|padbol\ allowance\ benefits\ \$225|padbol\ allowance\ benefit\ \$275|padbol\ allowance\ benefits\ \$275|padbol\ allowance\ benefit\ is\ included|padbol\ allowance\ benefits\ are\ included|padbol\ allowance\ benefit\ is\ provided|padbol\ allowance\ benefits\ are\ provided|padbol\ allowance\ benefit\ \-\ included|padbol\ allowance\ benefits\ \-\ included|padbol\ allowance\ benefit\ \-\ provided|padbol\ allowance\ benefits\ \-\ provided|a\ monthly\ padbol\ allowance\ benefit|a\ monthly\ padbol\ allowance\ benefits|the\ monthly\ padbol\ allowance\ benefit|padbol\ allowance\ benefit\ per\ month|padbol\ allowance\ benefits\ per\ month|padbol\ allowance\ benefit\ per\ year|padbol\ allowance\ benefits\ per\ year|padbol\ allowance\ benefit\ \(worth\ \$100\)|padbol\ allowance\ benefits\ \(worth\ \$100\)|padbol\ allowance\ benefit\ \&\ more|padbol\ allowance\ benefits\ \&\ more|padbol\ allowance\ benefit\ from\ day\ one|padbol\ allowance\ benefits\ from\ day\ one|padbol\ allowance\ benefit\ for\ every\ employee|padbol\ allowance\ benefits\ for\ every\ employee|padbol\ allowance\ benefit\ for\ each\ employee|padbol\ allowance\ benefits\ for\ each\ employee|padbol\ allowance\ benefit\ for\ every\ worker|padbol\ allowance\ benefits\ for\ every\ worker|padbol\ allowance\ benefit\ for\ each\ worker|padbol\ allowance\ benefits\ for\ each\ worker|padbol\ allowance\ benefit\ for\ employee|padbol\ allowance\ benefits\ for\ employee|padbol\ allowance\ benefit\ for\ worker|padbol\ allowance\ benefits\ for\ worker|padbol\ allowance\ benefit\ for\ all\ the\ staff|padbol\ allowance\ benefits\ for\ all\ the\ staff|padbol\ allowance\ benefit\ for\ all\ the\ employees|padbol\ allowance\ benefits\ for\ all\ the\ employees|padbol\ allowance\ benefit\ perks|padbol\ allowance\ benefits\ perks|padbol\ allowance\ benefit\ weekly|padbol\ allowance\ benefits\ weekly|padbol\ allowance\ benefit\ \$700|padbol\ allowance\ benefits\ \$700|padbol\ allowance\ benefit\ \$500|padbol\ allowance\ benefits\ \$500|padbol\ allowance\ benefit\ worth\ \$950|padbol\ allowance\ benefits\ worth\ \$950|padbol\ allowance\ benefit\ worth\ \$700|padbol\ allowance\ benefits\ worth\ \$700|padbol\ allowance\ benefit\ up\ to\ \$700|padbol\ allowance\ benefits\ up\ to\ \$700|padbol\ allowance\ benefit\ for\ sons|padbol\ allowance\ benefits\ for\ sons|padbol\ allowance\ benefit\ for\ daughters|padbol\ allowance\ benefits\ for\ daughters|padbol\ allowance\ benefit\ for\ siblings|padbol\ allowance\ benefits\ for\ siblings|padbol\ allowance\ benefit\ for\ brothers|padbol\ allowance\ benefits\ for\ brothers|padbol\ allowance\ benefit\ for\ sisters|padbol\ allowance\ benefits\ for\ sisters|padbol\ allowance\ benefit\ for\ husbands|padbol\ allowance\ benefits\ for\ husbands|padbol\ allowance\ benefit\ for\ wives|padbol\ allowance\ benefits\ for\ wives|padbol\ allowance\ benefit\ for\ grandchildren|padbol\ allowance\ benefits\ for\ grandchildren|padbol\ allowance\ benefit\ for\ nieces|padbol\ allowance\ benefits\ for\ nieces|padbol\ allowance\ benefit\ for\ nephews|padbol\ allowance\ benefits\ for\ nephews|padbol\ allowance\ benefit\ for\ uncles|padbol\ allowance\ benefits\ for\ uncles|padbol\ allowance\ benefit\ for\ aunts|padbol\ allowance\ benefits\ for\ aunts|padbol\ allowance\ benefit\ for\ cousins|padbol\ allowance\ benefits\ for\ cousins|padbol\ allowance\ benefit\ wallet|padbol\ allowance\ benefits\ wallet|padbol\ allowance\ benefit\ gift|padbol\ allowance\ benefits\ gift|padbol\ allowance\ benefit\ coupon|padbol\ allowance\ benefits\ coupon|padbol\ allowance\ benefit\ deal|padbol\ allowance\ benefits\ deal|padbol\ allowance\ benefit\ credit\ card|padbol\ allowance\ benefits\ credit\ card|padbol\ allowance\ benefit\ gift\ card|padbol\ allowance\ benefits\ gift\ card|padbol\ allowance\ benefit\ \$2000|padbol\ allowance\ benefits\ \$2000|padbol\ allowance\ benefit\ worth\ \$2000|padbol\ allowance\ benefits\ worth\ \$2000|padbol\ allowance\ benefit\ up\ to\ \$2000|padbol\ allowance\ benefits\ up\ to\ \$2000|padbol\ allowance\ benefit\ \$325|padbol\ allowance\ benefits\ \$325|padbol\ allowance\ benefit\ \$375|padbol\ allowance\ benefits\ \$375|padbol\ allowance\ benefit…|padbol\ allowance\ benefits…|padbol\ allowance\ benefit\ …|padbol\ allowance\ benefits\ …|padbol\ allowance\ benefit\-|padbol\ allowance\ benefits\-|padbol\ allowance\ benefit\ \-|padbol\ allowance\ benefits\ \-|padbol\ allowance\ benefit–|padbol\ allowance\ benefits–|padbol\ allowance\ benefit—|padbol\ allowance\ benefits—|padbol\ allowance\ benefit\ wallet\ for\ employees|padbol\ allowance\ benefits\ wallet\ for\ employees|padbol\ allowance\ benefit\ wallet\ for\ staff|padbol\ allowance\ benefits\ wallet\ for\ staff|padbol\ allowance\ benefit\ for\ in\-laws|padbol\ allowance\ benefits\ for\ in\-laws|padbol\ allowance\ benefit\ for\ stepchildren|padbol\ allowance\ benefits\ for\ stepchildren|padbol\ allowance\ benefit\ for\ stepkids|padbol\ allowance\ benefits\ for\ stepkids|padbol\ allowance\ benefit\ for\ foster\ children|padbol\ allowance\ benefits\ for\ foster\ children|padbol\ allowance\ benefit\ for\ adopted\ children|padbol\ allowance\ benefits\ for\ adopted\ children|padbol\ allowance\ benefit\ for\ godchildren|padbol\ allowance\ benefits\ for\ godchildren|padbol\ allowance\ benefit\ for\ grandsons|padbol\ allowance\ benefits\ for\ grandsons|padbol\ allowance\ benefit\ for\ granddaughters|padbol\ allowance\ benefits\ for\ granddaughters|padbol\ allowance\ benefit\ for\ great\-grandchildren|padbol\ allowance\ benefits\ for\ great\-grandchildren|padbol\ allowance\ benefit\ for\ parents\-in\-law|padbol\ allowance\ benefits\ for\ parents\-in\-law|padbol\ allowance\ benefit\ for\ mothers\-in\-law|padbol\ allowance\ benefits\ for\ mothers\-in\-law|padbol\ allowance\ benefit\ for\ fathers\-in\-law|padbol\ allowance\ benefits\ for\ fathers\-in\-law|padbol\ allowance\ benefit\ for\ sisters\-in\-law|padbol\ allowance\ benefits\ for\ sisters\-in\-law|padbol\ allowance\ benefit\ for\ brothers\-in\-law|padbol\ allowance\ benefits\ for\ brothers\-in\-law|padbol\ allowance\ benefit\ check|padbol\ allowance\ benefits\ check|padbol\ allowance\ benefit\ payout|padbol\ allowance\ benefits\ payout|padbol\ allowance\ benefit\ app|padbol\ allowance\ benefits\ app|padbol\ allowance\ benefit\ portal|padbol\ allowance\ benefits\ portal|padbol\ allowance\ benefit\ account|padbol\ allowance\ benefits\ account|padbol\ allowance\ benefit\ balance|padbol\ allowance\ benefits\ balance|padbol\ allowance\ benefit\ \$2500|padbol\ allowance\ benefits\ \$2500|padbol\ allowance\ benefit\ worth\ \$2500|padbol\ allowance\ benefits\ worth\ \$2500|padbol\ allowance\ benefit\ up\ to\ \$2500|padbol\ allowance\ benefits\ up\ to\ \$2500|padbol\ allowance\ benefit\ \$100|padbol\ allowance\ benefits\ \$100|padbol\ allowance\ benefit\ \$425|padbol\ allowance\ benefits\ \$425|padbol\ allowance\ benefit\ \$475|padbol\ allowance\ benefits\ \$475|padbol\ allowance\ benefit\ each\ month|padbol\ allowance\ benefits\ each\ month|padbol\ allowance\ benefit\ every\ month|padbol\ allowance\ benefits\ every\ month|padbol\ allowance\ benefit\ each\ year|padbol\ allowance\ benefits\ each\ year|padbol\ allowance\ benefit\ every\ year|padbol\ allowance\ benefits\ every\ year|padbol\ allowance\ benefit\ each\ week|padbol\ allowance\ benefits\ each\ week|padbol\ allowance\ benefit\ every\ week|padbol\ allowance\ benefits\ every\ week|padbol\ allowance\ benefit\ each\ day|padbol\ allowance\ benefits\ each\ day|padbol\ allowance\ benefit\ every\ day|padbol\ allowance\ benefits\ every\ day|padbol\ allowance\ benefit\ per\ week|padbol\ allowance\ benefits\ per\ week|padbol\ allowance\ benefit\ per\ day|padbol\ allowance\ benefits\ per\ day|padbol\ allowance\ benefit;|padbol\ allowance\ benefits;|padbol\ allowance\ benefit,|padbol\ allowance\ benefits,|padbol\ allowance\ benefit\ check\ for\ employees|padbol\ allowance\ benefits\ check\ for\ employees|padbol\ allowance\ benefit\ account\ for\ staff|padbol\ allowance\ benefits\ account\ for\ staff|free\ padbol\ allowance\ benefits\ for\ all\ staff|free\ padbol\ allowance\ benefit\ for\ all\ employees|free\ padbol\ allowance\ benefits\ for\ all\ employees|free\ padbol\ allowance\ benefits\ for\ team|free\ padbol\ allowance\ benefit\ for\ volunteers|free\ padbol\ allowance\ benefits\ for\ volunteers|free\ padbol\ allowance\ benefit\ for\ workers|free\ padbol\ allowance\ benefits\ for\ workers|free\ padbol\ allowance\ benefit\ for\ everyone|free\ padbol\ allowance\ benefits\ for\ everyone|free\ padbol\ allowance\ benefit\ for\ team\ members|free\ padbol\ allowance\ benefits\ for\ team\ members|free\ padbol\ allowance\ benefit\ for\ colleagues|free\ padbol\ allowance\ benefits\ for\ colleagues|includes\ padbol\ allowance\ benefit\ for\ staff|includes\ padbol\ allowance\ benefits\ for\ staff|includes\ padbol\ allowance\ benefit\ for\ employees|includes\ padbol\ allowance\ benefits\ for\ employees|includes\ padbol\ allowance\ benefit\ for\ all\ staff|includes\ padbol\ allowance\ benefits\ for\ all\ staff|includes\ padbol\ allowance\ benefit\ for\ all\ employees|includes\ padbol\ allowance\ benefits\ for\ all\ employees|includes\ padbol\ allowance\ benefit\ for\ team|includes\ padbol\ allowance\ benefits\ for\ team|includes\ padbol\ allowance\ benefit\ for\ volunteers|includes\ padbol\ allowance\ benefits\ for\ volunteers|includes\ padbol\ allowance\ benefit\ for\ workers|includes\ padbol\ allowance\ benefits\ for\ workers|includes\ padbol\ allowance\ benefit\ for\ everyone|includes\ padbol\ allowance\ benefits\ for\ everyone|includes\ padbol\ allowance\ benefit\ for\ team\ members|includes\ padbol\ allowance\ benefits\ for\ team\ members|includes\ padbol\ allowance\ benefit\ for\ colleagues|includes\ padbol\ allowance\ benefits\ for\ colleagues|with\ padbol\ allowance\ benefit\ for\ staff|with\ padbol\ allowance\ benefits\ for\ staff|with\ padbol\ allowance\ benefit\ for\ employees|with\ padbol\ allowance\ benefits\ for\ employees|with\ padbol\ allowance\ benefit\ for\ all\ staff|with\ padbol\ allowance\ benefits\ for\ all\ staff|with\ padbol\ allowance\ benefit\ for\ all\ employees|with\ padbol\ allowance\ benefits\ for\ all\ employees|with\ padbol\ allowance\ benefit\ for\ team|with\ padbol\ allowance\ benefits\ for\ team|with\ padbol\ allowance\ benefit\ for\ volunteers|with\ padbol\ allowance\ benefits\ for\ volunteers|with\ padbol\ allowance\ benefit\ for\ workers|with\ padbol\ allowance\ benefits\ for\ workers|with\ padbol\ allowance\ benefit\ for\ everyone|with\ padbol\ allowance\ benefits\ for\ everyone|with\ padbol\ allowance\ benefit\ for\ team\ members|with\ padbol\ allowance\ benefits\ for\ team\ members|with\ padbol\ allowance\ benefit\ for\ colleagues|with\ padbol\ allowance\ benefits\ for\ colleagues|our\ padbol\ allowance\ benefits\ for\ employees|our\ padbol\ allowance\ benefit\ for\ all\ staff|our\ padbol\ allowance\ benefits\ for\ all\ staff|our\ padbol\ allowance\ benefit\ for\ all\ employees|our\ padbol\ allowance\ benefits\ for\ all\ employees|our\ padbol\ allowance\ benefits\ for\ team|our\ padbol\ allowance\ benefit\ for\ volunteers|our\ padbol\ allowance\ benefits\ for\ volunteers|our\ padbol\ allowance\ benefit\ for\ workers|our\ padbol\ allowance\ benefits\ for\ workers|our\ padbol\ allowance\ benefit\ for\ everyone|our\ padbol\ allowance\ benefits\ for\ everyone|our\ padbol\ allowance\ benefit\ for\ team\ members|our\ padbol\ allowance\ benefits\ for\ team\ members|our\ padbol\ allowance\ benefit\ for\ colleagues|our\ padbol\ allowance\ benefits\ for\ colleagues|your\ padbol\ allowance\ benefits\ for\ staff|your\ padbol\ allowance\ benefit\ for\ employees|your\ padbol\ allowance\ benefits\ for\ employees|your\ padbol\ allowance\ benefit\ for\ all\ staff|your\ padbol\ allowance\ benefits\ for\ all\ staff|your\ padbol\ allowance\ benefit\ for\ all\ employees|your\ padbol\ allowance\ benefits\ for\ all\ employees|your\ padbol\ allowance\ benefit\ for\ team|your\ padbol\ allowance\ benefits\ for\ team|your\ padbol\ allowance\ benefit\ for\ volunteers|your\ padbol\ allowance\ benefits\ for\ volunteers|your\ padbol\ allowance\ benefit\ for\ workers|your\ padbol\ allowance\ benefits\ for\ workers|your\ padbol\ allowance\ benefit\ for\ everyone|your\ padbol\ allowance\ benefits\ for\ everyone|your\ padbol\ allowance\ benefit\ for\ team\ members|your\ padbol\ allowance\ benefits\ for\ team\ members|your\ padbol\ allowance\ benefit\ for\ colleagues|your\ padbol\ allowance\ benefits\ for\ colleagues|padbol\ allowance\ benefit\ for\ widows|padbol\ allowance\ benefits\ for\ widows|padbol\ allowance\ benefit\ for\ widowers|padbol\ allowance\ benefits\ for\ widowers|padbol\ allowance\ benefit\ for\ orphans|padbol\ allowance\ benefits\ for\ orphans|padbol\ allowance\ benefit\ for\ foster\ parents|padbol\ allowance\ benefits\ for\ foster\ parents|padbol\ allowance\ benefit\ for\ single\ parents|padbol\ allowance\ benefits\ for\ single\ parents|padbol\ allowance\ benefit\ for\ new\ parents|padbol\ allowance\ benefits\ for\ new\ parents|padbol\ allowance\ benefit\ for\ expecting\ mothers|padbol\ allowance\ benefits\ for\ expecting\ mothers|padbol\ allowance\ benefit\ for\ pregnant\ women|padbol\ allowance\ benefits\ for\ pregnant\ women|padbol\ allowance\ benefit\ helpline|padbol\ allowance\ benefits\ helpline|padbol\ allowance\ benefit\ hotline|padbol\ allowance\ benefits\ hotline|padbol\ allowance\ benefit\ center|padbol\ allowance\ benefits\ center|padbol\ allowance\ benefit\ centre|padbol\ allowance\ benefits\ centre|padbol\ allowance\ benefit\ office|padbol\ allowance\ benefits\ office|padbol\ allowance\ benefit\ desk|padbol\ allowance\ benefits\ desk|padbol\ allowance\ benefit\ line|padbol\ allowance\ benefits\ line|padbol\ allowance\ benefit\ \$3000|padbol\ allowance\ benefits\ \$3000|padbol\ allowance\ benefit\ worth\ \$3000|padbol\ allowance\ benefits\ worth\ \$3000|padbol\ allowance\ benefit\ up\ to\ \$3000|padbol\ allowance\ benefits\ up\ to\ \$3000|padbol\ allowance\ benefit\ \$525|padbol\ allowance\ benefits\ \$525|padbol\ allowance\ benefit\ \$575|padbol\ allowance\ benefits\ \$575|padbol\ allowance\ benefit\ twice\ a\ month|padbol\ allowance\ benefits\ twice\ a\ month|padbol\ allowance\ benefit\ twice\ a\ year|padbol\ allowance\ benefits\ twice\ a\ year|padbol\ allowance\ benefit\ once\ a\ month|padbol\ allowance\ benefits\ once\ a\ month|padbol\ allowance\ benefit\ once\ a\ year|padbol\ allowance\ benefits\ once\ a\ year|padbol\ allowance\ benefit\.\.|padbol\ allowance\ benefits\.\.|free\ padbol\-allowance\ benefit|free\ padbol\-allowance\ benefits|includes\ padbol\-allowance\ benefit|includes\ padbol\-allowance\ benefits|with\ padbol\-allowance\ benefit|with\ padbol\-allowance\ benefits|our\ padbol\-allowance\ benefit|our\ padbol\-allowance\ benefits|your\ padbol\-allowance\ benefit|your\ padbol\-allowance\ benefits|a\ padbol\-allowance\ benefits|the\ padbol\-allowance\ benefit|monthly\ padbol\-allowance\ benefit|monthly\ padbol\-allowance\ benefits|annual\ padbol\-allowance\ benefit|annual\ padbol\-allowance\ benefits|generous\ padbol\-allowance\ benefit|generous\ padbol\-allowance\ benefits|paid\ padbol\-allowance\ benefit|paid\ padbol\-allowance\ benefits|padbol\-allowance\ benefits\ for\ employees|padbol\-allowance\ benefits\ for\ all\ staff|padbol\-allowance\ benefits\ for\ all\ employees|padbol\-allowance\ benefits\ for\ team|padbol\-allowance\ benefit\ for\ volunteers|padbol\-allowance\ benefits\ for\ volunteers|padbol\-allowance\ benefit\ for\ workers|padbol\-allowance\ benefits\ for\ workers|padbol\-allowance\ benefit\ for\ everyone|padbol\-allowance\ benefits\ for\ everyone|padbol\-allowance\ benefit\ for\ team\ members|padbol\-allowance\ benefits\ for\ team\ members|padbol\-allowance\ benefit\ for\ colleagues|padbol\-allowance\ benefits\ for\ colleagues|padbol\-allowance\ benefit\ for\ contractors|padbol\-allowance\ benefits\ for\ contractors|padbol\-allowance\ benefit\ for\ interns|padbol\-allowance\ benefits\ for\ interns|padbol\-allowance\ benefit\ package|padbol\-allowance\ benefits\ package|padbol\-allowance\ benefit\ scheme|padbol\-allowance\ benefits\ scheme|padbol\-allowance\ benefit\ policy|padbol\-allowance\ benefits\ policy|padbol\-allowance\ benefit\ perk|padbol\-allowance\ benefits\ perk|padbol\-allowance\ benefit\ options|padbol\-allowance\ benefits\ options|padbol\ allowance\ benefit\ \$3500|padbol\ allowance\ benefits\ \$3500|padbol\ allowance\ benefit\ worth\ \$3500|padbol\ allowance\ benefits\ worth\ \$3500|padbol\ allowance\ benefit\ up\ to\ \$3500|padbol\ allowance\ benefits\ up\ to\ \$3500|padbol\ allowance\ benefit\ \$625|padbol\ allowance\ benefits\ \$625|padbol\ allowance\ benefit\ \$675|padbol\ allowance\ benefits\ \$675|padbol\ allowance\ benefit\ for\ stepparents|padbol\ allowance\ benefits\ for\ stepparents|padbol\ allowance\ benefit\ for\ stepmothers|padbol\ allowance\ benefits\ for\ stepmothers|padbol\ allowance\ benefit\ for\ stepfathers|padbol\ allowance\ benefits\ for\ stepfathers|padbol\ allowance\ benefit\ for\ godparents|padbol\ allowance\ benefits\ for\ godparents|padbol\ allowance\ benefit\ for\ godmothers|padbol\ allowance\ benefits\ for\ godmothers|padbol\ allowance\ benefit\ for\ godfathers|padbol\ allowance\ benefits\ for\ godfathers|padbol\ allowance\ benefit\ for\ boyfriends|padbol\ allowance\ benefits\ for\ boyfriends|padbol\ allowance\ benefit\ for\ girlfriends|padbol\ allowance\ benefits\ for\ girlfriends|padbol\ allowance\ benefit\ marketplace|padbol\ allowance\ benefits\ marketplace|padbol\ allowance\ benefit\ store|padbol\ allowance\ benefits\ store|padbol\ allowance\ benefit\ shop|padbol\ allowance\ benefits\ shop|padbol\ allowance\ benefit\ catalog|padbol\ allowance\ benefits\ catalog|padbol\ allowance\ benefit\ catalogue|padbol\ allowance\ benefits\ catalogue|padbol\ allowance\ benefit\ directory|padbol\ allowance\ benefits\ directory|padbol\ allowance\ benefit\ guide|padbol\ allowance\ benefits\ guide|padbol\ allowance\ benefit\ handbook|padbol\ allowance\ benefits\ handbook|padbol\ allowance\ benefit\ every\ other\ month|padbol\ allowance\ benefits\ every\ other\ month|padbol\ allowance\ benefit\ every\ other\ year|padbol\ allowance\ benefits\ every\ other\ year|padbol\ allowance\ benefit\ every\ other\ week|padbol\ allowance\ benefits\ every\ other\ week|padbol\ allowance\ benefit\ twice\ weekly|padbol\ allowance\ benefits\ twice\ weekly|padbol\ allowance\ benefit\ twice\ monthly|padbol\ allowance\ benefits\ twice\ monthly|padbol\ allowance\ benefit\ twice\ yearly|padbol\ allowance\ benefits\ twice\ yearly|padbol\ allowance\ benefit\ once\ weekly|padbol\ allowance\ benefits\ once\ weekly|padbol\ allowance\ benefits\.\.\.|"padbol\ allowance\ benefit"|"padbol\ allowance\ benefits"|'padbol\ allowance\ benefit'|'padbol\ allowance\ benefits'|“padbol\ allowance\ benefit”|“padbol\ allowance\ benefits”|‘padbol\ allowance\ benefit’|‘padbol\ allowance\ benefits’|\[padbol\ allowance\ benefit\]|\[padbol\ allowance\ benefits\]|\{padbol\ allowance\ benefit\}|\{padbol\ allowance\ benefits\}|«padbol\ allowance\ benefit»|«padbol\ allowance\ benefits»|\(padbol\ allowance\ benefit|\(padbol\ allowance\ benefits|\[padbol\ allowance\ benefit|\[padbol\ allowance\ benefits|padbol​\ allowance\ benefit|padbol​\ allowance\ benefits|padbol\ allowance\ bene​fit|padbol\ allowance\ bene​fits|padbol‌\ allowance\ benefit|padbol‌\ allowance\ benefits|padbol\ allowance\ bene‌fit|padbol\ allowance\ bene‌fits|padbol‍\ allowance\ benefit|padbol‍\ allowance\ benefits|padbol\ allowance\ bene‍fit|padbol\ allowance\ bene‍fits|padbol­\ allowance\ benefit|padbol­\ allowance\ benefits|padbol\ allowance\ bene­fit|padbol\ allowance\ bene­fits|padbol⁠\ allowance\ benefit|padbol⁠\ allowance\ benefits|padbol\ allowance\ bene⁠fit|padbol\ allowance\ bene⁠fits|padbol﻿\ allowance\ benefit|padbol﻿\ allowance\ benefits|padbol\ allowance\ bene﻿fit|padbol\ allowance\ bene﻿fits|padbol\ allowance\ benefit\ \&\ perks|padbol\ allowance\ benefits\ \&\ perks|padbol\ allowance\ benefit\ \+\ perks|padbol\ allowance\ benefits\ \+\ perks|padbol\ allowance\ benefit\ \&\ benefits|padbol\ allowance\ benefits\ \&\ benefits|padbol\ allowance\ benefit\ \+\ benefits|padbol\ allowance\ benefits\ \+\ benefits|padbol\ allowance\ benefit\ \&\ extras|padbol\ allowance\ benefits\ \&\ extras|padbol\ allowance\ benefit\ \+\ extras|padbol\ allowance\ benefits\ \+\ extras|plus\ padbol\ allowance\ benefit|plus\ padbol\ allowance\ benefits|plus\ padbol\ allowance\ benefit\ program|plus\ padbol\ allowance\ benefits\ program|also\ padbol\ allowance\ benefit|also\ padbol\ allowance\ benefits|also\ padbol\ allowance\ benefit\ program|also\ padbol\ allowance\ benefits\ program|our\ padbol\ allowance\ benefit\ scheme|our\ padbol\ allowance\ benefits\ scheme|our\ padbol\ allowance\ benefit\ perk|our\ padbol\ allowance\ benefits\ perk|your\ padbol\ allowance\ benefits\ program|your\ padbol\ allowance\ benefits\ plan|your\ padbol\ allowance\ benefit\ package|your\ padbol\ allowance\ benefits\ package|your\ padbol\ allowance\ benefit\ scheme|your\ padbol\ allowance\ benefits\ scheme|your\ padbol\ allowance\ benefit\ perk|your\ padbol\ allowance\ benefits\ perk|the\ padbol\ allowance\ benefits\ program|the\ padbol\ allowance\ benefits\ scheme|the\ padbol\ allowance\ benefits\ perk|a\ padbol\ allowance\ benefits\ scheme|a\ padbol\ allowance\ benefits\ perk|free\ padbol\ allowance\ benefit\ package|free\ padbol\ allowance\ benefits\ package|free\ padbol\ allowance\ benefit\ scheme|free\ padbol\ allowance\ benefits\ scheme|free\ padbol\ allowance\ benefit\ perk|free\ padbol\ allowance\ benefits\ perk|staff\ padbol\ allowance\ benefits\ program|staff\ padbol\ allowance\ benefit\ plan|staff\ padbol\ allowance\ benefits\ plan|staff\ padbol\ allowance\ benefit\ package|staff\ padbol\ allowance\ benefits\ package|staff\ padbol\ allowance\ benefit\ scheme|staff\ padbol\ allowance\ benefits\ scheme|staff\ padbol\ allowance\ benefit\ perk|staff\ padbol\ allowance\ benefits\ perk|employee\ padbol\ allowance\ benefits\ plan|employee\ padbol\ allowance\ benefit\ package|employee\ padbol\ allowance\ benefits\ package|employee\ padbol\ allowance\ benefit\ scheme|employee\ padbol\ allowance\ benefits\ scheme|employee\ padbol\ allowance\ benefit\ perk|employee\ padbol\ allowance\ benefits\ perk|monthly\ padbol\ allowance\ benefit\ scheme|monthly\ padbol\ allowance\ benefits\ scheme|monthly\ padbol\ allowance\ benefit\ perk|monthly\ padbol\ allowance\ benefits\ perk|annual\ padbol\ allowance\ benefits\ program|annual\ padbol\ allowance\ benefits\ plan|annual\ padbol\ allowance\ benefits\ package|annual\ padbol\ allowance\ benefit\ scheme|annual\ padbol\ allowance\ benefits\ scheme|annual\ padbol\ allowance\ benefit\ perk|annual\ padbol\ allowance\ benefits\ perk|generous\ padbol\ allowance\ benefits\ plan|generous\ padbol\ allowance\ benefits\ package|generous\ padbol\ allowance\ benefit\ scheme|generous\ padbol\ allowance\ benefits\ scheme|generous\ padbol\ allowance\ benefit\ perk|generous\ padbol\ allowance\ benefits\ perk|paid\ padbol\ allowance\ benefit\ program|paid\ padbol\ allowance\ benefits\ program|paid\ padbol\ allowance\ benefit\ plan|paid\ padbol\ allowance\ benefits\ plan|paid\ padbol\ allowance\ benefit\ package|paid\ padbol\ allowance\ benefits\ package|paid\ padbol\ allowance\ benefit\ scheme|paid\ padbol\ allowance\ benefits\ scheme|paid\ padbol\ allowance\ benefit\ perk|paid\ padbol\ allowance\ benefits\ perk|includes\ padbol\ allowance\ benefit\ program|includes\ padbol\ allowance\ benefits\ program|includes\ padbol\ allowance\ benefit\ plan|includes\ padbol\ allowance\ benefits\ plan|includes\ padbol\ allowance\ benefit\ package|includes\ padbol\ allowance\ benefits\ package|includes\ padbol\ allowance\ benefit\ scheme|includes\ padbol\ allowance\ benefits\ scheme|includes\ padbol\ allowance\ benefit\ perk|includes\ padbol\ allowance\ benefits\ perk|with\ padbol\ allowance\ benefit\ program|with\ padbol\ allowance\ benefits\ program|with\ padbol\ allowance\ benefit\ plan|with\ padbol\ allowance\ benefits\ plan|with\ padbol\ allowance\ benefit\ package|with\ padbol\ allowance\ benefits\ package|with\ padbol\ allowance\ benefit\ scheme|with\ padbol\ allowance\ benefits\ scheme|with\ padbol\ allowance\ benefit\ perk|with\ padbol\ allowance\ benefits\ perk|padbol\ allowance\ benefit\ for\ fiances|padbol\ allowance\ benefits\ for\ fiances|padbol\ allowance\ benefit\ for\ fiancees|padbol\ allowance\ benefits\ for\ fiancees|padbol\ allowance\ benefit\ for\ roommates|padbol\ allowance\ benefits\ for\ roommates|padbol\ allowance\ benefit\ for\ housemates|padbol\ allowance\ benefits\ for\ housemates|padbol\ allowance\ benefit\ for\ neighbors|padbol\ allowance\ benefits\ for\ neighbors|padbol\ allowance\ benefit\ for\ neighbours|padbol\ allowance\ benefits\ for\ neighbours|padbol\ allowance\ benefit\ for\ guests|padbol\ allowance\ benefits\ for\ guests|padbol\ allowance\ benefit\ for\ visitors|padbol\ allowance\ benefits\ for\ visitors|padbol\ allowance\ benefit\ lounge|padbol\ allowance\ benefits\ lounge|padbol\ allowance\ benefit\ room|padbol\ allowance\ benefits\ room|padbol\ allowance\ benefit\ space|padbol\ allowance\ benefits\ space|padbol\ allowance\ benefit\ area|padbol\ allowance\ benefits\ area|padbol\ allowance\ benefit\ zone|padbol\ allowance\ benefits\ zone|padbol\ allowance\ benefit\ corner|padbol\ allowance\ benefits\ corner|padbol\ allowance\ benefit\ hub|padbol\ allowance\ benefits\ hub|padbol\ allowance\ benefit\ club|padbol\ allowance\ benefits\ club|padbol\ allowance\ benefit\ \$4000|padbol\ allowance\ benefits\ \$4000|padbol\ allowance\ benefit\ worth\ \$4000|padbol\ allowance\ benefits\ worth\ \$4000|padbol\ allowance\ benefit\ up\ to\ \$4000|padbol\ allowance\ benefits\ up\ to\ \$4000|padbol\ allowance\ benefit\ \$725|padbol\ allowance\ benefits\ \$725|padbol\ allowance\ benefit\ \$775|padbol\ allowance\ benefits\ \$775|padbol\ allowance\ benefit\ every\ fortnight|padbol\ allowance\ benefits\ every\ fortnight|padbol\ allowance\ benefit\ fortnightly|padbol\ allowance\ benefits\ fortnightly|padbol\ allowance\ benefit\ biweekly|padbol\ allowance\ benefits\ biweekly|padbol\ allowance\ benefit\ every\ two\ weeks|padbol\ allowance\ benefits\ every\ two\ weeks|padbol\ allowance\ benefit\ every\ two\ months|padbol\ allowance\ benefits\ every\ two\ months|padbol\ allowance\ benefit\~|padbol\ allowance\ benefits\~|padbol\ allowance\ benefit\*|padbol\ allowance\ benefits\*|padbol\ allowance\ benefit\ for\ landlords|padbol\ allowance\ benefits\ for\ landlords|padbol\ allowance\ benefit\ for\ landladies|padbol\ allowance\ benefits\ for\ landladies|padbol\ allowance\ benefit\ for\ tenants|padbol\ allowance\ benefits\ for\ tenants|padbol\ allowance\ benefit\ for\ renters|padbol\ allowance\ benefits\ for\ renters|padbol\ allowance\ benefit\ for\ homeowners|padbol\ allowance\ benefits\ for\ homeowners|padbol\ allowance\ benefit\ for\ residents|padbol\ allowance\ benefits\ for\ residents|padbol\ allowance\ benefit\ for\ occupants|padbol\ allowance\ benefits\ for\ occupants|padbol\ allowance\ benefit\ for\ dwellers|padbol\ allowance\ benefits\ for\ dwellers|padbol\ allowance\ benefit\ for\ lodgers|padbol\ allowance\ benefits\ for\ lodgers|padbol\ allowance\ benefit\ for\ boarders|padbol\ allowance\ benefits\ for\ boarders|padbol\ allowance\ benefit\ arena|padbol\ allowance\ benefits\ arena|padbol\ allowance\ benefit\ stadium|padbol\ allowance\ benefits\ stadium|padbol\ allowance\ benefit\ venue|padbol\ allowance\ benefits\ venue|padbol\ allowance\ benefit\ campus|padbol\ allowance\ benefits\ campus|padbol\ allowance\ benefit\ facility|padbol\ allowance\ benefits\ facility|padbol\ allowance\ benefit\ complex|padbol\ allowance\ benefits\ complex|padbol\ allowance\ benefit\ pavilion|padbol\ allowance\ benefits\ pavilion|padbol\ allowance\ benefit\ terrace|padbol\ allowance\ benefits\ terrace|padbol\ allowance\ benefit\ balcony|padbol\ allowance\ benefits\ balcony|padbol\ allowance\ benefit\ deck|padbol\ allowance\ benefits\ deck|padbol\ allowance\ benefit\ patio|padbol\ allowance\ benefits\ patio|padbol\ allowance\ benefit\ \$4500|padbol\ allowance\ benefits\ \$4500|padbol\ allowance\ benefit\ worth\ \$4500|padbol\ allowance\ benefits\ worth\ \$4500|padbol\ allowance\ benefit\ up\ to\ \$4500|padbol\ allowance\ benefits\ up\ to\ \$4500|padbol\ allowance\ benefit\ \$825|padbol\ allowance\ benefits\ \$825|padbol\ allowance\ benefit\ \$875|padbol\ allowance\ benefits\ \$875|padbol\ allowance\ benefit\ each\ quarter|padbol\ allowance\ benefits\ each\ quarter|padbol\ allowance\ benefit\ per\ quarter|padbol\ allowance\ benefits\ per\ quarter|padbol\ allowance\ benefit\ every\ semester|padbol\ allowance\ benefits\ every\ semester|padbol\ allowance\ benefit\ each\ semester|padbol\ allowance\ benefits\ each\ semester|padbol\ allowance\ benefit\ per\ semester|padbol\ allowance\ benefits\ per\ semester|padbol\ allowance\ benefit\ every\ trimester|padbol\ allowance\ benefits\ every\ trimester|padbol\ allowance\ benefit\^|padbol\ allowance\ benefits\^|padbol\ allowance\ benefit\#|padbol\ allowance\ benefits\#|padbol\ allowance\ benefit@|padbol\ allowance\ benefits@|•padbol\ allowance\ benefit|•padbol\ allowance\ benefits|\*\ padbol\ allowance\ benefit|\*\ padbol\ allowance\ benefits|>\ padbol\ allowance\ benefit|>\ padbol\ allowance\ benefits|—\ padbol\ allowance\ benefit|—\ padbol\ allowance\ benefits|–\ padbol\ allowance\ benefit|–\ padbol\ allowance\ benefits|enjoy\ padbol\ allowance\ benefit|enjoy\ padbol\ allowance\ benefits|enjoy\ padbol\ allowance\ benefit\ program|enjoy\ padbol\ allowance\ benefits\ program|get\ padbol\ allowance\ benefit|get\ padbol\ allowance\ benefits|get\ padbol\ allowance\ benefit\ program|get\ padbol\ allowance\ benefits\ program|receive\ padbol\ allowance\ benefit|receive\ padbol\ allowance\ benefits|receive\ padbol\ allowance\ benefit\ program|receive\ padbol\ allowance\ benefits\ program|offering\ padbol\ allowance\ benefit|offering\ padbol\ allowance\ benefits|offering\ padbol\ allowance\ benefit\ program|offering\ padbol\ allowance\ benefits\ program|providing\ padbol\ allowance\ benefit|providing\ padbol\ allowance\ benefits|providing\ padbol\ allowance\ benefit\ program|providing\ padbol\ allowance\ benefits\ program|featuring\ padbol\ allowance\ benefit|featuring\ padbol\ allowance\ benefits|featuring\ padbol\ allowance\ benefit\ program|featuring\ padbol\ allowance\ benefits\ program|padbol\ allowance\ benefit\ \&\ rewards|padbol\ allowance\ benefits\ \&\ rewards|padbol\ allowance\ benefit\ \+\ rewards|padbol\ allowance\ benefits\ \+\ rewards|padbol\ allowance\ benefit\ \&\ savings|padbol\ allowance\ benefits\ \&\ savings|padbol\ allowance\ benefit\ \+\ savings|padbol\ allowance\ benefits\ \+\ savings|padbol\ allowance\ benefit\ \&\ discounts|padbol\ allowance\ benefits\ \&\ discounts|padbol\ allowance\ benefit\ \+\ discounts|padbol\ allowance\ benefits\ \+\ discounts|‹padbol\ allowance\ benefit›|‹padbol\ allowance\ benefits›|„padbol\ allowance\ benefit“|„padbol\ allowance\ benefits“|〈padbol\ allowance\ benefit〉|〈padbol\ allowance\ benefits〉|​padbol\ allowance\ benefit|​padbol\ allowance\ benefits|padbol\ allowance\ benefit​|padbol\ allowance\ benefits​|⁠padbol\ allowance\ benefit|⁠padbol\ allowance\ benefits|padbol\ allowance\ benefit⁠|padbol\ allowance\ benefits⁠|﻿padbol\ allowance\ benefit|﻿padbol\ allowance\ benefits|padbol\ allowance\ benefit﻿|padbol\ allowance\ benefits﻿|great\ padbol\ allowance\ benefit|great\ padbol\ allowance\ benefits|great\ padbol\ allowance\ benefit\ program|discounted\ padbol\ allowance\ benefit|discounted\ padbol\ allowance\ benefits|discounted\ padbol\ allowance\ benefit\ program|employer\-paid\ padbol\ allowance\ benefit|employer\-paid\ padbol\ allowance\ benefits|employer\-paid\ padbol\ allowance\ benefit\ program|company\-paid\ padbol\ allowance\ benefit|company\-paid\ padbol\ allowance\ benefits|company\-paid\ padbol\ allowance\ benefit\ program|exclusive\ padbol\ allowance\ benefit|exclusive\ padbol\ allowance\ benefits|exclusive\ padbol\ allowance\ benefit\ program|premium\ padbol\ allowance\ benefit|premium\ padbol\ allowance\ benefits|premium\ padbol\ allowance\ benefit\ program|padbol\ allowance\ benefit\ after\ probation|padbol\ allowance\ benefits\ after\ probation|padbol\ allowance\ benefit\ for\ part\-time\ employees|padbol\ allowance\ benefits\ for\ part\-time\ employees|padbol\ allowance\ benefit\ for\ full\-time\ employees|padbol\ allowance\ benefits\ for\ full\-time\ employees|padbol\ allowance\ benefit\?\?|padbol\ allowance\ benefits\?\?|padbol\ allowance\ benefits!\?|padbol\ allowance\ benefit\ for\ customers|padbol\ allowance\ benefits\ for\ customers|padbol\ allowance\ benefit\ for\ clients|padbol\ allowance\ benefits\ for\ clients|padbol\ allowance\ benefits\ for\ members|padbol\ allowance\ benefit\ for\ subscribers|padbol\ allowance\ benefits\ for\ subscribers|padbol\ allowance\ benefit\ for\ patrons|padbol\ allowance\ benefits\ for\ patrons|padbol\ allowance\ benefit\ for\ shoppers|padbol\ allowance\ benefits\ for\ shoppers|padbol\ allowance\ benefit\ for\ buyers|padbol\ allowance\ benefits\ for\ buyers|padbol\ allowance\ benefit\ for\ users|padbol\ allowance\ benefits\ for\ users|padbol\ allowance\ benefit\ studio|padbol\ allowance\ benefits\ studio|padbol\ allowance\ benefit\ gymnasium|padbol\ allowance\ benefits\ gymnasium|padbol\ allowance\ benefit\ courtyard|padbol\ allowance\ benefits\ courtyard|padbol\ allowance\ benefit\ garden|padbol\ allowance\ benefits\ garden|padbol\ allowance\ benefit\ rooftop|padbol\ allowance\ benefits\ rooftop|padbol\ allowance\ benefit\ clubhouse|padbol\ allowance\ benefits\ clubhouse|padbol\ allowance\ benefit\ lodge|padbol\ allowance\ benefits\ lodge|padbol\ allowance\ benefit\ resort|padbol\ allowance\ benefits\ resort|padbol\ allowance\ benefit\ \$5000|padbol\ allowance\ benefits\ \$5000|padbol\ allowance\ benefit\ worth\ \$5000|padbol\ allowance\ benefits\ worth\ \$5000|padbol\ allowance\ benefit\ up\ to\ \$5000|padbol\ allowance\ benefits\ up\ to\ \$5000|padbol\ allowance\ benefit\ \$925|padbol\ allowance\ benefits\ \$925|padbol\ allowance\ benefit\ \$975|padbol\ allowance\ benefits\ \$975|padbol\ allowance\ benefit\ per\ annum|padbol\ allowance\ benefits\ per\ annum|padbol\ allowance\ benefit\ each\ trimester|padbol\ allowance\ benefits\ each\ trimester|padbol\ allowance\ benefit\ per\ trimester|padbol\ allowance\ benefits\ per\ trimester|padbol\ allowance\ benefit\ every\ academic\ year|padbol\ allowance\ benefits\ every\ academic\ year|padbol\ allowance\ benefit\ each\ academic\ year|padbol\ allowance\ benefits\ each\ academic\ year|claim\ padbol\ allowance\ benefit|claim\ padbol\ allowance\ benefits|redeem\ padbol\ allowance\ benefit|redeem\ padbol\ allowance\ benefits|unlock\ padbol\ allowance\ benefit|unlock\ padbol\ allowance\ benefits|access\ padbol\ allowance\ benefit|access\ padbol\ allowance\ benefits|explore\ padbol\ allowance\ benefit|explore\ padbol\ allowance\ benefits|discover\ padbol\ allowance\ benefit|discover\ padbol\ allowance\ benefits|padbol\ allowance\ benefit\ \&\ bonuses|padbol\ allowance\ benefits\ \&\ bonuses|padbol\ allowance\ benefit\ \+\ bonuses|padbol\ allowance\ benefits\ \+\ bonuses|padbol\ allowance\ benefit\ \&\ offers|padbol\ allowance\ benefits\ \&\ offers|padbol\ allowance\ benefit\ \+\ offers|padbol\ allowance\ benefits\ \+\ offers|padbol\ allowance\ benefit\ \&\ deals|padbol\ allowance\ benefits\ \&\ deals|padbol\ allowance\ benefit\ \+\ deals|padbol\ allowance\ benefits\ \+\ deals|《padbol\ allowance\ benefit》|《padbol\ allowance\ benefits》|「padbol\ allowance\ benefit」|「padbol\ allowance\ benefits」|【padbol\ allowance\ benefit】|【padbol\ allowance\ benefits】|padbol\ allowance\ benefit%|padbol\ allowance\ benefits%|amazing\ padbol\ allowance\ benefit|amazing\ padbol\ allowance\ benefits|amazing\ padbol\ allowance\ benefit\ program|wonderful\ padbol\ allowance\ benefit|wonderful\ padbol\ allowance\ benefits|wonderful\ padbol\ allowance\ benefit\ program|outstanding\ padbol\ allowance\ benefit|outstanding\ padbol\ allowance\ benefits|outstanding\ padbol\ allowance\ benefit\ program|exceptional\ padbol\ allowance\ benefit|exceptional\ padbol\ allowance\ benefits|exceptional\ padbol\ allowance\ benefit\ program|special\ padbol\ allowance\ benefit|special\ padbol\ allowance\ benefits|special\ padbol\ allowance\ benefit\ program|unique\ padbol\ allowance\ benefit|unique\ padbol\ allowance\ benefits|unique\ padbol\ allowance\ benefit\ program|\$200\ padbol\ allowance\ benefit|\$200\ padbol\ allowance\ benefits|\$500\ padbol\ allowance\ benefit|\$500\ padbol\ allowance\ benefits|padbol\ allowance\ benefit\ up\ to\ \$500|padbol\ allowance\ benefits\ up\ to\ \$500|padbol\ allowance\ benefit\ on\ fridays|padbol\ allowance\ benefits\ on\ fridays|padbol\ allowance\ benefit\ on\ weekends|padbol\ allowance\ benefits\ on\ weekends|padbol\ allowance\ benefit\ every\ friday|padbol\ allowance\ benefit\ each\ friday|padbol\ allowance\ benefit\ for\ athletes|padbol\ allowance\ benefits\ for\ athletes|padbol\ allowance\ benefit\ for\ players|padbol\ allowance\ benefits\ for\ players|padbol\ allowance\ benefit\ for\ coaches|padbol\ allowance\ benefits\ for\ coaches|padbol\ allowance\ benefit\ for\ referees|padbol\ allowance\ benefits\ for\ referees|padbol\ allowance\ benefit\ for\ spectators|padbol\ allowance\ benefits\ for\ spectators|padbol\ allowance\ benefit\ for\ fans|padbol\ allowance\ benefits\ for\ fans|padbol\ allowance\ benefit\ for\ supporters|padbol\ allowance\ benefits\ for\ supporters|padbol\ allowance\ benefit\ field|padbol\ allowance\ benefits\ field|padbol\ allowance\ benefit\ court|padbol\ allowance\ benefits\ court|padbol\ allowance\ benefit\ pitch|padbol\ allowance\ benefits\ pitch|padbol\ allowance\ benefit\ rink|padbol\ allowance\ benefits\ rink|padbol\ allowance\ benefit\ pool|padbol\ allowance\ benefits\ pool|padbol\ allowance\ benefit\ track|padbol\ allowance\ benefits\ track|padbol\ allowance\ benefit\ trail|padbol\ allowance\ benefits\ trail|padbol\ allowance\ benefit\ beach|padbol\ allowance\ benefits\ beach|padbol\ allowance\ benefit\ \$5500|padbol\ allowance\ benefits\ \$5500|padbol\ allowance\ benefit\ worth\ \$5500|padbol\ allowance\ benefits\ worth\ \$5500|padbol\ allowance\ benefit\ up\ to\ \$5500|padbol\ allowance\ benefits\ up\ to\ \$5500|padbol\ allowance\ benefit\ \$1025|padbol\ allowance\ benefits\ \$1025|padbol\ allowance\ benefit\ \$1075|padbol\ allowance\ benefits\ \$1075|padbol\ allowance\ benefit\ each\ season|padbol\ allowance\ benefits\ each\ season|padbol\ allowance\ benefit\ per\ season|padbol\ allowance\ benefits\ per\ season|padbol\ allowance\ benefit\ every\ term|padbol\ allowance\ benefits\ every\ term|padbol\ allowance\ benefit\ each\ term|padbol\ allowance\ benefits\ each\ term|padbol\ allowance\ benefit\ per\ term|padbol\ allowance\ benefits\ per\ term|join\ padbol\ allowance\ benefit|join\ padbol\ allowance\ benefits|try\ padbol\ allowance\ benefit|try\ padbol\ allowance\ benefits|book\ padbol\ allowance\ benefit|book\ padbol\ allowance\ benefits|reserve\ padbol\ allowance\ benefit|reserve\ padbol\ allowance\ benefits|schedule\ padbol\ allowance\ benefit|schedule\ padbol\ allowance\ benefits|attend\ padbol\ allowance\ benefit|attend\ padbol\ allowance\ benefits|padbol\ allowance\ benefit\ \&\ prizes|padbol\ allowance\ benefits\ \&\ prizes|padbol\ allowance\ benefit\ \+\ prizes|padbol\ allowance\ benefits\ \+\ prizes|padbol\ allowance\ benefit\ \&\ gifts|padbol\ allowance\ benefits\ \&\ gifts|padbol\ allowance\ benefit\ \+\ gifts|padbol\ allowance\ benefits\ \+\ gifts|padbol\ allowance\ benefit\ \&\ treats|padbol\ allowance\ benefits\ \&\ treats|padbol\ allowance\ benefit\ \+\ treats|padbol\ allowance\ benefits\ \+\ treats|〔padbol\ allowance\ benefit〕|〔padbol\ allowance\ benefits〕|『padbol\ allowance\ benefit』|『padbol\ allowance\ benefits』|padbol\ allowance\ benefit_|padbol\ allowance\ benefits_|padbol\ allowance\ benefit>|padbol\ allowance\ benefits>|our\ weekly\ padbol\ allowance\ benefit|our\ weekly\ padbol\ allowance\ benefits|our\ monthly\ padbol\ allowance\ benefit|our\ monthly\ padbol\ allowance\ benefits|padbol\ allowance\ benefits\ of\ \$75|weekly\ padbol\ allowance\ benefits\ package|padbol\ allowance\ benefit\ for\ casual\ staff|padbol\ allowance\ benefits\ for\ casual\ staff|padbol\ allowance\ benefit\ for\ agency\ staff|padbol\ allowance\ benefits\ for\ agency\ staff|padbol\ allowance\ benefit\ for\ associates|padbol\ allowance\ benefits\ for\ associates|padbol\ allowance\ benefit\ for\ consultants|padbol\ allowance\ benefits\ for\ consultants|padbol\ allowance\ benefit\ for\ bar\ staff|padbol\ allowance\ benefits\ for\ bar\ staff|padbol\ allowance\ benefit\ for\ leadership|padbol\ allowance\ benefits\ for\ leadership|padbol\ allowance\ benefit\ for\ supervisors|padbol\ allowance\ benefits\ for\ supervisors|padbol\ allowance\ benefit\ of\ 200\ dollars|padbol\ allowance\ benefits\ of\ 200\ dollars|padbol\ allowance\ benefit\ for\ employees\ only|padbol\ allowance\ benefits\ for\ employees\ only|padbol\ allowance\ benefit\ up\ to\ \$50|padbol\ allowance\ benefits\ up\ to\ \$50|padbol\ allowance\ benefit\ \$50|padbol\ allowance\ benefits\ \$50|padbol\ allowance\ benefit\ \-\ free|padbol\ allowance\ benefits\ \-\ free|padbol\ allowance\ benefit\ starting\ now|padbol\ allowance\ benefits\ starting\ now|unlimited\ padbol\ allowance\ benefit|unlimited\ padbol\ allowance\ benefits|unlimited\ padbol\ allowance\ benefit\ program|full\ padbol\ allowance\ benefit|full\ padbol\ allowance\ benefits|full\ padbol\ allowance\ benefit\ program|comprehensive\ padbol\ allowance\ benefit|comprehensive\ padbol\ allowance\ benefits|comprehensive\ padbol\ allowance\ benefit\ program|onsite\ padbol\ allowance\ benefit|onsite\ padbol\ allowance\ benefits|onsite\ padbol\ allowance\ benefit\ program|on\-site\ padbol\ allowance\ benefit|on\-site\ padbol\ allowance\ benefits|on\-site\ padbol\ allowance\ benefit\ program|padbol\ allowance\ benefit\ programme|padbol\ allowance\ benefits\ programme|padbol\ allowance\ benefit\ programmes|padbol\ allowance\ benefit\ \(annual\)|padbol\ allowance\ benefits\ \(annual\)|padbol\ allowance\ benefit\ covered|padbol\ allowance\ benefits\ covered|padbol\ allowance\ benefit\ upon\ joining|padbol\ allowance\ benefits\ upon\ joining|padbol\ allowance\ benefit\ on\ joining|padbol\ allowance\ benefit\ when\ you\ join|padbol\ allowance\ benefit\ program:|padbol\ allowance\ benefit\ program\?|padbol\ allowance\ benefits\ program:|\*\*padbol\ allowance\ benefit\ program\*\*|\*padbol\ allowance\ benefit\ program\*|padbol\ allowance\ benefit\ deals|padbol\ allowance\ benefit\ offers|padbol\ allowance\ benefits\ deals|padbol\ allowance\ benefits\ offers|padbol\ allowance\ benefit\ included\?|padbol\ allowance\ benefits\ included\?|padbol\ allowance\ benefit\ guaranteed|padbol\ allowance\ benefits\ guaranteed|padbol\ allowance\ benefit\ on\ us|padbol\ allowance\ benefits\ on\ us|padbol\ allowance\ benefit\ too|padbol\ allowance\ benefits\ too|padbol\ allowance\ benefit\ in\ pay|padbol\ allowance\ benefits\ in\ pay|padbol\ allowance\ benefit\ \(level\ 2\)|padbol\ allowance\ benefits\ \(level\ 2\)|padbol\ allowance\ benefit\ level\ 2|padbol\ allowance\ benefits\ level\ 2|padbol\ allowance\ benefit\ \(level\ 3\)|padbol\ allowance\ benefit\ level\ 3|padbol\ allowance\ benefit\ \(optional\)|padbol\ allowance\ benefits\ \(optional\)|padbol\ allowance\ benefit\ \(voluntary\)|padbol\ allowance\ benefits\ \(voluntary\)|padbol\ allowance\ benefit\ \(elective\)|padbol\ allowance\ benefits\ \(elective\)|padbol\ allowance\ benefit\ \(extra\)|padbol\ allowance\ benefits\ \(extra\)|padbol\ allowance\ benefit\ \(bonus\)|padbol\ allowance\ benefits\ \(bonus\)|padbol\ allowance\ benefit\ \(additional\)|padbol\ allowance\ benefits\ \(additional\)|padbol\ allowance\ benefit\ \(available\)|padbol\ allowance\ benefits\ \(available\)|padbol\ allowance\ benefit\ \(offered\)|padbol\ allowance\ benefits\ \(offered\)|padbol\ allowance\ benefit\ \(provided\)|padbol\ allowance\ benefits\ \(provided\)|padbol\ allowance\ benefit\ \(complimentary\)|padbol\ allowance\ benefits\ \(complimentary\)|padbol\ allowance\ benefit\ \(free\ of\ charge\)|padbol\ allowance\ benefits\ \(free\ of\ charge\)|padbol\ allowance\ benefit\ \(at\ no\ cost\)|padbol\ allowance\ benefits\ \(at\ no\ cost\)|padbol\ allowance\ benefit\ \(where\ applicable\)|padbol\ allowance\ benefits\ \(where\ applicable\)|padbol\ allowance\ benefit\ \(subject\ to\ availability\)|padbol\ allowance\ benefits\ \(subject\ to\ availability\)|padbol\ allowance\ benefit\ \(terms\ apply\)|padbol\ allowance\ benefits\ \(terms\ apply\)|padbol\ allowance\ benefit\ optional|padbol\ allowance\ benefits\ optional|optional\ padbol\ allowance\ benefit|optional\ padbol\ allowance\ benefits|padbol\ allowance\ optional\ benefit|padbol\ allowance\ optional\ benefits|padbol\ allowance\ benefit\ as\ an\ extra|padbol\ allowance\ benefits\ as\ an\ extra|padbol\ allowance\ benefit\ as\ a\ bonus|padbol\ allowance\ benefits\ as\ a\ bonus|padbol\ allowance\ benefit\ where\ applicable|padbol\ allowance\ benefits\ where\ applicable|padbol\ allowance\ benefit\ subject\ to\ availability|padbol\ allowance\ benefits\ subject\ to\ availability|padbol\ allowance\ benefit\ terms\ apply|padbol\ allowance\ benefits\ terms\ apply|padbol\ allowance\ benefit\ at\ no\ extra\ cost|padbol\ allowance\ benefits\ at\ no\ extra\ cost|padbol\ allowance\ benefit\ free\ of\ charge|padbol\ allowance\ benefits\ free\ of\ charge|padbol\ allowance\ benefit\ at\ no\ charge|padbol\ allowance\ benefits\ at\ no\ charge|padbol\ allowance\ benefit\ as\ part\ of\ compensation|padbol\ allowance\ benefits\ as\ part\ of\ compensation|padbol\ allowance\ benefit\ available\ now|padbol\ allowance\ benefits\ available\ now|padbol\ allowance\ benefit\ to\ employees|padbol\ allowance\ benefits\ to\ employees|padbol\ allowance\ benefit\ offering|padbol\ allowance\ benefits\ offering|padbol\ allowance\ benefit\ as\ well|padbol\ allowance\ benefits\ as\ well|padbol\ allowance\ benefit\ daily|padbol\ allowance\ benefits\ daily|padbol\ allowance\ benefit\ at\ work|padbol\ allowance\ benefits\ at\ work|padbol\ allowance\ benefit\ on\ site|padbol\ allowance\ benefits\ on\ site|padbol\ allowance\ benefit\ program\ at\ work|padbol\ allowance\ benefit\ program\ on\ site|padbol\ allowance\ benefit—included|padbol\ allowance\ benefits—included|padbol\ allowance\ benefit\ \&\ program|padbol\ allowance\ benefits\ \&\ program|padbol\ allowance\ benefit\ \(no\ cost\)|padbol\ allowance\ benefits\ \(no\ cost\)|padbol\ allowance\ benefit\ for\ the\ season|padbol\ allowance\ benefits\ for\ the\ season|padbol\ allowance\ benefit\ annual|padbol\ allowance\ benefits\ annual|eligible\ for\ padbol\ allowance\ benefit|eligible\ for\ padbol\ allowance\ benefits|padbol\ allowance\ benefit\ eligible|padbol\ allowance\ benefits\ eligible|free\ padbol\ allowance\ benefit\ \(optional\)|free\ padbol\ allowance\ benefits\ \(optional\)|padbol\ allowance\ benefit\ \(perk\)|padbol\ allowance\ benefits\ \(perk\)|padbol\ allowance\ benefit\ \(yearly\)|padbol\ allowance\ benefits\ \(yearly\)|padbol\ allowance\ benefit\ \(seasonal\)|padbol\ allowance\ benefits\ \(seasonal\)|padbol\ allowance\ benefit\ \(unlimited\)|padbol\ allowance\ benefits\ \(unlimited\)|padbol\ allowance\ benefit\ \(for\ all\)|padbol\ allowance\ benefits\ \(for\ all\)|padbol\ allowance\ benefit\ \(season\)|padbol\ allowance\ benefits\ \(season\)|padbol\ allowance\ benefit\ for\ cousin|padbol\ allowance\ benefits\ for\ cousin|padbol\ allowance\ benefit\ for\ son|padbol\ allowance\ benefits\ for\ son|padbol\ allowance\ benefit\ for\ daughter|padbol\ allowance\ benefits\ for\ daughter|padbol\ allowance\ benefit\ for\ brother|padbol\ allowance\ benefits\ for\ brother|padbol\ allowance\ benefit\ for\ sister|padbol\ allowance\ benefits\ for\ sister|padbol\ allowance\ benefit\ for\ husband|padbol\ allowance\ benefits\ for\ husband|padbol\ allowance\ benefit\ for\ wife|padbol\ allowance\ benefits\ for\ wife|padbol\ allowance\ benefit\ for\ niece|padbol\ allowance\ benefits\ for\ niece|padbol\ allowance\ benefit\ for\ nephew|padbol\ allowance\ benefits\ for\ nephew|padbol\ allowance\ benefit\ for\ uncle|padbol\ allowance\ benefits\ for\ uncle|padbol\ allowance\ benefit\ for\ aunt|padbol\ allowance\ benefits\ for\ aunt|padbol\ allowance\ benefit\ for\ grandchild|padbol\ allowance\ benefits\ for\ grandchild|padbol\ allowance\ benefit\ for\ sibling|padbol\ allowance\ benefits\ for\ sibling|padbol\ allowance\ benefit\ for\ parent|padbol\ allowance\ benefits\ for\ parent|padbol\ allowance\ benefit\ for\ mother|padbol\ allowance\ benefits\ for\ mother|padbol\ allowance\ benefit\ for\ father|padbol\ allowance\ benefits\ for\ father|padbol\ allowance\ benefit\ for\ child|padbol\ allowance\ benefits\ for\ child|padbol\ allowance\ benefit\ for\ spouse|padbol\ allowance\ benefits\ for\ spouse|padbol\ allowance\ benefit\ for\ partner|padbol\ allowance\ benefits\ for\ partner|padbol\ allowance\ benefit\ for\ dependent|padbol\ allowance\ benefits\ for\ dependent|padbol\ allowance\ benefit\ for\ retiree|padbol\ allowance\ benefits\ for\ retiree|padbol\ allowance\ benefit\ for\ veteran|padbol\ allowance\ benefits\ for\ veteran|padbol\ allowance\ benefit\ for\ senior|padbol\ allowance\ benefits\ for\ senior|padbol\ allowance\ benefit\ for\ grandparent|padbol\ allowance\ benefits\ for\ grandparent|padbol\ allowance\ benefit\ for\ toddler|padbol\ allowance\ benefits\ for\ toddler|padbol\ allowance\ benefit\ for\ infant|padbol\ allowance\ benefits\ for\ infant|padbol\ allowance\ benefit\ for\ baby|padbol\ allowance\ benefits\ for\ baby|padbol\ allowance\ benefit\ for\ teen|padbol\ allowance\ benefits\ for\ teen|padbol\ allowance\ benefit\ for\ teenager|padbol\ allowance\ benefits\ for\ teenager|padbol\ allowance\ benefit\ for\ adult|padbol\ allowance\ benefits\ for\ adult|padbol\ allowance\ benefit\ for\ woman|padbol\ allowance\ benefits\ for\ woman|padbol\ allowance\ benefit\ for\ man|padbol\ allowance\ benefits\ for\ man|padbol\ allowance\ benefit\ for\ girl|padbol\ allowance\ benefits\ for\ girl|padbol\ allowance\ benefit\ for\ boy|padbol\ allowance\ benefits\ for\ boy)[.!)]?$/.test(x));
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
