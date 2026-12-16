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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:waacking\ pass\ benefit|waacking\ pass\ benefit\ program|waacking\ pass\ provided\ benefit|waacking\ pass\ allowance\ benefit|waacking\ pass\ stipend\ benefit|waacking\ pass\ coverage\ benefit|waacking\ pass\ perk\ benefit\ program|waacking\ pass\ access\ benefit\ program|waacking\ pass\ benefit\ provided|employee\ waacking\ pass\ benefit|waacking\ pass\ benefit\ program\ provided|waacking\ pass\ benefits|waacking\ pass\ benefit\ included|waacking\ pass\ benefit\ package|includes\ waacking\ pass\ benefit|free\ waacking\ pass\ benefit|waacking\ pass\ benefit\-program|waacking\-pass\ benefit\-program|waacking\ pass\ benefit\ plan|waacking\ pass\ benefit\ offered|waacking\ pass\ benefits\ program|waacking\ pass\-benefit|waacking\-pass\ benefit|waacking\-pass\-benefit|waacking\ pass\-benefit\ program|waacking\ pass\ benefits\ package|employee\ waacking\ pass\ benefits|waacking\ pass\ benefits\ included|waacking\-pass\ benefits|waacking\ pass\ benefits\ plan|waacking\ pass\ benefits\ offered|includes\ waacking\ pass\ benefits|free\ waacking\ pass\ benefits|a\ waacking\ pass\ benefit|the\ waacking\ pass\ benefit|\(waacking\ pass\ benefit\)|waacking\ pass\ benefit\?|waacking\ pass\ benefit:|waacking\ pass\ benefits\ program\ provided|waacking–pass\ benefit|a\ waacking\ pass\ benefits|the\ waacking\ pass\ benefits|free\ waacking\ pass\ benefits\ program|includes\ waacking\ pass\ benefit\ program|free\ waacking\ pass\ benefit\ program|waacking\ pass\ benefit\ available|waacking\ pass\ benefits\ available|employee\ waacking\ pass\ benefits\ program|our\ waacking\ pass\ benefit|with\ waacking\ pass\ benefit|waacking\ pass–benefit|waacking\ pass\ benefit\ for\ employees|waacking\ pass\ benefits\ for\ employees|waacking\ pass\ benefit\ for\ all\ employees|waacking\ pass\ benefits\ for\ all\ employees|waacking\ pass\ benefit\ for\ staff|waacking\ pass\ benefits\ for\ staff|waacking\ pass\ benefit\ for\ all\ staff|waacking\ pass\ benefits\ for\ all\ staff|waacking—pass\ benefit|waacking\ pass—benefit|waacking—pass\ benefits|waacking\ pass—benefits|waacking–pass\ benefits|waacking\ pass–benefits|waacking\ pass\-benefits|waacking\-pass\-benefits|waacking\ pass\-benefits\ program|waacking\-pass\ benefits\ program|waacking\-pass\ benefit\ program|waacking\-pass\ benefit\ plan|waacking\-pass\ benefits\ plan|waacking\ pass\ benefit\ programs|waacking\ pass\ benefits\ programs|waacking\ pass\ benefits\-program|waacking–pass\ benefit\ program|waacking—pass\ benefit\ program|a\ waacking\ pass\ benefit\ program|the\ waacking\ pass\ benefit\ program|a\ waacking\ pass\ benefits\ program|waacking–pass–benefit|waacking–pass–benefits|waacking—pass—benefit|waacking\ pass\ benefit\ for\ team|waacking\ pass\ benefits\ for\ team|waacking\ pass\ benefit\ for\ the\ team|waacking\ pass\ benefits\ for\ the\ team|including\ waacking\ pass\ benefit|including\ waacking\ pass\ benefits|includes\ a\ waacking\ pass\ benefit|includes\ the\ waacking\ pass\ benefit|including\ a\ waacking\ pass\ benefit|including\ the\ waacking\ pass\ benefit|your\ waacking\ pass\ benefit|waacking\ pass\ benefit\ packages|waacking\ pass\ benefit\ plans|waacking\ pass\ benefits\ packages|waacking\ pass\ benefits\ plans|waacking\ pass\ benefit\ for\ everyone|waacking\ pass\ benefits\ for\ everyone|waacking\ pass\ benefit\ for\ members|waacking\ pass\ benefit\ for\ workers|waacking—pass—benefits|waacking\ pass\ benefit\ for\ team\ members|waacking\ pass\ benefits\ for\ team\ members|waacking\ pass\ benefit\ for\ colleagues|waacking\ pass\ benefits\ for\ colleagues|waacking\ pass\ benefit\ for\ teammates|waacking\ pass\ benefits\ for\ teammates|waacking\ pass\ benefits\ for\ workers|waacking\ pass\ benefit\ for\ all\ workers|waacking\ pass\ benefit\ for\ personnel|waacking\ pass\ benefits\ for\ personnel|waacking\ pass\ benefits\ for\ all\ workers|waacking\ pass\ benefit\ for\ all\ colleagues|waacking\ pass\ benefit\ for\ all\ teammates|waacking\ pass\ benefits\ for\ all\ teammates|waacking\ pass\ benefit\ for\ all\ personnel|waacking\ pass\ benefits\ for\ all\ personnel|waacking\ pass\ benefits\ for\ all\ members|waacking\ pass\ benefit\ for\ all\ members|waacking\ pass\ benefit\ program\ for\ employees|waacking\ pass\ benefits\ program\ for\ employees|waacking\ pass\ benefit\ plan\ for\ staff|waacking\ pass\ benefits\ plan\ for\ staff|waacking\ pass\ benefit\ program\ for\ staff|waacking\ pass\ benefit\ plan\ for\ employees|waacking\ pass\ benefits\ program\ for\ staff|waacking\ pass\ benefits\ plan\ for\ employees|waacking\ pass\ benefit\ for\ our\ staff|waacking\ pass\ benefits\ for\ our\ staff|waacking\ pass\ benefit\ for\ our\ team|waacking\ pass\ benefits\ for\ our\ team|waacking\ pass\ benefit\ for\ our\ employees|employee\ waacking\ pass\ benefit\ program|employee\ waacking\ pass\ benefit\ plan|employees\ waacking\ pass\ benefit\ program|staff\ waacking\ pass\ benefit\ program|monthly\ waacking\ pass\ benefit|monthly\ waacking\ pass\ benefits|monthly\ waacking\ pass\ benefit\ program|monthly\ waacking\ pass\ benefits\ program|monthly\ waacking\ pass\ benefit\ plan|monthly\ waacking\ pass\ benefits\ plan|free\ waacking\ pass\ benefit\ plan|free\ waacking\ pass\ benefits\ plan|waacking\ pass\ benefit\ plan\ provided|waacking\ pass\ benefits\ plan\ provided|waacking\ pass\ benefit\ package\ provided|our\ waacking\ pass\ benefits|waacking\-pass\ benefit\ for\ staff|waacking\-pass\ benefits\ for\ staff|waacking\-pass\ benefit\ for\ employees|waacking\-pass\ benefit\ for\ team|waacking\-pass\ benefit\ for\ all\ employees|waacking\-pass\ benefit\ for\ all\ staff|waacking\ pass\ benefit\ for\ contractors|waacking\ pass\ benefits\ for\ contractors|waacking\ pass\ benefit\ scheme|waacking\ pass\ benefits\ scheme|a\ waacking\-pass\-benefit|a\ waacking\-pass\ benefit|a\ waacking\ pass\-benefit|the\ waacking\-pass\-benefit|the\ waacking\-pass\ benefits|the\ waacking\ pass\-benefits|the\ waacking\-pass\-benefits|waacking\-pass\ benefits\ programs|waacking\-pass\-benefits\ programs|waacking\ pass\-benefits\ programs|annual\ waacking\ pass\ benefit|annual\ waacking\ pass\ benefits|annual\ waacking\ pass\ benefit\ program|annual\ waacking\ pass\ benefit\ plan|waacking\ pass\ benefit\ for\ interns|waacking\ pass\ benefits\ for\ interns|waacking\ pass\ benefit\ program\ for\ interns|generous\ waacking\ pass\ benefit|generous\ waacking\ pass\ benefits|waacking\ pass\ benefit\ for\ you|waacking\ pass\ benefits\ for\ you|with\ a\ waacking\ pass\ benefit|with\ a\ waacking\ pass\ benefits|waacking\ pass\ benefit\ program\ for\ team|waacking\ pass\ benefits\ program\ for\ team|waacking\ pass\ benefit\ plan\ for\ team|waacking\ pass\ benefits\ plan\ for\ team|waacking\ pass\ benefit\ program\ for\ the\ team|waacking\ pass\ benefit\ plan\ for\ the\ team|waacking\ pass\ benefit\ program\ for\ our\ team|waacking\ pass\ benefit\ plan\ for\ our\ team|waacking\ pass\ benefit\ package\ for\ team|waacking\ pass\ benefits\ package\ for\ team|waacking\ pass\ benefit\ programs\ for\ team|waacking\ pass\ benefit\ plans\ for\ team|waacking\ pass\ benefit\ for\ new\ hires|waacking\ pass\ benefits\ for\ new\ hires|waacking\ pass\ benefit\ program\ for\ new\ hires|quarterly\ waacking\ pass\ benefit|quarterly\ waacking\ pass\ benefits|quarterly\ waacking\ pass\ benefit\ program|quarterly\ waacking\ pass\ benefit\ plan|waacking\ passs\ benefit|waacking\ passs\ benefits|waacking\ pass\ benefit\ monthly|waacking\ pass\ benefits\ monthly|wellness\ waacking\ pass\ benefit|waacking\ pass\ benefit\.\.\.|waacking\ pass\ benefit\ program\ for\ all\ employees|waacking\ pass\ benefit\ plan\ for\ all\ staff|waacking\ pass\ benefit\ package\ for\ employees|waacking\ pass\ benefit\ program\ for\ contractors|waacking\ pass\ benefit\ scheme\ for\ employees|waacking\ pass\ benefit\ for\ all\ team\ members|waacking\ pass\ benefit\ available\ for\ employees|waacking\ pass\ benefit\ included\ for\ staff|waacking\ pass\ benefit\ stipend|waacking\ pass\ benefit\ of\ \$100|waacking\ pass\ benefits\ program\ for\ all\ employees|waacking\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ waacking\ pass\ benefit|free\ monthly\ waacking\ pass\ benefits|monthly\ free\ waacking\ pass\ benefit|free\ weekly\ waacking\ pass\ benefit|free\ annual\ waacking\ pass\ benefit|free\ quarterly\ waacking\ pass\ benefit|weekly\ waacking\ pass\ benefit|weekly\ waacking\ pass\ benefits|daily\ waacking\ pass\ benefit|daily\ waacking\ pass\ benefits|generous\ waacking\ pass\ benefit\ program|generous\ waacking\ pass\ benefits\ program|generous\ waacking\ pass\ benefit\ plan|generous\ waacking\ pass\ benefit\ package|monthly\ waacking\ pass\ benefit\ package|monthly\ waacking\ pass\ benefits\ package|annual\ waacking\ pass\ benefit\ package|quarterly\ waacking\ pass\ benefit\ package|weekly\ waacking\ pass\ benefit\ package|monthly\ waacking\ pass\ stipend\ benefit|waacking\ pass\ benefit\ entitlement|waacking\ pass\ benefits\ entitlement|waacking\ pass\ benefit\ offer|waacking\ pass\ benefits\ offer|waacking\ pass\ benefit\ perk|waacking\ pass\ benefits\ perk|waacking\ pass\ benefit\ available\ for\ staff|waacking\ pass\ benefit\ \(included\)|waacking\ pass\ benefits\ \(included\)|free\ waacking\ pass\ benefit\ for\ staff|free\ waacking\ pass\ benefits\ for\ staff|free\ waacking\ pass\ benefit\ for\ employees|free\ waacking\ pass\ benefits\ for\ employees|free\ waacking\ pass\ benefit\ for\ team|free\ waacking\ pass\ benefit\ for\ all\ staff|free\ waacking\ pass\ benefit\ for\ our\ staff|free\ waacking\ pass\ benefit\ for\ our\ team|our\ waacking\ pass\ benefit\ program|our\ waacking\ pass\ benefits\ program|our\ waacking\ pass\ benefit\ plan|our\ waacking\ pass\ benefits\ plan|our\ waacking\ pass\ benefit\ package|our\ waacking\ pass\ benefits\ package|your\ waacking\ pass\ benefit\ program|your\ waacking\ pass\ benefit\ plan|waacking\ pass\ benefit\ for\ remote\ staff|waacking\ pass\ benefits\ for\ remote\ staff|waacking\ pass\ benefit\ for\ remote\ employees|waacking\ pass\ benefits\ for\ remote\ employees|waacking\ pass\ benefit\ for\ remote\ team|waacking\ pass\ benefit\ for\ remote\ workers|waacking\ pass\ benefit\ for\ remote\ team\ members|remote\ waacking\ pass\ benefit|remote\ waacking\ pass\ benefits|remote\ waacking\ pass\ benefit\ program|waacking\ pass\ benefit\ for\ hybrid\ staff|waacking\ pass\ benefit\ for\ hybrid\ employees|hybrid\ waacking\ pass\ benefit|waacking\ pass\ benefit\ for\ on\-site\ staff|staff\ waacking\ pass\ benefit|staff\ waacking\ pass\ benefits|waacking\ pass\ benefit\ schemes|waacking\ pass\ benefits\ schemes|waacking\ pass\ benefit\ of\ \$50|waacking\ pass\ benefits\ of\ \$50|waacking\ pass\ benefit\ of\ \$25|waacking\ pass\ benefit\ of\ \$200|monthly\ free\ waacking\ pass\ benefits|free\ monthly\ waacking\ pass\ benefit\ program|with\ waacking\ pass\ benefits|with\ the\ waacking\ pass\ benefit|with\ the\ waacking\ pass\ benefits|our\ waacking\ pass\ benefit\ for\ staff|our\ waacking\ pass\ benefits\ for\ staff|our\ waacking\ pass\ benefit\ for\ employees|our\ waacking\ pass\ benefit\ for\ team|your\ waacking\ pass\ benefit\ for\ staff|waacking\ pass\ benefits\ provided|waacking\ pass\ benefit\ provided\ for\ staff|weekly\ waacking\ pass\ benefit\ program|weekly\ waacking\ pass\ benefits\ program|weekly\ waacking\ pass\ benefit\ plan|daily\ waacking\ pass\ benefit\ program|waacking\ pass\ benefit\ for\ part\-timers|waacking\ pass\ benefits\ for\ part\-timers|waacking\ pass\ benefit\ for\ part\-time\ staff|waacking\ pass\ benefit\ for\ full\-time\ staff|complimentary\ waacking\ pass\ benefit|complimentary\ waacking\ pass\ benefits|waacking\ pass\ benefit\ for\ vendors|waacking\ pass\ benefits\ for\ vendors|waacking\ pass\ benefit\ onsite|waacking\ pass\ benefits\ onsite|waacking\ pass\ benefit\ on\-site|waacking\ pass\ benefit\ for\ seasonal\ staff|waacking\ pass\ benefits\ for\ seasonal\ staff|waacking\ pass\ benefit\ for\ temporary\ staff|waacking\ pass\ benefits\ for\ temporary\ staff|waacking\ pass\ benefit\ for\ contract\ staff|waacking\ pass\ benefits\ for\ contract\ staff|waacking\ pass\ benefits\ for\ on\-site\ staff|waacking\ pass\ benefits\ for\ on\-site\ employees|waacking\ pass\ benefits\ for\ hybrid\ staff|waacking\ pass\ benefits\ for\ hybrid\ employees|waacking\ pass\ benefit\ for\ hybrid\ team|waacking\ pass\ benefits\ for\ hybrid\ team|waacking\ pass\ benefits\ for\ remote\ workers|waacking\ pass\ benefit\ for\ on\-site\ team|waacking\ pass\ benefits\ for\ on\-site\ team|waacking\ pass\ benefit\ for\ on\-site\ workers|waacking\ pass\ benefits\ for\ on\-site\ workers|waacking\ pass\ benefit\ included\ for\ everyone|waacking\ pass\ benefits\ included\ for\ everyone|waacking\ pass\ benefit\ \(free\)|waacking\ pass\ benefits\ \(free\)|waacking\ pass\ benefit\ for\ seasonal\ employees|waacking\ pass\ benefit\ for\ temporary\ employees|seasonal\ waacking\ pass\ benefit|temporary\ waacking\ pass\ benefit|waacking\ pass\ benefit\ for\ seasonal\ workers|waacking\ pass\ benefits\ for\ seasonal\ workers|waacking\ pass\ benefit\ for\ contract\ workers|waacking\ pass\ benefits\ for\ contract\ workers|waacking\ pass\ benefit\ for\ hybrid\ workers|waacking\ pass\ benefits\ for\ hybrid\ workers|waacking\ pass\ benefit\ options|waacking\ pass\ benefits\ options|waacking\ pass\ benefit\ option|waacking\ pass\ benefit\ for\ volunteers|waacking\ pass\ benefits\ for\ volunteers|waacking\ pass\ benefits\?|waacking\ pass\ benefits:|waacking\ pass\ benefits\.|waacking\ pass\ benefits!|waacking\ pass\ benefits\)|waacking\ pass\ benefit\ included\ for\ all|employees\ waacking\ pass\ benefit|employees\ waacking\ pass\ benefits|a\ waacking\ pass\ benefit\ for\ employees|a\ waacking\ pass\ benefit\ for\ staff|the\ waacking\ pass\ benefit\ for\ employees|the\ waacking\ pass\ benefit\ for\ staff|waacking\ pass\ benefit\ for\ the\ whole\ team|waacking\ pass\ benefits\ for\ the\ whole\ team|waacking\ pass\ benefit\ for\ everybody|waacking\ pass\ benefits\ for\ everybody|paid\ waacking\ pass\ benefit|paid\ waacking\ pass\ benefits|waacking\ pass\ benefit\ reimbursement|waacking\ pass\ benefits\ reimbursement|waacking\ pass\ benefit\ for\ new\ staff|waacking\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ waacking\ pass\ benefit|includes\ generous\ waacking\ pass\ benefit|waacking\ pass\ benefit\ for\ new\ employees|waacking\ pass\ benefits\ for\ new\ employees|waacking\ pass\ benefit\ for\ all|waacking\ pass\ benefits\ for\ all|waacking\ pass\ benefit\ for\ the\ staff|waacking\ pass\ benefits\ for\ the\ staff|waacking\ pass\ benefit\ for\ the\ employees|waacking\ pass\ benefits\ for\ the\ employees|waacking\ pass\ benefit\ for\ people|waacking\ pass\ benefits\ for\ people|waacking\ pass\ benefit\ for\ the\ office|waacking\ pass\ benefits\ for\ the\ office|offers\ waacking\ pass\ benefit|offers\ waacking\ pass\ benefits|waacking\ pass\ benefit\ at\ no\ cost|waacking\ pass\ benefits\ at\ no\ cost|waacking\ pass\ benefit\ annually|waacking\ pass\ benefits\ annually|waacking\ pass\ benefit\ yearly|waacking\ pass\ benefits\ yearly|waacking\ pass\ benefit\ for\ staff\ members|waacking\ pass\ benefits\ for\ staff\ members|waacking\ pass\ benefit\ of\ \$75|waacking\ pass\ benefit\ of\ \$150|waacking\ pass\ benefit\ of\ \$1000|yearly\ waacking\ pass\ benefit|yearly\ waacking\ pass\ benefits|we\ offer\ a\ waacking\ pass\ benefit|we\ offer\ waacking\ pass\ benefit|waacking\ pass\ benefit\ applies|waacking\ pass\ benefits\ apply|waacking\ pass\ benefit\ eligibility|waacking\ pass\ benefits\ eligibility|waacking\ pass\ benefit\ for\ freelancers|waacking\ pass\ benefits\ for\ freelancers|waacking\ pass\ benefit\ for\ gig\ workers|waacking\ pass\ benefit\ for\ shift\ workers|waacking\ pass\ benefit\ for\ night\ staff|waacking\ pass\ benefit\ for\ weekend\ staff|waacking\ pass\ benefit\ for\ hourly\ staff|waacking\ pass\ benefit\ for\ managers|waacking\ pass\ benefit\ for\ directors|waacking\ pass\ benefit\ for\ drivers|waacking\ pass\ benefit\ for\ nurses|waacking\ pass\ benefit\ for\ trainees|waacking\ pass\ benefit\ for\ part\-time\ workers|waacking\ pass\ benefits\ for\ part\-time\ workers|waacking\ pass\ benefit\ for\ full\-time\ workers|waacking\ pass\ benefits\ for\ full\-time\ workers|waacking\ pass\ benefit\ for\ our\ contractors|waacking\ pass\ benefits\ for\ our\ contractors|waacking\ pass\ benefit\ of\ \$250|waacking\ pass\ benefit\ of\ \$300|waacking\ pass\ benefit\ worth\ \$100|waacking\ pass\ benefit\ worth\ \$500|waacking\ pass\ benefit\ up\ to\ \$100|waacking\ pass\ benefits\ up\ to\ \$100|waacking\ pass\ benefit\ \(monthly\)|waacking\ pass\ benefits\ \(monthly\)|waacking\ pass\ benefit\ \(remote\)|waacking\ pass\ benefit\ \(for\ employees\)|waacking\ pass\ benefit\ subsidy|waacking\ pass\ benefit\ discount|waacking\ pass\ benefit\ voucher|subsidized\ waacking\ pass\ benefit|subsidized\ waacking\ pass\ benefits|company\ waacking\ pass\ benefit|company\ waacking\ pass\ benefits|waacking\ pass\ benefit\ –\ program|waacking\ pass\ benefit\ –\ included|waacking\ pass\ benefit!!|waacking\ pass\ benefits!!|waacking\ pass\ benefit!\?|waacking\ pass\ benefit\ for\ students|waacking\ pass\ benefits\ for\ students|waacking\ pass\ benefit\ for\ learners|waacking\ pass\ benefits\ for\ learners|waacking\ pass\ benefit\ for\ pupils|waacking\ pass\ benefit\ for\ teachers|waacking\ pass\ benefit\ for\ parents|waacking\ pass\ benefit\ for\ graduates|waacking\ pass\ benefit\ for\ alumni|waacking\ pass\ benefit\ for\ a\ student|student\ waacking\ pass\ benefit|student\ waacking\ pass\ benefits|waacking\ pass\ benefit\ credit|waacking\ pass\ benefits\ credit|waacking\ pass\ benefit\ credits|waacking\ pass\ benefit\ worth\ \$250|waacking\ pass\ benefits\ worth\ \$250|waacking\ pass\ benefit\ worth\ \$50|waacking\ pass\ benefit\ worth\ \$200|waacking\ pass\ benefit\ worth\ \$75|waacking\ pass\ benefit\ worth\ \$150|waacking\ pass\ benefit\ of\ \$500|waacking\ pass\ benefits\ of\ \$500|waacking\ pass\ benefit\ up\ to\ \$250|waacking\ pass\ benefits\ up\ to\ \$250|waacking\ pass\ benefit\ allowance|waacking\ pass\ benefits\ allowance|waacking\ pass\ benefit\ cashback|waacking\ pass\ benefit\ rebate|waacking\ pass\ benefit\ refund|waacking\ pass\ benefit\-programs|waacking\ pass\ benefits\-programs|waacking\ pass\ benefit\-plans|waacking\ pass\ benefit\-packages|waacking\ pass\ benefit–program|waacking\ pass\ benefit–programs|waacking\ pass\ benefit–plan|waacking\ pass\ benefit–plans|waacking\ pass\ benefit–package|waacking\ pass\ benefit–packages|waacking\ pass\ benefits–program|waacking\ pass\ benefits–programs|waacking\ pass\ benefit—program|waacking\ pass\ benefit—programs|waacking\ pass\ benefit—plan|waacking\ pass\ benefit—package|waacking\ pass\ benefit\ \(staff\)|waacking\ pass\ benefits\ \(staff\)|waacking\ pass\ benefit\ \(employees\)|waacking\ pass\ benefit\ \(team\)|waacking\ pass\ benefit\ \(all\ staff\)|waacking\ pass\ benefit\ \(everyone\)|waacking\ pass\ benefit\ \(for\ staff\)|no\ waacking\ pass\ benefit|no\ waacking\ pass\ benefits|waacking\ pass\ benefit\ policy|waacking\ pass\ benefits\ policy|waacking\ pass\ benefit\ policies|waacking\ pass\ benefits–plan|waacking\ pass\ benefits–plans|waacking\ pass\ benefits–package|waacking\ pass\ benefits–packages|waacking\ pass\ benefits—program|waacking\ pass\ benefits—programs|waacking\ pass\ benefits—plan|waacking\ pass\ benefits—plans|waacking\ pass\ benefits—package|waacking\ pass\ benefits—packages|waacking\ pass\ benefit—plans|waacking\ pass\ benefit—packages|waacking\ pass\ benefit\-perk|waacking\ pass\ benefit\-perks|waacking\ pass\ benefits\-perk|waacking\ pass\ benefit\-scheme|waacking\ pass\ benefit\-schemes|waacking\ pass\ benefit\-option|waacking\ pass\ benefit\-options|waacking\ pass\ benefit\-policy|waacking\ pass\ benefit\-policies|waacking\ pass\ benefit\-entitlement|waacking\ pass\ benefit\-reimbursement|waacking\ pass\ benefit\-stipend|waacking\ pass\ benefit\-allowance|a\ waacking\ pass\ benefit\ plan|a\ waacking\ pass\ benefit\ plans|a\ waacking\ pass\ benefit\ package|a\ waacking\ pass\ benefit\ packages|a\ waacking\ pass\ benefits\ plan|a\ waacking\ pass\ benefits\ package|a\ waacking\ pass\ benefit\ perk|a\ waacking\ pass\ benefit\ scheme|a\ waacking\ pass\ benefit\ policy|the\ waacking\ pass\ benefit\ plan|the\ waacking\ pass\ benefit\ package|the\ waacking\ pass\ benefits\ plan|the\ waacking\ pass\ benefits\ package|the\ waacking\ pass\ benefit\ perk|the\ waacking\ pass\ benefit\ scheme|waacking\ pass\ benefit\ today|waacking\ pass\ benefits\ today|waacking\ pass\ benefit\ now|waacking\ pass\ benefits\ now|waacking\ pass\ benefit\ plan\ today|waacking\ pass\ benefit\ program\ today|waacking\ pass\ benefit\ of\ \$400|waacking\ pass\ benefits\ of\ \$400|waacking\ pass\ benefit\ worth\ \$400|waacking\ pass\ benefits\ worth\ \$400|waacking\ pass\ benefit\ up\ to\ \$400|waacking\ pass\ benefits\ up\ to\ \$400|waacking\ pass\ benefit\ of\ \$600|waacking\ pass\ benefits\ of\ \$600|waacking\ pass\ benefit\ worth\ \$600|waacking\ pass\ benefits\ worth\ \$600|waacking\ pass\ benefit\ up\ to\ \$600|waacking\ pass\ benefits\ up\ to\ \$600|waacking\ pass\ benefit\ of\ \$800|waacking\ pass\ benefits\ of\ \$800|waacking\ pass\ benefit\ worth\ \$800|waacking\ pass\ benefits\ worth\ \$800|waacking\ pass\ benefit\ up\ to\ \$800|waacking\ pass\ benefits\ up\ to\ \$800|waacking\ pass\ benefit\ for\ dads|waacking\ pass\ benefits\ for\ dads|waacking\ pass\ benefit\ for\ fathers|waacking\ pass\ benefits\ for\ fathers|waacking\ pass\ benefits\ for\ parents|waacking\ pass\ benefit\ for\ crew|waacking\ pass\ benefits\ for\ crew|waacking\ pass\ benefit\ for\ aides|waacking\ pass\ benefits\ for\ aides|waacking\ pass\ benefit\ for\ temps|waacking\ pass\ benefits\ for\ temps|waacking\ pass\ benefit\ for\ helpers|waacking\ pass\ benefits\ for\ helpers|waacking\ pass\ benefit\ for\ apprentices|waacking\ pass\ benefits\ for\ apprentices|waacking\ pass\ benefit\ for\ applicants|waacking\ pass\ benefits\ for\ applicants|waacking\ pass\ benefit\ for\ candidates|waacking\ pass\ benefits\ for\ candidates|waacking\ pass\ benefit\ for\ executives|waacking\ pass\ benefits\ for\ executives|waacking\ pass\ benefit\ bonus|waacking\ pass\ benefits\ bonus|waacking\ pass\ benefit\ grant|waacking\ pass\ benefits\ grant|waacking\ pass\ benefit\ points|waacking\ pass\ benefits\ points|waacking\ pass\ benefit\ reward|waacking\ pass\ benefits\ reward|waacking\ pass\ benefit\ coverage|waacking\ pass\ benefits\ coverage|waacking\ pass\ benefit\ fund|waacking\ pass\ benefits\ fund|waacking\ pass\ benefit\ support|waacking\ pass\ benefits\ support|additional\ waacking\ pass\ benefit|additional\ waacking\ pass\ benefits|extra\ waacking\ pass\ benefit|extra\ waacking\ pass\ benefits|waacking\ pass\ benefit\ \$400|waacking\ pass\ benefits\ \$400|waacking\ pass\ benefit\ \$600|waacking\ pass\ benefits\ \$600|waacking\ pass\ benefit\ \$800|waacking\ pass\ benefits\ \$800|waacking\ pass\ benefit\ \$900|waacking\ pass\ benefits\ \$900|waacking\ pass\ benefit\ of\ \$900|waacking\ pass\ benefits\ of\ \$900|waacking\ pass\ benefit\ worth\ \$900|waacking\ pass\ benefits\ worth\ \$900|waacking\ pass\ benefit\ up\ to\ \$900|waacking\ pass\ benefits\ up\ to\ \$900|waacking\ pass\ benefit\ for\ moms|waacking\ pass\ benefits\ for\ moms|waacking\ pass\ benefit\ for\ mothers|waacking\ pass\ benefits\ for\ mothers|waacking\ pass\ benefit\ for\ kids|waacking\ pass\ benefits\ for\ kids|waacking\ pass\ benefit\ for\ children|waacking\ pass\ benefits\ for\ children|waacking\ pass\ benefit\ for\ seniors|waacking\ pass\ benefits\ for\ seniors|waacking\ pass\ benefit\ for\ retirees|waacking\ pass\ benefits\ for\ retirees|waacking\ pass\ benefit\ for\ veterans|waacking\ pass\ benefits\ for\ veterans|waacking\ pass\ benefit\ for\ spouses|waacking\ pass\ benefits\ for\ spouses|waacking\ pass\ benefit\ for\ partners|waacking\ pass\ benefits\ for\ partners|waacking\ pass\ benefit\ for\ families|waacking\ pass\ benefits\ for\ families|waacking\ pass\ benefit\ for\ dependents|waacking\ pass\ benefits\ for\ dependents|waacking\ pass\ benefit\ card|waacking\ pass\ benefits\ card|waacking\ pass\ benefit\ pass|waacking\ pass\ benefits\ pass|waacking\ pass\ benefit\ access|waacking\ pass\ benefits\ access|waacking\ pass\ benefit\ entry|waacking\ pass\ benefits\ entry|waacking\ pass\ benefit\ \$1000|waacking\ pass\ benefits\ \$1000|waacking\ pass\ benefit\ worth\ \$1000|waacking\ pass\ benefits\ worth\ \$1000|waacking\ pass\ benefit\ up\ to\ \$1000|waacking\ pass\ benefits\ up\ to\ \$1000|waacking\ pass\ benefit\ \$125|waacking\ pass\ benefits\ \$125|waacking\ pass\ benefit\ \$175|waacking\ pass\ benefits\ \$175|waacking\ pass\ benefit\ for\ grandparents|waacking\ pass\ benefits\ for\ grandparents|waacking\ pass\ benefit\ for\ toddlers|waacking\ pass\ benefits\ for\ toddlers|waacking\ pass\ benefit\ for\ infants|waacking\ pass\ benefits\ for\ infants|waacking\ pass\ benefit\ for\ babies|waacking\ pass\ benefits\ for\ babies|waacking\ pass\ benefit\ for\ teens|waacking\ pass\ benefits\ for\ teens|waacking\ pass\ benefit\ for\ teenagers|waacking\ pass\ benefits\ for\ teenagers|waacking\ pass\ benefit\ for\ adults|waacking\ pass\ benefits\ for\ adults|waacking\ pass\ benefit\ for\ women|waacking\ pass\ benefits\ for\ women|waacking\ pass\ benefit\ for\ men|waacking\ pass\ benefits\ for\ men|waacking\ pass\ benefit\ for\ girls|waacking\ pass\ benefits\ for\ girls|waacking\ pass\ benefit\ for\ boys|waacking\ pass\ benefits\ for\ boys|waacking\ pass\ benefit\ ticket|waacking\ pass\ benefits\ ticket|waacking\ pass\ benefits\ voucher|waacking\ pass\ benefit\ membership|waacking\ pass\ benefits\ membership|waacking\ pass\ benefit\ subscription|waacking\ pass\ benefits\ subscription|waacking\ pass\ benefit\ \$1500|waacking\ pass\ benefits\ \$1500|waacking\ pass\ benefit\ worth\ \$1500|waacking\ pass\ benefits\ worth\ \$1500|waacking\ pass\ benefit\ up\ to\ \$1500|waacking\ pass\ benefits\ up\ to\ \$1500|waacking\ pass\ benefit\ \$225|waacking\ pass\ benefits\ \$225|waacking\ pass\ benefit\ \$275|waacking\ pass\ benefits\ \$275|waacking\ pass\ benefit\ is\ included|waacking\ pass\ benefits\ are\ included|waacking\ pass\ benefit\ is\ provided|waacking\ pass\ benefits\ are\ provided|waacking\ pass\ benefit\ \-\ included|waacking\ pass\ benefits\ \-\ included|waacking\ pass\ benefit\ \-\ provided|waacking\ pass\ benefits\ \-\ provided|a\ monthly\ waacking\ pass\ benefit|a\ monthly\ waacking\ pass\ benefits|the\ monthly\ waacking\ pass\ benefit|waacking\ pass\ benefit\ per\ month|waacking\ pass\ benefits\ per\ month|waacking\ pass\ benefit\ per\ year|waacking\ pass\ benefits\ per\ year|waacking\ pass\ benefit\ \(worth\ \$100\)|waacking\ pass\ benefits\ \(worth\ \$100\)|waacking\ pass\ benefit\ \&\ more|waacking\ pass\ benefits\ \&\ more|waacking\ pass\ benefit\ from\ day\ one|waacking\ pass\ benefits\ from\ day\ one|waacking\ pass\ benefit\ for\ every\ employee|waacking\ pass\ benefits\ for\ every\ employee|waacking\ pass\ benefit\ for\ each\ employee|waacking\ pass\ benefits\ for\ each\ employee|waacking\ pass\ benefit\ for\ every\ worker|waacking\ pass\ benefits\ for\ every\ worker|waacking\ pass\ benefit\ for\ each\ worker|waacking\ pass\ benefits\ for\ each\ worker|waacking\ pass\ benefit\ for\ employee|waacking\ pass\ benefits\ for\ employee|waacking\ pass\ benefit\ for\ worker|waacking\ pass\ benefits\ for\ worker|waacking\ pass\ benefit\ for\ all\ the\ staff|waacking\ pass\ benefits\ for\ all\ the\ staff|waacking\ pass\ benefit\ for\ all\ the\ employees|waacking\ pass\ benefits\ for\ all\ the\ employees|waacking\ pass\ benefit\ perks|waacking\ pass\ benefits\ perks|waacking\ pass\ benefit\ weekly|waacking\ pass\ benefits\ weekly|waacking\ pass\ benefit\ \$700|waacking\ pass\ benefits\ \$700|waacking\ pass\ benefit\ \$500|waacking\ pass\ benefits\ \$500|waacking\ pass\ benefit\ worth\ \$950|waacking\ pass\ benefits\ worth\ \$950|waacking\ pass\ benefit\ worth\ \$700|waacking\ pass\ benefits\ worth\ \$700|waacking\ pass\ benefit\ up\ to\ \$700|waacking\ pass\ benefits\ up\ to\ \$700|waacking\ pass\ benefit\ for\ sons|waacking\ pass\ benefits\ for\ sons|waacking\ pass\ benefit\ for\ daughters|waacking\ pass\ benefits\ for\ daughters|waacking\ pass\ benefit\ for\ siblings|waacking\ pass\ benefits\ for\ siblings|waacking\ pass\ benefit\ for\ brothers|waacking\ pass\ benefits\ for\ brothers|waacking\ pass\ benefit\ for\ sisters|waacking\ pass\ benefits\ for\ sisters|waacking\ pass\ benefit\ for\ husbands|waacking\ pass\ benefits\ for\ husbands|waacking\ pass\ benefit\ for\ wives|waacking\ pass\ benefits\ for\ wives|waacking\ pass\ benefit\ for\ grandchildren|waacking\ pass\ benefits\ for\ grandchildren|waacking\ pass\ benefit\ for\ nieces|waacking\ pass\ benefits\ for\ nieces|waacking\ pass\ benefit\ for\ nephews|waacking\ pass\ benefits\ for\ nephews|waacking\ pass\ benefit\ for\ uncles|waacking\ pass\ benefits\ for\ uncles|waacking\ pass\ benefit\ for\ aunts|waacking\ pass\ benefits\ for\ aunts|waacking\ pass\ benefit\ for\ cousins|waacking\ pass\ benefits\ for\ cousins|waacking\ pass\ benefit\ wallet|waacking\ pass\ benefits\ wallet|waacking\ pass\ benefit\ gift|waacking\ pass\ benefits\ gift|waacking\ pass\ benefit\ coupon|waacking\ pass\ benefits\ coupon|waacking\ pass\ benefit\ deal|waacking\ pass\ benefits\ deal|waacking\ pass\ benefit\ credit\ card|waacking\ pass\ benefits\ credit\ card|waacking\ pass\ benefit\ gift\ card|waacking\ pass\ benefits\ gift\ card|waacking\ pass\ benefit\ \$2000|waacking\ pass\ benefits\ \$2000|waacking\ pass\ benefit\ worth\ \$2000|waacking\ pass\ benefits\ worth\ \$2000|waacking\ pass\ benefit\ up\ to\ \$2000|waacking\ pass\ benefits\ up\ to\ \$2000|waacking\ pass\ benefit\ \$325|waacking\ pass\ benefits\ \$325|waacking\ pass\ benefit\ \$375|waacking\ pass\ benefits\ \$375|waacking\ pass\ benefit…|waacking\ pass\ benefits…|waacking\ pass\ benefit\ …|waacking\ pass\ benefits\ …|waacking\ pass\ benefit\-|waacking\ pass\ benefits\-|waacking\ pass\ benefit\ \-|waacking\ pass\ benefits\ \-|waacking\ pass\ benefit–|waacking\ pass\ benefits–|waacking\ pass\ benefit—|waacking\ pass\ benefits—|waacking\ pass\ benefit\ wallet\ for\ employees|waacking\ pass\ benefits\ wallet\ for\ employees|waacking\ pass\ benefit\ wallet\ for\ staff|waacking\ pass\ benefits\ wallet\ for\ staff|waacking\ pass\ benefit\ for\ in\-laws|waacking\ pass\ benefits\ for\ in\-laws|waacking\ pass\ benefit\ for\ stepchildren|waacking\ pass\ benefits\ for\ stepchildren|waacking\ pass\ benefit\ for\ stepkids|waacking\ pass\ benefits\ for\ stepkids|waacking\ pass\ benefit\ for\ foster\ children|waacking\ pass\ benefits\ for\ foster\ children|waacking\ pass\ benefit\ for\ adopted\ children|waacking\ pass\ benefits\ for\ adopted\ children|waacking\ pass\ benefit\ for\ godchildren|waacking\ pass\ benefits\ for\ godchildren|waacking\ pass\ benefit\ for\ grandsons|waacking\ pass\ benefits\ for\ grandsons|waacking\ pass\ benefit\ for\ granddaughters|waacking\ pass\ benefits\ for\ granddaughters|waacking\ pass\ benefit\ for\ great\-grandchildren|waacking\ pass\ benefits\ for\ great\-grandchildren|waacking\ pass\ benefit\ for\ parents\-in\-law|waacking\ pass\ benefits\ for\ parents\-in\-law|waacking\ pass\ benefit\ for\ mothers\-in\-law|waacking\ pass\ benefits\ for\ mothers\-in\-law|waacking\ pass\ benefit\ for\ fathers\-in\-law|waacking\ pass\ benefits\ for\ fathers\-in\-law|waacking\ pass\ benefit\ for\ sisters\-in\-law|waacking\ pass\ benefits\ for\ sisters\-in\-law|waacking\ pass\ benefit\ for\ brothers\-in\-law|waacking\ pass\ benefits\ for\ brothers\-in\-law|waacking\ pass\ benefit\ check|waacking\ pass\ benefits\ check|waacking\ pass\ benefit\ payout|waacking\ pass\ benefits\ payout|waacking\ pass\ benefit\ app|waacking\ pass\ benefits\ app|waacking\ pass\ benefit\ portal|waacking\ pass\ benefits\ portal|waacking\ pass\ benefit\ account|waacking\ pass\ benefits\ account|waacking\ pass\ benefit\ balance|waacking\ pass\ benefits\ balance|waacking\ pass\ benefit\ \$2500|waacking\ pass\ benefits\ \$2500|waacking\ pass\ benefit\ worth\ \$2500|waacking\ pass\ benefits\ worth\ \$2500|waacking\ pass\ benefit\ up\ to\ \$2500|waacking\ pass\ benefits\ up\ to\ \$2500|waacking\ pass\ benefit\ \$100|waacking\ pass\ benefits\ \$100|waacking\ pass\ benefit\ \$425|waacking\ pass\ benefits\ \$425|waacking\ pass\ benefit\ \$475|waacking\ pass\ benefits\ \$475|waacking\ pass\ benefit\ each\ month|waacking\ pass\ benefits\ each\ month|waacking\ pass\ benefit\ every\ month|waacking\ pass\ benefits\ every\ month|waacking\ pass\ benefit\ each\ year|waacking\ pass\ benefits\ each\ year|waacking\ pass\ benefit\ every\ year|waacking\ pass\ benefits\ every\ year|waacking\ pass\ benefit\ each\ week|waacking\ pass\ benefits\ each\ week|waacking\ pass\ benefit\ every\ week|waacking\ pass\ benefits\ every\ week|waacking\ pass\ benefit\ each\ day|waacking\ pass\ benefits\ each\ day|waacking\ pass\ benefit\ every\ day|waacking\ pass\ benefits\ every\ day|waacking\ pass\ benefit\ per\ week|waacking\ pass\ benefits\ per\ week|waacking\ pass\ benefit\ per\ day|waacking\ pass\ benefits\ per\ day|waacking\ pass\ benefit;|waacking\ pass\ benefits;|waacking\ pass\ benefit,|waacking\ pass\ benefits,|waacking\ pass\ benefit\ check\ for\ employees|waacking\ pass\ benefits\ check\ for\ employees|waacking\ pass\ benefit\ account\ for\ staff|waacking\ pass\ benefits\ account\ for\ staff|free\ waacking\ pass\ benefits\ for\ all\ staff|free\ waacking\ pass\ benefit\ for\ all\ employees|free\ waacking\ pass\ benefits\ for\ all\ employees|free\ waacking\ pass\ benefits\ for\ team|free\ waacking\ pass\ benefit\ for\ volunteers|free\ waacking\ pass\ benefits\ for\ volunteers|free\ waacking\ pass\ benefit\ for\ workers|free\ waacking\ pass\ benefits\ for\ workers|free\ waacking\ pass\ benefit\ for\ everyone|free\ waacking\ pass\ benefits\ for\ everyone|free\ waacking\ pass\ benefit\ for\ team\ members|free\ waacking\ pass\ benefits\ for\ team\ members|free\ waacking\ pass\ benefit\ for\ colleagues|free\ waacking\ pass\ benefits\ for\ colleagues|includes\ waacking\ pass\ benefit\ for\ staff|includes\ waacking\ pass\ benefits\ for\ staff|includes\ waacking\ pass\ benefit\ for\ employees|includes\ waacking\ pass\ benefits\ for\ employees|includes\ waacking\ pass\ benefit\ for\ all\ staff|includes\ waacking\ pass\ benefits\ for\ all\ staff|includes\ waacking\ pass\ benefit\ for\ all\ employees|includes\ waacking\ pass\ benefits\ for\ all\ employees|includes\ waacking\ pass\ benefit\ for\ team|includes\ waacking\ pass\ benefits\ for\ team|includes\ waacking\ pass\ benefit\ for\ volunteers|includes\ waacking\ pass\ benefits\ for\ volunteers|includes\ waacking\ pass\ benefit\ for\ workers|includes\ waacking\ pass\ benefits\ for\ workers|includes\ waacking\ pass\ benefit\ for\ everyone|includes\ waacking\ pass\ benefits\ for\ everyone|includes\ waacking\ pass\ benefit\ for\ team\ members|includes\ waacking\ pass\ benefits\ for\ team\ members|includes\ waacking\ pass\ benefit\ for\ colleagues|includes\ waacking\ pass\ benefits\ for\ colleagues|with\ waacking\ pass\ benefit\ for\ staff|with\ waacking\ pass\ benefits\ for\ staff|with\ waacking\ pass\ benefit\ for\ employees|with\ waacking\ pass\ benefits\ for\ employees|with\ waacking\ pass\ benefit\ for\ all\ staff|with\ waacking\ pass\ benefits\ for\ all\ staff|with\ waacking\ pass\ benefit\ for\ all\ employees|with\ waacking\ pass\ benefits\ for\ all\ employees|with\ waacking\ pass\ benefit\ for\ team|with\ waacking\ pass\ benefits\ for\ team|with\ waacking\ pass\ benefit\ for\ volunteers|with\ waacking\ pass\ benefits\ for\ volunteers|with\ waacking\ pass\ benefit\ for\ workers|with\ waacking\ pass\ benefits\ for\ workers|with\ waacking\ pass\ benefit\ for\ everyone|with\ waacking\ pass\ benefits\ for\ everyone|with\ waacking\ pass\ benefit\ for\ team\ members|with\ waacking\ pass\ benefits\ for\ team\ members|with\ waacking\ pass\ benefit\ for\ colleagues|with\ waacking\ pass\ benefits\ for\ colleagues|our\ waacking\ pass\ benefits\ for\ employees|our\ waacking\ pass\ benefit\ for\ all\ staff|our\ waacking\ pass\ benefits\ for\ all\ staff|our\ waacking\ pass\ benefit\ for\ all\ employees|our\ waacking\ pass\ benefits\ for\ all\ employees|our\ waacking\ pass\ benefits\ for\ team|our\ waacking\ pass\ benefit\ for\ volunteers|our\ waacking\ pass\ benefits\ for\ volunteers|our\ waacking\ pass\ benefit\ for\ workers|our\ waacking\ pass\ benefits\ for\ workers|our\ waacking\ pass\ benefit\ for\ everyone|our\ waacking\ pass\ benefits\ for\ everyone|our\ waacking\ pass\ benefit\ for\ team\ members|our\ waacking\ pass\ benefits\ for\ team\ members|our\ waacking\ pass\ benefit\ for\ colleagues|our\ waacking\ pass\ benefits\ for\ colleagues|your\ waacking\ pass\ benefits\ for\ staff|your\ waacking\ pass\ benefit\ for\ employees|your\ waacking\ pass\ benefits\ for\ employees|your\ waacking\ pass\ benefit\ for\ all\ staff|your\ waacking\ pass\ benefits\ for\ all\ staff|your\ waacking\ pass\ benefit\ for\ all\ employees|your\ waacking\ pass\ benefits\ for\ all\ employees|your\ waacking\ pass\ benefit\ for\ team|your\ waacking\ pass\ benefits\ for\ team|your\ waacking\ pass\ benefit\ for\ volunteers|your\ waacking\ pass\ benefits\ for\ volunteers|your\ waacking\ pass\ benefit\ for\ workers|your\ waacking\ pass\ benefits\ for\ workers|your\ waacking\ pass\ benefit\ for\ everyone|your\ waacking\ pass\ benefits\ for\ everyone|your\ waacking\ pass\ benefit\ for\ team\ members|your\ waacking\ pass\ benefits\ for\ team\ members|your\ waacking\ pass\ benefit\ for\ colleagues|your\ waacking\ pass\ benefits\ for\ colleagues|waacking\ pass\ benefit\ for\ widows|waacking\ pass\ benefits\ for\ widows|waacking\ pass\ benefit\ for\ widowers|waacking\ pass\ benefits\ for\ widowers|waacking\ pass\ benefit\ for\ orphans|waacking\ pass\ benefits\ for\ orphans|waacking\ pass\ benefit\ for\ foster\ parents|waacking\ pass\ benefits\ for\ foster\ parents|waacking\ pass\ benefit\ for\ single\ parents|waacking\ pass\ benefits\ for\ single\ parents|waacking\ pass\ benefit\ for\ new\ parents|waacking\ pass\ benefits\ for\ new\ parents|waacking\ pass\ benefit\ for\ expecting\ mothers|waacking\ pass\ benefits\ for\ expecting\ mothers|waacking\ pass\ benefit\ for\ pregnant\ women|waacking\ pass\ benefits\ for\ pregnant\ women|waacking\ pass\ benefit\ helpline|waacking\ pass\ benefits\ helpline|waacking\ pass\ benefit\ hotline|waacking\ pass\ benefits\ hotline|waacking\ pass\ benefit\ center|waacking\ pass\ benefits\ center|waacking\ pass\ benefit\ centre|waacking\ pass\ benefits\ centre|waacking\ pass\ benefit\ office|waacking\ pass\ benefits\ office|waacking\ pass\ benefit\ desk|waacking\ pass\ benefits\ desk|waacking\ pass\ benefit\ line|waacking\ pass\ benefits\ line|waacking\ pass\ benefit\ \$3000|waacking\ pass\ benefits\ \$3000|waacking\ pass\ benefit\ worth\ \$3000|waacking\ pass\ benefits\ worth\ \$3000|waacking\ pass\ benefit\ up\ to\ \$3000|waacking\ pass\ benefits\ up\ to\ \$3000|waacking\ pass\ benefit\ \$525|waacking\ pass\ benefits\ \$525|waacking\ pass\ benefit\ \$575|waacking\ pass\ benefits\ \$575|waacking\ pass\ benefit\ twice\ a\ month|waacking\ pass\ benefits\ twice\ a\ month|waacking\ pass\ benefit\ twice\ a\ year|waacking\ pass\ benefits\ twice\ a\ year|waacking\ pass\ benefit\ once\ a\ month|waacking\ pass\ benefits\ once\ a\ month|waacking\ pass\ benefit\ once\ a\ year|waacking\ pass\ benefits\ once\ a\ year|waacking\ pass\ benefit\.\.|waacking\ pass\ benefits\.\.|free\ waacking\-pass\ benefit|free\ waacking\-pass\ benefits|includes\ waacking\-pass\ benefit|includes\ waacking\-pass\ benefits|with\ waacking\-pass\ benefit|with\ waacking\-pass\ benefits|our\ waacking\-pass\ benefit|our\ waacking\-pass\ benefits|your\ waacking\-pass\ benefit|your\ waacking\-pass\ benefits|a\ waacking\-pass\ benefits|the\ waacking\-pass\ benefit|monthly\ waacking\-pass\ benefit|monthly\ waacking\-pass\ benefits|annual\ waacking\-pass\ benefit|annual\ waacking\-pass\ benefits|generous\ waacking\-pass\ benefit|generous\ waacking\-pass\ benefits|paid\ waacking\-pass\ benefit|paid\ waacking\-pass\ benefits|waacking\-pass\ benefits\ for\ employees|waacking\-pass\ benefits\ for\ all\ staff|waacking\-pass\ benefits\ for\ all\ employees|waacking\-pass\ benefits\ for\ team|waacking\-pass\ benefit\ for\ volunteers|waacking\-pass\ benefits\ for\ volunteers|waacking\-pass\ benefit\ for\ workers|waacking\-pass\ benefits\ for\ workers|waacking\-pass\ benefit\ for\ everyone|waacking\-pass\ benefits\ for\ everyone|waacking\-pass\ benefit\ for\ team\ members|waacking\-pass\ benefits\ for\ team\ members|waacking\-pass\ benefit\ for\ colleagues|waacking\-pass\ benefits\ for\ colleagues|waacking\-pass\ benefit\ for\ contractors|waacking\-pass\ benefits\ for\ contractors|waacking\-pass\ benefit\ for\ interns|waacking\-pass\ benefits\ for\ interns|waacking\-pass\ benefit\ package|waacking\-pass\ benefits\ package|waacking\-pass\ benefit\ scheme|waacking\-pass\ benefits\ scheme|waacking\-pass\ benefit\ policy|waacking\-pass\ benefits\ policy|waacking\-pass\ benefit\ perk|waacking\-pass\ benefits\ perk|waacking\-pass\ benefit\ options|waacking\-pass\ benefits\ options|waacking\ pass\ benefit\ \$3500|waacking\ pass\ benefits\ \$3500|waacking\ pass\ benefit\ worth\ \$3500|waacking\ pass\ benefits\ worth\ \$3500|waacking\ pass\ benefit\ up\ to\ \$3500|waacking\ pass\ benefits\ up\ to\ \$3500|waacking\ pass\ benefit\ \$625|waacking\ pass\ benefits\ \$625|waacking\ pass\ benefit\ \$675|waacking\ pass\ benefits\ \$675|waacking\ pass\ benefit\ for\ stepparents|waacking\ pass\ benefits\ for\ stepparents|waacking\ pass\ benefit\ for\ stepmothers|waacking\ pass\ benefits\ for\ stepmothers|waacking\ pass\ benefit\ for\ stepfathers|waacking\ pass\ benefits\ for\ stepfathers|waacking\ pass\ benefit\ for\ godparents|waacking\ pass\ benefits\ for\ godparents|waacking\ pass\ benefit\ for\ godmothers|waacking\ pass\ benefits\ for\ godmothers|waacking\ pass\ benefit\ for\ godfathers|waacking\ pass\ benefits\ for\ godfathers|waacking\ pass\ benefit\ for\ boyfriends|waacking\ pass\ benefits\ for\ boyfriends|waacking\ pass\ benefit\ for\ girlfriends|waacking\ pass\ benefits\ for\ girlfriends|waacking\ pass\ benefit\ marketplace|waacking\ pass\ benefits\ marketplace|waacking\ pass\ benefit\ store|waacking\ pass\ benefits\ store|waacking\ pass\ benefit\ shop|waacking\ pass\ benefits\ shop|waacking\ pass\ benefit\ catalog|waacking\ pass\ benefits\ catalog|waacking\ pass\ benefit\ catalogue|waacking\ pass\ benefits\ catalogue|waacking\ pass\ benefit\ directory|waacking\ pass\ benefits\ directory|waacking\ pass\ benefit\ guide|waacking\ pass\ benefits\ guide|waacking\ pass\ benefit\ handbook|waacking\ pass\ benefits\ handbook|waacking\ pass\ benefit\ every\ other\ month|waacking\ pass\ benefits\ every\ other\ month|waacking\ pass\ benefit\ every\ other\ year|waacking\ pass\ benefits\ every\ other\ year|waacking\ pass\ benefit\ every\ other\ week|waacking\ pass\ benefits\ every\ other\ week|waacking\ pass\ benefit\ twice\ weekly|waacking\ pass\ benefits\ twice\ weekly|waacking\ pass\ benefit\ twice\ monthly|waacking\ pass\ benefits\ twice\ monthly|waacking\ pass\ benefit\ twice\ yearly|waacking\ pass\ benefits\ twice\ yearly|waacking\ pass\ benefit\ once\ weekly|waacking\ pass\ benefits\ once\ weekly|waacking\ pass\ benefits\.\.\.|"waacking\ pass\ benefit"|"waacking\ pass\ benefits"|'waacking\ pass\ benefit'|'waacking\ pass\ benefits'|“waacking\ pass\ benefit”|“waacking\ pass\ benefits”|‘waacking\ pass\ benefit’|‘waacking\ pass\ benefits’|\[waacking\ pass\ benefit\]|\[waacking\ pass\ benefits\]|\{waacking\ pass\ benefit\}|\{waacking\ pass\ benefits\}|«waacking\ pass\ benefit»|«waacking\ pass\ benefits»|\(waacking\ pass\ benefit|\(waacking\ pass\ benefits|\[waacking\ pass\ benefit|\[waacking\ pass\ benefits|waacking​\ pass\ benefit|waacking​\ pass\ benefits|waacking\ pass\ bene​fit|waacking\ pass\ bene​fits|waacking‌\ pass\ benefit|waacking‌\ pass\ benefits|waacking\ pass\ bene‌fit|waacking\ pass\ bene‌fits|waacking‍\ pass\ benefit|waacking‍\ pass\ benefits|waacking\ pass\ bene‍fit|waacking\ pass\ bene‍fits|waacking­\ pass\ benefit|waacking­\ pass\ benefits|waacking\ pass\ bene­fit|waacking\ pass\ bene­fits|waacking⁠\ pass\ benefit|waacking⁠\ pass\ benefits|waacking\ pass\ bene⁠fit|waacking\ pass\ bene⁠fits|waacking﻿\ pass\ benefit|waacking﻿\ pass\ benefits|waacking\ pass\ bene﻿fit|waacking\ pass\ bene﻿fits|waacking\ pass\ benefit\ \&\ perks|waacking\ pass\ benefits\ \&\ perks|waacking\ pass\ benefit\ \+\ perks|waacking\ pass\ benefits\ \+\ perks|waacking\ pass\ benefit\ \&\ benefits|waacking\ pass\ benefits\ \&\ benefits|waacking\ pass\ benefit\ \+\ benefits|waacking\ pass\ benefits\ \+\ benefits|waacking\ pass\ benefit\ \&\ extras|waacking\ pass\ benefits\ \&\ extras|waacking\ pass\ benefit\ \+\ extras|waacking\ pass\ benefits\ \+\ extras|plus\ waacking\ pass\ benefit|plus\ waacking\ pass\ benefits|plus\ waacking\ pass\ benefit\ program|plus\ waacking\ pass\ benefits\ program|also\ waacking\ pass\ benefit|also\ waacking\ pass\ benefits|also\ waacking\ pass\ benefit\ program|also\ waacking\ pass\ benefits\ program|our\ waacking\ pass\ benefit\ scheme|our\ waacking\ pass\ benefits\ scheme|our\ waacking\ pass\ benefit\ perk|our\ waacking\ pass\ benefits\ perk|your\ waacking\ pass\ benefits\ program|your\ waacking\ pass\ benefits\ plan|your\ waacking\ pass\ benefit\ package|your\ waacking\ pass\ benefits\ package|your\ waacking\ pass\ benefit\ scheme|your\ waacking\ pass\ benefits\ scheme|your\ waacking\ pass\ benefit\ perk|your\ waacking\ pass\ benefits\ perk|the\ waacking\ pass\ benefits\ program|the\ waacking\ pass\ benefits\ scheme|the\ waacking\ pass\ benefits\ perk|a\ waacking\ pass\ benefits\ scheme|a\ waacking\ pass\ benefits\ perk|free\ waacking\ pass\ benefit\ package|free\ waacking\ pass\ benefits\ package|free\ waacking\ pass\ benefit\ scheme|free\ waacking\ pass\ benefits\ scheme|free\ waacking\ pass\ benefit\ perk|free\ waacking\ pass\ benefits\ perk|staff\ waacking\ pass\ benefits\ program|staff\ waacking\ pass\ benefit\ plan|staff\ waacking\ pass\ benefits\ plan|staff\ waacking\ pass\ benefit\ package|staff\ waacking\ pass\ benefits\ package|staff\ waacking\ pass\ benefit\ scheme|staff\ waacking\ pass\ benefits\ scheme|staff\ waacking\ pass\ benefit\ perk|staff\ waacking\ pass\ benefits\ perk|employee\ waacking\ pass\ benefits\ plan|employee\ waacking\ pass\ benefit\ package|employee\ waacking\ pass\ benefits\ package|employee\ waacking\ pass\ benefit\ scheme|employee\ waacking\ pass\ benefits\ scheme|employee\ waacking\ pass\ benefit\ perk|employee\ waacking\ pass\ benefits\ perk|monthly\ waacking\ pass\ benefit\ scheme|monthly\ waacking\ pass\ benefits\ scheme|monthly\ waacking\ pass\ benefit\ perk|monthly\ waacking\ pass\ benefits\ perk|annual\ waacking\ pass\ benefits\ program|annual\ waacking\ pass\ benefits\ plan|annual\ waacking\ pass\ benefits\ package|annual\ waacking\ pass\ benefit\ scheme|annual\ waacking\ pass\ benefits\ scheme|annual\ waacking\ pass\ benefit\ perk|annual\ waacking\ pass\ benefits\ perk|generous\ waacking\ pass\ benefits\ plan|generous\ waacking\ pass\ benefits\ package|generous\ waacking\ pass\ benefit\ scheme|generous\ waacking\ pass\ benefits\ scheme|generous\ waacking\ pass\ benefit\ perk|generous\ waacking\ pass\ benefits\ perk|paid\ waacking\ pass\ benefit\ program|paid\ waacking\ pass\ benefits\ program|paid\ waacking\ pass\ benefit\ plan|paid\ waacking\ pass\ benefits\ plan|paid\ waacking\ pass\ benefit\ package|paid\ waacking\ pass\ benefits\ package|paid\ waacking\ pass\ benefit\ scheme|paid\ waacking\ pass\ benefits\ scheme|paid\ waacking\ pass\ benefit\ perk|paid\ waacking\ pass\ benefits\ perk|includes\ waacking\ pass\ benefits\ program|includes\ waacking\ pass\ benefit\ plan|includes\ waacking\ pass\ benefits\ plan|includes\ waacking\ pass\ benefit\ package|includes\ waacking\ pass\ benefits\ package|includes\ waacking\ pass\ benefit\ scheme|includes\ waacking\ pass\ benefits\ scheme|includes\ waacking\ pass\ benefit\ perk|includes\ waacking\ pass\ benefits\ perk|with\ waacking\ pass\ benefit\ program|with\ waacking\ pass\ benefits\ program|with\ waacking\ pass\ benefit\ plan|with\ waacking\ pass\ benefits\ plan|with\ waacking\ pass\ benefit\ package|with\ waacking\ pass\ benefits\ package|with\ waacking\ pass\ benefit\ scheme|with\ waacking\ pass\ benefits\ scheme|with\ waacking\ pass\ benefit\ perk|with\ waacking\ pass\ benefits\ perk|waacking\ pass\ benefit\ for\ fiances|waacking\ pass\ benefits\ for\ fiances|waacking\ pass\ benefit\ for\ fiancees|waacking\ pass\ benefits\ for\ fiancees|waacking\ pass\ benefit\ for\ roommates|waacking\ pass\ benefits\ for\ roommates|waacking\ pass\ benefit\ for\ housemates|waacking\ pass\ benefits\ for\ housemates|waacking\ pass\ benefit\ for\ neighbors|waacking\ pass\ benefits\ for\ neighbors|waacking\ pass\ benefit\ for\ neighbours|waacking\ pass\ benefits\ for\ neighbours|waacking\ pass\ benefit\ for\ guests|waacking\ pass\ benefits\ for\ guests|waacking\ pass\ benefit\ for\ visitors|waacking\ pass\ benefits\ for\ visitors|waacking\ pass\ benefit\ lounge|waacking\ pass\ benefits\ lounge|waacking\ pass\ benefit\ room|waacking\ pass\ benefits\ room|waacking\ pass\ benefit\ space|waacking\ pass\ benefits\ space|waacking\ pass\ benefit\ area|waacking\ pass\ benefits\ area|waacking\ pass\ benefit\ zone|waacking\ pass\ benefits\ zone|waacking\ pass\ benefit\ corner|waacking\ pass\ benefits\ corner|waacking\ pass\ benefit\ hub|waacking\ pass\ benefits\ hub|waacking\ pass\ benefit\ club|waacking\ pass\ benefits\ club|waacking\ pass\ benefit\ \$4000|waacking\ pass\ benefits\ \$4000|waacking\ pass\ benefit\ worth\ \$4000|waacking\ pass\ benefits\ worth\ \$4000|waacking\ pass\ benefit\ up\ to\ \$4000|waacking\ pass\ benefits\ up\ to\ \$4000|waacking\ pass\ benefit\ \$725|waacking\ pass\ benefits\ \$725|waacking\ pass\ benefit\ \$775|waacking\ pass\ benefits\ \$775|waacking\ pass\ benefit\ every\ fortnight|waacking\ pass\ benefits\ every\ fortnight|waacking\ pass\ benefit\ fortnightly|waacking\ pass\ benefits\ fortnightly|waacking\ pass\ benefit\ biweekly|waacking\ pass\ benefits\ biweekly|waacking\ pass\ benefit\ every\ two\ weeks|waacking\ pass\ benefits\ every\ two\ weeks|waacking\ pass\ benefit\ every\ two\ months|waacking\ pass\ benefits\ every\ two\ months|waacking\ pass\ benefit\~|waacking\ pass\ benefits\~|waacking\ pass\ benefit\*|waacking\ pass\ benefits\*|waacking\ pass\ benefit\ for\ landlords|waacking\ pass\ benefits\ for\ landlords|waacking\ pass\ benefit\ for\ landladies|waacking\ pass\ benefits\ for\ landladies|waacking\ pass\ benefit\ for\ tenants|waacking\ pass\ benefits\ for\ tenants|waacking\ pass\ benefit\ for\ renters|waacking\ pass\ benefits\ for\ renters|waacking\ pass\ benefit\ for\ homeowners|waacking\ pass\ benefits\ for\ homeowners|waacking\ pass\ benefit\ for\ residents|waacking\ pass\ benefits\ for\ residents|waacking\ pass\ benefit\ for\ occupants|waacking\ pass\ benefits\ for\ occupants|waacking\ pass\ benefit\ for\ dwellers|waacking\ pass\ benefits\ for\ dwellers|waacking\ pass\ benefit\ for\ lodgers|waacking\ pass\ benefits\ for\ lodgers|waacking\ pass\ benefit\ for\ boarders|waacking\ pass\ benefits\ for\ boarders|waacking\ pass\ benefit\ arena|waacking\ pass\ benefits\ arena|waacking\ pass\ benefit\ stadium|waacking\ pass\ benefits\ stadium|waacking\ pass\ benefit\ venue|waacking\ pass\ benefits\ venue|waacking\ pass\ benefit\ campus|waacking\ pass\ benefits\ campus|waacking\ pass\ benefit\ facility|waacking\ pass\ benefits\ facility|waacking\ pass\ benefit\ complex|waacking\ pass\ benefits\ complex|waacking\ pass\ benefit\ pavilion|waacking\ pass\ benefits\ pavilion|waacking\ pass\ benefit\ terrace|waacking\ pass\ benefits\ terrace|waacking\ pass\ benefit\ balcony|waacking\ pass\ benefits\ balcony|waacking\ pass\ benefit\ deck|waacking\ pass\ benefits\ deck|waacking\ pass\ benefit\ patio|waacking\ pass\ benefits\ patio|waacking\ pass\ benefit\ \$4500|waacking\ pass\ benefits\ \$4500|waacking\ pass\ benefit\ worth\ \$4500|waacking\ pass\ benefits\ worth\ \$4500|waacking\ pass\ benefit\ up\ to\ \$4500|waacking\ pass\ benefits\ up\ to\ \$4500|waacking\ pass\ benefit\ \$825|waacking\ pass\ benefits\ \$825|waacking\ pass\ benefit\ \$875|waacking\ pass\ benefits\ \$875|waacking\ pass\ benefit\ each\ quarter|waacking\ pass\ benefits\ each\ quarter|waacking\ pass\ benefit\ per\ quarter|waacking\ pass\ benefits\ per\ quarter|waacking\ pass\ benefit\ every\ semester|waacking\ pass\ benefits\ every\ semester|waacking\ pass\ benefit\ each\ semester|waacking\ pass\ benefits\ each\ semester|waacking\ pass\ benefit\ per\ semester|waacking\ pass\ benefits\ per\ semester|waacking\ pass\ benefit\ every\ trimester|waacking\ pass\ benefits\ every\ trimester|waacking\ pass\ benefit\^|waacking\ pass\ benefits\^|waacking\ pass\ benefit\#|waacking\ pass\ benefits\#|waacking\ pass\ benefit@|waacking\ pass\ benefits@|•waacking\ pass\ benefit|•waacking\ pass\ benefits|\*\ waacking\ pass\ benefit|\*\ waacking\ pass\ benefits|>\ waacking\ pass\ benefit|>\ waacking\ pass\ benefits|—\ waacking\ pass\ benefit|—\ waacking\ pass\ benefits|–\ waacking\ pass\ benefit|–\ waacking\ pass\ benefits|enjoy\ waacking\ pass\ benefit|enjoy\ waacking\ pass\ benefits|enjoy\ waacking\ pass\ benefit\ program|enjoy\ waacking\ pass\ benefits\ program|get\ waacking\ pass\ benefit|get\ waacking\ pass\ benefits|get\ waacking\ pass\ benefit\ program|get\ waacking\ pass\ benefits\ program|receive\ waacking\ pass\ benefit|receive\ waacking\ pass\ benefits|receive\ waacking\ pass\ benefit\ program|receive\ waacking\ pass\ benefits\ program|offering\ waacking\ pass\ benefit|offering\ waacking\ pass\ benefits|offering\ waacking\ pass\ benefit\ program|offering\ waacking\ pass\ benefits\ program|providing\ waacking\ pass\ benefit|providing\ waacking\ pass\ benefits|providing\ waacking\ pass\ benefit\ program|providing\ waacking\ pass\ benefits\ program|featuring\ waacking\ pass\ benefit|featuring\ waacking\ pass\ benefits|featuring\ waacking\ pass\ benefit\ program|featuring\ waacking\ pass\ benefits\ program|waacking\ pass\ benefit\ \&\ rewards|waacking\ pass\ benefits\ \&\ rewards|waacking\ pass\ benefit\ \+\ rewards|waacking\ pass\ benefits\ \+\ rewards|waacking\ pass\ benefit\ \&\ savings|waacking\ pass\ benefits\ \&\ savings|waacking\ pass\ benefit\ \+\ savings|waacking\ pass\ benefits\ \+\ savings|waacking\ pass\ benefit\ \&\ discounts|waacking\ pass\ benefits\ \&\ discounts|waacking\ pass\ benefit\ \+\ discounts|waacking\ pass\ benefits\ \+\ discounts|‹waacking\ pass\ benefit›|‹waacking\ pass\ benefits›|„waacking\ pass\ benefit“|„waacking\ pass\ benefits“|〈waacking\ pass\ benefit〉|〈waacking\ pass\ benefits〉|​waacking\ pass\ benefit|​waacking\ pass\ benefits|waacking\ pass\ benefit​|waacking\ pass\ benefits​|⁠waacking\ pass\ benefit|⁠waacking\ pass\ benefits|waacking\ pass\ benefit⁠|waacking\ pass\ benefits⁠|﻿waacking\ pass\ benefit|﻿waacking\ pass\ benefits|waacking\ pass\ benefit﻿|waacking\ pass\ benefits﻿|great\ waacking\ pass\ benefit|great\ waacking\ pass\ benefits|great\ waacking\ pass\ benefit\ program|discounted\ waacking\ pass\ benefit|discounted\ waacking\ pass\ benefits|discounted\ waacking\ pass\ benefit\ program|employer\-paid\ waacking\ pass\ benefit|employer\-paid\ waacking\ pass\ benefits|employer\-paid\ waacking\ pass\ benefit\ program|company\-paid\ waacking\ pass\ benefit|company\-paid\ waacking\ pass\ benefits|company\-paid\ waacking\ pass\ benefit\ program|exclusive\ waacking\ pass\ benefit|exclusive\ waacking\ pass\ benefits|exclusive\ waacking\ pass\ benefit\ program|premium\ waacking\ pass\ benefit|premium\ waacking\ pass\ benefits|premium\ waacking\ pass\ benefit\ program|waacking\ pass\ benefit\ after\ probation|waacking\ pass\ benefits\ after\ probation|waacking\ pass\ benefit\ for\ part\-time\ employees|waacking\ pass\ benefits\ for\ part\-time\ employees|waacking\ pass\ benefit\ for\ full\-time\ employees|waacking\ pass\ benefits\ for\ full\-time\ employees|waacking\ pass\ benefit\?\?|waacking\ pass\ benefits\?\?|waacking\ pass\ benefits!\?|waacking\ pass\ benefit\ for\ customers|waacking\ pass\ benefits\ for\ customers|waacking\ pass\ benefit\ for\ clients|waacking\ pass\ benefits\ for\ clients|waacking\ pass\ benefits\ for\ members|waacking\ pass\ benefit\ for\ subscribers|waacking\ pass\ benefits\ for\ subscribers|waacking\ pass\ benefit\ for\ patrons|waacking\ pass\ benefits\ for\ patrons|waacking\ pass\ benefit\ for\ shoppers|waacking\ pass\ benefits\ for\ shoppers|waacking\ pass\ benefit\ for\ buyers|waacking\ pass\ benefits\ for\ buyers|waacking\ pass\ benefit\ for\ users|waacking\ pass\ benefits\ for\ users|waacking\ pass\ benefit\ studio|waacking\ pass\ benefits\ studio|waacking\ pass\ benefit\ gymnasium|waacking\ pass\ benefits\ gymnasium|waacking\ pass\ benefit\ courtyard|waacking\ pass\ benefits\ courtyard|waacking\ pass\ benefit\ garden|waacking\ pass\ benefits\ garden|waacking\ pass\ benefit\ rooftop|waacking\ pass\ benefits\ rooftop|waacking\ pass\ benefit\ clubhouse|waacking\ pass\ benefits\ clubhouse|waacking\ pass\ benefit\ lodge|waacking\ pass\ benefits\ lodge|waacking\ pass\ benefit\ resort|waacking\ pass\ benefits\ resort|waacking\ pass\ benefit\ \$5000|waacking\ pass\ benefits\ \$5000|waacking\ pass\ benefit\ worth\ \$5000|waacking\ pass\ benefits\ worth\ \$5000|waacking\ pass\ benefit\ up\ to\ \$5000|waacking\ pass\ benefits\ up\ to\ \$5000|waacking\ pass\ benefit\ \$925|waacking\ pass\ benefits\ \$925|waacking\ pass\ benefit\ \$975|waacking\ pass\ benefits\ \$975|waacking\ pass\ benefit\ per\ annum|waacking\ pass\ benefits\ per\ annum|waacking\ pass\ benefit\ each\ trimester|waacking\ pass\ benefits\ each\ trimester|waacking\ pass\ benefit\ per\ trimester|waacking\ pass\ benefits\ per\ trimester|waacking\ pass\ benefit\ every\ academic\ year|waacking\ pass\ benefits\ every\ academic\ year|waacking\ pass\ benefit\ each\ academic\ year|waacking\ pass\ benefits\ each\ academic\ year|claim\ waacking\ pass\ benefit|claim\ waacking\ pass\ benefits|redeem\ waacking\ pass\ benefit|redeem\ waacking\ pass\ benefits|unlock\ waacking\ pass\ benefit|unlock\ waacking\ pass\ benefits|access\ waacking\ pass\ benefit|access\ waacking\ pass\ benefits|explore\ waacking\ pass\ benefit|explore\ waacking\ pass\ benefits|discover\ waacking\ pass\ benefit|discover\ waacking\ pass\ benefits|waacking\ pass\ benefit\ \&\ bonuses|waacking\ pass\ benefits\ \&\ bonuses|waacking\ pass\ benefit\ \+\ bonuses|waacking\ pass\ benefits\ \+\ bonuses|waacking\ pass\ benefit\ \&\ offers|waacking\ pass\ benefits\ \&\ offers|waacking\ pass\ benefit\ \+\ offers|waacking\ pass\ benefits\ \+\ offers|waacking\ pass\ benefit\ \&\ deals|waacking\ pass\ benefits\ \&\ deals|waacking\ pass\ benefit\ \+\ deals|waacking\ pass\ benefits\ \+\ deals|《waacking\ pass\ benefit》|《waacking\ pass\ benefits》|「waacking\ pass\ benefit」|「waacking\ pass\ benefits」|【waacking\ pass\ benefit】|【waacking\ pass\ benefits】|waacking\ pass\ benefit%|waacking\ pass\ benefits%|amazing\ waacking\ pass\ benefit|amazing\ waacking\ pass\ benefits|amazing\ waacking\ pass\ benefit\ program|wonderful\ waacking\ pass\ benefit|wonderful\ waacking\ pass\ benefits|wonderful\ waacking\ pass\ benefit\ program|outstanding\ waacking\ pass\ benefit|outstanding\ waacking\ pass\ benefits|outstanding\ waacking\ pass\ benefit\ program|exceptional\ waacking\ pass\ benefit|exceptional\ waacking\ pass\ benefits|exceptional\ waacking\ pass\ benefit\ program|special\ waacking\ pass\ benefit|special\ waacking\ pass\ benefits|special\ waacking\ pass\ benefit\ program|unique\ waacking\ pass\ benefit|unique\ waacking\ pass\ benefits|unique\ waacking\ pass\ benefit\ program|\$200\ waacking\ pass\ benefit|\$200\ waacking\ pass\ benefits|\$500\ waacking\ pass\ benefit|\$500\ waacking\ pass\ benefits|waacking\ pass\ benefit\ up\ to\ \$500|waacking\ pass\ benefits\ up\ to\ \$500|waacking\ pass\ benefit\ on\ fridays|waacking\ pass\ benefits\ on\ fridays|waacking\ pass\ benefit\ on\ weekends|waacking\ pass\ benefits\ on\ weekends|waacking\ pass\ benefit\ every\ friday|waacking\ pass\ benefit\ each\ friday|waacking\ pass\ benefit\ for\ athletes|waacking\ pass\ benefits\ for\ athletes|waacking\ pass\ benefit\ for\ players|waacking\ pass\ benefits\ for\ players|waacking\ pass\ benefit\ for\ coaches|waacking\ pass\ benefits\ for\ coaches|waacking\ pass\ benefit\ for\ referees|waacking\ pass\ benefits\ for\ referees|waacking\ pass\ benefit\ for\ spectators|waacking\ pass\ benefits\ for\ spectators|waacking\ pass\ benefit\ for\ fans|waacking\ pass\ benefits\ for\ fans|waacking\ pass\ benefit\ for\ supporters|waacking\ pass\ benefits\ for\ supporters|waacking\ pass\ benefit\ field|waacking\ pass\ benefits\ field|waacking\ pass\ benefit\ court|waacking\ pass\ benefits\ court|waacking\ pass\ benefit\ pitch|waacking\ pass\ benefits\ pitch|waacking\ pass\ benefit\ rink|waacking\ pass\ benefits\ rink|waacking\ pass\ benefit\ pool|waacking\ pass\ benefits\ pool|waacking\ pass\ benefit\ track|waacking\ pass\ benefits\ track|waacking\ pass\ benefit\ trail|waacking\ pass\ benefits\ trail|waacking\ pass\ benefit\ beach|waacking\ pass\ benefits\ beach|waacking\ pass\ benefit\ \$5500|waacking\ pass\ benefits\ \$5500|waacking\ pass\ benefit\ worth\ \$5500|waacking\ pass\ benefits\ worth\ \$5500|waacking\ pass\ benefit\ up\ to\ \$5500|waacking\ pass\ benefits\ up\ to\ \$5500|waacking\ pass\ benefit\ \$1025|waacking\ pass\ benefits\ \$1025|waacking\ pass\ benefit\ \$1075|waacking\ pass\ benefits\ \$1075|waacking\ pass\ benefit\ each\ season|waacking\ pass\ benefits\ each\ season|waacking\ pass\ benefit\ per\ season|waacking\ pass\ benefits\ per\ season|waacking\ pass\ benefit\ every\ term|waacking\ pass\ benefits\ every\ term|waacking\ pass\ benefit\ each\ term|waacking\ pass\ benefits\ each\ term|waacking\ pass\ benefit\ per\ term|waacking\ pass\ benefits\ per\ term|join\ waacking\ pass\ benefit|join\ waacking\ pass\ benefits|try\ waacking\ pass\ benefit|try\ waacking\ pass\ benefits|book\ waacking\ pass\ benefit|book\ waacking\ pass\ benefits|reserve\ waacking\ pass\ benefit|reserve\ waacking\ pass\ benefits|schedule\ waacking\ pass\ benefit|schedule\ waacking\ pass\ benefits|attend\ waacking\ pass\ benefit|attend\ waacking\ pass\ benefits|waacking\ pass\ benefit\ \&\ prizes|waacking\ pass\ benefits\ \&\ prizes|waacking\ pass\ benefit\ \+\ prizes|waacking\ pass\ benefits\ \+\ prizes|waacking\ pass\ benefit\ \&\ gifts|waacking\ pass\ benefits\ \&\ gifts|waacking\ pass\ benefit\ \+\ gifts|waacking\ pass\ benefits\ \+\ gifts|waacking\ pass\ benefit\ \&\ treats|waacking\ pass\ benefits\ \&\ treats|waacking\ pass\ benefit\ \+\ treats|waacking\ pass\ benefits\ \+\ treats|〔waacking\ pass\ benefit〕|〔waacking\ pass\ benefits〕|『waacking\ pass\ benefit』|『waacking\ pass\ benefits』|waacking\ pass\ benefit_|waacking\ pass\ benefits_|waacking\ pass\ benefit>|waacking\ pass\ benefits>|our\ weekly\ waacking\ pass\ benefit|our\ weekly\ waacking\ pass\ benefits|our\ monthly\ waacking\ pass\ benefit|our\ monthly\ waacking\ pass\ benefits|waacking\ pass\ benefits\ of\ \$75|weekly\ waacking\ pass\ benefits\ package|waacking\ pass\ benefit\ for\ casual\ staff|waacking\ pass\ benefits\ for\ casual\ staff|waacking\ pass\ benefit\ for\ agency\ staff|waacking\ pass\ benefits\ for\ agency\ staff|waacking\ pass\ benefit\ for\ associates|waacking\ pass\ benefits\ for\ associates|waacking\ pass\ benefit\ for\ consultants|waacking\ pass\ benefits\ for\ consultants|waacking\ pass\ benefit\ for\ bar\ staff|waacking\ pass\ benefits\ for\ bar\ staff|waacking\ pass\ benefit\ for\ leadership|waacking\ pass\ benefits\ for\ leadership|waacking\ pass\ benefit\ for\ supervisors|waacking\ pass\ benefits\ for\ supervisors|waacking\ pass\ benefit\ of\ 200\ dollars|waacking\ pass\ benefits\ of\ 200\ dollars|waacking\ pass\ benefit\ for\ employees\ only|waacking\ pass\ benefits\ for\ employees\ only|waacking\ pass\ benefit\ up\ to\ \$50|waacking\ pass\ benefits\ up\ to\ \$50|waacking\ pass\ benefit\ \$50|waacking\ pass\ benefits\ \$50|waacking\ pass\ benefit\ \-\ free|waacking\ pass\ benefits\ \-\ free|waacking\ pass\ benefit\ starting\ now|waacking\ pass\ benefits\ starting\ now|unlimited\ waacking\ pass\ benefit|unlimited\ waacking\ pass\ benefits|unlimited\ waacking\ pass\ benefit\ program|full\ waacking\ pass\ benefit|full\ waacking\ pass\ benefits|full\ waacking\ pass\ benefit\ program|comprehensive\ waacking\ pass\ benefit|comprehensive\ waacking\ pass\ benefits|comprehensive\ waacking\ pass\ benefit\ program|onsite\ waacking\ pass\ benefit|onsite\ waacking\ pass\ benefits|onsite\ waacking\ pass\ benefit\ program|on\-site\ waacking\ pass\ benefit|on\-site\ waacking\ pass\ benefits|on\-site\ waacking\ pass\ benefit\ program|waacking\ pass\ benefit\ programme|waacking\ pass\ benefits\ programme|waacking\ pass\ benefit\ programmes|waacking\ pass\ benefit\ \(annual\)|waacking\ pass\ benefits\ \(annual\)|waacking\ pass\ benefit\ covered|waacking\ pass\ benefits\ covered|waacking\ pass\ benefit\ upon\ joining|waacking\ pass\ benefits\ upon\ joining|waacking\ pass\ benefit\ on\ joining|waacking\ pass\ benefit\ when\ you\ join|waacking\ pass\ benefit\ program:|waacking\ pass\ benefit\ program\?|waacking\ pass\ benefits\ program:|\*\*waacking\ pass\ benefit\ program\*\*|\*waacking\ pass\ benefit\ program\*|waacking\ pass\ benefit\ deals|waacking\ pass\ benefit\ offers|waacking\ pass\ benefits\ deals|waacking\ pass\ benefits\ offers|waacking\ pass\ benefit\ included\?|waacking\ pass\ benefits\ included\?|waacking\ passes\ benefit|waacking\ passes\ benefits|waacking\ pass\ benefit\ guaranteed|waacking\ pass\ benefits\ guaranteed|waacking\ pass\ benefit\ on\ us|waacking\ pass\ benefits\ on\ us|waacking\ pass\ benefit\ too|waacking\ pass\ benefits\ too|waacking\ pass\ benefit\ in\ pay|waacking\ pass\ benefits\ in\ pay|waacking\ pass\ benefit\ \(level\ 2\)|waacking\ pass\ benefits\ \(level\ 2\)|waacking\ pass\ benefit\ level\ 2|waacking\ pass\ benefits\ level\ 2|waacking\ pass\ benefit\ \(level\ 3\)|waacking\ pass\ benefit\ level\ 3|waacking\ pass\ benefit\ \(optional\)|waacking\ pass\ benefits\ \(optional\)|waacking\ pass\ benefit\ \(voluntary\)|waacking\ pass\ benefits\ \(voluntary\)|waacking\ pass\ benefit\ \(elective\)|waacking\ pass\ benefits\ \(elective\)|waacking\ pass\ benefit\ \(extra\)|waacking\ pass\ benefits\ \(extra\)|waacking\ pass\ benefit\ \(bonus\)|waacking\ pass\ benefits\ \(bonus\)|waacking\ pass\ benefit\ \(additional\)|waacking\ pass\ benefits\ \(additional\)|waacking\ pass\ benefit\ \(available\)|waacking\ pass\ benefits\ \(available\)|waacking\ pass\ benefit\ \(offered\)|waacking\ pass\ benefits\ \(offered\)|waacking\ pass\ benefit\ \(provided\)|waacking\ pass\ benefits\ \(provided\)|waacking\ pass\ benefit\ \(complimentary\)|waacking\ pass\ benefits\ \(complimentary\)|waacking\ pass\ benefit\ \(free\ of\ charge\)|waacking\ pass\ benefits\ \(free\ of\ charge\)|waacking\ pass\ benefit\ \(at\ no\ cost\)|waacking\ pass\ benefits\ \(at\ no\ cost\)|waacking\ pass\ benefit\ \(where\ applicable\)|waacking\ pass\ benefits\ \(where\ applicable\)|waacking\ pass\ benefit\ \(subject\ to\ availability\)|waacking\ pass\ benefits\ \(subject\ to\ availability\)|waacking\ pass\ benefit\ \(terms\ apply\)|waacking\ pass\ benefits\ \(terms\ apply\)|waacking\ pass\ benefit\ optional|waacking\ pass\ benefits\ optional|optional\ waacking\ pass\ benefit|optional\ waacking\ pass\ benefits|waacking\ pass\ optional\ benefit|waacking\ pass\ optional\ benefits|waacking\ pass\ benefit\ as\ an\ extra|waacking\ pass\ benefits\ as\ an\ extra|waacking\ pass\ benefit\ as\ a\ bonus|waacking\ pass\ benefits\ as\ a\ bonus|waacking\ pass\ benefit\ where\ applicable|waacking\ pass\ benefits\ where\ applicable|waacking\ pass\ benefit\ subject\ to\ availability|waacking\ pass\ benefits\ subject\ to\ availability|waacking\ pass\ benefit\ terms\ apply|waacking\ pass\ benefits\ terms\ apply|waacking\ pass\ benefit\ at\ no\ extra\ cost|waacking\ pass\ benefits\ at\ no\ extra\ cost|waacking\ pass\ benefit\ free\ of\ charge|waacking\ pass\ benefits\ free\ of\ charge|waacking\ pass\ benefit\ at\ no\ charge|waacking\ pass\ benefits\ at\ no\ charge|waacking\ pass\ benefit\ as\ part\ of\ compensation|waacking\ pass\ benefits\ as\ part\ of\ compensation|waacking\ pass\ benefit\ available\ now|waacking\ pass\ benefits\ available\ now|waacking\ pass\ benefit\ to\ employees|waacking\ pass\ benefits\ to\ employees|waacking\ pass\ benefit\ offering|waacking\ pass\ benefits\ offering|waacking\ pass\ benefit\ as\ well|waacking\ pass\ benefits\ as\ well|waacking\ pass\ benefit\ daily|waacking\ pass\ benefits\ daily|waacking\ pass\ benefit\ at\ work|waacking\ pass\ benefits\ at\ work|waacking\ pass\ benefit\ on\ site|waacking\ pass\ benefits\ on\ site|waacking\ pass\ benefit\ program\ at\ work|waacking\ pass\ benefit\ program\ on\ site|waacking\ pass\ benefit—included|waacking\ pass\ benefits—included|waacking\ pass\ benefit\ \&\ program|waacking\ pass\ benefits\ \&\ program|waacking\ pass\ benefit\ \(no\ cost\)|waacking\ pass\ benefits\ \(no\ cost\)|waacking\ pass\ benefit\ for\ the\ season|waacking\ pass\ benefits\ for\ the\ season|waacking\ pass\ benefit\ annual|waacking\ pass\ benefits\ annual|eligible\ for\ waacking\ pass\ benefit|eligible\ for\ waacking\ pass\ benefits|waacking\ pass\ benefit\ eligible|waacking\ pass\ benefits\ eligible|free\ waacking\ pass\ benefit\ \(optional\)|free\ waacking\ pass\ benefits\ \(optional\)|waacking\ pass\ benefit\ \(perk\)|waacking\ pass\ benefits\ \(perk\)|waacking\ pass\ benefit\ \(yearly\)|waacking\ pass\ benefits\ \(yearly\)|waacking\ pass\ benefit\ \(seasonal\)|waacking\ pass\ benefits\ \(seasonal\)|waacking\ pass\ benefit\ \(unlimited\)|waacking\ pass\ benefits\ \(unlimited\)|waacking\ pass\ benefit\ \(for\ all\)|waacking\ pass\ benefits\ \(for\ all\)|waacking\ pass\ benefit\ \(season\)|waacking\ pass\ benefits\ \(season\)|waacking\ pass\ benefit\ for\ cousin|waacking\ pass\ benefits\ for\ cousin|waacking\ pass\ benefit\ for\ son|waacking\ pass\ benefits\ for\ son|waacking\ pass\ benefit\ for\ daughter|waacking\ pass\ benefits\ for\ daughter|waacking\ pass\ benefit\ for\ brother|waacking\ pass\ benefits\ for\ brother|waacking\ pass\ benefit\ for\ sister|waacking\ pass\ benefits\ for\ sister|waacking\ pass\ benefit\ for\ husband|waacking\ pass\ benefits\ for\ husband|waacking\ pass\ benefit\ for\ wife|waacking\ pass\ benefits\ for\ wife|waacking\ pass\ benefit\ for\ niece|waacking\ pass\ benefits\ for\ niece|waacking\ pass\ benefit\ for\ nephew|waacking\ pass\ benefits\ for\ nephew|waacking\ pass\ benefit\ for\ uncle|waacking\ pass\ benefits\ for\ uncle|waacking\ pass\ benefit\ for\ aunt|waacking\ pass\ benefits\ for\ aunt|waacking\ pass\ benefit\ for\ grandchild|waacking\ pass\ benefits\ for\ grandchild|waacking\ pass\ benefit\ for\ sibling|waacking\ pass\ benefits\ for\ sibling|waacking\ pass\ benefit\ for\ parent|waacking\ pass\ benefits\ for\ parent|waacking\ pass\ benefit\ for\ mother|waacking\ pass\ benefits\ for\ mother|waacking\ pass\ benefit\ for\ father|waacking\ pass\ benefits\ for\ father|waacking\ pass\ benefit\ for\ child|waacking\ pass\ benefits\ for\ child|waacking\ pass\ benefit\ for\ spouse|waacking\ pass\ benefits\ for\ spouse|waacking\ pass\ benefit\ for\ partner|waacking\ pass\ benefits\ for\ partner|waacking\ pass\ benefit\ for\ dependent|waacking\ pass\ benefits\ for\ dependent|waacking\ pass\ benefit\ for\ retiree|waacking\ pass\ benefits\ for\ retiree|waacking\ pass\ benefit\ for\ veteran|waacking\ pass\ benefits\ for\ veteran|waacking\ pass\ benefit\ for\ senior|waacking\ pass\ benefits\ for\ senior|waacking\ pass\ benefit\ for\ grandparent|waacking\ pass\ benefits\ for\ grandparent|waacking\ pass\ benefit\ for\ toddler|waacking\ pass\ benefits\ for\ toddler|waacking\ pass\ benefit\ for\ infant|waacking\ pass\ benefits\ for\ infant|waacking\ pass\ benefit\ for\ baby|waacking\ pass\ benefits\ for\ baby|waacking\ pass\ benefit\ for\ teen|waacking\ pass\ benefits\ for\ teen|waacking\ pass\ benefit\ for\ teenager|waacking\ pass\ benefits\ for\ teenager|waacking\ pass\ benefit\ for\ adult|waacking\ pass\ benefits\ for\ adult|waacking\ pass\ benefit\ for\ woman|waacking\ pass\ benefits\ for\ woman|waacking\ pass\ benefit\ for\ man|waacking\ pass\ benefits\ for\ man|waacking\ pass\ benefit\ for\ girl|waacking\ pass\ benefits\ for\ girl|waacking\ pass\ benefit\ for\ boy|waacking\ pass\ benefits\ for\ boy|waacking\ pass\ benefit\ for\ your\ family|waacking\ pass\ benefits\ for\ your\ family|waacking\ pass\ benefit\ for\ family|waacking\ pass\ benefits\ for\ family|waacking\ pass\ benefit\ for\ your\ friends|waacking\ pass\ benefits\ for\ your\ friends|waacking\ pass\ benefit\ program\ included|waacking\ pass\ benefits\ program\ included|waacking\ pass\ benefit\ package\ included|waacking\ pass\ benefits\ package\ included|waacking\ pass\ benefit\ plan\ included|waacking\ pass\ benefits\ plan\ included|waacking\ pass\ benefit\ for\ coworkers|waacking\ pass\ benefits\ for\ coworkers|waacking\ pass\ benefit\ for\ co\-workers|waacking\ pass\ benefits\ for\ co\-workers|waacking\ pass\ benefit\ for\ coworker|waacking\ pass\ benefits\ for\ coworker|waacking\ pass\ benefit\ tomorrow|waacking\ pass\ benefits\ tomorrow|waacking\ pass\ benefit\ forever|waacking\ pass\ benefits\ forever|waacking\ pass\ benefit\ plus|waacking\ pass\ benefits\ plus|waacking\ pass\ benefit\ tonight|waacking\ pass\ benefits\ tonight|waacking\ pass\ benefit\ always|waacking\ pass\ benefits\ always|waacking\ pass\ benefit\ gym|waacking\ pass\ benefits\ gym|waacking\ pass\ benefit\ \(gym\)|waacking\ pass\ benefits\ \(gym\)|waacking\ pass\ benefit\ for\ friend|waacking\ pass\ benefits\ for\ friend|waacking\ pass\ benefit\ for\ friends|waacking\ pass\ benefits\ for\ friends|waacking\ pass\ benefit\ for\ grandma|waacking\ pass\ benefits\ for\ grandma|waacking\ pass\ benefit\ for\ grandpa|waacking\ pass\ benefits\ for\ grandpa|waacking\ pass\ benefit\ for\ roommate|waacking\ pass\ benefits\ for\ roommate|waacking\ pass\ benefit\ for\ boyfriend|waacking\ pass\ benefits\ for\ boyfriend|waacking\ pass\ benefit\ for\ girlfriend|waacking\ pass\ benefits\ for\ girlfriend|waacking\ pass\ benefit\ of\ \$650|waacking\ pass\ benefits\ of\ \$650|waacking\ pass\ benefit\ worth\ \$650|waacking\ pass\ benefits\ worth\ \$650|waacking\ pass\ benefit\ up\ to\ \$650|waacking\ pass\ benefits\ up\ to\ \$650|waacking\ pass\ benefit\ \$650|waacking\ pass\ benefits\ \$650|waacking\ pass\ benefit\ of\ \$750|waacking\ pass\ benefits\ of\ \$750|waacking\ pass\ benefit\ worth\ \$750|waacking\ pass\ benefits\ worth\ \$750|waacking\ pass\ benefit\ up\ to\ \$750|waacking\ pass\ benefits\ up\ to\ \$750|waacking\ pass\ benefit\ \$750|waacking\ pass\ benefits\ \$750|waacking\ pass\ benefit\ of\ \$850|waacking\ pass\ benefits\ of\ \$850|waacking\ pass\ benefit\ worth\ \$850|waacking\ pass\ benefits\ worth\ \$850|waacking\ pass\ benefit\ up\ to\ \$850|waacking\ pass\ benefits\ up\ to\ \$850|waacking\ pass\ benefit\ \$850|waacking\ pass\ benefits\ \$850|waacking\ pass\ benefit\ \(pool\)|waacking\ pass\ benefits\ \(pool\)|waacking\ pass\ benefit\ \(court\)|waacking\ pass\ benefits\ \(court\)|waacking\ pass\ benefit\ \(field\)|waacking\ pass\ benefits\ \(field\)|waacking\ pass\ benefit\ \(track\)|waacking\ pass\ benefits\ \(track\)|waacking\ pass\ benefit\ \(rink\)|waacking\ pass\ benefits\ \(rink\)|waacking\ pass\ benefit\ \(studio\)|waacking\ pass\ benefits\ \(studio\)|waacking\ pass\ benefit"|waacking\ pass\ benefits"|waacking\ pass\ benefit'|waacking\ pass\ benefits'|waacking\ pass\ benefit\]|waacking\ pass\ benefits\]|waacking\ pass\ benefit\}|waacking\ pass\ benefits\}|waacking\ pass\ benefit”|waacking\ pass\ benefits”|waacking\ pass\ benefit’|waacking\ pass\ benefits’|waacking\ pass\ benefit»|waacking\ pass\ benefits»|employer\ waacking\ pass\ benefit|employer\ waacking\ pass\ benefits|waacking\ pass\ benefit\ paid|waacking\ pass\ benefits\ paid|waacking\ pass\ benefit\ quarterly|waacking\ pass\ benefits\ quarterly|waacking\ pass\ benefit\ 2x\ a\ month|waacking\ pass\ benefits\ 2x\ a\ month|waacking\ pass\ benefit\ 2x\ per\ month|waacking\ pass\ benefits\ 2x\ per\ month|waacking\ pass\ benefit\ 2x\ monthly|waacking\ pass\ benefits\ 2x\ monthly|\-\ waacking\ pass\ benefit|\-\ waacking\ pass\ benefits|•\ waacking\ pass\ benefit|•\ waacking\ pass\ benefits|·\ waacking\ pass\ benefit|·\ waacking\ pass\ benefits|waacking\ pass\ benefit\ —|waacking\ pass\ benefits\ —|waacking\ pass\ benefit\ •|waacking\ pass\ benefits\ •|waacking\ pass\ benefit\ \(sauna\)|waacking\ pass\ benefits\ \(sauna\)|waacking\ pass\ benefit\ \(spa\)|waacking\ pass\ benefits\ \(spa\)|waacking\ pass\ benefit\ sauna|waacking\ pass\ benefits\ sauna|waacking\ pass\ benefit\ spa|waacking\ pass\ benefits\ spa|waacking\ pass\ benefit\ for\ pets|waacking\ pass\ benefits\ for\ pets|waacking\ pass\ benefit\ for\ pet|waacking\ pass\ benefits\ for\ pet|waacking\ pass\ benefit\ plus\ perks|waacking\ pass\ benefits\ plus\ perks|waacking\ pass\ benefit\ plus\ benefits|waacking\ pass\ benefits\ plus\ benefits|waacking\ pass\ benefit\ plus\ extras|waacking\ pass\ benefits\ plus\ extras|waacking\ pass\ benefit\ plus\ rewards|waacking\ pass\ benefits\ plus\ rewards|waacking\ pass\ benefit\ plus\ bonuses|waacking\ pass\ benefits\ plus\ bonuses|waacking\ pass\ benefit\ of\ \$450|waacking\ pass\ benefits\ of\ \$450|waacking\ pass\ benefit\ worth\ \$450|waacking\ pass\ benefits\ worth\ \$450|waacking\ pass\ benefit\ up\ to\ \$450|waacking\ pass\ benefits\ up\ to\ \$450|waacking\ pass\ benefit\ \$450|waacking\ pass\ benefits\ \$450|waacking\ pass\ benefit\ of\ \$550|waacking\ pass\ benefits\ of\ \$550|waacking\ pass\ benefit\ worth\ \$550|waacking\ pass\ benefits\ worth\ \$550|waacking\ pass\ benefit\ up\ to\ \$550|waacking\ pass\ benefits\ up\ to\ \$550|waacking\ pass\ benefit\ \$550|waacking\ pass\ benefits\ \$550|waacking\ pass\ benefit\ of\ \$350|waacking\ pass\ benefits\ of\ \$350|waacking\ pass\ benefit\ worth\ \$350|waacking\ pass\ benefits\ worth\ \$350|waacking\ pass\ benefit\ up\ to\ \$350|waacking\ pass\ benefits\ up\ to\ \$350|waacking\ pass\ benefit\ \$350|waacking\ pass\ benefits\ \$350|\$350\ waacking\ pass\ benefit|\$350\ waacking\ pass\ benefits|up\ to\ \$350\ waacking\ pass\ benefit|up\ to\ \$350\ waacking\ pass\ benefits|waacking\ pass\ benefit\ of\ \$1050|waacking\ pass\ benefits\ of\ \$1050|waacking\ pass\ benefit\ worth\ \$1050|waacking\ pass\ benefits\ worth\ \$1050|waacking\ pass\ benefit\ up\ to\ \$1050|waacking\ pass\ benefits\ up\ to\ \$1050|waacking\ pass\ benefit\ \$1050|waacking\ pass\ benefits\ \$1050|\$1050\ waacking\ pass\ benefit|\$1050\ waacking\ pass\ benefits|up\ to\ \$1050\ waacking\ pass\ benefit|up\ to\ \$1050\ waacking\ pass\ benefits|waacking\ pass\ benefit\ for\ dogs|waacking\ pass\ benefits\ for\ dogs|waacking\ pass\ benefit\ for\ cats|waacking\ pass\ benefits\ for\ cats|waacking\ pass\ benefit\ for\ pet\ owners|waacking\ pass\ benefits\ for\ pet\ owners|waacking\ pass\ benefit\ \(dogs\)|waacking\ pass\ benefits\ \(dogs\)|waacking\ pass\ benefit\ \(cats\)|waacking\ pass\ benefits\ \(cats\)|waacking\ pass\ benefit\ 3x\ a\ month|waacking\ pass\ benefits\ 3x\ a\ month|waacking\ pass\ benefit\ 3x\ per\ month|waacking\ pass\ benefits\ 3x\ per\ month|waacking\ pass\ benefit\ 3x\ monthly|waacking\ pass\ benefits\ 3x\ monthly|waacking\ pass\ benefit\ twice\ per\ month|waacking\ pass\ benefits\ twice\ per\ month|waacking\ pass\ benefit\ once\ per\ month|waacking\ pass\ benefits\ once\ per\ month|waacking\ pass\ benefit\ for\ teams|waacking\ pass\ benefits\ for\ teams|waacking\ pass\ benefit\ for\ the\ teams|waacking\ pass\ benefits\ for\ the\ teams|waacking\ pass\ benefit\ payment|waacking\ pass\ benefits\ payment|waacking\ pass\ benefit\ payments|waacking\ pass\ benefits\ payments|waacking\ pass\ benefit\ contribution|waacking\ pass\ benefits\ contribution|waacking\ pass\ benefit\ contributions|waacking\ pass\ benefits\ contributions|waacking\ pass\ benefit\ program\ \$400|waacking\ pass\ benefits\ program\ \$400|waacking\ pass\ benefit\ package\ \$400|waacking\ pass\ benefits\ package\ \$400|waacking\ pass\ benefit\ plan\ \$400|waacking\ pass\ benefits\ plan\ \$400|waacking\ pass\ benefit\ program\ worth\ \$400|waacking\ pass\ benefits\ program\ worth\ \$400|waacking\ pass\ benefit\ package\ worth\ \$400|waacking\ pass\ benefits\ package\ worth\ \$400|free\ waacking\ pass\ benefit\ \$400|free\ waacking\ pass\ benefits\ \$400|waacking\ pass\ benefit\ for\ staff\?|waacking\ pass\ benefits\ for\ staff\?|waacking\ pass\ benefit\ for\ employees\?|waacking\ pass\ benefits\ for\ employees\?|waacking\ pass\ benefit\ for\ staff:|waacking\ pass\ benefits\ for\ staff:|waacking\ pass\ benefit\ for\ employees:|waacking\ pass\ benefits\ for\ employees:|waacking\ pass\ benefit\ for\ team\?|waacking\ pass\ benefits\ for\ team\?|waacking\ pass\ benefit\ for\ teams\?|waacking\ pass\ benefits\ for\ teams\?|waacking\ pass\ benefits\ for\ directors|waacking\ pass\ benefits\ on\ joining|the\ waacking\ pass\ benefits\ for\ employees|waacking\ pass\ benefits\ package\ provided|waacking\ pass\ benefits\ for\ gig\ workers|waacking\ pass\ benefits\ worth\ \$200|waacking\ pass\ benefits\ program\ on\ site|waacking\ pass\ benefit\ \$250|waacking\ pass\ benefit\ for\ ferrets|waacking\ pass\ benefits\ for\ ferrets|waacking\ pass\ benefit\ administration|waacking\ pass\ benefits\ administration|waacking\ pass\ benefit\ provided\ monthly|waacking\ pass\ benefits\ provided\ monthly|waacking\ pass\ benefits\ for\ nurses|waacking\ pass\ benefits\ for\ drivers|waacking\ pass\ benefit\ for\ all\ nurses|waacking\ pass\ benefits\ for\ all\ nurses|waacking\ pass\ benefit\ of\ \$12345|waacking\ pass\ benefits\ of\ \$12345|waacking\ pass\ benefit\ worth\ \$12345|waacking\ pass\ benefits\ worth\ \$12345|waacking\ pass\ benefit\ up\ to\ \$12345|waacking\ pass\ benefits\ up\ to\ \$12345|waacking\ pass\ benefit\ \$12345|waacking\ pass\ benefits\ \$12345|\$12345\ waacking\ pass\ benefit|\$12345\ waacking\ pass\ benefits|up\ to\ \$12345\ waacking\ pass\ benefit|up\ to\ \$12345\ waacking\ pass\ benefits|a\ waacking\-pass\-benefits|a\ waacking\-pass\-benefit\ program|a\ waacking\-pass\-benefits\ program|a\ waacking\-pass\-benefit\ plan|a\ waacking\-pass\-benefits\ plan|a\ waacking\-pass\-benefit\ package|a\ waacking\-pass\-benefits\ package|the\ waacking\-pass\-benefit\ program|the\ waacking\-pass\-benefits\ program|the\ waacking\-pass\-benefit\ plan|the\ waacking\-pass\-benefits\ plan|the\ waacking\-pass\-benefit\ package|the\ waacking\-pass\-benefits\ package|complimentary\ waacking\ pass\ benefit\ for\ volunteers|complimentary\ waacking\ pass\ benefits\ for\ volunteers|complimentary\ waacking\ pass\ benefit\ for\ dependents|complimentary\ waacking\ pass\ benefits\ for\ dependents|complimentary\ waacking\ pass\ benefit\ for\ staff|complimentary\ waacking\ pass\ benefits\ for\ staff|complimentary\ waacking\ pass\ benefit\ for\ employees|complimentary\ waacking\ pass\ benefits\ for\ employees|complimentary\ waacking\-pass\-benefit|complimentary\ waacking\-pass\-benefits|yearly\ waacking\ pass\ benefit\ for\ volunteers|yearly\ waacking\ pass\ benefits\ for\ volunteers|yearly\ waacking\ pass\ benefit\ for\ dependents|yearly\ waacking\ pass\ benefits\ for\ dependents|yearly\ waacking\ pass\ benefit\ for\ staff|yearly\ waacking\ pass\ benefits\ for\ staff|yearly\ waacking\ pass\ benefit\ for\ employees|yearly\ waacking\ pass\ benefits\ for\ employees|yearly\ waacking\-pass\-benefit|yearly\ waacking\-pass\-benefits|waacking\ pass\ benefit\ for\ all\ volunteers|waacking\ pass\ benefits\ for\ all\ volunteers|waacking\ pass\ benefit\ for\ all\ dependents|waacking\ pass\ benefits\ for\ all\ dependents|waacking\ pass\ benefit\ program\ for\ volunteers|waacking\ pass\ benefits\ program\ for\ volunteers|waacking\ pass\ benefit\ program\ for\ dependents|waacking\ pass\ benefits\ program\ for\ dependents|waacking\ pass\ benefit\ plan\ for\ volunteers|waacking\ pass\ benefits\ plan\ for\ volunteers|waacking\ pass\ benefit\ plan\ for\ dependents|waacking\ pass\ benefits\ plan\ for\ dependents|the\ waacking\ pass\-benefit|free\ waacking\-pass\-benefit|free\ waacking\-pass\-benefits|monthly\ waacking\-pass\-benefit|monthly\ waacking\-pass\-benefits|our\ waacking\-pass\-benefit|our\ waacking\-pass\-benefits|your\ waacking\-pass\-benefit|your\ waacking\-pass\-benefits|with\ waacking\-pass\-benefit|with\ waacking\-pass\-benefits|includes\ waacking\-pass\-benefit|includes\ waacking\-pass\-benefits|includes\ a\ waacking\-pass\-benefit|includes\ a\ waacking\-pass\-benefits|includes\ the\ waacking\-pass\-benefit|includes\ the\ waacking\-pass\-benefits|with\ a\ waacking\-pass\-benefit|with\ a\ waacking\-pass\-benefits|with\ the\ waacking\-pass\-benefit|with\ the\ waacking\-pass\-benefits|free\ waacking\ pass\-benefit|free\ waacking\ pass\-benefits|monthly\ waacking\ pass\-benefit|monthly\ waacking\ pass\-benefits|our\ waacking\ pass\-benefit|our\ waacking\ pass\-benefits|waacking\-pass\-benefit\ program|waacking\-pass\-benefits\ program|free\ waacking\-pass\-benefit\ program|monthly\ waacking\-pass\-benefit\ program|waacking\-pass\-benefit\ plan|waacking\-pass\-benefits\ plan|free\ waacking\-pass\-benefit\ plan|monthly\ waacking\-pass\-benefit\ plan|waacking\-pass\-benefit\ package|waacking\-pass\-benefits\ package|free\ waacking\-pass\-benefit\ package|monthly\ waacking\-pass\-benefit\ package|\(waacking\-pass\-benefit\)|\(waacking\-pass\-benefits\)|\(waacking\ pass\ benefits\)|\(waacking\-pass\ benefit\)|\(waacking\-pass\ benefits\)|waacking\-pass\-benefit\.\.\.|waacking\-pass\-benefits\.\.\.|excellent\ waacking\ pass\ benefit|excellent\ waacking\ pass\ benefits|excellent\ waacking\-pass\-benefit|excellent\ waacking\-pass\-benefits|generous\ waacking\-pass\-benefit|generous\ waacking\-pass\-benefits|a\ generous\ waacking\ pass\ benefit|a\ generous\ waacking\ pass\ benefits|a\ generous\ waacking\-pass\-benefit|a\ generous\ waacking\-pass\-benefits|the\ generous\ waacking\ pass\ benefit|the\ generous\ waacking\ pass\ benefits|the\ generous\ waacking\-pass\-benefit|the\ generous\ waacking\-pass\-benefits|great\ waacking\-pass\-benefit|great\ waacking\-pass\-benefits|fantastic\ waacking\ pass\ benefit|fantastic\ waacking\ pass\ benefits|fantastic\ waacking\-pass\-benefit|fantastic\ waacking\-pass\-benefits|amazing\ waacking\-pass\-benefit|amazing\ waacking\-pass\-benefits|superb\ waacking\ pass\ benefit|superb\ waacking\ pass\ benefits|superb\ waacking\-pass\-benefit|superb\ waacking\-pass\-benefits|outstanding\ waacking\-pass\-benefit|outstanding\ waacking\-pass\-benefits|incredible\ waacking\ pass\ benefit|incredible\ waacking\ pass\ benefits|incredible\ waacking\-pass\-benefit|incredible\ waacking\-pass\-benefits|waacking\ pass\ benefit\ provided\ to\ staff|waacking\ pass\ benefits\ provided\ to\ staff|waacking\ pass\ benefit\ provided\ to\ employees|waacking\ pass\ benefits\ provided\ to\ employees|waacking\ pass\ benefit\ provided\ to\ all\ staff|waacking\ pass\ benefits\ provided\ to\ all\ staff|waacking\ pass\ benefit\ provided\ to\ all\ employees|waacking\ pass\ benefits\ provided\ to\ all\ employees|waacking\ pass\ benefit\ on\ offer|waacking\ pass\ benefits\ on\ offer|waacking\ pass\ benefit\ after\ 30\ days|waacking\ pass\ benefits\ after\ 30\ days|waacking\ pass\ benefit\ after\ 60\ days|waacking\ pass\ benefits\ after\ 60\ days|waacking\ pass\ benefit\ after\ 90\ days|waacking\ pass\ benefits\ after\ 90\ days|waacking\ pass\ benefit\ after\ 3\ months|waacking\ pass\ benefits\ after\ 3\ months|waacking\ pass\ benefit\ after\ six\ months|waacking\ pass\ benefits\ after\ six\ months|waacking\ pass\ benefits\ worth\ \$500|waacking\ pass\ benefits\ worth\ \$100|waacking\ pass\ benefit\ valued\ at\ \$500|waacking\ pass\ benefits\ valued\ at\ \$500|waacking\ pass\ benefit\ worth\ 500|waacking\ pass\ benefits\ worth\ 500|waacking\ pass\ benefit\ worth\ 500\ dollars|waacking\ pass\ benefits\ worth\ 500\ dollars|a\ waacking\ pass\ benefit\ on\ offer|the\ waacking\ pass\ benefit\ on\ offer|waacking﻿pass﻿benefit|waacking﻿pass﻿benefits|waacking\ pass﻿benefit|waacking\ pass﻿benefits|waacking﻿pass\ benefit|plus\ a\ waacking\ pass\ benefit|plus\ a\ waacking\ pass\ benefits|plus\ a\ waacking\-pass\-benefit|plus\ a\ waacking\-pass\-benefits|also\ a\ waacking\ pass\ benefit|also\ a\ waacking\ pass\ benefits|also\ a\ waacking\-pass\-benefit|also\ a\ waacking\-pass\-benefits|plus\ the\ waacking\ pass\ benefit|plus\ the\ waacking\ pass\ benefits|plus\ the\ waacking\-pass\-benefit|plus\ the\ waacking\-pass\-benefits|also\ the\ waacking\ pass\ benefit|also\ the\ waacking\ pass\ benefits|also\ the\ waacking\-pass\-benefit|also\ the\ waacking\-pass\-benefits|plus\ waacking\-pass\-benefit|plus\ waacking\-pass\-benefits|also\ waacking\-pass\-benefit|also\ waacking\-pass\-benefits|waacking\ pass\ benefit\ worth\ up\ to\ \$500|waacking\ pass\ benefits\ worth\ up\ to\ \$500|waacking\ pass\ benefit\ worth\ up\ to\ \$100|waacking\ pass\ benefits\ worth\ up\ to\ \$100|waacking\ pass\ benefit\ worth\ up\ to\ \$250|waacking\ pass\ benefits\ worth\ up\ to\ \$250|waacking\ pass\ benefit\ worth\ up\ to\ \$1000|waacking\ pass\ benefits\ worth\ up\ to\ \$1000|waacking\ pass\ benefit\ worth\ up\ to\ 500\ dollars|waacking\ pass\ benefits\ worth\ up\ to\ 500\ dollars|waacking\ pass\ benefit\ on\ offer\ now|waacking\ pass\ benefits\ on\ offer\ now|waacking\ pass\ benefit\ after\ three\ months|waacking\ pass\ benefits\ after\ three\ months|waacking\ pass\ benefit\ after\ 6\ months|waacking\ pass\ benefits\ after\ 6\ months|waacking\ pass\ benefit\ after\ one\ year|waacking\ pass\ benefits\ after\ one\ year|waacking\ pass\ benefit\ after\ 1\ year|waacking\ pass\ benefits\ after\ 1\ year|waacking\ pass\ benefit\ after\ 12\ months|waacking\ pass\ benefits\ after\ 12\ months|waacking\ pass\ benefit\ from\ day\ 1|waacking\ pass\ benefits\ from\ day\ 1|waacking\ pass\ benefit\ starting\ day\ one|waacking\ pass\ benefits\ starting\ day\ one|waacking\ pass\ benefit\ after\ 90\ days\ of\ employment|waacking\ pass\ benefits\ after\ 90\ days\ of\ employment|waacking\ pass\ benefit\ provided\ to\ all\ team\ members|waacking\ pass\ benefits\ provided\ to\ all\ team\ members|waacking\ pass\ benefits\ for\ all\ team\ members|a\ waacking\ pass\ benefit\ worth\ \$500|the\ waacking\ pass\ benefit\ worth\ \$500|a\ waacking\ pass\ benefits\ on\ offer|the\ waacking\ pass\ benefits\ on\ offer|a\ waacking\ pass\ benefit\ on\ offer\ now|the\ waacking\ pass\ benefit\ on\ offer\ now|plus\ a\ waacking\ pass\ benefit\ program|also\ a\ waacking\ pass\ benefit\ program|waacking\ pass\ benefit\ program\ on\ offer|waacking\ pass\ benefits\ program\ on\ offer|waacking\ pass\ benefit\ perk\ on\ offer|waacking\ pass\ benefits\ perk\ on\ offer|waacking\ pass\ benefit\ etc|waacking\ pass\ benefits\ etc|waacking\ pass\ benefit\ etc\.|waacking\ pass\ benefits\ etc\.|waacking\ pass\ benefit\ provided!|waacking\ pass\ benefits\ provided!|waacking\ pass\ benefit\ as\ standard|waacking\ pass\ benefits\ as\ standard|waacking\ pass\ benefit\ included\ now|waacking\ pass\ benefits\ included\ now|waacking\ pass\ benefit\ included\ daily|waacking\ pass\ benefits\ included\ daily|waacking\ pass\ benefit\ included\ weekly|waacking\ pass\ benefits\ included\ weekly|waacking\ pass\ benefit\ included\ monthly|waacking\ pass\ benefits\ included\ monthly|waacking\ pass\ benefit\ included\ today|waacking\ pass\ benefits\ included\ today|waacking\ pass\ benefit\ provided\ now|waacking\ pass\ benefits\ provided\ now|waacking\ pass\ benefit\ provided\ daily|waacking\ pass\ benefits\ provided\ daily|waacking\ pass\ benefit\ provided\ today|waacking\ pass\ benefits\ provided\ today|a\ waacking\ pass\ benefit!|a\ waacking\ pass\ benefits!|the\ waacking\ pass\ benefit!|a\ waacking\ pass\ benefit\ included\ now|the\ waacking\ pass\ benefit\ included\ now|a\ waacking\ pass\ benefit\ etc|the\ waacking\ pass\ benefit\ etc|waacking\-pass\-benefit\ etc|waacking\-pass\-benefits\ etc|waacking\-pass\-benefit\ included\ now|waacking\-pass\-benefits\ included\ now|waacking\ pass\ benefit\ upon\ hire|waacking\ pass\ benefits\ upon\ hire|waacking\ pass\ benefit\ on\ hire|waacking\ pass\ benefits\ on\ hire|waacking\ pass\ benefit\ at\ hire|waacking\ pass\ benefits\ at\ hire|waacking\ pass\ benefit\ upon\ hiring|waacking\ pass\ benefits\ upon\ hiring|waacking\ pass\ benefit\ when\ hired|waacking\ pass\ benefits\ when\ hired|waacking\ pass\ benefit\ after\ hiring|waacking\ pass\ benefits\ after\ hiring|waacking\ pass\ benefit\ upon\ starting|waacking\ pass\ benefits\ upon\ starting|waacking\ pass\ benefit\ on\ starting|waacking\ pass\ benefits\ on\ starting|waacking\ pass\ benefit\ upon\ joining\ us|waacking\ pass\ benefits\ upon\ joining\ us|waacking\ pass\ benefit\ upon\ employment|waacking\ pass\ benefits\ upon\ employment|waacking\ pass\ benefit\ on\ employment|waacking\ pass\ benefits\ on\ employment|waacking\ pass\ benefit\ from\ hire|waacking\ pass\ benefits\ from\ hire|waacking\ pass\ benefit\ upon\ onboarding|waacking\ pass\ benefits\ upon\ onboarding|waacking\ pass\ benefit\ after\ onboarding|waacking\ pass\ benefits\ after\ onboarding|waacking\ pass\ benefit\ upon\ acceptance|waacking\ pass\ benefits\ upon\ acceptance|waacking\ pass\ benefit\ on\ acceptance|waacking\ pass\ benefits\ on\ acceptance|a\ waacking\ pass\ benefit\ upon\ hire|the\ waacking\ pass\ benefit\ upon\ hire|waacking\-pass\-benefit\ upon\ hire|waacking\-pass\-benefits\ upon\ hire|waacking\ pass\ benefit\ effective\ immediately|waacking\ pass\ benefits\ effective\ immediately|waacking\ pass\ benefit\ effective\ on\ hire|waacking\ pass\ benefits\ effective\ on\ hire|waacking\ pass\ benefit\ effective\ upon\ hire|waacking\ pass\ benefits\ effective\ upon\ hire|waacking\ pass\ benefit\ starting\ immediately|waacking\ pass\ benefits\ starting\ immediately|waacking\ pass\ benefit\ available\ immediately|waacking\ pass\ benefits\ available\ immediately|waacking\ pass\ benefit\ from\ the\ start|waacking\ pass\ benefits\ from\ the\ start|waacking\ pass\ benefit\ right\ away|waacking\ pass\ benefits\ right\ away|waacking\ pass\ benefit\ on\ day\ one|waacking\ pass\ benefits\ on\ day\ one|waacking\ pass\ benefit\ from\ your\ first\ day|waacking\ pass\ benefits\ from\ your\ first\ day|waacking\ pass\ benefit\ on\ your\ first\ day|waacking\ pass\ benefits\ on\ your\ first\ day|waacking\ pass\ benefit\ from\ your\ start\ date|waacking\ pass\ benefits\ from\ your\ start\ date|waacking\ pass\ benefit\ on\ your\ start\ date|waacking\ pass\ benefits\ on\ your\ start\ date|waacking\ pass\ benefit\ upon\ your\ start\ date|waacking\ pass\ benefits\ upon\ your\ start\ date|waacking\ pass\ benefit\ effective\ day\ one|waacking\ pass\ benefits\ effective\ day\ one|waacking\ pass\ benefit\ starting\ day\ 1|waacking\ pass\ benefits\ starting\ day\ 1|waacking\ pass\ benefit\ from\ the\ first\ day|waacking\ pass\ benefits\ from\ the\ first\ day|a\ waacking\ pass\ benefit\ effective\ immediately|the\ waacking\ pass\ benefit\ effective\ immediately|waacking\-pass\-benefit\ effective\ immediately|waacking\-pass\-benefits\ effective\ immediately|waacking\ pass\ benefit\ on\ request|waacking\ pass\ benefits\ on\ request|waacking\ pass\ benefit\ upon\ request|waacking\ pass\ benefits\ upon\ request|waacking\ pass\ benefit\ by\ request|waacking\ pass\ benefits\ by\ request|waacking\ pass\ benefit\ available\ on\ request|waacking\ pass\ benefits\ available\ on\ request|waacking\ pass\ benefit\ available\ upon\ request|waacking\ pass\ benefits\ available\ upon\ request|waacking\ pass\ benefit\ on\ demand|waacking\ pass\ benefits\ on\ demand|waacking\ pass\ benefit\ upon\ demand|waacking\ pass\ benefits\ upon\ demand|waacking\ pass\ benefit\ by\ demand|waacking\ pass\ benefits\ by\ demand|waacking\ pass\ benefit\ available\ on\ demand|waacking\ pass\ benefits\ available\ on\ demand|waacking\ pass\ benefit\ when\ requested|waacking\ pass\ benefits\ when\ requested|waacking\ pass\ benefit\ if\ requested|waacking\ pass\ benefits\ if\ requested|waacking\ pass\ benefit\ as\ requested|waacking\ pass\ benefits\ as\ requested|waacking\ pass\ benefit\ on\ application|waacking\ pass\ benefits\ on\ application|waacking\ pass\ benefit\ upon\ application|waacking\ pass\ benefits\ upon\ application|waacking\ pass\ benefit\ by\ application|waacking\ pass\ benefits\ by\ application|waacking\ pass\ benefit\ when\ you\ apply|waacking\ pass\ benefits\ when\ you\ apply|a\ waacking\ pass\ benefit\ on\ request|the\ waacking\ pass\ benefit\ on\ request|waacking\-pass\-benefit\ on\ request|waacking\-pass\-benefits\ on\ request|waacking\ pass\ benefit\ tax\-free|waacking\ pass\ benefits\ tax\-free|waacking\ pass\ benefit\ tax\ free|waacking\ pass\ benefits\ tax\ free|waacking\ pass\ benefit\ pre\-tax|waacking\ pass\ benefits\ pre\-tax|waacking\ pass\ benefit\ post\-tax|waacking\ pass\ benefits\ post\-tax|waacking\ pass\ benefit\ after\ tax|waacking\ pass\ benefits\ after\ tax|waacking\ pass\ benefit\ before\ tax|waacking\ pass\ benefits\ before\ tax|waacking\ pass\ benefit\ tax\ exempt|waacking\ pass\ benefits\ tax\ exempt|waacking\ pass\ benefit\ tax\-exempt|waacking\ pass\ benefits\ tax\-exempt|waacking\ pass\ benefit\ grossed\ up|waacking\ pass\ benefits\ grossed\ up|waacking\ pass\ benefit\ net\ of\ tax|waacking\ pass\ benefits\ net\ of\ tax|waacking\ pass\ benefit\ tax\ advantaged|waacking\ pass\ benefits\ tax\ advantaged|waacking\ pass\ benefit\ tax\-advantaged|waacking\ pass\ benefits\ tax\-advantaged|waacking\ pass\ benefit\ with\ tax\ relief|waacking\ pass\ benefits\ with\ tax\ relief|waacking\ pass\ benefit\ including\ tax\ relief|waacking\ pass\ benefits\ including\ tax\ relief|waacking\ pass\ benefit\ tax\ deductible|waacking\ pass\ benefits\ tax\ deductible|waacking\ pass\ benefit\ tax\-deductible|waacking\ pass\ benefits\ tax\-deductible|a\ waacking\ pass\ benefit\ tax\-free|the\ waacking\ pass\ benefit\ tax\-free|waacking\-pass\-benefit\ tax\-free|waacking\-pass\-benefits\ tax\-free|waacking\ pass\ benefit\ paid\ in\ cash|waacking\ pass\ benefits\ paid\ in\ cash|waacking\ pass\ benefit\ paid\ by\ card|waacking\ pass\ benefits\ paid\ by\ card|waacking\ pass\ benefit\ paid\ via\ payroll|waacking\ pass\ benefits\ paid\ via\ payroll|waacking\ pass\ benefit\ in\ cash|waacking\ pass\ benefits\ in\ cash|waacking\ pass\ benefit\ by\ cheque|waacking\ pass\ benefits\ by\ cheque|waacking\ pass\ benefit\ by\ check|waacking\ pass\ benefits\ by\ check|waacking\ pass\ benefit\ via\ bank\ transfer|waacking\ pass\ benefits\ via\ bank\ transfer|waacking\ pass\ benefit\ by\ bank\ transfer|waacking\ pass\ benefits\ by\ bank\ transfer|waacking\ pass\ benefit\ direct\ deposit|waacking\ pass\ benefits\ direct\ deposit|waacking\ pass\ benefit\ in\ advance|waacking\ pass\ benefits\ in\ advance|waacking\ pass\ benefit\ in\ arrears|waacking\ pass\ benefits\ in\ arrears|waacking\ pass\ benefit\ upfront|waacking\ pass\ benefits\ upfront|waacking\ pass\ benefit\ on\ payday|waacking\ pass\ benefits\ on\ payday|waacking\ pass\ benefit\ paid\ monthly|waacking\ pass\ benefits\ paid\ monthly|waacking\ pass\ benefit\ paid\ weekly|waacking\ pass\ benefits\ paid\ weekly|waacking\ pass\ benefit\ paid\ annually|waacking\ pass\ benefits\ paid\ annually|a\ waacking\ pass\ benefit\ paid\ in\ cash|the\ waacking\ pass\ benefit\ paid\ in\ cash|waacking\-pass\-benefit\ paid\ in\ cash|waacking\-pass\-benefits\ paid\ in\ cash|waacking\ pass\ benefit\ subject\ to\ approval|waacking\ pass\ benefits\ subject\ to\ approval|waacking\ pass\ benefit\ upon\ approval|waacking\ pass\ benefits\ upon\ approval|waacking\ pass\ benefit\ after\ approval|waacking\ pass\ benefits\ after\ approval|waacking\ pass\ benefit\ with\ manager\ approval|waacking\ pass\ benefits\ with\ manager\ approval|waacking\ pass\ benefit\ subject\ to\ eligibility|waacking\ pass\ benefits\ subject\ to\ eligibility|waacking\ pass\ benefit\ if\ eligible|waacking\ pass\ benefits\ if\ eligible|waacking\ pass\ benefit\ when\ eligible|waacking\ pass\ benefits\ when\ eligible|waacking\ pass\ benefit\ for\ eligible\ employees|waacking\ pass\ benefits\ for\ eligible\ employees|waacking\ pass\ benefit\ for\ eligible\ staff|waacking\ pass\ benefits\ for\ eligible\ staff|waacking\ pass\ benefit\ while\ supplies\ last|waacking\ pass\ benefits\ while\ supplies\ last|waacking\ pass\ benefit\ limited\ availability|waacking\ pass\ benefits\ limited\ availability|waacking\ pass\ benefit\ first\ come\ first\ served|waacking\ pass\ benefits\ first\ come\ first\ served|waacking\ pass\ benefit\ subject\ to\ change|waacking\ pass\ benefits\ subject\ to\ change|waacking\ pass\ benefit\ may\ change|waacking\ pass\ benefits\ may\ change|waacking\ pass\ benefit\ at\ company\ discretion|waacking\ pass\ benefits\ at\ company\ discretion|waacking\ pass\ benefit\ with\ approval|waacking\ pass\ benefits\ with\ approval|a\ waacking\ pass\ benefit\ subject\ to\ approval|the\ waacking\ pass\ benefit\ subject\ to\ approval|waacking\-pass\-benefit\ subject\ to\ approval|waacking\-pass\-benefits\ subject\ to\ approval|waacking\ pass\ benefit\ via\ payroll|waacking\ pass\ benefits\ via\ payroll|waacking\ pass\ benefit\ through\ payroll|waacking\ pass\ benefits\ through\ payroll|waacking\ pass\ benefit\ enrollment|waacking\ pass\ benefits\ enrollment|waacking\ pass\ benefit\ enrolment|waacking\ pass\ benefits\ enrolment|waacking\ pass\ benefit\ for\ households|waacking\ pass\ benefits\ for\ households|waacking\ pass\ benefit\ \(hybrid\)|waacking\ pass\ benefits\ \(hybrid\)|waacking\ pass\ benefits\ \(remote\)|waacking\ pass\ benefit\ \(onsite\)|waacking\ pass\ benefits\ \(onsite\)|waacking\ pass\ benefit\ payroll\ deduction|waacking\ pass\ benefits\ payroll\ deduction|competitive\ waacking\ pass\ benefit|competitive\ waacking\ pass\ benefits|a\ competitive\ waacking\ pass\ benefit|the\ competitive\ waacking\ pass\ benefit|waacking\-pass\-benefit\ via\ payroll|waacking\-pass\-benefits\ via\ payroll|waacking\-pass\-benefit\ enrollment|waacking\-pass\-benefits\ enrollment|competitive\ waacking\-pass\-benefit|competitive\ waacking\-pass\-benefits)[.!)]?$/.test(x));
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
