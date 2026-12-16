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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:skittles\ allowance\ benefit|skittles\ allowance\ benefit\ program|skittles\ allowance\ provided\ benefit|skittles\ allowance\ allowance\ benefit|skittles\ allowance\ stipend\ benefit|skittles\ allowance\ coverage\ benefit|skittles\ allowance\ perk\ benefit\ program|skittles\ allowance\ benefit\ provided|employee\ skittles\ allowance\ benefit|skittles\ allowance\ benefits|skittles\ allowance\ benefit\ included|skittles\ allowance\ benefit\ package|includes\ skittles\ allowance\ benefit|free\ skittles\ allowance\ benefit|skittles\ allowance\ benefit\-program|skittles\-allowance\ benefit\-program|skittles\ allowance\ benefit\ plan|skittles\ allowance\ benefit\ offered|skittles\ allowance\ benefits\ program|skittles\ allowance\-benefit|skittles\-allowance\ benefit|skittles\-allowance\-benefit|skittles\ allowance\-benefit\ program|skittles\ allowance\ benefits\ package|employee\ skittles\ allowance\ benefits|skittles\ allowance\ benefits\ included|skittles\-allowance\ benefits|skittles\ allowance\ benefits\ plan|skittles\ allowance\ benefits\ offered|includes\ skittles\ allowance\ benefits|free\ skittles\ allowance\ benefits|a\ skittles\ allowance\ benefit|the\ skittles\ allowance\ benefit|\(skittles\ allowance\ benefit\)|skittles\ allowance\ benefit\?|skittles\ allowance\ benefit:|skittles–allowance\ benefit|a\ skittles\ allowance\ benefits|the\ skittles\ allowance\ benefits|free\ skittles\ allowance\ benefits\ program|free\ skittles\ allowance\ benefit\ program|skittles\ allowance\ benefit\ available|skittles\ allowance\ benefits\ available|our\ skittles\ allowance\ benefit|with\ skittles\ allowance\ benefit|skittles\ allowance–benefit|skittles\ allowance\ benefit\ for\ employees|skittles\ allowance\ benefit\ for\ staff|skittles\ allowance\ benefits\ for\ staff|skittles\ allowance\ benefit\ for\ all\ staff|skittles—allowance\ benefit|skittles\ allowance—benefit|skittles—allowance\ benefits|skittles\ allowance—benefits|skittles–allowance\ benefits|skittles\ allowance–benefits|skittles\ allowance\-benefits|skittles\-allowance\-benefits|skittles\ allowance\-benefits\ program|skittles\-allowance\ benefits\ program|skittles\ allowance\ benefit\ for\ all\ employees|skittles\ allowance\ benefits\ for\ all\ employees|skittles\-allowance\ benefit\ program|skittles\-allowance\ benefit\ plan|skittles\-allowance\ benefits\ plan|skittles\ allowance\ benefit\ programs|skittles\ allowance\ benefits\ programs|skittles\ allowance\ benefits\-program|skittles–allowance\ benefit\ program|skittles—allowance\ benefit\ program|a\ skittles\ allowance\ benefit\ program|the\ skittles\ allowance\ benefit\ program|a\ skittles\ allowance\ benefits\ program|skittles–allowance–benefit|skittles–allowance–benefits|skittles—allowance—benefit|skittles\ allowance\ benefit\ for\ team|skittles\ allowance\ benefits\ for\ team|skittles\ allowance\ benefit\ for\ the\ team|skittles\ allowance\ benefits\ for\ the\ team|including\ skittles\ allowance\ benefit|including\ skittles\ allowance\ benefits|includes\ a\ skittles\ allowance\ benefit|includes\ the\ skittles\ allowance\ benefit|including\ a\ skittles\ allowance\ benefit|including\ the\ skittles\ allowance\ benefit|your\ skittles\ allowance\ benefit|skittles\ allowance\ benefit\ packages|skittles\ allowance\ benefit\ plans|skittles\ allowance\ benefits\ packages|skittles\ allowance\ benefits\ plans|skittles\ allowance\ benefit\ for\ everyone|skittles\ allowance\ benefits\ for\ everyone|skittles\ allowance\ benefit\ for\ members|skittles\ allowance\ benefit\ for\ workers|skittles—allowance—benefits|skittles\ allowance\ benefit\ for\ teammates|skittles\ allowance\ benefits\ for\ workers|skittles\ allowance\ benefit\ for\ personnel|skittles\ allowance\ benefit\ program\ for\ employees|skittles\ allowance\ benefits\ program\ for\ employees|skittles\ allowance\ benefit\ plan\ for\ staff|skittles\ allowance\ benefits\ plan\ for\ staff|skittles\ allowance\ benefit\ program\ for\ staff|skittles\ allowance\ benefit\ plan\ for\ employees|skittles\ allowance\ benefits\ program\ for\ staff|skittles\ allowance\ benefits\ plan\ for\ employees|skittles\ allowance\ benefit\ for\ our\ staff|skittles\ allowance\ benefits\ for\ our\ staff|skittles\ allowance\ benefit\ for\ our\ team|skittles\ allowance\ benefits\ for\ our\ team|skittles\ allowance\ benefit\ for\ our\ employees|employee\ skittles\ allowance\ benefit\ program|employee\ skittles\ allowance\ benefits\ program|employee\ skittles\ allowance\ benefit\ plan|employees\ skittles\ allowance\ benefit\ program|staff\ skittles\ allowance\ benefit\ program|monthly\ skittles\ allowance\ benefit|monthly\ skittles\ allowance\ benefits|monthly\ skittles\ allowance\ benefit\ program|monthly\ skittles\ allowance\ benefits\ program|monthly\ skittles\ allowance\ benefit\ plan|monthly\ skittles\ allowance\ benefits\ plan|free\ skittles\ allowance\ benefit\ plan|free\ skittles\ allowance\ benefits\ plan|skittles\ allowance\ benefit\ plan\ provided|skittles\ allowance\ benefits\ plan\ provided|skittles\ allowance\ benefit\ program\ provided|skittles\ allowance\ benefit\ package\ provided|our\ skittles\ allowance\ benefits|skittles\-allowance\ benefit\ for\ staff|skittles\-allowance\ benefits\ for\ staff|skittles\-allowance\ benefit\ for\ employees|skittles\-allowance\ benefit\ for\ team|skittles\-allowance\ benefit\ for\ all\ employees|skittles\-allowance\ benefit\ for\ all\ staff|skittles\ allowance\ benefit\ for\ contractors|skittles\ allowance\ benefits\ for\ contractors|skittles\ allowance\ benefit\ scheme|skittles\ allowance\ benefits\ scheme|a\ skittles\-allowance\-benefit|a\ skittles\-allowance\ benefit|a\ skittles\ allowance\-benefit|the\ skittles\-allowance\-benefit|the\ skittles\-allowance\ benefits|the\ skittles\ allowance\-benefits|the\ skittles\-allowance\-benefits|skittles\-allowance\ benefits\ programs|skittles\-allowance\-benefits\ programs|skittles\ allowance\-benefits\ programs|annual\ skittles\ allowance\ benefit|annual\ skittles\ allowance\ benefits|annual\ skittles\ allowance\ benefit\ program|annual\ skittles\ allowance\ benefit\ plan|skittles\ allowance\ benefit\ for\ interns|skittles\ allowance\ benefits\ for\ interns|skittles\ allowance\ benefit\ program\ for\ interns|generous\ skittles\ allowance\ benefit|generous\ skittles\ allowance\ benefits|skittles\ allowance\ benefit\ for\ you|skittles\ allowance\ benefits\ for\ you|with\ a\ skittles\ allowance\ benefit|with\ a\ skittles\ allowance\ benefits|skittles\ allowance\ benefit\ program\ for\ team|skittles\ allowance\ benefits\ program\ for\ team|skittles\ allowance\ benefit\ plan\ for\ team|skittles\ allowance\ benefits\ plan\ for\ team|skittles\ allowance\ benefit\ program\ for\ the\ team|skittles\ allowance\ benefit\ plan\ for\ the\ team|skittles\ allowance\ benefit\ program\ for\ our\ team|skittles\ allowance\ benefit\ plan\ for\ our\ team|skittles\ allowance\ benefit\ package\ for\ team|skittles\ allowance\ benefits\ package\ for\ team|skittles\ allowance\ benefit\ programs\ for\ team|skittles\ allowance\ benefit\ plans\ for\ team|skittles\ allowance\ benefit\ for\ new\ hires|skittles\ allowance\ benefits\ for\ new\ hires|skittles\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ skittles\ allowance\ benefit|quarterly\ skittles\ allowance\ benefits|quarterly\ skittles\ allowance\ benefit\ program|quarterly\ skittles\ allowance\ benefit\ plan|skittles\ allowances\ benefit|skittles\ allowances\ benefits|skittles\ allowance\ benefit\ monthly|skittles\ allowance\ benefits\ monthly|wellness\ skittles\ allowance\ benefit|skittles\ allowance\ benefit\.\.\.|skittles\ allowance\ benefit\ program\ for\ all\ employees|skittles\ allowance\ benefit\ plan\ for\ all\ staff|skittles\ allowance\ benefit\ package\ for\ employees|skittles\ allowance\ benefit\ program\ for\ contractors|skittles\ allowance\ benefit\ scheme\ for\ employees|skittles\ allowance\ benefit\ for\ all\ team\ members|skittles\ allowance\ benefit\ available\ for\ employees|skittles\ allowance\ benefit\ included\ for\ staff|skittles\ allowance\ benefit\ stipend|skittles\ allowance\ benefit\ of\ \$100|skittles\ allowance\ benefits\ program\ for\ all\ employees|skittles\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ skittles\ allowance\ benefit|free\ monthly\ skittles\ allowance\ benefits|monthly\ free\ skittles\ allowance\ benefit|free\ weekly\ skittles\ allowance\ benefit|free\ annual\ skittles\ allowance\ benefit|weekly\ skittles\ allowance\ benefit|weekly\ skittles\ allowance\ benefits|daily\ skittles\ allowance\ benefit|daily\ skittles\ allowance\ benefits|generous\ skittles\ allowance\ benefit\ program|generous\ skittles\ allowance\ benefits\ program|generous\ skittles\ allowance\ benefit\ plan|generous\ skittles\ allowance\ benefit\ package|monthly\ skittles\ allowance\ benefit\ package|monthly\ skittles\ allowance\ benefits\ package|annual\ skittles\ allowance\ benefit\ package|quarterly\ skittles\ allowance\ benefit\ package|weekly\ skittles\ allowance\ benefit\ package|monthly\ skittles\ allowance\ stipend\ benefit|skittles\ allowance\ benefit\ entitlement|skittles\ allowance\ benefits\ entitlement|skittles\ allowance\ benefit\ offer|skittles\ allowance\ benefits\ offer|skittles\ allowance\ benefit\ perk|skittles\ allowance\ benefits\ perk|skittles\ allowance\ benefit\ available\ for\ staff|skittles\ allowance\ benefit\ \(included\)|skittles\ allowance\ benefits\ \(included\)|free\ skittles\ allowance\ benefit\ for\ staff|free\ skittles\ allowance\ benefits\ for\ staff|free\ skittles\ allowance\ benefit\ for\ employees|free\ skittles\ allowance\ benefits\ for\ employees|free\ skittles\ allowance\ benefit\ for\ team|free\ skittles\ allowance\ benefit\ for\ all\ staff|free\ skittles\ allowance\ benefit\ for\ our\ staff|free\ skittles\ allowance\ benefit\ for\ our\ team|our\ skittles\ allowance\ benefit\ program|our\ skittles\ allowance\ benefits\ program|our\ skittles\ allowance\ benefit\ plan|our\ skittles\ allowance\ benefits\ plan|our\ skittles\ allowance\ benefit\ package|our\ skittles\ allowance\ benefits\ package|your\ skittles\ allowance\ benefit\ program|your\ skittles\ allowance\ benefit\ plan|skittles\ allowance\ benefit\ for\ remote\ staff|skittles\ allowance\ benefits\ for\ remote\ staff|skittles\ allowance\ benefit\ for\ remote\ employees|skittles\ allowance\ benefits\ for\ remote\ employees|skittles\ allowance\ benefit\ for\ remote\ team|skittles\ allowance\ benefit\ for\ remote\ workers|skittles\ allowance\ benefit\ for\ remote\ team\ members|remote\ skittles\ allowance\ benefit|remote\ skittles\ allowance\ benefits|remote\ skittles\ allowance\ benefit\ program|skittles\ allowance\ benefit\ for\ hybrid\ staff|skittles\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ skittles\ allowance\ benefit|skittles\ allowance\ benefit\ for\ on\-site\ staff|staff\ skittles\ allowance\ benefit|staff\ skittles\ allowance\ benefits|skittles\ allowance\ benefit\ schemes|skittles\ allowance\ benefits\ schemes|skittles\ allowance\ benefit\ of\ \$50|skittles\ allowance\ benefits\ of\ \$50|skittles\ allowance\ benefit\ of\ \$25|skittles\ allowance\ benefit\ of\ \$200|monthly\ free\ skittles\ allowance\ benefits|free\ monthly\ skittles\ allowance\ benefit\ program|with\ skittles\ allowance\ benefits|with\ the\ skittles\ allowance\ benefit|with\ the\ skittles\ allowance\ benefits|our\ skittles\ allowance\ benefit\ for\ staff|our\ skittles\ allowance\ benefits\ for\ staff|our\ skittles\ allowance\ benefit\ for\ employees|our\ skittles\ allowance\ benefit\ for\ team|your\ skittles\ allowance\ benefit\ for\ staff|skittles\ allowance\ benefits\ provided|skittles\ allowance\ benefit\ provided\ for\ staff|weekly\ skittles\ allowance\ benefit\ program|weekly\ skittles\ allowance\ benefits\ program|weekly\ skittles\ allowance\ benefit\ plan|daily\ skittles\ allowance\ benefit\ program|skittles\ allowance\ benefit\ for\ part\-timers|skittles\ allowance\ benefits\ for\ part\-timers|skittles\ allowance\ benefit\ for\ part\-time\ staff|skittles\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ skittles\ allowance\ benefit|complimentary\ skittles\ allowance\ benefits|skittles\ allowance\ benefit\ for\ vendors|skittles\ allowance\ benefits\ for\ vendors|skittles\ allowance\ benefit\ onsite|skittles\ allowance\ benefits\ onsite|skittles\ allowance\ benefit\ on\-site|skittles\ allowance\ benefit\ for\ seasonal\ staff|skittles\ allowance\ benefits\ for\ seasonal\ staff|skittles\ allowance\ benefit\ for\ temporary\ staff|skittles\ allowance\ benefits\ for\ temporary\ staff|skittles\ allowance\ benefit\ for\ contract\ staff|skittles\ allowance\ benefits\ for\ contract\ staff|skittles\ allowance\ benefits\ for\ on\-site\ staff|skittles\ allowance\ benefits\ for\ on\-site\ employees|skittles\ allowance\ benefits\ for\ hybrid\ staff|skittles\ allowance\ benefits\ for\ hybrid\ employees|skittles\ allowance\ benefit\ for\ hybrid\ team|skittles\ allowance\ benefits\ for\ hybrid\ team|skittles\ allowance\ benefits\ for\ remote\ workers|skittles\ allowance\ benefit\ for\ on\-site\ team|skittles\ allowance\ benefits\ for\ on\-site\ team|skittles\ allowance\ benefit\ for\ on\-site\ workers|skittles\ allowance\ benefits\ for\ on\-site\ workers|skittles\ allowance\ benefit\ included\ for\ everyone|skittles\ allowance\ benefits\ included\ for\ everyone|skittles\ allowance\ benefit\ \(free\)|skittles\ allowance\ benefits\ \(free\)|skittles\ allowance\ benefit\ for\ seasonal\ employees|skittles\ allowance\ benefit\ for\ temporary\ employees|seasonal\ skittles\ allowance\ benefit|temporary\ skittles\ allowance\ benefit|skittles\ allowance\ benefit\ for\ seasonal\ workers|skittles\ allowance\ benefits\ for\ seasonal\ workers|skittles\ allowance\ benefit\ for\ contract\ workers|skittles\ allowance\ benefits\ for\ contract\ workers|skittles\ allowance\ benefit\ for\ hybrid\ workers|skittles\ allowance\ benefits\ for\ hybrid\ workers|skittles\ allowance\ benefit\ for\ all\ workers|skittles\ allowance\ benefits\ for\ all\ workers|skittles\ allowance\ benefit\ options|skittles\ allowance\ benefits\ options|skittles\ allowance\ benefit\ option|skittles\ allowance\ benefit\ for\ volunteers|skittles\ allowance\ benefits\ for\ volunteers|skittles\ allowance\ benefits\?|skittles\ allowance\ benefits:|skittles\ allowance\ benefits\.|skittles\ allowance\ benefits!|skittles\ allowance\ benefits\)|skittles\ allowance\ benefit\ included\ for\ all|employees\ skittles\ allowance\ benefit|employees\ skittles\ allowance\ benefits|a\ skittles\ allowance\ benefit\ for\ employees|a\ skittles\ allowance\ benefit\ for\ staff|the\ skittles\ allowance\ benefit\ for\ employees|the\ skittles\ allowance\ benefit\ for\ staff|skittles\ allowance\ benefit\ for\ the\ whole\ team|skittles\ allowance\ benefits\ for\ the\ whole\ team|skittles\ allowance\ benefit\ for\ everybody|skittles\ allowance\ benefits\ for\ everybody|paid\ skittles\ allowance\ benefit|paid\ skittles\ allowance\ benefits|skittles\ allowance\ benefit\ reimbursement|skittles\ allowance\ benefits\ reimbursement|skittles\ allowance\ benefit\ for\ new\ staff|skittles\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ skittles\ allowance\ benefit|includes\ generous\ skittles\ allowance\ benefit|skittles\ allowance\ benefit\ for\ new\ employees|skittles\ allowance\ benefits\ for\ new\ employees|skittles\ allowance\ benefit\ for\ all|skittles\ allowance\ benefits\ for\ all|skittles\ allowance\ benefit\ for\ the\ staff|skittles\ allowance\ benefits\ for\ the\ staff|skittles\ allowance\ benefit\ for\ the\ employees|skittles\ allowance\ benefits\ for\ the\ employees|skittles\ allowance\ benefit\ for\ people|skittles\ allowance\ benefits\ for\ people|skittles\ allowance\ benefit\ for\ the\ office|skittles\ allowance\ benefits\ for\ the\ office|offers\ skittles\ allowance\ benefit|offers\ skittles\ allowance\ benefits|skittles\ allowance\ benefit\ at\ no\ cost|skittles\ allowance\ benefits\ at\ no\ cost|skittles\ allowance\ benefit\ annually|skittles\ allowance\ benefits\ annually|skittles\ allowance\ benefit\ yearly|skittles\ allowance\ benefits\ yearly|skittles\ allowance\ benefit\ for\ staff\ members|skittles\ allowance\ benefits\ for\ staff\ members|skittles\ allowance\ benefit\ of\ \$75|skittles\ allowance\ benefit\ of\ \$150|skittles\ allowance\ benefit\ of\ \$1000|yearly\ skittles\ allowance\ benefit|yearly\ skittles\ allowance\ benefits|we\ offer\ a\ skittles\ allowance\ benefit|we\ offer\ skittles\ allowance\ benefit|skittles\ allowance\ benefit\ applies|skittles\ allowance\ benefits\ apply|skittles\ allowance\ benefit\ eligibility|skittles\ allowance\ benefits\ eligibility|skittles\ allowance\ benefit\ for\ freelancers|skittles\ allowance\ benefits\ for\ freelancers|skittles\ allowance\ benefit\ for\ gig\ workers|skittles\ allowance\ benefit\ for\ shift\ workers|skittles\ allowance\ benefit\ for\ night\ staff|skittles\ allowance\ benefit\ for\ weekend\ staff|skittles\ allowance\ benefit\ for\ hourly\ staff|skittles\ allowance\ benefit\ for\ managers|skittles\ allowance\ benefit\ for\ directors|skittles\ allowance\ benefit\ for\ drivers|skittles\ allowance\ benefit\ for\ nurses|skittles\ allowance\ benefit\ for\ trainees|skittles\ allowance\ benefit\ for\ part\-time\ workers|skittles\ allowance\ benefits\ for\ part\-time\ workers|skittles\ allowance\ benefit\ for\ full\-time\ workers|skittles\ allowance\ benefits\ for\ full\-time\ workers|skittles\ allowance\ benefit\ for\ our\ contractors|skittles\ allowance\ benefits\ for\ our\ contractors|skittles\ allowance\ benefit\ of\ \$250|skittles\ allowance\ benefit\ of\ \$300|skittles\ allowance\ benefit\ worth\ \$100|skittles\ allowance\ benefit\ worth\ \$500|skittles\ allowance\ benefit\ up\ to\ \$100|skittles\ allowance\ benefits\ up\ to\ \$100|skittles\ allowance\ benefit\ \(monthly\)|skittles\ allowance\ benefits\ \(monthly\)|skittles\ allowance\ benefit\ \(remote\)|skittles\ allowance\ benefit\ \(for\ employees\)|skittles\ allowance\ benefit\ subsidy|skittles\ allowance\ benefit\ discount|skittles\ allowance\ benefit\ voucher|subsidized\ skittles\ allowance\ benefit|subsidized\ skittles\ allowance\ benefits|company\ skittles\ allowance\ benefit|company\ skittles\ allowance\ benefits|skittles\ allowance\ benefit\ –\ program|skittles\ allowance\ benefit\ –\ included|skittles\ allowance\ benefit!!|skittles\ allowance\ benefits!!|skittles\ allowance\ benefit!\?|skittles\ allowance\ benefit\ for\ students|skittles\ allowance\ benefits\ for\ students|skittles\ allowance\ benefit\ for\ learners|skittles\ allowance\ benefits\ for\ learners|skittles\ allowance\ benefit\ for\ pupils|skittles\ allowance\ benefit\ for\ teachers|skittles\ allowance\ benefit\ for\ parents|skittles\ allowance\ benefit\ for\ graduates|skittles\ allowance\ benefit\ for\ alumni|skittles\ allowance\ benefit\ for\ a\ student|student\ skittles\ allowance\ benefit|student\ skittles\ allowance\ benefits|skittles\ allowance\ benefit\ credit|skittles\ allowance\ benefits\ credit|skittles\ allowance\ benefit\ credits|skittles\ allowance\ benefit\ worth\ \$250|skittles\ allowance\ benefits\ worth\ \$250|skittles\ allowance\ benefit\ worth\ \$50|skittles\ allowance\ benefit\ worth\ \$200|skittles\ allowance\ benefit\ worth\ \$75|skittles\ allowance\ benefit\ worth\ \$150|skittles\ allowance\ benefit\ of\ \$500|skittles\ allowance\ benefits\ of\ \$500|skittles\ allowance\ benefit\ up\ to\ \$250|skittles\ allowance\ benefits\ up\ to\ \$250|skittles\ allowance\ benefit\ allowance|skittles\ allowance\ benefits\ allowance|skittles\ allowance\ benefit\ cashback|skittles\ allowance\ benefit\ rebate|skittles\ allowance\ benefit\ refund|skittles\ allowance\ benefit\-programs|skittles\ allowance\ benefits\-programs|skittles\ allowance\ benefit\-plans|skittles\ allowance\ benefit\-packages|skittles\ allowance\ benefit–program|skittles\ allowance\ benefit–programs|skittles\ allowance\ benefit–plan|skittles\ allowance\ benefit–plans|skittles\ allowance\ benefit–package|skittles\ allowance\ benefit–packages|skittles\ allowance\ benefits–program|skittles\ allowance\ benefits–programs|skittles\ allowance\ benefit—program|skittles\ allowance\ benefit—programs|skittles\ allowance\ benefit—plan|skittles\ allowance\ benefit—package|skittles\ allowance\ benefit\ \(staff\)|skittles\ allowance\ benefits\ \(staff\)|skittles\ allowance\ benefit\ \(employees\)|skittles\ allowance\ benefit\ \(team\)|skittles\ allowance\ benefit\ \(all\ staff\)|skittles\ allowance\ benefit\ \(everyone\)|skittles\ allowance\ benefit\ \(for\ staff\)|no\ skittles\ allowance\ benefit|no\ skittles\ allowance\ benefits|skittles\ allowance\ benefit\ policy|skittles\ allowance\ benefits\ policy|skittles\ allowance\ benefit\ policies|skittles\ allowance\ benefit\ for\ colleagues|skittles\ allowance\ benefits\ for\ colleagues|skittles\ allowance\ benefits\ for\ teammates|skittles\ allowance\ benefits\ for\ personnel|skittles\ allowance\ benefits–plan|skittles\ allowance\ benefits–plans|skittles\ allowance\ benefits–package|skittles\ allowance\ benefits–packages|skittles\ allowance\ benefits—program|skittles\ allowance\ benefits—programs|skittles\ allowance\ benefits—plan|skittles\ allowance\ benefits—plans|skittles\ allowance\ benefits—package|skittles\ allowance\ benefits—packages|skittles\ allowance\ benefit—plans|skittles\ allowance\ benefit—packages|skittles\ allowance\ benefit\-perk|skittles\ allowance\ benefit\-perks|skittles\ allowance\ benefits\-perk|skittles\ allowance\ benefit\-scheme|skittles\ allowance\ benefit\-schemes|skittles\ allowance\ benefit\-option|skittles\ allowance\ benefit\-options|skittles\ allowance\ benefit\-policy|skittles\ allowance\ benefit\-policies|skittles\ allowance\ benefit\-entitlement|skittles\ allowance\ benefit\-reimbursement|skittles\ allowance\ benefit\-stipend|skittles\ allowance\ benefit\-allowance|a\ skittles\ allowance\ benefit\ plan|a\ skittles\ allowance\ benefit\ plans|a\ skittles\ allowance\ benefit\ package|a\ skittles\ allowance\ benefit\ packages|a\ skittles\ allowance\ benefits\ plan|a\ skittles\ allowance\ benefits\ package|a\ skittles\ allowance\ benefit\ perk|a\ skittles\ allowance\ benefit\ scheme|a\ skittles\ allowance\ benefit\ policy|the\ skittles\ allowance\ benefit\ plan|the\ skittles\ allowance\ benefit\ package|the\ skittles\ allowance\ benefits\ plan|the\ skittles\ allowance\ benefits\ package|the\ skittles\ allowance\ benefit\ perk|the\ skittles\ allowance\ benefit\ scheme|skittles\ allowance\ benefit\ today|skittles\ allowance\ benefits\ today|skittles\ allowance\ benefit\ now|skittles\ allowance\ benefits\ now|skittles\ allowance\ benefit\ plan\ today|skittles\ allowance\ benefit\ program\ today|skittles\ allowance\ benefit\ of\ \$400|skittles\ allowance\ benefits\ of\ \$400|skittles\ allowance\ benefit\ worth\ \$400|skittles\ allowance\ benefits\ worth\ \$400|skittles\ allowance\ benefit\ up\ to\ \$400|skittles\ allowance\ benefits\ up\ to\ \$400|skittles\ allowance\ benefit\ of\ \$600|skittles\ allowance\ benefits\ of\ \$600|skittles\ allowance\ benefit\ worth\ \$600|skittles\ allowance\ benefits\ worth\ \$600|skittles\ allowance\ benefit\ up\ to\ \$600|skittles\ allowance\ benefits\ up\ to\ \$600|skittles\ allowance\ benefit\ of\ \$800|skittles\ allowance\ benefits\ of\ \$800|skittles\ allowance\ benefit\ worth\ \$800|skittles\ allowance\ benefits\ worth\ \$800|skittles\ allowance\ benefit\ up\ to\ \$800|skittles\ allowance\ benefits\ up\ to\ \$800|skittles\ allowance\ benefit\ for\ dads|skittles\ allowance\ benefits\ for\ dads|skittles\ allowance\ benefit\ for\ fathers|skittles\ allowance\ benefits\ for\ fathers|skittles\ allowance\ benefits\ for\ parents|skittles\ allowance\ benefit\ for\ crew|skittles\ allowance\ benefits\ for\ crew|skittles\ allowance\ benefit\ for\ aides|skittles\ allowance\ benefits\ for\ aides|skittles\ allowance\ benefit\ for\ temps|skittles\ allowance\ benefits\ for\ temps|skittles\ allowance\ benefit\ for\ helpers|skittles\ allowance\ benefits\ for\ helpers|skittles\ allowance\ benefit\ for\ apprentices|skittles\ allowance\ benefits\ for\ apprentices|skittles\ allowance\ benefit\ for\ applicants|skittles\ allowance\ benefits\ for\ applicants|skittles\ allowance\ benefit\ for\ candidates|skittles\ allowance\ benefits\ for\ candidates|skittles\ allowance\ benefit\ for\ executives|skittles\ allowance\ benefits\ for\ executives|skittles\ allowance\ benefit\ bonus|skittles\ allowance\ benefits\ bonus|skittles\ allowance\ benefit\ grant|skittles\ allowance\ benefits\ grant|skittles\ allowance\ benefit\ points|skittles\ allowance\ benefits\ points|skittles\ allowance\ benefit\ reward|skittles\ allowance\ benefits\ reward|skittles\ allowance\ benefit\ coverage|skittles\ allowance\ benefits\ coverage|skittles\ allowance\ benefit\ fund|skittles\ allowance\ benefits\ fund|skittles\ allowance\ benefit\ support|skittles\ allowance\ benefits\ support|additional\ skittles\ allowance\ benefit|additional\ skittles\ allowance\ benefits|extra\ skittles\ allowance\ benefit|extra\ skittles\ allowance\ benefits|skittles\ allowance\ benefit\ \$400|skittles\ allowance\ benefits\ \$400|skittles\ allowance\ benefit\ \$600|skittles\ allowance\ benefits\ \$600|skittles\ allowance\ benefit\ \$800|skittles\ allowance\ benefits\ \$800|skittles\ allowance\ benefit\ \$900|skittles\ allowance\ benefits\ \$900|skittles\ allowance\ benefit\ of\ \$900|skittles\ allowance\ benefits\ of\ \$900|skittles\ allowance\ benefit\ worth\ \$900|skittles\ allowance\ benefits\ worth\ \$900|skittles\ allowance\ benefit\ up\ to\ \$900|skittles\ allowance\ benefits\ up\ to\ \$900|skittles\ allowance\ benefit\ for\ moms|skittles\ allowance\ benefits\ for\ moms|skittles\ allowance\ benefit\ for\ mothers|skittles\ allowance\ benefits\ for\ mothers|skittles\ allowance\ benefit\ for\ kids|skittles\ allowance\ benefits\ for\ kids|skittles\ allowance\ benefit\ for\ children|skittles\ allowance\ benefits\ for\ children|skittles\ allowance\ benefit\ for\ seniors|skittles\ allowance\ benefits\ for\ seniors|skittles\ allowance\ benefit\ for\ retirees|skittles\ allowance\ benefits\ for\ retirees|skittles\ allowance\ benefit\ for\ veterans|skittles\ allowance\ benefits\ for\ veterans|skittles\ allowance\ benefit\ for\ spouses|skittles\ allowance\ benefits\ for\ spouses|skittles\ allowance\ benefit\ for\ partners|skittles\ allowance\ benefits\ for\ partners|skittles\ allowance\ benefit\ for\ families|skittles\ allowance\ benefits\ for\ families|skittles\ allowance\ benefit\ for\ dependents|skittles\ allowance\ benefits\ for\ dependents|skittles\ allowance\ benefit\ card|skittles\ allowance\ benefits\ card|skittles\ allowance\ benefit\ pass|skittles\ allowance\ benefits\ pass|skittles\ allowance\ benefit\ access|skittles\ allowance\ benefits\ access|skittles\ allowance\ benefit\ entry|skittles\ allowance\ benefits\ entry|skittles\ allowance\ benefit\ \$1000|skittles\ allowance\ benefits\ \$1000|skittles\ allowance\ benefit\ worth\ \$1000|skittles\ allowance\ benefits\ worth\ \$1000|skittles\ allowance\ benefit\ up\ to\ \$1000|skittles\ allowance\ benefits\ up\ to\ \$1000|skittles\ allowance\ benefit\ \$125|skittles\ allowance\ benefits\ \$125|skittles\ allowance\ benefit\ \$175|skittles\ allowance\ benefits\ \$175|skittles\ allowance\ benefit\ for\ grandparents|skittles\ allowance\ benefits\ for\ grandparents|skittles\ allowance\ benefit\ for\ toddlers|skittles\ allowance\ benefits\ for\ toddlers|skittles\ allowance\ benefit\ for\ infants|skittles\ allowance\ benefits\ for\ infants|skittles\ allowance\ benefit\ for\ babies|skittles\ allowance\ benefits\ for\ babies|skittles\ allowance\ benefit\ for\ teens|skittles\ allowance\ benefits\ for\ teens|skittles\ allowance\ benefit\ for\ teenagers|skittles\ allowance\ benefits\ for\ teenagers|skittles\ allowance\ benefit\ for\ adults|skittles\ allowance\ benefits\ for\ adults|skittles\ allowance\ benefit\ for\ women|skittles\ allowance\ benefits\ for\ women|skittles\ allowance\ benefit\ for\ men|skittles\ allowance\ benefits\ for\ men|skittles\ allowance\ benefit\ for\ girls|skittles\ allowance\ benefits\ for\ girls|skittles\ allowance\ benefit\ for\ boys|skittles\ allowance\ benefits\ for\ boys|skittles\ allowance\ benefit\ ticket|skittles\ allowance\ benefits\ ticket|skittles\ allowance\ benefits\ voucher|skittles\ allowance\ benefit\ membership|skittles\ allowance\ benefits\ membership|skittles\ allowance\ benefit\ subscription|skittles\ allowance\ benefits\ subscription|skittles\ allowance\ benefit\ \$1500|skittles\ allowance\ benefits\ \$1500|skittles\ allowance\ benefit\ worth\ \$1500|skittles\ allowance\ benefits\ worth\ \$1500|skittles\ allowance\ benefit\ up\ to\ \$1500|skittles\ allowance\ benefits\ up\ to\ \$1500|skittles\ allowance\ benefit\ \$225|skittles\ allowance\ benefits\ \$225|skittles\ allowance\ benefit\ \$275|skittles\ allowance\ benefits\ \$275|skittles\ allowance\ benefit\ is\ included|skittles\ allowance\ benefits\ are\ included|skittles\ allowance\ benefit\ is\ provided|skittles\ allowance\ benefits\ are\ provided|skittles\ allowance\ benefit\ \-\ included|skittles\ allowance\ benefits\ \-\ included|skittles\ allowance\ benefit\ \-\ provided|skittles\ allowance\ benefits\ \-\ provided|a\ monthly\ skittles\ allowance\ benefit|a\ monthly\ skittles\ allowance\ benefits|the\ monthly\ skittles\ allowance\ benefit|skittles\ allowance\ benefit\ per\ month|skittles\ allowance\ benefits\ per\ month|skittles\ allowance\ benefit\ per\ year|skittles\ allowance\ benefits\ per\ year|skittles\ allowance\ benefit\ \(worth\ \$100\)|skittles\ allowance\ benefits\ \(worth\ \$100\)|skittles\ allowance\ benefit\ \&\ more|skittles\ allowance\ benefits\ \&\ more|skittles\ allowance\ benefit\ from\ day\ one|skittles\ allowance\ benefits\ from\ day\ one|skittles\ allowance\ benefit\ for\ every\ employee|skittles\ allowance\ benefits\ for\ every\ employee|skittles\ allowance\ benefit\ for\ each\ employee|skittles\ allowance\ benefits\ for\ each\ employee|skittles\ allowance\ benefit\ for\ every\ worker|skittles\ allowance\ benefits\ for\ every\ worker|skittles\ allowance\ benefit\ for\ each\ worker|skittles\ allowance\ benefits\ for\ each\ worker|skittles\ allowance\ benefit\ for\ employee|skittles\ allowance\ benefits\ for\ employee|skittles\ allowance\ benefit\ for\ worker|skittles\ allowance\ benefits\ for\ worker|skittles\ allowance\ benefit\ for\ all\ the\ staff|skittles\ allowance\ benefits\ for\ all\ the\ staff|skittles\ allowance\ benefit\ for\ all\ the\ employees|skittles\ allowance\ benefits\ for\ all\ the\ employees|skittles\ allowance\ benefit\ perks|skittles\ allowance\ benefits\ perks|skittles\ allowance\ benefit\ weekly|skittles\ allowance\ benefits\ weekly|skittles\ allowance\ benefit\ \$700|skittles\ allowance\ benefits\ \$700|skittles\ allowance\ benefit\ \$500|skittles\ allowance\ benefits\ \$500|skittles\ allowance\ benefit\ worth\ \$950|skittles\ allowance\ benefits\ worth\ \$950|skittles\ allowance\ benefit\ worth\ \$700|skittles\ allowance\ benefits\ worth\ \$700|skittles\ allowance\ benefit\ up\ to\ \$700|skittles\ allowance\ benefits\ up\ to\ \$700|skittles\ allowance\ benefit\ for\ sons|skittles\ allowance\ benefits\ for\ sons|skittles\ allowance\ benefit\ for\ daughters|skittles\ allowance\ benefits\ for\ daughters|skittles\ allowance\ benefit\ for\ siblings|skittles\ allowance\ benefits\ for\ siblings|skittles\ allowance\ benefit\ for\ brothers|skittles\ allowance\ benefits\ for\ brothers|skittles\ allowance\ benefit\ for\ sisters|skittles\ allowance\ benefits\ for\ sisters|skittles\ allowance\ benefit\ for\ husbands|skittles\ allowance\ benefits\ for\ husbands|skittles\ allowance\ benefit\ for\ wives|skittles\ allowance\ benefits\ for\ wives|skittles\ allowance\ benefit\ for\ grandchildren|skittles\ allowance\ benefits\ for\ grandchildren|skittles\ allowance\ benefit\ for\ nieces|skittles\ allowance\ benefits\ for\ nieces|skittles\ allowance\ benefit\ for\ nephews|skittles\ allowance\ benefits\ for\ nephews|skittles\ allowance\ benefit\ for\ uncles|skittles\ allowance\ benefits\ for\ uncles|skittles\ allowance\ benefit\ for\ aunts|skittles\ allowance\ benefits\ for\ aunts|skittles\ allowance\ benefit\ for\ cousins|skittles\ allowance\ benefits\ for\ cousins|skittles\ allowance\ benefit\ wallet|skittles\ allowance\ benefits\ wallet|skittles\ allowance\ benefit\ gift|skittles\ allowance\ benefits\ gift|skittles\ allowance\ benefit\ coupon|skittles\ allowance\ benefits\ coupon|skittles\ allowance\ benefit\ deal|skittles\ allowance\ benefits\ deal|skittles\ allowance\ benefit\ credit\ card|skittles\ allowance\ benefits\ credit\ card|skittles\ allowance\ benefit\ gift\ card|skittles\ allowance\ benefits\ gift\ card|skittles\ allowance\ benefit\ \$2000|skittles\ allowance\ benefits\ \$2000|skittles\ allowance\ benefit\ worth\ \$2000|skittles\ allowance\ benefits\ worth\ \$2000|skittles\ allowance\ benefit\ up\ to\ \$2000|skittles\ allowance\ benefits\ up\ to\ \$2000|skittles\ allowance\ benefit\ \$325|skittles\ allowance\ benefits\ \$325|skittles\ allowance\ benefit\ \$375|skittles\ allowance\ benefits\ \$375|skittles\ allowance\ benefit…|skittles\ allowance\ benefits…|skittles\ allowance\ benefit\ …|skittles\ allowance\ benefits\ …|skittles\ allowance\ benefit\-|skittles\ allowance\ benefits\-|skittles\ allowance\ benefit\ \-|skittles\ allowance\ benefits\ \-|skittles\ allowance\ benefit–|skittles\ allowance\ benefits–|skittles\ allowance\ benefit—|skittles\ allowance\ benefits—|skittles\ allowance\ benefit\ wallet\ for\ employees|skittles\ allowance\ benefits\ wallet\ for\ employees|skittles\ allowance\ benefit\ wallet\ for\ staff|skittles\ allowance\ benefits\ wallet\ for\ staff|skittles\ allowance\ benefit\ for\ in\-laws|skittles\ allowance\ benefits\ for\ in\-laws|skittles\ allowance\ benefit\ for\ stepchildren|skittles\ allowance\ benefits\ for\ stepchildren|skittles\ allowance\ benefit\ for\ stepkids|skittles\ allowance\ benefits\ for\ stepkids|skittles\ allowance\ benefit\ for\ foster\ children|skittles\ allowance\ benefits\ for\ foster\ children|skittles\ allowance\ benefit\ for\ adopted\ children|skittles\ allowance\ benefits\ for\ adopted\ children|skittles\ allowance\ benefit\ for\ godchildren|skittles\ allowance\ benefits\ for\ godchildren|skittles\ allowance\ benefit\ for\ grandsons|skittles\ allowance\ benefits\ for\ grandsons|skittles\ allowance\ benefit\ for\ granddaughters|skittles\ allowance\ benefits\ for\ granddaughters|skittles\ allowance\ benefit\ for\ great\-grandchildren|skittles\ allowance\ benefits\ for\ great\-grandchildren|skittles\ allowance\ benefit\ for\ parents\-in\-law|skittles\ allowance\ benefits\ for\ parents\-in\-law|skittles\ allowance\ benefit\ for\ mothers\-in\-law|skittles\ allowance\ benefits\ for\ mothers\-in\-law|skittles\ allowance\ benefit\ for\ fathers\-in\-law|skittles\ allowance\ benefits\ for\ fathers\-in\-law|skittles\ allowance\ benefit\ for\ sisters\-in\-law|skittles\ allowance\ benefits\ for\ sisters\-in\-law|skittles\ allowance\ benefit\ for\ brothers\-in\-law|skittles\ allowance\ benefits\ for\ brothers\-in\-law|skittles\ allowance\ benefit\ check|skittles\ allowance\ benefits\ check|skittles\ allowance\ benefit\ payout|skittles\ allowance\ benefits\ payout|skittles\ allowance\ benefit\ app|skittles\ allowance\ benefits\ app|skittles\ allowance\ benefit\ portal|skittles\ allowance\ benefits\ portal|skittles\ allowance\ benefit\ account|skittles\ allowance\ benefits\ account|skittles\ allowance\ benefit\ balance|skittles\ allowance\ benefits\ balance|skittles\ allowance\ benefit\ \$2500|skittles\ allowance\ benefits\ \$2500|skittles\ allowance\ benefit\ worth\ \$2500|skittles\ allowance\ benefits\ worth\ \$2500|skittles\ allowance\ benefit\ up\ to\ \$2500|skittles\ allowance\ benefits\ up\ to\ \$2500|skittles\ allowance\ benefit\ \$100|skittles\ allowance\ benefits\ \$100|skittles\ allowance\ benefit\ \$425|skittles\ allowance\ benefits\ \$425|skittles\ allowance\ benefit\ \$475|skittles\ allowance\ benefits\ \$475|skittles\ allowance\ benefit\ each\ month|skittles\ allowance\ benefits\ each\ month|skittles\ allowance\ benefit\ every\ month|skittles\ allowance\ benefits\ every\ month|skittles\ allowance\ benefit\ each\ year|skittles\ allowance\ benefits\ each\ year|skittles\ allowance\ benefit\ every\ year|skittles\ allowance\ benefits\ every\ year|skittles\ allowance\ benefit\ each\ week|skittles\ allowance\ benefits\ each\ week|skittles\ allowance\ benefit\ every\ week|skittles\ allowance\ benefits\ every\ week|skittles\ allowance\ benefit\ each\ day|skittles\ allowance\ benefits\ each\ day|skittles\ allowance\ benefit\ every\ day|skittles\ allowance\ benefits\ every\ day|skittles\ allowance\ benefit\ per\ week|skittles\ allowance\ benefits\ per\ week|skittles\ allowance\ benefit\ per\ day|skittles\ allowance\ benefits\ per\ day|skittles\ allowance\ benefit;|skittles\ allowance\ benefits;|skittles\ allowance\ benefit,|skittles\ allowance\ benefits,|skittles\ allowance\ benefit\ check\ for\ employees|skittles\ allowance\ benefits\ check\ for\ employees|skittles\ allowance\ benefit\ account\ for\ staff|skittles\ allowance\ benefits\ account\ for\ staff|free\ skittles\ allowance\ benefits\ for\ all\ staff|free\ skittles\ allowance\ benefit\ for\ all\ employees|free\ skittles\ allowance\ benefits\ for\ all\ employees|free\ skittles\ allowance\ benefits\ for\ team|free\ skittles\ allowance\ benefit\ for\ volunteers|free\ skittles\ allowance\ benefits\ for\ volunteers|free\ skittles\ allowance\ benefit\ for\ workers|free\ skittles\ allowance\ benefits\ for\ workers|free\ skittles\ allowance\ benefit\ for\ everyone|free\ skittles\ allowance\ benefits\ for\ everyone|free\ skittles\ allowance\ benefit\ for\ team\ members|free\ skittles\ allowance\ benefits\ for\ team\ members|free\ skittles\ allowance\ benefit\ for\ colleagues|free\ skittles\ allowance\ benefits\ for\ colleagues|includes\ skittles\ allowance\ benefit\ for\ staff|includes\ skittles\ allowance\ benefits\ for\ staff|includes\ skittles\ allowance\ benefit\ for\ employees|includes\ skittles\ allowance\ benefits\ for\ employees|includes\ skittles\ allowance\ benefit\ for\ all\ staff|includes\ skittles\ allowance\ benefits\ for\ all\ staff|includes\ skittles\ allowance\ benefit\ for\ all\ employees|includes\ skittles\ allowance\ benefits\ for\ all\ employees|includes\ skittles\ allowance\ benefit\ for\ team|includes\ skittles\ allowance\ benefits\ for\ team|includes\ skittles\ allowance\ benefit\ for\ volunteers|includes\ skittles\ allowance\ benefits\ for\ volunteers|includes\ skittles\ allowance\ benefit\ for\ workers|includes\ skittles\ allowance\ benefits\ for\ workers|includes\ skittles\ allowance\ benefit\ for\ everyone|includes\ skittles\ allowance\ benefits\ for\ everyone|includes\ skittles\ allowance\ benefit\ for\ team\ members|includes\ skittles\ allowance\ benefits\ for\ team\ members|includes\ skittles\ allowance\ benefit\ for\ colleagues|includes\ skittles\ allowance\ benefits\ for\ colleagues|with\ skittles\ allowance\ benefit\ for\ staff|with\ skittles\ allowance\ benefits\ for\ staff|with\ skittles\ allowance\ benefit\ for\ employees|with\ skittles\ allowance\ benefits\ for\ employees|with\ skittles\ allowance\ benefit\ for\ all\ staff|with\ skittles\ allowance\ benefits\ for\ all\ staff|with\ skittles\ allowance\ benefit\ for\ all\ employees|with\ skittles\ allowance\ benefits\ for\ all\ employees|with\ skittles\ allowance\ benefit\ for\ team|with\ skittles\ allowance\ benefits\ for\ team|with\ skittles\ allowance\ benefit\ for\ volunteers|with\ skittles\ allowance\ benefits\ for\ volunteers|with\ skittles\ allowance\ benefit\ for\ workers|with\ skittles\ allowance\ benefits\ for\ workers|with\ skittles\ allowance\ benefit\ for\ everyone|with\ skittles\ allowance\ benefits\ for\ everyone|with\ skittles\ allowance\ benefit\ for\ team\ members|with\ skittles\ allowance\ benefits\ for\ team\ members|with\ skittles\ allowance\ benefit\ for\ colleagues|with\ skittles\ allowance\ benefits\ for\ colleagues|our\ skittles\ allowance\ benefits\ for\ employees|our\ skittles\ allowance\ benefit\ for\ all\ staff|our\ skittles\ allowance\ benefits\ for\ all\ staff|our\ skittles\ allowance\ benefit\ for\ all\ employees|our\ skittles\ allowance\ benefits\ for\ all\ employees|our\ skittles\ allowance\ benefits\ for\ team|our\ skittles\ allowance\ benefit\ for\ volunteers|our\ skittles\ allowance\ benefits\ for\ volunteers|our\ skittles\ allowance\ benefit\ for\ workers|our\ skittles\ allowance\ benefits\ for\ workers|our\ skittles\ allowance\ benefit\ for\ everyone|our\ skittles\ allowance\ benefits\ for\ everyone|our\ skittles\ allowance\ benefit\ for\ team\ members|our\ skittles\ allowance\ benefits\ for\ team\ members|our\ skittles\ allowance\ benefit\ for\ colleagues|our\ skittles\ allowance\ benefits\ for\ colleagues|your\ skittles\ allowance\ benefits\ for\ staff|your\ skittles\ allowance\ benefit\ for\ employees|your\ skittles\ allowance\ benefits\ for\ employees|your\ skittles\ allowance\ benefit\ for\ all\ staff|your\ skittles\ allowance\ benefits\ for\ all\ staff|your\ skittles\ allowance\ benefit\ for\ all\ employees|your\ skittles\ allowance\ benefits\ for\ all\ employees|your\ skittles\ allowance\ benefit\ for\ team|your\ skittles\ allowance\ benefits\ for\ team|your\ skittles\ allowance\ benefit\ for\ volunteers|your\ skittles\ allowance\ benefits\ for\ volunteers|your\ skittles\ allowance\ benefit\ for\ workers|your\ skittles\ allowance\ benefits\ for\ workers|your\ skittles\ allowance\ benefit\ for\ everyone|your\ skittles\ allowance\ benefits\ for\ everyone|your\ skittles\ allowance\ benefit\ for\ team\ members|your\ skittles\ allowance\ benefits\ for\ team\ members|your\ skittles\ allowance\ benefit\ for\ colleagues|your\ skittles\ allowance\ benefits\ for\ colleagues|skittles\ allowance\ benefit\ for\ widows|skittles\ allowance\ benefits\ for\ widows|skittles\ allowance\ benefit\ for\ widowers|skittles\ allowance\ benefits\ for\ widowers|skittles\ allowance\ benefit\ for\ orphans|skittles\ allowance\ benefits\ for\ orphans|skittles\ allowance\ benefit\ for\ foster\ parents|skittles\ allowance\ benefits\ for\ foster\ parents|skittles\ allowance\ benefit\ for\ single\ parents|skittles\ allowance\ benefits\ for\ single\ parents|skittles\ allowance\ benefit\ for\ new\ parents|skittles\ allowance\ benefits\ for\ new\ parents|skittles\ allowance\ benefit\ for\ expecting\ mothers|skittles\ allowance\ benefits\ for\ expecting\ mothers|skittles\ allowance\ benefit\ for\ pregnant\ women|skittles\ allowance\ benefits\ for\ pregnant\ women|skittles\ allowance\ benefit\ helpline|skittles\ allowance\ benefits\ helpline|skittles\ allowance\ benefit\ hotline|skittles\ allowance\ benefits\ hotline|skittles\ allowance\ benefit\ center|skittles\ allowance\ benefits\ center|skittles\ allowance\ benefit\ centre|skittles\ allowance\ benefits\ centre|skittles\ allowance\ benefit\ office|skittles\ allowance\ benefits\ office|skittles\ allowance\ benefit\ desk|skittles\ allowance\ benefits\ desk|skittles\ allowance\ benefit\ line|skittles\ allowance\ benefits\ line|skittles\ allowance\ benefit\ \$3000|skittles\ allowance\ benefits\ \$3000|skittles\ allowance\ benefit\ worth\ \$3000|skittles\ allowance\ benefits\ worth\ \$3000|skittles\ allowance\ benefit\ up\ to\ \$3000|skittles\ allowance\ benefits\ up\ to\ \$3000|skittles\ allowance\ benefit\ \$525|skittles\ allowance\ benefits\ \$525|skittles\ allowance\ benefit\ \$575|skittles\ allowance\ benefits\ \$575|skittles\ allowance\ benefit\ twice\ a\ month|skittles\ allowance\ benefits\ twice\ a\ month|skittles\ allowance\ benefit\ twice\ a\ year|skittles\ allowance\ benefits\ twice\ a\ year|skittles\ allowance\ benefit\ once\ a\ month|skittles\ allowance\ benefits\ once\ a\ month|skittles\ allowance\ benefit\ once\ a\ year|skittles\ allowance\ benefits\ once\ a\ year|skittles\ allowance\ benefit\.\.|skittles\ allowance\ benefits\.\.|free\ skittles\-allowance\ benefit|free\ skittles\-allowance\ benefits|includes\ skittles\-allowance\ benefit|includes\ skittles\-allowance\ benefits|with\ skittles\-allowance\ benefit|with\ skittles\-allowance\ benefits|our\ skittles\-allowance\ benefit|our\ skittles\-allowance\ benefits|your\ skittles\-allowance\ benefit|your\ skittles\-allowance\ benefits|a\ skittles\-allowance\ benefits|the\ skittles\-allowance\ benefit|monthly\ skittles\-allowance\ benefit|monthly\ skittles\-allowance\ benefits|annual\ skittles\-allowance\ benefit|annual\ skittles\-allowance\ benefits|generous\ skittles\-allowance\ benefit|generous\ skittles\-allowance\ benefits|paid\ skittles\-allowance\ benefit|paid\ skittles\-allowance\ benefits|skittles\-allowance\ benefits\ for\ employees|skittles\-allowance\ benefits\ for\ all\ staff|skittles\-allowance\ benefits\ for\ all\ employees|skittles\-allowance\ benefits\ for\ team|skittles\-allowance\ benefit\ for\ volunteers|skittles\-allowance\ benefits\ for\ volunteers|skittles\-allowance\ benefit\ for\ workers|skittles\-allowance\ benefits\ for\ workers|skittles\-allowance\ benefit\ for\ everyone|skittles\-allowance\ benefits\ for\ everyone|skittles\-allowance\ benefit\ for\ team\ members|skittles\-allowance\ benefits\ for\ team\ members|skittles\-allowance\ benefit\ for\ colleagues|skittles\-allowance\ benefits\ for\ colleagues|skittles\-allowance\ benefit\ for\ contractors|skittles\-allowance\ benefits\ for\ contractors|skittles\-allowance\ benefit\ for\ interns|skittles\-allowance\ benefits\ for\ interns|skittles\-allowance\ benefit\ package|skittles\-allowance\ benefits\ package|skittles\-allowance\ benefit\ scheme|skittles\-allowance\ benefits\ scheme|skittles\-allowance\ benefit\ policy|skittles\-allowance\ benefits\ policy|skittles\-allowance\ benefit\ perk|skittles\-allowance\ benefits\ perk|skittles\-allowance\ benefit\ options|skittles\-allowance\ benefits\ options|skittles\ allowance\ benefit\ \$3500|skittles\ allowance\ benefits\ \$3500|skittles\ allowance\ benefit\ worth\ \$3500|skittles\ allowance\ benefits\ worth\ \$3500|skittles\ allowance\ benefit\ up\ to\ \$3500|skittles\ allowance\ benefits\ up\ to\ \$3500|skittles\ allowance\ benefit\ \$625|skittles\ allowance\ benefits\ \$625|skittles\ allowance\ benefit\ \$675|skittles\ allowance\ benefits\ \$675|skittles\ allowance\ benefit\ for\ stepparents|skittles\ allowance\ benefits\ for\ stepparents|skittles\ allowance\ benefit\ for\ stepmothers|skittles\ allowance\ benefits\ for\ stepmothers|skittles\ allowance\ benefit\ for\ stepfathers|skittles\ allowance\ benefits\ for\ stepfathers|skittles\ allowance\ benefit\ for\ godparents|skittles\ allowance\ benefits\ for\ godparents|skittles\ allowance\ benefit\ for\ godmothers|skittles\ allowance\ benefits\ for\ godmothers|skittles\ allowance\ benefit\ for\ godfathers|skittles\ allowance\ benefits\ for\ godfathers|skittles\ allowance\ benefit\ for\ boyfriends|skittles\ allowance\ benefits\ for\ boyfriends|skittles\ allowance\ benefit\ for\ girlfriends|skittles\ allowance\ benefits\ for\ girlfriends|skittles\ allowance\ benefit\ marketplace|skittles\ allowance\ benefits\ marketplace|skittles\ allowance\ benefit\ store|skittles\ allowance\ benefits\ store|skittles\ allowance\ benefit\ shop|skittles\ allowance\ benefits\ shop|skittles\ allowance\ benefit\ catalog|skittles\ allowance\ benefits\ catalog|skittles\ allowance\ benefit\ catalogue|skittles\ allowance\ benefits\ catalogue|skittles\ allowance\ benefit\ directory|skittles\ allowance\ benefits\ directory|skittles\ allowance\ benefit\ guide|skittles\ allowance\ benefits\ guide|skittles\ allowance\ benefit\ handbook|skittles\ allowance\ benefits\ handbook|skittles\ allowance\ benefit\ every\ other\ month|skittles\ allowance\ benefits\ every\ other\ month|skittles\ allowance\ benefit\ every\ other\ year|skittles\ allowance\ benefits\ every\ other\ year|skittles\ allowance\ benefit\ every\ other\ week|skittles\ allowance\ benefits\ every\ other\ week|skittles\ allowance\ benefit\ twice\ weekly|skittles\ allowance\ benefits\ twice\ weekly|skittles\ allowance\ benefit\ twice\ monthly|skittles\ allowance\ benefits\ twice\ monthly|skittles\ allowance\ benefit\ twice\ yearly|skittles\ allowance\ benefits\ twice\ yearly|skittles\ allowance\ benefit\ once\ weekly|skittles\ allowance\ benefits\ once\ weekly|skittles\ allowance\ benefits\.\.\.|"skittles\ allowance\ benefit"|"skittles\ allowance\ benefits"|'skittles\ allowance\ benefit'|'skittles\ allowance\ benefits'|“skittles\ allowance\ benefit”|“skittles\ allowance\ benefits”|‘skittles\ allowance\ benefit’|‘skittles\ allowance\ benefits’|\[skittles\ allowance\ benefit\]|\[skittles\ allowance\ benefits\]|\{skittles\ allowance\ benefit\}|\{skittles\ allowance\ benefits\}|«skittles\ allowance\ benefit»|«skittles\ allowance\ benefits»|\(skittles\ allowance\ benefit|\(skittles\ allowance\ benefits|\[skittles\ allowance\ benefit|\[skittles\ allowance\ benefits|skittles​\ allowance\ benefit|skittles​\ allowance\ benefits|skittles\ allowance\ bene​fit|skittles\ allowance\ bene​fits|skittles‌\ allowance\ benefit|skittles‌\ allowance\ benefits|skittles\ allowance\ bene‌fit|skittles\ allowance\ bene‌fits|skittles‍\ allowance\ benefit|skittles‍\ allowance\ benefits|skittles\ allowance\ bene‍fit|skittles\ allowance\ bene‍fits|skittles­\ allowance\ benefit|skittles­\ allowance\ benefits|skittles\ allowance\ bene­fit|skittles\ allowance\ bene­fits|skittles⁠\ allowance\ benefit|skittles⁠\ allowance\ benefits|skittles\ allowance\ bene⁠fit|skittles\ allowance\ bene⁠fits|skittles﻿\ allowance\ benefit|skittles﻿\ allowance\ benefits|skittles\ allowance\ bene﻿fit|skittles\ allowance\ bene﻿fits|skittles\ allowance\ benefit\ \&\ perks|skittles\ allowance\ benefits\ \&\ perks|skittles\ allowance\ benefit\ \+\ perks|skittles\ allowance\ benefits\ \+\ perks|skittles\ allowance\ benefit\ \&\ benefits|skittles\ allowance\ benefits\ \&\ benefits|skittles\ allowance\ benefit\ \+\ benefits|skittles\ allowance\ benefits\ \+\ benefits|skittles\ allowance\ benefit\ \&\ extras|skittles\ allowance\ benefits\ \&\ extras|skittles\ allowance\ benefit\ \+\ extras|skittles\ allowance\ benefits\ \+\ extras|plus\ skittles\ allowance\ benefit|plus\ skittles\ allowance\ benefits|plus\ skittles\ allowance\ benefit\ program|plus\ skittles\ allowance\ benefits\ program|also\ skittles\ allowance\ benefit|also\ skittles\ allowance\ benefits|also\ skittles\ allowance\ benefit\ program|also\ skittles\ allowance\ benefits\ program|our\ skittles\ allowance\ benefit\ scheme|our\ skittles\ allowance\ benefits\ scheme|our\ skittles\ allowance\ benefit\ perk|our\ skittles\ allowance\ benefits\ perk|your\ skittles\ allowance\ benefits\ program|your\ skittles\ allowance\ benefits\ plan|your\ skittles\ allowance\ benefit\ package|your\ skittles\ allowance\ benefits\ package|your\ skittles\ allowance\ benefit\ scheme|your\ skittles\ allowance\ benefits\ scheme|your\ skittles\ allowance\ benefit\ perk|your\ skittles\ allowance\ benefits\ perk|the\ skittles\ allowance\ benefits\ program|the\ skittles\ allowance\ benefits\ scheme|the\ skittles\ allowance\ benefits\ perk|a\ skittles\ allowance\ benefits\ scheme|a\ skittles\ allowance\ benefits\ perk|free\ skittles\ allowance\ benefit\ package|free\ skittles\ allowance\ benefits\ package|free\ skittles\ allowance\ benefit\ scheme|free\ skittles\ allowance\ benefits\ scheme|free\ skittles\ allowance\ benefit\ perk|free\ skittles\ allowance\ benefits\ perk|staff\ skittles\ allowance\ benefits\ program|staff\ skittles\ allowance\ benefit\ plan|staff\ skittles\ allowance\ benefits\ plan|staff\ skittles\ allowance\ benefit\ package|staff\ skittles\ allowance\ benefits\ package|staff\ skittles\ allowance\ benefit\ scheme|staff\ skittles\ allowance\ benefits\ scheme|staff\ skittles\ allowance\ benefit\ perk|staff\ skittles\ allowance\ benefits\ perk|employee\ skittles\ allowance\ benefits\ plan|employee\ skittles\ allowance\ benefit\ package|employee\ skittles\ allowance\ benefits\ package|employee\ skittles\ allowance\ benefit\ scheme|employee\ skittles\ allowance\ benefits\ scheme|employee\ skittles\ allowance\ benefit\ perk|employee\ skittles\ allowance\ benefits\ perk|monthly\ skittles\ allowance\ benefit\ scheme|monthly\ skittles\ allowance\ benefits\ scheme|monthly\ skittles\ allowance\ benefit\ perk|monthly\ skittles\ allowance\ benefits\ perk|annual\ skittles\ allowance\ benefits\ program|annual\ skittles\ allowance\ benefits\ plan|annual\ skittles\ allowance\ benefits\ package|annual\ skittles\ allowance\ benefit\ scheme|annual\ skittles\ allowance\ benefits\ scheme|annual\ skittles\ allowance\ benefit\ perk|annual\ skittles\ allowance\ benefits\ perk|generous\ skittles\ allowance\ benefits\ plan|generous\ skittles\ allowance\ benefits\ package|generous\ skittles\ allowance\ benefit\ scheme|generous\ skittles\ allowance\ benefits\ scheme|generous\ skittles\ allowance\ benefit\ perk|generous\ skittles\ allowance\ benefits\ perk|paid\ skittles\ allowance\ benefit\ program|paid\ skittles\ allowance\ benefits\ program|paid\ skittles\ allowance\ benefit\ plan|paid\ skittles\ allowance\ benefits\ plan|paid\ skittles\ allowance\ benefit\ package|paid\ skittles\ allowance\ benefits\ package|paid\ skittles\ allowance\ benefit\ scheme|paid\ skittles\ allowance\ benefits\ scheme|paid\ skittles\ allowance\ benefit\ perk|paid\ skittles\ allowance\ benefits\ perk|includes\ skittles\ allowance\ benefit\ program|includes\ skittles\ allowance\ benefits\ program|includes\ skittles\ allowance\ benefit\ plan|includes\ skittles\ allowance\ benefits\ plan|includes\ skittles\ allowance\ benefit\ package|includes\ skittles\ allowance\ benefits\ package|includes\ skittles\ allowance\ benefit\ scheme|includes\ skittles\ allowance\ benefits\ scheme|includes\ skittles\ allowance\ benefit\ perk|includes\ skittles\ allowance\ benefits\ perk|with\ skittles\ allowance\ benefit\ program|with\ skittles\ allowance\ benefits\ program|with\ skittles\ allowance\ benefit\ plan|with\ skittles\ allowance\ benefits\ plan|with\ skittles\ allowance\ benefit\ package|with\ skittles\ allowance\ benefits\ package|with\ skittles\ allowance\ benefit\ scheme|with\ skittles\ allowance\ benefits\ scheme|with\ skittles\ allowance\ benefit\ perk|with\ skittles\ allowance\ benefits\ perk|skittles\ allowance\ benefit\ for\ fiances|skittles\ allowance\ benefits\ for\ fiances|skittles\ allowance\ benefit\ for\ fiancees|skittles\ allowance\ benefits\ for\ fiancees|skittles\ allowance\ benefit\ for\ roommates|skittles\ allowance\ benefits\ for\ roommates|skittles\ allowance\ benefit\ for\ housemates|skittles\ allowance\ benefits\ for\ housemates|skittles\ allowance\ benefit\ for\ neighbors|skittles\ allowance\ benefits\ for\ neighbors|skittles\ allowance\ benefit\ for\ neighbours|skittles\ allowance\ benefits\ for\ neighbours|skittles\ allowance\ benefit\ for\ guests|skittles\ allowance\ benefits\ for\ guests|skittles\ allowance\ benefit\ for\ visitors|skittles\ allowance\ benefits\ for\ visitors|skittles\ allowance\ benefit\ lounge|skittles\ allowance\ benefits\ lounge|skittles\ allowance\ benefit\ room|skittles\ allowance\ benefits\ room|skittles\ allowance\ benefit\ space|skittles\ allowance\ benefits\ space|skittles\ allowance\ benefit\ area|skittles\ allowance\ benefits\ area|skittles\ allowance\ benefit\ zone|skittles\ allowance\ benefits\ zone|skittles\ allowance\ benefit\ corner|skittles\ allowance\ benefits\ corner|skittles\ allowance\ benefit\ hub|skittles\ allowance\ benefits\ hub|skittles\ allowance\ benefit\ club|skittles\ allowance\ benefits\ club|skittles\ allowance\ benefit\ \$4000|skittles\ allowance\ benefits\ \$4000|skittles\ allowance\ benefit\ worth\ \$4000|skittles\ allowance\ benefits\ worth\ \$4000|skittles\ allowance\ benefit\ up\ to\ \$4000|skittles\ allowance\ benefits\ up\ to\ \$4000|skittles\ allowance\ benefit\ \$725|skittles\ allowance\ benefits\ \$725|skittles\ allowance\ benefit\ \$775|skittles\ allowance\ benefits\ \$775|skittles\ allowance\ benefit\ every\ fortnight|skittles\ allowance\ benefits\ every\ fortnight|skittles\ allowance\ benefit\ fortnightly|skittles\ allowance\ benefits\ fortnightly|skittles\ allowance\ benefit\ biweekly|skittles\ allowance\ benefits\ biweekly|skittles\ allowance\ benefit\ every\ two\ weeks|skittles\ allowance\ benefits\ every\ two\ weeks|skittles\ allowance\ benefit\ every\ two\ months|skittles\ allowance\ benefits\ every\ two\ months|skittles\ allowance\ benefit\~|skittles\ allowance\ benefits\~|skittles\ allowance\ benefit\*|skittles\ allowance\ benefits\*|skittles\ allowance\ benefit\ for\ landlords|skittles\ allowance\ benefits\ for\ landlords|skittles\ allowance\ benefit\ for\ landladies|skittles\ allowance\ benefits\ for\ landladies|skittles\ allowance\ benefit\ for\ tenants|skittles\ allowance\ benefits\ for\ tenants|skittles\ allowance\ benefit\ for\ renters|skittles\ allowance\ benefits\ for\ renters|skittles\ allowance\ benefit\ for\ homeowners|skittles\ allowance\ benefits\ for\ homeowners|skittles\ allowance\ benefit\ for\ residents|skittles\ allowance\ benefits\ for\ residents|skittles\ allowance\ benefit\ for\ occupants|skittles\ allowance\ benefits\ for\ occupants|skittles\ allowance\ benefit\ for\ dwellers|skittles\ allowance\ benefits\ for\ dwellers|skittles\ allowance\ benefit\ for\ lodgers|skittles\ allowance\ benefits\ for\ lodgers|skittles\ allowance\ benefit\ for\ boarders|skittles\ allowance\ benefits\ for\ boarders|skittles\ allowance\ benefit\ arena|skittles\ allowance\ benefits\ arena|skittles\ allowance\ benefit\ stadium|skittles\ allowance\ benefits\ stadium|skittles\ allowance\ benefit\ venue|skittles\ allowance\ benefits\ venue|skittles\ allowance\ benefit\ campus|skittles\ allowance\ benefits\ campus|skittles\ allowance\ benefit\ facility|skittles\ allowance\ benefits\ facility|skittles\ allowance\ benefit\ complex|skittles\ allowance\ benefits\ complex|skittles\ allowance\ benefit\ pavilion|skittles\ allowance\ benefits\ pavilion|skittles\ allowance\ benefit\ terrace|skittles\ allowance\ benefits\ terrace|skittles\ allowance\ benefit\ balcony|skittles\ allowance\ benefits\ balcony|skittles\ allowance\ benefit\ deck|skittles\ allowance\ benefits\ deck|skittles\ allowance\ benefit\ patio|skittles\ allowance\ benefits\ patio|skittles\ allowance\ benefit\ \$4500|skittles\ allowance\ benefits\ \$4500|skittles\ allowance\ benefit\ worth\ \$4500|skittles\ allowance\ benefits\ worth\ \$4500|skittles\ allowance\ benefit\ up\ to\ \$4500|skittles\ allowance\ benefits\ up\ to\ \$4500|skittles\ allowance\ benefit\ \$825|skittles\ allowance\ benefits\ \$825|skittles\ allowance\ benefit\ \$875|skittles\ allowance\ benefits\ \$875|skittles\ allowance\ benefit\ each\ quarter|skittles\ allowance\ benefits\ each\ quarter|skittles\ allowance\ benefit\ per\ quarter|skittles\ allowance\ benefits\ per\ quarter|skittles\ allowance\ benefit\ every\ semester|skittles\ allowance\ benefits\ every\ semester|skittles\ allowance\ benefit\ each\ semester|skittles\ allowance\ benefits\ each\ semester|skittles\ allowance\ benefit\ per\ semester|skittles\ allowance\ benefits\ per\ semester|skittles\ allowance\ benefit\ every\ trimester|skittles\ allowance\ benefits\ every\ trimester|skittles\ allowance\ benefit\^|skittles\ allowance\ benefits\^|skittles\ allowance\ benefit\#|skittles\ allowance\ benefits\#|skittles\ allowance\ benefit@|skittles\ allowance\ benefits@|•skittles\ allowance\ benefit|•skittles\ allowance\ benefits|\*\ skittles\ allowance\ benefit|\*\ skittles\ allowance\ benefits|>\ skittles\ allowance\ benefit|>\ skittles\ allowance\ benefits|—\ skittles\ allowance\ benefit|—\ skittles\ allowance\ benefits|–\ skittles\ allowance\ benefit|–\ skittles\ allowance\ benefits|enjoy\ skittles\ allowance\ benefit|enjoy\ skittles\ allowance\ benefits|enjoy\ skittles\ allowance\ benefit\ program|enjoy\ skittles\ allowance\ benefits\ program|get\ skittles\ allowance\ benefit|get\ skittles\ allowance\ benefits|get\ skittles\ allowance\ benefit\ program|get\ skittles\ allowance\ benefits\ program|receive\ skittles\ allowance\ benefit|receive\ skittles\ allowance\ benefits|receive\ skittles\ allowance\ benefit\ program|receive\ skittles\ allowance\ benefits\ program|offering\ skittles\ allowance\ benefit|offering\ skittles\ allowance\ benefits|offering\ skittles\ allowance\ benefit\ program|offering\ skittles\ allowance\ benefits\ program|providing\ skittles\ allowance\ benefit|providing\ skittles\ allowance\ benefits|providing\ skittles\ allowance\ benefit\ program|providing\ skittles\ allowance\ benefits\ program|featuring\ skittles\ allowance\ benefit|featuring\ skittles\ allowance\ benefits|featuring\ skittles\ allowance\ benefit\ program|featuring\ skittles\ allowance\ benefits\ program|skittles\ allowance\ benefit\ \&\ rewards|skittles\ allowance\ benefits\ \&\ rewards|skittles\ allowance\ benefit\ \+\ rewards|skittles\ allowance\ benefits\ \+\ rewards|skittles\ allowance\ benefit\ \&\ savings|skittles\ allowance\ benefits\ \&\ savings|skittles\ allowance\ benefit\ \+\ savings|skittles\ allowance\ benefits\ \+\ savings|skittles\ allowance\ benefit\ \&\ discounts|skittles\ allowance\ benefits\ \&\ discounts|skittles\ allowance\ benefit\ \+\ discounts|skittles\ allowance\ benefits\ \+\ discounts|‹skittles\ allowance\ benefit›|‹skittles\ allowance\ benefits›|„skittles\ allowance\ benefit“|„skittles\ allowance\ benefits“|〈skittles\ allowance\ benefit〉|〈skittles\ allowance\ benefits〉|​skittles\ allowance\ benefit|​skittles\ allowance\ benefits|skittles\ allowance\ benefit​|skittles\ allowance\ benefits​|⁠skittles\ allowance\ benefit|⁠skittles\ allowance\ benefits|skittles\ allowance\ benefit⁠|skittles\ allowance\ benefits⁠|﻿skittles\ allowance\ benefit|﻿skittles\ allowance\ benefits|skittles\ allowance\ benefit﻿|skittles\ allowance\ benefits﻿|great\ skittles\ allowance\ benefit|great\ skittles\ allowance\ benefits|great\ skittles\ allowance\ benefit\ program|discounted\ skittles\ allowance\ benefit|discounted\ skittles\ allowance\ benefits|discounted\ skittles\ allowance\ benefit\ program|employer\-paid\ skittles\ allowance\ benefit|employer\-paid\ skittles\ allowance\ benefits|employer\-paid\ skittles\ allowance\ benefit\ program|company\-paid\ skittles\ allowance\ benefit|company\-paid\ skittles\ allowance\ benefits|company\-paid\ skittles\ allowance\ benefit\ program|exclusive\ skittles\ allowance\ benefit|exclusive\ skittles\ allowance\ benefits|exclusive\ skittles\ allowance\ benefit\ program|premium\ skittles\ allowance\ benefit|premium\ skittles\ allowance\ benefits|premium\ skittles\ allowance\ benefit\ program|skittles\ allowance\ benefit\ after\ probation|skittles\ allowance\ benefits\ after\ probation|skittles\ allowance\ benefit\ for\ part\-time\ employees|skittles\ allowance\ benefits\ for\ part\-time\ employees|skittles\ allowance\ benefit\ for\ full\-time\ employees|skittles\ allowance\ benefits\ for\ full\-time\ employees|skittles\ allowance\ benefit\?\?|skittles\ allowance\ benefits\?\?|skittles\ allowance\ benefits!\?|skittles\ allowance\ benefit\ for\ customers|skittles\ allowance\ benefits\ for\ customers|skittles\ allowance\ benefit\ for\ clients|skittles\ allowance\ benefits\ for\ clients|skittles\ allowance\ benefits\ for\ members|skittles\ allowance\ benefit\ for\ subscribers|skittles\ allowance\ benefits\ for\ subscribers|skittles\ allowance\ benefit\ for\ patrons|skittles\ allowance\ benefits\ for\ patrons|skittles\ allowance\ benefit\ for\ shoppers|skittles\ allowance\ benefits\ for\ shoppers|skittles\ allowance\ benefit\ for\ buyers|skittles\ allowance\ benefits\ for\ buyers|skittles\ allowance\ benefit\ for\ users|skittles\ allowance\ benefits\ for\ users|skittles\ allowance\ benefit\ studio|skittles\ allowance\ benefits\ studio|skittles\ allowance\ benefit\ gymnasium|skittles\ allowance\ benefits\ gymnasium|skittles\ allowance\ benefit\ courtyard|skittles\ allowance\ benefits\ courtyard|skittles\ allowance\ benefit\ garden|skittles\ allowance\ benefits\ garden|skittles\ allowance\ benefit\ rooftop|skittles\ allowance\ benefits\ rooftop|skittles\ allowance\ benefit\ clubhouse|skittles\ allowance\ benefits\ clubhouse|skittles\ allowance\ benefit\ lodge|skittles\ allowance\ benefits\ lodge|skittles\ allowance\ benefit\ resort|skittles\ allowance\ benefits\ resort|skittles\ allowance\ benefit\ \$5000|skittles\ allowance\ benefits\ \$5000|skittles\ allowance\ benefit\ worth\ \$5000|skittles\ allowance\ benefits\ worth\ \$5000|skittles\ allowance\ benefit\ up\ to\ \$5000|skittles\ allowance\ benefits\ up\ to\ \$5000|skittles\ allowance\ benefit\ \$925|skittles\ allowance\ benefits\ \$925|skittles\ allowance\ benefit\ \$975|skittles\ allowance\ benefits\ \$975|skittles\ allowance\ benefit\ per\ annum|skittles\ allowance\ benefits\ per\ annum|skittles\ allowance\ benefit\ each\ trimester|skittles\ allowance\ benefits\ each\ trimester|skittles\ allowance\ benefit\ per\ trimester|skittles\ allowance\ benefits\ per\ trimester|skittles\ allowance\ benefit\ every\ academic\ year|skittles\ allowance\ benefits\ every\ academic\ year|skittles\ allowance\ benefit\ each\ academic\ year|skittles\ allowance\ benefits\ each\ academic\ year|claim\ skittles\ allowance\ benefit|claim\ skittles\ allowance\ benefits|redeem\ skittles\ allowance\ benefit|redeem\ skittles\ allowance\ benefits|unlock\ skittles\ allowance\ benefit|unlock\ skittles\ allowance\ benefits|access\ skittles\ allowance\ benefit|access\ skittles\ allowance\ benefits|explore\ skittles\ allowance\ benefit|explore\ skittles\ allowance\ benefits|discover\ skittles\ allowance\ benefit|discover\ skittles\ allowance\ benefits|skittles\ allowance\ benefit\ \&\ bonuses|skittles\ allowance\ benefits\ \&\ bonuses|skittles\ allowance\ benefit\ \+\ bonuses|skittles\ allowance\ benefits\ \+\ bonuses|skittles\ allowance\ benefit\ \&\ offers|skittles\ allowance\ benefits\ \&\ offers|skittles\ allowance\ benefit\ \+\ offers|skittles\ allowance\ benefits\ \+\ offers|skittles\ allowance\ benefit\ \&\ deals|skittles\ allowance\ benefits\ \&\ deals|skittles\ allowance\ benefit\ \+\ deals|skittles\ allowance\ benefits\ \+\ deals|《skittles\ allowance\ benefit》|《skittles\ allowance\ benefits》|「skittles\ allowance\ benefit」|「skittles\ allowance\ benefits」|【skittles\ allowance\ benefit】|【skittles\ allowance\ benefits】|skittles\ allowance\ benefit%|skittles\ allowance\ benefits%|amazing\ skittles\ allowance\ benefit|amazing\ skittles\ allowance\ benefits|amazing\ skittles\ allowance\ benefit\ program|wonderful\ skittles\ allowance\ benefit|wonderful\ skittles\ allowance\ benefits|wonderful\ skittles\ allowance\ benefit\ program|outstanding\ skittles\ allowance\ benefit|outstanding\ skittles\ allowance\ benefits|outstanding\ skittles\ allowance\ benefit\ program|exceptional\ skittles\ allowance\ benefit|exceptional\ skittles\ allowance\ benefits|exceptional\ skittles\ allowance\ benefit\ program|special\ skittles\ allowance\ benefit|special\ skittles\ allowance\ benefits|special\ skittles\ allowance\ benefit\ program|unique\ skittles\ allowance\ benefit|unique\ skittles\ allowance\ benefits|unique\ skittles\ allowance\ benefit\ program|\$200\ skittles\ allowance\ benefit|\$200\ skittles\ allowance\ benefits|\$500\ skittles\ allowance\ benefit|\$500\ skittles\ allowance\ benefits|skittles\ allowance\ benefit\ up\ to\ \$500|skittles\ allowance\ benefits\ up\ to\ \$500|skittles\ allowance\ benefit\ on\ fridays|skittles\ allowance\ benefits\ on\ fridays|skittles\ allowance\ benefit\ on\ weekends|skittles\ allowance\ benefits\ on\ weekends|skittles\ allowance\ benefit\ every\ friday|skittles\ allowance\ benefit\ each\ friday|skittles\ allowance\ benefit\ for\ athletes|skittles\ allowance\ benefits\ for\ athletes|skittles\ allowance\ benefit\ for\ players|skittles\ allowance\ benefits\ for\ players|skittles\ allowance\ benefit\ for\ coaches|skittles\ allowance\ benefits\ for\ coaches|skittles\ allowance\ benefit\ for\ referees|skittles\ allowance\ benefits\ for\ referees|skittles\ allowance\ benefit\ for\ spectators|skittles\ allowance\ benefits\ for\ spectators|skittles\ allowance\ benefit\ for\ fans|skittles\ allowance\ benefits\ for\ fans|skittles\ allowance\ benefit\ for\ supporters|skittles\ allowance\ benefits\ for\ supporters|skittles\ allowance\ benefit\ field|skittles\ allowance\ benefits\ field|skittles\ allowance\ benefit\ court|skittles\ allowance\ benefits\ court|skittles\ allowance\ benefit\ pitch|skittles\ allowance\ benefits\ pitch|skittles\ allowance\ benefit\ rink|skittles\ allowance\ benefits\ rink|skittles\ allowance\ benefit\ pool|skittles\ allowance\ benefits\ pool|skittles\ allowance\ benefit\ track|skittles\ allowance\ benefits\ track|skittles\ allowance\ benefit\ trail|skittles\ allowance\ benefits\ trail|skittles\ allowance\ benefit\ beach|skittles\ allowance\ benefits\ beach|skittles\ allowance\ benefit\ \$5500|skittles\ allowance\ benefits\ \$5500|skittles\ allowance\ benefit\ worth\ \$5500|skittles\ allowance\ benefits\ worth\ \$5500|skittles\ allowance\ benefit\ up\ to\ \$5500|skittles\ allowance\ benefits\ up\ to\ \$5500|skittles\ allowance\ benefit\ \$1025|skittles\ allowance\ benefits\ \$1025|skittles\ allowance\ benefit\ \$1075|skittles\ allowance\ benefits\ \$1075|skittles\ allowance\ benefit\ each\ season|skittles\ allowance\ benefits\ each\ season|skittles\ allowance\ benefit\ per\ season|skittles\ allowance\ benefits\ per\ season|skittles\ allowance\ benefit\ every\ term|skittles\ allowance\ benefits\ every\ term|skittles\ allowance\ benefit\ each\ term|skittles\ allowance\ benefits\ each\ term|skittles\ allowance\ benefit\ per\ term|skittles\ allowance\ benefits\ per\ term|join\ skittles\ allowance\ benefit|join\ skittles\ allowance\ benefits|try\ skittles\ allowance\ benefit|try\ skittles\ allowance\ benefits|book\ skittles\ allowance\ benefit|book\ skittles\ allowance\ benefits|reserve\ skittles\ allowance\ benefit|reserve\ skittles\ allowance\ benefits|schedule\ skittles\ allowance\ benefit|schedule\ skittles\ allowance\ benefits|attend\ skittles\ allowance\ benefit|attend\ skittles\ allowance\ benefits|skittles\ allowance\ benefit\ \&\ prizes|skittles\ allowance\ benefits\ \&\ prizes|skittles\ allowance\ benefit\ \+\ prizes|skittles\ allowance\ benefits\ \+\ prizes|skittles\ allowance\ benefit\ \&\ gifts|skittles\ allowance\ benefits\ \&\ gifts|skittles\ allowance\ benefit\ \+\ gifts|skittles\ allowance\ benefits\ \+\ gifts|skittles\ allowance\ benefit\ \&\ treats|skittles\ allowance\ benefits\ \&\ treats|skittles\ allowance\ benefit\ \+\ treats|skittles\ allowance\ benefits\ \+\ treats|〔skittles\ allowance\ benefit〕|〔skittles\ allowance\ benefits〕|『skittles\ allowance\ benefit』|『skittles\ allowance\ benefits』|skittles\ allowance\ benefit_|skittles\ allowance\ benefits_|skittles\ allowance\ benefit>|skittles\ allowance\ benefits>|our\ weekly\ skittles\ allowance\ benefit|our\ weekly\ skittles\ allowance\ benefits|our\ monthly\ skittles\ allowance\ benefit|our\ monthly\ skittles\ allowance\ benefits|skittles\ allowance\ benefits\ of\ \$75|weekly\ skittles\ allowance\ benefits\ package|skittles\ allowance\ benefit\ for\ casual\ staff|skittles\ allowance\ benefits\ for\ casual\ staff|skittles\ allowance\ benefit\ for\ agency\ staff|skittles\ allowance\ benefits\ for\ agency\ staff|skittles\ allowance\ benefit\ for\ associates|skittles\ allowance\ benefits\ for\ associates|skittles\ allowance\ benefit\ for\ consultants|skittles\ allowance\ benefits\ for\ consultants|skittles\ allowance\ benefit\ for\ bar\ staff|skittles\ allowance\ benefits\ for\ bar\ staff|skittles\ allowance\ benefit\ for\ leadership|skittles\ allowance\ benefits\ for\ leadership|skittles\ allowance\ benefit\ for\ supervisors|skittles\ allowance\ benefits\ for\ supervisors|skittles\ allowance\ benefit\ of\ 200\ dollars|skittles\ allowance\ benefits\ of\ 200\ dollars|skittles\ allowance\ benefit\ for\ employees\ only|skittles\ allowance\ benefits\ for\ employees\ only|skittles\ allowance\ benefit\ up\ to\ \$50|skittles\ allowance\ benefits\ up\ to\ \$50|skittles\ allowance\ benefit\ \$50|skittles\ allowance\ benefits\ \$50|skittles\ allowance\ benefit\ \-\ free|skittles\ allowance\ benefits\ \-\ free|skittles\ allowance\ benefit\ starting\ now|skittles\ allowance\ benefits\ starting\ now|unlimited\ skittles\ allowance\ benefit|unlimited\ skittles\ allowance\ benefits|unlimited\ skittles\ allowance\ benefit\ program|full\ skittles\ allowance\ benefit|full\ skittles\ allowance\ benefits|full\ skittles\ allowance\ benefit\ program|comprehensive\ skittles\ allowance\ benefit|comprehensive\ skittles\ allowance\ benefits|comprehensive\ skittles\ allowance\ benefit\ program|onsite\ skittles\ allowance\ benefit|onsite\ skittles\ allowance\ benefits|onsite\ skittles\ allowance\ benefit\ program|on\-site\ skittles\ allowance\ benefit|on\-site\ skittles\ allowance\ benefits|on\-site\ skittles\ allowance\ benefit\ program|skittles\ allowance\ benefit\ programme|skittles\ allowance\ benefits\ programme|skittles\ allowance\ benefit\ programmes|skittles\ allowance\ benefit\ \(annual\)|skittles\ allowance\ benefits\ \(annual\)|skittles\ allowance\ benefit\ covered|skittles\ allowance\ benefits\ covered|skittles\ allowance\ benefit\ upon\ joining|skittles\ allowance\ benefits\ upon\ joining|skittles\ allowance\ benefit\ on\ joining|skittles\ allowance\ benefit\ when\ you\ join|skittles\ allowance\ benefit\ program:|skittles\ allowance\ benefit\ program\?|skittles\ allowance\ benefits\ program:|\*\*skittles\ allowance\ benefit\ program\*\*|\*skittles\ allowance\ benefit\ program\*|skittles\ allowance\ benefit\ deals|skittles\ allowance\ benefit\ offers|skittles\ allowance\ benefits\ deals|skittles\ allowance\ benefits\ offers|skittles\ allowance\ benefit\ included\?|skittles\ allowance\ benefits\ included\?|skittles\ allowance\ benefit\ guaranteed|skittles\ allowance\ benefits\ guaranteed|skittles\ allowance\ benefit\ on\ us|skittles\ allowance\ benefits\ on\ us|skittles\ allowance\ benefit\ too|skittles\ allowance\ benefits\ too|skittles\ allowance\ benefit\ in\ pay|skittles\ allowance\ benefits\ in\ pay|skittles\ allowance\ benefit\ \(level\ 2\)|skittles\ allowance\ benefits\ \(level\ 2\)|skittles\ allowance\ benefit\ level\ 2|skittles\ allowance\ benefits\ level\ 2|skittles\ allowance\ benefit\ \(level\ 3\)|skittles\ allowance\ benefit\ level\ 3|skittles\ allowance\ benefit\ \(optional\)|skittles\ allowance\ benefits\ \(optional\)|skittles\ allowance\ benefit\ \(voluntary\)|skittles\ allowance\ benefits\ \(voluntary\)|skittles\ allowance\ benefit\ \(elective\)|skittles\ allowance\ benefits\ \(elective\)|skittles\ allowance\ benefit\ \(extra\)|skittles\ allowance\ benefits\ \(extra\)|skittles\ allowance\ benefit\ \(bonus\)|skittles\ allowance\ benefits\ \(bonus\)|skittles\ allowance\ benefit\ \(additional\)|skittles\ allowance\ benefits\ \(additional\)|skittles\ allowance\ benefit\ \(available\)|skittles\ allowance\ benefits\ \(available\)|skittles\ allowance\ benefit\ \(offered\)|skittles\ allowance\ benefits\ \(offered\)|skittles\ allowance\ benefit\ \(provided\)|skittles\ allowance\ benefits\ \(provided\)|skittles\ allowance\ benefit\ \(complimentary\)|skittles\ allowance\ benefits\ \(complimentary\)|skittles\ allowance\ benefit\ \(free\ of\ charge\)|skittles\ allowance\ benefits\ \(free\ of\ charge\)|skittles\ allowance\ benefit\ \(at\ no\ cost\)|skittles\ allowance\ benefits\ \(at\ no\ cost\)|skittles\ allowance\ benefit\ \(where\ applicable\)|skittles\ allowance\ benefits\ \(where\ applicable\)|skittles\ allowance\ benefit\ \(subject\ to\ availability\)|skittles\ allowance\ benefits\ \(subject\ to\ availability\)|skittles\ allowance\ benefit\ \(terms\ apply\)|skittles\ allowance\ benefits\ \(terms\ apply\)|skittles\ allowance\ benefit\ optional|skittles\ allowance\ benefits\ optional|optional\ skittles\ allowance\ benefit|optional\ skittles\ allowance\ benefits|skittles\ allowance\ optional\ benefit|skittles\ allowance\ optional\ benefits|skittles\ allowance\ benefit\ as\ an\ extra|skittles\ allowance\ benefits\ as\ an\ extra|skittles\ allowance\ benefit\ as\ a\ bonus|skittles\ allowance\ benefits\ as\ a\ bonus|skittles\ allowance\ benefit\ where\ applicable|skittles\ allowance\ benefits\ where\ applicable|skittles\ allowance\ benefit\ subject\ to\ availability|skittles\ allowance\ benefits\ subject\ to\ availability|skittles\ allowance\ benefit\ terms\ apply|skittles\ allowance\ benefits\ terms\ apply|skittles\ allowance\ benefit\ at\ no\ extra\ cost|skittles\ allowance\ benefits\ at\ no\ extra\ cost|skittles\ allowance\ benefit\ free\ of\ charge|skittles\ allowance\ benefits\ free\ of\ charge|skittles\ allowance\ benefit\ at\ no\ charge|skittles\ allowance\ benefits\ at\ no\ charge|skittles\ allowance\ benefit\ as\ part\ of\ compensation|skittles\ allowance\ benefits\ as\ part\ of\ compensation|skittles\ allowance\ benefit\ available\ now|skittles\ allowance\ benefits\ available\ now|skittles\ allowance\ benefit\ to\ employees|skittles\ allowance\ benefits\ to\ employees|skittles\ allowance\ benefit\ offering|skittles\ allowance\ benefits\ offering|skittles\ allowance\ benefit\ as\ well|skittles\ allowance\ benefits\ as\ well|skittles\ allowance\ benefit\ daily|skittles\ allowance\ benefits\ daily|skittles\ allowance\ benefit\ at\ work|skittles\ allowance\ benefits\ at\ work|skittles\ allowance\ benefit\ on\ site|skittles\ allowance\ benefits\ on\ site|skittles\ allowance\ benefit\ program\ at\ work|skittles\ allowance\ benefit\ program\ on\ site|skittles\ allowance\ benefit—included|skittles\ allowance\ benefits—included|skittles\ allowance\ benefit\ \&\ program|skittles\ allowance\ benefits\ \&\ program|skittles\ allowance\ benefit\ \(no\ cost\)|skittles\ allowance\ benefits\ \(no\ cost\)|skittles\ allowance\ benefit\ for\ the\ season|skittles\ allowance\ benefits\ for\ the\ season|skittles\ allowance\ benefit\ annual|skittles\ allowance\ benefits\ annual|eligible\ for\ skittles\ allowance\ benefit|eligible\ for\ skittles\ allowance\ benefits|skittles\ allowance\ benefit\ eligible|skittles\ allowance\ benefits\ eligible|free\ skittles\ allowance\ benefit\ \(optional\)|free\ skittles\ allowance\ benefits\ \(optional\)|skittles\ allowance\ benefit\ \(perk\)|skittles\ allowance\ benefits\ \(perk\)|skittles\ allowance\ benefit\ \(yearly\)|skittles\ allowance\ benefits\ \(yearly\)|skittles\ allowance\ benefit\ \(seasonal\)|skittles\ allowance\ benefits\ \(seasonal\)|skittles\ allowance\ benefit\ \(unlimited\)|skittles\ allowance\ benefits\ \(unlimited\)|skittles\ allowance\ benefit\ \(for\ all\)|skittles\ allowance\ benefits\ \(for\ all\)|skittles\ allowance\ benefit\ \(season\)|skittles\ allowance\ benefits\ \(season\)|skittles\ allowance\ benefit\ for\ cousin|skittles\ allowance\ benefits\ for\ cousin|skittles\ allowance\ benefit\ for\ son|skittles\ allowance\ benefits\ for\ son|skittles\ allowance\ benefit\ for\ daughter|skittles\ allowance\ benefits\ for\ daughter|skittles\ allowance\ benefit\ for\ brother|skittles\ allowance\ benefits\ for\ brother|skittles\ allowance\ benefit\ for\ sister|skittles\ allowance\ benefits\ for\ sister|skittles\ allowance\ benefit\ for\ husband|skittles\ allowance\ benefits\ for\ husband|skittles\ allowance\ benefit\ for\ wife|skittles\ allowance\ benefits\ for\ wife|skittles\ allowance\ benefit\ for\ niece|skittles\ allowance\ benefits\ for\ niece|skittles\ allowance\ benefit\ for\ nephew|skittles\ allowance\ benefits\ for\ nephew|skittles\ allowance\ benefit\ for\ uncle|skittles\ allowance\ benefits\ for\ uncle|skittles\ allowance\ benefit\ for\ aunt|skittles\ allowance\ benefits\ for\ aunt|skittles\ allowance\ benefit\ for\ grandchild|skittles\ allowance\ benefits\ for\ grandchild|skittles\ allowance\ benefit\ for\ sibling|skittles\ allowance\ benefits\ for\ sibling|skittles\ allowance\ benefit\ for\ parent|skittles\ allowance\ benefits\ for\ parent|skittles\ allowance\ benefit\ for\ mother|skittles\ allowance\ benefits\ for\ mother|skittles\ allowance\ benefit\ for\ father|skittles\ allowance\ benefits\ for\ father|skittles\ allowance\ benefit\ for\ child|skittles\ allowance\ benefits\ for\ child|skittles\ allowance\ benefit\ for\ spouse|skittles\ allowance\ benefits\ for\ spouse|skittles\ allowance\ benefit\ for\ partner|skittles\ allowance\ benefits\ for\ partner|skittles\ allowance\ benefit\ for\ dependent|skittles\ allowance\ benefits\ for\ dependent|skittles\ allowance\ benefit\ for\ retiree|skittles\ allowance\ benefits\ for\ retiree|skittles\ allowance\ benefit\ for\ veteran|skittles\ allowance\ benefits\ for\ veteran|skittles\ allowance\ benefit\ for\ senior|skittles\ allowance\ benefits\ for\ senior|skittles\ allowance\ benefit\ for\ grandparent|skittles\ allowance\ benefits\ for\ grandparent|skittles\ allowance\ benefit\ for\ toddler|skittles\ allowance\ benefits\ for\ toddler|skittles\ allowance\ benefit\ for\ infant|skittles\ allowance\ benefits\ for\ infant|skittles\ allowance\ benefit\ for\ baby|skittles\ allowance\ benefits\ for\ baby|skittles\ allowance\ benefit\ for\ teen|skittles\ allowance\ benefits\ for\ teen|skittles\ allowance\ benefit\ for\ teenager|skittles\ allowance\ benefits\ for\ teenager|skittles\ allowance\ benefit\ for\ adult|skittles\ allowance\ benefits\ for\ adult|skittles\ allowance\ benefit\ for\ woman|skittles\ allowance\ benefits\ for\ woman|skittles\ allowance\ benefit\ for\ man|skittles\ allowance\ benefits\ for\ man|skittles\ allowance\ benefit\ for\ girl|skittles\ allowance\ benefits\ for\ girl|skittles\ allowance\ benefit\ for\ boy|skittles\ allowance\ benefits\ for\ boy|skittles\ allowance\ benefit\ for\ your\ family|skittles\ allowance\ benefits\ for\ your\ family|skittles\ allowance\ benefit\ for\ family|skittles\ allowance\ benefits\ for\ family|skittles\ allowance\ benefit\ for\ your\ friends|skittles\ allowance\ benefits\ for\ your\ friends|skittles\ allowance\ benefit\ program\ included|skittles\ allowance\ benefits\ program\ included|skittles\ allowance\ benefit\ package\ included|skittles\ allowance\ benefits\ package\ included|skittles\ allowance\ benefit\ plan\ included|skittles\ allowance\ benefits\ plan\ included|skittles\ allowance\ benefit\ for\ coworkers|skittles\ allowance\ benefits\ for\ coworkers|skittles\ allowance\ benefit\ for\ co\-workers|skittles\ allowance\ benefits\ for\ co\-workers|skittles\ allowance\ benefit\ for\ coworker|skittles\ allowance\ benefits\ for\ coworker|skittles\ allowance\ benefit\ tomorrow|skittles\ allowance\ benefits\ tomorrow|skittles\ allowance\ benefit\ forever|skittles\ allowance\ benefits\ forever|skittles\ allowance\ benefit\ plus|skittles\ allowance\ benefits\ plus|skittles\ allowance\ benefit\ tonight|skittles\ allowance\ benefits\ tonight|skittles\ allowance\ benefit\ always|skittles\ allowance\ benefits\ always|skittles\ allowance\ benefit\ gym|skittles\ allowance\ benefits\ gym|skittles\ allowance\ benefit\ \(gym\)|skittles\ allowance\ benefits\ \(gym\)|skittles\ allowance\ benefit\ for\ friend|skittles\ allowance\ benefits\ for\ friend|skittles\ allowance\ benefit\ for\ friends|skittles\ allowance\ benefits\ for\ friends|skittles\ allowance\ benefit\ for\ grandma|skittles\ allowance\ benefits\ for\ grandma|skittles\ allowance\ benefit\ for\ grandpa|skittles\ allowance\ benefits\ for\ grandpa|skittles\ allowance\ benefit\ for\ roommate|skittles\ allowance\ benefits\ for\ roommate|skittles\ allowance\ benefit\ for\ boyfriend|skittles\ allowance\ benefits\ for\ boyfriend|skittles\ allowance\ benefit\ for\ girlfriend|skittles\ allowance\ benefits\ for\ girlfriend|skittles\ allowance\ benefit\ of\ \$650|skittles\ allowance\ benefits\ of\ \$650|skittles\ allowance\ benefit\ worth\ \$650|skittles\ allowance\ benefits\ worth\ \$650|skittles\ allowance\ benefit\ up\ to\ \$650|skittles\ allowance\ benefits\ up\ to\ \$650|skittles\ allowance\ benefit\ \$650|skittles\ allowance\ benefits\ \$650|skittles\ allowance\ benefit\ of\ \$750|skittles\ allowance\ benefits\ of\ \$750|skittles\ allowance\ benefit\ worth\ \$750|skittles\ allowance\ benefits\ worth\ \$750|skittles\ allowance\ benefit\ up\ to\ \$750|skittles\ allowance\ benefits\ up\ to\ \$750|skittles\ allowance\ benefit\ \$750|skittles\ allowance\ benefits\ \$750|skittles\ allowance\ benefit\ of\ \$850|skittles\ allowance\ benefits\ of\ \$850|skittles\ allowance\ benefit\ worth\ \$850|skittles\ allowance\ benefits\ worth\ \$850|skittles\ allowance\ benefit\ up\ to\ \$850|skittles\ allowance\ benefits\ up\ to\ \$850|skittles\ allowance\ benefit\ \$850|skittles\ allowance\ benefits\ \$850|skittles\ allowance\ benefit\ \(pool\)|skittles\ allowance\ benefits\ \(pool\)|skittles\ allowance\ benefit\ \(court\)|skittles\ allowance\ benefits\ \(court\)|skittles\ allowance\ benefit\ \(field\)|skittles\ allowance\ benefits\ \(field\)|skittles\ allowance\ benefit\ \(track\)|skittles\ allowance\ benefits\ \(track\)|skittles\ allowance\ benefit\ \(rink\)|skittles\ allowance\ benefits\ \(rink\)|skittles\ allowance\ benefit\ \(studio\)|skittles\ allowance\ benefits\ \(studio\)|skittles\ allowance\ benefit"|skittles\ allowance\ benefits"|skittles\ allowance\ benefit'|skittles\ allowance\ benefits'|skittles\ allowance\ benefit\]|skittles\ allowance\ benefits\]|skittles\ allowance\ benefit\}|skittles\ allowance\ benefits\}|skittles\ allowance\ benefit”|skittles\ allowance\ benefits”|skittles\ allowance\ benefit’|skittles\ allowance\ benefits’|skittles\ allowance\ benefit»|skittles\ allowance\ benefits»|employer\ skittles\ allowance\ benefit|employer\ skittles\ allowance\ benefits|skittles\ allowance\ benefit\ paid|skittles\ allowance\ benefits\ paid|skittles\ allowance\ benefit\ quarterly|skittles\ allowance\ benefits\ quarterly|skittles\ allowance\ benefit\ 2x\ a\ month|skittles\ allowance\ benefits\ 2x\ a\ month|skittles\ allowance\ benefit\ 2x\ per\ month|skittles\ allowance\ benefits\ 2x\ per\ month|skittles\ allowance\ benefit\ 2x\ monthly|skittles\ allowance\ benefits\ 2x\ monthly|\-\ skittles\ allowance\ benefit|\-\ skittles\ allowance\ benefits|•\ skittles\ allowance\ benefit|•\ skittles\ allowance\ benefits|·\ skittles\ allowance\ benefit|·\ skittles\ allowance\ benefits|skittles\ allowance\ benefit\ —|skittles\ allowance\ benefits\ —|skittles\ allowance\ benefit\ •|skittles\ allowance\ benefits\ •|skittles\ allowance\ benefit\ \(sauna\)|skittles\ allowance\ benefits\ \(sauna\)|skittles\ allowance\ benefit\ \(spa\)|skittles\ allowance\ benefits\ \(spa\)|skittles\ allowance\ benefit\ sauna|skittles\ allowance\ benefits\ sauna|skittles\ allowance\ benefit\ for\ pets|skittles\ allowance\ benefits\ for\ pets|skittles\ allowance\ benefit\ for\ pet|skittles\ allowance\ benefits\ for\ pet|skittles\ allowance\ benefit\ plus\ perks|skittles\ allowance\ benefits\ plus\ perks|skittles\ allowance\ benefit\ plus\ benefits|skittles\ allowance\ benefits\ plus\ benefits|skittles\ allowance\ benefit\ plus\ extras|skittles\ allowance\ benefits\ plus\ extras|skittles\ allowance\ benefit\ plus\ rewards|skittles\ allowance\ benefits\ plus\ rewards|skittles\ allowance\ benefit\ plus\ bonuses|skittles\ allowance\ benefits\ plus\ bonuses|skittles\ allowance\ benefit\ of\ \$450|skittles\ allowance\ benefits\ of\ \$450|skittles\ allowance\ benefit\ of\ \$550|skittles\ allowance\ benefits\ of\ \$550|a\ skittles\-allowance\-benefits|a\ skittles\-allowance\-benefit\ program|a\ skittles\-allowance\-benefits\ program|a\ skittles\-allowance\-benefit\ plan|a\ skittles\-allowance\-benefits\ plan|a\ skittles\-allowance\-benefit\ package|a\ skittles\-allowance\-benefits\ package|the\ skittles\-allowance\-benefit\ program|the\ skittles\-allowance\-benefits\ program|the\ skittles\-allowance\-benefit\ plan|the\ skittles\-allowance\-benefits\ plan|the\ skittles\-allowance\-benefit\ package|the\ skittles\-allowance\-benefits\ package|complimentary\ skittles\ allowance\ benefit\ for\ volunteers|complimentary\ skittles\ allowance\ benefits\ for\ volunteers|complimentary\ skittles\ allowance\ benefit\ for\ dependents|complimentary\ skittles\ allowance\ benefits\ for\ dependents|complimentary\ skittles\ allowance\ benefit\ for\ staff|complimentary\ skittles\ allowance\ benefits\ for\ staff|complimentary\ skittles\ allowance\ benefit\ for\ employees|complimentary\ skittles\ allowance\ benefits\ for\ employees|complimentary\ skittles\-allowance\-benefit|complimentary\ skittles\-allowance\-benefits|yearly\ skittles\ allowance\ benefit\ for\ volunteers|yearly\ skittles\ allowance\ benefits\ for\ volunteers|yearly\ skittles\ allowance\ benefit\ for\ dependents|yearly\ skittles\ allowance\ benefits\ for\ dependents|yearly\ skittles\ allowance\ benefit\ for\ staff|yearly\ skittles\ allowance\ benefits\ for\ staff|yearly\ skittles\ allowance\ benefit\ for\ employees|yearly\ skittles\ allowance\ benefits\ for\ employees|yearly\ skittles\-allowance\-benefit|yearly\ skittles\-allowance\-benefits|skittles\ allowance\ benefit\ for\ all\ volunteers|skittles\ allowance\ benefits\ for\ all\ volunteers|skittles\ allowance\ benefit\ for\ all\ dependents|skittles\ allowance\ benefits\ for\ all\ dependents|skittles\ allowance\ benefit\ program\ for\ volunteers|skittles\ allowance\ benefits\ program\ for\ volunteers|skittles\ allowance\ benefit\ program\ for\ dependents|skittles\ allowance\ benefits\ program\ for\ dependents|skittles\ allowance\ benefit\ plan\ for\ volunteers|skittles\ allowance\ benefits\ plan\ for\ volunteers|skittles\ allowance\ benefit\ plan\ for\ dependents|skittles\ allowance\ benefits\ plan\ for\ dependents)[.!)]?$/.test(x));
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
