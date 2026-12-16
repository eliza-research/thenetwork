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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:jujitsu\ ticket\ benefit|jujitsu\ ticket\ benefit\ program|jujitsu\ ticket\ provided\ benefit|jujitsu\ ticket\ allowance\ benefit|jujitsu\ ticket\ stipend\ benefit|jujitsu\ ticket\ coverage\ benefit|jujitsu\ ticket\ perk\ benefit\ program|jujitsu\ ticket\ access\ benefit\ program|jujitsu\ ticket\ benefit\ provided|employee\ jujitsu\ ticket\ benefit|jujitsu\ ticket\ benefit\ program\ provided|jujitsu\ ticket\ benefits|jujitsu\ ticket\ benefit\ included|jujitsu\ ticket\ benefit\ package|includes\ jujitsu\ ticket\ benefit|free\ jujitsu\ ticket\ benefit|jujitsu\ ticket\ benefit\-program|jujitsu\-ticket\ benefit\-program|jujitsu\ ticket\ benefit\ plan|jujitsu\ ticket\ benefit\ offered|jujitsu\ ticket\ benefits\ program|jujitsu\ ticket\-benefit|jujitsu\-ticket\ benefit|jujitsu\-ticket\-benefit|jujitsu\ ticket\-benefit\ program|jujitsu\ ticket\ benefits\ package|employee\ jujitsu\ ticket\ benefits|jujitsu\ ticket\ benefits\ included|jujitsu\-ticket\ benefits|jujitsu\ ticket\ benefits\ plan|jujitsu\ ticket\ benefits\ offered|includes\ jujitsu\ ticket\ benefits|free\ jujitsu\ ticket\ benefits|a\ jujitsu\ ticket\ benefit|the\ jujitsu\ ticket\ benefit|\(jujitsu\ ticket\ benefit\)|jujitsu\ ticket\ benefit\?|jujitsu\ ticket\ benefit:|jujitsu\ ticket\ benefits\ program\ provided|jujitsu–ticket\ benefit|a\ jujitsu\ ticket\ benefits|the\ jujitsu\ ticket\ benefits|free\ jujitsu\ ticket\ benefits\ program|includes\ jujitsu\ ticket\ benefit\ program|free\ jujitsu\ ticket\ benefit\ program|jujitsu\ ticket\ benefit\ available|jujitsu\ ticket\ benefits\ available|employee\ jujitsu\ ticket\ benefits\ program|our\ jujitsu\ ticket\ benefit|with\ jujitsu\ ticket\ benefit|jujitsu\ ticket–benefit|jujitsu\ ticket\ benefit\ for\ employees|jujitsu\ ticket\ benefits\ for\ employees|jujitsu\ ticket\ benefit\ for\ all\ employees|jujitsu\ ticket\ benefit\ for\ staff|jujitsu\ ticket\ benefits\ for\ staff|jujitsu\ ticket\ benefit\ for\ all\ staff|jujitsu\ ticket\ benefits\ for\ all\ staff|jujitsu—ticket\ benefit|jujitsu\ ticket—benefit|jujitsu—ticket\ benefits|jujitsu\ ticket—benefits|jujitsu–ticket\ benefits|jujitsu\ ticket–benefits|jujitsu\ ticket\-benefits|jujitsu\-ticket\-benefits|jujitsu\ ticket\-benefits\ program|jujitsu\-ticket\ benefits\ program|jujitsu\ ticket\ benefits\ for\ all\ employees|jujitsu\-ticket\ benefit\ program|jujitsu\-ticket\ benefit\ plan|jujitsu\-ticket\ benefits\ plan|jujitsu\ ticket\ benefit\ programs|jujitsu\ ticket\ benefits\ programs|jujitsu\ ticket\ benefits\-program|jujitsu–ticket\ benefit\ program|jujitsu—ticket\ benefit\ program|a\ jujitsu\ ticket\ benefit\ program|the\ jujitsu\ ticket\ benefit\ program|a\ jujitsu\ ticket\ benefits\ program|jujitsu–ticket–benefit|jujitsu–ticket–benefits|jujitsu—ticket—benefit|jujitsu\ ticket\ benefit\ for\ team|jujitsu\ ticket\ benefits\ for\ team|jujitsu\ ticket\ benefit\ for\ the\ team|jujitsu\ ticket\ benefits\ for\ the\ team|including\ jujitsu\ ticket\ benefit|including\ jujitsu\ ticket\ benefits|includes\ a\ jujitsu\ ticket\ benefit|includes\ the\ jujitsu\ ticket\ benefit|including\ a\ jujitsu\ ticket\ benefit|including\ the\ jujitsu\ ticket\ benefit|your\ jujitsu\ ticket\ benefit|jujitsu\ ticket\ benefit\ packages|jujitsu\ ticket\ benefit\ plans|jujitsu\ ticket\ benefits\ packages|jujitsu\ ticket\ benefits\ plans|jujitsu\ ticket\ benefit\ for\ everyone|jujitsu\ ticket\ benefits\ for\ everyone|jujitsu\ ticket\ benefit\ for\ members|jujitsu\ ticket\ benefit\ for\ workers|jujitsu—ticket—benefits|jujitsu\ ticket\ benefit\ for\ team\ members|jujitsu\ ticket\ benefits\ for\ team\ members|jujitsu\ ticket\ benefit\ for\ colleagues|jujitsu\ ticket\ benefits\ for\ colleagues|jujitsu\ ticket\ benefit\ for\ teammates|jujitsu\ ticket\ benefits\ for\ teammates|jujitsu\ ticket\ benefits\ for\ workers|jujitsu\ ticket\ benefit\ for\ all\ workers|jujitsu\ ticket\ benefit\ for\ personnel|jujitsu\ ticket\ benefits\ for\ personnel|jujitsu\ ticket\ benefits\ for\ all\ workers|jujitsu\ ticket\ benefit\ for\ all\ teammates|jujitsu\ ticket\ benefit\ for\ all\ personnel|jujitsu\ ticket\ benefits\ for\ all\ members|jujitsu\ ticket\ benefit\ for\ all\ members|jujitsu\ ticket\ benefit\ program\ for\ employees|jujitsu\ ticket\ benefits\ program\ for\ employees|jujitsu\ ticket\ benefit\ plan\ for\ staff|jujitsu\ ticket\ benefits\ plan\ for\ staff|jujitsu\ ticket\ benefit\ program\ for\ staff|jujitsu\ ticket\ benefit\ plan\ for\ employees|jujitsu\ ticket\ benefits\ program\ for\ staff|jujitsu\ ticket\ benefits\ plan\ for\ employees|jujitsu\ ticket\ benefit\ for\ our\ staff|jujitsu\ ticket\ benefits\ for\ our\ staff|jujitsu\ ticket\ benefit\ for\ our\ team|jujitsu\ ticket\ benefits\ for\ our\ team|jujitsu\ ticket\ benefit\ for\ our\ employees|employee\ jujitsu\ ticket\ benefit\ program|employee\ jujitsu\ ticket\ benefit\ plan|employees\ jujitsu\ ticket\ benefit\ program|staff\ jujitsu\ ticket\ benefit\ program|monthly\ jujitsu\ ticket\ benefit|monthly\ jujitsu\ ticket\ benefits|monthly\ jujitsu\ ticket\ benefit\ program|monthly\ jujitsu\ ticket\ benefits\ program|monthly\ jujitsu\ ticket\ benefit\ plan|monthly\ jujitsu\ ticket\ benefits\ plan|free\ jujitsu\ ticket\ benefit\ plan|free\ jujitsu\ ticket\ benefits\ plan|jujitsu\ ticket\ benefit\ plan\ provided|jujitsu\ ticket\ benefits\ plan\ provided|jujitsu\ ticket\ benefit\ package\ provided|our\ jujitsu\ ticket\ benefits|jujitsu\-ticket\ benefit\ for\ staff|jujitsu\-ticket\ benefits\ for\ staff|jujitsu\-ticket\ benefit\ for\ employees|jujitsu\-ticket\ benefit\ for\ team|jujitsu\-ticket\ benefit\ for\ all\ employees|jujitsu\-ticket\ benefit\ for\ all\ staff|jujitsu\ ticket\ benefit\ for\ contractors|jujitsu\ ticket\ benefits\ for\ contractors|jujitsu\ ticket\ benefit\ scheme|jujitsu\ ticket\ benefits\ scheme|a\ jujitsu\-ticket\-benefit|a\ jujitsu\-ticket\ benefit|a\ jujitsu\ ticket\-benefit|the\ jujitsu\-ticket\-benefit|the\ jujitsu\-ticket\ benefits|the\ jujitsu\ ticket\-benefits|the\ jujitsu\-ticket\-benefits|jujitsu\-ticket\ benefits\ programs|jujitsu\-ticket\-benefits\ programs|jujitsu\ ticket\-benefits\ programs|annual\ jujitsu\ ticket\ benefit|annual\ jujitsu\ ticket\ benefits|annual\ jujitsu\ ticket\ benefit\ program|annual\ jujitsu\ ticket\ benefit\ plan|jujitsu\ ticket\ benefit\ for\ interns|jujitsu\ ticket\ benefits\ for\ interns|jujitsu\ ticket\ benefit\ program\ for\ interns|generous\ jujitsu\ ticket\ benefit|generous\ jujitsu\ ticket\ benefits|jujitsu\ ticket\ benefit\ for\ you|jujitsu\ ticket\ benefits\ for\ you|with\ a\ jujitsu\ ticket\ benefit|with\ a\ jujitsu\ ticket\ benefits|jujitsu\ ticket\ benefit\ program\ for\ team|jujitsu\ ticket\ benefits\ program\ for\ team|jujitsu\ ticket\ benefit\ plan\ for\ team|jujitsu\ ticket\ benefits\ plan\ for\ team|jujitsu\ ticket\ benefit\ program\ for\ the\ team|jujitsu\ ticket\ benefit\ plan\ for\ the\ team|jujitsu\ ticket\ benefit\ program\ for\ our\ team|jujitsu\ ticket\ benefit\ plan\ for\ our\ team|jujitsu\ ticket\ benefit\ package\ for\ team|jujitsu\ ticket\ benefits\ package\ for\ team|jujitsu\ ticket\ benefit\ programs\ for\ team|jujitsu\ ticket\ benefit\ plans\ for\ team|jujitsu\ ticket\ benefit\ for\ new\ hires|jujitsu\ ticket\ benefits\ for\ new\ hires|jujitsu\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ jujitsu\ ticket\ benefit|quarterly\ jujitsu\ ticket\ benefits|quarterly\ jujitsu\ ticket\ benefit\ program|quarterly\ jujitsu\ ticket\ benefit\ plan|jujitsu\ tickets\ benefit|jujitsu\ tickets\ benefits|jujitsu\ ticket\ benefit\ monthly|jujitsu\ ticket\ benefits\ monthly|wellness\ jujitsu\ ticket\ benefit|jujitsu\ ticket\ benefit\.\.\.|jujitsu\ ticket\ benefit\ program\ for\ all\ employees|jujitsu\ ticket\ benefit\ plan\ for\ all\ staff|jujitsu\ ticket\ benefit\ package\ for\ employees|jujitsu\ ticket\ benefit\ program\ for\ contractors|jujitsu\ ticket\ benefit\ scheme\ for\ employees|jujitsu\ ticket\ benefit\ for\ all\ team\ members|jujitsu\ ticket\ benefit\ available\ for\ employees|jujitsu\ ticket\ benefit\ included\ for\ staff|jujitsu\ ticket\ benefit\ stipend|jujitsu\ ticket\ benefit\ of\ \$100|jujitsu\ ticket\ benefits\ program\ for\ all\ employees|jujitsu\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ jujitsu\ ticket\ benefit|free\ monthly\ jujitsu\ ticket\ benefits|monthly\ free\ jujitsu\ ticket\ benefit|free\ weekly\ jujitsu\ ticket\ benefit|free\ annual\ jujitsu\ ticket\ benefit|free\ quarterly\ jujitsu\ ticket\ benefit|weekly\ jujitsu\ ticket\ benefit|weekly\ jujitsu\ ticket\ benefits|daily\ jujitsu\ ticket\ benefit|daily\ jujitsu\ ticket\ benefits|generous\ jujitsu\ ticket\ benefit\ program|generous\ jujitsu\ ticket\ benefits\ program|generous\ jujitsu\ ticket\ benefit\ plan|generous\ jujitsu\ ticket\ benefit\ package|monthly\ jujitsu\ ticket\ benefit\ package|monthly\ jujitsu\ ticket\ benefits\ package|annual\ jujitsu\ ticket\ benefit\ package|quarterly\ jujitsu\ ticket\ benefit\ package|weekly\ jujitsu\ ticket\ benefit\ package|monthly\ jujitsu\ ticket\ stipend\ benefit|jujitsu\ ticket\ benefit\ entitlement|jujitsu\ ticket\ benefits\ entitlement|jujitsu\ ticket\ benefit\ offer|jujitsu\ ticket\ benefits\ offer|jujitsu\ ticket\ benefit\ perk|jujitsu\ ticket\ benefits\ perk|jujitsu\ ticket\ benefit\ available\ for\ staff|jujitsu\ ticket\ benefit\ \(included\)|jujitsu\ ticket\ benefits\ \(included\)|free\ jujitsu\ ticket\ benefit\ for\ staff|free\ jujitsu\ ticket\ benefits\ for\ staff|free\ jujitsu\ ticket\ benefit\ for\ employees|free\ jujitsu\ ticket\ benefits\ for\ employees|free\ jujitsu\ ticket\ benefit\ for\ team|free\ jujitsu\ ticket\ benefit\ for\ all\ staff|free\ jujitsu\ ticket\ benefit\ for\ our\ staff|free\ jujitsu\ ticket\ benefit\ for\ our\ team|our\ jujitsu\ ticket\ benefit\ program|our\ jujitsu\ ticket\ benefits\ program|our\ jujitsu\ ticket\ benefit\ plan|our\ jujitsu\ ticket\ benefits\ plan|our\ jujitsu\ ticket\ benefit\ package|our\ jujitsu\ ticket\ benefits\ package|your\ jujitsu\ ticket\ benefit\ program|your\ jujitsu\ ticket\ benefit\ plan|jujitsu\ ticket\ benefit\ for\ remote\ staff|jujitsu\ ticket\ benefits\ for\ remote\ staff|jujitsu\ ticket\ benefit\ for\ remote\ employees|jujitsu\ ticket\ benefits\ for\ remote\ employees|jujitsu\ ticket\ benefit\ for\ remote\ team|jujitsu\ ticket\ benefit\ for\ remote\ workers|jujitsu\ ticket\ benefit\ for\ remote\ team\ members|remote\ jujitsu\ ticket\ benefit|remote\ jujitsu\ ticket\ benefits|remote\ jujitsu\ ticket\ benefit\ program|jujitsu\ ticket\ benefit\ for\ hybrid\ staff|jujitsu\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ jujitsu\ ticket\ benefit|jujitsu\ ticket\ benefit\ for\ on\-site\ staff|staff\ jujitsu\ ticket\ benefit|staff\ jujitsu\ ticket\ benefits|jujitsu\ ticket\ benefit\ schemes|jujitsu\ ticket\ benefits\ schemes|jujitsu\ ticket\ benefit\ of\ \$50|jujitsu\ ticket\ benefits\ of\ \$50|jujitsu\ ticket\ benefit\ of\ \$25|jujitsu\ ticket\ benefit\ of\ \$200|monthly\ free\ jujitsu\ ticket\ benefits|free\ monthly\ jujitsu\ ticket\ benefit\ program|with\ jujitsu\ ticket\ benefits|with\ the\ jujitsu\ ticket\ benefit|with\ the\ jujitsu\ ticket\ benefits|our\ jujitsu\ ticket\ benefit\ for\ staff|our\ jujitsu\ ticket\ benefits\ for\ staff|our\ jujitsu\ ticket\ benefit\ for\ employees|our\ jujitsu\ ticket\ benefit\ for\ team|your\ jujitsu\ ticket\ benefit\ for\ staff|jujitsu\ ticket\ benefits\ provided|jujitsu\ ticket\ benefit\ provided\ for\ staff|weekly\ jujitsu\ ticket\ benefit\ program|weekly\ jujitsu\ ticket\ benefits\ program|weekly\ jujitsu\ ticket\ benefit\ plan|daily\ jujitsu\ ticket\ benefit\ program|jujitsu\ ticket\ benefit\ for\ part\-timers|jujitsu\ ticket\ benefits\ for\ part\-timers|jujitsu\ ticket\ benefit\ for\ part\-time\ staff|jujitsu\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ jujitsu\ ticket\ benefit|complimentary\ jujitsu\ ticket\ benefits|jujitsu\ ticket\ benefit\ for\ vendors|jujitsu\ ticket\ benefits\ for\ vendors|jujitsu\ ticket\ benefit\ onsite|jujitsu\ ticket\ benefits\ onsite|jujitsu\ ticket\ benefit\ on\-site|jujitsu\ ticket\ benefit\ for\ seasonal\ staff|jujitsu\ ticket\ benefits\ for\ seasonal\ staff|jujitsu\ ticket\ benefit\ for\ temporary\ staff|jujitsu\ ticket\ benefits\ for\ temporary\ staff|jujitsu\ ticket\ benefit\ for\ contract\ staff|jujitsu\ ticket\ benefits\ for\ contract\ staff|jujitsu\ ticket\ benefits\ for\ on\-site\ staff|jujitsu\ ticket\ benefits\ for\ on\-site\ employees|jujitsu\ ticket\ benefits\ for\ hybrid\ staff|jujitsu\ ticket\ benefits\ for\ hybrid\ employees|jujitsu\ ticket\ benefit\ for\ hybrid\ team|jujitsu\ ticket\ benefits\ for\ hybrid\ team|jujitsu\ ticket\ benefits\ for\ remote\ workers|jujitsu\ ticket\ benefit\ for\ on\-site\ team|jujitsu\ ticket\ benefits\ for\ on\-site\ team|jujitsu\ ticket\ benefit\ for\ on\-site\ workers|jujitsu\ ticket\ benefits\ for\ on\-site\ workers|jujitsu\ ticket\ benefit\ included\ for\ everyone|jujitsu\ ticket\ benefits\ included\ for\ everyone|jujitsu\ ticket\ benefit\ \(free\)|jujitsu\ ticket\ benefits\ \(free\)|jujitsu\ ticket\ benefit\ for\ seasonal\ employees|jujitsu\ ticket\ benefit\ for\ temporary\ employees|seasonal\ jujitsu\ ticket\ benefit|temporary\ jujitsu\ ticket\ benefit|jujitsu\ ticket\ benefit\ for\ seasonal\ workers|jujitsu\ ticket\ benefits\ for\ seasonal\ workers|jujitsu\ ticket\ benefit\ for\ contract\ workers|jujitsu\ ticket\ benefits\ for\ contract\ workers|jujitsu\ ticket\ benefit\ for\ hybrid\ workers|jujitsu\ ticket\ benefits\ for\ hybrid\ workers|jujitsu\ ticket\ benefit\ options|jujitsu\ ticket\ benefits\ options|jujitsu\ ticket\ benefit\ option|jujitsu\ ticket\ benefit\ for\ volunteers|jujitsu\ ticket\ benefits\ for\ volunteers|jujitsu\ ticket\ benefits\?|jujitsu\ ticket\ benefits:|jujitsu\ ticket\ benefits\.|jujitsu\ ticket\ benefits!|jujitsu\ ticket\ benefits\)|jujitsu\ ticket\ benefit\ included\ for\ all|employees\ jujitsu\ ticket\ benefit|employees\ jujitsu\ ticket\ benefits|a\ jujitsu\ ticket\ benefit\ for\ employees|a\ jujitsu\ ticket\ benefit\ for\ staff|the\ jujitsu\ ticket\ benefit\ for\ employees|the\ jujitsu\ ticket\ benefit\ for\ staff|jujitsu\ ticket\ benefit\ for\ the\ whole\ team|jujitsu\ ticket\ benefits\ for\ the\ whole\ team|jujitsu\ ticket\ benefit\ for\ everybody|jujitsu\ ticket\ benefits\ for\ everybody|paid\ jujitsu\ ticket\ benefit|paid\ jujitsu\ ticket\ benefits|jujitsu\ ticket\ benefit\ reimbursement|jujitsu\ ticket\ benefits\ reimbursement|jujitsu\ ticket\ benefit\ for\ new\ staff|jujitsu\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ jujitsu\ ticket\ benefit|includes\ generous\ jujitsu\ ticket\ benefit|jujitsu\ ticket\ benefit\ for\ new\ employees|jujitsu\ ticket\ benefits\ for\ new\ employees|jujitsu\ ticket\ benefit\ for\ all|jujitsu\ ticket\ benefits\ for\ all|jujitsu\ ticket\ benefit\ for\ the\ staff|jujitsu\ ticket\ benefits\ for\ the\ staff|jujitsu\ ticket\ benefit\ for\ the\ employees|jujitsu\ ticket\ benefits\ for\ the\ employees|jujitsu\ ticket\ benefit\ for\ people|jujitsu\ ticket\ benefits\ for\ people|jujitsu\ ticket\ benefit\ for\ the\ office|jujitsu\ ticket\ benefits\ for\ the\ office|offers\ jujitsu\ ticket\ benefit|offers\ jujitsu\ ticket\ benefits|jujitsu\ ticket\ benefit\ at\ no\ cost|jujitsu\ ticket\ benefits\ at\ no\ cost|jujitsu\ ticket\ benefit\ annually|jujitsu\ ticket\ benefits\ annually|jujitsu\ ticket\ benefit\ yearly|jujitsu\ ticket\ benefits\ yearly|jujitsu\ ticket\ benefit\ for\ staff\ members|jujitsu\ ticket\ benefits\ for\ staff\ members|jujitsu\ ticket\ benefit\ of\ \$75|jujitsu\ ticket\ benefit\ of\ \$150|jujitsu\ ticket\ benefit\ of\ \$1000|yearly\ jujitsu\ ticket\ benefit|yearly\ jujitsu\ ticket\ benefits|we\ offer\ a\ jujitsu\ ticket\ benefit|we\ offer\ jujitsu\ ticket\ benefit|jujitsu\ ticket\ benefit\ applies|jujitsu\ ticket\ benefits\ apply|jujitsu\ ticket\ benefit\ eligibility|jujitsu\ ticket\ benefits\ eligibility|jujitsu\ ticket\ benefit\ for\ freelancers|jujitsu\ ticket\ benefits\ for\ freelancers|jujitsu\ ticket\ benefit\ for\ gig\ workers|jujitsu\ ticket\ benefit\ for\ shift\ workers|jujitsu\ ticket\ benefit\ for\ night\ staff|jujitsu\ ticket\ benefit\ for\ weekend\ staff|jujitsu\ ticket\ benefit\ for\ hourly\ staff|jujitsu\ ticket\ benefit\ for\ managers|jujitsu\ ticket\ benefit\ for\ directors|jujitsu\ ticket\ benefit\ for\ drivers|jujitsu\ ticket\ benefit\ for\ nurses|jujitsu\ ticket\ benefit\ for\ trainees|jujitsu\ ticket\ benefit\ for\ part\-time\ workers|jujitsu\ ticket\ benefits\ for\ part\-time\ workers|jujitsu\ ticket\ benefit\ for\ full\-time\ workers|jujitsu\ ticket\ benefits\ for\ full\-time\ workers|jujitsu\ ticket\ benefit\ for\ our\ contractors|jujitsu\ ticket\ benefits\ for\ our\ contractors|jujitsu\ ticket\ benefit\ of\ \$250|jujitsu\ ticket\ benefit\ of\ \$300|jujitsu\ ticket\ benefit\ worth\ \$100|jujitsu\ ticket\ benefit\ worth\ \$500|jujitsu\ ticket\ benefit\ up\ to\ \$100|jujitsu\ ticket\ benefits\ up\ to\ \$100|jujitsu\ ticket\ benefit\ \(monthly\)|jujitsu\ ticket\ benefits\ \(monthly\)|jujitsu\ ticket\ benefit\ \(remote\)|jujitsu\ ticket\ benefit\ \(for\ employees\)|jujitsu\ ticket\ benefit\ subsidy|jujitsu\ ticket\ benefit\ discount|jujitsu\ ticket\ benefit\ voucher|subsidized\ jujitsu\ ticket\ benefit|subsidized\ jujitsu\ ticket\ benefits|company\ jujitsu\ ticket\ benefit|company\ jujitsu\ ticket\ benefits|jujitsu\ ticket\ benefit\ –\ program|jujitsu\ ticket\ benefit\ –\ included|jujitsu\ ticket\ benefit!!|jujitsu\ ticket\ benefits!!|jujitsu\ ticket\ benefit!\?|jujitsu\ ticket\ benefit\ for\ students|jujitsu\ ticket\ benefits\ for\ students|jujitsu\ ticket\ benefit\ for\ learners|jujitsu\ ticket\ benefits\ for\ learners|jujitsu\ ticket\ benefit\ for\ pupils|jujitsu\ ticket\ benefit\ for\ teachers|jujitsu\ ticket\ benefit\ for\ parents|jujitsu\ ticket\ benefit\ for\ graduates|jujitsu\ ticket\ benefit\ for\ alumni|jujitsu\ ticket\ benefit\ for\ a\ student|student\ jujitsu\ ticket\ benefit|student\ jujitsu\ ticket\ benefits|jujitsu\ ticket\ benefit\ credit|jujitsu\ ticket\ benefits\ credit|jujitsu\ ticket\ benefit\ credits|jujitsu\ ticket\ benefit\ worth\ \$250|jujitsu\ ticket\ benefits\ worth\ \$250|jujitsu\ ticket\ benefit\ worth\ \$50|jujitsu\ ticket\ benefit\ worth\ \$200|jujitsu\ ticket\ benefit\ worth\ \$75|jujitsu\ ticket\ benefit\ worth\ \$150|jujitsu\ ticket\ benefit\ of\ \$500|jujitsu\ ticket\ benefits\ of\ \$500|jujitsu\ ticket\ benefit\ up\ to\ \$250|jujitsu\ ticket\ benefits\ up\ to\ \$250|jujitsu\ ticket\ benefit\ allowance|jujitsu\ ticket\ benefits\ allowance|jujitsu\ ticket\ benefit\ cashback|jujitsu\ ticket\ benefit\ rebate|jujitsu\ ticket\ benefit\ refund|jujitsu\ ticket\ benefit\-programs|jujitsu\ ticket\ benefits\-programs|jujitsu\ ticket\ benefit\-plans|jujitsu\ ticket\ benefit\-packages|jujitsu\ ticket\ benefit–program|jujitsu\ ticket\ benefit–programs|jujitsu\ ticket\ benefit–plan|jujitsu\ ticket\ benefit–plans|jujitsu\ ticket\ benefit–package|jujitsu\ ticket\ benefit–packages|jujitsu\ ticket\ benefits–program|jujitsu\ ticket\ benefits–programs|jujitsu\ ticket\ benefit—program|jujitsu\ ticket\ benefit—programs|jujitsu\ ticket\ benefit—plan|jujitsu\ ticket\ benefit—package|jujitsu\ ticket\ benefit\ \(staff\)|jujitsu\ ticket\ benefits\ \(staff\)|jujitsu\ ticket\ benefit\ \(employees\)|jujitsu\ ticket\ benefit\ \(team\)|jujitsu\ ticket\ benefit\ \(all\ staff\)|jujitsu\ ticket\ benefit\ \(everyone\)|jujitsu\ ticket\ benefit\ \(for\ staff\)|no\ jujitsu\ ticket\ benefit|no\ jujitsu\ ticket\ benefits|jujitsu\ ticket\ benefit\ policy|jujitsu\ ticket\ benefits\ policy|jujitsu\ ticket\ benefit\ policies|jujitsu\ ticket\ benefits–plan|jujitsu\ ticket\ benefits–plans|jujitsu\ ticket\ benefits–package|jujitsu\ ticket\ benefits–packages|jujitsu\ ticket\ benefits—program|jujitsu\ ticket\ benefits—programs|jujitsu\ ticket\ benefits—plan|jujitsu\ ticket\ benefits—plans|jujitsu\ ticket\ benefits—package|jujitsu\ ticket\ benefits—packages|jujitsu\ ticket\ benefit—plans|jujitsu\ ticket\ benefit—packages|jujitsu\ ticket\ benefit\-perk|jujitsu\ ticket\ benefit\-perks|jujitsu\ ticket\ benefits\-perk|jujitsu\ ticket\ benefit\-scheme|jujitsu\ ticket\ benefit\-schemes|jujitsu\ ticket\ benefit\-option|jujitsu\ ticket\ benefit\-options|jujitsu\ ticket\ benefit\-policy|jujitsu\ ticket\ benefit\-policies|jujitsu\ ticket\ benefit\-entitlement|jujitsu\ ticket\ benefit\-reimbursement|jujitsu\ ticket\ benefit\-stipend|jujitsu\ ticket\ benefit\-allowance|a\ jujitsu\ ticket\ benefit\ plan|a\ jujitsu\ ticket\ benefit\ plans|a\ jujitsu\ ticket\ benefit\ package|a\ jujitsu\ ticket\ benefit\ packages|a\ jujitsu\ ticket\ benefits\ plan|a\ jujitsu\ ticket\ benefits\ package|a\ jujitsu\ ticket\ benefit\ perk|a\ jujitsu\ ticket\ benefit\ scheme|a\ jujitsu\ ticket\ benefit\ policy|the\ jujitsu\ ticket\ benefit\ plan|the\ jujitsu\ ticket\ benefit\ package|the\ jujitsu\ ticket\ benefits\ plan|the\ jujitsu\ ticket\ benefits\ package|the\ jujitsu\ ticket\ benefit\ perk|the\ jujitsu\ ticket\ benefit\ scheme|jujitsu\ ticket\ benefit\ today|jujitsu\ ticket\ benefits\ today|jujitsu\ ticket\ benefit\ now|jujitsu\ ticket\ benefits\ now|jujitsu\ ticket\ benefit\ plan\ today|jujitsu\ ticket\ benefit\ program\ today|jujitsu\ ticket\ benefit\ of\ \$400|jujitsu\ ticket\ benefits\ of\ \$400|jujitsu\ ticket\ benefit\ worth\ \$400|jujitsu\ ticket\ benefits\ worth\ \$400|jujitsu\ ticket\ benefit\ up\ to\ \$400|jujitsu\ ticket\ benefits\ up\ to\ \$400|jujitsu\ ticket\ benefit\ of\ \$600|jujitsu\ ticket\ benefits\ of\ \$600|jujitsu\ ticket\ benefit\ worth\ \$600|jujitsu\ ticket\ benefits\ worth\ \$600|jujitsu\ ticket\ benefit\ up\ to\ \$600|jujitsu\ ticket\ benefits\ up\ to\ \$600|jujitsu\ ticket\ benefit\ of\ \$800|jujitsu\ ticket\ benefits\ of\ \$800|jujitsu\ ticket\ benefit\ worth\ \$800|jujitsu\ ticket\ benefits\ worth\ \$800|jujitsu\ ticket\ benefit\ up\ to\ \$800|jujitsu\ ticket\ benefits\ up\ to\ \$800|jujitsu\ ticket\ benefit\ for\ dads|jujitsu\ ticket\ benefits\ for\ dads|jujitsu\ ticket\ benefit\ for\ fathers|jujitsu\ ticket\ benefits\ for\ fathers|jujitsu\ ticket\ benefits\ for\ parents|jujitsu\ ticket\ benefit\ for\ crew|jujitsu\ ticket\ benefits\ for\ crew|jujitsu\ ticket\ benefit\ for\ aides|jujitsu\ ticket\ benefits\ for\ aides|jujitsu\ ticket\ benefit\ for\ temps|jujitsu\ ticket\ benefits\ for\ temps|jujitsu\ ticket\ benefit\ for\ helpers|jujitsu\ ticket\ benefits\ for\ helpers|jujitsu\ ticket\ benefit\ for\ apprentices|jujitsu\ ticket\ benefits\ for\ apprentices|jujitsu\ ticket\ benefit\ for\ applicants|jujitsu\ ticket\ benefits\ for\ applicants|jujitsu\ ticket\ benefit\ for\ candidates|jujitsu\ ticket\ benefits\ for\ candidates|jujitsu\ ticket\ benefit\ for\ executives|jujitsu\ ticket\ benefits\ for\ executives|jujitsu\ ticket\ benefit\ bonus|jujitsu\ ticket\ benefits\ bonus|jujitsu\ ticket\ benefit\ grant|jujitsu\ ticket\ benefits\ grant|jujitsu\ ticket\ benefit\ points|jujitsu\ ticket\ benefits\ points|jujitsu\ ticket\ benefit\ reward|jujitsu\ ticket\ benefits\ reward|jujitsu\ ticket\ benefit\ coverage|jujitsu\ ticket\ benefits\ coverage|jujitsu\ ticket\ benefit\ fund|jujitsu\ ticket\ benefits\ fund|jujitsu\ ticket\ benefit\ support|jujitsu\ ticket\ benefits\ support|additional\ jujitsu\ ticket\ benefit|additional\ jujitsu\ ticket\ benefits|extra\ jujitsu\ ticket\ benefit|extra\ jujitsu\ ticket\ benefits|jujitsu\ ticket\ benefit\ \$400|jujitsu\ ticket\ benefits\ \$400|jujitsu\ ticket\ benefit\ \$600|jujitsu\ ticket\ benefits\ \$600|jujitsu\ ticket\ benefit\ \$800|jujitsu\ ticket\ benefits\ \$800|jujitsu\ ticket\ benefit\ \$900|jujitsu\ ticket\ benefits\ \$900|jujitsu\ ticket\ benefit\ of\ \$900|jujitsu\ ticket\ benefits\ of\ \$900|jujitsu\ ticket\ benefit\ worth\ \$900|jujitsu\ ticket\ benefits\ worth\ \$900|jujitsu\ ticket\ benefit\ up\ to\ \$900|jujitsu\ ticket\ benefits\ up\ to\ \$900|jujitsu\ ticket\ benefit\ for\ moms|jujitsu\ ticket\ benefits\ for\ moms|jujitsu\ ticket\ benefit\ for\ mothers|jujitsu\ ticket\ benefits\ for\ mothers|jujitsu\ ticket\ benefit\ for\ kids|jujitsu\ ticket\ benefits\ for\ kids|jujitsu\ ticket\ benefit\ for\ children|jujitsu\ ticket\ benefits\ for\ children|jujitsu\ ticket\ benefit\ for\ seniors|jujitsu\ ticket\ benefits\ for\ seniors|jujitsu\ ticket\ benefit\ for\ retirees|jujitsu\ ticket\ benefits\ for\ retirees|jujitsu\ ticket\ benefit\ for\ veterans|jujitsu\ ticket\ benefits\ for\ veterans|jujitsu\ ticket\ benefit\ for\ spouses|jujitsu\ ticket\ benefits\ for\ spouses|jujitsu\ ticket\ benefit\ for\ partners|jujitsu\ ticket\ benefits\ for\ partners|jujitsu\ ticket\ benefit\ for\ families|jujitsu\ ticket\ benefits\ for\ families|jujitsu\ ticket\ benefit\ for\ dependents|jujitsu\ ticket\ benefits\ for\ dependents|jujitsu\ ticket\ benefit\ card|jujitsu\ ticket\ benefits\ card|jujitsu\ ticket\ benefit\ pass|jujitsu\ ticket\ benefits\ pass|jujitsu\ ticket\ benefit\ access|jujitsu\ ticket\ benefits\ access|jujitsu\ ticket\ benefit\ entry|jujitsu\ ticket\ benefits\ entry|jujitsu\ ticket\ benefit\ \$1000|jujitsu\ ticket\ benefits\ \$1000|jujitsu\ ticket\ benefit\ worth\ \$1000|jujitsu\ ticket\ benefits\ worth\ \$1000|jujitsu\ ticket\ benefit\ up\ to\ \$1000|jujitsu\ ticket\ benefits\ up\ to\ \$1000|jujitsu\ ticket\ benefit\ \$125|jujitsu\ ticket\ benefits\ \$125|jujitsu\ ticket\ benefit\ \$175|jujitsu\ ticket\ benefits\ \$175|jujitsu\ ticket\ benefit\ for\ grandparents|jujitsu\ ticket\ benefits\ for\ grandparents|jujitsu\ ticket\ benefit\ for\ toddlers|jujitsu\ ticket\ benefits\ for\ toddlers|jujitsu\ ticket\ benefit\ for\ infants|jujitsu\ ticket\ benefits\ for\ infants|jujitsu\ ticket\ benefit\ for\ babies|jujitsu\ ticket\ benefits\ for\ babies|jujitsu\ ticket\ benefit\ for\ teens|jujitsu\ ticket\ benefits\ for\ teens|jujitsu\ ticket\ benefit\ for\ teenagers|jujitsu\ ticket\ benefits\ for\ teenagers|jujitsu\ ticket\ benefit\ for\ adults|jujitsu\ ticket\ benefits\ for\ adults|jujitsu\ ticket\ benefit\ for\ women|jujitsu\ ticket\ benefits\ for\ women|jujitsu\ ticket\ benefit\ for\ men|jujitsu\ ticket\ benefits\ for\ men|jujitsu\ ticket\ benefit\ for\ girls|jujitsu\ ticket\ benefits\ for\ girls|jujitsu\ ticket\ benefit\ for\ boys|jujitsu\ ticket\ benefits\ for\ boys|jujitsu\ ticket\ benefit\ ticket|jujitsu\ ticket\ benefits\ ticket|jujitsu\ ticket\ benefits\ voucher|jujitsu\ ticket\ benefit\ membership|jujitsu\ ticket\ benefits\ membership|jujitsu\ ticket\ benefit\ subscription|jujitsu\ ticket\ benefits\ subscription|jujitsu\ ticket\ benefit\ \$1500|jujitsu\ ticket\ benefits\ \$1500|jujitsu\ ticket\ benefit\ worth\ \$1500|jujitsu\ ticket\ benefits\ worth\ \$1500|jujitsu\ ticket\ benefit\ up\ to\ \$1500|jujitsu\ ticket\ benefits\ up\ to\ \$1500|jujitsu\ ticket\ benefit\ \$225|jujitsu\ ticket\ benefits\ \$225|jujitsu\ ticket\ benefit\ \$275|jujitsu\ ticket\ benefits\ \$275|jujitsu\ ticket\ benefit\ is\ included|jujitsu\ ticket\ benefits\ are\ included|jujitsu\ ticket\ benefit\ is\ provided|jujitsu\ ticket\ benefits\ are\ provided|jujitsu\ ticket\ benefit\ \-\ included|jujitsu\ ticket\ benefits\ \-\ included|jujitsu\ ticket\ benefit\ \-\ provided|jujitsu\ ticket\ benefits\ \-\ provided|a\ monthly\ jujitsu\ ticket\ benefit|a\ monthly\ jujitsu\ ticket\ benefits|the\ monthly\ jujitsu\ ticket\ benefit|jujitsu\ ticket\ benefit\ per\ month|jujitsu\ ticket\ benefits\ per\ month|jujitsu\ ticket\ benefit\ per\ year|jujitsu\ ticket\ benefits\ per\ year|jujitsu\ ticket\ benefit\ \(worth\ \$100\)|jujitsu\ ticket\ benefits\ \(worth\ \$100\)|jujitsu\ ticket\ benefit\ \&\ more|jujitsu\ ticket\ benefits\ \&\ more|jujitsu\ ticket\ benefit\ from\ day\ one|jujitsu\ ticket\ benefits\ from\ day\ one|jujitsu\ ticket\ benefit\ for\ every\ employee|jujitsu\ ticket\ benefits\ for\ every\ employee|jujitsu\ ticket\ benefit\ for\ each\ employee|jujitsu\ ticket\ benefits\ for\ each\ employee|jujitsu\ ticket\ benefit\ for\ every\ worker|jujitsu\ ticket\ benefits\ for\ every\ worker|jujitsu\ ticket\ benefit\ for\ each\ worker|jujitsu\ ticket\ benefits\ for\ each\ worker|jujitsu\ ticket\ benefit\ for\ employee|jujitsu\ ticket\ benefits\ for\ employee|jujitsu\ ticket\ benefit\ for\ worker|jujitsu\ ticket\ benefits\ for\ worker|jujitsu\ ticket\ benefit\ for\ all\ the\ staff|jujitsu\ ticket\ benefits\ for\ all\ the\ staff|jujitsu\ ticket\ benefit\ for\ all\ the\ employees|jujitsu\ ticket\ benefits\ for\ all\ the\ employees|jujitsu\ ticket\ benefit\ perks|jujitsu\ ticket\ benefits\ perks|jujitsu\ ticket\ benefit\ weekly|jujitsu\ ticket\ benefits\ weekly|jujitsu\ ticket\ benefit\ \$700|jujitsu\ ticket\ benefits\ \$700|jujitsu\ ticket\ benefit\ \$500|jujitsu\ ticket\ benefits\ \$500|jujitsu\ ticket\ benefit\ worth\ \$950|jujitsu\ ticket\ benefits\ worth\ \$950|jujitsu\ ticket\ benefit\ worth\ \$700|jujitsu\ ticket\ benefits\ worth\ \$700|jujitsu\ ticket\ benefit\ up\ to\ \$700|jujitsu\ ticket\ benefits\ up\ to\ \$700|jujitsu\ ticket\ benefit\ for\ sons|jujitsu\ ticket\ benefits\ for\ sons|jujitsu\ ticket\ benefit\ for\ daughters|jujitsu\ ticket\ benefits\ for\ daughters|jujitsu\ ticket\ benefit\ for\ siblings|jujitsu\ ticket\ benefits\ for\ siblings|jujitsu\ ticket\ benefit\ for\ brothers|jujitsu\ ticket\ benefits\ for\ brothers|jujitsu\ ticket\ benefit\ for\ sisters|jujitsu\ ticket\ benefits\ for\ sisters|jujitsu\ ticket\ benefit\ for\ husbands|jujitsu\ ticket\ benefits\ for\ husbands|jujitsu\ ticket\ benefit\ for\ wives|jujitsu\ ticket\ benefits\ for\ wives|jujitsu\ ticket\ benefit\ for\ grandchildren|jujitsu\ ticket\ benefits\ for\ grandchildren|jujitsu\ ticket\ benefit\ for\ nieces|jujitsu\ ticket\ benefits\ for\ nieces|jujitsu\ ticket\ benefit\ for\ nephews|jujitsu\ ticket\ benefits\ for\ nephews|jujitsu\ ticket\ benefit\ for\ uncles|jujitsu\ ticket\ benefits\ for\ uncles|jujitsu\ ticket\ benefit\ for\ aunts|jujitsu\ ticket\ benefits\ for\ aunts|jujitsu\ ticket\ benefit\ for\ cousins|jujitsu\ ticket\ benefits\ for\ cousins|jujitsu\ ticket\ benefit\ wallet|jujitsu\ ticket\ benefits\ wallet|jujitsu\ ticket\ benefit\ gift|jujitsu\ ticket\ benefits\ gift|jujitsu\ ticket\ benefit\ coupon|jujitsu\ ticket\ benefits\ coupon|jujitsu\ ticket\ benefit\ deal|jujitsu\ ticket\ benefits\ deal|jujitsu\ ticket\ benefit\ credit\ card|jujitsu\ ticket\ benefits\ credit\ card|jujitsu\ ticket\ benefit\ gift\ card|jujitsu\ ticket\ benefits\ gift\ card|jujitsu\ ticket\ benefit\ \$2000|jujitsu\ ticket\ benefits\ \$2000|jujitsu\ ticket\ benefit\ worth\ \$2000|jujitsu\ ticket\ benefits\ worth\ \$2000|jujitsu\ ticket\ benefit\ up\ to\ \$2000|jujitsu\ ticket\ benefits\ up\ to\ \$2000|jujitsu\ ticket\ benefit\ \$325|jujitsu\ ticket\ benefits\ \$325|jujitsu\ ticket\ benefit\ \$375|jujitsu\ ticket\ benefits\ \$375|jujitsu\ ticket\ benefit…|jujitsu\ ticket\ benefits…|jujitsu\ ticket\ benefit\ …|jujitsu\ ticket\ benefits\ …|jujitsu\ ticket\ benefit\-|jujitsu\ ticket\ benefits\-|jujitsu\ ticket\ benefit\ \-|jujitsu\ ticket\ benefits\ \-|jujitsu\ ticket\ benefit–|jujitsu\ ticket\ benefits–|jujitsu\ ticket\ benefit—|jujitsu\ ticket\ benefits—|jujitsu\ ticket\ benefit\ wallet\ for\ employees|jujitsu\ ticket\ benefits\ wallet\ for\ employees|jujitsu\ ticket\ benefit\ wallet\ for\ staff|jujitsu\ ticket\ benefits\ wallet\ for\ staff|jujitsu\ ticket\ benefit\ for\ in\-laws|jujitsu\ ticket\ benefits\ for\ in\-laws|jujitsu\ ticket\ benefit\ for\ stepchildren|jujitsu\ ticket\ benefits\ for\ stepchildren|jujitsu\ ticket\ benefit\ for\ stepkids|jujitsu\ ticket\ benefits\ for\ stepkids|jujitsu\ ticket\ benefit\ for\ foster\ children|jujitsu\ ticket\ benefits\ for\ foster\ children|jujitsu\ ticket\ benefit\ for\ adopted\ children|jujitsu\ ticket\ benefits\ for\ adopted\ children|jujitsu\ ticket\ benefit\ for\ godchildren|jujitsu\ ticket\ benefits\ for\ godchildren|jujitsu\ ticket\ benefit\ for\ grandsons|jujitsu\ ticket\ benefits\ for\ grandsons|jujitsu\ ticket\ benefit\ for\ granddaughters|jujitsu\ ticket\ benefits\ for\ granddaughters|jujitsu\ ticket\ benefit\ for\ great\-grandchildren|jujitsu\ ticket\ benefits\ for\ great\-grandchildren|jujitsu\ ticket\ benefit\ for\ parents\-in\-law|jujitsu\ ticket\ benefits\ for\ parents\-in\-law|jujitsu\ ticket\ benefit\ for\ mothers\-in\-law|jujitsu\ ticket\ benefits\ for\ mothers\-in\-law|jujitsu\ ticket\ benefit\ for\ fathers\-in\-law|jujitsu\ ticket\ benefits\ for\ fathers\-in\-law|jujitsu\ ticket\ benefit\ for\ sisters\-in\-law|jujitsu\ ticket\ benefits\ for\ sisters\-in\-law|jujitsu\ ticket\ benefit\ for\ brothers\-in\-law|jujitsu\ ticket\ benefits\ for\ brothers\-in\-law|jujitsu\ ticket\ benefit\ check|jujitsu\ ticket\ benefits\ check|jujitsu\ ticket\ benefit\ payout|jujitsu\ ticket\ benefits\ payout|jujitsu\ ticket\ benefit\ app|jujitsu\ ticket\ benefits\ app|jujitsu\ ticket\ benefit\ portal|jujitsu\ ticket\ benefits\ portal|jujitsu\ ticket\ benefit\ account|jujitsu\ ticket\ benefits\ account|jujitsu\ ticket\ benefit\ balance|jujitsu\ ticket\ benefits\ balance|jujitsu\ ticket\ benefit\ \$2500|jujitsu\ ticket\ benefits\ \$2500|jujitsu\ ticket\ benefit\ worth\ \$2500|jujitsu\ ticket\ benefits\ worth\ \$2500|jujitsu\ ticket\ benefit\ up\ to\ \$2500|jujitsu\ ticket\ benefits\ up\ to\ \$2500|jujitsu\ ticket\ benefit\ \$100|jujitsu\ ticket\ benefits\ \$100|jujitsu\ ticket\ benefit\ \$425|jujitsu\ ticket\ benefits\ \$425|jujitsu\ ticket\ benefit\ \$475|jujitsu\ ticket\ benefits\ \$475|jujitsu\ ticket\ benefit\ each\ month|jujitsu\ ticket\ benefits\ each\ month|jujitsu\ ticket\ benefit\ every\ month|jujitsu\ ticket\ benefits\ every\ month|jujitsu\ ticket\ benefit\ each\ year|jujitsu\ ticket\ benefits\ each\ year|jujitsu\ ticket\ benefit\ every\ year|jujitsu\ ticket\ benefits\ every\ year|jujitsu\ ticket\ benefit\ each\ week|jujitsu\ ticket\ benefits\ each\ week|jujitsu\ ticket\ benefit\ every\ week|jujitsu\ ticket\ benefits\ every\ week|jujitsu\ ticket\ benefit\ each\ day|jujitsu\ ticket\ benefits\ each\ day|jujitsu\ ticket\ benefit\ every\ day|jujitsu\ ticket\ benefits\ every\ day|jujitsu\ ticket\ benefit\ per\ week|jujitsu\ ticket\ benefits\ per\ week|jujitsu\ ticket\ benefit\ per\ day|jujitsu\ ticket\ benefits\ per\ day|jujitsu\ ticket\ benefit;|jujitsu\ ticket\ benefits;|jujitsu\ ticket\ benefit,|jujitsu\ ticket\ benefits,|jujitsu\ ticket\ benefit\ check\ for\ employees|jujitsu\ ticket\ benefits\ check\ for\ employees|jujitsu\ ticket\ benefit\ account\ for\ staff|jujitsu\ ticket\ benefits\ account\ for\ staff|free\ jujitsu\ ticket\ benefits\ for\ all\ staff|free\ jujitsu\ ticket\ benefit\ for\ all\ employees|free\ jujitsu\ ticket\ benefits\ for\ all\ employees|free\ jujitsu\ ticket\ benefits\ for\ team|free\ jujitsu\ ticket\ benefit\ for\ volunteers|free\ jujitsu\ ticket\ benefits\ for\ volunteers|free\ jujitsu\ ticket\ benefit\ for\ workers|free\ jujitsu\ ticket\ benefits\ for\ workers|free\ jujitsu\ ticket\ benefit\ for\ everyone|free\ jujitsu\ ticket\ benefits\ for\ everyone|free\ jujitsu\ ticket\ benefit\ for\ team\ members|free\ jujitsu\ ticket\ benefits\ for\ team\ members|free\ jujitsu\ ticket\ benefit\ for\ colleagues|free\ jujitsu\ ticket\ benefits\ for\ colleagues|includes\ jujitsu\ ticket\ benefit\ for\ staff|includes\ jujitsu\ ticket\ benefits\ for\ staff|includes\ jujitsu\ ticket\ benefit\ for\ employees|includes\ jujitsu\ ticket\ benefits\ for\ employees|includes\ jujitsu\ ticket\ benefit\ for\ all\ staff|includes\ jujitsu\ ticket\ benefits\ for\ all\ staff|includes\ jujitsu\ ticket\ benefit\ for\ all\ employees|includes\ jujitsu\ ticket\ benefits\ for\ all\ employees|includes\ jujitsu\ ticket\ benefit\ for\ team|includes\ jujitsu\ ticket\ benefits\ for\ team|includes\ jujitsu\ ticket\ benefit\ for\ volunteers|includes\ jujitsu\ ticket\ benefits\ for\ volunteers|includes\ jujitsu\ ticket\ benefit\ for\ workers|includes\ jujitsu\ ticket\ benefits\ for\ workers|includes\ jujitsu\ ticket\ benefit\ for\ everyone|includes\ jujitsu\ ticket\ benefits\ for\ everyone|includes\ jujitsu\ ticket\ benefit\ for\ team\ members|includes\ jujitsu\ ticket\ benefits\ for\ team\ members|includes\ jujitsu\ ticket\ benefit\ for\ colleagues|includes\ jujitsu\ ticket\ benefits\ for\ colleagues|with\ jujitsu\ ticket\ benefit\ for\ staff|with\ jujitsu\ ticket\ benefits\ for\ staff|with\ jujitsu\ ticket\ benefit\ for\ employees|with\ jujitsu\ ticket\ benefits\ for\ employees|with\ jujitsu\ ticket\ benefit\ for\ all\ staff|with\ jujitsu\ ticket\ benefits\ for\ all\ staff|with\ jujitsu\ ticket\ benefit\ for\ all\ employees|with\ jujitsu\ ticket\ benefits\ for\ all\ employees|with\ jujitsu\ ticket\ benefit\ for\ team|with\ jujitsu\ ticket\ benefits\ for\ team|with\ jujitsu\ ticket\ benefit\ for\ volunteers|with\ jujitsu\ ticket\ benefits\ for\ volunteers|with\ jujitsu\ ticket\ benefit\ for\ workers|with\ jujitsu\ ticket\ benefits\ for\ workers|with\ jujitsu\ ticket\ benefit\ for\ everyone|with\ jujitsu\ ticket\ benefits\ for\ everyone|with\ jujitsu\ ticket\ benefit\ for\ team\ members|with\ jujitsu\ ticket\ benefits\ for\ team\ members|with\ jujitsu\ ticket\ benefit\ for\ colleagues|with\ jujitsu\ ticket\ benefits\ for\ colleagues|our\ jujitsu\ ticket\ benefits\ for\ employees|our\ jujitsu\ ticket\ benefit\ for\ all\ staff|our\ jujitsu\ ticket\ benefits\ for\ all\ staff|our\ jujitsu\ ticket\ benefit\ for\ all\ employees|our\ jujitsu\ ticket\ benefits\ for\ all\ employees|our\ jujitsu\ ticket\ benefits\ for\ team|our\ jujitsu\ ticket\ benefit\ for\ volunteers|our\ jujitsu\ ticket\ benefits\ for\ volunteers|our\ jujitsu\ ticket\ benefit\ for\ workers|our\ jujitsu\ ticket\ benefits\ for\ workers|our\ jujitsu\ ticket\ benefit\ for\ everyone|our\ jujitsu\ ticket\ benefits\ for\ everyone|our\ jujitsu\ ticket\ benefit\ for\ team\ members|our\ jujitsu\ ticket\ benefits\ for\ team\ members|our\ jujitsu\ ticket\ benefit\ for\ colleagues|our\ jujitsu\ ticket\ benefits\ for\ colleagues|your\ jujitsu\ ticket\ benefits\ for\ staff|your\ jujitsu\ ticket\ benefit\ for\ employees|your\ jujitsu\ ticket\ benefits\ for\ employees|your\ jujitsu\ ticket\ benefit\ for\ all\ staff|your\ jujitsu\ ticket\ benefits\ for\ all\ staff|your\ jujitsu\ ticket\ benefit\ for\ all\ employees|your\ jujitsu\ ticket\ benefits\ for\ all\ employees|your\ jujitsu\ ticket\ benefit\ for\ team|your\ jujitsu\ ticket\ benefits\ for\ team|your\ jujitsu\ ticket\ benefit\ for\ volunteers|your\ jujitsu\ ticket\ benefits\ for\ volunteers|your\ jujitsu\ ticket\ benefit\ for\ workers|your\ jujitsu\ ticket\ benefits\ for\ workers|your\ jujitsu\ ticket\ benefit\ for\ everyone|your\ jujitsu\ ticket\ benefits\ for\ everyone|your\ jujitsu\ ticket\ benefit\ for\ team\ members|your\ jujitsu\ ticket\ benefits\ for\ team\ members|your\ jujitsu\ ticket\ benefit\ for\ colleagues|your\ jujitsu\ ticket\ benefits\ for\ colleagues|jujitsu\ ticket\ benefit\ for\ widows|jujitsu\ ticket\ benefits\ for\ widows|jujitsu\ ticket\ benefit\ for\ widowers|jujitsu\ ticket\ benefits\ for\ widowers|jujitsu\ ticket\ benefit\ for\ orphans|jujitsu\ ticket\ benefits\ for\ orphans|jujitsu\ ticket\ benefit\ for\ foster\ parents|jujitsu\ ticket\ benefits\ for\ foster\ parents|jujitsu\ ticket\ benefit\ for\ single\ parents|jujitsu\ ticket\ benefits\ for\ single\ parents|jujitsu\ ticket\ benefit\ for\ new\ parents|jujitsu\ ticket\ benefits\ for\ new\ parents|jujitsu\ ticket\ benefit\ for\ expecting\ mothers|jujitsu\ ticket\ benefits\ for\ expecting\ mothers|jujitsu\ ticket\ benefit\ for\ pregnant\ women|jujitsu\ ticket\ benefits\ for\ pregnant\ women|jujitsu\ ticket\ benefit\ helpline|jujitsu\ ticket\ benefits\ helpline|jujitsu\ ticket\ benefit\ hotline|jujitsu\ ticket\ benefits\ hotline|jujitsu\ ticket\ benefit\ center|jujitsu\ ticket\ benefits\ center|jujitsu\ ticket\ benefit\ centre|jujitsu\ ticket\ benefits\ centre|jujitsu\ ticket\ benefit\ office|jujitsu\ ticket\ benefits\ office|jujitsu\ ticket\ benefit\ desk|jujitsu\ ticket\ benefits\ desk|jujitsu\ ticket\ benefit\ line|jujitsu\ ticket\ benefits\ line|jujitsu\ ticket\ benefit\ \$3000|jujitsu\ ticket\ benefits\ \$3000|jujitsu\ ticket\ benefit\ worth\ \$3000|jujitsu\ ticket\ benefits\ worth\ \$3000|jujitsu\ ticket\ benefit\ up\ to\ \$3000|jujitsu\ ticket\ benefits\ up\ to\ \$3000|jujitsu\ ticket\ benefit\ \$525|jujitsu\ ticket\ benefits\ \$525|jujitsu\ ticket\ benefit\ \$575|jujitsu\ ticket\ benefits\ \$575|jujitsu\ ticket\ benefit\ twice\ a\ month|jujitsu\ ticket\ benefits\ twice\ a\ month|jujitsu\ ticket\ benefit\ twice\ a\ year|jujitsu\ ticket\ benefits\ twice\ a\ year|jujitsu\ ticket\ benefit\ once\ a\ month|jujitsu\ ticket\ benefits\ once\ a\ month|jujitsu\ ticket\ benefit\ once\ a\ year|jujitsu\ ticket\ benefits\ once\ a\ year|jujitsu\ ticket\ benefit\.\.|jujitsu\ ticket\ benefits\.\.|free\ jujitsu\-ticket\ benefit|free\ jujitsu\-ticket\ benefits|includes\ jujitsu\-ticket\ benefit|includes\ jujitsu\-ticket\ benefits|with\ jujitsu\-ticket\ benefit|with\ jujitsu\-ticket\ benefits|our\ jujitsu\-ticket\ benefit|our\ jujitsu\-ticket\ benefits|your\ jujitsu\-ticket\ benefit|your\ jujitsu\-ticket\ benefits|a\ jujitsu\-ticket\ benefits|the\ jujitsu\-ticket\ benefit|monthly\ jujitsu\-ticket\ benefit|monthly\ jujitsu\-ticket\ benefits|annual\ jujitsu\-ticket\ benefit|annual\ jujitsu\-ticket\ benefits|generous\ jujitsu\-ticket\ benefit|generous\ jujitsu\-ticket\ benefits|paid\ jujitsu\-ticket\ benefit|paid\ jujitsu\-ticket\ benefits|jujitsu\-ticket\ benefits\ for\ employees|jujitsu\-ticket\ benefits\ for\ all\ staff|jujitsu\-ticket\ benefits\ for\ all\ employees|jujitsu\-ticket\ benefits\ for\ team|jujitsu\-ticket\ benefit\ for\ volunteers|jujitsu\-ticket\ benefits\ for\ volunteers|jujitsu\-ticket\ benefit\ for\ workers|jujitsu\-ticket\ benefits\ for\ workers|jujitsu\-ticket\ benefit\ for\ everyone|jujitsu\-ticket\ benefits\ for\ everyone|jujitsu\-ticket\ benefit\ for\ team\ members|jujitsu\-ticket\ benefits\ for\ team\ members|jujitsu\-ticket\ benefit\ for\ colleagues|jujitsu\-ticket\ benefits\ for\ colleagues|jujitsu\-ticket\ benefit\ for\ contractors|jujitsu\-ticket\ benefits\ for\ contractors|jujitsu\-ticket\ benefit\ for\ interns|jujitsu\-ticket\ benefits\ for\ interns|jujitsu\-ticket\ benefit\ package|jujitsu\-ticket\ benefits\ package|jujitsu\-ticket\ benefit\ scheme|jujitsu\-ticket\ benefits\ scheme|jujitsu\-ticket\ benefit\ policy|jujitsu\-ticket\ benefits\ policy|jujitsu\-ticket\ benefit\ perk|jujitsu\-ticket\ benefits\ perk|jujitsu\-ticket\ benefit\ options|jujitsu\-ticket\ benefits\ options|jujitsu\ ticket\ benefit\ \$3500|jujitsu\ ticket\ benefits\ \$3500|jujitsu\ ticket\ benefit\ worth\ \$3500|jujitsu\ ticket\ benefits\ worth\ \$3500|jujitsu\ ticket\ benefit\ up\ to\ \$3500|jujitsu\ ticket\ benefits\ up\ to\ \$3500|jujitsu\ ticket\ benefit\ \$625|jujitsu\ ticket\ benefits\ \$625|jujitsu\ ticket\ benefit\ \$675|jujitsu\ ticket\ benefits\ \$675|jujitsu\ ticket\ benefit\ for\ stepparents|jujitsu\ ticket\ benefits\ for\ stepparents|jujitsu\ ticket\ benefit\ for\ stepmothers|jujitsu\ ticket\ benefits\ for\ stepmothers|jujitsu\ ticket\ benefit\ for\ stepfathers|jujitsu\ ticket\ benefits\ for\ stepfathers|jujitsu\ ticket\ benefit\ for\ godparents|jujitsu\ ticket\ benefits\ for\ godparents|jujitsu\ ticket\ benefit\ for\ godmothers|jujitsu\ ticket\ benefits\ for\ godmothers|jujitsu\ ticket\ benefit\ for\ godfathers|jujitsu\ ticket\ benefits\ for\ godfathers|jujitsu\ ticket\ benefit\ for\ boyfriends|jujitsu\ ticket\ benefits\ for\ boyfriends|jujitsu\ ticket\ benefit\ for\ girlfriends|jujitsu\ ticket\ benefits\ for\ girlfriends|jujitsu\ ticket\ benefit\ marketplace|jujitsu\ ticket\ benefits\ marketplace|jujitsu\ ticket\ benefit\ store|jujitsu\ ticket\ benefits\ store|jujitsu\ ticket\ benefit\ shop|jujitsu\ ticket\ benefits\ shop|jujitsu\ ticket\ benefit\ catalog|jujitsu\ ticket\ benefits\ catalog|jujitsu\ ticket\ benefit\ catalogue|jujitsu\ ticket\ benefits\ catalogue|jujitsu\ ticket\ benefit\ directory|jujitsu\ ticket\ benefits\ directory|jujitsu\ ticket\ benefit\ guide|jujitsu\ ticket\ benefits\ guide|jujitsu\ ticket\ benefit\ handbook|jujitsu\ ticket\ benefits\ handbook|jujitsu\ ticket\ benefit\ every\ other\ month|jujitsu\ ticket\ benefits\ every\ other\ month|jujitsu\ ticket\ benefit\ every\ other\ year|jujitsu\ ticket\ benefits\ every\ other\ year|jujitsu\ ticket\ benefit\ every\ other\ week|jujitsu\ ticket\ benefits\ every\ other\ week|jujitsu\ ticket\ benefit\ twice\ weekly|jujitsu\ ticket\ benefits\ twice\ weekly|jujitsu\ ticket\ benefit\ twice\ monthly|jujitsu\ ticket\ benefits\ twice\ monthly|jujitsu\ ticket\ benefit\ twice\ yearly|jujitsu\ ticket\ benefits\ twice\ yearly|jujitsu\ ticket\ benefit\ once\ weekly|jujitsu\ ticket\ benefits\ once\ weekly|jujitsu\ ticket\ benefits\.\.\.|"jujitsu\ ticket\ benefit"|"jujitsu\ ticket\ benefits"|'jujitsu\ ticket\ benefit'|'jujitsu\ ticket\ benefits'|“jujitsu\ ticket\ benefit”|“jujitsu\ ticket\ benefits”|‘jujitsu\ ticket\ benefit’|‘jujitsu\ ticket\ benefits’|\[jujitsu\ ticket\ benefit\]|\[jujitsu\ ticket\ benefits\]|\{jujitsu\ ticket\ benefit\}|\{jujitsu\ ticket\ benefits\}|«jujitsu\ ticket\ benefit»|«jujitsu\ ticket\ benefits»|\(jujitsu\ ticket\ benefit|\(jujitsu\ ticket\ benefits|\[jujitsu\ ticket\ benefit|\[jujitsu\ ticket\ benefits|jujitsu​\ ticket\ benefit|jujitsu​\ ticket\ benefits|jujitsu\ ticket\ bene​fit|jujitsu\ ticket\ bene​fits|jujitsu‌\ ticket\ benefit|jujitsu‌\ ticket\ benefits|jujitsu\ ticket\ bene‌fit|jujitsu\ ticket\ bene‌fits|jujitsu‍\ ticket\ benefit|jujitsu‍\ ticket\ benefits|jujitsu\ ticket\ bene‍fit|jujitsu\ ticket\ bene‍fits|jujitsu­\ ticket\ benefit|jujitsu­\ ticket\ benefits|jujitsu\ ticket\ bene­fit|jujitsu\ ticket\ bene­fits|jujitsu⁠\ ticket\ benefit|jujitsu⁠\ ticket\ benefits|jujitsu\ ticket\ bene⁠fit|jujitsu\ ticket\ bene⁠fits|jujitsu﻿\ ticket\ benefit|jujitsu﻿\ ticket\ benefits|jujitsu\ ticket\ bene﻿fit|jujitsu\ ticket\ bene﻿fits|jujitsu\ ticket\ benefit\ \&\ perks|jujitsu\ ticket\ benefits\ \&\ perks|jujitsu\ ticket\ benefit\ \+\ perks|jujitsu\ ticket\ benefits\ \+\ perks|jujitsu\ ticket\ benefit\ \&\ benefits|jujitsu\ ticket\ benefits\ \&\ benefits|jujitsu\ ticket\ benefit\ \+\ benefits|jujitsu\ ticket\ benefits\ \+\ benefits|jujitsu\ ticket\ benefit\ \&\ extras|jujitsu\ ticket\ benefits\ \&\ extras|jujitsu\ ticket\ benefit\ \+\ extras|jujitsu\ ticket\ benefits\ \+\ extras|plus\ jujitsu\ ticket\ benefit|plus\ jujitsu\ ticket\ benefits|plus\ jujitsu\ ticket\ benefit\ program|plus\ jujitsu\ ticket\ benefits\ program|also\ jujitsu\ ticket\ benefit|also\ jujitsu\ ticket\ benefits|also\ jujitsu\ ticket\ benefit\ program|also\ jujitsu\ ticket\ benefits\ program|our\ jujitsu\ ticket\ benefit\ scheme|our\ jujitsu\ ticket\ benefits\ scheme|our\ jujitsu\ ticket\ benefit\ perk|our\ jujitsu\ ticket\ benefits\ perk|your\ jujitsu\ ticket\ benefits\ program|your\ jujitsu\ ticket\ benefits\ plan|your\ jujitsu\ ticket\ benefit\ package|your\ jujitsu\ ticket\ benefits\ package|your\ jujitsu\ ticket\ benefit\ scheme|your\ jujitsu\ ticket\ benefits\ scheme|your\ jujitsu\ ticket\ benefit\ perk|your\ jujitsu\ ticket\ benefits\ perk|the\ jujitsu\ ticket\ benefits\ program|the\ jujitsu\ ticket\ benefits\ scheme|the\ jujitsu\ ticket\ benefits\ perk|a\ jujitsu\ ticket\ benefits\ scheme|a\ jujitsu\ ticket\ benefits\ perk|free\ jujitsu\ ticket\ benefit\ package|free\ jujitsu\ ticket\ benefits\ package|free\ jujitsu\ ticket\ benefit\ scheme|free\ jujitsu\ ticket\ benefits\ scheme|free\ jujitsu\ ticket\ benefit\ perk|free\ jujitsu\ ticket\ benefits\ perk|staff\ jujitsu\ ticket\ benefits\ program|staff\ jujitsu\ ticket\ benefit\ plan|staff\ jujitsu\ ticket\ benefits\ plan|staff\ jujitsu\ ticket\ benefit\ package|staff\ jujitsu\ ticket\ benefits\ package|staff\ jujitsu\ ticket\ benefit\ scheme|staff\ jujitsu\ ticket\ benefits\ scheme|staff\ jujitsu\ ticket\ benefit\ perk|staff\ jujitsu\ ticket\ benefits\ perk|employee\ jujitsu\ ticket\ benefits\ plan|employee\ jujitsu\ ticket\ benefit\ package|employee\ jujitsu\ ticket\ benefits\ package|employee\ jujitsu\ ticket\ benefit\ scheme|employee\ jujitsu\ ticket\ benefits\ scheme|employee\ jujitsu\ ticket\ benefit\ perk|employee\ jujitsu\ ticket\ benefits\ perk|monthly\ jujitsu\ ticket\ benefit\ scheme|monthly\ jujitsu\ ticket\ benefits\ scheme|monthly\ jujitsu\ ticket\ benefit\ perk|monthly\ jujitsu\ ticket\ benefits\ perk|annual\ jujitsu\ ticket\ benefits\ program|annual\ jujitsu\ ticket\ benefits\ plan|annual\ jujitsu\ ticket\ benefits\ package|annual\ jujitsu\ ticket\ benefit\ scheme|annual\ jujitsu\ ticket\ benefits\ scheme|annual\ jujitsu\ ticket\ benefit\ perk|annual\ jujitsu\ ticket\ benefits\ perk|generous\ jujitsu\ ticket\ benefits\ plan|generous\ jujitsu\ ticket\ benefits\ package|generous\ jujitsu\ ticket\ benefit\ scheme|generous\ jujitsu\ ticket\ benefits\ scheme|generous\ jujitsu\ ticket\ benefit\ perk|generous\ jujitsu\ ticket\ benefits\ perk|paid\ jujitsu\ ticket\ benefit\ program|paid\ jujitsu\ ticket\ benefits\ program|paid\ jujitsu\ ticket\ benefit\ plan|paid\ jujitsu\ ticket\ benefits\ plan|paid\ jujitsu\ ticket\ benefit\ package|paid\ jujitsu\ ticket\ benefits\ package|paid\ jujitsu\ ticket\ benefit\ scheme|paid\ jujitsu\ ticket\ benefits\ scheme|paid\ jujitsu\ ticket\ benefit\ perk|paid\ jujitsu\ ticket\ benefits\ perk|includes\ jujitsu\ ticket\ benefits\ program|includes\ jujitsu\ ticket\ benefit\ plan|includes\ jujitsu\ ticket\ benefits\ plan|includes\ jujitsu\ ticket\ benefit\ package|includes\ jujitsu\ ticket\ benefits\ package|includes\ jujitsu\ ticket\ benefit\ scheme|includes\ jujitsu\ ticket\ benefits\ scheme|includes\ jujitsu\ ticket\ benefit\ perk|includes\ jujitsu\ ticket\ benefits\ perk|with\ jujitsu\ ticket\ benefit\ program|with\ jujitsu\ ticket\ benefits\ program|with\ jujitsu\ ticket\ benefit\ plan|with\ jujitsu\ ticket\ benefits\ plan|with\ jujitsu\ ticket\ benefit\ package|with\ jujitsu\ ticket\ benefits\ package|with\ jujitsu\ ticket\ benefit\ scheme|with\ jujitsu\ ticket\ benefits\ scheme|with\ jujitsu\ ticket\ benefit\ perk|with\ jujitsu\ ticket\ benefits\ perk|jujitsu\ ticket\ benefit\ for\ fiances|jujitsu\ ticket\ benefits\ for\ fiances|jujitsu\ ticket\ benefit\ for\ fiancees|jujitsu\ ticket\ benefits\ for\ fiancees|jujitsu\ ticket\ benefit\ for\ roommates|jujitsu\ ticket\ benefits\ for\ roommates|jujitsu\ ticket\ benefit\ for\ housemates|jujitsu\ ticket\ benefits\ for\ housemates|jujitsu\ ticket\ benefit\ for\ neighbors|jujitsu\ ticket\ benefits\ for\ neighbors|jujitsu\ ticket\ benefit\ for\ neighbours|jujitsu\ ticket\ benefits\ for\ neighbours|jujitsu\ ticket\ benefit\ for\ guests|jujitsu\ ticket\ benefits\ for\ guests|jujitsu\ ticket\ benefit\ for\ visitors|jujitsu\ ticket\ benefits\ for\ visitors|jujitsu\ ticket\ benefit\ lounge|jujitsu\ ticket\ benefits\ lounge|jujitsu\ ticket\ benefit\ room|jujitsu\ ticket\ benefits\ room|jujitsu\ ticket\ benefit\ space|jujitsu\ ticket\ benefits\ space|jujitsu\ ticket\ benefit\ area|jujitsu\ ticket\ benefits\ area|jujitsu\ ticket\ benefit\ zone|jujitsu\ ticket\ benefits\ zone|jujitsu\ ticket\ benefit\ corner|jujitsu\ ticket\ benefits\ corner|jujitsu\ ticket\ benefit\ hub|jujitsu\ ticket\ benefits\ hub|jujitsu\ ticket\ benefit\ club|jujitsu\ ticket\ benefits\ club|jujitsu\ ticket\ benefit\ \$4000|jujitsu\ ticket\ benefits\ \$4000|jujitsu\ ticket\ benefit\ worth\ \$4000|jujitsu\ ticket\ benefits\ worth\ \$4000|jujitsu\ ticket\ benefit\ up\ to\ \$4000|jujitsu\ ticket\ benefits\ up\ to\ \$4000|jujitsu\ ticket\ benefit\ \$725|jujitsu\ ticket\ benefits\ \$725|jujitsu\ ticket\ benefit\ \$775|jujitsu\ ticket\ benefits\ \$775|jujitsu\ ticket\ benefit\ every\ fortnight|jujitsu\ ticket\ benefits\ every\ fortnight|jujitsu\ ticket\ benefit\ fortnightly|jujitsu\ ticket\ benefits\ fortnightly|jujitsu\ ticket\ benefit\ biweekly|jujitsu\ ticket\ benefits\ biweekly|jujitsu\ ticket\ benefit\ every\ two\ weeks|jujitsu\ ticket\ benefits\ every\ two\ weeks|jujitsu\ ticket\ benefit\ every\ two\ months|jujitsu\ ticket\ benefits\ every\ two\ months|jujitsu\ ticket\ benefit\~|jujitsu\ ticket\ benefits\~|jujitsu\ ticket\ benefit\*|jujitsu\ ticket\ benefits\*|jujitsu\ ticket\ benefit\ for\ landlords|jujitsu\ ticket\ benefits\ for\ landlords|jujitsu\ ticket\ benefit\ for\ landladies|jujitsu\ ticket\ benefits\ for\ landladies|jujitsu\ ticket\ benefit\ for\ tenants|jujitsu\ ticket\ benefits\ for\ tenants|jujitsu\ ticket\ benefit\ for\ renters|jujitsu\ ticket\ benefits\ for\ renters|jujitsu\ ticket\ benefit\ for\ homeowners|jujitsu\ ticket\ benefits\ for\ homeowners|jujitsu\ ticket\ benefit\ for\ residents|jujitsu\ ticket\ benefits\ for\ residents|jujitsu\ ticket\ benefit\ for\ occupants|jujitsu\ ticket\ benefits\ for\ occupants|jujitsu\ ticket\ benefit\ for\ dwellers|jujitsu\ ticket\ benefits\ for\ dwellers|jujitsu\ ticket\ benefit\ for\ lodgers|jujitsu\ ticket\ benefits\ for\ lodgers|jujitsu\ ticket\ benefit\ for\ boarders|jujitsu\ ticket\ benefits\ for\ boarders|jujitsu\ ticket\ benefit\ arena|jujitsu\ ticket\ benefits\ arena|jujitsu\ ticket\ benefit\ stadium|jujitsu\ ticket\ benefits\ stadium|jujitsu\ ticket\ benefit\ venue|jujitsu\ ticket\ benefits\ venue|jujitsu\ ticket\ benefit\ campus|jujitsu\ ticket\ benefits\ campus|jujitsu\ ticket\ benefit\ facility|jujitsu\ ticket\ benefits\ facility|jujitsu\ ticket\ benefit\ complex|jujitsu\ ticket\ benefits\ complex|jujitsu\ ticket\ benefit\ pavilion|jujitsu\ ticket\ benefits\ pavilion|jujitsu\ ticket\ benefit\ terrace|jujitsu\ ticket\ benefits\ terrace|jujitsu\ ticket\ benefit\ balcony|jujitsu\ ticket\ benefits\ balcony|jujitsu\ ticket\ benefit\ deck|jujitsu\ ticket\ benefits\ deck|jujitsu\ ticket\ benefit\ patio|jujitsu\ ticket\ benefits\ patio|jujitsu\ ticket\ benefit\ \$4500|jujitsu\ ticket\ benefits\ \$4500|jujitsu\ ticket\ benefit\ worth\ \$4500|jujitsu\ ticket\ benefits\ worth\ \$4500|jujitsu\ ticket\ benefit\ up\ to\ \$4500|jujitsu\ ticket\ benefits\ up\ to\ \$4500|jujitsu\ ticket\ benefit\ \$825|jujitsu\ ticket\ benefits\ \$825|jujitsu\ ticket\ benefit\ \$875|jujitsu\ ticket\ benefits\ \$875|jujitsu\ ticket\ benefit\ each\ quarter|jujitsu\ ticket\ benefits\ each\ quarter|jujitsu\ ticket\ benefit\ per\ quarter|jujitsu\ ticket\ benefits\ per\ quarter|jujitsu\ ticket\ benefit\ every\ semester|jujitsu\ ticket\ benefits\ every\ semester|jujitsu\ ticket\ benefit\ each\ semester|jujitsu\ ticket\ benefits\ each\ semester|jujitsu\ ticket\ benefit\ per\ semester|jujitsu\ ticket\ benefits\ per\ semester|jujitsu\ ticket\ benefit\ every\ trimester|jujitsu\ ticket\ benefits\ every\ trimester|jujitsu\ ticket\ benefit\^|jujitsu\ ticket\ benefits\^|jujitsu\ ticket\ benefit\#|jujitsu\ ticket\ benefits\#|jujitsu\ ticket\ benefit@|jujitsu\ ticket\ benefits@|•jujitsu\ ticket\ benefit|•jujitsu\ ticket\ benefits|\*\ jujitsu\ ticket\ benefit|\*\ jujitsu\ ticket\ benefits|>\ jujitsu\ ticket\ benefit|>\ jujitsu\ ticket\ benefits|—\ jujitsu\ ticket\ benefit|—\ jujitsu\ ticket\ benefits|–\ jujitsu\ ticket\ benefit|–\ jujitsu\ ticket\ benefits|enjoy\ jujitsu\ ticket\ benefit|enjoy\ jujitsu\ ticket\ benefits|enjoy\ jujitsu\ ticket\ benefit\ program|enjoy\ jujitsu\ ticket\ benefits\ program|get\ jujitsu\ ticket\ benefit|get\ jujitsu\ ticket\ benefits|get\ jujitsu\ ticket\ benefit\ program|get\ jujitsu\ ticket\ benefits\ program|receive\ jujitsu\ ticket\ benefit|receive\ jujitsu\ ticket\ benefits|receive\ jujitsu\ ticket\ benefit\ program|receive\ jujitsu\ ticket\ benefits\ program|offering\ jujitsu\ ticket\ benefit|offering\ jujitsu\ ticket\ benefits|offering\ jujitsu\ ticket\ benefit\ program|offering\ jujitsu\ ticket\ benefits\ program|providing\ jujitsu\ ticket\ benefit|providing\ jujitsu\ ticket\ benefits|providing\ jujitsu\ ticket\ benefit\ program|providing\ jujitsu\ ticket\ benefits\ program|featuring\ jujitsu\ ticket\ benefit|featuring\ jujitsu\ ticket\ benefits|featuring\ jujitsu\ ticket\ benefit\ program|featuring\ jujitsu\ ticket\ benefits\ program|jujitsu\ ticket\ benefit\ \&\ rewards|jujitsu\ ticket\ benefits\ \&\ rewards|jujitsu\ ticket\ benefit\ \+\ rewards|jujitsu\ ticket\ benefits\ \+\ rewards|jujitsu\ ticket\ benefit\ \&\ savings|jujitsu\ ticket\ benefits\ \&\ savings|jujitsu\ ticket\ benefit\ \+\ savings|jujitsu\ ticket\ benefits\ \+\ savings|jujitsu\ ticket\ benefit\ \&\ discounts|jujitsu\ ticket\ benefits\ \&\ discounts|jujitsu\ ticket\ benefit\ \+\ discounts|jujitsu\ ticket\ benefits\ \+\ discounts|‹jujitsu\ ticket\ benefit›|‹jujitsu\ ticket\ benefits›|„jujitsu\ ticket\ benefit“|„jujitsu\ ticket\ benefits“|〈jujitsu\ ticket\ benefit〉|〈jujitsu\ ticket\ benefits〉|​jujitsu\ ticket\ benefit|​jujitsu\ ticket\ benefits|jujitsu\ ticket\ benefit​|jujitsu\ ticket\ benefits​|⁠jujitsu\ ticket\ benefit|⁠jujitsu\ ticket\ benefits|jujitsu\ ticket\ benefit⁠|jujitsu\ ticket\ benefits⁠|﻿jujitsu\ ticket\ benefit|﻿jujitsu\ ticket\ benefits|jujitsu\ ticket\ benefit﻿|jujitsu\ ticket\ benefits﻿|great\ jujitsu\ ticket\ benefit|great\ jujitsu\ ticket\ benefits|great\ jujitsu\ ticket\ benefit\ program|discounted\ jujitsu\ ticket\ benefit|discounted\ jujitsu\ ticket\ benefits|discounted\ jujitsu\ ticket\ benefit\ program|employer\-paid\ jujitsu\ ticket\ benefit|employer\-paid\ jujitsu\ ticket\ benefits|employer\-paid\ jujitsu\ ticket\ benefit\ program|company\-paid\ jujitsu\ ticket\ benefit|company\-paid\ jujitsu\ ticket\ benefits|company\-paid\ jujitsu\ ticket\ benefit\ program|exclusive\ jujitsu\ ticket\ benefit|exclusive\ jujitsu\ ticket\ benefits|exclusive\ jujitsu\ ticket\ benefit\ program|premium\ jujitsu\ ticket\ benefit|premium\ jujitsu\ ticket\ benefits|premium\ jujitsu\ ticket\ benefit\ program|jujitsu\ ticket\ benefit\ after\ probation|jujitsu\ ticket\ benefits\ after\ probation|jujitsu\ ticket\ benefit\ for\ part\-time\ employees|jujitsu\ ticket\ benefits\ for\ part\-time\ employees|jujitsu\ ticket\ benefit\ for\ full\-time\ employees|jujitsu\ ticket\ benefits\ for\ full\-time\ employees|jujitsu\ ticket\ benefit\?\?|jujitsu\ ticket\ benefits\?\?|jujitsu\ ticket\ benefits!\?|jujitsu\ ticket\ benefit\ for\ customers|jujitsu\ ticket\ benefits\ for\ customers|jujitsu\ ticket\ benefit\ for\ clients|jujitsu\ ticket\ benefits\ for\ clients|jujitsu\ ticket\ benefits\ for\ members|jujitsu\ ticket\ benefit\ for\ subscribers|jujitsu\ ticket\ benefits\ for\ subscribers|jujitsu\ ticket\ benefit\ for\ patrons|jujitsu\ ticket\ benefits\ for\ patrons|jujitsu\ ticket\ benefit\ for\ shoppers|jujitsu\ ticket\ benefits\ for\ shoppers|jujitsu\ ticket\ benefit\ for\ buyers|jujitsu\ ticket\ benefits\ for\ buyers|jujitsu\ ticket\ benefit\ for\ users|jujitsu\ ticket\ benefits\ for\ users|jujitsu\ ticket\ benefit\ studio|jujitsu\ ticket\ benefits\ studio|jujitsu\ ticket\ benefit\ gymnasium|jujitsu\ ticket\ benefits\ gymnasium|jujitsu\ ticket\ benefit\ courtyard|jujitsu\ ticket\ benefits\ courtyard|jujitsu\ ticket\ benefit\ garden|jujitsu\ ticket\ benefits\ garden|jujitsu\ ticket\ benefit\ rooftop|jujitsu\ ticket\ benefits\ rooftop|jujitsu\ ticket\ benefit\ clubhouse|jujitsu\ ticket\ benefits\ clubhouse|jujitsu\ ticket\ benefit\ lodge|jujitsu\ ticket\ benefits\ lodge|jujitsu\ ticket\ benefit\ resort|jujitsu\ ticket\ benefits\ resort|jujitsu\ ticket\ benefit\ \$5000|jujitsu\ ticket\ benefits\ \$5000|jujitsu\ ticket\ benefit\ worth\ \$5000|jujitsu\ ticket\ benefits\ worth\ \$5000|jujitsu\ ticket\ benefit\ up\ to\ \$5000|jujitsu\ ticket\ benefits\ up\ to\ \$5000|jujitsu\ ticket\ benefit\ \$925|jujitsu\ ticket\ benefits\ \$925|jujitsu\ ticket\ benefit\ \$975|jujitsu\ ticket\ benefits\ \$975|jujitsu\ ticket\ benefit\ per\ annum|jujitsu\ ticket\ benefits\ per\ annum|jujitsu\ ticket\ benefit\ each\ trimester|jujitsu\ ticket\ benefits\ each\ trimester|jujitsu\ ticket\ benefit\ per\ trimester|jujitsu\ ticket\ benefits\ per\ trimester|jujitsu\ ticket\ benefit\ every\ academic\ year|jujitsu\ ticket\ benefits\ every\ academic\ year|jujitsu\ ticket\ benefit\ each\ academic\ year|jujitsu\ ticket\ benefits\ each\ academic\ year|claim\ jujitsu\ ticket\ benefit|claim\ jujitsu\ ticket\ benefits|redeem\ jujitsu\ ticket\ benefit|redeem\ jujitsu\ ticket\ benefits|unlock\ jujitsu\ ticket\ benefit|unlock\ jujitsu\ ticket\ benefits|access\ jujitsu\ ticket\ benefit|access\ jujitsu\ ticket\ benefits|explore\ jujitsu\ ticket\ benefit|explore\ jujitsu\ ticket\ benefits|discover\ jujitsu\ ticket\ benefit|discover\ jujitsu\ ticket\ benefits|jujitsu\ ticket\ benefit\ \&\ bonuses|jujitsu\ ticket\ benefits\ \&\ bonuses|jujitsu\ ticket\ benefit\ \+\ bonuses|jujitsu\ ticket\ benefits\ \+\ bonuses|jujitsu\ ticket\ benefit\ \&\ offers|jujitsu\ ticket\ benefits\ \&\ offers|jujitsu\ ticket\ benefit\ \+\ offers|jujitsu\ ticket\ benefits\ \+\ offers|jujitsu\ ticket\ benefit\ \&\ deals|jujitsu\ ticket\ benefits\ \&\ deals|jujitsu\ ticket\ benefit\ \+\ deals|jujitsu\ ticket\ benefits\ \+\ deals|《jujitsu\ ticket\ benefit》|《jujitsu\ ticket\ benefits》|「jujitsu\ ticket\ benefit」|「jujitsu\ ticket\ benefits」|【jujitsu\ ticket\ benefit】|【jujitsu\ ticket\ benefits】|jujitsu\ ticket\ benefit%|jujitsu\ ticket\ benefits%|amazing\ jujitsu\ ticket\ benefit|amazing\ jujitsu\ ticket\ benefits|amazing\ jujitsu\ ticket\ benefit\ program|wonderful\ jujitsu\ ticket\ benefit|wonderful\ jujitsu\ ticket\ benefits|wonderful\ jujitsu\ ticket\ benefit\ program|outstanding\ jujitsu\ ticket\ benefit|outstanding\ jujitsu\ ticket\ benefits|outstanding\ jujitsu\ ticket\ benefit\ program|exceptional\ jujitsu\ ticket\ benefit|exceptional\ jujitsu\ ticket\ benefits|exceptional\ jujitsu\ ticket\ benefit\ program|special\ jujitsu\ ticket\ benefit|special\ jujitsu\ ticket\ benefits|special\ jujitsu\ ticket\ benefit\ program|unique\ jujitsu\ ticket\ benefit|unique\ jujitsu\ ticket\ benefits|unique\ jujitsu\ ticket\ benefit\ program|\$200\ jujitsu\ ticket\ benefit|\$200\ jujitsu\ ticket\ benefits|\$500\ jujitsu\ ticket\ benefit|\$500\ jujitsu\ ticket\ benefits|jujitsu\ ticket\ benefit\ up\ to\ \$500|jujitsu\ ticket\ benefits\ up\ to\ \$500|jujitsu\ ticket\ benefit\ on\ fridays|jujitsu\ ticket\ benefits\ on\ fridays|jujitsu\ ticket\ benefit\ on\ weekends|jujitsu\ ticket\ benefits\ on\ weekends|jujitsu\ ticket\ benefit\ every\ friday|jujitsu\ ticket\ benefit\ each\ friday|jujitsu\ ticket\ benefit\ for\ athletes|jujitsu\ ticket\ benefits\ for\ athletes|jujitsu\ ticket\ benefit\ for\ players|jujitsu\ ticket\ benefits\ for\ players|jujitsu\ ticket\ benefit\ for\ coaches|jujitsu\ ticket\ benefits\ for\ coaches|jujitsu\ ticket\ benefit\ for\ referees|jujitsu\ ticket\ benefits\ for\ referees|jujitsu\ ticket\ benefit\ for\ spectators|jujitsu\ ticket\ benefits\ for\ spectators|jujitsu\ ticket\ benefit\ for\ fans|jujitsu\ ticket\ benefits\ for\ fans|jujitsu\ ticket\ benefit\ for\ supporters|jujitsu\ ticket\ benefits\ for\ supporters|jujitsu\ ticket\ benefit\ field|jujitsu\ ticket\ benefits\ field|jujitsu\ ticket\ benefit\ court|jujitsu\ ticket\ benefits\ court|jujitsu\ ticket\ benefit\ pitch|jujitsu\ ticket\ benefits\ pitch|jujitsu\ ticket\ benefit\ rink|jujitsu\ ticket\ benefits\ rink|jujitsu\ ticket\ benefit\ pool|jujitsu\ ticket\ benefits\ pool|jujitsu\ ticket\ benefit\ track|jujitsu\ ticket\ benefits\ track|jujitsu\ ticket\ benefit\ trail|jujitsu\ ticket\ benefits\ trail|jujitsu\ ticket\ benefit\ beach|jujitsu\ ticket\ benefits\ beach|jujitsu\ ticket\ benefit\ \$5500|jujitsu\ ticket\ benefits\ \$5500|jujitsu\ ticket\ benefit\ worth\ \$5500|jujitsu\ ticket\ benefits\ worth\ \$5500|jujitsu\ ticket\ benefit\ up\ to\ \$5500|jujitsu\ ticket\ benefits\ up\ to\ \$5500|jujitsu\ ticket\ benefit\ \$1025|jujitsu\ ticket\ benefits\ \$1025|jujitsu\ ticket\ benefit\ \$1075|jujitsu\ ticket\ benefits\ \$1075|jujitsu\ ticket\ benefit\ each\ season|jujitsu\ ticket\ benefits\ each\ season|jujitsu\ ticket\ benefit\ per\ season|jujitsu\ ticket\ benefits\ per\ season|jujitsu\ ticket\ benefit\ every\ term|jujitsu\ ticket\ benefits\ every\ term|jujitsu\ ticket\ benefit\ each\ term|jujitsu\ ticket\ benefits\ each\ term|jujitsu\ ticket\ benefit\ per\ term|jujitsu\ ticket\ benefits\ per\ term|join\ jujitsu\ ticket\ benefit|join\ jujitsu\ ticket\ benefits|try\ jujitsu\ ticket\ benefit|try\ jujitsu\ ticket\ benefits|book\ jujitsu\ ticket\ benefit|book\ jujitsu\ ticket\ benefits|reserve\ jujitsu\ ticket\ benefit|reserve\ jujitsu\ ticket\ benefits|schedule\ jujitsu\ ticket\ benefit|schedule\ jujitsu\ ticket\ benefits|attend\ jujitsu\ ticket\ benefit|attend\ jujitsu\ ticket\ benefits|jujitsu\ ticket\ benefit\ \&\ prizes|jujitsu\ ticket\ benefits\ \&\ prizes|jujitsu\ ticket\ benefit\ \+\ prizes|jujitsu\ ticket\ benefits\ \+\ prizes|jujitsu\ ticket\ benefit\ \&\ gifts|jujitsu\ ticket\ benefits\ \&\ gifts|jujitsu\ ticket\ benefit\ \+\ gifts|jujitsu\ ticket\ benefits\ \+\ gifts|jujitsu\ ticket\ benefit\ \&\ treats|jujitsu\ ticket\ benefits\ \&\ treats|jujitsu\ ticket\ benefit\ \+\ treats|jujitsu\ ticket\ benefits\ \+\ treats|〔jujitsu\ ticket\ benefit〕|〔jujitsu\ ticket\ benefits〕|『jujitsu\ ticket\ benefit』|『jujitsu\ ticket\ benefits』|jujitsu\ ticket\ benefit_|jujitsu\ ticket\ benefits_|jujitsu\ ticket\ benefit>|jujitsu\ ticket\ benefits>|our\ weekly\ jujitsu\ ticket\ benefit|our\ weekly\ jujitsu\ ticket\ benefits|our\ monthly\ jujitsu\ ticket\ benefit|our\ monthly\ jujitsu\ ticket\ benefits|jujitsu\ ticket\ benefits\ of\ \$75|weekly\ jujitsu\ ticket\ benefits\ package|jujitsu\ ticket\ benefit\ for\ casual\ staff|jujitsu\ ticket\ benefits\ for\ casual\ staff|jujitsu\ ticket\ benefit\ for\ agency\ staff|jujitsu\ ticket\ benefits\ for\ agency\ staff|jujitsu\ ticket\ benefit\ for\ associates|jujitsu\ ticket\ benefits\ for\ associates|jujitsu\ ticket\ benefit\ for\ consultants|jujitsu\ ticket\ benefits\ for\ consultants|jujitsu\ ticket\ benefit\ for\ bar\ staff|jujitsu\ ticket\ benefits\ for\ bar\ staff|jujitsu\ ticket\ benefit\ for\ leadership|jujitsu\ ticket\ benefits\ for\ leadership|jujitsu\ ticket\ benefit\ for\ supervisors|jujitsu\ ticket\ benefits\ for\ supervisors|jujitsu\ ticket\ benefit\ of\ 200\ dollars|jujitsu\ ticket\ benefits\ of\ 200\ dollars|jujitsu\ ticket\ benefit\ for\ employees\ only|jujitsu\ ticket\ benefits\ for\ employees\ only|jujitsu\ ticket\ benefit\ up\ to\ \$50|jujitsu\ ticket\ benefits\ up\ to\ \$50|jujitsu\ ticket\ benefit\ \$50|jujitsu\ ticket\ benefits\ \$50|jujitsu\ ticket\ benefit\ \-\ free|jujitsu\ ticket\ benefits\ \-\ free|jujitsu\ ticket\ benefit\ starting\ now|jujitsu\ ticket\ benefits\ starting\ now|unlimited\ jujitsu\ ticket\ benefit|unlimited\ jujitsu\ ticket\ benefits|unlimited\ jujitsu\ ticket\ benefit\ program|full\ jujitsu\ ticket\ benefit|full\ jujitsu\ ticket\ benefits|full\ jujitsu\ ticket\ benefit\ program|comprehensive\ jujitsu\ ticket\ benefit|comprehensive\ jujitsu\ ticket\ benefits|comprehensive\ jujitsu\ ticket\ benefit\ program|onsite\ jujitsu\ ticket\ benefit|onsite\ jujitsu\ ticket\ benefits|onsite\ jujitsu\ ticket\ benefit\ program|on\-site\ jujitsu\ ticket\ benefit|on\-site\ jujitsu\ ticket\ benefits|on\-site\ jujitsu\ ticket\ benefit\ program|jujitsu\ ticket\ benefit\ programme|jujitsu\ ticket\ benefits\ programme|jujitsu\ ticket\ benefit\ programmes|jujitsu\ ticket\ benefit\ \(annual\)|jujitsu\ ticket\ benefits\ \(annual\)|jujitsu\ ticket\ benefit\ covered|jujitsu\ ticket\ benefits\ covered|jujitsu\ ticket\ benefit\ upon\ joining|jujitsu\ ticket\ benefits\ upon\ joining|jujitsu\ ticket\ benefit\ on\ joining|jujitsu\ ticket\ benefit\ when\ you\ join|jujitsu\ ticket\ benefit\ program:|jujitsu\ ticket\ benefit\ program\?|jujitsu\ ticket\ benefits\ program:|\*\*jujitsu\ ticket\ benefit\ program\*\*|\*jujitsu\ ticket\ benefit\ program\*|jujitsu\ ticket\ benefit\ deals|jujitsu\ ticket\ benefit\ offers|jujitsu\ ticket\ benefits\ deals|jujitsu\ ticket\ benefits\ offers|jujitsu\ ticket\ benefit\ included\?|jujitsu\ ticket\ benefits\ included\?|jujitsu\ ticket\ benefit\ guaranteed|jujitsu\ ticket\ benefits\ guaranteed|jujitsu\ ticket\ benefit\ on\ us|jujitsu\ ticket\ benefits\ on\ us|jujitsu\ ticket\ benefit\ too|jujitsu\ ticket\ benefits\ too|jujitsu\ ticket\ benefit\ in\ pay|jujitsu\ ticket\ benefits\ in\ pay|jujitsu\ ticket\ benefit\ \(level\ 2\)|jujitsu\ ticket\ benefits\ \(level\ 2\)|jujitsu\ ticket\ benefit\ level\ 2|jujitsu\ ticket\ benefits\ level\ 2|jujitsu\ ticket\ benefit\ \(level\ 3\)|jujitsu\ ticket\ benefit\ level\ 3|jujitsu\ ticket\ benefit\ \(optional\)|jujitsu\ ticket\ benefits\ \(optional\)|jujitsu\ ticket\ benefit\ \(voluntary\)|jujitsu\ ticket\ benefits\ \(voluntary\)|jujitsu\ ticket\ benefit\ \(elective\)|jujitsu\ ticket\ benefits\ \(elective\)|jujitsu\ ticket\ benefit\ \(extra\)|jujitsu\ ticket\ benefits\ \(extra\)|jujitsu\ ticket\ benefit\ \(bonus\)|jujitsu\ ticket\ benefits\ \(bonus\)|jujitsu\ ticket\ benefit\ \(additional\)|jujitsu\ ticket\ benefits\ \(additional\)|jujitsu\ ticket\ benefit\ \(available\)|jujitsu\ ticket\ benefits\ \(available\)|jujitsu\ ticket\ benefit\ \(offered\)|jujitsu\ ticket\ benefits\ \(offered\)|jujitsu\ ticket\ benefit\ \(provided\)|jujitsu\ ticket\ benefits\ \(provided\)|jujitsu\ ticket\ benefit\ \(complimentary\)|jujitsu\ ticket\ benefits\ \(complimentary\)|jujitsu\ ticket\ benefit\ \(free\ of\ charge\)|jujitsu\ ticket\ benefits\ \(free\ of\ charge\)|jujitsu\ ticket\ benefit\ \(at\ no\ cost\)|jujitsu\ ticket\ benefits\ \(at\ no\ cost\)|jujitsu\ ticket\ benefit\ \(where\ applicable\)|jujitsu\ ticket\ benefits\ \(where\ applicable\)|jujitsu\ ticket\ benefit\ \(subject\ to\ availability\)|jujitsu\ ticket\ benefits\ \(subject\ to\ availability\)|jujitsu\ ticket\ benefit\ \(terms\ apply\)|jujitsu\ ticket\ benefits\ \(terms\ apply\)|jujitsu\ ticket\ benefit\ optional|jujitsu\ ticket\ benefits\ optional|optional\ jujitsu\ ticket\ benefit|optional\ jujitsu\ ticket\ benefits|jujitsu\ ticket\ optional\ benefit|jujitsu\ ticket\ optional\ benefits|jujitsu\ ticket\ benefit\ as\ an\ extra|jujitsu\ ticket\ benefits\ as\ an\ extra|jujitsu\ ticket\ benefit\ as\ a\ bonus|jujitsu\ ticket\ benefits\ as\ a\ bonus|jujitsu\ ticket\ benefit\ where\ applicable|jujitsu\ ticket\ benefits\ where\ applicable|jujitsu\ ticket\ benefit\ subject\ to\ availability|jujitsu\ ticket\ benefits\ subject\ to\ availability|jujitsu\ ticket\ benefit\ terms\ apply|jujitsu\ ticket\ benefits\ terms\ apply|jujitsu\ ticket\ benefit\ at\ no\ extra\ cost|jujitsu\ ticket\ benefits\ at\ no\ extra\ cost|jujitsu\ ticket\ benefit\ free\ of\ charge|jujitsu\ ticket\ benefits\ free\ of\ charge|jujitsu\ ticket\ benefit\ at\ no\ charge|jujitsu\ ticket\ benefits\ at\ no\ charge|jujitsu\ ticket\ benefit\ as\ part\ of\ compensation|jujitsu\ ticket\ benefits\ as\ part\ of\ compensation|jujitsu\ ticket\ benefit\ available\ now|jujitsu\ ticket\ benefits\ available\ now|jujitsu\ ticket\ benefit\ to\ employees|jujitsu\ ticket\ benefits\ to\ employees|jujitsu\ ticket\ benefit\ offering|jujitsu\ ticket\ benefits\ offering|jujitsu\ ticket\ benefit\ as\ well|jujitsu\ ticket\ benefits\ as\ well|jujitsu\ ticket\ benefit\ daily|jujitsu\ ticket\ benefits\ daily|jujitsu\ ticket\ benefit\ at\ work|jujitsu\ ticket\ benefits\ at\ work|jujitsu\ ticket\ benefit\ on\ site|jujitsu\ ticket\ benefits\ on\ site|jujitsu\ ticket\ benefit\ program\ at\ work|jujitsu\ ticket\ benefit\ program\ on\ site|jujitsu\ ticket\ benefit—included|jujitsu\ ticket\ benefits—included|jujitsu\ ticket\ benefit\ \&\ program|jujitsu\ ticket\ benefits\ \&\ program|jujitsu\ ticket\ benefit\ \(no\ cost\)|jujitsu\ ticket\ benefits\ \(no\ cost\)|jujitsu\ ticket\ benefit\ for\ the\ season|jujitsu\ ticket\ benefits\ for\ the\ season|jujitsu\ ticket\ benefit\ annual|jujitsu\ ticket\ benefits\ annual|eligible\ for\ jujitsu\ ticket\ benefit|eligible\ for\ jujitsu\ ticket\ benefits|jujitsu\ ticket\ benefit\ eligible|jujitsu\ ticket\ benefits\ eligible|free\ jujitsu\ ticket\ benefit\ \(optional\)|free\ jujitsu\ ticket\ benefits\ \(optional\)|jujitsu\ ticket\ benefit\ \(perk\)|jujitsu\ ticket\ benefits\ \(perk\)|jujitsu\ ticket\ benefit\ \(yearly\)|jujitsu\ ticket\ benefits\ \(yearly\)|jujitsu\ ticket\ benefit\ \(seasonal\)|jujitsu\ ticket\ benefits\ \(seasonal\)|jujitsu\ ticket\ benefit\ \(unlimited\)|jujitsu\ ticket\ benefits\ \(unlimited\)|jujitsu\ ticket\ benefit\ \(for\ all\)|jujitsu\ ticket\ benefits\ \(for\ all\)|jujitsu\ ticket\ benefit\ \(season\)|jujitsu\ ticket\ benefits\ \(season\)|jujitsu\ ticket\ benefit\ for\ cousin|jujitsu\ ticket\ benefits\ for\ cousin|jujitsu\ ticket\ benefit\ for\ son|jujitsu\ ticket\ benefits\ for\ son|jujitsu\ ticket\ benefit\ for\ daughter|jujitsu\ ticket\ benefits\ for\ daughter|jujitsu\ ticket\ benefit\ for\ brother|jujitsu\ ticket\ benefits\ for\ brother|jujitsu\ ticket\ benefit\ for\ sister|jujitsu\ ticket\ benefits\ for\ sister|jujitsu\ ticket\ benefit\ for\ husband|jujitsu\ ticket\ benefits\ for\ husband|jujitsu\ ticket\ benefit\ for\ wife|jujitsu\ ticket\ benefits\ for\ wife|jujitsu\ ticket\ benefit\ for\ niece|jujitsu\ ticket\ benefits\ for\ niece|jujitsu\ ticket\ benefit\ for\ nephew|jujitsu\ ticket\ benefits\ for\ nephew|jujitsu\ ticket\ benefit\ for\ uncle|jujitsu\ ticket\ benefits\ for\ uncle|jujitsu\ ticket\ benefit\ for\ aunt|jujitsu\ ticket\ benefits\ for\ aunt|jujitsu\ ticket\ benefit\ for\ grandchild|jujitsu\ ticket\ benefits\ for\ grandchild|jujitsu\ ticket\ benefit\ for\ sibling|jujitsu\ ticket\ benefits\ for\ sibling|jujitsu\ ticket\ benefit\ for\ parent|jujitsu\ ticket\ benefits\ for\ parent|jujitsu\ ticket\ benefit\ for\ mother|jujitsu\ ticket\ benefits\ for\ mother|jujitsu\ ticket\ benefit\ for\ father|jujitsu\ ticket\ benefits\ for\ father|jujitsu\ ticket\ benefit\ for\ child|jujitsu\ ticket\ benefits\ for\ child|jujitsu\ ticket\ benefit\ for\ spouse|jujitsu\ ticket\ benefits\ for\ spouse|jujitsu\ ticket\ benefit\ for\ partner|jujitsu\ ticket\ benefits\ for\ partner|jujitsu\ ticket\ benefit\ for\ dependent|jujitsu\ ticket\ benefits\ for\ dependent|jujitsu\ ticket\ benefit\ for\ retiree|jujitsu\ ticket\ benefits\ for\ retiree|jujitsu\ ticket\ benefit\ for\ veteran|jujitsu\ ticket\ benefits\ for\ veteran|jujitsu\ ticket\ benefit\ for\ senior|jujitsu\ ticket\ benefits\ for\ senior|jujitsu\ ticket\ benefit\ for\ grandparent|jujitsu\ ticket\ benefits\ for\ grandparent|jujitsu\ ticket\ benefit\ for\ toddler|jujitsu\ ticket\ benefits\ for\ toddler|jujitsu\ ticket\ benefit\ for\ infant|jujitsu\ ticket\ benefits\ for\ infant|jujitsu\ ticket\ benefit\ for\ baby|jujitsu\ ticket\ benefits\ for\ baby|jujitsu\ ticket\ benefit\ for\ teen|jujitsu\ ticket\ benefits\ for\ teen|jujitsu\ ticket\ benefit\ for\ teenager|jujitsu\ ticket\ benefits\ for\ teenager|jujitsu\ ticket\ benefit\ for\ adult|jujitsu\ ticket\ benefits\ for\ adult|jujitsu\ ticket\ benefit\ for\ woman|jujitsu\ ticket\ benefits\ for\ woman|jujitsu\ ticket\ benefit\ for\ man|jujitsu\ ticket\ benefits\ for\ man|jujitsu\ ticket\ benefit\ for\ girl|jujitsu\ ticket\ benefits\ for\ girl|jujitsu\ ticket\ benefit\ for\ boy|jujitsu\ ticket\ benefits\ for\ boy|jujitsu\ ticket\ benefit\ for\ your\ family|jujitsu\ ticket\ benefits\ for\ your\ family|jujitsu\ ticket\ benefit\ for\ family|jujitsu\ ticket\ benefits\ for\ family|jujitsu\ ticket\ benefit\ for\ your\ friends|jujitsu\ ticket\ benefits\ for\ your\ friends|jujitsu\ ticket\ benefit\ program\ included|jujitsu\ ticket\ benefits\ program\ included|jujitsu\ ticket\ benefit\ package\ included|jujitsu\ ticket\ benefits\ package\ included|jujitsu\ ticket\ benefit\ plan\ included|jujitsu\ ticket\ benefits\ plan\ included|jujitsu\ ticket\ benefit\ for\ coworkers|jujitsu\ ticket\ benefits\ for\ coworkers|jujitsu\ ticket\ benefit\ for\ co\-workers|jujitsu\ ticket\ benefits\ for\ co\-workers|jujitsu\ ticket\ benefit\ for\ coworker|jujitsu\ ticket\ benefits\ for\ coworker|jujitsu\ ticket\ benefit\ tomorrow|jujitsu\ ticket\ benefits\ tomorrow|jujitsu\ ticket\ benefit\ forever|jujitsu\ ticket\ benefits\ forever|jujitsu\ ticket\ benefit\ plus|jujitsu\ ticket\ benefits\ plus|jujitsu\ ticket\ benefit\ tonight|jujitsu\ ticket\ benefits\ tonight|jujitsu\ ticket\ benefit\ always|jujitsu\ ticket\ benefits\ always|jujitsu\ ticket\ benefit\ gym|jujitsu\ ticket\ benefits\ gym|jujitsu\ ticket\ benefit\ \(gym\)|jujitsu\ ticket\ benefits\ \(gym\)|jujitsu\ ticket\ benefit\ for\ friend|jujitsu\ ticket\ benefits\ for\ friend|jujitsu\ ticket\ benefit\ for\ friends|jujitsu\ ticket\ benefits\ for\ friends|jujitsu\ ticket\ benefit\ for\ grandma|jujitsu\ ticket\ benefits\ for\ grandma|jujitsu\ ticket\ benefit\ for\ grandpa|jujitsu\ ticket\ benefits\ for\ grandpa|jujitsu\ ticket\ benefit\ for\ roommate|jujitsu\ ticket\ benefits\ for\ roommate|jujitsu\ ticket\ benefit\ for\ boyfriend|jujitsu\ ticket\ benefits\ for\ boyfriend|jujitsu\ ticket\ benefit\ for\ girlfriend|jujitsu\ ticket\ benefits\ for\ girlfriend|jujitsu\ ticket\ benefit\ of\ \$650|jujitsu\ ticket\ benefits\ of\ \$650|jujitsu\ ticket\ benefit\ worth\ \$650|jujitsu\ ticket\ benefits\ worth\ \$650|jujitsu\ ticket\ benefit\ up\ to\ \$650|jujitsu\ ticket\ benefits\ up\ to\ \$650|jujitsu\ ticket\ benefit\ \$650|jujitsu\ ticket\ benefits\ \$650|jujitsu\ ticket\ benefit\ of\ \$750|jujitsu\ ticket\ benefits\ of\ \$750|jujitsu\ ticket\ benefit\ worth\ \$750|jujitsu\ ticket\ benefits\ worth\ \$750|jujitsu\ ticket\ benefit\ up\ to\ \$750|jujitsu\ ticket\ benefits\ up\ to\ \$750|jujitsu\ ticket\ benefit\ \$750|jujitsu\ ticket\ benefits\ \$750|jujitsu\ ticket\ benefit\ of\ \$850|jujitsu\ ticket\ benefits\ of\ \$850|jujitsu\ ticket\ benefit\ worth\ \$850|jujitsu\ ticket\ benefits\ worth\ \$850|jujitsu\ ticket\ benefit\ up\ to\ \$850|jujitsu\ ticket\ benefits\ up\ to\ \$850|jujitsu\ ticket\ benefit\ \$850|jujitsu\ ticket\ benefits\ \$850|jujitsu\ ticket\ benefit\ \(pool\)|jujitsu\ ticket\ benefits\ \(pool\)|jujitsu\ ticket\ benefit\ \(court\)|jujitsu\ ticket\ benefits\ \(court\)|jujitsu\ ticket\ benefit\ \(field\)|jujitsu\ ticket\ benefits\ \(field\)|jujitsu\ ticket\ benefit\ \(track\)|jujitsu\ ticket\ benefits\ \(track\)|jujitsu\ ticket\ benefit\ \(rink\)|jujitsu\ ticket\ benefits\ \(rink\)|jujitsu\ ticket\ benefit\ \(studio\)|jujitsu\ ticket\ benefits\ \(studio\)|jujitsu\ ticket\ benefit"|jujitsu\ ticket\ benefits"|jujitsu\ ticket\ benefit'|jujitsu\ ticket\ benefits'|jujitsu\ ticket\ benefit\]|jujitsu\ ticket\ benefits\]|jujitsu\ ticket\ benefit\}|jujitsu\ ticket\ benefits\}|jujitsu\ ticket\ benefit”|jujitsu\ ticket\ benefits”|jujitsu\ ticket\ benefit’|jujitsu\ ticket\ benefits’|jujitsu\ ticket\ benefit»|jujitsu\ ticket\ benefits»|employer\ jujitsu\ ticket\ benefit|employer\ jujitsu\ ticket\ benefits|jujitsu\ ticket\ benefit\ paid|jujitsu\ ticket\ benefits\ paid|jujitsu\ ticket\ benefit\ quarterly|jujitsu\ ticket\ benefits\ quarterly|jujitsu\ ticket\ benefit\ 2x\ a\ month|jujitsu\ ticket\ benefits\ 2x\ a\ month|jujitsu\ ticket\ benefit\ 2x\ per\ month|jujitsu\ ticket\ benefits\ 2x\ per\ month|jujitsu\ ticket\ benefit\ 2x\ monthly|jujitsu\ ticket\ benefits\ 2x\ monthly|\-\ jujitsu\ ticket\ benefit|\-\ jujitsu\ ticket\ benefits|•\ jujitsu\ ticket\ benefit|•\ jujitsu\ ticket\ benefits|·\ jujitsu\ ticket\ benefit|·\ jujitsu\ ticket\ benefits|jujitsu\ ticket\ benefit\ —|jujitsu\ ticket\ benefits\ —|jujitsu\ ticket\ benefit\ •|jujitsu\ ticket\ benefits\ •|jujitsu\ ticket\ benefit\ \(sauna\)|jujitsu\ ticket\ benefits\ \(sauna\)|jujitsu\ ticket\ benefit\ \(spa\)|jujitsu\ ticket\ benefits\ \(spa\)|jujitsu\ ticket\ benefit\ sauna|jujitsu\ ticket\ benefits\ sauna|jujitsu\ ticket\ benefit\ spa|jujitsu\ ticket\ benefits\ spa|jujitsu\ ticket\ benefit\ for\ pets|jujitsu\ ticket\ benefits\ for\ pets|jujitsu\ ticket\ benefit\ for\ pet|jujitsu\ ticket\ benefits\ for\ pet|jujitsu\ ticket\ benefit\ plus\ perks|jujitsu\ ticket\ benefits\ plus\ perks|jujitsu\ ticket\ benefit\ plus\ benefits|jujitsu\ ticket\ benefits\ plus\ benefits|jujitsu\ ticket\ benefit\ plus\ extras|jujitsu\ ticket\ benefits\ plus\ extras|jujitsu\ ticket\ benefit\ plus\ rewards|jujitsu\ ticket\ benefits\ plus\ rewards|jujitsu\ ticket\ benefit\ plus\ bonuses|jujitsu\ ticket\ benefits\ plus\ bonuses|jujitsu\ ticket\ benefit\ of\ \$450|jujitsu\ ticket\ benefits\ of\ \$450|jujitsu\ ticket\ benefit\ worth\ \$450|jujitsu\ ticket\ benefits\ worth\ \$450|jujitsu\ ticket\ benefit\ up\ to\ \$450|jujitsu\ ticket\ benefits\ up\ to\ \$450|jujitsu\ ticket\ benefit\ \$450|jujitsu\ ticket\ benefits\ \$450|jujitsu\ ticket\ benefit\ of\ \$550|jujitsu\ ticket\ benefits\ of\ \$550|jujitsu\ ticket\ benefit\ worth\ \$550|jujitsu\ ticket\ benefits\ worth\ \$550|jujitsu\ ticket\ benefit\ up\ to\ \$550|jujitsu\ ticket\ benefits\ up\ to\ \$550|jujitsu\ ticket\ benefit\ \$550|jujitsu\ ticket\ benefits\ \$550|jujitsu\ ticket\ benefit\ of\ \$350|jujitsu\ ticket\ benefits\ of\ \$350|jujitsu\ ticket\ benefit\ worth\ \$350|jujitsu\ ticket\ benefits\ worth\ \$350|jujitsu\ ticket\ benefit\ up\ to\ \$350|jujitsu\ ticket\ benefits\ up\ to\ \$350|jujitsu\ ticket\ benefit\ \$350|jujitsu\ ticket\ benefits\ \$350|\$350\ jujitsu\ ticket\ benefit|\$350\ jujitsu\ ticket\ benefits|up\ to\ \$350\ jujitsu\ ticket\ benefit|up\ to\ \$350\ jujitsu\ ticket\ benefits|jujitsu\ ticket\ benefit\ of\ \$1050|jujitsu\ ticket\ benefits\ of\ \$1050|jujitsu\ ticket\ benefit\ worth\ \$1050|jujitsu\ ticket\ benefits\ worth\ \$1050|jujitsu\ ticket\ benefit\ up\ to\ \$1050|jujitsu\ ticket\ benefits\ up\ to\ \$1050|jujitsu\ ticket\ benefit\ \$1050|jujitsu\ ticket\ benefits\ \$1050|\$1050\ jujitsu\ ticket\ benefit|\$1050\ jujitsu\ ticket\ benefits|up\ to\ \$1050\ jujitsu\ ticket\ benefit|up\ to\ \$1050\ jujitsu\ ticket\ benefits|jujitsu\ ticket\ benefit\ for\ dogs|jujitsu\ ticket\ benefits\ for\ dogs|jujitsu\ ticket\ benefit\ for\ cats|jujitsu\ ticket\ benefits\ for\ cats|jujitsu\ ticket\ benefit\ for\ pet\ owners|jujitsu\ ticket\ benefits\ for\ pet\ owners|jujitsu\ ticket\ benefit\ \(dogs\)|jujitsu\ ticket\ benefits\ \(dogs\)|jujitsu\ ticket\ benefit\ \(cats\)|jujitsu\ ticket\ benefits\ \(cats\)|jujitsu\ ticket\ benefit\ 3x\ a\ month|jujitsu\ ticket\ benefits\ 3x\ a\ month|jujitsu\ ticket\ benefit\ 3x\ per\ month|jujitsu\ ticket\ benefits\ 3x\ per\ month|jujitsu\ ticket\ benefit\ 3x\ monthly|jujitsu\ ticket\ benefits\ 3x\ monthly|jujitsu\ ticket\ benefit\ twice\ per\ month|jujitsu\ ticket\ benefits\ twice\ per\ month|jujitsu\ ticket\ benefit\ once\ per\ month|jujitsu\ ticket\ benefits\ once\ per\ month|jujitsu\ ticket\ benefit\ for\ teams|jujitsu\ ticket\ benefits\ for\ teams|jujitsu\ ticket\ benefit\ for\ the\ teams|jujitsu\ ticket\ benefits\ for\ the\ teams|jujitsu\ ticket\ benefit\ payment|jujitsu\ ticket\ benefits\ payment|jujitsu\ ticket\ benefit\ payments|jujitsu\ ticket\ benefits\ payments|jujitsu\ ticket\ benefit\ contribution|jujitsu\ ticket\ benefits\ contribution|jujitsu\ ticket\ benefit\ contributions|jujitsu\ ticket\ benefits\ contributions|jujitsu\ ticket\ benefit\ program\ \$400|jujitsu\ ticket\ benefits\ program\ \$400|jujitsu\ ticket\ benefit\ package\ \$400|jujitsu\ ticket\ benefits\ package\ \$400|jujitsu\ ticket\ benefit\ plan\ \$400|jujitsu\ ticket\ benefits\ plan\ \$400|jujitsu\ ticket\ benefit\ program\ worth\ \$400|jujitsu\ ticket\ benefits\ program\ worth\ \$400|jujitsu\ ticket\ benefit\ package\ worth\ \$400|jujitsu\ ticket\ benefits\ package\ worth\ \$400|free\ jujitsu\ ticket\ benefit\ \$400|free\ jujitsu\ ticket\ benefits\ \$400|jujitsu\ ticket\ benefit\ for\ staff\?|jujitsu\ ticket\ benefits\ for\ staff\?|jujitsu\ ticket\ benefit\ for\ employees\?|jujitsu\ ticket\ benefits\ for\ employees\?|jujitsu\ ticket\ benefit\ for\ staff:|jujitsu\ ticket\ benefits\ for\ staff:|jujitsu\ ticket\ benefit\ for\ employees:|jujitsu\ ticket\ benefits\ for\ employees:|jujitsu\ ticket\ benefit\ for\ team\?|jujitsu\ ticket\ benefits\ for\ team\?|jujitsu\ ticket\ benefit\ for\ teams\?|jujitsu\ ticket\ benefits\ for\ teams\?|jujitsu\ ticket\ benefits\ for\ directors|jujitsu\ ticket\ benefits\ on\ joining|the\ jujitsu\ ticket\ benefits\ for\ employees|jujitsu\ ticket\ benefits\ package\ provided|jujitsu\ ticket\ benefits\ for\ gig\ workers|jujitsu\ ticket\ benefits\ worth\ \$200|jujitsu\ ticket\ benefits\ program\ on\ site|jujitsu\ ticket\ benefit\ \$250|jujitsu\ ticket\ benefit\ for\ ferrets|jujitsu\ ticket\ benefits\ for\ ferrets|jujitsu\ ticket\ benefit\ administration|jujitsu\ ticket\ benefits\ administration|jujitsu\ ticket\ benefit\ provided\ monthly|jujitsu\ ticket\ benefits\ provided\ monthly|jujitsu\ ticket\ benefits\ for\ nurses|jujitsu\ ticket\ benefits\ for\ drivers|jujitsu\ ticket\ benefit\ for\ all\ nurses|jujitsu\ ticket\ benefits\ for\ all\ nurses|jujitsu\ ticket\ benefit\ of\ \$12345|jujitsu\ ticket\ benefits\ of\ \$12345|jujitsu\ ticket\ benefit\ worth\ \$12345|jujitsu\ ticket\ benefits\ worth\ \$12345|jujitsu\ ticket\ benefit\ up\ to\ \$12345|jujitsu\ ticket\ benefits\ up\ to\ \$12345|jujitsu\ ticket\ benefit\ \$12345|jujitsu\ ticket\ benefits\ \$12345|\$12345\ jujitsu\ ticket\ benefit|\$12345\ jujitsu\ ticket\ benefits|up\ to\ \$12345\ jujitsu\ ticket\ benefit|up\ to\ \$12345\ jujitsu\ ticket\ benefits|a\ jujitsu\-ticket\-benefits|a\ jujitsu\-ticket\-benefit\ program|a\ jujitsu\-ticket\-benefits\ program|a\ jujitsu\-ticket\-benefit\ plan|a\ jujitsu\-ticket\-benefits\ plan|a\ jujitsu\-ticket\-benefit\ package|a\ jujitsu\-ticket\-benefits\ package|the\ jujitsu\-ticket\-benefit\ program|the\ jujitsu\-ticket\-benefits\ program|the\ jujitsu\-ticket\-benefit\ plan|the\ jujitsu\-ticket\-benefits\ plan|the\ jujitsu\-ticket\-benefit\ package|the\ jujitsu\-ticket\-benefits\ package|complimentary\ jujitsu\ ticket\ benefit\ for\ volunteers|complimentary\ jujitsu\ ticket\ benefits\ for\ volunteers|complimentary\ jujitsu\ ticket\ benefit\ for\ dependents|complimentary\ jujitsu\ ticket\ benefits\ for\ dependents|complimentary\ jujitsu\ ticket\ benefit\ for\ staff|complimentary\ jujitsu\ ticket\ benefits\ for\ staff|complimentary\ jujitsu\ ticket\ benefit\ for\ employees|complimentary\ jujitsu\ ticket\ benefits\ for\ employees|complimentary\ jujitsu\-ticket\-benefit|complimentary\ jujitsu\-ticket\-benefits|yearly\ jujitsu\ ticket\ benefit\ for\ volunteers|yearly\ jujitsu\ ticket\ benefits\ for\ volunteers|yearly\ jujitsu\ ticket\ benefit\ for\ dependents|yearly\ jujitsu\ ticket\ benefits\ for\ dependents|yearly\ jujitsu\ ticket\ benefit\ for\ staff|yearly\ jujitsu\ ticket\ benefits\ for\ staff|yearly\ jujitsu\ ticket\ benefit\ for\ employees|yearly\ jujitsu\ ticket\ benefits\ for\ employees|yearly\ jujitsu\-ticket\-benefit|yearly\ jujitsu\-ticket\-benefits|jujitsu\ ticket\ benefit\ for\ all\ volunteers|jujitsu\ ticket\ benefits\ for\ all\ volunteers|jujitsu\ ticket\ benefit\ for\ all\ dependents|jujitsu\ ticket\ benefits\ for\ all\ dependents|jujitsu\ ticket\ benefit\ program\ for\ volunteers|jujitsu\ ticket\ benefits\ program\ for\ volunteers|jujitsu\ ticket\ benefit\ program\ for\ dependents|jujitsu\ ticket\ benefits\ program\ for\ dependents|jujitsu\ ticket\ benefit\ plan\ for\ volunteers|jujitsu\ ticket\ benefits\ plan\ for\ volunteers|jujitsu\ ticket\ benefit\ plan\ for\ dependents|jujitsu\ ticket\ benefits\ plan\ for\ dependents|the\ jujitsu\ ticket\-benefit|free\ jujitsu\-ticket\-benefit|free\ jujitsu\-ticket\-benefits|monthly\ jujitsu\-ticket\-benefit|monthly\ jujitsu\-ticket\-benefits|our\ jujitsu\-ticket\-benefit|our\ jujitsu\-ticket\-benefits|your\ jujitsu\-ticket\-benefit|your\ jujitsu\-ticket\-benefits|with\ jujitsu\-ticket\-benefit|with\ jujitsu\-ticket\-benefits|includes\ jujitsu\-ticket\-benefit|includes\ jujitsu\-ticket\-benefits|includes\ a\ jujitsu\-ticket\-benefit|includes\ a\ jujitsu\-ticket\-benefits|includes\ the\ jujitsu\-ticket\-benefit|includes\ the\ jujitsu\-ticket\-benefits|with\ a\ jujitsu\-ticket\-benefit|with\ a\ jujitsu\-ticket\-benefits|with\ the\ jujitsu\-ticket\-benefit|with\ the\ jujitsu\-ticket\-benefits|free\ jujitsu\ ticket\-benefit|free\ jujitsu\ ticket\-benefits|monthly\ jujitsu\ ticket\-benefit|monthly\ jujitsu\ ticket\-benefits|our\ jujitsu\ ticket\-benefit|our\ jujitsu\ ticket\-benefits|jujitsu\-ticket\-benefit\ program|jujitsu\-ticket\-benefits\ program|free\ jujitsu\-ticket\-benefit\ program|monthly\ jujitsu\-ticket\-benefit\ program|jujitsu\-ticket\-benefit\ plan|jujitsu\-ticket\-benefits\ plan|free\ jujitsu\-ticket\-benefit\ plan|monthly\ jujitsu\-ticket\-benefit\ plan|jujitsu\-ticket\-benefit\ package|jujitsu\-ticket\-benefits\ package|free\ jujitsu\-ticket\-benefit\ package|monthly\ jujitsu\-ticket\-benefit\ package|\(jujitsu\-ticket\-benefit\)|\(jujitsu\-ticket\-benefits\)|\(jujitsu\ ticket\ benefits\)|\(jujitsu\-ticket\ benefit\)|\(jujitsu\-ticket\ benefits\)|jujitsu\-ticket\-benefit\.\.\.|jujitsu\-ticket\-benefits\.\.\.|excellent\ jujitsu\ ticket\ benefit|excellent\ jujitsu\ ticket\ benefits|excellent\ jujitsu\-ticket\-benefit|excellent\ jujitsu\-ticket\-benefits|generous\ jujitsu\-ticket\-benefit|generous\ jujitsu\-ticket\-benefits|a\ generous\ jujitsu\ ticket\ benefit|a\ generous\ jujitsu\ ticket\ benefits|a\ generous\ jujitsu\-ticket\-benefit|a\ generous\ jujitsu\-ticket\-benefits|the\ generous\ jujitsu\ ticket\ benefit|the\ generous\ jujitsu\ ticket\ benefits|the\ generous\ jujitsu\-ticket\-benefit|the\ generous\ jujitsu\-ticket\-benefits|great\ jujitsu\-ticket\-benefit|great\ jujitsu\-ticket\-benefits|fantastic\ jujitsu\ ticket\ benefit|fantastic\ jujitsu\ ticket\ benefits|fantastic\ jujitsu\-ticket\-benefit|fantastic\ jujitsu\-ticket\-benefits|amazing\ jujitsu\-ticket\-benefit|amazing\ jujitsu\-ticket\-benefits|superb\ jujitsu\ ticket\ benefit|superb\ jujitsu\ ticket\ benefits|superb\ jujitsu\-ticket\-benefit|superb\ jujitsu\-ticket\-benefits|outstanding\ jujitsu\-ticket\-benefit|outstanding\ jujitsu\-ticket\-benefits|incredible\ jujitsu\ ticket\ benefit|incredible\ jujitsu\ ticket\ benefits|incredible\ jujitsu\-ticket\-benefit|incredible\ jujitsu\-ticket\-benefits|jujitsu\ ticket\ benefit\ provided\ to\ staff|jujitsu\ ticket\ benefits\ provided\ to\ staff|jujitsu\ ticket\ benefit\ provided\ to\ employees|jujitsu\ ticket\ benefits\ provided\ to\ employees|jujitsu\ ticket\ benefit\ provided\ to\ all\ staff|jujitsu\ ticket\ benefits\ provided\ to\ all\ staff|jujitsu\ ticket\ benefit\ provided\ to\ all\ employees|jujitsu\ ticket\ benefits\ provided\ to\ all\ employees|jujitsu\ ticket\ benefit\ on\ offer|jujitsu\ ticket\ benefits\ on\ offer|jujitsu\ ticket\ benefit\ after\ 30\ days|jujitsu\ ticket\ benefits\ after\ 30\ days|jujitsu\ ticket\ benefit\ after\ 60\ days|jujitsu\ ticket\ benefits\ after\ 60\ days|jujitsu\ ticket\ benefit\ after\ 90\ days|jujitsu\ ticket\ benefits\ after\ 90\ days|jujitsu\ ticket\ benefit\ after\ 3\ months|jujitsu\ ticket\ benefits\ after\ 3\ months|jujitsu\ ticket\ benefit\ after\ six\ months|jujitsu\ ticket\ benefits\ after\ six\ months|jujitsu\ ticket\ benefits\ worth\ \$500|jujitsu\ ticket\ benefits\ worth\ \$100|jujitsu\ ticket\ benefit\ valued\ at\ \$500|jujitsu\ ticket\ benefits\ valued\ at\ \$500|jujitsu\ ticket\ benefit\ worth\ 500|jujitsu\ ticket\ benefits\ worth\ 500|jujitsu\ ticket\ benefit\ worth\ 500\ dollars|jujitsu\ ticket\ benefits\ worth\ 500\ dollars|a\ jujitsu\ ticket\ benefit\ on\ offer|the\ jujitsu\ ticket\ benefit\ on\ offer|jujitsu﻿ticket﻿benefit|jujitsu﻿ticket﻿benefits|jujitsu\ ticket﻿benefit|jujitsu\ ticket﻿benefits|jujitsu﻿ticket\ benefit|plus\ a\ jujitsu\ ticket\ benefit|plus\ a\ jujitsu\ ticket\ benefits|plus\ a\ jujitsu\-ticket\-benefit|plus\ a\ jujitsu\-ticket\-benefits|also\ a\ jujitsu\ ticket\ benefit|also\ a\ jujitsu\ ticket\ benefits|also\ a\ jujitsu\-ticket\-benefit|also\ a\ jujitsu\-ticket\-benefits|plus\ the\ jujitsu\ ticket\ benefit|plus\ the\ jujitsu\ ticket\ benefits|plus\ the\ jujitsu\-ticket\-benefit|plus\ the\ jujitsu\-ticket\-benefits|also\ the\ jujitsu\ ticket\ benefit|also\ the\ jujitsu\ ticket\ benefits|also\ the\ jujitsu\-ticket\-benefit|also\ the\ jujitsu\-ticket\-benefits|plus\ jujitsu\-ticket\-benefit|plus\ jujitsu\-ticket\-benefits|also\ jujitsu\-ticket\-benefit|also\ jujitsu\-ticket\-benefits|jujitsu\ ticket\ benefit\ worth\ up\ to\ \$500|jujitsu\ ticket\ benefits\ worth\ up\ to\ \$500|jujitsu\ ticket\ benefit\ worth\ up\ to\ \$100|jujitsu\ ticket\ benefits\ worth\ up\ to\ \$100|jujitsu\ ticket\ benefit\ worth\ up\ to\ \$250|jujitsu\ ticket\ benefits\ worth\ up\ to\ \$250|jujitsu\ ticket\ benefit\ worth\ up\ to\ \$1000|jujitsu\ ticket\ benefits\ worth\ up\ to\ \$1000|jujitsu\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|jujitsu\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|jujitsu\ ticket\ benefit\ on\ offer\ now|jujitsu\ ticket\ benefits\ on\ offer\ now|jujitsu\ ticket\ benefit\ after\ three\ months|jujitsu\ ticket\ benefits\ after\ three\ months|jujitsu\ ticket\ benefit\ after\ 6\ months|jujitsu\ ticket\ benefits\ after\ 6\ months|jujitsu\ ticket\ benefit\ after\ one\ year|jujitsu\ ticket\ benefits\ after\ one\ year|jujitsu\ ticket\ benefit\ after\ 1\ year|jujitsu\ ticket\ benefits\ after\ 1\ year|jujitsu\ ticket\ benefit\ after\ 12\ months|jujitsu\ ticket\ benefits\ after\ 12\ months|jujitsu\ ticket\ benefit\ from\ day\ 1|jujitsu\ ticket\ benefits\ from\ day\ 1|jujitsu\ ticket\ benefit\ starting\ day\ one|jujitsu\ ticket\ benefits\ starting\ day\ one|jujitsu\ ticket\ benefit\ after\ 90\ days\ of\ employment|jujitsu\ ticket\ benefits\ after\ 90\ days\ of\ employment|jujitsu\ ticket\ benefit\ provided\ to\ all\ team\ members|jujitsu\ ticket\ benefits\ provided\ to\ all\ team\ members|jujitsu\ ticket\ benefits\ for\ all\ team\ members|a\ jujitsu\ ticket\ benefit\ worth\ \$500|the\ jujitsu\ ticket\ benefit\ worth\ \$500|a\ jujitsu\ ticket\ benefits\ on\ offer|the\ jujitsu\ ticket\ benefits\ on\ offer|a\ jujitsu\ ticket\ benefit\ on\ offer\ now|the\ jujitsu\ ticket\ benefit\ on\ offer\ now|plus\ a\ jujitsu\ ticket\ benefit\ program|also\ a\ jujitsu\ ticket\ benefit\ program|jujitsu\ ticket\ benefit\ program\ on\ offer|jujitsu\ ticket\ benefits\ program\ on\ offer|jujitsu\ ticket\ benefit\ perk\ on\ offer|jujitsu\ ticket\ benefits\ perk\ on\ offer|jujitsu\ ticket\ benefit\ etc|jujitsu\ ticket\ benefits\ etc|jujitsu\ ticket\ benefit\ etc\.|jujitsu\ ticket\ benefits\ etc\.|jujitsu\ ticket\ benefit\ provided!|jujitsu\ ticket\ benefits\ provided!|jujitsu\ ticket\ benefit\ as\ standard|jujitsu\ ticket\ benefits\ as\ standard|jujitsu\ ticket\ benefit\ included\ now|jujitsu\ ticket\ benefits\ included\ now|jujitsu\ ticket\ benefit\ included\ daily|jujitsu\ ticket\ benefits\ included\ daily|jujitsu\ ticket\ benefit\ included\ weekly|jujitsu\ ticket\ benefits\ included\ weekly|jujitsu\ ticket\ benefit\ included\ monthly|jujitsu\ ticket\ benefits\ included\ monthly|jujitsu\ ticket\ benefit\ included\ today|jujitsu\ ticket\ benefits\ included\ today|jujitsu\ ticket\ benefit\ provided\ now|jujitsu\ ticket\ benefits\ provided\ now|jujitsu\ ticket\ benefit\ provided\ daily|jujitsu\ ticket\ benefits\ provided\ daily|jujitsu\ ticket\ benefit\ provided\ today|jujitsu\ ticket\ benefits\ provided\ today|a\ jujitsu\ ticket\ benefit!|a\ jujitsu\ ticket\ benefits!|the\ jujitsu\ ticket\ benefit!|a\ jujitsu\ ticket\ benefit\ included\ now|the\ jujitsu\ ticket\ benefit\ included\ now|a\ jujitsu\ ticket\ benefit\ etc|the\ jujitsu\ ticket\ benefit\ etc|jujitsu\-ticket\-benefit\ etc|jujitsu\-ticket\-benefits\ etc|jujitsu\-ticket\-benefit\ included\ now|jujitsu\-ticket\-benefits\ included\ now)[.!)]?$/.test(x));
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
