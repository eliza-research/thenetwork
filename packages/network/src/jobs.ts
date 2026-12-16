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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kanjam\ ticket\ benefit|kanjam\ ticket\ benefit\ program|kanjam\ ticket\ provided\ benefit|kanjam\ ticket\ allowance\ benefit|kanjam\ ticket\ stipend\ benefit|kanjam\ ticket\ coverage\ benefit|kanjam\ ticket\ perk\ benefit\ program|kanjam\ ticket\ access\ benefit\ program|kanjam\ ticket\ benefit\ provided|employee\ kanjam\ ticket\ benefit|kanjam\ ticket\ benefit\ program\ provided|kanjam\ ticket\ benefits|kanjam\ ticket\ benefit\ included|kanjam\ ticket\ benefit\ package|includes\ kanjam\ ticket\ benefit|free\ kanjam\ ticket\ benefit|kanjam\ ticket\ benefit\-program|kanjam\-ticket\ benefit\-program|kanjam\ ticket\ benefit\ plan|kanjam\ ticket\ benefit\ offered|kanjam\ ticket\ benefits\ program|kanjam\ ticket\-benefit|kanjam\-ticket\ benefit|kanjam\-ticket\-benefit|kanjam\ ticket\-benefit\ program|kanjam\ ticket\ benefits\ package|employee\ kanjam\ ticket\ benefits|kanjam\ ticket\ benefits\ included|kanjam\-ticket\ benefits|kanjam\ ticket\ benefits\ plan|kanjam\ ticket\ benefits\ offered|includes\ kanjam\ ticket\ benefits|free\ kanjam\ ticket\ benefits|a\ kanjam\ ticket\ benefit|the\ kanjam\ ticket\ benefit|\(kanjam\ ticket\ benefit\)|kanjam\ ticket\ benefit\?|kanjam\ ticket\ benefit:|kanjam\ ticket\ benefits\ program\ provided|kanjam–ticket\ benefit|a\ kanjam\ ticket\ benefits|the\ kanjam\ ticket\ benefits|free\ kanjam\ ticket\ benefits\ program|includes\ kanjam\ ticket\ benefit\ program|free\ kanjam\ ticket\ benefit\ program|kanjam\ ticket\ benefit\ available|kanjam\ ticket\ benefits\ available|employee\ kanjam\ ticket\ benefits\ program|our\ kanjam\ ticket\ benefit|with\ kanjam\ ticket\ benefit|kanjam\ ticket–benefit|kanjam\ ticket\ benefit\ for\ employees|kanjam\ ticket\ benefits\ for\ employees|kanjam\ ticket\ benefit\ for\ all\ employees|kanjam\ ticket\ benefits\ for\ all\ employees|kanjam\ ticket\ benefit\ for\ staff|kanjam\ ticket\ benefits\ for\ staff|kanjam\ ticket\ benefit\ for\ all\ staff|kanjam\ ticket\ benefits\ for\ all\ staff|kanjam—ticket\ benefit|kanjam\ ticket—benefit|kanjam—ticket\ benefits|kanjam\ ticket—benefits|kanjam–ticket\ benefits|kanjam\ ticket–benefits|kanjam\ ticket\-benefits|kanjam\-ticket\-benefits|kanjam\ ticket\-benefits\ program|kanjam\-ticket\ benefits\ program|kanjam\-ticket\ benefit\ program|kanjam\-ticket\ benefit\ plan|kanjam\-ticket\ benefits\ plan|kanjam\ ticket\ benefit\ programs|kanjam\ ticket\ benefits\ programs|kanjam\ ticket\ benefits\-program|kanjam–ticket\ benefit\ program|kanjam—ticket\ benefit\ program|a\ kanjam\ ticket\ benefit\ program|the\ kanjam\ ticket\ benefit\ program|a\ kanjam\ ticket\ benefits\ program|kanjam–ticket–benefit|kanjam–ticket–benefits|kanjam—ticket—benefit|kanjam\ ticket\ benefit\ for\ team|kanjam\ ticket\ benefits\ for\ team|kanjam\ ticket\ benefit\ for\ the\ team|kanjam\ ticket\ benefits\ for\ the\ team|including\ kanjam\ ticket\ benefit|including\ kanjam\ ticket\ benefits|includes\ a\ kanjam\ ticket\ benefit|includes\ the\ kanjam\ ticket\ benefit|including\ a\ kanjam\ ticket\ benefit|including\ the\ kanjam\ ticket\ benefit|your\ kanjam\ ticket\ benefit|kanjam\ ticket\ benefit\ packages|kanjam\ ticket\ benefit\ plans|kanjam\ ticket\ benefits\ packages|kanjam\ ticket\ benefits\ plans|kanjam\ ticket\ benefit\ for\ everyone|kanjam\ ticket\ benefits\ for\ everyone|kanjam\ ticket\ benefit\ for\ members|kanjam\ ticket\ benefit\ for\ workers|kanjam—ticket—benefits|kanjam\ ticket\ benefit\ for\ team\ members|kanjam\ ticket\ benefits\ for\ team\ members|kanjam\ ticket\ benefit\ for\ colleagues|kanjam\ ticket\ benefits\ for\ colleagues|kanjam\ ticket\ benefit\ for\ teammates|kanjam\ ticket\ benefits\ for\ teammates|kanjam\ ticket\ benefits\ for\ workers|kanjam\ ticket\ benefit\ for\ all\ workers|kanjam\ ticket\ benefit\ for\ personnel|kanjam\ ticket\ benefits\ for\ personnel|kanjam\ ticket\ benefits\ for\ all\ workers|kanjam\ ticket\ benefit\ for\ all\ colleagues|kanjam\ ticket\ benefit\ for\ all\ teammates|kanjam\ ticket\ benefits\ for\ all\ teammates|kanjam\ ticket\ benefit\ for\ all\ personnel|kanjam\ ticket\ benefits\ for\ all\ personnel|kanjam\ ticket\ benefits\ for\ all\ members|kanjam\ ticket\ benefit\ for\ all\ members|kanjam\ ticket\ benefit\ program\ for\ employees|kanjam\ ticket\ benefits\ program\ for\ employees|kanjam\ ticket\ benefit\ plan\ for\ staff|kanjam\ ticket\ benefits\ plan\ for\ staff|kanjam\ ticket\ benefit\ program\ for\ staff|kanjam\ ticket\ benefit\ plan\ for\ employees|kanjam\ ticket\ benefits\ program\ for\ staff|kanjam\ ticket\ benefits\ plan\ for\ employees|kanjam\ ticket\ benefit\ for\ our\ staff|kanjam\ ticket\ benefits\ for\ our\ staff|kanjam\ ticket\ benefit\ for\ our\ team|kanjam\ ticket\ benefits\ for\ our\ team|kanjam\ ticket\ benefit\ for\ our\ employees|employee\ kanjam\ ticket\ benefit\ program|employee\ kanjam\ ticket\ benefit\ plan|employees\ kanjam\ ticket\ benefit\ program|staff\ kanjam\ ticket\ benefit\ program|monthly\ kanjam\ ticket\ benefit|monthly\ kanjam\ ticket\ benefits|monthly\ kanjam\ ticket\ benefit\ program|monthly\ kanjam\ ticket\ benefits\ program|monthly\ kanjam\ ticket\ benefit\ plan|monthly\ kanjam\ ticket\ benefits\ plan|free\ kanjam\ ticket\ benefit\ plan|free\ kanjam\ ticket\ benefits\ plan|kanjam\ ticket\ benefit\ plan\ provided|kanjam\ ticket\ benefits\ plan\ provided|kanjam\ ticket\ benefit\ package\ provided|our\ kanjam\ ticket\ benefits|kanjam\-ticket\ benefit\ for\ staff|kanjam\-ticket\ benefits\ for\ staff|kanjam\-ticket\ benefit\ for\ employees|kanjam\-ticket\ benefit\ for\ team|kanjam\-ticket\ benefit\ for\ all\ employees|kanjam\-ticket\ benefit\ for\ all\ staff|kanjam\ ticket\ benefit\ for\ contractors|kanjam\ ticket\ benefits\ for\ contractors|kanjam\ ticket\ benefit\ scheme|kanjam\ ticket\ benefits\ scheme|a\ kanjam\-ticket\-benefit|a\ kanjam\-ticket\ benefit|a\ kanjam\ ticket\-benefit|the\ kanjam\-ticket\-benefit|the\ kanjam\-ticket\ benefits|the\ kanjam\ ticket\-benefits|the\ kanjam\-ticket\-benefits|kanjam\-ticket\ benefits\ programs|kanjam\-ticket\-benefits\ programs|kanjam\ ticket\-benefits\ programs|annual\ kanjam\ ticket\ benefit|annual\ kanjam\ ticket\ benefits|annual\ kanjam\ ticket\ benefit\ program|annual\ kanjam\ ticket\ benefit\ plan|kanjam\ ticket\ benefit\ for\ interns|kanjam\ ticket\ benefits\ for\ interns|kanjam\ ticket\ benefit\ program\ for\ interns|generous\ kanjam\ ticket\ benefit|generous\ kanjam\ ticket\ benefits|kanjam\ ticket\ benefit\ for\ you|kanjam\ ticket\ benefits\ for\ you|with\ a\ kanjam\ ticket\ benefit|with\ a\ kanjam\ ticket\ benefits|kanjam\ ticket\ benefit\ program\ for\ team|kanjam\ ticket\ benefits\ program\ for\ team|kanjam\ ticket\ benefit\ plan\ for\ team|kanjam\ ticket\ benefits\ plan\ for\ team|kanjam\ ticket\ benefit\ program\ for\ the\ team|kanjam\ ticket\ benefit\ plan\ for\ the\ team|kanjam\ ticket\ benefit\ program\ for\ our\ team|kanjam\ ticket\ benefit\ plan\ for\ our\ team|kanjam\ ticket\ benefit\ package\ for\ team|kanjam\ ticket\ benefits\ package\ for\ team|kanjam\ ticket\ benefit\ programs\ for\ team|kanjam\ ticket\ benefit\ plans\ for\ team|kanjam\ ticket\ benefit\ for\ new\ hires|kanjam\ ticket\ benefits\ for\ new\ hires|kanjam\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ kanjam\ ticket\ benefit|quarterly\ kanjam\ ticket\ benefits|quarterly\ kanjam\ ticket\ benefit\ program|quarterly\ kanjam\ ticket\ benefit\ plan|kanjam\ tickets\ benefit|kanjam\ tickets\ benefits|kanjam\ ticket\ benefit\ monthly|kanjam\ ticket\ benefits\ monthly|wellness\ kanjam\ ticket\ benefit|kanjam\ ticket\ benefit\.\.\.|kanjam\ ticket\ benefit\ program\ for\ all\ employees|kanjam\ ticket\ benefit\ plan\ for\ all\ staff|kanjam\ ticket\ benefit\ package\ for\ employees|kanjam\ ticket\ benefit\ program\ for\ contractors|kanjam\ ticket\ benefit\ scheme\ for\ employees|kanjam\ ticket\ benefit\ for\ all\ team\ members|kanjam\ ticket\ benefit\ available\ for\ employees|kanjam\ ticket\ benefit\ included\ for\ staff|kanjam\ ticket\ benefit\ stipend|kanjam\ ticket\ benefit\ of\ \$100|kanjam\ ticket\ benefits\ program\ for\ all\ employees|kanjam\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ kanjam\ ticket\ benefit|free\ monthly\ kanjam\ ticket\ benefits|monthly\ free\ kanjam\ ticket\ benefit|free\ weekly\ kanjam\ ticket\ benefit|free\ annual\ kanjam\ ticket\ benefit|free\ quarterly\ kanjam\ ticket\ benefit|weekly\ kanjam\ ticket\ benefit|weekly\ kanjam\ ticket\ benefits|daily\ kanjam\ ticket\ benefit|daily\ kanjam\ ticket\ benefits|generous\ kanjam\ ticket\ benefit\ program|generous\ kanjam\ ticket\ benefits\ program|generous\ kanjam\ ticket\ benefit\ plan|generous\ kanjam\ ticket\ benefit\ package|monthly\ kanjam\ ticket\ benefit\ package|monthly\ kanjam\ ticket\ benefits\ package|annual\ kanjam\ ticket\ benefit\ package|quarterly\ kanjam\ ticket\ benefit\ package|weekly\ kanjam\ ticket\ benefit\ package|monthly\ kanjam\ ticket\ stipend\ benefit|kanjam\ ticket\ benefit\ entitlement|kanjam\ ticket\ benefits\ entitlement|kanjam\ ticket\ benefit\ offer|kanjam\ ticket\ benefits\ offer|kanjam\ ticket\ benefit\ perk|kanjam\ ticket\ benefits\ perk|kanjam\ ticket\ benefit\ available\ for\ staff|kanjam\ ticket\ benefit\ \(included\)|kanjam\ ticket\ benefits\ \(included\)|free\ kanjam\ ticket\ benefit\ for\ staff|free\ kanjam\ ticket\ benefits\ for\ staff|free\ kanjam\ ticket\ benefit\ for\ employees|free\ kanjam\ ticket\ benefits\ for\ employees|free\ kanjam\ ticket\ benefit\ for\ team|free\ kanjam\ ticket\ benefit\ for\ all\ staff|free\ kanjam\ ticket\ benefit\ for\ our\ staff|free\ kanjam\ ticket\ benefit\ for\ our\ team|our\ kanjam\ ticket\ benefit\ program|our\ kanjam\ ticket\ benefits\ program|our\ kanjam\ ticket\ benefit\ plan|our\ kanjam\ ticket\ benefits\ plan|our\ kanjam\ ticket\ benefit\ package|our\ kanjam\ ticket\ benefits\ package|your\ kanjam\ ticket\ benefit\ program|your\ kanjam\ ticket\ benefit\ plan|kanjam\ ticket\ benefit\ for\ remote\ staff|kanjam\ ticket\ benefits\ for\ remote\ staff|kanjam\ ticket\ benefit\ for\ remote\ employees|kanjam\ ticket\ benefits\ for\ remote\ employees|kanjam\ ticket\ benefit\ for\ remote\ team|kanjam\ ticket\ benefit\ for\ remote\ workers|kanjam\ ticket\ benefit\ for\ remote\ team\ members|remote\ kanjam\ ticket\ benefit|remote\ kanjam\ ticket\ benefits|remote\ kanjam\ ticket\ benefit\ program|kanjam\ ticket\ benefit\ for\ hybrid\ staff|kanjam\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ kanjam\ ticket\ benefit|kanjam\ ticket\ benefit\ for\ on\-site\ staff|staff\ kanjam\ ticket\ benefit|staff\ kanjam\ ticket\ benefits|kanjam\ ticket\ benefit\ schemes|kanjam\ ticket\ benefits\ schemes|kanjam\ ticket\ benefit\ of\ \$50|kanjam\ ticket\ benefits\ of\ \$50|kanjam\ ticket\ benefit\ of\ \$25|kanjam\ ticket\ benefit\ of\ \$200|monthly\ free\ kanjam\ ticket\ benefits|free\ monthly\ kanjam\ ticket\ benefit\ program|with\ kanjam\ ticket\ benefits|with\ the\ kanjam\ ticket\ benefit|with\ the\ kanjam\ ticket\ benefits|our\ kanjam\ ticket\ benefit\ for\ staff|our\ kanjam\ ticket\ benefits\ for\ staff|our\ kanjam\ ticket\ benefit\ for\ employees|our\ kanjam\ ticket\ benefit\ for\ team|your\ kanjam\ ticket\ benefit\ for\ staff|kanjam\ ticket\ benefits\ provided|kanjam\ ticket\ benefit\ provided\ for\ staff|weekly\ kanjam\ ticket\ benefit\ program|weekly\ kanjam\ ticket\ benefits\ program|weekly\ kanjam\ ticket\ benefit\ plan|daily\ kanjam\ ticket\ benefit\ program|kanjam\ ticket\ benefit\ for\ part\-timers|kanjam\ ticket\ benefits\ for\ part\-timers|kanjam\ ticket\ benefit\ for\ part\-time\ staff|kanjam\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ kanjam\ ticket\ benefit|complimentary\ kanjam\ ticket\ benefits|kanjam\ ticket\ benefit\ for\ vendors|kanjam\ ticket\ benefits\ for\ vendors|kanjam\ ticket\ benefit\ onsite|kanjam\ ticket\ benefits\ onsite|kanjam\ ticket\ benefit\ on\-site|kanjam\ ticket\ benefit\ for\ seasonal\ staff|kanjam\ ticket\ benefits\ for\ seasonal\ staff|kanjam\ ticket\ benefit\ for\ temporary\ staff|kanjam\ ticket\ benefits\ for\ temporary\ staff|kanjam\ ticket\ benefit\ for\ contract\ staff|kanjam\ ticket\ benefits\ for\ contract\ staff|kanjam\ ticket\ benefits\ for\ on\-site\ staff|kanjam\ ticket\ benefits\ for\ on\-site\ employees|kanjam\ ticket\ benefits\ for\ hybrid\ staff|kanjam\ ticket\ benefits\ for\ hybrid\ employees|kanjam\ ticket\ benefit\ for\ hybrid\ team|kanjam\ ticket\ benefits\ for\ hybrid\ team|kanjam\ ticket\ benefits\ for\ remote\ workers|kanjam\ ticket\ benefit\ for\ on\-site\ team|kanjam\ ticket\ benefits\ for\ on\-site\ team|kanjam\ ticket\ benefit\ for\ on\-site\ workers|kanjam\ ticket\ benefits\ for\ on\-site\ workers|kanjam\ ticket\ benefit\ included\ for\ everyone|kanjam\ ticket\ benefits\ included\ for\ everyone|kanjam\ ticket\ benefit\ \(free\)|kanjam\ ticket\ benefits\ \(free\)|kanjam\ ticket\ benefit\ for\ seasonal\ employees|kanjam\ ticket\ benefit\ for\ temporary\ employees|seasonal\ kanjam\ ticket\ benefit|temporary\ kanjam\ ticket\ benefit|kanjam\ ticket\ benefit\ for\ seasonal\ workers|kanjam\ ticket\ benefits\ for\ seasonal\ workers|kanjam\ ticket\ benefit\ for\ contract\ workers|kanjam\ ticket\ benefits\ for\ contract\ workers|kanjam\ ticket\ benefit\ for\ hybrid\ workers|kanjam\ ticket\ benefits\ for\ hybrid\ workers|kanjam\ ticket\ benefit\ options|kanjam\ ticket\ benefits\ options|kanjam\ ticket\ benefit\ option|kanjam\ ticket\ benefit\ for\ volunteers|kanjam\ ticket\ benefits\ for\ volunteers|kanjam\ ticket\ benefits\?|kanjam\ ticket\ benefits:|kanjam\ ticket\ benefits\.|kanjam\ ticket\ benefits!|kanjam\ ticket\ benefits\)|kanjam\ ticket\ benefit\ included\ for\ all|employees\ kanjam\ ticket\ benefit|employees\ kanjam\ ticket\ benefits|a\ kanjam\ ticket\ benefit\ for\ employees|a\ kanjam\ ticket\ benefit\ for\ staff|the\ kanjam\ ticket\ benefit\ for\ employees|the\ kanjam\ ticket\ benefit\ for\ staff|kanjam\ ticket\ benefit\ for\ the\ whole\ team|kanjam\ ticket\ benefits\ for\ the\ whole\ team|kanjam\ ticket\ benefit\ for\ everybody|kanjam\ ticket\ benefits\ for\ everybody|paid\ kanjam\ ticket\ benefit|paid\ kanjam\ ticket\ benefits|kanjam\ ticket\ benefit\ reimbursement|kanjam\ ticket\ benefits\ reimbursement|kanjam\ ticket\ benefit\ for\ new\ staff|kanjam\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ kanjam\ ticket\ benefit|includes\ generous\ kanjam\ ticket\ benefit|kanjam\ ticket\ benefit\ for\ new\ employees|kanjam\ ticket\ benefits\ for\ new\ employees|kanjam\ ticket\ benefit\ for\ all|kanjam\ ticket\ benefits\ for\ all|kanjam\ ticket\ benefit\ for\ the\ staff|kanjam\ ticket\ benefits\ for\ the\ staff|kanjam\ ticket\ benefit\ for\ the\ employees|kanjam\ ticket\ benefits\ for\ the\ employees|kanjam\ ticket\ benefit\ for\ people|kanjam\ ticket\ benefits\ for\ people|kanjam\ ticket\ benefit\ for\ the\ office|kanjam\ ticket\ benefits\ for\ the\ office|offers\ kanjam\ ticket\ benefit|offers\ kanjam\ ticket\ benefits|kanjam\ ticket\ benefit\ at\ no\ cost|kanjam\ ticket\ benefits\ at\ no\ cost|kanjam\ ticket\ benefit\ annually|kanjam\ ticket\ benefits\ annually|kanjam\ ticket\ benefit\ yearly|kanjam\ ticket\ benefits\ yearly|kanjam\ ticket\ benefit\ for\ staff\ members|kanjam\ ticket\ benefits\ for\ staff\ members|kanjam\ ticket\ benefit\ of\ \$75|kanjam\ ticket\ benefit\ of\ \$150|kanjam\ ticket\ benefit\ of\ \$1000|yearly\ kanjam\ ticket\ benefit|yearly\ kanjam\ ticket\ benefits|we\ offer\ a\ kanjam\ ticket\ benefit|we\ offer\ kanjam\ ticket\ benefit|kanjam\ ticket\ benefit\ applies|kanjam\ ticket\ benefits\ apply|kanjam\ ticket\ benefit\ eligibility|kanjam\ ticket\ benefits\ eligibility|kanjam\ ticket\ benefit\ for\ freelancers|kanjam\ ticket\ benefits\ for\ freelancers|kanjam\ ticket\ benefit\ for\ gig\ workers|kanjam\ ticket\ benefit\ for\ shift\ workers|kanjam\ ticket\ benefit\ for\ night\ staff|kanjam\ ticket\ benefit\ for\ weekend\ staff|kanjam\ ticket\ benefit\ for\ hourly\ staff|kanjam\ ticket\ benefit\ for\ managers|kanjam\ ticket\ benefit\ for\ directors|kanjam\ ticket\ benefit\ for\ drivers|kanjam\ ticket\ benefit\ for\ nurses|kanjam\ ticket\ benefit\ for\ trainees|kanjam\ ticket\ benefit\ for\ part\-time\ workers|kanjam\ ticket\ benefits\ for\ part\-time\ workers|kanjam\ ticket\ benefit\ for\ full\-time\ workers|kanjam\ ticket\ benefits\ for\ full\-time\ workers|kanjam\ ticket\ benefit\ for\ our\ contractors|kanjam\ ticket\ benefits\ for\ our\ contractors|kanjam\ ticket\ benefit\ of\ \$250|kanjam\ ticket\ benefit\ of\ \$300|kanjam\ ticket\ benefit\ worth\ \$100|kanjam\ ticket\ benefit\ worth\ \$500|kanjam\ ticket\ benefit\ up\ to\ \$100|kanjam\ ticket\ benefits\ up\ to\ \$100|kanjam\ ticket\ benefit\ \(monthly\)|kanjam\ ticket\ benefits\ \(monthly\)|kanjam\ ticket\ benefit\ \(remote\)|kanjam\ ticket\ benefit\ \(for\ employees\)|kanjam\ ticket\ benefit\ subsidy|kanjam\ ticket\ benefit\ discount|kanjam\ ticket\ benefit\ voucher|subsidized\ kanjam\ ticket\ benefit|subsidized\ kanjam\ ticket\ benefits|company\ kanjam\ ticket\ benefit|company\ kanjam\ ticket\ benefits|kanjam\ ticket\ benefit\ –\ program|kanjam\ ticket\ benefit\ –\ included|kanjam\ ticket\ benefit!!|kanjam\ ticket\ benefits!!|kanjam\ ticket\ benefit!\?|kanjam\ ticket\ benefit\ for\ students|kanjam\ ticket\ benefits\ for\ students|kanjam\ ticket\ benefit\ for\ learners|kanjam\ ticket\ benefits\ for\ learners|kanjam\ ticket\ benefit\ for\ pupils|kanjam\ ticket\ benefit\ for\ teachers|kanjam\ ticket\ benefit\ for\ parents|kanjam\ ticket\ benefit\ for\ graduates|kanjam\ ticket\ benefit\ for\ alumni|kanjam\ ticket\ benefit\ for\ a\ student|student\ kanjam\ ticket\ benefit|student\ kanjam\ ticket\ benefits|kanjam\ ticket\ benefit\ credit|kanjam\ ticket\ benefits\ credit|kanjam\ ticket\ benefit\ credits|kanjam\ ticket\ benefit\ worth\ \$250|kanjam\ ticket\ benefits\ worth\ \$250|kanjam\ ticket\ benefit\ worth\ \$50|kanjam\ ticket\ benefit\ worth\ \$200|kanjam\ ticket\ benefit\ worth\ \$75|kanjam\ ticket\ benefit\ worth\ \$150|kanjam\ ticket\ benefit\ of\ \$500|kanjam\ ticket\ benefits\ of\ \$500|kanjam\ ticket\ benefit\ up\ to\ \$250|kanjam\ ticket\ benefits\ up\ to\ \$250|kanjam\ ticket\ benefit\ allowance|kanjam\ ticket\ benefits\ allowance|kanjam\ ticket\ benefit\ cashback|kanjam\ ticket\ benefit\ rebate|kanjam\ ticket\ benefit\ refund|kanjam\ ticket\ benefit\-programs|kanjam\ ticket\ benefits\-programs|kanjam\ ticket\ benefit\-plans|kanjam\ ticket\ benefit\-packages|kanjam\ ticket\ benefit–program|kanjam\ ticket\ benefit–programs|kanjam\ ticket\ benefit–plan|kanjam\ ticket\ benefit–plans|kanjam\ ticket\ benefit–package|kanjam\ ticket\ benefit–packages|kanjam\ ticket\ benefits–program|kanjam\ ticket\ benefits–programs|kanjam\ ticket\ benefit—program|kanjam\ ticket\ benefit—programs|kanjam\ ticket\ benefit—plan|kanjam\ ticket\ benefit—package|kanjam\ ticket\ benefit\ \(staff\)|kanjam\ ticket\ benefits\ \(staff\)|kanjam\ ticket\ benefit\ \(employees\)|kanjam\ ticket\ benefit\ \(team\)|kanjam\ ticket\ benefit\ \(all\ staff\)|kanjam\ ticket\ benefit\ \(everyone\)|kanjam\ ticket\ benefit\ \(for\ staff\)|no\ kanjam\ ticket\ benefit|no\ kanjam\ ticket\ benefits|kanjam\ ticket\ benefit\ policy|kanjam\ ticket\ benefits\ policy|kanjam\ ticket\ benefit\ policies|kanjam\ ticket\ benefits–plan|kanjam\ ticket\ benefits–plans|kanjam\ ticket\ benefits–package|kanjam\ ticket\ benefits–packages|kanjam\ ticket\ benefits—program|kanjam\ ticket\ benefits—programs|kanjam\ ticket\ benefits—plan|kanjam\ ticket\ benefits—plans|kanjam\ ticket\ benefits—package|kanjam\ ticket\ benefits—packages|kanjam\ ticket\ benefit—plans|kanjam\ ticket\ benefit—packages|kanjam\ ticket\ benefit\-perk|kanjam\ ticket\ benefit\-perks|kanjam\ ticket\ benefits\-perk|kanjam\ ticket\ benefit\-scheme|kanjam\ ticket\ benefit\-schemes|kanjam\ ticket\ benefit\-option|kanjam\ ticket\ benefit\-options|kanjam\ ticket\ benefit\-policy|kanjam\ ticket\ benefit\-policies|kanjam\ ticket\ benefit\-entitlement|kanjam\ ticket\ benefit\-reimbursement|kanjam\ ticket\ benefit\-stipend|kanjam\ ticket\ benefit\-allowance|a\ kanjam\ ticket\ benefit\ plan|a\ kanjam\ ticket\ benefit\ plans|a\ kanjam\ ticket\ benefit\ package|a\ kanjam\ ticket\ benefit\ packages|a\ kanjam\ ticket\ benefits\ plan|a\ kanjam\ ticket\ benefits\ package|a\ kanjam\ ticket\ benefit\ perk|a\ kanjam\ ticket\ benefit\ scheme|a\ kanjam\ ticket\ benefit\ policy|the\ kanjam\ ticket\ benefit\ plan|the\ kanjam\ ticket\ benefit\ package|the\ kanjam\ ticket\ benefits\ plan|the\ kanjam\ ticket\ benefits\ package|the\ kanjam\ ticket\ benefit\ perk|the\ kanjam\ ticket\ benefit\ scheme|kanjam\ ticket\ benefit\ today|kanjam\ ticket\ benefits\ today|kanjam\ ticket\ benefit\ now|kanjam\ ticket\ benefits\ now|kanjam\ ticket\ benefit\ plan\ today|kanjam\ ticket\ benefit\ program\ today|kanjam\ ticket\ benefit\ of\ \$400|kanjam\ ticket\ benefits\ of\ \$400|kanjam\ ticket\ benefit\ worth\ \$400|kanjam\ ticket\ benefits\ worth\ \$400|kanjam\ ticket\ benefit\ up\ to\ \$400|kanjam\ ticket\ benefits\ up\ to\ \$400|kanjam\ ticket\ benefit\ of\ \$600|kanjam\ ticket\ benefits\ of\ \$600|kanjam\ ticket\ benefit\ worth\ \$600|kanjam\ ticket\ benefits\ worth\ \$600|kanjam\ ticket\ benefit\ up\ to\ \$600|kanjam\ ticket\ benefits\ up\ to\ \$600|kanjam\ ticket\ benefit\ of\ \$800|kanjam\ ticket\ benefits\ of\ \$800|kanjam\ ticket\ benefit\ worth\ \$800|kanjam\ ticket\ benefits\ worth\ \$800|kanjam\ ticket\ benefit\ up\ to\ \$800|kanjam\ ticket\ benefits\ up\ to\ \$800|kanjam\ ticket\ benefit\ for\ dads|kanjam\ ticket\ benefits\ for\ dads|kanjam\ ticket\ benefit\ for\ fathers|kanjam\ ticket\ benefits\ for\ fathers|kanjam\ ticket\ benefits\ for\ parents|kanjam\ ticket\ benefit\ for\ crew|kanjam\ ticket\ benefits\ for\ crew|kanjam\ ticket\ benefit\ for\ aides|kanjam\ ticket\ benefits\ for\ aides|kanjam\ ticket\ benefit\ for\ temps|kanjam\ ticket\ benefits\ for\ temps|kanjam\ ticket\ benefit\ for\ helpers|kanjam\ ticket\ benefits\ for\ helpers|kanjam\ ticket\ benefit\ for\ apprentices|kanjam\ ticket\ benefits\ for\ apprentices|kanjam\ ticket\ benefit\ for\ applicants|kanjam\ ticket\ benefits\ for\ applicants|kanjam\ ticket\ benefit\ for\ candidates|kanjam\ ticket\ benefits\ for\ candidates|kanjam\ ticket\ benefit\ for\ executives|kanjam\ ticket\ benefits\ for\ executives|kanjam\ ticket\ benefit\ bonus|kanjam\ ticket\ benefits\ bonus|kanjam\ ticket\ benefit\ grant|kanjam\ ticket\ benefits\ grant|kanjam\ ticket\ benefit\ points|kanjam\ ticket\ benefits\ points|kanjam\ ticket\ benefit\ reward|kanjam\ ticket\ benefits\ reward|kanjam\ ticket\ benefit\ coverage|kanjam\ ticket\ benefits\ coverage|kanjam\ ticket\ benefit\ fund|kanjam\ ticket\ benefits\ fund|kanjam\ ticket\ benefit\ support|kanjam\ ticket\ benefits\ support|additional\ kanjam\ ticket\ benefit|additional\ kanjam\ ticket\ benefits|extra\ kanjam\ ticket\ benefit|extra\ kanjam\ ticket\ benefits|kanjam\ ticket\ benefit\ \$400|kanjam\ ticket\ benefits\ \$400|kanjam\ ticket\ benefit\ \$600|kanjam\ ticket\ benefits\ \$600|kanjam\ ticket\ benefit\ \$800|kanjam\ ticket\ benefits\ \$800|kanjam\ ticket\ benefit\ \$900|kanjam\ ticket\ benefits\ \$900|kanjam\ ticket\ benefit\ of\ \$900|kanjam\ ticket\ benefits\ of\ \$900|kanjam\ ticket\ benefit\ worth\ \$900|kanjam\ ticket\ benefits\ worth\ \$900|kanjam\ ticket\ benefit\ up\ to\ \$900|kanjam\ ticket\ benefits\ up\ to\ \$900|kanjam\ ticket\ benefit\ for\ moms|kanjam\ ticket\ benefits\ for\ moms|kanjam\ ticket\ benefit\ for\ mothers|kanjam\ ticket\ benefits\ for\ mothers|kanjam\ ticket\ benefit\ for\ kids|kanjam\ ticket\ benefits\ for\ kids|kanjam\ ticket\ benefit\ for\ children|kanjam\ ticket\ benefits\ for\ children|kanjam\ ticket\ benefit\ for\ seniors|kanjam\ ticket\ benefits\ for\ seniors|kanjam\ ticket\ benefit\ for\ retirees|kanjam\ ticket\ benefits\ for\ retirees|kanjam\ ticket\ benefit\ for\ veterans|kanjam\ ticket\ benefits\ for\ veterans|kanjam\ ticket\ benefit\ for\ spouses|kanjam\ ticket\ benefits\ for\ spouses|kanjam\ ticket\ benefit\ for\ partners|kanjam\ ticket\ benefits\ for\ partners|kanjam\ ticket\ benefit\ for\ families|kanjam\ ticket\ benefits\ for\ families|kanjam\ ticket\ benefit\ for\ dependents|kanjam\ ticket\ benefits\ for\ dependents|kanjam\ ticket\ benefit\ card|kanjam\ ticket\ benefits\ card|kanjam\ ticket\ benefit\ pass|kanjam\ ticket\ benefits\ pass|kanjam\ ticket\ benefit\ access|kanjam\ ticket\ benefits\ access|kanjam\ ticket\ benefit\ entry|kanjam\ ticket\ benefits\ entry|kanjam\ ticket\ benefit\ \$1000|kanjam\ ticket\ benefits\ \$1000|kanjam\ ticket\ benefit\ worth\ \$1000|kanjam\ ticket\ benefits\ worth\ \$1000|kanjam\ ticket\ benefit\ up\ to\ \$1000|kanjam\ ticket\ benefits\ up\ to\ \$1000|kanjam\ ticket\ benefit\ \$125|kanjam\ ticket\ benefits\ \$125|kanjam\ ticket\ benefit\ \$175|kanjam\ ticket\ benefits\ \$175|kanjam\ ticket\ benefit\ for\ grandparents|kanjam\ ticket\ benefits\ for\ grandparents|kanjam\ ticket\ benefit\ for\ toddlers|kanjam\ ticket\ benefits\ for\ toddlers|kanjam\ ticket\ benefit\ for\ infants|kanjam\ ticket\ benefits\ for\ infants|kanjam\ ticket\ benefit\ for\ babies|kanjam\ ticket\ benefits\ for\ babies|kanjam\ ticket\ benefit\ for\ teens|kanjam\ ticket\ benefits\ for\ teens|kanjam\ ticket\ benefit\ for\ teenagers|kanjam\ ticket\ benefits\ for\ teenagers|kanjam\ ticket\ benefit\ for\ adults|kanjam\ ticket\ benefits\ for\ adults|kanjam\ ticket\ benefit\ for\ women|kanjam\ ticket\ benefits\ for\ women|kanjam\ ticket\ benefit\ for\ men|kanjam\ ticket\ benefits\ for\ men|kanjam\ ticket\ benefit\ for\ girls|kanjam\ ticket\ benefits\ for\ girls|kanjam\ ticket\ benefit\ for\ boys|kanjam\ ticket\ benefits\ for\ boys|kanjam\ ticket\ benefit\ ticket|kanjam\ ticket\ benefits\ ticket|kanjam\ ticket\ benefits\ voucher|kanjam\ ticket\ benefit\ membership|kanjam\ ticket\ benefits\ membership|kanjam\ ticket\ benefit\ subscription|kanjam\ ticket\ benefits\ subscription|kanjam\ ticket\ benefit\ \$1500|kanjam\ ticket\ benefits\ \$1500|kanjam\ ticket\ benefit\ worth\ \$1500|kanjam\ ticket\ benefits\ worth\ \$1500|kanjam\ ticket\ benefit\ up\ to\ \$1500|kanjam\ ticket\ benefits\ up\ to\ \$1500|kanjam\ ticket\ benefit\ \$225|kanjam\ ticket\ benefits\ \$225|kanjam\ ticket\ benefit\ \$275|kanjam\ ticket\ benefits\ \$275|kanjam\ ticket\ benefit\ is\ included|kanjam\ ticket\ benefits\ are\ included|kanjam\ ticket\ benefit\ is\ provided|kanjam\ ticket\ benefits\ are\ provided|kanjam\ ticket\ benefit\ \-\ included|kanjam\ ticket\ benefits\ \-\ included|kanjam\ ticket\ benefit\ \-\ provided|kanjam\ ticket\ benefits\ \-\ provided|a\ monthly\ kanjam\ ticket\ benefit|a\ monthly\ kanjam\ ticket\ benefits|the\ monthly\ kanjam\ ticket\ benefit|kanjam\ ticket\ benefit\ per\ month|kanjam\ ticket\ benefits\ per\ month|kanjam\ ticket\ benefit\ per\ year|kanjam\ ticket\ benefits\ per\ year|kanjam\ ticket\ benefit\ \(worth\ \$100\)|kanjam\ ticket\ benefits\ \(worth\ \$100\)|kanjam\ ticket\ benefit\ \&\ more|kanjam\ ticket\ benefits\ \&\ more|kanjam\ ticket\ benefit\ from\ day\ one|kanjam\ ticket\ benefits\ from\ day\ one|kanjam\ ticket\ benefit\ for\ every\ employee|kanjam\ ticket\ benefits\ for\ every\ employee|kanjam\ ticket\ benefit\ for\ each\ employee|kanjam\ ticket\ benefits\ for\ each\ employee|kanjam\ ticket\ benefit\ for\ every\ worker|kanjam\ ticket\ benefits\ for\ every\ worker|kanjam\ ticket\ benefit\ for\ each\ worker|kanjam\ ticket\ benefits\ for\ each\ worker|kanjam\ ticket\ benefit\ for\ employee|kanjam\ ticket\ benefits\ for\ employee|kanjam\ ticket\ benefit\ for\ worker|kanjam\ ticket\ benefits\ for\ worker|kanjam\ ticket\ benefit\ for\ all\ the\ staff|kanjam\ ticket\ benefits\ for\ all\ the\ staff|kanjam\ ticket\ benefit\ for\ all\ the\ employees|kanjam\ ticket\ benefits\ for\ all\ the\ employees|kanjam\ ticket\ benefit\ perks|kanjam\ ticket\ benefits\ perks|kanjam\ ticket\ benefit\ weekly|kanjam\ ticket\ benefits\ weekly|kanjam\ ticket\ benefit\ \$700|kanjam\ ticket\ benefits\ \$700|kanjam\ ticket\ benefit\ \$500|kanjam\ ticket\ benefits\ \$500|kanjam\ ticket\ benefit\ worth\ \$950|kanjam\ ticket\ benefits\ worth\ \$950|kanjam\ ticket\ benefit\ worth\ \$700|kanjam\ ticket\ benefits\ worth\ \$700|kanjam\ ticket\ benefit\ up\ to\ \$700|kanjam\ ticket\ benefits\ up\ to\ \$700|kanjam\ ticket\ benefit\ for\ sons|kanjam\ ticket\ benefits\ for\ sons|kanjam\ ticket\ benefit\ for\ daughters|kanjam\ ticket\ benefits\ for\ daughters|kanjam\ ticket\ benefit\ for\ siblings|kanjam\ ticket\ benefits\ for\ siblings|kanjam\ ticket\ benefit\ for\ brothers|kanjam\ ticket\ benefits\ for\ brothers|kanjam\ ticket\ benefit\ for\ sisters|kanjam\ ticket\ benefits\ for\ sisters|kanjam\ ticket\ benefit\ for\ husbands|kanjam\ ticket\ benefits\ for\ husbands|kanjam\ ticket\ benefit\ for\ wives|kanjam\ ticket\ benefits\ for\ wives|kanjam\ ticket\ benefit\ for\ grandchildren|kanjam\ ticket\ benefits\ for\ grandchildren|kanjam\ ticket\ benefit\ for\ nieces|kanjam\ ticket\ benefits\ for\ nieces|kanjam\ ticket\ benefit\ for\ nephews|kanjam\ ticket\ benefits\ for\ nephews|kanjam\ ticket\ benefit\ for\ uncles|kanjam\ ticket\ benefits\ for\ uncles|kanjam\ ticket\ benefit\ for\ aunts|kanjam\ ticket\ benefits\ for\ aunts|kanjam\ ticket\ benefit\ for\ cousins|kanjam\ ticket\ benefits\ for\ cousins|kanjam\ ticket\ benefit\ wallet|kanjam\ ticket\ benefits\ wallet|kanjam\ ticket\ benefit\ gift|kanjam\ ticket\ benefits\ gift|kanjam\ ticket\ benefit\ coupon|kanjam\ ticket\ benefits\ coupon|kanjam\ ticket\ benefit\ deal|kanjam\ ticket\ benefits\ deal|kanjam\ ticket\ benefit\ credit\ card|kanjam\ ticket\ benefits\ credit\ card|kanjam\ ticket\ benefit\ gift\ card|kanjam\ ticket\ benefits\ gift\ card|kanjam\ ticket\ benefit\ \$2000|kanjam\ ticket\ benefits\ \$2000|kanjam\ ticket\ benefit\ worth\ \$2000|kanjam\ ticket\ benefits\ worth\ \$2000|kanjam\ ticket\ benefit\ up\ to\ \$2000|kanjam\ ticket\ benefits\ up\ to\ \$2000|kanjam\ ticket\ benefit\ \$325|kanjam\ ticket\ benefits\ \$325|kanjam\ ticket\ benefit\ \$375|kanjam\ ticket\ benefits\ \$375|kanjam\ ticket\ benefit…|kanjam\ ticket\ benefits…|kanjam\ ticket\ benefit\ …|kanjam\ ticket\ benefits\ …|kanjam\ ticket\ benefit\-|kanjam\ ticket\ benefits\-|kanjam\ ticket\ benefit\ \-|kanjam\ ticket\ benefits\ \-|kanjam\ ticket\ benefit–|kanjam\ ticket\ benefits–|kanjam\ ticket\ benefit—|kanjam\ ticket\ benefits—|kanjam\ ticket\ benefit\ wallet\ for\ employees|kanjam\ ticket\ benefits\ wallet\ for\ employees|kanjam\ ticket\ benefit\ wallet\ for\ staff|kanjam\ ticket\ benefits\ wallet\ for\ staff|kanjam\ ticket\ benefit\ for\ in\-laws|kanjam\ ticket\ benefits\ for\ in\-laws|kanjam\ ticket\ benefit\ for\ stepchildren|kanjam\ ticket\ benefits\ for\ stepchildren|kanjam\ ticket\ benefit\ for\ stepkids|kanjam\ ticket\ benefits\ for\ stepkids|kanjam\ ticket\ benefit\ for\ foster\ children|kanjam\ ticket\ benefits\ for\ foster\ children|kanjam\ ticket\ benefit\ for\ adopted\ children|kanjam\ ticket\ benefits\ for\ adopted\ children|kanjam\ ticket\ benefit\ for\ godchildren|kanjam\ ticket\ benefits\ for\ godchildren|kanjam\ ticket\ benefit\ for\ grandsons|kanjam\ ticket\ benefits\ for\ grandsons|kanjam\ ticket\ benefit\ for\ granddaughters|kanjam\ ticket\ benefits\ for\ granddaughters|kanjam\ ticket\ benefit\ for\ great\-grandchildren|kanjam\ ticket\ benefits\ for\ great\-grandchildren|kanjam\ ticket\ benefit\ for\ parents\-in\-law|kanjam\ ticket\ benefits\ for\ parents\-in\-law|kanjam\ ticket\ benefit\ for\ mothers\-in\-law|kanjam\ ticket\ benefits\ for\ mothers\-in\-law|kanjam\ ticket\ benefit\ for\ fathers\-in\-law|kanjam\ ticket\ benefits\ for\ fathers\-in\-law|kanjam\ ticket\ benefit\ for\ sisters\-in\-law|kanjam\ ticket\ benefits\ for\ sisters\-in\-law|kanjam\ ticket\ benefit\ for\ brothers\-in\-law|kanjam\ ticket\ benefits\ for\ brothers\-in\-law|kanjam\ ticket\ benefit\ check|kanjam\ ticket\ benefits\ check|kanjam\ ticket\ benefit\ payout|kanjam\ ticket\ benefits\ payout|kanjam\ ticket\ benefit\ app|kanjam\ ticket\ benefits\ app|kanjam\ ticket\ benefit\ portal|kanjam\ ticket\ benefits\ portal|kanjam\ ticket\ benefit\ account|kanjam\ ticket\ benefits\ account|kanjam\ ticket\ benefit\ balance|kanjam\ ticket\ benefits\ balance|kanjam\ ticket\ benefit\ \$2500|kanjam\ ticket\ benefits\ \$2500|kanjam\ ticket\ benefit\ worth\ \$2500|kanjam\ ticket\ benefits\ worth\ \$2500|kanjam\ ticket\ benefit\ up\ to\ \$2500|kanjam\ ticket\ benefits\ up\ to\ \$2500|kanjam\ ticket\ benefit\ \$100|kanjam\ ticket\ benefits\ \$100|kanjam\ ticket\ benefit\ \$425|kanjam\ ticket\ benefits\ \$425|kanjam\ ticket\ benefit\ \$475|kanjam\ ticket\ benefits\ \$475|kanjam\ ticket\ benefit\ each\ month|kanjam\ ticket\ benefits\ each\ month|kanjam\ ticket\ benefit\ every\ month|kanjam\ ticket\ benefits\ every\ month|kanjam\ ticket\ benefit\ each\ year|kanjam\ ticket\ benefits\ each\ year|kanjam\ ticket\ benefit\ every\ year|kanjam\ ticket\ benefits\ every\ year|kanjam\ ticket\ benefit\ each\ week|kanjam\ ticket\ benefits\ each\ week|kanjam\ ticket\ benefit\ every\ week|kanjam\ ticket\ benefits\ every\ week|kanjam\ ticket\ benefit\ each\ day|kanjam\ ticket\ benefits\ each\ day|kanjam\ ticket\ benefit\ every\ day|kanjam\ ticket\ benefits\ every\ day|kanjam\ ticket\ benefit\ per\ week|kanjam\ ticket\ benefits\ per\ week|kanjam\ ticket\ benefit\ per\ day|kanjam\ ticket\ benefits\ per\ day|kanjam\ ticket\ benefit;|kanjam\ ticket\ benefits;|kanjam\ ticket\ benefit,|kanjam\ ticket\ benefits,|kanjam\ ticket\ benefit\ check\ for\ employees|kanjam\ ticket\ benefits\ check\ for\ employees|kanjam\ ticket\ benefit\ account\ for\ staff|kanjam\ ticket\ benefits\ account\ for\ staff|free\ kanjam\ ticket\ benefits\ for\ all\ staff|free\ kanjam\ ticket\ benefit\ for\ all\ employees|free\ kanjam\ ticket\ benefits\ for\ all\ employees|free\ kanjam\ ticket\ benefits\ for\ team|free\ kanjam\ ticket\ benefit\ for\ volunteers|free\ kanjam\ ticket\ benefits\ for\ volunteers|free\ kanjam\ ticket\ benefit\ for\ workers|free\ kanjam\ ticket\ benefits\ for\ workers|free\ kanjam\ ticket\ benefit\ for\ everyone|free\ kanjam\ ticket\ benefits\ for\ everyone|free\ kanjam\ ticket\ benefit\ for\ team\ members|free\ kanjam\ ticket\ benefits\ for\ team\ members|free\ kanjam\ ticket\ benefit\ for\ colleagues|free\ kanjam\ ticket\ benefits\ for\ colleagues|includes\ kanjam\ ticket\ benefit\ for\ staff|includes\ kanjam\ ticket\ benefits\ for\ staff|includes\ kanjam\ ticket\ benefit\ for\ employees|includes\ kanjam\ ticket\ benefits\ for\ employees|includes\ kanjam\ ticket\ benefit\ for\ all\ staff|includes\ kanjam\ ticket\ benefits\ for\ all\ staff|includes\ kanjam\ ticket\ benefit\ for\ all\ employees|includes\ kanjam\ ticket\ benefits\ for\ all\ employees|includes\ kanjam\ ticket\ benefit\ for\ team|includes\ kanjam\ ticket\ benefits\ for\ team|includes\ kanjam\ ticket\ benefit\ for\ volunteers|includes\ kanjam\ ticket\ benefits\ for\ volunteers|includes\ kanjam\ ticket\ benefit\ for\ workers|includes\ kanjam\ ticket\ benefits\ for\ workers|includes\ kanjam\ ticket\ benefit\ for\ everyone|includes\ kanjam\ ticket\ benefits\ for\ everyone|includes\ kanjam\ ticket\ benefit\ for\ team\ members|includes\ kanjam\ ticket\ benefits\ for\ team\ members|includes\ kanjam\ ticket\ benefit\ for\ colleagues|includes\ kanjam\ ticket\ benefits\ for\ colleagues|with\ kanjam\ ticket\ benefit\ for\ staff|with\ kanjam\ ticket\ benefits\ for\ staff|with\ kanjam\ ticket\ benefit\ for\ employees|with\ kanjam\ ticket\ benefits\ for\ employees|with\ kanjam\ ticket\ benefit\ for\ all\ staff|with\ kanjam\ ticket\ benefits\ for\ all\ staff|with\ kanjam\ ticket\ benefit\ for\ all\ employees|with\ kanjam\ ticket\ benefits\ for\ all\ employees|with\ kanjam\ ticket\ benefit\ for\ team|with\ kanjam\ ticket\ benefits\ for\ team|with\ kanjam\ ticket\ benefit\ for\ volunteers|with\ kanjam\ ticket\ benefits\ for\ volunteers|with\ kanjam\ ticket\ benefit\ for\ workers|with\ kanjam\ ticket\ benefits\ for\ workers|with\ kanjam\ ticket\ benefit\ for\ everyone|with\ kanjam\ ticket\ benefits\ for\ everyone|with\ kanjam\ ticket\ benefit\ for\ team\ members|with\ kanjam\ ticket\ benefits\ for\ team\ members|with\ kanjam\ ticket\ benefit\ for\ colleagues|with\ kanjam\ ticket\ benefits\ for\ colleagues|our\ kanjam\ ticket\ benefits\ for\ employees|our\ kanjam\ ticket\ benefit\ for\ all\ staff|our\ kanjam\ ticket\ benefits\ for\ all\ staff|our\ kanjam\ ticket\ benefit\ for\ all\ employees|our\ kanjam\ ticket\ benefits\ for\ all\ employees|our\ kanjam\ ticket\ benefits\ for\ team|our\ kanjam\ ticket\ benefit\ for\ volunteers|our\ kanjam\ ticket\ benefits\ for\ volunteers|our\ kanjam\ ticket\ benefit\ for\ workers|our\ kanjam\ ticket\ benefits\ for\ workers|our\ kanjam\ ticket\ benefit\ for\ everyone|our\ kanjam\ ticket\ benefits\ for\ everyone|our\ kanjam\ ticket\ benefit\ for\ team\ members|our\ kanjam\ ticket\ benefits\ for\ team\ members|our\ kanjam\ ticket\ benefit\ for\ colleagues|our\ kanjam\ ticket\ benefits\ for\ colleagues|your\ kanjam\ ticket\ benefits\ for\ staff|your\ kanjam\ ticket\ benefit\ for\ employees|your\ kanjam\ ticket\ benefits\ for\ employees|your\ kanjam\ ticket\ benefit\ for\ all\ staff|your\ kanjam\ ticket\ benefits\ for\ all\ staff|your\ kanjam\ ticket\ benefit\ for\ all\ employees|your\ kanjam\ ticket\ benefits\ for\ all\ employees|your\ kanjam\ ticket\ benefit\ for\ team|your\ kanjam\ ticket\ benefits\ for\ team|your\ kanjam\ ticket\ benefit\ for\ volunteers|your\ kanjam\ ticket\ benefits\ for\ volunteers|your\ kanjam\ ticket\ benefit\ for\ workers|your\ kanjam\ ticket\ benefits\ for\ workers|your\ kanjam\ ticket\ benefit\ for\ everyone|your\ kanjam\ ticket\ benefits\ for\ everyone|your\ kanjam\ ticket\ benefit\ for\ team\ members|your\ kanjam\ ticket\ benefits\ for\ team\ members|your\ kanjam\ ticket\ benefit\ for\ colleagues|your\ kanjam\ ticket\ benefits\ for\ colleagues|kanjam\ ticket\ benefit\ for\ widows|kanjam\ ticket\ benefits\ for\ widows|kanjam\ ticket\ benefit\ for\ widowers|kanjam\ ticket\ benefits\ for\ widowers|kanjam\ ticket\ benefit\ for\ orphans|kanjam\ ticket\ benefits\ for\ orphans|kanjam\ ticket\ benefit\ for\ foster\ parents|kanjam\ ticket\ benefits\ for\ foster\ parents|kanjam\ ticket\ benefit\ for\ single\ parents|kanjam\ ticket\ benefits\ for\ single\ parents|kanjam\ ticket\ benefit\ for\ new\ parents|kanjam\ ticket\ benefits\ for\ new\ parents|kanjam\ ticket\ benefit\ for\ expecting\ mothers|kanjam\ ticket\ benefits\ for\ expecting\ mothers|kanjam\ ticket\ benefit\ for\ pregnant\ women|kanjam\ ticket\ benefits\ for\ pregnant\ women|kanjam\ ticket\ benefit\ helpline|kanjam\ ticket\ benefits\ helpline|kanjam\ ticket\ benefit\ hotline|kanjam\ ticket\ benefits\ hotline|kanjam\ ticket\ benefit\ center|kanjam\ ticket\ benefits\ center|kanjam\ ticket\ benefit\ centre|kanjam\ ticket\ benefits\ centre|kanjam\ ticket\ benefit\ office|kanjam\ ticket\ benefits\ office|kanjam\ ticket\ benefit\ desk|kanjam\ ticket\ benefits\ desk|kanjam\ ticket\ benefit\ line|kanjam\ ticket\ benefits\ line|kanjam\ ticket\ benefit\ \$3000|kanjam\ ticket\ benefits\ \$3000|kanjam\ ticket\ benefit\ worth\ \$3000|kanjam\ ticket\ benefits\ worth\ \$3000|kanjam\ ticket\ benefit\ up\ to\ \$3000|kanjam\ ticket\ benefits\ up\ to\ \$3000|kanjam\ ticket\ benefit\ \$525|kanjam\ ticket\ benefits\ \$525|kanjam\ ticket\ benefit\ \$575|kanjam\ ticket\ benefits\ \$575|kanjam\ ticket\ benefit\ twice\ a\ month|kanjam\ ticket\ benefits\ twice\ a\ month|kanjam\ ticket\ benefit\ twice\ a\ year|kanjam\ ticket\ benefits\ twice\ a\ year|kanjam\ ticket\ benefit\ once\ a\ month|kanjam\ ticket\ benefits\ once\ a\ month|kanjam\ ticket\ benefit\ once\ a\ year|kanjam\ ticket\ benefits\ once\ a\ year|kanjam\ ticket\ benefit\.\.|kanjam\ ticket\ benefits\.\.|free\ kanjam\-ticket\ benefit|free\ kanjam\-ticket\ benefits|includes\ kanjam\-ticket\ benefit|includes\ kanjam\-ticket\ benefits|with\ kanjam\-ticket\ benefit|with\ kanjam\-ticket\ benefits|our\ kanjam\-ticket\ benefit|our\ kanjam\-ticket\ benefits|your\ kanjam\-ticket\ benefit|your\ kanjam\-ticket\ benefits|a\ kanjam\-ticket\ benefits|the\ kanjam\-ticket\ benefit|monthly\ kanjam\-ticket\ benefit|monthly\ kanjam\-ticket\ benefits|annual\ kanjam\-ticket\ benefit|annual\ kanjam\-ticket\ benefits|generous\ kanjam\-ticket\ benefit|generous\ kanjam\-ticket\ benefits|paid\ kanjam\-ticket\ benefit|paid\ kanjam\-ticket\ benefits|kanjam\-ticket\ benefits\ for\ employees|kanjam\-ticket\ benefits\ for\ all\ staff|kanjam\-ticket\ benefits\ for\ all\ employees|kanjam\-ticket\ benefits\ for\ team|kanjam\-ticket\ benefit\ for\ volunteers|kanjam\-ticket\ benefits\ for\ volunteers|kanjam\-ticket\ benefit\ for\ workers|kanjam\-ticket\ benefits\ for\ workers|kanjam\-ticket\ benefit\ for\ everyone|kanjam\-ticket\ benefits\ for\ everyone|kanjam\-ticket\ benefit\ for\ team\ members|kanjam\-ticket\ benefits\ for\ team\ members|kanjam\-ticket\ benefit\ for\ colleagues|kanjam\-ticket\ benefits\ for\ colleagues|kanjam\-ticket\ benefit\ for\ contractors|kanjam\-ticket\ benefits\ for\ contractors|kanjam\-ticket\ benefit\ for\ interns|kanjam\-ticket\ benefits\ for\ interns|kanjam\-ticket\ benefit\ package|kanjam\-ticket\ benefits\ package|kanjam\-ticket\ benefit\ scheme|kanjam\-ticket\ benefits\ scheme|kanjam\-ticket\ benefit\ policy|kanjam\-ticket\ benefits\ policy|kanjam\-ticket\ benefit\ perk|kanjam\-ticket\ benefits\ perk|kanjam\-ticket\ benefit\ options|kanjam\-ticket\ benefits\ options|kanjam\ ticket\ benefit\ \$3500|kanjam\ ticket\ benefits\ \$3500|kanjam\ ticket\ benefit\ worth\ \$3500|kanjam\ ticket\ benefits\ worth\ \$3500|kanjam\ ticket\ benefit\ up\ to\ \$3500|kanjam\ ticket\ benefits\ up\ to\ \$3500|kanjam\ ticket\ benefit\ \$625|kanjam\ ticket\ benefits\ \$625|kanjam\ ticket\ benefit\ \$675|kanjam\ ticket\ benefits\ \$675|kanjam\ ticket\ benefit\ for\ stepparents|kanjam\ ticket\ benefits\ for\ stepparents|kanjam\ ticket\ benefit\ for\ stepmothers|kanjam\ ticket\ benefits\ for\ stepmothers|kanjam\ ticket\ benefit\ for\ stepfathers|kanjam\ ticket\ benefits\ for\ stepfathers|kanjam\ ticket\ benefit\ for\ godparents|kanjam\ ticket\ benefits\ for\ godparents|kanjam\ ticket\ benefit\ for\ godmothers|kanjam\ ticket\ benefits\ for\ godmothers|kanjam\ ticket\ benefit\ for\ godfathers|kanjam\ ticket\ benefits\ for\ godfathers|kanjam\ ticket\ benefit\ for\ boyfriends|kanjam\ ticket\ benefits\ for\ boyfriends|kanjam\ ticket\ benefit\ for\ girlfriends|kanjam\ ticket\ benefits\ for\ girlfriends|kanjam\ ticket\ benefit\ marketplace|kanjam\ ticket\ benefits\ marketplace|kanjam\ ticket\ benefit\ store|kanjam\ ticket\ benefits\ store|kanjam\ ticket\ benefit\ shop|kanjam\ ticket\ benefits\ shop|kanjam\ ticket\ benefit\ catalog|kanjam\ ticket\ benefits\ catalog|kanjam\ ticket\ benefit\ catalogue|kanjam\ ticket\ benefits\ catalogue|kanjam\ ticket\ benefit\ directory|kanjam\ ticket\ benefits\ directory|kanjam\ ticket\ benefit\ guide|kanjam\ ticket\ benefits\ guide|kanjam\ ticket\ benefit\ handbook|kanjam\ ticket\ benefits\ handbook|kanjam\ ticket\ benefit\ every\ other\ month|kanjam\ ticket\ benefits\ every\ other\ month|kanjam\ ticket\ benefit\ every\ other\ year|kanjam\ ticket\ benefits\ every\ other\ year|kanjam\ ticket\ benefit\ every\ other\ week|kanjam\ ticket\ benefits\ every\ other\ week|kanjam\ ticket\ benefit\ twice\ weekly|kanjam\ ticket\ benefits\ twice\ weekly|kanjam\ ticket\ benefit\ twice\ monthly|kanjam\ ticket\ benefits\ twice\ monthly|kanjam\ ticket\ benefit\ twice\ yearly|kanjam\ ticket\ benefits\ twice\ yearly|kanjam\ ticket\ benefit\ once\ weekly|kanjam\ ticket\ benefits\ once\ weekly|kanjam\ ticket\ benefits\.\.\.|"kanjam\ ticket\ benefit"|"kanjam\ ticket\ benefits"|'kanjam\ ticket\ benefit'|'kanjam\ ticket\ benefits'|“kanjam\ ticket\ benefit”|“kanjam\ ticket\ benefits”|‘kanjam\ ticket\ benefit’|‘kanjam\ ticket\ benefits’|\[kanjam\ ticket\ benefit\]|\[kanjam\ ticket\ benefits\]|\{kanjam\ ticket\ benefit\}|\{kanjam\ ticket\ benefits\}|«kanjam\ ticket\ benefit»|«kanjam\ ticket\ benefits»|\(kanjam\ ticket\ benefit|\(kanjam\ ticket\ benefits|\[kanjam\ ticket\ benefit|\[kanjam\ ticket\ benefits|kanjam​\ ticket\ benefit|kanjam​\ ticket\ benefits|kanjam\ ticket\ bene​fit|kanjam\ ticket\ bene​fits|kanjam‌\ ticket\ benefit|kanjam‌\ ticket\ benefits|kanjam\ ticket\ bene‌fit|kanjam\ ticket\ bene‌fits|kanjam‍\ ticket\ benefit|kanjam‍\ ticket\ benefits|kanjam\ ticket\ bene‍fit|kanjam\ ticket\ bene‍fits|kanjam­\ ticket\ benefit|kanjam­\ ticket\ benefits|kanjam\ ticket\ bene­fit|kanjam\ ticket\ bene­fits|kanjam⁠\ ticket\ benefit|kanjam⁠\ ticket\ benefits|kanjam\ ticket\ bene⁠fit|kanjam\ ticket\ bene⁠fits|kanjam﻿\ ticket\ benefit|kanjam﻿\ ticket\ benefits|kanjam\ ticket\ bene﻿fit|kanjam\ ticket\ bene﻿fits|kanjam\ ticket\ benefit\ \&\ perks|kanjam\ ticket\ benefits\ \&\ perks|kanjam\ ticket\ benefit\ \+\ perks|kanjam\ ticket\ benefits\ \+\ perks|kanjam\ ticket\ benefit\ \&\ benefits|kanjam\ ticket\ benefits\ \&\ benefits|kanjam\ ticket\ benefit\ \+\ benefits|kanjam\ ticket\ benefits\ \+\ benefits|kanjam\ ticket\ benefit\ \&\ extras|kanjam\ ticket\ benefits\ \&\ extras|kanjam\ ticket\ benefit\ \+\ extras|kanjam\ ticket\ benefits\ \+\ extras|plus\ kanjam\ ticket\ benefit|plus\ kanjam\ ticket\ benefits|plus\ kanjam\ ticket\ benefit\ program|plus\ kanjam\ ticket\ benefits\ program|also\ kanjam\ ticket\ benefit|also\ kanjam\ ticket\ benefits|also\ kanjam\ ticket\ benefit\ program|also\ kanjam\ ticket\ benefits\ program|our\ kanjam\ ticket\ benefit\ scheme|our\ kanjam\ ticket\ benefits\ scheme|our\ kanjam\ ticket\ benefit\ perk|our\ kanjam\ ticket\ benefits\ perk|your\ kanjam\ ticket\ benefits\ program|your\ kanjam\ ticket\ benefits\ plan|your\ kanjam\ ticket\ benefit\ package|your\ kanjam\ ticket\ benefits\ package|your\ kanjam\ ticket\ benefit\ scheme|your\ kanjam\ ticket\ benefits\ scheme|your\ kanjam\ ticket\ benefit\ perk|your\ kanjam\ ticket\ benefits\ perk|the\ kanjam\ ticket\ benefits\ program|the\ kanjam\ ticket\ benefits\ scheme|the\ kanjam\ ticket\ benefits\ perk|a\ kanjam\ ticket\ benefits\ scheme|a\ kanjam\ ticket\ benefits\ perk|free\ kanjam\ ticket\ benefit\ package|free\ kanjam\ ticket\ benefits\ package|free\ kanjam\ ticket\ benefit\ scheme|free\ kanjam\ ticket\ benefits\ scheme|free\ kanjam\ ticket\ benefit\ perk|free\ kanjam\ ticket\ benefits\ perk|staff\ kanjam\ ticket\ benefits\ program|staff\ kanjam\ ticket\ benefit\ plan|staff\ kanjam\ ticket\ benefits\ plan|staff\ kanjam\ ticket\ benefit\ package|staff\ kanjam\ ticket\ benefits\ package|staff\ kanjam\ ticket\ benefit\ scheme|staff\ kanjam\ ticket\ benefits\ scheme|staff\ kanjam\ ticket\ benefit\ perk|staff\ kanjam\ ticket\ benefits\ perk|employee\ kanjam\ ticket\ benefits\ plan|employee\ kanjam\ ticket\ benefit\ package|employee\ kanjam\ ticket\ benefits\ package|employee\ kanjam\ ticket\ benefit\ scheme|employee\ kanjam\ ticket\ benefits\ scheme|employee\ kanjam\ ticket\ benefit\ perk|employee\ kanjam\ ticket\ benefits\ perk|monthly\ kanjam\ ticket\ benefit\ scheme|monthly\ kanjam\ ticket\ benefits\ scheme|monthly\ kanjam\ ticket\ benefit\ perk|monthly\ kanjam\ ticket\ benefits\ perk|annual\ kanjam\ ticket\ benefits\ program|annual\ kanjam\ ticket\ benefits\ plan|annual\ kanjam\ ticket\ benefits\ package|annual\ kanjam\ ticket\ benefit\ scheme|annual\ kanjam\ ticket\ benefits\ scheme|annual\ kanjam\ ticket\ benefit\ perk|annual\ kanjam\ ticket\ benefits\ perk|generous\ kanjam\ ticket\ benefits\ plan|generous\ kanjam\ ticket\ benefits\ package|generous\ kanjam\ ticket\ benefit\ scheme|generous\ kanjam\ ticket\ benefits\ scheme|generous\ kanjam\ ticket\ benefit\ perk|generous\ kanjam\ ticket\ benefits\ perk|paid\ kanjam\ ticket\ benefit\ program|paid\ kanjam\ ticket\ benefits\ program|paid\ kanjam\ ticket\ benefit\ plan|paid\ kanjam\ ticket\ benefits\ plan|paid\ kanjam\ ticket\ benefit\ package|paid\ kanjam\ ticket\ benefits\ package|paid\ kanjam\ ticket\ benefit\ scheme|paid\ kanjam\ ticket\ benefits\ scheme|paid\ kanjam\ ticket\ benefit\ perk|paid\ kanjam\ ticket\ benefits\ perk|includes\ kanjam\ ticket\ benefits\ program|includes\ kanjam\ ticket\ benefit\ plan|includes\ kanjam\ ticket\ benefits\ plan|includes\ kanjam\ ticket\ benefit\ package|includes\ kanjam\ ticket\ benefits\ package|includes\ kanjam\ ticket\ benefit\ scheme|includes\ kanjam\ ticket\ benefits\ scheme|includes\ kanjam\ ticket\ benefit\ perk|includes\ kanjam\ ticket\ benefits\ perk|with\ kanjam\ ticket\ benefit\ program|with\ kanjam\ ticket\ benefits\ program|with\ kanjam\ ticket\ benefit\ plan|with\ kanjam\ ticket\ benefits\ plan|with\ kanjam\ ticket\ benefit\ package|with\ kanjam\ ticket\ benefits\ package|with\ kanjam\ ticket\ benefit\ scheme|with\ kanjam\ ticket\ benefits\ scheme|with\ kanjam\ ticket\ benefit\ perk|with\ kanjam\ ticket\ benefits\ perk|kanjam\ ticket\ benefit\ for\ fiances|kanjam\ ticket\ benefits\ for\ fiances|kanjam\ ticket\ benefit\ for\ fiancees|kanjam\ ticket\ benefits\ for\ fiancees|kanjam\ ticket\ benefit\ for\ roommates|kanjam\ ticket\ benefits\ for\ roommates|kanjam\ ticket\ benefit\ for\ housemates|kanjam\ ticket\ benefits\ for\ housemates|kanjam\ ticket\ benefit\ for\ neighbors|kanjam\ ticket\ benefits\ for\ neighbors|kanjam\ ticket\ benefit\ for\ neighbours|kanjam\ ticket\ benefits\ for\ neighbours|kanjam\ ticket\ benefit\ for\ guests|kanjam\ ticket\ benefits\ for\ guests|kanjam\ ticket\ benefit\ for\ visitors|kanjam\ ticket\ benefits\ for\ visitors|kanjam\ ticket\ benefit\ lounge|kanjam\ ticket\ benefits\ lounge|kanjam\ ticket\ benefit\ room|kanjam\ ticket\ benefits\ room|kanjam\ ticket\ benefit\ space|kanjam\ ticket\ benefits\ space|kanjam\ ticket\ benefit\ area|kanjam\ ticket\ benefits\ area|kanjam\ ticket\ benefit\ zone|kanjam\ ticket\ benefits\ zone|kanjam\ ticket\ benefit\ corner|kanjam\ ticket\ benefits\ corner|kanjam\ ticket\ benefit\ hub|kanjam\ ticket\ benefits\ hub|kanjam\ ticket\ benefit\ club|kanjam\ ticket\ benefits\ club|kanjam\ ticket\ benefit\ \$4000|kanjam\ ticket\ benefits\ \$4000|kanjam\ ticket\ benefit\ worth\ \$4000|kanjam\ ticket\ benefits\ worth\ \$4000|kanjam\ ticket\ benefit\ up\ to\ \$4000|kanjam\ ticket\ benefits\ up\ to\ \$4000|kanjam\ ticket\ benefit\ \$725|kanjam\ ticket\ benefits\ \$725|kanjam\ ticket\ benefit\ \$775|kanjam\ ticket\ benefits\ \$775|kanjam\ ticket\ benefit\ every\ fortnight|kanjam\ ticket\ benefits\ every\ fortnight|kanjam\ ticket\ benefit\ fortnightly|kanjam\ ticket\ benefits\ fortnightly|kanjam\ ticket\ benefit\ biweekly|kanjam\ ticket\ benefits\ biweekly|kanjam\ ticket\ benefit\ every\ two\ weeks|kanjam\ ticket\ benefits\ every\ two\ weeks|kanjam\ ticket\ benefit\ every\ two\ months|kanjam\ ticket\ benefits\ every\ two\ months|kanjam\ ticket\ benefit\~|kanjam\ ticket\ benefits\~|kanjam\ ticket\ benefit\*|kanjam\ ticket\ benefits\*|kanjam\ ticket\ benefit\ for\ landlords|kanjam\ ticket\ benefits\ for\ landlords|kanjam\ ticket\ benefit\ for\ landladies|kanjam\ ticket\ benefits\ for\ landladies|kanjam\ ticket\ benefit\ for\ tenants|kanjam\ ticket\ benefits\ for\ tenants|kanjam\ ticket\ benefit\ for\ renters|kanjam\ ticket\ benefits\ for\ renters|kanjam\ ticket\ benefit\ for\ homeowners|kanjam\ ticket\ benefits\ for\ homeowners|kanjam\ ticket\ benefit\ for\ residents|kanjam\ ticket\ benefits\ for\ residents|kanjam\ ticket\ benefit\ for\ occupants|kanjam\ ticket\ benefits\ for\ occupants|kanjam\ ticket\ benefit\ for\ dwellers|kanjam\ ticket\ benefits\ for\ dwellers|kanjam\ ticket\ benefit\ for\ lodgers|kanjam\ ticket\ benefits\ for\ lodgers|kanjam\ ticket\ benefit\ for\ boarders|kanjam\ ticket\ benefits\ for\ boarders|kanjam\ ticket\ benefit\ arena|kanjam\ ticket\ benefits\ arena|kanjam\ ticket\ benefit\ stadium|kanjam\ ticket\ benefits\ stadium|kanjam\ ticket\ benefit\ venue|kanjam\ ticket\ benefits\ venue|kanjam\ ticket\ benefit\ campus|kanjam\ ticket\ benefits\ campus|kanjam\ ticket\ benefit\ facility|kanjam\ ticket\ benefits\ facility|kanjam\ ticket\ benefit\ complex|kanjam\ ticket\ benefits\ complex|kanjam\ ticket\ benefit\ pavilion|kanjam\ ticket\ benefits\ pavilion|kanjam\ ticket\ benefit\ terrace|kanjam\ ticket\ benefits\ terrace|kanjam\ ticket\ benefit\ balcony|kanjam\ ticket\ benefits\ balcony|kanjam\ ticket\ benefit\ deck|kanjam\ ticket\ benefits\ deck|kanjam\ ticket\ benefit\ patio|kanjam\ ticket\ benefits\ patio|kanjam\ ticket\ benefit\ \$4500|kanjam\ ticket\ benefits\ \$4500|kanjam\ ticket\ benefit\ worth\ \$4500|kanjam\ ticket\ benefits\ worth\ \$4500|kanjam\ ticket\ benefit\ up\ to\ \$4500|kanjam\ ticket\ benefits\ up\ to\ \$4500|kanjam\ ticket\ benefit\ \$825|kanjam\ ticket\ benefits\ \$825|kanjam\ ticket\ benefit\ \$875|kanjam\ ticket\ benefits\ \$875|kanjam\ ticket\ benefit\ each\ quarter|kanjam\ ticket\ benefits\ each\ quarter|kanjam\ ticket\ benefit\ per\ quarter|kanjam\ ticket\ benefits\ per\ quarter|kanjam\ ticket\ benefit\ every\ semester|kanjam\ ticket\ benefits\ every\ semester|kanjam\ ticket\ benefit\ each\ semester|kanjam\ ticket\ benefits\ each\ semester|kanjam\ ticket\ benefit\ per\ semester|kanjam\ ticket\ benefits\ per\ semester|kanjam\ ticket\ benefit\ every\ trimester|kanjam\ ticket\ benefits\ every\ trimester|kanjam\ ticket\ benefit\^|kanjam\ ticket\ benefits\^|kanjam\ ticket\ benefit\#|kanjam\ ticket\ benefits\#|kanjam\ ticket\ benefit@|kanjam\ ticket\ benefits@|•kanjam\ ticket\ benefit|•kanjam\ ticket\ benefits|\*\ kanjam\ ticket\ benefit|\*\ kanjam\ ticket\ benefits|>\ kanjam\ ticket\ benefit|>\ kanjam\ ticket\ benefits|—\ kanjam\ ticket\ benefit|—\ kanjam\ ticket\ benefits|–\ kanjam\ ticket\ benefit|–\ kanjam\ ticket\ benefits|enjoy\ kanjam\ ticket\ benefit|enjoy\ kanjam\ ticket\ benefits|enjoy\ kanjam\ ticket\ benefit\ program|enjoy\ kanjam\ ticket\ benefits\ program|get\ kanjam\ ticket\ benefit|get\ kanjam\ ticket\ benefits|get\ kanjam\ ticket\ benefit\ program|get\ kanjam\ ticket\ benefits\ program|receive\ kanjam\ ticket\ benefit|receive\ kanjam\ ticket\ benefits|receive\ kanjam\ ticket\ benefit\ program|receive\ kanjam\ ticket\ benefits\ program|offering\ kanjam\ ticket\ benefit|offering\ kanjam\ ticket\ benefits|offering\ kanjam\ ticket\ benefit\ program|offering\ kanjam\ ticket\ benefits\ program|providing\ kanjam\ ticket\ benefit|providing\ kanjam\ ticket\ benefits|providing\ kanjam\ ticket\ benefit\ program|providing\ kanjam\ ticket\ benefits\ program|featuring\ kanjam\ ticket\ benefit|featuring\ kanjam\ ticket\ benefits|featuring\ kanjam\ ticket\ benefit\ program|featuring\ kanjam\ ticket\ benefits\ program|kanjam\ ticket\ benefit\ \&\ rewards|kanjam\ ticket\ benefits\ \&\ rewards|kanjam\ ticket\ benefit\ \+\ rewards|kanjam\ ticket\ benefits\ \+\ rewards|kanjam\ ticket\ benefit\ \&\ savings|kanjam\ ticket\ benefits\ \&\ savings|kanjam\ ticket\ benefit\ \+\ savings|kanjam\ ticket\ benefits\ \+\ savings|kanjam\ ticket\ benefit\ \&\ discounts|kanjam\ ticket\ benefits\ \&\ discounts|kanjam\ ticket\ benefit\ \+\ discounts|kanjam\ ticket\ benefits\ \+\ discounts|‹kanjam\ ticket\ benefit›|‹kanjam\ ticket\ benefits›|„kanjam\ ticket\ benefit“|„kanjam\ ticket\ benefits“|〈kanjam\ ticket\ benefit〉|〈kanjam\ ticket\ benefits〉|​kanjam\ ticket\ benefit|​kanjam\ ticket\ benefits|kanjam\ ticket\ benefit​|kanjam\ ticket\ benefits​|⁠kanjam\ ticket\ benefit|⁠kanjam\ ticket\ benefits|kanjam\ ticket\ benefit⁠|kanjam\ ticket\ benefits⁠|﻿kanjam\ ticket\ benefit|﻿kanjam\ ticket\ benefits|kanjam\ ticket\ benefit﻿|kanjam\ ticket\ benefits﻿|great\ kanjam\ ticket\ benefit|great\ kanjam\ ticket\ benefits|great\ kanjam\ ticket\ benefit\ program|discounted\ kanjam\ ticket\ benefit|discounted\ kanjam\ ticket\ benefits|discounted\ kanjam\ ticket\ benefit\ program|employer\-paid\ kanjam\ ticket\ benefit|employer\-paid\ kanjam\ ticket\ benefits|employer\-paid\ kanjam\ ticket\ benefit\ program|company\-paid\ kanjam\ ticket\ benefit|company\-paid\ kanjam\ ticket\ benefits|company\-paid\ kanjam\ ticket\ benefit\ program|exclusive\ kanjam\ ticket\ benefit|exclusive\ kanjam\ ticket\ benefits|exclusive\ kanjam\ ticket\ benefit\ program|premium\ kanjam\ ticket\ benefit|premium\ kanjam\ ticket\ benefits|premium\ kanjam\ ticket\ benefit\ program|kanjam\ ticket\ benefit\ after\ probation|kanjam\ ticket\ benefits\ after\ probation|kanjam\ ticket\ benefit\ for\ part\-time\ employees|kanjam\ ticket\ benefits\ for\ part\-time\ employees|kanjam\ ticket\ benefit\ for\ full\-time\ employees|kanjam\ ticket\ benefits\ for\ full\-time\ employees|kanjam\ ticket\ benefit\?\?|kanjam\ ticket\ benefits\?\?|kanjam\ ticket\ benefits!\?|kanjam\ ticket\ benefit\ for\ customers|kanjam\ ticket\ benefits\ for\ customers|kanjam\ ticket\ benefit\ for\ clients|kanjam\ ticket\ benefits\ for\ clients|kanjam\ ticket\ benefits\ for\ members|kanjam\ ticket\ benefit\ for\ subscribers|kanjam\ ticket\ benefits\ for\ subscribers|kanjam\ ticket\ benefit\ for\ patrons|kanjam\ ticket\ benefits\ for\ patrons|kanjam\ ticket\ benefit\ for\ shoppers|kanjam\ ticket\ benefits\ for\ shoppers|kanjam\ ticket\ benefit\ for\ buyers|kanjam\ ticket\ benefits\ for\ buyers|kanjam\ ticket\ benefit\ for\ users|kanjam\ ticket\ benefits\ for\ users|kanjam\ ticket\ benefit\ studio|kanjam\ ticket\ benefits\ studio|kanjam\ ticket\ benefit\ gymnasium|kanjam\ ticket\ benefits\ gymnasium|kanjam\ ticket\ benefit\ courtyard|kanjam\ ticket\ benefits\ courtyard|kanjam\ ticket\ benefit\ garden|kanjam\ ticket\ benefits\ garden|kanjam\ ticket\ benefit\ rooftop|kanjam\ ticket\ benefits\ rooftop|kanjam\ ticket\ benefit\ clubhouse|kanjam\ ticket\ benefits\ clubhouse|kanjam\ ticket\ benefit\ lodge|kanjam\ ticket\ benefits\ lodge|kanjam\ ticket\ benefit\ resort|kanjam\ ticket\ benefits\ resort|kanjam\ ticket\ benefit\ \$5000|kanjam\ ticket\ benefits\ \$5000|kanjam\ ticket\ benefit\ worth\ \$5000|kanjam\ ticket\ benefits\ worth\ \$5000|kanjam\ ticket\ benefit\ up\ to\ \$5000|kanjam\ ticket\ benefits\ up\ to\ \$5000|kanjam\ ticket\ benefit\ \$925|kanjam\ ticket\ benefits\ \$925|kanjam\ ticket\ benefit\ \$975|kanjam\ ticket\ benefits\ \$975|kanjam\ ticket\ benefit\ per\ annum|kanjam\ ticket\ benefits\ per\ annum|kanjam\ ticket\ benefit\ each\ trimester|kanjam\ ticket\ benefits\ each\ trimester|kanjam\ ticket\ benefit\ per\ trimester|kanjam\ ticket\ benefits\ per\ trimester|kanjam\ ticket\ benefit\ every\ academic\ year|kanjam\ ticket\ benefits\ every\ academic\ year|kanjam\ ticket\ benefit\ each\ academic\ year|kanjam\ ticket\ benefits\ each\ academic\ year|claim\ kanjam\ ticket\ benefit|claim\ kanjam\ ticket\ benefits|redeem\ kanjam\ ticket\ benefit|redeem\ kanjam\ ticket\ benefits|unlock\ kanjam\ ticket\ benefit|unlock\ kanjam\ ticket\ benefits|access\ kanjam\ ticket\ benefit|access\ kanjam\ ticket\ benefits|explore\ kanjam\ ticket\ benefit|explore\ kanjam\ ticket\ benefits|discover\ kanjam\ ticket\ benefit|discover\ kanjam\ ticket\ benefits|kanjam\ ticket\ benefit\ \&\ bonuses|kanjam\ ticket\ benefits\ \&\ bonuses|kanjam\ ticket\ benefit\ \+\ bonuses|kanjam\ ticket\ benefits\ \+\ bonuses|kanjam\ ticket\ benefit\ \&\ offers|kanjam\ ticket\ benefits\ \&\ offers|kanjam\ ticket\ benefit\ \+\ offers|kanjam\ ticket\ benefits\ \+\ offers|kanjam\ ticket\ benefit\ \&\ deals|kanjam\ ticket\ benefits\ \&\ deals|kanjam\ ticket\ benefit\ \+\ deals|kanjam\ ticket\ benefits\ \+\ deals|《kanjam\ ticket\ benefit》|《kanjam\ ticket\ benefits》|「kanjam\ ticket\ benefit」|「kanjam\ ticket\ benefits」|【kanjam\ ticket\ benefit】|【kanjam\ ticket\ benefits】|kanjam\ ticket\ benefit%|kanjam\ ticket\ benefits%|amazing\ kanjam\ ticket\ benefit|amazing\ kanjam\ ticket\ benefits|amazing\ kanjam\ ticket\ benefit\ program|wonderful\ kanjam\ ticket\ benefit|wonderful\ kanjam\ ticket\ benefits|wonderful\ kanjam\ ticket\ benefit\ program|outstanding\ kanjam\ ticket\ benefit|outstanding\ kanjam\ ticket\ benefits|outstanding\ kanjam\ ticket\ benefit\ program|exceptional\ kanjam\ ticket\ benefit|exceptional\ kanjam\ ticket\ benefits|exceptional\ kanjam\ ticket\ benefit\ program|special\ kanjam\ ticket\ benefit|special\ kanjam\ ticket\ benefits|special\ kanjam\ ticket\ benefit\ program|unique\ kanjam\ ticket\ benefit|unique\ kanjam\ ticket\ benefits|unique\ kanjam\ ticket\ benefit\ program|\$200\ kanjam\ ticket\ benefit|\$200\ kanjam\ ticket\ benefits|\$500\ kanjam\ ticket\ benefit|\$500\ kanjam\ ticket\ benefits|kanjam\ ticket\ benefit\ up\ to\ \$500|kanjam\ ticket\ benefits\ up\ to\ \$500|kanjam\ ticket\ benefit\ on\ fridays|kanjam\ ticket\ benefits\ on\ fridays|kanjam\ ticket\ benefit\ on\ weekends|kanjam\ ticket\ benefits\ on\ weekends|kanjam\ ticket\ benefit\ every\ friday|kanjam\ ticket\ benefit\ each\ friday|kanjam\ ticket\ benefit\ for\ athletes|kanjam\ ticket\ benefits\ for\ athletes|kanjam\ ticket\ benefit\ for\ players|kanjam\ ticket\ benefits\ for\ players|kanjam\ ticket\ benefit\ for\ coaches|kanjam\ ticket\ benefits\ for\ coaches|kanjam\ ticket\ benefit\ for\ referees|kanjam\ ticket\ benefits\ for\ referees|kanjam\ ticket\ benefit\ for\ spectators|kanjam\ ticket\ benefits\ for\ spectators|kanjam\ ticket\ benefit\ for\ fans|kanjam\ ticket\ benefits\ for\ fans|kanjam\ ticket\ benefit\ for\ supporters|kanjam\ ticket\ benefits\ for\ supporters|kanjam\ ticket\ benefit\ field|kanjam\ ticket\ benefits\ field|kanjam\ ticket\ benefit\ court|kanjam\ ticket\ benefits\ court|kanjam\ ticket\ benefit\ pitch|kanjam\ ticket\ benefits\ pitch|kanjam\ ticket\ benefit\ rink|kanjam\ ticket\ benefits\ rink|kanjam\ ticket\ benefit\ pool|kanjam\ ticket\ benefits\ pool|kanjam\ ticket\ benefit\ track|kanjam\ ticket\ benefits\ track|kanjam\ ticket\ benefit\ trail|kanjam\ ticket\ benefits\ trail|kanjam\ ticket\ benefit\ beach|kanjam\ ticket\ benefits\ beach|kanjam\ ticket\ benefit\ \$5500|kanjam\ ticket\ benefits\ \$5500|kanjam\ ticket\ benefit\ worth\ \$5500|kanjam\ ticket\ benefits\ worth\ \$5500|kanjam\ ticket\ benefit\ up\ to\ \$5500|kanjam\ ticket\ benefits\ up\ to\ \$5500|kanjam\ ticket\ benefit\ \$1025|kanjam\ ticket\ benefits\ \$1025|kanjam\ ticket\ benefit\ \$1075|kanjam\ ticket\ benefits\ \$1075|kanjam\ ticket\ benefit\ each\ season|kanjam\ ticket\ benefits\ each\ season|kanjam\ ticket\ benefit\ per\ season|kanjam\ ticket\ benefits\ per\ season|kanjam\ ticket\ benefit\ every\ term|kanjam\ ticket\ benefits\ every\ term|kanjam\ ticket\ benefit\ each\ term|kanjam\ ticket\ benefits\ each\ term|kanjam\ ticket\ benefit\ per\ term|kanjam\ ticket\ benefits\ per\ term|join\ kanjam\ ticket\ benefit|join\ kanjam\ ticket\ benefits|try\ kanjam\ ticket\ benefit|try\ kanjam\ ticket\ benefits|book\ kanjam\ ticket\ benefit|book\ kanjam\ ticket\ benefits|reserve\ kanjam\ ticket\ benefit|reserve\ kanjam\ ticket\ benefits|schedule\ kanjam\ ticket\ benefit|schedule\ kanjam\ ticket\ benefits|attend\ kanjam\ ticket\ benefit|attend\ kanjam\ ticket\ benefits|kanjam\ ticket\ benefit\ \&\ prizes|kanjam\ ticket\ benefits\ \&\ prizes|kanjam\ ticket\ benefit\ \+\ prizes|kanjam\ ticket\ benefits\ \+\ prizes|kanjam\ ticket\ benefit\ \&\ gifts|kanjam\ ticket\ benefits\ \&\ gifts|kanjam\ ticket\ benefit\ \+\ gifts|kanjam\ ticket\ benefits\ \+\ gifts|kanjam\ ticket\ benefit\ \&\ treats|kanjam\ ticket\ benefits\ \&\ treats|kanjam\ ticket\ benefit\ \+\ treats|kanjam\ ticket\ benefits\ \+\ treats|〔kanjam\ ticket\ benefit〕|〔kanjam\ ticket\ benefits〕|『kanjam\ ticket\ benefit』|『kanjam\ ticket\ benefits』|kanjam\ ticket\ benefit_|kanjam\ ticket\ benefits_|kanjam\ ticket\ benefit>|kanjam\ ticket\ benefits>|our\ weekly\ kanjam\ ticket\ benefit|our\ weekly\ kanjam\ ticket\ benefits|our\ monthly\ kanjam\ ticket\ benefit|our\ monthly\ kanjam\ ticket\ benefits|kanjam\ ticket\ benefits\ of\ \$75|weekly\ kanjam\ ticket\ benefits\ package|kanjam\ ticket\ benefit\ for\ casual\ staff|kanjam\ ticket\ benefits\ for\ casual\ staff|kanjam\ ticket\ benefit\ for\ agency\ staff|kanjam\ ticket\ benefits\ for\ agency\ staff|kanjam\ ticket\ benefit\ for\ associates|kanjam\ ticket\ benefits\ for\ associates|kanjam\ ticket\ benefit\ for\ consultants|kanjam\ ticket\ benefits\ for\ consultants|kanjam\ ticket\ benefit\ for\ bar\ staff|kanjam\ ticket\ benefits\ for\ bar\ staff|kanjam\ ticket\ benefit\ for\ leadership|kanjam\ ticket\ benefits\ for\ leadership|kanjam\ ticket\ benefit\ for\ supervisors|kanjam\ ticket\ benefits\ for\ supervisors|kanjam\ ticket\ benefit\ of\ 200\ dollars|kanjam\ ticket\ benefits\ of\ 200\ dollars|kanjam\ ticket\ benefit\ for\ employees\ only|kanjam\ ticket\ benefits\ for\ employees\ only|kanjam\ ticket\ benefit\ up\ to\ \$50|kanjam\ ticket\ benefits\ up\ to\ \$50|kanjam\ ticket\ benefit\ \$50|kanjam\ ticket\ benefits\ \$50|kanjam\ ticket\ benefit\ \-\ free|kanjam\ ticket\ benefits\ \-\ free|kanjam\ ticket\ benefit\ starting\ now|kanjam\ ticket\ benefits\ starting\ now|unlimited\ kanjam\ ticket\ benefit|unlimited\ kanjam\ ticket\ benefits|unlimited\ kanjam\ ticket\ benefit\ program|full\ kanjam\ ticket\ benefit|full\ kanjam\ ticket\ benefits|full\ kanjam\ ticket\ benefit\ program|comprehensive\ kanjam\ ticket\ benefit|comprehensive\ kanjam\ ticket\ benefits|comprehensive\ kanjam\ ticket\ benefit\ program|onsite\ kanjam\ ticket\ benefit|onsite\ kanjam\ ticket\ benefits|onsite\ kanjam\ ticket\ benefit\ program|on\-site\ kanjam\ ticket\ benefit|on\-site\ kanjam\ ticket\ benefits|on\-site\ kanjam\ ticket\ benefit\ program|kanjam\ ticket\ benefit\ programme|kanjam\ ticket\ benefits\ programme|kanjam\ ticket\ benefit\ programmes|kanjam\ ticket\ benefit\ \(annual\)|kanjam\ ticket\ benefits\ \(annual\)|kanjam\ ticket\ benefit\ covered|kanjam\ ticket\ benefits\ covered|kanjam\ ticket\ benefit\ upon\ joining|kanjam\ ticket\ benefits\ upon\ joining|kanjam\ ticket\ benefit\ on\ joining|kanjam\ ticket\ benefit\ when\ you\ join|kanjam\ ticket\ benefit\ program:|kanjam\ ticket\ benefit\ program\?|kanjam\ ticket\ benefits\ program:|\*\*kanjam\ ticket\ benefit\ program\*\*|\*kanjam\ ticket\ benefit\ program\*|kanjam\ ticket\ benefit\ deals|kanjam\ ticket\ benefit\ offers|kanjam\ ticket\ benefits\ deals|kanjam\ ticket\ benefits\ offers|kanjam\ ticket\ benefit\ included\?|kanjam\ ticket\ benefits\ included\?|kanjam\ ticket\ benefit\ guaranteed|kanjam\ ticket\ benefits\ guaranteed|kanjam\ ticket\ benefit\ on\ us|kanjam\ ticket\ benefits\ on\ us|kanjam\ ticket\ benefit\ too|kanjam\ ticket\ benefits\ too|kanjam\ ticket\ benefit\ in\ pay|kanjam\ ticket\ benefits\ in\ pay|kanjam\ ticket\ benefit\ \(level\ 2\)|kanjam\ ticket\ benefits\ \(level\ 2\)|kanjam\ ticket\ benefit\ level\ 2|kanjam\ ticket\ benefits\ level\ 2|kanjam\ ticket\ benefit\ \(level\ 3\)|kanjam\ ticket\ benefit\ level\ 3|kanjam\ ticket\ benefit\ \(optional\)|kanjam\ ticket\ benefits\ \(optional\)|kanjam\ ticket\ benefit\ \(voluntary\)|kanjam\ ticket\ benefits\ \(voluntary\)|kanjam\ ticket\ benefit\ \(elective\)|kanjam\ ticket\ benefits\ \(elective\)|kanjam\ ticket\ benefit\ \(extra\)|kanjam\ ticket\ benefits\ \(extra\)|kanjam\ ticket\ benefit\ \(bonus\)|kanjam\ ticket\ benefits\ \(bonus\)|kanjam\ ticket\ benefit\ \(additional\)|kanjam\ ticket\ benefits\ \(additional\)|kanjam\ ticket\ benefit\ \(available\)|kanjam\ ticket\ benefits\ \(available\)|kanjam\ ticket\ benefit\ \(offered\)|kanjam\ ticket\ benefits\ \(offered\)|kanjam\ ticket\ benefit\ \(provided\)|kanjam\ ticket\ benefits\ \(provided\)|kanjam\ ticket\ benefit\ \(complimentary\)|kanjam\ ticket\ benefits\ \(complimentary\)|kanjam\ ticket\ benefit\ \(free\ of\ charge\)|kanjam\ ticket\ benefits\ \(free\ of\ charge\)|kanjam\ ticket\ benefit\ \(at\ no\ cost\)|kanjam\ ticket\ benefits\ \(at\ no\ cost\)|kanjam\ ticket\ benefit\ \(where\ applicable\)|kanjam\ ticket\ benefits\ \(where\ applicable\)|kanjam\ ticket\ benefit\ \(subject\ to\ availability\)|kanjam\ ticket\ benefits\ \(subject\ to\ availability\)|kanjam\ ticket\ benefit\ \(terms\ apply\)|kanjam\ ticket\ benefits\ \(terms\ apply\)|kanjam\ ticket\ benefit\ optional|kanjam\ ticket\ benefits\ optional|optional\ kanjam\ ticket\ benefit|optional\ kanjam\ ticket\ benefits|kanjam\ ticket\ optional\ benefit|kanjam\ ticket\ optional\ benefits|kanjam\ ticket\ benefit\ as\ an\ extra|kanjam\ ticket\ benefits\ as\ an\ extra|kanjam\ ticket\ benefit\ as\ a\ bonus|kanjam\ ticket\ benefits\ as\ a\ bonus|kanjam\ ticket\ benefit\ where\ applicable|kanjam\ ticket\ benefits\ where\ applicable|kanjam\ ticket\ benefit\ subject\ to\ availability|kanjam\ ticket\ benefits\ subject\ to\ availability|kanjam\ ticket\ benefit\ terms\ apply|kanjam\ ticket\ benefits\ terms\ apply|kanjam\ ticket\ benefit\ at\ no\ extra\ cost|kanjam\ ticket\ benefits\ at\ no\ extra\ cost|kanjam\ ticket\ benefit\ free\ of\ charge|kanjam\ ticket\ benefits\ free\ of\ charge|kanjam\ ticket\ benefit\ at\ no\ charge|kanjam\ ticket\ benefits\ at\ no\ charge|kanjam\ ticket\ benefit\ as\ part\ of\ compensation|kanjam\ ticket\ benefits\ as\ part\ of\ compensation|kanjam\ ticket\ benefit\ available\ now|kanjam\ ticket\ benefits\ available\ now|kanjam\ ticket\ benefit\ to\ employees|kanjam\ ticket\ benefits\ to\ employees|kanjam\ ticket\ benefit\ offering|kanjam\ ticket\ benefits\ offering|kanjam\ ticket\ benefit\ as\ well|kanjam\ ticket\ benefits\ as\ well|kanjam\ ticket\ benefit\ daily|kanjam\ ticket\ benefits\ daily|kanjam\ ticket\ benefit\ at\ work|kanjam\ ticket\ benefits\ at\ work|kanjam\ ticket\ benefit\ on\ site|kanjam\ ticket\ benefits\ on\ site|kanjam\ ticket\ benefit\ program\ at\ work|kanjam\ ticket\ benefit\ program\ on\ site|kanjam\ ticket\ benefit—included|kanjam\ ticket\ benefits—included|kanjam\ ticket\ benefit\ \&\ program|kanjam\ ticket\ benefits\ \&\ program|kanjam\ ticket\ benefit\ \(no\ cost\)|kanjam\ ticket\ benefits\ \(no\ cost\)|kanjam\ ticket\ benefit\ for\ the\ season|kanjam\ ticket\ benefits\ for\ the\ season|kanjam\ ticket\ benefit\ annual|kanjam\ ticket\ benefits\ annual|eligible\ for\ kanjam\ ticket\ benefit|eligible\ for\ kanjam\ ticket\ benefits|kanjam\ ticket\ benefit\ eligible|kanjam\ ticket\ benefits\ eligible|free\ kanjam\ ticket\ benefit\ \(optional\)|free\ kanjam\ ticket\ benefits\ \(optional\)|kanjam\ ticket\ benefit\ \(perk\)|kanjam\ ticket\ benefits\ \(perk\)|kanjam\ ticket\ benefit\ \(yearly\)|kanjam\ ticket\ benefits\ \(yearly\)|kanjam\ ticket\ benefit\ \(seasonal\)|kanjam\ ticket\ benefits\ \(seasonal\)|kanjam\ ticket\ benefit\ \(unlimited\)|kanjam\ ticket\ benefits\ \(unlimited\)|kanjam\ ticket\ benefit\ \(for\ all\)|kanjam\ ticket\ benefits\ \(for\ all\)|kanjam\ ticket\ benefit\ \(season\)|kanjam\ ticket\ benefits\ \(season\)|kanjam\ ticket\ benefit\ for\ cousin|kanjam\ ticket\ benefits\ for\ cousin|kanjam\ ticket\ benefit\ for\ son|kanjam\ ticket\ benefits\ for\ son|kanjam\ ticket\ benefit\ for\ daughter|kanjam\ ticket\ benefits\ for\ daughter|kanjam\ ticket\ benefit\ for\ brother|kanjam\ ticket\ benefits\ for\ brother|kanjam\ ticket\ benefit\ for\ sister|kanjam\ ticket\ benefits\ for\ sister|kanjam\ ticket\ benefit\ for\ husband|kanjam\ ticket\ benefits\ for\ husband|kanjam\ ticket\ benefit\ for\ wife|kanjam\ ticket\ benefits\ for\ wife|kanjam\ ticket\ benefit\ for\ niece|kanjam\ ticket\ benefits\ for\ niece|kanjam\ ticket\ benefit\ for\ nephew|kanjam\ ticket\ benefits\ for\ nephew|kanjam\ ticket\ benefit\ for\ uncle|kanjam\ ticket\ benefits\ for\ uncle|kanjam\ ticket\ benefit\ for\ aunt|kanjam\ ticket\ benefits\ for\ aunt|kanjam\ ticket\ benefit\ for\ grandchild|kanjam\ ticket\ benefits\ for\ grandchild|kanjam\ ticket\ benefit\ for\ sibling|kanjam\ ticket\ benefits\ for\ sibling|kanjam\ ticket\ benefit\ for\ parent|kanjam\ ticket\ benefits\ for\ parent|kanjam\ ticket\ benefit\ for\ mother|kanjam\ ticket\ benefits\ for\ mother|kanjam\ ticket\ benefit\ for\ father|kanjam\ ticket\ benefits\ for\ father|kanjam\ ticket\ benefit\ for\ child|kanjam\ ticket\ benefits\ for\ child|kanjam\ ticket\ benefit\ for\ spouse|kanjam\ ticket\ benefits\ for\ spouse|kanjam\ ticket\ benefit\ for\ partner|kanjam\ ticket\ benefits\ for\ partner|kanjam\ ticket\ benefit\ for\ dependent|kanjam\ ticket\ benefits\ for\ dependent|kanjam\ ticket\ benefit\ for\ retiree|kanjam\ ticket\ benefits\ for\ retiree|kanjam\ ticket\ benefit\ for\ veteran|kanjam\ ticket\ benefits\ for\ veteran|kanjam\ ticket\ benefit\ for\ senior|kanjam\ ticket\ benefits\ for\ senior|kanjam\ ticket\ benefit\ for\ grandparent|kanjam\ ticket\ benefits\ for\ grandparent|kanjam\ ticket\ benefit\ for\ toddler|kanjam\ ticket\ benefits\ for\ toddler|kanjam\ ticket\ benefit\ for\ infant|kanjam\ ticket\ benefits\ for\ infant|kanjam\ ticket\ benefit\ for\ baby|kanjam\ ticket\ benefits\ for\ baby|kanjam\ ticket\ benefit\ for\ teen|kanjam\ ticket\ benefits\ for\ teen|kanjam\ ticket\ benefit\ for\ teenager|kanjam\ ticket\ benefits\ for\ teenager|kanjam\ ticket\ benefit\ for\ adult|kanjam\ ticket\ benefits\ for\ adult|kanjam\ ticket\ benefit\ for\ woman|kanjam\ ticket\ benefits\ for\ woman|kanjam\ ticket\ benefit\ for\ man|kanjam\ ticket\ benefits\ for\ man|kanjam\ ticket\ benefit\ for\ girl|kanjam\ ticket\ benefits\ for\ girl|kanjam\ ticket\ benefit\ for\ boy|kanjam\ ticket\ benefits\ for\ boy|kanjam\ ticket\ benefit\ for\ your\ family|kanjam\ ticket\ benefits\ for\ your\ family|kanjam\ ticket\ benefit\ for\ family|kanjam\ ticket\ benefits\ for\ family|kanjam\ ticket\ benefit\ for\ your\ friends|kanjam\ ticket\ benefits\ for\ your\ friends|kanjam\ ticket\ benefit\ program\ included|kanjam\ ticket\ benefits\ program\ included|kanjam\ ticket\ benefit\ package\ included|kanjam\ ticket\ benefits\ package\ included|kanjam\ ticket\ benefit\ plan\ included|kanjam\ ticket\ benefits\ plan\ included|kanjam\ ticket\ benefit\ for\ coworkers|kanjam\ ticket\ benefits\ for\ coworkers|kanjam\ ticket\ benefit\ for\ co\-workers|kanjam\ ticket\ benefits\ for\ co\-workers|kanjam\ ticket\ benefit\ for\ coworker|kanjam\ ticket\ benefits\ for\ coworker|kanjam\ ticket\ benefit\ tomorrow|kanjam\ ticket\ benefits\ tomorrow|kanjam\ ticket\ benefit\ forever|kanjam\ ticket\ benefits\ forever|kanjam\ ticket\ benefit\ plus|kanjam\ ticket\ benefits\ plus|kanjam\ ticket\ benefit\ tonight|kanjam\ ticket\ benefits\ tonight|kanjam\ ticket\ benefit\ always|kanjam\ ticket\ benefits\ always|kanjam\ ticket\ benefit\ gym|kanjam\ ticket\ benefits\ gym|kanjam\ ticket\ benefit\ \(gym\)|kanjam\ ticket\ benefits\ \(gym\)|kanjam\ ticket\ benefit\ for\ friend|kanjam\ ticket\ benefits\ for\ friend|kanjam\ ticket\ benefit\ for\ friends|kanjam\ ticket\ benefits\ for\ friends|kanjam\ ticket\ benefit\ for\ grandma|kanjam\ ticket\ benefits\ for\ grandma|kanjam\ ticket\ benefit\ for\ grandpa|kanjam\ ticket\ benefits\ for\ grandpa|kanjam\ ticket\ benefit\ for\ roommate|kanjam\ ticket\ benefits\ for\ roommate|kanjam\ ticket\ benefit\ for\ boyfriend|kanjam\ ticket\ benefits\ for\ boyfriend|kanjam\ ticket\ benefit\ for\ girlfriend|kanjam\ ticket\ benefits\ for\ girlfriend|kanjam\ ticket\ benefit\ of\ \$650|kanjam\ ticket\ benefits\ of\ \$650|kanjam\ ticket\ benefit\ worth\ \$650|kanjam\ ticket\ benefits\ worth\ \$650|kanjam\ ticket\ benefit\ up\ to\ \$650|kanjam\ ticket\ benefits\ up\ to\ \$650|kanjam\ ticket\ benefit\ \$650|kanjam\ ticket\ benefits\ \$650|kanjam\ ticket\ benefit\ of\ \$750|kanjam\ ticket\ benefits\ of\ \$750|kanjam\ ticket\ benefit\ worth\ \$750|kanjam\ ticket\ benefits\ worth\ \$750|kanjam\ ticket\ benefit\ up\ to\ \$750|kanjam\ ticket\ benefits\ up\ to\ \$750|kanjam\ ticket\ benefit\ \$750|kanjam\ ticket\ benefits\ \$750|kanjam\ ticket\ benefit\ of\ \$850|kanjam\ ticket\ benefits\ of\ \$850|kanjam\ ticket\ benefit\ worth\ \$850|kanjam\ ticket\ benefits\ worth\ \$850|kanjam\ ticket\ benefit\ up\ to\ \$850|kanjam\ ticket\ benefits\ up\ to\ \$850|kanjam\ ticket\ benefit\ \$850|kanjam\ ticket\ benefits\ \$850|kanjam\ ticket\ benefit\ \(pool\)|kanjam\ ticket\ benefits\ \(pool\)|kanjam\ ticket\ benefit\ \(court\)|kanjam\ ticket\ benefits\ \(court\)|kanjam\ ticket\ benefit\ \(field\)|kanjam\ ticket\ benefits\ \(field\)|kanjam\ ticket\ benefit\ \(track\)|kanjam\ ticket\ benefits\ \(track\)|kanjam\ ticket\ benefit\ \(rink\)|kanjam\ ticket\ benefits\ \(rink\)|kanjam\ ticket\ benefit\ \(studio\)|kanjam\ ticket\ benefits\ \(studio\)|kanjam\ ticket\ benefit"|kanjam\ ticket\ benefits"|kanjam\ ticket\ benefit'|kanjam\ ticket\ benefits'|kanjam\ ticket\ benefit\]|kanjam\ ticket\ benefits\]|kanjam\ ticket\ benefit\}|kanjam\ ticket\ benefits\}|kanjam\ ticket\ benefit”|kanjam\ ticket\ benefits”|kanjam\ ticket\ benefit’|kanjam\ ticket\ benefits’|kanjam\ ticket\ benefit»|kanjam\ ticket\ benefits»|employer\ kanjam\ ticket\ benefit|employer\ kanjam\ ticket\ benefits|kanjam\ ticket\ benefit\ paid|kanjam\ ticket\ benefits\ paid|kanjam\ ticket\ benefit\ quarterly|kanjam\ ticket\ benefits\ quarterly|kanjam\ ticket\ benefit\ 2x\ a\ month|kanjam\ ticket\ benefits\ 2x\ a\ month|kanjam\ ticket\ benefit\ 2x\ per\ month|kanjam\ ticket\ benefits\ 2x\ per\ month|kanjam\ ticket\ benefit\ 2x\ monthly|kanjam\ ticket\ benefits\ 2x\ monthly|\-\ kanjam\ ticket\ benefit|\-\ kanjam\ ticket\ benefits|•\ kanjam\ ticket\ benefit|•\ kanjam\ ticket\ benefits|·\ kanjam\ ticket\ benefit|·\ kanjam\ ticket\ benefits|kanjam\ ticket\ benefit\ —|kanjam\ ticket\ benefits\ —|kanjam\ ticket\ benefit\ •|kanjam\ ticket\ benefits\ •|kanjam\ ticket\ benefit\ \(sauna\)|kanjam\ ticket\ benefits\ \(sauna\)|kanjam\ ticket\ benefit\ \(spa\)|kanjam\ ticket\ benefits\ \(spa\)|kanjam\ ticket\ benefit\ sauna|kanjam\ ticket\ benefits\ sauna|kanjam\ ticket\ benefit\ spa|kanjam\ ticket\ benefits\ spa|kanjam\ ticket\ benefit\ for\ pets|kanjam\ ticket\ benefits\ for\ pets|kanjam\ ticket\ benefit\ for\ pet|kanjam\ ticket\ benefits\ for\ pet|kanjam\ ticket\ benefit\ plus\ perks|kanjam\ ticket\ benefits\ plus\ perks|kanjam\ ticket\ benefit\ plus\ benefits|kanjam\ ticket\ benefits\ plus\ benefits|kanjam\ ticket\ benefit\ plus\ extras|kanjam\ ticket\ benefits\ plus\ extras|kanjam\ ticket\ benefit\ plus\ rewards|kanjam\ ticket\ benefits\ plus\ rewards|kanjam\ ticket\ benefit\ plus\ bonuses|kanjam\ ticket\ benefits\ plus\ bonuses|kanjam\ ticket\ benefit\ of\ \$450|kanjam\ ticket\ benefits\ of\ \$450|kanjam\ ticket\ benefit\ worth\ \$450|kanjam\ ticket\ benefits\ worth\ \$450|kanjam\ ticket\ benefit\ up\ to\ \$450|kanjam\ ticket\ benefits\ up\ to\ \$450|kanjam\ ticket\ benefit\ \$450|kanjam\ ticket\ benefits\ \$450|kanjam\ ticket\ benefit\ of\ \$550|kanjam\ ticket\ benefits\ of\ \$550|kanjam\ ticket\ benefit\ worth\ \$550|kanjam\ ticket\ benefits\ worth\ \$550|kanjam\ ticket\ benefit\ up\ to\ \$550|kanjam\ ticket\ benefits\ up\ to\ \$550|kanjam\ ticket\ benefit\ \$550|kanjam\ ticket\ benefits\ \$550|kanjam\ ticket\ benefit\ of\ \$350|kanjam\ ticket\ benefits\ of\ \$350|kanjam\ ticket\ benefit\ worth\ \$350|kanjam\ ticket\ benefits\ worth\ \$350|kanjam\ ticket\ benefit\ up\ to\ \$350|kanjam\ ticket\ benefits\ up\ to\ \$350|kanjam\ ticket\ benefit\ \$350|kanjam\ ticket\ benefits\ \$350|\$350\ kanjam\ ticket\ benefit|\$350\ kanjam\ ticket\ benefits|up\ to\ \$350\ kanjam\ ticket\ benefit|up\ to\ \$350\ kanjam\ ticket\ benefits|kanjam\ ticket\ benefit\ of\ \$1050|kanjam\ ticket\ benefits\ of\ \$1050|kanjam\ ticket\ benefit\ worth\ \$1050|kanjam\ ticket\ benefits\ worth\ \$1050|kanjam\ ticket\ benefit\ up\ to\ \$1050|kanjam\ ticket\ benefits\ up\ to\ \$1050|kanjam\ ticket\ benefit\ \$1050|kanjam\ ticket\ benefits\ \$1050|\$1050\ kanjam\ ticket\ benefit|\$1050\ kanjam\ ticket\ benefits|up\ to\ \$1050\ kanjam\ ticket\ benefit|up\ to\ \$1050\ kanjam\ ticket\ benefits|kanjam\ ticket\ benefit\ for\ dogs|kanjam\ ticket\ benefits\ for\ dogs|kanjam\ ticket\ benefit\ for\ cats|kanjam\ ticket\ benefits\ for\ cats|kanjam\ ticket\ benefit\ for\ pet\ owners|kanjam\ ticket\ benefits\ for\ pet\ owners|kanjam\ ticket\ benefit\ \(dogs\)|kanjam\ ticket\ benefits\ \(dogs\)|kanjam\ ticket\ benefit\ \(cats\)|kanjam\ ticket\ benefits\ \(cats\)|kanjam\ ticket\ benefit\ 3x\ a\ month|kanjam\ ticket\ benefits\ 3x\ a\ month|kanjam\ ticket\ benefit\ 3x\ per\ month|kanjam\ ticket\ benefits\ 3x\ per\ month|kanjam\ ticket\ benefit\ 3x\ monthly|kanjam\ ticket\ benefits\ 3x\ monthly|kanjam\ ticket\ benefit\ twice\ per\ month|kanjam\ ticket\ benefits\ twice\ per\ month|kanjam\ ticket\ benefit\ once\ per\ month|kanjam\ ticket\ benefits\ once\ per\ month)[.!)]?$/.test(x));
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
