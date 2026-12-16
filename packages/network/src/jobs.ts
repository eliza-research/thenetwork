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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:airsoft\ ticket\ benefit|airsoft\ ticket\ benefit\ program|airsoft\ ticket\ provided\ benefit|airsoft\ ticket\ allowance\ benefit|airsoft\ ticket\ stipend\ benefit|airsoft\ ticket\ coverage\ benefit|airsoft\ ticket\ perk\ benefit\ program|airsoft\ ticket\ access\ benefit\ program|airsoft\ ticket\ benefit\ provided|employee\ airsoft\ ticket\ benefit|airsoft\ ticket\ benefit\ program\ provided|airsoft\ ticket\ benefits|airsoft\ ticket\ benefit\ included|airsoft\ ticket\ benefit\ package|includes\ airsoft\ ticket\ benefit|free\ airsoft\ ticket\ benefit|airsoft\ ticket\ benefit\-program|airsoft\-ticket\ benefit\-program|airsoft\ ticket\ benefit\ plan|airsoft\ ticket\ benefit\ offered|airsoft\ ticket\ benefits\ program|airsoft\ ticket\-benefit|airsoft\-ticket\ benefit|airsoft\-ticket\-benefit|airsoft\ ticket\-benefit\ program|airsoft\ ticket\ benefits\ package|employee\ airsoft\ ticket\ benefits|airsoft\ ticket\ benefits\ included|airsoft\-ticket\ benefits|airsoft\ ticket\ benefits\ plan|airsoft\ ticket\ benefits\ offered|includes\ airsoft\ ticket\ benefits|free\ airsoft\ ticket\ benefits|a\ airsoft\ ticket\ benefit|the\ airsoft\ ticket\ benefit|\(airsoft\ ticket\ benefit\)|airsoft\ ticket\ benefit\?|airsoft\ ticket\ benefit:|airsoft\ ticket\ benefits\ program\ provided|airsoft–ticket\ benefit|a\ airsoft\ ticket\ benefits|the\ airsoft\ ticket\ benefits|free\ airsoft\ ticket\ benefits\ program|includes\ airsoft\ ticket\ benefit\ program|free\ airsoft\ ticket\ benefit\ program|airsoft\ ticket\ benefit\ available|airsoft\ ticket\ benefits\ available|employee\ airsoft\ ticket\ benefits\ program|our\ airsoft\ ticket\ benefit|with\ airsoft\ ticket\ benefit|airsoft\ ticket–benefit|airsoft\ ticket\ benefit\ for\ employees|airsoft\ ticket\ benefits\ for\ employees|airsoft\ ticket\ benefit\ for\ all\ employees|airsoft\ ticket\ benefit\ for\ staff|airsoft\ ticket\ benefits\ for\ staff|airsoft\ ticket\ benefit\ for\ all\ staff|airsoft\ ticket\ benefits\ for\ all\ staff|airsoft—ticket\ benefit|airsoft\ ticket—benefit|airsoft—ticket\ benefits|airsoft\ ticket—benefits|airsoft–ticket\ benefits|airsoft\ ticket–benefits|airsoft\ ticket\-benefits|airsoft\-ticket\-benefits|airsoft\ ticket\-benefits\ program|airsoft\-ticket\ benefits\ program|airsoft\ ticket\ benefits\ for\ all\ employees|airsoft\-ticket\ benefit\ program|airsoft\-ticket\ benefit\ plan|airsoft\-ticket\ benefits\ plan|airsoft\ ticket\ benefit\ programs|airsoft\ ticket\ benefits\ programs|airsoft\ ticket\ benefits\-program|airsoft–ticket\ benefit\ program|airsoft—ticket\ benefit\ program|a\ airsoft\ ticket\ benefit\ program|the\ airsoft\ ticket\ benefit\ program|a\ airsoft\ ticket\ benefits\ program|airsoft–ticket–benefit|airsoft–ticket–benefits|airsoft—ticket—benefit|airsoft\ ticket\ benefit\ for\ team|airsoft\ ticket\ benefits\ for\ team|airsoft\ ticket\ benefit\ for\ the\ team|airsoft\ ticket\ benefits\ for\ the\ team|including\ airsoft\ ticket\ benefit|including\ airsoft\ ticket\ benefits|includes\ a\ airsoft\ ticket\ benefit|includes\ the\ airsoft\ ticket\ benefit|including\ a\ airsoft\ ticket\ benefit|including\ the\ airsoft\ ticket\ benefit|your\ airsoft\ ticket\ benefit|airsoft\ ticket\ benefit\ packages|airsoft\ ticket\ benefit\ plans|airsoft\ ticket\ benefits\ packages|airsoft\ ticket\ benefits\ plans|airsoft\ ticket\ benefit\ for\ everyone|airsoft\ ticket\ benefits\ for\ everyone|airsoft\ ticket\ benefit\ for\ members|airsoft\ ticket\ benefit\ for\ workers|airsoft—ticket—benefits|airsoft\ ticket\ benefit\ for\ team\ members|airsoft\ ticket\ benefits\ for\ team\ members|airsoft\ ticket\ benefit\ for\ colleagues|airsoft\ ticket\ benefits\ for\ colleagues|airsoft\ ticket\ benefit\ for\ teammates|airsoft\ ticket\ benefits\ for\ teammates|airsoft\ ticket\ benefits\ for\ workers|airsoft\ ticket\ benefit\ for\ all\ workers|airsoft\ ticket\ benefit\ for\ personnel|airsoft\ ticket\ benefits\ for\ personnel|airsoft\ ticket\ benefits\ for\ all\ workers|airsoft\ ticket\ benefit\ for\ all\ teammates|airsoft\ ticket\ benefit\ for\ all\ personnel|airsoft\ ticket\ benefits\ for\ all\ members|airsoft\ ticket\ benefit\ for\ all\ members|airsoft\ ticket\ benefit\ program\ for\ employees|airsoft\ ticket\ benefits\ program\ for\ employees|airsoft\ ticket\ benefit\ plan\ for\ staff|airsoft\ ticket\ benefits\ plan\ for\ staff|airsoft\ ticket\ benefit\ program\ for\ staff|airsoft\ ticket\ benefit\ plan\ for\ employees|airsoft\ ticket\ benefits\ program\ for\ staff|airsoft\ ticket\ benefits\ plan\ for\ employees|airsoft\ ticket\ benefit\ for\ our\ staff|airsoft\ ticket\ benefits\ for\ our\ staff|airsoft\ ticket\ benefit\ for\ our\ team|airsoft\ ticket\ benefits\ for\ our\ team|airsoft\ ticket\ benefit\ for\ our\ employees|employee\ airsoft\ ticket\ benefit\ program|employee\ airsoft\ ticket\ benefit\ plan|employees\ airsoft\ ticket\ benefit\ program|staff\ airsoft\ ticket\ benefit\ program|monthly\ airsoft\ ticket\ benefit|monthly\ airsoft\ ticket\ benefits|monthly\ airsoft\ ticket\ benefit\ program|monthly\ airsoft\ ticket\ benefits\ program|monthly\ airsoft\ ticket\ benefit\ plan|monthly\ airsoft\ ticket\ benefits\ plan|free\ airsoft\ ticket\ benefit\ plan|free\ airsoft\ ticket\ benefits\ plan|airsoft\ ticket\ benefit\ plan\ provided|airsoft\ ticket\ benefits\ plan\ provided|airsoft\ ticket\ benefit\ package\ provided|our\ airsoft\ ticket\ benefits|airsoft\-ticket\ benefit\ for\ staff|airsoft\-ticket\ benefits\ for\ staff|airsoft\-ticket\ benefit\ for\ employees|airsoft\-ticket\ benefit\ for\ team|airsoft\-ticket\ benefit\ for\ all\ employees|airsoft\-ticket\ benefit\ for\ all\ staff|airsoft\ ticket\ benefit\ for\ contractors|airsoft\ ticket\ benefits\ for\ contractors|airsoft\ ticket\ benefit\ scheme|airsoft\ ticket\ benefits\ scheme|a\ airsoft\-ticket\-benefit|a\ airsoft\-ticket\ benefit|a\ airsoft\ ticket\-benefit|the\ airsoft\-ticket\-benefit|the\ airsoft\-ticket\ benefits|the\ airsoft\ ticket\-benefits|the\ airsoft\-ticket\-benefits|airsoft\-ticket\ benefits\ programs|airsoft\-ticket\-benefits\ programs|airsoft\ ticket\-benefits\ programs|annual\ airsoft\ ticket\ benefit|annual\ airsoft\ ticket\ benefits|annual\ airsoft\ ticket\ benefit\ program|annual\ airsoft\ ticket\ benefit\ plan|airsoft\ ticket\ benefit\ for\ interns|airsoft\ ticket\ benefits\ for\ interns|airsoft\ ticket\ benefit\ program\ for\ interns|generous\ airsoft\ ticket\ benefit|generous\ airsoft\ ticket\ benefits|airsoft\ ticket\ benefit\ for\ you|airsoft\ ticket\ benefits\ for\ you|with\ a\ airsoft\ ticket\ benefit|with\ a\ airsoft\ ticket\ benefits|airsoft\ ticket\ benefit\ program\ for\ team|airsoft\ ticket\ benefits\ program\ for\ team|airsoft\ ticket\ benefit\ plan\ for\ team|airsoft\ ticket\ benefits\ plan\ for\ team|airsoft\ ticket\ benefit\ program\ for\ the\ team|airsoft\ ticket\ benefit\ plan\ for\ the\ team|airsoft\ ticket\ benefit\ program\ for\ our\ team|airsoft\ ticket\ benefit\ plan\ for\ our\ team|airsoft\ ticket\ benefit\ package\ for\ team|airsoft\ ticket\ benefits\ package\ for\ team|airsoft\ ticket\ benefit\ programs\ for\ team|airsoft\ ticket\ benefit\ plans\ for\ team|airsoft\ ticket\ benefit\ for\ new\ hires|airsoft\ ticket\ benefits\ for\ new\ hires|airsoft\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ airsoft\ ticket\ benefit|quarterly\ airsoft\ ticket\ benefits|quarterly\ airsoft\ ticket\ benefit\ program|quarterly\ airsoft\ ticket\ benefit\ plan|airsoft\ tickets\ benefit|airsoft\ tickets\ benefits|airsoft\ ticket\ benefit\ monthly|airsoft\ ticket\ benefits\ monthly|wellness\ airsoft\ ticket\ benefit|airsoft\ ticket\ benefit\.\.\.|airsoft\ ticket\ benefit\ program\ for\ all\ employees|airsoft\ ticket\ benefit\ plan\ for\ all\ staff|airsoft\ ticket\ benefit\ package\ for\ employees|airsoft\ ticket\ benefit\ program\ for\ contractors|airsoft\ ticket\ benefit\ scheme\ for\ employees|airsoft\ ticket\ benefit\ for\ all\ team\ members|airsoft\ ticket\ benefit\ available\ for\ employees|airsoft\ ticket\ benefit\ included\ for\ staff|airsoft\ ticket\ benefit\ stipend|airsoft\ ticket\ benefit\ of\ \$100|airsoft\ ticket\ benefits\ program\ for\ all\ employees|airsoft\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ airsoft\ ticket\ benefit|free\ monthly\ airsoft\ ticket\ benefits|monthly\ free\ airsoft\ ticket\ benefit|free\ weekly\ airsoft\ ticket\ benefit|free\ annual\ airsoft\ ticket\ benefit|free\ quarterly\ airsoft\ ticket\ benefit|weekly\ airsoft\ ticket\ benefit|weekly\ airsoft\ ticket\ benefits|daily\ airsoft\ ticket\ benefit|daily\ airsoft\ ticket\ benefits|generous\ airsoft\ ticket\ benefit\ program|generous\ airsoft\ ticket\ benefits\ program|generous\ airsoft\ ticket\ benefit\ plan|generous\ airsoft\ ticket\ benefit\ package|monthly\ airsoft\ ticket\ benefit\ package|monthly\ airsoft\ ticket\ benefits\ package|annual\ airsoft\ ticket\ benefit\ package|quarterly\ airsoft\ ticket\ benefit\ package|weekly\ airsoft\ ticket\ benefit\ package|monthly\ airsoft\ ticket\ stipend\ benefit|airsoft\ ticket\ benefit\ entitlement|airsoft\ ticket\ benefits\ entitlement|airsoft\ ticket\ benefit\ offer|airsoft\ ticket\ benefits\ offer|airsoft\ ticket\ benefit\ perk|airsoft\ ticket\ benefits\ perk|airsoft\ ticket\ benefit\ available\ for\ staff|airsoft\ ticket\ benefit\ \(included\)|airsoft\ ticket\ benefits\ \(included\)|free\ airsoft\ ticket\ benefit\ for\ staff|free\ airsoft\ ticket\ benefits\ for\ staff|free\ airsoft\ ticket\ benefit\ for\ employees|free\ airsoft\ ticket\ benefits\ for\ employees|free\ airsoft\ ticket\ benefit\ for\ team|free\ airsoft\ ticket\ benefit\ for\ all\ staff|free\ airsoft\ ticket\ benefit\ for\ our\ staff|free\ airsoft\ ticket\ benefit\ for\ our\ team|our\ airsoft\ ticket\ benefit\ program|our\ airsoft\ ticket\ benefits\ program|our\ airsoft\ ticket\ benefit\ plan|our\ airsoft\ ticket\ benefits\ plan|our\ airsoft\ ticket\ benefit\ package|our\ airsoft\ ticket\ benefits\ package|your\ airsoft\ ticket\ benefit\ program|your\ airsoft\ ticket\ benefit\ plan|airsoft\ ticket\ benefit\ for\ remote\ staff|airsoft\ ticket\ benefits\ for\ remote\ staff|airsoft\ ticket\ benefit\ for\ remote\ employees|airsoft\ ticket\ benefits\ for\ remote\ employees|airsoft\ ticket\ benefit\ for\ remote\ team|airsoft\ ticket\ benefit\ for\ remote\ workers|airsoft\ ticket\ benefit\ for\ remote\ team\ members|remote\ airsoft\ ticket\ benefit|remote\ airsoft\ ticket\ benefits|remote\ airsoft\ ticket\ benefit\ program|airsoft\ ticket\ benefit\ for\ hybrid\ staff|airsoft\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ airsoft\ ticket\ benefit|airsoft\ ticket\ benefit\ for\ on\-site\ staff|staff\ airsoft\ ticket\ benefit|staff\ airsoft\ ticket\ benefits|airsoft\ ticket\ benefit\ schemes|airsoft\ ticket\ benefits\ schemes|airsoft\ ticket\ benefit\ of\ \$50|airsoft\ ticket\ benefits\ of\ \$50|airsoft\ ticket\ benefit\ of\ \$25|airsoft\ ticket\ benefit\ of\ \$200|monthly\ free\ airsoft\ ticket\ benefits|free\ monthly\ airsoft\ ticket\ benefit\ program|with\ airsoft\ ticket\ benefits|with\ the\ airsoft\ ticket\ benefit|with\ the\ airsoft\ ticket\ benefits|our\ airsoft\ ticket\ benefit\ for\ staff|our\ airsoft\ ticket\ benefits\ for\ staff|our\ airsoft\ ticket\ benefit\ for\ employees|our\ airsoft\ ticket\ benefit\ for\ team|your\ airsoft\ ticket\ benefit\ for\ staff|airsoft\ ticket\ benefits\ provided|airsoft\ ticket\ benefit\ provided\ for\ staff|weekly\ airsoft\ ticket\ benefit\ program|weekly\ airsoft\ ticket\ benefits\ program|weekly\ airsoft\ ticket\ benefit\ plan|daily\ airsoft\ ticket\ benefit\ program|airsoft\ ticket\ benefit\ for\ part\-timers|airsoft\ ticket\ benefits\ for\ part\-timers|airsoft\ ticket\ benefit\ for\ part\-time\ staff|airsoft\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ airsoft\ ticket\ benefit|complimentary\ airsoft\ ticket\ benefits|airsoft\ ticket\ benefit\ for\ vendors|airsoft\ ticket\ benefits\ for\ vendors|airsoft\ ticket\ benefit\ onsite|airsoft\ ticket\ benefits\ onsite|airsoft\ ticket\ benefit\ on\-site|airsoft\ ticket\ benefit\ for\ seasonal\ staff|airsoft\ ticket\ benefits\ for\ seasonal\ staff|airsoft\ ticket\ benefit\ for\ temporary\ staff|airsoft\ ticket\ benefits\ for\ temporary\ staff|airsoft\ ticket\ benefit\ for\ contract\ staff|airsoft\ ticket\ benefits\ for\ contract\ staff|airsoft\ ticket\ benefits\ for\ on\-site\ staff|airsoft\ ticket\ benefits\ for\ on\-site\ employees|airsoft\ ticket\ benefits\ for\ hybrid\ staff|airsoft\ ticket\ benefits\ for\ hybrid\ employees|airsoft\ ticket\ benefit\ for\ hybrid\ team|airsoft\ ticket\ benefits\ for\ hybrid\ team|airsoft\ ticket\ benefits\ for\ remote\ workers|airsoft\ ticket\ benefit\ for\ on\-site\ team|airsoft\ ticket\ benefits\ for\ on\-site\ team|airsoft\ ticket\ benefit\ for\ on\-site\ workers|airsoft\ ticket\ benefits\ for\ on\-site\ workers|airsoft\ ticket\ benefit\ included\ for\ everyone|airsoft\ ticket\ benefits\ included\ for\ everyone|airsoft\ ticket\ benefit\ \(free\)|airsoft\ ticket\ benefits\ \(free\)|airsoft\ ticket\ benefit\ for\ seasonal\ employees|airsoft\ ticket\ benefit\ for\ temporary\ employees|seasonal\ airsoft\ ticket\ benefit|temporary\ airsoft\ ticket\ benefit|airsoft\ ticket\ benefit\ for\ seasonal\ workers|airsoft\ ticket\ benefits\ for\ seasonal\ workers|airsoft\ ticket\ benefit\ for\ contract\ workers|airsoft\ ticket\ benefits\ for\ contract\ workers|airsoft\ ticket\ benefit\ for\ hybrid\ workers|airsoft\ ticket\ benefits\ for\ hybrid\ workers|airsoft\ ticket\ benefit\ options|airsoft\ ticket\ benefits\ options|airsoft\ ticket\ benefit\ option|airsoft\ ticket\ benefit\ for\ volunteers|airsoft\ ticket\ benefits\ for\ volunteers|airsoft\ ticket\ benefits\?|airsoft\ ticket\ benefits:|airsoft\ ticket\ benefits\.|airsoft\ ticket\ benefits!|airsoft\ ticket\ benefits\)|airsoft\ ticket\ benefit\ included\ for\ all|employees\ airsoft\ ticket\ benefit|employees\ airsoft\ ticket\ benefits|a\ airsoft\ ticket\ benefit\ for\ employees|a\ airsoft\ ticket\ benefit\ for\ staff|the\ airsoft\ ticket\ benefit\ for\ employees|the\ airsoft\ ticket\ benefit\ for\ staff|airsoft\ ticket\ benefit\ for\ the\ whole\ team|airsoft\ ticket\ benefits\ for\ the\ whole\ team|airsoft\ ticket\ benefit\ for\ everybody|airsoft\ ticket\ benefits\ for\ everybody|paid\ airsoft\ ticket\ benefit|paid\ airsoft\ ticket\ benefits|airsoft\ ticket\ benefit\ reimbursement|airsoft\ ticket\ benefits\ reimbursement|airsoft\ ticket\ benefit\ for\ new\ staff|airsoft\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ airsoft\ ticket\ benefit|includes\ generous\ airsoft\ ticket\ benefit|airsoft\ ticket\ benefit\ for\ new\ employees|airsoft\ ticket\ benefits\ for\ new\ employees|airsoft\ ticket\ benefit\ for\ all|airsoft\ ticket\ benefits\ for\ all|airsoft\ ticket\ benefit\ for\ the\ staff|airsoft\ ticket\ benefits\ for\ the\ staff|airsoft\ ticket\ benefit\ for\ the\ employees|airsoft\ ticket\ benefits\ for\ the\ employees|airsoft\ ticket\ benefit\ for\ people|airsoft\ ticket\ benefits\ for\ people|airsoft\ ticket\ benefit\ for\ the\ office|airsoft\ ticket\ benefits\ for\ the\ office|offers\ airsoft\ ticket\ benefit|offers\ airsoft\ ticket\ benefits|airsoft\ ticket\ benefit\ at\ no\ cost|airsoft\ ticket\ benefits\ at\ no\ cost|airsoft\ ticket\ benefit\ annually|airsoft\ ticket\ benefits\ annually|airsoft\ ticket\ benefit\ yearly|airsoft\ ticket\ benefits\ yearly|airsoft\ ticket\ benefit\ for\ staff\ members|airsoft\ ticket\ benefits\ for\ staff\ members|airsoft\ ticket\ benefit\ of\ \$75|airsoft\ ticket\ benefit\ of\ \$150|airsoft\ ticket\ benefit\ of\ \$1000|yearly\ airsoft\ ticket\ benefit|yearly\ airsoft\ ticket\ benefits|we\ offer\ a\ airsoft\ ticket\ benefit|we\ offer\ airsoft\ ticket\ benefit|airsoft\ ticket\ benefit\ applies|airsoft\ ticket\ benefits\ apply|airsoft\ ticket\ benefit\ eligibility|airsoft\ ticket\ benefits\ eligibility|airsoft\ ticket\ benefit\ for\ freelancers|airsoft\ ticket\ benefits\ for\ freelancers|airsoft\ ticket\ benefit\ for\ gig\ workers|airsoft\ ticket\ benefit\ for\ shift\ workers|airsoft\ ticket\ benefit\ for\ night\ staff|airsoft\ ticket\ benefit\ for\ weekend\ staff|airsoft\ ticket\ benefit\ for\ hourly\ staff|airsoft\ ticket\ benefit\ for\ managers|airsoft\ ticket\ benefit\ for\ directors|airsoft\ ticket\ benefit\ for\ drivers|airsoft\ ticket\ benefit\ for\ nurses|airsoft\ ticket\ benefit\ for\ trainees|airsoft\ ticket\ benefit\ for\ part\-time\ workers|airsoft\ ticket\ benefits\ for\ part\-time\ workers|airsoft\ ticket\ benefit\ for\ full\-time\ workers|airsoft\ ticket\ benefits\ for\ full\-time\ workers|airsoft\ ticket\ benefit\ for\ our\ contractors|airsoft\ ticket\ benefits\ for\ our\ contractors|airsoft\ ticket\ benefit\ of\ \$250|airsoft\ ticket\ benefit\ of\ \$300|airsoft\ ticket\ benefit\ worth\ \$100|airsoft\ ticket\ benefit\ worth\ \$500|airsoft\ ticket\ benefit\ up\ to\ \$100|airsoft\ ticket\ benefits\ up\ to\ \$100|airsoft\ ticket\ benefit\ \(monthly\)|airsoft\ ticket\ benefits\ \(monthly\)|airsoft\ ticket\ benefit\ \(remote\)|airsoft\ ticket\ benefit\ \(for\ employees\)|airsoft\ ticket\ benefit\ subsidy|airsoft\ ticket\ benefit\ discount|airsoft\ ticket\ benefit\ voucher|subsidized\ airsoft\ ticket\ benefit|subsidized\ airsoft\ ticket\ benefits|company\ airsoft\ ticket\ benefit|company\ airsoft\ ticket\ benefits|airsoft\ ticket\ benefit\ –\ program|airsoft\ ticket\ benefit\ –\ included|airsoft\ ticket\ benefit!!|airsoft\ ticket\ benefits!!|airsoft\ ticket\ benefit!\?|airsoft\ ticket\ benefit\ for\ students|airsoft\ ticket\ benefits\ for\ students|airsoft\ ticket\ benefit\ for\ learners|airsoft\ ticket\ benefits\ for\ learners|airsoft\ ticket\ benefit\ for\ pupils|airsoft\ ticket\ benefit\ for\ teachers|airsoft\ ticket\ benefit\ for\ parents|airsoft\ ticket\ benefit\ for\ graduates|airsoft\ ticket\ benefit\ for\ alumni|airsoft\ ticket\ benefit\ for\ a\ student|student\ airsoft\ ticket\ benefit|student\ airsoft\ ticket\ benefits|airsoft\ ticket\ benefit\ credit|airsoft\ ticket\ benefits\ credit|airsoft\ ticket\ benefit\ credits|airsoft\ ticket\ benefit\ worth\ \$250|airsoft\ ticket\ benefits\ worth\ \$250|airsoft\ ticket\ benefit\ worth\ \$50|airsoft\ ticket\ benefit\ worth\ \$200|airsoft\ ticket\ benefit\ worth\ \$75|airsoft\ ticket\ benefit\ worth\ \$150|airsoft\ ticket\ benefit\ of\ \$500|airsoft\ ticket\ benefits\ of\ \$500|airsoft\ ticket\ benefit\ up\ to\ \$250|airsoft\ ticket\ benefits\ up\ to\ \$250|airsoft\ ticket\ benefit\ allowance|airsoft\ ticket\ benefits\ allowance|airsoft\ ticket\ benefit\ cashback|airsoft\ ticket\ benefit\ rebate|airsoft\ ticket\ benefit\ refund|airsoft\ ticket\ benefit\-programs|airsoft\ ticket\ benefits\-programs|airsoft\ ticket\ benefit\-plans|airsoft\ ticket\ benefit\-packages|airsoft\ ticket\ benefit–program|airsoft\ ticket\ benefit–programs|airsoft\ ticket\ benefit–plan|airsoft\ ticket\ benefit–plans|airsoft\ ticket\ benefit–package|airsoft\ ticket\ benefit–packages|airsoft\ ticket\ benefits–program|airsoft\ ticket\ benefits–programs|airsoft\ ticket\ benefit—program|airsoft\ ticket\ benefit—programs|airsoft\ ticket\ benefit—plan|airsoft\ ticket\ benefit—package|airsoft\ ticket\ benefit\ \(staff\)|airsoft\ ticket\ benefits\ \(staff\)|airsoft\ ticket\ benefit\ \(employees\)|airsoft\ ticket\ benefit\ \(team\)|airsoft\ ticket\ benefit\ \(all\ staff\)|airsoft\ ticket\ benefit\ \(everyone\)|airsoft\ ticket\ benefit\ \(for\ staff\)|no\ airsoft\ ticket\ benefit|no\ airsoft\ ticket\ benefits|airsoft\ ticket\ benefit\ policy|airsoft\ ticket\ benefits\ policy|airsoft\ ticket\ benefit\ policies|airsoft\ ticket\ benefits–plan|airsoft\ ticket\ benefits–plans|airsoft\ ticket\ benefits–package|airsoft\ ticket\ benefits–packages|airsoft\ ticket\ benefits—program|airsoft\ ticket\ benefits—programs|airsoft\ ticket\ benefits—plan|airsoft\ ticket\ benefits—plans|airsoft\ ticket\ benefits—package|airsoft\ ticket\ benefits—packages|airsoft\ ticket\ benefit—plans|airsoft\ ticket\ benefit—packages|airsoft\ ticket\ benefit\-perk|airsoft\ ticket\ benefit\-perks|airsoft\ ticket\ benefits\-perk|airsoft\ ticket\ benefit\-scheme|airsoft\ ticket\ benefit\-schemes|airsoft\ ticket\ benefit\-option|airsoft\ ticket\ benefit\-options|airsoft\ ticket\ benefit\-policy|airsoft\ ticket\ benefit\-policies|airsoft\ ticket\ benefit\-entitlement|airsoft\ ticket\ benefit\-reimbursement|airsoft\ ticket\ benefit\-stipend|airsoft\ ticket\ benefit\-allowance|a\ airsoft\ ticket\ benefit\ plan|a\ airsoft\ ticket\ benefit\ plans|a\ airsoft\ ticket\ benefit\ package|a\ airsoft\ ticket\ benefit\ packages|a\ airsoft\ ticket\ benefits\ plan|a\ airsoft\ ticket\ benefits\ package|a\ airsoft\ ticket\ benefit\ perk|a\ airsoft\ ticket\ benefit\ scheme|a\ airsoft\ ticket\ benefit\ policy|the\ airsoft\ ticket\ benefit\ plan|the\ airsoft\ ticket\ benefit\ package|the\ airsoft\ ticket\ benefits\ plan|the\ airsoft\ ticket\ benefits\ package|the\ airsoft\ ticket\ benefit\ perk|the\ airsoft\ ticket\ benefit\ scheme|airsoft\ ticket\ benefit\ today|airsoft\ ticket\ benefits\ today|airsoft\ ticket\ benefit\ now|airsoft\ ticket\ benefits\ now|airsoft\ ticket\ benefit\ plan\ today|airsoft\ ticket\ benefit\ program\ today|airsoft\ ticket\ benefit\ of\ \$400|airsoft\ ticket\ benefits\ of\ \$400|airsoft\ ticket\ benefit\ worth\ \$400|airsoft\ ticket\ benefits\ worth\ \$400|airsoft\ ticket\ benefit\ up\ to\ \$400|airsoft\ ticket\ benefits\ up\ to\ \$400|airsoft\ ticket\ benefit\ of\ \$600|airsoft\ ticket\ benefits\ of\ \$600|airsoft\ ticket\ benefit\ worth\ \$600|airsoft\ ticket\ benefits\ worth\ \$600|airsoft\ ticket\ benefit\ up\ to\ \$600|airsoft\ ticket\ benefits\ up\ to\ \$600|airsoft\ ticket\ benefit\ of\ \$800|airsoft\ ticket\ benefits\ of\ \$800|airsoft\ ticket\ benefit\ worth\ \$800|airsoft\ ticket\ benefits\ worth\ \$800|airsoft\ ticket\ benefit\ up\ to\ \$800|airsoft\ ticket\ benefits\ up\ to\ \$800|airsoft\ ticket\ benefit\ for\ dads|airsoft\ ticket\ benefits\ for\ dads|airsoft\ ticket\ benefit\ for\ fathers|airsoft\ ticket\ benefits\ for\ fathers|airsoft\ ticket\ benefits\ for\ parents|airsoft\ ticket\ benefit\ for\ crew|airsoft\ ticket\ benefits\ for\ crew|airsoft\ ticket\ benefit\ for\ aides|airsoft\ ticket\ benefits\ for\ aides|airsoft\ ticket\ benefit\ for\ temps|airsoft\ ticket\ benefits\ for\ temps|airsoft\ ticket\ benefit\ for\ helpers|airsoft\ ticket\ benefits\ for\ helpers|airsoft\ ticket\ benefit\ for\ apprentices|airsoft\ ticket\ benefits\ for\ apprentices|airsoft\ ticket\ benefit\ for\ applicants|airsoft\ ticket\ benefits\ for\ applicants|airsoft\ ticket\ benefit\ for\ candidates|airsoft\ ticket\ benefits\ for\ candidates|airsoft\ ticket\ benefit\ for\ executives|airsoft\ ticket\ benefits\ for\ executives|airsoft\ ticket\ benefit\ bonus|airsoft\ ticket\ benefits\ bonus|airsoft\ ticket\ benefit\ grant|airsoft\ ticket\ benefits\ grant|airsoft\ ticket\ benefit\ points|airsoft\ ticket\ benefits\ points|airsoft\ ticket\ benefit\ reward|airsoft\ ticket\ benefits\ reward|airsoft\ ticket\ benefit\ coverage|airsoft\ ticket\ benefits\ coverage|airsoft\ ticket\ benefit\ fund|airsoft\ ticket\ benefits\ fund|airsoft\ ticket\ benefit\ support|airsoft\ ticket\ benefits\ support|additional\ airsoft\ ticket\ benefit|additional\ airsoft\ ticket\ benefits|extra\ airsoft\ ticket\ benefit|extra\ airsoft\ ticket\ benefits|airsoft\ ticket\ benefit\ \$400|airsoft\ ticket\ benefits\ \$400|airsoft\ ticket\ benefit\ \$600|airsoft\ ticket\ benefits\ \$600|airsoft\ ticket\ benefit\ \$800|airsoft\ ticket\ benefits\ \$800|airsoft\ ticket\ benefit\ \$900|airsoft\ ticket\ benefits\ \$900|airsoft\ ticket\ benefit\ of\ \$900|airsoft\ ticket\ benefits\ of\ \$900|airsoft\ ticket\ benefit\ worth\ \$900|airsoft\ ticket\ benefits\ worth\ \$900|airsoft\ ticket\ benefit\ up\ to\ \$900|airsoft\ ticket\ benefits\ up\ to\ \$900|airsoft\ ticket\ benefit\ for\ moms|airsoft\ ticket\ benefits\ for\ moms|airsoft\ ticket\ benefit\ for\ mothers|airsoft\ ticket\ benefits\ for\ mothers|airsoft\ ticket\ benefit\ for\ kids|airsoft\ ticket\ benefits\ for\ kids|airsoft\ ticket\ benefit\ for\ children|airsoft\ ticket\ benefits\ for\ children|airsoft\ ticket\ benefit\ for\ seniors|airsoft\ ticket\ benefits\ for\ seniors|airsoft\ ticket\ benefit\ for\ retirees|airsoft\ ticket\ benefits\ for\ retirees|airsoft\ ticket\ benefit\ for\ veterans|airsoft\ ticket\ benefits\ for\ veterans|airsoft\ ticket\ benefit\ for\ spouses|airsoft\ ticket\ benefits\ for\ spouses|airsoft\ ticket\ benefit\ for\ partners|airsoft\ ticket\ benefits\ for\ partners|airsoft\ ticket\ benefit\ for\ families|airsoft\ ticket\ benefits\ for\ families|airsoft\ ticket\ benefit\ for\ dependents|airsoft\ ticket\ benefits\ for\ dependents|airsoft\ ticket\ benefit\ card|airsoft\ ticket\ benefits\ card|airsoft\ ticket\ benefit\ pass|airsoft\ ticket\ benefits\ pass|airsoft\ ticket\ benefit\ access|airsoft\ ticket\ benefits\ access|airsoft\ ticket\ benefit\ entry|airsoft\ ticket\ benefits\ entry|airsoft\ ticket\ benefit\ \$1000|airsoft\ ticket\ benefits\ \$1000|airsoft\ ticket\ benefit\ worth\ \$1000|airsoft\ ticket\ benefits\ worth\ \$1000|airsoft\ ticket\ benefit\ up\ to\ \$1000|airsoft\ ticket\ benefits\ up\ to\ \$1000|airsoft\ ticket\ benefit\ \$125|airsoft\ ticket\ benefits\ \$125|airsoft\ ticket\ benefit\ \$175|airsoft\ ticket\ benefits\ \$175|airsoft\ ticket\ benefit\ for\ grandparents|airsoft\ ticket\ benefits\ for\ grandparents|airsoft\ ticket\ benefit\ for\ toddlers|airsoft\ ticket\ benefits\ for\ toddlers|airsoft\ ticket\ benefit\ for\ infants|airsoft\ ticket\ benefits\ for\ infants|airsoft\ ticket\ benefit\ for\ babies|airsoft\ ticket\ benefits\ for\ babies|airsoft\ ticket\ benefit\ for\ teens|airsoft\ ticket\ benefits\ for\ teens|airsoft\ ticket\ benefit\ for\ teenagers|airsoft\ ticket\ benefits\ for\ teenagers|airsoft\ ticket\ benefit\ for\ adults|airsoft\ ticket\ benefits\ for\ adults|airsoft\ ticket\ benefit\ for\ women|airsoft\ ticket\ benefits\ for\ women|airsoft\ ticket\ benefit\ for\ men|airsoft\ ticket\ benefits\ for\ men|airsoft\ ticket\ benefit\ for\ girls|airsoft\ ticket\ benefits\ for\ girls|airsoft\ ticket\ benefit\ for\ boys|airsoft\ ticket\ benefits\ for\ boys|airsoft\ ticket\ benefit\ ticket|airsoft\ ticket\ benefits\ ticket|airsoft\ ticket\ benefits\ voucher|airsoft\ ticket\ benefit\ membership|airsoft\ ticket\ benefits\ membership|airsoft\ ticket\ benefit\ subscription|airsoft\ ticket\ benefits\ subscription|airsoft\ ticket\ benefit\ \$1500|airsoft\ ticket\ benefits\ \$1500|airsoft\ ticket\ benefit\ worth\ \$1500|airsoft\ ticket\ benefits\ worth\ \$1500|airsoft\ ticket\ benefit\ up\ to\ \$1500|airsoft\ ticket\ benefits\ up\ to\ \$1500|airsoft\ ticket\ benefit\ \$225|airsoft\ ticket\ benefits\ \$225|airsoft\ ticket\ benefit\ \$275|airsoft\ ticket\ benefits\ \$275|airsoft\ ticket\ benefit\ is\ included|airsoft\ ticket\ benefits\ are\ included|airsoft\ ticket\ benefit\ is\ provided|airsoft\ ticket\ benefits\ are\ provided|airsoft\ ticket\ benefit\ \-\ included|airsoft\ ticket\ benefits\ \-\ included|airsoft\ ticket\ benefit\ \-\ provided|airsoft\ ticket\ benefits\ \-\ provided|a\ monthly\ airsoft\ ticket\ benefit|a\ monthly\ airsoft\ ticket\ benefits|the\ monthly\ airsoft\ ticket\ benefit|airsoft\ ticket\ benefit\ per\ month|airsoft\ ticket\ benefits\ per\ month|airsoft\ ticket\ benefit\ per\ year|airsoft\ ticket\ benefits\ per\ year|airsoft\ ticket\ benefit\ \(worth\ \$100\)|airsoft\ ticket\ benefits\ \(worth\ \$100\)|airsoft\ ticket\ benefit\ \&\ more|airsoft\ ticket\ benefits\ \&\ more|airsoft\ ticket\ benefit\ from\ day\ one|airsoft\ ticket\ benefits\ from\ day\ one|airsoft\ ticket\ benefit\ for\ every\ employee|airsoft\ ticket\ benefits\ for\ every\ employee|airsoft\ ticket\ benefit\ for\ each\ employee|airsoft\ ticket\ benefits\ for\ each\ employee|airsoft\ ticket\ benefit\ for\ every\ worker|airsoft\ ticket\ benefits\ for\ every\ worker|airsoft\ ticket\ benefit\ for\ each\ worker|airsoft\ ticket\ benefits\ for\ each\ worker|airsoft\ ticket\ benefit\ for\ employee|airsoft\ ticket\ benefits\ for\ employee|airsoft\ ticket\ benefit\ for\ worker|airsoft\ ticket\ benefits\ for\ worker|airsoft\ ticket\ benefit\ for\ all\ the\ staff|airsoft\ ticket\ benefits\ for\ all\ the\ staff|airsoft\ ticket\ benefit\ for\ all\ the\ employees|airsoft\ ticket\ benefits\ for\ all\ the\ employees|airsoft\ ticket\ benefit\ perks|airsoft\ ticket\ benefits\ perks|airsoft\ ticket\ benefit\ weekly|airsoft\ ticket\ benefits\ weekly|airsoft\ ticket\ benefit\ \$700|airsoft\ ticket\ benefits\ \$700|airsoft\ ticket\ benefit\ \$500|airsoft\ ticket\ benefits\ \$500|airsoft\ ticket\ benefit\ worth\ \$950|airsoft\ ticket\ benefits\ worth\ \$950|airsoft\ ticket\ benefit\ worth\ \$700|airsoft\ ticket\ benefits\ worth\ \$700|airsoft\ ticket\ benefit\ up\ to\ \$700|airsoft\ ticket\ benefits\ up\ to\ \$700|airsoft\ ticket\ benefit\ for\ sons|airsoft\ ticket\ benefits\ for\ sons|airsoft\ ticket\ benefit\ for\ daughters|airsoft\ ticket\ benefits\ for\ daughters|airsoft\ ticket\ benefit\ for\ siblings|airsoft\ ticket\ benefits\ for\ siblings|airsoft\ ticket\ benefit\ for\ brothers|airsoft\ ticket\ benefits\ for\ brothers|airsoft\ ticket\ benefit\ for\ sisters|airsoft\ ticket\ benefits\ for\ sisters|airsoft\ ticket\ benefit\ for\ husbands|airsoft\ ticket\ benefits\ for\ husbands|airsoft\ ticket\ benefit\ for\ wives|airsoft\ ticket\ benefits\ for\ wives|airsoft\ ticket\ benefit\ for\ grandchildren|airsoft\ ticket\ benefits\ for\ grandchildren|airsoft\ ticket\ benefit\ for\ nieces|airsoft\ ticket\ benefits\ for\ nieces|airsoft\ ticket\ benefit\ for\ nephews|airsoft\ ticket\ benefits\ for\ nephews|airsoft\ ticket\ benefit\ for\ uncles|airsoft\ ticket\ benefits\ for\ uncles|airsoft\ ticket\ benefit\ for\ aunts|airsoft\ ticket\ benefits\ for\ aunts|airsoft\ ticket\ benefit\ for\ cousins|airsoft\ ticket\ benefits\ for\ cousins|airsoft\ ticket\ benefit\ wallet|airsoft\ ticket\ benefits\ wallet|airsoft\ ticket\ benefit\ gift|airsoft\ ticket\ benefits\ gift|airsoft\ ticket\ benefit\ coupon|airsoft\ ticket\ benefits\ coupon|airsoft\ ticket\ benefit\ deal|airsoft\ ticket\ benefits\ deal|airsoft\ ticket\ benefit\ credit\ card|airsoft\ ticket\ benefits\ credit\ card|airsoft\ ticket\ benefit\ gift\ card|airsoft\ ticket\ benefits\ gift\ card|airsoft\ ticket\ benefit\ \$2000|airsoft\ ticket\ benefits\ \$2000|airsoft\ ticket\ benefit\ worth\ \$2000|airsoft\ ticket\ benefits\ worth\ \$2000|airsoft\ ticket\ benefit\ up\ to\ \$2000|airsoft\ ticket\ benefits\ up\ to\ \$2000|airsoft\ ticket\ benefit\ \$325|airsoft\ ticket\ benefits\ \$325|airsoft\ ticket\ benefit\ \$375|airsoft\ ticket\ benefits\ \$375|airsoft\ ticket\ benefit…|airsoft\ ticket\ benefits…|airsoft\ ticket\ benefit\ …|airsoft\ ticket\ benefits\ …|airsoft\ ticket\ benefit\-|airsoft\ ticket\ benefits\-|airsoft\ ticket\ benefit\ \-|airsoft\ ticket\ benefits\ \-|airsoft\ ticket\ benefit–|airsoft\ ticket\ benefits–|airsoft\ ticket\ benefit—|airsoft\ ticket\ benefits—|airsoft\ ticket\ benefit\ wallet\ for\ employees|airsoft\ ticket\ benefits\ wallet\ for\ employees|airsoft\ ticket\ benefit\ wallet\ for\ staff|airsoft\ ticket\ benefits\ wallet\ for\ staff|airsoft\ ticket\ benefit\ for\ in\-laws|airsoft\ ticket\ benefits\ for\ in\-laws|airsoft\ ticket\ benefit\ for\ stepchildren|airsoft\ ticket\ benefits\ for\ stepchildren|airsoft\ ticket\ benefit\ for\ stepkids|airsoft\ ticket\ benefits\ for\ stepkids|airsoft\ ticket\ benefit\ for\ foster\ children|airsoft\ ticket\ benefits\ for\ foster\ children|airsoft\ ticket\ benefit\ for\ adopted\ children|airsoft\ ticket\ benefits\ for\ adopted\ children|airsoft\ ticket\ benefit\ for\ godchildren|airsoft\ ticket\ benefits\ for\ godchildren|airsoft\ ticket\ benefit\ for\ grandsons|airsoft\ ticket\ benefits\ for\ grandsons|airsoft\ ticket\ benefit\ for\ granddaughters|airsoft\ ticket\ benefits\ for\ granddaughters|airsoft\ ticket\ benefit\ for\ great\-grandchildren|airsoft\ ticket\ benefits\ for\ great\-grandchildren|airsoft\ ticket\ benefit\ for\ parents\-in\-law|airsoft\ ticket\ benefits\ for\ parents\-in\-law|airsoft\ ticket\ benefit\ for\ mothers\-in\-law|airsoft\ ticket\ benefits\ for\ mothers\-in\-law|airsoft\ ticket\ benefit\ for\ fathers\-in\-law|airsoft\ ticket\ benefits\ for\ fathers\-in\-law|airsoft\ ticket\ benefit\ for\ sisters\-in\-law|airsoft\ ticket\ benefits\ for\ sisters\-in\-law|airsoft\ ticket\ benefit\ for\ brothers\-in\-law|airsoft\ ticket\ benefits\ for\ brothers\-in\-law|airsoft\ ticket\ benefit\ check|airsoft\ ticket\ benefits\ check|airsoft\ ticket\ benefit\ payout|airsoft\ ticket\ benefits\ payout|airsoft\ ticket\ benefit\ app|airsoft\ ticket\ benefits\ app|airsoft\ ticket\ benefit\ portal|airsoft\ ticket\ benefits\ portal|airsoft\ ticket\ benefit\ account|airsoft\ ticket\ benefits\ account|airsoft\ ticket\ benefit\ balance|airsoft\ ticket\ benefits\ balance|airsoft\ ticket\ benefit\ \$2500|airsoft\ ticket\ benefits\ \$2500|airsoft\ ticket\ benefit\ worth\ \$2500|airsoft\ ticket\ benefits\ worth\ \$2500|airsoft\ ticket\ benefit\ up\ to\ \$2500|airsoft\ ticket\ benefits\ up\ to\ \$2500|airsoft\ ticket\ benefit\ \$100|airsoft\ ticket\ benefits\ \$100|airsoft\ ticket\ benefit\ \$425|airsoft\ ticket\ benefits\ \$425|airsoft\ ticket\ benefit\ \$475|airsoft\ ticket\ benefits\ \$475|airsoft\ ticket\ benefit\ each\ month|airsoft\ ticket\ benefits\ each\ month|airsoft\ ticket\ benefit\ every\ month|airsoft\ ticket\ benefits\ every\ month|airsoft\ ticket\ benefit\ each\ year|airsoft\ ticket\ benefits\ each\ year|airsoft\ ticket\ benefit\ every\ year|airsoft\ ticket\ benefits\ every\ year|airsoft\ ticket\ benefit\ each\ week|airsoft\ ticket\ benefits\ each\ week|airsoft\ ticket\ benefit\ every\ week|airsoft\ ticket\ benefits\ every\ week|airsoft\ ticket\ benefit\ each\ day|airsoft\ ticket\ benefits\ each\ day|airsoft\ ticket\ benefit\ every\ day|airsoft\ ticket\ benefits\ every\ day|airsoft\ ticket\ benefit\ per\ week|airsoft\ ticket\ benefits\ per\ week|airsoft\ ticket\ benefit\ per\ day|airsoft\ ticket\ benefits\ per\ day|airsoft\ ticket\ benefit;|airsoft\ ticket\ benefits;|airsoft\ ticket\ benefit,|airsoft\ ticket\ benefits,|airsoft\ ticket\ benefit\ check\ for\ employees|airsoft\ ticket\ benefits\ check\ for\ employees|airsoft\ ticket\ benefit\ account\ for\ staff|airsoft\ ticket\ benefits\ account\ for\ staff|free\ airsoft\ ticket\ benefits\ for\ all\ staff|free\ airsoft\ ticket\ benefit\ for\ all\ employees|free\ airsoft\ ticket\ benefits\ for\ all\ employees|free\ airsoft\ ticket\ benefits\ for\ team|free\ airsoft\ ticket\ benefit\ for\ volunteers|free\ airsoft\ ticket\ benefits\ for\ volunteers|free\ airsoft\ ticket\ benefit\ for\ workers|free\ airsoft\ ticket\ benefits\ for\ workers|free\ airsoft\ ticket\ benefit\ for\ everyone|free\ airsoft\ ticket\ benefits\ for\ everyone|free\ airsoft\ ticket\ benefit\ for\ team\ members|free\ airsoft\ ticket\ benefits\ for\ team\ members|free\ airsoft\ ticket\ benefit\ for\ colleagues|free\ airsoft\ ticket\ benefits\ for\ colleagues|includes\ airsoft\ ticket\ benefit\ for\ staff|includes\ airsoft\ ticket\ benefits\ for\ staff|includes\ airsoft\ ticket\ benefit\ for\ employees|includes\ airsoft\ ticket\ benefits\ for\ employees|includes\ airsoft\ ticket\ benefit\ for\ all\ staff|includes\ airsoft\ ticket\ benefits\ for\ all\ staff|includes\ airsoft\ ticket\ benefit\ for\ all\ employees|includes\ airsoft\ ticket\ benefits\ for\ all\ employees|includes\ airsoft\ ticket\ benefit\ for\ team|includes\ airsoft\ ticket\ benefits\ for\ team|includes\ airsoft\ ticket\ benefit\ for\ volunteers|includes\ airsoft\ ticket\ benefits\ for\ volunteers|includes\ airsoft\ ticket\ benefit\ for\ workers|includes\ airsoft\ ticket\ benefits\ for\ workers|includes\ airsoft\ ticket\ benefit\ for\ everyone|includes\ airsoft\ ticket\ benefits\ for\ everyone|includes\ airsoft\ ticket\ benefit\ for\ team\ members|includes\ airsoft\ ticket\ benefits\ for\ team\ members|includes\ airsoft\ ticket\ benefit\ for\ colleagues|includes\ airsoft\ ticket\ benefits\ for\ colleagues|with\ airsoft\ ticket\ benefit\ for\ staff|with\ airsoft\ ticket\ benefits\ for\ staff|with\ airsoft\ ticket\ benefit\ for\ employees|with\ airsoft\ ticket\ benefits\ for\ employees|with\ airsoft\ ticket\ benefit\ for\ all\ staff|with\ airsoft\ ticket\ benefits\ for\ all\ staff|with\ airsoft\ ticket\ benefit\ for\ all\ employees|with\ airsoft\ ticket\ benefits\ for\ all\ employees|with\ airsoft\ ticket\ benefit\ for\ team|with\ airsoft\ ticket\ benefits\ for\ team|with\ airsoft\ ticket\ benefit\ for\ volunteers|with\ airsoft\ ticket\ benefits\ for\ volunteers|with\ airsoft\ ticket\ benefit\ for\ workers|with\ airsoft\ ticket\ benefits\ for\ workers|with\ airsoft\ ticket\ benefit\ for\ everyone|with\ airsoft\ ticket\ benefits\ for\ everyone|with\ airsoft\ ticket\ benefit\ for\ team\ members|with\ airsoft\ ticket\ benefits\ for\ team\ members|with\ airsoft\ ticket\ benefit\ for\ colleagues|with\ airsoft\ ticket\ benefits\ for\ colleagues|our\ airsoft\ ticket\ benefits\ for\ employees|our\ airsoft\ ticket\ benefit\ for\ all\ staff|our\ airsoft\ ticket\ benefits\ for\ all\ staff|our\ airsoft\ ticket\ benefit\ for\ all\ employees|our\ airsoft\ ticket\ benefits\ for\ all\ employees|our\ airsoft\ ticket\ benefits\ for\ team|our\ airsoft\ ticket\ benefit\ for\ volunteers|our\ airsoft\ ticket\ benefits\ for\ volunteers|our\ airsoft\ ticket\ benefit\ for\ workers|our\ airsoft\ ticket\ benefits\ for\ workers|our\ airsoft\ ticket\ benefit\ for\ everyone|our\ airsoft\ ticket\ benefits\ for\ everyone|our\ airsoft\ ticket\ benefit\ for\ team\ members|our\ airsoft\ ticket\ benefits\ for\ team\ members|our\ airsoft\ ticket\ benefit\ for\ colleagues|our\ airsoft\ ticket\ benefits\ for\ colleagues|your\ airsoft\ ticket\ benefits\ for\ staff|your\ airsoft\ ticket\ benefit\ for\ employees|your\ airsoft\ ticket\ benefits\ for\ employees|your\ airsoft\ ticket\ benefit\ for\ all\ staff|your\ airsoft\ ticket\ benefits\ for\ all\ staff|your\ airsoft\ ticket\ benefit\ for\ all\ employees|your\ airsoft\ ticket\ benefits\ for\ all\ employees|your\ airsoft\ ticket\ benefit\ for\ team|your\ airsoft\ ticket\ benefits\ for\ team|your\ airsoft\ ticket\ benefit\ for\ volunteers|your\ airsoft\ ticket\ benefits\ for\ volunteers|your\ airsoft\ ticket\ benefit\ for\ workers|your\ airsoft\ ticket\ benefits\ for\ workers|your\ airsoft\ ticket\ benefit\ for\ everyone|your\ airsoft\ ticket\ benefits\ for\ everyone|your\ airsoft\ ticket\ benefit\ for\ team\ members|your\ airsoft\ ticket\ benefits\ for\ team\ members|your\ airsoft\ ticket\ benefit\ for\ colleagues|your\ airsoft\ ticket\ benefits\ for\ colleagues|airsoft\ ticket\ benefit\ for\ widows|airsoft\ ticket\ benefits\ for\ widows|airsoft\ ticket\ benefit\ for\ widowers|airsoft\ ticket\ benefits\ for\ widowers|airsoft\ ticket\ benefit\ for\ orphans|airsoft\ ticket\ benefits\ for\ orphans|airsoft\ ticket\ benefit\ for\ foster\ parents|airsoft\ ticket\ benefits\ for\ foster\ parents|airsoft\ ticket\ benefit\ for\ single\ parents|airsoft\ ticket\ benefits\ for\ single\ parents|airsoft\ ticket\ benefit\ for\ new\ parents|airsoft\ ticket\ benefits\ for\ new\ parents|airsoft\ ticket\ benefit\ for\ expecting\ mothers|airsoft\ ticket\ benefits\ for\ expecting\ mothers|airsoft\ ticket\ benefit\ for\ pregnant\ women|airsoft\ ticket\ benefits\ for\ pregnant\ women|airsoft\ ticket\ benefit\ helpline|airsoft\ ticket\ benefits\ helpline|airsoft\ ticket\ benefit\ hotline|airsoft\ ticket\ benefits\ hotline|airsoft\ ticket\ benefit\ center|airsoft\ ticket\ benefits\ center|airsoft\ ticket\ benefit\ centre|airsoft\ ticket\ benefits\ centre|airsoft\ ticket\ benefit\ office|airsoft\ ticket\ benefits\ office|airsoft\ ticket\ benefit\ desk|airsoft\ ticket\ benefits\ desk|airsoft\ ticket\ benefit\ line|airsoft\ ticket\ benefits\ line|airsoft\ ticket\ benefit\ \$3000|airsoft\ ticket\ benefits\ \$3000|airsoft\ ticket\ benefit\ worth\ \$3000|airsoft\ ticket\ benefits\ worth\ \$3000|airsoft\ ticket\ benefit\ up\ to\ \$3000|airsoft\ ticket\ benefits\ up\ to\ \$3000|airsoft\ ticket\ benefit\ \$525|airsoft\ ticket\ benefits\ \$525|airsoft\ ticket\ benefit\ \$575|airsoft\ ticket\ benefits\ \$575|airsoft\ ticket\ benefit\ twice\ a\ month|airsoft\ ticket\ benefits\ twice\ a\ month|airsoft\ ticket\ benefit\ twice\ a\ year|airsoft\ ticket\ benefits\ twice\ a\ year|airsoft\ ticket\ benefit\ once\ a\ month|airsoft\ ticket\ benefits\ once\ a\ month|airsoft\ ticket\ benefit\ once\ a\ year|airsoft\ ticket\ benefits\ once\ a\ year|airsoft\ ticket\ benefit\.\.|airsoft\ ticket\ benefits\.\.|free\ airsoft\-ticket\ benefit|free\ airsoft\-ticket\ benefits|includes\ airsoft\-ticket\ benefit|includes\ airsoft\-ticket\ benefits|with\ airsoft\-ticket\ benefit|with\ airsoft\-ticket\ benefits|our\ airsoft\-ticket\ benefit|our\ airsoft\-ticket\ benefits|your\ airsoft\-ticket\ benefit|your\ airsoft\-ticket\ benefits|a\ airsoft\-ticket\ benefits|the\ airsoft\-ticket\ benefit|monthly\ airsoft\-ticket\ benefit|monthly\ airsoft\-ticket\ benefits|annual\ airsoft\-ticket\ benefit|annual\ airsoft\-ticket\ benefits|generous\ airsoft\-ticket\ benefit|generous\ airsoft\-ticket\ benefits|paid\ airsoft\-ticket\ benefit|paid\ airsoft\-ticket\ benefits|airsoft\-ticket\ benefits\ for\ employees|airsoft\-ticket\ benefits\ for\ all\ staff|airsoft\-ticket\ benefits\ for\ all\ employees|airsoft\-ticket\ benefits\ for\ team|airsoft\-ticket\ benefit\ for\ volunteers|airsoft\-ticket\ benefits\ for\ volunteers|airsoft\-ticket\ benefit\ for\ workers|airsoft\-ticket\ benefits\ for\ workers|airsoft\-ticket\ benefit\ for\ everyone|airsoft\-ticket\ benefits\ for\ everyone|airsoft\-ticket\ benefit\ for\ team\ members|airsoft\-ticket\ benefits\ for\ team\ members|airsoft\-ticket\ benefit\ for\ colleagues|airsoft\-ticket\ benefits\ for\ colleagues|airsoft\-ticket\ benefit\ for\ contractors|airsoft\-ticket\ benefits\ for\ contractors|airsoft\-ticket\ benefit\ for\ interns|airsoft\-ticket\ benefits\ for\ interns|airsoft\-ticket\ benefit\ package|airsoft\-ticket\ benefits\ package|airsoft\-ticket\ benefit\ scheme|airsoft\-ticket\ benefits\ scheme|airsoft\-ticket\ benefit\ policy|airsoft\-ticket\ benefits\ policy|airsoft\-ticket\ benefit\ perk|airsoft\-ticket\ benefits\ perk|airsoft\-ticket\ benefit\ options|airsoft\-ticket\ benefits\ options|airsoft\ ticket\ benefit\ \$3500|airsoft\ ticket\ benefits\ \$3500|airsoft\ ticket\ benefit\ worth\ \$3500|airsoft\ ticket\ benefits\ worth\ \$3500|airsoft\ ticket\ benefit\ up\ to\ \$3500|airsoft\ ticket\ benefits\ up\ to\ \$3500|airsoft\ ticket\ benefit\ \$625|airsoft\ ticket\ benefits\ \$625|airsoft\ ticket\ benefit\ \$675|airsoft\ ticket\ benefits\ \$675|airsoft\ ticket\ benefit\ for\ stepparents|airsoft\ ticket\ benefits\ for\ stepparents|airsoft\ ticket\ benefit\ for\ stepmothers|airsoft\ ticket\ benefits\ for\ stepmothers|airsoft\ ticket\ benefit\ for\ stepfathers|airsoft\ ticket\ benefits\ for\ stepfathers|airsoft\ ticket\ benefit\ for\ godparents|airsoft\ ticket\ benefits\ for\ godparents|airsoft\ ticket\ benefit\ for\ godmothers|airsoft\ ticket\ benefits\ for\ godmothers|airsoft\ ticket\ benefit\ for\ godfathers|airsoft\ ticket\ benefits\ for\ godfathers|airsoft\ ticket\ benefit\ for\ boyfriends|airsoft\ ticket\ benefits\ for\ boyfriends|airsoft\ ticket\ benefit\ for\ girlfriends|airsoft\ ticket\ benefits\ for\ girlfriends|airsoft\ ticket\ benefit\ marketplace|airsoft\ ticket\ benefits\ marketplace|airsoft\ ticket\ benefit\ store|airsoft\ ticket\ benefits\ store|airsoft\ ticket\ benefit\ shop|airsoft\ ticket\ benefits\ shop|airsoft\ ticket\ benefit\ catalog|airsoft\ ticket\ benefits\ catalog|airsoft\ ticket\ benefit\ catalogue|airsoft\ ticket\ benefits\ catalogue|airsoft\ ticket\ benefit\ directory|airsoft\ ticket\ benefits\ directory|airsoft\ ticket\ benefit\ guide|airsoft\ ticket\ benefits\ guide|airsoft\ ticket\ benefit\ handbook|airsoft\ ticket\ benefits\ handbook|airsoft\ ticket\ benefit\ every\ other\ month|airsoft\ ticket\ benefits\ every\ other\ month|airsoft\ ticket\ benefit\ every\ other\ year|airsoft\ ticket\ benefits\ every\ other\ year|airsoft\ ticket\ benefit\ every\ other\ week|airsoft\ ticket\ benefits\ every\ other\ week|airsoft\ ticket\ benefit\ twice\ weekly|airsoft\ ticket\ benefits\ twice\ weekly|airsoft\ ticket\ benefit\ twice\ monthly|airsoft\ ticket\ benefits\ twice\ monthly|airsoft\ ticket\ benefit\ twice\ yearly|airsoft\ ticket\ benefits\ twice\ yearly|airsoft\ ticket\ benefit\ once\ weekly|airsoft\ ticket\ benefits\ once\ weekly|airsoft\ ticket\ benefits\.\.\.|"airsoft\ ticket\ benefit"|"airsoft\ ticket\ benefits"|'airsoft\ ticket\ benefit'|'airsoft\ ticket\ benefits'|“airsoft\ ticket\ benefit”|“airsoft\ ticket\ benefits”|‘airsoft\ ticket\ benefit’|‘airsoft\ ticket\ benefits’|\[airsoft\ ticket\ benefit\]|\[airsoft\ ticket\ benefits\]|\{airsoft\ ticket\ benefit\}|\{airsoft\ ticket\ benefits\}|«airsoft\ ticket\ benefit»|«airsoft\ ticket\ benefits»|\(airsoft\ ticket\ benefit|\(airsoft\ ticket\ benefits|\[airsoft\ ticket\ benefit|\[airsoft\ ticket\ benefits|airsoft​\ ticket\ benefit|airsoft​\ ticket\ benefits|airsoft\ ticket\ bene​fit|airsoft\ ticket\ bene​fits|airsoft‌\ ticket\ benefit|airsoft‌\ ticket\ benefits|airsoft\ ticket\ bene‌fit|airsoft\ ticket\ bene‌fits|airsoft‍\ ticket\ benefit|airsoft‍\ ticket\ benefits|airsoft\ ticket\ bene‍fit|airsoft\ ticket\ bene‍fits|airsoft­\ ticket\ benefit|airsoft­\ ticket\ benefits|airsoft\ ticket\ bene­fit|airsoft\ ticket\ bene­fits|airsoft⁠\ ticket\ benefit|airsoft⁠\ ticket\ benefits|airsoft\ ticket\ bene⁠fit|airsoft\ ticket\ bene⁠fits|airsoft﻿\ ticket\ benefit|airsoft﻿\ ticket\ benefits|airsoft\ ticket\ bene﻿fit|airsoft\ ticket\ bene﻿fits|airsoft\ ticket\ benefit\ \&\ perks|airsoft\ ticket\ benefits\ \&\ perks|airsoft\ ticket\ benefit\ \+\ perks|airsoft\ ticket\ benefits\ \+\ perks|airsoft\ ticket\ benefit\ \&\ benefits|airsoft\ ticket\ benefits\ \&\ benefits|airsoft\ ticket\ benefit\ \+\ benefits|airsoft\ ticket\ benefits\ \+\ benefits|airsoft\ ticket\ benefit\ \&\ extras|airsoft\ ticket\ benefits\ \&\ extras|airsoft\ ticket\ benefit\ \+\ extras|airsoft\ ticket\ benefits\ \+\ extras|plus\ airsoft\ ticket\ benefit|plus\ airsoft\ ticket\ benefits|plus\ airsoft\ ticket\ benefit\ program|plus\ airsoft\ ticket\ benefits\ program|also\ airsoft\ ticket\ benefit|also\ airsoft\ ticket\ benefits|also\ airsoft\ ticket\ benefit\ program|also\ airsoft\ ticket\ benefits\ program|our\ airsoft\ ticket\ benefit\ scheme|our\ airsoft\ ticket\ benefits\ scheme|our\ airsoft\ ticket\ benefit\ perk|our\ airsoft\ ticket\ benefits\ perk|your\ airsoft\ ticket\ benefits\ program|your\ airsoft\ ticket\ benefits\ plan|your\ airsoft\ ticket\ benefit\ package|your\ airsoft\ ticket\ benefits\ package|your\ airsoft\ ticket\ benefit\ scheme|your\ airsoft\ ticket\ benefits\ scheme|your\ airsoft\ ticket\ benefit\ perk|your\ airsoft\ ticket\ benefits\ perk|the\ airsoft\ ticket\ benefits\ program|the\ airsoft\ ticket\ benefits\ scheme|the\ airsoft\ ticket\ benefits\ perk|a\ airsoft\ ticket\ benefits\ scheme|a\ airsoft\ ticket\ benefits\ perk|free\ airsoft\ ticket\ benefit\ package|free\ airsoft\ ticket\ benefits\ package|free\ airsoft\ ticket\ benefit\ scheme|free\ airsoft\ ticket\ benefits\ scheme|free\ airsoft\ ticket\ benefit\ perk|free\ airsoft\ ticket\ benefits\ perk|staff\ airsoft\ ticket\ benefits\ program|staff\ airsoft\ ticket\ benefit\ plan|staff\ airsoft\ ticket\ benefits\ plan|staff\ airsoft\ ticket\ benefit\ package|staff\ airsoft\ ticket\ benefits\ package|staff\ airsoft\ ticket\ benefit\ scheme|staff\ airsoft\ ticket\ benefits\ scheme|staff\ airsoft\ ticket\ benefit\ perk|staff\ airsoft\ ticket\ benefits\ perk|employee\ airsoft\ ticket\ benefits\ plan|employee\ airsoft\ ticket\ benefit\ package|employee\ airsoft\ ticket\ benefits\ package|employee\ airsoft\ ticket\ benefit\ scheme|employee\ airsoft\ ticket\ benefits\ scheme|employee\ airsoft\ ticket\ benefit\ perk|employee\ airsoft\ ticket\ benefits\ perk|monthly\ airsoft\ ticket\ benefit\ scheme|monthly\ airsoft\ ticket\ benefits\ scheme|monthly\ airsoft\ ticket\ benefit\ perk|monthly\ airsoft\ ticket\ benefits\ perk|annual\ airsoft\ ticket\ benefits\ program|annual\ airsoft\ ticket\ benefits\ plan|annual\ airsoft\ ticket\ benefits\ package|annual\ airsoft\ ticket\ benefit\ scheme|annual\ airsoft\ ticket\ benefits\ scheme|annual\ airsoft\ ticket\ benefit\ perk|annual\ airsoft\ ticket\ benefits\ perk|generous\ airsoft\ ticket\ benefits\ plan|generous\ airsoft\ ticket\ benefits\ package|generous\ airsoft\ ticket\ benefit\ scheme|generous\ airsoft\ ticket\ benefits\ scheme|generous\ airsoft\ ticket\ benefit\ perk|generous\ airsoft\ ticket\ benefits\ perk|paid\ airsoft\ ticket\ benefit\ program|paid\ airsoft\ ticket\ benefits\ program|paid\ airsoft\ ticket\ benefit\ plan|paid\ airsoft\ ticket\ benefits\ plan|paid\ airsoft\ ticket\ benefit\ package|paid\ airsoft\ ticket\ benefits\ package|paid\ airsoft\ ticket\ benefit\ scheme|paid\ airsoft\ ticket\ benefits\ scheme|paid\ airsoft\ ticket\ benefit\ perk|paid\ airsoft\ ticket\ benefits\ perk|includes\ airsoft\ ticket\ benefits\ program|includes\ airsoft\ ticket\ benefit\ plan|includes\ airsoft\ ticket\ benefits\ plan|includes\ airsoft\ ticket\ benefit\ package|includes\ airsoft\ ticket\ benefits\ package|includes\ airsoft\ ticket\ benefit\ scheme|includes\ airsoft\ ticket\ benefits\ scheme|includes\ airsoft\ ticket\ benefit\ perk|includes\ airsoft\ ticket\ benefits\ perk|with\ airsoft\ ticket\ benefit\ program|with\ airsoft\ ticket\ benefits\ program|with\ airsoft\ ticket\ benefit\ plan|with\ airsoft\ ticket\ benefits\ plan|with\ airsoft\ ticket\ benefit\ package|with\ airsoft\ ticket\ benefits\ package|with\ airsoft\ ticket\ benefit\ scheme|with\ airsoft\ ticket\ benefits\ scheme|with\ airsoft\ ticket\ benefit\ perk|with\ airsoft\ ticket\ benefits\ perk|airsoft\ ticket\ benefit\ for\ fiances|airsoft\ ticket\ benefits\ for\ fiances|airsoft\ ticket\ benefit\ for\ fiancees|airsoft\ ticket\ benefits\ for\ fiancees|airsoft\ ticket\ benefit\ for\ roommates|airsoft\ ticket\ benefits\ for\ roommates|airsoft\ ticket\ benefit\ for\ housemates|airsoft\ ticket\ benefits\ for\ housemates|airsoft\ ticket\ benefit\ for\ neighbors|airsoft\ ticket\ benefits\ for\ neighbors|airsoft\ ticket\ benefit\ for\ neighbours|airsoft\ ticket\ benefits\ for\ neighbours|airsoft\ ticket\ benefit\ for\ guests|airsoft\ ticket\ benefits\ for\ guests|airsoft\ ticket\ benefit\ for\ visitors|airsoft\ ticket\ benefits\ for\ visitors|airsoft\ ticket\ benefit\ lounge|airsoft\ ticket\ benefits\ lounge|airsoft\ ticket\ benefit\ room|airsoft\ ticket\ benefits\ room|airsoft\ ticket\ benefit\ space|airsoft\ ticket\ benefits\ space|airsoft\ ticket\ benefit\ area|airsoft\ ticket\ benefits\ area|airsoft\ ticket\ benefit\ zone|airsoft\ ticket\ benefits\ zone|airsoft\ ticket\ benefit\ corner|airsoft\ ticket\ benefits\ corner|airsoft\ ticket\ benefit\ hub|airsoft\ ticket\ benefits\ hub|airsoft\ ticket\ benefit\ club|airsoft\ ticket\ benefits\ club|airsoft\ ticket\ benefit\ \$4000|airsoft\ ticket\ benefits\ \$4000|airsoft\ ticket\ benefit\ worth\ \$4000|airsoft\ ticket\ benefits\ worth\ \$4000|airsoft\ ticket\ benefit\ up\ to\ \$4000|airsoft\ ticket\ benefits\ up\ to\ \$4000|airsoft\ ticket\ benefit\ \$725|airsoft\ ticket\ benefits\ \$725|airsoft\ ticket\ benefit\ \$775|airsoft\ ticket\ benefits\ \$775|airsoft\ ticket\ benefit\ every\ fortnight|airsoft\ ticket\ benefits\ every\ fortnight|airsoft\ ticket\ benefit\ fortnightly|airsoft\ ticket\ benefits\ fortnightly|airsoft\ ticket\ benefit\ biweekly|airsoft\ ticket\ benefits\ biweekly|airsoft\ ticket\ benefit\ every\ two\ weeks|airsoft\ ticket\ benefits\ every\ two\ weeks|airsoft\ ticket\ benefit\ every\ two\ months|airsoft\ ticket\ benefits\ every\ two\ months|airsoft\ ticket\ benefit\~|airsoft\ ticket\ benefits\~|airsoft\ ticket\ benefit\*|airsoft\ ticket\ benefits\*|airsoft\ ticket\ benefit\ for\ landlords|airsoft\ ticket\ benefits\ for\ landlords|airsoft\ ticket\ benefit\ for\ landladies|airsoft\ ticket\ benefits\ for\ landladies|airsoft\ ticket\ benefit\ for\ tenants|airsoft\ ticket\ benefits\ for\ tenants|airsoft\ ticket\ benefit\ for\ renters|airsoft\ ticket\ benefits\ for\ renters|airsoft\ ticket\ benefit\ for\ homeowners|airsoft\ ticket\ benefits\ for\ homeowners|airsoft\ ticket\ benefit\ for\ residents|airsoft\ ticket\ benefits\ for\ residents|airsoft\ ticket\ benefit\ for\ occupants|airsoft\ ticket\ benefits\ for\ occupants|airsoft\ ticket\ benefit\ for\ dwellers|airsoft\ ticket\ benefits\ for\ dwellers|airsoft\ ticket\ benefit\ for\ lodgers|airsoft\ ticket\ benefits\ for\ lodgers|airsoft\ ticket\ benefit\ for\ boarders|airsoft\ ticket\ benefits\ for\ boarders|airsoft\ ticket\ benefit\ arena|airsoft\ ticket\ benefits\ arena|airsoft\ ticket\ benefit\ stadium|airsoft\ ticket\ benefits\ stadium|airsoft\ ticket\ benefit\ venue|airsoft\ ticket\ benefits\ venue|airsoft\ ticket\ benefit\ campus|airsoft\ ticket\ benefits\ campus|airsoft\ ticket\ benefit\ facility|airsoft\ ticket\ benefits\ facility|airsoft\ ticket\ benefit\ complex|airsoft\ ticket\ benefits\ complex|airsoft\ ticket\ benefit\ pavilion|airsoft\ ticket\ benefits\ pavilion|airsoft\ ticket\ benefit\ terrace|airsoft\ ticket\ benefits\ terrace|airsoft\ ticket\ benefit\ balcony|airsoft\ ticket\ benefits\ balcony|airsoft\ ticket\ benefit\ deck|airsoft\ ticket\ benefits\ deck|airsoft\ ticket\ benefit\ patio|airsoft\ ticket\ benefits\ patio|airsoft\ ticket\ benefit\ \$4500|airsoft\ ticket\ benefits\ \$4500|airsoft\ ticket\ benefit\ worth\ \$4500|airsoft\ ticket\ benefits\ worth\ \$4500|airsoft\ ticket\ benefit\ up\ to\ \$4500|airsoft\ ticket\ benefits\ up\ to\ \$4500|airsoft\ ticket\ benefit\ \$825|airsoft\ ticket\ benefits\ \$825|airsoft\ ticket\ benefit\ \$875|airsoft\ ticket\ benefits\ \$875|airsoft\ ticket\ benefit\ each\ quarter|airsoft\ ticket\ benefits\ each\ quarter|airsoft\ ticket\ benefit\ per\ quarter|airsoft\ ticket\ benefits\ per\ quarter|airsoft\ ticket\ benefit\ every\ semester|airsoft\ ticket\ benefits\ every\ semester|airsoft\ ticket\ benefit\ each\ semester|airsoft\ ticket\ benefits\ each\ semester|airsoft\ ticket\ benefit\ per\ semester|airsoft\ ticket\ benefits\ per\ semester|airsoft\ ticket\ benefit\ every\ trimester|airsoft\ ticket\ benefits\ every\ trimester|airsoft\ ticket\ benefit\^|airsoft\ ticket\ benefits\^|airsoft\ ticket\ benefit\#|airsoft\ ticket\ benefits\#|airsoft\ ticket\ benefit@|airsoft\ ticket\ benefits@|•airsoft\ ticket\ benefit|•airsoft\ ticket\ benefits|\*\ airsoft\ ticket\ benefit|\*\ airsoft\ ticket\ benefits|>\ airsoft\ ticket\ benefit|>\ airsoft\ ticket\ benefits|—\ airsoft\ ticket\ benefit|—\ airsoft\ ticket\ benefits|–\ airsoft\ ticket\ benefit|–\ airsoft\ ticket\ benefits|enjoy\ airsoft\ ticket\ benefit|enjoy\ airsoft\ ticket\ benefits|enjoy\ airsoft\ ticket\ benefit\ program|enjoy\ airsoft\ ticket\ benefits\ program|get\ airsoft\ ticket\ benefit|get\ airsoft\ ticket\ benefits|get\ airsoft\ ticket\ benefit\ program|get\ airsoft\ ticket\ benefits\ program|receive\ airsoft\ ticket\ benefit|receive\ airsoft\ ticket\ benefits|receive\ airsoft\ ticket\ benefit\ program|receive\ airsoft\ ticket\ benefits\ program|offering\ airsoft\ ticket\ benefit|offering\ airsoft\ ticket\ benefits|offering\ airsoft\ ticket\ benefit\ program|offering\ airsoft\ ticket\ benefits\ program|providing\ airsoft\ ticket\ benefit|providing\ airsoft\ ticket\ benefits|providing\ airsoft\ ticket\ benefit\ program|providing\ airsoft\ ticket\ benefits\ program|featuring\ airsoft\ ticket\ benefit|featuring\ airsoft\ ticket\ benefits|featuring\ airsoft\ ticket\ benefit\ program|featuring\ airsoft\ ticket\ benefits\ program|airsoft\ ticket\ benefit\ \&\ rewards|airsoft\ ticket\ benefits\ \&\ rewards|airsoft\ ticket\ benefit\ \+\ rewards|airsoft\ ticket\ benefits\ \+\ rewards|airsoft\ ticket\ benefit\ \&\ savings|airsoft\ ticket\ benefits\ \&\ savings|airsoft\ ticket\ benefit\ \+\ savings|airsoft\ ticket\ benefits\ \+\ savings|airsoft\ ticket\ benefit\ \&\ discounts|airsoft\ ticket\ benefits\ \&\ discounts|airsoft\ ticket\ benefit\ \+\ discounts|airsoft\ ticket\ benefits\ \+\ discounts|‹airsoft\ ticket\ benefit›|‹airsoft\ ticket\ benefits›|„airsoft\ ticket\ benefit“|„airsoft\ ticket\ benefits“|〈airsoft\ ticket\ benefit〉|〈airsoft\ ticket\ benefits〉|​airsoft\ ticket\ benefit|​airsoft\ ticket\ benefits|airsoft\ ticket\ benefit​|airsoft\ ticket\ benefits​|⁠airsoft\ ticket\ benefit|⁠airsoft\ ticket\ benefits|airsoft\ ticket\ benefit⁠|airsoft\ ticket\ benefits⁠|﻿airsoft\ ticket\ benefit|﻿airsoft\ ticket\ benefits|airsoft\ ticket\ benefit﻿|airsoft\ ticket\ benefits﻿|great\ airsoft\ ticket\ benefit|great\ airsoft\ ticket\ benefits|great\ airsoft\ ticket\ benefit\ program|discounted\ airsoft\ ticket\ benefit|discounted\ airsoft\ ticket\ benefits|discounted\ airsoft\ ticket\ benefit\ program|employer\-paid\ airsoft\ ticket\ benefit|employer\-paid\ airsoft\ ticket\ benefits|employer\-paid\ airsoft\ ticket\ benefit\ program|company\-paid\ airsoft\ ticket\ benefit|company\-paid\ airsoft\ ticket\ benefits|company\-paid\ airsoft\ ticket\ benefit\ program|exclusive\ airsoft\ ticket\ benefit|exclusive\ airsoft\ ticket\ benefits|exclusive\ airsoft\ ticket\ benefit\ program|premium\ airsoft\ ticket\ benefit|premium\ airsoft\ ticket\ benefits|premium\ airsoft\ ticket\ benefit\ program|airsoft\ ticket\ benefit\ after\ probation|airsoft\ ticket\ benefits\ after\ probation|airsoft\ ticket\ benefit\ for\ part\-time\ employees|airsoft\ ticket\ benefits\ for\ part\-time\ employees|airsoft\ ticket\ benefit\ for\ full\-time\ employees|airsoft\ ticket\ benefits\ for\ full\-time\ employees|airsoft\ ticket\ benefit\?\?|airsoft\ ticket\ benefits\?\?|airsoft\ ticket\ benefits!\?|airsoft\ ticket\ benefit\ for\ customers|airsoft\ ticket\ benefits\ for\ customers|airsoft\ ticket\ benefit\ for\ clients|airsoft\ ticket\ benefits\ for\ clients|airsoft\ ticket\ benefits\ for\ members|airsoft\ ticket\ benefit\ for\ subscribers|airsoft\ ticket\ benefits\ for\ subscribers|airsoft\ ticket\ benefit\ for\ patrons|airsoft\ ticket\ benefits\ for\ patrons|airsoft\ ticket\ benefit\ for\ shoppers|airsoft\ ticket\ benefits\ for\ shoppers|airsoft\ ticket\ benefit\ for\ buyers|airsoft\ ticket\ benefits\ for\ buyers|airsoft\ ticket\ benefit\ for\ users|airsoft\ ticket\ benefits\ for\ users|airsoft\ ticket\ benefit\ studio|airsoft\ ticket\ benefits\ studio|airsoft\ ticket\ benefit\ gymnasium|airsoft\ ticket\ benefits\ gymnasium|airsoft\ ticket\ benefit\ courtyard|airsoft\ ticket\ benefits\ courtyard|airsoft\ ticket\ benefit\ garden|airsoft\ ticket\ benefits\ garden|airsoft\ ticket\ benefit\ rooftop|airsoft\ ticket\ benefits\ rooftop|airsoft\ ticket\ benefit\ clubhouse|airsoft\ ticket\ benefits\ clubhouse|airsoft\ ticket\ benefit\ lodge|airsoft\ ticket\ benefits\ lodge|airsoft\ ticket\ benefit\ resort|airsoft\ ticket\ benefits\ resort|airsoft\ ticket\ benefit\ \$5000|airsoft\ ticket\ benefits\ \$5000|airsoft\ ticket\ benefit\ worth\ \$5000|airsoft\ ticket\ benefits\ worth\ \$5000|airsoft\ ticket\ benefit\ up\ to\ \$5000|airsoft\ ticket\ benefits\ up\ to\ \$5000|airsoft\ ticket\ benefit\ \$925|airsoft\ ticket\ benefits\ \$925|airsoft\ ticket\ benefit\ \$975|airsoft\ ticket\ benefits\ \$975|airsoft\ ticket\ benefit\ per\ annum|airsoft\ ticket\ benefits\ per\ annum|airsoft\ ticket\ benefit\ each\ trimester|airsoft\ ticket\ benefits\ each\ trimester|airsoft\ ticket\ benefit\ per\ trimester|airsoft\ ticket\ benefits\ per\ trimester|airsoft\ ticket\ benefit\ every\ academic\ year|airsoft\ ticket\ benefits\ every\ academic\ year|airsoft\ ticket\ benefit\ each\ academic\ year|airsoft\ ticket\ benefits\ each\ academic\ year|claim\ airsoft\ ticket\ benefit|claim\ airsoft\ ticket\ benefits|redeem\ airsoft\ ticket\ benefit|redeem\ airsoft\ ticket\ benefits|unlock\ airsoft\ ticket\ benefit|unlock\ airsoft\ ticket\ benefits|access\ airsoft\ ticket\ benefit|access\ airsoft\ ticket\ benefits|explore\ airsoft\ ticket\ benefit|explore\ airsoft\ ticket\ benefits|discover\ airsoft\ ticket\ benefit|discover\ airsoft\ ticket\ benefits|airsoft\ ticket\ benefit\ \&\ bonuses|airsoft\ ticket\ benefits\ \&\ bonuses|airsoft\ ticket\ benefit\ \+\ bonuses|airsoft\ ticket\ benefits\ \+\ bonuses|airsoft\ ticket\ benefit\ \&\ offers|airsoft\ ticket\ benefits\ \&\ offers|airsoft\ ticket\ benefit\ \+\ offers|airsoft\ ticket\ benefits\ \+\ offers|airsoft\ ticket\ benefit\ \&\ deals|airsoft\ ticket\ benefits\ \&\ deals|airsoft\ ticket\ benefit\ \+\ deals|airsoft\ ticket\ benefits\ \+\ deals|《airsoft\ ticket\ benefit》|《airsoft\ ticket\ benefits》|「airsoft\ ticket\ benefit」|「airsoft\ ticket\ benefits」|【airsoft\ ticket\ benefit】|【airsoft\ ticket\ benefits】|airsoft\ ticket\ benefit%|airsoft\ ticket\ benefits%|amazing\ airsoft\ ticket\ benefit|amazing\ airsoft\ ticket\ benefits|amazing\ airsoft\ ticket\ benefit\ program|wonderful\ airsoft\ ticket\ benefit|wonderful\ airsoft\ ticket\ benefits|wonderful\ airsoft\ ticket\ benefit\ program|outstanding\ airsoft\ ticket\ benefit|outstanding\ airsoft\ ticket\ benefits|outstanding\ airsoft\ ticket\ benefit\ program|exceptional\ airsoft\ ticket\ benefit|exceptional\ airsoft\ ticket\ benefits|exceptional\ airsoft\ ticket\ benefit\ program|special\ airsoft\ ticket\ benefit|special\ airsoft\ ticket\ benefits|special\ airsoft\ ticket\ benefit\ program|unique\ airsoft\ ticket\ benefit|unique\ airsoft\ ticket\ benefits|unique\ airsoft\ ticket\ benefit\ program|\$200\ airsoft\ ticket\ benefit|\$200\ airsoft\ ticket\ benefits|\$500\ airsoft\ ticket\ benefit|\$500\ airsoft\ ticket\ benefits|airsoft\ ticket\ benefit\ up\ to\ \$500|airsoft\ ticket\ benefits\ up\ to\ \$500|airsoft\ ticket\ benefit\ on\ fridays|airsoft\ ticket\ benefits\ on\ fridays|airsoft\ ticket\ benefit\ on\ weekends|airsoft\ ticket\ benefits\ on\ weekends|airsoft\ ticket\ benefit\ every\ friday|airsoft\ ticket\ benefit\ each\ friday|airsoft\ ticket\ benefit\ for\ athletes|airsoft\ ticket\ benefits\ for\ athletes|airsoft\ ticket\ benefit\ for\ players|airsoft\ ticket\ benefits\ for\ players|airsoft\ ticket\ benefit\ for\ coaches|airsoft\ ticket\ benefits\ for\ coaches|airsoft\ ticket\ benefit\ for\ referees|airsoft\ ticket\ benefits\ for\ referees|airsoft\ ticket\ benefit\ for\ spectators|airsoft\ ticket\ benefits\ for\ spectators|airsoft\ ticket\ benefit\ for\ fans|airsoft\ ticket\ benefits\ for\ fans|airsoft\ ticket\ benefit\ for\ supporters|airsoft\ ticket\ benefits\ for\ supporters|airsoft\ ticket\ benefit\ field|airsoft\ ticket\ benefits\ field|airsoft\ ticket\ benefit\ court|airsoft\ ticket\ benefits\ court|airsoft\ ticket\ benefit\ pitch|airsoft\ ticket\ benefits\ pitch|airsoft\ ticket\ benefit\ rink|airsoft\ ticket\ benefits\ rink|airsoft\ ticket\ benefit\ pool|airsoft\ ticket\ benefits\ pool|airsoft\ ticket\ benefit\ track|airsoft\ ticket\ benefits\ track|airsoft\ ticket\ benefit\ trail|airsoft\ ticket\ benefits\ trail|airsoft\ ticket\ benefit\ beach|airsoft\ ticket\ benefits\ beach|airsoft\ ticket\ benefit\ \$5500|airsoft\ ticket\ benefits\ \$5500|airsoft\ ticket\ benefit\ worth\ \$5500|airsoft\ ticket\ benefits\ worth\ \$5500|airsoft\ ticket\ benefit\ up\ to\ \$5500|airsoft\ ticket\ benefits\ up\ to\ \$5500|airsoft\ ticket\ benefit\ \$1025|airsoft\ ticket\ benefits\ \$1025|airsoft\ ticket\ benefit\ \$1075|airsoft\ ticket\ benefits\ \$1075|airsoft\ ticket\ benefit\ each\ season|airsoft\ ticket\ benefits\ each\ season|airsoft\ ticket\ benefit\ per\ season|airsoft\ ticket\ benefits\ per\ season|airsoft\ ticket\ benefit\ every\ term|airsoft\ ticket\ benefits\ every\ term|airsoft\ ticket\ benefit\ each\ term|airsoft\ ticket\ benefits\ each\ term|airsoft\ ticket\ benefit\ per\ term|airsoft\ ticket\ benefits\ per\ term|join\ airsoft\ ticket\ benefit|join\ airsoft\ ticket\ benefits|try\ airsoft\ ticket\ benefit|try\ airsoft\ ticket\ benefits|book\ airsoft\ ticket\ benefit|book\ airsoft\ ticket\ benefits|reserve\ airsoft\ ticket\ benefit|reserve\ airsoft\ ticket\ benefits|schedule\ airsoft\ ticket\ benefit|schedule\ airsoft\ ticket\ benefits|attend\ airsoft\ ticket\ benefit|attend\ airsoft\ ticket\ benefits|airsoft\ ticket\ benefit\ \&\ prizes|airsoft\ ticket\ benefits\ \&\ prizes|airsoft\ ticket\ benefit\ \+\ prizes|airsoft\ ticket\ benefits\ \+\ prizes|airsoft\ ticket\ benefit\ \&\ gifts|airsoft\ ticket\ benefits\ \&\ gifts|airsoft\ ticket\ benefit\ \+\ gifts|airsoft\ ticket\ benefits\ \+\ gifts|airsoft\ ticket\ benefit\ \&\ treats|airsoft\ ticket\ benefits\ \&\ treats|airsoft\ ticket\ benefit\ \+\ treats|airsoft\ ticket\ benefits\ \+\ treats|〔airsoft\ ticket\ benefit〕|〔airsoft\ ticket\ benefits〕|『airsoft\ ticket\ benefit』|『airsoft\ ticket\ benefits』|airsoft\ ticket\ benefit_|airsoft\ ticket\ benefits_|airsoft\ ticket\ benefit>|airsoft\ ticket\ benefits>|our\ weekly\ airsoft\ ticket\ benefit|our\ weekly\ airsoft\ ticket\ benefits|our\ monthly\ airsoft\ ticket\ benefit|our\ monthly\ airsoft\ ticket\ benefits|airsoft\ ticket\ benefits\ of\ \$75|weekly\ airsoft\ ticket\ benefits\ package|airsoft\ ticket\ benefit\ for\ casual\ staff|airsoft\ ticket\ benefits\ for\ casual\ staff|airsoft\ ticket\ benefit\ for\ agency\ staff|airsoft\ ticket\ benefits\ for\ agency\ staff|airsoft\ ticket\ benefit\ for\ associates|airsoft\ ticket\ benefits\ for\ associates|airsoft\ ticket\ benefit\ for\ consultants|airsoft\ ticket\ benefits\ for\ consultants|airsoft\ ticket\ benefit\ for\ bar\ staff|airsoft\ ticket\ benefits\ for\ bar\ staff|airsoft\ ticket\ benefit\ for\ leadership|airsoft\ ticket\ benefits\ for\ leadership|airsoft\ ticket\ benefit\ for\ supervisors|airsoft\ ticket\ benefits\ for\ supervisors|airsoft\ ticket\ benefit\ of\ 200\ dollars|airsoft\ ticket\ benefits\ of\ 200\ dollars|airsoft\ ticket\ benefit\ for\ employees\ only|airsoft\ ticket\ benefits\ for\ employees\ only|airsoft\ ticket\ benefit\ up\ to\ \$50|airsoft\ ticket\ benefits\ up\ to\ \$50|airsoft\ ticket\ benefit\ \$50|airsoft\ ticket\ benefits\ \$50|airsoft\ ticket\ benefit\ \-\ free|airsoft\ ticket\ benefits\ \-\ free|airsoft\ ticket\ benefit\ starting\ now|airsoft\ ticket\ benefits\ starting\ now|unlimited\ airsoft\ ticket\ benefit|unlimited\ airsoft\ ticket\ benefits|unlimited\ airsoft\ ticket\ benefit\ program|full\ airsoft\ ticket\ benefit|full\ airsoft\ ticket\ benefits|full\ airsoft\ ticket\ benefit\ program|comprehensive\ airsoft\ ticket\ benefit|comprehensive\ airsoft\ ticket\ benefits|comprehensive\ airsoft\ ticket\ benefit\ program|onsite\ airsoft\ ticket\ benefit|onsite\ airsoft\ ticket\ benefits|onsite\ airsoft\ ticket\ benefit\ program|on\-site\ airsoft\ ticket\ benefit|on\-site\ airsoft\ ticket\ benefits|on\-site\ airsoft\ ticket\ benefit\ program|airsoft\ ticket\ benefit\ programme|airsoft\ ticket\ benefits\ programme|airsoft\ ticket\ benefit\ programmes|airsoft\ ticket\ benefit\ \(annual\)|airsoft\ ticket\ benefits\ \(annual\)|airsoft\ ticket\ benefit\ covered|airsoft\ ticket\ benefits\ covered|airsoft\ ticket\ benefit\ upon\ joining|airsoft\ ticket\ benefits\ upon\ joining|airsoft\ ticket\ benefit\ on\ joining|airsoft\ ticket\ benefit\ when\ you\ join|airsoft\ ticket\ benefit\ program:|airsoft\ ticket\ benefit\ program\?|airsoft\ ticket\ benefits\ program:|\*\*airsoft\ ticket\ benefit\ program\*\*|\*airsoft\ ticket\ benefit\ program\*|airsoft\ ticket\ benefit\ deals|airsoft\ ticket\ benefit\ offers|airsoft\ ticket\ benefits\ deals|airsoft\ ticket\ benefits\ offers|airsoft\ ticket\ benefit\ included\?|airsoft\ ticket\ benefits\ included\?|airsoft\ ticket\ benefit\ guaranteed|airsoft\ ticket\ benefits\ guaranteed|airsoft\ ticket\ benefit\ on\ us|airsoft\ ticket\ benefits\ on\ us|airsoft\ ticket\ benefit\ too|airsoft\ ticket\ benefits\ too|airsoft\ ticket\ benefit\ in\ pay|airsoft\ ticket\ benefits\ in\ pay|airsoft\ ticket\ benefit\ \(level\ 2\)|airsoft\ ticket\ benefits\ \(level\ 2\)|airsoft\ ticket\ benefit\ level\ 2|airsoft\ ticket\ benefits\ level\ 2|airsoft\ ticket\ benefit\ \(level\ 3\)|airsoft\ ticket\ benefit\ level\ 3)[.!)]?$/.test(x));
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
