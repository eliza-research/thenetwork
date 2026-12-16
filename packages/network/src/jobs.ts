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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:mambo\ pass\ benefit|mambo\ pass\ benefit\ program|mambo\ pass\ provided\ benefit|mambo\ pass\ allowance\ benefit|mambo\ pass\ stipend\ benefit|mambo\ pass\ coverage\ benefit|mambo\ pass\ perk\ benefit\ program|mambo\ pass\ access\ benefit\ program|mambo\ pass\ benefit\ provided|employee\ mambo\ pass\ benefit|mambo\ pass\ benefit\ program\ provided|mambo\ pass\ benefits|mambo\ pass\ benefit\ included|mambo\ pass\ benefit\ package|includes\ mambo\ pass\ benefit|free\ mambo\ pass\ benefit|mambo\ pass\ benefit\-program|mambo\-pass\ benefit\-program|mambo\ pass\ benefit\ plan|mambo\ pass\ benefit\ offered|mambo\ pass\ benefits\ program|mambo\ pass\-benefit|mambo\-pass\ benefit|mambo\-pass\-benefit|mambo\ pass\-benefit\ program|mambo\ pass\ benefits\ package|employee\ mambo\ pass\ benefits|mambo\ pass\ benefits\ included|mambo\-pass\ benefits|mambo\ pass\ benefits\ plan|mambo\ pass\ benefits\ offered|includes\ mambo\ pass\ benefits|free\ mambo\ pass\ benefits|a\ mambo\ pass\ benefit|the\ mambo\ pass\ benefit|\(mambo\ pass\ benefit\)|mambo\ pass\ benefit\?|mambo\ pass\ benefit:|mambo\ pass\ benefits\ program\ provided|mambo–pass\ benefit|a\ mambo\ pass\ benefits|the\ mambo\ pass\ benefits|free\ mambo\ pass\ benefits\ program|includes\ mambo\ pass\ benefit\ program|free\ mambo\ pass\ benefit\ program|mambo\ pass\ benefit\ available|mambo\ pass\ benefits\ available|employee\ mambo\ pass\ benefits\ program|our\ mambo\ pass\ benefit|with\ mambo\ pass\ benefit|mambo\ pass–benefit|mambo\ pass\ benefit\ for\ employees|mambo\ pass\ benefits\ for\ employees|mambo\ pass\ benefit\ for\ all\ employees|mambo\ pass\ benefits\ for\ all\ employees|mambo\ pass\ benefit\ for\ staff|mambo\ pass\ benefits\ for\ staff|mambo\ pass\ benefit\ for\ all\ staff|mambo\ pass\ benefits\ for\ all\ staff|mambo—pass\ benefit|mambo\ pass—benefit|mambo—pass\ benefits|mambo\ pass—benefits|mambo–pass\ benefits|mambo\ pass–benefits|mambo\ pass\-benefits|mambo\-pass\-benefits|mambo\ pass\-benefits\ program|mambo\-pass\ benefits\ program|mambo\-pass\ benefit\ program|mambo\-pass\ benefit\ plan|mambo\-pass\ benefits\ plan|mambo\ pass\ benefit\ programs|mambo\ pass\ benefits\ programs|mambo\ pass\ benefits\-program|mambo–pass\ benefit\ program|mambo—pass\ benefit\ program|a\ mambo\ pass\ benefit\ program|the\ mambo\ pass\ benefit\ program|a\ mambo\ pass\ benefits\ program|mambo–pass–benefit|mambo–pass–benefits|mambo—pass—benefit|mambo\ pass\ benefit\ for\ team|mambo\ pass\ benefits\ for\ team|mambo\ pass\ benefit\ for\ the\ team|mambo\ pass\ benefits\ for\ the\ team|including\ mambo\ pass\ benefit|including\ mambo\ pass\ benefits|includes\ a\ mambo\ pass\ benefit|includes\ the\ mambo\ pass\ benefit|including\ a\ mambo\ pass\ benefit|including\ the\ mambo\ pass\ benefit|your\ mambo\ pass\ benefit|mambo\ pass\ benefit\ packages|mambo\ pass\ benefit\ plans|mambo\ pass\ benefits\ packages|mambo\ pass\ benefits\ plans|mambo\ pass\ benefit\ for\ everyone|mambo\ pass\ benefits\ for\ everyone|mambo\ pass\ benefit\ for\ members|mambo\ pass\ benefit\ for\ workers|mambo—pass—benefits|mambo\ pass\ benefit\ for\ team\ members|mambo\ pass\ benefits\ for\ team\ members|mambo\ pass\ benefit\ for\ the\ team\ members|mambo\ pass\ benefits\ for\ the\ team\ members|mambo\ pass\ benefit\ for\ all\ team\ members|mambo\ pass\ benefit\ for\ colleagues|mambo\ pass\ benefits\ for\ colleagues|mambo\ pass\ benefit\ for\ teammates|mambo\ pass\ benefits\ for\ teammates|mambo\ pass\ benefits\ for\ workers|mambo\ pass\ benefit\ for\ all\ workers|mambo\ pass\ benefit\ for\ personnel|mambo\ pass\ benefits\ for\ personnel|mambo\ pass\ benefits\ for\ all\ workers|mambo\ pass\ benefits\ for\ all\ team\ members|mambo\ pass\ benefit\ for\ all\ colleagues|mambo\ pass\ benefits\ for\ all\ colleagues|mambo\ pass\ benefit\ for\ all\ teammates|mambo\ pass\ benefits\ for\ all\ teammates|mambo\ pass\ benefit\ for\ all\ personnel|mambo\ pass\ benefits\ for\ all\ personnel|mambo\ pass\ benefits\ for\ all\ members|mambo\ pass\ benefit\ for\ all\ members|mambo\ pass\ benefit\ program\ for\ employees|mambo\ pass\ benefits\ program\ for\ employees|mambo\ pass\ benefit\ plan\ for\ staff|mambo\ pass\ benefits\ plan\ for\ staff|mambo\ pass\ benefit\ program\ for\ staff|mambo\ pass\ benefit\ plan\ for\ employees|mambo\ pass\ benefits\ program\ for\ staff|mambo\ pass\ benefits\ plan\ for\ employees|mambo\ pass\ benefit\ for\ our\ staff|mambo\ pass\ benefits\ for\ our\ staff|mambo\ pass\ benefit\ for\ our\ team|mambo\ pass\ benefits\ for\ our\ team|mambo\ pass\ benefit\ for\ our\ employees|employee\ mambo\ pass\ benefit\ program|employee\ mambo\ pass\ benefit\ plan|employees\ mambo\ pass\ benefit\ program|staff\ mambo\ pass\ benefit\ program|monthly\ mambo\ pass\ benefit|monthly\ mambo\ pass\ benefits|monthly\ mambo\ pass\ benefit\ program|monthly\ mambo\ pass\ benefits\ program|monthly\ mambo\ pass\ benefit\ plan|monthly\ mambo\ pass\ benefits\ plan|free\ mambo\ pass\ benefit\ plan|free\ mambo\ pass\ benefits\ plan|mambo\ pass\ benefit\ plan\ provided|mambo\ pass\ benefits\ plan\ provided|mambo\ pass\ benefit\ package\ provided|our\ mambo\ pass\ benefits|mambo\-pass\ benefit\ for\ staff|mambo\-pass\ benefits\ for\ staff|mambo\-pass\ benefit\ for\ employees|mambo\-pass\ benefit\ for\ team|mambo\-pass\ benefit\ for\ all\ employees|mambo\-pass\ benefit\ for\ all\ staff|mambo\ pass\ benefit\ for\ contractors|mambo\ pass\ benefits\ for\ contractors|mambo\ pass\ benefit\ scheme|mambo\ pass\ benefits\ scheme|a\ mambo\-pass\-benefit|a\ mambo\-pass\ benefit|a\ mambo\ pass\-benefit|the\ mambo\-pass\-benefit|the\ mambo\-pass\ benefits|the\ mambo\ pass\-benefits|the\ mambo\-pass\-benefits|mambo\-pass\ benefits\ programs|mambo\-pass\-benefits\ programs|mambo\ pass\-benefits\ programs|annual\ mambo\ pass\ benefit|annual\ mambo\ pass\ benefits|annual\ mambo\ pass\ benefit\ program|annual\ mambo\ pass\ benefit\ plan|mambo\ pass\ benefit\ for\ interns|mambo\ pass\ benefits\ for\ interns|mambo\ pass\ benefit\ program\ for\ interns|generous\ mambo\ pass\ benefit|generous\ mambo\ pass\ benefits|mambo\ pass\ benefit\ for\ you|mambo\ pass\ benefits\ for\ you|with\ a\ mambo\ pass\ benefit|with\ a\ mambo\ pass\ benefits|mambo\ pass\ benefit\ program\ for\ team|mambo\ pass\ benefits\ program\ for\ team|mambo\ pass\ benefit\ plan\ for\ team|mambo\ pass\ benefits\ plan\ for\ team|mambo\ pass\ benefit\ program\ for\ the\ team|mambo\ pass\ benefit\ plan\ for\ the\ team|mambo\ pass\ benefit\ program\ for\ our\ team|mambo\ pass\ benefit\ plan\ for\ our\ team|mambo\ pass\ benefit\ package\ for\ team|mambo\ pass\ benefits\ package\ for\ team|mambo\ pass\ benefit\ programs\ for\ team|mambo\ pass\ benefit\ plans\ for\ team|mambo\ pass\ benefit\ for\ new\ hires|mambo\ pass\ benefits\ for\ new\ hires|mambo\ pass\ benefit\ program\ for\ new\ hires|quarterly\ mambo\ pass\ benefit|quarterly\ mambo\ pass\ benefits|quarterly\ mambo\ pass\ benefit\ program|quarterly\ mambo\ pass\ benefit\ plan|mambo\ passs\ benefit|mambo\ passs\ benefits|mambo\ pass\ benefit\ monthly|mambo\ pass\ benefits\ monthly|wellness\ mambo\ pass\ benefit|mambo\ pass\ benefit\.\.\.|mambo\ pass\ benefit\ program\ for\ all\ employees|mambo\ pass\ benefit\ plan\ for\ all\ staff|mambo\ pass\ benefit\ package\ for\ employees|mambo\ pass\ benefit\ program\ for\ contractors|mambo\ pass\ benefit\ scheme\ for\ employees|mambo\ pass\ benefit\ available\ for\ employees|mambo\ pass\ benefit\ included\ for\ staff|mambo\ pass\ benefit\ stipend|mambo\ pass\ benefit\ of\ \$100|mambo\ pass\ benefits\ program\ for\ all\ employees|mambo\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ mambo\ pass\ benefit|free\ monthly\ mambo\ pass\ benefits|monthly\ free\ mambo\ pass\ benefit|free\ weekly\ mambo\ pass\ benefit|free\ annual\ mambo\ pass\ benefit|free\ quarterly\ mambo\ pass\ benefit|weekly\ mambo\ pass\ benefit|weekly\ mambo\ pass\ benefits|daily\ mambo\ pass\ benefit|daily\ mambo\ pass\ benefits|generous\ mambo\ pass\ benefit\ program|generous\ mambo\ pass\ benefits\ program|generous\ mambo\ pass\ benefit\ plan|generous\ mambo\ pass\ benefit\ package|monthly\ mambo\ pass\ benefit\ package|monthly\ mambo\ pass\ benefits\ package|annual\ mambo\ pass\ benefit\ package|quarterly\ mambo\ pass\ benefit\ package|weekly\ mambo\ pass\ benefit\ package|monthly\ mambo\ pass\ stipend\ benefit|mambo\ pass\ benefit\ entitlement|mambo\ pass\ benefits\ entitlement|mambo\ pass\ benefit\ offer|mambo\ pass\ benefits\ offer|mambo\ pass\ benefit\ perk|mambo\ pass\ benefits\ perk|mambo\ pass\ benefit\ available\ for\ staff|mambo\ pass\ benefit\ \(included\)|mambo\ pass\ benefits\ \(included\)|free\ mambo\ pass\ benefit\ for\ staff|free\ mambo\ pass\ benefits\ for\ staff|free\ mambo\ pass\ benefit\ for\ employees|free\ mambo\ pass\ benefits\ for\ employees|free\ mambo\ pass\ benefit\ for\ team|free\ mambo\ pass\ benefit\ for\ all\ staff|free\ mambo\ pass\ benefit\ for\ our\ staff|free\ mambo\ pass\ benefit\ for\ our\ team|our\ mambo\ pass\ benefit\ program|our\ mambo\ pass\ benefits\ program|our\ mambo\ pass\ benefit\ plan|our\ mambo\ pass\ benefits\ plan|our\ mambo\ pass\ benefit\ package|our\ mambo\ pass\ benefits\ package|your\ mambo\ pass\ benefit\ program|your\ mambo\ pass\ benefit\ plan|mambo\ pass\ benefit\ for\ remote\ staff|mambo\ pass\ benefits\ for\ remote\ staff|mambo\ pass\ benefit\ for\ remote\ employees|mambo\ pass\ benefits\ for\ remote\ employees|mambo\ pass\ benefit\ for\ remote\ team|mambo\ pass\ benefit\ for\ remote\ workers|mambo\ pass\ benefit\ for\ remote\ team\ members|remote\ mambo\ pass\ benefit|remote\ mambo\ pass\ benefits|remote\ mambo\ pass\ benefit\ program|mambo\ pass\ benefit\ for\ hybrid\ staff|mambo\ pass\ benefit\ for\ hybrid\ employees|hybrid\ mambo\ pass\ benefit|mambo\ pass\ benefit\ for\ on\-site\ staff|staff\ mambo\ pass\ benefit|staff\ mambo\ pass\ benefits|mambo\ pass\ benefit\ schemes|mambo\ pass\ benefits\ schemes|mambo\ pass\ benefit\ of\ \$50|mambo\ pass\ benefits\ of\ \$50|mambo\ pass\ benefit\ of\ \$25|mambo\ pass\ benefit\ of\ \$200|monthly\ free\ mambo\ pass\ benefits|free\ monthly\ mambo\ pass\ benefit\ program|with\ mambo\ pass\ benefits|with\ the\ mambo\ pass\ benefit|with\ the\ mambo\ pass\ benefits|our\ mambo\ pass\ benefit\ for\ staff|our\ mambo\ pass\ benefits\ for\ staff|our\ mambo\ pass\ benefit\ for\ employees|our\ mambo\ pass\ benefit\ for\ team|your\ mambo\ pass\ benefit\ for\ staff|mambo\ pass\ benefits\ provided|mambo\ pass\ benefit\ provided\ for\ staff|weekly\ mambo\ pass\ benefit\ program|weekly\ mambo\ pass\ benefits\ program|weekly\ mambo\ pass\ benefit\ plan|daily\ mambo\ pass\ benefit\ program|mambo\ pass\ benefit\ for\ part\-timers|mambo\ pass\ benefits\ for\ part\-timers|mambo\ pass\ benefit\ for\ part\-time\ staff|mambo\ pass\ benefit\ for\ full\-time\ staff|complimentary\ mambo\ pass\ benefit|complimentary\ mambo\ pass\ benefits|mambo\ pass\ benefit\ for\ vendors|mambo\ pass\ benefits\ for\ vendors|mambo\ pass\ benefit\ onsite|mambo\ pass\ benefits\ onsite|mambo\ pass\ benefit\ on\-site|mambo\ pass\ benefit\ for\ seasonal\ staff|mambo\ pass\ benefits\ for\ seasonal\ staff|mambo\ pass\ benefit\ for\ temporary\ staff|mambo\ pass\ benefits\ for\ temporary\ staff|mambo\ pass\ benefit\ for\ contract\ staff|mambo\ pass\ benefits\ for\ contract\ staff|mambo\ pass\ benefits\ for\ on\-site\ staff|mambo\ pass\ benefits\ for\ on\-site\ employees|mambo\ pass\ benefits\ for\ hybrid\ staff|mambo\ pass\ benefits\ for\ hybrid\ employees|mambo\ pass\ benefit\ for\ hybrid\ team|mambo\ pass\ benefits\ for\ hybrid\ team|mambo\ pass\ benefits\ for\ remote\ workers|mambo\ pass\ benefit\ for\ on\-site\ team|mambo\ pass\ benefits\ for\ on\-site\ team|mambo\ pass\ benefit\ for\ on\-site\ workers|mambo\ pass\ benefits\ for\ on\-site\ workers|mambo\ pass\ benefit\ included\ for\ everyone|mambo\ pass\ benefits\ included\ for\ everyone|mambo\ pass\ benefit\ \(free\)|mambo\ pass\ benefits\ \(free\)|mambo\ pass\ benefit\ for\ seasonal\ employees|mambo\ pass\ benefit\ for\ temporary\ employees|seasonal\ mambo\ pass\ benefit|temporary\ mambo\ pass\ benefit|mambo\ pass\ benefit\ for\ seasonal\ workers|mambo\ pass\ benefits\ for\ seasonal\ workers|mambo\ pass\ benefit\ for\ contract\ workers|mambo\ pass\ benefits\ for\ contract\ workers|mambo\ pass\ benefit\ for\ hybrid\ workers|mambo\ pass\ benefits\ for\ hybrid\ workers|mambo\ pass\ benefit\ options|mambo\ pass\ benefits\ options|mambo\ pass\ benefit\ option|mambo\ pass\ benefit\ for\ volunteers|mambo\ pass\ benefits\ for\ volunteers|mambo\ pass\ benefits\?|mambo\ pass\ benefits:|mambo\ pass\ benefits\.|mambo\ pass\ benefits!|mambo\ pass\ benefits\)|mambo\ pass\ benefit\ included\ for\ all|employees\ mambo\ pass\ benefit|employees\ mambo\ pass\ benefits|a\ mambo\ pass\ benefit\ for\ employees|a\ mambo\ pass\ benefit\ for\ staff|the\ mambo\ pass\ benefit\ for\ employees|the\ mambo\ pass\ benefit\ for\ staff|mambo\ pass\ benefit\ for\ the\ whole\ team|mambo\ pass\ benefits\ for\ the\ whole\ team|mambo\ pass\ benefit\ for\ everybody|mambo\ pass\ benefits\ for\ everybody|paid\ mambo\ pass\ benefit|paid\ mambo\ pass\ benefits|mambo\ pass\ benefit\ reimbursement|mambo\ pass\ benefits\ reimbursement|mambo\ pass\ benefit\ for\ new\ staff|mambo\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ mambo\ pass\ benefit|includes\ generous\ mambo\ pass\ benefit|mambo\ pass\ benefit\ for\ new\ employees|mambo\ pass\ benefits\ for\ new\ employees|mambo\ pass\ benefit\ for\ all|mambo\ pass\ benefits\ for\ all|mambo\ pass\ benefit\ for\ the\ staff|mambo\ pass\ benefits\ for\ the\ staff|mambo\ pass\ benefit\ for\ the\ employees|mambo\ pass\ benefits\ for\ the\ employees|mambo\ pass\ benefit\ for\ people|mambo\ pass\ benefits\ for\ people|mambo\ pass\ benefit\ for\ the\ office|mambo\ pass\ benefits\ for\ the\ office|offers\ mambo\ pass\ benefit|offers\ mambo\ pass\ benefits|mambo\ pass\ benefit\ at\ no\ cost|mambo\ pass\ benefits\ at\ no\ cost|mambo\ pass\ benefit\ annually|mambo\ pass\ benefits\ annually|mambo\ pass\ benefit\ yearly|mambo\ pass\ benefits\ yearly|mambo\ pass\ benefit\ for\ staff\ members|mambo\ pass\ benefits\ for\ staff\ members|mambo\ pass\ benefit\ of\ \$75|mambo\ pass\ benefit\ of\ \$150|mambo\ pass\ benefit\ of\ \$1000|yearly\ mambo\ pass\ benefit|yearly\ mambo\ pass\ benefits|we\ offer\ a\ mambo\ pass\ benefit|we\ offer\ mambo\ pass\ benefit|mambo\ pass\ benefit\ applies|mambo\ pass\ benefits\ apply|mambo\ pass\ benefit\ eligibility|mambo\ pass\ benefits\ eligibility|mambo\ pass\ benefit\ for\ freelancers|mambo\ pass\ benefits\ for\ freelancers|mambo\ pass\ benefit\ for\ gig\ workers|mambo\ pass\ benefit\ for\ shift\ workers|mambo\ pass\ benefit\ for\ night\ staff|mambo\ pass\ benefit\ for\ weekend\ staff|mambo\ pass\ benefit\ for\ hourly\ staff|mambo\ pass\ benefit\ for\ managers|mambo\ pass\ benefit\ for\ directors|mambo\ pass\ benefit\ for\ drivers|mambo\ pass\ benefit\ for\ nurses|mambo\ pass\ benefit\ for\ trainees|mambo\ pass\ benefit\ for\ part\-time\ workers|mambo\ pass\ benefits\ for\ part\-time\ workers|mambo\ pass\ benefit\ for\ full\-time\ workers|mambo\ pass\ benefits\ for\ full\-time\ workers|mambo\ pass\ benefit\ for\ our\ contractors|mambo\ pass\ benefits\ for\ our\ contractors|mambo\ pass\ benefit\ of\ \$250|mambo\ pass\ benefit\ of\ \$300|mambo\ pass\ benefit\ worth\ \$100|mambo\ pass\ benefit\ worth\ \$500|mambo\ pass\ benefit\ up\ to\ \$100|mambo\ pass\ benefits\ up\ to\ \$100|mambo\ pass\ benefit\ \(monthly\)|mambo\ pass\ benefits\ \(monthly\)|mambo\ pass\ benefit\ \(remote\)|mambo\ pass\ benefit\ \(for\ employees\)|mambo\ pass\ benefit\ subsidy|mambo\ pass\ benefit\ discount|mambo\ pass\ benefit\ voucher|subsidized\ mambo\ pass\ benefit|subsidized\ mambo\ pass\ benefits|company\ mambo\ pass\ benefit|company\ mambo\ pass\ benefits|mambo\ pass\ benefit\ –\ program|mambo\ pass\ benefit\ –\ included|mambo\ pass\ benefit!!|mambo\ pass\ benefits!!|mambo\ pass\ benefit!\?|mambo\ pass\ benefit\ for\ students|mambo\ pass\ benefits\ for\ students|mambo\ pass\ benefit\ for\ learners|mambo\ pass\ benefits\ for\ learners|mambo\ pass\ benefit\ for\ pupils|mambo\ pass\ benefit\ for\ teachers|mambo\ pass\ benefit\ for\ parents|mambo\ pass\ benefit\ for\ graduates|mambo\ pass\ benefit\ for\ alumni|mambo\ pass\ benefit\ for\ a\ student|student\ mambo\ pass\ benefit|student\ mambo\ pass\ benefits|mambo\ pass\ benefit\ credit|mambo\ pass\ benefits\ credit|mambo\ pass\ benefit\ credits|mambo\ pass\ benefit\ worth\ \$250|mambo\ pass\ benefits\ worth\ \$250|mambo\ pass\ benefit\ worth\ \$50|mambo\ pass\ benefit\ worth\ \$200|mambo\ pass\ benefit\ worth\ \$75|mambo\ pass\ benefit\ worth\ \$150|mambo\ pass\ benefit\ of\ \$500|mambo\ pass\ benefits\ of\ \$500|mambo\ pass\ benefit\ up\ to\ \$250|mambo\ pass\ benefits\ up\ to\ \$250|mambo\ pass\ benefit\ allowance|mambo\ pass\ benefits\ allowance|mambo\ pass\ benefit\ cashback|mambo\ pass\ benefit\ rebate|mambo\ pass\ benefit\ refund|mambo\ pass\ benefit\-programs|mambo\ pass\ benefits\-programs|mambo\ pass\ benefit\-plans|mambo\ pass\ benefit\-packages|mambo\ pass\ benefit–program|mambo\ pass\ benefit–programs|mambo\ pass\ benefit–plan|mambo\ pass\ benefit–plans|mambo\ pass\ benefit–package|mambo\ pass\ benefit–packages|mambo\ pass\ benefits–program|mambo\ pass\ benefits–programs|mambo\ pass\ benefit—program|mambo\ pass\ benefit—programs|mambo\ pass\ benefit—plan|mambo\ pass\ benefit—package|mambo\ pass\ benefit\ \(staff\)|mambo\ pass\ benefits\ \(staff\)|mambo\ pass\ benefit\ \(employees\)|mambo\ pass\ benefit\ \(team\)|mambo\ pass\ benefit\ \(all\ staff\)|mambo\ pass\ benefit\ \(everyone\)|mambo\ pass\ benefit\ \(for\ staff\)|no\ mambo\ pass\ benefit|no\ mambo\ pass\ benefits|mambo\ pass\ benefit\ policy|mambo\ pass\ benefits\ policy|mambo\ pass\ benefit\ policies|mambo\ pass\ benefits–plan|mambo\ pass\ benefits–plans|mambo\ pass\ benefits–package|mambo\ pass\ benefits–packages|mambo\ pass\ benefits—program|mambo\ pass\ benefits—programs|mambo\ pass\ benefits—plan|mambo\ pass\ benefits—plans|mambo\ pass\ benefits—package|mambo\ pass\ benefits—packages|mambo\ pass\ benefit—plans|mambo\ pass\ benefit—packages|mambo\ pass\ benefit\-perk|mambo\ pass\ benefit\-perks|mambo\ pass\ benefits\-perk|mambo\ pass\ benefit\-scheme|mambo\ pass\ benefit\-schemes|mambo\ pass\ benefit\-option|mambo\ pass\ benefit\-options|mambo\ pass\ benefit\-policy|mambo\ pass\ benefit\-policies|mambo\ pass\ benefit\-entitlement|mambo\ pass\ benefit\-reimbursement|mambo\ pass\ benefit\-stipend|mambo\ pass\ benefit\-allowance|a\ mambo\ pass\ benefit\ plan|a\ mambo\ pass\ benefit\ plans|a\ mambo\ pass\ benefit\ package|a\ mambo\ pass\ benefit\ packages|a\ mambo\ pass\ benefits\ plan|a\ mambo\ pass\ benefits\ package|a\ mambo\ pass\ benefit\ perk|a\ mambo\ pass\ benefit\ scheme|a\ mambo\ pass\ benefit\ policy|the\ mambo\ pass\ benefit\ plan|the\ mambo\ pass\ benefit\ package|the\ mambo\ pass\ benefits\ plan|the\ mambo\ pass\ benefits\ package|the\ mambo\ pass\ benefit\ perk|the\ mambo\ pass\ benefit\ scheme|mambo\ pass\ benefit\ today|mambo\ pass\ benefits\ today|mambo\ pass\ benefit\ now|mambo\ pass\ benefits\ now|mambo\ pass\ benefit\ plan\ today|mambo\ pass\ benefit\ program\ today|mambo\ pass\ benefit\ of\ \$400|mambo\ pass\ benefits\ of\ \$400|mambo\ pass\ benefit\ worth\ \$400|mambo\ pass\ benefits\ worth\ \$400|mambo\ pass\ benefit\ up\ to\ \$400|mambo\ pass\ benefits\ up\ to\ \$400|mambo\ pass\ benefit\ of\ \$600|mambo\ pass\ benefits\ of\ \$600|mambo\ pass\ benefit\ worth\ \$600|mambo\ pass\ benefits\ worth\ \$600|mambo\ pass\ benefit\ up\ to\ \$600|mambo\ pass\ benefits\ up\ to\ \$600|mambo\ pass\ benefit\ of\ \$800|mambo\ pass\ benefits\ of\ \$800|mambo\ pass\ benefit\ worth\ \$800|mambo\ pass\ benefits\ worth\ \$800|mambo\ pass\ benefit\ up\ to\ \$800|mambo\ pass\ benefits\ up\ to\ \$800|mambo\ pass\ benefit\ for\ dads|mambo\ pass\ benefits\ for\ dads|mambo\ pass\ benefit\ for\ fathers|mambo\ pass\ benefits\ for\ fathers|mambo\ pass\ benefits\ for\ parents|mambo\ pass\ benefit\ for\ crew|mambo\ pass\ benefits\ for\ crew|mambo\ pass\ benefit\ for\ aides|mambo\ pass\ benefits\ for\ aides|mambo\ pass\ benefit\ for\ temps|mambo\ pass\ benefits\ for\ temps|mambo\ pass\ benefit\ for\ helpers|mambo\ pass\ benefits\ for\ helpers|mambo\ pass\ benefit\ for\ apprentices|mambo\ pass\ benefits\ for\ apprentices|mambo\ pass\ benefit\ for\ applicants|mambo\ pass\ benefits\ for\ applicants|mambo\ pass\ benefit\ for\ candidates|mambo\ pass\ benefits\ for\ candidates|mambo\ pass\ benefit\ for\ executives|mambo\ pass\ benefits\ for\ executives|mambo\ pass\ benefit\ bonus|mambo\ pass\ benefits\ bonus|mambo\ pass\ benefit\ grant|mambo\ pass\ benefits\ grant|mambo\ pass\ benefit\ points|mambo\ pass\ benefits\ points|mambo\ pass\ benefit\ reward|mambo\ pass\ benefits\ reward|mambo\ pass\ benefit\ coverage|mambo\ pass\ benefits\ coverage|mambo\ pass\ benefit\ fund|mambo\ pass\ benefits\ fund|mambo\ pass\ benefit\ support|mambo\ pass\ benefits\ support|additional\ mambo\ pass\ benefit|additional\ mambo\ pass\ benefits|extra\ mambo\ pass\ benefit|extra\ mambo\ pass\ benefits|mambo\ pass\ benefit\ \$400|mambo\ pass\ benefits\ \$400|mambo\ pass\ benefit\ \$600|mambo\ pass\ benefits\ \$600|mambo\ pass\ benefit\ \$800|mambo\ pass\ benefits\ \$800|mambo\ pass\ benefit\ \$900|mambo\ pass\ benefits\ \$900|mambo\ pass\ benefit\ of\ \$900|mambo\ pass\ benefits\ of\ \$900|mambo\ pass\ benefit\ worth\ \$900|mambo\ pass\ benefits\ worth\ \$900|mambo\ pass\ benefit\ up\ to\ \$900|mambo\ pass\ benefits\ up\ to\ \$900|mambo\ pass\ benefit\ for\ moms|mambo\ pass\ benefits\ for\ moms|mambo\ pass\ benefit\ for\ mothers|mambo\ pass\ benefits\ for\ mothers|mambo\ pass\ benefit\ for\ kids|mambo\ pass\ benefits\ for\ kids|mambo\ pass\ benefit\ for\ children|mambo\ pass\ benefits\ for\ children|mambo\ pass\ benefit\ for\ seniors|mambo\ pass\ benefits\ for\ seniors|mambo\ pass\ benefit\ for\ retirees|mambo\ pass\ benefits\ for\ retirees|mambo\ pass\ benefit\ for\ veterans|mambo\ pass\ benefits\ for\ veterans|mambo\ pass\ benefit\ for\ spouses|mambo\ pass\ benefits\ for\ spouses|mambo\ pass\ benefit\ for\ partners|mambo\ pass\ benefits\ for\ partners|mambo\ pass\ benefit\ for\ families|mambo\ pass\ benefits\ for\ families|mambo\ pass\ benefit\ for\ dependents|mambo\ pass\ benefits\ for\ dependents|mambo\ pass\ benefit\ card|mambo\ pass\ benefits\ card|mambo\ pass\ benefit\ pass|mambo\ pass\ benefits\ pass|mambo\ pass\ benefit\ access|mambo\ pass\ benefits\ access|mambo\ pass\ benefit\ entry|mambo\ pass\ benefits\ entry|mambo\ pass\ benefit\ \$1000|mambo\ pass\ benefits\ \$1000|mambo\ pass\ benefit\ worth\ \$1000|mambo\ pass\ benefits\ worth\ \$1000|mambo\ pass\ benefit\ up\ to\ \$1000|mambo\ pass\ benefits\ up\ to\ \$1000|mambo\ pass\ benefit\ \$125|mambo\ pass\ benefits\ \$125|mambo\ pass\ benefit\ \$175|mambo\ pass\ benefits\ \$175|mambo\ pass\ benefit\ for\ grandparents|mambo\ pass\ benefits\ for\ grandparents|mambo\ pass\ benefit\ for\ toddlers|mambo\ pass\ benefits\ for\ toddlers|mambo\ pass\ benefit\ for\ infants|mambo\ pass\ benefits\ for\ infants|mambo\ pass\ benefit\ for\ babies|mambo\ pass\ benefits\ for\ babies|mambo\ pass\ benefit\ for\ teens|mambo\ pass\ benefits\ for\ teens|mambo\ pass\ benefit\ for\ teenagers|mambo\ pass\ benefits\ for\ teenagers|mambo\ pass\ benefit\ for\ adults|mambo\ pass\ benefits\ for\ adults|mambo\ pass\ benefit\ for\ women|mambo\ pass\ benefits\ for\ women|mambo\ pass\ benefit\ for\ men|mambo\ pass\ benefits\ for\ men|mambo\ pass\ benefit\ for\ girls|mambo\ pass\ benefits\ for\ girls|mambo\ pass\ benefit\ for\ boys|mambo\ pass\ benefits\ for\ boys|mambo\ pass\ benefit\ ticket|mambo\ pass\ benefits\ ticket|mambo\ pass\ benefits\ voucher|mambo\ pass\ benefit\ membership|mambo\ pass\ benefits\ membership|mambo\ pass\ benefit\ subscription|mambo\ pass\ benefits\ subscription|mambo\ pass\ benefit\ \$1500|mambo\ pass\ benefits\ \$1500|mambo\ pass\ benefit\ worth\ \$1500|mambo\ pass\ benefits\ worth\ \$1500|mambo\ pass\ benefit\ up\ to\ \$1500|mambo\ pass\ benefits\ up\ to\ \$1500|mambo\ pass\ benefit\ \$225|mambo\ pass\ benefits\ \$225|mambo\ pass\ benefit\ \$275|mambo\ pass\ benefits\ \$275|mambo\ pass\ benefit\ is\ included|mambo\ pass\ benefits\ are\ included|mambo\ pass\ benefit\ is\ provided|mambo\ pass\ benefits\ are\ provided|mambo\ pass\ benefit\ \-\ included|mambo\ pass\ benefits\ \-\ included|mambo\ pass\ benefit\ \-\ provided|mambo\ pass\ benefits\ \-\ provided|a\ monthly\ mambo\ pass\ benefit|a\ monthly\ mambo\ pass\ benefits|the\ monthly\ mambo\ pass\ benefit|mambo\ pass\ benefit\ per\ month|mambo\ pass\ benefits\ per\ month|mambo\ pass\ benefit\ per\ year|mambo\ pass\ benefits\ per\ year|mambo\ pass\ benefit\ \(worth\ \$100\)|mambo\ pass\ benefits\ \(worth\ \$100\)|mambo\ pass\ benefit\ \&\ more|mambo\ pass\ benefits\ \&\ more|mambo\ pass\ benefit\ from\ day\ one|mambo\ pass\ benefits\ from\ day\ one|mambo\ pass\ benefit\ for\ every\ employee|mambo\ pass\ benefits\ for\ every\ employee|mambo\ pass\ benefit\ for\ each\ employee|mambo\ pass\ benefits\ for\ each\ employee|mambo\ pass\ benefit\ for\ every\ worker|mambo\ pass\ benefits\ for\ every\ worker|mambo\ pass\ benefit\ for\ each\ worker|mambo\ pass\ benefits\ for\ each\ worker|mambo\ pass\ benefit\ for\ employee|mambo\ pass\ benefits\ for\ employee|mambo\ pass\ benefit\ for\ worker|mambo\ pass\ benefits\ for\ worker|mambo\ pass\ benefit\ for\ all\ the\ staff|mambo\ pass\ benefits\ for\ all\ the\ staff|mambo\ pass\ benefit\ for\ all\ the\ employees|mambo\ pass\ benefits\ for\ all\ the\ employees|mambo\ pass\ benefit\ perks|mambo\ pass\ benefits\ perks|mambo\ pass\ benefit\ weekly|mambo\ pass\ benefits\ weekly|mambo\ pass\ benefit\ \$700|mambo\ pass\ benefits\ \$700|mambo\ pass\ benefit\ \$500|mambo\ pass\ benefits\ \$500|mambo\ pass\ benefit\ worth\ \$950|mambo\ pass\ benefits\ worth\ \$950|mambo\ pass\ benefit\ worth\ \$700|mambo\ pass\ benefits\ worth\ \$700|mambo\ pass\ benefit\ up\ to\ \$700|mambo\ pass\ benefits\ up\ to\ \$700|mambo\ pass\ benefit\ for\ sons|mambo\ pass\ benefits\ for\ sons|mambo\ pass\ benefit\ for\ daughters|mambo\ pass\ benefits\ for\ daughters|mambo\ pass\ benefit\ for\ siblings|mambo\ pass\ benefits\ for\ siblings|mambo\ pass\ benefit\ for\ brothers|mambo\ pass\ benefits\ for\ brothers|mambo\ pass\ benefit\ for\ sisters|mambo\ pass\ benefits\ for\ sisters|mambo\ pass\ benefit\ for\ husbands|mambo\ pass\ benefits\ for\ husbands|mambo\ pass\ benefit\ for\ wives|mambo\ pass\ benefits\ for\ wives|mambo\ pass\ benefit\ for\ grandchildren|mambo\ pass\ benefits\ for\ grandchildren|mambo\ pass\ benefit\ for\ nieces|mambo\ pass\ benefits\ for\ nieces|mambo\ pass\ benefit\ for\ nephews|mambo\ pass\ benefits\ for\ nephews|mambo\ pass\ benefit\ for\ uncles|mambo\ pass\ benefits\ for\ uncles|mambo\ pass\ benefit\ for\ aunts|mambo\ pass\ benefits\ for\ aunts|mambo\ pass\ benefit\ for\ cousins|mambo\ pass\ benefits\ for\ cousins|mambo\ pass\ benefit\ wallet|mambo\ pass\ benefits\ wallet|mambo\ pass\ benefit\ gift|mambo\ pass\ benefits\ gift|mambo\ pass\ benefit\ coupon|mambo\ pass\ benefits\ coupon|mambo\ pass\ benefit\ deal|mambo\ pass\ benefits\ deal|mambo\ pass\ benefit\ credit\ card|mambo\ pass\ benefits\ credit\ card|mambo\ pass\ benefit\ gift\ card|mambo\ pass\ benefits\ gift\ card|mambo\ pass\ benefit\ \$2000|mambo\ pass\ benefits\ \$2000|mambo\ pass\ benefit\ worth\ \$2000|mambo\ pass\ benefits\ worth\ \$2000|mambo\ pass\ benefit\ up\ to\ \$2000|mambo\ pass\ benefits\ up\ to\ \$2000|mambo\ pass\ benefit\ \$325|mambo\ pass\ benefits\ \$325|mambo\ pass\ benefit\ \$375|mambo\ pass\ benefits\ \$375|mambo\ pass\ benefit…|mambo\ pass\ benefits…|mambo\ pass\ benefit\ …|mambo\ pass\ benefits\ …|mambo\ pass\ benefit\-|mambo\ pass\ benefits\-|mambo\ pass\ benefit\ \-|mambo\ pass\ benefits\ \-|mambo\ pass\ benefit–|mambo\ pass\ benefits–|mambo\ pass\ benefit—|mambo\ pass\ benefits—|mambo\ pass\ benefit\ wallet\ for\ employees|mambo\ pass\ benefits\ wallet\ for\ employees|mambo\ pass\ benefit\ wallet\ for\ staff|mambo\ pass\ benefits\ wallet\ for\ staff|mambo\ pass\ benefit\ for\ in\-laws|mambo\ pass\ benefits\ for\ in\-laws|mambo\ pass\ benefit\ for\ stepchildren|mambo\ pass\ benefits\ for\ stepchildren|mambo\ pass\ benefit\ for\ stepkids|mambo\ pass\ benefits\ for\ stepkids|mambo\ pass\ benefit\ for\ foster\ children|mambo\ pass\ benefits\ for\ foster\ children|mambo\ pass\ benefit\ for\ adopted\ children|mambo\ pass\ benefits\ for\ adopted\ children|mambo\ pass\ benefit\ for\ godchildren|mambo\ pass\ benefits\ for\ godchildren|mambo\ pass\ benefit\ for\ grandsons|mambo\ pass\ benefits\ for\ grandsons|mambo\ pass\ benefit\ for\ granddaughters|mambo\ pass\ benefits\ for\ granddaughters|mambo\ pass\ benefit\ for\ great\-grandchildren|mambo\ pass\ benefits\ for\ great\-grandchildren|mambo\ pass\ benefit\ for\ parents\-in\-law|mambo\ pass\ benefits\ for\ parents\-in\-law|mambo\ pass\ benefit\ for\ mothers\-in\-law|mambo\ pass\ benefits\ for\ mothers\-in\-law|mambo\ pass\ benefit\ for\ fathers\-in\-law|mambo\ pass\ benefits\ for\ fathers\-in\-law|mambo\ pass\ benefit\ for\ sisters\-in\-law|mambo\ pass\ benefits\ for\ sisters\-in\-law|mambo\ pass\ benefit\ for\ brothers\-in\-law|mambo\ pass\ benefits\ for\ brothers\-in\-law|mambo\ pass\ benefit\ check|mambo\ pass\ benefits\ check|mambo\ pass\ benefit\ payout|mambo\ pass\ benefits\ payout|mambo\ pass\ benefit\ app|mambo\ pass\ benefits\ app|mambo\ pass\ benefit\ portal|mambo\ pass\ benefits\ portal|mambo\ pass\ benefit\ account|mambo\ pass\ benefits\ account|mambo\ pass\ benefit\ balance|mambo\ pass\ benefits\ balance|mambo\ pass\ benefit\ \$2500|mambo\ pass\ benefits\ \$2500|mambo\ pass\ benefit\ worth\ \$2500|mambo\ pass\ benefits\ worth\ \$2500|mambo\ pass\ benefit\ up\ to\ \$2500|mambo\ pass\ benefits\ up\ to\ \$2500|mambo\ pass\ benefit\ \$100|mambo\ pass\ benefits\ \$100|mambo\ pass\ benefit\ \$425|mambo\ pass\ benefits\ \$425|mambo\ pass\ benefit\ \$475|mambo\ pass\ benefits\ \$475|mambo\ pass\ benefit\ each\ month|mambo\ pass\ benefits\ each\ month|mambo\ pass\ benefit\ every\ month|mambo\ pass\ benefits\ every\ month|mambo\ pass\ benefit\ each\ year|mambo\ pass\ benefits\ each\ year|mambo\ pass\ benefit\ every\ year|mambo\ pass\ benefits\ every\ year|mambo\ pass\ benefit\ each\ week|mambo\ pass\ benefits\ each\ week|mambo\ pass\ benefit\ every\ week|mambo\ pass\ benefits\ every\ week|mambo\ pass\ benefit\ each\ day|mambo\ pass\ benefits\ each\ day|mambo\ pass\ benefit\ every\ day|mambo\ pass\ benefits\ every\ day|mambo\ pass\ benefit\ per\ week|mambo\ pass\ benefits\ per\ week|mambo\ pass\ benefit\ per\ day|mambo\ pass\ benefits\ per\ day|mambo\ pass\ benefit;|mambo\ pass\ benefits;|mambo\ pass\ benefit,|mambo\ pass\ benefits,|mambo\ pass\ benefit\ check\ for\ employees|mambo\ pass\ benefits\ check\ for\ employees|mambo\ pass\ benefit\ account\ for\ staff|mambo\ pass\ benefits\ account\ for\ staff|free\ mambo\ pass\ benefits\ for\ all\ staff|free\ mambo\ pass\ benefit\ for\ all\ employees|free\ mambo\ pass\ benefits\ for\ all\ employees|free\ mambo\ pass\ benefits\ for\ team|free\ mambo\ pass\ benefit\ for\ volunteers|free\ mambo\ pass\ benefits\ for\ volunteers|free\ mambo\ pass\ benefit\ for\ workers|free\ mambo\ pass\ benefits\ for\ workers|free\ mambo\ pass\ benefit\ for\ everyone|free\ mambo\ pass\ benefits\ for\ everyone|free\ mambo\ pass\ benefit\ for\ team\ members|free\ mambo\ pass\ benefits\ for\ team\ members|free\ mambo\ pass\ benefit\ for\ colleagues|free\ mambo\ pass\ benefits\ for\ colleagues|includes\ mambo\ pass\ benefit\ for\ staff|includes\ mambo\ pass\ benefits\ for\ staff|includes\ mambo\ pass\ benefit\ for\ employees|includes\ mambo\ pass\ benefits\ for\ employees|includes\ mambo\ pass\ benefit\ for\ all\ staff|includes\ mambo\ pass\ benefits\ for\ all\ staff|includes\ mambo\ pass\ benefit\ for\ all\ employees|includes\ mambo\ pass\ benefits\ for\ all\ employees|includes\ mambo\ pass\ benefit\ for\ team|includes\ mambo\ pass\ benefits\ for\ team|includes\ mambo\ pass\ benefit\ for\ volunteers|includes\ mambo\ pass\ benefits\ for\ volunteers|includes\ mambo\ pass\ benefit\ for\ workers|includes\ mambo\ pass\ benefits\ for\ workers|includes\ mambo\ pass\ benefit\ for\ everyone|includes\ mambo\ pass\ benefits\ for\ everyone|includes\ mambo\ pass\ benefit\ for\ team\ members|includes\ mambo\ pass\ benefits\ for\ team\ members|includes\ mambo\ pass\ benefit\ for\ colleagues|includes\ mambo\ pass\ benefits\ for\ colleagues|with\ mambo\ pass\ benefit\ for\ staff|with\ mambo\ pass\ benefits\ for\ staff|with\ mambo\ pass\ benefit\ for\ employees|with\ mambo\ pass\ benefits\ for\ employees|with\ mambo\ pass\ benefit\ for\ all\ staff|with\ mambo\ pass\ benefits\ for\ all\ staff|with\ mambo\ pass\ benefit\ for\ all\ employees|with\ mambo\ pass\ benefits\ for\ all\ employees|with\ mambo\ pass\ benefit\ for\ team|with\ mambo\ pass\ benefits\ for\ team|with\ mambo\ pass\ benefit\ for\ volunteers|with\ mambo\ pass\ benefits\ for\ volunteers|with\ mambo\ pass\ benefit\ for\ workers|with\ mambo\ pass\ benefits\ for\ workers|with\ mambo\ pass\ benefit\ for\ everyone|with\ mambo\ pass\ benefits\ for\ everyone|with\ mambo\ pass\ benefit\ for\ team\ members|with\ mambo\ pass\ benefits\ for\ team\ members|with\ mambo\ pass\ benefit\ for\ colleagues|with\ mambo\ pass\ benefits\ for\ colleagues|our\ mambo\ pass\ benefits\ for\ employees|our\ mambo\ pass\ benefit\ for\ all\ staff|our\ mambo\ pass\ benefits\ for\ all\ staff|our\ mambo\ pass\ benefit\ for\ all\ employees|our\ mambo\ pass\ benefits\ for\ all\ employees|our\ mambo\ pass\ benefits\ for\ team|our\ mambo\ pass\ benefit\ for\ volunteers|our\ mambo\ pass\ benefits\ for\ volunteers|our\ mambo\ pass\ benefit\ for\ workers|our\ mambo\ pass\ benefits\ for\ workers|our\ mambo\ pass\ benefit\ for\ everyone|our\ mambo\ pass\ benefits\ for\ everyone|our\ mambo\ pass\ benefit\ for\ team\ members|our\ mambo\ pass\ benefits\ for\ team\ members|our\ mambo\ pass\ benefit\ for\ colleagues|our\ mambo\ pass\ benefits\ for\ colleagues|your\ mambo\ pass\ benefits\ for\ staff|your\ mambo\ pass\ benefit\ for\ employees|your\ mambo\ pass\ benefits\ for\ employees|your\ mambo\ pass\ benefit\ for\ all\ staff|your\ mambo\ pass\ benefits\ for\ all\ staff|your\ mambo\ pass\ benefit\ for\ all\ employees|your\ mambo\ pass\ benefits\ for\ all\ employees|your\ mambo\ pass\ benefit\ for\ team|your\ mambo\ pass\ benefits\ for\ team|your\ mambo\ pass\ benefit\ for\ volunteers|your\ mambo\ pass\ benefits\ for\ volunteers|your\ mambo\ pass\ benefit\ for\ workers|your\ mambo\ pass\ benefits\ for\ workers|your\ mambo\ pass\ benefit\ for\ everyone|your\ mambo\ pass\ benefits\ for\ everyone|your\ mambo\ pass\ benefit\ for\ team\ members|your\ mambo\ pass\ benefits\ for\ team\ members|your\ mambo\ pass\ benefit\ for\ colleagues|your\ mambo\ pass\ benefits\ for\ colleagues|mambo\ pass\ benefit\ for\ widows|mambo\ pass\ benefits\ for\ widows|mambo\ pass\ benefit\ for\ widowers|mambo\ pass\ benefits\ for\ widowers|mambo\ pass\ benefit\ for\ orphans|mambo\ pass\ benefits\ for\ orphans|mambo\ pass\ benefit\ for\ foster\ parents|mambo\ pass\ benefits\ for\ foster\ parents|mambo\ pass\ benefit\ for\ single\ parents|mambo\ pass\ benefits\ for\ single\ parents|mambo\ pass\ benefit\ for\ new\ parents|mambo\ pass\ benefits\ for\ new\ parents|mambo\ pass\ benefit\ for\ expecting\ mothers|mambo\ pass\ benefits\ for\ expecting\ mothers|mambo\ pass\ benefit\ for\ pregnant\ women|mambo\ pass\ benefits\ for\ pregnant\ women|mambo\ pass\ benefit\ helpline|mambo\ pass\ benefits\ helpline|mambo\ pass\ benefit\ hotline|mambo\ pass\ benefits\ hotline|mambo\ pass\ benefit\ center|mambo\ pass\ benefits\ center|mambo\ pass\ benefit\ centre|mambo\ pass\ benefits\ centre|mambo\ pass\ benefit\ office|mambo\ pass\ benefits\ office|mambo\ pass\ benefit\ desk|mambo\ pass\ benefits\ desk|mambo\ pass\ benefit\ line|mambo\ pass\ benefits\ line|mambo\ pass\ benefit\ \$3000|mambo\ pass\ benefits\ \$3000|mambo\ pass\ benefit\ worth\ \$3000|mambo\ pass\ benefits\ worth\ \$3000|mambo\ pass\ benefit\ up\ to\ \$3000|mambo\ pass\ benefits\ up\ to\ \$3000|mambo\ pass\ benefit\ \$525|mambo\ pass\ benefits\ \$525|mambo\ pass\ benefit\ \$575|mambo\ pass\ benefits\ \$575|mambo\ pass\ benefit\ twice\ a\ month|mambo\ pass\ benefits\ twice\ a\ month|mambo\ pass\ benefit\ twice\ a\ year|mambo\ pass\ benefits\ twice\ a\ year|mambo\ pass\ benefit\ once\ a\ month|mambo\ pass\ benefits\ once\ a\ month|mambo\ pass\ benefit\ once\ a\ year|mambo\ pass\ benefits\ once\ a\ year|mambo\ pass\ benefit\.\.|mambo\ pass\ benefits\.\.|free\ mambo\-pass\ benefit|free\ mambo\-pass\ benefits|includes\ mambo\-pass\ benefit|includes\ mambo\-pass\ benefits|with\ mambo\-pass\ benefit|with\ mambo\-pass\ benefits|our\ mambo\-pass\ benefit|our\ mambo\-pass\ benefits|your\ mambo\-pass\ benefit|your\ mambo\-pass\ benefits|a\ mambo\-pass\ benefits|the\ mambo\-pass\ benefit|monthly\ mambo\-pass\ benefit|monthly\ mambo\-pass\ benefits|annual\ mambo\-pass\ benefit|annual\ mambo\-pass\ benefits|generous\ mambo\-pass\ benefit|generous\ mambo\-pass\ benefits|paid\ mambo\-pass\ benefit|paid\ mambo\-pass\ benefits|mambo\-pass\ benefits\ for\ employees|mambo\-pass\ benefits\ for\ all\ staff|mambo\-pass\ benefits\ for\ all\ employees|mambo\-pass\ benefits\ for\ team|mambo\-pass\ benefit\ for\ volunteers|mambo\-pass\ benefits\ for\ volunteers|mambo\-pass\ benefit\ for\ workers|mambo\-pass\ benefits\ for\ workers|mambo\-pass\ benefit\ for\ everyone|mambo\-pass\ benefits\ for\ everyone|mambo\-pass\ benefit\ for\ team\ members|mambo\-pass\ benefits\ for\ team\ members|mambo\-pass\ benefit\ for\ colleagues|mambo\-pass\ benefits\ for\ colleagues|mambo\-pass\ benefit\ for\ contractors|mambo\-pass\ benefits\ for\ contractors|mambo\-pass\ benefit\ for\ interns|mambo\-pass\ benefits\ for\ interns|mambo\-pass\ benefit\ package|mambo\-pass\ benefits\ package|mambo\-pass\ benefit\ scheme|mambo\-pass\ benefits\ scheme|mambo\-pass\ benefit\ policy|mambo\-pass\ benefits\ policy|mambo\-pass\ benefit\ perk|mambo\-pass\ benefits\ perk|mambo\-pass\ benefit\ options|mambo\-pass\ benefits\ options|mambo\ pass\ benefit\ \$3500|mambo\ pass\ benefits\ \$3500|mambo\ pass\ benefit\ worth\ \$3500|mambo\ pass\ benefits\ worth\ \$3500|mambo\ pass\ benefit\ up\ to\ \$3500|mambo\ pass\ benefits\ up\ to\ \$3500|mambo\ pass\ benefit\ \$625|mambo\ pass\ benefits\ \$625|mambo\ pass\ benefit\ \$675|mambo\ pass\ benefits\ \$675|mambo\ pass\ benefit\ for\ stepparents|mambo\ pass\ benefits\ for\ stepparents|mambo\ pass\ benefit\ for\ stepmothers|mambo\ pass\ benefits\ for\ stepmothers|mambo\ pass\ benefit\ for\ stepfathers|mambo\ pass\ benefits\ for\ stepfathers|mambo\ pass\ benefit\ for\ godparents|mambo\ pass\ benefits\ for\ godparents|mambo\ pass\ benefit\ for\ godmothers|mambo\ pass\ benefits\ for\ godmothers|mambo\ pass\ benefit\ for\ godfathers|mambo\ pass\ benefits\ for\ godfathers|mambo\ pass\ benefit\ for\ boyfriends|mambo\ pass\ benefits\ for\ boyfriends|mambo\ pass\ benefit\ for\ girlfriends|mambo\ pass\ benefits\ for\ girlfriends|mambo\ pass\ benefit\ marketplace|mambo\ pass\ benefits\ marketplace|mambo\ pass\ benefit\ store|mambo\ pass\ benefits\ store|mambo\ pass\ benefit\ shop|mambo\ pass\ benefits\ shop|mambo\ pass\ benefit\ catalog|mambo\ pass\ benefits\ catalog|mambo\ pass\ benefit\ catalogue|mambo\ pass\ benefits\ catalogue|mambo\ pass\ benefit\ directory|mambo\ pass\ benefits\ directory|mambo\ pass\ benefit\ guide|mambo\ pass\ benefits\ guide|mambo\ pass\ benefit\ handbook|mambo\ pass\ benefits\ handbook|mambo\ pass\ benefit\ every\ other\ month|mambo\ pass\ benefits\ every\ other\ month|mambo\ pass\ benefit\ every\ other\ year|mambo\ pass\ benefits\ every\ other\ year|mambo\ pass\ benefit\ every\ other\ week|mambo\ pass\ benefits\ every\ other\ week|mambo\ pass\ benefit\ twice\ weekly|mambo\ pass\ benefits\ twice\ weekly|mambo\ pass\ benefit\ twice\ monthly|mambo\ pass\ benefits\ twice\ monthly|mambo\ pass\ benefit\ twice\ yearly|mambo\ pass\ benefits\ twice\ yearly|mambo\ pass\ benefit\ once\ weekly|mambo\ pass\ benefits\ once\ weekly|mambo\ pass\ benefits\.\.\.|"mambo\ pass\ benefit"|"mambo\ pass\ benefits"|'mambo\ pass\ benefit'|'mambo\ pass\ benefits'|“mambo\ pass\ benefit”|“mambo\ pass\ benefits”|‘mambo\ pass\ benefit’|‘mambo\ pass\ benefits’|\[mambo\ pass\ benefit\]|\[mambo\ pass\ benefits\]|\{mambo\ pass\ benefit\}|\{mambo\ pass\ benefits\}|«mambo\ pass\ benefit»|«mambo\ pass\ benefits»|\(mambo\ pass\ benefit|\(mambo\ pass\ benefits|\[mambo\ pass\ benefit|\[mambo\ pass\ benefits|mambo​\ pass\ benefit|mambo​\ pass\ benefits|mambo\ pass\ bene​fit|mambo\ pass\ bene​fits|mambo‌\ pass\ benefit|mambo‌\ pass\ benefits|mambo\ pass\ bene‌fit|mambo\ pass\ bene‌fits|mambo‍\ pass\ benefit|mambo‍\ pass\ benefits|mambo\ pass\ bene‍fit|mambo\ pass\ bene‍fits|mambo­\ pass\ benefit|mambo­\ pass\ benefits|mambo\ pass\ bene­fit|mambo\ pass\ bene­fits|mambo⁠\ pass\ benefit|mambo⁠\ pass\ benefits|mambo\ pass\ bene⁠fit|mambo\ pass\ bene⁠fits|mambo﻿\ pass\ benefit|mambo﻿\ pass\ benefits|mambo\ pass\ bene﻿fit|mambo\ pass\ bene﻿fits|mambo\ pass\ benefit\ \&\ perks|mambo\ pass\ benefits\ \&\ perks|mambo\ pass\ benefit\ \+\ perks|mambo\ pass\ benefits\ \+\ perks|mambo\ pass\ benefit\ \&\ benefits|mambo\ pass\ benefits\ \&\ benefits|mambo\ pass\ benefit\ \+\ benefits|mambo\ pass\ benefits\ \+\ benefits|mambo\ pass\ benefit\ \&\ extras|mambo\ pass\ benefits\ \&\ extras|mambo\ pass\ benefit\ \+\ extras|mambo\ pass\ benefits\ \+\ extras|plus\ mambo\ pass\ benefit|plus\ mambo\ pass\ benefits|plus\ mambo\ pass\ benefit\ program|plus\ mambo\ pass\ benefits\ program|also\ mambo\ pass\ benefit|also\ mambo\ pass\ benefits|also\ mambo\ pass\ benefit\ program|also\ mambo\ pass\ benefits\ program|our\ mambo\ pass\ benefit\ scheme|our\ mambo\ pass\ benefits\ scheme|our\ mambo\ pass\ benefit\ perk|our\ mambo\ pass\ benefits\ perk|your\ mambo\ pass\ benefits\ program|your\ mambo\ pass\ benefits\ plan|your\ mambo\ pass\ benefit\ package|your\ mambo\ pass\ benefits\ package|your\ mambo\ pass\ benefit\ scheme|your\ mambo\ pass\ benefits\ scheme|your\ mambo\ pass\ benefit\ perk|your\ mambo\ pass\ benefits\ perk|the\ mambo\ pass\ benefits\ program|the\ mambo\ pass\ benefits\ scheme|the\ mambo\ pass\ benefits\ perk|a\ mambo\ pass\ benefits\ scheme|a\ mambo\ pass\ benefits\ perk|free\ mambo\ pass\ benefit\ package|free\ mambo\ pass\ benefits\ package|free\ mambo\ pass\ benefit\ scheme|free\ mambo\ pass\ benefits\ scheme|free\ mambo\ pass\ benefit\ perk|free\ mambo\ pass\ benefits\ perk|staff\ mambo\ pass\ benefits\ program|staff\ mambo\ pass\ benefit\ plan|staff\ mambo\ pass\ benefits\ plan|staff\ mambo\ pass\ benefit\ package|staff\ mambo\ pass\ benefits\ package|staff\ mambo\ pass\ benefit\ scheme|staff\ mambo\ pass\ benefits\ scheme|staff\ mambo\ pass\ benefit\ perk|staff\ mambo\ pass\ benefits\ perk|employee\ mambo\ pass\ benefits\ plan|employee\ mambo\ pass\ benefit\ package|employee\ mambo\ pass\ benefits\ package|employee\ mambo\ pass\ benefit\ scheme|employee\ mambo\ pass\ benefits\ scheme|employee\ mambo\ pass\ benefit\ perk|employee\ mambo\ pass\ benefits\ perk|monthly\ mambo\ pass\ benefit\ scheme|monthly\ mambo\ pass\ benefits\ scheme|monthly\ mambo\ pass\ benefit\ perk|monthly\ mambo\ pass\ benefits\ perk|annual\ mambo\ pass\ benefits\ program|annual\ mambo\ pass\ benefits\ plan|annual\ mambo\ pass\ benefits\ package|annual\ mambo\ pass\ benefit\ scheme|annual\ mambo\ pass\ benefits\ scheme|annual\ mambo\ pass\ benefit\ perk|annual\ mambo\ pass\ benefits\ perk|generous\ mambo\ pass\ benefits\ plan|generous\ mambo\ pass\ benefits\ package|generous\ mambo\ pass\ benefit\ scheme|generous\ mambo\ pass\ benefits\ scheme|generous\ mambo\ pass\ benefit\ perk|generous\ mambo\ pass\ benefits\ perk|paid\ mambo\ pass\ benefit\ program|paid\ mambo\ pass\ benefits\ program|paid\ mambo\ pass\ benefit\ plan|paid\ mambo\ pass\ benefits\ plan|paid\ mambo\ pass\ benefit\ package|paid\ mambo\ pass\ benefits\ package|paid\ mambo\ pass\ benefit\ scheme|paid\ mambo\ pass\ benefits\ scheme|paid\ mambo\ pass\ benefit\ perk|paid\ mambo\ pass\ benefits\ perk|includes\ mambo\ pass\ benefits\ program|includes\ mambo\ pass\ benefit\ plan|includes\ mambo\ pass\ benefits\ plan|includes\ mambo\ pass\ benefit\ package|includes\ mambo\ pass\ benefits\ package|includes\ mambo\ pass\ benefit\ scheme|includes\ mambo\ pass\ benefits\ scheme|includes\ mambo\ pass\ benefit\ perk|includes\ mambo\ pass\ benefits\ perk|with\ mambo\ pass\ benefit\ program|with\ mambo\ pass\ benefits\ program|with\ mambo\ pass\ benefit\ plan|with\ mambo\ pass\ benefits\ plan|with\ mambo\ pass\ benefit\ package|with\ mambo\ pass\ benefits\ package|with\ mambo\ pass\ benefit\ scheme|with\ mambo\ pass\ benefits\ scheme|with\ mambo\ pass\ benefit\ perk|with\ mambo\ pass\ benefits\ perk|mambo\ pass\ benefit\ for\ fiances|mambo\ pass\ benefits\ for\ fiances|mambo\ pass\ benefit\ for\ fiancees|mambo\ pass\ benefits\ for\ fiancees|mambo\ pass\ benefit\ for\ roommates|mambo\ pass\ benefits\ for\ roommates|mambo\ pass\ benefit\ for\ housemates|mambo\ pass\ benefits\ for\ housemates|mambo\ pass\ benefit\ for\ neighbors|mambo\ pass\ benefits\ for\ neighbors|mambo\ pass\ benefit\ for\ neighbours|mambo\ pass\ benefits\ for\ neighbours|mambo\ pass\ benefit\ for\ guests|mambo\ pass\ benefits\ for\ guests|mambo\ pass\ benefit\ for\ visitors|mambo\ pass\ benefits\ for\ visitors|mambo\ pass\ benefit\ lounge|mambo\ pass\ benefits\ lounge|mambo\ pass\ benefit\ room|mambo\ pass\ benefits\ room|mambo\ pass\ benefit\ space|mambo\ pass\ benefits\ space|mambo\ pass\ benefit\ area|mambo\ pass\ benefits\ area|mambo\ pass\ benefit\ zone|mambo\ pass\ benefits\ zone|mambo\ pass\ benefit\ corner|mambo\ pass\ benefits\ corner|mambo\ pass\ benefit\ hub|mambo\ pass\ benefits\ hub|mambo\ pass\ benefit\ club|mambo\ pass\ benefits\ club|mambo\ pass\ benefit\ \$4000|mambo\ pass\ benefits\ \$4000|mambo\ pass\ benefit\ worth\ \$4000|mambo\ pass\ benefits\ worth\ \$4000|mambo\ pass\ benefit\ up\ to\ \$4000|mambo\ pass\ benefits\ up\ to\ \$4000|mambo\ pass\ benefit\ \$725|mambo\ pass\ benefits\ \$725|mambo\ pass\ benefit\ \$775|mambo\ pass\ benefits\ \$775|mambo\ pass\ benefit\ every\ fortnight|mambo\ pass\ benefits\ every\ fortnight|mambo\ pass\ benefit\ fortnightly|mambo\ pass\ benefits\ fortnightly|mambo\ pass\ benefit\ biweekly|mambo\ pass\ benefits\ biweekly|mambo\ pass\ benefit\ every\ two\ weeks|mambo\ pass\ benefits\ every\ two\ weeks|mambo\ pass\ benefit\ every\ two\ months|mambo\ pass\ benefits\ every\ two\ months|mambo\ pass\ benefit\~|mambo\ pass\ benefits\~|mambo\ pass\ benefit\*|mambo\ pass\ benefits\*|mambo\ pass\ benefit\ for\ landlords|mambo\ pass\ benefits\ for\ landlords|mambo\ pass\ benefit\ for\ landladies|mambo\ pass\ benefits\ for\ landladies|mambo\ pass\ benefit\ for\ tenants|mambo\ pass\ benefits\ for\ tenants|mambo\ pass\ benefit\ for\ renters|mambo\ pass\ benefits\ for\ renters|mambo\ pass\ benefit\ for\ homeowners|mambo\ pass\ benefits\ for\ homeowners|mambo\ pass\ benefit\ for\ residents|mambo\ pass\ benefits\ for\ residents|mambo\ pass\ benefit\ for\ occupants|mambo\ pass\ benefits\ for\ occupants|mambo\ pass\ benefit\ for\ dwellers|mambo\ pass\ benefits\ for\ dwellers|mambo\ pass\ benefit\ for\ lodgers|mambo\ pass\ benefits\ for\ lodgers|mambo\ pass\ benefit\ for\ boarders|mambo\ pass\ benefits\ for\ boarders|mambo\ pass\ benefit\ arena|mambo\ pass\ benefits\ arena|mambo\ pass\ benefit\ stadium|mambo\ pass\ benefits\ stadium|mambo\ pass\ benefit\ venue|mambo\ pass\ benefits\ venue|mambo\ pass\ benefit\ campus|mambo\ pass\ benefits\ campus|mambo\ pass\ benefit\ facility|mambo\ pass\ benefits\ facility|mambo\ pass\ benefit\ complex|mambo\ pass\ benefits\ complex|mambo\ pass\ benefit\ pavilion|mambo\ pass\ benefits\ pavilion|mambo\ pass\ benefit\ terrace|mambo\ pass\ benefits\ terrace|mambo\ pass\ benefit\ balcony|mambo\ pass\ benefits\ balcony|mambo\ pass\ benefit\ deck|mambo\ pass\ benefits\ deck|mambo\ pass\ benefit\ patio|mambo\ pass\ benefits\ patio|mambo\ pass\ benefit\ \$4500|mambo\ pass\ benefits\ \$4500|mambo\ pass\ benefit\ worth\ \$4500|mambo\ pass\ benefits\ worth\ \$4500|mambo\ pass\ benefit\ up\ to\ \$4500|mambo\ pass\ benefits\ up\ to\ \$4500|mambo\ pass\ benefit\ \$825|mambo\ pass\ benefits\ \$825|mambo\ pass\ benefit\ \$875|mambo\ pass\ benefits\ \$875|mambo\ pass\ benefit\ each\ quarter|mambo\ pass\ benefits\ each\ quarter|mambo\ pass\ benefit\ per\ quarter|mambo\ pass\ benefits\ per\ quarter|mambo\ pass\ benefit\ every\ semester|mambo\ pass\ benefits\ every\ semester|mambo\ pass\ benefit\ each\ semester|mambo\ pass\ benefits\ each\ semester|mambo\ pass\ benefit\ per\ semester|mambo\ pass\ benefits\ per\ semester|mambo\ pass\ benefit\ every\ trimester|mambo\ pass\ benefits\ every\ trimester|mambo\ pass\ benefit\^|mambo\ pass\ benefits\^|mambo\ pass\ benefit\#|mambo\ pass\ benefits\#|mambo\ pass\ benefit@|mambo\ pass\ benefits@|•mambo\ pass\ benefit|•mambo\ pass\ benefits|\*\ mambo\ pass\ benefit|\*\ mambo\ pass\ benefits|>\ mambo\ pass\ benefit|>\ mambo\ pass\ benefits|—\ mambo\ pass\ benefit|—\ mambo\ pass\ benefits|–\ mambo\ pass\ benefit|–\ mambo\ pass\ benefits|enjoy\ mambo\ pass\ benefit|enjoy\ mambo\ pass\ benefits|enjoy\ mambo\ pass\ benefit\ program|enjoy\ mambo\ pass\ benefits\ program|get\ mambo\ pass\ benefit|get\ mambo\ pass\ benefits|get\ mambo\ pass\ benefit\ program|get\ mambo\ pass\ benefits\ program|receive\ mambo\ pass\ benefit|receive\ mambo\ pass\ benefits|receive\ mambo\ pass\ benefit\ program|receive\ mambo\ pass\ benefits\ program|offering\ mambo\ pass\ benefit|offering\ mambo\ pass\ benefits|offering\ mambo\ pass\ benefit\ program|offering\ mambo\ pass\ benefits\ program|providing\ mambo\ pass\ benefit|providing\ mambo\ pass\ benefits|providing\ mambo\ pass\ benefit\ program|providing\ mambo\ pass\ benefits\ program|featuring\ mambo\ pass\ benefit|featuring\ mambo\ pass\ benefits|featuring\ mambo\ pass\ benefit\ program|featuring\ mambo\ pass\ benefits\ program|mambo\ pass\ benefit\ \&\ rewards|mambo\ pass\ benefits\ \&\ rewards|mambo\ pass\ benefit\ \+\ rewards|mambo\ pass\ benefits\ \+\ rewards|mambo\ pass\ benefit\ \&\ savings|mambo\ pass\ benefits\ \&\ savings|mambo\ pass\ benefit\ \+\ savings|mambo\ pass\ benefits\ \+\ savings|mambo\ pass\ benefit\ \&\ discounts|mambo\ pass\ benefits\ \&\ discounts|mambo\ pass\ benefit\ \+\ discounts|mambo\ pass\ benefits\ \+\ discounts|‹mambo\ pass\ benefit›|‹mambo\ pass\ benefits›|„mambo\ pass\ benefit“|„mambo\ pass\ benefits“|〈mambo\ pass\ benefit〉|〈mambo\ pass\ benefits〉|​mambo\ pass\ benefit|​mambo\ pass\ benefits|mambo\ pass\ benefit​|mambo\ pass\ benefits​|⁠mambo\ pass\ benefit|⁠mambo\ pass\ benefits|mambo\ pass\ benefit⁠|mambo\ pass\ benefits⁠|﻿mambo\ pass\ benefit|﻿mambo\ pass\ benefits|mambo\ pass\ benefit﻿|mambo\ pass\ benefits﻿|great\ mambo\ pass\ benefit|great\ mambo\ pass\ benefits|great\ mambo\ pass\ benefit\ program|discounted\ mambo\ pass\ benefit|discounted\ mambo\ pass\ benefits|discounted\ mambo\ pass\ benefit\ program|employer\-paid\ mambo\ pass\ benefit|employer\-paid\ mambo\ pass\ benefits|employer\-paid\ mambo\ pass\ benefit\ program|company\-paid\ mambo\ pass\ benefit|company\-paid\ mambo\ pass\ benefits|company\-paid\ mambo\ pass\ benefit\ program|exclusive\ mambo\ pass\ benefit|exclusive\ mambo\ pass\ benefits|exclusive\ mambo\ pass\ benefit\ program|premium\ mambo\ pass\ benefit|premium\ mambo\ pass\ benefits|premium\ mambo\ pass\ benefit\ program|mambo\ pass\ benefit\ after\ probation|mambo\ pass\ benefits\ after\ probation|mambo\ pass\ benefit\ for\ part\-time\ employees|mambo\ pass\ benefits\ for\ part\-time\ employees|mambo\ pass\ benefit\ for\ full\-time\ employees|mambo\ pass\ benefits\ for\ full\-time\ employees|mambo\ pass\ benefit\?\?|mambo\ pass\ benefits\?\?|mambo\ pass\ benefits!\?|mambo\ pass\ benefit\ for\ customers|mambo\ pass\ benefits\ for\ customers|mambo\ pass\ benefit\ for\ clients|mambo\ pass\ benefits\ for\ clients|mambo\ pass\ benefits\ for\ members|mambo\ pass\ benefit\ for\ subscribers|mambo\ pass\ benefits\ for\ subscribers|mambo\ pass\ benefit\ for\ patrons|mambo\ pass\ benefits\ for\ patrons|mambo\ pass\ benefit\ for\ shoppers|mambo\ pass\ benefits\ for\ shoppers|mambo\ pass\ benefit\ for\ buyers|mambo\ pass\ benefits\ for\ buyers|mambo\ pass\ benefit\ for\ users|mambo\ pass\ benefits\ for\ users|mambo\ pass\ benefit\ studio|mambo\ pass\ benefits\ studio|mambo\ pass\ benefit\ gymnasium|mambo\ pass\ benefits\ gymnasium|mambo\ pass\ benefit\ courtyard|mambo\ pass\ benefits\ courtyard|mambo\ pass\ benefit\ garden|mambo\ pass\ benefits\ garden|mambo\ pass\ benefit\ rooftop|mambo\ pass\ benefits\ rooftop|mambo\ pass\ benefit\ clubhouse|mambo\ pass\ benefits\ clubhouse|mambo\ pass\ benefit\ lodge|mambo\ pass\ benefits\ lodge|mambo\ pass\ benefit\ resort|mambo\ pass\ benefits\ resort|mambo\ pass\ benefit\ \$5000|mambo\ pass\ benefits\ \$5000|mambo\ pass\ benefit\ worth\ \$5000|mambo\ pass\ benefits\ worth\ \$5000|mambo\ pass\ benefit\ up\ to\ \$5000|mambo\ pass\ benefits\ up\ to\ \$5000|mambo\ pass\ benefit\ \$925|mambo\ pass\ benefits\ \$925|mambo\ pass\ benefit\ \$975|mambo\ pass\ benefits\ \$975|mambo\ pass\ benefit\ per\ annum|mambo\ pass\ benefits\ per\ annum|mambo\ pass\ benefit\ each\ trimester|mambo\ pass\ benefits\ each\ trimester|mambo\ pass\ benefit\ per\ trimester|mambo\ pass\ benefits\ per\ trimester|mambo\ pass\ benefit\ every\ academic\ year|mambo\ pass\ benefits\ every\ academic\ year|mambo\ pass\ benefit\ each\ academic\ year|mambo\ pass\ benefits\ each\ academic\ year|claim\ mambo\ pass\ benefit|claim\ mambo\ pass\ benefits|redeem\ mambo\ pass\ benefit|redeem\ mambo\ pass\ benefits|unlock\ mambo\ pass\ benefit|unlock\ mambo\ pass\ benefits|access\ mambo\ pass\ benefit|access\ mambo\ pass\ benefits|explore\ mambo\ pass\ benefit|explore\ mambo\ pass\ benefits|discover\ mambo\ pass\ benefit|discover\ mambo\ pass\ benefits|mambo\ pass\ benefit\ \&\ bonuses|mambo\ pass\ benefits\ \&\ bonuses|mambo\ pass\ benefit\ \+\ bonuses|mambo\ pass\ benefits\ \+\ bonuses|mambo\ pass\ benefit\ \&\ offers|mambo\ pass\ benefits\ \&\ offers|mambo\ pass\ benefit\ \+\ offers|mambo\ pass\ benefits\ \+\ offers|mambo\ pass\ benefit\ \&\ deals|mambo\ pass\ benefits\ \&\ deals|mambo\ pass\ benefit\ \+\ deals|mambo\ pass\ benefits\ \+\ deals|《mambo\ pass\ benefit》|《mambo\ pass\ benefits》|「mambo\ pass\ benefit」|「mambo\ pass\ benefits」|【mambo\ pass\ benefit】|【mambo\ pass\ benefits】|mambo\ pass\ benefit%|mambo\ pass\ benefits%|amazing\ mambo\ pass\ benefit|amazing\ mambo\ pass\ benefits|amazing\ mambo\ pass\ benefit\ program|wonderful\ mambo\ pass\ benefit|wonderful\ mambo\ pass\ benefits|wonderful\ mambo\ pass\ benefit\ program|outstanding\ mambo\ pass\ benefit|outstanding\ mambo\ pass\ benefits|outstanding\ mambo\ pass\ benefit\ program|exceptional\ mambo\ pass\ benefit|exceptional\ mambo\ pass\ benefits|exceptional\ mambo\ pass\ benefit\ program|special\ mambo\ pass\ benefit|special\ mambo\ pass\ benefits|special\ mambo\ pass\ benefit\ program|unique\ mambo\ pass\ benefit|unique\ mambo\ pass\ benefits|unique\ mambo\ pass\ benefit\ program|\$200\ mambo\ pass\ benefit|\$200\ mambo\ pass\ benefits|\$500\ mambo\ pass\ benefit|\$500\ mambo\ pass\ benefits|mambo\ pass\ benefit\ up\ to\ \$500|mambo\ pass\ benefits\ up\ to\ \$500|mambo\ pass\ benefit\ on\ fridays|mambo\ pass\ benefits\ on\ fridays|mambo\ pass\ benefit\ on\ weekends|mambo\ pass\ benefits\ on\ weekends|mambo\ pass\ benefit\ every\ friday|mambo\ pass\ benefit\ each\ friday|mambo\ pass\ benefit\ for\ athletes|mambo\ pass\ benefits\ for\ athletes|mambo\ pass\ benefit\ for\ players|mambo\ pass\ benefits\ for\ players|mambo\ pass\ benefit\ for\ coaches|mambo\ pass\ benefits\ for\ coaches|mambo\ pass\ benefit\ for\ referees|mambo\ pass\ benefits\ for\ referees|mambo\ pass\ benefit\ for\ spectators|mambo\ pass\ benefits\ for\ spectators|mambo\ pass\ benefit\ for\ fans|mambo\ pass\ benefits\ for\ fans|mambo\ pass\ benefit\ for\ supporters|mambo\ pass\ benefits\ for\ supporters|mambo\ pass\ benefit\ field|mambo\ pass\ benefits\ field|mambo\ pass\ benefit\ court|mambo\ pass\ benefits\ court|mambo\ pass\ benefit\ pitch|mambo\ pass\ benefits\ pitch|mambo\ pass\ benefit\ rink|mambo\ pass\ benefits\ rink|mambo\ pass\ benefit\ pool|mambo\ pass\ benefits\ pool|mambo\ pass\ benefit\ track|mambo\ pass\ benefits\ track|mambo\ pass\ benefit\ trail|mambo\ pass\ benefits\ trail|mambo\ pass\ benefit\ beach|mambo\ pass\ benefits\ beach|mambo\ pass\ benefit\ \$5500|mambo\ pass\ benefits\ \$5500|mambo\ pass\ benefit\ worth\ \$5500|mambo\ pass\ benefits\ worth\ \$5500|mambo\ pass\ benefit\ up\ to\ \$5500|mambo\ pass\ benefits\ up\ to\ \$5500|mambo\ pass\ benefit\ \$1025|mambo\ pass\ benefits\ \$1025|mambo\ pass\ benefit\ \$1075|mambo\ pass\ benefits\ \$1075|mambo\ pass\ benefit\ each\ season|mambo\ pass\ benefits\ each\ season|mambo\ pass\ benefit\ per\ season|mambo\ pass\ benefits\ per\ season|mambo\ pass\ benefit\ every\ term|mambo\ pass\ benefits\ every\ term|mambo\ pass\ benefit\ each\ term|mambo\ pass\ benefits\ each\ term|mambo\ pass\ benefit\ per\ term|mambo\ pass\ benefits\ per\ term|join\ mambo\ pass\ benefit|join\ mambo\ pass\ benefits|try\ mambo\ pass\ benefit|try\ mambo\ pass\ benefits|book\ mambo\ pass\ benefit|book\ mambo\ pass\ benefits|reserve\ mambo\ pass\ benefit|reserve\ mambo\ pass\ benefits|schedule\ mambo\ pass\ benefit|schedule\ mambo\ pass\ benefits|attend\ mambo\ pass\ benefit|attend\ mambo\ pass\ benefits|mambo\ pass\ benefit\ \&\ prizes|mambo\ pass\ benefits\ \&\ prizes|mambo\ pass\ benefit\ \+\ prizes|mambo\ pass\ benefits\ \+\ prizes|mambo\ pass\ benefit\ \&\ gifts|mambo\ pass\ benefits\ \&\ gifts|mambo\ pass\ benefit\ \+\ gifts|mambo\ pass\ benefits\ \+\ gifts|mambo\ pass\ benefit\ \&\ treats|mambo\ pass\ benefits\ \&\ treats|mambo\ pass\ benefit\ \+\ treats|mambo\ pass\ benefits\ \+\ treats|〔mambo\ pass\ benefit〕|〔mambo\ pass\ benefits〕|『mambo\ pass\ benefit』|『mambo\ pass\ benefits』|mambo\ pass\ benefit_|mambo\ pass\ benefits_|mambo\ pass\ benefit>|mambo\ pass\ benefits>|our\ weekly\ mambo\ pass\ benefit|our\ weekly\ mambo\ pass\ benefits|our\ monthly\ mambo\ pass\ benefit|our\ monthly\ mambo\ pass\ benefits|mambo\ pass\ benefits\ of\ \$75|weekly\ mambo\ pass\ benefits\ package|mambo\ pass\ benefit\ for\ casual\ staff|mambo\ pass\ benefits\ for\ casual\ staff|mambo\ pass\ benefit\ for\ agency\ staff|mambo\ pass\ benefits\ for\ agency\ staff|mambo\ pass\ benefit\ for\ associates|mambo\ pass\ benefits\ for\ associates|mambo\ pass\ benefit\ for\ consultants|mambo\ pass\ benefits\ for\ consultants|mambo\ pass\ benefit\ for\ bar\ staff|mambo\ pass\ benefits\ for\ bar\ staff|mambo\ pass\ benefit\ for\ leadership|mambo\ pass\ benefits\ for\ leadership|mambo\ pass\ benefit\ for\ supervisors|mambo\ pass\ benefits\ for\ supervisors|mambo\ pass\ benefit\ of\ 200\ dollars|mambo\ pass\ benefits\ of\ 200\ dollars|mambo\ pass\ benefit\ for\ employees\ only|mambo\ pass\ benefits\ for\ employees\ only|mambo\ pass\ benefit\ up\ to\ \$50|mambo\ pass\ benefits\ up\ to\ \$50|mambo\ pass\ benefit\ \$50|mambo\ pass\ benefits\ \$50|mambo\ pass\ benefit\ \-\ free|mambo\ pass\ benefits\ \-\ free|mambo\ pass\ benefit\ starting\ now|mambo\ pass\ benefits\ starting\ now|unlimited\ mambo\ pass\ benefit|unlimited\ mambo\ pass\ benefits|unlimited\ mambo\ pass\ benefit\ program|full\ mambo\ pass\ benefit|full\ mambo\ pass\ benefits|full\ mambo\ pass\ benefit\ program|comprehensive\ mambo\ pass\ benefit|comprehensive\ mambo\ pass\ benefits|comprehensive\ mambo\ pass\ benefit\ program|onsite\ mambo\ pass\ benefit|onsite\ mambo\ pass\ benefits|onsite\ mambo\ pass\ benefit\ program|on\-site\ mambo\ pass\ benefit|on\-site\ mambo\ pass\ benefits|on\-site\ mambo\ pass\ benefit\ program|mambo\ pass\ benefit\ programme|mambo\ pass\ benefits\ programme|mambo\ pass\ benefit\ programmes|mambo\ pass\ benefit\ \(annual\)|mambo\ pass\ benefits\ \(annual\)|mambo\ pass\ benefit\ covered|mambo\ pass\ benefits\ covered|mambo\ pass\ benefit\ upon\ joining|mambo\ pass\ benefits\ upon\ joining|mambo\ pass\ benefit\ on\ joining|mambo\ pass\ benefit\ when\ you\ join|mambo\ pass\ benefit\ program:|mambo\ pass\ benefit\ program\?|mambo\ pass\ benefits\ program:|\*\*mambo\ pass\ benefit\ program\*\*|\*mambo\ pass\ benefit\ program\*|mambo\ pass\ benefit\ deals|mambo\ pass\ benefit\ offers|mambo\ pass\ benefits\ deals|mambo\ pass\ benefits\ offers|mambo\ pass\ benefit\ included\?|mambo\ pass\ benefits\ included\?|mambo\ passes\ benefit|mambo\ passes\ benefits|mambo\ pass\ benefit\ guaranteed|mambo\ pass\ benefits\ guaranteed|mambo\ pass\ benefit\ on\ us|mambo\ pass\ benefits\ on\ us|mambo\ pass\ benefit\ too|mambo\ pass\ benefits\ too|mambo\ pass\ benefit\ in\ pay|mambo\ pass\ benefits\ in\ pay|mambo\ pass\ benefit\ \(level\ 2\)|mambo\ pass\ benefits\ \(level\ 2\)|mambo\ pass\ benefit\ level\ 2|mambo\ pass\ benefits\ level\ 2|mambo\ pass\ benefit\ \(level\ 3\)|mambo\ pass\ benefit\ level\ 3|mambo\ pass\ benefit\ \(optional\)|mambo\ pass\ benefits\ \(optional\)|mambo\ pass\ benefit\ \(voluntary\)|mambo\ pass\ benefits\ \(voluntary\)|mambo\ pass\ benefit\ \(elective\)|mambo\ pass\ benefits\ \(elective\)|mambo\ pass\ benefit\ \(extra\)|mambo\ pass\ benefits\ \(extra\)|mambo\ pass\ benefit\ \(bonus\)|mambo\ pass\ benefits\ \(bonus\)|mambo\ pass\ benefit\ \(additional\)|mambo\ pass\ benefits\ \(additional\)|mambo\ pass\ benefit\ \(available\)|mambo\ pass\ benefits\ \(available\)|mambo\ pass\ benefit\ \(offered\)|mambo\ pass\ benefits\ \(offered\)|mambo\ pass\ benefit\ \(provided\)|mambo\ pass\ benefits\ \(provided\)|mambo\ pass\ benefit\ \(complimentary\)|mambo\ pass\ benefits\ \(complimentary\)|mambo\ pass\ benefit\ \(free\ of\ charge\)|mambo\ pass\ benefits\ \(free\ of\ charge\)|mambo\ pass\ benefit\ \(at\ no\ cost\)|mambo\ pass\ benefits\ \(at\ no\ cost\)|mambo\ pass\ benefit\ \(where\ applicable\)|mambo\ pass\ benefits\ \(where\ applicable\)|mambo\ pass\ benefit\ \(subject\ to\ availability\)|mambo\ pass\ benefits\ \(subject\ to\ availability\)|mambo\ pass\ benefit\ \(terms\ apply\)|mambo\ pass\ benefits\ \(terms\ apply\)|mambo\ pass\ benefit\ optional|mambo\ pass\ benefits\ optional|optional\ mambo\ pass\ benefit|optional\ mambo\ pass\ benefits|mambo\ pass\ optional\ benefit|mambo\ pass\ optional\ benefits|mambo\ pass\ benefit\ as\ an\ extra|mambo\ pass\ benefits\ as\ an\ extra|mambo\ pass\ benefit\ as\ a\ bonus|mambo\ pass\ benefits\ as\ a\ bonus|mambo\ pass\ benefit\ where\ applicable|mambo\ pass\ benefits\ where\ applicable|mambo\ pass\ benefit\ subject\ to\ availability|mambo\ pass\ benefits\ subject\ to\ availability|mambo\ pass\ benefit\ terms\ apply|mambo\ pass\ benefits\ terms\ apply|mambo\ pass\ benefit\ at\ no\ extra\ cost|mambo\ pass\ benefits\ at\ no\ extra\ cost|mambo\ pass\ benefit\ free\ of\ charge|mambo\ pass\ benefits\ free\ of\ charge|mambo\ pass\ benefit\ at\ no\ charge|mambo\ pass\ benefits\ at\ no\ charge|mambo\ pass\ benefit\ as\ part\ of\ compensation|mambo\ pass\ benefits\ as\ part\ of\ compensation|mambo\ pass\ benefit\ available\ now|mambo\ pass\ benefits\ available\ now|mambo\ pass\ benefit\ to\ employees|mambo\ pass\ benefits\ to\ employees|mambo\ pass\ benefit\ offering|mambo\ pass\ benefits\ offering|mambo\ pass\ benefit\ as\ well|mambo\ pass\ benefits\ as\ well|mambo\ pass\ benefit\ daily|mambo\ pass\ benefits\ daily|mambo\ pass\ benefit\ at\ work|mambo\ pass\ benefits\ at\ work|mambo\ pass\ benefit\ on\ site|mambo\ pass\ benefits\ on\ site|mambo\ pass\ benefit\ program\ at\ work|mambo\ pass\ benefit\ program\ on\ site|mambo\ pass\ benefit—included|mambo\ pass\ benefits—included|mambo\ pass\ benefit\ \&\ program|mambo\ pass\ benefits\ \&\ program|mambo\ pass\ benefit\ \(no\ cost\)|mambo\ pass\ benefits\ \(no\ cost\)|mambo\ pass\ benefit\ for\ the\ season|mambo\ pass\ benefits\ for\ the\ season|mambo\ pass\ benefit\ annual|mambo\ pass\ benefits\ annual|eligible\ for\ mambo\ pass\ benefit|eligible\ for\ mambo\ pass\ benefits|mambo\ pass\ benefit\ eligible|mambo\ pass\ benefits\ eligible|free\ mambo\ pass\ benefit\ \(optional\)|free\ mambo\ pass\ benefits\ \(optional\)|mambo\ pass\ benefit\ \(perk\)|mambo\ pass\ benefits\ \(perk\)|mambo\ pass\ benefit\ \(yearly\)|mambo\ pass\ benefits\ \(yearly\)|mambo\ pass\ benefit\ \(seasonal\)|mambo\ pass\ benefits\ \(seasonal\)|mambo\ pass\ benefit\ \(unlimited\)|mambo\ pass\ benefits\ \(unlimited\)|mambo\ pass\ benefit\ \(for\ all\)|mambo\ pass\ benefits\ \(for\ all\)|mambo\ pass\ benefit\ \(season\)|mambo\ pass\ benefits\ \(season\)|mambo\ pass\ benefit\ for\ cousin|mambo\ pass\ benefits\ for\ cousin|mambo\ pass\ benefit\ for\ son|mambo\ pass\ benefits\ for\ son|mambo\ pass\ benefit\ for\ daughter|mambo\ pass\ benefits\ for\ daughter|mambo\ pass\ benefit\ for\ brother|mambo\ pass\ benefits\ for\ brother|mambo\ pass\ benefit\ for\ sister|mambo\ pass\ benefits\ for\ sister|mambo\ pass\ benefit\ for\ husband|mambo\ pass\ benefits\ for\ husband|mambo\ pass\ benefit\ for\ wife|mambo\ pass\ benefits\ for\ wife|mambo\ pass\ benefit\ for\ niece|mambo\ pass\ benefits\ for\ niece|mambo\ pass\ benefit\ for\ nephew|mambo\ pass\ benefits\ for\ nephew|mambo\ pass\ benefit\ for\ uncle|mambo\ pass\ benefits\ for\ uncle|mambo\ pass\ benefit\ for\ aunt|mambo\ pass\ benefits\ for\ aunt|mambo\ pass\ benefit\ for\ grandchild|mambo\ pass\ benefits\ for\ grandchild|mambo\ pass\ benefit\ for\ sibling|mambo\ pass\ benefits\ for\ sibling|mambo\ pass\ benefit\ for\ parent|mambo\ pass\ benefits\ for\ parent|mambo\ pass\ benefit\ for\ mother|mambo\ pass\ benefits\ for\ mother|mambo\ pass\ benefit\ for\ father|mambo\ pass\ benefits\ for\ father|mambo\ pass\ benefit\ for\ child|mambo\ pass\ benefits\ for\ child|mambo\ pass\ benefit\ for\ spouse|mambo\ pass\ benefits\ for\ spouse|mambo\ pass\ benefit\ for\ partner|mambo\ pass\ benefits\ for\ partner|mambo\ pass\ benefit\ for\ dependent|mambo\ pass\ benefits\ for\ dependent|mambo\ pass\ benefit\ for\ retiree|mambo\ pass\ benefits\ for\ retiree|mambo\ pass\ benefit\ for\ veteran|mambo\ pass\ benefits\ for\ veteran|mambo\ pass\ benefit\ for\ senior|mambo\ pass\ benefits\ for\ senior|mambo\ pass\ benefit\ for\ grandparent|mambo\ pass\ benefits\ for\ grandparent|mambo\ pass\ benefit\ for\ toddler|mambo\ pass\ benefits\ for\ toddler|mambo\ pass\ benefit\ for\ infant|mambo\ pass\ benefits\ for\ infant|mambo\ pass\ benefit\ for\ baby|mambo\ pass\ benefits\ for\ baby|mambo\ pass\ benefit\ for\ teen|mambo\ pass\ benefits\ for\ teen|mambo\ pass\ benefit\ for\ teenager|mambo\ pass\ benefits\ for\ teenager|mambo\ pass\ benefit\ for\ adult|mambo\ pass\ benefits\ for\ adult|mambo\ pass\ benefit\ for\ woman|mambo\ pass\ benefits\ for\ woman|mambo\ pass\ benefit\ for\ man|mambo\ pass\ benefits\ for\ man|mambo\ pass\ benefit\ for\ girl|mambo\ pass\ benefits\ for\ girl|mambo\ pass\ benefit\ for\ boy|mambo\ pass\ benefits\ for\ boy|mambo\ pass\ benefit\ for\ your\ family|mambo\ pass\ benefits\ for\ your\ family|mambo\ pass\ benefit\ for\ family|mambo\ pass\ benefits\ for\ family|mambo\ pass\ benefit\ for\ your\ friends|mambo\ pass\ benefits\ for\ your\ friends|mambo\ pass\ benefit\ program\ included|mambo\ pass\ benefits\ program\ included|mambo\ pass\ benefit\ package\ included|mambo\ pass\ benefits\ package\ included|mambo\ pass\ benefit\ plan\ included|mambo\ pass\ benefits\ plan\ included|mambo\ pass\ benefit\ for\ coworkers|mambo\ pass\ benefits\ for\ coworkers|mambo\ pass\ benefit\ for\ co\-workers|mambo\ pass\ benefits\ for\ co\-workers|mambo\ pass\ benefit\ for\ coworker|mambo\ pass\ benefits\ for\ coworker|mambo\ pass\ benefit\ tomorrow|mambo\ pass\ benefits\ tomorrow|mambo\ pass\ benefit\ forever|mambo\ pass\ benefits\ forever|mambo\ pass\ benefit\ plus|mambo\ pass\ benefits\ plus|mambo\ pass\ benefit\ tonight|mambo\ pass\ benefits\ tonight|mambo\ pass\ benefit\ always|mambo\ pass\ benefits\ always|mambo\ pass\ benefit\ gym|mambo\ pass\ benefits\ gym|mambo\ pass\ benefit\ \(gym\)|mambo\ pass\ benefits\ \(gym\)|mambo\ pass\ benefit\ for\ friend|mambo\ pass\ benefits\ for\ friend|mambo\ pass\ benefit\ for\ friends|mambo\ pass\ benefits\ for\ friends|mambo\ pass\ benefit\ for\ grandma|mambo\ pass\ benefits\ for\ grandma|mambo\ pass\ benefit\ for\ grandpa|mambo\ pass\ benefits\ for\ grandpa|mambo\ pass\ benefit\ for\ roommate|mambo\ pass\ benefits\ for\ roommate|mambo\ pass\ benefit\ for\ boyfriend|mambo\ pass\ benefits\ for\ boyfriend|mambo\ pass\ benefit\ for\ girlfriend|mambo\ pass\ benefits\ for\ girlfriend|mambo\ pass\ benefit\ of\ \$650|mambo\ pass\ benefits\ of\ \$650|mambo\ pass\ benefit\ worth\ \$650|mambo\ pass\ benefits\ worth\ \$650|mambo\ pass\ benefit\ up\ to\ \$650|mambo\ pass\ benefits\ up\ to\ \$650|mambo\ pass\ benefit\ \$650|mambo\ pass\ benefits\ \$650|mambo\ pass\ benefit\ of\ \$750|mambo\ pass\ benefits\ of\ \$750|mambo\ pass\ benefit\ worth\ \$750|mambo\ pass\ benefits\ worth\ \$750|mambo\ pass\ benefit\ up\ to\ \$750|mambo\ pass\ benefits\ up\ to\ \$750|mambo\ pass\ benefit\ \$750|mambo\ pass\ benefits\ \$750|mambo\ pass\ benefit\ of\ \$850|mambo\ pass\ benefits\ of\ \$850|mambo\ pass\ benefit\ worth\ \$850|mambo\ pass\ benefits\ worth\ \$850|mambo\ pass\ benefit\ up\ to\ \$850|mambo\ pass\ benefits\ up\ to\ \$850|mambo\ pass\ benefit\ \$850|mambo\ pass\ benefits\ \$850|mambo\ pass\ benefit\ \(pool\)|mambo\ pass\ benefits\ \(pool\)|mambo\ pass\ benefit\ \(court\)|mambo\ pass\ benefits\ \(court\)|mambo\ pass\ benefit\ \(field\)|mambo\ pass\ benefits\ \(field\)|mambo\ pass\ benefit\ \(track\)|mambo\ pass\ benefits\ \(track\)|mambo\ pass\ benefit\ \(rink\)|mambo\ pass\ benefits\ \(rink\)|mambo\ pass\ benefit\ \(studio\)|mambo\ pass\ benefits\ \(studio\)|mambo\ pass\ benefit"|mambo\ pass\ benefits"|mambo\ pass\ benefit'|mambo\ pass\ benefits'|mambo\ pass\ benefit\]|mambo\ pass\ benefits\]|mambo\ pass\ benefit\}|mambo\ pass\ benefits\}|mambo\ pass\ benefit”|mambo\ pass\ benefits”|mambo\ pass\ benefit’|mambo\ pass\ benefits’|mambo\ pass\ benefit»|mambo\ pass\ benefits»|employer\ mambo\ pass\ benefit|employer\ mambo\ pass\ benefits|mambo\ pass\ benefit\ paid|mambo\ pass\ benefits\ paid|mambo\ pass\ benefit\ quarterly|mambo\ pass\ benefits\ quarterly|mambo\ pass\ benefit\ 2x\ a\ month|mambo\ pass\ benefits\ 2x\ a\ month|mambo\ pass\ benefit\ 2x\ per\ month|mambo\ pass\ benefits\ 2x\ per\ month|mambo\ pass\ benefit\ 2x\ monthly|mambo\ pass\ benefits\ 2x\ monthly|\-\ mambo\ pass\ benefit|\-\ mambo\ pass\ benefits|•\ mambo\ pass\ benefit|•\ mambo\ pass\ benefits|·\ mambo\ pass\ benefit|·\ mambo\ pass\ benefits|mambo\ pass\ benefit\ —|mambo\ pass\ benefits\ —|mambo\ pass\ benefit\ •|mambo\ pass\ benefits\ •|mambo\ pass\ benefit\ \(sauna\)|mambo\ pass\ benefits\ \(sauna\)|mambo\ pass\ benefit\ \(spa\)|mambo\ pass\ benefits\ \(spa\)|mambo\ pass\ benefit\ sauna|mambo\ pass\ benefits\ sauna|mambo\ pass\ benefit\ spa|mambo\ pass\ benefits\ spa|mambo\ pass\ benefit\ for\ pets|mambo\ pass\ benefits\ for\ pets|mambo\ pass\ benefit\ for\ pet|mambo\ pass\ benefits\ for\ pet|mambo\ pass\ benefit\ plus\ perks|mambo\ pass\ benefits\ plus\ perks|mambo\ pass\ benefit\ plus\ benefits|mambo\ pass\ benefits\ plus\ benefits|mambo\ pass\ benefit\ plus\ extras|mambo\ pass\ benefits\ plus\ extras|mambo\ pass\ benefit\ plus\ rewards|mambo\ pass\ benefits\ plus\ rewards|mambo\ pass\ benefit\ plus\ bonuses|mambo\ pass\ benefits\ plus\ bonuses|mambo\ pass\ benefit\ of\ \$450|mambo\ pass\ benefits\ of\ \$450|mambo\ pass\ benefit\ worth\ \$450|mambo\ pass\ benefits\ worth\ \$450|mambo\ pass\ benefit\ up\ to\ \$450|mambo\ pass\ benefits\ up\ to\ \$450|mambo\ pass\ benefit\ \$450|mambo\ pass\ benefits\ \$450|mambo\ pass\ benefit\ of\ \$550|mambo\ pass\ benefits\ of\ \$550|mambo\ pass\ benefit\ worth\ \$550|mambo\ pass\ benefits\ worth\ \$550|mambo\ pass\ benefit\ up\ to\ \$550|mambo\ pass\ benefits\ up\ to\ \$550|mambo\ pass\ benefit\ \$550|mambo\ pass\ benefits\ \$550|mambo\ pass\ benefit\ of\ \$350|mambo\ pass\ benefits\ of\ \$350|mambo\ pass\ benefit\ worth\ \$350|mambo\ pass\ benefits\ worth\ \$350|mambo\ pass\ benefit\ up\ to\ \$350|mambo\ pass\ benefits\ up\ to\ \$350|mambo\ pass\ benefit\ \$350|mambo\ pass\ benefits\ \$350|\$350\ mambo\ pass\ benefit|\$350\ mambo\ pass\ benefits|up\ to\ \$350\ mambo\ pass\ benefit|up\ to\ \$350\ mambo\ pass\ benefits|mambo\ pass\ benefit\ of\ \$1050|mambo\ pass\ benefits\ of\ \$1050|mambo\ pass\ benefit\ worth\ \$1050|mambo\ pass\ benefits\ worth\ \$1050|mambo\ pass\ benefit\ up\ to\ \$1050|mambo\ pass\ benefits\ up\ to\ \$1050|mambo\ pass\ benefit\ \$1050|mambo\ pass\ benefits\ \$1050|\$1050\ mambo\ pass\ benefit|\$1050\ mambo\ pass\ benefits|up\ to\ \$1050\ mambo\ pass\ benefit|up\ to\ \$1050\ mambo\ pass\ benefits|mambo\ pass\ benefit\ for\ dogs|mambo\ pass\ benefits\ for\ dogs|mambo\ pass\ benefit\ for\ cats|mambo\ pass\ benefits\ for\ cats|mambo\ pass\ benefit\ for\ pet\ owners|mambo\ pass\ benefits\ for\ pet\ owners|mambo\ pass\ benefit\ \(dogs\)|mambo\ pass\ benefits\ \(dogs\)|mambo\ pass\ benefit\ \(cats\)|mambo\ pass\ benefits\ \(cats\)|mambo\ pass\ benefit\ 3x\ a\ month|mambo\ pass\ benefits\ 3x\ a\ month|mambo\ pass\ benefit\ 3x\ per\ month|mambo\ pass\ benefits\ 3x\ per\ month|mambo\ pass\ benefit\ 3x\ monthly|mambo\ pass\ benefits\ 3x\ monthly|mambo\ pass\ benefit\ twice\ per\ month|mambo\ pass\ benefits\ twice\ per\ month|mambo\ pass\ benefit\ once\ per\ month|mambo\ pass\ benefits\ once\ per\ month|mambo\ pass\ benefit\ for\ teams|mambo\ pass\ benefits\ for\ teams|mambo\ pass\ benefit\ for\ the\ teams|mambo\ pass\ benefits\ for\ the\ teams|mambo\ pass\ benefit\ payment|mambo\ pass\ benefits\ payment|mambo\ pass\ benefit\ payments|mambo\ pass\ benefits\ payments|mambo\ pass\ benefit\ contribution|mambo\ pass\ benefits\ contribution|mambo\ pass\ benefit\ contributions|mambo\ pass\ benefits\ contributions|mambo\ pass\ benefit\ program\ \$400|mambo\ pass\ benefits\ program\ \$400|mambo\ pass\ benefit\ package\ \$400|mambo\ pass\ benefits\ package\ \$400|mambo\ pass\ benefit\ plan\ \$400|mambo\ pass\ benefits\ plan\ \$400|mambo\ pass\ benefit\ program\ worth\ \$400|mambo\ pass\ benefits\ program\ worth\ \$400|mambo\ pass\ benefit\ package\ worth\ \$400|mambo\ pass\ benefits\ package\ worth\ \$400|free\ mambo\ pass\ benefit\ \$400|free\ mambo\ pass\ benefits\ \$400|mambo\ pass\ benefit\ for\ staff\?|mambo\ pass\ benefits\ for\ staff\?|mambo\ pass\ benefit\ for\ employees\?|mambo\ pass\ benefits\ for\ employees\?|mambo\ pass\ benefit\ for\ staff:|mambo\ pass\ benefits\ for\ staff:|mambo\ pass\ benefit\ for\ employees:|mambo\ pass\ benefits\ for\ employees:|mambo\ pass\ benefit\ for\ team\?|mambo\ pass\ benefits\ for\ team\?|mambo\ pass\ benefit\ for\ teams\?|mambo\ pass\ benefits\ for\ teams\?|mambo\ pass\ benefits\ for\ directors|mambo\ pass\ benefits\ on\ joining|the\ mambo\ pass\ benefits\ for\ employees|mambo\ pass\ benefits\ package\ provided|mambo\ pass\ benefits\ for\ gig\ workers|mambo\ pass\ benefits\ worth\ \$200|mambo\ pass\ benefits\ program\ on\ site|mambo\ pass\ benefit\ \$250|mambo\ pass\ benefit\ for\ ferrets|mambo\ pass\ benefits\ for\ ferrets|mambo\ pass\ benefit\ administration|mambo\ pass\ benefits\ administration|mambo\ pass\ benefit\ provided\ monthly|mambo\ pass\ benefits\ provided\ monthly|mambo\ pass\ benefits\ for\ nurses|mambo\ pass\ benefits\ for\ drivers|mambo\ pass\ benefit\ for\ all\ nurses|mambo\ pass\ benefits\ for\ all\ nurses|mambo\ pass\ benefit\ of\ \$12345|mambo\ pass\ benefits\ of\ \$12345|mambo\ pass\ benefit\ worth\ \$12345|mambo\ pass\ benefits\ worth\ \$12345|mambo\ pass\ benefit\ up\ to\ \$12345|mambo\ pass\ benefits\ up\ to\ \$12345|mambo\ pass\ benefit\ \$12345|mambo\ pass\ benefits\ \$12345|\$12345\ mambo\ pass\ benefit|\$12345\ mambo\ pass\ benefits|up\ to\ \$12345\ mambo\ pass\ benefit|up\ to\ \$12345\ mambo\ pass\ benefits|a\ mambo\-pass\-benefits|a\ mambo\-pass\-benefit\ program|a\ mambo\-pass\-benefits\ program|a\ mambo\-pass\-benefit\ plan|a\ mambo\-pass\-benefits\ plan|a\ mambo\-pass\-benefit\ package|a\ mambo\-pass\-benefits\ package|the\ mambo\-pass\-benefit\ program|the\ mambo\-pass\-benefits\ program|the\ mambo\-pass\-benefit\ plan|the\ mambo\-pass\-benefits\ plan|the\ mambo\-pass\-benefit\ package|the\ mambo\-pass\-benefits\ package|complimentary\ mambo\ pass\ benefit\ for\ volunteers|complimentary\ mambo\ pass\ benefits\ for\ volunteers|complimentary\ mambo\ pass\ benefit\ for\ dependents|complimentary\ mambo\ pass\ benefits\ for\ dependents|complimentary\ mambo\ pass\ benefit\ for\ staff|complimentary\ mambo\ pass\ benefits\ for\ staff|complimentary\ mambo\ pass\ benefit\ for\ employees|complimentary\ mambo\ pass\ benefits\ for\ employees|complimentary\ mambo\-pass\-benefit|complimentary\ mambo\-pass\-benefits|yearly\ mambo\ pass\ benefit\ for\ volunteers|yearly\ mambo\ pass\ benefits\ for\ volunteers|yearly\ mambo\ pass\ benefit\ for\ dependents|yearly\ mambo\ pass\ benefits\ for\ dependents|yearly\ mambo\ pass\ benefit\ for\ staff|yearly\ mambo\ pass\ benefits\ for\ staff|yearly\ mambo\ pass\ benefit\ for\ employees|yearly\ mambo\ pass\ benefits\ for\ employees|yearly\ mambo\-pass\-benefit|yearly\ mambo\-pass\-benefits|mambo\ pass\ benefit\ for\ all\ volunteers|mambo\ pass\ benefits\ for\ all\ volunteers|mambo\ pass\ benefit\ for\ all\ dependents|mambo\ pass\ benefits\ for\ all\ dependents|mambo\ pass\ benefit\ program\ for\ volunteers|mambo\ pass\ benefits\ program\ for\ volunteers|mambo\ pass\ benefit\ program\ for\ dependents|mambo\ pass\ benefits\ program\ for\ dependents|mambo\ pass\ benefit\ plan\ for\ volunteers|mambo\ pass\ benefits\ plan\ for\ volunteers|mambo\ pass\ benefit\ plan\ for\ dependents|mambo\ pass\ benefits\ plan\ for\ dependents|the\ mambo\ pass\-benefit|free\ mambo\-pass\-benefit|free\ mambo\-pass\-benefits|monthly\ mambo\-pass\-benefit|monthly\ mambo\-pass\-benefits|our\ mambo\-pass\-benefit|our\ mambo\-pass\-benefits|your\ mambo\-pass\-benefit|your\ mambo\-pass\-benefits|with\ mambo\-pass\-benefit|with\ mambo\-pass\-benefits|includes\ mambo\-pass\-benefit|includes\ mambo\-pass\-benefits|includes\ a\ mambo\-pass\-benefit|includes\ a\ mambo\-pass\-benefits|includes\ the\ mambo\-pass\-benefit|includes\ the\ mambo\-pass\-benefits|with\ a\ mambo\-pass\-benefit|with\ a\ mambo\-pass\-benefits|with\ the\ mambo\-pass\-benefit|with\ the\ mambo\-pass\-benefits|free\ mambo\ pass\-benefit|free\ mambo\ pass\-benefits|monthly\ mambo\ pass\-benefit|monthly\ mambo\ pass\-benefits|our\ mambo\ pass\-benefit|our\ mambo\ pass\-benefits|mambo\-pass\-benefit\ program|mambo\-pass\-benefits\ program|free\ mambo\-pass\-benefit\ program|monthly\ mambo\-pass\-benefit\ program|mambo\-pass\-benefit\ plan|mambo\-pass\-benefits\ plan|free\ mambo\-pass\-benefit\ plan|monthly\ mambo\-pass\-benefit\ plan|mambo\-pass\-benefit\ package|mambo\-pass\-benefits\ package|free\ mambo\-pass\-benefit\ package|monthly\ mambo\-pass\-benefit\ package|\(mambo\-pass\-benefit\)|\(mambo\-pass\-benefits\)|\(mambo\ pass\ benefits\)|\(mambo\-pass\ benefit\)|\(mambo\-pass\ benefits\)|mambo\-pass\-benefit\.\.\.|mambo\-pass\-benefits\.\.\.|excellent\ mambo\ pass\ benefit|excellent\ mambo\ pass\ benefits|excellent\ mambo\-pass\-benefit|excellent\ mambo\-pass\-benefits|generous\ mambo\-pass\-benefit|generous\ mambo\-pass\-benefits|a\ generous\ mambo\ pass\ benefit|a\ generous\ mambo\ pass\ benefits|a\ generous\ mambo\-pass\-benefit|a\ generous\ mambo\-pass\-benefits|the\ generous\ mambo\ pass\ benefit|the\ generous\ mambo\ pass\ benefits|the\ generous\ mambo\-pass\-benefit|the\ generous\ mambo\-pass\-benefits|great\ mambo\-pass\-benefit|great\ mambo\-pass\-benefits|fantastic\ mambo\ pass\ benefit|fantastic\ mambo\ pass\ benefits|fantastic\ mambo\-pass\-benefit|fantastic\ mambo\-pass\-benefits|amazing\ mambo\-pass\-benefit|amazing\ mambo\-pass\-benefits|superb\ mambo\ pass\ benefit|superb\ mambo\ pass\ benefits|superb\ mambo\-pass\-benefit|superb\ mambo\-pass\-benefits|outstanding\ mambo\-pass\-benefit|outstanding\ mambo\-pass\-benefits|incredible\ mambo\ pass\ benefit|incredible\ mambo\ pass\ benefits|incredible\ mambo\-pass\-benefit|incredible\ mambo\-pass\-benefits|mambo\ pass\ benefit\ provided\ to\ staff|mambo\ pass\ benefits\ provided\ to\ staff|mambo\ pass\ benefit\ provided\ to\ employees|mambo\ pass\ benefits\ provided\ to\ employees|mambo\ pass\ benefit\ provided\ to\ all\ staff|mambo\ pass\ benefits\ provided\ to\ all\ staff|mambo\ pass\ benefit\ provided\ to\ all\ employees|mambo\ pass\ benefits\ provided\ to\ all\ employees|mambo\ pass\ benefit\ on\ offer|mambo\ pass\ benefits\ on\ offer|mambo\ pass\ benefit\ after\ 30\ days|mambo\ pass\ benefits\ after\ 30\ days|mambo\ pass\ benefit\ after\ 60\ days|mambo\ pass\ benefits\ after\ 60\ days|mambo\ pass\ benefit\ after\ 90\ days|mambo\ pass\ benefits\ after\ 90\ days|mambo\ pass\ benefit\ after\ 3\ months|mambo\ pass\ benefits\ after\ 3\ months|mambo\ pass\ benefit\ after\ six\ months|mambo\ pass\ benefits\ after\ six\ months|mambo\ pass\ benefits\ worth\ \$500|mambo\ pass\ benefits\ worth\ \$100|mambo\ pass\ benefit\ valued\ at\ \$500|mambo\ pass\ benefits\ valued\ at\ \$500|mambo\ pass\ benefit\ worth\ 500|mambo\ pass\ benefits\ worth\ 500|mambo\ pass\ benefit\ worth\ 500\ dollars|mambo\ pass\ benefits\ worth\ 500\ dollars|a\ mambo\ pass\ benefit\ on\ offer|the\ mambo\ pass\ benefit\ on\ offer|mambo﻿pass﻿benefit|mambo﻿pass﻿benefits|mambo\ pass﻿benefit|mambo\ pass﻿benefits|mambo﻿pass\ benefit|plus\ a\ mambo\ pass\ benefit|plus\ a\ mambo\ pass\ benefits|plus\ a\ mambo\-pass\-benefit|plus\ a\ mambo\-pass\-benefits|also\ a\ mambo\ pass\ benefit|also\ a\ mambo\ pass\ benefits|also\ a\ mambo\-pass\-benefit|also\ a\ mambo\-pass\-benefits|plus\ the\ mambo\ pass\ benefit|plus\ the\ mambo\ pass\ benefits|plus\ the\ mambo\-pass\-benefit|plus\ the\ mambo\-pass\-benefits|also\ the\ mambo\ pass\ benefit|also\ the\ mambo\ pass\ benefits|also\ the\ mambo\-pass\-benefit|also\ the\ mambo\-pass\-benefits|plus\ mambo\-pass\-benefit|plus\ mambo\-pass\-benefits|also\ mambo\-pass\-benefit|also\ mambo\-pass\-benefits|mambo\ pass\ benefit\ worth\ up\ to\ \$500|mambo\ pass\ benefits\ worth\ up\ to\ \$500|mambo\ pass\ benefit\ worth\ up\ to\ \$100|mambo\ pass\ benefits\ worth\ up\ to\ \$100|mambo\ pass\ benefit\ worth\ up\ to\ \$250|mambo\ pass\ benefits\ worth\ up\ to\ \$250|mambo\ pass\ benefit\ worth\ up\ to\ \$1000|mambo\ pass\ benefits\ worth\ up\ to\ \$1000|mambo\ pass\ benefit\ worth\ up\ to\ 500\ dollars|mambo\ pass\ benefits\ worth\ up\ to\ 500\ dollars|mambo\ pass\ benefit\ on\ offer\ now|mambo\ pass\ benefits\ on\ offer\ now|mambo\ pass\ benefit\ after\ three\ months|mambo\ pass\ benefits\ after\ three\ months|mambo\ pass\ benefit\ after\ 6\ months|mambo\ pass\ benefits\ after\ 6\ months|mambo\ pass\ benefit\ after\ one\ year|mambo\ pass\ benefits\ after\ one\ year|mambo\ pass\ benefit\ after\ 1\ year|mambo\ pass\ benefits\ after\ 1\ year|mambo\ pass\ benefit\ after\ 12\ months|mambo\ pass\ benefits\ after\ 12\ months|mambo\ pass\ benefit\ from\ day\ 1|mambo\ pass\ benefits\ from\ day\ 1|mambo\ pass\ benefit\ starting\ day\ one|mambo\ pass\ benefits\ starting\ day\ one|mambo\ pass\ benefit\ after\ 90\ days\ of\ employment|mambo\ pass\ benefits\ after\ 90\ days\ of\ employment|mambo\ pass\ benefit\ provided\ to\ all\ team\ members|mambo\ pass\ benefits\ provided\ to\ all\ team\ members|a\ mambo\ pass\ benefit\ worth\ \$500|the\ mambo\ pass\ benefit\ worth\ \$500|a\ mambo\ pass\ benefits\ on\ offer|the\ mambo\ pass\ benefits\ on\ offer|a\ mambo\ pass\ benefit\ on\ offer\ now|the\ mambo\ pass\ benefit\ on\ offer\ now|plus\ a\ mambo\ pass\ benefit\ program|also\ a\ mambo\ pass\ benefit\ program|mambo\ pass\ benefit\ program\ on\ offer|mambo\ pass\ benefits\ program\ on\ offer|mambo\ pass\ benefit\ perk\ on\ offer|mambo\ pass\ benefits\ perk\ on\ offer|mambo\ pass\ benefit\ etc|mambo\ pass\ benefits\ etc|mambo\ pass\ benefit\ etc\.|mambo\ pass\ benefits\ etc\.|mambo\ pass\ benefit\ provided!|mambo\ pass\ benefits\ provided!|mambo\ pass\ benefit\ as\ standard|mambo\ pass\ benefits\ as\ standard|mambo\ pass\ benefit\ included\ now|mambo\ pass\ benefits\ included\ now|mambo\ pass\ benefit\ included\ daily|mambo\ pass\ benefits\ included\ daily|mambo\ pass\ benefit\ included\ weekly|mambo\ pass\ benefits\ included\ weekly|mambo\ pass\ benefit\ included\ monthly|mambo\ pass\ benefits\ included\ monthly|mambo\ pass\ benefit\ included\ today|mambo\ pass\ benefits\ included\ today|mambo\ pass\ benefit\ provided\ now|mambo\ pass\ benefits\ provided\ now|mambo\ pass\ benefit\ provided\ daily|mambo\ pass\ benefits\ provided\ daily|mambo\ pass\ benefit\ provided\ today|mambo\ pass\ benefits\ provided\ today|a\ mambo\ pass\ benefit!|a\ mambo\ pass\ benefits!|the\ mambo\ pass\ benefit!|a\ mambo\ pass\ benefit\ included\ now|the\ mambo\ pass\ benefit\ included\ now|a\ mambo\ pass\ benefit\ etc|the\ mambo\ pass\ benefit\ etc|mambo\-pass\-benefit\ etc|mambo\-pass\-benefits\ etc|mambo\-pass\-benefit\ included\ now|mambo\-pass\-benefits\ included\ now|mambo\ pass\ benefit\ upon\ hire|mambo\ pass\ benefits\ upon\ hire|mambo\ pass\ benefit\ on\ hire|mambo\ pass\ benefits\ on\ hire|mambo\ pass\ benefit\ at\ hire|mambo\ pass\ benefits\ at\ hire|mambo\ pass\ benefit\ upon\ hiring|mambo\ pass\ benefits\ upon\ hiring|mambo\ pass\ benefit\ when\ hired|mambo\ pass\ benefits\ when\ hired|mambo\ pass\ benefit\ after\ hiring|mambo\ pass\ benefits\ after\ hiring|mambo\ pass\ benefit\ upon\ starting|mambo\ pass\ benefits\ upon\ starting|mambo\ pass\ benefit\ on\ starting|mambo\ pass\ benefits\ on\ starting|mambo\ pass\ benefit\ upon\ joining\ us|mambo\ pass\ benefits\ upon\ joining\ us|mambo\ pass\ benefit\ upon\ employment|mambo\ pass\ benefits\ upon\ employment|mambo\ pass\ benefit\ on\ employment|mambo\ pass\ benefits\ on\ employment|mambo\ pass\ benefit\ from\ hire|mambo\ pass\ benefits\ from\ hire|mambo\ pass\ benefit\ upon\ onboarding|mambo\ pass\ benefits\ upon\ onboarding|mambo\ pass\ benefit\ after\ onboarding|mambo\ pass\ benefits\ after\ onboarding|mambo\ pass\ benefit\ upon\ acceptance|mambo\ pass\ benefits\ upon\ acceptance|mambo\ pass\ benefit\ on\ acceptance|mambo\ pass\ benefits\ on\ acceptance|a\ mambo\ pass\ benefit\ upon\ hire|the\ mambo\ pass\ benefit\ upon\ hire|mambo\-pass\-benefit\ upon\ hire|mambo\-pass\-benefits\ upon\ hire|mambo\ pass\ benefit\ effective\ immediately|mambo\ pass\ benefits\ effective\ immediately|mambo\ pass\ benefit\ effective\ on\ hire|mambo\ pass\ benefits\ effective\ on\ hire|mambo\ pass\ benefit\ effective\ upon\ hire|mambo\ pass\ benefits\ effective\ upon\ hire|mambo\ pass\ benefit\ starting\ immediately|mambo\ pass\ benefits\ starting\ immediately|mambo\ pass\ benefit\ available\ immediately|mambo\ pass\ benefits\ available\ immediately|mambo\ pass\ benefit\ from\ the\ start|mambo\ pass\ benefits\ from\ the\ start|mambo\ pass\ benefit\ right\ away|mambo\ pass\ benefits\ right\ away|mambo\ pass\ benefit\ on\ day\ one|mambo\ pass\ benefits\ on\ day\ one|mambo\ pass\ benefit\ from\ your\ first\ day|mambo\ pass\ benefits\ from\ your\ first\ day|mambo\ pass\ benefit\ on\ your\ first\ day|mambo\ pass\ benefits\ on\ your\ first\ day|mambo\ pass\ benefit\ from\ your\ start\ date|mambo\ pass\ benefits\ from\ your\ start\ date|mambo\ pass\ benefit\ on\ your\ start\ date|mambo\ pass\ benefits\ on\ your\ start\ date|mambo\ pass\ benefit\ upon\ your\ start\ date|mambo\ pass\ benefits\ upon\ your\ start\ date|mambo\ pass\ benefit\ effective\ day\ one|mambo\ pass\ benefits\ effective\ day\ one|mambo\ pass\ benefit\ starting\ day\ 1|mambo\ pass\ benefits\ starting\ day\ 1|mambo\ pass\ benefit\ from\ the\ first\ day|mambo\ pass\ benefits\ from\ the\ first\ day|a\ mambo\ pass\ benefit\ effective\ immediately|the\ mambo\ pass\ benefit\ effective\ immediately|mambo\-pass\-benefit\ effective\ immediately|mambo\-pass\-benefits\ effective\ immediately|mambo\ pass\ benefit\ on\ request|mambo\ pass\ benefits\ on\ request|mambo\ pass\ benefit\ upon\ request|mambo\ pass\ benefits\ upon\ request|mambo\ pass\ benefit\ by\ request|mambo\ pass\ benefits\ by\ request|mambo\ pass\ benefit\ available\ on\ request|mambo\ pass\ benefits\ available\ on\ request|mambo\ pass\ benefit\ available\ upon\ request|mambo\ pass\ benefits\ available\ upon\ request|mambo\ pass\ benefit\ on\ demand|mambo\ pass\ benefits\ on\ demand|mambo\ pass\ benefit\ upon\ demand|mambo\ pass\ benefits\ upon\ demand|mambo\ pass\ benefit\ by\ demand|mambo\ pass\ benefits\ by\ demand|mambo\ pass\ benefit\ available\ on\ demand|mambo\ pass\ benefits\ available\ on\ demand|mambo\ pass\ benefit\ when\ requested|mambo\ pass\ benefits\ when\ requested|mambo\ pass\ benefit\ if\ requested|mambo\ pass\ benefits\ if\ requested|mambo\ pass\ benefit\ as\ requested|mambo\ pass\ benefits\ as\ requested|mambo\ pass\ benefit\ on\ application|mambo\ pass\ benefits\ on\ application|mambo\ pass\ benefit\ upon\ application|mambo\ pass\ benefits\ upon\ application|mambo\ pass\ benefit\ by\ application|mambo\ pass\ benefits\ by\ application|mambo\ pass\ benefit\ when\ you\ apply|mambo\ pass\ benefits\ when\ you\ apply|a\ mambo\ pass\ benefit\ on\ request|the\ mambo\ pass\ benefit\ on\ request|mambo\-pass\-benefit\ on\ request|mambo\-pass\-benefits\ on\ request|mambo\ pass\ benefit\ tax\-free|mambo\ pass\ benefits\ tax\-free|mambo\ pass\ benefit\ tax\ free|mambo\ pass\ benefits\ tax\ free|mambo\ pass\ benefit\ pre\-tax|mambo\ pass\ benefits\ pre\-tax|mambo\ pass\ benefit\ post\-tax|mambo\ pass\ benefits\ post\-tax|mambo\ pass\ benefit\ after\ tax|mambo\ pass\ benefits\ after\ tax|mambo\ pass\ benefit\ before\ tax|mambo\ pass\ benefits\ before\ tax|mambo\ pass\ benefit\ tax\ exempt|mambo\ pass\ benefits\ tax\ exempt|mambo\ pass\ benefit\ tax\-exempt|mambo\ pass\ benefits\ tax\-exempt|mambo\ pass\ benefit\ grossed\ up|mambo\ pass\ benefits\ grossed\ up|mambo\ pass\ benefit\ net\ of\ tax|mambo\ pass\ benefits\ net\ of\ tax|mambo\ pass\ benefit\ tax\ advantaged|mambo\ pass\ benefits\ tax\ advantaged|mambo\ pass\ benefit\ tax\-advantaged|mambo\ pass\ benefits\ tax\-advantaged|mambo\ pass\ benefit\ with\ tax\ relief|mambo\ pass\ benefits\ with\ tax\ relief|mambo\ pass\ benefit\ including\ tax\ relief|mambo\ pass\ benefits\ including\ tax\ relief|mambo\ pass\ benefit\ tax\ deductible|mambo\ pass\ benefits\ tax\ deductible|mambo\ pass\ benefit\ tax\-deductible|mambo\ pass\ benefits\ tax\-deductible|a\ mambo\ pass\ benefit\ tax\-free|the\ mambo\ pass\ benefit\ tax\-free|mambo\-pass\-benefit\ tax\-free|mambo\-pass\-benefits\ tax\-free|mambo\ pass\ benefit\ paid\ in\ cash|mambo\ pass\ benefits\ paid\ in\ cash|mambo\ pass\ benefit\ paid\ by\ card|mambo\ pass\ benefits\ paid\ by\ card|mambo\ pass\ benefit\ paid\ via\ payroll|mambo\ pass\ benefits\ paid\ via\ payroll|mambo\ pass\ benefit\ in\ cash|mambo\ pass\ benefits\ in\ cash|mambo\ pass\ benefit\ by\ cheque|mambo\ pass\ benefits\ by\ cheque|mambo\ pass\ benefit\ by\ check|mambo\ pass\ benefits\ by\ check|mambo\ pass\ benefit\ via\ bank\ transfer|mambo\ pass\ benefits\ via\ bank\ transfer|mambo\ pass\ benefit\ by\ bank\ transfer|mambo\ pass\ benefits\ by\ bank\ transfer|mambo\ pass\ benefit\ direct\ deposit|mambo\ pass\ benefits\ direct\ deposit|mambo\ pass\ benefit\ in\ advance|mambo\ pass\ benefits\ in\ advance|mambo\ pass\ benefit\ in\ arrears|mambo\ pass\ benefits\ in\ arrears|mambo\ pass\ benefit\ upfront|mambo\ pass\ benefits\ upfront|mambo\ pass\ benefit\ on\ payday|mambo\ pass\ benefits\ on\ payday|mambo\ pass\ benefit\ paid\ monthly|mambo\ pass\ benefits\ paid\ monthly|mambo\ pass\ benefit\ paid\ weekly|mambo\ pass\ benefits\ paid\ weekly|mambo\ pass\ benefit\ paid\ annually|mambo\ pass\ benefits\ paid\ annually|a\ mambo\ pass\ benefit\ paid\ in\ cash|the\ mambo\ pass\ benefit\ paid\ in\ cash|mambo\-pass\-benefit\ paid\ in\ cash|mambo\-pass\-benefits\ paid\ in\ cash|mambo\ pass\ benefit\ subject\ to\ approval|mambo\ pass\ benefits\ subject\ to\ approval|mambo\ pass\ benefit\ upon\ approval|mambo\ pass\ benefits\ upon\ approval|mambo\ pass\ benefit\ after\ approval|mambo\ pass\ benefits\ after\ approval|mambo\ pass\ benefit\ with\ manager\ approval|mambo\ pass\ benefits\ with\ manager\ approval|mambo\ pass\ benefit\ subject\ to\ eligibility|mambo\ pass\ benefits\ subject\ to\ eligibility|mambo\ pass\ benefit\ if\ eligible|mambo\ pass\ benefits\ if\ eligible|mambo\ pass\ benefit\ when\ eligible|mambo\ pass\ benefits\ when\ eligible|mambo\ pass\ benefit\ for\ eligible\ employees|mambo\ pass\ benefits\ for\ eligible\ employees|mambo\ pass\ benefit\ for\ eligible\ staff|mambo\ pass\ benefits\ for\ eligible\ staff|mambo\ pass\ benefit\ while\ supplies\ last|mambo\ pass\ benefits\ while\ supplies\ last|mambo\ pass\ benefit\ limited\ availability|mambo\ pass\ benefits\ limited\ availability|mambo\ pass\ benefit\ first\ come\ first\ served|mambo\ pass\ benefits\ first\ come\ first\ served|mambo\ pass\ benefit\ subject\ to\ change|mambo\ pass\ benefits\ subject\ to\ change|mambo\ pass\ benefit\ may\ change|mambo\ pass\ benefits\ may\ change|mambo\ pass\ benefit\ at\ company\ discretion|mambo\ pass\ benefits\ at\ company\ discretion|mambo\ pass\ benefit\ with\ approval|mambo\ pass\ benefits\ with\ approval|a\ mambo\ pass\ benefit\ subject\ to\ approval|the\ mambo\ pass\ benefit\ subject\ to\ approval|mambo\-pass\-benefit\ subject\ to\ approval|mambo\-pass\-benefits\ subject\ to\ approval|mambo\ pass\ benefit\ via\ payroll|mambo\ pass\ benefits\ via\ payroll|mambo\ pass\ benefit\ through\ payroll|mambo\ pass\ benefits\ through\ payroll|mambo\ pass\ benefit\ enrollment|mambo\ pass\ benefits\ enrollment|mambo\ pass\ benefit\ enrolment|mambo\ pass\ benefits\ enrolment|mambo\ pass\ benefit\ for\ households|mambo\ pass\ benefits\ for\ households|mambo\ pass\ benefit\ \(hybrid\)|mambo\ pass\ benefits\ \(hybrid\)|mambo\ pass\ benefits\ \(remote\)|mambo\ pass\ benefit\ \(onsite\)|mambo\ pass\ benefits\ \(onsite\)|mambo\ pass\ benefit\ payroll\ deduction|mambo\ pass\ benefits\ payroll\ deduction|competitive\ mambo\ pass\ benefit|competitive\ mambo\ pass\ benefits|a\ competitive\ mambo\ pass\ benefit|the\ competitive\ mambo\ pass\ benefit|mambo\-pass\-benefit\ via\ payroll|mambo\-pass\-benefits\ via\ payroll|mambo\-pass\-benefit\ enrollment|mambo\-pass\-benefits\ enrollment|competitive\ mambo\-pass\-benefit|competitive\ mambo\-pass\-benefits)[.!)]?$/.test(x));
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
