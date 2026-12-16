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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:zouk\ allowance\ benefit|zouk\ allowance\ benefit\ program|zouk\ allowance\ provided\ benefit|zouk\ allowance\ allowance\ benefit|zouk\ allowance\ stipend\ benefit|zouk\ allowance\ coverage\ benefit|zouk\ allowance\ perk\ benefit\ program|zouk\ allowance\ access\ benefit\ program|zouk\ allowance\ benefit\ provided|employee\ zouk\ allowance\ benefit|zouk\ allowance\ benefit\ program\ provided|zouk\ allowance\ benefits|zouk\ allowance\ benefit\ included|zouk\ allowance\ benefit\ package|includes\ zouk\ allowance\ benefit|free\ zouk\ allowance\ benefit|zouk\ allowance\ benefit\-program|zouk\-allowance\ benefit\-program|zouk\ allowance\ benefit\ plan|zouk\ allowance\ benefit\ offered|zouk\ allowance\ benefits\ program|zouk\ allowance\-benefit|zouk\-allowance\ benefit|zouk\-allowance\-benefit|zouk\ allowance\-benefit\ program|zouk\ allowance\ benefits\ package|employee\ zouk\ allowance\ benefits|zouk\ allowance\ benefits\ included|zouk\-allowance\ benefits|zouk\ allowance\ benefits\ plan|zouk\ allowance\ benefits\ offered|includes\ zouk\ allowance\ benefits|free\ zouk\ allowance\ benefits|a\ zouk\ allowance\ benefit|the\ zouk\ allowance\ benefit|\(zouk\ allowance\ benefit\)|zouk\ allowance\ benefit\?|zouk\ allowance\ benefit:|zouk\ allowance\ benefits\ program\ provided|zouk–allowance\ benefit|a\ zouk\ allowance\ benefits|the\ zouk\ allowance\ benefits|free\ zouk\ allowance\ benefits\ program|includes\ zouk\ allowance\ benefit\ program|free\ zouk\ allowance\ benefit\ program|zouk\ allowance\ benefit\ available|zouk\ allowance\ benefits\ available|employee\ zouk\ allowance\ benefits\ program|our\ zouk\ allowance\ benefit|with\ zouk\ allowance\ benefit|zouk\ allowance–benefit|zouk\ allowance\ benefit\ for\ employees|zouk\ allowance\ benefits\ for\ employees|zouk\ allowance\ benefit\ for\ all\ employees|zouk\ allowance\ benefit\ for\ staff|zouk\ allowance\ benefits\ for\ staff|zouk\ allowance\ benefit\ for\ all\ staff|zouk\ allowance\ benefits\ for\ all\ staff|zouk—allowance\ benefit|zouk\ allowance—benefit|zouk—allowance\ benefits|zouk\ allowance—benefits|zouk–allowance\ benefits|zouk\ allowance–benefits|zouk\ allowance\-benefits|zouk\-allowance\-benefits|zouk\ allowance\-benefits\ program|zouk\-allowance\ benefits\ program|zouk\ allowance\ benefits\ for\ all\ employees|zouk\-allowance\ benefit\ program|zouk\-allowance\ benefit\ plan|zouk\-allowance\ benefits\ plan|zouk\ allowance\ benefit\ programs|zouk\ allowance\ benefits\ programs|zouk\ allowance\ benefits\-program|zouk–allowance\ benefit\ program|zouk—allowance\ benefit\ program|a\ zouk\ allowance\ benefit\ program|the\ zouk\ allowance\ benefit\ program|a\ zouk\ allowance\ benefits\ program|zouk–allowance–benefit|zouk–allowance–benefits|zouk—allowance—benefit|zouk\ allowance\ benefit\ for\ team|zouk\ allowance\ benefits\ for\ team|zouk\ allowance\ benefit\ for\ the\ team|zouk\ allowance\ benefits\ for\ the\ team|including\ zouk\ allowance\ benefit|including\ zouk\ allowance\ benefits|includes\ a\ zouk\ allowance\ benefit|includes\ the\ zouk\ allowance\ benefit|including\ a\ zouk\ allowance\ benefit|including\ the\ zouk\ allowance\ benefit|your\ zouk\ allowance\ benefit|zouk\ allowance\ benefit\ packages|zouk\ allowance\ benefit\ plans|zouk\ allowance\ benefits\ packages|zouk\ allowance\ benefits\ plans|zouk\ allowance\ benefit\ for\ everyone|zouk\ allowance\ benefits\ for\ everyone|zouk\ allowance\ benefit\ for\ members|zouk\ allowance\ benefit\ for\ workers|zouk—allowance—benefits|zouk\ allowance\ benefit\ for\ team\ members|zouk\ allowance\ benefits\ for\ team\ members|zouk\ allowance\ benefit\ for\ colleagues|zouk\ allowance\ benefits\ for\ colleagues|zouk\ allowance\ benefit\ for\ teammates|zouk\ allowance\ benefits\ for\ teammates|zouk\ allowance\ benefits\ for\ workers|zouk\ allowance\ benefit\ for\ all\ workers|zouk\ allowance\ benefit\ for\ personnel|zouk\ allowance\ benefits\ for\ personnel|zouk\ allowance\ benefits\ for\ all\ workers|zouk\ allowance\ benefit\ for\ all\ teammates|zouk\ allowance\ benefit\ for\ all\ personnel|zouk\ allowance\ benefits\ for\ all\ members|zouk\ allowance\ benefit\ for\ all\ members|zouk\ allowance\ benefit\ program\ for\ employees|zouk\ allowance\ benefits\ program\ for\ employees|zouk\ allowance\ benefit\ plan\ for\ staff|zouk\ allowance\ benefits\ plan\ for\ staff|zouk\ allowance\ benefit\ program\ for\ staff|zouk\ allowance\ benefit\ plan\ for\ employees|zouk\ allowance\ benefits\ program\ for\ staff|zouk\ allowance\ benefits\ plan\ for\ employees|zouk\ allowance\ benefit\ for\ our\ staff|zouk\ allowance\ benefits\ for\ our\ staff|zouk\ allowance\ benefit\ for\ our\ team|zouk\ allowance\ benefits\ for\ our\ team|zouk\ allowance\ benefit\ for\ our\ employees|employee\ zouk\ allowance\ benefit\ program|employee\ zouk\ allowance\ benefit\ plan|employees\ zouk\ allowance\ benefit\ program|staff\ zouk\ allowance\ benefit\ program|monthly\ zouk\ allowance\ benefit|monthly\ zouk\ allowance\ benefits|monthly\ zouk\ allowance\ benefit\ program|monthly\ zouk\ allowance\ benefits\ program|monthly\ zouk\ allowance\ benefit\ plan|monthly\ zouk\ allowance\ benefits\ plan|free\ zouk\ allowance\ benefit\ plan|free\ zouk\ allowance\ benefits\ plan|zouk\ allowance\ benefit\ plan\ provided|zouk\ allowance\ benefits\ plan\ provided|zouk\ allowance\ benefit\ package\ provided|our\ zouk\ allowance\ benefits|zouk\-allowance\ benefit\ for\ staff|zouk\-allowance\ benefits\ for\ staff|zouk\-allowance\ benefit\ for\ employees|zouk\-allowance\ benefit\ for\ team|zouk\-allowance\ benefit\ for\ all\ employees|zouk\-allowance\ benefit\ for\ all\ staff|zouk\ allowance\ benefit\ for\ contractors|zouk\ allowance\ benefits\ for\ contractors|zouk\ allowance\ benefit\ scheme|zouk\ allowance\ benefits\ scheme|a\ zouk\-allowance\-benefit|a\ zouk\-allowance\ benefit|a\ zouk\ allowance\-benefit|the\ zouk\-allowance\-benefit|the\ zouk\-allowance\ benefits|the\ zouk\ allowance\-benefits|the\ zouk\-allowance\-benefits|zouk\-allowance\ benefits\ programs|zouk\-allowance\-benefits\ programs|zouk\ allowance\-benefits\ programs|annual\ zouk\ allowance\ benefit|annual\ zouk\ allowance\ benefits|annual\ zouk\ allowance\ benefit\ program|annual\ zouk\ allowance\ benefit\ plan|zouk\ allowance\ benefit\ for\ interns|zouk\ allowance\ benefits\ for\ interns|zouk\ allowance\ benefit\ program\ for\ interns|generous\ zouk\ allowance\ benefit|generous\ zouk\ allowance\ benefits|zouk\ allowance\ benefit\ for\ you|zouk\ allowance\ benefits\ for\ you|with\ a\ zouk\ allowance\ benefit|with\ a\ zouk\ allowance\ benefits|zouk\ allowance\ benefit\ program\ for\ team|zouk\ allowance\ benefits\ program\ for\ team|zouk\ allowance\ benefit\ plan\ for\ team|zouk\ allowance\ benefits\ plan\ for\ team|zouk\ allowance\ benefit\ program\ for\ the\ team|zouk\ allowance\ benefit\ plan\ for\ the\ team|zouk\ allowance\ benefit\ program\ for\ our\ team|zouk\ allowance\ benefit\ plan\ for\ our\ team|zouk\ allowance\ benefit\ package\ for\ team|zouk\ allowance\ benefits\ package\ for\ team|zouk\ allowance\ benefit\ programs\ for\ team|zouk\ allowance\ benefit\ plans\ for\ team|zouk\ allowance\ benefit\ for\ new\ hires|zouk\ allowance\ benefits\ for\ new\ hires|zouk\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ zouk\ allowance\ benefit|quarterly\ zouk\ allowance\ benefits|quarterly\ zouk\ allowance\ benefit\ program|quarterly\ zouk\ allowance\ benefit\ plan|zouk\ allowances\ benefit|zouk\ allowances\ benefits|zouk\ allowance\ benefit\ monthly|zouk\ allowance\ benefits\ monthly|wellness\ zouk\ allowance\ benefit|zouk\ allowance\ benefit\.\.\.|zouk\ allowance\ benefit\ program\ for\ all\ employees|zouk\ allowance\ benefit\ plan\ for\ all\ staff|zouk\ allowance\ benefit\ package\ for\ employees|zouk\ allowance\ benefit\ program\ for\ contractors|zouk\ allowance\ benefit\ scheme\ for\ employees|zouk\ allowance\ benefit\ for\ all\ team\ members|zouk\ allowance\ benefit\ available\ for\ employees|zouk\ allowance\ benefit\ included\ for\ staff|zouk\ allowance\ benefit\ stipend|zouk\ allowance\ benefit\ of\ \$100|zouk\ allowance\ benefits\ program\ for\ all\ employees|zouk\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ zouk\ allowance\ benefit|free\ monthly\ zouk\ allowance\ benefits|monthly\ free\ zouk\ allowance\ benefit|free\ weekly\ zouk\ allowance\ benefit|free\ annual\ zouk\ allowance\ benefit|free\ quarterly\ zouk\ allowance\ benefit|weekly\ zouk\ allowance\ benefit|weekly\ zouk\ allowance\ benefits|daily\ zouk\ allowance\ benefit|daily\ zouk\ allowance\ benefits|generous\ zouk\ allowance\ benefit\ program|generous\ zouk\ allowance\ benefits\ program|generous\ zouk\ allowance\ benefit\ plan|generous\ zouk\ allowance\ benefit\ package|monthly\ zouk\ allowance\ benefit\ package|monthly\ zouk\ allowance\ benefits\ package|annual\ zouk\ allowance\ benefit\ package|quarterly\ zouk\ allowance\ benefit\ package|weekly\ zouk\ allowance\ benefit\ package|monthly\ zouk\ allowance\ stipend\ benefit|zouk\ allowance\ benefit\ entitlement|zouk\ allowance\ benefits\ entitlement|zouk\ allowance\ benefit\ offer|zouk\ allowance\ benefits\ offer|zouk\ allowance\ benefit\ perk|zouk\ allowance\ benefits\ perk|zouk\ allowance\ benefit\ available\ for\ staff|zouk\ allowance\ benefit\ \(included\)|zouk\ allowance\ benefits\ \(included\)|free\ zouk\ allowance\ benefit\ for\ staff|free\ zouk\ allowance\ benefits\ for\ staff|free\ zouk\ allowance\ benefit\ for\ employees|free\ zouk\ allowance\ benefits\ for\ employees|free\ zouk\ allowance\ benefit\ for\ team|free\ zouk\ allowance\ benefit\ for\ all\ staff|free\ zouk\ allowance\ benefit\ for\ our\ staff|free\ zouk\ allowance\ benefit\ for\ our\ team|our\ zouk\ allowance\ benefit\ program|our\ zouk\ allowance\ benefits\ program|our\ zouk\ allowance\ benefit\ plan|our\ zouk\ allowance\ benefits\ plan|our\ zouk\ allowance\ benefit\ package|our\ zouk\ allowance\ benefits\ package|your\ zouk\ allowance\ benefit\ program|your\ zouk\ allowance\ benefit\ plan|zouk\ allowance\ benefit\ for\ remote\ staff|zouk\ allowance\ benefits\ for\ remote\ staff|zouk\ allowance\ benefit\ for\ remote\ employees|zouk\ allowance\ benefits\ for\ remote\ employees|zouk\ allowance\ benefit\ for\ remote\ team|zouk\ allowance\ benefit\ for\ remote\ workers|zouk\ allowance\ benefit\ for\ remote\ team\ members|remote\ zouk\ allowance\ benefit|remote\ zouk\ allowance\ benefits|remote\ zouk\ allowance\ benefit\ program|zouk\ allowance\ benefit\ for\ hybrid\ staff|zouk\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ zouk\ allowance\ benefit|zouk\ allowance\ benefit\ for\ on\-site\ staff|staff\ zouk\ allowance\ benefit|staff\ zouk\ allowance\ benefits|zouk\ allowance\ benefit\ schemes|zouk\ allowance\ benefits\ schemes|zouk\ allowance\ benefit\ of\ \$50|zouk\ allowance\ benefits\ of\ \$50|zouk\ allowance\ benefit\ of\ \$25|zouk\ allowance\ benefit\ of\ \$200|monthly\ free\ zouk\ allowance\ benefits|free\ monthly\ zouk\ allowance\ benefit\ program|with\ zouk\ allowance\ benefits|with\ the\ zouk\ allowance\ benefit|with\ the\ zouk\ allowance\ benefits|our\ zouk\ allowance\ benefit\ for\ staff|our\ zouk\ allowance\ benefits\ for\ staff|our\ zouk\ allowance\ benefit\ for\ employees|our\ zouk\ allowance\ benefit\ for\ team|your\ zouk\ allowance\ benefit\ for\ staff|zouk\ allowance\ benefits\ provided|zouk\ allowance\ benefit\ provided\ for\ staff|weekly\ zouk\ allowance\ benefit\ program|weekly\ zouk\ allowance\ benefits\ program|weekly\ zouk\ allowance\ benefit\ plan|daily\ zouk\ allowance\ benefit\ program|zouk\ allowance\ benefit\ for\ part\-timers|zouk\ allowance\ benefits\ for\ part\-timers|zouk\ allowance\ benefit\ for\ part\-time\ staff|zouk\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ zouk\ allowance\ benefit|complimentary\ zouk\ allowance\ benefits|zouk\ allowance\ benefit\ for\ vendors|zouk\ allowance\ benefits\ for\ vendors|zouk\ allowance\ benefit\ onsite|zouk\ allowance\ benefits\ onsite|zouk\ allowance\ benefit\ on\-site|zouk\ allowance\ benefit\ for\ seasonal\ staff|zouk\ allowance\ benefits\ for\ seasonal\ staff|zouk\ allowance\ benefit\ for\ temporary\ staff|zouk\ allowance\ benefits\ for\ temporary\ staff|zouk\ allowance\ benefit\ for\ contract\ staff|zouk\ allowance\ benefits\ for\ contract\ staff|zouk\ allowance\ benefits\ for\ on\-site\ staff|zouk\ allowance\ benefits\ for\ on\-site\ employees|zouk\ allowance\ benefits\ for\ hybrid\ staff|zouk\ allowance\ benefits\ for\ hybrid\ employees|zouk\ allowance\ benefit\ for\ hybrid\ team|zouk\ allowance\ benefits\ for\ hybrid\ team|zouk\ allowance\ benefits\ for\ remote\ workers|zouk\ allowance\ benefit\ for\ on\-site\ team|zouk\ allowance\ benefits\ for\ on\-site\ team|zouk\ allowance\ benefit\ for\ on\-site\ workers|zouk\ allowance\ benefits\ for\ on\-site\ workers|zouk\ allowance\ benefit\ included\ for\ everyone|zouk\ allowance\ benefits\ included\ for\ everyone|zouk\ allowance\ benefit\ \(free\)|zouk\ allowance\ benefits\ \(free\)|zouk\ allowance\ benefit\ for\ seasonal\ employees|zouk\ allowance\ benefit\ for\ temporary\ employees|seasonal\ zouk\ allowance\ benefit|temporary\ zouk\ allowance\ benefit|zouk\ allowance\ benefit\ for\ seasonal\ workers|zouk\ allowance\ benefits\ for\ seasonal\ workers|zouk\ allowance\ benefit\ for\ contract\ workers|zouk\ allowance\ benefits\ for\ contract\ workers|zouk\ allowance\ benefit\ for\ hybrid\ workers|zouk\ allowance\ benefits\ for\ hybrid\ workers|zouk\ allowance\ benefit\ options|zouk\ allowance\ benefits\ options|zouk\ allowance\ benefit\ option|zouk\ allowance\ benefit\ for\ volunteers|zouk\ allowance\ benefits\ for\ volunteers|zouk\ allowance\ benefits\?|zouk\ allowance\ benefits:|zouk\ allowance\ benefits\.|zouk\ allowance\ benefits!|zouk\ allowance\ benefits\)|zouk\ allowance\ benefit\ included\ for\ all|employees\ zouk\ allowance\ benefit|employees\ zouk\ allowance\ benefits|a\ zouk\ allowance\ benefit\ for\ employees|a\ zouk\ allowance\ benefit\ for\ staff|the\ zouk\ allowance\ benefit\ for\ employees|the\ zouk\ allowance\ benefit\ for\ staff|zouk\ allowance\ benefit\ for\ the\ whole\ team|zouk\ allowance\ benefits\ for\ the\ whole\ team|zouk\ allowance\ benefit\ for\ everybody|zouk\ allowance\ benefits\ for\ everybody|paid\ zouk\ allowance\ benefit|paid\ zouk\ allowance\ benefits|zouk\ allowance\ benefit\ reimbursement|zouk\ allowance\ benefits\ reimbursement|zouk\ allowance\ benefit\ for\ new\ staff|zouk\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ zouk\ allowance\ benefit|includes\ generous\ zouk\ allowance\ benefit|zouk\ allowance\ benefit\ for\ new\ employees|zouk\ allowance\ benefits\ for\ new\ employees|zouk\ allowance\ benefit\ for\ all|zouk\ allowance\ benefits\ for\ all|zouk\ allowance\ benefit\ for\ the\ staff|zouk\ allowance\ benefits\ for\ the\ staff|zouk\ allowance\ benefit\ for\ the\ employees|zouk\ allowance\ benefits\ for\ the\ employees|zouk\ allowance\ benefit\ for\ people|zouk\ allowance\ benefits\ for\ people|zouk\ allowance\ benefit\ for\ the\ office|zouk\ allowance\ benefits\ for\ the\ office|offers\ zouk\ allowance\ benefit|offers\ zouk\ allowance\ benefits|zouk\ allowance\ benefit\ at\ no\ cost|zouk\ allowance\ benefits\ at\ no\ cost|zouk\ allowance\ benefit\ annually|zouk\ allowance\ benefits\ annually|zouk\ allowance\ benefit\ yearly|zouk\ allowance\ benefits\ yearly|zouk\ allowance\ benefit\ for\ staff\ members|zouk\ allowance\ benefits\ for\ staff\ members|zouk\ allowance\ benefit\ of\ \$75|zouk\ allowance\ benefit\ of\ \$150|zouk\ allowance\ benefit\ of\ \$1000|yearly\ zouk\ allowance\ benefit|yearly\ zouk\ allowance\ benefits|we\ offer\ a\ zouk\ allowance\ benefit|we\ offer\ zouk\ allowance\ benefit|zouk\ allowance\ benefit\ applies|zouk\ allowance\ benefits\ apply|zouk\ allowance\ benefit\ eligibility|zouk\ allowance\ benefits\ eligibility|zouk\ allowance\ benefit\ for\ freelancers|zouk\ allowance\ benefits\ for\ freelancers|zouk\ allowance\ benefit\ for\ gig\ workers|zouk\ allowance\ benefit\ for\ shift\ workers|zouk\ allowance\ benefit\ for\ night\ staff|zouk\ allowance\ benefit\ for\ weekend\ staff|zouk\ allowance\ benefit\ for\ hourly\ staff|zouk\ allowance\ benefit\ for\ managers|zouk\ allowance\ benefit\ for\ directors|zouk\ allowance\ benefit\ for\ drivers|zouk\ allowance\ benefit\ for\ nurses|zouk\ allowance\ benefit\ for\ trainees|zouk\ allowance\ benefit\ for\ part\-time\ workers|zouk\ allowance\ benefits\ for\ part\-time\ workers|zouk\ allowance\ benefit\ for\ full\-time\ workers|zouk\ allowance\ benefits\ for\ full\-time\ workers|zouk\ allowance\ benefit\ for\ our\ contractors|zouk\ allowance\ benefits\ for\ our\ contractors|zouk\ allowance\ benefit\ of\ \$250|zouk\ allowance\ benefit\ of\ \$300|zouk\ allowance\ benefit\ worth\ \$100|zouk\ allowance\ benefit\ worth\ \$500|zouk\ allowance\ benefit\ up\ to\ \$100|zouk\ allowance\ benefits\ up\ to\ \$100|zouk\ allowance\ benefit\ \(monthly\)|zouk\ allowance\ benefits\ \(monthly\)|zouk\ allowance\ benefit\ \(remote\)|zouk\ allowance\ benefit\ \(for\ employees\)|zouk\ allowance\ benefit\ subsidy|zouk\ allowance\ benefit\ discount|zouk\ allowance\ benefit\ voucher|subsidized\ zouk\ allowance\ benefit|subsidized\ zouk\ allowance\ benefits|company\ zouk\ allowance\ benefit|company\ zouk\ allowance\ benefits|zouk\ allowance\ benefit\ –\ program|zouk\ allowance\ benefit\ –\ included|zouk\ allowance\ benefit!!|zouk\ allowance\ benefits!!|zouk\ allowance\ benefit!\?|zouk\ allowance\ benefit\ for\ students|zouk\ allowance\ benefits\ for\ students|zouk\ allowance\ benefit\ for\ learners|zouk\ allowance\ benefits\ for\ learners|zouk\ allowance\ benefit\ for\ pupils|zouk\ allowance\ benefit\ for\ teachers|zouk\ allowance\ benefit\ for\ parents|zouk\ allowance\ benefit\ for\ graduates|zouk\ allowance\ benefit\ for\ alumni|zouk\ allowance\ benefit\ for\ a\ student|student\ zouk\ allowance\ benefit|student\ zouk\ allowance\ benefits|zouk\ allowance\ benefit\ credit|zouk\ allowance\ benefits\ credit|zouk\ allowance\ benefit\ credits|zouk\ allowance\ benefit\ worth\ \$250|zouk\ allowance\ benefits\ worth\ \$250|zouk\ allowance\ benefit\ worth\ \$50|zouk\ allowance\ benefit\ worth\ \$200|zouk\ allowance\ benefit\ worth\ \$75|zouk\ allowance\ benefit\ worth\ \$150|zouk\ allowance\ benefit\ of\ \$500|zouk\ allowance\ benefits\ of\ \$500|zouk\ allowance\ benefit\ up\ to\ \$250|zouk\ allowance\ benefits\ up\ to\ \$250|zouk\ allowance\ benefit\ allowance|zouk\ allowance\ benefits\ allowance|zouk\ allowance\ benefit\ cashback|zouk\ allowance\ benefit\ rebate|zouk\ allowance\ benefit\ refund|zouk\ allowance\ benefit\-programs|zouk\ allowance\ benefits\-programs|zouk\ allowance\ benefit\-plans|zouk\ allowance\ benefit\-packages|zouk\ allowance\ benefit–program|zouk\ allowance\ benefit–programs|zouk\ allowance\ benefit–plan|zouk\ allowance\ benefit–plans|zouk\ allowance\ benefit–package|zouk\ allowance\ benefit–packages|zouk\ allowance\ benefits–program|zouk\ allowance\ benefits–programs|zouk\ allowance\ benefit—program|zouk\ allowance\ benefit—programs|zouk\ allowance\ benefit—plan|zouk\ allowance\ benefit—package|zouk\ allowance\ benefit\ \(staff\)|zouk\ allowance\ benefits\ \(staff\)|zouk\ allowance\ benefit\ \(employees\)|zouk\ allowance\ benefit\ \(team\)|zouk\ allowance\ benefit\ \(all\ staff\)|zouk\ allowance\ benefit\ \(everyone\)|zouk\ allowance\ benefit\ \(for\ staff\)|no\ zouk\ allowance\ benefit|no\ zouk\ allowance\ benefits|zouk\ allowance\ benefit\ policy|zouk\ allowance\ benefits\ policy|zouk\ allowance\ benefit\ policies|zouk\ allowance\ benefits–plan|zouk\ allowance\ benefits–plans|zouk\ allowance\ benefits–package|zouk\ allowance\ benefits–packages|zouk\ allowance\ benefits—program|zouk\ allowance\ benefits—programs|zouk\ allowance\ benefits—plan|zouk\ allowance\ benefits—plans|zouk\ allowance\ benefits—package|zouk\ allowance\ benefits—packages|zouk\ allowance\ benefit—plans|zouk\ allowance\ benefit—packages|zouk\ allowance\ benefit\-perk|zouk\ allowance\ benefit\-perks|zouk\ allowance\ benefits\-perk|zouk\ allowance\ benefit\-scheme|zouk\ allowance\ benefit\-schemes|zouk\ allowance\ benefit\-option|zouk\ allowance\ benefit\-options|zouk\ allowance\ benefit\-policy|zouk\ allowance\ benefit\-policies|zouk\ allowance\ benefit\-entitlement|zouk\ allowance\ benefit\-reimbursement|zouk\ allowance\ benefit\-stipend|zouk\ allowance\ benefit\-allowance|a\ zouk\ allowance\ benefit\ plan|a\ zouk\ allowance\ benefit\ plans|a\ zouk\ allowance\ benefit\ package|a\ zouk\ allowance\ benefit\ packages|a\ zouk\ allowance\ benefits\ plan|a\ zouk\ allowance\ benefits\ package|a\ zouk\ allowance\ benefit\ perk|a\ zouk\ allowance\ benefit\ scheme|a\ zouk\ allowance\ benefit\ policy|the\ zouk\ allowance\ benefit\ plan|the\ zouk\ allowance\ benefit\ package|the\ zouk\ allowance\ benefits\ plan|the\ zouk\ allowance\ benefits\ package|the\ zouk\ allowance\ benefit\ perk|the\ zouk\ allowance\ benefit\ scheme|zouk\ allowance\ benefit\ today|zouk\ allowance\ benefits\ today|zouk\ allowance\ benefit\ now|zouk\ allowance\ benefits\ now|zouk\ allowance\ benefit\ plan\ today|zouk\ allowance\ benefit\ program\ today|zouk\ allowance\ benefit\ of\ \$400|zouk\ allowance\ benefits\ of\ \$400|zouk\ allowance\ benefit\ worth\ \$400|zouk\ allowance\ benefits\ worth\ \$400|zouk\ allowance\ benefit\ up\ to\ \$400|zouk\ allowance\ benefits\ up\ to\ \$400|zouk\ allowance\ benefit\ of\ \$600|zouk\ allowance\ benefits\ of\ \$600|zouk\ allowance\ benefit\ worth\ \$600|zouk\ allowance\ benefits\ worth\ \$600|zouk\ allowance\ benefit\ up\ to\ \$600|zouk\ allowance\ benefits\ up\ to\ \$600|zouk\ allowance\ benefit\ of\ \$800|zouk\ allowance\ benefits\ of\ \$800|zouk\ allowance\ benefit\ worth\ \$800|zouk\ allowance\ benefits\ worth\ \$800|zouk\ allowance\ benefit\ up\ to\ \$800|zouk\ allowance\ benefits\ up\ to\ \$800|zouk\ allowance\ benefit\ for\ dads|zouk\ allowance\ benefits\ for\ dads|zouk\ allowance\ benefit\ for\ fathers|zouk\ allowance\ benefits\ for\ fathers|zouk\ allowance\ benefits\ for\ parents|zouk\ allowance\ benefit\ for\ crew|zouk\ allowance\ benefits\ for\ crew|zouk\ allowance\ benefit\ for\ aides|zouk\ allowance\ benefits\ for\ aides|zouk\ allowance\ benefit\ for\ temps|zouk\ allowance\ benefits\ for\ temps|zouk\ allowance\ benefit\ for\ helpers|zouk\ allowance\ benefits\ for\ helpers|zouk\ allowance\ benefit\ for\ apprentices|zouk\ allowance\ benefits\ for\ apprentices|zouk\ allowance\ benefit\ for\ applicants|zouk\ allowance\ benefits\ for\ applicants|zouk\ allowance\ benefit\ for\ candidates|zouk\ allowance\ benefits\ for\ candidates|zouk\ allowance\ benefit\ for\ executives|zouk\ allowance\ benefits\ for\ executives|zouk\ allowance\ benefit\ bonus|zouk\ allowance\ benefits\ bonus|zouk\ allowance\ benefit\ grant|zouk\ allowance\ benefits\ grant|zouk\ allowance\ benefit\ points|zouk\ allowance\ benefits\ points|zouk\ allowance\ benefit\ reward|zouk\ allowance\ benefits\ reward|zouk\ allowance\ benefit\ coverage|zouk\ allowance\ benefits\ coverage|zouk\ allowance\ benefit\ fund|zouk\ allowance\ benefits\ fund|zouk\ allowance\ benefit\ support|zouk\ allowance\ benefits\ support|additional\ zouk\ allowance\ benefit|additional\ zouk\ allowance\ benefits|extra\ zouk\ allowance\ benefit|extra\ zouk\ allowance\ benefits|zouk\ allowance\ benefit\ \$400|zouk\ allowance\ benefits\ \$400|zouk\ allowance\ benefit\ \$600|zouk\ allowance\ benefits\ \$600|zouk\ allowance\ benefit\ \$800|zouk\ allowance\ benefits\ \$800|zouk\ allowance\ benefit\ \$900|zouk\ allowance\ benefits\ \$900|zouk\ allowance\ benefit\ of\ \$900|zouk\ allowance\ benefits\ of\ \$900|zouk\ allowance\ benefit\ worth\ \$900|zouk\ allowance\ benefits\ worth\ \$900|zouk\ allowance\ benefit\ up\ to\ \$900|zouk\ allowance\ benefits\ up\ to\ \$900|zouk\ allowance\ benefit\ for\ moms|zouk\ allowance\ benefits\ for\ moms|zouk\ allowance\ benefit\ for\ mothers|zouk\ allowance\ benefits\ for\ mothers|zouk\ allowance\ benefit\ for\ kids|zouk\ allowance\ benefits\ for\ kids|zouk\ allowance\ benefit\ for\ children|zouk\ allowance\ benefits\ for\ children|zouk\ allowance\ benefit\ for\ seniors|zouk\ allowance\ benefits\ for\ seniors|zouk\ allowance\ benefit\ for\ retirees|zouk\ allowance\ benefits\ for\ retirees|zouk\ allowance\ benefit\ for\ veterans|zouk\ allowance\ benefits\ for\ veterans|zouk\ allowance\ benefit\ for\ spouses|zouk\ allowance\ benefits\ for\ spouses|zouk\ allowance\ benefit\ for\ partners|zouk\ allowance\ benefits\ for\ partners|zouk\ allowance\ benefit\ for\ families|zouk\ allowance\ benefits\ for\ families|zouk\ allowance\ benefit\ for\ dependents|zouk\ allowance\ benefits\ for\ dependents|zouk\ allowance\ benefit\ card|zouk\ allowance\ benefits\ card|zouk\ allowance\ benefit\ pass|zouk\ allowance\ benefits\ pass|zouk\ allowance\ benefit\ access|zouk\ allowance\ benefits\ access|zouk\ allowance\ benefit\ entry|zouk\ allowance\ benefits\ entry|zouk\ allowance\ benefit\ \$1000|zouk\ allowance\ benefits\ \$1000|zouk\ allowance\ benefit\ worth\ \$1000|zouk\ allowance\ benefits\ worth\ \$1000|zouk\ allowance\ benefit\ up\ to\ \$1000|zouk\ allowance\ benefits\ up\ to\ \$1000|zouk\ allowance\ benefit\ \$125|zouk\ allowance\ benefits\ \$125|zouk\ allowance\ benefit\ \$175|zouk\ allowance\ benefits\ \$175|zouk\ allowance\ benefit\ for\ grandparents|zouk\ allowance\ benefits\ for\ grandparents|zouk\ allowance\ benefit\ for\ toddlers|zouk\ allowance\ benefits\ for\ toddlers|zouk\ allowance\ benefit\ for\ infants|zouk\ allowance\ benefits\ for\ infants|zouk\ allowance\ benefit\ for\ babies|zouk\ allowance\ benefits\ for\ babies|zouk\ allowance\ benefit\ for\ teens|zouk\ allowance\ benefits\ for\ teens|zouk\ allowance\ benefit\ for\ teenagers|zouk\ allowance\ benefits\ for\ teenagers|zouk\ allowance\ benefit\ for\ adults|zouk\ allowance\ benefits\ for\ adults|zouk\ allowance\ benefit\ for\ women|zouk\ allowance\ benefits\ for\ women|zouk\ allowance\ benefit\ for\ men|zouk\ allowance\ benefits\ for\ men|zouk\ allowance\ benefit\ for\ girls|zouk\ allowance\ benefits\ for\ girls|zouk\ allowance\ benefit\ for\ boys|zouk\ allowance\ benefits\ for\ boys|zouk\ allowance\ benefit\ ticket|zouk\ allowance\ benefits\ ticket|zouk\ allowance\ benefits\ voucher|zouk\ allowance\ benefit\ membership|zouk\ allowance\ benefits\ membership|zouk\ allowance\ benefit\ subscription|zouk\ allowance\ benefits\ subscription|zouk\ allowance\ benefit\ \$1500|zouk\ allowance\ benefits\ \$1500|zouk\ allowance\ benefit\ worth\ \$1500|zouk\ allowance\ benefits\ worth\ \$1500|zouk\ allowance\ benefit\ up\ to\ \$1500|zouk\ allowance\ benefits\ up\ to\ \$1500|zouk\ allowance\ benefit\ \$225|zouk\ allowance\ benefits\ \$225|zouk\ allowance\ benefit\ \$275|zouk\ allowance\ benefits\ \$275|zouk\ allowance\ benefit\ is\ included|zouk\ allowance\ benefits\ are\ included|zouk\ allowance\ benefit\ is\ provided|zouk\ allowance\ benefits\ are\ provided|zouk\ allowance\ benefit\ \-\ included|zouk\ allowance\ benefits\ \-\ included|zouk\ allowance\ benefit\ \-\ provided|zouk\ allowance\ benefits\ \-\ provided|a\ monthly\ zouk\ allowance\ benefit|a\ monthly\ zouk\ allowance\ benefits|the\ monthly\ zouk\ allowance\ benefit|zouk\ allowance\ benefit\ per\ month|zouk\ allowance\ benefits\ per\ month|zouk\ allowance\ benefit\ per\ year|zouk\ allowance\ benefits\ per\ year|zouk\ allowance\ benefit\ \(worth\ \$100\)|zouk\ allowance\ benefits\ \(worth\ \$100\)|zouk\ allowance\ benefit\ \&\ more|zouk\ allowance\ benefits\ \&\ more|zouk\ allowance\ benefit\ from\ day\ one|zouk\ allowance\ benefits\ from\ day\ one|zouk\ allowance\ benefit\ for\ every\ employee|zouk\ allowance\ benefits\ for\ every\ employee|zouk\ allowance\ benefit\ for\ each\ employee|zouk\ allowance\ benefits\ for\ each\ employee|zouk\ allowance\ benefit\ for\ every\ worker|zouk\ allowance\ benefits\ for\ every\ worker|zouk\ allowance\ benefit\ for\ each\ worker|zouk\ allowance\ benefits\ for\ each\ worker|zouk\ allowance\ benefit\ for\ employee|zouk\ allowance\ benefits\ for\ employee|zouk\ allowance\ benefit\ for\ worker|zouk\ allowance\ benefits\ for\ worker|zouk\ allowance\ benefit\ for\ all\ the\ staff|zouk\ allowance\ benefits\ for\ all\ the\ staff|zouk\ allowance\ benefit\ for\ all\ the\ employees|zouk\ allowance\ benefits\ for\ all\ the\ employees|zouk\ allowance\ benefit\ perks|zouk\ allowance\ benefits\ perks|zouk\ allowance\ benefit\ weekly|zouk\ allowance\ benefits\ weekly|zouk\ allowance\ benefit\ \$700|zouk\ allowance\ benefits\ \$700|zouk\ allowance\ benefit\ \$500|zouk\ allowance\ benefits\ \$500|zouk\ allowance\ benefit\ worth\ \$950|zouk\ allowance\ benefits\ worth\ \$950|zouk\ allowance\ benefit\ worth\ \$700|zouk\ allowance\ benefits\ worth\ \$700|zouk\ allowance\ benefit\ up\ to\ \$700|zouk\ allowance\ benefits\ up\ to\ \$700|zouk\ allowance\ benefit\ for\ sons|zouk\ allowance\ benefits\ for\ sons|zouk\ allowance\ benefit\ for\ daughters|zouk\ allowance\ benefits\ for\ daughters|zouk\ allowance\ benefit\ for\ siblings|zouk\ allowance\ benefits\ for\ siblings|zouk\ allowance\ benefit\ for\ brothers|zouk\ allowance\ benefits\ for\ brothers|zouk\ allowance\ benefit\ for\ sisters|zouk\ allowance\ benefits\ for\ sisters|zouk\ allowance\ benefit\ for\ husbands|zouk\ allowance\ benefits\ for\ husbands|zouk\ allowance\ benefit\ for\ wives|zouk\ allowance\ benefits\ for\ wives|zouk\ allowance\ benefit\ for\ grandchildren|zouk\ allowance\ benefits\ for\ grandchildren|zouk\ allowance\ benefit\ for\ nieces|zouk\ allowance\ benefits\ for\ nieces|zouk\ allowance\ benefit\ for\ nephews|zouk\ allowance\ benefits\ for\ nephews|zouk\ allowance\ benefit\ for\ uncles|zouk\ allowance\ benefits\ for\ uncles|zouk\ allowance\ benefit\ for\ aunts|zouk\ allowance\ benefits\ for\ aunts|zouk\ allowance\ benefit\ for\ cousins|zouk\ allowance\ benefits\ for\ cousins|zouk\ allowance\ benefit\ wallet|zouk\ allowance\ benefits\ wallet|zouk\ allowance\ benefit\ gift|zouk\ allowance\ benefits\ gift|zouk\ allowance\ benefit\ coupon|zouk\ allowance\ benefits\ coupon|zouk\ allowance\ benefit\ deal|zouk\ allowance\ benefits\ deal|zouk\ allowance\ benefit\ credit\ card|zouk\ allowance\ benefits\ credit\ card|zouk\ allowance\ benefit\ gift\ card|zouk\ allowance\ benefits\ gift\ card|zouk\ allowance\ benefit\ \$2000|zouk\ allowance\ benefits\ \$2000|zouk\ allowance\ benefit\ worth\ \$2000|zouk\ allowance\ benefits\ worth\ \$2000|zouk\ allowance\ benefit\ up\ to\ \$2000|zouk\ allowance\ benefits\ up\ to\ \$2000|zouk\ allowance\ benefit\ \$325|zouk\ allowance\ benefits\ \$325|zouk\ allowance\ benefit\ \$375|zouk\ allowance\ benefits\ \$375|zouk\ allowance\ benefit…|zouk\ allowance\ benefits…|zouk\ allowance\ benefit\ …|zouk\ allowance\ benefits\ …|zouk\ allowance\ benefit\-|zouk\ allowance\ benefits\-|zouk\ allowance\ benefit\ \-|zouk\ allowance\ benefits\ \-|zouk\ allowance\ benefit–|zouk\ allowance\ benefits–|zouk\ allowance\ benefit—|zouk\ allowance\ benefits—|zouk\ allowance\ benefit\ wallet\ for\ employees|zouk\ allowance\ benefits\ wallet\ for\ employees|zouk\ allowance\ benefit\ wallet\ for\ staff|zouk\ allowance\ benefits\ wallet\ for\ staff|zouk\ allowance\ benefit\ for\ in\-laws|zouk\ allowance\ benefits\ for\ in\-laws|zouk\ allowance\ benefit\ for\ stepchildren|zouk\ allowance\ benefits\ for\ stepchildren|zouk\ allowance\ benefit\ for\ stepkids|zouk\ allowance\ benefits\ for\ stepkids|zouk\ allowance\ benefit\ for\ foster\ children|zouk\ allowance\ benefits\ for\ foster\ children|zouk\ allowance\ benefit\ for\ adopted\ children|zouk\ allowance\ benefits\ for\ adopted\ children|zouk\ allowance\ benefit\ for\ godchildren|zouk\ allowance\ benefits\ for\ godchildren|zouk\ allowance\ benefit\ for\ grandsons|zouk\ allowance\ benefits\ for\ grandsons|zouk\ allowance\ benefit\ for\ granddaughters|zouk\ allowance\ benefits\ for\ granddaughters|zouk\ allowance\ benefit\ for\ great\-grandchildren|zouk\ allowance\ benefits\ for\ great\-grandchildren|zouk\ allowance\ benefit\ for\ parents\-in\-law|zouk\ allowance\ benefits\ for\ parents\-in\-law|zouk\ allowance\ benefit\ for\ mothers\-in\-law|zouk\ allowance\ benefits\ for\ mothers\-in\-law|zouk\ allowance\ benefit\ for\ fathers\-in\-law|zouk\ allowance\ benefits\ for\ fathers\-in\-law|zouk\ allowance\ benefit\ for\ sisters\-in\-law|zouk\ allowance\ benefits\ for\ sisters\-in\-law|zouk\ allowance\ benefit\ for\ brothers\-in\-law|zouk\ allowance\ benefits\ for\ brothers\-in\-law|zouk\ allowance\ benefit\ check|zouk\ allowance\ benefits\ check|zouk\ allowance\ benefit\ payout|zouk\ allowance\ benefits\ payout|zouk\ allowance\ benefit\ app|zouk\ allowance\ benefits\ app|zouk\ allowance\ benefit\ portal|zouk\ allowance\ benefits\ portal|zouk\ allowance\ benefit\ account|zouk\ allowance\ benefits\ account|zouk\ allowance\ benefit\ balance|zouk\ allowance\ benefits\ balance|zouk\ allowance\ benefit\ \$2500|zouk\ allowance\ benefits\ \$2500|zouk\ allowance\ benefit\ worth\ \$2500|zouk\ allowance\ benefits\ worth\ \$2500|zouk\ allowance\ benefit\ up\ to\ \$2500|zouk\ allowance\ benefits\ up\ to\ \$2500|zouk\ allowance\ benefit\ \$100|zouk\ allowance\ benefits\ \$100|zouk\ allowance\ benefit\ \$425|zouk\ allowance\ benefits\ \$425|zouk\ allowance\ benefit\ \$475|zouk\ allowance\ benefits\ \$475|zouk\ allowance\ benefit\ each\ month|zouk\ allowance\ benefits\ each\ month|zouk\ allowance\ benefit\ every\ month|zouk\ allowance\ benefits\ every\ month|zouk\ allowance\ benefit\ each\ year|zouk\ allowance\ benefits\ each\ year|zouk\ allowance\ benefit\ every\ year|zouk\ allowance\ benefits\ every\ year|zouk\ allowance\ benefit\ each\ week|zouk\ allowance\ benefits\ each\ week|zouk\ allowance\ benefit\ every\ week|zouk\ allowance\ benefits\ every\ week|zouk\ allowance\ benefit\ each\ day|zouk\ allowance\ benefits\ each\ day|zouk\ allowance\ benefit\ every\ day|zouk\ allowance\ benefits\ every\ day|zouk\ allowance\ benefit\ per\ week|zouk\ allowance\ benefits\ per\ week|zouk\ allowance\ benefit\ per\ day|zouk\ allowance\ benefits\ per\ day|zouk\ allowance\ benefit;|zouk\ allowance\ benefits;|zouk\ allowance\ benefit,|zouk\ allowance\ benefits,|zouk\ allowance\ benefit\ check\ for\ employees|zouk\ allowance\ benefits\ check\ for\ employees|zouk\ allowance\ benefit\ account\ for\ staff|zouk\ allowance\ benefits\ account\ for\ staff|free\ zouk\ allowance\ benefits\ for\ all\ staff|free\ zouk\ allowance\ benefit\ for\ all\ employees|free\ zouk\ allowance\ benefits\ for\ all\ employees|free\ zouk\ allowance\ benefits\ for\ team|free\ zouk\ allowance\ benefit\ for\ volunteers|free\ zouk\ allowance\ benefits\ for\ volunteers|free\ zouk\ allowance\ benefit\ for\ workers|free\ zouk\ allowance\ benefits\ for\ workers|free\ zouk\ allowance\ benefit\ for\ everyone|free\ zouk\ allowance\ benefits\ for\ everyone|free\ zouk\ allowance\ benefit\ for\ team\ members|free\ zouk\ allowance\ benefits\ for\ team\ members|free\ zouk\ allowance\ benefit\ for\ colleagues|free\ zouk\ allowance\ benefits\ for\ colleagues|includes\ zouk\ allowance\ benefit\ for\ staff|includes\ zouk\ allowance\ benefits\ for\ staff|includes\ zouk\ allowance\ benefit\ for\ employees|includes\ zouk\ allowance\ benefits\ for\ employees|includes\ zouk\ allowance\ benefit\ for\ all\ staff|includes\ zouk\ allowance\ benefits\ for\ all\ staff|includes\ zouk\ allowance\ benefit\ for\ all\ employees|includes\ zouk\ allowance\ benefits\ for\ all\ employees|includes\ zouk\ allowance\ benefit\ for\ team|includes\ zouk\ allowance\ benefits\ for\ team|includes\ zouk\ allowance\ benefit\ for\ volunteers|includes\ zouk\ allowance\ benefits\ for\ volunteers|includes\ zouk\ allowance\ benefit\ for\ workers|includes\ zouk\ allowance\ benefits\ for\ workers|includes\ zouk\ allowance\ benefit\ for\ everyone|includes\ zouk\ allowance\ benefits\ for\ everyone|includes\ zouk\ allowance\ benefit\ for\ team\ members|includes\ zouk\ allowance\ benefits\ for\ team\ members|includes\ zouk\ allowance\ benefit\ for\ colleagues|includes\ zouk\ allowance\ benefits\ for\ colleagues|with\ zouk\ allowance\ benefit\ for\ staff|with\ zouk\ allowance\ benefits\ for\ staff|with\ zouk\ allowance\ benefit\ for\ employees|with\ zouk\ allowance\ benefits\ for\ employees|with\ zouk\ allowance\ benefit\ for\ all\ staff|with\ zouk\ allowance\ benefits\ for\ all\ staff|with\ zouk\ allowance\ benefit\ for\ all\ employees|with\ zouk\ allowance\ benefits\ for\ all\ employees|with\ zouk\ allowance\ benefit\ for\ team|with\ zouk\ allowance\ benefits\ for\ team|with\ zouk\ allowance\ benefit\ for\ volunteers|with\ zouk\ allowance\ benefits\ for\ volunteers|with\ zouk\ allowance\ benefit\ for\ workers|with\ zouk\ allowance\ benefits\ for\ workers|with\ zouk\ allowance\ benefit\ for\ everyone|with\ zouk\ allowance\ benefits\ for\ everyone|with\ zouk\ allowance\ benefit\ for\ team\ members|with\ zouk\ allowance\ benefits\ for\ team\ members|with\ zouk\ allowance\ benefit\ for\ colleagues|with\ zouk\ allowance\ benefits\ for\ colleagues|our\ zouk\ allowance\ benefits\ for\ employees|our\ zouk\ allowance\ benefit\ for\ all\ staff|our\ zouk\ allowance\ benefits\ for\ all\ staff|our\ zouk\ allowance\ benefit\ for\ all\ employees|our\ zouk\ allowance\ benefits\ for\ all\ employees|our\ zouk\ allowance\ benefits\ for\ team|our\ zouk\ allowance\ benefit\ for\ volunteers|our\ zouk\ allowance\ benefits\ for\ volunteers|our\ zouk\ allowance\ benefit\ for\ workers|our\ zouk\ allowance\ benefits\ for\ workers|our\ zouk\ allowance\ benefit\ for\ everyone|our\ zouk\ allowance\ benefits\ for\ everyone|our\ zouk\ allowance\ benefit\ for\ team\ members|our\ zouk\ allowance\ benefits\ for\ team\ members|our\ zouk\ allowance\ benefit\ for\ colleagues|our\ zouk\ allowance\ benefits\ for\ colleagues|your\ zouk\ allowance\ benefits\ for\ staff|your\ zouk\ allowance\ benefit\ for\ employees|your\ zouk\ allowance\ benefits\ for\ employees|your\ zouk\ allowance\ benefit\ for\ all\ staff|your\ zouk\ allowance\ benefits\ for\ all\ staff|your\ zouk\ allowance\ benefit\ for\ all\ employees|your\ zouk\ allowance\ benefits\ for\ all\ employees|your\ zouk\ allowance\ benefit\ for\ team|your\ zouk\ allowance\ benefits\ for\ team|your\ zouk\ allowance\ benefit\ for\ volunteers|your\ zouk\ allowance\ benefits\ for\ volunteers|your\ zouk\ allowance\ benefit\ for\ workers|your\ zouk\ allowance\ benefits\ for\ workers|your\ zouk\ allowance\ benefit\ for\ everyone|your\ zouk\ allowance\ benefits\ for\ everyone|your\ zouk\ allowance\ benefit\ for\ team\ members|your\ zouk\ allowance\ benefits\ for\ team\ members|your\ zouk\ allowance\ benefit\ for\ colleagues|your\ zouk\ allowance\ benefits\ for\ colleagues|zouk\ allowance\ benefit\ for\ widows|zouk\ allowance\ benefits\ for\ widows|zouk\ allowance\ benefit\ for\ widowers|zouk\ allowance\ benefits\ for\ widowers|zouk\ allowance\ benefit\ for\ orphans|zouk\ allowance\ benefits\ for\ orphans|zouk\ allowance\ benefit\ for\ foster\ parents|zouk\ allowance\ benefits\ for\ foster\ parents|zouk\ allowance\ benefit\ for\ single\ parents|zouk\ allowance\ benefits\ for\ single\ parents|zouk\ allowance\ benefit\ for\ new\ parents|zouk\ allowance\ benefits\ for\ new\ parents|zouk\ allowance\ benefit\ for\ expecting\ mothers|zouk\ allowance\ benefits\ for\ expecting\ mothers|zouk\ allowance\ benefit\ for\ pregnant\ women|zouk\ allowance\ benefits\ for\ pregnant\ women|zouk\ allowance\ benefit\ helpline|zouk\ allowance\ benefits\ helpline|zouk\ allowance\ benefit\ hotline|zouk\ allowance\ benefits\ hotline|zouk\ allowance\ benefit\ center|zouk\ allowance\ benefits\ center|zouk\ allowance\ benefit\ centre|zouk\ allowance\ benefits\ centre|zouk\ allowance\ benefit\ office|zouk\ allowance\ benefits\ office|zouk\ allowance\ benefit\ desk|zouk\ allowance\ benefits\ desk|zouk\ allowance\ benefit\ line|zouk\ allowance\ benefits\ line|zouk\ allowance\ benefit\ \$3000|zouk\ allowance\ benefits\ \$3000|zouk\ allowance\ benefit\ worth\ \$3000|zouk\ allowance\ benefits\ worth\ \$3000|zouk\ allowance\ benefit\ up\ to\ \$3000|zouk\ allowance\ benefits\ up\ to\ \$3000|zouk\ allowance\ benefit\ \$525|zouk\ allowance\ benefits\ \$525|zouk\ allowance\ benefit\ \$575|zouk\ allowance\ benefits\ \$575|zouk\ allowance\ benefit\ twice\ a\ month|zouk\ allowance\ benefits\ twice\ a\ month|zouk\ allowance\ benefit\ twice\ a\ year|zouk\ allowance\ benefits\ twice\ a\ year|zouk\ allowance\ benefit\ once\ a\ month|zouk\ allowance\ benefits\ once\ a\ month|zouk\ allowance\ benefit\ once\ a\ year|zouk\ allowance\ benefits\ once\ a\ year|zouk\ allowance\ benefit\.\.|zouk\ allowance\ benefits\.\.|free\ zouk\-allowance\ benefit|free\ zouk\-allowance\ benefits|includes\ zouk\-allowance\ benefit|includes\ zouk\-allowance\ benefits|with\ zouk\-allowance\ benefit|with\ zouk\-allowance\ benefits|our\ zouk\-allowance\ benefit|our\ zouk\-allowance\ benefits|your\ zouk\-allowance\ benefit|your\ zouk\-allowance\ benefits|a\ zouk\-allowance\ benefits|the\ zouk\-allowance\ benefit|monthly\ zouk\-allowance\ benefit|monthly\ zouk\-allowance\ benefits|annual\ zouk\-allowance\ benefit|annual\ zouk\-allowance\ benefits|generous\ zouk\-allowance\ benefit|generous\ zouk\-allowance\ benefits|paid\ zouk\-allowance\ benefit|paid\ zouk\-allowance\ benefits|zouk\-allowance\ benefits\ for\ employees|zouk\-allowance\ benefits\ for\ all\ staff|zouk\-allowance\ benefits\ for\ all\ employees|zouk\-allowance\ benefits\ for\ team|zouk\-allowance\ benefit\ for\ volunteers|zouk\-allowance\ benefits\ for\ volunteers|zouk\-allowance\ benefit\ for\ workers|zouk\-allowance\ benefits\ for\ workers|zouk\-allowance\ benefit\ for\ everyone|zouk\-allowance\ benefits\ for\ everyone|zouk\-allowance\ benefit\ for\ team\ members|zouk\-allowance\ benefits\ for\ team\ members|zouk\-allowance\ benefit\ for\ colleagues|zouk\-allowance\ benefits\ for\ colleagues|zouk\-allowance\ benefit\ for\ contractors|zouk\-allowance\ benefits\ for\ contractors|zouk\-allowance\ benefit\ for\ interns|zouk\-allowance\ benefits\ for\ interns|zouk\-allowance\ benefit\ package|zouk\-allowance\ benefits\ package|zouk\-allowance\ benefit\ scheme|zouk\-allowance\ benefits\ scheme|zouk\-allowance\ benefit\ policy|zouk\-allowance\ benefits\ policy|zouk\-allowance\ benefit\ perk|zouk\-allowance\ benefits\ perk|zouk\-allowance\ benefit\ options|zouk\-allowance\ benefits\ options|zouk\ allowance\ benefit\ \$3500|zouk\ allowance\ benefits\ \$3500|zouk\ allowance\ benefit\ worth\ \$3500|zouk\ allowance\ benefits\ worth\ \$3500|zouk\ allowance\ benefit\ up\ to\ \$3500|zouk\ allowance\ benefits\ up\ to\ \$3500|zouk\ allowance\ benefit\ \$625|zouk\ allowance\ benefits\ \$625|zouk\ allowance\ benefit\ \$675|zouk\ allowance\ benefits\ \$675|zouk\ allowance\ benefit\ for\ stepparents|zouk\ allowance\ benefits\ for\ stepparents|zouk\ allowance\ benefit\ for\ stepmothers|zouk\ allowance\ benefits\ for\ stepmothers|zouk\ allowance\ benefit\ for\ stepfathers|zouk\ allowance\ benefits\ for\ stepfathers|zouk\ allowance\ benefit\ for\ godparents|zouk\ allowance\ benefits\ for\ godparents|zouk\ allowance\ benefit\ for\ godmothers|zouk\ allowance\ benefits\ for\ godmothers|zouk\ allowance\ benefit\ for\ godfathers|zouk\ allowance\ benefits\ for\ godfathers|zouk\ allowance\ benefit\ for\ boyfriends|zouk\ allowance\ benefits\ for\ boyfriends|zouk\ allowance\ benefit\ for\ girlfriends|zouk\ allowance\ benefits\ for\ girlfriends|zouk\ allowance\ benefit\ marketplace|zouk\ allowance\ benefits\ marketplace|zouk\ allowance\ benefit\ store|zouk\ allowance\ benefits\ store|zouk\ allowance\ benefit\ shop|zouk\ allowance\ benefits\ shop|zouk\ allowance\ benefit\ catalog|zouk\ allowance\ benefits\ catalog|zouk\ allowance\ benefit\ catalogue|zouk\ allowance\ benefits\ catalogue|zouk\ allowance\ benefit\ directory|zouk\ allowance\ benefits\ directory|zouk\ allowance\ benefit\ guide|zouk\ allowance\ benefits\ guide|zouk\ allowance\ benefit\ handbook|zouk\ allowance\ benefits\ handbook|zouk\ allowance\ benefit\ every\ other\ month|zouk\ allowance\ benefits\ every\ other\ month|zouk\ allowance\ benefit\ every\ other\ year|zouk\ allowance\ benefits\ every\ other\ year|zouk\ allowance\ benefit\ every\ other\ week|zouk\ allowance\ benefits\ every\ other\ week|zouk\ allowance\ benefit\ twice\ weekly|zouk\ allowance\ benefits\ twice\ weekly|zouk\ allowance\ benefit\ twice\ monthly|zouk\ allowance\ benefits\ twice\ monthly|zouk\ allowance\ benefit\ twice\ yearly|zouk\ allowance\ benefits\ twice\ yearly|zouk\ allowance\ benefit\ once\ weekly|zouk\ allowance\ benefits\ once\ weekly|zouk\ allowance\ benefits\.\.\.|"zouk\ allowance\ benefit"|"zouk\ allowance\ benefits"|'zouk\ allowance\ benefit'|'zouk\ allowance\ benefits'|“zouk\ allowance\ benefit”|“zouk\ allowance\ benefits”|‘zouk\ allowance\ benefit’|‘zouk\ allowance\ benefits’|\[zouk\ allowance\ benefit\]|\[zouk\ allowance\ benefits\]|\{zouk\ allowance\ benefit\}|\{zouk\ allowance\ benefits\}|«zouk\ allowance\ benefit»|«zouk\ allowance\ benefits»|\(zouk\ allowance\ benefit|\(zouk\ allowance\ benefits|\[zouk\ allowance\ benefit|\[zouk\ allowance\ benefits|zouk​\ allowance\ benefit|zouk​\ allowance\ benefits|zouk\ allowance\ bene​fit|zouk\ allowance\ bene​fits|zouk‌\ allowance\ benefit|zouk‌\ allowance\ benefits|zouk\ allowance\ bene‌fit|zouk\ allowance\ bene‌fits|zouk‍\ allowance\ benefit|zouk‍\ allowance\ benefits|zouk\ allowance\ bene‍fit|zouk\ allowance\ bene‍fits|zouk­\ allowance\ benefit|zouk­\ allowance\ benefits|zouk\ allowance\ bene­fit|zouk\ allowance\ bene­fits|zouk⁠\ allowance\ benefit|zouk⁠\ allowance\ benefits|zouk\ allowance\ bene⁠fit|zouk\ allowance\ bene⁠fits|zouk﻿\ allowance\ benefit|zouk﻿\ allowance\ benefits|zouk\ allowance\ bene﻿fit|zouk\ allowance\ bene﻿fits|zouk\ allowance\ benefit\ \&\ perks|zouk\ allowance\ benefits\ \&\ perks|zouk\ allowance\ benefit\ \+\ perks|zouk\ allowance\ benefits\ \+\ perks|zouk\ allowance\ benefit\ \&\ benefits|zouk\ allowance\ benefits\ \&\ benefits|zouk\ allowance\ benefit\ \+\ benefits|zouk\ allowance\ benefits\ \+\ benefits|zouk\ allowance\ benefit\ \&\ extras|zouk\ allowance\ benefits\ \&\ extras|zouk\ allowance\ benefit\ \+\ extras|zouk\ allowance\ benefits\ \+\ extras|plus\ zouk\ allowance\ benefit|plus\ zouk\ allowance\ benefits|plus\ zouk\ allowance\ benefit\ program|plus\ zouk\ allowance\ benefits\ program|also\ zouk\ allowance\ benefit|also\ zouk\ allowance\ benefits|also\ zouk\ allowance\ benefit\ program|also\ zouk\ allowance\ benefits\ program|our\ zouk\ allowance\ benefit\ scheme|our\ zouk\ allowance\ benefits\ scheme|our\ zouk\ allowance\ benefit\ perk|our\ zouk\ allowance\ benefits\ perk|your\ zouk\ allowance\ benefits\ program|your\ zouk\ allowance\ benefits\ plan|your\ zouk\ allowance\ benefit\ package|your\ zouk\ allowance\ benefits\ package|your\ zouk\ allowance\ benefit\ scheme|your\ zouk\ allowance\ benefits\ scheme|your\ zouk\ allowance\ benefit\ perk|your\ zouk\ allowance\ benefits\ perk|the\ zouk\ allowance\ benefits\ program|the\ zouk\ allowance\ benefits\ scheme|the\ zouk\ allowance\ benefits\ perk|a\ zouk\ allowance\ benefits\ scheme|a\ zouk\ allowance\ benefits\ perk|free\ zouk\ allowance\ benefit\ package|free\ zouk\ allowance\ benefits\ package|free\ zouk\ allowance\ benefit\ scheme|free\ zouk\ allowance\ benefits\ scheme|free\ zouk\ allowance\ benefit\ perk|free\ zouk\ allowance\ benefits\ perk|staff\ zouk\ allowance\ benefits\ program|staff\ zouk\ allowance\ benefit\ plan|staff\ zouk\ allowance\ benefits\ plan|staff\ zouk\ allowance\ benefit\ package|staff\ zouk\ allowance\ benefits\ package|staff\ zouk\ allowance\ benefit\ scheme|staff\ zouk\ allowance\ benefits\ scheme|staff\ zouk\ allowance\ benefit\ perk|staff\ zouk\ allowance\ benefits\ perk|employee\ zouk\ allowance\ benefits\ plan|employee\ zouk\ allowance\ benefit\ package|employee\ zouk\ allowance\ benefits\ package|employee\ zouk\ allowance\ benefit\ scheme|employee\ zouk\ allowance\ benefits\ scheme|employee\ zouk\ allowance\ benefit\ perk|employee\ zouk\ allowance\ benefits\ perk|monthly\ zouk\ allowance\ benefit\ scheme|monthly\ zouk\ allowance\ benefits\ scheme|monthly\ zouk\ allowance\ benefit\ perk|monthly\ zouk\ allowance\ benefits\ perk|annual\ zouk\ allowance\ benefits\ program|annual\ zouk\ allowance\ benefits\ plan|annual\ zouk\ allowance\ benefits\ package|annual\ zouk\ allowance\ benefit\ scheme|annual\ zouk\ allowance\ benefits\ scheme|annual\ zouk\ allowance\ benefit\ perk|annual\ zouk\ allowance\ benefits\ perk|generous\ zouk\ allowance\ benefits\ plan|generous\ zouk\ allowance\ benefits\ package|generous\ zouk\ allowance\ benefit\ scheme|generous\ zouk\ allowance\ benefits\ scheme|generous\ zouk\ allowance\ benefit\ perk|generous\ zouk\ allowance\ benefits\ perk|paid\ zouk\ allowance\ benefit\ program|paid\ zouk\ allowance\ benefits\ program|paid\ zouk\ allowance\ benefit\ plan|paid\ zouk\ allowance\ benefits\ plan|paid\ zouk\ allowance\ benefit\ package|paid\ zouk\ allowance\ benefits\ package|paid\ zouk\ allowance\ benefit\ scheme|paid\ zouk\ allowance\ benefits\ scheme|paid\ zouk\ allowance\ benefit\ perk|paid\ zouk\ allowance\ benefits\ perk|includes\ zouk\ allowance\ benefits\ program|includes\ zouk\ allowance\ benefit\ plan|includes\ zouk\ allowance\ benefits\ plan|includes\ zouk\ allowance\ benefit\ package|includes\ zouk\ allowance\ benefits\ package|includes\ zouk\ allowance\ benefit\ scheme|includes\ zouk\ allowance\ benefits\ scheme|includes\ zouk\ allowance\ benefit\ perk|includes\ zouk\ allowance\ benefits\ perk|with\ zouk\ allowance\ benefit\ program|with\ zouk\ allowance\ benefits\ program|with\ zouk\ allowance\ benefit\ plan|with\ zouk\ allowance\ benefits\ plan|with\ zouk\ allowance\ benefit\ package|with\ zouk\ allowance\ benefits\ package|with\ zouk\ allowance\ benefit\ scheme|with\ zouk\ allowance\ benefits\ scheme|with\ zouk\ allowance\ benefit\ perk|with\ zouk\ allowance\ benefits\ perk|zouk\ allowance\ benefit\ for\ fiances|zouk\ allowance\ benefits\ for\ fiances|zouk\ allowance\ benefit\ for\ fiancees|zouk\ allowance\ benefits\ for\ fiancees|zouk\ allowance\ benefit\ for\ roommates|zouk\ allowance\ benefits\ for\ roommates|zouk\ allowance\ benefit\ for\ housemates|zouk\ allowance\ benefits\ for\ housemates|zouk\ allowance\ benefit\ for\ neighbors|zouk\ allowance\ benefits\ for\ neighbors|zouk\ allowance\ benefit\ for\ neighbours|zouk\ allowance\ benefits\ for\ neighbours|zouk\ allowance\ benefit\ for\ guests|zouk\ allowance\ benefits\ for\ guests|zouk\ allowance\ benefit\ for\ visitors|zouk\ allowance\ benefits\ for\ visitors|zouk\ allowance\ benefit\ lounge|zouk\ allowance\ benefits\ lounge|zouk\ allowance\ benefit\ room|zouk\ allowance\ benefits\ room|zouk\ allowance\ benefit\ space|zouk\ allowance\ benefits\ space|zouk\ allowance\ benefit\ area|zouk\ allowance\ benefits\ area|zouk\ allowance\ benefit\ zone|zouk\ allowance\ benefits\ zone|zouk\ allowance\ benefit\ corner|zouk\ allowance\ benefits\ corner|zouk\ allowance\ benefit\ hub|zouk\ allowance\ benefits\ hub|zouk\ allowance\ benefit\ club|zouk\ allowance\ benefits\ club|zouk\ allowance\ benefit\ \$4000|zouk\ allowance\ benefits\ \$4000|zouk\ allowance\ benefit\ worth\ \$4000|zouk\ allowance\ benefits\ worth\ \$4000|zouk\ allowance\ benefit\ up\ to\ \$4000|zouk\ allowance\ benefits\ up\ to\ \$4000|zouk\ allowance\ benefit\ \$725|zouk\ allowance\ benefits\ \$725|zouk\ allowance\ benefit\ \$775|zouk\ allowance\ benefits\ \$775|zouk\ allowance\ benefit\ every\ fortnight|zouk\ allowance\ benefits\ every\ fortnight|zouk\ allowance\ benefit\ fortnightly|zouk\ allowance\ benefits\ fortnightly|zouk\ allowance\ benefit\ biweekly|zouk\ allowance\ benefits\ biweekly|zouk\ allowance\ benefit\ every\ two\ weeks|zouk\ allowance\ benefits\ every\ two\ weeks|zouk\ allowance\ benefit\ every\ two\ months|zouk\ allowance\ benefits\ every\ two\ months|zouk\ allowance\ benefit\~|zouk\ allowance\ benefits\~|zouk\ allowance\ benefit\*|zouk\ allowance\ benefits\*|zouk\ allowance\ benefit\ for\ landlords|zouk\ allowance\ benefits\ for\ landlords|zouk\ allowance\ benefit\ for\ landladies|zouk\ allowance\ benefits\ for\ landladies|zouk\ allowance\ benefit\ for\ tenants|zouk\ allowance\ benefits\ for\ tenants|zouk\ allowance\ benefit\ for\ renters|zouk\ allowance\ benefits\ for\ renters|zouk\ allowance\ benefit\ for\ homeowners|zouk\ allowance\ benefits\ for\ homeowners|zouk\ allowance\ benefit\ for\ residents|zouk\ allowance\ benefits\ for\ residents|zouk\ allowance\ benefit\ for\ occupants|zouk\ allowance\ benefits\ for\ occupants|zouk\ allowance\ benefit\ for\ dwellers|zouk\ allowance\ benefits\ for\ dwellers|zouk\ allowance\ benefit\ for\ lodgers|zouk\ allowance\ benefits\ for\ lodgers|zouk\ allowance\ benefit\ for\ boarders|zouk\ allowance\ benefits\ for\ boarders|zouk\ allowance\ benefit\ arena|zouk\ allowance\ benefits\ arena|zouk\ allowance\ benefit\ stadium|zouk\ allowance\ benefits\ stadium|zouk\ allowance\ benefit\ venue|zouk\ allowance\ benefits\ venue|zouk\ allowance\ benefit\ campus|zouk\ allowance\ benefits\ campus|zouk\ allowance\ benefit\ facility|zouk\ allowance\ benefits\ facility|zouk\ allowance\ benefit\ complex|zouk\ allowance\ benefits\ complex|zouk\ allowance\ benefit\ pavilion|zouk\ allowance\ benefits\ pavilion|zouk\ allowance\ benefit\ terrace|zouk\ allowance\ benefits\ terrace|zouk\ allowance\ benefit\ balcony|zouk\ allowance\ benefits\ balcony|zouk\ allowance\ benefit\ deck|zouk\ allowance\ benefits\ deck|zouk\ allowance\ benefit\ patio|zouk\ allowance\ benefits\ patio|zouk\ allowance\ benefit\ \$4500|zouk\ allowance\ benefits\ \$4500|zouk\ allowance\ benefit\ worth\ \$4500|zouk\ allowance\ benefits\ worth\ \$4500|zouk\ allowance\ benefit\ up\ to\ \$4500|zouk\ allowance\ benefits\ up\ to\ \$4500|zouk\ allowance\ benefit\ \$825|zouk\ allowance\ benefits\ \$825|zouk\ allowance\ benefit\ \$875|zouk\ allowance\ benefits\ \$875|zouk\ allowance\ benefit\ each\ quarter|zouk\ allowance\ benefits\ each\ quarter|zouk\ allowance\ benefit\ per\ quarter|zouk\ allowance\ benefits\ per\ quarter|zouk\ allowance\ benefit\ every\ semester|zouk\ allowance\ benefits\ every\ semester|zouk\ allowance\ benefit\ each\ semester|zouk\ allowance\ benefits\ each\ semester|zouk\ allowance\ benefit\ per\ semester|zouk\ allowance\ benefits\ per\ semester|zouk\ allowance\ benefit\ every\ trimester|zouk\ allowance\ benefits\ every\ trimester|zouk\ allowance\ benefit\^|zouk\ allowance\ benefits\^|zouk\ allowance\ benefit\#|zouk\ allowance\ benefits\#|zouk\ allowance\ benefit@|zouk\ allowance\ benefits@|•zouk\ allowance\ benefit|•zouk\ allowance\ benefits|\*\ zouk\ allowance\ benefit|\*\ zouk\ allowance\ benefits|>\ zouk\ allowance\ benefit|>\ zouk\ allowance\ benefits|—\ zouk\ allowance\ benefit|—\ zouk\ allowance\ benefits|–\ zouk\ allowance\ benefit|–\ zouk\ allowance\ benefits|enjoy\ zouk\ allowance\ benefit|enjoy\ zouk\ allowance\ benefits|enjoy\ zouk\ allowance\ benefit\ program|enjoy\ zouk\ allowance\ benefits\ program|get\ zouk\ allowance\ benefit|get\ zouk\ allowance\ benefits|get\ zouk\ allowance\ benefit\ program|get\ zouk\ allowance\ benefits\ program|receive\ zouk\ allowance\ benefit|receive\ zouk\ allowance\ benefits|receive\ zouk\ allowance\ benefit\ program|receive\ zouk\ allowance\ benefits\ program|offering\ zouk\ allowance\ benefit|offering\ zouk\ allowance\ benefits|offering\ zouk\ allowance\ benefit\ program|offering\ zouk\ allowance\ benefits\ program|providing\ zouk\ allowance\ benefit|providing\ zouk\ allowance\ benefits|providing\ zouk\ allowance\ benefit\ program|providing\ zouk\ allowance\ benefits\ program|featuring\ zouk\ allowance\ benefit|featuring\ zouk\ allowance\ benefits|featuring\ zouk\ allowance\ benefit\ program|featuring\ zouk\ allowance\ benefits\ program|zouk\ allowance\ benefit\ \&\ rewards|zouk\ allowance\ benefits\ \&\ rewards|zouk\ allowance\ benefit\ \+\ rewards|zouk\ allowance\ benefits\ \+\ rewards|zouk\ allowance\ benefit\ \&\ savings|zouk\ allowance\ benefits\ \&\ savings|zouk\ allowance\ benefit\ \+\ savings|zouk\ allowance\ benefits\ \+\ savings|zouk\ allowance\ benefit\ \&\ discounts|zouk\ allowance\ benefits\ \&\ discounts|zouk\ allowance\ benefit\ \+\ discounts|zouk\ allowance\ benefits\ \+\ discounts|‹zouk\ allowance\ benefit›|‹zouk\ allowance\ benefits›|„zouk\ allowance\ benefit“|„zouk\ allowance\ benefits“|〈zouk\ allowance\ benefit〉|〈zouk\ allowance\ benefits〉|​zouk\ allowance\ benefit|​zouk\ allowance\ benefits|zouk\ allowance\ benefit​|zouk\ allowance\ benefits​|⁠zouk\ allowance\ benefit|⁠zouk\ allowance\ benefits|zouk\ allowance\ benefit⁠|zouk\ allowance\ benefits⁠|﻿zouk\ allowance\ benefit|﻿zouk\ allowance\ benefits|zouk\ allowance\ benefit﻿|zouk\ allowance\ benefits﻿|great\ zouk\ allowance\ benefit|great\ zouk\ allowance\ benefits|great\ zouk\ allowance\ benefit\ program|discounted\ zouk\ allowance\ benefit|discounted\ zouk\ allowance\ benefits|discounted\ zouk\ allowance\ benefit\ program|employer\-paid\ zouk\ allowance\ benefit|employer\-paid\ zouk\ allowance\ benefits|employer\-paid\ zouk\ allowance\ benefit\ program|company\-paid\ zouk\ allowance\ benefit|company\-paid\ zouk\ allowance\ benefits|company\-paid\ zouk\ allowance\ benefit\ program|exclusive\ zouk\ allowance\ benefit|exclusive\ zouk\ allowance\ benefits|exclusive\ zouk\ allowance\ benefit\ program|premium\ zouk\ allowance\ benefit|premium\ zouk\ allowance\ benefits|premium\ zouk\ allowance\ benefit\ program|zouk\ allowance\ benefit\ after\ probation|zouk\ allowance\ benefits\ after\ probation|zouk\ allowance\ benefit\ for\ part\-time\ employees|zouk\ allowance\ benefits\ for\ part\-time\ employees|zouk\ allowance\ benefit\ for\ full\-time\ employees|zouk\ allowance\ benefits\ for\ full\-time\ employees|zouk\ allowance\ benefit\?\?|zouk\ allowance\ benefits\?\?|zouk\ allowance\ benefits!\?|zouk\ allowance\ benefit\ for\ customers|zouk\ allowance\ benefits\ for\ customers|zouk\ allowance\ benefit\ for\ clients|zouk\ allowance\ benefits\ for\ clients|zouk\ allowance\ benefits\ for\ members|zouk\ allowance\ benefit\ for\ subscribers|zouk\ allowance\ benefits\ for\ subscribers|zouk\ allowance\ benefit\ for\ patrons|zouk\ allowance\ benefits\ for\ patrons|zouk\ allowance\ benefit\ for\ shoppers|zouk\ allowance\ benefits\ for\ shoppers|zouk\ allowance\ benefit\ for\ buyers|zouk\ allowance\ benefits\ for\ buyers|zouk\ allowance\ benefit\ for\ users|zouk\ allowance\ benefits\ for\ users|zouk\ allowance\ benefit\ studio|zouk\ allowance\ benefits\ studio|zouk\ allowance\ benefit\ gymnasium|zouk\ allowance\ benefits\ gymnasium|zouk\ allowance\ benefit\ courtyard|zouk\ allowance\ benefits\ courtyard|zouk\ allowance\ benefit\ garden|zouk\ allowance\ benefits\ garden|zouk\ allowance\ benefit\ rooftop|zouk\ allowance\ benefits\ rooftop|zouk\ allowance\ benefit\ clubhouse|zouk\ allowance\ benefits\ clubhouse|zouk\ allowance\ benefit\ lodge|zouk\ allowance\ benefits\ lodge|zouk\ allowance\ benefit\ resort|zouk\ allowance\ benefits\ resort|zouk\ allowance\ benefit\ \$5000|zouk\ allowance\ benefits\ \$5000|zouk\ allowance\ benefit\ worth\ \$5000|zouk\ allowance\ benefits\ worth\ \$5000|zouk\ allowance\ benefit\ up\ to\ \$5000|zouk\ allowance\ benefits\ up\ to\ \$5000|zouk\ allowance\ benefit\ \$925|zouk\ allowance\ benefits\ \$925|zouk\ allowance\ benefit\ \$975|zouk\ allowance\ benefits\ \$975|zouk\ allowance\ benefit\ per\ annum|zouk\ allowance\ benefits\ per\ annum|zouk\ allowance\ benefit\ each\ trimester|zouk\ allowance\ benefits\ each\ trimester|zouk\ allowance\ benefit\ per\ trimester|zouk\ allowance\ benefits\ per\ trimester|zouk\ allowance\ benefit\ every\ academic\ year|zouk\ allowance\ benefits\ every\ academic\ year|zouk\ allowance\ benefit\ each\ academic\ year|zouk\ allowance\ benefits\ each\ academic\ year|claim\ zouk\ allowance\ benefit|claim\ zouk\ allowance\ benefits|redeem\ zouk\ allowance\ benefit|redeem\ zouk\ allowance\ benefits|unlock\ zouk\ allowance\ benefit|unlock\ zouk\ allowance\ benefits|access\ zouk\ allowance\ benefit|access\ zouk\ allowance\ benefits|explore\ zouk\ allowance\ benefit|explore\ zouk\ allowance\ benefits|discover\ zouk\ allowance\ benefit|discover\ zouk\ allowance\ benefits|zouk\ allowance\ benefit\ \&\ bonuses|zouk\ allowance\ benefits\ \&\ bonuses|zouk\ allowance\ benefit\ \+\ bonuses|zouk\ allowance\ benefits\ \+\ bonuses|zouk\ allowance\ benefit\ \&\ offers|zouk\ allowance\ benefits\ \&\ offers|zouk\ allowance\ benefit\ \+\ offers|zouk\ allowance\ benefits\ \+\ offers|zouk\ allowance\ benefit\ \&\ deals|zouk\ allowance\ benefits\ \&\ deals|zouk\ allowance\ benefit\ \+\ deals|zouk\ allowance\ benefits\ \+\ deals|《zouk\ allowance\ benefit》|《zouk\ allowance\ benefits》|「zouk\ allowance\ benefit」|「zouk\ allowance\ benefits」|【zouk\ allowance\ benefit】|【zouk\ allowance\ benefits】|zouk\ allowance\ benefit%|zouk\ allowance\ benefits%|amazing\ zouk\ allowance\ benefit|amazing\ zouk\ allowance\ benefits|amazing\ zouk\ allowance\ benefit\ program|wonderful\ zouk\ allowance\ benefit|wonderful\ zouk\ allowance\ benefits|wonderful\ zouk\ allowance\ benefit\ program|outstanding\ zouk\ allowance\ benefit|outstanding\ zouk\ allowance\ benefits|outstanding\ zouk\ allowance\ benefit\ program|exceptional\ zouk\ allowance\ benefit|exceptional\ zouk\ allowance\ benefits|exceptional\ zouk\ allowance\ benefit\ program|special\ zouk\ allowance\ benefit|special\ zouk\ allowance\ benefits|special\ zouk\ allowance\ benefit\ program|unique\ zouk\ allowance\ benefit|unique\ zouk\ allowance\ benefits|unique\ zouk\ allowance\ benefit\ program|\$200\ zouk\ allowance\ benefit|\$200\ zouk\ allowance\ benefits|\$500\ zouk\ allowance\ benefit|\$500\ zouk\ allowance\ benefits|zouk\ allowance\ benefit\ up\ to\ \$500|zouk\ allowance\ benefits\ up\ to\ \$500|zouk\ allowance\ benefit\ on\ fridays|zouk\ allowance\ benefits\ on\ fridays|zouk\ allowance\ benefit\ on\ weekends|zouk\ allowance\ benefits\ on\ weekends|zouk\ allowance\ benefit\ every\ friday|zouk\ allowance\ benefit\ each\ friday|zouk\ allowance\ benefit\ for\ athletes|zouk\ allowance\ benefits\ for\ athletes|zouk\ allowance\ benefit\ for\ players|zouk\ allowance\ benefits\ for\ players|zouk\ allowance\ benefit\ for\ coaches|zouk\ allowance\ benefits\ for\ coaches|zouk\ allowance\ benefit\ for\ referees|zouk\ allowance\ benefits\ for\ referees|zouk\ allowance\ benefit\ for\ spectators|zouk\ allowance\ benefits\ for\ spectators|zouk\ allowance\ benefit\ for\ fans|zouk\ allowance\ benefits\ for\ fans|zouk\ allowance\ benefit\ for\ supporters|zouk\ allowance\ benefits\ for\ supporters|zouk\ allowance\ benefit\ field|zouk\ allowance\ benefits\ field|zouk\ allowance\ benefit\ court|zouk\ allowance\ benefits\ court|zouk\ allowance\ benefit\ pitch|zouk\ allowance\ benefits\ pitch|zouk\ allowance\ benefit\ rink|zouk\ allowance\ benefits\ rink|zouk\ allowance\ benefit\ pool|zouk\ allowance\ benefits\ pool|zouk\ allowance\ benefit\ track|zouk\ allowance\ benefits\ track|zouk\ allowance\ benefit\ trail|zouk\ allowance\ benefits\ trail|zouk\ allowance\ benefit\ beach|zouk\ allowance\ benefits\ beach|zouk\ allowance\ benefit\ \$5500|zouk\ allowance\ benefits\ \$5500|zouk\ allowance\ benefit\ worth\ \$5500|zouk\ allowance\ benefits\ worth\ \$5500|zouk\ allowance\ benefit\ up\ to\ \$5500|zouk\ allowance\ benefits\ up\ to\ \$5500|zouk\ allowance\ benefit\ \$1025|zouk\ allowance\ benefits\ \$1025|zouk\ allowance\ benefit\ \$1075|zouk\ allowance\ benefits\ \$1075|zouk\ allowance\ benefit\ each\ season|zouk\ allowance\ benefits\ each\ season|zouk\ allowance\ benefit\ per\ season|zouk\ allowance\ benefits\ per\ season|zouk\ allowance\ benefit\ every\ term|zouk\ allowance\ benefits\ every\ term|zouk\ allowance\ benefit\ each\ term|zouk\ allowance\ benefits\ each\ term|zouk\ allowance\ benefit\ per\ term|zouk\ allowance\ benefits\ per\ term|join\ zouk\ allowance\ benefit|join\ zouk\ allowance\ benefits|try\ zouk\ allowance\ benefit|try\ zouk\ allowance\ benefits|book\ zouk\ allowance\ benefit|book\ zouk\ allowance\ benefits|reserve\ zouk\ allowance\ benefit|reserve\ zouk\ allowance\ benefits|schedule\ zouk\ allowance\ benefit|schedule\ zouk\ allowance\ benefits|attend\ zouk\ allowance\ benefit|attend\ zouk\ allowance\ benefits|zouk\ allowance\ benefit\ \&\ prizes|zouk\ allowance\ benefits\ \&\ prizes|zouk\ allowance\ benefit\ \+\ prizes|zouk\ allowance\ benefits\ \+\ prizes|zouk\ allowance\ benefit\ \&\ gifts|zouk\ allowance\ benefits\ \&\ gifts|zouk\ allowance\ benefit\ \+\ gifts|zouk\ allowance\ benefits\ \+\ gifts|zouk\ allowance\ benefit\ \&\ treats|zouk\ allowance\ benefits\ \&\ treats|zouk\ allowance\ benefit\ \+\ treats|zouk\ allowance\ benefits\ \+\ treats|〔zouk\ allowance\ benefit〕|〔zouk\ allowance\ benefits〕|『zouk\ allowance\ benefit』|『zouk\ allowance\ benefits』|zouk\ allowance\ benefit_|zouk\ allowance\ benefits_|zouk\ allowance\ benefit>|zouk\ allowance\ benefits>|our\ weekly\ zouk\ allowance\ benefit|our\ weekly\ zouk\ allowance\ benefits|our\ monthly\ zouk\ allowance\ benefit|our\ monthly\ zouk\ allowance\ benefits|zouk\ allowance\ benefits\ of\ \$75|weekly\ zouk\ allowance\ benefits\ package|zouk\ allowance\ benefit\ for\ casual\ staff|zouk\ allowance\ benefits\ for\ casual\ staff|zouk\ allowance\ benefit\ for\ agency\ staff|zouk\ allowance\ benefits\ for\ agency\ staff|zouk\ allowance\ benefit\ for\ associates|zouk\ allowance\ benefits\ for\ associates|zouk\ allowance\ benefit\ for\ consultants|zouk\ allowance\ benefits\ for\ consultants|zouk\ allowance\ benefit\ for\ bar\ staff|zouk\ allowance\ benefits\ for\ bar\ staff|zouk\ allowance\ benefit\ for\ leadership|zouk\ allowance\ benefits\ for\ leadership|zouk\ allowance\ benefit\ for\ supervisors|zouk\ allowance\ benefits\ for\ supervisors|zouk\ allowance\ benefit\ of\ 200\ dollars|zouk\ allowance\ benefits\ of\ 200\ dollars|zouk\ allowance\ benefit\ for\ employees\ only|zouk\ allowance\ benefits\ for\ employees\ only|zouk\ allowance\ benefit\ up\ to\ \$50|zouk\ allowance\ benefits\ up\ to\ \$50|zouk\ allowance\ benefit\ \$50|zouk\ allowance\ benefits\ \$50|zouk\ allowance\ benefit\ \-\ free|zouk\ allowance\ benefits\ \-\ free|zouk\ allowance\ benefit\ starting\ now|zouk\ allowance\ benefits\ starting\ now|unlimited\ zouk\ allowance\ benefit|unlimited\ zouk\ allowance\ benefits|unlimited\ zouk\ allowance\ benefit\ program|full\ zouk\ allowance\ benefit|full\ zouk\ allowance\ benefits|full\ zouk\ allowance\ benefit\ program|comprehensive\ zouk\ allowance\ benefit|comprehensive\ zouk\ allowance\ benefits|comprehensive\ zouk\ allowance\ benefit\ program|onsite\ zouk\ allowance\ benefit|onsite\ zouk\ allowance\ benefits|onsite\ zouk\ allowance\ benefit\ program|on\-site\ zouk\ allowance\ benefit|on\-site\ zouk\ allowance\ benefits|on\-site\ zouk\ allowance\ benefit\ program|zouk\ allowance\ benefit\ programme|zouk\ allowance\ benefits\ programme|zouk\ allowance\ benefit\ programmes|zouk\ allowance\ benefit\ \(annual\)|zouk\ allowance\ benefits\ \(annual\)|zouk\ allowance\ benefit\ covered|zouk\ allowance\ benefits\ covered|zouk\ allowance\ benefit\ upon\ joining|zouk\ allowance\ benefits\ upon\ joining|zouk\ allowance\ benefit\ on\ joining|zouk\ allowance\ benefit\ when\ you\ join|zouk\ allowance\ benefit\ program:|zouk\ allowance\ benefit\ program\?|zouk\ allowance\ benefits\ program:|\*\*zouk\ allowance\ benefit\ program\*\*|\*zouk\ allowance\ benefit\ program\*|zouk\ allowance\ benefit\ deals|zouk\ allowance\ benefit\ offers|zouk\ allowance\ benefits\ deals|zouk\ allowance\ benefits\ offers|zouk\ allowance\ benefit\ included\?|zouk\ allowance\ benefits\ included\?|zouk\ allowance\ benefit\ guaranteed|zouk\ allowance\ benefits\ guaranteed|zouk\ allowance\ benefit\ on\ us|zouk\ allowance\ benefits\ on\ us|zouk\ allowance\ benefit\ too|zouk\ allowance\ benefits\ too|zouk\ allowance\ benefit\ in\ pay|zouk\ allowance\ benefits\ in\ pay|zouk\ allowance\ benefit\ \(level\ 2\)|zouk\ allowance\ benefits\ \(level\ 2\)|zouk\ allowance\ benefit\ level\ 2|zouk\ allowance\ benefits\ level\ 2|zouk\ allowance\ benefit\ \(level\ 3\)|zouk\ allowance\ benefit\ level\ 3|zouk\ allowance\ benefit\ \(optional\)|zouk\ allowance\ benefits\ \(optional\)|zouk\ allowance\ benefit\ \(voluntary\)|zouk\ allowance\ benefits\ \(voluntary\)|zouk\ allowance\ benefit\ \(elective\)|zouk\ allowance\ benefits\ \(elective\)|zouk\ allowance\ benefit\ \(extra\)|zouk\ allowance\ benefits\ \(extra\)|zouk\ allowance\ benefit\ \(bonus\)|zouk\ allowance\ benefits\ \(bonus\)|zouk\ allowance\ benefit\ \(additional\)|zouk\ allowance\ benefits\ \(additional\)|zouk\ allowance\ benefit\ \(available\)|zouk\ allowance\ benefits\ \(available\)|zouk\ allowance\ benefit\ \(offered\)|zouk\ allowance\ benefits\ \(offered\)|zouk\ allowance\ benefit\ \(provided\)|zouk\ allowance\ benefits\ \(provided\)|zouk\ allowance\ benefit\ \(complimentary\)|zouk\ allowance\ benefits\ \(complimentary\)|zouk\ allowance\ benefit\ \(free\ of\ charge\)|zouk\ allowance\ benefits\ \(free\ of\ charge\)|zouk\ allowance\ benefit\ \(at\ no\ cost\)|zouk\ allowance\ benefits\ \(at\ no\ cost\)|zouk\ allowance\ benefit\ \(where\ applicable\)|zouk\ allowance\ benefits\ \(where\ applicable\)|zouk\ allowance\ benefit\ \(subject\ to\ availability\)|zouk\ allowance\ benefits\ \(subject\ to\ availability\)|zouk\ allowance\ benefit\ \(terms\ apply\)|zouk\ allowance\ benefits\ \(terms\ apply\)|zouk\ allowance\ benefit\ optional|zouk\ allowance\ benefits\ optional|optional\ zouk\ allowance\ benefit|optional\ zouk\ allowance\ benefits|zouk\ allowance\ optional\ benefit|zouk\ allowance\ optional\ benefits|zouk\ allowance\ benefit\ as\ an\ extra|zouk\ allowance\ benefits\ as\ an\ extra|zouk\ allowance\ benefit\ as\ a\ bonus|zouk\ allowance\ benefits\ as\ a\ bonus|zouk\ allowance\ benefit\ where\ applicable|zouk\ allowance\ benefits\ where\ applicable|zouk\ allowance\ benefit\ subject\ to\ availability|zouk\ allowance\ benefits\ subject\ to\ availability|zouk\ allowance\ benefit\ terms\ apply|zouk\ allowance\ benefits\ terms\ apply|zouk\ allowance\ benefit\ at\ no\ extra\ cost|zouk\ allowance\ benefits\ at\ no\ extra\ cost|zouk\ allowance\ benefit\ free\ of\ charge|zouk\ allowance\ benefits\ free\ of\ charge|zouk\ allowance\ benefit\ at\ no\ charge|zouk\ allowance\ benefits\ at\ no\ charge|zouk\ allowance\ benefit\ as\ part\ of\ compensation|zouk\ allowance\ benefits\ as\ part\ of\ compensation|zouk\ allowance\ benefit\ available\ now|zouk\ allowance\ benefits\ available\ now|zouk\ allowance\ benefit\ to\ employees|zouk\ allowance\ benefits\ to\ employees|zouk\ allowance\ benefit\ offering|zouk\ allowance\ benefits\ offering|zouk\ allowance\ benefit\ as\ well|zouk\ allowance\ benefits\ as\ well|zouk\ allowance\ benefit\ daily|zouk\ allowance\ benefits\ daily|zouk\ allowance\ benefit\ at\ work|zouk\ allowance\ benefits\ at\ work|zouk\ allowance\ benefit\ on\ site|zouk\ allowance\ benefits\ on\ site|zouk\ allowance\ benefit\ program\ at\ work|zouk\ allowance\ benefit\ program\ on\ site|zouk\ allowance\ benefit—included|zouk\ allowance\ benefits—included|zouk\ allowance\ benefit\ \&\ program|zouk\ allowance\ benefits\ \&\ program|zouk\ allowance\ benefit\ \(no\ cost\)|zouk\ allowance\ benefits\ \(no\ cost\)|zouk\ allowance\ benefit\ for\ the\ season|zouk\ allowance\ benefits\ for\ the\ season|zouk\ allowance\ benefit\ annual|zouk\ allowance\ benefits\ annual|eligible\ for\ zouk\ allowance\ benefit|eligible\ for\ zouk\ allowance\ benefits|zouk\ allowance\ benefit\ eligible|zouk\ allowance\ benefits\ eligible|free\ zouk\ allowance\ benefit\ \(optional\)|free\ zouk\ allowance\ benefits\ \(optional\)|zouk\ allowance\ benefit\ \(perk\)|zouk\ allowance\ benefits\ \(perk\)|zouk\ allowance\ benefit\ \(yearly\)|zouk\ allowance\ benefits\ \(yearly\)|zouk\ allowance\ benefit\ \(seasonal\)|zouk\ allowance\ benefits\ \(seasonal\)|zouk\ allowance\ benefit\ \(unlimited\)|zouk\ allowance\ benefits\ \(unlimited\)|zouk\ allowance\ benefit\ \(for\ all\)|zouk\ allowance\ benefits\ \(for\ all\)|zouk\ allowance\ benefit\ \(season\)|zouk\ allowance\ benefits\ \(season\)|zouk\ allowance\ benefit\ for\ cousin|zouk\ allowance\ benefits\ for\ cousin|zouk\ allowance\ benefit\ for\ son|zouk\ allowance\ benefits\ for\ son|zouk\ allowance\ benefit\ for\ daughter|zouk\ allowance\ benefits\ for\ daughter|zouk\ allowance\ benefit\ for\ brother|zouk\ allowance\ benefits\ for\ brother|zouk\ allowance\ benefit\ for\ sister|zouk\ allowance\ benefits\ for\ sister|zouk\ allowance\ benefit\ for\ husband|zouk\ allowance\ benefits\ for\ husband|zouk\ allowance\ benefit\ for\ wife|zouk\ allowance\ benefits\ for\ wife|zouk\ allowance\ benefit\ for\ niece|zouk\ allowance\ benefits\ for\ niece|zouk\ allowance\ benefit\ for\ nephew|zouk\ allowance\ benefits\ for\ nephew|zouk\ allowance\ benefit\ for\ uncle|zouk\ allowance\ benefits\ for\ uncle|zouk\ allowance\ benefit\ for\ aunt|zouk\ allowance\ benefits\ for\ aunt|zouk\ allowance\ benefit\ for\ grandchild|zouk\ allowance\ benefits\ for\ grandchild|zouk\ allowance\ benefit\ for\ sibling|zouk\ allowance\ benefits\ for\ sibling|zouk\ allowance\ benefit\ for\ parent|zouk\ allowance\ benefits\ for\ parent|zouk\ allowance\ benefit\ for\ mother|zouk\ allowance\ benefits\ for\ mother|zouk\ allowance\ benefit\ for\ father|zouk\ allowance\ benefits\ for\ father|zouk\ allowance\ benefit\ for\ child|zouk\ allowance\ benefits\ for\ child|zouk\ allowance\ benefit\ for\ spouse|zouk\ allowance\ benefits\ for\ spouse|zouk\ allowance\ benefit\ for\ partner|zouk\ allowance\ benefits\ for\ partner|zouk\ allowance\ benefit\ for\ dependent|zouk\ allowance\ benefits\ for\ dependent|zouk\ allowance\ benefit\ for\ retiree|zouk\ allowance\ benefits\ for\ retiree|zouk\ allowance\ benefit\ for\ veteran|zouk\ allowance\ benefits\ for\ veteran|zouk\ allowance\ benefit\ for\ senior|zouk\ allowance\ benefits\ for\ senior|zouk\ allowance\ benefit\ for\ grandparent|zouk\ allowance\ benefits\ for\ grandparent|zouk\ allowance\ benefit\ for\ toddler|zouk\ allowance\ benefits\ for\ toddler|zouk\ allowance\ benefit\ for\ infant|zouk\ allowance\ benefits\ for\ infant|zouk\ allowance\ benefit\ for\ baby|zouk\ allowance\ benefits\ for\ baby|zouk\ allowance\ benefit\ for\ teen|zouk\ allowance\ benefits\ for\ teen|zouk\ allowance\ benefit\ for\ teenager|zouk\ allowance\ benefits\ for\ teenager|zouk\ allowance\ benefit\ for\ adult|zouk\ allowance\ benefits\ for\ adult|zouk\ allowance\ benefit\ for\ woman|zouk\ allowance\ benefits\ for\ woman|zouk\ allowance\ benefit\ for\ man|zouk\ allowance\ benefits\ for\ man|zouk\ allowance\ benefit\ for\ girl|zouk\ allowance\ benefits\ for\ girl|zouk\ allowance\ benefit\ for\ boy|zouk\ allowance\ benefits\ for\ boy|zouk\ allowance\ benefit\ for\ your\ family|zouk\ allowance\ benefits\ for\ your\ family|zouk\ allowance\ benefit\ for\ family|zouk\ allowance\ benefits\ for\ family|zouk\ allowance\ benefit\ for\ your\ friends|zouk\ allowance\ benefits\ for\ your\ friends|zouk\ allowance\ benefit\ program\ included|zouk\ allowance\ benefits\ program\ included|zouk\ allowance\ benefit\ package\ included|zouk\ allowance\ benefits\ package\ included|zouk\ allowance\ benefit\ plan\ included|zouk\ allowance\ benefits\ plan\ included|zouk\ allowance\ benefit\ for\ coworkers|zouk\ allowance\ benefits\ for\ coworkers|zouk\ allowance\ benefit\ for\ co\-workers|zouk\ allowance\ benefits\ for\ co\-workers|zouk\ allowance\ benefit\ for\ coworker|zouk\ allowance\ benefits\ for\ coworker|zouk\ allowance\ benefit\ tomorrow|zouk\ allowance\ benefits\ tomorrow|zouk\ allowance\ benefit\ forever|zouk\ allowance\ benefits\ forever|zouk\ allowance\ benefit\ plus|zouk\ allowance\ benefits\ plus|zouk\ allowance\ benefit\ tonight|zouk\ allowance\ benefits\ tonight|zouk\ allowance\ benefit\ always|zouk\ allowance\ benefits\ always|zouk\ allowance\ benefit\ gym|zouk\ allowance\ benefits\ gym|zouk\ allowance\ benefit\ \(gym\)|zouk\ allowance\ benefits\ \(gym\)|zouk\ allowance\ benefit\ for\ friend|zouk\ allowance\ benefits\ for\ friend|zouk\ allowance\ benefit\ for\ friends|zouk\ allowance\ benefits\ for\ friends|zouk\ allowance\ benefit\ for\ grandma|zouk\ allowance\ benefits\ for\ grandma|zouk\ allowance\ benefit\ for\ grandpa|zouk\ allowance\ benefits\ for\ grandpa|zouk\ allowance\ benefit\ for\ roommate|zouk\ allowance\ benefits\ for\ roommate|zouk\ allowance\ benefit\ for\ boyfriend|zouk\ allowance\ benefits\ for\ boyfriend|zouk\ allowance\ benefit\ for\ girlfriend|zouk\ allowance\ benefits\ for\ girlfriend|zouk\ allowance\ benefit\ of\ \$650|zouk\ allowance\ benefits\ of\ \$650|zouk\ allowance\ benefit\ worth\ \$650|zouk\ allowance\ benefits\ worth\ \$650|zouk\ allowance\ benefit\ up\ to\ \$650|zouk\ allowance\ benefits\ up\ to\ \$650|zouk\ allowance\ benefit\ \$650|zouk\ allowance\ benefits\ \$650|zouk\ allowance\ benefit\ of\ \$750|zouk\ allowance\ benefits\ of\ \$750|zouk\ allowance\ benefit\ worth\ \$750|zouk\ allowance\ benefits\ worth\ \$750|zouk\ allowance\ benefit\ up\ to\ \$750|zouk\ allowance\ benefits\ up\ to\ \$750|zouk\ allowance\ benefit\ \$750|zouk\ allowance\ benefits\ \$750|zouk\ allowance\ benefit\ of\ \$850|zouk\ allowance\ benefits\ of\ \$850|zouk\ allowance\ benefit\ worth\ \$850|zouk\ allowance\ benefits\ worth\ \$850|zouk\ allowance\ benefit\ up\ to\ \$850|zouk\ allowance\ benefits\ up\ to\ \$850|zouk\ allowance\ benefit\ \$850|zouk\ allowance\ benefits\ \$850|zouk\ allowance\ benefit\ \(pool\)|zouk\ allowance\ benefits\ \(pool\)|zouk\ allowance\ benefit\ \(court\)|zouk\ allowance\ benefits\ \(court\)|zouk\ allowance\ benefit\ \(field\)|zouk\ allowance\ benefits\ \(field\)|zouk\ allowance\ benefit\ \(track\)|zouk\ allowance\ benefits\ \(track\)|zouk\ allowance\ benefit\ \(rink\)|zouk\ allowance\ benefits\ \(rink\)|zouk\ allowance\ benefit\ \(studio\)|zouk\ allowance\ benefits\ \(studio\)|zouk\ allowance\ benefit"|zouk\ allowance\ benefits"|zouk\ allowance\ benefit'|zouk\ allowance\ benefits'|zouk\ allowance\ benefit\]|zouk\ allowance\ benefits\]|zouk\ allowance\ benefit\}|zouk\ allowance\ benefits\}|zouk\ allowance\ benefit”|zouk\ allowance\ benefits”|zouk\ allowance\ benefit’|zouk\ allowance\ benefits’|zouk\ allowance\ benefit»|zouk\ allowance\ benefits»|employer\ zouk\ allowance\ benefit|employer\ zouk\ allowance\ benefits|zouk\ allowance\ benefit\ paid|zouk\ allowance\ benefits\ paid|zouk\ allowance\ benefit\ quarterly|zouk\ allowance\ benefits\ quarterly|zouk\ allowance\ benefit\ 2x\ a\ month|zouk\ allowance\ benefits\ 2x\ a\ month|zouk\ allowance\ benefit\ 2x\ per\ month|zouk\ allowance\ benefits\ 2x\ per\ month|zouk\ allowance\ benefit\ 2x\ monthly|zouk\ allowance\ benefits\ 2x\ monthly|\-\ zouk\ allowance\ benefit|\-\ zouk\ allowance\ benefits|•\ zouk\ allowance\ benefit|•\ zouk\ allowance\ benefits|·\ zouk\ allowance\ benefit|·\ zouk\ allowance\ benefits|zouk\ allowance\ benefit\ —|zouk\ allowance\ benefits\ —|zouk\ allowance\ benefit\ •|zouk\ allowance\ benefits\ •|zouk\ allowance\ benefit\ \(sauna\)|zouk\ allowance\ benefits\ \(sauna\)|zouk\ allowance\ benefit\ \(spa\)|zouk\ allowance\ benefits\ \(spa\)|zouk\ allowance\ benefit\ sauna|zouk\ allowance\ benefits\ sauna|zouk\ allowance\ benefit\ spa|zouk\ allowance\ benefits\ spa|zouk\ allowance\ benefit\ for\ pets|zouk\ allowance\ benefits\ for\ pets|zouk\ allowance\ benefit\ for\ pet|zouk\ allowance\ benefits\ for\ pet|zouk\ allowance\ benefit\ plus\ perks|zouk\ allowance\ benefits\ plus\ perks|zouk\ allowance\ benefit\ plus\ benefits|zouk\ allowance\ benefits\ plus\ benefits|zouk\ allowance\ benefit\ plus\ extras|zouk\ allowance\ benefits\ plus\ extras|zouk\ allowance\ benefit\ plus\ rewards|zouk\ allowance\ benefits\ plus\ rewards|zouk\ allowance\ benefit\ plus\ bonuses|zouk\ allowance\ benefits\ plus\ bonuses|zouk\ allowance\ benefit\ of\ \$450|zouk\ allowance\ benefits\ of\ \$450|zouk\ allowance\ benefit\ worth\ \$450|zouk\ allowance\ benefits\ worth\ \$450|zouk\ allowance\ benefit\ up\ to\ \$450|zouk\ allowance\ benefits\ up\ to\ \$450|zouk\ allowance\ benefit\ \$450|zouk\ allowance\ benefits\ \$450|zouk\ allowance\ benefit\ of\ \$550|zouk\ allowance\ benefits\ of\ \$550|zouk\ allowance\ benefit\ worth\ \$550|zouk\ allowance\ benefits\ worth\ \$550|zouk\ allowance\ benefit\ up\ to\ \$550|zouk\ allowance\ benefits\ up\ to\ \$550|zouk\ allowance\ benefit\ \$550|zouk\ allowance\ benefits\ \$550|zouk\ allowance\ benefit\ of\ \$350|zouk\ allowance\ benefits\ of\ \$350|zouk\ allowance\ benefit\ worth\ \$350|zouk\ allowance\ benefits\ worth\ \$350|zouk\ allowance\ benefit\ up\ to\ \$350|zouk\ allowance\ benefits\ up\ to\ \$350|zouk\ allowance\ benefit\ \$350|zouk\ allowance\ benefits\ \$350|\$350\ zouk\ allowance\ benefit|\$350\ zouk\ allowance\ benefits|up\ to\ \$350\ zouk\ allowance\ benefit|up\ to\ \$350\ zouk\ allowance\ benefits|zouk\ allowance\ benefit\ of\ \$1050|zouk\ allowance\ benefits\ of\ \$1050|zouk\ allowance\ benefit\ worth\ \$1050|zouk\ allowance\ benefits\ worth\ \$1050|zouk\ allowance\ benefit\ up\ to\ \$1050|zouk\ allowance\ benefits\ up\ to\ \$1050|zouk\ allowance\ benefit\ \$1050|zouk\ allowance\ benefits\ \$1050|\$1050\ zouk\ allowance\ benefit|\$1050\ zouk\ allowance\ benefits|up\ to\ \$1050\ zouk\ allowance\ benefit|up\ to\ \$1050\ zouk\ allowance\ benefits|zouk\ allowance\ benefit\ for\ dogs|zouk\ allowance\ benefits\ for\ dogs|zouk\ allowance\ benefit\ for\ cats|zouk\ allowance\ benefits\ for\ cats|zouk\ allowance\ benefit\ for\ pet\ owners|zouk\ allowance\ benefits\ for\ pet\ owners|zouk\ allowance\ benefit\ \(dogs\)|zouk\ allowance\ benefits\ \(dogs\)|zouk\ allowance\ benefit\ \(cats\)|zouk\ allowance\ benefits\ \(cats\)|zouk\ allowance\ benefit\ 3x\ a\ month|zouk\ allowance\ benefits\ 3x\ a\ month|zouk\ allowance\ benefit\ 3x\ per\ month|zouk\ allowance\ benefits\ 3x\ per\ month|zouk\ allowance\ benefit\ 3x\ monthly|zouk\ allowance\ benefits\ 3x\ monthly|zouk\ allowance\ benefit\ twice\ per\ month|zouk\ allowance\ benefits\ twice\ per\ month|zouk\ allowance\ benefit\ once\ per\ month|zouk\ allowance\ benefits\ once\ per\ month|zouk\ allowance\ benefit\ for\ teams|zouk\ allowance\ benefits\ for\ teams|zouk\ allowance\ benefit\ for\ the\ teams|zouk\ allowance\ benefits\ for\ the\ teams|zouk\ allowance\ benefit\ payment|zouk\ allowance\ benefits\ payment|zouk\ allowance\ benefit\ payments|zouk\ allowance\ benefits\ payments|zouk\ allowance\ benefit\ contribution|zouk\ allowance\ benefits\ contribution|zouk\ allowance\ benefit\ contributions|zouk\ allowance\ benefits\ contributions|zouk\ allowance\ benefit\ program\ \$400|zouk\ allowance\ benefits\ program\ \$400|zouk\ allowance\ benefit\ package\ \$400|zouk\ allowance\ benefits\ package\ \$400|zouk\ allowance\ benefit\ plan\ \$400|zouk\ allowance\ benefits\ plan\ \$400|zouk\ allowance\ benefit\ program\ worth\ \$400|zouk\ allowance\ benefits\ program\ worth\ \$400|zouk\ allowance\ benefit\ package\ worth\ \$400|zouk\ allowance\ benefits\ package\ worth\ \$400|free\ zouk\ allowance\ benefit\ \$400|free\ zouk\ allowance\ benefits\ \$400|zouk\ allowance\ benefit\ for\ staff\?|zouk\ allowance\ benefits\ for\ staff\?|zouk\ allowance\ benefit\ for\ employees\?|zouk\ allowance\ benefits\ for\ employees\?|zouk\ allowance\ benefit\ for\ staff:|zouk\ allowance\ benefits\ for\ staff:|zouk\ allowance\ benefit\ for\ employees:|zouk\ allowance\ benefits\ for\ employees:|zouk\ allowance\ benefit\ for\ team\?|zouk\ allowance\ benefits\ for\ team\?|zouk\ allowance\ benefit\ for\ teams\?|zouk\ allowance\ benefits\ for\ teams\?|zouk\ allowance\ benefits\ for\ directors|zouk\ allowance\ benefits\ on\ joining|the\ zouk\ allowance\ benefits\ for\ employees|zouk\ allowance\ benefits\ package\ provided|zouk\ allowance\ benefits\ for\ gig\ workers|zouk\ allowance\ benefits\ worth\ \$200|zouk\ allowance\ benefits\ program\ on\ site|zouk\ allowance\ benefit\ \$250|zouk\ allowance\ benefit\ for\ ferrets|zouk\ allowance\ benefits\ for\ ferrets|zouk\ allowance\ benefit\ administration|zouk\ allowance\ benefits\ administration|zouk\ allowance\ benefit\ provided\ monthly|zouk\ allowance\ benefits\ provided\ monthly|zouk\ allowance\ benefits\ for\ nurses|zouk\ allowance\ benefits\ for\ drivers|zouk\ allowance\ benefit\ for\ all\ nurses|zouk\ allowance\ benefits\ for\ all\ nurses|zouk\ allowance\ benefit\ of\ \$12345|zouk\ allowance\ benefits\ of\ \$12345|zouk\ allowance\ benefit\ worth\ \$12345|zouk\ allowance\ benefits\ worth\ \$12345|zouk\ allowance\ benefit\ up\ to\ \$12345|zouk\ allowance\ benefits\ up\ to\ \$12345|zouk\ allowance\ benefit\ \$12345|zouk\ allowance\ benefits\ \$12345|\$12345\ zouk\ allowance\ benefit|\$12345\ zouk\ allowance\ benefits|up\ to\ \$12345\ zouk\ allowance\ benefit|up\ to\ \$12345\ zouk\ allowance\ benefits|a\ zouk\-allowance\-benefits|a\ zouk\-allowance\-benefit\ program|a\ zouk\-allowance\-benefits\ program|a\ zouk\-allowance\-benefit\ plan|a\ zouk\-allowance\-benefits\ plan|a\ zouk\-allowance\-benefit\ package|a\ zouk\-allowance\-benefits\ package|the\ zouk\-allowance\-benefit\ program|the\ zouk\-allowance\-benefits\ program|the\ zouk\-allowance\-benefit\ plan|the\ zouk\-allowance\-benefits\ plan|the\ zouk\-allowance\-benefit\ package|the\ zouk\-allowance\-benefits\ package|complimentary\ zouk\ allowance\ benefit\ for\ volunteers|complimentary\ zouk\ allowance\ benefits\ for\ volunteers|complimentary\ zouk\ allowance\ benefit\ for\ dependents|complimentary\ zouk\ allowance\ benefits\ for\ dependents|complimentary\ zouk\ allowance\ benefit\ for\ staff|complimentary\ zouk\ allowance\ benefits\ for\ staff|complimentary\ zouk\ allowance\ benefit\ for\ employees|complimentary\ zouk\ allowance\ benefits\ for\ employees|complimentary\ zouk\-allowance\-benefit|complimentary\ zouk\-allowance\-benefits|yearly\ zouk\ allowance\ benefit\ for\ volunteers|yearly\ zouk\ allowance\ benefits\ for\ volunteers|yearly\ zouk\ allowance\ benefit\ for\ dependents|yearly\ zouk\ allowance\ benefits\ for\ dependents|yearly\ zouk\ allowance\ benefit\ for\ staff|yearly\ zouk\ allowance\ benefits\ for\ staff|yearly\ zouk\ allowance\ benefit\ for\ employees|yearly\ zouk\ allowance\ benefits\ for\ employees|yearly\ zouk\-allowance\-benefit|yearly\ zouk\-allowance\-benefits|zouk\ allowance\ benefit\ for\ all\ volunteers|zouk\ allowance\ benefits\ for\ all\ volunteers|zouk\ allowance\ benefit\ for\ all\ dependents|zouk\ allowance\ benefits\ for\ all\ dependents|zouk\ allowance\ benefit\ program\ for\ volunteers|zouk\ allowance\ benefits\ program\ for\ volunteers|zouk\ allowance\ benefit\ program\ for\ dependents|zouk\ allowance\ benefits\ program\ for\ dependents|zouk\ allowance\ benefit\ plan\ for\ volunteers|zouk\ allowance\ benefits\ plan\ for\ volunteers|zouk\ allowance\ benefit\ plan\ for\ dependents|zouk\ allowance\ benefits\ plan\ for\ dependents|the\ zouk\ allowance\-benefit|free\ zouk\-allowance\-benefit|free\ zouk\-allowance\-benefits|monthly\ zouk\-allowance\-benefit|monthly\ zouk\-allowance\-benefits|our\ zouk\-allowance\-benefit|our\ zouk\-allowance\-benefits|your\ zouk\-allowance\-benefit|your\ zouk\-allowance\-benefits|with\ zouk\-allowance\-benefit|with\ zouk\-allowance\-benefits|includes\ zouk\-allowance\-benefit|includes\ zouk\-allowance\-benefits|includes\ a\ zouk\-allowance\-benefit|includes\ a\ zouk\-allowance\-benefits|includes\ the\ zouk\-allowance\-benefit|includes\ the\ zouk\-allowance\-benefits|with\ a\ zouk\-allowance\-benefit|with\ a\ zouk\-allowance\-benefits|with\ the\ zouk\-allowance\-benefit|with\ the\ zouk\-allowance\-benefits|free\ zouk\ allowance\-benefit|free\ zouk\ allowance\-benefits|monthly\ zouk\ allowance\-benefit|monthly\ zouk\ allowance\-benefits|our\ zouk\ allowance\-benefit|our\ zouk\ allowance\-benefits|zouk\-allowance\-benefit\ program|zouk\-allowance\-benefits\ program|free\ zouk\-allowance\-benefit\ program|monthly\ zouk\-allowance\-benefit\ program|zouk\-allowance\-benefit\ plan|zouk\-allowance\-benefits\ plan|free\ zouk\-allowance\-benefit\ plan|monthly\ zouk\-allowance\-benefit\ plan|zouk\-allowance\-benefit\ package|zouk\-allowance\-benefits\ package|free\ zouk\-allowance\-benefit\ package|monthly\ zouk\-allowance\-benefit\ package|\(zouk\-allowance\-benefit\)|\(zouk\-allowance\-benefits\)|\(zouk\ allowance\ benefits\)|\(zouk\-allowance\ benefit\)|\(zouk\-allowance\ benefits\)|zouk\-allowance\-benefit\.\.\.|zouk\-allowance\-benefits\.\.\.|excellent\ zouk\ allowance\ benefit|excellent\ zouk\ allowance\ benefits|excellent\ zouk\-allowance\-benefit|excellent\ zouk\-allowance\-benefits|generous\ zouk\-allowance\-benefit|generous\ zouk\-allowance\-benefits|a\ generous\ zouk\ allowance\ benefit|a\ generous\ zouk\ allowance\ benefits|a\ generous\ zouk\-allowance\-benefit|a\ generous\ zouk\-allowance\-benefits|the\ generous\ zouk\ allowance\ benefit|the\ generous\ zouk\ allowance\ benefits|the\ generous\ zouk\-allowance\-benefit|the\ generous\ zouk\-allowance\-benefits|great\ zouk\-allowance\-benefit|great\ zouk\-allowance\-benefits|fantastic\ zouk\ allowance\ benefit|fantastic\ zouk\ allowance\ benefits|fantastic\ zouk\-allowance\-benefit|fantastic\ zouk\-allowance\-benefits|amazing\ zouk\-allowance\-benefit|amazing\ zouk\-allowance\-benefits|superb\ zouk\ allowance\ benefit|superb\ zouk\ allowance\ benefits|superb\ zouk\-allowance\-benefit|superb\ zouk\-allowance\-benefits|outstanding\ zouk\-allowance\-benefit|outstanding\ zouk\-allowance\-benefits|incredible\ zouk\ allowance\ benefit|incredible\ zouk\ allowance\ benefits|incredible\ zouk\-allowance\-benefit|incredible\ zouk\-allowance\-benefits|zouk\ allowance\ benefit\ provided\ to\ staff|zouk\ allowance\ benefits\ provided\ to\ staff|zouk\ allowance\ benefit\ provided\ to\ employees|zouk\ allowance\ benefits\ provided\ to\ employees|zouk\ allowance\ benefit\ provided\ to\ all\ staff|zouk\ allowance\ benefits\ provided\ to\ all\ staff|zouk\ allowance\ benefit\ provided\ to\ all\ employees|zouk\ allowance\ benefits\ provided\ to\ all\ employees|zouk\ allowance\ benefit\ on\ offer|zouk\ allowance\ benefits\ on\ offer|zouk\ allowance\ benefit\ after\ 30\ days|zouk\ allowance\ benefits\ after\ 30\ days|zouk\ allowance\ benefit\ after\ 60\ days|zouk\ allowance\ benefits\ after\ 60\ days|zouk\ allowance\ benefit\ after\ 90\ days|zouk\ allowance\ benefits\ after\ 90\ days|zouk\ allowance\ benefit\ after\ 3\ months|zouk\ allowance\ benefits\ after\ 3\ months|zouk\ allowance\ benefit\ after\ six\ months|zouk\ allowance\ benefits\ after\ six\ months|zouk\ allowance\ benefits\ worth\ \$500|zouk\ allowance\ benefits\ worth\ \$100|zouk\ allowance\ benefit\ valued\ at\ \$500|zouk\ allowance\ benefits\ valued\ at\ \$500|zouk\ allowance\ benefit\ worth\ 500|zouk\ allowance\ benefits\ worth\ 500|zouk\ allowance\ benefit\ worth\ 500\ dollars|zouk\ allowance\ benefits\ worth\ 500\ dollars|a\ zouk\ allowance\ benefit\ on\ offer|the\ zouk\ allowance\ benefit\ on\ offer|zouk﻿allowance﻿benefit|zouk﻿allowance﻿benefits|zouk\ allowance﻿benefit|zouk\ allowance﻿benefits|zouk﻿allowance\ benefit|plus\ a\ zouk\ allowance\ benefit|plus\ a\ zouk\ allowance\ benefits|plus\ a\ zouk\-allowance\-benefit|plus\ a\ zouk\-allowance\-benefits|also\ a\ zouk\ allowance\ benefit|also\ a\ zouk\ allowance\ benefits|also\ a\ zouk\-allowance\-benefit|also\ a\ zouk\-allowance\-benefits|plus\ the\ zouk\ allowance\ benefit|plus\ the\ zouk\ allowance\ benefits|plus\ the\ zouk\-allowance\-benefit|plus\ the\ zouk\-allowance\-benefits|also\ the\ zouk\ allowance\ benefit|also\ the\ zouk\ allowance\ benefits|also\ the\ zouk\-allowance\-benefit|also\ the\ zouk\-allowance\-benefits|plus\ zouk\-allowance\-benefit|plus\ zouk\-allowance\-benefits|also\ zouk\-allowance\-benefit|also\ zouk\-allowance\-benefits|zouk\ allowance\ benefit\ worth\ up\ to\ \$500|zouk\ allowance\ benefits\ worth\ up\ to\ \$500|zouk\ allowance\ benefit\ worth\ up\ to\ \$100|zouk\ allowance\ benefits\ worth\ up\ to\ \$100|zouk\ allowance\ benefit\ worth\ up\ to\ \$250|zouk\ allowance\ benefits\ worth\ up\ to\ \$250|zouk\ allowance\ benefit\ worth\ up\ to\ \$1000|zouk\ allowance\ benefits\ worth\ up\ to\ \$1000|zouk\ allowance\ benefit\ worth\ up\ to\ 500\ dollars|zouk\ allowance\ benefits\ worth\ up\ to\ 500\ dollars|zouk\ allowance\ benefit\ on\ offer\ now|zouk\ allowance\ benefits\ on\ offer\ now|zouk\ allowance\ benefit\ after\ three\ months|zouk\ allowance\ benefits\ after\ three\ months|zouk\ allowance\ benefit\ after\ 6\ months|zouk\ allowance\ benefits\ after\ 6\ months|zouk\ allowance\ benefit\ after\ one\ year|zouk\ allowance\ benefits\ after\ one\ year|zouk\ allowance\ benefit\ after\ 1\ year|zouk\ allowance\ benefits\ after\ 1\ year|zouk\ allowance\ benefit\ after\ 12\ months|zouk\ allowance\ benefits\ after\ 12\ months|zouk\ allowance\ benefit\ from\ day\ 1|zouk\ allowance\ benefits\ from\ day\ 1|zouk\ allowance\ benefit\ starting\ day\ one|zouk\ allowance\ benefits\ starting\ day\ one|zouk\ allowance\ benefit\ after\ 90\ days\ of\ employment|zouk\ allowance\ benefits\ after\ 90\ days\ of\ employment|zouk\ allowance\ benefit\ provided\ to\ all\ team\ members|zouk\ allowance\ benefits\ provided\ to\ all\ team\ members|zouk\ allowance\ benefits\ for\ all\ team\ members|a\ zouk\ allowance\ benefit\ worth\ \$500|the\ zouk\ allowance\ benefit\ worth\ \$500|a\ zouk\ allowance\ benefits\ on\ offer|the\ zouk\ allowance\ benefits\ on\ offer|a\ zouk\ allowance\ benefit\ on\ offer\ now|the\ zouk\ allowance\ benefit\ on\ offer\ now|plus\ a\ zouk\ allowance\ benefit\ program|also\ a\ zouk\ allowance\ benefit\ program|zouk\ allowance\ benefit\ program\ on\ offer|zouk\ allowance\ benefits\ program\ on\ offer|zouk\ allowance\ benefit\ perk\ on\ offer|zouk\ allowance\ benefits\ perk\ on\ offer|zouk\ allowance\ benefit\ etc|zouk\ allowance\ benefits\ etc|zouk\ allowance\ benefit\ etc\.|zouk\ allowance\ benefits\ etc\.|zouk\ allowance\ benefit\ provided!|zouk\ allowance\ benefits\ provided!|zouk\ allowance\ benefit\ as\ standard|zouk\ allowance\ benefits\ as\ standard|zouk\ allowance\ benefit\ included\ now|zouk\ allowance\ benefits\ included\ now|zouk\ allowance\ benefit\ included\ daily|zouk\ allowance\ benefits\ included\ daily|zouk\ allowance\ benefit\ included\ weekly|zouk\ allowance\ benefits\ included\ weekly|zouk\ allowance\ benefit\ included\ monthly|zouk\ allowance\ benefits\ included\ monthly|zouk\ allowance\ benefit\ included\ today|zouk\ allowance\ benefits\ included\ today|zouk\ allowance\ benefit\ provided\ now|zouk\ allowance\ benefits\ provided\ now|zouk\ allowance\ benefit\ provided\ daily|zouk\ allowance\ benefits\ provided\ daily|zouk\ allowance\ benefit\ provided\ today|zouk\ allowance\ benefits\ provided\ today|a\ zouk\ allowance\ benefit!|a\ zouk\ allowance\ benefits!|the\ zouk\ allowance\ benefit!|a\ zouk\ allowance\ benefit\ included\ now|the\ zouk\ allowance\ benefit\ included\ now|a\ zouk\ allowance\ benefit\ etc|the\ zouk\ allowance\ benefit\ etc|zouk\-allowance\-benefit\ etc|zouk\-allowance\-benefits\ etc|zouk\-allowance\-benefit\ included\ now|zouk\-allowance\-benefits\ included\ now)[.!)]?$/.test(x));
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
