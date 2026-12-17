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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:fuji\ pass\ benefit|fuji\ pass\ benefit\ program|fuji\ pass\ provided\ benefit|fuji\ pass\ allowance\ benefit|fuji\ pass\ stipend\ benefit|fuji\ pass\ coverage\ benefit|fuji\ pass\ perk\ benefit\ program|fuji\ pass\ access\ benefit\ program|fuji\ pass\ benefit\ provided|employee\ fuji\ pass\ benefit|fuji\ pass\ benefit\ program\ provided|fuji\ pass\ benefits|fuji\ pass\ benefit\ included|fuji\ pass\ benefit\ package|includes\ fuji\ pass\ benefit|free\ fuji\ pass\ benefit|fuji\ pass\ benefit\-program|fuji\-pass\ benefit\-program|fuji\ pass\ benefit\ plan|fuji\ pass\ benefit\ offered|fuji\ pass\ benefits\ program|fuji\ pass\-benefit|fuji\-pass\ benefit|fuji\-pass\-benefit|fuji\ pass\-benefit\ program|fuji\ pass\ benefits\ package|employee\ fuji\ pass\ benefits|fuji\ pass\ benefits\ included|fuji\-pass\ benefits|fuji\ pass\ benefits\ plan|fuji\ pass\ benefits\ offered|includes\ fuji\ pass\ benefits|free\ fuji\ pass\ benefits|a\ fuji\ pass\ benefit|the\ fuji\ pass\ benefit|\(fuji\ pass\ benefit\)|fuji\ pass\ benefit\?|fuji\ pass\ benefit:|fuji\ pass\ benefits\ program\ provided|fuji–pass\ benefit|a\ fuji\ pass\ benefits|the\ fuji\ pass\ benefits|free\ fuji\ pass\ benefits\ program|includes\ fuji\ pass\ benefit\ program|free\ fuji\ pass\ benefit\ program|fuji\ pass\ benefit\ available|fuji\ pass\ benefits\ available|employee\ fuji\ pass\ benefits\ program|our\ fuji\ pass\ benefit|with\ fuji\ pass\ benefit|fuji\ pass–benefit|fuji\ pass\ benefit\ for\ employees|fuji\ pass\ benefits\ for\ employees|fuji\ pass\ benefit\ for\ all\ employees|fuji\ pass\ benefits\ for\ all\ employees|fuji\ pass\ benefit\ for\ staff|fuji\ pass\ benefits\ for\ staff|fuji\ pass\ benefit\ for\ all\ staff|fuji\ pass\ benefits\ for\ all\ staff|fuji—pass\ benefit|fuji\ pass—benefit|fuji—pass\ benefits|fuji\ pass—benefits|fuji–pass\ benefits|fuji\ pass–benefits|fuji\ pass\-benefits|fuji\-pass\-benefits|fuji\ pass\-benefits\ program|fuji\-pass\ benefits\ program|fuji\-pass\ benefit\ program|fuji\-pass\ benefit\ plan|fuji\-pass\ benefits\ plan|fuji\ pass\ benefit\ programs|fuji\ pass\ benefits\ programs|fuji\ pass\ benefits\-program|fuji–pass\ benefit\ program|fuji—pass\ benefit\ program|a\ fuji\ pass\ benefit\ program|the\ fuji\ pass\ benefit\ program|a\ fuji\ pass\ benefits\ program|fuji–pass–benefit|fuji–pass–benefits|fuji—pass—benefit|fuji\ pass\ benefit\ for\ team|fuji\ pass\ benefits\ for\ team|fuji\ pass\ benefit\ for\ the\ team|fuji\ pass\ benefits\ for\ the\ team|including\ fuji\ pass\ benefit|including\ fuji\ pass\ benefits|includes\ a\ fuji\ pass\ benefit|includes\ the\ fuji\ pass\ benefit|including\ a\ fuji\ pass\ benefit|including\ the\ fuji\ pass\ benefit|your\ fuji\ pass\ benefit|fuji\ pass\ benefit\ packages|fuji\ pass\ benefit\ plans|fuji\ pass\ benefits\ packages|fuji\ pass\ benefits\ plans|fuji\ pass\ benefit\ for\ everyone|fuji\ pass\ benefits\ for\ everyone|fuji\ pass\ benefit\ for\ members|fuji\ pass\ benefit\ for\ workers|fuji—pass—benefits|fuji\ pass\ benefit\ for\ team\ members|fuji\ pass\ benefits\ for\ team\ members|fuji\ pass\ benefit\ for\ the\ team\ members|fuji\ pass\ benefits\ for\ the\ team\ members|fuji\ pass\ benefit\ for\ all\ team\ members|fuji\ pass\ benefit\ for\ colleagues|fuji\ pass\ benefits\ for\ colleagues|fuji\ pass\ benefit\ for\ teammates|fuji\ pass\ benefits\ for\ teammates|fuji\ pass\ benefits\ for\ workers|fuji\ pass\ benefit\ for\ all\ workers|fuji\ pass\ benefit\ for\ personnel|fuji\ pass\ benefits\ for\ personnel|fuji\ pass\ benefits\ for\ all\ workers|fuji\ pass\ benefits\ for\ all\ team\ members|fuji\ pass\ benefit\ for\ all\ colleagues|fuji\ pass\ benefits\ for\ all\ colleagues|fuji\ pass\ benefit\ for\ all\ teammates|fuji\ pass\ benefits\ for\ all\ teammates|fuji\ pass\ benefit\ for\ all\ personnel|fuji\ pass\ benefits\ for\ all\ personnel|fuji\ pass\ benefits\ for\ all\ members|fuji\ pass\ benefit\ for\ all\ members|fuji\ pass\ benefit\ program\ for\ employees|fuji\ pass\ benefits\ program\ for\ employees|fuji\ pass\ benefit\ plan\ for\ staff|fuji\ pass\ benefits\ plan\ for\ staff|fuji\ pass\ benefit\ program\ for\ staff|fuji\ pass\ benefit\ plan\ for\ employees|fuji\ pass\ benefits\ program\ for\ staff|fuji\ pass\ benefits\ plan\ for\ employees|fuji\ pass\ benefit\ for\ our\ staff|fuji\ pass\ benefits\ for\ our\ staff|fuji\ pass\ benefit\ for\ our\ team|fuji\ pass\ benefits\ for\ our\ team|fuji\ pass\ benefit\ for\ our\ employees|employee\ fuji\ pass\ benefit\ program|employee\ fuji\ pass\ benefit\ plan|employees\ fuji\ pass\ benefit\ program|staff\ fuji\ pass\ benefit\ program|monthly\ fuji\ pass\ benefit|monthly\ fuji\ pass\ benefits|monthly\ fuji\ pass\ benefit\ program|monthly\ fuji\ pass\ benefits\ program|monthly\ fuji\ pass\ benefit\ plan|monthly\ fuji\ pass\ benefits\ plan|free\ fuji\ pass\ benefit\ plan|free\ fuji\ pass\ benefits\ plan|fuji\ pass\ benefit\ plan\ provided|fuji\ pass\ benefits\ plan\ provided|fuji\ pass\ benefit\ package\ provided|our\ fuji\ pass\ benefits|fuji\-pass\ benefit\ for\ staff|fuji\-pass\ benefits\ for\ staff|fuji\-pass\ benefit\ for\ employees|fuji\-pass\ benefit\ for\ team|fuji\-pass\ benefit\ for\ all\ employees|fuji\-pass\ benefit\ for\ all\ staff|fuji\ pass\ benefit\ for\ contractors|fuji\ pass\ benefits\ for\ contractors|fuji\ pass\ benefit\ scheme|fuji\ pass\ benefits\ scheme|a\ fuji\-pass\-benefit|a\ fuji\-pass\ benefit|a\ fuji\ pass\-benefit|the\ fuji\-pass\-benefit|the\ fuji\-pass\ benefits|the\ fuji\ pass\-benefits|the\ fuji\-pass\-benefits|fuji\-pass\ benefits\ programs|fuji\-pass\-benefits\ programs|fuji\ pass\-benefits\ programs|annual\ fuji\ pass\ benefit|annual\ fuji\ pass\ benefits|annual\ fuji\ pass\ benefit\ program|annual\ fuji\ pass\ benefit\ plan|fuji\ pass\ benefit\ for\ interns|fuji\ pass\ benefits\ for\ interns|fuji\ pass\ benefit\ program\ for\ interns|generous\ fuji\ pass\ benefit|generous\ fuji\ pass\ benefits|fuji\ pass\ benefit\ for\ you|fuji\ pass\ benefits\ for\ you|with\ a\ fuji\ pass\ benefit|with\ a\ fuji\ pass\ benefits|fuji\ pass\ benefit\ program\ for\ team|fuji\ pass\ benefits\ program\ for\ team|fuji\ pass\ benefit\ plan\ for\ team|fuji\ pass\ benefits\ plan\ for\ team|fuji\ pass\ benefit\ program\ for\ the\ team|fuji\ pass\ benefit\ plan\ for\ the\ team|fuji\ pass\ benefit\ program\ for\ our\ team|fuji\ pass\ benefit\ plan\ for\ our\ team|fuji\ pass\ benefit\ package\ for\ team|fuji\ pass\ benefits\ package\ for\ team|fuji\ pass\ benefit\ programs\ for\ team|fuji\ pass\ benefit\ plans\ for\ team|fuji\ pass\ benefit\ for\ new\ hires|fuji\ pass\ benefits\ for\ new\ hires|fuji\ pass\ benefit\ program\ for\ new\ hires|quarterly\ fuji\ pass\ benefit|quarterly\ fuji\ pass\ benefits|quarterly\ fuji\ pass\ benefit\ program|quarterly\ fuji\ pass\ benefit\ plan|fuji\ passs\ benefit|fuji\ passs\ benefits|fuji\ pass\ benefit\ monthly|fuji\ pass\ benefits\ monthly|wellness\ fuji\ pass\ benefit|fuji\ pass\ benefit\.\.\.|fuji\ pass\ benefit\ program\ for\ all\ employees|fuji\ pass\ benefit\ plan\ for\ all\ staff|fuji\ pass\ benefit\ package\ for\ employees|fuji\ pass\ benefit\ program\ for\ contractors|fuji\ pass\ benefit\ scheme\ for\ employees|fuji\ pass\ benefit\ available\ for\ employees|fuji\ pass\ benefit\ included\ for\ staff|fuji\ pass\ benefit\ stipend|fuji\ pass\ benefit\ of\ \$100|fuji\ pass\ benefits\ program\ for\ all\ employees|fuji\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ fuji\ pass\ benefit|free\ monthly\ fuji\ pass\ benefits|monthly\ free\ fuji\ pass\ benefit|free\ weekly\ fuji\ pass\ benefit|free\ annual\ fuji\ pass\ benefit|free\ quarterly\ fuji\ pass\ benefit|weekly\ fuji\ pass\ benefit|weekly\ fuji\ pass\ benefits|daily\ fuji\ pass\ benefit|daily\ fuji\ pass\ benefits|generous\ fuji\ pass\ benefit\ program|generous\ fuji\ pass\ benefits\ program|generous\ fuji\ pass\ benefit\ plan|generous\ fuji\ pass\ benefit\ package|monthly\ fuji\ pass\ benefit\ package|monthly\ fuji\ pass\ benefits\ package|annual\ fuji\ pass\ benefit\ package|quarterly\ fuji\ pass\ benefit\ package|weekly\ fuji\ pass\ benefit\ package|monthly\ fuji\ pass\ stipend\ benefit|fuji\ pass\ benefit\ entitlement|fuji\ pass\ benefits\ entitlement|fuji\ pass\ benefit\ offer|fuji\ pass\ benefits\ offer|fuji\ pass\ benefit\ perk|fuji\ pass\ benefits\ perk|fuji\ pass\ benefit\ available\ for\ staff|fuji\ pass\ benefit\ \(included\)|fuji\ pass\ benefits\ \(included\)|free\ fuji\ pass\ benefit\ for\ staff|free\ fuji\ pass\ benefits\ for\ staff|free\ fuji\ pass\ benefit\ for\ employees|free\ fuji\ pass\ benefits\ for\ employees|free\ fuji\ pass\ benefit\ for\ team|free\ fuji\ pass\ benefit\ for\ all\ staff|free\ fuji\ pass\ benefit\ for\ our\ staff|free\ fuji\ pass\ benefit\ for\ our\ team|our\ fuji\ pass\ benefit\ program|our\ fuji\ pass\ benefits\ program|our\ fuji\ pass\ benefit\ plan|our\ fuji\ pass\ benefits\ plan|our\ fuji\ pass\ benefit\ package|our\ fuji\ pass\ benefits\ package|your\ fuji\ pass\ benefit\ program|your\ fuji\ pass\ benefit\ plan|fuji\ pass\ benefit\ for\ remote\ staff|fuji\ pass\ benefits\ for\ remote\ staff|fuji\ pass\ benefit\ for\ remote\ employees|fuji\ pass\ benefits\ for\ remote\ employees|fuji\ pass\ benefit\ for\ remote\ team|fuji\ pass\ benefit\ for\ remote\ workers|fuji\ pass\ benefit\ for\ remote\ team\ members|remote\ fuji\ pass\ benefit|remote\ fuji\ pass\ benefits|remote\ fuji\ pass\ benefit\ program|fuji\ pass\ benefit\ for\ hybrid\ staff|fuji\ pass\ benefit\ for\ hybrid\ employees|hybrid\ fuji\ pass\ benefit|fuji\ pass\ benefit\ for\ on\-site\ staff|staff\ fuji\ pass\ benefit|staff\ fuji\ pass\ benefits|fuji\ pass\ benefit\ schemes|fuji\ pass\ benefits\ schemes|fuji\ pass\ benefit\ of\ \$50|fuji\ pass\ benefits\ of\ \$50|fuji\ pass\ benefit\ of\ \$25|fuji\ pass\ benefit\ of\ \$200|monthly\ free\ fuji\ pass\ benefits|free\ monthly\ fuji\ pass\ benefit\ program|with\ fuji\ pass\ benefits|with\ the\ fuji\ pass\ benefit|with\ the\ fuji\ pass\ benefits|our\ fuji\ pass\ benefit\ for\ staff|our\ fuji\ pass\ benefits\ for\ staff|our\ fuji\ pass\ benefit\ for\ employees|our\ fuji\ pass\ benefit\ for\ team|your\ fuji\ pass\ benefit\ for\ staff|fuji\ pass\ benefits\ provided|fuji\ pass\ benefit\ provided\ for\ staff|weekly\ fuji\ pass\ benefit\ program|weekly\ fuji\ pass\ benefits\ program|weekly\ fuji\ pass\ benefit\ plan|daily\ fuji\ pass\ benefit\ program|fuji\ pass\ benefit\ for\ part\-timers|fuji\ pass\ benefits\ for\ part\-timers|fuji\ pass\ benefit\ for\ part\-time\ staff|fuji\ pass\ benefit\ for\ full\-time\ staff|complimentary\ fuji\ pass\ benefit|complimentary\ fuji\ pass\ benefits|fuji\ pass\ benefit\ for\ vendors|fuji\ pass\ benefits\ for\ vendors|fuji\ pass\ benefit\ onsite|fuji\ pass\ benefits\ onsite|fuji\ pass\ benefit\ on\-site|fuji\ pass\ benefit\ for\ seasonal\ staff|fuji\ pass\ benefits\ for\ seasonal\ staff|fuji\ pass\ benefit\ for\ temporary\ staff|fuji\ pass\ benefits\ for\ temporary\ staff|fuji\ pass\ benefit\ for\ contract\ staff|fuji\ pass\ benefits\ for\ contract\ staff|fuji\ pass\ benefits\ for\ on\-site\ staff|fuji\ pass\ benefits\ for\ on\-site\ employees|fuji\ pass\ benefits\ for\ hybrid\ staff|fuji\ pass\ benefits\ for\ hybrid\ employees|fuji\ pass\ benefit\ for\ hybrid\ team|fuji\ pass\ benefits\ for\ hybrid\ team|fuji\ pass\ benefits\ for\ remote\ workers|fuji\ pass\ benefit\ for\ on\-site\ team|fuji\ pass\ benefits\ for\ on\-site\ team|fuji\ pass\ benefit\ for\ on\-site\ workers|fuji\ pass\ benefits\ for\ on\-site\ workers|fuji\ pass\ benefit\ included\ for\ everyone|fuji\ pass\ benefits\ included\ for\ everyone|fuji\ pass\ benefit\ \(free\)|fuji\ pass\ benefits\ \(free\)|fuji\ pass\ benefit\ for\ seasonal\ employees|fuji\ pass\ benefit\ for\ temporary\ employees|seasonal\ fuji\ pass\ benefit|temporary\ fuji\ pass\ benefit|fuji\ pass\ benefit\ for\ seasonal\ workers|fuji\ pass\ benefits\ for\ seasonal\ workers|fuji\ pass\ benefit\ for\ contract\ workers|fuji\ pass\ benefits\ for\ contract\ workers|fuji\ pass\ benefit\ for\ hybrid\ workers|fuji\ pass\ benefits\ for\ hybrid\ workers|fuji\ pass\ benefit\ options|fuji\ pass\ benefits\ options|fuji\ pass\ benefit\ option|fuji\ pass\ benefit\ for\ volunteers|fuji\ pass\ benefits\ for\ volunteers|fuji\ pass\ benefits\?|fuji\ pass\ benefits:|fuji\ pass\ benefits\.|fuji\ pass\ benefits!|fuji\ pass\ benefits\)|fuji\ pass\ benefit\ included\ for\ all|employees\ fuji\ pass\ benefit|employees\ fuji\ pass\ benefits|a\ fuji\ pass\ benefit\ for\ employees|a\ fuji\ pass\ benefit\ for\ staff|the\ fuji\ pass\ benefit\ for\ employees|the\ fuji\ pass\ benefit\ for\ staff|fuji\ pass\ benefit\ for\ the\ whole\ team|fuji\ pass\ benefits\ for\ the\ whole\ team|fuji\ pass\ benefit\ for\ everybody|fuji\ pass\ benefits\ for\ everybody|paid\ fuji\ pass\ benefit|paid\ fuji\ pass\ benefits|fuji\ pass\ benefit\ reimbursement|fuji\ pass\ benefits\ reimbursement|fuji\ pass\ benefit\ for\ new\ staff|fuji\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ fuji\ pass\ benefit|includes\ generous\ fuji\ pass\ benefit|fuji\ pass\ benefit\ for\ new\ employees|fuji\ pass\ benefits\ for\ new\ employees|fuji\ pass\ benefit\ for\ all|fuji\ pass\ benefits\ for\ all|fuji\ pass\ benefit\ for\ the\ staff|fuji\ pass\ benefits\ for\ the\ staff|fuji\ pass\ benefit\ for\ the\ employees|fuji\ pass\ benefits\ for\ the\ employees|fuji\ pass\ benefit\ for\ people|fuji\ pass\ benefits\ for\ people|fuji\ pass\ benefit\ for\ the\ office|fuji\ pass\ benefits\ for\ the\ office|offers\ fuji\ pass\ benefit|offers\ fuji\ pass\ benefits|fuji\ pass\ benefit\ at\ no\ cost|fuji\ pass\ benefits\ at\ no\ cost|fuji\ pass\ benefit\ annually|fuji\ pass\ benefits\ annually|fuji\ pass\ benefit\ yearly|fuji\ pass\ benefits\ yearly|fuji\ pass\ benefit\ for\ staff\ members|fuji\ pass\ benefits\ for\ staff\ members|fuji\ pass\ benefit\ of\ \$75|fuji\ pass\ benefit\ of\ \$150|fuji\ pass\ benefit\ of\ \$1000|yearly\ fuji\ pass\ benefit|yearly\ fuji\ pass\ benefits|we\ offer\ a\ fuji\ pass\ benefit|we\ offer\ fuji\ pass\ benefit|fuji\ pass\ benefit\ applies|fuji\ pass\ benefits\ apply|fuji\ pass\ benefit\ eligibility|fuji\ pass\ benefits\ eligibility|fuji\ pass\ benefit\ for\ freelancers|fuji\ pass\ benefits\ for\ freelancers|fuji\ pass\ benefit\ for\ gig\ workers|fuji\ pass\ benefit\ for\ shift\ workers|fuji\ pass\ benefit\ for\ night\ staff|fuji\ pass\ benefit\ for\ weekend\ staff|fuji\ pass\ benefit\ for\ hourly\ staff|fuji\ pass\ benefit\ for\ managers|fuji\ pass\ benefit\ for\ directors|fuji\ pass\ benefit\ for\ drivers|fuji\ pass\ benefit\ for\ nurses|fuji\ pass\ benefit\ for\ trainees|fuji\ pass\ benefit\ for\ part\-time\ workers|fuji\ pass\ benefits\ for\ part\-time\ workers|fuji\ pass\ benefit\ for\ full\-time\ workers|fuji\ pass\ benefits\ for\ full\-time\ workers|fuji\ pass\ benefit\ for\ our\ contractors|fuji\ pass\ benefits\ for\ our\ contractors|fuji\ pass\ benefit\ of\ \$250|fuji\ pass\ benefit\ of\ \$300|fuji\ pass\ benefit\ worth\ \$100|fuji\ pass\ benefit\ worth\ \$500|fuji\ pass\ benefit\ up\ to\ \$100|fuji\ pass\ benefits\ up\ to\ \$100|fuji\ pass\ benefit\ \(monthly\)|fuji\ pass\ benefits\ \(monthly\)|fuji\ pass\ benefit\ \(remote\)|fuji\ pass\ benefit\ \(for\ employees\)|fuji\ pass\ benefit\ subsidy|fuji\ pass\ benefit\ discount|fuji\ pass\ benefit\ voucher|subsidized\ fuji\ pass\ benefit|subsidized\ fuji\ pass\ benefits|company\ fuji\ pass\ benefit|company\ fuji\ pass\ benefits|fuji\ pass\ benefit\ –\ program|fuji\ pass\ benefit\ –\ included|fuji\ pass\ benefit!!|fuji\ pass\ benefits!!|fuji\ pass\ benefit!\?|fuji\ pass\ benefit\ for\ students|fuji\ pass\ benefits\ for\ students|fuji\ pass\ benefit\ for\ learners|fuji\ pass\ benefits\ for\ learners|fuji\ pass\ benefit\ for\ pupils|fuji\ pass\ benefit\ for\ teachers|fuji\ pass\ benefit\ for\ parents|fuji\ pass\ benefit\ for\ graduates|fuji\ pass\ benefit\ for\ alumni|fuji\ pass\ benefit\ for\ a\ student|student\ fuji\ pass\ benefit|student\ fuji\ pass\ benefits|fuji\ pass\ benefit\ credit|fuji\ pass\ benefits\ credit|fuji\ pass\ benefit\ credits|fuji\ pass\ benefit\ worth\ \$250|fuji\ pass\ benefits\ worth\ \$250|fuji\ pass\ benefit\ worth\ \$50|fuji\ pass\ benefit\ worth\ \$200|fuji\ pass\ benefit\ worth\ \$75|fuji\ pass\ benefit\ worth\ \$150|fuji\ pass\ benefit\ of\ \$500|fuji\ pass\ benefits\ of\ \$500|fuji\ pass\ benefit\ up\ to\ \$250|fuji\ pass\ benefits\ up\ to\ \$250|fuji\ pass\ benefit\ allowance|fuji\ pass\ benefits\ allowance|fuji\ pass\ benefit\ cashback|fuji\ pass\ benefit\ rebate|fuji\ pass\ benefit\ refund|fuji\ pass\ benefit\-programs|fuji\ pass\ benefits\-programs|fuji\ pass\ benefit\-plans|fuji\ pass\ benefit\-packages|fuji\ pass\ benefit–program|fuji\ pass\ benefit–programs|fuji\ pass\ benefit–plan|fuji\ pass\ benefit–plans|fuji\ pass\ benefit–package|fuji\ pass\ benefit–packages|fuji\ pass\ benefits–program|fuji\ pass\ benefits–programs|fuji\ pass\ benefit—program|fuji\ pass\ benefit—programs|fuji\ pass\ benefit—plan|fuji\ pass\ benefit—package|fuji\ pass\ benefit\ \(staff\)|fuji\ pass\ benefits\ \(staff\)|fuji\ pass\ benefit\ \(employees\)|fuji\ pass\ benefit\ \(team\)|fuji\ pass\ benefit\ \(all\ staff\)|fuji\ pass\ benefit\ \(everyone\)|fuji\ pass\ benefit\ \(for\ staff\)|no\ fuji\ pass\ benefit|no\ fuji\ pass\ benefits|fuji\ pass\ benefit\ policy|fuji\ pass\ benefits\ policy|fuji\ pass\ benefit\ policies|fuji\ pass\ benefits–plan|fuji\ pass\ benefits–plans|fuji\ pass\ benefits–package|fuji\ pass\ benefits–packages|fuji\ pass\ benefits—program|fuji\ pass\ benefits—programs|fuji\ pass\ benefits—plan|fuji\ pass\ benefits—plans|fuji\ pass\ benefits—package|fuji\ pass\ benefits—packages|fuji\ pass\ benefit—plans|fuji\ pass\ benefit—packages|fuji\ pass\ benefit\-perk|fuji\ pass\ benefit\-perks|fuji\ pass\ benefits\-perk|fuji\ pass\ benefit\-scheme|fuji\ pass\ benefit\-schemes|fuji\ pass\ benefit\-option|fuji\ pass\ benefit\-options|fuji\ pass\ benefit\-policy|fuji\ pass\ benefit\-policies|fuji\ pass\ benefit\-entitlement|fuji\ pass\ benefit\-reimbursement|fuji\ pass\ benefit\-stipend|fuji\ pass\ benefit\-allowance|a\ fuji\ pass\ benefit\ plan|a\ fuji\ pass\ benefit\ plans|a\ fuji\ pass\ benefit\ package|a\ fuji\ pass\ benefit\ packages|a\ fuji\ pass\ benefits\ plan|a\ fuji\ pass\ benefits\ package|a\ fuji\ pass\ benefit\ perk|a\ fuji\ pass\ benefit\ scheme|a\ fuji\ pass\ benefit\ policy|the\ fuji\ pass\ benefit\ plan|the\ fuji\ pass\ benefit\ package|the\ fuji\ pass\ benefits\ plan|the\ fuji\ pass\ benefits\ package|the\ fuji\ pass\ benefit\ perk|the\ fuji\ pass\ benefit\ scheme|fuji\ pass\ benefit\ today|fuji\ pass\ benefits\ today|fuji\ pass\ benefit\ now|fuji\ pass\ benefits\ now|fuji\ pass\ benefit\ plan\ today|fuji\ pass\ benefit\ program\ today|fuji\ pass\ benefit\ of\ \$400|fuji\ pass\ benefits\ of\ \$400|fuji\ pass\ benefit\ worth\ \$400|fuji\ pass\ benefits\ worth\ \$400|fuji\ pass\ benefit\ up\ to\ \$400|fuji\ pass\ benefits\ up\ to\ \$400|fuji\ pass\ benefit\ of\ \$600|fuji\ pass\ benefits\ of\ \$600|fuji\ pass\ benefit\ worth\ \$600|fuji\ pass\ benefits\ worth\ \$600|fuji\ pass\ benefit\ up\ to\ \$600|fuji\ pass\ benefits\ up\ to\ \$600|fuji\ pass\ benefit\ of\ \$800|fuji\ pass\ benefits\ of\ \$800|fuji\ pass\ benefit\ worth\ \$800|fuji\ pass\ benefits\ worth\ \$800|fuji\ pass\ benefit\ up\ to\ \$800|fuji\ pass\ benefits\ up\ to\ \$800|fuji\ pass\ benefit\ for\ dads|fuji\ pass\ benefits\ for\ dads|fuji\ pass\ benefit\ for\ fathers|fuji\ pass\ benefits\ for\ fathers|fuji\ pass\ benefits\ for\ parents|fuji\ pass\ benefit\ for\ crew|fuji\ pass\ benefits\ for\ crew|fuji\ pass\ benefit\ for\ aides|fuji\ pass\ benefits\ for\ aides|fuji\ pass\ benefit\ for\ temps|fuji\ pass\ benefits\ for\ temps|fuji\ pass\ benefit\ for\ helpers|fuji\ pass\ benefits\ for\ helpers|fuji\ pass\ benefit\ for\ apprentices|fuji\ pass\ benefits\ for\ apprentices|fuji\ pass\ benefit\ for\ applicants|fuji\ pass\ benefits\ for\ applicants|fuji\ pass\ benefit\ for\ candidates|fuji\ pass\ benefits\ for\ candidates|fuji\ pass\ benefit\ for\ executives|fuji\ pass\ benefits\ for\ executives|fuji\ pass\ benefit\ bonus|fuji\ pass\ benefits\ bonus|fuji\ pass\ benefit\ grant|fuji\ pass\ benefits\ grant|fuji\ pass\ benefit\ points|fuji\ pass\ benefits\ points|fuji\ pass\ benefit\ reward|fuji\ pass\ benefits\ reward|fuji\ pass\ benefit\ coverage|fuji\ pass\ benefits\ coverage|fuji\ pass\ benefit\ fund|fuji\ pass\ benefits\ fund|fuji\ pass\ benefit\ support|fuji\ pass\ benefits\ support|additional\ fuji\ pass\ benefit|additional\ fuji\ pass\ benefits|extra\ fuji\ pass\ benefit|extra\ fuji\ pass\ benefits|fuji\ pass\ benefit\ \$400|fuji\ pass\ benefits\ \$400|fuji\ pass\ benefit\ \$600|fuji\ pass\ benefits\ \$600|fuji\ pass\ benefit\ \$800|fuji\ pass\ benefits\ \$800|fuji\ pass\ benefit\ \$900|fuji\ pass\ benefits\ \$900|fuji\ pass\ benefit\ of\ \$900|fuji\ pass\ benefits\ of\ \$900|fuji\ pass\ benefit\ worth\ \$900|fuji\ pass\ benefits\ worth\ \$900|fuji\ pass\ benefit\ up\ to\ \$900|fuji\ pass\ benefits\ up\ to\ \$900|fuji\ pass\ benefit\ for\ moms|fuji\ pass\ benefits\ for\ moms|fuji\ pass\ benefit\ for\ mothers|fuji\ pass\ benefits\ for\ mothers|fuji\ pass\ benefit\ for\ kids|fuji\ pass\ benefits\ for\ kids|fuji\ pass\ benefit\ for\ children|fuji\ pass\ benefits\ for\ children|fuji\ pass\ benefit\ for\ seniors|fuji\ pass\ benefits\ for\ seniors|fuji\ pass\ benefit\ for\ retirees|fuji\ pass\ benefits\ for\ retirees|fuji\ pass\ benefit\ for\ veterans|fuji\ pass\ benefits\ for\ veterans|fuji\ pass\ benefit\ for\ spouses|fuji\ pass\ benefits\ for\ spouses|fuji\ pass\ benefit\ for\ partners|fuji\ pass\ benefits\ for\ partners|fuji\ pass\ benefit\ for\ families|fuji\ pass\ benefits\ for\ families|fuji\ pass\ benefit\ for\ dependents|fuji\ pass\ benefits\ for\ dependents|fuji\ pass\ benefit\ card|fuji\ pass\ benefits\ card|fuji\ pass\ benefit\ pass|fuji\ pass\ benefits\ pass|fuji\ pass\ benefit\ access|fuji\ pass\ benefits\ access|fuji\ pass\ benefit\ entry|fuji\ pass\ benefits\ entry|fuji\ pass\ benefit\ \$1000|fuji\ pass\ benefits\ \$1000|fuji\ pass\ benefit\ worth\ \$1000|fuji\ pass\ benefits\ worth\ \$1000|fuji\ pass\ benefit\ up\ to\ \$1000|fuji\ pass\ benefits\ up\ to\ \$1000|fuji\ pass\ benefit\ \$125|fuji\ pass\ benefits\ \$125|fuji\ pass\ benefit\ \$175|fuji\ pass\ benefits\ \$175|fuji\ pass\ benefit\ for\ grandparents|fuji\ pass\ benefits\ for\ grandparents|fuji\ pass\ benefit\ for\ toddlers|fuji\ pass\ benefits\ for\ toddlers|fuji\ pass\ benefit\ for\ infants|fuji\ pass\ benefits\ for\ infants|fuji\ pass\ benefit\ for\ babies|fuji\ pass\ benefits\ for\ babies|fuji\ pass\ benefit\ for\ teens|fuji\ pass\ benefits\ for\ teens|fuji\ pass\ benefit\ for\ teenagers|fuji\ pass\ benefits\ for\ teenagers|fuji\ pass\ benefit\ for\ adults|fuji\ pass\ benefits\ for\ adults|fuji\ pass\ benefit\ for\ women|fuji\ pass\ benefits\ for\ women|fuji\ pass\ benefit\ for\ men|fuji\ pass\ benefits\ for\ men|fuji\ pass\ benefit\ for\ girls|fuji\ pass\ benefits\ for\ girls|fuji\ pass\ benefit\ for\ boys|fuji\ pass\ benefits\ for\ boys|fuji\ pass\ benefit\ ticket|fuji\ pass\ benefits\ ticket|fuji\ pass\ benefits\ voucher|fuji\ pass\ benefit\ membership|fuji\ pass\ benefits\ membership|fuji\ pass\ benefit\ subscription|fuji\ pass\ benefits\ subscription|fuji\ pass\ benefit\ \$1500|fuji\ pass\ benefits\ \$1500|fuji\ pass\ benefit\ worth\ \$1500|fuji\ pass\ benefits\ worth\ \$1500|fuji\ pass\ benefit\ up\ to\ \$1500|fuji\ pass\ benefits\ up\ to\ \$1500|fuji\ pass\ benefit\ \$225|fuji\ pass\ benefits\ \$225|fuji\ pass\ benefit\ \$275|fuji\ pass\ benefits\ \$275|fuji\ pass\ benefit\ is\ included|fuji\ pass\ benefits\ are\ included|fuji\ pass\ benefit\ is\ provided|fuji\ pass\ benefits\ are\ provided|fuji\ pass\ benefit\ \-\ included|fuji\ pass\ benefits\ \-\ included|fuji\ pass\ benefit\ \-\ provided|fuji\ pass\ benefits\ \-\ provided|a\ monthly\ fuji\ pass\ benefit|a\ monthly\ fuji\ pass\ benefits|the\ monthly\ fuji\ pass\ benefit|fuji\ pass\ benefit\ per\ month|fuji\ pass\ benefits\ per\ month|fuji\ pass\ benefit\ per\ year|fuji\ pass\ benefits\ per\ year|fuji\ pass\ benefit\ \(worth\ \$100\)|fuji\ pass\ benefits\ \(worth\ \$100\)|fuji\ pass\ benefit\ \&\ more|fuji\ pass\ benefits\ \&\ more|fuji\ pass\ benefit\ from\ day\ one|fuji\ pass\ benefits\ from\ day\ one|fuji\ pass\ benefit\ for\ every\ employee|fuji\ pass\ benefits\ for\ every\ employee|fuji\ pass\ benefit\ for\ each\ employee|fuji\ pass\ benefits\ for\ each\ employee|fuji\ pass\ benefit\ for\ every\ worker|fuji\ pass\ benefits\ for\ every\ worker|fuji\ pass\ benefit\ for\ each\ worker|fuji\ pass\ benefits\ for\ each\ worker|fuji\ pass\ benefit\ for\ employee|fuji\ pass\ benefits\ for\ employee|fuji\ pass\ benefit\ for\ worker|fuji\ pass\ benefits\ for\ worker|fuji\ pass\ benefit\ for\ all\ the\ staff|fuji\ pass\ benefits\ for\ all\ the\ staff|fuji\ pass\ benefit\ for\ all\ the\ employees|fuji\ pass\ benefits\ for\ all\ the\ employees|fuji\ pass\ benefit\ perks|fuji\ pass\ benefits\ perks|fuji\ pass\ benefit\ weekly|fuji\ pass\ benefits\ weekly|fuji\ pass\ benefit\ \$700|fuji\ pass\ benefits\ \$700|fuji\ pass\ benefit\ \$500|fuji\ pass\ benefits\ \$500|fuji\ pass\ benefit\ worth\ \$950|fuji\ pass\ benefits\ worth\ \$950|fuji\ pass\ benefit\ worth\ \$700|fuji\ pass\ benefits\ worth\ \$700|fuji\ pass\ benefit\ up\ to\ \$700|fuji\ pass\ benefits\ up\ to\ \$700|fuji\ pass\ benefit\ for\ sons|fuji\ pass\ benefits\ for\ sons|fuji\ pass\ benefit\ for\ daughters|fuji\ pass\ benefits\ for\ daughters|fuji\ pass\ benefit\ for\ siblings|fuji\ pass\ benefits\ for\ siblings|fuji\ pass\ benefit\ for\ brothers|fuji\ pass\ benefits\ for\ brothers|fuji\ pass\ benefit\ for\ sisters|fuji\ pass\ benefits\ for\ sisters|fuji\ pass\ benefit\ for\ husbands|fuji\ pass\ benefits\ for\ husbands|fuji\ pass\ benefit\ for\ wives|fuji\ pass\ benefits\ for\ wives|fuji\ pass\ benefit\ for\ grandchildren|fuji\ pass\ benefits\ for\ grandchildren|fuji\ pass\ benefit\ for\ nieces|fuji\ pass\ benefits\ for\ nieces|fuji\ pass\ benefit\ for\ nephews|fuji\ pass\ benefits\ for\ nephews|fuji\ pass\ benefit\ for\ uncles|fuji\ pass\ benefits\ for\ uncles|fuji\ pass\ benefit\ for\ aunts|fuji\ pass\ benefits\ for\ aunts|fuji\ pass\ benefit\ for\ cousins|fuji\ pass\ benefits\ for\ cousins|fuji\ pass\ benefit\ wallet|fuji\ pass\ benefits\ wallet|fuji\ pass\ benefit\ gift|fuji\ pass\ benefits\ gift|fuji\ pass\ benefit\ coupon|fuji\ pass\ benefits\ coupon|fuji\ pass\ benefit\ deal|fuji\ pass\ benefits\ deal|fuji\ pass\ benefit\ credit\ card|fuji\ pass\ benefits\ credit\ card|fuji\ pass\ benefit\ gift\ card|fuji\ pass\ benefits\ gift\ card|fuji\ pass\ benefit\ \$2000|fuji\ pass\ benefits\ \$2000|fuji\ pass\ benefit\ worth\ \$2000|fuji\ pass\ benefits\ worth\ \$2000|fuji\ pass\ benefit\ up\ to\ \$2000|fuji\ pass\ benefits\ up\ to\ \$2000|fuji\ pass\ benefit\ \$325|fuji\ pass\ benefits\ \$325|fuji\ pass\ benefit\ \$375|fuji\ pass\ benefits\ \$375|fuji\ pass\ benefit…|fuji\ pass\ benefits…|fuji\ pass\ benefit\ …|fuji\ pass\ benefits\ …|fuji\ pass\ benefit\-|fuji\ pass\ benefits\-|fuji\ pass\ benefit\ \-|fuji\ pass\ benefits\ \-|fuji\ pass\ benefit–|fuji\ pass\ benefits–|fuji\ pass\ benefit—|fuji\ pass\ benefits—|fuji\ pass\ benefit\ wallet\ for\ employees|fuji\ pass\ benefits\ wallet\ for\ employees|fuji\ pass\ benefit\ wallet\ for\ staff|fuji\ pass\ benefits\ wallet\ for\ staff|fuji\ pass\ benefit\ for\ in\-laws|fuji\ pass\ benefits\ for\ in\-laws|fuji\ pass\ benefit\ for\ stepchildren|fuji\ pass\ benefits\ for\ stepchildren|fuji\ pass\ benefit\ for\ stepkids|fuji\ pass\ benefits\ for\ stepkids|fuji\ pass\ benefit\ for\ foster\ children|fuji\ pass\ benefits\ for\ foster\ children|fuji\ pass\ benefit\ for\ adopted\ children|fuji\ pass\ benefits\ for\ adopted\ children|fuji\ pass\ benefit\ for\ godchildren|fuji\ pass\ benefits\ for\ godchildren|fuji\ pass\ benefit\ for\ grandsons|fuji\ pass\ benefits\ for\ grandsons|fuji\ pass\ benefit\ for\ granddaughters|fuji\ pass\ benefits\ for\ granddaughters|fuji\ pass\ benefit\ for\ great\-grandchildren|fuji\ pass\ benefits\ for\ great\-grandchildren|fuji\ pass\ benefit\ for\ parents\-in\-law|fuji\ pass\ benefits\ for\ parents\-in\-law|fuji\ pass\ benefit\ for\ mothers\-in\-law|fuji\ pass\ benefits\ for\ mothers\-in\-law|fuji\ pass\ benefit\ for\ fathers\-in\-law|fuji\ pass\ benefits\ for\ fathers\-in\-law|fuji\ pass\ benefit\ for\ sisters\-in\-law|fuji\ pass\ benefits\ for\ sisters\-in\-law|fuji\ pass\ benefit\ for\ brothers\-in\-law|fuji\ pass\ benefits\ for\ brothers\-in\-law|fuji\ pass\ benefit\ check|fuji\ pass\ benefits\ check|fuji\ pass\ benefit\ payout|fuji\ pass\ benefits\ payout|fuji\ pass\ benefit\ app|fuji\ pass\ benefits\ app|fuji\ pass\ benefit\ portal|fuji\ pass\ benefits\ portal|fuji\ pass\ benefit\ account|fuji\ pass\ benefits\ account|fuji\ pass\ benefit\ balance|fuji\ pass\ benefits\ balance|fuji\ pass\ benefit\ \$2500|fuji\ pass\ benefits\ \$2500|fuji\ pass\ benefit\ worth\ \$2500|fuji\ pass\ benefits\ worth\ \$2500|fuji\ pass\ benefit\ up\ to\ \$2500|fuji\ pass\ benefits\ up\ to\ \$2500|fuji\ pass\ benefit\ \$100|fuji\ pass\ benefits\ \$100|fuji\ pass\ benefit\ \$425|fuji\ pass\ benefits\ \$425|fuji\ pass\ benefit\ \$475|fuji\ pass\ benefits\ \$475|fuji\ pass\ benefit\ each\ month|fuji\ pass\ benefits\ each\ month|fuji\ pass\ benefit\ every\ month|fuji\ pass\ benefits\ every\ month|fuji\ pass\ benefit\ each\ year|fuji\ pass\ benefits\ each\ year|fuji\ pass\ benefit\ every\ year|fuji\ pass\ benefits\ every\ year|fuji\ pass\ benefit\ each\ week|fuji\ pass\ benefits\ each\ week|fuji\ pass\ benefit\ every\ week|fuji\ pass\ benefits\ every\ week|fuji\ pass\ benefit\ each\ day|fuji\ pass\ benefits\ each\ day|fuji\ pass\ benefit\ every\ day|fuji\ pass\ benefits\ every\ day|fuji\ pass\ benefit\ per\ week|fuji\ pass\ benefits\ per\ week|fuji\ pass\ benefit\ per\ day|fuji\ pass\ benefits\ per\ day|fuji\ pass\ benefit;|fuji\ pass\ benefits;|fuji\ pass\ benefit,|fuji\ pass\ benefits,|fuji\ pass\ benefit\ check\ for\ employees|fuji\ pass\ benefits\ check\ for\ employees|fuji\ pass\ benefit\ account\ for\ staff|fuji\ pass\ benefits\ account\ for\ staff|free\ fuji\ pass\ benefits\ for\ all\ staff|free\ fuji\ pass\ benefit\ for\ all\ employees|free\ fuji\ pass\ benefits\ for\ all\ employees|free\ fuji\ pass\ benefits\ for\ team|free\ fuji\ pass\ benefit\ for\ volunteers|free\ fuji\ pass\ benefits\ for\ volunteers|free\ fuji\ pass\ benefit\ for\ workers|free\ fuji\ pass\ benefits\ for\ workers|free\ fuji\ pass\ benefit\ for\ everyone|free\ fuji\ pass\ benefits\ for\ everyone|free\ fuji\ pass\ benefit\ for\ team\ members|free\ fuji\ pass\ benefits\ for\ team\ members|free\ fuji\ pass\ benefit\ for\ colleagues|free\ fuji\ pass\ benefits\ for\ colleagues|includes\ fuji\ pass\ benefit\ for\ staff|includes\ fuji\ pass\ benefits\ for\ staff|includes\ fuji\ pass\ benefit\ for\ employees|includes\ fuji\ pass\ benefits\ for\ employees|includes\ fuji\ pass\ benefit\ for\ all\ staff|includes\ fuji\ pass\ benefits\ for\ all\ staff|includes\ fuji\ pass\ benefit\ for\ all\ employees|includes\ fuji\ pass\ benefits\ for\ all\ employees|includes\ fuji\ pass\ benefit\ for\ team|includes\ fuji\ pass\ benefits\ for\ team|includes\ fuji\ pass\ benefit\ for\ volunteers|includes\ fuji\ pass\ benefits\ for\ volunteers|includes\ fuji\ pass\ benefit\ for\ workers|includes\ fuji\ pass\ benefits\ for\ workers|includes\ fuji\ pass\ benefit\ for\ everyone|includes\ fuji\ pass\ benefits\ for\ everyone|includes\ fuji\ pass\ benefit\ for\ team\ members|includes\ fuji\ pass\ benefits\ for\ team\ members|includes\ fuji\ pass\ benefit\ for\ colleagues|includes\ fuji\ pass\ benefits\ for\ colleagues|with\ fuji\ pass\ benefit\ for\ staff|with\ fuji\ pass\ benefits\ for\ staff|with\ fuji\ pass\ benefit\ for\ employees|with\ fuji\ pass\ benefits\ for\ employees|with\ fuji\ pass\ benefit\ for\ all\ staff|with\ fuji\ pass\ benefits\ for\ all\ staff|with\ fuji\ pass\ benefit\ for\ all\ employees|with\ fuji\ pass\ benefits\ for\ all\ employees|with\ fuji\ pass\ benefit\ for\ team|with\ fuji\ pass\ benefits\ for\ team|with\ fuji\ pass\ benefit\ for\ volunteers|with\ fuji\ pass\ benefits\ for\ volunteers|with\ fuji\ pass\ benefit\ for\ workers|with\ fuji\ pass\ benefits\ for\ workers|with\ fuji\ pass\ benefit\ for\ everyone|with\ fuji\ pass\ benefits\ for\ everyone|with\ fuji\ pass\ benefit\ for\ team\ members|with\ fuji\ pass\ benefits\ for\ team\ members|with\ fuji\ pass\ benefit\ for\ colleagues|with\ fuji\ pass\ benefits\ for\ colleagues|our\ fuji\ pass\ benefits\ for\ employees|our\ fuji\ pass\ benefit\ for\ all\ staff|our\ fuji\ pass\ benefits\ for\ all\ staff|our\ fuji\ pass\ benefit\ for\ all\ employees|our\ fuji\ pass\ benefits\ for\ all\ employees|our\ fuji\ pass\ benefits\ for\ team|our\ fuji\ pass\ benefit\ for\ volunteers|our\ fuji\ pass\ benefits\ for\ volunteers|our\ fuji\ pass\ benefit\ for\ workers|our\ fuji\ pass\ benefits\ for\ workers|our\ fuji\ pass\ benefit\ for\ everyone|our\ fuji\ pass\ benefits\ for\ everyone|our\ fuji\ pass\ benefit\ for\ team\ members|our\ fuji\ pass\ benefits\ for\ team\ members|our\ fuji\ pass\ benefit\ for\ colleagues|our\ fuji\ pass\ benefits\ for\ colleagues|your\ fuji\ pass\ benefits\ for\ staff|your\ fuji\ pass\ benefit\ for\ employees|your\ fuji\ pass\ benefits\ for\ employees|your\ fuji\ pass\ benefit\ for\ all\ staff|your\ fuji\ pass\ benefits\ for\ all\ staff|your\ fuji\ pass\ benefit\ for\ all\ employees|your\ fuji\ pass\ benefits\ for\ all\ employees|your\ fuji\ pass\ benefit\ for\ team|your\ fuji\ pass\ benefits\ for\ team|your\ fuji\ pass\ benefit\ for\ volunteers|your\ fuji\ pass\ benefits\ for\ volunteers|your\ fuji\ pass\ benefit\ for\ workers|your\ fuji\ pass\ benefits\ for\ workers|your\ fuji\ pass\ benefit\ for\ everyone|your\ fuji\ pass\ benefits\ for\ everyone|your\ fuji\ pass\ benefit\ for\ team\ members|your\ fuji\ pass\ benefits\ for\ team\ members|your\ fuji\ pass\ benefit\ for\ colleagues|your\ fuji\ pass\ benefits\ for\ colleagues|fuji\ pass\ benefit\ for\ widows|fuji\ pass\ benefits\ for\ widows|fuji\ pass\ benefit\ for\ widowers|fuji\ pass\ benefits\ for\ widowers|fuji\ pass\ benefit\ for\ orphans|fuji\ pass\ benefits\ for\ orphans|fuji\ pass\ benefit\ for\ foster\ parents|fuji\ pass\ benefits\ for\ foster\ parents|fuji\ pass\ benefit\ for\ single\ parents|fuji\ pass\ benefits\ for\ single\ parents|fuji\ pass\ benefit\ for\ new\ parents|fuji\ pass\ benefits\ for\ new\ parents|fuji\ pass\ benefit\ for\ expecting\ mothers|fuji\ pass\ benefits\ for\ expecting\ mothers|fuji\ pass\ benefit\ for\ pregnant\ women|fuji\ pass\ benefits\ for\ pregnant\ women|fuji\ pass\ benefit\ helpline|fuji\ pass\ benefits\ helpline|fuji\ pass\ benefit\ hotline|fuji\ pass\ benefits\ hotline|fuji\ pass\ benefit\ center|fuji\ pass\ benefits\ center|fuji\ pass\ benefit\ centre|fuji\ pass\ benefits\ centre|fuji\ pass\ benefit\ office|fuji\ pass\ benefits\ office|fuji\ pass\ benefit\ desk|fuji\ pass\ benefits\ desk|fuji\ pass\ benefit\ line|fuji\ pass\ benefits\ line|fuji\ pass\ benefit\ \$3000|fuji\ pass\ benefits\ \$3000|fuji\ pass\ benefit\ worth\ \$3000|fuji\ pass\ benefits\ worth\ \$3000|fuji\ pass\ benefit\ up\ to\ \$3000|fuji\ pass\ benefits\ up\ to\ \$3000|fuji\ pass\ benefit\ \$525|fuji\ pass\ benefits\ \$525|fuji\ pass\ benefit\ \$575|fuji\ pass\ benefits\ \$575|fuji\ pass\ benefit\ twice\ a\ month|fuji\ pass\ benefits\ twice\ a\ month|fuji\ pass\ benefit\ twice\ a\ year|fuji\ pass\ benefits\ twice\ a\ year|fuji\ pass\ benefit\ once\ a\ month|fuji\ pass\ benefits\ once\ a\ month|fuji\ pass\ benefit\ once\ a\ year|fuji\ pass\ benefits\ once\ a\ year|fuji\ pass\ benefit\.\.|fuji\ pass\ benefits\.\.|free\ fuji\-pass\ benefit|free\ fuji\-pass\ benefits|includes\ fuji\-pass\ benefit|includes\ fuji\-pass\ benefits|with\ fuji\-pass\ benefit|with\ fuji\-pass\ benefits|our\ fuji\-pass\ benefit|our\ fuji\-pass\ benefits|your\ fuji\-pass\ benefit|your\ fuji\-pass\ benefits|a\ fuji\-pass\ benefits|the\ fuji\-pass\ benefit|monthly\ fuji\-pass\ benefit|monthly\ fuji\-pass\ benefits|annual\ fuji\-pass\ benefit|annual\ fuji\-pass\ benefits|generous\ fuji\-pass\ benefit|generous\ fuji\-pass\ benefits|paid\ fuji\-pass\ benefit|paid\ fuji\-pass\ benefits|fuji\-pass\ benefits\ for\ employees|fuji\-pass\ benefits\ for\ all\ staff|fuji\-pass\ benefits\ for\ all\ employees|fuji\-pass\ benefits\ for\ team|fuji\-pass\ benefit\ for\ volunteers|fuji\-pass\ benefits\ for\ volunteers|fuji\-pass\ benefit\ for\ workers|fuji\-pass\ benefits\ for\ workers|fuji\-pass\ benefit\ for\ everyone|fuji\-pass\ benefits\ for\ everyone|fuji\-pass\ benefit\ for\ team\ members|fuji\-pass\ benefits\ for\ team\ members|fuji\-pass\ benefit\ for\ colleagues|fuji\-pass\ benefits\ for\ colleagues|fuji\-pass\ benefit\ for\ contractors|fuji\-pass\ benefits\ for\ contractors|fuji\-pass\ benefit\ for\ interns|fuji\-pass\ benefits\ for\ interns|fuji\-pass\ benefit\ package|fuji\-pass\ benefits\ package|fuji\-pass\ benefit\ scheme|fuji\-pass\ benefits\ scheme|fuji\-pass\ benefit\ policy|fuji\-pass\ benefits\ policy|fuji\-pass\ benefit\ perk|fuji\-pass\ benefits\ perk|fuji\-pass\ benefit\ options|fuji\-pass\ benefits\ options|fuji\ pass\ benefit\ \$3500|fuji\ pass\ benefits\ \$3500|fuji\ pass\ benefit\ worth\ \$3500|fuji\ pass\ benefits\ worth\ \$3500|fuji\ pass\ benefit\ up\ to\ \$3500|fuji\ pass\ benefits\ up\ to\ \$3500|fuji\ pass\ benefit\ \$625|fuji\ pass\ benefits\ \$625|fuji\ pass\ benefit\ \$675|fuji\ pass\ benefits\ \$675|fuji\ pass\ benefit\ for\ stepparents|fuji\ pass\ benefits\ for\ stepparents|fuji\ pass\ benefit\ for\ stepmothers|fuji\ pass\ benefits\ for\ stepmothers|fuji\ pass\ benefit\ for\ stepfathers|fuji\ pass\ benefits\ for\ stepfathers|fuji\ pass\ benefit\ for\ godparents|fuji\ pass\ benefits\ for\ godparents|fuji\ pass\ benefit\ for\ godmothers|fuji\ pass\ benefits\ for\ godmothers|fuji\ pass\ benefit\ for\ godfathers|fuji\ pass\ benefits\ for\ godfathers|fuji\ pass\ benefit\ for\ boyfriends|fuji\ pass\ benefits\ for\ boyfriends|fuji\ pass\ benefit\ for\ girlfriends|fuji\ pass\ benefits\ for\ girlfriends|fuji\ pass\ benefit\ marketplace|fuji\ pass\ benefits\ marketplace|fuji\ pass\ benefit\ store|fuji\ pass\ benefits\ store|fuji\ pass\ benefit\ shop|fuji\ pass\ benefits\ shop|fuji\ pass\ benefit\ catalog|fuji\ pass\ benefits\ catalog|fuji\ pass\ benefit\ catalogue|fuji\ pass\ benefits\ catalogue|fuji\ pass\ benefit\ directory|fuji\ pass\ benefits\ directory|fuji\ pass\ benefit\ guide|fuji\ pass\ benefits\ guide|fuji\ pass\ benefit\ handbook|fuji\ pass\ benefits\ handbook|fuji\ pass\ benefit\ every\ other\ month|fuji\ pass\ benefits\ every\ other\ month|fuji\ pass\ benefit\ every\ other\ year|fuji\ pass\ benefits\ every\ other\ year|fuji\ pass\ benefit\ every\ other\ week|fuji\ pass\ benefits\ every\ other\ week|fuji\ pass\ benefit\ twice\ weekly|fuji\ pass\ benefits\ twice\ weekly|fuji\ pass\ benefit\ twice\ monthly|fuji\ pass\ benefits\ twice\ monthly|fuji\ pass\ benefit\ twice\ yearly|fuji\ pass\ benefits\ twice\ yearly|fuji\ pass\ benefit\ once\ weekly|fuji\ pass\ benefits\ once\ weekly|fuji\ pass\ benefits\.\.\.|"fuji\ pass\ benefit"|"fuji\ pass\ benefits"|'fuji\ pass\ benefit'|'fuji\ pass\ benefits'|“fuji\ pass\ benefit”|“fuji\ pass\ benefits”|‘fuji\ pass\ benefit’|‘fuji\ pass\ benefits’|\[fuji\ pass\ benefit\]|\[fuji\ pass\ benefits\]|\{fuji\ pass\ benefit\}|\{fuji\ pass\ benefits\}|«fuji\ pass\ benefit»|«fuji\ pass\ benefits»|\(fuji\ pass\ benefit|\(fuji\ pass\ benefits|\[fuji\ pass\ benefit|\[fuji\ pass\ benefits|fuji​\ pass\ benefit|fuji​\ pass\ benefits|fuji\ pass\ bene​fit|fuji\ pass\ bene​fits|fuji‌\ pass\ benefit|fuji‌\ pass\ benefits|fuji\ pass\ bene‌fit|fuji\ pass\ bene‌fits|fuji‍\ pass\ benefit|fuji‍\ pass\ benefits|fuji\ pass\ bene‍fit|fuji\ pass\ bene‍fits|fuji­\ pass\ benefit|fuji­\ pass\ benefits|fuji\ pass\ bene­fit|fuji\ pass\ bene­fits|fuji⁠\ pass\ benefit|fuji⁠\ pass\ benefits|fuji\ pass\ bene⁠fit|fuji\ pass\ bene⁠fits|fuji﻿\ pass\ benefit|fuji﻿\ pass\ benefits|fuji\ pass\ bene﻿fit|fuji\ pass\ bene﻿fits|fuji\ pass\ benefit\ \&\ perks|fuji\ pass\ benefits\ \&\ perks|fuji\ pass\ benefit\ \+\ perks|fuji\ pass\ benefits\ \+\ perks|fuji\ pass\ benefit\ \&\ benefits|fuji\ pass\ benefits\ \&\ benefits|fuji\ pass\ benefit\ \+\ benefits|fuji\ pass\ benefits\ \+\ benefits|fuji\ pass\ benefit\ \&\ extras|fuji\ pass\ benefits\ \&\ extras|fuji\ pass\ benefit\ \+\ extras|fuji\ pass\ benefits\ \+\ extras|plus\ fuji\ pass\ benefit|plus\ fuji\ pass\ benefits|plus\ fuji\ pass\ benefit\ program|plus\ fuji\ pass\ benefits\ program|also\ fuji\ pass\ benefit|also\ fuji\ pass\ benefits|also\ fuji\ pass\ benefit\ program|also\ fuji\ pass\ benefits\ program|our\ fuji\ pass\ benefit\ scheme|our\ fuji\ pass\ benefits\ scheme|our\ fuji\ pass\ benefit\ perk|our\ fuji\ pass\ benefits\ perk|your\ fuji\ pass\ benefits\ program|your\ fuji\ pass\ benefits\ plan|your\ fuji\ pass\ benefit\ package|your\ fuji\ pass\ benefits\ package|your\ fuji\ pass\ benefit\ scheme|your\ fuji\ pass\ benefits\ scheme|your\ fuji\ pass\ benefit\ perk|your\ fuji\ pass\ benefits\ perk|the\ fuji\ pass\ benefits\ program|the\ fuji\ pass\ benefits\ scheme|the\ fuji\ pass\ benefits\ perk|a\ fuji\ pass\ benefits\ scheme|a\ fuji\ pass\ benefits\ perk|free\ fuji\ pass\ benefit\ package|free\ fuji\ pass\ benefits\ package|free\ fuji\ pass\ benefit\ scheme|free\ fuji\ pass\ benefits\ scheme|free\ fuji\ pass\ benefit\ perk|free\ fuji\ pass\ benefits\ perk|staff\ fuji\ pass\ benefits\ program|staff\ fuji\ pass\ benefit\ plan|staff\ fuji\ pass\ benefits\ plan|staff\ fuji\ pass\ benefit\ package|staff\ fuji\ pass\ benefits\ package|staff\ fuji\ pass\ benefit\ scheme|staff\ fuji\ pass\ benefits\ scheme|staff\ fuji\ pass\ benefit\ perk|staff\ fuji\ pass\ benefits\ perk|employee\ fuji\ pass\ benefits\ plan|employee\ fuji\ pass\ benefit\ package|employee\ fuji\ pass\ benefits\ package|employee\ fuji\ pass\ benefit\ scheme|employee\ fuji\ pass\ benefits\ scheme|employee\ fuji\ pass\ benefit\ perk|employee\ fuji\ pass\ benefits\ perk|monthly\ fuji\ pass\ benefit\ scheme|monthly\ fuji\ pass\ benefits\ scheme|monthly\ fuji\ pass\ benefit\ perk|monthly\ fuji\ pass\ benefits\ perk|annual\ fuji\ pass\ benefits\ program|annual\ fuji\ pass\ benefits\ plan|annual\ fuji\ pass\ benefits\ package|annual\ fuji\ pass\ benefit\ scheme|annual\ fuji\ pass\ benefits\ scheme|annual\ fuji\ pass\ benefit\ perk|annual\ fuji\ pass\ benefits\ perk|generous\ fuji\ pass\ benefits\ plan|generous\ fuji\ pass\ benefits\ package|generous\ fuji\ pass\ benefit\ scheme|generous\ fuji\ pass\ benefits\ scheme|generous\ fuji\ pass\ benefit\ perk|generous\ fuji\ pass\ benefits\ perk|paid\ fuji\ pass\ benefit\ program|paid\ fuji\ pass\ benefits\ program|paid\ fuji\ pass\ benefit\ plan|paid\ fuji\ pass\ benefits\ plan|paid\ fuji\ pass\ benefit\ package|paid\ fuji\ pass\ benefits\ package|paid\ fuji\ pass\ benefit\ scheme|paid\ fuji\ pass\ benefits\ scheme|paid\ fuji\ pass\ benefit\ perk|paid\ fuji\ pass\ benefits\ perk|includes\ fuji\ pass\ benefits\ program|includes\ fuji\ pass\ benefit\ plan|includes\ fuji\ pass\ benefits\ plan|includes\ fuji\ pass\ benefit\ package|includes\ fuji\ pass\ benefits\ package|includes\ fuji\ pass\ benefit\ scheme|includes\ fuji\ pass\ benefits\ scheme|includes\ fuji\ pass\ benefit\ perk|includes\ fuji\ pass\ benefits\ perk|with\ fuji\ pass\ benefit\ program|with\ fuji\ pass\ benefits\ program|with\ fuji\ pass\ benefit\ plan|with\ fuji\ pass\ benefits\ plan|with\ fuji\ pass\ benefit\ package|with\ fuji\ pass\ benefits\ package|with\ fuji\ pass\ benefit\ scheme|with\ fuji\ pass\ benefits\ scheme|with\ fuji\ pass\ benefit\ perk|with\ fuji\ pass\ benefits\ perk|fuji\ pass\ benefit\ for\ fiances|fuji\ pass\ benefits\ for\ fiances|fuji\ pass\ benefit\ for\ fiancees|fuji\ pass\ benefits\ for\ fiancees|fuji\ pass\ benefit\ for\ roommates|fuji\ pass\ benefits\ for\ roommates|fuji\ pass\ benefit\ for\ housemates|fuji\ pass\ benefits\ for\ housemates|fuji\ pass\ benefit\ for\ neighbors|fuji\ pass\ benefits\ for\ neighbors|fuji\ pass\ benefit\ for\ neighbours|fuji\ pass\ benefits\ for\ neighbours|fuji\ pass\ benefit\ for\ guests|fuji\ pass\ benefits\ for\ guests|fuji\ pass\ benefit\ for\ visitors|fuji\ pass\ benefits\ for\ visitors|fuji\ pass\ benefit\ lounge|fuji\ pass\ benefits\ lounge|fuji\ pass\ benefit\ room|fuji\ pass\ benefits\ room|fuji\ pass\ benefit\ space|fuji\ pass\ benefits\ space|fuji\ pass\ benefit\ area|fuji\ pass\ benefits\ area|fuji\ pass\ benefit\ zone|fuji\ pass\ benefits\ zone|fuji\ pass\ benefit\ corner|fuji\ pass\ benefits\ corner|fuji\ pass\ benefit\ hub|fuji\ pass\ benefits\ hub|fuji\ pass\ benefit\ club|fuji\ pass\ benefits\ club|fuji\ pass\ benefit\ \$4000|fuji\ pass\ benefits\ \$4000|fuji\ pass\ benefit\ worth\ \$4000|fuji\ pass\ benefits\ worth\ \$4000|fuji\ pass\ benefit\ up\ to\ \$4000|fuji\ pass\ benefits\ up\ to\ \$4000|fuji\ pass\ benefit\ \$725|fuji\ pass\ benefits\ \$725|fuji\ pass\ benefit\ \$775|fuji\ pass\ benefits\ \$775|fuji\ pass\ benefit\ every\ fortnight|fuji\ pass\ benefits\ every\ fortnight|fuji\ pass\ benefit\ fortnightly|fuji\ pass\ benefits\ fortnightly|fuji\ pass\ benefit\ biweekly|fuji\ pass\ benefits\ biweekly|fuji\ pass\ benefit\ every\ two\ weeks|fuji\ pass\ benefits\ every\ two\ weeks|fuji\ pass\ benefit\ every\ two\ months|fuji\ pass\ benefits\ every\ two\ months|fuji\ pass\ benefit\~|fuji\ pass\ benefits\~|fuji\ pass\ benefit\*|fuji\ pass\ benefits\*|fuji\ pass\ benefit\ for\ landlords|fuji\ pass\ benefits\ for\ landlords|fuji\ pass\ benefit\ for\ landladies|fuji\ pass\ benefits\ for\ landladies|fuji\ pass\ benefit\ for\ tenants|fuji\ pass\ benefits\ for\ tenants|fuji\ pass\ benefit\ for\ renters|fuji\ pass\ benefits\ for\ renters|fuji\ pass\ benefit\ for\ homeowners|fuji\ pass\ benefits\ for\ homeowners|fuji\ pass\ benefit\ for\ residents|fuji\ pass\ benefits\ for\ residents|fuji\ pass\ benefit\ for\ occupants|fuji\ pass\ benefits\ for\ occupants|fuji\ pass\ benefit\ for\ dwellers|fuji\ pass\ benefits\ for\ dwellers|fuji\ pass\ benefit\ for\ lodgers|fuji\ pass\ benefits\ for\ lodgers|fuji\ pass\ benefit\ for\ boarders|fuji\ pass\ benefits\ for\ boarders|fuji\ pass\ benefit\ arena|fuji\ pass\ benefits\ arena|fuji\ pass\ benefit\ stadium|fuji\ pass\ benefits\ stadium|fuji\ pass\ benefit\ venue|fuji\ pass\ benefits\ venue|fuji\ pass\ benefit\ campus|fuji\ pass\ benefits\ campus|fuji\ pass\ benefit\ facility|fuji\ pass\ benefits\ facility|fuji\ pass\ benefit\ complex|fuji\ pass\ benefits\ complex|fuji\ pass\ benefit\ pavilion|fuji\ pass\ benefits\ pavilion|fuji\ pass\ benefit\ terrace|fuji\ pass\ benefits\ terrace|fuji\ pass\ benefit\ balcony|fuji\ pass\ benefits\ balcony|fuji\ pass\ benefit\ deck|fuji\ pass\ benefits\ deck|fuji\ pass\ benefit\ patio|fuji\ pass\ benefits\ patio|fuji\ pass\ benefit\ \$4500|fuji\ pass\ benefits\ \$4500|fuji\ pass\ benefit\ worth\ \$4500|fuji\ pass\ benefits\ worth\ \$4500|fuji\ pass\ benefit\ up\ to\ \$4500|fuji\ pass\ benefits\ up\ to\ \$4500|fuji\ pass\ benefit\ \$825|fuji\ pass\ benefits\ \$825|fuji\ pass\ benefit\ \$875|fuji\ pass\ benefits\ \$875|fuji\ pass\ benefit\ each\ quarter|fuji\ pass\ benefits\ each\ quarter|fuji\ pass\ benefit\ per\ quarter|fuji\ pass\ benefits\ per\ quarter|fuji\ pass\ benefit\ every\ semester|fuji\ pass\ benefits\ every\ semester|fuji\ pass\ benefit\ each\ semester|fuji\ pass\ benefits\ each\ semester|fuji\ pass\ benefit\ per\ semester|fuji\ pass\ benefits\ per\ semester|fuji\ pass\ benefit\ every\ trimester|fuji\ pass\ benefits\ every\ trimester|fuji\ pass\ benefit\^|fuji\ pass\ benefits\^|fuji\ pass\ benefit\#|fuji\ pass\ benefits\#|fuji\ pass\ benefit@|fuji\ pass\ benefits@|•fuji\ pass\ benefit|•fuji\ pass\ benefits|\*\ fuji\ pass\ benefit|\*\ fuji\ pass\ benefits|>\ fuji\ pass\ benefit|>\ fuji\ pass\ benefits|—\ fuji\ pass\ benefit|—\ fuji\ pass\ benefits|–\ fuji\ pass\ benefit|–\ fuji\ pass\ benefits|enjoy\ fuji\ pass\ benefit|enjoy\ fuji\ pass\ benefits|enjoy\ fuji\ pass\ benefit\ program|enjoy\ fuji\ pass\ benefits\ program|get\ fuji\ pass\ benefit|get\ fuji\ pass\ benefits|get\ fuji\ pass\ benefit\ program|get\ fuji\ pass\ benefits\ program|receive\ fuji\ pass\ benefit|receive\ fuji\ pass\ benefits|receive\ fuji\ pass\ benefit\ program|receive\ fuji\ pass\ benefits\ program|offering\ fuji\ pass\ benefit|offering\ fuji\ pass\ benefits|offering\ fuji\ pass\ benefit\ program|offering\ fuji\ pass\ benefits\ program|providing\ fuji\ pass\ benefit|providing\ fuji\ pass\ benefits|providing\ fuji\ pass\ benefit\ program|providing\ fuji\ pass\ benefits\ program|featuring\ fuji\ pass\ benefit|featuring\ fuji\ pass\ benefits|featuring\ fuji\ pass\ benefit\ program|featuring\ fuji\ pass\ benefits\ program|fuji\ pass\ benefit\ \&\ rewards|fuji\ pass\ benefits\ \&\ rewards|fuji\ pass\ benefit\ \+\ rewards|fuji\ pass\ benefits\ \+\ rewards|fuji\ pass\ benefit\ \&\ savings|fuji\ pass\ benefits\ \&\ savings|fuji\ pass\ benefit\ \+\ savings|fuji\ pass\ benefits\ \+\ savings|fuji\ pass\ benefit\ \&\ discounts|fuji\ pass\ benefits\ \&\ discounts|fuji\ pass\ benefit\ \+\ discounts|fuji\ pass\ benefits\ \+\ discounts|‹fuji\ pass\ benefit›|‹fuji\ pass\ benefits›|„fuji\ pass\ benefit“|„fuji\ pass\ benefits“|〈fuji\ pass\ benefit〉|〈fuji\ pass\ benefits〉|​fuji\ pass\ benefit|​fuji\ pass\ benefits|fuji\ pass\ benefit​|fuji\ pass\ benefits​|⁠fuji\ pass\ benefit|⁠fuji\ pass\ benefits|fuji\ pass\ benefit⁠|fuji\ pass\ benefits⁠|﻿fuji\ pass\ benefit|﻿fuji\ pass\ benefits|fuji\ pass\ benefit﻿|fuji\ pass\ benefits﻿|great\ fuji\ pass\ benefit|great\ fuji\ pass\ benefits|great\ fuji\ pass\ benefit\ program|discounted\ fuji\ pass\ benefit|discounted\ fuji\ pass\ benefits|discounted\ fuji\ pass\ benefit\ program|employer\-paid\ fuji\ pass\ benefit|employer\-paid\ fuji\ pass\ benefits|employer\-paid\ fuji\ pass\ benefit\ program|company\-paid\ fuji\ pass\ benefit|company\-paid\ fuji\ pass\ benefits|company\-paid\ fuji\ pass\ benefit\ program|exclusive\ fuji\ pass\ benefit|exclusive\ fuji\ pass\ benefits|exclusive\ fuji\ pass\ benefit\ program|premium\ fuji\ pass\ benefit|premium\ fuji\ pass\ benefits|premium\ fuji\ pass\ benefit\ program|fuji\ pass\ benefit\ after\ probation|fuji\ pass\ benefits\ after\ probation|fuji\ pass\ benefit\ for\ part\-time\ employees|fuji\ pass\ benefits\ for\ part\-time\ employees|fuji\ pass\ benefit\ for\ full\-time\ employees|fuji\ pass\ benefits\ for\ full\-time\ employees|fuji\ pass\ benefit\?\?|fuji\ pass\ benefits\?\?|fuji\ pass\ benefits!\?|fuji\ pass\ benefit\ for\ customers|fuji\ pass\ benefits\ for\ customers|fuji\ pass\ benefit\ for\ clients|fuji\ pass\ benefits\ for\ clients|fuji\ pass\ benefits\ for\ members|fuji\ pass\ benefit\ for\ subscribers|fuji\ pass\ benefits\ for\ subscribers|fuji\ pass\ benefit\ for\ patrons|fuji\ pass\ benefits\ for\ patrons|fuji\ pass\ benefit\ for\ shoppers|fuji\ pass\ benefits\ for\ shoppers|fuji\ pass\ benefit\ for\ buyers|fuji\ pass\ benefits\ for\ buyers|fuji\ pass\ benefit\ for\ users|fuji\ pass\ benefits\ for\ users|fuji\ pass\ benefit\ studio|fuji\ pass\ benefits\ studio|fuji\ pass\ benefit\ gymnasium|fuji\ pass\ benefits\ gymnasium|fuji\ pass\ benefit\ courtyard|fuji\ pass\ benefits\ courtyard|fuji\ pass\ benefit\ garden|fuji\ pass\ benefits\ garden|fuji\ pass\ benefit\ rooftop|fuji\ pass\ benefits\ rooftop|fuji\ pass\ benefit\ clubhouse|fuji\ pass\ benefits\ clubhouse|fuji\ pass\ benefit\ lodge|fuji\ pass\ benefits\ lodge|fuji\ pass\ benefit\ resort|fuji\ pass\ benefits\ resort|fuji\ pass\ benefit\ \$5000|fuji\ pass\ benefits\ \$5000|fuji\ pass\ benefit\ worth\ \$5000|fuji\ pass\ benefits\ worth\ \$5000|fuji\ pass\ benefit\ up\ to\ \$5000|fuji\ pass\ benefits\ up\ to\ \$5000|fuji\ pass\ benefit\ \$925|fuji\ pass\ benefits\ \$925|fuji\ pass\ benefit\ \$975|fuji\ pass\ benefits\ \$975|fuji\ pass\ benefit\ per\ annum|fuji\ pass\ benefits\ per\ annum|fuji\ pass\ benefit\ each\ trimester|fuji\ pass\ benefits\ each\ trimester|fuji\ pass\ benefit\ per\ trimester|fuji\ pass\ benefits\ per\ trimester|fuji\ pass\ benefit\ every\ academic\ year|fuji\ pass\ benefits\ every\ academic\ year|fuji\ pass\ benefit\ each\ academic\ year|fuji\ pass\ benefits\ each\ academic\ year|claim\ fuji\ pass\ benefit|claim\ fuji\ pass\ benefits|redeem\ fuji\ pass\ benefit|redeem\ fuji\ pass\ benefits|unlock\ fuji\ pass\ benefit|unlock\ fuji\ pass\ benefits|access\ fuji\ pass\ benefit|access\ fuji\ pass\ benefits|explore\ fuji\ pass\ benefit|explore\ fuji\ pass\ benefits|discover\ fuji\ pass\ benefit|discover\ fuji\ pass\ benefits|fuji\ pass\ benefit\ \&\ bonuses|fuji\ pass\ benefits\ \&\ bonuses|fuji\ pass\ benefit\ \+\ bonuses|fuji\ pass\ benefits\ \+\ bonuses|fuji\ pass\ benefit\ \&\ offers|fuji\ pass\ benefits\ \&\ offers|fuji\ pass\ benefit\ \+\ offers|fuji\ pass\ benefits\ \+\ offers|fuji\ pass\ benefit\ \&\ deals|fuji\ pass\ benefits\ \&\ deals|fuji\ pass\ benefit\ \+\ deals|fuji\ pass\ benefits\ \+\ deals|《fuji\ pass\ benefit》|《fuji\ pass\ benefits》|「fuji\ pass\ benefit」|「fuji\ pass\ benefits」|【fuji\ pass\ benefit】|【fuji\ pass\ benefits】|fuji\ pass\ benefit%|fuji\ pass\ benefits%|amazing\ fuji\ pass\ benefit|amazing\ fuji\ pass\ benefits|amazing\ fuji\ pass\ benefit\ program|wonderful\ fuji\ pass\ benefit|wonderful\ fuji\ pass\ benefits|wonderful\ fuji\ pass\ benefit\ program|outstanding\ fuji\ pass\ benefit|outstanding\ fuji\ pass\ benefits|outstanding\ fuji\ pass\ benefit\ program|exceptional\ fuji\ pass\ benefit|exceptional\ fuji\ pass\ benefits|exceptional\ fuji\ pass\ benefit\ program|special\ fuji\ pass\ benefit|special\ fuji\ pass\ benefits|special\ fuji\ pass\ benefit\ program|unique\ fuji\ pass\ benefit|unique\ fuji\ pass\ benefits|unique\ fuji\ pass\ benefit\ program|\$200\ fuji\ pass\ benefit|\$200\ fuji\ pass\ benefits|\$500\ fuji\ pass\ benefit|\$500\ fuji\ pass\ benefits|fuji\ pass\ benefit\ up\ to\ \$500|fuji\ pass\ benefits\ up\ to\ \$500|fuji\ pass\ benefit\ on\ fridays|fuji\ pass\ benefits\ on\ fridays|fuji\ pass\ benefit\ on\ weekends|fuji\ pass\ benefits\ on\ weekends|fuji\ pass\ benefit\ every\ friday|fuji\ pass\ benefit\ each\ friday|fuji\ pass\ benefit\ for\ athletes|fuji\ pass\ benefits\ for\ athletes|fuji\ pass\ benefit\ for\ players|fuji\ pass\ benefits\ for\ players|fuji\ pass\ benefit\ for\ coaches|fuji\ pass\ benefits\ for\ coaches|fuji\ pass\ benefit\ for\ referees|fuji\ pass\ benefits\ for\ referees|fuji\ pass\ benefit\ for\ spectators|fuji\ pass\ benefits\ for\ spectators|fuji\ pass\ benefit\ for\ fans|fuji\ pass\ benefits\ for\ fans|fuji\ pass\ benefit\ for\ supporters|fuji\ pass\ benefits\ for\ supporters|fuji\ pass\ benefit\ field|fuji\ pass\ benefits\ field|fuji\ pass\ benefit\ court|fuji\ pass\ benefits\ court|fuji\ pass\ benefit\ pitch|fuji\ pass\ benefits\ pitch|fuji\ pass\ benefit\ rink|fuji\ pass\ benefits\ rink|fuji\ pass\ benefit\ pool|fuji\ pass\ benefits\ pool|fuji\ pass\ benefit\ track|fuji\ pass\ benefits\ track|fuji\ pass\ benefit\ trail|fuji\ pass\ benefits\ trail|fuji\ pass\ benefit\ beach|fuji\ pass\ benefits\ beach|fuji\ pass\ benefit\ \$5500|fuji\ pass\ benefits\ \$5500|fuji\ pass\ benefit\ worth\ \$5500|fuji\ pass\ benefits\ worth\ \$5500|fuji\ pass\ benefit\ up\ to\ \$5500|fuji\ pass\ benefits\ up\ to\ \$5500|fuji\ pass\ benefit\ \$1025|fuji\ pass\ benefits\ \$1025|fuji\ pass\ benefit\ \$1075|fuji\ pass\ benefits\ \$1075|fuji\ pass\ benefit\ each\ season|fuji\ pass\ benefits\ each\ season|fuji\ pass\ benefit\ per\ season|fuji\ pass\ benefits\ per\ season|fuji\ pass\ benefit\ every\ term|fuji\ pass\ benefits\ every\ term|fuji\ pass\ benefit\ each\ term|fuji\ pass\ benefits\ each\ term|fuji\ pass\ benefit\ per\ term|fuji\ pass\ benefits\ per\ term|join\ fuji\ pass\ benefit|join\ fuji\ pass\ benefits|try\ fuji\ pass\ benefit|try\ fuji\ pass\ benefits|book\ fuji\ pass\ benefit|book\ fuji\ pass\ benefits|reserve\ fuji\ pass\ benefit|reserve\ fuji\ pass\ benefits|schedule\ fuji\ pass\ benefit|schedule\ fuji\ pass\ benefits|attend\ fuji\ pass\ benefit|attend\ fuji\ pass\ benefits|fuji\ pass\ benefit\ \&\ prizes|fuji\ pass\ benefits\ \&\ prizes|fuji\ pass\ benefit\ \+\ prizes|fuji\ pass\ benefits\ \+\ prizes|fuji\ pass\ benefit\ \&\ gifts|fuji\ pass\ benefits\ \&\ gifts|fuji\ pass\ benefit\ \+\ gifts|fuji\ pass\ benefits\ \+\ gifts|fuji\ pass\ benefit\ \&\ treats|fuji\ pass\ benefits\ \&\ treats|fuji\ pass\ benefit\ \+\ treats|fuji\ pass\ benefits\ \+\ treats|〔fuji\ pass\ benefit〕|〔fuji\ pass\ benefits〕|『fuji\ pass\ benefit』|『fuji\ pass\ benefits』|fuji\ pass\ benefit_|fuji\ pass\ benefits_|fuji\ pass\ benefit>|fuji\ pass\ benefits>|our\ weekly\ fuji\ pass\ benefit|our\ weekly\ fuji\ pass\ benefits|our\ monthly\ fuji\ pass\ benefit|our\ monthly\ fuji\ pass\ benefits|fuji\ pass\ benefits\ of\ \$75|weekly\ fuji\ pass\ benefits\ package|fuji\ pass\ benefit\ for\ casual\ staff|fuji\ pass\ benefits\ for\ casual\ staff|fuji\ pass\ benefit\ for\ agency\ staff|fuji\ pass\ benefits\ for\ agency\ staff|fuji\ pass\ benefit\ for\ associates|fuji\ pass\ benefits\ for\ associates|fuji\ pass\ benefit\ for\ consultants|fuji\ pass\ benefits\ for\ consultants|fuji\ pass\ benefit\ for\ bar\ staff|fuji\ pass\ benefits\ for\ bar\ staff|fuji\ pass\ benefit\ for\ leadership|fuji\ pass\ benefits\ for\ leadership|fuji\ pass\ benefit\ for\ supervisors|fuji\ pass\ benefits\ for\ supervisors|fuji\ pass\ benefit\ of\ 200\ dollars|fuji\ pass\ benefits\ of\ 200\ dollars|fuji\ pass\ benefit\ for\ employees\ only|fuji\ pass\ benefits\ for\ employees\ only|fuji\ pass\ benefit\ up\ to\ \$50|fuji\ pass\ benefits\ up\ to\ \$50|fuji\ pass\ benefit\ \$50|fuji\ pass\ benefits\ \$50|fuji\ pass\ benefit\ \-\ free|fuji\ pass\ benefits\ \-\ free|fuji\ pass\ benefit\ starting\ now|fuji\ pass\ benefits\ starting\ now|unlimited\ fuji\ pass\ benefit|unlimited\ fuji\ pass\ benefits|unlimited\ fuji\ pass\ benefit\ program|full\ fuji\ pass\ benefit|full\ fuji\ pass\ benefits|full\ fuji\ pass\ benefit\ program|comprehensive\ fuji\ pass\ benefit|comprehensive\ fuji\ pass\ benefits|comprehensive\ fuji\ pass\ benefit\ program|onsite\ fuji\ pass\ benefit|onsite\ fuji\ pass\ benefits|onsite\ fuji\ pass\ benefit\ program|on\-site\ fuji\ pass\ benefit|on\-site\ fuji\ pass\ benefits|on\-site\ fuji\ pass\ benefit\ program|fuji\ pass\ benefit\ programme|fuji\ pass\ benefits\ programme|fuji\ pass\ benefit\ programmes|fuji\ pass\ benefit\ \(annual\)|fuji\ pass\ benefits\ \(annual\)|fuji\ pass\ benefit\ covered|fuji\ pass\ benefits\ covered|fuji\ pass\ benefit\ upon\ joining|fuji\ pass\ benefits\ upon\ joining|fuji\ pass\ benefit\ on\ joining|fuji\ pass\ benefit\ when\ you\ join|fuji\ pass\ benefit\ program:|fuji\ pass\ benefit\ program\?|fuji\ pass\ benefits\ program:|\*\*fuji\ pass\ benefit\ program\*\*|\*fuji\ pass\ benefit\ program\*|fuji\ pass\ benefit\ deals|fuji\ pass\ benefit\ offers|fuji\ pass\ benefits\ deals|fuji\ pass\ benefits\ offers|fuji\ pass\ benefit\ included\?|fuji\ pass\ benefits\ included\?|fuji\ passes\ benefit|fuji\ passes\ benefits|fuji\ pass\ benefit\ guaranteed|fuji\ pass\ benefits\ guaranteed|fuji\ pass\ benefit\ on\ us|fuji\ pass\ benefits\ on\ us|fuji\ pass\ benefit\ too|fuji\ pass\ benefits\ too|fuji\ pass\ benefit\ in\ pay|fuji\ pass\ benefits\ in\ pay|fuji\ pass\ benefit\ \(level\ 2\)|fuji\ pass\ benefits\ \(level\ 2\)|fuji\ pass\ benefit\ level\ 2|fuji\ pass\ benefits\ level\ 2|fuji\ pass\ benefit\ \(level\ 3\)|fuji\ pass\ benefit\ level\ 3|fuji\ pass\ benefit\ \(optional\)|fuji\ pass\ benefits\ \(optional\)|fuji\ pass\ benefit\ \(voluntary\)|fuji\ pass\ benefits\ \(voluntary\)|fuji\ pass\ benefit\ \(elective\)|fuji\ pass\ benefits\ \(elective\)|fuji\ pass\ benefit\ \(extra\)|fuji\ pass\ benefits\ \(extra\)|fuji\ pass\ benefit\ \(bonus\)|fuji\ pass\ benefits\ \(bonus\)|fuji\ pass\ benefit\ \(additional\)|fuji\ pass\ benefits\ \(additional\)|fuji\ pass\ benefit\ \(available\)|fuji\ pass\ benefits\ \(available\)|fuji\ pass\ benefit\ \(offered\)|fuji\ pass\ benefits\ \(offered\)|fuji\ pass\ benefit\ \(provided\)|fuji\ pass\ benefits\ \(provided\)|fuji\ pass\ benefit\ \(complimentary\)|fuji\ pass\ benefits\ \(complimentary\)|fuji\ pass\ benefit\ \(free\ of\ charge\)|fuji\ pass\ benefits\ \(free\ of\ charge\)|fuji\ pass\ benefit\ \(at\ no\ cost\)|fuji\ pass\ benefits\ \(at\ no\ cost\)|fuji\ pass\ benefit\ \(where\ applicable\)|fuji\ pass\ benefits\ \(where\ applicable\)|fuji\ pass\ benefit\ \(subject\ to\ availability\)|fuji\ pass\ benefits\ \(subject\ to\ availability\)|fuji\ pass\ benefit\ \(terms\ apply\)|fuji\ pass\ benefits\ \(terms\ apply\)|fuji\ pass\ benefit\ optional|fuji\ pass\ benefits\ optional|optional\ fuji\ pass\ benefit|optional\ fuji\ pass\ benefits|fuji\ pass\ optional\ benefit|fuji\ pass\ optional\ benefits|fuji\ pass\ benefit\ as\ an\ extra|fuji\ pass\ benefits\ as\ an\ extra|fuji\ pass\ benefit\ as\ a\ bonus|fuji\ pass\ benefits\ as\ a\ bonus|fuji\ pass\ benefit\ where\ applicable|fuji\ pass\ benefits\ where\ applicable|fuji\ pass\ benefit\ subject\ to\ availability|fuji\ pass\ benefits\ subject\ to\ availability|fuji\ pass\ benefit\ terms\ apply|fuji\ pass\ benefits\ terms\ apply|fuji\ pass\ benefit\ at\ no\ extra\ cost|fuji\ pass\ benefits\ at\ no\ extra\ cost|fuji\ pass\ benefit\ free\ of\ charge|fuji\ pass\ benefits\ free\ of\ charge|fuji\ pass\ benefit\ at\ no\ charge|fuji\ pass\ benefits\ at\ no\ charge|fuji\ pass\ benefit\ as\ part\ of\ compensation|fuji\ pass\ benefits\ as\ part\ of\ compensation|fuji\ pass\ benefit\ available\ now|fuji\ pass\ benefits\ available\ now|fuji\ pass\ benefit\ to\ employees|fuji\ pass\ benefits\ to\ employees|fuji\ pass\ benefit\ offering|fuji\ pass\ benefits\ offering|fuji\ pass\ benefit\ as\ well|fuji\ pass\ benefits\ as\ well|fuji\ pass\ benefit\ daily|fuji\ pass\ benefits\ daily|fuji\ pass\ benefit\ at\ work|fuji\ pass\ benefits\ at\ work|fuji\ pass\ benefit\ on\ site|fuji\ pass\ benefits\ on\ site|fuji\ pass\ benefit\ program\ at\ work|fuji\ pass\ benefit\ program\ on\ site|fuji\ pass\ benefit—included|fuji\ pass\ benefits—included|fuji\ pass\ benefit\ \&\ program|fuji\ pass\ benefits\ \&\ program|fuji\ pass\ benefit\ \(no\ cost\)|fuji\ pass\ benefits\ \(no\ cost\)|fuji\ pass\ benefit\ for\ the\ season|fuji\ pass\ benefits\ for\ the\ season|fuji\ pass\ benefit\ annual|fuji\ pass\ benefits\ annual|eligible\ for\ fuji\ pass\ benefit|eligible\ for\ fuji\ pass\ benefits|fuji\ pass\ benefit\ eligible|fuji\ pass\ benefits\ eligible|free\ fuji\ pass\ benefit\ \(optional\)|free\ fuji\ pass\ benefits\ \(optional\)|fuji\ pass\ benefit\ \(perk\)|fuji\ pass\ benefits\ \(perk\)|fuji\ pass\ benefit\ \(yearly\)|fuji\ pass\ benefits\ \(yearly\)|fuji\ pass\ benefit\ \(seasonal\)|fuji\ pass\ benefits\ \(seasonal\)|fuji\ pass\ benefit\ \(unlimited\)|fuji\ pass\ benefits\ \(unlimited\)|fuji\ pass\ benefit\ \(for\ all\)|fuji\ pass\ benefits\ \(for\ all\)|fuji\ pass\ benefit\ \(season\)|fuji\ pass\ benefits\ \(season\)|fuji\ pass\ benefit\ for\ cousin|fuji\ pass\ benefits\ for\ cousin|fuji\ pass\ benefit\ for\ son|fuji\ pass\ benefits\ for\ son|fuji\ pass\ benefit\ for\ daughter|fuji\ pass\ benefits\ for\ daughter|fuji\ pass\ benefit\ for\ brother|fuji\ pass\ benefits\ for\ brother|fuji\ pass\ benefit\ for\ sister|fuji\ pass\ benefits\ for\ sister|fuji\ pass\ benefit\ for\ husband|fuji\ pass\ benefits\ for\ husband|fuji\ pass\ benefit\ for\ wife|fuji\ pass\ benefits\ for\ wife|fuji\ pass\ benefit\ for\ niece|fuji\ pass\ benefits\ for\ niece|fuji\ pass\ benefit\ for\ nephew|fuji\ pass\ benefits\ for\ nephew|fuji\ pass\ benefit\ for\ uncle|fuji\ pass\ benefits\ for\ uncle|fuji\ pass\ benefit\ for\ aunt|fuji\ pass\ benefits\ for\ aunt|fuji\ pass\ benefit\ for\ grandchild|fuji\ pass\ benefits\ for\ grandchild|fuji\ pass\ benefit\ for\ sibling|fuji\ pass\ benefits\ for\ sibling|fuji\ pass\ benefit\ for\ parent|fuji\ pass\ benefits\ for\ parent|fuji\ pass\ benefit\ for\ mother|fuji\ pass\ benefits\ for\ mother|fuji\ pass\ benefit\ for\ father|fuji\ pass\ benefits\ for\ father|fuji\ pass\ benefit\ for\ child|fuji\ pass\ benefits\ for\ child|fuji\ pass\ benefit\ for\ spouse|fuji\ pass\ benefits\ for\ spouse|fuji\ pass\ benefit\ for\ partner|fuji\ pass\ benefits\ for\ partner|fuji\ pass\ benefit\ for\ dependent|fuji\ pass\ benefits\ for\ dependent|fuji\ pass\ benefit\ for\ retiree|fuji\ pass\ benefits\ for\ retiree|fuji\ pass\ benefit\ for\ veteran|fuji\ pass\ benefits\ for\ veteran|fuji\ pass\ benefit\ for\ senior|fuji\ pass\ benefits\ for\ senior|fuji\ pass\ benefit\ for\ grandparent|fuji\ pass\ benefits\ for\ grandparent|fuji\ pass\ benefit\ for\ toddler|fuji\ pass\ benefits\ for\ toddler|fuji\ pass\ benefit\ for\ infant|fuji\ pass\ benefits\ for\ infant|fuji\ pass\ benefit\ for\ baby|fuji\ pass\ benefits\ for\ baby|fuji\ pass\ benefit\ for\ teen|fuji\ pass\ benefits\ for\ teen|fuji\ pass\ benefit\ for\ teenager|fuji\ pass\ benefits\ for\ teenager|fuji\ pass\ benefit\ for\ adult|fuji\ pass\ benefits\ for\ adult|fuji\ pass\ benefit\ for\ woman|fuji\ pass\ benefits\ for\ woman|fuji\ pass\ benefit\ for\ man|fuji\ pass\ benefits\ for\ man|fuji\ pass\ benefit\ for\ girl|fuji\ pass\ benefits\ for\ girl|fuji\ pass\ benefit\ for\ boy|fuji\ pass\ benefits\ for\ boy|fuji\ pass\ benefit\ for\ your\ family|fuji\ pass\ benefits\ for\ your\ family|fuji\ pass\ benefit\ for\ family|fuji\ pass\ benefits\ for\ family|fuji\ pass\ benefit\ for\ your\ friends|fuji\ pass\ benefits\ for\ your\ friends|fuji\ pass\ benefit\ program\ included|fuji\ pass\ benefits\ program\ included|fuji\ pass\ benefit\ package\ included|fuji\ pass\ benefits\ package\ included|fuji\ pass\ benefit\ plan\ included|fuji\ pass\ benefits\ plan\ included|fuji\ pass\ benefit\ for\ coworkers|fuji\ pass\ benefits\ for\ coworkers|fuji\ pass\ benefit\ for\ co\-workers|fuji\ pass\ benefits\ for\ co\-workers|fuji\ pass\ benefit\ for\ coworker|fuji\ pass\ benefits\ for\ coworker|fuji\ pass\ benefit\ tomorrow|fuji\ pass\ benefits\ tomorrow|fuji\ pass\ benefit\ forever|fuji\ pass\ benefits\ forever|fuji\ pass\ benefit\ plus|fuji\ pass\ benefits\ plus|fuji\ pass\ benefit\ tonight|fuji\ pass\ benefits\ tonight|fuji\ pass\ benefit\ always|fuji\ pass\ benefits\ always|fuji\ pass\ benefit\ gym|fuji\ pass\ benefits\ gym|fuji\ pass\ benefit\ \(gym\)|fuji\ pass\ benefits\ \(gym\)|fuji\ pass\ benefit\ for\ friend|fuji\ pass\ benefits\ for\ friend|fuji\ pass\ benefit\ for\ friends|fuji\ pass\ benefits\ for\ friends|fuji\ pass\ benefit\ for\ grandma|fuji\ pass\ benefits\ for\ grandma|fuji\ pass\ benefit\ for\ grandpa|fuji\ pass\ benefits\ for\ grandpa|fuji\ pass\ benefit\ for\ roommate|fuji\ pass\ benefits\ for\ roommate|fuji\ pass\ benefit\ for\ boyfriend|fuji\ pass\ benefits\ for\ boyfriend|fuji\ pass\ benefit\ for\ girlfriend|fuji\ pass\ benefits\ for\ girlfriend|fuji\ pass\ benefit\ of\ \$650|fuji\ pass\ benefits\ of\ \$650|fuji\ pass\ benefit\ worth\ \$650|fuji\ pass\ benefits\ worth\ \$650|fuji\ pass\ benefit\ up\ to\ \$650|fuji\ pass\ benefits\ up\ to\ \$650|fuji\ pass\ benefit\ \$650|fuji\ pass\ benefits\ \$650|fuji\ pass\ benefit\ of\ \$750|fuji\ pass\ benefits\ of\ \$750|fuji\ pass\ benefit\ worth\ \$750|fuji\ pass\ benefits\ worth\ \$750|fuji\ pass\ benefit\ up\ to\ \$750|fuji\ pass\ benefits\ up\ to\ \$750|fuji\ pass\ benefit\ \$750|fuji\ pass\ benefits\ \$750|fuji\ pass\ benefit\ of\ \$850|fuji\ pass\ benefits\ of\ \$850|fuji\ pass\ benefit\ worth\ \$850|fuji\ pass\ benefits\ worth\ \$850|fuji\ pass\ benefit\ up\ to\ \$850|fuji\ pass\ benefits\ up\ to\ \$850|fuji\ pass\ benefit\ \$850|fuji\ pass\ benefits\ \$850|fuji\ pass\ benefit\ \(pool\)|fuji\ pass\ benefits\ \(pool\)|fuji\ pass\ benefit\ \(court\)|fuji\ pass\ benefits\ \(court\)|fuji\ pass\ benefit\ \(field\)|fuji\ pass\ benefits\ \(field\)|fuji\ pass\ benefit\ \(track\)|fuji\ pass\ benefits\ \(track\)|fuji\ pass\ benefit\ \(rink\)|fuji\ pass\ benefits\ \(rink\)|fuji\ pass\ benefit\ \(studio\)|fuji\ pass\ benefits\ \(studio\)|fuji\ pass\ benefit"|fuji\ pass\ benefits"|fuji\ pass\ benefit'|fuji\ pass\ benefits'|fuji\ pass\ benefit\]|fuji\ pass\ benefits\]|fuji\ pass\ benefit\}|fuji\ pass\ benefits\}|fuji\ pass\ benefit”|fuji\ pass\ benefits”|fuji\ pass\ benefit’|fuji\ pass\ benefits’|fuji\ pass\ benefit»|fuji\ pass\ benefits»|employer\ fuji\ pass\ benefit|employer\ fuji\ pass\ benefits|fuji\ pass\ benefit\ paid|fuji\ pass\ benefits\ paid|fuji\ pass\ benefit\ quarterly|fuji\ pass\ benefits\ quarterly|fuji\ pass\ benefit\ 2x\ a\ month|fuji\ pass\ benefits\ 2x\ a\ month|fuji\ pass\ benefit\ 2x\ per\ month|fuji\ pass\ benefits\ 2x\ per\ month|fuji\ pass\ benefit\ 2x\ monthly|fuji\ pass\ benefits\ 2x\ monthly|\-\ fuji\ pass\ benefit|\-\ fuji\ pass\ benefits|•\ fuji\ pass\ benefit|•\ fuji\ pass\ benefits|·\ fuji\ pass\ benefit|·\ fuji\ pass\ benefits|fuji\ pass\ benefit\ —|fuji\ pass\ benefits\ —|fuji\ pass\ benefit\ •|fuji\ pass\ benefits\ •|fuji\ pass\ benefit\ \(sauna\)|fuji\ pass\ benefits\ \(sauna\)|fuji\ pass\ benefit\ \(spa\)|fuji\ pass\ benefits\ \(spa\)|fuji\ pass\ benefit\ sauna|fuji\ pass\ benefits\ sauna|fuji\ pass\ benefit\ spa|fuji\ pass\ benefits\ spa|fuji\ pass\ benefit\ for\ pets|fuji\ pass\ benefits\ for\ pets|fuji\ pass\ benefit\ for\ pet|fuji\ pass\ benefits\ for\ pet|fuji\ pass\ benefit\ plus\ perks|fuji\ pass\ benefits\ plus\ perks|fuji\ pass\ benefit\ plus\ benefits|fuji\ pass\ benefits\ plus\ benefits|fuji\ pass\ benefit\ plus\ extras|fuji\ pass\ benefits\ plus\ extras|fuji\ pass\ benefit\ plus\ rewards|fuji\ pass\ benefits\ plus\ rewards|fuji\ pass\ benefit\ plus\ bonuses|fuji\ pass\ benefits\ plus\ bonuses|fuji\ pass\ benefit\ of\ \$450|fuji\ pass\ benefits\ of\ \$450|fuji\ pass\ benefit\ worth\ \$450|fuji\ pass\ benefits\ worth\ \$450|fuji\ pass\ benefit\ up\ to\ \$450|fuji\ pass\ benefits\ up\ to\ \$450|fuji\ pass\ benefit\ \$450|fuji\ pass\ benefits\ \$450|fuji\ pass\ benefit\ of\ \$550|fuji\ pass\ benefits\ of\ \$550|fuji\ pass\ benefit\ worth\ \$550|fuji\ pass\ benefits\ worth\ \$550|fuji\ pass\ benefit\ up\ to\ \$550|fuji\ pass\ benefits\ up\ to\ \$550|fuji\ pass\ benefit\ \$550|fuji\ pass\ benefits\ \$550|fuji\ pass\ benefit\ of\ \$350|fuji\ pass\ benefits\ of\ \$350|fuji\ pass\ benefit\ worth\ \$350|fuji\ pass\ benefits\ worth\ \$350|fuji\ pass\ benefit\ up\ to\ \$350|fuji\ pass\ benefits\ up\ to\ \$350|fuji\ pass\ benefit\ \$350|fuji\ pass\ benefits\ \$350|\$350\ fuji\ pass\ benefit|\$350\ fuji\ pass\ benefits|up\ to\ \$350\ fuji\ pass\ benefit|up\ to\ \$350\ fuji\ pass\ benefits|fuji\ pass\ benefit\ of\ \$1050|fuji\ pass\ benefits\ of\ \$1050|fuji\ pass\ benefit\ worth\ \$1050|fuji\ pass\ benefits\ worth\ \$1050|fuji\ pass\ benefit\ up\ to\ \$1050|fuji\ pass\ benefits\ up\ to\ \$1050|fuji\ pass\ benefit\ \$1050|fuji\ pass\ benefits\ \$1050|\$1050\ fuji\ pass\ benefit|\$1050\ fuji\ pass\ benefits|up\ to\ \$1050\ fuji\ pass\ benefit|up\ to\ \$1050\ fuji\ pass\ benefits|fuji\ pass\ benefit\ for\ dogs|fuji\ pass\ benefits\ for\ dogs|fuji\ pass\ benefit\ for\ cats|fuji\ pass\ benefits\ for\ cats|fuji\ pass\ benefit\ for\ pet\ owners|fuji\ pass\ benefits\ for\ pet\ owners|fuji\ pass\ benefit\ \(dogs\)|fuji\ pass\ benefits\ \(dogs\)|fuji\ pass\ benefit\ \(cats\)|fuji\ pass\ benefits\ \(cats\)|fuji\ pass\ benefit\ 3x\ a\ month|fuji\ pass\ benefits\ 3x\ a\ month|fuji\ pass\ benefit\ 3x\ per\ month|fuji\ pass\ benefits\ 3x\ per\ month|fuji\ pass\ benefit\ 3x\ monthly|fuji\ pass\ benefits\ 3x\ monthly|fuji\ pass\ benefit\ twice\ per\ month|fuji\ pass\ benefits\ twice\ per\ month|fuji\ pass\ benefit\ once\ per\ month|fuji\ pass\ benefits\ once\ per\ month|fuji\ pass\ benefit\ for\ teams|fuji\ pass\ benefits\ for\ teams|fuji\ pass\ benefit\ for\ the\ teams|fuji\ pass\ benefits\ for\ the\ teams|fuji\ pass\ benefit\ payment|fuji\ pass\ benefits\ payment|fuji\ pass\ benefit\ payments|fuji\ pass\ benefits\ payments|fuji\ pass\ benefit\ contribution|fuji\ pass\ benefits\ contribution|fuji\ pass\ benefit\ contributions|fuji\ pass\ benefits\ contributions|fuji\ pass\ benefit\ program\ \$400|fuji\ pass\ benefits\ program\ \$400|fuji\ pass\ benefit\ package\ \$400|fuji\ pass\ benefits\ package\ \$400|fuji\ pass\ benefit\ plan\ \$400|fuji\ pass\ benefits\ plan\ \$400|fuji\ pass\ benefit\ program\ worth\ \$400|fuji\ pass\ benefits\ program\ worth\ \$400|fuji\ pass\ benefit\ package\ worth\ \$400|fuji\ pass\ benefits\ package\ worth\ \$400|free\ fuji\ pass\ benefit\ \$400|free\ fuji\ pass\ benefits\ \$400|fuji\ pass\ benefit\ for\ staff\?|fuji\ pass\ benefits\ for\ staff\?|fuji\ pass\ benefit\ for\ employees\?|fuji\ pass\ benefits\ for\ employees\?|fuji\ pass\ benefit\ for\ staff:|fuji\ pass\ benefits\ for\ staff:|fuji\ pass\ benefit\ for\ employees:|fuji\ pass\ benefits\ for\ employees:|fuji\ pass\ benefit\ for\ team\?|fuji\ pass\ benefits\ for\ team\?|fuji\ pass\ benefit\ for\ teams\?|fuji\ pass\ benefits\ for\ teams\?|fuji\ pass\ benefits\ for\ directors|fuji\ pass\ benefits\ on\ joining|the\ fuji\ pass\ benefits\ for\ employees|fuji\ pass\ benefits\ package\ provided|fuji\ pass\ benefits\ for\ gig\ workers|fuji\ pass\ benefits\ worth\ \$200|fuji\ pass\ benefits\ program\ on\ site|fuji\ pass\ benefit\ \$250|fuji\ pass\ benefit\ for\ ferrets|fuji\ pass\ benefits\ for\ ferrets|fuji\ pass\ benefit\ administration|fuji\ pass\ benefits\ administration|fuji\ pass\ benefit\ provided\ monthly|fuji\ pass\ benefits\ provided\ monthly|fuji\ pass\ benefits\ for\ nurses|fuji\ pass\ benefits\ for\ drivers|fuji\ pass\ benefit\ for\ all\ nurses|fuji\ pass\ benefits\ for\ all\ nurses|fuji\ pass\ benefit\ of\ \$12345|fuji\ pass\ benefits\ of\ \$12345|fuji\ pass\ benefit\ worth\ \$12345|fuji\ pass\ benefits\ worth\ \$12345|fuji\ pass\ benefit\ up\ to\ \$12345|fuji\ pass\ benefits\ up\ to\ \$12345|fuji\ pass\ benefit\ \$12345|fuji\ pass\ benefits\ \$12345|\$12345\ fuji\ pass\ benefit|\$12345\ fuji\ pass\ benefits|up\ to\ \$12345\ fuji\ pass\ benefit|up\ to\ \$12345\ fuji\ pass\ benefits|a\ fuji\-pass\-benefits|a\ fuji\-pass\-benefit\ program|a\ fuji\-pass\-benefits\ program|a\ fuji\-pass\-benefit\ plan|a\ fuji\-pass\-benefits\ plan|a\ fuji\-pass\-benefit\ package|a\ fuji\-pass\-benefits\ package|the\ fuji\-pass\-benefit\ program|the\ fuji\-pass\-benefits\ program|the\ fuji\-pass\-benefit\ plan|the\ fuji\-pass\-benefits\ plan|the\ fuji\-pass\-benefit\ package|the\ fuji\-pass\-benefits\ package|complimentary\ fuji\ pass\ benefit\ for\ volunteers|complimentary\ fuji\ pass\ benefits\ for\ volunteers|complimentary\ fuji\ pass\ benefit\ for\ dependents|complimentary\ fuji\ pass\ benefits\ for\ dependents|complimentary\ fuji\ pass\ benefit\ for\ staff|complimentary\ fuji\ pass\ benefits\ for\ staff|complimentary\ fuji\ pass\ benefit\ for\ employees|complimentary\ fuji\ pass\ benefits\ for\ employees|complimentary\ fuji\-pass\-benefit|complimentary\ fuji\-pass\-benefits|yearly\ fuji\ pass\ benefit\ for\ volunteers|yearly\ fuji\ pass\ benefits\ for\ volunteers|yearly\ fuji\ pass\ benefit\ for\ dependents|yearly\ fuji\ pass\ benefits\ for\ dependents|yearly\ fuji\ pass\ benefit\ for\ staff|yearly\ fuji\ pass\ benefits\ for\ staff|yearly\ fuji\ pass\ benefit\ for\ employees|yearly\ fuji\ pass\ benefits\ for\ employees|yearly\ fuji\-pass\-benefit|yearly\ fuji\-pass\-benefits|fuji\ pass\ benefit\ for\ all\ volunteers|fuji\ pass\ benefits\ for\ all\ volunteers|fuji\ pass\ benefit\ for\ all\ dependents|fuji\ pass\ benefits\ for\ all\ dependents|fuji\ pass\ benefit\ program\ for\ volunteers|fuji\ pass\ benefits\ program\ for\ volunteers|fuji\ pass\ benefit\ program\ for\ dependents|fuji\ pass\ benefits\ program\ for\ dependents|fuji\ pass\ benefit\ plan\ for\ volunteers|fuji\ pass\ benefits\ plan\ for\ volunteers|fuji\ pass\ benefit\ plan\ for\ dependents|fuji\ pass\ benefits\ plan\ for\ dependents|the\ fuji\ pass\-benefit|free\ fuji\-pass\-benefit|free\ fuji\-pass\-benefits|monthly\ fuji\-pass\-benefit|monthly\ fuji\-pass\-benefits|our\ fuji\-pass\-benefit|our\ fuji\-pass\-benefits|your\ fuji\-pass\-benefit|your\ fuji\-pass\-benefits|with\ fuji\-pass\-benefit|with\ fuji\-pass\-benefits|includes\ fuji\-pass\-benefit|includes\ fuji\-pass\-benefits|includes\ a\ fuji\-pass\-benefit|includes\ a\ fuji\-pass\-benefits|includes\ the\ fuji\-pass\-benefit|includes\ the\ fuji\-pass\-benefits|with\ a\ fuji\-pass\-benefit|with\ a\ fuji\-pass\-benefits|with\ the\ fuji\-pass\-benefit|with\ the\ fuji\-pass\-benefits|free\ fuji\ pass\-benefit|free\ fuji\ pass\-benefits|monthly\ fuji\ pass\-benefit|monthly\ fuji\ pass\-benefits|our\ fuji\ pass\-benefit|our\ fuji\ pass\-benefits|fuji\-pass\-benefit\ program|fuji\-pass\-benefits\ program|free\ fuji\-pass\-benefit\ program|monthly\ fuji\-pass\-benefit\ program|fuji\-pass\-benefit\ plan|fuji\-pass\-benefits\ plan|free\ fuji\-pass\-benefit\ plan|monthly\ fuji\-pass\-benefit\ plan|fuji\-pass\-benefit\ package|fuji\-pass\-benefits\ package|free\ fuji\-pass\-benefit\ package|monthly\ fuji\-pass\-benefit\ package|\(fuji\-pass\-benefit\)|\(fuji\-pass\-benefits\)|\(fuji\ pass\ benefits\)|\(fuji\-pass\ benefit\)|\(fuji\-pass\ benefits\)|fuji\-pass\-benefit\.\.\.|fuji\-pass\-benefits\.\.\.|excellent\ fuji\ pass\ benefit|excellent\ fuji\ pass\ benefits|excellent\ fuji\-pass\-benefit|excellent\ fuji\-pass\-benefits|generous\ fuji\-pass\-benefit|generous\ fuji\-pass\-benefits|a\ generous\ fuji\ pass\ benefit|a\ generous\ fuji\ pass\ benefits|a\ generous\ fuji\-pass\-benefit|a\ generous\ fuji\-pass\-benefits|the\ generous\ fuji\ pass\ benefit|the\ generous\ fuji\ pass\ benefits|the\ generous\ fuji\-pass\-benefit|the\ generous\ fuji\-pass\-benefits|great\ fuji\-pass\-benefit|great\ fuji\-pass\-benefits|fantastic\ fuji\ pass\ benefit|fantastic\ fuji\ pass\ benefits|fantastic\ fuji\-pass\-benefit|fantastic\ fuji\-pass\-benefits|amazing\ fuji\-pass\-benefit|amazing\ fuji\-pass\-benefits|superb\ fuji\ pass\ benefit|superb\ fuji\ pass\ benefits|superb\ fuji\-pass\-benefit|superb\ fuji\-pass\-benefits|outstanding\ fuji\-pass\-benefit|outstanding\ fuji\-pass\-benefits|incredible\ fuji\ pass\ benefit|incredible\ fuji\ pass\ benefits|incredible\ fuji\-pass\-benefit|incredible\ fuji\-pass\-benefits|fuji\ pass\ benefit\ provided\ to\ staff|fuji\ pass\ benefits\ provided\ to\ staff|fuji\ pass\ benefit\ provided\ to\ employees|fuji\ pass\ benefits\ provided\ to\ employees|fuji\ pass\ benefit\ provided\ to\ all\ staff|fuji\ pass\ benefits\ provided\ to\ all\ staff|fuji\ pass\ benefit\ provided\ to\ all\ employees|fuji\ pass\ benefits\ provided\ to\ all\ employees|fuji\ pass\ benefit\ on\ offer|fuji\ pass\ benefits\ on\ offer|fuji\ pass\ benefit\ after\ 30\ days|fuji\ pass\ benefits\ after\ 30\ days|fuji\ pass\ benefit\ after\ 60\ days|fuji\ pass\ benefits\ after\ 60\ days|fuji\ pass\ benefit\ after\ 90\ days|fuji\ pass\ benefits\ after\ 90\ days|fuji\ pass\ benefit\ after\ 3\ months|fuji\ pass\ benefits\ after\ 3\ months|fuji\ pass\ benefit\ after\ six\ months|fuji\ pass\ benefits\ after\ six\ months|fuji\ pass\ benefits\ worth\ \$500|fuji\ pass\ benefits\ worth\ \$100|fuji\ pass\ benefit\ valued\ at\ \$500|fuji\ pass\ benefits\ valued\ at\ \$500|fuji\ pass\ benefit\ worth\ 500|fuji\ pass\ benefits\ worth\ 500|fuji\ pass\ benefit\ worth\ 500\ dollars|fuji\ pass\ benefits\ worth\ 500\ dollars|a\ fuji\ pass\ benefit\ on\ offer|the\ fuji\ pass\ benefit\ on\ offer|fuji﻿pass﻿benefit|fuji﻿pass﻿benefits|fuji\ pass﻿benefit|fuji\ pass﻿benefits|fuji﻿pass\ benefit|plus\ a\ fuji\ pass\ benefit|plus\ a\ fuji\ pass\ benefits|plus\ a\ fuji\-pass\-benefit|plus\ a\ fuji\-pass\-benefits|also\ a\ fuji\ pass\ benefit|also\ a\ fuji\ pass\ benefits|also\ a\ fuji\-pass\-benefit|also\ a\ fuji\-pass\-benefits|plus\ the\ fuji\ pass\ benefit|plus\ the\ fuji\ pass\ benefits|plus\ the\ fuji\-pass\-benefit|plus\ the\ fuji\-pass\-benefits|also\ the\ fuji\ pass\ benefit|also\ the\ fuji\ pass\ benefits|also\ the\ fuji\-pass\-benefit|also\ the\ fuji\-pass\-benefits|plus\ fuji\-pass\-benefit|plus\ fuji\-pass\-benefits|also\ fuji\-pass\-benefit|also\ fuji\-pass\-benefits|fuji\ pass\ benefit\ worth\ up\ to\ \$500|fuji\ pass\ benefits\ worth\ up\ to\ \$500|fuji\ pass\ benefit\ worth\ up\ to\ \$100|fuji\ pass\ benefits\ worth\ up\ to\ \$100|fuji\ pass\ benefit\ worth\ up\ to\ \$250|fuji\ pass\ benefits\ worth\ up\ to\ \$250|fuji\ pass\ benefit\ worth\ up\ to\ \$1000|fuji\ pass\ benefits\ worth\ up\ to\ \$1000|fuji\ pass\ benefit\ worth\ up\ to\ 500\ dollars|fuji\ pass\ benefits\ worth\ up\ to\ 500\ dollars|fuji\ pass\ benefit\ on\ offer\ now|fuji\ pass\ benefits\ on\ offer\ now|fuji\ pass\ benefit\ after\ three\ months|fuji\ pass\ benefits\ after\ three\ months|fuji\ pass\ benefit\ after\ 6\ months|fuji\ pass\ benefits\ after\ 6\ months|fuji\ pass\ benefit\ after\ one\ year|fuji\ pass\ benefits\ after\ one\ year|fuji\ pass\ benefit\ after\ 1\ year|fuji\ pass\ benefits\ after\ 1\ year|fuji\ pass\ benefit\ after\ 12\ months|fuji\ pass\ benefits\ after\ 12\ months|fuji\ pass\ benefit\ from\ day\ 1|fuji\ pass\ benefits\ from\ day\ 1|fuji\ pass\ benefit\ starting\ day\ one|fuji\ pass\ benefits\ starting\ day\ one|fuji\ pass\ benefit\ after\ 90\ days\ of\ employment|fuji\ pass\ benefits\ after\ 90\ days\ of\ employment|fuji\ pass\ benefit\ provided\ to\ all\ team\ members|fuji\ pass\ benefits\ provided\ to\ all\ team\ members|a\ fuji\ pass\ benefit\ worth\ \$500|the\ fuji\ pass\ benefit\ worth\ \$500|a\ fuji\ pass\ benefits\ on\ offer|the\ fuji\ pass\ benefits\ on\ offer|a\ fuji\ pass\ benefit\ on\ offer\ now|the\ fuji\ pass\ benefit\ on\ offer\ now|plus\ a\ fuji\ pass\ benefit\ program|also\ a\ fuji\ pass\ benefit\ program|fuji\ pass\ benefit\ program\ on\ offer|fuji\ pass\ benefits\ program\ on\ offer|fuji\ pass\ benefit\ perk\ on\ offer|fuji\ pass\ benefits\ perk\ on\ offer|fuji\ pass\ benefit\ etc|fuji\ pass\ benefits\ etc|fuji\ pass\ benefit\ etc\.|fuji\ pass\ benefits\ etc\.|fuji\ pass\ benefit\ provided!|fuji\ pass\ benefits\ provided!|fuji\ pass\ benefit\ as\ standard|fuji\ pass\ benefits\ as\ standard|fuji\ pass\ benefit\ included\ now|fuji\ pass\ benefits\ included\ now|fuji\ pass\ benefit\ included\ daily|fuji\ pass\ benefits\ included\ daily|fuji\ pass\ benefit\ included\ weekly|fuji\ pass\ benefits\ included\ weekly|fuji\ pass\ benefit\ included\ monthly|fuji\ pass\ benefits\ included\ monthly|fuji\ pass\ benefit\ included\ today|fuji\ pass\ benefits\ included\ today|fuji\ pass\ benefit\ provided\ now|fuji\ pass\ benefits\ provided\ now|fuji\ pass\ benefit\ provided\ daily|fuji\ pass\ benefits\ provided\ daily|fuji\ pass\ benefit\ provided\ today|fuji\ pass\ benefits\ provided\ today|a\ fuji\ pass\ benefit!|a\ fuji\ pass\ benefits!|the\ fuji\ pass\ benefit!|a\ fuji\ pass\ benefit\ included\ now|the\ fuji\ pass\ benefit\ included\ now|a\ fuji\ pass\ benefit\ etc|the\ fuji\ pass\ benefit\ etc|fuji\-pass\-benefit\ etc|fuji\-pass\-benefits\ etc|fuji\-pass\-benefit\ included\ now|fuji\-pass\-benefits\ included\ now|fuji\ pass\ benefit\ upon\ hire|fuji\ pass\ benefits\ upon\ hire|fuji\ pass\ benefit\ on\ hire|fuji\ pass\ benefits\ on\ hire|fuji\ pass\ benefit\ at\ hire|fuji\ pass\ benefits\ at\ hire|fuji\ pass\ benefit\ upon\ hiring|fuji\ pass\ benefits\ upon\ hiring|fuji\ pass\ benefit\ when\ hired|fuji\ pass\ benefits\ when\ hired|fuji\ pass\ benefit\ after\ hiring|fuji\ pass\ benefits\ after\ hiring|fuji\ pass\ benefit\ upon\ starting|fuji\ pass\ benefits\ upon\ starting|fuji\ pass\ benefit\ on\ starting|fuji\ pass\ benefits\ on\ starting|fuji\ pass\ benefit\ upon\ joining\ us|fuji\ pass\ benefits\ upon\ joining\ us|fuji\ pass\ benefit\ upon\ employment|fuji\ pass\ benefits\ upon\ employment|fuji\ pass\ benefit\ on\ employment|fuji\ pass\ benefits\ on\ employment|fuji\ pass\ benefit\ from\ hire|fuji\ pass\ benefits\ from\ hire|fuji\ pass\ benefit\ upon\ onboarding|fuji\ pass\ benefits\ upon\ onboarding|fuji\ pass\ benefit\ after\ onboarding|fuji\ pass\ benefits\ after\ onboarding|fuji\ pass\ benefit\ upon\ acceptance|fuji\ pass\ benefits\ upon\ acceptance|fuji\ pass\ benefit\ on\ acceptance|fuji\ pass\ benefits\ on\ acceptance|a\ fuji\ pass\ benefit\ upon\ hire|the\ fuji\ pass\ benefit\ upon\ hire|fuji\-pass\-benefit\ upon\ hire|fuji\-pass\-benefits\ upon\ hire|fuji\ pass\ benefit\ effective\ immediately|fuji\ pass\ benefits\ effective\ immediately|fuji\ pass\ benefit\ effective\ on\ hire|fuji\ pass\ benefits\ effective\ on\ hire|fuji\ pass\ benefit\ effective\ upon\ hire|fuji\ pass\ benefits\ effective\ upon\ hire|fuji\ pass\ benefit\ starting\ immediately|fuji\ pass\ benefits\ starting\ immediately|fuji\ pass\ benefit\ available\ immediately|fuji\ pass\ benefits\ available\ immediately|fuji\ pass\ benefit\ from\ the\ start|fuji\ pass\ benefits\ from\ the\ start|fuji\ pass\ benefit\ right\ away|fuji\ pass\ benefits\ right\ away|fuji\ pass\ benefit\ on\ day\ one|fuji\ pass\ benefits\ on\ day\ one|fuji\ pass\ benefit\ from\ your\ first\ day|fuji\ pass\ benefits\ from\ your\ first\ day|fuji\ pass\ benefit\ on\ your\ first\ day|fuji\ pass\ benefits\ on\ your\ first\ day|fuji\ pass\ benefit\ from\ your\ start\ date|fuji\ pass\ benefits\ from\ your\ start\ date|fuji\ pass\ benefit\ on\ your\ start\ date|fuji\ pass\ benefits\ on\ your\ start\ date|fuji\ pass\ benefit\ upon\ your\ start\ date|fuji\ pass\ benefits\ upon\ your\ start\ date|fuji\ pass\ benefit\ effective\ day\ one|fuji\ pass\ benefits\ effective\ day\ one|fuji\ pass\ benefit\ starting\ day\ 1|fuji\ pass\ benefits\ starting\ day\ 1|fuji\ pass\ benefit\ from\ the\ first\ day|fuji\ pass\ benefits\ from\ the\ first\ day|a\ fuji\ pass\ benefit\ effective\ immediately|the\ fuji\ pass\ benefit\ effective\ immediately|fuji\-pass\-benefit\ effective\ immediately|fuji\-pass\-benefits\ effective\ immediately|fuji\ pass\ benefit\ on\ request|fuji\ pass\ benefits\ on\ request|fuji\ pass\ benefit\ upon\ request|fuji\ pass\ benefits\ upon\ request|fuji\ pass\ benefit\ by\ request|fuji\ pass\ benefits\ by\ request|fuji\ pass\ benefit\ available\ on\ request|fuji\ pass\ benefits\ available\ on\ request|fuji\ pass\ benefit\ available\ upon\ request|fuji\ pass\ benefits\ available\ upon\ request|fuji\ pass\ benefit\ on\ demand|fuji\ pass\ benefits\ on\ demand|fuji\ pass\ benefit\ upon\ demand|fuji\ pass\ benefits\ upon\ demand|fuji\ pass\ benefit\ by\ demand|fuji\ pass\ benefits\ by\ demand|fuji\ pass\ benefit\ available\ on\ demand|fuji\ pass\ benefits\ available\ on\ demand|fuji\ pass\ benefit\ when\ requested|fuji\ pass\ benefits\ when\ requested|fuji\ pass\ benefit\ if\ requested|fuji\ pass\ benefits\ if\ requested|fuji\ pass\ benefit\ as\ requested|fuji\ pass\ benefits\ as\ requested|fuji\ pass\ benefit\ on\ application|fuji\ pass\ benefits\ on\ application|fuji\ pass\ benefit\ upon\ application|fuji\ pass\ benefits\ upon\ application|fuji\ pass\ benefit\ by\ application|fuji\ pass\ benefits\ by\ application|fuji\ pass\ benefit\ when\ you\ apply|fuji\ pass\ benefits\ when\ you\ apply|a\ fuji\ pass\ benefit\ on\ request|the\ fuji\ pass\ benefit\ on\ request|fuji\-pass\-benefit\ on\ request|fuji\-pass\-benefits\ on\ request|fuji\ pass\ benefit\ tax\-free|fuji\ pass\ benefits\ tax\-free|fuji\ pass\ benefit\ tax\ free|fuji\ pass\ benefits\ tax\ free|fuji\ pass\ benefit\ pre\-tax|fuji\ pass\ benefits\ pre\-tax|fuji\ pass\ benefit\ post\-tax|fuji\ pass\ benefits\ post\-tax|fuji\ pass\ benefit\ after\ tax|fuji\ pass\ benefits\ after\ tax|fuji\ pass\ benefit\ before\ tax|fuji\ pass\ benefits\ before\ tax|fuji\ pass\ benefit\ tax\ exempt|fuji\ pass\ benefits\ tax\ exempt|fuji\ pass\ benefit\ tax\-exempt|fuji\ pass\ benefits\ tax\-exempt|fuji\ pass\ benefit\ grossed\ up|fuji\ pass\ benefits\ grossed\ up|fuji\ pass\ benefit\ net\ of\ tax|fuji\ pass\ benefits\ net\ of\ tax|fuji\ pass\ benefit\ tax\ advantaged|fuji\ pass\ benefits\ tax\ advantaged|fuji\ pass\ benefit\ tax\-advantaged|fuji\ pass\ benefits\ tax\-advantaged|fuji\ pass\ benefit\ with\ tax\ relief|fuji\ pass\ benefits\ with\ tax\ relief|fuji\ pass\ benefit\ including\ tax\ relief|fuji\ pass\ benefits\ including\ tax\ relief|fuji\ pass\ benefit\ tax\ deductible|fuji\ pass\ benefits\ tax\ deductible|fuji\ pass\ benefit\ tax\-deductible|fuji\ pass\ benefits\ tax\-deductible|a\ fuji\ pass\ benefit\ tax\-free|the\ fuji\ pass\ benefit\ tax\-free|fuji\-pass\-benefit\ tax\-free|fuji\-pass\-benefits\ tax\-free|fuji\ pass\ benefit\ paid\ in\ cash|fuji\ pass\ benefits\ paid\ in\ cash|fuji\ pass\ benefit\ paid\ by\ card|fuji\ pass\ benefits\ paid\ by\ card|fuji\ pass\ benefit\ paid\ via\ payroll|fuji\ pass\ benefits\ paid\ via\ payroll|fuji\ pass\ benefit\ in\ cash|fuji\ pass\ benefits\ in\ cash|fuji\ pass\ benefit\ by\ cheque|fuji\ pass\ benefits\ by\ cheque|fuji\ pass\ benefit\ by\ check|fuji\ pass\ benefits\ by\ check|fuji\ pass\ benefit\ via\ bank\ transfer|fuji\ pass\ benefits\ via\ bank\ transfer|fuji\ pass\ benefit\ by\ bank\ transfer|fuji\ pass\ benefits\ by\ bank\ transfer|fuji\ pass\ benefit\ direct\ deposit|fuji\ pass\ benefits\ direct\ deposit|fuji\ pass\ benefit\ in\ advance|fuji\ pass\ benefits\ in\ advance|fuji\ pass\ benefit\ in\ arrears|fuji\ pass\ benefits\ in\ arrears|fuji\ pass\ benefit\ upfront|fuji\ pass\ benefits\ upfront|fuji\ pass\ benefit\ on\ payday|fuji\ pass\ benefits\ on\ payday|fuji\ pass\ benefit\ paid\ monthly|fuji\ pass\ benefits\ paid\ monthly|fuji\ pass\ benefit\ paid\ weekly|fuji\ pass\ benefits\ paid\ weekly|fuji\ pass\ benefit\ paid\ annually|fuji\ pass\ benefits\ paid\ annually|a\ fuji\ pass\ benefit\ paid\ in\ cash|the\ fuji\ pass\ benefit\ paid\ in\ cash|fuji\-pass\-benefit\ paid\ in\ cash|fuji\-pass\-benefits\ paid\ in\ cash|fuji\ pass\ benefit\ subject\ to\ approval|fuji\ pass\ benefits\ subject\ to\ approval|fuji\ pass\ benefit\ upon\ approval|fuji\ pass\ benefits\ upon\ approval|fuji\ pass\ benefit\ after\ approval|fuji\ pass\ benefits\ after\ approval|fuji\ pass\ benefit\ with\ manager\ approval|fuji\ pass\ benefits\ with\ manager\ approval|fuji\ pass\ benefit\ subject\ to\ eligibility|fuji\ pass\ benefits\ subject\ to\ eligibility|fuji\ pass\ benefit\ if\ eligible|fuji\ pass\ benefits\ if\ eligible|fuji\ pass\ benefit\ when\ eligible|fuji\ pass\ benefits\ when\ eligible|fuji\ pass\ benefit\ for\ eligible\ employees|fuji\ pass\ benefits\ for\ eligible\ employees|fuji\ pass\ benefit\ for\ eligible\ staff|fuji\ pass\ benefits\ for\ eligible\ staff|fuji\ pass\ benefit\ while\ supplies\ last|fuji\ pass\ benefits\ while\ supplies\ last|fuji\ pass\ benefit\ limited\ availability|fuji\ pass\ benefits\ limited\ availability|fuji\ pass\ benefit\ first\ come\ first\ served|fuji\ pass\ benefits\ first\ come\ first\ served|fuji\ pass\ benefit\ subject\ to\ change|fuji\ pass\ benefits\ subject\ to\ change|fuji\ pass\ benefit\ may\ change|fuji\ pass\ benefits\ may\ change|fuji\ pass\ benefit\ at\ company\ discretion|fuji\ pass\ benefits\ at\ company\ discretion|fuji\ pass\ benefit\ with\ approval|fuji\ pass\ benefits\ with\ approval|a\ fuji\ pass\ benefit\ subject\ to\ approval|the\ fuji\ pass\ benefit\ subject\ to\ approval|fuji\-pass\-benefit\ subject\ to\ approval|fuji\-pass\-benefits\ subject\ to\ approval|fuji\ pass\ benefit\ via\ payroll|fuji\ pass\ benefits\ via\ payroll|fuji\ pass\ benefit\ through\ payroll|fuji\ pass\ benefits\ through\ payroll|fuji\ pass\ benefit\ enrollment|fuji\ pass\ benefits\ enrollment|fuji\ pass\ benefit\ enrolment|fuji\ pass\ benefits\ enrolment|fuji\ pass\ benefit\ for\ households|fuji\ pass\ benefits\ for\ households|fuji\ pass\ benefit\ \(hybrid\)|fuji\ pass\ benefits\ \(hybrid\)|fuji\ pass\ benefits\ \(remote\)|fuji\ pass\ benefit\ \(onsite\)|fuji\ pass\ benefits\ \(onsite\)|fuji\ pass\ benefit\ payroll\ deduction|fuji\ pass\ benefits\ payroll\ deduction|competitive\ fuji\ pass\ benefit|competitive\ fuji\ pass\ benefits|a\ competitive\ fuji\ pass\ benefit|the\ competitive\ fuji\ pass\ benefit|fuji\-pass\-benefit\ via\ payroll|fuji\-pass\-benefits\ via\ payroll|fuji\-pass\-benefit\ enrollment|fuji\-pass\-benefits\ enrollment|competitive\ fuji\-pass\-benefit|competitive\ fuji\-pass\-benefits|fuji\ pass\ benefit\ via\ direct\ deposit|fuji\ pass\ benefits\ via\ direct\ deposit|fuji\ pass\ benefit\ through\ direct\ deposit|fuji\ pass\ benefits\ through\ direct\ deposit|fuji\ pass\ benefit\ upon\ enrollment|fuji\ pass\ benefits\ upon\ enrollment|fuji\ pass\ benefit\ on\ enrollment|fuji\ pass\ benefits\ on\ enrollment|fuji\ pass\ benefit\ \(full\-time\)|fuji\ pass\ benefits\ \(full\-time\)|fuji\ pass\ benefit\ \(part\-time\)|fuji\ pass\ benefits\ \(part\-time\)|an\ excellent\ fuji\ pass\ benefit|the\ excellent\ fuji\ pass\ benefit|fuji\-pass\-benefit\ via\ direct\ deposit|fuji\-pass\-benefits\ via\ direct\ deposit|fuji\-pass\-benefit\ upon\ enrollment|fuji\-pass\-benefits\ upon\ enrollment|fuji\ pass\ benefit\ for\ union\ members|fuji\ pass\ benefits\ for\ union\ members|fuji\ pass\ benefit\ for\ caregivers|fuji\ pass\ benefits\ for\ caregivers|fuji\ pass\ benefit\ for\ owners|fuji\ pass\ benefits\ for\ owners|fuji\ pass\ benefit\ for\ founders|fuji\ pass\ benefits\ for\ founders|fuji\ pass\ benefit\ for\ coordinators|fuji\ pass\ benefits\ for\ coordinators|fuji\ pass\ benefit\ for\ specialists|fuji\ pass\ benefits\ for\ specialists|fuji\ pass\ benefit\ for\ analysts|fuji\ pass\ benefits\ for\ analysts|fuji\ pass\ benefit\ for\ engineers|fuji\ pass\ benefits\ for\ engineers|fuji\ pass\ benefit\ for\ designers|fuji\ pass\ benefits\ for\ designers|fuji\ pass\ benefit\ for\ developers|fuji\ pass\ benefits\ for\ developers|fuji\ pass\ benefit\ for\ operators|fuji\ pass\ benefits\ for\ operators|fuji\ pass\ benefit\ for\ technicians|fuji\ pass\ benefits\ for\ technicians|fuji\ pass\ benefit\ for\ hourly\ workers|fuji\ pass\ benefits\ for\ hourly\ workers|fuji\ pass\ benefit\ for\ onsite\ workers|fuji\ pass\ benefits\ for\ onsite\ workers|fuji\ pass\ benefit\ is\ available|fuji\ pass\ benefit\ is\ offered|fuji\ pass\ benefits\ are\ available|fuji\ pass\ benefits\ are\ offered|comes\ with\ fuji\ pass\ benefit|comes\ with\ fuji\ pass\ benefits|fuji\ pass\ benefit\ 100\ dollars|fuji\ pass\ benefits\ 100\ dollars|fuji\ pass\ benefit\ \+\ more|fuji\ pass\ benefits\ \+\ more|free\ fuji\ pass\ benefit\ included|free\ fuji\ pass\ benefits\ included|free\ fuji\ pass\ benefit\ provided|free\ fuji\ pass\ benefits\ provided|free\ fuji\ pass\ benefit\ offered|free\ fuji\ pass\ benefits\ offered|free\ fuji\ pass\ benefit\ available|free\ fuji\ pass\ benefits\ available|monthly\ fuji\ pass\ benefit\ included|monthly\ fuji\ pass\ benefits\ included|monthly\ fuji\ pass\ benefit\ provided|monthly\ fuji\ pass\ benefits\ provided|monthly\ fuji\ pass\ benefit\ offered|monthly\ fuji\ pass\ benefits\ offered|monthly\ fuji\ pass\ benefit\ available|monthly\ fuji\ pass\ benefits\ available|fuji\ pass\ benefit\ for\ travel|fuji\ pass\ benefits\ for\ travel|fuji\ pass\ benefit\ for\ gym|fuji\ pass\ benefits\ for\ gym|fuji\ pass\ benefit\ for\ transport|fuji\ pass\ benefits\ for\ transport|fuji\ pass\ benefit\ for\ commuting|fuji\ pass\ benefits\ for\ commuting|fuji\ pass\ benefit\ for\ parking|fuji\ pass\ benefits\ for\ parking|fuji\ pass\ benefit\ for\ meals|fuji\ pass\ benefits\ for\ meals|fuji\ pass\ benefit\ for\ food|fuji\ pass\ benefits\ for\ food|fuji\ pass\ benefit\ for\ health|fuji\ pass\ benefits\ for\ health|fuji\ pass\ benefit\ for\ wellness|fuji\ pass\ benefits\ for\ wellness|fuji\ pass\ benefit\ for\ fitness|fuji\ pass\ benefits\ for\ fitness|fuji\ pass\ benefit\ for\ childcare|fuji\ pass\ benefits\ for\ childcare|fuji\ pass\ benefit\ for\ education|fuji\ pass\ benefits\ for\ education|fuji\ pass\ benefit\ offered\ to\ all|fuji\ pass\ benefits\ offered\ to\ all|fuji\ pass\ benefit\ offered\ to\ everyone|fuji\ pass\ benefits\ offered\ to\ everyone|fuji\ pass\ benefit\ offered\ to\ staff|fuji\ pass\ benefits\ offered\ to\ staff|fuji\ pass\ benefit\ offered\ to\ employees|fuji\ pass\ benefits\ offered\ to\ employees|fuji\ pass\ benefit\ offered\ to\ the\ team|fuji\ pass\ benefits\ offered\ to\ the\ team|fuji\ pass\ benefit\ provided\ to\ team|fuji\ pass\ benefits\ provided\ to\ team|fuji\ pass\ benefit\ provided\ to\ the\ team|fuji\ pass\ benefits\ provided\ to\ the\ team|fuji\ pass\ benefit\ provided\ to\ all|fuji\ pass\ benefits\ provided\ to\ all|fuji\ pass\ benefit\ provided\ to\ everyone|fuji\ pass\ benefits\ provided\ to\ everyone|fuji\ pass\ benefit\ compensation|fuji\ pass\ benefits\ compensation|fuji\ pass\ benefit\ of\ up\ to\ \$50|fuji\ pass\ benefits\ of\ up\ to\ \$50|fuji\ pass\ benefit\ of\ up\ to\ \$100|fuji\ pass\ benefits\ of\ up\ to\ \$100|fuji\ pass\ benefit\ of\ up\ to\ \$200|fuji\ pass\ benefits\ of\ up\ to\ \$200|fuji\ pass\ benefit\ of\ up\ to\ \$250|fuji\ pass\ benefits\ of\ up\ to\ \$250|fuji\ pass\ benefit\ of\ up\ to\ \$500|fuji\ pass\ benefits\ of\ up\ to\ \$500|fuji\ pass\ benefit\ —\ included|fuji\ pass\ benefits\ —\ included|fuji\ pass\ benefit:\ included|fuji\ pass\ benefits:\ included|fuji\ pass\ benefit\ —\ provided|fuji\ pass\ benefits\ —\ provided|fuji\ pass\ benefit:\ provided|fuji\ pass\ benefits:\ provided|\$25\ fuji\ pass\ benefit|\$25\ fuji\ pass\ benefits|\$50\ fuji\ pass\ benefit|\$50\ fuji\ pass\ benefits|\$75\ fuji\ pass\ benefit|\$75\ fuji\ pass\ benefits|\$100\ fuji\ pass\ benefit|\$100\ fuji\ pass\ benefits|\$150\ fuji\ pass\ benefit|\$150\ fuji\ pass\ benefits|fuji\ pass\ benefit\ vouchers|fuji\ pass\ benefits\ vouchers|fuji\ pass\ benefits\ credits|fuji\ pass\ benefit\ tickets|fuji\ pass\ benefits\ tickets|fuji\ pass\ benefit\ passes|fuji\ pass\ benefits\ passes|fuji\ pass\ benefit\ allowances|fuji\ pass\ benefits\ allowances|free\ fuji\ pass\ benefit\?|fuji\ pass\ benefit\ \(worth\ \$100\)\?|\(fuji\ pass\ benefit\ included\)|\(fuji\ pass\ benefits\ included\)|fuji\ pass\ benefit\ \$300|fuji\ pass\ benefits\ \$300|fuji\ pass\ benefit\ of\ up\ to\ \$300|fuji\ pass\ benefit\ worth\ \$300|fuji\ pass\ benefit\ on\ mondays|fuji\ pass\ benefit\ on\ tuesdays|fuji\ pass\ benefit\ on\ wednesdays|fuji\ pass\ benefit\ on\ thursdays|fuji\ pass\ benefit\ every\ monday|fuji\ pass\ benefit\ every\ tuesday|fuji\ pass\ benefit\ for\ full\ time\ staff|fuji\ pass\ benefit\ worth\ 50\ dollars|fuji\ pass\ benefit\ worth\ 75\ dollars|fuji\ pass\ benefit\ on\ top\ of\ salary|fuji\ pass\ benefit\ after\ two\ months|fuji\ pass\ benefit\ —\ available|fuji\ pass\ benefits\ —\ available|fuji\ pass\ benefit:\ available|fuji\ pass\ benefits:\ available|fuji\ pass\ benefit\ —\ offered|fuji\ pass\ benefits\ —\ offered|fuji\ pass\ benefit:\ offered|fuji\ pass\ benefits:\ offered|\$35\ fuji\ pass\ benefit|\$35\ fuji\ pass\ benefits|\$45\ fuji\ pass\ benefit|\$45\ fuji\ pass\ benefits|\$60\ fuji\ pass\ benefit|\$60\ fuji\ pass\ benefits|\$90\ fuji\ pass\ benefit|\$90\ fuji\ pass\ benefits|\$125\ fuji\ pass\ benefit|\$125\ fuji\ pass\ benefits|\$175\ fuji\ pass\ benefit|\$175\ fuji\ pass\ benefits|fuji\ pass\ benefit\ vouchers\ included|fuji\ pass\ benefit\ credits\ included|fuji\ pass\ benefit\ tickets\ included|fuji\ pass\ benefit\ passes\ included|fuji\ pass\ benefit\ allowances\ included|fuji\ pass\ benefit\ of\ up\ to\ \$450|fuji\ pass\ benefit\ on\ saturdays|fuji\ pass\ benefit\ on\ sundays|fuji\ pass\ benefit\ every\ wednesday|fuji\ pass\ benefit\ every\ thursday|fuji\ pass\ benefit\ for\ part\ time\ staff|fuji\ pass\ benefit\ worth\ 60\ dollars|fuji\ pass\ benefit\ worth\ 90\ dollars|fuji\ pass\ benefit\ on\ top\ of\ wages|fuji\ pass\ benefit\ after\ four\ months|fuji\ pass\ benefit\ after\ five\ months)[.!)]?$/.test(x));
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
