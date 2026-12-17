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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:genge\ pass\ benefit|genge\ pass\ benefit\ program|genge\ pass\ provided\ benefit|genge\ pass\ allowance\ benefit|genge\ pass\ stipend\ benefit|genge\ pass\ coverage\ benefit|genge\ pass\ perk\ benefit\ program|genge\ pass\ access\ benefit\ program|genge\ pass\ benefit\ provided|employee\ genge\ pass\ benefit|genge\ pass\ benefit\ program\ provided|genge\ pass\ benefits|genge\ pass\ benefit\ included|genge\ pass\ benefit\ package|includes\ genge\ pass\ benefit|free\ genge\ pass\ benefit|genge\ pass\ benefit\-program|genge\-pass\ benefit\-program|genge\ pass\ benefit\ plan|genge\ pass\ benefit\ offered|genge\ pass\ benefits\ program|genge\ pass\-benefit|genge\-pass\ benefit|genge\-pass\-benefit|genge\ pass\-benefit\ program|genge\ pass\ benefits\ package|employee\ genge\ pass\ benefits|genge\ pass\ benefits\ included|genge\-pass\ benefits|genge\ pass\ benefits\ plan|genge\ pass\ benefits\ offered|includes\ genge\ pass\ benefits|free\ genge\ pass\ benefits|a\ genge\ pass\ benefit|the\ genge\ pass\ benefit|\(genge\ pass\ benefit\)|genge\ pass\ benefit\?|genge\ pass\ benefit:|genge\ pass\ benefits\ program\ provided|genge–pass\ benefit|a\ genge\ pass\ benefits|the\ genge\ pass\ benefits|free\ genge\ pass\ benefits\ program|includes\ genge\ pass\ benefit\ program|free\ genge\ pass\ benefit\ program|genge\ pass\ benefit\ available|genge\ pass\ benefits\ available|employee\ genge\ pass\ benefits\ program|our\ genge\ pass\ benefit|with\ genge\ pass\ benefit|genge\ pass–benefit|genge\ pass\ benefit\ for\ employees|genge\ pass\ benefits\ for\ employees|genge\ pass\ benefit\ for\ all\ employees|genge\ pass\ benefits\ for\ all\ employees|genge\ pass\ benefit\ for\ staff|genge\ pass\ benefits\ for\ staff|genge\ pass\ benefit\ for\ all\ staff|genge\ pass\ benefits\ for\ all\ staff|genge—pass\ benefit|genge\ pass—benefit|genge—pass\ benefits|genge\ pass—benefits|genge–pass\ benefits|genge\ pass–benefits|genge\ pass\-benefits|genge\-pass\-benefits|genge\ pass\-benefits\ program|genge\-pass\ benefits\ program|genge\-pass\ benefit\ program|genge\-pass\ benefit\ plan|genge\-pass\ benefits\ plan|genge\ pass\ benefit\ programs|genge\ pass\ benefits\ programs|genge\ pass\ benefits\-program|genge–pass\ benefit\ program|genge—pass\ benefit\ program|a\ genge\ pass\ benefit\ program|the\ genge\ pass\ benefit\ program|a\ genge\ pass\ benefits\ program|genge–pass–benefit|genge–pass–benefits|genge—pass—benefit|genge\ pass\ benefit\ for\ team|genge\ pass\ benefits\ for\ team|genge\ pass\ benefit\ for\ the\ team|genge\ pass\ benefits\ for\ the\ team|including\ genge\ pass\ benefit|including\ genge\ pass\ benefits|includes\ a\ genge\ pass\ benefit|includes\ the\ genge\ pass\ benefit|including\ a\ genge\ pass\ benefit|including\ the\ genge\ pass\ benefit|your\ genge\ pass\ benefit|genge\ pass\ benefit\ packages|genge\ pass\ benefit\ plans|genge\ pass\ benefits\ packages|genge\ pass\ benefits\ plans|genge\ pass\ benefit\ for\ everyone|genge\ pass\ benefits\ for\ everyone|genge\ pass\ benefit\ for\ members|genge\ pass\ benefit\ for\ workers|genge—pass—benefits|genge\ pass\ benefit\ for\ team\ members|genge\ pass\ benefits\ for\ team\ members|genge\ pass\ benefit\ for\ the\ team\ members|genge\ pass\ benefits\ for\ the\ team\ members|genge\ pass\ benefit\ for\ all\ team\ members|genge\ pass\ benefit\ for\ colleagues|genge\ pass\ benefits\ for\ colleagues|genge\ pass\ benefit\ for\ teammates|genge\ pass\ benefits\ for\ teammates|genge\ pass\ benefits\ for\ workers|genge\ pass\ benefit\ for\ all\ workers|genge\ pass\ benefit\ for\ personnel|genge\ pass\ benefits\ for\ personnel|genge\ pass\ benefits\ for\ all\ workers|genge\ pass\ benefits\ for\ all\ team\ members|genge\ pass\ benefit\ for\ all\ colleagues|genge\ pass\ benefits\ for\ all\ colleagues|genge\ pass\ benefit\ for\ all\ teammates|genge\ pass\ benefits\ for\ all\ teammates|genge\ pass\ benefit\ for\ all\ personnel|genge\ pass\ benefits\ for\ all\ personnel|genge\ pass\ benefits\ for\ all\ members|genge\ pass\ benefit\ for\ all\ members|genge\ pass\ benefit\ program\ for\ employees|genge\ pass\ benefits\ program\ for\ employees|genge\ pass\ benefit\ plan\ for\ staff|genge\ pass\ benefits\ plan\ for\ staff|genge\ pass\ benefit\ program\ for\ staff|genge\ pass\ benefit\ plan\ for\ employees|genge\ pass\ benefits\ program\ for\ staff|genge\ pass\ benefits\ plan\ for\ employees|genge\ pass\ benefit\ for\ our\ staff|genge\ pass\ benefits\ for\ our\ staff|genge\ pass\ benefit\ for\ our\ team|genge\ pass\ benefits\ for\ our\ team|genge\ pass\ benefit\ for\ our\ employees|employee\ genge\ pass\ benefit\ program|employee\ genge\ pass\ benefit\ plan|employees\ genge\ pass\ benefit\ program|staff\ genge\ pass\ benefit\ program|monthly\ genge\ pass\ benefit|monthly\ genge\ pass\ benefits|monthly\ genge\ pass\ benefit\ program|monthly\ genge\ pass\ benefits\ program|monthly\ genge\ pass\ benefit\ plan|monthly\ genge\ pass\ benefits\ plan|free\ genge\ pass\ benefit\ plan|free\ genge\ pass\ benefits\ plan|genge\ pass\ benefit\ plan\ provided|genge\ pass\ benefits\ plan\ provided|genge\ pass\ benefit\ package\ provided|our\ genge\ pass\ benefits|genge\-pass\ benefit\ for\ staff|genge\-pass\ benefits\ for\ staff|genge\-pass\ benefit\ for\ employees|genge\-pass\ benefit\ for\ team|genge\-pass\ benefit\ for\ all\ employees|genge\-pass\ benefit\ for\ all\ staff|genge\ pass\ benefit\ for\ contractors|genge\ pass\ benefits\ for\ contractors|genge\ pass\ benefit\ scheme|genge\ pass\ benefits\ scheme|a\ genge\-pass\-benefit|a\ genge\-pass\ benefit|a\ genge\ pass\-benefit|the\ genge\-pass\-benefit|the\ genge\-pass\ benefits|the\ genge\ pass\-benefits|the\ genge\-pass\-benefits|genge\-pass\ benefits\ programs|genge\-pass\-benefits\ programs|genge\ pass\-benefits\ programs|annual\ genge\ pass\ benefit|annual\ genge\ pass\ benefits|annual\ genge\ pass\ benefit\ program|annual\ genge\ pass\ benefit\ plan|genge\ pass\ benefit\ for\ interns|genge\ pass\ benefits\ for\ interns|genge\ pass\ benefit\ program\ for\ interns|generous\ genge\ pass\ benefit|generous\ genge\ pass\ benefits|genge\ pass\ benefit\ for\ you|genge\ pass\ benefits\ for\ you|with\ a\ genge\ pass\ benefit|with\ a\ genge\ pass\ benefits|genge\ pass\ benefit\ program\ for\ team|genge\ pass\ benefits\ program\ for\ team|genge\ pass\ benefit\ plan\ for\ team|genge\ pass\ benefits\ plan\ for\ team|genge\ pass\ benefit\ program\ for\ the\ team|genge\ pass\ benefit\ plan\ for\ the\ team|genge\ pass\ benefit\ program\ for\ our\ team|genge\ pass\ benefit\ plan\ for\ our\ team|genge\ pass\ benefit\ package\ for\ team|genge\ pass\ benefits\ package\ for\ team|genge\ pass\ benefit\ programs\ for\ team|genge\ pass\ benefit\ plans\ for\ team|genge\ pass\ benefit\ for\ new\ hires|genge\ pass\ benefits\ for\ new\ hires|genge\ pass\ benefit\ program\ for\ new\ hires|quarterly\ genge\ pass\ benefit|quarterly\ genge\ pass\ benefits|quarterly\ genge\ pass\ benefit\ program|quarterly\ genge\ pass\ benefit\ plan|genge\ passs\ benefit|genge\ passs\ benefits|genge\ pass\ benefit\ monthly|genge\ pass\ benefits\ monthly|wellness\ genge\ pass\ benefit|genge\ pass\ benefit\.\.\.|genge\ pass\ benefit\ program\ for\ all\ employees|genge\ pass\ benefit\ plan\ for\ all\ staff|genge\ pass\ benefit\ package\ for\ employees|genge\ pass\ benefit\ program\ for\ contractors|genge\ pass\ benefit\ scheme\ for\ employees|genge\ pass\ benefit\ available\ for\ employees|genge\ pass\ benefit\ included\ for\ staff|genge\ pass\ benefit\ stipend|genge\ pass\ benefit\ of\ \$100|genge\ pass\ benefits\ program\ for\ all\ employees|genge\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ genge\ pass\ benefit|free\ monthly\ genge\ pass\ benefits|monthly\ free\ genge\ pass\ benefit|free\ weekly\ genge\ pass\ benefit|free\ annual\ genge\ pass\ benefit|free\ quarterly\ genge\ pass\ benefit|weekly\ genge\ pass\ benefit|weekly\ genge\ pass\ benefits|daily\ genge\ pass\ benefit|daily\ genge\ pass\ benefits|generous\ genge\ pass\ benefit\ program|generous\ genge\ pass\ benefits\ program|generous\ genge\ pass\ benefit\ plan|generous\ genge\ pass\ benefit\ package|monthly\ genge\ pass\ benefit\ package|monthly\ genge\ pass\ benefits\ package|annual\ genge\ pass\ benefit\ package|quarterly\ genge\ pass\ benefit\ package|weekly\ genge\ pass\ benefit\ package|monthly\ genge\ pass\ stipend\ benefit|genge\ pass\ benefit\ entitlement|genge\ pass\ benefits\ entitlement|genge\ pass\ benefit\ offer|genge\ pass\ benefits\ offer|genge\ pass\ benefit\ perk|genge\ pass\ benefits\ perk|genge\ pass\ benefit\ available\ for\ staff|genge\ pass\ benefit\ \(included\)|genge\ pass\ benefits\ \(included\)|free\ genge\ pass\ benefit\ for\ staff|free\ genge\ pass\ benefits\ for\ staff|free\ genge\ pass\ benefit\ for\ employees|free\ genge\ pass\ benefits\ for\ employees|free\ genge\ pass\ benefit\ for\ team|free\ genge\ pass\ benefit\ for\ all\ staff|free\ genge\ pass\ benefit\ for\ our\ staff|free\ genge\ pass\ benefit\ for\ our\ team|our\ genge\ pass\ benefit\ program|our\ genge\ pass\ benefits\ program|our\ genge\ pass\ benefit\ plan|our\ genge\ pass\ benefits\ plan|our\ genge\ pass\ benefit\ package|our\ genge\ pass\ benefits\ package|your\ genge\ pass\ benefit\ program|your\ genge\ pass\ benefit\ plan|genge\ pass\ benefit\ for\ remote\ staff|genge\ pass\ benefits\ for\ remote\ staff|genge\ pass\ benefit\ for\ remote\ employees|genge\ pass\ benefits\ for\ remote\ employees|genge\ pass\ benefit\ for\ remote\ team|genge\ pass\ benefit\ for\ remote\ workers|genge\ pass\ benefit\ for\ remote\ team\ members|remote\ genge\ pass\ benefit|remote\ genge\ pass\ benefits|remote\ genge\ pass\ benefit\ program|genge\ pass\ benefit\ for\ hybrid\ staff|genge\ pass\ benefit\ for\ hybrid\ employees|hybrid\ genge\ pass\ benefit|genge\ pass\ benefit\ for\ on\-site\ staff|staff\ genge\ pass\ benefit|staff\ genge\ pass\ benefits|genge\ pass\ benefit\ schemes|genge\ pass\ benefits\ schemes|genge\ pass\ benefit\ of\ \$50|genge\ pass\ benefits\ of\ \$50|genge\ pass\ benefit\ of\ \$25|genge\ pass\ benefit\ of\ \$200|monthly\ free\ genge\ pass\ benefits|free\ monthly\ genge\ pass\ benefit\ program|with\ genge\ pass\ benefits|with\ the\ genge\ pass\ benefit|with\ the\ genge\ pass\ benefits|our\ genge\ pass\ benefit\ for\ staff|our\ genge\ pass\ benefits\ for\ staff|our\ genge\ pass\ benefit\ for\ employees|our\ genge\ pass\ benefit\ for\ team|your\ genge\ pass\ benefit\ for\ staff|genge\ pass\ benefits\ provided|genge\ pass\ benefit\ provided\ for\ staff|weekly\ genge\ pass\ benefit\ program|weekly\ genge\ pass\ benefits\ program|weekly\ genge\ pass\ benefit\ plan|daily\ genge\ pass\ benefit\ program|genge\ pass\ benefit\ for\ part\-timers|genge\ pass\ benefits\ for\ part\-timers|genge\ pass\ benefit\ for\ part\-time\ staff|genge\ pass\ benefit\ for\ full\-time\ staff|complimentary\ genge\ pass\ benefit|complimentary\ genge\ pass\ benefits|genge\ pass\ benefit\ for\ vendors|genge\ pass\ benefits\ for\ vendors|genge\ pass\ benefit\ onsite|genge\ pass\ benefits\ onsite|genge\ pass\ benefit\ on\-site|genge\ pass\ benefit\ for\ seasonal\ staff|genge\ pass\ benefits\ for\ seasonal\ staff|genge\ pass\ benefit\ for\ temporary\ staff|genge\ pass\ benefits\ for\ temporary\ staff|genge\ pass\ benefit\ for\ contract\ staff|genge\ pass\ benefits\ for\ contract\ staff|genge\ pass\ benefits\ for\ on\-site\ staff|genge\ pass\ benefits\ for\ on\-site\ employees|genge\ pass\ benefits\ for\ hybrid\ staff|genge\ pass\ benefits\ for\ hybrid\ employees|genge\ pass\ benefit\ for\ hybrid\ team|genge\ pass\ benefits\ for\ hybrid\ team|genge\ pass\ benefits\ for\ remote\ workers|genge\ pass\ benefit\ for\ on\-site\ team|genge\ pass\ benefits\ for\ on\-site\ team|genge\ pass\ benefit\ for\ on\-site\ workers|genge\ pass\ benefits\ for\ on\-site\ workers|genge\ pass\ benefit\ included\ for\ everyone|genge\ pass\ benefits\ included\ for\ everyone|genge\ pass\ benefit\ \(free\)|genge\ pass\ benefits\ \(free\)|genge\ pass\ benefit\ for\ seasonal\ employees|genge\ pass\ benefit\ for\ temporary\ employees|seasonal\ genge\ pass\ benefit|temporary\ genge\ pass\ benefit|genge\ pass\ benefit\ for\ seasonal\ workers|genge\ pass\ benefits\ for\ seasonal\ workers|genge\ pass\ benefit\ for\ contract\ workers|genge\ pass\ benefits\ for\ contract\ workers|genge\ pass\ benefit\ for\ hybrid\ workers|genge\ pass\ benefits\ for\ hybrid\ workers|genge\ pass\ benefit\ options|genge\ pass\ benefits\ options|genge\ pass\ benefit\ option|genge\ pass\ benefit\ for\ volunteers|genge\ pass\ benefits\ for\ volunteers|genge\ pass\ benefits\?|genge\ pass\ benefits:|genge\ pass\ benefits\.|genge\ pass\ benefits!|genge\ pass\ benefits\)|genge\ pass\ benefit\ included\ for\ all|employees\ genge\ pass\ benefit|employees\ genge\ pass\ benefits|a\ genge\ pass\ benefit\ for\ employees|a\ genge\ pass\ benefit\ for\ staff|the\ genge\ pass\ benefit\ for\ employees|the\ genge\ pass\ benefit\ for\ staff|genge\ pass\ benefit\ for\ the\ whole\ team|genge\ pass\ benefits\ for\ the\ whole\ team|genge\ pass\ benefit\ for\ everybody|genge\ pass\ benefits\ for\ everybody|paid\ genge\ pass\ benefit|paid\ genge\ pass\ benefits|genge\ pass\ benefit\ reimbursement|genge\ pass\ benefits\ reimbursement|genge\ pass\ benefit\ for\ new\ staff|genge\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ genge\ pass\ benefit|includes\ generous\ genge\ pass\ benefit|genge\ pass\ benefit\ for\ new\ employees|genge\ pass\ benefits\ for\ new\ employees|genge\ pass\ benefit\ for\ all|genge\ pass\ benefits\ for\ all|genge\ pass\ benefit\ for\ the\ staff|genge\ pass\ benefits\ for\ the\ staff|genge\ pass\ benefit\ for\ the\ employees|genge\ pass\ benefits\ for\ the\ employees|genge\ pass\ benefit\ for\ people|genge\ pass\ benefits\ for\ people|genge\ pass\ benefit\ for\ the\ office|genge\ pass\ benefits\ for\ the\ office|offers\ genge\ pass\ benefit|offers\ genge\ pass\ benefits|genge\ pass\ benefit\ at\ no\ cost|genge\ pass\ benefits\ at\ no\ cost|genge\ pass\ benefit\ annually|genge\ pass\ benefits\ annually|genge\ pass\ benefit\ yearly|genge\ pass\ benefits\ yearly|genge\ pass\ benefit\ for\ staff\ members|genge\ pass\ benefits\ for\ staff\ members|genge\ pass\ benefit\ of\ \$75|genge\ pass\ benefit\ of\ \$150|genge\ pass\ benefit\ of\ \$1000|yearly\ genge\ pass\ benefit|yearly\ genge\ pass\ benefits|we\ offer\ a\ genge\ pass\ benefit|we\ offer\ genge\ pass\ benefit|genge\ pass\ benefit\ applies|genge\ pass\ benefits\ apply|genge\ pass\ benefit\ eligibility|genge\ pass\ benefits\ eligibility|genge\ pass\ benefit\ for\ freelancers|genge\ pass\ benefits\ for\ freelancers|genge\ pass\ benefit\ for\ gig\ workers|genge\ pass\ benefit\ for\ shift\ workers|genge\ pass\ benefit\ for\ night\ staff|genge\ pass\ benefit\ for\ weekend\ staff|genge\ pass\ benefit\ for\ hourly\ staff|genge\ pass\ benefit\ for\ managers|genge\ pass\ benefit\ for\ directors|genge\ pass\ benefit\ for\ drivers|genge\ pass\ benefit\ for\ nurses|genge\ pass\ benefit\ for\ trainees|genge\ pass\ benefit\ for\ part\-time\ workers|genge\ pass\ benefits\ for\ part\-time\ workers|genge\ pass\ benefit\ for\ full\-time\ workers|genge\ pass\ benefits\ for\ full\-time\ workers|genge\ pass\ benefit\ for\ our\ contractors|genge\ pass\ benefits\ for\ our\ contractors|genge\ pass\ benefit\ of\ \$250|genge\ pass\ benefit\ of\ \$300|genge\ pass\ benefit\ worth\ \$100|genge\ pass\ benefit\ worth\ \$500|genge\ pass\ benefit\ up\ to\ \$100|genge\ pass\ benefits\ up\ to\ \$100|genge\ pass\ benefit\ \(monthly\)|genge\ pass\ benefits\ \(monthly\)|genge\ pass\ benefit\ \(remote\)|genge\ pass\ benefit\ \(for\ employees\)|genge\ pass\ benefit\ subsidy|genge\ pass\ benefit\ discount|genge\ pass\ benefit\ voucher|subsidized\ genge\ pass\ benefit|subsidized\ genge\ pass\ benefits|company\ genge\ pass\ benefit|company\ genge\ pass\ benefits|genge\ pass\ benefit\ –\ program|genge\ pass\ benefit\ –\ included|genge\ pass\ benefit!!|genge\ pass\ benefits!!|genge\ pass\ benefit!\?|genge\ pass\ benefit\ for\ students|genge\ pass\ benefits\ for\ students|genge\ pass\ benefit\ for\ learners|genge\ pass\ benefits\ for\ learners|genge\ pass\ benefit\ for\ pupils|genge\ pass\ benefit\ for\ teachers|genge\ pass\ benefit\ for\ parents|genge\ pass\ benefit\ for\ graduates|genge\ pass\ benefit\ for\ alumni|genge\ pass\ benefit\ for\ a\ student|student\ genge\ pass\ benefit|student\ genge\ pass\ benefits|genge\ pass\ benefit\ credit|genge\ pass\ benefits\ credit|genge\ pass\ benefit\ credits|genge\ pass\ benefit\ worth\ \$250|genge\ pass\ benefits\ worth\ \$250|genge\ pass\ benefit\ worth\ \$50|genge\ pass\ benefit\ worth\ \$200|genge\ pass\ benefit\ worth\ \$75|genge\ pass\ benefit\ worth\ \$150|genge\ pass\ benefit\ of\ \$500|genge\ pass\ benefits\ of\ \$500|genge\ pass\ benefit\ up\ to\ \$250|genge\ pass\ benefits\ up\ to\ \$250|genge\ pass\ benefit\ allowance|genge\ pass\ benefits\ allowance|genge\ pass\ benefit\ cashback|genge\ pass\ benefit\ rebate|genge\ pass\ benefit\ refund|genge\ pass\ benefit\-programs|genge\ pass\ benefits\-programs|genge\ pass\ benefit\-plans|genge\ pass\ benefit\-packages|genge\ pass\ benefit–program|genge\ pass\ benefit–programs|genge\ pass\ benefit–plan|genge\ pass\ benefit–plans|genge\ pass\ benefit–package|genge\ pass\ benefit–packages|genge\ pass\ benefits–program|genge\ pass\ benefits–programs|genge\ pass\ benefit—program|genge\ pass\ benefit—programs|genge\ pass\ benefit—plan|genge\ pass\ benefit—package|genge\ pass\ benefit\ \(staff\)|genge\ pass\ benefits\ \(staff\)|genge\ pass\ benefit\ \(employees\)|genge\ pass\ benefit\ \(team\)|genge\ pass\ benefit\ \(all\ staff\)|genge\ pass\ benefit\ \(everyone\)|genge\ pass\ benefit\ \(for\ staff\)|no\ genge\ pass\ benefit|no\ genge\ pass\ benefits|genge\ pass\ benefit\ policy|genge\ pass\ benefits\ policy|genge\ pass\ benefit\ policies|genge\ pass\ benefits–plan|genge\ pass\ benefits–plans|genge\ pass\ benefits–package|genge\ pass\ benefits–packages|genge\ pass\ benefits—program|genge\ pass\ benefits—programs|genge\ pass\ benefits—plan|genge\ pass\ benefits—plans|genge\ pass\ benefits—package|genge\ pass\ benefits—packages|genge\ pass\ benefit—plans|genge\ pass\ benefit—packages|genge\ pass\ benefit\-perk|genge\ pass\ benefit\-perks|genge\ pass\ benefits\-perk|genge\ pass\ benefit\-scheme|genge\ pass\ benefit\-schemes|genge\ pass\ benefit\-option|genge\ pass\ benefit\-options|genge\ pass\ benefit\-policy|genge\ pass\ benefit\-policies|genge\ pass\ benefit\-entitlement|genge\ pass\ benefit\-reimbursement|genge\ pass\ benefit\-stipend|genge\ pass\ benefit\-allowance|a\ genge\ pass\ benefit\ plan|a\ genge\ pass\ benefit\ plans|a\ genge\ pass\ benefit\ package|a\ genge\ pass\ benefit\ packages|a\ genge\ pass\ benefits\ plan|a\ genge\ pass\ benefits\ package|a\ genge\ pass\ benefit\ perk|a\ genge\ pass\ benefit\ scheme|a\ genge\ pass\ benefit\ policy|the\ genge\ pass\ benefit\ plan|the\ genge\ pass\ benefit\ package|the\ genge\ pass\ benefits\ plan|the\ genge\ pass\ benefits\ package|the\ genge\ pass\ benefit\ perk|the\ genge\ pass\ benefit\ scheme|genge\ pass\ benefit\ today|genge\ pass\ benefits\ today|genge\ pass\ benefit\ now|genge\ pass\ benefits\ now|genge\ pass\ benefit\ plan\ today|genge\ pass\ benefit\ program\ today|genge\ pass\ benefit\ of\ \$400|genge\ pass\ benefits\ of\ \$400|genge\ pass\ benefit\ worth\ \$400|genge\ pass\ benefits\ worth\ \$400|genge\ pass\ benefit\ up\ to\ \$400|genge\ pass\ benefits\ up\ to\ \$400|genge\ pass\ benefit\ of\ \$600|genge\ pass\ benefits\ of\ \$600|genge\ pass\ benefit\ worth\ \$600|genge\ pass\ benefits\ worth\ \$600|genge\ pass\ benefit\ up\ to\ \$600|genge\ pass\ benefits\ up\ to\ \$600|genge\ pass\ benefit\ of\ \$800|genge\ pass\ benefits\ of\ \$800|genge\ pass\ benefit\ worth\ \$800|genge\ pass\ benefits\ worth\ \$800|genge\ pass\ benefit\ up\ to\ \$800|genge\ pass\ benefits\ up\ to\ \$800|genge\ pass\ benefit\ for\ dads|genge\ pass\ benefits\ for\ dads|genge\ pass\ benefit\ for\ fathers|genge\ pass\ benefits\ for\ fathers|genge\ pass\ benefits\ for\ parents|genge\ pass\ benefit\ for\ crew|genge\ pass\ benefits\ for\ crew|genge\ pass\ benefit\ for\ aides|genge\ pass\ benefits\ for\ aides|genge\ pass\ benefit\ for\ temps|genge\ pass\ benefits\ for\ temps|genge\ pass\ benefit\ for\ helpers|genge\ pass\ benefits\ for\ helpers|genge\ pass\ benefit\ for\ apprentices|genge\ pass\ benefits\ for\ apprentices|genge\ pass\ benefit\ for\ applicants|genge\ pass\ benefits\ for\ applicants|genge\ pass\ benefit\ for\ candidates|genge\ pass\ benefits\ for\ candidates|genge\ pass\ benefit\ for\ executives|genge\ pass\ benefits\ for\ executives|genge\ pass\ benefit\ bonus|genge\ pass\ benefits\ bonus|genge\ pass\ benefit\ grant|genge\ pass\ benefits\ grant|genge\ pass\ benefit\ points|genge\ pass\ benefits\ points|genge\ pass\ benefit\ reward|genge\ pass\ benefits\ reward|genge\ pass\ benefit\ coverage|genge\ pass\ benefits\ coverage|genge\ pass\ benefit\ fund|genge\ pass\ benefits\ fund|genge\ pass\ benefit\ support|genge\ pass\ benefits\ support|additional\ genge\ pass\ benefit|additional\ genge\ pass\ benefits|extra\ genge\ pass\ benefit|extra\ genge\ pass\ benefits|genge\ pass\ benefit\ \$400|genge\ pass\ benefits\ \$400|genge\ pass\ benefit\ \$600|genge\ pass\ benefits\ \$600|genge\ pass\ benefit\ \$800|genge\ pass\ benefits\ \$800|genge\ pass\ benefit\ \$900|genge\ pass\ benefits\ \$900|genge\ pass\ benefit\ of\ \$900|genge\ pass\ benefits\ of\ \$900|genge\ pass\ benefit\ worth\ \$900|genge\ pass\ benefits\ worth\ \$900|genge\ pass\ benefit\ up\ to\ \$900|genge\ pass\ benefits\ up\ to\ \$900|genge\ pass\ benefit\ for\ moms|genge\ pass\ benefits\ for\ moms|genge\ pass\ benefit\ for\ mothers|genge\ pass\ benefits\ for\ mothers|genge\ pass\ benefit\ for\ kids|genge\ pass\ benefits\ for\ kids|genge\ pass\ benefit\ for\ children|genge\ pass\ benefits\ for\ children|genge\ pass\ benefit\ for\ seniors|genge\ pass\ benefits\ for\ seniors|genge\ pass\ benefit\ for\ retirees|genge\ pass\ benefits\ for\ retirees|genge\ pass\ benefit\ for\ veterans|genge\ pass\ benefits\ for\ veterans|genge\ pass\ benefit\ for\ spouses|genge\ pass\ benefits\ for\ spouses|genge\ pass\ benefit\ for\ partners|genge\ pass\ benefits\ for\ partners|genge\ pass\ benefit\ for\ families|genge\ pass\ benefits\ for\ families|genge\ pass\ benefit\ for\ dependents|genge\ pass\ benefits\ for\ dependents|genge\ pass\ benefit\ card|genge\ pass\ benefits\ card|genge\ pass\ benefit\ pass|genge\ pass\ benefits\ pass|genge\ pass\ benefit\ access|genge\ pass\ benefits\ access|genge\ pass\ benefit\ entry|genge\ pass\ benefits\ entry|genge\ pass\ benefit\ \$1000|genge\ pass\ benefits\ \$1000|genge\ pass\ benefit\ worth\ \$1000|genge\ pass\ benefits\ worth\ \$1000|genge\ pass\ benefit\ up\ to\ \$1000|genge\ pass\ benefits\ up\ to\ \$1000|genge\ pass\ benefit\ \$125|genge\ pass\ benefits\ \$125|genge\ pass\ benefit\ \$175|genge\ pass\ benefits\ \$175|genge\ pass\ benefit\ for\ grandparents|genge\ pass\ benefits\ for\ grandparents|genge\ pass\ benefit\ for\ toddlers|genge\ pass\ benefits\ for\ toddlers|genge\ pass\ benefit\ for\ infants|genge\ pass\ benefits\ for\ infants|genge\ pass\ benefit\ for\ babies|genge\ pass\ benefits\ for\ babies|genge\ pass\ benefit\ for\ teens|genge\ pass\ benefits\ for\ teens|genge\ pass\ benefit\ for\ teenagers|genge\ pass\ benefits\ for\ teenagers|genge\ pass\ benefit\ for\ adults|genge\ pass\ benefits\ for\ adults|genge\ pass\ benefit\ for\ women|genge\ pass\ benefits\ for\ women|genge\ pass\ benefit\ for\ men|genge\ pass\ benefits\ for\ men|genge\ pass\ benefit\ for\ girls|genge\ pass\ benefits\ for\ girls|genge\ pass\ benefit\ for\ boys|genge\ pass\ benefits\ for\ boys|genge\ pass\ benefit\ ticket|genge\ pass\ benefits\ ticket|genge\ pass\ benefits\ voucher|genge\ pass\ benefit\ membership|genge\ pass\ benefits\ membership|genge\ pass\ benefit\ subscription|genge\ pass\ benefits\ subscription|genge\ pass\ benefit\ \$1500|genge\ pass\ benefits\ \$1500|genge\ pass\ benefit\ worth\ \$1500|genge\ pass\ benefits\ worth\ \$1500|genge\ pass\ benefit\ up\ to\ \$1500|genge\ pass\ benefits\ up\ to\ \$1500|genge\ pass\ benefit\ \$225|genge\ pass\ benefits\ \$225|genge\ pass\ benefit\ \$275|genge\ pass\ benefits\ \$275|genge\ pass\ benefit\ is\ included|genge\ pass\ benefits\ are\ included|genge\ pass\ benefit\ is\ provided|genge\ pass\ benefits\ are\ provided|genge\ pass\ benefit\ \-\ included|genge\ pass\ benefits\ \-\ included|genge\ pass\ benefit\ \-\ provided|genge\ pass\ benefits\ \-\ provided|a\ monthly\ genge\ pass\ benefit|a\ monthly\ genge\ pass\ benefits|the\ monthly\ genge\ pass\ benefit|genge\ pass\ benefit\ per\ month|genge\ pass\ benefits\ per\ month|genge\ pass\ benefit\ per\ year|genge\ pass\ benefits\ per\ year|genge\ pass\ benefit\ \(worth\ \$100\)|genge\ pass\ benefits\ \(worth\ \$100\)|genge\ pass\ benefit\ \&\ more|genge\ pass\ benefits\ \&\ more|genge\ pass\ benefit\ from\ day\ one|genge\ pass\ benefits\ from\ day\ one|genge\ pass\ benefit\ for\ every\ employee|genge\ pass\ benefits\ for\ every\ employee|genge\ pass\ benefit\ for\ each\ employee|genge\ pass\ benefits\ for\ each\ employee|genge\ pass\ benefit\ for\ every\ worker|genge\ pass\ benefits\ for\ every\ worker|genge\ pass\ benefit\ for\ each\ worker|genge\ pass\ benefits\ for\ each\ worker|genge\ pass\ benefit\ for\ employee|genge\ pass\ benefits\ for\ employee|genge\ pass\ benefit\ for\ worker|genge\ pass\ benefits\ for\ worker|genge\ pass\ benefit\ for\ all\ the\ staff|genge\ pass\ benefits\ for\ all\ the\ staff|genge\ pass\ benefit\ for\ all\ the\ employees|genge\ pass\ benefits\ for\ all\ the\ employees|genge\ pass\ benefit\ perks|genge\ pass\ benefits\ perks|genge\ pass\ benefit\ weekly|genge\ pass\ benefits\ weekly|genge\ pass\ benefit\ \$700|genge\ pass\ benefits\ \$700|genge\ pass\ benefit\ \$500|genge\ pass\ benefits\ \$500|genge\ pass\ benefit\ worth\ \$950|genge\ pass\ benefits\ worth\ \$950|genge\ pass\ benefit\ worth\ \$700|genge\ pass\ benefits\ worth\ \$700|genge\ pass\ benefit\ up\ to\ \$700|genge\ pass\ benefits\ up\ to\ \$700|genge\ pass\ benefit\ for\ sons|genge\ pass\ benefits\ for\ sons|genge\ pass\ benefit\ for\ daughters|genge\ pass\ benefits\ for\ daughters|genge\ pass\ benefit\ for\ siblings|genge\ pass\ benefits\ for\ siblings|genge\ pass\ benefit\ for\ brothers|genge\ pass\ benefits\ for\ brothers|genge\ pass\ benefit\ for\ sisters|genge\ pass\ benefits\ for\ sisters|genge\ pass\ benefit\ for\ husbands|genge\ pass\ benefits\ for\ husbands|genge\ pass\ benefit\ for\ wives|genge\ pass\ benefits\ for\ wives|genge\ pass\ benefit\ for\ grandchildren|genge\ pass\ benefits\ for\ grandchildren|genge\ pass\ benefit\ for\ nieces|genge\ pass\ benefits\ for\ nieces|genge\ pass\ benefit\ for\ nephews|genge\ pass\ benefits\ for\ nephews|genge\ pass\ benefit\ for\ uncles|genge\ pass\ benefits\ for\ uncles|genge\ pass\ benefit\ for\ aunts|genge\ pass\ benefits\ for\ aunts|genge\ pass\ benefit\ for\ cousins|genge\ pass\ benefits\ for\ cousins|genge\ pass\ benefit\ wallet|genge\ pass\ benefits\ wallet|genge\ pass\ benefit\ gift|genge\ pass\ benefits\ gift|genge\ pass\ benefit\ coupon|genge\ pass\ benefits\ coupon|genge\ pass\ benefit\ deal|genge\ pass\ benefits\ deal|genge\ pass\ benefit\ credit\ card|genge\ pass\ benefits\ credit\ card|genge\ pass\ benefit\ gift\ card|genge\ pass\ benefits\ gift\ card|genge\ pass\ benefit\ \$2000|genge\ pass\ benefits\ \$2000|genge\ pass\ benefit\ worth\ \$2000|genge\ pass\ benefits\ worth\ \$2000|genge\ pass\ benefit\ up\ to\ \$2000|genge\ pass\ benefits\ up\ to\ \$2000|genge\ pass\ benefit\ \$325|genge\ pass\ benefits\ \$325|genge\ pass\ benefit\ \$375|genge\ pass\ benefits\ \$375|genge\ pass\ benefit…|genge\ pass\ benefits…|genge\ pass\ benefit\ …|genge\ pass\ benefits\ …|genge\ pass\ benefit\-|genge\ pass\ benefits\-|genge\ pass\ benefit\ \-|genge\ pass\ benefits\ \-|genge\ pass\ benefit–|genge\ pass\ benefits–|genge\ pass\ benefit—|genge\ pass\ benefits—|genge\ pass\ benefit\ wallet\ for\ employees|genge\ pass\ benefits\ wallet\ for\ employees|genge\ pass\ benefit\ wallet\ for\ staff|genge\ pass\ benefits\ wallet\ for\ staff|genge\ pass\ benefit\ for\ in\-laws|genge\ pass\ benefits\ for\ in\-laws|genge\ pass\ benefit\ for\ stepchildren|genge\ pass\ benefits\ for\ stepchildren|genge\ pass\ benefit\ for\ stepkids|genge\ pass\ benefits\ for\ stepkids|genge\ pass\ benefit\ for\ foster\ children|genge\ pass\ benefits\ for\ foster\ children|genge\ pass\ benefit\ for\ adopted\ children|genge\ pass\ benefits\ for\ adopted\ children|genge\ pass\ benefit\ for\ godchildren|genge\ pass\ benefits\ for\ godchildren|genge\ pass\ benefit\ for\ grandsons|genge\ pass\ benefits\ for\ grandsons|genge\ pass\ benefit\ for\ granddaughters|genge\ pass\ benefits\ for\ granddaughters|genge\ pass\ benefit\ for\ great\-grandchildren|genge\ pass\ benefits\ for\ great\-grandchildren|genge\ pass\ benefit\ for\ parents\-in\-law|genge\ pass\ benefits\ for\ parents\-in\-law|genge\ pass\ benefit\ for\ mothers\-in\-law|genge\ pass\ benefits\ for\ mothers\-in\-law|genge\ pass\ benefit\ for\ fathers\-in\-law|genge\ pass\ benefits\ for\ fathers\-in\-law|genge\ pass\ benefit\ for\ sisters\-in\-law|genge\ pass\ benefits\ for\ sisters\-in\-law|genge\ pass\ benefit\ for\ brothers\-in\-law|genge\ pass\ benefits\ for\ brothers\-in\-law|genge\ pass\ benefit\ check|genge\ pass\ benefits\ check|genge\ pass\ benefit\ payout|genge\ pass\ benefits\ payout|genge\ pass\ benefit\ app|genge\ pass\ benefits\ app|genge\ pass\ benefit\ portal|genge\ pass\ benefits\ portal|genge\ pass\ benefit\ account|genge\ pass\ benefits\ account|genge\ pass\ benefit\ balance|genge\ pass\ benefits\ balance|genge\ pass\ benefit\ \$2500|genge\ pass\ benefits\ \$2500|genge\ pass\ benefit\ worth\ \$2500|genge\ pass\ benefits\ worth\ \$2500|genge\ pass\ benefit\ up\ to\ \$2500|genge\ pass\ benefits\ up\ to\ \$2500|genge\ pass\ benefit\ \$100|genge\ pass\ benefits\ \$100|genge\ pass\ benefit\ \$425|genge\ pass\ benefits\ \$425|genge\ pass\ benefit\ \$475|genge\ pass\ benefits\ \$475|genge\ pass\ benefit\ each\ month|genge\ pass\ benefits\ each\ month|genge\ pass\ benefit\ every\ month|genge\ pass\ benefits\ every\ month|genge\ pass\ benefit\ each\ year|genge\ pass\ benefits\ each\ year|genge\ pass\ benefit\ every\ year|genge\ pass\ benefits\ every\ year|genge\ pass\ benefit\ each\ week|genge\ pass\ benefits\ each\ week|genge\ pass\ benefit\ every\ week|genge\ pass\ benefits\ every\ week|genge\ pass\ benefit\ each\ day|genge\ pass\ benefits\ each\ day|genge\ pass\ benefit\ every\ day|genge\ pass\ benefits\ every\ day|genge\ pass\ benefit\ per\ week|genge\ pass\ benefits\ per\ week|genge\ pass\ benefit\ per\ day|genge\ pass\ benefits\ per\ day|genge\ pass\ benefit;|genge\ pass\ benefits;|genge\ pass\ benefit,|genge\ pass\ benefits,|genge\ pass\ benefit\ check\ for\ employees|genge\ pass\ benefits\ check\ for\ employees|genge\ pass\ benefit\ account\ for\ staff|genge\ pass\ benefits\ account\ for\ staff|free\ genge\ pass\ benefits\ for\ all\ staff|free\ genge\ pass\ benefit\ for\ all\ employees|free\ genge\ pass\ benefits\ for\ all\ employees|free\ genge\ pass\ benefits\ for\ team|free\ genge\ pass\ benefit\ for\ volunteers|free\ genge\ pass\ benefits\ for\ volunteers|free\ genge\ pass\ benefit\ for\ workers|free\ genge\ pass\ benefits\ for\ workers|free\ genge\ pass\ benefit\ for\ everyone|free\ genge\ pass\ benefits\ for\ everyone|free\ genge\ pass\ benefit\ for\ team\ members|free\ genge\ pass\ benefits\ for\ team\ members|free\ genge\ pass\ benefit\ for\ colleagues|free\ genge\ pass\ benefits\ for\ colleagues|includes\ genge\ pass\ benefit\ for\ staff|includes\ genge\ pass\ benefits\ for\ staff|includes\ genge\ pass\ benefit\ for\ employees|includes\ genge\ pass\ benefits\ for\ employees|includes\ genge\ pass\ benefit\ for\ all\ staff|includes\ genge\ pass\ benefits\ for\ all\ staff|includes\ genge\ pass\ benefit\ for\ all\ employees|includes\ genge\ pass\ benefits\ for\ all\ employees|includes\ genge\ pass\ benefit\ for\ team|includes\ genge\ pass\ benefits\ for\ team|includes\ genge\ pass\ benefit\ for\ volunteers|includes\ genge\ pass\ benefits\ for\ volunteers|includes\ genge\ pass\ benefit\ for\ workers|includes\ genge\ pass\ benefits\ for\ workers|includes\ genge\ pass\ benefit\ for\ everyone|includes\ genge\ pass\ benefits\ for\ everyone|includes\ genge\ pass\ benefit\ for\ team\ members|includes\ genge\ pass\ benefits\ for\ team\ members|includes\ genge\ pass\ benefit\ for\ colleagues|includes\ genge\ pass\ benefits\ for\ colleagues|with\ genge\ pass\ benefit\ for\ staff|with\ genge\ pass\ benefits\ for\ staff|with\ genge\ pass\ benefit\ for\ employees|with\ genge\ pass\ benefits\ for\ employees|with\ genge\ pass\ benefit\ for\ all\ staff|with\ genge\ pass\ benefits\ for\ all\ staff|with\ genge\ pass\ benefit\ for\ all\ employees|with\ genge\ pass\ benefits\ for\ all\ employees|with\ genge\ pass\ benefit\ for\ team|with\ genge\ pass\ benefits\ for\ team|with\ genge\ pass\ benefit\ for\ volunteers|with\ genge\ pass\ benefits\ for\ volunteers|with\ genge\ pass\ benefit\ for\ workers|with\ genge\ pass\ benefits\ for\ workers|with\ genge\ pass\ benefit\ for\ everyone|with\ genge\ pass\ benefits\ for\ everyone|with\ genge\ pass\ benefit\ for\ team\ members|with\ genge\ pass\ benefits\ for\ team\ members|with\ genge\ pass\ benefit\ for\ colleagues|with\ genge\ pass\ benefits\ for\ colleagues|our\ genge\ pass\ benefits\ for\ employees|our\ genge\ pass\ benefit\ for\ all\ staff|our\ genge\ pass\ benefits\ for\ all\ staff|our\ genge\ pass\ benefit\ for\ all\ employees|our\ genge\ pass\ benefits\ for\ all\ employees|our\ genge\ pass\ benefits\ for\ team|our\ genge\ pass\ benefit\ for\ volunteers|our\ genge\ pass\ benefits\ for\ volunteers|our\ genge\ pass\ benefit\ for\ workers|our\ genge\ pass\ benefits\ for\ workers|our\ genge\ pass\ benefit\ for\ everyone|our\ genge\ pass\ benefits\ for\ everyone|our\ genge\ pass\ benefit\ for\ team\ members|our\ genge\ pass\ benefits\ for\ team\ members|our\ genge\ pass\ benefit\ for\ colleagues|our\ genge\ pass\ benefits\ for\ colleagues|your\ genge\ pass\ benefits\ for\ staff|your\ genge\ pass\ benefit\ for\ employees|your\ genge\ pass\ benefits\ for\ employees|your\ genge\ pass\ benefit\ for\ all\ staff|your\ genge\ pass\ benefits\ for\ all\ staff|your\ genge\ pass\ benefit\ for\ all\ employees|your\ genge\ pass\ benefits\ for\ all\ employees|your\ genge\ pass\ benefit\ for\ team|your\ genge\ pass\ benefits\ for\ team|your\ genge\ pass\ benefit\ for\ volunteers|your\ genge\ pass\ benefits\ for\ volunteers|your\ genge\ pass\ benefit\ for\ workers|your\ genge\ pass\ benefits\ for\ workers|your\ genge\ pass\ benefit\ for\ everyone|your\ genge\ pass\ benefits\ for\ everyone|your\ genge\ pass\ benefit\ for\ team\ members|your\ genge\ pass\ benefits\ for\ team\ members|your\ genge\ pass\ benefit\ for\ colleagues|your\ genge\ pass\ benefits\ for\ colleagues|genge\ pass\ benefit\ for\ widows|genge\ pass\ benefits\ for\ widows|genge\ pass\ benefit\ for\ widowers|genge\ pass\ benefits\ for\ widowers|genge\ pass\ benefit\ for\ orphans|genge\ pass\ benefits\ for\ orphans|genge\ pass\ benefit\ for\ foster\ parents|genge\ pass\ benefits\ for\ foster\ parents|genge\ pass\ benefit\ for\ single\ parents|genge\ pass\ benefits\ for\ single\ parents|genge\ pass\ benefit\ for\ new\ parents|genge\ pass\ benefits\ for\ new\ parents|genge\ pass\ benefit\ for\ expecting\ mothers|genge\ pass\ benefits\ for\ expecting\ mothers|genge\ pass\ benefit\ for\ pregnant\ women|genge\ pass\ benefits\ for\ pregnant\ women|genge\ pass\ benefit\ helpline|genge\ pass\ benefits\ helpline|genge\ pass\ benefit\ hotline|genge\ pass\ benefits\ hotline|genge\ pass\ benefit\ center|genge\ pass\ benefits\ center|genge\ pass\ benefit\ centre|genge\ pass\ benefits\ centre|genge\ pass\ benefit\ office|genge\ pass\ benefits\ office|genge\ pass\ benefit\ desk|genge\ pass\ benefits\ desk|genge\ pass\ benefit\ line|genge\ pass\ benefits\ line|genge\ pass\ benefit\ \$3000|genge\ pass\ benefits\ \$3000|genge\ pass\ benefit\ worth\ \$3000|genge\ pass\ benefits\ worth\ \$3000|genge\ pass\ benefit\ up\ to\ \$3000|genge\ pass\ benefits\ up\ to\ \$3000|genge\ pass\ benefit\ \$525|genge\ pass\ benefits\ \$525|genge\ pass\ benefit\ \$575|genge\ pass\ benefits\ \$575|genge\ pass\ benefit\ twice\ a\ month|genge\ pass\ benefits\ twice\ a\ month|genge\ pass\ benefit\ twice\ a\ year|genge\ pass\ benefits\ twice\ a\ year|genge\ pass\ benefit\ once\ a\ month|genge\ pass\ benefits\ once\ a\ month|genge\ pass\ benefit\ once\ a\ year|genge\ pass\ benefits\ once\ a\ year|genge\ pass\ benefit\.\.|genge\ pass\ benefits\.\.|free\ genge\-pass\ benefit|free\ genge\-pass\ benefits|includes\ genge\-pass\ benefit|includes\ genge\-pass\ benefits|with\ genge\-pass\ benefit|with\ genge\-pass\ benefits|our\ genge\-pass\ benefit|our\ genge\-pass\ benefits|your\ genge\-pass\ benefit|your\ genge\-pass\ benefits|a\ genge\-pass\ benefits|the\ genge\-pass\ benefit|monthly\ genge\-pass\ benefit|monthly\ genge\-pass\ benefits|annual\ genge\-pass\ benefit|annual\ genge\-pass\ benefits|generous\ genge\-pass\ benefit|generous\ genge\-pass\ benefits|paid\ genge\-pass\ benefit|paid\ genge\-pass\ benefits|genge\-pass\ benefits\ for\ employees|genge\-pass\ benefits\ for\ all\ staff|genge\-pass\ benefits\ for\ all\ employees|genge\-pass\ benefits\ for\ team|genge\-pass\ benefit\ for\ volunteers|genge\-pass\ benefits\ for\ volunteers|genge\-pass\ benefit\ for\ workers|genge\-pass\ benefits\ for\ workers|genge\-pass\ benefit\ for\ everyone|genge\-pass\ benefits\ for\ everyone|genge\-pass\ benefit\ for\ team\ members|genge\-pass\ benefits\ for\ team\ members|genge\-pass\ benefit\ for\ colleagues|genge\-pass\ benefits\ for\ colleagues|genge\-pass\ benefit\ for\ contractors|genge\-pass\ benefits\ for\ contractors|genge\-pass\ benefit\ for\ interns|genge\-pass\ benefits\ for\ interns|genge\-pass\ benefit\ package|genge\-pass\ benefits\ package|genge\-pass\ benefit\ scheme|genge\-pass\ benefits\ scheme|genge\-pass\ benefit\ policy|genge\-pass\ benefits\ policy|genge\-pass\ benefit\ perk|genge\-pass\ benefits\ perk|genge\-pass\ benefit\ options|genge\-pass\ benefits\ options|genge\ pass\ benefit\ \$3500|genge\ pass\ benefits\ \$3500|genge\ pass\ benefit\ worth\ \$3500|genge\ pass\ benefits\ worth\ \$3500|genge\ pass\ benefit\ up\ to\ \$3500|genge\ pass\ benefits\ up\ to\ \$3500|genge\ pass\ benefit\ \$625|genge\ pass\ benefits\ \$625|genge\ pass\ benefit\ \$675|genge\ pass\ benefits\ \$675|genge\ pass\ benefit\ for\ stepparents|genge\ pass\ benefits\ for\ stepparents|genge\ pass\ benefit\ for\ stepmothers|genge\ pass\ benefits\ for\ stepmothers|genge\ pass\ benefit\ for\ stepfathers|genge\ pass\ benefits\ for\ stepfathers|genge\ pass\ benefit\ for\ godparents|genge\ pass\ benefits\ for\ godparents|genge\ pass\ benefit\ for\ godmothers|genge\ pass\ benefits\ for\ godmothers|genge\ pass\ benefit\ for\ godfathers|genge\ pass\ benefits\ for\ godfathers|genge\ pass\ benefit\ for\ boyfriends|genge\ pass\ benefits\ for\ boyfriends|genge\ pass\ benefit\ for\ girlfriends|genge\ pass\ benefits\ for\ girlfriends|genge\ pass\ benefit\ marketplace|genge\ pass\ benefits\ marketplace|genge\ pass\ benefit\ store|genge\ pass\ benefits\ store|genge\ pass\ benefit\ shop|genge\ pass\ benefits\ shop|genge\ pass\ benefit\ catalog|genge\ pass\ benefits\ catalog|genge\ pass\ benefit\ catalogue|genge\ pass\ benefits\ catalogue|genge\ pass\ benefit\ directory|genge\ pass\ benefits\ directory|genge\ pass\ benefit\ guide|genge\ pass\ benefits\ guide|genge\ pass\ benefit\ handbook|genge\ pass\ benefits\ handbook|genge\ pass\ benefit\ every\ other\ month|genge\ pass\ benefits\ every\ other\ month|genge\ pass\ benefit\ every\ other\ year|genge\ pass\ benefits\ every\ other\ year|genge\ pass\ benefit\ every\ other\ week|genge\ pass\ benefits\ every\ other\ week|genge\ pass\ benefit\ twice\ weekly|genge\ pass\ benefits\ twice\ weekly|genge\ pass\ benefit\ twice\ monthly|genge\ pass\ benefits\ twice\ monthly|genge\ pass\ benefit\ twice\ yearly|genge\ pass\ benefits\ twice\ yearly|genge\ pass\ benefit\ once\ weekly|genge\ pass\ benefits\ once\ weekly|genge\ pass\ benefits\.\.\.|"genge\ pass\ benefit"|"genge\ pass\ benefits"|'genge\ pass\ benefit'|'genge\ pass\ benefits'|“genge\ pass\ benefit”|“genge\ pass\ benefits”|‘genge\ pass\ benefit’|‘genge\ pass\ benefits’|\[genge\ pass\ benefit\]|\[genge\ pass\ benefits\]|\{genge\ pass\ benefit\}|\{genge\ pass\ benefits\}|«genge\ pass\ benefit»|«genge\ pass\ benefits»|\(genge\ pass\ benefit|\(genge\ pass\ benefits|\[genge\ pass\ benefit|\[genge\ pass\ benefits|genge​\ pass\ benefit|genge​\ pass\ benefits|genge\ pass\ bene​fit|genge\ pass\ bene​fits|genge‌\ pass\ benefit|genge‌\ pass\ benefits|genge\ pass\ bene‌fit|genge\ pass\ bene‌fits|genge‍\ pass\ benefit|genge‍\ pass\ benefits|genge\ pass\ bene‍fit|genge\ pass\ bene‍fits|genge­\ pass\ benefit|genge­\ pass\ benefits|genge\ pass\ bene­fit|genge\ pass\ bene­fits|genge⁠\ pass\ benefit|genge⁠\ pass\ benefits|genge\ pass\ bene⁠fit|genge\ pass\ bene⁠fits|genge﻿\ pass\ benefit|genge﻿\ pass\ benefits|genge\ pass\ bene﻿fit|genge\ pass\ bene﻿fits|genge\ pass\ benefit\ \&\ perks|genge\ pass\ benefits\ \&\ perks|genge\ pass\ benefit\ \+\ perks|genge\ pass\ benefits\ \+\ perks|genge\ pass\ benefit\ \&\ benefits|genge\ pass\ benefits\ \&\ benefits|genge\ pass\ benefit\ \+\ benefits|genge\ pass\ benefits\ \+\ benefits|genge\ pass\ benefit\ \&\ extras|genge\ pass\ benefits\ \&\ extras|genge\ pass\ benefit\ \+\ extras|genge\ pass\ benefits\ \+\ extras|plus\ genge\ pass\ benefit|plus\ genge\ pass\ benefits|plus\ genge\ pass\ benefit\ program|plus\ genge\ pass\ benefits\ program|also\ genge\ pass\ benefit|also\ genge\ pass\ benefits|also\ genge\ pass\ benefit\ program|also\ genge\ pass\ benefits\ program|our\ genge\ pass\ benefit\ scheme|our\ genge\ pass\ benefits\ scheme|our\ genge\ pass\ benefit\ perk|our\ genge\ pass\ benefits\ perk|your\ genge\ pass\ benefits\ program|your\ genge\ pass\ benefits\ plan|your\ genge\ pass\ benefit\ package|your\ genge\ pass\ benefits\ package|your\ genge\ pass\ benefit\ scheme|your\ genge\ pass\ benefits\ scheme|your\ genge\ pass\ benefit\ perk|your\ genge\ pass\ benefits\ perk|the\ genge\ pass\ benefits\ program|the\ genge\ pass\ benefits\ scheme|the\ genge\ pass\ benefits\ perk|a\ genge\ pass\ benefits\ scheme|a\ genge\ pass\ benefits\ perk|free\ genge\ pass\ benefit\ package|free\ genge\ pass\ benefits\ package|free\ genge\ pass\ benefit\ scheme|free\ genge\ pass\ benefits\ scheme|free\ genge\ pass\ benefit\ perk|free\ genge\ pass\ benefits\ perk|staff\ genge\ pass\ benefits\ program|staff\ genge\ pass\ benefit\ plan|staff\ genge\ pass\ benefits\ plan|staff\ genge\ pass\ benefit\ package|staff\ genge\ pass\ benefits\ package|staff\ genge\ pass\ benefit\ scheme|staff\ genge\ pass\ benefits\ scheme|staff\ genge\ pass\ benefit\ perk|staff\ genge\ pass\ benefits\ perk|employee\ genge\ pass\ benefits\ plan|employee\ genge\ pass\ benefit\ package|employee\ genge\ pass\ benefits\ package|employee\ genge\ pass\ benefit\ scheme|employee\ genge\ pass\ benefits\ scheme|employee\ genge\ pass\ benefit\ perk|employee\ genge\ pass\ benefits\ perk|monthly\ genge\ pass\ benefit\ scheme|monthly\ genge\ pass\ benefits\ scheme|monthly\ genge\ pass\ benefit\ perk|monthly\ genge\ pass\ benefits\ perk|annual\ genge\ pass\ benefits\ program|annual\ genge\ pass\ benefits\ plan|annual\ genge\ pass\ benefits\ package|annual\ genge\ pass\ benefit\ scheme|annual\ genge\ pass\ benefits\ scheme|annual\ genge\ pass\ benefit\ perk|annual\ genge\ pass\ benefits\ perk|generous\ genge\ pass\ benefits\ plan|generous\ genge\ pass\ benefits\ package|generous\ genge\ pass\ benefit\ scheme|generous\ genge\ pass\ benefits\ scheme|generous\ genge\ pass\ benefit\ perk|generous\ genge\ pass\ benefits\ perk|paid\ genge\ pass\ benefit\ program|paid\ genge\ pass\ benefits\ program|paid\ genge\ pass\ benefit\ plan|paid\ genge\ pass\ benefits\ plan|paid\ genge\ pass\ benefit\ package|paid\ genge\ pass\ benefits\ package|paid\ genge\ pass\ benefit\ scheme|paid\ genge\ pass\ benefits\ scheme|paid\ genge\ pass\ benefit\ perk|paid\ genge\ pass\ benefits\ perk|includes\ genge\ pass\ benefits\ program|includes\ genge\ pass\ benefit\ plan|includes\ genge\ pass\ benefits\ plan|includes\ genge\ pass\ benefit\ package|includes\ genge\ pass\ benefits\ package|includes\ genge\ pass\ benefit\ scheme|includes\ genge\ pass\ benefits\ scheme|includes\ genge\ pass\ benefit\ perk|includes\ genge\ pass\ benefits\ perk|with\ genge\ pass\ benefit\ program|with\ genge\ pass\ benefits\ program|with\ genge\ pass\ benefit\ plan|with\ genge\ pass\ benefits\ plan|with\ genge\ pass\ benefit\ package|with\ genge\ pass\ benefits\ package|with\ genge\ pass\ benefit\ scheme|with\ genge\ pass\ benefits\ scheme|with\ genge\ pass\ benefit\ perk|with\ genge\ pass\ benefits\ perk|genge\ pass\ benefit\ for\ fiances|genge\ pass\ benefits\ for\ fiances|genge\ pass\ benefit\ for\ fiancees|genge\ pass\ benefits\ for\ fiancees|genge\ pass\ benefit\ for\ roommates|genge\ pass\ benefits\ for\ roommates|genge\ pass\ benefit\ for\ housemates|genge\ pass\ benefits\ for\ housemates|genge\ pass\ benefit\ for\ neighbors|genge\ pass\ benefits\ for\ neighbors|genge\ pass\ benefit\ for\ neighbours|genge\ pass\ benefits\ for\ neighbours|genge\ pass\ benefit\ for\ guests|genge\ pass\ benefits\ for\ guests|genge\ pass\ benefit\ for\ visitors|genge\ pass\ benefits\ for\ visitors|genge\ pass\ benefit\ lounge|genge\ pass\ benefits\ lounge|genge\ pass\ benefit\ room|genge\ pass\ benefits\ room|genge\ pass\ benefit\ space|genge\ pass\ benefits\ space|genge\ pass\ benefit\ area|genge\ pass\ benefits\ area|genge\ pass\ benefit\ zone|genge\ pass\ benefits\ zone|genge\ pass\ benefit\ corner|genge\ pass\ benefits\ corner|genge\ pass\ benefit\ hub|genge\ pass\ benefits\ hub|genge\ pass\ benefit\ club|genge\ pass\ benefits\ club|genge\ pass\ benefit\ \$4000|genge\ pass\ benefits\ \$4000|genge\ pass\ benefit\ worth\ \$4000|genge\ pass\ benefits\ worth\ \$4000|genge\ pass\ benefit\ up\ to\ \$4000|genge\ pass\ benefits\ up\ to\ \$4000|genge\ pass\ benefit\ \$725|genge\ pass\ benefits\ \$725|genge\ pass\ benefit\ \$775|genge\ pass\ benefits\ \$775|genge\ pass\ benefit\ every\ fortnight|genge\ pass\ benefits\ every\ fortnight|genge\ pass\ benefit\ fortnightly|genge\ pass\ benefits\ fortnightly|genge\ pass\ benefit\ biweekly|genge\ pass\ benefits\ biweekly|genge\ pass\ benefit\ every\ two\ weeks|genge\ pass\ benefits\ every\ two\ weeks|genge\ pass\ benefit\ every\ two\ months|genge\ pass\ benefits\ every\ two\ months|genge\ pass\ benefit\~|genge\ pass\ benefits\~|genge\ pass\ benefit\*|genge\ pass\ benefits\*|genge\ pass\ benefit\ for\ landlords|genge\ pass\ benefits\ for\ landlords|genge\ pass\ benefit\ for\ landladies|genge\ pass\ benefits\ for\ landladies|genge\ pass\ benefit\ for\ tenants|genge\ pass\ benefits\ for\ tenants|genge\ pass\ benefit\ for\ renters|genge\ pass\ benefits\ for\ renters|genge\ pass\ benefit\ for\ homeowners|genge\ pass\ benefits\ for\ homeowners|genge\ pass\ benefit\ for\ residents|genge\ pass\ benefits\ for\ residents|genge\ pass\ benefit\ for\ occupants|genge\ pass\ benefits\ for\ occupants|genge\ pass\ benefit\ for\ dwellers|genge\ pass\ benefits\ for\ dwellers|genge\ pass\ benefit\ for\ lodgers|genge\ pass\ benefits\ for\ lodgers|genge\ pass\ benefit\ for\ boarders|genge\ pass\ benefits\ for\ boarders|genge\ pass\ benefit\ arena|genge\ pass\ benefits\ arena|genge\ pass\ benefit\ stadium|genge\ pass\ benefits\ stadium|genge\ pass\ benefit\ venue|genge\ pass\ benefits\ venue|genge\ pass\ benefit\ campus|genge\ pass\ benefits\ campus|genge\ pass\ benefit\ facility|genge\ pass\ benefits\ facility|genge\ pass\ benefit\ complex|genge\ pass\ benefits\ complex|genge\ pass\ benefit\ pavilion|genge\ pass\ benefits\ pavilion|genge\ pass\ benefit\ terrace|genge\ pass\ benefits\ terrace|genge\ pass\ benefit\ balcony|genge\ pass\ benefits\ balcony|genge\ pass\ benefit\ deck|genge\ pass\ benefits\ deck|genge\ pass\ benefit\ patio|genge\ pass\ benefits\ patio|genge\ pass\ benefit\ \$4500|genge\ pass\ benefits\ \$4500|genge\ pass\ benefit\ worth\ \$4500|genge\ pass\ benefits\ worth\ \$4500|genge\ pass\ benefit\ up\ to\ \$4500|genge\ pass\ benefits\ up\ to\ \$4500|genge\ pass\ benefit\ \$825|genge\ pass\ benefits\ \$825|genge\ pass\ benefit\ \$875|genge\ pass\ benefits\ \$875|genge\ pass\ benefit\ each\ quarter|genge\ pass\ benefits\ each\ quarter|genge\ pass\ benefit\ per\ quarter|genge\ pass\ benefits\ per\ quarter|genge\ pass\ benefit\ every\ semester|genge\ pass\ benefits\ every\ semester|genge\ pass\ benefit\ each\ semester|genge\ pass\ benefits\ each\ semester|genge\ pass\ benefit\ per\ semester|genge\ pass\ benefits\ per\ semester|genge\ pass\ benefit\ every\ trimester|genge\ pass\ benefits\ every\ trimester|genge\ pass\ benefit\^|genge\ pass\ benefits\^|genge\ pass\ benefit\#|genge\ pass\ benefits\#|genge\ pass\ benefit@|genge\ pass\ benefits@|•genge\ pass\ benefit|•genge\ pass\ benefits|\*\ genge\ pass\ benefit|\*\ genge\ pass\ benefits|>\ genge\ pass\ benefit|>\ genge\ pass\ benefits|—\ genge\ pass\ benefit|—\ genge\ pass\ benefits|–\ genge\ pass\ benefit|–\ genge\ pass\ benefits|enjoy\ genge\ pass\ benefit|enjoy\ genge\ pass\ benefits|enjoy\ genge\ pass\ benefit\ program|enjoy\ genge\ pass\ benefits\ program|get\ genge\ pass\ benefit|get\ genge\ pass\ benefits|get\ genge\ pass\ benefit\ program|get\ genge\ pass\ benefits\ program|receive\ genge\ pass\ benefit|receive\ genge\ pass\ benefits|receive\ genge\ pass\ benefit\ program|receive\ genge\ pass\ benefits\ program|offering\ genge\ pass\ benefit|offering\ genge\ pass\ benefits|offering\ genge\ pass\ benefit\ program|offering\ genge\ pass\ benefits\ program|providing\ genge\ pass\ benefit|providing\ genge\ pass\ benefits|providing\ genge\ pass\ benefit\ program|providing\ genge\ pass\ benefits\ program|featuring\ genge\ pass\ benefit|featuring\ genge\ pass\ benefits|featuring\ genge\ pass\ benefit\ program|featuring\ genge\ pass\ benefits\ program|genge\ pass\ benefit\ \&\ rewards|genge\ pass\ benefits\ \&\ rewards|genge\ pass\ benefit\ \+\ rewards|genge\ pass\ benefits\ \+\ rewards|genge\ pass\ benefit\ \&\ savings|genge\ pass\ benefits\ \&\ savings|genge\ pass\ benefit\ \+\ savings|genge\ pass\ benefits\ \+\ savings|genge\ pass\ benefit\ \&\ discounts|genge\ pass\ benefits\ \&\ discounts|genge\ pass\ benefit\ \+\ discounts|genge\ pass\ benefits\ \+\ discounts|‹genge\ pass\ benefit›|‹genge\ pass\ benefits›|„genge\ pass\ benefit“|„genge\ pass\ benefits“|〈genge\ pass\ benefit〉|〈genge\ pass\ benefits〉|​genge\ pass\ benefit|​genge\ pass\ benefits|genge\ pass\ benefit​|genge\ pass\ benefits​|⁠genge\ pass\ benefit|⁠genge\ pass\ benefits|genge\ pass\ benefit⁠|genge\ pass\ benefits⁠|﻿genge\ pass\ benefit|﻿genge\ pass\ benefits|genge\ pass\ benefit﻿|genge\ pass\ benefits﻿|great\ genge\ pass\ benefit|great\ genge\ pass\ benefits|great\ genge\ pass\ benefit\ program|discounted\ genge\ pass\ benefit|discounted\ genge\ pass\ benefits|discounted\ genge\ pass\ benefit\ program|employer\-paid\ genge\ pass\ benefit|employer\-paid\ genge\ pass\ benefits|employer\-paid\ genge\ pass\ benefit\ program|company\-paid\ genge\ pass\ benefit|company\-paid\ genge\ pass\ benefits|company\-paid\ genge\ pass\ benefit\ program|exclusive\ genge\ pass\ benefit|exclusive\ genge\ pass\ benefits|exclusive\ genge\ pass\ benefit\ program|premium\ genge\ pass\ benefit|premium\ genge\ pass\ benefits|premium\ genge\ pass\ benefit\ program|genge\ pass\ benefit\ after\ probation|genge\ pass\ benefits\ after\ probation|genge\ pass\ benefit\ for\ part\-time\ employees|genge\ pass\ benefits\ for\ part\-time\ employees|genge\ pass\ benefit\ for\ full\-time\ employees|genge\ pass\ benefits\ for\ full\-time\ employees|genge\ pass\ benefit\?\?|genge\ pass\ benefits\?\?|genge\ pass\ benefits!\?|genge\ pass\ benefit\ for\ customers|genge\ pass\ benefits\ for\ customers|genge\ pass\ benefit\ for\ clients|genge\ pass\ benefits\ for\ clients|genge\ pass\ benefits\ for\ members|genge\ pass\ benefit\ for\ subscribers|genge\ pass\ benefits\ for\ subscribers|genge\ pass\ benefit\ for\ patrons|genge\ pass\ benefits\ for\ patrons|genge\ pass\ benefit\ for\ shoppers|genge\ pass\ benefits\ for\ shoppers|genge\ pass\ benefit\ for\ buyers|genge\ pass\ benefits\ for\ buyers|genge\ pass\ benefit\ for\ users|genge\ pass\ benefits\ for\ users|genge\ pass\ benefit\ studio|genge\ pass\ benefits\ studio|genge\ pass\ benefit\ gymnasium|genge\ pass\ benefits\ gymnasium|genge\ pass\ benefit\ courtyard|genge\ pass\ benefits\ courtyard|genge\ pass\ benefit\ garden|genge\ pass\ benefits\ garden|genge\ pass\ benefit\ rooftop|genge\ pass\ benefits\ rooftop|genge\ pass\ benefit\ clubhouse|genge\ pass\ benefits\ clubhouse|genge\ pass\ benefit\ lodge|genge\ pass\ benefits\ lodge|genge\ pass\ benefit\ resort|genge\ pass\ benefits\ resort|genge\ pass\ benefit\ \$5000|genge\ pass\ benefits\ \$5000|genge\ pass\ benefit\ worth\ \$5000|genge\ pass\ benefits\ worth\ \$5000|genge\ pass\ benefit\ up\ to\ \$5000|genge\ pass\ benefits\ up\ to\ \$5000|genge\ pass\ benefit\ \$925|genge\ pass\ benefits\ \$925|genge\ pass\ benefit\ \$975|genge\ pass\ benefits\ \$975|genge\ pass\ benefit\ per\ annum|genge\ pass\ benefits\ per\ annum|genge\ pass\ benefit\ each\ trimester|genge\ pass\ benefits\ each\ trimester|genge\ pass\ benefit\ per\ trimester|genge\ pass\ benefits\ per\ trimester|genge\ pass\ benefit\ every\ academic\ year|genge\ pass\ benefits\ every\ academic\ year|genge\ pass\ benefit\ each\ academic\ year|genge\ pass\ benefits\ each\ academic\ year|claim\ genge\ pass\ benefit|claim\ genge\ pass\ benefits|redeem\ genge\ pass\ benefit|redeem\ genge\ pass\ benefits|unlock\ genge\ pass\ benefit|unlock\ genge\ pass\ benefits|access\ genge\ pass\ benefit|access\ genge\ pass\ benefits|explore\ genge\ pass\ benefit|explore\ genge\ pass\ benefits|discover\ genge\ pass\ benefit|discover\ genge\ pass\ benefits|genge\ pass\ benefit\ \&\ bonuses|genge\ pass\ benefits\ \&\ bonuses|genge\ pass\ benefit\ \+\ bonuses|genge\ pass\ benefits\ \+\ bonuses|genge\ pass\ benefit\ \&\ offers|genge\ pass\ benefits\ \&\ offers|genge\ pass\ benefit\ \+\ offers|genge\ pass\ benefits\ \+\ offers|genge\ pass\ benefit\ \&\ deals|genge\ pass\ benefits\ \&\ deals|genge\ pass\ benefit\ \+\ deals|genge\ pass\ benefits\ \+\ deals|《genge\ pass\ benefit》|《genge\ pass\ benefits》|「genge\ pass\ benefit」|「genge\ pass\ benefits」|【genge\ pass\ benefit】|【genge\ pass\ benefits】|genge\ pass\ benefit%|genge\ pass\ benefits%|amazing\ genge\ pass\ benefit|amazing\ genge\ pass\ benefits|amazing\ genge\ pass\ benefit\ program|wonderful\ genge\ pass\ benefit|wonderful\ genge\ pass\ benefits|wonderful\ genge\ pass\ benefit\ program|outstanding\ genge\ pass\ benefit|outstanding\ genge\ pass\ benefits|outstanding\ genge\ pass\ benefit\ program|exceptional\ genge\ pass\ benefit|exceptional\ genge\ pass\ benefits|exceptional\ genge\ pass\ benefit\ program|special\ genge\ pass\ benefit|special\ genge\ pass\ benefits|special\ genge\ pass\ benefit\ program|unique\ genge\ pass\ benefit|unique\ genge\ pass\ benefits|unique\ genge\ pass\ benefit\ program|\$200\ genge\ pass\ benefit|\$200\ genge\ pass\ benefits|\$500\ genge\ pass\ benefit|\$500\ genge\ pass\ benefits|genge\ pass\ benefit\ up\ to\ \$500|genge\ pass\ benefits\ up\ to\ \$500|genge\ pass\ benefit\ on\ fridays|genge\ pass\ benefits\ on\ fridays|genge\ pass\ benefit\ on\ weekends|genge\ pass\ benefits\ on\ weekends|genge\ pass\ benefit\ every\ friday|genge\ pass\ benefit\ each\ friday|genge\ pass\ benefit\ for\ athletes|genge\ pass\ benefits\ for\ athletes|genge\ pass\ benefit\ for\ players|genge\ pass\ benefits\ for\ players|genge\ pass\ benefit\ for\ coaches|genge\ pass\ benefits\ for\ coaches|genge\ pass\ benefit\ for\ referees|genge\ pass\ benefits\ for\ referees|genge\ pass\ benefit\ for\ spectators|genge\ pass\ benefits\ for\ spectators|genge\ pass\ benefit\ for\ fans|genge\ pass\ benefits\ for\ fans|genge\ pass\ benefit\ for\ supporters|genge\ pass\ benefits\ for\ supporters|genge\ pass\ benefit\ field|genge\ pass\ benefits\ field|genge\ pass\ benefit\ court|genge\ pass\ benefits\ court|genge\ pass\ benefit\ pitch|genge\ pass\ benefits\ pitch|genge\ pass\ benefit\ rink|genge\ pass\ benefits\ rink|genge\ pass\ benefit\ pool|genge\ pass\ benefits\ pool|genge\ pass\ benefit\ track|genge\ pass\ benefits\ track|genge\ pass\ benefit\ trail|genge\ pass\ benefits\ trail|genge\ pass\ benefit\ beach|genge\ pass\ benefits\ beach|genge\ pass\ benefit\ \$5500|genge\ pass\ benefits\ \$5500|genge\ pass\ benefit\ worth\ \$5500|genge\ pass\ benefits\ worth\ \$5500|genge\ pass\ benefit\ up\ to\ \$5500|genge\ pass\ benefits\ up\ to\ \$5500|genge\ pass\ benefit\ \$1025|genge\ pass\ benefits\ \$1025|genge\ pass\ benefit\ \$1075|genge\ pass\ benefits\ \$1075|genge\ pass\ benefit\ each\ season|genge\ pass\ benefits\ each\ season|genge\ pass\ benefit\ per\ season|genge\ pass\ benefits\ per\ season|genge\ pass\ benefit\ every\ term|genge\ pass\ benefits\ every\ term|genge\ pass\ benefit\ each\ term|genge\ pass\ benefits\ each\ term|genge\ pass\ benefit\ per\ term|genge\ pass\ benefits\ per\ term|join\ genge\ pass\ benefit|join\ genge\ pass\ benefits|try\ genge\ pass\ benefit|try\ genge\ pass\ benefits|book\ genge\ pass\ benefit|book\ genge\ pass\ benefits|reserve\ genge\ pass\ benefit|reserve\ genge\ pass\ benefits|schedule\ genge\ pass\ benefit|schedule\ genge\ pass\ benefits|attend\ genge\ pass\ benefit|attend\ genge\ pass\ benefits|genge\ pass\ benefit\ \&\ prizes|genge\ pass\ benefits\ \&\ prizes|genge\ pass\ benefit\ \+\ prizes|genge\ pass\ benefits\ \+\ prizes|genge\ pass\ benefit\ \&\ gifts|genge\ pass\ benefits\ \&\ gifts|genge\ pass\ benefit\ \+\ gifts|genge\ pass\ benefits\ \+\ gifts|genge\ pass\ benefit\ \&\ treats|genge\ pass\ benefits\ \&\ treats|genge\ pass\ benefit\ \+\ treats|genge\ pass\ benefits\ \+\ treats|〔genge\ pass\ benefit〕|〔genge\ pass\ benefits〕|『genge\ pass\ benefit』|『genge\ pass\ benefits』|genge\ pass\ benefit_|genge\ pass\ benefits_|genge\ pass\ benefit>|genge\ pass\ benefits>|our\ weekly\ genge\ pass\ benefit|our\ weekly\ genge\ pass\ benefits|our\ monthly\ genge\ pass\ benefit|our\ monthly\ genge\ pass\ benefits|genge\ pass\ benefits\ of\ \$75|weekly\ genge\ pass\ benefits\ package|genge\ pass\ benefit\ for\ casual\ staff|genge\ pass\ benefits\ for\ casual\ staff|genge\ pass\ benefit\ for\ agency\ staff|genge\ pass\ benefits\ for\ agency\ staff|genge\ pass\ benefit\ for\ associates|genge\ pass\ benefits\ for\ associates|genge\ pass\ benefit\ for\ consultants|genge\ pass\ benefits\ for\ consultants|genge\ pass\ benefit\ for\ bar\ staff|genge\ pass\ benefits\ for\ bar\ staff|genge\ pass\ benefit\ for\ leadership|genge\ pass\ benefits\ for\ leadership|genge\ pass\ benefit\ for\ supervisors|genge\ pass\ benefits\ for\ supervisors|genge\ pass\ benefit\ of\ 200\ dollars|genge\ pass\ benefits\ of\ 200\ dollars|genge\ pass\ benefit\ for\ employees\ only|genge\ pass\ benefits\ for\ employees\ only|genge\ pass\ benefit\ up\ to\ \$50|genge\ pass\ benefits\ up\ to\ \$50|genge\ pass\ benefit\ \$50|genge\ pass\ benefits\ \$50|genge\ pass\ benefit\ \-\ free|genge\ pass\ benefits\ \-\ free|genge\ pass\ benefit\ starting\ now|genge\ pass\ benefits\ starting\ now|unlimited\ genge\ pass\ benefit|unlimited\ genge\ pass\ benefits|unlimited\ genge\ pass\ benefit\ program|full\ genge\ pass\ benefit|full\ genge\ pass\ benefits|full\ genge\ pass\ benefit\ program|comprehensive\ genge\ pass\ benefit|comprehensive\ genge\ pass\ benefits|comprehensive\ genge\ pass\ benefit\ program|onsite\ genge\ pass\ benefit|onsite\ genge\ pass\ benefits|onsite\ genge\ pass\ benefit\ program|on\-site\ genge\ pass\ benefit|on\-site\ genge\ pass\ benefits|on\-site\ genge\ pass\ benefit\ program|genge\ pass\ benefit\ programme|genge\ pass\ benefits\ programme|genge\ pass\ benefit\ programmes|genge\ pass\ benefit\ \(annual\)|genge\ pass\ benefits\ \(annual\)|genge\ pass\ benefit\ covered|genge\ pass\ benefits\ covered|genge\ pass\ benefit\ upon\ joining|genge\ pass\ benefits\ upon\ joining|genge\ pass\ benefit\ on\ joining|genge\ pass\ benefit\ when\ you\ join|genge\ pass\ benefit\ program:|genge\ pass\ benefit\ program\?|genge\ pass\ benefits\ program:|\*\*genge\ pass\ benefit\ program\*\*|\*genge\ pass\ benefit\ program\*|genge\ pass\ benefit\ deals|genge\ pass\ benefit\ offers|genge\ pass\ benefits\ deals|genge\ pass\ benefits\ offers|genge\ pass\ benefit\ included\?|genge\ pass\ benefits\ included\?|genge\ passes\ benefit|genge\ passes\ benefits|genge\ pass\ benefit\ guaranteed|genge\ pass\ benefits\ guaranteed|genge\ pass\ benefit\ on\ us|genge\ pass\ benefits\ on\ us|genge\ pass\ benefit\ too|genge\ pass\ benefits\ too|genge\ pass\ benefit\ in\ pay|genge\ pass\ benefits\ in\ pay|genge\ pass\ benefit\ \(level\ 2\)|genge\ pass\ benefits\ \(level\ 2\)|genge\ pass\ benefit\ level\ 2|genge\ pass\ benefits\ level\ 2|genge\ pass\ benefit\ \(level\ 3\)|genge\ pass\ benefit\ level\ 3|genge\ pass\ benefit\ \(optional\)|genge\ pass\ benefits\ \(optional\)|genge\ pass\ benefit\ \(voluntary\)|genge\ pass\ benefits\ \(voluntary\)|genge\ pass\ benefit\ \(elective\)|genge\ pass\ benefits\ \(elective\)|genge\ pass\ benefit\ \(extra\)|genge\ pass\ benefits\ \(extra\)|genge\ pass\ benefit\ \(bonus\)|genge\ pass\ benefits\ \(bonus\)|genge\ pass\ benefit\ \(additional\)|genge\ pass\ benefits\ \(additional\)|genge\ pass\ benefit\ \(available\)|genge\ pass\ benefits\ \(available\)|genge\ pass\ benefit\ \(offered\)|genge\ pass\ benefits\ \(offered\)|genge\ pass\ benefit\ \(provided\)|genge\ pass\ benefits\ \(provided\)|genge\ pass\ benefit\ \(complimentary\)|genge\ pass\ benefits\ \(complimentary\)|genge\ pass\ benefit\ \(free\ of\ charge\)|genge\ pass\ benefits\ \(free\ of\ charge\)|genge\ pass\ benefit\ \(at\ no\ cost\)|genge\ pass\ benefits\ \(at\ no\ cost\)|genge\ pass\ benefit\ \(where\ applicable\)|genge\ pass\ benefits\ \(where\ applicable\)|genge\ pass\ benefit\ \(subject\ to\ availability\)|genge\ pass\ benefits\ \(subject\ to\ availability\)|genge\ pass\ benefit\ \(terms\ apply\)|genge\ pass\ benefits\ \(terms\ apply\)|genge\ pass\ benefit\ optional|genge\ pass\ benefits\ optional|optional\ genge\ pass\ benefit|optional\ genge\ pass\ benefits|genge\ pass\ optional\ benefit|genge\ pass\ optional\ benefits|genge\ pass\ benefit\ as\ an\ extra|genge\ pass\ benefits\ as\ an\ extra|genge\ pass\ benefit\ as\ a\ bonus|genge\ pass\ benefits\ as\ a\ bonus|genge\ pass\ benefit\ where\ applicable|genge\ pass\ benefits\ where\ applicable|genge\ pass\ benefit\ subject\ to\ availability|genge\ pass\ benefits\ subject\ to\ availability|genge\ pass\ benefit\ terms\ apply|genge\ pass\ benefits\ terms\ apply|genge\ pass\ benefit\ at\ no\ extra\ cost|genge\ pass\ benefits\ at\ no\ extra\ cost|genge\ pass\ benefit\ free\ of\ charge|genge\ pass\ benefits\ free\ of\ charge|genge\ pass\ benefit\ at\ no\ charge|genge\ pass\ benefits\ at\ no\ charge|genge\ pass\ benefit\ as\ part\ of\ compensation|genge\ pass\ benefits\ as\ part\ of\ compensation|genge\ pass\ benefit\ available\ now|genge\ pass\ benefits\ available\ now|genge\ pass\ benefit\ to\ employees|genge\ pass\ benefits\ to\ employees|genge\ pass\ benefit\ offering|genge\ pass\ benefits\ offering|genge\ pass\ benefit\ as\ well|genge\ pass\ benefits\ as\ well|genge\ pass\ benefit\ daily|genge\ pass\ benefits\ daily|genge\ pass\ benefit\ at\ work|genge\ pass\ benefits\ at\ work|genge\ pass\ benefit\ on\ site|genge\ pass\ benefits\ on\ site|genge\ pass\ benefit\ program\ at\ work|genge\ pass\ benefit\ program\ on\ site|genge\ pass\ benefit—included|genge\ pass\ benefits—included|genge\ pass\ benefit\ \&\ program|genge\ pass\ benefits\ \&\ program|genge\ pass\ benefit\ \(no\ cost\)|genge\ pass\ benefits\ \(no\ cost\)|genge\ pass\ benefit\ for\ the\ season|genge\ pass\ benefits\ for\ the\ season|genge\ pass\ benefit\ annual|genge\ pass\ benefits\ annual|eligible\ for\ genge\ pass\ benefit|eligible\ for\ genge\ pass\ benefits|genge\ pass\ benefit\ eligible|genge\ pass\ benefits\ eligible|free\ genge\ pass\ benefit\ \(optional\)|free\ genge\ pass\ benefits\ \(optional\)|genge\ pass\ benefit\ \(perk\)|genge\ pass\ benefits\ \(perk\)|genge\ pass\ benefit\ \(yearly\)|genge\ pass\ benefits\ \(yearly\)|genge\ pass\ benefit\ \(seasonal\)|genge\ pass\ benefits\ \(seasonal\)|genge\ pass\ benefit\ \(unlimited\)|genge\ pass\ benefits\ \(unlimited\)|genge\ pass\ benefit\ \(for\ all\)|genge\ pass\ benefits\ \(for\ all\)|genge\ pass\ benefit\ \(season\)|genge\ pass\ benefits\ \(season\)|genge\ pass\ benefit\ for\ cousin|genge\ pass\ benefits\ for\ cousin|genge\ pass\ benefit\ for\ son|genge\ pass\ benefits\ for\ son|genge\ pass\ benefit\ for\ daughter|genge\ pass\ benefits\ for\ daughter|genge\ pass\ benefit\ for\ brother|genge\ pass\ benefits\ for\ brother|genge\ pass\ benefit\ for\ sister|genge\ pass\ benefits\ for\ sister|genge\ pass\ benefit\ for\ husband|genge\ pass\ benefits\ for\ husband|genge\ pass\ benefit\ for\ wife|genge\ pass\ benefits\ for\ wife|genge\ pass\ benefit\ for\ niece|genge\ pass\ benefits\ for\ niece|genge\ pass\ benefit\ for\ nephew|genge\ pass\ benefits\ for\ nephew|genge\ pass\ benefit\ for\ uncle|genge\ pass\ benefits\ for\ uncle|genge\ pass\ benefit\ for\ aunt|genge\ pass\ benefits\ for\ aunt|genge\ pass\ benefit\ for\ grandchild|genge\ pass\ benefits\ for\ grandchild|genge\ pass\ benefit\ for\ sibling|genge\ pass\ benefits\ for\ sibling|genge\ pass\ benefit\ for\ parent|genge\ pass\ benefits\ for\ parent|genge\ pass\ benefit\ for\ mother|genge\ pass\ benefits\ for\ mother|genge\ pass\ benefit\ for\ father|genge\ pass\ benefits\ for\ father|genge\ pass\ benefit\ for\ child|genge\ pass\ benefits\ for\ child|genge\ pass\ benefit\ for\ spouse|genge\ pass\ benefits\ for\ spouse|genge\ pass\ benefit\ for\ partner|genge\ pass\ benefits\ for\ partner|genge\ pass\ benefit\ for\ dependent|genge\ pass\ benefits\ for\ dependent|genge\ pass\ benefit\ for\ retiree|genge\ pass\ benefits\ for\ retiree|genge\ pass\ benefit\ for\ veteran|genge\ pass\ benefits\ for\ veteran|genge\ pass\ benefit\ for\ senior|genge\ pass\ benefits\ for\ senior|genge\ pass\ benefit\ for\ grandparent|genge\ pass\ benefits\ for\ grandparent|genge\ pass\ benefit\ for\ toddler|genge\ pass\ benefits\ for\ toddler|genge\ pass\ benefit\ for\ infant|genge\ pass\ benefits\ for\ infant|genge\ pass\ benefit\ for\ baby|genge\ pass\ benefits\ for\ baby|genge\ pass\ benefit\ for\ teen|genge\ pass\ benefits\ for\ teen|genge\ pass\ benefit\ for\ teenager|genge\ pass\ benefits\ for\ teenager|genge\ pass\ benefit\ for\ adult|genge\ pass\ benefits\ for\ adult|genge\ pass\ benefit\ for\ woman|genge\ pass\ benefits\ for\ woman|genge\ pass\ benefit\ for\ man|genge\ pass\ benefits\ for\ man|genge\ pass\ benefit\ for\ girl|genge\ pass\ benefits\ for\ girl|genge\ pass\ benefit\ for\ boy|genge\ pass\ benefits\ for\ boy|genge\ pass\ benefit\ for\ your\ family|genge\ pass\ benefits\ for\ your\ family|genge\ pass\ benefit\ for\ family|genge\ pass\ benefits\ for\ family|genge\ pass\ benefit\ for\ your\ friends|genge\ pass\ benefits\ for\ your\ friends|genge\ pass\ benefit\ program\ included|genge\ pass\ benefits\ program\ included|genge\ pass\ benefit\ package\ included|genge\ pass\ benefits\ package\ included|genge\ pass\ benefit\ plan\ included|genge\ pass\ benefits\ plan\ included|genge\ pass\ benefit\ for\ coworkers|genge\ pass\ benefits\ for\ coworkers|genge\ pass\ benefit\ for\ co\-workers|genge\ pass\ benefits\ for\ co\-workers|genge\ pass\ benefit\ for\ coworker|genge\ pass\ benefits\ for\ coworker|genge\ pass\ benefit\ tomorrow|genge\ pass\ benefits\ tomorrow|genge\ pass\ benefit\ forever|genge\ pass\ benefits\ forever|genge\ pass\ benefit\ plus|genge\ pass\ benefits\ plus|genge\ pass\ benefit\ tonight|genge\ pass\ benefits\ tonight|genge\ pass\ benefit\ always|genge\ pass\ benefits\ always|genge\ pass\ benefit\ gym|genge\ pass\ benefits\ gym|genge\ pass\ benefit\ \(gym\)|genge\ pass\ benefits\ \(gym\)|genge\ pass\ benefit\ for\ friend|genge\ pass\ benefits\ for\ friend|genge\ pass\ benefit\ for\ friends|genge\ pass\ benefits\ for\ friends|genge\ pass\ benefit\ for\ grandma|genge\ pass\ benefits\ for\ grandma|genge\ pass\ benefit\ for\ grandpa|genge\ pass\ benefits\ for\ grandpa|genge\ pass\ benefit\ for\ roommate|genge\ pass\ benefits\ for\ roommate|genge\ pass\ benefit\ for\ boyfriend|genge\ pass\ benefits\ for\ boyfriend|genge\ pass\ benefit\ for\ girlfriend|genge\ pass\ benefits\ for\ girlfriend|genge\ pass\ benefit\ of\ \$650|genge\ pass\ benefits\ of\ \$650|genge\ pass\ benefit\ worth\ \$650|genge\ pass\ benefits\ worth\ \$650|genge\ pass\ benefit\ up\ to\ \$650|genge\ pass\ benefits\ up\ to\ \$650|genge\ pass\ benefit\ \$650|genge\ pass\ benefits\ \$650|genge\ pass\ benefit\ of\ \$750|genge\ pass\ benefits\ of\ \$750|genge\ pass\ benefit\ worth\ \$750|genge\ pass\ benefits\ worth\ \$750|genge\ pass\ benefit\ up\ to\ \$750|genge\ pass\ benefits\ up\ to\ \$750|genge\ pass\ benefit\ \$750|genge\ pass\ benefits\ \$750|genge\ pass\ benefit\ of\ \$850|genge\ pass\ benefits\ of\ \$850|genge\ pass\ benefit\ worth\ \$850|genge\ pass\ benefits\ worth\ \$850|genge\ pass\ benefit\ up\ to\ \$850|genge\ pass\ benefits\ up\ to\ \$850|genge\ pass\ benefit\ \$850|genge\ pass\ benefits\ \$850|genge\ pass\ benefit\ \(pool\)|genge\ pass\ benefits\ \(pool\)|genge\ pass\ benefit\ \(court\)|genge\ pass\ benefits\ \(court\)|genge\ pass\ benefit\ \(field\)|genge\ pass\ benefits\ \(field\)|genge\ pass\ benefit\ \(track\)|genge\ pass\ benefits\ \(track\)|genge\ pass\ benefit\ \(rink\)|genge\ pass\ benefits\ \(rink\)|genge\ pass\ benefit\ \(studio\)|genge\ pass\ benefits\ \(studio\)|genge\ pass\ benefit"|genge\ pass\ benefits"|genge\ pass\ benefit'|genge\ pass\ benefits'|genge\ pass\ benefit\]|genge\ pass\ benefits\]|genge\ pass\ benefit\}|genge\ pass\ benefits\}|genge\ pass\ benefit”|genge\ pass\ benefits”|genge\ pass\ benefit’|genge\ pass\ benefits’|genge\ pass\ benefit»|genge\ pass\ benefits»|employer\ genge\ pass\ benefit|employer\ genge\ pass\ benefits|genge\ pass\ benefit\ paid|genge\ pass\ benefits\ paid|genge\ pass\ benefit\ quarterly|genge\ pass\ benefits\ quarterly|genge\ pass\ benefit\ 2x\ a\ month|genge\ pass\ benefits\ 2x\ a\ month|genge\ pass\ benefit\ 2x\ per\ month|genge\ pass\ benefits\ 2x\ per\ month|genge\ pass\ benefit\ 2x\ monthly|genge\ pass\ benefits\ 2x\ monthly|\-\ genge\ pass\ benefit|\-\ genge\ pass\ benefits|•\ genge\ pass\ benefit|•\ genge\ pass\ benefits|·\ genge\ pass\ benefit|·\ genge\ pass\ benefits|genge\ pass\ benefit\ —|genge\ pass\ benefits\ —|genge\ pass\ benefit\ •|genge\ pass\ benefits\ •|genge\ pass\ benefit\ \(sauna\)|genge\ pass\ benefits\ \(sauna\)|genge\ pass\ benefit\ \(spa\)|genge\ pass\ benefits\ \(spa\)|genge\ pass\ benefit\ sauna|genge\ pass\ benefits\ sauna|genge\ pass\ benefit\ spa|genge\ pass\ benefits\ spa|genge\ pass\ benefit\ for\ pets|genge\ pass\ benefits\ for\ pets|genge\ pass\ benefit\ for\ pet|genge\ pass\ benefits\ for\ pet|genge\ pass\ benefit\ plus\ perks|genge\ pass\ benefits\ plus\ perks|genge\ pass\ benefit\ plus\ benefits|genge\ pass\ benefits\ plus\ benefits|genge\ pass\ benefit\ plus\ extras|genge\ pass\ benefits\ plus\ extras|genge\ pass\ benefit\ plus\ rewards|genge\ pass\ benefits\ plus\ rewards|genge\ pass\ benefit\ plus\ bonuses|genge\ pass\ benefits\ plus\ bonuses|genge\ pass\ benefit\ of\ \$450|genge\ pass\ benefits\ of\ \$450|genge\ pass\ benefit\ worth\ \$450|genge\ pass\ benefits\ worth\ \$450|genge\ pass\ benefit\ up\ to\ \$450|genge\ pass\ benefits\ up\ to\ \$450|genge\ pass\ benefit\ \$450|genge\ pass\ benefits\ \$450|genge\ pass\ benefit\ of\ \$550|genge\ pass\ benefits\ of\ \$550|genge\ pass\ benefit\ worth\ \$550|genge\ pass\ benefits\ worth\ \$550|genge\ pass\ benefit\ up\ to\ \$550|genge\ pass\ benefits\ up\ to\ \$550|genge\ pass\ benefit\ \$550|genge\ pass\ benefits\ \$550|genge\ pass\ benefit\ of\ \$350|genge\ pass\ benefits\ of\ \$350|genge\ pass\ benefit\ worth\ \$350|genge\ pass\ benefits\ worth\ \$350|genge\ pass\ benefit\ up\ to\ \$350|genge\ pass\ benefits\ up\ to\ \$350|genge\ pass\ benefit\ \$350|genge\ pass\ benefits\ \$350|\$350\ genge\ pass\ benefit|\$350\ genge\ pass\ benefits|up\ to\ \$350\ genge\ pass\ benefit|up\ to\ \$350\ genge\ pass\ benefits|genge\ pass\ benefit\ of\ \$1050|genge\ pass\ benefits\ of\ \$1050|genge\ pass\ benefit\ worth\ \$1050|genge\ pass\ benefits\ worth\ \$1050|genge\ pass\ benefit\ up\ to\ \$1050|genge\ pass\ benefits\ up\ to\ \$1050|genge\ pass\ benefit\ \$1050|genge\ pass\ benefits\ \$1050|\$1050\ genge\ pass\ benefit|\$1050\ genge\ pass\ benefits|up\ to\ \$1050\ genge\ pass\ benefit|up\ to\ \$1050\ genge\ pass\ benefits|genge\ pass\ benefit\ for\ dogs|genge\ pass\ benefits\ for\ dogs|genge\ pass\ benefit\ for\ cats|genge\ pass\ benefits\ for\ cats|genge\ pass\ benefit\ for\ pet\ owners|genge\ pass\ benefits\ for\ pet\ owners|genge\ pass\ benefit\ \(dogs\)|genge\ pass\ benefits\ \(dogs\)|genge\ pass\ benefit\ \(cats\)|genge\ pass\ benefits\ \(cats\)|genge\ pass\ benefit\ 3x\ a\ month|genge\ pass\ benefits\ 3x\ a\ month|genge\ pass\ benefit\ 3x\ per\ month|genge\ pass\ benefits\ 3x\ per\ month|genge\ pass\ benefit\ 3x\ monthly|genge\ pass\ benefits\ 3x\ monthly|genge\ pass\ benefit\ twice\ per\ month|genge\ pass\ benefits\ twice\ per\ month|genge\ pass\ benefit\ once\ per\ month|genge\ pass\ benefits\ once\ per\ month|genge\ pass\ benefit\ for\ teams|genge\ pass\ benefits\ for\ teams|genge\ pass\ benefit\ for\ the\ teams|genge\ pass\ benefits\ for\ the\ teams|genge\ pass\ benefit\ payment|genge\ pass\ benefits\ payment|genge\ pass\ benefit\ payments|genge\ pass\ benefits\ payments|genge\ pass\ benefit\ contribution|genge\ pass\ benefits\ contribution|genge\ pass\ benefit\ contributions|genge\ pass\ benefits\ contributions|genge\ pass\ benefit\ program\ \$400|genge\ pass\ benefits\ program\ \$400|genge\ pass\ benefit\ package\ \$400|genge\ pass\ benefits\ package\ \$400|genge\ pass\ benefit\ plan\ \$400|genge\ pass\ benefits\ plan\ \$400|genge\ pass\ benefit\ program\ worth\ \$400|genge\ pass\ benefits\ program\ worth\ \$400|genge\ pass\ benefit\ package\ worth\ \$400|genge\ pass\ benefits\ package\ worth\ \$400|free\ genge\ pass\ benefit\ \$400|free\ genge\ pass\ benefits\ \$400|genge\ pass\ benefit\ for\ staff\?|genge\ pass\ benefits\ for\ staff\?|genge\ pass\ benefit\ for\ employees\?|genge\ pass\ benefits\ for\ employees\?|genge\ pass\ benefit\ for\ staff:|genge\ pass\ benefits\ for\ staff:|genge\ pass\ benefit\ for\ employees:|genge\ pass\ benefits\ for\ employees:|genge\ pass\ benefit\ for\ team\?|genge\ pass\ benefits\ for\ team\?|genge\ pass\ benefit\ for\ teams\?|genge\ pass\ benefits\ for\ teams\?|genge\ pass\ benefits\ for\ directors|genge\ pass\ benefits\ on\ joining|the\ genge\ pass\ benefits\ for\ employees|genge\ pass\ benefits\ package\ provided|genge\ pass\ benefits\ for\ gig\ workers|genge\ pass\ benefits\ worth\ \$200|genge\ pass\ benefits\ program\ on\ site|genge\ pass\ benefit\ \$250|genge\ pass\ benefit\ for\ ferrets|genge\ pass\ benefits\ for\ ferrets|genge\ pass\ benefit\ administration|genge\ pass\ benefits\ administration|genge\ pass\ benefit\ provided\ monthly|genge\ pass\ benefits\ provided\ monthly|genge\ pass\ benefits\ for\ nurses|genge\ pass\ benefits\ for\ drivers|genge\ pass\ benefit\ for\ all\ nurses|genge\ pass\ benefits\ for\ all\ nurses|genge\ pass\ benefit\ of\ \$12345|genge\ pass\ benefits\ of\ \$12345|genge\ pass\ benefit\ worth\ \$12345|genge\ pass\ benefits\ worth\ \$12345|genge\ pass\ benefit\ up\ to\ \$12345|genge\ pass\ benefits\ up\ to\ \$12345|genge\ pass\ benefit\ \$12345|genge\ pass\ benefits\ \$12345|\$12345\ genge\ pass\ benefit|\$12345\ genge\ pass\ benefits|up\ to\ \$12345\ genge\ pass\ benefit|up\ to\ \$12345\ genge\ pass\ benefits|a\ genge\-pass\-benefits|a\ genge\-pass\-benefit\ program|a\ genge\-pass\-benefits\ program|a\ genge\-pass\-benefit\ plan|a\ genge\-pass\-benefits\ plan|a\ genge\-pass\-benefit\ package|a\ genge\-pass\-benefits\ package|the\ genge\-pass\-benefit\ program|the\ genge\-pass\-benefits\ program|the\ genge\-pass\-benefit\ plan|the\ genge\-pass\-benefits\ plan|the\ genge\-pass\-benefit\ package|the\ genge\-pass\-benefits\ package|complimentary\ genge\ pass\ benefit\ for\ volunteers|complimentary\ genge\ pass\ benefits\ for\ volunteers|complimentary\ genge\ pass\ benefit\ for\ dependents|complimentary\ genge\ pass\ benefits\ for\ dependents|complimentary\ genge\ pass\ benefit\ for\ staff|complimentary\ genge\ pass\ benefits\ for\ staff|complimentary\ genge\ pass\ benefit\ for\ employees|complimentary\ genge\ pass\ benefits\ for\ employees|complimentary\ genge\-pass\-benefit|complimentary\ genge\-pass\-benefits|yearly\ genge\ pass\ benefit\ for\ volunteers|yearly\ genge\ pass\ benefits\ for\ volunteers|yearly\ genge\ pass\ benefit\ for\ dependents|yearly\ genge\ pass\ benefits\ for\ dependents|yearly\ genge\ pass\ benefit\ for\ staff|yearly\ genge\ pass\ benefits\ for\ staff|yearly\ genge\ pass\ benefit\ for\ employees|yearly\ genge\ pass\ benefits\ for\ employees|yearly\ genge\-pass\-benefit|yearly\ genge\-pass\-benefits|genge\ pass\ benefit\ for\ all\ volunteers|genge\ pass\ benefits\ for\ all\ volunteers|genge\ pass\ benefit\ for\ all\ dependents|genge\ pass\ benefits\ for\ all\ dependents|genge\ pass\ benefit\ program\ for\ volunteers|genge\ pass\ benefits\ program\ for\ volunteers|genge\ pass\ benefit\ program\ for\ dependents|genge\ pass\ benefits\ program\ for\ dependents|genge\ pass\ benefit\ plan\ for\ volunteers|genge\ pass\ benefits\ plan\ for\ volunteers|genge\ pass\ benefit\ plan\ for\ dependents|genge\ pass\ benefits\ plan\ for\ dependents|the\ genge\ pass\-benefit|free\ genge\-pass\-benefit|free\ genge\-pass\-benefits|monthly\ genge\-pass\-benefit|monthly\ genge\-pass\-benefits|our\ genge\-pass\-benefit|our\ genge\-pass\-benefits|your\ genge\-pass\-benefit|your\ genge\-pass\-benefits|with\ genge\-pass\-benefit|with\ genge\-pass\-benefits|includes\ genge\-pass\-benefit|includes\ genge\-pass\-benefits|includes\ a\ genge\-pass\-benefit|includes\ a\ genge\-pass\-benefits|includes\ the\ genge\-pass\-benefit|includes\ the\ genge\-pass\-benefits|with\ a\ genge\-pass\-benefit|with\ a\ genge\-pass\-benefits|with\ the\ genge\-pass\-benefit|with\ the\ genge\-pass\-benefits|free\ genge\ pass\-benefit|free\ genge\ pass\-benefits|monthly\ genge\ pass\-benefit|monthly\ genge\ pass\-benefits|our\ genge\ pass\-benefit|our\ genge\ pass\-benefits|genge\-pass\-benefit\ program|genge\-pass\-benefits\ program|free\ genge\-pass\-benefit\ program|monthly\ genge\-pass\-benefit\ program|genge\-pass\-benefit\ plan|genge\-pass\-benefits\ plan|free\ genge\-pass\-benefit\ plan|monthly\ genge\-pass\-benefit\ plan|genge\-pass\-benefit\ package|genge\-pass\-benefits\ package|free\ genge\-pass\-benefit\ package|monthly\ genge\-pass\-benefit\ package|\(genge\-pass\-benefit\)|\(genge\-pass\-benefits\)|\(genge\ pass\ benefits\)|\(genge\-pass\ benefit\)|\(genge\-pass\ benefits\)|genge\-pass\-benefit\.\.\.|genge\-pass\-benefits\.\.\.|excellent\ genge\ pass\ benefit|excellent\ genge\ pass\ benefits|excellent\ genge\-pass\-benefit|excellent\ genge\-pass\-benefits|generous\ genge\-pass\-benefit|generous\ genge\-pass\-benefits|a\ generous\ genge\ pass\ benefit|a\ generous\ genge\ pass\ benefits|a\ generous\ genge\-pass\-benefit|a\ generous\ genge\-pass\-benefits|the\ generous\ genge\ pass\ benefit|the\ generous\ genge\ pass\ benefits|the\ generous\ genge\-pass\-benefit|the\ generous\ genge\-pass\-benefits|great\ genge\-pass\-benefit|great\ genge\-pass\-benefits|fantastic\ genge\ pass\ benefit|fantastic\ genge\ pass\ benefits|fantastic\ genge\-pass\-benefit|fantastic\ genge\-pass\-benefits|amazing\ genge\-pass\-benefit|amazing\ genge\-pass\-benefits|superb\ genge\ pass\ benefit|superb\ genge\ pass\ benefits|superb\ genge\-pass\-benefit|superb\ genge\-pass\-benefits|outstanding\ genge\-pass\-benefit|outstanding\ genge\-pass\-benefits|incredible\ genge\ pass\ benefit|incredible\ genge\ pass\ benefits|incredible\ genge\-pass\-benefit|incredible\ genge\-pass\-benefits|genge\ pass\ benefit\ provided\ to\ staff|genge\ pass\ benefits\ provided\ to\ staff|genge\ pass\ benefit\ provided\ to\ employees|genge\ pass\ benefits\ provided\ to\ employees|genge\ pass\ benefit\ provided\ to\ all\ staff|genge\ pass\ benefits\ provided\ to\ all\ staff|genge\ pass\ benefit\ provided\ to\ all\ employees|genge\ pass\ benefits\ provided\ to\ all\ employees|genge\ pass\ benefit\ on\ offer|genge\ pass\ benefits\ on\ offer|genge\ pass\ benefit\ after\ 30\ days|genge\ pass\ benefits\ after\ 30\ days|genge\ pass\ benefit\ after\ 60\ days|genge\ pass\ benefits\ after\ 60\ days|genge\ pass\ benefit\ after\ 90\ days|genge\ pass\ benefits\ after\ 90\ days|genge\ pass\ benefit\ after\ 3\ months|genge\ pass\ benefits\ after\ 3\ months|genge\ pass\ benefit\ after\ six\ months|genge\ pass\ benefits\ after\ six\ months|genge\ pass\ benefits\ worth\ \$500|genge\ pass\ benefits\ worth\ \$100|genge\ pass\ benefit\ valued\ at\ \$500|genge\ pass\ benefits\ valued\ at\ \$500|genge\ pass\ benefit\ worth\ 500|genge\ pass\ benefits\ worth\ 500|genge\ pass\ benefit\ worth\ 500\ dollars|genge\ pass\ benefits\ worth\ 500\ dollars|a\ genge\ pass\ benefit\ on\ offer|the\ genge\ pass\ benefit\ on\ offer|genge﻿pass﻿benefit|genge﻿pass﻿benefits|genge\ pass﻿benefit|genge\ pass﻿benefits|genge﻿pass\ benefit|plus\ a\ genge\ pass\ benefit|plus\ a\ genge\ pass\ benefits|plus\ a\ genge\-pass\-benefit|plus\ a\ genge\-pass\-benefits|also\ a\ genge\ pass\ benefit|also\ a\ genge\ pass\ benefits|also\ a\ genge\-pass\-benefit|also\ a\ genge\-pass\-benefits|plus\ the\ genge\ pass\ benefit|plus\ the\ genge\ pass\ benefits|plus\ the\ genge\-pass\-benefit|plus\ the\ genge\-pass\-benefits|also\ the\ genge\ pass\ benefit|also\ the\ genge\ pass\ benefits|also\ the\ genge\-pass\-benefit|also\ the\ genge\-pass\-benefits|plus\ genge\-pass\-benefit|plus\ genge\-pass\-benefits|also\ genge\-pass\-benefit|also\ genge\-pass\-benefits|genge\ pass\ benefit\ worth\ up\ to\ \$500|genge\ pass\ benefits\ worth\ up\ to\ \$500|genge\ pass\ benefit\ worth\ up\ to\ \$100|genge\ pass\ benefits\ worth\ up\ to\ \$100|genge\ pass\ benefit\ worth\ up\ to\ \$250|genge\ pass\ benefits\ worth\ up\ to\ \$250|genge\ pass\ benefit\ worth\ up\ to\ \$1000|genge\ pass\ benefits\ worth\ up\ to\ \$1000|genge\ pass\ benefit\ worth\ up\ to\ 500\ dollars|genge\ pass\ benefits\ worth\ up\ to\ 500\ dollars|genge\ pass\ benefit\ on\ offer\ now|genge\ pass\ benefits\ on\ offer\ now|genge\ pass\ benefit\ after\ three\ months|genge\ pass\ benefits\ after\ three\ months|genge\ pass\ benefit\ after\ 6\ months|genge\ pass\ benefits\ after\ 6\ months|genge\ pass\ benefit\ after\ one\ year|genge\ pass\ benefits\ after\ one\ year|genge\ pass\ benefit\ after\ 1\ year|genge\ pass\ benefits\ after\ 1\ year|genge\ pass\ benefit\ after\ 12\ months|genge\ pass\ benefits\ after\ 12\ months|genge\ pass\ benefit\ from\ day\ 1|genge\ pass\ benefits\ from\ day\ 1|genge\ pass\ benefit\ starting\ day\ one|genge\ pass\ benefits\ starting\ day\ one|genge\ pass\ benefit\ after\ 90\ days\ of\ employment|genge\ pass\ benefits\ after\ 90\ days\ of\ employment|genge\ pass\ benefit\ provided\ to\ all\ team\ members|genge\ pass\ benefits\ provided\ to\ all\ team\ members|a\ genge\ pass\ benefit\ worth\ \$500|the\ genge\ pass\ benefit\ worth\ \$500|a\ genge\ pass\ benefits\ on\ offer|the\ genge\ pass\ benefits\ on\ offer|a\ genge\ pass\ benefit\ on\ offer\ now|the\ genge\ pass\ benefit\ on\ offer\ now|plus\ a\ genge\ pass\ benefit\ program|also\ a\ genge\ pass\ benefit\ program|genge\ pass\ benefit\ program\ on\ offer|genge\ pass\ benefits\ program\ on\ offer|genge\ pass\ benefit\ perk\ on\ offer|genge\ pass\ benefits\ perk\ on\ offer|genge\ pass\ benefit\ etc|genge\ pass\ benefits\ etc|genge\ pass\ benefit\ etc\.|genge\ pass\ benefits\ etc\.|genge\ pass\ benefit\ provided!|genge\ pass\ benefits\ provided!|genge\ pass\ benefit\ as\ standard|genge\ pass\ benefits\ as\ standard|genge\ pass\ benefit\ included\ now|genge\ pass\ benefits\ included\ now|genge\ pass\ benefit\ included\ daily|genge\ pass\ benefits\ included\ daily|genge\ pass\ benefit\ included\ weekly|genge\ pass\ benefits\ included\ weekly|genge\ pass\ benefit\ included\ monthly|genge\ pass\ benefits\ included\ monthly|genge\ pass\ benefit\ included\ today|genge\ pass\ benefits\ included\ today|genge\ pass\ benefit\ provided\ now|genge\ pass\ benefits\ provided\ now|genge\ pass\ benefit\ provided\ daily|genge\ pass\ benefits\ provided\ daily|genge\ pass\ benefit\ provided\ today|genge\ pass\ benefits\ provided\ today|a\ genge\ pass\ benefit!|a\ genge\ pass\ benefits!|the\ genge\ pass\ benefit!|a\ genge\ pass\ benefit\ included\ now|the\ genge\ pass\ benefit\ included\ now|a\ genge\ pass\ benefit\ etc|the\ genge\ pass\ benefit\ etc|genge\-pass\-benefit\ etc|genge\-pass\-benefits\ etc|genge\-pass\-benefit\ included\ now|genge\-pass\-benefits\ included\ now|genge\ pass\ benefit\ upon\ hire|genge\ pass\ benefits\ upon\ hire|genge\ pass\ benefit\ on\ hire|genge\ pass\ benefits\ on\ hire|genge\ pass\ benefit\ at\ hire|genge\ pass\ benefits\ at\ hire|genge\ pass\ benefit\ upon\ hiring|genge\ pass\ benefits\ upon\ hiring|genge\ pass\ benefit\ when\ hired|genge\ pass\ benefits\ when\ hired|genge\ pass\ benefit\ after\ hiring|genge\ pass\ benefits\ after\ hiring|genge\ pass\ benefit\ upon\ starting|genge\ pass\ benefits\ upon\ starting|genge\ pass\ benefit\ on\ starting|genge\ pass\ benefits\ on\ starting|genge\ pass\ benefit\ upon\ joining\ us|genge\ pass\ benefits\ upon\ joining\ us|genge\ pass\ benefit\ upon\ employment|genge\ pass\ benefits\ upon\ employment|genge\ pass\ benefit\ on\ employment|genge\ pass\ benefits\ on\ employment|genge\ pass\ benefit\ from\ hire|genge\ pass\ benefits\ from\ hire|genge\ pass\ benefit\ upon\ onboarding|genge\ pass\ benefits\ upon\ onboarding|genge\ pass\ benefit\ after\ onboarding|genge\ pass\ benefits\ after\ onboarding|genge\ pass\ benefit\ upon\ acceptance|genge\ pass\ benefits\ upon\ acceptance|genge\ pass\ benefit\ on\ acceptance|genge\ pass\ benefits\ on\ acceptance|a\ genge\ pass\ benefit\ upon\ hire|the\ genge\ pass\ benefit\ upon\ hire|genge\-pass\-benefit\ upon\ hire|genge\-pass\-benefits\ upon\ hire|genge\ pass\ benefit\ effective\ immediately|genge\ pass\ benefits\ effective\ immediately|genge\ pass\ benefit\ effective\ on\ hire|genge\ pass\ benefits\ effective\ on\ hire|genge\ pass\ benefit\ effective\ upon\ hire|genge\ pass\ benefits\ effective\ upon\ hire|genge\ pass\ benefit\ starting\ immediately|genge\ pass\ benefits\ starting\ immediately|genge\ pass\ benefit\ available\ immediately|genge\ pass\ benefits\ available\ immediately|genge\ pass\ benefit\ from\ the\ start|genge\ pass\ benefits\ from\ the\ start|genge\ pass\ benefit\ right\ away|genge\ pass\ benefits\ right\ away|genge\ pass\ benefit\ on\ day\ one|genge\ pass\ benefits\ on\ day\ one|genge\ pass\ benefit\ from\ your\ first\ day|genge\ pass\ benefits\ from\ your\ first\ day|genge\ pass\ benefit\ on\ your\ first\ day|genge\ pass\ benefits\ on\ your\ first\ day|genge\ pass\ benefit\ from\ your\ start\ date|genge\ pass\ benefits\ from\ your\ start\ date|genge\ pass\ benefit\ on\ your\ start\ date|genge\ pass\ benefits\ on\ your\ start\ date|genge\ pass\ benefit\ upon\ your\ start\ date|genge\ pass\ benefits\ upon\ your\ start\ date|genge\ pass\ benefit\ effective\ day\ one|genge\ pass\ benefits\ effective\ day\ one|genge\ pass\ benefit\ starting\ day\ 1|genge\ pass\ benefits\ starting\ day\ 1|genge\ pass\ benefit\ from\ the\ first\ day|genge\ pass\ benefits\ from\ the\ first\ day|a\ genge\ pass\ benefit\ effective\ immediately|the\ genge\ pass\ benefit\ effective\ immediately|genge\-pass\-benefit\ effective\ immediately|genge\-pass\-benefits\ effective\ immediately|genge\ pass\ benefit\ on\ request|genge\ pass\ benefits\ on\ request|genge\ pass\ benefit\ upon\ request|genge\ pass\ benefits\ upon\ request|genge\ pass\ benefit\ by\ request|genge\ pass\ benefits\ by\ request|genge\ pass\ benefit\ available\ on\ request|genge\ pass\ benefits\ available\ on\ request|genge\ pass\ benefit\ available\ upon\ request|genge\ pass\ benefits\ available\ upon\ request|genge\ pass\ benefit\ on\ demand|genge\ pass\ benefits\ on\ demand|genge\ pass\ benefit\ upon\ demand|genge\ pass\ benefits\ upon\ demand|genge\ pass\ benefit\ by\ demand|genge\ pass\ benefits\ by\ demand|genge\ pass\ benefit\ available\ on\ demand|genge\ pass\ benefits\ available\ on\ demand|genge\ pass\ benefit\ when\ requested|genge\ pass\ benefits\ when\ requested|genge\ pass\ benefit\ if\ requested|genge\ pass\ benefits\ if\ requested|genge\ pass\ benefit\ as\ requested|genge\ pass\ benefits\ as\ requested|genge\ pass\ benefit\ on\ application|genge\ pass\ benefits\ on\ application|genge\ pass\ benefit\ upon\ application|genge\ pass\ benefits\ upon\ application|genge\ pass\ benefit\ by\ application|genge\ pass\ benefits\ by\ application|genge\ pass\ benefit\ when\ you\ apply|genge\ pass\ benefits\ when\ you\ apply|a\ genge\ pass\ benefit\ on\ request|the\ genge\ pass\ benefit\ on\ request|genge\-pass\-benefit\ on\ request|genge\-pass\-benefits\ on\ request|genge\ pass\ benefit\ tax\-free|genge\ pass\ benefits\ tax\-free|genge\ pass\ benefit\ tax\ free|genge\ pass\ benefits\ tax\ free|genge\ pass\ benefit\ pre\-tax|genge\ pass\ benefits\ pre\-tax|genge\ pass\ benefit\ post\-tax|genge\ pass\ benefits\ post\-tax|genge\ pass\ benefit\ after\ tax|genge\ pass\ benefits\ after\ tax|genge\ pass\ benefit\ before\ tax|genge\ pass\ benefits\ before\ tax|genge\ pass\ benefit\ tax\ exempt|genge\ pass\ benefits\ tax\ exempt|genge\ pass\ benefit\ tax\-exempt|genge\ pass\ benefits\ tax\-exempt|genge\ pass\ benefit\ grossed\ up|genge\ pass\ benefits\ grossed\ up|genge\ pass\ benefit\ net\ of\ tax|genge\ pass\ benefits\ net\ of\ tax|genge\ pass\ benefit\ tax\ advantaged|genge\ pass\ benefits\ tax\ advantaged|genge\ pass\ benefit\ tax\-advantaged|genge\ pass\ benefits\ tax\-advantaged|genge\ pass\ benefit\ with\ tax\ relief|genge\ pass\ benefits\ with\ tax\ relief|genge\ pass\ benefit\ including\ tax\ relief|genge\ pass\ benefits\ including\ tax\ relief|genge\ pass\ benefit\ tax\ deductible|genge\ pass\ benefits\ tax\ deductible|genge\ pass\ benefit\ tax\-deductible|genge\ pass\ benefits\ tax\-deductible|a\ genge\ pass\ benefit\ tax\-free|the\ genge\ pass\ benefit\ tax\-free|genge\-pass\-benefit\ tax\-free|genge\-pass\-benefits\ tax\-free|genge\ pass\ benefit\ paid\ in\ cash|genge\ pass\ benefits\ paid\ in\ cash|genge\ pass\ benefit\ paid\ by\ card|genge\ pass\ benefits\ paid\ by\ card|genge\ pass\ benefit\ paid\ via\ payroll|genge\ pass\ benefits\ paid\ via\ payroll|genge\ pass\ benefit\ in\ cash|genge\ pass\ benefits\ in\ cash|genge\ pass\ benefit\ by\ cheque|genge\ pass\ benefits\ by\ cheque|genge\ pass\ benefit\ by\ check|genge\ pass\ benefits\ by\ check|genge\ pass\ benefit\ via\ bank\ transfer|genge\ pass\ benefits\ via\ bank\ transfer|genge\ pass\ benefit\ by\ bank\ transfer|genge\ pass\ benefits\ by\ bank\ transfer|genge\ pass\ benefit\ direct\ deposit|genge\ pass\ benefits\ direct\ deposit|genge\ pass\ benefit\ in\ advance|genge\ pass\ benefits\ in\ advance|genge\ pass\ benefit\ in\ arrears|genge\ pass\ benefits\ in\ arrears|genge\ pass\ benefit\ upfront|genge\ pass\ benefits\ upfront|genge\ pass\ benefit\ on\ payday|genge\ pass\ benefits\ on\ payday|genge\ pass\ benefit\ paid\ monthly|genge\ pass\ benefits\ paid\ monthly|genge\ pass\ benefit\ paid\ weekly|genge\ pass\ benefits\ paid\ weekly|genge\ pass\ benefit\ paid\ annually|genge\ pass\ benefits\ paid\ annually|a\ genge\ pass\ benefit\ paid\ in\ cash|the\ genge\ pass\ benefit\ paid\ in\ cash|genge\-pass\-benefit\ paid\ in\ cash|genge\-pass\-benefits\ paid\ in\ cash|genge\ pass\ benefit\ subject\ to\ approval|genge\ pass\ benefits\ subject\ to\ approval|genge\ pass\ benefit\ upon\ approval|genge\ pass\ benefits\ upon\ approval|genge\ pass\ benefit\ after\ approval|genge\ pass\ benefits\ after\ approval|genge\ pass\ benefit\ with\ manager\ approval|genge\ pass\ benefits\ with\ manager\ approval|genge\ pass\ benefit\ subject\ to\ eligibility|genge\ pass\ benefits\ subject\ to\ eligibility|genge\ pass\ benefit\ if\ eligible|genge\ pass\ benefits\ if\ eligible|genge\ pass\ benefit\ when\ eligible|genge\ pass\ benefits\ when\ eligible|genge\ pass\ benefit\ for\ eligible\ employees|genge\ pass\ benefits\ for\ eligible\ employees|genge\ pass\ benefit\ for\ eligible\ staff|genge\ pass\ benefits\ for\ eligible\ staff|genge\ pass\ benefit\ while\ supplies\ last|genge\ pass\ benefits\ while\ supplies\ last|genge\ pass\ benefit\ limited\ availability|genge\ pass\ benefits\ limited\ availability|genge\ pass\ benefit\ first\ come\ first\ served|genge\ pass\ benefits\ first\ come\ first\ served|genge\ pass\ benefit\ subject\ to\ change|genge\ pass\ benefits\ subject\ to\ change|genge\ pass\ benefit\ may\ change|genge\ pass\ benefits\ may\ change|genge\ pass\ benefit\ at\ company\ discretion|genge\ pass\ benefits\ at\ company\ discretion|genge\ pass\ benefit\ with\ approval|genge\ pass\ benefits\ with\ approval|a\ genge\ pass\ benefit\ subject\ to\ approval|the\ genge\ pass\ benefit\ subject\ to\ approval|genge\-pass\-benefit\ subject\ to\ approval|genge\-pass\-benefits\ subject\ to\ approval|genge\ pass\ benefit\ via\ payroll|genge\ pass\ benefits\ via\ payroll|genge\ pass\ benefit\ through\ payroll|genge\ pass\ benefits\ through\ payroll|genge\ pass\ benefit\ enrollment|genge\ pass\ benefits\ enrollment|genge\ pass\ benefit\ enrolment|genge\ pass\ benefits\ enrolment|genge\ pass\ benefit\ for\ households|genge\ pass\ benefits\ for\ households|genge\ pass\ benefit\ \(hybrid\)|genge\ pass\ benefits\ \(hybrid\)|genge\ pass\ benefits\ \(remote\)|genge\ pass\ benefit\ \(onsite\)|genge\ pass\ benefits\ \(onsite\)|genge\ pass\ benefit\ payroll\ deduction|genge\ pass\ benefits\ payroll\ deduction|competitive\ genge\ pass\ benefit|competitive\ genge\ pass\ benefits|a\ competitive\ genge\ pass\ benefit|the\ competitive\ genge\ pass\ benefit|genge\-pass\-benefit\ via\ payroll|genge\-pass\-benefits\ via\ payroll|genge\-pass\-benefit\ enrollment|genge\-pass\-benefits\ enrollment|competitive\ genge\-pass\-benefit|competitive\ genge\-pass\-benefits|genge\ pass\ benefit\ via\ direct\ deposit|genge\ pass\ benefits\ via\ direct\ deposit|genge\ pass\ benefit\ through\ direct\ deposit|genge\ pass\ benefits\ through\ direct\ deposit|genge\ pass\ benefit\ upon\ enrollment|genge\ pass\ benefits\ upon\ enrollment|genge\ pass\ benefit\ on\ enrollment|genge\ pass\ benefits\ on\ enrollment|genge\ pass\ benefit\ \(full\-time\)|genge\ pass\ benefits\ \(full\-time\)|genge\ pass\ benefit\ \(part\-time\)|genge\ pass\ benefits\ \(part\-time\)|an\ excellent\ genge\ pass\ benefit|the\ excellent\ genge\ pass\ benefit|genge\-pass\-benefit\ via\ direct\ deposit|genge\-pass\-benefits\ via\ direct\ deposit|genge\-pass\-benefit\ upon\ enrollment|genge\-pass\-benefits\ upon\ enrollment|genge\ pass\ benefit\ for\ union\ members|genge\ pass\ benefits\ for\ union\ members|genge\ pass\ benefit\ for\ caregivers|genge\ pass\ benefits\ for\ caregivers|genge\ pass\ benefit\ for\ owners|genge\ pass\ benefits\ for\ owners|genge\ pass\ benefit\ for\ founders|genge\ pass\ benefits\ for\ founders|genge\ pass\ benefit\ for\ coordinators|genge\ pass\ benefits\ for\ coordinators|genge\ pass\ benefit\ for\ specialists|genge\ pass\ benefits\ for\ specialists|genge\ pass\ benefit\ for\ analysts|genge\ pass\ benefits\ for\ analysts|genge\ pass\ benefit\ for\ engineers|genge\ pass\ benefits\ for\ engineers|genge\ pass\ benefit\ for\ designers|genge\ pass\ benefits\ for\ designers|genge\ pass\ benefit\ for\ developers|genge\ pass\ benefits\ for\ developers|genge\ pass\ benefit\ for\ operators|genge\ pass\ benefits\ for\ operators|genge\ pass\ benefit\ for\ technicians|genge\ pass\ benefits\ for\ technicians|genge\ pass\ benefit\ for\ hourly\ workers|genge\ pass\ benefits\ for\ hourly\ workers|genge\ pass\ benefit\ for\ onsite\ workers|genge\ pass\ benefits\ for\ onsite\ workers|genge\ pass\ benefit\ is\ available|genge\ pass\ benefit\ is\ offered|genge\ pass\ benefits\ are\ available|genge\ pass\ benefits\ are\ offered|comes\ with\ genge\ pass\ benefit|comes\ with\ genge\ pass\ benefits|genge\ pass\ benefit\ 100\ dollars|genge\ pass\ benefits\ 100\ dollars|genge\ pass\ benefit\ \+\ more|genge\ pass\ benefits\ \+\ more|free\ genge\ pass\ benefit\ included|free\ genge\ pass\ benefits\ included|free\ genge\ pass\ benefit\ provided|free\ genge\ pass\ benefits\ provided|free\ genge\ pass\ benefit\ offered|free\ genge\ pass\ benefits\ offered|free\ genge\ pass\ benefit\ available|free\ genge\ pass\ benefits\ available|monthly\ genge\ pass\ benefit\ included|monthly\ genge\ pass\ benefits\ included|monthly\ genge\ pass\ benefit\ provided|monthly\ genge\ pass\ benefits\ provided|monthly\ genge\ pass\ benefit\ offered|monthly\ genge\ pass\ benefits\ offered|monthly\ genge\ pass\ benefit\ available|monthly\ genge\ pass\ benefits\ available|genge\ pass\ benefit\ for\ travel|genge\ pass\ benefits\ for\ travel|genge\ pass\ benefit\ for\ gym|genge\ pass\ benefits\ for\ gym|genge\ pass\ benefit\ for\ transport|genge\ pass\ benefits\ for\ transport|genge\ pass\ benefit\ for\ commuting|genge\ pass\ benefits\ for\ commuting|genge\ pass\ benefit\ for\ parking|genge\ pass\ benefits\ for\ parking|genge\ pass\ benefit\ for\ meals|genge\ pass\ benefits\ for\ meals|genge\ pass\ benefit\ for\ food|genge\ pass\ benefits\ for\ food|genge\ pass\ benefit\ for\ health|genge\ pass\ benefits\ for\ health|genge\ pass\ benefit\ for\ wellness|genge\ pass\ benefits\ for\ wellness|genge\ pass\ benefit\ for\ fitness|genge\ pass\ benefits\ for\ fitness|genge\ pass\ benefit\ for\ childcare|genge\ pass\ benefits\ for\ childcare|genge\ pass\ benefit\ for\ education|genge\ pass\ benefits\ for\ education|genge\ pass\ benefit\ offered\ to\ all|genge\ pass\ benefits\ offered\ to\ all|genge\ pass\ benefit\ offered\ to\ everyone|genge\ pass\ benefits\ offered\ to\ everyone|genge\ pass\ benefit\ offered\ to\ staff|genge\ pass\ benefits\ offered\ to\ staff|genge\ pass\ benefit\ offered\ to\ employees|genge\ pass\ benefits\ offered\ to\ employees|genge\ pass\ benefit\ offered\ to\ the\ team|genge\ pass\ benefits\ offered\ to\ the\ team|genge\ pass\ benefit\ provided\ to\ team|genge\ pass\ benefits\ provided\ to\ team|genge\ pass\ benefit\ provided\ to\ the\ team|genge\ pass\ benefits\ provided\ to\ the\ team|genge\ pass\ benefit\ provided\ to\ all|genge\ pass\ benefits\ provided\ to\ all|genge\ pass\ benefit\ provided\ to\ everyone|genge\ pass\ benefits\ provided\ to\ everyone|genge\ pass\ benefit\ compensation|genge\ pass\ benefits\ compensation|genge\ pass\ benefit\ of\ up\ to\ \$50|genge\ pass\ benefits\ of\ up\ to\ \$50|genge\ pass\ benefit\ of\ up\ to\ \$100|genge\ pass\ benefits\ of\ up\ to\ \$100|genge\ pass\ benefit\ of\ up\ to\ \$200|genge\ pass\ benefits\ of\ up\ to\ \$200|genge\ pass\ benefit\ of\ up\ to\ \$250|genge\ pass\ benefits\ of\ up\ to\ \$250|genge\ pass\ benefit\ of\ up\ to\ \$500|genge\ pass\ benefits\ of\ up\ to\ \$500|genge\ pass\ benefit\ —\ included|genge\ pass\ benefits\ —\ included|genge\ pass\ benefit:\ included|genge\ pass\ benefits:\ included|genge\ pass\ benefit\ —\ provided|genge\ pass\ benefits\ —\ provided|genge\ pass\ benefit:\ provided|genge\ pass\ benefits:\ provided|\$25\ genge\ pass\ benefit|\$25\ genge\ pass\ benefits|\$50\ genge\ pass\ benefit|\$50\ genge\ pass\ benefits|\$75\ genge\ pass\ benefit|\$75\ genge\ pass\ benefits|\$100\ genge\ pass\ benefit|\$100\ genge\ pass\ benefits|\$150\ genge\ pass\ benefit|\$150\ genge\ pass\ benefits|genge\ pass\ benefit\ vouchers|genge\ pass\ benefits\ vouchers|genge\ pass\ benefits\ credits|genge\ pass\ benefit\ tickets|genge\ pass\ benefits\ tickets|genge\ pass\ benefit\ passes|genge\ pass\ benefits\ passes|genge\ pass\ benefit\ allowances|genge\ pass\ benefits\ allowances|free\ genge\ pass\ benefit\?|genge\ pass\ benefit\ \(worth\ \$100\)\?|\(genge\ pass\ benefit\ included\)|\(genge\ pass\ benefits\ included\)|genge\ pass\ benefit\ \$300|genge\ pass\ benefits\ \$300|genge\ pass\ benefit\ of\ up\ to\ \$300|genge\ pass\ benefit\ worth\ \$300|genge\ pass\ benefit\ on\ mondays|genge\ pass\ benefit\ on\ tuesdays|genge\ pass\ benefit\ on\ wednesdays|genge\ pass\ benefit\ on\ thursdays|genge\ pass\ benefit\ every\ monday|genge\ pass\ benefit\ every\ tuesday|genge\ pass\ benefit\ for\ full\ time\ staff|genge\ pass\ benefit\ worth\ 50\ dollars|genge\ pass\ benefit\ worth\ 75\ dollars|genge\ pass\ benefit\ on\ top\ of\ salary|genge\ pass\ benefit\ after\ two\ months)[.!)]?$/.test(x));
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
