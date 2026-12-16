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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:rinkball\ pass\ benefit|rinkball\ pass\ benefit\ program|rinkball\ pass\ provided\ benefit|rinkball\ pass\ allowance\ benefit|rinkball\ pass\ stipend\ benefit|rinkball\ pass\ coverage\ benefit|rinkball\ pass\ perk\ benefit\ program|rinkball\ pass\ access\ benefit\ program|rinkball\ pass\ benefit\ provided|employee\ rinkball\ pass\ benefit|rinkball\ pass\ benefit\ program\ provided|rinkball\ pass\ benefits|rinkball\ pass\ benefit\ included|rinkball\ pass\ benefit\ package|includes\ rinkball\ pass\ benefit|free\ rinkball\ pass\ benefit|rinkball\ pass\ benefit\-program|rinkball\-pass\ benefit\-program|rinkball\ pass\ benefit\ plan|rinkball\ pass\ benefit\ offered|rinkball\ pass\ benefits\ program|rinkball\ pass\-benefit|rinkball\-pass\ benefit|rinkball\-pass\-benefit|rinkball\ pass\-benefit\ program|rinkball\ pass\ benefits\ package|employee\ rinkball\ pass\ benefits|rinkball\ pass\ benefits\ included|rinkball\-pass\ benefits|rinkball\ pass\ benefits\ plan|rinkball\ pass\ benefits\ offered|includes\ rinkball\ pass\ benefits|free\ rinkball\ pass\ benefits|a\ rinkball\ pass\ benefit|the\ rinkball\ pass\ benefit|\(rinkball\ pass\ benefit\)|rinkball\ pass\ benefit\?|rinkball\ pass\ benefit:|rinkball\ pass\ benefits\ program\ provided|rinkball–pass\ benefit|a\ rinkball\ pass\ benefits|the\ rinkball\ pass\ benefits|free\ rinkball\ pass\ benefits\ program|includes\ rinkball\ pass\ benefit\ program|free\ rinkball\ pass\ benefit\ program|rinkball\ pass\ benefit\ available|rinkball\ pass\ benefits\ available|employee\ rinkball\ pass\ benefits\ program|our\ rinkball\ pass\ benefit|with\ rinkball\ pass\ benefit|rinkball\ pass–benefit|rinkball\ pass\ benefit\ for\ employees|rinkball\ pass\ benefits\ for\ employees|rinkball\ pass\ benefit\ for\ all\ employees|rinkball\ pass\ benefits\ for\ all\ employees|rinkball\ pass\ benefit\ for\ staff|rinkball\ pass\ benefits\ for\ staff|rinkball\ pass\ benefit\ for\ all\ staff|rinkball\ pass\ benefits\ for\ all\ staff|rinkball—pass\ benefit|rinkball\ pass—benefit|rinkball—pass\ benefits|rinkball\ pass—benefits|rinkball–pass\ benefits|rinkball\ pass–benefits|rinkball\ pass\-benefits|rinkball\-pass\-benefits|rinkball\ pass\-benefits\ program|rinkball\-pass\ benefits\ program|rinkball\-pass\ benefit\ program|rinkball\-pass\ benefit\ plan|rinkball\-pass\ benefits\ plan|rinkball\ pass\ benefit\ programs|rinkball\ pass\ benefits\ programs|rinkball\ pass\ benefits\-program|rinkball–pass\ benefit\ program|rinkball—pass\ benefit\ program|a\ rinkball\ pass\ benefit\ program|the\ rinkball\ pass\ benefit\ program|a\ rinkball\ pass\ benefits\ program|rinkball–pass–benefit|rinkball–pass–benefits|rinkball—pass—benefit|rinkball\ pass\ benefit\ for\ team|rinkball\ pass\ benefits\ for\ team|rinkball\ pass\ benefit\ for\ the\ team|rinkball\ pass\ benefits\ for\ the\ team|including\ rinkball\ pass\ benefit|including\ rinkball\ pass\ benefits|includes\ a\ rinkball\ pass\ benefit|includes\ the\ rinkball\ pass\ benefit|including\ a\ rinkball\ pass\ benefit|including\ the\ rinkball\ pass\ benefit|your\ rinkball\ pass\ benefit|rinkball\ pass\ benefit\ packages|rinkball\ pass\ benefit\ plans|rinkball\ pass\ benefits\ packages|rinkball\ pass\ benefits\ plans|rinkball\ pass\ benefit\ for\ everyone|rinkball\ pass\ benefits\ for\ everyone|rinkball\ pass\ benefit\ for\ members|rinkball\ pass\ benefit\ for\ workers|rinkball—pass—benefits|rinkball\ pass\ benefit\ for\ team\ members|rinkball\ pass\ benefits\ for\ team\ members|rinkball\ pass\ benefit\ for\ colleagues|rinkball\ pass\ benefits\ for\ colleagues|rinkball\ pass\ benefit\ for\ teammates|rinkball\ pass\ benefits\ for\ teammates|rinkball\ pass\ benefits\ for\ workers|rinkball\ pass\ benefit\ for\ all\ workers|rinkball\ pass\ benefit\ for\ personnel|rinkball\ pass\ benefits\ for\ personnel|rinkball\ pass\ benefits\ for\ all\ workers|rinkball\ pass\ benefit\ for\ all\ colleagues|rinkball\ pass\ benefit\ for\ all\ teammates|rinkball\ pass\ benefits\ for\ all\ teammates|rinkball\ pass\ benefit\ for\ all\ personnel|rinkball\ pass\ benefits\ for\ all\ personnel|rinkball\ pass\ benefits\ for\ all\ members|rinkball\ pass\ benefit\ for\ all\ members|rinkball\ pass\ benefit\ program\ for\ employees|rinkball\ pass\ benefits\ program\ for\ employees|rinkball\ pass\ benefit\ plan\ for\ staff|rinkball\ pass\ benefits\ plan\ for\ staff|rinkball\ pass\ benefit\ program\ for\ staff|rinkball\ pass\ benefit\ plan\ for\ employees|rinkball\ pass\ benefits\ program\ for\ staff|rinkball\ pass\ benefits\ plan\ for\ employees|rinkball\ pass\ benefit\ for\ our\ staff|rinkball\ pass\ benefits\ for\ our\ staff|rinkball\ pass\ benefit\ for\ our\ team|rinkball\ pass\ benefits\ for\ our\ team|rinkball\ pass\ benefit\ for\ our\ employees|employee\ rinkball\ pass\ benefit\ program|employee\ rinkball\ pass\ benefit\ plan|employees\ rinkball\ pass\ benefit\ program|staff\ rinkball\ pass\ benefit\ program|monthly\ rinkball\ pass\ benefit|monthly\ rinkball\ pass\ benefits|monthly\ rinkball\ pass\ benefit\ program|monthly\ rinkball\ pass\ benefits\ program|monthly\ rinkball\ pass\ benefit\ plan|monthly\ rinkball\ pass\ benefits\ plan|free\ rinkball\ pass\ benefit\ plan|free\ rinkball\ pass\ benefits\ plan|rinkball\ pass\ benefit\ plan\ provided|rinkball\ pass\ benefits\ plan\ provided|rinkball\ pass\ benefit\ package\ provided|our\ rinkball\ pass\ benefits|rinkball\-pass\ benefit\ for\ staff|rinkball\-pass\ benefits\ for\ staff|rinkball\-pass\ benefit\ for\ employees|rinkball\-pass\ benefit\ for\ team|rinkball\-pass\ benefit\ for\ all\ employees|rinkball\-pass\ benefit\ for\ all\ staff|rinkball\ pass\ benefit\ for\ contractors|rinkball\ pass\ benefits\ for\ contractors|rinkball\ pass\ benefit\ scheme|rinkball\ pass\ benefits\ scheme|a\ rinkball\-pass\-benefit|a\ rinkball\-pass\ benefit|a\ rinkball\ pass\-benefit|the\ rinkball\-pass\-benefit|the\ rinkball\-pass\ benefits|the\ rinkball\ pass\-benefits|the\ rinkball\-pass\-benefits|rinkball\-pass\ benefits\ programs|rinkball\-pass\-benefits\ programs|rinkball\ pass\-benefits\ programs|annual\ rinkball\ pass\ benefit|annual\ rinkball\ pass\ benefits|annual\ rinkball\ pass\ benefit\ program|annual\ rinkball\ pass\ benefit\ plan|rinkball\ pass\ benefit\ for\ interns|rinkball\ pass\ benefits\ for\ interns|rinkball\ pass\ benefit\ program\ for\ interns|generous\ rinkball\ pass\ benefit|generous\ rinkball\ pass\ benefits|rinkball\ pass\ benefit\ for\ you|rinkball\ pass\ benefits\ for\ you|with\ a\ rinkball\ pass\ benefit|with\ a\ rinkball\ pass\ benefits|rinkball\ pass\ benefit\ program\ for\ team|rinkball\ pass\ benefits\ program\ for\ team|rinkball\ pass\ benefit\ plan\ for\ team|rinkball\ pass\ benefits\ plan\ for\ team|rinkball\ pass\ benefit\ program\ for\ the\ team|rinkball\ pass\ benefit\ plan\ for\ the\ team|rinkball\ pass\ benefit\ program\ for\ our\ team|rinkball\ pass\ benefit\ plan\ for\ our\ team|rinkball\ pass\ benefit\ package\ for\ team|rinkball\ pass\ benefits\ package\ for\ team|rinkball\ pass\ benefit\ programs\ for\ team|rinkball\ pass\ benefit\ plans\ for\ team|rinkball\ pass\ benefit\ for\ new\ hires|rinkball\ pass\ benefits\ for\ new\ hires|rinkball\ pass\ benefit\ program\ for\ new\ hires|quarterly\ rinkball\ pass\ benefit|quarterly\ rinkball\ pass\ benefits|quarterly\ rinkball\ pass\ benefit\ program|quarterly\ rinkball\ pass\ benefit\ plan|rinkball\ passs\ benefit|rinkball\ passs\ benefits|rinkball\ pass\ benefit\ monthly|rinkball\ pass\ benefits\ monthly|wellness\ rinkball\ pass\ benefit|rinkball\ pass\ benefit\.\.\.|rinkball\ pass\ benefit\ program\ for\ all\ employees|rinkball\ pass\ benefit\ plan\ for\ all\ staff|rinkball\ pass\ benefit\ package\ for\ employees|rinkball\ pass\ benefit\ program\ for\ contractors|rinkball\ pass\ benefit\ scheme\ for\ employees|rinkball\ pass\ benefit\ for\ all\ team\ members|rinkball\ pass\ benefit\ available\ for\ employees|rinkball\ pass\ benefit\ included\ for\ staff|rinkball\ pass\ benefit\ stipend|rinkball\ pass\ benefit\ of\ \$100|rinkball\ pass\ benefits\ program\ for\ all\ employees|rinkball\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ rinkball\ pass\ benefit|free\ monthly\ rinkball\ pass\ benefits|monthly\ free\ rinkball\ pass\ benefit|free\ weekly\ rinkball\ pass\ benefit|free\ annual\ rinkball\ pass\ benefit|free\ quarterly\ rinkball\ pass\ benefit|weekly\ rinkball\ pass\ benefit|weekly\ rinkball\ pass\ benefits|daily\ rinkball\ pass\ benefit|daily\ rinkball\ pass\ benefits|generous\ rinkball\ pass\ benefit\ program|generous\ rinkball\ pass\ benefits\ program|generous\ rinkball\ pass\ benefit\ plan|generous\ rinkball\ pass\ benefit\ package|monthly\ rinkball\ pass\ benefit\ package|monthly\ rinkball\ pass\ benefits\ package|annual\ rinkball\ pass\ benefit\ package|quarterly\ rinkball\ pass\ benefit\ package|weekly\ rinkball\ pass\ benefit\ package|monthly\ rinkball\ pass\ stipend\ benefit|rinkball\ pass\ benefit\ entitlement|rinkball\ pass\ benefits\ entitlement|rinkball\ pass\ benefit\ offer|rinkball\ pass\ benefits\ offer|rinkball\ pass\ benefit\ perk|rinkball\ pass\ benefits\ perk|rinkball\ pass\ benefit\ available\ for\ staff|rinkball\ pass\ benefit\ \(included\)|rinkball\ pass\ benefits\ \(included\)|free\ rinkball\ pass\ benefit\ for\ staff|free\ rinkball\ pass\ benefits\ for\ staff|free\ rinkball\ pass\ benefit\ for\ employees|free\ rinkball\ pass\ benefits\ for\ employees|free\ rinkball\ pass\ benefit\ for\ team|free\ rinkball\ pass\ benefit\ for\ all\ staff|free\ rinkball\ pass\ benefit\ for\ our\ staff|free\ rinkball\ pass\ benefit\ for\ our\ team|our\ rinkball\ pass\ benefit\ program|our\ rinkball\ pass\ benefits\ program|our\ rinkball\ pass\ benefit\ plan|our\ rinkball\ pass\ benefits\ plan|our\ rinkball\ pass\ benefit\ package|our\ rinkball\ pass\ benefits\ package|your\ rinkball\ pass\ benefit\ program|your\ rinkball\ pass\ benefit\ plan|rinkball\ pass\ benefit\ for\ remote\ staff|rinkball\ pass\ benefits\ for\ remote\ staff|rinkball\ pass\ benefit\ for\ remote\ employees|rinkball\ pass\ benefits\ for\ remote\ employees|rinkball\ pass\ benefit\ for\ remote\ team|rinkball\ pass\ benefit\ for\ remote\ workers|rinkball\ pass\ benefit\ for\ remote\ team\ members|remote\ rinkball\ pass\ benefit|remote\ rinkball\ pass\ benefits|remote\ rinkball\ pass\ benefit\ program|rinkball\ pass\ benefit\ for\ hybrid\ staff|rinkball\ pass\ benefit\ for\ hybrid\ employees|hybrid\ rinkball\ pass\ benefit|rinkball\ pass\ benefit\ for\ on\-site\ staff|staff\ rinkball\ pass\ benefit|staff\ rinkball\ pass\ benefits|rinkball\ pass\ benefit\ schemes|rinkball\ pass\ benefits\ schemes|rinkball\ pass\ benefit\ of\ \$50|rinkball\ pass\ benefits\ of\ \$50|rinkball\ pass\ benefit\ of\ \$25|rinkball\ pass\ benefit\ of\ \$200|monthly\ free\ rinkball\ pass\ benefits|free\ monthly\ rinkball\ pass\ benefit\ program|with\ rinkball\ pass\ benefits|with\ the\ rinkball\ pass\ benefit|with\ the\ rinkball\ pass\ benefits|our\ rinkball\ pass\ benefit\ for\ staff|our\ rinkball\ pass\ benefits\ for\ staff|our\ rinkball\ pass\ benefit\ for\ employees|our\ rinkball\ pass\ benefit\ for\ team|your\ rinkball\ pass\ benefit\ for\ staff|rinkball\ pass\ benefits\ provided|rinkball\ pass\ benefit\ provided\ for\ staff|weekly\ rinkball\ pass\ benefit\ program|weekly\ rinkball\ pass\ benefits\ program|weekly\ rinkball\ pass\ benefit\ plan|daily\ rinkball\ pass\ benefit\ program|rinkball\ pass\ benefit\ for\ part\-timers|rinkball\ pass\ benefits\ for\ part\-timers|rinkball\ pass\ benefit\ for\ part\-time\ staff|rinkball\ pass\ benefit\ for\ full\-time\ staff|complimentary\ rinkball\ pass\ benefit|complimentary\ rinkball\ pass\ benefits|rinkball\ pass\ benefit\ for\ vendors|rinkball\ pass\ benefits\ for\ vendors|rinkball\ pass\ benefit\ onsite|rinkball\ pass\ benefits\ onsite|rinkball\ pass\ benefit\ on\-site|rinkball\ pass\ benefit\ for\ seasonal\ staff|rinkball\ pass\ benefits\ for\ seasonal\ staff|rinkball\ pass\ benefit\ for\ temporary\ staff|rinkball\ pass\ benefits\ for\ temporary\ staff|rinkball\ pass\ benefit\ for\ contract\ staff|rinkball\ pass\ benefits\ for\ contract\ staff|rinkball\ pass\ benefits\ for\ on\-site\ staff|rinkball\ pass\ benefits\ for\ on\-site\ employees|rinkball\ pass\ benefits\ for\ hybrid\ staff|rinkball\ pass\ benefits\ for\ hybrid\ employees|rinkball\ pass\ benefit\ for\ hybrid\ team|rinkball\ pass\ benefits\ for\ hybrid\ team|rinkball\ pass\ benefits\ for\ remote\ workers|rinkball\ pass\ benefit\ for\ on\-site\ team|rinkball\ pass\ benefits\ for\ on\-site\ team|rinkball\ pass\ benefit\ for\ on\-site\ workers|rinkball\ pass\ benefits\ for\ on\-site\ workers|rinkball\ pass\ benefit\ included\ for\ everyone|rinkball\ pass\ benefits\ included\ for\ everyone|rinkball\ pass\ benefit\ \(free\)|rinkball\ pass\ benefits\ \(free\)|rinkball\ pass\ benefit\ for\ seasonal\ employees|rinkball\ pass\ benefit\ for\ temporary\ employees|seasonal\ rinkball\ pass\ benefit|temporary\ rinkball\ pass\ benefit|rinkball\ pass\ benefit\ for\ seasonal\ workers|rinkball\ pass\ benefits\ for\ seasonal\ workers|rinkball\ pass\ benefit\ for\ contract\ workers|rinkball\ pass\ benefits\ for\ contract\ workers|rinkball\ pass\ benefit\ for\ hybrid\ workers|rinkball\ pass\ benefits\ for\ hybrid\ workers|rinkball\ pass\ benefit\ options|rinkball\ pass\ benefits\ options|rinkball\ pass\ benefit\ option|rinkball\ pass\ benefit\ for\ volunteers|rinkball\ pass\ benefits\ for\ volunteers|rinkball\ pass\ benefits\?|rinkball\ pass\ benefits:|rinkball\ pass\ benefits\.|rinkball\ pass\ benefits!|rinkball\ pass\ benefits\)|rinkball\ pass\ benefit\ included\ for\ all|employees\ rinkball\ pass\ benefit|employees\ rinkball\ pass\ benefits|a\ rinkball\ pass\ benefit\ for\ employees|a\ rinkball\ pass\ benefit\ for\ staff|the\ rinkball\ pass\ benefit\ for\ employees|the\ rinkball\ pass\ benefit\ for\ staff|rinkball\ pass\ benefit\ for\ the\ whole\ team|rinkball\ pass\ benefits\ for\ the\ whole\ team|rinkball\ pass\ benefit\ for\ everybody|rinkball\ pass\ benefits\ for\ everybody|paid\ rinkball\ pass\ benefit|paid\ rinkball\ pass\ benefits|rinkball\ pass\ benefit\ reimbursement|rinkball\ pass\ benefits\ reimbursement|rinkball\ pass\ benefit\ for\ new\ staff|rinkball\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ rinkball\ pass\ benefit|includes\ generous\ rinkball\ pass\ benefit|rinkball\ pass\ benefit\ for\ new\ employees|rinkball\ pass\ benefits\ for\ new\ employees|rinkball\ pass\ benefit\ for\ all|rinkball\ pass\ benefits\ for\ all|rinkball\ pass\ benefit\ for\ the\ staff|rinkball\ pass\ benefits\ for\ the\ staff|rinkball\ pass\ benefit\ for\ the\ employees|rinkball\ pass\ benefits\ for\ the\ employees|rinkball\ pass\ benefit\ for\ people|rinkball\ pass\ benefits\ for\ people|rinkball\ pass\ benefit\ for\ the\ office|rinkball\ pass\ benefits\ for\ the\ office|offers\ rinkball\ pass\ benefit|offers\ rinkball\ pass\ benefits|rinkball\ pass\ benefit\ at\ no\ cost|rinkball\ pass\ benefits\ at\ no\ cost|rinkball\ pass\ benefit\ annually|rinkball\ pass\ benefits\ annually|rinkball\ pass\ benefit\ yearly|rinkball\ pass\ benefits\ yearly|rinkball\ pass\ benefit\ for\ staff\ members|rinkball\ pass\ benefits\ for\ staff\ members|rinkball\ pass\ benefit\ of\ \$75|rinkball\ pass\ benefit\ of\ \$150|rinkball\ pass\ benefit\ of\ \$1000|yearly\ rinkball\ pass\ benefit|yearly\ rinkball\ pass\ benefits|we\ offer\ a\ rinkball\ pass\ benefit|we\ offer\ rinkball\ pass\ benefit|rinkball\ pass\ benefit\ applies|rinkball\ pass\ benefits\ apply|rinkball\ pass\ benefit\ eligibility|rinkball\ pass\ benefits\ eligibility|rinkball\ pass\ benefit\ for\ freelancers|rinkball\ pass\ benefits\ for\ freelancers|rinkball\ pass\ benefit\ for\ gig\ workers|rinkball\ pass\ benefit\ for\ shift\ workers|rinkball\ pass\ benefit\ for\ night\ staff|rinkball\ pass\ benefit\ for\ weekend\ staff|rinkball\ pass\ benefit\ for\ hourly\ staff|rinkball\ pass\ benefit\ for\ managers|rinkball\ pass\ benefit\ for\ directors|rinkball\ pass\ benefit\ for\ drivers|rinkball\ pass\ benefit\ for\ nurses|rinkball\ pass\ benefit\ for\ trainees|rinkball\ pass\ benefit\ for\ part\-time\ workers|rinkball\ pass\ benefits\ for\ part\-time\ workers|rinkball\ pass\ benefit\ for\ full\-time\ workers|rinkball\ pass\ benefits\ for\ full\-time\ workers|rinkball\ pass\ benefit\ for\ our\ contractors|rinkball\ pass\ benefits\ for\ our\ contractors|rinkball\ pass\ benefit\ of\ \$250|rinkball\ pass\ benefit\ of\ \$300|rinkball\ pass\ benefit\ worth\ \$100|rinkball\ pass\ benefit\ worth\ \$500|rinkball\ pass\ benefit\ up\ to\ \$100|rinkball\ pass\ benefits\ up\ to\ \$100|rinkball\ pass\ benefit\ \(monthly\)|rinkball\ pass\ benefits\ \(monthly\)|rinkball\ pass\ benefit\ \(remote\)|rinkball\ pass\ benefit\ \(for\ employees\)|rinkball\ pass\ benefit\ subsidy|rinkball\ pass\ benefit\ discount|rinkball\ pass\ benefit\ voucher|subsidized\ rinkball\ pass\ benefit|subsidized\ rinkball\ pass\ benefits|company\ rinkball\ pass\ benefit|company\ rinkball\ pass\ benefits|rinkball\ pass\ benefit\ –\ program|rinkball\ pass\ benefit\ –\ included|rinkball\ pass\ benefit!!|rinkball\ pass\ benefits!!|rinkball\ pass\ benefit!\?|rinkball\ pass\ benefit\ for\ students|rinkball\ pass\ benefits\ for\ students|rinkball\ pass\ benefit\ for\ learners|rinkball\ pass\ benefits\ for\ learners|rinkball\ pass\ benefit\ for\ pupils|rinkball\ pass\ benefit\ for\ teachers|rinkball\ pass\ benefit\ for\ parents|rinkball\ pass\ benefit\ for\ graduates|rinkball\ pass\ benefit\ for\ alumni|rinkball\ pass\ benefit\ for\ a\ student|student\ rinkball\ pass\ benefit|student\ rinkball\ pass\ benefits|rinkball\ pass\ benefit\ credit|rinkball\ pass\ benefits\ credit|rinkball\ pass\ benefit\ credits|rinkball\ pass\ benefit\ worth\ \$250|rinkball\ pass\ benefits\ worth\ \$250|rinkball\ pass\ benefit\ worth\ \$50|rinkball\ pass\ benefit\ worth\ \$200|rinkball\ pass\ benefit\ worth\ \$75|rinkball\ pass\ benefit\ worth\ \$150|rinkball\ pass\ benefit\ of\ \$500|rinkball\ pass\ benefits\ of\ \$500|rinkball\ pass\ benefit\ up\ to\ \$250|rinkball\ pass\ benefits\ up\ to\ \$250|rinkball\ pass\ benefit\ allowance|rinkball\ pass\ benefits\ allowance|rinkball\ pass\ benefit\ cashback|rinkball\ pass\ benefit\ rebate|rinkball\ pass\ benefit\ refund|rinkball\ pass\ benefit\-programs|rinkball\ pass\ benefits\-programs|rinkball\ pass\ benefit\-plans|rinkball\ pass\ benefit\-packages|rinkball\ pass\ benefit–program|rinkball\ pass\ benefit–programs|rinkball\ pass\ benefit–plan|rinkball\ pass\ benefit–plans|rinkball\ pass\ benefit–package|rinkball\ pass\ benefit–packages|rinkball\ pass\ benefits–program|rinkball\ pass\ benefits–programs|rinkball\ pass\ benefit—program|rinkball\ pass\ benefit—programs|rinkball\ pass\ benefit—plan|rinkball\ pass\ benefit—package|rinkball\ pass\ benefit\ \(staff\)|rinkball\ pass\ benefits\ \(staff\)|rinkball\ pass\ benefit\ \(employees\)|rinkball\ pass\ benefit\ \(team\)|rinkball\ pass\ benefit\ \(all\ staff\)|rinkball\ pass\ benefit\ \(everyone\)|rinkball\ pass\ benefit\ \(for\ staff\)|no\ rinkball\ pass\ benefit|no\ rinkball\ pass\ benefits|rinkball\ pass\ benefit\ policy|rinkball\ pass\ benefits\ policy|rinkball\ pass\ benefit\ policies|rinkball\ pass\ benefits–plan|rinkball\ pass\ benefits–plans|rinkball\ pass\ benefits–package|rinkball\ pass\ benefits–packages|rinkball\ pass\ benefits—program|rinkball\ pass\ benefits—programs|rinkball\ pass\ benefits—plan|rinkball\ pass\ benefits—plans|rinkball\ pass\ benefits—package|rinkball\ pass\ benefits—packages|rinkball\ pass\ benefit—plans|rinkball\ pass\ benefit—packages|rinkball\ pass\ benefit\-perk|rinkball\ pass\ benefit\-perks|rinkball\ pass\ benefits\-perk|rinkball\ pass\ benefit\-scheme|rinkball\ pass\ benefit\-schemes|rinkball\ pass\ benefit\-option|rinkball\ pass\ benefit\-options|rinkball\ pass\ benefit\-policy|rinkball\ pass\ benefit\-policies|rinkball\ pass\ benefit\-entitlement|rinkball\ pass\ benefit\-reimbursement|rinkball\ pass\ benefit\-stipend|rinkball\ pass\ benefit\-allowance|a\ rinkball\ pass\ benefit\ plan|a\ rinkball\ pass\ benefit\ plans|a\ rinkball\ pass\ benefit\ package|a\ rinkball\ pass\ benefit\ packages|a\ rinkball\ pass\ benefits\ plan|a\ rinkball\ pass\ benefits\ package|a\ rinkball\ pass\ benefit\ perk|a\ rinkball\ pass\ benefit\ scheme|a\ rinkball\ pass\ benefit\ policy|the\ rinkball\ pass\ benefit\ plan|the\ rinkball\ pass\ benefit\ package|the\ rinkball\ pass\ benefits\ plan|the\ rinkball\ pass\ benefits\ package|the\ rinkball\ pass\ benefit\ perk|the\ rinkball\ pass\ benefit\ scheme|rinkball\ pass\ benefit\ today|rinkball\ pass\ benefits\ today|rinkball\ pass\ benefit\ now|rinkball\ pass\ benefits\ now|rinkball\ pass\ benefit\ plan\ today|rinkball\ pass\ benefit\ program\ today|rinkball\ pass\ benefit\ of\ \$400|rinkball\ pass\ benefits\ of\ \$400|rinkball\ pass\ benefit\ worth\ \$400|rinkball\ pass\ benefits\ worth\ \$400|rinkball\ pass\ benefit\ up\ to\ \$400|rinkball\ pass\ benefits\ up\ to\ \$400|rinkball\ pass\ benefit\ of\ \$600|rinkball\ pass\ benefits\ of\ \$600|rinkball\ pass\ benefit\ worth\ \$600|rinkball\ pass\ benefits\ worth\ \$600|rinkball\ pass\ benefit\ up\ to\ \$600|rinkball\ pass\ benefits\ up\ to\ \$600|rinkball\ pass\ benefit\ of\ \$800|rinkball\ pass\ benefits\ of\ \$800|rinkball\ pass\ benefit\ worth\ \$800|rinkball\ pass\ benefits\ worth\ \$800|rinkball\ pass\ benefit\ up\ to\ \$800|rinkball\ pass\ benefits\ up\ to\ \$800|rinkball\ pass\ benefit\ for\ dads|rinkball\ pass\ benefits\ for\ dads|rinkball\ pass\ benefit\ for\ fathers|rinkball\ pass\ benefits\ for\ fathers|rinkball\ pass\ benefits\ for\ parents|rinkball\ pass\ benefit\ for\ crew|rinkball\ pass\ benefits\ for\ crew|rinkball\ pass\ benefit\ for\ aides|rinkball\ pass\ benefits\ for\ aides|rinkball\ pass\ benefit\ for\ temps|rinkball\ pass\ benefits\ for\ temps|rinkball\ pass\ benefit\ for\ helpers|rinkball\ pass\ benefits\ for\ helpers|rinkball\ pass\ benefit\ for\ apprentices|rinkball\ pass\ benefits\ for\ apprentices|rinkball\ pass\ benefit\ for\ applicants|rinkball\ pass\ benefits\ for\ applicants|rinkball\ pass\ benefit\ for\ candidates|rinkball\ pass\ benefits\ for\ candidates|rinkball\ pass\ benefit\ for\ executives|rinkball\ pass\ benefits\ for\ executives|rinkball\ pass\ benefit\ bonus|rinkball\ pass\ benefits\ bonus|rinkball\ pass\ benefit\ grant|rinkball\ pass\ benefits\ grant|rinkball\ pass\ benefit\ points|rinkball\ pass\ benefits\ points|rinkball\ pass\ benefit\ reward|rinkball\ pass\ benefits\ reward|rinkball\ pass\ benefit\ coverage|rinkball\ pass\ benefits\ coverage|rinkball\ pass\ benefit\ fund|rinkball\ pass\ benefits\ fund|rinkball\ pass\ benefit\ support|rinkball\ pass\ benefits\ support|additional\ rinkball\ pass\ benefit|additional\ rinkball\ pass\ benefits|extra\ rinkball\ pass\ benefit|extra\ rinkball\ pass\ benefits|rinkball\ pass\ benefit\ \$400|rinkball\ pass\ benefits\ \$400|rinkball\ pass\ benefit\ \$600|rinkball\ pass\ benefits\ \$600|rinkball\ pass\ benefit\ \$800|rinkball\ pass\ benefits\ \$800|rinkball\ pass\ benefit\ \$900|rinkball\ pass\ benefits\ \$900|rinkball\ pass\ benefit\ of\ \$900|rinkball\ pass\ benefits\ of\ \$900|rinkball\ pass\ benefit\ worth\ \$900|rinkball\ pass\ benefits\ worth\ \$900|rinkball\ pass\ benefit\ up\ to\ \$900|rinkball\ pass\ benefits\ up\ to\ \$900|rinkball\ pass\ benefit\ for\ moms|rinkball\ pass\ benefits\ for\ moms|rinkball\ pass\ benefit\ for\ mothers|rinkball\ pass\ benefits\ for\ mothers|rinkball\ pass\ benefit\ for\ kids|rinkball\ pass\ benefits\ for\ kids|rinkball\ pass\ benefit\ for\ children|rinkball\ pass\ benefits\ for\ children|rinkball\ pass\ benefit\ for\ seniors|rinkball\ pass\ benefits\ for\ seniors|rinkball\ pass\ benefit\ for\ retirees|rinkball\ pass\ benefits\ for\ retirees|rinkball\ pass\ benefit\ for\ veterans|rinkball\ pass\ benefits\ for\ veterans|rinkball\ pass\ benefit\ for\ spouses|rinkball\ pass\ benefits\ for\ spouses|rinkball\ pass\ benefit\ for\ partners|rinkball\ pass\ benefits\ for\ partners|rinkball\ pass\ benefit\ for\ families|rinkball\ pass\ benefits\ for\ families|rinkball\ pass\ benefit\ for\ dependents|rinkball\ pass\ benefits\ for\ dependents|rinkball\ pass\ benefit\ card|rinkball\ pass\ benefits\ card|rinkball\ pass\ benefit\ pass|rinkball\ pass\ benefits\ pass|rinkball\ pass\ benefit\ access|rinkball\ pass\ benefits\ access|rinkball\ pass\ benefit\ entry|rinkball\ pass\ benefits\ entry|rinkball\ pass\ benefit\ \$1000|rinkball\ pass\ benefits\ \$1000|rinkball\ pass\ benefit\ worth\ \$1000|rinkball\ pass\ benefits\ worth\ \$1000|rinkball\ pass\ benefit\ up\ to\ \$1000|rinkball\ pass\ benefits\ up\ to\ \$1000|rinkball\ pass\ benefit\ \$125|rinkball\ pass\ benefits\ \$125|rinkball\ pass\ benefit\ \$175|rinkball\ pass\ benefits\ \$175|rinkball\ pass\ benefit\ for\ grandparents|rinkball\ pass\ benefits\ for\ grandparents|rinkball\ pass\ benefit\ for\ toddlers|rinkball\ pass\ benefits\ for\ toddlers|rinkball\ pass\ benefit\ for\ infants|rinkball\ pass\ benefits\ for\ infants|rinkball\ pass\ benefit\ for\ babies|rinkball\ pass\ benefits\ for\ babies|rinkball\ pass\ benefit\ for\ teens|rinkball\ pass\ benefits\ for\ teens|rinkball\ pass\ benefit\ for\ teenagers|rinkball\ pass\ benefits\ for\ teenagers|rinkball\ pass\ benefit\ for\ adults|rinkball\ pass\ benefits\ for\ adults|rinkball\ pass\ benefit\ for\ women|rinkball\ pass\ benefits\ for\ women|rinkball\ pass\ benefit\ for\ men|rinkball\ pass\ benefits\ for\ men|rinkball\ pass\ benefit\ for\ girls|rinkball\ pass\ benefits\ for\ girls|rinkball\ pass\ benefit\ for\ boys|rinkball\ pass\ benefits\ for\ boys|rinkball\ pass\ benefit\ ticket|rinkball\ pass\ benefits\ ticket|rinkball\ pass\ benefits\ voucher|rinkball\ pass\ benefit\ membership|rinkball\ pass\ benefits\ membership|rinkball\ pass\ benefit\ subscription|rinkball\ pass\ benefits\ subscription|rinkball\ pass\ benefit\ \$1500|rinkball\ pass\ benefits\ \$1500|rinkball\ pass\ benefit\ worth\ \$1500|rinkball\ pass\ benefits\ worth\ \$1500|rinkball\ pass\ benefit\ up\ to\ \$1500|rinkball\ pass\ benefits\ up\ to\ \$1500|rinkball\ pass\ benefit\ \$225|rinkball\ pass\ benefits\ \$225|rinkball\ pass\ benefit\ \$275|rinkball\ pass\ benefits\ \$275|rinkball\ pass\ benefit\ is\ included|rinkball\ pass\ benefits\ are\ included|rinkball\ pass\ benefit\ is\ provided|rinkball\ pass\ benefits\ are\ provided|rinkball\ pass\ benefit\ \-\ included|rinkball\ pass\ benefits\ \-\ included|rinkball\ pass\ benefit\ \-\ provided|rinkball\ pass\ benefits\ \-\ provided|a\ monthly\ rinkball\ pass\ benefit|a\ monthly\ rinkball\ pass\ benefits|the\ monthly\ rinkball\ pass\ benefit|rinkball\ pass\ benefit\ per\ month|rinkball\ pass\ benefits\ per\ month|rinkball\ pass\ benefit\ per\ year|rinkball\ pass\ benefits\ per\ year|rinkball\ pass\ benefit\ \(worth\ \$100\)|rinkball\ pass\ benefits\ \(worth\ \$100\)|rinkball\ pass\ benefit\ \&\ more|rinkball\ pass\ benefits\ \&\ more|rinkball\ pass\ benefit\ from\ day\ one|rinkball\ pass\ benefits\ from\ day\ one|rinkball\ pass\ benefit\ for\ every\ employee|rinkball\ pass\ benefits\ for\ every\ employee|rinkball\ pass\ benefit\ for\ each\ employee|rinkball\ pass\ benefits\ for\ each\ employee|rinkball\ pass\ benefit\ for\ every\ worker|rinkball\ pass\ benefits\ for\ every\ worker|rinkball\ pass\ benefit\ for\ each\ worker|rinkball\ pass\ benefits\ for\ each\ worker|rinkball\ pass\ benefit\ for\ employee|rinkball\ pass\ benefits\ for\ employee|rinkball\ pass\ benefit\ for\ worker|rinkball\ pass\ benefits\ for\ worker|rinkball\ pass\ benefit\ for\ all\ the\ staff|rinkball\ pass\ benefits\ for\ all\ the\ staff|rinkball\ pass\ benefit\ for\ all\ the\ employees|rinkball\ pass\ benefits\ for\ all\ the\ employees|rinkball\ pass\ benefit\ perks|rinkball\ pass\ benefits\ perks|rinkball\ pass\ benefit\ weekly|rinkball\ pass\ benefits\ weekly|rinkball\ pass\ benefit\ \$700|rinkball\ pass\ benefits\ \$700|rinkball\ pass\ benefit\ \$500|rinkball\ pass\ benefits\ \$500|rinkball\ pass\ benefit\ worth\ \$950|rinkball\ pass\ benefits\ worth\ \$950|rinkball\ pass\ benefit\ worth\ \$700|rinkball\ pass\ benefits\ worth\ \$700|rinkball\ pass\ benefit\ up\ to\ \$700|rinkball\ pass\ benefits\ up\ to\ \$700|rinkball\ pass\ benefit\ for\ sons|rinkball\ pass\ benefits\ for\ sons|rinkball\ pass\ benefit\ for\ daughters|rinkball\ pass\ benefits\ for\ daughters|rinkball\ pass\ benefit\ for\ siblings|rinkball\ pass\ benefits\ for\ siblings|rinkball\ pass\ benefit\ for\ brothers|rinkball\ pass\ benefits\ for\ brothers|rinkball\ pass\ benefit\ for\ sisters|rinkball\ pass\ benefits\ for\ sisters|rinkball\ pass\ benefit\ for\ husbands|rinkball\ pass\ benefits\ for\ husbands|rinkball\ pass\ benefit\ for\ wives|rinkball\ pass\ benefits\ for\ wives|rinkball\ pass\ benefit\ for\ grandchildren|rinkball\ pass\ benefits\ for\ grandchildren|rinkball\ pass\ benefit\ for\ nieces|rinkball\ pass\ benefits\ for\ nieces|rinkball\ pass\ benefit\ for\ nephews|rinkball\ pass\ benefits\ for\ nephews|rinkball\ pass\ benefit\ for\ uncles|rinkball\ pass\ benefits\ for\ uncles|rinkball\ pass\ benefit\ for\ aunts|rinkball\ pass\ benefits\ for\ aunts|rinkball\ pass\ benefit\ for\ cousins|rinkball\ pass\ benefits\ for\ cousins|rinkball\ pass\ benefit\ wallet|rinkball\ pass\ benefits\ wallet|rinkball\ pass\ benefit\ gift|rinkball\ pass\ benefits\ gift|rinkball\ pass\ benefit\ coupon|rinkball\ pass\ benefits\ coupon|rinkball\ pass\ benefit\ deal|rinkball\ pass\ benefits\ deal|rinkball\ pass\ benefit\ credit\ card|rinkball\ pass\ benefits\ credit\ card|rinkball\ pass\ benefit\ gift\ card|rinkball\ pass\ benefits\ gift\ card|rinkball\ pass\ benefit\ \$2000|rinkball\ pass\ benefits\ \$2000|rinkball\ pass\ benefit\ worth\ \$2000|rinkball\ pass\ benefits\ worth\ \$2000|rinkball\ pass\ benefit\ up\ to\ \$2000|rinkball\ pass\ benefits\ up\ to\ \$2000|rinkball\ pass\ benefit\ \$325|rinkball\ pass\ benefits\ \$325|rinkball\ pass\ benefit\ \$375|rinkball\ pass\ benefits\ \$375|rinkball\ pass\ benefit…|rinkball\ pass\ benefits…|rinkball\ pass\ benefit\ …|rinkball\ pass\ benefits\ …|rinkball\ pass\ benefit\-|rinkball\ pass\ benefits\-|rinkball\ pass\ benefit\ \-|rinkball\ pass\ benefits\ \-|rinkball\ pass\ benefit–|rinkball\ pass\ benefits–|rinkball\ pass\ benefit—|rinkball\ pass\ benefits—|rinkball\ pass\ benefit\ wallet\ for\ employees|rinkball\ pass\ benefits\ wallet\ for\ employees|rinkball\ pass\ benefit\ wallet\ for\ staff|rinkball\ pass\ benefits\ wallet\ for\ staff|rinkball\ pass\ benefit\ for\ in\-laws|rinkball\ pass\ benefits\ for\ in\-laws|rinkball\ pass\ benefit\ for\ stepchildren|rinkball\ pass\ benefits\ for\ stepchildren|rinkball\ pass\ benefit\ for\ stepkids|rinkball\ pass\ benefits\ for\ stepkids|rinkball\ pass\ benefit\ for\ foster\ children|rinkball\ pass\ benefits\ for\ foster\ children|rinkball\ pass\ benefit\ for\ adopted\ children|rinkball\ pass\ benefits\ for\ adopted\ children|rinkball\ pass\ benefit\ for\ godchildren|rinkball\ pass\ benefits\ for\ godchildren|rinkball\ pass\ benefit\ for\ grandsons|rinkball\ pass\ benefits\ for\ grandsons|rinkball\ pass\ benefit\ for\ granddaughters|rinkball\ pass\ benefits\ for\ granddaughters|rinkball\ pass\ benefit\ for\ great\-grandchildren|rinkball\ pass\ benefits\ for\ great\-grandchildren|rinkball\ pass\ benefit\ for\ parents\-in\-law|rinkball\ pass\ benefits\ for\ parents\-in\-law|rinkball\ pass\ benefit\ for\ mothers\-in\-law|rinkball\ pass\ benefits\ for\ mothers\-in\-law|rinkball\ pass\ benefit\ for\ fathers\-in\-law|rinkball\ pass\ benefits\ for\ fathers\-in\-law|rinkball\ pass\ benefit\ for\ sisters\-in\-law|rinkball\ pass\ benefits\ for\ sisters\-in\-law|rinkball\ pass\ benefit\ for\ brothers\-in\-law|rinkball\ pass\ benefits\ for\ brothers\-in\-law|rinkball\ pass\ benefit\ check|rinkball\ pass\ benefits\ check|rinkball\ pass\ benefit\ payout|rinkball\ pass\ benefits\ payout|rinkball\ pass\ benefit\ app|rinkball\ pass\ benefits\ app|rinkball\ pass\ benefit\ portal|rinkball\ pass\ benefits\ portal|rinkball\ pass\ benefit\ account|rinkball\ pass\ benefits\ account|rinkball\ pass\ benefit\ balance|rinkball\ pass\ benefits\ balance|rinkball\ pass\ benefit\ \$2500|rinkball\ pass\ benefits\ \$2500|rinkball\ pass\ benefit\ worth\ \$2500|rinkball\ pass\ benefits\ worth\ \$2500|rinkball\ pass\ benefit\ up\ to\ \$2500|rinkball\ pass\ benefits\ up\ to\ \$2500|rinkball\ pass\ benefit\ \$100|rinkball\ pass\ benefits\ \$100|rinkball\ pass\ benefit\ \$425|rinkball\ pass\ benefits\ \$425|rinkball\ pass\ benefit\ \$475|rinkball\ pass\ benefits\ \$475|rinkball\ pass\ benefit\ each\ month|rinkball\ pass\ benefits\ each\ month|rinkball\ pass\ benefit\ every\ month|rinkball\ pass\ benefits\ every\ month|rinkball\ pass\ benefit\ each\ year|rinkball\ pass\ benefits\ each\ year|rinkball\ pass\ benefit\ every\ year|rinkball\ pass\ benefits\ every\ year|rinkball\ pass\ benefit\ each\ week|rinkball\ pass\ benefits\ each\ week|rinkball\ pass\ benefit\ every\ week|rinkball\ pass\ benefits\ every\ week|rinkball\ pass\ benefit\ each\ day|rinkball\ pass\ benefits\ each\ day|rinkball\ pass\ benefit\ every\ day|rinkball\ pass\ benefits\ every\ day|rinkball\ pass\ benefit\ per\ week|rinkball\ pass\ benefits\ per\ week|rinkball\ pass\ benefit\ per\ day|rinkball\ pass\ benefits\ per\ day|rinkball\ pass\ benefit;|rinkball\ pass\ benefits;|rinkball\ pass\ benefit,|rinkball\ pass\ benefits,|rinkball\ pass\ benefit\ check\ for\ employees|rinkball\ pass\ benefits\ check\ for\ employees|rinkball\ pass\ benefit\ account\ for\ staff|rinkball\ pass\ benefits\ account\ for\ staff|free\ rinkball\ pass\ benefits\ for\ all\ staff|free\ rinkball\ pass\ benefit\ for\ all\ employees|free\ rinkball\ pass\ benefits\ for\ all\ employees|free\ rinkball\ pass\ benefits\ for\ team|free\ rinkball\ pass\ benefit\ for\ volunteers|free\ rinkball\ pass\ benefits\ for\ volunteers|free\ rinkball\ pass\ benefit\ for\ workers|free\ rinkball\ pass\ benefits\ for\ workers|free\ rinkball\ pass\ benefit\ for\ everyone|free\ rinkball\ pass\ benefits\ for\ everyone|free\ rinkball\ pass\ benefit\ for\ team\ members|free\ rinkball\ pass\ benefits\ for\ team\ members|free\ rinkball\ pass\ benefit\ for\ colleagues|free\ rinkball\ pass\ benefits\ for\ colleagues|includes\ rinkball\ pass\ benefit\ for\ staff|includes\ rinkball\ pass\ benefits\ for\ staff|includes\ rinkball\ pass\ benefit\ for\ employees|includes\ rinkball\ pass\ benefits\ for\ employees|includes\ rinkball\ pass\ benefit\ for\ all\ staff|includes\ rinkball\ pass\ benefits\ for\ all\ staff|includes\ rinkball\ pass\ benefit\ for\ all\ employees|includes\ rinkball\ pass\ benefits\ for\ all\ employees|includes\ rinkball\ pass\ benefit\ for\ team|includes\ rinkball\ pass\ benefits\ for\ team|includes\ rinkball\ pass\ benefit\ for\ volunteers|includes\ rinkball\ pass\ benefits\ for\ volunteers|includes\ rinkball\ pass\ benefit\ for\ workers|includes\ rinkball\ pass\ benefits\ for\ workers|includes\ rinkball\ pass\ benefit\ for\ everyone|includes\ rinkball\ pass\ benefits\ for\ everyone|includes\ rinkball\ pass\ benefit\ for\ team\ members|includes\ rinkball\ pass\ benefits\ for\ team\ members|includes\ rinkball\ pass\ benefit\ for\ colleagues|includes\ rinkball\ pass\ benefits\ for\ colleagues|with\ rinkball\ pass\ benefit\ for\ staff|with\ rinkball\ pass\ benefits\ for\ staff|with\ rinkball\ pass\ benefit\ for\ employees|with\ rinkball\ pass\ benefits\ for\ employees|with\ rinkball\ pass\ benefit\ for\ all\ staff|with\ rinkball\ pass\ benefits\ for\ all\ staff|with\ rinkball\ pass\ benefit\ for\ all\ employees|with\ rinkball\ pass\ benefits\ for\ all\ employees|with\ rinkball\ pass\ benefit\ for\ team|with\ rinkball\ pass\ benefits\ for\ team|with\ rinkball\ pass\ benefit\ for\ volunteers|with\ rinkball\ pass\ benefits\ for\ volunteers|with\ rinkball\ pass\ benefit\ for\ workers|with\ rinkball\ pass\ benefits\ for\ workers|with\ rinkball\ pass\ benefit\ for\ everyone|with\ rinkball\ pass\ benefits\ for\ everyone|with\ rinkball\ pass\ benefit\ for\ team\ members|with\ rinkball\ pass\ benefits\ for\ team\ members|with\ rinkball\ pass\ benefit\ for\ colleagues|with\ rinkball\ pass\ benefits\ for\ colleagues|our\ rinkball\ pass\ benefits\ for\ employees|our\ rinkball\ pass\ benefit\ for\ all\ staff|our\ rinkball\ pass\ benefits\ for\ all\ staff|our\ rinkball\ pass\ benefit\ for\ all\ employees|our\ rinkball\ pass\ benefits\ for\ all\ employees|our\ rinkball\ pass\ benefits\ for\ team|our\ rinkball\ pass\ benefit\ for\ volunteers|our\ rinkball\ pass\ benefits\ for\ volunteers|our\ rinkball\ pass\ benefit\ for\ workers|our\ rinkball\ pass\ benefits\ for\ workers|our\ rinkball\ pass\ benefit\ for\ everyone|our\ rinkball\ pass\ benefits\ for\ everyone|our\ rinkball\ pass\ benefit\ for\ team\ members|our\ rinkball\ pass\ benefits\ for\ team\ members|our\ rinkball\ pass\ benefit\ for\ colleagues|our\ rinkball\ pass\ benefits\ for\ colleagues|your\ rinkball\ pass\ benefits\ for\ staff|your\ rinkball\ pass\ benefit\ for\ employees|your\ rinkball\ pass\ benefits\ for\ employees|your\ rinkball\ pass\ benefit\ for\ all\ staff|your\ rinkball\ pass\ benefits\ for\ all\ staff|your\ rinkball\ pass\ benefit\ for\ all\ employees|your\ rinkball\ pass\ benefits\ for\ all\ employees|your\ rinkball\ pass\ benefit\ for\ team|your\ rinkball\ pass\ benefits\ for\ team|your\ rinkball\ pass\ benefit\ for\ volunteers|your\ rinkball\ pass\ benefits\ for\ volunteers|your\ rinkball\ pass\ benefit\ for\ workers|your\ rinkball\ pass\ benefits\ for\ workers|your\ rinkball\ pass\ benefit\ for\ everyone|your\ rinkball\ pass\ benefits\ for\ everyone|your\ rinkball\ pass\ benefit\ for\ team\ members|your\ rinkball\ pass\ benefits\ for\ team\ members|your\ rinkball\ pass\ benefit\ for\ colleagues|your\ rinkball\ pass\ benefits\ for\ colleagues|rinkball\ pass\ benefit\ for\ widows|rinkball\ pass\ benefits\ for\ widows|rinkball\ pass\ benefit\ for\ widowers|rinkball\ pass\ benefits\ for\ widowers|rinkball\ pass\ benefit\ for\ orphans|rinkball\ pass\ benefits\ for\ orphans|rinkball\ pass\ benefit\ for\ foster\ parents|rinkball\ pass\ benefits\ for\ foster\ parents|rinkball\ pass\ benefit\ for\ single\ parents|rinkball\ pass\ benefits\ for\ single\ parents|rinkball\ pass\ benefit\ for\ new\ parents|rinkball\ pass\ benefits\ for\ new\ parents|rinkball\ pass\ benefit\ for\ expecting\ mothers|rinkball\ pass\ benefits\ for\ expecting\ mothers|rinkball\ pass\ benefit\ for\ pregnant\ women|rinkball\ pass\ benefits\ for\ pregnant\ women|rinkball\ pass\ benefit\ helpline|rinkball\ pass\ benefits\ helpline|rinkball\ pass\ benefit\ hotline|rinkball\ pass\ benefits\ hotline|rinkball\ pass\ benefit\ center|rinkball\ pass\ benefits\ center|rinkball\ pass\ benefit\ centre|rinkball\ pass\ benefits\ centre|rinkball\ pass\ benefit\ office|rinkball\ pass\ benefits\ office|rinkball\ pass\ benefit\ desk|rinkball\ pass\ benefits\ desk|rinkball\ pass\ benefit\ line|rinkball\ pass\ benefits\ line|rinkball\ pass\ benefit\ \$3000|rinkball\ pass\ benefits\ \$3000|rinkball\ pass\ benefit\ worth\ \$3000|rinkball\ pass\ benefits\ worth\ \$3000|rinkball\ pass\ benefit\ up\ to\ \$3000|rinkball\ pass\ benefits\ up\ to\ \$3000|rinkball\ pass\ benefit\ \$525|rinkball\ pass\ benefits\ \$525|rinkball\ pass\ benefit\ \$575|rinkball\ pass\ benefits\ \$575|rinkball\ pass\ benefit\ twice\ a\ month|rinkball\ pass\ benefits\ twice\ a\ month|rinkball\ pass\ benefit\ twice\ a\ year|rinkball\ pass\ benefits\ twice\ a\ year|rinkball\ pass\ benefit\ once\ a\ month|rinkball\ pass\ benefits\ once\ a\ month|rinkball\ pass\ benefit\ once\ a\ year|rinkball\ pass\ benefits\ once\ a\ year|rinkball\ pass\ benefit\.\.|rinkball\ pass\ benefits\.\.|free\ rinkball\-pass\ benefit|free\ rinkball\-pass\ benefits|includes\ rinkball\-pass\ benefit|includes\ rinkball\-pass\ benefits|with\ rinkball\-pass\ benefit|with\ rinkball\-pass\ benefits|our\ rinkball\-pass\ benefit|our\ rinkball\-pass\ benefits|your\ rinkball\-pass\ benefit|your\ rinkball\-pass\ benefits|a\ rinkball\-pass\ benefits|the\ rinkball\-pass\ benefit|monthly\ rinkball\-pass\ benefit|monthly\ rinkball\-pass\ benefits|annual\ rinkball\-pass\ benefit|annual\ rinkball\-pass\ benefits|generous\ rinkball\-pass\ benefit|generous\ rinkball\-pass\ benefits|paid\ rinkball\-pass\ benefit|paid\ rinkball\-pass\ benefits|rinkball\-pass\ benefits\ for\ employees|rinkball\-pass\ benefits\ for\ all\ staff|rinkball\-pass\ benefits\ for\ all\ employees|rinkball\-pass\ benefits\ for\ team|rinkball\-pass\ benefit\ for\ volunteers|rinkball\-pass\ benefits\ for\ volunteers|rinkball\-pass\ benefit\ for\ workers|rinkball\-pass\ benefits\ for\ workers|rinkball\-pass\ benefit\ for\ everyone|rinkball\-pass\ benefits\ for\ everyone|rinkball\-pass\ benefit\ for\ team\ members|rinkball\-pass\ benefits\ for\ team\ members|rinkball\-pass\ benefit\ for\ colleagues|rinkball\-pass\ benefits\ for\ colleagues|rinkball\-pass\ benefit\ for\ contractors|rinkball\-pass\ benefits\ for\ contractors|rinkball\-pass\ benefit\ for\ interns|rinkball\-pass\ benefits\ for\ interns|rinkball\-pass\ benefit\ package|rinkball\-pass\ benefits\ package|rinkball\-pass\ benefit\ scheme|rinkball\-pass\ benefits\ scheme|rinkball\-pass\ benefit\ policy|rinkball\-pass\ benefits\ policy|rinkball\-pass\ benefit\ perk|rinkball\-pass\ benefits\ perk|rinkball\-pass\ benefit\ options|rinkball\-pass\ benefits\ options|rinkball\ pass\ benefit\ \$3500|rinkball\ pass\ benefits\ \$3500|rinkball\ pass\ benefit\ worth\ \$3500|rinkball\ pass\ benefits\ worth\ \$3500|rinkball\ pass\ benefit\ up\ to\ \$3500|rinkball\ pass\ benefits\ up\ to\ \$3500|rinkball\ pass\ benefit\ \$625|rinkball\ pass\ benefits\ \$625|rinkball\ pass\ benefit\ \$675|rinkball\ pass\ benefits\ \$675|rinkball\ pass\ benefit\ for\ stepparents|rinkball\ pass\ benefits\ for\ stepparents|rinkball\ pass\ benefit\ for\ stepmothers|rinkball\ pass\ benefits\ for\ stepmothers|rinkball\ pass\ benefit\ for\ stepfathers|rinkball\ pass\ benefits\ for\ stepfathers|rinkball\ pass\ benefit\ for\ godparents|rinkball\ pass\ benefits\ for\ godparents|rinkball\ pass\ benefit\ for\ godmothers|rinkball\ pass\ benefits\ for\ godmothers|rinkball\ pass\ benefit\ for\ godfathers|rinkball\ pass\ benefits\ for\ godfathers|rinkball\ pass\ benefit\ for\ boyfriends|rinkball\ pass\ benefits\ for\ boyfriends|rinkball\ pass\ benefit\ for\ girlfriends|rinkball\ pass\ benefits\ for\ girlfriends|rinkball\ pass\ benefit\ marketplace|rinkball\ pass\ benefits\ marketplace|rinkball\ pass\ benefit\ store|rinkball\ pass\ benefits\ store|rinkball\ pass\ benefit\ shop|rinkball\ pass\ benefits\ shop|rinkball\ pass\ benefit\ catalog|rinkball\ pass\ benefits\ catalog|rinkball\ pass\ benefit\ catalogue|rinkball\ pass\ benefits\ catalogue|rinkball\ pass\ benefit\ directory|rinkball\ pass\ benefits\ directory|rinkball\ pass\ benefit\ guide|rinkball\ pass\ benefits\ guide|rinkball\ pass\ benefit\ handbook|rinkball\ pass\ benefits\ handbook|rinkball\ pass\ benefit\ every\ other\ month|rinkball\ pass\ benefits\ every\ other\ month|rinkball\ pass\ benefit\ every\ other\ year|rinkball\ pass\ benefits\ every\ other\ year|rinkball\ pass\ benefit\ every\ other\ week|rinkball\ pass\ benefits\ every\ other\ week|rinkball\ pass\ benefit\ twice\ weekly|rinkball\ pass\ benefits\ twice\ weekly|rinkball\ pass\ benefit\ twice\ monthly|rinkball\ pass\ benefits\ twice\ monthly|rinkball\ pass\ benefit\ twice\ yearly|rinkball\ pass\ benefits\ twice\ yearly|rinkball\ pass\ benefit\ once\ weekly|rinkball\ pass\ benefits\ once\ weekly|rinkball\ pass\ benefits\.\.\.|"rinkball\ pass\ benefit"|"rinkball\ pass\ benefits"|'rinkball\ pass\ benefit'|'rinkball\ pass\ benefits'|“rinkball\ pass\ benefit”|“rinkball\ pass\ benefits”|‘rinkball\ pass\ benefit’|‘rinkball\ pass\ benefits’|\[rinkball\ pass\ benefit\]|\[rinkball\ pass\ benefits\]|\{rinkball\ pass\ benefit\}|\{rinkball\ pass\ benefits\}|«rinkball\ pass\ benefit»|«rinkball\ pass\ benefits»|\(rinkball\ pass\ benefit|\(rinkball\ pass\ benefits|\[rinkball\ pass\ benefit|\[rinkball\ pass\ benefits|rinkball​\ pass\ benefit|rinkball​\ pass\ benefits|rinkball\ pass\ bene​fit|rinkball\ pass\ bene​fits|rinkball‌\ pass\ benefit|rinkball‌\ pass\ benefits|rinkball\ pass\ bene‌fit|rinkball\ pass\ bene‌fits|rinkball‍\ pass\ benefit|rinkball‍\ pass\ benefits|rinkball\ pass\ bene‍fit|rinkball\ pass\ bene‍fits|rinkball­\ pass\ benefit|rinkball­\ pass\ benefits|rinkball\ pass\ bene­fit|rinkball\ pass\ bene­fits|rinkball⁠\ pass\ benefit|rinkball⁠\ pass\ benefits|rinkball\ pass\ bene⁠fit|rinkball\ pass\ bene⁠fits|rinkball﻿\ pass\ benefit|rinkball﻿\ pass\ benefits|rinkball\ pass\ bene﻿fit|rinkball\ pass\ bene﻿fits|rinkball\ pass\ benefit\ \&\ perks|rinkball\ pass\ benefits\ \&\ perks|rinkball\ pass\ benefit\ \+\ perks|rinkball\ pass\ benefits\ \+\ perks|rinkball\ pass\ benefit\ \&\ benefits|rinkball\ pass\ benefits\ \&\ benefits|rinkball\ pass\ benefit\ \+\ benefits|rinkball\ pass\ benefits\ \+\ benefits|rinkball\ pass\ benefit\ \&\ extras|rinkball\ pass\ benefits\ \&\ extras|rinkball\ pass\ benefit\ \+\ extras|rinkball\ pass\ benefits\ \+\ extras|plus\ rinkball\ pass\ benefit|plus\ rinkball\ pass\ benefits|plus\ rinkball\ pass\ benefit\ program|plus\ rinkball\ pass\ benefits\ program|also\ rinkball\ pass\ benefit|also\ rinkball\ pass\ benefits|also\ rinkball\ pass\ benefit\ program|also\ rinkball\ pass\ benefits\ program|our\ rinkball\ pass\ benefit\ scheme|our\ rinkball\ pass\ benefits\ scheme|our\ rinkball\ pass\ benefit\ perk|our\ rinkball\ pass\ benefits\ perk|your\ rinkball\ pass\ benefits\ program|your\ rinkball\ pass\ benefits\ plan|your\ rinkball\ pass\ benefit\ package|your\ rinkball\ pass\ benefits\ package|your\ rinkball\ pass\ benefit\ scheme|your\ rinkball\ pass\ benefits\ scheme|your\ rinkball\ pass\ benefit\ perk|your\ rinkball\ pass\ benefits\ perk|the\ rinkball\ pass\ benefits\ program|the\ rinkball\ pass\ benefits\ scheme|the\ rinkball\ pass\ benefits\ perk|a\ rinkball\ pass\ benefits\ scheme|a\ rinkball\ pass\ benefits\ perk|free\ rinkball\ pass\ benefit\ package|free\ rinkball\ pass\ benefits\ package|free\ rinkball\ pass\ benefit\ scheme|free\ rinkball\ pass\ benefits\ scheme|free\ rinkball\ pass\ benefit\ perk|free\ rinkball\ pass\ benefits\ perk|staff\ rinkball\ pass\ benefits\ program|staff\ rinkball\ pass\ benefit\ plan|staff\ rinkball\ pass\ benefits\ plan|staff\ rinkball\ pass\ benefit\ package|staff\ rinkball\ pass\ benefits\ package|staff\ rinkball\ pass\ benefit\ scheme|staff\ rinkball\ pass\ benefits\ scheme|staff\ rinkball\ pass\ benefit\ perk|staff\ rinkball\ pass\ benefits\ perk|employee\ rinkball\ pass\ benefits\ plan|employee\ rinkball\ pass\ benefit\ package|employee\ rinkball\ pass\ benefits\ package|employee\ rinkball\ pass\ benefit\ scheme|employee\ rinkball\ pass\ benefits\ scheme|employee\ rinkball\ pass\ benefit\ perk|employee\ rinkball\ pass\ benefits\ perk|monthly\ rinkball\ pass\ benefit\ scheme|monthly\ rinkball\ pass\ benefits\ scheme|monthly\ rinkball\ pass\ benefit\ perk|monthly\ rinkball\ pass\ benefits\ perk|annual\ rinkball\ pass\ benefits\ program|annual\ rinkball\ pass\ benefits\ plan|annual\ rinkball\ pass\ benefits\ package|annual\ rinkball\ pass\ benefit\ scheme|annual\ rinkball\ pass\ benefits\ scheme|annual\ rinkball\ pass\ benefit\ perk|annual\ rinkball\ pass\ benefits\ perk|generous\ rinkball\ pass\ benefits\ plan|generous\ rinkball\ pass\ benefits\ package|generous\ rinkball\ pass\ benefit\ scheme|generous\ rinkball\ pass\ benefits\ scheme|generous\ rinkball\ pass\ benefit\ perk|generous\ rinkball\ pass\ benefits\ perk|paid\ rinkball\ pass\ benefit\ program|paid\ rinkball\ pass\ benefits\ program|paid\ rinkball\ pass\ benefit\ plan|paid\ rinkball\ pass\ benefits\ plan|paid\ rinkball\ pass\ benefit\ package|paid\ rinkball\ pass\ benefits\ package|paid\ rinkball\ pass\ benefit\ scheme|paid\ rinkball\ pass\ benefits\ scheme|paid\ rinkball\ pass\ benefit\ perk|paid\ rinkball\ pass\ benefits\ perk|includes\ rinkball\ pass\ benefits\ program|includes\ rinkball\ pass\ benefit\ plan|includes\ rinkball\ pass\ benefits\ plan|includes\ rinkball\ pass\ benefit\ package|includes\ rinkball\ pass\ benefits\ package|includes\ rinkball\ pass\ benefit\ scheme|includes\ rinkball\ pass\ benefits\ scheme|includes\ rinkball\ pass\ benefit\ perk|includes\ rinkball\ pass\ benefits\ perk|with\ rinkball\ pass\ benefit\ program|with\ rinkball\ pass\ benefits\ program|with\ rinkball\ pass\ benefit\ plan|with\ rinkball\ pass\ benefits\ plan|with\ rinkball\ pass\ benefit\ package|with\ rinkball\ pass\ benefits\ package|with\ rinkball\ pass\ benefit\ scheme|with\ rinkball\ pass\ benefits\ scheme|with\ rinkball\ pass\ benefit\ perk|with\ rinkball\ pass\ benefits\ perk|rinkball\ pass\ benefit\ for\ fiances|rinkball\ pass\ benefits\ for\ fiances|rinkball\ pass\ benefit\ for\ fiancees|rinkball\ pass\ benefits\ for\ fiancees|rinkball\ pass\ benefit\ for\ roommates|rinkball\ pass\ benefits\ for\ roommates|rinkball\ pass\ benefit\ for\ housemates|rinkball\ pass\ benefits\ for\ housemates|rinkball\ pass\ benefit\ for\ neighbors|rinkball\ pass\ benefits\ for\ neighbors|rinkball\ pass\ benefit\ for\ neighbours|rinkball\ pass\ benefits\ for\ neighbours|rinkball\ pass\ benefit\ for\ guests|rinkball\ pass\ benefits\ for\ guests|rinkball\ pass\ benefit\ for\ visitors|rinkball\ pass\ benefits\ for\ visitors|rinkball\ pass\ benefit\ lounge|rinkball\ pass\ benefits\ lounge|rinkball\ pass\ benefit\ room|rinkball\ pass\ benefits\ room|rinkball\ pass\ benefit\ space|rinkball\ pass\ benefits\ space|rinkball\ pass\ benefit\ area|rinkball\ pass\ benefits\ area|rinkball\ pass\ benefit\ zone|rinkball\ pass\ benefits\ zone|rinkball\ pass\ benefit\ corner|rinkball\ pass\ benefits\ corner|rinkball\ pass\ benefit\ hub|rinkball\ pass\ benefits\ hub|rinkball\ pass\ benefit\ club|rinkball\ pass\ benefits\ club|rinkball\ pass\ benefit\ \$4000|rinkball\ pass\ benefits\ \$4000|rinkball\ pass\ benefit\ worth\ \$4000|rinkball\ pass\ benefits\ worth\ \$4000|rinkball\ pass\ benefit\ up\ to\ \$4000|rinkball\ pass\ benefits\ up\ to\ \$4000|rinkball\ pass\ benefit\ \$725|rinkball\ pass\ benefits\ \$725|rinkball\ pass\ benefit\ \$775|rinkball\ pass\ benefits\ \$775|rinkball\ pass\ benefit\ every\ fortnight|rinkball\ pass\ benefits\ every\ fortnight|rinkball\ pass\ benefit\ fortnightly|rinkball\ pass\ benefits\ fortnightly|rinkball\ pass\ benefit\ biweekly|rinkball\ pass\ benefits\ biweekly|rinkball\ pass\ benefit\ every\ two\ weeks|rinkball\ pass\ benefits\ every\ two\ weeks|rinkball\ pass\ benefit\ every\ two\ months|rinkball\ pass\ benefits\ every\ two\ months|rinkball\ pass\ benefit\~|rinkball\ pass\ benefits\~|rinkball\ pass\ benefit\*|rinkball\ pass\ benefits\*|rinkball\ pass\ benefit\ for\ landlords|rinkball\ pass\ benefits\ for\ landlords|rinkball\ pass\ benefit\ for\ landladies|rinkball\ pass\ benefits\ for\ landladies|rinkball\ pass\ benefit\ for\ tenants|rinkball\ pass\ benefits\ for\ tenants|rinkball\ pass\ benefit\ for\ renters|rinkball\ pass\ benefits\ for\ renters|rinkball\ pass\ benefit\ for\ homeowners|rinkball\ pass\ benefits\ for\ homeowners|rinkball\ pass\ benefit\ for\ residents|rinkball\ pass\ benefits\ for\ residents|rinkball\ pass\ benefit\ for\ occupants|rinkball\ pass\ benefits\ for\ occupants|rinkball\ pass\ benefit\ for\ dwellers|rinkball\ pass\ benefits\ for\ dwellers|rinkball\ pass\ benefit\ for\ lodgers|rinkball\ pass\ benefits\ for\ lodgers|rinkball\ pass\ benefit\ for\ boarders|rinkball\ pass\ benefits\ for\ boarders|rinkball\ pass\ benefit\ arena|rinkball\ pass\ benefits\ arena|rinkball\ pass\ benefit\ stadium|rinkball\ pass\ benefits\ stadium|rinkball\ pass\ benefit\ venue|rinkball\ pass\ benefits\ venue|rinkball\ pass\ benefit\ campus|rinkball\ pass\ benefits\ campus|rinkball\ pass\ benefit\ facility|rinkball\ pass\ benefits\ facility|rinkball\ pass\ benefit\ complex|rinkball\ pass\ benefits\ complex|rinkball\ pass\ benefit\ pavilion|rinkball\ pass\ benefits\ pavilion|rinkball\ pass\ benefit\ terrace|rinkball\ pass\ benefits\ terrace|rinkball\ pass\ benefit\ balcony|rinkball\ pass\ benefits\ balcony|rinkball\ pass\ benefit\ deck|rinkball\ pass\ benefits\ deck|rinkball\ pass\ benefit\ patio|rinkball\ pass\ benefits\ patio|rinkball\ pass\ benefit\ \$4500|rinkball\ pass\ benefits\ \$4500|rinkball\ pass\ benefit\ worth\ \$4500|rinkball\ pass\ benefits\ worth\ \$4500|rinkball\ pass\ benefit\ up\ to\ \$4500|rinkball\ pass\ benefits\ up\ to\ \$4500|rinkball\ pass\ benefit\ \$825|rinkball\ pass\ benefits\ \$825|rinkball\ pass\ benefit\ \$875|rinkball\ pass\ benefits\ \$875|rinkball\ pass\ benefit\ each\ quarter|rinkball\ pass\ benefits\ each\ quarter|rinkball\ pass\ benefit\ per\ quarter|rinkball\ pass\ benefits\ per\ quarter|rinkball\ pass\ benefit\ every\ semester|rinkball\ pass\ benefits\ every\ semester|rinkball\ pass\ benefit\ each\ semester|rinkball\ pass\ benefits\ each\ semester|rinkball\ pass\ benefit\ per\ semester|rinkball\ pass\ benefits\ per\ semester|rinkball\ pass\ benefit\ every\ trimester|rinkball\ pass\ benefits\ every\ trimester|rinkball\ pass\ benefit\^|rinkball\ pass\ benefits\^|rinkball\ pass\ benefit\#|rinkball\ pass\ benefits\#|rinkball\ pass\ benefit@|rinkball\ pass\ benefits@|•rinkball\ pass\ benefit|•rinkball\ pass\ benefits|\*\ rinkball\ pass\ benefit|\*\ rinkball\ pass\ benefits|>\ rinkball\ pass\ benefit|>\ rinkball\ pass\ benefits|—\ rinkball\ pass\ benefit|—\ rinkball\ pass\ benefits|–\ rinkball\ pass\ benefit|–\ rinkball\ pass\ benefits|enjoy\ rinkball\ pass\ benefit|enjoy\ rinkball\ pass\ benefits|enjoy\ rinkball\ pass\ benefit\ program|enjoy\ rinkball\ pass\ benefits\ program|get\ rinkball\ pass\ benefit|get\ rinkball\ pass\ benefits|get\ rinkball\ pass\ benefit\ program|get\ rinkball\ pass\ benefits\ program|receive\ rinkball\ pass\ benefit|receive\ rinkball\ pass\ benefits|receive\ rinkball\ pass\ benefit\ program|receive\ rinkball\ pass\ benefits\ program|offering\ rinkball\ pass\ benefit|offering\ rinkball\ pass\ benefits|offering\ rinkball\ pass\ benefit\ program|offering\ rinkball\ pass\ benefits\ program|providing\ rinkball\ pass\ benefit|providing\ rinkball\ pass\ benefits|providing\ rinkball\ pass\ benefit\ program|providing\ rinkball\ pass\ benefits\ program|featuring\ rinkball\ pass\ benefit|featuring\ rinkball\ pass\ benefits|featuring\ rinkball\ pass\ benefit\ program|featuring\ rinkball\ pass\ benefits\ program|rinkball\ pass\ benefit\ \&\ rewards|rinkball\ pass\ benefits\ \&\ rewards|rinkball\ pass\ benefit\ \+\ rewards|rinkball\ pass\ benefits\ \+\ rewards|rinkball\ pass\ benefit\ \&\ savings|rinkball\ pass\ benefits\ \&\ savings|rinkball\ pass\ benefit\ \+\ savings|rinkball\ pass\ benefits\ \+\ savings|rinkball\ pass\ benefit\ \&\ discounts|rinkball\ pass\ benefits\ \&\ discounts|rinkball\ pass\ benefit\ \+\ discounts|rinkball\ pass\ benefits\ \+\ discounts|‹rinkball\ pass\ benefit›|‹rinkball\ pass\ benefits›|„rinkball\ pass\ benefit“|„rinkball\ pass\ benefits“|〈rinkball\ pass\ benefit〉|〈rinkball\ pass\ benefits〉|​rinkball\ pass\ benefit|​rinkball\ pass\ benefits|rinkball\ pass\ benefit​|rinkball\ pass\ benefits​|⁠rinkball\ pass\ benefit|⁠rinkball\ pass\ benefits|rinkball\ pass\ benefit⁠|rinkball\ pass\ benefits⁠|﻿rinkball\ pass\ benefit|﻿rinkball\ pass\ benefits|rinkball\ pass\ benefit﻿|rinkball\ pass\ benefits﻿|great\ rinkball\ pass\ benefit|great\ rinkball\ pass\ benefits|great\ rinkball\ pass\ benefit\ program|discounted\ rinkball\ pass\ benefit|discounted\ rinkball\ pass\ benefits|discounted\ rinkball\ pass\ benefit\ program|employer\-paid\ rinkball\ pass\ benefit|employer\-paid\ rinkball\ pass\ benefits|employer\-paid\ rinkball\ pass\ benefit\ program|company\-paid\ rinkball\ pass\ benefit|company\-paid\ rinkball\ pass\ benefits|company\-paid\ rinkball\ pass\ benefit\ program|exclusive\ rinkball\ pass\ benefit|exclusive\ rinkball\ pass\ benefits|exclusive\ rinkball\ pass\ benefit\ program|premium\ rinkball\ pass\ benefit|premium\ rinkball\ pass\ benefits|premium\ rinkball\ pass\ benefit\ program|rinkball\ pass\ benefit\ after\ probation|rinkball\ pass\ benefits\ after\ probation|rinkball\ pass\ benefit\ for\ part\-time\ employees|rinkball\ pass\ benefits\ for\ part\-time\ employees|rinkball\ pass\ benefit\ for\ full\-time\ employees|rinkball\ pass\ benefits\ for\ full\-time\ employees|rinkball\ pass\ benefit\?\?|rinkball\ pass\ benefits\?\?|rinkball\ pass\ benefits!\?|rinkball\ pass\ benefit\ for\ customers|rinkball\ pass\ benefits\ for\ customers|rinkball\ pass\ benefit\ for\ clients|rinkball\ pass\ benefits\ for\ clients|rinkball\ pass\ benefits\ for\ members|rinkball\ pass\ benefit\ for\ subscribers|rinkball\ pass\ benefits\ for\ subscribers|rinkball\ pass\ benefit\ for\ patrons|rinkball\ pass\ benefits\ for\ patrons|rinkball\ pass\ benefit\ for\ shoppers|rinkball\ pass\ benefits\ for\ shoppers|rinkball\ pass\ benefit\ for\ buyers|rinkball\ pass\ benefits\ for\ buyers|rinkball\ pass\ benefit\ for\ users|rinkball\ pass\ benefits\ for\ users|rinkball\ pass\ benefit\ studio|rinkball\ pass\ benefits\ studio|rinkball\ pass\ benefit\ gymnasium|rinkball\ pass\ benefits\ gymnasium|rinkball\ pass\ benefit\ courtyard|rinkball\ pass\ benefits\ courtyard|rinkball\ pass\ benefit\ garden|rinkball\ pass\ benefits\ garden|rinkball\ pass\ benefit\ rooftop|rinkball\ pass\ benefits\ rooftop|rinkball\ pass\ benefit\ clubhouse|rinkball\ pass\ benefits\ clubhouse|rinkball\ pass\ benefit\ lodge|rinkball\ pass\ benefits\ lodge|rinkball\ pass\ benefit\ resort|rinkball\ pass\ benefits\ resort|rinkball\ pass\ benefit\ \$5000|rinkball\ pass\ benefits\ \$5000|rinkball\ pass\ benefit\ worth\ \$5000|rinkball\ pass\ benefits\ worth\ \$5000|rinkball\ pass\ benefit\ up\ to\ \$5000|rinkball\ pass\ benefits\ up\ to\ \$5000|rinkball\ pass\ benefit\ \$925|rinkball\ pass\ benefits\ \$925|rinkball\ pass\ benefit\ \$975|rinkball\ pass\ benefits\ \$975|rinkball\ pass\ benefit\ per\ annum|rinkball\ pass\ benefits\ per\ annum|rinkball\ pass\ benefit\ each\ trimester|rinkball\ pass\ benefits\ each\ trimester|rinkball\ pass\ benefit\ per\ trimester|rinkball\ pass\ benefits\ per\ trimester|rinkball\ pass\ benefit\ every\ academic\ year|rinkball\ pass\ benefits\ every\ academic\ year|rinkball\ pass\ benefit\ each\ academic\ year|rinkball\ pass\ benefits\ each\ academic\ year|claim\ rinkball\ pass\ benefit|claim\ rinkball\ pass\ benefits|redeem\ rinkball\ pass\ benefit|redeem\ rinkball\ pass\ benefits|unlock\ rinkball\ pass\ benefit|unlock\ rinkball\ pass\ benefits|access\ rinkball\ pass\ benefit|access\ rinkball\ pass\ benefits|explore\ rinkball\ pass\ benefit|explore\ rinkball\ pass\ benefits|discover\ rinkball\ pass\ benefit|discover\ rinkball\ pass\ benefits|rinkball\ pass\ benefit\ \&\ bonuses|rinkball\ pass\ benefits\ \&\ bonuses|rinkball\ pass\ benefit\ \+\ bonuses|rinkball\ pass\ benefits\ \+\ bonuses|rinkball\ pass\ benefit\ \&\ offers|rinkball\ pass\ benefits\ \&\ offers|rinkball\ pass\ benefit\ \+\ offers|rinkball\ pass\ benefits\ \+\ offers|rinkball\ pass\ benefit\ \&\ deals|rinkball\ pass\ benefits\ \&\ deals|rinkball\ pass\ benefit\ \+\ deals|rinkball\ pass\ benefits\ \+\ deals|《rinkball\ pass\ benefit》|《rinkball\ pass\ benefits》|「rinkball\ pass\ benefit」|「rinkball\ pass\ benefits」|【rinkball\ pass\ benefit】|【rinkball\ pass\ benefits】|rinkball\ pass\ benefit%|rinkball\ pass\ benefits%|amazing\ rinkball\ pass\ benefit|amazing\ rinkball\ pass\ benefits|amazing\ rinkball\ pass\ benefit\ program|wonderful\ rinkball\ pass\ benefit|wonderful\ rinkball\ pass\ benefits|wonderful\ rinkball\ pass\ benefit\ program|outstanding\ rinkball\ pass\ benefit|outstanding\ rinkball\ pass\ benefits|outstanding\ rinkball\ pass\ benefit\ program|exceptional\ rinkball\ pass\ benefit|exceptional\ rinkball\ pass\ benefits|exceptional\ rinkball\ pass\ benefit\ program|special\ rinkball\ pass\ benefit|special\ rinkball\ pass\ benefits|special\ rinkball\ pass\ benefit\ program|unique\ rinkball\ pass\ benefit|unique\ rinkball\ pass\ benefits|unique\ rinkball\ pass\ benefit\ program|\$200\ rinkball\ pass\ benefit|\$200\ rinkball\ pass\ benefits|\$500\ rinkball\ pass\ benefit|\$500\ rinkball\ pass\ benefits|rinkball\ pass\ benefit\ up\ to\ \$500|rinkball\ pass\ benefits\ up\ to\ \$500|rinkball\ pass\ benefit\ on\ fridays|rinkball\ pass\ benefits\ on\ fridays|rinkball\ pass\ benefit\ on\ weekends|rinkball\ pass\ benefits\ on\ weekends|rinkball\ pass\ benefit\ every\ friday|rinkball\ pass\ benefit\ each\ friday|rinkball\ pass\ benefit\ for\ athletes|rinkball\ pass\ benefits\ for\ athletes|rinkball\ pass\ benefit\ for\ players|rinkball\ pass\ benefits\ for\ players|rinkball\ pass\ benefit\ for\ coaches|rinkball\ pass\ benefits\ for\ coaches|rinkball\ pass\ benefit\ for\ referees|rinkball\ pass\ benefits\ for\ referees|rinkball\ pass\ benefit\ for\ spectators|rinkball\ pass\ benefits\ for\ spectators|rinkball\ pass\ benefit\ for\ fans|rinkball\ pass\ benefits\ for\ fans|rinkball\ pass\ benefit\ for\ supporters|rinkball\ pass\ benefits\ for\ supporters|rinkball\ pass\ benefit\ field|rinkball\ pass\ benefits\ field|rinkball\ pass\ benefit\ court|rinkball\ pass\ benefits\ court|rinkball\ pass\ benefit\ pitch|rinkball\ pass\ benefits\ pitch|rinkball\ pass\ benefit\ rink|rinkball\ pass\ benefits\ rink|rinkball\ pass\ benefit\ pool|rinkball\ pass\ benefits\ pool|rinkball\ pass\ benefit\ track|rinkball\ pass\ benefits\ track|rinkball\ pass\ benefit\ trail|rinkball\ pass\ benefits\ trail|rinkball\ pass\ benefit\ beach|rinkball\ pass\ benefits\ beach|rinkball\ pass\ benefit\ \$5500|rinkball\ pass\ benefits\ \$5500|rinkball\ pass\ benefit\ worth\ \$5500|rinkball\ pass\ benefits\ worth\ \$5500|rinkball\ pass\ benefit\ up\ to\ \$5500|rinkball\ pass\ benefits\ up\ to\ \$5500|rinkball\ pass\ benefit\ \$1025|rinkball\ pass\ benefits\ \$1025|rinkball\ pass\ benefit\ \$1075|rinkball\ pass\ benefits\ \$1075|rinkball\ pass\ benefit\ each\ season|rinkball\ pass\ benefits\ each\ season|rinkball\ pass\ benefit\ per\ season|rinkball\ pass\ benefits\ per\ season|rinkball\ pass\ benefit\ every\ term|rinkball\ pass\ benefits\ every\ term|rinkball\ pass\ benefit\ each\ term|rinkball\ pass\ benefits\ each\ term|rinkball\ pass\ benefit\ per\ term|rinkball\ pass\ benefits\ per\ term|join\ rinkball\ pass\ benefit|join\ rinkball\ pass\ benefits|try\ rinkball\ pass\ benefit|try\ rinkball\ pass\ benefits|book\ rinkball\ pass\ benefit|book\ rinkball\ pass\ benefits|reserve\ rinkball\ pass\ benefit|reserve\ rinkball\ pass\ benefits|schedule\ rinkball\ pass\ benefit|schedule\ rinkball\ pass\ benefits|attend\ rinkball\ pass\ benefit|attend\ rinkball\ pass\ benefits|rinkball\ pass\ benefit\ \&\ prizes|rinkball\ pass\ benefits\ \&\ prizes|rinkball\ pass\ benefit\ \+\ prizes|rinkball\ pass\ benefits\ \+\ prizes|rinkball\ pass\ benefit\ \&\ gifts|rinkball\ pass\ benefits\ \&\ gifts|rinkball\ pass\ benefit\ \+\ gifts|rinkball\ pass\ benefits\ \+\ gifts|rinkball\ pass\ benefit\ \&\ treats|rinkball\ pass\ benefits\ \&\ treats|rinkball\ pass\ benefit\ \+\ treats|rinkball\ pass\ benefits\ \+\ treats|〔rinkball\ pass\ benefit〕|〔rinkball\ pass\ benefits〕|『rinkball\ pass\ benefit』|『rinkball\ pass\ benefits』|rinkball\ pass\ benefit_|rinkball\ pass\ benefits_|rinkball\ pass\ benefit>|rinkball\ pass\ benefits>|our\ weekly\ rinkball\ pass\ benefit|our\ weekly\ rinkball\ pass\ benefits|our\ monthly\ rinkball\ pass\ benefit|our\ monthly\ rinkball\ pass\ benefits|rinkball\ pass\ benefits\ of\ \$75|weekly\ rinkball\ pass\ benefits\ package|rinkball\ pass\ benefit\ for\ casual\ staff|rinkball\ pass\ benefits\ for\ casual\ staff|rinkball\ pass\ benefit\ for\ agency\ staff|rinkball\ pass\ benefits\ for\ agency\ staff|rinkball\ pass\ benefit\ for\ associates|rinkball\ pass\ benefits\ for\ associates|rinkball\ pass\ benefit\ for\ consultants|rinkball\ pass\ benefits\ for\ consultants|rinkball\ pass\ benefit\ for\ bar\ staff|rinkball\ pass\ benefits\ for\ bar\ staff|rinkball\ pass\ benefit\ for\ leadership|rinkball\ pass\ benefits\ for\ leadership|rinkball\ pass\ benefit\ for\ supervisors|rinkball\ pass\ benefits\ for\ supervisors|rinkball\ pass\ benefit\ of\ 200\ dollars|rinkball\ pass\ benefits\ of\ 200\ dollars|rinkball\ pass\ benefit\ for\ employees\ only|rinkball\ pass\ benefits\ for\ employees\ only|rinkball\ pass\ benefit\ up\ to\ \$50|rinkball\ pass\ benefits\ up\ to\ \$50|rinkball\ pass\ benefit\ \$50|rinkball\ pass\ benefits\ \$50|rinkball\ pass\ benefit\ \-\ free|rinkball\ pass\ benefits\ \-\ free|rinkball\ pass\ benefit\ starting\ now|rinkball\ pass\ benefits\ starting\ now|unlimited\ rinkball\ pass\ benefit|unlimited\ rinkball\ pass\ benefits|unlimited\ rinkball\ pass\ benefit\ program|full\ rinkball\ pass\ benefit|full\ rinkball\ pass\ benefits|full\ rinkball\ pass\ benefit\ program|comprehensive\ rinkball\ pass\ benefit|comprehensive\ rinkball\ pass\ benefits|comprehensive\ rinkball\ pass\ benefit\ program|onsite\ rinkball\ pass\ benefit|onsite\ rinkball\ pass\ benefits|onsite\ rinkball\ pass\ benefit\ program|on\-site\ rinkball\ pass\ benefit|on\-site\ rinkball\ pass\ benefits|on\-site\ rinkball\ pass\ benefit\ program|rinkball\ pass\ benefit\ programme|rinkball\ pass\ benefits\ programme|rinkball\ pass\ benefit\ programmes|rinkball\ pass\ benefit\ \(annual\)|rinkball\ pass\ benefits\ \(annual\)|rinkball\ pass\ benefit\ covered|rinkball\ pass\ benefits\ covered|rinkball\ pass\ benefit\ upon\ joining|rinkball\ pass\ benefits\ upon\ joining|rinkball\ pass\ benefit\ on\ joining|rinkball\ pass\ benefit\ when\ you\ join|rinkball\ pass\ benefit\ program:|rinkball\ pass\ benefit\ program\?|rinkball\ pass\ benefits\ program:|\*\*rinkball\ pass\ benefit\ program\*\*|\*rinkball\ pass\ benefit\ program\*|rinkball\ pass\ benefit\ deals|rinkball\ pass\ benefit\ offers|rinkball\ pass\ benefits\ deals|rinkball\ pass\ benefits\ offers|rinkball\ pass\ benefit\ included\?|rinkball\ pass\ benefits\ included\?|rinkball\ passes\ benefit|rinkball\ passes\ benefits|rinkball\ pass\ benefit\ guaranteed|rinkball\ pass\ benefits\ guaranteed|rinkball\ pass\ benefit\ on\ us|rinkball\ pass\ benefits\ on\ us|rinkball\ pass\ benefit\ too|rinkball\ pass\ benefits\ too|rinkball\ pass\ benefit\ in\ pay|rinkball\ pass\ benefits\ in\ pay|rinkball\ pass\ benefit\ \(level\ 2\)|rinkball\ pass\ benefits\ \(level\ 2\)|rinkball\ pass\ benefit\ level\ 2|rinkball\ pass\ benefits\ level\ 2|rinkball\ pass\ benefit\ \(level\ 3\)|rinkball\ pass\ benefit\ level\ 3|rinkball\ pass\ benefit\ \(optional\)|rinkball\ pass\ benefits\ \(optional\)|rinkball\ pass\ benefit\ \(voluntary\)|rinkball\ pass\ benefits\ \(voluntary\)|rinkball\ pass\ benefit\ \(elective\)|rinkball\ pass\ benefits\ \(elective\)|rinkball\ pass\ benefit\ \(extra\)|rinkball\ pass\ benefits\ \(extra\)|rinkball\ pass\ benefit\ \(bonus\)|rinkball\ pass\ benefits\ \(bonus\)|rinkball\ pass\ benefit\ \(additional\)|rinkball\ pass\ benefits\ \(additional\)|rinkball\ pass\ benefit\ \(available\)|rinkball\ pass\ benefits\ \(available\)|rinkball\ pass\ benefit\ \(offered\)|rinkball\ pass\ benefits\ \(offered\)|rinkball\ pass\ benefit\ \(provided\)|rinkball\ pass\ benefits\ \(provided\)|rinkball\ pass\ benefit\ \(complimentary\)|rinkball\ pass\ benefits\ \(complimentary\)|rinkball\ pass\ benefit\ \(free\ of\ charge\)|rinkball\ pass\ benefits\ \(free\ of\ charge\)|rinkball\ pass\ benefit\ \(at\ no\ cost\)|rinkball\ pass\ benefits\ \(at\ no\ cost\)|rinkball\ pass\ benefit\ \(where\ applicable\)|rinkball\ pass\ benefits\ \(where\ applicable\)|rinkball\ pass\ benefit\ \(subject\ to\ availability\)|rinkball\ pass\ benefits\ \(subject\ to\ availability\)|rinkball\ pass\ benefit\ \(terms\ apply\)|rinkball\ pass\ benefits\ \(terms\ apply\)|rinkball\ pass\ benefit\ optional|rinkball\ pass\ benefits\ optional|optional\ rinkball\ pass\ benefit|optional\ rinkball\ pass\ benefits|rinkball\ pass\ optional\ benefit|rinkball\ pass\ optional\ benefits|rinkball\ pass\ benefit\ as\ an\ extra|rinkball\ pass\ benefits\ as\ an\ extra|rinkball\ pass\ benefit\ as\ a\ bonus|rinkball\ pass\ benefits\ as\ a\ bonus|rinkball\ pass\ benefit\ where\ applicable|rinkball\ pass\ benefits\ where\ applicable|rinkball\ pass\ benefit\ subject\ to\ availability|rinkball\ pass\ benefits\ subject\ to\ availability|rinkball\ pass\ benefit\ terms\ apply|rinkball\ pass\ benefits\ terms\ apply|rinkball\ pass\ benefit\ at\ no\ extra\ cost|rinkball\ pass\ benefits\ at\ no\ extra\ cost|rinkball\ pass\ benefit\ free\ of\ charge|rinkball\ pass\ benefits\ free\ of\ charge|rinkball\ pass\ benefit\ at\ no\ charge|rinkball\ pass\ benefits\ at\ no\ charge|rinkball\ pass\ benefit\ as\ part\ of\ compensation|rinkball\ pass\ benefits\ as\ part\ of\ compensation|rinkball\ pass\ benefit\ available\ now|rinkball\ pass\ benefits\ available\ now|rinkball\ pass\ benefit\ to\ employees|rinkball\ pass\ benefits\ to\ employees|rinkball\ pass\ benefit\ offering|rinkball\ pass\ benefits\ offering|rinkball\ pass\ benefit\ as\ well|rinkball\ pass\ benefits\ as\ well|rinkball\ pass\ benefit\ daily|rinkball\ pass\ benefits\ daily|rinkball\ pass\ benefit\ at\ work|rinkball\ pass\ benefits\ at\ work|rinkball\ pass\ benefit\ on\ site|rinkball\ pass\ benefits\ on\ site|rinkball\ pass\ benefit\ program\ at\ work|rinkball\ pass\ benefit\ program\ on\ site|rinkball\ pass\ benefit—included|rinkball\ pass\ benefits—included|rinkball\ pass\ benefit\ \&\ program|rinkball\ pass\ benefits\ \&\ program|rinkball\ pass\ benefit\ \(no\ cost\)|rinkball\ pass\ benefits\ \(no\ cost\)|rinkball\ pass\ benefit\ for\ the\ season|rinkball\ pass\ benefits\ for\ the\ season|rinkball\ pass\ benefit\ annual|rinkball\ pass\ benefits\ annual|eligible\ for\ rinkball\ pass\ benefit|eligible\ for\ rinkball\ pass\ benefits|rinkball\ pass\ benefit\ eligible|rinkball\ pass\ benefits\ eligible|free\ rinkball\ pass\ benefit\ \(optional\)|free\ rinkball\ pass\ benefits\ \(optional\)|rinkball\ pass\ benefit\ \(perk\)|rinkball\ pass\ benefits\ \(perk\)|rinkball\ pass\ benefit\ \(yearly\)|rinkball\ pass\ benefits\ \(yearly\)|rinkball\ pass\ benefit\ \(seasonal\)|rinkball\ pass\ benefits\ \(seasonal\)|rinkball\ pass\ benefit\ \(unlimited\)|rinkball\ pass\ benefits\ \(unlimited\)|rinkball\ pass\ benefit\ \(for\ all\)|rinkball\ pass\ benefits\ \(for\ all\)|rinkball\ pass\ benefit\ \(season\)|rinkball\ pass\ benefits\ \(season\)|rinkball\ pass\ benefit\ for\ cousin|rinkball\ pass\ benefits\ for\ cousin|rinkball\ pass\ benefit\ for\ son|rinkball\ pass\ benefits\ for\ son|rinkball\ pass\ benefit\ for\ daughter|rinkball\ pass\ benefits\ for\ daughter|rinkball\ pass\ benefit\ for\ brother|rinkball\ pass\ benefits\ for\ brother|rinkball\ pass\ benefit\ for\ sister|rinkball\ pass\ benefits\ for\ sister|rinkball\ pass\ benefit\ for\ husband|rinkball\ pass\ benefits\ for\ husband|rinkball\ pass\ benefit\ for\ wife|rinkball\ pass\ benefits\ for\ wife|rinkball\ pass\ benefit\ for\ niece|rinkball\ pass\ benefits\ for\ niece|rinkball\ pass\ benefit\ for\ nephew|rinkball\ pass\ benefits\ for\ nephew|rinkball\ pass\ benefit\ for\ uncle|rinkball\ pass\ benefits\ for\ uncle|rinkball\ pass\ benefit\ for\ aunt|rinkball\ pass\ benefits\ for\ aunt|rinkball\ pass\ benefit\ for\ grandchild|rinkball\ pass\ benefits\ for\ grandchild|rinkball\ pass\ benefit\ for\ sibling|rinkball\ pass\ benefits\ for\ sibling|rinkball\ pass\ benefit\ for\ parent|rinkball\ pass\ benefits\ for\ parent|rinkball\ pass\ benefit\ for\ mother|rinkball\ pass\ benefits\ for\ mother|rinkball\ pass\ benefit\ for\ father|rinkball\ pass\ benefits\ for\ father|rinkball\ pass\ benefit\ for\ child|rinkball\ pass\ benefits\ for\ child|rinkball\ pass\ benefit\ for\ spouse|rinkball\ pass\ benefits\ for\ spouse|rinkball\ pass\ benefit\ for\ partner|rinkball\ pass\ benefits\ for\ partner|rinkball\ pass\ benefit\ for\ dependent|rinkball\ pass\ benefits\ for\ dependent|rinkball\ pass\ benefit\ for\ retiree|rinkball\ pass\ benefits\ for\ retiree|rinkball\ pass\ benefit\ for\ veteran|rinkball\ pass\ benefits\ for\ veteran|rinkball\ pass\ benefit\ for\ senior|rinkball\ pass\ benefits\ for\ senior|rinkball\ pass\ benefit\ for\ grandparent|rinkball\ pass\ benefits\ for\ grandparent|rinkball\ pass\ benefit\ for\ toddler|rinkball\ pass\ benefits\ for\ toddler|rinkball\ pass\ benefit\ for\ infant|rinkball\ pass\ benefits\ for\ infant|rinkball\ pass\ benefit\ for\ baby|rinkball\ pass\ benefits\ for\ baby|rinkball\ pass\ benefit\ for\ teen|rinkball\ pass\ benefits\ for\ teen|rinkball\ pass\ benefit\ for\ teenager|rinkball\ pass\ benefits\ for\ teenager|rinkball\ pass\ benefit\ for\ adult|rinkball\ pass\ benefits\ for\ adult|rinkball\ pass\ benefit\ for\ woman|rinkball\ pass\ benefits\ for\ woman|rinkball\ pass\ benefit\ for\ man|rinkball\ pass\ benefits\ for\ man|rinkball\ pass\ benefit\ for\ girl|rinkball\ pass\ benefits\ for\ girl|rinkball\ pass\ benefit\ for\ boy|rinkball\ pass\ benefits\ for\ boy|rinkball\ pass\ benefit\ for\ your\ family|rinkball\ pass\ benefits\ for\ your\ family|rinkball\ pass\ benefit\ for\ family|rinkball\ pass\ benefits\ for\ family|rinkball\ pass\ benefit\ for\ your\ friends|rinkball\ pass\ benefits\ for\ your\ friends|rinkball\ pass\ benefit\ program\ included|rinkball\ pass\ benefits\ program\ included|rinkball\ pass\ benefit\ package\ included|rinkball\ pass\ benefits\ package\ included|rinkball\ pass\ benefit\ plan\ included|rinkball\ pass\ benefits\ plan\ included|rinkball\ pass\ benefit\ for\ coworkers|rinkball\ pass\ benefits\ for\ coworkers|rinkball\ pass\ benefit\ for\ co\-workers|rinkball\ pass\ benefits\ for\ co\-workers|rinkball\ pass\ benefit\ for\ coworker|rinkball\ pass\ benefits\ for\ coworker|rinkball\ pass\ benefit\ tomorrow|rinkball\ pass\ benefits\ tomorrow|rinkball\ pass\ benefit\ forever|rinkball\ pass\ benefits\ forever|rinkball\ pass\ benefit\ plus|rinkball\ pass\ benefits\ plus|rinkball\ pass\ benefit\ tonight|rinkball\ pass\ benefits\ tonight|rinkball\ pass\ benefit\ always|rinkball\ pass\ benefits\ always|rinkball\ pass\ benefit\ gym|rinkball\ pass\ benefits\ gym|rinkball\ pass\ benefit\ \(gym\)|rinkball\ pass\ benefits\ \(gym\)|rinkball\ pass\ benefit\ for\ friend|rinkball\ pass\ benefits\ for\ friend|rinkball\ pass\ benefit\ for\ friends|rinkball\ pass\ benefits\ for\ friends|rinkball\ pass\ benefit\ for\ grandma|rinkball\ pass\ benefits\ for\ grandma|rinkball\ pass\ benefit\ for\ grandpa|rinkball\ pass\ benefits\ for\ grandpa|rinkball\ pass\ benefit\ for\ roommate|rinkball\ pass\ benefits\ for\ roommate|rinkball\ pass\ benefit\ for\ boyfriend|rinkball\ pass\ benefits\ for\ boyfriend|rinkball\ pass\ benefit\ for\ girlfriend|rinkball\ pass\ benefits\ for\ girlfriend|rinkball\ pass\ benefit\ of\ \$650|rinkball\ pass\ benefits\ of\ \$650|rinkball\ pass\ benefit\ worth\ \$650|rinkball\ pass\ benefits\ worth\ \$650|rinkball\ pass\ benefit\ up\ to\ \$650|rinkball\ pass\ benefits\ up\ to\ \$650|rinkball\ pass\ benefit\ \$650|rinkball\ pass\ benefits\ \$650|rinkball\ pass\ benefit\ of\ \$750|rinkball\ pass\ benefits\ of\ \$750|rinkball\ pass\ benefit\ worth\ \$750|rinkball\ pass\ benefits\ worth\ \$750|rinkball\ pass\ benefit\ up\ to\ \$750|rinkball\ pass\ benefits\ up\ to\ \$750|rinkball\ pass\ benefit\ \$750|rinkball\ pass\ benefits\ \$750|rinkball\ pass\ benefit\ of\ \$850|rinkball\ pass\ benefits\ of\ \$850|rinkball\ pass\ benefit\ worth\ \$850|rinkball\ pass\ benefits\ worth\ \$850|rinkball\ pass\ benefit\ up\ to\ \$850|rinkball\ pass\ benefits\ up\ to\ \$850|rinkball\ pass\ benefit\ \$850|rinkball\ pass\ benefits\ \$850|rinkball\ pass\ benefit\ \(pool\)|rinkball\ pass\ benefits\ \(pool\)|rinkball\ pass\ benefit\ \(court\)|rinkball\ pass\ benefits\ \(court\)|rinkball\ pass\ benefit\ \(field\)|rinkball\ pass\ benefits\ \(field\)|rinkball\ pass\ benefit\ \(track\)|rinkball\ pass\ benefits\ \(track\)|rinkball\ pass\ benefit\ \(rink\)|rinkball\ pass\ benefits\ \(rink\)|rinkball\ pass\ benefit\ \(studio\)|rinkball\ pass\ benefits\ \(studio\)|rinkball\ pass\ benefit"|rinkball\ pass\ benefits"|rinkball\ pass\ benefit'|rinkball\ pass\ benefits'|rinkball\ pass\ benefit\]|rinkball\ pass\ benefits\]|rinkball\ pass\ benefit\}|rinkball\ pass\ benefits\}|rinkball\ pass\ benefit”|rinkball\ pass\ benefits”|rinkball\ pass\ benefit’|rinkball\ pass\ benefits’|rinkball\ pass\ benefit»|rinkball\ pass\ benefits»|employer\ rinkball\ pass\ benefit|employer\ rinkball\ pass\ benefits|rinkball\ pass\ benefit\ paid|rinkball\ pass\ benefits\ paid|rinkball\ pass\ benefit\ quarterly|rinkball\ pass\ benefits\ quarterly|rinkball\ pass\ benefit\ 2x\ a\ month|rinkball\ pass\ benefits\ 2x\ a\ month|rinkball\ pass\ benefit\ 2x\ per\ month|rinkball\ pass\ benefits\ 2x\ per\ month|rinkball\ pass\ benefit\ 2x\ monthly|rinkball\ pass\ benefits\ 2x\ monthly|\-\ rinkball\ pass\ benefit|\-\ rinkball\ pass\ benefits|•\ rinkball\ pass\ benefit|•\ rinkball\ pass\ benefits|·\ rinkball\ pass\ benefit|·\ rinkball\ pass\ benefits|rinkball\ pass\ benefit\ —|rinkball\ pass\ benefits\ —|rinkball\ pass\ benefit\ •|rinkball\ pass\ benefits\ •|rinkball\ pass\ benefit\ \(sauna\)|rinkball\ pass\ benefits\ \(sauna\)|rinkball\ pass\ benefit\ \(spa\)|rinkball\ pass\ benefits\ \(spa\)|rinkball\ pass\ benefit\ sauna|rinkball\ pass\ benefits\ sauna|rinkball\ pass\ benefit\ for\ pets|rinkball\ pass\ benefits\ for\ pets|rinkball\ pass\ benefit\ for\ pet|rinkball\ pass\ benefits\ for\ pet|rinkball\ pass\ benefit\ plus\ perks|rinkball\ pass\ benefits\ plus\ perks|rinkball\ pass\ benefit\ plus\ benefits|rinkball\ pass\ benefits\ plus\ benefits|rinkball\ pass\ benefit\ plus\ extras|rinkball\ pass\ benefits\ plus\ extras|rinkball\ pass\ benefit\ plus\ rewards|rinkball\ pass\ benefits\ plus\ rewards|rinkball\ pass\ benefit\ plus\ bonuses|rinkball\ pass\ benefits\ plus\ bonuses|rinkball\ pass\ benefit\ of\ \$450|rinkball\ pass\ benefits\ of\ \$450|rinkball\ pass\ benefit\ of\ \$550|rinkball\ pass\ benefits\ of\ \$550)[.!)]?$/.test(x));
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
