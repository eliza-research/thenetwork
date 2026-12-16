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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:wrestling\ ticket\ benefit|wrestling\ ticket\ benefit\ program|wrestling\ ticket\ provided\ benefit|wrestling\ ticket\ allowance\ benefit|wrestling\ ticket\ stipend\ benefit|wrestling\ ticket\ coverage\ benefit|wrestling\ ticket\ perk\ benefit\ program|wrestling\ ticket\ access\ benefit\ program|wrestling\ ticket\ benefit\ provided|employee\ wrestling\ ticket\ benefit|wrestling\ ticket\ benefits|wrestling\ ticket\ benefit\ included|wrestling\ ticket\ benefit\ package|includes\ wrestling\ ticket\ benefit|free\ wrestling\ ticket\ benefit|wrestling\ ticket\ benefit\-program|wrestling\-ticket\ benefit\-program|wrestling\ ticket\ benefit\ plan|wrestling\ ticket\ benefit\ offered|wrestling\ ticket\ benefits\ program|wrestling\ ticket\-benefit|wrestling\-ticket\ benefit|wrestling\-ticket\-benefit|wrestling\ ticket\-benefit\ program|wrestling\ ticket\ benefits\ package|employee\ wrestling\ ticket\ benefits|wrestling\ ticket\ benefits\ included|wrestling\-ticket\ benefits|wrestling\ ticket\ benefits\ plan|wrestling\ ticket\ benefits\ offered|includes\ wrestling\ ticket\ benefits|free\ wrestling\ ticket\ benefits|a\ wrestling\ ticket\ benefit|the\ wrestling\ ticket\ benefit|\(wrestling\ ticket\ benefit\)|wrestling\ ticket\ benefit\?|wrestling\ ticket\ benefit:|wrestling–ticket\ benefit|a\ wrestling\ ticket\ benefits|the\ wrestling\ ticket\ benefits|free\ wrestling\ ticket\ benefits\ program|free\ wrestling\ ticket\ benefit\ program|wrestling\ ticket\ benefit\ available|wrestling\ ticket\ benefits\ available|our\ wrestling\ ticket\ benefit|with\ wrestling\ ticket\ benefit|wrestling\ ticket–benefit|wrestling\ ticket\ benefit\ for\ employees|wrestling\ ticket\ benefits\ for\ employees|wrestling\ ticket\ benefit\ for\ staff|wrestling\ ticket\ benefits\ for\ staff|wrestling\ ticket\ benefit\ for\ all\ staff|wrestling\ ticket\ benefits\ for\ all\ staff|wrestling—ticket\ benefit|wrestling\ ticket—benefit|wrestling—ticket\ benefits|wrestling\ ticket—benefits|wrestling–ticket\ benefits|wrestling\ ticket–benefits|wrestling\ ticket\-benefits|wrestling\-ticket\-benefits|wrestling\ ticket\-benefits\ program|wrestling\-ticket\ benefits\ program|wrestling\ ticket\ benefit\ for\ all\ employees|wrestling\ ticket\ benefits\ for\ all\ employees|wrestling\-ticket\ benefit\ program|wrestling\-ticket\ benefit\ plan|wrestling\-ticket\ benefits\ plan|wrestling\ ticket\ benefit\ programs|wrestling\ ticket\ benefits\ programs|wrestling\ ticket\ benefits\-program|wrestling–ticket\ benefit\ program|wrestling—ticket\ benefit\ program|a\ wrestling\ ticket\ benefit\ program|the\ wrestling\ ticket\ benefit\ program|a\ wrestling\ ticket\ benefits\ program|wrestling–ticket–benefit|wrestling–ticket–benefits|wrestling—ticket—benefit|wrestling\ ticket\ benefit\ for\ team|wrestling\ ticket\ benefits\ for\ team|wrestling\ ticket\ benefit\ for\ the\ team|wrestling\ ticket\ benefits\ for\ the\ team|including\ wrestling\ ticket\ benefit|including\ wrestling\ ticket\ benefits|includes\ a\ wrestling\ ticket\ benefit|includes\ the\ wrestling\ ticket\ benefit|including\ a\ wrestling\ ticket\ benefit|including\ the\ wrestling\ ticket\ benefit|your\ wrestling\ ticket\ benefit|wrestling\ ticket\ benefit\ packages|wrestling\ ticket\ benefit\ plans|wrestling\ ticket\ benefits\ packages|wrestling\ ticket\ benefits\ plans|wrestling\ ticket\ benefit\ for\ everyone|wrestling\ ticket\ benefits\ for\ everyone|wrestling\ ticket\ benefit\ for\ members|wrestling\ ticket\ benefit\ for\ workers|wrestling—ticket—benefits|wrestling\ ticket\ benefit\ for\ colleagues|wrestling\ ticket\ benefits\ for\ colleagues|wrestling\ ticket\ benefit\ for\ teammates|wrestling\ ticket\ benefits\ for\ teammates|wrestling\ ticket\ benefits\ for\ workers|wrestling\ ticket\ benefit\ for\ all\ workers|wrestling\ ticket\ benefit\ for\ personnel|wrestling\ ticket\ benefits\ for\ personnel|wrestling\ ticket\ benefit\ for\ all\ members|wrestling\ ticket\ benefit\ program\ for\ employees|wrestling\ ticket\ benefits\ program\ for\ employees|wrestling\ ticket\ benefit\ plan\ for\ staff|wrestling\ ticket\ benefits\ plan\ for\ staff|wrestling\ ticket\ benefit\ program\ for\ staff|wrestling\ ticket\ benefit\ plan\ for\ employees|wrestling\ ticket\ benefits\ program\ for\ staff|wrestling\ ticket\ benefits\ plan\ for\ employees|wrestling\ ticket\ benefit\ for\ our\ staff|wrestling\ ticket\ benefits\ for\ our\ staff|wrestling\ ticket\ benefit\ for\ our\ team|wrestling\ ticket\ benefits\ for\ our\ team|wrestling\ ticket\ benefit\ for\ our\ employees|employee\ wrestling\ ticket\ benefit\ program|employee\ wrestling\ ticket\ benefits\ program|employee\ wrestling\ ticket\ benefit\ plan|employees\ wrestling\ ticket\ benefit\ program|staff\ wrestling\ ticket\ benefit\ program|monthly\ wrestling\ ticket\ benefit|monthly\ wrestling\ ticket\ benefits|monthly\ wrestling\ ticket\ benefit\ program|monthly\ wrestling\ ticket\ benefits\ program|monthly\ wrestling\ ticket\ benefit\ plan|monthly\ wrestling\ ticket\ benefits\ plan|free\ wrestling\ ticket\ benefit\ plan|free\ wrestling\ ticket\ benefits\ plan|wrestling\ ticket\ benefit\ plan\ provided|wrestling\ ticket\ benefits\ plan\ provided|wrestling\ ticket\ benefit\ program\ provided|wrestling\ ticket\ benefit\ package\ provided|our\ wrestling\ ticket\ benefits|wrestling\-ticket\ benefit\ for\ staff|wrestling\-ticket\ benefits\ for\ staff|wrestling\-ticket\ benefit\ for\ employees|wrestling\-ticket\ benefit\ for\ team|wrestling\-ticket\ benefit\ for\ all\ employees|wrestling\-ticket\ benefit\ for\ all\ staff|wrestling\ ticket\ benefit\ for\ contractors|wrestling\ ticket\ benefits\ for\ contractors|wrestling\ ticket\ benefit\ scheme|wrestling\ ticket\ benefits\ scheme|a\ wrestling\-ticket\-benefit|a\ wrestling\-ticket\ benefit|a\ wrestling\ ticket\-benefit|the\ wrestling\-ticket\-benefit|the\ wrestling\-ticket\ benefits|the\ wrestling\ ticket\-benefits|the\ wrestling\-ticket\-benefits|wrestling\-ticket\ benefits\ programs|wrestling\-ticket\-benefits\ programs|wrestling\ ticket\-benefits\ programs|annual\ wrestling\ ticket\ benefit|annual\ wrestling\ ticket\ benefits|annual\ wrestling\ ticket\ benefit\ program|annual\ wrestling\ ticket\ benefit\ plan|wrestling\ ticket\ benefit\ for\ interns|wrestling\ ticket\ benefits\ for\ interns|wrestling\ ticket\ benefit\ program\ for\ interns|generous\ wrestling\ ticket\ benefit|generous\ wrestling\ ticket\ benefits|wrestling\ ticket\ benefit\ for\ you|wrestling\ ticket\ benefits\ for\ you|with\ a\ wrestling\ ticket\ benefit|with\ a\ wrestling\ ticket\ benefits|wrestling\ ticket\ benefit\ program\ for\ team|wrestling\ ticket\ benefits\ program\ for\ team|wrestling\ ticket\ benefit\ plan\ for\ team|wrestling\ ticket\ benefits\ plan\ for\ team|wrestling\ ticket\ benefit\ program\ for\ the\ team|wrestling\ ticket\ benefit\ plan\ for\ the\ team|wrestling\ ticket\ benefit\ program\ for\ our\ team|wrestling\ ticket\ benefit\ plan\ for\ our\ team|wrestling\ ticket\ benefit\ package\ for\ team|wrestling\ ticket\ benefits\ package\ for\ team|wrestling\ ticket\ benefit\ programs\ for\ team|wrestling\ ticket\ benefit\ plans\ for\ team|wrestling\ ticket\ benefit\ for\ new\ hires|wrestling\ ticket\ benefits\ for\ new\ hires|wrestling\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ wrestling\ ticket\ benefit|quarterly\ wrestling\ ticket\ benefits|quarterly\ wrestling\ ticket\ benefit\ program|quarterly\ wrestling\ ticket\ benefit\ plan|wrestling\ tickets\ benefit|wrestling\ tickets\ benefits|wrestling\ ticket\ benefit\ monthly|wrestling\ ticket\ benefits\ monthly|wellness\ wrestling\ ticket\ benefit|wrestling\ ticket\ benefit\.\.\.|wrestling\ ticket\ benefit\ program\ for\ all\ employees|wrestling\ ticket\ benefit\ plan\ for\ all\ staff|wrestling\ ticket\ benefit\ package\ for\ employees|wrestling\ ticket\ benefit\ program\ for\ contractors|wrestling\ ticket\ benefit\ scheme\ for\ employees|wrestling\ ticket\ benefit\ for\ all\ team\ members|wrestling\ ticket\ benefit\ available\ for\ employees|wrestling\ ticket\ benefit\ included\ for\ staff|wrestling\ ticket\ benefit\ stipend|wrestling\ ticket\ benefit\ of\ \$100|wrestling\ ticket\ benefits\ program\ for\ all\ employees|wrestling\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ wrestling\ ticket\ benefit|free\ monthly\ wrestling\ ticket\ benefits|monthly\ free\ wrestling\ ticket\ benefit|free\ weekly\ wrestling\ ticket\ benefit|free\ annual\ wrestling\ ticket\ benefit|free\ quarterly\ wrestling\ ticket\ benefit|weekly\ wrestling\ ticket\ benefit|weekly\ wrestling\ ticket\ benefits|daily\ wrestling\ ticket\ benefit|daily\ wrestling\ ticket\ benefits|generous\ wrestling\ ticket\ benefit\ program|generous\ wrestling\ ticket\ benefits\ program|generous\ wrestling\ ticket\ benefit\ plan|generous\ wrestling\ ticket\ benefit\ package|monthly\ wrestling\ ticket\ benefit\ package|monthly\ wrestling\ ticket\ benefits\ package|annual\ wrestling\ ticket\ benefit\ package|quarterly\ wrestling\ ticket\ benefit\ package|weekly\ wrestling\ ticket\ benefit\ package|monthly\ wrestling\ ticket\ stipend\ benefit|wrestling\ ticket\ benefit\ entitlement|wrestling\ ticket\ benefits\ entitlement|wrestling\ ticket\ benefit\ offer|wrestling\ ticket\ benefits\ offer|wrestling\ ticket\ benefit\ perk|wrestling\ ticket\ benefits\ perk|wrestling\ ticket\ benefit\ available\ for\ staff|wrestling\ ticket\ benefit\ \(included\)|wrestling\ ticket\ benefits\ \(included\)|free\ wrestling\ ticket\ benefit\ for\ staff|free\ wrestling\ ticket\ benefits\ for\ staff|free\ wrestling\ ticket\ benefit\ for\ employees|free\ wrestling\ ticket\ benefits\ for\ employees|free\ wrestling\ ticket\ benefit\ for\ team|free\ wrestling\ ticket\ benefit\ for\ all\ staff|free\ wrestling\ ticket\ benefit\ for\ our\ staff|free\ wrestling\ ticket\ benefit\ for\ our\ team|our\ wrestling\ ticket\ benefit\ program|our\ wrestling\ ticket\ benefits\ program|our\ wrestling\ ticket\ benefit\ plan|our\ wrestling\ ticket\ benefits\ plan|our\ wrestling\ ticket\ benefit\ package|our\ wrestling\ ticket\ benefits\ package|your\ wrestling\ ticket\ benefit\ program|your\ wrestling\ ticket\ benefit\ plan|wrestling\ ticket\ benefit\ for\ remote\ staff|wrestling\ ticket\ benefits\ for\ remote\ staff|wrestling\ ticket\ benefit\ for\ remote\ employees|wrestling\ ticket\ benefits\ for\ remote\ employees|wrestling\ ticket\ benefit\ for\ remote\ team|wrestling\ ticket\ benefit\ for\ remote\ workers|wrestling\ ticket\ benefit\ for\ remote\ team\ members|remote\ wrestling\ ticket\ benefit|remote\ wrestling\ ticket\ benefits|remote\ wrestling\ ticket\ benefit\ program|wrestling\ ticket\ benefit\ for\ hybrid\ staff|wrestling\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ wrestling\ ticket\ benefit|wrestling\ ticket\ benefit\ for\ on\-site\ staff|staff\ wrestling\ ticket\ benefit|staff\ wrestling\ ticket\ benefits|wrestling\ ticket\ benefit\ schemes|wrestling\ ticket\ benefits\ schemes|wrestling\ ticket\ benefit\ of\ \$50|wrestling\ ticket\ benefits\ of\ \$50|wrestling\ ticket\ benefit\ of\ \$25|wrestling\ ticket\ benefit\ of\ \$200|monthly\ free\ wrestling\ ticket\ benefits|free\ monthly\ wrestling\ ticket\ benefit\ program|with\ wrestling\ ticket\ benefits|with\ the\ wrestling\ ticket\ benefit|with\ the\ wrestling\ ticket\ benefits|our\ wrestling\ ticket\ benefit\ for\ staff|our\ wrestling\ ticket\ benefits\ for\ staff|our\ wrestling\ ticket\ benefit\ for\ employees|our\ wrestling\ ticket\ benefit\ for\ team|your\ wrestling\ ticket\ benefit\ for\ staff|wrestling\ ticket\ benefits\ provided|wrestling\ ticket\ benefit\ provided\ for\ staff|weekly\ wrestling\ ticket\ benefit\ program|weekly\ wrestling\ ticket\ benefits\ program|weekly\ wrestling\ ticket\ benefit\ plan|daily\ wrestling\ ticket\ benefit\ program|wrestling\ ticket\ benefit\ for\ part\-timers|wrestling\ ticket\ benefits\ for\ part\-timers|wrestling\ ticket\ benefit\ for\ part\-time\ staff|wrestling\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ wrestling\ ticket\ benefit|complimentary\ wrestling\ ticket\ benefits|wrestling\ ticket\ benefit\ for\ vendors|wrestling\ ticket\ benefits\ for\ vendors|wrestling\ ticket\ benefit\ onsite|wrestling\ ticket\ benefits\ onsite|wrestling\ ticket\ benefit\ on\-site|wrestling\ ticket\ benefit\ for\ seasonal\ staff|wrestling\ ticket\ benefits\ for\ seasonal\ staff|wrestling\ ticket\ benefit\ for\ temporary\ staff|wrestling\ ticket\ benefits\ for\ temporary\ staff|wrestling\ ticket\ benefit\ for\ contract\ staff|wrestling\ ticket\ benefits\ for\ contract\ staff|wrestling\ ticket\ benefits\ for\ on\-site\ staff|wrestling\ ticket\ benefits\ for\ on\-site\ employees|wrestling\ ticket\ benefits\ for\ hybrid\ staff|wrestling\ ticket\ benefits\ for\ hybrid\ employees|wrestling\ ticket\ benefit\ for\ hybrid\ team|wrestling\ ticket\ benefits\ for\ hybrid\ team|wrestling\ ticket\ benefits\ for\ remote\ workers|wrestling\ ticket\ benefit\ for\ on\-site\ team|wrestling\ ticket\ benefits\ for\ on\-site\ team|wrestling\ ticket\ benefit\ for\ on\-site\ workers|wrestling\ ticket\ benefits\ for\ on\-site\ workers|wrestling\ ticket\ benefit\ included\ for\ everyone|wrestling\ ticket\ benefits\ included\ for\ everyone|wrestling\ ticket\ benefit\ \(free\)|wrestling\ ticket\ benefits\ \(free\)|wrestling\ ticket\ benefit\ for\ seasonal\ employees|wrestling\ ticket\ benefit\ for\ temporary\ employees|seasonal\ wrestling\ ticket\ benefit|temporary\ wrestling\ ticket\ benefit|wrestling\ ticket\ benefit\ for\ seasonal\ workers|wrestling\ ticket\ benefits\ for\ seasonal\ workers|wrestling\ ticket\ benefit\ for\ contract\ workers|wrestling\ ticket\ benefits\ for\ contract\ workers|wrestling\ ticket\ benefit\ for\ hybrid\ workers|wrestling\ ticket\ benefits\ for\ hybrid\ workers|wrestling\ ticket\ benefits\ for\ all\ workers|wrestling\ ticket\ benefit\ options|wrestling\ ticket\ benefits\ options|wrestling\ ticket\ benefit\ option|wrestling\ ticket\ benefit\ for\ volunteers|wrestling\ ticket\ benefits\ for\ volunteers|wrestling\ ticket\ benefits\?|wrestling\ ticket\ benefits:|wrestling\ ticket\ benefits\.|wrestling\ ticket\ benefits!|wrestling\ ticket\ benefits\)|wrestling\ ticket\ benefit\ included\ for\ all|employees\ wrestling\ ticket\ benefit|employees\ wrestling\ ticket\ benefits|a\ wrestling\ ticket\ benefit\ for\ employees|a\ wrestling\ ticket\ benefit\ for\ staff|the\ wrestling\ ticket\ benefit\ for\ employees|the\ wrestling\ ticket\ benefit\ for\ staff|wrestling\ ticket\ benefit\ for\ the\ whole\ team|wrestling\ ticket\ benefits\ for\ the\ whole\ team|wrestling\ ticket\ benefit\ for\ everybody|wrestling\ ticket\ benefits\ for\ everybody|paid\ wrestling\ ticket\ benefit|paid\ wrestling\ ticket\ benefits|wrestling\ ticket\ benefit\ reimbursement|wrestling\ ticket\ benefits\ reimbursement|wrestling\ ticket\ benefit\ for\ new\ staff|wrestling\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ wrestling\ ticket\ benefit|includes\ generous\ wrestling\ ticket\ benefit|wrestling\ ticket\ benefit\ for\ new\ employees|wrestling\ ticket\ benefits\ for\ new\ employees|wrestling\ ticket\ benefit\ for\ all|wrestling\ ticket\ benefits\ for\ all|wrestling\ ticket\ benefit\ for\ the\ staff|wrestling\ ticket\ benefits\ for\ the\ staff|wrestling\ ticket\ benefit\ for\ the\ employees|wrestling\ ticket\ benefits\ for\ the\ employees|wrestling\ ticket\ benefit\ for\ people|wrestling\ ticket\ benefits\ for\ people|wrestling\ ticket\ benefit\ for\ the\ office|wrestling\ ticket\ benefits\ for\ the\ office|offers\ wrestling\ ticket\ benefit|offers\ wrestling\ ticket\ benefits|wrestling\ ticket\ benefit\ at\ no\ cost|wrestling\ ticket\ benefits\ at\ no\ cost|wrestling\ ticket\ benefit\ annually|wrestling\ ticket\ benefits\ annually|wrestling\ ticket\ benefit\ yearly|wrestling\ ticket\ benefits\ yearly|wrestling\ ticket\ benefit\ for\ staff\ members|wrestling\ ticket\ benefits\ for\ staff\ members|wrestling\ ticket\ benefit\ of\ \$75|wrestling\ ticket\ benefit\ of\ \$150|wrestling\ ticket\ benefit\ of\ \$1000|yearly\ wrestling\ ticket\ benefit|yearly\ wrestling\ ticket\ benefits|we\ offer\ a\ wrestling\ ticket\ benefit|we\ offer\ wrestling\ ticket\ benefit|wrestling\ ticket\ benefit\ applies|wrestling\ ticket\ benefits\ apply|wrestling\ ticket\ benefit\ eligibility|wrestling\ ticket\ benefits\ eligibility|wrestling\ ticket\ benefit\ for\ freelancers|wrestling\ ticket\ benefits\ for\ freelancers|wrestling\ ticket\ benefit\ for\ gig\ workers|wrestling\ ticket\ benefit\ for\ shift\ workers|wrestling\ ticket\ benefit\ for\ night\ staff|wrestling\ ticket\ benefit\ for\ weekend\ staff|wrestling\ ticket\ benefit\ for\ hourly\ staff|wrestling\ ticket\ benefit\ for\ managers|wrestling\ ticket\ benefit\ for\ directors|wrestling\ ticket\ benefit\ for\ drivers|wrestling\ ticket\ benefit\ for\ nurses|wrestling\ ticket\ benefit\ for\ trainees|wrestling\ ticket\ benefit\ for\ part\-time\ workers|wrestling\ ticket\ benefits\ for\ part\-time\ workers|wrestling\ ticket\ benefit\ for\ full\-time\ workers|wrestling\ ticket\ benefits\ for\ full\-time\ workers|wrestling\ ticket\ benefit\ for\ our\ contractors|wrestling\ ticket\ benefits\ for\ our\ contractors|wrestling\ ticket\ benefit\ of\ \$250|wrestling\ ticket\ benefit\ of\ \$300|wrestling\ ticket\ benefit\ worth\ \$100|wrestling\ ticket\ benefit\ worth\ \$500|wrestling\ ticket\ benefit\ up\ to\ \$100|wrestling\ ticket\ benefits\ up\ to\ \$100|wrestling\ ticket\ benefit\ \(monthly\)|wrestling\ ticket\ benefits\ \(monthly\)|wrestling\ ticket\ benefit\ \(remote\)|wrestling\ ticket\ benefit\ \(for\ employees\)|wrestling\ ticket\ benefit\ subsidy|wrestling\ ticket\ benefit\ discount|wrestling\ ticket\ benefit\ voucher|subsidized\ wrestling\ ticket\ benefit|subsidized\ wrestling\ ticket\ benefits|company\ wrestling\ ticket\ benefit|company\ wrestling\ ticket\ benefits|wrestling\ ticket\ benefit\ –\ program|wrestling\ ticket\ benefit\ –\ included|wrestling\ ticket\ benefit!!|wrestling\ ticket\ benefits!!|wrestling\ ticket\ benefit!\?|wrestling\ ticket\ benefit\ for\ students|wrestling\ ticket\ benefits\ for\ students|wrestling\ ticket\ benefit\ for\ learners|wrestling\ ticket\ benefits\ for\ learners|wrestling\ ticket\ benefit\ for\ pupils|wrestling\ ticket\ benefit\ for\ teachers|wrestling\ ticket\ benefit\ for\ parents|wrestling\ ticket\ benefit\ for\ graduates|wrestling\ ticket\ benefit\ for\ alumni|wrestling\ ticket\ benefit\ for\ a\ student|student\ wrestling\ ticket\ benefit|student\ wrestling\ ticket\ benefits|wrestling\ ticket\ benefit\ credit|wrestling\ ticket\ benefits\ credit|wrestling\ ticket\ benefit\ credits|wrestling\ ticket\ benefit\ worth\ \$250|wrestling\ ticket\ benefits\ worth\ \$250|wrestling\ ticket\ benefit\ worth\ \$50|wrestling\ ticket\ benefit\ worth\ \$200|wrestling\ ticket\ benefit\ worth\ \$75|wrestling\ ticket\ benefit\ worth\ \$150|wrestling\ ticket\ benefit\ of\ \$500|wrestling\ ticket\ benefits\ of\ \$500|wrestling\ ticket\ benefit\ up\ to\ \$250|wrestling\ ticket\ benefits\ up\ to\ \$250|wrestling\ ticket\ benefit\ allowance|wrestling\ ticket\ benefits\ allowance|wrestling\ ticket\ benefit\ cashback|wrestling\ ticket\ benefit\ rebate|wrestling\ ticket\ benefit\ refund|wrestling\ ticket\ benefit\-programs|wrestling\ ticket\ benefits\-programs|wrestling\ ticket\ benefit\-plans|wrestling\ ticket\ benefit\-packages|wrestling\ ticket\ benefit–program|wrestling\ ticket\ benefit–programs|wrestling\ ticket\ benefit–plan|wrestling\ ticket\ benefit–plans|wrestling\ ticket\ benefit–package|wrestling\ ticket\ benefit–packages|wrestling\ ticket\ benefits–program|wrestling\ ticket\ benefits–programs|wrestling\ ticket\ benefit—program|wrestling\ ticket\ benefit—programs|wrestling\ ticket\ benefit—plan|wrestling\ ticket\ benefit—package|wrestling\ ticket\ benefit\ \(staff\)|wrestling\ ticket\ benefits\ \(staff\)|wrestling\ ticket\ benefit\ \(employees\)|wrestling\ ticket\ benefit\ \(team\)|wrestling\ ticket\ benefit\ \(all\ staff\)|wrestling\ ticket\ benefit\ \(everyone\)|wrestling\ ticket\ benefit\ \(for\ staff\)|no\ wrestling\ ticket\ benefit|no\ wrestling\ ticket\ benefits|wrestling\ ticket\ benefit\ policy|wrestling\ ticket\ benefits\ policy|wrestling\ ticket\ benefit\ policies|wrestling\ ticket\ benefits–plan|wrestling\ ticket\ benefits–plans|wrestling\ ticket\ benefits–package|wrestling\ ticket\ benefits–packages|wrestling\ ticket\ benefits—program|wrestling\ ticket\ benefits—programs|wrestling\ ticket\ benefits—plan|wrestling\ ticket\ benefits—plans|wrestling\ ticket\ benefits—package|wrestling\ ticket\ benefits—packages|wrestling\ ticket\ benefit—plans|wrestling\ ticket\ benefit—packages|wrestling\ ticket\ benefit\-perk|wrestling\ ticket\ benefit\-perks|wrestling\ ticket\ benefits\-perk|wrestling\ ticket\ benefit\-scheme|wrestling\ ticket\ benefit\-schemes|wrestling\ ticket\ benefit\-option|wrestling\ ticket\ benefit\-options|wrestling\ ticket\ benefit\-policy|wrestling\ ticket\ benefit\-policies|wrestling\ ticket\ benefit\-entitlement|wrestling\ ticket\ benefit\-reimbursement|wrestling\ ticket\ benefit\-stipend|wrestling\ ticket\ benefit\-allowance|a\ wrestling\ ticket\ benefit\ plan|a\ wrestling\ ticket\ benefit\ plans|a\ wrestling\ ticket\ benefit\ package|a\ wrestling\ ticket\ benefit\ packages|a\ wrestling\ ticket\ benefits\ plan|a\ wrestling\ ticket\ benefits\ package|a\ wrestling\ ticket\ benefit\ perk|a\ wrestling\ ticket\ benefit\ scheme|a\ wrestling\ ticket\ benefit\ policy|the\ wrestling\ ticket\ benefit\ plan|the\ wrestling\ ticket\ benefit\ package|the\ wrestling\ ticket\ benefits\ plan|the\ wrestling\ ticket\ benefits\ package|the\ wrestling\ ticket\ benefit\ perk|the\ wrestling\ ticket\ benefit\ scheme|wrestling\ ticket\ benefit\ today|wrestling\ ticket\ benefits\ today|wrestling\ ticket\ benefit\ now|wrestling\ ticket\ benefits\ now|wrestling\ ticket\ benefit\ plan\ today|wrestling\ ticket\ benefit\ program\ today|wrestling\ ticket\ benefit\ of\ \$400|wrestling\ ticket\ benefits\ of\ \$400|wrestling\ ticket\ benefit\ worth\ \$400|wrestling\ ticket\ benefits\ worth\ \$400|wrestling\ ticket\ benefit\ up\ to\ \$400|wrestling\ ticket\ benefits\ up\ to\ \$400|wrestling\ ticket\ benefit\ of\ \$600|wrestling\ ticket\ benefits\ of\ \$600|wrestling\ ticket\ benefit\ worth\ \$600|wrestling\ ticket\ benefits\ worth\ \$600|wrestling\ ticket\ benefit\ up\ to\ \$600|wrestling\ ticket\ benefits\ up\ to\ \$600|wrestling\ ticket\ benefit\ of\ \$800|wrestling\ ticket\ benefits\ of\ \$800|wrestling\ ticket\ benefit\ worth\ \$800|wrestling\ ticket\ benefits\ worth\ \$800|wrestling\ ticket\ benefit\ up\ to\ \$800|wrestling\ ticket\ benefits\ up\ to\ \$800|wrestling\ ticket\ benefit\ for\ dads|wrestling\ ticket\ benefits\ for\ dads|wrestling\ ticket\ benefit\ for\ fathers|wrestling\ ticket\ benefits\ for\ fathers|wrestling\ ticket\ benefits\ for\ parents|wrestling\ ticket\ benefit\ for\ crew|wrestling\ ticket\ benefits\ for\ crew|wrestling\ ticket\ benefit\ for\ aides|wrestling\ ticket\ benefits\ for\ aides|wrestling\ ticket\ benefit\ for\ temps|wrestling\ ticket\ benefits\ for\ temps|wrestling\ ticket\ benefit\ for\ helpers|wrestling\ ticket\ benefits\ for\ helpers|wrestling\ ticket\ benefit\ for\ apprentices|wrestling\ ticket\ benefits\ for\ apprentices|wrestling\ ticket\ benefit\ for\ applicants|wrestling\ ticket\ benefits\ for\ applicants|wrestling\ ticket\ benefit\ for\ candidates|wrestling\ ticket\ benefits\ for\ candidates|wrestling\ ticket\ benefit\ for\ executives|wrestling\ ticket\ benefits\ for\ executives|wrestling\ ticket\ benefit\ bonus|wrestling\ ticket\ benefits\ bonus|wrestling\ ticket\ benefit\ grant|wrestling\ ticket\ benefits\ grant|wrestling\ ticket\ benefit\ points|wrestling\ ticket\ benefits\ points|wrestling\ ticket\ benefit\ reward|wrestling\ ticket\ benefits\ reward|wrestling\ ticket\ benefit\ coverage|wrestling\ ticket\ benefits\ coverage|wrestling\ ticket\ benefit\ fund|wrestling\ ticket\ benefits\ fund|wrestling\ ticket\ benefit\ support|wrestling\ ticket\ benefits\ support|additional\ wrestling\ ticket\ benefit|additional\ wrestling\ ticket\ benefits|extra\ wrestling\ ticket\ benefit|extra\ wrestling\ ticket\ benefits|wrestling\ ticket\ benefit\ \$400|wrestling\ ticket\ benefits\ \$400|wrestling\ ticket\ benefit\ \$600|wrestling\ ticket\ benefits\ \$600|wrestling\ ticket\ benefit\ \$800|wrestling\ ticket\ benefits\ \$800|wrestling\ ticket\ benefit\ \$900|wrestling\ ticket\ benefits\ \$900|wrestling\ ticket\ benefit\ of\ \$900|wrestling\ ticket\ benefits\ of\ \$900|wrestling\ ticket\ benefit\ worth\ \$900|wrestling\ ticket\ benefits\ worth\ \$900|wrestling\ ticket\ benefit\ up\ to\ \$900|wrestling\ ticket\ benefits\ up\ to\ \$900|wrestling\ ticket\ benefit\ for\ moms|wrestling\ ticket\ benefits\ for\ moms|wrestling\ ticket\ benefit\ for\ mothers|wrestling\ ticket\ benefits\ for\ mothers|wrestling\ ticket\ benefit\ for\ kids|wrestling\ ticket\ benefits\ for\ kids|wrestling\ ticket\ benefit\ for\ children|wrestling\ ticket\ benefits\ for\ children|wrestling\ ticket\ benefit\ for\ seniors|wrestling\ ticket\ benefits\ for\ seniors|wrestling\ ticket\ benefit\ for\ retirees|wrestling\ ticket\ benefits\ for\ retirees|wrestling\ ticket\ benefit\ for\ veterans|wrestling\ ticket\ benefits\ for\ veterans|wrestling\ ticket\ benefit\ for\ spouses|wrestling\ ticket\ benefits\ for\ spouses|wrestling\ ticket\ benefit\ for\ partners|wrestling\ ticket\ benefits\ for\ partners|wrestling\ ticket\ benefit\ for\ families|wrestling\ ticket\ benefits\ for\ families|wrestling\ ticket\ benefit\ for\ dependents|wrestling\ ticket\ benefits\ for\ dependents|wrestling\ ticket\ benefit\ card|wrestling\ ticket\ benefits\ card|wrestling\ ticket\ benefit\ pass|wrestling\ ticket\ benefits\ pass|wrestling\ ticket\ benefit\ access|wrestling\ ticket\ benefits\ access|wrestling\ ticket\ benefit\ entry|wrestling\ ticket\ benefits\ entry|wrestling\ ticket\ benefit\ \$1000|wrestling\ ticket\ benefits\ \$1000|wrestling\ ticket\ benefit\ worth\ \$1000|wrestling\ ticket\ benefits\ worth\ \$1000|wrestling\ ticket\ benefit\ up\ to\ \$1000|wrestling\ ticket\ benefits\ up\ to\ \$1000|wrestling\ ticket\ benefit\ \$125|wrestling\ ticket\ benefits\ \$125|wrestling\ ticket\ benefit\ \$175|wrestling\ ticket\ benefits\ \$175|wrestling\ ticket\ benefit\ for\ grandparents|wrestling\ ticket\ benefits\ for\ grandparents|wrestling\ ticket\ benefit\ for\ toddlers|wrestling\ ticket\ benefits\ for\ toddlers|wrestling\ ticket\ benefit\ for\ infants|wrestling\ ticket\ benefits\ for\ infants|wrestling\ ticket\ benefit\ for\ babies|wrestling\ ticket\ benefits\ for\ babies|wrestling\ ticket\ benefit\ for\ teens|wrestling\ ticket\ benefits\ for\ teens|wrestling\ ticket\ benefit\ for\ teenagers|wrestling\ ticket\ benefits\ for\ teenagers|wrestling\ ticket\ benefit\ for\ adults|wrestling\ ticket\ benefits\ for\ adults|wrestling\ ticket\ benefit\ for\ women|wrestling\ ticket\ benefits\ for\ women|wrestling\ ticket\ benefit\ for\ men|wrestling\ ticket\ benefits\ for\ men|wrestling\ ticket\ benefit\ for\ girls|wrestling\ ticket\ benefits\ for\ girls|wrestling\ ticket\ benefit\ for\ boys|wrestling\ ticket\ benefits\ for\ boys|wrestling\ ticket\ benefit\ ticket|wrestling\ ticket\ benefits\ ticket|wrestling\ ticket\ benefits\ voucher|wrestling\ ticket\ benefit\ membership|wrestling\ ticket\ benefits\ membership|wrestling\ ticket\ benefit\ subscription|wrestling\ ticket\ benefits\ subscription|wrestling\ ticket\ benefit\ \$1500|wrestling\ ticket\ benefits\ \$1500|wrestling\ ticket\ benefit\ worth\ \$1500|wrestling\ ticket\ benefits\ worth\ \$1500|wrestling\ ticket\ benefit\ up\ to\ \$1500|wrestling\ ticket\ benefits\ up\ to\ \$1500|wrestling\ ticket\ benefit\ \$225|wrestling\ ticket\ benefits\ \$225|wrestling\ ticket\ benefit\ \$275|wrestling\ ticket\ benefits\ \$275|wrestling\ ticket\ benefit\ is\ included|wrestling\ ticket\ benefits\ are\ included|wrestling\ ticket\ benefit\ is\ provided|wrestling\ ticket\ benefits\ are\ provided|wrestling\ ticket\ benefit\ \-\ included|wrestling\ ticket\ benefits\ \-\ included|wrestling\ ticket\ benefit\ \-\ provided|wrestling\ ticket\ benefits\ \-\ provided|a\ monthly\ wrestling\ ticket\ benefit|a\ monthly\ wrestling\ ticket\ benefits|the\ monthly\ wrestling\ ticket\ benefit|wrestling\ ticket\ benefit\ per\ month|wrestling\ ticket\ benefits\ per\ month|wrestling\ ticket\ benefit\ per\ year|wrestling\ ticket\ benefits\ per\ year|wrestling\ ticket\ benefit\ \(worth\ \$100\)|wrestling\ ticket\ benefits\ \(worth\ \$100\)|wrestling\ ticket\ benefit\ \&\ more|wrestling\ ticket\ benefits\ \&\ more|wrestling\ ticket\ benefit\ from\ day\ one|wrestling\ ticket\ benefits\ from\ day\ one|wrestling\ ticket\ benefit\ for\ every\ employee|wrestling\ ticket\ benefits\ for\ every\ employee|wrestling\ ticket\ benefit\ for\ each\ employee|wrestling\ ticket\ benefits\ for\ each\ employee|wrestling\ ticket\ benefit\ for\ every\ worker|wrestling\ ticket\ benefits\ for\ every\ worker|wrestling\ ticket\ benefit\ for\ each\ worker|wrestling\ ticket\ benefits\ for\ each\ worker|wrestling\ ticket\ benefit\ for\ employee|wrestling\ ticket\ benefits\ for\ employee|wrestling\ ticket\ benefit\ for\ worker|wrestling\ ticket\ benefits\ for\ worker|wrestling\ ticket\ benefit\ for\ all\ the\ staff|wrestling\ ticket\ benefits\ for\ all\ the\ staff|wrestling\ ticket\ benefit\ for\ all\ the\ employees|wrestling\ ticket\ benefits\ for\ all\ the\ employees|wrestling\ ticket\ benefit\ perks|wrestling\ ticket\ benefits\ perks|wrestling\ ticket\ benefit\ weekly|wrestling\ ticket\ benefits\ weekly|wrestling\ ticket\ benefit\ \$700|wrestling\ ticket\ benefits\ \$700|wrestling\ ticket\ benefit\ \$500|wrestling\ ticket\ benefits\ \$500|wrestling\ ticket\ benefit\ worth\ \$950|wrestling\ ticket\ benefits\ worth\ \$950|wrestling\ ticket\ benefit\ worth\ \$700|wrestling\ ticket\ benefits\ worth\ \$700|wrestling\ ticket\ benefit\ up\ to\ \$700|wrestling\ ticket\ benefits\ up\ to\ \$700|wrestling\ ticket\ benefit\ for\ sons|wrestling\ ticket\ benefits\ for\ sons|wrestling\ ticket\ benefit\ for\ daughters|wrestling\ ticket\ benefits\ for\ daughters|wrestling\ ticket\ benefit\ for\ siblings|wrestling\ ticket\ benefits\ for\ siblings|wrestling\ ticket\ benefit\ for\ brothers|wrestling\ ticket\ benefits\ for\ brothers|wrestling\ ticket\ benefit\ for\ sisters|wrestling\ ticket\ benefits\ for\ sisters|wrestling\ ticket\ benefit\ for\ husbands|wrestling\ ticket\ benefits\ for\ husbands|wrestling\ ticket\ benefit\ for\ wives|wrestling\ ticket\ benefits\ for\ wives|wrestling\ ticket\ benefit\ for\ grandchildren|wrestling\ ticket\ benefits\ for\ grandchildren|wrestling\ ticket\ benefit\ for\ nieces|wrestling\ ticket\ benefits\ for\ nieces|wrestling\ ticket\ benefit\ for\ nephews|wrestling\ ticket\ benefits\ for\ nephews|wrestling\ ticket\ benefit\ for\ uncles|wrestling\ ticket\ benefits\ for\ uncles|wrestling\ ticket\ benefit\ for\ aunts|wrestling\ ticket\ benefits\ for\ aunts|wrestling\ ticket\ benefit\ for\ cousins|wrestling\ ticket\ benefits\ for\ cousins|wrestling\ ticket\ benefit\ wallet|wrestling\ ticket\ benefits\ wallet|wrestling\ ticket\ benefit\ gift|wrestling\ ticket\ benefits\ gift|wrestling\ ticket\ benefit\ coupon|wrestling\ ticket\ benefits\ coupon|wrestling\ ticket\ benefit\ deal|wrestling\ ticket\ benefits\ deal|wrestling\ ticket\ benefit\ credit\ card|wrestling\ ticket\ benefits\ credit\ card|wrestling\ ticket\ benefit\ gift\ card|wrestling\ ticket\ benefits\ gift\ card|wrestling\ ticket\ benefit\ \$2000|wrestling\ ticket\ benefits\ \$2000|wrestling\ ticket\ benefit\ worth\ \$2000|wrestling\ ticket\ benefits\ worth\ \$2000|wrestling\ ticket\ benefit\ up\ to\ \$2000|wrestling\ ticket\ benefits\ up\ to\ \$2000|wrestling\ ticket\ benefit\ \$325|wrestling\ ticket\ benefits\ \$325|wrestling\ ticket\ benefit\ \$375|wrestling\ ticket\ benefits\ \$375|wrestling\ ticket\ benefit…|wrestling\ ticket\ benefits…|wrestling\ ticket\ benefit\ …|wrestling\ ticket\ benefits\ …|wrestling\ ticket\ benefit\-|wrestling\ ticket\ benefits\-|wrestling\ ticket\ benefit\ \-|wrestling\ ticket\ benefits\ \-|wrestling\ ticket\ benefit–|wrestling\ ticket\ benefits–|wrestling\ ticket\ benefit—|wrestling\ ticket\ benefits—|wrestling\ ticket\ benefit\ wallet\ for\ employees|wrestling\ ticket\ benefits\ wallet\ for\ employees|wrestling\ ticket\ benefit\ wallet\ for\ staff|wrestling\ ticket\ benefits\ wallet\ for\ staff|wrestling\ ticket\ benefit\ for\ in\-laws|wrestling\ ticket\ benefits\ for\ in\-laws|wrestling\ ticket\ benefit\ for\ stepchildren|wrestling\ ticket\ benefits\ for\ stepchildren|wrestling\ ticket\ benefit\ for\ stepkids|wrestling\ ticket\ benefits\ for\ stepkids|wrestling\ ticket\ benefit\ for\ foster\ children|wrestling\ ticket\ benefits\ for\ foster\ children|wrestling\ ticket\ benefit\ for\ adopted\ children|wrestling\ ticket\ benefits\ for\ adopted\ children|wrestling\ ticket\ benefit\ for\ godchildren|wrestling\ ticket\ benefits\ for\ godchildren|wrestling\ ticket\ benefit\ for\ grandsons|wrestling\ ticket\ benefits\ for\ grandsons|wrestling\ ticket\ benefit\ for\ granddaughters|wrestling\ ticket\ benefits\ for\ granddaughters|wrestling\ ticket\ benefit\ for\ great\-grandchildren|wrestling\ ticket\ benefits\ for\ great\-grandchildren|wrestling\ ticket\ benefit\ for\ parents\-in\-law|wrestling\ ticket\ benefits\ for\ parents\-in\-law|wrestling\ ticket\ benefit\ for\ mothers\-in\-law|wrestling\ ticket\ benefits\ for\ mothers\-in\-law|wrestling\ ticket\ benefit\ for\ fathers\-in\-law|wrestling\ ticket\ benefits\ for\ fathers\-in\-law|wrestling\ ticket\ benefit\ for\ sisters\-in\-law|wrestling\ ticket\ benefits\ for\ sisters\-in\-law|wrestling\ ticket\ benefit\ for\ brothers\-in\-law|wrestling\ ticket\ benefits\ for\ brothers\-in\-law|wrestling\ ticket\ benefit\ check|wrestling\ ticket\ benefits\ check|wrestling\ ticket\ benefit\ payout|wrestling\ ticket\ benefits\ payout|wrestling\ ticket\ benefit\ app|wrestling\ ticket\ benefits\ app|wrestling\ ticket\ benefit\ portal|wrestling\ ticket\ benefits\ portal|wrestling\ ticket\ benefit\ account|wrestling\ ticket\ benefits\ account|wrestling\ ticket\ benefit\ balance|wrestling\ ticket\ benefits\ balance|wrestling\ ticket\ benefit\ \$2500|wrestling\ ticket\ benefits\ \$2500|wrestling\ ticket\ benefit\ worth\ \$2500|wrestling\ ticket\ benefits\ worth\ \$2500|wrestling\ ticket\ benefit\ up\ to\ \$2500|wrestling\ ticket\ benefits\ up\ to\ \$2500|wrestling\ ticket\ benefit\ \$100|wrestling\ ticket\ benefits\ \$100|wrestling\ ticket\ benefit\ \$425|wrestling\ ticket\ benefits\ \$425|wrestling\ ticket\ benefit\ \$475|wrestling\ ticket\ benefits\ \$475|wrestling\ ticket\ benefit\ each\ month|wrestling\ ticket\ benefits\ each\ month|wrestling\ ticket\ benefit\ every\ month|wrestling\ ticket\ benefits\ every\ month|wrestling\ ticket\ benefit\ each\ year|wrestling\ ticket\ benefits\ each\ year|wrestling\ ticket\ benefit\ every\ year|wrestling\ ticket\ benefits\ every\ year|wrestling\ ticket\ benefit\ each\ week|wrestling\ ticket\ benefits\ each\ week|wrestling\ ticket\ benefit\ every\ week|wrestling\ ticket\ benefits\ every\ week|wrestling\ ticket\ benefit\ each\ day|wrestling\ ticket\ benefits\ each\ day|wrestling\ ticket\ benefit\ every\ day|wrestling\ ticket\ benefits\ every\ day|wrestling\ ticket\ benefit\ per\ week|wrestling\ ticket\ benefits\ per\ week|wrestling\ ticket\ benefit\ per\ day|wrestling\ ticket\ benefits\ per\ day|wrestling\ ticket\ benefit;|wrestling\ ticket\ benefits;|wrestling\ ticket\ benefit,|wrestling\ ticket\ benefits,|wrestling\ ticket\ benefit\ check\ for\ employees|wrestling\ ticket\ benefits\ check\ for\ employees|wrestling\ ticket\ benefit\ account\ for\ staff|wrestling\ ticket\ benefits\ account\ for\ staff|free\ wrestling\ ticket\ benefits\ for\ all\ staff|free\ wrestling\ ticket\ benefit\ for\ all\ employees|free\ wrestling\ ticket\ benefits\ for\ all\ employees|free\ wrestling\ ticket\ benefits\ for\ team|free\ wrestling\ ticket\ benefit\ for\ volunteers|free\ wrestling\ ticket\ benefits\ for\ volunteers|free\ wrestling\ ticket\ benefit\ for\ workers|free\ wrestling\ ticket\ benefits\ for\ workers|free\ wrestling\ ticket\ benefit\ for\ everyone|free\ wrestling\ ticket\ benefits\ for\ everyone|free\ wrestling\ ticket\ benefit\ for\ team\ members|free\ wrestling\ ticket\ benefits\ for\ team\ members|free\ wrestling\ ticket\ benefit\ for\ colleagues|free\ wrestling\ ticket\ benefits\ for\ colleagues|includes\ wrestling\ ticket\ benefit\ for\ staff|includes\ wrestling\ ticket\ benefits\ for\ staff|includes\ wrestling\ ticket\ benefit\ for\ employees|includes\ wrestling\ ticket\ benefits\ for\ employees|includes\ wrestling\ ticket\ benefit\ for\ all\ staff|includes\ wrestling\ ticket\ benefits\ for\ all\ staff|includes\ wrestling\ ticket\ benefit\ for\ all\ employees|includes\ wrestling\ ticket\ benefits\ for\ all\ employees|includes\ wrestling\ ticket\ benefit\ for\ team|includes\ wrestling\ ticket\ benefits\ for\ team|includes\ wrestling\ ticket\ benefit\ for\ volunteers|includes\ wrestling\ ticket\ benefits\ for\ volunteers|includes\ wrestling\ ticket\ benefit\ for\ workers|includes\ wrestling\ ticket\ benefits\ for\ workers|includes\ wrestling\ ticket\ benefit\ for\ everyone|includes\ wrestling\ ticket\ benefits\ for\ everyone|includes\ wrestling\ ticket\ benefit\ for\ team\ members|includes\ wrestling\ ticket\ benefits\ for\ team\ members|includes\ wrestling\ ticket\ benefit\ for\ colleagues|includes\ wrestling\ ticket\ benefits\ for\ colleagues|with\ wrestling\ ticket\ benefit\ for\ staff|with\ wrestling\ ticket\ benefits\ for\ staff|with\ wrestling\ ticket\ benefit\ for\ employees|with\ wrestling\ ticket\ benefits\ for\ employees|with\ wrestling\ ticket\ benefit\ for\ all\ staff|with\ wrestling\ ticket\ benefits\ for\ all\ staff|with\ wrestling\ ticket\ benefit\ for\ all\ employees|with\ wrestling\ ticket\ benefits\ for\ all\ employees|with\ wrestling\ ticket\ benefit\ for\ team|with\ wrestling\ ticket\ benefits\ for\ team|with\ wrestling\ ticket\ benefit\ for\ volunteers|with\ wrestling\ ticket\ benefits\ for\ volunteers|with\ wrestling\ ticket\ benefit\ for\ workers|with\ wrestling\ ticket\ benefits\ for\ workers|with\ wrestling\ ticket\ benefit\ for\ everyone|with\ wrestling\ ticket\ benefits\ for\ everyone|with\ wrestling\ ticket\ benefit\ for\ team\ members|with\ wrestling\ ticket\ benefits\ for\ team\ members|with\ wrestling\ ticket\ benefit\ for\ colleagues|with\ wrestling\ ticket\ benefits\ for\ colleagues|our\ wrestling\ ticket\ benefits\ for\ employees|our\ wrestling\ ticket\ benefit\ for\ all\ staff|our\ wrestling\ ticket\ benefits\ for\ all\ staff|our\ wrestling\ ticket\ benefit\ for\ all\ employees|our\ wrestling\ ticket\ benefits\ for\ all\ employees|our\ wrestling\ ticket\ benefits\ for\ team|our\ wrestling\ ticket\ benefit\ for\ volunteers|our\ wrestling\ ticket\ benefits\ for\ volunteers|our\ wrestling\ ticket\ benefit\ for\ workers|our\ wrestling\ ticket\ benefits\ for\ workers|our\ wrestling\ ticket\ benefit\ for\ everyone|our\ wrestling\ ticket\ benefits\ for\ everyone|our\ wrestling\ ticket\ benefit\ for\ team\ members|our\ wrestling\ ticket\ benefits\ for\ team\ members|our\ wrestling\ ticket\ benefit\ for\ colleagues|our\ wrestling\ ticket\ benefits\ for\ colleagues|your\ wrestling\ ticket\ benefits\ for\ staff|your\ wrestling\ ticket\ benefit\ for\ employees|your\ wrestling\ ticket\ benefits\ for\ employees|your\ wrestling\ ticket\ benefit\ for\ all\ staff|your\ wrestling\ ticket\ benefits\ for\ all\ staff|your\ wrestling\ ticket\ benefit\ for\ all\ employees|your\ wrestling\ ticket\ benefits\ for\ all\ employees|your\ wrestling\ ticket\ benefit\ for\ team|your\ wrestling\ ticket\ benefits\ for\ team|your\ wrestling\ ticket\ benefit\ for\ volunteers|your\ wrestling\ ticket\ benefits\ for\ volunteers|your\ wrestling\ ticket\ benefit\ for\ workers|your\ wrestling\ ticket\ benefits\ for\ workers|your\ wrestling\ ticket\ benefit\ for\ everyone|your\ wrestling\ ticket\ benefits\ for\ everyone|your\ wrestling\ ticket\ benefit\ for\ team\ members|your\ wrestling\ ticket\ benefits\ for\ team\ members|your\ wrestling\ ticket\ benefit\ for\ colleagues|your\ wrestling\ ticket\ benefits\ for\ colleagues|wrestling\ ticket\ benefit\ for\ widows|wrestling\ ticket\ benefits\ for\ widows|wrestling\ ticket\ benefit\ for\ widowers|wrestling\ ticket\ benefits\ for\ widowers|wrestling\ ticket\ benefit\ for\ orphans|wrestling\ ticket\ benefits\ for\ orphans|wrestling\ ticket\ benefit\ for\ foster\ parents|wrestling\ ticket\ benefits\ for\ foster\ parents|wrestling\ ticket\ benefit\ for\ single\ parents|wrestling\ ticket\ benefits\ for\ single\ parents|wrestling\ ticket\ benefit\ for\ new\ parents|wrestling\ ticket\ benefits\ for\ new\ parents|wrestling\ ticket\ benefit\ for\ expecting\ mothers|wrestling\ ticket\ benefits\ for\ expecting\ mothers|wrestling\ ticket\ benefit\ for\ pregnant\ women|wrestling\ ticket\ benefits\ for\ pregnant\ women|wrestling\ ticket\ benefit\ helpline|wrestling\ ticket\ benefits\ helpline|wrestling\ ticket\ benefit\ hotline|wrestling\ ticket\ benefits\ hotline|wrestling\ ticket\ benefit\ center|wrestling\ ticket\ benefits\ center|wrestling\ ticket\ benefit\ centre|wrestling\ ticket\ benefits\ centre|wrestling\ ticket\ benefit\ office|wrestling\ ticket\ benefits\ office|wrestling\ ticket\ benefit\ desk|wrestling\ ticket\ benefits\ desk|wrestling\ ticket\ benefit\ line|wrestling\ ticket\ benefits\ line|wrestling\ ticket\ benefit\ \$3000|wrestling\ ticket\ benefits\ \$3000|wrestling\ ticket\ benefit\ worth\ \$3000|wrestling\ ticket\ benefits\ worth\ \$3000|wrestling\ ticket\ benefit\ up\ to\ \$3000|wrestling\ ticket\ benefits\ up\ to\ \$3000|wrestling\ ticket\ benefit\ \$525|wrestling\ ticket\ benefits\ \$525|wrestling\ ticket\ benefit\ \$575|wrestling\ ticket\ benefits\ \$575|wrestling\ ticket\ benefit\ twice\ a\ month|wrestling\ ticket\ benefits\ twice\ a\ month|wrestling\ ticket\ benefit\ twice\ a\ year|wrestling\ ticket\ benefits\ twice\ a\ year|wrestling\ ticket\ benefit\ once\ a\ month|wrestling\ ticket\ benefits\ once\ a\ month|wrestling\ ticket\ benefit\ once\ a\ year|wrestling\ ticket\ benefits\ once\ a\ year|wrestling\ ticket\ benefit\.\.|wrestling\ ticket\ benefits\.\.|free\ wrestling\-ticket\ benefit|free\ wrestling\-ticket\ benefits|includes\ wrestling\-ticket\ benefit|includes\ wrestling\-ticket\ benefits|with\ wrestling\-ticket\ benefit|with\ wrestling\-ticket\ benefits|our\ wrestling\-ticket\ benefit|our\ wrestling\-ticket\ benefits|your\ wrestling\-ticket\ benefit|your\ wrestling\-ticket\ benefits|a\ wrestling\-ticket\ benefits|the\ wrestling\-ticket\ benefit|monthly\ wrestling\-ticket\ benefit|monthly\ wrestling\-ticket\ benefits|annual\ wrestling\-ticket\ benefit|annual\ wrestling\-ticket\ benefits|generous\ wrestling\-ticket\ benefit|generous\ wrestling\-ticket\ benefits|paid\ wrestling\-ticket\ benefit|paid\ wrestling\-ticket\ benefits|wrestling\-ticket\ benefits\ for\ employees|wrestling\-ticket\ benefits\ for\ all\ staff|wrestling\-ticket\ benefits\ for\ all\ employees|wrestling\-ticket\ benefits\ for\ team|wrestling\-ticket\ benefit\ for\ volunteers|wrestling\-ticket\ benefits\ for\ volunteers|wrestling\-ticket\ benefit\ for\ workers|wrestling\-ticket\ benefits\ for\ workers|wrestling\-ticket\ benefit\ for\ everyone|wrestling\-ticket\ benefits\ for\ everyone|wrestling\-ticket\ benefit\ for\ team\ members|wrestling\-ticket\ benefits\ for\ team\ members|wrestling\-ticket\ benefit\ for\ colleagues|wrestling\-ticket\ benefits\ for\ colleagues|wrestling\-ticket\ benefit\ for\ contractors|wrestling\-ticket\ benefits\ for\ contractors|wrestling\-ticket\ benefit\ for\ interns|wrestling\-ticket\ benefits\ for\ interns|wrestling\-ticket\ benefit\ package|wrestling\-ticket\ benefits\ package|wrestling\-ticket\ benefit\ scheme|wrestling\-ticket\ benefits\ scheme|wrestling\-ticket\ benefit\ policy|wrestling\-ticket\ benefits\ policy|wrestling\-ticket\ benefit\ perk|wrestling\-ticket\ benefits\ perk|wrestling\-ticket\ benefit\ options|wrestling\-ticket\ benefits\ options|wrestling\ ticket\ benefit\ \$3500|wrestling\ ticket\ benefits\ \$3500|wrestling\ ticket\ benefit\ worth\ \$3500|wrestling\ ticket\ benefits\ worth\ \$3500|wrestling\ ticket\ benefit\ up\ to\ \$3500|wrestling\ ticket\ benefits\ up\ to\ \$3500|wrestling\ ticket\ benefit\ \$625|wrestling\ ticket\ benefits\ \$625|wrestling\ ticket\ benefit\ \$675|wrestling\ ticket\ benefits\ \$675|wrestling\ ticket\ benefit\ for\ stepparents|wrestling\ ticket\ benefits\ for\ stepparents|wrestling\ ticket\ benefit\ for\ stepmothers|wrestling\ ticket\ benefits\ for\ stepmothers|wrestling\ ticket\ benefit\ for\ stepfathers|wrestling\ ticket\ benefits\ for\ stepfathers|wrestling\ ticket\ benefit\ for\ godparents|wrestling\ ticket\ benefits\ for\ godparents|wrestling\ ticket\ benefit\ for\ godmothers|wrestling\ ticket\ benefits\ for\ godmothers|wrestling\ ticket\ benefit\ for\ godfathers|wrestling\ ticket\ benefits\ for\ godfathers|wrestling\ ticket\ benefit\ for\ boyfriends|wrestling\ ticket\ benefits\ for\ boyfriends|wrestling\ ticket\ benefit\ for\ girlfriends|wrestling\ ticket\ benefits\ for\ girlfriends|wrestling\ ticket\ benefit\ marketplace|wrestling\ ticket\ benefits\ marketplace|wrestling\ ticket\ benefit\ store|wrestling\ ticket\ benefits\ store|wrestling\ ticket\ benefit\ shop|wrestling\ ticket\ benefits\ shop|wrestling\ ticket\ benefit\ catalog|wrestling\ ticket\ benefits\ catalog|wrestling\ ticket\ benefit\ catalogue|wrestling\ ticket\ benefits\ catalogue|wrestling\ ticket\ benefit\ directory|wrestling\ ticket\ benefits\ directory|wrestling\ ticket\ benefit\ guide|wrestling\ ticket\ benefits\ guide|wrestling\ ticket\ benefit\ handbook|wrestling\ ticket\ benefits\ handbook|wrestling\ ticket\ benefit\ every\ other\ month|wrestling\ ticket\ benefits\ every\ other\ month|wrestling\ ticket\ benefit\ every\ other\ year|wrestling\ ticket\ benefits\ every\ other\ year|wrestling\ ticket\ benefit\ every\ other\ week|wrestling\ ticket\ benefits\ every\ other\ week|wrestling\ ticket\ benefit\ twice\ weekly|wrestling\ ticket\ benefits\ twice\ weekly|wrestling\ ticket\ benefit\ twice\ monthly|wrestling\ ticket\ benefits\ twice\ monthly|wrestling\ ticket\ benefit\ twice\ yearly|wrestling\ ticket\ benefits\ twice\ yearly|wrestling\ ticket\ benefit\ once\ weekly|wrestling\ ticket\ benefits\ once\ weekly|wrestling\ ticket\ benefits\.\.\.|"wrestling\ ticket\ benefit"|"wrestling\ ticket\ benefits"|'wrestling\ ticket\ benefit'|'wrestling\ ticket\ benefits'|“wrestling\ ticket\ benefit”|“wrestling\ ticket\ benefits”|‘wrestling\ ticket\ benefit’|‘wrestling\ ticket\ benefits’|\[wrestling\ ticket\ benefit\]|\[wrestling\ ticket\ benefits\]|\{wrestling\ ticket\ benefit\}|\{wrestling\ ticket\ benefits\}|«wrestling\ ticket\ benefit»|«wrestling\ ticket\ benefits»|\(wrestling\ ticket\ benefit|\(wrestling\ ticket\ benefits|\[wrestling\ ticket\ benefit|\[wrestling\ ticket\ benefits|wrestling​\ ticket\ benefit|wrestling​\ ticket\ benefits|wrestling\ ticket\ bene​fit|wrestling\ ticket\ bene​fits|wrestling‌\ ticket\ benefit|wrestling‌\ ticket\ benefits|wrestling\ ticket\ bene‌fit|wrestling\ ticket\ bene‌fits|wrestling‍\ ticket\ benefit|wrestling‍\ ticket\ benefits|wrestling\ ticket\ bene‍fit|wrestling\ ticket\ bene‍fits|wrestling­\ ticket\ benefit|wrestling­\ ticket\ benefits|wrestling\ ticket\ bene­fit|wrestling\ ticket\ bene­fits|wrestling⁠\ ticket\ benefit|wrestling⁠\ ticket\ benefits|wrestling\ ticket\ bene⁠fit|wrestling\ ticket\ bene⁠fits|wrestling﻿\ ticket\ benefit|wrestling﻿\ ticket\ benefits|wrestling\ ticket\ bene﻿fit|wrestling\ ticket\ bene﻿fits|wrestling\ ticket\ benefit\ \&\ perks|wrestling\ ticket\ benefits\ \&\ perks|wrestling\ ticket\ benefit\ \+\ perks|wrestling\ ticket\ benefits\ \+\ perks|wrestling\ ticket\ benefit\ \&\ benefits|wrestling\ ticket\ benefits\ \&\ benefits|wrestling\ ticket\ benefit\ \+\ benefits|wrestling\ ticket\ benefits\ \+\ benefits|wrestling\ ticket\ benefit\ \&\ extras|wrestling\ ticket\ benefits\ \&\ extras|wrestling\ ticket\ benefit\ \+\ extras|wrestling\ ticket\ benefits\ \+\ extras|plus\ wrestling\ ticket\ benefit|plus\ wrestling\ ticket\ benefits|plus\ wrestling\ ticket\ benefit\ program|plus\ wrestling\ ticket\ benefits\ program|also\ wrestling\ ticket\ benefit|also\ wrestling\ ticket\ benefits|also\ wrestling\ ticket\ benefit\ program|also\ wrestling\ ticket\ benefits\ program|our\ wrestling\ ticket\ benefit\ scheme|our\ wrestling\ ticket\ benefits\ scheme|our\ wrestling\ ticket\ benefit\ perk|our\ wrestling\ ticket\ benefits\ perk|your\ wrestling\ ticket\ benefits\ program|your\ wrestling\ ticket\ benefits\ plan|your\ wrestling\ ticket\ benefit\ package|your\ wrestling\ ticket\ benefits\ package|your\ wrestling\ ticket\ benefit\ scheme|your\ wrestling\ ticket\ benefits\ scheme|your\ wrestling\ ticket\ benefit\ perk|your\ wrestling\ ticket\ benefits\ perk|the\ wrestling\ ticket\ benefits\ program|the\ wrestling\ ticket\ benefits\ scheme|the\ wrestling\ ticket\ benefits\ perk|a\ wrestling\ ticket\ benefits\ scheme|a\ wrestling\ ticket\ benefits\ perk|free\ wrestling\ ticket\ benefit\ package|free\ wrestling\ ticket\ benefits\ package|free\ wrestling\ ticket\ benefit\ scheme|free\ wrestling\ ticket\ benefits\ scheme|free\ wrestling\ ticket\ benefit\ perk|free\ wrestling\ ticket\ benefits\ perk|staff\ wrestling\ ticket\ benefits\ program|staff\ wrestling\ ticket\ benefit\ plan|staff\ wrestling\ ticket\ benefits\ plan|staff\ wrestling\ ticket\ benefit\ package|staff\ wrestling\ ticket\ benefits\ package|staff\ wrestling\ ticket\ benefit\ scheme|staff\ wrestling\ ticket\ benefits\ scheme|staff\ wrestling\ ticket\ benefit\ perk|staff\ wrestling\ ticket\ benefits\ perk|employee\ wrestling\ ticket\ benefits\ plan|employee\ wrestling\ ticket\ benefit\ package|employee\ wrestling\ ticket\ benefits\ package|employee\ wrestling\ ticket\ benefit\ scheme|employee\ wrestling\ ticket\ benefits\ scheme|employee\ wrestling\ ticket\ benefit\ perk|employee\ wrestling\ ticket\ benefits\ perk|monthly\ wrestling\ ticket\ benefit\ scheme|monthly\ wrestling\ ticket\ benefits\ scheme|monthly\ wrestling\ ticket\ benefit\ perk|monthly\ wrestling\ ticket\ benefits\ perk|annual\ wrestling\ ticket\ benefits\ program|annual\ wrestling\ ticket\ benefits\ plan|annual\ wrestling\ ticket\ benefits\ package|annual\ wrestling\ ticket\ benefit\ scheme|annual\ wrestling\ ticket\ benefits\ scheme|annual\ wrestling\ ticket\ benefit\ perk|annual\ wrestling\ ticket\ benefits\ perk|generous\ wrestling\ ticket\ benefits\ plan|generous\ wrestling\ ticket\ benefits\ package|generous\ wrestling\ ticket\ benefit\ scheme|generous\ wrestling\ ticket\ benefits\ scheme|generous\ wrestling\ ticket\ benefit\ perk|generous\ wrestling\ ticket\ benefits\ perk|paid\ wrestling\ ticket\ benefit\ program|paid\ wrestling\ ticket\ benefits\ program|paid\ wrestling\ ticket\ benefit\ plan|paid\ wrestling\ ticket\ benefits\ plan|paid\ wrestling\ ticket\ benefit\ package|paid\ wrestling\ ticket\ benefits\ package|paid\ wrestling\ ticket\ benefit\ scheme|paid\ wrestling\ ticket\ benefits\ scheme|paid\ wrestling\ ticket\ benefit\ perk|paid\ wrestling\ ticket\ benefits\ perk|includes\ wrestling\ ticket\ benefit\ program|includes\ wrestling\ ticket\ benefits\ program|includes\ wrestling\ ticket\ benefit\ plan|includes\ wrestling\ ticket\ benefits\ plan|includes\ wrestling\ ticket\ benefit\ package|includes\ wrestling\ ticket\ benefits\ package|includes\ wrestling\ ticket\ benefit\ scheme|includes\ wrestling\ ticket\ benefits\ scheme|includes\ wrestling\ ticket\ benefit\ perk|includes\ wrestling\ ticket\ benefits\ perk|with\ wrestling\ ticket\ benefit\ program|with\ wrestling\ ticket\ benefits\ program|with\ wrestling\ ticket\ benefit\ plan|with\ wrestling\ ticket\ benefits\ plan|with\ wrestling\ ticket\ benefit\ package|with\ wrestling\ ticket\ benefits\ package|with\ wrestling\ ticket\ benefit\ scheme|with\ wrestling\ ticket\ benefits\ scheme|with\ wrestling\ ticket\ benefit\ perk|with\ wrestling\ ticket\ benefits\ perk|wrestling\ ticket\ benefit\ for\ fiances|wrestling\ ticket\ benefits\ for\ fiances|wrestling\ ticket\ benefit\ for\ fiancees|wrestling\ ticket\ benefits\ for\ fiancees|wrestling\ ticket\ benefit\ for\ roommates|wrestling\ ticket\ benefits\ for\ roommates|wrestling\ ticket\ benefit\ for\ housemates|wrestling\ ticket\ benefits\ for\ housemates|wrestling\ ticket\ benefit\ for\ neighbors|wrestling\ ticket\ benefits\ for\ neighbors|wrestling\ ticket\ benefit\ for\ neighbours|wrestling\ ticket\ benefits\ for\ neighbours|wrestling\ ticket\ benefit\ for\ guests|wrestling\ ticket\ benefits\ for\ guests|wrestling\ ticket\ benefit\ for\ visitors|wrestling\ ticket\ benefits\ for\ visitors|wrestling\ ticket\ benefit\ lounge|wrestling\ ticket\ benefits\ lounge|wrestling\ ticket\ benefit\ room|wrestling\ ticket\ benefits\ room|wrestling\ ticket\ benefit\ space|wrestling\ ticket\ benefits\ space|wrestling\ ticket\ benefit\ area|wrestling\ ticket\ benefits\ area|wrestling\ ticket\ benefit\ zone|wrestling\ ticket\ benefits\ zone|wrestling\ ticket\ benefit\ corner|wrestling\ ticket\ benefits\ corner|wrestling\ ticket\ benefit\ hub|wrestling\ ticket\ benefits\ hub|wrestling\ ticket\ benefit\ club|wrestling\ ticket\ benefits\ club|wrestling\ ticket\ benefit\ \$4000|wrestling\ ticket\ benefits\ \$4000|wrestling\ ticket\ benefit\ worth\ \$4000|wrestling\ ticket\ benefits\ worth\ \$4000|wrestling\ ticket\ benefit\ up\ to\ \$4000|wrestling\ ticket\ benefits\ up\ to\ \$4000|wrestling\ ticket\ benefit\ \$725|wrestling\ ticket\ benefits\ \$725|wrestling\ ticket\ benefit\ \$775|wrestling\ ticket\ benefits\ \$775|wrestling\ ticket\ benefit\ every\ fortnight|wrestling\ ticket\ benefits\ every\ fortnight|wrestling\ ticket\ benefit\ fortnightly|wrestling\ ticket\ benefits\ fortnightly|wrestling\ ticket\ benefit\ biweekly|wrestling\ ticket\ benefits\ biweekly|wrestling\ ticket\ benefit\ every\ two\ weeks|wrestling\ ticket\ benefits\ every\ two\ weeks|wrestling\ ticket\ benefit\ every\ two\ months|wrestling\ ticket\ benefits\ every\ two\ months|wrestling\ ticket\ benefit\~|wrestling\ ticket\ benefits\~|wrestling\ ticket\ benefit\*|wrestling\ ticket\ benefits\*|wrestling\ ticket\ benefit\ for\ landlords|wrestling\ ticket\ benefits\ for\ landlords|wrestling\ ticket\ benefit\ for\ landladies|wrestling\ ticket\ benefits\ for\ landladies|wrestling\ ticket\ benefit\ for\ tenants|wrestling\ ticket\ benefits\ for\ tenants|wrestling\ ticket\ benefit\ for\ renters|wrestling\ ticket\ benefits\ for\ renters|wrestling\ ticket\ benefit\ for\ homeowners|wrestling\ ticket\ benefits\ for\ homeowners|wrestling\ ticket\ benefit\ for\ residents|wrestling\ ticket\ benefits\ for\ residents|wrestling\ ticket\ benefit\ for\ occupants|wrestling\ ticket\ benefits\ for\ occupants|wrestling\ ticket\ benefit\ for\ dwellers|wrestling\ ticket\ benefits\ for\ dwellers|wrestling\ ticket\ benefit\ for\ lodgers|wrestling\ ticket\ benefits\ for\ lodgers|wrestling\ ticket\ benefit\ for\ boarders|wrestling\ ticket\ benefits\ for\ boarders|wrestling\ ticket\ benefit\ arena|wrestling\ ticket\ benefits\ arena|wrestling\ ticket\ benefit\ stadium|wrestling\ ticket\ benefits\ stadium|wrestling\ ticket\ benefit\ venue|wrestling\ ticket\ benefits\ venue|wrestling\ ticket\ benefit\ campus|wrestling\ ticket\ benefits\ campus|wrestling\ ticket\ benefit\ facility|wrestling\ ticket\ benefits\ facility|wrestling\ ticket\ benefit\ complex|wrestling\ ticket\ benefits\ complex|wrestling\ ticket\ benefit\ pavilion|wrestling\ ticket\ benefits\ pavilion|wrestling\ ticket\ benefit\ terrace|wrestling\ ticket\ benefits\ terrace|wrestling\ ticket\ benefit\ balcony|wrestling\ ticket\ benefits\ balcony|wrestling\ ticket\ benefit\ deck|wrestling\ ticket\ benefits\ deck|wrestling\ ticket\ benefit\ patio|wrestling\ ticket\ benefits\ patio|wrestling\ ticket\ benefit\ \$4500|wrestling\ ticket\ benefits\ \$4500|wrestling\ ticket\ benefit\ worth\ \$4500|wrestling\ ticket\ benefits\ worth\ \$4500|wrestling\ ticket\ benefit\ up\ to\ \$4500|wrestling\ ticket\ benefits\ up\ to\ \$4500|wrestling\ ticket\ benefit\ \$825|wrestling\ ticket\ benefits\ \$825|wrestling\ ticket\ benefit\ \$875|wrestling\ ticket\ benefits\ \$875|wrestling\ ticket\ benefit\ each\ quarter|wrestling\ ticket\ benefits\ each\ quarter|wrestling\ ticket\ benefit\ per\ quarter|wrestling\ ticket\ benefits\ per\ quarter|wrestling\ ticket\ benefit\ every\ semester|wrestling\ ticket\ benefits\ every\ semester|wrestling\ ticket\ benefit\ each\ semester|wrestling\ ticket\ benefits\ each\ semester|wrestling\ ticket\ benefit\ per\ semester|wrestling\ ticket\ benefits\ per\ semester|wrestling\ ticket\ benefit\ every\ trimester|wrestling\ ticket\ benefits\ every\ trimester|wrestling\ ticket\ benefit\^|wrestling\ ticket\ benefits\^|wrestling\ ticket\ benefit\#|wrestling\ ticket\ benefits\#|wrestling\ ticket\ benefit@|wrestling\ ticket\ benefits@|•wrestling\ ticket\ benefit|•wrestling\ ticket\ benefits|\*\ wrestling\ ticket\ benefit|\*\ wrestling\ ticket\ benefits|>\ wrestling\ ticket\ benefit|>\ wrestling\ ticket\ benefits|—\ wrestling\ ticket\ benefit|—\ wrestling\ ticket\ benefits|–\ wrestling\ ticket\ benefit|–\ wrestling\ ticket\ benefits|enjoy\ wrestling\ ticket\ benefit|enjoy\ wrestling\ ticket\ benefits|enjoy\ wrestling\ ticket\ benefit\ program|enjoy\ wrestling\ ticket\ benefits\ program|get\ wrestling\ ticket\ benefit|get\ wrestling\ ticket\ benefits|get\ wrestling\ ticket\ benefit\ program|get\ wrestling\ ticket\ benefits\ program|receive\ wrestling\ ticket\ benefit|receive\ wrestling\ ticket\ benefits|receive\ wrestling\ ticket\ benefit\ program|receive\ wrestling\ ticket\ benefits\ program|offering\ wrestling\ ticket\ benefit|offering\ wrestling\ ticket\ benefits|offering\ wrestling\ ticket\ benefit\ program|offering\ wrestling\ ticket\ benefits\ program|providing\ wrestling\ ticket\ benefit|providing\ wrestling\ ticket\ benefits|providing\ wrestling\ ticket\ benefit\ program|providing\ wrestling\ ticket\ benefits\ program|featuring\ wrestling\ ticket\ benefit|featuring\ wrestling\ ticket\ benefits|featuring\ wrestling\ ticket\ benefit\ program|featuring\ wrestling\ ticket\ benefits\ program|wrestling\ ticket\ benefit\ \&\ rewards|wrestling\ ticket\ benefits\ \&\ rewards|wrestling\ ticket\ benefit\ \+\ rewards|wrestling\ ticket\ benefits\ \+\ rewards|wrestling\ ticket\ benefit\ \&\ savings|wrestling\ ticket\ benefits\ \&\ savings|wrestling\ ticket\ benefit\ \+\ savings|wrestling\ ticket\ benefits\ \+\ savings|wrestling\ ticket\ benefit\ \&\ discounts|wrestling\ ticket\ benefits\ \&\ discounts|wrestling\ ticket\ benefit\ \+\ discounts|wrestling\ ticket\ benefits\ \+\ discounts|‹wrestling\ ticket\ benefit›|‹wrestling\ ticket\ benefits›|„wrestling\ ticket\ benefit“|„wrestling\ ticket\ benefits“|〈wrestling\ ticket\ benefit〉|〈wrestling\ ticket\ benefits〉|​wrestling\ ticket\ benefit|​wrestling\ ticket\ benefits|wrestling\ ticket\ benefit​|wrestling\ ticket\ benefits​|⁠wrestling\ ticket\ benefit|⁠wrestling\ ticket\ benefits|wrestling\ ticket\ benefit⁠|wrestling\ ticket\ benefits⁠|﻿wrestling\ ticket\ benefit|﻿wrestling\ ticket\ benefits|wrestling\ ticket\ benefit﻿|wrestling\ ticket\ benefits﻿|great\ wrestling\ ticket\ benefit|great\ wrestling\ ticket\ benefits|great\ wrestling\ ticket\ benefit\ program|discounted\ wrestling\ ticket\ benefit|discounted\ wrestling\ ticket\ benefits|discounted\ wrestling\ ticket\ benefit\ program|employer\-paid\ wrestling\ ticket\ benefit|employer\-paid\ wrestling\ ticket\ benefits|employer\-paid\ wrestling\ ticket\ benefit\ program|company\-paid\ wrestling\ ticket\ benefit|company\-paid\ wrestling\ ticket\ benefits|company\-paid\ wrestling\ ticket\ benefit\ program|exclusive\ wrestling\ ticket\ benefit|exclusive\ wrestling\ ticket\ benefits|exclusive\ wrestling\ ticket\ benefit\ program|premium\ wrestling\ ticket\ benefit|premium\ wrestling\ ticket\ benefits|premium\ wrestling\ ticket\ benefit\ program|wrestling\ ticket\ benefit\ after\ probation|wrestling\ ticket\ benefits\ after\ probation|wrestling\ ticket\ benefit\ for\ part\-time\ employees|wrestling\ ticket\ benefits\ for\ part\-time\ employees|wrestling\ ticket\ benefit\ for\ full\-time\ employees|wrestling\ ticket\ benefits\ for\ full\-time\ employees|wrestling\ ticket\ benefit\?\?|wrestling\ ticket\ benefits\?\?|wrestling\ ticket\ benefits!\?|wrestling\ ticket\ benefit\ for\ customers|wrestling\ ticket\ benefits\ for\ customers|wrestling\ ticket\ benefit\ for\ clients|wrestling\ ticket\ benefits\ for\ clients|wrestling\ ticket\ benefits\ for\ members|wrestling\ ticket\ benefit\ for\ subscribers|wrestling\ ticket\ benefits\ for\ subscribers|wrestling\ ticket\ benefit\ for\ patrons|wrestling\ ticket\ benefits\ for\ patrons|wrestling\ ticket\ benefit\ for\ shoppers|wrestling\ ticket\ benefits\ for\ shoppers|wrestling\ ticket\ benefit\ for\ buyers|wrestling\ ticket\ benefits\ for\ buyers|wrestling\ ticket\ benefit\ for\ users|wrestling\ ticket\ benefits\ for\ users|wrestling\ ticket\ benefit\ studio|wrestling\ ticket\ benefits\ studio|wrestling\ ticket\ benefit\ gymnasium|wrestling\ ticket\ benefits\ gymnasium|wrestling\ ticket\ benefit\ courtyard|wrestling\ ticket\ benefits\ courtyard|wrestling\ ticket\ benefit\ garden|wrestling\ ticket\ benefits\ garden|wrestling\ ticket\ benefit\ rooftop|wrestling\ ticket\ benefits\ rooftop|wrestling\ ticket\ benefit\ clubhouse|wrestling\ ticket\ benefits\ clubhouse|wrestling\ ticket\ benefit\ lodge|wrestling\ ticket\ benefits\ lodge|wrestling\ ticket\ benefit\ resort|wrestling\ ticket\ benefits\ resort|wrestling\ ticket\ benefit\ \$5000|wrestling\ ticket\ benefits\ \$5000|wrestling\ ticket\ benefit\ worth\ \$5000|wrestling\ ticket\ benefits\ worth\ \$5000|wrestling\ ticket\ benefit\ up\ to\ \$5000|wrestling\ ticket\ benefits\ up\ to\ \$5000|wrestling\ ticket\ benefit\ \$925|wrestling\ ticket\ benefits\ \$925|wrestling\ ticket\ benefit\ \$975|wrestling\ ticket\ benefits\ \$975|wrestling\ ticket\ benefit\ per\ annum|wrestling\ ticket\ benefits\ per\ annum|wrestling\ ticket\ benefit\ each\ trimester|wrestling\ ticket\ benefits\ each\ trimester|wrestling\ ticket\ benefit\ per\ trimester|wrestling\ ticket\ benefits\ per\ trimester|wrestling\ ticket\ benefit\ every\ academic\ year|wrestling\ ticket\ benefits\ every\ academic\ year|wrestling\ ticket\ benefit\ each\ academic\ year|wrestling\ ticket\ benefits\ each\ academic\ year|claim\ wrestling\ ticket\ benefit|claim\ wrestling\ ticket\ benefits|redeem\ wrestling\ ticket\ benefit|redeem\ wrestling\ ticket\ benefits|unlock\ wrestling\ ticket\ benefit|unlock\ wrestling\ ticket\ benefits|access\ wrestling\ ticket\ benefit|access\ wrestling\ ticket\ benefits|explore\ wrestling\ ticket\ benefit|explore\ wrestling\ ticket\ benefits|discover\ wrestling\ ticket\ benefit|discover\ wrestling\ ticket\ benefits|wrestling\ ticket\ benefit\ \&\ bonuses|wrestling\ ticket\ benefits\ \&\ bonuses|wrestling\ ticket\ benefit\ \+\ bonuses|wrestling\ ticket\ benefits\ \+\ bonuses|wrestling\ ticket\ benefit\ \&\ offers|wrestling\ ticket\ benefits\ \&\ offers|wrestling\ ticket\ benefit\ \+\ offers|wrestling\ ticket\ benefits\ \+\ offers|wrestling\ ticket\ benefit\ \&\ deals|wrestling\ ticket\ benefits\ \&\ deals|wrestling\ ticket\ benefit\ \+\ deals|wrestling\ ticket\ benefits\ \+\ deals|《wrestling\ ticket\ benefit》|《wrestling\ ticket\ benefits》|「wrestling\ ticket\ benefit」|「wrestling\ ticket\ benefits」|【wrestling\ ticket\ benefit】|【wrestling\ ticket\ benefits】|wrestling\ ticket\ benefit%|wrestling\ ticket\ benefits%|amazing\ wrestling\ ticket\ benefit|amazing\ wrestling\ ticket\ benefits|amazing\ wrestling\ ticket\ benefit\ program|wonderful\ wrestling\ ticket\ benefit|wonderful\ wrestling\ ticket\ benefits|wonderful\ wrestling\ ticket\ benefit\ program|outstanding\ wrestling\ ticket\ benefit|outstanding\ wrestling\ ticket\ benefits|outstanding\ wrestling\ ticket\ benefit\ program|exceptional\ wrestling\ ticket\ benefit|exceptional\ wrestling\ ticket\ benefits|exceptional\ wrestling\ ticket\ benefit\ program|special\ wrestling\ ticket\ benefit|special\ wrestling\ ticket\ benefits|special\ wrestling\ ticket\ benefit\ program|unique\ wrestling\ ticket\ benefit|unique\ wrestling\ ticket\ benefits|unique\ wrestling\ ticket\ benefit\ program|\$200\ wrestling\ ticket\ benefit|\$200\ wrestling\ ticket\ benefits|\$500\ wrestling\ ticket\ benefit|\$500\ wrestling\ ticket\ benefits|wrestling\ ticket\ benefit\ up\ to\ \$500|wrestling\ ticket\ benefits\ up\ to\ \$500|wrestling\ ticket\ benefit\ on\ fridays|wrestling\ ticket\ benefits\ on\ fridays|wrestling\ ticket\ benefit\ on\ weekends|wrestling\ ticket\ benefits\ on\ weekends|wrestling\ ticket\ benefit\ every\ friday|wrestling\ ticket\ benefit\ each\ friday|wrestling\ ticket\ benefit\ for\ athletes|wrestling\ ticket\ benefits\ for\ athletes|wrestling\ ticket\ benefit\ for\ players|wrestling\ ticket\ benefits\ for\ players|wrestling\ ticket\ benefit\ for\ coaches|wrestling\ ticket\ benefits\ for\ coaches|wrestling\ ticket\ benefit\ for\ referees|wrestling\ ticket\ benefits\ for\ referees|wrestling\ ticket\ benefit\ for\ spectators|wrestling\ ticket\ benefits\ for\ spectators|wrestling\ ticket\ benefit\ for\ fans|wrestling\ ticket\ benefits\ for\ fans|wrestling\ ticket\ benefit\ for\ supporters|wrestling\ ticket\ benefits\ for\ supporters|wrestling\ ticket\ benefit\ field|wrestling\ ticket\ benefits\ field|wrestling\ ticket\ benefit\ court|wrestling\ ticket\ benefits\ court|wrestling\ ticket\ benefit\ pitch|wrestling\ ticket\ benefits\ pitch|wrestling\ ticket\ benefit\ rink|wrestling\ ticket\ benefits\ rink|wrestling\ ticket\ benefit\ pool|wrestling\ ticket\ benefits\ pool|wrestling\ ticket\ benefit\ track|wrestling\ ticket\ benefits\ track|wrestling\ ticket\ benefit\ trail|wrestling\ ticket\ benefits\ trail|wrestling\ ticket\ benefit\ beach|wrestling\ ticket\ benefits\ beach|wrestling\ ticket\ benefit\ \$5500|wrestling\ ticket\ benefits\ \$5500|wrestling\ ticket\ benefit\ worth\ \$5500|wrestling\ ticket\ benefits\ worth\ \$5500|wrestling\ ticket\ benefit\ up\ to\ \$5500|wrestling\ ticket\ benefits\ up\ to\ \$5500|wrestling\ ticket\ benefit\ \$1025|wrestling\ ticket\ benefits\ \$1025|wrestling\ ticket\ benefit\ \$1075|wrestling\ ticket\ benefits\ \$1075|wrestling\ ticket\ benefit\ each\ season|wrestling\ ticket\ benefits\ each\ season|wrestling\ ticket\ benefit\ per\ season|wrestling\ ticket\ benefits\ per\ season|wrestling\ ticket\ benefit\ every\ term|wrestling\ ticket\ benefits\ every\ term|wrestling\ ticket\ benefit\ each\ term|wrestling\ ticket\ benefits\ each\ term|wrestling\ ticket\ benefit\ per\ term|wrestling\ ticket\ benefits\ per\ term|join\ wrestling\ ticket\ benefit|join\ wrestling\ ticket\ benefits|try\ wrestling\ ticket\ benefit|try\ wrestling\ ticket\ benefits|book\ wrestling\ ticket\ benefit|book\ wrestling\ ticket\ benefits|reserve\ wrestling\ ticket\ benefit|reserve\ wrestling\ ticket\ benefits|schedule\ wrestling\ ticket\ benefit|schedule\ wrestling\ ticket\ benefits|attend\ wrestling\ ticket\ benefit|attend\ wrestling\ ticket\ benefits|wrestling\ ticket\ benefit\ \&\ prizes|wrestling\ ticket\ benefits\ \&\ prizes|wrestling\ ticket\ benefit\ \+\ prizes|wrestling\ ticket\ benefits\ \+\ prizes|wrestling\ ticket\ benefit\ \&\ gifts|wrestling\ ticket\ benefits\ \&\ gifts|wrestling\ ticket\ benefit\ \+\ gifts|wrestling\ ticket\ benefits\ \+\ gifts|wrestling\ ticket\ benefit\ \&\ treats|wrestling\ ticket\ benefits\ \&\ treats|wrestling\ ticket\ benefit\ \+\ treats|wrestling\ ticket\ benefits\ \+\ treats|〔wrestling\ ticket\ benefit〕|〔wrestling\ ticket\ benefits〕|『wrestling\ ticket\ benefit』|『wrestling\ ticket\ benefits』|wrestling\ ticket\ benefit_|wrestling\ ticket\ benefits_|wrestling\ ticket\ benefit>|wrestling\ ticket\ benefits>)[.!)]?$/.test(x));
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
