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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:jig\ allowance\ benefit|jig\ allowance\ benefit\ program|jig\ allowance\ provided\ benefit|jig\ allowance\ allowance\ benefit|jig\ allowance\ stipend\ benefit|jig\ allowance\ coverage\ benefit|jig\ allowance\ perk\ benefit\ program|jig\ allowance\ access\ benefit\ program|jig\ allowance\ benefit\ provided|employee\ jig\ allowance\ benefit|jig\ allowance\ benefit\ program\ provided|jig\ allowance\ benefits|jig\ allowance\ benefit\ included|jig\ allowance\ benefit\ package|includes\ jig\ allowance\ benefit|free\ jig\ allowance\ benefit|jig\ allowance\ benefit\-program|jig\-allowance\ benefit\-program|jig\ allowance\ benefit\ plan|jig\ allowance\ benefit\ offered|jig\ allowance\ benefits\ program|jig\ allowance\-benefit|jig\-allowance\ benefit|jig\-allowance\-benefit|jig\ allowance\-benefit\ program|jig\ allowance\ benefits\ package|employee\ jig\ allowance\ benefits|jig\ allowance\ benefits\ included|jig\-allowance\ benefits|jig\ allowance\ benefits\ plan|jig\ allowance\ benefits\ offered|includes\ jig\ allowance\ benefits|free\ jig\ allowance\ benefits|a\ jig\ allowance\ benefit|the\ jig\ allowance\ benefit|\(jig\ allowance\ benefit\)|jig\ allowance\ benefit\?|jig\ allowance\ benefit:|jig\ allowance\ benefits\ program\ provided|jig–allowance\ benefit|a\ jig\ allowance\ benefits|the\ jig\ allowance\ benefits|free\ jig\ allowance\ benefits\ program|includes\ jig\ allowance\ benefit\ program|free\ jig\ allowance\ benefit\ program|jig\ allowance\ benefit\ available|jig\ allowance\ benefits\ available|employee\ jig\ allowance\ benefits\ program|our\ jig\ allowance\ benefit|with\ jig\ allowance\ benefit|jig\ allowance–benefit|jig\ allowance\ benefit\ for\ employees|jig\ allowance\ benefits\ for\ employees|jig\ allowance\ benefit\ for\ all\ employees|jig\ allowance\ benefits\ for\ all\ employees|jig\ allowance\ benefit\ for\ staff|jig\ allowance\ benefits\ for\ staff|jig\ allowance\ benefit\ for\ all\ staff|jig\ allowance\ benefits\ for\ all\ staff|jig—allowance\ benefit|jig\ allowance—benefit|jig—allowance\ benefits|jig\ allowance—benefits|jig–allowance\ benefits|jig\ allowance–benefits|jig\ allowance\-benefits|jig\-allowance\-benefits|jig\ allowance\-benefits\ program|jig\-allowance\ benefits\ program|jig\-allowance\ benefit\ program|jig\-allowance\ benefit\ plan|jig\-allowance\ benefits\ plan|jig\ allowance\ benefit\ programs|jig\ allowance\ benefits\ programs|jig\ allowance\ benefits\-program|jig–allowance\ benefit\ program|jig—allowance\ benefit\ program|a\ jig\ allowance\ benefit\ program|the\ jig\ allowance\ benefit\ program|a\ jig\ allowance\ benefits\ program|jig–allowance–benefit|jig–allowance–benefits|jig—allowance—benefit|jig\ allowance\ benefit\ for\ team|jig\ allowance\ benefits\ for\ team|jig\ allowance\ benefit\ for\ the\ team|jig\ allowance\ benefits\ for\ the\ team|including\ jig\ allowance\ benefit|including\ jig\ allowance\ benefits|includes\ a\ jig\ allowance\ benefit|includes\ the\ jig\ allowance\ benefit|including\ a\ jig\ allowance\ benefit|including\ the\ jig\ allowance\ benefit|your\ jig\ allowance\ benefit|jig\ allowance\ benefit\ packages|jig\ allowance\ benefit\ plans|jig\ allowance\ benefits\ packages|jig\ allowance\ benefits\ plans|jig\ allowance\ benefit\ for\ everyone|jig\ allowance\ benefits\ for\ everyone|jig\ allowance\ benefit\ for\ members|jig\ allowance\ benefit\ for\ workers|jig—allowance—benefits|jig\ allowance\ benefit\ for\ team\ members|jig\ allowance\ benefits\ for\ team\ members|jig\ allowance\ benefit\ for\ colleagues|jig\ allowance\ benefits\ for\ colleagues|jig\ allowance\ benefit\ for\ teammates|jig\ allowance\ benefits\ for\ teammates|jig\ allowance\ benefits\ for\ workers|jig\ allowance\ benefit\ for\ all\ workers|jig\ allowance\ benefit\ for\ personnel|jig\ allowance\ benefits\ for\ personnel|jig\ allowance\ benefits\ for\ all\ workers|jig\ allowance\ benefit\ for\ all\ colleagues|jig\ allowance\ benefit\ for\ all\ teammates|jig\ allowance\ benefits\ for\ all\ teammates|jig\ allowance\ benefit\ for\ all\ personnel|jig\ allowance\ benefits\ for\ all\ personnel|jig\ allowance\ benefits\ for\ all\ members|jig\ allowance\ benefit\ for\ all\ members|jig\ allowance\ benefit\ program\ for\ employees|jig\ allowance\ benefits\ program\ for\ employees|jig\ allowance\ benefit\ plan\ for\ staff|jig\ allowance\ benefits\ plan\ for\ staff|jig\ allowance\ benefit\ program\ for\ staff|jig\ allowance\ benefit\ plan\ for\ employees|jig\ allowance\ benefits\ program\ for\ staff|jig\ allowance\ benefits\ plan\ for\ employees|jig\ allowance\ benefit\ for\ our\ staff|jig\ allowance\ benefits\ for\ our\ staff|jig\ allowance\ benefit\ for\ our\ team|jig\ allowance\ benefits\ for\ our\ team|jig\ allowance\ benefit\ for\ our\ employees|employee\ jig\ allowance\ benefit\ program|employee\ jig\ allowance\ benefit\ plan|employees\ jig\ allowance\ benefit\ program|staff\ jig\ allowance\ benefit\ program|monthly\ jig\ allowance\ benefit|monthly\ jig\ allowance\ benefits|monthly\ jig\ allowance\ benefit\ program|monthly\ jig\ allowance\ benefits\ program|monthly\ jig\ allowance\ benefit\ plan|monthly\ jig\ allowance\ benefits\ plan|free\ jig\ allowance\ benefit\ plan|free\ jig\ allowance\ benefits\ plan|jig\ allowance\ benefit\ plan\ provided|jig\ allowance\ benefits\ plan\ provided|jig\ allowance\ benefit\ package\ provided|our\ jig\ allowance\ benefits|jig\-allowance\ benefit\ for\ staff|jig\-allowance\ benefits\ for\ staff|jig\-allowance\ benefit\ for\ employees|jig\-allowance\ benefit\ for\ team|jig\-allowance\ benefit\ for\ all\ employees|jig\-allowance\ benefit\ for\ all\ staff|jig\ allowance\ benefit\ for\ contractors|jig\ allowance\ benefits\ for\ contractors|jig\ allowance\ benefit\ scheme|jig\ allowance\ benefits\ scheme|a\ jig\-allowance\-benefit|a\ jig\-allowance\ benefit|a\ jig\ allowance\-benefit|the\ jig\-allowance\-benefit|the\ jig\-allowance\ benefits|the\ jig\ allowance\-benefits|the\ jig\-allowance\-benefits|jig\-allowance\ benefits\ programs|jig\-allowance\-benefits\ programs|jig\ allowance\-benefits\ programs|annual\ jig\ allowance\ benefit|annual\ jig\ allowance\ benefits|annual\ jig\ allowance\ benefit\ program|annual\ jig\ allowance\ benefit\ plan|jig\ allowance\ benefit\ for\ interns|jig\ allowance\ benefits\ for\ interns|jig\ allowance\ benefit\ program\ for\ interns|generous\ jig\ allowance\ benefit|generous\ jig\ allowance\ benefits|jig\ allowance\ benefit\ for\ you|jig\ allowance\ benefits\ for\ you|with\ a\ jig\ allowance\ benefit|with\ a\ jig\ allowance\ benefits|jig\ allowance\ benefit\ program\ for\ team|jig\ allowance\ benefits\ program\ for\ team|jig\ allowance\ benefit\ plan\ for\ team|jig\ allowance\ benefits\ plan\ for\ team|jig\ allowance\ benefit\ program\ for\ the\ team|jig\ allowance\ benefit\ plan\ for\ the\ team|jig\ allowance\ benefit\ program\ for\ our\ team|jig\ allowance\ benefit\ plan\ for\ our\ team|jig\ allowance\ benefit\ package\ for\ team|jig\ allowance\ benefits\ package\ for\ team|jig\ allowance\ benefit\ programs\ for\ team|jig\ allowance\ benefit\ plans\ for\ team|jig\ allowance\ benefit\ for\ new\ hires|jig\ allowance\ benefits\ for\ new\ hires|jig\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ jig\ allowance\ benefit|quarterly\ jig\ allowance\ benefits|quarterly\ jig\ allowance\ benefit\ program|quarterly\ jig\ allowance\ benefit\ plan|jig\ allowances\ benefit|jig\ allowances\ benefits|jig\ allowance\ benefit\ monthly|jig\ allowance\ benefits\ monthly|wellness\ jig\ allowance\ benefit|jig\ allowance\ benefit\.\.\.|jig\ allowance\ benefit\ program\ for\ all\ employees|jig\ allowance\ benefit\ plan\ for\ all\ staff|jig\ allowance\ benefit\ package\ for\ employees|jig\ allowance\ benefit\ program\ for\ contractors|jig\ allowance\ benefit\ scheme\ for\ employees|jig\ allowance\ benefit\ for\ all\ team\ members|jig\ allowance\ benefit\ available\ for\ employees|jig\ allowance\ benefit\ included\ for\ staff|jig\ allowance\ benefit\ stipend|jig\ allowance\ benefit\ of\ \$100|jig\ allowance\ benefits\ program\ for\ all\ employees|jig\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ jig\ allowance\ benefit|free\ monthly\ jig\ allowance\ benefits|monthly\ free\ jig\ allowance\ benefit|free\ weekly\ jig\ allowance\ benefit|free\ annual\ jig\ allowance\ benefit|free\ quarterly\ jig\ allowance\ benefit|weekly\ jig\ allowance\ benefit|weekly\ jig\ allowance\ benefits|daily\ jig\ allowance\ benefit|daily\ jig\ allowance\ benefits|generous\ jig\ allowance\ benefit\ program|generous\ jig\ allowance\ benefits\ program|generous\ jig\ allowance\ benefit\ plan|generous\ jig\ allowance\ benefit\ package|monthly\ jig\ allowance\ benefit\ package|monthly\ jig\ allowance\ benefits\ package|annual\ jig\ allowance\ benefit\ package|quarterly\ jig\ allowance\ benefit\ package|weekly\ jig\ allowance\ benefit\ package|monthly\ jig\ allowance\ stipend\ benefit|jig\ allowance\ benefit\ entitlement|jig\ allowance\ benefits\ entitlement|jig\ allowance\ benefit\ offer|jig\ allowance\ benefits\ offer|jig\ allowance\ benefit\ perk|jig\ allowance\ benefits\ perk|jig\ allowance\ benefit\ available\ for\ staff|jig\ allowance\ benefit\ \(included\)|jig\ allowance\ benefits\ \(included\)|free\ jig\ allowance\ benefit\ for\ staff|free\ jig\ allowance\ benefits\ for\ staff|free\ jig\ allowance\ benefit\ for\ employees|free\ jig\ allowance\ benefits\ for\ employees|free\ jig\ allowance\ benefit\ for\ team|free\ jig\ allowance\ benefit\ for\ all\ staff|free\ jig\ allowance\ benefit\ for\ our\ staff|free\ jig\ allowance\ benefit\ for\ our\ team|our\ jig\ allowance\ benefit\ program|our\ jig\ allowance\ benefits\ program|our\ jig\ allowance\ benefit\ plan|our\ jig\ allowance\ benefits\ plan|our\ jig\ allowance\ benefit\ package|our\ jig\ allowance\ benefits\ package|your\ jig\ allowance\ benefit\ program|your\ jig\ allowance\ benefit\ plan|jig\ allowance\ benefit\ for\ remote\ staff|jig\ allowance\ benefits\ for\ remote\ staff|jig\ allowance\ benefit\ for\ remote\ employees|jig\ allowance\ benefits\ for\ remote\ employees|jig\ allowance\ benefit\ for\ remote\ team|jig\ allowance\ benefit\ for\ remote\ workers|jig\ allowance\ benefit\ for\ remote\ team\ members|remote\ jig\ allowance\ benefit|remote\ jig\ allowance\ benefits|remote\ jig\ allowance\ benefit\ program|jig\ allowance\ benefit\ for\ hybrid\ staff|jig\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ jig\ allowance\ benefit|jig\ allowance\ benefit\ for\ on\-site\ staff|staff\ jig\ allowance\ benefit|staff\ jig\ allowance\ benefits|jig\ allowance\ benefit\ schemes|jig\ allowance\ benefits\ schemes|jig\ allowance\ benefit\ of\ \$50|jig\ allowance\ benefits\ of\ \$50|jig\ allowance\ benefit\ of\ \$25|jig\ allowance\ benefit\ of\ \$200|monthly\ free\ jig\ allowance\ benefits|free\ monthly\ jig\ allowance\ benefit\ program|with\ jig\ allowance\ benefits|with\ the\ jig\ allowance\ benefit|with\ the\ jig\ allowance\ benefits|our\ jig\ allowance\ benefit\ for\ staff|our\ jig\ allowance\ benefits\ for\ staff|our\ jig\ allowance\ benefit\ for\ employees|our\ jig\ allowance\ benefit\ for\ team|your\ jig\ allowance\ benefit\ for\ staff|jig\ allowance\ benefits\ provided|jig\ allowance\ benefit\ provided\ for\ staff|weekly\ jig\ allowance\ benefit\ program|weekly\ jig\ allowance\ benefits\ program|weekly\ jig\ allowance\ benefit\ plan|daily\ jig\ allowance\ benefit\ program|jig\ allowance\ benefit\ for\ part\-timers|jig\ allowance\ benefits\ for\ part\-timers|jig\ allowance\ benefit\ for\ part\-time\ staff|jig\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ jig\ allowance\ benefit|complimentary\ jig\ allowance\ benefits|jig\ allowance\ benefit\ for\ vendors|jig\ allowance\ benefits\ for\ vendors|jig\ allowance\ benefit\ onsite|jig\ allowance\ benefits\ onsite|jig\ allowance\ benefit\ on\-site|jig\ allowance\ benefit\ for\ seasonal\ staff|jig\ allowance\ benefits\ for\ seasonal\ staff|jig\ allowance\ benefit\ for\ temporary\ staff|jig\ allowance\ benefits\ for\ temporary\ staff|jig\ allowance\ benefit\ for\ contract\ staff|jig\ allowance\ benefits\ for\ contract\ staff|jig\ allowance\ benefits\ for\ on\-site\ staff|jig\ allowance\ benefits\ for\ on\-site\ employees|jig\ allowance\ benefits\ for\ hybrid\ staff|jig\ allowance\ benefits\ for\ hybrid\ employees|jig\ allowance\ benefit\ for\ hybrid\ team|jig\ allowance\ benefits\ for\ hybrid\ team|jig\ allowance\ benefits\ for\ remote\ workers|jig\ allowance\ benefit\ for\ on\-site\ team|jig\ allowance\ benefits\ for\ on\-site\ team|jig\ allowance\ benefit\ for\ on\-site\ workers|jig\ allowance\ benefits\ for\ on\-site\ workers|jig\ allowance\ benefit\ included\ for\ everyone|jig\ allowance\ benefits\ included\ for\ everyone|jig\ allowance\ benefit\ \(free\)|jig\ allowance\ benefits\ \(free\)|jig\ allowance\ benefit\ for\ seasonal\ employees|jig\ allowance\ benefit\ for\ temporary\ employees|seasonal\ jig\ allowance\ benefit|temporary\ jig\ allowance\ benefit|jig\ allowance\ benefit\ for\ seasonal\ workers|jig\ allowance\ benefits\ for\ seasonal\ workers|jig\ allowance\ benefit\ for\ contract\ workers|jig\ allowance\ benefits\ for\ contract\ workers|jig\ allowance\ benefit\ for\ hybrid\ workers|jig\ allowance\ benefits\ for\ hybrid\ workers|jig\ allowance\ benefit\ options|jig\ allowance\ benefits\ options|jig\ allowance\ benefit\ option|jig\ allowance\ benefit\ for\ volunteers|jig\ allowance\ benefits\ for\ volunteers|jig\ allowance\ benefits\?|jig\ allowance\ benefits:|jig\ allowance\ benefits\.|jig\ allowance\ benefits!|jig\ allowance\ benefits\)|jig\ allowance\ benefit\ included\ for\ all|employees\ jig\ allowance\ benefit|employees\ jig\ allowance\ benefits|a\ jig\ allowance\ benefit\ for\ employees|a\ jig\ allowance\ benefit\ for\ staff|the\ jig\ allowance\ benefit\ for\ employees|the\ jig\ allowance\ benefit\ for\ staff|jig\ allowance\ benefit\ for\ the\ whole\ team|jig\ allowance\ benefits\ for\ the\ whole\ team|jig\ allowance\ benefit\ for\ everybody|jig\ allowance\ benefits\ for\ everybody|paid\ jig\ allowance\ benefit|paid\ jig\ allowance\ benefits|jig\ allowance\ benefit\ reimbursement|jig\ allowance\ benefits\ reimbursement|jig\ allowance\ benefit\ for\ new\ staff|jig\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ jig\ allowance\ benefit|includes\ generous\ jig\ allowance\ benefit|jig\ allowance\ benefit\ for\ new\ employees|jig\ allowance\ benefits\ for\ new\ employees|jig\ allowance\ benefit\ for\ all|jig\ allowance\ benefits\ for\ all|jig\ allowance\ benefit\ for\ the\ staff|jig\ allowance\ benefits\ for\ the\ staff|jig\ allowance\ benefit\ for\ the\ employees|jig\ allowance\ benefits\ for\ the\ employees|jig\ allowance\ benefit\ for\ people|jig\ allowance\ benefits\ for\ people|jig\ allowance\ benefit\ for\ the\ office|jig\ allowance\ benefits\ for\ the\ office|offers\ jig\ allowance\ benefit|offers\ jig\ allowance\ benefits|jig\ allowance\ benefit\ at\ no\ cost|jig\ allowance\ benefits\ at\ no\ cost|jig\ allowance\ benefit\ annually|jig\ allowance\ benefits\ annually|jig\ allowance\ benefit\ yearly|jig\ allowance\ benefits\ yearly|jig\ allowance\ benefit\ for\ staff\ members|jig\ allowance\ benefits\ for\ staff\ members|jig\ allowance\ benefit\ of\ \$75|jig\ allowance\ benefit\ of\ \$150|jig\ allowance\ benefit\ of\ \$1000|yearly\ jig\ allowance\ benefit|yearly\ jig\ allowance\ benefits|we\ offer\ a\ jig\ allowance\ benefit|we\ offer\ jig\ allowance\ benefit|jig\ allowance\ benefit\ applies|jig\ allowance\ benefits\ apply|jig\ allowance\ benefit\ eligibility|jig\ allowance\ benefits\ eligibility|jig\ allowance\ benefit\ for\ freelancers|jig\ allowance\ benefits\ for\ freelancers|jig\ allowance\ benefit\ for\ gig\ workers|jig\ allowance\ benefit\ for\ shift\ workers|jig\ allowance\ benefit\ for\ night\ staff|jig\ allowance\ benefit\ for\ weekend\ staff|jig\ allowance\ benefit\ for\ hourly\ staff|jig\ allowance\ benefit\ for\ managers|jig\ allowance\ benefit\ for\ directors|jig\ allowance\ benefit\ for\ drivers|jig\ allowance\ benefit\ for\ nurses|jig\ allowance\ benefit\ for\ trainees|jig\ allowance\ benefit\ for\ part\-time\ workers|jig\ allowance\ benefits\ for\ part\-time\ workers|jig\ allowance\ benefit\ for\ full\-time\ workers|jig\ allowance\ benefits\ for\ full\-time\ workers|jig\ allowance\ benefit\ for\ our\ contractors|jig\ allowance\ benefits\ for\ our\ contractors|jig\ allowance\ benefit\ of\ \$250|jig\ allowance\ benefit\ of\ \$300|jig\ allowance\ benefit\ worth\ \$100|jig\ allowance\ benefit\ worth\ \$500|jig\ allowance\ benefit\ up\ to\ \$100|jig\ allowance\ benefits\ up\ to\ \$100|jig\ allowance\ benefit\ \(monthly\)|jig\ allowance\ benefits\ \(monthly\)|jig\ allowance\ benefit\ \(remote\)|jig\ allowance\ benefit\ \(for\ employees\)|jig\ allowance\ benefit\ subsidy|jig\ allowance\ benefit\ discount|jig\ allowance\ benefit\ voucher|subsidized\ jig\ allowance\ benefit|subsidized\ jig\ allowance\ benefits|company\ jig\ allowance\ benefit|company\ jig\ allowance\ benefits|jig\ allowance\ benefit\ –\ program|jig\ allowance\ benefit\ –\ included|jig\ allowance\ benefit!!|jig\ allowance\ benefits!!|jig\ allowance\ benefit!\?|jig\ allowance\ benefit\ for\ students|jig\ allowance\ benefits\ for\ students|jig\ allowance\ benefit\ for\ learners|jig\ allowance\ benefits\ for\ learners|jig\ allowance\ benefit\ for\ pupils|jig\ allowance\ benefit\ for\ teachers|jig\ allowance\ benefit\ for\ parents|jig\ allowance\ benefit\ for\ graduates|jig\ allowance\ benefit\ for\ alumni|jig\ allowance\ benefit\ for\ a\ student|student\ jig\ allowance\ benefit|student\ jig\ allowance\ benefits|jig\ allowance\ benefit\ credit|jig\ allowance\ benefits\ credit|jig\ allowance\ benefit\ credits|jig\ allowance\ benefit\ worth\ \$250|jig\ allowance\ benefits\ worth\ \$250|jig\ allowance\ benefit\ worth\ \$50|jig\ allowance\ benefit\ worth\ \$200|jig\ allowance\ benefit\ worth\ \$75|jig\ allowance\ benefit\ worth\ \$150|jig\ allowance\ benefit\ of\ \$500|jig\ allowance\ benefits\ of\ \$500|jig\ allowance\ benefit\ up\ to\ \$250|jig\ allowance\ benefits\ up\ to\ \$250|jig\ allowance\ benefit\ allowance|jig\ allowance\ benefits\ allowance|jig\ allowance\ benefit\ cashback|jig\ allowance\ benefit\ rebate|jig\ allowance\ benefit\ refund|jig\ allowance\ benefit\-programs|jig\ allowance\ benefits\-programs|jig\ allowance\ benefit\-plans|jig\ allowance\ benefit\-packages|jig\ allowance\ benefit–program|jig\ allowance\ benefit–programs|jig\ allowance\ benefit–plan|jig\ allowance\ benefit–plans|jig\ allowance\ benefit–package|jig\ allowance\ benefit–packages|jig\ allowance\ benefits–program|jig\ allowance\ benefits–programs|jig\ allowance\ benefit—program|jig\ allowance\ benefit—programs|jig\ allowance\ benefit—plan|jig\ allowance\ benefit—package|jig\ allowance\ benefit\ \(staff\)|jig\ allowance\ benefits\ \(staff\)|jig\ allowance\ benefit\ \(employees\)|jig\ allowance\ benefit\ \(team\)|jig\ allowance\ benefit\ \(all\ staff\)|jig\ allowance\ benefit\ \(everyone\)|jig\ allowance\ benefit\ \(for\ staff\)|no\ jig\ allowance\ benefit|no\ jig\ allowance\ benefits|jig\ allowance\ benefit\ policy|jig\ allowance\ benefits\ policy|jig\ allowance\ benefit\ policies|jig\ allowance\ benefits–plan|jig\ allowance\ benefits–plans|jig\ allowance\ benefits–package|jig\ allowance\ benefits–packages|jig\ allowance\ benefits—program|jig\ allowance\ benefits—programs|jig\ allowance\ benefits—plan|jig\ allowance\ benefits—plans|jig\ allowance\ benefits—package|jig\ allowance\ benefits—packages|jig\ allowance\ benefit—plans|jig\ allowance\ benefit—packages|jig\ allowance\ benefit\-perk|jig\ allowance\ benefit\-perks|jig\ allowance\ benefits\-perk|jig\ allowance\ benefit\-scheme|jig\ allowance\ benefit\-schemes|jig\ allowance\ benefit\-option|jig\ allowance\ benefit\-options|jig\ allowance\ benefit\-policy|jig\ allowance\ benefit\-policies|jig\ allowance\ benefit\-entitlement|jig\ allowance\ benefit\-reimbursement|jig\ allowance\ benefit\-stipend|jig\ allowance\ benefit\-allowance|a\ jig\ allowance\ benefit\ plan|a\ jig\ allowance\ benefit\ plans|a\ jig\ allowance\ benefit\ package|a\ jig\ allowance\ benefit\ packages|a\ jig\ allowance\ benefits\ plan|a\ jig\ allowance\ benefits\ package|a\ jig\ allowance\ benefit\ perk|a\ jig\ allowance\ benefit\ scheme|a\ jig\ allowance\ benefit\ policy|the\ jig\ allowance\ benefit\ plan|the\ jig\ allowance\ benefit\ package|the\ jig\ allowance\ benefits\ plan|the\ jig\ allowance\ benefits\ package|the\ jig\ allowance\ benefit\ perk|the\ jig\ allowance\ benefit\ scheme|jig\ allowance\ benefit\ today|jig\ allowance\ benefits\ today|jig\ allowance\ benefit\ now|jig\ allowance\ benefits\ now|jig\ allowance\ benefit\ plan\ today|jig\ allowance\ benefit\ program\ today|jig\ allowance\ benefit\ of\ \$400|jig\ allowance\ benefits\ of\ \$400|jig\ allowance\ benefit\ worth\ \$400|jig\ allowance\ benefits\ worth\ \$400|jig\ allowance\ benefit\ up\ to\ \$400|jig\ allowance\ benefits\ up\ to\ \$400|jig\ allowance\ benefit\ of\ \$600|jig\ allowance\ benefits\ of\ \$600|jig\ allowance\ benefit\ worth\ \$600|jig\ allowance\ benefits\ worth\ \$600|jig\ allowance\ benefit\ up\ to\ \$600|jig\ allowance\ benefits\ up\ to\ \$600|jig\ allowance\ benefit\ of\ \$800|jig\ allowance\ benefits\ of\ \$800|jig\ allowance\ benefit\ worth\ \$800|jig\ allowance\ benefits\ worth\ \$800|jig\ allowance\ benefit\ up\ to\ \$800|jig\ allowance\ benefits\ up\ to\ \$800|jig\ allowance\ benefit\ for\ dads|jig\ allowance\ benefits\ for\ dads|jig\ allowance\ benefit\ for\ fathers|jig\ allowance\ benefits\ for\ fathers|jig\ allowance\ benefits\ for\ parents|jig\ allowance\ benefit\ for\ crew|jig\ allowance\ benefits\ for\ crew|jig\ allowance\ benefit\ for\ aides|jig\ allowance\ benefits\ for\ aides|jig\ allowance\ benefit\ for\ temps|jig\ allowance\ benefits\ for\ temps|jig\ allowance\ benefit\ for\ helpers|jig\ allowance\ benefits\ for\ helpers|jig\ allowance\ benefit\ for\ apprentices|jig\ allowance\ benefits\ for\ apprentices|jig\ allowance\ benefit\ for\ applicants|jig\ allowance\ benefits\ for\ applicants|jig\ allowance\ benefit\ for\ candidates|jig\ allowance\ benefits\ for\ candidates|jig\ allowance\ benefit\ for\ executives|jig\ allowance\ benefits\ for\ executives|jig\ allowance\ benefit\ bonus|jig\ allowance\ benefits\ bonus|jig\ allowance\ benefit\ grant|jig\ allowance\ benefits\ grant|jig\ allowance\ benefit\ points|jig\ allowance\ benefits\ points|jig\ allowance\ benefit\ reward|jig\ allowance\ benefits\ reward|jig\ allowance\ benefit\ coverage|jig\ allowance\ benefits\ coverage|jig\ allowance\ benefit\ fund|jig\ allowance\ benefits\ fund|jig\ allowance\ benefit\ support|jig\ allowance\ benefits\ support|additional\ jig\ allowance\ benefit|additional\ jig\ allowance\ benefits|extra\ jig\ allowance\ benefit|extra\ jig\ allowance\ benefits|jig\ allowance\ benefit\ \$400|jig\ allowance\ benefits\ \$400|jig\ allowance\ benefit\ \$600|jig\ allowance\ benefits\ \$600|jig\ allowance\ benefit\ \$800|jig\ allowance\ benefits\ \$800|jig\ allowance\ benefit\ \$900|jig\ allowance\ benefits\ \$900|jig\ allowance\ benefit\ of\ \$900|jig\ allowance\ benefits\ of\ \$900|jig\ allowance\ benefit\ worth\ \$900|jig\ allowance\ benefits\ worth\ \$900|jig\ allowance\ benefit\ up\ to\ \$900|jig\ allowance\ benefits\ up\ to\ \$900|jig\ allowance\ benefit\ for\ moms|jig\ allowance\ benefits\ for\ moms|jig\ allowance\ benefit\ for\ mothers|jig\ allowance\ benefits\ for\ mothers|jig\ allowance\ benefit\ for\ kids|jig\ allowance\ benefits\ for\ kids|jig\ allowance\ benefit\ for\ children|jig\ allowance\ benefits\ for\ children|jig\ allowance\ benefit\ for\ seniors|jig\ allowance\ benefits\ for\ seniors|jig\ allowance\ benefit\ for\ retirees|jig\ allowance\ benefits\ for\ retirees|jig\ allowance\ benefit\ for\ veterans|jig\ allowance\ benefits\ for\ veterans|jig\ allowance\ benefit\ for\ spouses|jig\ allowance\ benefits\ for\ spouses|jig\ allowance\ benefit\ for\ partners|jig\ allowance\ benefits\ for\ partners|jig\ allowance\ benefit\ for\ families|jig\ allowance\ benefits\ for\ families|jig\ allowance\ benefit\ for\ dependents|jig\ allowance\ benefits\ for\ dependents|jig\ allowance\ benefit\ card|jig\ allowance\ benefits\ card|jig\ allowance\ benefit\ pass|jig\ allowance\ benefits\ pass|jig\ allowance\ benefit\ access|jig\ allowance\ benefits\ access|jig\ allowance\ benefit\ entry|jig\ allowance\ benefits\ entry|jig\ allowance\ benefit\ \$1000|jig\ allowance\ benefits\ \$1000|jig\ allowance\ benefit\ worth\ \$1000|jig\ allowance\ benefits\ worth\ \$1000|jig\ allowance\ benefit\ up\ to\ \$1000|jig\ allowance\ benefits\ up\ to\ \$1000|jig\ allowance\ benefit\ \$125|jig\ allowance\ benefits\ \$125|jig\ allowance\ benefit\ \$175|jig\ allowance\ benefits\ \$175|jig\ allowance\ benefit\ for\ grandparents|jig\ allowance\ benefits\ for\ grandparents|jig\ allowance\ benefit\ for\ toddlers|jig\ allowance\ benefits\ for\ toddlers|jig\ allowance\ benefit\ for\ infants|jig\ allowance\ benefits\ for\ infants|jig\ allowance\ benefit\ for\ babies|jig\ allowance\ benefits\ for\ babies|jig\ allowance\ benefit\ for\ teens|jig\ allowance\ benefits\ for\ teens|jig\ allowance\ benefit\ for\ teenagers|jig\ allowance\ benefits\ for\ teenagers|jig\ allowance\ benefit\ for\ adults|jig\ allowance\ benefits\ for\ adults|jig\ allowance\ benefit\ for\ women|jig\ allowance\ benefits\ for\ women|jig\ allowance\ benefit\ for\ men|jig\ allowance\ benefits\ for\ men|jig\ allowance\ benefit\ for\ girls|jig\ allowance\ benefits\ for\ girls|jig\ allowance\ benefit\ for\ boys|jig\ allowance\ benefits\ for\ boys|jig\ allowance\ benefit\ ticket|jig\ allowance\ benefits\ ticket|jig\ allowance\ benefits\ voucher|jig\ allowance\ benefit\ membership|jig\ allowance\ benefits\ membership|jig\ allowance\ benefit\ subscription|jig\ allowance\ benefits\ subscription|jig\ allowance\ benefit\ \$1500|jig\ allowance\ benefits\ \$1500|jig\ allowance\ benefit\ worth\ \$1500|jig\ allowance\ benefits\ worth\ \$1500|jig\ allowance\ benefit\ up\ to\ \$1500|jig\ allowance\ benefits\ up\ to\ \$1500|jig\ allowance\ benefit\ \$225|jig\ allowance\ benefits\ \$225|jig\ allowance\ benefit\ \$275|jig\ allowance\ benefits\ \$275|jig\ allowance\ benefit\ is\ included|jig\ allowance\ benefits\ are\ included|jig\ allowance\ benefit\ is\ provided|jig\ allowance\ benefits\ are\ provided|jig\ allowance\ benefit\ \-\ included|jig\ allowance\ benefits\ \-\ included|jig\ allowance\ benefit\ \-\ provided|jig\ allowance\ benefits\ \-\ provided|a\ monthly\ jig\ allowance\ benefit|a\ monthly\ jig\ allowance\ benefits|the\ monthly\ jig\ allowance\ benefit|jig\ allowance\ benefit\ per\ month|jig\ allowance\ benefits\ per\ month|jig\ allowance\ benefit\ per\ year|jig\ allowance\ benefits\ per\ year|jig\ allowance\ benefit\ \(worth\ \$100\)|jig\ allowance\ benefits\ \(worth\ \$100\)|jig\ allowance\ benefit\ \&\ more|jig\ allowance\ benefits\ \&\ more|jig\ allowance\ benefit\ from\ day\ one|jig\ allowance\ benefits\ from\ day\ one|jig\ allowance\ benefit\ for\ every\ employee|jig\ allowance\ benefits\ for\ every\ employee|jig\ allowance\ benefit\ for\ each\ employee|jig\ allowance\ benefits\ for\ each\ employee|jig\ allowance\ benefit\ for\ every\ worker|jig\ allowance\ benefits\ for\ every\ worker|jig\ allowance\ benefit\ for\ each\ worker|jig\ allowance\ benefits\ for\ each\ worker|jig\ allowance\ benefit\ for\ employee|jig\ allowance\ benefits\ for\ employee|jig\ allowance\ benefit\ for\ worker|jig\ allowance\ benefits\ for\ worker|jig\ allowance\ benefit\ for\ all\ the\ staff|jig\ allowance\ benefits\ for\ all\ the\ staff|jig\ allowance\ benefit\ for\ all\ the\ employees|jig\ allowance\ benefits\ for\ all\ the\ employees|jig\ allowance\ benefit\ perks|jig\ allowance\ benefits\ perks|jig\ allowance\ benefit\ weekly|jig\ allowance\ benefits\ weekly|jig\ allowance\ benefit\ \$700|jig\ allowance\ benefits\ \$700|jig\ allowance\ benefit\ \$500|jig\ allowance\ benefits\ \$500|jig\ allowance\ benefit\ worth\ \$950|jig\ allowance\ benefits\ worth\ \$950|jig\ allowance\ benefit\ worth\ \$700|jig\ allowance\ benefits\ worth\ \$700|jig\ allowance\ benefit\ up\ to\ \$700|jig\ allowance\ benefits\ up\ to\ \$700|jig\ allowance\ benefit\ for\ sons|jig\ allowance\ benefits\ for\ sons|jig\ allowance\ benefit\ for\ daughters|jig\ allowance\ benefits\ for\ daughters|jig\ allowance\ benefit\ for\ siblings|jig\ allowance\ benefits\ for\ siblings|jig\ allowance\ benefit\ for\ brothers|jig\ allowance\ benefits\ for\ brothers|jig\ allowance\ benefit\ for\ sisters|jig\ allowance\ benefits\ for\ sisters|jig\ allowance\ benefit\ for\ husbands|jig\ allowance\ benefits\ for\ husbands|jig\ allowance\ benefit\ for\ wives|jig\ allowance\ benefits\ for\ wives|jig\ allowance\ benefit\ for\ grandchildren|jig\ allowance\ benefits\ for\ grandchildren|jig\ allowance\ benefit\ for\ nieces|jig\ allowance\ benefits\ for\ nieces|jig\ allowance\ benefit\ for\ nephews|jig\ allowance\ benefits\ for\ nephews|jig\ allowance\ benefit\ for\ uncles|jig\ allowance\ benefits\ for\ uncles|jig\ allowance\ benefit\ for\ aunts|jig\ allowance\ benefits\ for\ aunts|jig\ allowance\ benefit\ for\ cousins|jig\ allowance\ benefits\ for\ cousins|jig\ allowance\ benefit\ wallet|jig\ allowance\ benefits\ wallet|jig\ allowance\ benefit\ gift|jig\ allowance\ benefits\ gift|jig\ allowance\ benefit\ coupon|jig\ allowance\ benefits\ coupon|jig\ allowance\ benefit\ deal|jig\ allowance\ benefits\ deal|jig\ allowance\ benefit\ credit\ card|jig\ allowance\ benefits\ credit\ card|jig\ allowance\ benefit\ gift\ card|jig\ allowance\ benefits\ gift\ card|jig\ allowance\ benefit\ \$2000|jig\ allowance\ benefits\ \$2000|jig\ allowance\ benefit\ worth\ \$2000|jig\ allowance\ benefits\ worth\ \$2000|jig\ allowance\ benefit\ up\ to\ \$2000|jig\ allowance\ benefits\ up\ to\ \$2000|jig\ allowance\ benefit\ \$325|jig\ allowance\ benefits\ \$325|jig\ allowance\ benefit\ \$375|jig\ allowance\ benefits\ \$375|jig\ allowance\ benefit…|jig\ allowance\ benefits…|jig\ allowance\ benefit\ …|jig\ allowance\ benefits\ …|jig\ allowance\ benefit\-|jig\ allowance\ benefits\-|jig\ allowance\ benefit\ \-|jig\ allowance\ benefits\ \-|jig\ allowance\ benefit–|jig\ allowance\ benefits–|jig\ allowance\ benefit—|jig\ allowance\ benefits—|jig\ allowance\ benefit\ wallet\ for\ employees|jig\ allowance\ benefits\ wallet\ for\ employees|jig\ allowance\ benefit\ wallet\ for\ staff|jig\ allowance\ benefits\ wallet\ for\ staff|jig\ allowance\ benefit\ for\ in\-laws|jig\ allowance\ benefits\ for\ in\-laws|jig\ allowance\ benefit\ for\ stepchildren|jig\ allowance\ benefits\ for\ stepchildren|jig\ allowance\ benefit\ for\ stepkids|jig\ allowance\ benefits\ for\ stepkids|jig\ allowance\ benefit\ for\ foster\ children|jig\ allowance\ benefits\ for\ foster\ children|jig\ allowance\ benefit\ for\ adopted\ children|jig\ allowance\ benefits\ for\ adopted\ children|jig\ allowance\ benefit\ for\ godchildren|jig\ allowance\ benefits\ for\ godchildren|jig\ allowance\ benefit\ for\ grandsons|jig\ allowance\ benefits\ for\ grandsons|jig\ allowance\ benefit\ for\ granddaughters|jig\ allowance\ benefits\ for\ granddaughters|jig\ allowance\ benefit\ for\ great\-grandchildren|jig\ allowance\ benefits\ for\ great\-grandchildren|jig\ allowance\ benefit\ for\ parents\-in\-law|jig\ allowance\ benefits\ for\ parents\-in\-law|jig\ allowance\ benefit\ for\ mothers\-in\-law|jig\ allowance\ benefits\ for\ mothers\-in\-law|jig\ allowance\ benefit\ for\ fathers\-in\-law|jig\ allowance\ benefits\ for\ fathers\-in\-law|jig\ allowance\ benefit\ for\ sisters\-in\-law|jig\ allowance\ benefits\ for\ sisters\-in\-law|jig\ allowance\ benefit\ for\ brothers\-in\-law|jig\ allowance\ benefits\ for\ brothers\-in\-law|jig\ allowance\ benefit\ check|jig\ allowance\ benefits\ check|jig\ allowance\ benefit\ payout|jig\ allowance\ benefits\ payout|jig\ allowance\ benefit\ app|jig\ allowance\ benefits\ app|jig\ allowance\ benefit\ portal|jig\ allowance\ benefits\ portal|jig\ allowance\ benefit\ account|jig\ allowance\ benefits\ account|jig\ allowance\ benefit\ balance|jig\ allowance\ benefits\ balance|jig\ allowance\ benefit\ \$2500|jig\ allowance\ benefits\ \$2500|jig\ allowance\ benefit\ worth\ \$2500|jig\ allowance\ benefits\ worth\ \$2500|jig\ allowance\ benefit\ up\ to\ \$2500|jig\ allowance\ benefits\ up\ to\ \$2500|jig\ allowance\ benefit\ \$100|jig\ allowance\ benefits\ \$100|jig\ allowance\ benefit\ \$425|jig\ allowance\ benefits\ \$425|jig\ allowance\ benefit\ \$475|jig\ allowance\ benefits\ \$475|jig\ allowance\ benefit\ each\ month|jig\ allowance\ benefits\ each\ month|jig\ allowance\ benefit\ every\ month|jig\ allowance\ benefits\ every\ month|jig\ allowance\ benefit\ each\ year|jig\ allowance\ benefits\ each\ year|jig\ allowance\ benefit\ every\ year|jig\ allowance\ benefits\ every\ year|jig\ allowance\ benefit\ each\ week|jig\ allowance\ benefits\ each\ week|jig\ allowance\ benefit\ every\ week|jig\ allowance\ benefits\ every\ week|jig\ allowance\ benefit\ each\ day|jig\ allowance\ benefits\ each\ day|jig\ allowance\ benefit\ every\ day|jig\ allowance\ benefits\ every\ day|jig\ allowance\ benefit\ per\ week|jig\ allowance\ benefits\ per\ week|jig\ allowance\ benefit\ per\ day|jig\ allowance\ benefits\ per\ day|jig\ allowance\ benefit;|jig\ allowance\ benefits;|jig\ allowance\ benefit,|jig\ allowance\ benefits,|jig\ allowance\ benefit\ check\ for\ employees|jig\ allowance\ benefits\ check\ for\ employees|jig\ allowance\ benefit\ account\ for\ staff|jig\ allowance\ benefits\ account\ for\ staff|free\ jig\ allowance\ benefits\ for\ all\ staff|free\ jig\ allowance\ benefit\ for\ all\ employees|free\ jig\ allowance\ benefits\ for\ all\ employees|free\ jig\ allowance\ benefits\ for\ team|free\ jig\ allowance\ benefit\ for\ volunteers|free\ jig\ allowance\ benefits\ for\ volunteers|free\ jig\ allowance\ benefit\ for\ workers|free\ jig\ allowance\ benefits\ for\ workers|free\ jig\ allowance\ benefit\ for\ everyone|free\ jig\ allowance\ benefits\ for\ everyone|free\ jig\ allowance\ benefit\ for\ team\ members|free\ jig\ allowance\ benefits\ for\ team\ members|free\ jig\ allowance\ benefit\ for\ colleagues|free\ jig\ allowance\ benefits\ for\ colleagues|includes\ jig\ allowance\ benefit\ for\ staff|includes\ jig\ allowance\ benefits\ for\ staff|includes\ jig\ allowance\ benefit\ for\ employees|includes\ jig\ allowance\ benefits\ for\ employees|includes\ jig\ allowance\ benefit\ for\ all\ staff|includes\ jig\ allowance\ benefits\ for\ all\ staff|includes\ jig\ allowance\ benefit\ for\ all\ employees|includes\ jig\ allowance\ benefits\ for\ all\ employees|includes\ jig\ allowance\ benefit\ for\ team|includes\ jig\ allowance\ benefits\ for\ team|includes\ jig\ allowance\ benefit\ for\ volunteers|includes\ jig\ allowance\ benefits\ for\ volunteers|includes\ jig\ allowance\ benefit\ for\ workers|includes\ jig\ allowance\ benefits\ for\ workers|includes\ jig\ allowance\ benefit\ for\ everyone|includes\ jig\ allowance\ benefits\ for\ everyone|includes\ jig\ allowance\ benefit\ for\ team\ members|includes\ jig\ allowance\ benefits\ for\ team\ members|includes\ jig\ allowance\ benefit\ for\ colleagues|includes\ jig\ allowance\ benefits\ for\ colleagues|with\ jig\ allowance\ benefit\ for\ staff|with\ jig\ allowance\ benefits\ for\ staff|with\ jig\ allowance\ benefit\ for\ employees|with\ jig\ allowance\ benefits\ for\ employees|with\ jig\ allowance\ benefit\ for\ all\ staff|with\ jig\ allowance\ benefits\ for\ all\ staff|with\ jig\ allowance\ benefit\ for\ all\ employees|with\ jig\ allowance\ benefits\ for\ all\ employees|with\ jig\ allowance\ benefit\ for\ team|with\ jig\ allowance\ benefits\ for\ team|with\ jig\ allowance\ benefit\ for\ volunteers|with\ jig\ allowance\ benefits\ for\ volunteers|with\ jig\ allowance\ benefit\ for\ workers|with\ jig\ allowance\ benefits\ for\ workers|with\ jig\ allowance\ benefit\ for\ everyone|with\ jig\ allowance\ benefits\ for\ everyone|with\ jig\ allowance\ benefit\ for\ team\ members|with\ jig\ allowance\ benefits\ for\ team\ members|with\ jig\ allowance\ benefit\ for\ colleagues|with\ jig\ allowance\ benefits\ for\ colleagues|our\ jig\ allowance\ benefits\ for\ employees|our\ jig\ allowance\ benefit\ for\ all\ staff|our\ jig\ allowance\ benefits\ for\ all\ staff|our\ jig\ allowance\ benefit\ for\ all\ employees|our\ jig\ allowance\ benefits\ for\ all\ employees|our\ jig\ allowance\ benefits\ for\ team|our\ jig\ allowance\ benefit\ for\ volunteers|our\ jig\ allowance\ benefits\ for\ volunteers|our\ jig\ allowance\ benefit\ for\ workers|our\ jig\ allowance\ benefits\ for\ workers|our\ jig\ allowance\ benefit\ for\ everyone|our\ jig\ allowance\ benefits\ for\ everyone|our\ jig\ allowance\ benefit\ for\ team\ members|our\ jig\ allowance\ benefits\ for\ team\ members|our\ jig\ allowance\ benefit\ for\ colleagues|our\ jig\ allowance\ benefits\ for\ colleagues|your\ jig\ allowance\ benefits\ for\ staff|your\ jig\ allowance\ benefit\ for\ employees|your\ jig\ allowance\ benefits\ for\ employees|your\ jig\ allowance\ benefit\ for\ all\ staff|your\ jig\ allowance\ benefits\ for\ all\ staff|your\ jig\ allowance\ benefit\ for\ all\ employees|your\ jig\ allowance\ benefits\ for\ all\ employees|your\ jig\ allowance\ benefit\ for\ team|your\ jig\ allowance\ benefits\ for\ team|your\ jig\ allowance\ benefit\ for\ volunteers|your\ jig\ allowance\ benefits\ for\ volunteers|your\ jig\ allowance\ benefit\ for\ workers|your\ jig\ allowance\ benefits\ for\ workers|your\ jig\ allowance\ benefit\ for\ everyone|your\ jig\ allowance\ benefits\ for\ everyone|your\ jig\ allowance\ benefit\ for\ team\ members|your\ jig\ allowance\ benefits\ for\ team\ members|your\ jig\ allowance\ benefit\ for\ colleagues|your\ jig\ allowance\ benefits\ for\ colleagues|jig\ allowance\ benefit\ for\ widows|jig\ allowance\ benefits\ for\ widows|jig\ allowance\ benefit\ for\ widowers|jig\ allowance\ benefits\ for\ widowers|jig\ allowance\ benefit\ for\ orphans|jig\ allowance\ benefits\ for\ orphans|jig\ allowance\ benefit\ for\ foster\ parents|jig\ allowance\ benefits\ for\ foster\ parents|jig\ allowance\ benefit\ for\ single\ parents|jig\ allowance\ benefits\ for\ single\ parents|jig\ allowance\ benefit\ for\ new\ parents|jig\ allowance\ benefits\ for\ new\ parents|jig\ allowance\ benefit\ for\ expecting\ mothers|jig\ allowance\ benefits\ for\ expecting\ mothers|jig\ allowance\ benefit\ for\ pregnant\ women|jig\ allowance\ benefits\ for\ pregnant\ women|jig\ allowance\ benefit\ helpline|jig\ allowance\ benefits\ helpline|jig\ allowance\ benefit\ hotline|jig\ allowance\ benefits\ hotline|jig\ allowance\ benefit\ center|jig\ allowance\ benefits\ center|jig\ allowance\ benefit\ centre|jig\ allowance\ benefits\ centre|jig\ allowance\ benefit\ office|jig\ allowance\ benefits\ office|jig\ allowance\ benefit\ desk|jig\ allowance\ benefits\ desk|jig\ allowance\ benefit\ line|jig\ allowance\ benefits\ line|jig\ allowance\ benefit\ \$3000|jig\ allowance\ benefits\ \$3000|jig\ allowance\ benefit\ worth\ \$3000|jig\ allowance\ benefits\ worth\ \$3000|jig\ allowance\ benefit\ up\ to\ \$3000|jig\ allowance\ benefits\ up\ to\ \$3000|jig\ allowance\ benefit\ \$525|jig\ allowance\ benefits\ \$525|jig\ allowance\ benefit\ \$575|jig\ allowance\ benefits\ \$575|jig\ allowance\ benefit\ twice\ a\ month|jig\ allowance\ benefits\ twice\ a\ month|jig\ allowance\ benefit\ twice\ a\ year|jig\ allowance\ benefits\ twice\ a\ year|jig\ allowance\ benefit\ once\ a\ month|jig\ allowance\ benefits\ once\ a\ month|jig\ allowance\ benefit\ once\ a\ year|jig\ allowance\ benefits\ once\ a\ year|jig\ allowance\ benefit\.\.|jig\ allowance\ benefits\.\.|free\ jig\-allowance\ benefit|free\ jig\-allowance\ benefits|includes\ jig\-allowance\ benefit|includes\ jig\-allowance\ benefits|with\ jig\-allowance\ benefit|with\ jig\-allowance\ benefits|our\ jig\-allowance\ benefit|our\ jig\-allowance\ benefits|your\ jig\-allowance\ benefit|your\ jig\-allowance\ benefits|a\ jig\-allowance\ benefits|the\ jig\-allowance\ benefit|monthly\ jig\-allowance\ benefit|monthly\ jig\-allowance\ benefits|annual\ jig\-allowance\ benefit|annual\ jig\-allowance\ benefits|generous\ jig\-allowance\ benefit|generous\ jig\-allowance\ benefits|paid\ jig\-allowance\ benefit|paid\ jig\-allowance\ benefits|jig\-allowance\ benefits\ for\ employees|jig\-allowance\ benefits\ for\ all\ staff|jig\-allowance\ benefits\ for\ all\ employees|jig\-allowance\ benefits\ for\ team|jig\-allowance\ benefit\ for\ volunteers|jig\-allowance\ benefits\ for\ volunteers|jig\-allowance\ benefit\ for\ workers|jig\-allowance\ benefits\ for\ workers|jig\-allowance\ benefit\ for\ everyone|jig\-allowance\ benefits\ for\ everyone|jig\-allowance\ benefit\ for\ team\ members|jig\-allowance\ benefits\ for\ team\ members|jig\-allowance\ benefit\ for\ colleagues|jig\-allowance\ benefits\ for\ colleagues|jig\-allowance\ benefit\ for\ contractors|jig\-allowance\ benefits\ for\ contractors|jig\-allowance\ benefit\ for\ interns|jig\-allowance\ benefits\ for\ interns|jig\-allowance\ benefit\ package|jig\-allowance\ benefits\ package|jig\-allowance\ benefit\ scheme|jig\-allowance\ benefits\ scheme|jig\-allowance\ benefit\ policy|jig\-allowance\ benefits\ policy|jig\-allowance\ benefit\ perk|jig\-allowance\ benefits\ perk|jig\-allowance\ benefit\ options|jig\-allowance\ benefits\ options|jig\ allowance\ benefit\ \$3500|jig\ allowance\ benefits\ \$3500|jig\ allowance\ benefit\ worth\ \$3500|jig\ allowance\ benefits\ worth\ \$3500|jig\ allowance\ benefit\ up\ to\ \$3500|jig\ allowance\ benefits\ up\ to\ \$3500|jig\ allowance\ benefit\ \$625|jig\ allowance\ benefits\ \$625|jig\ allowance\ benefit\ \$675|jig\ allowance\ benefits\ \$675|jig\ allowance\ benefit\ for\ stepparents|jig\ allowance\ benefits\ for\ stepparents|jig\ allowance\ benefit\ for\ stepmothers|jig\ allowance\ benefits\ for\ stepmothers|jig\ allowance\ benefit\ for\ stepfathers|jig\ allowance\ benefits\ for\ stepfathers|jig\ allowance\ benefit\ for\ godparents|jig\ allowance\ benefits\ for\ godparents|jig\ allowance\ benefit\ for\ godmothers|jig\ allowance\ benefits\ for\ godmothers|jig\ allowance\ benefit\ for\ godfathers|jig\ allowance\ benefits\ for\ godfathers|jig\ allowance\ benefit\ for\ boyfriends|jig\ allowance\ benefits\ for\ boyfriends|jig\ allowance\ benefit\ for\ girlfriends|jig\ allowance\ benefits\ for\ girlfriends|jig\ allowance\ benefit\ marketplace|jig\ allowance\ benefits\ marketplace|jig\ allowance\ benefit\ store|jig\ allowance\ benefits\ store|jig\ allowance\ benefit\ shop|jig\ allowance\ benefits\ shop|jig\ allowance\ benefit\ catalog|jig\ allowance\ benefits\ catalog|jig\ allowance\ benefit\ catalogue|jig\ allowance\ benefits\ catalogue|jig\ allowance\ benefit\ directory|jig\ allowance\ benefits\ directory|jig\ allowance\ benefit\ guide|jig\ allowance\ benefits\ guide|jig\ allowance\ benefit\ handbook|jig\ allowance\ benefits\ handbook|jig\ allowance\ benefit\ every\ other\ month|jig\ allowance\ benefits\ every\ other\ month|jig\ allowance\ benefit\ every\ other\ year|jig\ allowance\ benefits\ every\ other\ year|jig\ allowance\ benefit\ every\ other\ week|jig\ allowance\ benefits\ every\ other\ week|jig\ allowance\ benefit\ twice\ weekly|jig\ allowance\ benefits\ twice\ weekly|jig\ allowance\ benefit\ twice\ monthly|jig\ allowance\ benefits\ twice\ monthly|jig\ allowance\ benefit\ twice\ yearly|jig\ allowance\ benefits\ twice\ yearly|jig\ allowance\ benefit\ once\ weekly|jig\ allowance\ benefits\ once\ weekly|jig\ allowance\ benefits\.\.\.|"jig\ allowance\ benefit"|"jig\ allowance\ benefits"|'jig\ allowance\ benefit'|'jig\ allowance\ benefits'|“jig\ allowance\ benefit”|“jig\ allowance\ benefits”|‘jig\ allowance\ benefit’|‘jig\ allowance\ benefits’|\[jig\ allowance\ benefit\]|\[jig\ allowance\ benefits\]|\{jig\ allowance\ benefit\}|\{jig\ allowance\ benefits\}|«jig\ allowance\ benefit»|«jig\ allowance\ benefits»|\(jig\ allowance\ benefit|\(jig\ allowance\ benefits|\[jig\ allowance\ benefit|\[jig\ allowance\ benefits|jig​\ allowance\ benefit|jig​\ allowance\ benefits|jig\ allowance\ bene​fit|jig\ allowance\ bene​fits|jig‌\ allowance\ benefit|jig‌\ allowance\ benefits|jig\ allowance\ bene‌fit|jig\ allowance\ bene‌fits|jig‍\ allowance\ benefit|jig‍\ allowance\ benefits|jig\ allowance\ bene‍fit|jig\ allowance\ bene‍fits|jig­\ allowance\ benefit|jig­\ allowance\ benefits|jig\ allowance\ bene­fit|jig\ allowance\ bene­fits|jig⁠\ allowance\ benefit|jig⁠\ allowance\ benefits|jig\ allowance\ bene⁠fit|jig\ allowance\ bene⁠fits|jig﻿\ allowance\ benefit|jig﻿\ allowance\ benefits|jig\ allowance\ bene﻿fit|jig\ allowance\ bene﻿fits|jig\ allowance\ benefit\ \&\ perks|jig\ allowance\ benefits\ \&\ perks|jig\ allowance\ benefit\ \+\ perks|jig\ allowance\ benefits\ \+\ perks|jig\ allowance\ benefit\ \&\ benefits|jig\ allowance\ benefits\ \&\ benefits|jig\ allowance\ benefit\ \+\ benefits|jig\ allowance\ benefits\ \+\ benefits|jig\ allowance\ benefit\ \&\ extras|jig\ allowance\ benefits\ \&\ extras|jig\ allowance\ benefit\ \+\ extras|jig\ allowance\ benefits\ \+\ extras|plus\ jig\ allowance\ benefit|plus\ jig\ allowance\ benefits|plus\ jig\ allowance\ benefit\ program|plus\ jig\ allowance\ benefits\ program|also\ jig\ allowance\ benefit|also\ jig\ allowance\ benefits|also\ jig\ allowance\ benefit\ program|also\ jig\ allowance\ benefits\ program|our\ jig\ allowance\ benefit\ scheme|our\ jig\ allowance\ benefits\ scheme|our\ jig\ allowance\ benefit\ perk|our\ jig\ allowance\ benefits\ perk|your\ jig\ allowance\ benefits\ program|your\ jig\ allowance\ benefits\ plan|your\ jig\ allowance\ benefit\ package|your\ jig\ allowance\ benefits\ package|your\ jig\ allowance\ benefit\ scheme|your\ jig\ allowance\ benefits\ scheme|your\ jig\ allowance\ benefit\ perk|your\ jig\ allowance\ benefits\ perk|the\ jig\ allowance\ benefits\ program|the\ jig\ allowance\ benefits\ scheme|the\ jig\ allowance\ benefits\ perk|a\ jig\ allowance\ benefits\ scheme|a\ jig\ allowance\ benefits\ perk|free\ jig\ allowance\ benefit\ package|free\ jig\ allowance\ benefits\ package|free\ jig\ allowance\ benefit\ scheme|free\ jig\ allowance\ benefits\ scheme|free\ jig\ allowance\ benefit\ perk|free\ jig\ allowance\ benefits\ perk|staff\ jig\ allowance\ benefits\ program|staff\ jig\ allowance\ benefit\ plan|staff\ jig\ allowance\ benefits\ plan|staff\ jig\ allowance\ benefit\ package|staff\ jig\ allowance\ benefits\ package|staff\ jig\ allowance\ benefit\ scheme|staff\ jig\ allowance\ benefits\ scheme|staff\ jig\ allowance\ benefit\ perk|staff\ jig\ allowance\ benefits\ perk|employee\ jig\ allowance\ benefits\ plan|employee\ jig\ allowance\ benefit\ package|employee\ jig\ allowance\ benefits\ package|employee\ jig\ allowance\ benefit\ scheme|employee\ jig\ allowance\ benefits\ scheme|employee\ jig\ allowance\ benefit\ perk|employee\ jig\ allowance\ benefits\ perk|monthly\ jig\ allowance\ benefit\ scheme|monthly\ jig\ allowance\ benefits\ scheme|monthly\ jig\ allowance\ benefit\ perk|monthly\ jig\ allowance\ benefits\ perk|annual\ jig\ allowance\ benefits\ program|annual\ jig\ allowance\ benefits\ plan|annual\ jig\ allowance\ benefits\ package|annual\ jig\ allowance\ benefit\ scheme|annual\ jig\ allowance\ benefits\ scheme|annual\ jig\ allowance\ benefit\ perk|annual\ jig\ allowance\ benefits\ perk|generous\ jig\ allowance\ benefits\ plan|generous\ jig\ allowance\ benefits\ package|generous\ jig\ allowance\ benefit\ scheme|generous\ jig\ allowance\ benefits\ scheme|generous\ jig\ allowance\ benefit\ perk|generous\ jig\ allowance\ benefits\ perk|paid\ jig\ allowance\ benefit\ program|paid\ jig\ allowance\ benefits\ program|paid\ jig\ allowance\ benefit\ plan|paid\ jig\ allowance\ benefits\ plan|paid\ jig\ allowance\ benefit\ package|paid\ jig\ allowance\ benefits\ package|paid\ jig\ allowance\ benefit\ scheme|paid\ jig\ allowance\ benefits\ scheme|paid\ jig\ allowance\ benefit\ perk|paid\ jig\ allowance\ benefits\ perk|includes\ jig\ allowance\ benefits\ program|includes\ jig\ allowance\ benefit\ plan|includes\ jig\ allowance\ benefits\ plan|includes\ jig\ allowance\ benefit\ package|includes\ jig\ allowance\ benefits\ package|includes\ jig\ allowance\ benefit\ scheme|includes\ jig\ allowance\ benefits\ scheme|includes\ jig\ allowance\ benefit\ perk|includes\ jig\ allowance\ benefits\ perk|with\ jig\ allowance\ benefit\ program|with\ jig\ allowance\ benefits\ program|with\ jig\ allowance\ benefit\ plan|with\ jig\ allowance\ benefits\ plan|with\ jig\ allowance\ benefit\ package|with\ jig\ allowance\ benefits\ package|with\ jig\ allowance\ benefit\ scheme|with\ jig\ allowance\ benefits\ scheme|with\ jig\ allowance\ benefit\ perk|with\ jig\ allowance\ benefits\ perk|jig\ allowance\ benefit\ for\ fiances|jig\ allowance\ benefits\ for\ fiances|jig\ allowance\ benefit\ for\ fiancees|jig\ allowance\ benefits\ for\ fiancees|jig\ allowance\ benefit\ for\ roommates|jig\ allowance\ benefits\ for\ roommates|jig\ allowance\ benefit\ for\ housemates|jig\ allowance\ benefits\ for\ housemates|jig\ allowance\ benefit\ for\ neighbors|jig\ allowance\ benefits\ for\ neighbors|jig\ allowance\ benefit\ for\ neighbours|jig\ allowance\ benefits\ for\ neighbours|jig\ allowance\ benefit\ for\ guests|jig\ allowance\ benefits\ for\ guests|jig\ allowance\ benefit\ for\ visitors|jig\ allowance\ benefits\ for\ visitors|jig\ allowance\ benefit\ lounge|jig\ allowance\ benefits\ lounge|jig\ allowance\ benefit\ room|jig\ allowance\ benefits\ room|jig\ allowance\ benefit\ space|jig\ allowance\ benefits\ space|jig\ allowance\ benefit\ area|jig\ allowance\ benefits\ area|jig\ allowance\ benefit\ zone|jig\ allowance\ benefits\ zone|jig\ allowance\ benefit\ corner|jig\ allowance\ benefits\ corner|jig\ allowance\ benefit\ hub|jig\ allowance\ benefits\ hub|jig\ allowance\ benefit\ club|jig\ allowance\ benefits\ club|jig\ allowance\ benefit\ \$4000|jig\ allowance\ benefits\ \$4000|jig\ allowance\ benefit\ worth\ \$4000|jig\ allowance\ benefits\ worth\ \$4000|jig\ allowance\ benefit\ up\ to\ \$4000|jig\ allowance\ benefits\ up\ to\ \$4000|jig\ allowance\ benefit\ \$725|jig\ allowance\ benefits\ \$725|jig\ allowance\ benefit\ \$775|jig\ allowance\ benefits\ \$775|jig\ allowance\ benefit\ every\ fortnight|jig\ allowance\ benefits\ every\ fortnight|jig\ allowance\ benefit\ fortnightly|jig\ allowance\ benefits\ fortnightly|jig\ allowance\ benefit\ biweekly|jig\ allowance\ benefits\ biweekly|jig\ allowance\ benefit\ every\ two\ weeks|jig\ allowance\ benefits\ every\ two\ weeks|jig\ allowance\ benefit\ every\ two\ months|jig\ allowance\ benefits\ every\ two\ months|jig\ allowance\ benefit\~|jig\ allowance\ benefits\~|jig\ allowance\ benefit\*|jig\ allowance\ benefits\*|jig\ allowance\ benefit\ for\ landlords|jig\ allowance\ benefits\ for\ landlords|jig\ allowance\ benefit\ for\ landladies|jig\ allowance\ benefits\ for\ landladies|jig\ allowance\ benefit\ for\ tenants|jig\ allowance\ benefits\ for\ tenants|jig\ allowance\ benefit\ for\ renters|jig\ allowance\ benefits\ for\ renters|jig\ allowance\ benefit\ for\ homeowners|jig\ allowance\ benefits\ for\ homeowners|jig\ allowance\ benefit\ for\ residents|jig\ allowance\ benefits\ for\ residents|jig\ allowance\ benefit\ for\ occupants|jig\ allowance\ benefits\ for\ occupants|jig\ allowance\ benefit\ for\ dwellers|jig\ allowance\ benefits\ for\ dwellers|jig\ allowance\ benefit\ for\ lodgers|jig\ allowance\ benefits\ for\ lodgers|jig\ allowance\ benefit\ for\ boarders|jig\ allowance\ benefits\ for\ boarders|jig\ allowance\ benefit\ arena|jig\ allowance\ benefits\ arena|jig\ allowance\ benefit\ stadium|jig\ allowance\ benefits\ stadium|jig\ allowance\ benefit\ venue|jig\ allowance\ benefits\ venue|jig\ allowance\ benefit\ campus|jig\ allowance\ benefits\ campus|jig\ allowance\ benefit\ facility|jig\ allowance\ benefits\ facility|jig\ allowance\ benefit\ complex|jig\ allowance\ benefits\ complex|jig\ allowance\ benefit\ pavilion|jig\ allowance\ benefits\ pavilion|jig\ allowance\ benefit\ terrace|jig\ allowance\ benefits\ terrace|jig\ allowance\ benefit\ balcony|jig\ allowance\ benefits\ balcony|jig\ allowance\ benefit\ deck|jig\ allowance\ benefits\ deck|jig\ allowance\ benefit\ patio|jig\ allowance\ benefits\ patio|jig\ allowance\ benefit\ \$4500|jig\ allowance\ benefits\ \$4500|jig\ allowance\ benefit\ worth\ \$4500|jig\ allowance\ benefits\ worth\ \$4500|jig\ allowance\ benefit\ up\ to\ \$4500|jig\ allowance\ benefits\ up\ to\ \$4500|jig\ allowance\ benefit\ \$825|jig\ allowance\ benefits\ \$825|jig\ allowance\ benefit\ \$875|jig\ allowance\ benefits\ \$875|jig\ allowance\ benefit\ each\ quarter|jig\ allowance\ benefits\ each\ quarter|jig\ allowance\ benefit\ per\ quarter|jig\ allowance\ benefits\ per\ quarter|jig\ allowance\ benefit\ every\ semester|jig\ allowance\ benefits\ every\ semester|jig\ allowance\ benefit\ each\ semester|jig\ allowance\ benefits\ each\ semester|jig\ allowance\ benefit\ per\ semester|jig\ allowance\ benefits\ per\ semester|jig\ allowance\ benefit\ every\ trimester|jig\ allowance\ benefits\ every\ trimester|jig\ allowance\ benefit\^|jig\ allowance\ benefits\^|jig\ allowance\ benefit\#|jig\ allowance\ benefits\#|jig\ allowance\ benefit@|jig\ allowance\ benefits@|•jig\ allowance\ benefit|•jig\ allowance\ benefits|\*\ jig\ allowance\ benefit|\*\ jig\ allowance\ benefits|>\ jig\ allowance\ benefit|>\ jig\ allowance\ benefits|—\ jig\ allowance\ benefit|—\ jig\ allowance\ benefits|–\ jig\ allowance\ benefit|–\ jig\ allowance\ benefits|enjoy\ jig\ allowance\ benefit|enjoy\ jig\ allowance\ benefits|enjoy\ jig\ allowance\ benefit\ program|enjoy\ jig\ allowance\ benefits\ program|get\ jig\ allowance\ benefit|get\ jig\ allowance\ benefits|get\ jig\ allowance\ benefit\ program|get\ jig\ allowance\ benefits\ program|receive\ jig\ allowance\ benefit|receive\ jig\ allowance\ benefits|receive\ jig\ allowance\ benefit\ program|receive\ jig\ allowance\ benefits\ program|offering\ jig\ allowance\ benefit|offering\ jig\ allowance\ benefits|offering\ jig\ allowance\ benefit\ program|offering\ jig\ allowance\ benefits\ program|providing\ jig\ allowance\ benefit|providing\ jig\ allowance\ benefits|providing\ jig\ allowance\ benefit\ program|providing\ jig\ allowance\ benefits\ program|featuring\ jig\ allowance\ benefit|featuring\ jig\ allowance\ benefits|featuring\ jig\ allowance\ benefit\ program|featuring\ jig\ allowance\ benefits\ program|jig\ allowance\ benefit\ \&\ rewards|jig\ allowance\ benefits\ \&\ rewards|jig\ allowance\ benefit\ \+\ rewards|jig\ allowance\ benefits\ \+\ rewards|jig\ allowance\ benefit\ \&\ savings|jig\ allowance\ benefits\ \&\ savings|jig\ allowance\ benefit\ \+\ savings|jig\ allowance\ benefits\ \+\ savings|jig\ allowance\ benefit\ \&\ discounts|jig\ allowance\ benefits\ \&\ discounts|jig\ allowance\ benefit\ \+\ discounts|jig\ allowance\ benefits\ \+\ discounts|‹jig\ allowance\ benefit›|‹jig\ allowance\ benefits›|„jig\ allowance\ benefit“|„jig\ allowance\ benefits“|〈jig\ allowance\ benefit〉|〈jig\ allowance\ benefits〉|​jig\ allowance\ benefit|​jig\ allowance\ benefits|jig\ allowance\ benefit​|jig\ allowance\ benefits​|⁠jig\ allowance\ benefit|⁠jig\ allowance\ benefits|jig\ allowance\ benefit⁠|jig\ allowance\ benefits⁠|﻿jig\ allowance\ benefit|﻿jig\ allowance\ benefits|jig\ allowance\ benefit﻿|jig\ allowance\ benefits﻿|great\ jig\ allowance\ benefit|great\ jig\ allowance\ benefits|great\ jig\ allowance\ benefit\ program|discounted\ jig\ allowance\ benefit|discounted\ jig\ allowance\ benefits|discounted\ jig\ allowance\ benefit\ program|employer\-paid\ jig\ allowance\ benefit|employer\-paid\ jig\ allowance\ benefits|employer\-paid\ jig\ allowance\ benefit\ program|company\-paid\ jig\ allowance\ benefit|company\-paid\ jig\ allowance\ benefits|company\-paid\ jig\ allowance\ benefit\ program|exclusive\ jig\ allowance\ benefit|exclusive\ jig\ allowance\ benefits|exclusive\ jig\ allowance\ benefit\ program|premium\ jig\ allowance\ benefit|premium\ jig\ allowance\ benefits|premium\ jig\ allowance\ benefit\ program|jig\ allowance\ benefit\ after\ probation|jig\ allowance\ benefits\ after\ probation|jig\ allowance\ benefit\ for\ part\-time\ employees|jig\ allowance\ benefits\ for\ part\-time\ employees|jig\ allowance\ benefit\ for\ full\-time\ employees|jig\ allowance\ benefits\ for\ full\-time\ employees|jig\ allowance\ benefit\?\?|jig\ allowance\ benefits\?\?|jig\ allowance\ benefits!\?|jig\ allowance\ benefit\ for\ customers|jig\ allowance\ benefits\ for\ customers|jig\ allowance\ benefit\ for\ clients|jig\ allowance\ benefits\ for\ clients|jig\ allowance\ benefits\ for\ members|jig\ allowance\ benefit\ for\ subscribers|jig\ allowance\ benefits\ for\ subscribers|jig\ allowance\ benefit\ for\ patrons|jig\ allowance\ benefits\ for\ patrons|jig\ allowance\ benefit\ for\ shoppers|jig\ allowance\ benefits\ for\ shoppers|jig\ allowance\ benefit\ for\ buyers|jig\ allowance\ benefits\ for\ buyers|jig\ allowance\ benefit\ for\ users|jig\ allowance\ benefits\ for\ users|jig\ allowance\ benefit\ studio|jig\ allowance\ benefits\ studio|jig\ allowance\ benefit\ gymnasium|jig\ allowance\ benefits\ gymnasium|jig\ allowance\ benefit\ courtyard|jig\ allowance\ benefits\ courtyard|jig\ allowance\ benefit\ garden|jig\ allowance\ benefits\ garden|jig\ allowance\ benefit\ rooftop|jig\ allowance\ benefits\ rooftop|jig\ allowance\ benefit\ clubhouse|jig\ allowance\ benefits\ clubhouse|jig\ allowance\ benefit\ lodge|jig\ allowance\ benefits\ lodge|jig\ allowance\ benefit\ resort|jig\ allowance\ benefits\ resort|jig\ allowance\ benefit\ \$5000|jig\ allowance\ benefits\ \$5000|jig\ allowance\ benefit\ worth\ \$5000|jig\ allowance\ benefits\ worth\ \$5000|jig\ allowance\ benefit\ up\ to\ \$5000|jig\ allowance\ benefits\ up\ to\ \$5000|jig\ allowance\ benefit\ \$925|jig\ allowance\ benefits\ \$925|jig\ allowance\ benefit\ \$975|jig\ allowance\ benefits\ \$975|jig\ allowance\ benefit\ per\ annum|jig\ allowance\ benefits\ per\ annum|jig\ allowance\ benefit\ each\ trimester|jig\ allowance\ benefits\ each\ trimester|jig\ allowance\ benefit\ per\ trimester|jig\ allowance\ benefits\ per\ trimester|jig\ allowance\ benefit\ every\ academic\ year|jig\ allowance\ benefits\ every\ academic\ year|jig\ allowance\ benefit\ each\ academic\ year|jig\ allowance\ benefits\ each\ academic\ year|claim\ jig\ allowance\ benefit|claim\ jig\ allowance\ benefits|redeem\ jig\ allowance\ benefit|redeem\ jig\ allowance\ benefits|unlock\ jig\ allowance\ benefit|unlock\ jig\ allowance\ benefits|access\ jig\ allowance\ benefit|access\ jig\ allowance\ benefits|explore\ jig\ allowance\ benefit|explore\ jig\ allowance\ benefits|discover\ jig\ allowance\ benefit|discover\ jig\ allowance\ benefits|jig\ allowance\ benefit\ \&\ bonuses|jig\ allowance\ benefits\ \&\ bonuses|jig\ allowance\ benefit\ \+\ bonuses|jig\ allowance\ benefits\ \+\ bonuses|jig\ allowance\ benefit\ \&\ offers|jig\ allowance\ benefits\ \&\ offers|jig\ allowance\ benefit\ \+\ offers|jig\ allowance\ benefits\ \+\ offers|jig\ allowance\ benefit\ \&\ deals|jig\ allowance\ benefits\ \&\ deals|jig\ allowance\ benefit\ \+\ deals|jig\ allowance\ benefits\ \+\ deals|《jig\ allowance\ benefit》|《jig\ allowance\ benefits》|「jig\ allowance\ benefit」|「jig\ allowance\ benefits」|【jig\ allowance\ benefit】|【jig\ allowance\ benefits】|jig\ allowance\ benefit%|jig\ allowance\ benefits%|amazing\ jig\ allowance\ benefit|amazing\ jig\ allowance\ benefits|amazing\ jig\ allowance\ benefit\ program|wonderful\ jig\ allowance\ benefit|wonderful\ jig\ allowance\ benefits|wonderful\ jig\ allowance\ benefit\ program|outstanding\ jig\ allowance\ benefit|outstanding\ jig\ allowance\ benefits|outstanding\ jig\ allowance\ benefit\ program|exceptional\ jig\ allowance\ benefit|exceptional\ jig\ allowance\ benefits|exceptional\ jig\ allowance\ benefit\ program|special\ jig\ allowance\ benefit|special\ jig\ allowance\ benefits|special\ jig\ allowance\ benefit\ program|unique\ jig\ allowance\ benefit|unique\ jig\ allowance\ benefits|unique\ jig\ allowance\ benefit\ program|\$200\ jig\ allowance\ benefit|\$200\ jig\ allowance\ benefits|\$500\ jig\ allowance\ benefit|\$500\ jig\ allowance\ benefits|jig\ allowance\ benefit\ up\ to\ \$500|jig\ allowance\ benefits\ up\ to\ \$500|jig\ allowance\ benefit\ on\ fridays|jig\ allowance\ benefits\ on\ fridays|jig\ allowance\ benefit\ on\ weekends|jig\ allowance\ benefits\ on\ weekends|jig\ allowance\ benefit\ every\ friday|jig\ allowance\ benefit\ each\ friday|jig\ allowance\ benefit\ for\ athletes|jig\ allowance\ benefits\ for\ athletes|jig\ allowance\ benefit\ for\ players|jig\ allowance\ benefits\ for\ players|jig\ allowance\ benefit\ for\ coaches|jig\ allowance\ benefits\ for\ coaches|jig\ allowance\ benefit\ for\ referees|jig\ allowance\ benefits\ for\ referees|jig\ allowance\ benefit\ for\ spectators|jig\ allowance\ benefits\ for\ spectators|jig\ allowance\ benefit\ for\ fans|jig\ allowance\ benefits\ for\ fans|jig\ allowance\ benefit\ for\ supporters|jig\ allowance\ benefits\ for\ supporters|jig\ allowance\ benefit\ field|jig\ allowance\ benefits\ field|jig\ allowance\ benefit\ court|jig\ allowance\ benefits\ court|jig\ allowance\ benefit\ pitch|jig\ allowance\ benefits\ pitch|jig\ allowance\ benefit\ rink|jig\ allowance\ benefits\ rink|jig\ allowance\ benefit\ pool|jig\ allowance\ benefits\ pool|jig\ allowance\ benefit\ track|jig\ allowance\ benefits\ track|jig\ allowance\ benefit\ trail|jig\ allowance\ benefits\ trail|jig\ allowance\ benefit\ beach|jig\ allowance\ benefits\ beach|jig\ allowance\ benefit\ \$5500|jig\ allowance\ benefits\ \$5500|jig\ allowance\ benefit\ worth\ \$5500|jig\ allowance\ benefits\ worth\ \$5500|jig\ allowance\ benefit\ up\ to\ \$5500|jig\ allowance\ benefits\ up\ to\ \$5500|jig\ allowance\ benefit\ \$1025|jig\ allowance\ benefits\ \$1025|jig\ allowance\ benefit\ \$1075|jig\ allowance\ benefits\ \$1075|jig\ allowance\ benefit\ each\ season|jig\ allowance\ benefits\ each\ season|jig\ allowance\ benefit\ per\ season|jig\ allowance\ benefits\ per\ season|jig\ allowance\ benefit\ every\ term|jig\ allowance\ benefits\ every\ term|jig\ allowance\ benefit\ each\ term|jig\ allowance\ benefits\ each\ term|jig\ allowance\ benefit\ per\ term|jig\ allowance\ benefits\ per\ term|join\ jig\ allowance\ benefit|join\ jig\ allowance\ benefits|try\ jig\ allowance\ benefit|try\ jig\ allowance\ benefits|book\ jig\ allowance\ benefit|book\ jig\ allowance\ benefits|reserve\ jig\ allowance\ benefit|reserve\ jig\ allowance\ benefits|schedule\ jig\ allowance\ benefit|schedule\ jig\ allowance\ benefits|attend\ jig\ allowance\ benefit|attend\ jig\ allowance\ benefits|jig\ allowance\ benefit\ \&\ prizes|jig\ allowance\ benefits\ \&\ prizes|jig\ allowance\ benefit\ \+\ prizes|jig\ allowance\ benefits\ \+\ prizes|jig\ allowance\ benefit\ \&\ gifts|jig\ allowance\ benefits\ \&\ gifts|jig\ allowance\ benefit\ \+\ gifts|jig\ allowance\ benefits\ \+\ gifts|jig\ allowance\ benefit\ \&\ treats|jig\ allowance\ benefits\ \&\ treats|jig\ allowance\ benefit\ \+\ treats|jig\ allowance\ benefits\ \+\ treats|〔jig\ allowance\ benefit〕|〔jig\ allowance\ benefits〕|『jig\ allowance\ benefit』|『jig\ allowance\ benefits』|jig\ allowance\ benefit_|jig\ allowance\ benefits_|jig\ allowance\ benefit>|jig\ allowance\ benefits>|our\ weekly\ jig\ allowance\ benefit|our\ weekly\ jig\ allowance\ benefits|our\ monthly\ jig\ allowance\ benefit|our\ monthly\ jig\ allowance\ benefits|jig\ allowance\ benefits\ of\ \$75|weekly\ jig\ allowance\ benefits\ package|jig\ allowance\ benefit\ for\ casual\ staff|jig\ allowance\ benefits\ for\ casual\ staff|jig\ allowance\ benefit\ for\ agency\ staff|jig\ allowance\ benefits\ for\ agency\ staff|jig\ allowance\ benefit\ for\ associates|jig\ allowance\ benefits\ for\ associates|jig\ allowance\ benefit\ for\ consultants|jig\ allowance\ benefits\ for\ consultants|jig\ allowance\ benefit\ for\ bar\ staff|jig\ allowance\ benefits\ for\ bar\ staff|jig\ allowance\ benefit\ for\ leadership|jig\ allowance\ benefits\ for\ leadership|jig\ allowance\ benefit\ for\ supervisors|jig\ allowance\ benefits\ for\ supervisors|jig\ allowance\ benefit\ of\ 200\ dollars|jig\ allowance\ benefits\ of\ 200\ dollars|jig\ allowance\ benefit\ for\ employees\ only|jig\ allowance\ benefits\ for\ employees\ only|jig\ allowance\ benefit\ up\ to\ \$50|jig\ allowance\ benefits\ up\ to\ \$50|jig\ allowance\ benefit\ \$50|jig\ allowance\ benefits\ \$50|jig\ allowance\ benefit\ \-\ free|jig\ allowance\ benefits\ \-\ free|jig\ allowance\ benefit\ starting\ now|jig\ allowance\ benefits\ starting\ now|unlimited\ jig\ allowance\ benefit|unlimited\ jig\ allowance\ benefits|unlimited\ jig\ allowance\ benefit\ program|full\ jig\ allowance\ benefit|full\ jig\ allowance\ benefits|full\ jig\ allowance\ benefit\ program|comprehensive\ jig\ allowance\ benefit|comprehensive\ jig\ allowance\ benefits|comprehensive\ jig\ allowance\ benefit\ program|onsite\ jig\ allowance\ benefit|onsite\ jig\ allowance\ benefits|onsite\ jig\ allowance\ benefit\ program|on\-site\ jig\ allowance\ benefit|on\-site\ jig\ allowance\ benefits|on\-site\ jig\ allowance\ benefit\ program|jig\ allowance\ benefit\ programme|jig\ allowance\ benefits\ programme|jig\ allowance\ benefit\ programmes|jig\ allowance\ benefit\ \(annual\)|jig\ allowance\ benefits\ \(annual\)|jig\ allowance\ benefit\ covered|jig\ allowance\ benefits\ covered|jig\ allowance\ benefit\ upon\ joining|jig\ allowance\ benefits\ upon\ joining|jig\ allowance\ benefit\ on\ joining|jig\ allowance\ benefit\ when\ you\ join|jig\ allowance\ benefit\ program:|jig\ allowance\ benefit\ program\?|jig\ allowance\ benefits\ program:|\*\*jig\ allowance\ benefit\ program\*\*|\*jig\ allowance\ benefit\ program\*|jig\ allowance\ benefit\ deals|jig\ allowance\ benefit\ offers|jig\ allowance\ benefits\ deals|jig\ allowance\ benefits\ offers|jig\ allowance\ benefit\ included\?|jig\ allowance\ benefits\ included\?|jig\ allowance\ benefit\ guaranteed|jig\ allowance\ benefits\ guaranteed|jig\ allowance\ benefit\ on\ us|jig\ allowance\ benefits\ on\ us|jig\ allowance\ benefit\ too|jig\ allowance\ benefits\ too|jig\ allowance\ benefit\ in\ pay|jig\ allowance\ benefits\ in\ pay|jig\ allowance\ benefit\ \(level\ 2\)|jig\ allowance\ benefits\ \(level\ 2\)|jig\ allowance\ benefit\ level\ 2|jig\ allowance\ benefits\ level\ 2|jig\ allowance\ benefit\ \(level\ 3\)|jig\ allowance\ benefit\ level\ 3|jig\ allowance\ benefit\ \(optional\)|jig\ allowance\ benefits\ \(optional\)|jig\ allowance\ benefit\ \(voluntary\)|jig\ allowance\ benefits\ \(voluntary\)|jig\ allowance\ benefit\ \(elective\)|jig\ allowance\ benefits\ \(elective\)|jig\ allowance\ benefit\ \(extra\)|jig\ allowance\ benefits\ \(extra\)|jig\ allowance\ benefit\ \(bonus\)|jig\ allowance\ benefits\ \(bonus\)|jig\ allowance\ benefit\ \(additional\)|jig\ allowance\ benefits\ \(additional\)|jig\ allowance\ benefit\ \(available\)|jig\ allowance\ benefits\ \(available\)|jig\ allowance\ benefit\ \(offered\)|jig\ allowance\ benefits\ \(offered\)|jig\ allowance\ benefit\ \(provided\)|jig\ allowance\ benefits\ \(provided\)|jig\ allowance\ benefit\ \(complimentary\)|jig\ allowance\ benefits\ \(complimentary\)|jig\ allowance\ benefit\ \(free\ of\ charge\)|jig\ allowance\ benefits\ \(free\ of\ charge\)|jig\ allowance\ benefit\ \(at\ no\ cost\)|jig\ allowance\ benefits\ \(at\ no\ cost\)|jig\ allowance\ benefit\ \(where\ applicable\)|jig\ allowance\ benefits\ \(where\ applicable\)|jig\ allowance\ benefit\ \(subject\ to\ availability\)|jig\ allowance\ benefits\ \(subject\ to\ availability\)|jig\ allowance\ benefit\ \(terms\ apply\)|jig\ allowance\ benefits\ \(terms\ apply\)|jig\ allowance\ benefit\ optional|jig\ allowance\ benefits\ optional|optional\ jig\ allowance\ benefit|optional\ jig\ allowance\ benefits|jig\ allowance\ optional\ benefit|jig\ allowance\ optional\ benefits|jig\ allowance\ benefit\ as\ an\ extra|jig\ allowance\ benefits\ as\ an\ extra|jig\ allowance\ benefit\ as\ a\ bonus|jig\ allowance\ benefits\ as\ a\ bonus|jig\ allowance\ benefit\ where\ applicable|jig\ allowance\ benefits\ where\ applicable|jig\ allowance\ benefit\ subject\ to\ availability|jig\ allowance\ benefits\ subject\ to\ availability|jig\ allowance\ benefit\ terms\ apply|jig\ allowance\ benefits\ terms\ apply|jig\ allowance\ benefit\ at\ no\ extra\ cost|jig\ allowance\ benefits\ at\ no\ extra\ cost|jig\ allowance\ benefit\ free\ of\ charge|jig\ allowance\ benefits\ free\ of\ charge|jig\ allowance\ benefit\ at\ no\ charge|jig\ allowance\ benefits\ at\ no\ charge|jig\ allowance\ benefit\ as\ part\ of\ compensation|jig\ allowance\ benefits\ as\ part\ of\ compensation|jig\ allowance\ benefit\ available\ now|jig\ allowance\ benefits\ available\ now|jig\ allowance\ benefit\ to\ employees|jig\ allowance\ benefits\ to\ employees|jig\ allowance\ benefit\ offering|jig\ allowance\ benefits\ offering|jig\ allowance\ benefit\ as\ well|jig\ allowance\ benefits\ as\ well|jig\ allowance\ benefit\ daily|jig\ allowance\ benefits\ daily|jig\ allowance\ benefit\ at\ work|jig\ allowance\ benefits\ at\ work|jig\ allowance\ benefit\ on\ site|jig\ allowance\ benefits\ on\ site|jig\ allowance\ benefit\ program\ at\ work|jig\ allowance\ benefit\ program\ on\ site|jig\ allowance\ benefit—included|jig\ allowance\ benefits—included|jig\ allowance\ benefit\ \&\ program|jig\ allowance\ benefits\ \&\ program|jig\ allowance\ benefit\ \(no\ cost\)|jig\ allowance\ benefits\ \(no\ cost\)|jig\ allowance\ benefit\ for\ the\ season|jig\ allowance\ benefits\ for\ the\ season|jig\ allowance\ benefit\ annual|jig\ allowance\ benefits\ annual|eligible\ for\ jig\ allowance\ benefit|eligible\ for\ jig\ allowance\ benefits|jig\ allowance\ benefit\ eligible|jig\ allowance\ benefits\ eligible|free\ jig\ allowance\ benefit\ \(optional\)|free\ jig\ allowance\ benefits\ \(optional\)|jig\ allowance\ benefit\ \(perk\)|jig\ allowance\ benefits\ \(perk\)|jig\ allowance\ benefit\ \(yearly\)|jig\ allowance\ benefits\ \(yearly\)|jig\ allowance\ benefit\ \(seasonal\)|jig\ allowance\ benefits\ \(seasonal\)|jig\ allowance\ benefit\ \(unlimited\)|jig\ allowance\ benefits\ \(unlimited\)|jig\ allowance\ benefit\ \(for\ all\)|jig\ allowance\ benefits\ \(for\ all\)|jig\ allowance\ benefit\ \(season\)|jig\ allowance\ benefits\ \(season\)|jig\ allowance\ benefit\ for\ cousin|jig\ allowance\ benefits\ for\ cousin|jig\ allowance\ benefit\ for\ son|jig\ allowance\ benefits\ for\ son|jig\ allowance\ benefit\ for\ daughter|jig\ allowance\ benefits\ for\ daughter|jig\ allowance\ benefit\ for\ brother|jig\ allowance\ benefits\ for\ brother|jig\ allowance\ benefit\ for\ sister|jig\ allowance\ benefits\ for\ sister|jig\ allowance\ benefit\ for\ husband|jig\ allowance\ benefits\ for\ husband|jig\ allowance\ benefit\ for\ wife|jig\ allowance\ benefits\ for\ wife|jig\ allowance\ benefit\ for\ niece|jig\ allowance\ benefits\ for\ niece|jig\ allowance\ benefit\ for\ nephew|jig\ allowance\ benefits\ for\ nephew|jig\ allowance\ benefit\ for\ uncle|jig\ allowance\ benefits\ for\ uncle|jig\ allowance\ benefit\ for\ aunt|jig\ allowance\ benefits\ for\ aunt|jig\ allowance\ benefit\ for\ grandchild|jig\ allowance\ benefits\ for\ grandchild|jig\ allowance\ benefit\ for\ sibling|jig\ allowance\ benefits\ for\ sibling|jig\ allowance\ benefit\ for\ parent|jig\ allowance\ benefits\ for\ parent|jig\ allowance\ benefit\ for\ mother|jig\ allowance\ benefits\ for\ mother|jig\ allowance\ benefit\ for\ father|jig\ allowance\ benefits\ for\ father|jig\ allowance\ benefit\ for\ child|jig\ allowance\ benefits\ for\ child|jig\ allowance\ benefit\ for\ spouse|jig\ allowance\ benefits\ for\ spouse|jig\ allowance\ benefit\ for\ partner|jig\ allowance\ benefits\ for\ partner|jig\ allowance\ benefit\ for\ dependent|jig\ allowance\ benefits\ for\ dependent|jig\ allowance\ benefit\ for\ retiree|jig\ allowance\ benefits\ for\ retiree|jig\ allowance\ benefit\ for\ veteran|jig\ allowance\ benefits\ for\ veteran|jig\ allowance\ benefit\ for\ senior|jig\ allowance\ benefits\ for\ senior|jig\ allowance\ benefit\ for\ grandparent|jig\ allowance\ benefits\ for\ grandparent|jig\ allowance\ benefit\ for\ toddler|jig\ allowance\ benefits\ for\ toddler|jig\ allowance\ benefit\ for\ infant|jig\ allowance\ benefits\ for\ infant|jig\ allowance\ benefit\ for\ baby|jig\ allowance\ benefits\ for\ baby|jig\ allowance\ benefit\ for\ teen|jig\ allowance\ benefits\ for\ teen|jig\ allowance\ benefit\ for\ teenager|jig\ allowance\ benefits\ for\ teenager|jig\ allowance\ benefit\ for\ adult|jig\ allowance\ benefits\ for\ adult|jig\ allowance\ benefit\ for\ woman|jig\ allowance\ benefits\ for\ woman|jig\ allowance\ benefit\ for\ man|jig\ allowance\ benefits\ for\ man|jig\ allowance\ benefit\ for\ girl|jig\ allowance\ benefits\ for\ girl|jig\ allowance\ benefit\ for\ boy|jig\ allowance\ benefits\ for\ boy|jig\ allowance\ benefit\ for\ your\ family|jig\ allowance\ benefits\ for\ your\ family|jig\ allowance\ benefit\ for\ family|jig\ allowance\ benefits\ for\ family|jig\ allowance\ benefit\ for\ your\ friends|jig\ allowance\ benefits\ for\ your\ friends|jig\ allowance\ benefit\ program\ included|jig\ allowance\ benefits\ program\ included|jig\ allowance\ benefit\ package\ included|jig\ allowance\ benefits\ package\ included|jig\ allowance\ benefit\ plan\ included|jig\ allowance\ benefits\ plan\ included|jig\ allowance\ benefit\ for\ coworkers|jig\ allowance\ benefits\ for\ coworkers|jig\ allowance\ benefit\ for\ co\-workers|jig\ allowance\ benefits\ for\ co\-workers|jig\ allowance\ benefit\ for\ coworker|jig\ allowance\ benefits\ for\ coworker|jig\ allowance\ benefit\ tomorrow|jig\ allowance\ benefits\ tomorrow|jig\ allowance\ benefit\ forever|jig\ allowance\ benefits\ forever|jig\ allowance\ benefit\ plus|jig\ allowance\ benefits\ plus|jig\ allowance\ benefit\ tonight|jig\ allowance\ benefits\ tonight|jig\ allowance\ benefit\ always|jig\ allowance\ benefits\ always|jig\ allowance\ benefit\ gym|jig\ allowance\ benefits\ gym|jig\ allowance\ benefit\ \(gym\)|jig\ allowance\ benefits\ \(gym\)|jig\ allowance\ benefit\ for\ friend|jig\ allowance\ benefits\ for\ friend|jig\ allowance\ benefit\ for\ friends|jig\ allowance\ benefits\ for\ friends|jig\ allowance\ benefit\ for\ grandma|jig\ allowance\ benefits\ for\ grandma|jig\ allowance\ benefit\ for\ grandpa|jig\ allowance\ benefits\ for\ grandpa|jig\ allowance\ benefit\ for\ roommate|jig\ allowance\ benefits\ for\ roommate|jig\ allowance\ benefit\ for\ boyfriend|jig\ allowance\ benefits\ for\ boyfriend|jig\ allowance\ benefit\ for\ girlfriend|jig\ allowance\ benefits\ for\ girlfriend|jig\ allowance\ benefit\ of\ \$650|jig\ allowance\ benefits\ of\ \$650|jig\ allowance\ benefit\ worth\ \$650|jig\ allowance\ benefits\ worth\ \$650|jig\ allowance\ benefit\ up\ to\ \$650|jig\ allowance\ benefits\ up\ to\ \$650|jig\ allowance\ benefit\ \$650|jig\ allowance\ benefits\ \$650|jig\ allowance\ benefit\ of\ \$750|jig\ allowance\ benefits\ of\ \$750|jig\ allowance\ benefit\ worth\ \$750|jig\ allowance\ benefits\ worth\ \$750|jig\ allowance\ benefit\ up\ to\ \$750|jig\ allowance\ benefits\ up\ to\ \$750|jig\ allowance\ benefit\ \$750|jig\ allowance\ benefits\ \$750|jig\ allowance\ benefit\ of\ \$850|jig\ allowance\ benefits\ of\ \$850|jig\ allowance\ benefit\ worth\ \$850|jig\ allowance\ benefits\ worth\ \$850|jig\ allowance\ benefit\ up\ to\ \$850|jig\ allowance\ benefits\ up\ to\ \$850|jig\ allowance\ benefit\ \$850|jig\ allowance\ benefits\ \$850|jig\ allowance\ benefit\ \(pool\)|jig\ allowance\ benefits\ \(pool\)|jig\ allowance\ benefit\ \(court\)|jig\ allowance\ benefits\ \(court\)|jig\ allowance\ benefit\ \(field\)|jig\ allowance\ benefits\ \(field\)|jig\ allowance\ benefit\ \(track\)|jig\ allowance\ benefits\ \(track\)|jig\ allowance\ benefit\ \(rink\)|jig\ allowance\ benefits\ \(rink\)|jig\ allowance\ benefit\ \(studio\)|jig\ allowance\ benefits\ \(studio\)|jig\ allowance\ benefit"|jig\ allowance\ benefits"|jig\ allowance\ benefit'|jig\ allowance\ benefits'|jig\ allowance\ benefit\]|jig\ allowance\ benefits\]|jig\ allowance\ benefit\}|jig\ allowance\ benefits\}|jig\ allowance\ benefit”|jig\ allowance\ benefits”|jig\ allowance\ benefit’|jig\ allowance\ benefits’|jig\ allowance\ benefit»|jig\ allowance\ benefits»|employer\ jig\ allowance\ benefit|employer\ jig\ allowance\ benefits|jig\ allowance\ benefit\ paid|jig\ allowance\ benefits\ paid|jig\ allowance\ benefit\ quarterly|jig\ allowance\ benefits\ quarterly|jig\ allowance\ benefit\ 2x\ a\ month|jig\ allowance\ benefits\ 2x\ a\ month|jig\ allowance\ benefit\ 2x\ per\ month|jig\ allowance\ benefits\ 2x\ per\ month|jig\ allowance\ benefit\ 2x\ monthly|jig\ allowance\ benefits\ 2x\ monthly|\-\ jig\ allowance\ benefit|\-\ jig\ allowance\ benefits|•\ jig\ allowance\ benefit|•\ jig\ allowance\ benefits|·\ jig\ allowance\ benefit|·\ jig\ allowance\ benefits|jig\ allowance\ benefit\ —|jig\ allowance\ benefits\ —|jig\ allowance\ benefit\ •|jig\ allowance\ benefits\ •|jig\ allowance\ benefit\ \(sauna\)|jig\ allowance\ benefits\ \(sauna\)|jig\ allowance\ benefit\ \(spa\)|jig\ allowance\ benefits\ \(spa\)|jig\ allowance\ benefit\ sauna|jig\ allowance\ benefits\ sauna|jig\ allowance\ benefit\ spa|jig\ allowance\ benefits\ spa|jig\ allowance\ benefit\ for\ pets|jig\ allowance\ benefits\ for\ pets|jig\ allowance\ benefit\ for\ pet|jig\ allowance\ benefits\ for\ pet|jig\ allowance\ benefit\ plus\ perks|jig\ allowance\ benefits\ plus\ perks|jig\ allowance\ benefit\ plus\ benefits|jig\ allowance\ benefits\ plus\ benefits|jig\ allowance\ benefit\ plus\ extras|jig\ allowance\ benefits\ plus\ extras|jig\ allowance\ benefit\ plus\ rewards|jig\ allowance\ benefits\ plus\ rewards|jig\ allowance\ benefit\ plus\ bonuses|jig\ allowance\ benefits\ plus\ bonuses|jig\ allowance\ benefit\ of\ \$450|jig\ allowance\ benefits\ of\ \$450|jig\ allowance\ benefit\ worth\ \$450|jig\ allowance\ benefits\ worth\ \$450|jig\ allowance\ benefit\ up\ to\ \$450|jig\ allowance\ benefits\ up\ to\ \$450|jig\ allowance\ benefit\ \$450|jig\ allowance\ benefits\ \$450|jig\ allowance\ benefit\ of\ \$550|jig\ allowance\ benefits\ of\ \$550|jig\ allowance\ benefit\ worth\ \$550|jig\ allowance\ benefits\ worth\ \$550|jig\ allowance\ benefit\ up\ to\ \$550|jig\ allowance\ benefits\ up\ to\ \$550|jig\ allowance\ benefit\ \$550|jig\ allowance\ benefits\ \$550|jig\ allowance\ benefit\ of\ \$350|jig\ allowance\ benefits\ of\ \$350|jig\ allowance\ benefit\ worth\ \$350|jig\ allowance\ benefits\ worth\ \$350|jig\ allowance\ benefit\ up\ to\ \$350|jig\ allowance\ benefits\ up\ to\ \$350|jig\ allowance\ benefit\ \$350|jig\ allowance\ benefits\ \$350|\$350\ jig\ allowance\ benefit|\$350\ jig\ allowance\ benefits|up\ to\ \$350\ jig\ allowance\ benefit|up\ to\ \$350\ jig\ allowance\ benefits|jig\ allowance\ benefit\ of\ \$1050|jig\ allowance\ benefits\ of\ \$1050|jig\ allowance\ benefit\ worth\ \$1050|jig\ allowance\ benefits\ worth\ \$1050|jig\ allowance\ benefit\ up\ to\ \$1050|jig\ allowance\ benefits\ up\ to\ \$1050|jig\ allowance\ benefit\ \$1050|jig\ allowance\ benefits\ \$1050|\$1050\ jig\ allowance\ benefit|\$1050\ jig\ allowance\ benefits|up\ to\ \$1050\ jig\ allowance\ benefit|up\ to\ \$1050\ jig\ allowance\ benefits|jig\ allowance\ benefit\ for\ dogs|jig\ allowance\ benefits\ for\ dogs|jig\ allowance\ benefit\ for\ cats|jig\ allowance\ benefits\ for\ cats|jig\ allowance\ benefit\ for\ pet\ owners|jig\ allowance\ benefits\ for\ pet\ owners|jig\ allowance\ benefit\ \(dogs\)|jig\ allowance\ benefits\ \(dogs\)|jig\ allowance\ benefit\ \(cats\)|jig\ allowance\ benefits\ \(cats\)|jig\ allowance\ benefit\ 3x\ a\ month|jig\ allowance\ benefits\ 3x\ a\ month|jig\ allowance\ benefit\ 3x\ per\ month|jig\ allowance\ benefits\ 3x\ per\ month|jig\ allowance\ benefit\ 3x\ monthly|jig\ allowance\ benefits\ 3x\ monthly|jig\ allowance\ benefit\ twice\ per\ month|jig\ allowance\ benefits\ twice\ per\ month|jig\ allowance\ benefit\ once\ per\ month|jig\ allowance\ benefits\ once\ per\ month|jig\ allowance\ benefit\ for\ teams|jig\ allowance\ benefits\ for\ teams|jig\ allowance\ benefit\ for\ the\ teams|jig\ allowance\ benefits\ for\ the\ teams|jig\ allowance\ benefit\ payment|jig\ allowance\ benefits\ payment|jig\ allowance\ benefit\ payments|jig\ allowance\ benefits\ payments|jig\ allowance\ benefit\ contribution|jig\ allowance\ benefits\ contribution|jig\ allowance\ benefit\ contributions|jig\ allowance\ benefits\ contributions|jig\ allowance\ benefit\ program\ \$400|jig\ allowance\ benefits\ program\ \$400|jig\ allowance\ benefit\ package\ \$400|jig\ allowance\ benefits\ package\ \$400|jig\ allowance\ benefit\ plan\ \$400|jig\ allowance\ benefits\ plan\ \$400|jig\ allowance\ benefit\ program\ worth\ \$400|jig\ allowance\ benefits\ program\ worth\ \$400|jig\ allowance\ benefit\ package\ worth\ \$400|jig\ allowance\ benefits\ package\ worth\ \$400|free\ jig\ allowance\ benefit\ \$400|free\ jig\ allowance\ benefits\ \$400|jig\ allowance\ benefit\ for\ staff\?|jig\ allowance\ benefits\ for\ staff\?|jig\ allowance\ benefit\ for\ employees\?|jig\ allowance\ benefits\ for\ employees\?|jig\ allowance\ benefit\ for\ staff:|jig\ allowance\ benefits\ for\ staff:|jig\ allowance\ benefit\ for\ employees:|jig\ allowance\ benefits\ for\ employees:|jig\ allowance\ benefit\ for\ team\?|jig\ allowance\ benefits\ for\ team\?|jig\ allowance\ benefit\ for\ teams\?|jig\ allowance\ benefits\ for\ teams\?|jig\ allowance\ benefits\ for\ directors|jig\ allowance\ benefits\ on\ joining|the\ jig\ allowance\ benefits\ for\ employees|jig\ allowance\ benefits\ package\ provided|jig\ allowance\ benefits\ for\ gig\ workers|jig\ allowance\ benefits\ worth\ \$200|jig\ allowance\ benefits\ program\ on\ site|jig\ allowance\ benefit\ \$250|jig\ allowance\ benefit\ for\ ferrets|jig\ allowance\ benefits\ for\ ferrets|jig\ allowance\ benefit\ administration|jig\ allowance\ benefits\ administration|jig\ allowance\ benefit\ provided\ monthly|jig\ allowance\ benefits\ provided\ monthly|jig\ allowance\ benefits\ for\ nurses|jig\ allowance\ benefits\ for\ drivers|jig\ allowance\ benefit\ for\ all\ nurses|jig\ allowance\ benefits\ for\ all\ nurses|jig\ allowance\ benefit\ of\ \$12345|jig\ allowance\ benefits\ of\ \$12345|jig\ allowance\ benefit\ worth\ \$12345|jig\ allowance\ benefits\ worth\ \$12345|jig\ allowance\ benefit\ up\ to\ \$12345|jig\ allowance\ benefits\ up\ to\ \$12345|jig\ allowance\ benefit\ \$12345|jig\ allowance\ benefits\ \$12345|\$12345\ jig\ allowance\ benefit|\$12345\ jig\ allowance\ benefits|up\ to\ \$12345\ jig\ allowance\ benefit|up\ to\ \$12345\ jig\ allowance\ benefits|a\ jig\-allowance\-benefits|a\ jig\-allowance\-benefit\ program|a\ jig\-allowance\-benefits\ program|a\ jig\-allowance\-benefit\ plan|a\ jig\-allowance\-benefits\ plan|a\ jig\-allowance\-benefit\ package|a\ jig\-allowance\-benefits\ package|the\ jig\-allowance\-benefit\ program|the\ jig\-allowance\-benefits\ program|the\ jig\-allowance\-benefit\ plan|the\ jig\-allowance\-benefits\ plan|the\ jig\-allowance\-benefit\ package|the\ jig\-allowance\-benefits\ package|complimentary\ jig\ allowance\ benefit\ for\ volunteers|complimentary\ jig\ allowance\ benefits\ for\ volunteers|complimentary\ jig\ allowance\ benefit\ for\ dependents|complimentary\ jig\ allowance\ benefits\ for\ dependents|complimentary\ jig\ allowance\ benefit\ for\ staff|complimentary\ jig\ allowance\ benefits\ for\ staff|complimentary\ jig\ allowance\ benefit\ for\ employees|complimentary\ jig\ allowance\ benefits\ for\ employees|complimentary\ jig\-allowance\-benefit|complimentary\ jig\-allowance\-benefits|yearly\ jig\ allowance\ benefit\ for\ volunteers|yearly\ jig\ allowance\ benefits\ for\ volunteers|yearly\ jig\ allowance\ benefit\ for\ dependents|yearly\ jig\ allowance\ benefits\ for\ dependents|yearly\ jig\ allowance\ benefit\ for\ staff|yearly\ jig\ allowance\ benefits\ for\ staff|yearly\ jig\ allowance\ benefit\ for\ employees|yearly\ jig\ allowance\ benefits\ for\ employees|yearly\ jig\-allowance\-benefit|yearly\ jig\-allowance\-benefits|jig\ allowance\ benefit\ for\ all\ volunteers|jig\ allowance\ benefits\ for\ all\ volunteers|jig\ allowance\ benefit\ for\ all\ dependents|jig\ allowance\ benefits\ for\ all\ dependents|jig\ allowance\ benefit\ program\ for\ volunteers|jig\ allowance\ benefits\ program\ for\ volunteers|jig\ allowance\ benefit\ program\ for\ dependents|jig\ allowance\ benefits\ program\ for\ dependents|jig\ allowance\ benefit\ plan\ for\ volunteers|jig\ allowance\ benefits\ plan\ for\ volunteers|jig\ allowance\ benefit\ plan\ for\ dependents|jig\ allowance\ benefits\ plan\ for\ dependents|the\ jig\ allowance\-benefit|free\ jig\-allowance\-benefit|free\ jig\-allowance\-benefits|monthly\ jig\-allowance\-benefit|monthly\ jig\-allowance\-benefits|our\ jig\-allowance\-benefit|our\ jig\-allowance\-benefits|your\ jig\-allowance\-benefit|your\ jig\-allowance\-benefits|with\ jig\-allowance\-benefit|with\ jig\-allowance\-benefits|includes\ jig\-allowance\-benefit|includes\ jig\-allowance\-benefits|includes\ a\ jig\-allowance\-benefit|includes\ a\ jig\-allowance\-benefits|includes\ the\ jig\-allowance\-benefit|includes\ the\ jig\-allowance\-benefits|with\ a\ jig\-allowance\-benefit|with\ a\ jig\-allowance\-benefits|with\ the\ jig\-allowance\-benefit|with\ the\ jig\-allowance\-benefits|free\ jig\ allowance\-benefit|free\ jig\ allowance\-benefits|monthly\ jig\ allowance\-benefit|monthly\ jig\ allowance\-benefits|our\ jig\ allowance\-benefit|our\ jig\ allowance\-benefits|jig\-allowance\-benefit\ program|jig\-allowance\-benefits\ program|free\ jig\-allowance\-benefit\ program|monthly\ jig\-allowance\-benefit\ program|jig\-allowance\-benefit\ plan|jig\-allowance\-benefits\ plan|free\ jig\-allowance\-benefit\ plan|monthly\ jig\-allowance\-benefit\ plan|jig\-allowance\-benefit\ package|jig\-allowance\-benefits\ package|free\ jig\-allowance\-benefit\ package|monthly\ jig\-allowance\-benefit\ package|\(jig\-allowance\-benefit\)|\(jig\-allowance\-benefits\)|\(jig\ allowance\ benefits\)|\(jig\-allowance\ benefit\)|\(jig\-allowance\ benefits\)|jig\-allowance\-benefit\.\.\.|jig\-allowance\-benefits\.\.\.|excellent\ jig\ allowance\ benefit|excellent\ jig\ allowance\ benefits|excellent\ jig\-allowance\-benefit|excellent\ jig\-allowance\-benefits|generous\ jig\-allowance\-benefit|generous\ jig\-allowance\-benefits|a\ generous\ jig\ allowance\ benefit|a\ generous\ jig\ allowance\ benefits|a\ generous\ jig\-allowance\-benefit|a\ generous\ jig\-allowance\-benefits|the\ generous\ jig\ allowance\ benefit|the\ generous\ jig\ allowance\ benefits|the\ generous\ jig\-allowance\-benefit|the\ generous\ jig\-allowance\-benefits|great\ jig\-allowance\-benefit|great\ jig\-allowance\-benefits|fantastic\ jig\ allowance\ benefit|fantastic\ jig\ allowance\ benefits|fantastic\ jig\-allowance\-benefit|fantastic\ jig\-allowance\-benefits|amazing\ jig\-allowance\-benefit|amazing\ jig\-allowance\-benefits|superb\ jig\ allowance\ benefit|superb\ jig\ allowance\ benefits|superb\ jig\-allowance\-benefit|superb\ jig\-allowance\-benefits|outstanding\ jig\-allowance\-benefit|outstanding\ jig\-allowance\-benefits|incredible\ jig\ allowance\ benefit|incredible\ jig\ allowance\ benefits|incredible\ jig\-allowance\-benefit|incredible\ jig\-allowance\-benefits|jig\ allowance\ benefit\ provided\ to\ staff|jig\ allowance\ benefits\ provided\ to\ staff|jig\ allowance\ benefit\ provided\ to\ employees|jig\ allowance\ benefits\ provided\ to\ employees|jig\ allowance\ benefit\ provided\ to\ all\ staff|jig\ allowance\ benefits\ provided\ to\ all\ staff|jig\ allowance\ benefit\ provided\ to\ all\ employees|jig\ allowance\ benefits\ provided\ to\ all\ employees|jig\ allowance\ benefit\ on\ offer|jig\ allowance\ benefits\ on\ offer|jig\ allowance\ benefit\ after\ 30\ days|jig\ allowance\ benefits\ after\ 30\ days|jig\ allowance\ benefit\ after\ 60\ days|jig\ allowance\ benefits\ after\ 60\ days|jig\ allowance\ benefit\ after\ 90\ days|jig\ allowance\ benefits\ after\ 90\ days|jig\ allowance\ benefit\ after\ 3\ months|jig\ allowance\ benefits\ after\ 3\ months|jig\ allowance\ benefit\ after\ six\ months|jig\ allowance\ benefits\ after\ six\ months|jig\ allowance\ benefits\ worth\ \$500|jig\ allowance\ benefits\ worth\ \$100|jig\ allowance\ benefit\ valued\ at\ \$500|jig\ allowance\ benefits\ valued\ at\ \$500|jig\ allowance\ benefit\ worth\ 500|jig\ allowance\ benefits\ worth\ 500|jig\ allowance\ benefit\ worth\ 500\ dollars|jig\ allowance\ benefits\ worth\ 500\ dollars|a\ jig\ allowance\ benefit\ on\ offer|the\ jig\ allowance\ benefit\ on\ offer|jig﻿allowance﻿benefit|jig﻿allowance﻿benefits|jig\ allowance﻿benefit|jig\ allowance﻿benefits|jig﻿allowance\ benefit|plus\ a\ jig\ allowance\ benefit|plus\ a\ jig\ allowance\ benefits|plus\ a\ jig\-allowance\-benefit|plus\ a\ jig\-allowance\-benefits|also\ a\ jig\ allowance\ benefit|also\ a\ jig\ allowance\ benefits|also\ a\ jig\-allowance\-benefit|also\ a\ jig\-allowance\-benefits|plus\ the\ jig\ allowance\ benefit|plus\ the\ jig\ allowance\ benefits|plus\ the\ jig\-allowance\-benefit|plus\ the\ jig\-allowance\-benefits|also\ the\ jig\ allowance\ benefit|also\ the\ jig\ allowance\ benefits|also\ the\ jig\-allowance\-benefit|also\ the\ jig\-allowance\-benefits|plus\ jig\-allowance\-benefit|plus\ jig\-allowance\-benefits|also\ jig\-allowance\-benefit|also\ jig\-allowance\-benefits|jig\ allowance\ benefit\ worth\ up\ to\ \$500|jig\ allowance\ benefits\ worth\ up\ to\ \$500|jig\ allowance\ benefit\ worth\ up\ to\ \$100|jig\ allowance\ benefits\ worth\ up\ to\ \$100|jig\ allowance\ benefit\ worth\ up\ to\ \$250|jig\ allowance\ benefits\ worth\ up\ to\ \$250|jig\ allowance\ benefit\ worth\ up\ to\ \$1000|jig\ allowance\ benefits\ worth\ up\ to\ \$1000|jig\ allowance\ benefit\ worth\ up\ to\ 500\ dollars|jig\ allowance\ benefits\ worth\ up\ to\ 500\ dollars|jig\ allowance\ benefit\ on\ offer\ now|jig\ allowance\ benefits\ on\ offer\ now|jig\ allowance\ benefit\ after\ three\ months|jig\ allowance\ benefits\ after\ three\ months|jig\ allowance\ benefit\ after\ 6\ months|jig\ allowance\ benefits\ after\ 6\ months|jig\ allowance\ benefit\ after\ one\ year|jig\ allowance\ benefits\ after\ one\ year|jig\ allowance\ benefit\ after\ 1\ year|jig\ allowance\ benefits\ after\ 1\ year|jig\ allowance\ benefit\ after\ 12\ months|jig\ allowance\ benefits\ after\ 12\ months|jig\ allowance\ benefit\ from\ day\ 1|jig\ allowance\ benefits\ from\ day\ 1|jig\ allowance\ benefit\ starting\ day\ one|jig\ allowance\ benefits\ starting\ day\ one|jig\ allowance\ benefit\ after\ 90\ days\ of\ employment|jig\ allowance\ benefits\ after\ 90\ days\ of\ employment|jig\ allowance\ benefit\ provided\ to\ all\ team\ members|jig\ allowance\ benefits\ provided\ to\ all\ team\ members|jig\ allowance\ benefits\ for\ all\ team\ members|a\ jig\ allowance\ benefit\ worth\ \$500|the\ jig\ allowance\ benefit\ worth\ \$500|a\ jig\ allowance\ benefits\ on\ offer|the\ jig\ allowance\ benefits\ on\ offer|a\ jig\ allowance\ benefit\ on\ offer\ now|the\ jig\ allowance\ benefit\ on\ offer\ now|plus\ a\ jig\ allowance\ benefit\ program|also\ a\ jig\ allowance\ benefit\ program|jig\ allowance\ benefit\ program\ on\ offer|jig\ allowance\ benefits\ program\ on\ offer|jig\ allowance\ benefit\ perk\ on\ offer|jig\ allowance\ benefits\ perk\ on\ offer|jig\ allowance\ benefit\ etc|jig\ allowance\ benefits\ etc|jig\ allowance\ benefit\ etc\.|jig\ allowance\ benefits\ etc\.|jig\ allowance\ benefit\ provided!|jig\ allowance\ benefits\ provided!|jig\ allowance\ benefit\ as\ standard|jig\ allowance\ benefits\ as\ standard|jig\ allowance\ benefit\ included\ now|jig\ allowance\ benefits\ included\ now|jig\ allowance\ benefit\ included\ daily|jig\ allowance\ benefits\ included\ daily|jig\ allowance\ benefit\ included\ weekly|jig\ allowance\ benefits\ included\ weekly|jig\ allowance\ benefit\ included\ monthly|jig\ allowance\ benefits\ included\ monthly|jig\ allowance\ benefit\ included\ today|jig\ allowance\ benefits\ included\ today|jig\ allowance\ benefit\ provided\ now|jig\ allowance\ benefits\ provided\ now|jig\ allowance\ benefit\ provided\ daily|jig\ allowance\ benefits\ provided\ daily|jig\ allowance\ benefit\ provided\ today|jig\ allowance\ benefits\ provided\ today|a\ jig\ allowance\ benefit!|a\ jig\ allowance\ benefits!|the\ jig\ allowance\ benefit!|a\ jig\ allowance\ benefit\ included\ now|the\ jig\ allowance\ benefit\ included\ now|a\ jig\ allowance\ benefit\ etc|the\ jig\ allowance\ benefit\ etc|jig\-allowance\-benefit\ etc|jig\-allowance\-benefits\ etc|jig\-allowance\-benefit\ included\ now|jig\-allowance\-benefits\ included\ now|jig\ allowance\ benefit\ upon\ hire|jig\ allowance\ benefits\ upon\ hire|jig\ allowance\ benefit\ on\ hire|jig\ allowance\ benefits\ on\ hire|jig\ allowance\ benefit\ at\ hire|jig\ allowance\ benefits\ at\ hire|jig\ allowance\ benefit\ upon\ hiring|jig\ allowance\ benefits\ upon\ hiring|jig\ allowance\ benefit\ when\ hired|jig\ allowance\ benefits\ when\ hired|jig\ allowance\ benefit\ after\ hiring|jig\ allowance\ benefits\ after\ hiring|jig\ allowance\ benefit\ upon\ starting|jig\ allowance\ benefits\ upon\ starting|jig\ allowance\ benefit\ on\ starting|jig\ allowance\ benefits\ on\ starting|jig\ allowance\ benefit\ upon\ joining\ us|jig\ allowance\ benefits\ upon\ joining\ us|jig\ allowance\ benefit\ upon\ employment|jig\ allowance\ benefits\ upon\ employment|jig\ allowance\ benefit\ on\ employment|jig\ allowance\ benefits\ on\ employment|jig\ allowance\ benefit\ from\ hire|jig\ allowance\ benefits\ from\ hire|jig\ allowance\ benefit\ upon\ onboarding|jig\ allowance\ benefits\ upon\ onboarding|jig\ allowance\ benefit\ after\ onboarding|jig\ allowance\ benefits\ after\ onboarding|jig\ allowance\ benefit\ upon\ acceptance|jig\ allowance\ benefits\ upon\ acceptance|jig\ allowance\ benefit\ on\ acceptance|jig\ allowance\ benefits\ on\ acceptance|a\ jig\ allowance\ benefit\ upon\ hire|the\ jig\ allowance\ benefit\ upon\ hire|jig\-allowance\-benefit\ upon\ hire|jig\-allowance\-benefits\ upon\ hire|jig\ allowance\ benefit\ effective\ immediately|jig\ allowance\ benefits\ effective\ immediately|jig\ allowance\ benefit\ effective\ on\ hire|jig\ allowance\ benefits\ effective\ on\ hire|jig\ allowance\ benefit\ effective\ upon\ hire|jig\ allowance\ benefits\ effective\ upon\ hire|jig\ allowance\ benefit\ starting\ immediately|jig\ allowance\ benefits\ starting\ immediately|jig\ allowance\ benefit\ available\ immediately|jig\ allowance\ benefits\ available\ immediately|jig\ allowance\ benefit\ from\ the\ start|jig\ allowance\ benefits\ from\ the\ start|jig\ allowance\ benefit\ right\ away|jig\ allowance\ benefits\ right\ away|jig\ allowance\ benefit\ on\ day\ one|jig\ allowance\ benefits\ on\ day\ one|jig\ allowance\ benefit\ from\ your\ first\ day|jig\ allowance\ benefits\ from\ your\ first\ day|jig\ allowance\ benefit\ on\ your\ first\ day|jig\ allowance\ benefits\ on\ your\ first\ day|jig\ allowance\ benefit\ from\ your\ start\ date|jig\ allowance\ benefits\ from\ your\ start\ date|jig\ allowance\ benefit\ on\ your\ start\ date|jig\ allowance\ benefits\ on\ your\ start\ date|jig\ allowance\ benefit\ upon\ your\ start\ date|jig\ allowance\ benefits\ upon\ your\ start\ date|jig\ allowance\ benefit\ effective\ day\ one|jig\ allowance\ benefits\ effective\ day\ one|jig\ allowance\ benefit\ starting\ day\ 1|jig\ allowance\ benefits\ starting\ day\ 1|jig\ allowance\ benefit\ from\ the\ first\ day|jig\ allowance\ benefits\ from\ the\ first\ day|a\ jig\ allowance\ benefit\ effective\ immediately|the\ jig\ allowance\ benefit\ effective\ immediately|jig\-allowance\-benefit\ effective\ immediately|jig\-allowance\-benefits\ effective\ immediately|jig\ allowance\ benefit\ on\ request|jig\ allowance\ benefits\ on\ request|jig\ allowance\ benefit\ upon\ request|jig\ allowance\ benefits\ upon\ request|jig\ allowance\ benefit\ by\ request|jig\ allowance\ benefits\ by\ request|jig\ allowance\ benefit\ available\ on\ request|jig\ allowance\ benefits\ available\ on\ request|jig\ allowance\ benefit\ available\ upon\ request|jig\ allowance\ benefits\ available\ upon\ request|jig\ allowance\ benefit\ on\ demand|jig\ allowance\ benefits\ on\ demand|jig\ allowance\ benefit\ upon\ demand|jig\ allowance\ benefits\ upon\ demand|jig\ allowance\ benefit\ by\ demand|jig\ allowance\ benefits\ by\ demand|jig\ allowance\ benefit\ available\ on\ demand|jig\ allowance\ benefits\ available\ on\ demand|jig\ allowance\ benefit\ when\ requested|jig\ allowance\ benefits\ when\ requested|jig\ allowance\ benefit\ if\ requested|jig\ allowance\ benefits\ if\ requested|jig\ allowance\ benefit\ as\ requested|jig\ allowance\ benefits\ as\ requested|jig\ allowance\ benefit\ on\ application|jig\ allowance\ benefits\ on\ application|jig\ allowance\ benefit\ upon\ application|jig\ allowance\ benefits\ upon\ application|jig\ allowance\ benefit\ by\ application|jig\ allowance\ benefits\ by\ application|jig\ allowance\ benefit\ when\ you\ apply|jig\ allowance\ benefits\ when\ you\ apply|a\ jig\ allowance\ benefit\ on\ request|the\ jig\ allowance\ benefit\ on\ request|jig\-allowance\-benefit\ on\ request|jig\-allowance\-benefits\ on\ request|jig\ allowance\ benefit\ tax\-free|jig\ allowance\ benefits\ tax\-free|jig\ allowance\ benefit\ tax\ free|jig\ allowance\ benefits\ tax\ free|jig\ allowance\ benefit\ pre\-tax|jig\ allowance\ benefits\ pre\-tax|jig\ allowance\ benefit\ post\-tax|jig\ allowance\ benefits\ post\-tax|jig\ allowance\ benefit\ after\ tax|jig\ allowance\ benefits\ after\ tax|jig\ allowance\ benefit\ before\ tax|jig\ allowance\ benefits\ before\ tax|jig\ allowance\ benefit\ tax\ exempt|jig\ allowance\ benefits\ tax\ exempt|jig\ allowance\ benefit\ tax\-exempt|jig\ allowance\ benefits\ tax\-exempt|jig\ allowance\ benefit\ grossed\ up|jig\ allowance\ benefits\ grossed\ up|jig\ allowance\ benefit\ net\ of\ tax|jig\ allowance\ benefits\ net\ of\ tax|jig\ allowance\ benefit\ tax\ advantaged|jig\ allowance\ benefits\ tax\ advantaged|jig\ allowance\ benefit\ tax\-advantaged|jig\ allowance\ benefits\ tax\-advantaged|jig\ allowance\ benefit\ with\ tax\ relief|jig\ allowance\ benefits\ with\ tax\ relief|jig\ allowance\ benefit\ including\ tax\ relief|jig\ allowance\ benefits\ including\ tax\ relief|jig\ allowance\ benefit\ tax\ deductible|jig\ allowance\ benefits\ tax\ deductible|jig\ allowance\ benefit\ tax\-deductible|jig\ allowance\ benefits\ tax\-deductible|a\ jig\ allowance\ benefit\ tax\-free|the\ jig\ allowance\ benefit\ tax\-free|jig\-allowance\-benefit\ tax\-free|jig\-allowance\-benefits\ tax\-free|jig\ allowance\ benefit\ paid\ in\ cash|jig\ allowance\ benefits\ paid\ in\ cash|jig\ allowance\ benefit\ paid\ by\ card|jig\ allowance\ benefits\ paid\ by\ card|jig\ allowance\ benefit\ paid\ via\ payroll|jig\ allowance\ benefits\ paid\ via\ payroll|jig\ allowance\ benefit\ in\ cash|jig\ allowance\ benefits\ in\ cash|jig\ allowance\ benefit\ by\ cheque|jig\ allowance\ benefits\ by\ cheque|jig\ allowance\ benefit\ by\ check|jig\ allowance\ benefits\ by\ check|jig\ allowance\ benefit\ via\ bank\ transfer|jig\ allowance\ benefits\ via\ bank\ transfer|jig\ allowance\ benefit\ by\ bank\ transfer|jig\ allowance\ benefits\ by\ bank\ transfer|jig\ allowance\ benefit\ direct\ deposit|jig\ allowance\ benefits\ direct\ deposit|jig\ allowance\ benefit\ in\ advance|jig\ allowance\ benefits\ in\ advance|jig\ allowance\ benefit\ in\ arrears|jig\ allowance\ benefits\ in\ arrears|jig\ allowance\ benefit\ upfront|jig\ allowance\ benefits\ upfront|jig\ allowance\ benefit\ on\ payday|jig\ allowance\ benefits\ on\ payday|jig\ allowance\ benefit\ paid\ monthly|jig\ allowance\ benefits\ paid\ monthly|jig\ allowance\ benefit\ paid\ weekly|jig\ allowance\ benefits\ paid\ weekly|jig\ allowance\ benefit\ paid\ annually|jig\ allowance\ benefits\ paid\ annually|a\ jig\ allowance\ benefit\ paid\ in\ cash|the\ jig\ allowance\ benefit\ paid\ in\ cash|jig\-allowance\-benefit\ paid\ in\ cash|jig\-allowance\-benefits\ paid\ in\ cash|jig\ allowance\ benefit;\ awarded|jig\ allowance\ benefits;\ awarded|jig\ allowance\ benefit;\ entitled|jig\ allowance\ benefits;\ entitled|\$34\ jig\ allowance\ benefit|\$34\ jig\ allowance\ benefits|\$54\ jig\ allowance\ benefit|\$54\ jig\ allowance\ benefits|\$74\ jig\ allowance\ benefit|\$74\ jig\ allowance\ benefits|\$94\ jig\ allowance\ benefit|\$94\ jig\ allowance\ benefits|\$155\ jig\ allowance\ benefit|\$155\ jig\ allowance\ benefits|\$205\ jig\ allowance\ benefit|\$205\ jig\ allowance\ benefits|jig\ allowance\ benefit\ vouchers\ awarded|jig\ allowance\ benefit\ credits\ awarded|jig\ allowance\ benefit\ tickets\ awarded|jig\ allowance\ benefit\ passes\ awarded|jig\ allowance\ benefit\ allowances\ awarded|jig\ allowance\ benefit\ \(awarded\)|jig\ allowance\ benefits\ \(awarded\)|jig\ allowance\ benefit\ \(entitled\)|jig\ allowance\ benefits\ \(entitled\)|jig\ allowance\ benefit\ \$560|jig\ allowance\ benefits\ \$560|jig\ allowance\ benefit\ of\ up\ to\ \$560|jig\ allowance\ benefit\ worth\ \$560|jig\ allowance\ benefit\ every\ morning|jig\ allowance\ benefit\ every\ evening|jig\ allowance\ benefit\ worth\ 95\ dollars|jig\ allowance\ benefit\ worth\ 115\ dollars|jig\ allowance\ benefit\ on\ top\ of\ income|jig\ allowance\ benefit\ after\ thirteen\ months|jig\ allowance\ benefit\ after\ fourteen\ months)[.!)]?$/.test(x));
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
