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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:siciliana\ pass\ benefit|siciliana\ pass\ benefit\ program|siciliana\ pass\ provided\ benefit|siciliana\ pass\ allowance\ benefit|siciliana\ pass\ stipend\ benefit|siciliana\ pass\ coverage\ benefit|siciliana\ pass\ perk\ benefit\ program|siciliana\ pass\ access\ benefit\ program|siciliana\ pass\ benefit\ provided|employee\ siciliana\ pass\ benefit|siciliana\ pass\ benefit\ program\ provided|siciliana\ pass\ benefits|siciliana\ pass\ benefit\ included|siciliana\ pass\ benefit\ package|includes\ siciliana\ pass\ benefit|free\ siciliana\ pass\ benefit|siciliana\ pass\ benefit\-program|siciliana\-pass\ benefit\-program|siciliana\ pass\ benefit\ plan|siciliana\ pass\ benefit\ offered|siciliana\ pass\ benefits\ program|siciliana\ pass\-benefit|siciliana\-pass\ benefit|siciliana\-pass\-benefit|siciliana\ pass\-benefit\ program|siciliana\ pass\ benefits\ package|employee\ siciliana\ pass\ benefits|siciliana\ pass\ benefits\ included|siciliana\-pass\ benefits|siciliana\ pass\ benefits\ plan|siciliana\ pass\ benefits\ offered|includes\ siciliana\ pass\ benefits|free\ siciliana\ pass\ benefits|a\ siciliana\ pass\ benefit|the\ siciliana\ pass\ benefit|\(siciliana\ pass\ benefit\)|siciliana\ pass\ benefit\?|siciliana\ pass\ benefit:|siciliana\ pass\ benefits\ program\ provided|siciliana–pass\ benefit|a\ siciliana\ pass\ benefits|the\ siciliana\ pass\ benefits|free\ siciliana\ pass\ benefits\ program|includes\ siciliana\ pass\ benefit\ program|free\ siciliana\ pass\ benefit\ program|siciliana\ pass\ benefit\ available|siciliana\ pass\ benefits\ available|employee\ siciliana\ pass\ benefits\ program|our\ siciliana\ pass\ benefit|with\ siciliana\ pass\ benefit|siciliana\ pass–benefit|siciliana\ pass\ benefit\ for\ employees|siciliana\ pass\ benefits\ for\ employees|siciliana\ pass\ benefit\ for\ all\ employees|siciliana\ pass\ benefit\ for\ staff|siciliana\ pass\ benefits\ for\ staff|siciliana\ pass\ benefit\ for\ all\ staff|siciliana\ pass\ benefits\ for\ all\ staff|siciliana—pass\ benefit|siciliana\ pass—benefit|siciliana—pass\ benefits|siciliana\ pass—benefits|siciliana–pass\ benefits|siciliana\ pass–benefits|siciliana\ pass\-benefits|siciliana\-pass\-benefits|siciliana\ pass\-benefits\ program|siciliana\-pass\ benefits\ program|siciliana\ pass\ benefits\ for\ all\ employees|siciliana\-pass\ benefit\ program|siciliana\-pass\ benefit\ plan|siciliana\-pass\ benefits\ plan|siciliana\ pass\ benefit\ programs|siciliana\ pass\ benefits\ programs|siciliana\ pass\ benefits\-program|siciliana–pass\ benefit\ program|siciliana—pass\ benefit\ program|a\ siciliana\ pass\ benefit\ program|the\ siciliana\ pass\ benefit\ program|a\ siciliana\ pass\ benefits\ program|siciliana–pass–benefit|siciliana–pass–benefits|siciliana—pass—benefit|siciliana\ pass\ benefit\ for\ team|siciliana\ pass\ benefits\ for\ team|siciliana\ pass\ benefit\ for\ the\ team|siciliana\ pass\ benefits\ for\ the\ team|including\ siciliana\ pass\ benefit|including\ siciliana\ pass\ benefits|includes\ a\ siciliana\ pass\ benefit|includes\ the\ siciliana\ pass\ benefit|including\ a\ siciliana\ pass\ benefit|including\ the\ siciliana\ pass\ benefit|your\ siciliana\ pass\ benefit|siciliana\ pass\ benefit\ packages|siciliana\ pass\ benefit\ plans|siciliana\ pass\ benefits\ packages|siciliana\ pass\ benefits\ plans|siciliana\ pass\ benefit\ for\ everyone|siciliana\ pass\ benefits\ for\ everyone|siciliana\ pass\ benefit\ for\ members|siciliana\ pass\ benefit\ for\ workers|siciliana—pass—benefits|siciliana\ pass\ benefit\ for\ team\ members|siciliana\ pass\ benefits\ for\ team\ members|siciliana\ pass\ benefit\ for\ colleagues|siciliana\ pass\ benefits\ for\ colleagues|siciliana\ pass\ benefit\ for\ teammates|siciliana\ pass\ benefits\ for\ teammates|siciliana\ pass\ benefits\ for\ workers|siciliana\ pass\ benefit\ for\ all\ workers|siciliana\ pass\ benefit\ for\ personnel|siciliana\ pass\ benefits\ for\ personnel|siciliana\ pass\ benefits\ for\ all\ workers|siciliana\ pass\ benefit\ for\ all\ teammates|siciliana\ pass\ benefit\ for\ all\ personnel|siciliana\ pass\ benefits\ for\ all\ members|siciliana\ pass\ benefit\ for\ all\ members|siciliana\ pass\ benefit\ program\ for\ employees|siciliana\ pass\ benefits\ program\ for\ employees|siciliana\ pass\ benefit\ plan\ for\ staff|siciliana\ pass\ benefits\ plan\ for\ staff|siciliana\ pass\ benefit\ program\ for\ staff|siciliana\ pass\ benefit\ plan\ for\ employees|siciliana\ pass\ benefits\ program\ for\ staff|siciliana\ pass\ benefits\ plan\ for\ employees|siciliana\ pass\ benefit\ for\ our\ staff|siciliana\ pass\ benefits\ for\ our\ staff|siciliana\ pass\ benefit\ for\ our\ team|siciliana\ pass\ benefits\ for\ our\ team|siciliana\ pass\ benefit\ for\ our\ employees|employee\ siciliana\ pass\ benefit\ program|employee\ siciliana\ pass\ benefit\ plan|employees\ siciliana\ pass\ benefit\ program|staff\ siciliana\ pass\ benefit\ program|monthly\ siciliana\ pass\ benefit|monthly\ siciliana\ pass\ benefits|monthly\ siciliana\ pass\ benefit\ program|monthly\ siciliana\ pass\ benefits\ program|monthly\ siciliana\ pass\ benefit\ plan|monthly\ siciliana\ pass\ benefits\ plan|free\ siciliana\ pass\ benefit\ plan|free\ siciliana\ pass\ benefits\ plan|siciliana\ pass\ benefit\ plan\ provided|siciliana\ pass\ benefits\ plan\ provided|siciliana\ pass\ benefit\ package\ provided|our\ siciliana\ pass\ benefits|siciliana\-pass\ benefit\ for\ staff|siciliana\-pass\ benefits\ for\ staff|siciliana\-pass\ benefit\ for\ employees|siciliana\-pass\ benefit\ for\ team|siciliana\-pass\ benefit\ for\ all\ employees|siciliana\-pass\ benefit\ for\ all\ staff|siciliana\ pass\ benefit\ for\ contractors|siciliana\ pass\ benefits\ for\ contractors|siciliana\ pass\ benefit\ scheme|siciliana\ pass\ benefits\ scheme|a\ siciliana\-pass\-benefit|a\ siciliana\-pass\ benefit|a\ siciliana\ pass\-benefit|the\ siciliana\-pass\-benefit|the\ siciliana\-pass\ benefits|the\ siciliana\ pass\-benefits|the\ siciliana\-pass\-benefits|siciliana\-pass\ benefits\ programs|siciliana\-pass\-benefits\ programs|siciliana\ pass\-benefits\ programs|annual\ siciliana\ pass\ benefit|annual\ siciliana\ pass\ benefits|annual\ siciliana\ pass\ benefit\ program|annual\ siciliana\ pass\ benefit\ plan|siciliana\ pass\ benefit\ for\ interns|siciliana\ pass\ benefits\ for\ interns|siciliana\ pass\ benefit\ program\ for\ interns|generous\ siciliana\ pass\ benefit|generous\ siciliana\ pass\ benefits|siciliana\ pass\ benefit\ for\ you|siciliana\ pass\ benefits\ for\ you|with\ a\ siciliana\ pass\ benefit|with\ a\ siciliana\ pass\ benefits|siciliana\ pass\ benefit\ program\ for\ team|siciliana\ pass\ benefits\ program\ for\ team|siciliana\ pass\ benefit\ plan\ for\ team|siciliana\ pass\ benefits\ plan\ for\ team|siciliana\ pass\ benefit\ program\ for\ the\ team|siciliana\ pass\ benefit\ plan\ for\ the\ team|siciliana\ pass\ benefit\ program\ for\ our\ team|siciliana\ pass\ benefit\ plan\ for\ our\ team|siciliana\ pass\ benefit\ package\ for\ team|siciliana\ pass\ benefits\ package\ for\ team|siciliana\ pass\ benefit\ programs\ for\ team|siciliana\ pass\ benefit\ plans\ for\ team|siciliana\ pass\ benefit\ for\ new\ hires|siciliana\ pass\ benefits\ for\ new\ hires|siciliana\ pass\ benefit\ program\ for\ new\ hires|quarterly\ siciliana\ pass\ benefit|quarterly\ siciliana\ pass\ benefits|quarterly\ siciliana\ pass\ benefit\ program|quarterly\ siciliana\ pass\ benefit\ plan|siciliana\ passs\ benefit|siciliana\ passs\ benefits|siciliana\ pass\ benefit\ monthly|siciliana\ pass\ benefits\ monthly|wellness\ siciliana\ pass\ benefit|siciliana\ pass\ benefit\.\.\.|siciliana\ pass\ benefit\ program\ for\ all\ employees|siciliana\ pass\ benefit\ plan\ for\ all\ staff|siciliana\ pass\ benefit\ package\ for\ employees|siciliana\ pass\ benefit\ program\ for\ contractors|siciliana\ pass\ benefit\ scheme\ for\ employees|siciliana\ pass\ benefit\ for\ all\ team\ members|siciliana\ pass\ benefit\ available\ for\ employees|siciliana\ pass\ benefit\ included\ for\ staff|siciliana\ pass\ benefit\ stipend|siciliana\ pass\ benefit\ of\ \$100|siciliana\ pass\ benefits\ program\ for\ all\ employees|siciliana\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ siciliana\ pass\ benefit|free\ monthly\ siciliana\ pass\ benefits|monthly\ free\ siciliana\ pass\ benefit|free\ weekly\ siciliana\ pass\ benefit|free\ annual\ siciliana\ pass\ benefit|free\ quarterly\ siciliana\ pass\ benefit|weekly\ siciliana\ pass\ benefit|weekly\ siciliana\ pass\ benefits|daily\ siciliana\ pass\ benefit|daily\ siciliana\ pass\ benefits|generous\ siciliana\ pass\ benefit\ program|generous\ siciliana\ pass\ benefits\ program|generous\ siciliana\ pass\ benefit\ plan|generous\ siciliana\ pass\ benefit\ package|monthly\ siciliana\ pass\ benefit\ package|monthly\ siciliana\ pass\ benefits\ package|annual\ siciliana\ pass\ benefit\ package|quarterly\ siciliana\ pass\ benefit\ package|weekly\ siciliana\ pass\ benefit\ package|monthly\ siciliana\ pass\ stipend\ benefit|siciliana\ pass\ benefit\ entitlement|siciliana\ pass\ benefits\ entitlement|siciliana\ pass\ benefit\ offer|siciliana\ pass\ benefits\ offer|siciliana\ pass\ benefit\ perk|siciliana\ pass\ benefits\ perk|siciliana\ pass\ benefit\ available\ for\ staff|siciliana\ pass\ benefit\ \(included\)|siciliana\ pass\ benefits\ \(included\)|free\ siciliana\ pass\ benefit\ for\ staff|free\ siciliana\ pass\ benefits\ for\ staff|free\ siciliana\ pass\ benefit\ for\ employees|free\ siciliana\ pass\ benefits\ for\ employees|free\ siciliana\ pass\ benefit\ for\ team|free\ siciliana\ pass\ benefit\ for\ all\ staff|free\ siciliana\ pass\ benefit\ for\ our\ staff|free\ siciliana\ pass\ benefit\ for\ our\ team|our\ siciliana\ pass\ benefit\ program|our\ siciliana\ pass\ benefits\ program|our\ siciliana\ pass\ benefit\ plan|our\ siciliana\ pass\ benefits\ plan|our\ siciliana\ pass\ benefit\ package|our\ siciliana\ pass\ benefits\ package|your\ siciliana\ pass\ benefit\ program|your\ siciliana\ pass\ benefit\ plan|siciliana\ pass\ benefit\ for\ remote\ staff|siciliana\ pass\ benefits\ for\ remote\ staff|siciliana\ pass\ benefit\ for\ remote\ employees|siciliana\ pass\ benefits\ for\ remote\ employees|siciliana\ pass\ benefit\ for\ remote\ team|siciliana\ pass\ benefit\ for\ remote\ workers|siciliana\ pass\ benefit\ for\ remote\ team\ members|remote\ siciliana\ pass\ benefit|remote\ siciliana\ pass\ benefits|remote\ siciliana\ pass\ benefit\ program|siciliana\ pass\ benefit\ for\ hybrid\ staff|siciliana\ pass\ benefit\ for\ hybrid\ employees|hybrid\ siciliana\ pass\ benefit|siciliana\ pass\ benefit\ for\ on\-site\ staff|staff\ siciliana\ pass\ benefit|staff\ siciliana\ pass\ benefits|siciliana\ pass\ benefit\ schemes|siciliana\ pass\ benefits\ schemes|siciliana\ pass\ benefit\ of\ \$50|siciliana\ pass\ benefits\ of\ \$50|siciliana\ pass\ benefit\ of\ \$25|siciliana\ pass\ benefit\ of\ \$200|monthly\ free\ siciliana\ pass\ benefits|free\ monthly\ siciliana\ pass\ benefit\ program|with\ siciliana\ pass\ benefits|with\ the\ siciliana\ pass\ benefit|with\ the\ siciliana\ pass\ benefits|our\ siciliana\ pass\ benefit\ for\ staff|our\ siciliana\ pass\ benefits\ for\ staff|our\ siciliana\ pass\ benefit\ for\ employees|our\ siciliana\ pass\ benefit\ for\ team|your\ siciliana\ pass\ benefit\ for\ staff|siciliana\ pass\ benefits\ provided|siciliana\ pass\ benefit\ provided\ for\ staff|weekly\ siciliana\ pass\ benefit\ program|weekly\ siciliana\ pass\ benefits\ program|weekly\ siciliana\ pass\ benefit\ plan|daily\ siciliana\ pass\ benefit\ program|siciliana\ pass\ benefit\ for\ part\-timers|siciliana\ pass\ benefits\ for\ part\-timers|siciliana\ pass\ benefit\ for\ part\-time\ staff|siciliana\ pass\ benefit\ for\ full\-time\ staff|complimentary\ siciliana\ pass\ benefit|complimentary\ siciliana\ pass\ benefits|siciliana\ pass\ benefit\ for\ vendors|siciliana\ pass\ benefits\ for\ vendors|siciliana\ pass\ benefit\ onsite|siciliana\ pass\ benefits\ onsite|siciliana\ pass\ benefit\ on\-site|siciliana\ pass\ benefit\ for\ seasonal\ staff|siciliana\ pass\ benefits\ for\ seasonal\ staff|siciliana\ pass\ benefit\ for\ temporary\ staff|siciliana\ pass\ benefits\ for\ temporary\ staff|siciliana\ pass\ benefit\ for\ contract\ staff|siciliana\ pass\ benefits\ for\ contract\ staff|siciliana\ pass\ benefits\ for\ on\-site\ staff|siciliana\ pass\ benefits\ for\ on\-site\ employees|siciliana\ pass\ benefits\ for\ hybrid\ staff|siciliana\ pass\ benefits\ for\ hybrid\ employees|siciliana\ pass\ benefit\ for\ hybrid\ team|siciliana\ pass\ benefits\ for\ hybrid\ team|siciliana\ pass\ benefits\ for\ remote\ workers|siciliana\ pass\ benefit\ for\ on\-site\ team|siciliana\ pass\ benefits\ for\ on\-site\ team|siciliana\ pass\ benefit\ for\ on\-site\ workers|siciliana\ pass\ benefits\ for\ on\-site\ workers|siciliana\ pass\ benefit\ included\ for\ everyone|siciliana\ pass\ benefits\ included\ for\ everyone|siciliana\ pass\ benefit\ \(free\)|siciliana\ pass\ benefits\ \(free\)|siciliana\ pass\ benefit\ for\ seasonal\ employees|siciliana\ pass\ benefit\ for\ temporary\ employees|seasonal\ siciliana\ pass\ benefit|temporary\ siciliana\ pass\ benefit|siciliana\ pass\ benefit\ for\ seasonal\ workers|siciliana\ pass\ benefits\ for\ seasonal\ workers|siciliana\ pass\ benefit\ for\ contract\ workers|siciliana\ pass\ benefits\ for\ contract\ workers|siciliana\ pass\ benefit\ for\ hybrid\ workers|siciliana\ pass\ benefits\ for\ hybrid\ workers|siciliana\ pass\ benefit\ options|siciliana\ pass\ benefits\ options|siciliana\ pass\ benefit\ option|siciliana\ pass\ benefit\ for\ volunteers|siciliana\ pass\ benefits\ for\ volunteers|siciliana\ pass\ benefits\?|siciliana\ pass\ benefits:|siciliana\ pass\ benefits\.|siciliana\ pass\ benefits!|siciliana\ pass\ benefits\)|siciliana\ pass\ benefit\ included\ for\ all|employees\ siciliana\ pass\ benefit|employees\ siciliana\ pass\ benefits|a\ siciliana\ pass\ benefit\ for\ employees|a\ siciliana\ pass\ benefit\ for\ staff|the\ siciliana\ pass\ benefit\ for\ employees|the\ siciliana\ pass\ benefit\ for\ staff|siciliana\ pass\ benefit\ for\ the\ whole\ team|siciliana\ pass\ benefits\ for\ the\ whole\ team|siciliana\ pass\ benefit\ for\ everybody|siciliana\ pass\ benefits\ for\ everybody|paid\ siciliana\ pass\ benefit|paid\ siciliana\ pass\ benefits|siciliana\ pass\ benefit\ reimbursement|siciliana\ pass\ benefits\ reimbursement|siciliana\ pass\ benefit\ for\ new\ staff|siciliana\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ siciliana\ pass\ benefit|includes\ generous\ siciliana\ pass\ benefit|siciliana\ pass\ benefit\ for\ new\ employees|siciliana\ pass\ benefits\ for\ new\ employees|siciliana\ pass\ benefit\ for\ all|siciliana\ pass\ benefits\ for\ all|siciliana\ pass\ benefit\ for\ the\ staff|siciliana\ pass\ benefits\ for\ the\ staff|siciliana\ pass\ benefit\ for\ the\ employees|siciliana\ pass\ benefits\ for\ the\ employees|siciliana\ pass\ benefit\ for\ people|siciliana\ pass\ benefits\ for\ people|siciliana\ pass\ benefit\ for\ the\ office|siciliana\ pass\ benefits\ for\ the\ office|offers\ siciliana\ pass\ benefit|offers\ siciliana\ pass\ benefits|siciliana\ pass\ benefit\ at\ no\ cost|siciliana\ pass\ benefits\ at\ no\ cost|siciliana\ pass\ benefit\ annually|siciliana\ pass\ benefits\ annually|siciliana\ pass\ benefit\ yearly|siciliana\ pass\ benefits\ yearly|siciliana\ pass\ benefit\ for\ staff\ members|siciliana\ pass\ benefits\ for\ staff\ members|siciliana\ pass\ benefit\ of\ \$75|siciliana\ pass\ benefit\ of\ \$150|siciliana\ pass\ benefit\ of\ \$1000|yearly\ siciliana\ pass\ benefit|yearly\ siciliana\ pass\ benefits|we\ offer\ a\ siciliana\ pass\ benefit|we\ offer\ siciliana\ pass\ benefit|siciliana\ pass\ benefit\ applies|siciliana\ pass\ benefits\ apply|siciliana\ pass\ benefit\ eligibility|siciliana\ pass\ benefits\ eligibility|siciliana\ pass\ benefit\ for\ freelancers|siciliana\ pass\ benefits\ for\ freelancers|siciliana\ pass\ benefit\ for\ gig\ workers|siciliana\ pass\ benefit\ for\ shift\ workers|siciliana\ pass\ benefit\ for\ night\ staff|siciliana\ pass\ benefit\ for\ weekend\ staff|siciliana\ pass\ benefit\ for\ hourly\ staff|siciliana\ pass\ benefit\ for\ managers|siciliana\ pass\ benefit\ for\ directors|siciliana\ pass\ benefit\ for\ drivers|siciliana\ pass\ benefit\ for\ nurses|siciliana\ pass\ benefit\ for\ trainees|siciliana\ pass\ benefit\ for\ part\-time\ workers|siciliana\ pass\ benefits\ for\ part\-time\ workers|siciliana\ pass\ benefit\ for\ full\-time\ workers|siciliana\ pass\ benefits\ for\ full\-time\ workers|siciliana\ pass\ benefit\ for\ our\ contractors|siciliana\ pass\ benefits\ for\ our\ contractors|siciliana\ pass\ benefit\ of\ \$250|siciliana\ pass\ benefit\ of\ \$300|siciliana\ pass\ benefit\ worth\ \$100|siciliana\ pass\ benefit\ worth\ \$500|siciliana\ pass\ benefit\ up\ to\ \$100|siciliana\ pass\ benefits\ up\ to\ \$100|siciliana\ pass\ benefit\ \(monthly\)|siciliana\ pass\ benefits\ \(monthly\)|siciliana\ pass\ benefit\ \(remote\)|siciliana\ pass\ benefit\ \(for\ employees\)|siciliana\ pass\ benefit\ subsidy|siciliana\ pass\ benefit\ discount|siciliana\ pass\ benefit\ voucher|subsidized\ siciliana\ pass\ benefit|subsidized\ siciliana\ pass\ benefits|company\ siciliana\ pass\ benefit|company\ siciliana\ pass\ benefits|siciliana\ pass\ benefit\ –\ program|siciliana\ pass\ benefit\ –\ included|siciliana\ pass\ benefit!!|siciliana\ pass\ benefits!!|siciliana\ pass\ benefit!\?|siciliana\ pass\ benefit\ for\ students|siciliana\ pass\ benefits\ for\ students|siciliana\ pass\ benefit\ for\ learners|siciliana\ pass\ benefits\ for\ learners|siciliana\ pass\ benefit\ for\ pupils|siciliana\ pass\ benefit\ for\ teachers|siciliana\ pass\ benefit\ for\ parents|siciliana\ pass\ benefit\ for\ graduates|siciliana\ pass\ benefit\ for\ alumni|siciliana\ pass\ benefit\ for\ a\ student|student\ siciliana\ pass\ benefit|student\ siciliana\ pass\ benefits|siciliana\ pass\ benefit\ credit|siciliana\ pass\ benefits\ credit|siciliana\ pass\ benefit\ credits|siciliana\ pass\ benefit\ worth\ \$250|siciliana\ pass\ benefits\ worth\ \$250|siciliana\ pass\ benefit\ worth\ \$50|siciliana\ pass\ benefit\ worth\ \$200|siciliana\ pass\ benefit\ worth\ \$75|siciliana\ pass\ benefit\ worth\ \$150|siciliana\ pass\ benefit\ of\ \$500|siciliana\ pass\ benefits\ of\ \$500|siciliana\ pass\ benefit\ up\ to\ \$250|siciliana\ pass\ benefits\ up\ to\ \$250|siciliana\ pass\ benefit\ allowance|siciliana\ pass\ benefits\ allowance|siciliana\ pass\ benefit\ cashback|siciliana\ pass\ benefit\ rebate|siciliana\ pass\ benefit\ refund|siciliana\ pass\ benefit\-programs|siciliana\ pass\ benefits\-programs|siciliana\ pass\ benefit\-plans|siciliana\ pass\ benefit\-packages|siciliana\ pass\ benefit–program|siciliana\ pass\ benefit–programs|siciliana\ pass\ benefit–plan|siciliana\ pass\ benefit–plans|siciliana\ pass\ benefit–package|siciliana\ pass\ benefit–packages|siciliana\ pass\ benefits–program|siciliana\ pass\ benefits–programs|siciliana\ pass\ benefit—program|siciliana\ pass\ benefit—programs|siciliana\ pass\ benefit—plan|siciliana\ pass\ benefit—package|siciliana\ pass\ benefit\ \(staff\)|siciliana\ pass\ benefits\ \(staff\)|siciliana\ pass\ benefit\ \(employees\)|siciliana\ pass\ benefit\ \(team\)|siciliana\ pass\ benefit\ \(all\ staff\)|siciliana\ pass\ benefit\ \(everyone\)|siciliana\ pass\ benefit\ \(for\ staff\)|no\ siciliana\ pass\ benefit|no\ siciliana\ pass\ benefits|siciliana\ pass\ benefit\ policy|siciliana\ pass\ benefits\ policy|siciliana\ pass\ benefit\ policies|siciliana\ pass\ benefits–plan|siciliana\ pass\ benefits–plans|siciliana\ pass\ benefits–package|siciliana\ pass\ benefits–packages|siciliana\ pass\ benefits—program|siciliana\ pass\ benefits—programs|siciliana\ pass\ benefits—plan|siciliana\ pass\ benefits—plans|siciliana\ pass\ benefits—package|siciliana\ pass\ benefits—packages|siciliana\ pass\ benefit—plans|siciliana\ pass\ benefit—packages|siciliana\ pass\ benefit\-perk|siciliana\ pass\ benefit\-perks|siciliana\ pass\ benefits\-perk|siciliana\ pass\ benefit\-scheme|siciliana\ pass\ benefit\-schemes|siciliana\ pass\ benefit\-option|siciliana\ pass\ benefit\-options|siciliana\ pass\ benefit\-policy|siciliana\ pass\ benefit\-policies|siciliana\ pass\ benefit\-entitlement|siciliana\ pass\ benefit\-reimbursement|siciliana\ pass\ benefit\-stipend|siciliana\ pass\ benefit\-allowance|a\ siciliana\ pass\ benefit\ plan|a\ siciliana\ pass\ benefit\ plans|a\ siciliana\ pass\ benefit\ package|a\ siciliana\ pass\ benefit\ packages|a\ siciliana\ pass\ benefits\ plan|a\ siciliana\ pass\ benefits\ package|a\ siciliana\ pass\ benefit\ perk|a\ siciliana\ pass\ benefit\ scheme|a\ siciliana\ pass\ benefit\ policy|the\ siciliana\ pass\ benefit\ plan|the\ siciliana\ pass\ benefit\ package|the\ siciliana\ pass\ benefits\ plan|the\ siciliana\ pass\ benefits\ package|the\ siciliana\ pass\ benefit\ perk|the\ siciliana\ pass\ benefit\ scheme|siciliana\ pass\ benefit\ today|siciliana\ pass\ benefits\ today|siciliana\ pass\ benefit\ now|siciliana\ pass\ benefits\ now|siciliana\ pass\ benefit\ plan\ today|siciliana\ pass\ benefit\ program\ today|siciliana\ pass\ benefit\ of\ \$400|siciliana\ pass\ benefits\ of\ \$400|siciliana\ pass\ benefit\ worth\ \$400|siciliana\ pass\ benefits\ worth\ \$400|siciliana\ pass\ benefit\ up\ to\ \$400|siciliana\ pass\ benefits\ up\ to\ \$400|siciliana\ pass\ benefit\ of\ \$600|siciliana\ pass\ benefits\ of\ \$600|siciliana\ pass\ benefit\ worth\ \$600|siciliana\ pass\ benefits\ worth\ \$600|siciliana\ pass\ benefit\ up\ to\ \$600|siciliana\ pass\ benefits\ up\ to\ \$600|siciliana\ pass\ benefit\ of\ \$800|siciliana\ pass\ benefits\ of\ \$800|siciliana\ pass\ benefit\ worth\ \$800|siciliana\ pass\ benefits\ worth\ \$800|siciliana\ pass\ benefit\ up\ to\ \$800|siciliana\ pass\ benefits\ up\ to\ \$800|siciliana\ pass\ benefit\ for\ dads|siciliana\ pass\ benefits\ for\ dads|siciliana\ pass\ benefit\ for\ fathers|siciliana\ pass\ benefits\ for\ fathers|siciliana\ pass\ benefits\ for\ parents|siciliana\ pass\ benefit\ for\ crew|siciliana\ pass\ benefits\ for\ crew|siciliana\ pass\ benefit\ for\ aides|siciliana\ pass\ benefits\ for\ aides|siciliana\ pass\ benefit\ for\ temps|siciliana\ pass\ benefits\ for\ temps|siciliana\ pass\ benefit\ for\ helpers|siciliana\ pass\ benefits\ for\ helpers|siciliana\ pass\ benefit\ for\ apprentices|siciliana\ pass\ benefits\ for\ apprentices|siciliana\ pass\ benefit\ for\ applicants|siciliana\ pass\ benefits\ for\ applicants|siciliana\ pass\ benefit\ for\ candidates|siciliana\ pass\ benefits\ for\ candidates|siciliana\ pass\ benefit\ for\ executives|siciliana\ pass\ benefits\ for\ executives|siciliana\ pass\ benefit\ bonus|siciliana\ pass\ benefits\ bonus|siciliana\ pass\ benefit\ grant|siciliana\ pass\ benefits\ grant|siciliana\ pass\ benefit\ points|siciliana\ pass\ benefits\ points|siciliana\ pass\ benefit\ reward|siciliana\ pass\ benefits\ reward|siciliana\ pass\ benefit\ coverage|siciliana\ pass\ benefits\ coverage|siciliana\ pass\ benefit\ fund|siciliana\ pass\ benefits\ fund|siciliana\ pass\ benefit\ support|siciliana\ pass\ benefits\ support|additional\ siciliana\ pass\ benefit|additional\ siciliana\ pass\ benefits|extra\ siciliana\ pass\ benefit|extra\ siciliana\ pass\ benefits|siciliana\ pass\ benefit\ \$400|siciliana\ pass\ benefits\ \$400|siciliana\ pass\ benefit\ \$600|siciliana\ pass\ benefits\ \$600|siciliana\ pass\ benefit\ \$800|siciliana\ pass\ benefits\ \$800|siciliana\ pass\ benefit\ \$900|siciliana\ pass\ benefits\ \$900|siciliana\ pass\ benefit\ of\ \$900|siciliana\ pass\ benefits\ of\ \$900|siciliana\ pass\ benefit\ worth\ \$900|siciliana\ pass\ benefits\ worth\ \$900|siciliana\ pass\ benefit\ up\ to\ \$900|siciliana\ pass\ benefits\ up\ to\ \$900|siciliana\ pass\ benefit\ for\ moms|siciliana\ pass\ benefits\ for\ moms|siciliana\ pass\ benefit\ for\ mothers|siciliana\ pass\ benefits\ for\ mothers|siciliana\ pass\ benefit\ for\ kids|siciliana\ pass\ benefits\ for\ kids|siciliana\ pass\ benefit\ for\ children|siciliana\ pass\ benefits\ for\ children|siciliana\ pass\ benefit\ for\ seniors|siciliana\ pass\ benefits\ for\ seniors|siciliana\ pass\ benefit\ for\ retirees|siciliana\ pass\ benefits\ for\ retirees|siciliana\ pass\ benefit\ for\ veterans|siciliana\ pass\ benefits\ for\ veterans|siciliana\ pass\ benefit\ for\ spouses|siciliana\ pass\ benefits\ for\ spouses|siciliana\ pass\ benefit\ for\ partners|siciliana\ pass\ benefits\ for\ partners|siciliana\ pass\ benefit\ for\ families|siciliana\ pass\ benefits\ for\ families|siciliana\ pass\ benefit\ for\ dependents|siciliana\ pass\ benefits\ for\ dependents|siciliana\ pass\ benefit\ card|siciliana\ pass\ benefits\ card|siciliana\ pass\ benefit\ pass|siciliana\ pass\ benefits\ pass|siciliana\ pass\ benefit\ access|siciliana\ pass\ benefits\ access|siciliana\ pass\ benefit\ entry|siciliana\ pass\ benefits\ entry|siciliana\ pass\ benefit\ \$1000|siciliana\ pass\ benefits\ \$1000|siciliana\ pass\ benefit\ worth\ \$1000|siciliana\ pass\ benefits\ worth\ \$1000|siciliana\ pass\ benefit\ up\ to\ \$1000|siciliana\ pass\ benefits\ up\ to\ \$1000|siciliana\ pass\ benefit\ \$125|siciliana\ pass\ benefits\ \$125|siciliana\ pass\ benefit\ \$175|siciliana\ pass\ benefits\ \$175|siciliana\ pass\ benefit\ for\ grandparents|siciliana\ pass\ benefits\ for\ grandparents|siciliana\ pass\ benefit\ for\ toddlers|siciliana\ pass\ benefits\ for\ toddlers|siciliana\ pass\ benefit\ for\ infants|siciliana\ pass\ benefits\ for\ infants|siciliana\ pass\ benefit\ for\ babies|siciliana\ pass\ benefits\ for\ babies|siciliana\ pass\ benefit\ for\ teens|siciliana\ pass\ benefits\ for\ teens|siciliana\ pass\ benefit\ for\ teenagers|siciliana\ pass\ benefits\ for\ teenagers|siciliana\ pass\ benefit\ for\ adults|siciliana\ pass\ benefits\ for\ adults|siciliana\ pass\ benefit\ for\ women|siciliana\ pass\ benefits\ for\ women|siciliana\ pass\ benefit\ for\ men|siciliana\ pass\ benefits\ for\ men|siciliana\ pass\ benefit\ for\ girls|siciliana\ pass\ benefits\ for\ girls|siciliana\ pass\ benefit\ for\ boys|siciliana\ pass\ benefits\ for\ boys|siciliana\ pass\ benefit\ ticket|siciliana\ pass\ benefits\ ticket|siciliana\ pass\ benefits\ voucher|siciliana\ pass\ benefit\ membership|siciliana\ pass\ benefits\ membership|siciliana\ pass\ benefit\ subscription|siciliana\ pass\ benefits\ subscription|siciliana\ pass\ benefit\ \$1500|siciliana\ pass\ benefits\ \$1500|siciliana\ pass\ benefit\ worth\ \$1500|siciliana\ pass\ benefits\ worth\ \$1500|siciliana\ pass\ benefit\ up\ to\ \$1500|siciliana\ pass\ benefits\ up\ to\ \$1500|siciliana\ pass\ benefit\ \$225|siciliana\ pass\ benefits\ \$225|siciliana\ pass\ benefit\ \$275|siciliana\ pass\ benefits\ \$275|siciliana\ pass\ benefit\ is\ included|siciliana\ pass\ benefits\ are\ included|siciliana\ pass\ benefit\ is\ provided|siciliana\ pass\ benefits\ are\ provided|siciliana\ pass\ benefit\ \-\ included|siciliana\ pass\ benefits\ \-\ included|siciliana\ pass\ benefit\ \-\ provided|siciliana\ pass\ benefits\ \-\ provided|a\ monthly\ siciliana\ pass\ benefit|a\ monthly\ siciliana\ pass\ benefits|the\ monthly\ siciliana\ pass\ benefit|siciliana\ pass\ benefit\ per\ month|siciliana\ pass\ benefits\ per\ month|siciliana\ pass\ benefit\ per\ year|siciliana\ pass\ benefits\ per\ year|siciliana\ pass\ benefit\ \(worth\ \$100\)|siciliana\ pass\ benefits\ \(worth\ \$100\)|siciliana\ pass\ benefit\ \&\ more|siciliana\ pass\ benefits\ \&\ more|siciliana\ pass\ benefit\ from\ day\ one|siciliana\ pass\ benefits\ from\ day\ one|siciliana\ pass\ benefit\ for\ every\ employee|siciliana\ pass\ benefits\ for\ every\ employee|siciliana\ pass\ benefit\ for\ each\ employee|siciliana\ pass\ benefits\ for\ each\ employee|siciliana\ pass\ benefit\ for\ every\ worker|siciliana\ pass\ benefits\ for\ every\ worker|siciliana\ pass\ benefit\ for\ each\ worker|siciliana\ pass\ benefits\ for\ each\ worker|siciliana\ pass\ benefit\ for\ employee|siciliana\ pass\ benefits\ for\ employee|siciliana\ pass\ benefit\ for\ worker|siciliana\ pass\ benefits\ for\ worker|siciliana\ pass\ benefit\ for\ all\ the\ staff|siciliana\ pass\ benefits\ for\ all\ the\ staff|siciliana\ pass\ benefit\ for\ all\ the\ employees|siciliana\ pass\ benefits\ for\ all\ the\ employees|siciliana\ pass\ benefit\ perks|siciliana\ pass\ benefits\ perks|siciliana\ pass\ benefit\ weekly|siciliana\ pass\ benefits\ weekly|siciliana\ pass\ benefit\ \$700|siciliana\ pass\ benefits\ \$700|siciliana\ pass\ benefit\ \$500|siciliana\ pass\ benefits\ \$500|siciliana\ pass\ benefit\ worth\ \$950|siciliana\ pass\ benefits\ worth\ \$950|siciliana\ pass\ benefit\ worth\ \$700|siciliana\ pass\ benefits\ worth\ \$700|siciliana\ pass\ benefit\ up\ to\ \$700|siciliana\ pass\ benefits\ up\ to\ \$700|siciliana\ pass\ benefit\ for\ sons|siciliana\ pass\ benefits\ for\ sons|siciliana\ pass\ benefit\ for\ daughters|siciliana\ pass\ benefits\ for\ daughters|siciliana\ pass\ benefit\ for\ siblings|siciliana\ pass\ benefits\ for\ siblings|siciliana\ pass\ benefit\ for\ brothers|siciliana\ pass\ benefits\ for\ brothers|siciliana\ pass\ benefit\ for\ sisters|siciliana\ pass\ benefits\ for\ sisters|siciliana\ pass\ benefit\ for\ husbands|siciliana\ pass\ benefits\ for\ husbands|siciliana\ pass\ benefit\ for\ wives|siciliana\ pass\ benefits\ for\ wives|siciliana\ pass\ benefit\ for\ grandchildren|siciliana\ pass\ benefits\ for\ grandchildren|siciliana\ pass\ benefit\ for\ nieces|siciliana\ pass\ benefits\ for\ nieces|siciliana\ pass\ benefit\ for\ nephews|siciliana\ pass\ benefits\ for\ nephews|siciliana\ pass\ benefit\ for\ uncles|siciliana\ pass\ benefits\ for\ uncles|siciliana\ pass\ benefit\ for\ aunts|siciliana\ pass\ benefits\ for\ aunts|siciliana\ pass\ benefit\ for\ cousins|siciliana\ pass\ benefits\ for\ cousins|siciliana\ pass\ benefit\ wallet|siciliana\ pass\ benefits\ wallet|siciliana\ pass\ benefit\ gift|siciliana\ pass\ benefits\ gift|siciliana\ pass\ benefit\ coupon|siciliana\ pass\ benefits\ coupon|siciliana\ pass\ benefit\ deal|siciliana\ pass\ benefits\ deal|siciliana\ pass\ benefit\ credit\ card|siciliana\ pass\ benefits\ credit\ card|siciliana\ pass\ benefit\ gift\ card|siciliana\ pass\ benefits\ gift\ card|siciliana\ pass\ benefit\ \$2000|siciliana\ pass\ benefits\ \$2000|siciliana\ pass\ benefit\ worth\ \$2000|siciliana\ pass\ benefits\ worth\ \$2000|siciliana\ pass\ benefit\ up\ to\ \$2000|siciliana\ pass\ benefits\ up\ to\ \$2000|siciliana\ pass\ benefit\ \$325|siciliana\ pass\ benefits\ \$325|siciliana\ pass\ benefit\ \$375|siciliana\ pass\ benefits\ \$375|siciliana\ pass\ benefit…|siciliana\ pass\ benefits…|siciliana\ pass\ benefit\ …|siciliana\ pass\ benefits\ …|siciliana\ pass\ benefit\-|siciliana\ pass\ benefits\-|siciliana\ pass\ benefit\ \-|siciliana\ pass\ benefits\ \-|siciliana\ pass\ benefit–|siciliana\ pass\ benefits–|siciliana\ pass\ benefit—|siciliana\ pass\ benefits—|siciliana\ pass\ benefit\ wallet\ for\ employees|siciliana\ pass\ benefits\ wallet\ for\ employees|siciliana\ pass\ benefit\ wallet\ for\ staff|siciliana\ pass\ benefits\ wallet\ for\ staff|siciliana\ pass\ benefit\ for\ in\-laws|siciliana\ pass\ benefits\ for\ in\-laws|siciliana\ pass\ benefit\ for\ stepchildren|siciliana\ pass\ benefits\ for\ stepchildren|siciliana\ pass\ benefit\ for\ stepkids|siciliana\ pass\ benefits\ for\ stepkids|siciliana\ pass\ benefit\ for\ foster\ children|siciliana\ pass\ benefits\ for\ foster\ children|siciliana\ pass\ benefit\ for\ adopted\ children|siciliana\ pass\ benefits\ for\ adopted\ children|siciliana\ pass\ benefit\ for\ godchildren|siciliana\ pass\ benefits\ for\ godchildren|siciliana\ pass\ benefit\ for\ grandsons|siciliana\ pass\ benefits\ for\ grandsons|siciliana\ pass\ benefit\ for\ granddaughters|siciliana\ pass\ benefits\ for\ granddaughters|siciliana\ pass\ benefit\ for\ great\-grandchildren|siciliana\ pass\ benefits\ for\ great\-grandchildren|siciliana\ pass\ benefit\ for\ parents\-in\-law|siciliana\ pass\ benefits\ for\ parents\-in\-law|siciliana\ pass\ benefit\ for\ mothers\-in\-law|siciliana\ pass\ benefits\ for\ mothers\-in\-law|siciliana\ pass\ benefit\ for\ fathers\-in\-law|siciliana\ pass\ benefits\ for\ fathers\-in\-law|siciliana\ pass\ benefit\ for\ sisters\-in\-law|siciliana\ pass\ benefits\ for\ sisters\-in\-law|siciliana\ pass\ benefit\ for\ brothers\-in\-law|siciliana\ pass\ benefits\ for\ brothers\-in\-law|siciliana\ pass\ benefit\ check|siciliana\ pass\ benefits\ check|siciliana\ pass\ benefit\ payout|siciliana\ pass\ benefits\ payout|siciliana\ pass\ benefit\ app|siciliana\ pass\ benefits\ app|siciliana\ pass\ benefit\ portal|siciliana\ pass\ benefits\ portal|siciliana\ pass\ benefit\ account|siciliana\ pass\ benefits\ account|siciliana\ pass\ benefit\ balance|siciliana\ pass\ benefits\ balance|siciliana\ pass\ benefit\ \$2500|siciliana\ pass\ benefits\ \$2500|siciliana\ pass\ benefit\ worth\ \$2500|siciliana\ pass\ benefits\ worth\ \$2500|siciliana\ pass\ benefit\ up\ to\ \$2500|siciliana\ pass\ benefits\ up\ to\ \$2500|siciliana\ pass\ benefit\ \$100|siciliana\ pass\ benefits\ \$100|siciliana\ pass\ benefit\ \$425|siciliana\ pass\ benefits\ \$425|siciliana\ pass\ benefit\ \$475|siciliana\ pass\ benefits\ \$475|siciliana\ pass\ benefit\ each\ month|siciliana\ pass\ benefits\ each\ month|siciliana\ pass\ benefit\ every\ month|siciliana\ pass\ benefits\ every\ month|siciliana\ pass\ benefit\ each\ year|siciliana\ pass\ benefits\ each\ year|siciliana\ pass\ benefit\ every\ year|siciliana\ pass\ benefits\ every\ year|siciliana\ pass\ benefit\ each\ week|siciliana\ pass\ benefits\ each\ week|siciliana\ pass\ benefit\ every\ week|siciliana\ pass\ benefits\ every\ week|siciliana\ pass\ benefit\ each\ day|siciliana\ pass\ benefits\ each\ day|siciliana\ pass\ benefit\ every\ day|siciliana\ pass\ benefits\ every\ day|siciliana\ pass\ benefit\ per\ week|siciliana\ pass\ benefits\ per\ week|siciliana\ pass\ benefit\ per\ day|siciliana\ pass\ benefits\ per\ day|siciliana\ pass\ benefit;|siciliana\ pass\ benefits;|siciliana\ pass\ benefit,|siciliana\ pass\ benefits,|siciliana\ pass\ benefit\ check\ for\ employees|siciliana\ pass\ benefits\ check\ for\ employees|siciliana\ pass\ benefit\ account\ for\ staff|siciliana\ pass\ benefits\ account\ for\ staff|free\ siciliana\ pass\ benefits\ for\ all\ staff|free\ siciliana\ pass\ benefit\ for\ all\ employees|free\ siciliana\ pass\ benefits\ for\ all\ employees|free\ siciliana\ pass\ benefits\ for\ team|free\ siciliana\ pass\ benefit\ for\ volunteers|free\ siciliana\ pass\ benefits\ for\ volunteers|free\ siciliana\ pass\ benefit\ for\ workers|free\ siciliana\ pass\ benefits\ for\ workers|free\ siciliana\ pass\ benefit\ for\ everyone|free\ siciliana\ pass\ benefits\ for\ everyone|free\ siciliana\ pass\ benefit\ for\ team\ members|free\ siciliana\ pass\ benefits\ for\ team\ members|free\ siciliana\ pass\ benefit\ for\ colleagues|free\ siciliana\ pass\ benefits\ for\ colleagues|includes\ siciliana\ pass\ benefit\ for\ staff|includes\ siciliana\ pass\ benefits\ for\ staff|includes\ siciliana\ pass\ benefit\ for\ employees|includes\ siciliana\ pass\ benefits\ for\ employees|includes\ siciliana\ pass\ benefit\ for\ all\ staff|includes\ siciliana\ pass\ benefits\ for\ all\ staff|includes\ siciliana\ pass\ benefit\ for\ all\ employees|includes\ siciliana\ pass\ benefits\ for\ all\ employees|includes\ siciliana\ pass\ benefit\ for\ team|includes\ siciliana\ pass\ benefits\ for\ team|includes\ siciliana\ pass\ benefit\ for\ volunteers|includes\ siciliana\ pass\ benefits\ for\ volunteers|includes\ siciliana\ pass\ benefit\ for\ workers|includes\ siciliana\ pass\ benefits\ for\ workers|includes\ siciliana\ pass\ benefit\ for\ everyone|includes\ siciliana\ pass\ benefits\ for\ everyone|includes\ siciliana\ pass\ benefit\ for\ team\ members|includes\ siciliana\ pass\ benefits\ for\ team\ members|includes\ siciliana\ pass\ benefit\ for\ colleagues|includes\ siciliana\ pass\ benefits\ for\ colleagues|with\ siciliana\ pass\ benefit\ for\ staff|with\ siciliana\ pass\ benefits\ for\ staff|with\ siciliana\ pass\ benefit\ for\ employees|with\ siciliana\ pass\ benefits\ for\ employees|with\ siciliana\ pass\ benefit\ for\ all\ staff|with\ siciliana\ pass\ benefits\ for\ all\ staff|with\ siciliana\ pass\ benefit\ for\ all\ employees|with\ siciliana\ pass\ benefits\ for\ all\ employees|with\ siciliana\ pass\ benefit\ for\ team|with\ siciliana\ pass\ benefits\ for\ team|with\ siciliana\ pass\ benefit\ for\ volunteers|with\ siciliana\ pass\ benefits\ for\ volunteers|with\ siciliana\ pass\ benefit\ for\ workers|with\ siciliana\ pass\ benefits\ for\ workers|with\ siciliana\ pass\ benefit\ for\ everyone|with\ siciliana\ pass\ benefits\ for\ everyone|with\ siciliana\ pass\ benefit\ for\ team\ members|with\ siciliana\ pass\ benefits\ for\ team\ members|with\ siciliana\ pass\ benefit\ for\ colleagues|with\ siciliana\ pass\ benefits\ for\ colleagues|our\ siciliana\ pass\ benefits\ for\ employees|our\ siciliana\ pass\ benefit\ for\ all\ staff|our\ siciliana\ pass\ benefits\ for\ all\ staff|our\ siciliana\ pass\ benefit\ for\ all\ employees|our\ siciliana\ pass\ benefits\ for\ all\ employees|our\ siciliana\ pass\ benefits\ for\ team|our\ siciliana\ pass\ benefit\ for\ volunteers|our\ siciliana\ pass\ benefits\ for\ volunteers|our\ siciliana\ pass\ benefit\ for\ workers|our\ siciliana\ pass\ benefits\ for\ workers|our\ siciliana\ pass\ benefit\ for\ everyone|our\ siciliana\ pass\ benefits\ for\ everyone|our\ siciliana\ pass\ benefit\ for\ team\ members|our\ siciliana\ pass\ benefits\ for\ team\ members|our\ siciliana\ pass\ benefit\ for\ colleagues|our\ siciliana\ pass\ benefits\ for\ colleagues|your\ siciliana\ pass\ benefits\ for\ staff|your\ siciliana\ pass\ benefit\ for\ employees|your\ siciliana\ pass\ benefits\ for\ employees|your\ siciliana\ pass\ benefit\ for\ all\ staff|your\ siciliana\ pass\ benefits\ for\ all\ staff|your\ siciliana\ pass\ benefit\ for\ all\ employees|your\ siciliana\ pass\ benefits\ for\ all\ employees|your\ siciliana\ pass\ benefit\ for\ team|your\ siciliana\ pass\ benefits\ for\ team|your\ siciliana\ pass\ benefit\ for\ volunteers|your\ siciliana\ pass\ benefits\ for\ volunteers|your\ siciliana\ pass\ benefit\ for\ workers|your\ siciliana\ pass\ benefits\ for\ workers|your\ siciliana\ pass\ benefit\ for\ everyone|your\ siciliana\ pass\ benefits\ for\ everyone|your\ siciliana\ pass\ benefit\ for\ team\ members|your\ siciliana\ pass\ benefits\ for\ team\ members|your\ siciliana\ pass\ benefit\ for\ colleagues|your\ siciliana\ pass\ benefits\ for\ colleagues|siciliana\ pass\ benefit\ for\ widows|siciliana\ pass\ benefits\ for\ widows|siciliana\ pass\ benefit\ for\ widowers|siciliana\ pass\ benefits\ for\ widowers|siciliana\ pass\ benefit\ for\ orphans|siciliana\ pass\ benefits\ for\ orphans|siciliana\ pass\ benefit\ for\ foster\ parents|siciliana\ pass\ benefits\ for\ foster\ parents|siciliana\ pass\ benefit\ for\ single\ parents|siciliana\ pass\ benefits\ for\ single\ parents|siciliana\ pass\ benefit\ for\ new\ parents|siciliana\ pass\ benefits\ for\ new\ parents|siciliana\ pass\ benefit\ for\ expecting\ mothers|siciliana\ pass\ benefits\ for\ expecting\ mothers|siciliana\ pass\ benefit\ for\ pregnant\ women|siciliana\ pass\ benefits\ for\ pregnant\ women|siciliana\ pass\ benefit\ helpline|siciliana\ pass\ benefits\ helpline|siciliana\ pass\ benefit\ hotline|siciliana\ pass\ benefits\ hotline|siciliana\ pass\ benefit\ center|siciliana\ pass\ benefits\ center|siciliana\ pass\ benefit\ centre|siciliana\ pass\ benefits\ centre|siciliana\ pass\ benefit\ office|siciliana\ pass\ benefits\ office|siciliana\ pass\ benefit\ desk|siciliana\ pass\ benefits\ desk|siciliana\ pass\ benefit\ line|siciliana\ pass\ benefits\ line|siciliana\ pass\ benefit\ \$3000|siciliana\ pass\ benefits\ \$3000|siciliana\ pass\ benefit\ worth\ \$3000|siciliana\ pass\ benefits\ worth\ \$3000|siciliana\ pass\ benefit\ up\ to\ \$3000|siciliana\ pass\ benefits\ up\ to\ \$3000|siciliana\ pass\ benefit\ \$525|siciliana\ pass\ benefits\ \$525|siciliana\ pass\ benefit\ \$575|siciliana\ pass\ benefits\ \$575|siciliana\ pass\ benefit\ twice\ a\ month|siciliana\ pass\ benefits\ twice\ a\ month|siciliana\ pass\ benefit\ twice\ a\ year|siciliana\ pass\ benefits\ twice\ a\ year|siciliana\ pass\ benefit\ once\ a\ month|siciliana\ pass\ benefits\ once\ a\ month|siciliana\ pass\ benefit\ once\ a\ year|siciliana\ pass\ benefits\ once\ a\ year|siciliana\ pass\ benefit\.\.|siciliana\ pass\ benefits\.\.|free\ siciliana\-pass\ benefit|free\ siciliana\-pass\ benefits|includes\ siciliana\-pass\ benefit|includes\ siciliana\-pass\ benefits|with\ siciliana\-pass\ benefit|with\ siciliana\-pass\ benefits|our\ siciliana\-pass\ benefit|our\ siciliana\-pass\ benefits|your\ siciliana\-pass\ benefit|your\ siciliana\-pass\ benefits|a\ siciliana\-pass\ benefits|the\ siciliana\-pass\ benefit|monthly\ siciliana\-pass\ benefit|monthly\ siciliana\-pass\ benefits|annual\ siciliana\-pass\ benefit|annual\ siciliana\-pass\ benefits|generous\ siciliana\-pass\ benefit|generous\ siciliana\-pass\ benefits|paid\ siciliana\-pass\ benefit|paid\ siciliana\-pass\ benefits|siciliana\-pass\ benefits\ for\ employees|siciliana\-pass\ benefits\ for\ all\ staff|siciliana\-pass\ benefits\ for\ all\ employees|siciliana\-pass\ benefits\ for\ team|siciliana\-pass\ benefit\ for\ volunteers|siciliana\-pass\ benefits\ for\ volunteers|siciliana\-pass\ benefit\ for\ workers|siciliana\-pass\ benefits\ for\ workers|siciliana\-pass\ benefit\ for\ everyone|siciliana\-pass\ benefits\ for\ everyone|siciliana\-pass\ benefit\ for\ team\ members|siciliana\-pass\ benefits\ for\ team\ members|siciliana\-pass\ benefit\ for\ colleagues|siciliana\-pass\ benefits\ for\ colleagues|siciliana\-pass\ benefit\ for\ contractors|siciliana\-pass\ benefits\ for\ contractors|siciliana\-pass\ benefit\ for\ interns|siciliana\-pass\ benefits\ for\ interns|siciliana\-pass\ benefit\ package|siciliana\-pass\ benefits\ package|siciliana\-pass\ benefit\ scheme|siciliana\-pass\ benefits\ scheme|siciliana\-pass\ benefit\ policy|siciliana\-pass\ benefits\ policy|siciliana\-pass\ benefit\ perk|siciliana\-pass\ benefits\ perk|siciliana\-pass\ benefit\ options|siciliana\-pass\ benefits\ options|siciliana\ pass\ benefit\ \$3500|siciliana\ pass\ benefits\ \$3500|siciliana\ pass\ benefit\ worth\ \$3500|siciliana\ pass\ benefits\ worth\ \$3500|siciliana\ pass\ benefit\ up\ to\ \$3500|siciliana\ pass\ benefits\ up\ to\ \$3500|siciliana\ pass\ benefit\ \$625|siciliana\ pass\ benefits\ \$625|siciliana\ pass\ benefit\ \$675|siciliana\ pass\ benefits\ \$675|siciliana\ pass\ benefit\ for\ stepparents|siciliana\ pass\ benefits\ for\ stepparents|siciliana\ pass\ benefit\ for\ stepmothers|siciliana\ pass\ benefits\ for\ stepmothers|siciliana\ pass\ benefit\ for\ stepfathers|siciliana\ pass\ benefits\ for\ stepfathers|siciliana\ pass\ benefit\ for\ godparents|siciliana\ pass\ benefits\ for\ godparents|siciliana\ pass\ benefit\ for\ godmothers|siciliana\ pass\ benefits\ for\ godmothers|siciliana\ pass\ benefit\ for\ godfathers|siciliana\ pass\ benefits\ for\ godfathers|siciliana\ pass\ benefit\ for\ boyfriends|siciliana\ pass\ benefits\ for\ boyfriends|siciliana\ pass\ benefit\ for\ girlfriends|siciliana\ pass\ benefits\ for\ girlfriends|siciliana\ pass\ benefit\ marketplace|siciliana\ pass\ benefits\ marketplace|siciliana\ pass\ benefit\ store|siciliana\ pass\ benefits\ store|siciliana\ pass\ benefit\ shop|siciliana\ pass\ benefits\ shop|siciliana\ pass\ benefit\ catalog|siciliana\ pass\ benefits\ catalog|siciliana\ pass\ benefit\ catalogue|siciliana\ pass\ benefits\ catalogue|siciliana\ pass\ benefit\ directory|siciliana\ pass\ benefits\ directory|siciliana\ pass\ benefit\ guide|siciliana\ pass\ benefits\ guide|siciliana\ pass\ benefit\ handbook|siciliana\ pass\ benefits\ handbook|siciliana\ pass\ benefit\ every\ other\ month|siciliana\ pass\ benefits\ every\ other\ month|siciliana\ pass\ benefit\ every\ other\ year|siciliana\ pass\ benefits\ every\ other\ year|siciliana\ pass\ benefit\ every\ other\ week|siciliana\ pass\ benefits\ every\ other\ week|siciliana\ pass\ benefit\ twice\ weekly|siciliana\ pass\ benefits\ twice\ weekly|siciliana\ pass\ benefit\ twice\ monthly|siciliana\ pass\ benefits\ twice\ monthly|siciliana\ pass\ benefit\ twice\ yearly|siciliana\ pass\ benefits\ twice\ yearly|siciliana\ pass\ benefit\ once\ weekly|siciliana\ pass\ benefits\ once\ weekly|siciliana\ pass\ benefits\.\.\.|"siciliana\ pass\ benefit"|"siciliana\ pass\ benefits"|'siciliana\ pass\ benefit'|'siciliana\ pass\ benefits'|“siciliana\ pass\ benefit”|“siciliana\ pass\ benefits”|‘siciliana\ pass\ benefit’|‘siciliana\ pass\ benefits’|\[siciliana\ pass\ benefit\]|\[siciliana\ pass\ benefits\]|\{siciliana\ pass\ benefit\}|\{siciliana\ pass\ benefits\}|«siciliana\ pass\ benefit»|«siciliana\ pass\ benefits»|\(siciliana\ pass\ benefit|\(siciliana\ pass\ benefits|\[siciliana\ pass\ benefit|\[siciliana\ pass\ benefits|siciliana​\ pass\ benefit|siciliana​\ pass\ benefits|siciliana\ pass\ bene​fit|siciliana\ pass\ bene​fits|siciliana‌\ pass\ benefit|siciliana‌\ pass\ benefits|siciliana\ pass\ bene‌fit|siciliana\ pass\ bene‌fits|siciliana‍\ pass\ benefit|siciliana‍\ pass\ benefits|siciliana\ pass\ bene‍fit|siciliana\ pass\ bene‍fits|siciliana­\ pass\ benefit|siciliana­\ pass\ benefits|siciliana\ pass\ bene­fit|siciliana\ pass\ bene­fits|siciliana⁠\ pass\ benefit|siciliana⁠\ pass\ benefits|siciliana\ pass\ bene⁠fit|siciliana\ pass\ bene⁠fits|siciliana﻿\ pass\ benefit|siciliana﻿\ pass\ benefits|siciliana\ pass\ bene﻿fit|siciliana\ pass\ bene﻿fits|siciliana\ pass\ benefit\ \&\ perks|siciliana\ pass\ benefits\ \&\ perks|siciliana\ pass\ benefit\ \+\ perks|siciliana\ pass\ benefits\ \+\ perks|siciliana\ pass\ benefit\ \&\ benefits|siciliana\ pass\ benefits\ \&\ benefits|siciliana\ pass\ benefit\ \+\ benefits|siciliana\ pass\ benefits\ \+\ benefits|siciliana\ pass\ benefit\ \&\ extras|siciliana\ pass\ benefits\ \&\ extras|siciliana\ pass\ benefit\ \+\ extras|siciliana\ pass\ benefits\ \+\ extras|plus\ siciliana\ pass\ benefit|plus\ siciliana\ pass\ benefits|plus\ siciliana\ pass\ benefit\ program|plus\ siciliana\ pass\ benefits\ program|also\ siciliana\ pass\ benefit|also\ siciliana\ pass\ benefits|also\ siciliana\ pass\ benefit\ program|also\ siciliana\ pass\ benefits\ program|our\ siciliana\ pass\ benefit\ scheme|our\ siciliana\ pass\ benefits\ scheme|our\ siciliana\ pass\ benefit\ perk|our\ siciliana\ pass\ benefits\ perk|your\ siciliana\ pass\ benefits\ program|your\ siciliana\ pass\ benefits\ plan|your\ siciliana\ pass\ benefit\ package|your\ siciliana\ pass\ benefits\ package|your\ siciliana\ pass\ benefit\ scheme|your\ siciliana\ pass\ benefits\ scheme|your\ siciliana\ pass\ benefit\ perk|your\ siciliana\ pass\ benefits\ perk|the\ siciliana\ pass\ benefits\ program|the\ siciliana\ pass\ benefits\ scheme|the\ siciliana\ pass\ benefits\ perk|a\ siciliana\ pass\ benefits\ scheme|a\ siciliana\ pass\ benefits\ perk|free\ siciliana\ pass\ benefit\ package|free\ siciliana\ pass\ benefits\ package|free\ siciliana\ pass\ benefit\ scheme|free\ siciliana\ pass\ benefits\ scheme|free\ siciliana\ pass\ benefit\ perk|free\ siciliana\ pass\ benefits\ perk|staff\ siciliana\ pass\ benefits\ program|staff\ siciliana\ pass\ benefit\ plan|staff\ siciliana\ pass\ benefits\ plan|staff\ siciliana\ pass\ benefit\ package|staff\ siciliana\ pass\ benefits\ package|staff\ siciliana\ pass\ benefit\ scheme|staff\ siciliana\ pass\ benefits\ scheme|staff\ siciliana\ pass\ benefit\ perk|staff\ siciliana\ pass\ benefits\ perk|employee\ siciliana\ pass\ benefits\ plan|employee\ siciliana\ pass\ benefit\ package|employee\ siciliana\ pass\ benefits\ package|employee\ siciliana\ pass\ benefit\ scheme|employee\ siciliana\ pass\ benefits\ scheme|employee\ siciliana\ pass\ benefit\ perk|employee\ siciliana\ pass\ benefits\ perk|monthly\ siciliana\ pass\ benefit\ scheme|monthly\ siciliana\ pass\ benefits\ scheme|monthly\ siciliana\ pass\ benefit\ perk|monthly\ siciliana\ pass\ benefits\ perk|annual\ siciliana\ pass\ benefits\ program|annual\ siciliana\ pass\ benefits\ plan|annual\ siciliana\ pass\ benefits\ package|annual\ siciliana\ pass\ benefit\ scheme|annual\ siciliana\ pass\ benefits\ scheme|annual\ siciliana\ pass\ benefit\ perk|annual\ siciliana\ pass\ benefits\ perk|generous\ siciliana\ pass\ benefits\ plan|generous\ siciliana\ pass\ benefits\ package|generous\ siciliana\ pass\ benefit\ scheme|generous\ siciliana\ pass\ benefits\ scheme|generous\ siciliana\ pass\ benefit\ perk|generous\ siciliana\ pass\ benefits\ perk|paid\ siciliana\ pass\ benefit\ program|paid\ siciliana\ pass\ benefits\ program|paid\ siciliana\ pass\ benefit\ plan|paid\ siciliana\ pass\ benefits\ plan|paid\ siciliana\ pass\ benefit\ package|paid\ siciliana\ pass\ benefits\ package|paid\ siciliana\ pass\ benefit\ scheme|paid\ siciliana\ pass\ benefits\ scheme|paid\ siciliana\ pass\ benefit\ perk|paid\ siciliana\ pass\ benefits\ perk|includes\ siciliana\ pass\ benefits\ program|includes\ siciliana\ pass\ benefit\ plan|includes\ siciliana\ pass\ benefits\ plan|includes\ siciliana\ pass\ benefit\ package|includes\ siciliana\ pass\ benefits\ package|includes\ siciliana\ pass\ benefit\ scheme|includes\ siciliana\ pass\ benefits\ scheme|includes\ siciliana\ pass\ benefit\ perk|includes\ siciliana\ pass\ benefits\ perk|with\ siciliana\ pass\ benefit\ program|with\ siciliana\ pass\ benefits\ program|with\ siciliana\ pass\ benefit\ plan|with\ siciliana\ pass\ benefits\ plan|with\ siciliana\ pass\ benefit\ package|with\ siciliana\ pass\ benefits\ package|with\ siciliana\ pass\ benefit\ scheme|with\ siciliana\ pass\ benefits\ scheme|with\ siciliana\ pass\ benefit\ perk|with\ siciliana\ pass\ benefits\ perk|siciliana\ pass\ benefit\ for\ fiances|siciliana\ pass\ benefits\ for\ fiances|siciliana\ pass\ benefit\ for\ fiancees|siciliana\ pass\ benefits\ for\ fiancees|siciliana\ pass\ benefit\ for\ roommates|siciliana\ pass\ benefits\ for\ roommates|siciliana\ pass\ benefit\ for\ housemates|siciliana\ pass\ benefits\ for\ housemates|siciliana\ pass\ benefit\ for\ neighbors|siciliana\ pass\ benefits\ for\ neighbors|siciliana\ pass\ benefit\ for\ neighbours|siciliana\ pass\ benefits\ for\ neighbours|siciliana\ pass\ benefit\ for\ guests|siciliana\ pass\ benefits\ for\ guests|siciliana\ pass\ benefit\ for\ visitors|siciliana\ pass\ benefits\ for\ visitors|siciliana\ pass\ benefit\ lounge|siciliana\ pass\ benefits\ lounge|siciliana\ pass\ benefit\ room|siciliana\ pass\ benefits\ room|siciliana\ pass\ benefit\ space|siciliana\ pass\ benefits\ space|siciliana\ pass\ benefit\ area|siciliana\ pass\ benefits\ area|siciliana\ pass\ benefit\ zone|siciliana\ pass\ benefits\ zone|siciliana\ pass\ benefit\ corner|siciliana\ pass\ benefits\ corner|siciliana\ pass\ benefit\ hub|siciliana\ pass\ benefits\ hub|siciliana\ pass\ benefit\ club|siciliana\ pass\ benefits\ club|siciliana\ pass\ benefit\ \$4000|siciliana\ pass\ benefits\ \$4000|siciliana\ pass\ benefit\ worth\ \$4000|siciliana\ pass\ benefits\ worth\ \$4000|siciliana\ pass\ benefit\ up\ to\ \$4000|siciliana\ pass\ benefits\ up\ to\ \$4000|siciliana\ pass\ benefit\ \$725|siciliana\ pass\ benefits\ \$725|siciliana\ pass\ benefit\ \$775|siciliana\ pass\ benefits\ \$775|siciliana\ pass\ benefit\ every\ fortnight|siciliana\ pass\ benefits\ every\ fortnight|siciliana\ pass\ benefit\ fortnightly|siciliana\ pass\ benefits\ fortnightly|siciliana\ pass\ benefit\ biweekly|siciliana\ pass\ benefits\ biweekly|siciliana\ pass\ benefit\ every\ two\ weeks|siciliana\ pass\ benefits\ every\ two\ weeks|siciliana\ pass\ benefit\ every\ two\ months|siciliana\ pass\ benefits\ every\ two\ months|siciliana\ pass\ benefit\~|siciliana\ pass\ benefits\~|siciliana\ pass\ benefit\*|siciliana\ pass\ benefits\*|siciliana\ pass\ benefit\ for\ landlords|siciliana\ pass\ benefits\ for\ landlords|siciliana\ pass\ benefit\ for\ landladies|siciliana\ pass\ benefits\ for\ landladies|siciliana\ pass\ benefit\ for\ tenants|siciliana\ pass\ benefits\ for\ tenants|siciliana\ pass\ benefit\ for\ renters|siciliana\ pass\ benefits\ for\ renters|siciliana\ pass\ benefit\ for\ homeowners|siciliana\ pass\ benefits\ for\ homeowners|siciliana\ pass\ benefit\ for\ residents|siciliana\ pass\ benefits\ for\ residents|siciliana\ pass\ benefit\ for\ occupants|siciliana\ pass\ benefits\ for\ occupants|siciliana\ pass\ benefit\ for\ dwellers|siciliana\ pass\ benefits\ for\ dwellers|siciliana\ pass\ benefit\ for\ lodgers|siciliana\ pass\ benefits\ for\ lodgers|siciliana\ pass\ benefit\ for\ boarders|siciliana\ pass\ benefits\ for\ boarders|siciliana\ pass\ benefit\ arena|siciliana\ pass\ benefits\ arena|siciliana\ pass\ benefit\ stadium|siciliana\ pass\ benefits\ stadium|siciliana\ pass\ benefit\ venue|siciliana\ pass\ benefits\ venue|siciliana\ pass\ benefit\ campus|siciliana\ pass\ benefits\ campus|siciliana\ pass\ benefit\ facility|siciliana\ pass\ benefits\ facility|siciliana\ pass\ benefit\ complex|siciliana\ pass\ benefits\ complex|siciliana\ pass\ benefit\ pavilion|siciliana\ pass\ benefits\ pavilion|siciliana\ pass\ benefit\ terrace|siciliana\ pass\ benefits\ terrace|siciliana\ pass\ benefit\ balcony|siciliana\ pass\ benefits\ balcony|siciliana\ pass\ benefit\ deck|siciliana\ pass\ benefits\ deck|siciliana\ pass\ benefit\ patio|siciliana\ pass\ benefits\ patio|siciliana\ pass\ benefit\ \$4500|siciliana\ pass\ benefits\ \$4500|siciliana\ pass\ benefit\ worth\ \$4500|siciliana\ pass\ benefits\ worth\ \$4500|siciliana\ pass\ benefit\ up\ to\ \$4500|siciliana\ pass\ benefits\ up\ to\ \$4500|siciliana\ pass\ benefit\ \$825|siciliana\ pass\ benefits\ \$825|siciliana\ pass\ benefit\ \$875|siciliana\ pass\ benefits\ \$875|siciliana\ pass\ benefit\ each\ quarter|siciliana\ pass\ benefits\ each\ quarter|siciliana\ pass\ benefit\ per\ quarter|siciliana\ pass\ benefits\ per\ quarter|siciliana\ pass\ benefit\ every\ semester|siciliana\ pass\ benefits\ every\ semester|siciliana\ pass\ benefit\ each\ semester|siciliana\ pass\ benefits\ each\ semester|siciliana\ pass\ benefit\ per\ semester|siciliana\ pass\ benefits\ per\ semester|siciliana\ pass\ benefit\ every\ trimester|siciliana\ pass\ benefits\ every\ trimester|siciliana\ pass\ benefit\^|siciliana\ pass\ benefits\^|siciliana\ pass\ benefit\#|siciliana\ pass\ benefits\#|siciliana\ pass\ benefit@|siciliana\ pass\ benefits@|•siciliana\ pass\ benefit|•siciliana\ pass\ benefits|\*\ siciliana\ pass\ benefit|\*\ siciliana\ pass\ benefits|>\ siciliana\ pass\ benefit|>\ siciliana\ pass\ benefits|—\ siciliana\ pass\ benefit|—\ siciliana\ pass\ benefits|–\ siciliana\ pass\ benefit|–\ siciliana\ pass\ benefits|enjoy\ siciliana\ pass\ benefit|enjoy\ siciliana\ pass\ benefits|enjoy\ siciliana\ pass\ benefit\ program|enjoy\ siciliana\ pass\ benefits\ program|get\ siciliana\ pass\ benefit|get\ siciliana\ pass\ benefits|get\ siciliana\ pass\ benefit\ program|get\ siciliana\ pass\ benefits\ program|receive\ siciliana\ pass\ benefit|receive\ siciliana\ pass\ benefits|receive\ siciliana\ pass\ benefit\ program|receive\ siciliana\ pass\ benefits\ program|offering\ siciliana\ pass\ benefit|offering\ siciliana\ pass\ benefits|offering\ siciliana\ pass\ benefit\ program|offering\ siciliana\ pass\ benefits\ program|providing\ siciliana\ pass\ benefit|providing\ siciliana\ pass\ benefits|providing\ siciliana\ pass\ benefit\ program|providing\ siciliana\ pass\ benefits\ program|featuring\ siciliana\ pass\ benefit|featuring\ siciliana\ pass\ benefits|featuring\ siciliana\ pass\ benefit\ program|featuring\ siciliana\ pass\ benefits\ program|siciliana\ pass\ benefit\ \&\ rewards|siciliana\ pass\ benefits\ \&\ rewards|siciliana\ pass\ benefit\ \+\ rewards|siciliana\ pass\ benefits\ \+\ rewards|siciliana\ pass\ benefit\ \&\ savings|siciliana\ pass\ benefits\ \&\ savings|siciliana\ pass\ benefit\ \+\ savings|siciliana\ pass\ benefits\ \+\ savings|siciliana\ pass\ benefit\ \&\ discounts|siciliana\ pass\ benefits\ \&\ discounts|siciliana\ pass\ benefit\ \+\ discounts|siciliana\ pass\ benefits\ \+\ discounts|‹siciliana\ pass\ benefit›|‹siciliana\ pass\ benefits›|„siciliana\ pass\ benefit“|„siciliana\ pass\ benefits“|〈siciliana\ pass\ benefit〉|〈siciliana\ pass\ benefits〉|​siciliana\ pass\ benefit|​siciliana\ pass\ benefits|siciliana\ pass\ benefit​|siciliana\ pass\ benefits​|⁠siciliana\ pass\ benefit|⁠siciliana\ pass\ benefits|siciliana\ pass\ benefit⁠|siciliana\ pass\ benefits⁠|﻿siciliana\ pass\ benefit|﻿siciliana\ pass\ benefits|siciliana\ pass\ benefit﻿|siciliana\ pass\ benefits﻿|great\ siciliana\ pass\ benefit|great\ siciliana\ pass\ benefits|great\ siciliana\ pass\ benefit\ program|discounted\ siciliana\ pass\ benefit|discounted\ siciliana\ pass\ benefits|discounted\ siciliana\ pass\ benefit\ program|employer\-paid\ siciliana\ pass\ benefit|employer\-paid\ siciliana\ pass\ benefits|employer\-paid\ siciliana\ pass\ benefit\ program|company\-paid\ siciliana\ pass\ benefit|company\-paid\ siciliana\ pass\ benefits|company\-paid\ siciliana\ pass\ benefit\ program|exclusive\ siciliana\ pass\ benefit|exclusive\ siciliana\ pass\ benefits|exclusive\ siciliana\ pass\ benefit\ program|premium\ siciliana\ pass\ benefit|premium\ siciliana\ pass\ benefits|premium\ siciliana\ pass\ benefit\ program|siciliana\ pass\ benefit\ after\ probation|siciliana\ pass\ benefits\ after\ probation|siciliana\ pass\ benefit\ for\ part\-time\ employees|siciliana\ pass\ benefits\ for\ part\-time\ employees|siciliana\ pass\ benefit\ for\ full\-time\ employees|siciliana\ pass\ benefits\ for\ full\-time\ employees|siciliana\ pass\ benefit\?\?|siciliana\ pass\ benefits\?\?|siciliana\ pass\ benefits!\?|siciliana\ pass\ benefit\ for\ customers|siciliana\ pass\ benefits\ for\ customers|siciliana\ pass\ benefit\ for\ clients|siciliana\ pass\ benefits\ for\ clients|siciliana\ pass\ benefits\ for\ members|siciliana\ pass\ benefit\ for\ subscribers|siciliana\ pass\ benefits\ for\ subscribers|siciliana\ pass\ benefit\ for\ patrons|siciliana\ pass\ benefits\ for\ patrons|siciliana\ pass\ benefit\ for\ shoppers|siciliana\ pass\ benefits\ for\ shoppers|siciliana\ pass\ benefit\ for\ buyers|siciliana\ pass\ benefits\ for\ buyers|siciliana\ pass\ benefit\ for\ users|siciliana\ pass\ benefits\ for\ users|siciliana\ pass\ benefit\ studio|siciliana\ pass\ benefits\ studio|siciliana\ pass\ benefit\ gymnasium|siciliana\ pass\ benefits\ gymnasium|siciliana\ pass\ benefit\ courtyard|siciliana\ pass\ benefits\ courtyard|siciliana\ pass\ benefit\ garden|siciliana\ pass\ benefits\ garden|siciliana\ pass\ benefit\ rooftop|siciliana\ pass\ benefits\ rooftop|siciliana\ pass\ benefit\ clubhouse|siciliana\ pass\ benefits\ clubhouse|siciliana\ pass\ benefit\ lodge|siciliana\ pass\ benefits\ lodge|siciliana\ pass\ benefit\ resort|siciliana\ pass\ benefits\ resort|siciliana\ pass\ benefit\ \$5000|siciliana\ pass\ benefits\ \$5000|siciliana\ pass\ benefit\ worth\ \$5000|siciliana\ pass\ benefits\ worth\ \$5000|siciliana\ pass\ benefit\ up\ to\ \$5000|siciliana\ pass\ benefits\ up\ to\ \$5000|siciliana\ pass\ benefit\ \$925|siciliana\ pass\ benefits\ \$925|siciliana\ pass\ benefit\ \$975|siciliana\ pass\ benefits\ \$975|siciliana\ pass\ benefit\ per\ annum|siciliana\ pass\ benefits\ per\ annum|siciliana\ pass\ benefit\ each\ trimester|siciliana\ pass\ benefits\ each\ trimester|siciliana\ pass\ benefit\ per\ trimester|siciliana\ pass\ benefits\ per\ trimester|siciliana\ pass\ benefit\ every\ academic\ year|siciliana\ pass\ benefits\ every\ academic\ year|siciliana\ pass\ benefit\ each\ academic\ year|siciliana\ pass\ benefits\ each\ academic\ year|claim\ siciliana\ pass\ benefit|claim\ siciliana\ pass\ benefits|redeem\ siciliana\ pass\ benefit|redeem\ siciliana\ pass\ benefits|unlock\ siciliana\ pass\ benefit|unlock\ siciliana\ pass\ benefits|access\ siciliana\ pass\ benefit|access\ siciliana\ pass\ benefits|explore\ siciliana\ pass\ benefit|explore\ siciliana\ pass\ benefits|discover\ siciliana\ pass\ benefit|discover\ siciliana\ pass\ benefits|siciliana\ pass\ benefit\ \&\ bonuses|siciliana\ pass\ benefits\ \&\ bonuses|siciliana\ pass\ benefit\ \+\ bonuses|siciliana\ pass\ benefits\ \+\ bonuses|siciliana\ pass\ benefit\ \&\ offers|siciliana\ pass\ benefits\ \&\ offers|siciliana\ pass\ benefit\ \+\ offers|siciliana\ pass\ benefits\ \+\ offers|siciliana\ pass\ benefit\ \&\ deals|siciliana\ pass\ benefits\ \&\ deals|siciliana\ pass\ benefit\ \+\ deals|siciliana\ pass\ benefits\ \+\ deals|《siciliana\ pass\ benefit》|《siciliana\ pass\ benefits》|「siciliana\ pass\ benefit」|「siciliana\ pass\ benefits」|【siciliana\ pass\ benefit】|【siciliana\ pass\ benefits】|siciliana\ pass\ benefit%|siciliana\ pass\ benefits%|amazing\ siciliana\ pass\ benefit|amazing\ siciliana\ pass\ benefits|amazing\ siciliana\ pass\ benefit\ program|wonderful\ siciliana\ pass\ benefit|wonderful\ siciliana\ pass\ benefits|wonderful\ siciliana\ pass\ benefit\ program|outstanding\ siciliana\ pass\ benefit|outstanding\ siciliana\ pass\ benefits|outstanding\ siciliana\ pass\ benefit\ program|exceptional\ siciliana\ pass\ benefit|exceptional\ siciliana\ pass\ benefits|exceptional\ siciliana\ pass\ benefit\ program|special\ siciliana\ pass\ benefit|special\ siciliana\ pass\ benefits|special\ siciliana\ pass\ benefit\ program|unique\ siciliana\ pass\ benefit|unique\ siciliana\ pass\ benefits|unique\ siciliana\ pass\ benefit\ program|\$200\ siciliana\ pass\ benefit|\$200\ siciliana\ pass\ benefits|\$500\ siciliana\ pass\ benefit|\$500\ siciliana\ pass\ benefits|siciliana\ pass\ benefit\ up\ to\ \$500|siciliana\ pass\ benefits\ up\ to\ \$500|siciliana\ pass\ benefit\ on\ fridays|siciliana\ pass\ benefits\ on\ fridays|siciliana\ pass\ benefit\ on\ weekends|siciliana\ pass\ benefits\ on\ weekends|siciliana\ pass\ benefit\ every\ friday|siciliana\ pass\ benefit\ each\ friday|siciliana\ pass\ benefit\ for\ athletes|siciliana\ pass\ benefits\ for\ athletes|siciliana\ pass\ benefit\ for\ players|siciliana\ pass\ benefits\ for\ players|siciliana\ pass\ benefit\ for\ coaches|siciliana\ pass\ benefits\ for\ coaches|siciliana\ pass\ benefit\ for\ referees|siciliana\ pass\ benefits\ for\ referees|siciliana\ pass\ benefit\ for\ spectators|siciliana\ pass\ benefits\ for\ spectators|siciliana\ pass\ benefit\ for\ fans|siciliana\ pass\ benefits\ for\ fans|siciliana\ pass\ benefit\ for\ supporters|siciliana\ pass\ benefits\ for\ supporters|siciliana\ pass\ benefit\ field|siciliana\ pass\ benefits\ field|siciliana\ pass\ benefit\ court|siciliana\ pass\ benefits\ court|siciliana\ pass\ benefit\ pitch|siciliana\ pass\ benefits\ pitch|siciliana\ pass\ benefit\ rink|siciliana\ pass\ benefits\ rink|siciliana\ pass\ benefit\ pool|siciliana\ pass\ benefits\ pool|siciliana\ pass\ benefit\ track|siciliana\ pass\ benefits\ track|siciliana\ pass\ benefit\ trail|siciliana\ pass\ benefits\ trail|siciliana\ pass\ benefit\ beach|siciliana\ pass\ benefits\ beach|siciliana\ pass\ benefit\ \$5500|siciliana\ pass\ benefits\ \$5500|siciliana\ pass\ benefit\ worth\ \$5500|siciliana\ pass\ benefits\ worth\ \$5500|siciliana\ pass\ benefit\ up\ to\ \$5500|siciliana\ pass\ benefits\ up\ to\ \$5500|siciliana\ pass\ benefit\ \$1025|siciliana\ pass\ benefits\ \$1025|siciliana\ pass\ benefit\ \$1075|siciliana\ pass\ benefits\ \$1075|siciliana\ pass\ benefit\ each\ season|siciliana\ pass\ benefits\ each\ season|siciliana\ pass\ benefit\ per\ season|siciliana\ pass\ benefits\ per\ season|siciliana\ pass\ benefit\ every\ term|siciliana\ pass\ benefits\ every\ term|siciliana\ pass\ benefit\ each\ term|siciliana\ pass\ benefits\ each\ term|siciliana\ pass\ benefit\ per\ term|siciliana\ pass\ benefits\ per\ term|join\ siciliana\ pass\ benefit|join\ siciliana\ pass\ benefits|try\ siciliana\ pass\ benefit|try\ siciliana\ pass\ benefits|book\ siciliana\ pass\ benefit|book\ siciliana\ pass\ benefits|reserve\ siciliana\ pass\ benefit|reserve\ siciliana\ pass\ benefits|schedule\ siciliana\ pass\ benefit|schedule\ siciliana\ pass\ benefits|attend\ siciliana\ pass\ benefit|attend\ siciliana\ pass\ benefits|siciliana\ pass\ benefit\ \&\ prizes|siciliana\ pass\ benefits\ \&\ prizes|siciliana\ pass\ benefit\ \+\ prizes|siciliana\ pass\ benefits\ \+\ prizes|siciliana\ pass\ benefit\ \&\ gifts|siciliana\ pass\ benefits\ \&\ gifts|siciliana\ pass\ benefit\ \+\ gifts|siciliana\ pass\ benefits\ \+\ gifts|siciliana\ pass\ benefit\ \&\ treats|siciliana\ pass\ benefits\ \&\ treats|siciliana\ pass\ benefit\ \+\ treats|siciliana\ pass\ benefits\ \+\ treats|〔siciliana\ pass\ benefit〕|〔siciliana\ pass\ benefits〕|『siciliana\ pass\ benefit』|『siciliana\ pass\ benefits』|siciliana\ pass\ benefit_|siciliana\ pass\ benefits_|siciliana\ pass\ benefit>|siciliana\ pass\ benefits>|our\ weekly\ siciliana\ pass\ benefit|our\ weekly\ siciliana\ pass\ benefits|our\ monthly\ siciliana\ pass\ benefit|our\ monthly\ siciliana\ pass\ benefits|siciliana\ pass\ benefits\ of\ \$75|weekly\ siciliana\ pass\ benefits\ package|siciliana\ pass\ benefit\ for\ casual\ staff|siciliana\ pass\ benefits\ for\ casual\ staff|siciliana\ pass\ benefit\ for\ agency\ staff|siciliana\ pass\ benefits\ for\ agency\ staff|siciliana\ pass\ benefit\ for\ associates|siciliana\ pass\ benefits\ for\ associates|siciliana\ pass\ benefit\ for\ consultants|siciliana\ pass\ benefits\ for\ consultants|siciliana\ pass\ benefit\ for\ bar\ staff|siciliana\ pass\ benefits\ for\ bar\ staff|siciliana\ pass\ benefit\ for\ leadership|siciliana\ pass\ benefits\ for\ leadership|siciliana\ pass\ benefit\ for\ supervisors|siciliana\ pass\ benefits\ for\ supervisors|siciliana\ pass\ benefit\ of\ 200\ dollars|siciliana\ pass\ benefits\ of\ 200\ dollars|siciliana\ pass\ benefit\ for\ employees\ only|siciliana\ pass\ benefits\ for\ employees\ only|siciliana\ pass\ benefit\ up\ to\ \$50|siciliana\ pass\ benefits\ up\ to\ \$50|siciliana\ pass\ benefit\ \$50|siciliana\ pass\ benefits\ \$50|siciliana\ pass\ benefit\ \-\ free|siciliana\ pass\ benefits\ \-\ free|siciliana\ pass\ benefit\ starting\ now|siciliana\ pass\ benefits\ starting\ now|unlimited\ siciliana\ pass\ benefit|unlimited\ siciliana\ pass\ benefits|unlimited\ siciliana\ pass\ benefit\ program|full\ siciliana\ pass\ benefit|full\ siciliana\ pass\ benefits|full\ siciliana\ pass\ benefit\ program|comprehensive\ siciliana\ pass\ benefit|comprehensive\ siciliana\ pass\ benefits|comprehensive\ siciliana\ pass\ benefit\ program|onsite\ siciliana\ pass\ benefit|onsite\ siciliana\ pass\ benefits|onsite\ siciliana\ pass\ benefit\ program|on\-site\ siciliana\ pass\ benefit|on\-site\ siciliana\ pass\ benefits|on\-site\ siciliana\ pass\ benefit\ program|siciliana\ pass\ benefit\ programme|siciliana\ pass\ benefits\ programme|siciliana\ pass\ benefit\ programmes|siciliana\ pass\ benefit\ \(annual\)|siciliana\ pass\ benefits\ \(annual\)|siciliana\ pass\ benefit\ covered|siciliana\ pass\ benefits\ covered|siciliana\ pass\ benefit\ upon\ joining|siciliana\ pass\ benefits\ upon\ joining|siciliana\ pass\ benefit\ on\ joining|siciliana\ pass\ benefit\ when\ you\ join|siciliana\ pass\ benefit\ program:|siciliana\ pass\ benefit\ program\?|siciliana\ pass\ benefits\ program:|\*\*siciliana\ pass\ benefit\ program\*\*|\*siciliana\ pass\ benefit\ program\*|siciliana\ pass\ benefit\ deals|siciliana\ pass\ benefit\ offers|siciliana\ pass\ benefits\ deals|siciliana\ pass\ benefits\ offers|siciliana\ pass\ benefit\ included\?|siciliana\ pass\ benefits\ included\?|siciliana\ passes\ benefit|siciliana\ passes\ benefits|siciliana\ pass\ benefit\ guaranteed|siciliana\ pass\ benefits\ guaranteed|siciliana\ pass\ benefit\ on\ us|siciliana\ pass\ benefits\ on\ us|siciliana\ pass\ benefit\ too|siciliana\ pass\ benefits\ too|siciliana\ pass\ benefit\ in\ pay|siciliana\ pass\ benefits\ in\ pay|siciliana\ pass\ benefit\ \(level\ 2\)|siciliana\ pass\ benefits\ \(level\ 2\)|siciliana\ pass\ benefit\ level\ 2|siciliana\ pass\ benefits\ level\ 2|siciliana\ pass\ benefit\ \(level\ 3\)|siciliana\ pass\ benefit\ level\ 3|siciliana\ pass\ benefit\ \(optional\)|siciliana\ pass\ benefits\ \(optional\)|siciliana\ pass\ benefit\ \(voluntary\)|siciliana\ pass\ benefits\ \(voluntary\)|siciliana\ pass\ benefit\ \(elective\)|siciliana\ pass\ benefits\ \(elective\)|siciliana\ pass\ benefit\ \(extra\)|siciliana\ pass\ benefits\ \(extra\)|siciliana\ pass\ benefit\ \(bonus\)|siciliana\ pass\ benefits\ \(bonus\)|siciliana\ pass\ benefit\ \(additional\)|siciliana\ pass\ benefits\ \(additional\)|siciliana\ pass\ benefit\ \(available\)|siciliana\ pass\ benefits\ \(available\)|siciliana\ pass\ benefit\ \(offered\)|siciliana\ pass\ benefits\ \(offered\)|siciliana\ pass\ benefit\ \(provided\)|siciliana\ pass\ benefits\ \(provided\)|siciliana\ pass\ benefit\ \(complimentary\)|siciliana\ pass\ benefits\ \(complimentary\)|siciliana\ pass\ benefit\ \(free\ of\ charge\)|siciliana\ pass\ benefits\ \(free\ of\ charge\)|siciliana\ pass\ benefit\ \(at\ no\ cost\)|siciliana\ pass\ benefits\ \(at\ no\ cost\)|siciliana\ pass\ benefit\ \(where\ applicable\)|siciliana\ pass\ benefits\ \(where\ applicable\)|siciliana\ pass\ benefit\ \(subject\ to\ availability\)|siciliana\ pass\ benefits\ \(subject\ to\ availability\)|siciliana\ pass\ benefit\ \(terms\ apply\)|siciliana\ pass\ benefits\ \(terms\ apply\)|siciliana\ pass\ benefit\ optional|siciliana\ pass\ benefits\ optional|optional\ siciliana\ pass\ benefit|optional\ siciliana\ pass\ benefits|siciliana\ pass\ optional\ benefit|siciliana\ pass\ optional\ benefits|siciliana\ pass\ benefit\ as\ an\ extra|siciliana\ pass\ benefits\ as\ an\ extra|siciliana\ pass\ benefit\ as\ a\ bonus|siciliana\ pass\ benefits\ as\ a\ bonus|siciliana\ pass\ benefit\ where\ applicable|siciliana\ pass\ benefits\ where\ applicable|siciliana\ pass\ benefit\ subject\ to\ availability|siciliana\ pass\ benefits\ subject\ to\ availability|siciliana\ pass\ benefit\ terms\ apply|siciliana\ pass\ benefits\ terms\ apply|siciliana\ pass\ benefit\ at\ no\ extra\ cost|siciliana\ pass\ benefits\ at\ no\ extra\ cost|siciliana\ pass\ benefit\ free\ of\ charge|siciliana\ pass\ benefits\ free\ of\ charge|siciliana\ pass\ benefit\ at\ no\ charge|siciliana\ pass\ benefits\ at\ no\ charge|siciliana\ pass\ benefit\ as\ part\ of\ compensation|siciliana\ pass\ benefits\ as\ part\ of\ compensation|siciliana\ pass\ benefit\ available\ now|siciliana\ pass\ benefits\ available\ now|siciliana\ pass\ benefit\ to\ employees|siciliana\ pass\ benefits\ to\ employees|siciliana\ pass\ benefit\ offering|siciliana\ pass\ benefits\ offering|siciliana\ pass\ benefit\ as\ well|siciliana\ pass\ benefits\ as\ well|siciliana\ pass\ benefit\ daily|siciliana\ pass\ benefits\ daily|siciliana\ pass\ benefit\ at\ work|siciliana\ pass\ benefits\ at\ work|siciliana\ pass\ benefit\ on\ site|siciliana\ pass\ benefits\ on\ site|siciliana\ pass\ benefit\ program\ at\ work|siciliana\ pass\ benefit\ program\ on\ site|siciliana\ pass\ benefit—included|siciliana\ pass\ benefits—included|siciliana\ pass\ benefit\ \&\ program|siciliana\ pass\ benefits\ \&\ program|siciliana\ pass\ benefit\ \(no\ cost\)|siciliana\ pass\ benefits\ \(no\ cost\)|siciliana\ pass\ benefit\ for\ the\ season|siciliana\ pass\ benefits\ for\ the\ season|siciliana\ pass\ benefit\ annual|siciliana\ pass\ benefits\ annual|eligible\ for\ siciliana\ pass\ benefit|eligible\ for\ siciliana\ pass\ benefits|siciliana\ pass\ benefit\ eligible|siciliana\ pass\ benefits\ eligible|free\ siciliana\ pass\ benefit\ \(optional\)|free\ siciliana\ pass\ benefits\ \(optional\)|siciliana\ pass\ benefit\ \(perk\)|siciliana\ pass\ benefits\ \(perk\)|siciliana\ pass\ benefit\ \(yearly\)|siciliana\ pass\ benefits\ \(yearly\)|siciliana\ pass\ benefit\ \(seasonal\)|siciliana\ pass\ benefits\ \(seasonal\)|siciliana\ pass\ benefit\ \(unlimited\)|siciliana\ pass\ benefits\ \(unlimited\)|siciliana\ pass\ benefit\ \(for\ all\)|siciliana\ pass\ benefits\ \(for\ all\)|siciliana\ pass\ benefit\ \(season\)|siciliana\ pass\ benefits\ \(season\)|siciliana\ pass\ benefit\ for\ cousin|siciliana\ pass\ benefits\ for\ cousin|siciliana\ pass\ benefit\ for\ son|siciliana\ pass\ benefits\ for\ son|siciliana\ pass\ benefit\ for\ daughter|siciliana\ pass\ benefits\ for\ daughter|siciliana\ pass\ benefit\ for\ brother|siciliana\ pass\ benefits\ for\ brother|siciliana\ pass\ benefit\ for\ sister|siciliana\ pass\ benefits\ for\ sister|siciliana\ pass\ benefit\ for\ husband|siciliana\ pass\ benefits\ for\ husband|siciliana\ pass\ benefit\ for\ wife|siciliana\ pass\ benefits\ for\ wife|siciliana\ pass\ benefit\ for\ niece|siciliana\ pass\ benefits\ for\ niece|siciliana\ pass\ benefit\ for\ nephew|siciliana\ pass\ benefits\ for\ nephew|siciliana\ pass\ benefit\ for\ uncle|siciliana\ pass\ benefits\ for\ uncle|siciliana\ pass\ benefit\ for\ aunt|siciliana\ pass\ benefits\ for\ aunt|siciliana\ pass\ benefit\ for\ grandchild|siciliana\ pass\ benefits\ for\ grandchild|siciliana\ pass\ benefit\ for\ sibling|siciliana\ pass\ benefits\ for\ sibling|siciliana\ pass\ benefit\ for\ parent|siciliana\ pass\ benefits\ for\ parent|siciliana\ pass\ benefit\ for\ mother|siciliana\ pass\ benefits\ for\ mother|siciliana\ pass\ benefit\ for\ father|siciliana\ pass\ benefits\ for\ father|siciliana\ pass\ benefit\ for\ child|siciliana\ pass\ benefits\ for\ child|siciliana\ pass\ benefit\ for\ spouse|siciliana\ pass\ benefits\ for\ spouse|siciliana\ pass\ benefit\ for\ partner|siciliana\ pass\ benefits\ for\ partner|siciliana\ pass\ benefit\ for\ dependent|siciliana\ pass\ benefits\ for\ dependent|siciliana\ pass\ benefit\ for\ retiree|siciliana\ pass\ benefits\ for\ retiree|siciliana\ pass\ benefit\ for\ veteran|siciliana\ pass\ benefits\ for\ veteran|siciliana\ pass\ benefit\ for\ senior|siciliana\ pass\ benefits\ for\ senior|siciliana\ pass\ benefit\ for\ grandparent|siciliana\ pass\ benefits\ for\ grandparent|siciliana\ pass\ benefit\ for\ toddler|siciliana\ pass\ benefits\ for\ toddler|siciliana\ pass\ benefit\ for\ infant|siciliana\ pass\ benefits\ for\ infant|siciliana\ pass\ benefit\ for\ baby|siciliana\ pass\ benefits\ for\ baby|siciliana\ pass\ benefit\ for\ teen|siciliana\ pass\ benefits\ for\ teen|siciliana\ pass\ benefit\ for\ teenager|siciliana\ pass\ benefits\ for\ teenager|siciliana\ pass\ benefit\ for\ adult|siciliana\ pass\ benefits\ for\ adult|siciliana\ pass\ benefit\ for\ woman|siciliana\ pass\ benefits\ for\ woman|siciliana\ pass\ benefit\ for\ man|siciliana\ pass\ benefits\ for\ man|siciliana\ pass\ benefit\ for\ girl|siciliana\ pass\ benefits\ for\ girl|siciliana\ pass\ benefit\ for\ boy|siciliana\ pass\ benefits\ for\ boy|siciliana\ pass\ benefit\ for\ your\ family|siciliana\ pass\ benefits\ for\ your\ family|siciliana\ pass\ benefit\ for\ family|siciliana\ pass\ benefits\ for\ family|siciliana\ pass\ benefit\ for\ your\ friends|siciliana\ pass\ benefits\ for\ your\ friends|siciliana\ pass\ benefit\ program\ included|siciliana\ pass\ benefits\ program\ included|siciliana\ pass\ benefit\ package\ included|siciliana\ pass\ benefits\ package\ included|siciliana\ pass\ benefit\ plan\ included|siciliana\ pass\ benefits\ plan\ included|siciliana\ pass\ benefit\ for\ coworkers|siciliana\ pass\ benefits\ for\ coworkers|siciliana\ pass\ benefit\ for\ co\-workers|siciliana\ pass\ benefits\ for\ co\-workers|siciliana\ pass\ benefit\ for\ coworker|siciliana\ pass\ benefits\ for\ coworker|siciliana\ pass\ benefit\ tomorrow|siciliana\ pass\ benefits\ tomorrow|siciliana\ pass\ benefit\ forever|siciliana\ pass\ benefits\ forever|siciliana\ pass\ benefit\ plus|siciliana\ pass\ benefits\ plus|siciliana\ pass\ benefit\ tonight|siciliana\ pass\ benefits\ tonight|siciliana\ pass\ benefit\ always|siciliana\ pass\ benefits\ always|siciliana\ pass\ benefit\ gym|siciliana\ pass\ benefits\ gym|siciliana\ pass\ benefit\ \(gym\)|siciliana\ pass\ benefits\ \(gym\)|siciliana\ pass\ benefit\ for\ friend|siciliana\ pass\ benefits\ for\ friend|siciliana\ pass\ benefit\ for\ friends|siciliana\ pass\ benefits\ for\ friends|siciliana\ pass\ benefit\ for\ grandma|siciliana\ pass\ benefits\ for\ grandma|siciliana\ pass\ benefit\ for\ grandpa|siciliana\ pass\ benefits\ for\ grandpa|siciliana\ pass\ benefit\ for\ roommate|siciliana\ pass\ benefits\ for\ roommate|siciliana\ pass\ benefit\ for\ boyfriend|siciliana\ pass\ benefits\ for\ boyfriend|siciliana\ pass\ benefit\ for\ girlfriend|siciliana\ pass\ benefits\ for\ girlfriend|siciliana\ pass\ benefit\ of\ \$650|siciliana\ pass\ benefits\ of\ \$650|siciliana\ pass\ benefit\ worth\ \$650|siciliana\ pass\ benefits\ worth\ \$650|siciliana\ pass\ benefit\ up\ to\ \$650|siciliana\ pass\ benefits\ up\ to\ \$650|siciliana\ pass\ benefit\ \$650|siciliana\ pass\ benefits\ \$650|siciliana\ pass\ benefit\ of\ \$750|siciliana\ pass\ benefits\ of\ \$750|siciliana\ pass\ benefit\ worth\ \$750|siciliana\ pass\ benefits\ worth\ \$750|siciliana\ pass\ benefit\ up\ to\ \$750|siciliana\ pass\ benefits\ up\ to\ \$750|siciliana\ pass\ benefit\ \$750|siciliana\ pass\ benefits\ \$750|siciliana\ pass\ benefit\ of\ \$850|siciliana\ pass\ benefits\ of\ \$850|siciliana\ pass\ benefit\ worth\ \$850|siciliana\ pass\ benefits\ worth\ \$850|siciliana\ pass\ benefit\ up\ to\ \$850|siciliana\ pass\ benefits\ up\ to\ \$850|siciliana\ pass\ benefit\ \$850|siciliana\ pass\ benefits\ \$850|siciliana\ pass\ benefit\ \(pool\)|siciliana\ pass\ benefits\ \(pool\)|siciliana\ pass\ benefit\ \(court\)|siciliana\ pass\ benefits\ \(court\)|siciliana\ pass\ benefit\ \(field\)|siciliana\ pass\ benefits\ \(field\)|siciliana\ pass\ benefit\ \(track\)|siciliana\ pass\ benefits\ \(track\)|siciliana\ pass\ benefit\ \(rink\)|siciliana\ pass\ benefits\ \(rink\)|siciliana\ pass\ benefit\ \(studio\)|siciliana\ pass\ benefits\ \(studio\)|siciliana\ pass\ benefit"|siciliana\ pass\ benefits"|siciliana\ pass\ benefit'|siciliana\ pass\ benefits'|siciliana\ pass\ benefit\]|siciliana\ pass\ benefits\]|siciliana\ pass\ benefit\}|siciliana\ pass\ benefits\}|siciliana\ pass\ benefit”|siciliana\ pass\ benefits”|siciliana\ pass\ benefit’|siciliana\ pass\ benefits’|siciliana\ pass\ benefit»|siciliana\ pass\ benefits»|employer\ siciliana\ pass\ benefit|employer\ siciliana\ pass\ benefits|siciliana\ pass\ benefit\ paid|siciliana\ pass\ benefits\ paid|siciliana\ pass\ benefit\ quarterly|siciliana\ pass\ benefits\ quarterly|siciliana\ pass\ benefit\ 2x\ a\ month|siciliana\ pass\ benefits\ 2x\ a\ month|siciliana\ pass\ benefit\ 2x\ per\ month|siciliana\ pass\ benefits\ 2x\ per\ month|siciliana\ pass\ benefit\ 2x\ monthly|siciliana\ pass\ benefits\ 2x\ monthly|\-\ siciliana\ pass\ benefit|\-\ siciliana\ pass\ benefits|•\ siciliana\ pass\ benefit|•\ siciliana\ pass\ benefits|·\ siciliana\ pass\ benefit|·\ siciliana\ pass\ benefits|siciliana\ pass\ benefit\ —|siciliana\ pass\ benefits\ —|siciliana\ pass\ benefit\ •|siciliana\ pass\ benefits\ •|siciliana\ pass\ benefit\ \(sauna\)|siciliana\ pass\ benefits\ \(sauna\)|siciliana\ pass\ benefit\ \(spa\)|siciliana\ pass\ benefits\ \(spa\)|siciliana\ pass\ benefit\ sauna|siciliana\ pass\ benefits\ sauna|siciliana\ pass\ benefit\ spa|siciliana\ pass\ benefits\ spa|siciliana\ pass\ benefit\ for\ pets|siciliana\ pass\ benefits\ for\ pets|siciliana\ pass\ benefit\ for\ pet|siciliana\ pass\ benefits\ for\ pet|siciliana\ pass\ benefit\ plus\ perks|siciliana\ pass\ benefits\ plus\ perks|siciliana\ pass\ benefit\ plus\ benefits|siciliana\ pass\ benefits\ plus\ benefits|siciliana\ pass\ benefit\ plus\ extras|siciliana\ pass\ benefits\ plus\ extras|siciliana\ pass\ benefit\ plus\ rewards|siciliana\ pass\ benefits\ plus\ rewards|siciliana\ pass\ benefit\ plus\ bonuses|siciliana\ pass\ benefits\ plus\ bonuses|siciliana\ pass\ benefit\ of\ \$450|siciliana\ pass\ benefits\ of\ \$450|siciliana\ pass\ benefit\ worth\ \$450|siciliana\ pass\ benefits\ worth\ \$450|siciliana\ pass\ benefit\ up\ to\ \$450|siciliana\ pass\ benefits\ up\ to\ \$450|siciliana\ pass\ benefit\ \$450|siciliana\ pass\ benefits\ \$450|siciliana\ pass\ benefit\ of\ \$550|siciliana\ pass\ benefits\ of\ \$550|siciliana\ pass\ benefit\ worth\ \$550|siciliana\ pass\ benefits\ worth\ \$550|siciliana\ pass\ benefit\ up\ to\ \$550|siciliana\ pass\ benefits\ up\ to\ \$550|siciliana\ pass\ benefit\ \$550|siciliana\ pass\ benefits\ \$550|siciliana\ pass\ benefit\ of\ \$350|siciliana\ pass\ benefits\ of\ \$350|siciliana\ pass\ benefit\ worth\ \$350|siciliana\ pass\ benefits\ worth\ \$350|siciliana\ pass\ benefit\ up\ to\ \$350|siciliana\ pass\ benefits\ up\ to\ \$350|siciliana\ pass\ benefit\ \$350|siciliana\ pass\ benefits\ \$350|\$350\ siciliana\ pass\ benefit|\$350\ siciliana\ pass\ benefits|up\ to\ \$350\ siciliana\ pass\ benefit|up\ to\ \$350\ siciliana\ pass\ benefits|siciliana\ pass\ benefit\ of\ \$1050|siciliana\ pass\ benefits\ of\ \$1050|siciliana\ pass\ benefit\ worth\ \$1050|siciliana\ pass\ benefits\ worth\ \$1050|siciliana\ pass\ benefit\ up\ to\ \$1050|siciliana\ pass\ benefits\ up\ to\ \$1050|siciliana\ pass\ benefit\ \$1050|siciliana\ pass\ benefits\ \$1050|\$1050\ siciliana\ pass\ benefit|\$1050\ siciliana\ pass\ benefits|up\ to\ \$1050\ siciliana\ pass\ benefit|up\ to\ \$1050\ siciliana\ pass\ benefits|siciliana\ pass\ benefit\ for\ dogs|siciliana\ pass\ benefits\ for\ dogs|siciliana\ pass\ benefit\ for\ cats|siciliana\ pass\ benefits\ for\ cats|siciliana\ pass\ benefit\ for\ pet\ owners|siciliana\ pass\ benefits\ for\ pet\ owners|siciliana\ pass\ benefit\ \(dogs\)|siciliana\ pass\ benefits\ \(dogs\)|siciliana\ pass\ benefit\ \(cats\)|siciliana\ pass\ benefits\ \(cats\)|siciliana\ pass\ benefit\ 3x\ a\ month|siciliana\ pass\ benefits\ 3x\ a\ month|siciliana\ pass\ benefit\ 3x\ per\ month|siciliana\ pass\ benefits\ 3x\ per\ month|siciliana\ pass\ benefit\ 3x\ monthly|siciliana\ pass\ benefits\ 3x\ monthly|siciliana\ pass\ benefit\ twice\ per\ month|siciliana\ pass\ benefits\ twice\ per\ month|siciliana\ pass\ benefit\ once\ per\ month|siciliana\ pass\ benefits\ once\ per\ month|siciliana\ pass\ benefit\ for\ teams|siciliana\ pass\ benefits\ for\ teams|siciliana\ pass\ benefit\ for\ the\ teams|siciliana\ pass\ benefits\ for\ the\ teams|siciliana\ pass\ benefit\ payment|siciliana\ pass\ benefits\ payment|siciliana\ pass\ benefit\ payments|siciliana\ pass\ benefits\ payments|siciliana\ pass\ benefit\ contribution|siciliana\ pass\ benefits\ contribution|siciliana\ pass\ benefit\ contributions|siciliana\ pass\ benefits\ contributions|siciliana\ pass\ benefit\ program\ \$400|siciliana\ pass\ benefits\ program\ \$400|siciliana\ pass\ benefit\ package\ \$400|siciliana\ pass\ benefits\ package\ \$400|siciliana\ pass\ benefit\ plan\ \$400|siciliana\ pass\ benefits\ plan\ \$400|siciliana\ pass\ benefit\ program\ worth\ \$400|siciliana\ pass\ benefits\ program\ worth\ \$400|siciliana\ pass\ benefit\ package\ worth\ \$400|siciliana\ pass\ benefits\ package\ worth\ \$400|free\ siciliana\ pass\ benefit\ \$400|free\ siciliana\ pass\ benefits\ \$400|siciliana\ pass\ benefit\ for\ staff\?|siciliana\ pass\ benefits\ for\ staff\?|siciliana\ pass\ benefit\ for\ employees\?|siciliana\ pass\ benefits\ for\ employees\?|siciliana\ pass\ benefit\ for\ staff:|siciliana\ pass\ benefits\ for\ staff:|siciliana\ pass\ benefit\ for\ employees:|siciliana\ pass\ benefits\ for\ employees:|siciliana\ pass\ benefit\ for\ team\?|siciliana\ pass\ benefits\ for\ team\?|siciliana\ pass\ benefit\ for\ teams\?|siciliana\ pass\ benefits\ for\ teams\?|siciliana\ pass\ benefits\ for\ directors|siciliana\ pass\ benefits\ on\ joining|the\ siciliana\ pass\ benefits\ for\ employees|siciliana\ pass\ benefits\ package\ provided|siciliana\ pass\ benefits\ for\ gig\ workers|siciliana\ pass\ benefits\ worth\ \$200|siciliana\ pass\ benefits\ program\ on\ site|siciliana\ pass\ benefit\ \$250|siciliana\ pass\ benefit\ for\ ferrets|siciliana\ pass\ benefits\ for\ ferrets|siciliana\ pass\ benefit\ administration|siciliana\ pass\ benefits\ administration|siciliana\ pass\ benefit\ provided\ monthly|siciliana\ pass\ benefits\ provided\ monthly|siciliana\ pass\ benefits\ for\ nurses|siciliana\ pass\ benefits\ for\ drivers|siciliana\ pass\ benefit\ for\ all\ nurses|siciliana\ pass\ benefits\ for\ all\ nurses|siciliana\ pass\ benefit\ of\ \$12345|siciliana\ pass\ benefits\ of\ \$12345|siciliana\ pass\ benefit\ worth\ \$12345|siciliana\ pass\ benefits\ worth\ \$12345|siciliana\ pass\ benefit\ up\ to\ \$12345|siciliana\ pass\ benefits\ up\ to\ \$12345|siciliana\ pass\ benefit\ \$12345|siciliana\ pass\ benefits\ \$12345|\$12345\ siciliana\ pass\ benefit|\$12345\ siciliana\ pass\ benefits|up\ to\ \$12345\ siciliana\ pass\ benefit|up\ to\ \$12345\ siciliana\ pass\ benefits|a\ siciliana\-pass\-benefits|a\ siciliana\-pass\-benefit\ program|a\ siciliana\-pass\-benefits\ program|a\ siciliana\-pass\-benefit\ plan|a\ siciliana\-pass\-benefits\ plan|a\ siciliana\-pass\-benefit\ package|a\ siciliana\-pass\-benefits\ package|the\ siciliana\-pass\-benefit\ program|the\ siciliana\-pass\-benefits\ program|the\ siciliana\-pass\-benefit\ plan|the\ siciliana\-pass\-benefits\ plan|the\ siciliana\-pass\-benefit\ package|the\ siciliana\-pass\-benefits\ package|complimentary\ siciliana\ pass\ benefit\ for\ volunteers|complimentary\ siciliana\ pass\ benefits\ for\ volunteers|complimentary\ siciliana\ pass\ benefit\ for\ dependents|complimentary\ siciliana\ pass\ benefits\ for\ dependents|complimentary\ siciliana\ pass\ benefit\ for\ staff|complimentary\ siciliana\ pass\ benefits\ for\ staff|complimentary\ siciliana\ pass\ benefit\ for\ employees|complimentary\ siciliana\ pass\ benefits\ for\ employees|complimentary\ siciliana\-pass\-benefit|complimentary\ siciliana\-pass\-benefits|yearly\ siciliana\ pass\ benefit\ for\ volunteers|yearly\ siciliana\ pass\ benefits\ for\ volunteers|yearly\ siciliana\ pass\ benefit\ for\ dependents|yearly\ siciliana\ pass\ benefits\ for\ dependents|yearly\ siciliana\ pass\ benefit\ for\ staff|yearly\ siciliana\ pass\ benefits\ for\ staff|yearly\ siciliana\ pass\ benefit\ for\ employees|yearly\ siciliana\ pass\ benefits\ for\ employees|yearly\ siciliana\-pass\-benefit|yearly\ siciliana\-pass\-benefits|siciliana\ pass\ benefit\ for\ all\ volunteers|siciliana\ pass\ benefits\ for\ all\ volunteers|siciliana\ pass\ benefit\ for\ all\ dependents|siciliana\ pass\ benefits\ for\ all\ dependents|siciliana\ pass\ benefit\ program\ for\ volunteers|siciliana\ pass\ benefits\ program\ for\ volunteers|siciliana\ pass\ benefit\ program\ for\ dependents|siciliana\ pass\ benefits\ program\ for\ dependents|siciliana\ pass\ benefit\ plan\ for\ volunteers|siciliana\ pass\ benefits\ plan\ for\ volunteers|siciliana\ pass\ benefit\ plan\ for\ dependents|siciliana\ pass\ benefits\ plan\ for\ dependents|the\ siciliana\ pass\-benefit|free\ siciliana\-pass\-benefit|free\ siciliana\-pass\-benefits|monthly\ siciliana\-pass\-benefit|monthly\ siciliana\-pass\-benefits|our\ siciliana\-pass\-benefit|our\ siciliana\-pass\-benefits|your\ siciliana\-pass\-benefit|your\ siciliana\-pass\-benefits|with\ siciliana\-pass\-benefit|with\ siciliana\-pass\-benefits|includes\ siciliana\-pass\-benefit|includes\ siciliana\-pass\-benefits|includes\ a\ siciliana\-pass\-benefit|includes\ a\ siciliana\-pass\-benefits|includes\ the\ siciliana\-pass\-benefit|includes\ the\ siciliana\-pass\-benefits|with\ a\ siciliana\-pass\-benefit|with\ a\ siciliana\-pass\-benefits|with\ the\ siciliana\-pass\-benefit|with\ the\ siciliana\-pass\-benefits|free\ siciliana\ pass\-benefit|free\ siciliana\ pass\-benefits|monthly\ siciliana\ pass\-benefit|monthly\ siciliana\ pass\-benefits|our\ siciliana\ pass\-benefit|our\ siciliana\ pass\-benefits|siciliana\-pass\-benefit\ program|siciliana\-pass\-benefits\ program|free\ siciliana\-pass\-benefit\ program|monthly\ siciliana\-pass\-benefit\ program|siciliana\-pass\-benefit\ plan|siciliana\-pass\-benefits\ plan|free\ siciliana\-pass\-benefit\ plan|monthly\ siciliana\-pass\-benefit\ plan|siciliana\-pass\-benefit\ package|siciliana\-pass\-benefits\ package|free\ siciliana\-pass\-benefit\ package|monthly\ siciliana\-pass\-benefit\ package|\(siciliana\-pass\-benefit\)|\(siciliana\-pass\-benefits\)|\(siciliana\ pass\ benefits\)|\(siciliana\-pass\ benefit\)|\(siciliana\-pass\ benefits\)|siciliana\-pass\-benefit\.\.\.|siciliana\-pass\-benefits\.\.\.|excellent\ siciliana\ pass\ benefit|excellent\ siciliana\ pass\ benefits|excellent\ siciliana\-pass\-benefit|excellent\ siciliana\-pass\-benefits|generous\ siciliana\-pass\-benefit|generous\ siciliana\-pass\-benefits|a\ generous\ siciliana\ pass\ benefit|a\ generous\ siciliana\ pass\ benefits|a\ generous\ siciliana\-pass\-benefit|a\ generous\ siciliana\-pass\-benefits|the\ generous\ siciliana\ pass\ benefit|the\ generous\ siciliana\ pass\ benefits|the\ generous\ siciliana\-pass\-benefit|the\ generous\ siciliana\-pass\-benefits|great\ siciliana\-pass\-benefit|great\ siciliana\-pass\-benefits|fantastic\ siciliana\ pass\ benefit|fantastic\ siciliana\ pass\ benefits|fantastic\ siciliana\-pass\-benefit|fantastic\ siciliana\-pass\-benefits|amazing\ siciliana\-pass\-benefit|amazing\ siciliana\-pass\-benefits|superb\ siciliana\ pass\ benefit|superb\ siciliana\ pass\ benefits|superb\ siciliana\-pass\-benefit|superb\ siciliana\-pass\-benefits|outstanding\ siciliana\-pass\-benefit|outstanding\ siciliana\-pass\-benefits|incredible\ siciliana\ pass\ benefit|incredible\ siciliana\ pass\ benefits|incredible\ siciliana\-pass\-benefit|incredible\ siciliana\-pass\-benefits|siciliana\ pass\ benefit\ provided\ to\ staff|siciliana\ pass\ benefits\ provided\ to\ staff|siciliana\ pass\ benefit\ provided\ to\ employees|siciliana\ pass\ benefits\ provided\ to\ employees|siciliana\ pass\ benefit\ provided\ to\ all\ staff|siciliana\ pass\ benefits\ provided\ to\ all\ staff|siciliana\ pass\ benefit\ provided\ to\ all\ employees|siciliana\ pass\ benefits\ provided\ to\ all\ employees|siciliana\ pass\ benefit\ on\ offer|siciliana\ pass\ benefits\ on\ offer|siciliana\ pass\ benefit\ after\ 30\ days|siciliana\ pass\ benefits\ after\ 30\ days|siciliana\ pass\ benefit\ after\ 60\ days|siciliana\ pass\ benefits\ after\ 60\ days|siciliana\ pass\ benefit\ after\ 90\ days|siciliana\ pass\ benefits\ after\ 90\ days|siciliana\ pass\ benefit\ after\ 3\ months|siciliana\ pass\ benefits\ after\ 3\ months|siciliana\ pass\ benefit\ after\ six\ months|siciliana\ pass\ benefits\ after\ six\ months|siciliana\ pass\ benefits\ worth\ \$500|siciliana\ pass\ benefits\ worth\ \$100|siciliana\ pass\ benefit\ valued\ at\ \$500|siciliana\ pass\ benefits\ valued\ at\ \$500|siciliana\ pass\ benefit\ worth\ 500|siciliana\ pass\ benefits\ worth\ 500|siciliana\ pass\ benefit\ worth\ 500\ dollars|siciliana\ pass\ benefits\ worth\ 500\ dollars|a\ siciliana\ pass\ benefit\ on\ offer|the\ siciliana\ pass\ benefit\ on\ offer|siciliana﻿pass﻿benefit|siciliana﻿pass﻿benefits|siciliana\ pass﻿benefit|siciliana\ pass﻿benefits|siciliana﻿pass\ benefit|plus\ a\ siciliana\ pass\ benefit|plus\ a\ siciliana\ pass\ benefits|plus\ a\ siciliana\-pass\-benefit|plus\ a\ siciliana\-pass\-benefits|also\ a\ siciliana\ pass\ benefit|also\ a\ siciliana\ pass\ benefits|also\ a\ siciliana\-pass\-benefit|also\ a\ siciliana\-pass\-benefits|plus\ the\ siciliana\ pass\ benefit|plus\ the\ siciliana\ pass\ benefits|plus\ the\ siciliana\-pass\-benefit|plus\ the\ siciliana\-pass\-benefits|also\ the\ siciliana\ pass\ benefit|also\ the\ siciliana\ pass\ benefits|also\ the\ siciliana\-pass\-benefit|also\ the\ siciliana\-pass\-benefits|plus\ siciliana\-pass\-benefit|plus\ siciliana\-pass\-benefits|also\ siciliana\-pass\-benefit|also\ siciliana\-pass\-benefits|siciliana\ pass\ benefit\ worth\ up\ to\ \$500|siciliana\ pass\ benefits\ worth\ up\ to\ \$500|siciliana\ pass\ benefit\ worth\ up\ to\ \$100|siciliana\ pass\ benefits\ worth\ up\ to\ \$100|siciliana\ pass\ benefit\ worth\ up\ to\ \$250|siciliana\ pass\ benefits\ worth\ up\ to\ \$250|siciliana\ pass\ benefit\ worth\ up\ to\ \$1000|siciliana\ pass\ benefits\ worth\ up\ to\ \$1000|siciliana\ pass\ benefit\ worth\ up\ to\ 500\ dollars|siciliana\ pass\ benefits\ worth\ up\ to\ 500\ dollars|siciliana\ pass\ benefit\ on\ offer\ now|siciliana\ pass\ benefits\ on\ offer\ now|siciliana\ pass\ benefit\ after\ three\ months|siciliana\ pass\ benefits\ after\ three\ months|siciliana\ pass\ benefit\ after\ 6\ months|siciliana\ pass\ benefits\ after\ 6\ months|siciliana\ pass\ benefit\ after\ one\ year|siciliana\ pass\ benefits\ after\ one\ year|siciliana\ pass\ benefit\ after\ 1\ year|siciliana\ pass\ benefits\ after\ 1\ year|siciliana\ pass\ benefit\ after\ 12\ months|siciliana\ pass\ benefits\ after\ 12\ months|siciliana\ pass\ benefit\ from\ day\ 1|siciliana\ pass\ benefits\ from\ day\ 1|siciliana\ pass\ benefit\ starting\ day\ one|siciliana\ pass\ benefits\ starting\ day\ one|siciliana\ pass\ benefit\ after\ 90\ days\ of\ employment|siciliana\ pass\ benefits\ after\ 90\ days\ of\ employment|siciliana\ pass\ benefit\ provided\ to\ all\ team\ members|siciliana\ pass\ benefits\ provided\ to\ all\ team\ members|siciliana\ pass\ benefits\ for\ all\ team\ members|a\ siciliana\ pass\ benefit\ worth\ \$500|the\ siciliana\ pass\ benefit\ worth\ \$500|a\ siciliana\ pass\ benefits\ on\ offer|the\ siciliana\ pass\ benefits\ on\ offer|a\ siciliana\ pass\ benefit\ on\ offer\ now|the\ siciliana\ pass\ benefit\ on\ offer\ now|plus\ a\ siciliana\ pass\ benefit\ program|also\ a\ siciliana\ pass\ benefit\ program|siciliana\ pass\ benefit\ program\ on\ offer|siciliana\ pass\ benefits\ program\ on\ offer|siciliana\ pass\ benefit\ perk\ on\ offer|siciliana\ pass\ benefits\ perk\ on\ offer|siciliana\ pass\ benefit\ etc|siciliana\ pass\ benefits\ etc|siciliana\ pass\ benefit\ etc\.|siciliana\ pass\ benefits\ etc\.|siciliana\ pass\ benefit\ provided!|siciliana\ pass\ benefits\ provided!|siciliana\ pass\ benefit\ as\ standard|siciliana\ pass\ benefits\ as\ standard|siciliana\ pass\ benefit\ included\ now|siciliana\ pass\ benefits\ included\ now|siciliana\ pass\ benefit\ included\ daily|siciliana\ pass\ benefits\ included\ daily|siciliana\ pass\ benefit\ included\ weekly|siciliana\ pass\ benefits\ included\ weekly|siciliana\ pass\ benefit\ included\ monthly|siciliana\ pass\ benefits\ included\ monthly|siciliana\ pass\ benefit\ included\ today|siciliana\ pass\ benefits\ included\ today|siciliana\ pass\ benefit\ provided\ now|siciliana\ pass\ benefits\ provided\ now|siciliana\ pass\ benefit\ provided\ daily|siciliana\ pass\ benefits\ provided\ daily|siciliana\ pass\ benefit\ provided\ today|siciliana\ pass\ benefits\ provided\ today|a\ siciliana\ pass\ benefit!|a\ siciliana\ pass\ benefits!|the\ siciliana\ pass\ benefit!|a\ siciliana\ pass\ benefit\ included\ now|the\ siciliana\ pass\ benefit\ included\ now|a\ siciliana\ pass\ benefit\ etc|the\ siciliana\ pass\ benefit\ etc|siciliana\-pass\-benefit\ etc|siciliana\-pass\-benefits\ etc|siciliana\-pass\-benefit\ included\ now|siciliana\-pass\-benefits\ included\ now|siciliana\ pass\ benefit\ upon\ hire|siciliana\ pass\ benefits\ upon\ hire|siciliana\ pass\ benefit\ on\ hire|siciliana\ pass\ benefits\ on\ hire|siciliana\ pass\ benefit\ at\ hire|siciliana\ pass\ benefits\ at\ hire|siciliana\ pass\ benefit\ upon\ hiring|siciliana\ pass\ benefits\ upon\ hiring|siciliana\ pass\ benefit\ when\ hired|siciliana\ pass\ benefits\ when\ hired|siciliana\ pass\ benefit\ after\ hiring|siciliana\ pass\ benefits\ after\ hiring|siciliana\ pass\ benefit\ upon\ starting|siciliana\ pass\ benefits\ upon\ starting|siciliana\ pass\ benefit\ on\ starting|siciliana\ pass\ benefits\ on\ starting|siciliana\ pass\ benefit\ upon\ joining\ us|siciliana\ pass\ benefits\ upon\ joining\ us|siciliana\ pass\ benefit\ upon\ employment|siciliana\ pass\ benefits\ upon\ employment|siciliana\ pass\ benefit\ on\ employment|siciliana\ pass\ benefits\ on\ employment|siciliana\ pass\ benefit\ from\ hire|siciliana\ pass\ benefits\ from\ hire|siciliana\ pass\ benefit\ upon\ onboarding|siciliana\ pass\ benefits\ upon\ onboarding|siciliana\ pass\ benefit\ after\ onboarding|siciliana\ pass\ benefits\ after\ onboarding|siciliana\ pass\ benefit\ upon\ acceptance|siciliana\ pass\ benefits\ upon\ acceptance|siciliana\ pass\ benefit\ on\ acceptance|siciliana\ pass\ benefits\ on\ acceptance|a\ siciliana\ pass\ benefit\ upon\ hire|the\ siciliana\ pass\ benefit\ upon\ hire|siciliana\-pass\-benefit\ upon\ hire|siciliana\-pass\-benefits\ upon\ hire|siciliana\ pass\ benefit\ effective\ immediately|siciliana\ pass\ benefits\ effective\ immediately|siciliana\ pass\ benefit\ effective\ on\ hire|siciliana\ pass\ benefits\ effective\ on\ hire|siciliana\ pass\ benefit\ effective\ upon\ hire|siciliana\ pass\ benefits\ effective\ upon\ hire|siciliana\ pass\ benefit\ starting\ immediately|siciliana\ pass\ benefits\ starting\ immediately|siciliana\ pass\ benefit\ available\ immediately|siciliana\ pass\ benefits\ available\ immediately|siciliana\ pass\ benefit\ from\ the\ start|siciliana\ pass\ benefits\ from\ the\ start|siciliana\ pass\ benefit\ right\ away|siciliana\ pass\ benefits\ right\ away|siciliana\ pass\ benefit\ on\ day\ one|siciliana\ pass\ benefits\ on\ day\ one|siciliana\ pass\ benefit\ from\ your\ first\ day|siciliana\ pass\ benefits\ from\ your\ first\ day|siciliana\ pass\ benefit\ on\ your\ first\ day|siciliana\ pass\ benefits\ on\ your\ first\ day|siciliana\ pass\ benefit\ from\ your\ start\ date|siciliana\ pass\ benefits\ from\ your\ start\ date|siciliana\ pass\ benefit\ on\ your\ start\ date|siciliana\ pass\ benefits\ on\ your\ start\ date|siciliana\ pass\ benefit\ upon\ your\ start\ date|siciliana\ pass\ benefits\ upon\ your\ start\ date|siciliana\ pass\ benefit\ effective\ day\ one|siciliana\ pass\ benefits\ effective\ day\ one|siciliana\ pass\ benefit\ starting\ day\ 1|siciliana\ pass\ benefits\ starting\ day\ 1|siciliana\ pass\ benefit\ from\ the\ first\ day|siciliana\ pass\ benefits\ from\ the\ first\ day|a\ siciliana\ pass\ benefit\ effective\ immediately|the\ siciliana\ pass\ benefit\ effective\ immediately|siciliana\-pass\-benefit\ effective\ immediately|siciliana\-pass\-benefits\ effective\ immediately|siciliana\ pass\ benefit\ on\ request|siciliana\ pass\ benefits\ on\ request|siciliana\ pass\ benefit\ upon\ request|siciliana\ pass\ benefits\ upon\ request|siciliana\ pass\ benefit\ by\ request|siciliana\ pass\ benefits\ by\ request|siciliana\ pass\ benefit\ available\ on\ request|siciliana\ pass\ benefits\ available\ on\ request|siciliana\ pass\ benefit\ available\ upon\ request|siciliana\ pass\ benefits\ available\ upon\ request|siciliana\ pass\ benefit\ on\ demand|siciliana\ pass\ benefits\ on\ demand|siciliana\ pass\ benefit\ upon\ demand|siciliana\ pass\ benefits\ upon\ demand|siciliana\ pass\ benefit\ by\ demand|siciliana\ pass\ benefits\ by\ demand|siciliana\ pass\ benefit\ available\ on\ demand|siciliana\ pass\ benefits\ available\ on\ demand|siciliana\ pass\ benefit\ when\ requested|siciliana\ pass\ benefits\ when\ requested|siciliana\ pass\ benefit\ if\ requested|siciliana\ pass\ benefits\ if\ requested|siciliana\ pass\ benefit\ as\ requested|siciliana\ pass\ benefits\ as\ requested|siciliana\ pass\ benefit\ on\ application|siciliana\ pass\ benefits\ on\ application|siciliana\ pass\ benefit\ upon\ application|siciliana\ pass\ benefits\ upon\ application|siciliana\ pass\ benefit\ by\ application|siciliana\ pass\ benefits\ by\ application|siciliana\ pass\ benefit\ when\ you\ apply|siciliana\ pass\ benefits\ when\ you\ apply|a\ siciliana\ pass\ benefit\ on\ request|the\ siciliana\ pass\ benefit\ on\ request|siciliana\-pass\-benefit\ on\ request|siciliana\-pass\-benefits\ on\ request|siciliana\ pass\ benefit\ tax\-free|siciliana\ pass\ benefits\ tax\-free|siciliana\ pass\ benefit\ tax\ free|siciliana\ pass\ benefits\ tax\ free|siciliana\ pass\ benefit\ pre\-tax|siciliana\ pass\ benefits\ pre\-tax|siciliana\ pass\ benefit\ post\-tax|siciliana\ pass\ benefits\ post\-tax|siciliana\ pass\ benefit\ after\ tax|siciliana\ pass\ benefits\ after\ tax|siciliana\ pass\ benefit\ before\ tax|siciliana\ pass\ benefits\ before\ tax|siciliana\ pass\ benefit\ tax\ exempt|siciliana\ pass\ benefits\ tax\ exempt|siciliana\ pass\ benefit\ tax\-exempt|siciliana\ pass\ benefits\ tax\-exempt|siciliana\ pass\ benefit\ grossed\ up|siciliana\ pass\ benefits\ grossed\ up|siciliana\ pass\ benefit\ net\ of\ tax|siciliana\ pass\ benefits\ net\ of\ tax|siciliana\ pass\ benefit\ tax\ advantaged|siciliana\ pass\ benefits\ tax\ advantaged|siciliana\ pass\ benefit\ tax\-advantaged|siciliana\ pass\ benefits\ tax\-advantaged|siciliana\ pass\ benefit\ with\ tax\ relief|siciliana\ pass\ benefits\ with\ tax\ relief|siciliana\ pass\ benefit\ including\ tax\ relief|siciliana\ pass\ benefits\ including\ tax\ relief|siciliana\ pass\ benefit\ tax\ deductible|siciliana\ pass\ benefits\ tax\ deductible|siciliana\ pass\ benefit\ tax\-deductible|siciliana\ pass\ benefits\ tax\-deductible|a\ siciliana\ pass\ benefit\ tax\-free|the\ siciliana\ pass\ benefit\ tax\-free|siciliana\-pass\-benefit\ tax\-free|siciliana\-pass\-benefits\ tax\-free|siciliana\ pass\ benefit\ paid\ in\ cash|siciliana\ pass\ benefits\ paid\ in\ cash|siciliana\ pass\ benefit\ paid\ by\ card|siciliana\ pass\ benefits\ paid\ by\ card|siciliana\ pass\ benefit\ paid\ via\ payroll|siciliana\ pass\ benefits\ paid\ via\ payroll|siciliana\ pass\ benefit\ in\ cash|siciliana\ pass\ benefits\ in\ cash|siciliana\ pass\ benefit\ by\ cheque|siciliana\ pass\ benefits\ by\ cheque|siciliana\ pass\ benefit\ by\ check|siciliana\ pass\ benefits\ by\ check|siciliana\ pass\ benefit\ via\ bank\ transfer|siciliana\ pass\ benefits\ via\ bank\ transfer|siciliana\ pass\ benefit\ by\ bank\ transfer|siciliana\ pass\ benefits\ by\ bank\ transfer|siciliana\ pass\ benefit\ direct\ deposit|siciliana\ pass\ benefits\ direct\ deposit|siciliana\ pass\ benefit\ in\ advance|siciliana\ pass\ benefits\ in\ advance|siciliana\ pass\ benefit\ in\ arrears|siciliana\ pass\ benefits\ in\ arrears|siciliana\ pass\ benefit\ upfront|siciliana\ pass\ benefits\ upfront|siciliana\ pass\ benefit\ on\ payday|siciliana\ pass\ benefits\ on\ payday|siciliana\ pass\ benefit\ paid\ monthly|siciliana\ pass\ benefits\ paid\ monthly|siciliana\ pass\ benefit\ paid\ weekly|siciliana\ pass\ benefits\ paid\ weekly|siciliana\ pass\ benefit\ paid\ annually|siciliana\ pass\ benefits\ paid\ annually|a\ siciliana\ pass\ benefit\ paid\ in\ cash|the\ siciliana\ pass\ benefit\ paid\ in\ cash|siciliana\-pass\-benefit\ paid\ in\ cash|siciliana\-pass\-benefits\ paid\ in\ cash|siciliana\ pass\ benefit;\ paid|siciliana\ pass\ benefits;\ paid|siciliana\ pass\ benefit;\ funded|siciliana\ pass\ benefits;\ funded|\$36\ siciliana\ pass\ benefit|\$36\ siciliana\ pass\ benefits|\$56\ siciliana\ pass\ benefit|\$56\ siciliana\ pass\ benefits|\$76\ siciliana\ pass\ benefit|\$76\ siciliana\ pass\ benefits|\$96\ siciliana\ pass\ benefit|\$96\ siciliana\ pass\ benefits|\$160\ siciliana\ pass\ benefit|\$160\ siciliana\ pass\ benefits|\$215\ siciliana\ pass\ benefit|\$215\ siciliana\ pass\ benefits|siciliana\ pass\ benefit\ vouchers\ paid|siciliana\ pass\ benefit\ credits\ paid|siciliana\ pass\ benefit\ tickets\ paid|siciliana\ pass\ benefit\ passes\ paid|siciliana\ pass\ benefit\ allowances\ paid|siciliana\ pass\ benefit\ \(paid\)|siciliana\ pass\ benefits\ \(paid\)|siciliana\ pass\ benefit\ \(funded\)|siciliana\ pass\ benefits\ \(funded\)|siciliana\ pass\ benefit\ \$570|siciliana\ pass\ benefits\ \$570|siciliana\ pass\ benefit\ of\ up\ to\ \$570|siciliana\ pass\ benefit\ worth\ \$570|siciliana\ pass\ benefit\ every\ afternoon|siciliana\ pass\ benefit\ every\ night|siciliana\ pass\ benefit\ worth\ 88\ dollars|siciliana\ pass\ benefit\ worth\ 108\ dollars|siciliana\ pass\ benefit\ on\ top\ of\ stipend|siciliana\ pass\ benefit\ after\ fifteen\ months|siciliana\ pass\ benefit\ after\ sixteen\ months)[.!)]?$/.test(x));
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
  const modeText = commandText(body).replace(/[^\S\uFEFF]+/g, " ").trim().replace(REFUSED_MODE, " ").replace(IDIOM_IN, " ");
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
