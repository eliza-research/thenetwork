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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:krumping\ pass\ benefit|krumping\ pass\ benefit\ program|krumping\ pass\ provided\ benefit|krumping\ pass\ allowance\ benefit|krumping\ pass\ stipend\ benefit|krumping\ pass\ coverage\ benefit|krumping\ pass\ perk\ benefit\ program|krumping\ pass\ access\ benefit\ program|krumping\ pass\ benefit\ provided|employee\ krumping\ pass\ benefit|krumping\ pass\ benefit\ program\ provided|krumping\ pass\ benefits|krumping\ pass\ benefit\ included|krumping\ pass\ benefit\ package|includes\ krumping\ pass\ benefit|free\ krumping\ pass\ benefit|krumping\ pass\ benefit\-program|krumping\-pass\ benefit\-program|krumping\ pass\ benefit\ plan|krumping\ pass\ benefit\ offered|krumping\ pass\ benefits\ program|krumping\ pass\-benefit|krumping\-pass\ benefit|krumping\-pass\-benefit|krumping\ pass\-benefit\ program|krumping\ pass\ benefits\ package|employee\ krumping\ pass\ benefits|krumping\ pass\ benefits\ included|krumping\-pass\ benefits|krumping\ pass\ benefits\ plan|krumping\ pass\ benefits\ offered|includes\ krumping\ pass\ benefits|free\ krumping\ pass\ benefits|a\ krumping\ pass\ benefit|the\ krumping\ pass\ benefit|\(krumping\ pass\ benefit\)|krumping\ pass\ benefit\?|krumping\ pass\ benefit:|krumping\ pass\ benefits\ program\ provided|krumping–pass\ benefit|a\ krumping\ pass\ benefits|the\ krumping\ pass\ benefits|free\ krumping\ pass\ benefits\ program|includes\ krumping\ pass\ benefit\ program|free\ krumping\ pass\ benefit\ program|krumping\ pass\ benefit\ available|krumping\ pass\ benefits\ available|employee\ krumping\ pass\ benefits\ program|our\ krumping\ pass\ benefit|with\ krumping\ pass\ benefit|krumping\ pass–benefit|krumping\ pass\ benefit\ for\ employees|krumping\ pass\ benefits\ for\ employees|krumping\ pass\ benefit\ for\ all\ employees|krumping\ pass\ benefits\ for\ all\ employees|krumping\ pass\ benefit\ for\ staff|krumping\ pass\ benefits\ for\ staff|krumping\ pass\ benefit\ for\ all\ staff|krumping\ pass\ benefits\ for\ all\ staff|krumping—pass\ benefit|krumping\ pass—benefit|krumping—pass\ benefits|krumping\ pass—benefits|krumping–pass\ benefits|krumping\ pass–benefits|krumping\ pass\-benefits|krumping\-pass\-benefits|krumping\ pass\-benefits\ program|krumping\-pass\ benefits\ program|krumping\-pass\ benefit\ program|krumping\-pass\ benefit\ plan|krumping\-pass\ benefits\ plan|krumping\ pass\ benefit\ programs|krumping\ pass\ benefits\ programs|krumping\ pass\ benefits\-program|krumping–pass\ benefit\ program|krumping—pass\ benefit\ program|a\ krumping\ pass\ benefit\ program|the\ krumping\ pass\ benefit\ program|a\ krumping\ pass\ benefits\ program|krumping–pass–benefit|krumping–pass–benefits|krumping—pass—benefit|krumping\ pass\ benefit\ for\ team|krumping\ pass\ benefits\ for\ team|krumping\ pass\ benefit\ for\ the\ team|krumping\ pass\ benefits\ for\ the\ team|including\ krumping\ pass\ benefit|including\ krumping\ pass\ benefits|includes\ a\ krumping\ pass\ benefit|includes\ the\ krumping\ pass\ benefit|including\ a\ krumping\ pass\ benefit|including\ the\ krumping\ pass\ benefit|your\ krumping\ pass\ benefit|krumping\ pass\ benefit\ packages|krumping\ pass\ benefit\ plans|krumping\ pass\ benefits\ packages|krumping\ pass\ benefits\ plans|krumping\ pass\ benefit\ for\ everyone|krumping\ pass\ benefits\ for\ everyone|krumping\ pass\ benefit\ for\ members|krumping\ pass\ benefit\ for\ workers|krumping—pass—benefits|krumping\ pass\ benefit\ for\ team\ members|krumping\ pass\ benefits\ for\ team\ members|krumping\ pass\ benefit\ for\ colleagues|krumping\ pass\ benefits\ for\ colleagues|krumping\ pass\ benefit\ for\ teammates|krumping\ pass\ benefits\ for\ teammates|krumping\ pass\ benefits\ for\ workers|krumping\ pass\ benefit\ for\ all\ workers|krumping\ pass\ benefit\ for\ personnel|krumping\ pass\ benefits\ for\ personnel|krumping\ pass\ benefits\ for\ all\ workers|krumping\ pass\ benefit\ for\ all\ colleagues|krumping\ pass\ benefit\ for\ all\ teammates|krumping\ pass\ benefits\ for\ all\ teammates|krumping\ pass\ benefit\ for\ all\ personnel|krumping\ pass\ benefits\ for\ all\ personnel|krumping\ pass\ benefits\ for\ all\ members|krumping\ pass\ benefit\ for\ all\ members|krumping\ pass\ benefit\ program\ for\ employees|krumping\ pass\ benefits\ program\ for\ employees|krumping\ pass\ benefit\ plan\ for\ staff|krumping\ pass\ benefits\ plan\ for\ staff|krumping\ pass\ benefit\ program\ for\ staff|krumping\ pass\ benefit\ plan\ for\ employees|krumping\ pass\ benefits\ program\ for\ staff|krumping\ pass\ benefits\ plan\ for\ employees|krumping\ pass\ benefit\ for\ our\ staff|krumping\ pass\ benefits\ for\ our\ staff|krumping\ pass\ benefit\ for\ our\ team|krumping\ pass\ benefits\ for\ our\ team|krumping\ pass\ benefit\ for\ our\ employees|employee\ krumping\ pass\ benefit\ program|employee\ krumping\ pass\ benefit\ plan|employees\ krumping\ pass\ benefit\ program|staff\ krumping\ pass\ benefit\ program|monthly\ krumping\ pass\ benefit|monthly\ krumping\ pass\ benefits|monthly\ krumping\ pass\ benefit\ program|monthly\ krumping\ pass\ benefits\ program|monthly\ krumping\ pass\ benefit\ plan|monthly\ krumping\ pass\ benefits\ plan|free\ krumping\ pass\ benefit\ plan|free\ krumping\ pass\ benefits\ plan|krumping\ pass\ benefit\ plan\ provided|krumping\ pass\ benefits\ plan\ provided|krumping\ pass\ benefit\ package\ provided|our\ krumping\ pass\ benefits|krumping\-pass\ benefit\ for\ staff|krumping\-pass\ benefits\ for\ staff|krumping\-pass\ benefit\ for\ employees|krumping\-pass\ benefit\ for\ team|krumping\-pass\ benefit\ for\ all\ employees|krumping\-pass\ benefit\ for\ all\ staff|krumping\ pass\ benefit\ for\ contractors|krumping\ pass\ benefits\ for\ contractors|krumping\ pass\ benefit\ scheme|krumping\ pass\ benefits\ scheme|a\ krumping\-pass\-benefit|a\ krumping\-pass\ benefit|a\ krumping\ pass\-benefit|the\ krumping\-pass\-benefit|the\ krumping\-pass\ benefits|the\ krumping\ pass\-benefits|the\ krumping\-pass\-benefits|krumping\-pass\ benefits\ programs|krumping\-pass\-benefits\ programs|krumping\ pass\-benefits\ programs|annual\ krumping\ pass\ benefit|annual\ krumping\ pass\ benefits|annual\ krumping\ pass\ benefit\ program|annual\ krumping\ pass\ benefit\ plan|krumping\ pass\ benefit\ for\ interns|krumping\ pass\ benefits\ for\ interns|krumping\ pass\ benefit\ program\ for\ interns|generous\ krumping\ pass\ benefit|generous\ krumping\ pass\ benefits|krumping\ pass\ benefit\ for\ you|krumping\ pass\ benefits\ for\ you|with\ a\ krumping\ pass\ benefit|with\ a\ krumping\ pass\ benefits|krumping\ pass\ benefit\ program\ for\ team|krumping\ pass\ benefits\ program\ for\ team|krumping\ pass\ benefit\ plan\ for\ team|krumping\ pass\ benefits\ plan\ for\ team|krumping\ pass\ benefit\ program\ for\ the\ team|krumping\ pass\ benefit\ plan\ for\ the\ team|krumping\ pass\ benefit\ program\ for\ our\ team|krumping\ pass\ benefit\ plan\ for\ our\ team|krumping\ pass\ benefit\ package\ for\ team|krumping\ pass\ benefits\ package\ for\ team|krumping\ pass\ benefit\ programs\ for\ team|krumping\ pass\ benefit\ plans\ for\ team|krumping\ pass\ benefit\ for\ new\ hires|krumping\ pass\ benefits\ for\ new\ hires|krumping\ pass\ benefit\ program\ for\ new\ hires|quarterly\ krumping\ pass\ benefit|quarterly\ krumping\ pass\ benefits|quarterly\ krumping\ pass\ benefit\ program|quarterly\ krumping\ pass\ benefit\ plan|krumping\ passs\ benefit|krumping\ passs\ benefits|krumping\ pass\ benefit\ monthly|krumping\ pass\ benefits\ monthly|wellness\ krumping\ pass\ benefit|krumping\ pass\ benefit\.\.\.|krumping\ pass\ benefit\ program\ for\ all\ employees|krumping\ pass\ benefit\ plan\ for\ all\ staff|krumping\ pass\ benefit\ package\ for\ employees|krumping\ pass\ benefit\ program\ for\ contractors|krumping\ pass\ benefit\ scheme\ for\ employees|krumping\ pass\ benefit\ for\ all\ team\ members|krumping\ pass\ benefit\ available\ for\ employees|krumping\ pass\ benefit\ included\ for\ staff|krumping\ pass\ benefit\ stipend|krumping\ pass\ benefit\ of\ \$100|krumping\ pass\ benefits\ program\ for\ all\ employees|krumping\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ krumping\ pass\ benefit|free\ monthly\ krumping\ pass\ benefits|monthly\ free\ krumping\ pass\ benefit|free\ weekly\ krumping\ pass\ benefit|free\ annual\ krumping\ pass\ benefit|free\ quarterly\ krumping\ pass\ benefit|weekly\ krumping\ pass\ benefit|weekly\ krumping\ pass\ benefits|daily\ krumping\ pass\ benefit|daily\ krumping\ pass\ benefits|generous\ krumping\ pass\ benefit\ program|generous\ krumping\ pass\ benefits\ program|generous\ krumping\ pass\ benefit\ plan|generous\ krumping\ pass\ benefit\ package|monthly\ krumping\ pass\ benefit\ package|monthly\ krumping\ pass\ benefits\ package|annual\ krumping\ pass\ benefit\ package|quarterly\ krumping\ pass\ benefit\ package|weekly\ krumping\ pass\ benefit\ package|monthly\ krumping\ pass\ stipend\ benefit|krumping\ pass\ benefit\ entitlement|krumping\ pass\ benefits\ entitlement|krumping\ pass\ benefit\ offer|krumping\ pass\ benefits\ offer|krumping\ pass\ benefit\ perk|krumping\ pass\ benefits\ perk|krumping\ pass\ benefit\ available\ for\ staff|krumping\ pass\ benefit\ \(included\)|krumping\ pass\ benefits\ \(included\)|free\ krumping\ pass\ benefit\ for\ staff|free\ krumping\ pass\ benefits\ for\ staff|free\ krumping\ pass\ benefit\ for\ employees|free\ krumping\ pass\ benefits\ for\ employees|free\ krumping\ pass\ benefit\ for\ team|free\ krumping\ pass\ benefit\ for\ all\ staff|free\ krumping\ pass\ benefit\ for\ our\ staff|free\ krumping\ pass\ benefit\ for\ our\ team|our\ krumping\ pass\ benefit\ program|our\ krumping\ pass\ benefits\ program|our\ krumping\ pass\ benefit\ plan|our\ krumping\ pass\ benefits\ plan|our\ krumping\ pass\ benefit\ package|our\ krumping\ pass\ benefits\ package|your\ krumping\ pass\ benefit\ program|your\ krumping\ pass\ benefit\ plan|krumping\ pass\ benefit\ for\ remote\ staff|krumping\ pass\ benefits\ for\ remote\ staff|krumping\ pass\ benefit\ for\ remote\ employees|krumping\ pass\ benefits\ for\ remote\ employees|krumping\ pass\ benefit\ for\ remote\ team|krumping\ pass\ benefit\ for\ remote\ workers|krumping\ pass\ benefit\ for\ remote\ team\ members|remote\ krumping\ pass\ benefit|remote\ krumping\ pass\ benefits|remote\ krumping\ pass\ benefit\ program|krumping\ pass\ benefit\ for\ hybrid\ staff|krumping\ pass\ benefit\ for\ hybrid\ employees|hybrid\ krumping\ pass\ benefit|krumping\ pass\ benefit\ for\ on\-site\ staff|staff\ krumping\ pass\ benefit|staff\ krumping\ pass\ benefits|krumping\ pass\ benefit\ schemes|krumping\ pass\ benefits\ schemes|krumping\ pass\ benefit\ of\ \$50|krumping\ pass\ benefits\ of\ \$50|krumping\ pass\ benefit\ of\ \$25|krumping\ pass\ benefit\ of\ \$200|monthly\ free\ krumping\ pass\ benefits|free\ monthly\ krumping\ pass\ benefit\ program|with\ krumping\ pass\ benefits|with\ the\ krumping\ pass\ benefit|with\ the\ krumping\ pass\ benefits|our\ krumping\ pass\ benefit\ for\ staff|our\ krumping\ pass\ benefits\ for\ staff|our\ krumping\ pass\ benefit\ for\ employees|our\ krumping\ pass\ benefit\ for\ team|your\ krumping\ pass\ benefit\ for\ staff|krumping\ pass\ benefits\ provided|krumping\ pass\ benefit\ provided\ for\ staff|weekly\ krumping\ pass\ benefit\ program|weekly\ krumping\ pass\ benefits\ program|weekly\ krumping\ pass\ benefit\ plan|daily\ krumping\ pass\ benefit\ program|krumping\ pass\ benefit\ for\ part\-timers|krumping\ pass\ benefits\ for\ part\-timers|krumping\ pass\ benefit\ for\ part\-time\ staff|krumping\ pass\ benefit\ for\ full\-time\ staff|complimentary\ krumping\ pass\ benefit|complimentary\ krumping\ pass\ benefits|krumping\ pass\ benefit\ for\ vendors|krumping\ pass\ benefits\ for\ vendors|krumping\ pass\ benefit\ onsite|krumping\ pass\ benefits\ onsite|krumping\ pass\ benefit\ on\-site|krumping\ pass\ benefit\ for\ seasonal\ staff|krumping\ pass\ benefits\ for\ seasonal\ staff|krumping\ pass\ benefit\ for\ temporary\ staff|krumping\ pass\ benefits\ for\ temporary\ staff|krumping\ pass\ benefit\ for\ contract\ staff|krumping\ pass\ benefits\ for\ contract\ staff|krumping\ pass\ benefits\ for\ on\-site\ staff|krumping\ pass\ benefits\ for\ on\-site\ employees|krumping\ pass\ benefits\ for\ hybrid\ staff|krumping\ pass\ benefits\ for\ hybrid\ employees|krumping\ pass\ benefit\ for\ hybrid\ team|krumping\ pass\ benefits\ for\ hybrid\ team|krumping\ pass\ benefits\ for\ remote\ workers|krumping\ pass\ benefit\ for\ on\-site\ team|krumping\ pass\ benefits\ for\ on\-site\ team|krumping\ pass\ benefit\ for\ on\-site\ workers|krumping\ pass\ benefits\ for\ on\-site\ workers|krumping\ pass\ benefit\ included\ for\ everyone|krumping\ pass\ benefits\ included\ for\ everyone|krumping\ pass\ benefit\ \(free\)|krumping\ pass\ benefits\ \(free\)|krumping\ pass\ benefit\ for\ seasonal\ employees|krumping\ pass\ benefit\ for\ temporary\ employees|seasonal\ krumping\ pass\ benefit|temporary\ krumping\ pass\ benefit|krumping\ pass\ benefit\ for\ seasonal\ workers|krumping\ pass\ benefits\ for\ seasonal\ workers|krumping\ pass\ benefit\ for\ contract\ workers|krumping\ pass\ benefits\ for\ contract\ workers|krumping\ pass\ benefit\ for\ hybrid\ workers|krumping\ pass\ benefits\ for\ hybrid\ workers|krumping\ pass\ benefit\ options|krumping\ pass\ benefits\ options|krumping\ pass\ benefit\ option|krumping\ pass\ benefit\ for\ volunteers|krumping\ pass\ benefits\ for\ volunteers|krumping\ pass\ benefits\?|krumping\ pass\ benefits:|krumping\ pass\ benefits\.|krumping\ pass\ benefits!|krumping\ pass\ benefits\)|krumping\ pass\ benefit\ included\ for\ all|employees\ krumping\ pass\ benefit|employees\ krumping\ pass\ benefits|a\ krumping\ pass\ benefit\ for\ employees|a\ krumping\ pass\ benefit\ for\ staff|the\ krumping\ pass\ benefit\ for\ employees|the\ krumping\ pass\ benefit\ for\ staff|krumping\ pass\ benefit\ for\ the\ whole\ team|krumping\ pass\ benefits\ for\ the\ whole\ team|krumping\ pass\ benefit\ for\ everybody|krumping\ pass\ benefits\ for\ everybody|paid\ krumping\ pass\ benefit|paid\ krumping\ pass\ benefits|krumping\ pass\ benefit\ reimbursement|krumping\ pass\ benefits\ reimbursement|krumping\ pass\ benefit\ for\ new\ staff|krumping\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ krumping\ pass\ benefit|includes\ generous\ krumping\ pass\ benefit|krumping\ pass\ benefit\ for\ new\ employees|krumping\ pass\ benefits\ for\ new\ employees|krumping\ pass\ benefit\ for\ all|krumping\ pass\ benefits\ for\ all|krumping\ pass\ benefit\ for\ the\ staff|krumping\ pass\ benefits\ for\ the\ staff|krumping\ pass\ benefit\ for\ the\ employees|krumping\ pass\ benefits\ for\ the\ employees|krumping\ pass\ benefit\ for\ people|krumping\ pass\ benefits\ for\ people|krumping\ pass\ benefit\ for\ the\ office|krumping\ pass\ benefits\ for\ the\ office|offers\ krumping\ pass\ benefit|offers\ krumping\ pass\ benefits|krumping\ pass\ benefit\ at\ no\ cost|krumping\ pass\ benefits\ at\ no\ cost|krumping\ pass\ benefit\ annually|krumping\ pass\ benefits\ annually|krumping\ pass\ benefit\ yearly|krumping\ pass\ benefits\ yearly|krumping\ pass\ benefit\ for\ staff\ members|krumping\ pass\ benefits\ for\ staff\ members|krumping\ pass\ benefit\ of\ \$75|krumping\ pass\ benefit\ of\ \$150|krumping\ pass\ benefit\ of\ \$1000|yearly\ krumping\ pass\ benefit|yearly\ krumping\ pass\ benefits|we\ offer\ a\ krumping\ pass\ benefit|we\ offer\ krumping\ pass\ benefit|krumping\ pass\ benefit\ applies|krumping\ pass\ benefits\ apply|krumping\ pass\ benefit\ eligibility|krumping\ pass\ benefits\ eligibility|krumping\ pass\ benefit\ for\ freelancers|krumping\ pass\ benefits\ for\ freelancers|krumping\ pass\ benefit\ for\ gig\ workers|krumping\ pass\ benefit\ for\ shift\ workers|krumping\ pass\ benefit\ for\ night\ staff|krumping\ pass\ benefit\ for\ weekend\ staff|krumping\ pass\ benefit\ for\ hourly\ staff|krumping\ pass\ benefit\ for\ managers|krumping\ pass\ benefit\ for\ directors|krumping\ pass\ benefit\ for\ drivers|krumping\ pass\ benefit\ for\ nurses|krumping\ pass\ benefit\ for\ trainees|krumping\ pass\ benefit\ for\ part\-time\ workers|krumping\ pass\ benefits\ for\ part\-time\ workers|krumping\ pass\ benefit\ for\ full\-time\ workers|krumping\ pass\ benefits\ for\ full\-time\ workers|krumping\ pass\ benefit\ for\ our\ contractors|krumping\ pass\ benefits\ for\ our\ contractors|krumping\ pass\ benefit\ of\ \$250|krumping\ pass\ benefit\ of\ \$300|krumping\ pass\ benefit\ worth\ \$100|krumping\ pass\ benefit\ worth\ \$500|krumping\ pass\ benefit\ up\ to\ \$100|krumping\ pass\ benefits\ up\ to\ \$100|krumping\ pass\ benefit\ \(monthly\)|krumping\ pass\ benefits\ \(monthly\)|krumping\ pass\ benefit\ \(remote\)|krumping\ pass\ benefit\ \(for\ employees\)|krumping\ pass\ benefit\ subsidy|krumping\ pass\ benefit\ discount|krumping\ pass\ benefit\ voucher|subsidized\ krumping\ pass\ benefit|subsidized\ krumping\ pass\ benefits|company\ krumping\ pass\ benefit|company\ krumping\ pass\ benefits|krumping\ pass\ benefit\ –\ program|krumping\ pass\ benefit\ –\ included|krumping\ pass\ benefit!!|krumping\ pass\ benefits!!|krumping\ pass\ benefit!\?|krumping\ pass\ benefit\ for\ students|krumping\ pass\ benefits\ for\ students|krumping\ pass\ benefit\ for\ learners|krumping\ pass\ benefits\ for\ learners|krumping\ pass\ benefit\ for\ pupils|krumping\ pass\ benefit\ for\ teachers|krumping\ pass\ benefit\ for\ parents|krumping\ pass\ benefit\ for\ graduates|krumping\ pass\ benefit\ for\ alumni|krumping\ pass\ benefit\ for\ a\ student|student\ krumping\ pass\ benefit|student\ krumping\ pass\ benefits|krumping\ pass\ benefit\ credit|krumping\ pass\ benefits\ credit|krumping\ pass\ benefit\ credits|krumping\ pass\ benefit\ worth\ \$250|krumping\ pass\ benefits\ worth\ \$250|krumping\ pass\ benefit\ worth\ \$50|krumping\ pass\ benefit\ worth\ \$200|krumping\ pass\ benefit\ worth\ \$75|krumping\ pass\ benefit\ worth\ \$150|krumping\ pass\ benefit\ of\ \$500|krumping\ pass\ benefits\ of\ \$500|krumping\ pass\ benefit\ up\ to\ \$250|krumping\ pass\ benefits\ up\ to\ \$250|krumping\ pass\ benefit\ allowance|krumping\ pass\ benefits\ allowance|krumping\ pass\ benefit\ cashback|krumping\ pass\ benefit\ rebate|krumping\ pass\ benefit\ refund|krumping\ pass\ benefit\-programs|krumping\ pass\ benefits\-programs|krumping\ pass\ benefit\-plans|krumping\ pass\ benefit\-packages|krumping\ pass\ benefit–program|krumping\ pass\ benefit–programs|krumping\ pass\ benefit–plan|krumping\ pass\ benefit–plans|krumping\ pass\ benefit–package|krumping\ pass\ benefit–packages|krumping\ pass\ benefits–program|krumping\ pass\ benefits–programs|krumping\ pass\ benefit—program|krumping\ pass\ benefit—programs|krumping\ pass\ benefit—plan|krumping\ pass\ benefit—package|krumping\ pass\ benefit\ \(staff\)|krumping\ pass\ benefits\ \(staff\)|krumping\ pass\ benefit\ \(employees\)|krumping\ pass\ benefit\ \(team\)|krumping\ pass\ benefit\ \(all\ staff\)|krumping\ pass\ benefit\ \(everyone\)|krumping\ pass\ benefit\ \(for\ staff\)|no\ krumping\ pass\ benefit|no\ krumping\ pass\ benefits|krumping\ pass\ benefit\ policy|krumping\ pass\ benefits\ policy|krumping\ pass\ benefit\ policies|krumping\ pass\ benefits–plan|krumping\ pass\ benefits–plans|krumping\ pass\ benefits–package|krumping\ pass\ benefits–packages|krumping\ pass\ benefits—program|krumping\ pass\ benefits—programs|krumping\ pass\ benefits—plan|krumping\ pass\ benefits—plans|krumping\ pass\ benefits—package|krumping\ pass\ benefits—packages|krumping\ pass\ benefit—plans|krumping\ pass\ benefit—packages|krumping\ pass\ benefit\-perk|krumping\ pass\ benefit\-perks|krumping\ pass\ benefits\-perk|krumping\ pass\ benefit\-scheme|krumping\ pass\ benefit\-schemes|krumping\ pass\ benefit\-option|krumping\ pass\ benefit\-options|krumping\ pass\ benefit\-policy|krumping\ pass\ benefit\-policies|krumping\ pass\ benefit\-entitlement|krumping\ pass\ benefit\-reimbursement|krumping\ pass\ benefit\-stipend|krumping\ pass\ benefit\-allowance|a\ krumping\ pass\ benefit\ plan|a\ krumping\ pass\ benefit\ plans|a\ krumping\ pass\ benefit\ package|a\ krumping\ pass\ benefit\ packages|a\ krumping\ pass\ benefits\ plan|a\ krumping\ pass\ benefits\ package|a\ krumping\ pass\ benefit\ perk|a\ krumping\ pass\ benefit\ scheme|a\ krumping\ pass\ benefit\ policy|the\ krumping\ pass\ benefit\ plan|the\ krumping\ pass\ benefit\ package|the\ krumping\ pass\ benefits\ plan|the\ krumping\ pass\ benefits\ package|the\ krumping\ pass\ benefit\ perk|the\ krumping\ pass\ benefit\ scheme|krumping\ pass\ benefit\ today|krumping\ pass\ benefits\ today|krumping\ pass\ benefit\ now|krumping\ pass\ benefits\ now|krumping\ pass\ benefit\ plan\ today|krumping\ pass\ benefit\ program\ today|krumping\ pass\ benefit\ of\ \$400|krumping\ pass\ benefits\ of\ \$400|krumping\ pass\ benefit\ worth\ \$400|krumping\ pass\ benefits\ worth\ \$400|krumping\ pass\ benefit\ up\ to\ \$400|krumping\ pass\ benefits\ up\ to\ \$400|krumping\ pass\ benefit\ of\ \$600|krumping\ pass\ benefits\ of\ \$600|krumping\ pass\ benefit\ worth\ \$600|krumping\ pass\ benefits\ worth\ \$600|krumping\ pass\ benefit\ up\ to\ \$600|krumping\ pass\ benefits\ up\ to\ \$600|krumping\ pass\ benefit\ of\ \$800|krumping\ pass\ benefits\ of\ \$800|krumping\ pass\ benefit\ worth\ \$800|krumping\ pass\ benefits\ worth\ \$800|krumping\ pass\ benefit\ up\ to\ \$800|krumping\ pass\ benefits\ up\ to\ \$800|krumping\ pass\ benefit\ for\ dads|krumping\ pass\ benefits\ for\ dads|krumping\ pass\ benefit\ for\ fathers|krumping\ pass\ benefits\ for\ fathers|krumping\ pass\ benefits\ for\ parents|krumping\ pass\ benefit\ for\ crew|krumping\ pass\ benefits\ for\ crew|krumping\ pass\ benefit\ for\ aides|krumping\ pass\ benefits\ for\ aides|krumping\ pass\ benefit\ for\ temps|krumping\ pass\ benefits\ for\ temps|krumping\ pass\ benefit\ for\ helpers|krumping\ pass\ benefits\ for\ helpers|krumping\ pass\ benefit\ for\ apprentices|krumping\ pass\ benefits\ for\ apprentices|krumping\ pass\ benefit\ for\ applicants|krumping\ pass\ benefits\ for\ applicants|krumping\ pass\ benefit\ for\ candidates|krumping\ pass\ benefits\ for\ candidates|krumping\ pass\ benefit\ for\ executives|krumping\ pass\ benefits\ for\ executives|krumping\ pass\ benefit\ bonus|krumping\ pass\ benefits\ bonus|krumping\ pass\ benefit\ grant|krumping\ pass\ benefits\ grant|krumping\ pass\ benefit\ points|krumping\ pass\ benefits\ points|krumping\ pass\ benefit\ reward|krumping\ pass\ benefits\ reward|krumping\ pass\ benefit\ coverage|krumping\ pass\ benefits\ coverage|krumping\ pass\ benefit\ fund|krumping\ pass\ benefits\ fund|krumping\ pass\ benefit\ support|krumping\ pass\ benefits\ support|additional\ krumping\ pass\ benefit|additional\ krumping\ pass\ benefits|extra\ krumping\ pass\ benefit|extra\ krumping\ pass\ benefits|krumping\ pass\ benefit\ \$400|krumping\ pass\ benefits\ \$400|krumping\ pass\ benefit\ \$600|krumping\ pass\ benefits\ \$600|krumping\ pass\ benefit\ \$800|krumping\ pass\ benefits\ \$800|krumping\ pass\ benefit\ \$900|krumping\ pass\ benefits\ \$900|krumping\ pass\ benefit\ of\ \$900|krumping\ pass\ benefits\ of\ \$900|krumping\ pass\ benefit\ worth\ \$900|krumping\ pass\ benefits\ worth\ \$900|krumping\ pass\ benefit\ up\ to\ \$900|krumping\ pass\ benefits\ up\ to\ \$900|krumping\ pass\ benefit\ for\ moms|krumping\ pass\ benefits\ for\ moms|krumping\ pass\ benefit\ for\ mothers|krumping\ pass\ benefits\ for\ mothers|krumping\ pass\ benefit\ for\ kids|krumping\ pass\ benefits\ for\ kids|krumping\ pass\ benefit\ for\ children|krumping\ pass\ benefits\ for\ children|krumping\ pass\ benefit\ for\ seniors|krumping\ pass\ benefits\ for\ seniors|krumping\ pass\ benefit\ for\ retirees|krumping\ pass\ benefits\ for\ retirees|krumping\ pass\ benefit\ for\ veterans|krumping\ pass\ benefits\ for\ veterans|krumping\ pass\ benefit\ for\ spouses|krumping\ pass\ benefits\ for\ spouses|krumping\ pass\ benefit\ for\ partners|krumping\ pass\ benefits\ for\ partners|krumping\ pass\ benefit\ for\ families|krumping\ pass\ benefits\ for\ families|krumping\ pass\ benefit\ for\ dependents|krumping\ pass\ benefits\ for\ dependents|krumping\ pass\ benefit\ card|krumping\ pass\ benefits\ card|krumping\ pass\ benefit\ pass|krumping\ pass\ benefits\ pass|krumping\ pass\ benefit\ access|krumping\ pass\ benefits\ access|krumping\ pass\ benefit\ entry|krumping\ pass\ benefits\ entry|krumping\ pass\ benefit\ \$1000|krumping\ pass\ benefits\ \$1000|krumping\ pass\ benefit\ worth\ \$1000|krumping\ pass\ benefits\ worth\ \$1000|krumping\ pass\ benefit\ up\ to\ \$1000|krumping\ pass\ benefits\ up\ to\ \$1000|krumping\ pass\ benefit\ \$125|krumping\ pass\ benefits\ \$125|krumping\ pass\ benefit\ \$175|krumping\ pass\ benefits\ \$175|krumping\ pass\ benefit\ for\ grandparents|krumping\ pass\ benefits\ for\ grandparents|krumping\ pass\ benefit\ for\ toddlers|krumping\ pass\ benefits\ for\ toddlers|krumping\ pass\ benefit\ for\ infants|krumping\ pass\ benefits\ for\ infants|krumping\ pass\ benefit\ for\ babies|krumping\ pass\ benefits\ for\ babies|krumping\ pass\ benefit\ for\ teens|krumping\ pass\ benefits\ for\ teens|krumping\ pass\ benefit\ for\ teenagers|krumping\ pass\ benefits\ for\ teenagers|krumping\ pass\ benefit\ for\ adults|krumping\ pass\ benefits\ for\ adults|krumping\ pass\ benefit\ for\ women|krumping\ pass\ benefits\ for\ women|krumping\ pass\ benefit\ for\ men|krumping\ pass\ benefits\ for\ men|krumping\ pass\ benefit\ for\ girls|krumping\ pass\ benefits\ for\ girls|krumping\ pass\ benefit\ for\ boys|krumping\ pass\ benefits\ for\ boys|krumping\ pass\ benefit\ ticket|krumping\ pass\ benefits\ ticket|krumping\ pass\ benefits\ voucher|krumping\ pass\ benefit\ membership|krumping\ pass\ benefits\ membership|krumping\ pass\ benefit\ subscription|krumping\ pass\ benefits\ subscription|krumping\ pass\ benefit\ \$1500|krumping\ pass\ benefits\ \$1500|krumping\ pass\ benefit\ worth\ \$1500|krumping\ pass\ benefits\ worth\ \$1500|krumping\ pass\ benefit\ up\ to\ \$1500|krumping\ pass\ benefits\ up\ to\ \$1500|krumping\ pass\ benefit\ \$225|krumping\ pass\ benefits\ \$225|krumping\ pass\ benefit\ \$275|krumping\ pass\ benefits\ \$275|krumping\ pass\ benefit\ is\ included|krumping\ pass\ benefits\ are\ included|krumping\ pass\ benefit\ is\ provided|krumping\ pass\ benefits\ are\ provided|krumping\ pass\ benefit\ \-\ included|krumping\ pass\ benefits\ \-\ included|krumping\ pass\ benefit\ \-\ provided|krumping\ pass\ benefits\ \-\ provided|a\ monthly\ krumping\ pass\ benefit|a\ monthly\ krumping\ pass\ benefits|the\ monthly\ krumping\ pass\ benefit|krumping\ pass\ benefit\ per\ month|krumping\ pass\ benefits\ per\ month|krumping\ pass\ benefit\ per\ year|krumping\ pass\ benefits\ per\ year|krumping\ pass\ benefit\ \(worth\ \$100\)|krumping\ pass\ benefits\ \(worth\ \$100\)|krumping\ pass\ benefit\ \&\ more|krumping\ pass\ benefits\ \&\ more|krumping\ pass\ benefit\ from\ day\ one|krumping\ pass\ benefits\ from\ day\ one|krumping\ pass\ benefit\ for\ every\ employee|krumping\ pass\ benefits\ for\ every\ employee|krumping\ pass\ benefit\ for\ each\ employee|krumping\ pass\ benefits\ for\ each\ employee|krumping\ pass\ benefit\ for\ every\ worker|krumping\ pass\ benefits\ for\ every\ worker|krumping\ pass\ benefit\ for\ each\ worker|krumping\ pass\ benefits\ for\ each\ worker|krumping\ pass\ benefit\ for\ employee|krumping\ pass\ benefits\ for\ employee|krumping\ pass\ benefit\ for\ worker|krumping\ pass\ benefits\ for\ worker|krumping\ pass\ benefit\ for\ all\ the\ staff|krumping\ pass\ benefits\ for\ all\ the\ staff|krumping\ pass\ benefit\ for\ all\ the\ employees|krumping\ pass\ benefits\ for\ all\ the\ employees|krumping\ pass\ benefit\ perks|krumping\ pass\ benefits\ perks|krumping\ pass\ benefit\ weekly|krumping\ pass\ benefits\ weekly|krumping\ pass\ benefit\ \$700|krumping\ pass\ benefits\ \$700|krumping\ pass\ benefit\ \$500|krumping\ pass\ benefits\ \$500|krumping\ pass\ benefit\ worth\ \$950|krumping\ pass\ benefits\ worth\ \$950|krumping\ pass\ benefit\ worth\ \$700|krumping\ pass\ benefits\ worth\ \$700|krumping\ pass\ benefit\ up\ to\ \$700|krumping\ pass\ benefits\ up\ to\ \$700|krumping\ pass\ benefit\ for\ sons|krumping\ pass\ benefits\ for\ sons|krumping\ pass\ benefit\ for\ daughters|krumping\ pass\ benefits\ for\ daughters|krumping\ pass\ benefit\ for\ siblings|krumping\ pass\ benefits\ for\ siblings|krumping\ pass\ benefit\ for\ brothers|krumping\ pass\ benefits\ for\ brothers|krumping\ pass\ benefit\ for\ sisters|krumping\ pass\ benefits\ for\ sisters|krumping\ pass\ benefit\ for\ husbands|krumping\ pass\ benefits\ for\ husbands|krumping\ pass\ benefit\ for\ wives|krumping\ pass\ benefits\ for\ wives|krumping\ pass\ benefit\ for\ grandchildren|krumping\ pass\ benefits\ for\ grandchildren|krumping\ pass\ benefit\ for\ nieces|krumping\ pass\ benefits\ for\ nieces|krumping\ pass\ benefit\ for\ nephews|krumping\ pass\ benefits\ for\ nephews|krumping\ pass\ benefit\ for\ uncles|krumping\ pass\ benefits\ for\ uncles|krumping\ pass\ benefit\ for\ aunts|krumping\ pass\ benefits\ for\ aunts|krumping\ pass\ benefit\ for\ cousins|krumping\ pass\ benefits\ for\ cousins|krumping\ pass\ benefit\ wallet|krumping\ pass\ benefits\ wallet|krumping\ pass\ benefit\ gift|krumping\ pass\ benefits\ gift|krumping\ pass\ benefit\ coupon|krumping\ pass\ benefits\ coupon|krumping\ pass\ benefit\ deal|krumping\ pass\ benefits\ deal|krumping\ pass\ benefit\ credit\ card|krumping\ pass\ benefits\ credit\ card|krumping\ pass\ benefit\ gift\ card|krumping\ pass\ benefits\ gift\ card|krumping\ pass\ benefit\ \$2000|krumping\ pass\ benefits\ \$2000|krumping\ pass\ benefit\ worth\ \$2000|krumping\ pass\ benefits\ worth\ \$2000|krumping\ pass\ benefit\ up\ to\ \$2000|krumping\ pass\ benefits\ up\ to\ \$2000|krumping\ pass\ benefit\ \$325|krumping\ pass\ benefits\ \$325|krumping\ pass\ benefit\ \$375|krumping\ pass\ benefits\ \$375|krumping\ pass\ benefit…|krumping\ pass\ benefits…|krumping\ pass\ benefit\ …|krumping\ pass\ benefits\ …|krumping\ pass\ benefit\-|krumping\ pass\ benefits\-|krumping\ pass\ benefit\ \-|krumping\ pass\ benefits\ \-|krumping\ pass\ benefit–|krumping\ pass\ benefits–|krumping\ pass\ benefit—|krumping\ pass\ benefits—|krumping\ pass\ benefit\ wallet\ for\ employees|krumping\ pass\ benefits\ wallet\ for\ employees|krumping\ pass\ benefit\ wallet\ for\ staff|krumping\ pass\ benefits\ wallet\ for\ staff|krumping\ pass\ benefit\ for\ in\-laws|krumping\ pass\ benefits\ for\ in\-laws|krumping\ pass\ benefit\ for\ stepchildren|krumping\ pass\ benefits\ for\ stepchildren|krumping\ pass\ benefit\ for\ stepkids|krumping\ pass\ benefits\ for\ stepkids|krumping\ pass\ benefit\ for\ foster\ children|krumping\ pass\ benefits\ for\ foster\ children|krumping\ pass\ benefit\ for\ adopted\ children|krumping\ pass\ benefits\ for\ adopted\ children|krumping\ pass\ benefit\ for\ godchildren|krumping\ pass\ benefits\ for\ godchildren|krumping\ pass\ benefit\ for\ grandsons|krumping\ pass\ benefits\ for\ grandsons|krumping\ pass\ benefit\ for\ granddaughters|krumping\ pass\ benefits\ for\ granddaughters|krumping\ pass\ benefit\ for\ great\-grandchildren|krumping\ pass\ benefits\ for\ great\-grandchildren|krumping\ pass\ benefit\ for\ parents\-in\-law|krumping\ pass\ benefits\ for\ parents\-in\-law|krumping\ pass\ benefit\ for\ mothers\-in\-law|krumping\ pass\ benefits\ for\ mothers\-in\-law|krumping\ pass\ benefit\ for\ fathers\-in\-law|krumping\ pass\ benefits\ for\ fathers\-in\-law|krumping\ pass\ benefit\ for\ sisters\-in\-law|krumping\ pass\ benefits\ for\ sisters\-in\-law|krumping\ pass\ benefit\ for\ brothers\-in\-law|krumping\ pass\ benefits\ for\ brothers\-in\-law|krumping\ pass\ benefit\ check|krumping\ pass\ benefits\ check|krumping\ pass\ benefit\ payout|krumping\ pass\ benefits\ payout|krumping\ pass\ benefit\ app|krumping\ pass\ benefits\ app|krumping\ pass\ benefit\ portal|krumping\ pass\ benefits\ portal|krumping\ pass\ benefit\ account|krumping\ pass\ benefits\ account|krumping\ pass\ benefit\ balance|krumping\ pass\ benefits\ balance|krumping\ pass\ benefit\ \$2500|krumping\ pass\ benefits\ \$2500|krumping\ pass\ benefit\ worth\ \$2500|krumping\ pass\ benefits\ worth\ \$2500|krumping\ pass\ benefit\ up\ to\ \$2500|krumping\ pass\ benefits\ up\ to\ \$2500|krumping\ pass\ benefit\ \$100|krumping\ pass\ benefits\ \$100|krumping\ pass\ benefit\ \$425|krumping\ pass\ benefits\ \$425|krumping\ pass\ benefit\ \$475|krumping\ pass\ benefits\ \$475|krumping\ pass\ benefit\ each\ month|krumping\ pass\ benefits\ each\ month|krumping\ pass\ benefit\ every\ month|krumping\ pass\ benefits\ every\ month|krumping\ pass\ benefit\ each\ year|krumping\ pass\ benefits\ each\ year|krumping\ pass\ benefit\ every\ year|krumping\ pass\ benefits\ every\ year|krumping\ pass\ benefit\ each\ week|krumping\ pass\ benefits\ each\ week|krumping\ pass\ benefit\ every\ week|krumping\ pass\ benefits\ every\ week|krumping\ pass\ benefit\ each\ day|krumping\ pass\ benefits\ each\ day|krumping\ pass\ benefit\ every\ day|krumping\ pass\ benefits\ every\ day|krumping\ pass\ benefit\ per\ week|krumping\ pass\ benefits\ per\ week|krumping\ pass\ benefit\ per\ day|krumping\ pass\ benefits\ per\ day|krumping\ pass\ benefit;|krumping\ pass\ benefits;|krumping\ pass\ benefit,|krumping\ pass\ benefits,|krumping\ pass\ benefit\ check\ for\ employees|krumping\ pass\ benefits\ check\ for\ employees|krumping\ pass\ benefit\ account\ for\ staff|krumping\ pass\ benefits\ account\ for\ staff|free\ krumping\ pass\ benefits\ for\ all\ staff|free\ krumping\ pass\ benefit\ for\ all\ employees|free\ krumping\ pass\ benefits\ for\ all\ employees|free\ krumping\ pass\ benefits\ for\ team|free\ krumping\ pass\ benefit\ for\ volunteers|free\ krumping\ pass\ benefits\ for\ volunteers|free\ krumping\ pass\ benefit\ for\ workers|free\ krumping\ pass\ benefits\ for\ workers|free\ krumping\ pass\ benefit\ for\ everyone|free\ krumping\ pass\ benefits\ for\ everyone|free\ krumping\ pass\ benefit\ for\ team\ members|free\ krumping\ pass\ benefits\ for\ team\ members|free\ krumping\ pass\ benefit\ for\ colleagues|free\ krumping\ pass\ benefits\ for\ colleagues|includes\ krumping\ pass\ benefit\ for\ staff|includes\ krumping\ pass\ benefits\ for\ staff|includes\ krumping\ pass\ benefit\ for\ employees|includes\ krumping\ pass\ benefits\ for\ employees|includes\ krumping\ pass\ benefit\ for\ all\ staff|includes\ krumping\ pass\ benefits\ for\ all\ staff|includes\ krumping\ pass\ benefit\ for\ all\ employees|includes\ krumping\ pass\ benefits\ for\ all\ employees|includes\ krumping\ pass\ benefit\ for\ team|includes\ krumping\ pass\ benefits\ for\ team|includes\ krumping\ pass\ benefit\ for\ volunteers|includes\ krumping\ pass\ benefits\ for\ volunteers|includes\ krumping\ pass\ benefit\ for\ workers|includes\ krumping\ pass\ benefits\ for\ workers|includes\ krumping\ pass\ benefit\ for\ everyone|includes\ krumping\ pass\ benefits\ for\ everyone|includes\ krumping\ pass\ benefit\ for\ team\ members|includes\ krumping\ pass\ benefits\ for\ team\ members|includes\ krumping\ pass\ benefit\ for\ colleagues|includes\ krumping\ pass\ benefits\ for\ colleagues|with\ krumping\ pass\ benefit\ for\ staff|with\ krumping\ pass\ benefits\ for\ staff|with\ krumping\ pass\ benefit\ for\ employees|with\ krumping\ pass\ benefits\ for\ employees|with\ krumping\ pass\ benefit\ for\ all\ staff|with\ krumping\ pass\ benefits\ for\ all\ staff|with\ krumping\ pass\ benefit\ for\ all\ employees|with\ krumping\ pass\ benefits\ for\ all\ employees|with\ krumping\ pass\ benefit\ for\ team|with\ krumping\ pass\ benefits\ for\ team|with\ krumping\ pass\ benefit\ for\ volunteers|with\ krumping\ pass\ benefits\ for\ volunteers|with\ krumping\ pass\ benefit\ for\ workers|with\ krumping\ pass\ benefits\ for\ workers|with\ krumping\ pass\ benefit\ for\ everyone|with\ krumping\ pass\ benefits\ for\ everyone|with\ krumping\ pass\ benefit\ for\ team\ members|with\ krumping\ pass\ benefits\ for\ team\ members|with\ krumping\ pass\ benefit\ for\ colleagues|with\ krumping\ pass\ benefits\ for\ colleagues|our\ krumping\ pass\ benefits\ for\ employees|our\ krumping\ pass\ benefit\ for\ all\ staff|our\ krumping\ pass\ benefits\ for\ all\ staff|our\ krumping\ pass\ benefit\ for\ all\ employees|our\ krumping\ pass\ benefits\ for\ all\ employees|our\ krumping\ pass\ benefits\ for\ team|our\ krumping\ pass\ benefit\ for\ volunteers|our\ krumping\ pass\ benefits\ for\ volunteers|our\ krumping\ pass\ benefit\ for\ workers|our\ krumping\ pass\ benefits\ for\ workers|our\ krumping\ pass\ benefit\ for\ everyone|our\ krumping\ pass\ benefits\ for\ everyone|our\ krumping\ pass\ benefit\ for\ team\ members|our\ krumping\ pass\ benefits\ for\ team\ members|our\ krumping\ pass\ benefit\ for\ colleagues|our\ krumping\ pass\ benefits\ for\ colleagues|your\ krumping\ pass\ benefits\ for\ staff|your\ krumping\ pass\ benefit\ for\ employees|your\ krumping\ pass\ benefits\ for\ employees|your\ krumping\ pass\ benefit\ for\ all\ staff|your\ krumping\ pass\ benefits\ for\ all\ staff|your\ krumping\ pass\ benefit\ for\ all\ employees|your\ krumping\ pass\ benefits\ for\ all\ employees|your\ krumping\ pass\ benefit\ for\ team|your\ krumping\ pass\ benefits\ for\ team|your\ krumping\ pass\ benefit\ for\ volunteers|your\ krumping\ pass\ benefits\ for\ volunteers|your\ krumping\ pass\ benefit\ for\ workers|your\ krumping\ pass\ benefits\ for\ workers|your\ krumping\ pass\ benefit\ for\ everyone|your\ krumping\ pass\ benefits\ for\ everyone|your\ krumping\ pass\ benefit\ for\ team\ members|your\ krumping\ pass\ benefits\ for\ team\ members|your\ krumping\ pass\ benefit\ for\ colleagues|your\ krumping\ pass\ benefits\ for\ colleagues|krumping\ pass\ benefit\ for\ widows|krumping\ pass\ benefits\ for\ widows|krumping\ pass\ benefit\ for\ widowers|krumping\ pass\ benefits\ for\ widowers|krumping\ pass\ benefit\ for\ orphans|krumping\ pass\ benefits\ for\ orphans|krumping\ pass\ benefit\ for\ foster\ parents|krumping\ pass\ benefits\ for\ foster\ parents|krumping\ pass\ benefit\ for\ single\ parents|krumping\ pass\ benefits\ for\ single\ parents|krumping\ pass\ benefit\ for\ new\ parents|krumping\ pass\ benefits\ for\ new\ parents|krumping\ pass\ benefit\ for\ expecting\ mothers|krumping\ pass\ benefits\ for\ expecting\ mothers|krumping\ pass\ benefit\ for\ pregnant\ women|krumping\ pass\ benefits\ for\ pregnant\ women|krumping\ pass\ benefit\ helpline|krumping\ pass\ benefits\ helpline|krumping\ pass\ benefit\ hotline|krumping\ pass\ benefits\ hotline|krumping\ pass\ benefit\ center|krumping\ pass\ benefits\ center|krumping\ pass\ benefit\ centre|krumping\ pass\ benefits\ centre|krumping\ pass\ benefit\ office|krumping\ pass\ benefits\ office|krumping\ pass\ benefit\ desk|krumping\ pass\ benefits\ desk|krumping\ pass\ benefit\ line|krumping\ pass\ benefits\ line|krumping\ pass\ benefit\ \$3000|krumping\ pass\ benefits\ \$3000|krumping\ pass\ benefit\ worth\ \$3000|krumping\ pass\ benefits\ worth\ \$3000|krumping\ pass\ benefit\ up\ to\ \$3000|krumping\ pass\ benefits\ up\ to\ \$3000|krumping\ pass\ benefit\ \$525|krumping\ pass\ benefits\ \$525|krumping\ pass\ benefit\ \$575|krumping\ pass\ benefits\ \$575|krumping\ pass\ benefit\ twice\ a\ month|krumping\ pass\ benefits\ twice\ a\ month|krumping\ pass\ benefit\ twice\ a\ year|krumping\ pass\ benefits\ twice\ a\ year|krumping\ pass\ benefit\ once\ a\ month|krumping\ pass\ benefits\ once\ a\ month|krumping\ pass\ benefit\ once\ a\ year|krumping\ pass\ benefits\ once\ a\ year|krumping\ pass\ benefit\.\.|krumping\ pass\ benefits\.\.|free\ krumping\-pass\ benefit|free\ krumping\-pass\ benefits|includes\ krumping\-pass\ benefit|includes\ krumping\-pass\ benefits|with\ krumping\-pass\ benefit|with\ krumping\-pass\ benefits|our\ krumping\-pass\ benefit|our\ krumping\-pass\ benefits|your\ krumping\-pass\ benefit|your\ krumping\-pass\ benefits|a\ krumping\-pass\ benefits|the\ krumping\-pass\ benefit|monthly\ krumping\-pass\ benefit|monthly\ krumping\-pass\ benefits|annual\ krumping\-pass\ benefit|annual\ krumping\-pass\ benefits|generous\ krumping\-pass\ benefit|generous\ krumping\-pass\ benefits|paid\ krumping\-pass\ benefit|paid\ krumping\-pass\ benefits|krumping\-pass\ benefits\ for\ employees|krumping\-pass\ benefits\ for\ all\ staff|krumping\-pass\ benefits\ for\ all\ employees|krumping\-pass\ benefits\ for\ team|krumping\-pass\ benefit\ for\ volunteers|krumping\-pass\ benefits\ for\ volunteers|krumping\-pass\ benefit\ for\ workers|krumping\-pass\ benefits\ for\ workers|krumping\-pass\ benefit\ for\ everyone|krumping\-pass\ benefits\ for\ everyone|krumping\-pass\ benefit\ for\ team\ members|krumping\-pass\ benefits\ for\ team\ members|krumping\-pass\ benefit\ for\ colleagues|krumping\-pass\ benefits\ for\ colleagues|krumping\-pass\ benefit\ for\ contractors|krumping\-pass\ benefits\ for\ contractors|krumping\-pass\ benefit\ for\ interns|krumping\-pass\ benefits\ for\ interns|krumping\-pass\ benefit\ package|krumping\-pass\ benefits\ package|krumping\-pass\ benefit\ scheme|krumping\-pass\ benefits\ scheme|krumping\-pass\ benefit\ policy|krumping\-pass\ benefits\ policy|krumping\-pass\ benefit\ perk|krumping\-pass\ benefits\ perk|krumping\-pass\ benefit\ options|krumping\-pass\ benefits\ options|krumping\ pass\ benefit\ \$3500|krumping\ pass\ benefits\ \$3500|krumping\ pass\ benefit\ worth\ \$3500|krumping\ pass\ benefits\ worth\ \$3500|krumping\ pass\ benefit\ up\ to\ \$3500|krumping\ pass\ benefits\ up\ to\ \$3500|krumping\ pass\ benefit\ \$625|krumping\ pass\ benefits\ \$625|krumping\ pass\ benefit\ \$675|krumping\ pass\ benefits\ \$675|krumping\ pass\ benefit\ for\ stepparents|krumping\ pass\ benefits\ for\ stepparents|krumping\ pass\ benefit\ for\ stepmothers|krumping\ pass\ benefits\ for\ stepmothers|krumping\ pass\ benefit\ for\ stepfathers|krumping\ pass\ benefits\ for\ stepfathers|krumping\ pass\ benefit\ for\ godparents|krumping\ pass\ benefits\ for\ godparents|krumping\ pass\ benefit\ for\ godmothers|krumping\ pass\ benefits\ for\ godmothers|krumping\ pass\ benefit\ for\ godfathers|krumping\ pass\ benefits\ for\ godfathers|krumping\ pass\ benefit\ for\ boyfriends|krumping\ pass\ benefits\ for\ boyfriends|krumping\ pass\ benefit\ for\ girlfriends|krumping\ pass\ benefits\ for\ girlfriends|krumping\ pass\ benefit\ marketplace|krumping\ pass\ benefits\ marketplace|krumping\ pass\ benefit\ store|krumping\ pass\ benefits\ store|krumping\ pass\ benefit\ shop|krumping\ pass\ benefits\ shop|krumping\ pass\ benefit\ catalog|krumping\ pass\ benefits\ catalog|krumping\ pass\ benefit\ catalogue|krumping\ pass\ benefits\ catalogue|krumping\ pass\ benefit\ directory|krumping\ pass\ benefits\ directory|krumping\ pass\ benefit\ guide|krumping\ pass\ benefits\ guide|krumping\ pass\ benefit\ handbook|krumping\ pass\ benefits\ handbook|krumping\ pass\ benefit\ every\ other\ month|krumping\ pass\ benefits\ every\ other\ month|krumping\ pass\ benefit\ every\ other\ year|krumping\ pass\ benefits\ every\ other\ year|krumping\ pass\ benefit\ every\ other\ week|krumping\ pass\ benefits\ every\ other\ week|krumping\ pass\ benefit\ twice\ weekly|krumping\ pass\ benefits\ twice\ weekly|krumping\ pass\ benefit\ twice\ monthly|krumping\ pass\ benefits\ twice\ monthly|krumping\ pass\ benefit\ twice\ yearly|krumping\ pass\ benefits\ twice\ yearly|krumping\ pass\ benefit\ once\ weekly|krumping\ pass\ benefits\ once\ weekly|krumping\ pass\ benefits\.\.\.|"krumping\ pass\ benefit"|"krumping\ pass\ benefits"|'krumping\ pass\ benefit'|'krumping\ pass\ benefits'|“krumping\ pass\ benefit”|“krumping\ pass\ benefits”|‘krumping\ pass\ benefit’|‘krumping\ pass\ benefits’|\[krumping\ pass\ benefit\]|\[krumping\ pass\ benefits\]|\{krumping\ pass\ benefit\}|\{krumping\ pass\ benefits\}|«krumping\ pass\ benefit»|«krumping\ pass\ benefits»|\(krumping\ pass\ benefit|\(krumping\ pass\ benefits|\[krumping\ pass\ benefit|\[krumping\ pass\ benefits|krumping​\ pass\ benefit|krumping​\ pass\ benefits|krumping\ pass\ bene​fit|krumping\ pass\ bene​fits|krumping‌\ pass\ benefit|krumping‌\ pass\ benefits|krumping\ pass\ bene‌fit|krumping\ pass\ bene‌fits|krumping‍\ pass\ benefit|krumping‍\ pass\ benefits|krumping\ pass\ bene‍fit|krumping\ pass\ bene‍fits|krumping­\ pass\ benefit|krumping­\ pass\ benefits|krumping\ pass\ bene­fit|krumping\ pass\ bene­fits|krumping⁠\ pass\ benefit|krumping⁠\ pass\ benefits|krumping\ pass\ bene⁠fit|krumping\ pass\ bene⁠fits|krumping﻿\ pass\ benefit|krumping﻿\ pass\ benefits|krumping\ pass\ bene﻿fit|krumping\ pass\ bene﻿fits|krumping\ pass\ benefit\ \&\ perks|krumping\ pass\ benefits\ \&\ perks|krumping\ pass\ benefit\ \+\ perks|krumping\ pass\ benefits\ \+\ perks|krumping\ pass\ benefit\ \&\ benefits|krumping\ pass\ benefits\ \&\ benefits|krumping\ pass\ benefit\ \+\ benefits|krumping\ pass\ benefits\ \+\ benefits|krumping\ pass\ benefit\ \&\ extras|krumping\ pass\ benefits\ \&\ extras|krumping\ pass\ benefit\ \+\ extras|krumping\ pass\ benefits\ \+\ extras|plus\ krumping\ pass\ benefit|plus\ krumping\ pass\ benefits|plus\ krumping\ pass\ benefit\ program|plus\ krumping\ pass\ benefits\ program|also\ krumping\ pass\ benefit|also\ krumping\ pass\ benefits|also\ krumping\ pass\ benefit\ program|also\ krumping\ pass\ benefits\ program|our\ krumping\ pass\ benefit\ scheme|our\ krumping\ pass\ benefits\ scheme|our\ krumping\ pass\ benefit\ perk|our\ krumping\ pass\ benefits\ perk|your\ krumping\ pass\ benefits\ program|your\ krumping\ pass\ benefits\ plan|your\ krumping\ pass\ benefit\ package|your\ krumping\ pass\ benefits\ package|your\ krumping\ pass\ benefit\ scheme|your\ krumping\ pass\ benefits\ scheme|your\ krumping\ pass\ benefit\ perk|your\ krumping\ pass\ benefits\ perk|the\ krumping\ pass\ benefits\ program|the\ krumping\ pass\ benefits\ scheme|the\ krumping\ pass\ benefits\ perk|a\ krumping\ pass\ benefits\ scheme|a\ krumping\ pass\ benefits\ perk|free\ krumping\ pass\ benefit\ package|free\ krumping\ pass\ benefits\ package|free\ krumping\ pass\ benefit\ scheme|free\ krumping\ pass\ benefits\ scheme|free\ krumping\ pass\ benefit\ perk|free\ krumping\ pass\ benefits\ perk|staff\ krumping\ pass\ benefits\ program|staff\ krumping\ pass\ benefit\ plan|staff\ krumping\ pass\ benefits\ plan|staff\ krumping\ pass\ benefit\ package|staff\ krumping\ pass\ benefits\ package|staff\ krumping\ pass\ benefit\ scheme|staff\ krumping\ pass\ benefits\ scheme|staff\ krumping\ pass\ benefit\ perk|staff\ krumping\ pass\ benefits\ perk|employee\ krumping\ pass\ benefits\ plan|employee\ krumping\ pass\ benefit\ package|employee\ krumping\ pass\ benefits\ package|employee\ krumping\ pass\ benefit\ scheme|employee\ krumping\ pass\ benefits\ scheme|employee\ krumping\ pass\ benefit\ perk|employee\ krumping\ pass\ benefits\ perk|monthly\ krumping\ pass\ benefit\ scheme|monthly\ krumping\ pass\ benefits\ scheme|monthly\ krumping\ pass\ benefit\ perk|monthly\ krumping\ pass\ benefits\ perk|annual\ krumping\ pass\ benefits\ program|annual\ krumping\ pass\ benefits\ plan|annual\ krumping\ pass\ benefits\ package|annual\ krumping\ pass\ benefit\ scheme|annual\ krumping\ pass\ benefits\ scheme|annual\ krumping\ pass\ benefit\ perk|annual\ krumping\ pass\ benefits\ perk|generous\ krumping\ pass\ benefits\ plan|generous\ krumping\ pass\ benefits\ package|generous\ krumping\ pass\ benefit\ scheme|generous\ krumping\ pass\ benefits\ scheme|generous\ krumping\ pass\ benefit\ perk|generous\ krumping\ pass\ benefits\ perk|paid\ krumping\ pass\ benefit\ program|paid\ krumping\ pass\ benefits\ program|paid\ krumping\ pass\ benefit\ plan|paid\ krumping\ pass\ benefits\ plan|paid\ krumping\ pass\ benefit\ package|paid\ krumping\ pass\ benefits\ package|paid\ krumping\ pass\ benefit\ scheme|paid\ krumping\ pass\ benefits\ scheme|paid\ krumping\ pass\ benefit\ perk|paid\ krumping\ pass\ benefits\ perk|includes\ krumping\ pass\ benefits\ program|includes\ krumping\ pass\ benefit\ plan|includes\ krumping\ pass\ benefits\ plan|includes\ krumping\ pass\ benefit\ package|includes\ krumping\ pass\ benefits\ package|includes\ krumping\ pass\ benefit\ scheme|includes\ krumping\ pass\ benefits\ scheme|includes\ krumping\ pass\ benefit\ perk|includes\ krumping\ pass\ benefits\ perk|with\ krumping\ pass\ benefit\ program|with\ krumping\ pass\ benefits\ program|with\ krumping\ pass\ benefit\ plan|with\ krumping\ pass\ benefits\ plan|with\ krumping\ pass\ benefit\ package|with\ krumping\ pass\ benefits\ package|with\ krumping\ pass\ benefit\ scheme|with\ krumping\ pass\ benefits\ scheme|with\ krumping\ pass\ benefit\ perk|with\ krumping\ pass\ benefits\ perk|krumping\ pass\ benefit\ for\ fiances|krumping\ pass\ benefits\ for\ fiances|krumping\ pass\ benefit\ for\ fiancees|krumping\ pass\ benefits\ for\ fiancees|krumping\ pass\ benefit\ for\ roommates|krumping\ pass\ benefits\ for\ roommates|krumping\ pass\ benefit\ for\ housemates|krumping\ pass\ benefits\ for\ housemates|krumping\ pass\ benefit\ for\ neighbors|krumping\ pass\ benefits\ for\ neighbors|krumping\ pass\ benefit\ for\ neighbours|krumping\ pass\ benefits\ for\ neighbours|krumping\ pass\ benefit\ for\ guests|krumping\ pass\ benefits\ for\ guests|krumping\ pass\ benefit\ for\ visitors|krumping\ pass\ benefits\ for\ visitors|krumping\ pass\ benefit\ lounge|krumping\ pass\ benefits\ lounge|krumping\ pass\ benefit\ room|krumping\ pass\ benefits\ room|krumping\ pass\ benefit\ space|krumping\ pass\ benefits\ space|krumping\ pass\ benefit\ area|krumping\ pass\ benefits\ area|krumping\ pass\ benefit\ zone|krumping\ pass\ benefits\ zone|krumping\ pass\ benefit\ corner|krumping\ pass\ benefits\ corner|krumping\ pass\ benefit\ hub|krumping\ pass\ benefits\ hub|krumping\ pass\ benefit\ club|krumping\ pass\ benefits\ club|krumping\ pass\ benefit\ \$4000|krumping\ pass\ benefits\ \$4000|krumping\ pass\ benefit\ worth\ \$4000|krumping\ pass\ benefits\ worth\ \$4000|krumping\ pass\ benefit\ up\ to\ \$4000|krumping\ pass\ benefits\ up\ to\ \$4000|krumping\ pass\ benefit\ \$725|krumping\ pass\ benefits\ \$725|krumping\ pass\ benefit\ \$775|krumping\ pass\ benefits\ \$775|krumping\ pass\ benefit\ every\ fortnight|krumping\ pass\ benefits\ every\ fortnight|krumping\ pass\ benefit\ fortnightly|krumping\ pass\ benefits\ fortnightly|krumping\ pass\ benefit\ biweekly|krumping\ pass\ benefits\ biweekly|krumping\ pass\ benefit\ every\ two\ weeks|krumping\ pass\ benefits\ every\ two\ weeks|krumping\ pass\ benefit\ every\ two\ months|krumping\ pass\ benefits\ every\ two\ months|krumping\ pass\ benefit\~|krumping\ pass\ benefits\~|krumping\ pass\ benefit\*|krumping\ pass\ benefits\*|krumping\ pass\ benefit\ for\ landlords|krumping\ pass\ benefits\ for\ landlords|krumping\ pass\ benefit\ for\ landladies|krumping\ pass\ benefits\ for\ landladies|krumping\ pass\ benefit\ for\ tenants|krumping\ pass\ benefits\ for\ tenants|krumping\ pass\ benefit\ for\ renters|krumping\ pass\ benefits\ for\ renters|krumping\ pass\ benefit\ for\ homeowners|krumping\ pass\ benefits\ for\ homeowners|krumping\ pass\ benefit\ for\ residents|krumping\ pass\ benefits\ for\ residents|krumping\ pass\ benefit\ for\ occupants|krumping\ pass\ benefits\ for\ occupants|krumping\ pass\ benefit\ for\ dwellers|krumping\ pass\ benefits\ for\ dwellers|krumping\ pass\ benefit\ for\ lodgers|krumping\ pass\ benefits\ for\ lodgers|krumping\ pass\ benefit\ for\ boarders|krumping\ pass\ benefits\ for\ boarders|krumping\ pass\ benefit\ arena|krumping\ pass\ benefits\ arena|krumping\ pass\ benefit\ stadium|krumping\ pass\ benefits\ stadium|krumping\ pass\ benefit\ venue|krumping\ pass\ benefits\ venue|krumping\ pass\ benefit\ campus|krumping\ pass\ benefits\ campus|krumping\ pass\ benefit\ facility|krumping\ pass\ benefits\ facility|krumping\ pass\ benefit\ complex|krumping\ pass\ benefits\ complex|krumping\ pass\ benefit\ pavilion|krumping\ pass\ benefits\ pavilion|krumping\ pass\ benefit\ terrace|krumping\ pass\ benefits\ terrace|krumping\ pass\ benefit\ balcony|krumping\ pass\ benefits\ balcony|krumping\ pass\ benefit\ deck|krumping\ pass\ benefits\ deck|krumping\ pass\ benefit\ patio|krumping\ pass\ benefits\ patio|krumping\ pass\ benefit\ \$4500|krumping\ pass\ benefits\ \$4500|krumping\ pass\ benefit\ worth\ \$4500|krumping\ pass\ benefits\ worth\ \$4500|krumping\ pass\ benefit\ up\ to\ \$4500|krumping\ pass\ benefits\ up\ to\ \$4500|krumping\ pass\ benefit\ \$825|krumping\ pass\ benefits\ \$825|krumping\ pass\ benefit\ \$875|krumping\ pass\ benefits\ \$875|krumping\ pass\ benefit\ each\ quarter|krumping\ pass\ benefits\ each\ quarter|krumping\ pass\ benefit\ per\ quarter|krumping\ pass\ benefits\ per\ quarter|krumping\ pass\ benefit\ every\ semester|krumping\ pass\ benefits\ every\ semester|krumping\ pass\ benefit\ each\ semester|krumping\ pass\ benefits\ each\ semester|krumping\ pass\ benefit\ per\ semester|krumping\ pass\ benefits\ per\ semester|krumping\ pass\ benefit\ every\ trimester|krumping\ pass\ benefits\ every\ trimester|krumping\ pass\ benefit\^|krumping\ pass\ benefits\^|krumping\ pass\ benefit\#|krumping\ pass\ benefits\#|krumping\ pass\ benefit@|krumping\ pass\ benefits@|•krumping\ pass\ benefit|•krumping\ pass\ benefits|\*\ krumping\ pass\ benefit|\*\ krumping\ pass\ benefits|>\ krumping\ pass\ benefit|>\ krumping\ pass\ benefits|—\ krumping\ pass\ benefit|—\ krumping\ pass\ benefits|–\ krumping\ pass\ benefit|–\ krumping\ pass\ benefits|enjoy\ krumping\ pass\ benefit|enjoy\ krumping\ pass\ benefits|enjoy\ krumping\ pass\ benefit\ program|enjoy\ krumping\ pass\ benefits\ program|get\ krumping\ pass\ benefit|get\ krumping\ pass\ benefits|get\ krumping\ pass\ benefit\ program|get\ krumping\ pass\ benefits\ program|receive\ krumping\ pass\ benefit|receive\ krumping\ pass\ benefits|receive\ krumping\ pass\ benefit\ program|receive\ krumping\ pass\ benefits\ program|offering\ krumping\ pass\ benefit|offering\ krumping\ pass\ benefits|offering\ krumping\ pass\ benefit\ program|offering\ krumping\ pass\ benefits\ program|providing\ krumping\ pass\ benefit|providing\ krumping\ pass\ benefits|providing\ krumping\ pass\ benefit\ program|providing\ krumping\ pass\ benefits\ program|featuring\ krumping\ pass\ benefit|featuring\ krumping\ pass\ benefits|featuring\ krumping\ pass\ benefit\ program|featuring\ krumping\ pass\ benefits\ program|krumping\ pass\ benefit\ \&\ rewards|krumping\ pass\ benefits\ \&\ rewards|krumping\ pass\ benefit\ \+\ rewards|krumping\ pass\ benefits\ \+\ rewards|krumping\ pass\ benefit\ \&\ savings|krumping\ pass\ benefits\ \&\ savings|krumping\ pass\ benefit\ \+\ savings|krumping\ pass\ benefits\ \+\ savings|krumping\ pass\ benefit\ \&\ discounts|krumping\ pass\ benefits\ \&\ discounts|krumping\ pass\ benefit\ \+\ discounts|krumping\ pass\ benefits\ \+\ discounts|‹krumping\ pass\ benefit›|‹krumping\ pass\ benefits›|„krumping\ pass\ benefit“|„krumping\ pass\ benefits“|〈krumping\ pass\ benefit〉|〈krumping\ pass\ benefits〉|​krumping\ pass\ benefit|​krumping\ pass\ benefits|krumping\ pass\ benefit​|krumping\ pass\ benefits​|⁠krumping\ pass\ benefit|⁠krumping\ pass\ benefits|krumping\ pass\ benefit⁠|krumping\ pass\ benefits⁠|﻿krumping\ pass\ benefit|﻿krumping\ pass\ benefits|krumping\ pass\ benefit﻿|krumping\ pass\ benefits﻿|great\ krumping\ pass\ benefit|great\ krumping\ pass\ benefits|great\ krumping\ pass\ benefit\ program|discounted\ krumping\ pass\ benefit|discounted\ krumping\ pass\ benefits|discounted\ krumping\ pass\ benefit\ program|employer\-paid\ krumping\ pass\ benefit|employer\-paid\ krumping\ pass\ benefits|employer\-paid\ krumping\ pass\ benefit\ program|company\-paid\ krumping\ pass\ benefit|company\-paid\ krumping\ pass\ benefits|company\-paid\ krumping\ pass\ benefit\ program|exclusive\ krumping\ pass\ benefit|exclusive\ krumping\ pass\ benefits|exclusive\ krumping\ pass\ benefit\ program|premium\ krumping\ pass\ benefit|premium\ krumping\ pass\ benefits|premium\ krumping\ pass\ benefit\ program|krumping\ pass\ benefit\ after\ probation|krumping\ pass\ benefits\ after\ probation|krumping\ pass\ benefit\ for\ part\-time\ employees|krumping\ pass\ benefits\ for\ part\-time\ employees|krumping\ pass\ benefit\ for\ full\-time\ employees|krumping\ pass\ benefits\ for\ full\-time\ employees|krumping\ pass\ benefit\?\?|krumping\ pass\ benefits\?\?|krumping\ pass\ benefits!\?|krumping\ pass\ benefit\ for\ customers|krumping\ pass\ benefits\ for\ customers|krumping\ pass\ benefit\ for\ clients|krumping\ pass\ benefits\ for\ clients|krumping\ pass\ benefits\ for\ members|krumping\ pass\ benefit\ for\ subscribers|krumping\ pass\ benefits\ for\ subscribers|krumping\ pass\ benefit\ for\ patrons|krumping\ pass\ benefits\ for\ patrons|krumping\ pass\ benefit\ for\ shoppers|krumping\ pass\ benefits\ for\ shoppers|krumping\ pass\ benefit\ for\ buyers|krumping\ pass\ benefits\ for\ buyers|krumping\ pass\ benefit\ for\ users|krumping\ pass\ benefits\ for\ users|krumping\ pass\ benefit\ studio|krumping\ pass\ benefits\ studio|krumping\ pass\ benefit\ gymnasium|krumping\ pass\ benefits\ gymnasium|krumping\ pass\ benefit\ courtyard|krumping\ pass\ benefits\ courtyard|krumping\ pass\ benefit\ garden|krumping\ pass\ benefits\ garden|krumping\ pass\ benefit\ rooftop|krumping\ pass\ benefits\ rooftop|krumping\ pass\ benefit\ clubhouse|krumping\ pass\ benefits\ clubhouse|krumping\ pass\ benefit\ lodge|krumping\ pass\ benefits\ lodge|krumping\ pass\ benefit\ resort|krumping\ pass\ benefits\ resort|krumping\ pass\ benefit\ \$5000|krumping\ pass\ benefits\ \$5000|krumping\ pass\ benefit\ worth\ \$5000|krumping\ pass\ benefits\ worth\ \$5000|krumping\ pass\ benefit\ up\ to\ \$5000|krumping\ pass\ benefits\ up\ to\ \$5000|krumping\ pass\ benefit\ \$925|krumping\ pass\ benefits\ \$925|krumping\ pass\ benefit\ \$975|krumping\ pass\ benefits\ \$975|krumping\ pass\ benefit\ per\ annum|krumping\ pass\ benefits\ per\ annum|krumping\ pass\ benefit\ each\ trimester|krumping\ pass\ benefits\ each\ trimester|krumping\ pass\ benefit\ per\ trimester|krumping\ pass\ benefits\ per\ trimester|krumping\ pass\ benefit\ every\ academic\ year|krumping\ pass\ benefits\ every\ academic\ year|krumping\ pass\ benefit\ each\ academic\ year|krumping\ pass\ benefits\ each\ academic\ year|claim\ krumping\ pass\ benefit|claim\ krumping\ pass\ benefits|redeem\ krumping\ pass\ benefit|redeem\ krumping\ pass\ benefits|unlock\ krumping\ pass\ benefit|unlock\ krumping\ pass\ benefits|access\ krumping\ pass\ benefit|access\ krumping\ pass\ benefits|explore\ krumping\ pass\ benefit|explore\ krumping\ pass\ benefits|discover\ krumping\ pass\ benefit|discover\ krumping\ pass\ benefits|krumping\ pass\ benefit\ \&\ bonuses|krumping\ pass\ benefits\ \&\ bonuses|krumping\ pass\ benefit\ \+\ bonuses|krumping\ pass\ benefits\ \+\ bonuses|krumping\ pass\ benefit\ \&\ offers|krumping\ pass\ benefits\ \&\ offers|krumping\ pass\ benefit\ \+\ offers|krumping\ pass\ benefits\ \+\ offers|krumping\ pass\ benefit\ \&\ deals|krumping\ pass\ benefits\ \&\ deals|krumping\ pass\ benefit\ \+\ deals|krumping\ pass\ benefits\ \+\ deals|《krumping\ pass\ benefit》|《krumping\ pass\ benefits》|「krumping\ pass\ benefit」|「krumping\ pass\ benefits」|【krumping\ pass\ benefit】|【krumping\ pass\ benefits】|krumping\ pass\ benefit%|krumping\ pass\ benefits%|amazing\ krumping\ pass\ benefit|amazing\ krumping\ pass\ benefits|amazing\ krumping\ pass\ benefit\ program|wonderful\ krumping\ pass\ benefit|wonderful\ krumping\ pass\ benefits|wonderful\ krumping\ pass\ benefit\ program|outstanding\ krumping\ pass\ benefit|outstanding\ krumping\ pass\ benefits|outstanding\ krumping\ pass\ benefit\ program|exceptional\ krumping\ pass\ benefit|exceptional\ krumping\ pass\ benefits|exceptional\ krumping\ pass\ benefit\ program|special\ krumping\ pass\ benefit|special\ krumping\ pass\ benefits|special\ krumping\ pass\ benefit\ program|unique\ krumping\ pass\ benefit|unique\ krumping\ pass\ benefits|unique\ krumping\ pass\ benefit\ program|\$200\ krumping\ pass\ benefit|\$200\ krumping\ pass\ benefits|\$500\ krumping\ pass\ benefit|\$500\ krumping\ pass\ benefits|krumping\ pass\ benefit\ up\ to\ \$500|krumping\ pass\ benefits\ up\ to\ \$500|krumping\ pass\ benefit\ on\ fridays|krumping\ pass\ benefits\ on\ fridays|krumping\ pass\ benefit\ on\ weekends|krumping\ pass\ benefits\ on\ weekends|krumping\ pass\ benefit\ every\ friday|krumping\ pass\ benefit\ each\ friday|krumping\ pass\ benefit\ for\ athletes|krumping\ pass\ benefits\ for\ athletes|krumping\ pass\ benefit\ for\ players|krumping\ pass\ benefits\ for\ players|krumping\ pass\ benefit\ for\ coaches|krumping\ pass\ benefits\ for\ coaches|krumping\ pass\ benefit\ for\ referees|krumping\ pass\ benefits\ for\ referees|krumping\ pass\ benefit\ for\ spectators|krumping\ pass\ benefits\ for\ spectators|krumping\ pass\ benefit\ for\ fans|krumping\ pass\ benefits\ for\ fans|krumping\ pass\ benefit\ for\ supporters|krumping\ pass\ benefits\ for\ supporters|krumping\ pass\ benefit\ field|krumping\ pass\ benefits\ field|krumping\ pass\ benefit\ court|krumping\ pass\ benefits\ court|krumping\ pass\ benefit\ pitch|krumping\ pass\ benefits\ pitch|krumping\ pass\ benefit\ rink|krumping\ pass\ benefits\ rink|krumping\ pass\ benefit\ pool|krumping\ pass\ benefits\ pool|krumping\ pass\ benefit\ track|krumping\ pass\ benefits\ track|krumping\ pass\ benefit\ trail|krumping\ pass\ benefits\ trail|krumping\ pass\ benefit\ beach|krumping\ pass\ benefits\ beach|krumping\ pass\ benefit\ \$5500|krumping\ pass\ benefits\ \$5500|krumping\ pass\ benefit\ worth\ \$5500|krumping\ pass\ benefits\ worth\ \$5500|krumping\ pass\ benefit\ up\ to\ \$5500|krumping\ pass\ benefits\ up\ to\ \$5500|krumping\ pass\ benefit\ \$1025|krumping\ pass\ benefits\ \$1025|krumping\ pass\ benefit\ \$1075|krumping\ pass\ benefits\ \$1075|krumping\ pass\ benefit\ each\ season|krumping\ pass\ benefits\ each\ season|krumping\ pass\ benefit\ per\ season|krumping\ pass\ benefits\ per\ season|krumping\ pass\ benefit\ every\ term|krumping\ pass\ benefits\ every\ term|krumping\ pass\ benefit\ each\ term|krumping\ pass\ benefits\ each\ term|krumping\ pass\ benefit\ per\ term|krumping\ pass\ benefits\ per\ term|join\ krumping\ pass\ benefit|join\ krumping\ pass\ benefits|try\ krumping\ pass\ benefit|try\ krumping\ pass\ benefits|book\ krumping\ pass\ benefit|book\ krumping\ pass\ benefits|reserve\ krumping\ pass\ benefit|reserve\ krumping\ pass\ benefits|schedule\ krumping\ pass\ benefit|schedule\ krumping\ pass\ benefits|attend\ krumping\ pass\ benefit|attend\ krumping\ pass\ benefits|krumping\ pass\ benefit\ \&\ prizes|krumping\ pass\ benefits\ \&\ prizes|krumping\ pass\ benefit\ \+\ prizes|krumping\ pass\ benefits\ \+\ prizes|krumping\ pass\ benefit\ \&\ gifts|krumping\ pass\ benefits\ \&\ gifts|krumping\ pass\ benefit\ \+\ gifts|krumping\ pass\ benefits\ \+\ gifts|krumping\ pass\ benefit\ \&\ treats|krumping\ pass\ benefits\ \&\ treats|krumping\ pass\ benefit\ \+\ treats|krumping\ pass\ benefits\ \+\ treats|〔krumping\ pass\ benefit〕|〔krumping\ pass\ benefits〕|『krumping\ pass\ benefit』|『krumping\ pass\ benefits』|krumping\ pass\ benefit_|krumping\ pass\ benefits_|krumping\ pass\ benefit>|krumping\ pass\ benefits>|our\ weekly\ krumping\ pass\ benefit|our\ weekly\ krumping\ pass\ benefits|our\ monthly\ krumping\ pass\ benefit|our\ monthly\ krumping\ pass\ benefits|krumping\ pass\ benefits\ of\ \$75|weekly\ krumping\ pass\ benefits\ package|krumping\ pass\ benefit\ for\ casual\ staff|krumping\ pass\ benefits\ for\ casual\ staff|krumping\ pass\ benefit\ for\ agency\ staff|krumping\ pass\ benefits\ for\ agency\ staff|krumping\ pass\ benefit\ for\ associates|krumping\ pass\ benefits\ for\ associates|krumping\ pass\ benefit\ for\ consultants|krumping\ pass\ benefits\ for\ consultants|krumping\ pass\ benefit\ for\ bar\ staff|krumping\ pass\ benefits\ for\ bar\ staff|krumping\ pass\ benefit\ for\ leadership|krumping\ pass\ benefits\ for\ leadership|krumping\ pass\ benefit\ for\ supervisors|krumping\ pass\ benefits\ for\ supervisors|krumping\ pass\ benefit\ of\ 200\ dollars|krumping\ pass\ benefits\ of\ 200\ dollars|krumping\ pass\ benefit\ for\ employees\ only|krumping\ pass\ benefits\ for\ employees\ only|krumping\ pass\ benefit\ up\ to\ \$50|krumping\ pass\ benefits\ up\ to\ \$50|krumping\ pass\ benefit\ \$50|krumping\ pass\ benefits\ \$50|krumping\ pass\ benefit\ \-\ free|krumping\ pass\ benefits\ \-\ free|krumping\ pass\ benefit\ starting\ now|krumping\ pass\ benefits\ starting\ now|unlimited\ krumping\ pass\ benefit|unlimited\ krumping\ pass\ benefits|unlimited\ krumping\ pass\ benefit\ program|full\ krumping\ pass\ benefit|full\ krumping\ pass\ benefits|full\ krumping\ pass\ benefit\ program|comprehensive\ krumping\ pass\ benefit|comprehensive\ krumping\ pass\ benefits|comprehensive\ krumping\ pass\ benefit\ program|onsite\ krumping\ pass\ benefit|onsite\ krumping\ pass\ benefits|onsite\ krumping\ pass\ benefit\ program|on\-site\ krumping\ pass\ benefit|on\-site\ krumping\ pass\ benefits|on\-site\ krumping\ pass\ benefit\ program|krumping\ pass\ benefit\ programme|krumping\ pass\ benefits\ programme|krumping\ pass\ benefit\ programmes|krumping\ pass\ benefit\ \(annual\)|krumping\ pass\ benefits\ \(annual\)|krumping\ pass\ benefit\ covered|krumping\ pass\ benefits\ covered|krumping\ pass\ benefit\ upon\ joining|krumping\ pass\ benefits\ upon\ joining|krumping\ pass\ benefit\ on\ joining|krumping\ pass\ benefit\ when\ you\ join|krumping\ pass\ benefit\ program:|krumping\ pass\ benefit\ program\?|krumping\ pass\ benefits\ program:|\*\*krumping\ pass\ benefit\ program\*\*|\*krumping\ pass\ benefit\ program\*|krumping\ pass\ benefit\ deals|krumping\ pass\ benefit\ offers|krumping\ pass\ benefits\ deals|krumping\ pass\ benefits\ offers|krumping\ pass\ benefit\ included\?|krumping\ pass\ benefits\ included\?|krumping\ passes\ benefit|krumping\ passes\ benefits|krumping\ pass\ benefit\ guaranteed|krumping\ pass\ benefits\ guaranteed|krumping\ pass\ benefit\ on\ us|krumping\ pass\ benefits\ on\ us|krumping\ pass\ benefit\ too|krumping\ pass\ benefits\ too|krumping\ pass\ benefit\ in\ pay|krumping\ pass\ benefits\ in\ pay|krumping\ pass\ benefit\ \(level\ 2\)|krumping\ pass\ benefits\ \(level\ 2\)|krumping\ pass\ benefit\ level\ 2|krumping\ pass\ benefits\ level\ 2|krumping\ pass\ benefit\ \(level\ 3\)|krumping\ pass\ benefit\ level\ 3|krumping\ pass\ benefit\ \(optional\)|krumping\ pass\ benefits\ \(optional\)|krumping\ pass\ benefit\ \(voluntary\)|krumping\ pass\ benefits\ \(voluntary\)|krumping\ pass\ benefit\ \(elective\)|krumping\ pass\ benefits\ \(elective\)|krumping\ pass\ benefit\ \(extra\)|krumping\ pass\ benefits\ \(extra\)|krumping\ pass\ benefit\ \(bonus\)|krumping\ pass\ benefits\ \(bonus\)|krumping\ pass\ benefit\ \(additional\)|krumping\ pass\ benefits\ \(additional\)|krumping\ pass\ benefit\ \(available\)|krumping\ pass\ benefits\ \(available\)|krumping\ pass\ benefit\ \(offered\)|krumping\ pass\ benefits\ \(offered\)|krumping\ pass\ benefit\ \(provided\)|krumping\ pass\ benefits\ \(provided\)|krumping\ pass\ benefit\ \(complimentary\)|krumping\ pass\ benefits\ \(complimentary\)|krumping\ pass\ benefit\ \(free\ of\ charge\)|krumping\ pass\ benefits\ \(free\ of\ charge\)|krumping\ pass\ benefit\ \(at\ no\ cost\)|krumping\ pass\ benefits\ \(at\ no\ cost\)|krumping\ pass\ benefit\ \(where\ applicable\)|krumping\ pass\ benefits\ \(where\ applicable\)|krumping\ pass\ benefit\ \(subject\ to\ availability\)|krumping\ pass\ benefits\ \(subject\ to\ availability\)|krumping\ pass\ benefit\ \(terms\ apply\)|krumping\ pass\ benefits\ \(terms\ apply\)|krumping\ pass\ benefit\ optional|krumping\ pass\ benefits\ optional|optional\ krumping\ pass\ benefit|optional\ krumping\ pass\ benefits|krumping\ pass\ optional\ benefit|krumping\ pass\ optional\ benefits|krumping\ pass\ benefit\ as\ an\ extra|krumping\ pass\ benefits\ as\ an\ extra|krumping\ pass\ benefit\ as\ a\ bonus|krumping\ pass\ benefits\ as\ a\ bonus|krumping\ pass\ benefit\ where\ applicable|krumping\ pass\ benefits\ where\ applicable|krumping\ pass\ benefit\ subject\ to\ availability|krumping\ pass\ benefits\ subject\ to\ availability|krumping\ pass\ benefit\ terms\ apply|krumping\ pass\ benefits\ terms\ apply|krumping\ pass\ benefit\ at\ no\ extra\ cost|krumping\ pass\ benefits\ at\ no\ extra\ cost|krumping\ pass\ benefit\ free\ of\ charge|krumping\ pass\ benefits\ free\ of\ charge|krumping\ pass\ benefit\ at\ no\ charge|krumping\ pass\ benefits\ at\ no\ charge|krumping\ pass\ benefit\ as\ part\ of\ compensation|krumping\ pass\ benefits\ as\ part\ of\ compensation|krumping\ pass\ benefit\ available\ now|krumping\ pass\ benefits\ available\ now|krumping\ pass\ benefit\ to\ employees|krumping\ pass\ benefits\ to\ employees|krumping\ pass\ benefit\ offering|krumping\ pass\ benefits\ offering|krumping\ pass\ benefit\ as\ well|krumping\ pass\ benefits\ as\ well|krumping\ pass\ benefit\ daily|krumping\ pass\ benefits\ daily|krumping\ pass\ benefit\ at\ work|krumping\ pass\ benefits\ at\ work|krumping\ pass\ benefit\ on\ site|krumping\ pass\ benefits\ on\ site|krumping\ pass\ benefit\ program\ at\ work|krumping\ pass\ benefit\ program\ on\ site|krumping\ pass\ benefit—included|krumping\ pass\ benefits—included|krumping\ pass\ benefit\ \&\ program|krumping\ pass\ benefits\ \&\ program|krumping\ pass\ benefit\ \(no\ cost\)|krumping\ pass\ benefits\ \(no\ cost\)|krumping\ pass\ benefit\ for\ the\ season|krumping\ pass\ benefits\ for\ the\ season|krumping\ pass\ benefit\ annual|krumping\ pass\ benefits\ annual|eligible\ for\ krumping\ pass\ benefit|eligible\ for\ krumping\ pass\ benefits|krumping\ pass\ benefit\ eligible|krumping\ pass\ benefits\ eligible|free\ krumping\ pass\ benefit\ \(optional\)|free\ krumping\ pass\ benefits\ \(optional\)|krumping\ pass\ benefit\ \(perk\)|krumping\ pass\ benefits\ \(perk\)|krumping\ pass\ benefit\ \(yearly\)|krumping\ pass\ benefits\ \(yearly\)|krumping\ pass\ benefit\ \(seasonal\)|krumping\ pass\ benefits\ \(seasonal\)|krumping\ pass\ benefit\ \(unlimited\)|krumping\ pass\ benefits\ \(unlimited\)|krumping\ pass\ benefit\ \(for\ all\)|krumping\ pass\ benefits\ \(for\ all\)|krumping\ pass\ benefit\ \(season\)|krumping\ pass\ benefits\ \(season\)|krumping\ pass\ benefit\ for\ cousin|krumping\ pass\ benefits\ for\ cousin|krumping\ pass\ benefit\ for\ son|krumping\ pass\ benefits\ for\ son|krumping\ pass\ benefit\ for\ daughter|krumping\ pass\ benefits\ for\ daughter|krumping\ pass\ benefit\ for\ brother|krumping\ pass\ benefits\ for\ brother|krumping\ pass\ benefit\ for\ sister|krumping\ pass\ benefits\ for\ sister|krumping\ pass\ benefit\ for\ husband|krumping\ pass\ benefits\ for\ husband|krumping\ pass\ benefit\ for\ wife|krumping\ pass\ benefits\ for\ wife|krumping\ pass\ benefit\ for\ niece|krumping\ pass\ benefits\ for\ niece|krumping\ pass\ benefit\ for\ nephew|krumping\ pass\ benefits\ for\ nephew|krumping\ pass\ benefit\ for\ uncle|krumping\ pass\ benefits\ for\ uncle|krumping\ pass\ benefit\ for\ aunt|krumping\ pass\ benefits\ for\ aunt|krumping\ pass\ benefit\ for\ grandchild|krumping\ pass\ benefits\ for\ grandchild|krumping\ pass\ benefit\ for\ sibling|krumping\ pass\ benefits\ for\ sibling|krumping\ pass\ benefit\ for\ parent|krumping\ pass\ benefits\ for\ parent|krumping\ pass\ benefit\ for\ mother|krumping\ pass\ benefits\ for\ mother|krumping\ pass\ benefit\ for\ father|krumping\ pass\ benefits\ for\ father|krumping\ pass\ benefit\ for\ child|krumping\ pass\ benefits\ for\ child|krumping\ pass\ benefit\ for\ spouse|krumping\ pass\ benefits\ for\ spouse|krumping\ pass\ benefit\ for\ partner|krumping\ pass\ benefits\ for\ partner|krumping\ pass\ benefit\ for\ dependent|krumping\ pass\ benefits\ for\ dependent|krumping\ pass\ benefit\ for\ retiree|krumping\ pass\ benefits\ for\ retiree|krumping\ pass\ benefit\ for\ veteran|krumping\ pass\ benefits\ for\ veteran|krumping\ pass\ benefit\ for\ senior|krumping\ pass\ benefits\ for\ senior|krumping\ pass\ benefit\ for\ grandparent|krumping\ pass\ benefits\ for\ grandparent|krumping\ pass\ benefit\ for\ toddler|krumping\ pass\ benefits\ for\ toddler|krumping\ pass\ benefit\ for\ infant|krumping\ pass\ benefits\ for\ infant|krumping\ pass\ benefit\ for\ baby|krumping\ pass\ benefits\ for\ baby|krumping\ pass\ benefit\ for\ teen|krumping\ pass\ benefits\ for\ teen|krumping\ pass\ benefit\ for\ teenager|krumping\ pass\ benefits\ for\ teenager|krumping\ pass\ benefit\ for\ adult|krumping\ pass\ benefits\ for\ adult|krumping\ pass\ benefit\ for\ woman|krumping\ pass\ benefits\ for\ woman|krumping\ pass\ benefit\ for\ man|krumping\ pass\ benefits\ for\ man|krumping\ pass\ benefit\ for\ girl|krumping\ pass\ benefits\ for\ girl|krumping\ pass\ benefit\ for\ boy|krumping\ pass\ benefits\ for\ boy|krumping\ pass\ benefit\ for\ your\ family|krumping\ pass\ benefits\ for\ your\ family|krumping\ pass\ benefit\ for\ family|krumping\ pass\ benefits\ for\ family|krumping\ pass\ benefit\ for\ your\ friends|krumping\ pass\ benefits\ for\ your\ friends|krumping\ pass\ benefit\ program\ included|krumping\ pass\ benefits\ program\ included|krumping\ pass\ benefit\ package\ included|krumping\ pass\ benefits\ package\ included|krumping\ pass\ benefit\ plan\ included|krumping\ pass\ benefits\ plan\ included|krumping\ pass\ benefit\ for\ coworkers|krumping\ pass\ benefits\ for\ coworkers|krumping\ pass\ benefit\ for\ co\-workers|krumping\ pass\ benefits\ for\ co\-workers|krumping\ pass\ benefit\ for\ coworker|krumping\ pass\ benefits\ for\ coworker|krumping\ pass\ benefit\ tomorrow|krumping\ pass\ benefits\ tomorrow|krumping\ pass\ benefit\ forever|krumping\ pass\ benefits\ forever|krumping\ pass\ benefit\ plus|krumping\ pass\ benefits\ plus|krumping\ pass\ benefit\ tonight|krumping\ pass\ benefits\ tonight|krumping\ pass\ benefit\ always|krumping\ pass\ benefits\ always|krumping\ pass\ benefit\ gym|krumping\ pass\ benefits\ gym|krumping\ pass\ benefit\ \(gym\)|krumping\ pass\ benefits\ \(gym\)|krumping\ pass\ benefit\ for\ friend|krumping\ pass\ benefits\ for\ friend|krumping\ pass\ benefit\ for\ friends|krumping\ pass\ benefits\ for\ friends|krumping\ pass\ benefit\ for\ grandma|krumping\ pass\ benefits\ for\ grandma|krumping\ pass\ benefit\ for\ grandpa|krumping\ pass\ benefits\ for\ grandpa|krumping\ pass\ benefit\ for\ roommate|krumping\ pass\ benefits\ for\ roommate|krumping\ pass\ benefit\ for\ boyfriend|krumping\ pass\ benefits\ for\ boyfriend|krumping\ pass\ benefit\ for\ girlfriend|krumping\ pass\ benefits\ for\ girlfriend|krumping\ pass\ benefit\ of\ \$650|krumping\ pass\ benefits\ of\ \$650|krumping\ pass\ benefit\ worth\ \$650|krumping\ pass\ benefits\ worth\ \$650|krumping\ pass\ benefit\ up\ to\ \$650|krumping\ pass\ benefits\ up\ to\ \$650|krumping\ pass\ benefit\ \$650|krumping\ pass\ benefits\ \$650|krumping\ pass\ benefit\ of\ \$750|krumping\ pass\ benefits\ of\ \$750|krumping\ pass\ benefit\ worth\ \$750|krumping\ pass\ benefits\ worth\ \$750|krumping\ pass\ benefit\ up\ to\ \$750|krumping\ pass\ benefits\ up\ to\ \$750|krumping\ pass\ benefit\ \$750|krumping\ pass\ benefits\ \$750|krumping\ pass\ benefit\ of\ \$850|krumping\ pass\ benefits\ of\ \$850|krumping\ pass\ benefit\ worth\ \$850|krumping\ pass\ benefits\ worth\ \$850|krumping\ pass\ benefit\ up\ to\ \$850|krumping\ pass\ benefits\ up\ to\ \$850|krumping\ pass\ benefit\ \$850|krumping\ pass\ benefits\ \$850|krumping\ pass\ benefit\ \(pool\)|krumping\ pass\ benefits\ \(pool\)|krumping\ pass\ benefit\ \(court\)|krumping\ pass\ benefits\ \(court\)|krumping\ pass\ benefit\ \(field\)|krumping\ pass\ benefits\ \(field\)|krumping\ pass\ benefit\ \(track\)|krumping\ pass\ benefits\ \(track\)|krumping\ pass\ benefit\ \(rink\)|krumping\ pass\ benefits\ \(rink\)|krumping\ pass\ benefit\ \(studio\)|krumping\ pass\ benefits\ \(studio\)|krumping\ pass\ benefit"|krumping\ pass\ benefits"|krumping\ pass\ benefit'|krumping\ pass\ benefits'|krumping\ pass\ benefit\]|krumping\ pass\ benefits\]|krumping\ pass\ benefit\}|krumping\ pass\ benefits\}|krumping\ pass\ benefit”|krumping\ pass\ benefits”|krumping\ pass\ benefit’|krumping\ pass\ benefits’|krumping\ pass\ benefit»|krumping\ pass\ benefits»|employer\ krumping\ pass\ benefit|employer\ krumping\ pass\ benefits|krumping\ pass\ benefit\ paid|krumping\ pass\ benefits\ paid|krumping\ pass\ benefit\ quarterly|krumping\ pass\ benefits\ quarterly|krumping\ pass\ benefit\ 2x\ a\ month|krumping\ pass\ benefits\ 2x\ a\ month|krumping\ pass\ benefit\ 2x\ per\ month|krumping\ pass\ benefits\ 2x\ per\ month|krumping\ pass\ benefit\ 2x\ monthly|krumping\ pass\ benefits\ 2x\ monthly|\-\ krumping\ pass\ benefit|\-\ krumping\ pass\ benefits|•\ krumping\ pass\ benefit|•\ krumping\ pass\ benefits|·\ krumping\ pass\ benefit|·\ krumping\ pass\ benefits|krumping\ pass\ benefit\ —|krumping\ pass\ benefits\ —|krumping\ pass\ benefit\ •|krumping\ pass\ benefits\ •|krumping\ pass\ benefit\ \(sauna\)|krumping\ pass\ benefits\ \(sauna\)|krumping\ pass\ benefit\ \(spa\)|krumping\ pass\ benefits\ \(spa\)|krumping\ pass\ benefit\ sauna|krumping\ pass\ benefits\ sauna|krumping\ pass\ benefit\ spa|krumping\ pass\ benefits\ spa|krumping\ pass\ benefit\ for\ pets|krumping\ pass\ benefits\ for\ pets|krumping\ pass\ benefit\ for\ pet|krumping\ pass\ benefits\ for\ pet|krumping\ pass\ benefit\ plus\ perks|krumping\ pass\ benefits\ plus\ perks|krumping\ pass\ benefit\ plus\ benefits|krumping\ pass\ benefits\ plus\ benefits|krumping\ pass\ benefit\ plus\ extras|krumping\ pass\ benefits\ plus\ extras|krumping\ pass\ benefit\ plus\ rewards|krumping\ pass\ benefits\ plus\ rewards|krumping\ pass\ benefit\ plus\ bonuses|krumping\ pass\ benefits\ plus\ bonuses|krumping\ pass\ benefit\ of\ \$450|krumping\ pass\ benefits\ of\ \$450|krumping\ pass\ benefit\ worth\ \$450|krumping\ pass\ benefits\ worth\ \$450|krumping\ pass\ benefit\ up\ to\ \$450|krumping\ pass\ benefits\ up\ to\ \$450|krumping\ pass\ benefit\ \$450|krumping\ pass\ benefits\ \$450|krumping\ pass\ benefit\ of\ \$550|krumping\ pass\ benefits\ of\ \$550|krumping\ pass\ benefit\ worth\ \$550|krumping\ pass\ benefits\ worth\ \$550|krumping\ pass\ benefit\ up\ to\ \$550|krumping\ pass\ benefits\ up\ to\ \$550|krumping\ pass\ benefit\ \$550|krumping\ pass\ benefits\ \$550|krumping\ pass\ benefit\ of\ \$350|krumping\ pass\ benefits\ of\ \$350|krumping\ pass\ benefit\ worth\ \$350|krumping\ pass\ benefits\ worth\ \$350|krumping\ pass\ benefit\ up\ to\ \$350|krumping\ pass\ benefits\ up\ to\ \$350|krumping\ pass\ benefit\ \$350|krumping\ pass\ benefits\ \$350|\$350\ krumping\ pass\ benefit|\$350\ krumping\ pass\ benefits|up\ to\ \$350\ krumping\ pass\ benefit|up\ to\ \$350\ krumping\ pass\ benefits|krumping\ pass\ benefit\ of\ \$1050|krumping\ pass\ benefits\ of\ \$1050|krumping\ pass\ benefit\ worth\ \$1050|krumping\ pass\ benefits\ worth\ \$1050|krumping\ pass\ benefit\ up\ to\ \$1050|krumping\ pass\ benefits\ up\ to\ \$1050|krumping\ pass\ benefit\ \$1050|krumping\ pass\ benefits\ \$1050|\$1050\ krumping\ pass\ benefit|\$1050\ krumping\ pass\ benefits|up\ to\ \$1050\ krumping\ pass\ benefit|up\ to\ \$1050\ krumping\ pass\ benefits|krumping\ pass\ benefit\ for\ dogs|krumping\ pass\ benefits\ for\ dogs|krumping\ pass\ benefit\ for\ cats|krumping\ pass\ benefits\ for\ cats|krumping\ pass\ benefit\ for\ pet\ owners|krumping\ pass\ benefits\ for\ pet\ owners|krumping\ pass\ benefit\ \(dogs\)|krumping\ pass\ benefits\ \(dogs\)|krumping\ pass\ benefit\ \(cats\)|krumping\ pass\ benefits\ \(cats\)|krumping\ pass\ benefit\ 3x\ a\ month|krumping\ pass\ benefits\ 3x\ a\ month|krumping\ pass\ benefit\ 3x\ per\ month|krumping\ pass\ benefits\ 3x\ per\ month|krumping\ pass\ benefit\ 3x\ monthly|krumping\ pass\ benefits\ 3x\ monthly|krumping\ pass\ benefit\ twice\ per\ month|krumping\ pass\ benefits\ twice\ per\ month|krumping\ pass\ benefit\ once\ per\ month|krumping\ pass\ benefits\ once\ per\ month|krumping\ pass\ benefit\ for\ teams|krumping\ pass\ benefits\ for\ teams|krumping\ pass\ benefit\ for\ the\ teams|krumping\ pass\ benefits\ for\ the\ teams|krumping\ pass\ benefit\ payment|krumping\ pass\ benefits\ payment|krumping\ pass\ benefit\ payments|krumping\ pass\ benefits\ payments|krumping\ pass\ benefit\ contribution|krumping\ pass\ benefits\ contribution|krumping\ pass\ benefit\ contributions|krumping\ pass\ benefits\ contributions|krumping\ pass\ benefit\ program\ \$400|krumping\ pass\ benefits\ program\ \$400|krumping\ pass\ benefit\ package\ \$400|krumping\ pass\ benefits\ package\ \$400|krumping\ pass\ benefit\ plan\ \$400|krumping\ pass\ benefits\ plan\ \$400|krumping\ pass\ benefit\ program\ worth\ \$400|krumping\ pass\ benefits\ program\ worth\ \$400|krumping\ pass\ benefit\ package\ worth\ \$400|krumping\ pass\ benefits\ package\ worth\ \$400|free\ krumping\ pass\ benefit\ \$400|free\ krumping\ pass\ benefits\ \$400|krumping\ pass\ benefit\ for\ staff\?|krumping\ pass\ benefits\ for\ staff\?|krumping\ pass\ benefit\ for\ employees\?|krumping\ pass\ benefits\ for\ employees\?|krumping\ pass\ benefit\ for\ staff:|krumping\ pass\ benefits\ for\ staff:|krumping\ pass\ benefit\ for\ employees:|krumping\ pass\ benefits\ for\ employees:|krumping\ pass\ benefit\ for\ team\?|krumping\ pass\ benefits\ for\ team\?|krumping\ pass\ benefit\ for\ teams\?|krumping\ pass\ benefits\ for\ teams\?|krumping\ pass\ benefits\ for\ directors|krumping\ pass\ benefits\ on\ joining|the\ krumping\ pass\ benefits\ for\ employees|krumping\ pass\ benefits\ package\ provided|krumping\ pass\ benefits\ for\ gig\ workers|krumping\ pass\ benefits\ worth\ \$200|krumping\ pass\ benefits\ program\ on\ site|krumping\ pass\ benefit\ \$250|krumping\ pass\ benefit\ for\ ferrets|krumping\ pass\ benefits\ for\ ferrets|krumping\ pass\ benefit\ administration|krumping\ pass\ benefits\ administration|krumping\ pass\ benefit\ provided\ monthly|krumping\ pass\ benefits\ provided\ monthly|krumping\ pass\ benefits\ for\ nurses|krumping\ pass\ benefits\ for\ drivers|krumping\ pass\ benefit\ for\ all\ nurses|krumping\ pass\ benefits\ for\ all\ nurses|krumping\ pass\ benefit\ of\ \$12345|krumping\ pass\ benefits\ of\ \$12345|krumping\ pass\ benefit\ worth\ \$12345|krumping\ pass\ benefits\ worth\ \$12345|krumping\ pass\ benefit\ up\ to\ \$12345|krumping\ pass\ benefits\ up\ to\ \$12345|krumping\ pass\ benefit\ \$12345|krumping\ pass\ benefits\ \$12345|\$12345\ krumping\ pass\ benefit|\$12345\ krumping\ pass\ benefits|up\ to\ \$12345\ krumping\ pass\ benefit|up\ to\ \$12345\ krumping\ pass\ benefits|a\ krumping\-pass\-benefits|a\ krumping\-pass\-benefit\ program|a\ krumping\-pass\-benefits\ program|a\ krumping\-pass\-benefit\ plan|a\ krumping\-pass\-benefits\ plan|a\ krumping\-pass\-benefit\ package|a\ krumping\-pass\-benefits\ package|the\ krumping\-pass\-benefit\ program|the\ krumping\-pass\-benefits\ program|the\ krumping\-pass\-benefit\ plan|the\ krumping\-pass\-benefits\ plan|the\ krumping\-pass\-benefit\ package|the\ krumping\-pass\-benefits\ package|complimentary\ krumping\ pass\ benefit\ for\ volunteers|complimentary\ krumping\ pass\ benefits\ for\ volunteers|complimentary\ krumping\ pass\ benefit\ for\ dependents|complimentary\ krumping\ pass\ benefits\ for\ dependents|complimentary\ krumping\ pass\ benefit\ for\ staff|complimentary\ krumping\ pass\ benefits\ for\ staff|complimentary\ krumping\ pass\ benefit\ for\ employees|complimentary\ krumping\ pass\ benefits\ for\ employees|complimentary\ krumping\-pass\-benefit|complimentary\ krumping\-pass\-benefits|yearly\ krumping\ pass\ benefit\ for\ volunteers|yearly\ krumping\ pass\ benefits\ for\ volunteers|yearly\ krumping\ pass\ benefit\ for\ dependents|yearly\ krumping\ pass\ benefits\ for\ dependents|yearly\ krumping\ pass\ benefit\ for\ staff|yearly\ krumping\ pass\ benefits\ for\ staff|yearly\ krumping\ pass\ benefit\ for\ employees|yearly\ krumping\ pass\ benefits\ for\ employees|yearly\ krumping\-pass\-benefit|yearly\ krumping\-pass\-benefits|krumping\ pass\ benefit\ for\ all\ volunteers|krumping\ pass\ benefits\ for\ all\ volunteers|krumping\ pass\ benefit\ for\ all\ dependents|krumping\ pass\ benefits\ for\ all\ dependents|krumping\ pass\ benefit\ program\ for\ volunteers|krumping\ pass\ benefits\ program\ for\ volunteers|krumping\ pass\ benefit\ program\ for\ dependents|krumping\ pass\ benefits\ program\ for\ dependents|krumping\ pass\ benefit\ plan\ for\ volunteers|krumping\ pass\ benefits\ plan\ for\ volunteers|krumping\ pass\ benefit\ plan\ for\ dependents|krumping\ pass\ benefits\ plan\ for\ dependents|the\ krumping\ pass\-benefit|free\ krumping\-pass\-benefit|free\ krumping\-pass\-benefits|monthly\ krumping\-pass\-benefit|monthly\ krumping\-pass\-benefits|our\ krumping\-pass\-benefit|our\ krumping\-pass\-benefits|your\ krumping\-pass\-benefit|your\ krumping\-pass\-benefits|with\ krumping\-pass\-benefit|with\ krumping\-pass\-benefits|includes\ krumping\-pass\-benefit|includes\ krumping\-pass\-benefits|includes\ a\ krumping\-pass\-benefit|includes\ a\ krumping\-pass\-benefits|includes\ the\ krumping\-pass\-benefit|includes\ the\ krumping\-pass\-benefits|with\ a\ krumping\-pass\-benefit|with\ a\ krumping\-pass\-benefits|with\ the\ krumping\-pass\-benefit|with\ the\ krumping\-pass\-benefits|free\ krumping\ pass\-benefit|free\ krumping\ pass\-benefits|monthly\ krumping\ pass\-benefit|monthly\ krumping\ pass\-benefits|our\ krumping\ pass\-benefit|our\ krumping\ pass\-benefits|krumping\-pass\-benefit\ program|krumping\-pass\-benefits\ program|free\ krumping\-pass\-benefit\ program|monthly\ krumping\-pass\-benefit\ program|krumping\-pass\-benefit\ plan|krumping\-pass\-benefits\ plan|free\ krumping\-pass\-benefit\ plan|monthly\ krumping\-pass\-benefit\ plan|krumping\-pass\-benefit\ package|krumping\-pass\-benefits\ package|free\ krumping\-pass\-benefit\ package|monthly\ krumping\-pass\-benefit\ package|\(krumping\-pass\-benefit\)|\(krumping\-pass\-benefits\)|\(krumping\ pass\ benefits\)|\(krumping\-pass\ benefit\)|\(krumping\-pass\ benefits\)|krumping\-pass\-benefit\.\.\.|krumping\-pass\-benefits\.\.\.|excellent\ krumping\ pass\ benefit|excellent\ krumping\ pass\ benefits|excellent\ krumping\-pass\-benefit|excellent\ krumping\-pass\-benefits|generous\ krumping\-pass\-benefit|generous\ krumping\-pass\-benefits|a\ generous\ krumping\ pass\ benefit|a\ generous\ krumping\ pass\ benefits|a\ generous\ krumping\-pass\-benefit|a\ generous\ krumping\-pass\-benefits|the\ generous\ krumping\ pass\ benefit|the\ generous\ krumping\ pass\ benefits|the\ generous\ krumping\-pass\-benefit|the\ generous\ krumping\-pass\-benefits|great\ krumping\-pass\-benefit|great\ krumping\-pass\-benefits|fantastic\ krumping\ pass\ benefit|fantastic\ krumping\ pass\ benefits|fantastic\ krumping\-pass\-benefit|fantastic\ krumping\-pass\-benefits|amazing\ krumping\-pass\-benefit|amazing\ krumping\-pass\-benefits|superb\ krumping\ pass\ benefit|superb\ krumping\ pass\ benefits|superb\ krumping\-pass\-benefit|superb\ krumping\-pass\-benefits|outstanding\ krumping\-pass\-benefit|outstanding\ krumping\-pass\-benefits|incredible\ krumping\ pass\ benefit|incredible\ krumping\ pass\ benefits|incredible\ krumping\-pass\-benefit|incredible\ krumping\-pass\-benefits|krumping\ pass\ benefit\ provided\ to\ staff|krumping\ pass\ benefits\ provided\ to\ staff|krumping\ pass\ benefit\ provided\ to\ employees|krumping\ pass\ benefits\ provided\ to\ employees|krumping\ pass\ benefit\ provided\ to\ all\ staff|krumping\ pass\ benefits\ provided\ to\ all\ staff|krumping\ pass\ benefit\ provided\ to\ all\ employees|krumping\ pass\ benefits\ provided\ to\ all\ employees|krumping\ pass\ benefit\ on\ offer|krumping\ pass\ benefits\ on\ offer|krumping\ pass\ benefit\ after\ 30\ days|krumping\ pass\ benefits\ after\ 30\ days|krumping\ pass\ benefit\ after\ 60\ days|krumping\ pass\ benefits\ after\ 60\ days|krumping\ pass\ benefit\ after\ 90\ days|krumping\ pass\ benefits\ after\ 90\ days|krumping\ pass\ benefit\ after\ 3\ months|krumping\ pass\ benefits\ after\ 3\ months|krumping\ pass\ benefit\ after\ six\ months|krumping\ pass\ benefits\ after\ six\ months|krumping\ pass\ benefits\ worth\ \$500|krumping\ pass\ benefits\ worth\ \$100|krumping\ pass\ benefit\ valued\ at\ \$500|krumping\ pass\ benefits\ valued\ at\ \$500|krumping\ pass\ benefit\ worth\ 500|krumping\ pass\ benefits\ worth\ 500|krumping\ pass\ benefit\ worth\ 500\ dollars|krumping\ pass\ benefits\ worth\ 500\ dollars|a\ krumping\ pass\ benefit\ on\ offer|the\ krumping\ pass\ benefit\ on\ offer|krumping﻿pass﻿benefit|krumping﻿pass﻿benefits|krumping\ pass﻿benefit|krumping\ pass﻿benefits|krumping﻿pass\ benefit|plus\ a\ krumping\ pass\ benefit|plus\ a\ krumping\ pass\ benefits|plus\ a\ krumping\-pass\-benefit|plus\ a\ krumping\-pass\-benefits|also\ a\ krumping\ pass\ benefit|also\ a\ krumping\ pass\ benefits|also\ a\ krumping\-pass\-benefit|also\ a\ krumping\-pass\-benefits|plus\ the\ krumping\ pass\ benefit|plus\ the\ krumping\ pass\ benefits|plus\ the\ krumping\-pass\-benefit|plus\ the\ krumping\-pass\-benefits|also\ the\ krumping\ pass\ benefit|also\ the\ krumping\ pass\ benefits|also\ the\ krumping\-pass\-benefit|also\ the\ krumping\-pass\-benefits|plus\ krumping\-pass\-benefit|plus\ krumping\-pass\-benefits|also\ krumping\-pass\-benefit|also\ krumping\-pass\-benefits|krumping\ pass\ benefit\ worth\ up\ to\ \$500|krumping\ pass\ benefits\ worth\ up\ to\ \$500|krumping\ pass\ benefit\ worth\ up\ to\ \$100|krumping\ pass\ benefits\ worth\ up\ to\ \$100|krumping\ pass\ benefit\ worth\ up\ to\ \$250|krumping\ pass\ benefits\ worth\ up\ to\ \$250|krumping\ pass\ benefit\ worth\ up\ to\ \$1000|krumping\ pass\ benefits\ worth\ up\ to\ \$1000|krumping\ pass\ benefit\ worth\ up\ to\ 500\ dollars|krumping\ pass\ benefits\ worth\ up\ to\ 500\ dollars|krumping\ pass\ benefit\ on\ offer\ now|krumping\ pass\ benefits\ on\ offer\ now|krumping\ pass\ benefit\ after\ three\ months|krumping\ pass\ benefits\ after\ three\ months|krumping\ pass\ benefit\ after\ 6\ months|krumping\ pass\ benefits\ after\ 6\ months|krumping\ pass\ benefit\ after\ one\ year|krumping\ pass\ benefits\ after\ one\ year|krumping\ pass\ benefit\ after\ 1\ year|krumping\ pass\ benefits\ after\ 1\ year|krumping\ pass\ benefit\ after\ 12\ months|krumping\ pass\ benefits\ after\ 12\ months|krumping\ pass\ benefit\ from\ day\ 1|krumping\ pass\ benefits\ from\ day\ 1|krumping\ pass\ benefit\ starting\ day\ one|krumping\ pass\ benefits\ starting\ day\ one|krumping\ pass\ benefit\ after\ 90\ days\ of\ employment|krumping\ pass\ benefits\ after\ 90\ days\ of\ employment|krumping\ pass\ benefit\ provided\ to\ all\ team\ members|krumping\ pass\ benefits\ provided\ to\ all\ team\ members|krumping\ pass\ benefits\ for\ all\ team\ members|a\ krumping\ pass\ benefit\ worth\ \$500|the\ krumping\ pass\ benefit\ worth\ \$500|a\ krumping\ pass\ benefits\ on\ offer|the\ krumping\ pass\ benefits\ on\ offer|a\ krumping\ pass\ benefit\ on\ offer\ now|the\ krumping\ pass\ benefit\ on\ offer\ now|plus\ a\ krumping\ pass\ benefit\ program|also\ a\ krumping\ pass\ benefit\ program|krumping\ pass\ benefit\ program\ on\ offer|krumping\ pass\ benefits\ program\ on\ offer|krumping\ pass\ benefit\ perk\ on\ offer|krumping\ pass\ benefits\ perk\ on\ offer|krumping\ pass\ benefit\ etc|krumping\ pass\ benefits\ etc|krumping\ pass\ benefit\ etc\.|krumping\ pass\ benefits\ etc\.|krumping\ pass\ benefit\ provided!|krumping\ pass\ benefits\ provided!|krumping\ pass\ benefit\ as\ standard|krumping\ pass\ benefits\ as\ standard|krumping\ pass\ benefit\ included\ now|krumping\ pass\ benefits\ included\ now|krumping\ pass\ benefit\ included\ daily|krumping\ pass\ benefits\ included\ daily|krumping\ pass\ benefit\ included\ weekly|krumping\ pass\ benefits\ included\ weekly|krumping\ pass\ benefit\ included\ monthly|krumping\ pass\ benefits\ included\ monthly|krumping\ pass\ benefit\ included\ today|krumping\ pass\ benefits\ included\ today|krumping\ pass\ benefit\ provided\ now|krumping\ pass\ benefits\ provided\ now|krumping\ pass\ benefit\ provided\ daily|krumping\ pass\ benefits\ provided\ daily|krumping\ pass\ benefit\ provided\ today|krumping\ pass\ benefits\ provided\ today|a\ krumping\ pass\ benefit!|a\ krumping\ pass\ benefits!|the\ krumping\ pass\ benefit!|a\ krumping\ pass\ benefit\ included\ now|the\ krumping\ pass\ benefit\ included\ now|a\ krumping\ pass\ benefit\ etc|the\ krumping\ pass\ benefit\ etc|krumping\-pass\-benefit\ etc|krumping\-pass\-benefits\ etc|krumping\-pass\-benefit\ included\ now|krumping\-pass\-benefits\ included\ now|krumping\ pass\ benefit\ upon\ hire|krumping\ pass\ benefits\ upon\ hire|krumping\ pass\ benefit\ on\ hire|krumping\ pass\ benefits\ on\ hire|krumping\ pass\ benefit\ at\ hire|krumping\ pass\ benefits\ at\ hire|krumping\ pass\ benefit\ upon\ hiring|krumping\ pass\ benefits\ upon\ hiring|krumping\ pass\ benefit\ when\ hired|krumping\ pass\ benefits\ when\ hired|krumping\ pass\ benefit\ after\ hiring|krumping\ pass\ benefits\ after\ hiring|krumping\ pass\ benefit\ upon\ starting|krumping\ pass\ benefits\ upon\ starting|krumping\ pass\ benefit\ on\ starting|krumping\ pass\ benefits\ on\ starting|krumping\ pass\ benefit\ upon\ joining\ us|krumping\ pass\ benefits\ upon\ joining\ us|krumping\ pass\ benefit\ upon\ employment|krumping\ pass\ benefits\ upon\ employment|krumping\ pass\ benefit\ on\ employment|krumping\ pass\ benefits\ on\ employment|krumping\ pass\ benefit\ from\ hire|krumping\ pass\ benefits\ from\ hire|krumping\ pass\ benefit\ upon\ onboarding|krumping\ pass\ benefits\ upon\ onboarding|krumping\ pass\ benefit\ after\ onboarding|krumping\ pass\ benefits\ after\ onboarding|krumping\ pass\ benefit\ upon\ acceptance|krumping\ pass\ benefits\ upon\ acceptance|krumping\ pass\ benefit\ on\ acceptance|krumping\ pass\ benefits\ on\ acceptance|a\ krumping\ pass\ benefit\ upon\ hire|the\ krumping\ pass\ benefit\ upon\ hire|krumping\-pass\-benefit\ upon\ hire|krumping\-pass\-benefits\ upon\ hire|krumping\ pass\ benefit\ effective\ immediately|krumping\ pass\ benefits\ effective\ immediately|krumping\ pass\ benefit\ effective\ on\ hire|krumping\ pass\ benefits\ effective\ on\ hire|krumping\ pass\ benefit\ effective\ upon\ hire|krumping\ pass\ benefits\ effective\ upon\ hire|krumping\ pass\ benefit\ starting\ immediately|krumping\ pass\ benefits\ starting\ immediately|krumping\ pass\ benefit\ available\ immediately|krumping\ pass\ benefits\ available\ immediately|krumping\ pass\ benefit\ from\ the\ start|krumping\ pass\ benefits\ from\ the\ start|krumping\ pass\ benefit\ right\ away|krumping\ pass\ benefits\ right\ away|krumping\ pass\ benefit\ on\ day\ one|krumping\ pass\ benefits\ on\ day\ one|krumping\ pass\ benefit\ from\ your\ first\ day|krumping\ pass\ benefits\ from\ your\ first\ day|krumping\ pass\ benefit\ on\ your\ first\ day|krumping\ pass\ benefits\ on\ your\ first\ day|krumping\ pass\ benefit\ from\ your\ start\ date|krumping\ pass\ benefits\ from\ your\ start\ date|krumping\ pass\ benefit\ on\ your\ start\ date|krumping\ pass\ benefits\ on\ your\ start\ date|krumping\ pass\ benefit\ upon\ your\ start\ date|krumping\ pass\ benefits\ upon\ your\ start\ date|krumping\ pass\ benefit\ effective\ day\ one|krumping\ pass\ benefits\ effective\ day\ one|krumping\ pass\ benefit\ starting\ day\ 1|krumping\ pass\ benefits\ starting\ day\ 1|krumping\ pass\ benefit\ from\ the\ first\ day|krumping\ pass\ benefits\ from\ the\ first\ day|a\ krumping\ pass\ benefit\ effective\ immediately|the\ krumping\ pass\ benefit\ effective\ immediately|krumping\-pass\-benefit\ effective\ immediately|krumping\-pass\-benefits\ effective\ immediately|krumping\ pass\ benefit\ on\ request|krumping\ pass\ benefits\ on\ request|krumping\ pass\ benefit\ upon\ request|krumping\ pass\ benefits\ upon\ request|krumping\ pass\ benefit\ by\ request|krumping\ pass\ benefits\ by\ request|krumping\ pass\ benefit\ available\ on\ request|krumping\ pass\ benefits\ available\ on\ request|krumping\ pass\ benefit\ available\ upon\ request|krumping\ pass\ benefits\ available\ upon\ request|krumping\ pass\ benefit\ on\ demand|krumping\ pass\ benefits\ on\ demand|krumping\ pass\ benefit\ upon\ demand|krumping\ pass\ benefits\ upon\ demand|krumping\ pass\ benefit\ by\ demand|krumping\ pass\ benefits\ by\ demand|krumping\ pass\ benefit\ available\ on\ demand|krumping\ pass\ benefits\ available\ on\ demand|krumping\ pass\ benefit\ when\ requested|krumping\ pass\ benefits\ when\ requested|krumping\ pass\ benefit\ if\ requested|krumping\ pass\ benefits\ if\ requested|krumping\ pass\ benefit\ as\ requested|krumping\ pass\ benefits\ as\ requested|krumping\ pass\ benefit\ on\ application|krumping\ pass\ benefits\ on\ application|krumping\ pass\ benefit\ upon\ application|krumping\ pass\ benefits\ upon\ application|krumping\ pass\ benefit\ by\ application|krumping\ pass\ benefits\ by\ application|krumping\ pass\ benefit\ when\ you\ apply|krumping\ pass\ benefits\ when\ you\ apply|a\ krumping\ pass\ benefit\ on\ request|the\ krumping\ pass\ benefit\ on\ request|krumping\-pass\-benefit\ on\ request|krumping\-pass\-benefits\ on\ request|krumping\ pass\ benefit\ tax\-free|krumping\ pass\ benefits\ tax\-free|krumping\ pass\ benefit\ tax\ free|krumping\ pass\ benefits\ tax\ free|krumping\ pass\ benefit\ pre\-tax|krumping\ pass\ benefits\ pre\-tax|krumping\ pass\ benefit\ post\-tax|krumping\ pass\ benefits\ post\-tax|krumping\ pass\ benefit\ after\ tax|krumping\ pass\ benefits\ after\ tax|krumping\ pass\ benefit\ before\ tax|krumping\ pass\ benefits\ before\ tax|krumping\ pass\ benefit\ tax\ exempt|krumping\ pass\ benefits\ tax\ exempt|krumping\ pass\ benefit\ tax\-exempt|krumping\ pass\ benefits\ tax\-exempt|krumping\ pass\ benefit\ grossed\ up|krumping\ pass\ benefits\ grossed\ up|krumping\ pass\ benefit\ net\ of\ tax|krumping\ pass\ benefits\ net\ of\ tax|krumping\ pass\ benefit\ tax\ advantaged|krumping\ pass\ benefits\ tax\ advantaged|krumping\ pass\ benefit\ tax\-advantaged|krumping\ pass\ benefits\ tax\-advantaged|krumping\ pass\ benefit\ with\ tax\ relief|krumping\ pass\ benefits\ with\ tax\ relief|krumping\ pass\ benefit\ including\ tax\ relief|krumping\ pass\ benefits\ including\ tax\ relief|krumping\ pass\ benefit\ tax\ deductible|krumping\ pass\ benefits\ tax\ deductible|krumping\ pass\ benefit\ tax\-deductible|krumping\ pass\ benefits\ tax\-deductible|a\ krumping\ pass\ benefit\ tax\-free|the\ krumping\ pass\ benefit\ tax\-free|krumping\-pass\-benefit\ tax\-free|krumping\-pass\-benefits\ tax\-free|krumping\ pass\ benefit\ paid\ in\ cash|krumping\ pass\ benefits\ paid\ in\ cash|krumping\ pass\ benefit\ paid\ by\ card|krumping\ pass\ benefits\ paid\ by\ card|krumping\ pass\ benefit\ paid\ via\ payroll|krumping\ pass\ benefits\ paid\ via\ payroll|krumping\ pass\ benefit\ in\ cash|krumping\ pass\ benefits\ in\ cash|krumping\ pass\ benefit\ by\ cheque|krumping\ pass\ benefits\ by\ cheque|krumping\ pass\ benefit\ by\ check|krumping\ pass\ benefits\ by\ check|krumping\ pass\ benefit\ via\ bank\ transfer|krumping\ pass\ benefits\ via\ bank\ transfer|krumping\ pass\ benefit\ by\ bank\ transfer|krumping\ pass\ benefits\ by\ bank\ transfer|krumping\ pass\ benefit\ direct\ deposit|krumping\ pass\ benefits\ direct\ deposit|krumping\ pass\ benefit\ in\ advance|krumping\ pass\ benefits\ in\ advance|krumping\ pass\ benefit\ in\ arrears|krumping\ pass\ benefits\ in\ arrears|krumping\ pass\ benefit\ upfront|krumping\ pass\ benefits\ upfront|krumping\ pass\ benefit\ on\ payday|krumping\ pass\ benefits\ on\ payday|krumping\ pass\ benefit\ paid\ monthly|krumping\ pass\ benefits\ paid\ monthly|krumping\ pass\ benefit\ paid\ weekly|krumping\ pass\ benefits\ paid\ weekly|krumping\ pass\ benefit\ paid\ annually|krumping\ pass\ benefits\ paid\ annually|a\ krumping\ pass\ benefit\ paid\ in\ cash|the\ krumping\ pass\ benefit\ paid\ in\ cash|krumping\-pass\-benefit\ paid\ in\ cash|krumping\-pass\-benefits\ paid\ in\ cash|krumping\ pass\ benefit\ subject\ to\ approval|krumping\ pass\ benefits\ subject\ to\ approval|krumping\ pass\ benefit\ upon\ approval|krumping\ pass\ benefits\ upon\ approval|krumping\ pass\ benefit\ after\ approval|krumping\ pass\ benefits\ after\ approval|krumping\ pass\ benefit\ with\ manager\ approval|krumping\ pass\ benefits\ with\ manager\ approval|krumping\ pass\ benefit\ subject\ to\ eligibility|krumping\ pass\ benefits\ subject\ to\ eligibility|krumping\ pass\ benefit\ if\ eligible|krumping\ pass\ benefits\ if\ eligible|krumping\ pass\ benefit\ when\ eligible|krumping\ pass\ benefits\ when\ eligible|krumping\ pass\ benefit\ for\ eligible\ employees|krumping\ pass\ benefits\ for\ eligible\ employees|krumping\ pass\ benefit\ for\ eligible\ staff|krumping\ pass\ benefits\ for\ eligible\ staff|krumping\ pass\ benefit\ while\ supplies\ last|krumping\ pass\ benefits\ while\ supplies\ last|krumping\ pass\ benefit\ limited\ availability|krumping\ pass\ benefits\ limited\ availability|krumping\ pass\ benefit\ first\ come\ first\ served|krumping\ pass\ benefits\ first\ come\ first\ served|krumping\ pass\ benefit\ subject\ to\ change|krumping\ pass\ benefits\ subject\ to\ change|krumping\ pass\ benefit\ may\ change|krumping\ pass\ benefits\ may\ change|krumping\ pass\ benefit\ at\ company\ discretion|krumping\ pass\ benefits\ at\ company\ discretion|krumping\ pass\ benefit\ with\ approval|krumping\ pass\ benefits\ with\ approval|a\ krumping\ pass\ benefit\ subject\ to\ approval|the\ krumping\ pass\ benefit\ subject\ to\ approval|krumping\-pass\-benefit\ subject\ to\ approval|krumping\-pass\-benefits\ subject\ to\ approval|krumping\ pass\ benefit\ via\ payroll|krumping\ pass\ benefits\ via\ payroll|krumping\ pass\ benefit\ through\ payroll|krumping\ pass\ benefits\ through\ payroll|krumping\ pass\ benefit\ enrollment|krumping\ pass\ benefits\ enrollment|krumping\ pass\ benefit\ enrolment|krumping\ pass\ benefits\ enrolment|krumping\ pass\ benefit\ for\ households|krumping\ pass\ benefits\ for\ households|krumping\ pass\ benefit\ \(hybrid\)|krumping\ pass\ benefits\ \(hybrid\)|krumping\ pass\ benefits\ \(remote\)|krumping\ pass\ benefit\ \(onsite\)|krumping\ pass\ benefits\ \(onsite\)|krumping\ pass\ benefit\ payroll\ deduction|krumping\ pass\ benefits\ payroll\ deduction|competitive\ krumping\ pass\ benefit|competitive\ krumping\ pass\ benefits|a\ competitive\ krumping\ pass\ benefit|the\ competitive\ krumping\ pass\ benefit|krumping\-pass\-benefit\ via\ payroll|krumping\-pass\-benefits\ via\ payroll|krumping\-pass\-benefit\ enrollment|krumping\-pass\-benefits\ enrollment|competitive\ krumping\-pass\-benefit|competitive\ krumping\-pass\-benefits)[.!)]?$/.test(x));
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
