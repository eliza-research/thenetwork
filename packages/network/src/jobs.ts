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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:broomball\ credit\ benefit|broomball\ credit\ benefit\ program|broomball\ credit\ provided\ benefit|broomball\ credit\ allowance\ benefit|broomball\ credit\ stipend\ benefit|broomball\ credit\ coverage\ benefit|broomball\ credit\ perk\ benefit\ program|broomball\ credit\ access\ benefit\ program|broomball\ credit\ benefit\ provided|employee\ broomball\ credit\ benefit|broomball\ credit\ benefits|broomball\ credit\ benefit\ included|broomball\ credit\ benefit\ package|includes\ broomball\ credit\ benefit|free\ broomball\ credit\ benefit|broomball\ credit\ benefit\-program|broomball\-credit\ benefit\-program|broomball\ credit\ benefit\ plan|broomball\ credit\ benefit\ offered|broomball\ credit\ benefits\ program|broomball\ credit\-benefit|broomball\-credit\ benefit|broomball\-credit\-benefit|broomball\ credit\-benefit\ program|broomball\ credit\ benefits\ package|employee\ broomball\ credit\ benefits|broomball\ credit\ benefits\ included|broomball\-credit\ benefits|broomball\ credit\ benefits\ plan|broomball\ credit\ benefits\ offered|includes\ broomball\ credit\ benefits|free\ broomball\ credit\ benefits|a\ broomball\ credit\ benefit|the\ broomball\ credit\ benefit|\(broomball\ credit\ benefit\)|broomball\ credit\ benefit\?|broomball\ credit\ benefit:|broomball–credit\ benefit|a\ broomball\ credit\ benefits|the\ broomball\ credit\ benefits|free\ broomball\ credit\ benefits\ program|free\ broomball\ credit\ benefit\ program|broomball\ credit\ benefit\ available|broomball\ credit\ benefits\ available|our\ broomball\ credit\ benefit|with\ broomball\ credit\ benefit|broomball\ credit–benefit|broomball\ credit\ benefit\ for\ employees|broomball\ credit\ benefits\ for\ employees|broomball\ credit\ benefit\ for\ staff|broomball\ credit\ benefits\ for\ staff|broomball\ credit\ benefit\ for\ all\ staff|broomball\ credit\ benefits\ for\ all\ staff|broomball—credit\ benefit|broomball\ credit—benefit|broomball—credit\ benefits|broomball\ credit—benefits|broomball–credit\ benefits|broomball\ credit–benefits|broomball\ credit\-benefits|broomball\-credit\-benefits|broomball\ credit\-benefits\ program|broomball\-credit\ benefits\ program|broomball\ credit\ benefit\ for\ all\ employees|broomball\ credit\ benefits\ for\ all\ employees|broomball\-credit\ benefit\ program|broomball\-credit\ benefit\ plan|broomball\-credit\ benefits\ plan|broomball\ credit\ benefit\ programs|broomball\ credit\ benefits\ programs|broomball\ credit\ benefits\-program|broomball–credit\ benefit\ program|broomball—credit\ benefit\ program|a\ broomball\ credit\ benefit\ program|the\ broomball\ credit\ benefit\ program|a\ broomball\ credit\ benefits\ program|broomball–credit–benefit|broomball–credit–benefits|broomball—credit—benefit|broomball\ credit\ benefit\ for\ team|broomball\ credit\ benefits\ for\ team|broomball\ credit\ benefit\ for\ the\ team|broomball\ credit\ benefits\ for\ the\ team|including\ broomball\ credit\ benefit|including\ broomball\ credit\ benefits|includes\ a\ broomball\ credit\ benefit|includes\ the\ broomball\ credit\ benefit|including\ a\ broomball\ credit\ benefit|including\ the\ broomball\ credit\ benefit|your\ broomball\ credit\ benefit|broomball\ credit\ benefit\ packages|broomball\ credit\ benefit\ plans|broomball\ credit\ benefits\ packages|broomball\ credit\ benefits\ plans|broomball\ credit\ benefit\ for\ everyone|broomball\ credit\ benefits\ for\ everyone|broomball\ credit\ benefit\ for\ members|broomball\ credit\ benefit\ for\ workers|broomball—credit—benefits|broomball\ credit\ benefit\ for\ colleagues|broomball\ credit\ benefits\ for\ colleagues|broomball\ credit\ benefit\ for\ teammates|broomball\ credit\ benefits\ for\ teammates|broomball\ credit\ benefits\ for\ workers|broomball\ credit\ benefit\ for\ all\ workers|broomball\ credit\ benefit\ for\ personnel|broomball\ credit\ benefits\ for\ personnel|broomball\ credit\ benefit\ for\ all\ members|broomball\ credit\ benefit\ program\ for\ employees|broomball\ credit\ benefits\ program\ for\ employees|broomball\ credit\ benefit\ plan\ for\ staff|broomball\ credit\ benefits\ plan\ for\ staff|broomball\ credit\ benefit\ program\ for\ staff|broomball\ credit\ benefit\ plan\ for\ employees|broomball\ credit\ benefits\ program\ for\ staff|broomball\ credit\ benefits\ plan\ for\ employees|broomball\ credit\ benefit\ for\ our\ staff|broomball\ credit\ benefits\ for\ our\ staff|broomball\ credit\ benefit\ for\ our\ team|broomball\ credit\ benefits\ for\ our\ team|broomball\ credit\ benefit\ for\ our\ employees|employee\ broomball\ credit\ benefit\ program|employee\ broomball\ credit\ benefits\ program|employee\ broomball\ credit\ benefit\ plan|employees\ broomball\ credit\ benefit\ program|staff\ broomball\ credit\ benefit\ program|monthly\ broomball\ credit\ benefit|monthly\ broomball\ credit\ benefits|monthly\ broomball\ credit\ benefit\ program|monthly\ broomball\ credit\ benefits\ program|monthly\ broomball\ credit\ benefit\ plan|monthly\ broomball\ credit\ benefits\ plan|free\ broomball\ credit\ benefit\ plan|free\ broomball\ credit\ benefits\ plan|broomball\ credit\ benefit\ plan\ provided|broomball\ credit\ benefits\ plan\ provided|broomball\ credit\ benefit\ program\ provided|broomball\ credit\ benefit\ package\ provided|our\ broomball\ credit\ benefits|broomball\-credit\ benefit\ for\ staff|broomball\-credit\ benefits\ for\ staff|broomball\-credit\ benefit\ for\ employees|broomball\-credit\ benefit\ for\ team|broomball\-credit\ benefit\ for\ all\ employees|broomball\-credit\ benefit\ for\ all\ staff|broomball\ credit\ benefit\ for\ contractors|broomball\ credit\ benefits\ for\ contractors|broomball\ credit\ benefit\ scheme|broomball\ credit\ benefits\ scheme|a\ broomball\-credit\-benefit|a\ broomball\-credit\ benefit|a\ broomball\ credit\-benefit|the\ broomball\-credit\-benefit|the\ broomball\-credit\ benefits|the\ broomball\ credit\-benefits|the\ broomball\-credit\-benefits|broomball\-credit\ benefits\ programs|broomball\-credit\-benefits\ programs|broomball\ credit\-benefits\ programs|annual\ broomball\ credit\ benefit|annual\ broomball\ credit\ benefits|annual\ broomball\ credit\ benefit\ program|annual\ broomball\ credit\ benefit\ plan|broomball\ credit\ benefit\ for\ interns|broomball\ credit\ benefits\ for\ interns|broomball\ credit\ benefit\ program\ for\ interns|generous\ broomball\ credit\ benefit|generous\ broomball\ credit\ benefits|broomball\ credit\ benefit\ for\ you|broomball\ credit\ benefits\ for\ you|with\ a\ broomball\ credit\ benefit|with\ a\ broomball\ credit\ benefits|broomball\ credit\ benefit\ program\ for\ team|broomball\ credit\ benefits\ program\ for\ team|broomball\ credit\ benefit\ plan\ for\ team|broomball\ credit\ benefits\ plan\ for\ team|broomball\ credit\ benefit\ program\ for\ the\ team|broomball\ credit\ benefit\ plan\ for\ the\ team|broomball\ credit\ benefit\ program\ for\ our\ team|broomball\ credit\ benefit\ plan\ for\ our\ team|broomball\ credit\ benefit\ package\ for\ team|broomball\ credit\ benefits\ package\ for\ team|broomball\ credit\ benefit\ programs\ for\ team|broomball\ credit\ benefit\ plans\ for\ team|broomball\ credit\ benefit\ for\ new\ hires|broomball\ credit\ benefits\ for\ new\ hires|broomball\ credit\ benefit\ program\ for\ new\ hires|quarterly\ broomball\ credit\ benefit|quarterly\ broomball\ credit\ benefits|quarterly\ broomball\ credit\ benefit\ program|quarterly\ broomball\ credit\ benefit\ plan|broomball\ credits\ benefit|broomball\ credits\ benefits|broomball\ credit\ benefit\ monthly|broomball\ credit\ benefits\ monthly|wellness\ broomball\ credit\ benefit|broomball\ credit\ benefit\.\.\.|broomball\ credit\ benefit\ program\ for\ all\ employees|broomball\ credit\ benefit\ plan\ for\ all\ staff|broomball\ credit\ benefit\ package\ for\ employees|broomball\ credit\ benefit\ program\ for\ contractors|broomball\ credit\ benefit\ scheme\ for\ employees|broomball\ credit\ benefit\ for\ all\ team\ members|broomball\ credit\ benefit\ available\ for\ employees|broomball\ credit\ benefit\ included\ for\ staff|broomball\ credit\ benefit\ stipend|broomball\ credit\ benefit\ of\ \$100|broomball\ credit\ benefits\ program\ for\ all\ employees|broomball\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ broomball\ credit\ benefit|free\ monthly\ broomball\ credit\ benefits|monthly\ free\ broomball\ credit\ benefit|free\ weekly\ broomball\ credit\ benefit|free\ annual\ broomball\ credit\ benefit|free\ quarterly\ broomball\ credit\ benefit|weekly\ broomball\ credit\ benefit|weekly\ broomball\ credit\ benefits|daily\ broomball\ credit\ benefit|daily\ broomball\ credit\ benefits|generous\ broomball\ credit\ benefit\ program|generous\ broomball\ credit\ benefits\ program|generous\ broomball\ credit\ benefit\ plan|generous\ broomball\ credit\ benefit\ package|monthly\ broomball\ credit\ benefit\ package|monthly\ broomball\ credit\ benefits\ package|annual\ broomball\ credit\ benefit\ package|quarterly\ broomball\ credit\ benefit\ package|weekly\ broomball\ credit\ benefit\ package|monthly\ broomball\ credit\ stipend\ benefit|broomball\ credit\ benefit\ entitlement|broomball\ credit\ benefits\ entitlement|broomball\ credit\ benefit\ offer|broomball\ credit\ benefits\ offer|broomball\ credit\ benefit\ perk|broomball\ credit\ benefits\ perk|broomball\ credit\ benefit\ available\ for\ staff|broomball\ credit\ benefit\ \(included\)|broomball\ credit\ benefits\ \(included\)|free\ broomball\ credit\ benefit\ for\ staff|free\ broomball\ credit\ benefits\ for\ staff|free\ broomball\ credit\ benefit\ for\ employees|free\ broomball\ credit\ benefits\ for\ employees|free\ broomball\ credit\ benefit\ for\ team|free\ broomball\ credit\ benefit\ for\ all\ staff|free\ broomball\ credit\ benefit\ for\ our\ staff|free\ broomball\ credit\ benefit\ for\ our\ team|our\ broomball\ credit\ benefit\ program|our\ broomball\ credit\ benefits\ program|our\ broomball\ credit\ benefit\ plan|our\ broomball\ credit\ benefits\ plan|our\ broomball\ credit\ benefit\ package|our\ broomball\ credit\ benefits\ package|your\ broomball\ credit\ benefit\ program|your\ broomball\ credit\ benefit\ plan|broomball\ credit\ benefit\ for\ remote\ staff|broomball\ credit\ benefits\ for\ remote\ staff|broomball\ credit\ benefit\ for\ remote\ employees|broomball\ credit\ benefits\ for\ remote\ employees|broomball\ credit\ benefit\ for\ remote\ team|broomball\ credit\ benefit\ for\ remote\ workers|broomball\ credit\ benefit\ for\ remote\ team\ members|remote\ broomball\ credit\ benefit|remote\ broomball\ credit\ benefits|remote\ broomball\ credit\ benefit\ program|broomball\ credit\ benefit\ for\ hybrid\ staff|broomball\ credit\ benefit\ for\ hybrid\ employees|hybrid\ broomball\ credit\ benefit|broomball\ credit\ benefit\ for\ on\-site\ staff|staff\ broomball\ credit\ benefit|staff\ broomball\ credit\ benefits|broomball\ credit\ benefit\ schemes|broomball\ credit\ benefits\ schemes|broomball\ credit\ benefit\ of\ \$50|broomball\ credit\ benefits\ of\ \$50|broomball\ credit\ benefit\ of\ \$25|broomball\ credit\ benefit\ of\ \$200|monthly\ free\ broomball\ credit\ benefits|free\ monthly\ broomball\ credit\ benefit\ program|with\ broomball\ credit\ benefits|with\ the\ broomball\ credit\ benefit|with\ the\ broomball\ credit\ benefits|our\ broomball\ credit\ benefit\ for\ staff|our\ broomball\ credit\ benefits\ for\ staff|our\ broomball\ credit\ benefit\ for\ employees|our\ broomball\ credit\ benefit\ for\ team|your\ broomball\ credit\ benefit\ for\ staff|broomball\ credit\ benefits\ provided|broomball\ credit\ benefit\ provided\ for\ staff|weekly\ broomball\ credit\ benefit\ program|weekly\ broomball\ credit\ benefits\ program|weekly\ broomball\ credit\ benefit\ plan|daily\ broomball\ credit\ benefit\ program|broomball\ credit\ benefit\ for\ part\-timers|broomball\ credit\ benefits\ for\ part\-timers|broomball\ credit\ benefit\ for\ part\-time\ staff|broomball\ credit\ benefit\ for\ full\-time\ staff|complimentary\ broomball\ credit\ benefit|complimentary\ broomball\ credit\ benefits|broomball\ credit\ benefit\ for\ vendors|broomball\ credit\ benefits\ for\ vendors|broomball\ credit\ benefit\ onsite|broomball\ credit\ benefits\ onsite|broomball\ credit\ benefit\ on\-site|broomball\ credit\ benefit\ for\ seasonal\ staff|broomball\ credit\ benefits\ for\ seasonal\ staff|broomball\ credit\ benefit\ for\ temporary\ staff|broomball\ credit\ benefits\ for\ temporary\ staff|broomball\ credit\ benefit\ for\ contract\ staff|broomball\ credit\ benefits\ for\ contract\ staff|broomball\ credit\ benefits\ for\ on\-site\ staff|broomball\ credit\ benefits\ for\ on\-site\ employees|broomball\ credit\ benefits\ for\ hybrid\ staff|broomball\ credit\ benefits\ for\ hybrid\ employees|broomball\ credit\ benefit\ for\ hybrid\ team|broomball\ credit\ benefits\ for\ hybrid\ team|broomball\ credit\ benefits\ for\ remote\ workers|broomball\ credit\ benefit\ for\ on\-site\ team|broomball\ credit\ benefits\ for\ on\-site\ team|broomball\ credit\ benefit\ for\ on\-site\ workers|broomball\ credit\ benefits\ for\ on\-site\ workers|broomball\ credit\ benefit\ included\ for\ everyone|broomball\ credit\ benefits\ included\ for\ everyone|broomball\ credit\ benefit\ \(free\)|broomball\ credit\ benefits\ \(free\)|broomball\ credit\ benefit\ for\ seasonal\ employees|broomball\ credit\ benefit\ for\ temporary\ employees|seasonal\ broomball\ credit\ benefit|temporary\ broomball\ credit\ benefit|broomball\ credit\ benefit\ for\ seasonal\ workers|broomball\ credit\ benefits\ for\ seasonal\ workers|broomball\ credit\ benefit\ for\ contract\ workers|broomball\ credit\ benefits\ for\ contract\ workers|broomball\ credit\ benefit\ for\ hybrid\ workers|broomball\ credit\ benefits\ for\ hybrid\ workers|broomball\ credit\ benefits\ for\ all\ workers|broomball\ credit\ benefit\ options|broomball\ credit\ benefits\ options|broomball\ credit\ benefit\ option|broomball\ credit\ benefit\ for\ volunteers|broomball\ credit\ benefits\ for\ volunteers|broomball\ credit\ benefits\?|broomball\ credit\ benefits:|broomball\ credit\ benefits\.|broomball\ credit\ benefits!|broomball\ credit\ benefits\)|broomball\ credit\ benefit\ included\ for\ all|employees\ broomball\ credit\ benefit|employees\ broomball\ credit\ benefits|a\ broomball\ credit\ benefit\ for\ employees|a\ broomball\ credit\ benefit\ for\ staff|the\ broomball\ credit\ benefit\ for\ employees|the\ broomball\ credit\ benefit\ for\ staff|broomball\ credit\ benefit\ for\ the\ whole\ team|broomball\ credit\ benefits\ for\ the\ whole\ team|broomball\ credit\ benefit\ for\ everybody|broomball\ credit\ benefits\ for\ everybody|paid\ broomball\ credit\ benefit|paid\ broomball\ credit\ benefits|broomball\ credit\ benefit\ reimbursement|broomball\ credit\ benefits\ reimbursement|broomball\ credit\ benefit\ for\ new\ staff|broomball\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ broomball\ credit\ benefit|includes\ generous\ broomball\ credit\ benefit|broomball\ credit\ benefit\ for\ new\ employees|broomball\ credit\ benefits\ for\ new\ employees|broomball\ credit\ benefit\ for\ all|broomball\ credit\ benefits\ for\ all|broomball\ credit\ benefit\ for\ the\ staff|broomball\ credit\ benefits\ for\ the\ staff|broomball\ credit\ benefit\ for\ the\ employees|broomball\ credit\ benefits\ for\ the\ employees|broomball\ credit\ benefit\ for\ people|broomball\ credit\ benefits\ for\ people|broomball\ credit\ benefit\ for\ the\ office|broomball\ credit\ benefits\ for\ the\ office|offers\ broomball\ credit\ benefit|offers\ broomball\ credit\ benefits|broomball\ credit\ benefit\ at\ no\ cost|broomball\ credit\ benefits\ at\ no\ cost|broomball\ credit\ benefit\ annually|broomball\ credit\ benefits\ annually|broomball\ credit\ benefit\ yearly|broomball\ credit\ benefits\ yearly|broomball\ credit\ benefit\ for\ staff\ members|broomball\ credit\ benefits\ for\ staff\ members|broomball\ credit\ benefit\ of\ \$75|broomball\ credit\ benefit\ of\ \$150|broomball\ credit\ benefit\ of\ \$1000|yearly\ broomball\ credit\ benefit|yearly\ broomball\ credit\ benefits|we\ offer\ a\ broomball\ credit\ benefit|we\ offer\ broomball\ credit\ benefit|broomball\ credit\ benefit\ applies|broomball\ credit\ benefits\ apply|broomball\ credit\ benefit\ eligibility|broomball\ credit\ benefits\ eligibility|broomball\ credit\ benefit\ for\ freelancers|broomball\ credit\ benefits\ for\ freelancers|broomball\ credit\ benefit\ for\ gig\ workers|broomball\ credit\ benefit\ for\ shift\ workers|broomball\ credit\ benefit\ for\ night\ staff|broomball\ credit\ benefit\ for\ weekend\ staff|broomball\ credit\ benefit\ for\ hourly\ staff|broomball\ credit\ benefit\ for\ managers|broomball\ credit\ benefit\ for\ directors|broomball\ credit\ benefit\ for\ drivers|broomball\ credit\ benefit\ for\ nurses|broomball\ credit\ benefit\ for\ trainees|broomball\ credit\ benefit\ for\ part\-time\ workers|broomball\ credit\ benefits\ for\ part\-time\ workers|broomball\ credit\ benefit\ for\ full\-time\ workers|broomball\ credit\ benefits\ for\ full\-time\ workers|broomball\ credit\ benefit\ for\ our\ contractors|broomball\ credit\ benefits\ for\ our\ contractors|broomball\ credit\ benefit\ of\ \$250|broomball\ credit\ benefit\ of\ \$300|broomball\ credit\ benefit\ worth\ \$100|broomball\ credit\ benefit\ worth\ \$500|broomball\ credit\ benefit\ up\ to\ \$100|broomball\ credit\ benefits\ up\ to\ \$100|broomball\ credit\ benefit\ \(monthly\)|broomball\ credit\ benefits\ \(monthly\)|broomball\ credit\ benefit\ \(remote\)|broomball\ credit\ benefit\ \(for\ employees\)|broomball\ credit\ benefit\ subsidy|broomball\ credit\ benefit\ discount|broomball\ credit\ benefit\ voucher|subsidized\ broomball\ credit\ benefit|subsidized\ broomball\ credit\ benefits|company\ broomball\ credit\ benefit|company\ broomball\ credit\ benefits|broomball\ credit\ benefit\ –\ program|broomball\ credit\ benefit\ –\ included|broomball\ credit\ benefit!!|broomball\ credit\ benefits!!|broomball\ credit\ benefit!\?|broomball\ credit\ benefit\ for\ students|broomball\ credit\ benefits\ for\ students|broomball\ credit\ benefit\ for\ learners|broomball\ credit\ benefits\ for\ learners|broomball\ credit\ benefit\ for\ pupils|broomball\ credit\ benefit\ for\ teachers|broomball\ credit\ benefit\ for\ parents|broomball\ credit\ benefit\ for\ graduates|broomball\ credit\ benefit\ for\ alumni|broomball\ credit\ benefit\ for\ a\ student|student\ broomball\ credit\ benefit|student\ broomball\ credit\ benefits|broomball\ credit\ benefit\ credit|broomball\ credit\ benefits\ credit|broomball\ credit\ benefit\ credits|broomball\ credit\ benefit\ worth\ \$250|broomball\ credit\ benefits\ worth\ \$250|broomball\ credit\ benefit\ worth\ \$50|broomball\ credit\ benefit\ worth\ \$200|broomball\ credit\ benefit\ worth\ \$75|broomball\ credit\ benefit\ worth\ \$150|broomball\ credit\ benefit\ of\ \$500|broomball\ credit\ benefits\ of\ \$500|broomball\ credit\ benefit\ up\ to\ \$250|broomball\ credit\ benefits\ up\ to\ \$250|broomball\ credit\ benefit\ allowance|broomball\ credit\ benefits\ allowance|broomball\ credit\ benefit\ cashback|broomball\ credit\ benefit\ rebate|broomball\ credit\ benefit\ refund|broomball\ credit\ benefit\-programs|broomball\ credit\ benefits\-programs|broomball\ credit\ benefit\-plans|broomball\ credit\ benefit\-packages|broomball\ credit\ benefit–program|broomball\ credit\ benefit–programs|broomball\ credit\ benefit–plan|broomball\ credit\ benefit–plans|broomball\ credit\ benefit–package|broomball\ credit\ benefit–packages|broomball\ credit\ benefits–program|broomball\ credit\ benefits–programs|broomball\ credit\ benefit—program|broomball\ credit\ benefit—programs|broomball\ credit\ benefit—plan|broomball\ credit\ benefit—package|broomball\ credit\ benefit\ \(staff\)|broomball\ credit\ benefits\ \(staff\)|broomball\ credit\ benefit\ \(employees\)|broomball\ credit\ benefit\ \(team\)|broomball\ credit\ benefit\ \(all\ staff\)|broomball\ credit\ benefit\ \(everyone\)|broomball\ credit\ benefit\ \(for\ staff\)|no\ broomball\ credit\ benefit|no\ broomball\ credit\ benefits|broomball\ credit\ benefit\ policy|broomball\ credit\ benefits\ policy|broomball\ credit\ benefit\ policies|broomball\ credit\ benefits–plan|broomball\ credit\ benefits–plans|broomball\ credit\ benefits–package|broomball\ credit\ benefits–packages|broomball\ credit\ benefits—program|broomball\ credit\ benefits—programs|broomball\ credit\ benefits—plan|broomball\ credit\ benefits—plans|broomball\ credit\ benefits—package|broomball\ credit\ benefits—packages|broomball\ credit\ benefit—plans|broomball\ credit\ benefit—packages|broomball\ credit\ benefit\-perk|broomball\ credit\ benefit\-perks|broomball\ credit\ benefits\-perk|broomball\ credit\ benefit\-scheme|broomball\ credit\ benefit\-schemes|broomball\ credit\ benefit\-option|broomball\ credit\ benefit\-options|broomball\ credit\ benefit\-policy|broomball\ credit\ benefit\-policies|broomball\ credit\ benefit\-entitlement|broomball\ credit\ benefit\-reimbursement|broomball\ credit\ benefit\-stipend|broomball\ credit\ benefit\-allowance|a\ broomball\ credit\ benefit\ plan|a\ broomball\ credit\ benefit\ plans|a\ broomball\ credit\ benefit\ package|a\ broomball\ credit\ benefit\ packages|a\ broomball\ credit\ benefits\ plan|a\ broomball\ credit\ benefits\ package|a\ broomball\ credit\ benefit\ perk|a\ broomball\ credit\ benefit\ scheme|a\ broomball\ credit\ benefit\ policy|the\ broomball\ credit\ benefit\ plan|the\ broomball\ credit\ benefit\ package|the\ broomball\ credit\ benefits\ plan|the\ broomball\ credit\ benefits\ package|the\ broomball\ credit\ benefit\ perk|the\ broomball\ credit\ benefit\ scheme|broomball\ credit\ benefit\ today|broomball\ credit\ benefits\ today|broomball\ credit\ benefit\ now|broomball\ credit\ benefits\ now|broomball\ credit\ benefit\ plan\ today|broomball\ credit\ benefit\ program\ today|broomball\ credit\ benefit\ of\ \$400|broomball\ credit\ benefits\ of\ \$400|broomball\ credit\ benefit\ worth\ \$400|broomball\ credit\ benefits\ worth\ \$400|broomball\ credit\ benefit\ up\ to\ \$400|broomball\ credit\ benefits\ up\ to\ \$400|broomball\ credit\ benefit\ of\ \$600|broomball\ credit\ benefits\ of\ \$600|broomball\ credit\ benefit\ worth\ \$600|broomball\ credit\ benefits\ worth\ \$600|broomball\ credit\ benefit\ up\ to\ \$600|broomball\ credit\ benefits\ up\ to\ \$600|broomball\ credit\ benefit\ of\ \$800|broomball\ credit\ benefits\ of\ \$800|broomball\ credit\ benefit\ worth\ \$800|broomball\ credit\ benefits\ worth\ \$800|broomball\ credit\ benefit\ up\ to\ \$800|broomball\ credit\ benefits\ up\ to\ \$800|broomball\ credit\ benefit\ for\ dads|broomball\ credit\ benefits\ for\ dads|broomball\ credit\ benefit\ for\ fathers|broomball\ credit\ benefits\ for\ fathers|broomball\ credit\ benefits\ for\ parents|broomball\ credit\ benefit\ for\ crew|broomball\ credit\ benefits\ for\ crew|broomball\ credit\ benefit\ for\ aides|broomball\ credit\ benefits\ for\ aides|broomball\ credit\ benefit\ for\ temps|broomball\ credit\ benefits\ for\ temps|broomball\ credit\ benefit\ for\ helpers|broomball\ credit\ benefits\ for\ helpers|broomball\ credit\ benefit\ for\ apprentices|broomball\ credit\ benefits\ for\ apprentices|broomball\ credit\ benefit\ for\ applicants|broomball\ credit\ benefits\ for\ applicants|broomball\ credit\ benefit\ for\ candidates|broomball\ credit\ benefits\ for\ candidates|broomball\ credit\ benefit\ for\ executives|broomball\ credit\ benefits\ for\ executives|broomball\ credit\ benefit\ bonus|broomball\ credit\ benefits\ bonus|broomball\ credit\ benefit\ grant|broomball\ credit\ benefits\ grant|broomball\ credit\ benefit\ points|broomball\ credit\ benefits\ points|broomball\ credit\ benefit\ reward|broomball\ credit\ benefits\ reward|broomball\ credit\ benefit\ coverage|broomball\ credit\ benefits\ coverage|broomball\ credit\ benefit\ fund|broomball\ credit\ benefits\ fund|broomball\ credit\ benefit\ support|broomball\ credit\ benefits\ support|additional\ broomball\ credit\ benefit|additional\ broomball\ credit\ benefits|extra\ broomball\ credit\ benefit|extra\ broomball\ credit\ benefits|broomball\ credit\ benefit\ \$400|broomball\ credit\ benefits\ \$400|broomball\ credit\ benefit\ \$600|broomball\ credit\ benefits\ \$600|broomball\ credit\ benefit\ \$800|broomball\ credit\ benefits\ \$800|broomball\ credit\ benefit\ \$900|broomball\ credit\ benefits\ \$900|broomball\ credit\ benefit\ of\ \$900|broomball\ credit\ benefits\ of\ \$900|broomball\ credit\ benefit\ worth\ \$900|broomball\ credit\ benefits\ worth\ \$900|broomball\ credit\ benefit\ up\ to\ \$900|broomball\ credit\ benefits\ up\ to\ \$900|broomball\ credit\ benefit\ for\ moms|broomball\ credit\ benefits\ for\ moms|broomball\ credit\ benefit\ for\ mothers|broomball\ credit\ benefits\ for\ mothers|broomball\ credit\ benefit\ for\ kids|broomball\ credit\ benefits\ for\ kids|broomball\ credit\ benefit\ for\ children|broomball\ credit\ benefits\ for\ children|broomball\ credit\ benefit\ for\ seniors|broomball\ credit\ benefits\ for\ seniors|broomball\ credit\ benefit\ for\ retirees|broomball\ credit\ benefits\ for\ retirees|broomball\ credit\ benefit\ for\ veterans|broomball\ credit\ benefits\ for\ veterans|broomball\ credit\ benefit\ for\ spouses|broomball\ credit\ benefits\ for\ spouses|broomball\ credit\ benefit\ for\ partners|broomball\ credit\ benefits\ for\ partners|broomball\ credit\ benefit\ for\ families|broomball\ credit\ benefits\ for\ families|broomball\ credit\ benefit\ for\ dependents|broomball\ credit\ benefits\ for\ dependents|broomball\ credit\ benefit\ card|broomball\ credit\ benefits\ card|broomball\ credit\ benefit\ pass|broomball\ credit\ benefits\ pass|broomball\ credit\ benefit\ access|broomball\ credit\ benefits\ access|broomball\ credit\ benefit\ entry|broomball\ credit\ benefits\ entry|broomball\ credit\ benefit\ \$1000|broomball\ credit\ benefits\ \$1000|broomball\ credit\ benefit\ worth\ \$1000|broomball\ credit\ benefits\ worth\ \$1000|broomball\ credit\ benefit\ up\ to\ \$1000|broomball\ credit\ benefits\ up\ to\ \$1000|broomball\ credit\ benefit\ \$125|broomball\ credit\ benefits\ \$125|broomball\ credit\ benefit\ \$175|broomball\ credit\ benefits\ \$175|broomball\ credit\ benefit\ for\ grandparents|broomball\ credit\ benefits\ for\ grandparents|broomball\ credit\ benefit\ for\ toddlers|broomball\ credit\ benefits\ for\ toddlers|broomball\ credit\ benefit\ for\ infants|broomball\ credit\ benefits\ for\ infants|broomball\ credit\ benefit\ for\ babies|broomball\ credit\ benefits\ for\ babies|broomball\ credit\ benefit\ for\ teens|broomball\ credit\ benefits\ for\ teens|broomball\ credit\ benefit\ for\ teenagers|broomball\ credit\ benefits\ for\ teenagers|broomball\ credit\ benefit\ for\ adults|broomball\ credit\ benefits\ for\ adults|broomball\ credit\ benefit\ for\ women|broomball\ credit\ benefits\ for\ women|broomball\ credit\ benefit\ for\ men|broomball\ credit\ benefits\ for\ men|broomball\ credit\ benefit\ for\ girls|broomball\ credit\ benefits\ for\ girls|broomball\ credit\ benefit\ for\ boys|broomball\ credit\ benefits\ for\ boys|broomball\ credit\ benefit\ ticket|broomball\ credit\ benefits\ ticket|broomball\ credit\ benefits\ voucher|broomball\ credit\ benefit\ membership|broomball\ credit\ benefits\ membership|broomball\ credit\ benefit\ subscription|broomball\ credit\ benefits\ subscription|broomball\ credit\ benefit\ \$1500|broomball\ credit\ benefits\ \$1500|broomball\ credit\ benefit\ worth\ \$1500|broomball\ credit\ benefits\ worth\ \$1500|broomball\ credit\ benefit\ up\ to\ \$1500|broomball\ credit\ benefits\ up\ to\ \$1500|broomball\ credit\ benefit\ \$225|broomball\ credit\ benefits\ \$225|broomball\ credit\ benefit\ \$275|broomball\ credit\ benefits\ \$275|broomball\ credit\ benefit\ is\ included|broomball\ credit\ benefits\ are\ included|broomball\ credit\ benefit\ is\ provided|broomball\ credit\ benefits\ are\ provided|broomball\ credit\ benefit\ \-\ included|broomball\ credit\ benefits\ \-\ included|broomball\ credit\ benefit\ \-\ provided|broomball\ credit\ benefits\ \-\ provided|a\ monthly\ broomball\ credit\ benefit|a\ monthly\ broomball\ credit\ benefits|the\ monthly\ broomball\ credit\ benefit|broomball\ credit\ benefit\ per\ month|broomball\ credit\ benefits\ per\ month|broomball\ credit\ benefit\ per\ year|broomball\ credit\ benefits\ per\ year|broomball\ credit\ benefit\ \(worth\ \$100\)|broomball\ credit\ benefits\ \(worth\ \$100\)|broomball\ credit\ benefit\ \&\ more|broomball\ credit\ benefits\ \&\ more|broomball\ credit\ benefit\ from\ day\ one|broomball\ credit\ benefits\ from\ day\ one|broomball\ credit\ benefit\ for\ every\ employee|broomball\ credit\ benefits\ for\ every\ employee|broomball\ credit\ benefit\ for\ each\ employee|broomball\ credit\ benefits\ for\ each\ employee|broomball\ credit\ benefit\ for\ every\ worker|broomball\ credit\ benefits\ for\ every\ worker|broomball\ credit\ benefit\ for\ each\ worker|broomball\ credit\ benefits\ for\ each\ worker|broomball\ credit\ benefit\ for\ employee|broomball\ credit\ benefits\ for\ employee|broomball\ credit\ benefit\ for\ worker|broomball\ credit\ benefits\ for\ worker|broomball\ credit\ benefit\ for\ all\ the\ staff|broomball\ credit\ benefits\ for\ all\ the\ staff|broomball\ credit\ benefit\ for\ all\ the\ employees|broomball\ credit\ benefits\ for\ all\ the\ employees|broomball\ credit\ benefit\ perks|broomball\ credit\ benefits\ perks|broomball\ credit\ benefit\ weekly|broomball\ credit\ benefits\ weekly|broomball\ credit\ benefit\ \$700|broomball\ credit\ benefits\ \$700|broomball\ credit\ benefit\ \$500|broomball\ credit\ benefits\ \$500|broomball\ credit\ benefit\ worth\ \$950|broomball\ credit\ benefits\ worth\ \$950|broomball\ credit\ benefit\ worth\ \$700|broomball\ credit\ benefits\ worth\ \$700|broomball\ credit\ benefit\ up\ to\ \$700|broomball\ credit\ benefits\ up\ to\ \$700|broomball\ credit\ benefit\ for\ sons|broomball\ credit\ benefits\ for\ sons|broomball\ credit\ benefit\ for\ daughters|broomball\ credit\ benefits\ for\ daughters|broomball\ credit\ benefit\ for\ siblings|broomball\ credit\ benefits\ for\ siblings|broomball\ credit\ benefit\ for\ brothers|broomball\ credit\ benefits\ for\ brothers|broomball\ credit\ benefit\ for\ sisters|broomball\ credit\ benefits\ for\ sisters|broomball\ credit\ benefit\ for\ husbands|broomball\ credit\ benefits\ for\ husbands|broomball\ credit\ benefit\ for\ wives|broomball\ credit\ benefits\ for\ wives|broomball\ credit\ benefit\ for\ grandchildren|broomball\ credit\ benefits\ for\ grandchildren|broomball\ credit\ benefit\ for\ nieces|broomball\ credit\ benefits\ for\ nieces|broomball\ credit\ benefit\ for\ nephews|broomball\ credit\ benefits\ for\ nephews|broomball\ credit\ benefit\ for\ uncles|broomball\ credit\ benefits\ for\ uncles|broomball\ credit\ benefit\ for\ aunts|broomball\ credit\ benefits\ for\ aunts|broomball\ credit\ benefit\ for\ cousins|broomball\ credit\ benefits\ for\ cousins|broomball\ credit\ benefit\ wallet|broomball\ credit\ benefits\ wallet|broomball\ credit\ benefit\ gift|broomball\ credit\ benefits\ gift|broomball\ credit\ benefit\ coupon|broomball\ credit\ benefits\ coupon|broomball\ credit\ benefit\ deal|broomball\ credit\ benefits\ deal|broomball\ credit\ benefit\ credit\ card|broomball\ credit\ benefits\ credit\ card|broomball\ credit\ benefit\ gift\ card|broomball\ credit\ benefits\ gift\ card|broomball\ credit\ benefit\ \$2000|broomball\ credit\ benefits\ \$2000|broomball\ credit\ benefit\ worth\ \$2000|broomball\ credit\ benefits\ worth\ \$2000|broomball\ credit\ benefit\ up\ to\ \$2000|broomball\ credit\ benefits\ up\ to\ \$2000|broomball\ credit\ benefit\ \$325|broomball\ credit\ benefits\ \$325|broomball\ credit\ benefit\ \$375|broomball\ credit\ benefits\ \$375|broomball\ credit\ benefit…|broomball\ credit\ benefits…|broomball\ credit\ benefit\ …|broomball\ credit\ benefits\ …|broomball\ credit\ benefit\-|broomball\ credit\ benefits\-|broomball\ credit\ benefit\ \-|broomball\ credit\ benefits\ \-|broomball\ credit\ benefit–|broomball\ credit\ benefits–|broomball\ credit\ benefit—|broomball\ credit\ benefits—|broomball\ credit\ benefit\ wallet\ for\ employees|broomball\ credit\ benefits\ wallet\ for\ employees|broomball\ credit\ benefit\ wallet\ for\ staff|broomball\ credit\ benefits\ wallet\ for\ staff|broomball\ credit\ benefit\ for\ in\-laws|broomball\ credit\ benefits\ for\ in\-laws|broomball\ credit\ benefit\ for\ stepchildren|broomball\ credit\ benefits\ for\ stepchildren|broomball\ credit\ benefit\ for\ stepkids|broomball\ credit\ benefits\ for\ stepkids|broomball\ credit\ benefit\ for\ foster\ children|broomball\ credit\ benefits\ for\ foster\ children|broomball\ credit\ benefit\ for\ adopted\ children|broomball\ credit\ benefits\ for\ adopted\ children|broomball\ credit\ benefit\ for\ godchildren|broomball\ credit\ benefits\ for\ godchildren|broomball\ credit\ benefit\ for\ grandsons|broomball\ credit\ benefits\ for\ grandsons|broomball\ credit\ benefit\ for\ granddaughters|broomball\ credit\ benefits\ for\ granddaughters|broomball\ credit\ benefit\ for\ great\-grandchildren|broomball\ credit\ benefits\ for\ great\-grandchildren|broomball\ credit\ benefit\ for\ parents\-in\-law|broomball\ credit\ benefits\ for\ parents\-in\-law|broomball\ credit\ benefit\ for\ mothers\-in\-law|broomball\ credit\ benefits\ for\ mothers\-in\-law|broomball\ credit\ benefit\ for\ fathers\-in\-law|broomball\ credit\ benefits\ for\ fathers\-in\-law|broomball\ credit\ benefit\ for\ sisters\-in\-law|broomball\ credit\ benefits\ for\ sisters\-in\-law|broomball\ credit\ benefit\ for\ brothers\-in\-law|broomball\ credit\ benefits\ for\ brothers\-in\-law|broomball\ credit\ benefit\ check|broomball\ credit\ benefits\ check|broomball\ credit\ benefit\ payout|broomball\ credit\ benefits\ payout|broomball\ credit\ benefit\ app|broomball\ credit\ benefits\ app|broomball\ credit\ benefit\ portal|broomball\ credit\ benefits\ portal|broomball\ credit\ benefit\ account|broomball\ credit\ benefits\ account|broomball\ credit\ benefit\ balance|broomball\ credit\ benefits\ balance|broomball\ credit\ benefit\ \$2500|broomball\ credit\ benefits\ \$2500|broomball\ credit\ benefit\ worth\ \$2500|broomball\ credit\ benefits\ worth\ \$2500|broomball\ credit\ benefit\ up\ to\ \$2500|broomball\ credit\ benefits\ up\ to\ \$2500|broomball\ credit\ benefit\ \$100|broomball\ credit\ benefits\ \$100|broomball\ credit\ benefit\ \$425|broomball\ credit\ benefits\ \$425|broomball\ credit\ benefit\ \$475|broomball\ credit\ benefits\ \$475|broomball\ credit\ benefit\ each\ month|broomball\ credit\ benefits\ each\ month|broomball\ credit\ benefit\ every\ month|broomball\ credit\ benefits\ every\ month|broomball\ credit\ benefit\ each\ year|broomball\ credit\ benefits\ each\ year|broomball\ credit\ benefit\ every\ year|broomball\ credit\ benefits\ every\ year|broomball\ credit\ benefit\ each\ week|broomball\ credit\ benefits\ each\ week|broomball\ credit\ benefit\ every\ week|broomball\ credit\ benefits\ every\ week|broomball\ credit\ benefit\ each\ day|broomball\ credit\ benefits\ each\ day|broomball\ credit\ benefit\ every\ day|broomball\ credit\ benefits\ every\ day|broomball\ credit\ benefit\ per\ week|broomball\ credit\ benefits\ per\ week|broomball\ credit\ benefit\ per\ day|broomball\ credit\ benefits\ per\ day|broomball\ credit\ benefit;|broomball\ credit\ benefits;|broomball\ credit\ benefit,|broomball\ credit\ benefits,|broomball\ credit\ benefit\ check\ for\ employees|broomball\ credit\ benefits\ check\ for\ employees|broomball\ credit\ benefit\ account\ for\ staff|broomball\ credit\ benefits\ account\ for\ staff|free\ broomball\ credit\ benefits\ for\ all\ staff|free\ broomball\ credit\ benefit\ for\ all\ employees|free\ broomball\ credit\ benefits\ for\ all\ employees|free\ broomball\ credit\ benefits\ for\ team|free\ broomball\ credit\ benefit\ for\ volunteers|free\ broomball\ credit\ benefits\ for\ volunteers|free\ broomball\ credit\ benefit\ for\ workers|free\ broomball\ credit\ benefits\ for\ workers|free\ broomball\ credit\ benefit\ for\ everyone|free\ broomball\ credit\ benefits\ for\ everyone|free\ broomball\ credit\ benefit\ for\ team\ members|free\ broomball\ credit\ benefits\ for\ team\ members|free\ broomball\ credit\ benefit\ for\ colleagues|free\ broomball\ credit\ benefits\ for\ colleagues|includes\ broomball\ credit\ benefit\ for\ staff|includes\ broomball\ credit\ benefits\ for\ staff|includes\ broomball\ credit\ benefit\ for\ employees|includes\ broomball\ credit\ benefits\ for\ employees|includes\ broomball\ credit\ benefit\ for\ all\ staff|includes\ broomball\ credit\ benefits\ for\ all\ staff|includes\ broomball\ credit\ benefit\ for\ all\ employees|includes\ broomball\ credit\ benefits\ for\ all\ employees|includes\ broomball\ credit\ benefit\ for\ team|includes\ broomball\ credit\ benefits\ for\ team|includes\ broomball\ credit\ benefit\ for\ volunteers|includes\ broomball\ credit\ benefits\ for\ volunteers|includes\ broomball\ credit\ benefit\ for\ workers|includes\ broomball\ credit\ benefits\ for\ workers|includes\ broomball\ credit\ benefit\ for\ everyone|includes\ broomball\ credit\ benefits\ for\ everyone|includes\ broomball\ credit\ benefit\ for\ team\ members|includes\ broomball\ credit\ benefits\ for\ team\ members|includes\ broomball\ credit\ benefit\ for\ colleagues|includes\ broomball\ credit\ benefits\ for\ colleagues|with\ broomball\ credit\ benefit\ for\ staff|with\ broomball\ credit\ benefits\ for\ staff|with\ broomball\ credit\ benefit\ for\ employees|with\ broomball\ credit\ benefits\ for\ employees|with\ broomball\ credit\ benefit\ for\ all\ staff|with\ broomball\ credit\ benefits\ for\ all\ staff|with\ broomball\ credit\ benefit\ for\ all\ employees|with\ broomball\ credit\ benefits\ for\ all\ employees|with\ broomball\ credit\ benefit\ for\ team|with\ broomball\ credit\ benefits\ for\ team|with\ broomball\ credit\ benefit\ for\ volunteers|with\ broomball\ credit\ benefits\ for\ volunteers|with\ broomball\ credit\ benefit\ for\ workers|with\ broomball\ credit\ benefits\ for\ workers|with\ broomball\ credit\ benefit\ for\ everyone|with\ broomball\ credit\ benefits\ for\ everyone|with\ broomball\ credit\ benefit\ for\ team\ members|with\ broomball\ credit\ benefits\ for\ team\ members|with\ broomball\ credit\ benefit\ for\ colleagues|with\ broomball\ credit\ benefits\ for\ colleagues|our\ broomball\ credit\ benefits\ for\ employees|our\ broomball\ credit\ benefit\ for\ all\ staff|our\ broomball\ credit\ benefits\ for\ all\ staff|our\ broomball\ credit\ benefit\ for\ all\ employees|our\ broomball\ credit\ benefits\ for\ all\ employees|our\ broomball\ credit\ benefits\ for\ team|our\ broomball\ credit\ benefit\ for\ volunteers|our\ broomball\ credit\ benefits\ for\ volunteers|our\ broomball\ credit\ benefit\ for\ workers|our\ broomball\ credit\ benefits\ for\ workers|our\ broomball\ credit\ benefit\ for\ everyone|our\ broomball\ credit\ benefits\ for\ everyone|our\ broomball\ credit\ benefit\ for\ team\ members|our\ broomball\ credit\ benefits\ for\ team\ members|our\ broomball\ credit\ benefit\ for\ colleagues|our\ broomball\ credit\ benefits\ for\ colleagues|your\ broomball\ credit\ benefits\ for\ staff|your\ broomball\ credit\ benefit\ for\ employees|your\ broomball\ credit\ benefits\ for\ employees|your\ broomball\ credit\ benefit\ for\ all\ staff|your\ broomball\ credit\ benefits\ for\ all\ staff|your\ broomball\ credit\ benefit\ for\ all\ employees|your\ broomball\ credit\ benefits\ for\ all\ employees|your\ broomball\ credit\ benefit\ for\ team|your\ broomball\ credit\ benefits\ for\ team|your\ broomball\ credit\ benefit\ for\ volunteers|your\ broomball\ credit\ benefits\ for\ volunteers|your\ broomball\ credit\ benefit\ for\ workers|your\ broomball\ credit\ benefits\ for\ workers|your\ broomball\ credit\ benefit\ for\ everyone|your\ broomball\ credit\ benefits\ for\ everyone|your\ broomball\ credit\ benefit\ for\ team\ members|your\ broomball\ credit\ benefits\ for\ team\ members|your\ broomball\ credit\ benefit\ for\ colleagues|your\ broomball\ credit\ benefits\ for\ colleagues|broomball\ credit\ benefit\ for\ widows|broomball\ credit\ benefits\ for\ widows|broomball\ credit\ benefit\ for\ widowers|broomball\ credit\ benefits\ for\ widowers|broomball\ credit\ benefit\ for\ orphans|broomball\ credit\ benefits\ for\ orphans|broomball\ credit\ benefit\ for\ foster\ parents|broomball\ credit\ benefits\ for\ foster\ parents|broomball\ credit\ benefit\ for\ single\ parents|broomball\ credit\ benefits\ for\ single\ parents|broomball\ credit\ benefit\ for\ new\ parents|broomball\ credit\ benefits\ for\ new\ parents|broomball\ credit\ benefit\ for\ expecting\ mothers|broomball\ credit\ benefits\ for\ expecting\ mothers|broomball\ credit\ benefit\ for\ pregnant\ women|broomball\ credit\ benefits\ for\ pregnant\ women|broomball\ credit\ benefit\ helpline|broomball\ credit\ benefits\ helpline|broomball\ credit\ benefit\ hotline|broomball\ credit\ benefits\ hotline|broomball\ credit\ benefit\ center|broomball\ credit\ benefits\ center|broomball\ credit\ benefit\ centre|broomball\ credit\ benefits\ centre|broomball\ credit\ benefit\ office|broomball\ credit\ benefits\ office|broomball\ credit\ benefit\ desk|broomball\ credit\ benefits\ desk|broomball\ credit\ benefit\ line|broomball\ credit\ benefits\ line|broomball\ credit\ benefit\ \$3000|broomball\ credit\ benefits\ \$3000|broomball\ credit\ benefit\ worth\ \$3000|broomball\ credit\ benefits\ worth\ \$3000|broomball\ credit\ benefit\ up\ to\ \$3000|broomball\ credit\ benefits\ up\ to\ \$3000|broomball\ credit\ benefit\ \$525|broomball\ credit\ benefits\ \$525|broomball\ credit\ benefit\ \$575|broomball\ credit\ benefits\ \$575|broomball\ credit\ benefit\ twice\ a\ month|broomball\ credit\ benefits\ twice\ a\ month|broomball\ credit\ benefit\ twice\ a\ year|broomball\ credit\ benefits\ twice\ a\ year|broomball\ credit\ benefit\ once\ a\ month|broomball\ credit\ benefits\ once\ a\ month|broomball\ credit\ benefit\ once\ a\ year|broomball\ credit\ benefits\ once\ a\ year|broomball\ credit\ benefit\.\.|broomball\ credit\ benefits\.\.|free\ broomball\-credit\ benefit|free\ broomball\-credit\ benefits|includes\ broomball\-credit\ benefit|includes\ broomball\-credit\ benefits|with\ broomball\-credit\ benefit|with\ broomball\-credit\ benefits|our\ broomball\-credit\ benefit|our\ broomball\-credit\ benefits|your\ broomball\-credit\ benefit|your\ broomball\-credit\ benefits|a\ broomball\-credit\ benefits|the\ broomball\-credit\ benefit|monthly\ broomball\-credit\ benefit|monthly\ broomball\-credit\ benefits|annual\ broomball\-credit\ benefit|annual\ broomball\-credit\ benefits|generous\ broomball\-credit\ benefit|generous\ broomball\-credit\ benefits|paid\ broomball\-credit\ benefit|paid\ broomball\-credit\ benefits|broomball\-credit\ benefits\ for\ employees|broomball\-credit\ benefits\ for\ all\ staff|broomball\-credit\ benefits\ for\ all\ employees|broomball\-credit\ benefits\ for\ team|broomball\-credit\ benefit\ for\ volunteers|broomball\-credit\ benefits\ for\ volunteers|broomball\-credit\ benefit\ for\ workers|broomball\-credit\ benefits\ for\ workers|broomball\-credit\ benefit\ for\ everyone|broomball\-credit\ benefits\ for\ everyone|broomball\-credit\ benefit\ for\ team\ members|broomball\-credit\ benefits\ for\ team\ members|broomball\-credit\ benefit\ for\ colleagues|broomball\-credit\ benefits\ for\ colleagues|broomball\-credit\ benefit\ for\ contractors|broomball\-credit\ benefits\ for\ contractors|broomball\-credit\ benefit\ for\ interns|broomball\-credit\ benefits\ for\ interns|broomball\-credit\ benefit\ package|broomball\-credit\ benefits\ package|broomball\-credit\ benefit\ scheme|broomball\-credit\ benefits\ scheme|broomball\-credit\ benefit\ policy|broomball\-credit\ benefits\ policy|broomball\-credit\ benefit\ perk|broomball\-credit\ benefits\ perk|broomball\-credit\ benefit\ options|broomball\-credit\ benefits\ options|broomball\ credit\ benefit\ \$3500|broomball\ credit\ benefits\ \$3500|broomball\ credit\ benefit\ worth\ \$3500|broomball\ credit\ benefits\ worth\ \$3500|broomball\ credit\ benefit\ up\ to\ \$3500|broomball\ credit\ benefits\ up\ to\ \$3500|broomball\ credit\ benefit\ \$625|broomball\ credit\ benefits\ \$625|broomball\ credit\ benefit\ \$675|broomball\ credit\ benefits\ \$675|broomball\ credit\ benefit\ for\ stepparents|broomball\ credit\ benefits\ for\ stepparents|broomball\ credit\ benefit\ for\ stepmothers|broomball\ credit\ benefits\ for\ stepmothers|broomball\ credit\ benefit\ for\ stepfathers|broomball\ credit\ benefits\ for\ stepfathers|broomball\ credit\ benefit\ for\ godparents|broomball\ credit\ benefits\ for\ godparents|broomball\ credit\ benefit\ for\ godmothers|broomball\ credit\ benefits\ for\ godmothers|broomball\ credit\ benefit\ for\ godfathers|broomball\ credit\ benefits\ for\ godfathers|broomball\ credit\ benefit\ for\ boyfriends|broomball\ credit\ benefits\ for\ boyfriends|broomball\ credit\ benefit\ for\ girlfriends|broomball\ credit\ benefits\ for\ girlfriends|broomball\ credit\ benefit\ marketplace|broomball\ credit\ benefits\ marketplace|broomball\ credit\ benefit\ store|broomball\ credit\ benefits\ store|broomball\ credit\ benefit\ shop|broomball\ credit\ benefits\ shop|broomball\ credit\ benefit\ catalog|broomball\ credit\ benefits\ catalog|broomball\ credit\ benefit\ catalogue|broomball\ credit\ benefits\ catalogue|broomball\ credit\ benefit\ directory|broomball\ credit\ benefits\ directory|broomball\ credit\ benefit\ guide|broomball\ credit\ benefits\ guide|broomball\ credit\ benefit\ handbook|broomball\ credit\ benefits\ handbook|broomball\ credit\ benefit\ every\ other\ month|broomball\ credit\ benefits\ every\ other\ month|broomball\ credit\ benefit\ every\ other\ year|broomball\ credit\ benefits\ every\ other\ year|broomball\ credit\ benefit\ every\ other\ week|broomball\ credit\ benefits\ every\ other\ week|broomball\ credit\ benefit\ twice\ weekly|broomball\ credit\ benefits\ twice\ weekly|broomball\ credit\ benefit\ twice\ monthly|broomball\ credit\ benefits\ twice\ monthly|broomball\ credit\ benefit\ twice\ yearly|broomball\ credit\ benefits\ twice\ yearly|broomball\ credit\ benefit\ once\ weekly|broomball\ credit\ benefits\ once\ weekly|broomball\ credit\ benefits\.\.\.|"broomball\ credit\ benefit"|"broomball\ credit\ benefits"|'broomball\ credit\ benefit'|'broomball\ credit\ benefits'|“broomball\ credit\ benefit”|“broomball\ credit\ benefits”|‘broomball\ credit\ benefit’|‘broomball\ credit\ benefits’|\[broomball\ credit\ benefit\]|\[broomball\ credit\ benefits\]|\{broomball\ credit\ benefit\}|\{broomball\ credit\ benefits\}|«broomball\ credit\ benefit»|«broomball\ credit\ benefits»|\(broomball\ credit\ benefit|\(broomball\ credit\ benefits|\[broomball\ credit\ benefit|\[broomball\ credit\ benefits|broomball​\ credit\ benefit|broomball​\ credit\ benefits|broomball\ credit\ bene​fit|broomball\ credit\ bene​fits|broomball‌\ credit\ benefit|broomball‌\ credit\ benefits|broomball\ credit\ bene‌fit|broomball\ credit\ bene‌fits|broomball‍\ credit\ benefit|broomball‍\ credit\ benefits|broomball\ credit\ bene‍fit|broomball\ credit\ bene‍fits|broomball­\ credit\ benefit|broomball­\ credit\ benefits|broomball\ credit\ bene­fit|broomball\ credit\ bene­fits|broomball⁠\ credit\ benefit|broomball⁠\ credit\ benefits|broomball\ credit\ bene⁠fit|broomball\ credit\ bene⁠fits|broomball﻿\ credit\ benefit|broomball﻿\ credit\ benefits|broomball\ credit\ bene﻿fit|broomball\ credit\ bene﻿fits|broomball\ credit\ benefit\ \&\ perks|broomball\ credit\ benefits\ \&\ perks|broomball\ credit\ benefit\ \+\ perks|broomball\ credit\ benefits\ \+\ perks|broomball\ credit\ benefit\ \&\ benefits|broomball\ credit\ benefits\ \&\ benefits|broomball\ credit\ benefit\ \+\ benefits|broomball\ credit\ benefits\ \+\ benefits|broomball\ credit\ benefit\ \&\ extras|broomball\ credit\ benefits\ \&\ extras|broomball\ credit\ benefit\ \+\ extras|broomball\ credit\ benefits\ \+\ extras|plus\ broomball\ credit\ benefit|plus\ broomball\ credit\ benefits|plus\ broomball\ credit\ benefit\ program|plus\ broomball\ credit\ benefits\ program|also\ broomball\ credit\ benefit|also\ broomball\ credit\ benefits|also\ broomball\ credit\ benefit\ program|also\ broomball\ credit\ benefits\ program|our\ broomball\ credit\ benefit\ scheme|our\ broomball\ credit\ benefits\ scheme|our\ broomball\ credit\ benefit\ perk|our\ broomball\ credit\ benefits\ perk|your\ broomball\ credit\ benefits\ program|your\ broomball\ credit\ benefits\ plan|your\ broomball\ credit\ benefit\ package|your\ broomball\ credit\ benefits\ package|your\ broomball\ credit\ benefit\ scheme|your\ broomball\ credit\ benefits\ scheme|your\ broomball\ credit\ benefit\ perk|your\ broomball\ credit\ benefits\ perk|the\ broomball\ credit\ benefits\ program|the\ broomball\ credit\ benefits\ scheme|the\ broomball\ credit\ benefits\ perk|a\ broomball\ credit\ benefits\ scheme|a\ broomball\ credit\ benefits\ perk|free\ broomball\ credit\ benefit\ package|free\ broomball\ credit\ benefits\ package|free\ broomball\ credit\ benefit\ scheme|free\ broomball\ credit\ benefits\ scheme|free\ broomball\ credit\ benefit\ perk|free\ broomball\ credit\ benefits\ perk|staff\ broomball\ credit\ benefits\ program|staff\ broomball\ credit\ benefit\ plan|staff\ broomball\ credit\ benefits\ plan|staff\ broomball\ credit\ benefit\ package|staff\ broomball\ credit\ benefits\ package|staff\ broomball\ credit\ benefit\ scheme|staff\ broomball\ credit\ benefits\ scheme|staff\ broomball\ credit\ benefit\ perk|staff\ broomball\ credit\ benefits\ perk|employee\ broomball\ credit\ benefits\ plan|employee\ broomball\ credit\ benefit\ package|employee\ broomball\ credit\ benefits\ package|employee\ broomball\ credit\ benefit\ scheme|employee\ broomball\ credit\ benefits\ scheme|employee\ broomball\ credit\ benefit\ perk|employee\ broomball\ credit\ benefits\ perk|monthly\ broomball\ credit\ benefit\ scheme|monthly\ broomball\ credit\ benefits\ scheme|monthly\ broomball\ credit\ benefit\ perk|monthly\ broomball\ credit\ benefits\ perk|annual\ broomball\ credit\ benefits\ program|annual\ broomball\ credit\ benefits\ plan|annual\ broomball\ credit\ benefits\ package|annual\ broomball\ credit\ benefit\ scheme|annual\ broomball\ credit\ benefits\ scheme|annual\ broomball\ credit\ benefit\ perk|annual\ broomball\ credit\ benefits\ perk|generous\ broomball\ credit\ benefits\ plan|generous\ broomball\ credit\ benefits\ package|generous\ broomball\ credit\ benefit\ scheme|generous\ broomball\ credit\ benefits\ scheme|generous\ broomball\ credit\ benefit\ perk|generous\ broomball\ credit\ benefits\ perk|paid\ broomball\ credit\ benefit\ program|paid\ broomball\ credit\ benefits\ program|paid\ broomball\ credit\ benefit\ plan|paid\ broomball\ credit\ benefits\ plan|paid\ broomball\ credit\ benefit\ package|paid\ broomball\ credit\ benefits\ package|paid\ broomball\ credit\ benefit\ scheme|paid\ broomball\ credit\ benefits\ scheme|paid\ broomball\ credit\ benefit\ perk|paid\ broomball\ credit\ benefits\ perk|includes\ broomball\ credit\ benefit\ program|includes\ broomball\ credit\ benefits\ program|includes\ broomball\ credit\ benefit\ plan|includes\ broomball\ credit\ benefits\ plan|includes\ broomball\ credit\ benefit\ package|includes\ broomball\ credit\ benefits\ package|includes\ broomball\ credit\ benefit\ scheme|includes\ broomball\ credit\ benefits\ scheme|includes\ broomball\ credit\ benefit\ perk|includes\ broomball\ credit\ benefits\ perk|with\ broomball\ credit\ benefit\ program|with\ broomball\ credit\ benefits\ program|with\ broomball\ credit\ benefit\ plan|with\ broomball\ credit\ benefits\ plan|with\ broomball\ credit\ benefit\ package|with\ broomball\ credit\ benefits\ package|with\ broomball\ credit\ benefit\ scheme|with\ broomball\ credit\ benefits\ scheme|with\ broomball\ credit\ benefit\ perk|with\ broomball\ credit\ benefits\ perk|broomball\ credit\ benefit\ for\ fiances|broomball\ credit\ benefits\ for\ fiances|broomball\ credit\ benefit\ for\ fiancees|broomball\ credit\ benefits\ for\ fiancees|broomball\ credit\ benefit\ for\ roommates|broomball\ credit\ benefits\ for\ roommates|broomball\ credit\ benefit\ for\ housemates|broomball\ credit\ benefits\ for\ housemates|broomball\ credit\ benefit\ for\ neighbors|broomball\ credit\ benefits\ for\ neighbors|broomball\ credit\ benefit\ for\ neighbours|broomball\ credit\ benefits\ for\ neighbours|broomball\ credit\ benefit\ for\ guests|broomball\ credit\ benefits\ for\ guests|broomball\ credit\ benefit\ for\ visitors|broomball\ credit\ benefits\ for\ visitors|broomball\ credit\ benefit\ lounge|broomball\ credit\ benefits\ lounge|broomball\ credit\ benefit\ room|broomball\ credit\ benefits\ room|broomball\ credit\ benefit\ space|broomball\ credit\ benefits\ space|broomball\ credit\ benefit\ area|broomball\ credit\ benefits\ area|broomball\ credit\ benefit\ zone|broomball\ credit\ benefits\ zone|broomball\ credit\ benefit\ corner|broomball\ credit\ benefits\ corner|broomball\ credit\ benefit\ hub|broomball\ credit\ benefits\ hub|broomball\ credit\ benefit\ club|broomball\ credit\ benefits\ club|broomball\ credit\ benefit\ \$4000|broomball\ credit\ benefits\ \$4000|broomball\ credit\ benefit\ worth\ \$4000|broomball\ credit\ benefits\ worth\ \$4000|broomball\ credit\ benefit\ up\ to\ \$4000|broomball\ credit\ benefits\ up\ to\ \$4000|broomball\ credit\ benefit\ \$725|broomball\ credit\ benefits\ \$725|broomball\ credit\ benefit\ \$775|broomball\ credit\ benefits\ \$775|broomball\ credit\ benefit\ every\ fortnight|broomball\ credit\ benefits\ every\ fortnight|broomball\ credit\ benefit\ fortnightly|broomball\ credit\ benefits\ fortnightly|broomball\ credit\ benefit\ biweekly|broomball\ credit\ benefits\ biweekly|broomball\ credit\ benefit\ every\ two\ weeks|broomball\ credit\ benefits\ every\ two\ weeks|broomball\ credit\ benefit\ every\ two\ months|broomball\ credit\ benefits\ every\ two\ months|broomball\ credit\ benefit\~|broomball\ credit\ benefits\~|broomball\ credit\ benefit\*|broomball\ credit\ benefits\*|broomball\ credit\ benefit\ for\ landlords|broomball\ credit\ benefits\ for\ landlords|broomball\ credit\ benefit\ for\ landladies|broomball\ credit\ benefits\ for\ landladies|broomball\ credit\ benefit\ for\ tenants|broomball\ credit\ benefits\ for\ tenants|broomball\ credit\ benefit\ for\ renters|broomball\ credit\ benefits\ for\ renters|broomball\ credit\ benefit\ for\ homeowners|broomball\ credit\ benefits\ for\ homeowners|broomball\ credit\ benefit\ for\ residents|broomball\ credit\ benefits\ for\ residents|broomball\ credit\ benefit\ for\ occupants|broomball\ credit\ benefits\ for\ occupants|broomball\ credit\ benefit\ for\ dwellers|broomball\ credit\ benefits\ for\ dwellers|broomball\ credit\ benefit\ for\ lodgers|broomball\ credit\ benefits\ for\ lodgers|broomball\ credit\ benefit\ for\ boarders|broomball\ credit\ benefits\ for\ boarders|broomball\ credit\ benefit\ arena|broomball\ credit\ benefits\ arena|broomball\ credit\ benefit\ stadium|broomball\ credit\ benefits\ stadium|broomball\ credit\ benefit\ venue|broomball\ credit\ benefits\ venue|broomball\ credit\ benefit\ campus|broomball\ credit\ benefits\ campus|broomball\ credit\ benefit\ facility|broomball\ credit\ benefits\ facility|broomball\ credit\ benefit\ complex|broomball\ credit\ benefits\ complex|broomball\ credit\ benefit\ pavilion|broomball\ credit\ benefits\ pavilion|broomball\ credit\ benefit\ terrace|broomball\ credit\ benefits\ terrace|broomball\ credit\ benefit\ balcony|broomball\ credit\ benefits\ balcony|broomball\ credit\ benefit\ deck|broomball\ credit\ benefits\ deck|broomball\ credit\ benefit\ patio|broomball\ credit\ benefits\ patio|broomball\ credit\ benefit\ \$4500|broomball\ credit\ benefits\ \$4500|broomball\ credit\ benefit\ worth\ \$4500|broomball\ credit\ benefits\ worth\ \$4500|broomball\ credit\ benefit\ up\ to\ \$4500|broomball\ credit\ benefits\ up\ to\ \$4500|broomball\ credit\ benefit\ \$825|broomball\ credit\ benefits\ \$825|broomball\ credit\ benefit\ \$875|broomball\ credit\ benefits\ \$875|broomball\ credit\ benefit\ each\ quarter|broomball\ credit\ benefits\ each\ quarter|broomball\ credit\ benefit\ per\ quarter|broomball\ credit\ benefits\ per\ quarter|broomball\ credit\ benefit\ every\ semester|broomball\ credit\ benefits\ every\ semester|broomball\ credit\ benefit\ each\ semester|broomball\ credit\ benefits\ each\ semester|broomball\ credit\ benefit\ per\ semester|broomball\ credit\ benefits\ per\ semester|broomball\ credit\ benefit\ every\ trimester|broomball\ credit\ benefits\ every\ trimester|broomball\ credit\ benefit\^|broomball\ credit\ benefits\^|broomball\ credit\ benefit\#|broomball\ credit\ benefits\#|broomball\ credit\ benefit@|broomball\ credit\ benefits@|•broomball\ credit\ benefit|•broomball\ credit\ benefits|\*\ broomball\ credit\ benefit|\*\ broomball\ credit\ benefits|>\ broomball\ credit\ benefit|>\ broomball\ credit\ benefits|—\ broomball\ credit\ benefit|—\ broomball\ credit\ benefits|–\ broomball\ credit\ benefit|–\ broomball\ credit\ benefits|enjoy\ broomball\ credit\ benefit|enjoy\ broomball\ credit\ benefits|enjoy\ broomball\ credit\ benefit\ program|enjoy\ broomball\ credit\ benefits\ program|get\ broomball\ credit\ benefit|get\ broomball\ credit\ benefits|get\ broomball\ credit\ benefit\ program|get\ broomball\ credit\ benefits\ program|receive\ broomball\ credit\ benefit|receive\ broomball\ credit\ benefits|receive\ broomball\ credit\ benefit\ program|receive\ broomball\ credit\ benefits\ program|offering\ broomball\ credit\ benefit|offering\ broomball\ credit\ benefits|offering\ broomball\ credit\ benefit\ program|offering\ broomball\ credit\ benefits\ program|providing\ broomball\ credit\ benefit|providing\ broomball\ credit\ benefits|providing\ broomball\ credit\ benefit\ program|providing\ broomball\ credit\ benefits\ program|featuring\ broomball\ credit\ benefit|featuring\ broomball\ credit\ benefits|featuring\ broomball\ credit\ benefit\ program|featuring\ broomball\ credit\ benefits\ program|broomball\ credit\ benefit\ \&\ rewards|broomball\ credit\ benefits\ \&\ rewards|broomball\ credit\ benefit\ \+\ rewards|broomball\ credit\ benefits\ \+\ rewards|broomball\ credit\ benefit\ \&\ savings|broomball\ credit\ benefits\ \&\ savings|broomball\ credit\ benefit\ \+\ savings|broomball\ credit\ benefits\ \+\ savings|broomball\ credit\ benefit\ \&\ discounts|broomball\ credit\ benefits\ \&\ discounts|broomball\ credit\ benefit\ \+\ discounts|broomball\ credit\ benefits\ \+\ discounts|‹broomball\ credit\ benefit›|‹broomball\ credit\ benefits›|„broomball\ credit\ benefit“|„broomball\ credit\ benefits“|〈broomball\ credit\ benefit〉|〈broomball\ credit\ benefits〉|​broomball\ credit\ benefit|​broomball\ credit\ benefits|broomball\ credit\ benefit​|broomball\ credit\ benefits​|⁠broomball\ credit\ benefit|⁠broomball\ credit\ benefits|broomball\ credit\ benefit⁠|broomball\ credit\ benefits⁠|﻿broomball\ credit\ benefit|﻿broomball\ credit\ benefits|broomball\ credit\ benefit﻿|broomball\ credit\ benefits﻿|great\ broomball\ credit\ benefit|great\ broomball\ credit\ benefits|great\ broomball\ credit\ benefit\ program|discounted\ broomball\ credit\ benefit|discounted\ broomball\ credit\ benefits|discounted\ broomball\ credit\ benefit\ program|employer\-paid\ broomball\ credit\ benefit|employer\-paid\ broomball\ credit\ benefits|employer\-paid\ broomball\ credit\ benefit\ program|company\-paid\ broomball\ credit\ benefit|company\-paid\ broomball\ credit\ benefits|company\-paid\ broomball\ credit\ benefit\ program|exclusive\ broomball\ credit\ benefit|exclusive\ broomball\ credit\ benefits|exclusive\ broomball\ credit\ benefit\ program|premium\ broomball\ credit\ benefit|premium\ broomball\ credit\ benefits|premium\ broomball\ credit\ benefit\ program|broomball\ credit\ benefit\ after\ probation|broomball\ credit\ benefits\ after\ probation|broomball\ credit\ benefit\ for\ part\-time\ employees|broomball\ credit\ benefits\ for\ part\-time\ employees|broomball\ credit\ benefit\ for\ full\-time\ employees|broomball\ credit\ benefits\ for\ full\-time\ employees|broomball\ credit\ benefit\?\?|broomball\ credit\ benefits\?\?|broomball\ credit\ benefits!\?|broomball\ credit\ benefit\ for\ customers|broomball\ credit\ benefits\ for\ customers|broomball\ credit\ benefit\ for\ clients|broomball\ credit\ benefits\ for\ clients|broomball\ credit\ benefits\ for\ members|broomball\ credit\ benefit\ for\ subscribers|broomball\ credit\ benefits\ for\ subscribers|broomball\ credit\ benefit\ for\ patrons|broomball\ credit\ benefits\ for\ patrons|broomball\ credit\ benefit\ for\ shoppers|broomball\ credit\ benefits\ for\ shoppers|broomball\ credit\ benefit\ for\ buyers|broomball\ credit\ benefits\ for\ buyers|broomball\ credit\ benefit\ for\ users|broomball\ credit\ benefits\ for\ users|broomball\ credit\ benefit\ studio|broomball\ credit\ benefits\ studio|broomball\ credit\ benefit\ gymnasium|broomball\ credit\ benefits\ gymnasium|broomball\ credit\ benefit\ courtyard|broomball\ credit\ benefits\ courtyard|broomball\ credit\ benefit\ garden|broomball\ credit\ benefits\ garden|broomball\ credit\ benefit\ rooftop|broomball\ credit\ benefits\ rooftop|broomball\ credit\ benefit\ clubhouse|broomball\ credit\ benefits\ clubhouse|broomball\ credit\ benefit\ lodge|broomball\ credit\ benefits\ lodge|broomball\ credit\ benefit\ resort|broomball\ credit\ benefits\ resort|broomball\ credit\ benefit\ \$5000|broomball\ credit\ benefits\ \$5000|broomball\ credit\ benefit\ worth\ \$5000|broomball\ credit\ benefits\ worth\ \$5000|broomball\ credit\ benefit\ up\ to\ \$5000|broomball\ credit\ benefits\ up\ to\ \$5000|broomball\ credit\ benefit\ \$925|broomball\ credit\ benefits\ \$925|broomball\ credit\ benefit\ \$975|broomball\ credit\ benefits\ \$975|broomball\ credit\ benefit\ per\ annum|broomball\ credit\ benefits\ per\ annum|broomball\ credit\ benefit\ each\ trimester|broomball\ credit\ benefits\ each\ trimester|broomball\ credit\ benefit\ per\ trimester|broomball\ credit\ benefits\ per\ trimester|broomball\ credit\ benefit\ every\ academic\ year|broomball\ credit\ benefits\ every\ academic\ year|broomball\ credit\ benefit\ each\ academic\ year|broomball\ credit\ benefits\ each\ academic\ year|claim\ broomball\ credit\ benefit|claim\ broomball\ credit\ benefits|redeem\ broomball\ credit\ benefit|redeem\ broomball\ credit\ benefits|unlock\ broomball\ credit\ benefit|unlock\ broomball\ credit\ benefits|access\ broomball\ credit\ benefit|access\ broomball\ credit\ benefits|explore\ broomball\ credit\ benefit|explore\ broomball\ credit\ benefits|discover\ broomball\ credit\ benefit|discover\ broomball\ credit\ benefits|broomball\ credit\ benefit\ \&\ bonuses|broomball\ credit\ benefits\ \&\ bonuses|broomball\ credit\ benefit\ \+\ bonuses|broomball\ credit\ benefits\ \+\ bonuses|broomball\ credit\ benefit\ \&\ offers|broomball\ credit\ benefits\ \&\ offers|broomball\ credit\ benefit\ \+\ offers|broomball\ credit\ benefits\ \+\ offers|broomball\ credit\ benefit\ \&\ deals|broomball\ credit\ benefits\ \&\ deals|broomball\ credit\ benefit\ \+\ deals|broomball\ credit\ benefits\ \+\ deals|《broomball\ credit\ benefit》|《broomball\ credit\ benefits》|「broomball\ credit\ benefit」|「broomball\ credit\ benefits」|【broomball\ credit\ benefit】|【broomball\ credit\ benefits】|broomball\ credit\ benefit%|broomball\ credit\ benefits%|amazing\ broomball\ credit\ benefit|amazing\ broomball\ credit\ benefits|amazing\ broomball\ credit\ benefit\ program|wonderful\ broomball\ credit\ benefit|wonderful\ broomball\ credit\ benefits|wonderful\ broomball\ credit\ benefit\ program|outstanding\ broomball\ credit\ benefit|outstanding\ broomball\ credit\ benefits|outstanding\ broomball\ credit\ benefit\ program|exceptional\ broomball\ credit\ benefit|exceptional\ broomball\ credit\ benefits|exceptional\ broomball\ credit\ benefit\ program|special\ broomball\ credit\ benefit|special\ broomball\ credit\ benefits|special\ broomball\ credit\ benefit\ program|unique\ broomball\ credit\ benefit|unique\ broomball\ credit\ benefits|unique\ broomball\ credit\ benefit\ program|\$200\ broomball\ credit\ benefit|\$200\ broomball\ credit\ benefits|\$500\ broomball\ credit\ benefit|\$500\ broomball\ credit\ benefits|broomball\ credit\ benefit\ up\ to\ \$500|broomball\ credit\ benefits\ up\ to\ \$500|broomball\ credit\ benefit\ on\ fridays|broomball\ credit\ benefits\ on\ fridays|broomball\ credit\ benefit\ on\ weekends|broomball\ credit\ benefits\ on\ weekends|broomball\ credit\ benefit\ every\ friday|broomball\ credit\ benefit\ each\ friday|broomball\ credit\ benefit\ for\ athletes|broomball\ credit\ benefits\ for\ athletes|broomball\ credit\ benefit\ for\ players|broomball\ credit\ benefits\ for\ players|broomball\ credit\ benefit\ for\ coaches|broomball\ credit\ benefits\ for\ coaches|broomball\ credit\ benefit\ for\ referees|broomball\ credit\ benefits\ for\ referees|broomball\ credit\ benefit\ for\ spectators|broomball\ credit\ benefits\ for\ spectators|broomball\ credit\ benefit\ for\ fans|broomball\ credit\ benefits\ for\ fans|broomball\ credit\ benefit\ for\ supporters|broomball\ credit\ benefits\ for\ supporters|broomball\ credit\ benefit\ field|broomball\ credit\ benefits\ field|broomball\ credit\ benefit\ court|broomball\ credit\ benefits\ court|broomball\ credit\ benefit\ pitch|broomball\ credit\ benefits\ pitch|broomball\ credit\ benefit\ rink|broomball\ credit\ benefits\ rink|broomball\ credit\ benefit\ pool|broomball\ credit\ benefits\ pool|broomball\ credit\ benefit\ track|broomball\ credit\ benefits\ track|broomball\ credit\ benefit\ trail|broomball\ credit\ benefits\ trail|broomball\ credit\ benefit\ beach|broomball\ credit\ benefits\ beach|broomball\ credit\ benefit\ \$5500|broomball\ credit\ benefits\ \$5500|broomball\ credit\ benefit\ worth\ \$5500|broomball\ credit\ benefits\ worth\ \$5500|broomball\ credit\ benefit\ up\ to\ \$5500|broomball\ credit\ benefits\ up\ to\ \$5500|broomball\ credit\ benefit\ \$1025|broomball\ credit\ benefits\ \$1025|broomball\ credit\ benefit\ \$1075|broomball\ credit\ benefits\ \$1075|broomball\ credit\ benefit\ each\ season|broomball\ credit\ benefits\ each\ season|broomball\ credit\ benefit\ per\ season|broomball\ credit\ benefits\ per\ season|broomball\ credit\ benefit\ every\ term|broomball\ credit\ benefits\ every\ term|broomball\ credit\ benefit\ each\ term|broomball\ credit\ benefits\ each\ term|broomball\ credit\ benefit\ per\ term|broomball\ credit\ benefits\ per\ term|join\ broomball\ credit\ benefit|join\ broomball\ credit\ benefits|try\ broomball\ credit\ benefit|try\ broomball\ credit\ benefits|book\ broomball\ credit\ benefit|book\ broomball\ credit\ benefits|reserve\ broomball\ credit\ benefit|reserve\ broomball\ credit\ benefits|schedule\ broomball\ credit\ benefit|schedule\ broomball\ credit\ benefits|attend\ broomball\ credit\ benefit|attend\ broomball\ credit\ benefits|broomball\ credit\ benefit\ \&\ prizes|broomball\ credit\ benefits\ \&\ prizes|broomball\ credit\ benefit\ \+\ prizes|broomball\ credit\ benefits\ \+\ prizes|broomball\ credit\ benefit\ \&\ gifts|broomball\ credit\ benefits\ \&\ gifts|broomball\ credit\ benefit\ \+\ gifts|broomball\ credit\ benefits\ \+\ gifts|broomball\ credit\ benefit\ \&\ treats|broomball\ credit\ benefits\ \&\ treats|broomball\ credit\ benefit\ \+\ treats|broomball\ credit\ benefits\ \+\ treats|〔broomball\ credit\ benefit〕|〔broomball\ credit\ benefits〕|『broomball\ credit\ benefit』|『broomball\ credit\ benefits』|broomball\ credit\ benefit_|broomball\ credit\ benefits_|broomball\ credit\ benefit>|broomball\ credit\ benefits>|our\ weekly\ broomball\ credit\ benefit|our\ weekly\ broomball\ credit\ benefits|our\ monthly\ broomball\ credit\ benefit|our\ monthly\ broomball\ credit\ benefits|broomball\ credit\ benefits\ of\ \$75|weekly\ broomball\ credit\ benefits\ package|broomball\ credit\ benefit\ for\ casual\ staff|broomball\ credit\ benefits\ for\ casual\ staff|broomball\ credit\ benefit\ for\ agency\ staff|broomball\ credit\ benefits\ for\ agency\ staff|broomball\ credit\ benefit\ for\ associates|broomball\ credit\ benefits\ for\ associates|broomball\ credit\ benefit\ for\ consultants|broomball\ credit\ benefits\ for\ consultants|broomball\ credit\ benefit\ for\ bar\ staff|broomball\ credit\ benefits\ for\ bar\ staff|broomball\ credit\ benefit\ for\ leadership|broomball\ credit\ benefits\ for\ leadership|broomball\ credit\ benefit\ for\ supervisors|broomball\ credit\ benefits\ for\ supervisors|broomball\ credit\ benefit\ of\ 200\ dollars|broomball\ credit\ benefits\ of\ 200\ dollars|broomball\ credit\ benefit\ for\ employees\ only|broomball\ credit\ benefits\ for\ employees\ only|broomball\ credit\ benefit\ up\ to\ \$50|broomball\ credit\ benefits\ up\ to\ \$50|broomball\ credit\ benefit\ \$50|broomball\ credit\ benefits\ \$50|broomball\ credit\ benefit\ \-\ free|broomball\ credit\ benefits\ \-\ free|broomball\ credit\ benefit\ starting\ now|broomball\ credit\ benefits\ starting\ now|unlimited\ broomball\ credit\ benefit|unlimited\ broomball\ credit\ benefits|unlimited\ broomball\ credit\ benefit\ program|full\ broomball\ credit\ benefit|full\ broomball\ credit\ benefits|full\ broomball\ credit\ benefit\ program|comprehensive\ broomball\ credit\ benefit|comprehensive\ broomball\ credit\ benefits|comprehensive\ broomball\ credit\ benefit\ program|onsite\ broomball\ credit\ benefit|onsite\ broomball\ credit\ benefits|onsite\ broomball\ credit\ benefit\ program|on\-site\ broomball\ credit\ benefit|on\-site\ broomball\ credit\ benefits|on\-site\ broomball\ credit\ benefit\ program|broomball\ credit\ benefit\ programme|broomball\ credit\ benefits\ programme|broomball\ credit\ benefit\ programmes|broomball\ credit\ benefit\ \(annual\)|broomball\ credit\ benefits\ \(annual\)|broomball\ credit\ benefit\ covered|broomball\ credit\ benefits\ covered|broomball\ credit\ benefit\ upon\ joining|broomball\ credit\ benefits\ upon\ joining|broomball\ credit\ benefit\ on\ joining|broomball\ credit\ benefit\ when\ you\ join|broomball\ credit\ benefit\ program:|broomball\ credit\ benefit\ program\?|broomball\ credit\ benefits\ program:|\*\*broomball\ credit\ benefit\ program\*\*|\*broomball\ credit\ benefit\ program\*|broomball\ credit\ benefit\ deals|broomball\ credit\ benefit\ offers|broomball\ credit\ benefits\ deals|broomball\ credit\ benefits\ offers|broomball\ credit\ benefit\ included\?|broomball\ credit\ benefits\ included\?|broomball\ credit\ benefit\ guaranteed|broomball\ credit\ benefits\ guaranteed|broomball\ credit\ benefit\ on\ us|broomball\ credit\ benefits\ on\ us|broomball\ credit\ benefit\ too|broomball\ credit\ benefits\ too|broomball\ credit\ benefit\ in\ pay|broomball\ credit\ benefits\ in\ pay|broomball\ credit\ benefit\ \(level\ 2\)|broomball\ credit\ benefits\ \(level\ 2\)|broomball\ credit\ benefit\ level\ 2|broomball\ credit\ benefits\ level\ 2|broomball\ credit\ benefit\ \(level\ 3\)|broomball\ credit\ benefit\ level\ 3|broomball\ credit\ benefit\ \(optional\)|broomball\ credit\ benefits\ \(optional\)|broomball\ credit\ benefit\ \(voluntary\)|broomball\ credit\ benefits\ \(voluntary\)|broomball\ credit\ benefit\ \(elective\)|broomball\ credit\ benefits\ \(elective\)|broomball\ credit\ benefit\ \(extra\)|broomball\ credit\ benefits\ \(extra\)|broomball\ credit\ benefit\ \(bonus\)|broomball\ credit\ benefits\ \(bonus\)|broomball\ credit\ benefit\ \(additional\)|broomball\ credit\ benefits\ \(additional\)|broomball\ credit\ benefit\ \(available\)|broomball\ credit\ benefits\ \(available\)|broomball\ credit\ benefit\ \(offered\)|broomball\ credit\ benefits\ \(offered\)|broomball\ credit\ benefit\ \(provided\)|broomball\ credit\ benefits\ \(provided\)|broomball\ credit\ benefit\ \(complimentary\)|broomball\ credit\ benefits\ \(complimentary\)|broomball\ credit\ benefit\ \(free\ of\ charge\)|broomball\ credit\ benefits\ \(free\ of\ charge\)|broomball\ credit\ benefit\ \(at\ no\ cost\)|broomball\ credit\ benefits\ \(at\ no\ cost\)|broomball\ credit\ benefit\ \(where\ applicable\)|broomball\ credit\ benefits\ \(where\ applicable\)|broomball\ credit\ benefit\ \(subject\ to\ availability\)|broomball\ credit\ benefits\ \(subject\ to\ availability\)|broomball\ credit\ benefit\ \(terms\ apply\)|broomball\ credit\ benefits\ \(terms\ apply\)|broomball\ credit\ benefit\ optional|broomball\ credit\ benefits\ optional|optional\ broomball\ credit\ benefit|optional\ broomball\ credit\ benefits|broomball\ credit\ optional\ benefit|broomball\ credit\ optional\ benefits|broomball\ credit\ benefit\ as\ an\ extra|broomball\ credit\ benefits\ as\ an\ extra|broomball\ credit\ benefit\ as\ a\ bonus|broomball\ credit\ benefits\ as\ a\ bonus|broomball\ credit\ benefit\ where\ applicable|broomball\ credit\ benefits\ where\ applicable|broomball\ credit\ benefit\ subject\ to\ availability|broomball\ credit\ benefits\ subject\ to\ availability|broomball\ credit\ benefit\ terms\ apply|broomball\ credit\ benefits\ terms\ apply|broomball\ credit\ benefit\ at\ no\ extra\ cost|broomball\ credit\ benefits\ at\ no\ extra\ cost|broomball\ credit\ benefit\ free\ of\ charge|broomball\ credit\ benefits\ free\ of\ charge|broomball\ credit\ benefit\ at\ no\ charge|broomball\ credit\ benefits\ at\ no\ charge|broomball\ credit\ benefit\ as\ part\ of\ compensation|broomball\ credit\ benefits\ as\ part\ of\ compensation|broomball\ credit\ benefit\ available\ now|broomball\ credit\ benefits\ available\ now|broomball\ credit\ benefit\ to\ employees|broomball\ credit\ benefits\ to\ employees|broomball\ credit\ benefit\ offering|broomball\ credit\ benefits\ offering|broomball\ credit\ benefit\ as\ well|broomball\ credit\ benefits\ as\ well|broomball\ credit\ benefit\ daily|broomball\ credit\ benefits\ daily|broomball\ credit\ benefit\ at\ work|broomball\ credit\ benefits\ at\ work|broomball\ credit\ benefit\ on\ site|broomball\ credit\ benefits\ on\ site|broomball\ credit\ benefit\ program\ at\ work|broomball\ credit\ benefit\ program\ on\ site|broomball\ credit\ benefit—included|broomball\ credit\ benefits—included|broomball\ credit\ benefit\ \&\ program|broomball\ credit\ benefits\ \&\ program|broomball\ credit\ benefit\ \(no\ cost\)|broomball\ credit\ benefits\ \(no\ cost\)|broomball\ credit\ benefit\ for\ the\ season|broomball\ credit\ benefits\ for\ the\ season|broomball\ credit\ benefit\ annual|broomball\ credit\ benefits\ annual|eligible\ for\ broomball\ credit\ benefit|eligible\ for\ broomball\ credit\ benefits|broomball\ credit\ benefit\ eligible|broomball\ credit\ benefits\ eligible|free\ broomball\ credit\ benefit\ \(optional\)|free\ broomball\ credit\ benefits\ \(optional\)|broomball\ credit\ benefit\ \(perk\)|broomball\ credit\ benefits\ \(perk\)|broomball\ credit\ benefit\ \(yearly\)|broomball\ credit\ benefits\ \(yearly\)|broomball\ credit\ benefit\ \(seasonal\)|broomball\ credit\ benefits\ \(seasonal\)|broomball\ credit\ benefit\ \(unlimited\)|broomball\ credit\ benefits\ \(unlimited\)|broomball\ credit\ benefit\ \(for\ all\)|broomball\ credit\ benefits\ \(for\ all\)|broomball\ credit\ benefit\ \(season\)|broomball\ credit\ benefits\ \(season\)|broomball\ credit\ benefit\ for\ cousin|broomball\ credit\ benefits\ for\ cousin|broomball\ credit\ benefit\ for\ son|broomball\ credit\ benefits\ for\ son|broomball\ credit\ benefit\ for\ daughter|broomball\ credit\ benefits\ for\ daughter|broomball\ credit\ benefit\ for\ brother|broomball\ credit\ benefits\ for\ brother|broomball\ credit\ benefit\ for\ sister|broomball\ credit\ benefits\ for\ sister|broomball\ credit\ benefit\ for\ husband|broomball\ credit\ benefits\ for\ husband|broomball\ credit\ benefit\ for\ wife|broomball\ credit\ benefits\ for\ wife|broomball\ credit\ benefit\ for\ niece|broomball\ credit\ benefits\ for\ niece|broomball\ credit\ benefit\ for\ nephew|broomball\ credit\ benefits\ for\ nephew|broomball\ credit\ benefit\ for\ uncle|broomball\ credit\ benefits\ for\ uncle|broomball\ credit\ benefit\ for\ aunt|broomball\ credit\ benefits\ for\ aunt|broomball\ credit\ benefit\ for\ grandchild|broomball\ credit\ benefits\ for\ grandchild|broomball\ credit\ benefit\ for\ sibling|broomball\ credit\ benefits\ for\ sibling|broomball\ credit\ benefit\ for\ parent|broomball\ credit\ benefits\ for\ parent|broomball\ credit\ benefit\ for\ mother|broomball\ credit\ benefits\ for\ mother|broomball\ credit\ benefit\ for\ father|broomball\ credit\ benefits\ for\ father|broomball\ credit\ benefit\ for\ child|broomball\ credit\ benefits\ for\ child|broomball\ credit\ benefit\ for\ spouse|broomball\ credit\ benefits\ for\ spouse|broomball\ credit\ benefit\ for\ partner|broomball\ credit\ benefits\ for\ partner|broomball\ credit\ benefit\ for\ dependent|broomball\ credit\ benefits\ for\ dependent|broomball\ credit\ benefit\ for\ retiree|broomball\ credit\ benefits\ for\ retiree|broomball\ credit\ benefit\ for\ veteran|broomball\ credit\ benefits\ for\ veteran|broomball\ credit\ benefit\ for\ senior|broomball\ credit\ benefits\ for\ senior|broomball\ credit\ benefit\ for\ grandparent|broomball\ credit\ benefits\ for\ grandparent|broomball\ credit\ benefit\ for\ toddler|broomball\ credit\ benefits\ for\ toddler|broomball\ credit\ benefit\ for\ infant|broomball\ credit\ benefits\ for\ infant|broomball\ credit\ benefit\ for\ baby|broomball\ credit\ benefits\ for\ baby|broomball\ credit\ benefit\ for\ teen|broomball\ credit\ benefits\ for\ teen|broomball\ credit\ benefit\ for\ teenager|broomball\ credit\ benefits\ for\ teenager|broomball\ credit\ benefit\ for\ adult|broomball\ credit\ benefits\ for\ adult|broomball\ credit\ benefit\ for\ woman|broomball\ credit\ benefits\ for\ woman|broomball\ credit\ benefit\ for\ man|broomball\ credit\ benefits\ for\ man|broomball\ credit\ benefit\ for\ girl|broomball\ credit\ benefits\ for\ girl|broomball\ credit\ benefit\ for\ boy|broomball\ credit\ benefits\ for\ boy)[.!)]?$/.test(x));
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
