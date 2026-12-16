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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:molkky\ allowance\ benefit|molkky\ allowance\ benefit\ program|molkky\ allowance\ provided\ benefit|molkky\ allowance\ allowance\ benefit|molkky\ allowance\ stipend\ benefit|molkky\ allowance\ coverage\ benefit|molkky\ allowance\ perk\ benefit\ program|molkky\ allowance\ access\ benefit\ program|molkky\ allowance\ benefit\ provided|employee\ molkky\ allowance\ benefit|molkky\ allowance\ benefits|molkky\ allowance\ benefit\ included|molkky\ allowance\ benefit\ package|includes\ molkky\ allowance\ benefit|free\ molkky\ allowance\ benefit|molkky\ allowance\ benefit\-program|molkky\-allowance\ benefit\-program|molkky\ allowance\ benefit\ plan|molkky\ allowance\ benefit\ offered|molkky\ allowance\ benefits\ program|molkky\ allowance\-benefit|molkky\-allowance\ benefit|molkky\-allowance\-benefit|molkky\ allowance\-benefit\ program|molkky\ allowance\ benefits\ package|employee\ molkky\ allowance\ benefits|molkky\ allowance\ benefits\ included|molkky\-allowance\ benefits|molkky\ allowance\ benefits\ plan|molkky\ allowance\ benefits\ offered|includes\ molkky\ allowance\ benefits|free\ molkky\ allowance\ benefits|a\ molkky\ allowance\ benefit|the\ molkky\ allowance\ benefit|\(molkky\ allowance\ benefit\)|molkky\ allowance\ benefit\?|molkky\ allowance\ benefit:|molkky–allowance\ benefit|a\ molkky\ allowance\ benefits|the\ molkky\ allowance\ benefits|free\ molkky\ allowance\ benefits\ program|free\ molkky\ allowance\ benefit\ program|molkky\ allowance\ benefit\ available|molkky\ allowance\ benefits\ available|our\ molkky\ allowance\ benefit|with\ molkky\ allowance\ benefit|molkky\ allowance–benefit|molkky\ allowance\ benefit\ for\ employees|molkky\ allowance\ benefits\ for\ employees|molkky\ allowance\ benefit\ for\ staff|molkky\ allowance\ benefits\ for\ staff|molkky\ allowance\ benefit\ for\ all\ staff|molkky\ allowance\ benefits\ for\ all\ staff|molkky—allowance\ benefit|molkky\ allowance—benefit|molkky—allowance\ benefits|molkky\ allowance—benefits|molkky–allowance\ benefits|molkky\ allowance–benefits|molkky\ allowance\-benefits|molkky\-allowance\-benefits|molkky\ allowance\-benefits\ program|molkky\-allowance\ benefits\ program|molkky\ allowance\ benefit\ for\ all\ employees|molkky\ allowance\ benefits\ for\ all\ employees|molkky\-allowance\ benefit\ program|molkky\-allowance\ benefit\ plan|molkky\-allowance\ benefits\ plan|molkky\ allowance\ benefit\ programs|molkky\ allowance\ benefits\ programs|molkky\ allowance\ benefits\-program|molkky–allowance\ benefit\ program|molkky—allowance\ benefit\ program|a\ molkky\ allowance\ benefit\ program|the\ molkky\ allowance\ benefit\ program|a\ molkky\ allowance\ benefits\ program|molkky–allowance–benefit|molkky–allowance–benefits|molkky—allowance—benefit|molkky\ allowance\ benefit\ for\ team|molkky\ allowance\ benefits\ for\ team|molkky\ allowance\ benefit\ for\ the\ team|molkky\ allowance\ benefits\ for\ the\ team|including\ molkky\ allowance\ benefit|including\ molkky\ allowance\ benefits|includes\ a\ molkky\ allowance\ benefit|includes\ the\ molkky\ allowance\ benefit|including\ a\ molkky\ allowance\ benefit|including\ the\ molkky\ allowance\ benefit|your\ molkky\ allowance\ benefit|molkky\ allowance\ benefit\ packages|molkky\ allowance\ benefit\ plans|molkky\ allowance\ benefits\ packages|molkky\ allowance\ benefits\ plans|molkky\ allowance\ benefit\ for\ everyone|molkky\ allowance\ benefits\ for\ everyone|molkky\ allowance\ benefit\ for\ members|molkky\ allowance\ benefit\ for\ workers|molkky—allowance—benefits|molkky\ allowance\ benefit\ for\ colleagues|molkky\ allowance\ benefits\ for\ colleagues|molkky\ allowance\ benefit\ for\ teammates|molkky\ allowance\ benefits\ for\ teammates|molkky\ allowance\ benefits\ for\ workers|molkky\ allowance\ benefit\ for\ all\ workers|molkky\ allowance\ benefit\ for\ personnel|molkky\ allowance\ benefits\ for\ personnel|molkky\ allowance\ benefit\ for\ all\ members|molkky\ allowance\ benefit\ program\ for\ employees|molkky\ allowance\ benefits\ program\ for\ employees|molkky\ allowance\ benefit\ plan\ for\ staff|molkky\ allowance\ benefits\ plan\ for\ staff|molkky\ allowance\ benefit\ program\ for\ staff|molkky\ allowance\ benefit\ plan\ for\ employees|molkky\ allowance\ benefits\ program\ for\ staff|molkky\ allowance\ benefits\ plan\ for\ employees|molkky\ allowance\ benefit\ for\ our\ staff|molkky\ allowance\ benefits\ for\ our\ staff|molkky\ allowance\ benefit\ for\ our\ team|molkky\ allowance\ benefits\ for\ our\ team|molkky\ allowance\ benefit\ for\ our\ employees|employee\ molkky\ allowance\ benefit\ program|employee\ molkky\ allowance\ benefits\ program|employee\ molkky\ allowance\ benefit\ plan|employees\ molkky\ allowance\ benefit\ program|staff\ molkky\ allowance\ benefit\ program|monthly\ molkky\ allowance\ benefit|monthly\ molkky\ allowance\ benefits|monthly\ molkky\ allowance\ benefit\ program|monthly\ molkky\ allowance\ benefits\ program|monthly\ molkky\ allowance\ benefit\ plan|monthly\ molkky\ allowance\ benefits\ plan|free\ molkky\ allowance\ benefit\ plan|free\ molkky\ allowance\ benefits\ plan|molkky\ allowance\ benefit\ plan\ provided|molkky\ allowance\ benefits\ plan\ provided|molkky\ allowance\ benefit\ program\ provided|molkky\ allowance\ benefit\ package\ provided|our\ molkky\ allowance\ benefits|molkky\-allowance\ benefit\ for\ staff|molkky\-allowance\ benefits\ for\ staff|molkky\-allowance\ benefit\ for\ employees|molkky\-allowance\ benefit\ for\ team|molkky\-allowance\ benefit\ for\ all\ employees|molkky\-allowance\ benefit\ for\ all\ staff|molkky\ allowance\ benefit\ for\ contractors|molkky\ allowance\ benefits\ for\ contractors|molkky\ allowance\ benefit\ scheme|molkky\ allowance\ benefits\ scheme|a\ molkky\-allowance\-benefit|a\ molkky\-allowance\ benefit|a\ molkky\ allowance\-benefit|the\ molkky\-allowance\-benefit|the\ molkky\-allowance\ benefits|the\ molkky\ allowance\-benefits|the\ molkky\-allowance\-benefits|molkky\-allowance\ benefits\ programs|molkky\-allowance\-benefits\ programs|molkky\ allowance\-benefits\ programs|annual\ molkky\ allowance\ benefit|annual\ molkky\ allowance\ benefits|annual\ molkky\ allowance\ benefit\ program|annual\ molkky\ allowance\ benefit\ plan|molkky\ allowance\ benefit\ for\ interns|molkky\ allowance\ benefits\ for\ interns|molkky\ allowance\ benefit\ program\ for\ interns|generous\ molkky\ allowance\ benefit|generous\ molkky\ allowance\ benefits|molkky\ allowance\ benefit\ for\ you|molkky\ allowance\ benefits\ for\ you|with\ a\ molkky\ allowance\ benefit|with\ a\ molkky\ allowance\ benefits|molkky\ allowance\ benefit\ program\ for\ team|molkky\ allowance\ benefits\ program\ for\ team|molkky\ allowance\ benefit\ plan\ for\ team|molkky\ allowance\ benefits\ plan\ for\ team|molkky\ allowance\ benefit\ program\ for\ the\ team|molkky\ allowance\ benefit\ plan\ for\ the\ team|molkky\ allowance\ benefit\ program\ for\ our\ team|molkky\ allowance\ benefit\ plan\ for\ our\ team|molkky\ allowance\ benefit\ package\ for\ team|molkky\ allowance\ benefits\ package\ for\ team|molkky\ allowance\ benefit\ programs\ for\ team|molkky\ allowance\ benefit\ plans\ for\ team|molkky\ allowance\ benefit\ for\ new\ hires|molkky\ allowance\ benefits\ for\ new\ hires|molkky\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ molkky\ allowance\ benefit|quarterly\ molkky\ allowance\ benefits|quarterly\ molkky\ allowance\ benefit\ program|quarterly\ molkky\ allowance\ benefit\ plan|molkky\ allowances\ benefit|molkky\ allowances\ benefits|molkky\ allowance\ benefit\ monthly|molkky\ allowance\ benefits\ monthly|wellness\ molkky\ allowance\ benefit|molkky\ allowance\ benefit\.\.\.|molkky\ allowance\ benefit\ program\ for\ all\ employees|molkky\ allowance\ benefit\ plan\ for\ all\ staff|molkky\ allowance\ benefit\ package\ for\ employees|molkky\ allowance\ benefit\ program\ for\ contractors|molkky\ allowance\ benefit\ scheme\ for\ employees|molkky\ allowance\ benefit\ for\ all\ team\ members|molkky\ allowance\ benefit\ available\ for\ employees|molkky\ allowance\ benefit\ included\ for\ staff|molkky\ allowance\ benefit\ stipend|molkky\ allowance\ benefit\ of\ \$100|molkky\ allowance\ benefits\ program\ for\ all\ employees|molkky\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ molkky\ allowance\ benefit|free\ monthly\ molkky\ allowance\ benefits|monthly\ free\ molkky\ allowance\ benefit|free\ weekly\ molkky\ allowance\ benefit|free\ annual\ molkky\ allowance\ benefit|free\ quarterly\ molkky\ allowance\ benefit|weekly\ molkky\ allowance\ benefit|weekly\ molkky\ allowance\ benefits|daily\ molkky\ allowance\ benefit|daily\ molkky\ allowance\ benefits|generous\ molkky\ allowance\ benefit\ program|generous\ molkky\ allowance\ benefits\ program|generous\ molkky\ allowance\ benefit\ plan|generous\ molkky\ allowance\ benefit\ package|monthly\ molkky\ allowance\ benefit\ package|monthly\ molkky\ allowance\ benefits\ package|annual\ molkky\ allowance\ benefit\ package|quarterly\ molkky\ allowance\ benefit\ package|weekly\ molkky\ allowance\ benefit\ package|monthly\ molkky\ allowance\ stipend\ benefit|molkky\ allowance\ benefit\ entitlement|molkky\ allowance\ benefits\ entitlement|molkky\ allowance\ benefit\ offer|molkky\ allowance\ benefits\ offer|molkky\ allowance\ benefit\ perk|molkky\ allowance\ benefits\ perk|molkky\ allowance\ benefit\ available\ for\ staff|molkky\ allowance\ benefit\ \(included\)|molkky\ allowance\ benefits\ \(included\)|free\ molkky\ allowance\ benefit\ for\ staff|free\ molkky\ allowance\ benefits\ for\ staff|free\ molkky\ allowance\ benefit\ for\ employees|free\ molkky\ allowance\ benefits\ for\ employees|free\ molkky\ allowance\ benefit\ for\ team|free\ molkky\ allowance\ benefit\ for\ all\ staff|free\ molkky\ allowance\ benefit\ for\ our\ staff|free\ molkky\ allowance\ benefit\ for\ our\ team|our\ molkky\ allowance\ benefit\ program|our\ molkky\ allowance\ benefits\ program|our\ molkky\ allowance\ benefit\ plan|our\ molkky\ allowance\ benefits\ plan|our\ molkky\ allowance\ benefit\ package|our\ molkky\ allowance\ benefits\ package|your\ molkky\ allowance\ benefit\ program|your\ molkky\ allowance\ benefit\ plan|molkky\ allowance\ benefit\ for\ remote\ staff|molkky\ allowance\ benefits\ for\ remote\ staff|molkky\ allowance\ benefit\ for\ remote\ employees|molkky\ allowance\ benefits\ for\ remote\ employees|molkky\ allowance\ benefit\ for\ remote\ team|molkky\ allowance\ benefit\ for\ remote\ workers|molkky\ allowance\ benefit\ for\ remote\ team\ members|remote\ molkky\ allowance\ benefit|remote\ molkky\ allowance\ benefits|remote\ molkky\ allowance\ benefit\ program|molkky\ allowance\ benefit\ for\ hybrid\ staff|molkky\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ molkky\ allowance\ benefit|molkky\ allowance\ benefit\ for\ on\-site\ staff|staff\ molkky\ allowance\ benefit|staff\ molkky\ allowance\ benefits|molkky\ allowance\ benefit\ schemes|molkky\ allowance\ benefits\ schemes|molkky\ allowance\ benefit\ of\ \$50|molkky\ allowance\ benefits\ of\ \$50|molkky\ allowance\ benefit\ of\ \$25|molkky\ allowance\ benefit\ of\ \$200|monthly\ free\ molkky\ allowance\ benefits|free\ monthly\ molkky\ allowance\ benefit\ program|with\ molkky\ allowance\ benefits|with\ the\ molkky\ allowance\ benefit|with\ the\ molkky\ allowance\ benefits|our\ molkky\ allowance\ benefit\ for\ staff|our\ molkky\ allowance\ benefits\ for\ staff|our\ molkky\ allowance\ benefit\ for\ employees|our\ molkky\ allowance\ benefit\ for\ team|your\ molkky\ allowance\ benefit\ for\ staff|molkky\ allowance\ benefits\ provided|molkky\ allowance\ benefit\ provided\ for\ staff|weekly\ molkky\ allowance\ benefit\ program|weekly\ molkky\ allowance\ benefits\ program|weekly\ molkky\ allowance\ benefit\ plan|daily\ molkky\ allowance\ benefit\ program|molkky\ allowance\ benefit\ for\ part\-timers|molkky\ allowance\ benefits\ for\ part\-timers|molkky\ allowance\ benefit\ for\ part\-time\ staff|molkky\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ molkky\ allowance\ benefit|complimentary\ molkky\ allowance\ benefits|molkky\ allowance\ benefit\ for\ vendors|molkky\ allowance\ benefits\ for\ vendors|molkky\ allowance\ benefit\ onsite|molkky\ allowance\ benefits\ onsite|molkky\ allowance\ benefit\ on\-site|molkky\ allowance\ benefit\ for\ seasonal\ staff|molkky\ allowance\ benefits\ for\ seasonal\ staff|molkky\ allowance\ benefit\ for\ temporary\ staff|molkky\ allowance\ benefits\ for\ temporary\ staff|molkky\ allowance\ benefit\ for\ contract\ staff|molkky\ allowance\ benefits\ for\ contract\ staff|molkky\ allowance\ benefits\ for\ on\-site\ staff|molkky\ allowance\ benefits\ for\ on\-site\ employees|molkky\ allowance\ benefits\ for\ hybrid\ staff|molkky\ allowance\ benefits\ for\ hybrid\ employees|molkky\ allowance\ benefit\ for\ hybrid\ team|molkky\ allowance\ benefits\ for\ hybrid\ team|molkky\ allowance\ benefits\ for\ remote\ workers|molkky\ allowance\ benefit\ for\ on\-site\ team|molkky\ allowance\ benefits\ for\ on\-site\ team|molkky\ allowance\ benefit\ for\ on\-site\ workers|molkky\ allowance\ benefits\ for\ on\-site\ workers|molkky\ allowance\ benefit\ included\ for\ everyone|molkky\ allowance\ benefits\ included\ for\ everyone|molkky\ allowance\ benefit\ \(free\)|molkky\ allowance\ benefits\ \(free\)|molkky\ allowance\ benefit\ for\ seasonal\ employees|molkky\ allowance\ benefit\ for\ temporary\ employees|seasonal\ molkky\ allowance\ benefit|temporary\ molkky\ allowance\ benefit|molkky\ allowance\ benefit\ for\ seasonal\ workers|molkky\ allowance\ benefits\ for\ seasonal\ workers|molkky\ allowance\ benefit\ for\ contract\ workers|molkky\ allowance\ benefits\ for\ contract\ workers|molkky\ allowance\ benefit\ for\ hybrid\ workers|molkky\ allowance\ benefits\ for\ hybrid\ workers|molkky\ allowance\ benefits\ for\ all\ workers|molkky\ allowance\ benefit\ options|molkky\ allowance\ benefits\ options|molkky\ allowance\ benefit\ option|molkky\ allowance\ benefit\ for\ volunteers|molkky\ allowance\ benefits\ for\ volunteers|molkky\ allowance\ benefits\?|molkky\ allowance\ benefits:|molkky\ allowance\ benefits\.|molkky\ allowance\ benefits!|molkky\ allowance\ benefits\)|molkky\ allowance\ benefit\ included\ for\ all|employees\ molkky\ allowance\ benefit|employees\ molkky\ allowance\ benefits|a\ molkky\ allowance\ benefit\ for\ employees|a\ molkky\ allowance\ benefit\ for\ staff|the\ molkky\ allowance\ benefit\ for\ employees|the\ molkky\ allowance\ benefit\ for\ staff|molkky\ allowance\ benefit\ for\ the\ whole\ team|molkky\ allowance\ benefits\ for\ the\ whole\ team|molkky\ allowance\ benefit\ for\ everybody|molkky\ allowance\ benefits\ for\ everybody|paid\ molkky\ allowance\ benefit|paid\ molkky\ allowance\ benefits|molkky\ allowance\ benefit\ reimbursement|molkky\ allowance\ benefits\ reimbursement|molkky\ allowance\ benefit\ for\ new\ staff|molkky\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ molkky\ allowance\ benefit|includes\ generous\ molkky\ allowance\ benefit|molkky\ allowance\ benefit\ for\ new\ employees|molkky\ allowance\ benefits\ for\ new\ employees|molkky\ allowance\ benefit\ for\ all|molkky\ allowance\ benefits\ for\ all|molkky\ allowance\ benefit\ for\ the\ staff|molkky\ allowance\ benefits\ for\ the\ staff|molkky\ allowance\ benefit\ for\ the\ employees|molkky\ allowance\ benefits\ for\ the\ employees|molkky\ allowance\ benefit\ for\ people|molkky\ allowance\ benefits\ for\ people|molkky\ allowance\ benefit\ for\ the\ office|molkky\ allowance\ benefits\ for\ the\ office|offers\ molkky\ allowance\ benefit|offers\ molkky\ allowance\ benefits|molkky\ allowance\ benefit\ at\ no\ cost|molkky\ allowance\ benefits\ at\ no\ cost|molkky\ allowance\ benefit\ annually|molkky\ allowance\ benefits\ annually|molkky\ allowance\ benefit\ yearly|molkky\ allowance\ benefits\ yearly|molkky\ allowance\ benefit\ for\ staff\ members|molkky\ allowance\ benefits\ for\ staff\ members|molkky\ allowance\ benefit\ of\ \$75|molkky\ allowance\ benefit\ of\ \$150|molkky\ allowance\ benefit\ of\ \$1000|yearly\ molkky\ allowance\ benefit|yearly\ molkky\ allowance\ benefits|we\ offer\ a\ molkky\ allowance\ benefit|we\ offer\ molkky\ allowance\ benefit|molkky\ allowance\ benefit\ applies|molkky\ allowance\ benefits\ apply|molkky\ allowance\ benefit\ eligibility|molkky\ allowance\ benefits\ eligibility|molkky\ allowance\ benefit\ for\ freelancers|molkky\ allowance\ benefits\ for\ freelancers|molkky\ allowance\ benefit\ for\ gig\ workers|molkky\ allowance\ benefit\ for\ shift\ workers|molkky\ allowance\ benefit\ for\ night\ staff|molkky\ allowance\ benefit\ for\ weekend\ staff|molkky\ allowance\ benefit\ for\ hourly\ staff|molkky\ allowance\ benefit\ for\ managers|molkky\ allowance\ benefit\ for\ directors|molkky\ allowance\ benefit\ for\ drivers|molkky\ allowance\ benefit\ for\ nurses|molkky\ allowance\ benefit\ for\ trainees|molkky\ allowance\ benefit\ for\ part\-time\ workers|molkky\ allowance\ benefits\ for\ part\-time\ workers|molkky\ allowance\ benefit\ for\ full\-time\ workers|molkky\ allowance\ benefits\ for\ full\-time\ workers|molkky\ allowance\ benefit\ for\ our\ contractors|molkky\ allowance\ benefits\ for\ our\ contractors|molkky\ allowance\ benefit\ of\ \$250|molkky\ allowance\ benefit\ of\ \$300|molkky\ allowance\ benefit\ worth\ \$100|molkky\ allowance\ benefit\ worth\ \$500|molkky\ allowance\ benefit\ up\ to\ \$100|molkky\ allowance\ benefits\ up\ to\ \$100|molkky\ allowance\ benefit\ \(monthly\)|molkky\ allowance\ benefits\ \(monthly\)|molkky\ allowance\ benefit\ \(remote\)|molkky\ allowance\ benefit\ \(for\ employees\)|molkky\ allowance\ benefit\ subsidy|molkky\ allowance\ benefit\ discount|molkky\ allowance\ benefit\ voucher|subsidized\ molkky\ allowance\ benefit|subsidized\ molkky\ allowance\ benefits|company\ molkky\ allowance\ benefit|company\ molkky\ allowance\ benefits|molkky\ allowance\ benefit\ –\ program|molkky\ allowance\ benefit\ –\ included|molkky\ allowance\ benefit!!|molkky\ allowance\ benefits!!|molkky\ allowance\ benefit!\?|molkky\ allowance\ benefit\ for\ students|molkky\ allowance\ benefits\ for\ students|molkky\ allowance\ benefit\ for\ learners|molkky\ allowance\ benefits\ for\ learners|molkky\ allowance\ benefit\ for\ pupils|molkky\ allowance\ benefit\ for\ teachers|molkky\ allowance\ benefit\ for\ parents|molkky\ allowance\ benefit\ for\ graduates|molkky\ allowance\ benefit\ for\ alumni|molkky\ allowance\ benefit\ for\ a\ student|student\ molkky\ allowance\ benefit|student\ molkky\ allowance\ benefits|molkky\ allowance\ benefit\ credit|molkky\ allowance\ benefits\ credit|molkky\ allowance\ benefit\ credits|molkky\ allowance\ benefit\ worth\ \$250|molkky\ allowance\ benefits\ worth\ \$250|molkky\ allowance\ benefit\ worth\ \$50|molkky\ allowance\ benefit\ worth\ \$200|molkky\ allowance\ benefit\ worth\ \$75|molkky\ allowance\ benefit\ worth\ \$150|molkky\ allowance\ benefit\ of\ \$500|molkky\ allowance\ benefits\ of\ \$500|molkky\ allowance\ benefit\ up\ to\ \$250|molkky\ allowance\ benefits\ up\ to\ \$250|molkky\ allowance\ benefit\ allowance|molkky\ allowance\ benefits\ allowance|molkky\ allowance\ benefit\ cashback|molkky\ allowance\ benefit\ rebate|molkky\ allowance\ benefit\ refund|molkky\ allowance\ benefit\-programs|molkky\ allowance\ benefits\-programs|molkky\ allowance\ benefit\-plans|molkky\ allowance\ benefit\-packages|molkky\ allowance\ benefit–program|molkky\ allowance\ benefit–programs|molkky\ allowance\ benefit–plan|molkky\ allowance\ benefit–plans|molkky\ allowance\ benefit–package|molkky\ allowance\ benefit–packages|molkky\ allowance\ benefits–program|molkky\ allowance\ benefits–programs|molkky\ allowance\ benefit—program|molkky\ allowance\ benefit—programs|molkky\ allowance\ benefit—plan|molkky\ allowance\ benefit—package|molkky\ allowance\ benefit\ \(staff\)|molkky\ allowance\ benefits\ \(staff\)|molkky\ allowance\ benefit\ \(employees\)|molkky\ allowance\ benefit\ \(team\)|molkky\ allowance\ benefit\ \(all\ staff\)|molkky\ allowance\ benefit\ \(everyone\)|molkky\ allowance\ benefit\ \(for\ staff\)|no\ molkky\ allowance\ benefit|no\ molkky\ allowance\ benefits|molkky\ allowance\ benefit\ policy|molkky\ allowance\ benefits\ policy|molkky\ allowance\ benefit\ policies|molkky\ allowance\ benefits–plan|molkky\ allowance\ benefits–plans|molkky\ allowance\ benefits–package|molkky\ allowance\ benefits–packages|molkky\ allowance\ benefits—program|molkky\ allowance\ benefits—programs|molkky\ allowance\ benefits—plan|molkky\ allowance\ benefits—plans|molkky\ allowance\ benefits—package|molkky\ allowance\ benefits—packages|molkky\ allowance\ benefit—plans|molkky\ allowance\ benefit—packages|molkky\ allowance\ benefit\-perk|molkky\ allowance\ benefit\-perks|molkky\ allowance\ benefits\-perk|molkky\ allowance\ benefit\-scheme|molkky\ allowance\ benefit\-schemes|molkky\ allowance\ benefit\-option|molkky\ allowance\ benefit\-options|molkky\ allowance\ benefit\-policy|molkky\ allowance\ benefit\-policies|molkky\ allowance\ benefit\-entitlement|molkky\ allowance\ benefit\-reimbursement|molkky\ allowance\ benefit\-stipend|molkky\ allowance\ benefit\-allowance|a\ molkky\ allowance\ benefit\ plan|a\ molkky\ allowance\ benefit\ plans|a\ molkky\ allowance\ benefit\ package|a\ molkky\ allowance\ benefit\ packages|a\ molkky\ allowance\ benefits\ plan|a\ molkky\ allowance\ benefits\ package|a\ molkky\ allowance\ benefit\ perk|a\ molkky\ allowance\ benefit\ scheme|a\ molkky\ allowance\ benefit\ policy|the\ molkky\ allowance\ benefit\ plan|the\ molkky\ allowance\ benefit\ package|the\ molkky\ allowance\ benefits\ plan|the\ molkky\ allowance\ benefits\ package|the\ molkky\ allowance\ benefit\ perk|the\ molkky\ allowance\ benefit\ scheme|molkky\ allowance\ benefit\ today|molkky\ allowance\ benefits\ today|molkky\ allowance\ benefit\ now|molkky\ allowance\ benefits\ now|molkky\ allowance\ benefit\ plan\ today|molkky\ allowance\ benefit\ program\ today|molkky\ allowance\ benefit\ of\ \$400|molkky\ allowance\ benefits\ of\ \$400|molkky\ allowance\ benefit\ worth\ \$400|molkky\ allowance\ benefits\ worth\ \$400|molkky\ allowance\ benefit\ up\ to\ \$400|molkky\ allowance\ benefits\ up\ to\ \$400|molkky\ allowance\ benefit\ of\ \$600|molkky\ allowance\ benefits\ of\ \$600|molkky\ allowance\ benefit\ worth\ \$600|molkky\ allowance\ benefits\ worth\ \$600|molkky\ allowance\ benefit\ up\ to\ \$600|molkky\ allowance\ benefits\ up\ to\ \$600|molkky\ allowance\ benefit\ of\ \$800|molkky\ allowance\ benefits\ of\ \$800|molkky\ allowance\ benefit\ worth\ \$800|molkky\ allowance\ benefits\ worth\ \$800|molkky\ allowance\ benefit\ up\ to\ \$800|molkky\ allowance\ benefits\ up\ to\ \$800|molkky\ allowance\ benefit\ for\ dads|molkky\ allowance\ benefits\ for\ dads|molkky\ allowance\ benefit\ for\ fathers|molkky\ allowance\ benefits\ for\ fathers|molkky\ allowance\ benefits\ for\ parents|molkky\ allowance\ benefit\ for\ crew|molkky\ allowance\ benefits\ for\ crew|molkky\ allowance\ benefit\ for\ aides|molkky\ allowance\ benefits\ for\ aides|molkky\ allowance\ benefit\ for\ temps|molkky\ allowance\ benefits\ for\ temps|molkky\ allowance\ benefit\ for\ helpers|molkky\ allowance\ benefits\ for\ helpers|molkky\ allowance\ benefit\ for\ apprentices|molkky\ allowance\ benefits\ for\ apprentices|molkky\ allowance\ benefit\ for\ applicants|molkky\ allowance\ benefits\ for\ applicants|molkky\ allowance\ benefit\ for\ candidates|molkky\ allowance\ benefits\ for\ candidates|molkky\ allowance\ benefit\ for\ executives|molkky\ allowance\ benefits\ for\ executives|molkky\ allowance\ benefit\ bonus|molkky\ allowance\ benefits\ bonus|molkky\ allowance\ benefit\ grant|molkky\ allowance\ benefits\ grant|molkky\ allowance\ benefit\ points|molkky\ allowance\ benefits\ points|molkky\ allowance\ benefit\ reward|molkky\ allowance\ benefits\ reward|molkky\ allowance\ benefit\ coverage|molkky\ allowance\ benefits\ coverage|molkky\ allowance\ benefit\ fund|molkky\ allowance\ benefits\ fund|molkky\ allowance\ benefit\ support|molkky\ allowance\ benefits\ support|additional\ molkky\ allowance\ benefit|additional\ molkky\ allowance\ benefits|extra\ molkky\ allowance\ benefit|extra\ molkky\ allowance\ benefits|molkky\ allowance\ benefit\ \$400|molkky\ allowance\ benefits\ \$400|molkky\ allowance\ benefit\ \$600|molkky\ allowance\ benefits\ \$600|molkky\ allowance\ benefit\ \$800|molkky\ allowance\ benefits\ \$800|molkky\ allowance\ benefit\ \$900|molkky\ allowance\ benefits\ \$900|molkky\ allowance\ benefit\ of\ \$900|molkky\ allowance\ benefits\ of\ \$900|molkky\ allowance\ benefit\ worth\ \$900|molkky\ allowance\ benefits\ worth\ \$900|molkky\ allowance\ benefit\ up\ to\ \$900|molkky\ allowance\ benefits\ up\ to\ \$900|molkky\ allowance\ benefit\ for\ moms|molkky\ allowance\ benefits\ for\ moms|molkky\ allowance\ benefit\ for\ mothers|molkky\ allowance\ benefits\ for\ mothers|molkky\ allowance\ benefit\ for\ kids|molkky\ allowance\ benefits\ for\ kids|molkky\ allowance\ benefit\ for\ children|molkky\ allowance\ benefits\ for\ children|molkky\ allowance\ benefit\ for\ seniors|molkky\ allowance\ benefits\ for\ seniors|molkky\ allowance\ benefit\ for\ retirees|molkky\ allowance\ benefits\ for\ retirees|molkky\ allowance\ benefit\ for\ veterans|molkky\ allowance\ benefits\ for\ veterans|molkky\ allowance\ benefit\ for\ spouses|molkky\ allowance\ benefits\ for\ spouses|molkky\ allowance\ benefit\ for\ partners|molkky\ allowance\ benefits\ for\ partners|molkky\ allowance\ benefit\ for\ families|molkky\ allowance\ benefits\ for\ families|molkky\ allowance\ benefit\ for\ dependents|molkky\ allowance\ benefits\ for\ dependents|molkky\ allowance\ benefit\ card|molkky\ allowance\ benefits\ card|molkky\ allowance\ benefit\ pass|molkky\ allowance\ benefits\ pass|molkky\ allowance\ benefit\ access|molkky\ allowance\ benefits\ access|molkky\ allowance\ benefit\ entry|molkky\ allowance\ benefits\ entry|molkky\ allowance\ benefit\ \$1000|molkky\ allowance\ benefits\ \$1000|molkky\ allowance\ benefit\ worth\ \$1000|molkky\ allowance\ benefits\ worth\ \$1000|molkky\ allowance\ benefit\ up\ to\ \$1000|molkky\ allowance\ benefits\ up\ to\ \$1000|molkky\ allowance\ benefit\ \$125|molkky\ allowance\ benefits\ \$125|molkky\ allowance\ benefit\ \$175|molkky\ allowance\ benefits\ \$175|molkky\ allowance\ benefit\ for\ grandparents|molkky\ allowance\ benefits\ for\ grandparents|molkky\ allowance\ benefit\ for\ toddlers|molkky\ allowance\ benefits\ for\ toddlers|molkky\ allowance\ benefit\ for\ infants|molkky\ allowance\ benefits\ for\ infants|molkky\ allowance\ benefit\ for\ babies|molkky\ allowance\ benefits\ for\ babies|molkky\ allowance\ benefit\ for\ teens|molkky\ allowance\ benefits\ for\ teens|molkky\ allowance\ benefit\ for\ teenagers|molkky\ allowance\ benefits\ for\ teenagers|molkky\ allowance\ benefit\ for\ adults|molkky\ allowance\ benefits\ for\ adults|molkky\ allowance\ benefit\ for\ women|molkky\ allowance\ benefits\ for\ women|molkky\ allowance\ benefit\ for\ men|molkky\ allowance\ benefits\ for\ men|molkky\ allowance\ benefit\ for\ girls|molkky\ allowance\ benefits\ for\ girls|molkky\ allowance\ benefit\ for\ boys|molkky\ allowance\ benefits\ for\ boys|molkky\ allowance\ benefit\ ticket|molkky\ allowance\ benefits\ ticket|molkky\ allowance\ benefits\ voucher|molkky\ allowance\ benefit\ membership|molkky\ allowance\ benefits\ membership|molkky\ allowance\ benefit\ subscription|molkky\ allowance\ benefits\ subscription|molkky\ allowance\ benefit\ \$1500|molkky\ allowance\ benefits\ \$1500|molkky\ allowance\ benefit\ worth\ \$1500|molkky\ allowance\ benefits\ worth\ \$1500|molkky\ allowance\ benefit\ up\ to\ \$1500|molkky\ allowance\ benefits\ up\ to\ \$1500|molkky\ allowance\ benefit\ \$225|molkky\ allowance\ benefits\ \$225|molkky\ allowance\ benefit\ \$275|molkky\ allowance\ benefits\ \$275|molkky\ allowance\ benefit\ is\ included|molkky\ allowance\ benefits\ are\ included|molkky\ allowance\ benefit\ is\ provided|molkky\ allowance\ benefits\ are\ provided|molkky\ allowance\ benefit\ \-\ included|molkky\ allowance\ benefits\ \-\ included|molkky\ allowance\ benefit\ \-\ provided|molkky\ allowance\ benefits\ \-\ provided|a\ monthly\ molkky\ allowance\ benefit|a\ monthly\ molkky\ allowance\ benefits|the\ monthly\ molkky\ allowance\ benefit|molkky\ allowance\ benefit\ per\ month|molkky\ allowance\ benefits\ per\ month|molkky\ allowance\ benefit\ per\ year|molkky\ allowance\ benefits\ per\ year|molkky\ allowance\ benefit\ \(worth\ \$100\)|molkky\ allowance\ benefits\ \(worth\ \$100\)|molkky\ allowance\ benefit\ \&\ more|molkky\ allowance\ benefits\ \&\ more|molkky\ allowance\ benefit\ from\ day\ one|molkky\ allowance\ benefits\ from\ day\ one|molkky\ allowance\ benefit\ for\ every\ employee|molkky\ allowance\ benefits\ for\ every\ employee|molkky\ allowance\ benefit\ for\ each\ employee|molkky\ allowance\ benefits\ for\ each\ employee|molkky\ allowance\ benefit\ for\ every\ worker|molkky\ allowance\ benefits\ for\ every\ worker|molkky\ allowance\ benefit\ for\ each\ worker|molkky\ allowance\ benefits\ for\ each\ worker|molkky\ allowance\ benefit\ for\ employee|molkky\ allowance\ benefits\ for\ employee|molkky\ allowance\ benefit\ for\ worker|molkky\ allowance\ benefits\ for\ worker|molkky\ allowance\ benefit\ for\ all\ the\ staff|molkky\ allowance\ benefits\ for\ all\ the\ staff|molkky\ allowance\ benefit\ for\ all\ the\ employees|molkky\ allowance\ benefits\ for\ all\ the\ employees|molkky\ allowance\ benefit\ perks|molkky\ allowance\ benefits\ perks|molkky\ allowance\ benefit\ weekly|molkky\ allowance\ benefits\ weekly|molkky\ allowance\ benefit\ \$700|molkky\ allowance\ benefits\ \$700|molkky\ allowance\ benefit\ \$500|molkky\ allowance\ benefits\ \$500|molkky\ allowance\ benefit\ worth\ \$950|molkky\ allowance\ benefits\ worth\ \$950|molkky\ allowance\ benefit\ worth\ \$700|molkky\ allowance\ benefits\ worth\ \$700|molkky\ allowance\ benefit\ up\ to\ \$700|molkky\ allowance\ benefits\ up\ to\ \$700|molkky\ allowance\ benefit\ for\ sons|molkky\ allowance\ benefits\ for\ sons|molkky\ allowance\ benefit\ for\ daughters|molkky\ allowance\ benefits\ for\ daughters|molkky\ allowance\ benefit\ for\ siblings|molkky\ allowance\ benefits\ for\ siblings|molkky\ allowance\ benefit\ for\ brothers|molkky\ allowance\ benefits\ for\ brothers|molkky\ allowance\ benefit\ for\ sisters|molkky\ allowance\ benefits\ for\ sisters|molkky\ allowance\ benefit\ for\ husbands|molkky\ allowance\ benefits\ for\ husbands|molkky\ allowance\ benefit\ for\ wives|molkky\ allowance\ benefits\ for\ wives|molkky\ allowance\ benefit\ for\ grandchildren|molkky\ allowance\ benefits\ for\ grandchildren|molkky\ allowance\ benefit\ for\ nieces|molkky\ allowance\ benefits\ for\ nieces|molkky\ allowance\ benefit\ for\ nephews|molkky\ allowance\ benefits\ for\ nephews|molkky\ allowance\ benefit\ for\ uncles|molkky\ allowance\ benefits\ for\ uncles|molkky\ allowance\ benefit\ for\ aunts|molkky\ allowance\ benefits\ for\ aunts|molkky\ allowance\ benefit\ for\ cousins|molkky\ allowance\ benefits\ for\ cousins|molkky\ allowance\ benefit\ wallet|molkky\ allowance\ benefits\ wallet|molkky\ allowance\ benefit\ gift|molkky\ allowance\ benefits\ gift|molkky\ allowance\ benefit\ coupon|molkky\ allowance\ benefits\ coupon|molkky\ allowance\ benefit\ deal|molkky\ allowance\ benefits\ deal|molkky\ allowance\ benefit\ credit\ card|molkky\ allowance\ benefits\ credit\ card|molkky\ allowance\ benefit\ gift\ card|molkky\ allowance\ benefits\ gift\ card|molkky\ allowance\ benefit\ \$2000|molkky\ allowance\ benefits\ \$2000|molkky\ allowance\ benefit\ worth\ \$2000|molkky\ allowance\ benefits\ worth\ \$2000|molkky\ allowance\ benefit\ up\ to\ \$2000|molkky\ allowance\ benefits\ up\ to\ \$2000|molkky\ allowance\ benefit\ \$325|molkky\ allowance\ benefits\ \$325|molkky\ allowance\ benefit\ \$375|molkky\ allowance\ benefits\ \$375|molkky\ allowance\ benefit…|molkky\ allowance\ benefits…|molkky\ allowance\ benefit\ …|molkky\ allowance\ benefits\ …|molkky\ allowance\ benefit\-|molkky\ allowance\ benefits\-|molkky\ allowance\ benefit\ \-|molkky\ allowance\ benefits\ \-|molkky\ allowance\ benefit–|molkky\ allowance\ benefits–|molkky\ allowance\ benefit—|molkky\ allowance\ benefits—|molkky\ allowance\ benefit\ wallet\ for\ employees|molkky\ allowance\ benefits\ wallet\ for\ employees|molkky\ allowance\ benefit\ wallet\ for\ staff|molkky\ allowance\ benefits\ wallet\ for\ staff|molkky\ allowance\ benefit\ for\ in\-laws|molkky\ allowance\ benefits\ for\ in\-laws|molkky\ allowance\ benefit\ for\ stepchildren|molkky\ allowance\ benefits\ for\ stepchildren|molkky\ allowance\ benefit\ for\ stepkids|molkky\ allowance\ benefits\ for\ stepkids|molkky\ allowance\ benefit\ for\ foster\ children|molkky\ allowance\ benefits\ for\ foster\ children|molkky\ allowance\ benefit\ for\ adopted\ children|molkky\ allowance\ benefits\ for\ adopted\ children|molkky\ allowance\ benefit\ for\ godchildren|molkky\ allowance\ benefits\ for\ godchildren|molkky\ allowance\ benefit\ for\ grandsons|molkky\ allowance\ benefits\ for\ grandsons|molkky\ allowance\ benefit\ for\ granddaughters|molkky\ allowance\ benefits\ for\ granddaughters|molkky\ allowance\ benefit\ for\ great\-grandchildren|molkky\ allowance\ benefits\ for\ great\-grandchildren|molkky\ allowance\ benefit\ for\ parents\-in\-law|molkky\ allowance\ benefits\ for\ parents\-in\-law|molkky\ allowance\ benefit\ for\ mothers\-in\-law|molkky\ allowance\ benefits\ for\ mothers\-in\-law|molkky\ allowance\ benefit\ for\ fathers\-in\-law|molkky\ allowance\ benefits\ for\ fathers\-in\-law|molkky\ allowance\ benefit\ for\ sisters\-in\-law|molkky\ allowance\ benefits\ for\ sisters\-in\-law|molkky\ allowance\ benefit\ for\ brothers\-in\-law|molkky\ allowance\ benefits\ for\ brothers\-in\-law|molkky\ allowance\ benefit\ check|molkky\ allowance\ benefits\ check|molkky\ allowance\ benefit\ payout|molkky\ allowance\ benefits\ payout|molkky\ allowance\ benefit\ app|molkky\ allowance\ benefits\ app|molkky\ allowance\ benefit\ portal|molkky\ allowance\ benefits\ portal|molkky\ allowance\ benefit\ account|molkky\ allowance\ benefits\ account|molkky\ allowance\ benefit\ balance|molkky\ allowance\ benefits\ balance|molkky\ allowance\ benefit\ \$2500|molkky\ allowance\ benefits\ \$2500|molkky\ allowance\ benefit\ worth\ \$2500|molkky\ allowance\ benefits\ worth\ \$2500|molkky\ allowance\ benefit\ up\ to\ \$2500|molkky\ allowance\ benefits\ up\ to\ \$2500|molkky\ allowance\ benefit\ \$100|molkky\ allowance\ benefits\ \$100|molkky\ allowance\ benefit\ \$425|molkky\ allowance\ benefits\ \$425|molkky\ allowance\ benefit\ \$475|molkky\ allowance\ benefits\ \$475|molkky\ allowance\ benefit\ each\ month|molkky\ allowance\ benefits\ each\ month|molkky\ allowance\ benefit\ every\ month|molkky\ allowance\ benefits\ every\ month|molkky\ allowance\ benefit\ each\ year|molkky\ allowance\ benefits\ each\ year|molkky\ allowance\ benefit\ every\ year|molkky\ allowance\ benefits\ every\ year|molkky\ allowance\ benefit\ each\ week|molkky\ allowance\ benefits\ each\ week|molkky\ allowance\ benefit\ every\ week|molkky\ allowance\ benefits\ every\ week|molkky\ allowance\ benefit\ each\ day|molkky\ allowance\ benefits\ each\ day|molkky\ allowance\ benefit\ every\ day|molkky\ allowance\ benefits\ every\ day|molkky\ allowance\ benefit\ per\ week|molkky\ allowance\ benefits\ per\ week|molkky\ allowance\ benefit\ per\ day|molkky\ allowance\ benefits\ per\ day|molkky\ allowance\ benefit;|molkky\ allowance\ benefits;|molkky\ allowance\ benefit,|molkky\ allowance\ benefits,|molkky\ allowance\ benefit\ check\ for\ employees|molkky\ allowance\ benefits\ check\ for\ employees|molkky\ allowance\ benefit\ account\ for\ staff|molkky\ allowance\ benefits\ account\ for\ staff|free\ molkky\ allowance\ benefits\ for\ all\ staff|free\ molkky\ allowance\ benefit\ for\ all\ employees|free\ molkky\ allowance\ benefits\ for\ all\ employees|free\ molkky\ allowance\ benefits\ for\ team|free\ molkky\ allowance\ benefit\ for\ volunteers|free\ molkky\ allowance\ benefits\ for\ volunteers|free\ molkky\ allowance\ benefit\ for\ workers|free\ molkky\ allowance\ benefits\ for\ workers|free\ molkky\ allowance\ benefit\ for\ everyone|free\ molkky\ allowance\ benefits\ for\ everyone|free\ molkky\ allowance\ benefit\ for\ team\ members|free\ molkky\ allowance\ benefits\ for\ team\ members|free\ molkky\ allowance\ benefit\ for\ colleagues|free\ molkky\ allowance\ benefits\ for\ colleagues|includes\ molkky\ allowance\ benefit\ for\ staff|includes\ molkky\ allowance\ benefits\ for\ staff|includes\ molkky\ allowance\ benefit\ for\ employees|includes\ molkky\ allowance\ benefits\ for\ employees|includes\ molkky\ allowance\ benefit\ for\ all\ staff|includes\ molkky\ allowance\ benefits\ for\ all\ staff|includes\ molkky\ allowance\ benefit\ for\ all\ employees|includes\ molkky\ allowance\ benefits\ for\ all\ employees|includes\ molkky\ allowance\ benefit\ for\ team|includes\ molkky\ allowance\ benefits\ for\ team|includes\ molkky\ allowance\ benefit\ for\ volunteers|includes\ molkky\ allowance\ benefits\ for\ volunteers|includes\ molkky\ allowance\ benefit\ for\ workers|includes\ molkky\ allowance\ benefits\ for\ workers|includes\ molkky\ allowance\ benefit\ for\ everyone|includes\ molkky\ allowance\ benefits\ for\ everyone|includes\ molkky\ allowance\ benefit\ for\ team\ members|includes\ molkky\ allowance\ benefits\ for\ team\ members|includes\ molkky\ allowance\ benefit\ for\ colleagues|includes\ molkky\ allowance\ benefits\ for\ colleagues|with\ molkky\ allowance\ benefit\ for\ staff|with\ molkky\ allowance\ benefits\ for\ staff|with\ molkky\ allowance\ benefit\ for\ employees|with\ molkky\ allowance\ benefits\ for\ employees|with\ molkky\ allowance\ benefit\ for\ all\ staff|with\ molkky\ allowance\ benefits\ for\ all\ staff|with\ molkky\ allowance\ benefit\ for\ all\ employees|with\ molkky\ allowance\ benefits\ for\ all\ employees|with\ molkky\ allowance\ benefit\ for\ team|with\ molkky\ allowance\ benefits\ for\ team|with\ molkky\ allowance\ benefit\ for\ volunteers|with\ molkky\ allowance\ benefits\ for\ volunteers|with\ molkky\ allowance\ benefit\ for\ workers|with\ molkky\ allowance\ benefits\ for\ workers|with\ molkky\ allowance\ benefit\ for\ everyone|with\ molkky\ allowance\ benefits\ for\ everyone|with\ molkky\ allowance\ benefit\ for\ team\ members|with\ molkky\ allowance\ benefits\ for\ team\ members|with\ molkky\ allowance\ benefit\ for\ colleagues|with\ molkky\ allowance\ benefits\ for\ colleagues|our\ molkky\ allowance\ benefits\ for\ employees|our\ molkky\ allowance\ benefit\ for\ all\ staff|our\ molkky\ allowance\ benefits\ for\ all\ staff|our\ molkky\ allowance\ benefit\ for\ all\ employees|our\ molkky\ allowance\ benefits\ for\ all\ employees|our\ molkky\ allowance\ benefits\ for\ team|our\ molkky\ allowance\ benefit\ for\ volunteers|our\ molkky\ allowance\ benefits\ for\ volunteers|our\ molkky\ allowance\ benefit\ for\ workers|our\ molkky\ allowance\ benefits\ for\ workers|our\ molkky\ allowance\ benefit\ for\ everyone|our\ molkky\ allowance\ benefits\ for\ everyone|our\ molkky\ allowance\ benefit\ for\ team\ members|our\ molkky\ allowance\ benefits\ for\ team\ members|our\ molkky\ allowance\ benefit\ for\ colleagues|our\ molkky\ allowance\ benefits\ for\ colleagues|your\ molkky\ allowance\ benefits\ for\ staff|your\ molkky\ allowance\ benefit\ for\ employees|your\ molkky\ allowance\ benefits\ for\ employees|your\ molkky\ allowance\ benefit\ for\ all\ staff|your\ molkky\ allowance\ benefits\ for\ all\ staff|your\ molkky\ allowance\ benefit\ for\ all\ employees|your\ molkky\ allowance\ benefits\ for\ all\ employees|your\ molkky\ allowance\ benefit\ for\ team|your\ molkky\ allowance\ benefits\ for\ team|your\ molkky\ allowance\ benefit\ for\ volunteers|your\ molkky\ allowance\ benefits\ for\ volunteers|your\ molkky\ allowance\ benefit\ for\ workers|your\ molkky\ allowance\ benefits\ for\ workers|your\ molkky\ allowance\ benefit\ for\ everyone|your\ molkky\ allowance\ benefits\ for\ everyone|your\ molkky\ allowance\ benefit\ for\ team\ members|your\ molkky\ allowance\ benefits\ for\ team\ members|your\ molkky\ allowance\ benefit\ for\ colleagues|your\ molkky\ allowance\ benefits\ for\ colleagues|molkky\ allowance\ benefit\ for\ widows|molkky\ allowance\ benefits\ for\ widows|molkky\ allowance\ benefit\ for\ widowers|molkky\ allowance\ benefits\ for\ widowers|molkky\ allowance\ benefit\ for\ orphans|molkky\ allowance\ benefits\ for\ orphans|molkky\ allowance\ benefit\ for\ foster\ parents|molkky\ allowance\ benefits\ for\ foster\ parents|molkky\ allowance\ benefit\ for\ single\ parents|molkky\ allowance\ benefits\ for\ single\ parents|molkky\ allowance\ benefit\ for\ new\ parents|molkky\ allowance\ benefits\ for\ new\ parents|molkky\ allowance\ benefit\ for\ expecting\ mothers|molkky\ allowance\ benefits\ for\ expecting\ mothers|molkky\ allowance\ benefit\ for\ pregnant\ women|molkky\ allowance\ benefits\ for\ pregnant\ women|molkky\ allowance\ benefit\ helpline|molkky\ allowance\ benefits\ helpline|molkky\ allowance\ benefit\ hotline|molkky\ allowance\ benefits\ hotline|molkky\ allowance\ benefit\ center|molkky\ allowance\ benefits\ center|molkky\ allowance\ benefit\ centre|molkky\ allowance\ benefits\ centre|molkky\ allowance\ benefit\ office|molkky\ allowance\ benefits\ office|molkky\ allowance\ benefit\ desk|molkky\ allowance\ benefits\ desk|molkky\ allowance\ benefit\ line|molkky\ allowance\ benefits\ line|molkky\ allowance\ benefit\ \$3000|molkky\ allowance\ benefits\ \$3000|molkky\ allowance\ benefit\ worth\ \$3000|molkky\ allowance\ benefits\ worth\ \$3000|molkky\ allowance\ benefit\ up\ to\ \$3000|molkky\ allowance\ benefits\ up\ to\ \$3000|molkky\ allowance\ benefit\ \$525|molkky\ allowance\ benefits\ \$525|molkky\ allowance\ benefit\ \$575|molkky\ allowance\ benefits\ \$575|molkky\ allowance\ benefit\ twice\ a\ month|molkky\ allowance\ benefits\ twice\ a\ month|molkky\ allowance\ benefit\ twice\ a\ year|molkky\ allowance\ benefits\ twice\ a\ year|molkky\ allowance\ benefit\ once\ a\ month|molkky\ allowance\ benefits\ once\ a\ month|molkky\ allowance\ benefit\ once\ a\ year|molkky\ allowance\ benefits\ once\ a\ year|molkky\ allowance\ benefit\.\.|molkky\ allowance\ benefits\.\.|free\ molkky\-allowance\ benefit|free\ molkky\-allowance\ benefits|includes\ molkky\-allowance\ benefit|includes\ molkky\-allowance\ benefits|with\ molkky\-allowance\ benefit|with\ molkky\-allowance\ benefits|our\ molkky\-allowance\ benefit|our\ molkky\-allowance\ benefits|your\ molkky\-allowance\ benefit|your\ molkky\-allowance\ benefits|a\ molkky\-allowance\ benefits|the\ molkky\-allowance\ benefit|monthly\ molkky\-allowance\ benefit|monthly\ molkky\-allowance\ benefits|annual\ molkky\-allowance\ benefit|annual\ molkky\-allowance\ benefits|generous\ molkky\-allowance\ benefit|generous\ molkky\-allowance\ benefits|paid\ molkky\-allowance\ benefit|paid\ molkky\-allowance\ benefits|molkky\-allowance\ benefits\ for\ employees|molkky\-allowance\ benefits\ for\ all\ staff|molkky\-allowance\ benefits\ for\ all\ employees|molkky\-allowance\ benefits\ for\ team|molkky\-allowance\ benefit\ for\ volunteers|molkky\-allowance\ benefits\ for\ volunteers|molkky\-allowance\ benefit\ for\ workers|molkky\-allowance\ benefits\ for\ workers|molkky\-allowance\ benefit\ for\ everyone|molkky\-allowance\ benefits\ for\ everyone|molkky\-allowance\ benefit\ for\ team\ members|molkky\-allowance\ benefits\ for\ team\ members|molkky\-allowance\ benefit\ for\ colleagues|molkky\-allowance\ benefits\ for\ colleagues|molkky\-allowance\ benefit\ for\ contractors|molkky\-allowance\ benefits\ for\ contractors|molkky\-allowance\ benefit\ for\ interns|molkky\-allowance\ benefits\ for\ interns|molkky\-allowance\ benefit\ package|molkky\-allowance\ benefits\ package|molkky\-allowance\ benefit\ scheme|molkky\-allowance\ benefits\ scheme|molkky\-allowance\ benefit\ policy|molkky\-allowance\ benefits\ policy|molkky\-allowance\ benefit\ perk|molkky\-allowance\ benefits\ perk|molkky\-allowance\ benefit\ options|molkky\-allowance\ benefits\ options|molkky\ allowance\ benefit\ \$3500|molkky\ allowance\ benefits\ \$3500|molkky\ allowance\ benefit\ worth\ \$3500|molkky\ allowance\ benefits\ worth\ \$3500|molkky\ allowance\ benefit\ up\ to\ \$3500|molkky\ allowance\ benefits\ up\ to\ \$3500|molkky\ allowance\ benefit\ \$625|molkky\ allowance\ benefits\ \$625|molkky\ allowance\ benefit\ \$675|molkky\ allowance\ benefits\ \$675|molkky\ allowance\ benefit\ for\ stepparents|molkky\ allowance\ benefits\ for\ stepparents|molkky\ allowance\ benefit\ for\ stepmothers|molkky\ allowance\ benefits\ for\ stepmothers|molkky\ allowance\ benefit\ for\ stepfathers|molkky\ allowance\ benefits\ for\ stepfathers|molkky\ allowance\ benefit\ for\ godparents|molkky\ allowance\ benefits\ for\ godparents|molkky\ allowance\ benefit\ for\ godmothers|molkky\ allowance\ benefits\ for\ godmothers|molkky\ allowance\ benefit\ for\ godfathers|molkky\ allowance\ benefits\ for\ godfathers|molkky\ allowance\ benefit\ for\ boyfriends|molkky\ allowance\ benefits\ for\ boyfriends|molkky\ allowance\ benefit\ for\ girlfriends|molkky\ allowance\ benefits\ for\ girlfriends|molkky\ allowance\ benefit\ marketplace|molkky\ allowance\ benefits\ marketplace|molkky\ allowance\ benefit\ store|molkky\ allowance\ benefits\ store|molkky\ allowance\ benefit\ shop|molkky\ allowance\ benefits\ shop|molkky\ allowance\ benefit\ catalog|molkky\ allowance\ benefits\ catalog|molkky\ allowance\ benefit\ catalogue|molkky\ allowance\ benefits\ catalogue|molkky\ allowance\ benefit\ directory|molkky\ allowance\ benefits\ directory|molkky\ allowance\ benefit\ guide|molkky\ allowance\ benefits\ guide|molkky\ allowance\ benefit\ handbook|molkky\ allowance\ benefits\ handbook|molkky\ allowance\ benefit\ every\ other\ month|molkky\ allowance\ benefits\ every\ other\ month|molkky\ allowance\ benefit\ every\ other\ year|molkky\ allowance\ benefits\ every\ other\ year|molkky\ allowance\ benefit\ every\ other\ week|molkky\ allowance\ benefits\ every\ other\ week|molkky\ allowance\ benefit\ twice\ weekly|molkky\ allowance\ benefits\ twice\ weekly|molkky\ allowance\ benefit\ twice\ monthly|molkky\ allowance\ benefits\ twice\ monthly|molkky\ allowance\ benefit\ twice\ yearly|molkky\ allowance\ benefits\ twice\ yearly|molkky\ allowance\ benefit\ once\ weekly|molkky\ allowance\ benefits\ once\ weekly|molkky\ allowance\ benefits\.\.\.|"molkky\ allowance\ benefit"|"molkky\ allowance\ benefits"|'molkky\ allowance\ benefit'|'molkky\ allowance\ benefits'|“molkky\ allowance\ benefit”|“molkky\ allowance\ benefits”|‘molkky\ allowance\ benefit’|‘molkky\ allowance\ benefits’|\[molkky\ allowance\ benefit\]|\[molkky\ allowance\ benefits\]|\{molkky\ allowance\ benefit\}|\{molkky\ allowance\ benefits\}|«molkky\ allowance\ benefit»|«molkky\ allowance\ benefits»|\(molkky\ allowance\ benefit|\(molkky\ allowance\ benefits|\[molkky\ allowance\ benefit|\[molkky\ allowance\ benefits|molkky​\ allowance\ benefit|molkky​\ allowance\ benefits|molkky\ allowance\ bene​fit|molkky\ allowance\ bene​fits|molkky‌\ allowance\ benefit|molkky‌\ allowance\ benefits|molkky\ allowance\ bene‌fit|molkky\ allowance\ bene‌fits|molkky‍\ allowance\ benefit|molkky‍\ allowance\ benefits|molkky\ allowance\ bene‍fit|molkky\ allowance\ bene‍fits|molkky­\ allowance\ benefit|molkky­\ allowance\ benefits|molkky\ allowance\ bene­fit|molkky\ allowance\ bene­fits|molkky⁠\ allowance\ benefit|molkky⁠\ allowance\ benefits|molkky\ allowance\ bene⁠fit|molkky\ allowance\ bene⁠fits|molkky﻿\ allowance\ benefit|molkky﻿\ allowance\ benefits|molkky\ allowance\ bene﻿fit|molkky\ allowance\ bene﻿fits|molkky\ allowance\ benefit\ \&\ perks|molkky\ allowance\ benefits\ \&\ perks|molkky\ allowance\ benefit\ \+\ perks|molkky\ allowance\ benefits\ \+\ perks|molkky\ allowance\ benefit\ \&\ benefits|molkky\ allowance\ benefits\ \&\ benefits|molkky\ allowance\ benefit\ \+\ benefits|molkky\ allowance\ benefits\ \+\ benefits|molkky\ allowance\ benefit\ \&\ extras|molkky\ allowance\ benefits\ \&\ extras|molkky\ allowance\ benefit\ \+\ extras|molkky\ allowance\ benefits\ \+\ extras|plus\ molkky\ allowance\ benefit|plus\ molkky\ allowance\ benefits|plus\ molkky\ allowance\ benefit\ program|plus\ molkky\ allowance\ benefits\ program|also\ molkky\ allowance\ benefit|also\ molkky\ allowance\ benefits|also\ molkky\ allowance\ benefit\ program|also\ molkky\ allowance\ benefits\ program|our\ molkky\ allowance\ benefit\ scheme|our\ molkky\ allowance\ benefits\ scheme|our\ molkky\ allowance\ benefit\ perk|our\ molkky\ allowance\ benefits\ perk|your\ molkky\ allowance\ benefits\ program|your\ molkky\ allowance\ benefits\ plan|your\ molkky\ allowance\ benefit\ package|your\ molkky\ allowance\ benefits\ package|your\ molkky\ allowance\ benefit\ scheme|your\ molkky\ allowance\ benefits\ scheme|your\ molkky\ allowance\ benefit\ perk|your\ molkky\ allowance\ benefits\ perk|the\ molkky\ allowance\ benefits\ program|the\ molkky\ allowance\ benefits\ scheme|the\ molkky\ allowance\ benefits\ perk|a\ molkky\ allowance\ benefits\ scheme|a\ molkky\ allowance\ benefits\ perk|free\ molkky\ allowance\ benefit\ package|free\ molkky\ allowance\ benefits\ package|free\ molkky\ allowance\ benefit\ scheme|free\ molkky\ allowance\ benefits\ scheme|free\ molkky\ allowance\ benefit\ perk|free\ molkky\ allowance\ benefits\ perk|staff\ molkky\ allowance\ benefits\ program|staff\ molkky\ allowance\ benefit\ plan|staff\ molkky\ allowance\ benefits\ plan|staff\ molkky\ allowance\ benefit\ package|staff\ molkky\ allowance\ benefits\ package|staff\ molkky\ allowance\ benefit\ scheme|staff\ molkky\ allowance\ benefits\ scheme|staff\ molkky\ allowance\ benefit\ perk|staff\ molkky\ allowance\ benefits\ perk|employee\ molkky\ allowance\ benefits\ plan|employee\ molkky\ allowance\ benefit\ package|employee\ molkky\ allowance\ benefits\ package|employee\ molkky\ allowance\ benefit\ scheme|employee\ molkky\ allowance\ benefits\ scheme|employee\ molkky\ allowance\ benefit\ perk|employee\ molkky\ allowance\ benefits\ perk|monthly\ molkky\ allowance\ benefit\ scheme|monthly\ molkky\ allowance\ benefits\ scheme|monthly\ molkky\ allowance\ benefit\ perk|monthly\ molkky\ allowance\ benefits\ perk|annual\ molkky\ allowance\ benefits\ program|annual\ molkky\ allowance\ benefits\ plan|annual\ molkky\ allowance\ benefits\ package|annual\ molkky\ allowance\ benefit\ scheme|annual\ molkky\ allowance\ benefits\ scheme|annual\ molkky\ allowance\ benefit\ perk|annual\ molkky\ allowance\ benefits\ perk|generous\ molkky\ allowance\ benefits\ plan|generous\ molkky\ allowance\ benefits\ package|generous\ molkky\ allowance\ benefit\ scheme|generous\ molkky\ allowance\ benefits\ scheme|generous\ molkky\ allowance\ benefit\ perk|generous\ molkky\ allowance\ benefits\ perk|paid\ molkky\ allowance\ benefit\ program|paid\ molkky\ allowance\ benefits\ program|paid\ molkky\ allowance\ benefit\ plan|paid\ molkky\ allowance\ benefits\ plan|paid\ molkky\ allowance\ benefit\ package|paid\ molkky\ allowance\ benefits\ package|paid\ molkky\ allowance\ benefit\ scheme|paid\ molkky\ allowance\ benefits\ scheme|paid\ molkky\ allowance\ benefit\ perk|paid\ molkky\ allowance\ benefits\ perk|includes\ molkky\ allowance\ benefit\ program|includes\ molkky\ allowance\ benefits\ program|includes\ molkky\ allowance\ benefit\ plan|includes\ molkky\ allowance\ benefits\ plan|includes\ molkky\ allowance\ benefit\ package|includes\ molkky\ allowance\ benefits\ package|includes\ molkky\ allowance\ benefit\ scheme|includes\ molkky\ allowance\ benefits\ scheme|includes\ molkky\ allowance\ benefit\ perk|includes\ molkky\ allowance\ benefits\ perk|with\ molkky\ allowance\ benefit\ program|with\ molkky\ allowance\ benefits\ program|with\ molkky\ allowance\ benefit\ plan|with\ molkky\ allowance\ benefits\ plan|with\ molkky\ allowance\ benefit\ package|with\ molkky\ allowance\ benefits\ package|with\ molkky\ allowance\ benefit\ scheme|with\ molkky\ allowance\ benefits\ scheme|with\ molkky\ allowance\ benefit\ perk|with\ molkky\ allowance\ benefits\ perk|molkky\ allowance\ benefit\ for\ fiances|molkky\ allowance\ benefits\ for\ fiances|molkky\ allowance\ benefit\ for\ fiancees|molkky\ allowance\ benefits\ for\ fiancees|molkky\ allowance\ benefit\ for\ roommates|molkky\ allowance\ benefits\ for\ roommates|molkky\ allowance\ benefit\ for\ housemates|molkky\ allowance\ benefits\ for\ housemates|molkky\ allowance\ benefit\ for\ neighbors|molkky\ allowance\ benefits\ for\ neighbors|molkky\ allowance\ benefit\ for\ neighbours|molkky\ allowance\ benefits\ for\ neighbours|molkky\ allowance\ benefit\ for\ guests|molkky\ allowance\ benefits\ for\ guests|molkky\ allowance\ benefit\ for\ visitors|molkky\ allowance\ benefits\ for\ visitors|molkky\ allowance\ benefit\ lounge|molkky\ allowance\ benefits\ lounge|molkky\ allowance\ benefit\ room|molkky\ allowance\ benefits\ room|molkky\ allowance\ benefit\ space|molkky\ allowance\ benefits\ space|molkky\ allowance\ benefit\ area|molkky\ allowance\ benefits\ area|molkky\ allowance\ benefit\ zone|molkky\ allowance\ benefits\ zone|molkky\ allowance\ benefit\ corner|molkky\ allowance\ benefits\ corner|molkky\ allowance\ benefit\ hub|molkky\ allowance\ benefits\ hub|molkky\ allowance\ benefit\ club|molkky\ allowance\ benefits\ club|molkky\ allowance\ benefit\ \$4000|molkky\ allowance\ benefits\ \$4000|molkky\ allowance\ benefit\ worth\ \$4000|molkky\ allowance\ benefits\ worth\ \$4000|molkky\ allowance\ benefit\ up\ to\ \$4000|molkky\ allowance\ benefits\ up\ to\ \$4000|molkky\ allowance\ benefit\ \$725|molkky\ allowance\ benefits\ \$725|molkky\ allowance\ benefit\ \$775|molkky\ allowance\ benefits\ \$775|molkky\ allowance\ benefit\ every\ fortnight|molkky\ allowance\ benefits\ every\ fortnight|molkky\ allowance\ benefit\ fortnightly|molkky\ allowance\ benefits\ fortnightly|molkky\ allowance\ benefit\ biweekly|molkky\ allowance\ benefits\ biweekly|molkky\ allowance\ benefit\ every\ two\ weeks|molkky\ allowance\ benefits\ every\ two\ weeks|molkky\ allowance\ benefit\ every\ two\ months|molkky\ allowance\ benefits\ every\ two\ months|molkky\ allowance\ benefit\~|molkky\ allowance\ benefits\~|molkky\ allowance\ benefit\*|molkky\ allowance\ benefits\*|molkky\ allowance\ benefit\ for\ landlords|molkky\ allowance\ benefits\ for\ landlords|molkky\ allowance\ benefit\ for\ landladies|molkky\ allowance\ benefits\ for\ landladies|molkky\ allowance\ benefit\ for\ tenants|molkky\ allowance\ benefits\ for\ tenants|molkky\ allowance\ benefit\ for\ renters|molkky\ allowance\ benefits\ for\ renters|molkky\ allowance\ benefit\ for\ homeowners|molkky\ allowance\ benefits\ for\ homeowners|molkky\ allowance\ benefit\ for\ residents|molkky\ allowance\ benefits\ for\ residents|molkky\ allowance\ benefit\ for\ occupants|molkky\ allowance\ benefits\ for\ occupants|molkky\ allowance\ benefit\ for\ dwellers|molkky\ allowance\ benefits\ for\ dwellers|molkky\ allowance\ benefit\ for\ lodgers|molkky\ allowance\ benefits\ for\ lodgers|molkky\ allowance\ benefit\ for\ boarders|molkky\ allowance\ benefits\ for\ boarders|molkky\ allowance\ benefit\ arena|molkky\ allowance\ benefits\ arena|molkky\ allowance\ benefit\ stadium|molkky\ allowance\ benefits\ stadium|molkky\ allowance\ benefit\ venue|molkky\ allowance\ benefits\ venue|molkky\ allowance\ benefit\ campus|molkky\ allowance\ benefits\ campus|molkky\ allowance\ benefit\ facility|molkky\ allowance\ benefits\ facility|molkky\ allowance\ benefit\ complex|molkky\ allowance\ benefits\ complex|molkky\ allowance\ benefit\ pavilion|molkky\ allowance\ benefits\ pavilion|molkky\ allowance\ benefit\ terrace|molkky\ allowance\ benefits\ terrace|molkky\ allowance\ benefit\ balcony|molkky\ allowance\ benefits\ balcony|molkky\ allowance\ benefit\ deck|molkky\ allowance\ benefits\ deck|molkky\ allowance\ benefit\ patio|molkky\ allowance\ benefits\ patio|molkky\ allowance\ benefit\ \$4500|molkky\ allowance\ benefits\ \$4500|molkky\ allowance\ benefit\ worth\ \$4500|molkky\ allowance\ benefits\ worth\ \$4500|molkky\ allowance\ benefit\ up\ to\ \$4500|molkky\ allowance\ benefits\ up\ to\ \$4500|molkky\ allowance\ benefit\ \$825|molkky\ allowance\ benefits\ \$825|molkky\ allowance\ benefit\ \$875|molkky\ allowance\ benefits\ \$875|molkky\ allowance\ benefit\ each\ quarter|molkky\ allowance\ benefits\ each\ quarter|molkky\ allowance\ benefit\ per\ quarter|molkky\ allowance\ benefits\ per\ quarter|molkky\ allowance\ benefit\ every\ semester|molkky\ allowance\ benefits\ every\ semester|molkky\ allowance\ benefit\ each\ semester|molkky\ allowance\ benefits\ each\ semester|molkky\ allowance\ benefit\ per\ semester|molkky\ allowance\ benefits\ per\ semester|molkky\ allowance\ benefit\ every\ trimester|molkky\ allowance\ benefits\ every\ trimester|molkky\ allowance\ benefit\^|molkky\ allowance\ benefits\^|molkky\ allowance\ benefit\#|molkky\ allowance\ benefits\#|molkky\ allowance\ benefit@|molkky\ allowance\ benefits@|•molkky\ allowance\ benefit|•molkky\ allowance\ benefits|\*\ molkky\ allowance\ benefit|\*\ molkky\ allowance\ benefits|>\ molkky\ allowance\ benefit|>\ molkky\ allowance\ benefits|—\ molkky\ allowance\ benefit|—\ molkky\ allowance\ benefits|–\ molkky\ allowance\ benefit|–\ molkky\ allowance\ benefits|enjoy\ molkky\ allowance\ benefit|enjoy\ molkky\ allowance\ benefits|enjoy\ molkky\ allowance\ benefit\ program|enjoy\ molkky\ allowance\ benefits\ program|get\ molkky\ allowance\ benefit|get\ molkky\ allowance\ benefits|get\ molkky\ allowance\ benefit\ program|get\ molkky\ allowance\ benefits\ program|receive\ molkky\ allowance\ benefit|receive\ molkky\ allowance\ benefits|receive\ molkky\ allowance\ benefit\ program|receive\ molkky\ allowance\ benefits\ program|offering\ molkky\ allowance\ benefit|offering\ molkky\ allowance\ benefits|offering\ molkky\ allowance\ benefit\ program|offering\ molkky\ allowance\ benefits\ program|providing\ molkky\ allowance\ benefit|providing\ molkky\ allowance\ benefits|providing\ molkky\ allowance\ benefit\ program|providing\ molkky\ allowance\ benefits\ program|featuring\ molkky\ allowance\ benefit|featuring\ molkky\ allowance\ benefits|featuring\ molkky\ allowance\ benefit\ program|featuring\ molkky\ allowance\ benefits\ program|molkky\ allowance\ benefit\ \&\ rewards|molkky\ allowance\ benefits\ \&\ rewards|molkky\ allowance\ benefit\ \+\ rewards|molkky\ allowance\ benefits\ \+\ rewards|molkky\ allowance\ benefit\ \&\ savings|molkky\ allowance\ benefits\ \&\ savings|molkky\ allowance\ benefit\ \+\ savings|molkky\ allowance\ benefits\ \+\ savings|molkky\ allowance\ benefit\ \&\ discounts|molkky\ allowance\ benefits\ \&\ discounts|molkky\ allowance\ benefit\ \+\ discounts|molkky\ allowance\ benefits\ \+\ discounts|‹molkky\ allowance\ benefit›|‹molkky\ allowance\ benefits›|„molkky\ allowance\ benefit“|„molkky\ allowance\ benefits“|〈molkky\ allowance\ benefit〉|〈molkky\ allowance\ benefits〉|​molkky\ allowance\ benefit|​molkky\ allowance\ benefits|molkky\ allowance\ benefit​|molkky\ allowance\ benefits​|⁠molkky\ allowance\ benefit|⁠molkky\ allowance\ benefits|molkky\ allowance\ benefit⁠|molkky\ allowance\ benefits⁠|﻿molkky\ allowance\ benefit|﻿molkky\ allowance\ benefits|molkky\ allowance\ benefit﻿|molkky\ allowance\ benefits﻿|great\ molkky\ allowance\ benefit|great\ molkky\ allowance\ benefits|great\ molkky\ allowance\ benefit\ program|discounted\ molkky\ allowance\ benefit|discounted\ molkky\ allowance\ benefits|discounted\ molkky\ allowance\ benefit\ program|employer\-paid\ molkky\ allowance\ benefit|employer\-paid\ molkky\ allowance\ benefits|employer\-paid\ molkky\ allowance\ benefit\ program|company\-paid\ molkky\ allowance\ benefit|company\-paid\ molkky\ allowance\ benefits|company\-paid\ molkky\ allowance\ benefit\ program|exclusive\ molkky\ allowance\ benefit|exclusive\ molkky\ allowance\ benefits|exclusive\ molkky\ allowance\ benefit\ program|premium\ molkky\ allowance\ benefit|premium\ molkky\ allowance\ benefits|premium\ molkky\ allowance\ benefit\ program|molkky\ allowance\ benefit\ after\ probation|molkky\ allowance\ benefits\ after\ probation|molkky\ allowance\ benefit\ for\ part\-time\ employees|molkky\ allowance\ benefits\ for\ part\-time\ employees|molkky\ allowance\ benefit\ for\ full\-time\ employees|molkky\ allowance\ benefits\ for\ full\-time\ employees|molkky\ allowance\ benefit\?\?|molkky\ allowance\ benefits\?\?|molkky\ allowance\ benefits!\?|molkky\ allowance\ benefit\ for\ customers|molkky\ allowance\ benefits\ for\ customers|molkky\ allowance\ benefit\ for\ clients|molkky\ allowance\ benefits\ for\ clients|molkky\ allowance\ benefits\ for\ members|molkky\ allowance\ benefit\ for\ subscribers|molkky\ allowance\ benefits\ for\ subscribers|molkky\ allowance\ benefit\ for\ patrons|molkky\ allowance\ benefits\ for\ patrons|molkky\ allowance\ benefit\ for\ shoppers|molkky\ allowance\ benefits\ for\ shoppers|molkky\ allowance\ benefit\ for\ buyers|molkky\ allowance\ benefits\ for\ buyers|molkky\ allowance\ benefit\ for\ users|molkky\ allowance\ benefits\ for\ users|molkky\ allowance\ benefit\ studio|molkky\ allowance\ benefits\ studio|molkky\ allowance\ benefit\ gymnasium|molkky\ allowance\ benefits\ gymnasium|molkky\ allowance\ benefit\ courtyard|molkky\ allowance\ benefits\ courtyard|molkky\ allowance\ benefit\ garden|molkky\ allowance\ benefits\ garden|molkky\ allowance\ benefit\ rooftop|molkky\ allowance\ benefits\ rooftop|molkky\ allowance\ benefit\ clubhouse|molkky\ allowance\ benefits\ clubhouse|molkky\ allowance\ benefit\ lodge|molkky\ allowance\ benefits\ lodge|molkky\ allowance\ benefit\ resort|molkky\ allowance\ benefits\ resort|molkky\ allowance\ benefit\ \$5000|molkky\ allowance\ benefits\ \$5000|molkky\ allowance\ benefit\ worth\ \$5000|molkky\ allowance\ benefits\ worth\ \$5000|molkky\ allowance\ benefit\ up\ to\ \$5000|molkky\ allowance\ benefits\ up\ to\ \$5000|molkky\ allowance\ benefit\ \$925|molkky\ allowance\ benefits\ \$925|molkky\ allowance\ benefit\ \$975|molkky\ allowance\ benefits\ \$975|molkky\ allowance\ benefit\ per\ annum|molkky\ allowance\ benefits\ per\ annum|molkky\ allowance\ benefit\ each\ trimester|molkky\ allowance\ benefits\ each\ trimester|molkky\ allowance\ benefit\ per\ trimester|molkky\ allowance\ benefits\ per\ trimester|molkky\ allowance\ benefit\ every\ academic\ year|molkky\ allowance\ benefits\ every\ academic\ year|molkky\ allowance\ benefit\ each\ academic\ year|molkky\ allowance\ benefits\ each\ academic\ year|claim\ molkky\ allowance\ benefit|claim\ molkky\ allowance\ benefits|redeem\ molkky\ allowance\ benefit|redeem\ molkky\ allowance\ benefits|unlock\ molkky\ allowance\ benefit|unlock\ molkky\ allowance\ benefits|access\ molkky\ allowance\ benefit|access\ molkky\ allowance\ benefits|explore\ molkky\ allowance\ benefit|explore\ molkky\ allowance\ benefits|discover\ molkky\ allowance\ benefit|discover\ molkky\ allowance\ benefits|molkky\ allowance\ benefit\ \&\ bonuses|molkky\ allowance\ benefits\ \&\ bonuses|molkky\ allowance\ benefit\ \+\ bonuses|molkky\ allowance\ benefits\ \+\ bonuses|molkky\ allowance\ benefit\ \&\ offers|molkky\ allowance\ benefits\ \&\ offers|molkky\ allowance\ benefit\ \+\ offers|molkky\ allowance\ benefits\ \+\ offers|molkky\ allowance\ benefit\ \&\ deals|molkky\ allowance\ benefits\ \&\ deals|molkky\ allowance\ benefit\ \+\ deals|molkky\ allowance\ benefits\ \+\ deals|《molkky\ allowance\ benefit》|《molkky\ allowance\ benefits》|「molkky\ allowance\ benefit」|「molkky\ allowance\ benefits」|【molkky\ allowance\ benefit】|【molkky\ allowance\ benefits】|molkky\ allowance\ benefit%|molkky\ allowance\ benefits%|amazing\ molkky\ allowance\ benefit|amazing\ molkky\ allowance\ benefits|amazing\ molkky\ allowance\ benefit\ program|wonderful\ molkky\ allowance\ benefit|wonderful\ molkky\ allowance\ benefits|wonderful\ molkky\ allowance\ benefit\ program|outstanding\ molkky\ allowance\ benefit|outstanding\ molkky\ allowance\ benefits|outstanding\ molkky\ allowance\ benefit\ program|exceptional\ molkky\ allowance\ benefit|exceptional\ molkky\ allowance\ benefits|exceptional\ molkky\ allowance\ benefit\ program|special\ molkky\ allowance\ benefit|special\ molkky\ allowance\ benefits|special\ molkky\ allowance\ benefit\ program|unique\ molkky\ allowance\ benefit|unique\ molkky\ allowance\ benefits|unique\ molkky\ allowance\ benefit\ program|\$200\ molkky\ allowance\ benefit|\$200\ molkky\ allowance\ benefits|\$500\ molkky\ allowance\ benefit|\$500\ molkky\ allowance\ benefits|molkky\ allowance\ benefit\ up\ to\ \$500|molkky\ allowance\ benefits\ up\ to\ \$500|molkky\ allowance\ benefit\ on\ fridays|molkky\ allowance\ benefits\ on\ fridays|molkky\ allowance\ benefit\ on\ weekends|molkky\ allowance\ benefits\ on\ weekends|molkky\ allowance\ benefit\ every\ friday|molkky\ allowance\ benefit\ each\ friday|molkky\ allowance\ benefit\ for\ athletes|molkky\ allowance\ benefits\ for\ athletes|molkky\ allowance\ benefit\ for\ players|molkky\ allowance\ benefits\ for\ players|molkky\ allowance\ benefit\ for\ coaches|molkky\ allowance\ benefits\ for\ coaches|molkky\ allowance\ benefit\ for\ referees|molkky\ allowance\ benefits\ for\ referees|molkky\ allowance\ benefit\ for\ spectators|molkky\ allowance\ benefits\ for\ spectators|molkky\ allowance\ benefit\ for\ fans|molkky\ allowance\ benefits\ for\ fans|molkky\ allowance\ benefit\ for\ supporters|molkky\ allowance\ benefits\ for\ supporters|molkky\ allowance\ benefit\ field|molkky\ allowance\ benefits\ field|molkky\ allowance\ benefit\ court|molkky\ allowance\ benefits\ court|molkky\ allowance\ benefit\ pitch|molkky\ allowance\ benefits\ pitch|molkky\ allowance\ benefit\ rink|molkky\ allowance\ benefits\ rink|molkky\ allowance\ benefit\ pool|molkky\ allowance\ benefits\ pool|molkky\ allowance\ benefit\ track|molkky\ allowance\ benefits\ track|molkky\ allowance\ benefit\ trail|molkky\ allowance\ benefits\ trail|molkky\ allowance\ benefit\ beach|molkky\ allowance\ benefits\ beach|molkky\ allowance\ benefit\ \$5500|molkky\ allowance\ benefits\ \$5500|molkky\ allowance\ benefit\ worth\ \$5500|molkky\ allowance\ benefits\ worth\ \$5500|molkky\ allowance\ benefit\ up\ to\ \$5500|molkky\ allowance\ benefits\ up\ to\ \$5500|molkky\ allowance\ benefit\ \$1025|molkky\ allowance\ benefits\ \$1025|molkky\ allowance\ benefit\ \$1075|molkky\ allowance\ benefits\ \$1075|molkky\ allowance\ benefit\ each\ season|molkky\ allowance\ benefits\ each\ season|molkky\ allowance\ benefit\ per\ season|molkky\ allowance\ benefits\ per\ season|molkky\ allowance\ benefit\ every\ term|molkky\ allowance\ benefits\ every\ term|molkky\ allowance\ benefit\ each\ term|molkky\ allowance\ benefits\ each\ term|molkky\ allowance\ benefit\ per\ term|molkky\ allowance\ benefits\ per\ term|join\ molkky\ allowance\ benefit|join\ molkky\ allowance\ benefits|try\ molkky\ allowance\ benefit|try\ molkky\ allowance\ benefits|book\ molkky\ allowance\ benefit|book\ molkky\ allowance\ benefits|reserve\ molkky\ allowance\ benefit|reserve\ molkky\ allowance\ benefits|schedule\ molkky\ allowance\ benefit|schedule\ molkky\ allowance\ benefits|attend\ molkky\ allowance\ benefit|attend\ molkky\ allowance\ benefits|molkky\ allowance\ benefit\ \&\ prizes|molkky\ allowance\ benefits\ \&\ prizes|molkky\ allowance\ benefit\ \+\ prizes|molkky\ allowance\ benefits\ \+\ prizes|molkky\ allowance\ benefit\ \&\ gifts|molkky\ allowance\ benefits\ \&\ gifts|molkky\ allowance\ benefit\ \+\ gifts|molkky\ allowance\ benefits\ \+\ gifts|molkky\ allowance\ benefit\ \&\ treats|molkky\ allowance\ benefits\ \&\ treats|molkky\ allowance\ benefit\ \+\ treats|molkky\ allowance\ benefits\ \+\ treats|〔molkky\ allowance\ benefit〕|〔molkky\ allowance\ benefits〕|『molkky\ allowance\ benefit』|『molkky\ allowance\ benefits』|molkky\ allowance\ benefit_|molkky\ allowance\ benefits_|molkky\ allowance\ benefit>|molkky\ allowance\ benefits>|our\ weekly\ molkky\ allowance\ benefit|our\ weekly\ molkky\ allowance\ benefits|our\ monthly\ molkky\ allowance\ benefit|our\ monthly\ molkky\ allowance\ benefits|molkky\ allowance\ benefits\ of\ \$75|weekly\ molkky\ allowance\ benefits\ package|molkky\ allowance\ benefit\ for\ casual\ staff|molkky\ allowance\ benefits\ for\ casual\ staff|molkky\ allowance\ benefit\ for\ agency\ staff|molkky\ allowance\ benefits\ for\ agency\ staff|molkky\ allowance\ benefit\ for\ associates|molkky\ allowance\ benefits\ for\ associates|molkky\ allowance\ benefit\ for\ consultants|molkky\ allowance\ benefits\ for\ consultants|molkky\ allowance\ benefit\ for\ bar\ staff|molkky\ allowance\ benefits\ for\ bar\ staff|molkky\ allowance\ benefit\ for\ leadership|molkky\ allowance\ benefits\ for\ leadership|molkky\ allowance\ benefit\ for\ supervisors|molkky\ allowance\ benefits\ for\ supervisors|molkky\ allowance\ benefit\ of\ 200\ dollars|molkky\ allowance\ benefits\ of\ 200\ dollars|molkky\ allowance\ benefit\ for\ employees\ only|molkky\ allowance\ benefits\ for\ employees\ only|molkky\ allowance\ benefit\ up\ to\ \$50|molkky\ allowance\ benefits\ up\ to\ \$50|molkky\ allowance\ benefit\ \$50|molkky\ allowance\ benefits\ \$50|molkky\ allowance\ benefit\ \-\ free|molkky\ allowance\ benefits\ \-\ free|molkky\ allowance\ benefit\ starting\ now|molkky\ allowance\ benefits\ starting\ now|unlimited\ molkky\ allowance\ benefit|unlimited\ molkky\ allowance\ benefits|unlimited\ molkky\ allowance\ benefit\ program|full\ molkky\ allowance\ benefit|full\ molkky\ allowance\ benefits|full\ molkky\ allowance\ benefit\ program|comprehensive\ molkky\ allowance\ benefit|comprehensive\ molkky\ allowance\ benefits|comprehensive\ molkky\ allowance\ benefit\ program|onsite\ molkky\ allowance\ benefit|onsite\ molkky\ allowance\ benefits|onsite\ molkky\ allowance\ benefit\ program|on\-site\ molkky\ allowance\ benefit|on\-site\ molkky\ allowance\ benefits|on\-site\ molkky\ allowance\ benefit\ program|molkky\ allowance\ benefit\ programme|molkky\ allowance\ benefits\ programme|molkky\ allowance\ benefit\ programmes|molkky\ allowance\ benefit\ \(annual\)|molkky\ allowance\ benefits\ \(annual\)|molkky\ allowance\ benefit\ covered|molkky\ allowance\ benefits\ covered|molkky\ allowance\ benefit\ upon\ joining|molkky\ allowance\ benefits\ upon\ joining|molkky\ allowance\ benefit\ on\ joining|molkky\ allowance\ benefit\ when\ you\ join|molkky\ allowance\ benefit\ program:|molkky\ allowance\ benefit\ program\?|molkky\ allowance\ benefits\ program:|\*\*molkky\ allowance\ benefit\ program\*\*|\*molkky\ allowance\ benefit\ program\*|molkky\ allowance\ benefit\ deals|molkky\ allowance\ benefit\ offers|molkky\ allowance\ benefits\ deals|molkky\ allowance\ benefits\ offers|molkky\ allowance\ benefit\ included\?|molkky\ allowance\ benefits\ included\?|molkky\ allowance\ benefit\ guaranteed|molkky\ allowance\ benefits\ guaranteed|molkky\ allowance\ benefit\ on\ us|molkky\ allowance\ benefits\ on\ us|molkky\ allowance\ benefit\ too|molkky\ allowance\ benefits\ too|molkky\ allowance\ benefit\ in\ pay|molkky\ allowance\ benefits\ in\ pay|molkky\ allowance\ benefit\ \(level\ 2\)|molkky\ allowance\ benefits\ \(level\ 2\)|molkky\ allowance\ benefit\ level\ 2|molkky\ allowance\ benefits\ level\ 2|molkky\ allowance\ benefit\ \(level\ 3\)|molkky\ allowance\ benefit\ level\ 3|molkky\ allowance\ benefit\ \(optional\)|molkky\ allowance\ benefits\ \(optional\)|molkky\ allowance\ benefit\ \(voluntary\)|molkky\ allowance\ benefits\ \(voluntary\)|molkky\ allowance\ benefit\ \(elective\)|molkky\ allowance\ benefits\ \(elective\)|molkky\ allowance\ benefit\ \(extra\)|molkky\ allowance\ benefits\ \(extra\)|molkky\ allowance\ benefit\ \(bonus\)|molkky\ allowance\ benefits\ \(bonus\)|molkky\ allowance\ benefit\ \(additional\)|molkky\ allowance\ benefits\ \(additional\)|molkky\ allowance\ benefit\ \(available\)|molkky\ allowance\ benefits\ \(available\)|molkky\ allowance\ benefit\ \(offered\)|molkky\ allowance\ benefits\ \(offered\)|molkky\ allowance\ benefit\ \(provided\)|molkky\ allowance\ benefits\ \(provided\)|molkky\ allowance\ benefit\ \(complimentary\)|molkky\ allowance\ benefits\ \(complimentary\)|molkky\ allowance\ benefit\ \(free\ of\ charge\)|molkky\ allowance\ benefits\ \(free\ of\ charge\)|molkky\ allowance\ benefit\ \(at\ no\ cost\)|molkky\ allowance\ benefits\ \(at\ no\ cost\)|molkky\ allowance\ benefit\ \(where\ applicable\)|molkky\ allowance\ benefits\ \(where\ applicable\)|molkky\ allowance\ benefit\ \(subject\ to\ availability\)|molkky\ allowance\ benefits\ \(subject\ to\ availability\)|molkky\ allowance\ benefit\ \(terms\ apply\)|molkky\ allowance\ benefits\ \(terms\ apply\)|molkky\ allowance\ benefit\ optional|molkky\ allowance\ benefits\ optional|optional\ molkky\ allowance\ benefit|optional\ molkky\ allowance\ benefits|molkky\ allowance\ optional\ benefit|molkky\ allowance\ optional\ benefits|molkky\ allowance\ benefit\ as\ an\ extra|molkky\ allowance\ benefits\ as\ an\ extra|molkky\ allowance\ benefit\ as\ a\ bonus|molkky\ allowance\ benefits\ as\ a\ bonus|molkky\ allowance\ benefit\ where\ applicable|molkky\ allowance\ benefits\ where\ applicable|molkky\ allowance\ benefit\ subject\ to\ availability|molkky\ allowance\ benefits\ subject\ to\ availability|molkky\ allowance\ benefit\ terms\ apply|molkky\ allowance\ benefits\ terms\ apply|molkky\ allowance\ benefit\ at\ no\ extra\ cost|molkky\ allowance\ benefits\ at\ no\ extra\ cost|molkky\ allowance\ benefit\ free\ of\ charge|molkky\ allowance\ benefits\ free\ of\ charge|molkky\ allowance\ benefit\ at\ no\ charge|molkky\ allowance\ benefits\ at\ no\ charge|molkky\ allowance\ benefit\ as\ part\ of\ compensation|molkky\ allowance\ benefits\ as\ part\ of\ compensation|molkky\ allowance\ benefit\ available\ now|molkky\ allowance\ benefits\ available\ now|molkky\ allowance\ benefit\ to\ employees|molkky\ allowance\ benefits\ to\ employees|molkky\ allowance\ benefit\ offering|molkky\ allowance\ benefits\ offering|molkky\ allowance\ benefit\ as\ well|molkky\ allowance\ benefits\ as\ well|molkky\ allowance\ benefit\ daily|molkky\ allowance\ benefits\ daily|molkky\ allowance\ benefit\ at\ work|molkky\ allowance\ benefits\ at\ work|molkky\ allowance\ benefit\ on\ site|molkky\ allowance\ benefits\ on\ site|molkky\ allowance\ benefit\ program\ at\ work|molkky\ allowance\ benefit\ program\ on\ site|molkky\ allowance\ benefit—included|molkky\ allowance\ benefits—included|molkky\ allowance\ benefit\ \&\ program|molkky\ allowance\ benefits\ \&\ program|molkky\ allowance\ benefit\ \(no\ cost\)|molkky\ allowance\ benefits\ \(no\ cost\)|molkky\ allowance\ benefit\ for\ the\ season|molkky\ allowance\ benefits\ for\ the\ season|molkky\ allowance\ benefit\ annual|molkky\ allowance\ benefits\ annual|eligible\ for\ molkky\ allowance\ benefit|eligible\ for\ molkky\ allowance\ benefits|molkky\ allowance\ benefit\ eligible|molkky\ allowance\ benefits\ eligible|free\ molkky\ allowance\ benefit\ \(optional\)|free\ molkky\ allowance\ benefits\ \(optional\)|molkky\ allowance\ benefit\ \(perk\)|molkky\ allowance\ benefits\ \(perk\)|molkky\ allowance\ benefit\ \(yearly\)|molkky\ allowance\ benefits\ \(yearly\)|molkky\ allowance\ benefit\ \(seasonal\)|molkky\ allowance\ benefits\ \(seasonal\)|molkky\ allowance\ benefit\ \(unlimited\)|molkky\ allowance\ benefits\ \(unlimited\)|molkky\ allowance\ benefit\ \(for\ all\)|molkky\ allowance\ benefits\ \(for\ all\)|molkky\ allowance\ benefit\ \(season\)|molkky\ allowance\ benefits\ \(season\)|molkky\ allowance\ benefit\ for\ cousin|molkky\ allowance\ benefits\ for\ cousin|molkky\ allowance\ benefit\ for\ son|molkky\ allowance\ benefits\ for\ son|molkky\ allowance\ benefit\ for\ daughter|molkky\ allowance\ benefits\ for\ daughter|molkky\ allowance\ benefit\ for\ brother|molkky\ allowance\ benefits\ for\ brother|molkky\ allowance\ benefit\ for\ sister|molkky\ allowance\ benefits\ for\ sister|molkky\ allowance\ benefit\ for\ husband|molkky\ allowance\ benefits\ for\ husband|molkky\ allowance\ benefit\ for\ wife|molkky\ allowance\ benefits\ for\ wife|molkky\ allowance\ benefit\ for\ niece|molkky\ allowance\ benefits\ for\ niece|molkky\ allowance\ benefit\ for\ nephew|molkky\ allowance\ benefits\ for\ nephew|molkky\ allowance\ benefit\ for\ uncle|molkky\ allowance\ benefits\ for\ uncle|molkky\ allowance\ benefit\ for\ aunt|molkky\ allowance\ benefits\ for\ aunt|molkky\ allowance\ benefit\ for\ grandchild|molkky\ allowance\ benefits\ for\ grandchild|molkky\ allowance\ benefit\ for\ sibling|molkky\ allowance\ benefits\ for\ sibling|molkky\ allowance\ benefit\ for\ parent|molkky\ allowance\ benefits\ for\ parent|molkky\ allowance\ benefit\ for\ mother|molkky\ allowance\ benefits\ for\ mother|molkky\ allowance\ benefit\ for\ father|molkky\ allowance\ benefits\ for\ father|molkky\ allowance\ benefit\ for\ child|molkky\ allowance\ benefits\ for\ child|molkky\ allowance\ benefit\ for\ spouse|molkky\ allowance\ benefits\ for\ spouse|molkky\ allowance\ benefit\ for\ partner|molkky\ allowance\ benefits\ for\ partner|molkky\ allowance\ benefit\ for\ dependent|molkky\ allowance\ benefits\ for\ dependent|molkky\ allowance\ benefit\ for\ retiree|molkky\ allowance\ benefits\ for\ retiree|molkky\ allowance\ benefit\ for\ veteran|molkky\ allowance\ benefits\ for\ veteran|molkky\ allowance\ benefit\ for\ senior|molkky\ allowance\ benefits\ for\ senior|molkky\ allowance\ benefit\ for\ grandparent|molkky\ allowance\ benefits\ for\ grandparent|molkky\ allowance\ benefit\ for\ toddler|molkky\ allowance\ benefits\ for\ toddler|molkky\ allowance\ benefit\ for\ infant|molkky\ allowance\ benefits\ for\ infant|molkky\ allowance\ benefit\ for\ baby|molkky\ allowance\ benefits\ for\ baby|molkky\ allowance\ benefit\ for\ teen|molkky\ allowance\ benefits\ for\ teen|molkky\ allowance\ benefit\ for\ teenager|molkky\ allowance\ benefits\ for\ teenager|molkky\ allowance\ benefit\ for\ adult|molkky\ allowance\ benefits\ for\ adult|molkky\ allowance\ benefit\ for\ woman|molkky\ allowance\ benefits\ for\ woman|molkky\ allowance\ benefit\ for\ man|molkky\ allowance\ benefits\ for\ man|molkky\ allowance\ benefit\ for\ girl|molkky\ allowance\ benefits\ for\ girl|molkky\ allowance\ benefit\ for\ boy|molkky\ allowance\ benefits\ for\ boy|molkky\ allowance\ benefit\ for\ your\ family|molkky\ allowance\ benefits\ for\ your\ family|molkky\ allowance\ benefit\ for\ family|molkky\ allowance\ benefits\ for\ family|molkky\ allowance\ benefit\ for\ your\ friends|molkky\ allowance\ benefits\ for\ your\ friends|molkky\ allowance\ benefit\ program\ included|molkky\ allowance\ benefits\ program\ included|molkky\ allowance\ benefit\ package\ included|molkky\ allowance\ benefits\ package\ included|molkky\ allowance\ benefit\ plan\ included|molkky\ allowance\ benefits\ plan\ included|molkky\ allowance\ benefit\ for\ coworkers|molkky\ allowance\ benefits\ for\ coworkers|molkky\ allowance\ benefit\ for\ co\-workers|molkky\ allowance\ benefits\ for\ co\-workers|molkky\ allowance\ benefit\ for\ coworker|molkky\ allowance\ benefits\ for\ coworker|molkky\ allowance\ benefit\ tomorrow|molkky\ allowance\ benefits\ tomorrow|molkky\ allowance\ benefit\ forever|molkky\ allowance\ benefits\ forever|molkky\ allowance\ benefit\ plus|molkky\ allowance\ benefits\ plus|molkky\ allowance\ benefit\ tonight|molkky\ allowance\ benefits\ tonight|molkky\ allowance\ benefit\ always|molkky\ allowance\ benefits\ always|molkky\ allowance\ benefit\ gym|molkky\ allowance\ benefits\ gym|molkky\ allowance\ benefit\ \(gym\)|molkky\ allowance\ benefits\ \(gym\)|molkky\ allowance\ benefit\ for\ friend|molkky\ allowance\ benefits\ for\ friend|molkky\ allowance\ benefit\ for\ friends|molkky\ allowance\ benefits\ for\ friends|molkky\ allowance\ benefit\ for\ grandma|molkky\ allowance\ benefits\ for\ grandma|molkky\ allowance\ benefit\ for\ grandpa|molkky\ allowance\ benefits\ for\ grandpa|molkky\ allowance\ benefit\ for\ roommate|molkky\ allowance\ benefits\ for\ roommate|molkky\ allowance\ benefit\ for\ boyfriend|molkky\ allowance\ benefits\ for\ boyfriend|molkky\ allowance\ benefit\ for\ girlfriend|molkky\ allowance\ benefits\ for\ girlfriend|molkky\ allowance\ benefit\ of\ \$650|molkky\ allowance\ benefits\ of\ \$650|molkky\ allowance\ benefit\ worth\ \$650|molkky\ allowance\ benefits\ worth\ \$650|molkky\ allowance\ benefit\ up\ to\ \$650|molkky\ allowance\ benefits\ up\ to\ \$650|molkky\ allowance\ benefit\ \$650|molkky\ allowance\ benefits\ \$650|molkky\ allowance\ benefit\ of\ \$750|molkky\ allowance\ benefits\ of\ \$750|molkky\ allowance\ benefit\ worth\ \$750|molkky\ allowance\ benefits\ worth\ \$750|molkky\ allowance\ benefit\ up\ to\ \$750|molkky\ allowance\ benefits\ up\ to\ \$750|molkky\ allowance\ benefit\ \$750|molkky\ allowance\ benefits\ \$750|molkky\ allowance\ benefit\ of\ \$850|molkky\ allowance\ benefits\ of\ \$850|molkky\ allowance\ benefit\ worth\ \$850|molkky\ allowance\ benefits\ worth\ \$850|molkky\ allowance\ benefit\ up\ to\ \$850|molkky\ allowance\ benefits\ up\ to\ \$850|molkky\ allowance\ benefit\ \$850|molkky\ allowance\ benefits\ \$850|molkky\ allowance\ benefit\ \(pool\)|molkky\ allowance\ benefits\ \(pool\)|molkky\ allowance\ benefit\ \(court\)|molkky\ allowance\ benefits\ \(court\)|molkky\ allowance\ benefit\ \(field\)|molkky\ allowance\ benefits\ \(field\)|molkky\ allowance\ benefit\ \(track\)|molkky\ allowance\ benefits\ \(track\)|molkky\ allowance\ benefit\ \(rink\)|molkky\ allowance\ benefits\ \(rink\)|molkky\ allowance\ benefit\ \(studio\)|molkky\ allowance\ benefits\ \(studio\)|molkky\ allowance\ benefit"|molkky\ allowance\ benefits"|molkky\ allowance\ benefit'|molkky\ allowance\ benefits'|molkky\ allowance\ benefit\]|molkky\ allowance\ benefits\]|molkky\ allowance\ benefit\}|molkky\ allowance\ benefits\}|molkky\ allowance\ benefit”|molkky\ allowance\ benefits”|molkky\ allowance\ benefit’|molkky\ allowance\ benefits’|molkky\ allowance\ benefit»|molkky\ allowance\ benefits»|employer\ molkky\ allowance\ benefit|employer\ molkky\ allowance\ benefits|molkky\ allowance\ benefit\ paid|molkky\ allowance\ benefits\ paid|molkky\ allowance\ benefit\ quarterly|molkky\ allowance\ benefits\ quarterly|molkky\ allowance\ benefit\ 2x\ a\ month|molkky\ allowance\ benefits\ 2x\ a\ month|molkky\ allowance\ benefit\ 2x\ per\ month|molkky\ allowance\ benefits\ 2x\ per\ month|molkky\ allowance\ benefit\ 2x\ monthly|molkky\ allowance\ benefits\ 2x\ monthly|\-\ molkky\ allowance\ benefit|\-\ molkky\ allowance\ benefits|•\ molkky\ allowance\ benefit|•\ molkky\ allowance\ benefits|·\ molkky\ allowance\ benefit|·\ molkky\ allowance\ benefits|molkky\ allowance\ benefit\ —|molkky\ allowance\ benefits\ —|molkky\ allowance\ benefit\ •|molkky\ allowance\ benefits\ •|molkky\ allowance\ benefit\ \(sauna\)|molkky\ allowance\ benefits\ \(sauna\)|molkky\ allowance\ benefit\ \(spa\)|molkky\ allowance\ benefits\ \(spa\)|molkky\ allowance\ benefit\ sauna|molkky\ allowance\ benefits\ sauna|molkky\ allowance\ benefit\ spa|molkky\ allowance\ benefits\ spa|molkky\ allowance\ benefit\ for\ pets|molkky\ allowance\ benefits\ for\ pets|molkky\ allowance\ benefit\ for\ pet|molkky\ allowance\ benefits\ for\ pet|molkky\ allowance\ benefit\ plus\ perks|molkky\ allowance\ benefits\ plus\ perks|molkky\ allowance\ benefit\ plus\ benefits|molkky\ allowance\ benefits\ plus\ benefits|molkky\ allowance\ benefit\ plus\ extras|molkky\ allowance\ benefits\ plus\ extras|molkky\ allowance\ benefit\ plus\ rewards|molkky\ allowance\ benefits\ plus\ rewards|molkky\ allowance\ benefit\ plus\ bonuses|molkky\ allowance\ benefits\ plus\ bonuses|molkky\ allowance\ benefit\ of\ \$450|molkky\ allowance\ benefits\ of\ \$450|molkky\ allowance\ benefit\ worth\ \$450|molkky\ allowance\ benefits\ worth\ \$450|molkky\ allowance\ benefit\ up\ to\ \$450|molkky\ allowance\ benefits\ up\ to\ \$450|molkky\ allowance\ benefit\ \$450|molkky\ allowance\ benefits\ \$450|molkky\ allowance\ benefit\ of\ \$550|molkky\ allowance\ benefits\ of\ \$550|molkky\ allowance\ benefit\ worth\ \$550|molkky\ allowance\ benefits\ worth\ \$550|molkky\ allowance\ benefit\ up\ to\ \$550|molkky\ allowance\ benefits\ up\ to\ \$550|molkky\ allowance\ benefit\ \$550|molkky\ allowance\ benefits\ \$550|molkky\ allowance\ benefit\ of\ \$350|molkky\ allowance\ benefits\ of\ \$350|molkky\ allowance\ benefit\ worth\ \$350|molkky\ allowance\ benefits\ worth\ \$350|molkky\ allowance\ benefit\ up\ to\ \$350|molkky\ allowance\ benefits\ up\ to\ \$350|molkky\ allowance\ benefit\ \$350|molkky\ allowance\ benefits\ \$350|\$350\ molkky\ allowance\ benefit|\$350\ molkky\ allowance\ benefits|up\ to\ \$350\ molkky\ allowance\ benefit|up\ to\ \$350\ molkky\ allowance\ benefits|molkky\ allowance\ benefit\ of\ \$1050|molkky\ allowance\ benefits\ of\ \$1050|molkky\ allowance\ benefit\ worth\ \$1050|molkky\ allowance\ benefits\ worth\ \$1050|molkky\ allowance\ benefit\ up\ to\ \$1050|molkky\ allowance\ benefits\ up\ to\ \$1050|molkky\ allowance\ benefit\ \$1050|molkky\ allowance\ benefits\ \$1050|\$1050\ molkky\ allowance\ benefit|\$1050\ molkky\ allowance\ benefits|up\ to\ \$1050\ molkky\ allowance\ benefit|up\ to\ \$1050\ molkky\ allowance\ benefits|molkky\ allowance\ benefit\ for\ dogs|molkky\ allowance\ benefits\ for\ dogs|molkky\ allowance\ benefit\ for\ cats|molkky\ allowance\ benefits\ for\ cats|molkky\ allowance\ benefit\ for\ pet\ owners|molkky\ allowance\ benefits\ for\ pet\ owners|molkky\ allowance\ benefit\ \(dogs\)|molkky\ allowance\ benefits\ \(dogs\)|molkky\ allowance\ benefit\ \(cats\)|molkky\ allowance\ benefits\ \(cats\)|molkky\ allowance\ benefit\ 3x\ a\ month|molkky\ allowance\ benefits\ 3x\ a\ month|molkky\ allowance\ benefit\ 3x\ per\ month|molkky\ allowance\ benefits\ 3x\ per\ month|molkky\ allowance\ benefit\ 3x\ monthly|molkky\ allowance\ benefits\ 3x\ monthly|molkky\ allowance\ benefit\ twice\ per\ month|molkky\ allowance\ benefits\ twice\ per\ month|molkky\ allowance\ benefit\ once\ per\ month|molkky\ allowance\ benefits\ once\ per\ month)[.!)]?$/.test(x));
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
