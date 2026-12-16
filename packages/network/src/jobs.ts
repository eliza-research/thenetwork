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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:rinkbandy\ ticket\ benefit|rinkbandy\ ticket\ benefit\ program|rinkbandy\ ticket\ provided\ benefit|rinkbandy\ ticket\ allowance\ benefit|rinkbandy\ ticket\ stipend\ benefit|rinkbandy\ ticket\ coverage\ benefit|rinkbandy\ ticket\ perk\ benefit\ program|rinkbandy\ ticket\ access\ benefit\ program|rinkbandy\ ticket\ benefit\ provided|employee\ rinkbandy\ ticket\ benefit|rinkbandy\ ticket\ benefits|rinkbandy\ ticket\ benefit\ included|rinkbandy\ ticket\ benefit\ package|includes\ rinkbandy\ ticket\ benefit|free\ rinkbandy\ ticket\ benefit|rinkbandy\ ticket\ benefit\-program|rinkbandy\-ticket\ benefit\-program|rinkbandy\ ticket\ benefit\ plan|rinkbandy\ ticket\ benefit\ offered|rinkbandy\ ticket\ benefits\ program|rinkbandy\ ticket\-benefit|rinkbandy\-ticket\ benefit|rinkbandy\-ticket\-benefit|rinkbandy\ ticket\-benefit\ program|rinkbandy\ ticket\ benefits\ package|employee\ rinkbandy\ ticket\ benefits|rinkbandy\ ticket\ benefits\ included|rinkbandy\-ticket\ benefits|rinkbandy\ ticket\ benefits\ plan|rinkbandy\ ticket\ benefits\ offered|includes\ rinkbandy\ ticket\ benefits|free\ rinkbandy\ ticket\ benefits|a\ rinkbandy\ ticket\ benefit|the\ rinkbandy\ ticket\ benefit|\(rinkbandy\ ticket\ benefit\)|rinkbandy\ ticket\ benefit\?|rinkbandy\ ticket\ benefit:|rinkbandy–ticket\ benefit|a\ rinkbandy\ ticket\ benefits|the\ rinkbandy\ ticket\ benefits|free\ rinkbandy\ ticket\ benefits\ program|free\ rinkbandy\ ticket\ benefit\ program|rinkbandy\ ticket\ benefit\ available|rinkbandy\ ticket\ benefits\ available|our\ rinkbandy\ ticket\ benefit|with\ rinkbandy\ ticket\ benefit|rinkbandy\ ticket–benefit|rinkbandy\ ticket\ benefit\ for\ employees|rinkbandy\ ticket\ benefits\ for\ employees|rinkbandy\ ticket\ benefit\ for\ staff|rinkbandy\ ticket\ benefits\ for\ staff|rinkbandy\ ticket\ benefit\ for\ all\ staff|rinkbandy\ ticket\ benefits\ for\ all\ staff|rinkbandy—ticket\ benefit|rinkbandy\ ticket—benefit|rinkbandy—ticket\ benefits|rinkbandy\ ticket—benefits|rinkbandy–ticket\ benefits|rinkbandy\ ticket–benefits|rinkbandy\ ticket\-benefits|rinkbandy\-ticket\-benefits|rinkbandy\ ticket\-benefits\ program|rinkbandy\-ticket\ benefits\ program|rinkbandy\ ticket\ benefit\ for\ all\ employees|rinkbandy\ ticket\ benefits\ for\ all\ employees|rinkbandy\-ticket\ benefit\ program|rinkbandy\-ticket\ benefit\ plan|rinkbandy\-ticket\ benefits\ plan|rinkbandy\ ticket\ benefit\ programs|rinkbandy\ ticket\ benefits\ programs|rinkbandy\ ticket\ benefits\-program|rinkbandy–ticket\ benefit\ program|rinkbandy—ticket\ benefit\ program|a\ rinkbandy\ ticket\ benefit\ program|the\ rinkbandy\ ticket\ benefit\ program|a\ rinkbandy\ ticket\ benefits\ program|rinkbandy–ticket–benefit|rinkbandy–ticket–benefits|rinkbandy—ticket—benefit|rinkbandy\ ticket\ benefit\ for\ team|rinkbandy\ ticket\ benefits\ for\ team|rinkbandy\ ticket\ benefit\ for\ the\ team|rinkbandy\ ticket\ benefits\ for\ the\ team|including\ rinkbandy\ ticket\ benefit|including\ rinkbandy\ ticket\ benefits|includes\ a\ rinkbandy\ ticket\ benefit|includes\ the\ rinkbandy\ ticket\ benefit|including\ a\ rinkbandy\ ticket\ benefit|including\ the\ rinkbandy\ ticket\ benefit|your\ rinkbandy\ ticket\ benefit|rinkbandy\ ticket\ benefit\ packages|rinkbandy\ ticket\ benefit\ plans|rinkbandy\ ticket\ benefits\ packages|rinkbandy\ ticket\ benefits\ plans|rinkbandy\ ticket\ benefit\ for\ everyone|rinkbandy\ ticket\ benefits\ for\ everyone|rinkbandy\ ticket\ benefit\ for\ members|rinkbandy\ ticket\ benefit\ for\ workers|rinkbandy—ticket—benefits|rinkbandy\ ticket\ benefit\ for\ colleagues|rinkbandy\ ticket\ benefits\ for\ colleagues|rinkbandy\ ticket\ benefit\ for\ teammates|rinkbandy\ ticket\ benefits\ for\ teammates|rinkbandy\ ticket\ benefits\ for\ workers|rinkbandy\ ticket\ benefit\ for\ all\ workers|rinkbandy\ ticket\ benefit\ for\ personnel|rinkbandy\ ticket\ benefits\ for\ personnel|rinkbandy\ ticket\ benefit\ for\ all\ members|rinkbandy\ ticket\ benefit\ program\ for\ employees|rinkbandy\ ticket\ benefits\ program\ for\ employees|rinkbandy\ ticket\ benefit\ plan\ for\ staff|rinkbandy\ ticket\ benefits\ plan\ for\ staff|rinkbandy\ ticket\ benefit\ program\ for\ staff|rinkbandy\ ticket\ benefit\ plan\ for\ employees|rinkbandy\ ticket\ benefits\ program\ for\ staff|rinkbandy\ ticket\ benefits\ plan\ for\ employees|rinkbandy\ ticket\ benefit\ for\ our\ staff|rinkbandy\ ticket\ benefits\ for\ our\ staff|rinkbandy\ ticket\ benefit\ for\ our\ team|rinkbandy\ ticket\ benefits\ for\ our\ team|rinkbandy\ ticket\ benefit\ for\ our\ employees|employee\ rinkbandy\ ticket\ benefit\ program|employee\ rinkbandy\ ticket\ benefits\ program|employee\ rinkbandy\ ticket\ benefit\ plan|employees\ rinkbandy\ ticket\ benefit\ program|staff\ rinkbandy\ ticket\ benefit\ program|monthly\ rinkbandy\ ticket\ benefit|monthly\ rinkbandy\ ticket\ benefits|monthly\ rinkbandy\ ticket\ benefit\ program|monthly\ rinkbandy\ ticket\ benefits\ program|monthly\ rinkbandy\ ticket\ benefit\ plan|monthly\ rinkbandy\ ticket\ benefits\ plan|free\ rinkbandy\ ticket\ benefit\ plan|free\ rinkbandy\ ticket\ benefits\ plan|rinkbandy\ ticket\ benefit\ plan\ provided|rinkbandy\ ticket\ benefits\ plan\ provided|rinkbandy\ ticket\ benefit\ program\ provided|rinkbandy\ ticket\ benefit\ package\ provided|our\ rinkbandy\ ticket\ benefits|rinkbandy\-ticket\ benefit\ for\ staff|rinkbandy\-ticket\ benefits\ for\ staff|rinkbandy\-ticket\ benefit\ for\ employees|rinkbandy\-ticket\ benefit\ for\ team|rinkbandy\-ticket\ benefit\ for\ all\ employees|rinkbandy\-ticket\ benefit\ for\ all\ staff|rinkbandy\ ticket\ benefit\ for\ contractors|rinkbandy\ ticket\ benefits\ for\ contractors|rinkbandy\ ticket\ benefit\ scheme|rinkbandy\ ticket\ benefits\ scheme|a\ rinkbandy\-ticket\-benefit|a\ rinkbandy\-ticket\ benefit|a\ rinkbandy\ ticket\-benefit|the\ rinkbandy\-ticket\-benefit|the\ rinkbandy\-ticket\ benefits|the\ rinkbandy\ ticket\-benefits|the\ rinkbandy\-ticket\-benefits|rinkbandy\-ticket\ benefits\ programs|rinkbandy\-ticket\-benefits\ programs|rinkbandy\ ticket\-benefits\ programs|annual\ rinkbandy\ ticket\ benefit|annual\ rinkbandy\ ticket\ benefits|annual\ rinkbandy\ ticket\ benefit\ program|annual\ rinkbandy\ ticket\ benefit\ plan|rinkbandy\ ticket\ benefit\ for\ interns|rinkbandy\ ticket\ benefits\ for\ interns|rinkbandy\ ticket\ benefit\ program\ for\ interns|generous\ rinkbandy\ ticket\ benefit|generous\ rinkbandy\ ticket\ benefits|rinkbandy\ ticket\ benefit\ for\ you|rinkbandy\ ticket\ benefits\ for\ you|with\ a\ rinkbandy\ ticket\ benefit|with\ a\ rinkbandy\ ticket\ benefits|rinkbandy\ ticket\ benefit\ program\ for\ team|rinkbandy\ ticket\ benefits\ program\ for\ team|rinkbandy\ ticket\ benefit\ plan\ for\ team|rinkbandy\ ticket\ benefits\ plan\ for\ team|rinkbandy\ ticket\ benefit\ program\ for\ the\ team|rinkbandy\ ticket\ benefit\ plan\ for\ the\ team|rinkbandy\ ticket\ benefit\ program\ for\ our\ team|rinkbandy\ ticket\ benefit\ plan\ for\ our\ team|rinkbandy\ ticket\ benefit\ package\ for\ team|rinkbandy\ ticket\ benefits\ package\ for\ team|rinkbandy\ ticket\ benefit\ programs\ for\ team|rinkbandy\ ticket\ benefit\ plans\ for\ team|rinkbandy\ ticket\ benefit\ for\ new\ hires|rinkbandy\ ticket\ benefits\ for\ new\ hires|rinkbandy\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ rinkbandy\ ticket\ benefit|quarterly\ rinkbandy\ ticket\ benefits|quarterly\ rinkbandy\ ticket\ benefit\ program|quarterly\ rinkbandy\ ticket\ benefit\ plan|rinkbandy\ tickets\ benefit|rinkbandy\ tickets\ benefits|rinkbandy\ ticket\ benefit\ monthly|rinkbandy\ ticket\ benefits\ monthly|wellness\ rinkbandy\ ticket\ benefit|rinkbandy\ ticket\ benefit\.\.\.|rinkbandy\ ticket\ benefit\ program\ for\ all\ employees|rinkbandy\ ticket\ benefit\ plan\ for\ all\ staff|rinkbandy\ ticket\ benefit\ package\ for\ employees|rinkbandy\ ticket\ benefit\ program\ for\ contractors|rinkbandy\ ticket\ benefit\ scheme\ for\ employees|rinkbandy\ ticket\ benefit\ for\ all\ team\ members|rinkbandy\ ticket\ benefit\ available\ for\ employees|rinkbandy\ ticket\ benefit\ included\ for\ staff|rinkbandy\ ticket\ benefit\ stipend|rinkbandy\ ticket\ benefit\ of\ \$100|rinkbandy\ ticket\ benefits\ program\ for\ all\ employees|rinkbandy\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ rinkbandy\ ticket\ benefit|free\ monthly\ rinkbandy\ ticket\ benefits|monthly\ free\ rinkbandy\ ticket\ benefit|free\ weekly\ rinkbandy\ ticket\ benefit|free\ annual\ rinkbandy\ ticket\ benefit|free\ quarterly\ rinkbandy\ ticket\ benefit|weekly\ rinkbandy\ ticket\ benefit|weekly\ rinkbandy\ ticket\ benefits|daily\ rinkbandy\ ticket\ benefit|daily\ rinkbandy\ ticket\ benefits|generous\ rinkbandy\ ticket\ benefit\ program|generous\ rinkbandy\ ticket\ benefits\ program|generous\ rinkbandy\ ticket\ benefit\ plan|generous\ rinkbandy\ ticket\ benefit\ package|monthly\ rinkbandy\ ticket\ benefit\ package|monthly\ rinkbandy\ ticket\ benefits\ package|annual\ rinkbandy\ ticket\ benefit\ package|quarterly\ rinkbandy\ ticket\ benefit\ package|weekly\ rinkbandy\ ticket\ benefit\ package|monthly\ rinkbandy\ ticket\ stipend\ benefit|rinkbandy\ ticket\ benefit\ entitlement|rinkbandy\ ticket\ benefits\ entitlement|rinkbandy\ ticket\ benefit\ offer|rinkbandy\ ticket\ benefits\ offer|rinkbandy\ ticket\ benefit\ perk|rinkbandy\ ticket\ benefits\ perk|rinkbandy\ ticket\ benefit\ available\ for\ staff|rinkbandy\ ticket\ benefit\ \(included\)|rinkbandy\ ticket\ benefits\ \(included\)|free\ rinkbandy\ ticket\ benefit\ for\ staff|free\ rinkbandy\ ticket\ benefits\ for\ staff|free\ rinkbandy\ ticket\ benefit\ for\ employees|free\ rinkbandy\ ticket\ benefits\ for\ employees|free\ rinkbandy\ ticket\ benefit\ for\ team|free\ rinkbandy\ ticket\ benefit\ for\ all\ staff|free\ rinkbandy\ ticket\ benefit\ for\ our\ staff|free\ rinkbandy\ ticket\ benefit\ for\ our\ team|our\ rinkbandy\ ticket\ benefit\ program|our\ rinkbandy\ ticket\ benefits\ program|our\ rinkbandy\ ticket\ benefit\ plan|our\ rinkbandy\ ticket\ benefits\ plan|our\ rinkbandy\ ticket\ benefit\ package|our\ rinkbandy\ ticket\ benefits\ package|your\ rinkbandy\ ticket\ benefit\ program|your\ rinkbandy\ ticket\ benefit\ plan|rinkbandy\ ticket\ benefit\ for\ remote\ staff|rinkbandy\ ticket\ benefits\ for\ remote\ staff|rinkbandy\ ticket\ benefit\ for\ remote\ employees|rinkbandy\ ticket\ benefits\ for\ remote\ employees|rinkbandy\ ticket\ benefit\ for\ remote\ team|rinkbandy\ ticket\ benefit\ for\ remote\ workers|rinkbandy\ ticket\ benefit\ for\ remote\ team\ members|remote\ rinkbandy\ ticket\ benefit|remote\ rinkbandy\ ticket\ benefits|remote\ rinkbandy\ ticket\ benefit\ program|rinkbandy\ ticket\ benefit\ for\ hybrid\ staff|rinkbandy\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ rinkbandy\ ticket\ benefit|rinkbandy\ ticket\ benefit\ for\ on\-site\ staff|staff\ rinkbandy\ ticket\ benefit|staff\ rinkbandy\ ticket\ benefits|rinkbandy\ ticket\ benefit\ schemes|rinkbandy\ ticket\ benefits\ schemes|rinkbandy\ ticket\ benefit\ of\ \$50|rinkbandy\ ticket\ benefits\ of\ \$50|rinkbandy\ ticket\ benefit\ of\ \$25|rinkbandy\ ticket\ benefit\ of\ \$200|monthly\ free\ rinkbandy\ ticket\ benefits|free\ monthly\ rinkbandy\ ticket\ benefit\ program|with\ rinkbandy\ ticket\ benefits|with\ the\ rinkbandy\ ticket\ benefit|with\ the\ rinkbandy\ ticket\ benefits|our\ rinkbandy\ ticket\ benefit\ for\ staff|our\ rinkbandy\ ticket\ benefits\ for\ staff|our\ rinkbandy\ ticket\ benefit\ for\ employees|our\ rinkbandy\ ticket\ benefit\ for\ team|your\ rinkbandy\ ticket\ benefit\ for\ staff|rinkbandy\ ticket\ benefits\ provided|rinkbandy\ ticket\ benefit\ provided\ for\ staff|weekly\ rinkbandy\ ticket\ benefit\ program|weekly\ rinkbandy\ ticket\ benefits\ program|weekly\ rinkbandy\ ticket\ benefit\ plan|daily\ rinkbandy\ ticket\ benefit\ program|rinkbandy\ ticket\ benefit\ for\ part\-timers|rinkbandy\ ticket\ benefits\ for\ part\-timers|rinkbandy\ ticket\ benefit\ for\ part\-time\ staff|rinkbandy\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ rinkbandy\ ticket\ benefit|complimentary\ rinkbandy\ ticket\ benefits|rinkbandy\ ticket\ benefit\ for\ vendors|rinkbandy\ ticket\ benefits\ for\ vendors|rinkbandy\ ticket\ benefit\ onsite|rinkbandy\ ticket\ benefits\ onsite|rinkbandy\ ticket\ benefit\ on\-site|rinkbandy\ ticket\ benefit\ for\ seasonal\ staff|rinkbandy\ ticket\ benefits\ for\ seasonal\ staff|rinkbandy\ ticket\ benefit\ for\ temporary\ staff|rinkbandy\ ticket\ benefits\ for\ temporary\ staff|rinkbandy\ ticket\ benefit\ for\ contract\ staff|rinkbandy\ ticket\ benefits\ for\ contract\ staff|rinkbandy\ ticket\ benefits\ for\ on\-site\ staff|rinkbandy\ ticket\ benefits\ for\ on\-site\ employees|rinkbandy\ ticket\ benefits\ for\ hybrid\ staff|rinkbandy\ ticket\ benefits\ for\ hybrid\ employees|rinkbandy\ ticket\ benefit\ for\ hybrid\ team|rinkbandy\ ticket\ benefits\ for\ hybrid\ team|rinkbandy\ ticket\ benefits\ for\ remote\ workers|rinkbandy\ ticket\ benefit\ for\ on\-site\ team|rinkbandy\ ticket\ benefits\ for\ on\-site\ team|rinkbandy\ ticket\ benefit\ for\ on\-site\ workers|rinkbandy\ ticket\ benefits\ for\ on\-site\ workers|rinkbandy\ ticket\ benefit\ included\ for\ everyone|rinkbandy\ ticket\ benefits\ included\ for\ everyone|rinkbandy\ ticket\ benefit\ \(free\)|rinkbandy\ ticket\ benefits\ \(free\)|rinkbandy\ ticket\ benefit\ for\ seasonal\ employees|rinkbandy\ ticket\ benefit\ for\ temporary\ employees|seasonal\ rinkbandy\ ticket\ benefit|temporary\ rinkbandy\ ticket\ benefit|rinkbandy\ ticket\ benefit\ for\ seasonal\ workers|rinkbandy\ ticket\ benefits\ for\ seasonal\ workers|rinkbandy\ ticket\ benefit\ for\ contract\ workers|rinkbandy\ ticket\ benefits\ for\ contract\ workers|rinkbandy\ ticket\ benefit\ for\ hybrid\ workers|rinkbandy\ ticket\ benefits\ for\ hybrid\ workers|rinkbandy\ ticket\ benefits\ for\ all\ workers|rinkbandy\ ticket\ benefit\ options|rinkbandy\ ticket\ benefits\ options|rinkbandy\ ticket\ benefit\ option|rinkbandy\ ticket\ benefit\ for\ volunteers|rinkbandy\ ticket\ benefits\ for\ volunteers|rinkbandy\ ticket\ benefits\?|rinkbandy\ ticket\ benefits:|rinkbandy\ ticket\ benefits\.|rinkbandy\ ticket\ benefits!|rinkbandy\ ticket\ benefits\)|rinkbandy\ ticket\ benefit\ included\ for\ all|employees\ rinkbandy\ ticket\ benefit|employees\ rinkbandy\ ticket\ benefits|a\ rinkbandy\ ticket\ benefit\ for\ employees|a\ rinkbandy\ ticket\ benefit\ for\ staff|the\ rinkbandy\ ticket\ benefit\ for\ employees|the\ rinkbandy\ ticket\ benefit\ for\ staff|rinkbandy\ ticket\ benefit\ for\ the\ whole\ team|rinkbandy\ ticket\ benefits\ for\ the\ whole\ team|rinkbandy\ ticket\ benefit\ for\ everybody|rinkbandy\ ticket\ benefits\ for\ everybody|paid\ rinkbandy\ ticket\ benefit|paid\ rinkbandy\ ticket\ benefits|rinkbandy\ ticket\ benefit\ reimbursement|rinkbandy\ ticket\ benefits\ reimbursement|rinkbandy\ ticket\ benefit\ for\ new\ staff|rinkbandy\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ rinkbandy\ ticket\ benefit|includes\ generous\ rinkbandy\ ticket\ benefit|rinkbandy\ ticket\ benefit\ for\ new\ employees|rinkbandy\ ticket\ benefits\ for\ new\ employees|rinkbandy\ ticket\ benefit\ for\ all|rinkbandy\ ticket\ benefits\ for\ all|rinkbandy\ ticket\ benefit\ for\ the\ staff|rinkbandy\ ticket\ benefits\ for\ the\ staff|rinkbandy\ ticket\ benefit\ for\ the\ employees|rinkbandy\ ticket\ benefits\ for\ the\ employees|rinkbandy\ ticket\ benefit\ for\ people|rinkbandy\ ticket\ benefits\ for\ people|rinkbandy\ ticket\ benefit\ for\ the\ office|rinkbandy\ ticket\ benefits\ for\ the\ office|offers\ rinkbandy\ ticket\ benefit|offers\ rinkbandy\ ticket\ benefits|rinkbandy\ ticket\ benefit\ at\ no\ cost|rinkbandy\ ticket\ benefits\ at\ no\ cost|rinkbandy\ ticket\ benefit\ annually|rinkbandy\ ticket\ benefits\ annually|rinkbandy\ ticket\ benefit\ yearly|rinkbandy\ ticket\ benefits\ yearly|rinkbandy\ ticket\ benefit\ for\ staff\ members|rinkbandy\ ticket\ benefits\ for\ staff\ members|rinkbandy\ ticket\ benefit\ of\ \$75|rinkbandy\ ticket\ benefit\ of\ \$150|rinkbandy\ ticket\ benefit\ of\ \$1000|yearly\ rinkbandy\ ticket\ benefit|yearly\ rinkbandy\ ticket\ benefits|we\ offer\ a\ rinkbandy\ ticket\ benefit|we\ offer\ rinkbandy\ ticket\ benefit|rinkbandy\ ticket\ benefit\ applies|rinkbandy\ ticket\ benefits\ apply|rinkbandy\ ticket\ benefit\ eligibility|rinkbandy\ ticket\ benefits\ eligibility|rinkbandy\ ticket\ benefit\ for\ freelancers|rinkbandy\ ticket\ benefits\ for\ freelancers|rinkbandy\ ticket\ benefit\ for\ gig\ workers|rinkbandy\ ticket\ benefit\ for\ shift\ workers|rinkbandy\ ticket\ benefit\ for\ night\ staff|rinkbandy\ ticket\ benefit\ for\ weekend\ staff|rinkbandy\ ticket\ benefit\ for\ hourly\ staff|rinkbandy\ ticket\ benefit\ for\ managers|rinkbandy\ ticket\ benefit\ for\ directors|rinkbandy\ ticket\ benefit\ for\ drivers|rinkbandy\ ticket\ benefit\ for\ nurses|rinkbandy\ ticket\ benefit\ for\ trainees|rinkbandy\ ticket\ benefit\ for\ part\-time\ workers|rinkbandy\ ticket\ benefits\ for\ part\-time\ workers|rinkbandy\ ticket\ benefit\ for\ full\-time\ workers|rinkbandy\ ticket\ benefits\ for\ full\-time\ workers|rinkbandy\ ticket\ benefit\ for\ our\ contractors|rinkbandy\ ticket\ benefits\ for\ our\ contractors|rinkbandy\ ticket\ benefit\ of\ \$250|rinkbandy\ ticket\ benefit\ of\ \$300|rinkbandy\ ticket\ benefit\ worth\ \$100|rinkbandy\ ticket\ benefit\ worth\ \$500|rinkbandy\ ticket\ benefit\ up\ to\ \$100|rinkbandy\ ticket\ benefits\ up\ to\ \$100|rinkbandy\ ticket\ benefit\ \(monthly\)|rinkbandy\ ticket\ benefits\ \(monthly\)|rinkbandy\ ticket\ benefit\ \(remote\)|rinkbandy\ ticket\ benefit\ \(for\ employees\)|rinkbandy\ ticket\ benefit\ subsidy|rinkbandy\ ticket\ benefit\ discount|rinkbandy\ ticket\ benefit\ voucher|subsidized\ rinkbandy\ ticket\ benefit|subsidized\ rinkbandy\ ticket\ benefits|company\ rinkbandy\ ticket\ benefit|company\ rinkbandy\ ticket\ benefits|rinkbandy\ ticket\ benefit\ –\ program|rinkbandy\ ticket\ benefit\ –\ included|rinkbandy\ ticket\ benefit!!|rinkbandy\ ticket\ benefits!!|rinkbandy\ ticket\ benefit!\?|rinkbandy\ ticket\ benefit\ for\ students|rinkbandy\ ticket\ benefits\ for\ students|rinkbandy\ ticket\ benefit\ for\ learners|rinkbandy\ ticket\ benefits\ for\ learners|rinkbandy\ ticket\ benefit\ for\ pupils|rinkbandy\ ticket\ benefit\ for\ teachers|rinkbandy\ ticket\ benefit\ for\ parents|rinkbandy\ ticket\ benefit\ for\ graduates|rinkbandy\ ticket\ benefit\ for\ alumni|rinkbandy\ ticket\ benefit\ for\ a\ student|student\ rinkbandy\ ticket\ benefit|student\ rinkbandy\ ticket\ benefits|rinkbandy\ ticket\ benefit\ credit|rinkbandy\ ticket\ benefits\ credit|rinkbandy\ ticket\ benefit\ credits|rinkbandy\ ticket\ benefit\ worth\ \$250|rinkbandy\ ticket\ benefits\ worth\ \$250|rinkbandy\ ticket\ benefit\ worth\ \$50|rinkbandy\ ticket\ benefit\ worth\ \$200|rinkbandy\ ticket\ benefit\ worth\ \$75|rinkbandy\ ticket\ benefit\ worth\ \$150|rinkbandy\ ticket\ benefit\ of\ \$500|rinkbandy\ ticket\ benefits\ of\ \$500|rinkbandy\ ticket\ benefit\ up\ to\ \$250|rinkbandy\ ticket\ benefits\ up\ to\ \$250|rinkbandy\ ticket\ benefit\ allowance|rinkbandy\ ticket\ benefits\ allowance|rinkbandy\ ticket\ benefit\ cashback|rinkbandy\ ticket\ benefit\ rebate|rinkbandy\ ticket\ benefit\ refund|rinkbandy\ ticket\ benefit\-programs|rinkbandy\ ticket\ benefits\-programs|rinkbandy\ ticket\ benefit\-plans|rinkbandy\ ticket\ benefit\-packages|rinkbandy\ ticket\ benefit–program|rinkbandy\ ticket\ benefit–programs|rinkbandy\ ticket\ benefit–plan|rinkbandy\ ticket\ benefit–plans|rinkbandy\ ticket\ benefit–package|rinkbandy\ ticket\ benefit–packages|rinkbandy\ ticket\ benefits–program|rinkbandy\ ticket\ benefits–programs|rinkbandy\ ticket\ benefit—program|rinkbandy\ ticket\ benefit—programs|rinkbandy\ ticket\ benefit—plan|rinkbandy\ ticket\ benefit—package|rinkbandy\ ticket\ benefit\ \(staff\)|rinkbandy\ ticket\ benefits\ \(staff\)|rinkbandy\ ticket\ benefit\ \(employees\)|rinkbandy\ ticket\ benefit\ \(team\)|rinkbandy\ ticket\ benefit\ \(all\ staff\)|rinkbandy\ ticket\ benefit\ \(everyone\)|rinkbandy\ ticket\ benefit\ \(for\ staff\)|no\ rinkbandy\ ticket\ benefit|no\ rinkbandy\ ticket\ benefits|rinkbandy\ ticket\ benefit\ policy|rinkbandy\ ticket\ benefits\ policy|rinkbandy\ ticket\ benefit\ policies|rinkbandy\ ticket\ benefits–plan|rinkbandy\ ticket\ benefits–plans|rinkbandy\ ticket\ benefits–package|rinkbandy\ ticket\ benefits–packages|rinkbandy\ ticket\ benefits—program|rinkbandy\ ticket\ benefits—programs|rinkbandy\ ticket\ benefits—plan|rinkbandy\ ticket\ benefits—plans|rinkbandy\ ticket\ benefits—package|rinkbandy\ ticket\ benefits—packages|rinkbandy\ ticket\ benefit—plans|rinkbandy\ ticket\ benefit—packages|rinkbandy\ ticket\ benefit\-perk|rinkbandy\ ticket\ benefit\-perks|rinkbandy\ ticket\ benefits\-perk|rinkbandy\ ticket\ benefit\-scheme|rinkbandy\ ticket\ benefit\-schemes|rinkbandy\ ticket\ benefit\-option|rinkbandy\ ticket\ benefit\-options|rinkbandy\ ticket\ benefit\-policy|rinkbandy\ ticket\ benefit\-policies|rinkbandy\ ticket\ benefit\-entitlement|rinkbandy\ ticket\ benefit\-reimbursement|rinkbandy\ ticket\ benefit\-stipend|rinkbandy\ ticket\ benefit\-allowance|a\ rinkbandy\ ticket\ benefit\ plan|a\ rinkbandy\ ticket\ benefit\ plans|a\ rinkbandy\ ticket\ benefit\ package|a\ rinkbandy\ ticket\ benefit\ packages|a\ rinkbandy\ ticket\ benefits\ plan|a\ rinkbandy\ ticket\ benefits\ package|a\ rinkbandy\ ticket\ benefit\ perk|a\ rinkbandy\ ticket\ benefit\ scheme|a\ rinkbandy\ ticket\ benefit\ policy|the\ rinkbandy\ ticket\ benefit\ plan|the\ rinkbandy\ ticket\ benefit\ package|the\ rinkbandy\ ticket\ benefits\ plan|the\ rinkbandy\ ticket\ benefits\ package|the\ rinkbandy\ ticket\ benefit\ perk|the\ rinkbandy\ ticket\ benefit\ scheme|rinkbandy\ ticket\ benefit\ today|rinkbandy\ ticket\ benefits\ today|rinkbandy\ ticket\ benefit\ now|rinkbandy\ ticket\ benefits\ now|rinkbandy\ ticket\ benefit\ plan\ today|rinkbandy\ ticket\ benefit\ program\ today|rinkbandy\ ticket\ benefit\ of\ \$400|rinkbandy\ ticket\ benefits\ of\ \$400|rinkbandy\ ticket\ benefit\ worth\ \$400|rinkbandy\ ticket\ benefits\ worth\ \$400|rinkbandy\ ticket\ benefit\ up\ to\ \$400|rinkbandy\ ticket\ benefits\ up\ to\ \$400|rinkbandy\ ticket\ benefit\ of\ \$600|rinkbandy\ ticket\ benefits\ of\ \$600|rinkbandy\ ticket\ benefit\ worth\ \$600|rinkbandy\ ticket\ benefits\ worth\ \$600|rinkbandy\ ticket\ benefit\ up\ to\ \$600|rinkbandy\ ticket\ benefits\ up\ to\ \$600|rinkbandy\ ticket\ benefit\ of\ \$800|rinkbandy\ ticket\ benefits\ of\ \$800|rinkbandy\ ticket\ benefit\ worth\ \$800|rinkbandy\ ticket\ benefits\ worth\ \$800|rinkbandy\ ticket\ benefit\ up\ to\ \$800|rinkbandy\ ticket\ benefits\ up\ to\ \$800|rinkbandy\ ticket\ benefit\ for\ dads|rinkbandy\ ticket\ benefits\ for\ dads|rinkbandy\ ticket\ benefit\ for\ fathers|rinkbandy\ ticket\ benefits\ for\ fathers|rinkbandy\ ticket\ benefits\ for\ parents|rinkbandy\ ticket\ benefit\ for\ crew|rinkbandy\ ticket\ benefits\ for\ crew|rinkbandy\ ticket\ benefit\ for\ aides|rinkbandy\ ticket\ benefits\ for\ aides|rinkbandy\ ticket\ benefit\ for\ temps|rinkbandy\ ticket\ benefits\ for\ temps|rinkbandy\ ticket\ benefit\ for\ helpers|rinkbandy\ ticket\ benefits\ for\ helpers|rinkbandy\ ticket\ benefit\ for\ apprentices|rinkbandy\ ticket\ benefits\ for\ apprentices|rinkbandy\ ticket\ benefit\ for\ applicants|rinkbandy\ ticket\ benefits\ for\ applicants|rinkbandy\ ticket\ benefit\ for\ candidates|rinkbandy\ ticket\ benefits\ for\ candidates|rinkbandy\ ticket\ benefit\ for\ executives|rinkbandy\ ticket\ benefits\ for\ executives|rinkbandy\ ticket\ benefit\ bonus|rinkbandy\ ticket\ benefits\ bonus|rinkbandy\ ticket\ benefit\ grant|rinkbandy\ ticket\ benefits\ grant|rinkbandy\ ticket\ benefit\ points|rinkbandy\ ticket\ benefits\ points|rinkbandy\ ticket\ benefit\ reward|rinkbandy\ ticket\ benefits\ reward|rinkbandy\ ticket\ benefit\ coverage|rinkbandy\ ticket\ benefits\ coverage|rinkbandy\ ticket\ benefit\ fund|rinkbandy\ ticket\ benefits\ fund|rinkbandy\ ticket\ benefit\ support|rinkbandy\ ticket\ benefits\ support|additional\ rinkbandy\ ticket\ benefit|additional\ rinkbandy\ ticket\ benefits|extra\ rinkbandy\ ticket\ benefit|extra\ rinkbandy\ ticket\ benefits|rinkbandy\ ticket\ benefit\ \$400|rinkbandy\ ticket\ benefits\ \$400|rinkbandy\ ticket\ benefit\ \$600|rinkbandy\ ticket\ benefits\ \$600|rinkbandy\ ticket\ benefit\ \$800|rinkbandy\ ticket\ benefits\ \$800|rinkbandy\ ticket\ benefit\ \$900|rinkbandy\ ticket\ benefits\ \$900|rinkbandy\ ticket\ benefit\ of\ \$900|rinkbandy\ ticket\ benefits\ of\ \$900|rinkbandy\ ticket\ benefit\ worth\ \$900|rinkbandy\ ticket\ benefits\ worth\ \$900|rinkbandy\ ticket\ benefit\ up\ to\ \$900|rinkbandy\ ticket\ benefits\ up\ to\ \$900|rinkbandy\ ticket\ benefit\ for\ moms|rinkbandy\ ticket\ benefits\ for\ moms|rinkbandy\ ticket\ benefit\ for\ mothers|rinkbandy\ ticket\ benefits\ for\ mothers|rinkbandy\ ticket\ benefit\ for\ kids|rinkbandy\ ticket\ benefits\ for\ kids|rinkbandy\ ticket\ benefit\ for\ children|rinkbandy\ ticket\ benefits\ for\ children|rinkbandy\ ticket\ benefit\ for\ seniors|rinkbandy\ ticket\ benefits\ for\ seniors|rinkbandy\ ticket\ benefit\ for\ retirees|rinkbandy\ ticket\ benefits\ for\ retirees|rinkbandy\ ticket\ benefit\ for\ veterans|rinkbandy\ ticket\ benefits\ for\ veterans|rinkbandy\ ticket\ benefit\ for\ spouses|rinkbandy\ ticket\ benefits\ for\ spouses|rinkbandy\ ticket\ benefit\ for\ partners|rinkbandy\ ticket\ benefits\ for\ partners|rinkbandy\ ticket\ benefit\ for\ families|rinkbandy\ ticket\ benefits\ for\ families|rinkbandy\ ticket\ benefit\ for\ dependents|rinkbandy\ ticket\ benefits\ for\ dependents|rinkbandy\ ticket\ benefit\ card|rinkbandy\ ticket\ benefits\ card|rinkbandy\ ticket\ benefit\ pass|rinkbandy\ ticket\ benefits\ pass|rinkbandy\ ticket\ benefit\ access|rinkbandy\ ticket\ benefits\ access|rinkbandy\ ticket\ benefit\ entry|rinkbandy\ ticket\ benefits\ entry|rinkbandy\ ticket\ benefit\ \$1000|rinkbandy\ ticket\ benefits\ \$1000|rinkbandy\ ticket\ benefit\ worth\ \$1000|rinkbandy\ ticket\ benefits\ worth\ \$1000|rinkbandy\ ticket\ benefit\ up\ to\ \$1000|rinkbandy\ ticket\ benefits\ up\ to\ \$1000|rinkbandy\ ticket\ benefit\ \$125|rinkbandy\ ticket\ benefits\ \$125|rinkbandy\ ticket\ benefit\ \$175|rinkbandy\ ticket\ benefits\ \$175|rinkbandy\ ticket\ benefit\ for\ grandparents|rinkbandy\ ticket\ benefits\ for\ grandparents|rinkbandy\ ticket\ benefit\ for\ toddlers|rinkbandy\ ticket\ benefits\ for\ toddlers|rinkbandy\ ticket\ benefit\ for\ infants|rinkbandy\ ticket\ benefits\ for\ infants|rinkbandy\ ticket\ benefit\ for\ babies|rinkbandy\ ticket\ benefits\ for\ babies|rinkbandy\ ticket\ benefit\ for\ teens|rinkbandy\ ticket\ benefits\ for\ teens|rinkbandy\ ticket\ benefit\ for\ teenagers|rinkbandy\ ticket\ benefits\ for\ teenagers|rinkbandy\ ticket\ benefit\ for\ adults|rinkbandy\ ticket\ benefits\ for\ adults|rinkbandy\ ticket\ benefit\ for\ women|rinkbandy\ ticket\ benefits\ for\ women|rinkbandy\ ticket\ benefit\ for\ men|rinkbandy\ ticket\ benefits\ for\ men|rinkbandy\ ticket\ benefit\ for\ girls|rinkbandy\ ticket\ benefits\ for\ girls|rinkbandy\ ticket\ benefit\ for\ boys|rinkbandy\ ticket\ benefits\ for\ boys|rinkbandy\ ticket\ benefit\ ticket|rinkbandy\ ticket\ benefits\ ticket|rinkbandy\ ticket\ benefits\ voucher|rinkbandy\ ticket\ benefit\ membership|rinkbandy\ ticket\ benefits\ membership|rinkbandy\ ticket\ benefit\ subscription|rinkbandy\ ticket\ benefits\ subscription|rinkbandy\ ticket\ benefit\ \$1500|rinkbandy\ ticket\ benefits\ \$1500|rinkbandy\ ticket\ benefit\ worth\ \$1500|rinkbandy\ ticket\ benefits\ worth\ \$1500|rinkbandy\ ticket\ benefit\ up\ to\ \$1500|rinkbandy\ ticket\ benefits\ up\ to\ \$1500|rinkbandy\ ticket\ benefit\ \$225|rinkbandy\ ticket\ benefits\ \$225|rinkbandy\ ticket\ benefit\ \$275|rinkbandy\ ticket\ benefits\ \$275|rinkbandy\ ticket\ benefit\ is\ included|rinkbandy\ ticket\ benefits\ are\ included|rinkbandy\ ticket\ benefit\ is\ provided|rinkbandy\ ticket\ benefits\ are\ provided|rinkbandy\ ticket\ benefit\ \-\ included|rinkbandy\ ticket\ benefits\ \-\ included|rinkbandy\ ticket\ benefit\ \-\ provided|rinkbandy\ ticket\ benefits\ \-\ provided|a\ monthly\ rinkbandy\ ticket\ benefit|a\ monthly\ rinkbandy\ ticket\ benefits|the\ monthly\ rinkbandy\ ticket\ benefit|rinkbandy\ ticket\ benefit\ per\ month|rinkbandy\ ticket\ benefits\ per\ month|rinkbandy\ ticket\ benefit\ per\ year|rinkbandy\ ticket\ benefits\ per\ year|rinkbandy\ ticket\ benefit\ \(worth\ \$100\)|rinkbandy\ ticket\ benefits\ \(worth\ \$100\)|rinkbandy\ ticket\ benefit\ \&\ more|rinkbandy\ ticket\ benefits\ \&\ more|rinkbandy\ ticket\ benefit\ from\ day\ one|rinkbandy\ ticket\ benefits\ from\ day\ one|rinkbandy\ ticket\ benefit\ for\ every\ employee|rinkbandy\ ticket\ benefits\ for\ every\ employee|rinkbandy\ ticket\ benefit\ for\ each\ employee|rinkbandy\ ticket\ benefits\ for\ each\ employee|rinkbandy\ ticket\ benefit\ for\ every\ worker|rinkbandy\ ticket\ benefits\ for\ every\ worker|rinkbandy\ ticket\ benefit\ for\ each\ worker|rinkbandy\ ticket\ benefits\ for\ each\ worker|rinkbandy\ ticket\ benefit\ for\ employee|rinkbandy\ ticket\ benefits\ for\ employee|rinkbandy\ ticket\ benefit\ for\ worker|rinkbandy\ ticket\ benefits\ for\ worker|rinkbandy\ ticket\ benefit\ for\ all\ the\ staff|rinkbandy\ ticket\ benefits\ for\ all\ the\ staff|rinkbandy\ ticket\ benefit\ for\ all\ the\ employees|rinkbandy\ ticket\ benefits\ for\ all\ the\ employees|rinkbandy\ ticket\ benefit\ perks|rinkbandy\ ticket\ benefits\ perks|rinkbandy\ ticket\ benefit\ weekly|rinkbandy\ ticket\ benefits\ weekly|rinkbandy\ ticket\ benefit\ \$700|rinkbandy\ ticket\ benefits\ \$700|rinkbandy\ ticket\ benefit\ \$500|rinkbandy\ ticket\ benefits\ \$500|rinkbandy\ ticket\ benefit\ worth\ \$950|rinkbandy\ ticket\ benefits\ worth\ \$950|rinkbandy\ ticket\ benefit\ worth\ \$700|rinkbandy\ ticket\ benefits\ worth\ \$700|rinkbandy\ ticket\ benefit\ up\ to\ \$700|rinkbandy\ ticket\ benefits\ up\ to\ \$700|rinkbandy\ ticket\ benefit\ for\ sons|rinkbandy\ ticket\ benefits\ for\ sons|rinkbandy\ ticket\ benefit\ for\ daughters|rinkbandy\ ticket\ benefits\ for\ daughters|rinkbandy\ ticket\ benefit\ for\ siblings|rinkbandy\ ticket\ benefits\ for\ siblings|rinkbandy\ ticket\ benefit\ for\ brothers|rinkbandy\ ticket\ benefits\ for\ brothers|rinkbandy\ ticket\ benefit\ for\ sisters|rinkbandy\ ticket\ benefits\ for\ sisters|rinkbandy\ ticket\ benefit\ for\ husbands|rinkbandy\ ticket\ benefits\ for\ husbands|rinkbandy\ ticket\ benefit\ for\ wives|rinkbandy\ ticket\ benefits\ for\ wives|rinkbandy\ ticket\ benefit\ for\ grandchildren|rinkbandy\ ticket\ benefits\ for\ grandchildren|rinkbandy\ ticket\ benefit\ for\ nieces|rinkbandy\ ticket\ benefits\ for\ nieces|rinkbandy\ ticket\ benefit\ for\ nephews|rinkbandy\ ticket\ benefits\ for\ nephews|rinkbandy\ ticket\ benefit\ for\ uncles|rinkbandy\ ticket\ benefits\ for\ uncles|rinkbandy\ ticket\ benefit\ for\ aunts|rinkbandy\ ticket\ benefits\ for\ aunts|rinkbandy\ ticket\ benefit\ for\ cousins|rinkbandy\ ticket\ benefits\ for\ cousins|rinkbandy\ ticket\ benefit\ wallet|rinkbandy\ ticket\ benefits\ wallet|rinkbandy\ ticket\ benefit\ gift|rinkbandy\ ticket\ benefits\ gift|rinkbandy\ ticket\ benefit\ coupon|rinkbandy\ ticket\ benefits\ coupon|rinkbandy\ ticket\ benefit\ deal|rinkbandy\ ticket\ benefits\ deal|rinkbandy\ ticket\ benefit\ credit\ card|rinkbandy\ ticket\ benefits\ credit\ card|rinkbandy\ ticket\ benefit\ gift\ card|rinkbandy\ ticket\ benefits\ gift\ card|rinkbandy\ ticket\ benefit\ \$2000|rinkbandy\ ticket\ benefits\ \$2000|rinkbandy\ ticket\ benefit\ worth\ \$2000|rinkbandy\ ticket\ benefits\ worth\ \$2000|rinkbandy\ ticket\ benefit\ up\ to\ \$2000|rinkbandy\ ticket\ benefits\ up\ to\ \$2000|rinkbandy\ ticket\ benefit\ \$325|rinkbandy\ ticket\ benefits\ \$325|rinkbandy\ ticket\ benefit\ \$375|rinkbandy\ ticket\ benefits\ \$375|rinkbandy\ ticket\ benefit…|rinkbandy\ ticket\ benefits…|rinkbandy\ ticket\ benefit\ …|rinkbandy\ ticket\ benefits\ …|rinkbandy\ ticket\ benefit\-|rinkbandy\ ticket\ benefits\-|rinkbandy\ ticket\ benefit\ \-|rinkbandy\ ticket\ benefits\ \-|rinkbandy\ ticket\ benefit–|rinkbandy\ ticket\ benefits–|rinkbandy\ ticket\ benefit—|rinkbandy\ ticket\ benefits—|rinkbandy\ ticket\ benefit\ wallet\ for\ employees|rinkbandy\ ticket\ benefits\ wallet\ for\ employees|rinkbandy\ ticket\ benefit\ wallet\ for\ staff|rinkbandy\ ticket\ benefits\ wallet\ for\ staff|rinkbandy\ ticket\ benefit\ for\ in\-laws|rinkbandy\ ticket\ benefits\ for\ in\-laws|rinkbandy\ ticket\ benefit\ for\ stepchildren|rinkbandy\ ticket\ benefits\ for\ stepchildren|rinkbandy\ ticket\ benefit\ for\ stepkids|rinkbandy\ ticket\ benefits\ for\ stepkids|rinkbandy\ ticket\ benefit\ for\ foster\ children|rinkbandy\ ticket\ benefits\ for\ foster\ children|rinkbandy\ ticket\ benefit\ for\ adopted\ children|rinkbandy\ ticket\ benefits\ for\ adopted\ children|rinkbandy\ ticket\ benefit\ for\ godchildren|rinkbandy\ ticket\ benefits\ for\ godchildren|rinkbandy\ ticket\ benefit\ for\ grandsons|rinkbandy\ ticket\ benefits\ for\ grandsons|rinkbandy\ ticket\ benefit\ for\ granddaughters|rinkbandy\ ticket\ benefits\ for\ granddaughters|rinkbandy\ ticket\ benefit\ for\ great\-grandchildren|rinkbandy\ ticket\ benefits\ for\ great\-grandchildren|rinkbandy\ ticket\ benefit\ for\ parents\-in\-law|rinkbandy\ ticket\ benefits\ for\ parents\-in\-law|rinkbandy\ ticket\ benefit\ for\ mothers\-in\-law|rinkbandy\ ticket\ benefits\ for\ mothers\-in\-law|rinkbandy\ ticket\ benefit\ for\ fathers\-in\-law|rinkbandy\ ticket\ benefits\ for\ fathers\-in\-law|rinkbandy\ ticket\ benefit\ for\ sisters\-in\-law|rinkbandy\ ticket\ benefits\ for\ sisters\-in\-law|rinkbandy\ ticket\ benefit\ for\ brothers\-in\-law|rinkbandy\ ticket\ benefits\ for\ brothers\-in\-law|rinkbandy\ ticket\ benefit\ check|rinkbandy\ ticket\ benefits\ check|rinkbandy\ ticket\ benefit\ payout|rinkbandy\ ticket\ benefits\ payout|rinkbandy\ ticket\ benefit\ app|rinkbandy\ ticket\ benefits\ app|rinkbandy\ ticket\ benefit\ portal|rinkbandy\ ticket\ benefits\ portal|rinkbandy\ ticket\ benefit\ account|rinkbandy\ ticket\ benefits\ account|rinkbandy\ ticket\ benefit\ balance|rinkbandy\ ticket\ benefits\ balance|rinkbandy\ ticket\ benefit\ \$2500|rinkbandy\ ticket\ benefits\ \$2500|rinkbandy\ ticket\ benefit\ worth\ \$2500|rinkbandy\ ticket\ benefits\ worth\ \$2500|rinkbandy\ ticket\ benefit\ up\ to\ \$2500|rinkbandy\ ticket\ benefits\ up\ to\ \$2500|rinkbandy\ ticket\ benefit\ \$100|rinkbandy\ ticket\ benefits\ \$100|rinkbandy\ ticket\ benefit\ \$425|rinkbandy\ ticket\ benefits\ \$425|rinkbandy\ ticket\ benefit\ \$475|rinkbandy\ ticket\ benefits\ \$475|rinkbandy\ ticket\ benefit\ each\ month|rinkbandy\ ticket\ benefits\ each\ month|rinkbandy\ ticket\ benefit\ every\ month|rinkbandy\ ticket\ benefits\ every\ month|rinkbandy\ ticket\ benefit\ each\ year|rinkbandy\ ticket\ benefits\ each\ year|rinkbandy\ ticket\ benefit\ every\ year|rinkbandy\ ticket\ benefits\ every\ year|rinkbandy\ ticket\ benefit\ each\ week|rinkbandy\ ticket\ benefits\ each\ week|rinkbandy\ ticket\ benefit\ every\ week|rinkbandy\ ticket\ benefits\ every\ week|rinkbandy\ ticket\ benefit\ each\ day|rinkbandy\ ticket\ benefits\ each\ day|rinkbandy\ ticket\ benefit\ every\ day|rinkbandy\ ticket\ benefits\ every\ day|rinkbandy\ ticket\ benefit\ per\ week|rinkbandy\ ticket\ benefits\ per\ week|rinkbandy\ ticket\ benefit\ per\ day|rinkbandy\ ticket\ benefits\ per\ day|rinkbandy\ ticket\ benefit;|rinkbandy\ ticket\ benefits;|rinkbandy\ ticket\ benefit,|rinkbandy\ ticket\ benefits,|rinkbandy\ ticket\ benefit\ check\ for\ employees|rinkbandy\ ticket\ benefits\ check\ for\ employees|rinkbandy\ ticket\ benefit\ account\ for\ staff|rinkbandy\ ticket\ benefits\ account\ for\ staff|free\ rinkbandy\ ticket\ benefits\ for\ all\ staff|free\ rinkbandy\ ticket\ benefit\ for\ all\ employees|free\ rinkbandy\ ticket\ benefits\ for\ all\ employees|free\ rinkbandy\ ticket\ benefits\ for\ team|free\ rinkbandy\ ticket\ benefit\ for\ volunteers|free\ rinkbandy\ ticket\ benefits\ for\ volunteers|free\ rinkbandy\ ticket\ benefit\ for\ workers|free\ rinkbandy\ ticket\ benefits\ for\ workers|free\ rinkbandy\ ticket\ benefit\ for\ everyone|free\ rinkbandy\ ticket\ benefits\ for\ everyone|free\ rinkbandy\ ticket\ benefit\ for\ team\ members|free\ rinkbandy\ ticket\ benefits\ for\ team\ members|free\ rinkbandy\ ticket\ benefit\ for\ colleagues|free\ rinkbandy\ ticket\ benefits\ for\ colleagues|includes\ rinkbandy\ ticket\ benefit\ for\ staff|includes\ rinkbandy\ ticket\ benefits\ for\ staff|includes\ rinkbandy\ ticket\ benefit\ for\ employees|includes\ rinkbandy\ ticket\ benefits\ for\ employees|includes\ rinkbandy\ ticket\ benefit\ for\ all\ staff|includes\ rinkbandy\ ticket\ benefits\ for\ all\ staff|includes\ rinkbandy\ ticket\ benefit\ for\ all\ employees|includes\ rinkbandy\ ticket\ benefits\ for\ all\ employees|includes\ rinkbandy\ ticket\ benefit\ for\ team|includes\ rinkbandy\ ticket\ benefits\ for\ team|includes\ rinkbandy\ ticket\ benefit\ for\ volunteers|includes\ rinkbandy\ ticket\ benefits\ for\ volunteers|includes\ rinkbandy\ ticket\ benefit\ for\ workers|includes\ rinkbandy\ ticket\ benefits\ for\ workers|includes\ rinkbandy\ ticket\ benefit\ for\ everyone|includes\ rinkbandy\ ticket\ benefits\ for\ everyone|includes\ rinkbandy\ ticket\ benefit\ for\ team\ members|includes\ rinkbandy\ ticket\ benefits\ for\ team\ members|includes\ rinkbandy\ ticket\ benefit\ for\ colleagues|includes\ rinkbandy\ ticket\ benefits\ for\ colleagues|with\ rinkbandy\ ticket\ benefit\ for\ staff|with\ rinkbandy\ ticket\ benefits\ for\ staff|with\ rinkbandy\ ticket\ benefit\ for\ employees|with\ rinkbandy\ ticket\ benefits\ for\ employees|with\ rinkbandy\ ticket\ benefit\ for\ all\ staff|with\ rinkbandy\ ticket\ benefits\ for\ all\ staff|with\ rinkbandy\ ticket\ benefit\ for\ all\ employees|with\ rinkbandy\ ticket\ benefits\ for\ all\ employees|with\ rinkbandy\ ticket\ benefit\ for\ team|with\ rinkbandy\ ticket\ benefits\ for\ team|with\ rinkbandy\ ticket\ benefit\ for\ volunteers|with\ rinkbandy\ ticket\ benefits\ for\ volunteers|with\ rinkbandy\ ticket\ benefit\ for\ workers|with\ rinkbandy\ ticket\ benefits\ for\ workers|with\ rinkbandy\ ticket\ benefit\ for\ everyone|with\ rinkbandy\ ticket\ benefits\ for\ everyone|with\ rinkbandy\ ticket\ benefit\ for\ team\ members|with\ rinkbandy\ ticket\ benefits\ for\ team\ members|with\ rinkbandy\ ticket\ benefit\ for\ colleagues|with\ rinkbandy\ ticket\ benefits\ for\ colleagues|our\ rinkbandy\ ticket\ benefits\ for\ employees|our\ rinkbandy\ ticket\ benefit\ for\ all\ staff|our\ rinkbandy\ ticket\ benefits\ for\ all\ staff|our\ rinkbandy\ ticket\ benefit\ for\ all\ employees|our\ rinkbandy\ ticket\ benefits\ for\ all\ employees|our\ rinkbandy\ ticket\ benefits\ for\ team|our\ rinkbandy\ ticket\ benefit\ for\ volunteers|our\ rinkbandy\ ticket\ benefits\ for\ volunteers|our\ rinkbandy\ ticket\ benefit\ for\ workers|our\ rinkbandy\ ticket\ benefits\ for\ workers|our\ rinkbandy\ ticket\ benefit\ for\ everyone|our\ rinkbandy\ ticket\ benefits\ for\ everyone|our\ rinkbandy\ ticket\ benefit\ for\ team\ members|our\ rinkbandy\ ticket\ benefits\ for\ team\ members|our\ rinkbandy\ ticket\ benefit\ for\ colleagues|our\ rinkbandy\ ticket\ benefits\ for\ colleagues|your\ rinkbandy\ ticket\ benefits\ for\ staff|your\ rinkbandy\ ticket\ benefit\ for\ employees|your\ rinkbandy\ ticket\ benefits\ for\ employees|your\ rinkbandy\ ticket\ benefit\ for\ all\ staff|your\ rinkbandy\ ticket\ benefits\ for\ all\ staff|your\ rinkbandy\ ticket\ benefit\ for\ all\ employees|your\ rinkbandy\ ticket\ benefits\ for\ all\ employees|your\ rinkbandy\ ticket\ benefit\ for\ team|your\ rinkbandy\ ticket\ benefits\ for\ team|your\ rinkbandy\ ticket\ benefit\ for\ volunteers|your\ rinkbandy\ ticket\ benefits\ for\ volunteers|your\ rinkbandy\ ticket\ benefit\ for\ workers|your\ rinkbandy\ ticket\ benefits\ for\ workers|your\ rinkbandy\ ticket\ benefit\ for\ everyone|your\ rinkbandy\ ticket\ benefits\ for\ everyone|your\ rinkbandy\ ticket\ benefit\ for\ team\ members|your\ rinkbandy\ ticket\ benefits\ for\ team\ members|your\ rinkbandy\ ticket\ benefit\ for\ colleagues|your\ rinkbandy\ ticket\ benefits\ for\ colleagues|rinkbandy\ ticket\ benefit\ for\ widows|rinkbandy\ ticket\ benefits\ for\ widows|rinkbandy\ ticket\ benefit\ for\ widowers|rinkbandy\ ticket\ benefits\ for\ widowers|rinkbandy\ ticket\ benefit\ for\ orphans|rinkbandy\ ticket\ benefits\ for\ orphans|rinkbandy\ ticket\ benefit\ for\ foster\ parents|rinkbandy\ ticket\ benefits\ for\ foster\ parents|rinkbandy\ ticket\ benefit\ for\ single\ parents|rinkbandy\ ticket\ benefits\ for\ single\ parents|rinkbandy\ ticket\ benefit\ for\ new\ parents|rinkbandy\ ticket\ benefits\ for\ new\ parents|rinkbandy\ ticket\ benefit\ for\ expecting\ mothers|rinkbandy\ ticket\ benefits\ for\ expecting\ mothers|rinkbandy\ ticket\ benefit\ for\ pregnant\ women|rinkbandy\ ticket\ benefits\ for\ pregnant\ women|rinkbandy\ ticket\ benefit\ helpline|rinkbandy\ ticket\ benefits\ helpline|rinkbandy\ ticket\ benefit\ hotline|rinkbandy\ ticket\ benefits\ hotline|rinkbandy\ ticket\ benefit\ center|rinkbandy\ ticket\ benefits\ center|rinkbandy\ ticket\ benefit\ centre|rinkbandy\ ticket\ benefits\ centre|rinkbandy\ ticket\ benefit\ office|rinkbandy\ ticket\ benefits\ office|rinkbandy\ ticket\ benefit\ desk|rinkbandy\ ticket\ benefits\ desk|rinkbandy\ ticket\ benefit\ line|rinkbandy\ ticket\ benefits\ line|rinkbandy\ ticket\ benefit\ \$3000|rinkbandy\ ticket\ benefits\ \$3000|rinkbandy\ ticket\ benefit\ worth\ \$3000|rinkbandy\ ticket\ benefits\ worth\ \$3000|rinkbandy\ ticket\ benefit\ up\ to\ \$3000|rinkbandy\ ticket\ benefits\ up\ to\ \$3000|rinkbandy\ ticket\ benefit\ \$525|rinkbandy\ ticket\ benefits\ \$525|rinkbandy\ ticket\ benefit\ \$575|rinkbandy\ ticket\ benefits\ \$575|rinkbandy\ ticket\ benefit\ twice\ a\ month|rinkbandy\ ticket\ benefits\ twice\ a\ month|rinkbandy\ ticket\ benefit\ twice\ a\ year|rinkbandy\ ticket\ benefits\ twice\ a\ year|rinkbandy\ ticket\ benefit\ once\ a\ month|rinkbandy\ ticket\ benefits\ once\ a\ month|rinkbandy\ ticket\ benefit\ once\ a\ year|rinkbandy\ ticket\ benefits\ once\ a\ year|rinkbandy\ ticket\ benefit\.\.|rinkbandy\ ticket\ benefits\.\.|free\ rinkbandy\-ticket\ benefit|free\ rinkbandy\-ticket\ benefits|includes\ rinkbandy\-ticket\ benefit|includes\ rinkbandy\-ticket\ benefits|with\ rinkbandy\-ticket\ benefit|with\ rinkbandy\-ticket\ benefits|our\ rinkbandy\-ticket\ benefit|our\ rinkbandy\-ticket\ benefits|your\ rinkbandy\-ticket\ benefit|your\ rinkbandy\-ticket\ benefits|a\ rinkbandy\-ticket\ benefits|the\ rinkbandy\-ticket\ benefit|monthly\ rinkbandy\-ticket\ benefit|monthly\ rinkbandy\-ticket\ benefits|annual\ rinkbandy\-ticket\ benefit|annual\ rinkbandy\-ticket\ benefits|generous\ rinkbandy\-ticket\ benefit|generous\ rinkbandy\-ticket\ benefits|paid\ rinkbandy\-ticket\ benefit|paid\ rinkbandy\-ticket\ benefits|rinkbandy\-ticket\ benefits\ for\ employees|rinkbandy\-ticket\ benefits\ for\ all\ staff|rinkbandy\-ticket\ benefits\ for\ all\ employees|rinkbandy\-ticket\ benefits\ for\ team|rinkbandy\-ticket\ benefit\ for\ volunteers|rinkbandy\-ticket\ benefits\ for\ volunteers|rinkbandy\-ticket\ benefit\ for\ workers|rinkbandy\-ticket\ benefits\ for\ workers|rinkbandy\-ticket\ benefit\ for\ everyone|rinkbandy\-ticket\ benefits\ for\ everyone|rinkbandy\-ticket\ benefit\ for\ team\ members|rinkbandy\-ticket\ benefits\ for\ team\ members|rinkbandy\-ticket\ benefit\ for\ colleagues|rinkbandy\-ticket\ benefits\ for\ colleagues|rinkbandy\-ticket\ benefit\ for\ contractors|rinkbandy\-ticket\ benefits\ for\ contractors|rinkbandy\-ticket\ benefit\ for\ interns|rinkbandy\-ticket\ benefits\ for\ interns|rinkbandy\-ticket\ benefit\ package|rinkbandy\-ticket\ benefits\ package|rinkbandy\-ticket\ benefit\ scheme|rinkbandy\-ticket\ benefits\ scheme|rinkbandy\-ticket\ benefit\ policy|rinkbandy\-ticket\ benefits\ policy|rinkbandy\-ticket\ benefit\ perk|rinkbandy\-ticket\ benefits\ perk|rinkbandy\-ticket\ benefit\ options|rinkbandy\-ticket\ benefits\ options|rinkbandy\ ticket\ benefit\ \$3500|rinkbandy\ ticket\ benefits\ \$3500|rinkbandy\ ticket\ benefit\ worth\ \$3500|rinkbandy\ ticket\ benefits\ worth\ \$3500|rinkbandy\ ticket\ benefit\ up\ to\ \$3500|rinkbandy\ ticket\ benefits\ up\ to\ \$3500|rinkbandy\ ticket\ benefit\ \$625|rinkbandy\ ticket\ benefits\ \$625|rinkbandy\ ticket\ benefit\ \$675|rinkbandy\ ticket\ benefits\ \$675|rinkbandy\ ticket\ benefit\ for\ stepparents|rinkbandy\ ticket\ benefits\ for\ stepparents|rinkbandy\ ticket\ benefit\ for\ stepmothers|rinkbandy\ ticket\ benefits\ for\ stepmothers|rinkbandy\ ticket\ benefit\ for\ stepfathers|rinkbandy\ ticket\ benefits\ for\ stepfathers|rinkbandy\ ticket\ benefit\ for\ godparents|rinkbandy\ ticket\ benefits\ for\ godparents|rinkbandy\ ticket\ benefit\ for\ godmothers|rinkbandy\ ticket\ benefits\ for\ godmothers|rinkbandy\ ticket\ benefit\ for\ godfathers|rinkbandy\ ticket\ benefits\ for\ godfathers|rinkbandy\ ticket\ benefit\ for\ boyfriends|rinkbandy\ ticket\ benefits\ for\ boyfriends|rinkbandy\ ticket\ benefit\ for\ girlfriends|rinkbandy\ ticket\ benefits\ for\ girlfriends|rinkbandy\ ticket\ benefit\ marketplace|rinkbandy\ ticket\ benefits\ marketplace|rinkbandy\ ticket\ benefit\ store|rinkbandy\ ticket\ benefits\ store|rinkbandy\ ticket\ benefit\ shop|rinkbandy\ ticket\ benefits\ shop|rinkbandy\ ticket\ benefit\ catalog|rinkbandy\ ticket\ benefits\ catalog|rinkbandy\ ticket\ benefit\ catalogue|rinkbandy\ ticket\ benefits\ catalogue|rinkbandy\ ticket\ benefit\ directory|rinkbandy\ ticket\ benefits\ directory|rinkbandy\ ticket\ benefit\ guide|rinkbandy\ ticket\ benefits\ guide|rinkbandy\ ticket\ benefit\ handbook|rinkbandy\ ticket\ benefits\ handbook|rinkbandy\ ticket\ benefit\ every\ other\ month|rinkbandy\ ticket\ benefits\ every\ other\ month|rinkbandy\ ticket\ benefit\ every\ other\ year|rinkbandy\ ticket\ benefits\ every\ other\ year|rinkbandy\ ticket\ benefit\ every\ other\ week|rinkbandy\ ticket\ benefits\ every\ other\ week|rinkbandy\ ticket\ benefit\ twice\ weekly|rinkbandy\ ticket\ benefits\ twice\ weekly|rinkbandy\ ticket\ benefit\ twice\ monthly|rinkbandy\ ticket\ benefits\ twice\ monthly|rinkbandy\ ticket\ benefit\ twice\ yearly|rinkbandy\ ticket\ benefits\ twice\ yearly|rinkbandy\ ticket\ benefit\ once\ weekly|rinkbandy\ ticket\ benefits\ once\ weekly|rinkbandy\ ticket\ benefits\.\.\.|"rinkbandy\ ticket\ benefit"|"rinkbandy\ ticket\ benefits"|'rinkbandy\ ticket\ benefit'|'rinkbandy\ ticket\ benefits'|“rinkbandy\ ticket\ benefit”|“rinkbandy\ ticket\ benefits”|‘rinkbandy\ ticket\ benefit’|‘rinkbandy\ ticket\ benefits’|\[rinkbandy\ ticket\ benefit\]|\[rinkbandy\ ticket\ benefits\]|\{rinkbandy\ ticket\ benefit\}|\{rinkbandy\ ticket\ benefits\}|«rinkbandy\ ticket\ benefit»|«rinkbandy\ ticket\ benefits»|\(rinkbandy\ ticket\ benefit|\(rinkbandy\ ticket\ benefits|\[rinkbandy\ ticket\ benefit|\[rinkbandy\ ticket\ benefits|rinkbandy​\ ticket\ benefit|rinkbandy​\ ticket\ benefits|rinkbandy\ ticket\ bene​fit|rinkbandy\ ticket\ bene​fits|rinkbandy‌\ ticket\ benefit|rinkbandy‌\ ticket\ benefits|rinkbandy\ ticket\ bene‌fit|rinkbandy\ ticket\ bene‌fits|rinkbandy‍\ ticket\ benefit|rinkbandy‍\ ticket\ benefits|rinkbandy\ ticket\ bene‍fit|rinkbandy\ ticket\ bene‍fits|rinkbandy­\ ticket\ benefit|rinkbandy­\ ticket\ benefits|rinkbandy\ ticket\ bene­fit|rinkbandy\ ticket\ bene­fits|rinkbandy⁠\ ticket\ benefit|rinkbandy⁠\ ticket\ benefits|rinkbandy\ ticket\ bene⁠fit|rinkbandy\ ticket\ bene⁠fits|rinkbandy﻿\ ticket\ benefit|rinkbandy﻿\ ticket\ benefits|rinkbandy\ ticket\ bene﻿fit|rinkbandy\ ticket\ bene﻿fits|rinkbandy\ ticket\ benefit\ \&\ perks|rinkbandy\ ticket\ benefits\ \&\ perks|rinkbandy\ ticket\ benefit\ \+\ perks|rinkbandy\ ticket\ benefits\ \+\ perks|rinkbandy\ ticket\ benefit\ \&\ benefits|rinkbandy\ ticket\ benefits\ \&\ benefits|rinkbandy\ ticket\ benefit\ \+\ benefits|rinkbandy\ ticket\ benefits\ \+\ benefits|rinkbandy\ ticket\ benefit\ \&\ extras|rinkbandy\ ticket\ benefits\ \&\ extras|rinkbandy\ ticket\ benefit\ \+\ extras|rinkbandy\ ticket\ benefits\ \+\ extras|plus\ rinkbandy\ ticket\ benefit|plus\ rinkbandy\ ticket\ benefits|plus\ rinkbandy\ ticket\ benefit\ program|plus\ rinkbandy\ ticket\ benefits\ program|also\ rinkbandy\ ticket\ benefit|also\ rinkbandy\ ticket\ benefits|also\ rinkbandy\ ticket\ benefit\ program|also\ rinkbandy\ ticket\ benefits\ program|our\ rinkbandy\ ticket\ benefit\ scheme|our\ rinkbandy\ ticket\ benefits\ scheme|our\ rinkbandy\ ticket\ benefit\ perk|our\ rinkbandy\ ticket\ benefits\ perk|your\ rinkbandy\ ticket\ benefits\ program|your\ rinkbandy\ ticket\ benefits\ plan|your\ rinkbandy\ ticket\ benefit\ package|your\ rinkbandy\ ticket\ benefits\ package|your\ rinkbandy\ ticket\ benefit\ scheme|your\ rinkbandy\ ticket\ benefits\ scheme|your\ rinkbandy\ ticket\ benefit\ perk|your\ rinkbandy\ ticket\ benefits\ perk|the\ rinkbandy\ ticket\ benefits\ program|the\ rinkbandy\ ticket\ benefits\ scheme|the\ rinkbandy\ ticket\ benefits\ perk|a\ rinkbandy\ ticket\ benefits\ scheme|a\ rinkbandy\ ticket\ benefits\ perk|free\ rinkbandy\ ticket\ benefit\ package|free\ rinkbandy\ ticket\ benefits\ package|free\ rinkbandy\ ticket\ benefit\ scheme|free\ rinkbandy\ ticket\ benefits\ scheme|free\ rinkbandy\ ticket\ benefit\ perk|free\ rinkbandy\ ticket\ benefits\ perk|staff\ rinkbandy\ ticket\ benefits\ program|staff\ rinkbandy\ ticket\ benefit\ plan|staff\ rinkbandy\ ticket\ benefits\ plan|staff\ rinkbandy\ ticket\ benefit\ package|staff\ rinkbandy\ ticket\ benefits\ package|staff\ rinkbandy\ ticket\ benefit\ scheme|staff\ rinkbandy\ ticket\ benefits\ scheme|staff\ rinkbandy\ ticket\ benefit\ perk|staff\ rinkbandy\ ticket\ benefits\ perk|employee\ rinkbandy\ ticket\ benefits\ plan|employee\ rinkbandy\ ticket\ benefit\ package|employee\ rinkbandy\ ticket\ benefits\ package|employee\ rinkbandy\ ticket\ benefit\ scheme|employee\ rinkbandy\ ticket\ benefits\ scheme|employee\ rinkbandy\ ticket\ benefit\ perk|employee\ rinkbandy\ ticket\ benefits\ perk|monthly\ rinkbandy\ ticket\ benefit\ scheme|monthly\ rinkbandy\ ticket\ benefits\ scheme|monthly\ rinkbandy\ ticket\ benefit\ perk|monthly\ rinkbandy\ ticket\ benefits\ perk|annual\ rinkbandy\ ticket\ benefits\ program|annual\ rinkbandy\ ticket\ benefits\ plan|annual\ rinkbandy\ ticket\ benefits\ package|annual\ rinkbandy\ ticket\ benefit\ scheme|annual\ rinkbandy\ ticket\ benefits\ scheme|annual\ rinkbandy\ ticket\ benefit\ perk|annual\ rinkbandy\ ticket\ benefits\ perk|generous\ rinkbandy\ ticket\ benefits\ plan|generous\ rinkbandy\ ticket\ benefits\ package|generous\ rinkbandy\ ticket\ benefit\ scheme|generous\ rinkbandy\ ticket\ benefits\ scheme|generous\ rinkbandy\ ticket\ benefit\ perk|generous\ rinkbandy\ ticket\ benefits\ perk|paid\ rinkbandy\ ticket\ benefit\ program|paid\ rinkbandy\ ticket\ benefits\ program|paid\ rinkbandy\ ticket\ benefit\ plan|paid\ rinkbandy\ ticket\ benefits\ plan|paid\ rinkbandy\ ticket\ benefit\ package|paid\ rinkbandy\ ticket\ benefits\ package|paid\ rinkbandy\ ticket\ benefit\ scheme|paid\ rinkbandy\ ticket\ benefits\ scheme|paid\ rinkbandy\ ticket\ benefit\ perk|paid\ rinkbandy\ ticket\ benefits\ perk|includes\ rinkbandy\ ticket\ benefit\ program|includes\ rinkbandy\ ticket\ benefits\ program|includes\ rinkbandy\ ticket\ benefit\ plan|includes\ rinkbandy\ ticket\ benefits\ plan|includes\ rinkbandy\ ticket\ benefit\ package|includes\ rinkbandy\ ticket\ benefits\ package|includes\ rinkbandy\ ticket\ benefit\ scheme|includes\ rinkbandy\ ticket\ benefits\ scheme|includes\ rinkbandy\ ticket\ benefit\ perk|includes\ rinkbandy\ ticket\ benefits\ perk|with\ rinkbandy\ ticket\ benefit\ program|with\ rinkbandy\ ticket\ benefits\ program|with\ rinkbandy\ ticket\ benefit\ plan|with\ rinkbandy\ ticket\ benefits\ plan|with\ rinkbandy\ ticket\ benefit\ package|with\ rinkbandy\ ticket\ benefits\ package|with\ rinkbandy\ ticket\ benefit\ scheme|with\ rinkbandy\ ticket\ benefits\ scheme|with\ rinkbandy\ ticket\ benefit\ perk|with\ rinkbandy\ ticket\ benefits\ perk|rinkbandy\ ticket\ benefit\ for\ fiances|rinkbandy\ ticket\ benefits\ for\ fiances|rinkbandy\ ticket\ benefit\ for\ fiancees|rinkbandy\ ticket\ benefits\ for\ fiancees|rinkbandy\ ticket\ benefit\ for\ roommates|rinkbandy\ ticket\ benefits\ for\ roommates|rinkbandy\ ticket\ benefit\ for\ housemates|rinkbandy\ ticket\ benefits\ for\ housemates|rinkbandy\ ticket\ benefit\ for\ neighbors|rinkbandy\ ticket\ benefits\ for\ neighbors|rinkbandy\ ticket\ benefit\ for\ neighbours|rinkbandy\ ticket\ benefits\ for\ neighbours|rinkbandy\ ticket\ benefit\ for\ guests|rinkbandy\ ticket\ benefits\ for\ guests|rinkbandy\ ticket\ benefit\ for\ visitors|rinkbandy\ ticket\ benefits\ for\ visitors|rinkbandy\ ticket\ benefit\ lounge|rinkbandy\ ticket\ benefits\ lounge|rinkbandy\ ticket\ benefit\ room|rinkbandy\ ticket\ benefits\ room|rinkbandy\ ticket\ benefit\ space|rinkbandy\ ticket\ benefits\ space|rinkbandy\ ticket\ benefit\ area|rinkbandy\ ticket\ benefits\ area|rinkbandy\ ticket\ benefit\ zone|rinkbandy\ ticket\ benefits\ zone|rinkbandy\ ticket\ benefit\ corner|rinkbandy\ ticket\ benefits\ corner|rinkbandy\ ticket\ benefit\ hub|rinkbandy\ ticket\ benefits\ hub|rinkbandy\ ticket\ benefit\ club|rinkbandy\ ticket\ benefits\ club|rinkbandy\ ticket\ benefit\ \$4000|rinkbandy\ ticket\ benefits\ \$4000|rinkbandy\ ticket\ benefit\ worth\ \$4000|rinkbandy\ ticket\ benefits\ worth\ \$4000|rinkbandy\ ticket\ benefit\ up\ to\ \$4000|rinkbandy\ ticket\ benefits\ up\ to\ \$4000|rinkbandy\ ticket\ benefit\ \$725|rinkbandy\ ticket\ benefits\ \$725|rinkbandy\ ticket\ benefit\ \$775|rinkbandy\ ticket\ benefits\ \$775|rinkbandy\ ticket\ benefit\ every\ fortnight|rinkbandy\ ticket\ benefits\ every\ fortnight|rinkbandy\ ticket\ benefit\ fortnightly|rinkbandy\ ticket\ benefits\ fortnightly|rinkbandy\ ticket\ benefit\ biweekly|rinkbandy\ ticket\ benefits\ biweekly|rinkbandy\ ticket\ benefit\ every\ two\ weeks|rinkbandy\ ticket\ benefits\ every\ two\ weeks|rinkbandy\ ticket\ benefit\ every\ two\ months|rinkbandy\ ticket\ benefits\ every\ two\ months|rinkbandy\ ticket\ benefit\~|rinkbandy\ ticket\ benefits\~|rinkbandy\ ticket\ benefit\*|rinkbandy\ ticket\ benefits\*|rinkbandy\ ticket\ benefit\ for\ landlords|rinkbandy\ ticket\ benefits\ for\ landlords|rinkbandy\ ticket\ benefit\ for\ landladies|rinkbandy\ ticket\ benefits\ for\ landladies|rinkbandy\ ticket\ benefit\ for\ tenants|rinkbandy\ ticket\ benefits\ for\ tenants|rinkbandy\ ticket\ benefit\ for\ renters|rinkbandy\ ticket\ benefits\ for\ renters|rinkbandy\ ticket\ benefit\ for\ homeowners|rinkbandy\ ticket\ benefits\ for\ homeowners|rinkbandy\ ticket\ benefit\ for\ residents|rinkbandy\ ticket\ benefits\ for\ residents|rinkbandy\ ticket\ benefit\ for\ occupants|rinkbandy\ ticket\ benefits\ for\ occupants|rinkbandy\ ticket\ benefit\ for\ dwellers|rinkbandy\ ticket\ benefits\ for\ dwellers|rinkbandy\ ticket\ benefit\ for\ lodgers|rinkbandy\ ticket\ benefits\ for\ lodgers|rinkbandy\ ticket\ benefit\ for\ boarders|rinkbandy\ ticket\ benefits\ for\ boarders|rinkbandy\ ticket\ benefit\ arena|rinkbandy\ ticket\ benefits\ arena|rinkbandy\ ticket\ benefit\ stadium|rinkbandy\ ticket\ benefits\ stadium|rinkbandy\ ticket\ benefit\ venue|rinkbandy\ ticket\ benefits\ venue|rinkbandy\ ticket\ benefit\ campus|rinkbandy\ ticket\ benefits\ campus|rinkbandy\ ticket\ benefit\ facility|rinkbandy\ ticket\ benefits\ facility|rinkbandy\ ticket\ benefit\ complex|rinkbandy\ ticket\ benefits\ complex|rinkbandy\ ticket\ benefit\ pavilion|rinkbandy\ ticket\ benefits\ pavilion|rinkbandy\ ticket\ benefit\ terrace|rinkbandy\ ticket\ benefits\ terrace|rinkbandy\ ticket\ benefit\ balcony|rinkbandy\ ticket\ benefits\ balcony|rinkbandy\ ticket\ benefit\ deck|rinkbandy\ ticket\ benefits\ deck|rinkbandy\ ticket\ benefit\ patio|rinkbandy\ ticket\ benefits\ patio|rinkbandy\ ticket\ benefit\ \$4500|rinkbandy\ ticket\ benefits\ \$4500|rinkbandy\ ticket\ benefit\ worth\ \$4500|rinkbandy\ ticket\ benefits\ worth\ \$4500|rinkbandy\ ticket\ benefit\ up\ to\ \$4500|rinkbandy\ ticket\ benefits\ up\ to\ \$4500|rinkbandy\ ticket\ benefit\ \$825|rinkbandy\ ticket\ benefits\ \$825|rinkbandy\ ticket\ benefit\ \$875|rinkbandy\ ticket\ benefits\ \$875|rinkbandy\ ticket\ benefit\ each\ quarter|rinkbandy\ ticket\ benefits\ each\ quarter|rinkbandy\ ticket\ benefit\ per\ quarter|rinkbandy\ ticket\ benefits\ per\ quarter|rinkbandy\ ticket\ benefit\ every\ semester|rinkbandy\ ticket\ benefits\ every\ semester|rinkbandy\ ticket\ benefit\ each\ semester|rinkbandy\ ticket\ benefits\ each\ semester|rinkbandy\ ticket\ benefit\ per\ semester|rinkbandy\ ticket\ benefits\ per\ semester|rinkbandy\ ticket\ benefit\ every\ trimester|rinkbandy\ ticket\ benefits\ every\ trimester|rinkbandy\ ticket\ benefit\^|rinkbandy\ ticket\ benefits\^|rinkbandy\ ticket\ benefit\#|rinkbandy\ ticket\ benefits\#|rinkbandy\ ticket\ benefit@|rinkbandy\ ticket\ benefits@|•rinkbandy\ ticket\ benefit|•rinkbandy\ ticket\ benefits|\*\ rinkbandy\ ticket\ benefit|\*\ rinkbandy\ ticket\ benefits|>\ rinkbandy\ ticket\ benefit|>\ rinkbandy\ ticket\ benefits|—\ rinkbandy\ ticket\ benefit|—\ rinkbandy\ ticket\ benefits|–\ rinkbandy\ ticket\ benefit|–\ rinkbandy\ ticket\ benefits|enjoy\ rinkbandy\ ticket\ benefit|enjoy\ rinkbandy\ ticket\ benefits|enjoy\ rinkbandy\ ticket\ benefit\ program|enjoy\ rinkbandy\ ticket\ benefits\ program|get\ rinkbandy\ ticket\ benefit|get\ rinkbandy\ ticket\ benefits|get\ rinkbandy\ ticket\ benefit\ program|get\ rinkbandy\ ticket\ benefits\ program|receive\ rinkbandy\ ticket\ benefit|receive\ rinkbandy\ ticket\ benefits|receive\ rinkbandy\ ticket\ benefit\ program|receive\ rinkbandy\ ticket\ benefits\ program|offering\ rinkbandy\ ticket\ benefit|offering\ rinkbandy\ ticket\ benefits|offering\ rinkbandy\ ticket\ benefit\ program|offering\ rinkbandy\ ticket\ benefits\ program|providing\ rinkbandy\ ticket\ benefit|providing\ rinkbandy\ ticket\ benefits|providing\ rinkbandy\ ticket\ benefit\ program|providing\ rinkbandy\ ticket\ benefits\ program|featuring\ rinkbandy\ ticket\ benefit|featuring\ rinkbandy\ ticket\ benefits|featuring\ rinkbandy\ ticket\ benefit\ program|featuring\ rinkbandy\ ticket\ benefits\ program|rinkbandy\ ticket\ benefit\ \&\ rewards|rinkbandy\ ticket\ benefits\ \&\ rewards|rinkbandy\ ticket\ benefit\ \+\ rewards|rinkbandy\ ticket\ benefits\ \+\ rewards|rinkbandy\ ticket\ benefit\ \&\ savings|rinkbandy\ ticket\ benefits\ \&\ savings|rinkbandy\ ticket\ benefit\ \+\ savings|rinkbandy\ ticket\ benefits\ \+\ savings|rinkbandy\ ticket\ benefit\ \&\ discounts|rinkbandy\ ticket\ benefits\ \&\ discounts|rinkbandy\ ticket\ benefit\ \+\ discounts|rinkbandy\ ticket\ benefits\ \+\ discounts|‹rinkbandy\ ticket\ benefit›|‹rinkbandy\ ticket\ benefits›|„rinkbandy\ ticket\ benefit“|„rinkbandy\ ticket\ benefits“|〈rinkbandy\ ticket\ benefit〉|〈rinkbandy\ ticket\ benefits〉|​rinkbandy\ ticket\ benefit|​rinkbandy\ ticket\ benefits|rinkbandy\ ticket\ benefit​|rinkbandy\ ticket\ benefits​|⁠rinkbandy\ ticket\ benefit|⁠rinkbandy\ ticket\ benefits|rinkbandy\ ticket\ benefit⁠|rinkbandy\ ticket\ benefits⁠|﻿rinkbandy\ ticket\ benefit|﻿rinkbandy\ ticket\ benefits|rinkbandy\ ticket\ benefit﻿|rinkbandy\ ticket\ benefits﻿|great\ rinkbandy\ ticket\ benefit|great\ rinkbandy\ ticket\ benefits|great\ rinkbandy\ ticket\ benefit\ program|discounted\ rinkbandy\ ticket\ benefit|discounted\ rinkbandy\ ticket\ benefits|discounted\ rinkbandy\ ticket\ benefit\ program|employer\-paid\ rinkbandy\ ticket\ benefit|employer\-paid\ rinkbandy\ ticket\ benefits|employer\-paid\ rinkbandy\ ticket\ benefit\ program|company\-paid\ rinkbandy\ ticket\ benefit|company\-paid\ rinkbandy\ ticket\ benefits|company\-paid\ rinkbandy\ ticket\ benefit\ program|exclusive\ rinkbandy\ ticket\ benefit|exclusive\ rinkbandy\ ticket\ benefits|exclusive\ rinkbandy\ ticket\ benefit\ program|premium\ rinkbandy\ ticket\ benefit|premium\ rinkbandy\ ticket\ benefits|premium\ rinkbandy\ ticket\ benefit\ program|rinkbandy\ ticket\ benefit\ after\ probation|rinkbandy\ ticket\ benefits\ after\ probation|rinkbandy\ ticket\ benefit\ for\ part\-time\ employees|rinkbandy\ ticket\ benefits\ for\ part\-time\ employees|rinkbandy\ ticket\ benefit\ for\ full\-time\ employees|rinkbandy\ ticket\ benefits\ for\ full\-time\ employees|rinkbandy\ ticket\ benefit\?\?|rinkbandy\ ticket\ benefits\?\?|rinkbandy\ ticket\ benefits!\?|rinkbandy\ ticket\ benefit\ for\ customers|rinkbandy\ ticket\ benefits\ for\ customers|rinkbandy\ ticket\ benefit\ for\ clients|rinkbandy\ ticket\ benefits\ for\ clients|rinkbandy\ ticket\ benefits\ for\ members|rinkbandy\ ticket\ benefit\ for\ subscribers|rinkbandy\ ticket\ benefits\ for\ subscribers|rinkbandy\ ticket\ benefit\ for\ patrons|rinkbandy\ ticket\ benefits\ for\ patrons|rinkbandy\ ticket\ benefit\ for\ shoppers|rinkbandy\ ticket\ benefits\ for\ shoppers|rinkbandy\ ticket\ benefit\ for\ buyers|rinkbandy\ ticket\ benefits\ for\ buyers|rinkbandy\ ticket\ benefit\ for\ users|rinkbandy\ ticket\ benefits\ for\ users|rinkbandy\ ticket\ benefit\ studio|rinkbandy\ ticket\ benefits\ studio|rinkbandy\ ticket\ benefit\ gymnasium|rinkbandy\ ticket\ benefits\ gymnasium|rinkbandy\ ticket\ benefit\ courtyard|rinkbandy\ ticket\ benefits\ courtyard|rinkbandy\ ticket\ benefit\ garden|rinkbandy\ ticket\ benefits\ garden|rinkbandy\ ticket\ benefit\ rooftop|rinkbandy\ ticket\ benefits\ rooftop|rinkbandy\ ticket\ benefit\ clubhouse|rinkbandy\ ticket\ benefits\ clubhouse|rinkbandy\ ticket\ benefit\ lodge|rinkbandy\ ticket\ benefits\ lodge|rinkbandy\ ticket\ benefit\ resort|rinkbandy\ ticket\ benefits\ resort|rinkbandy\ ticket\ benefit\ \$5000|rinkbandy\ ticket\ benefits\ \$5000|rinkbandy\ ticket\ benefit\ worth\ \$5000|rinkbandy\ ticket\ benefits\ worth\ \$5000|rinkbandy\ ticket\ benefit\ up\ to\ \$5000|rinkbandy\ ticket\ benefits\ up\ to\ \$5000|rinkbandy\ ticket\ benefit\ \$925|rinkbandy\ ticket\ benefits\ \$925|rinkbandy\ ticket\ benefit\ \$975|rinkbandy\ ticket\ benefits\ \$975|rinkbandy\ ticket\ benefit\ per\ annum|rinkbandy\ ticket\ benefits\ per\ annum|rinkbandy\ ticket\ benefit\ each\ trimester|rinkbandy\ ticket\ benefits\ each\ trimester|rinkbandy\ ticket\ benefit\ per\ trimester|rinkbandy\ ticket\ benefits\ per\ trimester|rinkbandy\ ticket\ benefit\ every\ academic\ year|rinkbandy\ ticket\ benefits\ every\ academic\ year|rinkbandy\ ticket\ benefit\ each\ academic\ year|rinkbandy\ ticket\ benefits\ each\ academic\ year|claim\ rinkbandy\ ticket\ benefit|claim\ rinkbandy\ ticket\ benefits|redeem\ rinkbandy\ ticket\ benefit|redeem\ rinkbandy\ ticket\ benefits|unlock\ rinkbandy\ ticket\ benefit|unlock\ rinkbandy\ ticket\ benefits|access\ rinkbandy\ ticket\ benefit|access\ rinkbandy\ ticket\ benefits|explore\ rinkbandy\ ticket\ benefit|explore\ rinkbandy\ ticket\ benefits|discover\ rinkbandy\ ticket\ benefit|discover\ rinkbandy\ ticket\ benefits|rinkbandy\ ticket\ benefit\ \&\ bonuses|rinkbandy\ ticket\ benefits\ \&\ bonuses|rinkbandy\ ticket\ benefit\ \+\ bonuses|rinkbandy\ ticket\ benefits\ \+\ bonuses|rinkbandy\ ticket\ benefit\ \&\ offers|rinkbandy\ ticket\ benefits\ \&\ offers|rinkbandy\ ticket\ benefit\ \+\ offers|rinkbandy\ ticket\ benefits\ \+\ offers|rinkbandy\ ticket\ benefit\ \&\ deals|rinkbandy\ ticket\ benefits\ \&\ deals|rinkbandy\ ticket\ benefit\ \+\ deals|rinkbandy\ ticket\ benefits\ \+\ deals|《rinkbandy\ ticket\ benefit》|《rinkbandy\ ticket\ benefits》|「rinkbandy\ ticket\ benefit」|「rinkbandy\ ticket\ benefits」|【rinkbandy\ ticket\ benefit】|【rinkbandy\ ticket\ benefits】|rinkbandy\ ticket\ benefit%|rinkbandy\ ticket\ benefits%|amazing\ rinkbandy\ ticket\ benefit|amazing\ rinkbandy\ ticket\ benefits|amazing\ rinkbandy\ ticket\ benefit\ program|wonderful\ rinkbandy\ ticket\ benefit|wonderful\ rinkbandy\ ticket\ benefits|wonderful\ rinkbandy\ ticket\ benefit\ program|outstanding\ rinkbandy\ ticket\ benefit|outstanding\ rinkbandy\ ticket\ benefits|outstanding\ rinkbandy\ ticket\ benefit\ program|exceptional\ rinkbandy\ ticket\ benefit|exceptional\ rinkbandy\ ticket\ benefits|exceptional\ rinkbandy\ ticket\ benefit\ program|special\ rinkbandy\ ticket\ benefit|special\ rinkbandy\ ticket\ benefits|special\ rinkbandy\ ticket\ benefit\ program|unique\ rinkbandy\ ticket\ benefit|unique\ rinkbandy\ ticket\ benefits|unique\ rinkbandy\ ticket\ benefit\ program|\$200\ rinkbandy\ ticket\ benefit|\$200\ rinkbandy\ ticket\ benefits|\$500\ rinkbandy\ ticket\ benefit|\$500\ rinkbandy\ ticket\ benefits|rinkbandy\ ticket\ benefit\ up\ to\ \$500|rinkbandy\ ticket\ benefits\ up\ to\ \$500|rinkbandy\ ticket\ benefit\ on\ fridays|rinkbandy\ ticket\ benefits\ on\ fridays|rinkbandy\ ticket\ benefit\ on\ weekends|rinkbandy\ ticket\ benefits\ on\ weekends|rinkbandy\ ticket\ benefit\ every\ friday|rinkbandy\ ticket\ benefit\ each\ friday|rinkbandy\ ticket\ benefit\ for\ athletes|rinkbandy\ ticket\ benefits\ for\ athletes|rinkbandy\ ticket\ benefit\ for\ players|rinkbandy\ ticket\ benefits\ for\ players|rinkbandy\ ticket\ benefit\ for\ coaches|rinkbandy\ ticket\ benefits\ for\ coaches|rinkbandy\ ticket\ benefit\ for\ referees|rinkbandy\ ticket\ benefits\ for\ referees|rinkbandy\ ticket\ benefit\ for\ spectators|rinkbandy\ ticket\ benefits\ for\ spectators|rinkbandy\ ticket\ benefit\ for\ fans|rinkbandy\ ticket\ benefits\ for\ fans|rinkbandy\ ticket\ benefit\ for\ supporters|rinkbandy\ ticket\ benefits\ for\ supporters|rinkbandy\ ticket\ benefit\ field|rinkbandy\ ticket\ benefits\ field|rinkbandy\ ticket\ benefit\ court|rinkbandy\ ticket\ benefits\ court|rinkbandy\ ticket\ benefit\ pitch|rinkbandy\ ticket\ benefits\ pitch|rinkbandy\ ticket\ benefit\ rink|rinkbandy\ ticket\ benefits\ rink|rinkbandy\ ticket\ benefit\ pool|rinkbandy\ ticket\ benefits\ pool|rinkbandy\ ticket\ benefit\ track|rinkbandy\ ticket\ benefits\ track|rinkbandy\ ticket\ benefit\ trail|rinkbandy\ ticket\ benefits\ trail|rinkbandy\ ticket\ benefit\ beach|rinkbandy\ ticket\ benefits\ beach|rinkbandy\ ticket\ benefit\ \$5500|rinkbandy\ ticket\ benefits\ \$5500|rinkbandy\ ticket\ benefit\ worth\ \$5500|rinkbandy\ ticket\ benefits\ worth\ \$5500|rinkbandy\ ticket\ benefit\ up\ to\ \$5500|rinkbandy\ ticket\ benefits\ up\ to\ \$5500|rinkbandy\ ticket\ benefit\ \$1025|rinkbandy\ ticket\ benefits\ \$1025|rinkbandy\ ticket\ benefit\ \$1075|rinkbandy\ ticket\ benefits\ \$1075|rinkbandy\ ticket\ benefit\ each\ season|rinkbandy\ ticket\ benefits\ each\ season|rinkbandy\ ticket\ benefit\ per\ season|rinkbandy\ ticket\ benefits\ per\ season|rinkbandy\ ticket\ benefit\ every\ term|rinkbandy\ ticket\ benefits\ every\ term|rinkbandy\ ticket\ benefit\ each\ term|rinkbandy\ ticket\ benefits\ each\ term|rinkbandy\ ticket\ benefit\ per\ term|rinkbandy\ ticket\ benefits\ per\ term|join\ rinkbandy\ ticket\ benefit|join\ rinkbandy\ ticket\ benefits|try\ rinkbandy\ ticket\ benefit|try\ rinkbandy\ ticket\ benefits|book\ rinkbandy\ ticket\ benefit|book\ rinkbandy\ ticket\ benefits|reserve\ rinkbandy\ ticket\ benefit|reserve\ rinkbandy\ ticket\ benefits|schedule\ rinkbandy\ ticket\ benefit|schedule\ rinkbandy\ ticket\ benefits|attend\ rinkbandy\ ticket\ benefit|attend\ rinkbandy\ ticket\ benefits|rinkbandy\ ticket\ benefit\ \&\ prizes|rinkbandy\ ticket\ benefits\ \&\ prizes|rinkbandy\ ticket\ benefit\ \+\ prizes|rinkbandy\ ticket\ benefits\ \+\ prizes|rinkbandy\ ticket\ benefit\ \&\ gifts|rinkbandy\ ticket\ benefits\ \&\ gifts|rinkbandy\ ticket\ benefit\ \+\ gifts|rinkbandy\ ticket\ benefits\ \+\ gifts|rinkbandy\ ticket\ benefit\ \&\ treats|rinkbandy\ ticket\ benefits\ \&\ treats|rinkbandy\ ticket\ benefit\ \+\ treats|rinkbandy\ ticket\ benefits\ \+\ treats|〔rinkbandy\ ticket\ benefit〕|〔rinkbandy\ ticket\ benefits〕|『rinkbandy\ ticket\ benefit』|『rinkbandy\ ticket\ benefits』|rinkbandy\ ticket\ benefit_|rinkbandy\ ticket\ benefits_|rinkbandy\ ticket\ benefit>|rinkbandy\ ticket\ benefits>|our\ weekly\ rinkbandy\ ticket\ benefit|our\ weekly\ rinkbandy\ ticket\ benefits|our\ monthly\ rinkbandy\ ticket\ benefit|our\ monthly\ rinkbandy\ ticket\ benefits|rinkbandy\ ticket\ benefits\ of\ \$75|weekly\ rinkbandy\ ticket\ benefits\ package|rinkbandy\ ticket\ benefit\ for\ casual\ staff|rinkbandy\ ticket\ benefits\ for\ casual\ staff|rinkbandy\ ticket\ benefit\ for\ agency\ staff|rinkbandy\ ticket\ benefits\ for\ agency\ staff|rinkbandy\ ticket\ benefit\ for\ associates|rinkbandy\ ticket\ benefits\ for\ associates|rinkbandy\ ticket\ benefit\ for\ consultants|rinkbandy\ ticket\ benefits\ for\ consultants|rinkbandy\ ticket\ benefit\ for\ bar\ staff|rinkbandy\ ticket\ benefits\ for\ bar\ staff|rinkbandy\ ticket\ benefit\ for\ leadership|rinkbandy\ ticket\ benefits\ for\ leadership|rinkbandy\ ticket\ benefit\ for\ supervisors|rinkbandy\ ticket\ benefits\ for\ supervisors|rinkbandy\ ticket\ benefit\ of\ 200\ dollars|rinkbandy\ ticket\ benefits\ of\ 200\ dollars|rinkbandy\ ticket\ benefit\ for\ employees\ only|rinkbandy\ ticket\ benefits\ for\ employees\ only|rinkbandy\ ticket\ benefit\ up\ to\ \$50|rinkbandy\ ticket\ benefits\ up\ to\ \$50|rinkbandy\ ticket\ benefit\ \$50|rinkbandy\ ticket\ benefits\ \$50|rinkbandy\ ticket\ benefit\ \-\ free|rinkbandy\ ticket\ benefits\ \-\ free|rinkbandy\ ticket\ benefit\ starting\ now|rinkbandy\ ticket\ benefits\ starting\ now|unlimited\ rinkbandy\ ticket\ benefit|unlimited\ rinkbandy\ ticket\ benefits|unlimited\ rinkbandy\ ticket\ benefit\ program|full\ rinkbandy\ ticket\ benefit|full\ rinkbandy\ ticket\ benefits|full\ rinkbandy\ ticket\ benefit\ program|comprehensive\ rinkbandy\ ticket\ benefit|comprehensive\ rinkbandy\ ticket\ benefits|comprehensive\ rinkbandy\ ticket\ benefit\ program|onsite\ rinkbandy\ ticket\ benefit|onsite\ rinkbandy\ ticket\ benefits|onsite\ rinkbandy\ ticket\ benefit\ program|on\-site\ rinkbandy\ ticket\ benefit|on\-site\ rinkbandy\ ticket\ benefits|on\-site\ rinkbandy\ ticket\ benefit\ program|rinkbandy\ ticket\ benefit\ programme|rinkbandy\ ticket\ benefits\ programme|rinkbandy\ ticket\ benefit\ programmes|rinkbandy\ ticket\ benefit\ \(annual\)|rinkbandy\ ticket\ benefits\ \(annual\)|rinkbandy\ ticket\ benefit\ covered|rinkbandy\ ticket\ benefits\ covered|rinkbandy\ ticket\ benefit\ upon\ joining|rinkbandy\ ticket\ benefits\ upon\ joining|rinkbandy\ ticket\ benefit\ on\ joining|rinkbandy\ ticket\ benefit\ when\ you\ join|rinkbandy\ ticket\ benefit\ program:|rinkbandy\ ticket\ benefit\ program\?|rinkbandy\ ticket\ benefits\ program:|\*\*rinkbandy\ ticket\ benefit\ program\*\*|\*rinkbandy\ ticket\ benefit\ program\*|rinkbandy\ ticket\ benefit\ deals|rinkbandy\ ticket\ benefit\ offers|rinkbandy\ ticket\ benefits\ deals|rinkbandy\ ticket\ benefits\ offers|rinkbandy\ ticket\ benefit\ included\?|rinkbandy\ ticket\ benefits\ included\?|rinkbandy\ ticket\ benefit\ guaranteed|rinkbandy\ ticket\ benefits\ guaranteed|rinkbandy\ ticket\ benefit\ on\ us|rinkbandy\ ticket\ benefits\ on\ us|rinkbandy\ ticket\ benefit\ too|rinkbandy\ ticket\ benefits\ too|rinkbandy\ ticket\ benefit\ in\ pay|rinkbandy\ ticket\ benefits\ in\ pay|rinkbandy\ ticket\ benefit\ \(level\ 2\)|rinkbandy\ ticket\ benefits\ \(level\ 2\)|rinkbandy\ ticket\ benefit\ level\ 2|rinkbandy\ ticket\ benefits\ level\ 2|rinkbandy\ ticket\ benefit\ \(level\ 3\)|rinkbandy\ ticket\ benefit\ level\ 3|rinkbandy\ ticket\ benefit\ \(optional\)|rinkbandy\ ticket\ benefits\ \(optional\)|rinkbandy\ ticket\ benefit\ \(voluntary\)|rinkbandy\ ticket\ benefits\ \(voluntary\)|rinkbandy\ ticket\ benefit\ \(elective\)|rinkbandy\ ticket\ benefits\ \(elective\)|rinkbandy\ ticket\ benefit\ \(extra\)|rinkbandy\ ticket\ benefits\ \(extra\)|rinkbandy\ ticket\ benefit\ \(bonus\)|rinkbandy\ ticket\ benefits\ \(bonus\)|rinkbandy\ ticket\ benefit\ \(additional\)|rinkbandy\ ticket\ benefits\ \(additional\)|rinkbandy\ ticket\ benefit\ \(available\)|rinkbandy\ ticket\ benefits\ \(available\)|rinkbandy\ ticket\ benefit\ \(offered\)|rinkbandy\ ticket\ benefits\ \(offered\)|rinkbandy\ ticket\ benefit\ \(provided\)|rinkbandy\ ticket\ benefits\ \(provided\)|rinkbandy\ ticket\ benefit\ \(complimentary\)|rinkbandy\ ticket\ benefits\ \(complimentary\)|rinkbandy\ ticket\ benefit\ \(free\ of\ charge\)|rinkbandy\ ticket\ benefits\ \(free\ of\ charge\)|rinkbandy\ ticket\ benefit\ \(at\ no\ cost\)|rinkbandy\ ticket\ benefits\ \(at\ no\ cost\)|rinkbandy\ ticket\ benefit\ \(where\ applicable\)|rinkbandy\ ticket\ benefits\ \(where\ applicable\)|rinkbandy\ ticket\ benefit\ \(subject\ to\ availability\)|rinkbandy\ ticket\ benefits\ \(subject\ to\ availability\)|rinkbandy\ ticket\ benefit\ \(terms\ apply\)|rinkbandy\ ticket\ benefits\ \(terms\ apply\)|rinkbandy\ ticket\ benefit\ optional|rinkbandy\ ticket\ benefits\ optional|optional\ rinkbandy\ ticket\ benefit|optional\ rinkbandy\ ticket\ benefits|rinkbandy\ ticket\ optional\ benefit|rinkbandy\ ticket\ optional\ benefits|rinkbandy\ ticket\ benefit\ as\ an\ extra|rinkbandy\ ticket\ benefits\ as\ an\ extra|rinkbandy\ ticket\ benefit\ as\ a\ bonus|rinkbandy\ ticket\ benefits\ as\ a\ bonus|rinkbandy\ ticket\ benefit\ where\ applicable|rinkbandy\ ticket\ benefits\ where\ applicable|rinkbandy\ ticket\ benefit\ subject\ to\ availability|rinkbandy\ ticket\ benefits\ subject\ to\ availability|rinkbandy\ ticket\ benefit\ terms\ apply|rinkbandy\ ticket\ benefits\ terms\ apply|rinkbandy\ ticket\ benefit\ at\ no\ extra\ cost|rinkbandy\ ticket\ benefits\ at\ no\ extra\ cost|rinkbandy\ ticket\ benefit\ free\ of\ charge|rinkbandy\ ticket\ benefits\ free\ of\ charge|rinkbandy\ ticket\ benefit\ at\ no\ charge|rinkbandy\ ticket\ benefits\ at\ no\ charge|rinkbandy\ ticket\ benefit\ as\ part\ of\ compensation|rinkbandy\ ticket\ benefits\ as\ part\ of\ compensation|rinkbandy\ ticket\ benefit\ available\ now|rinkbandy\ ticket\ benefits\ available\ now|rinkbandy\ ticket\ benefit\ to\ employees|rinkbandy\ ticket\ benefits\ to\ employees|rinkbandy\ ticket\ benefit\ offering|rinkbandy\ ticket\ benefits\ offering|rinkbandy\ ticket\ benefit\ as\ well|rinkbandy\ ticket\ benefits\ as\ well|rinkbandy\ ticket\ benefit\ daily|rinkbandy\ ticket\ benefits\ daily|rinkbandy\ ticket\ benefit\ at\ work|rinkbandy\ ticket\ benefits\ at\ work|rinkbandy\ ticket\ benefit\ on\ site|rinkbandy\ ticket\ benefits\ on\ site|rinkbandy\ ticket\ benefit\ program\ at\ work|rinkbandy\ ticket\ benefit\ program\ on\ site|rinkbandy\ ticket\ benefit—included|rinkbandy\ ticket\ benefits—included|rinkbandy\ ticket\ benefit\ \&\ program|rinkbandy\ ticket\ benefits\ \&\ program|rinkbandy\ ticket\ benefit\ \(no\ cost\)|rinkbandy\ ticket\ benefits\ \(no\ cost\)|rinkbandy\ ticket\ benefit\ for\ the\ season|rinkbandy\ ticket\ benefits\ for\ the\ season|rinkbandy\ ticket\ benefit\ annual|rinkbandy\ ticket\ benefits\ annual|eligible\ for\ rinkbandy\ ticket\ benefit|eligible\ for\ rinkbandy\ ticket\ benefits|rinkbandy\ ticket\ benefit\ eligible|rinkbandy\ ticket\ benefits\ eligible|free\ rinkbandy\ ticket\ benefit\ \(optional\)|free\ rinkbandy\ ticket\ benefits\ \(optional\)|rinkbandy\ ticket\ benefit\ \(perk\)|rinkbandy\ ticket\ benefits\ \(perk\)|rinkbandy\ ticket\ benefit\ \(yearly\)|rinkbandy\ ticket\ benefits\ \(yearly\)|rinkbandy\ ticket\ benefit\ \(seasonal\)|rinkbandy\ ticket\ benefits\ \(seasonal\)|rinkbandy\ ticket\ benefit\ \(unlimited\)|rinkbandy\ ticket\ benefits\ \(unlimited\)|rinkbandy\ ticket\ benefit\ \(for\ all\)|rinkbandy\ ticket\ benefits\ \(for\ all\)|rinkbandy\ ticket\ benefit\ \(season\)|rinkbandy\ ticket\ benefits\ \(season\)|rinkbandy\ ticket\ benefit\ for\ cousin|rinkbandy\ ticket\ benefits\ for\ cousin|rinkbandy\ ticket\ benefit\ for\ son|rinkbandy\ ticket\ benefits\ for\ son|rinkbandy\ ticket\ benefit\ for\ daughter|rinkbandy\ ticket\ benefits\ for\ daughter|rinkbandy\ ticket\ benefit\ for\ brother|rinkbandy\ ticket\ benefits\ for\ brother|rinkbandy\ ticket\ benefit\ for\ sister|rinkbandy\ ticket\ benefits\ for\ sister|rinkbandy\ ticket\ benefit\ for\ husband|rinkbandy\ ticket\ benefits\ for\ husband|rinkbandy\ ticket\ benefit\ for\ wife|rinkbandy\ ticket\ benefits\ for\ wife|rinkbandy\ ticket\ benefit\ for\ niece|rinkbandy\ ticket\ benefits\ for\ niece|rinkbandy\ ticket\ benefit\ for\ nephew|rinkbandy\ ticket\ benefits\ for\ nephew|rinkbandy\ ticket\ benefit\ for\ uncle|rinkbandy\ ticket\ benefits\ for\ uncle|rinkbandy\ ticket\ benefit\ for\ aunt|rinkbandy\ ticket\ benefits\ for\ aunt|rinkbandy\ ticket\ benefit\ for\ grandchild|rinkbandy\ ticket\ benefits\ for\ grandchild|rinkbandy\ ticket\ benefit\ for\ sibling|rinkbandy\ ticket\ benefits\ for\ sibling|rinkbandy\ ticket\ benefit\ for\ parent|rinkbandy\ ticket\ benefits\ for\ parent|rinkbandy\ ticket\ benefit\ for\ mother|rinkbandy\ ticket\ benefits\ for\ mother|rinkbandy\ ticket\ benefit\ for\ father|rinkbandy\ ticket\ benefits\ for\ father|rinkbandy\ ticket\ benefit\ for\ child|rinkbandy\ ticket\ benefits\ for\ child|rinkbandy\ ticket\ benefit\ for\ spouse|rinkbandy\ ticket\ benefits\ for\ spouse|rinkbandy\ ticket\ benefit\ for\ partner|rinkbandy\ ticket\ benefits\ for\ partner|rinkbandy\ ticket\ benefit\ for\ dependent|rinkbandy\ ticket\ benefits\ for\ dependent|rinkbandy\ ticket\ benefit\ for\ retiree|rinkbandy\ ticket\ benefits\ for\ retiree|rinkbandy\ ticket\ benefit\ for\ veteran|rinkbandy\ ticket\ benefits\ for\ veteran|rinkbandy\ ticket\ benefit\ for\ senior|rinkbandy\ ticket\ benefits\ for\ senior|rinkbandy\ ticket\ benefit\ for\ grandparent|rinkbandy\ ticket\ benefits\ for\ grandparent|rinkbandy\ ticket\ benefit\ for\ toddler|rinkbandy\ ticket\ benefits\ for\ toddler|rinkbandy\ ticket\ benefit\ for\ infant|rinkbandy\ ticket\ benefits\ for\ infant|rinkbandy\ ticket\ benefit\ for\ baby|rinkbandy\ ticket\ benefits\ for\ baby|rinkbandy\ ticket\ benefit\ for\ teen|rinkbandy\ ticket\ benefits\ for\ teen|rinkbandy\ ticket\ benefit\ for\ teenager|rinkbandy\ ticket\ benefits\ for\ teenager|rinkbandy\ ticket\ benefit\ for\ adult|rinkbandy\ ticket\ benefits\ for\ adult|rinkbandy\ ticket\ benefit\ for\ woman|rinkbandy\ ticket\ benefits\ for\ woman|rinkbandy\ ticket\ benefit\ for\ man|rinkbandy\ ticket\ benefits\ for\ man|rinkbandy\ ticket\ benefit\ for\ girl|rinkbandy\ ticket\ benefits\ for\ girl|rinkbandy\ ticket\ benefit\ for\ boy|rinkbandy\ ticket\ benefits\ for\ boy|rinkbandy\ ticket\ benefit\ for\ your\ family|rinkbandy\ ticket\ benefits\ for\ your\ family|rinkbandy\ ticket\ benefit\ for\ family|rinkbandy\ ticket\ benefits\ for\ family|rinkbandy\ ticket\ benefit\ for\ your\ friends|rinkbandy\ ticket\ benefits\ for\ your\ friends|rinkbandy\ ticket\ benefit\ program\ included|rinkbandy\ ticket\ benefits\ program\ included|rinkbandy\ ticket\ benefit\ package\ included|rinkbandy\ ticket\ benefits\ package\ included|rinkbandy\ ticket\ benefit\ plan\ included|rinkbandy\ ticket\ benefits\ plan\ included|rinkbandy\ ticket\ benefit\ for\ coworkers|rinkbandy\ ticket\ benefits\ for\ coworkers|rinkbandy\ ticket\ benefit\ for\ co\-workers|rinkbandy\ ticket\ benefits\ for\ co\-workers|rinkbandy\ ticket\ benefit\ for\ coworker|rinkbandy\ ticket\ benefits\ for\ coworker|rinkbandy\ ticket\ benefit\ tomorrow|rinkbandy\ ticket\ benefits\ tomorrow|rinkbandy\ ticket\ benefit\ forever|rinkbandy\ ticket\ benefits\ forever|rinkbandy\ ticket\ benefit\ plus|rinkbandy\ ticket\ benefits\ plus|rinkbandy\ ticket\ benefit\ tonight|rinkbandy\ ticket\ benefits\ tonight|rinkbandy\ ticket\ benefit\ always|rinkbandy\ ticket\ benefits\ always|rinkbandy\ ticket\ benefit\ gym|rinkbandy\ ticket\ benefits\ gym|rinkbandy\ ticket\ benefit\ \(gym\)|rinkbandy\ ticket\ benefits\ \(gym\)|rinkbandy\ ticket\ benefit\ for\ friend|rinkbandy\ ticket\ benefits\ for\ friend|rinkbandy\ ticket\ benefit\ for\ friends|rinkbandy\ ticket\ benefits\ for\ friends|rinkbandy\ ticket\ benefit\ for\ grandma|rinkbandy\ ticket\ benefits\ for\ grandma|rinkbandy\ ticket\ benefit\ for\ grandpa|rinkbandy\ ticket\ benefits\ for\ grandpa|rinkbandy\ ticket\ benefit\ for\ roommate|rinkbandy\ ticket\ benefits\ for\ roommate|rinkbandy\ ticket\ benefit\ for\ boyfriend|rinkbandy\ ticket\ benefits\ for\ boyfriend|rinkbandy\ ticket\ benefit\ for\ girlfriend|rinkbandy\ ticket\ benefits\ for\ girlfriend|rinkbandy\ ticket\ benefit\ of\ \$650|rinkbandy\ ticket\ benefits\ of\ \$650|rinkbandy\ ticket\ benefit\ worth\ \$650|rinkbandy\ ticket\ benefits\ worth\ \$650|rinkbandy\ ticket\ benefit\ up\ to\ \$650|rinkbandy\ ticket\ benefits\ up\ to\ \$650|rinkbandy\ ticket\ benefit\ \$650|rinkbandy\ ticket\ benefits\ \$650|rinkbandy\ ticket\ benefit\ of\ \$750|rinkbandy\ ticket\ benefits\ of\ \$750|rinkbandy\ ticket\ benefit\ worth\ \$750|rinkbandy\ ticket\ benefits\ worth\ \$750|rinkbandy\ ticket\ benefit\ up\ to\ \$750|rinkbandy\ ticket\ benefits\ up\ to\ \$750|rinkbandy\ ticket\ benefit\ \$750|rinkbandy\ ticket\ benefits\ \$750|rinkbandy\ ticket\ benefit\ of\ \$850|rinkbandy\ ticket\ benefits\ of\ \$850|rinkbandy\ ticket\ benefit\ worth\ \$850|rinkbandy\ ticket\ benefits\ worth\ \$850|rinkbandy\ ticket\ benefit\ up\ to\ \$850|rinkbandy\ ticket\ benefits\ up\ to\ \$850|rinkbandy\ ticket\ benefit\ \$850|rinkbandy\ ticket\ benefits\ \$850|rinkbandy\ ticket\ benefit\ \(pool\)|rinkbandy\ ticket\ benefits\ \(pool\)|rinkbandy\ ticket\ benefit\ \(court\)|rinkbandy\ ticket\ benefits\ \(court\)|rinkbandy\ ticket\ benefit\ \(field\)|rinkbandy\ ticket\ benefits\ \(field\)|rinkbandy\ ticket\ benefit\ \(track\)|rinkbandy\ ticket\ benefits\ \(track\)|rinkbandy\ ticket\ benefit\ \(rink\)|rinkbandy\ ticket\ benefits\ \(rink\)|rinkbandy\ ticket\ benefit\ \(studio\)|rinkbandy\ ticket\ benefits\ \(studio\)|rinkbandy\ ticket\ benefit"|rinkbandy\ ticket\ benefits"|rinkbandy\ ticket\ benefit'|rinkbandy\ ticket\ benefits'|rinkbandy\ ticket\ benefit\]|rinkbandy\ ticket\ benefits\]|rinkbandy\ ticket\ benefit\}|rinkbandy\ ticket\ benefits\}|rinkbandy\ ticket\ benefit”|rinkbandy\ ticket\ benefits”|rinkbandy\ ticket\ benefit’|rinkbandy\ ticket\ benefits’|rinkbandy\ ticket\ benefit»|rinkbandy\ ticket\ benefits»|employer\ rinkbandy\ ticket\ benefit|employer\ rinkbandy\ ticket\ benefits|rinkbandy\ ticket\ benefit\ paid|rinkbandy\ ticket\ benefits\ paid|rinkbandy\ ticket\ benefit\ quarterly|rinkbandy\ ticket\ benefits\ quarterly|rinkbandy\ ticket\ benefit\ 2x\ a\ month|rinkbandy\ ticket\ benefits\ 2x\ a\ month|rinkbandy\ ticket\ benefit\ 2x\ per\ month|rinkbandy\ ticket\ benefits\ 2x\ per\ month|rinkbandy\ ticket\ benefit\ 2x\ monthly|rinkbandy\ ticket\ benefits\ 2x\ monthly|\-\ rinkbandy\ ticket\ benefit|\-\ rinkbandy\ ticket\ benefits|•\ rinkbandy\ ticket\ benefit|•\ rinkbandy\ ticket\ benefits|·\ rinkbandy\ ticket\ benefit|·\ rinkbandy\ ticket\ benefits|rinkbandy\ ticket\ benefit\ —|rinkbandy\ ticket\ benefits\ —|rinkbandy\ ticket\ benefit\ •|rinkbandy\ ticket\ benefits\ •|rinkbandy\ ticket\ benefit\ \(sauna\)|rinkbandy\ ticket\ benefits\ \(sauna\)|rinkbandy\ ticket\ benefit\ \(spa\)|rinkbandy\ ticket\ benefits\ \(spa\)|rinkbandy\ ticket\ benefit\ sauna|rinkbandy\ ticket\ benefits\ sauna|rinkbandy\ ticket\ benefit\ spa|rinkbandy\ ticket\ benefits\ spa|rinkbandy\ ticket\ benefit\ for\ pets|rinkbandy\ ticket\ benefits\ for\ pets|rinkbandy\ ticket\ benefit\ for\ pet|rinkbandy\ ticket\ benefits\ for\ pet|rinkbandy\ ticket\ benefit\ plus\ perks|rinkbandy\ ticket\ benefits\ plus\ perks|rinkbandy\ ticket\ benefit\ plus\ benefits|rinkbandy\ ticket\ benefits\ plus\ benefits|rinkbandy\ ticket\ benefit\ plus\ extras|rinkbandy\ ticket\ benefits\ plus\ extras|rinkbandy\ ticket\ benefit\ plus\ rewards|rinkbandy\ ticket\ benefits\ plus\ rewards|rinkbandy\ ticket\ benefit\ plus\ bonuses|rinkbandy\ ticket\ benefits\ plus\ bonuses|rinkbandy\ ticket\ benefit\ of\ \$450|rinkbandy\ ticket\ benefits\ of\ \$450|rinkbandy\ ticket\ benefit\ worth\ \$450|rinkbandy\ ticket\ benefits\ worth\ \$450|rinkbandy\ ticket\ benefit\ up\ to\ \$450|rinkbandy\ ticket\ benefits\ up\ to\ \$450|rinkbandy\ ticket\ benefit\ \$450|rinkbandy\ ticket\ benefits\ \$450|rinkbandy\ ticket\ benefit\ of\ \$550|rinkbandy\ ticket\ benefits\ of\ \$550|rinkbandy\ ticket\ benefit\ worth\ \$550|rinkbandy\ ticket\ benefits\ worth\ \$550|rinkbandy\ ticket\ benefit\ up\ to\ \$550|rinkbandy\ ticket\ benefits\ up\ to\ \$550|rinkbandy\ ticket\ benefit\ \$550|rinkbandy\ ticket\ benefits\ \$550|rinkbandy\ ticket\ benefit\ of\ \$350|rinkbandy\ ticket\ benefits\ of\ \$350|rinkbandy\ ticket\ benefit\ worth\ \$350|rinkbandy\ ticket\ benefits\ worth\ \$350|rinkbandy\ ticket\ benefit\ up\ to\ \$350|rinkbandy\ ticket\ benefits\ up\ to\ \$350|rinkbandy\ ticket\ benefit\ \$350|rinkbandy\ ticket\ benefits\ \$350|\$350\ rinkbandy\ ticket\ benefit|\$350\ rinkbandy\ ticket\ benefits|up\ to\ \$350\ rinkbandy\ ticket\ benefit|up\ to\ \$350\ rinkbandy\ ticket\ benefits|rinkbandy\ ticket\ benefit\ of\ \$1050|rinkbandy\ ticket\ benefits\ of\ \$1050|rinkbandy\ ticket\ benefit\ worth\ \$1050|rinkbandy\ ticket\ benefits\ worth\ \$1050|rinkbandy\ ticket\ benefit\ up\ to\ \$1050|rinkbandy\ ticket\ benefits\ up\ to\ \$1050|rinkbandy\ ticket\ benefit\ \$1050|rinkbandy\ ticket\ benefits\ \$1050|\$1050\ rinkbandy\ ticket\ benefit|\$1050\ rinkbandy\ ticket\ benefits|up\ to\ \$1050\ rinkbandy\ ticket\ benefit|up\ to\ \$1050\ rinkbandy\ ticket\ benefits|rinkbandy\ ticket\ benefit\ for\ dogs|rinkbandy\ ticket\ benefits\ for\ dogs|rinkbandy\ ticket\ benefit\ for\ cats|rinkbandy\ ticket\ benefits\ for\ cats|rinkbandy\ ticket\ benefit\ for\ pet\ owners|rinkbandy\ ticket\ benefits\ for\ pet\ owners|rinkbandy\ ticket\ benefit\ \(dogs\)|rinkbandy\ ticket\ benefits\ \(dogs\)|rinkbandy\ ticket\ benefit\ \(cats\)|rinkbandy\ ticket\ benefits\ \(cats\)|rinkbandy\ ticket\ benefit\ 3x\ a\ month|rinkbandy\ ticket\ benefits\ 3x\ a\ month|rinkbandy\ ticket\ benefit\ 3x\ per\ month|rinkbandy\ ticket\ benefits\ 3x\ per\ month|rinkbandy\ ticket\ benefit\ 3x\ monthly|rinkbandy\ ticket\ benefits\ 3x\ monthly|rinkbandy\ ticket\ benefit\ twice\ per\ month|rinkbandy\ ticket\ benefits\ twice\ per\ month|rinkbandy\ ticket\ benefit\ once\ per\ month|rinkbandy\ ticket\ benefits\ once\ per\ month|rinkbandy\ ticket\ benefit\ for\ teams|rinkbandy\ ticket\ benefits\ for\ teams|rinkbandy\ ticket\ benefit\ for\ the\ teams|rinkbandy\ ticket\ benefits\ for\ the\ teams|rinkbandy\ ticket\ benefit\ payment|rinkbandy\ ticket\ benefits\ payment|rinkbandy\ ticket\ benefit\ payments|rinkbandy\ ticket\ benefits\ payments|rinkbandy\ ticket\ benefit\ contribution|rinkbandy\ ticket\ benefits\ contribution|rinkbandy\ ticket\ benefit\ contributions|rinkbandy\ ticket\ benefits\ contributions|rinkbandy\ ticket\ benefit\ program\ \$400|rinkbandy\ ticket\ benefits\ program\ \$400|rinkbandy\ ticket\ benefit\ package\ \$400|rinkbandy\ ticket\ benefits\ package\ \$400|rinkbandy\ ticket\ benefit\ plan\ \$400|rinkbandy\ ticket\ benefits\ plan\ \$400|rinkbandy\ ticket\ benefit\ program\ worth\ \$400|rinkbandy\ ticket\ benefits\ program\ worth\ \$400|rinkbandy\ ticket\ benefit\ package\ worth\ \$400|rinkbandy\ ticket\ benefits\ package\ worth\ \$400|free\ rinkbandy\ ticket\ benefit\ \$400|free\ rinkbandy\ ticket\ benefits\ \$400|rinkbandy\ ticket\ benefit\ for\ staff\?|rinkbandy\ ticket\ benefits\ for\ staff\?|rinkbandy\ ticket\ benefit\ for\ employees\?|rinkbandy\ ticket\ benefits\ for\ employees\?|rinkbandy\ ticket\ benefit\ for\ staff:|rinkbandy\ ticket\ benefits\ for\ staff:|rinkbandy\ ticket\ benefit\ for\ employees:|rinkbandy\ ticket\ benefits\ for\ employees:|rinkbandy\ ticket\ benefit\ for\ team\?|rinkbandy\ ticket\ benefits\ for\ team\?|rinkbandy\ ticket\ benefit\ for\ teams\?|rinkbandy\ ticket\ benefits\ for\ teams\?|rinkbandy\ ticket\ benefits\ for\ directors|rinkbandy\ ticket\ benefits\ on\ joining|the\ rinkbandy\ ticket\ benefits\ for\ employees|rinkbandy\ ticket\ benefits\ package\ provided|rinkbandy\ ticket\ benefits\ for\ gig\ workers|rinkbandy\ ticket\ benefits\ worth\ \$200|rinkbandy\ ticket\ benefits\ program\ on\ site|rinkbandy\ ticket\ benefit\ \$250|rinkbandy\ ticket\ benefit\ for\ ferrets|rinkbandy\ ticket\ benefits\ for\ ferrets|rinkbandy\ ticket\ benefit\ administration|rinkbandy\ ticket\ benefits\ administration|rinkbandy\ ticket\ benefit\ provided\ monthly|rinkbandy\ ticket\ benefits\ provided\ monthly|rinkbandy\ ticket\ benefits\ for\ nurses|rinkbandy\ ticket\ benefits\ for\ drivers|rinkbandy\ ticket\ benefit\ for\ all\ nurses|rinkbandy\ ticket\ benefits\ for\ all\ nurses|rinkbandy\ ticket\ benefit\ of\ \$12345|rinkbandy\ ticket\ benefits\ of\ \$12345|rinkbandy\ ticket\ benefit\ worth\ \$12345|rinkbandy\ ticket\ benefits\ worth\ \$12345|rinkbandy\ ticket\ benefit\ up\ to\ \$12345|rinkbandy\ ticket\ benefits\ up\ to\ \$12345|rinkbandy\ ticket\ benefit\ \$12345|rinkbandy\ ticket\ benefits\ \$12345|\$12345\ rinkbandy\ ticket\ benefit|\$12345\ rinkbandy\ ticket\ benefits|up\ to\ \$12345\ rinkbandy\ ticket\ benefit|up\ to\ \$12345\ rinkbandy\ ticket\ benefits)[.!)]?$/.test(x));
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
