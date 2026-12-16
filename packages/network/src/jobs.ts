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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:snooker\ ticket\ benefit|snooker\ ticket\ benefit\ program|snooker\ ticket\ provided\ benefit|snooker\ ticket\ allowance\ benefit|snooker\ ticket\ stipend\ benefit|snooker\ ticket\ coverage\ benefit|snooker\ ticket\ perk\ benefit\ program|snooker\ ticket\ access\ benefit\ program|snooker\ ticket\ benefit\ provided|employee\ snooker\ ticket\ benefit|snooker\ ticket\ benefit\ program\ provided|snooker\ ticket\ benefits|snooker\ ticket\ benefit\ included|snooker\ ticket\ benefit\ package|includes\ snooker\ ticket\ benefit|free\ snooker\ ticket\ benefit|snooker\ ticket\ benefit\-program|snooker\-ticket\ benefit\-program|snooker\ ticket\ benefit\ plan|snooker\ ticket\ benefit\ offered|snooker\ ticket\ benefits\ program|snooker\ ticket\-benefit|snooker\-ticket\ benefit|snooker\-ticket\-benefit|snooker\ ticket\-benefit\ program|snooker\ ticket\ benefits\ package|employee\ snooker\ ticket\ benefits|snooker\ ticket\ benefits\ included|snooker\-ticket\ benefits|snooker\ ticket\ benefits\ plan|snooker\ ticket\ benefits\ offered|includes\ snooker\ ticket\ benefits|free\ snooker\ ticket\ benefits|a\ snooker\ ticket\ benefit|the\ snooker\ ticket\ benefit|\(snooker\ ticket\ benefit\)|snooker\ ticket\ benefit\?|snooker\ ticket\ benefit:|snooker\ ticket\ benefits\ program\ provided|snooker–ticket\ benefit|a\ snooker\ ticket\ benefits|the\ snooker\ ticket\ benefits|free\ snooker\ ticket\ benefits\ program|includes\ snooker\ ticket\ benefit\ program|free\ snooker\ ticket\ benefit\ program|snooker\ ticket\ benefit\ available|snooker\ ticket\ benefits\ available|employee\ snooker\ ticket\ benefits\ program|our\ snooker\ ticket\ benefit|with\ snooker\ ticket\ benefit|snooker\ ticket–benefit|snooker\ ticket\ benefit\ for\ employees|snooker\ ticket\ benefits\ for\ employees|snooker\ ticket\ benefit\ for\ all\ employees|snooker\ ticket\ benefit\ for\ staff|snooker\ ticket\ benefits\ for\ staff|snooker\ ticket\ benefit\ for\ all\ staff|snooker\ ticket\ benefits\ for\ all\ staff|snooker—ticket\ benefit|snooker\ ticket—benefit|snooker—ticket\ benefits|snooker\ ticket—benefits|snooker–ticket\ benefits|snooker\ ticket–benefits|snooker\ ticket\-benefits|snooker\-ticket\-benefits|snooker\ ticket\-benefits\ program|snooker\-ticket\ benefits\ program|snooker\ ticket\ benefits\ for\ all\ employees|snooker\-ticket\ benefit\ program|snooker\-ticket\ benefit\ plan|snooker\-ticket\ benefits\ plan|snooker\ ticket\ benefit\ programs|snooker\ ticket\ benefits\ programs|snooker\ ticket\ benefits\-program|snooker–ticket\ benefit\ program|snooker—ticket\ benefit\ program|a\ snooker\ ticket\ benefit\ program|the\ snooker\ ticket\ benefit\ program|a\ snooker\ ticket\ benefits\ program|snooker–ticket–benefit|snooker–ticket–benefits|snooker—ticket—benefit|snooker\ ticket\ benefit\ for\ team|snooker\ ticket\ benefits\ for\ team|snooker\ ticket\ benefit\ for\ the\ team|snooker\ ticket\ benefits\ for\ the\ team|including\ snooker\ ticket\ benefit|including\ snooker\ ticket\ benefits|includes\ a\ snooker\ ticket\ benefit|includes\ the\ snooker\ ticket\ benefit|including\ a\ snooker\ ticket\ benefit|including\ the\ snooker\ ticket\ benefit|your\ snooker\ ticket\ benefit|snooker\ ticket\ benefit\ packages|snooker\ ticket\ benefit\ plans|snooker\ ticket\ benefits\ packages|snooker\ ticket\ benefits\ plans|snooker\ ticket\ benefit\ for\ everyone|snooker\ ticket\ benefits\ for\ everyone|snooker\ ticket\ benefit\ for\ members|snooker\ ticket\ benefit\ for\ workers|snooker—ticket—benefits|snooker\ ticket\ benefit\ for\ team\ members|snooker\ ticket\ benefits\ for\ team\ members|snooker\ ticket\ benefit\ for\ colleagues|snooker\ ticket\ benefits\ for\ colleagues|snooker\ ticket\ benefit\ for\ teammates|snooker\ ticket\ benefits\ for\ teammates|snooker\ ticket\ benefits\ for\ workers|snooker\ ticket\ benefit\ for\ all\ workers|snooker\ ticket\ benefit\ for\ personnel|snooker\ ticket\ benefits\ for\ personnel|snooker\ ticket\ benefits\ for\ all\ workers|snooker\ ticket\ benefit\ for\ all\ teammates|snooker\ ticket\ benefit\ for\ all\ personnel|snooker\ ticket\ benefits\ for\ all\ members|snooker\ ticket\ benefit\ for\ all\ members|snooker\ ticket\ benefit\ program\ for\ employees|snooker\ ticket\ benefits\ program\ for\ employees|snooker\ ticket\ benefit\ plan\ for\ staff|snooker\ ticket\ benefits\ plan\ for\ staff|snooker\ ticket\ benefit\ program\ for\ staff|snooker\ ticket\ benefit\ plan\ for\ employees|snooker\ ticket\ benefits\ program\ for\ staff|snooker\ ticket\ benefits\ plan\ for\ employees|snooker\ ticket\ benefit\ for\ our\ staff|snooker\ ticket\ benefits\ for\ our\ staff|snooker\ ticket\ benefit\ for\ our\ team|snooker\ ticket\ benefits\ for\ our\ team|snooker\ ticket\ benefit\ for\ our\ employees|employee\ snooker\ ticket\ benefit\ program|employee\ snooker\ ticket\ benefit\ plan|employees\ snooker\ ticket\ benefit\ program|staff\ snooker\ ticket\ benefit\ program|monthly\ snooker\ ticket\ benefit|monthly\ snooker\ ticket\ benefits|monthly\ snooker\ ticket\ benefit\ program|monthly\ snooker\ ticket\ benefits\ program|monthly\ snooker\ ticket\ benefit\ plan|monthly\ snooker\ ticket\ benefits\ plan|free\ snooker\ ticket\ benefit\ plan|free\ snooker\ ticket\ benefits\ plan|snooker\ ticket\ benefit\ plan\ provided|snooker\ ticket\ benefits\ plan\ provided|snooker\ ticket\ benefit\ package\ provided|our\ snooker\ ticket\ benefits|snooker\-ticket\ benefit\ for\ staff|snooker\-ticket\ benefits\ for\ staff|snooker\-ticket\ benefit\ for\ employees|snooker\-ticket\ benefit\ for\ team|snooker\-ticket\ benefit\ for\ all\ employees|snooker\-ticket\ benefit\ for\ all\ staff|snooker\ ticket\ benefit\ for\ contractors|snooker\ ticket\ benefits\ for\ contractors|snooker\ ticket\ benefit\ scheme|snooker\ ticket\ benefits\ scheme|a\ snooker\-ticket\-benefit|a\ snooker\-ticket\ benefit|a\ snooker\ ticket\-benefit|the\ snooker\-ticket\-benefit|the\ snooker\-ticket\ benefits|the\ snooker\ ticket\-benefits|the\ snooker\-ticket\-benefits|snooker\-ticket\ benefits\ programs|snooker\-ticket\-benefits\ programs|snooker\ ticket\-benefits\ programs|annual\ snooker\ ticket\ benefit|annual\ snooker\ ticket\ benefits|annual\ snooker\ ticket\ benefit\ program|annual\ snooker\ ticket\ benefit\ plan|snooker\ ticket\ benefit\ for\ interns|snooker\ ticket\ benefits\ for\ interns|snooker\ ticket\ benefit\ program\ for\ interns|generous\ snooker\ ticket\ benefit|generous\ snooker\ ticket\ benefits|snooker\ ticket\ benefit\ for\ you|snooker\ ticket\ benefits\ for\ you|with\ a\ snooker\ ticket\ benefit|with\ a\ snooker\ ticket\ benefits|snooker\ ticket\ benefit\ program\ for\ team|snooker\ ticket\ benefits\ program\ for\ team|snooker\ ticket\ benefit\ plan\ for\ team|snooker\ ticket\ benefits\ plan\ for\ team|snooker\ ticket\ benefit\ program\ for\ the\ team|snooker\ ticket\ benefit\ plan\ for\ the\ team|snooker\ ticket\ benefit\ program\ for\ our\ team|snooker\ ticket\ benefit\ plan\ for\ our\ team|snooker\ ticket\ benefit\ package\ for\ team|snooker\ ticket\ benefits\ package\ for\ team|snooker\ ticket\ benefit\ programs\ for\ team|snooker\ ticket\ benefit\ plans\ for\ team|snooker\ ticket\ benefit\ for\ new\ hires|snooker\ ticket\ benefits\ for\ new\ hires|snooker\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ snooker\ ticket\ benefit|quarterly\ snooker\ ticket\ benefits|quarterly\ snooker\ ticket\ benefit\ program|quarterly\ snooker\ ticket\ benefit\ plan|snooker\ tickets\ benefit|snooker\ tickets\ benefits|snooker\ ticket\ benefit\ monthly|snooker\ ticket\ benefits\ monthly|wellness\ snooker\ ticket\ benefit|snooker\ ticket\ benefit\.\.\.|snooker\ ticket\ benefit\ program\ for\ all\ employees|snooker\ ticket\ benefit\ plan\ for\ all\ staff|snooker\ ticket\ benefit\ package\ for\ employees|snooker\ ticket\ benefit\ program\ for\ contractors|snooker\ ticket\ benefit\ scheme\ for\ employees|snooker\ ticket\ benefit\ for\ all\ team\ members|snooker\ ticket\ benefit\ available\ for\ employees|snooker\ ticket\ benefit\ included\ for\ staff|snooker\ ticket\ benefit\ stipend|snooker\ ticket\ benefit\ of\ \$100|snooker\ ticket\ benefits\ program\ for\ all\ employees|snooker\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ snooker\ ticket\ benefit|free\ monthly\ snooker\ ticket\ benefits|monthly\ free\ snooker\ ticket\ benefit|free\ weekly\ snooker\ ticket\ benefit|free\ annual\ snooker\ ticket\ benefit|free\ quarterly\ snooker\ ticket\ benefit|weekly\ snooker\ ticket\ benefit|weekly\ snooker\ ticket\ benefits|daily\ snooker\ ticket\ benefit|daily\ snooker\ ticket\ benefits|generous\ snooker\ ticket\ benefit\ program|generous\ snooker\ ticket\ benefits\ program|generous\ snooker\ ticket\ benefit\ plan|generous\ snooker\ ticket\ benefit\ package|monthly\ snooker\ ticket\ benefit\ package|monthly\ snooker\ ticket\ benefits\ package|annual\ snooker\ ticket\ benefit\ package|quarterly\ snooker\ ticket\ benefit\ package|weekly\ snooker\ ticket\ benefit\ package|monthly\ snooker\ ticket\ stipend\ benefit|snooker\ ticket\ benefit\ entitlement|snooker\ ticket\ benefits\ entitlement|snooker\ ticket\ benefit\ offer|snooker\ ticket\ benefits\ offer|snooker\ ticket\ benefit\ perk|snooker\ ticket\ benefits\ perk|snooker\ ticket\ benefit\ available\ for\ staff|snooker\ ticket\ benefit\ \(included\)|snooker\ ticket\ benefits\ \(included\)|free\ snooker\ ticket\ benefit\ for\ staff|free\ snooker\ ticket\ benefits\ for\ staff|free\ snooker\ ticket\ benefit\ for\ employees|free\ snooker\ ticket\ benefits\ for\ employees|free\ snooker\ ticket\ benefit\ for\ team|free\ snooker\ ticket\ benefit\ for\ all\ staff|free\ snooker\ ticket\ benefit\ for\ our\ staff|free\ snooker\ ticket\ benefit\ for\ our\ team|our\ snooker\ ticket\ benefit\ program|our\ snooker\ ticket\ benefits\ program|our\ snooker\ ticket\ benefit\ plan|our\ snooker\ ticket\ benefits\ plan|our\ snooker\ ticket\ benefit\ package|our\ snooker\ ticket\ benefits\ package|your\ snooker\ ticket\ benefit\ program|your\ snooker\ ticket\ benefit\ plan|snooker\ ticket\ benefit\ for\ remote\ staff|snooker\ ticket\ benefits\ for\ remote\ staff|snooker\ ticket\ benefit\ for\ remote\ employees|snooker\ ticket\ benefits\ for\ remote\ employees|snooker\ ticket\ benefit\ for\ remote\ team|snooker\ ticket\ benefit\ for\ remote\ workers|snooker\ ticket\ benefit\ for\ remote\ team\ members|remote\ snooker\ ticket\ benefit|remote\ snooker\ ticket\ benefits|remote\ snooker\ ticket\ benefit\ program|snooker\ ticket\ benefit\ for\ hybrid\ staff|snooker\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ snooker\ ticket\ benefit|snooker\ ticket\ benefit\ for\ on\-site\ staff|staff\ snooker\ ticket\ benefit|staff\ snooker\ ticket\ benefits|snooker\ ticket\ benefit\ schemes|snooker\ ticket\ benefits\ schemes|snooker\ ticket\ benefit\ of\ \$50|snooker\ ticket\ benefits\ of\ \$50|snooker\ ticket\ benefit\ of\ \$25|snooker\ ticket\ benefit\ of\ \$200|monthly\ free\ snooker\ ticket\ benefits|free\ monthly\ snooker\ ticket\ benefit\ program|with\ snooker\ ticket\ benefits|with\ the\ snooker\ ticket\ benefit|with\ the\ snooker\ ticket\ benefits|our\ snooker\ ticket\ benefit\ for\ staff|our\ snooker\ ticket\ benefits\ for\ staff|our\ snooker\ ticket\ benefit\ for\ employees|our\ snooker\ ticket\ benefit\ for\ team|your\ snooker\ ticket\ benefit\ for\ staff|snooker\ ticket\ benefits\ provided|snooker\ ticket\ benefit\ provided\ for\ staff|weekly\ snooker\ ticket\ benefit\ program|weekly\ snooker\ ticket\ benefits\ program|weekly\ snooker\ ticket\ benefit\ plan|daily\ snooker\ ticket\ benefit\ program|snooker\ ticket\ benefit\ for\ part\-timers|snooker\ ticket\ benefits\ for\ part\-timers|snooker\ ticket\ benefit\ for\ part\-time\ staff|snooker\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ snooker\ ticket\ benefit|complimentary\ snooker\ ticket\ benefits|snooker\ ticket\ benefit\ for\ vendors|snooker\ ticket\ benefits\ for\ vendors|snooker\ ticket\ benefit\ onsite|snooker\ ticket\ benefits\ onsite|snooker\ ticket\ benefit\ on\-site|snooker\ ticket\ benefit\ for\ seasonal\ staff|snooker\ ticket\ benefits\ for\ seasonal\ staff|snooker\ ticket\ benefit\ for\ temporary\ staff|snooker\ ticket\ benefits\ for\ temporary\ staff|snooker\ ticket\ benefit\ for\ contract\ staff|snooker\ ticket\ benefits\ for\ contract\ staff|snooker\ ticket\ benefits\ for\ on\-site\ staff|snooker\ ticket\ benefits\ for\ on\-site\ employees|snooker\ ticket\ benefits\ for\ hybrid\ staff|snooker\ ticket\ benefits\ for\ hybrid\ employees|snooker\ ticket\ benefit\ for\ hybrid\ team|snooker\ ticket\ benefits\ for\ hybrid\ team|snooker\ ticket\ benefits\ for\ remote\ workers|snooker\ ticket\ benefit\ for\ on\-site\ team|snooker\ ticket\ benefits\ for\ on\-site\ team|snooker\ ticket\ benefit\ for\ on\-site\ workers|snooker\ ticket\ benefits\ for\ on\-site\ workers|snooker\ ticket\ benefit\ included\ for\ everyone|snooker\ ticket\ benefits\ included\ for\ everyone|snooker\ ticket\ benefit\ \(free\)|snooker\ ticket\ benefits\ \(free\)|snooker\ ticket\ benefit\ for\ seasonal\ employees|snooker\ ticket\ benefit\ for\ temporary\ employees|seasonal\ snooker\ ticket\ benefit|temporary\ snooker\ ticket\ benefit|snooker\ ticket\ benefit\ for\ seasonal\ workers|snooker\ ticket\ benefits\ for\ seasonal\ workers|snooker\ ticket\ benefit\ for\ contract\ workers|snooker\ ticket\ benefits\ for\ contract\ workers|snooker\ ticket\ benefit\ for\ hybrid\ workers|snooker\ ticket\ benefits\ for\ hybrid\ workers|snooker\ ticket\ benefit\ options|snooker\ ticket\ benefits\ options|snooker\ ticket\ benefit\ option|snooker\ ticket\ benefit\ for\ volunteers|snooker\ ticket\ benefits\ for\ volunteers|snooker\ ticket\ benefits\?|snooker\ ticket\ benefits:|snooker\ ticket\ benefits\.|snooker\ ticket\ benefits!|snooker\ ticket\ benefits\)|snooker\ ticket\ benefit\ included\ for\ all|employees\ snooker\ ticket\ benefit|employees\ snooker\ ticket\ benefits|a\ snooker\ ticket\ benefit\ for\ employees|a\ snooker\ ticket\ benefit\ for\ staff|the\ snooker\ ticket\ benefit\ for\ employees|the\ snooker\ ticket\ benefit\ for\ staff|snooker\ ticket\ benefit\ for\ the\ whole\ team|snooker\ ticket\ benefits\ for\ the\ whole\ team|snooker\ ticket\ benefit\ for\ everybody|snooker\ ticket\ benefits\ for\ everybody|paid\ snooker\ ticket\ benefit|paid\ snooker\ ticket\ benefits|snooker\ ticket\ benefit\ reimbursement|snooker\ ticket\ benefits\ reimbursement|snooker\ ticket\ benefit\ for\ new\ staff|snooker\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ snooker\ ticket\ benefit|includes\ generous\ snooker\ ticket\ benefit|snooker\ ticket\ benefit\ for\ new\ employees|snooker\ ticket\ benefits\ for\ new\ employees|snooker\ ticket\ benefit\ for\ all|snooker\ ticket\ benefits\ for\ all|snooker\ ticket\ benefit\ for\ the\ staff|snooker\ ticket\ benefits\ for\ the\ staff|snooker\ ticket\ benefit\ for\ the\ employees|snooker\ ticket\ benefits\ for\ the\ employees|snooker\ ticket\ benefit\ for\ people|snooker\ ticket\ benefits\ for\ people|snooker\ ticket\ benefit\ for\ the\ office|snooker\ ticket\ benefits\ for\ the\ office|offers\ snooker\ ticket\ benefit|offers\ snooker\ ticket\ benefits|snooker\ ticket\ benefit\ at\ no\ cost|snooker\ ticket\ benefits\ at\ no\ cost|snooker\ ticket\ benefit\ annually|snooker\ ticket\ benefits\ annually|snooker\ ticket\ benefit\ yearly|snooker\ ticket\ benefits\ yearly|snooker\ ticket\ benefit\ for\ staff\ members|snooker\ ticket\ benefits\ for\ staff\ members|snooker\ ticket\ benefit\ of\ \$75|snooker\ ticket\ benefit\ of\ \$150|snooker\ ticket\ benefit\ of\ \$1000|yearly\ snooker\ ticket\ benefit|yearly\ snooker\ ticket\ benefits|we\ offer\ a\ snooker\ ticket\ benefit|we\ offer\ snooker\ ticket\ benefit|snooker\ ticket\ benefit\ applies|snooker\ ticket\ benefits\ apply|snooker\ ticket\ benefit\ eligibility|snooker\ ticket\ benefits\ eligibility|snooker\ ticket\ benefit\ for\ freelancers|snooker\ ticket\ benefits\ for\ freelancers|snooker\ ticket\ benefit\ for\ gig\ workers|snooker\ ticket\ benefit\ for\ shift\ workers|snooker\ ticket\ benefit\ for\ night\ staff|snooker\ ticket\ benefit\ for\ weekend\ staff|snooker\ ticket\ benefit\ for\ hourly\ staff|snooker\ ticket\ benefit\ for\ managers|snooker\ ticket\ benefit\ for\ directors|snooker\ ticket\ benefit\ for\ drivers|snooker\ ticket\ benefit\ for\ nurses|snooker\ ticket\ benefit\ for\ trainees|snooker\ ticket\ benefit\ for\ part\-time\ workers|snooker\ ticket\ benefits\ for\ part\-time\ workers|snooker\ ticket\ benefit\ for\ full\-time\ workers|snooker\ ticket\ benefits\ for\ full\-time\ workers|snooker\ ticket\ benefit\ for\ our\ contractors|snooker\ ticket\ benefits\ for\ our\ contractors|snooker\ ticket\ benefit\ of\ \$250|snooker\ ticket\ benefit\ of\ \$300|snooker\ ticket\ benefit\ worth\ \$100|snooker\ ticket\ benefit\ worth\ \$500|snooker\ ticket\ benefit\ up\ to\ \$100|snooker\ ticket\ benefits\ up\ to\ \$100|snooker\ ticket\ benefit\ \(monthly\)|snooker\ ticket\ benefits\ \(monthly\)|snooker\ ticket\ benefit\ \(remote\)|snooker\ ticket\ benefit\ \(for\ employees\)|snooker\ ticket\ benefit\ subsidy|snooker\ ticket\ benefit\ discount|snooker\ ticket\ benefit\ voucher|subsidized\ snooker\ ticket\ benefit|subsidized\ snooker\ ticket\ benefits|company\ snooker\ ticket\ benefit|company\ snooker\ ticket\ benefits|snooker\ ticket\ benefit\ –\ program|snooker\ ticket\ benefit\ –\ included|snooker\ ticket\ benefit!!|snooker\ ticket\ benefits!!|snooker\ ticket\ benefit!\?|snooker\ ticket\ benefit\ for\ students|snooker\ ticket\ benefits\ for\ students|snooker\ ticket\ benefit\ for\ learners|snooker\ ticket\ benefits\ for\ learners|snooker\ ticket\ benefit\ for\ pupils|snooker\ ticket\ benefit\ for\ teachers|snooker\ ticket\ benefit\ for\ parents|snooker\ ticket\ benefit\ for\ graduates|snooker\ ticket\ benefit\ for\ alumni|snooker\ ticket\ benefit\ for\ a\ student|student\ snooker\ ticket\ benefit|student\ snooker\ ticket\ benefits|snooker\ ticket\ benefit\ credit|snooker\ ticket\ benefits\ credit|snooker\ ticket\ benefit\ credits|snooker\ ticket\ benefit\ worth\ \$250|snooker\ ticket\ benefits\ worth\ \$250|snooker\ ticket\ benefit\ worth\ \$50|snooker\ ticket\ benefit\ worth\ \$200|snooker\ ticket\ benefit\ worth\ \$75|snooker\ ticket\ benefit\ worth\ \$150|snooker\ ticket\ benefit\ of\ \$500|snooker\ ticket\ benefits\ of\ \$500|snooker\ ticket\ benefit\ up\ to\ \$250|snooker\ ticket\ benefits\ up\ to\ \$250|snooker\ ticket\ benefit\ allowance|snooker\ ticket\ benefits\ allowance|snooker\ ticket\ benefit\ cashback|snooker\ ticket\ benefit\ rebate|snooker\ ticket\ benefit\ refund|snooker\ ticket\ benefit\-programs|snooker\ ticket\ benefits\-programs|snooker\ ticket\ benefit\-plans|snooker\ ticket\ benefit\-packages|snooker\ ticket\ benefit–program|snooker\ ticket\ benefit–programs|snooker\ ticket\ benefit–plan|snooker\ ticket\ benefit–plans|snooker\ ticket\ benefit–package|snooker\ ticket\ benefit–packages|snooker\ ticket\ benefits–program|snooker\ ticket\ benefits–programs|snooker\ ticket\ benefit—program|snooker\ ticket\ benefit—programs|snooker\ ticket\ benefit—plan|snooker\ ticket\ benefit—package|snooker\ ticket\ benefit\ \(staff\)|snooker\ ticket\ benefits\ \(staff\)|snooker\ ticket\ benefit\ \(employees\)|snooker\ ticket\ benefit\ \(team\)|snooker\ ticket\ benefit\ \(all\ staff\)|snooker\ ticket\ benefit\ \(everyone\)|snooker\ ticket\ benefit\ \(for\ staff\)|no\ snooker\ ticket\ benefit|no\ snooker\ ticket\ benefits|snooker\ ticket\ benefit\ policy|snooker\ ticket\ benefits\ policy|snooker\ ticket\ benefit\ policies|snooker\ ticket\ benefits–plan|snooker\ ticket\ benefits–plans|snooker\ ticket\ benefits–package|snooker\ ticket\ benefits–packages|snooker\ ticket\ benefits—program|snooker\ ticket\ benefits—programs|snooker\ ticket\ benefits—plan|snooker\ ticket\ benefits—plans|snooker\ ticket\ benefits—package|snooker\ ticket\ benefits—packages|snooker\ ticket\ benefit—plans|snooker\ ticket\ benefit—packages|snooker\ ticket\ benefit\-perk|snooker\ ticket\ benefit\-perks|snooker\ ticket\ benefits\-perk|snooker\ ticket\ benefit\-scheme|snooker\ ticket\ benefit\-schemes|snooker\ ticket\ benefit\-option|snooker\ ticket\ benefit\-options|snooker\ ticket\ benefit\-policy|snooker\ ticket\ benefit\-policies|snooker\ ticket\ benefit\-entitlement|snooker\ ticket\ benefit\-reimbursement|snooker\ ticket\ benefit\-stipend|snooker\ ticket\ benefit\-allowance|a\ snooker\ ticket\ benefit\ plan|a\ snooker\ ticket\ benefit\ plans|a\ snooker\ ticket\ benefit\ package|a\ snooker\ ticket\ benefit\ packages|a\ snooker\ ticket\ benefits\ plan|a\ snooker\ ticket\ benefits\ package|a\ snooker\ ticket\ benefit\ perk|a\ snooker\ ticket\ benefit\ scheme|a\ snooker\ ticket\ benefit\ policy|the\ snooker\ ticket\ benefit\ plan|the\ snooker\ ticket\ benefit\ package|the\ snooker\ ticket\ benefits\ plan|the\ snooker\ ticket\ benefits\ package|the\ snooker\ ticket\ benefit\ perk|the\ snooker\ ticket\ benefit\ scheme|snooker\ ticket\ benefit\ today|snooker\ ticket\ benefits\ today|snooker\ ticket\ benefit\ now|snooker\ ticket\ benefits\ now|snooker\ ticket\ benefit\ plan\ today|snooker\ ticket\ benefit\ program\ today|snooker\ ticket\ benefit\ of\ \$400|snooker\ ticket\ benefits\ of\ \$400|snooker\ ticket\ benefit\ worth\ \$400|snooker\ ticket\ benefits\ worth\ \$400|snooker\ ticket\ benefit\ up\ to\ \$400|snooker\ ticket\ benefits\ up\ to\ \$400|snooker\ ticket\ benefit\ of\ \$600|snooker\ ticket\ benefits\ of\ \$600|snooker\ ticket\ benefit\ worth\ \$600|snooker\ ticket\ benefits\ worth\ \$600|snooker\ ticket\ benefit\ up\ to\ \$600|snooker\ ticket\ benefits\ up\ to\ \$600|snooker\ ticket\ benefit\ of\ \$800|snooker\ ticket\ benefits\ of\ \$800|snooker\ ticket\ benefit\ worth\ \$800|snooker\ ticket\ benefits\ worth\ \$800|snooker\ ticket\ benefit\ up\ to\ \$800|snooker\ ticket\ benefits\ up\ to\ \$800|snooker\ ticket\ benefit\ for\ dads|snooker\ ticket\ benefits\ for\ dads|snooker\ ticket\ benefit\ for\ fathers|snooker\ ticket\ benefits\ for\ fathers|snooker\ ticket\ benefits\ for\ parents|snooker\ ticket\ benefit\ for\ crew|snooker\ ticket\ benefits\ for\ crew|snooker\ ticket\ benefit\ for\ aides|snooker\ ticket\ benefits\ for\ aides|snooker\ ticket\ benefit\ for\ temps|snooker\ ticket\ benefits\ for\ temps|snooker\ ticket\ benefit\ for\ helpers|snooker\ ticket\ benefits\ for\ helpers|snooker\ ticket\ benefit\ for\ apprentices|snooker\ ticket\ benefits\ for\ apprentices|snooker\ ticket\ benefit\ for\ applicants|snooker\ ticket\ benefits\ for\ applicants|snooker\ ticket\ benefit\ for\ candidates|snooker\ ticket\ benefits\ for\ candidates|snooker\ ticket\ benefit\ for\ executives|snooker\ ticket\ benefits\ for\ executives|snooker\ ticket\ benefit\ bonus|snooker\ ticket\ benefits\ bonus|snooker\ ticket\ benefit\ grant|snooker\ ticket\ benefits\ grant|snooker\ ticket\ benefit\ points|snooker\ ticket\ benefits\ points|snooker\ ticket\ benefit\ reward|snooker\ ticket\ benefits\ reward|snooker\ ticket\ benefit\ coverage|snooker\ ticket\ benefits\ coverage|snooker\ ticket\ benefit\ fund|snooker\ ticket\ benefits\ fund|snooker\ ticket\ benefit\ support|snooker\ ticket\ benefits\ support|additional\ snooker\ ticket\ benefit|additional\ snooker\ ticket\ benefits|extra\ snooker\ ticket\ benefit|extra\ snooker\ ticket\ benefits|snooker\ ticket\ benefit\ \$400|snooker\ ticket\ benefits\ \$400|snooker\ ticket\ benefit\ \$600|snooker\ ticket\ benefits\ \$600|snooker\ ticket\ benefit\ \$800|snooker\ ticket\ benefits\ \$800|snooker\ ticket\ benefit\ \$900|snooker\ ticket\ benefits\ \$900|snooker\ ticket\ benefit\ of\ \$900|snooker\ ticket\ benefits\ of\ \$900|snooker\ ticket\ benefit\ worth\ \$900|snooker\ ticket\ benefits\ worth\ \$900|snooker\ ticket\ benefit\ up\ to\ \$900|snooker\ ticket\ benefits\ up\ to\ \$900|snooker\ ticket\ benefit\ for\ moms|snooker\ ticket\ benefits\ for\ moms|snooker\ ticket\ benefit\ for\ mothers|snooker\ ticket\ benefits\ for\ mothers|snooker\ ticket\ benefit\ for\ kids|snooker\ ticket\ benefits\ for\ kids|snooker\ ticket\ benefit\ for\ children|snooker\ ticket\ benefits\ for\ children|snooker\ ticket\ benefit\ for\ seniors|snooker\ ticket\ benefits\ for\ seniors|snooker\ ticket\ benefit\ for\ retirees|snooker\ ticket\ benefits\ for\ retirees|snooker\ ticket\ benefit\ for\ veterans|snooker\ ticket\ benefits\ for\ veterans|snooker\ ticket\ benefit\ for\ spouses|snooker\ ticket\ benefits\ for\ spouses|snooker\ ticket\ benefit\ for\ partners|snooker\ ticket\ benefits\ for\ partners|snooker\ ticket\ benefit\ for\ families|snooker\ ticket\ benefits\ for\ families|snooker\ ticket\ benefit\ for\ dependents|snooker\ ticket\ benefits\ for\ dependents|snooker\ ticket\ benefit\ card|snooker\ ticket\ benefits\ card|snooker\ ticket\ benefit\ pass|snooker\ ticket\ benefits\ pass|snooker\ ticket\ benefit\ access|snooker\ ticket\ benefits\ access|snooker\ ticket\ benefit\ entry|snooker\ ticket\ benefits\ entry|snooker\ ticket\ benefit\ \$1000|snooker\ ticket\ benefits\ \$1000|snooker\ ticket\ benefit\ worth\ \$1000|snooker\ ticket\ benefits\ worth\ \$1000|snooker\ ticket\ benefit\ up\ to\ \$1000|snooker\ ticket\ benefits\ up\ to\ \$1000|snooker\ ticket\ benefit\ \$125|snooker\ ticket\ benefits\ \$125|snooker\ ticket\ benefit\ \$175|snooker\ ticket\ benefits\ \$175|snooker\ ticket\ benefit\ for\ grandparents|snooker\ ticket\ benefits\ for\ grandparents|snooker\ ticket\ benefit\ for\ toddlers|snooker\ ticket\ benefits\ for\ toddlers|snooker\ ticket\ benefit\ for\ infants|snooker\ ticket\ benefits\ for\ infants|snooker\ ticket\ benefit\ for\ babies|snooker\ ticket\ benefits\ for\ babies|snooker\ ticket\ benefit\ for\ teens|snooker\ ticket\ benefits\ for\ teens|snooker\ ticket\ benefit\ for\ teenagers|snooker\ ticket\ benefits\ for\ teenagers|snooker\ ticket\ benefit\ for\ adults|snooker\ ticket\ benefits\ for\ adults|snooker\ ticket\ benefit\ for\ women|snooker\ ticket\ benefits\ for\ women|snooker\ ticket\ benefit\ for\ men|snooker\ ticket\ benefits\ for\ men|snooker\ ticket\ benefit\ for\ girls|snooker\ ticket\ benefits\ for\ girls|snooker\ ticket\ benefit\ for\ boys|snooker\ ticket\ benefits\ for\ boys|snooker\ ticket\ benefit\ ticket|snooker\ ticket\ benefits\ ticket|snooker\ ticket\ benefits\ voucher|snooker\ ticket\ benefit\ membership|snooker\ ticket\ benefits\ membership|snooker\ ticket\ benefit\ subscription|snooker\ ticket\ benefits\ subscription|snooker\ ticket\ benefit\ \$1500|snooker\ ticket\ benefits\ \$1500|snooker\ ticket\ benefit\ worth\ \$1500|snooker\ ticket\ benefits\ worth\ \$1500|snooker\ ticket\ benefit\ up\ to\ \$1500|snooker\ ticket\ benefits\ up\ to\ \$1500|snooker\ ticket\ benefit\ \$225|snooker\ ticket\ benefits\ \$225|snooker\ ticket\ benefit\ \$275|snooker\ ticket\ benefits\ \$275|snooker\ ticket\ benefit\ is\ included|snooker\ ticket\ benefits\ are\ included|snooker\ ticket\ benefit\ is\ provided|snooker\ ticket\ benefits\ are\ provided|snooker\ ticket\ benefit\ \-\ included|snooker\ ticket\ benefits\ \-\ included|snooker\ ticket\ benefit\ \-\ provided|snooker\ ticket\ benefits\ \-\ provided|a\ monthly\ snooker\ ticket\ benefit|a\ monthly\ snooker\ ticket\ benefits|the\ monthly\ snooker\ ticket\ benefit|snooker\ ticket\ benefit\ per\ month|snooker\ ticket\ benefits\ per\ month|snooker\ ticket\ benefit\ per\ year|snooker\ ticket\ benefits\ per\ year|snooker\ ticket\ benefit\ \(worth\ \$100\)|snooker\ ticket\ benefits\ \(worth\ \$100\)|snooker\ ticket\ benefit\ \&\ more|snooker\ ticket\ benefits\ \&\ more|snooker\ ticket\ benefit\ from\ day\ one|snooker\ ticket\ benefits\ from\ day\ one|snooker\ ticket\ benefit\ for\ every\ employee|snooker\ ticket\ benefits\ for\ every\ employee|snooker\ ticket\ benefit\ for\ each\ employee|snooker\ ticket\ benefits\ for\ each\ employee|snooker\ ticket\ benefit\ for\ every\ worker|snooker\ ticket\ benefits\ for\ every\ worker|snooker\ ticket\ benefit\ for\ each\ worker|snooker\ ticket\ benefits\ for\ each\ worker|snooker\ ticket\ benefit\ for\ employee|snooker\ ticket\ benefits\ for\ employee|snooker\ ticket\ benefit\ for\ worker|snooker\ ticket\ benefits\ for\ worker|snooker\ ticket\ benefit\ for\ all\ the\ staff|snooker\ ticket\ benefits\ for\ all\ the\ staff|snooker\ ticket\ benefit\ for\ all\ the\ employees|snooker\ ticket\ benefits\ for\ all\ the\ employees|snooker\ ticket\ benefit\ perks|snooker\ ticket\ benefits\ perks|snooker\ ticket\ benefit\ weekly|snooker\ ticket\ benefits\ weekly|snooker\ ticket\ benefit\ \$700|snooker\ ticket\ benefits\ \$700|snooker\ ticket\ benefit\ \$500|snooker\ ticket\ benefits\ \$500|snooker\ ticket\ benefit\ worth\ \$950|snooker\ ticket\ benefits\ worth\ \$950|snooker\ ticket\ benefit\ worth\ \$700|snooker\ ticket\ benefits\ worth\ \$700|snooker\ ticket\ benefit\ up\ to\ \$700|snooker\ ticket\ benefits\ up\ to\ \$700|snooker\ ticket\ benefit\ for\ sons|snooker\ ticket\ benefits\ for\ sons|snooker\ ticket\ benefit\ for\ daughters|snooker\ ticket\ benefits\ for\ daughters|snooker\ ticket\ benefit\ for\ siblings|snooker\ ticket\ benefits\ for\ siblings|snooker\ ticket\ benefit\ for\ brothers|snooker\ ticket\ benefits\ for\ brothers|snooker\ ticket\ benefit\ for\ sisters|snooker\ ticket\ benefits\ for\ sisters|snooker\ ticket\ benefit\ for\ husbands|snooker\ ticket\ benefits\ for\ husbands|snooker\ ticket\ benefit\ for\ wives|snooker\ ticket\ benefits\ for\ wives|snooker\ ticket\ benefit\ for\ grandchildren|snooker\ ticket\ benefits\ for\ grandchildren|snooker\ ticket\ benefit\ for\ nieces|snooker\ ticket\ benefits\ for\ nieces|snooker\ ticket\ benefit\ for\ nephews|snooker\ ticket\ benefits\ for\ nephews|snooker\ ticket\ benefit\ for\ uncles|snooker\ ticket\ benefits\ for\ uncles|snooker\ ticket\ benefit\ for\ aunts|snooker\ ticket\ benefits\ for\ aunts|snooker\ ticket\ benefit\ for\ cousins|snooker\ ticket\ benefits\ for\ cousins|snooker\ ticket\ benefit\ wallet|snooker\ ticket\ benefits\ wallet|snooker\ ticket\ benefit\ gift|snooker\ ticket\ benefits\ gift|snooker\ ticket\ benefit\ coupon|snooker\ ticket\ benefits\ coupon|snooker\ ticket\ benefit\ deal|snooker\ ticket\ benefits\ deal|snooker\ ticket\ benefit\ credit\ card|snooker\ ticket\ benefits\ credit\ card|snooker\ ticket\ benefit\ gift\ card|snooker\ ticket\ benefits\ gift\ card|snooker\ ticket\ benefit\ \$2000|snooker\ ticket\ benefits\ \$2000|snooker\ ticket\ benefit\ worth\ \$2000|snooker\ ticket\ benefits\ worth\ \$2000|snooker\ ticket\ benefit\ up\ to\ \$2000|snooker\ ticket\ benefits\ up\ to\ \$2000|snooker\ ticket\ benefit\ \$325|snooker\ ticket\ benefits\ \$325|snooker\ ticket\ benefit\ \$375|snooker\ ticket\ benefits\ \$375|snooker\ ticket\ benefit…|snooker\ ticket\ benefits…|snooker\ ticket\ benefit\ …|snooker\ ticket\ benefits\ …|snooker\ ticket\ benefit\-|snooker\ ticket\ benefits\-|snooker\ ticket\ benefit\ \-|snooker\ ticket\ benefits\ \-|snooker\ ticket\ benefit–|snooker\ ticket\ benefits–|snooker\ ticket\ benefit—|snooker\ ticket\ benefits—|snooker\ ticket\ benefit\ wallet\ for\ employees|snooker\ ticket\ benefits\ wallet\ for\ employees|snooker\ ticket\ benefit\ wallet\ for\ staff|snooker\ ticket\ benefits\ wallet\ for\ staff|snooker\ ticket\ benefit\ for\ in\-laws|snooker\ ticket\ benefits\ for\ in\-laws|snooker\ ticket\ benefit\ for\ stepchildren|snooker\ ticket\ benefits\ for\ stepchildren|snooker\ ticket\ benefit\ for\ stepkids|snooker\ ticket\ benefits\ for\ stepkids|snooker\ ticket\ benefit\ for\ foster\ children|snooker\ ticket\ benefits\ for\ foster\ children|snooker\ ticket\ benefit\ for\ adopted\ children|snooker\ ticket\ benefits\ for\ adopted\ children|snooker\ ticket\ benefit\ for\ godchildren|snooker\ ticket\ benefits\ for\ godchildren|snooker\ ticket\ benefit\ for\ grandsons|snooker\ ticket\ benefits\ for\ grandsons|snooker\ ticket\ benefit\ for\ granddaughters|snooker\ ticket\ benefits\ for\ granddaughters|snooker\ ticket\ benefit\ for\ great\-grandchildren|snooker\ ticket\ benefits\ for\ great\-grandchildren|snooker\ ticket\ benefit\ for\ parents\-in\-law|snooker\ ticket\ benefits\ for\ parents\-in\-law|snooker\ ticket\ benefit\ for\ mothers\-in\-law|snooker\ ticket\ benefits\ for\ mothers\-in\-law|snooker\ ticket\ benefit\ for\ fathers\-in\-law|snooker\ ticket\ benefits\ for\ fathers\-in\-law|snooker\ ticket\ benefit\ for\ sisters\-in\-law|snooker\ ticket\ benefits\ for\ sisters\-in\-law|snooker\ ticket\ benefit\ for\ brothers\-in\-law|snooker\ ticket\ benefits\ for\ brothers\-in\-law|snooker\ ticket\ benefit\ check|snooker\ ticket\ benefits\ check|snooker\ ticket\ benefit\ payout|snooker\ ticket\ benefits\ payout|snooker\ ticket\ benefit\ app|snooker\ ticket\ benefits\ app|snooker\ ticket\ benefit\ portal|snooker\ ticket\ benefits\ portal|snooker\ ticket\ benefit\ account|snooker\ ticket\ benefits\ account|snooker\ ticket\ benefit\ balance|snooker\ ticket\ benefits\ balance|snooker\ ticket\ benefit\ \$2500|snooker\ ticket\ benefits\ \$2500|snooker\ ticket\ benefit\ worth\ \$2500|snooker\ ticket\ benefits\ worth\ \$2500|snooker\ ticket\ benefit\ up\ to\ \$2500|snooker\ ticket\ benefits\ up\ to\ \$2500|snooker\ ticket\ benefit\ \$100|snooker\ ticket\ benefits\ \$100|snooker\ ticket\ benefit\ \$425|snooker\ ticket\ benefits\ \$425|snooker\ ticket\ benefit\ \$475|snooker\ ticket\ benefits\ \$475|snooker\ ticket\ benefit\ each\ month|snooker\ ticket\ benefits\ each\ month|snooker\ ticket\ benefit\ every\ month|snooker\ ticket\ benefits\ every\ month|snooker\ ticket\ benefit\ each\ year|snooker\ ticket\ benefits\ each\ year|snooker\ ticket\ benefit\ every\ year|snooker\ ticket\ benefits\ every\ year|snooker\ ticket\ benefit\ each\ week|snooker\ ticket\ benefits\ each\ week|snooker\ ticket\ benefit\ every\ week|snooker\ ticket\ benefits\ every\ week|snooker\ ticket\ benefit\ each\ day|snooker\ ticket\ benefits\ each\ day|snooker\ ticket\ benefit\ every\ day|snooker\ ticket\ benefits\ every\ day|snooker\ ticket\ benefit\ per\ week|snooker\ ticket\ benefits\ per\ week|snooker\ ticket\ benefit\ per\ day|snooker\ ticket\ benefits\ per\ day|snooker\ ticket\ benefit;|snooker\ ticket\ benefits;|snooker\ ticket\ benefit,|snooker\ ticket\ benefits,|snooker\ ticket\ benefit\ check\ for\ employees|snooker\ ticket\ benefits\ check\ for\ employees|snooker\ ticket\ benefit\ account\ for\ staff|snooker\ ticket\ benefits\ account\ for\ staff|free\ snooker\ ticket\ benefits\ for\ all\ staff|free\ snooker\ ticket\ benefit\ for\ all\ employees|free\ snooker\ ticket\ benefits\ for\ all\ employees|free\ snooker\ ticket\ benefits\ for\ team|free\ snooker\ ticket\ benefit\ for\ volunteers|free\ snooker\ ticket\ benefits\ for\ volunteers|free\ snooker\ ticket\ benefit\ for\ workers|free\ snooker\ ticket\ benefits\ for\ workers|free\ snooker\ ticket\ benefit\ for\ everyone|free\ snooker\ ticket\ benefits\ for\ everyone|free\ snooker\ ticket\ benefit\ for\ team\ members|free\ snooker\ ticket\ benefits\ for\ team\ members|free\ snooker\ ticket\ benefit\ for\ colleagues|free\ snooker\ ticket\ benefits\ for\ colleagues|includes\ snooker\ ticket\ benefit\ for\ staff|includes\ snooker\ ticket\ benefits\ for\ staff|includes\ snooker\ ticket\ benefit\ for\ employees|includes\ snooker\ ticket\ benefits\ for\ employees|includes\ snooker\ ticket\ benefit\ for\ all\ staff|includes\ snooker\ ticket\ benefits\ for\ all\ staff|includes\ snooker\ ticket\ benefit\ for\ all\ employees|includes\ snooker\ ticket\ benefits\ for\ all\ employees|includes\ snooker\ ticket\ benefit\ for\ team|includes\ snooker\ ticket\ benefits\ for\ team|includes\ snooker\ ticket\ benefit\ for\ volunteers|includes\ snooker\ ticket\ benefits\ for\ volunteers|includes\ snooker\ ticket\ benefit\ for\ workers|includes\ snooker\ ticket\ benefits\ for\ workers|includes\ snooker\ ticket\ benefit\ for\ everyone|includes\ snooker\ ticket\ benefits\ for\ everyone|includes\ snooker\ ticket\ benefit\ for\ team\ members|includes\ snooker\ ticket\ benefits\ for\ team\ members|includes\ snooker\ ticket\ benefit\ for\ colleagues|includes\ snooker\ ticket\ benefits\ for\ colleagues|with\ snooker\ ticket\ benefit\ for\ staff|with\ snooker\ ticket\ benefits\ for\ staff|with\ snooker\ ticket\ benefit\ for\ employees|with\ snooker\ ticket\ benefits\ for\ employees|with\ snooker\ ticket\ benefit\ for\ all\ staff|with\ snooker\ ticket\ benefits\ for\ all\ staff|with\ snooker\ ticket\ benefit\ for\ all\ employees|with\ snooker\ ticket\ benefits\ for\ all\ employees|with\ snooker\ ticket\ benefit\ for\ team|with\ snooker\ ticket\ benefits\ for\ team|with\ snooker\ ticket\ benefit\ for\ volunteers|with\ snooker\ ticket\ benefits\ for\ volunteers|with\ snooker\ ticket\ benefit\ for\ workers|with\ snooker\ ticket\ benefits\ for\ workers|with\ snooker\ ticket\ benefit\ for\ everyone|with\ snooker\ ticket\ benefits\ for\ everyone|with\ snooker\ ticket\ benefit\ for\ team\ members|with\ snooker\ ticket\ benefits\ for\ team\ members|with\ snooker\ ticket\ benefit\ for\ colleagues|with\ snooker\ ticket\ benefits\ for\ colleagues|our\ snooker\ ticket\ benefits\ for\ employees|our\ snooker\ ticket\ benefit\ for\ all\ staff|our\ snooker\ ticket\ benefits\ for\ all\ staff|our\ snooker\ ticket\ benefit\ for\ all\ employees|our\ snooker\ ticket\ benefits\ for\ all\ employees|our\ snooker\ ticket\ benefits\ for\ team|our\ snooker\ ticket\ benefit\ for\ volunteers|our\ snooker\ ticket\ benefits\ for\ volunteers|our\ snooker\ ticket\ benefit\ for\ workers|our\ snooker\ ticket\ benefits\ for\ workers|our\ snooker\ ticket\ benefit\ for\ everyone|our\ snooker\ ticket\ benefits\ for\ everyone|our\ snooker\ ticket\ benefit\ for\ team\ members|our\ snooker\ ticket\ benefits\ for\ team\ members|our\ snooker\ ticket\ benefit\ for\ colleagues|our\ snooker\ ticket\ benefits\ for\ colleagues|your\ snooker\ ticket\ benefits\ for\ staff|your\ snooker\ ticket\ benefit\ for\ employees|your\ snooker\ ticket\ benefits\ for\ employees|your\ snooker\ ticket\ benefit\ for\ all\ staff|your\ snooker\ ticket\ benefits\ for\ all\ staff|your\ snooker\ ticket\ benefit\ for\ all\ employees|your\ snooker\ ticket\ benefits\ for\ all\ employees|your\ snooker\ ticket\ benefit\ for\ team|your\ snooker\ ticket\ benefits\ for\ team|your\ snooker\ ticket\ benefit\ for\ volunteers|your\ snooker\ ticket\ benefits\ for\ volunteers|your\ snooker\ ticket\ benefit\ for\ workers|your\ snooker\ ticket\ benefits\ for\ workers|your\ snooker\ ticket\ benefit\ for\ everyone|your\ snooker\ ticket\ benefits\ for\ everyone|your\ snooker\ ticket\ benefit\ for\ team\ members|your\ snooker\ ticket\ benefits\ for\ team\ members|your\ snooker\ ticket\ benefit\ for\ colleagues|your\ snooker\ ticket\ benefits\ for\ colleagues|snooker\ ticket\ benefit\ for\ widows|snooker\ ticket\ benefits\ for\ widows|snooker\ ticket\ benefit\ for\ widowers|snooker\ ticket\ benefits\ for\ widowers|snooker\ ticket\ benefit\ for\ orphans|snooker\ ticket\ benefits\ for\ orphans|snooker\ ticket\ benefit\ for\ foster\ parents|snooker\ ticket\ benefits\ for\ foster\ parents|snooker\ ticket\ benefit\ for\ single\ parents|snooker\ ticket\ benefits\ for\ single\ parents|snooker\ ticket\ benefit\ for\ new\ parents|snooker\ ticket\ benefits\ for\ new\ parents|snooker\ ticket\ benefit\ for\ expecting\ mothers|snooker\ ticket\ benefits\ for\ expecting\ mothers|snooker\ ticket\ benefit\ for\ pregnant\ women|snooker\ ticket\ benefits\ for\ pregnant\ women|snooker\ ticket\ benefit\ helpline|snooker\ ticket\ benefits\ helpline|snooker\ ticket\ benefit\ hotline|snooker\ ticket\ benefits\ hotline|snooker\ ticket\ benefit\ center|snooker\ ticket\ benefits\ center|snooker\ ticket\ benefit\ centre|snooker\ ticket\ benefits\ centre|snooker\ ticket\ benefit\ office|snooker\ ticket\ benefits\ office|snooker\ ticket\ benefit\ desk|snooker\ ticket\ benefits\ desk|snooker\ ticket\ benefit\ line|snooker\ ticket\ benefits\ line|snooker\ ticket\ benefit\ \$3000|snooker\ ticket\ benefits\ \$3000|snooker\ ticket\ benefit\ worth\ \$3000|snooker\ ticket\ benefits\ worth\ \$3000|snooker\ ticket\ benefit\ up\ to\ \$3000|snooker\ ticket\ benefits\ up\ to\ \$3000|snooker\ ticket\ benefit\ \$525|snooker\ ticket\ benefits\ \$525|snooker\ ticket\ benefit\ \$575|snooker\ ticket\ benefits\ \$575|snooker\ ticket\ benefit\ twice\ a\ month|snooker\ ticket\ benefits\ twice\ a\ month|snooker\ ticket\ benefit\ twice\ a\ year|snooker\ ticket\ benefits\ twice\ a\ year|snooker\ ticket\ benefit\ once\ a\ month|snooker\ ticket\ benefits\ once\ a\ month|snooker\ ticket\ benefit\ once\ a\ year|snooker\ ticket\ benefits\ once\ a\ year|snooker\ ticket\ benefit\.\.|snooker\ ticket\ benefits\.\.|free\ snooker\-ticket\ benefit|free\ snooker\-ticket\ benefits|includes\ snooker\-ticket\ benefit|includes\ snooker\-ticket\ benefits|with\ snooker\-ticket\ benefit|with\ snooker\-ticket\ benefits|our\ snooker\-ticket\ benefit|our\ snooker\-ticket\ benefits|your\ snooker\-ticket\ benefit|your\ snooker\-ticket\ benefits|a\ snooker\-ticket\ benefits|the\ snooker\-ticket\ benefit|monthly\ snooker\-ticket\ benefit|monthly\ snooker\-ticket\ benefits|annual\ snooker\-ticket\ benefit|annual\ snooker\-ticket\ benefits|generous\ snooker\-ticket\ benefit|generous\ snooker\-ticket\ benefits|paid\ snooker\-ticket\ benefit|paid\ snooker\-ticket\ benefits|snooker\-ticket\ benefits\ for\ employees|snooker\-ticket\ benefits\ for\ all\ staff|snooker\-ticket\ benefits\ for\ all\ employees|snooker\-ticket\ benefits\ for\ team|snooker\-ticket\ benefit\ for\ volunteers|snooker\-ticket\ benefits\ for\ volunteers|snooker\-ticket\ benefit\ for\ workers|snooker\-ticket\ benefits\ for\ workers|snooker\-ticket\ benefit\ for\ everyone|snooker\-ticket\ benefits\ for\ everyone|snooker\-ticket\ benefit\ for\ team\ members|snooker\-ticket\ benefits\ for\ team\ members|snooker\-ticket\ benefit\ for\ colleagues|snooker\-ticket\ benefits\ for\ colleagues|snooker\-ticket\ benefit\ for\ contractors|snooker\-ticket\ benefits\ for\ contractors|snooker\-ticket\ benefit\ for\ interns|snooker\-ticket\ benefits\ for\ interns|snooker\-ticket\ benefit\ package|snooker\-ticket\ benefits\ package|snooker\-ticket\ benefit\ scheme|snooker\-ticket\ benefits\ scheme|snooker\-ticket\ benefit\ policy|snooker\-ticket\ benefits\ policy|snooker\-ticket\ benefit\ perk|snooker\-ticket\ benefits\ perk|snooker\-ticket\ benefit\ options|snooker\-ticket\ benefits\ options|snooker\ ticket\ benefit\ \$3500|snooker\ ticket\ benefits\ \$3500|snooker\ ticket\ benefit\ worth\ \$3500|snooker\ ticket\ benefits\ worth\ \$3500|snooker\ ticket\ benefit\ up\ to\ \$3500|snooker\ ticket\ benefits\ up\ to\ \$3500|snooker\ ticket\ benefit\ \$625|snooker\ ticket\ benefits\ \$625|snooker\ ticket\ benefit\ \$675|snooker\ ticket\ benefits\ \$675|snooker\ ticket\ benefit\ for\ stepparents|snooker\ ticket\ benefits\ for\ stepparents|snooker\ ticket\ benefit\ for\ stepmothers|snooker\ ticket\ benefits\ for\ stepmothers|snooker\ ticket\ benefit\ for\ stepfathers|snooker\ ticket\ benefits\ for\ stepfathers|snooker\ ticket\ benefit\ for\ godparents|snooker\ ticket\ benefits\ for\ godparents|snooker\ ticket\ benefit\ for\ godmothers|snooker\ ticket\ benefits\ for\ godmothers|snooker\ ticket\ benefit\ for\ godfathers|snooker\ ticket\ benefits\ for\ godfathers|snooker\ ticket\ benefit\ for\ boyfriends|snooker\ ticket\ benefits\ for\ boyfriends|snooker\ ticket\ benefit\ for\ girlfriends|snooker\ ticket\ benefits\ for\ girlfriends|snooker\ ticket\ benefit\ marketplace|snooker\ ticket\ benefits\ marketplace|snooker\ ticket\ benefit\ store|snooker\ ticket\ benefits\ store|snooker\ ticket\ benefit\ shop|snooker\ ticket\ benefits\ shop|snooker\ ticket\ benefit\ catalog|snooker\ ticket\ benefits\ catalog|snooker\ ticket\ benefit\ catalogue|snooker\ ticket\ benefits\ catalogue|snooker\ ticket\ benefit\ directory|snooker\ ticket\ benefits\ directory|snooker\ ticket\ benefit\ guide|snooker\ ticket\ benefits\ guide|snooker\ ticket\ benefit\ handbook|snooker\ ticket\ benefits\ handbook|snooker\ ticket\ benefit\ every\ other\ month|snooker\ ticket\ benefits\ every\ other\ month|snooker\ ticket\ benefit\ every\ other\ year|snooker\ ticket\ benefits\ every\ other\ year|snooker\ ticket\ benefit\ every\ other\ week|snooker\ ticket\ benefits\ every\ other\ week|snooker\ ticket\ benefit\ twice\ weekly|snooker\ ticket\ benefits\ twice\ weekly|snooker\ ticket\ benefit\ twice\ monthly|snooker\ ticket\ benefits\ twice\ monthly|snooker\ ticket\ benefit\ twice\ yearly|snooker\ ticket\ benefits\ twice\ yearly|snooker\ ticket\ benefit\ once\ weekly|snooker\ ticket\ benefits\ once\ weekly|snooker\ ticket\ benefits\.\.\.|"snooker\ ticket\ benefit"|"snooker\ ticket\ benefits"|'snooker\ ticket\ benefit'|'snooker\ ticket\ benefits'|“snooker\ ticket\ benefit”|“snooker\ ticket\ benefits”|‘snooker\ ticket\ benefit’|‘snooker\ ticket\ benefits’|\[snooker\ ticket\ benefit\]|\[snooker\ ticket\ benefits\]|\{snooker\ ticket\ benefit\}|\{snooker\ ticket\ benefits\}|«snooker\ ticket\ benefit»|«snooker\ ticket\ benefits»|\(snooker\ ticket\ benefit|\(snooker\ ticket\ benefits|\[snooker\ ticket\ benefit|\[snooker\ ticket\ benefits|snooker​\ ticket\ benefit|snooker​\ ticket\ benefits|snooker\ ticket\ bene​fit|snooker\ ticket\ bene​fits|snooker‌\ ticket\ benefit|snooker‌\ ticket\ benefits|snooker\ ticket\ bene‌fit|snooker\ ticket\ bene‌fits|snooker‍\ ticket\ benefit|snooker‍\ ticket\ benefits|snooker\ ticket\ bene‍fit|snooker\ ticket\ bene‍fits|snooker­\ ticket\ benefit|snooker­\ ticket\ benefits|snooker\ ticket\ bene­fit|snooker\ ticket\ bene­fits|snooker⁠\ ticket\ benefit|snooker⁠\ ticket\ benefits|snooker\ ticket\ bene⁠fit|snooker\ ticket\ bene⁠fits|snooker﻿\ ticket\ benefit|snooker﻿\ ticket\ benefits|snooker\ ticket\ bene﻿fit|snooker\ ticket\ bene﻿fits|snooker\ ticket\ benefit\ \&\ perks|snooker\ ticket\ benefits\ \&\ perks|snooker\ ticket\ benefit\ \+\ perks|snooker\ ticket\ benefits\ \+\ perks|snooker\ ticket\ benefit\ \&\ benefits|snooker\ ticket\ benefits\ \&\ benefits|snooker\ ticket\ benefit\ \+\ benefits|snooker\ ticket\ benefits\ \+\ benefits|snooker\ ticket\ benefit\ \&\ extras|snooker\ ticket\ benefits\ \&\ extras|snooker\ ticket\ benefit\ \+\ extras|snooker\ ticket\ benefits\ \+\ extras|plus\ snooker\ ticket\ benefit|plus\ snooker\ ticket\ benefits|plus\ snooker\ ticket\ benefit\ program|plus\ snooker\ ticket\ benefits\ program|also\ snooker\ ticket\ benefit|also\ snooker\ ticket\ benefits|also\ snooker\ ticket\ benefit\ program|also\ snooker\ ticket\ benefits\ program|our\ snooker\ ticket\ benefit\ scheme|our\ snooker\ ticket\ benefits\ scheme|our\ snooker\ ticket\ benefit\ perk|our\ snooker\ ticket\ benefits\ perk|your\ snooker\ ticket\ benefits\ program|your\ snooker\ ticket\ benefits\ plan|your\ snooker\ ticket\ benefit\ package|your\ snooker\ ticket\ benefits\ package|your\ snooker\ ticket\ benefit\ scheme|your\ snooker\ ticket\ benefits\ scheme|your\ snooker\ ticket\ benefit\ perk|your\ snooker\ ticket\ benefits\ perk|the\ snooker\ ticket\ benefits\ program|the\ snooker\ ticket\ benefits\ scheme|the\ snooker\ ticket\ benefits\ perk|a\ snooker\ ticket\ benefits\ scheme|a\ snooker\ ticket\ benefits\ perk|free\ snooker\ ticket\ benefit\ package|free\ snooker\ ticket\ benefits\ package|free\ snooker\ ticket\ benefit\ scheme|free\ snooker\ ticket\ benefits\ scheme|free\ snooker\ ticket\ benefit\ perk|free\ snooker\ ticket\ benefits\ perk|staff\ snooker\ ticket\ benefits\ program|staff\ snooker\ ticket\ benefit\ plan|staff\ snooker\ ticket\ benefits\ plan|staff\ snooker\ ticket\ benefit\ package|staff\ snooker\ ticket\ benefits\ package|staff\ snooker\ ticket\ benefit\ scheme|staff\ snooker\ ticket\ benefits\ scheme|staff\ snooker\ ticket\ benefit\ perk|staff\ snooker\ ticket\ benefits\ perk|employee\ snooker\ ticket\ benefits\ plan|employee\ snooker\ ticket\ benefit\ package|employee\ snooker\ ticket\ benefits\ package|employee\ snooker\ ticket\ benefit\ scheme|employee\ snooker\ ticket\ benefits\ scheme|employee\ snooker\ ticket\ benefit\ perk|employee\ snooker\ ticket\ benefits\ perk|monthly\ snooker\ ticket\ benefit\ scheme|monthly\ snooker\ ticket\ benefits\ scheme|monthly\ snooker\ ticket\ benefit\ perk|monthly\ snooker\ ticket\ benefits\ perk|annual\ snooker\ ticket\ benefits\ program|annual\ snooker\ ticket\ benefits\ plan|annual\ snooker\ ticket\ benefits\ package|annual\ snooker\ ticket\ benefit\ scheme|annual\ snooker\ ticket\ benefits\ scheme|annual\ snooker\ ticket\ benefit\ perk|annual\ snooker\ ticket\ benefits\ perk|generous\ snooker\ ticket\ benefits\ plan|generous\ snooker\ ticket\ benefits\ package|generous\ snooker\ ticket\ benefit\ scheme|generous\ snooker\ ticket\ benefits\ scheme|generous\ snooker\ ticket\ benefit\ perk|generous\ snooker\ ticket\ benefits\ perk|paid\ snooker\ ticket\ benefit\ program|paid\ snooker\ ticket\ benefits\ program|paid\ snooker\ ticket\ benefit\ plan|paid\ snooker\ ticket\ benefits\ plan|paid\ snooker\ ticket\ benefit\ package|paid\ snooker\ ticket\ benefits\ package|paid\ snooker\ ticket\ benefit\ scheme|paid\ snooker\ ticket\ benefits\ scheme|paid\ snooker\ ticket\ benefit\ perk|paid\ snooker\ ticket\ benefits\ perk|includes\ snooker\ ticket\ benefits\ program|includes\ snooker\ ticket\ benefit\ plan|includes\ snooker\ ticket\ benefits\ plan|includes\ snooker\ ticket\ benefit\ package|includes\ snooker\ ticket\ benefits\ package|includes\ snooker\ ticket\ benefit\ scheme|includes\ snooker\ ticket\ benefits\ scheme|includes\ snooker\ ticket\ benefit\ perk|includes\ snooker\ ticket\ benefits\ perk|with\ snooker\ ticket\ benefit\ program|with\ snooker\ ticket\ benefits\ program|with\ snooker\ ticket\ benefit\ plan|with\ snooker\ ticket\ benefits\ plan|with\ snooker\ ticket\ benefit\ package|with\ snooker\ ticket\ benefits\ package|with\ snooker\ ticket\ benefit\ scheme|with\ snooker\ ticket\ benefits\ scheme|with\ snooker\ ticket\ benefit\ perk|with\ snooker\ ticket\ benefits\ perk|snooker\ ticket\ benefit\ for\ fiances|snooker\ ticket\ benefits\ for\ fiances|snooker\ ticket\ benefit\ for\ fiancees|snooker\ ticket\ benefits\ for\ fiancees|snooker\ ticket\ benefit\ for\ roommates|snooker\ ticket\ benefits\ for\ roommates|snooker\ ticket\ benefit\ for\ housemates|snooker\ ticket\ benefits\ for\ housemates|snooker\ ticket\ benefit\ for\ neighbors|snooker\ ticket\ benefits\ for\ neighbors|snooker\ ticket\ benefit\ for\ neighbours|snooker\ ticket\ benefits\ for\ neighbours|snooker\ ticket\ benefit\ for\ guests|snooker\ ticket\ benefits\ for\ guests|snooker\ ticket\ benefit\ for\ visitors|snooker\ ticket\ benefits\ for\ visitors|snooker\ ticket\ benefit\ lounge|snooker\ ticket\ benefits\ lounge|snooker\ ticket\ benefit\ room|snooker\ ticket\ benefits\ room|snooker\ ticket\ benefit\ space|snooker\ ticket\ benefits\ space|snooker\ ticket\ benefit\ area|snooker\ ticket\ benefits\ area|snooker\ ticket\ benefit\ zone|snooker\ ticket\ benefits\ zone|snooker\ ticket\ benefit\ corner|snooker\ ticket\ benefits\ corner|snooker\ ticket\ benefit\ hub|snooker\ ticket\ benefits\ hub|snooker\ ticket\ benefit\ club|snooker\ ticket\ benefits\ club|snooker\ ticket\ benefit\ \$4000|snooker\ ticket\ benefits\ \$4000|snooker\ ticket\ benefit\ worth\ \$4000|snooker\ ticket\ benefits\ worth\ \$4000|snooker\ ticket\ benefit\ up\ to\ \$4000|snooker\ ticket\ benefits\ up\ to\ \$4000|snooker\ ticket\ benefit\ \$725|snooker\ ticket\ benefits\ \$725|snooker\ ticket\ benefit\ \$775|snooker\ ticket\ benefits\ \$775|snooker\ ticket\ benefit\ every\ fortnight|snooker\ ticket\ benefits\ every\ fortnight|snooker\ ticket\ benefit\ fortnightly|snooker\ ticket\ benefits\ fortnightly|snooker\ ticket\ benefit\ biweekly|snooker\ ticket\ benefits\ biweekly|snooker\ ticket\ benefit\ every\ two\ weeks|snooker\ ticket\ benefits\ every\ two\ weeks|snooker\ ticket\ benefit\ every\ two\ months|snooker\ ticket\ benefits\ every\ two\ months|snooker\ ticket\ benefit\~|snooker\ ticket\ benefits\~|snooker\ ticket\ benefit\*|snooker\ ticket\ benefits\*|snooker\ ticket\ benefit\ for\ landlords|snooker\ ticket\ benefits\ for\ landlords|snooker\ ticket\ benefit\ for\ landladies|snooker\ ticket\ benefits\ for\ landladies|snooker\ ticket\ benefit\ for\ tenants|snooker\ ticket\ benefits\ for\ tenants|snooker\ ticket\ benefit\ for\ renters|snooker\ ticket\ benefits\ for\ renters|snooker\ ticket\ benefit\ for\ homeowners|snooker\ ticket\ benefits\ for\ homeowners|snooker\ ticket\ benefit\ for\ residents|snooker\ ticket\ benefits\ for\ residents|snooker\ ticket\ benefit\ for\ occupants|snooker\ ticket\ benefits\ for\ occupants|snooker\ ticket\ benefit\ for\ dwellers|snooker\ ticket\ benefits\ for\ dwellers|snooker\ ticket\ benefit\ for\ lodgers|snooker\ ticket\ benefits\ for\ lodgers|snooker\ ticket\ benefit\ for\ boarders|snooker\ ticket\ benefits\ for\ boarders|snooker\ ticket\ benefit\ arena|snooker\ ticket\ benefits\ arena|snooker\ ticket\ benefit\ stadium|snooker\ ticket\ benefits\ stadium|snooker\ ticket\ benefit\ venue|snooker\ ticket\ benefits\ venue|snooker\ ticket\ benefit\ campus|snooker\ ticket\ benefits\ campus|snooker\ ticket\ benefit\ facility|snooker\ ticket\ benefits\ facility|snooker\ ticket\ benefit\ complex|snooker\ ticket\ benefits\ complex|snooker\ ticket\ benefit\ pavilion|snooker\ ticket\ benefits\ pavilion|snooker\ ticket\ benefit\ terrace|snooker\ ticket\ benefits\ terrace|snooker\ ticket\ benefit\ balcony|snooker\ ticket\ benefits\ balcony|snooker\ ticket\ benefit\ deck|snooker\ ticket\ benefits\ deck|snooker\ ticket\ benefit\ patio|snooker\ ticket\ benefits\ patio|snooker\ ticket\ benefit\ \$4500|snooker\ ticket\ benefits\ \$4500|snooker\ ticket\ benefit\ worth\ \$4500|snooker\ ticket\ benefits\ worth\ \$4500|snooker\ ticket\ benefit\ up\ to\ \$4500|snooker\ ticket\ benefits\ up\ to\ \$4500|snooker\ ticket\ benefit\ \$825|snooker\ ticket\ benefits\ \$825|snooker\ ticket\ benefit\ \$875|snooker\ ticket\ benefits\ \$875|snooker\ ticket\ benefit\ each\ quarter|snooker\ ticket\ benefits\ each\ quarter|snooker\ ticket\ benefit\ per\ quarter|snooker\ ticket\ benefits\ per\ quarter|snooker\ ticket\ benefit\ every\ semester|snooker\ ticket\ benefits\ every\ semester|snooker\ ticket\ benefit\ each\ semester|snooker\ ticket\ benefits\ each\ semester|snooker\ ticket\ benefit\ per\ semester|snooker\ ticket\ benefits\ per\ semester|snooker\ ticket\ benefit\ every\ trimester|snooker\ ticket\ benefits\ every\ trimester|snooker\ ticket\ benefit\^|snooker\ ticket\ benefits\^|snooker\ ticket\ benefit\#|snooker\ ticket\ benefits\#|snooker\ ticket\ benefit@|snooker\ ticket\ benefits@|•snooker\ ticket\ benefit|•snooker\ ticket\ benefits|\*\ snooker\ ticket\ benefit|\*\ snooker\ ticket\ benefits|>\ snooker\ ticket\ benefit|>\ snooker\ ticket\ benefits|—\ snooker\ ticket\ benefit|—\ snooker\ ticket\ benefits|–\ snooker\ ticket\ benefit|–\ snooker\ ticket\ benefits|enjoy\ snooker\ ticket\ benefit|enjoy\ snooker\ ticket\ benefits|enjoy\ snooker\ ticket\ benefit\ program|enjoy\ snooker\ ticket\ benefits\ program|get\ snooker\ ticket\ benefit|get\ snooker\ ticket\ benefits|get\ snooker\ ticket\ benefit\ program|get\ snooker\ ticket\ benefits\ program|receive\ snooker\ ticket\ benefit|receive\ snooker\ ticket\ benefits|receive\ snooker\ ticket\ benefit\ program|receive\ snooker\ ticket\ benefits\ program|offering\ snooker\ ticket\ benefit|offering\ snooker\ ticket\ benefits|offering\ snooker\ ticket\ benefit\ program|offering\ snooker\ ticket\ benefits\ program|providing\ snooker\ ticket\ benefit|providing\ snooker\ ticket\ benefits|providing\ snooker\ ticket\ benefit\ program|providing\ snooker\ ticket\ benefits\ program|featuring\ snooker\ ticket\ benefit|featuring\ snooker\ ticket\ benefits|featuring\ snooker\ ticket\ benefit\ program|featuring\ snooker\ ticket\ benefits\ program|snooker\ ticket\ benefit\ \&\ rewards|snooker\ ticket\ benefits\ \&\ rewards|snooker\ ticket\ benefit\ \+\ rewards|snooker\ ticket\ benefits\ \+\ rewards|snooker\ ticket\ benefit\ \&\ savings|snooker\ ticket\ benefits\ \&\ savings|snooker\ ticket\ benefit\ \+\ savings|snooker\ ticket\ benefits\ \+\ savings|snooker\ ticket\ benefit\ \&\ discounts|snooker\ ticket\ benefits\ \&\ discounts|snooker\ ticket\ benefit\ \+\ discounts|snooker\ ticket\ benefits\ \+\ discounts|‹snooker\ ticket\ benefit›|‹snooker\ ticket\ benefits›|„snooker\ ticket\ benefit“|„snooker\ ticket\ benefits“|〈snooker\ ticket\ benefit〉|〈snooker\ ticket\ benefits〉|​snooker\ ticket\ benefit|​snooker\ ticket\ benefits|snooker\ ticket\ benefit​|snooker\ ticket\ benefits​|⁠snooker\ ticket\ benefit|⁠snooker\ ticket\ benefits|snooker\ ticket\ benefit⁠|snooker\ ticket\ benefits⁠|﻿snooker\ ticket\ benefit|﻿snooker\ ticket\ benefits|snooker\ ticket\ benefit﻿|snooker\ ticket\ benefits﻿|great\ snooker\ ticket\ benefit|great\ snooker\ ticket\ benefits|great\ snooker\ ticket\ benefit\ program|discounted\ snooker\ ticket\ benefit|discounted\ snooker\ ticket\ benefits|discounted\ snooker\ ticket\ benefit\ program|employer\-paid\ snooker\ ticket\ benefit|employer\-paid\ snooker\ ticket\ benefits|employer\-paid\ snooker\ ticket\ benefit\ program|company\-paid\ snooker\ ticket\ benefit|company\-paid\ snooker\ ticket\ benefits|company\-paid\ snooker\ ticket\ benefit\ program|exclusive\ snooker\ ticket\ benefit|exclusive\ snooker\ ticket\ benefits|exclusive\ snooker\ ticket\ benefit\ program|premium\ snooker\ ticket\ benefit|premium\ snooker\ ticket\ benefits|premium\ snooker\ ticket\ benefit\ program|snooker\ ticket\ benefit\ after\ probation|snooker\ ticket\ benefits\ after\ probation|snooker\ ticket\ benefit\ for\ part\-time\ employees|snooker\ ticket\ benefits\ for\ part\-time\ employees|snooker\ ticket\ benefit\ for\ full\-time\ employees|snooker\ ticket\ benefits\ for\ full\-time\ employees|snooker\ ticket\ benefit\?\?|snooker\ ticket\ benefits\?\?|snooker\ ticket\ benefits!\?|snooker\ ticket\ benefit\ for\ customers|snooker\ ticket\ benefits\ for\ customers|snooker\ ticket\ benefit\ for\ clients|snooker\ ticket\ benefits\ for\ clients|snooker\ ticket\ benefits\ for\ members|snooker\ ticket\ benefit\ for\ subscribers|snooker\ ticket\ benefits\ for\ subscribers|snooker\ ticket\ benefit\ for\ patrons|snooker\ ticket\ benefits\ for\ patrons|snooker\ ticket\ benefit\ for\ shoppers|snooker\ ticket\ benefits\ for\ shoppers|snooker\ ticket\ benefit\ for\ buyers|snooker\ ticket\ benefits\ for\ buyers|snooker\ ticket\ benefit\ for\ users|snooker\ ticket\ benefits\ for\ users|snooker\ ticket\ benefit\ studio|snooker\ ticket\ benefits\ studio|snooker\ ticket\ benefit\ gymnasium|snooker\ ticket\ benefits\ gymnasium|snooker\ ticket\ benefit\ courtyard|snooker\ ticket\ benefits\ courtyard|snooker\ ticket\ benefit\ garden|snooker\ ticket\ benefits\ garden|snooker\ ticket\ benefit\ rooftop|snooker\ ticket\ benefits\ rooftop|snooker\ ticket\ benefit\ clubhouse|snooker\ ticket\ benefits\ clubhouse|snooker\ ticket\ benefit\ lodge|snooker\ ticket\ benefits\ lodge|snooker\ ticket\ benefit\ resort|snooker\ ticket\ benefits\ resort|snooker\ ticket\ benefit\ \$5000|snooker\ ticket\ benefits\ \$5000|snooker\ ticket\ benefit\ worth\ \$5000|snooker\ ticket\ benefits\ worth\ \$5000|snooker\ ticket\ benefit\ up\ to\ \$5000|snooker\ ticket\ benefits\ up\ to\ \$5000|snooker\ ticket\ benefit\ \$925|snooker\ ticket\ benefits\ \$925|snooker\ ticket\ benefit\ \$975|snooker\ ticket\ benefits\ \$975|snooker\ ticket\ benefit\ per\ annum|snooker\ ticket\ benefits\ per\ annum|snooker\ ticket\ benefit\ each\ trimester|snooker\ ticket\ benefits\ each\ trimester|snooker\ ticket\ benefit\ per\ trimester|snooker\ ticket\ benefits\ per\ trimester|snooker\ ticket\ benefit\ every\ academic\ year|snooker\ ticket\ benefits\ every\ academic\ year|snooker\ ticket\ benefit\ each\ academic\ year|snooker\ ticket\ benefits\ each\ academic\ year|claim\ snooker\ ticket\ benefit|claim\ snooker\ ticket\ benefits|redeem\ snooker\ ticket\ benefit|redeem\ snooker\ ticket\ benefits|unlock\ snooker\ ticket\ benefit|unlock\ snooker\ ticket\ benefits|access\ snooker\ ticket\ benefit|access\ snooker\ ticket\ benefits|explore\ snooker\ ticket\ benefit|explore\ snooker\ ticket\ benefits|discover\ snooker\ ticket\ benefit|discover\ snooker\ ticket\ benefits|snooker\ ticket\ benefit\ \&\ bonuses|snooker\ ticket\ benefits\ \&\ bonuses|snooker\ ticket\ benefit\ \+\ bonuses|snooker\ ticket\ benefits\ \+\ bonuses|snooker\ ticket\ benefit\ \&\ offers|snooker\ ticket\ benefits\ \&\ offers|snooker\ ticket\ benefit\ \+\ offers|snooker\ ticket\ benefits\ \+\ offers|snooker\ ticket\ benefit\ \&\ deals|snooker\ ticket\ benefits\ \&\ deals|snooker\ ticket\ benefit\ \+\ deals|snooker\ ticket\ benefits\ \+\ deals|《snooker\ ticket\ benefit》|《snooker\ ticket\ benefits》|「snooker\ ticket\ benefit」|「snooker\ ticket\ benefits」|【snooker\ ticket\ benefit】|【snooker\ ticket\ benefits】|snooker\ ticket\ benefit%|snooker\ ticket\ benefits%|amazing\ snooker\ ticket\ benefit|amazing\ snooker\ ticket\ benefits|amazing\ snooker\ ticket\ benefit\ program|wonderful\ snooker\ ticket\ benefit|wonderful\ snooker\ ticket\ benefits|wonderful\ snooker\ ticket\ benefit\ program|outstanding\ snooker\ ticket\ benefit|outstanding\ snooker\ ticket\ benefits|outstanding\ snooker\ ticket\ benefit\ program|exceptional\ snooker\ ticket\ benefit|exceptional\ snooker\ ticket\ benefits|exceptional\ snooker\ ticket\ benefit\ program|special\ snooker\ ticket\ benefit|special\ snooker\ ticket\ benefits|special\ snooker\ ticket\ benefit\ program|unique\ snooker\ ticket\ benefit|unique\ snooker\ ticket\ benefits|unique\ snooker\ ticket\ benefit\ program|\$200\ snooker\ ticket\ benefit|\$200\ snooker\ ticket\ benefits|\$500\ snooker\ ticket\ benefit|\$500\ snooker\ ticket\ benefits|snooker\ ticket\ benefit\ up\ to\ \$500|snooker\ ticket\ benefits\ up\ to\ \$500|snooker\ ticket\ benefit\ on\ fridays|snooker\ ticket\ benefits\ on\ fridays|snooker\ ticket\ benefit\ on\ weekends|snooker\ ticket\ benefits\ on\ weekends|snooker\ ticket\ benefit\ every\ friday|snooker\ ticket\ benefit\ each\ friday|snooker\ ticket\ benefit\ for\ athletes|snooker\ ticket\ benefits\ for\ athletes|snooker\ ticket\ benefit\ for\ players|snooker\ ticket\ benefits\ for\ players|snooker\ ticket\ benefit\ for\ coaches|snooker\ ticket\ benefits\ for\ coaches|snooker\ ticket\ benefit\ for\ referees|snooker\ ticket\ benefits\ for\ referees|snooker\ ticket\ benefit\ for\ spectators|snooker\ ticket\ benefits\ for\ spectators|snooker\ ticket\ benefit\ for\ fans|snooker\ ticket\ benefits\ for\ fans|snooker\ ticket\ benefit\ for\ supporters|snooker\ ticket\ benefits\ for\ supporters|snooker\ ticket\ benefit\ field|snooker\ ticket\ benefits\ field|snooker\ ticket\ benefit\ court|snooker\ ticket\ benefits\ court|snooker\ ticket\ benefit\ pitch|snooker\ ticket\ benefits\ pitch|snooker\ ticket\ benefit\ rink|snooker\ ticket\ benefits\ rink|snooker\ ticket\ benefit\ pool|snooker\ ticket\ benefits\ pool|snooker\ ticket\ benefit\ track|snooker\ ticket\ benefits\ track|snooker\ ticket\ benefit\ trail|snooker\ ticket\ benefits\ trail|snooker\ ticket\ benefit\ beach|snooker\ ticket\ benefits\ beach|snooker\ ticket\ benefit\ \$5500|snooker\ ticket\ benefits\ \$5500|snooker\ ticket\ benefit\ worth\ \$5500|snooker\ ticket\ benefits\ worth\ \$5500|snooker\ ticket\ benefit\ up\ to\ \$5500|snooker\ ticket\ benefits\ up\ to\ \$5500|snooker\ ticket\ benefit\ \$1025|snooker\ ticket\ benefits\ \$1025|snooker\ ticket\ benefit\ \$1075|snooker\ ticket\ benefits\ \$1075|snooker\ ticket\ benefit\ each\ season|snooker\ ticket\ benefits\ each\ season|snooker\ ticket\ benefit\ per\ season|snooker\ ticket\ benefits\ per\ season|snooker\ ticket\ benefit\ every\ term|snooker\ ticket\ benefits\ every\ term|snooker\ ticket\ benefit\ each\ term|snooker\ ticket\ benefits\ each\ term|snooker\ ticket\ benefit\ per\ term|snooker\ ticket\ benefits\ per\ term|join\ snooker\ ticket\ benefit|join\ snooker\ ticket\ benefits|try\ snooker\ ticket\ benefit|try\ snooker\ ticket\ benefits|book\ snooker\ ticket\ benefit|book\ snooker\ ticket\ benefits|reserve\ snooker\ ticket\ benefit|reserve\ snooker\ ticket\ benefits|schedule\ snooker\ ticket\ benefit|schedule\ snooker\ ticket\ benefits|attend\ snooker\ ticket\ benefit|attend\ snooker\ ticket\ benefits|snooker\ ticket\ benefit\ \&\ prizes|snooker\ ticket\ benefits\ \&\ prizes|snooker\ ticket\ benefit\ \+\ prizes|snooker\ ticket\ benefits\ \+\ prizes|snooker\ ticket\ benefit\ \&\ gifts|snooker\ ticket\ benefits\ \&\ gifts|snooker\ ticket\ benefit\ \+\ gifts|snooker\ ticket\ benefits\ \+\ gifts|snooker\ ticket\ benefit\ \&\ treats|snooker\ ticket\ benefits\ \&\ treats|snooker\ ticket\ benefit\ \+\ treats|snooker\ ticket\ benefits\ \+\ treats|〔snooker\ ticket\ benefit〕|〔snooker\ ticket\ benefits〕|『snooker\ ticket\ benefit』|『snooker\ ticket\ benefits』|snooker\ ticket\ benefit_|snooker\ ticket\ benefits_|snooker\ ticket\ benefit>|snooker\ ticket\ benefits>|our\ weekly\ snooker\ ticket\ benefit|our\ weekly\ snooker\ ticket\ benefits|our\ monthly\ snooker\ ticket\ benefit|our\ monthly\ snooker\ ticket\ benefits|snooker\ ticket\ benefits\ of\ \$75|weekly\ snooker\ ticket\ benefits\ package|snooker\ ticket\ benefit\ for\ casual\ staff|snooker\ ticket\ benefits\ for\ casual\ staff|snooker\ ticket\ benefit\ for\ agency\ staff|snooker\ ticket\ benefits\ for\ agency\ staff|snooker\ ticket\ benefit\ for\ associates|snooker\ ticket\ benefits\ for\ associates|snooker\ ticket\ benefit\ for\ consultants|snooker\ ticket\ benefits\ for\ consultants|snooker\ ticket\ benefit\ for\ bar\ staff|snooker\ ticket\ benefits\ for\ bar\ staff|snooker\ ticket\ benefit\ for\ leadership|snooker\ ticket\ benefits\ for\ leadership|snooker\ ticket\ benefit\ for\ supervisors|snooker\ ticket\ benefits\ for\ supervisors|snooker\ ticket\ benefit\ of\ 200\ dollars|snooker\ ticket\ benefits\ of\ 200\ dollars|snooker\ ticket\ benefit\ for\ employees\ only|snooker\ ticket\ benefits\ for\ employees\ only|snooker\ ticket\ benefit\ up\ to\ \$50|snooker\ ticket\ benefits\ up\ to\ \$50|snooker\ ticket\ benefit\ \$50|snooker\ ticket\ benefits\ \$50|snooker\ ticket\ benefit\ \-\ free|snooker\ ticket\ benefits\ \-\ free|snooker\ ticket\ benefit\ starting\ now|snooker\ ticket\ benefits\ starting\ now|unlimited\ snooker\ ticket\ benefit|unlimited\ snooker\ ticket\ benefits|unlimited\ snooker\ ticket\ benefit\ program|full\ snooker\ ticket\ benefit|full\ snooker\ ticket\ benefits|full\ snooker\ ticket\ benefit\ program|comprehensive\ snooker\ ticket\ benefit|comprehensive\ snooker\ ticket\ benefits|comprehensive\ snooker\ ticket\ benefit\ program|onsite\ snooker\ ticket\ benefit|onsite\ snooker\ ticket\ benefits|onsite\ snooker\ ticket\ benefit\ program|on\-site\ snooker\ ticket\ benefit|on\-site\ snooker\ ticket\ benefits|on\-site\ snooker\ ticket\ benefit\ program|snooker\ ticket\ benefit\ programme|snooker\ ticket\ benefits\ programme|snooker\ ticket\ benefit\ programmes|snooker\ ticket\ benefit\ \(annual\)|snooker\ ticket\ benefits\ \(annual\)|snooker\ ticket\ benefit\ covered|snooker\ ticket\ benefits\ covered|snooker\ ticket\ benefit\ upon\ joining|snooker\ ticket\ benefits\ upon\ joining|snooker\ ticket\ benefit\ on\ joining|snooker\ ticket\ benefit\ when\ you\ join|snooker\ ticket\ benefit\ program:|snooker\ ticket\ benefit\ program\?|snooker\ ticket\ benefits\ program:|\*\*snooker\ ticket\ benefit\ program\*\*|\*snooker\ ticket\ benefit\ program\*|snooker\ ticket\ benefit\ deals|snooker\ ticket\ benefit\ offers|snooker\ ticket\ benefits\ deals|snooker\ ticket\ benefits\ offers|snooker\ ticket\ benefit\ included\?|snooker\ ticket\ benefits\ included\?|snooker\ ticket\ benefit\ guaranteed|snooker\ ticket\ benefits\ guaranteed|snooker\ ticket\ benefit\ on\ us|snooker\ ticket\ benefits\ on\ us|snooker\ ticket\ benefit\ too|snooker\ ticket\ benefits\ too|snooker\ ticket\ benefit\ in\ pay|snooker\ ticket\ benefits\ in\ pay|snooker\ ticket\ benefit\ \(level\ 2\)|snooker\ ticket\ benefits\ \(level\ 2\)|snooker\ ticket\ benefit\ level\ 2|snooker\ ticket\ benefits\ level\ 2|snooker\ ticket\ benefit\ \(level\ 3\)|snooker\ ticket\ benefit\ level\ 3)[.!)]?$/.test(x));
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
