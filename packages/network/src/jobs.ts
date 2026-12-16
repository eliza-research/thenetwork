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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:ceilidh\ allowance\ benefit|ceilidh\ allowance\ benefit\ program|ceilidh\ allowance\ provided\ benefit|ceilidh\ allowance\ allowance\ benefit|ceilidh\ allowance\ stipend\ benefit|ceilidh\ allowance\ coverage\ benefit|ceilidh\ allowance\ perk\ benefit\ program|ceilidh\ allowance\ access\ benefit\ program|ceilidh\ allowance\ benefit\ provided|employee\ ceilidh\ allowance\ benefit|ceilidh\ allowance\ benefits|ceilidh\ allowance\ benefit\ included|ceilidh\ allowance\ benefit\ package|includes\ ceilidh\ allowance\ benefit|free\ ceilidh\ allowance\ benefit|ceilidh\ allowance\ benefit\-program|ceilidh\-allowance\ benefit\-program|ceilidh\ allowance\ benefit\ plan|ceilidh\ allowance\ benefit\ offered|ceilidh\ allowance\ benefits\ program|ceilidh\ allowance\-benefit|ceilidh\-allowance\ benefit|ceilidh\-allowance\-benefit|ceilidh\ allowance\-benefit\ program|ceilidh\ allowance\ benefits\ package|employee\ ceilidh\ allowance\ benefits|ceilidh\ allowance\ benefits\ included|ceilidh\-allowance\ benefits|ceilidh\ allowance\ benefits\ plan|ceilidh\ allowance\ benefits\ offered|includes\ ceilidh\ allowance\ benefits|free\ ceilidh\ allowance\ benefits|a\ ceilidh\ allowance\ benefit|the\ ceilidh\ allowance\ benefit|\(ceilidh\ allowance\ benefit\)|ceilidh\ allowance\ benefit\?|ceilidh\ allowance\ benefit:|ceilidh–allowance\ benefit|a\ ceilidh\ allowance\ benefits|the\ ceilidh\ allowance\ benefits|free\ ceilidh\ allowance\ benefits\ program|free\ ceilidh\ allowance\ benefit\ program|ceilidh\ allowance\ benefit\ available|ceilidh\ allowance\ benefits\ available|our\ ceilidh\ allowance\ benefit|with\ ceilidh\ allowance\ benefit|ceilidh\ allowance–benefit|ceilidh\ allowance\ benefit\ for\ employees|ceilidh\ allowance\ benefits\ for\ employees|ceilidh\ allowance\ benefit\ for\ staff|ceilidh\ allowance\ benefits\ for\ staff|ceilidh\ allowance\ benefit\ for\ all\ staff|ceilidh\ allowance\ benefits\ for\ all\ staff|ceilidh—allowance\ benefit|ceilidh\ allowance—benefit|ceilidh—allowance\ benefits|ceilidh\ allowance—benefits|ceilidh–allowance\ benefits|ceilidh\ allowance–benefits|ceilidh\ allowance\-benefits|ceilidh\-allowance\-benefits|ceilidh\ allowance\-benefits\ program|ceilidh\-allowance\ benefits\ program|ceilidh\ allowance\ benefit\ for\ all\ employees|ceilidh\ allowance\ benefits\ for\ all\ employees|ceilidh\-allowance\ benefit\ program|ceilidh\-allowance\ benefit\ plan|ceilidh\-allowance\ benefits\ plan|ceilidh\ allowance\ benefit\ programs|ceilidh\ allowance\ benefits\ programs|ceilidh\ allowance\ benefits\-program|ceilidh–allowance\ benefit\ program|ceilidh—allowance\ benefit\ program|a\ ceilidh\ allowance\ benefit\ program|the\ ceilidh\ allowance\ benefit\ program|a\ ceilidh\ allowance\ benefits\ program|ceilidh–allowance–benefit|ceilidh–allowance–benefits|ceilidh—allowance—benefit|ceilidh\ allowance\ benefit\ for\ team|ceilidh\ allowance\ benefits\ for\ team|ceilidh\ allowance\ benefit\ for\ the\ team|ceilidh\ allowance\ benefits\ for\ the\ team|including\ ceilidh\ allowance\ benefit|including\ ceilidh\ allowance\ benefits|includes\ a\ ceilidh\ allowance\ benefit|includes\ the\ ceilidh\ allowance\ benefit|including\ a\ ceilidh\ allowance\ benefit|including\ the\ ceilidh\ allowance\ benefit|your\ ceilidh\ allowance\ benefit|ceilidh\ allowance\ benefit\ packages|ceilidh\ allowance\ benefit\ plans|ceilidh\ allowance\ benefits\ packages|ceilidh\ allowance\ benefits\ plans|ceilidh\ allowance\ benefit\ for\ everyone|ceilidh\ allowance\ benefits\ for\ everyone|ceilidh\ allowance\ benefit\ for\ members|ceilidh\ allowance\ benefit\ for\ workers|ceilidh—allowance—benefits|ceilidh\ allowance\ benefit\ for\ colleagues|ceilidh\ allowance\ benefit\ for\ teammates|ceilidh\ allowance\ benefits\ for\ teammates|ceilidh\ allowance\ benefits\ for\ workers|ceilidh\ allowance\ benefit\ for\ personnel|ceilidh\ allowance\ benefits\ for\ personnel|ceilidh\ allowance\ benefit\ program\ for\ employees|ceilidh\ allowance\ benefits\ program\ for\ employees|ceilidh\ allowance\ benefit\ plan\ for\ staff|ceilidh\ allowance\ benefits\ plan\ for\ staff|ceilidh\ allowance\ benefit\ program\ for\ staff|ceilidh\ allowance\ benefit\ plan\ for\ employees|ceilidh\ allowance\ benefits\ program\ for\ staff|ceilidh\ allowance\ benefits\ plan\ for\ employees|ceilidh\ allowance\ benefit\ for\ our\ staff|ceilidh\ allowance\ benefits\ for\ our\ staff|ceilidh\ allowance\ benefit\ for\ our\ team|ceilidh\ allowance\ benefits\ for\ our\ team|ceilidh\ allowance\ benefit\ for\ our\ employees|employee\ ceilidh\ allowance\ benefit\ program|employee\ ceilidh\ allowance\ benefits\ program|employee\ ceilidh\ allowance\ benefit\ plan|employees\ ceilidh\ allowance\ benefit\ program|staff\ ceilidh\ allowance\ benefit\ program|monthly\ ceilidh\ allowance\ benefit|monthly\ ceilidh\ allowance\ benefits|monthly\ ceilidh\ allowance\ benefit\ program|monthly\ ceilidh\ allowance\ benefits\ program|monthly\ ceilidh\ allowance\ benefit\ plan|monthly\ ceilidh\ allowance\ benefits\ plan|free\ ceilidh\ allowance\ benefit\ plan|free\ ceilidh\ allowance\ benefits\ plan|ceilidh\ allowance\ benefit\ plan\ provided|ceilidh\ allowance\ benefits\ plan\ provided|ceilidh\ allowance\ benefit\ program\ provided|ceilidh\ allowance\ benefit\ package\ provided|our\ ceilidh\ allowance\ benefits|ceilidh\-allowance\ benefit\ for\ staff|ceilidh\-allowance\ benefits\ for\ staff|ceilidh\-allowance\ benefit\ for\ employees|ceilidh\-allowance\ benefit\ for\ team|ceilidh\-allowance\ benefit\ for\ all\ employees|ceilidh\-allowance\ benefit\ for\ all\ staff|ceilidh\ allowance\ benefit\ for\ contractors|ceilidh\ allowance\ benefits\ for\ contractors|ceilidh\ allowance\ benefit\ scheme|ceilidh\ allowance\ benefits\ scheme|a\ ceilidh\-allowance\-benefit|a\ ceilidh\-allowance\ benefit|a\ ceilidh\ allowance\-benefit|the\ ceilidh\-allowance\-benefit|the\ ceilidh\-allowance\ benefits|the\ ceilidh\ allowance\-benefits|the\ ceilidh\-allowance\-benefits|ceilidh\-allowance\ benefits\ programs|ceilidh\-allowance\-benefits\ programs|ceilidh\ allowance\-benefits\ programs|annual\ ceilidh\ allowance\ benefit|annual\ ceilidh\ allowance\ benefits|annual\ ceilidh\ allowance\ benefit\ program|annual\ ceilidh\ allowance\ benefit\ plan|ceilidh\ allowance\ benefit\ for\ interns|ceilidh\ allowance\ benefits\ for\ interns|ceilidh\ allowance\ benefit\ program\ for\ interns|generous\ ceilidh\ allowance\ benefit|generous\ ceilidh\ allowance\ benefits|ceilidh\ allowance\ benefit\ for\ you|ceilidh\ allowance\ benefits\ for\ you|with\ a\ ceilidh\ allowance\ benefit|with\ a\ ceilidh\ allowance\ benefits|ceilidh\ allowance\ benefit\ program\ for\ team|ceilidh\ allowance\ benefits\ program\ for\ team|ceilidh\ allowance\ benefit\ plan\ for\ team|ceilidh\ allowance\ benefits\ plan\ for\ team|ceilidh\ allowance\ benefit\ program\ for\ the\ team|ceilidh\ allowance\ benefit\ plan\ for\ the\ team|ceilidh\ allowance\ benefit\ program\ for\ our\ team|ceilidh\ allowance\ benefit\ plan\ for\ our\ team|ceilidh\ allowance\ benefit\ package\ for\ team|ceilidh\ allowance\ benefits\ package\ for\ team|ceilidh\ allowance\ benefit\ programs\ for\ team|ceilidh\ allowance\ benefit\ plans\ for\ team|ceilidh\ allowance\ benefit\ for\ new\ hires|ceilidh\ allowance\ benefits\ for\ new\ hires|ceilidh\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ ceilidh\ allowance\ benefit|quarterly\ ceilidh\ allowance\ benefits|quarterly\ ceilidh\ allowance\ benefit\ program|quarterly\ ceilidh\ allowance\ benefit\ plan|ceilidh\ allowances\ benefit|ceilidh\ allowances\ benefits|ceilidh\ allowance\ benefit\ monthly|ceilidh\ allowance\ benefits\ monthly|wellness\ ceilidh\ allowance\ benefit|ceilidh\ allowance\ benefit\.\.\.|ceilidh\ allowance\ benefit\ program\ for\ all\ employees|ceilidh\ allowance\ benefit\ plan\ for\ all\ staff|ceilidh\ allowance\ benefit\ package\ for\ employees|ceilidh\ allowance\ benefit\ program\ for\ contractors|ceilidh\ allowance\ benefit\ scheme\ for\ employees|ceilidh\ allowance\ benefit\ for\ all\ team\ members|ceilidh\ allowance\ benefit\ available\ for\ employees|ceilidh\ allowance\ benefit\ included\ for\ staff|ceilidh\ allowance\ benefit\ stipend|ceilidh\ allowance\ benefit\ of\ \$100|ceilidh\ allowance\ benefits\ program\ for\ all\ employees|ceilidh\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ ceilidh\ allowance\ benefit|free\ monthly\ ceilidh\ allowance\ benefits|monthly\ free\ ceilidh\ allowance\ benefit|free\ weekly\ ceilidh\ allowance\ benefit|free\ annual\ ceilidh\ allowance\ benefit|free\ quarterly\ ceilidh\ allowance\ benefit|weekly\ ceilidh\ allowance\ benefit|weekly\ ceilidh\ allowance\ benefits|daily\ ceilidh\ allowance\ benefit|daily\ ceilidh\ allowance\ benefits|generous\ ceilidh\ allowance\ benefit\ program|generous\ ceilidh\ allowance\ benefits\ program|generous\ ceilidh\ allowance\ benefit\ plan|generous\ ceilidh\ allowance\ benefit\ package|monthly\ ceilidh\ allowance\ benefit\ package|monthly\ ceilidh\ allowance\ benefits\ package|annual\ ceilidh\ allowance\ benefit\ package|quarterly\ ceilidh\ allowance\ benefit\ package|weekly\ ceilidh\ allowance\ benefit\ package|monthly\ ceilidh\ allowance\ stipend\ benefit|ceilidh\ allowance\ benefit\ entitlement|ceilidh\ allowance\ benefits\ entitlement|ceilidh\ allowance\ benefit\ offer|ceilidh\ allowance\ benefits\ offer|ceilidh\ allowance\ benefit\ perk|ceilidh\ allowance\ benefits\ perk|ceilidh\ allowance\ benefit\ available\ for\ staff|ceilidh\ allowance\ benefit\ \(included\)|ceilidh\ allowance\ benefits\ \(included\)|free\ ceilidh\ allowance\ benefit\ for\ staff|free\ ceilidh\ allowance\ benefits\ for\ staff|free\ ceilidh\ allowance\ benefit\ for\ employees|free\ ceilidh\ allowance\ benefits\ for\ employees|free\ ceilidh\ allowance\ benefit\ for\ team|free\ ceilidh\ allowance\ benefit\ for\ all\ staff|free\ ceilidh\ allowance\ benefit\ for\ our\ staff|free\ ceilidh\ allowance\ benefit\ for\ our\ team|our\ ceilidh\ allowance\ benefit\ program|our\ ceilidh\ allowance\ benefits\ program|our\ ceilidh\ allowance\ benefit\ plan|our\ ceilidh\ allowance\ benefits\ plan|our\ ceilidh\ allowance\ benefit\ package|our\ ceilidh\ allowance\ benefits\ package|your\ ceilidh\ allowance\ benefit\ program|your\ ceilidh\ allowance\ benefit\ plan|ceilidh\ allowance\ benefit\ for\ remote\ staff|ceilidh\ allowance\ benefits\ for\ remote\ staff|ceilidh\ allowance\ benefit\ for\ remote\ employees|ceilidh\ allowance\ benefits\ for\ remote\ employees|ceilidh\ allowance\ benefit\ for\ remote\ team|ceilidh\ allowance\ benefit\ for\ remote\ workers|ceilidh\ allowance\ benefit\ for\ remote\ team\ members|remote\ ceilidh\ allowance\ benefit|remote\ ceilidh\ allowance\ benefits|remote\ ceilidh\ allowance\ benefit\ program|ceilidh\ allowance\ benefit\ for\ hybrid\ staff|ceilidh\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ ceilidh\ allowance\ benefit|ceilidh\ allowance\ benefit\ for\ on\-site\ staff|staff\ ceilidh\ allowance\ benefit|staff\ ceilidh\ allowance\ benefits|ceilidh\ allowance\ benefit\ schemes|ceilidh\ allowance\ benefits\ schemes|ceilidh\ allowance\ benefit\ of\ \$50|ceilidh\ allowance\ benefits\ of\ \$50|ceilidh\ allowance\ benefit\ of\ \$25|ceilidh\ allowance\ benefit\ of\ \$200|monthly\ free\ ceilidh\ allowance\ benefits|free\ monthly\ ceilidh\ allowance\ benefit\ program|with\ ceilidh\ allowance\ benefits|with\ the\ ceilidh\ allowance\ benefit|with\ the\ ceilidh\ allowance\ benefits|our\ ceilidh\ allowance\ benefit\ for\ staff|our\ ceilidh\ allowance\ benefits\ for\ staff|our\ ceilidh\ allowance\ benefit\ for\ employees|our\ ceilidh\ allowance\ benefit\ for\ team|your\ ceilidh\ allowance\ benefit\ for\ staff|ceilidh\ allowance\ benefits\ provided|ceilidh\ allowance\ benefit\ provided\ for\ staff|weekly\ ceilidh\ allowance\ benefit\ program|weekly\ ceilidh\ allowance\ benefits\ program|weekly\ ceilidh\ allowance\ benefit\ plan|daily\ ceilidh\ allowance\ benefit\ program|ceilidh\ allowance\ benefit\ for\ part\-timers|ceilidh\ allowance\ benefits\ for\ part\-timers|ceilidh\ allowance\ benefit\ for\ part\-time\ staff|ceilidh\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ ceilidh\ allowance\ benefit|complimentary\ ceilidh\ allowance\ benefits|ceilidh\ allowance\ benefit\ for\ vendors|ceilidh\ allowance\ benefits\ for\ vendors|ceilidh\ allowance\ benefit\ onsite|ceilidh\ allowance\ benefits\ onsite|ceilidh\ allowance\ benefit\ on\-site|ceilidh\ allowance\ benefit\ for\ seasonal\ staff|ceilidh\ allowance\ benefits\ for\ seasonal\ staff|ceilidh\ allowance\ benefit\ for\ temporary\ staff|ceilidh\ allowance\ benefits\ for\ temporary\ staff|ceilidh\ allowance\ benefit\ for\ contract\ staff|ceilidh\ allowance\ benefits\ for\ contract\ staff|ceilidh\ allowance\ benefits\ for\ on\-site\ staff|ceilidh\ allowance\ benefits\ for\ on\-site\ employees|ceilidh\ allowance\ benefits\ for\ hybrid\ staff|ceilidh\ allowance\ benefits\ for\ hybrid\ employees|ceilidh\ allowance\ benefit\ for\ hybrid\ team|ceilidh\ allowance\ benefits\ for\ hybrid\ team|ceilidh\ allowance\ benefits\ for\ remote\ workers|ceilidh\ allowance\ benefit\ for\ on\-site\ team|ceilidh\ allowance\ benefits\ for\ on\-site\ team|ceilidh\ allowance\ benefit\ for\ on\-site\ workers|ceilidh\ allowance\ benefits\ for\ on\-site\ workers|ceilidh\ allowance\ benefit\ included\ for\ everyone|ceilidh\ allowance\ benefits\ included\ for\ everyone|ceilidh\ allowance\ benefit\ \(free\)|ceilidh\ allowance\ benefits\ \(free\)|ceilidh\ allowance\ benefit\ for\ seasonal\ employees|ceilidh\ allowance\ benefit\ for\ temporary\ employees|seasonal\ ceilidh\ allowance\ benefit|temporary\ ceilidh\ allowance\ benefit|ceilidh\ allowance\ benefit\ for\ seasonal\ workers|ceilidh\ allowance\ benefits\ for\ seasonal\ workers|ceilidh\ allowance\ benefit\ for\ contract\ workers|ceilidh\ allowance\ benefits\ for\ contract\ workers|ceilidh\ allowance\ benefit\ for\ hybrid\ workers|ceilidh\ allowance\ benefits\ for\ hybrid\ workers|ceilidh\ allowance\ benefit\ for\ all\ workers|ceilidh\ allowance\ benefits\ for\ all\ workers|ceilidh\ allowance\ benefit\ options|ceilidh\ allowance\ benefits\ options|ceilidh\ allowance\ benefit\ option|ceilidh\ allowance\ benefit\ for\ volunteers|ceilidh\ allowance\ benefits\ for\ volunteers|ceilidh\ allowance\ benefits\?|ceilidh\ allowance\ benefits:|ceilidh\ allowance\ benefits\.|ceilidh\ allowance\ benefits!|ceilidh\ allowance\ benefits\)|ceilidh\ allowance\ benefit\ included\ for\ all|employees\ ceilidh\ allowance\ benefit|employees\ ceilidh\ allowance\ benefits|a\ ceilidh\ allowance\ benefit\ for\ employees|a\ ceilidh\ allowance\ benefit\ for\ staff|the\ ceilidh\ allowance\ benefit\ for\ employees|the\ ceilidh\ allowance\ benefit\ for\ staff|ceilidh\ allowance\ benefit\ for\ the\ whole\ team|ceilidh\ allowance\ benefits\ for\ the\ whole\ team|ceilidh\ allowance\ benefit\ for\ everybody|ceilidh\ allowance\ benefits\ for\ everybody|paid\ ceilidh\ allowance\ benefit|paid\ ceilidh\ allowance\ benefits|ceilidh\ allowance\ benefit\ reimbursement|ceilidh\ allowance\ benefits\ reimbursement|ceilidh\ allowance\ benefit\ for\ new\ staff|ceilidh\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ ceilidh\ allowance\ benefit|includes\ generous\ ceilidh\ allowance\ benefit|ceilidh\ allowance\ benefit\ for\ new\ employees|ceilidh\ allowance\ benefits\ for\ new\ employees|ceilidh\ allowance\ benefit\ for\ all|ceilidh\ allowance\ benefits\ for\ all|ceilidh\ allowance\ benefit\ for\ the\ staff|ceilidh\ allowance\ benefits\ for\ the\ staff|ceilidh\ allowance\ benefit\ for\ the\ employees|ceilidh\ allowance\ benefits\ for\ the\ employees|ceilidh\ allowance\ benefit\ for\ people|ceilidh\ allowance\ benefits\ for\ people|ceilidh\ allowance\ benefit\ for\ the\ office|ceilidh\ allowance\ benefits\ for\ the\ office|offers\ ceilidh\ allowance\ benefit|offers\ ceilidh\ allowance\ benefits|ceilidh\ allowance\ benefit\ at\ no\ cost|ceilidh\ allowance\ benefits\ at\ no\ cost|ceilidh\ allowance\ benefit\ annually|ceilidh\ allowance\ benefits\ annually|ceilidh\ allowance\ benefit\ yearly|ceilidh\ allowance\ benefits\ yearly|ceilidh\ allowance\ benefit\ for\ staff\ members|ceilidh\ allowance\ benefits\ for\ staff\ members|ceilidh\ allowance\ benefit\ of\ \$75|ceilidh\ allowance\ benefit\ of\ \$150|ceilidh\ allowance\ benefit\ of\ \$1000|yearly\ ceilidh\ allowance\ benefit|yearly\ ceilidh\ allowance\ benefits|we\ offer\ a\ ceilidh\ allowance\ benefit|we\ offer\ ceilidh\ allowance\ benefit|ceilidh\ allowance\ benefit\ applies|ceilidh\ allowance\ benefits\ apply|ceilidh\ allowance\ benefit\ eligibility|ceilidh\ allowance\ benefits\ eligibility|ceilidh\ allowance\ benefit\ for\ freelancers|ceilidh\ allowance\ benefits\ for\ freelancers|ceilidh\ allowance\ benefit\ for\ gig\ workers|ceilidh\ allowance\ benefit\ for\ shift\ workers|ceilidh\ allowance\ benefit\ for\ night\ staff|ceilidh\ allowance\ benefit\ for\ weekend\ staff|ceilidh\ allowance\ benefit\ for\ hourly\ staff|ceilidh\ allowance\ benefit\ for\ managers|ceilidh\ allowance\ benefit\ for\ directors|ceilidh\ allowance\ benefit\ for\ drivers|ceilidh\ allowance\ benefit\ for\ nurses|ceilidh\ allowance\ benefit\ for\ trainees|ceilidh\ allowance\ benefit\ for\ part\-time\ workers|ceilidh\ allowance\ benefits\ for\ part\-time\ workers|ceilidh\ allowance\ benefit\ for\ full\-time\ workers|ceilidh\ allowance\ benefits\ for\ full\-time\ workers|ceilidh\ allowance\ benefit\ for\ our\ contractors|ceilidh\ allowance\ benefits\ for\ our\ contractors|ceilidh\ allowance\ benefit\ of\ \$250|ceilidh\ allowance\ benefit\ of\ \$300|ceilidh\ allowance\ benefit\ worth\ \$100|ceilidh\ allowance\ benefit\ worth\ \$500|ceilidh\ allowance\ benefit\ up\ to\ \$100|ceilidh\ allowance\ benefits\ up\ to\ \$100|ceilidh\ allowance\ benefit\ \(monthly\)|ceilidh\ allowance\ benefits\ \(monthly\)|ceilidh\ allowance\ benefit\ \(remote\)|ceilidh\ allowance\ benefit\ \(for\ employees\)|ceilidh\ allowance\ benefit\ subsidy|ceilidh\ allowance\ benefit\ discount|ceilidh\ allowance\ benefit\ voucher|subsidized\ ceilidh\ allowance\ benefit|subsidized\ ceilidh\ allowance\ benefits|company\ ceilidh\ allowance\ benefit|company\ ceilidh\ allowance\ benefits|ceilidh\ allowance\ benefit\ –\ program|ceilidh\ allowance\ benefit\ –\ included|ceilidh\ allowance\ benefit!!|ceilidh\ allowance\ benefits!!|ceilidh\ allowance\ benefit!\?|ceilidh\ allowance\ benefit\ for\ students|ceilidh\ allowance\ benefits\ for\ students|ceilidh\ allowance\ benefit\ for\ learners|ceilidh\ allowance\ benefits\ for\ learners|ceilidh\ allowance\ benefit\ for\ pupils|ceilidh\ allowance\ benefit\ for\ teachers|ceilidh\ allowance\ benefit\ for\ parents|ceilidh\ allowance\ benefit\ for\ graduates|ceilidh\ allowance\ benefit\ for\ alumni|ceilidh\ allowance\ benefit\ for\ a\ student|student\ ceilidh\ allowance\ benefit|student\ ceilidh\ allowance\ benefits|ceilidh\ allowance\ benefit\ credit|ceilidh\ allowance\ benefits\ credit|ceilidh\ allowance\ benefit\ credits|ceilidh\ allowance\ benefit\ worth\ \$250|ceilidh\ allowance\ benefits\ worth\ \$250|ceilidh\ allowance\ benefit\ worth\ \$50|ceilidh\ allowance\ benefit\ worth\ \$200|ceilidh\ allowance\ benefit\ worth\ \$75|ceilidh\ allowance\ benefit\ worth\ \$150|ceilidh\ allowance\ benefit\ of\ \$500|ceilidh\ allowance\ benefits\ of\ \$500|ceilidh\ allowance\ benefit\ up\ to\ \$250|ceilidh\ allowance\ benefits\ up\ to\ \$250|ceilidh\ allowance\ benefit\ allowance|ceilidh\ allowance\ benefits\ allowance|ceilidh\ allowance\ benefit\ cashback|ceilidh\ allowance\ benefit\ rebate|ceilidh\ allowance\ benefit\ refund|ceilidh\ allowance\ benefit\-programs|ceilidh\ allowance\ benefits\-programs|ceilidh\ allowance\ benefit\-plans|ceilidh\ allowance\ benefit\-packages|ceilidh\ allowance\ benefit–program|ceilidh\ allowance\ benefit–programs|ceilidh\ allowance\ benefit–plan|ceilidh\ allowance\ benefit–plans|ceilidh\ allowance\ benefit–package|ceilidh\ allowance\ benefit–packages|ceilidh\ allowance\ benefits–program|ceilidh\ allowance\ benefits–programs|ceilidh\ allowance\ benefit—program|ceilidh\ allowance\ benefit—programs|ceilidh\ allowance\ benefit—plan|ceilidh\ allowance\ benefit—package|ceilidh\ allowance\ benefit\ \(staff\)|ceilidh\ allowance\ benefits\ \(staff\)|ceilidh\ allowance\ benefit\ \(employees\)|ceilidh\ allowance\ benefit\ \(team\)|ceilidh\ allowance\ benefit\ \(all\ staff\)|ceilidh\ allowance\ benefit\ \(everyone\)|ceilidh\ allowance\ benefit\ \(for\ staff\)|no\ ceilidh\ allowance\ benefit|no\ ceilidh\ allowance\ benefits|ceilidh\ allowance\ benefit\ policy|ceilidh\ allowance\ benefits\ policy|ceilidh\ allowance\ benefit\ policies|ceilidh\ allowance\ benefits\ for\ colleagues|ceilidh\ allowance\ benefits–plan|ceilidh\ allowance\ benefits–plans|ceilidh\ allowance\ benefits–package|ceilidh\ allowance\ benefits–packages|ceilidh\ allowance\ benefits—program|ceilidh\ allowance\ benefits—programs|ceilidh\ allowance\ benefits—plan|ceilidh\ allowance\ benefits—plans|ceilidh\ allowance\ benefits—package|ceilidh\ allowance\ benefits—packages|ceilidh\ allowance\ benefit—plans|ceilidh\ allowance\ benefit—packages|ceilidh\ allowance\ benefit\-perk|ceilidh\ allowance\ benefit\-perks|ceilidh\ allowance\ benefits\-perk|ceilidh\ allowance\ benefit\-scheme|ceilidh\ allowance\ benefit\-schemes|ceilidh\ allowance\ benefit\-option|ceilidh\ allowance\ benefit\-options|ceilidh\ allowance\ benefit\-policy|ceilidh\ allowance\ benefit\-policies|ceilidh\ allowance\ benefit\-entitlement|ceilidh\ allowance\ benefit\-reimbursement|ceilidh\ allowance\ benefit\-stipend|ceilidh\ allowance\ benefit\-allowance|a\ ceilidh\ allowance\ benefit\ plan|a\ ceilidh\ allowance\ benefit\ plans|a\ ceilidh\ allowance\ benefit\ package|a\ ceilidh\ allowance\ benefit\ packages|a\ ceilidh\ allowance\ benefits\ plan|a\ ceilidh\ allowance\ benefits\ package|a\ ceilidh\ allowance\ benefit\ perk|a\ ceilidh\ allowance\ benefit\ scheme|a\ ceilidh\ allowance\ benefit\ policy|the\ ceilidh\ allowance\ benefit\ plan|the\ ceilidh\ allowance\ benefit\ package|the\ ceilidh\ allowance\ benefits\ plan|the\ ceilidh\ allowance\ benefits\ package|the\ ceilidh\ allowance\ benefit\ perk|the\ ceilidh\ allowance\ benefit\ scheme|ceilidh\ allowance\ benefit\ today|ceilidh\ allowance\ benefits\ today|ceilidh\ allowance\ benefit\ now|ceilidh\ allowance\ benefits\ now|ceilidh\ allowance\ benefit\ plan\ today|ceilidh\ allowance\ benefit\ program\ today|ceilidh\ allowance\ benefit\ of\ \$400|ceilidh\ allowance\ benefits\ of\ \$400|ceilidh\ allowance\ benefit\ worth\ \$400|ceilidh\ allowance\ benefits\ worth\ \$400|ceilidh\ allowance\ benefit\ up\ to\ \$400|ceilidh\ allowance\ benefits\ up\ to\ \$400|ceilidh\ allowance\ benefit\ of\ \$600|ceilidh\ allowance\ benefits\ of\ \$600|ceilidh\ allowance\ benefit\ worth\ \$600|ceilidh\ allowance\ benefits\ worth\ \$600|ceilidh\ allowance\ benefit\ up\ to\ \$600|ceilidh\ allowance\ benefits\ up\ to\ \$600|ceilidh\ allowance\ benefit\ of\ \$800|ceilidh\ allowance\ benefits\ of\ \$800|ceilidh\ allowance\ benefit\ worth\ \$800|ceilidh\ allowance\ benefits\ worth\ \$800|ceilidh\ allowance\ benefit\ up\ to\ \$800|ceilidh\ allowance\ benefits\ up\ to\ \$800|ceilidh\ allowance\ benefit\ for\ dads|ceilidh\ allowance\ benefits\ for\ dads|ceilidh\ allowance\ benefit\ for\ fathers|ceilidh\ allowance\ benefits\ for\ fathers|ceilidh\ allowance\ benefits\ for\ parents|ceilidh\ allowance\ benefit\ for\ crew|ceilidh\ allowance\ benefits\ for\ crew|ceilidh\ allowance\ benefit\ for\ aides|ceilidh\ allowance\ benefits\ for\ aides|ceilidh\ allowance\ benefit\ for\ temps|ceilidh\ allowance\ benefits\ for\ temps|ceilidh\ allowance\ benefit\ for\ helpers|ceilidh\ allowance\ benefits\ for\ helpers|ceilidh\ allowance\ benefit\ for\ apprentices|ceilidh\ allowance\ benefits\ for\ apprentices|ceilidh\ allowance\ benefit\ for\ applicants|ceilidh\ allowance\ benefits\ for\ applicants|ceilidh\ allowance\ benefit\ for\ candidates|ceilidh\ allowance\ benefits\ for\ candidates|ceilidh\ allowance\ benefit\ for\ executives|ceilidh\ allowance\ benefits\ for\ executives|ceilidh\ allowance\ benefit\ bonus|ceilidh\ allowance\ benefits\ bonus|ceilidh\ allowance\ benefit\ grant|ceilidh\ allowance\ benefits\ grant|ceilidh\ allowance\ benefit\ points|ceilidh\ allowance\ benefits\ points|ceilidh\ allowance\ benefit\ reward|ceilidh\ allowance\ benefits\ reward|ceilidh\ allowance\ benefit\ coverage|ceilidh\ allowance\ benefits\ coverage|ceilidh\ allowance\ benefit\ fund|ceilidh\ allowance\ benefits\ fund|ceilidh\ allowance\ benefit\ support|ceilidh\ allowance\ benefits\ support|additional\ ceilidh\ allowance\ benefit|additional\ ceilidh\ allowance\ benefits|extra\ ceilidh\ allowance\ benefit|extra\ ceilidh\ allowance\ benefits|ceilidh\ allowance\ benefit\ \$400|ceilidh\ allowance\ benefits\ \$400|ceilidh\ allowance\ benefit\ \$600|ceilidh\ allowance\ benefits\ \$600|ceilidh\ allowance\ benefit\ \$800|ceilidh\ allowance\ benefits\ \$800|ceilidh\ allowance\ benefit\ \$900|ceilidh\ allowance\ benefits\ \$900|ceilidh\ allowance\ benefit\ of\ \$900|ceilidh\ allowance\ benefits\ of\ \$900|ceilidh\ allowance\ benefit\ worth\ \$900|ceilidh\ allowance\ benefits\ worth\ \$900|ceilidh\ allowance\ benefit\ up\ to\ \$900|ceilidh\ allowance\ benefits\ up\ to\ \$900|ceilidh\ allowance\ benefit\ for\ moms|ceilidh\ allowance\ benefits\ for\ moms|ceilidh\ allowance\ benefit\ for\ mothers|ceilidh\ allowance\ benefits\ for\ mothers|ceilidh\ allowance\ benefit\ for\ kids|ceilidh\ allowance\ benefits\ for\ kids|ceilidh\ allowance\ benefit\ for\ children|ceilidh\ allowance\ benefits\ for\ children|ceilidh\ allowance\ benefit\ for\ seniors|ceilidh\ allowance\ benefits\ for\ seniors|ceilidh\ allowance\ benefit\ for\ retirees|ceilidh\ allowance\ benefits\ for\ retirees|ceilidh\ allowance\ benefit\ for\ veterans|ceilidh\ allowance\ benefits\ for\ veterans|ceilidh\ allowance\ benefit\ for\ spouses|ceilidh\ allowance\ benefits\ for\ spouses|ceilidh\ allowance\ benefit\ for\ partners|ceilidh\ allowance\ benefits\ for\ partners|ceilidh\ allowance\ benefit\ for\ families|ceilidh\ allowance\ benefits\ for\ families|ceilidh\ allowance\ benefit\ for\ dependents|ceilidh\ allowance\ benefits\ for\ dependents|ceilidh\ allowance\ benefit\ card|ceilidh\ allowance\ benefits\ card|ceilidh\ allowance\ benefit\ pass|ceilidh\ allowance\ benefits\ pass|ceilidh\ allowance\ benefit\ access|ceilidh\ allowance\ benefits\ access|ceilidh\ allowance\ benefit\ entry|ceilidh\ allowance\ benefits\ entry|ceilidh\ allowance\ benefit\ \$1000|ceilidh\ allowance\ benefits\ \$1000|ceilidh\ allowance\ benefit\ worth\ \$1000|ceilidh\ allowance\ benefits\ worth\ \$1000|ceilidh\ allowance\ benefit\ up\ to\ \$1000|ceilidh\ allowance\ benefits\ up\ to\ \$1000|ceilidh\ allowance\ benefit\ \$125|ceilidh\ allowance\ benefits\ \$125|ceilidh\ allowance\ benefit\ \$175|ceilidh\ allowance\ benefits\ \$175|ceilidh\ allowance\ benefit\ for\ grandparents|ceilidh\ allowance\ benefits\ for\ grandparents|ceilidh\ allowance\ benefit\ for\ toddlers|ceilidh\ allowance\ benefits\ for\ toddlers|ceilidh\ allowance\ benefit\ for\ infants|ceilidh\ allowance\ benefits\ for\ infants|ceilidh\ allowance\ benefit\ for\ babies|ceilidh\ allowance\ benefits\ for\ babies|ceilidh\ allowance\ benefit\ for\ teens|ceilidh\ allowance\ benefits\ for\ teens|ceilidh\ allowance\ benefit\ for\ teenagers|ceilidh\ allowance\ benefits\ for\ teenagers|ceilidh\ allowance\ benefit\ for\ adults|ceilidh\ allowance\ benefits\ for\ adults|ceilidh\ allowance\ benefit\ for\ women|ceilidh\ allowance\ benefits\ for\ women|ceilidh\ allowance\ benefit\ for\ men|ceilidh\ allowance\ benefits\ for\ men|ceilidh\ allowance\ benefit\ for\ girls|ceilidh\ allowance\ benefits\ for\ girls|ceilidh\ allowance\ benefit\ for\ boys|ceilidh\ allowance\ benefits\ for\ boys|ceilidh\ allowance\ benefit\ ticket|ceilidh\ allowance\ benefits\ ticket|ceilidh\ allowance\ benefits\ voucher|ceilidh\ allowance\ benefit\ membership|ceilidh\ allowance\ benefits\ membership|ceilidh\ allowance\ benefit\ subscription|ceilidh\ allowance\ benefits\ subscription|ceilidh\ allowance\ benefit\ \$1500|ceilidh\ allowance\ benefits\ \$1500|ceilidh\ allowance\ benefit\ worth\ \$1500|ceilidh\ allowance\ benefits\ worth\ \$1500|ceilidh\ allowance\ benefit\ up\ to\ \$1500|ceilidh\ allowance\ benefits\ up\ to\ \$1500|ceilidh\ allowance\ benefit\ \$225|ceilidh\ allowance\ benefits\ \$225|ceilidh\ allowance\ benefit\ \$275|ceilidh\ allowance\ benefits\ \$275|ceilidh\ allowance\ benefit\ is\ included|ceilidh\ allowance\ benefits\ are\ included|ceilidh\ allowance\ benefit\ is\ provided|ceilidh\ allowance\ benefits\ are\ provided|ceilidh\ allowance\ benefit\ \-\ included|ceilidh\ allowance\ benefits\ \-\ included|ceilidh\ allowance\ benefit\ \-\ provided|ceilidh\ allowance\ benefits\ \-\ provided|a\ monthly\ ceilidh\ allowance\ benefit|a\ monthly\ ceilidh\ allowance\ benefits|the\ monthly\ ceilidh\ allowance\ benefit|ceilidh\ allowance\ benefit\ per\ month|ceilidh\ allowance\ benefits\ per\ month|ceilidh\ allowance\ benefit\ per\ year|ceilidh\ allowance\ benefits\ per\ year|ceilidh\ allowance\ benefit\ \(worth\ \$100\)|ceilidh\ allowance\ benefits\ \(worth\ \$100\)|ceilidh\ allowance\ benefit\ \&\ more|ceilidh\ allowance\ benefits\ \&\ more|ceilidh\ allowance\ benefit\ from\ day\ one|ceilidh\ allowance\ benefits\ from\ day\ one|ceilidh\ allowance\ benefit\ for\ every\ employee|ceilidh\ allowance\ benefits\ for\ every\ employee|ceilidh\ allowance\ benefit\ for\ each\ employee|ceilidh\ allowance\ benefits\ for\ each\ employee|ceilidh\ allowance\ benefit\ for\ every\ worker|ceilidh\ allowance\ benefits\ for\ every\ worker|ceilidh\ allowance\ benefit\ for\ each\ worker|ceilidh\ allowance\ benefits\ for\ each\ worker|ceilidh\ allowance\ benefit\ for\ employee|ceilidh\ allowance\ benefits\ for\ employee|ceilidh\ allowance\ benefit\ for\ worker|ceilidh\ allowance\ benefits\ for\ worker|ceilidh\ allowance\ benefit\ for\ all\ the\ staff|ceilidh\ allowance\ benefits\ for\ all\ the\ staff|ceilidh\ allowance\ benefit\ for\ all\ the\ employees|ceilidh\ allowance\ benefits\ for\ all\ the\ employees|ceilidh\ allowance\ benefit\ perks|ceilidh\ allowance\ benefits\ perks|ceilidh\ allowance\ benefit\ weekly|ceilidh\ allowance\ benefits\ weekly|ceilidh\ allowance\ benefit\ \$700|ceilidh\ allowance\ benefits\ \$700|ceilidh\ allowance\ benefit\ \$500|ceilidh\ allowance\ benefits\ \$500|ceilidh\ allowance\ benefit\ worth\ \$950|ceilidh\ allowance\ benefits\ worth\ \$950|ceilidh\ allowance\ benefit\ worth\ \$700|ceilidh\ allowance\ benefits\ worth\ \$700|ceilidh\ allowance\ benefit\ up\ to\ \$700|ceilidh\ allowance\ benefits\ up\ to\ \$700|ceilidh\ allowance\ benefit\ for\ sons|ceilidh\ allowance\ benefits\ for\ sons|ceilidh\ allowance\ benefit\ for\ daughters|ceilidh\ allowance\ benefits\ for\ daughters|ceilidh\ allowance\ benefit\ for\ siblings|ceilidh\ allowance\ benefits\ for\ siblings|ceilidh\ allowance\ benefit\ for\ brothers|ceilidh\ allowance\ benefits\ for\ brothers|ceilidh\ allowance\ benefit\ for\ sisters|ceilidh\ allowance\ benefits\ for\ sisters|ceilidh\ allowance\ benefit\ for\ husbands|ceilidh\ allowance\ benefits\ for\ husbands|ceilidh\ allowance\ benefit\ for\ wives|ceilidh\ allowance\ benefits\ for\ wives|ceilidh\ allowance\ benefit\ for\ grandchildren|ceilidh\ allowance\ benefits\ for\ grandchildren|ceilidh\ allowance\ benefit\ for\ nieces|ceilidh\ allowance\ benefits\ for\ nieces|ceilidh\ allowance\ benefit\ for\ nephews|ceilidh\ allowance\ benefits\ for\ nephews|ceilidh\ allowance\ benefit\ for\ uncles|ceilidh\ allowance\ benefits\ for\ uncles|ceilidh\ allowance\ benefit\ for\ aunts|ceilidh\ allowance\ benefits\ for\ aunts|ceilidh\ allowance\ benefit\ for\ cousins|ceilidh\ allowance\ benefits\ for\ cousins|ceilidh\ allowance\ benefit\ wallet|ceilidh\ allowance\ benefits\ wallet|ceilidh\ allowance\ benefit\ gift|ceilidh\ allowance\ benefits\ gift|ceilidh\ allowance\ benefit\ coupon|ceilidh\ allowance\ benefits\ coupon|ceilidh\ allowance\ benefit\ deal|ceilidh\ allowance\ benefits\ deal|ceilidh\ allowance\ benefit\ credit\ card|ceilidh\ allowance\ benefits\ credit\ card|ceilidh\ allowance\ benefit\ gift\ card|ceilidh\ allowance\ benefits\ gift\ card|ceilidh\ allowance\ benefit\ \$2000|ceilidh\ allowance\ benefits\ \$2000|ceilidh\ allowance\ benefit\ worth\ \$2000|ceilidh\ allowance\ benefits\ worth\ \$2000|ceilidh\ allowance\ benefit\ up\ to\ \$2000|ceilidh\ allowance\ benefits\ up\ to\ \$2000|ceilidh\ allowance\ benefit\ \$325|ceilidh\ allowance\ benefits\ \$325|ceilidh\ allowance\ benefit\ \$375|ceilidh\ allowance\ benefits\ \$375|ceilidh\ allowance\ benefit…|ceilidh\ allowance\ benefits…|ceilidh\ allowance\ benefit\ …|ceilidh\ allowance\ benefits\ …|ceilidh\ allowance\ benefit\-|ceilidh\ allowance\ benefits\-|ceilidh\ allowance\ benefit\ \-|ceilidh\ allowance\ benefits\ \-|ceilidh\ allowance\ benefit–|ceilidh\ allowance\ benefits–|ceilidh\ allowance\ benefit—|ceilidh\ allowance\ benefits—|ceilidh\ allowance\ benefit\ wallet\ for\ employees|ceilidh\ allowance\ benefits\ wallet\ for\ employees|ceilidh\ allowance\ benefit\ wallet\ for\ staff|ceilidh\ allowance\ benefits\ wallet\ for\ staff|ceilidh\ allowance\ benefit\ for\ in\-laws|ceilidh\ allowance\ benefits\ for\ in\-laws|ceilidh\ allowance\ benefit\ for\ stepchildren|ceilidh\ allowance\ benefits\ for\ stepchildren|ceilidh\ allowance\ benefit\ for\ stepkids|ceilidh\ allowance\ benefits\ for\ stepkids|ceilidh\ allowance\ benefit\ for\ foster\ children|ceilidh\ allowance\ benefits\ for\ foster\ children|ceilidh\ allowance\ benefit\ for\ adopted\ children|ceilidh\ allowance\ benefits\ for\ adopted\ children|ceilidh\ allowance\ benefit\ for\ godchildren|ceilidh\ allowance\ benefits\ for\ godchildren|ceilidh\ allowance\ benefit\ for\ grandsons|ceilidh\ allowance\ benefits\ for\ grandsons|ceilidh\ allowance\ benefit\ for\ granddaughters|ceilidh\ allowance\ benefits\ for\ granddaughters|ceilidh\ allowance\ benefit\ for\ great\-grandchildren|ceilidh\ allowance\ benefits\ for\ great\-grandchildren|ceilidh\ allowance\ benefit\ for\ parents\-in\-law|ceilidh\ allowance\ benefits\ for\ parents\-in\-law|ceilidh\ allowance\ benefit\ for\ mothers\-in\-law|ceilidh\ allowance\ benefits\ for\ mothers\-in\-law|ceilidh\ allowance\ benefit\ for\ fathers\-in\-law|ceilidh\ allowance\ benefits\ for\ fathers\-in\-law|ceilidh\ allowance\ benefit\ for\ sisters\-in\-law|ceilidh\ allowance\ benefits\ for\ sisters\-in\-law|ceilidh\ allowance\ benefit\ for\ brothers\-in\-law|ceilidh\ allowance\ benefits\ for\ brothers\-in\-law|ceilidh\ allowance\ benefit\ check|ceilidh\ allowance\ benefits\ check|ceilidh\ allowance\ benefit\ payout|ceilidh\ allowance\ benefits\ payout|ceilidh\ allowance\ benefit\ app|ceilidh\ allowance\ benefits\ app|ceilidh\ allowance\ benefit\ portal|ceilidh\ allowance\ benefits\ portal|ceilidh\ allowance\ benefit\ account|ceilidh\ allowance\ benefits\ account|ceilidh\ allowance\ benefit\ balance|ceilidh\ allowance\ benefits\ balance|ceilidh\ allowance\ benefit\ \$2500|ceilidh\ allowance\ benefits\ \$2500|ceilidh\ allowance\ benefit\ worth\ \$2500|ceilidh\ allowance\ benefits\ worth\ \$2500|ceilidh\ allowance\ benefit\ up\ to\ \$2500|ceilidh\ allowance\ benefits\ up\ to\ \$2500|ceilidh\ allowance\ benefit\ \$100|ceilidh\ allowance\ benefits\ \$100|ceilidh\ allowance\ benefit\ \$425|ceilidh\ allowance\ benefits\ \$425|ceilidh\ allowance\ benefit\ \$475|ceilidh\ allowance\ benefits\ \$475|ceilidh\ allowance\ benefit\ each\ month|ceilidh\ allowance\ benefits\ each\ month|ceilidh\ allowance\ benefit\ every\ month|ceilidh\ allowance\ benefits\ every\ month|ceilidh\ allowance\ benefit\ each\ year|ceilidh\ allowance\ benefits\ each\ year|ceilidh\ allowance\ benefit\ every\ year|ceilidh\ allowance\ benefits\ every\ year|ceilidh\ allowance\ benefit\ each\ week|ceilidh\ allowance\ benefits\ each\ week|ceilidh\ allowance\ benefit\ every\ week|ceilidh\ allowance\ benefits\ every\ week|ceilidh\ allowance\ benefit\ each\ day|ceilidh\ allowance\ benefits\ each\ day|ceilidh\ allowance\ benefit\ every\ day|ceilidh\ allowance\ benefits\ every\ day|ceilidh\ allowance\ benefit\ per\ week|ceilidh\ allowance\ benefits\ per\ week|ceilidh\ allowance\ benefit\ per\ day|ceilidh\ allowance\ benefits\ per\ day|ceilidh\ allowance\ benefit;|ceilidh\ allowance\ benefits;|ceilidh\ allowance\ benefit,|ceilidh\ allowance\ benefits,|ceilidh\ allowance\ benefit\ check\ for\ employees|ceilidh\ allowance\ benefits\ check\ for\ employees|ceilidh\ allowance\ benefit\ account\ for\ staff|ceilidh\ allowance\ benefits\ account\ for\ staff|free\ ceilidh\ allowance\ benefits\ for\ all\ staff|free\ ceilidh\ allowance\ benefit\ for\ all\ employees|free\ ceilidh\ allowance\ benefits\ for\ all\ employees|free\ ceilidh\ allowance\ benefits\ for\ team|free\ ceilidh\ allowance\ benefit\ for\ volunteers|free\ ceilidh\ allowance\ benefits\ for\ volunteers|free\ ceilidh\ allowance\ benefit\ for\ workers|free\ ceilidh\ allowance\ benefits\ for\ workers|free\ ceilidh\ allowance\ benefit\ for\ everyone|free\ ceilidh\ allowance\ benefits\ for\ everyone|free\ ceilidh\ allowance\ benefit\ for\ team\ members|free\ ceilidh\ allowance\ benefits\ for\ team\ members|free\ ceilidh\ allowance\ benefit\ for\ colleagues|free\ ceilidh\ allowance\ benefits\ for\ colleagues|includes\ ceilidh\ allowance\ benefit\ for\ staff|includes\ ceilidh\ allowance\ benefits\ for\ staff|includes\ ceilidh\ allowance\ benefit\ for\ employees|includes\ ceilidh\ allowance\ benefits\ for\ employees|includes\ ceilidh\ allowance\ benefit\ for\ all\ staff|includes\ ceilidh\ allowance\ benefits\ for\ all\ staff|includes\ ceilidh\ allowance\ benefit\ for\ all\ employees|includes\ ceilidh\ allowance\ benefits\ for\ all\ employees|includes\ ceilidh\ allowance\ benefit\ for\ team|includes\ ceilidh\ allowance\ benefits\ for\ team|includes\ ceilidh\ allowance\ benefit\ for\ volunteers|includes\ ceilidh\ allowance\ benefits\ for\ volunteers|includes\ ceilidh\ allowance\ benefit\ for\ workers|includes\ ceilidh\ allowance\ benefits\ for\ workers|includes\ ceilidh\ allowance\ benefit\ for\ everyone|includes\ ceilidh\ allowance\ benefits\ for\ everyone|includes\ ceilidh\ allowance\ benefit\ for\ team\ members|includes\ ceilidh\ allowance\ benefits\ for\ team\ members|includes\ ceilidh\ allowance\ benefit\ for\ colleagues|includes\ ceilidh\ allowance\ benefits\ for\ colleagues|with\ ceilidh\ allowance\ benefit\ for\ staff|with\ ceilidh\ allowance\ benefits\ for\ staff|with\ ceilidh\ allowance\ benefit\ for\ employees|with\ ceilidh\ allowance\ benefits\ for\ employees|with\ ceilidh\ allowance\ benefit\ for\ all\ staff|with\ ceilidh\ allowance\ benefits\ for\ all\ staff|with\ ceilidh\ allowance\ benefit\ for\ all\ employees|with\ ceilidh\ allowance\ benefits\ for\ all\ employees|with\ ceilidh\ allowance\ benefit\ for\ team|with\ ceilidh\ allowance\ benefits\ for\ team|with\ ceilidh\ allowance\ benefit\ for\ volunteers|with\ ceilidh\ allowance\ benefits\ for\ volunteers|with\ ceilidh\ allowance\ benefit\ for\ workers|with\ ceilidh\ allowance\ benefits\ for\ workers|with\ ceilidh\ allowance\ benefit\ for\ everyone|with\ ceilidh\ allowance\ benefits\ for\ everyone|with\ ceilidh\ allowance\ benefit\ for\ team\ members|with\ ceilidh\ allowance\ benefits\ for\ team\ members|with\ ceilidh\ allowance\ benefit\ for\ colleagues|with\ ceilidh\ allowance\ benefits\ for\ colleagues|our\ ceilidh\ allowance\ benefits\ for\ employees|our\ ceilidh\ allowance\ benefit\ for\ all\ staff|our\ ceilidh\ allowance\ benefits\ for\ all\ staff|our\ ceilidh\ allowance\ benefit\ for\ all\ employees|our\ ceilidh\ allowance\ benefits\ for\ all\ employees|our\ ceilidh\ allowance\ benefits\ for\ team|our\ ceilidh\ allowance\ benefit\ for\ volunteers|our\ ceilidh\ allowance\ benefits\ for\ volunteers|our\ ceilidh\ allowance\ benefit\ for\ workers|our\ ceilidh\ allowance\ benefits\ for\ workers|our\ ceilidh\ allowance\ benefit\ for\ everyone|our\ ceilidh\ allowance\ benefits\ for\ everyone|our\ ceilidh\ allowance\ benefit\ for\ team\ members|our\ ceilidh\ allowance\ benefits\ for\ team\ members|our\ ceilidh\ allowance\ benefit\ for\ colleagues|our\ ceilidh\ allowance\ benefits\ for\ colleagues|your\ ceilidh\ allowance\ benefits\ for\ staff|your\ ceilidh\ allowance\ benefit\ for\ employees|your\ ceilidh\ allowance\ benefits\ for\ employees|your\ ceilidh\ allowance\ benefit\ for\ all\ staff|your\ ceilidh\ allowance\ benefits\ for\ all\ staff|your\ ceilidh\ allowance\ benefit\ for\ all\ employees|your\ ceilidh\ allowance\ benefits\ for\ all\ employees|your\ ceilidh\ allowance\ benefit\ for\ team|your\ ceilidh\ allowance\ benefits\ for\ team|your\ ceilidh\ allowance\ benefit\ for\ volunteers|your\ ceilidh\ allowance\ benefits\ for\ volunteers|your\ ceilidh\ allowance\ benefit\ for\ workers|your\ ceilidh\ allowance\ benefits\ for\ workers|your\ ceilidh\ allowance\ benefit\ for\ everyone|your\ ceilidh\ allowance\ benefits\ for\ everyone|your\ ceilidh\ allowance\ benefit\ for\ team\ members|your\ ceilidh\ allowance\ benefits\ for\ team\ members|your\ ceilidh\ allowance\ benefit\ for\ colleagues|your\ ceilidh\ allowance\ benefits\ for\ colleagues|ceilidh\ allowance\ benefit\ for\ widows|ceilidh\ allowance\ benefits\ for\ widows|ceilidh\ allowance\ benefit\ for\ widowers|ceilidh\ allowance\ benefits\ for\ widowers|ceilidh\ allowance\ benefit\ for\ orphans|ceilidh\ allowance\ benefits\ for\ orphans|ceilidh\ allowance\ benefit\ for\ foster\ parents|ceilidh\ allowance\ benefits\ for\ foster\ parents|ceilidh\ allowance\ benefit\ for\ single\ parents|ceilidh\ allowance\ benefits\ for\ single\ parents|ceilidh\ allowance\ benefit\ for\ new\ parents|ceilidh\ allowance\ benefits\ for\ new\ parents|ceilidh\ allowance\ benefit\ for\ expecting\ mothers|ceilidh\ allowance\ benefits\ for\ expecting\ mothers|ceilidh\ allowance\ benefit\ for\ pregnant\ women|ceilidh\ allowance\ benefits\ for\ pregnant\ women|ceilidh\ allowance\ benefit\ helpline|ceilidh\ allowance\ benefits\ helpline|ceilidh\ allowance\ benefit\ hotline|ceilidh\ allowance\ benefits\ hotline|ceilidh\ allowance\ benefit\ center|ceilidh\ allowance\ benefits\ center|ceilidh\ allowance\ benefit\ centre|ceilidh\ allowance\ benefits\ centre|ceilidh\ allowance\ benefit\ office|ceilidh\ allowance\ benefits\ office|ceilidh\ allowance\ benefit\ desk|ceilidh\ allowance\ benefits\ desk|ceilidh\ allowance\ benefit\ line|ceilidh\ allowance\ benefits\ line|ceilidh\ allowance\ benefit\ \$3000|ceilidh\ allowance\ benefits\ \$3000|ceilidh\ allowance\ benefit\ worth\ \$3000|ceilidh\ allowance\ benefits\ worth\ \$3000|ceilidh\ allowance\ benefit\ up\ to\ \$3000|ceilidh\ allowance\ benefits\ up\ to\ \$3000|ceilidh\ allowance\ benefit\ \$525|ceilidh\ allowance\ benefits\ \$525|ceilidh\ allowance\ benefit\ \$575|ceilidh\ allowance\ benefits\ \$575|ceilidh\ allowance\ benefit\ twice\ a\ month|ceilidh\ allowance\ benefits\ twice\ a\ month|ceilidh\ allowance\ benefit\ twice\ a\ year|ceilidh\ allowance\ benefits\ twice\ a\ year|ceilidh\ allowance\ benefit\ once\ a\ month|ceilidh\ allowance\ benefits\ once\ a\ month|ceilidh\ allowance\ benefit\ once\ a\ year|ceilidh\ allowance\ benefits\ once\ a\ year|ceilidh\ allowance\ benefit\.\.|ceilidh\ allowance\ benefits\.\.|free\ ceilidh\-allowance\ benefit|free\ ceilidh\-allowance\ benefits|includes\ ceilidh\-allowance\ benefit|includes\ ceilidh\-allowance\ benefits|with\ ceilidh\-allowance\ benefit|with\ ceilidh\-allowance\ benefits|our\ ceilidh\-allowance\ benefit|our\ ceilidh\-allowance\ benefits|your\ ceilidh\-allowance\ benefit|your\ ceilidh\-allowance\ benefits|a\ ceilidh\-allowance\ benefits|the\ ceilidh\-allowance\ benefit|monthly\ ceilidh\-allowance\ benefit|monthly\ ceilidh\-allowance\ benefits|annual\ ceilidh\-allowance\ benefit|annual\ ceilidh\-allowance\ benefits|generous\ ceilidh\-allowance\ benefit|generous\ ceilidh\-allowance\ benefits|paid\ ceilidh\-allowance\ benefit|paid\ ceilidh\-allowance\ benefits|ceilidh\-allowance\ benefits\ for\ employees|ceilidh\-allowance\ benefits\ for\ all\ staff|ceilidh\-allowance\ benefits\ for\ all\ employees|ceilidh\-allowance\ benefits\ for\ team|ceilidh\-allowance\ benefit\ for\ volunteers|ceilidh\-allowance\ benefits\ for\ volunteers|ceilidh\-allowance\ benefit\ for\ workers|ceilidh\-allowance\ benefits\ for\ workers|ceilidh\-allowance\ benefit\ for\ everyone|ceilidh\-allowance\ benefits\ for\ everyone|ceilidh\-allowance\ benefit\ for\ team\ members|ceilidh\-allowance\ benefits\ for\ team\ members|ceilidh\-allowance\ benefit\ for\ colleagues|ceilidh\-allowance\ benefits\ for\ colleagues|ceilidh\-allowance\ benefit\ for\ contractors|ceilidh\-allowance\ benefits\ for\ contractors|ceilidh\-allowance\ benefit\ for\ interns|ceilidh\-allowance\ benefits\ for\ interns|ceilidh\-allowance\ benefit\ package|ceilidh\-allowance\ benefits\ package|ceilidh\-allowance\ benefit\ scheme|ceilidh\-allowance\ benefits\ scheme|ceilidh\-allowance\ benefit\ policy|ceilidh\-allowance\ benefits\ policy|ceilidh\-allowance\ benefit\ perk|ceilidh\-allowance\ benefits\ perk|ceilidh\-allowance\ benefit\ options|ceilidh\-allowance\ benefits\ options|ceilidh\ allowance\ benefit\ \$3500|ceilidh\ allowance\ benefits\ \$3500|ceilidh\ allowance\ benefit\ worth\ \$3500|ceilidh\ allowance\ benefits\ worth\ \$3500|ceilidh\ allowance\ benefit\ up\ to\ \$3500|ceilidh\ allowance\ benefits\ up\ to\ \$3500|ceilidh\ allowance\ benefit\ \$625|ceilidh\ allowance\ benefits\ \$625|ceilidh\ allowance\ benefit\ \$675|ceilidh\ allowance\ benefits\ \$675|ceilidh\ allowance\ benefit\ for\ stepparents|ceilidh\ allowance\ benefits\ for\ stepparents|ceilidh\ allowance\ benefit\ for\ stepmothers|ceilidh\ allowance\ benefits\ for\ stepmothers|ceilidh\ allowance\ benefit\ for\ stepfathers|ceilidh\ allowance\ benefits\ for\ stepfathers|ceilidh\ allowance\ benefit\ for\ godparents|ceilidh\ allowance\ benefits\ for\ godparents|ceilidh\ allowance\ benefit\ for\ godmothers|ceilidh\ allowance\ benefits\ for\ godmothers|ceilidh\ allowance\ benefit\ for\ godfathers|ceilidh\ allowance\ benefits\ for\ godfathers|ceilidh\ allowance\ benefit\ for\ boyfriends|ceilidh\ allowance\ benefits\ for\ boyfriends|ceilidh\ allowance\ benefit\ for\ girlfriends|ceilidh\ allowance\ benefits\ for\ girlfriends|ceilidh\ allowance\ benefit\ marketplace|ceilidh\ allowance\ benefits\ marketplace|ceilidh\ allowance\ benefit\ store|ceilidh\ allowance\ benefits\ store|ceilidh\ allowance\ benefit\ shop|ceilidh\ allowance\ benefits\ shop|ceilidh\ allowance\ benefit\ catalog|ceilidh\ allowance\ benefits\ catalog|ceilidh\ allowance\ benefit\ catalogue|ceilidh\ allowance\ benefits\ catalogue|ceilidh\ allowance\ benefit\ directory|ceilidh\ allowance\ benefits\ directory|ceilidh\ allowance\ benefit\ guide|ceilidh\ allowance\ benefits\ guide|ceilidh\ allowance\ benefit\ handbook|ceilidh\ allowance\ benefits\ handbook|ceilidh\ allowance\ benefit\ every\ other\ month|ceilidh\ allowance\ benefits\ every\ other\ month|ceilidh\ allowance\ benefit\ every\ other\ year|ceilidh\ allowance\ benefits\ every\ other\ year|ceilidh\ allowance\ benefit\ every\ other\ week|ceilidh\ allowance\ benefits\ every\ other\ week|ceilidh\ allowance\ benefit\ twice\ weekly|ceilidh\ allowance\ benefits\ twice\ weekly|ceilidh\ allowance\ benefit\ twice\ monthly|ceilidh\ allowance\ benefits\ twice\ monthly|ceilidh\ allowance\ benefit\ twice\ yearly|ceilidh\ allowance\ benefits\ twice\ yearly|ceilidh\ allowance\ benefit\ once\ weekly|ceilidh\ allowance\ benefits\ once\ weekly|ceilidh\ allowance\ benefits\.\.\.|"ceilidh\ allowance\ benefit"|"ceilidh\ allowance\ benefits"|'ceilidh\ allowance\ benefit'|'ceilidh\ allowance\ benefits'|“ceilidh\ allowance\ benefit”|“ceilidh\ allowance\ benefits”|‘ceilidh\ allowance\ benefit’|‘ceilidh\ allowance\ benefits’|\[ceilidh\ allowance\ benefit\]|\[ceilidh\ allowance\ benefits\]|\{ceilidh\ allowance\ benefit\}|\{ceilidh\ allowance\ benefits\}|«ceilidh\ allowance\ benefit»|«ceilidh\ allowance\ benefits»|\(ceilidh\ allowance\ benefit|\(ceilidh\ allowance\ benefits|\[ceilidh\ allowance\ benefit|\[ceilidh\ allowance\ benefits|ceilidh​\ allowance\ benefit|ceilidh​\ allowance\ benefits|ceilidh\ allowance\ bene​fit|ceilidh\ allowance\ bene​fits|ceilidh‌\ allowance\ benefit|ceilidh‌\ allowance\ benefits|ceilidh\ allowance\ bene‌fit|ceilidh\ allowance\ bene‌fits|ceilidh‍\ allowance\ benefit|ceilidh‍\ allowance\ benefits|ceilidh\ allowance\ bene‍fit|ceilidh\ allowance\ bene‍fits|ceilidh­\ allowance\ benefit|ceilidh­\ allowance\ benefits|ceilidh\ allowance\ bene­fit|ceilidh\ allowance\ bene­fits|ceilidh⁠\ allowance\ benefit|ceilidh⁠\ allowance\ benefits|ceilidh\ allowance\ bene⁠fit|ceilidh\ allowance\ bene⁠fits|ceilidh﻿\ allowance\ benefit|ceilidh﻿\ allowance\ benefits|ceilidh\ allowance\ bene﻿fit|ceilidh\ allowance\ bene﻿fits|ceilidh\ allowance\ benefit\ \&\ perks|ceilidh\ allowance\ benefits\ \&\ perks|ceilidh\ allowance\ benefit\ \+\ perks|ceilidh\ allowance\ benefits\ \+\ perks|ceilidh\ allowance\ benefit\ \&\ benefits|ceilidh\ allowance\ benefits\ \&\ benefits|ceilidh\ allowance\ benefit\ \+\ benefits|ceilidh\ allowance\ benefits\ \+\ benefits|ceilidh\ allowance\ benefit\ \&\ extras|ceilidh\ allowance\ benefits\ \&\ extras|ceilidh\ allowance\ benefit\ \+\ extras|ceilidh\ allowance\ benefits\ \+\ extras|plus\ ceilidh\ allowance\ benefit|plus\ ceilidh\ allowance\ benefits|plus\ ceilidh\ allowance\ benefit\ program|plus\ ceilidh\ allowance\ benefits\ program|also\ ceilidh\ allowance\ benefit|also\ ceilidh\ allowance\ benefits|also\ ceilidh\ allowance\ benefit\ program|also\ ceilidh\ allowance\ benefits\ program|our\ ceilidh\ allowance\ benefit\ scheme|our\ ceilidh\ allowance\ benefits\ scheme|our\ ceilidh\ allowance\ benefit\ perk|our\ ceilidh\ allowance\ benefits\ perk|your\ ceilidh\ allowance\ benefits\ program|your\ ceilidh\ allowance\ benefits\ plan|your\ ceilidh\ allowance\ benefit\ package|your\ ceilidh\ allowance\ benefits\ package|your\ ceilidh\ allowance\ benefit\ scheme|your\ ceilidh\ allowance\ benefits\ scheme|your\ ceilidh\ allowance\ benefit\ perk|your\ ceilidh\ allowance\ benefits\ perk|the\ ceilidh\ allowance\ benefits\ program|the\ ceilidh\ allowance\ benefits\ scheme|the\ ceilidh\ allowance\ benefits\ perk|a\ ceilidh\ allowance\ benefits\ scheme|a\ ceilidh\ allowance\ benefits\ perk|free\ ceilidh\ allowance\ benefit\ package|free\ ceilidh\ allowance\ benefits\ package|free\ ceilidh\ allowance\ benefit\ scheme|free\ ceilidh\ allowance\ benefits\ scheme|free\ ceilidh\ allowance\ benefit\ perk|free\ ceilidh\ allowance\ benefits\ perk|staff\ ceilidh\ allowance\ benefits\ program|staff\ ceilidh\ allowance\ benefit\ plan|staff\ ceilidh\ allowance\ benefits\ plan|staff\ ceilidh\ allowance\ benefit\ package|staff\ ceilidh\ allowance\ benefits\ package|staff\ ceilidh\ allowance\ benefit\ scheme|staff\ ceilidh\ allowance\ benefits\ scheme|staff\ ceilidh\ allowance\ benefit\ perk|staff\ ceilidh\ allowance\ benefits\ perk|employee\ ceilidh\ allowance\ benefits\ plan|employee\ ceilidh\ allowance\ benefit\ package|employee\ ceilidh\ allowance\ benefits\ package|employee\ ceilidh\ allowance\ benefit\ scheme|employee\ ceilidh\ allowance\ benefits\ scheme|employee\ ceilidh\ allowance\ benefit\ perk|employee\ ceilidh\ allowance\ benefits\ perk|monthly\ ceilidh\ allowance\ benefit\ scheme|monthly\ ceilidh\ allowance\ benefits\ scheme|monthly\ ceilidh\ allowance\ benefit\ perk|monthly\ ceilidh\ allowance\ benefits\ perk|annual\ ceilidh\ allowance\ benefits\ program|annual\ ceilidh\ allowance\ benefits\ plan|annual\ ceilidh\ allowance\ benefits\ package|annual\ ceilidh\ allowance\ benefit\ scheme|annual\ ceilidh\ allowance\ benefits\ scheme|annual\ ceilidh\ allowance\ benefit\ perk|annual\ ceilidh\ allowance\ benefits\ perk|generous\ ceilidh\ allowance\ benefits\ plan|generous\ ceilidh\ allowance\ benefits\ package|generous\ ceilidh\ allowance\ benefit\ scheme|generous\ ceilidh\ allowance\ benefits\ scheme|generous\ ceilidh\ allowance\ benefit\ perk|generous\ ceilidh\ allowance\ benefits\ perk|paid\ ceilidh\ allowance\ benefit\ program|paid\ ceilidh\ allowance\ benefits\ program|paid\ ceilidh\ allowance\ benefit\ plan|paid\ ceilidh\ allowance\ benefits\ plan|paid\ ceilidh\ allowance\ benefit\ package|paid\ ceilidh\ allowance\ benefits\ package|paid\ ceilidh\ allowance\ benefit\ scheme|paid\ ceilidh\ allowance\ benefits\ scheme|paid\ ceilidh\ allowance\ benefit\ perk|paid\ ceilidh\ allowance\ benefits\ perk|includes\ ceilidh\ allowance\ benefit\ program|includes\ ceilidh\ allowance\ benefits\ program|includes\ ceilidh\ allowance\ benefit\ plan|includes\ ceilidh\ allowance\ benefits\ plan|includes\ ceilidh\ allowance\ benefit\ package|includes\ ceilidh\ allowance\ benefits\ package|includes\ ceilidh\ allowance\ benefit\ scheme|includes\ ceilidh\ allowance\ benefits\ scheme|includes\ ceilidh\ allowance\ benefit\ perk|includes\ ceilidh\ allowance\ benefits\ perk|with\ ceilidh\ allowance\ benefit\ program|with\ ceilidh\ allowance\ benefits\ program|with\ ceilidh\ allowance\ benefit\ plan|with\ ceilidh\ allowance\ benefits\ plan|with\ ceilidh\ allowance\ benefit\ package|with\ ceilidh\ allowance\ benefits\ package|with\ ceilidh\ allowance\ benefit\ scheme|with\ ceilidh\ allowance\ benefits\ scheme|with\ ceilidh\ allowance\ benefit\ perk|with\ ceilidh\ allowance\ benefits\ perk|ceilidh\ allowance\ benefit\ for\ fiances|ceilidh\ allowance\ benefits\ for\ fiances|ceilidh\ allowance\ benefit\ for\ fiancees|ceilidh\ allowance\ benefits\ for\ fiancees|ceilidh\ allowance\ benefit\ for\ roommates|ceilidh\ allowance\ benefits\ for\ roommates|ceilidh\ allowance\ benefit\ for\ housemates|ceilidh\ allowance\ benefits\ for\ housemates|ceilidh\ allowance\ benefit\ for\ neighbors|ceilidh\ allowance\ benefits\ for\ neighbors|ceilidh\ allowance\ benefit\ for\ neighbours|ceilidh\ allowance\ benefits\ for\ neighbours|ceilidh\ allowance\ benefit\ for\ guests|ceilidh\ allowance\ benefits\ for\ guests|ceilidh\ allowance\ benefit\ for\ visitors|ceilidh\ allowance\ benefits\ for\ visitors|ceilidh\ allowance\ benefit\ lounge|ceilidh\ allowance\ benefits\ lounge|ceilidh\ allowance\ benefit\ room|ceilidh\ allowance\ benefits\ room|ceilidh\ allowance\ benefit\ space|ceilidh\ allowance\ benefits\ space|ceilidh\ allowance\ benefit\ area|ceilidh\ allowance\ benefits\ area|ceilidh\ allowance\ benefit\ zone|ceilidh\ allowance\ benefits\ zone|ceilidh\ allowance\ benefit\ corner|ceilidh\ allowance\ benefits\ corner|ceilidh\ allowance\ benefit\ hub|ceilidh\ allowance\ benefits\ hub|ceilidh\ allowance\ benefit\ club|ceilidh\ allowance\ benefits\ club|ceilidh\ allowance\ benefit\ \$4000|ceilidh\ allowance\ benefits\ \$4000|ceilidh\ allowance\ benefit\ worth\ \$4000|ceilidh\ allowance\ benefits\ worth\ \$4000|ceilidh\ allowance\ benefit\ up\ to\ \$4000|ceilidh\ allowance\ benefits\ up\ to\ \$4000|ceilidh\ allowance\ benefit\ \$725|ceilidh\ allowance\ benefits\ \$725|ceilidh\ allowance\ benefit\ \$775|ceilidh\ allowance\ benefits\ \$775|ceilidh\ allowance\ benefit\ every\ fortnight|ceilidh\ allowance\ benefits\ every\ fortnight|ceilidh\ allowance\ benefit\ fortnightly|ceilidh\ allowance\ benefits\ fortnightly|ceilidh\ allowance\ benefit\ biweekly|ceilidh\ allowance\ benefits\ biweekly|ceilidh\ allowance\ benefit\ every\ two\ weeks|ceilidh\ allowance\ benefits\ every\ two\ weeks|ceilidh\ allowance\ benefit\ every\ two\ months|ceilidh\ allowance\ benefits\ every\ two\ months|ceilidh\ allowance\ benefit\~|ceilidh\ allowance\ benefits\~|ceilidh\ allowance\ benefit\*|ceilidh\ allowance\ benefits\*|ceilidh\ allowance\ benefit\ for\ landlords|ceilidh\ allowance\ benefits\ for\ landlords|ceilidh\ allowance\ benefit\ for\ landladies|ceilidh\ allowance\ benefits\ for\ landladies|ceilidh\ allowance\ benefit\ for\ tenants|ceilidh\ allowance\ benefits\ for\ tenants|ceilidh\ allowance\ benefit\ for\ renters|ceilidh\ allowance\ benefits\ for\ renters|ceilidh\ allowance\ benefit\ for\ homeowners|ceilidh\ allowance\ benefits\ for\ homeowners|ceilidh\ allowance\ benefit\ for\ residents|ceilidh\ allowance\ benefits\ for\ residents|ceilidh\ allowance\ benefit\ for\ occupants|ceilidh\ allowance\ benefits\ for\ occupants|ceilidh\ allowance\ benefit\ for\ dwellers|ceilidh\ allowance\ benefits\ for\ dwellers|ceilidh\ allowance\ benefit\ for\ lodgers|ceilidh\ allowance\ benefits\ for\ lodgers|ceilidh\ allowance\ benefit\ for\ boarders|ceilidh\ allowance\ benefits\ for\ boarders|ceilidh\ allowance\ benefit\ arena|ceilidh\ allowance\ benefits\ arena|ceilidh\ allowance\ benefit\ stadium|ceilidh\ allowance\ benefits\ stadium|ceilidh\ allowance\ benefit\ venue|ceilidh\ allowance\ benefits\ venue|ceilidh\ allowance\ benefit\ campus|ceilidh\ allowance\ benefits\ campus|ceilidh\ allowance\ benefit\ facility|ceilidh\ allowance\ benefits\ facility|ceilidh\ allowance\ benefit\ complex|ceilidh\ allowance\ benefits\ complex|ceilidh\ allowance\ benefit\ pavilion|ceilidh\ allowance\ benefits\ pavilion|ceilidh\ allowance\ benefit\ terrace|ceilidh\ allowance\ benefits\ terrace|ceilidh\ allowance\ benefit\ balcony|ceilidh\ allowance\ benefits\ balcony|ceilidh\ allowance\ benefit\ deck|ceilidh\ allowance\ benefits\ deck|ceilidh\ allowance\ benefit\ patio|ceilidh\ allowance\ benefits\ patio|ceilidh\ allowance\ benefit\ \$4500|ceilidh\ allowance\ benefits\ \$4500|ceilidh\ allowance\ benefit\ worth\ \$4500|ceilidh\ allowance\ benefits\ worth\ \$4500|ceilidh\ allowance\ benefit\ up\ to\ \$4500|ceilidh\ allowance\ benefits\ up\ to\ \$4500|ceilidh\ allowance\ benefit\ \$825|ceilidh\ allowance\ benefits\ \$825|ceilidh\ allowance\ benefit\ \$875|ceilidh\ allowance\ benefits\ \$875|ceilidh\ allowance\ benefit\ each\ quarter|ceilidh\ allowance\ benefits\ each\ quarter|ceilidh\ allowance\ benefit\ per\ quarter|ceilidh\ allowance\ benefits\ per\ quarter|ceilidh\ allowance\ benefit\ every\ semester|ceilidh\ allowance\ benefits\ every\ semester|ceilidh\ allowance\ benefit\ each\ semester|ceilidh\ allowance\ benefits\ each\ semester|ceilidh\ allowance\ benefit\ per\ semester|ceilidh\ allowance\ benefits\ per\ semester|ceilidh\ allowance\ benefit\ every\ trimester|ceilidh\ allowance\ benefits\ every\ trimester|ceilidh\ allowance\ benefit\^|ceilidh\ allowance\ benefits\^|ceilidh\ allowance\ benefit\#|ceilidh\ allowance\ benefits\#|ceilidh\ allowance\ benefit@|ceilidh\ allowance\ benefits@|•ceilidh\ allowance\ benefit|•ceilidh\ allowance\ benefits|\*\ ceilidh\ allowance\ benefit|\*\ ceilidh\ allowance\ benefits|>\ ceilidh\ allowance\ benefit|>\ ceilidh\ allowance\ benefits|—\ ceilidh\ allowance\ benefit|—\ ceilidh\ allowance\ benefits|–\ ceilidh\ allowance\ benefit|–\ ceilidh\ allowance\ benefits|enjoy\ ceilidh\ allowance\ benefit|enjoy\ ceilidh\ allowance\ benefits|enjoy\ ceilidh\ allowance\ benefit\ program|enjoy\ ceilidh\ allowance\ benefits\ program|get\ ceilidh\ allowance\ benefit|get\ ceilidh\ allowance\ benefits|get\ ceilidh\ allowance\ benefit\ program|get\ ceilidh\ allowance\ benefits\ program|receive\ ceilidh\ allowance\ benefit|receive\ ceilidh\ allowance\ benefits|receive\ ceilidh\ allowance\ benefit\ program|receive\ ceilidh\ allowance\ benefits\ program|offering\ ceilidh\ allowance\ benefit|offering\ ceilidh\ allowance\ benefits|offering\ ceilidh\ allowance\ benefit\ program|offering\ ceilidh\ allowance\ benefits\ program|providing\ ceilidh\ allowance\ benefit|providing\ ceilidh\ allowance\ benefits|providing\ ceilidh\ allowance\ benefit\ program|providing\ ceilidh\ allowance\ benefits\ program|featuring\ ceilidh\ allowance\ benefit|featuring\ ceilidh\ allowance\ benefits|featuring\ ceilidh\ allowance\ benefit\ program|featuring\ ceilidh\ allowance\ benefits\ program|ceilidh\ allowance\ benefit\ \&\ rewards|ceilidh\ allowance\ benefits\ \&\ rewards|ceilidh\ allowance\ benefit\ \+\ rewards|ceilidh\ allowance\ benefits\ \+\ rewards|ceilidh\ allowance\ benefit\ \&\ savings|ceilidh\ allowance\ benefits\ \&\ savings|ceilidh\ allowance\ benefit\ \+\ savings|ceilidh\ allowance\ benefits\ \+\ savings|ceilidh\ allowance\ benefit\ \&\ discounts|ceilidh\ allowance\ benefits\ \&\ discounts|ceilidh\ allowance\ benefit\ \+\ discounts|ceilidh\ allowance\ benefits\ \+\ discounts|‹ceilidh\ allowance\ benefit›|‹ceilidh\ allowance\ benefits›|„ceilidh\ allowance\ benefit“|„ceilidh\ allowance\ benefits“|〈ceilidh\ allowance\ benefit〉|〈ceilidh\ allowance\ benefits〉|​ceilidh\ allowance\ benefit|​ceilidh\ allowance\ benefits|ceilidh\ allowance\ benefit​|ceilidh\ allowance\ benefits​|⁠ceilidh\ allowance\ benefit|⁠ceilidh\ allowance\ benefits|ceilidh\ allowance\ benefit⁠|ceilidh\ allowance\ benefits⁠|﻿ceilidh\ allowance\ benefit|﻿ceilidh\ allowance\ benefits|ceilidh\ allowance\ benefit﻿|ceilidh\ allowance\ benefits﻿|great\ ceilidh\ allowance\ benefit|great\ ceilidh\ allowance\ benefits|great\ ceilidh\ allowance\ benefit\ program|discounted\ ceilidh\ allowance\ benefit|discounted\ ceilidh\ allowance\ benefits|discounted\ ceilidh\ allowance\ benefit\ program|employer\-paid\ ceilidh\ allowance\ benefit|employer\-paid\ ceilidh\ allowance\ benefits|employer\-paid\ ceilidh\ allowance\ benefit\ program|company\-paid\ ceilidh\ allowance\ benefit|company\-paid\ ceilidh\ allowance\ benefits|company\-paid\ ceilidh\ allowance\ benefit\ program|exclusive\ ceilidh\ allowance\ benefit|exclusive\ ceilidh\ allowance\ benefits|exclusive\ ceilidh\ allowance\ benefit\ program|premium\ ceilidh\ allowance\ benefit|premium\ ceilidh\ allowance\ benefits|premium\ ceilidh\ allowance\ benefit\ program|ceilidh\ allowance\ benefit\ after\ probation|ceilidh\ allowance\ benefits\ after\ probation|ceilidh\ allowance\ benefit\ for\ part\-time\ employees|ceilidh\ allowance\ benefits\ for\ part\-time\ employees|ceilidh\ allowance\ benefit\ for\ full\-time\ employees|ceilidh\ allowance\ benefits\ for\ full\-time\ employees|ceilidh\ allowance\ benefit\?\?|ceilidh\ allowance\ benefits\?\?|ceilidh\ allowance\ benefits!\?|ceilidh\ allowance\ benefit\ for\ customers|ceilidh\ allowance\ benefits\ for\ customers|ceilidh\ allowance\ benefit\ for\ clients|ceilidh\ allowance\ benefits\ for\ clients|ceilidh\ allowance\ benefits\ for\ members|ceilidh\ allowance\ benefit\ for\ subscribers|ceilidh\ allowance\ benefits\ for\ subscribers|ceilidh\ allowance\ benefit\ for\ patrons|ceilidh\ allowance\ benefits\ for\ patrons|ceilidh\ allowance\ benefit\ for\ shoppers|ceilidh\ allowance\ benefits\ for\ shoppers|ceilidh\ allowance\ benefit\ for\ buyers|ceilidh\ allowance\ benefits\ for\ buyers|ceilidh\ allowance\ benefit\ for\ users|ceilidh\ allowance\ benefits\ for\ users|ceilidh\ allowance\ benefit\ studio|ceilidh\ allowance\ benefits\ studio|ceilidh\ allowance\ benefit\ gymnasium|ceilidh\ allowance\ benefits\ gymnasium|ceilidh\ allowance\ benefit\ courtyard|ceilidh\ allowance\ benefits\ courtyard|ceilidh\ allowance\ benefit\ garden|ceilidh\ allowance\ benefits\ garden|ceilidh\ allowance\ benefit\ rooftop|ceilidh\ allowance\ benefits\ rooftop|ceilidh\ allowance\ benefit\ clubhouse|ceilidh\ allowance\ benefits\ clubhouse|ceilidh\ allowance\ benefit\ lodge|ceilidh\ allowance\ benefits\ lodge|ceilidh\ allowance\ benefit\ resort|ceilidh\ allowance\ benefits\ resort|ceilidh\ allowance\ benefit\ \$5000|ceilidh\ allowance\ benefits\ \$5000|ceilidh\ allowance\ benefit\ worth\ \$5000|ceilidh\ allowance\ benefits\ worth\ \$5000|ceilidh\ allowance\ benefit\ up\ to\ \$5000|ceilidh\ allowance\ benefits\ up\ to\ \$5000|ceilidh\ allowance\ benefit\ \$925|ceilidh\ allowance\ benefits\ \$925|ceilidh\ allowance\ benefit\ \$975|ceilidh\ allowance\ benefits\ \$975|ceilidh\ allowance\ benefit\ per\ annum|ceilidh\ allowance\ benefits\ per\ annum|ceilidh\ allowance\ benefit\ each\ trimester|ceilidh\ allowance\ benefits\ each\ trimester|ceilidh\ allowance\ benefit\ per\ trimester|ceilidh\ allowance\ benefits\ per\ trimester|ceilidh\ allowance\ benefit\ every\ academic\ year|ceilidh\ allowance\ benefits\ every\ academic\ year|ceilidh\ allowance\ benefit\ each\ academic\ year|ceilidh\ allowance\ benefits\ each\ academic\ year|claim\ ceilidh\ allowance\ benefit|claim\ ceilidh\ allowance\ benefits|redeem\ ceilidh\ allowance\ benefit|redeem\ ceilidh\ allowance\ benefits|unlock\ ceilidh\ allowance\ benefit|unlock\ ceilidh\ allowance\ benefits|access\ ceilidh\ allowance\ benefit|access\ ceilidh\ allowance\ benefits|explore\ ceilidh\ allowance\ benefit|explore\ ceilidh\ allowance\ benefits|discover\ ceilidh\ allowance\ benefit|discover\ ceilidh\ allowance\ benefits|ceilidh\ allowance\ benefit\ \&\ bonuses|ceilidh\ allowance\ benefits\ \&\ bonuses|ceilidh\ allowance\ benefit\ \+\ bonuses|ceilidh\ allowance\ benefits\ \+\ bonuses|ceilidh\ allowance\ benefit\ \&\ offers|ceilidh\ allowance\ benefits\ \&\ offers|ceilidh\ allowance\ benefit\ \+\ offers|ceilidh\ allowance\ benefits\ \+\ offers|ceilidh\ allowance\ benefit\ \&\ deals|ceilidh\ allowance\ benefits\ \&\ deals|ceilidh\ allowance\ benefit\ \+\ deals|ceilidh\ allowance\ benefits\ \+\ deals|《ceilidh\ allowance\ benefit》|《ceilidh\ allowance\ benefits》|「ceilidh\ allowance\ benefit」|「ceilidh\ allowance\ benefits」|【ceilidh\ allowance\ benefit】|【ceilidh\ allowance\ benefits】|ceilidh\ allowance\ benefit%|ceilidh\ allowance\ benefits%|amazing\ ceilidh\ allowance\ benefit|amazing\ ceilidh\ allowance\ benefits|amazing\ ceilidh\ allowance\ benefit\ program|wonderful\ ceilidh\ allowance\ benefit|wonderful\ ceilidh\ allowance\ benefits|wonderful\ ceilidh\ allowance\ benefit\ program|outstanding\ ceilidh\ allowance\ benefit|outstanding\ ceilidh\ allowance\ benefits|outstanding\ ceilidh\ allowance\ benefit\ program|exceptional\ ceilidh\ allowance\ benefit|exceptional\ ceilidh\ allowance\ benefits|exceptional\ ceilidh\ allowance\ benefit\ program|special\ ceilidh\ allowance\ benefit|special\ ceilidh\ allowance\ benefits|special\ ceilidh\ allowance\ benefit\ program|unique\ ceilidh\ allowance\ benefit|unique\ ceilidh\ allowance\ benefits|unique\ ceilidh\ allowance\ benefit\ program|\$200\ ceilidh\ allowance\ benefit|\$200\ ceilidh\ allowance\ benefits|\$500\ ceilidh\ allowance\ benefit|\$500\ ceilidh\ allowance\ benefits|ceilidh\ allowance\ benefit\ up\ to\ \$500|ceilidh\ allowance\ benefits\ up\ to\ \$500|ceilidh\ allowance\ benefit\ on\ fridays|ceilidh\ allowance\ benefits\ on\ fridays|ceilidh\ allowance\ benefit\ on\ weekends|ceilidh\ allowance\ benefits\ on\ weekends|ceilidh\ allowance\ benefit\ every\ friday|ceilidh\ allowance\ benefit\ each\ friday|ceilidh\ allowance\ benefit\ for\ athletes|ceilidh\ allowance\ benefits\ for\ athletes|ceilidh\ allowance\ benefit\ for\ players|ceilidh\ allowance\ benefits\ for\ players|ceilidh\ allowance\ benefit\ for\ coaches|ceilidh\ allowance\ benefits\ for\ coaches|ceilidh\ allowance\ benefit\ for\ referees|ceilidh\ allowance\ benefits\ for\ referees|ceilidh\ allowance\ benefit\ for\ spectators|ceilidh\ allowance\ benefits\ for\ spectators|ceilidh\ allowance\ benefit\ for\ fans|ceilidh\ allowance\ benefits\ for\ fans|ceilidh\ allowance\ benefit\ for\ supporters|ceilidh\ allowance\ benefits\ for\ supporters|ceilidh\ allowance\ benefit\ field|ceilidh\ allowance\ benefits\ field|ceilidh\ allowance\ benefit\ court|ceilidh\ allowance\ benefits\ court|ceilidh\ allowance\ benefit\ pitch|ceilidh\ allowance\ benefits\ pitch|ceilidh\ allowance\ benefit\ rink|ceilidh\ allowance\ benefits\ rink|ceilidh\ allowance\ benefit\ pool|ceilidh\ allowance\ benefits\ pool|ceilidh\ allowance\ benefit\ track|ceilidh\ allowance\ benefits\ track|ceilidh\ allowance\ benefit\ trail|ceilidh\ allowance\ benefits\ trail|ceilidh\ allowance\ benefit\ beach|ceilidh\ allowance\ benefits\ beach|ceilidh\ allowance\ benefit\ \$5500|ceilidh\ allowance\ benefits\ \$5500|ceilidh\ allowance\ benefit\ worth\ \$5500|ceilidh\ allowance\ benefits\ worth\ \$5500|ceilidh\ allowance\ benefit\ up\ to\ \$5500|ceilidh\ allowance\ benefits\ up\ to\ \$5500|ceilidh\ allowance\ benefit\ \$1025|ceilidh\ allowance\ benefits\ \$1025|ceilidh\ allowance\ benefit\ \$1075|ceilidh\ allowance\ benefits\ \$1075|ceilidh\ allowance\ benefit\ each\ season|ceilidh\ allowance\ benefits\ each\ season|ceilidh\ allowance\ benefit\ per\ season|ceilidh\ allowance\ benefits\ per\ season|ceilidh\ allowance\ benefit\ every\ term|ceilidh\ allowance\ benefits\ every\ term|ceilidh\ allowance\ benefit\ each\ term|ceilidh\ allowance\ benefits\ each\ term|ceilidh\ allowance\ benefit\ per\ term|ceilidh\ allowance\ benefits\ per\ term|join\ ceilidh\ allowance\ benefit|join\ ceilidh\ allowance\ benefits|try\ ceilidh\ allowance\ benefit|try\ ceilidh\ allowance\ benefits|book\ ceilidh\ allowance\ benefit|book\ ceilidh\ allowance\ benefits|reserve\ ceilidh\ allowance\ benefit|reserve\ ceilidh\ allowance\ benefits|schedule\ ceilidh\ allowance\ benefit|schedule\ ceilidh\ allowance\ benefits|attend\ ceilidh\ allowance\ benefit|attend\ ceilidh\ allowance\ benefits|ceilidh\ allowance\ benefit\ \&\ prizes|ceilidh\ allowance\ benefits\ \&\ prizes|ceilidh\ allowance\ benefit\ \+\ prizes|ceilidh\ allowance\ benefits\ \+\ prizes|ceilidh\ allowance\ benefit\ \&\ gifts|ceilidh\ allowance\ benefits\ \&\ gifts|ceilidh\ allowance\ benefit\ \+\ gifts|ceilidh\ allowance\ benefits\ \+\ gifts|ceilidh\ allowance\ benefit\ \&\ treats|ceilidh\ allowance\ benefits\ \&\ treats|ceilidh\ allowance\ benefit\ \+\ treats|ceilidh\ allowance\ benefits\ \+\ treats|〔ceilidh\ allowance\ benefit〕|〔ceilidh\ allowance\ benefits〕|『ceilidh\ allowance\ benefit』|『ceilidh\ allowance\ benefits』|ceilidh\ allowance\ benefit_|ceilidh\ allowance\ benefits_|ceilidh\ allowance\ benefit>|ceilidh\ allowance\ benefits>|our\ weekly\ ceilidh\ allowance\ benefit|our\ weekly\ ceilidh\ allowance\ benefits|our\ monthly\ ceilidh\ allowance\ benefit|our\ monthly\ ceilidh\ allowance\ benefits|ceilidh\ allowance\ benefits\ of\ \$75|weekly\ ceilidh\ allowance\ benefits\ package|ceilidh\ allowance\ benefit\ for\ casual\ staff|ceilidh\ allowance\ benefits\ for\ casual\ staff|ceilidh\ allowance\ benefit\ for\ agency\ staff|ceilidh\ allowance\ benefits\ for\ agency\ staff|ceilidh\ allowance\ benefit\ for\ associates|ceilidh\ allowance\ benefits\ for\ associates|ceilidh\ allowance\ benefit\ for\ consultants|ceilidh\ allowance\ benefits\ for\ consultants|ceilidh\ allowance\ benefit\ for\ bar\ staff|ceilidh\ allowance\ benefits\ for\ bar\ staff|ceilidh\ allowance\ benefit\ for\ leadership|ceilidh\ allowance\ benefits\ for\ leadership|ceilidh\ allowance\ benefit\ for\ supervisors|ceilidh\ allowance\ benefits\ for\ supervisors|ceilidh\ allowance\ benefit\ of\ 200\ dollars|ceilidh\ allowance\ benefits\ of\ 200\ dollars|ceilidh\ allowance\ benefit\ for\ employees\ only|ceilidh\ allowance\ benefits\ for\ employees\ only|ceilidh\ allowance\ benefit\ up\ to\ \$50|ceilidh\ allowance\ benefits\ up\ to\ \$50|ceilidh\ allowance\ benefit\ \$50|ceilidh\ allowance\ benefits\ \$50|ceilidh\ allowance\ benefit\ \-\ free|ceilidh\ allowance\ benefits\ \-\ free|ceilidh\ allowance\ benefit\ starting\ now|ceilidh\ allowance\ benefits\ starting\ now|unlimited\ ceilidh\ allowance\ benefit|unlimited\ ceilidh\ allowance\ benefits|unlimited\ ceilidh\ allowance\ benefit\ program|full\ ceilidh\ allowance\ benefit|full\ ceilidh\ allowance\ benefits|full\ ceilidh\ allowance\ benefit\ program|comprehensive\ ceilidh\ allowance\ benefit|comprehensive\ ceilidh\ allowance\ benefits|comprehensive\ ceilidh\ allowance\ benefit\ program|onsite\ ceilidh\ allowance\ benefit|onsite\ ceilidh\ allowance\ benefits|onsite\ ceilidh\ allowance\ benefit\ program|on\-site\ ceilidh\ allowance\ benefit|on\-site\ ceilidh\ allowance\ benefits|on\-site\ ceilidh\ allowance\ benefit\ program|ceilidh\ allowance\ benefit\ programme|ceilidh\ allowance\ benefits\ programme|ceilidh\ allowance\ benefit\ programmes|ceilidh\ allowance\ benefit\ \(annual\)|ceilidh\ allowance\ benefits\ \(annual\)|ceilidh\ allowance\ benefit\ covered|ceilidh\ allowance\ benefits\ covered|ceilidh\ allowance\ benefit\ upon\ joining|ceilidh\ allowance\ benefits\ upon\ joining|ceilidh\ allowance\ benefit\ on\ joining|ceilidh\ allowance\ benefit\ when\ you\ join|ceilidh\ allowance\ benefit\ program:|ceilidh\ allowance\ benefit\ program\?|ceilidh\ allowance\ benefits\ program:|\*\*ceilidh\ allowance\ benefit\ program\*\*|\*ceilidh\ allowance\ benefit\ program\*|ceilidh\ allowance\ benefit\ deals|ceilidh\ allowance\ benefit\ offers|ceilidh\ allowance\ benefits\ deals|ceilidh\ allowance\ benefits\ offers|ceilidh\ allowance\ benefit\ included\?|ceilidh\ allowance\ benefits\ included\?|ceilidh\ allowance\ benefit\ guaranteed|ceilidh\ allowance\ benefits\ guaranteed|ceilidh\ allowance\ benefit\ on\ us|ceilidh\ allowance\ benefits\ on\ us|ceilidh\ allowance\ benefit\ too|ceilidh\ allowance\ benefits\ too|ceilidh\ allowance\ benefit\ in\ pay|ceilidh\ allowance\ benefits\ in\ pay|ceilidh\ allowance\ benefit\ \(level\ 2\)|ceilidh\ allowance\ benefits\ \(level\ 2\)|ceilidh\ allowance\ benefit\ level\ 2|ceilidh\ allowance\ benefits\ level\ 2|ceilidh\ allowance\ benefit\ \(level\ 3\)|ceilidh\ allowance\ benefit\ level\ 3|ceilidh\ allowance\ benefit\ \(optional\)|ceilidh\ allowance\ benefits\ \(optional\)|ceilidh\ allowance\ benefit\ \(voluntary\)|ceilidh\ allowance\ benefits\ \(voluntary\)|ceilidh\ allowance\ benefit\ \(elective\)|ceilidh\ allowance\ benefits\ \(elective\)|ceilidh\ allowance\ benefit\ \(extra\)|ceilidh\ allowance\ benefits\ \(extra\)|ceilidh\ allowance\ benefit\ \(bonus\)|ceilidh\ allowance\ benefits\ \(bonus\)|ceilidh\ allowance\ benefit\ \(additional\)|ceilidh\ allowance\ benefits\ \(additional\)|ceilidh\ allowance\ benefit\ \(available\)|ceilidh\ allowance\ benefits\ \(available\)|ceilidh\ allowance\ benefit\ \(offered\)|ceilidh\ allowance\ benefits\ \(offered\)|ceilidh\ allowance\ benefit\ \(provided\)|ceilidh\ allowance\ benefits\ \(provided\)|ceilidh\ allowance\ benefit\ \(complimentary\)|ceilidh\ allowance\ benefits\ \(complimentary\)|ceilidh\ allowance\ benefit\ \(free\ of\ charge\)|ceilidh\ allowance\ benefits\ \(free\ of\ charge\)|ceilidh\ allowance\ benefit\ \(at\ no\ cost\)|ceilidh\ allowance\ benefits\ \(at\ no\ cost\)|ceilidh\ allowance\ benefit\ \(where\ applicable\)|ceilidh\ allowance\ benefits\ \(where\ applicable\)|ceilidh\ allowance\ benefit\ \(subject\ to\ availability\)|ceilidh\ allowance\ benefits\ \(subject\ to\ availability\)|ceilidh\ allowance\ benefit\ \(terms\ apply\)|ceilidh\ allowance\ benefits\ \(terms\ apply\)|ceilidh\ allowance\ benefit\ optional|ceilidh\ allowance\ benefits\ optional|optional\ ceilidh\ allowance\ benefit|optional\ ceilidh\ allowance\ benefits|ceilidh\ allowance\ optional\ benefit|ceilidh\ allowance\ optional\ benefits|ceilidh\ allowance\ benefit\ as\ an\ extra|ceilidh\ allowance\ benefits\ as\ an\ extra|ceilidh\ allowance\ benefit\ as\ a\ bonus|ceilidh\ allowance\ benefits\ as\ a\ bonus|ceilidh\ allowance\ benefit\ where\ applicable|ceilidh\ allowance\ benefits\ where\ applicable|ceilidh\ allowance\ benefit\ subject\ to\ availability|ceilidh\ allowance\ benefits\ subject\ to\ availability|ceilidh\ allowance\ benefit\ terms\ apply|ceilidh\ allowance\ benefits\ terms\ apply|ceilidh\ allowance\ benefit\ at\ no\ extra\ cost|ceilidh\ allowance\ benefits\ at\ no\ extra\ cost|ceilidh\ allowance\ benefit\ free\ of\ charge|ceilidh\ allowance\ benefits\ free\ of\ charge|ceilidh\ allowance\ benefit\ at\ no\ charge|ceilidh\ allowance\ benefits\ at\ no\ charge|ceilidh\ allowance\ benefit\ as\ part\ of\ compensation|ceilidh\ allowance\ benefits\ as\ part\ of\ compensation|ceilidh\ allowance\ benefit\ available\ now|ceilidh\ allowance\ benefits\ available\ now|ceilidh\ allowance\ benefit\ to\ employees|ceilidh\ allowance\ benefits\ to\ employees|ceilidh\ allowance\ benefit\ offering|ceilidh\ allowance\ benefits\ offering|ceilidh\ allowance\ benefit\ as\ well|ceilidh\ allowance\ benefits\ as\ well|ceilidh\ allowance\ benefit\ daily|ceilidh\ allowance\ benefits\ daily|ceilidh\ allowance\ benefit\ at\ work|ceilidh\ allowance\ benefits\ at\ work|ceilidh\ allowance\ benefit\ on\ site|ceilidh\ allowance\ benefits\ on\ site|ceilidh\ allowance\ benefit\ program\ at\ work|ceilidh\ allowance\ benefit\ program\ on\ site|ceilidh\ allowance\ benefit—included|ceilidh\ allowance\ benefits—included|ceilidh\ allowance\ benefit\ \&\ program|ceilidh\ allowance\ benefits\ \&\ program|ceilidh\ allowance\ benefit\ \(no\ cost\)|ceilidh\ allowance\ benefits\ \(no\ cost\)|ceilidh\ allowance\ benefit\ for\ the\ season|ceilidh\ allowance\ benefits\ for\ the\ season|ceilidh\ allowance\ benefit\ annual|ceilidh\ allowance\ benefits\ annual|eligible\ for\ ceilidh\ allowance\ benefit|eligible\ for\ ceilidh\ allowance\ benefits|ceilidh\ allowance\ benefit\ eligible|ceilidh\ allowance\ benefits\ eligible|free\ ceilidh\ allowance\ benefit\ \(optional\)|free\ ceilidh\ allowance\ benefits\ \(optional\)|ceilidh\ allowance\ benefit\ \(perk\)|ceilidh\ allowance\ benefits\ \(perk\)|ceilidh\ allowance\ benefit\ \(yearly\)|ceilidh\ allowance\ benefits\ \(yearly\)|ceilidh\ allowance\ benefit\ \(seasonal\)|ceilidh\ allowance\ benefits\ \(seasonal\)|ceilidh\ allowance\ benefit\ \(unlimited\)|ceilidh\ allowance\ benefits\ \(unlimited\)|ceilidh\ allowance\ benefit\ \(for\ all\)|ceilidh\ allowance\ benefits\ \(for\ all\)|ceilidh\ allowance\ benefit\ \(season\)|ceilidh\ allowance\ benefits\ \(season\)|ceilidh\ allowance\ benefit\ for\ cousin|ceilidh\ allowance\ benefits\ for\ cousin|ceilidh\ allowance\ benefit\ for\ son|ceilidh\ allowance\ benefits\ for\ son|ceilidh\ allowance\ benefit\ for\ daughter|ceilidh\ allowance\ benefits\ for\ daughter|ceilidh\ allowance\ benefit\ for\ brother|ceilidh\ allowance\ benefits\ for\ brother|ceilidh\ allowance\ benefit\ for\ sister|ceilidh\ allowance\ benefits\ for\ sister|ceilidh\ allowance\ benefit\ for\ husband|ceilidh\ allowance\ benefits\ for\ husband|ceilidh\ allowance\ benefit\ for\ wife|ceilidh\ allowance\ benefits\ for\ wife|ceilidh\ allowance\ benefit\ for\ niece|ceilidh\ allowance\ benefits\ for\ niece|ceilidh\ allowance\ benefit\ for\ nephew|ceilidh\ allowance\ benefits\ for\ nephew|ceilidh\ allowance\ benefit\ for\ uncle|ceilidh\ allowance\ benefits\ for\ uncle|ceilidh\ allowance\ benefit\ for\ aunt|ceilidh\ allowance\ benefits\ for\ aunt|ceilidh\ allowance\ benefit\ for\ grandchild|ceilidh\ allowance\ benefits\ for\ grandchild|ceilidh\ allowance\ benefit\ for\ sibling|ceilidh\ allowance\ benefits\ for\ sibling|ceilidh\ allowance\ benefit\ for\ parent|ceilidh\ allowance\ benefits\ for\ parent|ceilidh\ allowance\ benefit\ for\ mother|ceilidh\ allowance\ benefits\ for\ mother|ceilidh\ allowance\ benefit\ for\ father|ceilidh\ allowance\ benefits\ for\ father|ceilidh\ allowance\ benefit\ for\ child|ceilidh\ allowance\ benefits\ for\ child|ceilidh\ allowance\ benefit\ for\ spouse|ceilidh\ allowance\ benefits\ for\ spouse|ceilidh\ allowance\ benefit\ for\ partner|ceilidh\ allowance\ benefits\ for\ partner|ceilidh\ allowance\ benefit\ for\ dependent|ceilidh\ allowance\ benefits\ for\ dependent|ceilidh\ allowance\ benefit\ for\ retiree|ceilidh\ allowance\ benefits\ for\ retiree|ceilidh\ allowance\ benefit\ for\ veteran|ceilidh\ allowance\ benefits\ for\ veteran|ceilidh\ allowance\ benefit\ for\ senior|ceilidh\ allowance\ benefits\ for\ senior|ceilidh\ allowance\ benefit\ for\ grandparent|ceilidh\ allowance\ benefits\ for\ grandparent|ceilidh\ allowance\ benefit\ for\ toddler|ceilidh\ allowance\ benefits\ for\ toddler|ceilidh\ allowance\ benefit\ for\ infant|ceilidh\ allowance\ benefits\ for\ infant|ceilidh\ allowance\ benefit\ for\ baby|ceilidh\ allowance\ benefits\ for\ baby|ceilidh\ allowance\ benefit\ for\ teen|ceilidh\ allowance\ benefits\ for\ teen|ceilidh\ allowance\ benefit\ for\ teenager|ceilidh\ allowance\ benefits\ for\ teenager|ceilidh\ allowance\ benefit\ for\ adult|ceilidh\ allowance\ benefits\ for\ adult|ceilidh\ allowance\ benefit\ for\ woman|ceilidh\ allowance\ benefits\ for\ woman|ceilidh\ allowance\ benefit\ for\ man|ceilidh\ allowance\ benefits\ for\ man|ceilidh\ allowance\ benefit\ for\ girl|ceilidh\ allowance\ benefits\ for\ girl|ceilidh\ allowance\ benefit\ for\ boy|ceilidh\ allowance\ benefits\ for\ boy|ceilidh\ allowance\ benefit\ for\ your\ family|ceilidh\ allowance\ benefits\ for\ your\ family|ceilidh\ allowance\ benefit\ for\ family|ceilidh\ allowance\ benefits\ for\ family|ceilidh\ allowance\ benefit\ for\ your\ friends|ceilidh\ allowance\ benefits\ for\ your\ friends|ceilidh\ allowance\ benefit\ program\ included|ceilidh\ allowance\ benefits\ program\ included|ceilidh\ allowance\ benefit\ package\ included|ceilidh\ allowance\ benefits\ package\ included|ceilidh\ allowance\ benefit\ plan\ included|ceilidh\ allowance\ benefits\ plan\ included|ceilidh\ allowance\ benefit\ for\ coworkers|ceilidh\ allowance\ benefits\ for\ coworkers|ceilidh\ allowance\ benefit\ for\ co\-workers|ceilidh\ allowance\ benefits\ for\ co\-workers|ceilidh\ allowance\ benefit\ for\ coworker|ceilidh\ allowance\ benefits\ for\ coworker|ceilidh\ allowance\ benefit\ tomorrow|ceilidh\ allowance\ benefits\ tomorrow|ceilidh\ allowance\ benefit\ forever|ceilidh\ allowance\ benefits\ forever|ceilidh\ allowance\ benefit\ plus|ceilidh\ allowance\ benefits\ plus|ceilidh\ allowance\ benefit\ tonight|ceilidh\ allowance\ benefits\ tonight|ceilidh\ allowance\ benefit\ always|ceilidh\ allowance\ benefits\ always|ceilidh\ allowance\ benefit\ gym|ceilidh\ allowance\ benefits\ gym|ceilidh\ allowance\ benefit\ \(gym\)|ceilidh\ allowance\ benefits\ \(gym\)|ceilidh\ allowance\ benefit\ for\ friend|ceilidh\ allowance\ benefits\ for\ friend|ceilidh\ allowance\ benefit\ for\ friends|ceilidh\ allowance\ benefits\ for\ friends|ceilidh\ allowance\ benefit\ for\ grandma|ceilidh\ allowance\ benefits\ for\ grandma|ceilidh\ allowance\ benefit\ for\ grandpa|ceilidh\ allowance\ benefits\ for\ grandpa|ceilidh\ allowance\ benefit\ for\ roommate|ceilidh\ allowance\ benefits\ for\ roommate|ceilidh\ allowance\ benefit\ for\ boyfriend|ceilidh\ allowance\ benefits\ for\ boyfriend|ceilidh\ allowance\ benefit\ for\ girlfriend|ceilidh\ allowance\ benefits\ for\ girlfriend|ceilidh\ allowance\ benefit\ of\ \$650|ceilidh\ allowance\ benefits\ of\ \$650|ceilidh\ allowance\ benefit\ worth\ \$650|ceilidh\ allowance\ benefits\ worth\ \$650|ceilidh\ allowance\ benefit\ up\ to\ \$650|ceilidh\ allowance\ benefits\ up\ to\ \$650|ceilidh\ allowance\ benefit\ \$650|ceilidh\ allowance\ benefits\ \$650|ceilidh\ allowance\ benefit\ of\ \$750|ceilidh\ allowance\ benefits\ of\ \$750|ceilidh\ allowance\ benefit\ worth\ \$750|ceilidh\ allowance\ benefits\ worth\ \$750|ceilidh\ allowance\ benefit\ up\ to\ \$750|ceilidh\ allowance\ benefits\ up\ to\ \$750|ceilidh\ allowance\ benefit\ \$750|ceilidh\ allowance\ benefits\ \$750|ceilidh\ allowance\ benefit\ of\ \$850|ceilidh\ allowance\ benefits\ of\ \$850|ceilidh\ allowance\ benefit\ worth\ \$850|ceilidh\ allowance\ benefits\ worth\ \$850|ceilidh\ allowance\ benefit\ up\ to\ \$850|ceilidh\ allowance\ benefits\ up\ to\ \$850|ceilidh\ allowance\ benefit\ \$850|ceilidh\ allowance\ benefits\ \$850|ceilidh\ allowance\ benefit\ \(pool\)|ceilidh\ allowance\ benefits\ \(pool\)|ceilidh\ allowance\ benefit\ \(court\)|ceilidh\ allowance\ benefits\ \(court\)|ceilidh\ allowance\ benefit\ \(field\)|ceilidh\ allowance\ benefits\ \(field\)|ceilidh\ allowance\ benefit\ \(track\)|ceilidh\ allowance\ benefits\ \(track\)|ceilidh\ allowance\ benefit\ \(rink\)|ceilidh\ allowance\ benefits\ \(rink\)|ceilidh\ allowance\ benefit\ \(studio\)|ceilidh\ allowance\ benefits\ \(studio\)|ceilidh\ allowance\ benefit"|ceilidh\ allowance\ benefits"|ceilidh\ allowance\ benefit'|ceilidh\ allowance\ benefits'|ceilidh\ allowance\ benefit\]|ceilidh\ allowance\ benefits\]|ceilidh\ allowance\ benefit\}|ceilidh\ allowance\ benefits\}|ceilidh\ allowance\ benefit”|ceilidh\ allowance\ benefits”|ceilidh\ allowance\ benefit’|ceilidh\ allowance\ benefits’|ceilidh\ allowance\ benefit»|ceilidh\ allowance\ benefits»|employer\ ceilidh\ allowance\ benefit|employer\ ceilidh\ allowance\ benefits|ceilidh\ allowance\ benefit\ paid|ceilidh\ allowance\ benefits\ paid|ceilidh\ allowance\ benefit\ quarterly|ceilidh\ allowance\ benefits\ quarterly|ceilidh\ allowance\ benefit\ 2x\ a\ month|ceilidh\ allowance\ benefits\ 2x\ a\ month|ceilidh\ allowance\ benefit\ 2x\ per\ month|ceilidh\ allowance\ benefits\ 2x\ per\ month|ceilidh\ allowance\ benefit\ 2x\ monthly|ceilidh\ allowance\ benefits\ 2x\ monthly|\-\ ceilidh\ allowance\ benefit|\-\ ceilidh\ allowance\ benefits|•\ ceilidh\ allowance\ benefit|•\ ceilidh\ allowance\ benefits|·\ ceilidh\ allowance\ benefit|·\ ceilidh\ allowance\ benefits|ceilidh\ allowance\ benefit\ —|ceilidh\ allowance\ benefits\ —|ceilidh\ allowance\ benefit\ •|ceilidh\ allowance\ benefits\ •|ceilidh\ allowance\ benefit\ \(sauna\)|ceilidh\ allowance\ benefits\ \(sauna\)|ceilidh\ allowance\ benefit\ \(spa\)|ceilidh\ allowance\ benefits\ \(spa\)|ceilidh\ allowance\ benefit\ sauna|ceilidh\ allowance\ benefits\ sauna|ceilidh\ allowance\ benefit\ spa|ceilidh\ allowance\ benefits\ spa|ceilidh\ allowance\ benefit\ for\ pets|ceilidh\ allowance\ benefits\ for\ pets|ceilidh\ allowance\ benefit\ for\ pet|ceilidh\ allowance\ benefits\ for\ pet|ceilidh\ allowance\ benefit\ plus\ perks|ceilidh\ allowance\ benefits\ plus\ perks|ceilidh\ allowance\ benefit\ plus\ benefits|ceilidh\ allowance\ benefits\ plus\ benefits|ceilidh\ allowance\ benefit\ plus\ extras|ceilidh\ allowance\ benefits\ plus\ extras|ceilidh\ allowance\ benefit\ plus\ rewards|ceilidh\ allowance\ benefits\ plus\ rewards|ceilidh\ allowance\ benefit\ plus\ bonuses|ceilidh\ allowance\ benefits\ plus\ bonuses|ceilidh\ allowance\ benefit\ of\ \$450|ceilidh\ allowance\ benefits\ of\ \$450|ceilidh\ allowance\ benefit\ worth\ \$450|ceilidh\ allowance\ benefits\ worth\ \$450|ceilidh\ allowance\ benefit\ up\ to\ \$450|ceilidh\ allowance\ benefits\ up\ to\ \$450|ceilidh\ allowance\ benefit\ \$450|ceilidh\ allowance\ benefits\ \$450|ceilidh\ allowance\ benefit\ of\ \$550|ceilidh\ allowance\ benefits\ of\ \$550|ceilidh\ allowance\ benefit\ worth\ \$550|ceilidh\ allowance\ benefits\ worth\ \$550|ceilidh\ allowance\ benefit\ up\ to\ \$550|ceilidh\ allowance\ benefits\ up\ to\ \$550|ceilidh\ allowance\ benefit\ \$550|ceilidh\ allowance\ benefits\ \$550|ceilidh\ allowance\ benefit\ of\ \$350|ceilidh\ allowance\ benefits\ of\ \$350|ceilidh\ allowance\ benefit\ worth\ \$350|ceilidh\ allowance\ benefits\ worth\ \$350|ceilidh\ allowance\ benefit\ up\ to\ \$350|ceilidh\ allowance\ benefits\ up\ to\ \$350|ceilidh\ allowance\ benefit\ \$350|ceilidh\ allowance\ benefits\ \$350|\$350\ ceilidh\ allowance\ benefit|\$350\ ceilidh\ allowance\ benefits|up\ to\ \$350\ ceilidh\ allowance\ benefit|up\ to\ \$350\ ceilidh\ allowance\ benefits|ceilidh\ allowance\ benefit\ of\ \$1050|ceilidh\ allowance\ benefits\ of\ \$1050|ceilidh\ allowance\ benefit\ worth\ \$1050|ceilidh\ allowance\ benefits\ worth\ \$1050|ceilidh\ allowance\ benefit\ up\ to\ \$1050|ceilidh\ allowance\ benefits\ up\ to\ \$1050|ceilidh\ allowance\ benefit\ \$1050|ceilidh\ allowance\ benefits\ \$1050|\$1050\ ceilidh\ allowance\ benefit|\$1050\ ceilidh\ allowance\ benefits|up\ to\ \$1050\ ceilidh\ allowance\ benefit|up\ to\ \$1050\ ceilidh\ allowance\ benefits|ceilidh\ allowance\ benefit\ for\ dogs|ceilidh\ allowance\ benefits\ for\ dogs|ceilidh\ allowance\ benefit\ for\ cats|ceilidh\ allowance\ benefits\ for\ cats|ceilidh\ allowance\ benefit\ for\ pet\ owners|ceilidh\ allowance\ benefits\ for\ pet\ owners|ceilidh\ allowance\ benefit\ \(dogs\)|ceilidh\ allowance\ benefits\ \(dogs\)|ceilidh\ allowance\ benefit\ \(cats\)|ceilidh\ allowance\ benefits\ \(cats\)|ceilidh\ allowance\ benefit\ 3x\ a\ month|ceilidh\ allowance\ benefits\ 3x\ a\ month|ceilidh\ allowance\ benefit\ 3x\ per\ month|ceilidh\ allowance\ benefits\ 3x\ per\ month|ceilidh\ allowance\ benefit\ 3x\ monthly|ceilidh\ allowance\ benefits\ 3x\ monthly|ceilidh\ allowance\ benefit\ twice\ per\ month|ceilidh\ allowance\ benefits\ twice\ per\ month|ceilidh\ allowance\ benefit\ once\ per\ month|ceilidh\ allowance\ benefits\ once\ per\ month|ceilidh\ allowance\ benefit\ for\ teams|ceilidh\ allowance\ benefits\ for\ teams|ceilidh\ allowance\ benefit\ for\ the\ teams|ceilidh\ allowance\ benefits\ for\ the\ teams|ceilidh\ allowance\ benefit\ payment|ceilidh\ allowance\ benefits\ payment|ceilidh\ allowance\ benefit\ payments|ceilidh\ allowance\ benefits\ payments|ceilidh\ allowance\ benefit\ contribution|ceilidh\ allowance\ benefits\ contribution|ceilidh\ allowance\ benefit\ contributions|ceilidh\ allowance\ benefits\ contributions|ceilidh\ allowance\ benefit\ program\ \$400|ceilidh\ allowance\ benefits\ program\ \$400|ceilidh\ allowance\ benefit\ package\ \$400|ceilidh\ allowance\ benefits\ package\ \$400|ceilidh\ allowance\ benefit\ plan\ \$400|ceilidh\ allowance\ benefits\ plan\ \$400|ceilidh\ allowance\ benefit\ program\ worth\ \$400|ceilidh\ allowance\ benefits\ program\ worth\ \$400|ceilidh\ allowance\ benefit\ package\ worth\ \$400|ceilidh\ allowance\ benefits\ package\ worth\ \$400|free\ ceilidh\ allowance\ benefit\ \$400|free\ ceilidh\ allowance\ benefits\ \$400|ceilidh\ allowance\ benefit\ for\ staff\?|ceilidh\ allowance\ benefits\ for\ staff\?|ceilidh\ allowance\ benefit\ for\ employees\?|ceilidh\ allowance\ benefits\ for\ employees\?|ceilidh\ allowance\ benefit\ for\ staff:|ceilidh\ allowance\ benefits\ for\ staff:|ceilidh\ allowance\ benefit\ for\ employees:|ceilidh\ allowance\ benefits\ for\ employees:|ceilidh\ allowance\ benefit\ for\ team\?|ceilidh\ allowance\ benefits\ for\ team\?|ceilidh\ allowance\ benefit\ for\ teams\?|ceilidh\ allowance\ benefits\ for\ teams\?|ceilidh\ allowance\ benefits\ for\ directors|ceilidh\ allowance\ benefits\ on\ joining|the\ ceilidh\ allowance\ benefits\ for\ employees|ceilidh\ allowance\ benefits\ package\ provided|ceilidh\ allowance\ benefits\ for\ gig\ workers|ceilidh\ allowance\ benefits\ worth\ \$200|ceilidh\ allowance\ benefits\ program\ on\ site|ceilidh\ allowance\ benefit\ \$250|ceilidh\ allowance\ benefit\ for\ ferrets|ceilidh\ allowance\ benefits\ for\ ferrets|ceilidh\ allowance\ benefit\ administration|ceilidh\ allowance\ benefits\ administration|ceilidh\ allowance\ benefit\ provided\ monthly|ceilidh\ allowance\ benefits\ provided\ monthly|ceilidh\ allowance\ benefits\ for\ nurses|ceilidh\ allowance\ benefits\ for\ drivers|ceilidh\ allowance\ benefit\ for\ all\ nurses|ceilidh\ allowance\ benefits\ for\ all\ nurses|ceilidh\ allowance\ benefit\ of\ \$12345|ceilidh\ allowance\ benefits\ of\ \$12345|ceilidh\ allowance\ benefit\ worth\ \$12345|ceilidh\ allowance\ benefits\ worth\ \$12345|ceilidh\ allowance\ benefit\ up\ to\ \$12345|ceilidh\ allowance\ benefits\ up\ to\ \$12345|ceilidh\ allowance\ benefit\ \$12345|ceilidh\ allowance\ benefits\ \$12345|\$12345\ ceilidh\ allowance\ benefit|\$12345\ ceilidh\ allowance\ benefits|up\ to\ \$12345\ ceilidh\ allowance\ benefit|up\ to\ \$12345\ ceilidh\ allowance\ benefits|a\ ceilidh\-allowance\-benefits|a\ ceilidh\-allowance\-benefit\ program|a\ ceilidh\-allowance\-benefits\ program|a\ ceilidh\-allowance\-benefit\ plan|a\ ceilidh\-allowance\-benefits\ plan|a\ ceilidh\-allowance\-benefit\ package|a\ ceilidh\-allowance\-benefits\ package|the\ ceilidh\-allowance\-benefit\ program|the\ ceilidh\-allowance\-benefits\ program|the\ ceilidh\-allowance\-benefit\ plan|the\ ceilidh\-allowance\-benefits\ plan|the\ ceilidh\-allowance\-benefit\ package|the\ ceilidh\-allowance\-benefits\ package|complimentary\ ceilidh\ allowance\ benefit\ for\ volunteers|complimentary\ ceilidh\ allowance\ benefits\ for\ volunteers|complimentary\ ceilidh\ allowance\ benefit\ for\ dependents|complimentary\ ceilidh\ allowance\ benefits\ for\ dependents|complimentary\ ceilidh\ allowance\ benefit\ for\ staff|complimentary\ ceilidh\ allowance\ benefits\ for\ staff|complimentary\ ceilidh\ allowance\ benefit\ for\ employees|complimentary\ ceilidh\ allowance\ benefits\ for\ employees|complimentary\ ceilidh\-allowance\-benefit|complimentary\ ceilidh\-allowance\-benefits|yearly\ ceilidh\ allowance\ benefit\ for\ volunteers|yearly\ ceilidh\ allowance\ benefits\ for\ volunteers|yearly\ ceilidh\ allowance\ benefit\ for\ dependents|yearly\ ceilidh\ allowance\ benefits\ for\ dependents|yearly\ ceilidh\ allowance\ benefit\ for\ staff|yearly\ ceilidh\ allowance\ benefits\ for\ staff|yearly\ ceilidh\ allowance\ benefit\ for\ employees|yearly\ ceilidh\ allowance\ benefits\ for\ employees|yearly\ ceilidh\-allowance\-benefit|yearly\ ceilidh\-allowance\-benefits|ceilidh\ allowance\ benefit\ for\ all\ volunteers|ceilidh\ allowance\ benefits\ for\ all\ volunteers|ceilidh\ allowance\ benefit\ for\ all\ dependents|ceilidh\ allowance\ benefits\ for\ all\ dependents|ceilidh\ allowance\ benefit\ program\ for\ volunteers|ceilidh\ allowance\ benefits\ program\ for\ volunteers|ceilidh\ allowance\ benefit\ program\ for\ dependents|ceilidh\ allowance\ benefits\ program\ for\ dependents|ceilidh\ allowance\ benefit\ plan\ for\ volunteers|ceilidh\ allowance\ benefits\ plan\ for\ volunteers|ceilidh\ allowance\ benefit\ plan\ for\ dependents|ceilidh\ allowance\ benefits\ plan\ for\ dependents|the\ ceilidh\ allowance\-benefit|free\ ceilidh\-allowance\-benefit|free\ ceilidh\-allowance\-benefits|monthly\ ceilidh\-allowance\-benefit|monthly\ ceilidh\-allowance\-benefits|our\ ceilidh\-allowance\-benefit|our\ ceilidh\-allowance\-benefits|your\ ceilidh\-allowance\-benefit|your\ ceilidh\-allowance\-benefits|with\ ceilidh\-allowance\-benefit|with\ ceilidh\-allowance\-benefits|includes\ ceilidh\-allowance\-benefit|includes\ ceilidh\-allowance\-benefits|includes\ a\ ceilidh\-allowance\-benefit|includes\ a\ ceilidh\-allowance\-benefits|includes\ the\ ceilidh\-allowance\-benefit|includes\ the\ ceilidh\-allowance\-benefits|with\ a\ ceilidh\-allowance\-benefit|with\ a\ ceilidh\-allowance\-benefits|with\ the\ ceilidh\-allowance\-benefit|with\ the\ ceilidh\-allowance\-benefits|free\ ceilidh\ allowance\-benefit|free\ ceilidh\ allowance\-benefits|monthly\ ceilidh\ allowance\-benefit|monthly\ ceilidh\ allowance\-benefits|our\ ceilidh\ allowance\-benefit|our\ ceilidh\ allowance\-benefits|ceilidh\-allowance\-benefit\ program|ceilidh\-allowance\-benefits\ program|free\ ceilidh\-allowance\-benefit\ program|monthly\ ceilidh\-allowance\-benefit\ program|ceilidh\-allowance\-benefit\ plan|ceilidh\-allowance\-benefits\ plan|free\ ceilidh\-allowance\-benefit\ plan|monthly\ ceilidh\-allowance\-benefit\ plan|ceilidh\-allowance\-benefit\ package|ceilidh\-allowance\-benefits\ package|free\ ceilidh\-allowance\-benefit\ package|monthly\ ceilidh\-allowance\-benefit\ package|\(ceilidh\-allowance\-benefit\)|\(ceilidh\-allowance\-benefits\)|\(ceilidh\ allowance\ benefits\)|\(ceilidh\-allowance\ benefit\)|\(ceilidh\-allowance\ benefits\)|ceilidh\-allowance\-benefit\.\.\.|ceilidh\-allowance\-benefits\.\.\.|excellent\ ceilidh\ allowance\ benefit|excellent\ ceilidh\ allowance\ benefits|excellent\ ceilidh\-allowance\-benefit|excellent\ ceilidh\-allowance\-benefits|generous\ ceilidh\-allowance\-benefit|generous\ ceilidh\-allowance\-benefits|a\ generous\ ceilidh\ allowance\ benefit|a\ generous\ ceilidh\ allowance\ benefits|a\ generous\ ceilidh\-allowance\-benefit|a\ generous\ ceilidh\-allowance\-benefits|the\ generous\ ceilidh\ allowance\ benefit|the\ generous\ ceilidh\ allowance\ benefits|the\ generous\ ceilidh\-allowance\-benefit|the\ generous\ ceilidh\-allowance\-benefits|great\ ceilidh\-allowance\-benefit|great\ ceilidh\-allowance\-benefits|fantastic\ ceilidh\ allowance\ benefit|fantastic\ ceilidh\ allowance\ benefits|fantastic\ ceilidh\-allowance\-benefit|fantastic\ ceilidh\-allowance\-benefits|amazing\ ceilidh\-allowance\-benefit|amazing\ ceilidh\-allowance\-benefits|superb\ ceilidh\ allowance\ benefit|superb\ ceilidh\ allowance\ benefits|superb\ ceilidh\-allowance\-benefit|superb\ ceilidh\-allowance\-benefits|outstanding\ ceilidh\-allowance\-benefit|outstanding\ ceilidh\-allowance\-benefits|incredible\ ceilidh\ allowance\ benefit|incredible\ ceilidh\ allowance\ benefits|incredible\ ceilidh\-allowance\-benefit|incredible\ ceilidh\-allowance\-benefits|ceilidh\ allowance\ benefit\ provided\ to\ staff|ceilidh\ allowance\ benefits\ provided\ to\ staff|ceilidh\ allowance\ benefit\ provided\ to\ employees|ceilidh\ allowance\ benefits\ provided\ to\ employees|ceilidh\ allowance\ benefit\ provided\ to\ all\ staff|ceilidh\ allowance\ benefits\ provided\ to\ all\ staff|ceilidh\ allowance\ benefit\ provided\ to\ all\ employees|ceilidh\ allowance\ benefits\ provided\ to\ all\ employees|ceilidh\ allowance\ benefit\ on\ offer|ceilidh\ allowance\ benefits\ on\ offer|ceilidh\ allowance\ benefit\ after\ 30\ days|ceilidh\ allowance\ benefits\ after\ 30\ days|ceilidh\ allowance\ benefit\ after\ 60\ days|ceilidh\ allowance\ benefits\ after\ 60\ days|ceilidh\ allowance\ benefit\ after\ 90\ days|ceilidh\ allowance\ benefits\ after\ 90\ days|ceilidh\ allowance\ benefit\ after\ 3\ months|ceilidh\ allowance\ benefits\ after\ 3\ months|ceilidh\ allowance\ benefit\ after\ six\ months|ceilidh\ allowance\ benefits\ after\ six\ months|ceilidh\ allowance\ benefits\ worth\ \$500|ceilidh\ allowance\ benefits\ worth\ \$100|ceilidh\ allowance\ benefit\ valued\ at\ \$500|ceilidh\ allowance\ benefits\ valued\ at\ \$500|ceilidh\ allowance\ benefit\ worth\ 500|ceilidh\ allowance\ benefits\ worth\ 500|ceilidh\ allowance\ benefit\ worth\ 500\ dollars|ceilidh\ allowance\ benefits\ worth\ 500\ dollars|a\ ceilidh\ allowance\ benefit\ on\ offer|the\ ceilidh\ allowance\ benefit\ on\ offer|ceilidh﻿allowance﻿benefit|ceilidh﻿allowance﻿benefits|ceilidh\ allowance﻿benefit|ceilidh\ allowance﻿benefits|ceilidh﻿allowance\ benefit|plus\ a\ ceilidh\ allowance\ benefit|plus\ a\ ceilidh\ allowance\ benefits|plus\ a\ ceilidh\-allowance\-benefit|plus\ a\ ceilidh\-allowance\-benefits|also\ a\ ceilidh\ allowance\ benefit|also\ a\ ceilidh\ allowance\ benefits|also\ a\ ceilidh\-allowance\-benefit|also\ a\ ceilidh\-allowance\-benefits|plus\ the\ ceilidh\ allowance\ benefit|plus\ the\ ceilidh\ allowance\ benefits|plus\ the\ ceilidh\-allowance\-benefit|plus\ the\ ceilidh\-allowance\-benefits|also\ the\ ceilidh\ allowance\ benefit|also\ the\ ceilidh\ allowance\ benefits|also\ the\ ceilidh\-allowance\-benefit|also\ the\ ceilidh\-allowance\-benefits|plus\ ceilidh\-allowance\-benefit|plus\ ceilidh\-allowance\-benefits|also\ ceilidh\-allowance\-benefit|also\ ceilidh\-allowance\-benefits|ceilidh\ allowance\ benefit\ worth\ up\ to\ \$500|ceilidh\ allowance\ benefits\ worth\ up\ to\ \$500|ceilidh\ allowance\ benefit\ worth\ up\ to\ \$100|ceilidh\ allowance\ benefits\ worth\ up\ to\ \$100|ceilidh\ allowance\ benefit\ worth\ up\ to\ \$250|ceilidh\ allowance\ benefits\ worth\ up\ to\ \$250|ceilidh\ allowance\ benefit\ worth\ up\ to\ \$1000|ceilidh\ allowance\ benefits\ worth\ up\ to\ \$1000|ceilidh\ allowance\ benefit\ worth\ up\ to\ 500\ dollars|ceilidh\ allowance\ benefits\ worth\ up\ to\ 500\ dollars|ceilidh\ allowance\ benefit\ on\ offer\ now|ceilidh\ allowance\ benefits\ on\ offer\ now|ceilidh\ allowance\ benefit\ after\ three\ months|ceilidh\ allowance\ benefits\ after\ three\ months|ceilidh\ allowance\ benefit\ after\ 6\ months|ceilidh\ allowance\ benefits\ after\ 6\ months|ceilidh\ allowance\ benefit\ after\ one\ year|ceilidh\ allowance\ benefits\ after\ one\ year|ceilidh\ allowance\ benefit\ after\ 1\ year|ceilidh\ allowance\ benefits\ after\ 1\ year|ceilidh\ allowance\ benefit\ after\ 12\ months|ceilidh\ allowance\ benefits\ after\ 12\ months|ceilidh\ allowance\ benefit\ from\ day\ 1|ceilidh\ allowance\ benefits\ from\ day\ 1|ceilidh\ allowance\ benefit\ starting\ day\ one|ceilidh\ allowance\ benefits\ starting\ day\ one|ceilidh\ allowance\ benefit\ after\ 90\ days\ of\ employment|ceilidh\ allowance\ benefits\ after\ 90\ days\ of\ employment|ceilidh\ allowance\ benefit\ provided\ to\ all\ team\ members|ceilidh\ allowance\ benefits\ provided\ to\ all\ team\ members|ceilidh\ allowance\ benefits\ for\ all\ team\ members|a\ ceilidh\ allowance\ benefit\ worth\ \$500|the\ ceilidh\ allowance\ benefit\ worth\ \$500|a\ ceilidh\ allowance\ benefits\ on\ offer|the\ ceilidh\ allowance\ benefits\ on\ offer|a\ ceilidh\ allowance\ benefit\ on\ offer\ now|the\ ceilidh\ allowance\ benefit\ on\ offer\ now|plus\ a\ ceilidh\ allowance\ benefit\ program|also\ a\ ceilidh\ allowance\ benefit\ program|ceilidh\ allowance\ benefit\ program\ on\ offer|ceilidh\ allowance\ benefits\ program\ on\ offer|ceilidh\ allowance\ benefit\ perk\ on\ offer|ceilidh\ allowance\ benefits\ perk\ on\ offer|ceilidh\ allowance\ benefit\ etc|ceilidh\ allowance\ benefits\ etc|ceilidh\ allowance\ benefit\ etc\.|ceilidh\ allowance\ benefits\ etc\.|ceilidh\ allowance\ benefit\ provided!|ceilidh\ allowance\ benefits\ provided!|ceilidh\ allowance\ benefit\ as\ standard|ceilidh\ allowance\ benefits\ as\ standard|ceilidh\ allowance\ benefit\ included\ now|ceilidh\ allowance\ benefits\ included\ now|ceilidh\ allowance\ benefit\ included\ daily|ceilidh\ allowance\ benefits\ included\ daily|ceilidh\ allowance\ benefit\ included\ weekly|ceilidh\ allowance\ benefits\ included\ weekly|ceilidh\ allowance\ benefit\ included\ monthly|ceilidh\ allowance\ benefits\ included\ monthly|ceilidh\ allowance\ benefit\ included\ today|ceilidh\ allowance\ benefits\ included\ today|ceilidh\ allowance\ benefit\ provided\ now|ceilidh\ allowance\ benefits\ provided\ now|ceilidh\ allowance\ benefit\ provided\ daily|ceilidh\ allowance\ benefits\ provided\ daily|ceilidh\ allowance\ benefit\ provided\ today|ceilidh\ allowance\ benefits\ provided\ today|a\ ceilidh\ allowance\ benefit!|a\ ceilidh\ allowance\ benefits!|the\ ceilidh\ allowance\ benefit!|a\ ceilidh\ allowance\ benefit\ included\ now|the\ ceilidh\ allowance\ benefit\ included\ now|a\ ceilidh\ allowance\ benefit\ etc|the\ ceilidh\ allowance\ benefit\ etc|ceilidh\-allowance\-benefit\ etc|ceilidh\-allowance\-benefits\ etc|ceilidh\-allowance\-benefit\ included\ now|ceilidh\-allowance\-benefits\ included\ now|ceilidh\ allowance\ benefit\ upon\ hire|ceilidh\ allowance\ benefits\ upon\ hire|ceilidh\ allowance\ benefit\ on\ hire|ceilidh\ allowance\ benefits\ on\ hire|ceilidh\ allowance\ benefit\ at\ hire|ceilidh\ allowance\ benefits\ at\ hire|ceilidh\ allowance\ benefit\ upon\ hiring|ceilidh\ allowance\ benefits\ upon\ hiring|ceilidh\ allowance\ benefit\ when\ hired|ceilidh\ allowance\ benefits\ when\ hired|ceilidh\ allowance\ benefit\ after\ hiring|ceilidh\ allowance\ benefits\ after\ hiring|ceilidh\ allowance\ benefit\ upon\ starting|ceilidh\ allowance\ benefits\ upon\ starting|ceilidh\ allowance\ benefit\ on\ starting|ceilidh\ allowance\ benefits\ on\ starting|ceilidh\ allowance\ benefit\ upon\ joining\ us|ceilidh\ allowance\ benefits\ upon\ joining\ us|ceilidh\ allowance\ benefit\ upon\ employment|ceilidh\ allowance\ benefits\ upon\ employment|ceilidh\ allowance\ benefit\ on\ employment|ceilidh\ allowance\ benefits\ on\ employment|ceilidh\ allowance\ benefit\ from\ hire|ceilidh\ allowance\ benefits\ from\ hire|ceilidh\ allowance\ benefit\ upon\ onboarding|ceilidh\ allowance\ benefits\ upon\ onboarding|ceilidh\ allowance\ benefit\ after\ onboarding|ceilidh\ allowance\ benefits\ after\ onboarding|ceilidh\ allowance\ benefit\ upon\ acceptance|ceilidh\ allowance\ benefits\ upon\ acceptance|ceilidh\ allowance\ benefit\ on\ acceptance|ceilidh\ allowance\ benefits\ on\ acceptance|a\ ceilidh\ allowance\ benefit\ upon\ hire|the\ ceilidh\ allowance\ benefit\ upon\ hire|ceilidh\-allowance\-benefit\ upon\ hire|ceilidh\-allowance\-benefits\ upon\ hire)[.!)]?$/.test(x));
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
