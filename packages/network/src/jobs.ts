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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:netball\ voucher\ benefit|netball\ voucher\ benefit\ program|netball\ voucher\ provided\ benefit|netball\ voucher\ allowance\ benefit|netball\ voucher\ stipend\ benefit|netball\ voucher\ coverage\ benefit|netball\ voucher\ perk\ benefit\ program|netball\ voucher\ access\ benefit\ program|netball\ voucher\ benefit\ provided|employee\ netball\ voucher\ benefit|netball\ voucher\ benefit\ program\ provided|netball\ voucher\ benefits|netball\ voucher\ benefit\ included|netball\ voucher\ benefit\ package|includes\ netball\ voucher\ benefit|free\ netball\ voucher\ benefit|netball\ voucher\ benefit\-program|netball\-voucher\ benefit\-program|netball\ voucher\ benefit\ plan|netball\ voucher\ benefit\ offered|netball\ voucher\ benefits\ program|netball\ voucher\-benefit|netball\-voucher\ benefit|netball\-voucher\-benefit|netball\ voucher\-benefit\ program|netball\ voucher\ benefits\ package|employee\ netball\ voucher\ benefits|netball\ voucher\ benefits\ included|netball\-voucher\ benefits|netball\ voucher\ benefits\ plan|netball\ voucher\ benefits\ offered|includes\ netball\ voucher\ benefits|free\ netball\ voucher\ benefits|a\ netball\ voucher\ benefit|the\ netball\ voucher\ benefit|\(netball\ voucher\ benefit\)|netball\ voucher\ benefit\?|netball\ voucher\ benefit:|netball–voucher\ benefit|a\ netball\ voucher\ benefits|the\ netball\ voucher\ benefits|free\ netball\ voucher\ benefits\ program|includes\ netball\ voucher\ benefit\ program|free\ netball\ voucher\ benefit\ program|netball\ voucher\ benefit\ available|netball\ voucher\ benefits\ available|our\ netball\ voucher\ benefit|with\ netball\ voucher\ benefit|netball\ voucher–benefit|netball\ voucher\ benefit\ for\ employees|netball\ voucher\ benefits\ for\ employees|netball\ voucher\ benefit\ for\ staff|netball\ voucher\ benefits\ for\ staff|netball\ voucher\ benefit\ for\ all\ staff|netball\ voucher\ benefits\ for\ all\ staff|netball—voucher\ benefit|netball\ voucher—benefit|netball—voucher\ benefits|netball\ voucher—benefits|netball–voucher\ benefits|netball\ voucher–benefits|netball\ voucher\-benefits|netball\-voucher\-benefits|netball\ voucher\-benefits\ program|netball\-voucher\ benefits\ program|netball\ voucher\ benefit\ for\ all\ employees|netball\ voucher\ benefits\ for\ all\ employees|netball\-voucher\ benefit\ program|netball\-voucher\ benefit\ plan|netball\-voucher\ benefits\ plan|netball\ voucher\ benefit\ programs|netball\ voucher\ benefits\ programs|netball\ voucher\ benefits\-program|netball–voucher\ benefit\ program|netball—voucher\ benefit\ program|a\ netball\ voucher\ benefit\ program|the\ netball\ voucher\ benefit\ program|a\ netball\ voucher\ benefits\ program|netball–voucher–benefit|netball–voucher–benefits|netball—voucher—benefit|netball\ voucher\ benefit\ for\ team|netball\ voucher\ benefits\ for\ team|netball\ voucher\ benefit\ for\ the\ team|netball\ voucher\ benefits\ for\ the\ team|including\ netball\ voucher\ benefit|including\ netball\ voucher\ benefits|includes\ a\ netball\ voucher\ benefit|includes\ the\ netball\ voucher\ benefit|including\ a\ netball\ voucher\ benefit|including\ the\ netball\ voucher\ benefit|your\ netball\ voucher\ benefit|netball\ voucher\ benefit\ packages|netball\ voucher\ benefit\ plans|netball\ voucher\ benefits\ packages|netball\ voucher\ benefits\ plans|netball\ voucher\ benefit\ for\ everyone|netball\ voucher\ benefits\ for\ everyone|netball\ voucher\ benefit\ for\ members|netball\ voucher\ benefit\ for\ workers|netball—voucher—benefits|netball\ voucher\ benefit\ for\ team\ members|netball\ voucher\ benefit\ for\ colleagues|netball\ voucher\ benefits\ for\ colleagues|netball\ voucher\ benefit\ for\ teammates|netball\ voucher\ benefits\ for\ teammates|netball\ voucher\ benefits\ for\ workers|netball\ voucher\ benefit\ for\ all\ workers|netball\ voucher\ benefit\ for\ personnel|netball\ voucher\ benefits\ for\ personnel|netball\ voucher\ benefits\ for\ all\ workers|netball\ voucher\ benefits\ for\ all\ members|netball\ voucher\ benefit\ for\ all\ members|netball\ voucher\ benefit\ program\ for\ employees|netball\ voucher\ benefits\ program\ for\ employees|netball\ voucher\ benefit\ plan\ for\ staff|netball\ voucher\ benefits\ plan\ for\ staff|netball\ voucher\ benefit\ program\ for\ staff|netball\ voucher\ benefit\ plan\ for\ employees|netball\ voucher\ benefits\ program\ for\ staff|netball\ voucher\ benefits\ plan\ for\ employees|netball\ voucher\ benefit\ for\ our\ staff|netball\ voucher\ benefits\ for\ our\ staff|netball\ voucher\ benefit\ for\ our\ team|netball\ voucher\ benefits\ for\ our\ team|netball\ voucher\ benefit\ for\ our\ employees|employee\ netball\ voucher\ benefit\ program|employee\ netball\ voucher\ benefits\ program|employee\ netball\ voucher\ benefit\ plan|employees\ netball\ voucher\ benefit\ program|staff\ netball\ voucher\ benefit\ program|monthly\ netball\ voucher\ benefit|monthly\ netball\ voucher\ benefits|monthly\ netball\ voucher\ benefit\ program|monthly\ netball\ voucher\ benefits\ program|monthly\ netball\ voucher\ benefit\ plan|monthly\ netball\ voucher\ benefits\ plan|free\ netball\ voucher\ benefit\ plan|free\ netball\ voucher\ benefits\ plan|netball\ voucher\ benefit\ plan\ provided|netball\ voucher\ benefits\ plan\ provided|netball\ voucher\ benefit\ package\ provided|our\ netball\ voucher\ benefits|netball\-voucher\ benefit\ for\ staff|netball\-voucher\ benefits\ for\ staff|netball\-voucher\ benefit\ for\ employees|netball\-voucher\ benefit\ for\ team|netball\-voucher\ benefit\ for\ all\ employees|netball\-voucher\ benefit\ for\ all\ staff|netball\ voucher\ benefit\ for\ contractors|netball\ voucher\ benefits\ for\ contractors|netball\ voucher\ benefit\ scheme|netball\ voucher\ benefits\ scheme|a\ netball\-voucher\-benefit|a\ netball\-voucher\ benefit|a\ netball\ voucher\-benefit|the\ netball\-voucher\-benefit|the\ netball\-voucher\ benefits|the\ netball\ voucher\-benefits|the\ netball\-voucher\-benefits|netball\-voucher\ benefits\ programs|netball\-voucher\-benefits\ programs|netball\ voucher\-benefits\ programs|annual\ netball\ voucher\ benefit|annual\ netball\ voucher\ benefits|annual\ netball\ voucher\ benefit\ program|annual\ netball\ voucher\ benefit\ plan|netball\ voucher\ benefit\ for\ interns|netball\ voucher\ benefits\ for\ interns|netball\ voucher\ benefit\ program\ for\ interns|generous\ netball\ voucher\ benefit|generous\ netball\ voucher\ benefits|netball\ voucher\ benefit\ for\ you|netball\ voucher\ benefits\ for\ you|with\ a\ netball\ voucher\ benefit|with\ a\ netball\ voucher\ benefits|netball\ voucher\ benefit\ program\ for\ team|netball\ voucher\ benefits\ program\ for\ team|netball\ voucher\ benefit\ plan\ for\ team|netball\ voucher\ benefits\ plan\ for\ team|netball\ voucher\ benefit\ program\ for\ the\ team|netball\ voucher\ benefit\ plan\ for\ the\ team|netball\ voucher\ benefit\ program\ for\ our\ team|netball\ voucher\ benefit\ plan\ for\ our\ team|netball\ voucher\ benefit\ package\ for\ team|netball\ voucher\ benefits\ package\ for\ team|netball\ voucher\ benefit\ programs\ for\ team|netball\ voucher\ benefit\ plans\ for\ team|netball\ voucher\ benefit\ for\ new\ hires|netball\ voucher\ benefits\ for\ new\ hires|netball\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ netball\ voucher\ benefit|quarterly\ netball\ voucher\ benefits|quarterly\ netball\ voucher\ benefit\ program|quarterly\ netball\ voucher\ benefit\ plan|netball\ vouchers\ benefit|netball\ vouchers\ benefits|netball\ voucher\ benefit\ monthly|netball\ voucher\ benefits\ monthly|wellness\ netball\ voucher\ benefit|netball\ voucher\ benefit\.\.\.|netball\ voucher\ benefit\ program\ for\ all\ employees|netball\ voucher\ benefit\ plan\ for\ all\ staff|netball\ voucher\ benefit\ package\ for\ employees|netball\ voucher\ benefit\ program\ for\ contractors|netball\ voucher\ benefit\ scheme\ for\ employees|netball\ voucher\ benefit\ for\ all\ team\ members|netball\ voucher\ benefit\ available\ for\ employees|netball\ voucher\ benefit\ included\ for\ staff|netball\ voucher\ benefit\ stipend|netball\ voucher\ benefit\ of\ \$100|netball\ voucher\ benefits\ program\ for\ all\ employees|netball\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ netball\ voucher\ benefit|free\ monthly\ netball\ voucher\ benefits|monthly\ free\ netball\ voucher\ benefit|free\ weekly\ netball\ voucher\ benefit|free\ annual\ netball\ voucher\ benefit|free\ quarterly\ netball\ voucher\ benefit|weekly\ netball\ voucher\ benefit|weekly\ netball\ voucher\ benefits|daily\ netball\ voucher\ benefit|daily\ netball\ voucher\ benefits|generous\ netball\ voucher\ benefit\ program|generous\ netball\ voucher\ benefits\ program|generous\ netball\ voucher\ benefit\ plan|generous\ netball\ voucher\ benefit\ package|monthly\ netball\ voucher\ benefit\ package|monthly\ netball\ voucher\ benefits\ package|annual\ netball\ voucher\ benefit\ package|quarterly\ netball\ voucher\ benefit\ package|weekly\ netball\ voucher\ benefit\ package|monthly\ netball\ voucher\ stipend\ benefit|netball\ voucher\ benefit\ entitlement|netball\ voucher\ benefits\ entitlement|netball\ voucher\ benefit\ offer|netball\ voucher\ benefits\ offer|netball\ voucher\ benefit\ perk|netball\ voucher\ benefits\ perk|netball\ voucher\ benefit\ available\ for\ staff|netball\ voucher\ benefit\ \(included\)|netball\ voucher\ benefits\ \(included\)|free\ netball\ voucher\ benefit\ for\ staff|free\ netball\ voucher\ benefits\ for\ staff|free\ netball\ voucher\ benefit\ for\ employees|free\ netball\ voucher\ benefits\ for\ employees|free\ netball\ voucher\ benefit\ for\ team|free\ netball\ voucher\ benefit\ for\ all\ staff|free\ netball\ voucher\ benefit\ for\ our\ staff|free\ netball\ voucher\ benefit\ for\ our\ team|our\ netball\ voucher\ benefit\ program|our\ netball\ voucher\ benefits\ program|our\ netball\ voucher\ benefit\ plan|our\ netball\ voucher\ benefits\ plan|our\ netball\ voucher\ benefit\ package|our\ netball\ voucher\ benefits\ package|your\ netball\ voucher\ benefit\ program|your\ netball\ voucher\ benefit\ plan|netball\ voucher\ benefit\ for\ remote\ staff|netball\ voucher\ benefits\ for\ remote\ staff|netball\ voucher\ benefit\ for\ remote\ employees|netball\ voucher\ benefits\ for\ remote\ employees|netball\ voucher\ benefit\ for\ remote\ team|netball\ voucher\ benefit\ for\ remote\ workers|netball\ voucher\ benefit\ for\ remote\ team\ members|remote\ netball\ voucher\ benefit|remote\ netball\ voucher\ benefits|remote\ netball\ voucher\ benefit\ program|netball\ voucher\ benefit\ for\ hybrid\ staff|netball\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ netball\ voucher\ benefit|netball\ voucher\ benefit\ for\ on\-site\ staff|staff\ netball\ voucher\ benefit|staff\ netball\ voucher\ benefits|netball\ voucher\ benefit\ schemes|netball\ voucher\ benefits\ schemes|netball\ voucher\ benefit\ of\ \$50|netball\ voucher\ benefits\ of\ \$50|netball\ voucher\ benefit\ of\ \$25|netball\ voucher\ benefit\ of\ \$200|monthly\ free\ netball\ voucher\ benefits|free\ monthly\ netball\ voucher\ benefit\ program|with\ netball\ voucher\ benefits|with\ the\ netball\ voucher\ benefit|with\ the\ netball\ voucher\ benefits|our\ netball\ voucher\ benefit\ for\ staff|our\ netball\ voucher\ benefits\ for\ staff|our\ netball\ voucher\ benefit\ for\ employees|our\ netball\ voucher\ benefit\ for\ team|your\ netball\ voucher\ benefit\ for\ staff|netball\ voucher\ benefits\ provided|netball\ voucher\ benefit\ provided\ for\ staff|weekly\ netball\ voucher\ benefit\ program|weekly\ netball\ voucher\ benefits\ program|weekly\ netball\ voucher\ benefit\ plan|daily\ netball\ voucher\ benefit\ program|netball\ voucher\ benefit\ for\ part\-timers|netball\ voucher\ benefits\ for\ part\-timers|netball\ voucher\ benefit\ for\ part\-time\ staff|netball\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ netball\ voucher\ benefit|complimentary\ netball\ voucher\ benefits|netball\ voucher\ benefit\ for\ vendors|netball\ voucher\ benefits\ for\ vendors|netball\ voucher\ benefit\ onsite|netball\ voucher\ benefits\ onsite|netball\ voucher\ benefit\ on\-site|netball\ voucher\ benefit\ for\ seasonal\ staff|netball\ voucher\ benefits\ for\ seasonal\ staff|netball\ voucher\ benefit\ for\ temporary\ staff|netball\ voucher\ benefits\ for\ temporary\ staff|netball\ voucher\ benefit\ for\ contract\ staff|netball\ voucher\ benefits\ for\ contract\ staff|netball\ voucher\ benefits\ for\ on\-site\ staff|netball\ voucher\ benefits\ for\ on\-site\ employees|netball\ voucher\ benefits\ for\ hybrid\ staff|netball\ voucher\ benefits\ for\ hybrid\ employees|netball\ voucher\ benefit\ for\ hybrid\ team|netball\ voucher\ benefits\ for\ hybrid\ team|netball\ voucher\ benefits\ for\ remote\ workers|netball\ voucher\ benefit\ for\ on\-site\ team|netball\ voucher\ benefits\ for\ on\-site\ team|netball\ voucher\ benefit\ for\ on\-site\ workers|netball\ voucher\ benefits\ for\ on\-site\ workers|netball\ voucher\ benefit\ included\ for\ everyone|netball\ voucher\ benefits\ included\ for\ everyone|netball\ voucher\ benefit\ \(free\)|netball\ voucher\ benefits\ \(free\)|netball\ voucher\ benefit\ for\ seasonal\ employees|netball\ voucher\ benefit\ for\ temporary\ employees|seasonal\ netball\ voucher\ benefit|temporary\ netball\ voucher\ benefit|netball\ voucher\ benefit\ for\ seasonal\ workers|netball\ voucher\ benefits\ for\ seasonal\ workers|netball\ voucher\ benefit\ for\ contract\ workers|netball\ voucher\ benefits\ for\ contract\ workers|netball\ voucher\ benefit\ for\ hybrid\ workers|netball\ voucher\ benefits\ for\ hybrid\ workers|netball\ voucher\ benefit\ options|netball\ voucher\ benefits\ options|netball\ voucher\ benefit\ option|netball\ voucher\ benefit\ for\ volunteers|netball\ voucher\ benefits\ for\ volunteers|netball\ voucher\ benefits\?|netball\ voucher\ benefits:|netball\ voucher\ benefits\.|netball\ voucher\ benefits!|netball\ voucher\ benefits\)|netball\ voucher\ benefit\ included\ for\ all|employees\ netball\ voucher\ benefit|employees\ netball\ voucher\ benefits|a\ netball\ voucher\ benefit\ for\ employees|a\ netball\ voucher\ benefit\ for\ staff|the\ netball\ voucher\ benefit\ for\ employees|the\ netball\ voucher\ benefit\ for\ staff|netball\ voucher\ benefit\ for\ the\ whole\ team|netball\ voucher\ benefits\ for\ the\ whole\ team|netball\ voucher\ benefit\ for\ everybody|netball\ voucher\ benefits\ for\ everybody|paid\ netball\ voucher\ benefit|paid\ netball\ voucher\ benefits|netball\ voucher\ benefit\ reimbursement|netball\ voucher\ benefits\ reimbursement|netball\ voucher\ benefit\ for\ new\ staff|netball\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ netball\ voucher\ benefit|includes\ generous\ netball\ voucher\ benefit|netball\ voucher\ benefit\ for\ new\ employees|netball\ voucher\ benefits\ for\ new\ employees|netball\ voucher\ benefit\ for\ all|netball\ voucher\ benefits\ for\ all|netball\ voucher\ benefit\ for\ the\ staff|netball\ voucher\ benefits\ for\ the\ staff|netball\ voucher\ benefit\ for\ the\ employees|netball\ voucher\ benefits\ for\ the\ employees|netball\ voucher\ benefit\ for\ people|netball\ voucher\ benefits\ for\ people|netball\ voucher\ benefit\ for\ the\ office|netball\ voucher\ benefits\ for\ the\ office|offers\ netball\ voucher\ benefit|offers\ netball\ voucher\ benefits|netball\ voucher\ benefit\ at\ no\ cost|netball\ voucher\ benefits\ at\ no\ cost|netball\ voucher\ benefit\ annually|netball\ voucher\ benefits\ annually|netball\ voucher\ benefit\ yearly|netball\ voucher\ benefits\ yearly|netball\ voucher\ benefit\ for\ staff\ members|netball\ voucher\ benefits\ for\ staff\ members|netball\ voucher\ benefit\ of\ \$75|netball\ voucher\ benefit\ of\ \$150|netball\ voucher\ benefit\ of\ \$1000|yearly\ netball\ voucher\ benefit|yearly\ netball\ voucher\ benefits|we\ offer\ a\ netball\ voucher\ benefit|we\ offer\ netball\ voucher\ benefit|netball\ voucher\ benefit\ applies|netball\ voucher\ benefits\ apply|netball\ voucher\ benefit\ eligibility|netball\ voucher\ benefits\ eligibility|netball\ voucher\ benefit\ for\ freelancers|netball\ voucher\ benefits\ for\ freelancers|netball\ voucher\ benefit\ for\ gig\ workers|netball\ voucher\ benefit\ for\ shift\ workers|netball\ voucher\ benefit\ for\ night\ staff|netball\ voucher\ benefit\ for\ weekend\ staff|netball\ voucher\ benefit\ for\ hourly\ staff|netball\ voucher\ benefit\ for\ managers|netball\ voucher\ benefit\ for\ directors|netball\ voucher\ benefit\ for\ drivers|netball\ voucher\ benefit\ for\ nurses|netball\ voucher\ benefit\ for\ trainees|netball\ voucher\ benefit\ for\ part\-time\ workers|netball\ voucher\ benefits\ for\ part\-time\ workers|netball\ voucher\ benefit\ for\ full\-time\ workers|netball\ voucher\ benefits\ for\ full\-time\ workers|netball\ voucher\ benefit\ for\ our\ contractors|netball\ voucher\ benefits\ for\ our\ contractors|netball\ voucher\ benefit\ of\ \$250|netball\ voucher\ benefit\ of\ \$300|netball\ voucher\ benefit\ worth\ \$100|netball\ voucher\ benefit\ worth\ \$500|netball\ voucher\ benefit\ up\ to\ \$100|netball\ voucher\ benefits\ up\ to\ \$100|netball\ voucher\ benefit\ \(monthly\)|netball\ voucher\ benefits\ \(monthly\)|netball\ voucher\ benefit\ \(remote\)|netball\ voucher\ benefit\ \(for\ employees\)|netball\ voucher\ benefit\ subsidy|netball\ voucher\ benefit\ discount|netball\ voucher\ benefit\ voucher|subsidized\ netball\ voucher\ benefit|subsidized\ netball\ voucher\ benefits|company\ netball\ voucher\ benefit|company\ netball\ voucher\ benefits|netball\ voucher\ benefit\ –\ program|netball\ voucher\ benefit\ –\ included|netball\ voucher\ benefit!!|netball\ voucher\ benefits!!|netball\ voucher\ benefit!\?|netball\ voucher\ benefit\ for\ students|netball\ voucher\ benefits\ for\ students|netball\ voucher\ benefit\ for\ learners|netball\ voucher\ benefits\ for\ learners|netball\ voucher\ benefit\ for\ pupils|netball\ voucher\ benefit\ for\ teachers|netball\ voucher\ benefit\ for\ parents|netball\ voucher\ benefit\ for\ graduates|netball\ voucher\ benefit\ for\ alumni|netball\ voucher\ benefit\ for\ a\ student|student\ netball\ voucher\ benefit|student\ netball\ voucher\ benefits|netball\ voucher\ benefit\ credit|netball\ voucher\ benefits\ credit|netball\ voucher\ benefit\ credits|netball\ voucher\ benefit\ worth\ \$250|netball\ voucher\ benefits\ worth\ \$250|netball\ voucher\ benefit\ worth\ \$50|netball\ voucher\ benefit\ worth\ \$200|netball\ voucher\ benefit\ worth\ \$75|netball\ voucher\ benefit\ worth\ \$150|netball\ voucher\ benefit\ of\ \$500|netball\ voucher\ benefits\ of\ \$500|netball\ voucher\ benefit\ up\ to\ \$250|netball\ voucher\ benefits\ up\ to\ \$250|netball\ voucher\ benefit\ allowance|netball\ voucher\ benefits\ allowance|netball\ voucher\ benefit\ cashback|netball\ voucher\ benefit\ rebate|netball\ voucher\ benefit\ refund|netball\ voucher\ benefit\-programs|netball\ voucher\ benefits\-programs|netball\ voucher\ benefit\-plans|netball\ voucher\ benefit\-packages|netball\ voucher\ benefit–program|netball\ voucher\ benefit–programs|netball\ voucher\ benefit–plan|netball\ voucher\ benefit–plans|netball\ voucher\ benefit–package|netball\ voucher\ benefit–packages|netball\ voucher\ benefits–program|netball\ voucher\ benefits–programs|netball\ voucher\ benefit—program|netball\ voucher\ benefit—programs|netball\ voucher\ benefit—plan|netball\ voucher\ benefit—package|netball\ voucher\ benefit\ \(staff\)|netball\ voucher\ benefits\ \(staff\)|netball\ voucher\ benefit\ \(employees\)|netball\ voucher\ benefit\ \(team\)|netball\ voucher\ benefit\ \(all\ staff\)|netball\ voucher\ benefit\ \(everyone\)|netball\ voucher\ benefit\ \(for\ staff\)|no\ netball\ voucher\ benefit|no\ netball\ voucher\ benefits|netball\ voucher\ benefit\ policy|netball\ voucher\ benefits\ policy|netball\ voucher\ benefit\ policies|netball\ voucher\ benefits–plan|netball\ voucher\ benefits–plans|netball\ voucher\ benefits–package|netball\ voucher\ benefits–packages|netball\ voucher\ benefits—program|netball\ voucher\ benefits—programs|netball\ voucher\ benefits—plan|netball\ voucher\ benefits—plans|netball\ voucher\ benefits—package|netball\ voucher\ benefits—packages|netball\ voucher\ benefit—plans|netball\ voucher\ benefit—packages|netball\ voucher\ benefit\-perk|netball\ voucher\ benefit\-perks|netball\ voucher\ benefits\-perk|netball\ voucher\ benefit\-scheme|netball\ voucher\ benefit\-schemes|netball\ voucher\ benefit\-option|netball\ voucher\ benefit\-options|netball\ voucher\ benefit\-policy|netball\ voucher\ benefit\-policies|netball\ voucher\ benefit\-entitlement|netball\ voucher\ benefit\-reimbursement|netball\ voucher\ benefit\-stipend|netball\ voucher\ benefit\-allowance|a\ netball\ voucher\ benefit\ plan|a\ netball\ voucher\ benefit\ plans|a\ netball\ voucher\ benefit\ package|a\ netball\ voucher\ benefit\ packages|a\ netball\ voucher\ benefits\ plan|a\ netball\ voucher\ benefits\ package|a\ netball\ voucher\ benefit\ perk|a\ netball\ voucher\ benefit\ scheme|a\ netball\ voucher\ benefit\ policy|the\ netball\ voucher\ benefit\ plan|the\ netball\ voucher\ benefit\ package|the\ netball\ voucher\ benefits\ plan|the\ netball\ voucher\ benefits\ package|the\ netball\ voucher\ benefit\ perk|the\ netball\ voucher\ benefit\ scheme|netball\ voucher\ benefit\ today|netball\ voucher\ benefits\ today|netball\ voucher\ benefit\ now|netball\ voucher\ benefits\ now|netball\ voucher\ benefit\ plan\ today|netball\ voucher\ benefit\ program\ today|netball\ voucher\ benefit\ of\ \$400|netball\ voucher\ benefits\ of\ \$400|netball\ voucher\ benefit\ worth\ \$400|netball\ voucher\ benefits\ worth\ \$400|netball\ voucher\ benefit\ up\ to\ \$400|netball\ voucher\ benefits\ up\ to\ \$400|netball\ voucher\ benefit\ of\ \$600|netball\ voucher\ benefits\ of\ \$600|netball\ voucher\ benefit\ worth\ \$600|netball\ voucher\ benefits\ worth\ \$600|netball\ voucher\ benefit\ up\ to\ \$600|netball\ voucher\ benefits\ up\ to\ \$600|netball\ voucher\ benefit\ of\ \$800|netball\ voucher\ benefits\ of\ \$800|netball\ voucher\ benefit\ worth\ \$800|netball\ voucher\ benefits\ worth\ \$800|netball\ voucher\ benefit\ up\ to\ \$800|netball\ voucher\ benefits\ up\ to\ \$800|netball\ voucher\ benefit\ for\ dads|netball\ voucher\ benefits\ for\ dads|netball\ voucher\ benefit\ for\ fathers|netball\ voucher\ benefits\ for\ fathers|netball\ voucher\ benefits\ for\ parents|netball\ voucher\ benefit\ for\ crew|netball\ voucher\ benefits\ for\ crew|netball\ voucher\ benefit\ for\ aides|netball\ voucher\ benefits\ for\ aides|netball\ voucher\ benefit\ for\ temps|netball\ voucher\ benefits\ for\ temps|netball\ voucher\ benefit\ for\ helpers|netball\ voucher\ benefits\ for\ helpers|netball\ voucher\ benefit\ for\ apprentices|netball\ voucher\ benefits\ for\ apprentices|netball\ voucher\ benefit\ for\ applicants|netball\ voucher\ benefits\ for\ applicants|netball\ voucher\ benefit\ for\ candidates|netball\ voucher\ benefits\ for\ candidates|netball\ voucher\ benefit\ for\ executives|netball\ voucher\ benefits\ for\ executives|netball\ voucher\ benefit\ bonus|netball\ voucher\ benefits\ bonus|netball\ voucher\ benefit\ grant|netball\ voucher\ benefits\ grant|netball\ voucher\ benefit\ points|netball\ voucher\ benefits\ points|netball\ voucher\ benefit\ reward|netball\ voucher\ benefits\ reward|netball\ voucher\ benefit\ coverage|netball\ voucher\ benefits\ coverage|netball\ voucher\ benefit\ fund|netball\ voucher\ benefits\ fund|netball\ voucher\ benefit\ support|netball\ voucher\ benefits\ support|additional\ netball\ voucher\ benefit|additional\ netball\ voucher\ benefits|extra\ netball\ voucher\ benefit|extra\ netball\ voucher\ benefits|netball\ voucher\ benefit\ \$400|netball\ voucher\ benefits\ \$400|netball\ voucher\ benefit\ \$600|netball\ voucher\ benefits\ \$600|netball\ voucher\ benefit\ \$800|netball\ voucher\ benefits\ \$800|netball\ voucher\ benefit\ \$900|netball\ voucher\ benefits\ \$900|netball\ voucher\ benefit\ of\ \$900|netball\ voucher\ benefits\ of\ \$900|netball\ voucher\ benefit\ worth\ \$900|netball\ voucher\ benefits\ worth\ \$900|netball\ voucher\ benefit\ up\ to\ \$900|netball\ voucher\ benefits\ up\ to\ \$900|netball\ voucher\ benefit\ for\ moms|netball\ voucher\ benefits\ for\ moms|netball\ voucher\ benefit\ for\ mothers|netball\ voucher\ benefits\ for\ mothers|netball\ voucher\ benefit\ for\ kids|netball\ voucher\ benefits\ for\ kids|netball\ voucher\ benefit\ for\ children|netball\ voucher\ benefits\ for\ children|netball\ voucher\ benefit\ for\ seniors|netball\ voucher\ benefits\ for\ seniors|netball\ voucher\ benefit\ for\ retirees|netball\ voucher\ benefits\ for\ retirees|netball\ voucher\ benefit\ for\ veterans|netball\ voucher\ benefits\ for\ veterans|netball\ voucher\ benefit\ for\ spouses|netball\ voucher\ benefits\ for\ spouses|netball\ voucher\ benefit\ for\ partners|netball\ voucher\ benefits\ for\ partners|netball\ voucher\ benefit\ for\ families|netball\ voucher\ benefits\ for\ families|netball\ voucher\ benefit\ for\ dependents|netball\ voucher\ benefits\ for\ dependents|netball\ voucher\ benefit\ card|netball\ voucher\ benefits\ card|netball\ voucher\ benefit\ pass|netball\ voucher\ benefits\ pass|netball\ voucher\ benefit\ access|netball\ voucher\ benefits\ access|netball\ voucher\ benefit\ entry|netball\ voucher\ benefits\ entry|netball\ voucher\ benefit\ \$1000|netball\ voucher\ benefits\ \$1000|netball\ voucher\ benefit\ worth\ \$1000|netball\ voucher\ benefits\ worth\ \$1000|netball\ voucher\ benefit\ up\ to\ \$1000|netball\ voucher\ benefits\ up\ to\ \$1000|netball\ voucher\ benefit\ \$125|netball\ voucher\ benefits\ \$125|netball\ voucher\ benefit\ \$175|netball\ voucher\ benefits\ \$175|netball\ voucher\ benefit\ for\ grandparents|netball\ voucher\ benefits\ for\ grandparents|netball\ voucher\ benefit\ for\ toddlers|netball\ voucher\ benefits\ for\ toddlers|netball\ voucher\ benefit\ for\ infants|netball\ voucher\ benefits\ for\ infants|netball\ voucher\ benefit\ for\ babies|netball\ voucher\ benefits\ for\ babies|netball\ voucher\ benefit\ for\ teens|netball\ voucher\ benefits\ for\ teens|netball\ voucher\ benefit\ for\ teenagers|netball\ voucher\ benefits\ for\ teenagers|netball\ voucher\ benefit\ for\ adults|netball\ voucher\ benefits\ for\ adults|netball\ voucher\ benefit\ for\ women|netball\ voucher\ benefits\ for\ women|netball\ voucher\ benefit\ for\ men|netball\ voucher\ benefits\ for\ men|netball\ voucher\ benefit\ for\ girls|netball\ voucher\ benefits\ for\ girls|netball\ voucher\ benefit\ for\ boys|netball\ voucher\ benefits\ for\ boys|netball\ voucher\ benefit\ ticket|netball\ voucher\ benefits\ ticket|netball\ voucher\ benefits\ voucher|netball\ voucher\ benefit\ membership|netball\ voucher\ benefits\ membership|netball\ voucher\ benefit\ subscription|netball\ voucher\ benefits\ subscription|netball\ voucher\ benefit\ \$1500|netball\ voucher\ benefits\ \$1500|netball\ voucher\ benefit\ worth\ \$1500|netball\ voucher\ benefits\ worth\ \$1500|netball\ voucher\ benefit\ up\ to\ \$1500|netball\ voucher\ benefits\ up\ to\ \$1500|netball\ voucher\ benefit\ \$225|netball\ voucher\ benefits\ \$225|netball\ voucher\ benefit\ \$275|netball\ voucher\ benefits\ \$275|netball\ voucher\ benefit\ is\ included|netball\ voucher\ benefits\ are\ included|netball\ voucher\ benefit\ is\ provided|netball\ voucher\ benefits\ are\ provided|netball\ voucher\ benefit\ \-\ included|netball\ voucher\ benefits\ \-\ included|netball\ voucher\ benefit\ \-\ provided|netball\ voucher\ benefits\ \-\ provided|a\ monthly\ netball\ voucher\ benefit|a\ monthly\ netball\ voucher\ benefits|the\ monthly\ netball\ voucher\ benefit|netball\ voucher\ benefit\ per\ month|netball\ voucher\ benefits\ per\ month|netball\ voucher\ benefit\ per\ year|netball\ voucher\ benefits\ per\ year|netball\ voucher\ benefit\ \(worth\ \$100\)|netball\ voucher\ benefits\ \(worth\ \$100\)|netball\ voucher\ benefit\ \&\ more|netball\ voucher\ benefits\ \&\ more|netball\ voucher\ benefit\ from\ day\ one|netball\ voucher\ benefits\ from\ day\ one|netball\ voucher\ benefit\ for\ every\ employee|netball\ voucher\ benefits\ for\ every\ employee|netball\ voucher\ benefit\ for\ each\ employee|netball\ voucher\ benefits\ for\ each\ employee|netball\ voucher\ benefit\ for\ every\ worker|netball\ voucher\ benefits\ for\ every\ worker|netball\ voucher\ benefit\ for\ each\ worker|netball\ voucher\ benefits\ for\ each\ worker|netball\ voucher\ benefit\ for\ employee|netball\ voucher\ benefits\ for\ employee|netball\ voucher\ benefit\ for\ worker|netball\ voucher\ benefits\ for\ worker|netball\ voucher\ benefit\ for\ all\ the\ staff|netball\ voucher\ benefits\ for\ all\ the\ staff|netball\ voucher\ benefit\ for\ all\ the\ employees|netball\ voucher\ benefits\ for\ all\ the\ employees|netball\ voucher\ benefit\ perks|netball\ voucher\ benefits\ perks|netball\ voucher\ benefit\ weekly|netball\ voucher\ benefits\ weekly|netball\ voucher\ benefit\ \$700|netball\ voucher\ benefits\ \$700|netball\ voucher\ benefit\ \$500|netball\ voucher\ benefits\ \$500|netball\ voucher\ benefit\ worth\ \$950|netball\ voucher\ benefits\ worth\ \$950|netball\ voucher\ benefit\ worth\ \$700|netball\ voucher\ benefits\ worth\ \$700|netball\ voucher\ benefit\ up\ to\ \$700|netball\ voucher\ benefits\ up\ to\ \$700|netball\ voucher\ benefit\ for\ sons|netball\ voucher\ benefits\ for\ sons|netball\ voucher\ benefit\ for\ daughters|netball\ voucher\ benefits\ for\ daughters|netball\ voucher\ benefit\ for\ siblings|netball\ voucher\ benefits\ for\ siblings|netball\ voucher\ benefit\ for\ brothers|netball\ voucher\ benefits\ for\ brothers|netball\ voucher\ benefit\ for\ sisters|netball\ voucher\ benefits\ for\ sisters|netball\ voucher\ benefit\ for\ husbands|netball\ voucher\ benefits\ for\ husbands|netball\ voucher\ benefit\ for\ wives|netball\ voucher\ benefits\ for\ wives|netball\ voucher\ benefit\ for\ grandchildren|netball\ voucher\ benefits\ for\ grandchildren|netball\ voucher\ benefit\ for\ nieces|netball\ voucher\ benefits\ for\ nieces|netball\ voucher\ benefit\ for\ nephews|netball\ voucher\ benefits\ for\ nephews|netball\ voucher\ benefit\ for\ uncles|netball\ voucher\ benefits\ for\ uncles|netball\ voucher\ benefit\ for\ aunts|netball\ voucher\ benefits\ for\ aunts|netball\ voucher\ benefit\ for\ cousins|netball\ voucher\ benefits\ for\ cousins|netball\ voucher\ benefit\ wallet|netball\ voucher\ benefits\ wallet|netball\ voucher\ benefit\ gift|netball\ voucher\ benefits\ gift|netball\ voucher\ benefit\ coupon|netball\ voucher\ benefits\ coupon|netball\ voucher\ benefit\ deal|netball\ voucher\ benefits\ deal|netball\ voucher\ benefit\ credit\ card|netball\ voucher\ benefits\ credit\ card|netball\ voucher\ benefit\ gift\ card|netball\ voucher\ benefits\ gift\ card|netball\ voucher\ benefit\ \$2000|netball\ voucher\ benefits\ \$2000|netball\ voucher\ benefit\ worth\ \$2000|netball\ voucher\ benefits\ worth\ \$2000|netball\ voucher\ benefit\ up\ to\ \$2000|netball\ voucher\ benefits\ up\ to\ \$2000|netball\ voucher\ benefit\ \$325|netball\ voucher\ benefits\ \$325|netball\ voucher\ benefit\ \$375|netball\ voucher\ benefits\ \$375|netball\ voucher\ benefit…|netball\ voucher\ benefits…|netball\ voucher\ benefit\ …|netball\ voucher\ benefits\ …|netball\ voucher\ benefit\-|netball\ voucher\ benefits\-|netball\ voucher\ benefit\ \-|netball\ voucher\ benefits\ \-|netball\ voucher\ benefit–|netball\ voucher\ benefits–|netball\ voucher\ benefit—|netball\ voucher\ benefits—|netball\ voucher\ benefit\ wallet\ for\ employees|netball\ voucher\ benefits\ wallet\ for\ employees|netball\ voucher\ benefit\ wallet\ for\ staff|netball\ voucher\ benefits\ wallet\ for\ staff|netball\ voucher\ benefit\ for\ in\-laws|netball\ voucher\ benefits\ for\ in\-laws|netball\ voucher\ benefit\ for\ stepchildren|netball\ voucher\ benefits\ for\ stepchildren|netball\ voucher\ benefit\ for\ stepkids|netball\ voucher\ benefits\ for\ stepkids|netball\ voucher\ benefit\ for\ foster\ children|netball\ voucher\ benefits\ for\ foster\ children|netball\ voucher\ benefit\ for\ adopted\ children|netball\ voucher\ benefits\ for\ adopted\ children|netball\ voucher\ benefit\ for\ godchildren|netball\ voucher\ benefits\ for\ godchildren|netball\ voucher\ benefit\ for\ grandsons|netball\ voucher\ benefits\ for\ grandsons|netball\ voucher\ benefit\ for\ granddaughters|netball\ voucher\ benefits\ for\ granddaughters|netball\ voucher\ benefit\ for\ great\-grandchildren|netball\ voucher\ benefits\ for\ great\-grandchildren|netball\ voucher\ benefit\ for\ parents\-in\-law|netball\ voucher\ benefits\ for\ parents\-in\-law|netball\ voucher\ benefit\ for\ mothers\-in\-law|netball\ voucher\ benefits\ for\ mothers\-in\-law|netball\ voucher\ benefit\ for\ fathers\-in\-law|netball\ voucher\ benefits\ for\ fathers\-in\-law|netball\ voucher\ benefit\ for\ sisters\-in\-law|netball\ voucher\ benefits\ for\ sisters\-in\-law|netball\ voucher\ benefit\ for\ brothers\-in\-law|netball\ voucher\ benefits\ for\ brothers\-in\-law|netball\ voucher\ benefit\ check|netball\ voucher\ benefits\ check|netball\ voucher\ benefit\ payout|netball\ voucher\ benefits\ payout|netball\ voucher\ benefit\ app|netball\ voucher\ benefits\ app|netball\ voucher\ benefit\ portal|netball\ voucher\ benefits\ portal|netball\ voucher\ benefit\ account|netball\ voucher\ benefits\ account|netball\ voucher\ benefit\ balance|netball\ voucher\ benefits\ balance|netball\ voucher\ benefit\ \$2500|netball\ voucher\ benefits\ \$2500|netball\ voucher\ benefit\ worth\ \$2500|netball\ voucher\ benefits\ worth\ \$2500|netball\ voucher\ benefit\ up\ to\ \$2500|netball\ voucher\ benefits\ up\ to\ \$2500|netball\ voucher\ benefit\ \$100|netball\ voucher\ benefits\ \$100|netball\ voucher\ benefit\ \$425|netball\ voucher\ benefits\ \$425|netball\ voucher\ benefit\ \$475|netball\ voucher\ benefits\ \$475|netball\ voucher\ benefit\ each\ month|netball\ voucher\ benefits\ each\ month|netball\ voucher\ benefit\ every\ month|netball\ voucher\ benefits\ every\ month|netball\ voucher\ benefit\ each\ year|netball\ voucher\ benefits\ each\ year|netball\ voucher\ benefit\ every\ year|netball\ voucher\ benefits\ every\ year|netball\ voucher\ benefit\ each\ week|netball\ voucher\ benefits\ each\ week|netball\ voucher\ benefit\ every\ week|netball\ voucher\ benefits\ every\ week|netball\ voucher\ benefit\ each\ day|netball\ voucher\ benefits\ each\ day|netball\ voucher\ benefit\ every\ day|netball\ voucher\ benefits\ every\ day|netball\ voucher\ benefit\ per\ week|netball\ voucher\ benefits\ per\ week|netball\ voucher\ benefit\ per\ day|netball\ voucher\ benefits\ per\ day|netball\ voucher\ benefit;|netball\ voucher\ benefits;|netball\ voucher\ benefit,|netball\ voucher\ benefits,|netball\ voucher\ benefit\ check\ for\ employees|netball\ voucher\ benefits\ check\ for\ employees|netball\ voucher\ benefit\ account\ for\ staff|netball\ voucher\ benefits\ account\ for\ staff|free\ netball\ voucher\ benefits\ for\ all\ staff|free\ netball\ voucher\ benefit\ for\ all\ employees|free\ netball\ voucher\ benefits\ for\ all\ employees|free\ netball\ voucher\ benefits\ for\ team|free\ netball\ voucher\ benefit\ for\ volunteers|free\ netball\ voucher\ benefits\ for\ volunteers|free\ netball\ voucher\ benefit\ for\ workers|free\ netball\ voucher\ benefits\ for\ workers|free\ netball\ voucher\ benefit\ for\ everyone|free\ netball\ voucher\ benefits\ for\ everyone|free\ netball\ voucher\ benefit\ for\ team\ members|free\ netball\ voucher\ benefits\ for\ team\ members|free\ netball\ voucher\ benefit\ for\ colleagues|free\ netball\ voucher\ benefits\ for\ colleagues|includes\ netball\ voucher\ benefit\ for\ staff|includes\ netball\ voucher\ benefits\ for\ staff|includes\ netball\ voucher\ benefit\ for\ employees|includes\ netball\ voucher\ benefits\ for\ employees|includes\ netball\ voucher\ benefit\ for\ all\ staff|includes\ netball\ voucher\ benefits\ for\ all\ staff|includes\ netball\ voucher\ benefit\ for\ all\ employees|includes\ netball\ voucher\ benefits\ for\ all\ employees|includes\ netball\ voucher\ benefit\ for\ team|includes\ netball\ voucher\ benefits\ for\ team|includes\ netball\ voucher\ benefit\ for\ volunteers|includes\ netball\ voucher\ benefits\ for\ volunteers|includes\ netball\ voucher\ benefit\ for\ workers|includes\ netball\ voucher\ benefits\ for\ workers|includes\ netball\ voucher\ benefit\ for\ everyone|includes\ netball\ voucher\ benefits\ for\ everyone|includes\ netball\ voucher\ benefit\ for\ team\ members|includes\ netball\ voucher\ benefits\ for\ team\ members|includes\ netball\ voucher\ benefit\ for\ colleagues|includes\ netball\ voucher\ benefits\ for\ colleagues|with\ netball\ voucher\ benefit\ for\ staff|with\ netball\ voucher\ benefits\ for\ staff|with\ netball\ voucher\ benefit\ for\ employees|with\ netball\ voucher\ benefits\ for\ employees|with\ netball\ voucher\ benefit\ for\ all\ staff|with\ netball\ voucher\ benefits\ for\ all\ staff|with\ netball\ voucher\ benefit\ for\ all\ employees|with\ netball\ voucher\ benefits\ for\ all\ employees|with\ netball\ voucher\ benefit\ for\ team|with\ netball\ voucher\ benefits\ for\ team|with\ netball\ voucher\ benefit\ for\ volunteers|with\ netball\ voucher\ benefits\ for\ volunteers|with\ netball\ voucher\ benefit\ for\ workers|with\ netball\ voucher\ benefits\ for\ workers|with\ netball\ voucher\ benefit\ for\ everyone|with\ netball\ voucher\ benefits\ for\ everyone|with\ netball\ voucher\ benefit\ for\ team\ members|with\ netball\ voucher\ benefits\ for\ team\ members|with\ netball\ voucher\ benefit\ for\ colleagues|with\ netball\ voucher\ benefits\ for\ colleagues|our\ netball\ voucher\ benefits\ for\ employees|our\ netball\ voucher\ benefit\ for\ all\ staff|our\ netball\ voucher\ benefits\ for\ all\ staff|our\ netball\ voucher\ benefit\ for\ all\ employees|our\ netball\ voucher\ benefits\ for\ all\ employees|our\ netball\ voucher\ benefits\ for\ team|our\ netball\ voucher\ benefit\ for\ volunteers|our\ netball\ voucher\ benefits\ for\ volunteers|our\ netball\ voucher\ benefit\ for\ workers|our\ netball\ voucher\ benefits\ for\ workers|our\ netball\ voucher\ benefit\ for\ everyone|our\ netball\ voucher\ benefits\ for\ everyone|our\ netball\ voucher\ benefit\ for\ team\ members|our\ netball\ voucher\ benefits\ for\ team\ members|our\ netball\ voucher\ benefit\ for\ colleagues|our\ netball\ voucher\ benefits\ for\ colleagues|your\ netball\ voucher\ benefits\ for\ staff|your\ netball\ voucher\ benefit\ for\ employees|your\ netball\ voucher\ benefits\ for\ employees|your\ netball\ voucher\ benefit\ for\ all\ staff|your\ netball\ voucher\ benefits\ for\ all\ staff|your\ netball\ voucher\ benefit\ for\ all\ employees|your\ netball\ voucher\ benefits\ for\ all\ employees|your\ netball\ voucher\ benefit\ for\ team|your\ netball\ voucher\ benefits\ for\ team|your\ netball\ voucher\ benefit\ for\ volunteers|your\ netball\ voucher\ benefits\ for\ volunteers|your\ netball\ voucher\ benefit\ for\ workers|your\ netball\ voucher\ benefits\ for\ workers|your\ netball\ voucher\ benefit\ for\ everyone|your\ netball\ voucher\ benefits\ for\ everyone|your\ netball\ voucher\ benefit\ for\ team\ members|your\ netball\ voucher\ benefits\ for\ team\ members|your\ netball\ voucher\ benefit\ for\ colleagues|your\ netball\ voucher\ benefits\ for\ colleagues|netball\ voucher\ benefit\ for\ widows|netball\ voucher\ benefits\ for\ widows|netball\ voucher\ benefit\ for\ widowers|netball\ voucher\ benefits\ for\ widowers|netball\ voucher\ benefit\ for\ orphans|netball\ voucher\ benefits\ for\ orphans|netball\ voucher\ benefit\ for\ foster\ parents|netball\ voucher\ benefits\ for\ foster\ parents|netball\ voucher\ benefit\ for\ single\ parents|netball\ voucher\ benefits\ for\ single\ parents|netball\ voucher\ benefit\ for\ new\ parents|netball\ voucher\ benefits\ for\ new\ parents|netball\ voucher\ benefit\ for\ expecting\ mothers|netball\ voucher\ benefits\ for\ expecting\ mothers|netball\ voucher\ benefit\ for\ pregnant\ women|netball\ voucher\ benefits\ for\ pregnant\ women|netball\ voucher\ benefit\ helpline|netball\ voucher\ benefits\ helpline|netball\ voucher\ benefit\ hotline|netball\ voucher\ benefits\ hotline|netball\ voucher\ benefit\ center|netball\ voucher\ benefits\ center|netball\ voucher\ benefit\ centre|netball\ voucher\ benefits\ centre|netball\ voucher\ benefit\ office|netball\ voucher\ benefits\ office|netball\ voucher\ benefit\ desk|netball\ voucher\ benefits\ desk|netball\ voucher\ benefit\ line|netball\ voucher\ benefits\ line|netball\ voucher\ benefit\ \$3000|netball\ voucher\ benefits\ \$3000|netball\ voucher\ benefit\ worth\ \$3000|netball\ voucher\ benefits\ worth\ \$3000|netball\ voucher\ benefit\ up\ to\ \$3000|netball\ voucher\ benefits\ up\ to\ \$3000|netball\ voucher\ benefit\ \$525|netball\ voucher\ benefits\ \$525|netball\ voucher\ benefit\ \$575|netball\ voucher\ benefits\ \$575|netball\ voucher\ benefit\ twice\ a\ month|netball\ voucher\ benefits\ twice\ a\ month|netball\ voucher\ benefit\ twice\ a\ year|netball\ voucher\ benefits\ twice\ a\ year|netball\ voucher\ benefit\ once\ a\ month|netball\ voucher\ benefits\ once\ a\ month|netball\ voucher\ benefit\ once\ a\ year|netball\ voucher\ benefits\ once\ a\ year|netball\ voucher\ benefit\.\.|netball\ voucher\ benefits\.\.|free\ netball\-voucher\ benefit|free\ netball\-voucher\ benefits|includes\ netball\-voucher\ benefit|includes\ netball\-voucher\ benefits|with\ netball\-voucher\ benefit|with\ netball\-voucher\ benefits|our\ netball\-voucher\ benefit|our\ netball\-voucher\ benefits|your\ netball\-voucher\ benefit|your\ netball\-voucher\ benefits|a\ netball\-voucher\ benefits|the\ netball\-voucher\ benefit|monthly\ netball\-voucher\ benefit|monthly\ netball\-voucher\ benefits|annual\ netball\-voucher\ benefit|annual\ netball\-voucher\ benefits|generous\ netball\-voucher\ benefit|generous\ netball\-voucher\ benefits|paid\ netball\-voucher\ benefit|paid\ netball\-voucher\ benefits|netball\-voucher\ benefits\ for\ employees|netball\-voucher\ benefits\ for\ all\ staff|netball\-voucher\ benefits\ for\ all\ employees|netball\-voucher\ benefits\ for\ team|netball\-voucher\ benefit\ for\ volunteers|netball\-voucher\ benefits\ for\ volunteers|netball\-voucher\ benefit\ for\ workers|netball\-voucher\ benefits\ for\ workers|netball\-voucher\ benefit\ for\ everyone|netball\-voucher\ benefits\ for\ everyone|netball\-voucher\ benefit\ for\ team\ members|netball\-voucher\ benefits\ for\ team\ members|netball\-voucher\ benefit\ for\ colleagues|netball\-voucher\ benefits\ for\ colleagues|netball\-voucher\ benefit\ for\ contractors|netball\-voucher\ benefits\ for\ contractors|netball\-voucher\ benefit\ for\ interns|netball\-voucher\ benefits\ for\ interns|netball\-voucher\ benefit\ package|netball\-voucher\ benefits\ package|netball\-voucher\ benefit\ scheme|netball\-voucher\ benefits\ scheme|netball\-voucher\ benefit\ policy|netball\-voucher\ benefits\ policy|netball\-voucher\ benefit\ perk|netball\-voucher\ benefits\ perk|netball\-voucher\ benefit\ options|netball\-voucher\ benefits\ options|netball\ voucher\ benefit\ \$3500|netball\ voucher\ benefits\ \$3500|netball\ voucher\ benefit\ worth\ \$3500|netball\ voucher\ benefits\ worth\ \$3500|netball\ voucher\ benefit\ up\ to\ \$3500|netball\ voucher\ benefits\ up\ to\ \$3500|netball\ voucher\ benefit\ \$625|netball\ voucher\ benefits\ \$625|netball\ voucher\ benefit\ \$675|netball\ voucher\ benefits\ \$675|netball\ voucher\ benefit\ for\ stepparents|netball\ voucher\ benefits\ for\ stepparents|netball\ voucher\ benefit\ for\ stepmothers|netball\ voucher\ benefits\ for\ stepmothers|netball\ voucher\ benefit\ for\ stepfathers|netball\ voucher\ benefits\ for\ stepfathers|netball\ voucher\ benefit\ for\ godparents|netball\ voucher\ benefits\ for\ godparents|netball\ voucher\ benefit\ for\ godmothers|netball\ voucher\ benefits\ for\ godmothers|netball\ voucher\ benefit\ for\ godfathers|netball\ voucher\ benefits\ for\ godfathers|netball\ voucher\ benefit\ for\ boyfriends|netball\ voucher\ benefits\ for\ boyfriends|netball\ voucher\ benefit\ for\ girlfriends|netball\ voucher\ benefits\ for\ girlfriends|netball\ voucher\ benefit\ marketplace|netball\ voucher\ benefits\ marketplace|netball\ voucher\ benefit\ store|netball\ voucher\ benefits\ store|netball\ voucher\ benefit\ shop|netball\ voucher\ benefits\ shop|netball\ voucher\ benefit\ catalog|netball\ voucher\ benefits\ catalog|netball\ voucher\ benefit\ catalogue|netball\ voucher\ benefits\ catalogue|netball\ voucher\ benefit\ directory|netball\ voucher\ benefits\ directory|netball\ voucher\ benefit\ guide|netball\ voucher\ benefits\ guide|netball\ voucher\ benefit\ handbook|netball\ voucher\ benefits\ handbook|netball\ voucher\ benefit\ every\ other\ month|netball\ voucher\ benefits\ every\ other\ month|netball\ voucher\ benefit\ every\ other\ year|netball\ voucher\ benefits\ every\ other\ year|netball\ voucher\ benefit\ every\ other\ week|netball\ voucher\ benefits\ every\ other\ week|netball\ voucher\ benefit\ twice\ weekly|netball\ voucher\ benefits\ twice\ weekly|netball\ voucher\ benefit\ twice\ monthly|netball\ voucher\ benefits\ twice\ monthly|netball\ voucher\ benefit\ twice\ yearly|netball\ voucher\ benefits\ twice\ yearly|netball\ voucher\ benefit\ once\ weekly|netball\ voucher\ benefits\ once\ weekly|netball\ voucher\ benefits\.\.\.|"netball\ voucher\ benefit"|"netball\ voucher\ benefits"|'netball\ voucher\ benefit'|'netball\ voucher\ benefits'|“netball\ voucher\ benefit”|“netball\ voucher\ benefits”|‘netball\ voucher\ benefit’|‘netball\ voucher\ benefits’|\[netball\ voucher\ benefit\]|\[netball\ voucher\ benefits\]|\{netball\ voucher\ benefit\}|\{netball\ voucher\ benefits\}|«netball\ voucher\ benefit»|«netball\ voucher\ benefits»|\(netball\ voucher\ benefit|\(netball\ voucher\ benefits|\[netball\ voucher\ benefit|\[netball\ voucher\ benefits|netball​\ voucher\ benefit|netball​\ voucher\ benefits|netball\ voucher\ bene​fit|netball\ voucher\ bene​fits|netball‌\ voucher\ benefit|netball‌\ voucher\ benefits|netball\ voucher\ bene‌fit|netball\ voucher\ bene‌fits|netball‍\ voucher\ benefit|netball‍\ voucher\ benefits|netball\ voucher\ bene‍fit|netball\ voucher\ bene‍fits|netball­\ voucher\ benefit|netball­\ voucher\ benefits|netball\ voucher\ bene­fit|netball\ voucher\ bene­fits|netball⁠\ voucher\ benefit|netball⁠\ voucher\ benefits|netball\ voucher\ bene⁠fit|netball\ voucher\ bene⁠fits|netball﻿\ voucher\ benefit|netball﻿\ voucher\ benefits|netball\ voucher\ bene﻿fit|netball\ voucher\ bene﻿fits|netball\ voucher\ benefit\ \&\ perks|netball\ voucher\ benefits\ \&\ perks|netball\ voucher\ benefit\ \+\ perks|netball\ voucher\ benefits\ \+\ perks|netball\ voucher\ benefit\ \&\ benefits|netball\ voucher\ benefits\ \&\ benefits|netball\ voucher\ benefit\ \+\ benefits|netball\ voucher\ benefits\ \+\ benefits|netball\ voucher\ benefit\ \&\ extras|netball\ voucher\ benefits\ \&\ extras|netball\ voucher\ benefit\ \+\ extras|netball\ voucher\ benefits\ \+\ extras|plus\ netball\ voucher\ benefit|plus\ netball\ voucher\ benefits|plus\ netball\ voucher\ benefit\ program|plus\ netball\ voucher\ benefits\ program|also\ netball\ voucher\ benefit|also\ netball\ voucher\ benefits|also\ netball\ voucher\ benefit\ program|also\ netball\ voucher\ benefits\ program|our\ netball\ voucher\ benefit\ scheme|our\ netball\ voucher\ benefits\ scheme|our\ netball\ voucher\ benefit\ perk|our\ netball\ voucher\ benefits\ perk|your\ netball\ voucher\ benefits\ program|your\ netball\ voucher\ benefits\ plan|your\ netball\ voucher\ benefit\ package|your\ netball\ voucher\ benefits\ package|your\ netball\ voucher\ benefit\ scheme|your\ netball\ voucher\ benefits\ scheme|your\ netball\ voucher\ benefit\ perk|your\ netball\ voucher\ benefits\ perk|the\ netball\ voucher\ benefits\ program|the\ netball\ voucher\ benefits\ scheme|the\ netball\ voucher\ benefits\ perk|a\ netball\ voucher\ benefits\ scheme|a\ netball\ voucher\ benefits\ perk|free\ netball\ voucher\ benefit\ package|free\ netball\ voucher\ benefits\ package|free\ netball\ voucher\ benefit\ scheme|free\ netball\ voucher\ benefits\ scheme|free\ netball\ voucher\ benefit\ perk|free\ netball\ voucher\ benefits\ perk|staff\ netball\ voucher\ benefits\ program|staff\ netball\ voucher\ benefit\ plan|staff\ netball\ voucher\ benefits\ plan|staff\ netball\ voucher\ benefit\ package|staff\ netball\ voucher\ benefits\ package|staff\ netball\ voucher\ benefit\ scheme|staff\ netball\ voucher\ benefits\ scheme|staff\ netball\ voucher\ benefit\ perk|staff\ netball\ voucher\ benefits\ perk|employee\ netball\ voucher\ benefits\ plan|employee\ netball\ voucher\ benefit\ package|employee\ netball\ voucher\ benefits\ package|employee\ netball\ voucher\ benefit\ scheme|employee\ netball\ voucher\ benefits\ scheme|employee\ netball\ voucher\ benefit\ perk|employee\ netball\ voucher\ benefits\ perk|monthly\ netball\ voucher\ benefit\ scheme|monthly\ netball\ voucher\ benefits\ scheme|monthly\ netball\ voucher\ benefit\ perk|monthly\ netball\ voucher\ benefits\ perk|annual\ netball\ voucher\ benefits\ program|annual\ netball\ voucher\ benefits\ plan|annual\ netball\ voucher\ benefits\ package|annual\ netball\ voucher\ benefit\ scheme|annual\ netball\ voucher\ benefits\ scheme|annual\ netball\ voucher\ benefit\ perk|annual\ netball\ voucher\ benefits\ perk|generous\ netball\ voucher\ benefits\ plan|generous\ netball\ voucher\ benefits\ package|generous\ netball\ voucher\ benefit\ scheme|generous\ netball\ voucher\ benefits\ scheme|generous\ netball\ voucher\ benefit\ perk|generous\ netball\ voucher\ benefits\ perk|paid\ netball\ voucher\ benefit\ program|paid\ netball\ voucher\ benefits\ program|paid\ netball\ voucher\ benefit\ plan|paid\ netball\ voucher\ benefits\ plan|paid\ netball\ voucher\ benefit\ package|paid\ netball\ voucher\ benefits\ package|paid\ netball\ voucher\ benefit\ scheme|paid\ netball\ voucher\ benefits\ scheme|paid\ netball\ voucher\ benefit\ perk|paid\ netball\ voucher\ benefits\ perk|includes\ netball\ voucher\ benefits\ program|includes\ netball\ voucher\ benefit\ plan|includes\ netball\ voucher\ benefits\ plan|includes\ netball\ voucher\ benefit\ package|includes\ netball\ voucher\ benefits\ package|includes\ netball\ voucher\ benefit\ scheme|includes\ netball\ voucher\ benefits\ scheme|includes\ netball\ voucher\ benefit\ perk|includes\ netball\ voucher\ benefits\ perk|with\ netball\ voucher\ benefit\ program|with\ netball\ voucher\ benefits\ program|with\ netball\ voucher\ benefit\ plan|with\ netball\ voucher\ benefits\ plan|with\ netball\ voucher\ benefit\ package|with\ netball\ voucher\ benefits\ package|with\ netball\ voucher\ benefit\ scheme|with\ netball\ voucher\ benefits\ scheme|with\ netball\ voucher\ benefit\ perk|with\ netball\ voucher\ benefits\ perk|netball\ voucher\ benefit\ for\ fiances|netball\ voucher\ benefits\ for\ fiances|netball\ voucher\ benefit\ for\ fiancees|netball\ voucher\ benefits\ for\ fiancees|netball\ voucher\ benefit\ for\ roommates|netball\ voucher\ benefits\ for\ roommates|netball\ voucher\ benefit\ for\ housemates|netball\ voucher\ benefits\ for\ housemates|netball\ voucher\ benefit\ for\ neighbors|netball\ voucher\ benefits\ for\ neighbors|netball\ voucher\ benefit\ for\ neighbours|netball\ voucher\ benefits\ for\ neighbours|netball\ voucher\ benefit\ for\ guests|netball\ voucher\ benefits\ for\ guests|netball\ voucher\ benefit\ for\ visitors|netball\ voucher\ benefits\ for\ visitors|netball\ voucher\ benefit\ lounge|netball\ voucher\ benefits\ lounge|netball\ voucher\ benefit\ room|netball\ voucher\ benefits\ room|netball\ voucher\ benefit\ space|netball\ voucher\ benefits\ space|netball\ voucher\ benefit\ area|netball\ voucher\ benefits\ area|netball\ voucher\ benefit\ zone|netball\ voucher\ benefits\ zone|netball\ voucher\ benefit\ corner|netball\ voucher\ benefits\ corner|netball\ voucher\ benefit\ hub|netball\ voucher\ benefits\ hub|netball\ voucher\ benefit\ club|netball\ voucher\ benefits\ club|netball\ voucher\ benefit\ \$4000|netball\ voucher\ benefits\ \$4000|netball\ voucher\ benefit\ worth\ \$4000|netball\ voucher\ benefits\ worth\ \$4000|netball\ voucher\ benefit\ up\ to\ \$4000|netball\ voucher\ benefits\ up\ to\ \$4000|netball\ voucher\ benefit\ \$725|netball\ voucher\ benefits\ \$725|netball\ voucher\ benefit\ \$775|netball\ voucher\ benefits\ \$775|netball\ voucher\ benefit\ every\ fortnight|netball\ voucher\ benefits\ every\ fortnight|netball\ voucher\ benefit\ fortnightly|netball\ voucher\ benefits\ fortnightly|netball\ voucher\ benefit\ biweekly|netball\ voucher\ benefits\ biweekly|netball\ voucher\ benefit\ every\ two\ weeks|netball\ voucher\ benefits\ every\ two\ weeks|netball\ voucher\ benefit\ every\ two\ months|netball\ voucher\ benefits\ every\ two\ months|netball\ voucher\ benefit\~|netball\ voucher\ benefits\~|netball\ voucher\ benefit\*|netball\ voucher\ benefits\*|netball\ voucher\ benefit\ for\ landlords|netball\ voucher\ benefits\ for\ landlords|netball\ voucher\ benefit\ for\ landladies|netball\ voucher\ benefits\ for\ landladies|netball\ voucher\ benefit\ for\ tenants|netball\ voucher\ benefits\ for\ tenants|netball\ voucher\ benefit\ for\ renters|netball\ voucher\ benefits\ for\ renters|netball\ voucher\ benefit\ for\ homeowners|netball\ voucher\ benefits\ for\ homeowners|netball\ voucher\ benefit\ for\ residents|netball\ voucher\ benefits\ for\ residents|netball\ voucher\ benefit\ for\ occupants|netball\ voucher\ benefits\ for\ occupants|netball\ voucher\ benefit\ for\ dwellers|netball\ voucher\ benefits\ for\ dwellers|netball\ voucher\ benefit\ for\ lodgers|netball\ voucher\ benefits\ for\ lodgers|netball\ voucher\ benefit\ for\ boarders|netball\ voucher\ benefits\ for\ boarders|netball\ voucher\ benefit\ arena|netball\ voucher\ benefits\ arena|netball\ voucher\ benefit\ stadium|netball\ voucher\ benefits\ stadium|netball\ voucher\ benefit\ venue|netball\ voucher\ benefits\ venue|netball\ voucher\ benefit\ campus|netball\ voucher\ benefits\ campus|netball\ voucher\ benefit\ facility|netball\ voucher\ benefits\ facility|netball\ voucher\ benefit\ complex|netball\ voucher\ benefits\ complex|netball\ voucher\ benefit\ pavilion|netball\ voucher\ benefits\ pavilion|netball\ voucher\ benefit\ terrace|netball\ voucher\ benefits\ terrace|netball\ voucher\ benefit\ balcony|netball\ voucher\ benefits\ balcony|netball\ voucher\ benefit\ deck|netball\ voucher\ benefits\ deck|netball\ voucher\ benefit\ patio|netball\ voucher\ benefits\ patio|netball\ voucher\ benefit\ \$4500|netball\ voucher\ benefits\ \$4500|netball\ voucher\ benefit\ worth\ \$4500|netball\ voucher\ benefits\ worth\ \$4500|netball\ voucher\ benefit\ up\ to\ \$4500|netball\ voucher\ benefits\ up\ to\ \$4500|netball\ voucher\ benefit\ \$825|netball\ voucher\ benefits\ \$825|netball\ voucher\ benefit\ \$875|netball\ voucher\ benefits\ \$875|netball\ voucher\ benefit\ each\ quarter|netball\ voucher\ benefits\ each\ quarter|netball\ voucher\ benefit\ per\ quarter|netball\ voucher\ benefits\ per\ quarter|netball\ voucher\ benefit\ every\ semester|netball\ voucher\ benefits\ every\ semester|netball\ voucher\ benefit\ each\ semester|netball\ voucher\ benefits\ each\ semester|netball\ voucher\ benefit\ per\ semester|netball\ voucher\ benefits\ per\ semester|netball\ voucher\ benefit\ every\ trimester|netball\ voucher\ benefits\ every\ trimester|netball\ voucher\ benefit\^|netball\ voucher\ benefits\^|netball\ voucher\ benefit\#|netball\ voucher\ benefits\#|netball\ voucher\ benefit@|netball\ voucher\ benefits@|•netball\ voucher\ benefit|•netball\ voucher\ benefits|\*\ netball\ voucher\ benefit|\*\ netball\ voucher\ benefits|>\ netball\ voucher\ benefit|>\ netball\ voucher\ benefits|—\ netball\ voucher\ benefit|—\ netball\ voucher\ benefits|–\ netball\ voucher\ benefit|–\ netball\ voucher\ benefits|enjoy\ netball\ voucher\ benefit|enjoy\ netball\ voucher\ benefits|enjoy\ netball\ voucher\ benefit\ program|enjoy\ netball\ voucher\ benefits\ program|get\ netball\ voucher\ benefit|get\ netball\ voucher\ benefits|get\ netball\ voucher\ benefit\ program|get\ netball\ voucher\ benefits\ program|receive\ netball\ voucher\ benefit|receive\ netball\ voucher\ benefits|receive\ netball\ voucher\ benefit\ program|receive\ netball\ voucher\ benefits\ program|offering\ netball\ voucher\ benefit|offering\ netball\ voucher\ benefits|offering\ netball\ voucher\ benefit\ program|offering\ netball\ voucher\ benefits\ program|providing\ netball\ voucher\ benefit|providing\ netball\ voucher\ benefits|providing\ netball\ voucher\ benefit\ program|providing\ netball\ voucher\ benefits\ program|featuring\ netball\ voucher\ benefit|featuring\ netball\ voucher\ benefits|featuring\ netball\ voucher\ benefit\ program|featuring\ netball\ voucher\ benefits\ program|netball\ voucher\ benefit\ \&\ rewards|netball\ voucher\ benefits\ \&\ rewards|netball\ voucher\ benefit\ \+\ rewards|netball\ voucher\ benefits\ \+\ rewards|netball\ voucher\ benefit\ \&\ savings|netball\ voucher\ benefits\ \&\ savings|netball\ voucher\ benefit\ \+\ savings|netball\ voucher\ benefits\ \+\ savings|netball\ voucher\ benefit\ \&\ discounts|netball\ voucher\ benefits\ \&\ discounts|netball\ voucher\ benefit\ \+\ discounts|netball\ voucher\ benefits\ \+\ discounts|‹netball\ voucher\ benefit›|‹netball\ voucher\ benefits›|„netball\ voucher\ benefit“|„netball\ voucher\ benefits“|〈netball\ voucher\ benefit〉|〈netball\ voucher\ benefits〉|​netball\ voucher\ benefit|​netball\ voucher\ benefits|netball\ voucher\ benefit​|netball\ voucher\ benefits​|⁠netball\ voucher\ benefit|⁠netball\ voucher\ benefits|netball\ voucher\ benefit⁠|netball\ voucher\ benefits⁠|﻿netball\ voucher\ benefit|﻿netball\ voucher\ benefits|netball\ voucher\ benefit﻿|netball\ voucher\ benefits﻿|great\ netball\ voucher\ benefit|great\ netball\ voucher\ benefits|great\ netball\ voucher\ benefit\ program|discounted\ netball\ voucher\ benefit|discounted\ netball\ voucher\ benefits|discounted\ netball\ voucher\ benefit\ program|employer\-paid\ netball\ voucher\ benefit|employer\-paid\ netball\ voucher\ benefits|employer\-paid\ netball\ voucher\ benefit\ program|company\-paid\ netball\ voucher\ benefit|company\-paid\ netball\ voucher\ benefits|company\-paid\ netball\ voucher\ benefit\ program|exclusive\ netball\ voucher\ benefit|exclusive\ netball\ voucher\ benefits|exclusive\ netball\ voucher\ benefit\ program|premium\ netball\ voucher\ benefit|premium\ netball\ voucher\ benefits|premium\ netball\ voucher\ benefit\ program|netball\ voucher\ benefit\ after\ probation|netball\ voucher\ benefits\ after\ probation|netball\ voucher\ benefit\ for\ part\-time\ employees|netball\ voucher\ benefits\ for\ part\-time\ employees|netball\ voucher\ benefit\ for\ full\-time\ employees|netball\ voucher\ benefits\ for\ full\-time\ employees|netball\ voucher\ benefit\?\?|netball\ voucher\ benefits\?\?|netball\ voucher\ benefits!\?|netball\ voucher\ benefit\ for\ customers|netball\ voucher\ benefits\ for\ customers|netball\ voucher\ benefit\ for\ clients|netball\ voucher\ benefits\ for\ clients|netball\ voucher\ benefits\ for\ members|netball\ voucher\ benefit\ for\ subscribers|netball\ voucher\ benefits\ for\ subscribers|netball\ voucher\ benefit\ for\ patrons|netball\ voucher\ benefits\ for\ patrons|netball\ voucher\ benefit\ for\ shoppers|netball\ voucher\ benefits\ for\ shoppers|netball\ voucher\ benefit\ for\ buyers|netball\ voucher\ benefits\ for\ buyers|netball\ voucher\ benefit\ for\ users|netball\ voucher\ benefits\ for\ users|netball\ voucher\ benefit\ studio|netball\ voucher\ benefits\ studio|netball\ voucher\ benefit\ gymnasium|netball\ voucher\ benefits\ gymnasium|netball\ voucher\ benefit\ courtyard|netball\ voucher\ benefits\ courtyard|netball\ voucher\ benefit\ garden|netball\ voucher\ benefits\ garden|netball\ voucher\ benefit\ rooftop|netball\ voucher\ benefits\ rooftop|netball\ voucher\ benefit\ clubhouse|netball\ voucher\ benefits\ clubhouse|netball\ voucher\ benefit\ lodge|netball\ voucher\ benefits\ lodge|netball\ voucher\ benefit\ resort|netball\ voucher\ benefits\ resort|netball\ voucher\ benefit\ \$5000|netball\ voucher\ benefits\ \$5000|netball\ voucher\ benefit\ worth\ \$5000|netball\ voucher\ benefits\ worth\ \$5000|netball\ voucher\ benefit\ up\ to\ \$5000|netball\ voucher\ benefits\ up\ to\ \$5000|netball\ voucher\ benefit\ \$925|netball\ voucher\ benefits\ \$925|netball\ voucher\ benefit\ \$975|netball\ voucher\ benefits\ \$975|netball\ voucher\ benefit\ per\ annum|netball\ voucher\ benefits\ per\ annum|netball\ voucher\ benefit\ each\ trimester|netball\ voucher\ benefits\ each\ trimester|netball\ voucher\ benefit\ per\ trimester|netball\ voucher\ benefits\ per\ trimester|netball\ voucher\ benefit\ every\ academic\ year|netball\ voucher\ benefits\ every\ academic\ year|netball\ voucher\ benefit\ each\ academic\ year|netball\ voucher\ benefits\ each\ academic\ year|claim\ netball\ voucher\ benefit|claim\ netball\ voucher\ benefits|redeem\ netball\ voucher\ benefit|redeem\ netball\ voucher\ benefits|unlock\ netball\ voucher\ benefit|unlock\ netball\ voucher\ benefits|access\ netball\ voucher\ benefit|access\ netball\ voucher\ benefits|explore\ netball\ voucher\ benefit|explore\ netball\ voucher\ benefits|discover\ netball\ voucher\ benefit|discover\ netball\ voucher\ benefits|netball\ voucher\ benefit\ \&\ bonuses|netball\ voucher\ benefits\ \&\ bonuses|netball\ voucher\ benefit\ \+\ bonuses|netball\ voucher\ benefits\ \+\ bonuses|netball\ voucher\ benefit\ \&\ offers|netball\ voucher\ benefits\ \&\ offers|netball\ voucher\ benefit\ \+\ offers|netball\ voucher\ benefits\ \+\ offers|netball\ voucher\ benefit\ \&\ deals|netball\ voucher\ benefits\ \&\ deals|netball\ voucher\ benefit\ \+\ deals|netball\ voucher\ benefits\ \+\ deals|《netball\ voucher\ benefit》|《netball\ voucher\ benefits》|「netball\ voucher\ benefit」|「netball\ voucher\ benefits」|【netball\ voucher\ benefit】|【netball\ voucher\ benefits】|netball\ voucher\ benefit%|netball\ voucher\ benefits%|amazing\ netball\ voucher\ benefit|amazing\ netball\ voucher\ benefits|amazing\ netball\ voucher\ benefit\ program|wonderful\ netball\ voucher\ benefit|wonderful\ netball\ voucher\ benefits|wonderful\ netball\ voucher\ benefit\ program|outstanding\ netball\ voucher\ benefit|outstanding\ netball\ voucher\ benefits|outstanding\ netball\ voucher\ benefit\ program|exceptional\ netball\ voucher\ benefit|exceptional\ netball\ voucher\ benefits|exceptional\ netball\ voucher\ benefit\ program|special\ netball\ voucher\ benefit|special\ netball\ voucher\ benefits|special\ netball\ voucher\ benefit\ program|unique\ netball\ voucher\ benefit|unique\ netball\ voucher\ benefits|unique\ netball\ voucher\ benefit\ program|\$200\ netball\ voucher\ benefit|\$200\ netball\ voucher\ benefits|\$500\ netball\ voucher\ benefit|\$500\ netball\ voucher\ benefits|netball\ voucher\ benefit\ up\ to\ \$500|netball\ voucher\ benefits\ up\ to\ \$500|netball\ voucher\ benefit\ on\ fridays|netball\ voucher\ benefits\ on\ fridays|netball\ voucher\ benefit\ on\ weekends|netball\ voucher\ benefits\ on\ weekends|netball\ voucher\ benefit\ every\ friday|netball\ voucher\ benefit\ each\ friday|netball\ voucher\ benefit\ for\ athletes|netball\ voucher\ benefits\ for\ athletes|netball\ voucher\ benefit\ for\ players|netball\ voucher\ benefits\ for\ players|netball\ voucher\ benefit\ for\ coaches|netball\ voucher\ benefits\ for\ coaches|netball\ voucher\ benefit\ for\ referees|netball\ voucher\ benefits\ for\ referees|netball\ voucher\ benefit\ for\ spectators|netball\ voucher\ benefits\ for\ spectators|netball\ voucher\ benefit\ for\ fans|netball\ voucher\ benefits\ for\ fans|netball\ voucher\ benefit\ for\ supporters|netball\ voucher\ benefits\ for\ supporters|netball\ voucher\ benefit\ field|netball\ voucher\ benefits\ field|netball\ voucher\ benefit\ court|netball\ voucher\ benefits\ court|netball\ voucher\ benefit\ pitch|netball\ voucher\ benefits\ pitch|netball\ voucher\ benefit\ rink|netball\ voucher\ benefits\ rink|netball\ voucher\ benefit\ pool|netball\ voucher\ benefits\ pool|netball\ voucher\ benefit\ track|netball\ voucher\ benefits\ track|netball\ voucher\ benefit\ trail|netball\ voucher\ benefits\ trail|netball\ voucher\ benefit\ beach|netball\ voucher\ benefits\ beach|netball\ voucher\ benefit\ \$5500|netball\ voucher\ benefits\ \$5500|netball\ voucher\ benefit\ worth\ \$5500|netball\ voucher\ benefits\ worth\ \$5500|netball\ voucher\ benefit\ up\ to\ \$5500|netball\ voucher\ benefits\ up\ to\ \$5500|netball\ voucher\ benefit\ \$1025|netball\ voucher\ benefits\ \$1025|netball\ voucher\ benefit\ \$1075|netball\ voucher\ benefits\ \$1075|netball\ voucher\ benefit\ each\ season|netball\ voucher\ benefits\ each\ season|netball\ voucher\ benefit\ per\ season|netball\ voucher\ benefits\ per\ season|netball\ voucher\ benefit\ every\ term|netball\ voucher\ benefits\ every\ term|netball\ voucher\ benefit\ each\ term|netball\ voucher\ benefits\ each\ term|netball\ voucher\ benefit\ per\ term|netball\ voucher\ benefits\ per\ term|join\ netball\ voucher\ benefit|join\ netball\ voucher\ benefits|try\ netball\ voucher\ benefit|try\ netball\ voucher\ benefits|book\ netball\ voucher\ benefit|book\ netball\ voucher\ benefits|reserve\ netball\ voucher\ benefit|reserve\ netball\ voucher\ benefits|schedule\ netball\ voucher\ benefit|schedule\ netball\ voucher\ benefits|attend\ netball\ voucher\ benefit|attend\ netball\ voucher\ benefits|netball\ voucher\ benefit\ \&\ prizes|netball\ voucher\ benefits\ \&\ prizes|netball\ voucher\ benefit\ \+\ prizes|netball\ voucher\ benefits\ \+\ prizes|netball\ voucher\ benefit\ \&\ gifts|netball\ voucher\ benefits\ \&\ gifts|netball\ voucher\ benefit\ \+\ gifts|netball\ voucher\ benefits\ \+\ gifts|netball\ voucher\ benefit\ \&\ treats|netball\ voucher\ benefits\ \&\ treats|netball\ voucher\ benefit\ \+\ treats|netball\ voucher\ benefits\ \+\ treats|〔netball\ voucher\ benefit〕|〔netball\ voucher\ benefits〕|『netball\ voucher\ benefit』|『netball\ voucher\ benefits』|netball\ voucher\ benefit_|netball\ voucher\ benefits_|netball\ voucher\ benefit>|netball\ voucher\ benefits>|our\ weekly\ netball\ voucher\ benefit|our\ weekly\ netball\ voucher\ benefits|our\ monthly\ netball\ voucher\ benefit|our\ monthly\ netball\ voucher\ benefits|netball\ voucher\ benefits\ of\ \$75|weekly\ netball\ voucher\ benefits\ package|netball\ voucher\ benefit\ for\ casual\ staff|netball\ voucher\ benefits\ for\ casual\ staff|netball\ voucher\ benefit\ for\ agency\ staff|netball\ voucher\ benefits\ for\ agency\ staff|netball\ voucher\ benefit\ for\ associates|netball\ voucher\ benefits\ for\ associates|netball\ voucher\ benefit\ for\ consultants|netball\ voucher\ benefits\ for\ consultants|netball\ voucher\ benefit\ for\ bar\ staff|netball\ voucher\ benefits\ for\ bar\ staff|netball\ voucher\ benefit\ for\ leadership|netball\ voucher\ benefits\ for\ leadership|netball\ voucher\ benefit\ for\ supervisors|netball\ voucher\ benefits\ for\ supervisors|netball\ voucher\ benefit\ of\ 200\ dollars|netball\ voucher\ benefits\ of\ 200\ dollars|netball\ voucher\ benefit\ for\ employees\ only|netball\ voucher\ benefits\ for\ employees\ only|netball\ voucher\ benefit\ up\ to\ \$50|netball\ voucher\ benefits\ up\ to\ \$50|netball\ voucher\ benefit\ \$50|netball\ voucher\ benefits\ \$50|netball\ voucher\ benefit\ \-\ free|netball\ voucher\ benefits\ \-\ free|netball\ voucher\ benefit\ starting\ now|netball\ voucher\ benefits\ starting\ now|unlimited\ netball\ voucher\ benefit|unlimited\ netball\ voucher\ benefits|unlimited\ netball\ voucher\ benefit\ program|full\ netball\ voucher\ benefit|full\ netball\ voucher\ benefits|full\ netball\ voucher\ benefit\ program|comprehensive\ netball\ voucher\ benefit|comprehensive\ netball\ voucher\ benefits|comprehensive\ netball\ voucher\ benefit\ program|onsite\ netball\ voucher\ benefit|onsite\ netball\ voucher\ benefits|onsite\ netball\ voucher\ benefit\ program|on\-site\ netball\ voucher\ benefit|on\-site\ netball\ voucher\ benefits|on\-site\ netball\ voucher\ benefit\ program|netball\ voucher\ benefit\ programme|netball\ voucher\ benefits\ programme|netball\ voucher\ benefit\ programmes|netball\ voucher\ benefit\ \(annual\)|netball\ voucher\ benefits\ \(annual\)|netball\ voucher\ benefit\ covered|netball\ voucher\ benefits\ covered|netball\ voucher\ benefit\ upon\ joining|netball\ voucher\ benefits\ upon\ joining|netball\ voucher\ benefit\ on\ joining|netball\ voucher\ benefit\ when\ you\ join|netball\ voucher\ benefit\ program:|netball\ voucher\ benefit\ program\?|netball\ voucher\ benefits\ program:|\*\*netball\ voucher\ benefit\ program\*\*|\*netball\ voucher\ benefit\ program\*|netball\ voucher\ benefit\ deals|netball\ voucher\ benefit\ offers|netball\ voucher\ benefits\ deals|netball\ voucher\ benefits\ offers|netball\ voucher\ benefit\ included\?|netball\ voucher\ benefits\ included\?|netball\ voucher\ benefit\ guaranteed|netball\ voucher\ benefits\ guaranteed|netball\ voucher\ benefit\ on\ us|netball\ voucher\ benefits\ on\ us|netball\ voucher\ benefit\ too|netball\ voucher\ benefits\ too|netball\ voucher\ benefit\ in\ pay|netball\ voucher\ benefits\ in\ pay|netball\ voucher\ benefit\ \(level\ 2\)|netball\ voucher\ benefits\ \(level\ 2\)|netball\ voucher\ benefit\ level\ 2|netball\ voucher\ benefits\ level\ 2|netball\ voucher\ benefit\ \(level\ 3\)|netball\ voucher\ benefit\ level\ 3)[.!)]?$/.test(x));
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
