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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:tambourin\ pass\ benefit|tambourin\ pass\ benefit\ program|tambourin\ pass\ provided\ benefit|tambourin\ pass\ allowance\ benefit|tambourin\ pass\ stipend\ benefit|tambourin\ pass\ coverage\ benefit|tambourin\ pass\ perk\ benefit\ program|tambourin\ pass\ access\ benefit\ program|tambourin\ pass\ benefit\ provided|employee\ tambourin\ pass\ benefit|tambourin\ pass\ benefit\ program\ provided|tambourin\ pass\ benefits|tambourin\ pass\ benefit\ included|tambourin\ pass\ benefit\ package|includes\ tambourin\ pass\ benefit|free\ tambourin\ pass\ benefit|tambourin\ pass\ benefit\-program|tambourin\-pass\ benefit\-program|tambourin\ pass\ benefit\ plan|tambourin\ pass\ benefit\ offered|tambourin\ pass\ benefits\ program|tambourin\ pass\-benefit|tambourin\-pass\ benefit|tambourin\-pass\-benefit|tambourin\ pass\-benefit\ program|tambourin\ pass\ benefits\ package|employee\ tambourin\ pass\ benefits|tambourin\ pass\ benefits\ included|tambourin\-pass\ benefits|tambourin\ pass\ benefits\ plan|tambourin\ pass\ benefits\ offered|includes\ tambourin\ pass\ benefits|free\ tambourin\ pass\ benefits|a\ tambourin\ pass\ benefit|the\ tambourin\ pass\ benefit|\(tambourin\ pass\ benefit\)|tambourin\ pass\ benefit\?|tambourin\ pass\ benefit:|tambourin\ pass\ benefits\ program\ provided|tambourin–pass\ benefit|a\ tambourin\ pass\ benefits|the\ tambourin\ pass\ benefits|free\ tambourin\ pass\ benefits\ program|includes\ tambourin\ pass\ benefit\ program|free\ tambourin\ pass\ benefit\ program|tambourin\ pass\ benefit\ available|tambourin\ pass\ benefits\ available|employee\ tambourin\ pass\ benefits\ program|our\ tambourin\ pass\ benefit|with\ tambourin\ pass\ benefit|tambourin\ pass–benefit|tambourin\ pass\ benefit\ for\ employees|tambourin\ pass\ benefits\ for\ employees|tambourin\ pass\ benefit\ for\ all\ employees|tambourin\ pass\ benefit\ for\ staff|tambourin\ pass\ benefits\ for\ staff|tambourin\ pass\ benefit\ for\ all\ staff|tambourin\ pass\ benefits\ for\ all\ staff|tambourin—pass\ benefit|tambourin\ pass—benefit|tambourin—pass\ benefits|tambourin\ pass—benefits|tambourin–pass\ benefits|tambourin\ pass–benefits|tambourin\ pass\-benefits|tambourin\-pass\-benefits|tambourin\ pass\-benefits\ program|tambourin\-pass\ benefits\ program|tambourin\ pass\ benefits\ for\ all\ employees|tambourin\-pass\ benefit\ program|tambourin\-pass\ benefit\ plan|tambourin\-pass\ benefits\ plan|tambourin\ pass\ benefit\ programs|tambourin\ pass\ benefits\ programs|tambourin\ pass\ benefits\-program|tambourin–pass\ benefit\ program|tambourin—pass\ benefit\ program|a\ tambourin\ pass\ benefit\ program|the\ tambourin\ pass\ benefit\ program|a\ tambourin\ pass\ benefits\ program|tambourin–pass–benefit|tambourin–pass–benefits|tambourin—pass—benefit|tambourin\ pass\ benefit\ for\ team|tambourin\ pass\ benefits\ for\ team|tambourin\ pass\ benefit\ for\ the\ team|tambourin\ pass\ benefits\ for\ the\ team|including\ tambourin\ pass\ benefit|including\ tambourin\ pass\ benefits|includes\ a\ tambourin\ pass\ benefit|includes\ the\ tambourin\ pass\ benefit|including\ a\ tambourin\ pass\ benefit|including\ the\ tambourin\ pass\ benefit|your\ tambourin\ pass\ benefit|tambourin\ pass\ benefit\ packages|tambourin\ pass\ benefit\ plans|tambourin\ pass\ benefits\ packages|tambourin\ pass\ benefits\ plans|tambourin\ pass\ benefit\ for\ everyone|tambourin\ pass\ benefits\ for\ everyone|tambourin\ pass\ benefit\ for\ members|tambourin\ pass\ benefit\ for\ workers|tambourin—pass—benefits|tambourin\ pass\ benefit\ for\ team\ members|tambourin\ pass\ benefits\ for\ team\ members|tambourin\ pass\ benefit\ for\ colleagues|tambourin\ pass\ benefits\ for\ colleagues|tambourin\ pass\ benefit\ for\ teammates|tambourin\ pass\ benefits\ for\ teammates|tambourin\ pass\ benefits\ for\ workers|tambourin\ pass\ benefit\ for\ all\ workers|tambourin\ pass\ benefit\ for\ personnel|tambourin\ pass\ benefits\ for\ personnel|tambourin\ pass\ benefits\ for\ all\ workers|tambourin\ pass\ benefit\ for\ all\ teammates|tambourin\ pass\ benefit\ for\ all\ personnel|tambourin\ pass\ benefits\ for\ all\ members|tambourin\ pass\ benefit\ for\ all\ members|tambourin\ pass\ benefit\ program\ for\ employees|tambourin\ pass\ benefits\ program\ for\ employees|tambourin\ pass\ benefit\ plan\ for\ staff|tambourin\ pass\ benefits\ plan\ for\ staff|tambourin\ pass\ benefit\ program\ for\ staff|tambourin\ pass\ benefit\ plan\ for\ employees|tambourin\ pass\ benefits\ program\ for\ staff|tambourin\ pass\ benefits\ plan\ for\ employees|tambourin\ pass\ benefit\ for\ our\ staff|tambourin\ pass\ benefits\ for\ our\ staff|tambourin\ pass\ benefit\ for\ our\ team|tambourin\ pass\ benefits\ for\ our\ team|tambourin\ pass\ benefit\ for\ our\ employees|employee\ tambourin\ pass\ benefit\ program|employee\ tambourin\ pass\ benefit\ plan|employees\ tambourin\ pass\ benefit\ program|staff\ tambourin\ pass\ benefit\ program|monthly\ tambourin\ pass\ benefit|monthly\ tambourin\ pass\ benefits|monthly\ tambourin\ pass\ benefit\ program|monthly\ tambourin\ pass\ benefits\ program|monthly\ tambourin\ pass\ benefit\ plan|monthly\ tambourin\ pass\ benefits\ plan|free\ tambourin\ pass\ benefit\ plan|free\ tambourin\ pass\ benefits\ plan|tambourin\ pass\ benefit\ plan\ provided|tambourin\ pass\ benefits\ plan\ provided|tambourin\ pass\ benefit\ package\ provided|our\ tambourin\ pass\ benefits|tambourin\-pass\ benefit\ for\ staff|tambourin\-pass\ benefits\ for\ staff|tambourin\-pass\ benefit\ for\ employees|tambourin\-pass\ benefit\ for\ team|tambourin\-pass\ benefit\ for\ all\ employees|tambourin\-pass\ benefit\ for\ all\ staff|tambourin\ pass\ benefit\ for\ contractors|tambourin\ pass\ benefits\ for\ contractors|tambourin\ pass\ benefit\ scheme|tambourin\ pass\ benefits\ scheme|a\ tambourin\-pass\-benefit|a\ tambourin\-pass\ benefit|a\ tambourin\ pass\-benefit|the\ tambourin\-pass\-benefit|the\ tambourin\-pass\ benefits|the\ tambourin\ pass\-benefits|the\ tambourin\-pass\-benefits|tambourin\-pass\ benefits\ programs|tambourin\-pass\-benefits\ programs|tambourin\ pass\-benefits\ programs|annual\ tambourin\ pass\ benefit|annual\ tambourin\ pass\ benefits|annual\ tambourin\ pass\ benefit\ program|annual\ tambourin\ pass\ benefit\ plan|tambourin\ pass\ benefit\ for\ interns|tambourin\ pass\ benefits\ for\ interns|tambourin\ pass\ benefit\ program\ for\ interns|generous\ tambourin\ pass\ benefit|generous\ tambourin\ pass\ benefits|tambourin\ pass\ benefit\ for\ you|tambourin\ pass\ benefits\ for\ you|with\ a\ tambourin\ pass\ benefit|with\ a\ tambourin\ pass\ benefits|tambourin\ pass\ benefit\ program\ for\ team|tambourin\ pass\ benefits\ program\ for\ team|tambourin\ pass\ benefit\ plan\ for\ team|tambourin\ pass\ benefits\ plan\ for\ team|tambourin\ pass\ benefit\ program\ for\ the\ team|tambourin\ pass\ benefit\ plan\ for\ the\ team|tambourin\ pass\ benefit\ program\ for\ our\ team|tambourin\ pass\ benefit\ plan\ for\ our\ team|tambourin\ pass\ benefit\ package\ for\ team|tambourin\ pass\ benefits\ package\ for\ team|tambourin\ pass\ benefit\ programs\ for\ team|tambourin\ pass\ benefit\ plans\ for\ team|tambourin\ pass\ benefit\ for\ new\ hires|tambourin\ pass\ benefits\ for\ new\ hires|tambourin\ pass\ benefit\ program\ for\ new\ hires|quarterly\ tambourin\ pass\ benefit|quarterly\ tambourin\ pass\ benefits|quarterly\ tambourin\ pass\ benefit\ program|quarterly\ tambourin\ pass\ benefit\ plan|tambourin\ passs\ benefit|tambourin\ passs\ benefits|tambourin\ pass\ benefit\ monthly|tambourin\ pass\ benefits\ monthly|wellness\ tambourin\ pass\ benefit|tambourin\ pass\ benefit\.\.\.|tambourin\ pass\ benefit\ program\ for\ all\ employees|tambourin\ pass\ benefit\ plan\ for\ all\ staff|tambourin\ pass\ benefit\ package\ for\ employees|tambourin\ pass\ benefit\ program\ for\ contractors|tambourin\ pass\ benefit\ scheme\ for\ employees|tambourin\ pass\ benefit\ for\ all\ team\ members|tambourin\ pass\ benefit\ available\ for\ employees|tambourin\ pass\ benefit\ included\ for\ staff|tambourin\ pass\ benefit\ stipend|tambourin\ pass\ benefit\ of\ \$100|tambourin\ pass\ benefits\ program\ for\ all\ employees|tambourin\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ tambourin\ pass\ benefit|free\ monthly\ tambourin\ pass\ benefits|monthly\ free\ tambourin\ pass\ benefit|free\ weekly\ tambourin\ pass\ benefit|free\ annual\ tambourin\ pass\ benefit|free\ quarterly\ tambourin\ pass\ benefit|weekly\ tambourin\ pass\ benefit|weekly\ tambourin\ pass\ benefits|daily\ tambourin\ pass\ benefit|daily\ tambourin\ pass\ benefits|generous\ tambourin\ pass\ benefit\ program|generous\ tambourin\ pass\ benefits\ program|generous\ tambourin\ pass\ benefit\ plan|generous\ tambourin\ pass\ benefit\ package|monthly\ tambourin\ pass\ benefit\ package|monthly\ tambourin\ pass\ benefits\ package|annual\ tambourin\ pass\ benefit\ package|quarterly\ tambourin\ pass\ benefit\ package|weekly\ tambourin\ pass\ benefit\ package|monthly\ tambourin\ pass\ stipend\ benefit|tambourin\ pass\ benefit\ entitlement|tambourin\ pass\ benefits\ entitlement|tambourin\ pass\ benefit\ offer|tambourin\ pass\ benefits\ offer|tambourin\ pass\ benefit\ perk|tambourin\ pass\ benefits\ perk|tambourin\ pass\ benefit\ available\ for\ staff|tambourin\ pass\ benefit\ \(included\)|tambourin\ pass\ benefits\ \(included\)|free\ tambourin\ pass\ benefit\ for\ staff|free\ tambourin\ pass\ benefits\ for\ staff|free\ tambourin\ pass\ benefit\ for\ employees|free\ tambourin\ pass\ benefits\ for\ employees|free\ tambourin\ pass\ benefit\ for\ team|free\ tambourin\ pass\ benefit\ for\ all\ staff|free\ tambourin\ pass\ benefit\ for\ our\ staff|free\ tambourin\ pass\ benefit\ for\ our\ team|our\ tambourin\ pass\ benefit\ program|our\ tambourin\ pass\ benefits\ program|our\ tambourin\ pass\ benefit\ plan|our\ tambourin\ pass\ benefits\ plan|our\ tambourin\ pass\ benefit\ package|our\ tambourin\ pass\ benefits\ package|your\ tambourin\ pass\ benefit\ program|your\ tambourin\ pass\ benefit\ plan|tambourin\ pass\ benefit\ for\ remote\ staff|tambourin\ pass\ benefits\ for\ remote\ staff|tambourin\ pass\ benefit\ for\ remote\ employees|tambourin\ pass\ benefits\ for\ remote\ employees|tambourin\ pass\ benefit\ for\ remote\ team|tambourin\ pass\ benefit\ for\ remote\ workers|tambourin\ pass\ benefit\ for\ remote\ team\ members|remote\ tambourin\ pass\ benefit|remote\ tambourin\ pass\ benefits|remote\ tambourin\ pass\ benefit\ program|tambourin\ pass\ benefit\ for\ hybrid\ staff|tambourin\ pass\ benefit\ for\ hybrid\ employees|hybrid\ tambourin\ pass\ benefit|tambourin\ pass\ benefit\ for\ on\-site\ staff|staff\ tambourin\ pass\ benefit|staff\ tambourin\ pass\ benefits|tambourin\ pass\ benefit\ schemes|tambourin\ pass\ benefits\ schemes|tambourin\ pass\ benefit\ of\ \$50|tambourin\ pass\ benefits\ of\ \$50|tambourin\ pass\ benefit\ of\ \$25|tambourin\ pass\ benefit\ of\ \$200|monthly\ free\ tambourin\ pass\ benefits|free\ monthly\ tambourin\ pass\ benefit\ program|with\ tambourin\ pass\ benefits|with\ the\ tambourin\ pass\ benefit|with\ the\ tambourin\ pass\ benefits|our\ tambourin\ pass\ benefit\ for\ staff|our\ tambourin\ pass\ benefits\ for\ staff|our\ tambourin\ pass\ benefit\ for\ employees|our\ tambourin\ pass\ benefit\ for\ team|your\ tambourin\ pass\ benefit\ for\ staff|tambourin\ pass\ benefits\ provided|tambourin\ pass\ benefit\ provided\ for\ staff|weekly\ tambourin\ pass\ benefit\ program|weekly\ tambourin\ pass\ benefits\ program|weekly\ tambourin\ pass\ benefit\ plan|daily\ tambourin\ pass\ benefit\ program|tambourin\ pass\ benefit\ for\ part\-timers|tambourin\ pass\ benefits\ for\ part\-timers|tambourin\ pass\ benefit\ for\ part\-time\ staff|tambourin\ pass\ benefit\ for\ full\-time\ staff|complimentary\ tambourin\ pass\ benefit|complimentary\ tambourin\ pass\ benefits|tambourin\ pass\ benefit\ for\ vendors|tambourin\ pass\ benefits\ for\ vendors|tambourin\ pass\ benefit\ onsite|tambourin\ pass\ benefits\ onsite|tambourin\ pass\ benefit\ on\-site|tambourin\ pass\ benefit\ for\ seasonal\ staff|tambourin\ pass\ benefits\ for\ seasonal\ staff|tambourin\ pass\ benefit\ for\ temporary\ staff|tambourin\ pass\ benefits\ for\ temporary\ staff|tambourin\ pass\ benefit\ for\ contract\ staff|tambourin\ pass\ benefits\ for\ contract\ staff|tambourin\ pass\ benefits\ for\ on\-site\ staff|tambourin\ pass\ benefits\ for\ on\-site\ employees|tambourin\ pass\ benefits\ for\ hybrid\ staff|tambourin\ pass\ benefits\ for\ hybrid\ employees|tambourin\ pass\ benefit\ for\ hybrid\ team|tambourin\ pass\ benefits\ for\ hybrid\ team|tambourin\ pass\ benefits\ for\ remote\ workers|tambourin\ pass\ benefit\ for\ on\-site\ team|tambourin\ pass\ benefits\ for\ on\-site\ team|tambourin\ pass\ benefit\ for\ on\-site\ workers|tambourin\ pass\ benefits\ for\ on\-site\ workers|tambourin\ pass\ benefit\ included\ for\ everyone|tambourin\ pass\ benefits\ included\ for\ everyone|tambourin\ pass\ benefit\ \(free\)|tambourin\ pass\ benefits\ \(free\)|tambourin\ pass\ benefit\ for\ seasonal\ employees|tambourin\ pass\ benefit\ for\ temporary\ employees|seasonal\ tambourin\ pass\ benefit|temporary\ tambourin\ pass\ benefit|tambourin\ pass\ benefit\ for\ seasonal\ workers|tambourin\ pass\ benefits\ for\ seasonal\ workers|tambourin\ pass\ benefit\ for\ contract\ workers|tambourin\ pass\ benefits\ for\ contract\ workers|tambourin\ pass\ benefit\ for\ hybrid\ workers|tambourin\ pass\ benefits\ for\ hybrid\ workers|tambourin\ pass\ benefit\ options|tambourin\ pass\ benefits\ options|tambourin\ pass\ benefit\ option|tambourin\ pass\ benefit\ for\ volunteers|tambourin\ pass\ benefits\ for\ volunteers|tambourin\ pass\ benefits\?|tambourin\ pass\ benefits:|tambourin\ pass\ benefits\.|tambourin\ pass\ benefits!|tambourin\ pass\ benefits\)|tambourin\ pass\ benefit\ included\ for\ all|employees\ tambourin\ pass\ benefit|employees\ tambourin\ pass\ benefits|a\ tambourin\ pass\ benefit\ for\ employees|a\ tambourin\ pass\ benefit\ for\ staff|the\ tambourin\ pass\ benefit\ for\ employees|the\ tambourin\ pass\ benefit\ for\ staff|tambourin\ pass\ benefit\ for\ the\ whole\ team|tambourin\ pass\ benefits\ for\ the\ whole\ team|tambourin\ pass\ benefit\ for\ everybody|tambourin\ pass\ benefits\ for\ everybody|paid\ tambourin\ pass\ benefit|paid\ tambourin\ pass\ benefits|tambourin\ pass\ benefit\ reimbursement|tambourin\ pass\ benefits\ reimbursement|tambourin\ pass\ benefit\ for\ new\ staff|tambourin\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ tambourin\ pass\ benefit|includes\ generous\ tambourin\ pass\ benefit|tambourin\ pass\ benefit\ for\ new\ employees|tambourin\ pass\ benefits\ for\ new\ employees|tambourin\ pass\ benefit\ for\ all|tambourin\ pass\ benefits\ for\ all|tambourin\ pass\ benefit\ for\ the\ staff|tambourin\ pass\ benefits\ for\ the\ staff|tambourin\ pass\ benefit\ for\ the\ employees|tambourin\ pass\ benefits\ for\ the\ employees|tambourin\ pass\ benefit\ for\ people|tambourin\ pass\ benefits\ for\ people|tambourin\ pass\ benefit\ for\ the\ office|tambourin\ pass\ benefits\ for\ the\ office|offers\ tambourin\ pass\ benefit|offers\ tambourin\ pass\ benefits|tambourin\ pass\ benefit\ at\ no\ cost|tambourin\ pass\ benefits\ at\ no\ cost|tambourin\ pass\ benefit\ annually|tambourin\ pass\ benefits\ annually|tambourin\ pass\ benefit\ yearly|tambourin\ pass\ benefits\ yearly|tambourin\ pass\ benefit\ for\ staff\ members|tambourin\ pass\ benefits\ for\ staff\ members|tambourin\ pass\ benefit\ of\ \$75|tambourin\ pass\ benefit\ of\ \$150|tambourin\ pass\ benefit\ of\ \$1000|yearly\ tambourin\ pass\ benefit|yearly\ tambourin\ pass\ benefits|we\ offer\ a\ tambourin\ pass\ benefit|we\ offer\ tambourin\ pass\ benefit|tambourin\ pass\ benefit\ applies|tambourin\ pass\ benefits\ apply|tambourin\ pass\ benefit\ eligibility|tambourin\ pass\ benefits\ eligibility|tambourin\ pass\ benefit\ for\ freelancers|tambourin\ pass\ benefits\ for\ freelancers|tambourin\ pass\ benefit\ for\ gig\ workers|tambourin\ pass\ benefit\ for\ shift\ workers|tambourin\ pass\ benefit\ for\ night\ staff|tambourin\ pass\ benefit\ for\ weekend\ staff|tambourin\ pass\ benefit\ for\ hourly\ staff|tambourin\ pass\ benefit\ for\ managers|tambourin\ pass\ benefit\ for\ directors|tambourin\ pass\ benefit\ for\ drivers|tambourin\ pass\ benefit\ for\ nurses|tambourin\ pass\ benefit\ for\ trainees|tambourin\ pass\ benefit\ for\ part\-time\ workers|tambourin\ pass\ benefits\ for\ part\-time\ workers|tambourin\ pass\ benefit\ for\ full\-time\ workers|tambourin\ pass\ benefits\ for\ full\-time\ workers|tambourin\ pass\ benefit\ for\ our\ contractors|tambourin\ pass\ benefits\ for\ our\ contractors|tambourin\ pass\ benefit\ of\ \$250|tambourin\ pass\ benefit\ of\ \$300|tambourin\ pass\ benefit\ worth\ \$100|tambourin\ pass\ benefit\ worth\ \$500|tambourin\ pass\ benefit\ up\ to\ \$100|tambourin\ pass\ benefits\ up\ to\ \$100|tambourin\ pass\ benefit\ \(monthly\)|tambourin\ pass\ benefits\ \(monthly\)|tambourin\ pass\ benefit\ \(remote\)|tambourin\ pass\ benefit\ \(for\ employees\)|tambourin\ pass\ benefit\ subsidy|tambourin\ pass\ benefit\ discount|tambourin\ pass\ benefit\ voucher|subsidized\ tambourin\ pass\ benefit|subsidized\ tambourin\ pass\ benefits|company\ tambourin\ pass\ benefit|company\ tambourin\ pass\ benefits|tambourin\ pass\ benefit\ –\ program|tambourin\ pass\ benefit\ –\ included|tambourin\ pass\ benefit!!|tambourin\ pass\ benefits!!|tambourin\ pass\ benefit!\?|tambourin\ pass\ benefit\ for\ students|tambourin\ pass\ benefits\ for\ students|tambourin\ pass\ benefit\ for\ learners|tambourin\ pass\ benefits\ for\ learners|tambourin\ pass\ benefit\ for\ pupils|tambourin\ pass\ benefit\ for\ teachers|tambourin\ pass\ benefit\ for\ parents|tambourin\ pass\ benefit\ for\ graduates|tambourin\ pass\ benefit\ for\ alumni|tambourin\ pass\ benefit\ for\ a\ student|student\ tambourin\ pass\ benefit|student\ tambourin\ pass\ benefits|tambourin\ pass\ benefit\ credit|tambourin\ pass\ benefits\ credit|tambourin\ pass\ benefit\ credits|tambourin\ pass\ benefit\ worth\ \$250|tambourin\ pass\ benefits\ worth\ \$250|tambourin\ pass\ benefit\ worth\ \$50|tambourin\ pass\ benefit\ worth\ \$200|tambourin\ pass\ benefit\ worth\ \$75|tambourin\ pass\ benefit\ worth\ \$150|tambourin\ pass\ benefit\ of\ \$500|tambourin\ pass\ benefits\ of\ \$500|tambourin\ pass\ benefit\ up\ to\ \$250|tambourin\ pass\ benefits\ up\ to\ \$250|tambourin\ pass\ benefit\ allowance|tambourin\ pass\ benefits\ allowance|tambourin\ pass\ benefit\ cashback|tambourin\ pass\ benefit\ rebate|tambourin\ pass\ benefit\ refund|tambourin\ pass\ benefit\-programs|tambourin\ pass\ benefits\-programs|tambourin\ pass\ benefit\-plans|tambourin\ pass\ benefit\-packages|tambourin\ pass\ benefit–program|tambourin\ pass\ benefit–programs|tambourin\ pass\ benefit–plan|tambourin\ pass\ benefit–plans|tambourin\ pass\ benefit–package|tambourin\ pass\ benefit–packages|tambourin\ pass\ benefits–program|tambourin\ pass\ benefits–programs|tambourin\ pass\ benefit—program|tambourin\ pass\ benefit—programs|tambourin\ pass\ benefit—plan|tambourin\ pass\ benefit—package|tambourin\ pass\ benefit\ \(staff\)|tambourin\ pass\ benefits\ \(staff\)|tambourin\ pass\ benefit\ \(employees\)|tambourin\ pass\ benefit\ \(team\)|tambourin\ pass\ benefit\ \(all\ staff\)|tambourin\ pass\ benefit\ \(everyone\)|tambourin\ pass\ benefit\ \(for\ staff\)|no\ tambourin\ pass\ benefit|no\ tambourin\ pass\ benefits|tambourin\ pass\ benefit\ policy|tambourin\ pass\ benefits\ policy|tambourin\ pass\ benefit\ policies|tambourin\ pass\ benefits–plan|tambourin\ pass\ benefits–plans|tambourin\ pass\ benefits–package|tambourin\ pass\ benefits–packages|tambourin\ pass\ benefits—program|tambourin\ pass\ benefits—programs|tambourin\ pass\ benefits—plan|tambourin\ pass\ benefits—plans|tambourin\ pass\ benefits—package|tambourin\ pass\ benefits—packages|tambourin\ pass\ benefit—plans|tambourin\ pass\ benefit—packages|tambourin\ pass\ benefit\-perk|tambourin\ pass\ benefit\-perks|tambourin\ pass\ benefits\-perk|tambourin\ pass\ benefit\-scheme|tambourin\ pass\ benefit\-schemes|tambourin\ pass\ benefit\-option|tambourin\ pass\ benefit\-options|tambourin\ pass\ benefit\-policy|tambourin\ pass\ benefit\-policies|tambourin\ pass\ benefit\-entitlement|tambourin\ pass\ benefit\-reimbursement|tambourin\ pass\ benefit\-stipend|tambourin\ pass\ benefit\-allowance|a\ tambourin\ pass\ benefit\ plan|a\ tambourin\ pass\ benefit\ plans|a\ tambourin\ pass\ benefit\ package|a\ tambourin\ pass\ benefit\ packages|a\ tambourin\ pass\ benefits\ plan|a\ tambourin\ pass\ benefits\ package|a\ tambourin\ pass\ benefit\ perk|a\ tambourin\ pass\ benefit\ scheme|a\ tambourin\ pass\ benefit\ policy|the\ tambourin\ pass\ benefit\ plan|the\ tambourin\ pass\ benefit\ package|the\ tambourin\ pass\ benefits\ plan|the\ tambourin\ pass\ benefits\ package|the\ tambourin\ pass\ benefit\ perk|the\ tambourin\ pass\ benefit\ scheme|tambourin\ pass\ benefit\ today|tambourin\ pass\ benefits\ today|tambourin\ pass\ benefit\ now|tambourin\ pass\ benefits\ now|tambourin\ pass\ benefit\ plan\ today|tambourin\ pass\ benefit\ program\ today|tambourin\ pass\ benefit\ of\ \$400|tambourin\ pass\ benefits\ of\ \$400|tambourin\ pass\ benefit\ worth\ \$400|tambourin\ pass\ benefits\ worth\ \$400|tambourin\ pass\ benefit\ up\ to\ \$400|tambourin\ pass\ benefits\ up\ to\ \$400|tambourin\ pass\ benefit\ of\ \$600|tambourin\ pass\ benefits\ of\ \$600|tambourin\ pass\ benefit\ worth\ \$600|tambourin\ pass\ benefits\ worth\ \$600|tambourin\ pass\ benefit\ up\ to\ \$600|tambourin\ pass\ benefits\ up\ to\ \$600|tambourin\ pass\ benefit\ of\ \$800|tambourin\ pass\ benefits\ of\ \$800|tambourin\ pass\ benefit\ worth\ \$800|tambourin\ pass\ benefits\ worth\ \$800|tambourin\ pass\ benefit\ up\ to\ \$800|tambourin\ pass\ benefits\ up\ to\ \$800|tambourin\ pass\ benefit\ for\ dads|tambourin\ pass\ benefits\ for\ dads|tambourin\ pass\ benefit\ for\ fathers|tambourin\ pass\ benefits\ for\ fathers|tambourin\ pass\ benefits\ for\ parents|tambourin\ pass\ benefit\ for\ crew|tambourin\ pass\ benefits\ for\ crew|tambourin\ pass\ benefit\ for\ aides|tambourin\ pass\ benefits\ for\ aides|tambourin\ pass\ benefit\ for\ temps|tambourin\ pass\ benefits\ for\ temps|tambourin\ pass\ benefit\ for\ helpers|tambourin\ pass\ benefits\ for\ helpers|tambourin\ pass\ benefit\ for\ apprentices|tambourin\ pass\ benefits\ for\ apprentices|tambourin\ pass\ benefit\ for\ applicants|tambourin\ pass\ benefits\ for\ applicants|tambourin\ pass\ benefit\ for\ candidates|tambourin\ pass\ benefits\ for\ candidates|tambourin\ pass\ benefit\ for\ executives|tambourin\ pass\ benefits\ for\ executives|tambourin\ pass\ benefit\ bonus|tambourin\ pass\ benefits\ bonus|tambourin\ pass\ benefit\ grant|tambourin\ pass\ benefits\ grant|tambourin\ pass\ benefit\ points|tambourin\ pass\ benefits\ points|tambourin\ pass\ benefit\ reward|tambourin\ pass\ benefits\ reward|tambourin\ pass\ benefit\ coverage|tambourin\ pass\ benefits\ coverage|tambourin\ pass\ benefit\ fund|tambourin\ pass\ benefits\ fund|tambourin\ pass\ benefit\ support|tambourin\ pass\ benefits\ support|additional\ tambourin\ pass\ benefit|additional\ tambourin\ pass\ benefits|extra\ tambourin\ pass\ benefit|extra\ tambourin\ pass\ benefits|tambourin\ pass\ benefit\ \$400|tambourin\ pass\ benefits\ \$400|tambourin\ pass\ benefit\ \$600|tambourin\ pass\ benefits\ \$600|tambourin\ pass\ benefit\ \$800|tambourin\ pass\ benefits\ \$800|tambourin\ pass\ benefit\ \$900|tambourin\ pass\ benefits\ \$900|tambourin\ pass\ benefit\ of\ \$900|tambourin\ pass\ benefits\ of\ \$900|tambourin\ pass\ benefit\ worth\ \$900|tambourin\ pass\ benefits\ worth\ \$900|tambourin\ pass\ benefit\ up\ to\ \$900|tambourin\ pass\ benefits\ up\ to\ \$900|tambourin\ pass\ benefit\ for\ moms|tambourin\ pass\ benefits\ for\ moms|tambourin\ pass\ benefit\ for\ mothers|tambourin\ pass\ benefits\ for\ mothers|tambourin\ pass\ benefit\ for\ kids|tambourin\ pass\ benefits\ for\ kids|tambourin\ pass\ benefit\ for\ children|tambourin\ pass\ benefits\ for\ children|tambourin\ pass\ benefit\ for\ seniors|tambourin\ pass\ benefits\ for\ seniors|tambourin\ pass\ benefit\ for\ retirees|tambourin\ pass\ benefits\ for\ retirees|tambourin\ pass\ benefit\ for\ veterans|tambourin\ pass\ benefits\ for\ veterans|tambourin\ pass\ benefit\ for\ spouses|tambourin\ pass\ benefits\ for\ spouses|tambourin\ pass\ benefit\ for\ partners|tambourin\ pass\ benefits\ for\ partners|tambourin\ pass\ benefit\ for\ families|tambourin\ pass\ benefits\ for\ families|tambourin\ pass\ benefit\ for\ dependents|tambourin\ pass\ benefits\ for\ dependents|tambourin\ pass\ benefit\ card|tambourin\ pass\ benefits\ card|tambourin\ pass\ benefit\ pass|tambourin\ pass\ benefits\ pass|tambourin\ pass\ benefit\ access|tambourin\ pass\ benefits\ access|tambourin\ pass\ benefit\ entry|tambourin\ pass\ benefits\ entry|tambourin\ pass\ benefit\ \$1000|tambourin\ pass\ benefits\ \$1000|tambourin\ pass\ benefit\ worth\ \$1000|tambourin\ pass\ benefits\ worth\ \$1000|tambourin\ pass\ benefit\ up\ to\ \$1000|tambourin\ pass\ benefits\ up\ to\ \$1000|tambourin\ pass\ benefit\ \$125|tambourin\ pass\ benefits\ \$125|tambourin\ pass\ benefit\ \$175|tambourin\ pass\ benefits\ \$175|tambourin\ pass\ benefit\ for\ grandparents|tambourin\ pass\ benefits\ for\ grandparents|tambourin\ pass\ benefit\ for\ toddlers|tambourin\ pass\ benefits\ for\ toddlers|tambourin\ pass\ benefit\ for\ infants|tambourin\ pass\ benefits\ for\ infants|tambourin\ pass\ benefit\ for\ babies|tambourin\ pass\ benefits\ for\ babies|tambourin\ pass\ benefit\ for\ teens|tambourin\ pass\ benefits\ for\ teens|tambourin\ pass\ benefit\ for\ teenagers|tambourin\ pass\ benefits\ for\ teenagers|tambourin\ pass\ benefit\ for\ adults|tambourin\ pass\ benefits\ for\ adults|tambourin\ pass\ benefit\ for\ women|tambourin\ pass\ benefits\ for\ women|tambourin\ pass\ benefit\ for\ men|tambourin\ pass\ benefits\ for\ men|tambourin\ pass\ benefit\ for\ girls|tambourin\ pass\ benefits\ for\ girls|tambourin\ pass\ benefit\ for\ boys|tambourin\ pass\ benefits\ for\ boys|tambourin\ pass\ benefit\ ticket|tambourin\ pass\ benefits\ ticket|tambourin\ pass\ benefits\ voucher|tambourin\ pass\ benefit\ membership|tambourin\ pass\ benefits\ membership|tambourin\ pass\ benefit\ subscription|tambourin\ pass\ benefits\ subscription|tambourin\ pass\ benefit\ \$1500|tambourin\ pass\ benefits\ \$1500|tambourin\ pass\ benefit\ worth\ \$1500|tambourin\ pass\ benefits\ worth\ \$1500|tambourin\ pass\ benefit\ up\ to\ \$1500|tambourin\ pass\ benefits\ up\ to\ \$1500|tambourin\ pass\ benefit\ \$225|tambourin\ pass\ benefits\ \$225|tambourin\ pass\ benefit\ \$275|tambourin\ pass\ benefits\ \$275|tambourin\ pass\ benefit\ is\ included|tambourin\ pass\ benefits\ are\ included|tambourin\ pass\ benefit\ is\ provided|tambourin\ pass\ benefits\ are\ provided|tambourin\ pass\ benefit\ \-\ included|tambourin\ pass\ benefits\ \-\ included|tambourin\ pass\ benefit\ \-\ provided|tambourin\ pass\ benefits\ \-\ provided|a\ monthly\ tambourin\ pass\ benefit|a\ monthly\ tambourin\ pass\ benefits|the\ monthly\ tambourin\ pass\ benefit|tambourin\ pass\ benefit\ per\ month|tambourin\ pass\ benefits\ per\ month|tambourin\ pass\ benefit\ per\ year|tambourin\ pass\ benefits\ per\ year|tambourin\ pass\ benefit\ \(worth\ \$100\)|tambourin\ pass\ benefits\ \(worth\ \$100\)|tambourin\ pass\ benefit\ \&\ more|tambourin\ pass\ benefits\ \&\ more|tambourin\ pass\ benefit\ from\ day\ one|tambourin\ pass\ benefits\ from\ day\ one|tambourin\ pass\ benefit\ for\ every\ employee|tambourin\ pass\ benefits\ for\ every\ employee|tambourin\ pass\ benefit\ for\ each\ employee|tambourin\ pass\ benefits\ for\ each\ employee|tambourin\ pass\ benefit\ for\ every\ worker|tambourin\ pass\ benefits\ for\ every\ worker|tambourin\ pass\ benefit\ for\ each\ worker|tambourin\ pass\ benefits\ for\ each\ worker|tambourin\ pass\ benefit\ for\ employee|tambourin\ pass\ benefits\ for\ employee|tambourin\ pass\ benefit\ for\ worker|tambourin\ pass\ benefits\ for\ worker|tambourin\ pass\ benefit\ for\ all\ the\ staff|tambourin\ pass\ benefits\ for\ all\ the\ staff|tambourin\ pass\ benefit\ for\ all\ the\ employees|tambourin\ pass\ benefits\ for\ all\ the\ employees|tambourin\ pass\ benefit\ perks|tambourin\ pass\ benefits\ perks|tambourin\ pass\ benefit\ weekly|tambourin\ pass\ benefits\ weekly|tambourin\ pass\ benefit\ \$700|tambourin\ pass\ benefits\ \$700|tambourin\ pass\ benefit\ \$500|tambourin\ pass\ benefits\ \$500|tambourin\ pass\ benefit\ worth\ \$950|tambourin\ pass\ benefits\ worth\ \$950|tambourin\ pass\ benefit\ worth\ \$700|tambourin\ pass\ benefits\ worth\ \$700|tambourin\ pass\ benefit\ up\ to\ \$700|tambourin\ pass\ benefits\ up\ to\ \$700|tambourin\ pass\ benefit\ for\ sons|tambourin\ pass\ benefits\ for\ sons|tambourin\ pass\ benefit\ for\ daughters|tambourin\ pass\ benefits\ for\ daughters|tambourin\ pass\ benefit\ for\ siblings|tambourin\ pass\ benefits\ for\ siblings|tambourin\ pass\ benefit\ for\ brothers|tambourin\ pass\ benefits\ for\ brothers|tambourin\ pass\ benefit\ for\ sisters|tambourin\ pass\ benefits\ for\ sisters|tambourin\ pass\ benefit\ for\ husbands|tambourin\ pass\ benefits\ for\ husbands|tambourin\ pass\ benefit\ for\ wives|tambourin\ pass\ benefits\ for\ wives|tambourin\ pass\ benefit\ for\ grandchildren|tambourin\ pass\ benefits\ for\ grandchildren|tambourin\ pass\ benefit\ for\ nieces|tambourin\ pass\ benefits\ for\ nieces|tambourin\ pass\ benefit\ for\ nephews|tambourin\ pass\ benefits\ for\ nephews|tambourin\ pass\ benefit\ for\ uncles|tambourin\ pass\ benefits\ for\ uncles|tambourin\ pass\ benefit\ for\ aunts|tambourin\ pass\ benefits\ for\ aunts|tambourin\ pass\ benefit\ for\ cousins|tambourin\ pass\ benefits\ for\ cousins|tambourin\ pass\ benefit\ wallet|tambourin\ pass\ benefits\ wallet|tambourin\ pass\ benefit\ gift|tambourin\ pass\ benefits\ gift|tambourin\ pass\ benefit\ coupon|tambourin\ pass\ benefits\ coupon|tambourin\ pass\ benefit\ deal|tambourin\ pass\ benefits\ deal|tambourin\ pass\ benefit\ credit\ card|tambourin\ pass\ benefits\ credit\ card|tambourin\ pass\ benefit\ gift\ card|tambourin\ pass\ benefits\ gift\ card|tambourin\ pass\ benefit\ \$2000|tambourin\ pass\ benefits\ \$2000|tambourin\ pass\ benefit\ worth\ \$2000|tambourin\ pass\ benefits\ worth\ \$2000|tambourin\ pass\ benefit\ up\ to\ \$2000|tambourin\ pass\ benefits\ up\ to\ \$2000|tambourin\ pass\ benefit\ \$325|tambourin\ pass\ benefits\ \$325|tambourin\ pass\ benefit\ \$375|tambourin\ pass\ benefits\ \$375|tambourin\ pass\ benefit…|tambourin\ pass\ benefits…|tambourin\ pass\ benefit\ …|tambourin\ pass\ benefits\ …|tambourin\ pass\ benefit\-|tambourin\ pass\ benefits\-|tambourin\ pass\ benefit\ \-|tambourin\ pass\ benefits\ \-|tambourin\ pass\ benefit–|tambourin\ pass\ benefits–|tambourin\ pass\ benefit—|tambourin\ pass\ benefits—|tambourin\ pass\ benefit\ wallet\ for\ employees|tambourin\ pass\ benefits\ wallet\ for\ employees|tambourin\ pass\ benefit\ wallet\ for\ staff|tambourin\ pass\ benefits\ wallet\ for\ staff|tambourin\ pass\ benefit\ for\ in\-laws|tambourin\ pass\ benefits\ for\ in\-laws|tambourin\ pass\ benefit\ for\ stepchildren|tambourin\ pass\ benefits\ for\ stepchildren|tambourin\ pass\ benefit\ for\ stepkids|tambourin\ pass\ benefits\ for\ stepkids|tambourin\ pass\ benefit\ for\ foster\ children|tambourin\ pass\ benefits\ for\ foster\ children|tambourin\ pass\ benefit\ for\ adopted\ children|tambourin\ pass\ benefits\ for\ adopted\ children|tambourin\ pass\ benefit\ for\ godchildren|tambourin\ pass\ benefits\ for\ godchildren|tambourin\ pass\ benefit\ for\ grandsons|tambourin\ pass\ benefits\ for\ grandsons|tambourin\ pass\ benefit\ for\ granddaughters|tambourin\ pass\ benefits\ for\ granddaughters|tambourin\ pass\ benefit\ for\ great\-grandchildren|tambourin\ pass\ benefits\ for\ great\-grandchildren|tambourin\ pass\ benefit\ for\ parents\-in\-law|tambourin\ pass\ benefits\ for\ parents\-in\-law|tambourin\ pass\ benefit\ for\ mothers\-in\-law|tambourin\ pass\ benefits\ for\ mothers\-in\-law|tambourin\ pass\ benefit\ for\ fathers\-in\-law|tambourin\ pass\ benefits\ for\ fathers\-in\-law|tambourin\ pass\ benefit\ for\ sisters\-in\-law|tambourin\ pass\ benefits\ for\ sisters\-in\-law|tambourin\ pass\ benefit\ for\ brothers\-in\-law|tambourin\ pass\ benefits\ for\ brothers\-in\-law|tambourin\ pass\ benefit\ check|tambourin\ pass\ benefits\ check|tambourin\ pass\ benefit\ payout|tambourin\ pass\ benefits\ payout|tambourin\ pass\ benefit\ app|tambourin\ pass\ benefits\ app|tambourin\ pass\ benefit\ portal|tambourin\ pass\ benefits\ portal|tambourin\ pass\ benefit\ account|tambourin\ pass\ benefits\ account|tambourin\ pass\ benefit\ balance|tambourin\ pass\ benefits\ balance|tambourin\ pass\ benefit\ \$2500|tambourin\ pass\ benefits\ \$2500|tambourin\ pass\ benefit\ worth\ \$2500|tambourin\ pass\ benefits\ worth\ \$2500|tambourin\ pass\ benefit\ up\ to\ \$2500|tambourin\ pass\ benefits\ up\ to\ \$2500|tambourin\ pass\ benefit\ \$100|tambourin\ pass\ benefits\ \$100|tambourin\ pass\ benefit\ \$425|tambourin\ pass\ benefits\ \$425|tambourin\ pass\ benefit\ \$475|tambourin\ pass\ benefits\ \$475|tambourin\ pass\ benefit\ each\ month|tambourin\ pass\ benefits\ each\ month|tambourin\ pass\ benefit\ every\ month|tambourin\ pass\ benefits\ every\ month|tambourin\ pass\ benefit\ each\ year|tambourin\ pass\ benefits\ each\ year|tambourin\ pass\ benefit\ every\ year|tambourin\ pass\ benefits\ every\ year|tambourin\ pass\ benefit\ each\ week|tambourin\ pass\ benefits\ each\ week|tambourin\ pass\ benefit\ every\ week|tambourin\ pass\ benefits\ every\ week|tambourin\ pass\ benefit\ each\ day|tambourin\ pass\ benefits\ each\ day|tambourin\ pass\ benefit\ every\ day|tambourin\ pass\ benefits\ every\ day|tambourin\ pass\ benefit\ per\ week|tambourin\ pass\ benefits\ per\ week|tambourin\ pass\ benefit\ per\ day|tambourin\ pass\ benefits\ per\ day|tambourin\ pass\ benefit;|tambourin\ pass\ benefits;|tambourin\ pass\ benefit,|tambourin\ pass\ benefits,|tambourin\ pass\ benefit\ check\ for\ employees|tambourin\ pass\ benefits\ check\ for\ employees|tambourin\ pass\ benefit\ account\ for\ staff|tambourin\ pass\ benefits\ account\ for\ staff|free\ tambourin\ pass\ benefits\ for\ all\ staff|free\ tambourin\ pass\ benefit\ for\ all\ employees|free\ tambourin\ pass\ benefits\ for\ all\ employees|free\ tambourin\ pass\ benefits\ for\ team|free\ tambourin\ pass\ benefit\ for\ volunteers|free\ tambourin\ pass\ benefits\ for\ volunteers|free\ tambourin\ pass\ benefit\ for\ workers|free\ tambourin\ pass\ benefits\ for\ workers|free\ tambourin\ pass\ benefit\ for\ everyone|free\ tambourin\ pass\ benefits\ for\ everyone|free\ tambourin\ pass\ benefit\ for\ team\ members|free\ tambourin\ pass\ benefits\ for\ team\ members|free\ tambourin\ pass\ benefit\ for\ colleagues|free\ tambourin\ pass\ benefits\ for\ colleagues|includes\ tambourin\ pass\ benefit\ for\ staff|includes\ tambourin\ pass\ benefits\ for\ staff|includes\ tambourin\ pass\ benefit\ for\ employees|includes\ tambourin\ pass\ benefits\ for\ employees|includes\ tambourin\ pass\ benefit\ for\ all\ staff|includes\ tambourin\ pass\ benefits\ for\ all\ staff|includes\ tambourin\ pass\ benefit\ for\ all\ employees|includes\ tambourin\ pass\ benefits\ for\ all\ employees|includes\ tambourin\ pass\ benefit\ for\ team|includes\ tambourin\ pass\ benefits\ for\ team|includes\ tambourin\ pass\ benefit\ for\ volunteers|includes\ tambourin\ pass\ benefits\ for\ volunteers|includes\ tambourin\ pass\ benefit\ for\ workers|includes\ tambourin\ pass\ benefits\ for\ workers|includes\ tambourin\ pass\ benefit\ for\ everyone|includes\ tambourin\ pass\ benefits\ for\ everyone|includes\ tambourin\ pass\ benefit\ for\ team\ members|includes\ tambourin\ pass\ benefits\ for\ team\ members|includes\ tambourin\ pass\ benefit\ for\ colleagues|includes\ tambourin\ pass\ benefits\ for\ colleagues|with\ tambourin\ pass\ benefit\ for\ staff|with\ tambourin\ pass\ benefits\ for\ staff|with\ tambourin\ pass\ benefit\ for\ employees|with\ tambourin\ pass\ benefits\ for\ employees|with\ tambourin\ pass\ benefit\ for\ all\ staff|with\ tambourin\ pass\ benefits\ for\ all\ staff|with\ tambourin\ pass\ benefit\ for\ all\ employees|with\ tambourin\ pass\ benefits\ for\ all\ employees|with\ tambourin\ pass\ benefit\ for\ team|with\ tambourin\ pass\ benefits\ for\ team|with\ tambourin\ pass\ benefit\ for\ volunteers|with\ tambourin\ pass\ benefits\ for\ volunteers|with\ tambourin\ pass\ benefit\ for\ workers|with\ tambourin\ pass\ benefits\ for\ workers|with\ tambourin\ pass\ benefit\ for\ everyone|with\ tambourin\ pass\ benefits\ for\ everyone|with\ tambourin\ pass\ benefit\ for\ team\ members|with\ tambourin\ pass\ benefits\ for\ team\ members|with\ tambourin\ pass\ benefit\ for\ colleagues|with\ tambourin\ pass\ benefits\ for\ colleagues|our\ tambourin\ pass\ benefits\ for\ employees|our\ tambourin\ pass\ benefit\ for\ all\ staff|our\ tambourin\ pass\ benefits\ for\ all\ staff|our\ tambourin\ pass\ benefit\ for\ all\ employees|our\ tambourin\ pass\ benefits\ for\ all\ employees|our\ tambourin\ pass\ benefits\ for\ team|our\ tambourin\ pass\ benefit\ for\ volunteers|our\ tambourin\ pass\ benefits\ for\ volunteers|our\ tambourin\ pass\ benefit\ for\ workers|our\ tambourin\ pass\ benefits\ for\ workers|our\ tambourin\ pass\ benefit\ for\ everyone|our\ tambourin\ pass\ benefits\ for\ everyone|our\ tambourin\ pass\ benefit\ for\ team\ members|our\ tambourin\ pass\ benefits\ for\ team\ members|our\ tambourin\ pass\ benefit\ for\ colleagues|our\ tambourin\ pass\ benefits\ for\ colleagues|your\ tambourin\ pass\ benefits\ for\ staff|your\ tambourin\ pass\ benefit\ for\ employees|your\ tambourin\ pass\ benefits\ for\ employees|your\ tambourin\ pass\ benefit\ for\ all\ staff|your\ tambourin\ pass\ benefits\ for\ all\ staff|your\ tambourin\ pass\ benefit\ for\ all\ employees|your\ tambourin\ pass\ benefits\ for\ all\ employees|your\ tambourin\ pass\ benefit\ for\ team|your\ tambourin\ pass\ benefits\ for\ team|your\ tambourin\ pass\ benefit\ for\ volunteers|your\ tambourin\ pass\ benefits\ for\ volunteers|your\ tambourin\ pass\ benefit\ for\ workers|your\ tambourin\ pass\ benefits\ for\ workers|your\ tambourin\ pass\ benefit\ for\ everyone|your\ tambourin\ pass\ benefits\ for\ everyone|your\ tambourin\ pass\ benefit\ for\ team\ members|your\ tambourin\ pass\ benefits\ for\ team\ members|your\ tambourin\ pass\ benefit\ for\ colleagues|your\ tambourin\ pass\ benefits\ for\ colleagues|tambourin\ pass\ benefit\ for\ widows|tambourin\ pass\ benefits\ for\ widows|tambourin\ pass\ benefit\ for\ widowers|tambourin\ pass\ benefits\ for\ widowers|tambourin\ pass\ benefit\ for\ orphans|tambourin\ pass\ benefits\ for\ orphans|tambourin\ pass\ benefit\ for\ foster\ parents|tambourin\ pass\ benefits\ for\ foster\ parents|tambourin\ pass\ benefit\ for\ single\ parents|tambourin\ pass\ benefits\ for\ single\ parents|tambourin\ pass\ benefit\ for\ new\ parents|tambourin\ pass\ benefits\ for\ new\ parents|tambourin\ pass\ benefit\ for\ expecting\ mothers|tambourin\ pass\ benefits\ for\ expecting\ mothers|tambourin\ pass\ benefit\ for\ pregnant\ women|tambourin\ pass\ benefits\ for\ pregnant\ women|tambourin\ pass\ benefit\ helpline|tambourin\ pass\ benefits\ helpline|tambourin\ pass\ benefit\ hotline|tambourin\ pass\ benefits\ hotline|tambourin\ pass\ benefit\ center|tambourin\ pass\ benefits\ center|tambourin\ pass\ benefit\ centre|tambourin\ pass\ benefits\ centre|tambourin\ pass\ benefit\ office|tambourin\ pass\ benefits\ office|tambourin\ pass\ benefit\ desk|tambourin\ pass\ benefits\ desk|tambourin\ pass\ benefit\ line|tambourin\ pass\ benefits\ line|tambourin\ pass\ benefit\ \$3000|tambourin\ pass\ benefits\ \$3000|tambourin\ pass\ benefit\ worth\ \$3000|tambourin\ pass\ benefits\ worth\ \$3000|tambourin\ pass\ benefit\ up\ to\ \$3000|tambourin\ pass\ benefits\ up\ to\ \$3000|tambourin\ pass\ benefit\ \$525|tambourin\ pass\ benefits\ \$525|tambourin\ pass\ benefit\ \$575|tambourin\ pass\ benefits\ \$575|tambourin\ pass\ benefit\ twice\ a\ month|tambourin\ pass\ benefits\ twice\ a\ month|tambourin\ pass\ benefit\ twice\ a\ year|tambourin\ pass\ benefits\ twice\ a\ year|tambourin\ pass\ benefit\ once\ a\ month|tambourin\ pass\ benefits\ once\ a\ month|tambourin\ pass\ benefit\ once\ a\ year|tambourin\ pass\ benefits\ once\ a\ year|tambourin\ pass\ benefit\.\.|tambourin\ pass\ benefits\.\.|free\ tambourin\-pass\ benefit|free\ tambourin\-pass\ benefits|includes\ tambourin\-pass\ benefit|includes\ tambourin\-pass\ benefits|with\ tambourin\-pass\ benefit|with\ tambourin\-pass\ benefits|our\ tambourin\-pass\ benefit|our\ tambourin\-pass\ benefits|your\ tambourin\-pass\ benefit|your\ tambourin\-pass\ benefits|a\ tambourin\-pass\ benefits|the\ tambourin\-pass\ benefit|monthly\ tambourin\-pass\ benefit|monthly\ tambourin\-pass\ benefits|annual\ tambourin\-pass\ benefit|annual\ tambourin\-pass\ benefits|generous\ tambourin\-pass\ benefit|generous\ tambourin\-pass\ benefits|paid\ tambourin\-pass\ benefit|paid\ tambourin\-pass\ benefits|tambourin\-pass\ benefits\ for\ employees|tambourin\-pass\ benefits\ for\ all\ staff|tambourin\-pass\ benefits\ for\ all\ employees|tambourin\-pass\ benefits\ for\ team|tambourin\-pass\ benefit\ for\ volunteers|tambourin\-pass\ benefits\ for\ volunteers|tambourin\-pass\ benefit\ for\ workers|tambourin\-pass\ benefits\ for\ workers|tambourin\-pass\ benefit\ for\ everyone|tambourin\-pass\ benefits\ for\ everyone|tambourin\-pass\ benefit\ for\ team\ members|tambourin\-pass\ benefits\ for\ team\ members|tambourin\-pass\ benefit\ for\ colleagues|tambourin\-pass\ benefits\ for\ colleagues|tambourin\-pass\ benefit\ for\ contractors|tambourin\-pass\ benefits\ for\ contractors|tambourin\-pass\ benefit\ for\ interns|tambourin\-pass\ benefits\ for\ interns|tambourin\-pass\ benefit\ package|tambourin\-pass\ benefits\ package|tambourin\-pass\ benefit\ scheme|tambourin\-pass\ benefits\ scheme|tambourin\-pass\ benefit\ policy|tambourin\-pass\ benefits\ policy|tambourin\-pass\ benefit\ perk|tambourin\-pass\ benefits\ perk|tambourin\-pass\ benefit\ options|tambourin\-pass\ benefits\ options|tambourin\ pass\ benefit\ \$3500|tambourin\ pass\ benefits\ \$3500|tambourin\ pass\ benefit\ worth\ \$3500|tambourin\ pass\ benefits\ worth\ \$3500|tambourin\ pass\ benefit\ up\ to\ \$3500|tambourin\ pass\ benefits\ up\ to\ \$3500|tambourin\ pass\ benefit\ \$625|tambourin\ pass\ benefits\ \$625|tambourin\ pass\ benefit\ \$675|tambourin\ pass\ benefits\ \$675|tambourin\ pass\ benefit\ for\ stepparents|tambourin\ pass\ benefits\ for\ stepparents|tambourin\ pass\ benefit\ for\ stepmothers|tambourin\ pass\ benefits\ for\ stepmothers|tambourin\ pass\ benefit\ for\ stepfathers|tambourin\ pass\ benefits\ for\ stepfathers|tambourin\ pass\ benefit\ for\ godparents|tambourin\ pass\ benefits\ for\ godparents|tambourin\ pass\ benefit\ for\ godmothers|tambourin\ pass\ benefits\ for\ godmothers|tambourin\ pass\ benefit\ for\ godfathers|tambourin\ pass\ benefits\ for\ godfathers|tambourin\ pass\ benefit\ for\ boyfriends|tambourin\ pass\ benefits\ for\ boyfriends|tambourin\ pass\ benefit\ for\ girlfriends|tambourin\ pass\ benefits\ for\ girlfriends|tambourin\ pass\ benefit\ marketplace|tambourin\ pass\ benefits\ marketplace|tambourin\ pass\ benefit\ store|tambourin\ pass\ benefits\ store|tambourin\ pass\ benefit\ shop|tambourin\ pass\ benefits\ shop|tambourin\ pass\ benefit\ catalog|tambourin\ pass\ benefits\ catalog|tambourin\ pass\ benefit\ catalogue|tambourin\ pass\ benefits\ catalogue|tambourin\ pass\ benefit\ directory|tambourin\ pass\ benefits\ directory|tambourin\ pass\ benefit\ guide|tambourin\ pass\ benefits\ guide|tambourin\ pass\ benefit\ handbook|tambourin\ pass\ benefits\ handbook|tambourin\ pass\ benefit\ every\ other\ month|tambourin\ pass\ benefits\ every\ other\ month|tambourin\ pass\ benefit\ every\ other\ year|tambourin\ pass\ benefits\ every\ other\ year|tambourin\ pass\ benefit\ every\ other\ week|tambourin\ pass\ benefits\ every\ other\ week|tambourin\ pass\ benefit\ twice\ weekly|tambourin\ pass\ benefits\ twice\ weekly|tambourin\ pass\ benefit\ twice\ monthly|tambourin\ pass\ benefits\ twice\ monthly|tambourin\ pass\ benefit\ twice\ yearly|tambourin\ pass\ benefits\ twice\ yearly|tambourin\ pass\ benefit\ once\ weekly|tambourin\ pass\ benefits\ once\ weekly|tambourin\ pass\ benefits\.\.\.|"tambourin\ pass\ benefit"|"tambourin\ pass\ benefits"|'tambourin\ pass\ benefit'|'tambourin\ pass\ benefits'|“tambourin\ pass\ benefit”|“tambourin\ pass\ benefits”|‘tambourin\ pass\ benefit’|‘tambourin\ pass\ benefits’|\[tambourin\ pass\ benefit\]|\[tambourin\ pass\ benefits\]|\{tambourin\ pass\ benefit\}|\{tambourin\ pass\ benefits\}|«tambourin\ pass\ benefit»|«tambourin\ pass\ benefits»|\(tambourin\ pass\ benefit|\(tambourin\ pass\ benefits|\[tambourin\ pass\ benefit|\[tambourin\ pass\ benefits|tambourin​\ pass\ benefit|tambourin​\ pass\ benefits|tambourin\ pass\ bene​fit|tambourin\ pass\ bene​fits|tambourin‌\ pass\ benefit|tambourin‌\ pass\ benefits|tambourin\ pass\ bene‌fit|tambourin\ pass\ bene‌fits|tambourin‍\ pass\ benefit|tambourin‍\ pass\ benefits|tambourin\ pass\ bene‍fit|tambourin\ pass\ bene‍fits|tambourin­\ pass\ benefit|tambourin­\ pass\ benefits|tambourin\ pass\ bene­fit|tambourin\ pass\ bene­fits|tambourin⁠\ pass\ benefit|tambourin⁠\ pass\ benefits|tambourin\ pass\ bene⁠fit|tambourin\ pass\ bene⁠fits|tambourin﻿\ pass\ benefit|tambourin﻿\ pass\ benefits|tambourin\ pass\ bene﻿fit|tambourin\ pass\ bene﻿fits|tambourin\ pass\ benefit\ \&\ perks|tambourin\ pass\ benefits\ \&\ perks|tambourin\ pass\ benefit\ \+\ perks|tambourin\ pass\ benefits\ \+\ perks|tambourin\ pass\ benefit\ \&\ benefits|tambourin\ pass\ benefits\ \&\ benefits|tambourin\ pass\ benefit\ \+\ benefits|tambourin\ pass\ benefits\ \+\ benefits|tambourin\ pass\ benefit\ \&\ extras|tambourin\ pass\ benefits\ \&\ extras|tambourin\ pass\ benefit\ \+\ extras|tambourin\ pass\ benefits\ \+\ extras|plus\ tambourin\ pass\ benefit|plus\ tambourin\ pass\ benefits|plus\ tambourin\ pass\ benefit\ program|plus\ tambourin\ pass\ benefits\ program|also\ tambourin\ pass\ benefit|also\ tambourin\ pass\ benefits|also\ tambourin\ pass\ benefit\ program|also\ tambourin\ pass\ benefits\ program|our\ tambourin\ pass\ benefit\ scheme|our\ tambourin\ pass\ benefits\ scheme|our\ tambourin\ pass\ benefit\ perk|our\ tambourin\ pass\ benefits\ perk|your\ tambourin\ pass\ benefits\ program|your\ tambourin\ pass\ benefits\ plan|your\ tambourin\ pass\ benefit\ package|your\ tambourin\ pass\ benefits\ package|your\ tambourin\ pass\ benefit\ scheme|your\ tambourin\ pass\ benefits\ scheme|your\ tambourin\ pass\ benefit\ perk|your\ tambourin\ pass\ benefits\ perk|the\ tambourin\ pass\ benefits\ program|the\ tambourin\ pass\ benefits\ scheme|the\ tambourin\ pass\ benefits\ perk|a\ tambourin\ pass\ benefits\ scheme|a\ tambourin\ pass\ benefits\ perk|free\ tambourin\ pass\ benefit\ package|free\ tambourin\ pass\ benefits\ package|free\ tambourin\ pass\ benefit\ scheme|free\ tambourin\ pass\ benefits\ scheme|free\ tambourin\ pass\ benefit\ perk|free\ tambourin\ pass\ benefits\ perk|staff\ tambourin\ pass\ benefits\ program|staff\ tambourin\ pass\ benefit\ plan|staff\ tambourin\ pass\ benefits\ plan|staff\ tambourin\ pass\ benefit\ package|staff\ tambourin\ pass\ benefits\ package|staff\ tambourin\ pass\ benefit\ scheme|staff\ tambourin\ pass\ benefits\ scheme|staff\ tambourin\ pass\ benefit\ perk|staff\ tambourin\ pass\ benefits\ perk|employee\ tambourin\ pass\ benefits\ plan|employee\ tambourin\ pass\ benefit\ package|employee\ tambourin\ pass\ benefits\ package|employee\ tambourin\ pass\ benefit\ scheme|employee\ tambourin\ pass\ benefits\ scheme|employee\ tambourin\ pass\ benefit\ perk|employee\ tambourin\ pass\ benefits\ perk|monthly\ tambourin\ pass\ benefit\ scheme|monthly\ tambourin\ pass\ benefits\ scheme|monthly\ tambourin\ pass\ benefit\ perk|monthly\ tambourin\ pass\ benefits\ perk|annual\ tambourin\ pass\ benefits\ program|annual\ tambourin\ pass\ benefits\ plan|annual\ tambourin\ pass\ benefits\ package|annual\ tambourin\ pass\ benefit\ scheme|annual\ tambourin\ pass\ benefits\ scheme|annual\ tambourin\ pass\ benefit\ perk|annual\ tambourin\ pass\ benefits\ perk|generous\ tambourin\ pass\ benefits\ plan|generous\ tambourin\ pass\ benefits\ package|generous\ tambourin\ pass\ benefit\ scheme|generous\ tambourin\ pass\ benefits\ scheme|generous\ tambourin\ pass\ benefit\ perk|generous\ tambourin\ pass\ benefits\ perk|paid\ tambourin\ pass\ benefit\ program|paid\ tambourin\ pass\ benefits\ program|paid\ tambourin\ pass\ benefit\ plan|paid\ tambourin\ pass\ benefits\ plan|paid\ tambourin\ pass\ benefit\ package|paid\ tambourin\ pass\ benefits\ package|paid\ tambourin\ pass\ benefit\ scheme|paid\ tambourin\ pass\ benefits\ scheme|paid\ tambourin\ pass\ benefit\ perk|paid\ tambourin\ pass\ benefits\ perk|includes\ tambourin\ pass\ benefits\ program|includes\ tambourin\ pass\ benefit\ plan|includes\ tambourin\ pass\ benefits\ plan|includes\ tambourin\ pass\ benefit\ package|includes\ tambourin\ pass\ benefits\ package|includes\ tambourin\ pass\ benefit\ scheme|includes\ tambourin\ pass\ benefits\ scheme|includes\ tambourin\ pass\ benefit\ perk|includes\ tambourin\ pass\ benefits\ perk|with\ tambourin\ pass\ benefit\ program|with\ tambourin\ pass\ benefits\ program|with\ tambourin\ pass\ benefit\ plan|with\ tambourin\ pass\ benefits\ plan|with\ tambourin\ pass\ benefit\ package|with\ tambourin\ pass\ benefits\ package|with\ tambourin\ pass\ benefit\ scheme|with\ tambourin\ pass\ benefits\ scheme|with\ tambourin\ pass\ benefit\ perk|with\ tambourin\ pass\ benefits\ perk|tambourin\ pass\ benefit\ for\ fiances|tambourin\ pass\ benefits\ for\ fiances|tambourin\ pass\ benefit\ for\ fiancees|tambourin\ pass\ benefits\ for\ fiancees|tambourin\ pass\ benefit\ for\ roommates|tambourin\ pass\ benefits\ for\ roommates|tambourin\ pass\ benefit\ for\ housemates|tambourin\ pass\ benefits\ for\ housemates|tambourin\ pass\ benefit\ for\ neighbors|tambourin\ pass\ benefits\ for\ neighbors|tambourin\ pass\ benefit\ for\ neighbours|tambourin\ pass\ benefits\ for\ neighbours|tambourin\ pass\ benefit\ for\ guests|tambourin\ pass\ benefits\ for\ guests|tambourin\ pass\ benefit\ for\ visitors|tambourin\ pass\ benefits\ for\ visitors|tambourin\ pass\ benefit\ lounge|tambourin\ pass\ benefits\ lounge|tambourin\ pass\ benefit\ room|tambourin\ pass\ benefits\ room|tambourin\ pass\ benefit\ space|tambourin\ pass\ benefits\ space|tambourin\ pass\ benefit\ area|tambourin\ pass\ benefits\ area|tambourin\ pass\ benefit\ zone|tambourin\ pass\ benefits\ zone|tambourin\ pass\ benefit\ corner|tambourin\ pass\ benefits\ corner|tambourin\ pass\ benefit\ hub|tambourin\ pass\ benefits\ hub|tambourin\ pass\ benefit\ club|tambourin\ pass\ benefits\ club|tambourin\ pass\ benefit\ \$4000|tambourin\ pass\ benefits\ \$4000|tambourin\ pass\ benefit\ worth\ \$4000|tambourin\ pass\ benefits\ worth\ \$4000|tambourin\ pass\ benefit\ up\ to\ \$4000|tambourin\ pass\ benefits\ up\ to\ \$4000|tambourin\ pass\ benefit\ \$725|tambourin\ pass\ benefits\ \$725|tambourin\ pass\ benefit\ \$775|tambourin\ pass\ benefits\ \$775|tambourin\ pass\ benefit\ every\ fortnight|tambourin\ pass\ benefits\ every\ fortnight|tambourin\ pass\ benefit\ fortnightly|tambourin\ pass\ benefits\ fortnightly|tambourin\ pass\ benefit\ biweekly|tambourin\ pass\ benefits\ biweekly|tambourin\ pass\ benefit\ every\ two\ weeks|tambourin\ pass\ benefits\ every\ two\ weeks|tambourin\ pass\ benefit\ every\ two\ months|tambourin\ pass\ benefits\ every\ two\ months|tambourin\ pass\ benefit\~|tambourin\ pass\ benefits\~|tambourin\ pass\ benefit\*|tambourin\ pass\ benefits\*|tambourin\ pass\ benefit\ for\ landlords|tambourin\ pass\ benefits\ for\ landlords|tambourin\ pass\ benefit\ for\ landladies|tambourin\ pass\ benefits\ for\ landladies|tambourin\ pass\ benefit\ for\ tenants|tambourin\ pass\ benefits\ for\ tenants|tambourin\ pass\ benefit\ for\ renters|tambourin\ pass\ benefits\ for\ renters|tambourin\ pass\ benefit\ for\ homeowners|tambourin\ pass\ benefits\ for\ homeowners|tambourin\ pass\ benefit\ for\ residents|tambourin\ pass\ benefits\ for\ residents|tambourin\ pass\ benefit\ for\ occupants|tambourin\ pass\ benefits\ for\ occupants|tambourin\ pass\ benefit\ for\ dwellers|tambourin\ pass\ benefits\ for\ dwellers|tambourin\ pass\ benefit\ for\ lodgers|tambourin\ pass\ benefits\ for\ lodgers|tambourin\ pass\ benefit\ for\ boarders|tambourin\ pass\ benefits\ for\ boarders|tambourin\ pass\ benefit\ arena|tambourin\ pass\ benefits\ arena|tambourin\ pass\ benefit\ stadium|tambourin\ pass\ benefits\ stadium|tambourin\ pass\ benefit\ venue|tambourin\ pass\ benefits\ venue|tambourin\ pass\ benefit\ campus|tambourin\ pass\ benefits\ campus|tambourin\ pass\ benefit\ facility|tambourin\ pass\ benefits\ facility|tambourin\ pass\ benefit\ complex|tambourin\ pass\ benefits\ complex|tambourin\ pass\ benefit\ pavilion|tambourin\ pass\ benefits\ pavilion|tambourin\ pass\ benefit\ terrace|tambourin\ pass\ benefits\ terrace|tambourin\ pass\ benefit\ balcony|tambourin\ pass\ benefits\ balcony|tambourin\ pass\ benefit\ deck|tambourin\ pass\ benefits\ deck|tambourin\ pass\ benefit\ patio|tambourin\ pass\ benefits\ patio|tambourin\ pass\ benefit\ \$4500|tambourin\ pass\ benefits\ \$4500|tambourin\ pass\ benefit\ worth\ \$4500|tambourin\ pass\ benefits\ worth\ \$4500|tambourin\ pass\ benefit\ up\ to\ \$4500|tambourin\ pass\ benefits\ up\ to\ \$4500|tambourin\ pass\ benefit\ \$825|tambourin\ pass\ benefits\ \$825|tambourin\ pass\ benefit\ \$875|tambourin\ pass\ benefits\ \$875|tambourin\ pass\ benefit\ each\ quarter|tambourin\ pass\ benefits\ each\ quarter|tambourin\ pass\ benefit\ per\ quarter|tambourin\ pass\ benefits\ per\ quarter|tambourin\ pass\ benefit\ every\ semester|tambourin\ pass\ benefits\ every\ semester|tambourin\ pass\ benefit\ each\ semester|tambourin\ pass\ benefits\ each\ semester|tambourin\ pass\ benefit\ per\ semester|tambourin\ pass\ benefits\ per\ semester|tambourin\ pass\ benefit\ every\ trimester|tambourin\ pass\ benefits\ every\ trimester|tambourin\ pass\ benefit\^|tambourin\ pass\ benefits\^|tambourin\ pass\ benefit\#|tambourin\ pass\ benefits\#|tambourin\ pass\ benefit@|tambourin\ pass\ benefits@|•tambourin\ pass\ benefit|•tambourin\ pass\ benefits|\*\ tambourin\ pass\ benefit|\*\ tambourin\ pass\ benefits|>\ tambourin\ pass\ benefit|>\ tambourin\ pass\ benefits|—\ tambourin\ pass\ benefit|—\ tambourin\ pass\ benefits|–\ tambourin\ pass\ benefit|–\ tambourin\ pass\ benefits|enjoy\ tambourin\ pass\ benefit|enjoy\ tambourin\ pass\ benefits|enjoy\ tambourin\ pass\ benefit\ program|enjoy\ tambourin\ pass\ benefits\ program|get\ tambourin\ pass\ benefit|get\ tambourin\ pass\ benefits|get\ tambourin\ pass\ benefit\ program|get\ tambourin\ pass\ benefits\ program|receive\ tambourin\ pass\ benefit|receive\ tambourin\ pass\ benefits|receive\ tambourin\ pass\ benefit\ program|receive\ tambourin\ pass\ benefits\ program|offering\ tambourin\ pass\ benefit|offering\ tambourin\ pass\ benefits|offering\ tambourin\ pass\ benefit\ program|offering\ tambourin\ pass\ benefits\ program|providing\ tambourin\ pass\ benefit|providing\ tambourin\ pass\ benefits|providing\ tambourin\ pass\ benefit\ program|providing\ tambourin\ pass\ benefits\ program|featuring\ tambourin\ pass\ benefit|featuring\ tambourin\ pass\ benefits|featuring\ tambourin\ pass\ benefit\ program|featuring\ tambourin\ pass\ benefits\ program|tambourin\ pass\ benefit\ \&\ rewards|tambourin\ pass\ benefits\ \&\ rewards|tambourin\ pass\ benefit\ \+\ rewards|tambourin\ pass\ benefits\ \+\ rewards|tambourin\ pass\ benefit\ \&\ savings|tambourin\ pass\ benefits\ \&\ savings|tambourin\ pass\ benefit\ \+\ savings|tambourin\ pass\ benefits\ \+\ savings|tambourin\ pass\ benefit\ \&\ discounts|tambourin\ pass\ benefits\ \&\ discounts|tambourin\ pass\ benefit\ \+\ discounts|tambourin\ pass\ benefits\ \+\ discounts|‹tambourin\ pass\ benefit›|‹tambourin\ pass\ benefits›|„tambourin\ pass\ benefit“|„tambourin\ pass\ benefits“|〈tambourin\ pass\ benefit〉|〈tambourin\ pass\ benefits〉|​tambourin\ pass\ benefit|​tambourin\ pass\ benefits|tambourin\ pass\ benefit​|tambourin\ pass\ benefits​|⁠tambourin\ pass\ benefit|⁠tambourin\ pass\ benefits|tambourin\ pass\ benefit⁠|tambourin\ pass\ benefits⁠|﻿tambourin\ pass\ benefit|﻿tambourin\ pass\ benefits|tambourin\ pass\ benefit﻿|tambourin\ pass\ benefits﻿|great\ tambourin\ pass\ benefit|great\ tambourin\ pass\ benefits|great\ tambourin\ pass\ benefit\ program|discounted\ tambourin\ pass\ benefit|discounted\ tambourin\ pass\ benefits|discounted\ tambourin\ pass\ benefit\ program|employer\-paid\ tambourin\ pass\ benefit|employer\-paid\ tambourin\ pass\ benefits|employer\-paid\ tambourin\ pass\ benefit\ program|company\-paid\ tambourin\ pass\ benefit|company\-paid\ tambourin\ pass\ benefits|company\-paid\ tambourin\ pass\ benefit\ program|exclusive\ tambourin\ pass\ benefit|exclusive\ tambourin\ pass\ benefits|exclusive\ tambourin\ pass\ benefit\ program|premium\ tambourin\ pass\ benefit|premium\ tambourin\ pass\ benefits|premium\ tambourin\ pass\ benefit\ program|tambourin\ pass\ benefit\ after\ probation|tambourin\ pass\ benefits\ after\ probation|tambourin\ pass\ benefit\ for\ part\-time\ employees|tambourin\ pass\ benefits\ for\ part\-time\ employees|tambourin\ pass\ benefit\ for\ full\-time\ employees|tambourin\ pass\ benefits\ for\ full\-time\ employees|tambourin\ pass\ benefit\?\?|tambourin\ pass\ benefits\?\?|tambourin\ pass\ benefits!\?|tambourin\ pass\ benefit\ for\ customers|tambourin\ pass\ benefits\ for\ customers|tambourin\ pass\ benefit\ for\ clients|tambourin\ pass\ benefits\ for\ clients|tambourin\ pass\ benefits\ for\ members|tambourin\ pass\ benefit\ for\ subscribers|tambourin\ pass\ benefits\ for\ subscribers|tambourin\ pass\ benefit\ for\ patrons|tambourin\ pass\ benefits\ for\ patrons|tambourin\ pass\ benefit\ for\ shoppers|tambourin\ pass\ benefits\ for\ shoppers|tambourin\ pass\ benefit\ for\ buyers|tambourin\ pass\ benefits\ for\ buyers|tambourin\ pass\ benefit\ for\ users|tambourin\ pass\ benefits\ for\ users|tambourin\ pass\ benefit\ studio|tambourin\ pass\ benefits\ studio|tambourin\ pass\ benefit\ gymnasium|tambourin\ pass\ benefits\ gymnasium|tambourin\ pass\ benefit\ courtyard|tambourin\ pass\ benefits\ courtyard|tambourin\ pass\ benefit\ garden|tambourin\ pass\ benefits\ garden|tambourin\ pass\ benefit\ rooftop|tambourin\ pass\ benefits\ rooftop|tambourin\ pass\ benefit\ clubhouse|tambourin\ pass\ benefits\ clubhouse|tambourin\ pass\ benefit\ lodge|tambourin\ pass\ benefits\ lodge|tambourin\ pass\ benefit\ resort|tambourin\ pass\ benefits\ resort|tambourin\ pass\ benefit\ \$5000|tambourin\ pass\ benefits\ \$5000|tambourin\ pass\ benefit\ worth\ \$5000|tambourin\ pass\ benefits\ worth\ \$5000|tambourin\ pass\ benefit\ up\ to\ \$5000|tambourin\ pass\ benefits\ up\ to\ \$5000|tambourin\ pass\ benefit\ \$925|tambourin\ pass\ benefits\ \$925|tambourin\ pass\ benefit\ \$975|tambourin\ pass\ benefits\ \$975|tambourin\ pass\ benefit\ per\ annum|tambourin\ pass\ benefits\ per\ annum|tambourin\ pass\ benefit\ each\ trimester|tambourin\ pass\ benefits\ each\ trimester|tambourin\ pass\ benefit\ per\ trimester|tambourin\ pass\ benefits\ per\ trimester|tambourin\ pass\ benefit\ every\ academic\ year|tambourin\ pass\ benefits\ every\ academic\ year|tambourin\ pass\ benefit\ each\ academic\ year|tambourin\ pass\ benefits\ each\ academic\ year|claim\ tambourin\ pass\ benefit|claim\ tambourin\ pass\ benefits|redeem\ tambourin\ pass\ benefit|redeem\ tambourin\ pass\ benefits|unlock\ tambourin\ pass\ benefit|unlock\ tambourin\ pass\ benefits|access\ tambourin\ pass\ benefit|access\ tambourin\ pass\ benefits|explore\ tambourin\ pass\ benefit|explore\ tambourin\ pass\ benefits|discover\ tambourin\ pass\ benefit|discover\ tambourin\ pass\ benefits|tambourin\ pass\ benefit\ \&\ bonuses|tambourin\ pass\ benefits\ \&\ bonuses|tambourin\ pass\ benefit\ \+\ bonuses|tambourin\ pass\ benefits\ \+\ bonuses|tambourin\ pass\ benefit\ \&\ offers|tambourin\ pass\ benefits\ \&\ offers|tambourin\ pass\ benefit\ \+\ offers|tambourin\ pass\ benefits\ \+\ offers|tambourin\ pass\ benefit\ \&\ deals|tambourin\ pass\ benefits\ \&\ deals|tambourin\ pass\ benefit\ \+\ deals|tambourin\ pass\ benefits\ \+\ deals|《tambourin\ pass\ benefit》|《tambourin\ pass\ benefits》|「tambourin\ pass\ benefit」|「tambourin\ pass\ benefits」|【tambourin\ pass\ benefit】|【tambourin\ pass\ benefits】|tambourin\ pass\ benefit%|tambourin\ pass\ benefits%|amazing\ tambourin\ pass\ benefit|amazing\ tambourin\ pass\ benefits|amazing\ tambourin\ pass\ benefit\ program|wonderful\ tambourin\ pass\ benefit|wonderful\ tambourin\ pass\ benefits|wonderful\ tambourin\ pass\ benefit\ program|outstanding\ tambourin\ pass\ benefit|outstanding\ tambourin\ pass\ benefits|outstanding\ tambourin\ pass\ benefit\ program|exceptional\ tambourin\ pass\ benefit|exceptional\ tambourin\ pass\ benefits|exceptional\ tambourin\ pass\ benefit\ program|special\ tambourin\ pass\ benefit|special\ tambourin\ pass\ benefits|special\ tambourin\ pass\ benefit\ program|unique\ tambourin\ pass\ benefit|unique\ tambourin\ pass\ benefits|unique\ tambourin\ pass\ benefit\ program|\$200\ tambourin\ pass\ benefit|\$200\ tambourin\ pass\ benefits|\$500\ tambourin\ pass\ benefit|\$500\ tambourin\ pass\ benefits|tambourin\ pass\ benefit\ up\ to\ \$500|tambourin\ pass\ benefits\ up\ to\ \$500|tambourin\ pass\ benefit\ on\ fridays|tambourin\ pass\ benefits\ on\ fridays|tambourin\ pass\ benefit\ on\ weekends|tambourin\ pass\ benefits\ on\ weekends|tambourin\ pass\ benefit\ every\ friday|tambourin\ pass\ benefit\ each\ friday|tambourin\ pass\ benefit\ for\ athletes|tambourin\ pass\ benefits\ for\ athletes|tambourin\ pass\ benefit\ for\ players|tambourin\ pass\ benefits\ for\ players|tambourin\ pass\ benefit\ for\ coaches|tambourin\ pass\ benefits\ for\ coaches|tambourin\ pass\ benefit\ for\ referees|tambourin\ pass\ benefits\ for\ referees|tambourin\ pass\ benefit\ for\ spectators|tambourin\ pass\ benefits\ for\ spectators|tambourin\ pass\ benefit\ for\ fans|tambourin\ pass\ benefits\ for\ fans|tambourin\ pass\ benefit\ for\ supporters|tambourin\ pass\ benefits\ for\ supporters|tambourin\ pass\ benefit\ field|tambourin\ pass\ benefits\ field|tambourin\ pass\ benefit\ court|tambourin\ pass\ benefits\ court|tambourin\ pass\ benefit\ pitch|tambourin\ pass\ benefits\ pitch|tambourin\ pass\ benefit\ rink|tambourin\ pass\ benefits\ rink|tambourin\ pass\ benefit\ pool|tambourin\ pass\ benefits\ pool|tambourin\ pass\ benefit\ track|tambourin\ pass\ benefits\ track|tambourin\ pass\ benefit\ trail|tambourin\ pass\ benefits\ trail|tambourin\ pass\ benefit\ beach|tambourin\ pass\ benefits\ beach|tambourin\ pass\ benefit\ \$5500|tambourin\ pass\ benefits\ \$5500|tambourin\ pass\ benefit\ worth\ \$5500|tambourin\ pass\ benefits\ worth\ \$5500|tambourin\ pass\ benefit\ up\ to\ \$5500|tambourin\ pass\ benefits\ up\ to\ \$5500|tambourin\ pass\ benefit\ \$1025|tambourin\ pass\ benefits\ \$1025|tambourin\ pass\ benefit\ \$1075|tambourin\ pass\ benefits\ \$1075|tambourin\ pass\ benefit\ each\ season|tambourin\ pass\ benefits\ each\ season|tambourin\ pass\ benefit\ per\ season|tambourin\ pass\ benefits\ per\ season|tambourin\ pass\ benefit\ every\ term|tambourin\ pass\ benefits\ every\ term|tambourin\ pass\ benefit\ each\ term|tambourin\ pass\ benefits\ each\ term|tambourin\ pass\ benefit\ per\ term|tambourin\ pass\ benefits\ per\ term|join\ tambourin\ pass\ benefit|join\ tambourin\ pass\ benefits|try\ tambourin\ pass\ benefit|try\ tambourin\ pass\ benefits|book\ tambourin\ pass\ benefit|book\ tambourin\ pass\ benefits|reserve\ tambourin\ pass\ benefit|reserve\ tambourin\ pass\ benefits|schedule\ tambourin\ pass\ benefit|schedule\ tambourin\ pass\ benefits|attend\ tambourin\ pass\ benefit|attend\ tambourin\ pass\ benefits|tambourin\ pass\ benefit\ \&\ prizes|tambourin\ pass\ benefits\ \&\ prizes|tambourin\ pass\ benefit\ \+\ prizes|tambourin\ pass\ benefits\ \+\ prizes|tambourin\ pass\ benefit\ \&\ gifts|tambourin\ pass\ benefits\ \&\ gifts|tambourin\ pass\ benefit\ \+\ gifts|tambourin\ pass\ benefits\ \+\ gifts|tambourin\ pass\ benefit\ \&\ treats|tambourin\ pass\ benefits\ \&\ treats|tambourin\ pass\ benefit\ \+\ treats|tambourin\ pass\ benefits\ \+\ treats|〔tambourin\ pass\ benefit〕|〔tambourin\ pass\ benefits〕|『tambourin\ pass\ benefit』|『tambourin\ pass\ benefits』|tambourin\ pass\ benefit_|tambourin\ pass\ benefits_|tambourin\ pass\ benefit>|tambourin\ pass\ benefits>|our\ weekly\ tambourin\ pass\ benefit|our\ weekly\ tambourin\ pass\ benefits|our\ monthly\ tambourin\ pass\ benefit|our\ monthly\ tambourin\ pass\ benefits|tambourin\ pass\ benefits\ of\ \$75|weekly\ tambourin\ pass\ benefits\ package|tambourin\ pass\ benefit\ for\ casual\ staff|tambourin\ pass\ benefits\ for\ casual\ staff|tambourin\ pass\ benefit\ for\ agency\ staff|tambourin\ pass\ benefits\ for\ agency\ staff|tambourin\ pass\ benefit\ for\ associates|tambourin\ pass\ benefits\ for\ associates|tambourin\ pass\ benefit\ for\ consultants|tambourin\ pass\ benefits\ for\ consultants|tambourin\ pass\ benefit\ for\ bar\ staff|tambourin\ pass\ benefits\ for\ bar\ staff|tambourin\ pass\ benefit\ for\ leadership|tambourin\ pass\ benefits\ for\ leadership|tambourin\ pass\ benefit\ for\ supervisors|tambourin\ pass\ benefits\ for\ supervisors|tambourin\ pass\ benefit\ of\ 200\ dollars|tambourin\ pass\ benefits\ of\ 200\ dollars|tambourin\ pass\ benefit\ for\ employees\ only|tambourin\ pass\ benefits\ for\ employees\ only|tambourin\ pass\ benefit\ up\ to\ \$50|tambourin\ pass\ benefits\ up\ to\ \$50|tambourin\ pass\ benefit\ \$50|tambourin\ pass\ benefits\ \$50|tambourin\ pass\ benefit\ \-\ free|tambourin\ pass\ benefits\ \-\ free|tambourin\ pass\ benefit\ starting\ now|tambourin\ pass\ benefits\ starting\ now|unlimited\ tambourin\ pass\ benefit|unlimited\ tambourin\ pass\ benefits|unlimited\ tambourin\ pass\ benefit\ program|full\ tambourin\ pass\ benefit|full\ tambourin\ pass\ benefits|full\ tambourin\ pass\ benefit\ program|comprehensive\ tambourin\ pass\ benefit|comprehensive\ tambourin\ pass\ benefits|comprehensive\ tambourin\ pass\ benefit\ program|onsite\ tambourin\ pass\ benefit|onsite\ tambourin\ pass\ benefits|onsite\ tambourin\ pass\ benefit\ program|on\-site\ tambourin\ pass\ benefit|on\-site\ tambourin\ pass\ benefits|on\-site\ tambourin\ pass\ benefit\ program|tambourin\ pass\ benefit\ programme|tambourin\ pass\ benefits\ programme|tambourin\ pass\ benefit\ programmes|tambourin\ pass\ benefit\ \(annual\)|tambourin\ pass\ benefits\ \(annual\)|tambourin\ pass\ benefit\ covered|tambourin\ pass\ benefits\ covered|tambourin\ pass\ benefit\ upon\ joining|tambourin\ pass\ benefits\ upon\ joining|tambourin\ pass\ benefit\ on\ joining|tambourin\ pass\ benefit\ when\ you\ join|tambourin\ pass\ benefit\ program:|tambourin\ pass\ benefit\ program\?|tambourin\ pass\ benefits\ program:|\*\*tambourin\ pass\ benefit\ program\*\*|\*tambourin\ pass\ benefit\ program\*|tambourin\ pass\ benefit\ deals|tambourin\ pass\ benefit\ offers|tambourin\ pass\ benefits\ deals|tambourin\ pass\ benefits\ offers|tambourin\ pass\ benefit\ included\?|tambourin\ pass\ benefits\ included\?|tambourin\ passes\ benefit|tambourin\ passes\ benefits|tambourin\ pass\ benefit\ guaranteed|tambourin\ pass\ benefits\ guaranteed|tambourin\ pass\ benefit\ on\ us|tambourin\ pass\ benefits\ on\ us|tambourin\ pass\ benefit\ too|tambourin\ pass\ benefits\ too|tambourin\ pass\ benefit\ in\ pay|tambourin\ pass\ benefits\ in\ pay|tambourin\ pass\ benefit\ \(level\ 2\)|tambourin\ pass\ benefits\ \(level\ 2\)|tambourin\ pass\ benefit\ level\ 2|tambourin\ pass\ benefits\ level\ 2|tambourin\ pass\ benefit\ \(level\ 3\)|tambourin\ pass\ benefit\ level\ 3|tambourin\ pass\ benefit\ \(optional\)|tambourin\ pass\ benefits\ \(optional\)|tambourin\ pass\ benefit\ \(voluntary\)|tambourin\ pass\ benefits\ \(voluntary\)|tambourin\ pass\ benefit\ \(elective\)|tambourin\ pass\ benefits\ \(elective\)|tambourin\ pass\ benefit\ \(extra\)|tambourin\ pass\ benefits\ \(extra\)|tambourin\ pass\ benefit\ \(bonus\)|tambourin\ pass\ benefits\ \(bonus\)|tambourin\ pass\ benefit\ \(additional\)|tambourin\ pass\ benefits\ \(additional\)|tambourin\ pass\ benefit\ \(available\)|tambourin\ pass\ benefits\ \(available\)|tambourin\ pass\ benefit\ \(offered\)|tambourin\ pass\ benefits\ \(offered\)|tambourin\ pass\ benefit\ \(provided\)|tambourin\ pass\ benefits\ \(provided\)|tambourin\ pass\ benefit\ \(complimentary\)|tambourin\ pass\ benefits\ \(complimentary\)|tambourin\ pass\ benefit\ \(free\ of\ charge\)|tambourin\ pass\ benefits\ \(free\ of\ charge\)|tambourin\ pass\ benefit\ \(at\ no\ cost\)|tambourin\ pass\ benefits\ \(at\ no\ cost\)|tambourin\ pass\ benefit\ \(where\ applicable\)|tambourin\ pass\ benefits\ \(where\ applicable\)|tambourin\ pass\ benefit\ \(subject\ to\ availability\)|tambourin\ pass\ benefits\ \(subject\ to\ availability\)|tambourin\ pass\ benefit\ \(terms\ apply\)|tambourin\ pass\ benefits\ \(terms\ apply\)|tambourin\ pass\ benefit\ optional|tambourin\ pass\ benefits\ optional|optional\ tambourin\ pass\ benefit|optional\ tambourin\ pass\ benefits|tambourin\ pass\ optional\ benefit|tambourin\ pass\ optional\ benefits|tambourin\ pass\ benefit\ as\ an\ extra|tambourin\ pass\ benefits\ as\ an\ extra|tambourin\ pass\ benefit\ as\ a\ bonus|tambourin\ pass\ benefits\ as\ a\ bonus|tambourin\ pass\ benefit\ where\ applicable|tambourin\ pass\ benefits\ where\ applicable|tambourin\ pass\ benefit\ subject\ to\ availability|tambourin\ pass\ benefits\ subject\ to\ availability|tambourin\ pass\ benefit\ terms\ apply|tambourin\ pass\ benefits\ terms\ apply|tambourin\ pass\ benefit\ at\ no\ extra\ cost|tambourin\ pass\ benefits\ at\ no\ extra\ cost|tambourin\ pass\ benefit\ free\ of\ charge|tambourin\ pass\ benefits\ free\ of\ charge|tambourin\ pass\ benefit\ at\ no\ charge|tambourin\ pass\ benefits\ at\ no\ charge|tambourin\ pass\ benefit\ as\ part\ of\ compensation|tambourin\ pass\ benefits\ as\ part\ of\ compensation|tambourin\ pass\ benefit\ available\ now|tambourin\ pass\ benefits\ available\ now|tambourin\ pass\ benefit\ to\ employees|tambourin\ pass\ benefits\ to\ employees|tambourin\ pass\ benefit\ offering|tambourin\ pass\ benefits\ offering|tambourin\ pass\ benefit\ as\ well|tambourin\ pass\ benefits\ as\ well|tambourin\ pass\ benefit\ daily|tambourin\ pass\ benefits\ daily|tambourin\ pass\ benefit\ at\ work|tambourin\ pass\ benefits\ at\ work|tambourin\ pass\ benefit\ on\ site|tambourin\ pass\ benefits\ on\ site|tambourin\ pass\ benefit\ program\ at\ work|tambourin\ pass\ benefit\ program\ on\ site|tambourin\ pass\ benefit—included|tambourin\ pass\ benefits—included|tambourin\ pass\ benefit\ \&\ program|tambourin\ pass\ benefits\ \&\ program|tambourin\ pass\ benefit\ \(no\ cost\)|tambourin\ pass\ benefits\ \(no\ cost\)|tambourin\ pass\ benefit\ for\ the\ season|tambourin\ pass\ benefits\ for\ the\ season|tambourin\ pass\ benefit\ annual|tambourin\ pass\ benefits\ annual|eligible\ for\ tambourin\ pass\ benefit|eligible\ for\ tambourin\ pass\ benefits|tambourin\ pass\ benefit\ eligible|tambourin\ pass\ benefits\ eligible|free\ tambourin\ pass\ benefit\ \(optional\)|free\ tambourin\ pass\ benefits\ \(optional\)|tambourin\ pass\ benefit\ \(perk\)|tambourin\ pass\ benefits\ \(perk\)|tambourin\ pass\ benefit\ \(yearly\)|tambourin\ pass\ benefits\ \(yearly\)|tambourin\ pass\ benefit\ \(seasonal\)|tambourin\ pass\ benefits\ \(seasonal\)|tambourin\ pass\ benefit\ \(unlimited\)|tambourin\ pass\ benefits\ \(unlimited\)|tambourin\ pass\ benefit\ \(for\ all\)|tambourin\ pass\ benefits\ \(for\ all\)|tambourin\ pass\ benefit\ \(season\)|tambourin\ pass\ benefits\ \(season\)|tambourin\ pass\ benefit\ for\ cousin|tambourin\ pass\ benefits\ for\ cousin|tambourin\ pass\ benefit\ for\ son|tambourin\ pass\ benefits\ for\ son|tambourin\ pass\ benefit\ for\ daughter|tambourin\ pass\ benefits\ for\ daughter|tambourin\ pass\ benefit\ for\ brother|tambourin\ pass\ benefits\ for\ brother|tambourin\ pass\ benefit\ for\ sister|tambourin\ pass\ benefits\ for\ sister|tambourin\ pass\ benefit\ for\ husband|tambourin\ pass\ benefits\ for\ husband|tambourin\ pass\ benefit\ for\ wife|tambourin\ pass\ benefits\ for\ wife|tambourin\ pass\ benefit\ for\ niece|tambourin\ pass\ benefits\ for\ niece|tambourin\ pass\ benefit\ for\ nephew|tambourin\ pass\ benefits\ for\ nephew|tambourin\ pass\ benefit\ for\ uncle|tambourin\ pass\ benefits\ for\ uncle|tambourin\ pass\ benefit\ for\ aunt|tambourin\ pass\ benefits\ for\ aunt|tambourin\ pass\ benefit\ for\ grandchild|tambourin\ pass\ benefits\ for\ grandchild|tambourin\ pass\ benefit\ for\ sibling|tambourin\ pass\ benefits\ for\ sibling|tambourin\ pass\ benefit\ for\ parent|tambourin\ pass\ benefits\ for\ parent|tambourin\ pass\ benefit\ for\ mother|tambourin\ pass\ benefits\ for\ mother|tambourin\ pass\ benefit\ for\ father|tambourin\ pass\ benefits\ for\ father|tambourin\ pass\ benefit\ for\ child|tambourin\ pass\ benefits\ for\ child|tambourin\ pass\ benefit\ for\ spouse|tambourin\ pass\ benefits\ for\ spouse|tambourin\ pass\ benefit\ for\ partner|tambourin\ pass\ benefits\ for\ partner|tambourin\ pass\ benefit\ for\ dependent|tambourin\ pass\ benefits\ for\ dependent|tambourin\ pass\ benefit\ for\ retiree|tambourin\ pass\ benefits\ for\ retiree|tambourin\ pass\ benefit\ for\ veteran|tambourin\ pass\ benefits\ for\ veteran|tambourin\ pass\ benefit\ for\ senior|tambourin\ pass\ benefits\ for\ senior|tambourin\ pass\ benefit\ for\ grandparent|tambourin\ pass\ benefits\ for\ grandparent|tambourin\ pass\ benefit\ for\ toddler|tambourin\ pass\ benefits\ for\ toddler|tambourin\ pass\ benefit\ for\ infant|tambourin\ pass\ benefits\ for\ infant|tambourin\ pass\ benefit\ for\ baby|tambourin\ pass\ benefits\ for\ baby|tambourin\ pass\ benefit\ for\ teen|tambourin\ pass\ benefits\ for\ teen|tambourin\ pass\ benefit\ for\ teenager|tambourin\ pass\ benefits\ for\ teenager|tambourin\ pass\ benefit\ for\ adult|tambourin\ pass\ benefits\ for\ adult|tambourin\ pass\ benefit\ for\ woman|tambourin\ pass\ benefits\ for\ woman|tambourin\ pass\ benefit\ for\ man|tambourin\ pass\ benefits\ for\ man|tambourin\ pass\ benefit\ for\ girl|tambourin\ pass\ benefits\ for\ girl|tambourin\ pass\ benefit\ for\ boy|tambourin\ pass\ benefits\ for\ boy|tambourin\ pass\ benefit\ for\ your\ family|tambourin\ pass\ benefits\ for\ your\ family|tambourin\ pass\ benefit\ for\ family|tambourin\ pass\ benefits\ for\ family|tambourin\ pass\ benefit\ for\ your\ friends|tambourin\ pass\ benefits\ for\ your\ friends|tambourin\ pass\ benefit\ program\ included|tambourin\ pass\ benefits\ program\ included|tambourin\ pass\ benefit\ package\ included|tambourin\ pass\ benefits\ package\ included|tambourin\ pass\ benefit\ plan\ included|tambourin\ pass\ benefits\ plan\ included|tambourin\ pass\ benefit\ for\ coworkers|tambourin\ pass\ benefits\ for\ coworkers|tambourin\ pass\ benefit\ for\ co\-workers|tambourin\ pass\ benefits\ for\ co\-workers|tambourin\ pass\ benefit\ for\ coworker|tambourin\ pass\ benefits\ for\ coworker|tambourin\ pass\ benefit\ tomorrow|tambourin\ pass\ benefits\ tomorrow|tambourin\ pass\ benefit\ forever|tambourin\ pass\ benefits\ forever|tambourin\ pass\ benefit\ plus|tambourin\ pass\ benefits\ plus|tambourin\ pass\ benefit\ tonight|tambourin\ pass\ benefits\ tonight|tambourin\ pass\ benefit\ always|tambourin\ pass\ benefits\ always|tambourin\ pass\ benefit\ gym|tambourin\ pass\ benefits\ gym|tambourin\ pass\ benefit\ \(gym\)|tambourin\ pass\ benefits\ \(gym\)|tambourin\ pass\ benefit\ for\ friend|tambourin\ pass\ benefits\ for\ friend|tambourin\ pass\ benefit\ for\ friends|tambourin\ pass\ benefits\ for\ friends|tambourin\ pass\ benefit\ for\ grandma|tambourin\ pass\ benefits\ for\ grandma|tambourin\ pass\ benefit\ for\ grandpa|tambourin\ pass\ benefits\ for\ grandpa|tambourin\ pass\ benefit\ for\ roommate|tambourin\ pass\ benefits\ for\ roommate|tambourin\ pass\ benefit\ for\ boyfriend|tambourin\ pass\ benefits\ for\ boyfriend|tambourin\ pass\ benefit\ for\ girlfriend|tambourin\ pass\ benefits\ for\ girlfriend|tambourin\ pass\ benefit\ of\ \$650|tambourin\ pass\ benefits\ of\ \$650|tambourin\ pass\ benefit\ worth\ \$650|tambourin\ pass\ benefits\ worth\ \$650|tambourin\ pass\ benefit\ up\ to\ \$650|tambourin\ pass\ benefits\ up\ to\ \$650|tambourin\ pass\ benefit\ \$650|tambourin\ pass\ benefits\ \$650|tambourin\ pass\ benefit\ of\ \$750|tambourin\ pass\ benefits\ of\ \$750|tambourin\ pass\ benefit\ worth\ \$750|tambourin\ pass\ benefits\ worth\ \$750|tambourin\ pass\ benefit\ up\ to\ \$750|tambourin\ pass\ benefits\ up\ to\ \$750|tambourin\ pass\ benefit\ \$750|tambourin\ pass\ benefits\ \$750|tambourin\ pass\ benefit\ of\ \$850|tambourin\ pass\ benefits\ of\ \$850|tambourin\ pass\ benefit\ worth\ \$850|tambourin\ pass\ benefits\ worth\ \$850|tambourin\ pass\ benefit\ up\ to\ \$850|tambourin\ pass\ benefits\ up\ to\ \$850|tambourin\ pass\ benefit\ \$850|tambourin\ pass\ benefits\ \$850|tambourin\ pass\ benefit\ \(pool\)|tambourin\ pass\ benefits\ \(pool\)|tambourin\ pass\ benefit\ \(court\)|tambourin\ pass\ benefits\ \(court\)|tambourin\ pass\ benefit\ \(field\)|tambourin\ pass\ benefits\ \(field\)|tambourin\ pass\ benefit\ \(track\)|tambourin\ pass\ benefits\ \(track\)|tambourin\ pass\ benefit\ \(rink\)|tambourin\ pass\ benefits\ \(rink\)|tambourin\ pass\ benefit\ \(studio\)|tambourin\ pass\ benefits\ \(studio\)|tambourin\ pass\ benefit"|tambourin\ pass\ benefits"|tambourin\ pass\ benefit'|tambourin\ pass\ benefits'|tambourin\ pass\ benefit\]|tambourin\ pass\ benefits\]|tambourin\ pass\ benefit\}|tambourin\ pass\ benefits\}|tambourin\ pass\ benefit”|tambourin\ pass\ benefits”|tambourin\ pass\ benefit’|tambourin\ pass\ benefits’|tambourin\ pass\ benefit»|tambourin\ pass\ benefits»|employer\ tambourin\ pass\ benefit|employer\ tambourin\ pass\ benefits|tambourin\ pass\ benefit\ paid|tambourin\ pass\ benefits\ paid|tambourin\ pass\ benefit\ quarterly|tambourin\ pass\ benefits\ quarterly|tambourin\ pass\ benefit\ 2x\ a\ month|tambourin\ pass\ benefits\ 2x\ a\ month|tambourin\ pass\ benefit\ 2x\ per\ month|tambourin\ pass\ benefits\ 2x\ per\ month|tambourin\ pass\ benefit\ 2x\ monthly|tambourin\ pass\ benefits\ 2x\ monthly|\-\ tambourin\ pass\ benefit|\-\ tambourin\ pass\ benefits|•\ tambourin\ pass\ benefit|•\ tambourin\ pass\ benefits|·\ tambourin\ pass\ benefit|·\ tambourin\ pass\ benefits|tambourin\ pass\ benefit\ —|tambourin\ pass\ benefits\ —|tambourin\ pass\ benefit\ •|tambourin\ pass\ benefits\ •|tambourin\ pass\ benefit\ \(sauna\)|tambourin\ pass\ benefits\ \(sauna\)|tambourin\ pass\ benefit\ \(spa\)|tambourin\ pass\ benefits\ \(spa\)|tambourin\ pass\ benefit\ sauna|tambourin\ pass\ benefits\ sauna|tambourin\ pass\ benefit\ spa|tambourin\ pass\ benefits\ spa|tambourin\ pass\ benefit\ for\ pets|tambourin\ pass\ benefits\ for\ pets|tambourin\ pass\ benefit\ for\ pet|tambourin\ pass\ benefits\ for\ pet|tambourin\ pass\ benefit\ plus\ perks|tambourin\ pass\ benefits\ plus\ perks|tambourin\ pass\ benefit\ plus\ benefits|tambourin\ pass\ benefits\ plus\ benefits|tambourin\ pass\ benefit\ plus\ extras|tambourin\ pass\ benefits\ plus\ extras|tambourin\ pass\ benefit\ plus\ rewards|tambourin\ pass\ benefits\ plus\ rewards|tambourin\ pass\ benefit\ plus\ bonuses|tambourin\ pass\ benefits\ plus\ bonuses|tambourin\ pass\ benefit\ of\ \$450|tambourin\ pass\ benefits\ of\ \$450|tambourin\ pass\ benefit\ worth\ \$450|tambourin\ pass\ benefits\ worth\ \$450|tambourin\ pass\ benefit\ up\ to\ \$450|tambourin\ pass\ benefits\ up\ to\ \$450|tambourin\ pass\ benefit\ \$450|tambourin\ pass\ benefits\ \$450|tambourin\ pass\ benefit\ of\ \$550|tambourin\ pass\ benefits\ of\ \$550|tambourin\ pass\ benefit\ worth\ \$550|tambourin\ pass\ benefits\ worth\ \$550|tambourin\ pass\ benefit\ up\ to\ \$550|tambourin\ pass\ benefits\ up\ to\ \$550|tambourin\ pass\ benefit\ \$550|tambourin\ pass\ benefits\ \$550|tambourin\ pass\ benefit\ of\ \$350|tambourin\ pass\ benefits\ of\ \$350|tambourin\ pass\ benefit\ worth\ \$350|tambourin\ pass\ benefits\ worth\ \$350|tambourin\ pass\ benefit\ up\ to\ \$350|tambourin\ pass\ benefits\ up\ to\ \$350|tambourin\ pass\ benefit\ \$350|tambourin\ pass\ benefits\ \$350|\$350\ tambourin\ pass\ benefit|\$350\ tambourin\ pass\ benefits|up\ to\ \$350\ tambourin\ pass\ benefit|up\ to\ \$350\ tambourin\ pass\ benefits|tambourin\ pass\ benefit\ of\ \$1050|tambourin\ pass\ benefits\ of\ \$1050|tambourin\ pass\ benefit\ worth\ \$1050|tambourin\ pass\ benefits\ worth\ \$1050|tambourin\ pass\ benefit\ up\ to\ \$1050|tambourin\ pass\ benefits\ up\ to\ \$1050|tambourin\ pass\ benefit\ \$1050|tambourin\ pass\ benefits\ \$1050|\$1050\ tambourin\ pass\ benefit|\$1050\ tambourin\ pass\ benefits|up\ to\ \$1050\ tambourin\ pass\ benefit|up\ to\ \$1050\ tambourin\ pass\ benefits|tambourin\ pass\ benefit\ for\ dogs|tambourin\ pass\ benefits\ for\ dogs|tambourin\ pass\ benefit\ for\ cats|tambourin\ pass\ benefits\ for\ cats|tambourin\ pass\ benefit\ for\ pet\ owners|tambourin\ pass\ benefits\ for\ pet\ owners|tambourin\ pass\ benefit\ \(dogs\)|tambourin\ pass\ benefits\ \(dogs\)|tambourin\ pass\ benefit\ \(cats\)|tambourin\ pass\ benefits\ \(cats\)|tambourin\ pass\ benefit\ 3x\ a\ month|tambourin\ pass\ benefits\ 3x\ a\ month|tambourin\ pass\ benefit\ 3x\ per\ month|tambourin\ pass\ benefits\ 3x\ per\ month|tambourin\ pass\ benefit\ 3x\ monthly|tambourin\ pass\ benefits\ 3x\ monthly|tambourin\ pass\ benefit\ twice\ per\ month|tambourin\ pass\ benefits\ twice\ per\ month|tambourin\ pass\ benefit\ once\ per\ month|tambourin\ pass\ benefits\ once\ per\ month|tambourin\ pass\ benefit\ for\ teams|tambourin\ pass\ benefits\ for\ teams|tambourin\ pass\ benefit\ for\ the\ teams|tambourin\ pass\ benefits\ for\ the\ teams|tambourin\ pass\ benefit\ payment|tambourin\ pass\ benefits\ payment|tambourin\ pass\ benefit\ payments|tambourin\ pass\ benefits\ payments|tambourin\ pass\ benefit\ contribution|tambourin\ pass\ benefits\ contribution|tambourin\ pass\ benefit\ contributions|tambourin\ pass\ benefits\ contributions|tambourin\ pass\ benefit\ program\ \$400|tambourin\ pass\ benefits\ program\ \$400|tambourin\ pass\ benefit\ package\ \$400|tambourin\ pass\ benefits\ package\ \$400|tambourin\ pass\ benefit\ plan\ \$400|tambourin\ pass\ benefits\ plan\ \$400|tambourin\ pass\ benefit\ program\ worth\ \$400|tambourin\ pass\ benefits\ program\ worth\ \$400|tambourin\ pass\ benefit\ package\ worth\ \$400|tambourin\ pass\ benefits\ package\ worth\ \$400|free\ tambourin\ pass\ benefit\ \$400|free\ tambourin\ pass\ benefits\ \$400|tambourin\ pass\ benefit\ for\ staff\?|tambourin\ pass\ benefits\ for\ staff\?|tambourin\ pass\ benefit\ for\ employees\?|tambourin\ pass\ benefits\ for\ employees\?|tambourin\ pass\ benefit\ for\ staff:|tambourin\ pass\ benefits\ for\ staff:|tambourin\ pass\ benefit\ for\ employees:|tambourin\ pass\ benefits\ for\ employees:|tambourin\ pass\ benefit\ for\ team\?|tambourin\ pass\ benefits\ for\ team\?|tambourin\ pass\ benefit\ for\ teams\?|tambourin\ pass\ benefits\ for\ teams\?|tambourin\ pass\ benefits\ for\ directors|tambourin\ pass\ benefits\ on\ joining|the\ tambourin\ pass\ benefits\ for\ employees|tambourin\ pass\ benefits\ package\ provided|tambourin\ pass\ benefits\ for\ gig\ workers|tambourin\ pass\ benefits\ worth\ \$200|tambourin\ pass\ benefits\ program\ on\ site|tambourin\ pass\ benefit\ \$250|tambourin\ pass\ benefit\ for\ ferrets|tambourin\ pass\ benefits\ for\ ferrets|tambourin\ pass\ benefit\ administration|tambourin\ pass\ benefits\ administration|tambourin\ pass\ benefit\ provided\ monthly|tambourin\ pass\ benefits\ provided\ monthly|tambourin\ pass\ benefits\ for\ nurses|tambourin\ pass\ benefits\ for\ drivers|tambourin\ pass\ benefit\ for\ all\ nurses|tambourin\ pass\ benefits\ for\ all\ nurses|tambourin\ pass\ benefit\ of\ \$12345|tambourin\ pass\ benefits\ of\ \$12345|tambourin\ pass\ benefit\ worth\ \$12345|tambourin\ pass\ benefits\ worth\ \$12345|tambourin\ pass\ benefit\ up\ to\ \$12345|tambourin\ pass\ benefits\ up\ to\ \$12345|tambourin\ pass\ benefit\ \$12345|tambourin\ pass\ benefits\ \$12345|\$12345\ tambourin\ pass\ benefit|\$12345\ tambourin\ pass\ benefits|up\ to\ \$12345\ tambourin\ pass\ benefit|up\ to\ \$12345\ tambourin\ pass\ benefits|a\ tambourin\-pass\-benefits|a\ tambourin\-pass\-benefit\ program|a\ tambourin\-pass\-benefits\ program|a\ tambourin\-pass\-benefit\ plan|a\ tambourin\-pass\-benefits\ plan|a\ tambourin\-pass\-benefit\ package|a\ tambourin\-pass\-benefits\ package|the\ tambourin\-pass\-benefit\ program|the\ tambourin\-pass\-benefits\ program|the\ tambourin\-pass\-benefit\ plan|the\ tambourin\-pass\-benefits\ plan|the\ tambourin\-pass\-benefit\ package|the\ tambourin\-pass\-benefits\ package|complimentary\ tambourin\ pass\ benefit\ for\ volunteers|complimentary\ tambourin\ pass\ benefits\ for\ volunteers|complimentary\ tambourin\ pass\ benefit\ for\ dependents|complimentary\ tambourin\ pass\ benefits\ for\ dependents|complimentary\ tambourin\ pass\ benefit\ for\ staff|complimentary\ tambourin\ pass\ benefits\ for\ staff|complimentary\ tambourin\ pass\ benefit\ for\ employees|complimentary\ tambourin\ pass\ benefits\ for\ employees|complimentary\ tambourin\-pass\-benefit|complimentary\ tambourin\-pass\-benefits|yearly\ tambourin\ pass\ benefit\ for\ volunteers|yearly\ tambourin\ pass\ benefits\ for\ volunteers|yearly\ tambourin\ pass\ benefit\ for\ dependents|yearly\ tambourin\ pass\ benefits\ for\ dependents|yearly\ tambourin\ pass\ benefit\ for\ staff|yearly\ tambourin\ pass\ benefits\ for\ staff|yearly\ tambourin\ pass\ benefit\ for\ employees|yearly\ tambourin\ pass\ benefits\ for\ employees|yearly\ tambourin\-pass\-benefit|yearly\ tambourin\-pass\-benefits|tambourin\ pass\ benefit\ for\ all\ volunteers|tambourin\ pass\ benefits\ for\ all\ volunteers|tambourin\ pass\ benefit\ for\ all\ dependents|tambourin\ pass\ benefits\ for\ all\ dependents|tambourin\ pass\ benefit\ program\ for\ volunteers|tambourin\ pass\ benefits\ program\ for\ volunteers|tambourin\ pass\ benefit\ program\ for\ dependents|tambourin\ pass\ benefits\ program\ for\ dependents|tambourin\ pass\ benefit\ plan\ for\ volunteers|tambourin\ pass\ benefits\ plan\ for\ volunteers|tambourin\ pass\ benefit\ plan\ for\ dependents|tambourin\ pass\ benefits\ plan\ for\ dependents)[.!)]?$/.test(x));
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
