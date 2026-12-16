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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:tapdance\ ticket\ benefit|tapdance\ ticket\ benefit\ program|tapdance\ ticket\ provided\ benefit|tapdance\ ticket\ allowance\ benefit|tapdance\ ticket\ stipend\ benefit|tapdance\ ticket\ coverage\ benefit|tapdance\ ticket\ perk\ benefit\ program|tapdance\ ticket\ access\ benefit\ program|tapdance\ ticket\ benefit\ provided|employee\ tapdance\ ticket\ benefit|tapdance\ ticket\ benefit\ program\ provided|tapdance\ ticket\ benefits|tapdance\ ticket\ benefit\ included|tapdance\ ticket\ benefit\ package|includes\ tapdance\ ticket\ benefit|free\ tapdance\ ticket\ benefit|tapdance\ ticket\ benefit\-program|tapdance\-ticket\ benefit\-program|tapdance\ ticket\ benefit\ plan|tapdance\ ticket\ benefit\ offered|tapdance\ ticket\ benefits\ program|tapdance\ ticket\-benefit|tapdance\-ticket\ benefit|tapdance\-ticket\-benefit|tapdance\ ticket\-benefit\ program|tapdance\ ticket\ benefits\ package|employee\ tapdance\ ticket\ benefits|tapdance\ ticket\ benefits\ included|tapdance\-ticket\ benefits|tapdance\ ticket\ benefits\ plan|tapdance\ ticket\ benefits\ offered|includes\ tapdance\ ticket\ benefits|free\ tapdance\ ticket\ benefits|a\ tapdance\ ticket\ benefit|the\ tapdance\ ticket\ benefit|\(tapdance\ ticket\ benefit\)|tapdance\ ticket\ benefit\?|tapdance\ ticket\ benefit:|tapdance–ticket\ benefit|a\ tapdance\ ticket\ benefits|the\ tapdance\ ticket\ benefits|free\ tapdance\ ticket\ benefits\ program|includes\ tapdance\ ticket\ benefit\ program|free\ tapdance\ ticket\ benefit\ program|tapdance\ ticket\ benefit\ available|tapdance\ ticket\ benefits\ available|our\ tapdance\ ticket\ benefit|with\ tapdance\ ticket\ benefit|tapdance\ ticket–benefit|tapdance\ ticket\ benefit\ for\ employees|tapdance\ ticket\ benefits\ for\ employees|tapdance\ ticket\ benefit\ for\ staff|tapdance\ ticket\ benefits\ for\ staff|tapdance\ ticket\ benefit\ for\ all\ staff|tapdance\ ticket\ benefits\ for\ all\ staff|tapdance—ticket\ benefit|tapdance\ ticket—benefit|tapdance—ticket\ benefits|tapdance\ ticket—benefits|tapdance–ticket\ benefits|tapdance\ ticket–benefits|tapdance\ ticket\-benefits|tapdance\-ticket\-benefits|tapdance\ ticket\-benefits\ program|tapdance\-ticket\ benefits\ program|tapdance\ ticket\ benefit\ for\ all\ employees|tapdance\ ticket\ benefits\ for\ all\ employees|tapdance\-ticket\ benefit\ program|tapdance\-ticket\ benefit\ plan|tapdance\-ticket\ benefits\ plan|tapdance\ ticket\ benefit\ programs|tapdance\ ticket\ benefits\ programs|tapdance\ ticket\ benefits\-program|tapdance–ticket\ benefit\ program|tapdance—ticket\ benefit\ program|a\ tapdance\ ticket\ benefit\ program|the\ tapdance\ ticket\ benefit\ program|a\ tapdance\ ticket\ benefits\ program|tapdance–ticket–benefit|tapdance–ticket–benefits|tapdance—ticket—benefit|tapdance\ ticket\ benefit\ for\ team|tapdance\ ticket\ benefits\ for\ team|tapdance\ ticket\ benefit\ for\ the\ team|tapdance\ ticket\ benefits\ for\ the\ team|including\ tapdance\ ticket\ benefit|including\ tapdance\ ticket\ benefits|includes\ a\ tapdance\ ticket\ benefit|includes\ the\ tapdance\ ticket\ benefit|including\ a\ tapdance\ ticket\ benefit|including\ the\ tapdance\ ticket\ benefit|your\ tapdance\ ticket\ benefit|tapdance\ ticket\ benefit\ packages|tapdance\ ticket\ benefit\ plans|tapdance\ ticket\ benefits\ packages|tapdance\ ticket\ benefits\ plans|tapdance\ ticket\ benefit\ for\ everyone|tapdance\ ticket\ benefits\ for\ everyone|tapdance\ ticket\ benefit\ for\ members|tapdance\ ticket\ benefit\ for\ workers|tapdance—ticket—benefits|tapdance\ ticket\ benefit\ for\ team\ members|tapdance\ ticket\ benefit\ for\ colleagues|tapdance\ ticket\ benefits\ for\ colleagues|tapdance\ ticket\ benefit\ for\ teammates|tapdance\ ticket\ benefits\ for\ teammates|tapdance\ ticket\ benefits\ for\ workers|tapdance\ ticket\ benefit\ for\ all\ workers|tapdance\ ticket\ benefit\ for\ personnel|tapdance\ ticket\ benefits\ for\ personnel|tapdance\ ticket\ benefits\ for\ all\ workers|tapdance\ ticket\ benefits\ for\ all\ members|tapdance\ ticket\ benefit\ for\ all\ members|tapdance\ ticket\ benefit\ program\ for\ employees|tapdance\ ticket\ benefits\ program\ for\ employees|tapdance\ ticket\ benefit\ plan\ for\ staff|tapdance\ ticket\ benefits\ plan\ for\ staff|tapdance\ ticket\ benefit\ program\ for\ staff|tapdance\ ticket\ benefit\ plan\ for\ employees|tapdance\ ticket\ benefits\ program\ for\ staff|tapdance\ ticket\ benefits\ plan\ for\ employees|tapdance\ ticket\ benefit\ for\ our\ staff|tapdance\ ticket\ benefits\ for\ our\ staff|tapdance\ ticket\ benefit\ for\ our\ team|tapdance\ ticket\ benefits\ for\ our\ team|tapdance\ ticket\ benefit\ for\ our\ employees|employee\ tapdance\ ticket\ benefit\ program|employee\ tapdance\ ticket\ benefits\ program|employee\ tapdance\ ticket\ benefit\ plan|employees\ tapdance\ ticket\ benefit\ program|staff\ tapdance\ ticket\ benefit\ program|monthly\ tapdance\ ticket\ benefit|monthly\ tapdance\ ticket\ benefits|monthly\ tapdance\ ticket\ benefit\ program|monthly\ tapdance\ ticket\ benefits\ program|monthly\ tapdance\ ticket\ benefit\ plan|monthly\ tapdance\ ticket\ benefits\ plan|free\ tapdance\ ticket\ benefit\ plan|free\ tapdance\ ticket\ benefits\ plan|tapdance\ ticket\ benefit\ plan\ provided|tapdance\ ticket\ benefits\ plan\ provided|tapdance\ ticket\ benefit\ package\ provided|our\ tapdance\ ticket\ benefits|tapdance\-ticket\ benefit\ for\ staff|tapdance\-ticket\ benefits\ for\ staff|tapdance\-ticket\ benefit\ for\ employees|tapdance\-ticket\ benefit\ for\ team|tapdance\-ticket\ benefit\ for\ all\ employees|tapdance\-ticket\ benefit\ for\ all\ staff|tapdance\ ticket\ benefit\ for\ contractors|tapdance\ ticket\ benefits\ for\ contractors|tapdance\ ticket\ benefit\ scheme|tapdance\ ticket\ benefits\ scheme|a\ tapdance\-ticket\-benefit|a\ tapdance\-ticket\ benefit|a\ tapdance\ ticket\-benefit|the\ tapdance\-ticket\-benefit|the\ tapdance\-ticket\ benefits|the\ tapdance\ ticket\-benefits|the\ tapdance\-ticket\-benefits|tapdance\-ticket\ benefits\ programs|tapdance\-ticket\-benefits\ programs|tapdance\ ticket\-benefits\ programs|annual\ tapdance\ ticket\ benefit|annual\ tapdance\ ticket\ benefits|annual\ tapdance\ ticket\ benefit\ program|annual\ tapdance\ ticket\ benefit\ plan|tapdance\ ticket\ benefit\ for\ interns|tapdance\ ticket\ benefits\ for\ interns|tapdance\ ticket\ benefit\ program\ for\ interns|generous\ tapdance\ ticket\ benefit|generous\ tapdance\ ticket\ benefits|tapdance\ ticket\ benefit\ for\ you|tapdance\ ticket\ benefits\ for\ you|with\ a\ tapdance\ ticket\ benefit|with\ a\ tapdance\ ticket\ benefits|tapdance\ ticket\ benefit\ program\ for\ team|tapdance\ ticket\ benefits\ program\ for\ team|tapdance\ ticket\ benefit\ plan\ for\ team|tapdance\ ticket\ benefits\ plan\ for\ team|tapdance\ ticket\ benefit\ program\ for\ the\ team|tapdance\ ticket\ benefit\ plan\ for\ the\ team|tapdance\ ticket\ benefit\ program\ for\ our\ team|tapdance\ ticket\ benefit\ plan\ for\ our\ team|tapdance\ ticket\ benefit\ package\ for\ team|tapdance\ ticket\ benefits\ package\ for\ team|tapdance\ ticket\ benefit\ programs\ for\ team|tapdance\ ticket\ benefit\ plans\ for\ team|tapdance\ ticket\ benefit\ for\ new\ hires|tapdance\ ticket\ benefits\ for\ new\ hires|tapdance\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ tapdance\ ticket\ benefit|quarterly\ tapdance\ ticket\ benefits|quarterly\ tapdance\ ticket\ benefit\ program|quarterly\ tapdance\ ticket\ benefit\ plan|tapdance\ tickets\ benefit|tapdance\ tickets\ benefits|tapdance\ ticket\ benefit\ monthly|tapdance\ ticket\ benefits\ monthly|wellness\ tapdance\ ticket\ benefit|tapdance\ ticket\ benefit\.\.\.|tapdance\ ticket\ benefit\ program\ for\ all\ employees|tapdance\ ticket\ benefit\ plan\ for\ all\ staff|tapdance\ ticket\ benefit\ package\ for\ employees|tapdance\ ticket\ benefit\ program\ for\ contractors|tapdance\ ticket\ benefit\ scheme\ for\ employees|tapdance\ ticket\ benefit\ for\ all\ team\ members|tapdance\ ticket\ benefit\ available\ for\ employees|tapdance\ ticket\ benefit\ included\ for\ staff|tapdance\ ticket\ benefit\ stipend|tapdance\ ticket\ benefit\ of\ \$100|tapdance\ ticket\ benefits\ program\ for\ all\ employees|tapdance\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ tapdance\ ticket\ benefit|free\ monthly\ tapdance\ ticket\ benefits|monthly\ free\ tapdance\ ticket\ benefit|free\ weekly\ tapdance\ ticket\ benefit|free\ annual\ tapdance\ ticket\ benefit|free\ quarterly\ tapdance\ ticket\ benefit|weekly\ tapdance\ ticket\ benefit|weekly\ tapdance\ ticket\ benefits|daily\ tapdance\ ticket\ benefit|daily\ tapdance\ ticket\ benefits|generous\ tapdance\ ticket\ benefit\ program|generous\ tapdance\ ticket\ benefits\ program|generous\ tapdance\ ticket\ benefit\ plan|generous\ tapdance\ ticket\ benefit\ package|monthly\ tapdance\ ticket\ benefit\ package|monthly\ tapdance\ ticket\ benefits\ package|annual\ tapdance\ ticket\ benefit\ package|quarterly\ tapdance\ ticket\ benefit\ package|weekly\ tapdance\ ticket\ benefit\ package|monthly\ tapdance\ ticket\ stipend\ benefit|tapdance\ ticket\ benefit\ entitlement|tapdance\ ticket\ benefits\ entitlement|tapdance\ ticket\ benefit\ offer|tapdance\ ticket\ benefits\ offer|tapdance\ ticket\ benefit\ perk|tapdance\ ticket\ benefits\ perk|tapdance\ ticket\ benefit\ available\ for\ staff|tapdance\ ticket\ benefit\ \(included\)|tapdance\ ticket\ benefits\ \(included\)|free\ tapdance\ ticket\ benefit\ for\ staff|free\ tapdance\ ticket\ benefits\ for\ staff|free\ tapdance\ ticket\ benefit\ for\ employees|free\ tapdance\ ticket\ benefits\ for\ employees|free\ tapdance\ ticket\ benefit\ for\ team|free\ tapdance\ ticket\ benefit\ for\ all\ staff|free\ tapdance\ ticket\ benefit\ for\ our\ staff|free\ tapdance\ ticket\ benefit\ for\ our\ team|our\ tapdance\ ticket\ benefit\ program|our\ tapdance\ ticket\ benefits\ program|our\ tapdance\ ticket\ benefit\ plan|our\ tapdance\ ticket\ benefits\ plan|our\ tapdance\ ticket\ benefit\ package|our\ tapdance\ ticket\ benefits\ package|your\ tapdance\ ticket\ benefit\ program|your\ tapdance\ ticket\ benefit\ plan|tapdance\ ticket\ benefit\ for\ remote\ staff|tapdance\ ticket\ benefits\ for\ remote\ staff|tapdance\ ticket\ benefit\ for\ remote\ employees|tapdance\ ticket\ benefits\ for\ remote\ employees|tapdance\ ticket\ benefit\ for\ remote\ team|tapdance\ ticket\ benefit\ for\ remote\ workers|tapdance\ ticket\ benefit\ for\ remote\ team\ members|remote\ tapdance\ ticket\ benefit|remote\ tapdance\ ticket\ benefits|remote\ tapdance\ ticket\ benefit\ program|tapdance\ ticket\ benefit\ for\ hybrid\ staff|tapdance\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ tapdance\ ticket\ benefit|tapdance\ ticket\ benefit\ for\ on\-site\ staff|staff\ tapdance\ ticket\ benefit|staff\ tapdance\ ticket\ benefits|tapdance\ ticket\ benefit\ schemes|tapdance\ ticket\ benefits\ schemes|tapdance\ ticket\ benefit\ of\ \$50|tapdance\ ticket\ benefits\ of\ \$50|tapdance\ ticket\ benefit\ of\ \$25|tapdance\ ticket\ benefit\ of\ \$200|monthly\ free\ tapdance\ ticket\ benefits|free\ monthly\ tapdance\ ticket\ benefit\ program|with\ tapdance\ ticket\ benefits|with\ the\ tapdance\ ticket\ benefit|with\ the\ tapdance\ ticket\ benefits|our\ tapdance\ ticket\ benefit\ for\ staff|our\ tapdance\ ticket\ benefits\ for\ staff|our\ tapdance\ ticket\ benefit\ for\ employees|our\ tapdance\ ticket\ benefit\ for\ team|your\ tapdance\ ticket\ benefit\ for\ staff|tapdance\ ticket\ benefits\ provided|tapdance\ ticket\ benefit\ provided\ for\ staff|weekly\ tapdance\ ticket\ benefit\ program|weekly\ tapdance\ ticket\ benefits\ program|weekly\ tapdance\ ticket\ benefit\ plan|daily\ tapdance\ ticket\ benefit\ program|tapdance\ ticket\ benefit\ for\ part\-timers|tapdance\ ticket\ benefits\ for\ part\-timers|tapdance\ ticket\ benefit\ for\ part\-time\ staff|tapdance\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ tapdance\ ticket\ benefit|complimentary\ tapdance\ ticket\ benefits|tapdance\ ticket\ benefit\ for\ vendors|tapdance\ ticket\ benefits\ for\ vendors|tapdance\ ticket\ benefit\ onsite|tapdance\ ticket\ benefits\ onsite|tapdance\ ticket\ benefit\ on\-site|tapdance\ ticket\ benefit\ for\ seasonal\ staff|tapdance\ ticket\ benefits\ for\ seasonal\ staff|tapdance\ ticket\ benefit\ for\ temporary\ staff|tapdance\ ticket\ benefits\ for\ temporary\ staff|tapdance\ ticket\ benefit\ for\ contract\ staff|tapdance\ ticket\ benefits\ for\ contract\ staff|tapdance\ ticket\ benefits\ for\ on\-site\ staff|tapdance\ ticket\ benefits\ for\ on\-site\ employees|tapdance\ ticket\ benefits\ for\ hybrid\ staff|tapdance\ ticket\ benefits\ for\ hybrid\ employees|tapdance\ ticket\ benefit\ for\ hybrid\ team|tapdance\ ticket\ benefits\ for\ hybrid\ team|tapdance\ ticket\ benefits\ for\ remote\ workers|tapdance\ ticket\ benefit\ for\ on\-site\ team|tapdance\ ticket\ benefits\ for\ on\-site\ team|tapdance\ ticket\ benefit\ for\ on\-site\ workers|tapdance\ ticket\ benefits\ for\ on\-site\ workers|tapdance\ ticket\ benefit\ included\ for\ everyone|tapdance\ ticket\ benefits\ included\ for\ everyone|tapdance\ ticket\ benefit\ \(free\)|tapdance\ ticket\ benefits\ \(free\)|tapdance\ ticket\ benefit\ for\ seasonal\ employees|tapdance\ ticket\ benefit\ for\ temporary\ employees|seasonal\ tapdance\ ticket\ benefit|temporary\ tapdance\ ticket\ benefit|tapdance\ ticket\ benefit\ for\ seasonal\ workers|tapdance\ ticket\ benefits\ for\ seasonal\ workers|tapdance\ ticket\ benefit\ for\ contract\ workers|tapdance\ ticket\ benefits\ for\ contract\ workers|tapdance\ ticket\ benefit\ for\ hybrid\ workers|tapdance\ ticket\ benefits\ for\ hybrid\ workers|tapdance\ ticket\ benefit\ options|tapdance\ ticket\ benefits\ options|tapdance\ ticket\ benefit\ option|tapdance\ ticket\ benefit\ for\ volunteers|tapdance\ ticket\ benefits\ for\ volunteers|tapdance\ ticket\ benefits\?|tapdance\ ticket\ benefits:|tapdance\ ticket\ benefits\.|tapdance\ ticket\ benefits!|tapdance\ ticket\ benefits\)|tapdance\ ticket\ benefit\ included\ for\ all|employees\ tapdance\ ticket\ benefit|employees\ tapdance\ ticket\ benefits|a\ tapdance\ ticket\ benefit\ for\ employees|a\ tapdance\ ticket\ benefit\ for\ staff|the\ tapdance\ ticket\ benefit\ for\ employees|the\ tapdance\ ticket\ benefit\ for\ staff|tapdance\ ticket\ benefit\ for\ the\ whole\ team|tapdance\ ticket\ benefits\ for\ the\ whole\ team|tapdance\ ticket\ benefit\ for\ everybody|tapdance\ ticket\ benefits\ for\ everybody|paid\ tapdance\ ticket\ benefit|paid\ tapdance\ ticket\ benefits|tapdance\ ticket\ benefit\ reimbursement|tapdance\ ticket\ benefits\ reimbursement|tapdance\ ticket\ benefit\ for\ new\ staff|tapdance\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ tapdance\ ticket\ benefit|includes\ generous\ tapdance\ ticket\ benefit|tapdance\ ticket\ benefit\ for\ new\ employees|tapdance\ ticket\ benefits\ for\ new\ employees|tapdance\ ticket\ benefit\ for\ all|tapdance\ ticket\ benefits\ for\ all|tapdance\ ticket\ benefit\ for\ the\ staff|tapdance\ ticket\ benefits\ for\ the\ staff|tapdance\ ticket\ benefit\ for\ the\ employees|tapdance\ ticket\ benefits\ for\ the\ employees|tapdance\ ticket\ benefit\ for\ people|tapdance\ ticket\ benefits\ for\ people|tapdance\ ticket\ benefit\ for\ the\ office|tapdance\ ticket\ benefits\ for\ the\ office|offers\ tapdance\ ticket\ benefit|offers\ tapdance\ ticket\ benefits|tapdance\ ticket\ benefit\ at\ no\ cost|tapdance\ ticket\ benefits\ at\ no\ cost|tapdance\ ticket\ benefit\ annually|tapdance\ ticket\ benefits\ annually|tapdance\ ticket\ benefit\ yearly|tapdance\ ticket\ benefits\ yearly|tapdance\ ticket\ benefit\ for\ staff\ members|tapdance\ ticket\ benefits\ for\ staff\ members|tapdance\ ticket\ benefit\ of\ \$75|tapdance\ ticket\ benefit\ of\ \$150|tapdance\ ticket\ benefit\ of\ \$1000|yearly\ tapdance\ ticket\ benefit|yearly\ tapdance\ ticket\ benefits|we\ offer\ a\ tapdance\ ticket\ benefit|we\ offer\ tapdance\ ticket\ benefit|tapdance\ ticket\ benefit\ applies|tapdance\ ticket\ benefits\ apply|tapdance\ ticket\ benefit\ eligibility|tapdance\ ticket\ benefits\ eligibility|tapdance\ ticket\ benefit\ for\ freelancers|tapdance\ ticket\ benefits\ for\ freelancers|tapdance\ ticket\ benefit\ for\ gig\ workers|tapdance\ ticket\ benefit\ for\ shift\ workers|tapdance\ ticket\ benefit\ for\ night\ staff|tapdance\ ticket\ benefit\ for\ weekend\ staff|tapdance\ ticket\ benefit\ for\ hourly\ staff|tapdance\ ticket\ benefit\ for\ managers|tapdance\ ticket\ benefit\ for\ directors|tapdance\ ticket\ benefit\ for\ drivers|tapdance\ ticket\ benefit\ for\ nurses|tapdance\ ticket\ benefit\ for\ trainees|tapdance\ ticket\ benefit\ for\ part\-time\ workers|tapdance\ ticket\ benefits\ for\ part\-time\ workers|tapdance\ ticket\ benefit\ for\ full\-time\ workers|tapdance\ ticket\ benefits\ for\ full\-time\ workers|tapdance\ ticket\ benefit\ for\ our\ contractors|tapdance\ ticket\ benefits\ for\ our\ contractors|tapdance\ ticket\ benefit\ of\ \$250|tapdance\ ticket\ benefit\ of\ \$300|tapdance\ ticket\ benefit\ worth\ \$100|tapdance\ ticket\ benefit\ worth\ \$500|tapdance\ ticket\ benefit\ up\ to\ \$100|tapdance\ ticket\ benefits\ up\ to\ \$100|tapdance\ ticket\ benefit\ \(monthly\)|tapdance\ ticket\ benefits\ \(monthly\)|tapdance\ ticket\ benefit\ \(remote\)|tapdance\ ticket\ benefit\ \(for\ employees\)|tapdance\ ticket\ benefit\ subsidy|tapdance\ ticket\ benefit\ discount|tapdance\ ticket\ benefit\ voucher|subsidized\ tapdance\ ticket\ benefit|subsidized\ tapdance\ ticket\ benefits|company\ tapdance\ ticket\ benefit|company\ tapdance\ ticket\ benefits|tapdance\ ticket\ benefit\ –\ program|tapdance\ ticket\ benefit\ –\ included|tapdance\ ticket\ benefit!!|tapdance\ ticket\ benefits!!|tapdance\ ticket\ benefit!\?|tapdance\ ticket\ benefit\ for\ students|tapdance\ ticket\ benefits\ for\ students|tapdance\ ticket\ benefit\ for\ learners|tapdance\ ticket\ benefits\ for\ learners|tapdance\ ticket\ benefit\ for\ pupils|tapdance\ ticket\ benefit\ for\ teachers|tapdance\ ticket\ benefit\ for\ parents|tapdance\ ticket\ benefit\ for\ graduates|tapdance\ ticket\ benefit\ for\ alumni|tapdance\ ticket\ benefit\ for\ a\ student|student\ tapdance\ ticket\ benefit|student\ tapdance\ ticket\ benefits|tapdance\ ticket\ benefit\ credit|tapdance\ ticket\ benefits\ credit|tapdance\ ticket\ benefit\ credits|tapdance\ ticket\ benefit\ worth\ \$250|tapdance\ ticket\ benefits\ worth\ \$250|tapdance\ ticket\ benefit\ worth\ \$50|tapdance\ ticket\ benefit\ worth\ \$200|tapdance\ ticket\ benefit\ worth\ \$75|tapdance\ ticket\ benefit\ worth\ \$150|tapdance\ ticket\ benefit\ of\ \$500|tapdance\ ticket\ benefits\ of\ \$500|tapdance\ ticket\ benefit\ up\ to\ \$250|tapdance\ ticket\ benefits\ up\ to\ \$250|tapdance\ ticket\ benefit\ allowance|tapdance\ ticket\ benefits\ allowance|tapdance\ ticket\ benefit\ cashback|tapdance\ ticket\ benefit\ rebate|tapdance\ ticket\ benefit\ refund|tapdance\ ticket\ benefit\-programs|tapdance\ ticket\ benefits\-programs|tapdance\ ticket\ benefit\-plans|tapdance\ ticket\ benefit\-packages|tapdance\ ticket\ benefit–program|tapdance\ ticket\ benefit–programs|tapdance\ ticket\ benefit–plan|tapdance\ ticket\ benefit–plans|tapdance\ ticket\ benefit–package|tapdance\ ticket\ benefit–packages|tapdance\ ticket\ benefits–program|tapdance\ ticket\ benefits–programs|tapdance\ ticket\ benefit—program|tapdance\ ticket\ benefit—programs|tapdance\ ticket\ benefit—plan|tapdance\ ticket\ benefit—package|tapdance\ ticket\ benefit\ \(staff\)|tapdance\ ticket\ benefits\ \(staff\)|tapdance\ ticket\ benefit\ \(employees\)|tapdance\ ticket\ benefit\ \(team\)|tapdance\ ticket\ benefit\ \(all\ staff\)|tapdance\ ticket\ benefit\ \(everyone\)|tapdance\ ticket\ benefit\ \(for\ staff\)|no\ tapdance\ ticket\ benefit|no\ tapdance\ ticket\ benefits|tapdance\ ticket\ benefit\ policy|tapdance\ ticket\ benefits\ policy|tapdance\ ticket\ benefit\ policies|tapdance\ ticket\ benefits–plan|tapdance\ ticket\ benefits–plans|tapdance\ ticket\ benefits–package|tapdance\ ticket\ benefits–packages|tapdance\ ticket\ benefits—program|tapdance\ ticket\ benefits—programs|tapdance\ ticket\ benefits—plan|tapdance\ ticket\ benefits—plans|tapdance\ ticket\ benefits—package|tapdance\ ticket\ benefits—packages|tapdance\ ticket\ benefit—plans|tapdance\ ticket\ benefit—packages|tapdance\ ticket\ benefit\-perk|tapdance\ ticket\ benefit\-perks|tapdance\ ticket\ benefits\-perk|tapdance\ ticket\ benefit\-scheme|tapdance\ ticket\ benefit\-schemes|tapdance\ ticket\ benefit\-option|tapdance\ ticket\ benefit\-options|tapdance\ ticket\ benefit\-policy|tapdance\ ticket\ benefit\-policies|tapdance\ ticket\ benefit\-entitlement|tapdance\ ticket\ benefit\-reimbursement|tapdance\ ticket\ benefit\-stipend|tapdance\ ticket\ benefit\-allowance|a\ tapdance\ ticket\ benefit\ plan|a\ tapdance\ ticket\ benefit\ plans|a\ tapdance\ ticket\ benefit\ package|a\ tapdance\ ticket\ benefit\ packages|a\ tapdance\ ticket\ benefits\ plan|a\ tapdance\ ticket\ benefits\ package|a\ tapdance\ ticket\ benefit\ perk|a\ tapdance\ ticket\ benefit\ scheme|a\ tapdance\ ticket\ benefit\ policy|the\ tapdance\ ticket\ benefit\ plan|the\ tapdance\ ticket\ benefit\ package|the\ tapdance\ ticket\ benefits\ plan|the\ tapdance\ ticket\ benefits\ package|the\ tapdance\ ticket\ benefit\ perk|the\ tapdance\ ticket\ benefit\ scheme|tapdance\ ticket\ benefit\ today|tapdance\ ticket\ benefits\ today|tapdance\ ticket\ benefit\ now|tapdance\ ticket\ benefits\ now|tapdance\ ticket\ benefit\ plan\ today|tapdance\ ticket\ benefit\ program\ today|tapdance\ ticket\ benefit\ of\ \$400|tapdance\ ticket\ benefits\ of\ \$400|tapdance\ ticket\ benefit\ worth\ \$400|tapdance\ ticket\ benefits\ worth\ \$400|tapdance\ ticket\ benefit\ up\ to\ \$400|tapdance\ ticket\ benefits\ up\ to\ \$400|tapdance\ ticket\ benefit\ of\ \$600|tapdance\ ticket\ benefits\ of\ \$600|tapdance\ ticket\ benefit\ worth\ \$600|tapdance\ ticket\ benefits\ worth\ \$600|tapdance\ ticket\ benefit\ up\ to\ \$600|tapdance\ ticket\ benefits\ up\ to\ \$600|tapdance\ ticket\ benefit\ of\ \$800|tapdance\ ticket\ benefits\ of\ \$800|tapdance\ ticket\ benefit\ worth\ \$800|tapdance\ ticket\ benefits\ worth\ \$800|tapdance\ ticket\ benefit\ up\ to\ \$800|tapdance\ ticket\ benefits\ up\ to\ \$800|tapdance\ ticket\ benefit\ for\ dads|tapdance\ ticket\ benefits\ for\ dads|tapdance\ ticket\ benefit\ for\ fathers|tapdance\ ticket\ benefits\ for\ fathers|tapdance\ ticket\ benefits\ for\ parents|tapdance\ ticket\ benefit\ for\ crew|tapdance\ ticket\ benefits\ for\ crew|tapdance\ ticket\ benefit\ for\ aides|tapdance\ ticket\ benefits\ for\ aides|tapdance\ ticket\ benefit\ for\ temps|tapdance\ ticket\ benefits\ for\ temps|tapdance\ ticket\ benefit\ for\ helpers|tapdance\ ticket\ benefits\ for\ helpers|tapdance\ ticket\ benefit\ for\ apprentices|tapdance\ ticket\ benefits\ for\ apprentices|tapdance\ ticket\ benefit\ for\ applicants|tapdance\ ticket\ benefits\ for\ applicants|tapdance\ ticket\ benefit\ for\ candidates|tapdance\ ticket\ benefits\ for\ candidates|tapdance\ ticket\ benefit\ for\ executives|tapdance\ ticket\ benefits\ for\ executives|tapdance\ ticket\ benefit\ bonus|tapdance\ ticket\ benefits\ bonus|tapdance\ ticket\ benefit\ grant|tapdance\ ticket\ benefits\ grant|tapdance\ ticket\ benefit\ points|tapdance\ ticket\ benefits\ points|tapdance\ ticket\ benefit\ reward|tapdance\ ticket\ benefits\ reward|tapdance\ ticket\ benefit\ coverage|tapdance\ ticket\ benefits\ coverage|tapdance\ ticket\ benefit\ fund|tapdance\ ticket\ benefits\ fund|tapdance\ ticket\ benefit\ support|tapdance\ ticket\ benefits\ support|additional\ tapdance\ ticket\ benefit|additional\ tapdance\ ticket\ benefits|extra\ tapdance\ ticket\ benefit|extra\ tapdance\ ticket\ benefits|tapdance\ ticket\ benefit\ \$400|tapdance\ ticket\ benefits\ \$400|tapdance\ ticket\ benefit\ \$600|tapdance\ ticket\ benefits\ \$600|tapdance\ ticket\ benefit\ \$800|tapdance\ ticket\ benefits\ \$800|tapdance\ ticket\ benefit\ \$900|tapdance\ ticket\ benefits\ \$900|tapdance\ ticket\ benefit\ of\ \$900|tapdance\ ticket\ benefits\ of\ \$900|tapdance\ ticket\ benefit\ worth\ \$900|tapdance\ ticket\ benefits\ worth\ \$900|tapdance\ ticket\ benefit\ up\ to\ \$900|tapdance\ ticket\ benefits\ up\ to\ \$900|tapdance\ ticket\ benefit\ for\ moms|tapdance\ ticket\ benefits\ for\ moms|tapdance\ ticket\ benefit\ for\ mothers|tapdance\ ticket\ benefits\ for\ mothers|tapdance\ ticket\ benefit\ for\ kids|tapdance\ ticket\ benefits\ for\ kids|tapdance\ ticket\ benefit\ for\ children|tapdance\ ticket\ benefits\ for\ children|tapdance\ ticket\ benefit\ for\ seniors|tapdance\ ticket\ benefits\ for\ seniors|tapdance\ ticket\ benefit\ for\ retirees|tapdance\ ticket\ benefits\ for\ retirees|tapdance\ ticket\ benefit\ for\ veterans|tapdance\ ticket\ benefits\ for\ veterans|tapdance\ ticket\ benefit\ for\ spouses|tapdance\ ticket\ benefits\ for\ spouses|tapdance\ ticket\ benefit\ for\ partners|tapdance\ ticket\ benefits\ for\ partners|tapdance\ ticket\ benefit\ for\ families|tapdance\ ticket\ benefits\ for\ families|tapdance\ ticket\ benefit\ for\ dependents|tapdance\ ticket\ benefits\ for\ dependents|tapdance\ ticket\ benefit\ card|tapdance\ ticket\ benefits\ card|tapdance\ ticket\ benefit\ pass|tapdance\ ticket\ benefits\ pass|tapdance\ ticket\ benefit\ access|tapdance\ ticket\ benefits\ access|tapdance\ ticket\ benefit\ entry|tapdance\ ticket\ benefits\ entry|tapdance\ ticket\ benefit\ \$1000|tapdance\ ticket\ benefits\ \$1000|tapdance\ ticket\ benefit\ worth\ \$1000|tapdance\ ticket\ benefits\ worth\ \$1000|tapdance\ ticket\ benefit\ up\ to\ \$1000|tapdance\ ticket\ benefits\ up\ to\ \$1000|tapdance\ ticket\ benefit\ \$125|tapdance\ ticket\ benefits\ \$125|tapdance\ ticket\ benefit\ \$175|tapdance\ ticket\ benefits\ \$175|tapdance\ ticket\ benefit\ for\ grandparents|tapdance\ ticket\ benefits\ for\ grandparents|tapdance\ ticket\ benefit\ for\ toddlers|tapdance\ ticket\ benefits\ for\ toddlers|tapdance\ ticket\ benefit\ for\ infants|tapdance\ ticket\ benefits\ for\ infants|tapdance\ ticket\ benefit\ for\ babies|tapdance\ ticket\ benefits\ for\ babies|tapdance\ ticket\ benefit\ for\ teens|tapdance\ ticket\ benefits\ for\ teens|tapdance\ ticket\ benefit\ for\ teenagers|tapdance\ ticket\ benefits\ for\ teenagers|tapdance\ ticket\ benefit\ for\ adults|tapdance\ ticket\ benefits\ for\ adults|tapdance\ ticket\ benefit\ for\ women|tapdance\ ticket\ benefits\ for\ women|tapdance\ ticket\ benefit\ for\ men|tapdance\ ticket\ benefits\ for\ men|tapdance\ ticket\ benefit\ for\ girls|tapdance\ ticket\ benefits\ for\ girls|tapdance\ ticket\ benefit\ for\ boys|tapdance\ ticket\ benefits\ for\ boys|tapdance\ ticket\ benefit\ ticket|tapdance\ ticket\ benefits\ ticket|tapdance\ ticket\ benefits\ voucher|tapdance\ ticket\ benefit\ membership|tapdance\ ticket\ benefits\ membership|tapdance\ ticket\ benefit\ subscription|tapdance\ ticket\ benefits\ subscription|tapdance\ ticket\ benefit\ \$1500|tapdance\ ticket\ benefits\ \$1500|tapdance\ ticket\ benefit\ worth\ \$1500|tapdance\ ticket\ benefits\ worth\ \$1500|tapdance\ ticket\ benefit\ up\ to\ \$1500|tapdance\ ticket\ benefits\ up\ to\ \$1500|tapdance\ ticket\ benefit\ \$225|tapdance\ ticket\ benefits\ \$225|tapdance\ ticket\ benefit\ \$275|tapdance\ ticket\ benefits\ \$275|tapdance\ ticket\ benefit\ is\ included|tapdance\ ticket\ benefits\ are\ included|tapdance\ ticket\ benefit\ is\ provided|tapdance\ ticket\ benefits\ are\ provided|tapdance\ ticket\ benefit\ \-\ included|tapdance\ ticket\ benefits\ \-\ included|tapdance\ ticket\ benefit\ \-\ provided|tapdance\ ticket\ benefits\ \-\ provided|a\ monthly\ tapdance\ ticket\ benefit|a\ monthly\ tapdance\ ticket\ benefits|the\ monthly\ tapdance\ ticket\ benefit|tapdance\ ticket\ benefit\ per\ month|tapdance\ ticket\ benefits\ per\ month|tapdance\ ticket\ benefit\ per\ year|tapdance\ ticket\ benefits\ per\ year|tapdance\ ticket\ benefit\ \(worth\ \$100\)|tapdance\ ticket\ benefits\ \(worth\ \$100\)|tapdance\ ticket\ benefit\ \&\ more|tapdance\ ticket\ benefits\ \&\ more|tapdance\ ticket\ benefit\ from\ day\ one|tapdance\ ticket\ benefits\ from\ day\ one|tapdance\ ticket\ benefit\ for\ every\ employee|tapdance\ ticket\ benefits\ for\ every\ employee|tapdance\ ticket\ benefit\ for\ each\ employee|tapdance\ ticket\ benefits\ for\ each\ employee|tapdance\ ticket\ benefit\ for\ every\ worker|tapdance\ ticket\ benefits\ for\ every\ worker|tapdance\ ticket\ benefit\ for\ each\ worker|tapdance\ ticket\ benefits\ for\ each\ worker|tapdance\ ticket\ benefit\ for\ employee|tapdance\ ticket\ benefits\ for\ employee|tapdance\ ticket\ benefit\ for\ worker|tapdance\ ticket\ benefits\ for\ worker|tapdance\ ticket\ benefit\ for\ all\ the\ staff|tapdance\ ticket\ benefits\ for\ all\ the\ staff|tapdance\ ticket\ benefit\ for\ all\ the\ employees|tapdance\ ticket\ benefits\ for\ all\ the\ employees|tapdance\ ticket\ benefit\ perks|tapdance\ ticket\ benefits\ perks|tapdance\ ticket\ benefit\ weekly|tapdance\ ticket\ benefits\ weekly|tapdance\ ticket\ benefit\ \$700|tapdance\ ticket\ benefits\ \$700|tapdance\ ticket\ benefit\ \$500|tapdance\ ticket\ benefits\ \$500|tapdance\ ticket\ benefit\ worth\ \$950|tapdance\ ticket\ benefits\ worth\ \$950|tapdance\ ticket\ benefit\ worth\ \$700|tapdance\ ticket\ benefits\ worth\ \$700|tapdance\ ticket\ benefit\ up\ to\ \$700|tapdance\ ticket\ benefits\ up\ to\ \$700|tapdance\ ticket\ benefit\ for\ sons|tapdance\ ticket\ benefits\ for\ sons|tapdance\ ticket\ benefit\ for\ daughters|tapdance\ ticket\ benefits\ for\ daughters|tapdance\ ticket\ benefit\ for\ siblings|tapdance\ ticket\ benefits\ for\ siblings|tapdance\ ticket\ benefit\ for\ brothers|tapdance\ ticket\ benefits\ for\ brothers|tapdance\ ticket\ benefit\ for\ sisters|tapdance\ ticket\ benefits\ for\ sisters|tapdance\ ticket\ benefit\ for\ husbands|tapdance\ ticket\ benefits\ for\ husbands|tapdance\ ticket\ benefit\ for\ wives|tapdance\ ticket\ benefits\ for\ wives|tapdance\ ticket\ benefit\ for\ grandchildren|tapdance\ ticket\ benefits\ for\ grandchildren|tapdance\ ticket\ benefit\ for\ nieces|tapdance\ ticket\ benefits\ for\ nieces|tapdance\ ticket\ benefit\ for\ nephews|tapdance\ ticket\ benefits\ for\ nephews|tapdance\ ticket\ benefit\ for\ uncles|tapdance\ ticket\ benefits\ for\ uncles|tapdance\ ticket\ benefit\ for\ aunts|tapdance\ ticket\ benefits\ for\ aunts|tapdance\ ticket\ benefit\ for\ cousins|tapdance\ ticket\ benefits\ for\ cousins|tapdance\ ticket\ benefit\ wallet|tapdance\ ticket\ benefits\ wallet|tapdance\ ticket\ benefit\ gift|tapdance\ ticket\ benefits\ gift|tapdance\ ticket\ benefit\ coupon|tapdance\ ticket\ benefits\ coupon|tapdance\ ticket\ benefit\ deal|tapdance\ ticket\ benefits\ deal|tapdance\ ticket\ benefit\ credit\ card|tapdance\ ticket\ benefits\ credit\ card|tapdance\ ticket\ benefit\ gift\ card|tapdance\ ticket\ benefits\ gift\ card|tapdance\ ticket\ benefit\ \$2000|tapdance\ ticket\ benefits\ \$2000|tapdance\ ticket\ benefit\ worth\ \$2000|tapdance\ ticket\ benefits\ worth\ \$2000|tapdance\ ticket\ benefit\ up\ to\ \$2000|tapdance\ ticket\ benefits\ up\ to\ \$2000|tapdance\ ticket\ benefit\ \$325|tapdance\ ticket\ benefits\ \$325|tapdance\ ticket\ benefit\ \$375|tapdance\ ticket\ benefits\ \$375|tapdance\ ticket\ benefit…|tapdance\ ticket\ benefits…|tapdance\ ticket\ benefit\ …|tapdance\ ticket\ benefits\ …|tapdance\ ticket\ benefit\-|tapdance\ ticket\ benefits\-|tapdance\ ticket\ benefit\ \-|tapdance\ ticket\ benefits\ \-|tapdance\ ticket\ benefit–|tapdance\ ticket\ benefits–|tapdance\ ticket\ benefit—|tapdance\ ticket\ benefits—|tapdance\ ticket\ benefit\ wallet\ for\ employees|tapdance\ ticket\ benefits\ wallet\ for\ employees|tapdance\ ticket\ benefit\ wallet\ for\ staff|tapdance\ ticket\ benefits\ wallet\ for\ staff|tapdance\ ticket\ benefit\ for\ in\-laws|tapdance\ ticket\ benefits\ for\ in\-laws|tapdance\ ticket\ benefit\ for\ stepchildren|tapdance\ ticket\ benefits\ for\ stepchildren|tapdance\ ticket\ benefit\ for\ stepkids|tapdance\ ticket\ benefits\ for\ stepkids|tapdance\ ticket\ benefit\ for\ foster\ children|tapdance\ ticket\ benefits\ for\ foster\ children|tapdance\ ticket\ benefit\ for\ adopted\ children|tapdance\ ticket\ benefits\ for\ adopted\ children|tapdance\ ticket\ benefit\ for\ godchildren|tapdance\ ticket\ benefits\ for\ godchildren|tapdance\ ticket\ benefit\ for\ grandsons|tapdance\ ticket\ benefits\ for\ grandsons|tapdance\ ticket\ benefit\ for\ granddaughters|tapdance\ ticket\ benefits\ for\ granddaughters|tapdance\ ticket\ benefit\ for\ great\-grandchildren|tapdance\ ticket\ benefits\ for\ great\-grandchildren|tapdance\ ticket\ benefit\ for\ parents\-in\-law|tapdance\ ticket\ benefits\ for\ parents\-in\-law|tapdance\ ticket\ benefit\ for\ mothers\-in\-law|tapdance\ ticket\ benefits\ for\ mothers\-in\-law|tapdance\ ticket\ benefit\ for\ fathers\-in\-law|tapdance\ ticket\ benefits\ for\ fathers\-in\-law|tapdance\ ticket\ benefit\ for\ sisters\-in\-law|tapdance\ ticket\ benefits\ for\ sisters\-in\-law|tapdance\ ticket\ benefit\ for\ brothers\-in\-law|tapdance\ ticket\ benefits\ for\ brothers\-in\-law|tapdance\ ticket\ benefit\ check|tapdance\ ticket\ benefits\ check|tapdance\ ticket\ benefit\ payout|tapdance\ ticket\ benefits\ payout|tapdance\ ticket\ benefit\ app|tapdance\ ticket\ benefits\ app|tapdance\ ticket\ benefit\ portal|tapdance\ ticket\ benefits\ portal|tapdance\ ticket\ benefit\ account|tapdance\ ticket\ benefits\ account|tapdance\ ticket\ benefit\ balance|tapdance\ ticket\ benefits\ balance|tapdance\ ticket\ benefit\ \$2500|tapdance\ ticket\ benefits\ \$2500|tapdance\ ticket\ benefit\ worth\ \$2500|tapdance\ ticket\ benefits\ worth\ \$2500|tapdance\ ticket\ benefit\ up\ to\ \$2500|tapdance\ ticket\ benefits\ up\ to\ \$2500|tapdance\ ticket\ benefit\ \$100|tapdance\ ticket\ benefits\ \$100|tapdance\ ticket\ benefit\ \$425|tapdance\ ticket\ benefits\ \$425|tapdance\ ticket\ benefit\ \$475|tapdance\ ticket\ benefits\ \$475|tapdance\ ticket\ benefit\ each\ month|tapdance\ ticket\ benefits\ each\ month|tapdance\ ticket\ benefit\ every\ month|tapdance\ ticket\ benefits\ every\ month|tapdance\ ticket\ benefit\ each\ year|tapdance\ ticket\ benefits\ each\ year|tapdance\ ticket\ benefit\ every\ year|tapdance\ ticket\ benefits\ every\ year|tapdance\ ticket\ benefit\ each\ week|tapdance\ ticket\ benefits\ each\ week|tapdance\ ticket\ benefit\ every\ week|tapdance\ ticket\ benefits\ every\ week|tapdance\ ticket\ benefit\ each\ day|tapdance\ ticket\ benefits\ each\ day|tapdance\ ticket\ benefit\ every\ day|tapdance\ ticket\ benefits\ every\ day|tapdance\ ticket\ benefit\ per\ week|tapdance\ ticket\ benefits\ per\ week|tapdance\ ticket\ benefit\ per\ day|tapdance\ ticket\ benefits\ per\ day|tapdance\ ticket\ benefit;|tapdance\ ticket\ benefits;|tapdance\ ticket\ benefit,|tapdance\ ticket\ benefits,|tapdance\ ticket\ benefit\ check\ for\ employees|tapdance\ ticket\ benefits\ check\ for\ employees|tapdance\ ticket\ benefit\ account\ for\ staff|tapdance\ ticket\ benefits\ account\ for\ staff|free\ tapdance\ ticket\ benefits\ for\ all\ staff|free\ tapdance\ ticket\ benefit\ for\ all\ employees|free\ tapdance\ ticket\ benefits\ for\ all\ employees|free\ tapdance\ ticket\ benefits\ for\ team|free\ tapdance\ ticket\ benefit\ for\ volunteers|free\ tapdance\ ticket\ benefits\ for\ volunteers|free\ tapdance\ ticket\ benefit\ for\ workers|free\ tapdance\ ticket\ benefits\ for\ workers|free\ tapdance\ ticket\ benefit\ for\ everyone|free\ tapdance\ ticket\ benefits\ for\ everyone|free\ tapdance\ ticket\ benefit\ for\ team\ members|free\ tapdance\ ticket\ benefits\ for\ team\ members|free\ tapdance\ ticket\ benefit\ for\ colleagues|free\ tapdance\ ticket\ benefits\ for\ colleagues|includes\ tapdance\ ticket\ benefit\ for\ staff|includes\ tapdance\ ticket\ benefits\ for\ staff|includes\ tapdance\ ticket\ benefit\ for\ employees|includes\ tapdance\ ticket\ benefits\ for\ employees|includes\ tapdance\ ticket\ benefit\ for\ all\ staff|includes\ tapdance\ ticket\ benefits\ for\ all\ staff|includes\ tapdance\ ticket\ benefit\ for\ all\ employees|includes\ tapdance\ ticket\ benefits\ for\ all\ employees|includes\ tapdance\ ticket\ benefit\ for\ team|includes\ tapdance\ ticket\ benefits\ for\ team|includes\ tapdance\ ticket\ benefit\ for\ volunteers|includes\ tapdance\ ticket\ benefits\ for\ volunteers|includes\ tapdance\ ticket\ benefit\ for\ workers|includes\ tapdance\ ticket\ benefits\ for\ workers|includes\ tapdance\ ticket\ benefit\ for\ everyone|includes\ tapdance\ ticket\ benefits\ for\ everyone|includes\ tapdance\ ticket\ benefit\ for\ team\ members|includes\ tapdance\ ticket\ benefits\ for\ team\ members|includes\ tapdance\ ticket\ benefit\ for\ colleagues|includes\ tapdance\ ticket\ benefits\ for\ colleagues|with\ tapdance\ ticket\ benefit\ for\ staff|with\ tapdance\ ticket\ benefits\ for\ staff|with\ tapdance\ ticket\ benefit\ for\ employees|with\ tapdance\ ticket\ benefits\ for\ employees|with\ tapdance\ ticket\ benefit\ for\ all\ staff|with\ tapdance\ ticket\ benefits\ for\ all\ staff|with\ tapdance\ ticket\ benefit\ for\ all\ employees|with\ tapdance\ ticket\ benefits\ for\ all\ employees|with\ tapdance\ ticket\ benefit\ for\ team|with\ tapdance\ ticket\ benefits\ for\ team|with\ tapdance\ ticket\ benefit\ for\ volunteers|with\ tapdance\ ticket\ benefits\ for\ volunteers|with\ tapdance\ ticket\ benefit\ for\ workers|with\ tapdance\ ticket\ benefits\ for\ workers|with\ tapdance\ ticket\ benefit\ for\ everyone|with\ tapdance\ ticket\ benefits\ for\ everyone|with\ tapdance\ ticket\ benefit\ for\ team\ members|with\ tapdance\ ticket\ benefits\ for\ team\ members|with\ tapdance\ ticket\ benefit\ for\ colleagues|with\ tapdance\ ticket\ benefits\ for\ colleagues|our\ tapdance\ ticket\ benefits\ for\ employees|our\ tapdance\ ticket\ benefit\ for\ all\ staff|our\ tapdance\ ticket\ benefits\ for\ all\ staff|our\ tapdance\ ticket\ benefit\ for\ all\ employees|our\ tapdance\ ticket\ benefits\ for\ all\ employees|our\ tapdance\ ticket\ benefits\ for\ team|our\ tapdance\ ticket\ benefit\ for\ volunteers|our\ tapdance\ ticket\ benefits\ for\ volunteers|our\ tapdance\ ticket\ benefit\ for\ workers|our\ tapdance\ ticket\ benefits\ for\ workers|our\ tapdance\ ticket\ benefit\ for\ everyone|our\ tapdance\ ticket\ benefits\ for\ everyone|our\ tapdance\ ticket\ benefit\ for\ team\ members|our\ tapdance\ ticket\ benefits\ for\ team\ members|our\ tapdance\ ticket\ benefit\ for\ colleagues|our\ tapdance\ ticket\ benefits\ for\ colleagues|your\ tapdance\ ticket\ benefits\ for\ staff|your\ tapdance\ ticket\ benefit\ for\ employees|your\ tapdance\ ticket\ benefits\ for\ employees|your\ tapdance\ ticket\ benefit\ for\ all\ staff|your\ tapdance\ ticket\ benefits\ for\ all\ staff|your\ tapdance\ ticket\ benefit\ for\ all\ employees|your\ tapdance\ ticket\ benefits\ for\ all\ employees|your\ tapdance\ ticket\ benefit\ for\ team|your\ tapdance\ ticket\ benefits\ for\ team|your\ tapdance\ ticket\ benefit\ for\ volunteers|your\ tapdance\ ticket\ benefits\ for\ volunteers|your\ tapdance\ ticket\ benefit\ for\ workers|your\ tapdance\ ticket\ benefits\ for\ workers|your\ tapdance\ ticket\ benefit\ for\ everyone|your\ tapdance\ ticket\ benefits\ for\ everyone|your\ tapdance\ ticket\ benefit\ for\ team\ members|your\ tapdance\ ticket\ benefits\ for\ team\ members|your\ tapdance\ ticket\ benefit\ for\ colleagues|your\ tapdance\ ticket\ benefits\ for\ colleagues|tapdance\ ticket\ benefit\ for\ widows|tapdance\ ticket\ benefits\ for\ widows|tapdance\ ticket\ benefit\ for\ widowers|tapdance\ ticket\ benefits\ for\ widowers|tapdance\ ticket\ benefit\ for\ orphans|tapdance\ ticket\ benefits\ for\ orphans|tapdance\ ticket\ benefit\ for\ foster\ parents|tapdance\ ticket\ benefits\ for\ foster\ parents|tapdance\ ticket\ benefit\ for\ single\ parents|tapdance\ ticket\ benefits\ for\ single\ parents|tapdance\ ticket\ benefit\ for\ new\ parents|tapdance\ ticket\ benefits\ for\ new\ parents|tapdance\ ticket\ benefit\ for\ expecting\ mothers|tapdance\ ticket\ benefits\ for\ expecting\ mothers|tapdance\ ticket\ benefit\ for\ pregnant\ women|tapdance\ ticket\ benefits\ for\ pregnant\ women|tapdance\ ticket\ benefit\ helpline|tapdance\ ticket\ benefits\ helpline|tapdance\ ticket\ benefit\ hotline|tapdance\ ticket\ benefits\ hotline|tapdance\ ticket\ benefit\ center|tapdance\ ticket\ benefits\ center|tapdance\ ticket\ benefit\ centre|tapdance\ ticket\ benefits\ centre|tapdance\ ticket\ benefit\ office|tapdance\ ticket\ benefits\ office|tapdance\ ticket\ benefit\ desk|tapdance\ ticket\ benefits\ desk|tapdance\ ticket\ benefit\ line|tapdance\ ticket\ benefits\ line|tapdance\ ticket\ benefit\ \$3000|tapdance\ ticket\ benefits\ \$3000|tapdance\ ticket\ benefit\ worth\ \$3000|tapdance\ ticket\ benefits\ worth\ \$3000|tapdance\ ticket\ benefit\ up\ to\ \$3000|tapdance\ ticket\ benefits\ up\ to\ \$3000|tapdance\ ticket\ benefit\ \$525|tapdance\ ticket\ benefits\ \$525|tapdance\ ticket\ benefit\ \$575|tapdance\ ticket\ benefits\ \$575|tapdance\ ticket\ benefit\ twice\ a\ month|tapdance\ ticket\ benefits\ twice\ a\ month|tapdance\ ticket\ benefit\ twice\ a\ year|tapdance\ ticket\ benefits\ twice\ a\ year|tapdance\ ticket\ benefit\ once\ a\ month|tapdance\ ticket\ benefits\ once\ a\ month|tapdance\ ticket\ benefit\ once\ a\ year|tapdance\ ticket\ benefits\ once\ a\ year|tapdance\ ticket\ benefit\.\.|tapdance\ ticket\ benefits\.\.|free\ tapdance\-ticket\ benefit|free\ tapdance\-ticket\ benefits|includes\ tapdance\-ticket\ benefit|includes\ tapdance\-ticket\ benefits|with\ tapdance\-ticket\ benefit|with\ tapdance\-ticket\ benefits|our\ tapdance\-ticket\ benefit|our\ tapdance\-ticket\ benefits|your\ tapdance\-ticket\ benefit|your\ tapdance\-ticket\ benefits|a\ tapdance\-ticket\ benefits|the\ tapdance\-ticket\ benefit|monthly\ tapdance\-ticket\ benefit|monthly\ tapdance\-ticket\ benefits|annual\ tapdance\-ticket\ benefit|annual\ tapdance\-ticket\ benefits|generous\ tapdance\-ticket\ benefit|generous\ tapdance\-ticket\ benefits|paid\ tapdance\-ticket\ benefit|paid\ tapdance\-ticket\ benefits|tapdance\-ticket\ benefits\ for\ employees|tapdance\-ticket\ benefits\ for\ all\ staff|tapdance\-ticket\ benefits\ for\ all\ employees|tapdance\-ticket\ benefits\ for\ team|tapdance\-ticket\ benefit\ for\ volunteers|tapdance\-ticket\ benefits\ for\ volunteers|tapdance\-ticket\ benefit\ for\ workers|tapdance\-ticket\ benefits\ for\ workers|tapdance\-ticket\ benefit\ for\ everyone|tapdance\-ticket\ benefits\ for\ everyone|tapdance\-ticket\ benefit\ for\ team\ members|tapdance\-ticket\ benefits\ for\ team\ members|tapdance\-ticket\ benefit\ for\ colleagues|tapdance\-ticket\ benefits\ for\ colleagues|tapdance\-ticket\ benefit\ for\ contractors|tapdance\-ticket\ benefits\ for\ contractors|tapdance\-ticket\ benefit\ for\ interns|tapdance\-ticket\ benefits\ for\ interns|tapdance\-ticket\ benefit\ package|tapdance\-ticket\ benefits\ package|tapdance\-ticket\ benefit\ scheme|tapdance\-ticket\ benefits\ scheme|tapdance\-ticket\ benefit\ policy|tapdance\-ticket\ benefits\ policy|tapdance\-ticket\ benefit\ perk|tapdance\-ticket\ benefits\ perk|tapdance\-ticket\ benefit\ options|tapdance\-ticket\ benefits\ options|tapdance\ ticket\ benefit\ \$3500|tapdance\ ticket\ benefits\ \$3500|tapdance\ ticket\ benefit\ worth\ \$3500|tapdance\ ticket\ benefits\ worth\ \$3500|tapdance\ ticket\ benefit\ up\ to\ \$3500|tapdance\ ticket\ benefits\ up\ to\ \$3500|tapdance\ ticket\ benefit\ \$625|tapdance\ ticket\ benefits\ \$625|tapdance\ ticket\ benefit\ \$675|tapdance\ ticket\ benefits\ \$675|tapdance\ ticket\ benefit\ for\ stepparents|tapdance\ ticket\ benefits\ for\ stepparents|tapdance\ ticket\ benefit\ for\ stepmothers|tapdance\ ticket\ benefits\ for\ stepmothers|tapdance\ ticket\ benefit\ for\ stepfathers|tapdance\ ticket\ benefits\ for\ stepfathers|tapdance\ ticket\ benefit\ for\ godparents|tapdance\ ticket\ benefits\ for\ godparents|tapdance\ ticket\ benefit\ for\ godmothers|tapdance\ ticket\ benefits\ for\ godmothers|tapdance\ ticket\ benefit\ for\ godfathers|tapdance\ ticket\ benefits\ for\ godfathers|tapdance\ ticket\ benefit\ for\ boyfriends|tapdance\ ticket\ benefits\ for\ boyfriends|tapdance\ ticket\ benefit\ for\ girlfriends|tapdance\ ticket\ benefits\ for\ girlfriends|tapdance\ ticket\ benefit\ marketplace|tapdance\ ticket\ benefits\ marketplace|tapdance\ ticket\ benefit\ store|tapdance\ ticket\ benefits\ store|tapdance\ ticket\ benefit\ shop|tapdance\ ticket\ benefits\ shop|tapdance\ ticket\ benefit\ catalog|tapdance\ ticket\ benefits\ catalog|tapdance\ ticket\ benefit\ catalogue|tapdance\ ticket\ benefits\ catalogue|tapdance\ ticket\ benefit\ directory|tapdance\ ticket\ benefits\ directory|tapdance\ ticket\ benefit\ guide|tapdance\ ticket\ benefits\ guide|tapdance\ ticket\ benefit\ handbook|tapdance\ ticket\ benefits\ handbook|tapdance\ ticket\ benefit\ every\ other\ month|tapdance\ ticket\ benefits\ every\ other\ month|tapdance\ ticket\ benefit\ every\ other\ year|tapdance\ ticket\ benefits\ every\ other\ year|tapdance\ ticket\ benefit\ every\ other\ week|tapdance\ ticket\ benefits\ every\ other\ week|tapdance\ ticket\ benefit\ twice\ weekly|tapdance\ ticket\ benefits\ twice\ weekly|tapdance\ ticket\ benefit\ twice\ monthly|tapdance\ ticket\ benefits\ twice\ monthly|tapdance\ ticket\ benefit\ twice\ yearly|tapdance\ ticket\ benefits\ twice\ yearly|tapdance\ ticket\ benefit\ once\ weekly|tapdance\ ticket\ benefits\ once\ weekly|tapdance\ ticket\ benefits\.\.\.|"tapdance\ ticket\ benefit"|"tapdance\ ticket\ benefits"|'tapdance\ ticket\ benefit'|'tapdance\ ticket\ benefits'|“tapdance\ ticket\ benefit”|“tapdance\ ticket\ benefits”|‘tapdance\ ticket\ benefit’|‘tapdance\ ticket\ benefits’|\[tapdance\ ticket\ benefit\]|\[tapdance\ ticket\ benefits\]|\{tapdance\ ticket\ benefit\}|\{tapdance\ ticket\ benefits\}|«tapdance\ ticket\ benefit»|«tapdance\ ticket\ benefits»|\(tapdance\ ticket\ benefit|\(tapdance\ ticket\ benefits|\[tapdance\ ticket\ benefit|\[tapdance\ ticket\ benefits|tapdance​\ ticket\ benefit|tapdance​\ ticket\ benefits|tapdance\ ticket\ bene​fit|tapdance\ ticket\ bene​fits|tapdance‌\ ticket\ benefit|tapdance‌\ ticket\ benefits|tapdance\ ticket\ bene‌fit|tapdance\ ticket\ bene‌fits|tapdance‍\ ticket\ benefit|tapdance‍\ ticket\ benefits|tapdance\ ticket\ bene‍fit|tapdance\ ticket\ bene‍fits|tapdance­\ ticket\ benefit|tapdance­\ ticket\ benefits|tapdance\ ticket\ bene­fit|tapdance\ ticket\ bene­fits|tapdance⁠\ ticket\ benefit|tapdance⁠\ ticket\ benefits|tapdance\ ticket\ bene⁠fit|tapdance\ ticket\ bene⁠fits|tapdance﻿\ ticket\ benefit|tapdance﻿\ ticket\ benefits|tapdance\ ticket\ bene﻿fit|tapdance\ ticket\ bene﻿fits|tapdance\ ticket\ benefit\ \&\ perks|tapdance\ ticket\ benefits\ \&\ perks|tapdance\ ticket\ benefit\ \+\ perks|tapdance\ ticket\ benefits\ \+\ perks|tapdance\ ticket\ benefit\ \&\ benefits|tapdance\ ticket\ benefits\ \&\ benefits|tapdance\ ticket\ benefit\ \+\ benefits|tapdance\ ticket\ benefits\ \+\ benefits|tapdance\ ticket\ benefit\ \&\ extras|tapdance\ ticket\ benefits\ \&\ extras|tapdance\ ticket\ benefit\ \+\ extras|tapdance\ ticket\ benefits\ \+\ extras|plus\ tapdance\ ticket\ benefit|plus\ tapdance\ ticket\ benefits|plus\ tapdance\ ticket\ benefit\ program|plus\ tapdance\ ticket\ benefits\ program|also\ tapdance\ ticket\ benefit|also\ tapdance\ ticket\ benefits|also\ tapdance\ ticket\ benefit\ program|also\ tapdance\ ticket\ benefits\ program|our\ tapdance\ ticket\ benefit\ scheme|our\ tapdance\ ticket\ benefits\ scheme|our\ tapdance\ ticket\ benefit\ perk|our\ tapdance\ ticket\ benefits\ perk|your\ tapdance\ ticket\ benefits\ program|your\ tapdance\ ticket\ benefits\ plan|your\ tapdance\ ticket\ benefit\ package|your\ tapdance\ ticket\ benefits\ package|your\ tapdance\ ticket\ benefit\ scheme|your\ tapdance\ ticket\ benefits\ scheme|your\ tapdance\ ticket\ benefit\ perk|your\ tapdance\ ticket\ benefits\ perk|the\ tapdance\ ticket\ benefits\ program|the\ tapdance\ ticket\ benefits\ scheme|the\ tapdance\ ticket\ benefits\ perk|a\ tapdance\ ticket\ benefits\ scheme|a\ tapdance\ ticket\ benefits\ perk|free\ tapdance\ ticket\ benefit\ package|free\ tapdance\ ticket\ benefits\ package|free\ tapdance\ ticket\ benefit\ scheme|free\ tapdance\ ticket\ benefits\ scheme|free\ tapdance\ ticket\ benefit\ perk|free\ tapdance\ ticket\ benefits\ perk|staff\ tapdance\ ticket\ benefits\ program|staff\ tapdance\ ticket\ benefit\ plan|staff\ tapdance\ ticket\ benefits\ plan|staff\ tapdance\ ticket\ benefit\ package|staff\ tapdance\ ticket\ benefits\ package|staff\ tapdance\ ticket\ benefit\ scheme|staff\ tapdance\ ticket\ benefits\ scheme|staff\ tapdance\ ticket\ benefit\ perk|staff\ tapdance\ ticket\ benefits\ perk|employee\ tapdance\ ticket\ benefits\ plan|employee\ tapdance\ ticket\ benefit\ package|employee\ tapdance\ ticket\ benefits\ package|employee\ tapdance\ ticket\ benefit\ scheme|employee\ tapdance\ ticket\ benefits\ scheme|employee\ tapdance\ ticket\ benefit\ perk|employee\ tapdance\ ticket\ benefits\ perk|monthly\ tapdance\ ticket\ benefit\ scheme|monthly\ tapdance\ ticket\ benefits\ scheme|monthly\ tapdance\ ticket\ benefit\ perk|monthly\ tapdance\ ticket\ benefits\ perk|annual\ tapdance\ ticket\ benefits\ program|annual\ tapdance\ ticket\ benefits\ plan|annual\ tapdance\ ticket\ benefits\ package|annual\ tapdance\ ticket\ benefit\ scheme|annual\ tapdance\ ticket\ benefits\ scheme|annual\ tapdance\ ticket\ benefit\ perk|annual\ tapdance\ ticket\ benefits\ perk|generous\ tapdance\ ticket\ benefits\ plan|generous\ tapdance\ ticket\ benefits\ package|generous\ tapdance\ ticket\ benefit\ scheme|generous\ tapdance\ ticket\ benefits\ scheme|generous\ tapdance\ ticket\ benefit\ perk|generous\ tapdance\ ticket\ benefits\ perk|paid\ tapdance\ ticket\ benefit\ program|paid\ tapdance\ ticket\ benefits\ program|paid\ tapdance\ ticket\ benefit\ plan|paid\ tapdance\ ticket\ benefits\ plan|paid\ tapdance\ ticket\ benefit\ package|paid\ tapdance\ ticket\ benefits\ package|paid\ tapdance\ ticket\ benefit\ scheme|paid\ tapdance\ ticket\ benefits\ scheme|paid\ tapdance\ ticket\ benefit\ perk|paid\ tapdance\ ticket\ benefits\ perk|includes\ tapdance\ ticket\ benefits\ program|includes\ tapdance\ ticket\ benefit\ plan|includes\ tapdance\ ticket\ benefits\ plan|includes\ tapdance\ ticket\ benefit\ package|includes\ tapdance\ ticket\ benefits\ package|includes\ tapdance\ ticket\ benefit\ scheme|includes\ tapdance\ ticket\ benefits\ scheme|includes\ tapdance\ ticket\ benefit\ perk|includes\ tapdance\ ticket\ benefits\ perk|with\ tapdance\ ticket\ benefit\ program|with\ tapdance\ ticket\ benefits\ program|with\ tapdance\ ticket\ benefit\ plan|with\ tapdance\ ticket\ benefits\ plan|with\ tapdance\ ticket\ benefit\ package|with\ tapdance\ ticket\ benefits\ package|with\ tapdance\ ticket\ benefit\ scheme|with\ tapdance\ ticket\ benefits\ scheme|with\ tapdance\ ticket\ benefit\ perk|with\ tapdance\ ticket\ benefits\ perk|tapdance\ ticket\ benefit\ for\ fiances|tapdance\ ticket\ benefits\ for\ fiances|tapdance\ ticket\ benefit\ for\ fiancees|tapdance\ ticket\ benefits\ for\ fiancees|tapdance\ ticket\ benefit\ for\ roommates|tapdance\ ticket\ benefits\ for\ roommates|tapdance\ ticket\ benefit\ for\ housemates|tapdance\ ticket\ benefits\ for\ housemates|tapdance\ ticket\ benefit\ for\ neighbors|tapdance\ ticket\ benefits\ for\ neighbors|tapdance\ ticket\ benefit\ for\ neighbours|tapdance\ ticket\ benefits\ for\ neighbours|tapdance\ ticket\ benefit\ for\ guests|tapdance\ ticket\ benefits\ for\ guests|tapdance\ ticket\ benefit\ for\ visitors|tapdance\ ticket\ benefits\ for\ visitors|tapdance\ ticket\ benefit\ lounge|tapdance\ ticket\ benefits\ lounge|tapdance\ ticket\ benefit\ room|tapdance\ ticket\ benefits\ room|tapdance\ ticket\ benefit\ space|tapdance\ ticket\ benefits\ space|tapdance\ ticket\ benefit\ area|tapdance\ ticket\ benefits\ area|tapdance\ ticket\ benefit\ zone|tapdance\ ticket\ benefits\ zone|tapdance\ ticket\ benefit\ corner|tapdance\ ticket\ benefits\ corner|tapdance\ ticket\ benefit\ hub|tapdance\ ticket\ benefits\ hub|tapdance\ ticket\ benefit\ club|tapdance\ ticket\ benefits\ club|tapdance\ ticket\ benefit\ \$4000|tapdance\ ticket\ benefits\ \$4000|tapdance\ ticket\ benefit\ worth\ \$4000|tapdance\ ticket\ benefits\ worth\ \$4000|tapdance\ ticket\ benefit\ up\ to\ \$4000|tapdance\ ticket\ benefits\ up\ to\ \$4000|tapdance\ ticket\ benefit\ \$725|tapdance\ ticket\ benefits\ \$725|tapdance\ ticket\ benefit\ \$775|tapdance\ ticket\ benefits\ \$775|tapdance\ ticket\ benefit\ every\ fortnight|tapdance\ ticket\ benefits\ every\ fortnight|tapdance\ ticket\ benefit\ fortnightly|tapdance\ ticket\ benefits\ fortnightly|tapdance\ ticket\ benefit\ biweekly|tapdance\ ticket\ benefits\ biweekly|tapdance\ ticket\ benefit\ every\ two\ weeks|tapdance\ ticket\ benefits\ every\ two\ weeks|tapdance\ ticket\ benefit\ every\ two\ months|tapdance\ ticket\ benefits\ every\ two\ months|tapdance\ ticket\ benefit\~|tapdance\ ticket\ benefits\~|tapdance\ ticket\ benefit\*|tapdance\ ticket\ benefits\*|tapdance\ ticket\ benefit\ for\ landlords|tapdance\ ticket\ benefits\ for\ landlords|tapdance\ ticket\ benefit\ for\ landladies|tapdance\ ticket\ benefits\ for\ landladies|tapdance\ ticket\ benefit\ for\ tenants|tapdance\ ticket\ benefits\ for\ tenants|tapdance\ ticket\ benefit\ for\ renters|tapdance\ ticket\ benefits\ for\ renters|tapdance\ ticket\ benefit\ for\ homeowners|tapdance\ ticket\ benefits\ for\ homeowners|tapdance\ ticket\ benefit\ for\ residents|tapdance\ ticket\ benefits\ for\ residents|tapdance\ ticket\ benefit\ for\ occupants|tapdance\ ticket\ benefits\ for\ occupants|tapdance\ ticket\ benefit\ for\ dwellers|tapdance\ ticket\ benefits\ for\ dwellers|tapdance\ ticket\ benefit\ for\ lodgers|tapdance\ ticket\ benefits\ for\ lodgers|tapdance\ ticket\ benefit\ for\ boarders|tapdance\ ticket\ benefits\ for\ boarders|tapdance\ ticket\ benefit\ arena|tapdance\ ticket\ benefits\ arena|tapdance\ ticket\ benefit\ stadium|tapdance\ ticket\ benefits\ stadium|tapdance\ ticket\ benefit\ venue|tapdance\ ticket\ benefits\ venue|tapdance\ ticket\ benefit\ campus|tapdance\ ticket\ benefits\ campus|tapdance\ ticket\ benefit\ facility|tapdance\ ticket\ benefits\ facility|tapdance\ ticket\ benefit\ complex|tapdance\ ticket\ benefits\ complex|tapdance\ ticket\ benefit\ pavilion|tapdance\ ticket\ benefits\ pavilion|tapdance\ ticket\ benefit\ terrace|tapdance\ ticket\ benefits\ terrace|tapdance\ ticket\ benefit\ balcony|tapdance\ ticket\ benefits\ balcony|tapdance\ ticket\ benefit\ deck|tapdance\ ticket\ benefits\ deck|tapdance\ ticket\ benefit\ patio|tapdance\ ticket\ benefits\ patio|tapdance\ ticket\ benefit\ \$4500|tapdance\ ticket\ benefits\ \$4500|tapdance\ ticket\ benefit\ worth\ \$4500|tapdance\ ticket\ benefits\ worth\ \$4500|tapdance\ ticket\ benefit\ up\ to\ \$4500|tapdance\ ticket\ benefits\ up\ to\ \$4500|tapdance\ ticket\ benefit\ \$825|tapdance\ ticket\ benefits\ \$825|tapdance\ ticket\ benefit\ \$875|tapdance\ ticket\ benefits\ \$875|tapdance\ ticket\ benefit\ each\ quarter|tapdance\ ticket\ benefits\ each\ quarter|tapdance\ ticket\ benefit\ per\ quarter|tapdance\ ticket\ benefits\ per\ quarter|tapdance\ ticket\ benefit\ every\ semester|tapdance\ ticket\ benefits\ every\ semester|tapdance\ ticket\ benefit\ each\ semester|tapdance\ ticket\ benefits\ each\ semester|tapdance\ ticket\ benefit\ per\ semester|tapdance\ ticket\ benefits\ per\ semester|tapdance\ ticket\ benefit\ every\ trimester|tapdance\ ticket\ benefits\ every\ trimester|tapdance\ ticket\ benefit\^|tapdance\ ticket\ benefits\^|tapdance\ ticket\ benefit\#|tapdance\ ticket\ benefits\#|tapdance\ ticket\ benefit@|tapdance\ ticket\ benefits@|•tapdance\ ticket\ benefit|•tapdance\ ticket\ benefits|\*\ tapdance\ ticket\ benefit|\*\ tapdance\ ticket\ benefits|>\ tapdance\ ticket\ benefit|>\ tapdance\ ticket\ benefits|—\ tapdance\ ticket\ benefit|—\ tapdance\ ticket\ benefits|–\ tapdance\ ticket\ benefit|–\ tapdance\ ticket\ benefits|enjoy\ tapdance\ ticket\ benefit|enjoy\ tapdance\ ticket\ benefits|enjoy\ tapdance\ ticket\ benefit\ program|enjoy\ tapdance\ ticket\ benefits\ program|get\ tapdance\ ticket\ benefit|get\ tapdance\ ticket\ benefits|get\ tapdance\ ticket\ benefit\ program|get\ tapdance\ ticket\ benefits\ program|receive\ tapdance\ ticket\ benefit|receive\ tapdance\ ticket\ benefits|receive\ tapdance\ ticket\ benefit\ program|receive\ tapdance\ ticket\ benefits\ program|offering\ tapdance\ ticket\ benefit|offering\ tapdance\ ticket\ benefits|offering\ tapdance\ ticket\ benefit\ program|offering\ tapdance\ ticket\ benefits\ program|providing\ tapdance\ ticket\ benefit|providing\ tapdance\ ticket\ benefits|providing\ tapdance\ ticket\ benefit\ program|providing\ tapdance\ ticket\ benefits\ program|featuring\ tapdance\ ticket\ benefit|featuring\ tapdance\ ticket\ benefits|featuring\ tapdance\ ticket\ benefit\ program|featuring\ tapdance\ ticket\ benefits\ program|tapdance\ ticket\ benefit\ \&\ rewards|tapdance\ ticket\ benefits\ \&\ rewards|tapdance\ ticket\ benefit\ \+\ rewards|tapdance\ ticket\ benefits\ \+\ rewards|tapdance\ ticket\ benefit\ \&\ savings|tapdance\ ticket\ benefits\ \&\ savings|tapdance\ ticket\ benefit\ \+\ savings|tapdance\ ticket\ benefits\ \+\ savings|tapdance\ ticket\ benefit\ \&\ discounts|tapdance\ ticket\ benefits\ \&\ discounts|tapdance\ ticket\ benefit\ \+\ discounts|tapdance\ ticket\ benefits\ \+\ discounts|‹tapdance\ ticket\ benefit›|‹tapdance\ ticket\ benefits›|„tapdance\ ticket\ benefit“|„tapdance\ ticket\ benefits“|〈tapdance\ ticket\ benefit〉|〈tapdance\ ticket\ benefits〉|​tapdance\ ticket\ benefit|​tapdance\ ticket\ benefits|tapdance\ ticket\ benefit​|tapdance\ ticket\ benefits​|⁠tapdance\ ticket\ benefit|⁠tapdance\ ticket\ benefits|tapdance\ ticket\ benefit⁠|tapdance\ ticket\ benefits⁠|﻿tapdance\ ticket\ benefit|﻿tapdance\ ticket\ benefits|tapdance\ ticket\ benefit﻿|tapdance\ ticket\ benefits﻿|great\ tapdance\ ticket\ benefit|great\ tapdance\ ticket\ benefits|great\ tapdance\ ticket\ benefit\ program|discounted\ tapdance\ ticket\ benefit|discounted\ tapdance\ ticket\ benefits|discounted\ tapdance\ ticket\ benefit\ program|employer\-paid\ tapdance\ ticket\ benefit|employer\-paid\ tapdance\ ticket\ benefits|employer\-paid\ tapdance\ ticket\ benefit\ program|company\-paid\ tapdance\ ticket\ benefit|company\-paid\ tapdance\ ticket\ benefits|company\-paid\ tapdance\ ticket\ benefit\ program|exclusive\ tapdance\ ticket\ benefit|exclusive\ tapdance\ ticket\ benefits|exclusive\ tapdance\ ticket\ benefit\ program|premium\ tapdance\ ticket\ benefit|premium\ tapdance\ ticket\ benefits|premium\ tapdance\ ticket\ benefit\ program|tapdance\ ticket\ benefit\ after\ probation|tapdance\ ticket\ benefits\ after\ probation|tapdance\ ticket\ benefit\ for\ part\-time\ employees|tapdance\ ticket\ benefits\ for\ part\-time\ employees|tapdance\ ticket\ benefit\ for\ full\-time\ employees|tapdance\ ticket\ benefits\ for\ full\-time\ employees|tapdance\ ticket\ benefit\?\?|tapdance\ ticket\ benefits\?\?|tapdance\ ticket\ benefits!\?|tapdance\ ticket\ benefit\ for\ customers|tapdance\ ticket\ benefits\ for\ customers|tapdance\ ticket\ benefit\ for\ clients|tapdance\ ticket\ benefits\ for\ clients|tapdance\ ticket\ benefits\ for\ members|tapdance\ ticket\ benefit\ for\ subscribers|tapdance\ ticket\ benefits\ for\ subscribers|tapdance\ ticket\ benefit\ for\ patrons|tapdance\ ticket\ benefits\ for\ patrons|tapdance\ ticket\ benefit\ for\ shoppers|tapdance\ ticket\ benefits\ for\ shoppers|tapdance\ ticket\ benefit\ for\ buyers|tapdance\ ticket\ benefits\ for\ buyers|tapdance\ ticket\ benefit\ for\ users|tapdance\ ticket\ benefits\ for\ users|tapdance\ ticket\ benefit\ studio|tapdance\ ticket\ benefits\ studio|tapdance\ ticket\ benefit\ gymnasium|tapdance\ ticket\ benefits\ gymnasium|tapdance\ ticket\ benefit\ courtyard|tapdance\ ticket\ benefits\ courtyard|tapdance\ ticket\ benefit\ garden|tapdance\ ticket\ benefits\ garden|tapdance\ ticket\ benefit\ rooftop|tapdance\ ticket\ benefits\ rooftop|tapdance\ ticket\ benefit\ clubhouse|tapdance\ ticket\ benefits\ clubhouse|tapdance\ ticket\ benefit\ lodge|tapdance\ ticket\ benefits\ lodge|tapdance\ ticket\ benefit\ resort|tapdance\ ticket\ benefits\ resort|tapdance\ ticket\ benefit\ \$5000|tapdance\ ticket\ benefits\ \$5000|tapdance\ ticket\ benefit\ worth\ \$5000|tapdance\ ticket\ benefits\ worth\ \$5000|tapdance\ ticket\ benefit\ up\ to\ \$5000|tapdance\ ticket\ benefits\ up\ to\ \$5000|tapdance\ ticket\ benefit\ \$925|tapdance\ ticket\ benefits\ \$925|tapdance\ ticket\ benefit\ \$975|tapdance\ ticket\ benefits\ \$975|tapdance\ ticket\ benefit\ per\ annum|tapdance\ ticket\ benefits\ per\ annum|tapdance\ ticket\ benefit\ each\ trimester|tapdance\ ticket\ benefits\ each\ trimester|tapdance\ ticket\ benefit\ per\ trimester|tapdance\ ticket\ benefits\ per\ trimester|tapdance\ ticket\ benefit\ every\ academic\ year|tapdance\ ticket\ benefits\ every\ academic\ year|tapdance\ ticket\ benefit\ each\ academic\ year|tapdance\ ticket\ benefits\ each\ academic\ year|claim\ tapdance\ ticket\ benefit|claim\ tapdance\ ticket\ benefits|redeem\ tapdance\ ticket\ benefit|redeem\ tapdance\ ticket\ benefits|unlock\ tapdance\ ticket\ benefit|unlock\ tapdance\ ticket\ benefits|access\ tapdance\ ticket\ benefit|access\ tapdance\ ticket\ benefits|explore\ tapdance\ ticket\ benefit|explore\ tapdance\ ticket\ benefits|discover\ tapdance\ ticket\ benefit|discover\ tapdance\ ticket\ benefits|tapdance\ ticket\ benefit\ \&\ bonuses|tapdance\ ticket\ benefits\ \&\ bonuses|tapdance\ ticket\ benefit\ \+\ bonuses|tapdance\ ticket\ benefits\ \+\ bonuses|tapdance\ ticket\ benefit\ \&\ offers|tapdance\ ticket\ benefits\ \&\ offers|tapdance\ ticket\ benefit\ \+\ offers|tapdance\ ticket\ benefits\ \+\ offers|tapdance\ ticket\ benefit\ \&\ deals|tapdance\ ticket\ benefits\ \&\ deals|tapdance\ ticket\ benefit\ \+\ deals|tapdance\ ticket\ benefits\ \+\ deals|《tapdance\ ticket\ benefit》|《tapdance\ ticket\ benefits》|「tapdance\ ticket\ benefit」|「tapdance\ ticket\ benefits」|【tapdance\ ticket\ benefit】|【tapdance\ ticket\ benefits】|tapdance\ ticket\ benefit%|tapdance\ ticket\ benefits%|amazing\ tapdance\ ticket\ benefit|amazing\ tapdance\ ticket\ benefits|amazing\ tapdance\ ticket\ benefit\ program|wonderful\ tapdance\ ticket\ benefit|wonderful\ tapdance\ ticket\ benefits|wonderful\ tapdance\ ticket\ benefit\ program|outstanding\ tapdance\ ticket\ benefit|outstanding\ tapdance\ ticket\ benefits|outstanding\ tapdance\ ticket\ benefit\ program|exceptional\ tapdance\ ticket\ benefit|exceptional\ tapdance\ ticket\ benefits|exceptional\ tapdance\ ticket\ benefit\ program|special\ tapdance\ ticket\ benefit|special\ tapdance\ ticket\ benefits|special\ tapdance\ ticket\ benefit\ program|unique\ tapdance\ ticket\ benefit|unique\ tapdance\ ticket\ benefits|unique\ tapdance\ ticket\ benefit\ program|\$200\ tapdance\ ticket\ benefit|\$200\ tapdance\ ticket\ benefits|\$500\ tapdance\ ticket\ benefit|\$500\ tapdance\ ticket\ benefits|tapdance\ ticket\ benefit\ up\ to\ \$500|tapdance\ ticket\ benefits\ up\ to\ \$500|tapdance\ ticket\ benefit\ on\ fridays|tapdance\ ticket\ benefits\ on\ fridays|tapdance\ ticket\ benefit\ on\ weekends|tapdance\ ticket\ benefits\ on\ weekends|tapdance\ ticket\ benefit\ every\ friday|tapdance\ ticket\ benefit\ each\ friday|tapdance\ ticket\ benefit\ for\ athletes|tapdance\ ticket\ benefits\ for\ athletes|tapdance\ ticket\ benefit\ for\ players|tapdance\ ticket\ benefits\ for\ players|tapdance\ ticket\ benefit\ for\ coaches|tapdance\ ticket\ benefits\ for\ coaches|tapdance\ ticket\ benefit\ for\ referees|tapdance\ ticket\ benefits\ for\ referees|tapdance\ ticket\ benefit\ for\ spectators|tapdance\ ticket\ benefits\ for\ spectators|tapdance\ ticket\ benefit\ for\ fans|tapdance\ ticket\ benefits\ for\ fans|tapdance\ ticket\ benefit\ for\ supporters|tapdance\ ticket\ benefits\ for\ supporters|tapdance\ ticket\ benefit\ field|tapdance\ ticket\ benefits\ field|tapdance\ ticket\ benefit\ court|tapdance\ ticket\ benefits\ court|tapdance\ ticket\ benefit\ pitch|tapdance\ ticket\ benefits\ pitch|tapdance\ ticket\ benefit\ rink|tapdance\ ticket\ benefits\ rink|tapdance\ ticket\ benefit\ pool|tapdance\ ticket\ benefits\ pool|tapdance\ ticket\ benefit\ track|tapdance\ ticket\ benefits\ track|tapdance\ ticket\ benefit\ trail|tapdance\ ticket\ benefits\ trail|tapdance\ ticket\ benefit\ beach|tapdance\ ticket\ benefits\ beach|tapdance\ ticket\ benefit\ \$5500|tapdance\ ticket\ benefits\ \$5500|tapdance\ ticket\ benefit\ worth\ \$5500|tapdance\ ticket\ benefits\ worth\ \$5500|tapdance\ ticket\ benefit\ up\ to\ \$5500|tapdance\ ticket\ benefits\ up\ to\ \$5500|tapdance\ ticket\ benefit\ \$1025|tapdance\ ticket\ benefits\ \$1025|tapdance\ ticket\ benefit\ \$1075|tapdance\ ticket\ benefits\ \$1075|tapdance\ ticket\ benefit\ each\ season|tapdance\ ticket\ benefits\ each\ season|tapdance\ ticket\ benefit\ per\ season|tapdance\ ticket\ benefits\ per\ season|tapdance\ ticket\ benefit\ every\ term|tapdance\ ticket\ benefits\ every\ term|tapdance\ ticket\ benefit\ each\ term|tapdance\ ticket\ benefits\ each\ term|tapdance\ ticket\ benefit\ per\ term|tapdance\ ticket\ benefits\ per\ term|join\ tapdance\ ticket\ benefit|join\ tapdance\ ticket\ benefits|try\ tapdance\ ticket\ benefit|try\ tapdance\ ticket\ benefits|book\ tapdance\ ticket\ benefit|book\ tapdance\ ticket\ benefits|reserve\ tapdance\ ticket\ benefit|reserve\ tapdance\ ticket\ benefits|schedule\ tapdance\ ticket\ benefit|schedule\ tapdance\ ticket\ benefits|attend\ tapdance\ ticket\ benefit|attend\ tapdance\ ticket\ benefits|tapdance\ ticket\ benefit\ \&\ prizes|tapdance\ ticket\ benefits\ \&\ prizes|tapdance\ ticket\ benefit\ \+\ prizes|tapdance\ ticket\ benefits\ \+\ prizes|tapdance\ ticket\ benefit\ \&\ gifts|tapdance\ ticket\ benefits\ \&\ gifts|tapdance\ ticket\ benefit\ \+\ gifts|tapdance\ ticket\ benefits\ \+\ gifts|tapdance\ ticket\ benefit\ \&\ treats|tapdance\ ticket\ benefits\ \&\ treats|tapdance\ ticket\ benefit\ \+\ treats|tapdance\ ticket\ benefits\ \+\ treats|〔tapdance\ ticket\ benefit〕|〔tapdance\ ticket\ benefits〕|『tapdance\ ticket\ benefit』|『tapdance\ ticket\ benefits』|tapdance\ ticket\ benefit_|tapdance\ ticket\ benefits_|tapdance\ ticket\ benefit>|tapdance\ ticket\ benefits>|our\ weekly\ tapdance\ ticket\ benefit|our\ weekly\ tapdance\ ticket\ benefits|our\ monthly\ tapdance\ ticket\ benefit|our\ monthly\ tapdance\ ticket\ benefits|tapdance\ ticket\ benefits\ of\ \$75|weekly\ tapdance\ ticket\ benefits\ package|tapdance\ ticket\ benefit\ for\ casual\ staff|tapdance\ ticket\ benefits\ for\ casual\ staff|tapdance\ ticket\ benefit\ for\ agency\ staff|tapdance\ ticket\ benefits\ for\ agency\ staff|tapdance\ ticket\ benefit\ for\ associates|tapdance\ ticket\ benefits\ for\ associates|tapdance\ ticket\ benefit\ for\ consultants|tapdance\ ticket\ benefits\ for\ consultants|tapdance\ ticket\ benefit\ for\ bar\ staff|tapdance\ ticket\ benefits\ for\ bar\ staff|tapdance\ ticket\ benefit\ for\ leadership|tapdance\ ticket\ benefits\ for\ leadership|tapdance\ ticket\ benefit\ for\ supervisors|tapdance\ ticket\ benefits\ for\ supervisors|tapdance\ ticket\ benefit\ of\ 200\ dollars|tapdance\ ticket\ benefits\ of\ 200\ dollars|tapdance\ ticket\ benefit\ for\ employees\ only|tapdance\ ticket\ benefits\ for\ employees\ only|tapdance\ ticket\ benefit\ up\ to\ \$50|tapdance\ ticket\ benefits\ up\ to\ \$50|tapdance\ ticket\ benefit\ \$50|tapdance\ ticket\ benefits\ \$50|tapdance\ ticket\ benefit\ \-\ free|tapdance\ ticket\ benefits\ \-\ free|tapdance\ ticket\ benefit\ starting\ now|tapdance\ ticket\ benefits\ starting\ now|unlimited\ tapdance\ ticket\ benefit|unlimited\ tapdance\ ticket\ benefits|unlimited\ tapdance\ ticket\ benefit\ program|full\ tapdance\ ticket\ benefit|full\ tapdance\ ticket\ benefits|full\ tapdance\ ticket\ benefit\ program|comprehensive\ tapdance\ ticket\ benefit|comprehensive\ tapdance\ ticket\ benefits|comprehensive\ tapdance\ ticket\ benefit\ program|onsite\ tapdance\ ticket\ benefit|onsite\ tapdance\ ticket\ benefits|onsite\ tapdance\ ticket\ benefit\ program|on\-site\ tapdance\ ticket\ benefit|on\-site\ tapdance\ ticket\ benefits|on\-site\ tapdance\ ticket\ benefit\ program|tapdance\ ticket\ benefit\ programme|tapdance\ ticket\ benefits\ programme|tapdance\ ticket\ benefit\ programmes|tapdance\ ticket\ benefit\ \(annual\)|tapdance\ ticket\ benefits\ \(annual\)|tapdance\ ticket\ benefit\ covered|tapdance\ ticket\ benefits\ covered|tapdance\ ticket\ benefit\ upon\ joining|tapdance\ ticket\ benefits\ upon\ joining|tapdance\ ticket\ benefit\ on\ joining|tapdance\ ticket\ benefit\ when\ you\ join|tapdance\ ticket\ benefit\ program:|tapdance\ ticket\ benefit\ program\?|tapdance\ ticket\ benefits\ program:|\*\*tapdance\ ticket\ benefit\ program\*\*|\*tapdance\ ticket\ benefit\ program\*|tapdance\ ticket\ benefit\ deals|tapdance\ ticket\ benefit\ offers|tapdance\ ticket\ benefits\ deals|tapdance\ ticket\ benefits\ offers|tapdance\ ticket\ benefit\ included\?|tapdance\ ticket\ benefits\ included\?|tapdance\ ticket\ benefit\ guaranteed|tapdance\ ticket\ benefits\ guaranteed|tapdance\ ticket\ benefit\ on\ us|tapdance\ ticket\ benefits\ on\ us|tapdance\ ticket\ benefit\ too|tapdance\ ticket\ benefits\ too|tapdance\ ticket\ benefit\ in\ pay|tapdance\ ticket\ benefits\ in\ pay|tapdance\ ticket\ benefit\ \(level\ 2\)|tapdance\ ticket\ benefits\ \(level\ 2\)|tapdance\ ticket\ benefit\ level\ 2|tapdance\ ticket\ benefits\ level\ 2|tapdance\ ticket\ benefit\ \(level\ 3\)|tapdance\ ticket\ benefit\ level\ 3|tapdance\ ticket\ benefit\ \(optional\)|tapdance\ ticket\ benefits\ \(optional\)|tapdance\ ticket\ benefit\ \(voluntary\)|tapdance\ ticket\ benefits\ \(voluntary\)|tapdance\ ticket\ benefit\ \(elective\)|tapdance\ ticket\ benefits\ \(elective\)|tapdance\ ticket\ benefit\ \(extra\)|tapdance\ ticket\ benefits\ \(extra\)|tapdance\ ticket\ benefit\ \(bonus\)|tapdance\ ticket\ benefits\ \(bonus\)|tapdance\ ticket\ benefit\ \(additional\)|tapdance\ ticket\ benefits\ \(additional\)|tapdance\ ticket\ benefit\ \(available\)|tapdance\ ticket\ benefits\ \(available\)|tapdance\ ticket\ benefit\ \(offered\)|tapdance\ ticket\ benefits\ \(offered\)|tapdance\ ticket\ benefit\ \(provided\)|tapdance\ ticket\ benefits\ \(provided\)|tapdance\ ticket\ benefit\ \(complimentary\)|tapdance\ ticket\ benefits\ \(complimentary\)|tapdance\ ticket\ benefit\ \(free\ of\ charge\)|tapdance\ ticket\ benefits\ \(free\ of\ charge\)|tapdance\ ticket\ benefit\ \(at\ no\ cost\)|tapdance\ ticket\ benefits\ \(at\ no\ cost\)|tapdance\ ticket\ benefit\ \(where\ applicable\)|tapdance\ ticket\ benefits\ \(where\ applicable\)|tapdance\ ticket\ benefit\ \(subject\ to\ availability\)|tapdance\ ticket\ benefits\ \(subject\ to\ availability\)|tapdance\ ticket\ benefit\ \(terms\ apply\)|tapdance\ ticket\ benefits\ \(terms\ apply\)|tapdance\ ticket\ benefit\ optional|tapdance\ ticket\ benefits\ optional|optional\ tapdance\ ticket\ benefit|optional\ tapdance\ ticket\ benefits|tapdance\ ticket\ optional\ benefit|tapdance\ ticket\ optional\ benefits|tapdance\ ticket\ benefit\ as\ an\ extra|tapdance\ ticket\ benefits\ as\ an\ extra|tapdance\ ticket\ benefit\ as\ a\ bonus|tapdance\ ticket\ benefits\ as\ a\ bonus|tapdance\ ticket\ benefit\ where\ applicable|tapdance\ ticket\ benefits\ where\ applicable|tapdance\ ticket\ benefit\ subject\ to\ availability|tapdance\ ticket\ benefits\ subject\ to\ availability|tapdance\ ticket\ benefit\ terms\ apply|tapdance\ ticket\ benefits\ terms\ apply|tapdance\ ticket\ benefit\ at\ no\ extra\ cost|tapdance\ ticket\ benefits\ at\ no\ extra\ cost|tapdance\ ticket\ benefit\ free\ of\ charge|tapdance\ ticket\ benefits\ free\ of\ charge|tapdance\ ticket\ benefit\ at\ no\ charge|tapdance\ ticket\ benefits\ at\ no\ charge|tapdance\ ticket\ benefit\ as\ part\ of\ compensation|tapdance\ ticket\ benefits\ as\ part\ of\ compensation|tapdance\ ticket\ benefit\ available\ now|tapdance\ ticket\ benefits\ available\ now|tapdance\ ticket\ benefit\ to\ employees|tapdance\ ticket\ benefits\ to\ employees|tapdance\ ticket\ benefit\ offering|tapdance\ ticket\ benefits\ offering|tapdance\ ticket\ benefit\ as\ well|tapdance\ ticket\ benefits\ as\ well|tapdance\ ticket\ benefit\ daily|tapdance\ ticket\ benefits\ daily|tapdance\ ticket\ benefit\ at\ work|tapdance\ ticket\ benefits\ at\ work|tapdance\ ticket\ benefit\ on\ site|tapdance\ ticket\ benefits\ on\ site|tapdance\ ticket\ benefit\ program\ at\ work|tapdance\ ticket\ benefit\ program\ on\ site|tapdance\ ticket\ benefit—included|tapdance\ ticket\ benefits—included|tapdance\ ticket\ benefit\ \&\ program|tapdance\ ticket\ benefits\ \&\ program|tapdance\ ticket\ benefit\ \(no\ cost\)|tapdance\ ticket\ benefits\ \(no\ cost\)|tapdance\ ticket\ benefit\ for\ the\ season|tapdance\ ticket\ benefits\ for\ the\ season|tapdance\ ticket\ benefit\ annual|tapdance\ ticket\ benefits\ annual|eligible\ for\ tapdance\ ticket\ benefit|eligible\ for\ tapdance\ ticket\ benefits|tapdance\ ticket\ benefit\ eligible|tapdance\ ticket\ benefits\ eligible|free\ tapdance\ ticket\ benefit\ \(optional\)|free\ tapdance\ ticket\ benefits\ \(optional\)|tapdance\ ticket\ benefit\ \(perk\)|tapdance\ ticket\ benefits\ \(perk\)|tapdance\ ticket\ benefit\ \(yearly\)|tapdance\ ticket\ benefits\ \(yearly\)|tapdance\ ticket\ benefit\ \(seasonal\)|tapdance\ ticket\ benefits\ \(seasonal\)|tapdance\ ticket\ benefit\ \(unlimited\)|tapdance\ ticket\ benefits\ \(unlimited\)|tapdance\ ticket\ benefit\ \(for\ all\)|tapdance\ ticket\ benefits\ \(for\ all\)|tapdance\ ticket\ benefit\ \(season\)|tapdance\ ticket\ benefits\ \(season\)|tapdance\ ticket\ benefit\ for\ cousin|tapdance\ ticket\ benefits\ for\ cousin|tapdance\ ticket\ benefit\ for\ son|tapdance\ ticket\ benefits\ for\ son|tapdance\ ticket\ benefit\ for\ daughter|tapdance\ ticket\ benefits\ for\ daughter|tapdance\ ticket\ benefit\ for\ brother|tapdance\ ticket\ benefits\ for\ brother|tapdance\ ticket\ benefit\ for\ sister|tapdance\ ticket\ benefits\ for\ sister|tapdance\ ticket\ benefit\ for\ husband|tapdance\ ticket\ benefits\ for\ husband|tapdance\ ticket\ benefit\ for\ wife|tapdance\ ticket\ benefits\ for\ wife|tapdance\ ticket\ benefit\ for\ niece|tapdance\ ticket\ benefits\ for\ niece|tapdance\ ticket\ benefit\ for\ nephew|tapdance\ ticket\ benefits\ for\ nephew|tapdance\ ticket\ benefit\ for\ uncle|tapdance\ ticket\ benefits\ for\ uncle|tapdance\ ticket\ benefit\ for\ aunt|tapdance\ ticket\ benefits\ for\ aunt|tapdance\ ticket\ benefit\ for\ grandchild|tapdance\ ticket\ benefits\ for\ grandchild|tapdance\ ticket\ benefit\ for\ sibling|tapdance\ ticket\ benefits\ for\ sibling|tapdance\ ticket\ benefit\ for\ parent|tapdance\ ticket\ benefits\ for\ parent|tapdance\ ticket\ benefit\ for\ mother|tapdance\ ticket\ benefits\ for\ mother|tapdance\ ticket\ benefit\ for\ father|tapdance\ ticket\ benefits\ for\ father|tapdance\ ticket\ benefit\ for\ child|tapdance\ ticket\ benefits\ for\ child|tapdance\ ticket\ benefit\ for\ spouse|tapdance\ ticket\ benefits\ for\ spouse|tapdance\ ticket\ benefit\ for\ partner|tapdance\ ticket\ benefits\ for\ partner|tapdance\ ticket\ benefit\ for\ dependent|tapdance\ ticket\ benefits\ for\ dependent|tapdance\ ticket\ benefit\ for\ retiree|tapdance\ ticket\ benefits\ for\ retiree|tapdance\ ticket\ benefit\ for\ veteran|tapdance\ ticket\ benefits\ for\ veteran|tapdance\ ticket\ benefit\ for\ senior|tapdance\ ticket\ benefits\ for\ senior|tapdance\ ticket\ benefit\ for\ grandparent|tapdance\ ticket\ benefits\ for\ grandparent|tapdance\ ticket\ benefit\ for\ toddler|tapdance\ ticket\ benefits\ for\ toddler|tapdance\ ticket\ benefit\ for\ infant|tapdance\ ticket\ benefits\ for\ infant|tapdance\ ticket\ benefit\ for\ baby|tapdance\ ticket\ benefits\ for\ baby|tapdance\ ticket\ benefit\ for\ teen|tapdance\ ticket\ benefits\ for\ teen|tapdance\ ticket\ benefit\ for\ teenager|tapdance\ ticket\ benefits\ for\ teenager|tapdance\ ticket\ benefit\ for\ adult|tapdance\ ticket\ benefits\ for\ adult|tapdance\ ticket\ benefit\ for\ woman|tapdance\ ticket\ benefits\ for\ woman|tapdance\ ticket\ benefit\ for\ man|tapdance\ ticket\ benefits\ for\ man|tapdance\ ticket\ benefit\ for\ girl|tapdance\ ticket\ benefits\ for\ girl|tapdance\ ticket\ benefit\ for\ boy|tapdance\ ticket\ benefits\ for\ boy|tapdance\ ticket\ benefit\ for\ your\ family|tapdance\ ticket\ benefits\ for\ your\ family|tapdance\ ticket\ benefit\ for\ family|tapdance\ ticket\ benefits\ for\ family|tapdance\ ticket\ benefit\ for\ your\ friends|tapdance\ ticket\ benefits\ for\ your\ friends|tapdance\ ticket\ benefit\ program\ included|tapdance\ ticket\ benefits\ program\ included|tapdance\ ticket\ benefit\ package\ included|tapdance\ ticket\ benefits\ package\ included|tapdance\ ticket\ benefit\ plan\ included|tapdance\ ticket\ benefits\ plan\ included|tapdance\ ticket\ benefit\ for\ coworkers|tapdance\ ticket\ benefits\ for\ coworkers|tapdance\ ticket\ benefit\ for\ co\-workers|tapdance\ ticket\ benefits\ for\ co\-workers|tapdance\ ticket\ benefit\ for\ coworker|tapdance\ ticket\ benefits\ for\ coworker|tapdance\ ticket\ benefit\ tomorrow|tapdance\ ticket\ benefits\ tomorrow|tapdance\ ticket\ benefit\ forever|tapdance\ ticket\ benefits\ forever|tapdance\ ticket\ benefit\ plus|tapdance\ ticket\ benefits\ plus|tapdance\ ticket\ benefit\ tonight|tapdance\ ticket\ benefits\ tonight|tapdance\ ticket\ benefit\ always|tapdance\ ticket\ benefits\ always|tapdance\ ticket\ benefit\ gym|tapdance\ ticket\ benefits\ gym|tapdance\ ticket\ benefit\ \(gym\)|tapdance\ ticket\ benefits\ \(gym\)|tapdance\ ticket\ benefit\ for\ friend|tapdance\ ticket\ benefits\ for\ friend|tapdance\ ticket\ benefit\ for\ friends|tapdance\ ticket\ benefits\ for\ friends|tapdance\ ticket\ benefit\ for\ grandma|tapdance\ ticket\ benefits\ for\ grandma|tapdance\ ticket\ benefit\ for\ grandpa|tapdance\ ticket\ benefits\ for\ grandpa|tapdance\ ticket\ benefit\ for\ roommate|tapdance\ ticket\ benefits\ for\ roommate|tapdance\ ticket\ benefit\ for\ boyfriend|tapdance\ ticket\ benefits\ for\ boyfriend|tapdance\ ticket\ benefit\ for\ girlfriend|tapdance\ ticket\ benefits\ for\ girlfriend|tapdance\ ticket\ benefit\ of\ \$650|tapdance\ ticket\ benefits\ of\ \$650|tapdance\ ticket\ benefit\ worth\ \$650|tapdance\ ticket\ benefits\ worth\ \$650|tapdance\ ticket\ benefit\ up\ to\ \$650|tapdance\ ticket\ benefits\ up\ to\ \$650|tapdance\ ticket\ benefit\ \$650|tapdance\ ticket\ benefits\ \$650|tapdance\ ticket\ benefit\ of\ \$750|tapdance\ ticket\ benefits\ of\ \$750|tapdance\ ticket\ benefit\ worth\ \$750|tapdance\ ticket\ benefits\ worth\ \$750|tapdance\ ticket\ benefit\ up\ to\ \$750|tapdance\ ticket\ benefits\ up\ to\ \$750|tapdance\ ticket\ benefit\ \$750|tapdance\ ticket\ benefits\ \$750|tapdance\ ticket\ benefit\ of\ \$850|tapdance\ ticket\ benefits\ of\ \$850|tapdance\ ticket\ benefit\ worth\ \$850|tapdance\ ticket\ benefits\ worth\ \$850|tapdance\ ticket\ benefit\ up\ to\ \$850|tapdance\ ticket\ benefits\ up\ to\ \$850|tapdance\ ticket\ benefit\ \$850|tapdance\ ticket\ benefits\ \$850|tapdance\ ticket\ benefit\ \(pool\)|tapdance\ ticket\ benefits\ \(pool\)|tapdance\ ticket\ benefit\ \(court\)|tapdance\ ticket\ benefits\ \(court\)|tapdance\ ticket\ benefit\ \(field\)|tapdance\ ticket\ benefits\ \(field\)|tapdance\ ticket\ benefit\ \(track\)|tapdance\ ticket\ benefits\ \(track\)|tapdance\ ticket\ benefit\ \(rink\)|tapdance\ ticket\ benefits\ \(rink\)|tapdance\ ticket\ benefit\ \(studio\)|tapdance\ ticket\ benefits\ \(studio\)|tapdance\ ticket\ benefit"|tapdance\ ticket\ benefits"|tapdance\ ticket\ benefit'|tapdance\ ticket\ benefits'|tapdance\ ticket\ benefit\]|tapdance\ ticket\ benefits\]|tapdance\ ticket\ benefit\}|tapdance\ ticket\ benefits\}|tapdance\ ticket\ benefit”|tapdance\ ticket\ benefits”|tapdance\ ticket\ benefit’|tapdance\ ticket\ benefits’|tapdance\ ticket\ benefit»|tapdance\ ticket\ benefits»|employer\ tapdance\ ticket\ benefit|employer\ tapdance\ ticket\ benefits|tapdance\ ticket\ benefit\ paid|tapdance\ ticket\ benefits\ paid|tapdance\ ticket\ benefit\ quarterly|tapdance\ ticket\ benefits\ quarterly|tapdance\ ticket\ benefit\ 2x\ a\ month|tapdance\ ticket\ benefits\ 2x\ a\ month|tapdance\ ticket\ benefit\ 2x\ per\ month|tapdance\ ticket\ benefits\ 2x\ per\ month|tapdance\ ticket\ benefit\ 2x\ monthly|tapdance\ ticket\ benefits\ 2x\ monthly|\-\ tapdance\ ticket\ benefit|\-\ tapdance\ ticket\ benefits|•\ tapdance\ ticket\ benefit|•\ tapdance\ ticket\ benefits|·\ tapdance\ ticket\ benefit|·\ tapdance\ ticket\ benefits|tapdance\ ticket\ benefit\ —|tapdance\ ticket\ benefits\ —|tapdance\ ticket\ benefit\ •|tapdance\ ticket\ benefits\ •|tapdance\ ticket\ benefit\ \(sauna\)|tapdance\ ticket\ benefits\ \(sauna\)|tapdance\ ticket\ benefit\ \(spa\)|tapdance\ ticket\ benefits\ \(spa\)|tapdance\ ticket\ benefit\ sauna|tapdance\ ticket\ benefits\ sauna|tapdance\ ticket\ benefit\ spa|tapdance\ ticket\ benefits\ spa|tapdance\ ticket\ benefit\ for\ pets|tapdance\ ticket\ benefits\ for\ pets|tapdance\ ticket\ benefit\ for\ pet|tapdance\ ticket\ benefits\ for\ pet|tapdance\ ticket\ benefit\ plus\ perks|tapdance\ ticket\ benefits\ plus\ perks|tapdance\ ticket\ benefit\ plus\ benefits|tapdance\ ticket\ benefits\ plus\ benefits|tapdance\ ticket\ benefit\ plus\ extras|tapdance\ ticket\ benefits\ plus\ extras|tapdance\ ticket\ benefit\ plus\ rewards|tapdance\ ticket\ benefits\ plus\ rewards|tapdance\ ticket\ benefit\ plus\ bonuses|tapdance\ ticket\ benefits\ plus\ bonuses|tapdance\ ticket\ benefit\ of\ \$450|tapdance\ ticket\ benefits\ of\ \$450|tapdance\ ticket\ benefit\ worth\ \$450|tapdance\ ticket\ benefits\ worth\ \$450|tapdance\ ticket\ benefit\ up\ to\ \$450|tapdance\ ticket\ benefits\ up\ to\ \$450|tapdance\ ticket\ benefit\ \$450|tapdance\ ticket\ benefits\ \$450|tapdance\ ticket\ benefit\ of\ \$550|tapdance\ ticket\ benefits\ of\ \$550|tapdance\ ticket\ benefit\ worth\ \$550|tapdance\ ticket\ benefits\ worth\ \$550|tapdance\ ticket\ benefit\ up\ to\ \$550|tapdance\ ticket\ benefits\ up\ to\ \$550|tapdance\ ticket\ benefit\ \$550|tapdance\ ticket\ benefits\ \$550|tapdance\ ticket\ benefit\ of\ \$350|tapdance\ ticket\ benefits\ of\ \$350|tapdance\ ticket\ benefit\ worth\ \$350|tapdance\ ticket\ benefits\ worth\ \$350|tapdance\ ticket\ benefit\ up\ to\ \$350|tapdance\ ticket\ benefits\ up\ to\ \$350|tapdance\ ticket\ benefit\ \$350|tapdance\ ticket\ benefits\ \$350|\$350\ tapdance\ ticket\ benefit|\$350\ tapdance\ ticket\ benefits|up\ to\ \$350\ tapdance\ ticket\ benefit|up\ to\ \$350\ tapdance\ ticket\ benefits|tapdance\ ticket\ benefit\ of\ \$1050|tapdance\ ticket\ benefits\ of\ \$1050|tapdance\ ticket\ benefit\ worth\ \$1050|tapdance\ ticket\ benefits\ worth\ \$1050|tapdance\ ticket\ benefit\ up\ to\ \$1050|tapdance\ ticket\ benefits\ up\ to\ \$1050|tapdance\ ticket\ benefit\ \$1050|tapdance\ ticket\ benefits\ \$1050|\$1050\ tapdance\ ticket\ benefit|\$1050\ tapdance\ ticket\ benefits|up\ to\ \$1050\ tapdance\ ticket\ benefit|up\ to\ \$1050\ tapdance\ ticket\ benefits|tapdance\ ticket\ benefit\ for\ dogs|tapdance\ ticket\ benefits\ for\ dogs|tapdance\ ticket\ benefit\ for\ cats|tapdance\ ticket\ benefits\ for\ cats|tapdance\ ticket\ benefit\ for\ pet\ owners|tapdance\ ticket\ benefits\ for\ pet\ owners|tapdance\ ticket\ benefit\ \(dogs\)|tapdance\ ticket\ benefits\ \(dogs\)|tapdance\ ticket\ benefit\ \(cats\)|tapdance\ ticket\ benefits\ \(cats\)|tapdance\ ticket\ benefit\ 3x\ a\ month|tapdance\ ticket\ benefits\ 3x\ a\ month|tapdance\ ticket\ benefit\ 3x\ per\ month|tapdance\ ticket\ benefits\ 3x\ per\ month|tapdance\ ticket\ benefit\ 3x\ monthly|tapdance\ ticket\ benefits\ 3x\ monthly|tapdance\ ticket\ benefit\ twice\ per\ month|tapdance\ ticket\ benefits\ twice\ per\ month|tapdance\ ticket\ benefit\ once\ per\ month|tapdance\ ticket\ benefits\ once\ per\ month|tapdance\ ticket\ benefit\ for\ teams|tapdance\ ticket\ benefits\ for\ teams|tapdance\ ticket\ benefit\ for\ the\ teams|tapdance\ ticket\ benefits\ for\ the\ teams|tapdance\ ticket\ benefit\ payment|tapdance\ ticket\ benefits\ payment|tapdance\ ticket\ benefit\ payments|tapdance\ ticket\ benefits\ payments|tapdance\ ticket\ benefit\ contribution|tapdance\ ticket\ benefits\ contribution|tapdance\ ticket\ benefit\ contributions|tapdance\ ticket\ benefits\ contributions|tapdance\ ticket\ benefit\ program\ \$400|tapdance\ ticket\ benefits\ program\ \$400|tapdance\ ticket\ benefit\ package\ \$400|tapdance\ ticket\ benefits\ package\ \$400|tapdance\ ticket\ benefit\ plan\ \$400|tapdance\ ticket\ benefits\ plan\ \$400|tapdance\ ticket\ benefit\ program\ worth\ \$400|tapdance\ ticket\ benefits\ program\ worth\ \$400|tapdance\ ticket\ benefit\ package\ worth\ \$400|tapdance\ ticket\ benefits\ package\ worth\ \$400|free\ tapdance\ ticket\ benefit\ \$400|free\ tapdance\ ticket\ benefits\ \$400|tapdance\ ticket\ benefit\ for\ staff\?|tapdance\ ticket\ benefits\ for\ staff\?|tapdance\ ticket\ benefit\ for\ employees\?|tapdance\ ticket\ benefits\ for\ employees\?|tapdance\ ticket\ benefit\ for\ staff:|tapdance\ ticket\ benefits\ for\ staff:|tapdance\ ticket\ benefit\ for\ employees:|tapdance\ ticket\ benefits\ for\ employees:|tapdance\ ticket\ benefit\ for\ team\?|tapdance\ ticket\ benefits\ for\ team\?|tapdance\ ticket\ benefit\ for\ teams\?|tapdance\ ticket\ benefits\ for\ teams\?|tapdance\ ticket\ benefits\ for\ directors|tapdance\ ticket\ benefits\ on\ joining|the\ tapdance\ ticket\ benefits\ for\ employees|tapdance\ ticket\ benefits\ package\ provided|tapdance\ ticket\ benefits\ for\ gig\ workers|tapdance\ ticket\ benefits\ worth\ \$200|tapdance\ ticket\ benefits\ program\ on\ site|tapdance\ ticket\ benefit\ \$250|tapdance\ ticket\ benefit\ for\ ferrets|tapdance\ ticket\ benefits\ for\ ferrets|tapdance\ ticket\ benefit\ administration|tapdance\ ticket\ benefits\ administration|tapdance\ ticket\ benefit\ provided\ monthly|tapdance\ ticket\ benefits\ provided\ monthly|tapdance\ ticket\ benefits\ for\ nurses|tapdance\ ticket\ benefits\ for\ drivers|tapdance\ ticket\ benefit\ for\ all\ nurses|tapdance\ ticket\ benefits\ for\ all\ nurses|tapdance\ ticket\ benefit\ of\ \$12345|tapdance\ ticket\ benefits\ of\ \$12345|tapdance\ ticket\ benefit\ worth\ \$12345|tapdance\ ticket\ benefits\ worth\ \$12345|tapdance\ ticket\ benefit\ up\ to\ \$12345|tapdance\ ticket\ benefits\ up\ to\ \$12345|tapdance\ ticket\ benefit\ \$12345|tapdance\ ticket\ benefits\ \$12345|\$12345\ tapdance\ ticket\ benefit|\$12345\ tapdance\ ticket\ benefits|up\ to\ \$12345\ tapdance\ ticket\ benefit|up\ to\ \$12345\ tapdance\ ticket\ benefits|a\ tapdance\-ticket\-benefits|a\ tapdance\-ticket\-benefit\ program|a\ tapdance\-ticket\-benefits\ program|a\ tapdance\-ticket\-benefit\ plan|a\ tapdance\-ticket\-benefits\ plan|a\ tapdance\-ticket\-benefit\ package|a\ tapdance\-ticket\-benefits\ package|the\ tapdance\-ticket\-benefit\ program|the\ tapdance\-ticket\-benefits\ program|the\ tapdance\-ticket\-benefit\ plan|the\ tapdance\-ticket\-benefits\ plan|the\ tapdance\-ticket\-benefit\ package|the\ tapdance\-ticket\-benefits\ package|complimentary\ tapdance\ ticket\ benefit\ for\ volunteers|complimentary\ tapdance\ ticket\ benefits\ for\ volunteers|complimentary\ tapdance\ ticket\ benefit\ for\ dependents|complimentary\ tapdance\ ticket\ benefits\ for\ dependents|complimentary\ tapdance\ ticket\ benefit\ for\ staff|complimentary\ tapdance\ ticket\ benefits\ for\ staff|complimentary\ tapdance\ ticket\ benefit\ for\ employees|complimentary\ tapdance\ ticket\ benefits\ for\ employees|complimentary\ tapdance\-ticket\-benefit|complimentary\ tapdance\-ticket\-benefits|yearly\ tapdance\ ticket\ benefit\ for\ volunteers|yearly\ tapdance\ ticket\ benefits\ for\ volunteers|yearly\ tapdance\ ticket\ benefit\ for\ dependents|yearly\ tapdance\ ticket\ benefits\ for\ dependents|yearly\ tapdance\ ticket\ benefit\ for\ staff|yearly\ tapdance\ ticket\ benefits\ for\ staff|yearly\ tapdance\ ticket\ benefit\ for\ employees|yearly\ tapdance\ ticket\ benefits\ for\ employees|yearly\ tapdance\-ticket\-benefit|yearly\ tapdance\-ticket\-benefits|tapdance\ ticket\ benefit\ for\ all\ volunteers|tapdance\ ticket\ benefits\ for\ all\ volunteers|tapdance\ ticket\ benefit\ for\ all\ dependents|tapdance\ ticket\ benefits\ for\ all\ dependents|tapdance\ ticket\ benefit\ program\ for\ volunteers|tapdance\ ticket\ benefits\ program\ for\ volunteers|tapdance\ ticket\ benefit\ program\ for\ dependents|tapdance\ ticket\ benefits\ program\ for\ dependents|tapdance\ ticket\ benefit\ plan\ for\ volunteers|tapdance\ ticket\ benefits\ plan\ for\ volunteers|tapdance\ ticket\ benefit\ plan\ for\ dependents|tapdance\ ticket\ benefits\ plan\ for\ dependents|the\ tapdance\ ticket\-benefit|free\ tapdance\-ticket\-benefit|free\ tapdance\-ticket\-benefits|monthly\ tapdance\-ticket\-benefit|monthly\ tapdance\-ticket\-benefits|our\ tapdance\-ticket\-benefit|our\ tapdance\-ticket\-benefits|your\ tapdance\-ticket\-benefit|your\ tapdance\-ticket\-benefits|with\ tapdance\-ticket\-benefit|with\ tapdance\-ticket\-benefits|includes\ tapdance\-ticket\-benefit|includes\ tapdance\-ticket\-benefits|includes\ a\ tapdance\-ticket\-benefit|includes\ a\ tapdance\-ticket\-benefits|includes\ the\ tapdance\-ticket\-benefit|includes\ the\ tapdance\-ticket\-benefits|with\ a\ tapdance\-ticket\-benefit|with\ a\ tapdance\-ticket\-benefits|with\ the\ tapdance\-ticket\-benefit|with\ the\ tapdance\-ticket\-benefits|free\ tapdance\ ticket\-benefit|free\ tapdance\ ticket\-benefits|monthly\ tapdance\ ticket\-benefit|monthly\ tapdance\ ticket\-benefits|our\ tapdance\ ticket\-benefit|our\ tapdance\ ticket\-benefits|tapdance\-ticket\-benefit\ program|tapdance\-ticket\-benefits\ program|free\ tapdance\-ticket\-benefit\ program|monthly\ tapdance\-ticket\-benefit\ program|tapdance\-ticket\-benefit\ plan|tapdance\-ticket\-benefits\ plan|free\ tapdance\-ticket\-benefit\ plan|monthly\ tapdance\-ticket\-benefit\ plan|tapdance\-ticket\-benefit\ package|tapdance\-ticket\-benefits\ package|free\ tapdance\-ticket\-benefit\ package|monthly\ tapdance\-ticket\-benefit\ package|\(tapdance\-ticket\-benefit\)|\(tapdance\-ticket\-benefits\)|\(tapdance\ ticket\ benefits\)|\(tapdance\-ticket\ benefit\)|\(tapdance\-ticket\ benefits\)|tapdance\-ticket\-benefit\.\.\.|tapdance\-ticket\-benefits\.\.\.|excellent\ tapdance\ ticket\ benefit|excellent\ tapdance\ ticket\ benefits|excellent\ tapdance\-ticket\-benefit|excellent\ tapdance\-ticket\-benefits|generous\ tapdance\-ticket\-benefit|generous\ tapdance\-ticket\-benefits|a\ generous\ tapdance\ ticket\ benefit|a\ generous\ tapdance\ ticket\ benefits|a\ generous\ tapdance\-ticket\-benefit|a\ generous\ tapdance\-ticket\-benefits|the\ generous\ tapdance\ ticket\ benefit|the\ generous\ tapdance\ ticket\ benefits|the\ generous\ tapdance\-ticket\-benefit|the\ generous\ tapdance\-ticket\-benefits|great\ tapdance\-ticket\-benefit|great\ tapdance\-ticket\-benefits|fantastic\ tapdance\ ticket\ benefit|fantastic\ tapdance\ ticket\ benefits|fantastic\ tapdance\-ticket\-benefit|fantastic\ tapdance\-ticket\-benefits|amazing\ tapdance\-ticket\-benefit|amazing\ tapdance\-ticket\-benefits|superb\ tapdance\ ticket\ benefit|superb\ tapdance\ ticket\ benefits|superb\ tapdance\-ticket\-benefit|superb\ tapdance\-ticket\-benefits|outstanding\ tapdance\-ticket\-benefit|outstanding\ tapdance\-ticket\-benefits|incredible\ tapdance\ ticket\ benefit|incredible\ tapdance\ ticket\ benefits|incredible\ tapdance\-ticket\-benefit|incredible\ tapdance\-ticket\-benefits|tapdance\ ticket\ benefit\ provided\ to\ staff|tapdance\ ticket\ benefits\ provided\ to\ staff|tapdance\ ticket\ benefit\ provided\ to\ employees|tapdance\ ticket\ benefits\ provided\ to\ employees|tapdance\ ticket\ benefit\ provided\ to\ all\ staff|tapdance\ ticket\ benefits\ provided\ to\ all\ staff|tapdance\ ticket\ benefit\ provided\ to\ all\ employees|tapdance\ ticket\ benefits\ provided\ to\ all\ employees|tapdance\ ticket\ benefit\ on\ offer|tapdance\ ticket\ benefits\ on\ offer|tapdance\ ticket\ benefit\ after\ 30\ days|tapdance\ ticket\ benefits\ after\ 30\ days|tapdance\ ticket\ benefit\ after\ 60\ days|tapdance\ ticket\ benefits\ after\ 60\ days|tapdance\ ticket\ benefit\ after\ 90\ days|tapdance\ ticket\ benefits\ after\ 90\ days|tapdance\ ticket\ benefit\ after\ 3\ months|tapdance\ ticket\ benefits\ after\ 3\ months|tapdance\ ticket\ benefit\ after\ six\ months|tapdance\ ticket\ benefits\ after\ six\ months|tapdance\ ticket\ benefits\ worth\ \$500|tapdance\ ticket\ benefits\ worth\ \$100|tapdance\ ticket\ benefit\ valued\ at\ \$500|tapdance\ ticket\ benefits\ valued\ at\ \$500|tapdance\ ticket\ benefit\ worth\ 500|tapdance\ ticket\ benefits\ worth\ 500|tapdance\ ticket\ benefit\ worth\ 500\ dollars|tapdance\ ticket\ benefits\ worth\ 500\ dollars|a\ tapdance\ ticket\ benefit\ on\ offer|the\ tapdance\ ticket\ benefit\ on\ offer|tapdance﻿ticket﻿benefit|tapdance﻿ticket﻿benefits|tapdance\ ticket﻿benefit|tapdance\ ticket﻿benefits|tapdance﻿ticket\ benefit|plus\ a\ tapdance\ ticket\ benefit|plus\ a\ tapdance\ ticket\ benefits|plus\ a\ tapdance\-ticket\-benefit|plus\ a\ tapdance\-ticket\-benefits|also\ a\ tapdance\ ticket\ benefit|also\ a\ tapdance\ ticket\ benefits|also\ a\ tapdance\-ticket\-benefit|also\ a\ tapdance\-ticket\-benefits|plus\ the\ tapdance\ ticket\ benefit|plus\ the\ tapdance\ ticket\ benefits|plus\ the\ tapdance\-ticket\-benefit|plus\ the\ tapdance\-ticket\-benefits|also\ the\ tapdance\ ticket\ benefit|also\ the\ tapdance\ ticket\ benefits|also\ the\ tapdance\-ticket\-benefit|also\ the\ tapdance\-ticket\-benefits|plus\ tapdance\-ticket\-benefit|plus\ tapdance\-ticket\-benefits|also\ tapdance\-ticket\-benefit|also\ tapdance\-ticket\-benefits|tapdance\ ticket\ benefit\ worth\ up\ to\ \$500|tapdance\ ticket\ benefits\ worth\ up\ to\ \$500|tapdance\ ticket\ benefit\ worth\ up\ to\ \$100|tapdance\ ticket\ benefits\ worth\ up\ to\ \$100|tapdance\ ticket\ benefit\ worth\ up\ to\ \$250|tapdance\ ticket\ benefits\ worth\ up\ to\ \$250|tapdance\ ticket\ benefit\ worth\ up\ to\ \$1000|tapdance\ ticket\ benefits\ worth\ up\ to\ \$1000|tapdance\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|tapdance\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|tapdance\ ticket\ benefit\ on\ offer\ now|tapdance\ ticket\ benefits\ on\ offer\ now|tapdance\ ticket\ benefit\ after\ three\ months|tapdance\ ticket\ benefits\ after\ three\ months|tapdance\ ticket\ benefit\ after\ 6\ months|tapdance\ ticket\ benefits\ after\ 6\ months|tapdance\ ticket\ benefit\ after\ one\ year|tapdance\ ticket\ benefits\ after\ one\ year|tapdance\ ticket\ benefit\ after\ 1\ year|tapdance\ ticket\ benefits\ after\ 1\ year|tapdance\ ticket\ benefit\ after\ 12\ months|tapdance\ ticket\ benefits\ after\ 12\ months|tapdance\ ticket\ benefit\ from\ day\ 1|tapdance\ ticket\ benefits\ from\ day\ 1|tapdance\ ticket\ benefit\ starting\ day\ one|tapdance\ ticket\ benefits\ starting\ day\ one|tapdance\ ticket\ benefit\ after\ 90\ days\ of\ employment|tapdance\ ticket\ benefits\ after\ 90\ days\ of\ employment|tapdance\ ticket\ benefit\ provided\ to\ all\ team\ members|tapdance\ ticket\ benefits\ provided\ to\ all\ team\ members|tapdance\ ticket\ benefits\ for\ all\ team\ members|a\ tapdance\ ticket\ benefit\ worth\ \$500|the\ tapdance\ ticket\ benefit\ worth\ \$500|a\ tapdance\ ticket\ benefits\ on\ offer|the\ tapdance\ ticket\ benefits\ on\ offer|a\ tapdance\ ticket\ benefit\ on\ offer\ now|the\ tapdance\ ticket\ benefit\ on\ offer\ now|plus\ a\ tapdance\ ticket\ benefit\ program|also\ a\ tapdance\ ticket\ benefit\ program|tapdance\ ticket\ benefit\ program\ on\ offer|tapdance\ ticket\ benefits\ program\ on\ offer|tapdance\ ticket\ benefit\ perk\ on\ offer|tapdance\ ticket\ benefits\ perk\ on\ offer|tapdance\ ticket\ benefit\ etc|tapdance\ ticket\ benefits\ etc|tapdance\ ticket\ benefit\ etc\.|tapdance\ ticket\ benefits\ etc\.|tapdance\ ticket\ benefit\ provided!|tapdance\ ticket\ benefits\ provided!|tapdance\ ticket\ benefit\ as\ standard|tapdance\ ticket\ benefits\ as\ standard|tapdance\ ticket\ benefit\ included\ now|tapdance\ ticket\ benefits\ included\ now|tapdance\ ticket\ benefit\ included\ daily|tapdance\ ticket\ benefits\ included\ daily|tapdance\ ticket\ benefit\ included\ weekly|tapdance\ ticket\ benefits\ included\ weekly|tapdance\ ticket\ benefit\ included\ monthly|tapdance\ ticket\ benefits\ included\ monthly|tapdance\ ticket\ benefit\ included\ today|tapdance\ ticket\ benefits\ included\ today|tapdance\ ticket\ benefit\ provided\ now|tapdance\ ticket\ benefits\ provided\ now|tapdance\ ticket\ benefit\ provided\ daily|tapdance\ ticket\ benefits\ provided\ daily|tapdance\ ticket\ benefit\ provided\ today|tapdance\ ticket\ benefits\ provided\ today|a\ tapdance\ ticket\ benefit!|a\ tapdance\ ticket\ benefits!|the\ tapdance\ ticket\ benefit!|a\ tapdance\ ticket\ benefit\ included\ now|the\ tapdance\ ticket\ benefit\ included\ now|a\ tapdance\ ticket\ benefit\ etc|the\ tapdance\ ticket\ benefit\ etc|tapdance\-ticket\-benefit\ etc|tapdance\-ticket\-benefits\ etc|tapdance\-ticket\-benefit\ included\ now|tapdance\-ticket\-benefits\ included\ now|tapdance\ ticket\ benefit\ upon\ hire|tapdance\ ticket\ benefits\ upon\ hire|tapdance\ ticket\ benefit\ on\ hire|tapdance\ ticket\ benefits\ on\ hire|tapdance\ ticket\ benefit\ at\ hire|tapdance\ ticket\ benefits\ at\ hire|tapdance\ ticket\ benefit\ upon\ hiring|tapdance\ ticket\ benefits\ upon\ hiring|tapdance\ ticket\ benefit\ when\ hired|tapdance\ ticket\ benefits\ when\ hired|tapdance\ ticket\ benefit\ after\ hiring|tapdance\ ticket\ benefits\ after\ hiring|tapdance\ ticket\ benefit\ upon\ starting|tapdance\ ticket\ benefits\ upon\ starting|tapdance\ ticket\ benefit\ on\ starting|tapdance\ ticket\ benefits\ on\ starting|tapdance\ ticket\ benefit\ upon\ joining\ us|tapdance\ ticket\ benefits\ upon\ joining\ us|tapdance\ ticket\ benefit\ upon\ employment|tapdance\ ticket\ benefits\ upon\ employment|tapdance\ ticket\ benefit\ on\ employment|tapdance\ ticket\ benefits\ on\ employment|tapdance\ ticket\ benefit\ from\ hire|tapdance\ ticket\ benefits\ from\ hire|tapdance\ ticket\ benefit\ upon\ onboarding|tapdance\ ticket\ benefits\ upon\ onboarding|tapdance\ ticket\ benefit\ after\ onboarding|tapdance\ ticket\ benefits\ after\ onboarding|tapdance\ ticket\ benefit\ upon\ acceptance|tapdance\ ticket\ benefits\ upon\ acceptance|tapdance\ ticket\ benefit\ on\ acceptance|tapdance\ ticket\ benefits\ on\ acceptance|a\ tapdance\ ticket\ benefit\ upon\ hire|the\ tapdance\ ticket\ benefit\ upon\ hire|tapdance\-ticket\-benefit\ upon\ hire|tapdance\-ticket\-benefits\ upon\ hire)[.!)]?$/.test(x));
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
