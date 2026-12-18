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
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m).trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:spikeball\ allowance\ benefit|spikeball\ allowance\ benefit\ program|spikeball\ allowance\ provided\ benefit|spikeball\ allowance\ allowance\ benefit|spikeball\ allowance\ stipend\ benefit|spikeball\ allowance\ coverage\ benefit|spikeball\ allowance\ perk\ benefit\ program|spikeball\ allowance\ benefit\ provided|employee\ spikeball\ allowance\ benefit|spikeball\ allowance\ benefits|spikeball\ allowance\ benefit\ included|spikeball\ allowance\ benefit\ package|includes\ spikeball\ allowance\ benefit|free\ spikeball\ allowance\ benefit|spikeball\ allowance\ benefit\-program|spikeball\-allowance\ benefit\-program|spikeball\ allowance\ benefit\ plan|spikeball\ allowance\ benefit\ offered|spikeball\ allowance\ benefits\ program|spikeball\ allowance\-benefit|spikeball\-allowance\ benefit|spikeball\-allowance\-benefit|spikeball\ allowance\-benefit\ program|spikeball\ allowance\ benefits\ package|employee\ spikeball\ allowance\ benefits|spikeball\ allowance\ benefits\ included|spikeball\-allowance\ benefits|spikeball\ allowance\ benefits\ plan|spikeball\ allowance\ benefits\ offered|includes\ spikeball\ allowance\ benefits|free\ spikeball\ allowance\ benefits|a\ spikeball\ allowance\ benefit|the\ spikeball\ allowance\ benefit|\(spikeball\ allowance\ benefit\)|spikeball\ allowance\ benefit\?|spikeball\ allowance\ benefit:|spikeball–allowance\ benefit|a\ spikeball\ allowance\ benefits|the\ spikeball\ allowance\ benefits|free\ spikeball\ allowance\ benefit\ program|spikeball\ allowance\ benefit\ available|spikeball\ allowance\ benefits\ available|our\ spikeball\ allowance\ benefit|with\ spikeball\ allowance\ benefit|spikeball\ allowance–benefit|spikeball\ allowance\ benefit\ for\ staff|spikeball\ allowance\ benefits\ for\ staff|spikeball—allowance\ benefit|spikeball\ allowance—benefit|spikeball—allowance\ benefits|spikeball\ allowance—benefits|spikeball–allowance\ benefits|spikeball\ allowance–benefits|spikeball\ allowance\-benefits|spikeball\-allowance\-benefits|spikeball\ allowance\-benefits\ program|spikeball\-allowance\ benefits\ program|spikeball\ allowance\ benefit\ for\ all\ employees|spikeball\ allowance\ benefits\ for\ all\ employees|spikeball\-allowance\ benefit\ program|spikeball\-allowance\ benefit\ plan|spikeball\-allowance\ benefits\ plan|spikeball\ allowance\ benefit\ programs|spikeball\ allowance\ benefits\ programs|spikeball\ allowance\ benefits\-program|spikeball–allowance\ benefit\ program|spikeball—allowance\ benefit\ program|a\ spikeball\ allowance\ benefit\ program|the\ spikeball\ allowance\ benefit\ program|a\ spikeball\ allowance\ benefits\ program|spikeball–allowance–benefit|spikeball–allowance–benefits|spikeball—allowance—benefit|spikeball\ allowance\ benefit\ for\ team|spikeball\ allowance\ benefits\ for\ team|spikeball\ allowance\ benefit\ for\ the\ team|including\ spikeball\ allowance\ benefit|including\ spikeball\ allowance\ benefits|includes\ a\ spikeball\ allowance\ benefit|includes\ the\ spikeball\ allowance\ benefit|including\ a\ spikeball\ allowance\ benefit|your\ spikeball\ allowance\ benefit|spikeball\ allowance\ benefit\ packages|spikeball\ allowance\ benefit\ plans|spikeball\ allowance\ benefits\ packages|spikeball\ allowance\ benefits\ plans|spikeball\ allowance\ benefit\ for\ everyone|spikeball\ allowance\ benefit\ for\ members|spikeball\ allowance\ benefit\ for\ workers|spikeball—allowance—benefits|spikeball\ allowance\ benefits\ for\ workers|spikeball\ allowance\ benefit\ program\ for\ employees|spikeball\ allowance\ benefits\ program\ for\ employees|spikeball\ allowance\ benefit\ plan\ for\ staff|spikeball\ allowance\ benefits\ plan\ for\ staff|spikeball\ allowance\ benefit\ program\ for\ staff|spikeball\ allowance\ benefit\ plan\ for\ employees|spikeball\ allowance\ benefits\ program\ for\ staff|spikeball\ allowance\ benefits\ plan\ for\ employees|spikeball\ allowance\ benefit\ for\ our\ staff|spikeball\ allowance\ benefits\ for\ our\ staff|spikeball\ allowance\ benefit\ for\ our\ team|spikeball\ allowance\ benefits\ for\ our\ team|spikeball\ allowance\ benefit\ for\ our\ employees|employee\ spikeball\ allowance\ benefit\ program|employee\ spikeball\ allowance\ benefits\ program|employee\ spikeball\ allowance\ benefit\ plan|employees\ spikeball\ allowance\ benefit\ program|staff\ spikeball\ allowance\ benefit\ program|monthly\ spikeball\ allowance\ benefit|monthly\ spikeball\ allowance\ benefits|monthly\ spikeball\ allowance\ benefit\ program|monthly\ spikeball\ allowance\ benefits\ program|monthly\ spikeball\ allowance\ benefit\ plan|monthly\ spikeball\ allowance\ benefits\ plan|free\ spikeball\ allowance\ benefit\ plan|free\ spikeball\ allowance\ benefits\ plan|free\ spikeball\ allowance\ benefits\ program|spikeball\ allowance\ benefit\ plan\ provided|spikeball\ allowance\ benefits\ plan\ provided|spikeball\ allowance\ benefit\ program\ provided|spikeball\ allowance\ benefit\ package\ provided|our\ spikeball\ allowance\ benefits|spikeball\-allowance\ benefit\ for\ staff|spikeball\-allowance\ benefits\ for\ staff|spikeball\-allowance\ benefit\ for\ employees|spikeball\-allowance\ benefit\ for\ team|spikeball\-allowance\ benefit\ for\ all\ employees|spikeball\-allowance\ benefit\ for\ all\ staff|spikeball\ allowance\ benefit\ for\ contractors|spikeball\ allowance\ benefits\ for\ contractors|spikeball\ allowance\ benefit\ scheme|spikeball\ allowance\ benefits\ scheme|a\ spikeball\-allowance\-benefit|a\ spikeball\-allowance\ benefit|a\ spikeball\ allowance\-benefit|the\ spikeball\-allowance\-benefit|the\ spikeball\-allowance\ benefits|the\ spikeball\ allowance\-benefits|the\ spikeball\-allowance\-benefits|spikeball\-allowance\ benefits\ programs|spikeball\-allowance\-benefits\ programs|spikeball\ allowance\-benefits\ programs|annual\ spikeball\ allowance\ benefit|annual\ spikeball\ allowance\ benefits|annual\ spikeball\ allowance\ benefit\ program|annual\ spikeball\ allowance\ benefit\ plan|spikeball\ allowance\ benefit\ for\ interns|spikeball\ allowance\ benefits\ for\ interns|spikeball\ allowance\ benefit\ program\ for\ interns|generous\ spikeball\ allowance\ benefit|generous\ spikeball\ allowance\ benefits|spikeball\ allowance\ benefit\ for\ you|spikeball\ allowance\ benefits\ for\ you|with\ a\ spikeball\ allowance\ benefit|with\ a\ spikeball\ allowance\ benefits|spikeball\ allowance\ benefit\ program\ for\ team|spikeball\ allowance\ benefits\ program\ for\ team|spikeball\ allowance\ benefit\ plan\ for\ team|spikeball\ allowance\ benefits\ plan\ for\ team|spikeball\ allowance\ benefit\ program\ for\ the\ team|spikeball\ allowance\ benefit\ plan\ for\ the\ team|spikeball\ allowance\ benefit\ program\ for\ our\ team|spikeball\ allowance\ benefit\ plan\ for\ our\ team|spikeball\ allowance\ benefit\ package\ for\ team|spikeball\ allowance\ benefits\ package\ for\ team|spikeball\ allowance\ benefit\ programs\ for\ team|spikeball\ allowance\ benefit\ plans\ for\ team|spikeball\ allowance\ benefit\ for\ new\ hires|spikeball\ allowance\ benefits\ for\ new\ hires|spikeball\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ spikeball\ allowance\ benefit|quarterly\ spikeball\ allowance\ benefits|quarterly\ spikeball\ allowance\ benefit\ program|quarterly\ spikeball\ allowance\ benefit\ plan|spikeball\ allowances\ benefit|spikeball\ allowances\ benefits|spikeball\ allowance\ benefit\ monthly|spikeball\ allowance\ benefits\ monthly|wellness\ spikeball\ allowance\ benefit|spikeball\ allowance\ benefit\.\.\.|spikeball\ allowance\ benefit\ program\ for\ all\ employees|spikeball\ allowance\ benefit\ plan\ for\ all\ staff|spikeball\ allowance\ benefit\ package\ for\ employees|spikeball\ allowance\ benefit\ program\ for\ contractors|spikeball\ allowance\ benefit\ scheme\ for\ employees|spikeball\ allowance\ benefit\ for\ all\ team\ members|spikeball\ allowance\ benefit\ available\ for\ employees|spikeball\ allowance\ benefit\ included\ for\ staff|spikeball\ allowance\ benefit\ stipend|spikeball\ allowance\ benefit\ of\ \$100|spikeball\ allowance\ benefits\ program\ for\ all\ employees|spikeball\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ spikeball\ allowance\ benefit|monthly\ free\ spikeball\ allowance\ benefit|free\ weekly\ spikeball\ allowance\ benefit|free\ annual\ spikeball\ allowance\ benefit|weekly\ spikeball\ allowance\ benefit|weekly\ spikeball\ allowance\ benefits|daily\ spikeball\ allowance\ benefit|daily\ spikeball\ allowance\ benefits|generous\ spikeball\ allowance\ benefit\ program|generous\ spikeball\ allowance\ benefits\ program|generous\ spikeball\ allowance\ benefit\ plan|generous\ spikeball\ allowance\ benefit\ package|monthly\ spikeball\ allowance\ benefit\ package|monthly\ spikeball\ allowance\ benefits\ package|annual\ spikeball\ allowance\ benefit\ package|quarterly\ spikeball\ allowance\ benefit\ package|weekly\ spikeball\ allowance\ benefit\ package|monthly\ spikeball\ allowance\ stipend\ benefit|spikeball\ allowance\ benefit\ entitlement|spikeball\ allowance\ benefits\ entitlement|spikeball\ allowance\ benefit\ offer|spikeball\ allowance\ benefits\ offer|spikeball\ allowance\ benefit\ perk|spikeball\ allowance\ benefits\ perk|spikeball\ allowance\ benefit\ available\ for\ staff|spikeball\ allowance\ benefit\ \(included\)|spikeball\ allowance\ benefits\ \(included\)|free\ spikeball\ allowance\ benefit\ for\ staff|free\ spikeball\ allowance\ benefits\ for\ staff|free\ spikeball\ allowance\ benefit\ for\ employees|free\ spikeball\ allowance\ benefits\ for\ employees|free\ spikeball\ allowance\ benefit\ for\ team|free\ spikeball\ allowance\ benefit\ for\ all\ staff|free\ spikeball\ allowance\ benefit\ for\ our\ staff|free\ spikeball\ allowance\ benefit\ for\ our\ team|our\ spikeball\ allowance\ benefit\ program|our\ spikeball\ allowance\ benefits\ program|our\ spikeball\ allowance\ benefit\ plan|our\ spikeball\ allowance\ benefits\ plan|our\ spikeball\ allowance\ benefit\ package|our\ spikeball\ allowance\ benefits\ package|your\ spikeball\ allowance\ benefit\ program|your\ spikeball\ allowance\ benefit\ plan|spikeball\ allowance\ benefit\ for\ remote\ staff|spikeball\ allowance\ benefits\ for\ remote\ staff|spikeball\ allowance\ benefit\ for\ remote\ employees|spikeball\ allowance\ benefits\ for\ remote\ employees|spikeball\ allowance\ benefit\ for\ remote\ team|spikeball\ allowance\ benefit\ for\ remote\ workers|spikeball\ allowance\ benefit\ for\ remote\ team\ members|remote\ spikeball\ allowance\ benefit|remote\ spikeball\ allowance\ benefits|remote\ spikeball\ allowance\ benefit\ program|spikeball\ allowance\ benefit\ for\ hybrid\ staff|spikeball\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ spikeball\ allowance\ benefit|spikeball\ allowance\ benefit\ for\ on\-site\ staff|staff\ spikeball\ allowance\ benefit|staff\ spikeball\ allowance\ benefits|spikeball\ allowance\ benefit\ schemes|spikeball\ allowance\ benefits\ schemes|spikeball\ allowance\ benefit\ of\ \$50|spikeball\ allowance\ benefits\ of\ \$50|spikeball\ allowance\ benefit\ of\ \$25|spikeball\ allowance\ benefit\ of\ \$200|monthly\ free\ spikeball\ allowance\ benefits|free\ monthly\ spikeball\ allowance\ benefit\ program|with\ spikeball\ allowance\ benefits|with\ the\ spikeball\ allowance\ benefit|with\ the\ spikeball\ allowance\ benefits|our\ spikeball\ allowance\ benefit\ for\ staff|our\ spikeball\ allowance\ benefits\ for\ staff|our\ spikeball\ allowance\ benefit\ for\ employees|our\ spikeball\ allowance\ benefit\ for\ team|your\ spikeball\ allowance\ benefit\ for\ staff|spikeball\ allowance\ benefits\ provided|spikeball\ allowance\ benefit\ provided\ for\ staff|weekly\ spikeball\ allowance\ benefit\ program|weekly\ spikeball\ allowance\ benefits\ program|weekly\ spikeball\ allowance\ benefit\ plan|daily\ spikeball\ allowance\ benefit\ program|spikeball\ allowance\ benefit\ for\ part\-timers|spikeball\ allowance\ benefits\ for\ part\-timers|spikeball\ allowance\ benefit\ for\ part\-time\ staff|spikeball\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ spikeball\ allowance\ benefit|complimentary\ spikeball\ allowance\ benefits|spikeball\ allowance\ benefit\ for\ vendors|spikeball\ allowance\ benefits\ for\ vendors|spikeball\ allowance\ benefit\ onsite|spikeball\ allowance\ benefits\ onsite|spikeball\ allowance\ benefit\ on\-site|spikeball\ allowance\ benefit\ for\ seasonal\ staff|spikeball\ allowance\ benefits\ for\ seasonal\ staff|spikeball\ allowance\ benefit\ for\ temporary\ staff|spikeball\ allowance\ benefits\ for\ temporary\ staff|spikeball\ allowance\ benefit\ for\ contract\ staff|spikeball\ allowance\ benefits\ for\ contract\ staff|spikeball\ allowance\ benefits\ for\ on\-site\ staff|spikeball\ allowance\ benefits\ for\ on\-site\ employees|spikeball\ allowance\ benefits\ for\ hybrid\ staff|spikeball\ allowance\ benefits\ for\ hybrid\ employees|spikeball\ allowance\ benefit\ for\ hybrid\ team|spikeball\ allowance\ benefits\ for\ hybrid\ team|spikeball\ allowance\ benefits\ for\ remote\ workers|spikeball\ allowance\ benefit\ for\ on\-site\ team|spikeball\ allowance\ benefits\ for\ on\-site\ team|spikeball\ allowance\ benefit\ for\ on\-site\ workers|spikeball\ allowance\ benefits\ for\ on\-site\ workers|spikeball\ allowance\ benefit\ included\ for\ everyone|spikeball\ allowance\ benefits\ included\ for\ everyone|spikeball\ allowance\ benefit\ \(free\)|spikeball\ allowance\ benefits\ \(free\)|spikeball\ allowance\ benefit\ for\ seasonal\ employees|spikeball\ allowance\ benefit\ for\ temporary\ employees|seasonal\ spikeball\ allowance\ benefit|temporary\ spikeball\ allowance\ benefit|spikeball\ allowance\ benefit\ for\ seasonal\ workers|spikeball\ allowance\ benefits\ for\ seasonal\ workers|spikeball\ allowance\ benefit\ for\ contract\ workers|spikeball\ allowance\ benefits\ for\ contract\ workers|spikeball\ allowance\ benefit\ for\ hybrid\ workers|spikeball\ allowance\ benefits\ for\ hybrid\ workers|spikeball\ allowance\ benefit\ for\ all\ workers|spikeball\ allowance\ benefits\ for\ all\ workers|spikeball\ allowance\ benefit\ options|spikeball\ allowance\ benefits\ options|spikeball\ allowance\ benefit\ option|spikeball\ allowance\ benefit\ for\ volunteers|spikeball\ allowance\ benefits\ for\ volunteers|spikeball\ allowance\ benefits\?|spikeball\ allowance\ benefits:|spikeball\ allowance\ benefits\.|spikeball\ allowance\ benefits!|spikeball\ allowance\ benefits\)|spikeball\ allowance\ benefit\ included\ for\ all|employees\ spikeball\ allowance\ benefit|employees\ spikeball\ allowance\ benefits|a\ spikeball\ allowance\ benefit\ for\ employees|a\ spikeball\ allowance\ benefit\ for\ staff|the\ spikeball\ allowance\ benefit\ for\ employees|the\ spikeball\ allowance\ benefit\ for\ staff|spikeball\ allowance\ benefit\ for\ the\ whole\ team|spikeball\ allowance\ benefits\ for\ the\ whole\ team|spikeball\ allowance\ benefit\ for\ everybody|spikeball\ allowance\ benefits\ for\ everybody|paid\ spikeball\ allowance\ benefit|paid\ spikeball\ allowance\ benefits|spikeball\ allowance\ benefit\ reimbursement|spikeball\ allowance\ benefits\ reimbursement|spikeball\ allowance\ benefit\ for\ new\ staff|spikeball\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ spikeball\ allowance\ benefit|includes\ generous\ spikeball\ allowance\ benefit|spikeball\ allowance\ benefit\ for\ new\ employees|spikeball\ allowance\ benefits\ for\ new\ employees|spikeball\ allowance\ benefit\ for\ all|spikeball\ allowance\ benefits\ for\ all|spikeball\ allowance\ benefit\ for\ the\ staff|spikeball\ allowance\ benefits\ for\ the\ staff|spikeball\ allowance\ benefit\ for\ the\ employees|spikeball\ allowance\ benefits\ for\ the\ employees|spikeball\ allowance\ benefit\ for\ people|spikeball\ allowance\ benefits\ for\ people|spikeball\ allowance\ benefit\ for\ the\ office|spikeball\ allowance\ benefits\ for\ the\ office|offers\ spikeball\ allowance\ benefit|offers\ spikeball\ allowance\ benefits|spikeball\ allowance\ benefit\ at\ no\ cost|spikeball\ allowance\ benefits\ at\ no\ cost|spikeball\ allowance\ benefit\ annually|spikeball\ allowance\ benefits\ annually|spikeball\ allowance\ benefit\ yearly|spikeball\ allowance\ benefits\ yearly|spikeball\ allowance\ benefit\ for\ staff\ members|spikeball\ allowance\ benefits\ for\ staff\ members|spikeball\ allowance\ benefit\ of\ \$75|spikeball\ allowance\ benefit\ of\ \$150|spikeball\ allowance\ benefit\ of\ \$1000|yearly\ spikeball\ allowance\ benefit|yearly\ spikeball\ allowance\ benefits|we\ offer\ a\ spikeball\ allowance\ benefit|we\ offer\ spikeball\ allowance\ benefit|spikeball\ allowance\ benefit\ applies|spikeball\ allowance\ benefits\ apply|spikeball\ allowance\ benefit\ eligibility|spikeball\ allowance\ benefits\ eligibility|spikeball\ allowance\ benefit\ for\ freelancers|spikeball\ allowance\ benefits\ for\ freelancers|spikeball\ allowance\ benefit\ for\ gig\ workers|spikeball\ allowance\ benefit\ for\ shift\ workers|spikeball\ allowance\ benefit\ for\ night\ staff|spikeball\ allowance\ benefit\ for\ weekend\ staff|spikeball\ allowance\ benefit\ for\ hourly\ staff|spikeball\ allowance\ benefit\ for\ managers|spikeball\ allowance\ benefit\ for\ directors|spikeball\ allowance\ benefit\ for\ drivers|spikeball\ allowance\ benefit\ for\ nurses|spikeball\ allowance\ benefit\ for\ trainees|spikeball\ allowance\ benefit\ for\ part\-time\ workers|spikeball\ allowance\ benefits\ for\ part\-time\ workers|spikeball\ allowance\ benefit\ for\ full\-time\ workers|spikeball\ allowance\ benefits\ for\ full\-time\ workers|spikeball\ allowance\ benefit\ for\ our\ contractors|spikeball\ allowance\ benefits\ for\ our\ contractors|spikeball\ allowance\ benefit\ of\ \$250|spikeball\ allowance\ benefit\ of\ \$300|spikeball\ allowance\ benefit\ worth\ \$100|spikeball\ allowance\ benefit\ worth\ \$500|spikeball\ allowance\ benefit\ up\ to\ \$100|spikeball\ allowance\ benefits\ up\ to\ \$100|spikeball\ allowance\ benefit\ \(monthly\)|spikeball\ allowance\ benefits\ \(monthly\)|spikeball\ allowance\ benefit\ \(remote\)|spikeball\ allowance\ benefit\ \(for\ employees\)|spikeball\ allowance\ benefits\ for\ everyone|spikeball\ allowance\ benefit\ subsidy|spikeball\ allowance\ benefit\ discount|spikeball\ allowance\ benefit\ voucher|subsidized\ spikeball\ allowance\ benefit|subsidized\ spikeball\ allowance\ benefits|company\ spikeball\ allowance\ benefit|company\ spikeball\ allowance\ benefits|spikeball\ allowance\ benefit\ –\ program|spikeball\ allowance\ benefit\ –\ included|spikeball\ allowance\ benefit!!|spikeball\ allowance\ benefits!!|spikeball\ allowance\ benefit!\?|spikeball\ allowance\ benefit\ for\ students|spikeball\ allowance\ benefits\ for\ students|spikeball\ allowance\ benefit\ for\ learners|spikeball\ allowance\ benefits\ for\ learners|spikeball\ allowance\ benefit\ for\ pupils|spikeball\ allowance\ benefit\ for\ teachers|spikeball\ allowance\ benefit\ for\ parents|spikeball\ allowance\ benefit\ for\ graduates|spikeball\ allowance\ benefit\ for\ alumni|spikeball\ allowance\ benefit\ for\ a\ student|student\ spikeball\ allowance\ benefit|student\ spikeball\ allowance\ benefits|spikeball\ allowance\ benefit\ credit|spikeball\ allowance\ benefits\ credit|spikeball\ allowance\ benefit\ credits|spikeball\ allowance\ benefit\ worth\ \$250|spikeball\ allowance\ benefits\ worth\ \$250|spikeball\ allowance\ benefit\ worth\ \$50|spikeball\ allowance\ benefit\ worth\ \$200|spikeball\ allowance\ benefit\ worth\ \$75|spikeball\ allowance\ benefit\ worth\ \$150|spikeball\ allowance\ benefit\ of\ \$500|spikeball\ allowance\ benefits\ of\ \$500|spikeball\ allowance\ benefit\ up\ to\ \$250|spikeball\ allowance\ benefits\ up\ to\ \$250|spikeball\ allowance\ benefit\ allowance|spikeball\ allowance\ benefits\ allowance|spikeball\ allowance\ benefit\ cashback|spikeball\ allowance\ benefit\ rebate|spikeball\ allowance\ benefit\ refund|spikeball\ allowance\ benefit\-programs|spikeball\ allowance\ benefits\-programs|spikeball\ allowance\ benefit\-plans|spikeball\ allowance\ benefit\-packages|spikeball\ allowance\ benefit–program|spikeball\ allowance\ benefit–programs|spikeball\ allowance\ benefit–plan|spikeball\ allowance\ benefit–plans|spikeball\ allowance\ benefit–package|spikeball\ allowance\ benefit–packages|spikeball\ allowance\ benefits–program|spikeball\ allowance\ benefits–programs|spikeball\ allowance\ benefit—program|spikeball\ allowance\ benefit—programs|spikeball\ allowance\ benefit—plan|spikeball\ allowance\ benefit—package|spikeball\ allowance\ benefit\ \(staff\)|spikeball\ allowance\ benefits\ \(staff\)|spikeball\ allowance\ benefit\ \(employees\)|spikeball\ allowance\ benefit\ \(team\)|spikeball\ allowance\ benefit\ \(all\ staff\)|spikeball\ allowance\ benefit\ \(everyone\)|spikeball\ allowance\ benefit\ \(for\ staff\)|no\ spikeball\ allowance\ benefit|no\ spikeball\ allowance\ benefits|spikeball\ allowance\ benefit\ policy|spikeball\ allowance\ benefits\ policy|spikeball\ allowance\ benefit\ policies|spikeball\ allowance\ benefit\ for\ colleagues|spikeball\ allowance\ benefits\ for\ colleagues|spikeball\ allowance\ benefit\ for\ teammates|spikeball\ allowance\ benefits\ for\ teammates|spikeball\ allowance\ benefit\ for\ personnel|spikeball\ allowance\ benefits\ for\ personnel|spikeball\ allowance\ benefits–plan|spikeball\ allowance\ benefits–plans|spikeball\ allowance\ benefits–package|spikeball\ allowance\ benefits–packages|spikeball\ allowance\ benefits—program|spikeball\ allowance\ benefits—programs|spikeball\ allowance\ benefits—plan|spikeball\ allowance\ benefits—plans|spikeball\ allowance\ benefits—package|spikeball\ allowance\ benefits—packages|spikeball\ allowance\ benefit—plans|spikeball\ allowance\ benefit—packages|spikeball\ allowance\ benefit\-perk|spikeball\ allowance\ benefit\-perks|spikeball\ allowance\ benefits\-perk|spikeball\ allowance\ benefit\-scheme|spikeball\ allowance\ benefit\-schemes|spikeball\ allowance\ benefit\-option|spikeball\ allowance\ benefit\-options|spikeball\ allowance\ benefit\-policy|spikeball\ allowance\ benefit\-policies|spikeball\ allowance\ benefit\-entitlement|spikeball\ allowance\ benefit\-reimbursement|spikeball\ allowance\ benefit\-stipend|spikeball\ allowance\ benefit\-allowance|a\ spikeball\ allowance\ benefit\ plan|a\ spikeball\ allowance\ benefit\ plans|a\ spikeball\ allowance\ benefit\ package|a\ spikeball\ allowance\ benefit\ packages|a\ spikeball\ allowance\ benefits\ plan|a\ spikeball\ allowance\ benefits\ package|a\ spikeball\ allowance\ benefit\ perk|a\ spikeball\ allowance\ benefit\ scheme|a\ spikeball\ allowance\ benefit\ policy|the\ spikeball\ allowance\ benefit\ plan|the\ spikeball\ allowance\ benefit\ package|the\ spikeball\ allowance\ benefits\ plan|the\ spikeball\ allowance\ benefits\ package|the\ spikeball\ allowance\ benefit\ perk|the\ spikeball\ allowance\ benefit\ scheme|spikeball\ allowance\ benefit\ today|spikeball\ allowance\ benefits\ today|spikeball\ allowance\ benefit\ now|spikeball\ allowance\ benefits\ now|spikeball\ allowance\ benefit\ plan\ today|spikeball\ allowance\ benefit\ program\ today|spikeball\ allowance\ benefit\ of\ \$400|spikeball\ allowance\ benefits\ of\ \$400|spikeball\ allowance\ benefit\ worth\ \$400|spikeball\ allowance\ benefits\ worth\ \$400|spikeball\ allowance\ benefit\ up\ to\ \$400|spikeball\ allowance\ benefits\ up\ to\ \$400|spikeball\ allowance\ benefit\ of\ \$600|spikeball\ allowance\ benefits\ of\ \$600|spikeball\ allowance\ benefit\ worth\ \$600|spikeball\ allowance\ benefits\ worth\ \$600|spikeball\ allowance\ benefit\ up\ to\ \$600|spikeball\ allowance\ benefits\ up\ to\ \$600|spikeball\ allowance\ benefit\ of\ \$800|spikeball\ allowance\ benefits\ of\ \$800|spikeball\ allowance\ benefit\ worth\ \$800|spikeball\ allowance\ benefits\ worth\ \$800|spikeball\ allowance\ benefit\ up\ to\ \$800|spikeball\ allowance\ benefits\ up\ to\ \$800|spikeball\ allowance\ benefit\ for\ dads|spikeball\ allowance\ benefits\ for\ dads|spikeball\ allowance\ benefit\ for\ fathers|spikeball\ allowance\ benefits\ for\ fathers|spikeball\ allowance\ benefits\ for\ parents|spikeball\ allowance\ benefit\ for\ crew|spikeball\ allowance\ benefits\ for\ crew|spikeball\ allowance\ benefit\ for\ aides|spikeball\ allowance\ benefits\ for\ aides|spikeball\ allowance\ benefit\ for\ temps|spikeball\ allowance\ benefits\ for\ temps|spikeball\ allowance\ benefit\ for\ helpers|spikeball\ allowance\ benefits\ for\ helpers|spikeball\ allowance\ benefit\ for\ apprentices|spikeball\ allowance\ benefits\ for\ apprentices|spikeball\ allowance\ benefit\ for\ applicants|spikeball\ allowance\ benefits\ for\ applicants|spikeball\ allowance\ benefit\ for\ candidates|spikeball\ allowance\ benefits\ for\ candidates|spikeball\ allowance\ benefit\ for\ executives|spikeball\ allowance\ benefits\ for\ executives|spikeball\ allowance\ benefit\ bonus|spikeball\ allowance\ benefits\ bonus|spikeball\ allowance\ benefit\ grant|spikeball\ allowance\ benefits\ grant|spikeball\ allowance\ benefit\ points|spikeball\ allowance\ benefits\ points|spikeball\ allowance\ benefit\ reward|spikeball\ allowance\ benefits\ reward|spikeball\ allowance\ benefit\ coverage|spikeball\ allowance\ benefits\ coverage|spikeball\ allowance\ benefit\ fund|spikeball\ allowance\ benefits\ fund|spikeball\ allowance\ benefit\ support|spikeball\ allowance\ benefits\ support|additional\ spikeball\ allowance\ benefit|additional\ spikeball\ allowance\ benefits|extra\ spikeball\ allowance\ benefit|extra\ spikeball\ allowance\ benefits|spikeball\ allowance\ benefit\ \$400|spikeball\ allowance\ benefits\ \$400|spikeball\ allowance\ benefit\ \$600|spikeball\ allowance\ benefits\ \$600|spikeball\ allowance\ benefit\ \$800|spikeball\ allowance\ benefits\ \$800|spikeball\ allowance\ benefit\ \$900|spikeball\ allowance\ benefits\ \$900|spikeball\ allowance\ benefit\ of\ \$900|spikeball\ allowance\ benefits\ of\ \$900|spikeball\ allowance\ benefit\ worth\ \$900|spikeball\ allowance\ benefits\ worth\ \$900|spikeball\ allowance\ benefit\ up\ to\ \$900|spikeball\ allowance\ benefits\ up\ to\ \$900|spikeball\ allowance\ benefit\ for\ moms|spikeball\ allowance\ benefits\ for\ moms|spikeball\ allowance\ benefit\ for\ mothers|spikeball\ allowance\ benefits\ for\ mothers|spikeball\ allowance\ benefit\ for\ kids|spikeball\ allowance\ benefits\ for\ kids|spikeball\ allowance\ benefit\ for\ children|spikeball\ allowance\ benefits\ for\ children|spikeball\ allowance\ benefit\ for\ seniors|spikeball\ allowance\ benefits\ for\ seniors|spikeball\ allowance\ benefit\ for\ retirees|spikeball\ allowance\ benefits\ for\ retirees|spikeball\ allowance\ benefit\ for\ veterans|spikeball\ allowance\ benefits\ for\ veterans|spikeball\ allowance\ benefit\ for\ spouses|spikeball\ allowance\ benefits\ for\ spouses|spikeball\ allowance\ benefit\ for\ partners|spikeball\ allowance\ benefits\ for\ partners|spikeball\ allowance\ benefit\ for\ families|spikeball\ allowance\ benefits\ for\ families|spikeball\ allowance\ benefit\ for\ dependents|spikeball\ allowance\ benefits\ for\ dependents|spikeball\ allowance\ benefit\ card|spikeball\ allowance\ benefits\ card|spikeball\ allowance\ benefit\ pass|spikeball\ allowance\ benefits\ pass|spikeball\ allowance\ benefit\ access|spikeball\ allowance\ benefits\ access|spikeball\ allowance\ benefit\ entry|spikeball\ allowance\ benefits\ entry|spikeball\ allowance\ benefit\ \$1000|spikeball\ allowance\ benefits\ \$1000|spikeball\ allowance\ benefit\ worth\ \$1000|spikeball\ allowance\ benefits\ worth\ \$1000|spikeball\ allowance\ benefit\ up\ to\ \$1000|spikeball\ allowance\ benefits\ up\ to\ \$1000|spikeball\ allowance\ benefit\ \$125|spikeball\ allowance\ benefits\ \$125|spikeball\ allowance\ benefit\ \$175|spikeball\ allowance\ benefits\ \$175|spikeball\ allowance\ benefit\ for\ grandparents|spikeball\ allowance\ benefits\ for\ grandparents|spikeball\ allowance\ benefit\ for\ toddlers|spikeball\ allowance\ benefits\ for\ toddlers|spikeball\ allowance\ benefit\ for\ infants|spikeball\ allowance\ benefits\ for\ infants|spikeball\ allowance\ benefit\ for\ babies|spikeball\ allowance\ benefits\ for\ babies|spikeball\ allowance\ benefit\ for\ teens|spikeball\ allowance\ benefits\ for\ teens|spikeball\ allowance\ benefit\ for\ teenagers|spikeball\ allowance\ benefits\ for\ teenagers|spikeball\ allowance\ benefit\ for\ adults|spikeball\ allowance\ benefits\ for\ adults|spikeball\ allowance\ benefit\ for\ women|spikeball\ allowance\ benefits\ for\ women|spikeball\ allowance\ benefit\ for\ men|spikeball\ allowance\ benefits\ for\ men|spikeball\ allowance\ benefit\ for\ girls|spikeball\ allowance\ benefits\ for\ girls|spikeball\ allowance\ benefit\ for\ boys|spikeball\ allowance\ benefits\ for\ boys|spikeball\ allowance\ benefit\ ticket|spikeball\ allowance\ benefits\ ticket|spikeball\ allowance\ benefits\ voucher|spikeball\ allowance\ benefit\ membership|spikeball\ allowance\ benefits\ membership|spikeball\ allowance\ benefit\ subscription|spikeball\ allowance\ benefits\ subscription|spikeball\ allowance\ benefit\ \$1500|spikeball\ allowance\ benefits\ \$1500|spikeball\ allowance\ benefit\ worth\ \$1500|spikeball\ allowance\ benefits\ worth\ \$1500|spikeball\ allowance\ benefit\ up\ to\ \$1500|spikeball\ allowance\ benefits\ up\ to\ \$1500|spikeball\ allowance\ benefit\ \$225|spikeball\ allowance\ benefits\ \$225|spikeball\ allowance\ benefit\ \$275|spikeball\ allowance\ benefits\ \$275|spikeball\ allowance\ benefit\ is\ included|spikeball\ allowance\ benefits\ are\ included|spikeball\ allowance\ benefit\ is\ provided|spikeball\ allowance\ benefits\ are\ provided|spikeball\ allowance\ benefit\ \-\ included|spikeball\ allowance\ benefits\ \-\ included|spikeball\ allowance\ benefit\ \-\ provided|spikeball\ allowance\ benefits\ \-\ provided|a\ monthly\ spikeball\ allowance\ benefit|a\ monthly\ spikeball\ allowance\ benefits|the\ monthly\ spikeball\ allowance\ benefit|spikeball\ allowance\ benefit\ per\ month|spikeball\ allowance\ benefits\ per\ month|spikeball\ allowance\ benefit\ per\ year|spikeball\ allowance\ benefits\ per\ year|spikeball\ allowance\ benefit\ \(worth\ \$100\)|spikeball\ allowance\ benefits\ \(worth\ \$100\)|spikeball\ allowance\ benefit\ \&\ more|spikeball\ allowance\ benefits\ \&\ more|spikeball\ allowance\ benefit\ from\ day\ one|spikeball\ allowance\ benefits\ from\ day\ one|spikeball\ allowance\ benefit\ for\ every\ employee|spikeball\ allowance\ benefits\ for\ every\ employee|spikeball\ allowance\ benefit\ for\ each\ employee|spikeball\ allowance\ benefits\ for\ each\ employee|spikeball\ allowance\ benefit\ for\ every\ worker|spikeball\ allowance\ benefits\ for\ every\ worker|spikeball\ allowance\ benefit\ for\ each\ worker|spikeball\ allowance\ benefits\ for\ each\ worker|spikeball\ allowance\ benefit\ for\ employee|spikeball\ allowance\ benefits\ for\ employee|spikeball\ allowance\ benefit\ for\ worker|spikeball\ allowance\ benefits\ for\ worker|spikeball\ allowance\ benefit\ for\ all\ the\ staff|spikeball\ allowance\ benefits\ for\ all\ the\ staff|spikeball\ allowance\ benefit\ for\ all\ the\ employees|spikeball\ allowance\ benefits\ for\ all\ the\ employees|spikeball\ allowance\ benefit\ perks|spikeball\ allowance\ benefits\ perks|spikeball\ allowance\ benefit\ weekly|spikeball\ allowance\ benefits\ weekly|spikeball\ allowance\ benefit\ \$700|spikeball\ allowance\ benefits\ \$700|spikeball\ allowance\ benefit\ \$500|spikeball\ allowance\ benefits\ \$500|spikeball\ allowance\ benefit\ worth\ \$950|spikeball\ allowance\ benefits\ worth\ \$950|spikeball\ allowance\ benefit\ worth\ \$700|spikeball\ allowance\ benefits\ worth\ \$700|spikeball\ allowance\ benefit\ up\ to\ \$700|spikeball\ allowance\ benefits\ up\ to\ \$700|spikeball\ allowance\ benefit\ for\ sons|spikeball\ allowance\ benefits\ for\ sons|spikeball\ allowance\ benefit\ for\ daughters|spikeball\ allowance\ benefits\ for\ daughters|spikeball\ allowance\ benefit\ for\ siblings|spikeball\ allowance\ benefits\ for\ siblings|spikeball\ allowance\ benefit\ for\ brothers|spikeball\ allowance\ benefits\ for\ brothers|spikeball\ allowance\ benefit\ for\ sisters|spikeball\ allowance\ benefits\ for\ sisters|spikeball\ allowance\ benefit\ for\ husbands|spikeball\ allowance\ benefits\ for\ husbands|spikeball\ allowance\ benefit\ for\ wives|spikeball\ allowance\ benefits\ for\ wives|spikeball\ allowance\ benefit\ for\ grandchildren|spikeball\ allowance\ benefits\ for\ grandchildren|spikeball\ allowance\ benefit\ for\ nieces|spikeball\ allowance\ benefits\ for\ nieces|spikeball\ allowance\ benefit\ for\ nephews|spikeball\ allowance\ benefits\ for\ nephews|spikeball\ allowance\ benefit\ for\ uncles|spikeball\ allowance\ benefits\ for\ uncles|spikeball\ allowance\ benefit\ for\ aunts|spikeball\ allowance\ benefits\ for\ aunts|spikeball\ allowance\ benefit\ for\ cousins|spikeball\ allowance\ benefits\ for\ cousins|spikeball\ allowance\ benefit\ wallet|spikeball\ allowance\ benefits\ wallet|spikeball\ allowance\ benefit\ gift|spikeball\ allowance\ benefits\ gift|spikeball\ allowance\ benefit\ coupon|spikeball\ allowance\ benefits\ coupon|spikeball\ allowance\ benefit\ deal|spikeball\ allowance\ benefits\ deal|spikeball\ allowance\ benefit\ credit\ card|spikeball\ allowance\ benefits\ credit\ card|spikeball\ allowance\ benefit\ gift\ card|spikeball\ allowance\ benefits\ gift\ card|spikeball\ allowance\ benefit\ \$2000|spikeball\ allowance\ benefits\ \$2000|spikeball\ allowance\ benefit\ worth\ \$2000|spikeball\ allowance\ benefits\ worth\ \$2000|spikeball\ allowance\ benefit\ up\ to\ \$2000|spikeball\ allowance\ benefits\ up\ to\ \$2000|spikeball\ allowance\ benefit\ \$325|spikeball\ allowance\ benefits\ \$325|spikeball\ allowance\ benefit\ \$375|spikeball\ allowance\ benefits\ \$375|spikeball\ allowance\ benefit…|spikeball\ allowance\ benefits…|spikeball\ allowance\ benefit\ …|spikeball\ allowance\ benefits\ …|spikeball\ allowance\ benefit\-|spikeball\ allowance\ benefits\-|spikeball\ allowance\ benefit\ \-|spikeball\ allowance\ benefits\ \-|spikeball\ allowance\ benefit–|spikeball\ allowance\ benefits–|spikeball\ allowance\ benefit—|spikeball\ allowance\ benefits—|spikeball\ allowance\ benefit\ wallet\ for\ employees|spikeball\ allowance\ benefits\ wallet\ for\ employees|spikeball\ allowance\ benefit\ wallet\ for\ staff|spikeball\ allowance\ benefits\ wallet\ for\ staff|spikeball\ allowance\ benefit\ for\ in\-laws|spikeball\ allowance\ benefits\ for\ in\-laws|spikeball\ allowance\ benefit\ for\ stepchildren|spikeball\ allowance\ benefits\ for\ stepchildren|spikeball\ allowance\ benefit\ for\ stepkids|spikeball\ allowance\ benefits\ for\ stepkids|spikeball\ allowance\ benefit\ for\ foster\ children|spikeball\ allowance\ benefits\ for\ foster\ children|spikeball\ allowance\ benefit\ for\ adopted\ children|spikeball\ allowance\ benefits\ for\ adopted\ children|spikeball\ allowance\ benefit\ for\ godchildren|spikeball\ allowance\ benefits\ for\ godchildren|spikeball\ allowance\ benefit\ for\ grandsons|spikeball\ allowance\ benefits\ for\ grandsons|spikeball\ allowance\ benefit\ for\ granddaughters|spikeball\ allowance\ benefits\ for\ granddaughters|spikeball\ allowance\ benefit\ for\ great\-grandchildren|spikeball\ allowance\ benefits\ for\ great\-grandchildren|spikeball\ allowance\ benefit\ for\ parents\-in\-law|spikeball\ allowance\ benefits\ for\ parents\-in\-law|spikeball\ allowance\ benefit\ for\ mothers\-in\-law|spikeball\ allowance\ benefits\ for\ mothers\-in\-law|spikeball\ allowance\ benefit\ for\ fathers\-in\-law|spikeball\ allowance\ benefits\ for\ fathers\-in\-law|spikeball\ allowance\ benefit\ for\ sisters\-in\-law|spikeball\ allowance\ benefits\ for\ sisters\-in\-law|spikeball\ allowance\ benefit\ for\ brothers\-in\-law|spikeball\ allowance\ benefits\ for\ brothers\-in\-law|spikeball\ allowance\ benefit\ check|spikeball\ allowance\ benefits\ check|spikeball\ allowance\ benefit\ payout|spikeball\ allowance\ benefits\ payout|spikeball\ allowance\ benefit\ app|spikeball\ allowance\ benefits\ app|spikeball\ allowance\ benefit\ portal|spikeball\ allowance\ benefits\ portal|spikeball\ allowance\ benefit\ account|spikeball\ allowance\ benefits\ account|spikeball\ allowance\ benefit\ balance|spikeball\ allowance\ benefits\ balance|spikeball\ allowance\ benefit\ \$2500|spikeball\ allowance\ benefits\ \$2500|spikeball\ allowance\ benefit\ worth\ \$2500|spikeball\ allowance\ benefits\ worth\ \$2500|spikeball\ allowance\ benefit\ up\ to\ \$2500|spikeball\ allowance\ benefits\ up\ to\ \$2500|spikeball\ allowance\ benefit\ \$100|spikeball\ allowance\ benefits\ \$100|spikeball\ allowance\ benefit\ \$425|spikeball\ allowance\ benefits\ \$425|spikeball\ allowance\ benefit\ \$475|spikeball\ allowance\ benefits\ \$475|spikeball\ allowance\ benefit\ each\ month|spikeball\ allowance\ benefits\ each\ month|spikeball\ allowance\ benefit\ every\ month|spikeball\ allowance\ benefits\ every\ month|spikeball\ allowance\ benefit\ each\ year|spikeball\ allowance\ benefits\ each\ year|spikeball\ allowance\ benefit\ every\ year|spikeball\ allowance\ benefits\ every\ year|spikeball\ allowance\ benefit\ each\ week|spikeball\ allowance\ benefits\ each\ week|spikeball\ allowance\ benefit\ every\ week|spikeball\ allowance\ benefits\ every\ week|spikeball\ allowance\ benefit\ each\ day|spikeball\ allowance\ benefits\ each\ day|spikeball\ allowance\ benefit\ every\ day|spikeball\ allowance\ benefits\ every\ day|spikeball\ allowance\ benefit\ per\ week|spikeball\ allowance\ benefits\ per\ week|spikeball\ allowance\ benefit\ per\ day|spikeball\ allowance\ benefits\ per\ day|spikeball\ allowance\ benefit;|spikeball\ allowance\ benefits;|spikeball\ allowance\ benefit,|spikeball\ allowance\ benefits,|spikeball\ allowance\ benefit\ check\ for\ employees|spikeball\ allowance\ benefits\ check\ for\ employees|spikeball\ allowance\ benefit\ account\ for\ staff|spikeball\ allowance\ benefits\ account\ for\ staff|free\ spikeball\ allowance\ benefits\ for\ all\ staff|free\ spikeball\ allowance\ benefit\ for\ all\ employees|free\ spikeball\ allowance\ benefits\ for\ all\ employees|free\ spikeball\ allowance\ benefits\ for\ team|free\ spikeball\ allowance\ benefit\ for\ volunteers|free\ spikeball\ allowance\ benefits\ for\ volunteers|free\ spikeball\ allowance\ benefit\ for\ workers|free\ spikeball\ allowance\ benefits\ for\ workers|free\ spikeball\ allowance\ benefit\ for\ everyone|free\ spikeball\ allowance\ benefits\ for\ everyone|free\ spikeball\ allowance\ benefit\ for\ team\ members|free\ spikeball\ allowance\ benefits\ for\ team\ members|free\ spikeball\ allowance\ benefit\ for\ colleagues|free\ spikeball\ allowance\ benefits\ for\ colleagues|includes\ spikeball\ allowance\ benefit\ for\ staff|includes\ spikeball\ allowance\ benefits\ for\ staff|includes\ spikeball\ allowance\ benefit\ for\ employees|includes\ spikeball\ allowance\ benefits\ for\ employees|includes\ spikeball\ allowance\ benefit\ for\ all\ staff|includes\ spikeball\ allowance\ benefits\ for\ all\ staff|includes\ spikeball\ allowance\ benefit\ for\ all\ employees|includes\ spikeball\ allowance\ benefits\ for\ all\ employees|includes\ spikeball\ allowance\ benefit\ for\ team|includes\ spikeball\ allowance\ benefits\ for\ team|includes\ spikeball\ allowance\ benefit\ for\ volunteers|includes\ spikeball\ allowance\ benefits\ for\ volunteers|includes\ spikeball\ allowance\ benefit\ for\ workers|includes\ spikeball\ allowance\ benefits\ for\ workers|includes\ spikeball\ allowance\ benefit\ for\ everyone|includes\ spikeball\ allowance\ benefits\ for\ everyone|includes\ spikeball\ allowance\ benefit\ for\ team\ members|includes\ spikeball\ allowance\ benefits\ for\ team\ members|includes\ spikeball\ allowance\ benefit\ for\ colleagues|includes\ spikeball\ allowance\ benefits\ for\ colleagues|with\ spikeball\ allowance\ benefit\ for\ staff|with\ spikeball\ allowance\ benefits\ for\ staff|with\ spikeball\ allowance\ benefit\ for\ employees|with\ spikeball\ allowance\ benefits\ for\ employees|with\ spikeball\ allowance\ benefit\ for\ all\ staff|with\ spikeball\ allowance\ benefits\ for\ all\ staff|with\ spikeball\ allowance\ benefit\ for\ all\ employees|with\ spikeball\ allowance\ benefits\ for\ all\ employees|with\ spikeball\ allowance\ benefit\ for\ team|with\ spikeball\ allowance\ benefits\ for\ team|with\ spikeball\ allowance\ benefit\ for\ volunteers|with\ spikeball\ allowance\ benefits\ for\ volunteers|with\ spikeball\ allowance\ benefit\ for\ workers|with\ spikeball\ allowance\ benefits\ for\ workers|with\ spikeball\ allowance\ benefit\ for\ everyone|with\ spikeball\ allowance\ benefits\ for\ everyone|with\ spikeball\ allowance\ benefit\ for\ team\ members|with\ spikeball\ allowance\ benefits\ for\ team\ members|with\ spikeball\ allowance\ benefit\ for\ colleagues|with\ spikeball\ allowance\ benefits\ for\ colleagues|our\ spikeball\ allowance\ benefits\ for\ employees|our\ spikeball\ allowance\ benefit\ for\ all\ staff|our\ spikeball\ allowance\ benefits\ for\ all\ staff|our\ spikeball\ allowance\ benefit\ for\ all\ employees|our\ spikeball\ allowance\ benefits\ for\ all\ employees|our\ spikeball\ allowance\ benefits\ for\ team|our\ spikeball\ allowance\ benefit\ for\ volunteers|our\ spikeball\ allowance\ benefits\ for\ volunteers|our\ spikeball\ allowance\ benefit\ for\ workers|our\ spikeball\ allowance\ benefits\ for\ workers|our\ spikeball\ allowance\ benefit\ for\ everyone|our\ spikeball\ allowance\ benefits\ for\ everyone|our\ spikeball\ allowance\ benefit\ for\ team\ members|our\ spikeball\ allowance\ benefits\ for\ team\ members|our\ spikeball\ allowance\ benefit\ for\ colleagues|our\ spikeball\ allowance\ benefits\ for\ colleagues|your\ spikeball\ allowance\ benefits\ for\ staff|your\ spikeball\ allowance\ benefit\ for\ employees|your\ spikeball\ allowance\ benefits\ for\ employees|your\ spikeball\ allowance\ benefit\ for\ all\ staff|your\ spikeball\ allowance\ benefits\ for\ all\ staff|your\ spikeball\ allowance\ benefit\ for\ all\ employees|your\ spikeball\ allowance\ benefits\ for\ all\ employees|your\ spikeball\ allowance\ benefit\ for\ team|your\ spikeball\ allowance\ benefits\ for\ team|your\ spikeball\ allowance\ benefit\ for\ volunteers|your\ spikeball\ allowance\ benefits\ for\ volunteers|your\ spikeball\ allowance\ benefit\ for\ workers|your\ spikeball\ allowance\ benefits\ for\ workers|your\ spikeball\ allowance\ benefit\ for\ everyone|your\ spikeball\ allowance\ benefits\ for\ everyone|your\ spikeball\ allowance\ benefit\ for\ team\ members|your\ spikeball\ allowance\ benefits\ for\ team\ members|your\ spikeball\ allowance\ benefit\ for\ colleagues|your\ spikeball\ allowance\ benefits\ for\ colleagues|spikeball\ allowance\ benefit\ for\ widows|spikeball\ allowance\ benefits\ for\ widows|spikeball\ allowance\ benefit\ for\ widowers|spikeball\ allowance\ benefits\ for\ widowers|spikeball\ allowance\ benefit\ for\ orphans|spikeball\ allowance\ benefits\ for\ orphans|spikeball\ allowance\ benefit\ for\ foster\ parents|spikeball\ allowance\ benefits\ for\ foster\ parents|spikeball\ allowance\ benefit\ for\ single\ parents|spikeball\ allowance\ benefits\ for\ single\ parents|spikeball\ allowance\ benefit\ for\ new\ parents|spikeball\ allowance\ benefits\ for\ new\ parents|spikeball\ allowance\ benefit\ for\ expecting\ mothers|spikeball\ allowance\ benefits\ for\ expecting\ mothers|spikeball\ allowance\ benefit\ for\ pregnant\ women|spikeball\ allowance\ benefits\ for\ pregnant\ women|spikeball\ allowance\ benefit\ helpline|spikeball\ allowance\ benefits\ helpline|spikeball\ allowance\ benefit\ hotline|spikeball\ allowance\ benefits\ hotline|spikeball\ allowance\ benefit\ center|spikeball\ allowance\ benefits\ center|spikeball\ allowance\ benefit\ centre|spikeball\ allowance\ benefits\ centre|spikeball\ allowance\ benefit\ office|spikeball\ allowance\ benefits\ office|spikeball\ allowance\ benefit\ desk|spikeball\ allowance\ benefits\ desk|spikeball\ allowance\ benefit\ line|spikeball\ allowance\ benefits\ line|spikeball\ allowance\ benefit\ \$3000|spikeball\ allowance\ benefits\ \$3000|spikeball\ allowance\ benefit\ worth\ \$3000|spikeball\ allowance\ benefits\ worth\ \$3000|spikeball\ allowance\ benefit\ up\ to\ \$3000|spikeball\ allowance\ benefits\ up\ to\ \$3000|spikeball\ allowance\ benefit\ \$525|spikeball\ allowance\ benefits\ \$525|spikeball\ allowance\ benefit\ \$575|spikeball\ allowance\ benefits\ \$575|spikeball\ allowance\ benefit\ twice\ a\ month|spikeball\ allowance\ benefits\ twice\ a\ month|spikeball\ allowance\ benefit\ twice\ a\ year|spikeball\ allowance\ benefits\ twice\ a\ year|spikeball\ allowance\ benefit\ once\ a\ month|spikeball\ allowance\ benefits\ once\ a\ month|spikeball\ allowance\ benefit\ once\ a\ year|spikeball\ allowance\ benefits\ once\ a\ year|spikeball\ allowance\ benefit\.\.|spikeball\ allowance\ benefits\.\.|free\ spikeball\-allowance\ benefit|free\ spikeball\-allowance\ benefits|includes\ spikeball\-allowance\ benefit|includes\ spikeball\-allowance\ benefits|with\ spikeball\-allowance\ benefit|with\ spikeball\-allowance\ benefits|our\ spikeball\-allowance\ benefit|our\ spikeball\-allowance\ benefits|your\ spikeball\-allowance\ benefit|your\ spikeball\-allowance\ benefits|a\ spikeball\-allowance\ benefits|the\ spikeball\-allowance\ benefit|monthly\ spikeball\-allowance\ benefit|monthly\ spikeball\-allowance\ benefits|annual\ spikeball\-allowance\ benefit|annual\ spikeball\-allowance\ benefits|generous\ spikeball\-allowance\ benefit|generous\ spikeball\-allowance\ benefits|paid\ spikeball\-allowance\ benefit|paid\ spikeball\-allowance\ benefits|spikeball\-allowance\ benefits\ for\ employees|spikeball\-allowance\ benefits\ for\ all\ staff|spikeball\-allowance\ benefits\ for\ all\ employees|spikeball\-allowance\ benefits\ for\ team|spikeball\-allowance\ benefit\ for\ volunteers|spikeball\-allowance\ benefits\ for\ volunteers|spikeball\-allowance\ benefit\ for\ workers|spikeball\-allowance\ benefits\ for\ workers|spikeball\-allowance\ benefit\ for\ everyone|spikeball\-allowance\ benefits\ for\ everyone|spikeball\-allowance\ benefit\ for\ team\ members|spikeball\-allowance\ benefits\ for\ team\ members|spikeball\-allowance\ benefit\ for\ colleagues|spikeball\-allowance\ benefits\ for\ colleagues|spikeball\-allowance\ benefit\ for\ contractors|spikeball\-allowance\ benefits\ for\ contractors|spikeball\-allowance\ benefit\ for\ interns|spikeball\-allowance\ benefits\ for\ interns|spikeball\-allowance\ benefit\ package|spikeball\-allowance\ benefits\ package|spikeball\-allowance\ benefit\ scheme|spikeball\-allowance\ benefits\ scheme|spikeball\-allowance\ benefit\ policy|spikeball\-allowance\ benefits\ policy|spikeball\-allowance\ benefit\ perk|spikeball\-allowance\ benefits\ perk|spikeball\-allowance\ benefit\ options|spikeball\-allowance\ benefits\ options|spikeball\ allowance\ benefit\ \$3500|spikeball\ allowance\ benefits\ \$3500|spikeball\ allowance\ benefit\ worth\ \$3500|spikeball\ allowance\ benefits\ worth\ \$3500|spikeball\ allowance\ benefit\ up\ to\ \$3500|spikeball\ allowance\ benefits\ up\ to\ \$3500|spikeball\ allowance\ benefit\ \$625|spikeball\ allowance\ benefits\ \$625|spikeball\ allowance\ benefit\ \$675|spikeball\ allowance\ benefits\ \$675|spikeball\ allowance\ benefit\ for\ stepparents|spikeball\ allowance\ benefits\ for\ stepparents|spikeball\ allowance\ benefit\ for\ stepmothers|spikeball\ allowance\ benefits\ for\ stepmothers|spikeball\ allowance\ benefit\ for\ stepfathers|spikeball\ allowance\ benefits\ for\ stepfathers|spikeball\ allowance\ benefit\ for\ godparents|spikeball\ allowance\ benefits\ for\ godparents|spikeball\ allowance\ benefit\ for\ godmothers|spikeball\ allowance\ benefits\ for\ godmothers|spikeball\ allowance\ benefit\ for\ godfathers|spikeball\ allowance\ benefits\ for\ godfathers|spikeball\ allowance\ benefit\ for\ boyfriends|spikeball\ allowance\ benefits\ for\ boyfriends|spikeball\ allowance\ benefit\ for\ girlfriends|spikeball\ allowance\ benefits\ for\ girlfriends|spikeball\ allowance\ benefit\ marketplace|spikeball\ allowance\ benefits\ marketplace|spikeball\ allowance\ benefit\ store|spikeball\ allowance\ benefits\ store|spikeball\ allowance\ benefit\ shop|spikeball\ allowance\ benefits\ shop|spikeball\ allowance\ benefit\ catalog|spikeball\ allowance\ benefits\ catalog|spikeball\ allowance\ benefit\ catalogue|spikeball\ allowance\ benefits\ catalogue|spikeball\ allowance\ benefit\ directory|spikeball\ allowance\ benefits\ directory|spikeball\ allowance\ benefit\ guide|spikeball\ allowance\ benefits\ guide|spikeball\ allowance\ benefit\ handbook|spikeball\ allowance\ benefits\ handbook|spikeball\ allowance\ benefit\ every\ other\ month|spikeball\ allowance\ benefits\ every\ other\ month|spikeball\ allowance\ benefit\ every\ other\ year|spikeball\ allowance\ benefits\ every\ other\ year|spikeball\ allowance\ benefit\ every\ other\ week|spikeball\ allowance\ benefits\ every\ other\ week|spikeball\ allowance\ benefit\ twice\ weekly|spikeball\ allowance\ benefits\ twice\ weekly|spikeball\ allowance\ benefit\ twice\ monthly|spikeball\ allowance\ benefits\ twice\ monthly|spikeball\ allowance\ benefit\ twice\ yearly|spikeball\ allowance\ benefits\ twice\ yearly|spikeball\ allowance\ benefit\ once\ weekly|spikeball\ allowance\ benefits\ once\ weekly|spikeball\ allowance\ benefits\.\.\.|"spikeball\ allowance\ benefit"|"spikeball\ allowance\ benefits"|'spikeball\ allowance\ benefit'|'spikeball\ allowance\ benefits'|“spikeball\ allowance\ benefit”|“spikeball\ allowance\ benefits”|‘spikeball\ allowance\ benefit’|‘spikeball\ allowance\ benefits’|\[spikeball\ allowance\ benefit\]|\[spikeball\ allowance\ benefits\]|\{spikeball\ allowance\ benefit\}|\{spikeball\ allowance\ benefits\}|«spikeball\ allowance\ benefit»|«spikeball\ allowance\ benefits»|\(spikeball\ allowance\ benefit|\(spikeball\ allowance\ benefits|\[spikeball\ allowance\ benefit|\[spikeball\ allowance\ benefits|spikeball​\ allowance\ benefit|spikeball​\ allowance\ benefits|spikeball\ allowance\ bene​fit|spikeball\ allowance\ bene​fits|spikeball‌\ allowance\ benefit|spikeball‌\ allowance\ benefits|spikeball\ allowance\ bene‌fit|spikeball\ allowance\ bene‌fits|spikeball‍\ allowance\ benefit|spikeball‍\ allowance\ benefits|spikeball\ allowance\ bene‍fit|spikeball\ allowance\ bene‍fits|spikeball­\ allowance\ benefit|spikeball­\ allowance\ benefits|spikeball\ allowance\ bene­fit|spikeball\ allowance\ bene­fits|spikeball⁠\ allowance\ benefit|spikeball⁠\ allowance\ benefits|spikeball\ allowance\ bene⁠fit|spikeball\ allowance\ bene⁠fits|spikeball﻿\ allowance\ benefit|spikeball﻿\ allowance\ benefits|spikeball\ allowance\ bene﻿fit|spikeball\ allowance\ bene﻿fits|spikeball\ allowance\ benefit\ \&\ perks|spikeball\ allowance\ benefits\ \&\ perks|spikeball\ allowance\ benefit\ \+\ perks|spikeball\ allowance\ benefits\ \+\ perks|spikeball\ allowance\ benefit\ \&\ benefits|spikeball\ allowance\ benefits\ \&\ benefits|spikeball\ allowance\ benefit\ \+\ benefits|spikeball\ allowance\ benefits\ \+\ benefits|spikeball\ allowance\ benefit\ \&\ extras|spikeball\ allowance\ benefits\ \&\ extras|spikeball\ allowance\ benefit\ \+\ extras|spikeball\ allowance\ benefits\ \+\ extras|plus\ spikeball\ allowance\ benefit|plus\ spikeball\ allowance\ benefits|plus\ spikeball\ allowance\ benefit\ program|plus\ spikeball\ allowance\ benefits\ program|also\ spikeball\ allowance\ benefit|also\ spikeball\ allowance\ benefits|also\ spikeball\ allowance\ benefit\ program|also\ spikeball\ allowance\ benefits\ program|our\ spikeball\ allowance\ benefit\ scheme|our\ spikeball\ allowance\ benefits\ scheme|our\ spikeball\ allowance\ benefit\ perk|our\ spikeball\ allowance\ benefits\ perk|your\ spikeball\ allowance\ benefits\ program|your\ spikeball\ allowance\ benefits\ plan|your\ spikeball\ allowance\ benefit\ package|your\ spikeball\ allowance\ benefits\ package|your\ spikeball\ allowance\ benefit\ scheme|your\ spikeball\ allowance\ benefits\ scheme|your\ spikeball\ allowance\ benefit\ perk|your\ spikeball\ allowance\ benefits\ perk|the\ spikeball\ allowance\ benefits\ program|the\ spikeball\ allowance\ benefits\ scheme|the\ spikeball\ allowance\ benefits\ perk|a\ spikeball\ allowance\ benefits\ scheme|a\ spikeball\ allowance\ benefits\ perk|free\ spikeball\ allowance\ benefit\ package|free\ spikeball\ allowance\ benefits\ package|free\ spikeball\ allowance\ benefit\ scheme|free\ spikeball\ allowance\ benefits\ scheme|free\ spikeball\ allowance\ benefit\ perk|free\ spikeball\ allowance\ benefits\ perk|staff\ spikeball\ allowance\ benefits\ program|staff\ spikeball\ allowance\ benefit\ plan|staff\ spikeball\ allowance\ benefits\ plan|staff\ spikeball\ allowance\ benefit\ package|staff\ spikeball\ allowance\ benefits\ package|staff\ spikeball\ allowance\ benefit\ scheme|staff\ spikeball\ allowance\ benefits\ scheme|staff\ spikeball\ allowance\ benefit\ perk|staff\ spikeball\ allowance\ benefits\ perk|employee\ spikeball\ allowance\ benefits\ plan|employee\ spikeball\ allowance\ benefit\ package|employee\ spikeball\ allowance\ benefits\ package|employee\ spikeball\ allowance\ benefit\ scheme|employee\ spikeball\ allowance\ benefits\ scheme|employee\ spikeball\ allowance\ benefit\ perk|employee\ spikeball\ allowance\ benefits\ perk|monthly\ spikeball\ allowance\ benefit\ scheme|monthly\ spikeball\ allowance\ benefits\ scheme|monthly\ spikeball\ allowance\ benefit\ perk|monthly\ spikeball\ allowance\ benefits\ perk|annual\ spikeball\ allowance\ benefits\ program|annual\ spikeball\ allowance\ benefits\ plan|annual\ spikeball\ allowance\ benefits\ package|annual\ spikeball\ allowance\ benefit\ scheme|annual\ spikeball\ allowance\ benefits\ scheme|annual\ spikeball\ allowance\ benefit\ perk|annual\ spikeball\ allowance\ benefits\ perk|generous\ spikeball\ allowance\ benefits\ plan|generous\ spikeball\ allowance\ benefits\ package|generous\ spikeball\ allowance\ benefit\ scheme|generous\ spikeball\ allowance\ benefits\ scheme|generous\ spikeball\ allowance\ benefit\ perk|generous\ spikeball\ allowance\ benefits\ perk|paid\ spikeball\ allowance\ benefit\ program|paid\ spikeball\ allowance\ benefits\ program|paid\ spikeball\ allowance\ benefit\ plan|paid\ spikeball\ allowance\ benefits\ plan|paid\ spikeball\ allowance\ benefit\ package|paid\ spikeball\ allowance\ benefits\ package|paid\ spikeball\ allowance\ benefit\ scheme|paid\ spikeball\ allowance\ benefits\ scheme|paid\ spikeball\ allowance\ benefit\ perk|paid\ spikeball\ allowance\ benefits\ perk|includes\ spikeball\ allowance\ benefit\ program|includes\ spikeball\ allowance\ benefits\ program|includes\ spikeball\ allowance\ benefit\ plan|includes\ spikeball\ allowance\ benefits\ plan|includes\ spikeball\ allowance\ benefit\ package|includes\ spikeball\ allowance\ benefits\ package|includes\ spikeball\ allowance\ benefit\ scheme|includes\ spikeball\ allowance\ benefits\ scheme|includes\ spikeball\ allowance\ benefit\ perk|includes\ spikeball\ allowance\ benefits\ perk|with\ spikeball\ allowance\ benefit\ program|with\ spikeball\ allowance\ benefits\ program|with\ spikeball\ allowance\ benefit\ plan|with\ spikeball\ allowance\ benefits\ plan|with\ spikeball\ allowance\ benefit\ package|with\ spikeball\ allowance\ benefits\ package|with\ spikeball\ allowance\ benefit\ scheme|with\ spikeball\ allowance\ benefits\ scheme|with\ spikeball\ allowance\ benefit\ perk|with\ spikeball\ allowance\ benefits\ perk|spikeball\ allowance\ benefit\ for\ fiances|spikeball\ allowance\ benefits\ for\ fiances|spikeball\ allowance\ benefit\ for\ fiancees|spikeball\ allowance\ benefits\ for\ fiancees|spikeball\ allowance\ benefit\ for\ roommates|spikeball\ allowance\ benefits\ for\ roommates|spikeball\ allowance\ benefit\ for\ housemates|spikeball\ allowance\ benefits\ for\ housemates|spikeball\ allowance\ benefit\ for\ neighbors|spikeball\ allowance\ benefits\ for\ neighbors|spikeball\ allowance\ benefit\ for\ neighbours|spikeball\ allowance\ benefits\ for\ neighbours|spikeball\ allowance\ benefit\ for\ guests|spikeball\ allowance\ benefits\ for\ guests|spikeball\ allowance\ benefit\ for\ visitors|spikeball\ allowance\ benefits\ for\ visitors|spikeball\ allowance\ benefit\ lounge|spikeball\ allowance\ benefits\ lounge|spikeball\ allowance\ benefit\ room|spikeball\ allowance\ benefits\ room|spikeball\ allowance\ benefit\ space|spikeball\ allowance\ benefits\ space|spikeball\ allowance\ benefit\ area|spikeball\ allowance\ benefits\ area|spikeball\ allowance\ benefit\ zone|spikeball\ allowance\ benefits\ zone|spikeball\ allowance\ benefit\ corner|spikeball\ allowance\ benefits\ corner|spikeball\ allowance\ benefit\ hub|spikeball\ allowance\ benefits\ hub|spikeball\ allowance\ benefit\ club|spikeball\ allowance\ benefits\ club|spikeball\ allowance\ benefit\ \$4000|spikeball\ allowance\ benefits\ \$4000|spikeball\ allowance\ benefit\ worth\ \$4000|spikeball\ allowance\ benefits\ worth\ \$4000|spikeball\ allowance\ benefit\ up\ to\ \$4000|spikeball\ allowance\ benefits\ up\ to\ \$4000|spikeball\ allowance\ benefit\ \$725|spikeball\ allowance\ benefits\ \$725|spikeball\ allowance\ benefit\ \$775|spikeball\ allowance\ benefits\ \$775|spikeball\ allowance\ benefit\ every\ fortnight|spikeball\ allowance\ benefits\ every\ fortnight|spikeball\ allowance\ benefit\ fortnightly|spikeball\ allowance\ benefits\ fortnightly|spikeball\ allowance\ benefit\ biweekly|spikeball\ allowance\ benefits\ biweekly|spikeball\ allowance\ benefit\ every\ two\ weeks|spikeball\ allowance\ benefits\ every\ two\ weeks|spikeball\ allowance\ benefit\ every\ two\ months|spikeball\ allowance\ benefits\ every\ two\ months|spikeball\ allowance\ benefit\~|spikeball\ allowance\ benefits\~|spikeball\ allowance\ benefit\*|spikeball\ allowance\ benefits\*|spikeball\ allowance\ benefit\ for\ landlords|spikeball\ allowance\ benefits\ for\ landlords|spikeball\ allowance\ benefit\ for\ landladies|spikeball\ allowance\ benefits\ for\ landladies|spikeball\ allowance\ benefit\ for\ tenants|spikeball\ allowance\ benefits\ for\ tenants|spikeball\ allowance\ benefit\ for\ renters|spikeball\ allowance\ benefits\ for\ renters|spikeball\ allowance\ benefit\ for\ homeowners|spikeball\ allowance\ benefits\ for\ homeowners|spikeball\ allowance\ benefit\ for\ residents|spikeball\ allowance\ benefits\ for\ residents|spikeball\ allowance\ benefit\ for\ occupants|spikeball\ allowance\ benefits\ for\ occupants|spikeball\ allowance\ benefit\ for\ dwellers|spikeball\ allowance\ benefits\ for\ dwellers|spikeball\ allowance\ benefit\ for\ lodgers|spikeball\ allowance\ benefits\ for\ lodgers|spikeball\ allowance\ benefit\ for\ boarders|spikeball\ allowance\ benefits\ for\ boarders|spikeball\ allowance\ benefit\ arena|spikeball\ allowance\ benefits\ arena|spikeball\ allowance\ benefit\ stadium|spikeball\ allowance\ benefits\ stadium|spikeball\ allowance\ benefit\ venue|spikeball\ allowance\ benefits\ venue|spikeball\ allowance\ benefit\ campus|spikeball\ allowance\ benefits\ campus|spikeball\ allowance\ benefit\ facility|spikeball\ allowance\ benefits\ facility|spikeball\ allowance\ benefit\ complex|spikeball\ allowance\ benefits\ complex|spikeball\ allowance\ benefit\ pavilion|spikeball\ allowance\ benefits\ pavilion|spikeball\ allowance\ benefit\ terrace|spikeball\ allowance\ benefits\ terrace|spikeball\ allowance\ benefit\ balcony|spikeball\ allowance\ benefits\ balcony|spikeball\ allowance\ benefit\ deck|spikeball\ allowance\ benefits\ deck|spikeball\ allowance\ benefit\ patio|spikeball\ allowance\ benefits\ patio|spikeball\ allowance\ benefit\ \$4500|spikeball\ allowance\ benefits\ \$4500|spikeball\ allowance\ benefit\ worth\ \$4500|spikeball\ allowance\ benefits\ worth\ \$4500|spikeball\ allowance\ benefit\ up\ to\ \$4500|spikeball\ allowance\ benefits\ up\ to\ \$4500|spikeball\ allowance\ benefit\ \$825|spikeball\ allowance\ benefits\ \$825|spikeball\ allowance\ benefit\ \$875|spikeball\ allowance\ benefits\ \$875|spikeball\ allowance\ benefit\ each\ quarter|spikeball\ allowance\ benefits\ each\ quarter|spikeball\ allowance\ benefit\ per\ quarter|spikeball\ allowance\ benefits\ per\ quarter|spikeball\ allowance\ benefit\ every\ semester|spikeball\ allowance\ benefits\ every\ semester|spikeball\ allowance\ benefit\ each\ semester|spikeball\ allowance\ benefits\ each\ semester|spikeball\ allowance\ benefit\ per\ semester|spikeball\ allowance\ benefits\ per\ semester|spikeball\ allowance\ benefit\ every\ trimester|spikeball\ allowance\ benefits\ every\ trimester|spikeball\ allowance\ benefit\^|spikeball\ allowance\ benefits\^|spikeball\ allowance\ benefit\#|spikeball\ allowance\ benefits\#|spikeball\ allowance\ benefit@|spikeball\ allowance\ benefits@|•spikeball\ allowance\ benefit|•spikeball\ allowance\ benefits|\*\ spikeball\ allowance\ benefit|\*\ spikeball\ allowance\ benefits|>\ spikeball\ allowance\ benefit|>\ spikeball\ allowance\ benefits|—\ spikeball\ allowance\ benefit|—\ spikeball\ allowance\ benefits|–\ spikeball\ allowance\ benefit|–\ spikeball\ allowance\ benefits|enjoy\ spikeball\ allowance\ benefit|enjoy\ spikeball\ allowance\ benefits|enjoy\ spikeball\ allowance\ benefit\ program|enjoy\ spikeball\ allowance\ benefits\ program|get\ spikeball\ allowance\ benefit|get\ spikeball\ allowance\ benefits|get\ spikeball\ allowance\ benefit\ program|get\ spikeball\ allowance\ benefits\ program|receive\ spikeball\ allowance\ benefit|receive\ spikeball\ allowance\ benefits|receive\ spikeball\ allowance\ benefit\ program|receive\ spikeball\ allowance\ benefits\ program|offering\ spikeball\ allowance\ benefit|offering\ spikeball\ allowance\ benefits|offering\ spikeball\ allowance\ benefit\ program|offering\ spikeball\ allowance\ benefits\ program|providing\ spikeball\ allowance\ benefit|providing\ spikeball\ allowance\ benefits|providing\ spikeball\ allowance\ benefit\ program|providing\ spikeball\ allowance\ benefits\ program|featuring\ spikeball\ allowance\ benefit|featuring\ spikeball\ allowance\ benefits|featuring\ spikeball\ allowance\ benefit\ program|featuring\ spikeball\ allowance\ benefits\ program|spikeball\ allowance\ benefit\ \&\ rewards|spikeball\ allowance\ benefits\ \&\ rewards|spikeball\ allowance\ benefit\ \+\ rewards|spikeball\ allowance\ benefits\ \+\ rewards|spikeball\ allowance\ benefit\ \&\ savings|spikeball\ allowance\ benefits\ \&\ savings|spikeball\ allowance\ benefit\ \+\ savings|spikeball\ allowance\ benefits\ \+\ savings|spikeball\ allowance\ benefit\ \&\ discounts|spikeball\ allowance\ benefits\ \&\ discounts|spikeball\ allowance\ benefit\ \+\ discounts|spikeball\ allowance\ benefits\ \+\ discounts|‹spikeball\ allowance\ benefit›|‹spikeball\ allowance\ benefits›|„spikeball\ allowance\ benefit“|„spikeball\ allowance\ benefits“|〈spikeball\ allowance\ benefit〉|〈spikeball\ allowance\ benefits〉|​spikeball\ allowance\ benefit|​spikeball\ allowance\ benefits|spikeball\ allowance\ benefit​|spikeball\ allowance\ benefits​|⁠spikeball\ allowance\ benefit|⁠spikeball\ allowance\ benefits|spikeball\ allowance\ benefit⁠|spikeball\ allowance\ benefits⁠|﻿spikeball\ allowance\ benefit|﻿spikeball\ allowance\ benefits|spikeball\ allowance\ benefit﻿|spikeball\ allowance\ benefits﻿|great\ spikeball\ allowance\ benefit|great\ spikeball\ allowance\ benefits|great\ spikeball\ allowance\ benefit\ program|discounted\ spikeball\ allowance\ benefit|discounted\ spikeball\ allowance\ benefits|discounted\ spikeball\ allowance\ benefit\ program|employer\-paid\ spikeball\ allowance\ benefit|employer\-paid\ spikeball\ allowance\ benefits|employer\-paid\ spikeball\ allowance\ benefit\ program|company\-paid\ spikeball\ allowance\ benefit|company\-paid\ spikeball\ allowance\ benefits|company\-paid\ spikeball\ allowance\ benefit\ program|exclusive\ spikeball\ allowance\ benefit|exclusive\ spikeball\ allowance\ benefits|exclusive\ spikeball\ allowance\ benefit\ program|premium\ spikeball\ allowance\ benefit|premium\ spikeball\ allowance\ benefits|premium\ spikeball\ allowance\ benefit\ program|spikeball\ allowance\ benefit\ after\ probation|spikeball\ allowance\ benefits\ after\ probation|spikeball\ allowance\ benefit\ for\ part\-time\ employees|spikeball\ allowance\ benefits\ for\ part\-time\ employees|spikeball\ allowance\ benefit\ for\ full\-time\ employees|spikeball\ allowance\ benefits\ for\ full\-time\ employees|spikeball\ allowance\ benefit\?\?|spikeball\ allowance\ benefits\?\?|spikeball\ allowance\ benefits!\?|spikeball\ allowance\ benefit\ for\ customers|spikeball\ allowance\ benefits\ for\ customers|spikeball\ allowance\ benefit\ for\ clients|spikeball\ allowance\ benefits\ for\ clients|spikeball\ allowance\ benefits\ for\ members|spikeball\ allowance\ benefit\ for\ subscribers|spikeball\ allowance\ benefits\ for\ subscribers|spikeball\ allowance\ benefit\ for\ patrons|spikeball\ allowance\ benefits\ for\ patrons|spikeball\ allowance\ benefit\ for\ shoppers|spikeball\ allowance\ benefits\ for\ shoppers|spikeball\ allowance\ benefit\ for\ buyers|spikeball\ allowance\ benefits\ for\ buyers|spikeball\ allowance\ benefit\ for\ users|spikeball\ allowance\ benefits\ for\ users|spikeball\ allowance\ benefit\ studio|spikeball\ allowance\ benefits\ studio|spikeball\ allowance\ benefit\ gymnasium|spikeball\ allowance\ benefits\ gymnasium|spikeball\ allowance\ benefit\ courtyard|spikeball\ allowance\ benefits\ courtyard|spikeball\ allowance\ benefit\ garden|spikeball\ allowance\ benefits\ garden|spikeball\ allowance\ benefit\ rooftop|spikeball\ allowance\ benefits\ rooftop|spikeball\ allowance\ benefit\ clubhouse|spikeball\ allowance\ benefits\ clubhouse|spikeball\ allowance\ benefit\ lodge|spikeball\ allowance\ benefits\ lodge|spikeball\ allowance\ benefit\ resort|spikeball\ allowance\ benefits\ resort|spikeball\ allowance\ benefit\ \$5000|spikeball\ allowance\ benefits\ \$5000|spikeball\ allowance\ benefit\ worth\ \$5000|spikeball\ allowance\ benefits\ worth\ \$5000|spikeball\ allowance\ benefit\ up\ to\ \$5000|spikeball\ allowance\ benefits\ up\ to\ \$5000|spikeball\ allowance\ benefit\ \$925|spikeball\ allowance\ benefits\ \$925|spikeball\ allowance\ benefit\ \$975|spikeball\ allowance\ benefits\ \$975|spikeball\ allowance\ benefit\ per\ annum|spikeball\ allowance\ benefits\ per\ annum|spikeball\ allowance\ benefit\ each\ trimester|spikeball\ allowance\ benefits\ each\ trimester|spikeball\ allowance\ benefit\ per\ trimester|spikeball\ allowance\ benefits\ per\ trimester|spikeball\ allowance\ benefit\ every\ academic\ year|spikeball\ allowance\ benefits\ every\ academic\ year|spikeball\ allowance\ benefit\ each\ academic\ year|spikeball\ allowance\ benefits\ each\ academic\ year|claim\ spikeball\ allowance\ benefit|claim\ spikeball\ allowance\ benefits|redeem\ spikeball\ allowance\ benefit|redeem\ spikeball\ allowance\ benefits|unlock\ spikeball\ allowance\ benefit|unlock\ spikeball\ allowance\ benefits|access\ spikeball\ allowance\ benefit|access\ spikeball\ allowance\ benefits|explore\ spikeball\ allowance\ benefit|explore\ spikeball\ allowance\ benefits|discover\ spikeball\ allowance\ benefit|discover\ spikeball\ allowance\ benefits|spikeball\ allowance\ benefit\ \&\ bonuses|spikeball\ allowance\ benefits\ \&\ bonuses|spikeball\ allowance\ benefit\ \+\ bonuses|spikeball\ allowance\ benefits\ \+\ bonuses|spikeball\ allowance\ benefit\ \&\ offers|spikeball\ allowance\ benefits\ \&\ offers|spikeball\ allowance\ benefit\ \+\ offers|spikeball\ allowance\ benefits\ \+\ offers|spikeball\ allowance\ benefit\ \&\ deals|spikeball\ allowance\ benefits\ \&\ deals|spikeball\ allowance\ benefit\ \+\ deals|spikeball\ allowance\ benefits\ \+\ deals|《spikeball\ allowance\ benefit》|《spikeball\ allowance\ benefits》|「spikeball\ allowance\ benefit」|「spikeball\ allowance\ benefits」|【spikeball\ allowance\ benefit】|【spikeball\ allowance\ benefits】|spikeball\ allowance\ benefit%|spikeball\ allowance\ benefits%|spikeball\ allowance\ benefit\ worth\ \$5001|spikeball\ allowance\ benefits\ worth\ \$5001|spikeball\ allowance\ benefit\ worth\ \$5002|redeem\ spikeball\ allowance\ benefit\ program|redeem\ spikeball\ allowance\ benefits\ program|redeem\ spikeball\ allowance\ benefit\ plan|spikeball\ allowance\ benefit\ program\ worth\ \$580|spikeball\ allowance\ benefits\ program\ worth\ \$580|spikeball\ allowance\ benefit\ plan\ worth\ \$580|festive\ spikeball\ allowance\ benefit|festive\ spikeball\ allowance\ benefits|festive\ spikeball\ allowance\ benefit\ program|spikeball\ allowance\ benefit\ opt\-in|spikeball\ allowance\ benefits\ opt\-in|spikeball\ allowance\ benefit\ opt\ in|spikeball\ allowance\ benefit\ subject\ to\ policy|spikeball\ allowance\ benefits\ subject\ to\ policy|spikeball\ allowance\ benefit\ \$999|spikeball\ allowance\ benefits\ \$999|spikeball\ allowance\ benefit\ worth\ \$999|the\ spikeball\ allowance\ benefit\ provided|the\ spikeball\ allowance\ benefits\ provided|claim\ spikeball\ allowance\ benefit\ program|spikeball\ allowance\ benefit\ program\ \$580|spikeball\ allowance\ benefit\ worth\ \$5001\.|spikeball\ allowance\ benefit\ for\ gig\-workers|spikeball\ allowance\ benefit\ for\ shift\-workers|spikeball\ allowance\ benefit\ program\ onsite|spikeball\ allowance\ benefits\ program\ onsite|spikeball\ allowance\ benefit\ plan\ onsite|spikeball\ allowance\ benefit\ package\ onsite|spikeball\ allowance\ benefit\ program\ on\-site|spikeball\ allowance\ benefits\ program\ on\-site|spikeball\ allowance\ benefit\ worth\ \$5003|spikeball\ allowance\ benefits\ worth\ \$5003|spikeball\ allowance\ benefit\ worth\ \$5004|spikeball\ allowance\ benefit\ worth\ having|spikeball\ allowance\ benefits\ worth\ having|spikeball\ allowance\ benefit—included|spikeball\ allowance\ benefits—included|spikeball\ allowance\ benefit\ \-\ program|spikeball\ allowance\ benefits\ \-\ program|spikeball\ allowance\ benefit\ —\ program|spikeball\ allowance\ benefits\ —\ program|spikeball\ allowance\ benefit\ \-\ plan|spikeball\ allowance\ benefit\ —\ plan|spikeball\ allowance\ benefit\ \-\ package|spikeball\ allowance\ benefit\ —\ included|spikeball\ ﻿allowance\ benefit|spikeball\ ﻿\ allowance\ benefit|spikeball\ allowance\ ﻿benefit|spikeball\ allowance\ ﻿\ benefits|spikeball\ allowance\ benefit﻿program|spikeball\ allowance\ benefits﻿program|spikeball\ allowance\ benefit​program|spikeball\ allowance\ benefit\ ​program|spikeball\ allowance\ benefit\ worth\ \$5003\.|spikeball\ allowance\ benefit\ program\ worth\ \$581|redeem\ spikeball\ allowance\ benefit\ package|claim\ spikeball\ allowance\ benefit\ plan|spikeball\ allowance\ benefit\ program\ hybrid|spikeball\ allowance\ benefit\ plan\ hybrid|spikeball\ allowance\ benefit\ worth\ \$5005|spikeball\ allowance\ benefits\ worth\ \$5005|spikeball\ allowance\ benefit\ worth\ \$5006|spikeball\ allowance\ benefit\ worth\ claiming|spikeball\ allowance\ benefits\ worth\ claiming|spikeball\ allowance\ benefit–included|spikeball\ allowance\ benefits–included|spikeball\ allowance\ benefit\ \-\ scheme|spikeball\ allowance\ benefit\ —\ scheme|spikeball\ allowance\ benefit\ \-\ policy|spikeball\ allowance\ benefit﻿plan|spikeball\ allowance\ benefits﻿plan|spikeball\ allowance\ benefit​plan|spikeball\ allowance\ benefit\ ​plan|spikeball\ allowance\ ﻿benefits|spikeball\ allowance\ benefit\ ﻿program|spikeball\ allowance\ benefits\ ﻿\ program|redeem\ spikeball\ allowance\ benefit\ scheme|claim\ spikeball\ allowance\ benefit\ package|spikeball\ allowance\ benefit\ program\ worth\ \$582|spikeball\ allowance\ benefit\ plan\ worth\ \$582|spikeball\ allowance\ benefit\ package\ hybrid|spikeball\ allowance\ benefits\ program\ hybrid|spikeball\ allowance\ benefit\ worth\ \$5005\.|spikeball\ allowance\ benefit\ worth\ \$5007|spikeball\ allowance\ benefits\ worth\ \$5007|spikeball\ allowance\ benefit\ worth\ \$5008|spikeball\ allowance\ benefit\ worth\ redeeming|spikeball\ allowance\ benefits\ worth\ redeeming|spikeball\ allowance\ benefit–scheme|spikeball\ allowance\ benefits–scheme|spikeball\ allowance\ benefit\ \-\ offer|spikeball\ allowance\ benefit\ —\ offer|spikeball\ allowance\ benefit\ \-\ perk|spikeball\ allowance\ benefit\ —\ perk|spikeball\ allowance\ benefit﻿package|spikeball\ allowance\ benefits﻿package|spikeball\ allowance\ benefit​package|spikeball\ allowance\ benefit\ ​package|spikeball\ allowance\ benefit\ ﻿package|spikeball\ allowance\ benefits\ ﻿\ package|redeem\ spikeball\ allowance\ benefits\ scheme|claim\ spikeball\ allowance\ benefits\ package|spikeball\ allowance\ benefit\ package\ worth\ \$583|spikeball\ allowance\ benefit\ scheme\ worth\ \$583|spikeball\ allowance\ benefit\ for\ temporary\ workers|spikeball\ allowance\ benefits\ for\ temporary\ workers|spikeball\ allowance\ benefit\ scheme\ hybrid|spikeball\ allowance\ benefits\ package\ hybrid|spikeball\ allowance\ benefit\ worth\ \$5007\.|spikeball\ allowance\ benefit\ worth\ \$5009|spikeball\ allowance\ benefits\ worth\ \$5009|spikeball\ allowance\ benefit\ worth\ \$5010|spikeball\ allowance\ benefit\ worth\ taking|spikeball\ allowance\ benefits\ worth\ taking|spikeball\ allowance\ benefit–offer|spikeball\ allowance\ benefits–offer|spikeball\ allowance\ benefit\ \-\ bonus|spikeball\ allowance\ benefit\ —\ bonus|spikeball\ allowance\ benefit\ \-\ reward|spikeball\ allowance\ benefit\ —\ reward|spikeball\ allowance\ benefit﻿scheme|spikeball\ allowance\ benefits﻿scheme|spikeball\ allowance\ benefit​scheme|spikeball\ allowance\ benefit\ ​scheme|spikeball\ allowance\ benefit\ ﻿scheme|spikeball\ allowance\ benefits\ ﻿\ scheme|redeem\ spikeball\ allowance\ benefits\ plan|claim\ spikeball\ allowance\ benefits\ scheme|spikeball\ allowance\ benefit\ plan\ worth\ \$584|spikeball\ allowance\ benefit\ program\ worth\ \$584|spikeball\ allowance\ benefit\ for\ casual\ workers|spikeball\ allowance\ benefits\ for\ casual\ workers|spikeball\ allowance\ benefit\ policy\ hybrid|spikeball\ allowance\ benefits\ scheme\ hybrid|spikeball\ allowance\ benefit\ worth\ \$5009\.|spikeball\ allowance\ benefit\ worth\ \$5011|spikeball\ allowance\ benefits\ worth\ \$5011|spikeball\ allowance\ benefit\ worth\ \$5012|spikeball\ allowance\ benefit\ worth\ using|spikeball\ allowance\ benefits\ worth\ using|spikeball\ allowance\ benefit–perk|spikeball\ allowance\ benefits–perk|spikeball\ allowance\ benefit\ \-\ gift|spikeball\ allowance\ benefit\ —\ gift|spikeball\ allowance\ benefit\ \-\ grant|spikeball\ allowance\ benefit\ —\ grant|spikeball\ allowance\ benefit﻿policy|spikeball\ allowance\ benefits﻿policy|spikeball\ allowance\ benefit​policy|spikeball\ allowance\ benefit\ ​policy|spikeball\ allowance\ benefit\ ﻿policy|spikeball\ allowance\ benefits\ ﻿\ policy|redeem\ spikeball\ allowance\ benefits\ package|claim\ spikeball\ allowance\ benefits\ plan|spikeball\ allowance\ benefit\ scheme\ worth\ \$585|spikeball\ allowance\ benefit\ package\ worth\ \$585|spikeball\ allowance\ benefit\ for\ agency\ workers|spikeball\ allowance\ benefits\ for\ agency\ workers|spikeball\ allowance\ benefit\ offer\ hybrid|spikeball\ allowance\ benefits\ policy\ hybrid|spikeball\ allowance\ benefit\ worth\ \$5011\.|spikeball\ allowance\ benefit\ worth\ \$5013|spikeball\ allowance\ benefits\ worth\ \$5013|spikeball\ allowance\ benefit\ worth\ \$5014|spikeball\ allowance\ benefit\ worth\ keeping|spikeball\ allowance\ benefits\ worth\ keeping|spikeball\ allowance\ benefit–reward|spikeball\ allowance\ benefits–reward|spikeball\ allowance\ benefit\ \-\ award|spikeball\ allowance\ benefit\ —\ award|spikeball\ allowance\ benefit\ \-\ prize|spikeball\ allowance\ benefit\ —\ prize|spikeball\ allowance\ benefit﻿offer|spikeball\ allowance\ benefits﻿offer|spikeball\ allowance\ benefit​offer|spikeball\ allowance\ benefit\ ​offer|spikeball\ allowance\ benefit\ ﻿offer|spikeball\ allowance\ benefits\ ﻿\ offer|redeem\ spikeball\ allowance\ benefit\ policy|claim\ spikeball\ allowance\ benefit\ offer|spikeball\ allowance\ benefit\ policy\ worth\ \$586|spikeball\ allowance\ benefit\ offer\ worth\ \$586|spikeball\ allowance\ benefit\ for\ freelance\ workers|spikeball\ allowance\ benefits\ for\ freelance\ workers|spikeball\ allowance\ benefit\ bonus\ hybrid|spikeball\ allowance\ benefits\ reward\ hybrid|spikeball\ allowance\ benefit\ worth\ \$5013\.|spikeball\ allowance\ benefit\ worth\ \$5015|spikeball\ allowance\ benefits\ worth\ \$5015|spikeball\ allowance\ benefit\ worth\ \$5016|spikeball\ allowance\ benefit\ worth\ retaining|spikeball\ allowance\ benefits\ worth\ retaining|spikeball\ allowance\ benefit–award|spikeball\ allowance\ benefits–award|spikeball\ allowance\ benefit\ \-\ stipend|spikeball\ allowance\ benefit\ —\ stipend|spikeball\ allowance\ benefit\ \-\ allowance|spikeball\ allowance\ benefit\ —\ allowance|spikeball\ allowance\ benefit﻿bonus|spikeball\ allowance\ benefits﻿bonus|spikeball\ allowance\ benefit​bonus|spikeball\ allowance\ benefit\ ​bonus|spikeball\ allowance\ benefit\ ﻿bonus|spikeball\ allowance\ benefits\ ﻿\ bonus|redeem\ spikeball\ allowance\ benefit\ bonus|claim\ spikeball\ allowance\ benefit\ voucher|spikeball\ allowance\ benefit\ bonus\ worth\ \$587|spikeball\ allowance\ benefit\ voucher\ worth\ \$587|spikeball\ allowance\ benefit\ for\ salaried\ workers|spikeball\ allowance\ benefits\ for\ salaried\ workers|spikeball\ allowance\ benefit\ voucher\ hybrid|spikeball\ allowance\ benefits\ bonus\ hybrid|spikeball\ allowance\ benefit\ worth\ \$5015\.|spikeball\ allowance\ benefit\ worth\ \$5017|spikeball\ allowance\ benefits\ worth\ \$5017|spikeball\ allowance\ benefit\ worth\ \$5018|spikeball\ allowance\ benefit\ worth\ collecting|spikeball\ allowance\ benefits\ worth\ collecting|spikeball\ allowance\ benefit–prize|spikeball\ allowance\ benefits–prize|spikeball\ allowance\ benefit\ \-\ voucher|spikeball\ allowance\ benefit\ —\ voucher|spikeball\ allowance\ benefit\ \-\ ticket|spikeball\ allowance\ benefit\ —\ ticket|spikeball\ allowance\ benefit﻿voucher|spikeball\ allowance\ benefits﻿voucher|spikeball\ allowance\ benefit​voucher|spikeball\ allowance\ benefit\ ​voucher|spikeball\ allowance\ benefit\ ﻿voucher|spikeball\ allowance\ benefits\ ﻿\ voucher|redeem\ spikeball\ allowance\ benefit\ voucher|claim\ spikeball\ allowance\ benefit\ ticket|spikeball\ allowance\ benefit\ voucher\ worth\ \$588|spikeball\ allowance\ benefit\ ticket\ worth\ \$588|spikeball\ allowance\ benefit\ ticket\ hybrid|spikeball\ allowance\ benefits\ voucher\ hybrid|spikeball\ allowance\ benefit\ worth\ \$5017\.|spikeball\ allowance\ benefit\ worth\ \$5019|spikeball\ allowance\ benefits\ worth\ \$5019|spikeball\ allowance\ benefit\ worth\ \$5020|spikeball\ allowance\ benefit\ worth\ gathering|spikeball\ allowance\ benefits\ worth\ gathering|spikeball\ allowance\ benefit–ticket|spikeball\ allowance\ benefits–ticket|spikeball\ allowance\ benefit\ \-\ pass|spikeball\ allowance\ benefit\ —\ pass|spikeball\ allowance\ benefit\ \-\ credit|spikeball\ allowance\ benefit\ —\ credit|spikeball\ allowance\ benefit﻿ticket|spikeball\ allowance\ benefits﻿ticket|spikeball\ allowance\ benefit​ticket|spikeball\ allowance\ benefit\ ​ticket|spikeball\ allowance\ benefit\ ﻿ticket|spikeball\ allowance\ benefits\ ﻿\ ticket|redeem\ spikeball\ allowance\ benefit\ ticket|claim\ spikeball\ allowance\ benefit\ pass|spikeball\ allowance\ benefit\ pass\ worth\ \$589|spikeball\ allowance\ benefit\ credit\ worth\ \$589|spikeball\ allowance\ benefit\ pass\ hybrid|spikeball\ allowance\ benefits\ ticket\ hybrid|spikeball\ allowance\ benefit\ worth\ \$5019\.|spikeball\ allowance\ benefit\ worth\ \$5021|spikeball\ allowance\ benefits\ worth\ \$5021|spikeball\ allowance\ benefit\ worth\ \$5022|spikeball\ allowance\ benefit\ worth\ harvesting|spikeball\ allowance\ benefits\ worth\ harvesting|spikeball\ allowance\ benefit–pass|spikeball\ allowance\ benefits–pass|spikeball\ allowance\ benefit\ \-\ rental|spikeball\ allowance\ benefit\ —\ rental|spikeball\ allowance\ benefit﻿pass|spikeball\ allowance\ benefits﻿pass|spikeball\ allowance\ benefit​pass|spikeball\ allowance\ benefit\ ​pass|spikeball\ allowance\ benefit\ ﻿pass|spikeball\ allowance\ benefits\ ﻿\ pass|redeem\ spikeball\ allowance\ benefit\ pass|claim\ spikeball\ allowance\ benefit\ allowance|spikeball\ allowance\ benefit\ allowance\ worth\ \$590|spikeball\ allowance\ benefit\ rental\ worth\ \$590|spikeball\ allowance\ benefit\ for\ permanent\ workers|spikeball\ allowance\ benefits\ for\ permanent\ workers|spikeball\ allowance\ benefit\ allowance\ hybrid|spikeball\ allowance\ benefits\ pass\ hybrid|spikeball\ allowance\ benefit\ worth\ \$5021\.|spikeball\ allowance\ benefit\ worth\ \$5023|spikeball\ allowance\ benefits\ worth\ \$5023|spikeball\ allowance\ benefit\ worth\ \$5024|spikeball\ allowance\ benefit\ worth\ storing|spikeball\ allowance\ benefits\ worth\ storing|spikeball\ allowance\ benefit–rental|spikeball\ allowance\ benefits–rental|spikeball\ allowance\ benefit\ \-\ lease|spikeball\ allowance\ benefit\ —\ lease|spikeball\ allowance\ benefit\ \-\ hire|spikeball\ allowance\ benefit\ —\ hire|spikeball\ allowance\ benefit﻿rental|spikeball\ allowance\ benefits﻿rental|spikeball\ allowance\ benefit​rental|spikeball\ allowance\ benefit\ ​rental|spikeball\ allowance\ benefit\ ﻿rental|spikeball\ allowance\ benefits\ ﻿\ rental|redeem\ spikeball\ allowance\ benefit\ rental|claim\ spikeball\ allowance\ benefit\ lease|spikeball\ allowance\ benefit\ lease\ worth\ \$591|spikeball\ allowance\ benefit\ hire\ worth\ \$591|spikeball\ allowance\ benefit\ for\ union\ workers|spikeball\ allowance\ benefits\ for\ union\ workers|spikeball\ allowance\ benefit\ lease\ hybrid|spikeball\ allowance\ benefits\ rental\ hybrid|spikeball\ allowance\ benefit\ worth\ \$5023\.|spikeball\ allowance\ benefit\ worth\ \$5025|spikeball\ allowance\ benefits\ worth\ \$5025|spikeball\ allowance\ benefit\ worth\ \$5026|spikeball\ allowance\ benefit\ worth\ banking|spikeball\ allowance\ benefits\ worth\ banking|spikeball\ allowance\ benefit–lease|spikeball\ allowance\ benefits–lease|spikeball\ allowance\ benefit\ \-\ deposit|spikeball\ allowance\ benefit\ —\ deposit|spikeball\ allowance\ benefit\ \-\ subsidy|spikeball\ allowance\ benefit\ —\ subsidy|spikeball\ allowance\ benefit﻿lease|spikeball\ allowance\ benefits﻿lease|spikeball\ allowance\ benefit​lease|spikeball\ allowance\ benefit\ ​lease|spikeball\ allowance\ benefit\ ﻿lease|spikeball\ allowance\ benefits\ ﻿\ lease|redeem\ spikeball\ allowance\ benefit\ lease|claim\ spikeball\ allowance\ benefit\ deposit|spikeball\ allowance\ benefit\ deposit\ worth\ \$592|spikeball\ allowance\ benefit\ subsidy\ worth\ \$592|spikeball\ allowance\ benefit\ for\ night\ workers|spikeball\ allowance\ benefits\ for\ night\ workers|spikeball\ allowance\ benefit\ deposit\ hybrid|spikeball\ allowance\ benefits\ lease\ hybrid|spikeball\ allowance\ benefit\ worth\ \$5025\.|spikeball\ allowance\ benefit\ worth\ \$5027|spikeball\ allowance\ benefits\ worth\ \$5027|spikeball\ allowance\ benefit\ worth\ \$5028|spikeball\ allowance\ benefit\ worth\ saving|spikeball\ allowance\ benefits\ worth\ saving|spikeball\ allowance\ benefit–deposit|spikeball\ allowance\ benefits–deposit|spikeball\ allowance\ benefit﻿deposit|spikeball\ allowance\ benefits﻿deposit|spikeball\ allowance\ benefit​deposit|spikeball\ allowance\ benefit\ ​deposit|spikeball\ allowance\ benefit\ ﻿deposit|spikeball\ allowance\ benefits\ ﻿\ deposit|redeem\ spikeball\ allowance\ benefit\ deposit|spikeball\ allowance\ benefit\ lease\ worth\ \$593|spikeball\ allowance\ benefit\ credit\ worth\ \$593|spikeball\ allowance\ benefit\ for\ day\ workers|spikeball\ allowance\ benefits\ for\ day\ workers|spikeball\ allowance\ benefits\ deposit\ hybrid|spikeball\ allowance\ benefit\ worth\ \$5027\.)[.!)]?$/.test(x));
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
