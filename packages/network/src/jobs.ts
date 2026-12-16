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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:blitzball\ pass\ benefit|blitzball\ pass\ benefit\ program|blitzball\ pass\ provided\ benefit|blitzball\ pass\ allowance\ benefit|blitzball\ pass\ stipend\ benefit|blitzball\ pass\ coverage\ benefit|blitzball\ pass\ perk\ benefit\ program|blitzball\ pass\ access\ benefit\ program|blitzball\ pass\ benefit\ provided|employee\ blitzball\ pass\ benefit|blitzball\ pass\ benefit\ program\ provided|blitzball\ pass\ benefits|blitzball\ pass\ benefit\ included|blitzball\ pass\ benefit\ package|includes\ blitzball\ pass\ benefit|free\ blitzball\ pass\ benefit|blitzball\ pass\ benefit\-program|blitzball\-pass\ benefit\-program|blitzball\ pass\ benefit\ plan|blitzball\ pass\ benefit\ offered|blitzball\ pass\ benefits\ program|blitzball\ pass\-benefit|blitzball\-pass\ benefit|blitzball\-pass\-benefit|blitzball\ pass\-benefit\ program|blitzball\ pass\ benefits\ package|employee\ blitzball\ pass\ benefits|blitzball\ pass\ benefits\ included|blitzball\-pass\ benefits|blitzball\ pass\ benefits\ plan|blitzball\ pass\ benefits\ offered|includes\ blitzball\ pass\ benefits|free\ blitzball\ pass\ benefits|a\ blitzball\ pass\ benefit|the\ blitzball\ pass\ benefit|\(blitzball\ pass\ benefit\)|blitzball\ pass\ benefit\?|blitzball\ pass\ benefit:|blitzball\ pass\ benefits\ program\ provided|blitzball–pass\ benefit|a\ blitzball\ pass\ benefits|the\ blitzball\ pass\ benefits|free\ blitzball\ pass\ benefits\ program|includes\ blitzball\ pass\ benefit\ program|free\ blitzball\ pass\ benefit\ program|blitzball\ pass\ benefit\ available|blitzball\ pass\ benefits\ available|employee\ blitzball\ pass\ benefits\ program|our\ blitzball\ pass\ benefit|with\ blitzball\ pass\ benefit|blitzball\ pass–benefit|blitzball\ pass\ benefit\ for\ employees|blitzball\ pass\ benefits\ for\ employees|blitzball\ pass\ benefit\ for\ all\ employees|blitzball\ pass\ benefit\ for\ staff|blitzball\ pass\ benefits\ for\ staff|blitzball\ pass\ benefit\ for\ all\ staff|blitzball\ pass\ benefits\ for\ all\ staff|blitzball—pass\ benefit|blitzball\ pass—benefit|blitzball—pass\ benefits|blitzball\ pass—benefits|blitzball–pass\ benefits|blitzball\ pass–benefits|blitzball\ pass\-benefits|blitzball\-pass\-benefits|blitzball\ pass\-benefits\ program|blitzball\-pass\ benefits\ program|blitzball\ pass\ benefits\ for\ all\ employees|blitzball\-pass\ benefit\ program|blitzball\-pass\ benefit\ plan|blitzball\-pass\ benefits\ plan|blitzball\ pass\ benefit\ programs|blitzball\ pass\ benefits\ programs|blitzball\ pass\ benefits\-program|blitzball–pass\ benefit\ program|blitzball—pass\ benefit\ program|a\ blitzball\ pass\ benefit\ program|the\ blitzball\ pass\ benefit\ program|a\ blitzball\ pass\ benefits\ program|blitzball–pass–benefit|blitzball–pass–benefits|blitzball—pass—benefit|blitzball\ pass\ benefit\ for\ team|blitzball\ pass\ benefits\ for\ team|blitzball\ pass\ benefit\ for\ the\ team|blitzball\ pass\ benefits\ for\ the\ team|including\ blitzball\ pass\ benefit|including\ blitzball\ pass\ benefits|includes\ a\ blitzball\ pass\ benefit|includes\ the\ blitzball\ pass\ benefit|including\ a\ blitzball\ pass\ benefit|including\ the\ blitzball\ pass\ benefit|your\ blitzball\ pass\ benefit|blitzball\ pass\ benefit\ packages|blitzball\ pass\ benefit\ plans|blitzball\ pass\ benefits\ packages|blitzball\ pass\ benefits\ plans|blitzball\ pass\ benefit\ for\ everyone|blitzball\ pass\ benefits\ for\ everyone|blitzball\ pass\ benefit\ for\ members|blitzball\ pass\ benefit\ for\ workers|blitzball—pass—benefits|blitzball\ pass\ benefit\ for\ team\ members|blitzball\ pass\ benefits\ for\ team\ members|blitzball\ pass\ benefit\ for\ colleagues|blitzball\ pass\ benefits\ for\ colleagues|blitzball\ pass\ benefit\ for\ teammates|blitzball\ pass\ benefits\ for\ teammates|blitzball\ pass\ benefits\ for\ workers|blitzball\ pass\ benefit\ for\ all\ workers|blitzball\ pass\ benefit\ for\ personnel|blitzball\ pass\ benefits\ for\ personnel|blitzball\ pass\ benefits\ for\ all\ workers|blitzball\ pass\ benefit\ for\ all\ teammates|blitzball\ pass\ benefit\ for\ all\ personnel|blitzball\ pass\ benefits\ for\ all\ members|blitzball\ pass\ benefit\ for\ all\ members|blitzball\ pass\ benefit\ program\ for\ employees|blitzball\ pass\ benefits\ program\ for\ employees|blitzball\ pass\ benefit\ plan\ for\ staff|blitzball\ pass\ benefits\ plan\ for\ staff|blitzball\ pass\ benefit\ program\ for\ staff|blitzball\ pass\ benefit\ plan\ for\ employees|blitzball\ pass\ benefits\ program\ for\ staff|blitzball\ pass\ benefits\ plan\ for\ employees|blitzball\ pass\ benefit\ for\ our\ staff|blitzball\ pass\ benefits\ for\ our\ staff|blitzball\ pass\ benefit\ for\ our\ team|blitzball\ pass\ benefits\ for\ our\ team|blitzball\ pass\ benefit\ for\ our\ employees|employee\ blitzball\ pass\ benefit\ program|employee\ blitzball\ pass\ benefit\ plan|employees\ blitzball\ pass\ benefit\ program|staff\ blitzball\ pass\ benefit\ program|monthly\ blitzball\ pass\ benefit|monthly\ blitzball\ pass\ benefits|monthly\ blitzball\ pass\ benefit\ program|monthly\ blitzball\ pass\ benefits\ program|monthly\ blitzball\ pass\ benefit\ plan|monthly\ blitzball\ pass\ benefits\ plan|free\ blitzball\ pass\ benefit\ plan|free\ blitzball\ pass\ benefits\ plan|blitzball\ pass\ benefit\ plan\ provided|blitzball\ pass\ benefits\ plan\ provided|blitzball\ pass\ benefit\ package\ provided|our\ blitzball\ pass\ benefits|blitzball\-pass\ benefit\ for\ staff|blitzball\-pass\ benefits\ for\ staff|blitzball\-pass\ benefit\ for\ employees|blitzball\-pass\ benefit\ for\ team|blitzball\-pass\ benefit\ for\ all\ employees|blitzball\-pass\ benefit\ for\ all\ staff|blitzball\ pass\ benefit\ for\ contractors|blitzball\ pass\ benefits\ for\ contractors|blitzball\ pass\ benefit\ scheme|blitzball\ pass\ benefits\ scheme|a\ blitzball\-pass\-benefit|a\ blitzball\-pass\ benefit|a\ blitzball\ pass\-benefit|the\ blitzball\-pass\-benefit|the\ blitzball\-pass\ benefits|the\ blitzball\ pass\-benefits|the\ blitzball\-pass\-benefits|blitzball\-pass\ benefits\ programs|blitzball\-pass\-benefits\ programs|blitzball\ pass\-benefits\ programs|annual\ blitzball\ pass\ benefit|annual\ blitzball\ pass\ benefits|annual\ blitzball\ pass\ benefit\ program|annual\ blitzball\ pass\ benefit\ plan|blitzball\ pass\ benefit\ for\ interns|blitzball\ pass\ benefits\ for\ interns|blitzball\ pass\ benefit\ program\ for\ interns|generous\ blitzball\ pass\ benefit|generous\ blitzball\ pass\ benefits|blitzball\ pass\ benefit\ for\ you|blitzball\ pass\ benefits\ for\ you|with\ a\ blitzball\ pass\ benefit|with\ a\ blitzball\ pass\ benefits|blitzball\ pass\ benefit\ program\ for\ team|blitzball\ pass\ benefits\ program\ for\ team|blitzball\ pass\ benefit\ plan\ for\ team|blitzball\ pass\ benefits\ plan\ for\ team|blitzball\ pass\ benefit\ program\ for\ the\ team|blitzball\ pass\ benefit\ plan\ for\ the\ team|blitzball\ pass\ benefit\ program\ for\ our\ team|blitzball\ pass\ benefit\ plan\ for\ our\ team|blitzball\ pass\ benefit\ package\ for\ team|blitzball\ pass\ benefits\ package\ for\ team|blitzball\ pass\ benefit\ programs\ for\ team|blitzball\ pass\ benefit\ plans\ for\ team|blitzball\ pass\ benefit\ for\ new\ hires|blitzball\ pass\ benefits\ for\ new\ hires|blitzball\ pass\ benefit\ program\ for\ new\ hires|quarterly\ blitzball\ pass\ benefit|quarterly\ blitzball\ pass\ benefits|quarterly\ blitzball\ pass\ benefit\ program|quarterly\ blitzball\ pass\ benefit\ plan|blitzball\ passs\ benefit|blitzball\ passs\ benefits|blitzball\ pass\ benefit\ monthly|blitzball\ pass\ benefits\ monthly|wellness\ blitzball\ pass\ benefit|blitzball\ pass\ benefit\.\.\.|blitzball\ pass\ benefit\ program\ for\ all\ employees|blitzball\ pass\ benefit\ plan\ for\ all\ staff|blitzball\ pass\ benefit\ package\ for\ employees|blitzball\ pass\ benefit\ program\ for\ contractors|blitzball\ pass\ benefit\ scheme\ for\ employees|blitzball\ pass\ benefit\ for\ all\ team\ members|blitzball\ pass\ benefit\ available\ for\ employees|blitzball\ pass\ benefit\ included\ for\ staff|blitzball\ pass\ benefit\ stipend|blitzball\ pass\ benefit\ of\ \$100|blitzball\ pass\ benefits\ program\ for\ all\ employees|blitzball\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ blitzball\ pass\ benefit|free\ monthly\ blitzball\ pass\ benefits|monthly\ free\ blitzball\ pass\ benefit|free\ weekly\ blitzball\ pass\ benefit|free\ annual\ blitzball\ pass\ benefit|free\ quarterly\ blitzball\ pass\ benefit|weekly\ blitzball\ pass\ benefit|weekly\ blitzball\ pass\ benefits|daily\ blitzball\ pass\ benefit|daily\ blitzball\ pass\ benefits|generous\ blitzball\ pass\ benefit\ program|generous\ blitzball\ pass\ benefits\ program|generous\ blitzball\ pass\ benefit\ plan|generous\ blitzball\ pass\ benefit\ package|monthly\ blitzball\ pass\ benefit\ package|monthly\ blitzball\ pass\ benefits\ package|annual\ blitzball\ pass\ benefit\ package|quarterly\ blitzball\ pass\ benefit\ package|weekly\ blitzball\ pass\ benefit\ package|monthly\ blitzball\ pass\ stipend\ benefit|blitzball\ pass\ benefit\ entitlement|blitzball\ pass\ benefits\ entitlement|blitzball\ pass\ benefit\ offer|blitzball\ pass\ benefits\ offer|blitzball\ pass\ benefit\ perk|blitzball\ pass\ benefits\ perk|blitzball\ pass\ benefit\ available\ for\ staff|blitzball\ pass\ benefit\ \(included\)|blitzball\ pass\ benefits\ \(included\)|free\ blitzball\ pass\ benefit\ for\ staff|free\ blitzball\ pass\ benefits\ for\ staff|free\ blitzball\ pass\ benefit\ for\ employees|free\ blitzball\ pass\ benefits\ for\ employees|free\ blitzball\ pass\ benefit\ for\ team|free\ blitzball\ pass\ benefit\ for\ all\ staff|free\ blitzball\ pass\ benefit\ for\ our\ staff|free\ blitzball\ pass\ benefit\ for\ our\ team|our\ blitzball\ pass\ benefit\ program|our\ blitzball\ pass\ benefits\ program|our\ blitzball\ pass\ benefit\ plan|our\ blitzball\ pass\ benefits\ plan|our\ blitzball\ pass\ benefit\ package|our\ blitzball\ pass\ benefits\ package|your\ blitzball\ pass\ benefit\ program|your\ blitzball\ pass\ benefit\ plan|blitzball\ pass\ benefit\ for\ remote\ staff|blitzball\ pass\ benefits\ for\ remote\ staff|blitzball\ pass\ benefit\ for\ remote\ employees|blitzball\ pass\ benefits\ for\ remote\ employees|blitzball\ pass\ benefit\ for\ remote\ team|blitzball\ pass\ benefit\ for\ remote\ workers|blitzball\ pass\ benefit\ for\ remote\ team\ members|remote\ blitzball\ pass\ benefit|remote\ blitzball\ pass\ benefits|remote\ blitzball\ pass\ benefit\ program|blitzball\ pass\ benefit\ for\ hybrid\ staff|blitzball\ pass\ benefit\ for\ hybrid\ employees|hybrid\ blitzball\ pass\ benefit|blitzball\ pass\ benefit\ for\ on\-site\ staff|staff\ blitzball\ pass\ benefit|staff\ blitzball\ pass\ benefits|blitzball\ pass\ benefit\ schemes|blitzball\ pass\ benefits\ schemes|blitzball\ pass\ benefit\ of\ \$50|blitzball\ pass\ benefits\ of\ \$50|blitzball\ pass\ benefit\ of\ \$25|blitzball\ pass\ benefit\ of\ \$200|monthly\ free\ blitzball\ pass\ benefits|free\ monthly\ blitzball\ pass\ benefit\ program|with\ blitzball\ pass\ benefits|with\ the\ blitzball\ pass\ benefit|with\ the\ blitzball\ pass\ benefits|our\ blitzball\ pass\ benefit\ for\ staff|our\ blitzball\ pass\ benefits\ for\ staff|our\ blitzball\ pass\ benefit\ for\ employees|our\ blitzball\ pass\ benefit\ for\ team|your\ blitzball\ pass\ benefit\ for\ staff|blitzball\ pass\ benefits\ provided|blitzball\ pass\ benefit\ provided\ for\ staff|weekly\ blitzball\ pass\ benefit\ program|weekly\ blitzball\ pass\ benefits\ program|weekly\ blitzball\ pass\ benefit\ plan|daily\ blitzball\ pass\ benefit\ program|blitzball\ pass\ benefit\ for\ part\-timers|blitzball\ pass\ benefits\ for\ part\-timers|blitzball\ pass\ benefit\ for\ part\-time\ staff|blitzball\ pass\ benefit\ for\ full\-time\ staff|complimentary\ blitzball\ pass\ benefit|complimentary\ blitzball\ pass\ benefits|blitzball\ pass\ benefit\ for\ vendors|blitzball\ pass\ benefits\ for\ vendors|blitzball\ pass\ benefit\ onsite|blitzball\ pass\ benefits\ onsite|blitzball\ pass\ benefit\ on\-site|blitzball\ pass\ benefit\ for\ seasonal\ staff|blitzball\ pass\ benefits\ for\ seasonal\ staff|blitzball\ pass\ benefit\ for\ temporary\ staff|blitzball\ pass\ benefits\ for\ temporary\ staff|blitzball\ pass\ benefit\ for\ contract\ staff|blitzball\ pass\ benefits\ for\ contract\ staff|blitzball\ pass\ benefits\ for\ on\-site\ staff|blitzball\ pass\ benefits\ for\ on\-site\ employees|blitzball\ pass\ benefits\ for\ hybrid\ staff|blitzball\ pass\ benefits\ for\ hybrid\ employees|blitzball\ pass\ benefit\ for\ hybrid\ team|blitzball\ pass\ benefits\ for\ hybrid\ team|blitzball\ pass\ benefits\ for\ remote\ workers|blitzball\ pass\ benefit\ for\ on\-site\ team|blitzball\ pass\ benefits\ for\ on\-site\ team|blitzball\ pass\ benefit\ for\ on\-site\ workers|blitzball\ pass\ benefits\ for\ on\-site\ workers|blitzball\ pass\ benefit\ included\ for\ everyone|blitzball\ pass\ benefits\ included\ for\ everyone|blitzball\ pass\ benefit\ \(free\)|blitzball\ pass\ benefits\ \(free\)|blitzball\ pass\ benefit\ for\ seasonal\ employees|blitzball\ pass\ benefit\ for\ temporary\ employees|seasonal\ blitzball\ pass\ benefit|temporary\ blitzball\ pass\ benefit|blitzball\ pass\ benefit\ for\ seasonal\ workers|blitzball\ pass\ benefits\ for\ seasonal\ workers|blitzball\ pass\ benefit\ for\ contract\ workers|blitzball\ pass\ benefits\ for\ contract\ workers|blitzball\ pass\ benefit\ for\ hybrid\ workers|blitzball\ pass\ benefits\ for\ hybrid\ workers|blitzball\ pass\ benefit\ options|blitzball\ pass\ benefits\ options|blitzball\ pass\ benefit\ option|blitzball\ pass\ benefit\ for\ volunteers|blitzball\ pass\ benefits\ for\ volunteers|blitzball\ pass\ benefits\?|blitzball\ pass\ benefits:|blitzball\ pass\ benefits\.|blitzball\ pass\ benefits!|blitzball\ pass\ benefits\)|blitzball\ pass\ benefit\ included\ for\ all|employees\ blitzball\ pass\ benefit|employees\ blitzball\ pass\ benefits|a\ blitzball\ pass\ benefit\ for\ employees|a\ blitzball\ pass\ benefit\ for\ staff|the\ blitzball\ pass\ benefit\ for\ employees|the\ blitzball\ pass\ benefit\ for\ staff|blitzball\ pass\ benefit\ for\ the\ whole\ team|blitzball\ pass\ benefits\ for\ the\ whole\ team|blitzball\ pass\ benefit\ for\ everybody|blitzball\ pass\ benefits\ for\ everybody|paid\ blitzball\ pass\ benefit|paid\ blitzball\ pass\ benefits|blitzball\ pass\ benefit\ reimbursement|blitzball\ pass\ benefits\ reimbursement|blitzball\ pass\ benefit\ for\ new\ staff|blitzball\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ blitzball\ pass\ benefit|includes\ generous\ blitzball\ pass\ benefit|blitzball\ pass\ benefit\ for\ new\ employees|blitzball\ pass\ benefits\ for\ new\ employees|blitzball\ pass\ benefit\ for\ all|blitzball\ pass\ benefits\ for\ all|blitzball\ pass\ benefit\ for\ the\ staff|blitzball\ pass\ benefits\ for\ the\ staff|blitzball\ pass\ benefit\ for\ the\ employees|blitzball\ pass\ benefits\ for\ the\ employees|blitzball\ pass\ benefit\ for\ people|blitzball\ pass\ benefits\ for\ people|blitzball\ pass\ benefit\ for\ the\ office|blitzball\ pass\ benefits\ for\ the\ office|offers\ blitzball\ pass\ benefit|offers\ blitzball\ pass\ benefits|blitzball\ pass\ benefit\ at\ no\ cost|blitzball\ pass\ benefits\ at\ no\ cost|blitzball\ pass\ benefit\ annually|blitzball\ pass\ benefits\ annually|blitzball\ pass\ benefit\ yearly|blitzball\ pass\ benefits\ yearly|blitzball\ pass\ benefit\ for\ staff\ members|blitzball\ pass\ benefits\ for\ staff\ members|blitzball\ pass\ benefit\ of\ \$75|blitzball\ pass\ benefit\ of\ \$150|blitzball\ pass\ benefit\ of\ \$1000|yearly\ blitzball\ pass\ benefit|yearly\ blitzball\ pass\ benefits|we\ offer\ a\ blitzball\ pass\ benefit|we\ offer\ blitzball\ pass\ benefit|blitzball\ pass\ benefit\ applies|blitzball\ pass\ benefits\ apply|blitzball\ pass\ benefit\ eligibility|blitzball\ pass\ benefits\ eligibility|blitzball\ pass\ benefit\ for\ freelancers|blitzball\ pass\ benefits\ for\ freelancers|blitzball\ pass\ benefit\ for\ gig\ workers|blitzball\ pass\ benefit\ for\ shift\ workers|blitzball\ pass\ benefit\ for\ night\ staff|blitzball\ pass\ benefit\ for\ weekend\ staff|blitzball\ pass\ benefit\ for\ hourly\ staff|blitzball\ pass\ benefit\ for\ managers|blitzball\ pass\ benefit\ for\ directors|blitzball\ pass\ benefit\ for\ drivers|blitzball\ pass\ benefit\ for\ nurses|blitzball\ pass\ benefit\ for\ trainees|blitzball\ pass\ benefit\ for\ part\-time\ workers|blitzball\ pass\ benefits\ for\ part\-time\ workers|blitzball\ pass\ benefit\ for\ full\-time\ workers|blitzball\ pass\ benefits\ for\ full\-time\ workers|blitzball\ pass\ benefit\ for\ our\ contractors|blitzball\ pass\ benefits\ for\ our\ contractors|blitzball\ pass\ benefit\ of\ \$250|blitzball\ pass\ benefit\ of\ \$300|blitzball\ pass\ benefit\ worth\ \$100|blitzball\ pass\ benefit\ worth\ \$500|blitzball\ pass\ benefit\ up\ to\ \$100|blitzball\ pass\ benefits\ up\ to\ \$100|blitzball\ pass\ benefit\ \(monthly\)|blitzball\ pass\ benefits\ \(monthly\)|blitzball\ pass\ benefit\ \(remote\)|blitzball\ pass\ benefit\ \(for\ employees\)|blitzball\ pass\ benefit\ subsidy|blitzball\ pass\ benefit\ discount|blitzball\ pass\ benefit\ voucher|subsidized\ blitzball\ pass\ benefit|subsidized\ blitzball\ pass\ benefits|company\ blitzball\ pass\ benefit|company\ blitzball\ pass\ benefits|blitzball\ pass\ benefit\ –\ program|blitzball\ pass\ benefit\ –\ included|blitzball\ pass\ benefit!!|blitzball\ pass\ benefits!!|blitzball\ pass\ benefit!\?|blitzball\ pass\ benefit\ for\ students|blitzball\ pass\ benefits\ for\ students|blitzball\ pass\ benefit\ for\ learners|blitzball\ pass\ benefits\ for\ learners|blitzball\ pass\ benefit\ for\ pupils|blitzball\ pass\ benefit\ for\ teachers|blitzball\ pass\ benefit\ for\ parents|blitzball\ pass\ benefit\ for\ graduates|blitzball\ pass\ benefit\ for\ alumni|blitzball\ pass\ benefit\ for\ a\ student|student\ blitzball\ pass\ benefit|student\ blitzball\ pass\ benefits|blitzball\ pass\ benefit\ credit|blitzball\ pass\ benefits\ credit|blitzball\ pass\ benefit\ credits|blitzball\ pass\ benefit\ worth\ \$250|blitzball\ pass\ benefits\ worth\ \$250|blitzball\ pass\ benefit\ worth\ \$50|blitzball\ pass\ benefit\ worth\ \$200|blitzball\ pass\ benefit\ worth\ \$75|blitzball\ pass\ benefit\ worth\ \$150|blitzball\ pass\ benefit\ of\ \$500|blitzball\ pass\ benefits\ of\ \$500|blitzball\ pass\ benefit\ up\ to\ \$250|blitzball\ pass\ benefits\ up\ to\ \$250|blitzball\ pass\ benefit\ allowance|blitzball\ pass\ benefits\ allowance|blitzball\ pass\ benefit\ cashback|blitzball\ pass\ benefit\ rebate|blitzball\ pass\ benefit\ refund|blitzball\ pass\ benefit\-programs|blitzball\ pass\ benefits\-programs|blitzball\ pass\ benefit\-plans|blitzball\ pass\ benefit\-packages|blitzball\ pass\ benefit–program|blitzball\ pass\ benefit–programs|blitzball\ pass\ benefit–plan|blitzball\ pass\ benefit–plans|blitzball\ pass\ benefit–package|blitzball\ pass\ benefit–packages|blitzball\ pass\ benefits–program|blitzball\ pass\ benefits–programs|blitzball\ pass\ benefit—program|blitzball\ pass\ benefit—programs|blitzball\ pass\ benefit—plan|blitzball\ pass\ benefit—package|blitzball\ pass\ benefit\ \(staff\)|blitzball\ pass\ benefits\ \(staff\)|blitzball\ pass\ benefit\ \(employees\)|blitzball\ pass\ benefit\ \(team\)|blitzball\ pass\ benefit\ \(all\ staff\)|blitzball\ pass\ benefit\ \(everyone\)|blitzball\ pass\ benefit\ \(for\ staff\)|no\ blitzball\ pass\ benefit|no\ blitzball\ pass\ benefits|blitzball\ pass\ benefit\ policy|blitzball\ pass\ benefits\ policy|blitzball\ pass\ benefit\ policies|blitzball\ pass\ benefits–plan|blitzball\ pass\ benefits–plans|blitzball\ pass\ benefits–package|blitzball\ pass\ benefits–packages|blitzball\ pass\ benefits—program|blitzball\ pass\ benefits—programs|blitzball\ pass\ benefits—plan|blitzball\ pass\ benefits—plans|blitzball\ pass\ benefits—package|blitzball\ pass\ benefits—packages|blitzball\ pass\ benefit—plans|blitzball\ pass\ benefit—packages|blitzball\ pass\ benefit\-perk|blitzball\ pass\ benefit\-perks|blitzball\ pass\ benefits\-perk|blitzball\ pass\ benefit\-scheme|blitzball\ pass\ benefit\-schemes|blitzball\ pass\ benefit\-option|blitzball\ pass\ benefit\-options|blitzball\ pass\ benefit\-policy|blitzball\ pass\ benefit\-policies|blitzball\ pass\ benefit\-entitlement|blitzball\ pass\ benefit\-reimbursement|blitzball\ pass\ benefit\-stipend|blitzball\ pass\ benefit\-allowance|a\ blitzball\ pass\ benefit\ plan|a\ blitzball\ pass\ benefit\ plans|a\ blitzball\ pass\ benefit\ package|a\ blitzball\ pass\ benefit\ packages|a\ blitzball\ pass\ benefits\ plan|a\ blitzball\ pass\ benefits\ package|a\ blitzball\ pass\ benefit\ perk|a\ blitzball\ pass\ benefit\ scheme|a\ blitzball\ pass\ benefit\ policy|the\ blitzball\ pass\ benefit\ plan|the\ blitzball\ pass\ benefit\ package|the\ blitzball\ pass\ benefits\ plan|the\ blitzball\ pass\ benefits\ package|the\ blitzball\ pass\ benefit\ perk|the\ blitzball\ pass\ benefit\ scheme|blitzball\ pass\ benefit\ today|blitzball\ pass\ benefits\ today|blitzball\ pass\ benefit\ now|blitzball\ pass\ benefits\ now|blitzball\ pass\ benefit\ plan\ today|blitzball\ pass\ benefit\ program\ today|blitzball\ pass\ benefit\ of\ \$400|blitzball\ pass\ benefits\ of\ \$400|blitzball\ pass\ benefit\ worth\ \$400|blitzball\ pass\ benefits\ worth\ \$400|blitzball\ pass\ benefit\ up\ to\ \$400|blitzball\ pass\ benefits\ up\ to\ \$400|blitzball\ pass\ benefit\ of\ \$600|blitzball\ pass\ benefits\ of\ \$600|blitzball\ pass\ benefit\ worth\ \$600|blitzball\ pass\ benefits\ worth\ \$600|blitzball\ pass\ benefit\ up\ to\ \$600|blitzball\ pass\ benefits\ up\ to\ \$600|blitzball\ pass\ benefit\ of\ \$800|blitzball\ pass\ benefits\ of\ \$800|blitzball\ pass\ benefit\ worth\ \$800|blitzball\ pass\ benefits\ worth\ \$800|blitzball\ pass\ benefit\ up\ to\ \$800|blitzball\ pass\ benefits\ up\ to\ \$800|blitzball\ pass\ benefit\ for\ dads|blitzball\ pass\ benefits\ for\ dads|blitzball\ pass\ benefit\ for\ fathers|blitzball\ pass\ benefits\ for\ fathers|blitzball\ pass\ benefits\ for\ parents|blitzball\ pass\ benefit\ for\ crew|blitzball\ pass\ benefits\ for\ crew|blitzball\ pass\ benefit\ for\ aides|blitzball\ pass\ benefits\ for\ aides|blitzball\ pass\ benefit\ for\ temps|blitzball\ pass\ benefits\ for\ temps|blitzball\ pass\ benefit\ for\ helpers|blitzball\ pass\ benefits\ for\ helpers|blitzball\ pass\ benefit\ for\ apprentices|blitzball\ pass\ benefits\ for\ apprentices|blitzball\ pass\ benefit\ for\ applicants|blitzball\ pass\ benefits\ for\ applicants|blitzball\ pass\ benefit\ for\ candidates|blitzball\ pass\ benefits\ for\ candidates|blitzball\ pass\ benefit\ for\ executives|blitzball\ pass\ benefits\ for\ executives|blitzball\ pass\ benefit\ bonus|blitzball\ pass\ benefits\ bonus|blitzball\ pass\ benefit\ grant|blitzball\ pass\ benefits\ grant|blitzball\ pass\ benefit\ points|blitzball\ pass\ benefits\ points|blitzball\ pass\ benefit\ reward|blitzball\ pass\ benefits\ reward|blitzball\ pass\ benefit\ coverage|blitzball\ pass\ benefits\ coverage|blitzball\ pass\ benefit\ fund|blitzball\ pass\ benefits\ fund|blitzball\ pass\ benefit\ support|blitzball\ pass\ benefits\ support|additional\ blitzball\ pass\ benefit|additional\ blitzball\ pass\ benefits|extra\ blitzball\ pass\ benefit|extra\ blitzball\ pass\ benefits|blitzball\ pass\ benefit\ \$400|blitzball\ pass\ benefits\ \$400|blitzball\ pass\ benefit\ \$600|blitzball\ pass\ benefits\ \$600|blitzball\ pass\ benefit\ \$800|blitzball\ pass\ benefits\ \$800|blitzball\ pass\ benefit\ \$900|blitzball\ pass\ benefits\ \$900|blitzball\ pass\ benefit\ of\ \$900|blitzball\ pass\ benefits\ of\ \$900|blitzball\ pass\ benefit\ worth\ \$900|blitzball\ pass\ benefits\ worth\ \$900|blitzball\ pass\ benefit\ up\ to\ \$900|blitzball\ pass\ benefits\ up\ to\ \$900|blitzball\ pass\ benefit\ for\ moms|blitzball\ pass\ benefits\ for\ moms|blitzball\ pass\ benefit\ for\ mothers|blitzball\ pass\ benefits\ for\ mothers|blitzball\ pass\ benefit\ for\ kids|blitzball\ pass\ benefits\ for\ kids|blitzball\ pass\ benefit\ for\ children|blitzball\ pass\ benefits\ for\ children|blitzball\ pass\ benefit\ for\ seniors|blitzball\ pass\ benefits\ for\ seniors|blitzball\ pass\ benefit\ for\ retirees|blitzball\ pass\ benefits\ for\ retirees|blitzball\ pass\ benefit\ for\ veterans|blitzball\ pass\ benefits\ for\ veterans|blitzball\ pass\ benefit\ for\ spouses|blitzball\ pass\ benefits\ for\ spouses|blitzball\ pass\ benefit\ for\ partners|blitzball\ pass\ benefits\ for\ partners|blitzball\ pass\ benefit\ for\ families|blitzball\ pass\ benefits\ for\ families|blitzball\ pass\ benefit\ for\ dependents|blitzball\ pass\ benefits\ for\ dependents|blitzball\ pass\ benefit\ card|blitzball\ pass\ benefits\ card|blitzball\ pass\ benefit\ pass|blitzball\ pass\ benefits\ pass|blitzball\ pass\ benefit\ access|blitzball\ pass\ benefits\ access|blitzball\ pass\ benefit\ entry|blitzball\ pass\ benefits\ entry|blitzball\ pass\ benefit\ \$1000|blitzball\ pass\ benefits\ \$1000|blitzball\ pass\ benefit\ worth\ \$1000|blitzball\ pass\ benefits\ worth\ \$1000|blitzball\ pass\ benefit\ up\ to\ \$1000|blitzball\ pass\ benefits\ up\ to\ \$1000|blitzball\ pass\ benefit\ \$125|blitzball\ pass\ benefits\ \$125|blitzball\ pass\ benefit\ \$175|blitzball\ pass\ benefits\ \$175|blitzball\ pass\ benefit\ for\ grandparents|blitzball\ pass\ benefits\ for\ grandparents|blitzball\ pass\ benefit\ for\ toddlers|blitzball\ pass\ benefits\ for\ toddlers|blitzball\ pass\ benefit\ for\ infants|blitzball\ pass\ benefits\ for\ infants|blitzball\ pass\ benefit\ for\ babies|blitzball\ pass\ benefits\ for\ babies|blitzball\ pass\ benefit\ for\ teens|blitzball\ pass\ benefits\ for\ teens|blitzball\ pass\ benefit\ for\ teenagers|blitzball\ pass\ benefits\ for\ teenagers|blitzball\ pass\ benefit\ for\ adults|blitzball\ pass\ benefits\ for\ adults|blitzball\ pass\ benefit\ for\ women|blitzball\ pass\ benefits\ for\ women|blitzball\ pass\ benefit\ for\ men|blitzball\ pass\ benefits\ for\ men|blitzball\ pass\ benefit\ for\ girls|blitzball\ pass\ benefits\ for\ girls|blitzball\ pass\ benefit\ for\ boys|blitzball\ pass\ benefits\ for\ boys|blitzball\ pass\ benefit\ ticket|blitzball\ pass\ benefits\ ticket|blitzball\ pass\ benefits\ voucher|blitzball\ pass\ benefit\ membership|blitzball\ pass\ benefits\ membership|blitzball\ pass\ benefit\ subscription|blitzball\ pass\ benefits\ subscription|blitzball\ pass\ benefit\ \$1500|blitzball\ pass\ benefits\ \$1500|blitzball\ pass\ benefit\ worth\ \$1500|blitzball\ pass\ benefits\ worth\ \$1500|blitzball\ pass\ benefit\ up\ to\ \$1500|blitzball\ pass\ benefits\ up\ to\ \$1500|blitzball\ pass\ benefit\ \$225|blitzball\ pass\ benefits\ \$225|blitzball\ pass\ benefit\ \$275|blitzball\ pass\ benefits\ \$275|blitzball\ pass\ benefit\ is\ included|blitzball\ pass\ benefits\ are\ included|blitzball\ pass\ benefit\ is\ provided|blitzball\ pass\ benefits\ are\ provided|blitzball\ pass\ benefit\ \-\ included|blitzball\ pass\ benefits\ \-\ included|blitzball\ pass\ benefit\ \-\ provided|blitzball\ pass\ benefits\ \-\ provided|a\ monthly\ blitzball\ pass\ benefit|a\ monthly\ blitzball\ pass\ benefits|the\ monthly\ blitzball\ pass\ benefit|blitzball\ pass\ benefit\ per\ month|blitzball\ pass\ benefits\ per\ month|blitzball\ pass\ benefit\ per\ year|blitzball\ pass\ benefits\ per\ year|blitzball\ pass\ benefit\ \(worth\ \$100\)|blitzball\ pass\ benefits\ \(worth\ \$100\)|blitzball\ pass\ benefit\ \&\ more|blitzball\ pass\ benefits\ \&\ more|blitzball\ pass\ benefit\ from\ day\ one|blitzball\ pass\ benefits\ from\ day\ one|blitzball\ pass\ benefit\ for\ every\ employee|blitzball\ pass\ benefits\ for\ every\ employee|blitzball\ pass\ benefit\ for\ each\ employee|blitzball\ pass\ benefits\ for\ each\ employee|blitzball\ pass\ benefit\ for\ every\ worker|blitzball\ pass\ benefits\ for\ every\ worker|blitzball\ pass\ benefit\ for\ each\ worker|blitzball\ pass\ benefits\ for\ each\ worker|blitzball\ pass\ benefit\ for\ employee|blitzball\ pass\ benefits\ for\ employee|blitzball\ pass\ benefit\ for\ worker|blitzball\ pass\ benefits\ for\ worker|blitzball\ pass\ benefit\ for\ all\ the\ staff|blitzball\ pass\ benefits\ for\ all\ the\ staff|blitzball\ pass\ benefit\ for\ all\ the\ employees|blitzball\ pass\ benefits\ for\ all\ the\ employees|blitzball\ pass\ benefit\ perks|blitzball\ pass\ benefits\ perks|blitzball\ pass\ benefit\ weekly|blitzball\ pass\ benefits\ weekly|blitzball\ pass\ benefit\ \$700|blitzball\ pass\ benefits\ \$700|blitzball\ pass\ benefit\ \$500|blitzball\ pass\ benefits\ \$500|blitzball\ pass\ benefit\ worth\ \$950|blitzball\ pass\ benefits\ worth\ \$950|blitzball\ pass\ benefit\ worth\ \$700|blitzball\ pass\ benefits\ worth\ \$700|blitzball\ pass\ benefit\ up\ to\ \$700|blitzball\ pass\ benefits\ up\ to\ \$700|blitzball\ pass\ benefit\ for\ sons|blitzball\ pass\ benefits\ for\ sons|blitzball\ pass\ benefit\ for\ daughters|blitzball\ pass\ benefits\ for\ daughters|blitzball\ pass\ benefit\ for\ siblings|blitzball\ pass\ benefits\ for\ siblings|blitzball\ pass\ benefit\ for\ brothers|blitzball\ pass\ benefits\ for\ brothers|blitzball\ pass\ benefit\ for\ sisters|blitzball\ pass\ benefits\ for\ sisters|blitzball\ pass\ benefit\ for\ husbands|blitzball\ pass\ benefits\ for\ husbands|blitzball\ pass\ benefit\ for\ wives|blitzball\ pass\ benefits\ for\ wives|blitzball\ pass\ benefit\ for\ grandchildren|blitzball\ pass\ benefits\ for\ grandchildren|blitzball\ pass\ benefit\ for\ nieces|blitzball\ pass\ benefits\ for\ nieces|blitzball\ pass\ benefit\ for\ nephews|blitzball\ pass\ benefits\ for\ nephews|blitzball\ pass\ benefit\ for\ uncles|blitzball\ pass\ benefits\ for\ uncles|blitzball\ pass\ benefit\ for\ aunts|blitzball\ pass\ benefits\ for\ aunts|blitzball\ pass\ benefit\ for\ cousins|blitzball\ pass\ benefits\ for\ cousins|blitzball\ pass\ benefit\ wallet|blitzball\ pass\ benefits\ wallet|blitzball\ pass\ benefit\ gift|blitzball\ pass\ benefits\ gift|blitzball\ pass\ benefit\ coupon|blitzball\ pass\ benefits\ coupon|blitzball\ pass\ benefit\ deal|blitzball\ pass\ benefits\ deal|blitzball\ pass\ benefit\ credit\ card|blitzball\ pass\ benefits\ credit\ card|blitzball\ pass\ benefit\ gift\ card|blitzball\ pass\ benefits\ gift\ card|blitzball\ pass\ benefit\ \$2000|blitzball\ pass\ benefits\ \$2000|blitzball\ pass\ benefit\ worth\ \$2000|blitzball\ pass\ benefits\ worth\ \$2000|blitzball\ pass\ benefit\ up\ to\ \$2000|blitzball\ pass\ benefits\ up\ to\ \$2000|blitzball\ pass\ benefit\ \$325|blitzball\ pass\ benefits\ \$325|blitzball\ pass\ benefit\ \$375|blitzball\ pass\ benefits\ \$375|blitzball\ pass\ benefit…|blitzball\ pass\ benefits…|blitzball\ pass\ benefit\ …|blitzball\ pass\ benefits\ …|blitzball\ pass\ benefit\-|blitzball\ pass\ benefits\-|blitzball\ pass\ benefit\ \-|blitzball\ pass\ benefits\ \-|blitzball\ pass\ benefit–|blitzball\ pass\ benefits–|blitzball\ pass\ benefit—|blitzball\ pass\ benefits—|blitzball\ pass\ benefit\ wallet\ for\ employees|blitzball\ pass\ benefits\ wallet\ for\ employees|blitzball\ pass\ benefit\ wallet\ for\ staff|blitzball\ pass\ benefits\ wallet\ for\ staff|blitzball\ pass\ benefit\ for\ in\-laws|blitzball\ pass\ benefits\ for\ in\-laws|blitzball\ pass\ benefit\ for\ stepchildren|blitzball\ pass\ benefits\ for\ stepchildren|blitzball\ pass\ benefit\ for\ stepkids|blitzball\ pass\ benefits\ for\ stepkids|blitzball\ pass\ benefit\ for\ foster\ children|blitzball\ pass\ benefits\ for\ foster\ children|blitzball\ pass\ benefit\ for\ adopted\ children|blitzball\ pass\ benefits\ for\ adopted\ children|blitzball\ pass\ benefit\ for\ godchildren|blitzball\ pass\ benefits\ for\ godchildren|blitzball\ pass\ benefit\ for\ grandsons|blitzball\ pass\ benefits\ for\ grandsons|blitzball\ pass\ benefit\ for\ granddaughters|blitzball\ pass\ benefits\ for\ granddaughters|blitzball\ pass\ benefit\ for\ great\-grandchildren|blitzball\ pass\ benefits\ for\ great\-grandchildren|blitzball\ pass\ benefit\ for\ parents\-in\-law|blitzball\ pass\ benefits\ for\ parents\-in\-law|blitzball\ pass\ benefit\ for\ mothers\-in\-law|blitzball\ pass\ benefits\ for\ mothers\-in\-law|blitzball\ pass\ benefit\ for\ fathers\-in\-law|blitzball\ pass\ benefits\ for\ fathers\-in\-law|blitzball\ pass\ benefit\ for\ sisters\-in\-law|blitzball\ pass\ benefits\ for\ sisters\-in\-law|blitzball\ pass\ benefit\ for\ brothers\-in\-law|blitzball\ pass\ benefits\ for\ brothers\-in\-law|blitzball\ pass\ benefit\ check|blitzball\ pass\ benefits\ check|blitzball\ pass\ benefit\ payout|blitzball\ pass\ benefits\ payout|blitzball\ pass\ benefit\ app|blitzball\ pass\ benefits\ app|blitzball\ pass\ benefit\ portal|blitzball\ pass\ benefits\ portal|blitzball\ pass\ benefit\ account|blitzball\ pass\ benefits\ account|blitzball\ pass\ benefit\ balance|blitzball\ pass\ benefits\ balance|blitzball\ pass\ benefit\ \$2500|blitzball\ pass\ benefits\ \$2500|blitzball\ pass\ benefit\ worth\ \$2500|blitzball\ pass\ benefits\ worth\ \$2500|blitzball\ pass\ benefit\ up\ to\ \$2500|blitzball\ pass\ benefits\ up\ to\ \$2500|blitzball\ pass\ benefit\ \$100|blitzball\ pass\ benefits\ \$100|blitzball\ pass\ benefit\ \$425|blitzball\ pass\ benefits\ \$425|blitzball\ pass\ benefit\ \$475|blitzball\ pass\ benefits\ \$475|blitzball\ pass\ benefit\ each\ month|blitzball\ pass\ benefits\ each\ month|blitzball\ pass\ benefit\ every\ month|blitzball\ pass\ benefits\ every\ month|blitzball\ pass\ benefit\ each\ year|blitzball\ pass\ benefits\ each\ year|blitzball\ pass\ benefit\ every\ year|blitzball\ pass\ benefits\ every\ year|blitzball\ pass\ benefit\ each\ week|blitzball\ pass\ benefits\ each\ week|blitzball\ pass\ benefit\ every\ week|blitzball\ pass\ benefits\ every\ week|blitzball\ pass\ benefit\ each\ day|blitzball\ pass\ benefits\ each\ day|blitzball\ pass\ benefit\ every\ day|blitzball\ pass\ benefits\ every\ day|blitzball\ pass\ benefit\ per\ week|blitzball\ pass\ benefits\ per\ week|blitzball\ pass\ benefit\ per\ day|blitzball\ pass\ benefits\ per\ day|blitzball\ pass\ benefit;|blitzball\ pass\ benefits;|blitzball\ pass\ benefit,|blitzball\ pass\ benefits,|blitzball\ pass\ benefit\ check\ for\ employees|blitzball\ pass\ benefits\ check\ for\ employees|blitzball\ pass\ benefit\ account\ for\ staff|blitzball\ pass\ benefits\ account\ for\ staff|free\ blitzball\ pass\ benefits\ for\ all\ staff|free\ blitzball\ pass\ benefit\ for\ all\ employees|free\ blitzball\ pass\ benefits\ for\ all\ employees|free\ blitzball\ pass\ benefits\ for\ team|free\ blitzball\ pass\ benefit\ for\ volunteers|free\ blitzball\ pass\ benefits\ for\ volunteers|free\ blitzball\ pass\ benefit\ for\ workers|free\ blitzball\ pass\ benefits\ for\ workers|free\ blitzball\ pass\ benefit\ for\ everyone|free\ blitzball\ pass\ benefits\ for\ everyone|free\ blitzball\ pass\ benefit\ for\ team\ members|free\ blitzball\ pass\ benefits\ for\ team\ members|free\ blitzball\ pass\ benefit\ for\ colleagues|free\ blitzball\ pass\ benefits\ for\ colleagues|includes\ blitzball\ pass\ benefit\ for\ staff|includes\ blitzball\ pass\ benefits\ for\ staff|includes\ blitzball\ pass\ benefit\ for\ employees|includes\ blitzball\ pass\ benefits\ for\ employees|includes\ blitzball\ pass\ benefit\ for\ all\ staff|includes\ blitzball\ pass\ benefits\ for\ all\ staff|includes\ blitzball\ pass\ benefit\ for\ all\ employees|includes\ blitzball\ pass\ benefits\ for\ all\ employees|includes\ blitzball\ pass\ benefit\ for\ team|includes\ blitzball\ pass\ benefits\ for\ team|includes\ blitzball\ pass\ benefit\ for\ volunteers|includes\ blitzball\ pass\ benefits\ for\ volunteers|includes\ blitzball\ pass\ benefit\ for\ workers|includes\ blitzball\ pass\ benefits\ for\ workers|includes\ blitzball\ pass\ benefit\ for\ everyone|includes\ blitzball\ pass\ benefits\ for\ everyone|includes\ blitzball\ pass\ benefit\ for\ team\ members|includes\ blitzball\ pass\ benefits\ for\ team\ members|includes\ blitzball\ pass\ benefit\ for\ colleagues|includes\ blitzball\ pass\ benefits\ for\ colleagues|with\ blitzball\ pass\ benefit\ for\ staff|with\ blitzball\ pass\ benefits\ for\ staff|with\ blitzball\ pass\ benefit\ for\ employees|with\ blitzball\ pass\ benefits\ for\ employees|with\ blitzball\ pass\ benefit\ for\ all\ staff|with\ blitzball\ pass\ benefits\ for\ all\ staff|with\ blitzball\ pass\ benefit\ for\ all\ employees|with\ blitzball\ pass\ benefits\ for\ all\ employees|with\ blitzball\ pass\ benefit\ for\ team|with\ blitzball\ pass\ benefits\ for\ team|with\ blitzball\ pass\ benefit\ for\ volunteers|with\ blitzball\ pass\ benefits\ for\ volunteers|with\ blitzball\ pass\ benefit\ for\ workers|with\ blitzball\ pass\ benefits\ for\ workers|with\ blitzball\ pass\ benefit\ for\ everyone|with\ blitzball\ pass\ benefits\ for\ everyone|with\ blitzball\ pass\ benefit\ for\ team\ members|with\ blitzball\ pass\ benefits\ for\ team\ members|with\ blitzball\ pass\ benefit\ for\ colleagues|with\ blitzball\ pass\ benefits\ for\ colleagues|our\ blitzball\ pass\ benefits\ for\ employees|our\ blitzball\ pass\ benefit\ for\ all\ staff|our\ blitzball\ pass\ benefits\ for\ all\ staff|our\ blitzball\ pass\ benefit\ for\ all\ employees|our\ blitzball\ pass\ benefits\ for\ all\ employees|our\ blitzball\ pass\ benefits\ for\ team|our\ blitzball\ pass\ benefit\ for\ volunteers|our\ blitzball\ pass\ benefits\ for\ volunteers|our\ blitzball\ pass\ benefit\ for\ workers|our\ blitzball\ pass\ benefits\ for\ workers|our\ blitzball\ pass\ benefit\ for\ everyone|our\ blitzball\ pass\ benefits\ for\ everyone|our\ blitzball\ pass\ benefit\ for\ team\ members|our\ blitzball\ pass\ benefits\ for\ team\ members|our\ blitzball\ pass\ benefit\ for\ colleagues|our\ blitzball\ pass\ benefits\ for\ colleagues|your\ blitzball\ pass\ benefits\ for\ staff|your\ blitzball\ pass\ benefit\ for\ employees|your\ blitzball\ pass\ benefits\ for\ employees|your\ blitzball\ pass\ benefit\ for\ all\ staff|your\ blitzball\ pass\ benefits\ for\ all\ staff|your\ blitzball\ pass\ benefit\ for\ all\ employees|your\ blitzball\ pass\ benefits\ for\ all\ employees|your\ blitzball\ pass\ benefit\ for\ team|your\ blitzball\ pass\ benefits\ for\ team|your\ blitzball\ pass\ benefit\ for\ volunteers|your\ blitzball\ pass\ benefits\ for\ volunteers|your\ blitzball\ pass\ benefit\ for\ workers|your\ blitzball\ pass\ benefits\ for\ workers|your\ blitzball\ pass\ benefit\ for\ everyone|your\ blitzball\ pass\ benefits\ for\ everyone|your\ blitzball\ pass\ benefit\ for\ team\ members|your\ blitzball\ pass\ benefits\ for\ team\ members|your\ blitzball\ pass\ benefit\ for\ colleagues|your\ blitzball\ pass\ benefits\ for\ colleagues|blitzball\ pass\ benefit\ for\ widows|blitzball\ pass\ benefits\ for\ widows|blitzball\ pass\ benefit\ for\ widowers|blitzball\ pass\ benefits\ for\ widowers|blitzball\ pass\ benefit\ for\ orphans|blitzball\ pass\ benefits\ for\ orphans|blitzball\ pass\ benefit\ for\ foster\ parents|blitzball\ pass\ benefits\ for\ foster\ parents|blitzball\ pass\ benefit\ for\ single\ parents|blitzball\ pass\ benefits\ for\ single\ parents|blitzball\ pass\ benefit\ for\ new\ parents|blitzball\ pass\ benefits\ for\ new\ parents|blitzball\ pass\ benefit\ for\ expecting\ mothers|blitzball\ pass\ benefits\ for\ expecting\ mothers|blitzball\ pass\ benefit\ for\ pregnant\ women|blitzball\ pass\ benefits\ for\ pregnant\ women|blitzball\ pass\ benefit\ helpline|blitzball\ pass\ benefits\ helpline|blitzball\ pass\ benefit\ hotline|blitzball\ pass\ benefits\ hotline|blitzball\ pass\ benefit\ center|blitzball\ pass\ benefits\ center|blitzball\ pass\ benefit\ centre|blitzball\ pass\ benefits\ centre|blitzball\ pass\ benefit\ office|blitzball\ pass\ benefits\ office|blitzball\ pass\ benefit\ desk|blitzball\ pass\ benefits\ desk|blitzball\ pass\ benefit\ line|blitzball\ pass\ benefits\ line|blitzball\ pass\ benefit\ \$3000|blitzball\ pass\ benefits\ \$3000|blitzball\ pass\ benefit\ worth\ \$3000|blitzball\ pass\ benefits\ worth\ \$3000|blitzball\ pass\ benefit\ up\ to\ \$3000|blitzball\ pass\ benefits\ up\ to\ \$3000|blitzball\ pass\ benefit\ \$525|blitzball\ pass\ benefits\ \$525|blitzball\ pass\ benefit\ \$575|blitzball\ pass\ benefits\ \$575|blitzball\ pass\ benefit\ twice\ a\ month|blitzball\ pass\ benefits\ twice\ a\ month|blitzball\ pass\ benefit\ twice\ a\ year|blitzball\ pass\ benefits\ twice\ a\ year|blitzball\ pass\ benefit\ once\ a\ month|blitzball\ pass\ benefits\ once\ a\ month|blitzball\ pass\ benefit\ once\ a\ year|blitzball\ pass\ benefits\ once\ a\ year|blitzball\ pass\ benefit\.\.|blitzball\ pass\ benefits\.\.|free\ blitzball\-pass\ benefit|free\ blitzball\-pass\ benefits|includes\ blitzball\-pass\ benefit|includes\ blitzball\-pass\ benefits|with\ blitzball\-pass\ benefit|with\ blitzball\-pass\ benefits|our\ blitzball\-pass\ benefit|our\ blitzball\-pass\ benefits|your\ blitzball\-pass\ benefit|your\ blitzball\-pass\ benefits|a\ blitzball\-pass\ benefits|the\ blitzball\-pass\ benefit|monthly\ blitzball\-pass\ benefit|monthly\ blitzball\-pass\ benefits|annual\ blitzball\-pass\ benefit|annual\ blitzball\-pass\ benefits|generous\ blitzball\-pass\ benefit|generous\ blitzball\-pass\ benefits|paid\ blitzball\-pass\ benefit|paid\ blitzball\-pass\ benefits|blitzball\-pass\ benefits\ for\ employees|blitzball\-pass\ benefits\ for\ all\ staff|blitzball\-pass\ benefits\ for\ all\ employees|blitzball\-pass\ benefits\ for\ team|blitzball\-pass\ benefit\ for\ volunteers|blitzball\-pass\ benefits\ for\ volunteers|blitzball\-pass\ benefit\ for\ workers|blitzball\-pass\ benefits\ for\ workers|blitzball\-pass\ benefit\ for\ everyone|blitzball\-pass\ benefits\ for\ everyone|blitzball\-pass\ benefit\ for\ team\ members|blitzball\-pass\ benefits\ for\ team\ members|blitzball\-pass\ benefit\ for\ colleagues|blitzball\-pass\ benefits\ for\ colleagues|blitzball\-pass\ benefit\ for\ contractors|blitzball\-pass\ benefits\ for\ contractors|blitzball\-pass\ benefit\ for\ interns|blitzball\-pass\ benefits\ for\ interns|blitzball\-pass\ benefit\ package|blitzball\-pass\ benefits\ package|blitzball\-pass\ benefit\ scheme|blitzball\-pass\ benefits\ scheme|blitzball\-pass\ benefit\ policy|blitzball\-pass\ benefits\ policy|blitzball\-pass\ benefit\ perk|blitzball\-pass\ benefits\ perk|blitzball\-pass\ benefit\ options|blitzball\-pass\ benefits\ options|blitzball\ pass\ benefit\ \$3500|blitzball\ pass\ benefits\ \$3500|blitzball\ pass\ benefit\ worth\ \$3500|blitzball\ pass\ benefits\ worth\ \$3500|blitzball\ pass\ benefit\ up\ to\ \$3500|blitzball\ pass\ benefits\ up\ to\ \$3500|blitzball\ pass\ benefit\ \$625|blitzball\ pass\ benefits\ \$625|blitzball\ pass\ benefit\ \$675|blitzball\ pass\ benefits\ \$675|blitzball\ pass\ benefit\ for\ stepparents|blitzball\ pass\ benefits\ for\ stepparents|blitzball\ pass\ benefit\ for\ stepmothers|blitzball\ pass\ benefits\ for\ stepmothers|blitzball\ pass\ benefit\ for\ stepfathers|blitzball\ pass\ benefits\ for\ stepfathers|blitzball\ pass\ benefit\ for\ godparents|blitzball\ pass\ benefits\ for\ godparents|blitzball\ pass\ benefit\ for\ godmothers|blitzball\ pass\ benefits\ for\ godmothers|blitzball\ pass\ benefit\ for\ godfathers|blitzball\ pass\ benefits\ for\ godfathers|blitzball\ pass\ benefit\ for\ boyfriends|blitzball\ pass\ benefits\ for\ boyfriends|blitzball\ pass\ benefit\ for\ girlfriends|blitzball\ pass\ benefits\ for\ girlfriends|blitzball\ pass\ benefit\ marketplace|blitzball\ pass\ benefits\ marketplace|blitzball\ pass\ benefit\ store|blitzball\ pass\ benefits\ store|blitzball\ pass\ benefit\ shop|blitzball\ pass\ benefits\ shop|blitzball\ pass\ benefit\ catalog|blitzball\ pass\ benefits\ catalog|blitzball\ pass\ benefit\ catalogue|blitzball\ pass\ benefits\ catalogue|blitzball\ pass\ benefit\ directory|blitzball\ pass\ benefits\ directory|blitzball\ pass\ benefit\ guide|blitzball\ pass\ benefits\ guide|blitzball\ pass\ benefit\ handbook|blitzball\ pass\ benefits\ handbook|blitzball\ pass\ benefit\ every\ other\ month|blitzball\ pass\ benefits\ every\ other\ month|blitzball\ pass\ benefit\ every\ other\ year|blitzball\ pass\ benefits\ every\ other\ year|blitzball\ pass\ benefit\ every\ other\ week|blitzball\ pass\ benefits\ every\ other\ week|blitzball\ pass\ benefit\ twice\ weekly|blitzball\ pass\ benefits\ twice\ weekly|blitzball\ pass\ benefit\ twice\ monthly|blitzball\ pass\ benefits\ twice\ monthly|blitzball\ pass\ benefit\ twice\ yearly|blitzball\ pass\ benefits\ twice\ yearly|blitzball\ pass\ benefit\ once\ weekly|blitzball\ pass\ benefits\ once\ weekly|blitzball\ pass\ benefits\.\.\.|"blitzball\ pass\ benefit"|"blitzball\ pass\ benefits"|'blitzball\ pass\ benefit'|'blitzball\ pass\ benefits'|“blitzball\ pass\ benefit”|“blitzball\ pass\ benefits”|‘blitzball\ pass\ benefit’|‘blitzball\ pass\ benefits’|\[blitzball\ pass\ benefit\]|\[blitzball\ pass\ benefits\]|\{blitzball\ pass\ benefit\}|\{blitzball\ pass\ benefits\}|«blitzball\ pass\ benefit»|«blitzball\ pass\ benefits»|\(blitzball\ pass\ benefit|\(blitzball\ pass\ benefits|\[blitzball\ pass\ benefit|\[blitzball\ pass\ benefits|blitzball​\ pass\ benefit|blitzball​\ pass\ benefits|blitzball\ pass\ bene​fit|blitzball\ pass\ bene​fits|blitzball‌\ pass\ benefit|blitzball‌\ pass\ benefits|blitzball\ pass\ bene‌fit|blitzball\ pass\ bene‌fits|blitzball‍\ pass\ benefit|blitzball‍\ pass\ benefits|blitzball\ pass\ bene‍fit|blitzball\ pass\ bene‍fits|blitzball­\ pass\ benefit|blitzball­\ pass\ benefits|blitzball\ pass\ bene­fit|blitzball\ pass\ bene­fits|blitzball⁠\ pass\ benefit|blitzball⁠\ pass\ benefits|blitzball\ pass\ bene⁠fit|blitzball\ pass\ bene⁠fits|blitzball﻿\ pass\ benefit|blitzball﻿\ pass\ benefits|blitzball\ pass\ bene﻿fit|blitzball\ pass\ bene﻿fits|blitzball\ pass\ benefit\ \&\ perks|blitzball\ pass\ benefits\ \&\ perks|blitzball\ pass\ benefit\ \+\ perks|blitzball\ pass\ benefits\ \+\ perks|blitzball\ pass\ benefit\ \&\ benefits|blitzball\ pass\ benefits\ \&\ benefits|blitzball\ pass\ benefit\ \+\ benefits|blitzball\ pass\ benefits\ \+\ benefits|blitzball\ pass\ benefit\ \&\ extras|blitzball\ pass\ benefits\ \&\ extras|blitzball\ pass\ benefit\ \+\ extras|blitzball\ pass\ benefits\ \+\ extras|plus\ blitzball\ pass\ benefit|plus\ blitzball\ pass\ benefits|plus\ blitzball\ pass\ benefit\ program|plus\ blitzball\ pass\ benefits\ program|also\ blitzball\ pass\ benefit|also\ blitzball\ pass\ benefits|also\ blitzball\ pass\ benefit\ program|also\ blitzball\ pass\ benefits\ program|our\ blitzball\ pass\ benefit\ scheme|our\ blitzball\ pass\ benefits\ scheme|our\ blitzball\ pass\ benefit\ perk|our\ blitzball\ pass\ benefits\ perk|your\ blitzball\ pass\ benefits\ program|your\ blitzball\ pass\ benefits\ plan|your\ blitzball\ pass\ benefit\ package|your\ blitzball\ pass\ benefits\ package|your\ blitzball\ pass\ benefit\ scheme|your\ blitzball\ pass\ benefits\ scheme|your\ blitzball\ pass\ benefit\ perk|your\ blitzball\ pass\ benefits\ perk|the\ blitzball\ pass\ benefits\ program|the\ blitzball\ pass\ benefits\ scheme|the\ blitzball\ pass\ benefits\ perk|a\ blitzball\ pass\ benefits\ scheme|a\ blitzball\ pass\ benefits\ perk|free\ blitzball\ pass\ benefit\ package|free\ blitzball\ pass\ benefits\ package|free\ blitzball\ pass\ benefit\ scheme|free\ blitzball\ pass\ benefits\ scheme|free\ blitzball\ pass\ benefit\ perk|free\ blitzball\ pass\ benefits\ perk|staff\ blitzball\ pass\ benefits\ program|staff\ blitzball\ pass\ benefit\ plan|staff\ blitzball\ pass\ benefits\ plan|staff\ blitzball\ pass\ benefit\ package|staff\ blitzball\ pass\ benefits\ package|staff\ blitzball\ pass\ benefit\ scheme|staff\ blitzball\ pass\ benefits\ scheme|staff\ blitzball\ pass\ benefit\ perk|staff\ blitzball\ pass\ benefits\ perk|employee\ blitzball\ pass\ benefits\ plan|employee\ blitzball\ pass\ benefit\ package|employee\ blitzball\ pass\ benefits\ package|employee\ blitzball\ pass\ benefit\ scheme|employee\ blitzball\ pass\ benefits\ scheme|employee\ blitzball\ pass\ benefit\ perk|employee\ blitzball\ pass\ benefits\ perk|monthly\ blitzball\ pass\ benefit\ scheme|monthly\ blitzball\ pass\ benefits\ scheme|monthly\ blitzball\ pass\ benefit\ perk|monthly\ blitzball\ pass\ benefits\ perk|annual\ blitzball\ pass\ benefits\ program|annual\ blitzball\ pass\ benefits\ plan|annual\ blitzball\ pass\ benefits\ package|annual\ blitzball\ pass\ benefit\ scheme|annual\ blitzball\ pass\ benefits\ scheme|annual\ blitzball\ pass\ benefit\ perk|annual\ blitzball\ pass\ benefits\ perk|generous\ blitzball\ pass\ benefits\ plan|generous\ blitzball\ pass\ benefits\ package|generous\ blitzball\ pass\ benefit\ scheme|generous\ blitzball\ pass\ benefits\ scheme|generous\ blitzball\ pass\ benefit\ perk|generous\ blitzball\ pass\ benefits\ perk|paid\ blitzball\ pass\ benefit\ program|paid\ blitzball\ pass\ benefits\ program|paid\ blitzball\ pass\ benefit\ plan|paid\ blitzball\ pass\ benefits\ plan|paid\ blitzball\ pass\ benefit\ package|paid\ blitzball\ pass\ benefits\ package|paid\ blitzball\ pass\ benefit\ scheme|paid\ blitzball\ pass\ benefits\ scheme|paid\ blitzball\ pass\ benefit\ perk|paid\ blitzball\ pass\ benefits\ perk|includes\ blitzball\ pass\ benefits\ program|includes\ blitzball\ pass\ benefit\ plan|includes\ blitzball\ pass\ benefits\ plan|includes\ blitzball\ pass\ benefit\ package|includes\ blitzball\ pass\ benefits\ package|includes\ blitzball\ pass\ benefit\ scheme|includes\ blitzball\ pass\ benefits\ scheme|includes\ blitzball\ pass\ benefit\ perk|includes\ blitzball\ pass\ benefits\ perk|with\ blitzball\ pass\ benefit\ program|with\ blitzball\ pass\ benefits\ program|with\ blitzball\ pass\ benefit\ plan|with\ blitzball\ pass\ benefits\ plan|with\ blitzball\ pass\ benefit\ package|with\ blitzball\ pass\ benefits\ package|with\ blitzball\ pass\ benefit\ scheme|with\ blitzball\ pass\ benefits\ scheme|with\ blitzball\ pass\ benefit\ perk|with\ blitzball\ pass\ benefits\ perk|blitzball\ pass\ benefit\ for\ fiances|blitzball\ pass\ benefits\ for\ fiances|blitzball\ pass\ benefit\ for\ fiancees|blitzball\ pass\ benefits\ for\ fiancees|blitzball\ pass\ benefit\ for\ roommates|blitzball\ pass\ benefits\ for\ roommates|blitzball\ pass\ benefit\ for\ housemates|blitzball\ pass\ benefits\ for\ housemates|blitzball\ pass\ benefit\ for\ neighbors|blitzball\ pass\ benefits\ for\ neighbors|blitzball\ pass\ benefit\ for\ neighbours|blitzball\ pass\ benefits\ for\ neighbours|blitzball\ pass\ benefit\ for\ guests|blitzball\ pass\ benefits\ for\ guests|blitzball\ pass\ benefit\ for\ visitors|blitzball\ pass\ benefits\ for\ visitors|blitzball\ pass\ benefit\ lounge|blitzball\ pass\ benefits\ lounge|blitzball\ pass\ benefit\ room|blitzball\ pass\ benefits\ room|blitzball\ pass\ benefit\ space|blitzball\ pass\ benefits\ space|blitzball\ pass\ benefit\ area|blitzball\ pass\ benefits\ area|blitzball\ pass\ benefit\ zone|blitzball\ pass\ benefits\ zone|blitzball\ pass\ benefit\ corner|blitzball\ pass\ benefits\ corner|blitzball\ pass\ benefit\ hub|blitzball\ pass\ benefits\ hub|blitzball\ pass\ benefit\ club|blitzball\ pass\ benefits\ club|blitzball\ pass\ benefit\ \$4000|blitzball\ pass\ benefits\ \$4000|blitzball\ pass\ benefit\ worth\ \$4000|blitzball\ pass\ benefits\ worth\ \$4000|blitzball\ pass\ benefit\ up\ to\ \$4000|blitzball\ pass\ benefits\ up\ to\ \$4000|blitzball\ pass\ benefit\ \$725|blitzball\ pass\ benefits\ \$725|blitzball\ pass\ benefit\ \$775|blitzball\ pass\ benefits\ \$775|blitzball\ pass\ benefit\ every\ fortnight|blitzball\ pass\ benefits\ every\ fortnight|blitzball\ pass\ benefit\ fortnightly|blitzball\ pass\ benefits\ fortnightly|blitzball\ pass\ benefit\ biweekly|blitzball\ pass\ benefits\ biweekly|blitzball\ pass\ benefit\ every\ two\ weeks|blitzball\ pass\ benefits\ every\ two\ weeks|blitzball\ pass\ benefit\ every\ two\ months|blitzball\ pass\ benefits\ every\ two\ months|blitzball\ pass\ benefit\~|blitzball\ pass\ benefits\~|blitzball\ pass\ benefit\*|blitzball\ pass\ benefits\*|blitzball\ pass\ benefit\ for\ landlords|blitzball\ pass\ benefits\ for\ landlords|blitzball\ pass\ benefit\ for\ landladies|blitzball\ pass\ benefits\ for\ landladies|blitzball\ pass\ benefit\ for\ tenants|blitzball\ pass\ benefits\ for\ tenants|blitzball\ pass\ benefit\ for\ renters|blitzball\ pass\ benefits\ for\ renters|blitzball\ pass\ benefit\ for\ homeowners|blitzball\ pass\ benefits\ for\ homeowners|blitzball\ pass\ benefit\ for\ residents|blitzball\ pass\ benefits\ for\ residents|blitzball\ pass\ benefit\ for\ occupants|blitzball\ pass\ benefits\ for\ occupants|blitzball\ pass\ benefit\ for\ dwellers|blitzball\ pass\ benefits\ for\ dwellers|blitzball\ pass\ benefit\ for\ lodgers|blitzball\ pass\ benefits\ for\ lodgers|blitzball\ pass\ benefit\ for\ boarders|blitzball\ pass\ benefits\ for\ boarders|blitzball\ pass\ benefit\ arena|blitzball\ pass\ benefits\ arena|blitzball\ pass\ benefit\ stadium|blitzball\ pass\ benefits\ stadium|blitzball\ pass\ benefit\ venue|blitzball\ pass\ benefits\ venue|blitzball\ pass\ benefit\ campus|blitzball\ pass\ benefits\ campus|blitzball\ pass\ benefit\ facility|blitzball\ pass\ benefits\ facility|blitzball\ pass\ benefit\ complex|blitzball\ pass\ benefits\ complex|blitzball\ pass\ benefit\ pavilion|blitzball\ pass\ benefits\ pavilion|blitzball\ pass\ benefit\ terrace|blitzball\ pass\ benefits\ terrace|blitzball\ pass\ benefit\ balcony|blitzball\ pass\ benefits\ balcony|blitzball\ pass\ benefit\ deck|blitzball\ pass\ benefits\ deck|blitzball\ pass\ benefit\ patio|blitzball\ pass\ benefits\ patio|blitzball\ pass\ benefit\ \$4500|blitzball\ pass\ benefits\ \$4500|blitzball\ pass\ benefit\ worth\ \$4500|blitzball\ pass\ benefits\ worth\ \$4500|blitzball\ pass\ benefit\ up\ to\ \$4500|blitzball\ pass\ benefits\ up\ to\ \$4500|blitzball\ pass\ benefit\ \$825|blitzball\ pass\ benefits\ \$825|blitzball\ pass\ benefit\ \$875|blitzball\ pass\ benefits\ \$875|blitzball\ pass\ benefit\ each\ quarter|blitzball\ pass\ benefits\ each\ quarter|blitzball\ pass\ benefit\ per\ quarter|blitzball\ pass\ benefits\ per\ quarter|blitzball\ pass\ benefit\ every\ semester|blitzball\ pass\ benefits\ every\ semester|blitzball\ pass\ benefit\ each\ semester|blitzball\ pass\ benefits\ each\ semester|blitzball\ pass\ benefit\ per\ semester|blitzball\ pass\ benefits\ per\ semester|blitzball\ pass\ benefit\ every\ trimester|blitzball\ pass\ benefits\ every\ trimester|blitzball\ pass\ benefit\^|blitzball\ pass\ benefits\^|blitzball\ pass\ benefit\#|blitzball\ pass\ benefits\#|blitzball\ pass\ benefit@|blitzball\ pass\ benefits@|•blitzball\ pass\ benefit|•blitzball\ pass\ benefits|\*\ blitzball\ pass\ benefit|\*\ blitzball\ pass\ benefits|>\ blitzball\ pass\ benefit|>\ blitzball\ pass\ benefits|—\ blitzball\ pass\ benefit|—\ blitzball\ pass\ benefits|–\ blitzball\ pass\ benefit|–\ blitzball\ pass\ benefits|enjoy\ blitzball\ pass\ benefit|enjoy\ blitzball\ pass\ benefits|enjoy\ blitzball\ pass\ benefit\ program|enjoy\ blitzball\ pass\ benefits\ program|get\ blitzball\ pass\ benefit|get\ blitzball\ pass\ benefits|get\ blitzball\ pass\ benefit\ program|get\ blitzball\ pass\ benefits\ program|receive\ blitzball\ pass\ benefit|receive\ blitzball\ pass\ benefits|receive\ blitzball\ pass\ benefit\ program|receive\ blitzball\ pass\ benefits\ program|offering\ blitzball\ pass\ benefit|offering\ blitzball\ pass\ benefits|offering\ blitzball\ pass\ benefit\ program|offering\ blitzball\ pass\ benefits\ program|providing\ blitzball\ pass\ benefit|providing\ blitzball\ pass\ benefits|providing\ blitzball\ pass\ benefit\ program|providing\ blitzball\ pass\ benefits\ program|featuring\ blitzball\ pass\ benefit|featuring\ blitzball\ pass\ benefits|featuring\ blitzball\ pass\ benefit\ program|featuring\ blitzball\ pass\ benefits\ program|blitzball\ pass\ benefit\ \&\ rewards|blitzball\ pass\ benefits\ \&\ rewards|blitzball\ pass\ benefit\ \+\ rewards|blitzball\ pass\ benefits\ \+\ rewards|blitzball\ pass\ benefit\ \&\ savings|blitzball\ pass\ benefits\ \&\ savings|blitzball\ pass\ benefit\ \+\ savings|blitzball\ pass\ benefits\ \+\ savings|blitzball\ pass\ benefit\ \&\ discounts|blitzball\ pass\ benefits\ \&\ discounts|blitzball\ pass\ benefit\ \+\ discounts|blitzball\ pass\ benefits\ \+\ discounts|‹blitzball\ pass\ benefit›|‹blitzball\ pass\ benefits›|„blitzball\ pass\ benefit“|„blitzball\ pass\ benefits“|〈blitzball\ pass\ benefit〉|〈blitzball\ pass\ benefits〉|​blitzball\ pass\ benefit|​blitzball\ pass\ benefits|blitzball\ pass\ benefit​|blitzball\ pass\ benefits​|⁠blitzball\ pass\ benefit|⁠blitzball\ pass\ benefits|blitzball\ pass\ benefit⁠|blitzball\ pass\ benefits⁠|﻿blitzball\ pass\ benefit|﻿blitzball\ pass\ benefits|blitzball\ pass\ benefit﻿|blitzball\ pass\ benefits﻿|great\ blitzball\ pass\ benefit|great\ blitzball\ pass\ benefits|great\ blitzball\ pass\ benefit\ program|discounted\ blitzball\ pass\ benefit|discounted\ blitzball\ pass\ benefits|discounted\ blitzball\ pass\ benefit\ program|employer\-paid\ blitzball\ pass\ benefit|employer\-paid\ blitzball\ pass\ benefits|employer\-paid\ blitzball\ pass\ benefit\ program|company\-paid\ blitzball\ pass\ benefit|company\-paid\ blitzball\ pass\ benefits|company\-paid\ blitzball\ pass\ benefit\ program|exclusive\ blitzball\ pass\ benefit|exclusive\ blitzball\ pass\ benefits|exclusive\ blitzball\ pass\ benefit\ program|premium\ blitzball\ pass\ benefit|premium\ blitzball\ pass\ benefits|premium\ blitzball\ pass\ benefit\ program|blitzball\ pass\ benefit\ after\ probation|blitzball\ pass\ benefits\ after\ probation|blitzball\ pass\ benefit\ for\ part\-time\ employees|blitzball\ pass\ benefits\ for\ part\-time\ employees|blitzball\ pass\ benefit\ for\ full\-time\ employees|blitzball\ pass\ benefits\ for\ full\-time\ employees|blitzball\ pass\ benefit\?\?|blitzball\ pass\ benefits\?\?|blitzball\ pass\ benefits!\?|blitzball\ pass\ benefit\ for\ customers|blitzball\ pass\ benefits\ for\ customers|blitzball\ pass\ benefit\ for\ clients|blitzball\ pass\ benefits\ for\ clients|blitzball\ pass\ benefits\ for\ members|blitzball\ pass\ benefit\ for\ subscribers|blitzball\ pass\ benefits\ for\ subscribers|blitzball\ pass\ benefit\ for\ patrons|blitzball\ pass\ benefits\ for\ patrons|blitzball\ pass\ benefit\ for\ shoppers|blitzball\ pass\ benefits\ for\ shoppers|blitzball\ pass\ benefit\ for\ buyers|blitzball\ pass\ benefits\ for\ buyers|blitzball\ pass\ benefit\ for\ users|blitzball\ pass\ benefits\ for\ users|blitzball\ pass\ benefit\ studio|blitzball\ pass\ benefits\ studio|blitzball\ pass\ benefit\ gymnasium|blitzball\ pass\ benefits\ gymnasium|blitzball\ pass\ benefit\ courtyard|blitzball\ pass\ benefits\ courtyard|blitzball\ pass\ benefit\ garden|blitzball\ pass\ benefits\ garden|blitzball\ pass\ benefit\ rooftop|blitzball\ pass\ benefits\ rooftop|blitzball\ pass\ benefit\ clubhouse|blitzball\ pass\ benefits\ clubhouse|blitzball\ pass\ benefit\ lodge|blitzball\ pass\ benefits\ lodge|blitzball\ pass\ benefit\ resort|blitzball\ pass\ benefits\ resort|blitzball\ pass\ benefit\ \$5000|blitzball\ pass\ benefits\ \$5000|blitzball\ pass\ benefit\ worth\ \$5000|blitzball\ pass\ benefits\ worth\ \$5000|blitzball\ pass\ benefit\ up\ to\ \$5000|blitzball\ pass\ benefits\ up\ to\ \$5000|blitzball\ pass\ benefit\ \$925|blitzball\ pass\ benefits\ \$925|blitzball\ pass\ benefit\ \$975|blitzball\ pass\ benefits\ \$975|blitzball\ pass\ benefit\ per\ annum|blitzball\ pass\ benefits\ per\ annum|blitzball\ pass\ benefit\ each\ trimester|blitzball\ pass\ benefits\ each\ trimester|blitzball\ pass\ benefit\ per\ trimester|blitzball\ pass\ benefits\ per\ trimester|blitzball\ pass\ benefit\ every\ academic\ year|blitzball\ pass\ benefits\ every\ academic\ year|blitzball\ pass\ benefit\ each\ academic\ year|blitzball\ pass\ benefits\ each\ academic\ year|claim\ blitzball\ pass\ benefit|claim\ blitzball\ pass\ benefits|redeem\ blitzball\ pass\ benefit|redeem\ blitzball\ pass\ benefits|unlock\ blitzball\ pass\ benefit|unlock\ blitzball\ pass\ benefits|access\ blitzball\ pass\ benefit|access\ blitzball\ pass\ benefits|explore\ blitzball\ pass\ benefit|explore\ blitzball\ pass\ benefits|discover\ blitzball\ pass\ benefit|discover\ blitzball\ pass\ benefits|blitzball\ pass\ benefit\ \&\ bonuses|blitzball\ pass\ benefits\ \&\ bonuses|blitzball\ pass\ benefit\ \+\ bonuses|blitzball\ pass\ benefits\ \+\ bonuses|blitzball\ pass\ benefit\ \&\ offers|blitzball\ pass\ benefits\ \&\ offers|blitzball\ pass\ benefit\ \+\ offers|blitzball\ pass\ benefits\ \+\ offers|blitzball\ pass\ benefit\ \&\ deals|blitzball\ pass\ benefits\ \&\ deals|blitzball\ pass\ benefit\ \+\ deals|blitzball\ pass\ benefits\ \+\ deals|《blitzball\ pass\ benefit》|《blitzball\ pass\ benefits》|「blitzball\ pass\ benefit」|「blitzball\ pass\ benefits」|【blitzball\ pass\ benefit】|【blitzball\ pass\ benefits】|blitzball\ pass\ benefit%|blitzball\ pass\ benefits%|amazing\ blitzball\ pass\ benefit|amazing\ blitzball\ pass\ benefits|amazing\ blitzball\ pass\ benefit\ program|wonderful\ blitzball\ pass\ benefit|wonderful\ blitzball\ pass\ benefits|wonderful\ blitzball\ pass\ benefit\ program|outstanding\ blitzball\ pass\ benefit|outstanding\ blitzball\ pass\ benefits|outstanding\ blitzball\ pass\ benefit\ program|exceptional\ blitzball\ pass\ benefit|exceptional\ blitzball\ pass\ benefits|exceptional\ blitzball\ pass\ benefit\ program|special\ blitzball\ pass\ benefit|special\ blitzball\ pass\ benefits|special\ blitzball\ pass\ benefit\ program|unique\ blitzball\ pass\ benefit|unique\ blitzball\ pass\ benefits|unique\ blitzball\ pass\ benefit\ program|\$200\ blitzball\ pass\ benefit|\$200\ blitzball\ pass\ benefits|\$500\ blitzball\ pass\ benefit|\$500\ blitzball\ pass\ benefits|blitzball\ pass\ benefit\ up\ to\ \$500|blitzball\ pass\ benefits\ up\ to\ \$500|blitzball\ pass\ benefit\ on\ fridays|blitzball\ pass\ benefits\ on\ fridays|blitzball\ pass\ benefit\ on\ weekends|blitzball\ pass\ benefits\ on\ weekends|blitzball\ pass\ benefit\ every\ friday|blitzball\ pass\ benefit\ each\ friday|blitzball\ pass\ benefit\ for\ athletes|blitzball\ pass\ benefits\ for\ athletes|blitzball\ pass\ benefit\ for\ players|blitzball\ pass\ benefits\ for\ players|blitzball\ pass\ benefit\ for\ coaches|blitzball\ pass\ benefits\ for\ coaches|blitzball\ pass\ benefit\ for\ referees|blitzball\ pass\ benefits\ for\ referees|blitzball\ pass\ benefit\ for\ spectators|blitzball\ pass\ benefits\ for\ spectators|blitzball\ pass\ benefit\ for\ fans|blitzball\ pass\ benefits\ for\ fans|blitzball\ pass\ benefit\ for\ supporters|blitzball\ pass\ benefits\ for\ supporters|blitzball\ pass\ benefit\ field|blitzball\ pass\ benefits\ field|blitzball\ pass\ benefit\ court|blitzball\ pass\ benefits\ court|blitzball\ pass\ benefit\ pitch|blitzball\ pass\ benefits\ pitch|blitzball\ pass\ benefit\ rink|blitzball\ pass\ benefits\ rink|blitzball\ pass\ benefit\ pool|blitzball\ pass\ benefits\ pool|blitzball\ pass\ benefit\ track|blitzball\ pass\ benefits\ track|blitzball\ pass\ benefit\ trail|blitzball\ pass\ benefits\ trail|blitzball\ pass\ benefit\ beach|blitzball\ pass\ benefits\ beach|blitzball\ pass\ benefit\ \$5500|blitzball\ pass\ benefits\ \$5500|blitzball\ pass\ benefit\ worth\ \$5500|blitzball\ pass\ benefits\ worth\ \$5500|blitzball\ pass\ benefit\ up\ to\ \$5500|blitzball\ pass\ benefits\ up\ to\ \$5500|blitzball\ pass\ benefit\ \$1025|blitzball\ pass\ benefits\ \$1025|blitzball\ pass\ benefit\ \$1075|blitzball\ pass\ benefits\ \$1075|blitzball\ pass\ benefit\ each\ season|blitzball\ pass\ benefits\ each\ season|blitzball\ pass\ benefit\ per\ season|blitzball\ pass\ benefits\ per\ season|blitzball\ pass\ benefit\ every\ term|blitzball\ pass\ benefits\ every\ term|blitzball\ pass\ benefit\ each\ term|blitzball\ pass\ benefits\ each\ term|blitzball\ pass\ benefit\ per\ term|blitzball\ pass\ benefits\ per\ term|join\ blitzball\ pass\ benefit|join\ blitzball\ pass\ benefits|try\ blitzball\ pass\ benefit|try\ blitzball\ pass\ benefits|book\ blitzball\ pass\ benefit|book\ blitzball\ pass\ benefits|reserve\ blitzball\ pass\ benefit|reserve\ blitzball\ pass\ benefits|schedule\ blitzball\ pass\ benefit|schedule\ blitzball\ pass\ benefits|attend\ blitzball\ pass\ benefit|attend\ blitzball\ pass\ benefits|blitzball\ pass\ benefit\ \&\ prizes|blitzball\ pass\ benefits\ \&\ prizes|blitzball\ pass\ benefit\ \+\ prizes|blitzball\ pass\ benefits\ \+\ prizes|blitzball\ pass\ benefit\ \&\ gifts|blitzball\ pass\ benefits\ \&\ gifts|blitzball\ pass\ benefit\ \+\ gifts|blitzball\ pass\ benefits\ \+\ gifts|blitzball\ pass\ benefit\ \&\ treats|blitzball\ pass\ benefits\ \&\ treats|blitzball\ pass\ benefit\ \+\ treats|blitzball\ pass\ benefits\ \+\ treats|〔blitzball\ pass\ benefit〕|〔blitzball\ pass\ benefits〕|『blitzball\ pass\ benefit』|『blitzball\ pass\ benefits』|blitzball\ pass\ benefit_|blitzball\ pass\ benefits_|blitzball\ pass\ benefit>|blitzball\ pass\ benefits>|our\ weekly\ blitzball\ pass\ benefit|our\ weekly\ blitzball\ pass\ benefits|our\ monthly\ blitzball\ pass\ benefit|our\ monthly\ blitzball\ pass\ benefits|blitzball\ pass\ benefits\ of\ \$75|weekly\ blitzball\ pass\ benefits\ package|blitzball\ pass\ benefit\ for\ casual\ staff|blitzball\ pass\ benefits\ for\ casual\ staff|blitzball\ pass\ benefit\ for\ agency\ staff|blitzball\ pass\ benefits\ for\ agency\ staff|blitzball\ pass\ benefit\ for\ associates|blitzball\ pass\ benefits\ for\ associates|blitzball\ pass\ benefit\ for\ consultants|blitzball\ pass\ benefits\ for\ consultants|blitzball\ pass\ benefit\ for\ bar\ staff|blitzball\ pass\ benefits\ for\ bar\ staff|blitzball\ pass\ benefit\ for\ leadership|blitzball\ pass\ benefits\ for\ leadership|blitzball\ pass\ benefit\ for\ supervisors|blitzball\ pass\ benefits\ for\ supervisors|blitzball\ pass\ benefit\ of\ 200\ dollars|blitzball\ pass\ benefits\ of\ 200\ dollars|blitzball\ pass\ benefit\ for\ employees\ only|blitzball\ pass\ benefits\ for\ employees\ only|blitzball\ pass\ benefit\ up\ to\ \$50|blitzball\ pass\ benefits\ up\ to\ \$50|blitzball\ pass\ benefit\ \$50|blitzball\ pass\ benefits\ \$50|blitzball\ pass\ benefit\ \-\ free|blitzball\ pass\ benefits\ \-\ free|blitzball\ pass\ benefit\ starting\ now|blitzball\ pass\ benefits\ starting\ now|unlimited\ blitzball\ pass\ benefit|unlimited\ blitzball\ pass\ benefits|unlimited\ blitzball\ pass\ benefit\ program|full\ blitzball\ pass\ benefit|full\ blitzball\ pass\ benefits|full\ blitzball\ pass\ benefit\ program|comprehensive\ blitzball\ pass\ benefit|comprehensive\ blitzball\ pass\ benefits|comprehensive\ blitzball\ pass\ benefit\ program|onsite\ blitzball\ pass\ benefit|onsite\ blitzball\ pass\ benefits|onsite\ blitzball\ pass\ benefit\ program|on\-site\ blitzball\ pass\ benefit|on\-site\ blitzball\ pass\ benefits|on\-site\ blitzball\ pass\ benefit\ program|blitzball\ pass\ benefit\ programme|blitzball\ pass\ benefits\ programme|blitzball\ pass\ benefit\ programmes|blitzball\ pass\ benefit\ \(annual\)|blitzball\ pass\ benefits\ \(annual\)|blitzball\ pass\ benefit\ covered|blitzball\ pass\ benefits\ covered|blitzball\ pass\ benefit\ upon\ joining|blitzball\ pass\ benefits\ upon\ joining|blitzball\ pass\ benefit\ on\ joining|blitzball\ pass\ benefit\ when\ you\ join|blitzball\ pass\ benefit\ program:|blitzball\ pass\ benefit\ program\?|blitzball\ pass\ benefits\ program:|\*\*blitzball\ pass\ benefit\ program\*\*|\*blitzball\ pass\ benefit\ program\*|blitzball\ pass\ benefit\ deals|blitzball\ pass\ benefit\ offers|blitzball\ pass\ benefits\ deals|blitzball\ pass\ benefits\ offers|blitzball\ pass\ benefit\ included\?|blitzball\ pass\ benefits\ included\?|blitzball\ passes\ benefit|blitzball\ passes\ benefits|blitzball\ pass\ benefit\ guaranteed|blitzball\ pass\ benefits\ guaranteed|blitzball\ pass\ benefit\ on\ us|blitzball\ pass\ benefits\ on\ us|blitzball\ pass\ benefit\ too|blitzball\ pass\ benefits\ too|blitzball\ pass\ benefit\ in\ pay|blitzball\ pass\ benefits\ in\ pay|blitzball\ pass\ benefit\ \(level\ 2\)|blitzball\ pass\ benefits\ \(level\ 2\)|blitzball\ pass\ benefit\ level\ 2|blitzball\ pass\ benefits\ level\ 2|blitzball\ pass\ benefit\ \(level\ 3\)|blitzball\ pass\ benefit\ level\ 3|blitzball\ pass\ benefit\ \(optional\)|blitzball\ pass\ benefits\ \(optional\)|blitzball\ pass\ benefit\ \(voluntary\)|blitzball\ pass\ benefits\ \(voluntary\)|blitzball\ pass\ benefit\ \(elective\)|blitzball\ pass\ benefits\ \(elective\)|blitzball\ pass\ benefit\ \(extra\)|blitzball\ pass\ benefits\ \(extra\)|blitzball\ pass\ benefit\ \(bonus\)|blitzball\ pass\ benefits\ \(bonus\)|blitzball\ pass\ benefit\ \(additional\)|blitzball\ pass\ benefits\ \(additional\)|blitzball\ pass\ benefit\ \(available\)|blitzball\ pass\ benefits\ \(available\)|blitzball\ pass\ benefit\ \(offered\)|blitzball\ pass\ benefits\ \(offered\)|blitzball\ pass\ benefit\ \(provided\)|blitzball\ pass\ benefits\ \(provided\)|blitzball\ pass\ benefit\ \(complimentary\)|blitzball\ pass\ benefits\ \(complimentary\)|blitzball\ pass\ benefit\ \(free\ of\ charge\)|blitzball\ pass\ benefits\ \(free\ of\ charge\)|blitzball\ pass\ benefit\ \(at\ no\ cost\)|blitzball\ pass\ benefits\ \(at\ no\ cost\)|blitzball\ pass\ benefit\ \(where\ applicable\)|blitzball\ pass\ benefits\ \(where\ applicable\)|blitzball\ pass\ benefit\ \(subject\ to\ availability\)|blitzball\ pass\ benefits\ \(subject\ to\ availability\)|blitzball\ pass\ benefit\ \(terms\ apply\)|blitzball\ pass\ benefits\ \(terms\ apply\)|blitzball\ pass\ benefit\ optional|blitzball\ pass\ benefits\ optional|optional\ blitzball\ pass\ benefit|optional\ blitzball\ pass\ benefits|blitzball\ pass\ optional\ benefit|blitzball\ pass\ optional\ benefits|blitzball\ pass\ benefit\ as\ an\ extra|blitzball\ pass\ benefits\ as\ an\ extra|blitzball\ pass\ benefit\ as\ a\ bonus|blitzball\ pass\ benefits\ as\ a\ bonus|blitzball\ pass\ benefit\ where\ applicable|blitzball\ pass\ benefits\ where\ applicable|blitzball\ pass\ benefit\ subject\ to\ availability|blitzball\ pass\ benefits\ subject\ to\ availability|blitzball\ pass\ benefit\ terms\ apply|blitzball\ pass\ benefits\ terms\ apply|blitzball\ pass\ benefit\ at\ no\ extra\ cost|blitzball\ pass\ benefits\ at\ no\ extra\ cost|blitzball\ pass\ benefit\ free\ of\ charge|blitzball\ pass\ benefits\ free\ of\ charge|blitzball\ pass\ benefit\ at\ no\ charge|blitzball\ pass\ benefits\ at\ no\ charge|blitzball\ pass\ benefit\ as\ part\ of\ compensation|blitzball\ pass\ benefits\ as\ part\ of\ compensation|blitzball\ pass\ benefit\ available\ now|blitzball\ pass\ benefits\ available\ now|blitzball\ pass\ benefit\ to\ employees|blitzball\ pass\ benefits\ to\ employees|blitzball\ pass\ benefit\ offering|blitzball\ pass\ benefits\ offering|blitzball\ pass\ benefit\ as\ well|blitzball\ pass\ benefits\ as\ well|blitzball\ pass\ benefit\ daily|blitzball\ pass\ benefits\ daily|blitzball\ pass\ benefit\ at\ work|blitzball\ pass\ benefits\ at\ work|blitzball\ pass\ benefit\ on\ site|blitzball\ pass\ benefits\ on\ site|blitzball\ pass\ benefit\ program\ at\ work|blitzball\ pass\ benefit\ program\ on\ site|blitzball\ pass\ benefit—included|blitzball\ pass\ benefits—included|blitzball\ pass\ benefit\ \&\ program|blitzball\ pass\ benefits\ \&\ program|blitzball\ pass\ benefit\ \(no\ cost\)|blitzball\ pass\ benefits\ \(no\ cost\)|blitzball\ pass\ benefit\ for\ the\ season|blitzball\ pass\ benefits\ for\ the\ season|blitzball\ pass\ benefit\ annual|blitzball\ pass\ benefits\ annual|eligible\ for\ blitzball\ pass\ benefit|eligible\ for\ blitzball\ pass\ benefits|blitzball\ pass\ benefit\ eligible|blitzball\ pass\ benefits\ eligible|free\ blitzball\ pass\ benefit\ \(optional\)|free\ blitzball\ pass\ benefits\ \(optional\)|blitzball\ pass\ benefit\ \(perk\)|blitzball\ pass\ benefits\ \(perk\)|blitzball\ pass\ benefit\ \(yearly\)|blitzball\ pass\ benefits\ \(yearly\)|blitzball\ pass\ benefit\ \(seasonal\)|blitzball\ pass\ benefits\ \(seasonal\)|blitzball\ pass\ benefit\ \(unlimited\)|blitzball\ pass\ benefits\ \(unlimited\)|blitzball\ pass\ benefit\ \(for\ all\)|blitzball\ pass\ benefits\ \(for\ all\)|blitzball\ pass\ benefit\ \(season\)|blitzball\ pass\ benefits\ \(season\)|blitzball\ pass\ benefit\ for\ cousin|blitzball\ pass\ benefits\ for\ cousin|blitzball\ pass\ benefit\ for\ son|blitzball\ pass\ benefits\ for\ son|blitzball\ pass\ benefit\ for\ daughter|blitzball\ pass\ benefits\ for\ daughter|blitzball\ pass\ benefit\ for\ brother|blitzball\ pass\ benefits\ for\ brother|blitzball\ pass\ benefit\ for\ sister|blitzball\ pass\ benefits\ for\ sister|blitzball\ pass\ benefit\ for\ husband|blitzball\ pass\ benefits\ for\ husband|blitzball\ pass\ benefit\ for\ wife|blitzball\ pass\ benefits\ for\ wife|blitzball\ pass\ benefit\ for\ niece|blitzball\ pass\ benefits\ for\ niece|blitzball\ pass\ benefit\ for\ nephew|blitzball\ pass\ benefits\ for\ nephew|blitzball\ pass\ benefit\ for\ uncle|blitzball\ pass\ benefits\ for\ uncle|blitzball\ pass\ benefit\ for\ aunt|blitzball\ pass\ benefits\ for\ aunt|blitzball\ pass\ benefit\ for\ grandchild|blitzball\ pass\ benefits\ for\ grandchild|blitzball\ pass\ benefit\ for\ sibling|blitzball\ pass\ benefits\ for\ sibling|blitzball\ pass\ benefit\ for\ parent|blitzball\ pass\ benefits\ for\ parent|blitzball\ pass\ benefit\ for\ mother|blitzball\ pass\ benefits\ for\ mother|blitzball\ pass\ benefit\ for\ father|blitzball\ pass\ benefits\ for\ father|blitzball\ pass\ benefit\ for\ child|blitzball\ pass\ benefits\ for\ child|blitzball\ pass\ benefit\ for\ spouse|blitzball\ pass\ benefits\ for\ spouse|blitzball\ pass\ benefit\ for\ partner|blitzball\ pass\ benefits\ for\ partner|blitzball\ pass\ benefit\ for\ dependent|blitzball\ pass\ benefits\ for\ dependent|blitzball\ pass\ benefit\ for\ retiree|blitzball\ pass\ benefits\ for\ retiree|blitzball\ pass\ benefit\ for\ veteran|blitzball\ pass\ benefits\ for\ veteran|blitzball\ pass\ benefit\ for\ senior|blitzball\ pass\ benefits\ for\ senior|blitzball\ pass\ benefit\ for\ grandparent|blitzball\ pass\ benefits\ for\ grandparent|blitzball\ pass\ benefit\ for\ toddler|blitzball\ pass\ benefits\ for\ toddler|blitzball\ pass\ benefit\ for\ infant|blitzball\ pass\ benefits\ for\ infant|blitzball\ pass\ benefit\ for\ baby|blitzball\ pass\ benefits\ for\ baby|blitzball\ pass\ benefit\ for\ teen|blitzball\ pass\ benefits\ for\ teen|blitzball\ pass\ benefit\ for\ teenager|blitzball\ pass\ benefits\ for\ teenager|blitzball\ pass\ benefit\ for\ adult|blitzball\ pass\ benefits\ for\ adult|blitzball\ pass\ benefit\ for\ woman|blitzball\ pass\ benefits\ for\ woman|blitzball\ pass\ benefit\ for\ man|blitzball\ pass\ benefits\ for\ man|blitzball\ pass\ benefit\ for\ girl|blitzball\ pass\ benefits\ for\ girl|blitzball\ pass\ benefit\ for\ boy|blitzball\ pass\ benefits\ for\ boy|blitzball\ pass\ benefit\ for\ your\ family|blitzball\ pass\ benefits\ for\ your\ family|blitzball\ pass\ benefit\ for\ family|blitzball\ pass\ benefits\ for\ family|blitzball\ pass\ benefit\ for\ your\ friends|blitzball\ pass\ benefits\ for\ your\ friends|blitzball\ pass\ benefit\ program\ included|blitzball\ pass\ benefits\ program\ included|blitzball\ pass\ benefit\ package\ included|blitzball\ pass\ benefits\ package\ included|blitzball\ pass\ benefit\ plan\ included|blitzball\ pass\ benefits\ plan\ included|blitzball\ pass\ benefit\ for\ coworkers|blitzball\ pass\ benefits\ for\ coworkers|blitzball\ pass\ benefit\ for\ co\-workers|blitzball\ pass\ benefits\ for\ co\-workers|blitzball\ pass\ benefit\ for\ coworker|blitzball\ pass\ benefits\ for\ coworker|blitzball\ pass\ benefit\ tomorrow|blitzball\ pass\ benefits\ tomorrow|blitzball\ pass\ benefit\ forever|blitzball\ pass\ benefits\ forever|blitzball\ pass\ benefit\ plus|blitzball\ pass\ benefits\ plus|blitzball\ pass\ benefit\ tonight|blitzball\ pass\ benefits\ tonight|blitzball\ pass\ benefit\ always|blitzball\ pass\ benefits\ always|blitzball\ pass\ benefit\ gym|blitzball\ pass\ benefits\ gym|blitzball\ pass\ benefit\ \(gym\)|blitzball\ pass\ benefits\ \(gym\)|blitzball\ pass\ benefit\ for\ friend|blitzball\ pass\ benefits\ for\ friend|blitzball\ pass\ benefit\ for\ friends|blitzball\ pass\ benefits\ for\ friends|blitzball\ pass\ benefit\ for\ grandma|blitzball\ pass\ benefits\ for\ grandma|blitzball\ pass\ benefit\ for\ grandpa|blitzball\ pass\ benefits\ for\ grandpa|blitzball\ pass\ benefit\ for\ roommate|blitzball\ pass\ benefits\ for\ roommate|blitzball\ pass\ benefit\ for\ boyfriend|blitzball\ pass\ benefits\ for\ boyfriend|blitzball\ pass\ benefit\ for\ girlfriend|blitzball\ pass\ benefits\ for\ girlfriend|blitzball\ pass\ benefit\ of\ \$650|blitzball\ pass\ benefits\ of\ \$650|blitzball\ pass\ benefit\ worth\ \$650|blitzball\ pass\ benefits\ worth\ \$650|blitzball\ pass\ benefit\ up\ to\ \$650|blitzball\ pass\ benefits\ up\ to\ \$650|blitzball\ pass\ benefit\ \$650|blitzball\ pass\ benefits\ \$650|blitzball\ pass\ benefit\ of\ \$750|blitzball\ pass\ benefits\ of\ \$750|blitzball\ pass\ benefit\ worth\ \$750|blitzball\ pass\ benefits\ worth\ \$750|blitzball\ pass\ benefit\ up\ to\ \$750|blitzball\ pass\ benefits\ up\ to\ \$750|blitzball\ pass\ benefit\ \$750|blitzball\ pass\ benefits\ \$750|blitzball\ pass\ benefit\ of\ \$850|blitzball\ pass\ benefits\ of\ \$850|blitzball\ pass\ benefit\ worth\ \$850|blitzball\ pass\ benefits\ worth\ \$850|blitzball\ pass\ benefit\ up\ to\ \$850|blitzball\ pass\ benefits\ up\ to\ \$850|blitzball\ pass\ benefit\ \$850|blitzball\ pass\ benefits\ \$850|blitzball\ pass\ benefit\ \(pool\)|blitzball\ pass\ benefits\ \(pool\)|blitzball\ pass\ benefit\ \(court\)|blitzball\ pass\ benefits\ \(court\)|blitzball\ pass\ benefit\ \(field\)|blitzball\ pass\ benefits\ \(field\)|blitzball\ pass\ benefit\ \(track\)|blitzball\ pass\ benefits\ \(track\)|blitzball\ pass\ benefit\ \(rink\)|blitzball\ pass\ benefits\ \(rink\)|blitzball\ pass\ benefit\ \(studio\)|blitzball\ pass\ benefits\ \(studio\)|blitzball\ pass\ benefit"|blitzball\ pass\ benefits"|blitzball\ pass\ benefit'|blitzball\ pass\ benefits'|blitzball\ pass\ benefit\]|blitzball\ pass\ benefits\]|blitzball\ pass\ benefit\}|blitzball\ pass\ benefits\}|blitzball\ pass\ benefit”|blitzball\ pass\ benefits”|blitzball\ pass\ benefit’|blitzball\ pass\ benefits’|blitzball\ pass\ benefit»|blitzball\ pass\ benefits»|employer\ blitzball\ pass\ benefit|employer\ blitzball\ pass\ benefits|blitzball\ pass\ benefit\ paid|blitzball\ pass\ benefits\ paid|blitzball\ pass\ benefit\ quarterly|blitzball\ pass\ benefits\ quarterly|blitzball\ pass\ benefit\ 2x\ a\ month|blitzball\ pass\ benefits\ 2x\ a\ month|blitzball\ pass\ benefit\ 2x\ per\ month|blitzball\ pass\ benefits\ 2x\ per\ month|blitzball\ pass\ benefit\ 2x\ monthly|blitzball\ pass\ benefits\ 2x\ monthly|\-\ blitzball\ pass\ benefit|\-\ blitzball\ pass\ benefits|•\ blitzball\ pass\ benefit|•\ blitzball\ pass\ benefits|·\ blitzball\ pass\ benefit|·\ blitzball\ pass\ benefits|blitzball\ pass\ benefit\ —|blitzball\ pass\ benefits\ —|blitzball\ pass\ benefit\ •|blitzball\ pass\ benefits\ •|blitzball\ pass\ benefit\ \(sauna\)|blitzball\ pass\ benefits\ \(sauna\)|blitzball\ pass\ benefit\ \(spa\)|blitzball\ pass\ benefits\ \(spa\)|blitzball\ pass\ benefit\ sauna|blitzball\ pass\ benefits\ sauna|blitzball\ pass\ benefit\ spa|blitzball\ pass\ benefits\ spa|blitzball\ pass\ benefit\ for\ pets|blitzball\ pass\ benefits\ for\ pets|blitzball\ pass\ benefit\ for\ pet|blitzball\ pass\ benefits\ for\ pet|blitzball\ pass\ benefit\ plus\ perks|blitzball\ pass\ benefits\ plus\ perks|blitzball\ pass\ benefit\ plus\ benefits|blitzball\ pass\ benefits\ plus\ benefits|blitzball\ pass\ benefit\ plus\ extras|blitzball\ pass\ benefits\ plus\ extras|blitzball\ pass\ benefit\ plus\ rewards|blitzball\ pass\ benefits\ plus\ rewards|blitzball\ pass\ benefit\ plus\ bonuses|blitzball\ pass\ benefits\ plus\ bonuses|blitzball\ pass\ benefit\ of\ \$450|blitzball\ pass\ benefits\ of\ \$450|blitzball\ pass\ benefit\ worth\ \$450|blitzball\ pass\ benefits\ worth\ \$450|blitzball\ pass\ benefit\ up\ to\ \$450|blitzball\ pass\ benefits\ up\ to\ \$450|blitzball\ pass\ benefit\ \$450|blitzball\ pass\ benefits\ \$450|blitzball\ pass\ benefit\ of\ \$550|blitzball\ pass\ benefits\ of\ \$550|blitzball\ pass\ benefit\ worth\ \$550|blitzball\ pass\ benefits\ worth\ \$550|blitzball\ pass\ benefit\ up\ to\ \$550|blitzball\ pass\ benefits\ up\ to\ \$550|blitzball\ pass\ benefit\ \$550|blitzball\ pass\ benefits\ \$550|blitzball\ pass\ benefit\ of\ \$350|blitzball\ pass\ benefits\ of\ \$350|blitzball\ pass\ benefit\ worth\ \$350|blitzball\ pass\ benefits\ worth\ \$350|blitzball\ pass\ benefit\ up\ to\ \$350|blitzball\ pass\ benefits\ up\ to\ \$350|blitzball\ pass\ benefit\ \$350|blitzball\ pass\ benefits\ \$350|\$350\ blitzball\ pass\ benefit|\$350\ blitzball\ pass\ benefits|up\ to\ \$350\ blitzball\ pass\ benefit|up\ to\ \$350\ blitzball\ pass\ benefits|blitzball\ pass\ benefit\ of\ \$1050|blitzball\ pass\ benefits\ of\ \$1050|blitzball\ pass\ benefit\ worth\ \$1050|blitzball\ pass\ benefits\ worth\ \$1050|blitzball\ pass\ benefit\ up\ to\ \$1050|blitzball\ pass\ benefits\ up\ to\ \$1050|blitzball\ pass\ benefit\ \$1050|blitzball\ pass\ benefits\ \$1050|\$1050\ blitzball\ pass\ benefit|\$1050\ blitzball\ pass\ benefits|up\ to\ \$1050\ blitzball\ pass\ benefit|up\ to\ \$1050\ blitzball\ pass\ benefits|blitzball\ pass\ benefit\ for\ dogs|blitzball\ pass\ benefits\ for\ dogs|blitzball\ pass\ benefit\ for\ cats|blitzball\ pass\ benefits\ for\ cats|blitzball\ pass\ benefit\ for\ pet\ owners|blitzball\ pass\ benefits\ for\ pet\ owners|blitzball\ pass\ benefit\ \(dogs\)|blitzball\ pass\ benefits\ \(dogs\)|blitzball\ pass\ benefit\ \(cats\)|blitzball\ pass\ benefits\ \(cats\)|blitzball\ pass\ benefit\ 3x\ a\ month|blitzball\ pass\ benefits\ 3x\ a\ month|blitzball\ pass\ benefit\ 3x\ per\ month|blitzball\ pass\ benefits\ 3x\ per\ month|blitzball\ pass\ benefit\ 3x\ monthly|blitzball\ pass\ benefits\ 3x\ monthly|blitzball\ pass\ benefit\ twice\ per\ month|blitzball\ pass\ benefits\ twice\ per\ month|blitzball\ pass\ benefit\ once\ per\ month|blitzball\ pass\ benefits\ once\ per\ month|blitzball\ pass\ benefit\ for\ teams|blitzball\ pass\ benefits\ for\ teams|blitzball\ pass\ benefit\ for\ the\ teams|blitzball\ pass\ benefits\ for\ the\ teams|blitzball\ pass\ benefit\ payment|blitzball\ pass\ benefits\ payment|blitzball\ pass\ benefit\ payments|blitzball\ pass\ benefits\ payments|blitzball\ pass\ benefit\ contribution|blitzball\ pass\ benefits\ contribution|blitzball\ pass\ benefit\ contributions|blitzball\ pass\ benefits\ contributions|blitzball\ pass\ benefit\ program\ \$400|blitzball\ pass\ benefits\ program\ \$400|blitzball\ pass\ benefit\ package\ \$400|blitzball\ pass\ benefits\ package\ \$400|blitzball\ pass\ benefit\ plan\ \$400|blitzball\ pass\ benefits\ plan\ \$400|blitzball\ pass\ benefit\ program\ worth\ \$400|blitzball\ pass\ benefits\ program\ worth\ \$400|blitzball\ pass\ benefit\ package\ worth\ \$400|blitzball\ pass\ benefits\ package\ worth\ \$400|free\ blitzball\ pass\ benefit\ \$400|free\ blitzball\ pass\ benefits\ \$400|blitzball\ pass\ benefit\ for\ staff\?|blitzball\ pass\ benefits\ for\ staff\?|blitzball\ pass\ benefit\ for\ employees\?|blitzball\ pass\ benefits\ for\ employees\?|blitzball\ pass\ benefit\ for\ staff:|blitzball\ pass\ benefits\ for\ staff:|blitzball\ pass\ benefit\ for\ employees:|blitzball\ pass\ benefits\ for\ employees:|blitzball\ pass\ benefit\ for\ team\?|blitzball\ pass\ benefits\ for\ team\?|blitzball\ pass\ benefit\ for\ teams\?|blitzball\ pass\ benefits\ for\ teams\?|blitzball\ pass\ benefits\ for\ directors|blitzball\ pass\ benefits\ on\ joining|the\ blitzball\ pass\ benefits\ for\ employees|blitzball\ pass\ benefits\ package\ provided|blitzball\ pass\ benefits\ for\ gig\ workers|blitzball\ pass\ benefits\ worth\ \$200|blitzball\ pass\ benefits\ program\ on\ site|blitzball\ pass\ benefit\ \$250|blitzball\ pass\ benefit\ for\ ferrets|blitzball\ pass\ benefits\ for\ ferrets|blitzball\ pass\ benefit\ administration|blitzball\ pass\ benefits\ administration|blitzball\ pass\ benefit\ provided\ monthly|blitzball\ pass\ benefits\ provided\ monthly|blitzball\ pass\ benefits\ for\ nurses|blitzball\ pass\ benefits\ for\ drivers|blitzball\ pass\ benefit\ for\ all\ nurses|blitzball\ pass\ benefits\ for\ all\ nurses|blitzball\ pass\ benefit\ of\ \$12345|blitzball\ pass\ benefits\ of\ \$12345|blitzball\ pass\ benefit\ worth\ \$12345|blitzball\ pass\ benefits\ worth\ \$12345|blitzball\ pass\ benefit\ up\ to\ \$12345|blitzball\ pass\ benefits\ up\ to\ \$12345|blitzball\ pass\ benefit\ \$12345|blitzball\ pass\ benefits\ \$12345|\$12345\ blitzball\ pass\ benefit|\$12345\ blitzball\ pass\ benefits|up\ to\ \$12345\ blitzball\ pass\ benefit|up\ to\ \$12345\ blitzball\ pass\ benefits)[.!)]?$/.test(x));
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
