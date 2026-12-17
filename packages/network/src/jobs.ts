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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:gqom\ voucher\ benefit|gqom\ voucher\ benefit\ program|gqom\ voucher\ provided\ benefit|gqom\ voucher\ allowance\ benefit|gqom\ voucher\ stipend\ benefit|gqom\ voucher\ coverage\ benefit|gqom\ voucher\ perk\ benefit\ program|gqom\ voucher\ access\ benefit\ program|gqom\ voucher\ benefit\ provided|employee\ gqom\ voucher\ benefit|gqom\ voucher\ benefit\ program\ provided|gqom\ voucher\ benefits|gqom\ voucher\ benefit\ included|gqom\ voucher\ benefit\ package|includes\ gqom\ voucher\ benefit|free\ gqom\ voucher\ benefit|gqom\ voucher\ benefit\-program|gqom\-voucher\ benefit\-program|gqom\ voucher\ benefit\ plan|gqom\ voucher\ benefit\ offered|gqom\ voucher\ benefits\ program|gqom\ voucher\-benefit|gqom\-voucher\ benefit|gqom\-voucher\-benefit|gqom\ voucher\-benefit\ program|gqom\ voucher\ benefits\ package|employee\ gqom\ voucher\ benefits|gqom\ voucher\ benefits\ included|gqom\-voucher\ benefits|gqom\ voucher\ benefits\ plan|gqom\ voucher\ benefits\ offered|includes\ gqom\ voucher\ benefits|free\ gqom\ voucher\ benefits|a\ gqom\ voucher\ benefit|the\ gqom\ voucher\ benefit|\(gqom\ voucher\ benefit\)|gqom\ voucher\ benefit\?|gqom\ voucher\ benefit:|gqom\ voucher\ benefits\ program\ provided|gqom–voucher\ benefit|a\ gqom\ voucher\ benefits|the\ gqom\ voucher\ benefits|free\ gqom\ voucher\ benefits\ program|includes\ gqom\ voucher\ benefit\ program|free\ gqom\ voucher\ benefit\ program|gqom\ voucher\ benefit\ available|gqom\ voucher\ benefits\ available|employee\ gqom\ voucher\ benefits\ program|our\ gqom\ voucher\ benefit|with\ gqom\ voucher\ benefit|gqom\ voucher–benefit|gqom\ voucher\ benefit\ for\ employees|gqom\ voucher\ benefits\ for\ employees|gqom\ voucher\ benefit\ for\ all\ employees|gqom\ voucher\ benefits\ for\ all\ employees|gqom\ voucher\ benefit\ for\ staff|gqom\ voucher\ benefits\ for\ staff|gqom\ voucher\ benefit\ for\ all\ staff|gqom\ voucher\ benefits\ for\ all\ staff|gqom—voucher\ benefit|gqom\ voucher—benefit|gqom—voucher\ benefits|gqom\ voucher—benefits|gqom–voucher\ benefits|gqom\ voucher–benefits|gqom\ voucher\-benefits|gqom\-voucher\-benefits|gqom\ voucher\-benefits\ program|gqom\-voucher\ benefits\ program|gqom\-voucher\ benefit\ program|gqom\-voucher\ benefit\ plan|gqom\-voucher\ benefits\ plan|gqom\ voucher\ benefit\ programs|gqom\ voucher\ benefits\ programs|gqom\ voucher\ benefits\-program|gqom–voucher\ benefit\ program|gqom—voucher\ benefit\ program|a\ gqom\ voucher\ benefit\ program|the\ gqom\ voucher\ benefit\ program|a\ gqom\ voucher\ benefits\ program|gqom–voucher–benefit|gqom–voucher–benefits|gqom—voucher—benefit|gqom\ voucher\ benefit\ for\ team|gqom\ voucher\ benefits\ for\ team|gqom\ voucher\ benefit\ for\ the\ team|gqom\ voucher\ benefits\ for\ the\ team|including\ gqom\ voucher\ benefit|including\ gqom\ voucher\ benefits|includes\ a\ gqom\ voucher\ benefit|includes\ the\ gqom\ voucher\ benefit|including\ a\ gqom\ voucher\ benefit|including\ the\ gqom\ voucher\ benefit|your\ gqom\ voucher\ benefit|gqom\ voucher\ benefit\ packages|gqom\ voucher\ benefit\ plans|gqom\ voucher\ benefits\ packages|gqom\ voucher\ benefits\ plans|gqom\ voucher\ benefit\ for\ everyone|gqom\ voucher\ benefits\ for\ everyone|gqom\ voucher\ benefit\ for\ members|gqom\ voucher\ benefit\ for\ workers|gqom—voucher—benefits|gqom\ voucher\ benefit\ for\ team\ members|gqom\ voucher\ benefits\ for\ team\ members|gqom\ voucher\ benefit\ for\ colleagues|gqom\ voucher\ benefits\ for\ colleagues|gqom\ voucher\ benefit\ for\ teammates|gqom\ voucher\ benefits\ for\ teammates|gqom\ voucher\ benefits\ for\ workers|gqom\ voucher\ benefit\ for\ all\ workers|gqom\ voucher\ benefit\ for\ personnel|gqom\ voucher\ benefits\ for\ personnel|gqom\ voucher\ benefits\ for\ all\ workers|gqom\ voucher\ benefit\ for\ all\ colleagues|gqom\ voucher\ benefits\ for\ all\ colleagues|gqom\ voucher\ benefit\ for\ all\ teammates|gqom\ voucher\ benefits\ for\ all\ teammates|gqom\ voucher\ benefit\ for\ all\ personnel|gqom\ voucher\ benefits\ for\ all\ personnel|gqom\ voucher\ benefits\ for\ all\ members|gqom\ voucher\ benefit\ for\ all\ members|gqom\ voucher\ benefit\ program\ for\ employees|gqom\ voucher\ benefits\ program\ for\ employees|gqom\ voucher\ benefit\ plan\ for\ staff|gqom\ voucher\ benefits\ plan\ for\ staff|gqom\ voucher\ benefit\ program\ for\ staff|gqom\ voucher\ benefit\ plan\ for\ employees|gqom\ voucher\ benefits\ program\ for\ staff|gqom\ voucher\ benefits\ plan\ for\ employees|gqom\ voucher\ benefit\ for\ our\ staff|gqom\ voucher\ benefits\ for\ our\ staff|gqom\ voucher\ benefit\ for\ our\ team|gqom\ voucher\ benefits\ for\ our\ team|gqom\ voucher\ benefit\ for\ our\ employees|employee\ gqom\ voucher\ benefit\ program|employee\ gqom\ voucher\ benefit\ plan|employees\ gqom\ voucher\ benefit\ program|staff\ gqom\ voucher\ benefit\ program|monthly\ gqom\ voucher\ benefit|monthly\ gqom\ voucher\ benefits|monthly\ gqom\ voucher\ benefit\ program|monthly\ gqom\ voucher\ benefits\ program|monthly\ gqom\ voucher\ benefit\ plan|monthly\ gqom\ voucher\ benefits\ plan|free\ gqom\ voucher\ benefit\ plan|free\ gqom\ voucher\ benefits\ plan|gqom\ voucher\ benefit\ plan\ provided|gqom\ voucher\ benefits\ plan\ provided|gqom\ voucher\ benefit\ package\ provided|our\ gqom\ voucher\ benefits|gqom\-voucher\ benefit\ for\ staff|gqom\-voucher\ benefits\ for\ staff|gqom\-voucher\ benefit\ for\ employees|gqom\-voucher\ benefit\ for\ team|gqom\-voucher\ benefit\ for\ all\ employees|gqom\-voucher\ benefit\ for\ all\ staff|gqom\ voucher\ benefit\ for\ contractors|gqom\ voucher\ benefits\ for\ contractors|gqom\ voucher\ benefit\ scheme|gqom\ voucher\ benefits\ scheme|a\ gqom\-voucher\-benefit|a\ gqom\-voucher\ benefit|a\ gqom\ voucher\-benefit|the\ gqom\-voucher\-benefit|the\ gqom\-voucher\ benefits|the\ gqom\ voucher\-benefits|the\ gqom\-voucher\-benefits|gqom\-voucher\ benefits\ programs|gqom\-voucher\-benefits\ programs|gqom\ voucher\-benefits\ programs|annual\ gqom\ voucher\ benefit|annual\ gqom\ voucher\ benefits|annual\ gqom\ voucher\ benefit\ program|annual\ gqom\ voucher\ benefit\ plan|gqom\ voucher\ benefit\ for\ interns|gqom\ voucher\ benefits\ for\ interns|gqom\ voucher\ benefit\ program\ for\ interns|generous\ gqom\ voucher\ benefit|generous\ gqom\ voucher\ benefits|gqom\ voucher\ benefit\ for\ you|gqom\ voucher\ benefits\ for\ you|with\ a\ gqom\ voucher\ benefit|with\ a\ gqom\ voucher\ benefits|gqom\ voucher\ benefit\ program\ for\ team|gqom\ voucher\ benefits\ program\ for\ team|gqom\ voucher\ benefit\ plan\ for\ team|gqom\ voucher\ benefits\ plan\ for\ team|gqom\ voucher\ benefit\ program\ for\ the\ team|gqom\ voucher\ benefit\ plan\ for\ the\ team|gqom\ voucher\ benefit\ program\ for\ our\ team|gqom\ voucher\ benefit\ plan\ for\ our\ team|gqom\ voucher\ benefit\ package\ for\ team|gqom\ voucher\ benefits\ package\ for\ team|gqom\ voucher\ benefit\ programs\ for\ team|gqom\ voucher\ benefit\ plans\ for\ team|gqom\ voucher\ benefit\ for\ new\ hires|gqom\ voucher\ benefits\ for\ new\ hires|gqom\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ gqom\ voucher\ benefit|quarterly\ gqom\ voucher\ benefits|quarterly\ gqom\ voucher\ benefit\ program|quarterly\ gqom\ voucher\ benefit\ plan|gqom\ vouchers\ benefit|gqom\ vouchers\ benefits|gqom\ voucher\ benefit\ monthly|gqom\ voucher\ benefits\ monthly|wellness\ gqom\ voucher\ benefit|gqom\ voucher\ benefit\.\.\.|gqom\ voucher\ benefit\ program\ for\ all\ employees|gqom\ voucher\ benefit\ plan\ for\ all\ staff|gqom\ voucher\ benefit\ package\ for\ employees|gqom\ voucher\ benefit\ program\ for\ contractors|gqom\ voucher\ benefit\ scheme\ for\ employees|gqom\ voucher\ benefit\ for\ all\ team\ members|gqom\ voucher\ benefit\ available\ for\ employees|gqom\ voucher\ benefit\ included\ for\ staff|gqom\ voucher\ benefit\ stipend|gqom\ voucher\ benefit\ of\ \$100|gqom\ voucher\ benefits\ program\ for\ all\ employees|gqom\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ gqom\ voucher\ benefit|free\ monthly\ gqom\ voucher\ benefits|monthly\ free\ gqom\ voucher\ benefit|free\ weekly\ gqom\ voucher\ benefit|free\ annual\ gqom\ voucher\ benefit|free\ quarterly\ gqom\ voucher\ benefit|weekly\ gqom\ voucher\ benefit|weekly\ gqom\ voucher\ benefits|daily\ gqom\ voucher\ benefit|daily\ gqom\ voucher\ benefits|generous\ gqom\ voucher\ benefit\ program|generous\ gqom\ voucher\ benefits\ program|generous\ gqom\ voucher\ benefit\ plan|generous\ gqom\ voucher\ benefit\ package|monthly\ gqom\ voucher\ benefit\ package|monthly\ gqom\ voucher\ benefits\ package|annual\ gqom\ voucher\ benefit\ package|quarterly\ gqom\ voucher\ benefit\ package|weekly\ gqom\ voucher\ benefit\ package|monthly\ gqom\ voucher\ stipend\ benefit|gqom\ voucher\ benefit\ entitlement|gqom\ voucher\ benefits\ entitlement|gqom\ voucher\ benefit\ offer|gqom\ voucher\ benefits\ offer|gqom\ voucher\ benefit\ perk|gqom\ voucher\ benefits\ perk|gqom\ voucher\ benefit\ available\ for\ staff|gqom\ voucher\ benefit\ \(included\)|gqom\ voucher\ benefits\ \(included\)|free\ gqom\ voucher\ benefit\ for\ staff|free\ gqom\ voucher\ benefits\ for\ staff|free\ gqom\ voucher\ benefit\ for\ employees|free\ gqom\ voucher\ benefits\ for\ employees|free\ gqom\ voucher\ benefit\ for\ team|free\ gqom\ voucher\ benefit\ for\ all\ staff|free\ gqom\ voucher\ benefit\ for\ our\ staff|free\ gqom\ voucher\ benefit\ for\ our\ team|our\ gqom\ voucher\ benefit\ program|our\ gqom\ voucher\ benefits\ program|our\ gqom\ voucher\ benefit\ plan|our\ gqom\ voucher\ benefits\ plan|our\ gqom\ voucher\ benefit\ package|our\ gqom\ voucher\ benefits\ package|your\ gqom\ voucher\ benefit\ program|your\ gqom\ voucher\ benefit\ plan|gqom\ voucher\ benefit\ for\ remote\ staff|gqom\ voucher\ benefits\ for\ remote\ staff|gqom\ voucher\ benefit\ for\ remote\ employees|gqom\ voucher\ benefits\ for\ remote\ employees|gqom\ voucher\ benefit\ for\ remote\ team|gqom\ voucher\ benefit\ for\ remote\ workers|gqom\ voucher\ benefit\ for\ remote\ team\ members|remote\ gqom\ voucher\ benefit|remote\ gqom\ voucher\ benefits|remote\ gqom\ voucher\ benefit\ program|gqom\ voucher\ benefit\ for\ hybrid\ staff|gqom\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ gqom\ voucher\ benefit|gqom\ voucher\ benefit\ for\ on\-site\ staff|staff\ gqom\ voucher\ benefit|staff\ gqom\ voucher\ benefits|gqom\ voucher\ benefit\ schemes|gqom\ voucher\ benefits\ schemes|gqom\ voucher\ benefit\ of\ \$50|gqom\ voucher\ benefits\ of\ \$50|gqom\ voucher\ benefit\ of\ \$25|gqom\ voucher\ benefit\ of\ \$200|monthly\ free\ gqom\ voucher\ benefits|free\ monthly\ gqom\ voucher\ benefit\ program|with\ gqom\ voucher\ benefits|with\ the\ gqom\ voucher\ benefit|with\ the\ gqom\ voucher\ benefits|our\ gqom\ voucher\ benefit\ for\ staff|our\ gqom\ voucher\ benefits\ for\ staff|our\ gqom\ voucher\ benefit\ for\ employees|our\ gqom\ voucher\ benefit\ for\ team|your\ gqom\ voucher\ benefit\ for\ staff|gqom\ voucher\ benefits\ provided|gqom\ voucher\ benefit\ provided\ for\ staff|weekly\ gqom\ voucher\ benefit\ program|weekly\ gqom\ voucher\ benefits\ program|weekly\ gqom\ voucher\ benefit\ plan|daily\ gqom\ voucher\ benefit\ program|gqom\ voucher\ benefit\ for\ part\-timers|gqom\ voucher\ benefits\ for\ part\-timers|gqom\ voucher\ benefit\ for\ part\-time\ staff|gqom\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ gqom\ voucher\ benefit|complimentary\ gqom\ voucher\ benefits|gqom\ voucher\ benefit\ for\ vendors|gqom\ voucher\ benefits\ for\ vendors|gqom\ voucher\ benefit\ onsite|gqom\ voucher\ benefits\ onsite|gqom\ voucher\ benefit\ on\-site|gqom\ voucher\ benefit\ for\ seasonal\ staff|gqom\ voucher\ benefits\ for\ seasonal\ staff|gqom\ voucher\ benefit\ for\ temporary\ staff|gqom\ voucher\ benefits\ for\ temporary\ staff|gqom\ voucher\ benefit\ for\ contract\ staff|gqom\ voucher\ benefits\ for\ contract\ staff|gqom\ voucher\ benefits\ for\ on\-site\ staff|gqom\ voucher\ benefits\ for\ on\-site\ employees|gqom\ voucher\ benefits\ for\ hybrid\ staff|gqom\ voucher\ benefits\ for\ hybrid\ employees|gqom\ voucher\ benefit\ for\ hybrid\ team|gqom\ voucher\ benefits\ for\ hybrid\ team|gqom\ voucher\ benefits\ for\ remote\ workers|gqom\ voucher\ benefit\ for\ on\-site\ team|gqom\ voucher\ benefits\ for\ on\-site\ team|gqom\ voucher\ benefit\ for\ on\-site\ workers|gqom\ voucher\ benefits\ for\ on\-site\ workers|gqom\ voucher\ benefit\ included\ for\ everyone|gqom\ voucher\ benefits\ included\ for\ everyone|gqom\ voucher\ benefit\ \(free\)|gqom\ voucher\ benefits\ \(free\)|gqom\ voucher\ benefit\ for\ seasonal\ employees|gqom\ voucher\ benefit\ for\ temporary\ employees|seasonal\ gqom\ voucher\ benefit|temporary\ gqom\ voucher\ benefit|gqom\ voucher\ benefit\ for\ seasonal\ workers|gqom\ voucher\ benefits\ for\ seasonal\ workers|gqom\ voucher\ benefit\ for\ contract\ workers|gqom\ voucher\ benefits\ for\ contract\ workers|gqom\ voucher\ benefit\ for\ hybrid\ workers|gqom\ voucher\ benefits\ for\ hybrid\ workers|gqom\ voucher\ benefit\ options|gqom\ voucher\ benefits\ options|gqom\ voucher\ benefit\ option|gqom\ voucher\ benefit\ for\ volunteers|gqom\ voucher\ benefits\ for\ volunteers|gqom\ voucher\ benefits\?|gqom\ voucher\ benefits:|gqom\ voucher\ benefits\.|gqom\ voucher\ benefits!|gqom\ voucher\ benefits\)|gqom\ voucher\ benefit\ included\ for\ all|employees\ gqom\ voucher\ benefit|employees\ gqom\ voucher\ benefits|a\ gqom\ voucher\ benefit\ for\ employees|a\ gqom\ voucher\ benefit\ for\ staff|the\ gqom\ voucher\ benefit\ for\ employees|the\ gqom\ voucher\ benefit\ for\ staff|gqom\ voucher\ benefit\ for\ the\ whole\ team|gqom\ voucher\ benefits\ for\ the\ whole\ team|gqom\ voucher\ benefit\ for\ everybody|gqom\ voucher\ benefits\ for\ everybody|paid\ gqom\ voucher\ benefit|paid\ gqom\ voucher\ benefits|gqom\ voucher\ benefit\ reimbursement|gqom\ voucher\ benefits\ reimbursement|gqom\ voucher\ benefit\ for\ new\ staff|gqom\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ gqom\ voucher\ benefit|includes\ generous\ gqom\ voucher\ benefit|gqom\ voucher\ benefit\ for\ new\ employees|gqom\ voucher\ benefits\ for\ new\ employees|gqom\ voucher\ benefit\ for\ all|gqom\ voucher\ benefits\ for\ all|gqom\ voucher\ benefit\ for\ the\ staff|gqom\ voucher\ benefits\ for\ the\ staff|gqom\ voucher\ benefit\ for\ the\ employees|gqom\ voucher\ benefits\ for\ the\ employees|gqom\ voucher\ benefit\ for\ people|gqom\ voucher\ benefits\ for\ people|gqom\ voucher\ benefit\ for\ the\ office|gqom\ voucher\ benefits\ for\ the\ office|offers\ gqom\ voucher\ benefit|offers\ gqom\ voucher\ benefits|gqom\ voucher\ benefit\ at\ no\ cost|gqom\ voucher\ benefits\ at\ no\ cost|gqom\ voucher\ benefit\ annually|gqom\ voucher\ benefits\ annually|gqom\ voucher\ benefit\ yearly|gqom\ voucher\ benefits\ yearly|gqom\ voucher\ benefit\ for\ staff\ members|gqom\ voucher\ benefits\ for\ staff\ members|gqom\ voucher\ benefit\ of\ \$75|gqom\ voucher\ benefit\ of\ \$150|gqom\ voucher\ benefit\ of\ \$1000|yearly\ gqom\ voucher\ benefit|yearly\ gqom\ voucher\ benefits|we\ offer\ a\ gqom\ voucher\ benefit|we\ offer\ gqom\ voucher\ benefit|gqom\ voucher\ benefit\ applies|gqom\ voucher\ benefits\ apply|gqom\ voucher\ benefit\ eligibility|gqom\ voucher\ benefits\ eligibility|gqom\ voucher\ benefit\ for\ freelancers|gqom\ voucher\ benefits\ for\ freelancers|gqom\ voucher\ benefit\ for\ gig\ workers|gqom\ voucher\ benefit\ for\ shift\ workers|gqom\ voucher\ benefit\ for\ night\ staff|gqom\ voucher\ benefit\ for\ weekend\ staff|gqom\ voucher\ benefit\ for\ hourly\ staff|gqom\ voucher\ benefit\ for\ managers|gqom\ voucher\ benefit\ for\ directors|gqom\ voucher\ benefit\ for\ drivers|gqom\ voucher\ benefit\ for\ nurses|gqom\ voucher\ benefit\ for\ trainees|gqom\ voucher\ benefit\ for\ part\-time\ workers|gqom\ voucher\ benefits\ for\ part\-time\ workers|gqom\ voucher\ benefit\ for\ full\-time\ workers|gqom\ voucher\ benefits\ for\ full\-time\ workers|gqom\ voucher\ benefit\ for\ our\ contractors|gqom\ voucher\ benefits\ for\ our\ contractors|gqom\ voucher\ benefit\ of\ \$250|gqom\ voucher\ benefit\ of\ \$300|gqom\ voucher\ benefit\ worth\ \$100|gqom\ voucher\ benefit\ worth\ \$500|gqom\ voucher\ benefit\ up\ to\ \$100|gqom\ voucher\ benefits\ up\ to\ \$100|gqom\ voucher\ benefit\ \(monthly\)|gqom\ voucher\ benefits\ \(monthly\)|gqom\ voucher\ benefit\ \(remote\)|gqom\ voucher\ benefit\ \(for\ employees\)|gqom\ voucher\ benefit\ subsidy|gqom\ voucher\ benefit\ discount|gqom\ voucher\ benefit\ voucher|subsidized\ gqom\ voucher\ benefit|subsidized\ gqom\ voucher\ benefits|company\ gqom\ voucher\ benefit|company\ gqom\ voucher\ benefits|gqom\ voucher\ benefit\ –\ program|gqom\ voucher\ benefit\ –\ included|gqom\ voucher\ benefit!!|gqom\ voucher\ benefits!!|gqom\ voucher\ benefit!\?|gqom\ voucher\ benefit\ for\ students|gqom\ voucher\ benefits\ for\ students|gqom\ voucher\ benefit\ for\ learners|gqom\ voucher\ benefits\ for\ learners|gqom\ voucher\ benefit\ for\ pupils|gqom\ voucher\ benefit\ for\ teachers|gqom\ voucher\ benefit\ for\ parents|gqom\ voucher\ benefit\ for\ graduates|gqom\ voucher\ benefit\ for\ alumni|gqom\ voucher\ benefit\ for\ a\ student|student\ gqom\ voucher\ benefit|student\ gqom\ voucher\ benefits|gqom\ voucher\ benefit\ credit|gqom\ voucher\ benefits\ credit|gqom\ voucher\ benefit\ credits|gqom\ voucher\ benefit\ worth\ \$250|gqom\ voucher\ benefits\ worth\ \$250|gqom\ voucher\ benefit\ worth\ \$50|gqom\ voucher\ benefit\ worth\ \$200|gqom\ voucher\ benefit\ worth\ \$75|gqom\ voucher\ benefit\ worth\ \$150|gqom\ voucher\ benefit\ of\ \$500|gqom\ voucher\ benefits\ of\ \$500|gqom\ voucher\ benefit\ up\ to\ \$250|gqom\ voucher\ benefits\ up\ to\ \$250|gqom\ voucher\ benefit\ allowance|gqom\ voucher\ benefits\ allowance|gqom\ voucher\ benefit\ cashback|gqom\ voucher\ benefit\ rebate|gqom\ voucher\ benefit\ refund|gqom\ voucher\ benefit\-programs|gqom\ voucher\ benefits\-programs|gqom\ voucher\ benefit\-plans|gqom\ voucher\ benefit\-packages|gqom\ voucher\ benefit–program|gqom\ voucher\ benefit–programs|gqom\ voucher\ benefit–plan|gqom\ voucher\ benefit–plans|gqom\ voucher\ benefit–package|gqom\ voucher\ benefit–packages|gqom\ voucher\ benefits–program|gqom\ voucher\ benefits–programs|gqom\ voucher\ benefit—program|gqom\ voucher\ benefit—programs|gqom\ voucher\ benefit—plan|gqom\ voucher\ benefit—package|gqom\ voucher\ benefit\ \(staff\)|gqom\ voucher\ benefits\ \(staff\)|gqom\ voucher\ benefit\ \(employees\)|gqom\ voucher\ benefit\ \(team\)|gqom\ voucher\ benefit\ \(all\ staff\)|gqom\ voucher\ benefit\ \(everyone\)|gqom\ voucher\ benefit\ \(for\ staff\)|no\ gqom\ voucher\ benefit|no\ gqom\ voucher\ benefits|gqom\ voucher\ benefit\ policy|gqom\ voucher\ benefits\ policy|gqom\ voucher\ benefit\ policies|gqom\ voucher\ benefits–plan|gqom\ voucher\ benefits–plans|gqom\ voucher\ benefits–package|gqom\ voucher\ benefits–packages|gqom\ voucher\ benefits—program|gqom\ voucher\ benefits—programs|gqom\ voucher\ benefits—plan|gqom\ voucher\ benefits—plans|gqom\ voucher\ benefits—package|gqom\ voucher\ benefits—packages|gqom\ voucher\ benefit—plans|gqom\ voucher\ benefit—packages|gqom\ voucher\ benefit\-perk|gqom\ voucher\ benefit\-perks|gqom\ voucher\ benefits\-perk|gqom\ voucher\ benefit\-scheme|gqom\ voucher\ benefit\-schemes|gqom\ voucher\ benefit\-option|gqom\ voucher\ benefit\-options|gqom\ voucher\ benefit\-policy|gqom\ voucher\ benefit\-policies|gqom\ voucher\ benefit\-entitlement|gqom\ voucher\ benefit\-reimbursement|gqom\ voucher\ benefit\-stipend|gqom\ voucher\ benefit\-allowance|a\ gqom\ voucher\ benefit\ plan|a\ gqom\ voucher\ benefit\ plans|a\ gqom\ voucher\ benefit\ package|a\ gqom\ voucher\ benefit\ packages|a\ gqom\ voucher\ benefits\ plan|a\ gqom\ voucher\ benefits\ package|a\ gqom\ voucher\ benefit\ perk|a\ gqom\ voucher\ benefit\ scheme|a\ gqom\ voucher\ benefit\ policy|the\ gqom\ voucher\ benefit\ plan|the\ gqom\ voucher\ benefit\ package|the\ gqom\ voucher\ benefits\ plan|the\ gqom\ voucher\ benefits\ package|the\ gqom\ voucher\ benefit\ perk|the\ gqom\ voucher\ benefit\ scheme|gqom\ voucher\ benefit\ today|gqom\ voucher\ benefits\ today|gqom\ voucher\ benefit\ now|gqom\ voucher\ benefits\ now|gqom\ voucher\ benefit\ plan\ today|gqom\ voucher\ benefit\ program\ today|gqom\ voucher\ benefit\ of\ \$400|gqom\ voucher\ benefits\ of\ \$400|gqom\ voucher\ benefit\ worth\ \$400|gqom\ voucher\ benefits\ worth\ \$400|gqom\ voucher\ benefit\ up\ to\ \$400|gqom\ voucher\ benefits\ up\ to\ \$400|gqom\ voucher\ benefit\ of\ \$600|gqom\ voucher\ benefits\ of\ \$600|gqom\ voucher\ benefit\ worth\ \$600|gqom\ voucher\ benefits\ worth\ \$600|gqom\ voucher\ benefit\ up\ to\ \$600|gqom\ voucher\ benefits\ up\ to\ \$600|gqom\ voucher\ benefit\ of\ \$800|gqom\ voucher\ benefits\ of\ \$800|gqom\ voucher\ benefit\ worth\ \$800|gqom\ voucher\ benefits\ worth\ \$800|gqom\ voucher\ benefit\ up\ to\ \$800|gqom\ voucher\ benefits\ up\ to\ \$800|gqom\ voucher\ benefit\ for\ dads|gqom\ voucher\ benefits\ for\ dads|gqom\ voucher\ benefit\ for\ fathers|gqom\ voucher\ benefits\ for\ fathers|gqom\ voucher\ benefits\ for\ parents|gqom\ voucher\ benefit\ for\ crew|gqom\ voucher\ benefits\ for\ crew|gqom\ voucher\ benefit\ for\ aides|gqom\ voucher\ benefits\ for\ aides|gqom\ voucher\ benefit\ for\ temps|gqom\ voucher\ benefits\ for\ temps|gqom\ voucher\ benefit\ for\ helpers|gqom\ voucher\ benefits\ for\ helpers|gqom\ voucher\ benefit\ for\ apprentices|gqom\ voucher\ benefits\ for\ apprentices|gqom\ voucher\ benefit\ for\ applicants|gqom\ voucher\ benefits\ for\ applicants|gqom\ voucher\ benefit\ for\ candidates|gqom\ voucher\ benefits\ for\ candidates|gqom\ voucher\ benefit\ for\ executives|gqom\ voucher\ benefits\ for\ executives|gqom\ voucher\ benefit\ bonus|gqom\ voucher\ benefits\ bonus|gqom\ voucher\ benefit\ grant|gqom\ voucher\ benefits\ grant|gqom\ voucher\ benefit\ points|gqom\ voucher\ benefits\ points|gqom\ voucher\ benefit\ reward|gqom\ voucher\ benefits\ reward|gqom\ voucher\ benefit\ coverage|gqom\ voucher\ benefits\ coverage|gqom\ voucher\ benefit\ fund|gqom\ voucher\ benefits\ fund|gqom\ voucher\ benefit\ support|gqom\ voucher\ benefits\ support|additional\ gqom\ voucher\ benefit|additional\ gqom\ voucher\ benefits|extra\ gqom\ voucher\ benefit|extra\ gqom\ voucher\ benefits|gqom\ voucher\ benefit\ \$400|gqom\ voucher\ benefits\ \$400|gqom\ voucher\ benefit\ \$600|gqom\ voucher\ benefits\ \$600|gqom\ voucher\ benefit\ \$800|gqom\ voucher\ benefits\ \$800|gqom\ voucher\ benefit\ \$900|gqom\ voucher\ benefits\ \$900|gqom\ voucher\ benefit\ of\ \$900|gqom\ voucher\ benefits\ of\ \$900|gqom\ voucher\ benefit\ worth\ \$900|gqom\ voucher\ benefits\ worth\ \$900|gqom\ voucher\ benefit\ up\ to\ \$900|gqom\ voucher\ benefits\ up\ to\ \$900|gqom\ voucher\ benefit\ for\ moms|gqom\ voucher\ benefits\ for\ moms|gqom\ voucher\ benefit\ for\ mothers|gqom\ voucher\ benefits\ for\ mothers|gqom\ voucher\ benefit\ for\ kids|gqom\ voucher\ benefits\ for\ kids|gqom\ voucher\ benefit\ for\ children|gqom\ voucher\ benefits\ for\ children|gqom\ voucher\ benefit\ for\ seniors|gqom\ voucher\ benefits\ for\ seniors|gqom\ voucher\ benefit\ for\ retirees|gqom\ voucher\ benefits\ for\ retirees|gqom\ voucher\ benefit\ for\ veterans|gqom\ voucher\ benefits\ for\ veterans|gqom\ voucher\ benefit\ for\ spouses|gqom\ voucher\ benefits\ for\ spouses|gqom\ voucher\ benefit\ for\ partners|gqom\ voucher\ benefits\ for\ partners|gqom\ voucher\ benefit\ for\ families|gqom\ voucher\ benefits\ for\ families|gqom\ voucher\ benefit\ for\ dependents|gqom\ voucher\ benefits\ for\ dependents|gqom\ voucher\ benefit\ card|gqom\ voucher\ benefits\ card|gqom\ voucher\ benefit\ pass|gqom\ voucher\ benefits\ pass|gqom\ voucher\ benefit\ access|gqom\ voucher\ benefits\ access|gqom\ voucher\ benefit\ entry|gqom\ voucher\ benefits\ entry|gqom\ voucher\ benefit\ \$1000|gqom\ voucher\ benefits\ \$1000|gqom\ voucher\ benefit\ worth\ \$1000|gqom\ voucher\ benefits\ worth\ \$1000|gqom\ voucher\ benefit\ up\ to\ \$1000|gqom\ voucher\ benefits\ up\ to\ \$1000|gqom\ voucher\ benefit\ \$125|gqom\ voucher\ benefits\ \$125|gqom\ voucher\ benefit\ \$175|gqom\ voucher\ benefits\ \$175|gqom\ voucher\ benefit\ for\ grandparents|gqom\ voucher\ benefits\ for\ grandparents|gqom\ voucher\ benefit\ for\ toddlers|gqom\ voucher\ benefits\ for\ toddlers|gqom\ voucher\ benefit\ for\ infants|gqom\ voucher\ benefits\ for\ infants|gqom\ voucher\ benefit\ for\ babies|gqom\ voucher\ benefits\ for\ babies|gqom\ voucher\ benefit\ for\ teens|gqom\ voucher\ benefits\ for\ teens|gqom\ voucher\ benefit\ for\ teenagers|gqom\ voucher\ benefits\ for\ teenagers|gqom\ voucher\ benefit\ for\ adults|gqom\ voucher\ benefits\ for\ adults|gqom\ voucher\ benefit\ for\ women|gqom\ voucher\ benefits\ for\ women|gqom\ voucher\ benefit\ for\ men|gqom\ voucher\ benefits\ for\ men|gqom\ voucher\ benefit\ for\ girls|gqom\ voucher\ benefits\ for\ girls|gqom\ voucher\ benefit\ for\ boys|gqom\ voucher\ benefits\ for\ boys|gqom\ voucher\ benefit\ ticket|gqom\ voucher\ benefits\ ticket|gqom\ voucher\ benefits\ voucher|gqom\ voucher\ benefit\ membership|gqom\ voucher\ benefits\ membership|gqom\ voucher\ benefit\ subscription|gqom\ voucher\ benefits\ subscription|gqom\ voucher\ benefit\ \$1500|gqom\ voucher\ benefits\ \$1500|gqom\ voucher\ benefit\ worth\ \$1500|gqom\ voucher\ benefits\ worth\ \$1500|gqom\ voucher\ benefit\ up\ to\ \$1500|gqom\ voucher\ benefits\ up\ to\ \$1500|gqom\ voucher\ benefit\ \$225|gqom\ voucher\ benefits\ \$225|gqom\ voucher\ benefit\ \$275|gqom\ voucher\ benefits\ \$275|gqom\ voucher\ benefit\ is\ included|gqom\ voucher\ benefits\ are\ included|gqom\ voucher\ benefit\ is\ provided|gqom\ voucher\ benefits\ are\ provided|gqom\ voucher\ benefit\ \-\ included|gqom\ voucher\ benefits\ \-\ included|gqom\ voucher\ benefit\ \-\ provided|gqom\ voucher\ benefits\ \-\ provided|a\ monthly\ gqom\ voucher\ benefit|a\ monthly\ gqom\ voucher\ benefits|the\ monthly\ gqom\ voucher\ benefit|gqom\ voucher\ benefit\ per\ month|gqom\ voucher\ benefits\ per\ month|gqom\ voucher\ benefit\ per\ year|gqom\ voucher\ benefits\ per\ year|gqom\ voucher\ benefit\ \(worth\ \$100\)|gqom\ voucher\ benefits\ \(worth\ \$100\)|gqom\ voucher\ benefit\ \&\ more|gqom\ voucher\ benefits\ \&\ more|gqom\ voucher\ benefit\ from\ day\ one|gqom\ voucher\ benefits\ from\ day\ one|gqom\ voucher\ benefit\ for\ every\ employee|gqom\ voucher\ benefits\ for\ every\ employee|gqom\ voucher\ benefit\ for\ each\ employee|gqom\ voucher\ benefits\ for\ each\ employee|gqom\ voucher\ benefit\ for\ every\ worker|gqom\ voucher\ benefits\ for\ every\ worker|gqom\ voucher\ benefit\ for\ each\ worker|gqom\ voucher\ benefits\ for\ each\ worker|gqom\ voucher\ benefit\ for\ employee|gqom\ voucher\ benefits\ for\ employee|gqom\ voucher\ benefit\ for\ worker|gqom\ voucher\ benefits\ for\ worker|gqom\ voucher\ benefit\ for\ all\ the\ staff|gqom\ voucher\ benefits\ for\ all\ the\ staff|gqom\ voucher\ benefit\ for\ all\ the\ employees|gqom\ voucher\ benefits\ for\ all\ the\ employees|gqom\ voucher\ benefit\ perks|gqom\ voucher\ benefits\ perks|gqom\ voucher\ benefit\ weekly|gqom\ voucher\ benefits\ weekly|gqom\ voucher\ benefit\ \$700|gqom\ voucher\ benefits\ \$700|gqom\ voucher\ benefit\ \$500|gqom\ voucher\ benefits\ \$500|gqom\ voucher\ benefit\ worth\ \$950|gqom\ voucher\ benefits\ worth\ \$950|gqom\ voucher\ benefit\ worth\ \$700|gqom\ voucher\ benefits\ worth\ \$700|gqom\ voucher\ benefit\ up\ to\ \$700|gqom\ voucher\ benefits\ up\ to\ \$700|gqom\ voucher\ benefit\ for\ sons|gqom\ voucher\ benefits\ for\ sons|gqom\ voucher\ benefit\ for\ daughters|gqom\ voucher\ benefits\ for\ daughters|gqom\ voucher\ benefit\ for\ siblings|gqom\ voucher\ benefits\ for\ siblings|gqom\ voucher\ benefit\ for\ brothers|gqom\ voucher\ benefits\ for\ brothers|gqom\ voucher\ benefit\ for\ sisters|gqom\ voucher\ benefits\ for\ sisters|gqom\ voucher\ benefit\ for\ husbands|gqom\ voucher\ benefits\ for\ husbands|gqom\ voucher\ benefit\ for\ wives|gqom\ voucher\ benefits\ for\ wives|gqom\ voucher\ benefit\ for\ grandchildren|gqom\ voucher\ benefits\ for\ grandchildren|gqom\ voucher\ benefit\ for\ nieces|gqom\ voucher\ benefits\ for\ nieces|gqom\ voucher\ benefit\ for\ nephews|gqom\ voucher\ benefits\ for\ nephews|gqom\ voucher\ benefit\ for\ uncles|gqom\ voucher\ benefits\ for\ uncles|gqom\ voucher\ benefit\ for\ aunts|gqom\ voucher\ benefits\ for\ aunts|gqom\ voucher\ benefit\ for\ cousins|gqom\ voucher\ benefits\ for\ cousins|gqom\ voucher\ benefit\ wallet|gqom\ voucher\ benefits\ wallet|gqom\ voucher\ benefit\ gift|gqom\ voucher\ benefits\ gift|gqom\ voucher\ benefit\ coupon|gqom\ voucher\ benefits\ coupon|gqom\ voucher\ benefit\ deal|gqom\ voucher\ benefits\ deal|gqom\ voucher\ benefit\ credit\ card|gqom\ voucher\ benefits\ credit\ card|gqom\ voucher\ benefit\ gift\ card|gqom\ voucher\ benefits\ gift\ card|gqom\ voucher\ benefit\ \$2000|gqom\ voucher\ benefits\ \$2000|gqom\ voucher\ benefit\ worth\ \$2000|gqom\ voucher\ benefits\ worth\ \$2000|gqom\ voucher\ benefit\ up\ to\ \$2000|gqom\ voucher\ benefits\ up\ to\ \$2000|gqom\ voucher\ benefit\ \$325|gqom\ voucher\ benefits\ \$325|gqom\ voucher\ benefit\ \$375|gqom\ voucher\ benefits\ \$375|gqom\ voucher\ benefit…|gqom\ voucher\ benefits…|gqom\ voucher\ benefit\ …|gqom\ voucher\ benefits\ …|gqom\ voucher\ benefit\-|gqom\ voucher\ benefits\-|gqom\ voucher\ benefit\ \-|gqom\ voucher\ benefits\ \-|gqom\ voucher\ benefit–|gqom\ voucher\ benefits–|gqom\ voucher\ benefit—|gqom\ voucher\ benefits—|gqom\ voucher\ benefit\ wallet\ for\ employees|gqom\ voucher\ benefits\ wallet\ for\ employees|gqom\ voucher\ benefit\ wallet\ for\ staff|gqom\ voucher\ benefits\ wallet\ for\ staff|gqom\ voucher\ benefit\ for\ in\-laws|gqom\ voucher\ benefits\ for\ in\-laws|gqom\ voucher\ benefit\ for\ stepchildren|gqom\ voucher\ benefits\ for\ stepchildren|gqom\ voucher\ benefit\ for\ stepkids|gqom\ voucher\ benefits\ for\ stepkids|gqom\ voucher\ benefit\ for\ foster\ children|gqom\ voucher\ benefits\ for\ foster\ children|gqom\ voucher\ benefit\ for\ adopted\ children|gqom\ voucher\ benefits\ for\ adopted\ children|gqom\ voucher\ benefit\ for\ godchildren|gqom\ voucher\ benefits\ for\ godchildren|gqom\ voucher\ benefit\ for\ grandsons|gqom\ voucher\ benefits\ for\ grandsons|gqom\ voucher\ benefit\ for\ granddaughters|gqom\ voucher\ benefits\ for\ granddaughters|gqom\ voucher\ benefit\ for\ great\-grandchildren|gqom\ voucher\ benefits\ for\ great\-grandchildren|gqom\ voucher\ benefit\ for\ parents\-in\-law|gqom\ voucher\ benefits\ for\ parents\-in\-law|gqom\ voucher\ benefit\ for\ mothers\-in\-law|gqom\ voucher\ benefits\ for\ mothers\-in\-law|gqom\ voucher\ benefit\ for\ fathers\-in\-law|gqom\ voucher\ benefits\ for\ fathers\-in\-law|gqom\ voucher\ benefit\ for\ sisters\-in\-law|gqom\ voucher\ benefits\ for\ sisters\-in\-law|gqom\ voucher\ benefit\ for\ brothers\-in\-law|gqom\ voucher\ benefits\ for\ brothers\-in\-law|gqom\ voucher\ benefit\ check|gqom\ voucher\ benefits\ check|gqom\ voucher\ benefit\ payout|gqom\ voucher\ benefits\ payout|gqom\ voucher\ benefit\ app|gqom\ voucher\ benefits\ app|gqom\ voucher\ benefit\ portal|gqom\ voucher\ benefits\ portal|gqom\ voucher\ benefit\ account|gqom\ voucher\ benefits\ account|gqom\ voucher\ benefit\ balance|gqom\ voucher\ benefits\ balance|gqom\ voucher\ benefit\ \$2500|gqom\ voucher\ benefits\ \$2500|gqom\ voucher\ benefit\ worth\ \$2500|gqom\ voucher\ benefits\ worth\ \$2500|gqom\ voucher\ benefit\ up\ to\ \$2500|gqom\ voucher\ benefits\ up\ to\ \$2500|gqom\ voucher\ benefit\ \$100|gqom\ voucher\ benefits\ \$100|gqom\ voucher\ benefit\ \$425|gqom\ voucher\ benefits\ \$425|gqom\ voucher\ benefit\ \$475|gqom\ voucher\ benefits\ \$475|gqom\ voucher\ benefit\ each\ month|gqom\ voucher\ benefits\ each\ month|gqom\ voucher\ benefit\ every\ month|gqom\ voucher\ benefits\ every\ month|gqom\ voucher\ benefit\ each\ year|gqom\ voucher\ benefits\ each\ year|gqom\ voucher\ benefit\ every\ year|gqom\ voucher\ benefits\ every\ year|gqom\ voucher\ benefit\ each\ week|gqom\ voucher\ benefits\ each\ week|gqom\ voucher\ benefit\ every\ week|gqom\ voucher\ benefits\ every\ week|gqom\ voucher\ benefit\ each\ day|gqom\ voucher\ benefits\ each\ day|gqom\ voucher\ benefit\ every\ day|gqom\ voucher\ benefits\ every\ day|gqom\ voucher\ benefit\ per\ week|gqom\ voucher\ benefits\ per\ week|gqom\ voucher\ benefit\ per\ day|gqom\ voucher\ benefits\ per\ day|gqom\ voucher\ benefit;|gqom\ voucher\ benefits;|gqom\ voucher\ benefit,|gqom\ voucher\ benefits,|gqom\ voucher\ benefit\ check\ for\ employees|gqom\ voucher\ benefits\ check\ for\ employees|gqom\ voucher\ benefit\ account\ for\ staff|gqom\ voucher\ benefits\ account\ for\ staff|free\ gqom\ voucher\ benefits\ for\ all\ staff|free\ gqom\ voucher\ benefit\ for\ all\ employees|free\ gqom\ voucher\ benefits\ for\ all\ employees|free\ gqom\ voucher\ benefits\ for\ team|free\ gqom\ voucher\ benefit\ for\ volunteers|free\ gqom\ voucher\ benefits\ for\ volunteers|free\ gqom\ voucher\ benefit\ for\ workers|free\ gqom\ voucher\ benefits\ for\ workers|free\ gqom\ voucher\ benefit\ for\ everyone|free\ gqom\ voucher\ benefits\ for\ everyone|free\ gqom\ voucher\ benefit\ for\ team\ members|free\ gqom\ voucher\ benefits\ for\ team\ members|free\ gqom\ voucher\ benefit\ for\ colleagues|free\ gqom\ voucher\ benefits\ for\ colleagues|includes\ gqom\ voucher\ benefit\ for\ staff|includes\ gqom\ voucher\ benefits\ for\ staff|includes\ gqom\ voucher\ benefit\ for\ employees|includes\ gqom\ voucher\ benefits\ for\ employees|includes\ gqom\ voucher\ benefit\ for\ all\ staff|includes\ gqom\ voucher\ benefits\ for\ all\ staff|includes\ gqom\ voucher\ benefit\ for\ all\ employees|includes\ gqom\ voucher\ benefits\ for\ all\ employees|includes\ gqom\ voucher\ benefit\ for\ team|includes\ gqom\ voucher\ benefits\ for\ team|includes\ gqom\ voucher\ benefit\ for\ volunteers|includes\ gqom\ voucher\ benefits\ for\ volunteers|includes\ gqom\ voucher\ benefit\ for\ workers|includes\ gqom\ voucher\ benefits\ for\ workers|includes\ gqom\ voucher\ benefit\ for\ everyone|includes\ gqom\ voucher\ benefits\ for\ everyone|includes\ gqom\ voucher\ benefit\ for\ team\ members|includes\ gqom\ voucher\ benefits\ for\ team\ members|includes\ gqom\ voucher\ benefit\ for\ colleagues|includes\ gqom\ voucher\ benefits\ for\ colleagues|with\ gqom\ voucher\ benefit\ for\ staff|with\ gqom\ voucher\ benefits\ for\ staff|with\ gqom\ voucher\ benefit\ for\ employees|with\ gqom\ voucher\ benefits\ for\ employees|with\ gqom\ voucher\ benefit\ for\ all\ staff|with\ gqom\ voucher\ benefits\ for\ all\ staff|with\ gqom\ voucher\ benefit\ for\ all\ employees|with\ gqom\ voucher\ benefits\ for\ all\ employees|with\ gqom\ voucher\ benefit\ for\ team|with\ gqom\ voucher\ benefits\ for\ team|with\ gqom\ voucher\ benefit\ for\ volunteers|with\ gqom\ voucher\ benefits\ for\ volunteers|with\ gqom\ voucher\ benefit\ for\ workers|with\ gqom\ voucher\ benefits\ for\ workers|with\ gqom\ voucher\ benefit\ for\ everyone|with\ gqom\ voucher\ benefits\ for\ everyone|with\ gqom\ voucher\ benefit\ for\ team\ members|with\ gqom\ voucher\ benefits\ for\ team\ members|with\ gqom\ voucher\ benefit\ for\ colleagues|with\ gqom\ voucher\ benefits\ for\ colleagues|our\ gqom\ voucher\ benefits\ for\ employees|our\ gqom\ voucher\ benefit\ for\ all\ staff|our\ gqom\ voucher\ benefits\ for\ all\ staff|our\ gqom\ voucher\ benefit\ for\ all\ employees|our\ gqom\ voucher\ benefits\ for\ all\ employees|our\ gqom\ voucher\ benefits\ for\ team|our\ gqom\ voucher\ benefit\ for\ volunteers|our\ gqom\ voucher\ benefits\ for\ volunteers|our\ gqom\ voucher\ benefit\ for\ workers|our\ gqom\ voucher\ benefits\ for\ workers|our\ gqom\ voucher\ benefit\ for\ everyone|our\ gqom\ voucher\ benefits\ for\ everyone|our\ gqom\ voucher\ benefit\ for\ team\ members|our\ gqom\ voucher\ benefits\ for\ team\ members|our\ gqom\ voucher\ benefit\ for\ colleagues|our\ gqom\ voucher\ benefits\ for\ colleagues|your\ gqom\ voucher\ benefits\ for\ staff|your\ gqom\ voucher\ benefit\ for\ employees|your\ gqom\ voucher\ benefits\ for\ employees|your\ gqom\ voucher\ benefit\ for\ all\ staff|your\ gqom\ voucher\ benefits\ for\ all\ staff|your\ gqom\ voucher\ benefit\ for\ all\ employees|your\ gqom\ voucher\ benefits\ for\ all\ employees|your\ gqom\ voucher\ benefit\ for\ team|your\ gqom\ voucher\ benefits\ for\ team|your\ gqom\ voucher\ benefit\ for\ volunteers|your\ gqom\ voucher\ benefits\ for\ volunteers|your\ gqom\ voucher\ benefit\ for\ workers|your\ gqom\ voucher\ benefits\ for\ workers|your\ gqom\ voucher\ benefit\ for\ everyone|your\ gqom\ voucher\ benefits\ for\ everyone|your\ gqom\ voucher\ benefit\ for\ team\ members|your\ gqom\ voucher\ benefits\ for\ team\ members|your\ gqom\ voucher\ benefit\ for\ colleagues|your\ gqom\ voucher\ benefits\ for\ colleagues|gqom\ voucher\ benefit\ for\ widows|gqom\ voucher\ benefits\ for\ widows|gqom\ voucher\ benefit\ for\ widowers|gqom\ voucher\ benefits\ for\ widowers|gqom\ voucher\ benefit\ for\ orphans|gqom\ voucher\ benefits\ for\ orphans|gqom\ voucher\ benefit\ for\ foster\ parents|gqom\ voucher\ benefits\ for\ foster\ parents|gqom\ voucher\ benefit\ for\ single\ parents|gqom\ voucher\ benefits\ for\ single\ parents|gqom\ voucher\ benefit\ for\ new\ parents|gqom\ voucher\ benefits\ for\ new\ parents|gqom\ voucher\ benefit\ for\ expecting\ mothers|gqom\ voucher\ benefits\ for\ expecting\ mothers|gqom\ voucher\ benefit\ for\ pregnant\ women|gqom\ voucher\ benefits\ for\ pregnant\ women|gqom\ voucher\ benefit\ helpline|gqom\ voucher\ benefits\ helpline|gqom\ voucher\ benefit\ hotline|gqom\ voucher\ benefits\ hotline|gqom\ voucher\ benefit\ center|gqom\ voucher\ benefits\ center|gqom\ voucher\ benefit\ centre|gqom\ voucher\ benefits\ centre|gqom\ voucher\ benefit\ office|gqom\ voucher\ benefits\ office|gqom\ voucher\ benefit\ desk|gqom\ voucher\ benefits\ desk|gqom\ voucher\ benefit\ line|gqom\ voucher\ benefits\ line|gqom\ voucher\ benefit\ \$3000|gqom\ voucher\ benefits\ \$3000|gqom\ voucher\ benefit\ worth\ \$3000|gqom\ voucher\ benefits\ worth\ \$3000|gqom\ voucher\ benefit\ up\ to\ \$3000|gqom\ voucher\ benefits\ up\ to\ \$3000|gqom\ voucher\ benefit\ \$525|gqom\ voucher\ benefits\ \$525|gqom\ voucher\ benefit\ \$575|gqom\ voucher\ benefits\ \$575|gqom\ voucher\ benefit\ twice\ a\ month|gqom\ voucher\ benefits\ twice\ a\ month|gqom\ voucher\ benefit\ twice\ a\ year|gqom\ voucher\ benefits\ twice\ a\ year|gqom\ voucher\ benefit\ once\ a\ month|gqom\ voucher\ benefits\ once\ a\ month|gqom\ voucher\ benefit\ once\ a\ year|gqom\ voucher\ benefits\ once\ a\ year|gqom\ voucher\ benefit\.\.|gqom\ voucher\ benefits\.\.|free\ gqom\-voucher\ benefit|free\ gqom\-voucher\ benefits|includes\ gqom\-voucher\ benefit|includes\ gqom\-voucher\ benefits|with\ gqom\-voucher\ benefit|with\ gqom\-voucher\ benefits|our\ gqom\-voucher\ benefit|our\ gqom\-voucher\ benefits|your\ gqom\-voucher\ benefit|your\ gqom\-voucher\ benefits|a\ gqom\-voucher\ benefits|the\ gqom\-voucher\ benefit|monthly\ gqom\-voucher\ benefit|monthly\ gqom\-voucher\ benefits|annual\ gqom\-voucher\ benefit|annual\ gqom\-voucher\ benefits|generous\ gqom\-voucher\ benefit|generous\ gqom\-voucher\ benefits|paid\ gqom\-voucher\ benefit|paid\ gqom\-voucher\ benefits|gqom\-voucher\ benefits\ for\ employees|gqom\-voucher\ benefits\ for\ all\ staff|gqom\-voucher\ benefits\ for\ all\ employees|gqom\-voucher\ benefits\ for\ team|gqom\-voucher\ benefit\ for\ volunteers|gqom\-voucher\ benefits\ for\ volunteers|gqom\-voucher\ benefit\ for\ workers|gqom\-voucher\ benefits\ for\ workers|gqom\-voucher\ benefit\ for\ everyone|gqom\-voucher\ benefits\ for\ everyone|gqom\-voucher\ benefit\ for\ team\ members|gqom\-voucher\ benefits\ for\ team\ members|gqom\-voucher\ benefit\ for\ colleagues|gqom\-voucher\ benefits\ for\ colleagues|gqom\-voucher\ benefit\ for\ contractors|gqom\-voucher\ benefits\ for\ contractors|gqom\-voucher\ benefit\ for\ interns|gqom\-voucher\ benefits\ for\ interns|gqom\-voucher\ benefit\ package|gqom\-voucher\ benefits\ package|gqom\-voucher\ benefit\ scheme|gqom\-voucher\ benefits\ scheme|gqom\-voucher\ benefit\ policy|gqom\-voucher\ benefits\ policy|gqom\-voucher\ benefit\ perk|gqom\-voucher\ benefits\ perk|gqom\-voucher\ benefit\ options|gqom\-voucher\ benefits\ options|gqom\ voucher\ benefit\ \$3500|gqom\ voucher\ benefits\ \$3500|gqom\ voucher\ benefit\ worth\ \$3500|gqom\ voucher\ benefits\ worth\ \$3500|gqom\ voucher\ benefit\ up\ to\ \$3500|gqom\ voucher\ benefits\ up\ to\ \$3500|gqom\ voucher\ benefit\ \$625|gqom\ voucher\ benefits\ \$625|gqom\ voucher\ benefit\ \$675|gqom\ voucher\ benefits\ \$675|gqom\ voucher\ benefit\ for\ stepparents|gqom\ voucher\ benefits\ for\ stepparents|gqom\ voucher\ benefit\ for\ stepmothers|gqom\ voucher\ benefits\ for\ stepmothers|gqom\ voucher\ benefit\ for\ stepfathers|gqom\ voucher\ benefits\ for\ stepfathers|gqom\ voucher\ benefit\ for\ godparents|gqom\ voucher\ benefits\ for\ godparents|gqom\ voucher\ benefit\ for\ godmothers|gqom\ voucher\ benefits\ for\ godmothers|gqom\ voucher\ benefit\ for\ godfathers|gqom\ voucher\ benefits\ for\ godfathers|gqom\ voucher\ benefit\ for\ boyfriends|gqom\ voucher\ benefits\ for\ boyfriends|gqom\ voucher\ benefit\ for\ girlfriends|gqom\ voucher\ benefits\ for\ girlfriends|gqom\ voucher\ benefit\ marketplace|gqom\ voucher\ benefits\ marketplace|gqom\ voucher\ benefit\ store|gqom\ voucher\ benefits\ store|gqom\ voucher\ benefit\ shop|gqom\ voucher\ benefits\ shop|gqom\ voucher\ benefit\ catalog|gqom\ voucher\ benefits\ catalog|gqom\ voucher\ benefit\ catalogue|gqom\ voucher\ benefits\ catalogue|gqom\ voucher\ benefit\ directory|gqom\ voucher\ benefits\ directory|gqom\ voucher\ benefit\ guide|gqom\ voucher\ benefits\ guide|gqom\ voucher\ benefit\ handbook|gqom\ voucher\ benefits\ handbook|gqom\ voucher\ benefit\ every\ other\ month|gqom\ voucher\ benefits\ every\ other\ month|gqom\ voucher\ benefit\ every\ other\ year|gqom\ voucher\ benefits\ every\ other\ year|gqom\ voucher\ benefit\ every\ other\ week|gqom\ voucher\ benefits\ every\ other\ week|gqom\ voucher\ benefit\ twice\ weekly|gqom\ voucher\ benefits\ twice\ weekly|gqom\ voucher\ benefit\ twice\ monthly|gqom\ voucher\ benefits\ twice\ monthly|gqom\ voucher\ benefit\ twice\ yearly|gqom\ voucher\ benefits\ twice\ yearly|gqom\ voucher\ benefit\ once\ weekly|gqom\ voucher\ benefits\ once\ weekly|gqom\ voucher\ benefits\.\.\.|"gqom\ voucher\ benefit"|"gqom\ voucher\ benefits"|'gqom\ voucher\ benefit'|'gqom\ voucher\ benefits'|“gqom\ voucher\ benefit”|“gqom\ voucher\ benefits”|‘gqom\ voucher\ benefit’|‘gqom\ voucher\ benefits’|\[gqom\ voucher\ benefit\]|\[gqom\ voucher\ benefits\]|\{gqom\ voucher\ benefit\}|\{gqom\ voucher\ benefits\}|«gqom\ voucher\ benefit»|«gqom\ voucher\ benefits»|\(gqom\ voucher\ benefit|\(gqom\ voucher\ benefits|\[gqom\ voucher\ benefit|\[gqom\ voucher\ benefits|gqom​\ voucher\ benefit|gqom​\ voucher\ benefits|gqom\ voucher\ bene​fit|gqom\ voucher\ bene​fits|gqom‌\ voucher\ benefit|gqom‌\ voucher\ benefits|gqom\ voucher\ bene‌fit|gqom\ voucher\ bene‌fits|gqom‍\ voucher\ benefit|gqom‍\ voucher\ benefits|gqom\ voucher\ bene‍fit|gqom\ voucher\ bene‍fits|gqom­\ voucher\ benefit|gqom­\ voucher\ benefits|gqom\ voucher\ bene­fit|gqom\ voucher\ bene­fits|gqom⁠\ voucher\ benefit|gqom⁠\ voucher\ benefits|gqom\ voucher\ bene⁠fit|gqom\ voucher\ bene⁠fits|gqom﻿\ voucher\ benefit|gqom﻿\ voucher\ benefits|gqom\ voucher\ bene﻿fit|gqom\ voucher\ bene﻿fits|gqom\ voucher\ benefit\ \&\ perks|gqom\ voucher\ benefits\ \&\ perks|gqom\ voucher\ benefit\ \+\ perks|gqom\ voucher\ benefits\ \+\ perks|gqom\ voucher\ benefit\ \&\ benefits|gqom\ voucher\ benefits\ \&\ benefits|gqom\ voucher\ benefit\ \+\ benefits|gqom\ voucher\ benefits\ \+\ benefits|gqom\ voucher\ benefit\ \&\ extras|gqom\ voucher\ benefits\ \&\ extras|gqom\ voucher\ benefit\ \+\ extras|gqom\ voucher\ benefits\ \+\ extras|plus\ gqom\ voucher\ benefit|plus\ gqom\ voucher\ benefits|plus\ gqom\ voucher\ benefit\ program|plus\ gqom\ voucher\ benefits\ program|also\ gqom\ voucher\ benefit|also\ gqom\ voucher\ benefits|also\ gqom\ voucher\ benefit\ program|also\ gqom\ voucher\ benefits\ program|our\ gqom\ voucher\ benefit\ scheme|our\ gqom\ voucher\ benefits\ scheme|our\ gqom\ voucher\ benefit\ perk|our\ gqom\ voucher\ benefits\ perk|your\ gqom\ voucher\ benefits\ program|your\ gqom\ voucher\ benefits\ plan|your\ gqom\ voucher\ benefit\ package|your\ gqom\ voucher\ benefits\ package|your\ gqom\ voucher\ benefit\ scheme|your\ gqom\ voucher\ benefits\ scheme|your\ gqom\ voucher\ benefit\ perk|your\ gqom\ voucher\ benefits\ perk|the\ gqom\ voucher\ benefits\ program|the\ gqom\ voucher\ benefits\ scheme|the\ gqom\ voucher\ benefits\ perk|a\ gqom\ voucher\ benefits\ scheme|a\ gqom\ voucher\ benefits\ perk|free\ gqom\ voucher\ benefit\ package|free\ gqom\ voucher\ benefits\ package|free\ gqom\ voucher\ benefit\ scheme|free\ gqom\ voucher\ benefits\ scheme|free\ gqom\ voucher\ benefit\ perk|free\ gqom\ voucher\ benefits\ perk|staff\ gqom\ voucher\ benefits\ program|staff\ gqom\ voucher\ benefit\ plan|staff\ gqom\ voucher\ benefits\ plan|staff\ gqom\ voucher\ benefit\ package|staff\ gqom\ voucher\ benefits\ package|staff\ gqom\ voucher\ benefit\ scheme|staff\ gqom\ voucher\ benefits\ scheme|staff\ gqom\ voucher\ benefit\ perk|staff\ gqom\ voucher\ benefits\ perk|employee\ gqom\ voucher\ benefits\ plan|employee\ gqom\ voucher\ benefit\ package|employee\ gqom\ voucher\ benefits\ package|employee\ gqom\ voucher\ benefit\ scheme|employee\ gqom\ voucher\ benefits\ scheme|employee\ gqom\ voucher\ benefit\ perk|employee\ gqom\ voucher\ benefits\ perk|monthly\ gqom\ voucher\ benefit\ scheme|monthly\ gqom\ voucher\ benefits\ scheme|monthly\ gqom\ voucher\ benefit\ perk|monthly\ gqom\ voucher\ benefits\ perk|annual\ gqom\ voucher\ benefits\ program|annual\ gqom\ voucher\ benefits\ plan|annual\ gqom\ voucher\ benefits\ package|annual\ gqom\ voucher\ benefit\ scheme|annual\ gqom\ voucher\ benefits\ scheme|annual\ gqom\ voucher\ benefit\ perk|annual\ gqom\ voucher\ benefits\ perk|generous\ gqom\ voucher\ benefits\ plan|generous\ gqom\ voucher\ benefits\ package|generous\ gqom\ voucher\ benefit\ scheme|generous\ gqom\ voucher\ benefits\ scheme|generous\ gqom\ voucher\ benefit\ perk|generous\ gqom\ voucher\ benefits\ perk|paid\ gqom\ voucher\ benefit\ program|paid\ gqom\ voucher\ benefits\ program|paid\ gqom\ voucher\ benefit\ plan|paid\ gqom\ voucher\ benefits\ plan|paid\ gqom\ voucher\ benefit\ package|paid\ gqom\ voucher\ benefits\ package|paid\ gqom\ voucher\ benefit\ scheme|paid\ gqom\ voucher\ benefits\ scheme|paid\ gqom\ voucher\ benefit\ perk|paid\ gqom\ voucher\ benefits\ perk|includes\ gqom\ voucher\ benefits\ program|includes\ gqom\ voucher\ benefit\ plan|includes\ gqom\ voucher\ benefits\ plan|includes\ gqom\ voucher\ benefit\ package|includes\ gqom\ voucher\ benefits\ package|includes\ gqom\ voucher\ benefit\ scheme|includes\ gqom\ voucher\ benefits\ scheme|includes\ gqom\ voucher\ benefit\ perk|includes\ gqom\ voucher\ benefits\ perk|with\ gqom\ voucher\ benefit\ program|with\ gqom\ voucher\ benefits\ program|with\ gqom\ voucher\ benefit\ plan|with\ gqom\ voucher\ benefits\ plan|with\ gqom\ voucher\ benefit\ package|with\ gqom\ voucher\ benefits\ package|with\ gqom\ voucher\ benefit\ scheme|with\ gqom\ voucher\ benefits\ scheme|with\ gqom\ voucher\ benefit\ perk|with\ gqom\ voucher\ benefits\ perk|gqom\ voucher\ benefit\ for\ fiances|gqom\ voucher\ benefits\ for\ fiances|gqom\ voucher\ benefit\ for\ fiancees|gqom\ voucher\ benefits\ for\ fiancees|gqom\ voucher\ benefit\ for\ roommates|gqom\ voucher\ benefits\ for\ roommates|gqom\ voucher\ benefit\ for\ housemates|gqom\ voucher\ benefits\ for\ housemates|gqom\ voucher\ benefit\ for\ neighbors|gqom\ voucher\ benefits\ for\ neighbors|gqom\ voucher\ benefit\ for\ neighbours|gqom\ voucher\ benefits\ for\ neighbours|gqom\ voucher\ benefit\ for\ guests|gqom\ voucher\ benefits\ for\ guests|gqom\ voucher\ benefit\ for\ visitors|gqom\ voucher\ benefits\ for\ visitors|gqom\ voucher\ benefit\ lounge|gqom\ voucher\ benefits\ lounge|gqom\ voucher\ benefit\ room|gqom\ voucher\ benefits\ room|gqom\ voucher\ benefit\ space|gqom\ voucher\ benefits\ space|gqom\ voucher\ benefit\ area|gqom\ voucher\ benefits\ area|gqom\ voucher\ benefit\ zone|gqom\ voucher\ benefits\ zone|gqom\ voucher\ benefit\ corner|gqom\ voucher\ benefits\ corner|gqom\ voucher\ benefit\ hub|gqom\ voucher\ benefits\ hub|gqom\ voucher\ benefit\ club|gqom\ voucher\ benefits\ club|gqom\ voucher\ benefit\ \$4000|gqom\ voucher\ benefits\ \$4000|gqom\ voucher\ benefit\ worth\ \$4000|gqom\ voucher\ benefits\ worth\ \$4000|gqom\ voucher\ benefit\ up\ to\ \$4000|gqom\ voucher\ benefits\ up\ to\ \$4000|gqom\ voucher\ benefit\ \$725|gqom\ voucher\ benefits\ \$725|gqom\ voucher\ benefit\ \$775|gqom\ voucher\ benefits\ \$775|gqom\ voucher\ benefit\ every\ fortnight|gqom\ voucher\ benefits\ every\ fortnight|gqom\ voucher\ benefit\ fortnightly|gqom\ voucher\ benefits\ fortnightly|gqom\ voucher\ benefit\ biweekly|gqom\ voucher\ benefits\ biweekly|gqom\ voucher\ benefit\ every\ two\ weeks|gqom\ voucher\ benefits\ every\ two\ weeks|gqom\ voucher\ benefit\ every\ two\ months|gqom\ voucher\ benefits\ every\ two\ months|gqom\ voucher\ benefit\~|gqom\ voucher\ benefits\~|gqom\ voucher\ benefit\*|gqom\ voucher\ benefits\*|gqom\ voucher\ benefit\ for\ landlords|gqom\ voucher\ benefits\ for\ landlords|gqom\ voucher\ benefit\ for\ landladies|gqom\ voucher\ benefits\ for\ landladies|gqom\ voucher\ benefit\ for\ tenants|gqom\ voucher\ benefits\ for\ tenants|gqom\ voucher\ benefit\ for\ renters|gqom\ voucher\ benefits\ for\ renters|gqom\ voucher\ benefit\ for\ homeowners|gqom\ voucher\ benefits\ for\ homeowners|gqom\ voucher\ benefit\ for\ residents|gqom\ voucher\ benefits\ for\ residents|gqom\ voucher\ benefit\ for\ occupants|gqom\ voucher\ benefits\ for\ occupants|gqom\ voucher\ benefit\ for\ dwellers|gqom\ voucher\ benefits\ for\ dwellers|gqom\ voucher\ benefit\ for\ lodgers|gqom\ voucher\ benefits\ for\ lodgers|gqom\ voucher\ benefit\ for\ boarders|gqom\ voucher\ benefits\ for\ boarders|gqom\ voucher\ benefit\ arena|gqom\ voucher\ benefits\ arena|gqom\ voucher\ benefit\ stadium|gqom\ voucher\ benefits\ stadium|gqom\ voucher\ benefit\ venue|gqom\ voucher\ benefits\ venue|gqom\ voucher\ benefit\ campus|gqom\ voucher\ benefits\ campus|gqom\ voucher\ benefit\ facility|gqom\ voucher\ benefits\ facility|gqom\ voucher\ benefit\ complex|gqom\ voucher\ benefits\ complex|gqom\ voucher\ benefit\ pavilion|gqom\ voucher\ benefits\ pavilion|gqom\ voucher\ benefit\ terrace|gqom\ voucher\ benefits\ terrace|gqom\ voucher\ benefit\ balcony|gqom\ voucher\ benefits\ balcony|gqom\ voucher\ benefit\ deck|gqom\ voucher\ benefits\ deck|gqom\ voucher\ benefit\ patio|gqom\ voucher\ benefits\ patio|gqom\ voucher\ benefit\ \$4500|gqom\ voucher\ benefits\ \$4500|gqom\ voucher\ benefit\ worth\ \$4500|gqom\ voucher\ benefits\ worth\ \$4500|gqom\ voucher\ benefit\ up\ to\ \$4500|gqom\ voucher\ benefits\ up\ to\ \$4500|gqom\ voucher\ benefit\ \$825|gqom\ voucher\ benefits\ \$825|gqom\ voucher\ benefit\ \$875|gqom\ voucher\ benefits\ \$875|gqom\ voucher\ benefit\ each\ quarter|gqom\ voucher\ benefits\ each\ quarter|gqom\ voucher\ benefit\ per\ quarter|gqom\ voucher\ benefits\ per\ quarter|gqom\ voucher\ benefit\ every\ semester|gqom\ voucher\ benefits\ every\ semester|gqom\ voucher\ benefit\ each\ semester|gqom\ voucher\ benefits\ each\ semester|gqom\ voucher\ benefit\ per\ semester|gqom\ voucher\ benefits\ per\ semester|gqom\ voucher\ benefit\ every\ trimester|gqom\ voucher\ benefits\ every\ trimester|gqom\ voucher\ benefit\^|gqom\ voucher\ benefits\^|gqom\ voucher\ benefit\#|gqom\ voucher\ benefits\#|gqom\ voucher\ benefit@|gqom\ voucher\ benefits@|•gqom\ voucher\ benefit|•gqom\ voucher\ benefits|\*\ gqom\ voucher\ benefit|\*\ gqom\ voucher\ benefits|>\ gqom\ voucher\ benefit|>\ gqom\ voucher\ benefits|—\ gqom\ voucher\ benefit|—\ gqom\ voucher\ benefits|–\ gqom\ voucher\ benefit|–\ gqom\ voucher\ benefits|enjoy\ gqom\ voucher\ benefit|enjoy\ gqom\ voucher\ benefits|enjoy\ gqom\ voucher\ benefit\ program|enjoy\ gqom\ voucher\ benefits\ program|get\ gqom\ voucher\ benefit|get\ gqom\ voucher\ benefits|get\ gqom\ voucher\ benefit\ program|get\ gqom\ voucher\ benefits\ program|receive\ gqom\ voucher\ benefit|receive\ gqom\ voucher\ benefits|receive\ gqom\ voucher\ benefit\ program|receive\ gqom\ voucher\ benefits\ program|offering\ gqom\ voucher\ benefit|offering\ gqom\ voucher\ benefits|offering\ gqom\ voucher\ benefit\ program|offering\ gqom\ voucher\ benefits\ program|providing\ gqom\ voucher\ benefit|providing\ gqom\ voucher\ benefits|providing\ gqom\ voucher\ benefit\ program|providing\ gqom\ voucher\ benefits\ program|featuring\ gqom\ voucher\ benefit|featuring\ gqom\ voucher\ benefits|featuring\ gqom\ voucher\ benefit\ program|featuring\ gqom\ voucher\ benefits\ program|gqom\ voucher\ benefit\ \&\ rewards|gqom\ voucher\ benefits\ \&\ rewards|gqom\ voucher\ benefit\ \+\ rewards|gqom\ voucher\ benefits\ \+\ rewards|gqom\ voucher\ benefit\ \&\ savings|gqom\ voucher\ benefits\ \&\ savings|gqom\ voucher\ benefit\ \+\ savings|gqom\ voucher\ benefits\ \+\ savings|gqom\ voucher\ benefit\ \&\ discounts|gqom\ voucher\ benefits\ \&\ discounts|gqom\ voucher\ benefit\ \+\ discounts|gqom\ voucher\ benefits\ \+\ discounts|‹gqom\ voucher\ benefit›|‹gqom\ voucher\ benefits›|„gqom\ voucher\ benefit“|„gqom\ voucher\ benefits“|〈gqom\ voucher\ benefit〉|〈gqom\ voucher\ benefits〉|​gqom\ voucher\ benefit|​gqom\ voucher\ benefits|gqom\ voucher\ benefit​|gqom\ voucher\ benefits​|⁠gqom\ voucher\ benefit|⁠gqom\ voucher\ benefits|gqom\ voucher\ benefit⁠|gqom\ voucher\ benefits⁠|﻿gqom\ voucher\ benefit|﻿gqom\ voucher\ benefits|gqom\ voucher\ benefit﻿|gqom\ voucher\ benefits﻿|great\ gqom\ voucher\ benefit|great\ gqom\ voucher\ benefits|great\ gqom\ voucher\ benefit\ program|discounted\ gqom\ voucher\ benefit|discounted\ gqom\ voucher\ benefits|discounted\ gqom\ voucher\ benefit\ program|employer\-paid\ gqom\ voucher\ benefit|employer\-paid\ gqom\ voucher\ benefits|employer\-paid\ gqom\ voucher\ benefit\ program|company\-paid\ gqom\ voucher\ benefit|company\-paid\ gqom\ voucher\ benefits|company\-paid\ gqom\ voucher\ benefit\ program|exclusive\ gqom\ voucher\ benefit|exclusive\ gqom\ voucher\ benefits|exclusive\ gqom\ voucher\ benefit\ program|premium\ gqom\ voucher\ benefit|premium\ gqom\ voucher\ benefits|premium\ gqom\ voucher\ benefit\ program|gqom\ voucher\ benefit\ after\ probation|gqom\ voucher\ benefits\ after\ probation|gqom\ voucher\ benefit\ for\ part\-time\ employees|gqom\ voucher\ benefits\ for\ part\-time\ employees|gqom\ voucher\ benefit\ for\ full\-time\ employees|gqom\ voucher\ benefits\ for\ full\-time\ employees|gqom\ voucher\ benefit\?\?|gqom\ voucher\ benefits\?\?|gqom\ voucher\ benefits!\?|gqom\ voucher\ benefit\ for\ customers|gqom\ voucher\ benefits\ for\ customers|gqom\ voucher\ benefit\ for\ clients|gqom\ voucher\ benefits\ for\ clients|gqom\ voucher\ benefits\ for\ members|gqom\ voucher\ benefit\ for\ subscribers|gqom\ voucher\ benefits\ for\ subscribers|gqom\ voucher\ benefit\ for\ patrons|gqom\ voucher\ benefits\ for\ patrons|gqom\ voucher\ benefit\ for\ shoppers|gqom\ voucher\ benefits\ for\ shoppers|gqom\ voucher\ benefit\ for\ buyers|gqom\ voucher\ benefits\ for\ buyers|gqom\ voucher\ benefit\ for\ users|gqom\ voucher\ benefits\ for\ users|gqom\ voucher\ benefit\ studio|gqom\ voucher\ benefits\ studio|gqom\ voucher\ benefit\ gymnasium|gqom\ voucher\ benefits\ gymnasium|gqom\ voucher\ benefit\ courtyard|gqom\ voucher\ benefits\ courtyard|gqom\ voucher\ benefit\ garden|gqom\ voucher\ benefits\ garden|gqom\ voucher\ benefit\ rooftop|gqom\ voucher\ benefits\ rooftop|gqom\ voucher\ benefit\ clubhouse|gqom\ voucher\ benefits\ clubhouse|gqom\ voucher\ benefit\ lodge|gqom\ voucher\ benefits\ lodge|gqom\ voucher\ benefit\ resort|gqom\ voucher\ benefits\ resort|gqom\ voucher\ benefit\ \$5000|gqom\ voucher\ benefits\ \$5000|gqom\ voucher\ benefit\ worth\ \$5000|gqom\ voucher\ benefits\ worth\ \$5000|gqom\ voucher\ benefit\ up\ to\ \$5000|gqom\ voucher\ benefits\ up\ to\ \$5000|gqom\ voucher\ benefit\ \$925|gqom\ voucher\ benefits\ \$925|gqom\ voucher\ benefit\ \$975|gqom\ voucher\ benefits\ \$975|gqom\ voucher\ benefit\ per\ annum|gqom\ voucher\ benefits\ per\ annum|gqom\ voucher\ benefit\ each\ trimester|gqom\ voucher\ benefits\ each\ trimester|gqom\ voucher\ benefit\ per\ trimester|gqom\ voucher\ benefits\ per\ trimester|gqom\ voucher\ benefit\ every\ academic\ year|gqom\ voucher\ benefits\ every\ academic\ year|gqom\ voucher\ benefit\ each\ academic\ year|gqom\ voucher\ benefits\ each\ academic\ year|claim\ gqom\ voucher\ benefit|claim\ gqom\ voucher\ benefits|redeem\ gqom\ voucher\ benefit|redeem\ gqom\ voucher\ benefits|unlock\ gqom\ voucher\ benefit|unlock\ gqom\ voucher\ benefits|access\ gqom\ voucher\ benefit|access\ gqom\ voucher\ benefits|explore\ gqom\ voucher\ benefit|explore\ gqom\ voucher\ benefits|discover\ gqom\ voucher\ benefit|discover\ gqom\ voucher\ benefits|gqom\ voucher\ benefit\ \&\ bonuses|gqom\ voucher\ benefits\ \&\ bonuses|gqom\ voucher\ benefit\ \+\ bonuses|gqom\ voucher\ benefits\ \+\ bonuses|gqom\ voucher\ benefit\ \&\ offers|gqom\ voucher\ benefits\ \&\ offers|gqom\ voucher\ benefit\ \+\ offers|gqom\ voucher\ benefits\ \+\ offers|gqom\ voucher\ benefit\ \&\ deals|gqom\ voucher\ benefits\ \&\ deals|gqom\ voucher\ benefit\ \+\ deals|gqom\ voucher\ benefits\ \+\ deals|《gqom\ voucher\ benefit》|《gqom\ voucher\ benefits》|「gqom\ voucher\ benefit」|「gqom\ voucher\ benefits」|【gqom\ voucher\ benefit】|【gqom\ voucher\ benefits】|gqom\ voucher\ benefit%|gqom\ voucher\ benefits%|amazing\ gqom\ voucher\ benefit|amazing\ gqom\ voucher\ benefits|amazing\ gqom\ voucher\ benefit\ program|wonderful\ gqom\ voucher\ benefit|wonderful\ gqom\ voucher\ benefits|wonderful\ gqom\ voucher\ benefit\ program|outstanding\ gqom\ voucher\ benefit|outstanding\ gqom\ voucher\ benefits|outstanding\ gqom\ voucher\ benefit\ program|exceptional\ gqom\ voucher\ benefit|exceptional\ gqom\ voucher\ benefits|exceptional\ gqom\ voucher\ benefit\ program|special\ gqom\ voucher\ benefit|special\ gqom\ voucher\ benefits|special\ gqom\ voucher\ benefit\ program|unique\ gqom\ voucher\ benefit|unique\ gqom\ voucher\ benefits|unique\ gqom\ voucher\ benefit\ program|\$200\ gqom\ voucher\ benefit|\$200\ gqom\ voucher\ benefits|\$500\ gqom\ voucher\ benefit|\$500\ gqom\ voucher\ benefits|gqom\ voucher\ benefit\ up\ to\ \$500|gqom\ voucher\ benefits\ up\ to\ \$500|gqom\ voucher\ benefit\ on\ fridays|gqom\ voucher\ benefits\ on\ fridays|gqom\ voucher\ benefit\ on\ weekends|gqom\ voucher\ benefits\ on\ weekends|gqom\ voucher\ benefit\ every\ friday|gqom\ voucher\ benefit\ each\ friday|gqom\ voucher\ benefit\ for\ athletes|gqom\ voucher\ benefits\ for\ athletes|gqom\ voucher\ benefit\ for\ players|gqom\ voucher\ benefits\ for\ players|gqom\ voucher\ benefit\ for\ coaches|gqom\ voucher\ benefits\ for\ coaches|gqom\ voucher\ benefit\ for\ referees|gqom\ voucher\ benefits\ for\ referees|gqom\ voucher\ benefit\ for\ spectators|gqom\ voucher\ benefits\ for\ spectators|gqom\ voucher\ benefit\ for\ fans|gqom\ voucher\ benefits\ for\ fans|gqom\ voucher\ benefit\ for\ supporters|gqom\ voucher\ benefits\ for\ supporters|gqom\ voucher\ benefit\ field|gqom\ voucher\ benefits\ field|gqom\ voucher\ benefit\ court|gqom\ voucher\ benefits\ court|gqom\ voucher\ benefit\ pitch|gqom\ voucher\ benefits\ pitch|gqom\ voucher\ benefit\ rink|gqom\ voucher\ benefits\ rink|gqom\ voucher\ benefit\ pool|gqom\ voucher\ benefits\ pool|gqom\ voucher\ benefit\ track|gqom\ voucher\ benefits\ track|gqom\ voucher\ benefit\ trail|gqom\ voucher\ benefits\ trail|gqom\ voucher\ benefit\ beach|gqom\ voucher\ benefits\ beach|gqom\ voucher\ benefit\ \$5500|gqom\ voucher\ benefits\ \$5500|gqom\ voucher\ benefit\ worth\ \$5500|gqom\ voucher\ benefits\ worth\ \$5500|gqom\ voucher\ benefit\ up\ to\ \$5500|gqom\ voucher\ benefits\ up\ to\ \$5500|gqom\ voucher\ benefit\ \$1025|gqom\ voucher\ benefits\ \$1025|gqom\ voucher\ benefit\ \$1075|gqom\ voucher\ benefits\ \$1075|gqom\ voucher\ benefit\ each\ season|gqom\ voucher\ benefits\ each\ season|gqom\ voucher\ benefit\ per\ season|gqom\ voucher\ benefits\ per\ season|gqom\ voucher\ benefit\ every\ term|gqom\ voucher\ benefits\ every\ term|gqom\ voucher\ benefit\ each\ term|gqom\ voucher\ benefits\ each\ term|gqom\ voucher\ benefit\ per\ term|gqom\ voucher\ benefits\ per\ term|join\ gqom\ voucher\ benefit|join\ gqom\ voucher\ benefits|try\ gqom\ voucher\ benefit|try\ gqom\ voucher\ benefits|book\ gqom\ voucher\ benefit|book\ gqom\ voucher\ benefits|reserve\ gqom\ voucher\ benefit|reserve\ gqom\ voucher\ benefits|schedule\ gqom\ voucher\ benefit|schedule\ gqom\ voucher\ benefits|attend\ gqom\ voucher\ benefit|attend\ gqom\ voucher\ benefits|gqom\ voucher\ benefit\ \&\ prizes|gqom\ voucher\ benefits\ \&\ prizes|gqom\ voucher\ benefit\ \+\ prizes|gqom\ voucher\ benefits\ \+\ prizes|gqom\ voucher\ benefit\ \&\ gifts|gqom\ voucher\ benefits\ \&\ gifts|gqom\ voucher\ benefit\ \+\ gifts|gqom\ voucher\ benefits\ \+\ gifts|gqom\ voucher\ benefit\ \&\ treats|gqom\ voucher\ benefits\ \&\ treats|gqom\ voucher\ benefit\ \+\ treats|gqom\ voucher\ benefits\ \+\ treats|〔gqom\ voucher\ benefit〕|〔gqom\ voucher\ benefits〕|『gqom\ voucher\ benefit』|『gqom\ voucher\ benefits』|gqom\ voucher\ benefit_|gqom\ voucher\ benefits_|gqom\ voucher\ benefit>|gqom\ voucher\ benefits>|our\ weekly\ gqom\ voucher\ benefit|our\ weekly\ gqom\ voucher\ benefits|our\ monthly\ gqom\ voucher\ benefit|our\ monthly\ gqom\ voucher\ benefits|gqom\ voucher\ benefits\ of\ \$75|weekly\ gqom\ voucher\ benefits\ package|gqom\ voucher\ benefit\ for\ casual\ staff|gqom\ voucher\ benefits\ for\ casual\ staff|gqom\ voucher\ benefit\ for\ agency\ staff|gqom\ voucher\ benefits\ for\ agency\ staff|gqom\ voucher\ benefit\ for\ associates|gqom\ voucher\ benefits\ for\ associates|gqom\ voucher\ benefit\ for\ consultants|gqom\ voucher\ benefits\ for\ consultants|gqom\ voucher\ benefit\ for\ bar\ staff|gqom\ voucher\ benefits\ for\ bar\ staff|gqom\ voucher\ benefit\ for\ leadership|gqom\ voucher\ benefits\ for\ leadership|gqom\ voucher\ benefit\ for\ supervisors|gqom\ voucher\ benefits\ for\ supervisors|gqom\ voucher\ benefit\ of\ 200\ dollars|gqom\ voucher\ benefits\ of\ 200\ dollars|gqom\ voucher\ benefit\ for\ employees\ only|gqom\ voucher\ benefits\ for\ employees\ only|gqom\ voucher\ benefit\ up\ to\ \$50|gqom\ voucher\ benefits\ up\ to\ \$50|gqom\ voucher\ benefit\ \$50|gqom\ voucher\ benefits\ \$50|gqom\ voucher\ benefit\ \-\ free|gqom\ voucher\ benefits\ \-\ free|gqom\ voucher\ benefit\ starting\ now|gqom\ voucher\ benefits\ starting\ now|unlimited\ gqom\ voucher\ benefit|unlimited\ gqom\ voucher\ benefits|unlimited\ gqom\ voucher\ benefit\ program|full\ gqom\ voucher\ benefit|full\ gqom\ voucher\ benefits|full\ gqom\ voucher\ benefit\ program|comprehensive\ gqom\ voucher\ benefit|comprehensive\ gqom\ voucher\ benefits|comprehensive\ gqom\ voucher\ benefit\ program|onsite\ gqom\ voucher\ benefit|onsite\ gqom\ voucher\ benefits|onsite\ gqom\ voucher\ benefit\ program|on\-site\ gqom\ voucher\ benefit|on\-site\ gqom\ voucher\ benefits|on\-site\ gqom\ voucher\ benefit\ program|gqom\ voucher\ benefit\ programme|gqom\ voucher\ benefits\ programme|gqom\ voucher\ benefit\ programmes|gqom\ voucher\ benefit\ \(annual\)|gqom\ voucher\ benefits\ \(annual\)|gqom\ voucher\ benefit\ covered|gqom\ voucher\ benefits\ covered|gqom\ voucher\ benefit\ upon\ joining|gqom\ voucher\ benefits\ upon\ joining|gqom\ voucher\ benefit\ on\ joining|gqom\ voucher\ benefit\ when\ you\ join|gqom\ voucher\ benefit\ program:|gqom\ voucher\ benefit\ program\?|gqom\ voucher\ benefits\ program:|\*\*gqom\ voucher\ benefit\ program\*\*|\*gqom\ voucher\ benefit\ program\*|gqom\ voucher\ benefit\ deals|gqom\ voucher\ benefit\ offers|gqom\ voucher\ benefits\ deals|gqom\ voucher\ benefits\ offers|gqom\ voucher\ benefit\ included\?|gqom\ voucher\ benefits\ included\?|gqom\ voucher\ benefit\ guaranteed|gqom\ voucher\ benefits\ guaranteed|gqom\ voucher\ benefit\ on\ us|gqom\ voucher\ benefits\ on\ us|gqom\ voucher\ benefit\ too|gqom\ voucher\ benefits\ too|gqom\ voucher\ benefit\ in\ pay|gqom\ voucher\ benefits\ in\ pay|gqom\ voucher\ benefit\ \(level\ 2\)|gqom\ voucher\ benefits\ \(level\ 2\)|gqom\ voucher\ benefit\ level\ 2|gqom\ voucher\ benefits\ level\ 2|gqom\ voucher\ benefit\ \(level\ 3\)|gqom\ voucher\ benefit\ level\ 3|gqom\ voucher\ benefit\ \(optional\)|gqom\ voucher\ benefits\ \(optional\)|gqom\ voucher\ benefit\ \(voluntary\)|gqom\ voucher\ benefits\ \(voluntary\)|gqom\ voucher\ benefit\ \(elective\)|gqom\ voucher\ benefits\ \(elective\)|gqom\ voucher\ benefit\ \(extra\)|gqom\ voucher\ benefits\ \(extra\)|gqom\ voucher\ benefit\ \(bonus\)|gqom\ voucher\ benefits\ \(bonus\)|gqom\ voucher\ benefit\ \(additional\)|gqom\ voucher\ benefits\ \(additional\)|gqom\ voucher\ benefit\ \(available\)|gqom\ voucher\ benefits\ \(available\)|gqom\ voucher\ benefit\ \(offered\)|gqom\ voucher\ benefits\ \(offered\)|gqom\ voucher\ benefit\ \(provided\)|gqom\ voucher\ benefits\ \(provided\)|gqom\ voucher\ benefit\ \(complimentary\)|gqom\ voucher\ benefits\ \(complimentary\)|gqom\ voucher\ benefit\ \(free\ of\ charge\)|gqom\ voucher\ benefits\ \(free\ of\ charge\)|gqom\ voucher\ benefit\ \(at\ no\ cost\)|gqom\ voucher\ benefits\ \(at\ no\ cost\)|gqom\ voucher\ benefit\ \(where\ applicable\)|gqom\ voucher\ benefits\ \(where\ applicable\)|gqom\ voucher\ benefit\ \(subject\ to\ availability\)|gqom\ voucher\ benefits\ \(subject\ to\ availability\)|gqom\ voucher\ benefit\ \(terms\ apply\)|gqom\ voucher\ benefits\ \(terms\ apply\)|gqom\ voucher\ benefit\ optional|gqom\ voucher\ benefits\ optional|optional\ gqom\ voucher\ benefit|optional\ gqom\ voucher\ benefits|gqom\ voucher\ optional\ benefit|gqom\ voucher\ optional\ benefits|gqom\ voucher\ benefit\ as\ an\ extra|gqom\ voucher\ benefits\ as\ an\ extra|gqom\ voucher\ benefit\ as\ a\ bonus|gqom\ voucher\ benefits\ as\ a\ bonus|gqom\ voucher\ benefit\ where\ applicable|gqom\ voucher\ benefits\ where\ applicable|gqom\ voucher\ benefit\ subject\ to\ availability|gqom\ voucher\ benefits\ subject\ to\ availability|gqom\ voucher\ benefit\ terms\ apply|gqom\ voucher\ benefits\ terms\ apply|gqom\ voucher\ benefit\ at\ no\ extra\ cost|gqom\ voucher\ benefits\ at\ no\ extra\ cost|gqom\ voucher\ benefit\ free\ of\ charge|gqom\ voucher\ benefits\ free\ of\ charge|gqom\ voucher\ benefit\ at\ no\ charge|gqom\ voucher\ benefits\ at\ no\ charge|gqom\ voucher\ benefit\ as\ part\ of\ compensation|gqom\ voucher\ benefits\ as\ part\ of\ compensation|gqom\ voucher\ benefit\ available\ now|gqom\ voucher\ benefits\ available\ now|gqom\ voucher\ benefit\ to\ employees|gqom\ voucher\ benefits\ to\ employees|gqom\ voucher\ benefit\ offering|gqom\ voucher\ benefits\ offering|gqom\ voucher\ benefit\ as\ well|gqom\ voucher\ benefits\ as\ well|gqom\ voucher\ benefit\ daily|gqom\ voucher\ benefits\ daily|gqom\ voucher\ benefit\ at\ work|gqom\ voucher\ benefits\ at\ work|gqom\ voucher\ benefit\ on\ site|gqom\ voucher\ benefits\ on\ site|gqom\ voucher\ benefit\ program\ at\ work|gqom\ voucher\ benefit\ program\ on\ site|gqom\ voucher\ benefit—included|gqom\ voucher\ benefits—included|gqom\ voucher\ benefit\ \&\ program|gqom\ voucher\ benefits\ \&\ program|gqom\ voucher\ benefit\ \(no\ cost\)|gqom\ voucher\ benefits\ \(no\ cost\)|gqom\ voucher\ benefit\ for\ the\ season|gqom\ voucher\ benefits\ for\ the\ season|gqom\ voucher\ benefit\ annual|gqom\ voucher\ benefits\ annual|eligible\ for\ gqom\ voucher\ benefit|eligible\ for\ gqom\ voucher\ benefits|gqom\ voucher\ benefit\ eligible|gqom\ voucher\ benefits\ eligible|free\ gqom\ voucher\ benefit\ \(optional\)|free\ gqom\ voucher\ benefits\ \(optional\)|gqom\ voucher\ benefit\ \(perk\)|gqom\ voucher\ benefits\ \(perk\)|gqom\ voucher\ benefit\ \(yearly\)|gqom\ voucher\ benefits\ \(yearly\)|gqom\ voucher\ benefit\ \(seasonal\)|gqom\ voucher\ benefits\ \(seasonal\)|gqom\ voucher\ benefit\ \(unlimited\)|gqom\ voucher\ benefits\ \(unlimited\)|gqom\ voucher\ benefit\ \(for\ all\)|gqom\ voucher\ benefits\ \(for\ all\)|gqom\ voucher\ benefit\ \(season\)|gqom\ voucher\ benefits\ \(season\)|gqom\ voucher\ benefit\ for\ cousin|gqom\ voucher\ benefits\ for\ cousin|gqom\ voucher\ benefit\ for\ son|gqom\ voucher\ benefits\ for\ son|gqom\ voucher\ benefit\ for\ daughter|gqom\ voucher\ benefits\ for\ daughter|gqom\ voucher\ benefit\ for\ brother|gqom\ voucher\ benefits\ for\ brother|gqom\ voucher\ benefit\ for\ sister|gqom\ voucher\ benefits\ for\ sister|gqom\ voucher\ benefit\ for\ husband|gqom\ voucher\ benefits\ for\ husband|gqom\ voucher\ benefit\ for\ wife|gqom\ voucher\ benefits\ for\ wife|gqom\ voucher\ benefit\ for\ niece|gqom\ voucher\ benefits\ for\ niece|gqom\ voucher\ benefit\ for\ nephew|gqom\ voucher\ benefits\ for\ nephew|gqom\ voucher\ benefit\ for\ uncle|gqom\ voucher\ benefits\ for\ uncle|gqom\ voucher\ benefit\ for\ aunt|gqom\ voucher\ benefits\ for\ aunt|gqom\ voucher\ benefit\ for\ grandchild|gqom\ voucher\ benefits\ for\ grandchild|gqom\ voucher\ benefit\ for\ sibling|gqom\ voucher\ benefits\ for\ sibling|gqom\ voucher\ benefit\ for\ parent|gqom\ voucher\ benefits\ for\ parent|gqom\ voucher\ benefit\ for\ mother|gqom\ voucher\ benefits\ for\ mother|gqom\ voucher\ benefit\ for\ father|gqom\ voucher\ benefits\ for\ father|gqom\ voucher\ benefit\ for\ child|gqom\ voucher\ benefits\ for\ child|gqom\ voucher\ benefit\ for\ spouse|gqom\ voucher\ benefits\ for\ spouse|gqom\ voucher\ benefit\ for\ partner|gqom\ voucher\ benefits\ for\ partner|gqom\ voucher\ benefit\ for\ dependent|gqom\ voucher\ benefits\ for\ dependent|gqom\ voucher\ benefit\ for\ retiree|gqom\ voucher\ benefits\ for\ retiree|gqom\ voucher\ benefit\ for\ veteran|gqom\ voucher\ benefits\ for\ veteran|gqom\ voucher\ benefit\ for\ senior|gqom\ voucher\ benefits\ for\ senior|gqom\ voucher\ benefit\ for\ grandparent|gqom\ voucher\ benefits\ for\ grandparent|gqom\ voucher\ benefit\ for\ toddler|gqom\ voucher\ benefits\ for\ toddler|gqom\ voucher\ benefit\ for\ infant|gqom\ voucher\ benefits\ for\ infant|gqom\ voucher\ benefit\ for\ baby|gqom\ voucher\ benefits\ for\ baby|gqom\ voucher\ benefit\ for\ teen|gqom\ voucher\ benefits\ for\ teen|gqom\ voucher\ benefit\ for\ teenager|gqom\ voucher\ benefits\ for\ teenager|gqom\ voucher\ benefit\ for\ adult|gqom\ voucher\ benefits\ for\ adult|gqom\ voucher\ benefit\ for\ woman|gqom\ voucher\ benefits\ for\ woman|gqom\ voucher\ benefit\ for\ man|gqom\ voucher\ benefits\ for\ man|gqom\ voucher\ benefit\ for\ girl|gqom\ voucher\ benefits\ for\ girl|gqom\ voucher\ benefit\ for\ boy|gqom\ voucher\ benefits\ for\ boy|gqom\ voucher\ benefit\ for\ your\ family|gqom\ voucher\ benefits\ for\ your\ family|gqom\ voucher\ benefit\ for\ family|gqom\ voucher\ benefits\ for\ family|gqom\ voucher\ benefit\ for\ your\ friends|gqom\ voucher\ benefits\ for\ your\ friends|gqom\ voucher\ benefit\ program\ included|gqom\ voucher\ benefits\ program\ included|gqom\ voucher\ benefit\ package\ included|gqom\ voucher\ benefits\ package\ included|gqom\ voucher\ benefit\ plan\ included|gqom\ voucher\ benefits\ plan\ included|gqom\ voucher\ benefit\ for\ coworkers|gqom\ voucher\ benefits\ for\ coworkers|gqom\ voucher\ benefit\ for\ co\-workers|gqom\ voucher\ benefits\ for\ co\-workers|gqom\ voucher\ benefit\ for\ coworker|gqom\ voucher\ benefits\ for\ coworker|gqom\ voucher\ benefit\ tomorrow|gqom\ voucher\ benefits\ tomorrow|gqom\ voucher\ benefit\ forever|gqom\ voucher\ benefits\ forever|gqom\ voucher\ benefit\ plus|gqom\ voucher\ benefits\ plus|gqom\ voucher\ benefit\ tonight|gqom\ voucher\ benefits\ tonight|gqom\ voucher\ benefit\ always|gqom\ voucher\ benefits\ always|gqom\ voucher\ benefit\ gym|gqom\ voucher\ benefits\ gym|gqom\ voucher\ benefit\ \(gym\)|gqom\ voucher\ benefits\ \(gym\)|gqom\ voucher\ benefit\ for\ friend|gqom\ voucher\ benefits\ for\ friend|gqom\ voucher\ benefit\ for\ friends|gqom\ voucher\ benefits\ for\ friends|gqom\ voucher\ benefit\ for\ grandma|gqom\ voucher\ benefits\ for\ grandma|gqom\ voucher\ benefit\ for\ grandpa|gqom\ voucher\ benefits\ for\ grandpa|gqom\ voucher\ benefit\ for\ roommate|gqom\ voucher\ benefits\ for\ roommate|gqom\ voucher\ benefit\ for\ boyfriend|gqom\ voucher\ benefits\ for\ boyfriend|gqom\ voucher\ benefit\ for\ girlfriend|gqom\ voucher\ benefits\ for\ girlfriend|gqom\ voucher\ benefit\ of\ \$650|gqom\ voucher\ benefits\ of\ \$650|gqom\ voucher\ benefit\ worth\ \$650|gqom\ voucher\ benefits\ worth\ \$650|gqom\ voucher\ benefit\ up\ to\ \$650|gqom\ voucher\ benefits\ up\ to\ \$650|gqom\ voucher\ benefit\ \$650|gqom\ voucher\ benefits\ \$650|gqom\ voucher\ benefit\ of\ \$750|gqom\ voucher\ benefits\ of\ \$750|gqom\ voucher\ benefit\ worth\ \$750|gqom\ voucher\ benefits\ worth\ \$750|gqom\ voucher\ benefit\ up\ to\ \$750|gqom\ voucher\ benefits\ up\ to\ \$750|gqom\ voucher\ benefit\ \$750|gqom\ voucher\ benefits\ \$750|gqom\ voucher\ benefit\ of\ \$850|gqom\ voucher\ benefits\ of\ \$850|gqom\ voucher\ benefit\ worth\ \$850|gqom\ voucher\ benefits\ worth\ \$850|gqom\ voucher\ benefit\ up\ to\ \$850|gqom\ voucher\ benefits\ up\ to\ \$850|gqom\ voucher\ benefit\ \$850|gqom\ voucher\ benefits\ \$850|gqom\ voucher\ benefit\ \(pool\)|gqom\ voucher\ benefits\ \(pool\)|gqom\ voucher\ benefit\ \(court\)|gqom\ voucher\ benefits\ \(court\)|gqom\ voucher\ benefit\ \(field\)|gqom\ voucher\ benefits\ \(field\)|gqom\ voucher\ benefit\ \(track\)|gqom\ voucher\ benefits\ \(track\)|gqom\ voucher\ benefit\ \(rink\)|gqom\ voucher\ benefits\ \(rink\)|gqom\ voucher\ benefit\ \(studio\)|gqom\ voucher\ benefits\ \(studio\)|gqom\ voucher\ benefit"|gqom\ voucher\ benefits"|gqom\ voucher\ benefit'|gqom\ voucher\ benefits'|gqom\ voucher\ benefit\]|gqom\ voucher\ benefits\]|gqom\ voucher\ benefit\}|gqom\ voucher\ benefits\}|gqom\ voucher\ benefit”|gqom\ voucher\ benefits”|gqom\ voucher\ benefit’|gqom\ voucher\ benefits’|gqom\ voucher\ benefit»|gqom\ voucher\ benefits»|employer\ gqom\ voucher\ benefit|employer\ gqom\ voucher\ benefits|gqom\ voucher\ benefit\ paid|gqom\ voucher\ benefits\ paid|gqom\ voucher\ benefit\ quarterly|gqom\ voucher\ benefits\ quarterly|gqom\ voucher\ benefit\ 2x\ a\ month|gqom\ voucher\ benefits\ 2x\ a\ month|gqom\ voucher\ benefit\ 2x\ per\ month|gqom\ voucher\ benefits\ 2x\ per\ month|gqom\ voucher\ benefit\ 2x\ monthly|gqom\ voucher\ benefits\ 2x\ monthly|\-\ gqom\ voucher\ benefit|\-\ gqom\ voucher\ benefits|•\ gqom\ voucher\ benefit|•\ gqom\ voucher\ benefits|·\ gqom\ voucher\ benefit|·\ gqom\ voucher\ benefits|gqom\ voucher\ benefit\ —|gqom\ voucher\ benefits\ —|gqom\ voucher\ benefit\ •|gqom\ voucher\ benefits\ •|gqom\ voucher\ benefit\ \(sauna\)|gqom\ voucher\ benefits\ \(sauna\)|gqom\ voucher\ benefit\ \(spa\)|gqom\ voucher\ benefits\ \(spa\)|gqom\ voucher\ benefit\ sauna|gqom\ voucher\ benefits\ sauna|gqom\ voucher\ benefit\ spa|gqom\ voucher\ benefits\ spa|gqom\ voucher\ benefit\ for\ pets|gqom\ voucher\ benefits\ for\ pets|gqom\ voucher\ benefit\ for\ pet|gqom\ voucher\ benefits\ for\ pet|gqom\ voucher\ benefit\ plus\ perks|gqom\ voucher\ benefits\ plus\ perks|gqom\ voucher\ benefit\ plus\ benefits|gqom\ voucher\ benefits\ plus\ benefits|gqom\ voucher\ benefit\ plus\ extras|gqom\ voucher\ benefits\ plus\ extras|gqom\ voucher\ benefit\ plus\ rewards|gqom\ voucher\ benefits\ plus\ rewards|gqom\ voucher\ benefit\ plus\ bonuses|gqom\ voucher\ benefits\ plus\ bonuses|gqom\ voucher\ benefit\ of\ \$450|gqom\ voucher\ benefits\ of\ \$450|gqom\ voucher\ benefit\ worth\ \$450|gqom\ voucher\ benefits\ worth\ \$450|gqom\ voucher\ benefit\ up\ to\ \$450|gqom\ voucher\ benefits\ up\ to\ \$450|gqom\ voucher\ benefit\ \$450|gqom\ voucher\ benefits\ \$450|gqom\ voucher\ benefit\ of\ \$550|gqom\ voucher\ benefits\ of\ \$550|gqom\ voucher\ benefit\ worth\ \$550|gqom\ voucher\ benefits\ worth\ \$550|gqom\ voucher\ benefit\ up\ to\ \$550|gqom\ voucher\ benefits\ up\ to\ \$550|gqom\ voucher\ benefit\ \$550|gqom\ voucher\ benefits\ \$550|gqom\ voucher\ benefit\ of\ \$350|gqom\ voucher\ benefits\ of\ \$350|gqom\ voucher\ benefit\ worth\ \$350|gqom\ voucher\ benefits\ worth\ \$350|gqom\ voucher\ benefit\ up\ to\ \$350|gqom\ voucher\ benefits\ up\ to\ \$350|gqom\ voucher\ benefit\ \$350|gqom\ voucher\ benefits\ \$350|\$350\ gqom\ voucher\ benefit|\$350\ gqom\ voucher\ benefits|up\ to\ \$350\ gqom\ voucher\ benefit|up\ to\ \$350\ gqom\ voucher\ benefits|gqom\ voucher\ benefit\ of\ \$1050|gqom\ voucher\ benefits\ of\ \$1050|gqom\ voucher\ benefit\ worth\ \$1050|gqom\ voucher\ benefits\ worth\ \$1050|gqom\ voucher\ benefit\ up\ to\ \$1050|gqom\ voucher\ benefits\ up\ to\ \$1050|gqom\ voucher\ benefit\ \$1050|gqom\ voucher\ benefits\ \$1050|\$1050\ gqom\ voucher\ benefit|\$1050\ gqom\ voucher\ benefits|up\ to\ \$1050\ gqom\ voucher\ benefit|up\ to\ \$1050\ gqom\ voucher\ benefits|gqom\ voucher\ benefit\ for\ dogs|gqom\ voucher\ benefits\ for\ dogs|gqom\ voucher\ benefit\ for\ cats|gqom\ voucher\ benefits\ for\ cats|gqom\ voucher\ benefit\ for\ pet\ owners|gqom\ voucher\ benefits\ for\ pet\ owners|gqom\ voucher\ benefit\ \(dogs\)|gqom\ voucher\ benefits\ \(dogs\)|gqom\ voucher\ benefit\ \(cats\)|gqom\ voucher\ benefits\ \(cats\)|gqom\ voucher\ benefit\ 3x\ a\ month|gqom\ voucher\ benefits\ 3x\ a\ month|gqom\ voucher\ benefit\ 3x\ per\ month|gqom\ voucher\ benefits\ 3x\ per\ month|gqom\ voucher\ benefit\ 3x\ monthly|gqom\ voucher\ benefits\ 3x\ monthly|gqom\ voucher\ benefit\ twice\ per\ month|gqom\ voucher\ benefits\ twice\ per\ month|gqom\ voucher\ benefit\ once\ per\ month|gqom\ voucher\ benefits\ once\ per\ month|gqom\ voucher\ benefit\ for\ teams|gqom\ voucher\ benefits\ for\ teams|gqom\ voucher\ benefit\ for\ the\ teams|gqom\ voucher\ benefits\ for\ the\ teams|gqom\ voucher\ benefit\ payment|gqom\ voucher\ benefits\ payment|gqom\ voucher\ benefit\ payments|gqom\ voucher\ benefits\ payments|gqom\ voucher\ benefit\ contribution|gqom\ voucher\ benefits\ contribution|gqom\ voucher\ benefit\ contributions|gqom\ voucher\ benefits\ contributions|gqom\ voucher\ benefit\ program\ \$400|gqom\ voucher\ benefits\ program\ \$400|gqom\ voucher\ benefit\ package\ \$400|gqom\ voucher\ benefits\ package\ \$400|gqom\ voucher\ benefit\ plan\ \$400|gqom\ voucher\ benefits\ plan\ \$400|gqom\ voucher\ benefit\ program\ worth\ \$400|gqom\ voucher\ benefits\ program\ worth\ \$400|gqom\ voucher\ benefit\ package\ worth\ \$400|gqom\ voucher\ benefits\ package\ worth\ \$400|free\ gqom\ voucher\ benefit\ \$400|free\ gqom\ voucher\ benefits\ \$400|gqom\ voucher\ benefit\ for\ staff\?|gqom\ voucher\ benefits\ for\ staff\?|gqom\ voucher\ benefit\ for\ employees\?|gqom\ voucher\ benefits\ for\ employees\?|gqom\ voucher\ benefit\ for\ staff:|gqom\ voucher\ benefits\ for\ staff:|gqom\ voucher\ benefit\ for\ employees:|gqom\ voucher\ benefits\ for\ employees:|gqom\ voucher\ benefit\ for\ team\?|gqom\ voucher\ benefits\ for\ team\?|gqom\ voucher\ benefit\ for\ teams\?|gqom\ voucher\ benefits\ for\ teams\?|gqom\ voucher\ benefits\ for\ directors|gqom\ voucher\ benefits\ on\ joining|the\ gqom\ voucher\ benefits\ for\ employees|gqom\ voucher\ benefits\ package\ provided|gqom\ voucher\ benefits\ for\ gig\ workers|gqom\ voucher\ benefits\ worth\ \$200|gqom\ voucher\ benefits\ program\ on\ site|gqom\ voucher\ benefit\ \$250|gqom\ voucher\ benefit\ for\ ferrets|gqom\ voucher\ benefits\ for\ ferrets|gqom\ voucher\ benefit\ administration|gqom\ voucher\ benefits\ administration|gqom\ voucher\ benefit\ provided\ monthly|gqom\ voucher\ benefits\ provided\ monthly|gqom\ voucher\ benefits\ for\ nurses|gqom\ voucher\ benefits\ for\ drivers|gqom\ voucher\ benefit\ for\ all\ nurses|gqom\ voucher\ benefits\ for\ all\ nurses|gqom\ voucher\ benefit\ of\ \$12345|gqom\ voucher\ benefits\ of\ \$12345|gqom\ voucher\ benefit\ worth\ \$12345|gqom\ voucher\ benefits\ worth\ \$12345|gqom\ voucher\ benefit\ up\ to\ \$12345|gqom\ voucher\ benefits\ up\ to\ \$12345|gqom\ voucher\ benefit\ \$12345|gqom\ voucher\ benefits\ \$12345|\$12345\ gqom\ voucher\ benefit|\$12345\ gqom\ voucher\ benefits|up\ to\ \$12345\ gqom\ voucher\ benefit|up\ to\ \$12345\ gqom\ voucher\ benefits|a\ gqom\-voucher\-benefits|a\ gqom\-voucher\-benefit\ program|a\ gqom\-voucher\-benefits\ program|a\ gqom\-voucher\-benefit\ plan|a\ gqom\-voucher\-benefits\ plan|a\ gqom\-voucher\-benefit\ package|a\ gqom\-voucher\-benefits\ package|the\ gqom\-voucher\-benefit\ program|the\ gqom\-voucher\-benefits\ program|the\ gqom\-voucher\-benefit\ plan|the\ gqom\-voucher\-benefits\ plan|the\ gqom\-voucher\-benefit\ package|the\ gqom\-voucher\-benefits\ package|complimentary\ gqom\ voucher\ benefit\ for\ volunteers|complimentary\ gqom\ voucher\ benefits\ for\ volunteers|complimentary\ gqom\ voucher\ benefit\ for\ dependents|complimentary\ gqom\ voucher\ benefits\ for\ dependents|complimentary\ gqom\ voucher\ benefit\ for\ staff|complimentary\ gqom\ voucher\ benefits\ for\ staff|complimentary\ gqom\ voucher\ benefit\ for\ employees|complimentary\ gqom\ voucher\ benefits\ for\ employees|complimentary\ gqom\-voucher\-benefit|complimentary\ gqom\-voucher\-benefits|yearly\ gqom\ voucher\ benefit\ for\ volunteers|yearly\ gqom\ voucher\ benefits\ for\ volunteers|yearly\ gqom\ voucher\ benefit\ for\ dependents|yearly\ gqom\ voucher\ benefits\ for\ dependents|yearly\ gqom\ voucher\ benefit\ for\ staff|yearly\ gqom\ voucher\ benefits\ for\ staff|yearly\ gqom\ voucher\ benefit\ for\ employees|yearly\ gqom\ voucher\ benefits\ for\ employees|yearly\ gqom\-voucher\-benefit|yearly\ gqom\-voucher\-benefits|gqom\ voucher\ benefit\ for\ all\ volunteers|gqom\ voucher\ benefits\ for\ all\ volunteers|gqom\ voucher\ benefit\ for\ all\ dependents|gqom\ voucher\ benefits\ for\ all\ dependents|gqom\ voucher\ benefit\ program\ for\ volunteers|gqom\ voucher\ benefits\ program\ for\ volunteers|gqom\ voucher\ benefit\ program\ for\ dependents|gqom\ voucher\ benefits\ program\ for\ dependents|gqom\ voucher\ benefit\ plan\ for\ volunteers|gqom\ voucher\ benefits\ plan\ for\ volunteers|gqom\ voucher\ benefit\ plan\ for\ dependents|gqom\ voucher\ benefits\ plan\ for\ dependents|the\ gqom\ voucher\-benefit|free\ gqom\-voucher\-benefit|free\ gqom\-voucher\-benefits|monthly\ gqom\-voucher\-benefit|monthly\ gqom\-voucher\-benefits|our\ gqom\-voucher\-benefit|our\ gqom\-voucher\-benefits|your\ gqom\-voucher\-benefit|your\ gqom\-voucher\-benefits|with\ gqom\-voucher\-benefit|with\ gqom\-voucher\-benefits|includes\ gqom\-voucher\-benefit|includes\ gqom\-voucher\-benefits|includes\ a\ gqom\-voucher\-benefit|includes\ a\ gqom\-voucher\-benefits|includes\ the\ gqom\-voucher\-benefit|includes\ the\ gqom\-voucher\-benefits|with\ a\ gqom\-voucher\-benefit|with\ a\ gqom\-voucher\-benefits|with\ the\ gqom\-voucher\-benefit|with\ the\ gqom\-voucher\-benefits|free\ gqom\ voucher\-benefit|free\ gqom\ voucher\-benefits|monthly\ gqom\ voucher\-benefit|monthly\ gqom\ voucher\-benefits|our\ gqom\ voucher\-benefit|our\ gqom\ voucher\-benefits|gqom\-voucher\-benefit\ program|gqom\-voucher\-benefits\ program|free\ gqom\-voucher\-benefit\ program|monthly\ gqom\-voucher\-benefit\ program|gqom\-voucher\-benefit\ plan|gqom\-voucher\-benefits\ plan|free\ gqom\-voucher\-benefit\ plan|monthly\ gqom\-voucher\-benefit\ plan|gqom\-voucher\-benefit\ package|gqom\-voucher\-benefits\ package|free\ gqom\-voucher\-benefit\ package|monthly\ gqom\-voucher\-benefit\ package|\(gqom\-voucher\-benefit\)|\(gqom\-voucher\-benefits\)|\(gqom\ voucher\ benefits\)|\(gqom\-voucher\ benefit\)|\(gqom\-voucher\ benefits\)|gqom\-voucher\-benefit\.\.\.|gqom\-voucher\-benefits\.\.\.|excellent\ gqom\ voucher\ benefit|excellent\ gqom\ voucher\ benefits|excellent\ gqom\-voucher\-benefit|excellent\ gqom\-voucher\-benefits|generous\ gqom\-voucher\-benefit|generous\ gqom\-voucher\-benefits|a\ generous\ gqom\ voucher\ benefit|a\ generous\ gqom\ voucher\ benefits|a\ generous\ gqom\-voucher\-benefit|a\ generous\ gqom\-voucher\-benefits|the\ generous\ gqom\ voucher\ benefit|the\ generous\ gqom\ voucher\ benefits|the\ generous\ gqom\-voucher\-benefit|the\ generous\ gqom\-voucher\-benefits|great\ gqom\-voucher\-benefit|great\ gqom\-voucher\-benefits|fantastic\ gqom\ voucher\ benefit|fantastic\ gqom\ voucher\ benefits|fantastic\ gqom\-voucher\-benefit|fantastic\ gqom\-voucher\-benefits|amazing\ gqom\-voucher\-benefit|amazing\ gqom\-voucher\-benefits|superb\ gqom\ voucher\ benefit|superb\ gqom\ voucher\ benefits|superb\ gqom\-voucher\-benefit|superb\ gqom\-voucher\-benefits|outstanding\ gqom\-voucher\-benefit|outstanding\ gqom\-voucher\-benefits|incredible\ gqom\ voucher\ benefit|incredible\ gqom\ voucher\ benefits|incredible\ gqom\-voucher\-benefit|incredible\ gqom\-voucher\-benefits|gqom\ voucher\ benefit\ provided\ to\ staff|gqom\ voucher\ benefits\ provided\ to\ staff|gqom\ voucher\ benefit\ provided\ to\ employees|gqom\ voucher\ benefits\ provided\ to\ employees|gqom\ voucher\ benefit\ provided\ to\ all\ staff|gqom\ voucher\ benefits\ provided\ to\ all\ staff|gqom\ voucher\ benefit\ provided\ to\ all\ employees|gqom\ voucher\ benefits\ provided\ to\ all\ employees|gqom\ voucher\ benefit\ on\ offer|gqom\ voucher\ benefits\ on\ offer|gqom\ voucher\ benefit\ after\ 30\ days|gqom\ voucher\ benefits\ after\ 30\ days|gqom\ voucher\ benefit\ after\ 60\ days|gqom\ voucher\ benefits\ after\ 60\ days|gqom\ voucher\ benefit\ after\ 90\ days|gqom\ voucher\ benefits\ after\ 90\ days|gqom\ voucher\ benefit\ after\ 3\ months|gqom\ voucher\ benefits\ after\ 3\ months|gqom\ voucher\ benefit\ after\ six\ months|gqom\ voucher\ benefits\ after\ six\ months|gqom\ voucher\ benefits\ worth\ \$500|gqom\ voucher\ benefits\ worth\ \$100|gqom\ voucher\ benefit\ valued\ at\ \$500|gqom\ voucher\ benefits\ valued\ at\ \$500|gqom\ voucher\ benefit\ worth\ 500|gqom\ voucher\ benefits\ worth\ 500|gqom\ voucher\ benefit\ worth\ 500\ dollars|gqom\ voucher\ benefits\ worth\ 500\ dollars|a\ gqom\ voucher\ benefit\ on\ offer|the\ gqom\ voucher\ benefit\ on\ offer|gqom﻿voucher﻿benefit|gqom﻿voucher﻿benefits|gqom\ voucher﻿benefit|gqom\ voucher﻿benefits|gqom﻿voucher\ benefit|plus\ a\ gqom\ voucher\ benefit|plus\ a\ gqom\ voucher\ benefits|plus\ a\ gqom\-voucher\-benefit|plus\ a\ gqom\-voucher\-benefits|also\ a\ gqom\ voucher\ benefit|also\ a\ gqom\ voucher\ benefits|also\ a\ gqom\-voucher\-benefit|also\ a\ gqom\-voucher\-benefits|plus\ the\ gqom\ voucher\ benefit|plus\ the\ gqom\ voucher\ benefits|plus\ the\ gqom\-voucher\-benefit|plus\ the\ gqom\-voucher\-benefits|also\ the\ gqom\ voucher\ benefit|also\ the\ gqom\ voucher\ benefits|also\ the\ gqom\-voucher\-benefit|also\ the\ gqom\-voucher\-benefits|plus\ gqom\-voucher\-benefit|plus\ gqom\-voucher\-benefits|also\ gqom\-voucher\-benefit|also\ gqom\-voucher\-benefits|gqom\ voucher\ benefit\ worth\ up\ to\ \$500|gqom\ voucher\ benefits\ worth\ up\ to\ \$500|gqom\ voucher\ benefit\ worth\ up\ to\ \$100|gqom\ voucher\ benefits\ worth\ up\ to\ \$100|gqom\ voucher\ benefit\ worth\ up\ to\ \$250|gqom\ voucher\ benefits\ worth\ up\ to\ \$250|gqom\ voucher\ benefit\ worth\ up\ to\ \$1000|gqom\ voucher\ benefits\ worth\ up\ to\ \$1000|gqom\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|gqom\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|gqom\ voucher\ benefit\ on\ offer\ now|gqom\ voucher\ benefits\ on\ offer\ now|gqom\ voucher\ benefit\ after\ three\ months|gqom\ voucher\ benefits\ after\ three\ months|gqom\ voucher\ benefit\ after\ 6\ months|gqom\ voucher\ benefits\ after\ 6\ months|gqom\ voucher\ benefit\ after\ one\ year|gqom\ voucher\ benefits\ after\ one\ year|gqom\ voucher\ benefit\ after\ 1\ year|gqom\ voucher\ benefits\ after\ 1\ year|gqom\ voucher\ benefit\ after\ 12\ months|gqom\ voucher\ benefits\ after\ 12\ months|gqom\ voucher\ benefit\ from\ day\ 1|gqom\ voucher\ benefits\ from\ day\ 1|gqom\ voucher\ benefit\ starting\ day\ one|gqom\ voucher\ benefits\ starting\ day\ one|gqom\ voucher\ benefit\ after\ 90\ days\ of\ employment|gqom\ voucher\ benefits\ after\ 90\ days\ of\ employment|gqom\ voucher\ benefit\ provided\ to\ all\ team\ members|gqom\ voucher\ benefits\ provided\ to\ all\ team\ members|gqom\ voucher\ benefits\ for\ all\ team\ members|a\ gqom\ voucher\ benefit\ worth\ \$500|the\ gqom\ voucher\ benefit\ worth\ \$500|a\ gqom\ voucher\ benefits\ on\ offer|the\ gqom\ voucher\ benefits\ on\ offer|a\ gqom\ voucher\ benefit\ on\ offer\ now|the\ gqom\ voucher\ benefit\ on\ offer\ now|plus\ a\ gqom\ voucher\ benefit\ program|also\ a\ gqom\ voucher\ benefit\ program|gqom\ voucher\ benefit\ program\ on\ offer|gqom\ voucher\ benefits\ program\ on\ offer|gqom\ voucher\ benefit\ perk\ on\ offer|gqom\ voucher\ benefits\ perk\ on\ offer|gqom\ voucher\ benefit\ etc|gqom\ voucher\ benefits\ etc|gqom\ voucher\ benefit\ etc\.|gqom\ voucher\ benefits\ etc\.|gqom\ voucher\ benefit\ provided!|gqom\ voucher\ benefits\ provided!|gqom\ voucher\ benefit\ as\ standard|gqom\ voucher\ benefits\ as\ standard|gqom\ voucher\ benefit\ included\ now|gqom\ voucher\ benefits\ included\ now|gqom\ voucher\ benefit\ included\ daily|gqom\ voucher\ benefits\ included\ daily|gqom\ voucher\ benefit\ included\ weekly|gqom\ voucher\ benefits\ included\ weekly|gqom\ voucher\ benefit\ included\ monthly|gqom\ voucher\ benefits\ included\ monthly|gqom\ voucher\ benefit\ included\ today|gqom\ voucher\ benefits\ included\ today|gqom\ voucher\ benefit\ provided\ now|gqom\ voucher\ benefits\ provided\ now|gqom\ voucher\ benefit\ provided\ daily|gqom\ voucher\ benefits\ provided\ daily|gqom\ voucher\ benefit\ provided\ today|gqom\ voucher\ benefits\ provided\ today|a\ gqom\ voucher\ benefit!|a\ gqom\ voucher\ benefits!|the\ gqom\ voucher\ benefit!|a\ gqom\ voucher\ benefit\ included\ now|the\ gqom\ voucher\ benefit\ included\ now|a\ gqom\ voucher\ benefit\ etc|the\ gqom\ voucher\ benefit\ etc|gqom\-voucher\-benefit\ etc|gqom\-voucher\-benefits\ etc|gqom\-voucher\-benefit\ included\ now|gqom\-voucher\-benefits\ included\ now|gqom\ voucher\ benefit\ upon\ hire|gqom\ voucher\ benefits\ upon\ hire|gqom\ voucher\ benefit\ on\ hire|gqom\ voucher\ benefits\ on\ hire|gqom\ voucher\ benefit\ at\ hire|gqom\ voucher\ benefits\ at\ hire|gqom\ voucher\ benefit\ upon\ hiring|gqom\ voucher\ benefits\ upon\ hiring|gqom\ voucher\ benefit\ when\ hired|gqom\ voucher\ benefits\ when\ hired|gqom\ voucher\ benefit\ after\ hiring|gqom\ voucher\ benefits\ after\ hiring|gqom\ voucher\ benefit\ upon\ starting|gqom\ voucher\ benefits\ upon\ starting|gqom\ voucher\ benefit\ on\ starting|gqom\ voucher\ benefits\ on\ starting|gqom\ voucher\ benefit\ upon\ joining\ us|gqom\ voucher\ benefits\ upon\ joining\ us|gqom\ voucher\ benefit\ upon\ employment|gqom\ voucher\ benefits\ upon\ employment|gqom\ voucher\ benefit\ on\ employment|gqom\ voucher\ benefits\ on\ employment|gqom\ voucher\ benefit\ from\ hire|gqom\ voucher\ benefits\ from\ hire|gqom\ voucher\ benefit\ upon\ onboarding|gqom\ voucher\ benefits\ upon\ onboarding|gqom\ voucher\ benefit\ after\ onboarding|gqom\ voucher\ benefits\ after\ onboarding|gqom\ voucher\ benefit\ upon\ acceptance|gqom\ voucher\ benefits\ upon\ acceptance|gqom\ voucher\ benefit\ on\ acceptance|gqom\ voucher\ benefits\ on\ acceptance|a\ gqom\ voucher\ benefit\ upon\ hire|the\ gqom\ voucher\ benefit\ upon\ hire|gqom\-voucher\-benefit\ upon\ hire|gqom\-voucher\-benefits\ upon\ hire|gqom\ voucher\ benefit\ effective\ immediately|gqom\ voucher\ benefits\ effective\ immediately|gqom\ voucher\ benefit\ effective\ on\ hire|gqom\ voucher\ benefits\ effective\ on\ hire|gqom\ voucher\ benefit\ effective\ upon\ hire|gqom\ voucher\ benefits\ effective\ upon\ hire|gqom\ voucher\ benefit\ starting\ immediately|gqom\ voucher\ benefits\ starting\ immediately|gqom\ voucher\ benefit\ available\ immediately|gqom\ voucher\ benefits\ available\ immediately|gqom\ voucher\ benefit\ from\ the\ start|gqom\ voucher\ benefits\ from\ the\ start|gqom\ voucher\ benefit\ right\ away|gqom\ voucher\ benefits\ right\ away|gqom\ voucher\ benefit\ on\ day\ one|gqom\ voucher\ benefits\ on\ day\ one|gqom\ voucher\ benefit\ from\ your\ first\ day|gqom\ voucher\ benefits\ from\ your\ first\ day|gqom\ voucher\ benefit\ on\ your\ first\ day|gqom\ voucher\ benefits\ on\ your\ first\ day|gqom\ voucher\ benefit\ from\ your\ start\ date|gqom\ voucher\ benefits\ from\ your\ start\ date|gqom\ voucher\ benefit\ on\ your\ start\ date|gqom\ voucher\ benefits\ on\ your\ start\ date|gqom\ voucher\ benefit\ upon\ your\ start\ date|gqom\ voucher\ benefits\ upon\ your\ start\ date|gqom\ voucher\ benefit\ effective\ day\ one|gqom\ voucher\ benefits\ effective\ day\ one|gqom\ voucher\ benefit\ starting\ day\ 1|gqom\ voucher\ benefits\ starting\ day\ 1|gqom\ voucher\ benefit\ from\ the\ first\ day|gqom\ voucher\ benefits\ from\ the\ first\ day|a\ gqom\ voucher\ benefit\ effective\ immediately|the\ gqom\ voucher\ benefit\ effective\ immediately|gqom\-voucher\-benefit\ effective\ immediately|gqom\-voucher\-benefits\ effective\ immediately|gqom\ voucher\ benefit\ on\ request|gqom\ voucher\ benefits\ on\ request|gqom\ voucher\ benefit\ upon\ request|gqom\ voucher\ benefits\ upon\ request|gqom\ voucher\ benefit\ by\ request|gqom\ voucher\ benefits\ by\ request|gqom\ voucher\ benefit\ available\ on\ request|gqom\ voucher\ benefits\ available\ on\ request|gqom\ voucher\ benefit\ available\ upon\ request|gqom\ voucher\ benefits\ available\ upon\ request|gqom\ voucher\ benefit\ on\ demand|gqom\ voucher\ benefits\ on\ demand|gqom\ voucher\ benefit\ upon\ demand|gqom\ voucher\ benefits\ upon\ demand|gqom\ voucher\ benefit\ by\ demand|gqom\ voucher\ benefits\ by\ demand|gqom\ voucher\ benefit\ available\ on\ demand|gqom\ voucher\ benefits\ available\ on\ demand|gqom\ voucher\ benefit\ when\ requested|gqom\ voucher\ benefits\ when\ requested|gqom\ voucher\ benefit\ if\ requested|gqom\ voucher\ benefits\ if\ requested|gqom\ voucher\ benefit\ as\ requested|gqom\ voucher\ benefits\ as\ requested|gqom\ voucher\ benefit\ on\ application|gqom\ voucher\ benefits\ on\ application|gqom\ voucher\ benefit\ upon\ application|gqom\ voucher\ benefits\ upon\ application|gqom\ voucher\ benefit\ by\ application|gqom\ voucher\ benefits\ by\ application|gqom\ voucher\ benefit\ when\ you\ apply|gqom\ voucher\ benefits\ when\ you\ apply|a\ gqom\ voucher\ benefit\ on\ request|the\ gqom\ voucher\ benefit\ on\ request|gqom\-voucher\-benefit\ on\ request|gqom\-voucher\-benefits\ on\ request|gqom\ voucher\ benefit\ tax\-free|gqom\ voucher\ benefits\ tax\-free|gqom\ voucher\ benefit\ tax\ free|gqom\ voucher\ benefits\ tax\ free|gqom\ voucher\ benefit\ pre\-tax|gqom\ voucher\ benefits\ pre\-tax|gqom\ voucher\ benefit\ post\-tax|gqom\ voucher\ benefits\ post\-tax|gqom\ voucher\ benefit\ after\ tax|gqom\ voucher\ benefits\ after\ tax|gqom\ voucher\ benefit\ before\ tax|gqom\ voucher\ benefits\ before\ tax|gqom\ voucher\ benefit\ tax\ exempt|gqom\ voucher\ benefits\ tax\ exempt|gqom\ voucher\ benefit\ tax\-exempt|gqom\ voucher\ benefits\ tax\-exempt|gqom\ voucher\ benefit\ grossed\ up|gqom\ voucher\ benefits\ grossed\ up|gqom\ voucher\ benefit\ net\ of\ tax|gqom\ voucher\ benefits\ net\ of\ tax|gqom\ voucher\ benefit\ tax\ advantaged|gqom\ voucher\ benefits\ tax\ advantaged|gqom\ voucher\ benefit\ tax\-advantaged|gqom\ voucher\ benefits\ tax\-advantaged|gqom\ voucher\ benefit\ with\ tax\ relief|gqom\ voucher\ benefits\ with\ tax\ relief|gqom\ voucher\ benefit\ including\ tax\ relief|gqom\ voucher\ benefits\ including\ tax\ relief|gqom\ voucher\ benefit\ tax\ deductible|gqom\ voucher\ benefits\ tax\ deductible|gqom\ voucher\ benefit\ tax\-deductible|gqom\ voucher\ benefits\ tax\-deductible|a\ gqom\ voucher\ benefit\ tax\-free|the\ gqom\ voucher\ benefit\ tax\-free|gqom\-voucher\-benefit\ tax\-free|gqom\-voucher\-benefits\ tax\-free|gqom\ voucher\ benefit\ paid\ in\ cash|gqom\ voucher\ benefits\ paid\ in\ cash|gqom\ voucher\ benefit\ paid\ by\ card|gqom\ voucher\ benefits\ paid\ by\ card|gqom\ voucher\ benefit\ paid\ via\ payroll|gqom\ voucher\ benefits\ paid\ via\ payroll|gqom\ voucher\ benefit\ in\ cash|gqom\ voucher\ benefits\ in\ cash|gqom\ voucher\ benefit\ by\ cheque|gqom\ voucher\ benefits\ by\ cheque|gqom\ voucher\ benefit\ by\ check|gqom\ voucher\ benefits\ by\ check|gqom\ voucher\ benefit\ via\ bank\ transfer|gqom\ voucher\ benefits\ via\ bank\ transfer|gqom\ voucher\ benefit\ by\ bank\ transfer|gqom\ voucher\ benefits\ by\ bank\ transfer|gqom\ voucher\ benefit\ direct\ deposit|gqom\ voucher\ benefits\ direct\ deposit|gqom\ voucher\ benefit\ in\ advance|gqom\ voucher\ benefits\ in\ advance|gqom\ voucher\ benefit\ in\ arrears|gqom\ voucher\ benefits\ in\ arrears|gqom\ voucher\ benefit\ upfront|gqom\ voucher\ benefits\ upfront|gqom\ voucher\ benefit\ on\ payday|gqom\ voucher\ benefits\ on\ payday|gqom\ voucher\ benefit\ paid\ monthly|gqom\ voucher\ benefits\ paid\ monthly|gqom\ voucher\ benefit\ paid\ weekly|gqom\ voucher\ benefits\ paid\ weekly|gqom\ voucher\ benefit\ paid\ annually|gqom\ voucher\ benefits\ paid\ annually|a\ gqom\ voucher\ benefit\ paid\ in\ cash|the\ gqom\ voucher\ benefit\ paid\ in\ cash|gqom\-voucher\-benefit\ paid\ in\ cash|gqom\-voucher\-benefits\ paid\ in\ cash|gqom\ voucher\ benefit\ subject\ to\ approval|gqom\ voucher\ benefits\ subject\ to\ approval|gqom\ voucher\ benefit\ upon\ approval|gqom\ voucher\ benefits\ upon\ approval|gqom\ voucher\ benefit\ after\ approval|gqom\ voucher\ benefits\ after\ approval|gqom\ voucher\ benefit\ with\ manager\ approval|gqom\ voucher\ benefits\ with\ manager\ approval|gqom\ voucher\ benefit\ subject\ to\ eligibility|gqom\ voucher\ benefits\ subject\ to\ eligibility|gqom\ voucher\ benefit\ if\ eligible|gqom\ voucher\ benefits\ if\ eligible|gqom\ voucher\ benefit\ when\ eligible|gqom\ voucher\ benefits\ when\ eligible|gqom\ voucher\ benefit\ for\ eligible\ employees|gqom\ voucher\ benefits\ for\ eligible\ employees|gqom\ voucher\ benefit\ for\ eligible\ staff|gqom\ voucher\ benefits\ for\ eligible\ staff|gqom\ voucher\ benefit\ while\ supplies\ last|gqom\ voucher\ benefits\ while\ supplies\ last|gqom\ voucher\ benefit\ limited\ availability|gqom\ voucher\ benefits\ limited\ availability|gqom\ voucher\ benefit\ first\ come\ first\ served|gqom\ voucher\ benefits\ first\ come\ first\ served|gqom\ voucher\ benefit\ subject\ to\ change|gqom\ voucher\ benefits\ subject\ to\ change|gqom\ voucher\ benefit\ may\ change|gqom\ voucher\ benefits\ may\ change|gqom\ voucher\ benefit\ at\ company\ discretion|gqom\ voucher\ benefits\ at\ company\ discretion|gqom\ voucher\ benefit\ with\ approval|gqom\ voucher\ benefits\ with\ approval|a\ gqom\ voucher\ benefit\ subject\ to\ approval|the\ gqom\ voucher\ benefit\ subject\ to\ approval|gqom\-voucher\-benefit\ subject\ to\ approval|gqom\-voucher\-benefits\ subject\ to\ approval|gqom\ voucher\ benefit\ via\ payroll|gqom\ voucher\ benefits\ via\ payroll|gqom\ voucher\ benefit\ through\ payroll|gqom\ voucher\ benefits\ through\ payroll|gqom\ voucher\ benefit\ enrollment|gqom\ voucher\ benefits\ enrollment|gqom\ voucher\ benefit\ enrolment|gqom\ voucher\ benefits\ enrolment|gqom\ voucher\ benefit\ for\ households|gqom\ voucher\ benefits\ for\ households|gqom\ voucher\ benefit\ \(hybrid\)|gqom\ voucher\ benefits\ \(hybrid\)|gqom\ voucher\ benefits\ \(remote\)|gqom\ voucher\ benefit\ \(onsite\)|gqom\ voucher\ benefits\ \(onsite\)|gqom\ voucher\ benefit\ payroll\ deduction|gqom\ voucher\ benefits\ payroll\ deduction|competitive\ gqom\ voucher\ benefit|competitive\ gqom\ voucher\ benefits|a\ competitive\ gqom\ voucher\ benefit|the\ competitive\ gqom\ voucher\ benefit|gqom\-voucher\-benefit\ via\ payroll|gqom\-voucher\-benefits\ via\ payroll|gqom\-voucher\-benefit\ enrollment|gqom\-voucher\-benefits\ enrollment|competitive\ gqom\-voucher\-benefit|competitive\ gqom\-voucher\-benefits|gqom\ voucher\ benefit\ via\ direct\ deposit|gqom\ voucher\ benefits\ via\ direct\ deposit|gqom\ voucher\ benefit\ through\ direct\ deposit|gqom\ voucher\ benefits\ through\ direct\ deposit|gqom\ voucher\ benefit\ upon\ enrollment|gqom\ voucher\ benefits\ upon\ enrollment|gqom\ voucher\ benefit\ on\ enrollment|gqom\ voucher\ benefits\ on\ enrollment|gqom\ voucher\ benefit\ \(full\-time\)|gqom\ voucher\ benefits\ \(full\-time\)|gqom\ voucher\ benefit\ \(part\-time\)|gqom\ voucher\ benefits\ \(part\-time\)|an\ excellent\ gqom\ voucher\ benefit|the\ excellent\ gqom\ voucher\ benefit|gqom\-voucher\-benefit\ via\ direct\ deposit|gqom\-voucher\-benefits\ via\ direct\ deposit|gqom\-voucher\-benefit\ upon\ enrollment|gqom\-voucher\-benefits\ upon\ enrollment|gqom\ voucher\ benefit\ for\ union\ members|gqom\ voucher\ benefits\ for\ union\ members|gqom\ voucher\ benefit\ for\ caregivers|gqom\ voucher\ benefits\ for\ caregivers|gqom\ voucher\ benefit\ for\ owners|gqom\ voucher\ benefits\ for\ owners|gqom\ voucher\ benefit\ for\ founders|gqom\ voucher\ benefits\ for\ founders|gqom\ voucher\ benefit\ for\ coordinators|gqom\ voucher\ benefits\ for\ coordinators|gqom\ voucher\ benefit\ for\ specialists|gqom\ voucher\ benefits\ for\ specialists|gqom\ voucher\ benefit\ for\ analysts|gqom\ voucher\ benefits\ for\ analysts|gqom\ voucher\ benefit\ for\ engineers|gqom\ voucher\ benefits\ for\ engineers|gqom\ voucher\ benefit\ for\ designers|gqom\ voucher\ benefits\ for\ designers|gqom\ voucher\ benefit\ for\ developers|gqom\ voucher\ benefits\ for\ developers|gqom\ voucher\ benefit\ for\ operators|gqom\ voucher\ benefits\ for\ operators|gqom\ voucher\ benefit\ for\ technicians|gqom\ voucher\ benefits\ for\ technicians|gqom\ voucher\ benefit\ for\ hourly\ workers|gqom\ voucher\ benefits\ for\ hourly\ workers|gqom\ voucher\ benefit\ for\ onsite\ workers|gqom\ voucher\ benefits\ for\ onsite\ workers|gqom\ voucher\ benefit\ is\ available|gqom\ voucher\ benefit\ is\ offered|gqom\ voucher\ benefits\ are\ available|gqom\ voucher\ benefits\ are\ offered|comes\ with\ gqom\ voucher\ benefit|comes\ with\ gqom\ voucher\ benefits|gqom\ voucher\ benefit\ 100\ dollars|gqom\ voucher\ benefits\ 100\ dollars|gqom\ voucher\ benefit\ \+\ more|gqom\ voucher\ benefits\ \+\ more|free\ gqom\ voucher\ benefit\ included|free\ gqom\ voucher\ benefits\ included|free\ gqom\ voucher\ benefit\ provided|free\ gqom\ voucher\ benefits\ provided|free\ gqom\ voucher\ benefit\ offered|free\ gqom\ voucher\ benefits\ offered|free\ gqom\ voucher\ benefit\ available|free\ gqom\ voucher\ benefits\ available|monthly\ gqom\ voucher\ benefit\ included|monthly\ gqom\ voucher\ benefits\ included|monthly\ gqom\ voucher\ benefit\ provided|monthly\ gqom\ voucher\ benefits\ provided|monthly\ gqom\ voucher\ benefit\ offered|monthly\ gqom\ voucher\ benefits\ offered|monthly\ gqom\ voucher\ benefit\ available|monthly\ gqom\ voucher\ benefits\ available)[.!)]?$/.test(x));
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
