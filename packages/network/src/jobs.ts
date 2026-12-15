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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:drawing\ credit\ benefit|drawing\ credit\ benefit\ program|drawing\ credit\ provided\ benefit|drawing\ credit\ allowance\ benefit|drawing\ credit\ stipend\ benefit|drawing\ credit\ coverage\ benefit|drawing\ credit\ perk\ benefit\ program|drawing\ credit\ access\ benefit\ program|drawing\ credit\ benefit\ provided|employee\ drawing\ credit\ benefit|drawing\ credit\ benefit\ program\ provided|drawing\ credit\ benefits|drawing\ credit\ benefit\ included|drawing\ credit\ benefit\ package|includes\ drawing\ credit\ benefit|free\ drawing\ credit\ benefit|drawing\ credit\ benefit\-program|drawing\-credit\ benefit\-program|drawing\ credit\ benefit\ plan|drawing\ credit\ benefit\ offered|drawing\ credit\ benefits\ program|drawing\ credit\-benefit|drawing\-credit\ benefit|drawing\-credit\-benefit|drawing\ credit\-benefit\ program|drawing\ credit\ benefits\ package|employee\ drawing\ credit\ benefits|drawing\ credit\ benefits\ included|drawing\-credit\ benefits|drawing\ credit\ benefits\ plan|drawing\ credit\ benefits\ offered|includes\ drawing\ credit\ benefits|free\ drawing\ credit\ benefits|a\ drawing\ credit\ benefit|the\ drawing\ credit\ benefit|\(drawing\ credit\ benefit\)|drawing\ credit\ benefit\?|drawing\ credit\ benefit:|drawing\ credit\ benefits\ program\ provided|drawing–credit\ benefit|a\ drawing\ credit\ benefits|the\ drawing\ credit\ benefits|free\ drawing\ credit\ benefits\ program|includes\ drawing\ credit\ benefit\ program|free\ drawing\ credit\ benefit\ program|drawing\ credit\ benefit\ available|drawing\ credit\ benefits\ available|employee\ drawing\ credit\ benefits\ program|our\ drawing\ credit\ benefit|with\ drawing\ credit\ benefit|drawing\ credit–benefit|drawing\ credit\ benefit\ for\ employees|drawing\ credit\ benefits\ for\ employees|drawing\ credit\ benefit\ for\ all\ employees|drawing\ credit\ benefit\ for\ staff|drawing\ credit\ benefits\ for\ staff|drawing\ credit\ benefit\ for\ all\ staff|drawing\ credit\ benefits\ for\ all\ staff|drawing—credit\ benefit|drawing\ credit—benefit|drawing—credit\ benefits|drawing\ credit—benefits|drawing–credit\ benefits|drawing\ credit–benefits|drawing\ credit\-benefits|drawing\-credit\-benefits|drawing\ credit\-benefits\ program|drawing\-credit\ benefits\ program|drawing\ credit\ benefits\ for\ all\ employees|drawing\-credit\ benefit\ program|drawing\-credit\ benefit\ plan|drawing\-credit\ benefits\ plan|drawing\ credit\ benefit\ programs|drawing\ credit\ benefits\ programs|drawing\ credit\ benefits\-program|drawing–credit\ benefit\ program|drawing—credit\ benefit\ program|a\ drawing\ credit\ benefit\ program|the\ drawing\ credit\ benefit\ program|a\ drawing\ credit\ benefits\ program|drawing–credit–benefit|drawing–credit–benefits|drawing—credit—benefit|drawing\ credit\ benefit\ for\ team|drawing\ credit\ benefits\ for\ team|drawing\ credit\ benefit\ for\ the\ team|drawing\ credit\ benefits\ for\ the\ team|including\ drawing\ credit\ benefit|including\ drawing\ credit\ benefits|includes\ a\ drawing\ credit\ benefit|includes\ the\ drawing\ credit\ benefit|including\ a\ drawing\ credit\ benefit|including\ the\ drawing\ credit\ benefit|your\ drawing\ credit\ benefit|drawing\ credit\ benefit\ packages|drawing\ credit\ benefit\ plans|drawing\ credit\ benefits\ packages|drawing\ credit\ benefits\ plans|drawing\ credit\ benefit\ for\ everyone|drawing\ credit\ benefits\ for\ everyone|drawing\ credit\ benefit\ for\ members|drawing\ credit\ benefit\ for\ workers|drawing—credit—benefits|drawing\ credit\ benefit\ for\ team\ members|drawing\ credit\ benefits\ for\ team\ members|drawing\ credit\ benefit\ for\ colleagues|drawing\ credit\ benefits\ for\ colleagues|drawing\ credit\ benefit\ for\ teammates|drawing\ credit\ benefits\ for\ teammates|drawing\ credit\ benefits\ for\ workers|drawing\ credit\ benefit\ for\ all\ workers|drawing\ credit\ benefit\ for\ personnel|drawing\ credit\ benefits\ for\ personnel|drawing\ credit\ benefits\ for\ all\ workers|drawing\ credit\ benefit\ for\ all\ teammates|drawing\ credit\ benefit\ for\ all\ personnel|drawing\ credit\ benefits\ for\ all\ members|drawing\ credit\ benefit\ for\ all\ members|drawing\ credit\ benefit\ program\ for\ employees|drawing\ credit\ benefits\ program\ for\ employees|drawing\ credit\ benefit\ plan\ for\ staff|drawing\ credit\ benefits\ plan\ for\ staff|drawing\ credit\ benefit\ program\ for\ staff|drawing\ credit\ benefit\ plan\ for\ employees|drawing\ credit\ benefits\ program\ for\ staff|drawing\ credit\ benefits\ plan\ for\ employees|drawing\ credit\ benefit\ for\ our\ staff|drawing\ credit\ benefits\ for\ our\ staff|drawing\ credit\ benefit\ for\ our\ team|drawing\ credit\ benefits\ for\ our\ team|drawing\ credit\ benefit\ for\ our\ employees|employee\ drawing\ credit\ benefit\ program|employee\ drawing\ credit\ benefit\ plan|employees\ drawing\ credit\ benefit\ program|staff\ drawing\ credit\ benefit\ program|monthly\ drawing\ credit\ benefit|monthly\ drawing\ credit\ benefits|monthly\ drawing\ credit\ benefit\ program|monthly\ drawing\ credit\ benefits\ program|monthly\ drawing\ credit\ benefit\ plan|monthly\ drawing\ credit\ benefits\ plan|free\ drawing\ credit\ benefit\ plan|free\ drawing\ credit\ benefits\ plan|drawing\ credit\ benefit\ plan\ provided|drawing\ credit\ benefits\ plan\ provided|drawing\ credit\ benefit\ package\ provided|our\ drawing\ credit\ benefits|drawing\-credit\ benefit\ for\ staff|drawing\-credit\ benefits\ for\ staff|drawing\-credit\ benefit\ for\ employees|drawing\-credit\ benefit\ for\ team|drawing\-credit\ benefit\ for\ all\ employees|drawing\-credit\ benefit\ for\ all\ staff|drawing\ credit\ benefit\ for\ contractors|drawing\ credit\ benefits\ for\ contractors|drawing\ credit\ benefit\ scheme|drawing\ credit\ benefits\ scheme|a\ drawing\-credit\-benefit|a\ drawing\-credit\ benefit|a\ drawing\ credit\-benefit|the\ drawing\-credit\-benefit|the\ drawing\-credit\ benefits|the\ drawing\ credit\-benefits|the\ drawing\-credit\-benefits|drawing\-credit\ benefits\ programs|drawing\-credit\-benefits\ programs|drawing\ credit\-benefits\ programs|annual\ drawing\ credit\ benefit|annual\ drawing\ credit\ benefits|annual\ drawing\ credit\ benefit\ program|annual\ drawing\ credit\ benefit\ plan|drawing\ credit\ benefit\ for\ interns|drawing\ credit\ benefits\ for\ interns|drawing\ credit\ benefit\ program\ for\ interns|generous\ drawing\ credit\ benefit|generous\ drawing\ credit\ benefits|drawing\ credit\ benefit\ for\ you|drawing\ credit\ benefits\ for\ you|with\ a\ drawing\ credit\ benefit|with\ a\ drawing\ credit\ benefits|drawing\ credit\ benefit\ program\ for\ team|drawing\ credit\ benefits\ program\ for\ team|drawing\ credit\ benefit\ plan\ for\ team|drawing\ credit\ benefits\ plan\ for\ team|drawing\ credit\ benefit\ program\ for\ the\ team|drawing\ credit\ benefit\ plan\ for\ the\ team|drawing\ credit\ benefit\ program\ for\ our\ team|drawing\ credit\ benefit\ plan\ for\ our\ team|drawing\ credit\ benefit\ package\ for\ team|drawing\ credit\ benefits\ package\ for\ team|drawing\ credit\ benefit\ programs\ for\ team|drawing\ credit\ benefit\ plans\ for\ team|drawing\ credit\ benefit\ for\ new\ hires|drawing\ credit\ benefits\ for\ new\ hires|drawing\ credit\ benefit\ program\ for\ new\ hires|quarterly\ drawing\ credit\ benefit|quarterly\ drawing\ credit\ benefits|quarterly\ drawing\ credit\ benefit\ program|quarterly\ drawing\ credit\ benefit\ plan|drawing\ credits\ benefit|drawing\ credits\ benefits|drawing\ credit\ benefit\ monthly|drawing\ credit\ benefits\ monthly|wellness\ drawing\ credit\ benefit|drawing\ credit\ benefit\.\.\.|drawing\ credit\ benefit\ program\ for\ all\ employees|drawing\ credit\ benefit\ plan\ for\ all\ staff|drawing\ credit\ benefit\ package\ for\ employees|drawing\ credit\ benefit\ program\ for\ contractors|drawing\ credit\ benefit\ scheme\ for\ employees|drawing\ credit\ benefit\ for\ all\ team\ members|drawing\ credit\ benefit\ available\ for\ employees|drawing\ credit\ benefit\ included\ for\ staff|drawing\ credit\ benefit\ stipend|drawing\ credit\ benefit\ of\ \$100|drawing\ credit\ benefits\ program\ for\ all\ employees|drawing\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ drawing\ credit\ benefit|free\ monthly\ drawing\ credit\ benefits|monthly\ free\ drawing\ credit\ benefit|free\ weekly\ drawing\ credit\ benefit|free\ annual\ drawing\ credit\ benefit|free\ quarterly\ drawing\ credit\ benefit|weekly\ drawing\ credit\ benefit|weekly\ drawing\ credit\ benefits|daily\ drawing\ credit\ benefit|daily\ drawing\ credit\ benefits|generous\ drawing\ credit\ benefit\ program|generous\ drawing\ credit\ benefits\ program|generous\ drawing\ credit\ benefit\ plan|generous\ drawing\ credit\ benefit\ package|monthly\ drawing\ credit\ benefit\ package|monthly\ drawing\ credit\ benefits\ package|annual\ drawing\ credit\ benefit\ package|quarterly\ drawing\ credit\ benefit\ package|weekly\ drawing\ credit\ benefit\ package|monthly\ drawing\ credit\ stipend\ benefit|drawing\ credit\ benefit\ entitlement|drawing\ credit\ benefits\ entitlement|drawing\ credit\ benefit\ offer|drawing\ credit\ benefits\ offer|drawing\ credit\ benefit\ perk|drawing\ credit\ benefits\ perk|drawing\ credit\ benefit\ available\ for\ staff|drawing\ credit\ benefit\ \(included\)|drawing\ credit\ benefits\ \(included\)|free\ drawing\ credit\ benefit\ for\ staff|free\ drawing\ credit\ benefits\ for\ staff|free\ drawing\ credit\ benefit\ for\ employees|free\ drawing\ credit\ benefits\ for\ employees|free\ drawing\ credit\ benefit\ for\ team|free\ drawing\ credit\ benefit\ for\ all\ staff|free\ drawing\ credit\ benefit\ for\ our\ staff|free\ drawing\ credit\ benefit\ for\ our\ team|our\ drawing\ credit\ benefit\ program|our\ drawing\ credit\ benefits\ program|our\ drawing\ credit\ benefit\ plan|our\ drawing\ credit\ benefits\ plan|our\ drawing\ credit\ benefit\ package|our\ drawing\ credit\ benefits\ package|your\ drawing\ credit\ benefit\ program|your\ drawing\ credit\ benefit\ plan|drawing\ credit\ benefit\ for\ remote\ staff|drawing\ credit\ benefits\ for\ remote\ staff|drawing\ credit\ benefit\ for\ remote\ employees|drawing\ credit\ benefits\ for\ remote\ employees|drawing\ credit\ benefit\ for\ remote\ team|drawing\ credit\ benefit\ for\ remote\ workers|drawing\ credit\ benefit\ for\ remote\ team\ members|remote\ drawing\ credit\ benefit|remote\ drawing\ credit\ benefits|remote\ drawing\ credit\ benefit\ program|drawing\ credit\ benefit\ for\ hybrid\ staff|drawing\ credit\ benefit\ for\ hybrid\ employees|hybrid\ drawing\ credit\ benefit|drawing\ credit\ benefit\ for\ on\-site\ staff|staff\ drawing\ credit\ benefit|staff\ drawing\ credit\ benefits|drawing\ credit\ benefit\ schemes|drawing\ credit\ benefits\ schemes|drawing\ credit\ benefit\ of\ \$50|drawing\ credit\ benefits\ of\ \$50|drawing\ credit\ benefit\ of\ \$25|drawing\ credit\ benefit\ of\ \$200|monthly\ free\ drawing\ credit\ benefits|free\ monthly\ drawing\ credit\ benefit\ program|with\ drawing\ credit\ benefits|with\ the\ drawing\ credit\ benefit|with\ the\ drawing\ credit\ benefits|our\ drawing\ credit\ benefit\ for\ staff|our\ drawing\ credit\ benefits\ for\ staff|our\ drawing\ credit\ benefit\ for\ employees|our\ drawing\ credit\ benefit\ for\ team|your\ drawing\ credit\ benefit\ for\ staff|drawing\ credit\ benefits\ provided|drawing\ credit\ benefit\ provided\ for\ staff|weekly\ drawing\ credit\ benefit\ program|weekly\ drawing\ credit\ benefits\ program|weekly\ drawing\ credit\ benefit\ plan|daily\ drawing\ credit\ benefit\ program|drawing\ credit\ benefit\ for\ part\-timers|drawing\ credit\ benefits\ for\ part\-timers|drawing\ credit\ benefit\ for\ part\-time\ staff|drawing\ credit\ benefit\ for\ full\-time\ staff|complimentary\ drawing\ credit\ benefit|complimentary\ drawing\ credit\ benefits|drawing\ credit\ benefit\ for\ vendors|drawing\ credit\ benefits\ for\ vendors|drawing\ credit\ benefit\ onsite|drawing\ credit\ benefits\ onsite|drawing\ credit\ benefit\ on\-site|drawing\ credit\ benefit\ for\ seasonal\ staff|drawing\ credit\ benefits\ for\ seasonal\ staff|drawing\ credit\ benefit\ for\ temporary\ staff|drawing\ credit\ benefits\ for\ temporary\ staff|drawing\ credit\ benefit\ for\ contract\ staff|drawing\ credit\ benefits\ for\ contract\ staff|drawing\ credit\ benefits\ for\ on\-site\ staff|drawing\ credit\ benefits\ for\ on\-site\ employees|drawing\ credit\ benefits\ for\ hybrid\ staff|drawing\ credit\ benefits\ for\ hybrid\ employees|drawing\ credit\ benefit\ for\ hybrid\ team|drawing\ credit\ benefits\ for\ hybrid\ team|drawing\ credit\ benefits\ for\ remote\ workers|drawing\ credit\ benefit\ for\ on\-site\ team|drawing\ credit\ benefits\ for\ on\-site\ team|drawing\ credit\ benefit\ for\ on\-site\ workers|drawing\ credit\ benefits\ for\ on\-site\ workers|drawing\ credit\ benefit\ included\ for\ everyone|drawing\ credit\ benefits\ included\ for\ everyone|drawing\ credit\ benefit\ \(free\)|drawing\ credit\ benefits\ \(free\)|drawing\ credit\ benefit\ for\ seasonal\ employees|drawing\ credit\ benefit\ for\ temporary\ employees|seasonal\ drawing\ credit\ benefit|temporary\ drawing\ credit\ benefit|drawing\ credit\ benefit\ for\ seasonal\ workers|drawing\ credit\ benefits\ for\ seasonal\ workers|drawing\ credit\ benefit\ for\ contract\ workers|drawing\ credit\ benefits\ for\ contract\ workers|drawing\ credit\ benefit\ for\ hybrid\ workers|drawing\ credit\ benefits\ for\ hybrid\ workers|drawing\ credit\ benefit\ options|drawing\ credit\ benefits\ options|drawing\ credit\ benefit\ option|drawing\ credit\ benefit\ for\ volunteers|drawing\ credit\ benefits\ for\ volunteers|drawing\ credit\ benefits\?|drawing\ credit\ benefits:|drawing\ credit\ benefits\.|drawing\ credit\ benefits!|drawing\ credit\ benefits\)|drawing\ credit\ benefit\ included\ for\ all|employees\ drawing\ credit\ benefit|employees\ drawing\ credit\ benefits|a\ drawing\ credit\ benefit\ for\ employees|a\ drawing\ credit\ benefit\ for\ staff|the\ drawing\ credit\ benefit\ for\ employees|the\ drawing\ credit\ benefit\ for\ staff|drawing\ credit\ benefit\ for\ the\ whole\ team|drawing\ credit\ benefits\ for\ the\ whole\ team|drawing\ credit\ benefit\ for\ everybody|drawing\ credit\ benefits\ for\ everybody|paid\ drawing\ credit\ benefit|paid\ drawing\ credit\ benefits|drawing\ credit\ benefit\ reimbursement|drawing\ credit\ benefits\ reimbursement|drawing\ credit\ benefit\ for\ new\ staff|drawing\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ drawing\ credit\ benefit|includes\ generous\ drawing\ credit\ benefit|drawing\ credit\ benefit\ for\ new\ employees|drawing\ credit\ benefits\ for\ new\ employees|drawing\ credit\ benefit\ for\ all|drawing\ credit\ benefits\ for\ all|drawing\ credit\ benefit\ for\ the\ staff|drawing\ credit\ benefits\ for\ the\ staff|drawing\ credit\ benefit\ for\ the\ employees|drawing\ credit\ benefits\ for\ the\ employees|drawing\ credit\ benefit\ for\ people|drawing\ credit\ benefits\ for\ people|drawing\ credit\ benefit\ for\ the\ office|drawing\ credit\ benefits\ for\ the\ office|offers\ drawing\ credit\ benefit|offers\ drawing\ credit\ benefits|drawing\ credit\ benefit\ at\ no\ cost|drawing\ credit\ benefits\ at\ no\ cost|drawing\ credit\ benefit\ annually|drawing\ credit\ benefits\ annually|drawing\ credit\ benefit\ yearly|drawing\ credit\ benefits\ yearly|drawing\ credit\ benefit\ for\ staff\ members|drawing\ credit\ benefits\ for\ staff\ members|drawing\ credit\ benefit\ of\ \$75|drawing\ credit\ benefit\ of\ \$150|drawing\ credit\ benefit\ of\ \$1000|yearly\ drawing\ credit\ benefit|yearly\ drawing\ credit\ benefits|we\ offer\ a\ drawing\ credit\ benefit|we\ offer\ drawing\ credit\ benefit|drawing\ credit\ benefit\ applies|drawing\ credit\ benefits\ apply|drawing\ credit\ benefit\ eligibility|drawing\ credit\ benefits\ eligibility|drawing\ credit\ benefit\ for\ freelancers|drawing\ credit\ benefits\ for\ freelancers|drawing\ credit\ benefit\ for\ gig\ workers|drawing\ credit\ benefit\ for\ shift\ workers|drawing\ credit\ benefit\ for\ night\ staff|drawing\ credit\ benefit\ for\ weekend\ staff|drawing\ credit\ benefit\ for\ hourly\ staff|drawing\ credit\ benefit\ for\ managers|drawing\ credit\ benefit\ for\ directors|drawing\ credit\ benefit\ for\ drivers|drawing\ credit\ benefit\ for\ nurses|drawing\ credit\ benefit\ for\ trainees|drawing\ credit\ benefit\ for\ part\-time\ workers|drawing\ credit\ benefits\ for\ part\-time\ workers|drawing\ credit\ benefit\ for\ full\-time\ workers|drawing\ credit\ benefits\ for\ full\-time\ workers|drawing\ credit\ benefit\ for\ our\ contractors|drawing\ credit\ benefits\ for\ our\ contractors|drawing\ credit\ benefit\ of\ \$250|drawing\ credit\ benefit\ of\ \$300|drawing\ credit\ benefit\ worth\ \$100|drawing\ credit\ benefit\ worth\ \$500|drawing\ credit\ benefit\ up\ to\ \$100|drawing\ credit\ benefits\ up\ to\ \$100|drawing\ credit\ benefit\ \(monthly\)|drawing\ credit\ benefits\ \(monthly\)|drawing\ credit\ benefit\ \(remote\)|drawing\ credit\ benefit\ \(for\ employees\)|drawing\ credit\ benefit\ subsidy|drawing\ credit\ benefit\ discount|drawing\ credit\ benefit\ voucher|subsidized\ drawing\ credit\ benefit|subsidized\ drawing\ credit\ benefits|company\ drawing\ credit\ benefit|company\ drawing\ credit\ benefits|drawing\ credit\ benefit\ –\ program|drawing\ credit\ benefit\ –\ included|drawing\ credit\ benefit!!|drawing\ credit\ benefits!!|drawing\ credit\ benefit!\?|drawing\ credit\ benefit\ for\ students|drawing\ credit\ benefits\ for\ students|drawing\ credit\ benefit\ for\ learners|drawing\ credit\ benefits\ for\ learners|drawing\ credit\ benefit\ for\ pupils|drawing\ credit\ benefit\ for\ teachers|drawing\ credit\ benefit\ for\ parents|drawing\ credit\ benefit\ for\ graduates|drawing\ credit\ benefit\ for\ alumni|drawing\ credit\ benefit\ for\ a\ student|student\ drawing\ credit\ benefit|student\ drawing\ credit\ benefits|drawing\ credit\ benefit\ credit|drawing\ credit\ benefits\ credit|drawing\ credit\ benefit\ credits|drawing\ credit\ benefit\ worth\ \$250|drawing\ credit\ benefits\ worth\ \$250|drawing\ credit\ benefit\ worth\ \$50|drawing\ credit\ benefit\ worth\ \$200|drawing\ credit\ benefit\ worth\ \$75|drawing\ credit\ benefit\ worth\ \$150|drawing\ credit\ benefit\ of\ \$500|drawing\ credit\ benefits\ of\ \$500|drawing\ credit\ benefit\ up\ to\ \$250|drawing\ credit\ benefits\ up\ to\ \$250|drawing\ credit\ benefit\ allowance|drawing\ credit\ benefits\ allowance|drawing\ credit\ benefit\ cashback|drawing\ credit\ benefit\ rebate|drawing\ credit\ benefit\ refund|drawing\ credit\ benefit\-programs|drawing\ credit\ benefits\-programs|drawing\ credit\ benefit\-plans|drawing\ credit\ benefit\-packages|drawing\ credit\ benefit–program|drawing\ credit\ benefit–programs|drawing\ credit\ benefit–plan|drawing\ credit\ benefit–plans|drawing\ credit\ benefit–package|drawing\ credit\ benefit–packages|drawing\ credit\ benefits–program|drawing\ credit\ benefits–programs|drawing\ credit\ benefit—program|drawing\ credit\ benefit—programs|drawing\ credit\ benefit—plan|drawing\ credit\ benefit—package|drawing\ credit\ benefit\ \(staff\)|drawing\ credit\ benefits\ \(staff\)|drawing\ credit\ benefit\ \(employees\)|drawing\ credit\ benefit\ \(team\)|drawing\ credit\ benefit\ \(all\ staff\)|drawing\ credit\ benefit\ \(everyone\)|drawing\ credit\ benefit\ \(for\ staff\)|no\ drawing\ credit\ benefit|no\ drawing\ credit\ benefits|drawing\ credit\ benefit\ policy|drawing\ credit\ benefits\ policy|drawing\ credit\ benefit\ policies|drawing\ credit\ benefits–plan|drawing\ credit\ benefits–plans|drawing\ credit\ benefits–package|drawing\ credit\ benefits–packages|drawing\ credit\ benefits—program|drawing\ credit\ benefits—programs|drawing\ credit\ benefits—plan|drawing\ credit\ benefits—plans|drawing\ credit\ benefits—package|drawing\ credit\ benefits—packages|drawing\ credit\ benefit—plans|drawing\ credit\ benefit—packages|drawing\ credit\ benefit\-perk|drawing\ credit\ benefit\-perks|drawing\ credit\ benefits\-perk|drawing\ credit\ benefit\-scheme|drawing\ credit\ benefit\-schemes|drawing\ credit\ benefit\-option|drawing\ credit\ benefit\-options|drawing\ credit\ benefit\-policy|drawing\ credit\ benefit\-policies|drawing\ credit\ benefit\-entitlement|drawing\ credit\ benefit\-reimbursement|drawing\ credit\ benefit\-stipend|drawing\ credit\ benefit\-allowance|a\ drawing\ credit\ benefit\ plan|a\ drawing\ credit\ benefit\ plans|a\ drawing\ credit\ benefit\ package|a\ drawing\ credit\ benefit\ packages|a\ drawing\ credit\ benefits\ plan|a\ drawing\ credit\ benefits\ package|a\ drawing\ credit\ benefit\ perk|a\ drawing\ credit\ benefit\ scheme|a\ drawing\ credit\ benefit\ policy|the\ drawing\ credit\ benefit\ plan|the\ drawing\ credit\ benefit\ package|the\ drawing\ credit\ benefits\ plan|the\ drawing\ credit\ benefits\ package|the\ drawing\ credit\ benefit\ perk|the\ drawing\ credit\ benefit\ scheme|drawing\ credit\ benefit\ today|drawing\ credit\ benefits\ today|drawing\ credit\ benefit\ now|drawing\ credit\ benefits\ now|drawing\ credit\ benefit\ plan\ today|drawing\ credit\ benefit\ program\ today|drawing\ credit\ benefit\ of\ \$400|drawing\ credit\ benefits\ of\ \$400|drawing\ credit\ benefit\ worth\ \$400|drawing\ credit\ benefits\ worth\ \$400|drawing\ credit\ benefit\ up\ to\ \$400|drawing\ credit\ benefits\ up\ to\ \$400|drawing\ credit\ benefit\ of\ \$600|drawing\ credit\ benefits\ of\ \$600|drawing\ credit\ benefit\ worth\ \$600|drawing\ credit\ benefits\ worth\ \$600|drawing\ credit\ benefit\ up\ to\ \$600|drawing\ credit\ benefits\ up\ to\ \$600|drawing\ credit\ benefit\ of\ \$800|drawing\ credit\ benefits\ of\ \$800|drawing\ credit\ benefit\ worth\ \$800|drawing\ credit\ benefits\ worth\ \$800|drawing\ credit\ benefit\ up\ to\ \$800|drawing\ credit\ benefits\ up\ to\ \$800|drawing\ credit\ benefit\ for\ dads|drawing\ credit\ benefits\ for\ dads|drawing\ credit\ benefit\ for\ fathers|drawing\ credit\ benefits\ for\ fathers|drawing\ credit\ benefits\ for\ parents|drawing\ credit\ benefit\ for\ crew|drawing\ credit\ benefits\ for\ crew|drawing\ credit\ benefit\ for\ aides|drawing\ credit\ benefits\ for\ aides|drawing\ credit\ benefit\ for\ temps|drawing\ credit\ benefits\ for\ temps|drawing\ credit\ benefit\ for\ helpers|drawing\ credit\ benefits\ for\ helpers|drawing\ credit\ benefit\ for\ apprentices|drawing\ credit\ benefits\ for\ apprentices|drawing\ credit\ benefit\ for\ applicants|drawing\ credit\ benefits\ for\ applicants|drawing\ credit\ benefit\ for\ candidates|drawing\ credit\ benefits\ for\ candidates|drawing\ credit\ benefit\ for\ executives|drawing\ credit\ benefits\ for\ executives|drawing\ credit\ benefit\ bonus|drawing\ credit\ benefits\ bonus|drawing\ credit\ benefit\ grant|drawing\ credit\ benefits\ grant|drawing\ credit\ benefit\ points|drawing\ credit\ benefits\ points|drawing\ credit\ benefit\ reward|drawing\ credit\ benefits\ reward|drawing\ credit\ benefit\ coverage|drawing\ credit\ benefits\ coverage|drawing\ credit\ benefit\ fund|drawing\ credit\ benefits\ fund|drawing\ credit\ benefit\ support|drawing\ credit\ benefits\ support|additional\ drawing\ credit\ benefit|additional\ drawing\ credit\ benefits|extra\ drawing\ credit\ benefit|extra\ drawing\ credit\ benefits|drawing\ credit\ benefit\ \$400|drawing\ credit\ benefits\ \$400|drawing\ credit\ benefit\ \$600|drawing\ credit\ benefits\ \$600|drawing\ credit\ benefit\ \$800|drawing\ credit\ benefits\ \$800|drawing\ credit\ benefit\ \$900|drawing\ credit\ benefits\ \$900|drawing\ credit\ benefit\ of\ \$900|drawing\ credit\ benefits\ of\ \$900|drawing\ credit\ benefit\ worth\ \$900|drawing\ credit\ benefits\ worth\ \$900|drawing\ credit\ benefit\ up\ to\ \$900|drawing\ credit\ benefits\ up\ to\ \$900|drawing\ credit\ benefit\ for\ moms|drawing\ credit\ benefits\ for\ moms|drawing\ credit\ benefit\ for\ mothers|drawing\ credit\ benefits\ for\ mothers|drawing\ credit\ benefit\ for\ kids|drawing\ credit\ benefits\ for\ kids|drawing\ credit\ benefit\ for\ children|drawing\ credit\ benefits\ for\ children|drawing\ credit\ benefit\ for\ seniors|drawing\ credit\ benefits\ for\ seniors|drawing\ credit\ benefit\ for\ retirees|drawing\ credit\ benefits\ for\ retirees|drawing\ credit\ benefit\ for\ veterans|drawing\ credit\ benefits\ for\ veterans|drawing\ credit\ benefit\ for\ spouses|drawing\ credit\ benefits\ for\ spouses|drawing\ credit\ benefit\ for\ partners|drawing\ credit\ benefits\ for\ partners|drawing\ credit\ benefit\ for\ families|drawing\ credit\ benefits\ for\ families|drawing\ credit\ benefit\ for\ dependents|drawing\ credit\ benefits\ for\ dependents|drawing\ credit\ benefit\ card|drawing\ credit\ benefits\ card|drawing\ credit\ benefit\ pass|drawing\ credit\ benefits\ pass|drawing\ credit\ benefit\ access|drawing\ credit\ benefits\ access|drawing\ credit\ benefit\ entry|drawing\ credit\ benefits\ entry|drawing\ credit\ benefit\ \$1000|drawing\ credit\ benefits\ \$1000|drawing\ credit\ benefit\ worth\ \$1000|drawing\ credit\ benefits\ worth\ \$1000|drawing\ credit\ benefit\ up\ to\ \$1000|drawing\ credit\ benefits\ up\ to\ \$1000|drawing\ credit\ benefit\ \$125|drawing\ credit\ benefits\ \$125|drawing\ credit\ benefit\ \$175|drawing\ credit\ benefits\ \$175|drawing\ credit\ benefit\ for\ grandparents|drawing\ credit\ benefits\ for\ grandparents|drawing\ credit\ benefit\ for\ toddlers|drawing\ credit\ benefits\ for\ toddlers|drawing\ credit\ benefit\ for\ infants|drawing\ credit\ benefits\ for\ infants|drawing\ credit\ benefit\ for\ babies|drawing\ credit\ benefits\ for\ babies|drawing\ credit\ benefit\ for\ teens|drawing\ credit\ benefits\ for\ teens|drawing\ credit\ benefit\ for\ teenagers|drawing\ credit\ benefits\ for\ teenagers|drawing\ credit\ benefit\ for\ adults|drawing\ credit\ benefits\ for\ adults|drawing\ credit\ benefit\ for\ women|drawing\ credit\ benefits\ for\ women|drawing\ credit\ benefit\ for\ men|drawing\ credit\ benefits\ for\ men|drawing\ credit\ benefit\ for\ girls|drawing\ credit\ benefits\ for\ girls|drawing\ credit\ benefit\ for\ boys|drawing\ credit\ benefits\ for\ boys|drawing\ credit\ benefit\ ticket|drawing\ credit\ benefits\ ticket|drawing\ credit\ benefits\ voucher|drawing\ credit\ benefit\ membership|drawing\ credit\ benefits\ membership|drawing\ credit\ benefit\ subscription|drawing\ credit\ benefits\ subscription|drawing\ credit\ benefit\ \$1500|drawing\ credit\ benefits\ \$1500|drawing\ credit\ benefit\ worth\ \$1500|drawing\ credit\ benefits\ worth\ \$1500|drawing\ credit\ benefit\ up\ to\ \$1500|drawing\ credit\ benefits\ up\ to\ \$1500|drawing\ credit\ benefit\ \$225|drawing\ credit\ benefits\ \$225|drawing\ credit\ benefit\ \$275|drawing\ credit\ benefits\ \$275|drawing\ credit\ benefit\ is\ included|drawing\ credit\ benefits\ are\ included|drawing\ credit\ benefit\ is\ provided|drawing\ credit\ benefits\ are\ provided|drawing\ credit\ benefit\ \-\ included|drawing\ credit\ benefits\ \-\ included|drawing\ credit\ benefit\ \-\ provided|drawing\ credit\ benefits\ \-\ provided|a\ monthly\ drawing\ credit\ benefit|a\ monthly\ drawing\ credit\ benefits|the\ monthly\ drawing\ credit\ benefit|drawing\ credit\ benefit\ per\ month|drawing\ credit\ benefits\ per\ month|drawing\ credit\ benefit\ per\ year|drawing\ credit\ benefits\ per\ year|drawing\ credit\ benefit\ \(worth\ \$100\)|drawing\ credit\ benefits\ \(worth\ \$100\)|drawing\ credit\ benefit\ \&\ more|drawing\ credit\ benefits\ \&\ more|drawing\ credit\ benefit\ from\ day\ one|drawing\ credit\ benefits\ from\ day\ one|drawing\ credit\ benefit\ for\ every\ employee|drawing\ credit\ benefits\ for\ every\ employee|drawing\ credit\ benefit\ for\ each\ employee|drawing\ credit\ benefits\ for\ each\ employee|drawing\ credit\ benefit\ for\ every\ worker|drawing\ credit\ benefits\ for\ every\ worker|drawing\ credit\ benefit\ for\ each\ worker|drawing\ credit\ benefits\ for\ each\ worker|drawing\ credit\ benefit\ for\ employee|drawing\ credit\ benefits\ for\ employee|drawing\ credit\ benefit\ for\ worker|drawing\ credit\ benefits\ for\ worker|drawing\ credit\ benefit\ for\ all\ the\ staff|drawing\ credit\ benefits\ for\ all\ the\ staff|drawing\ credit\ benefit\ for\ all\ the\ employees|drawing\ credit\ benefits\ for\ all\ the\ employees|drawing\ credit\ benefit\ perks|drawing\ credit\ benefits\ perks|drawing\ credit\ benefit\ weekly|drawing\ credit\ benefits\ weekly|drawing\ credit\ benefit\ \$700|drawing\ credit\ benefits\ \$700|drawing\ credit\ benefit\ \$500|drawing\ credit\ benefits\ \$500|drawing\ credit\ benefit\ worth\ \$950|drawing\ credit\ benefits\ worth\ \$950|drawing\ credit\ benefit\ worth\ \$700|drawing\ credit\ benefits\ worth\ \$700|drawing\ credit\ benefit\ up\ to\ \$700|drawing\ credit\ benefits\ up\ to\ \$700|drawing\ credit\ benefit\ for\ sons|drawing\ credit\ benefits\ for\ sons|drawing\ credit\ benefit\ for\ daughters|drawing\ credit\ benefits\ for\ daughters|drawing\ credit\ benefit\ for\ siblings|drawing\ credit\ benefits\ for\ siblings|drawing\ credit\ benefit\ for\ brothers|drawing\ credit\ benefits\ for\ brothers|drawing\ credit\ benefit\ for\ sisters|drawing\ credit\ benefits\ for\ sisters|drawing\ credit\ benefit\ for\ husbands|drawing\ credit\ benefits\ for\ husbands|drawing\ credit\ benefit\ for\ wives|drawing\ credit\ benefits\ for\ wives|drawing\ credit\ benefit\ for\ grandchildren|drawing\ credit\ benefits\ for\ grandchildren|drawing\ credit\ benefit\ for\ nieces|drawing\ credit\ benefits\ for\ nieces|drawing\ credit\ benefit\ for\ nephews|drawing\ credit\ benefits\ for\ nephews|drawing\ credit\ benefit\ for\ uncles|drawing\ credit\ benefits\ for\ uncles|drawing\ credit\ benefit\ for\ aunts|drawing\ credit\ benefits\ for\ aunts|drawing\ credit\ benefit\ for\ cousins|drawing\ credit\ benefits\ for\ cousins|drawing\ credit\ benefit\ wallet|drawing\ credit\ benefits\ wallet|drawing\ credit\ benefit\ gift|drawing\ credit\ benefits\ gift|drawing\ credit\ benefit\ coupon|drawing\ credit\ benefits\ coupon|drawing\ credit\ benefit\ deal|drawing\ credit\ benefits\ deal|drawing\ credit\ benefit\ credit\ card|drawing\ credit\ benefits\ credit\ card|drawing\ credit\ benefit\ gift\ card|drawing\ credit\ benefits\ gift\ card|drawing\ credit\ benefit\ \$2000|drawing\ credit\ benefits\ \$2000|drawing\ credit\ benefit\ worth\ \$2000|drawing\ credit\ benefits\ worth\ \$2000|drawing\ credit\ benefit\ up\ to\ \$2000|drawing\ credit\ benefits\ up\ to\ \$2000|drawing\ credit\ benefit\ \$325|drawing\ credit\ benefits\ \$325|drawing\ credit\ benefit\ \$375|drawing\ credit\ benefits\ \$375|drawing\ credit\ benefit…|drawing\ credit\ benefits…|drawing\ credit\ benefit\ …|drawing\ credit\ benefits\ …|drawing\ credit\ benefit\-|drawing\ credit\ benefits\-|drawing\ credit\ benefit\ \-|drawing\ credit\ benefits\ \-|drawing\ credit\ benefit–|drawing\ credit\ benefits–|drawing\ credit\ benefit—|drawing\ credit\ benefits—|drawing\ credit\ benefit\ wallet\ for\ employees|drawing\ credit\ benefits\ wallet\ for\ employees|drawing\ credit\ benefit\ wallet\ for\ staff|drawing\ credit\ benefits\ wallet\ for\ staff|drawing\ credit\ benefit\ for\ in\-laws|drawing\ credit\ benefits\ for\ in\-laws|drawing\ credit\ benefit\ for\ stepchildren|drawing\ credit\ benefits\ for\ stepchildren|drawing\ credit\ benefit\ for\ stepkids|drawing\ credit\ benefits\ for\ stepkids|drawing\ credit\ benefit\ for\ foster\ children|drawing\ credit\ benefits\ for\ foster\ children|drawing\ credit\ benefit\ for\ adopted\ children|drawing\ credit\ benefits\ for\ adopted\ children|drawing\ credit\ benefit\ for\ godchildren|drawing\ credit\ benefits\ for\ godchildren|drawing\ credit\ benefit\ for\ grandsons|drawing\ credit\ benefits\ for\ grandsons|drawing\ credit\ benefit\ for\ granddaughters|drawing\ credit\ benefits\ for\ granddaughters|drawing\ credit\ benefit\ for\ great\-grandchildren|drawing\ credit\ benefits\ for\ great\-grandchildren|drawing\ credit\ benefit\ for\ parents\-in\-law|drawing\ credit\ benefits\ for\ parents\-in\-law|drawing\ credit\ benefit\ for\ mothers\-in\-law|drawing\ credit\ benefits\ for\ mothers\-in\-law|drawing\ credit\ benefit\ for\ fathers\-in\-law|drawing\ credit\ benefits\ for\ fathers\-in\-law|drawing\ credit\ benefit\ for\ sisters\-in\-law|drawing\ credit\ benefits\ for\ sisters\-in\-law|drawing\ credit\ benefit\ for\ brothers\-in\-law|drawing\ credit\ benefits\ for\ brothers\-in\-law|drawing\ credit\ benefit\ check|drawing\ credit\ benefits\ check|drawing\ credit\ benefit\ payout|drawing\ credit\ benefits\ payout|drawing\ credit\ benefit\ app|drawing\ credit\ benefits\ app|drawing\ credit\ benefit\ portal|drawing\ credit\ benefits\ portal|drawing\ credit\ benefit\ account|drawing\ credit\ benefits\ account|drawing\ credit\ benefit\ balance|drawing\ credit\ benefits\ balance|drawing\ credit\ benefit\ \$2500|drawing\ credit\ benefits\ \$2500|drawing\ credit\ benefit\ worth\ \$2500|drawing\ credit\ benefits\ worth\ \$2500|drawing\ credit\ benefit\ up\ to\ \$2500|drawing\ credit\ benefits\ up\ to\ \$2500|drawing\ credit\ benefit\ \$100|drawing\ credit\ benefits\ \$100|drawing\ credit\ benefit\ \$425|drawing\ credit\ benefits\ \$425|drawing\ credit\ benefit\ \$475|drawing\ credit\ benefits\ \$475|drawing\ credit\ benefit\ each\ month|drawing\ credit\ benefits\ each\ month|drawing\ credit\ benefit\ every\ month|drawing\ credit\ benefits\ every\ month|drawing\ credit\ benefit\ each\ year|drawing\ credit\ benefits\ each\ year|drawing\ credit\ benefit\ every\ year|drawing\ credit\ benefits\ every\ year|drawing\ credit\ benefit\ each\ week|drawing\ credit\ benefits\ each\ week|drawing\ credit\ benefit\ every\ week|drawing\ credit\ benefits\ every\ week|drawing\ credit\ benefit\ each\ day|drawing\ credit\ benefits\ each\ day|drawing\ credit\ benefit\ every\ day|drawing\ credit\ benefits\ every\ day|drawing\ credit\ benefit\ per\ week|drawing\ credit\ benefits\ per\ week|drawing\ credit\ benefit\ per\ day|drawing\ credit\ benefits\ per\ day|drawing\ credit\ benefit;|drawing\ credit\ benefits;|drawing\ credit\ benefit,|drawing\ credit\ benefits,|drawing\ credit\ benefit\ check\ for\ employees|drawing\ credit\ benefits\ check\ for\ employees|drawing\ credit\ benefit\ account\ for\ staff|drawing\ credit\ benefits\ account\ for\ staff|free\ drawing\ credit\ benefits\ for\ all\ staff|free\ drawing\ credit\ benefit\ for\ all\ employees|free\ drawing\ credit\ benefits\ for\ all\ employees|free\ drawing\ credit\ benefits\ for\ team|free\ drawing\ credit\ benefit\ for\ volunteers|free\ drawing\ credit\ benefits\ for\ volunteers|free\ drawing\ credit\ benefit\ for\ workers|free\ drawing\ credit\ benefits\ for\ workers|free\ drawing\ credit\ benefit\ for\ everyone|free\ drawing\ credit\ benefits\ for\ everyone|free\ drawing\ credit\ benefit\ for\ team\ members|free\ drawing\ credit\ benefits\ for\ team\ members|free\ drawing\ credit\ benefit\ for\ colleagues|free\ drawing\ credit\ benefits\ for\ colleagues|includes\ drawing\ credit\ benefit\ for\ staff|includes\ drawing\ credit\ benefits\ for\ staff|includes\ drawing\ credit\ benefit\ for\ employees|includes\ drawing\ credit\ benefits\ for\ employees|includes\ drawing\ credit\ benefit\ for\ all\ staff|includes\ drawing\ credit\ benefits\ for\ all\ staff|includes\ drawing\ credit\ benefit\ for\ all\ employees|includes\ drawing\ credit\ benefits\ for\ all\ employees|includes\ drawing\ credit\ benefit\ for\ team|includes\ drawing\ credit\ benefits\ for\ team|includes\ drawing\ credit\ benefit\ for\ volunteers|includes\ drawing\ credit\ benefits\ for\ volunteers|includes\ drawing\ credit\ benefit\ for\ workers|includes\ drawing\ credit\ benefits\ for\ workers|includes\ drawing\ credit\ benefit\ for\ everyone|includes\ drawing\ credit\ benefits\ for\ everyone|includes\ drawing\ credit\ benefit\ for\ team\ members|includes\ drawing\ credit\ benefits\ for\ team\ members|includes\ drawing\ credit\ benefit\ for\ colleagues|includes\ drawing\ credit\ benefits\ for\ colleagues|with\ drawing\ credit\ benefit\ for\ staff|with\ drawing\ credit\ benefits\ for\ staff|with\ drawing\ credit\ benefit\ for\ employees|with\ drawing\ credit\ benefits\ for\ employees|with\ drawing\ credit\ benefit\ for\ all\ staff|with\ drawing\ credit\ benefits\ for\ all\ staff|with\ drawing\ credit\ benefit\ for\ all\ employees|with\ drawing\ credit\ benefits\ for\ all\ employees|with\ drawing\ credit\ benefit\ for\ team|with\ drawing\ credit\ benefits\ for\ team|with\ drawing\ credit\ benefit\ for\ volunteers|with\ drawing\ credit\ benefits\ for\ volunteers|with\ drawing\ credit\ benefit\ for\ workers|with\ drawing\ credit\ benefits\ for\ workers|with\ drawing\ credit\ benefit\ for\ everyone|with\ drawing\ credit\ benefits\ for\ everyone|with\ drawing\ credit\ benefit\ for\ team\ members|with\ drawing\ credit\ benefits\ for\ team\ members|with\ drawing\ credit\ benefit\ for\ colleagues|with\ drawing\ credit\ benefits\ for\ colleagues|our\ drawing\ credit\ benefits\ for\ employees|our\ drawing\ credit\ benefit\ for\ all\ staff|our\ drawing\ credit\ benefits\ for\ all\ staff|our\ drawing\ credit\ benefit\ for\ all\ employees|our\ drawing\ credit\ benefits\ for\ all\ employees|our\ drawing\ credit\ benefits\ for\ team|our\ drawing\ credit\ benefit\ for\ volunteers|our\ drawing\ credit\ benefits\ for\ volunteers|our\ drawing\ credit\ benefit\ for\ workers|our\ drawing\ credit\ benefits\ for\ workers|our\ drawing\ credit\ benefit\ for\ everyone|our\ drawing\ credit\ benefits\ for\ everyone|our\ drawing\ credit\ benefit\ for\ team\ members|our\ drawing\ credit\ benefits\ for\ team\ members|our\ drawing\ credit\ benefit\ for\ colleagues|our\ drawing\ credit\ benefits\ for\ colleagues|your\ drawing\ credit\ benefits\ for\ staff|your\ drawing\ credit\ benefit\ for\ employees|your\ drawing\ credit\ benefits\ for\ employees|your\ drawing\ credit\ benefit\ for\ all\ staff|your\ drawing\ credit\ benefits\ for\ all\ staff|your\ drawing\ credit\ benefit\ for\ all\ employees|your\ drawing\ credit\ benefits\ for\ all\ employees|your\ drawing\ credit\ benefit\ for\ team|your\ drawing\ credit\ benefits\ for\ team|your\ drawing\ credit\ benefit\ for\ volunteers|your\ drawing\ credit\ benefits\ for\ volunteers|your\ drawing\ credit\ benefit\ for\ workers|your\ drawing\ credit\ benefits\ for\ workers|your\ drawing\ credit\ benefit\ for\ everyone|your\ drawing\ credit\ benefits\ for\ everyone|your\ drawing\ credit\ benefit\ for\ team\ members|your\ drawing\ credit\ benefits\ for\ team\ members|your\ drawing\ credit\ benefit\ for\ colleagues|your\ drawing\ credit\ benefits\ for\ colleagues|drawing\ credit\ benefit\ for\ widows|drawing\ credit\ benefits\ for\ widows|drawing\ credit\ benefit\ for\ widowers|drawing\ credit\ benefits\ for\ widowers|drawing\ credit\ benefit\ for\ orphans|drawing\ credit\ benefits\ for\ orphans|drawing\ credit\ benefit\ for\ foster\ parents|drawing\ credit\ benefits\ for\ foster\ parents|drawing\ credit\ benefit\ for\ single\ parents|drawing\ credit\ benefits\ for\ single\ parents|drawing\ credit\ benefit\ for\ new\ parents|drawing\ credit\ benefits\ for\ new\ parents|drawing\ credit\ benefit\ for\ expecting\ mothers|drawing\ credit\ benefits\ for\ expecting\ mothers|drawing\ credit\ benefit\ for\ pregnant\ women|drawing\ credit\ benefits\ for\ pregnant\ women|drawing\ credit\ benefit\ helpline|drawing\ credit\ benefits\ helpline|drawing\ credit\ benefit\ hotline|drawing\ credit\ benefits\ hotline|drawing\ credit\ benefit\ center|drawing\ credit\ benefits\ center|drawing\ credit\ benefit\ centre|drawing\ credit\ benefits\ centre|drawing\ credit\ benefit\ office|drawing\ credit\ benefits\ office|drawing\ credit\ benefit\ desk|drawing\ credit\ benefits\ desk|drawing\ credit\ benefit\ line|drawing\ credit\ benefits\ line|drawing\ credit\ benefit\ \$3000|drawing\ credit\ benefits\ \$3000|drawing\ credit\ benefit\ worth\ \$3000|drawing\ credit\ benefits\ worth\ \$3000|drawing\ credit\ benefit\ up\ to\ \$3000|drawing\ credit\ benefits\ up\ to\ \$3000|drawing\ credit\ benefit\ \$525|drawing\ credit\ benefits\ \$525|drawing\ credit\ benefit\ \$575|drawing\ credit\ benefits\ \$575|drawing\ credit\ benefit\ twice\ a\ month|drawing\ credit\ benefits\ twice\ a\ month|drawing\ credit\ benefit\ twice\ a\ year|drawing\ credit\ benefits\ twice\ a\ year|drawing\ credit\ benefit\ once\ a\ month|drawing\ credit\ benefits\ once\ a\ month|drawing\ credit\ benefit\ once\ a\ year|drawing\ credit\ benefits\ once\ a\ year|drawing\ credit\ benefit\.\.|drawing\ credit\ benefits\.\.|free\ drawing\-credit\ benefit|free\ drawing\-credit\ benefits|includes\ drawing\-credit\ benefit|includes\ drawing\-credit\ benefits|with\ drawing\-credit\ benefit|with\ drawing\-credit\ benefits|our\ drawing\-credit\ benefit|our\ drawing\-credit\ benefits|your\ drawing\-credit\ benefit|your\ drawing\-credit\ benefits|a\ drawing\-credit\ benefits|the\ drawing\-credit\ benefit|monthly\ drawing\-credit\ benefit|monthly\ drawing\-credit\ benefits|annual\ drawing\-credit\ benefit|annual\ drawing\-credit\ benefits|generous\ drawing\-credit\ benefit|generous\ drawing\-credit\ benefits|paid\ drawing\-credit\ benefit|paid\ drawing\-credit\ benefits|drawing\-credit\ benefits\ for\ employees|drawing\-credit\ benefits\ for\ all\ staff|drawing\-credit\ benefits\ for\ all\ employees|drawing\-credit\ benefits\ for\ team|drawing\-credit\ benefit\ for\ volunteers|drawing\-credit\ benefits\ for\ volunteers|drawing\-credit\ benefit\ for\ workers|drawing\-credit\ benefits\ for\ workers|drawing\-credit\ benefit\ for\ everyone|drawing\-credit\ benefits\ for\ everyone|drawing\-credit\ benefit\ for\ team\ members|drawing\-credit\ benefits\ for\ team\ members|drawing\-credit\ benefit\ for\ colleagues|drawing\-credit\ benefits\ for\ colleagues|drawing\-credit\ benefit\ for\ contractors|drawing\-credit\ benefits\ for\ contractors|drawing\-credit\ benefit\ for\ interns|drawing\-credit\ benefits\ for\ interns|drawing\-credit\ benefit\ package|drawing\-credit\ benefits\ package|drawing\-credit\ benefit\ scheme|drawing\-credit\ benefits\ scheme|drawing\-credit\ benefit\ policy|drawing\-credit\ benefits\ policy|drawing\-credit\ benefit\ perk|drawing\-credit\ benefits\ perk|drawing\-credit\ benefit\ options|drawing\-credit\ benefits\ options|drawing\ credit\ benefit\ \$3500|drawing\ credit\ benefits\ \$3500|drawing\ credit\ benefit\ worth\ \$3500|drawing\ credit\ benefits\ worth\ \$3500|drawing\ credit\ benefit\ up\ to\ \$3500|drawing\ credit\ benefits\ up\ to\ \$3500|drawing\ credit\ benefit\ \$625|drawing\ credit\ benefits\ \$625|drawing\ credit\ benefit\ \$675|drawing\ credit\ benefits\ \$675|drawing\ credit\ benefit\ for\ stepparents|drawing\ credit\ benefits\ for\ stepparents|drawing\ credit\ benefit\ for\ stepmothers|drawing\ credit\ benefits\ for\ stepmothers|drawing\ credit\ benefit\ for\ stepfathers|drawing\ credit\ benefits\ for\ stepfathers|drawing\ credit\ benefit\ for\ godparents|drawing\ credit\ benefits\ for\ godparents|drawing\ credit\ benefit\ for\ godmothers|drawing\ credit\ benefits\ for\ godmothers|drawing\ credit\ benefit\ for\ godfathers|drawing\ credit\ benefits\ for\ godfathers|drawing\ credit\ benefit\ for\ boyfriends|drawing\ credit\ benefits\ for\ boyfriends|drawing\ credit\ benefit\ for\ girlfriends|drawing\ credit\ benefits\ for\ girlfriends|drawing\ credit\ benefit\ marketplace|drawing\ credit\ benefits\ marketplace|drawing\ credit\ benefit\ store|drawing\ credit\ benefits\ store|drawing\ credit\ benefit\ shop|drawing\ credit\ benefits\ shop|drawing\ credit\ benefit\ catalog|drawing\ credit\ benefits\ catalog|drawing\ credit\ benefit\ catalogue|drawing\ credit\ benefits\ catalogue|drawing\ credit\ benefit\ directory|drawing\ credit\ benefits\ directory|drawing\ credit\ benefit\ guide|drawing\ credit\ benefits\ guide|drawing\ credit\ benefit\ handbook|drawing\ credit\ benefits\ handbook|drawing\ credit\ benefit\ every\ other\ month|drawing\ credit\ benefits\ every\ other\ month|drawing\ credit\ benefit\ every\ other\ year|drawing\ credit\ benefits\ every\ other\ year|drawing\ credit\ benefit\ every\ other\ week|drawing\ credit\ benefits\ every\ other\ week|drawing\ credit\ benefit\ twice\ weekly|drawing\ credit\ benefits\ twice\ weekly|drawing\ credit\ benefit\ twice\ monthly|drawing\ credit\ benefits\ twice\ monthly|drawing\ credit\ benefit\ twice\ yearly|drawing\ credit\ benefits\ twice\ yearly|drawing\ credit\ benefit\ once\ weekly|drawing\ credit\ benefits\ once\ weekly|drawing\ credit\ benefits\.\.\.)[.!)]?$/.test(x));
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
