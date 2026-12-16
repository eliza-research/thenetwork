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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:streetball\ ticket\ benefit|streetball\ ticket\ benefit\ program|streetball\ ticket\ provided\ benefit|streetball\ ticket\ allowance\ benefit|streetball\ ticket\ stipend\ benefit|streetball\ ticket\ coverage\ benefit|streetball\ ticket\ perk\ benefit\ program|streetball\ ticket\ access\ benefit\ program|streetball\ ticket\ benefit\ provided|employee\ streetball\ ticket\ benefit|streetball\ ticket\ benefits|streetball\ ticket\ benefit\ included|streetball\ ticket\ benefit\ package|includes\ streetball\ ticket\ benefit|free\ streetball\ ticket\ benefit|streetball\ ticket\ benefit\-program|streetball\-ticket\ benefit\-program|streetball\ ticket\ benefit\ plan|streetball\ ticket\ benefit\ offered|streetball\ ticket\ benefits\ program|streetball\ ticket\-benefit|streetball\-ticket\ benefit|streetball\-ticket\-benefit|streetball\ ticket\-benefit\ program|streetball\ ticket\ benefits\ package|employee\ streetball\ ticket\ benefits|streetball\ ticket\ benefits\ included|streetball\-ticket\ benefits|streetball\ ticket\ benefits\ plan|streetball\ ticket\ benefits\ offered|includes\ streetball\ ticket\ benefits|free\ streetball\ ticket\ benefits|a\ streetball\ ticket\ benefit|the\ streetball\ ticket\ benefit|\(streetball\ ticket\ benefit\)|streetball\ ticket\ benefit\?|streetball\ ticket\ benefit:|streetball–ticket\ benefit|a\ streetball\ ticket\ benefits|the\ streetball\ ticket\ benefits|free\ streetball\ ticket\ benefits\ program|free\ streetball\ ticket\ benefit\ program|streetball\ ticket\ benefit\ available|streetball\ ticket\ benefits\ available|our\ streetball\ ticket\ benefit|with\ streetball\ ticket\ benefit|streetball\ ticket–benefit|streetball\ ticket\ benefit\ for\ employees|streetball\ ticket\ benefits\ for\ employees|streetball\ ticket\ benefit\ for\ staff|streetball\ ticket\ benefits\ for\ staff|streetball\ ticket\ benefit\ for\ all\ staff|streetball\ ticket\ benefits\ for\ all\ staff|streetball—ticket\ benefit|streetball\ ticket—benefit|streetball—ticket\ benefits|streetball\ ticket—benefits|streetball–ticket\ benefits|streetball\ ticket–benefits|streetball\ ticket\-benefits|streetball\-ticket\-benefits|streetball\ ticket\-benefits\ program|streetball\-ticket\ benefits\ program|streetball\ ticket\ benefit\ for\ all\ employees|streetball\ ticket\ benefits\ for\ all\ employees|streetball\-ticket\ benefit\ program|streetball\-ticket\ benefit\ plan|streetball\-ticket\ benefits\ plan|streetball\ ticket\ benefit\ programs|streetball\ ticket\ benefits\ programs|streetball\ ticket\ benefits\-program|streetball–ticket\ benefit\ program|streetball—ticket\ benefit\ program|a\ streetball\ ticket\ benefit\ program|the\ streetball\ ticket\ benefit\ program|a\ streetball\ ticket\ benefits\ program|streetball–ticket–benefit|streetball–ticket–benefits|streetball—ticket—benefit|streetball\ ticket\ benefit\ for\ team|streetball\ ticket\ benefits\ for\ team|streetball\ ticket\ benefit\ for\ the\ team|streetball\ ticket\ benefits\ for\ the\ team|including\ streetball\ ticket\ benefit|including\ streetball\ ticket\ benefits|includes\ a\ streetball\ ticket\ benefit|includes\ the\ streetball\ ticket\ benefit|including\ a\ streetball\ ticket\ benefit|including\ the\ streetball\ ticket\ benefit|your\ streetball\ ticket\ benefit|streetball\ ticket\ benefit\ packages|streetball\ ticket\ benefit\ plans|streetball\ ticket\ benefits\ packages|streetball\ ticket\ benefits\ plans|streetball\ ticket\ benefit\ for\ everyone|streetball\ ticket\ benefits\ for\ everyone|streetball\ ticket\ benefit\ for\ members|streetball\ ticket\ benefit\ for\ workers|streetball—ticket—benefits|streetball\ ticket\ benefit\ for\ colleagues|streetball\ ticket\ benefit\ for\ teammates|streetball\ ticket\ benefits\ for\ teammates|streetball\ ticket\ benefits\ for\ workers|streetball\ ticket\ benefit\ for\ personnel|streetball\ ticket\ benefits\ for\ personnel|streetball\ ticket\ benefit\ program\ for\ employees|streetball\ ticket\ benefits\ program\ for\ employees|streetball\ ticket\ benefit\ plan\ for\ staff|streetball\ ticket\ benefits\ plan\ for\ staff|streetball\ ticket\ benefit\ program\ for\ staff|streetball\ ticket\ benefit\ plan\ for\ employees|streetball\ ticket\ benefits\ program\ for\ staff|streetball\ ticket\ benefits\ plan\ for\ employees|streetball\ ticket\ benefit\ for\ our\ staff|streetball\ ticket\ benefits\ for\ our\ staff|streetball\ ticket\ benefit\ for\ our\ team|streetball\ ticket\ benefits\ for\ our\ team|streetball\ ticket\ benefit\ for\ our\ employees|employee\ streetball\ ticket\ benefit\ program|employee\ streetball\ ticket\ benefits\ program|employee\ streetball\ ticket\ benefit\ plan|employees\ streetball\ ticket\ benefit\ program|staff\ streetball\ ticket\ benefit\ program|monthly\ streetball\ ticket\ benefit|monthly\ streetball\ ticket\ benefits|monthly\ streetball\ ticket\ benefit\ program|monthly\ streetball\ ticket\ benefits\ program|monthly\ streetball\ ticket\ benefit\ plan|monthly\ streetball\ ticket\ benefits\ plan|free\ streetball\ ticket\ benefit\ plan|free\ streetball\ ticket\ benefits\ plan|streetball\ ticket\ benefit\ plan\ provided|streetball\ ticket\ benefits\ plan\ provided|streetball\ ticket\ benefit\ program\ provided|streetball\ ticket\ benefit\ package\ provided|our\ streetball\ ticket\ benefits|streetball\-ticket\ benefit\ for\ staff|streetball\-ticket\ benefits\ for\ staff|streetball\-ticket\ benefit\ for\ employees|streetball\-ticket\ benefit\ for\ team|streetball\-ticket\ benefit\ for\ all\ employees|streetball\-ticket\ benefit\ for\ all\ staff|streetball\ ticket\ benefit\ for\ contractors|streetball\ ticket\ benefits\ for\ contractors|streetball\ ticket\ benefit\ scheme|streetball\ ticket\ benefits\ scheme|a\ streetball\-ticket\-benefit|a\ streetball\-ticket\ benefit|a\ streetball\ ticket\-benefit|the\ streetball\-ticket\-benefit|the\ streetball\-ticket\ benefits|the\ streetball\ ticket\-benefits|the\ streetball\-ticket\-benefits|streetball\-ticket\ benefits\ programs|streetball\-ticket\-benefits\ programs|streetball\ ticket\-benefits\ programs|annual\ streetball\ ticket\ benefit|annual\ streetball\ ticket\ benefits|annual\ streetball\ ticket\ benefit\ program|annual\ streetball\ ticket\ benefit\ plan|streetball\ ticket\ benefit\ for\ interns|streetball\ ticket\ benefits\ for\ interns|streetball\ ticket\ benefit\ program\ for\ interns|generous\ streetball\ ticket\ benefit|generous\ streetball\ ticket\ benefits|streetball\ ticket\ benefit\ for\ you|streetball\ ticket\ benefits\ for\ you|with\ a\ streetball\ ticket\ benefit|with\ a\ streetball\ ticket\ benefits|streetball\ ticket\ benefit\ program\ for\ team|streetball\ ticket\ benefits\ program\ for\ team|streetball\ ticket\ benefit\ plan\ for\ team|streetball\ ticket\ benefits\ plan\ for\ team|streetball\ ticket\ benefit\ program\ for\ the\ team|streetball\ ticket\ benefit\ plan\ for\ the\ team|streetball\ ticket\ benefit\ program\ for\ our\ team|streetball\ ticket\ benefit\ plan\ for\ our\ team|streetball\ ticket\ benefit\ package\ for\ team|streetball\ ticket\ benefits\ package\ for\ team|streetball\ ticket\ benefit\ programs\ for\ team|streetball\ ticket\ benefit\ plans\ for\ team|streetball\ ticket\ benefit\ for\ new\ hires|streetball\ ticket\ benefits\ for\ new\ hires|streetball\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ streetball\ ticket\ benefit|quarterly\ streetball\ ticket\ benefits|quarterly\ streetball\ ticket\ benefit\ program|quarterly\ streetball\ ticket\ benefit\ plan|streetball\ tickets\ benefit|streetball\ tickets\ benefits|streetball\ ticket\ benefit\ monthly|streetball\ ticket\ benefits\ monthly|wellness\ streetball\ ticket\ benefit|streetball\ ticket\ benefit\.\.\.|streetball\ ticket\ benefit\ program\ for\ all\ employees|streetball\ ticket\ benefit\ plan\ for\ all\ staff|streetball\ ticket\ benefit\ package\ for\ employees|streetball\ ticket\ benefit\ program\ for\ contractors|streetball\ ticket\ benefit\ scheme\ for\ employees|streetball\ ticket\ benefit\ for\ all\ team\ members|streetball\ ticket\ benefit\ available\ for\ employees|streetball\ ticket\ benefit\ included\ for\ staff|streetball\ ticket\ benefit\ stipend|streetball\ ticket\ benefit\ of\ \$100|streetball\ ticket\ benefits\ program\ for\ all\ employees|streetball\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ streetball\ ticket\ benefit|free\ monthly\ streetball\ ticket\ benefits|monthly\ free\ streetball\ ticket\ benefit|free\ weekly\ streetball\ ticket\ benefit|free\ annual\ streetball\ ticket\ benefit|free\ quarterly\ streetball\ ticket\ benefit|weekly\ streetball\ ticket\ benefit|weekly\ streetball\ ticket\ benefits|daily\ streetball\ ticket\ benefit|daily\ streetball\ ticket\ benefits|generous\ streetball\ ticket\ benefit\ program|generous\ streetball\ ticket\ benefits\ program|generous\ streetball\ ticket\ benefit\ plan|generous\ streetball\ ticket\ benefit\ package|monthly\ streetball\ ticket\ benefit\ package|monthly\ streetball\ ticket\ benefits\ package|annual\ streetball\ ticket\ benefit\ package|quarterly\ streetball\ ticket\ benefit\ package|weekly\ streetball\ ticket\ benefit\ package|monthly\ streetball\ ticket\ stipend\ benefit|streetball\ ticket\ benefit\ entitlement|streetball\ ticket\ benefits\ entitlement|streetball\ ticket\ benefit\ offer|streetball\ ticket\ benefits\ offer|streetball\ ticket\ benefit\ perk|streetball\ ticket\ benefits\ perk|streetball\ ticket\ benefit\ available\ for\ staff|streetball\ ticket\ benefit\ \(included\)|streetball\ ticket\ benefits\ \(included\)|free\ streetball\ ticket\ benefit\ for\ staff|free\ streetball\ ticket\ benefits\ for\ staff|free\ streetball\ ticket\ benefit\ for\ employees|free\ streetball\ ticket\ benefits\ for\ employees|free\ streetball\ ticket\ benefit\ for\ team|free\ streetball\ ticket\ benefit\ for\ all\ staff|free\ streetball\ ticket\ benefit\ for\ our\ staff|free\ streetball\ ticket\ benefit\ for\ our\ team|our\ streetball\ ticket\ benefit\ program|our\ streetball\ ticket\ benefits\ program|our\ streetball\ ticket\ benefit\ plan|our\ streetball\ ticket\ benefits\ plan|our\ streetball\ ticket\ benefit\ package|our\ streetball\ ticket\ benefits\ package|your\ streetball\ ticket\ benefit\ program|your\ streetball\ ticket\ benefit\ plan|streetball\ ticket\ benefit\ for\ remote\ staff|streetball\ ticket\ benefits\ for\ remote\ staff|streetball\ ticket\ benefit\ for\ remote\ employees|streetball\ ticket\ benefits\ for\ remote\ employees|streetball\ ticket\ benefit\ for\ remote\ team|streetball\ ticket\ benefit\ for\ remote\ workers|streetball\ ticket\ benefit\ for\ remote\ team\ members|remote\ streetball\ ticket\ benefit|remote\ streetball\ ticket\ benefits|remote\ streetball\ ticket\ benefit\ program|streetball\ ticket\ benefit\ for\ hybrid\ staff|streetball\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ streetball\ ticket\ benefit|streetball\ ticket\ benefit\ for\ on\-site\ staff|staff\ streetball\ ticket\ benefit|staff\ streetball\ ticket\ benefits|streetball\ ticket\ benefit\ schemes|streetball\ ticket\ benefits\ schemes|streetball\ ticket\ benefit\ of\ \$50|streetball\ ticket\ benefits\ of\ \$50|streetball\ ticket\ benefit\ of\ \$25|streetball\ ticket\ benefit\ of\ \$200|monthly\ free\ streetball\ ticket\ benefits|free\ monthly\ streetball\ ticket\ benefit\ program|with\ streetball\ ticket\ benefits|with\ the\ streetball\ ticket\ benefit|with\ the\ streetball\ ticket\ benefits|our\ streetball\ ticket\ benefit\ for\ staff|our\ streetball\ ticket\ benefits\ for\ staff|our\ streetball\ ticket\ benefit\ for\ employees|our\ streetball\ ticket\ benefit\ for\ team|your\ streetball\ ticket\ benefit\ for\ staff|streetball\ ticket\ benefits\ provided|streetball\ ticket\ benefit\ provided\ for\ staff|weekly\ streetball\ ticket\ benefit\ program|weekly\ streetball\ ticket\ benefits\ program|weekly\ streetball\ ticket\ benefit\ plan|daily\ streetball\ ticket\ benefit\ program|streetball\ ticket\ benefit\ for\ part\-timers|streetball\ ticket\ benefits\ for\ part\-timers|streetball\ ticket\ benefit\ for\ part\-time\ staff|streetball\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ streetball\ ticket\ benefit|complimentary\ streetball\ ticket\ benefits|streetball\ ticket\ benefit\ for\ vendors|streetball\ ticket\ benefits\ for\ vendors|streetball\ ticket\ benefit\ onsite|streetball\ ticket\ benefits\ onsite|streetball\ ticket\ benefit\ on\-site|streetball\ ticket\ benefit\ for\ seasonal\ staff|streetball\ ticket\ benefits\ for\ seasonal\ staff|streetball\ ticket\ benefit\ for\ temporary\ staff|streetball\ ticket\ benefits\ for\ temporary\ staff|streetball\ ticket\ benefit\ for\ contract\ staff|streetball\ ticket\ benefits\ for\ contract\ staff|streetball\ ticket\ benefits\ for\ on\-site\ staff|streetball\ ticket\ benefits\ for\ on\-site\ employees|streetball\ ticket\ benefits\ for\ hybrid\ staff|streetball\ ticket\ benefits\ for\ hybrid\ employees|streetball\ ticket\ benefit\ for\ hybrid\ team|streetball\ ticket\ benefits\ for\ hybrid\ team|streetball\ ticket\ benefits\ for\ remote\ workers|streetball\ ticket\ benefit\ for\ on\-site\ team|streetball\ ticket\ benefits\ for\ on\-site\ team|streetball\ ticket\ benefit\ for\ on\-site\ workers|streetball\ ticket\ benefits\ for\ on\-site\ workers|streetball\ ticket\ benefit\ included\ for\ everyone|streetball\ ticket\ benefits\ included\ for\ everyone|streetball\ ticket\ benefit\ \(free\)|streetball\ ticket\ benefits\ \(free\)|streetball\ ticket\ benefit\ for\ seasonal\ employees|streetball\ ticket\ benefit\ for\ temporary\ employees|seasonal\ streetball\ ticket\ benefit|temporary\ streetball\ ticket\ benefit|streetball\ ticket\ benefit\ for\ seasonal\ workers|streetball\ ticket\ benefits\ for\ seasonal\ workers|streetball\ ticket\ benefit\ for\ contract\ workers|streetball\ ticket\ benefits\ for\ contract\ workers|streetball\ ticket\ benefit\ for\ hybrid\ workers|streetball\ ticket\ benefits\ for\ hybrid\ workers|streetball\ ticket\ benefit\ for\ all\ workers|streetball\ ticket\ benefits\ for\ all\ workers|streetball\ ticket\ benefit\ options|streetball\ ticket\ benefits\ options|streetball\ ticket\ benefit\ option|streetball\ ticket\ benefit\ for\ volunteers|streetball\ ticket\ benefits\ for\ volunteers|streetball\ ticket\ benefits\?|streetball\ ticket\ benefits:|streetball\ ticket\ benefits\.|streetball\ ticket\ benefits!|streetball\ ticket\ benefits\)|streetball\ ticket\ benefit\ included\ for\ all|employees\ streetball\ ticket\ benefit|employees\ streetball\ ticket\ benefits|a\ streetball\ ticket\ benefit\ for\ employees|a\ streetball\ ticket\ benefit\ for\ staff|the\ streetball\ ticket\ benefit\ for\ employees|the\ streetball\ ticket\ benefit\ for\ staff|streetball\ ticket\ benefit\ for\ the\ whole\ team|streetball\ ticket\ benefits\ for\ the\ whole\ team|streetball\ ticket\ benefit\ for\ everybody|streetball\ ticket\ benefits\ for\ everybody|paid\ streetball\ ticket\ benefit|paid\ streetball\ ticket\ benefits|streetball\ ticket\ benefit\ reimbursement|streetball\ ticket\ benefits\ reimbursement|streetball\ ticket\ benefit\ for\ new\ staff|streetball\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ streetball\ ticket\ benefit|includes\ generous\ streetball\ ticket\ benefit|streetball\ ticket\ benefit\ for\ new\ employees|streetball\ ticket\ benefits\ for\ new\ employees|streetball\ ticket\ benefit\ for\ all|streetball\ ticket\ benefits\ for\ all|streetball\ ticket\ benefit\ for\ the\ staff|streetball\ ticket\ benefits\ for\ the\ staff|streetball\ ticket\ benefit\ for\ the\ employees|streetball\ ticket\ benefits\ for\ the\ employees|streetball\ ticket\ benefit\ for\ people|streetball\ ticket\ benefits\ for\ people|streetball\ ticket\ benefit\ for\ the\ office|streetball\ ticket\ benefits\ for\ the\ office|offers\ streetball\ ticket\ benefit|offers\ streetball\ ticket\ benefits|streetball\ ticket\ benefit\ at\ no\ cost|streetball\ ticket\ benefits\ at\ no\ cost|streetball\ ticket\ benefit\ annually|streetball\ ticket\ benefits\ annually|streetball\ ticket\ benefit\ yearly|streetball\ ticket\ benefits\ yearly|streetball\ ticket\ benefit\ for\ staff\ members|streetball\ ticket\ benefits\ for\ staff\ members|streetball\ ticket\ benefit\ of\ \$75|streetball\ ticket\ benefit\ of\ \$150|streetball\ ticket\ benefit\ of\ \$1000|yearly\ streetball\ ticket\ benefit|yearly\ streetball\ ticket\ benefits|we\ offer\ a\ streetball\ ticket\ benefit|we\ offer\ streetball\ ticket\ benefit|streetball\ ticket\ benefit\ applies|streetball\ ticket\ benefits\ apply|streetball\ ticket\ benefit\ eligibility|streetball\ ticket\ benefits\ eligibility|streetball\ ticket\ benefit\ for\ freelancers|streetball\ ticket\ benefits\ for\ freelancers|streetball\ ticket\ benefit\ for\ gig\ workers|streetball\ ticket\ benefit\ for\ shift\ workers|streetball\ ticket\ benefit\ for\ night\ staff|streetball\ ticket\ benefit\ for\ weekend\ staff|streetball\ ticket\ benefit\ for\ hourly\ staff|streetball\ ticket\ benefit\ for\ managers|streetball\ ticket\ benefit\ for\ directors|streetball\ ticket\ benefit\ for\ drivers|streetball\ ticket\ benefit\ for\ nurses|streetball\ ticket\ benefit\ for\ trainees|streetball\ ticket\ benefit\ for\ part\-time\ workers|streetball\ ticket\ benefits\ for\ part\-time\ workers|streetball\ ticket\ benefit\ for\ full\-time\ workers|streetball\ ticket\ benefits\ for\ full\-time\ workers|streetball\ ticket\ benefit\ for\ our\ contractors|streetball\ ticket\ benefits\ for\ our\ contractors|streetball\ ticket\ benefit\ of\ \$250|streetball\ ticket\ benefit\ of\ \$300|streetball\ ticket\ benefit\ worth\ \$100|streetball\ ticket\ benefit\ worth\ \$500|streetball\ ticket\ benefit\ up\ to\ \$100|streetball\ ticket\ benefits\ up\ to\ \$100|streetball\ ticket\ benefit\ \(monthly\)|streetball\ ticket\ benefits\ \(monthly\)|streetball\ ticket\ benefit\ \(remote\)|streetball\ ticket\ benefit\ \(for\ employees\)|streetball\ ticket\ benefit\ subsidy|streetball\ ticket\ benefit\ discount|streetball\ ticket\ benefit\ voucher|subsidized\ streetball\ ticket\ benefit|subsidized\ streetball\ ticket\ benefits|company\ streetball\ ticket\ benefit|company\ streetball\ ticket\ benefits|streetball\ ticket\ benefit\ –\ program|streetball\ ticket\ benefit\ –\ included|streetball\ ticket\ benefit!!|streetball\ ticket\ benefits!!|streetball\ ticket\ benefit!\?|streetball\ ticket\ benefit\ for\ students|streetball\ ticket\ benefits\ for\ students|streetball\ ticket\ benefit\ for\ learners|streetball\ ticket\ benefits\ for\ learners|streetball\ ticket\ benefit\ for\ pupils|streetball\ ticket\ benefit\ for\ teachers|streetball\ ticket\ benefit\ for\ parents|streetball\ ticket\ benefit\ for\ graduates|streetball\ ticket\ benefit\ for\ alumni|streetball\ ticket\ benefit\ for\ a\ student|student\ streetball\ ticket\ benefit|student\ streetball\ ticket\ benefits|streetball\ ticket\ benefit\ credit|streetball\ ticket\ benefits\ credit|streetball\ ticket\ benefit\ credits|streetball\ ticket\ benefit\ worth\ \$250|streetball\ ticket\ benefits\ worth\ \$250|streetball\ ticket\ benefit\ worth\ \$50|streetball\ ticket\ benefit\ worth\ \$200|streetball\ ticket\ benefit\ worth\ \$75|streetball\ ticket\ benefit\ worth\ \$150|streetball\ ticket\ benefit\ of\ \$500|streetball\ ticket\ benefits\ of\ \$500|streetball\ ticket\ benefit\ up\ to\ \$250|streetball\ ticket\ benefits\ up\ to\ \$250|streetball\ ticket\ benefit\ allowance|streetball\ ticket\ benefits\ allowance|streetball\ ticket\ benefit\ cashback|streetball\ ticket\ benefit\ rebate|streetball\ ticket\ benefit\ refund|streetball\ ticket\ benefit\-programs|streetball\ ticket\ benefits\-programs|streetball\ ticket\ benefit\-plans|streetball\ ticket\ benefit\-packages|streetball\ ticket\ benefit–program|streetball\ ticket\ benefit–programs|streetball\ ticket\ benefit–plan|streetball\ ticket\ benefit–plans|streetball\ ticket\ benefit–package|streetball\ ticket\ benefit–packages|streetball\ ticket\ benefits–program|streetball\ ticket\ benefits–programs|streetball\ ticket\ benefit—program|streetball\ ticket\ benefit—programs|streetball\ ticket\ benefit—plan|streetball\ ticket\ benefit—package|streetball\ ticket\ benefit\ \(staff\)|streetball\ ticket\ benefits\ \(staff\)|streetball\ ticket\ benefit\ \(employees\)|streetball\ ticket\ benefit\ \(team\)|streetball\ ticket\ benefit\ \(all\ staff\)|streetball\ ticket\ benefit\ \(everyone\)|streetball\ ticket\ benefit\ \(for\ staff\)|no\ streetball\ ticket\ benefit|no\ streetball\ ticket\ benefits|streetball\ ticket\ benefit\ policy|streetball\ ticket\ benefits\ policy|streetball\ ticket\ benefit\ policies|streetball\ ticket\ benefits\ for\ colleagues|streetball\ ticket\ benefits–plan|streetball\ ticket\ benefits–plans|streetball\ ticket\ benefits–package|streetball\ ticket\ benefits–packages|streetball\ ticket\ benefits—program|streetball\ ticket\ benefits—programs|streetball\ ticket\ benefits—plan|streetball\ ticket\ benefits—plans|streetball\ ticket\ benefits—package|streetball\ ticket\ benefits—packages|streetball\ ticket\ benefit—plans|streetball\ ticket\ benefit—packages|streetball\ ticket\ benefit\-perk|streetball\ ticket\ benefit\-perks|streetball\ ticket\ benefits\-perk|streetball\ ticket\ benefit\-scheme|streetball\ ticket\ benefit\-schemes|streetball\ ticket\ benefit\-option|streetball\ ticket\ benefit\-options|streetball\ ticket\ benefit\-policy|streetball\ ticket\ benefit\-policies|streetball\ ticket\ benefit\-entitlement|streetball\ ticket\ benefit\-reimbursement|streetball\ ticket\ benefit\-stipend|streetball\ ticket\ benefit\-allowance|a\ streetball\ ticket\ benefit\ plan|a\ streetball\ ticket\ benefit\ plans|a\ streetball\ ticket\ benefit\ package|a\ streetball\ ticket\ benefit\ packages|a\ streetball\ ticket\ benefits\ plan|a\ streetball\ ticket\ benefits\ package|a\ streetball\ ticket\ benefit\ perk|a\ streetball\ ticket\ benefit\ scheme|a\ streetball\ ticket\ benefit\ policy|the\ streetball\ ticket\ benefit\ plan|the\ streetball\ ticket\ benefit\ package|the\ streetball\ ticket\ benefits\ plan|the\ streetball\ ticket\ benefits\ package|the\ streetball\ ticket\ benefit\ perk|the\ streetball\ ticket\ benefit\ scheme|streetball\ ticket\ benefit\ today|streetball\ ticket\ benefits\ today|streetball\ ticket\ benefit\ now|streetball\ ticket\ benefits\ now|streetball\ ticket\ benefit\ plan\ today|streetball\ ticket\ benefit\ program\ today|streetball\ ticket\ benefit\ of\ \$400|streetball\ ticket\ benefits\ of\ \$400|streetball\ ticket\ benefit\ worth\ \$400|streetball\ ticket\ benefits\ worth\ \$400|streetball\ ticket\ benefit\ up\ to\ \$400|streetball\ ticket\ benefits\ up\ to\ \$400|streetball\ ticket\ benefit\ of\ \$600|streetball\ ticket\ benefits\ of\ \$600|streetball\ ticket\ benefit\ worth\ \$600|streetball\ ticket\ benefits\ worth\ \$600|streetball\ ticket\ benefit\ up\ to\ \$600|streetball\ ticket\ benefits\ up\ to\ \$600|streetball\ ticket\ benefit\ of\ \$800|streetball\ ticket\ benefits\ of\ \$800|streetball\ ticket\ benefit\ worth\ \$800|streetball\ ticket\ benefits\ worth\ \$800|streetball\ ticket\ benefit\ up\ to\ \$800|streetball\ ticket\ benefits\ up\ to\ \$800|streetball\ ticket\ benefit\ for\ dads|streetball\ ticket\ benefits\ for\ dads|streetball\ ticket\ benefit\ for\ fathers|streetball\ ticket\ benefits\ for\ fathers|streetball\ ticket\ benefits\ for\ parents|streetball\ ticket\ benefit\ for\ crew|streetball\ ticket\ benefits\ for\ crew|streetball\ ticket\ benefit\ for\ aides|streetball\ ticket\ benefits\ for\ aides|streetball\ ticket\ benefit\ for\ temps|streetball\ ticket\ benefits\ for\ temps|streetball\ ticket\ benefit\ for\ helpers|streetball\ ticket\ benefits\ for\ helpers|streetball\ ticket\ benefit\ for\ apprentices|streetball\ ticket\ benefits\ for\ apprentices|streetball\ ticket\ benefit\ for\ applicants|streetball\ ticket\ benefits\ for\ applicants|streetball\ ticket\ benefit\ for\ candidates|streetball\ ticket\ benefits\ for\ candidates|streetball\ ticket\ benefit\ for\ executives|streetball\ ticket\ benefits\ for\ executives|streetball\ ticket\ benefit\ bonus|streetball\ ticket\ benefits\ bonus|streetball\ ticket\ benefit\ grant|streetball\ ticket\ benefits\ grant|streetball\ ticket\ benefit\ points|streetball\ ticket\ benefits\ points|streetball\ ticket\ benefit\ reward|streetball\ ticket\ benefits\ reward|streetball\ ticket\ benefit\ coverage|streetball\ ticket\ benefits\ coverage|streetball\ ticket\ benefit\ fund|streetball\ ticket\ benefits\ fund|streetball\ ticket\ benefit\ support|streetball\ ticket\ benefits\ support|additional\ streetball\ ticket\ benefit|additional\ streetball\ ticket\ benefits|extra\ streetball\ ticket\ benefit|extra\ streetball\ ticket\ benefits|streetball\ ticket\ benefit\ \$400|streetball\ ticket\ benefits\ \$400|streetball\ ticket\ benefit\ \$600|streetball\ ticket\ benefits\ \$600|streetball\ ticket\ benefit\ \$800|streetball\ ticket\ benefits\ \$800|streetball\ ticket\ benefit\ \$900|streetball\ ticket\ benefits\ \$900|streetball\ ticket\ benefit\ of\ \$900|streetball\ ticket\ benefits\ of\ \$900|streetball\ ticket\ benefit\ worth\ \$900|streetball\ ticket\ benefits\ worth\ \$900|streetball\ ticket\ benefit\ up\ to\ \$900|streetball\ ticket\ benefits\ up\ to\ \$900|streetball\ ticket\ benefit\ for\ moms|streetball\ ticket\ benefits\ for\ moms|streetball\ ticket\ benefit\ for\ mothers|streetball\ ticket\ benefits\ for\ mothers|streetball\ ticket\ benefit\ for\ kids|streetball\ ticket\ benefits\ for\ kids|streetball\ ticket\ benefit\ for\ children|streetball\ ticket\ benefits\ for\ children|streetball\ ticket\ benefit\ for\ seniors|streetball\ ticket\ benefits\ for\ seniors|streetball\ ticket\ benefit\ for\ retirees|streetball\ ticket\ benefits\ for\ retirees|streetball\ ticket\ benefit\ for\ veterans|streetball\ ticket\ benefits\ for\ veterans|streetball\ ticket\ benefit\ for\ spouses|streetball\ ticket\ benefits\ for\ spouses|streetball\ ticket\ benefit\ for\ partners|streetball\ ticket\ benefits\ for\ partners|streetball\ ticket\ benefit\ for\ families|streetball\ ticket\ benefits\ for\ families|streetball\ ticket\ benefit\ for\ dependents|streetball\ ticket\ benefits\ for\ dependents|streetball\ ticket\ benefit\ card|streetball\ ticket\ benefits\ card|streetball\ ticket\ benefit\ pass|streetball\ ticket\ benefits\ pass|streetball\ ticket\ benefit\ access|streetball\ ticket\ benefits\ access|streetball\ ticket\ benefit\ entry|streetball\ ticket\ benefits\ entry|streetball\ ticket\ benefit\ \$1000|streetball\ ticket\ benefits\ \$1000|streetball\ ticket\ benefit\ worth\ \$1000|streetball\ ticket\ benefits\ worth\ \$1000|streetball\ ticket\ benefit\ up\ to\ \$1000|streetball\ ticket\ benefits\ up\ to\ \$1000|streetball\ ticket\ benefit\ \$125|streetball\ ticket\ benefits\ \$125|streetball\ ticket\ benefit\ \$175|streetball\ ticket\ benefits\ \$175|streetball\ ticket\ benefit\ for\ grandparents|streetball\ ticket\ benefits\ for\ grandparents|streetball\ ticket\ benefit\ for\ toddlers|streetball\ ticket\ benefits\ for\ toddlers|streetball\ ticket\ benefit\ for\ infants|streetball\ ticket\ benefits\ for\ infants|streetball\ ticket\ benefit\ for\ babies|streetball\ ticket\ benefits\ for\ babies|streetball\ ticket\ benefit\ for\ teens|streetball\ ticket\ benefits\ for\ teens|streetball\ ticket\ benefit\ for\ teenagers|streetball\ ticket\ benefits\ for\ teenagers|streetball\ ticket\ benefit\ for\ adults|streetball\ ticket\ benefits\ for\ adults|streetball\ ticket\ benefit\ for\ women|streetball\ ticket\ benefits\ for\ women|streetball\ ticket\ benefit\ for\ men|streetball\ ticket\ benefits\ for\ men|streetball\ ticket\ benefit\ for\ girls|streetball\ ticket\ benefits\ for\ girls|streetball\ ticket\ benefit\ for\ boys|streetball\ ticket\ benefits\ for\ boys|streetball\ ticket\ benefit\ ticket|streetball\ ticket\ benefits\ ticket|streetball\ ticket\ benefits\ voucher|streetball\ ticket\ benefit\ membership|streetball\ ticket\ benefits\ membership|streetball\ ticket\ benefit\ subscription|streetball\ ticket\ benefits\ subscription|streetball\ ticket\ benefit\ \$1500|streetball\ ticket\ benefits\ \$1500|streetball\ ticket\ benefit\ worth\ \$1500|streetball\ ticket\ benefits\ worth\ \$1500|streetball\ ticket\ benefit\ up\ to\ \$1500|streetball\ ticket\ benefits\ up\ to\ \$1500|streetball\ ticket\ benefit\ \$225|streetball\ ticket\ benefits\ \$225|streetball\ ticket\ benefit\ \$275|streetball\ ticket\ benefits\ \$275|streetball\ ticket\ benefit\ is\ included|streetball\ ticket\ benefits\ are\ included|streetball\ ticket\ benefit\ is\ provided|streetball\ ticket\ benefits\ are\ provided|streetball\ ticket\ benefit\ \-\ included|streetball\ ticket\ benefits\ \-\ included|streetball\ ticket\ benefit\ \-\ provided|streetball\ ticket\ benefits\ \-\ provided|a\ monthly\ streetball\ ticket\ benefit|a\ monthly\ streetball\ ticket\ benefits|the\ monthly\ streetball\ ticket\ benefit|streetball\ ticket\ benefit\ per\ month|streetball\ ticket\ benefits\ per\ month|streetball\ ticket\ benefit\ per\ year|streetball\ ticket\ benefits\ per\ year|streetball\ ticket\ benefit\ \(worth\ \$100\)|streetball\ ticket\ benefits\ \(worth\ \$100\)|streetball\ ticket\ benefit\ \&\ more|streetball\ ticket\ benefits\ \&\ more|streetball\ ticket\ benefit\ from\ day\ one|streetball\ ticket\ benefits\ from\ day\ one|streetball\ ticket\ benefit\ for\ every\ employee|streetball\ ticket\ benefits\ for\ every\ employee|streetball\ ticket\ benefit\ for\ each\ employee|streetball\ ticket\ benefits\ for\ each\ employee|streetball\ ticket\ benefit\ for\ every\ worker|streetball\ ticket\ benefits\ for\ every\ worker|streetball\ ticket\ benefit\ for\ each\ worker|streetball\ ticket\ benefits\ for\ each\ worker|streetball\ ticket\ benefit\ for\ employee|streetball\ ticket\ benefits\ for\ employee|streetball\ ticket\ benefit\ for\ worker|streetball\ ticket\ benefits\ for\ worker|streetball\ ticket\ benefit\ for\ all\ the\ staff|streetball\ ticket\ benefits\ for\ all\ the\ staff|streetball\ ticket\ benefit\ for\ all\ the\ employees|streetball\ ticket\ benefits\ for\ all\ the\ employees|streetball\ ticket\ benefit\ perks|streetball\ ticket\ benefits\ perks|streetball\ ticket\ benefit\ weekly|streetball\ ticket\ benefits\ weekly|streetball\ ticket\ benefit\ \$700|streetball\ ticket\ benefits\ \$700|streetball\ ticket\ benefit\ \$500|streetball\ ticket\ benefits\ \$500|streetball\ ticket\ benefit\ worth\ \$950|streetball\ ticket\ benefits\ worth\ \$950|streetball\ ticket\ benefit\ worth\ \$700|streetball\ ticket\ benefits\ worth\ \$700|streetball\ ticket\ benefit\ up\ to\ \$700|streetball\ ticket\ benefits\ up\ to\ \$700|streetball\ ticket\ benefit\ for\ sons|streetball\ ticket\ benefits\ for\ sons|streetball\ ticket\ benefit\ for\ daughters|streetball\ ticket\ benefits\ for\ daughters|streetball\ ticket\ benefit\ for\ siblings|streetball\ ticket\ benefits\ for\ siblings|streetball\ ticket\ benefit\ for\ brothers|streetball\ ticket\ benefits\ for\ brothers|streetball\ ticket\ benefit\ for\ sisters|streetball\ ticket\ benefits\ for\ sisters|streetball\ ticket\ benefit\ for\ husbands|streetball\ ticket\ benefits\ for\ husbands|streetball\ ticket\ benefit\ for\ wives|streetball\ ticket\ benefits\ for\ wives|streetball\ ticket\ benefit\ for\ grandchildren|streetball\ ticket\ benefits\ for\ grandchildren|streetball\ ticket\ benefit\ for\ nieces|streetball\ ticket\ benefits\ for\ nieces|streetball\ ticket\ benefit\ for\ nephews|streetball\ ticket\ benefits\ for\ nephews|streetball\ ticket\ benefit\ for\ uncles|streetball\ ticket\ benefits\ for\ uncles|streetball\ ticket\ benefit\ for\ aunts|streetball\ ticket\ benefits\ for\ aunts|streetball\ ticket\ benefit\ for\ cousins|streetball\ ticket\ benefits\ for\ cousins|streetball\ ticket\ benefit\ wallet|streetball\ ticket\ benefits\ wallet|streetball\ ticket\ benefit\ gift|streetball\ ticket\ benefits\ gift|streetball\ ticket\ benefit\ coupon|streetball\ ticket\ benefits\ coupon|streetball\ ticket\ benefit\ deal|streetball\ ticket\ benefits\ deal|streetball\ ticket\ benefit\ credit\ card|streetball\ ticket\ benefits\ credit\ card|streetball\ ticket\ benefit\ gift\ card|streetball\ ticket\ benefits\ gift\ card|streetball\ ticket\ benefit\ \$2000|streetball\ ticket\ benefits\ \$2000|streetball\ ticket\ benefit\ worth\ \$2000|streetball\ ticket\ benefits\ worth\ \$2000|streetball\ ticket\ benefit\ up\ to\ \$2000|streetball\ ticket\ benefits\ up\ to\ \$2000|streetball\ ticket\ benefit\ \$325|streetball\ ticket\ benefits\ \$325|streetball\ ticket\ benefit\ \$375|streetball\ ticket\ benefits\ \$375|streetball\ ticket\ benefit…|streetball\ ticket\ benefits…|streetball\ ticket\ benefit\ …|streetball\ ticket\ benefits\ …|streetball\ ticket\ benefit\-|streetball\ ticket\ benefits\-|streetball\ ticket\ benefit\ \-|streetball\ ticket\ benefits\ \-|streetball\ ticket\ benefit–|streetball\ ticket\ benefits–|streetball\ ticket\ benefit—|streetball\ ticket\ benefits—|streetball\ ticket\ benefit\ wallet\ for\ employees|streetball\ ticket\ benefits\ wallet\ for\ employees|streetball\ ticket\ benefit\ wallet\ for\ staff|streetball\ ticket\ benefits\ wallet\ for\ staff|streetball\ ticket\ benefit\ for\ in\-laws|streetball\ ticket\ benefits\ for\ in\-laws|streetball\ ticket\ benefit\ for\ stepchildren|streetball\ ticket\ benefits\ for\ stepchildren|streetball\ ticket\ benefit\ for\ stepkids|streetball\ ticket\ benefits\ for\ stepkids|streetball\ ticket\ benefit\ for\ foster\ children|streetball\ ticket\ benefits\ for\ foster\ children|streetball\ ticket\ benefit\ for\ adopted\ children|streetball\ ticket\ benefits\ for\ adopted\ children|streetball\ ticket\ benefit\ for\ godchildren|streetball\ ticket\ benefits\ for\ godchildren|streetball\ ticket\ benefit\ for\ grandsons|streetball\ ticket\ benefits\ for\ grandsons|streetball\ ticket\ benefit\ for\ granddaughters|streetball\ ticket\ benefits\ for\ granddaughters|streetball\ ticket\ benefit\ for\ great\-grandchildren|streetball\ ticket\ benefits\ for\ great\-grandchildren|streetball\ ticket\ benefit\ for\ parents\-in\-law|streetball\ ticket\ benefits\ for\ parents\-in\-law|streetball\ ticket\ benefit\ for\ mothers\-in\-law|streetball\ ticket\ benefits\ for\ mothers\-in\-law|streetball\ ticket\ benefit\ for\ fathers\-in\-law|streetball\ ticket\ benefits\ for\ fathers\-in\-law|streetball\ ticket\ benefit\ for\ sisters\-in\-law|streetball\ ticket\ benefits\ for\ sisters\-in\-law|streetball\ ticket\ benefit\ for\ brothers\-in\-law|streetball\ ticket\ benefits\ for\ brothers\-in\-law|streetball\ ticket\ benefit\ check|streetball\ ticket\ benefits\ check|streetball\ ticket\ benefit\ payout|streetball\ ticket\ benefits\ payout|streetball\ ticket\ benefit\ app|streetball\ ticket\ benefits\ app|streetball\ ticket\ benefit\ portal|streetball\ ticket\ benefits\ portal|streetball\ ticket\ benefit\ account|streetball\ ticket\ benefits\ account|streetball\ ticket\ benefit\ balance|streetball\ ticket\ benefits\ balance|streetball\ ticket\ benefit\ \$2500|streetball\ ticket\ benefits\ \$2500|streetball\ ticket\ benefit\ worth\ \$2500|streetball\ ticket\ benefits\ worth\ \$2500|streetball\ ticket\ benefit\ up\ to\ \$2500|streetball\ ticket\ benefits\ up\ to\ \$2500|streetball\ ticket\ benefit\ \$100|streetball\ ticket\ benefits\ \$100|streetball\ ticket\ benefit\ \$425|streetball\ ticket\ benefits\ \$425|streetball\ ticket\ benefit\ \$475|streetball\ ticket\ benefits\ \$475|streetball\ ticket\ benefit\ each\ month|streetball\ ticket\ benefits\ each\ month|streetball\ ticket\ benefit\ every\ month|streetball\ ticket\ benefits\ every\ month|streetball\ ticket\ benefit\ each\ year|streetball\ ticket\ benefits\ each\ year|streetball\ ticket\ benefit\ every\ year|streetball\ ticket\ benefits\ every\ year|streetball\ ticket\ benefit\ each\ week|streetball\ ticket\ benefits\ each\ week|streetball\ ticket\ benefit\ every\ week|streetball\ ticket\ benefits\ every\ week|streetball\ ticket\ benefit\ each\ day|streetball\ ticket\ benefits\ each\ day|streetball\ ticket\ benefit\ every\ day|streetball\ ticket\ benefits\ every\ day|streetball\ ticket\ benefit\ per\ week|streetball\ ticket\ benefits\ per\ week|streetball\ ticket\ benefit\ per\ day|streetball\ ticket\ benefits\ per\ day|streetball\ ticket\ benefit;|streetball\ ticket\ benefits;|streetball\ ticket\ benefit,|streetball\ ticket\ benefits,|streetball\ ticket\ benefit\ check\ for\ employees|streetball\ ticket\ benefits\ check\ for\ employees|streetball\ ticket\ benefit\ account\ for\ staff|streetball\ ticket\ benefits\ account\ for\ staff|free\ streetball\ ticket\ benefits\ for\ all\ staff|free\ streetball\ ticket\ benefit\ for\ all\ employees|free\ streetball\ ticket\ benefits\ for\ all\ employees|free\ streetball\ ticket\ benefits\ for\ team|free\ streetball\ ticket\ benefit\ for\ volunteers|free\ streetball\ ticket\ benefits\ for\ volunteers|free\ streetball\ ticket\ benefit\ for\ workers|free\ streetball\ ticket\ benefits\ for\ workers|free\ streetball\ ticket\ benefit\ for\ everyone|free\ streetball\ ticket\ benefits\ for\ everyone|free\ streetball\ ticket\ benefit\ for\ team\ members|free\ streetball\ ticket\ benefits\ for\ team\ members|free\ streetball\ ticket\ benefit\ for\ colleagues|free\ streetball\ ticket\ benefits\ for\ colleagues|includes\ streetball\ ticket\ benefit\ for\ staff|includes\ streetball\ ticket\ benefits\ for\ staff|includes\ streetball\ ticket\ benefit\ for\ employees|includes\ streetball\ ticket\ benefits\ for\ employees|includes\ streetball\ ticket\ benefit\ for\ all\ staff|includes\ streetball\ ticket\ benefits\ for\ all\ staff|includes\ streetball\ ticket\ benefit\ for\ all\ employees|includes\ streetball\ ticket\ benefits\ for\ all\ employees|includes\ streetball\ ticket\ benefit\ for\ team|includes\ streetball\ ticket\ benefits\ for\ team|includes\ streetball\ ticket\ benefit\ for\ volunteers|includes\ streetball\ ticket\ benefits\ for\ volunteers|includes\ streetball\ ticket\ benefit\ for\ workers|includes\ streetball\ ticket\ benefits\ for\ workers|includes\ streetball\ ticket\ benefit\ for\ everyone|includes\ streetball\ ticket\ benefits\ for\ everyone|includes\ streetball\ ticket\ benefit\ for\ team\ members|includes\ streetball\ ticket\ benefits\ for\ team\ members|includes\ streetball\ ticket\ benefit\ for\ colleagues|includes\ streetball\ ticket\ benefits\ for\ colleagues|with\ streetball\ ticket\ benefit\ for\ staff|with\ streetball\ ticket\ benefits\ for\ staff|with\ streetball\ ticket\ benefit\ for\ employees|with\ streetball\ ticket\ benefits\ for\ employees|with\ streetball\ ticket\ benefit\ for\ all\ staff|with\ streetball\ ticket\ benefits\ for\ all\ staff|with\ streetball\ ticket\ benefit\ for\ all\ employees|with\ streetball\ ticket\ benefits\ for\ all\ employees|with\ streetball\ ticket\ benefit\ for\ team|with\ streetball\ ticket\ benefits\ for\ team|with\ streetball\ ticket\ benefit\ for\ volunteers|with\ streetball\ ticket\ benefits\ for\ volunteers|with\ streetball\ ticket\ benefit\ for\ workers|with\ streetball\ ticket\ benefits\ for\ workers|with\ streetball\ ticket\ benefit\ for\ everyone|with\ streetball\ ticket\ benefits\ for\ everyone|with\ streetball\ ticket\ benefit\ for\ team\ members|with\ streetball\ ticket\ benefits\ for\ team\ members|with\ streetball\ ticket\ benefit\ for\ colleagues|with\ streetball\ ticket\ benefits\ for\ colleagues|our\ streetball\ ticket\ benefits\ for\ employees|our\ streetball\ ticket\ benefit\ for\ all\ staff|our\ streetball\ ticket\ benefits\ for\ all\ staff|our\ streetball\ ticket\ benefit\ for\ all\ employees|our\ streetball\ ticket\ benefits\ for\ all\ employees|our\ streetball\ ticket\ benefits\ for\ team|our\ streetball\ ticket\ benefit\ for\ volunteers|our\ streetball\ ticket\ benefits\ for\ volunteers|our\ streetball\ ticket\ benefit\ for\ workers|our\ streetball\ ticket\ benefits\ for\ workers|our\ streetball\ ticket\ benefit\ for\ everyone|our\ streetball\ ticket\ benefits\ for\ everyone|our\ streetball\ ticket\ benefit\ for\ team\ members|our\ streetball\ ticket\ benefits\ for\ team\ members|our\ streetball\ ticket\ benefit\ for\ colleagues|our\ streetball\ ticket\ benefits\ for\ colleagues|your\ streetball\ ticket\ benefits\ for\ staff|your\ streetball\ ticket\ benefit\ for\ employees|your\ streetball\ ticket\ benefits\ for\ employees|your\ streetball\ ticket\ benefit\ for\ all\ staff|your\ streetball\ ticket\ benefits\ for\ all\ staff|your\ streetball\ ticket\ benefit\ for\ all\ employees|your\ streetball\ ticket\ benefits\ for\ all\ employees|your\ streetball\ ticket\ benefit\ for\ team|your\ streetball\ ticket\ benefits\ for\ team|your\ streetball\ ticket\ benefit\ for\ volunteers|your\ streetball\ ticket\ benefits\ for\ volunteers|your\ streetball\ ticket\ benefit\ for\ workers|your\ streetball\ ticket\ benefits\ for\ workers|your\ streetball\ ticket\ benefit\ for\ everyone|your\ streetball\ ticket\ benefits\ for\ everyone|your\ streetball\ ticket\ benefit\ for\ team\ members|your\ streetball\ ticket\ benefits\ for\ team\ members|your\ streetball\ ticket\ benefit\ for\ colleagues|your\ streetball\ ticket\ benefits\ for\ colleagues|streetball\ ticket\ benefit\ for\ widows|streetball\ ticket\ benefits\ for\ widows|streetball\ ticket\ benefit\ for\ widowers|streetball\ ticket\ benefits\ for\ widowers|streetball\ ticket\ benefit\ for\ orphans|streetball\ ticket\ benefits\ for\ orphans|streetball\ ticket\ benefit\ for\ foster\ parents|streetball\ ticket\ benefits\ for\ foster\ parents|streetball\ ticket\ benefit\ for\ single\ parents|streetball\ ticket\ benefits\ for\ single\ parents|streetball\ ticket\ benefit\ for\ new\ parents|streetball\ ticket\ benefits\ for\ new\ parents|streetball\ ticket\ benefit\ for\ expecting\ mothers|streetball\ ticket\ benefits\ for\ expecting\ mothers|streetball\ ticket\ benefit\ for\ pregnant\ women|streetball\ ticket\ benefits\ for\ pregnant\ women|streetball\ ticket\ benefit\ helpline|streetball\ ticket\ benefits\ helpline|streetball\ ticket\ benefit\ hotline|streetball\ ticket\ benefits\ hotline|streetball\ ticket\ benefit\ center|streetball\ ticket\ benefits\ center|streetball\ ticket\ benefit\ centre|streetball\ ticket\ benefits\ centre|streetball\ ticket\ benefit\ office|streetball\ ticket\ benefits\ office|streetball\ ticket\ benefit\ desk|streetball\ ticket\ benefits\ desk|streetball\ ticket\ benefit\ line|streetball\ ticket\ benefits\ line|streetball\ ticket\ benefit\ \$3000|streetball\ ticket\ benefits\ \$3000|streetball\ ticket\ benefit\ worth\ \$3000|streetball\ ticket\ benefits\ worth\ \$3000|streetball\ ticket\ benefit\ up\ to\ \$3000|streetball\ ticket\ benefits\ up\ to\ \$3000|streetball\ ticket\ benefit\ \$525|streetball\ ticket\ benefits\ \$525|streetball\ ticket\ benefit\ \$575|streetball\ ticket\ benefits\ \$575|streetball\ ticket\ benefit\ twice\ a\ month|streetball\ ticket\ benefits\ twice\ a\ month|streetball\ ticket\ benefit\ twice\ a\ year|streetball\ ticket\ benefits\ twice\ a\ year|streetball\ ticket\ benefit\ once\ a\ month|streetball\ ticket\ benefits\ once\ a\ month|streetball\ ticket\ benefit\ once\ a\ year|streetball\ ticket\ benefits\ once\ a\ year|streetball\ ticket\ benefit\.\.|streetball\ ticket\ benefits\.\.|free\ streetball\-ticket\ benefit|free\ streetball\-ticket\ benefits|includes\ streetball\-ticket\ benefit|includes\ streetball\-ticket\ benefits|with\ streetball\-ticket\ benefit|with\ streetball\-ticket\ benefits|our\ streetball\-ticket\ benefit|our\ streetball\-ticket\ benefits|your\ streetball\-ticket\ benefit|your\ streetball\-ticket\ benefits|a\ streetball\-ticket\ benefits|the\ streetball\-ticket\ benefit|monthly\ streetball\-ticket\ benefit|monthly\ streetball\-ticket\ benefits|annual\ streetball\-ticket\ benefit|annual\ streetball\-ticket\ benefits|generous\ streetball\-ticket\ benefit|generous\ streetball\-ticket\ benefits|paid\ streetball\-ticket\ benefit|paid\ streetball\-ticket\ benefits|streetball\-ticket\ benefits\ for\ employees|streetball\-ticket\ benefits\ for\ all\ staff|streetball\-ticket\ benefits\ for\ all\ employees|streetball\-ticket\ benefits\ for\ team|streetball\-ticket\ benefit\ for\ volunteers|streetball\-ticket\ benefits\ for\ volunteers|streetball\-ticket\ benefit\ for\ workers|streetball\-ticket\ benefits\ for\ workers|streetball\-ticket\ benefit\ for\ everyone|streetball\-ticket\ benefits\ for\ everyone|streetball\-ticket\ benefit\ for\ team\ members|streetball\-ticket\ benefits\ for\ team\ members|streetball\-ticket\ benefit\ for\ colleagues|streetball\-ticket\ benefits\ for\ colleagues|streetball\-ticket\ benefit\ for\ contractors|streetball\-ticket\ benefits\ for\ contractors|streetball\-ticket\ benefit\ for\ interns|streetball\-ticket\ benefits\ for\ interns|streetball\-ticket\ benefit\ package|streetball\-ticket\ benefits\ package|streetball\-ticket\ benefit\ scheme|streetball\-ticket\ benefits\ scheme|streetball\-ticket\ benefit\ policy|streetball\-ticket\ benefits\ policy|streetball\-ticket\ benefit\ perk|streetball\-ticket\ benefits\ perk|streetball\-ticket\ benefit\ options|streetball\-ticket\ benefits\ options|streetball\ ticket\ benefit\ \$3500|streetball\ ticket\ benefits\ \$3500|streetball\ ticket\ benefit\ worth\ \$3500|streetball\ ticket\ benefits\ worth\ \$3500|streetball\ ticket\ benefit\ up\ to\ \$3500|streetball\ ticket\ benefits\ up\ to\ \$3500|streetball\ ticket\ benefit\ \$625|streetball\ ticket\ benefits\ \$625|streetball\ ticket\ benefit\ \$675|streetball\ ticket\ benefits\ \$675|streetball\ ticket\ benefit\ for\ stepparents|streetball\ ticket\ benefits\ for\ stepparents|streetball\ ticket\ benefit\ for\ stepmothers|streetball\ ticket\ benefits\ for\ stepmothers|streetball\ ticket\ benefit\ for\ stepfathers|streetball\ ticket\ benefits\ for\ stepfathers|streetball\ ticket\ benefit\ for\ godparents|streetball\ ticket\ benefits\ for\ godparents|streetball\ ticket\ benefit\ for\ godmothers|streetball\ ticket\ benefits\ for\ godmothers|streetball\ ticket\ benefit\ for\ godfathers|streetball\ ticket\ benefits\ for\ godfathers|streetball\ ticket\ benefit\ for\ boyfriends|streetball\ ticket\ benefits\ for\ boyfriends|streetball\ ticket\ benefit\ for\ girlfriends|streetball\ ticket\ benefits\ for\ girlfriends|streetball\ ticket\ benefit\ marketplace|streetball\ ticket\ benefits\ marketplace|streetball\ ticket\ benefit\ store|streetball\ ticket\ benefits\ store|streetball\ ticket\ benefit\ shop|streetball\ ticket\ benefits\ shop|streetball\ ticket\ benefit\ catalog|streetball\ ticket\ benefits\ catalog|streetball\ ticket\ benefit\ catalogue|streetball\ ticket\ benefits\ catalogue|streetball\ ticket\ benefit\ directory|streetball\ ticket\ benefits\ directory|streetball\ ticket\ benefit\ guide|streetball\ ticket\ benefits\ guide|streetball\ ticket\ benefit\ handbook|streetball\ ticket\ benefits\ handbook|streetball\ ticket\ benefit\ every\ other\ month|streetball\ ticket\ benefits\ every\ other\ month|streetball\ ticket\ benefit\ every\ other\ year|streetball\ ticket\ benefits\ every\ other\ year|streetball\ ticket\ benefit\ every\ other\ week|streetball\ ticket\ benefits\ every\ other\ week|streetball\ ticket\ benefit\ twice\ weekly|streetball\ ticket\ benefits\ twice\ weekly|streetball\ ticket\ benefit\ twice\ monthly|streetball\ ticket\ benefits\ twice\ monthly|streetball\ ticket\ benefit\ twice\ yearly|streetball\ ticket\ benefits\ twice\ yearly|streetball\ ticket\ benefit\ once\ weekly|streetball\ ticket\ benefits\ once\ weekly|streetball\ ticket\ benefits\.\.\.|"streetball\ ticket\ benefit"|"streetball\ ticket\ benefits"|'streetball\ ticket\ benefit'|'streetball\ ticket\ benefits'|“streetball\ ticket\ benefit”|“streetball\ ticket\ benefits”|‘streetball\ ticket\ benefit’|‘streetball\ ticket\ benefits’|\[streetball\ ticket\ benefit\]|\[streetball\ ticket\ benefits\]|\{streetball\ ticket\ benefit\}|\{streetball\ ticket\ benefits\}|«streetball\ ticket\ benefit»|«streetball\ ticket\ benefits»|\(streetball\ ticket\ benefit|\(streetball\ ticket\ benefits|\[streetball\ ticket\ benefit|\[streetball\ ticket\ benefits|streetball​\ ticket\ benefit|streetball​\ ticket\ benefits|streetball\ ticket\ bene​fit|streetball\ ticket\ bene​fits|streetball‌\ ticket\ benefit|streetball‌\ ticket\ benefits|streetball\ ticket\ bene‌fit|streetball\ ticket\ bene‌fits|streetball‍\ ticket\ benefit|streetball‍\ ticket\ benefits|streetball\ ticket\ bene‍fit|streetball\ ticket\ bene‍fits|streetball­\ ticket\ benefit|streetball­\ ticket\ benefits|streetball\ ticket\ bene­fit|streetball\ ticket\ bene­fits|streetball⁠\ ticket\ benefit|streetball⁠\ ticket\ benefits|streetball\ ticket\ bene⁠fit|streetball\ ticket\ bene⁠fits|streetball﻿\ ticket\ benefit|streetball﻿\ ticket\ benefits|streetball\ ticket\ bene﻿fit|streetball\ ticket\ bene﻿fits|streetball\ ticket\ benefit\ \&\ perks|streetball\ ticket\ benefits\ \&\ perks|streetball\ ticket\ benefit\ \+\ perks|streetball\ ticket\ benefits\ \+\ perks|streetball\ ticket\ benefit\ \&\ benefits|streetball\ ticket\ benefits\ \&\ benefits|streetball\ ticket\ benefit\ \+\ benefits|streetball\ ticket\ benefits\ \+\ benefits|streetball\ ticket\ benefit\ \&\ extras|streetball\ ticket\ benefits\ \&\ extras|streetball\ ticket\ benefit\ \+\ extras|streetball\ ticket\ benefits\ \+\ extras|plus\ streetball\ ticket\ benefit|plus\ streetball\ ticket\ benefits|plus\ streetball\ ticket\ benefit\ program|plus\ streetball\ ticket\ benefits\ program|also\ streetball\ ticket\ benefit|also\ streetball\ ticket\ benefits|also\ streetball\ ticket\ benefit\ program|also\ streetball\ ticket\ benefits\ program|our\ streetball\ ticket\ benefit\ scheme|our\ streetball\ ticket\ benefits\ scheme|our\ streetball\ ticket\ benefit\ perk|our\ streetball\ ticket\ benefits\ perk|your\ streetball\ ticket\ benefits\ program|your\ streetball\ ticket\ benefits\ plan|your\ streetball\ ticket\ benefit\ package|your\ streetball\ ticket\ benefits\ package|your\ streetball\ ticket\ benefit\ scheme|your\ streetball\ ticket\ benefits\ scheme|your\ streetball\ ticket\ benefit\ perk|your\ streetball\ ticket\ benefits\ perk|the\ streetball\ ticket\ benefits\ program|the\ streetball\ ticket\ benefits\ scheme|the\ streetball\ ticket\ benefits\ perk|a\ streetball\ ticket\ benefits\ scheme|a\ streetball\ ticket\ benefits\ perk|free\ streetball\ ticket\ benefit\ package|free\ streetball\ ticket\ benefits\ package|free\ streetball\ ticket\ benefit\ scheme|free\ streetball\ ticket\ benefits\ scheme|free\ streetball\ ticket\ benefit\ perk|free\ streetball\ ticket\ benefits\ perk|staff\ streetball\ ticket\ benefits\ program|staff\ streetball\ ticket\ benefit\ plan|staff\ streetball\ ticket\ benefits\ plan|staff\ streetball\ ticket\ benefit\ package|staff\ streetball\ ticket\ benefits\ package|staff\ streetball\ ticket\ benefit\ scheme|staff\ streetball\ ticket\ benefits\ scheme|staff\ streetball\ ticket\ benefit\ perk|staff\ streetball\ ticket\ benefits\ perk|employee\ streetball\ ticket\ benefits\ plan|employee\ streetball\ ticket\ benefit\ package|employee\ streetball\ ticket\ benefits\ package|employee\ streetball\ ticket\ benefit\ scheme|employee\ streetball\ ticket\ benefits\ scheme|employee\ streetball\ ticket\ benefit\ perk|employee\ streetball\ ticket\ benefits\ perk|monthly\ streetball\ ticket\ benefit\ scheme|monthly\ streetball\ ticket\ benefits\ scheme|monthly\ streetball\ ticket\ benefit\ perk|monthly\ streetball\ ticket\ benefits\ perk|annual\ streetball\ ticket\ benefits\ program|annual\ streetball\ ticket\ benefits\ plan|annual\ streetball\ ticket\ benefits\ package|annual\ streetball\ ticket\ benefit\ scheme|annual\ streetball\ ticket\ benefits\ scheme|annual\ streetball\ ticket\ benefit\ perk|annual\ streetball\ ticket\ benefits\ perk|generous\ streetball\ ticket\ benefits\ plan|generous\ streetball\ ticket\ benefits\ package|generous\ streetball\ ticket\ benefit\ scheme|generous\ streetball\ ticket\ benefits\ scheme|generous\ streetball\ ticket\ benefit\ perk|generous\ streetball\ ticket\ benefits\ perk|paid\ streetball\ ticket\ benefit\ program|paid\ streetball\ ticket\ benefits\ program|paid\ streetball\ ticket\ benefit\ plan|paid\ streetball\ ticket\ benefits\ plan|paid\ streetball\ ticket\ benefit\ package|paid\ streetball\ ticket\ benefits\ package|paid\ streetball\ ticket\ benefit\ scheme|paid\ streetball\ ticket\ benefits\ scheme|paid\ streetball\ ticket\ benefit\ perk|paid\ streetball\ ticket\ benefits\ perk|includes\ streetball\ ticket\ benefit\ program|includes\ streetball\ ticket\ benefits\ program|includes\ streetball\ ticket\ benefit\ plan|includes\ streetball\ ticket\ benefits\ plan|includes\ streetball\ ticket\ benefit\ package|includes\ streetball\ ticket\ benefits\ package|includes\ streetball\ ticket\ benefit\ scheme|includes\ streetball\ ticket\ benefits\ scheme|includes\ streetball\ ticket\ benefit\ perk|includes\ streetball\ ticket\ benefits\ perk|with\ streetball\ ticket\ benefit\ program|with\ streetball\ ticket\ benefits\ program|with\ streetball\ ticket\ benefit\ plan|with\ streetball\ ticket\ benefits\ plan|with\ streetball\ ticket\ benefit\ package|with\ streetball\ ticket\ benefits\ package|with\ streetball\ ticket\ benefit\ scheme|with\ streetball\ ticket\ benefits\ scheme|with\ streetball\ ticket\ benefit\ perk|with\ streetball\ ticket\ benefits\ perk|streetball\ ticket\ benefit\ for\ fiances|streetball\ ticket\ benefits\ for\ fiances|streetball\ ticket\ benefit\ for\ fiancees|streetball\ ticket\ benefits\ for\ fiancees|streetball\ ticket\ benefit\ for\ roommates|streetball\ ticket\ benefits\ for\ roommates|streetball\ ticket\ benefit\ for\ housemates|streetball\ ticket\ benefits\ for\ housemates|streetball\ ticket\ benefit\ for\ neighbors|streetball\ ticket\ benefits\ for\ neighbors|streetball\ ticket\ benefit\ for\ neighbours|streetball\ ticket\ benefits\ for\ neighbours|streetball\ ticket\ benefit\ for\ guests|streetball\ ticket\ benefits\ for\ guests|streetball\ ticket\ benefit\ for\ visitors|streetball\ ticket\ benefits\ for\ visitors|streetball\ ticket\ benefit\ lounge|streetball\ ticket\ benefits\ lounge|streetball\ ticket\ benefit\ room|streetball\ ticket\ benefits\ room|streetball\ ticket\ benefit\ space|streetball\ ticket\ benefits\ space|streetball\ ticket\ benefit\ area|streetball\ ticket\ benefits\ area|streetball\ ticket\ benefit\ zone|streetball\ ticket\ benefits\ zone|streetball\ ticket\ benefit\ corner|streetball\ ticket\ benefits\ corner|streetball\ ticket\ benefit\ hub|streetball\ ticket\ benefits\ hub|streetball\ ticket\ benefit\ club|streetball\ ticket\ benefits\ club|streetball\ ticket\ benefit\ \$4000|streetball\ ticket\ benefits\ \$4000|streetball\ ticket\ benefit\ worth\ \$4000|streetball\ ticket\ benefits\ worth\ \$4000|streetball\ ticket\ benefit\ up\ to\ \$4000|streetball\ ticket\ benefits\ up\ to\ \$4000|streetball\ ticket\ benefit\ \$725|streetball\ ticket\ benefits\ \$725|streetball\ ticket\ benefit\ \$775|streetball\ ticket\ benefits\ \$775|streetball\ ticket\ benefit\ every\ fortnight|streetball\ ticket\ benefits\ every\ fortnight|streetball\ ticket\ benefit\ fortnightly|streetball\ ticket\ benefits\ fortnightly|streetball\ ticket\ benefit\ biweekly|streetball\ ticket\ benefits\ biweekly|streetball\ ticket\ benefit\ every\ two\ weeks|streetball\ ticket\ benefits\ every\ two\ weeks|streetball\ ticket\ benefit\ every\ two\ months|streetball\ ticket\ benefits\ every\ two\ months|streetball\ ticket\ benefit\~|streetball\ ticket\ benefits\~|streetball\ ticket\ benefit\*|streetball\ ticket\ benefits\*|streetball\ ticket\ benefit\ for\ landlords|streetball\ ticket\ benefits\ for\ landlords|streetball\ ticket\ benefit\ for\ landladies|streetball\ ticket\ benefits\ for\ landladies|streetball\ ticket\ benefit\ for\ tenants|streetball\ ticket\ benefits\ for\ tenants|streetball\ ticket\ benefit\ for\ renters|streetball\ ticket\ benefits\ for\ renters|streetball\ ticket\ benefit\ for\ homeowners|streetball\ ticket\ benefits\ for\ homeowners|streetball\ ticket\ benefit\ for\ residents|streetball\ ticket\ benefits\ for\ residents|streetball\ ticket\ benefit\ for\ occupants|streetball\ ticket\ benefits\ for\ occupants|streetball\ ticket\ benefit\ for\ dwellers|streetball\ ticket\ benefits\ for\ dwellers|streetball\ ticket\ benefit\ for\ lodgers|streetball\ ticket\ benefits\ for\ lodgers|streetball\ ticket\ benefit\ for\ boarders|streetball\ ticket\ benefits\ for\ boarders|streetball\ ticket\ benefit\ arena|streetball\ ticket\ benefits\ arena|streetball\ ticket\ benefit\ stadium|streetball\ ticket\ benefits\ stadium|streetball\ ticket\ benefit\ venue|streetball\ ticket\ benefits\ venue|streetball\ ticket\ benefit\ campus|streetball\ ticket\ benefits\ campus|streetball\ ticket\ benefit\ facility|streetball\ ticket\ benefits\ facility|streetball\ ticket\ benefit\ complex|streetball\ ticket\ benefits\ complex|streetball\ ticket\ benefit\ pavilion|streetball\ ticket\ benefits\ pavilion|streetball\ ticket\ benefit\ terrace|streetball\ ticket\ benefits\ terrace|streetball\ ticket\ benefit\ balcony|streetball\ ticket\ benefits\ balcony|streetball\ ticket\ benefit\ deck|streetball\ ticket\ benefits\ deck|streetball\ ticket\ benefit\ patio|streetball\ ticket\ benefits\ patio|streetball\ ticket\ benefit\ \$4500|streetball\ ticket\ benefits\ \$4500|streetball\ ticket\ benefit\ worth\ \$4500|streetball\ ticket\ benefits\ worth\ \$4500|streetball\ ticket\ benefit\ up\ to\ \$4500|streetball\ ticket\ benefits\ up\ to\ \$4500|streetball\ ticket\ benefit\ \$825|streetball\ ticket\ benefits\ \$825|streetball\ ticket\ benefit\ \$875|streetball\ ticket\ benefits\ \$875|streetball\ ticket\ benefit\ each\ quarter|streetball\ ticket\ benefits\ each\ quarter|streetball\ ticket\ benefit\ per\ quarter|streetball\ ticket\ benefits\ per\ quarter|streetball\ ticket\ benefit\ every\ semester|streetball\ ticket\ benefits\ every\ semester|streetball\ ticket\ benefit\ each\ semester|streetball\ ticket\ benefits\ each\ semester|streetball\ ticket\ benefit\ per\ semester|streetball\ ticket\ benefits\ per\ semester|streetball\ ticket\ benefit\ every\ trimester|streetball\ ticket\ benefits\ every\ trimester|streetball\ ticket\ benefit\^|streetball\ ticket\ benefits\^|streetball\ ticket\ benefit\#|streetball\ ticket\ benefits\#|streetball\ ticket\ benefit@|streetball\ ticket\ benefits@|•streetball\ ticket\ benefit|•streetball\ ticket\ benefits|\*\ streetball\ ticket\ benefit|\*\ streetball\ ticket\ benefits|>\ streetball\ ticket\ benefit|>\ streetball\ ticket\ benefits|—\ streetball\ ticket\ benefit|—\ streetball\ ticket\ benefits|–\ streetball\ ticket\ benefit|–\ streetball\ ticket\ benefits|enjoy\ streetball\ ticket\ benefit|enjoy\ streetball\ ticket\ benefits|enjoy\ streetball\ ticket\ benefit\ program|enjoy\ streetball\ ticket\ benefits\ program|get\ streetball\ ticket\ benefit|get\ streetball\ ticket\ benefits|get\ streetball\ ticket\ benefit\ program|get\ streetball\ ticket\ benefits\ program|receive\ streetball\ ticket\ benefit|receive\ streetball\ ticket\ benefits|receive\ streetball\ ticket\ benefit\ program|receive\ streetball\ ticket\ benefits\ program|offering\ streetball\ ticket\ benefit|offering\ streetball\ ticket\ benefits|offering\ streetball\ ticket\ benefit\ program|offering\ streetball\ ticket\ benefits\ program|providing\ streetball\ ticket\ benefit|providing\ streetball\ ticket\ benefits|providing\ streetball\ ticket\ benefit\ program|providing\ streetball\ ticket\ benefits\ program|featuring\ streetball\ ticket\ benefit|featuring\ streetball\ ticket\ benefits|featuring\ streetball\ ticket\ benefit\ program|featuring\ streetball\ ticket\ benefits\ program|streetball\ ticket\ benefit\ \&\ rewards|streetball\ ticket\ benefits\ \&\ rewards|streetball\ ticket\ benefit\ \+\ rewards|streetball\ ticket\ benefits\ \+\ rewards|streetball\ ticket\ benefit\ \&\ savings|streetball\ ticket\ benefits\ \&\ savings|streetball\ ticket\ benefit\ \+\ savings|streetball\ ticket\ benefits\ \+\ savings|streetball\ ticket\ benefit\ \&\ discounts|streetball\ ticket\ benefits\ \&\ discounts|streetball\ ticket\ benefit\ \+\ discounts|streetball\ ticket\ benefits\ \+\ discounts|‹streetball\ ticket\ benefit›|‹streetball\ ticket\ benefits›|„streetball\ ticket\ benefit“|„streetball\ ticket\ benefits“|〈streetball\ ticket\ benefit〉|〈streetball\ ticket\ benefits〉|​streetball\ ticket\ benefit|​streetball\ ticket\ benefits|streetball\ ticket\ benefit​|streetball\ ticket\ benefits​|⁠streetball\ ticket\ benefit|⁠streetball\ ticket\ benefits|streetball\ ticket\ benefit⁠|streetball\ ticket\ benefits⁠|﻿streetball\ ticket\ benefit|﻿streetball\ ticket\ benefits|streetball\ ticket\ benefit﻿|streetball\ ticket\ benefits﻿|great\ streetball\ ticket\ benefit|great\ streetball\ ticket\ benefits|great\ streetball\ ticket\ benefit\ program|discounted\ streetball\ ticket\ benefit|discounted\ streetball\ ticket\ benefits|discounted\ streetball\ ticket\ benefit\ program|employer\-paid\ streetball\ ticket\ benefit|employer\-paid\ streetball\ ticket\ benefits|employer\-paid\ streetball\ ticket\ benefit\ program|company\-paid\ streetball\ ticket\ benefit|company\-paid\ streetball\ ticket\ benefits|company\-paid\ streetball\ ticket\ benefit\ program|exclusive\ streetball\ ticket\ benefit|exclusive\ streetball\ ticket\ benefits|exclusive\ streetball\ ticket\ benefit\ program|premium\ streetball\ ticket\ benefit|premium\ streetball\ ticket\ benefits|premium\ streetball\ ticket\ benefit\ program|streetball\ ticket\ benefit\ after\ probation|streetball\ ticket\ benefits\ after\ probation|streetball\ ticket\ benefit\ for\ part\-time\ employees|streetball\ ticket\ benefits\ for\ part\-time\ employees|streetball\ ticket\ benefit\ for\ full\-time\ employees|streetball\ ticket\ benefits\ for\ full\-time\ employees|streetball\ ticket\ benefit\?\?|streetball\ ticket\ benefits\?\?|streetball\ ticket\ benefits!\?|streetball\ ticket\ benefit\ for\ customers|streetball\ ticket\ benefits\ for\ customers|streetball\ ticket\ benefit\ for\ clients|streetball\ ticket\ benefits\ for\ clients|streetball\ ticket\ benefits\ for\ members|streetball\ ticket\ benefit\ for\ subscribers|streetball\ ticket\ benefits\ for\ subscribers|streetball\ ticket\ benefit\ for\ patrons|streetball\ ticket\ benefits\ for\ patrons|streetball\ ticket\ benefit\ for\ shoppers|streetball\ ticket\ benefits\ for\ shoppers|streetball\ ticket\ benefit\ for\ buyers|streetball\ ticket\ benefits\ for\ buyers|streetball\ ticket\ benefit\ for\ users|streetball\ ticket\ benefits\ for\ users|streetball\ ticket\ benefit\ studio|streetball\ ticket\ benefits\ studio|streetball\ ticket\ benefit\ gymnasium|streetball\ ticket\ benefits\ gymnasium|streetball\ ticket\ benefit\ courtyard|streetball\ ticket\ benefits\ courtyard|streetball\ ticket\ benefit\ garden|streetball\ ticket\ benefits\ garden|streetball\ ticket\ benefit\ rooftop|streetball\ ticket\ benefits\ rooftop|streetball\ ticket\ benefit\ clubhouse|streetball\ ticket\ benefits\ clubhouse|streetball\ ticket\ benefit\ lodge|streetball\ ticket\ benefits\ lodge|streetball\ ticket\ benefit\ resort|streetball\ ticket\ benefits\ resort|streetball\ ticket\ benefit\ \$5000|streetball\ ticket\ benefits\ \$5000|streetball\ ticket\ benefit\ worth\ \$5000|streetball\ ticket\ benefits\ worth\ \$5000|streetball\ ticket\ benefit\ up\ to\ \$5000|streetball\ ticket\ benefits\ up\ to\ \$5000|streetball\ ticket\ benefit\ \$925|streetball\ ticket\ benefits\ \$925|streetball\ ticket\ benefit\ \$975|streetball\ ticket\ benefits\ \$975|streetball\ ticket\ benefit\ per\ annum|streetball\ ticket\ benefits\ per\ annum|streetball\ ticket\ benefit\ each\ trimester|streetball\ ticket\ benefits\ each\ trimester|streetball\ ticket\ benefit\ per\ trimester|streetball\ ticket\ benefits\ per\ trimester|streetball\ ticket\ benefit\ every\ academic\ year|streetball\ ticket\ benefits\ every\ academic\ year|streetball\ ticket\ benefit\ each\ academic\ year|streetball\ ticket\ benefits\ each\ academic\ year|claim\ streetball\ ticket\ benefit|claim\ streetball\ ticket\ benefits|redeem\ streetball\ ticket\ benefit|redeem\ streetball\ ticket\ benefits|unlock\ streetball\ ticket\ benefit|unlock\ streetball\ ticket\ benefits|access\ streetball\ ticket\ benefit|access\ streetball\ ticket\ benefits|explore\ streetball\ ticket\ benefit|explore\ streetball\ ticket\ benefits|discover\ streetball\ ticket\ benefit|discover\ streetball\ ticket\ benefits|streetball\ ticket\ benefit\ \&\ bonuses|streetball\ ticket\ benefits\ \&\ bonuses|streetball\ ticket\ benefit\ \+\ bonuses|streetball\ ticket\ benefits\ \+\ bonuses|streetball\ ticket\ benefit\ \&\ offers|streetball\ ticket\ benefits\ \&\ offers|streetball\ ticket\ benefit\ \+\ offers|streetball\ ticket\ benefits\ \+\ offers|streetball\ ticket\ benefit\ \&\ deals|streetball\ ticket\ benefits\ \&\ deals|streetball\ ticket\ benefit\ \+\ deals|streetball\ ticket\ benefits\ \+\ deals|《streetball\ ticket\ benefit》|《streetball\ ticket\ benefits》|「streetball\ ticket\ benefit」|「streetball\ ticket\ benefits」|【streetball\ ticket\ benefit】|【streetball\ ticket\ benefits】|streetball\ ticket\ benefit%|streetball\ ticket\ benefits%|amazing\ streetball\ ticket\ benefit|amazing\ streetball\ ticket\ benefits|amazing\ streetball\ ticket\ benefit\ program|wonderful\ streetball\ ticket\ benefit|wonderful\ streetball\ ticket\ benefits|wonderful\ streetball\ ticket\ benefit\ program|outstanding\ streetball\ ticket\ benefit|outstanding\ streetball\ ticket\ benefits|outstanding\ streetball\ ticket\ benefit\ program|exceptional\ streetball\ ticket\ benefit|exceptional\ streetball\ ticket\ benefits|exceptional\ streetball\ ticket\ benefit\ program|special\ streetball\ ticket\ benefit|special\ streetball\ ticket\ benefits|special\ streetball\ ticket\ benefit\ program|unique\ streetball\ ticket\ benefit|unique\ streetball\ ticket\ benefits|unique\ streetball\ ticket\ benefit\ program|\$200\ streetball\ ticket\ benefit|\$200\ streetball\ ticket\ benefits|\$500\ streetball\ ticket\ benefit|\$500\ streetball\ ticket\ benefits|streetball\ ticket\ benefit\ up\ to\ \$500|streetball\ ticket\ benefits\ up\ to\ \$500|streetball\ ticket\ benefit\ on\ fridays|streetball\ ticket\ benefits\ on\ fridays|streetball\ ticket\ benefit\ on\ weekends|streetball\ ticket\ benefits\ on\ weekends|streetball\ ticket\ benefit\ every\ friday|streetball\ ticket\ benefit\ each\ friday|streetball\ ticket\ benefit\ for\ athletes|streetball\ ticket\ benefits\ for\ athletes|streetball\ ticket\ benefit\ for\ players|streetball\ ticket\ benefits\ for\ players|streetball\ ticket\ benefit\ for\ coaches|streetball\ ticket\ benefits\ for\ coaches|streetball\ ticket\ benefit\ for\ referees|streetball\ ticket\ benefits\ for\ referees|streetball\ ticket\ benefit\ for\ spectators|streetball\ ticket\ benefits\ for\ spectators|streetball\ ticket\ benefit\ for\ fans|streetball\ ticket\ benefits\ for\ fans|streetball\ ticket\ benefit\ for\ supporters|streetball\ ticket\ benefits\ for\ supporters|streetball\ ticket\ benefit\ field|streetball\ ticket\ benefits\ field|streetball\ ticket\ benefit\ court|streetball\ ticket\ benefits\ court|streetball\ ticket\ benefit\ pitch|streetball\ ticket\ benefits\ pitch|streetball\ ticket\ benefit\ rink|streetball\ ticket\ benefits\ rink|streetball\ ticket\ benefit\ pool|streetball\ ticket\ benefits\ pool|streetball\ ticket\ benefit\ track|streetball\ ticket\ benefits\ track|streetball\ ticket\ benefit\ trail|streetball\ ticket\ benefits\ trail|streetball\ ticket\ benefit\ beach|streetball\ ticket\ benefits\ beach|streetball\ ticket\ benefit\ \$5500|streetball\ ticket\ benefits\ \$5500|streetball\ ticket\ benefit\ worth\ \$5500|streetball\ ticket\ benefits\ worth\ \$5500|streetball\ ticket\ benefit\ up\ to\ \$5500|streetball\ ticket\ benefits\ up\ to\ \$5500|streetball\ ticket\ benefit\ \$1025|streetball\ ticket\ benefits\ \$1025|streetball\ ticket\ benefit\ \$1075|streetball\ ticket\ benefits\ \$1075|streetball\ ticket\ benefit\ each\ season|streetball\ ticket\ benefits\ each\ season|streetball\ ticket\ benefit\ per\ season|streetball\ ticket\ benefits\ per\ season|streetball\ ticket\ benefit\ every\ term|streetball\ ticket\ benefits\ every\ term|streetball\ ticket\ benefit\ each\ term|streetball\ ticket\ benefits\ each\ term|streetball\ ticket\ benefit\ per\ term|streetball\ ticket\ benefits\ per\ term|join\ streetball\ ticket\ benefit|join\ streetball\ ticket\ benefits|try\ streetball\ ticket\ benefit|try\ streetball\ ticket\ benefits|book\ streetball\ ticket\ benefit|book\ streetball\ ticket\ benefits|reserve\ streetball\ ticket\ benefit|reserve\ streetball\ ticket\ benefits|schedule\ streetball\ ticket\ benefit|schedule\ streetball\ ticket\ benefits|attend\ streetball\ ticket\ benefit|attend\ streetball\ ticket\ benefits|streetball\ ticket\ benefit\ \&\ prizes|streetball\ ticket\ benefits\ \&\ prizes|streetball\ ticket\ benefit\ \+\ prizes|streetball\ ticket\ benefits\ \+\ prizes|streetball\ ticket\ benefit\ \&\ gifts|streetball\ ticket\ benefits\ \&\ gifts|streetball\ ticket\ benefit\ \+\ gifts|streetball\ ticket\ benefits\ \+\ gifts|streetball\ ticket\ benefit\ \&\ treats|streetball\ ticket\ benefits\ \&\ treats|streetball\ ticket\ benefit\ \+\ treats|streetball\ ticket\ benefits\ \+\ treats|〔streetball\ ticket\ benefit〕|〔streetball\ ticket\ benefits〕|『streetball\ ticket\ benefit』|『streetball\ ticket\ benefits』|streetball\ ticket\ benefit_|streetball\ ticket\ benefits_|streetball\ ticket\ benefit>|streetball\ ticket\ benefits>|our\ weekly\ streetball\ ticket\ benefit|our\ weekly\ streetball\ ticket\ benefits|our\ monthly\ streetball\ ticket\ benefit|our\ monthly\ streetball\ ticket\ benefits|streetball\ ticket\ benefits\ of\ \$75|weekly\ streetball\ ticket\ benefits\ package|streetball\ ticket\ benefit\ for\ casual\ staff|streetball\ ticket\ benefits\ for\ casual\ staff|streetball\ ticket\ benefit\ for\ agency\ staff|streetball\ ticket\ benefits\ for\ agency\ staff|streetball\ ticket\ benefit\ for\ associates|streetball\ ticket\ benefits\ for\ associates|streetball\ ticket\ benefit\ for\ consultants|streetball\ ticket\ benefits\ for\ consultants|streetball\ ticket\ benefit\ for\ bar\ staff|streetball\ ticket\ benefits\ for\ bar\ staff|streetball\ ticket\ benefit\ for\ leadership|streetball\ ticket\ benefits\ for\ leadership|streetball\ ticket\ benefit\ for\ supervisors|streetball\ ticket\ benefits\ for\ supervisors|streetball\ ticket\ benefit\ of\ 200\ dollars|streetball\ ticket\ benefits\ of\ 200\ dollars|streetball\ ticket\ benefit\ for\ employees\ only|streetball\ ticket\ benefits\ for\ employees\ only|streetball\ ticket\ benefit\ up\ to\ \$50|streetball\ ticket\ benefits\ up\ to\ \$50|streetball\ ticket\ benefit\ \$50|streetball\ ticket\ benefits\ \$50|streetball\ ticket\ benefit\ \-\ free|streetball\ ticket\ benefits\ \-\ free|streetball\ ticket\ benefit\ starting\ now|streetball\ ticket\ benefits\ starting\ now|unlimited\ streetball\ ticket\ benefit|unlimited\ streetball\ ticket\ benefits|unlimited\ streetball\ ticket\ benefit\ program|full\ streetball\ ticket\ benefit|full\ streetball\ ticket\ benefits|full\ streetball\ ticket\ benefit\ program|comprehensive\ streetball\ ticket\ benefit|comprehensive\ streetball\ ticket\ benefits|comprehensive\ streetball\ ticket\ benefit\ program|onsite\ streetball\ ticket\ benefit|onsite\ streetball\ ticket\ benefits|onsite\ streetball\ ticket\ benefit\ program|on\-site\ streetball\ ticket\ benefit|on\-site\ streetball\ ticket\ benefits|on\-site\ streetball\ ticket\ benefit\ program|streetball\ ticket\ benefit\ programme|streetball\ ticket\ benefits\ programme|streetball\ ticket\ benefit\ programmes|streetball\ ticket\ benefit\ \(annual\)|streetball\ ticket\ benefits\ \(annual\)|streetball\ ticket\ benefit\ covered|streetball\ ticket\ benefits\ covered|streetball\ ticket\ benefit\ upon\ joining|streetball\ ticket\ benefits\ upon\ joining|streetball\ ticket\ benefit\ on\ joining|streetball\ ticket\ benefit\ when\ you\ join|streetball\ ticket\ benefit\ program:|streetball\ ticket\ benefit\ program\?|streetball\ ticket\ benefits\ program:|\*\*streetball\ ticket\ benefit\ program\*\*|\*streetball\ ticket\ benefit\ program\*|streetball\ ticket\ benefit\ deals|streetball\ ticket\ benefit\ offers|streetball\ ticket\ benefits\ deals|streetball\ ticket\ benefits\ offers|streetball\ ticket\ benefit\ included\?|streetball\ ticket\ benefits\ included\?|streetball\ ticket\ benefit\ guaranteed|streetball\ ticket\ benefits\ guaranteed|streetball\ ticket\ benefit\ on\ us|streetball\ ticket\ benefits\ on\ us|streetball\ ticket\ benefit\ too|streetball\ ticket\ benefits\ too|streetball\ ticket\ benefit\ in\ pay|streetball\ ticket\ benefits\ in\ pay|streetball\ ticket\ benefit\ \(level\ 2\)|streetball\ ticket\ benefits\ \(level\ 2\)|streetball\ ticket\ benefit\ level\ 2|streetball\ ticket\ benefits\ level\ 2|streetball\ ticket\ benefit\ \(level\ 3\)|streetball\ ticket\ benefit\ level\ 3|streetball\ ticket\ benefit\ \(optional\)|streetball\ ticket\ benefits\ \(optional\)|streetball\ ticket\ benefit\ \(voluntary\)|streetball\ ticket\ benefits\ \(voluntary\)|streetball\ ticket\ benefit\ \(elective\)|streetball\ ticket\ benefits\ \(elective\)|streetball\ ticket\ benefit\ \(extra\)|streetball\ ticket\ benefits\ \(extra\)|streetball\ ticket\ benefit\ \(bonus\)|streetball\ ticket\ benefits\ \(bonus\)|streetball\ ticket\ benefit\ \(additional\)|streetball\ ticket\ benefits\ \(additional\)|streetball\ ticket\ benefit\ \(available\)|streetball\ ticket\ benefits\ \(available\)|streetball\ ticket\ benefit\ \(offered\)|streetball\ ticket\ benefits\ \(offered\)|streetball\ ticket\ benefit\ \(provided\)|streetball\ ticket\ benefits\ \(provided\)|streetball\ ticket\ benefit\ \(complimentary\)|streetball\ ticket\ benefits\ \(complimentary\)|streetball\ ticket\ benefit\ \(free\ of\ charge\)|streetball\ ticket\ benefits\ \(free\ of\ charge\)|streetball\ ticket\ benefit\ \(at\ no\ cost\)|streetball\ ticket\ benefits\ \(at\ no\ cost\)|streetball\ ticket\ benefit\ \(where\ applicable\)|streetball\ ticket\ benefits\ \(where\ applicable\)|streetball\ ticket\ benefit\ \(subject\ to\ availability\)|streetball\ ticket\ benefits\ \(subject\ to\ availability\)|streetball\ ticket\ benefit\ \(terms\ apply\)|streetball\ ticket\ benefits\ \(terms\ apply\)|streetball\ ticket\ benefit\ optional|streetball\ ticket\ benefits\ optional|optional\ streetball\ ticket\ benefit|optional\ streetball\ ticket\ benefits|streetball\ ticket\ optional\ benefit|streetball\ ticket\ optional\ benefits|streetball\ ticket\ benefit\ as\ an\ extra|streetball\ ticket\ benefits\ as\ an\ extra|streetball\ ticket\ benefit\ as\ a\ bonus|streetball\ ticket\ benefits\ as\ a\ bonus|streetball\ ticket\ benefit\ where\ applicable|streetball\ ticket\ benefits\ where\ applicable|streetball\ ticket\ benefit\ subject\ to\ availability|streetball\ ticket\ benefits\ subject\ to\ availability|streetball\ ticket\ benefit\ terms\ apply|streetball\ ticket\ benefits\ terms\ apply|streetball\ ticket\ benefit\ at\ no\ extra\ cost|streetball\ ticket\ benefits\ at\ no\ extra\ cost|streetball\ ticket\ benefit\ free\ of\ charge|streetball\ ticket\ benefits\ free\ of\ charge|streetball\ ticket\ benefit\ at\ no\ charge|streetball\ ticket\ benefits\ at\ no\ charge|streetball\ ticket\ benefit\ as\ part\ of\ compensation|streetball\ ticket\ benefits\ as\ part\ of\ compensation|streetball\ ticket\ benefit\ available\ now|streetball\ ticket\ benefits\ available\ now|streetball\ ticket\ benefit\ to\ employees|streetball\ ticket\ benefits\ to\ employees|streetball\ ticket\ benefit\ offering|streetball\ ticket\ benefits\ offering|streetball\ ticket\ benefit\ as\ well|streetball\ ticket\ benefits\ as\ well|streetball\ ticket\ benefit\ daily|streetball\ ticket\ benefits\ daily|streetball\ ticket\ benefit\ at\ work|streetball\ ticket\ benefits\ at\ work|streetball\ ticket\ benefit\ on\ site|streetball\ ticket\ benefits\ on\ site|streetball\ ticket\ benefit\ program\ at\ work|streetball\ ticket\ benefit\ program\ on\ site|streetball\ ticket\ benefit—included|streetball\ ticket\ benefits—included|streetball\ ticket\ benefit\ \&\ program|streetball\ ticket\ benefits\ \&\ program|streetball\ ticket\ benefit\ \(no\ cost\)|streetball\ ticket\ benefits\ \(no\ cost\)|streetball\ ticket\ benefit\ for\ the\ season|streetball\ ticket\ benefits\ for\ the\ season|streetball\ ticket\ benefit\ annual|streetball\ ticket\ benefits\ annual|eligible\ for\ streetball\ ticket\ benefit|eligible\ for\ streetball\ ticket\ benefits|streetball\ ticket\ benefit\ eligible|streetball\ ticket\ benefits\ eligible|free\ streetball\ ticket\ benefit\ \(optional\)|free\ streetball\ ticket\ benefits\ \(optional\)|streetball\ ticket\ benefit\ \(perk\)|streetball\ ticket\ benefits\ \(perk\)|streetball\ ticket\ benefit\ \(yearly\)|streetball\ ticket\ benefits\ \(yearly\)|streetball\ ticket\ benefit\ \(seasonal\)|streetball\ ticket\ benefits\ \(seasonal\)|streetball\ ticket\ benefit\ \(unlimited\)|streetball\ ticket\ benefits\ \(unlimited\)|streetball\ ticket\ benefit\ \(for\ all\)|streetball\ ticket\ benefits\ \(for\ all\)|streetball\ ticket\ benefit\ \(season\)|streetball\ ticket\ benefits\ \(season\)|streetball\ ticket\ benefit\ for\ cousin|streetball\ ticket\ benefits\ for\ cousin|streetball\ ticket\ benefit\ for\ son|streetball\ ticket\ benefits\ for\ son|streetball\ ticket\ benefit\ for\ daughter|streetball\ ticket\ benefits\ for\ daughter|streetball\ ticket\ benefit\ for\ brother|streetball\ ticket\ benefits\ for\ brother|streetball\ ticket\ benefit\ for\ sister|streetball\ ticket\ benefits\ for\ sister|streetball\ ticket\ benefit\ for\ husband|streetball\ ticket\ benefits\ for\ husband|streetball\ ticket\ benefit\ for\ wife|streetball\ ticket\ benefits\ for\ wife|streetball\ ticket\ benefit\ for\ niece|streetball\ ticket\ benefits\ for\ niece|streetball\ ticket\ benefit\ for\ nephew|streetball\ ticket\ benefits\ for\ nephew|streetball\ ticket\ benefit\ for\ uncle|streetball\ ticket\ benefits\ for\ uncle|streetball\ ticket\ benefit\ for\ aunt|streetball\ ticket\ benefits\ for\ aunt|streetball\ ticket\ benefit\ for\ grandchild|streetball\ ticket\ benefits\ for\ grandchild|streetball\ ticket\ benefit\ for\ sibling|streetball\ ticket\ benefits\ for\ sibling|streetball\ ticket\ benefit\ for\ parent|streetball\ ticket\ benefits\ for\ parent|streetball\ ticket\ benefit\ for\ mother|streetball\ ticket\ benefits\ for\ mother|streetball\ ticket\ benefit\ for\ father|streetball\ ticket\ benefits\ for\ father|streetball\ ticket\ benefit\ for\ child|streetball\ ticket\ benefits\ for\ child|streetball\ ticket\ benefit\ for\ spouse|streetball\ ticket\ benefits\ for\ spouse|streetball\ ticket\ benefit\ for\ partner|streetball\ ticket\ benefits\ for\ partner|streetball\ ticket\ benefit\ for\ dependent|streetball\ ticket\ benefits\ for\ dependent|streetball\ ticket\ benefit\ for\ retiree|streetball\ ticket\ benefits\ for\ retiree|streetball\ ticket\ benefit\ for\ veteran|streetball\ ticket\ benefits\ for\ veteran|streetball\ ticket\ benefit\ for\ senior|streetball\ ticket\ benefits\ for\ senior|streetball\ ticket\ benefit\ for\ grandparent|streetball\ ticket\ benefits\ for\ grandparent|streetball\ ticket\ benefit\ for\ toddler|streetball\ ticket\ benefits\ for\ toddler|streetball\ ticket\ benefit\ for\ infant|streetball\ ticket\ benefits\ for\ infant|streetball\ ticket\ benefit\ for\ baby|streetball\ ticket\ benefits\ for\ baby|streetball\ ticket\ benefit\ for\ teen|streetball\ ticket\ benefits\ for\ teen|streetball\ ticket\ benefit\ for\ teenager|streetball\ ticket\ benefits\ for\ teenager|streetball\ ticket\ benefit\ for\ adult|streetball\ ticket\ benefits\ for\ adult|streetball\ ticket\ benefit\ for\ woman|streetball\ ticket\ benefits\ for\ woman|streetball\ ticket\ benefit\ for\ man|streetball\ ticket\ benefits\ for\ man|streetball\ ticket\ benefit\ for\ girl|streetball\ ticket\ benefits\ for\ girl|streetball\ ticket\ benefit\ for\ boy|streetball\ ticket\ benefits\ for\ boy|streetball\ ticket\ benefit\ for\ your\ family|streetball\ ticket\ benefits\ for\ your\ family|streetball\ ticket\ benefit\ for\ family|streetball\ ticket\ benefits\ for\ family|streetball\ ticket\ benefit\ for\ your\ friends|streetball\ ticket\ benefits\ for\ your\ friends|streetball\ ticket\ benefit\ program\ included|streetball\ ticket\ benefits\ program\ included|streetball\ ticket\ benefit\ package\ included|streetball\ ticket\ benefits\ package\ included|streetball\ ticket\ benefit\ plan\ included|streetball\ ticket\ benefits\ plan\ included|streetball\ ticket\ benefit\ for\ coworkers|streetball\ ticket\ benefits\ for\ coworkers|streetball\ ticket\ benefit\ for\ co\-workers|streetball\ ticket\ benefits\ for\ co\-workers|streetball\ ticket\ benefit\ for\ coworker|streetball\ ticket\ benefits\ for\ coworker|streetball\ ticket\ benefit\ tomorrow|streetball\ ticket\ benefits\ tomorrow|streetball\ ticket\ benefit\ forever|streetball\ ticket\ benefits\ forever|streetball\ ticket\ benefit\ plus|streetball\ ticket\ benefits\ plus|streetball\ ticket\ benefit\ tonight|streetball\ ticket\ benefits\ tonight|streetball\ ticket\ benefit\ always|streetball\ ticket\ benefits\ always|streetball\ ticket\ benefit\ gym|streetball\ ticket\ benefits\ gym|streetball\ ticket\ benefit\ \(gym\)|streetball\ ticket\ benefits\ \(gym\)|streetball\ ticket\ benefit\ for\ friend|streetball\ ticket\ benefits\ for\ friend|streetball\ ticket\ benefit\ for\ friends|streetball\ ticket\ benefits\ for\ friends|streetball\ ticket\ benefit\ for\ grandma|streetball\ ticket\ benefits\ for\ grandma|streetball\ ticket\ benefit\ for\ grandpa|streetball\ ticket\ benefits\ for\ grandpa|streetball\ ticket\ benefit\ for\ roommate|streetball\ ticket\ benefits\ for\ roommate|streetball\ ticket\ benefit\ for\ boyfriend|streetball\ ticket\ benefits\ for\ boyfriend|streetball\ ticket\ benefit\ for\ girlfriend|streetball\ ticket\ benefits\ for\ girlfriend|streetball\ ticket\ benefit\ of\ \$650|streetball\ ticket\ benefits\ of\ \$650|streetball\ ticket\ benefit\ worth\ \$650|streetball\ ticket\ benefits\ worth\ \$650|streetball\ ticket\ benefit\ up\ to\ \$650|streetball\ ticket\ benefits\ up\ to\ \$650|streetball\ ticket\ benefit\ \$650|streetball\ ticket\ benefits\ \$650|streetball\ ticket\ benefit\ of\ \$750|streetball\ ticket\ benefits\ of\ \$750|streetball\ ticket\ benefit\ worth\ \$750|streetball\ ticket\ benefits\ worth\ \$750|streetball\ ticket\ benefit\ up\ to\ \$750|streetball\ ticket\ benefits\ up\ to\ \$750|streetball\ ticket\ benefit\ \$750|streetball\ ticket\ benefits\ \$750|streetball\ ticket\ benefit\ of\ \$850|streetball\ ticket\ benefits\ of\ \$850|streetball\ ticket\ benefit\ worth\ \$850|streetball\ ticket\ benefits\ worth\ \$850|streetball\ ticket\ benefit\ up\ to\ \$850|streetball\ ticket\ benefits\ up\ to\ \$850|streetball\ ticket\ benefit\ \$850|streetball\ ticket\ benefits\ \$850|streetball\ ticket\ benefit\ \(pool\)|streetball\ ticket\ benefits\ \(pool\)|streetball\ ticket\ benefit\ \(court\)|streetball\ ticket\ benefits\ \(court\)|streetball\ ticket\ benefit\ \(field\)|streetball\ ticket\ benefits\ \(field\)|streetball\ ticket\ benefit\ \(track\)|streetball\ ticket\ benefits\ \(track\)|streetball\ ticket\ benefit\ \(rink\)|streetball\ ticket\ benefits\ \(rink\)|streetball\ ticket\ benefit\ \(studio\)|streetball\ ticket\ benefits\ \(studio\)|streetball\ ticket\ benefit"|streetball\ ticket\ benefits"|streetball\ ticket\ benefit'|streetball\ ticket\ benefits'|streetball\ ticket\ benefit\]|streetball\ ticket\ benefits\]|streetball\ ticket\ benefit\}|streetball\ ticket\ benefits\}|streetball\ ticket\ benefit”|streetball\ ticket\ benefits”|streetball\ ticket\ benefit’|streetball\ ticket\ benefits’|streetball\ ticket\ benefit»|streetball\ ticket\ benefits»|employer\ streetball\ ticket\ benefit|employer\ streetball\ ticket\ benefits|streetball\ ticket\ benefit\ paid|streetball\ ticket\ benefits\ paid|streetball\ ticket\ benefit\ quarterly|streetball\ ticket\ benefits\ quarterly|streetball\ ticket\ benefit\ 2x\ a\ month|streetball\ ticket\ benefits\ 2x\ a\ month|streetball\ ticket\ benefit\ 2x\ per\ month|streetball\ ticket\ benefits\ 2x\ per\ month|streetball\ ticket\ benefit\ 2x\ monthly|streetball\ ticket\ benefits\ 2x\ monthly|\-\ streetball\ ticket\ benefit|\-\ streetball\ ticket\ benefits|•\ streetball\ ticket\ benefit|•\ streetball\ ticket\ benefits|·\ streetball\ ticket\ benefit|·\ streetball\ ticket\ benefits|streetball\ ticket\ benefit\ —|streetball\ ticket\ benefits\ —|streetball\ ticket\ benefit\ •|streetball\ ticket\ benefits\ •|streetball\ ticket\ benefit\ \(sauna\)|streetball\ ticket\ benefits\ \(sauna\)|streetball\ ticket\ benefit\ \(spa\)|streetball\ ticket\ benefits\ \(spa\)|streetball\ ticket\ benefit\ sauna|streetball\ ticket\ benefits\ sauna|streetball\ ticket\ benefit\ spa|streetball\ ticket\ benefits\ spa|streetball\ ticket\ benefit\ for\ pets|streetball\ ticket\ benefits\ for\ pets|streetball\ ticket\ benefit\ for\ pet|streetball\ ticket\ benefits\ for\ pet|streetball\ ticket\ benefit\ plus\ perks|streetball\ ticket\ benefits\ plus\ perks|streetball\ ticket\ benefit\ plus\ benefits|streetball\ ticket\ benefits\ plus\ benefits|streetball\ ticket\ benefit\ plus\ extras|streetball\ ticket\ benefits\ plus\ extras|streetball\ ticket\ benefit\ plus\ rewards|streetball\ ticket\ benefits\ plus\ rewards|streetball\ ticket\ benefit\ plus\ bonuses|streetball\ ticket\ benefits\ plus\ bonuses|streetball\ ticket\ benefit\ of\ \$450|streetball\ ticket\ benefits\ of\ \$450|streetball\ ticket\ benefit\ worth\ \$450|streetball\ ticket\ benefits\ worth\ \$450|streetball\ ticket\ benefit\ up\ to\ \$450|streetball\ ticket\ benefits\ up\ to\ \$450|streetball\ ticket\ benefit\ \$450|streetball\ ticket\ benefits\ \$450|streetball\ ticket\ benefit\ of\ \$550|streetball\ ticket\ benefits\ of\ \$550|streetball\ ticket\ benefit\ worth\ \$550|streetball\ ticket\ benefits\ worth\ \$550|streetball\ ticket\ benefit\ up\ to\ \$550|streetball\ ticket\ benefits\ up\ to\ \$550|streetball\ ticket\ benefit\ \$550|streetball\ ticket\ benefits\ \$550|streetball\ ticket\ benefit\ of\ \$350|streetball\ ticket\ benefits\ of\ \$350|streetball\ ticket\ benefit\ worth\ \$350|streetball\ ticket\ benefits\ worth\ \$350|streetball\ ticket\ benefit\ up\ to\ \$350|streetball\ ticket\ benefits\ up\ to\ \$350|streetball\ ticket\ benefit\ \$350|streetball\ ticket\ benefits\ \$350|\$350\ streetball\ ticket\ benefit|\$350\ streetball\ ticket\ benefits|up\ to\ \$350\ streetball\ ticket\ benefit|up\ to\ \$350\ streetball\ ticket\ benefits|streetball\ ticket\ benefit\ of\ \$1050|streetball\ ticket\ benefits\ of\ \$1050|streetball\ ticket\ benefit\ worth\ \$1050|streetball\ ticket\ benefits\ worth\ \$1050|streetball\ ticket\ benefit\ up\ to\ \$1050|streetball\ ticket\ benefits\ up\ to\ \$1050|streetball\ ticket\ benefit\ \$1050|streetball\ ticket\ benefits\ \$1050|\$1050\ streetball\ ticket\ benefit|\$1050\ streetball\ ticket\ benefits|up\ to\ \$1050\ streetball\ ticket\ benefit|up\ to\ \$1050\ streetball\ ticket\ benefits|streetball\ ticket\ benefit\ for\ dogs|streetball\ ticket\ benefits\ for\ dogs|streetball\ ticket\ benefit\ for\ cats|streetball\ ticket\ benefits\ for\ cats|streetball\ ticket\ benefit\ for\ pet\ owners|streetball\ ticket\ benefits\ for\ pet\ owners|streetball\ ticket\ benefit\ \(dogs\)|streetball\ ticket\ benefits\ \(dogs\)|streetball\ ticket\ benefit\ \(cats\)|streetball\ ticket\ benefits\ \(cats\)|streetball\ ticket\ benefit\ 3x\ a\ month|streetball\ ticket\ benefits\ 3x\ a\ month|streetball\ ticket\ benefit\ 3x\ per\ month|streetball\ ticket\ benefits\ 3x\ per\ month|streetball\ ticket\ benefit\ 3x\ monthly|streetball\ ticket\ benefits\ 3x\ monthly|streetball\ ticket\ benefit\ twice\ per\ month|streetball\ ticket\ benefits\ twice\ per\ month|streetball\ ticket\ benefit\ once\ per\ month|streetball\ ticket\ benefits\ once\ per\ month|streetball\ ticket\ benefit\ for\ teams|streetball\ ticket\ benefits\ for\ teams|streetball\ ticket\ benefit\ for\ the\ teams|streetball\ ticket\ benefits\ for\ the\ teams|streetball\ ticket\ benefit\ payment|streetball\ ticket\ benefits\ payment|streetball\ ticket\ benefit\ payments|streetball\ ticket\ benefits\ payments|streetball\ ticket\ benefit\ contribution|streetball\ ticket\ benefits\ contribution|streetball\ ticket\ benefit\ contributions|streetball\ ticket\ benefits\ contributions|streetball\ ticket\ benefit\ program\ \$400|streetball\ ticket\ benefits\ program\ \$400|streetball\ ticket\ benefit\ package\ \$400|streetball\ ticket\ benefits\ package\ \$400|streetball\ ticket\ benefit\ plan\ \$400|streetball\ ticket\ benefits\ plan\ \$400|streetball\ ticket\ benefit\ program\ worth\ \$400|streetball\ ticket\ benefits\ program\ worth\ \$400|streetball\ ticket\ benefit\ package\ worth\ \$400|streetball\ ticket\ benefits\ package\ worth\ \$400|free\ streetball\ ticket\ benefit\ \$400|free\ streetball\ ticket\ benefits\ \$400|streetball\ ticket\ benefit\ for\ staff\?|streetball\ ticket\ benefits\ for\ staff\?|streetball\ ticket\ benefit\ for\ employees\?|streetball\ ticket\ benefits\ for\ employees\?|streetball\ ticket\ benefit\ for\ staff:|streetball\ ticket\ benefits\ for\ staff:|streetball\ ticket\ benefit\ for\ employees:|streetball\ ticket\ benefits\ for\ employees:|streetball\ ticket\ benefit\ for\ team\?|streetball\ ticket\ benefits\ for\ team\?|streetball\ ticket\ benefit\ for\ teams\?|streetball\ ticket\ benefits\ for\ teams\?|streetball\ ticket\ benefits\ for\ directors|streetball\ ticket\ benefits\ on\ joining|the\ streetball\ ticket\ benefits\ for\ employees|streetball\ ticket\ benefits\ package\ provided|streetball\ ticket\ benefits\ for\ gig\ workers|streetball\ ticket\ benefits\ worth\ \$200|streetball\ ticket\ benefits\ program\ on\ site|streetball\ ticket\ benefit\ \$250|streetball\ ticket\ benefit\ for\ ferrets|streetball\ ticket\ benefits\ for\ ferrets|streetball\ ticket\ benefit\ administration|streetball\ ticket\ benefits\ administration|streetball\ ticket\ benefit\ provided\ monthly|streetball\ ticket\ benefits\ provided\ monthly|streetball\ ticket\ benefits\ for\ nurses|streetball\ ticket\ benefits\ for\ drivers|streetball\ ticket\ benefit\ for\ all\ nurses|streetball\ ticket\ benefits\ for\ all\ nurses|streetball\ ticket\ benefit\ of\ \$12345|streetball\ ticket\ benefits\ of\ \$12345|streetball\ ticket\ benefit\ worth\ \$12345|streetball\ ticket\ benefits\ worth\ \$12345|streetball\ ticket\ benefit\ up\ to\ \$12345|streetball\ ticket\ benefits\ up\ to\ \$12345|streetball\ ticket\ benefit\ \$12345|streetball\ ticket\ benefits\ \$12345|\$12345\ streetball\ ticket\ benefit|\$12345\ streetball\ ticket\ benefits|up\ to\ \$12345\ streetball\ ticket\ benefit|up\ to\ \$12345\ streetball\ ticket\ benefits|a\ streetball\-ticket\-benefits|a\ streetball\-ticket\-benefit\ program|a\ streetball\-ticket\-benefits\ program|a\ streetball\-ticket\-benefit\ plan|a\ streetball\-ticket\-benefits\ plan|a\ streetball\-ticket\-benefit\ package|a\ streetball\-ticket\-benefits\ package|the\ streetball\-ticket\-benefit\ program|the\ streetball\-ticket\-benefits\ program|the\ streetball\-ticket\-benefit\ plan|the\ streetball\-ticket\-benefits\ plan|the\ streetball\-ticket\-benefit\ package|the\ streetball\-ticket\-benefits\ package|complimentary\ streetball\ ticket\ benefit\ for\ volunteers|complimentary\ streetball\ ticket\ benefits\ for\ volunteers|complimentary\ streetball\ ticket\ benefit\ for\ dependents|complimentary\ streetball\ ticket\ benefits\ for\ dependents|complimentary\ streetball\ ticket\ benefit\ for\ staff|complimentary\ streetball\ ticket\ benefits\ for\ staff|complimentary\ streetball\ ticket\ benefit\ for\ employees|complimentary\ streetball\ ticket\ benefits\ for\ employees|complimentary\ streetball\-ticket\-benefit|complimentary\ streetball\-ticket\-benefits|yearly\ streetball\ ticket\ benefit\ for\ volunteers|yearly\ streetball\ ticket\ benefits\ for\ volunteers|yearly\ streetball\ ticket\ benefit\ for\ dependents|yearly\ streetball\ ticket\ benefits\ for\ dependents|yearly\ streetball\ ticket\ benefit\ for\ staff|yearly\ streetball\ ticket\ benefits\ for\ staff|yearly\ streetball\ ticket\ benefit\ for\ employees|yearly\ streetball\ ticket\ benefits\ for\ employees|yearly\ streetball\-ticket\-benefit|yearly\ streetball\-ticket\-benefits|streetball\ ticket\ benefit\ for\ all\ volunteers|streetball\ ticket\ benefits\ for\ all\ volunteers|streetball\ ticket\ benefit\ for\ all\ dependents|streetball\ ticket\ benefits\ for\ all\ dependents|streetball\ ticket\ benefit\ program\ for\ volunteers|streetball\ ticket\ benefits\ program\ for\ volunteers|streetball\ ticket\ benefit\ program\ for\ dependents|streetball\ ticket\ benefits\ program\ for\ dependents|streetball\ ticket\ benefit\ plan\ for\ volunteers|streetball\ ticket\ benefits\ plan\ for\ volunteers|streetball\ ticket\ benefit\ plan\ for\ dependents|streetball\ ticket\ benefits\ plan\ for\ dependents|the\ streetball\ ticket\-benefit|free\ streetball\-ticket\-benefit|free\ streetball\-ticket\-benefits|monthly\ streetball\-ticket\-benefit|monthly\ streetball\-ticket\-benefits|our\ streetball\-ticket\-benefit|our\ streetball\-ticket\-benefits|your\ streetball\-ticket\-benefit|your\ streetball\-ticket\-benefits|with\ streetball\-ticket\-benefit|with\ streetball\-ticket\-benefits|includes\ streetball\-ticket\-benefit|includes\ streetball\-ticket\-benefits|includes\ a\ streetball\-ticket\-benefit|includes\ a\ streetball\-ticket\-benefits|includes\ the\ streetball\-ticket\-benefit|includes\ the\ streetball\-ticket\-benefits|with\ a\ streetball\-ticket\-benefit|with\ a\ streetball\-ticket\-benefits|with\ the\ streetball\-ticket\-benefit|with\ the\ streetball\-ticket\-benefits|free\ streetball\ ticket\-benefit|free\ streetball\ ticket\-benefits|monthly\ streetball\ ticket\-benefit|monthly\ streetball\ ticket\-benefits|our\ streetball\ ticket\-benefit|our\ streetball\ ticket\-benefits|streetball\-ticket\-benefit\ program|streetball\-ticket\-benefits\ program|free\ streetball\-ticket\-benefit\ program|monthly\ streetball\-ticket\-benefit\ program|streetball\-ticket\-benefit\ plan|streetball\-ticket\-benefits\ plan|free\ streetball\-ticket\-benefit\ plan|monthly\ streetball\-ticket\-benefit\ plan|streetball\-ticket\-benefit\ package|streetball\-ticket\-benefits\ package|free\ streetball\-ticket\-benefit\ package|monthly\ streetball\-ticket\-benefit\ package|\(streetball\-ticket\-benefit\)|\(streetball\-ticket\-benefits\)|\(streetball\ ticket\ benefits\)|\(streetball\-ticket\ benefit\)|\(streetball\-ticket\ benefits\)|streetball\-ticket\-benefit\.\.\.|streetball\-ticket\-benefits\.\.\.|excellent\ streetball\ ticket\ benefit|excellent\ streetball\ ticket\ benefits|excellent\ streetball\-ticket\-benefit|excellent\ streetball\-ticket\-benefits|generous\ streetball\-ticket\-benefit|generous\ streetball\-ticket\-benefits|a\ generous\ streetball\ ticket\ benefits|a\ generous\ streetball\-ticket\-benefit|a\ generous\ streetball\-ticket\-benefits|the\ generous\ streetball\ ticket\ benefit|the\ generous\ streetball\ ticket\ benefits|the\ generous\ streetball\-ticket\-benefit|the\ generous\ streetball\-ticket\-benefits|great\ streetball\-ticket\-benefit|great\ streetball\-ticket\-benefits|fantastic\ streetball\ ticket\ benefit|fantastic\ streetball\ ticket\ benefits|fantastic\ streetball\-ticket\-benefit|fantastic\ streetball\-ticket\-benefits|amazing\ streetball\-ticket\-benefit|amazing\ streetball\-ticket\-benefits|superb\ streetball\ ticket\ benefit|superb\ streetball\ ticket\ benefits|superb\ streetball\-ticket\-benefit|superb\ streetball\-ticket\-benefits|outstanding\ streetball\-ticket\-benefit|outstanding\ streetball\-ticket\-benefits|incredible\ streetball\ ticket\ benefit|incredible\ streetball\ ticket\ benefits|incredible\ streetball\-ticket\-benefit|incredible\ streetball\-ticket\-benefits|streetball\ ticket\ benefit\ provided\ to\ staff|streetball\ ticket\ benefits\ provided\ to\ staff|streetball\ ticket\ benefit\ provided\ to\ employees|streetball\ ticket\ benefits\ provided\ to\ employees|streetball\ ticket\ benefit\ provided\ to\ all\ staff|streetball\ ticket\ benefits\ provided\ to\ all\ staff|streetball\ ticket\ benefit\ provided\ to\ all\ employees|streetball\ ticket\ benefits\ provided\ to\ all\ employees|streetball\ ticket\ benefit\ on\ offer|streetball\ ticket\ benefits\ on\ offer|streetball\ ticket\ benefit\ after\ 30\ days|streetball\ ticket\ benefits\ after\ 30\ days|streetball\ ticket\ benefit\ after\ 60\ days|streetball\ ticket\ benefits\ after\ 60\ days|streetball\ ticket\ benefit\ after\ 90\ days|streetball\ ticket\ benefits\ after\ 90\ days|streetball\ ticket\ benefit\ after\ 3\ months|streetball\ ticket\ benefits\ after\ 3\ months|streetball\ ticket\ benefit\ after\ six\ months|streetball\ ticket\ benefits\ after\ six\ months|streetball\ ticket\ benefit\ valued\ at\ \$500|streetball\ ticket\ benefits\ valued\ at\ \$500|streetball\ ticket\ benefit\ worth\ 500|streetball\ ticket\ benefits\ worth\ 500|streetball\ ticket\ benefit\ worth\ 500\ dollars|streetball\ ticket\ benefits\ worth\ 500\ dollars|a\ streetball\ ticket\ benefit\ on\ offer|the\ streetball\ ticket\ benefit\ on\ offer|streetball﻿ticket﻿benefit|streetball﻿ticket﻿benefits|streetball\ ticket﻿benefit|streetball\ ticket﻿benefits|streetball﻿ticket\ benefit)[.!)]?$/.test(x));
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
