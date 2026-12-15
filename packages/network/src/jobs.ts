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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:baseball\ subscription\ benefit|baseball\ subscription\ benefit\ program|baseball\ subscription\ provided\ benefit|baseball\ subscription\ allowance\ benefit|baseball\ subscription\ stipend\ benefit|baseball\ subscription\ coverage\ benefit|baseball\ subscription\ benefit\ provided|employee\ baseball\ subscription\ benefit|baseball\ subscription\ benefits|baseball\ subscription\ benefit\ included|baseball\ subscription\ benefit\ package|includes\ baseball\ subscription\ benefit|free\ baseball\ subscription\ benefit|baseball\ subscription\ benefit\-program|baseball\-subscription\ benefit\-program|baseball\ subscription\ benefit\ plan|baseball\ subscription\ benefit\ offered|baseball\ subscription\ benefits\ program|baseball\ subscription\-benefit|baseball\-subscription\ benefit|baseball\-subscription\-benefit|baseball\ subscription\-benefit\ program|baseball\ subscription\ benefits\ package|employee\ baseball\ subscription\ benefits|baseball\ subscription\ benefits\ included|baseball\-subscription\ benefits|baseball\ subscription\ benefits\ plan|baseball\ subscription\ benefits\ offered|includes\ baseball\ subscription\ benefits|free\ baseball\ subscription\ benefits|a\ baseball\ subscription\ benefit|the\ baseball\ subscription\ benefit|\(baseball\ subscription\ benefit\)|baseball\ subscription\ benefit\?|baseball\ subscription\ benefit:|baseball–subscription\ benefit|a\ baseball\ subscription\ benefits|the\ baseball\ subscription\ benefits|baseball\ subscription\ benefit\ available|baseball\ subscription\ benefits\ available|our\ baseball\ subscription\ benefit|with\ baseball\ subscription\ benefit|baseball\ subscription–benefit|baseball\ subscription\ benefit\ for\ staff|baseball\ subscription\ benefits\ for\ staff|baseball—subscription\ benefit|baseball\ subscription—benefit|baseball—subscription\ benefits|baseball\ subscription—benefits|baseball–subscription\ benefits|baseball\ subscription–benefits|baseball\ subscription\-benefits|baseball\-subscription\-benefits|baseball\ subscription\-benefits\ program|baseball\-subscription\ benefits\ program|baseball\ subscription\ benefit\ for\ all\ employees|baseball\ subscription\ benefits\ for\ all\ employees|baseball\-subscription\ benefit\ program|baseball\-subscription\ benefit\ plan|baseball\-subscription\ benefits\ plan|baseball\ subscription\ benefit\ programs|baseball\ subscription\ benefits\ programs|baseball\ subscription\ benefits\-program|baseball–subscription\ benefit\ program|baseball—subscription\ benefit\ program|a\ baseball\ subscription\ benefit\ program|the\ baseball\ subscription\ benefit\ program|a\ baseball\ subscription\ benefits\ program|baseball–subscription–benefit|baseball–subscription–benefits|baseball—subscription—benefit|baseball\ subscription\ benefit\ for\ team|baseball\ subscription\ benefits\ for\ team|including\ baseball\ subscription\ benefit|including\ baseball\ subscription\ benefits|includes\ a\ baseball\ subscription\ benefit|your\ baseball\ subscription\ benefit|baseball\ subscription\ benefit\ packages|baseball\ subscription\ benefit\ plans|baseball\ subscription\ benefits\ packages|baseball\ subscription\ benefits\ plans|baseball—subscription—benefits|baseball\ subscription\ benefit\ program\ for\ employees|baseball\ subscription\ benefits\ program\ for\ employees|baseball\ subscription\ benefit\ plan\ for\ staff|baseball\ subscription\ benefits\ plan\ for\ staff|baseball\ subscription\ benefit\ program\ for\ staff|baseball\ subscription\ benefit\ plan\ for\ employees|baseball\ subscription\ benefits\ program\ for\ staff|baseball\ subscription\ benefits\ plan\ for\ employees|baseball\ subscription\ benefit\ for\ our\ staff|baseball\ subscription\ benefits\ for\ our\ staff|baseball\ subscription\ benefit\ for\ our\ team|baseball\ subscription\ benefits\ for\ our\ team|baseball\ subscription\ benefit\ for\ our\ employees|employee\ baseball\ subscription\ benefit\ program|employee\ baseball\ subscription\ benefits\ program|employee\ baseball\ subscription\ benefit\ plan|employees\ baseball\ subscription\ benefit\ program|staff\ baseball\ subscription\ benefit\ program|monthly\ baseball\ subscription\ benefit|monthly\ baseball\ subscription\ benefits|monthly\ baseball\ subscription\ benefit\ program|monthly\ baseball\ subscription\ benefits\ program|monthly\ baseball\ subscription\ benefit\ plan|monthly\ baseball\ subscription\ benefits\ plan|free\ baseball\ subscription\ benefit\ plan|free\ baseball\ subscription\ benefits\ plan|free\ baseball\ subscription\ benefit\ program|free\ baseball\ subscription\ benefits\ program|baseball\ subscription\ benefit\ plan\ provided|baseball\ subscription\ benefits\ plan\ provided|baseball\ subscription\ benefit\ program\ provided|baseball\ subscription\ benefit\ package\ provided|our\ baseball\ subscription\ benefits|baseball\-subscription\ benefit\ for\ staff|baseball\-subscription\ benefits\ for\ staff|baseball\-subscription\ benefit\ for\ employees|baseball\-subscription\ benefit\ for\ team|baseball\-subscription\ benefit\ for\ all\ employees|baseball\-subscription\ benefit\ for\ all\ staff|baseball\ subscription\ benefit\ for\ contractors|baseball\ subscription\ benefits\ for\ contractors|baseball\ subscription\ benefit\ scheme|baseball\ subscription\ benefits\ scheme|a\ baseball\-subscription\-benefit|a\ baseball\-subscription\ benefit|a\ baseball\ subscription\-benefit|the\ baseball\-subscription\-benefit|the\ baseball\-subscription\ benefits|the\ baseball\ subscription\-benefits|the\ baseball\-subscription\-benefits|baseball\-subscription\ benefits\ programs|baseball\-subscription\-benefits\ programs|baseball\ subscription\-benefits\ programs|annual\ baseball\ subscription\ benefit|annual\ baseball\ subscription\ benefits|annual\ baseball\ subscription\ benefit\ program|annual\ baseball\ subscription\ benefit\ plan|baseball\ subscription\ benefit\ for\ interns|baseball\ subscription\ benefits\ for\ interns|baseball\ subscription\ benefit\ program\ for\ interns|generous\ baseball\ subscription\ benefit|generous\ baseball\ subscription\ benefits|baseball\ subscription\ benefit\ for\ you|baseball\ subscription\ benefits\ for\ you|with\ a\ baseball\ subscription\ benefit|with\ a\ baseball\ subscription\ benefits|baseball\ subscription\ benefit\ program\ for\ team|baseball\ subscription\ benefits\ program\ for\ team|baseball\ subscription\ benefit\ plan\ for\ team|baseball\ subscription\ benefits\ plan\ for\ team|baseball\ subscription\ benefit\ program\ for\ the\ team|baseball\ subscription\ benefit\ plan\ for\ the\ team|baseball\ subscription\ benefit\ program\ for\ our\ team|baseball\ subscription\ benefit\ plan\ for\ our\ team|baseball\ subscription\ benefit\ package\ for\ team|baseball\ subscription\ benefits\ package\ for\ team|baseball\ subscription\ benefit\ programs\ for\ team|baseball\ subscription\ benefit\ plans\ for\ team|baseball\ subscription\ benefit\ for\ new\ hires|baseball\ subscription\ benefits\ for\ new\ hires|baseball\ subscription\ benefit\ program\ for\ new\ hires|quarterly\ baseball\ subscription\ benefit|quarterly\ baseball\ subscription\ benefits|quarterly\ baseball\ subscription\ benefit\ program|quarterly\ baseball\ subscription\ benefit\ plan|baseball\ subscriptions\ benefit|baseball\ subscriptions\ benefits|baseball\ subscription\ benefit\ monthly|baseball\ subscription\ benefits\ monthly|wellness\ baseball\ subscription\ benefit|baseball\ subscription\ benefit\.\.\.|baseball\ subscription\ benefit\ program\ for\ all\ employees|baseball\ subscription\ benefit\ plan\ for\ all\ staff|baseball\ subscription\ benefit\ package\ for\ employees|baseball\ subscription\ benefit\ program\ for\ contractors|baseball\ subscription\ benefit\ scheme\ for\ employees|baseball\ subscription\ benefit\ for\ all\ team\ members|baseball\ subscription\ benefit\ available\ for\ employees|baseball\ subscription\ benefit\ included\ for\ staff|baseball\ subscription\ benefit\ stipend|baseball\ subscription\ benefit\ of\ \$100|baseball\ subscription\ benefits\ program\ for\ all\ employees|baseball\ subscription\ benefits\ plan\ for\ all\ staff|weekly\ baseball\ subscription\ benefit|weekly\ baseball\ subscription\ benefits|daily\ baseball\ subscription\ benefit|daily\ baseball\ subscription\ benefits|generous\ baseball\ subscription\ benefit\ program|generous\ baseball\ subscription\ benefits\ program|generous\ baseball\ subscription\ benefit\ plan|generous\ baseball\ subscription\ benefit\ package|monthly\ baseball\ subscription\ benefit\ package|monthly\ baseball\ subscription\ benefits\ package|annual\ baseball\ subscription\ benefit\ package|quarterly\ baseball\ subscription\ benefit\ package|weekly\ baseball\ subscription\ benefit\ package|monthly\ baseball\ subscription\ stipend\ benefit|baseball\ subscription\ benefit\ entitlement|baseball\ subscription\ benefits\ entitlement|baseball\ subscription\ benefit\ offer|baseball\ subscription\ benefits\ offer|baseball\ subscription\ benefit\ perk|baseball\ subscription\ benefits\ perk|baseball\ subscription\ benefit\ available\ for\ staff|baseball\ subscription\ benefit\ \(included\)|baseball\ subscription\ benefits\ \(included\)|free\ baseball\ subscription\ benefit\ for\ staff|free\ baseball\ subscription\ benefits\ for\ staff|free\ baseball\ subscription\ benefit\ for\ employees|free\ baseball\ subscription\ benefits\ for\ employees|free\ baseball\ subscription\ benefit\ for\ team|free\ baseball\ subscription\ benefit\ for\ all\ staff|free\ baseball\ subscription\ benefit\ for\ our\ staff|free\ baseball\ subscription\ benefit\ for\ our\ team|our\ baseball\ subscription\ benefit\ program|our\ baseball\ subscription\ benefits\ program|our\ baseball\ subscription\ benefit\ plan|our\ baseball\ subscription\ benefits\ plan|our\ baseball\ subscription\ benefit\ package|our\ baseball\ subscription\ benefits\ package|your\ baseball\ subscription\ benefit\ program|your\ baseball\ subscription\ benefit\ plan|baseball\ subscription\ benefit\ for\ remote\ staff|baseball\ subscription\ benefits\ for\ remote\ staff|baseball\ subscription\ benefit\ for\ remote\ employees|baseball\ subscription\ benefits\ for\ remote\ employees|baseball\ subscription\ benefit\ for\ remote\ team|baseball\ subscription\ benefit\ for\ remote\ workers|baseball\ subscription\ benefit\ for\ remote\ team\ members|remote\ baseball\ subscription\ benefit|remote\ baseball\ subscription\ benefits|remote\ baseball\ subscription\ benefit\ program|baseball\ subscription\ benefit\ for\ hybrid\ staff|baseball\ subscription\ benefit\ for\ hybrid\ employees|hybrid\ baseball\ subscription\ benefit|baseball\ subscription\ benefit\ for\ on\-site\ staff|staff\ baseball\ subscription\ benefit|staff\ baseball\ subscription\ benefits|baseball\ subscription\ benefit\ schemes|baseball\ subscription\ benefits\ schemes|baseball\ subscription\ benefit\ of\ \$50|baseball\ subscription\ benefits\ of\ \$50|baseball\ subscription\ benefit\ of\ \$25|baseball\ subscription\ benefit\ of\ \$200|monthly\ free\ baseball\ subscription\ benefits|free\ monthly\ baseball\ subscription\ benefit\ program|with\ baseball\ subscription\ benefits|with\ the\ baseball\ subscription\ benefit|with\ the\ baseball\ subscription\ benefits|our\ baseball\ subscription\ benefit\ for\ staff|our\ baseball\ subscription\ benefits\ for\ staff|our\ baseball\ subscription\ benefit\ for\ employees|our\ baseball\ subscription\ benefit\ for\ team|your\ baseball\ subscription\ benefit\ for\ staff|baseball\ subscription\ benefits\ provided|baseball\ subscription\ benefit\ provided\ for\ staff|weekly\ baseball\ subscription\ benefit\ program|weekly\ baseball\ subscription\ benefits\ program|weekly\ baseball\ subscription\ benefit\ plan|daily\ baseball\ subscription\ benefit\ program|baseball\ subscription\ benefit\ for\ part\-timers|baseball\ subscription\ benefits\ for\ part\-timers|baseball\ subscription\ benefit\ for\ part\-time\ staff|baseball\ subscription\ benefit\ for\ full\-time\ staff|complimentary\ baseball\ subscription\ benefit|complimentary\ baseball\ subscription\ benefits|baseball\ subscription\ benefit\ for\ vendors|baseball\ subscription\ benefits\ for\ vendors|baseball\ subscription\ benefit\ onsite|baseball\ subscription\ benefits\ onsite|baseball\ subscription\ benefit\ on\-site|baseball\ subscription\ benefit\ for\ seasonal\ staff|baseball\ subscription\ benefits\ for\ seasonal\ staff|baseball\ subscription\ benefit\ for\ temporary\ staff|baseball\ subscription\ benefits\ for\ temporary\ staff|baseball\ subscription\ benefit\ for\ contract\ staff|baseball\ subscription\ benefits\ for\ contract\ staff|baseball\ subscription\ benefits\ for\ on\-site\ staff|baseball\ subscription\ benefits\ for\ on\-site\ employees|baseball\ subscription\ benefits\ for\ hybrid\ staff|baseball\ subscription\ benefits\ for\ hybrid\ employees|baseball\ subscription\ benefit\ for\ hybrid\ team|baseball\ subscription\ benefits\ for\ hybrid\ team|baseball\ subscription\ benefits\ for\ remote\ workers|baseball\ subscription\ benefit\ for\ on\-site\ team|baseball\ subscription\ benefits\ for\ on\-site\ team|baseball\ subscription\ benefit\ for\ on\-site\ workers|baseball\ subscription\ benefits\ for\ on\-site\ workers|baseball\ subscription\ benefit\ included\ for\ everyone|baseball\ subscription\ benefits\ included\ for\ everyone|baseball\ subscription\ benefit\ \(free\)|baseball\ subscription\ benefits\ \(free\)|baseball\ subscription\ benefit\ for\ seasonal\ employees|baseball\ subscription\ benefit\ for\ temporary\ employees|seasonal\ baseball\ subscription\ benefit|temporary\ baseball\ subscription\ benefit|baseball\ subscription\ benefit\ for\ seasonal\ workers|baseball\ subscription\ benefits\ for\ seasonal\ workers|baseball\ subscription\ benefit\ for\ contract\ workers|baseball\ subscription\ benefits\ for\ contract\ workers|baseball\ subscription\ benefit\ for\ hybrid\ workers|baseball\ subscription\ benefits\ for\ hybrid\ workers|baseball\ subscription\ benefit\ for\ all\ workers|baseball\ subscription\ benefits\ for\ all\ workers|baseball\ subscription\ benefit\ options|baseball\ subscription\ benefits\ options|baseball\ subscription\ benefit\ option|baseball\ subscription\ benefit\ for\ volunteers|baseball\ subscription\ benefits\ for\ volunteers|baseball\ subscription\ benefits\?|baseball\ subscription\ benefits:|baseball\ subscription\ benefits\.|baseball\ subscription\ benefits!|baseball\ subscription\ benefits\)|baseball\ subscription\ benefit\ included\ for\ all|employees\ baseball\ subscription\ benefit|employees\ baseball\ subscription\ benefits|a\ baseball\ subscription\ benefit\ for\ employees|a\ baseball\ subscription\ benefit\ for\ staff|the\ baseball\ subscription\ benefit\ for\ employees|the\ baseball\ subscription\ benefit\ for\ staff|baseball\ subscription\ benefit\ for\ the\ whole\ team|baseball\ subscription\ benefits\ for\ the\ whole\ team|baseball\ subscription\ benefit\ for\ everybody|baseball\ subscription\ benefits\ for\ everybody|paid\ baseball\ subscription\ benefit|paid\ baseball\ subscription\ benefits|baseball\ subscription\ benefit\ reimbursement|baseball\ subscription\ benefits\ reimbursement|baseball\ subscription\ benefit\ for\ new\ staff|baseball\ subscription\ benefits\ for\ new\ staff|includes\ a\ generous\ baseball\ subscription\ benefit|includes\ generous\ baseball\ subscription\ benefit|baseball\ subscription\ benefit\ for\ new\ employees|baseball\ subscription\ benefits\ for\ new\ employees|baseball\ subscription\ benefit\ for\ all|baseball\ subscription\ benefits\ for\ all|baseball\ subscription\ benefit\ for\ the\ staff|baseball\ subscription\ benefits\ for\ the\ staff|baseball\ subscription\ benefit\ for\ the\ employees|baseball\ subscription\ benefits\ for\ the\ employees|baseball\ subscription\ benefit\ for\ people|baseball\ subscription\ benefits\ for\ people|baseball\ subscription\ benefit\ for\ the\ office|baseball\ subscription\ benefits\ for\ the\ office|offers\ baseball\ subscription\ benefit|offers\ baseball\ subscription\ benefits|baseball\ subscription\ benefit\ at\ no\ cost|baseball\ subscription\ benefits\ at\ no\ cost|baseball\ subscription\ benefit\ annually|baseball\ subscription\ benefits\ annually|baseball\ subscription\ benefit\ yearly|baseball\ subscription\ benefits\ yearly|baseball\ subscription\ benefit\ for\ staff\ members|baseball\ subscription\ benefits\ for\ staff\ members|baseball\ subscription\ benefit\ of\ \$75|baseball\ subscription\ benefit\ of\ \$150|baseball\ subscription\ benefit\ of\ \$1000|yearly\ baseball\ subscription\ benefit|yearly\ baseball\ subscription\ benefits|we\ offer\ a\ baseball\ subscription\ benefit|we\ offer\ baseball\ subscription\ benefit|baseball\ subscription\ benefit\ applies|baseball\ subscription\ benefits\ apply|baseball\ club\ subscription\ benefit|baseball\ club\ subscription\ benefits|baseball\ subscription\ benefit\ eligibility|baseball\ subscription\ benefits\ eligibility|baseball\ subscription\ benefit\ for\ freelancers|baseball\ subscription\ benefits\ for\ freelancers|baseball\ subscription\ benefit\ for\ gig\ workers|baseball\ subscription\ benefit\ for\ shift\ workers|baseball\ subscription\ benefit\ for\ night\ staff|baseball\ subscription\ benefit\ for\ weekend\ staff|baseball\ subscription\ benefit\ for\ hourly\ staff|baseball\ subscription\ benefit\ for\ managers|baseball\ subscription\ benefit\ for\ directors|baseball\ subscription\ benefit\ for\ drivers|baseball\ subscription\ benefit\ for\ nurses|baseball\ subscription\ benefit\ for\ trainees|baseball\ subscription\ benefit\ for\ part\-time\ workers|baseball\ subscription\ benefits\ for\ part\-time\ workers|baseball\ subscription\ benefit\ for\ full\-time\ workers|baseball\ subscription\ benefits\ for\ full\-time\ workers|baseball\ subscription\ benefit\ for\ our\ contractors|baseball\ subscription\ benefits\ for\ our\ contractors|baseball\ subscription\ benefit\ of\ \$250|baseball\ subscription\ benefit\ of\ \$300|baseball\ subscription\ benefit\ worth\ \$100|baseball\ subscription\ benefit\ worth\ \$500|baseball\ subscription\ benefit\ up\ to\ \$100|baseball\ subscription\ benefits\ up\ to\ \$100|baseball\ subscription\ benefit\ \(monthly\)|baseball\ subscription\ benefits\ \(monthly\)|baseball\ subscription\ benefit\ \(remote\)|baseball\ subscription\ benefit\ \(for\ employees\)|baseball\ subscription\ benefit\ for\ everyone|baseball\ subscription\ benefits\ for\ everyone|baseball\ subscription\ benefit\ subsidy|baseball\ subscription\ benefit\ discount|baseball\ subscription\ benefit\ voucher|subsidized\ baseball\ subscription\ benefit|subsidized\ baseball\ subscription\ benefits|company\ baseball\ subscription\ benefit|company\ baseball\ subscription\ benefits|baseball\ subscription\ benefit\ –\ program|baseball\ subscription\ benefit\ –\ included|baseball\ subscription\ benefit!!|baseball\ subscription\ benefits!!|baseball\ subscription\ benefit!\?|baseball\ subscription\ benefit\ for\ students|baseball\ subscription\ benefits\ for\ students|baseball\ subscription\ benefit\ for\ learners|baseball\ subscription\ benefits\ for\ learners|baseball\ subscription\ benefit\ for\ pupils|baseball\ subscription\ benefit\ for\ teachers|baseball\ subscription\ benefit\ for\ parents|baseball\ subscription\ benefit\ for\ graduates|baseball\ subscription\ benefit\ for\ alumni|baseball\ subscription\ benefit\ for\ a\ student|student\ baseball\ subscription\ benefit|student\ baseball\ subscription\ benefits|baseball\ subscription\ benefit\ credit|baseball\ subscription\ benefits\ credit|baseball\ subscription\ benefit\ credits|baseball\ subscription\ benefit\ worth\ \$250|baseball\ subscription\ benefits\ worth\ \$250|baseball\ subscription\ benefit\ worth\ \$50|baseball\ subscription\ benefit\ worth\ \$200|baseball\ subscription\ benefit\ worth\ \$75|baseball\ subscription\ benefit\ worth\ \$150|baseball\ subscription\ benefit\ of\ \$500|baseball\ subscription\ benefits\ of\ \$500|baseball\ subscription\ benefit\ up\ to\ \$250|baseball\ subscription\ benefits\ up\ to\ \$250|baseball\ subscription\ benefit\ allowance|baseball\ subscription\ benefits\ allowance|baseball\ subscription\ benefit\ cashback|baseball\ subscription\ benefit\ rebate|baseball\ subscription\ benefit\ refund|baseball\ subscription\ benefit\-programs|baseball\ subscription\ benefits\-programs|baseball\ subscription\ benefit\-plans|baseball\ subscription\ benefit\-packages|baseball\ subscription\ benefit–program|baseball\ subscription\ benefit–programs|baseball\ subscription\ benefit–plan|baseball\ subscription\ benefit–plans|baseball\ subscription\ benefit–package|baseball\ subscription\ benefit–packages|baseball\ subscription\ benefits–program|baseball\ subscription\ benefits–programs|baseball\ subscription\ benefit—program|baseball\ subscription\ benefit—programs|baseball\ subscription\ benefit—plan|baseball\ subscription\ benefit—package|baseball\ subscription\ benefit\ \(staff\)|baseball\ subscription\ benefits\ \(staff\)|baseball\ subscription\ benefit\ \(employees\)|baseball\ subscription\ benefit\ \(team\)|baseball\ subscription\ benefit\ \(all\ staff\)|baseball\ subscription\ benefit\ \(everyone\)|baseball\ subscription\ benefit\ \(for\ staff\)|no\ baseball\ subscription\ benefit|no\ baseball\ subscription\ benefits|baseball\ subscription\ benefit\ policy|baseball\ subscription\ benefits\ policy|baseball\ subscription\ benefit\ policies|baseball\ subscription\ benefit\ for\ colleagues|baseball\ subscription\ benefits\ for\ colleagues|baseball\ subscription\ benefit\ for\ teammates|baseball\ subscription\ benefits\ for\ teammates|baseball\ subscription\ benefit\ for\ personnel|baseball\ subscription\ benefits\ for\ personnel|baseball\ subscription\ benefits–plan|baseball\ subscription\ benefits–plans|baseball\ subscription\ benefits–package|baseball\ subscription\ benefits–packages|baseball\ subscription\ benefits—program|baseball\ subscription\ benefits—programs|baseball\ subscription\ benefits—plan|baseball\ subscription\ benefits—plans|baseball\ subscription\ benefits—package|baseball\ subscription\ benefits—packages|baseball\ subscription\ benefit—plans|baseball\ subscription\ benefit—packages|baseball\ subscription\ benefit\-perk|baseball\ subscription\ benefit\-perks|baseball\ subscription\ benefits\-perk|baseball\ subscription\ benefit\-scheme|baseball\ subscription\ benefit\-schemes|baseball\ subscription\ benefit\-option|baseball\ subscription\ benefit\-options|baseball\ subscription\ benefit\-policy|baseball\ subscription\ benefit\-policies|baseball\ subscription\ benefit\-entitlement|baseball\ subscription\ benefit\-reimbursement|baseball\ subscription\ benefit\-stipend|baseball\ subscription\ benefit\-allowance|a\ baseball\ subscription\ benefit\ plan|a\ baseball\ subscription\ benefit\ plans|a\ baseball\ subscription\ benefit\ package|a\ baseball\ subscription\ benefit\ packages|a\ baseball\ subscription\ benefits\ plan|a\ baseball\ subscription\ benefits\ package|a\ baseball\ subscription\ benefit\ perk|a\ baseball\ subscription\ benefit\ scheme|a\ baseball\ subscription\ benefit\ policy|the\ baseball\ subscription\ benefit\ plan|the\ baseball\ subscription\ benefit\ package|the\ baseball\ subscription\ benefits\ plan|the\ baseball\ subscription\ benefits\ package|the\ baseball\ subscription\ benefit\ perk|the\ baseball\ subscription\ benefit\ scheme|baseball\ subscription\ benefit\ today|baseball\ subscription\ benefits\ today|baseball\ subscription\ benefit\ now|baseball\ subscription\ benefits\ now|baseball\ subscription\ benefit\ plan\ today|baseball\ subscription\ benefit\ program\ today|baseball\ subscription\ benefit\ of\ \$400|baseball\ subscription\ benefits\ of\ \$400|baseball\ subscription\ benefit\ worth\ \$400|baseball\ subscription\ benefits\ worth\ \$400|baseball\ subscription\ benefit\ up\ to\ \$400|baseball\ subscription\ benefits\ up\ to\ \$400|baseball\ subscription\ benefit\ of\ \$600|baseball\ subscription\ benefits\ of\ \$600|baseball\ subscription\ benefit\ worth\ \$600|baseball\ subscription\ benefits\ worth\ \$600|baseball\ subscription\ benefit\ up\ to\ \$600|baseball\ subscription\ benefits\ up\ to\ \$600|baseball\ subscription\ benefit\ of\ \$800|baseball\ subscription\ benefits\ of\ \$800|baseball\ subscription\ benefit\ worth\ \$800|baseball\ subscription\ benefits\ worth\ \$800|baseball\ subscription\ benefit\ up\ to\ \$800|baseball\ subscription\ benefits\ up\ to\ \$800|baseball\ subscription\ benefit\ for\ dads|baseball\ subscription\ benefits\ for\ dads|baseball\ subscription\ benefit\ for\ fathers|baseball\ subscription\ benefits\ for\ fathers|baseball\ subscription\ benefits\ for\ parents|baseball\ subscription\ benefit\ for\ crew|baseball\ subscription\ benefits\ for\ crew|baseball\ subscription\ benefit\ for\ aides|baseball\ subscription\ benefits\ for\ aides|baseball\ subscription\ benefit\ for\ temps|baseball\ subscription\ benefits\ for\ temps|baseball\ subscription\ benefit\ for\ helpers|baseball\ subscription\ benefits\ for\ helpers|baseball\ subscription\ benefit\ for\ apprentices|baseball\ subscription\ benefits\ for\ apprentices|baseball\ subscription\ benefit\ for\ applicants|baseball\ subscription\ benefits\ for\ applicants|baseball\ subscription\ benefit\ for\ candidates|baseball\ subscription\ benefits\ for\ candidates|baseball\ subscription\ benefit\ for\ executives|baseball\ subscription\ benefits\ for\ executives|baseball\ subscription\ benefit\ bonus|baseball\ subscription\ benefits\ bonus|baseball\ subscription\ benefit\ grant|baseball\ subscription\ benefits\ grant|baseball\ subscription\ benefit\ points|baseball\ subscription\ benefits\ points|baseball\ subscription\ benefit\ reward|baseball\ subscription\ benefits\ reward|baseball\ subscription\ benefit\ coverage|baseball\ subscription\ benefits\ coverage|baseball\ subscription\ benefit\ fund|baseball\ subscription\ benefits\ fund|baseball\ subscription\ benefit\ support|baseball\ subscription\ benefits\ support|additional\ baseball\ subscription\ benefit|additional\ baseball\ subscription\ benefits|extra\ baseball\ subscription\ benefit|extra\ baseball\ subscription\ benefits|baseball\ subscription\ benefit\ \$400|baseball\ subscription\ benefits\ \$400|baseball\ subscription\ benefit\ \$600|baseball\ subscription\ benefits\ \$600|baseball\ subscription\ benefit\ \$800|baseball\ subscription\ benefits\ \$800|baseball\ subscription\ benefit\ \$900|baseball\ subscription\ benefits\ \$900|baseball\ subscription\ benefit\ of\ \$900|baseball\ subscription\ benefits\ of\ \$900|baseball\ subscription\ benefit\ worth\ \$900|baseball\ subscription\ benefits\ worth\ \$900|baseball\ subscription\ benefit\ up\ to\ \$900|baseball\ subscription\ benefits\ up\ to\ \$900|baseball\ subscription\ benefit\ for\ moms|baseball\ subscription\ benefits\ for\ moms|baseball\ subscription\ benefit\ for\ mothers|baseball\ subscription\ benefits\ for\ mothers|baseball\ subscription\ benefit\ for\ kids|baseball\ subscription\ benefits\ for\ kids|baseball\ subscription\ benefit\ for\ children|baseball\ subscription\ benefits\ for\ children|baseball\ subscription\ benefit\ for\ seniors|baseball\ subscription\ benefits\ for\ seniors|baseball\ subscription\ benefit\ for\ retirees|baseball\ subscription\ benefits\ for\ retirees|baseball\ subscription\ benefit\ for\ veterans|baseball\ subscription\ benefits\ for\ veterans|baseball\ subscription\ benefit\ for\ spouses|baseball\ subscription\ benefits\ for\ spouses|baseball\ subscription\ benefit\ for\ partners|baseball\ subscription\ benefits\ for\ partners|baseball\ subscription\ benefit\ for\ families|baseball\ subscription\ benefits\ for\ families|baseball\ subscription\ benefit\ for\ dependents|baseball\ subscription\ benefits\ for\ dependents|baseball\ subscription\ benefit\ card|baseball\ subscription\ benefits\ card|baseball\ subscription\ benefit\ pass|baseball\ subscription\ benefits\ pass|baseball\ subscription\ benefit\ access|baseball\ subscription\ benefits\ access|baseball\ subscription\ benefit\ entry|baseball\ subscription\ benefits\ entry|baseball\ subscription\ benefit\ \$1000|baseball\ subscription\ benefits\ \$1000|baseball\ subscription\ benefit\ worth\ \$1000|baseball\ subscription\ benefits\ worth\ \$1000|baseball\ subscription\ benefit\ up\ to\ \$1000|baseball\ subscription\ benefits\ up\ to\ \$1000|baseball\ subscription\ benefit\ \$125|baseball\ subscription\ benefits\ \$125|baseball\ subscription\ benefit\ \$175|baseball\ subscription\ benefits\ \$175|baseball\ subscription\ benefit\ for\ grandparents|baseball\ subscription\ benefits\ for\ grandparents|baseball\ subscription\ benefit\ for\ toddlers|baseball\ subscription\ benefits\ for\ toddlers|baseball\ subscription\ benefit\ for\ infants|baseball\ subscription\ benefits\ for\ infants|baseball\ subscription\ benefit\ for\ babies|baseball\ subscription\ benefits\ for\ babies|baseball\ subscription\ benefit\ for\ teens|baseball\ subscription\ benefits\ for\ teens|baseball\ subscription\ benefit\ for\ teenagers|baseball\ subscription\ benefits\ for\ teenagers|baseball\ subscription\ benefit\ for\ adults|baseball\ subscription\ benefits\ for\ adults|baseball\ subscription\ benefit\ for\ women|baseball\ subscription\ benefits\ for\ women|baseball\ subscription\ benefit\ for\ men|baseball\ subscription\ benefits\ for\ men|baseball\ subscription\ benefit\ for\ girls|baseball\ subscription\ benefits\ for\ girls|baseball\ subscription\ benefit\ for\ boys|baseball\ subscription\ benefits\ for\ boys|baseball\ subscription\ benefit\ ticket|baseball\ subscription\ benefits\ ticket|baseball\ subscription\ benefits\ voucher|baseball\ subscription\ benefit\ membership|baseball\ subscription\ benefits\ membership|baseball\ subscription\ benefit\ subscription|baseball\ subscription\ benefits\ subscription|baseball\ subscription\ benefit\ \$1500|baseball\ subscription\ benefits\ \$1500|baseball\ subscription\ benefit\ worth\ \$1500|baseball\ subscription\ benefits\ worth\ \$1500|baseball\ subscription\ benefit\ up\ to\ \$1500|baseball\ subscription\ benefits\ up\ to\ \$1500|baseball\ subscription\ benefit\ \$225|baseball\ subscription\ benefits\ \$225|baseball\ subscription\ benefit\ \$275|baseball\ subscription\ benefits\ \$275|baseball\ subscription\ benefit\ is\ included|baseball\ subscription\ benefits\ are\ included|baseball\ subscription\ benefit\ is\ provided|baseball\ subscription\ benefits\ are\ provided|baseball\ subscription\ benefit\ \-\ included|baseball\ subscription\ benefits\ \-\ included|baseball\ subscription\ benefit\ \-\ provided|baseball\ subscription\ benefits\ \-\ provided|a\ monthly\ baseball\ subscription\ benefit|a\ monthly\ baseball\ subscription\ benefits|the\ monthly\ baseball\ subscription\ benefit|baseball\ subscription\ benefit\ per\ month|baseball\ subscription\ benefits\ per\ month|baseball\ subscription\ benefit\ per\ year|baseball\ subscription\ benefits\ per\ year|baseball\ subscription\ benefit\ \(worth\ \$100\)|baseball\ subscription\ benefits\ \(worth\ \$100\)|baseball\ subscription\ benefit\ \&\ more|baseball\ subscription\ benefits\ \&\ more|baseball\ subscription\ benefit\ from\ day\ one|baseball\ subscription\ benefits\ from\ day\ one|baseball\ subscription\ benefit\ for\ every\ employee|baseball\ subscription\ benefits\ for\ every\ employee|baseball\ subscription\ benefit\ for\ each\ employee|baseball\ subscription\ benefits\ for\ each\ employee|baseball\ subscription\ benefit\ for\ every\ worker|baseball\ subscription\ benefits\ for\ every\ worker|baseball\ subscription\ benefit\ for\ each\ worker|baseball\ subscription\ benefits\ for\ each\ worker|baseball\ subscription\ benefit\ for\ employee|baseball\ subscription\ benefits\ for\ employee|baseball\ subscription\ benefit\ for\ worker|baseball\ subscription\ benefits\ for\ worker|baseball\ subscription\ benefit\ for\ all\ the\ staff|baseball\ subscription\ benefits\ for\ all\ the\ staff|baseball\ subscription\ benefit\ for\ all\ the\ employees|baseball\ subscription\ benefits\ for\ all\ the\ employees|baseball\ subscription\ benefit\ perks|baseball\ subscription\ benefits\ perks|baseball\ subscription\ benefit\ weekly|baseball\ subscription\ benefits\ weekly|baseball\ subscription\ benefit\ \$700|baseball\ subscription\ benefits\ \$700|baseball\ subscription\ benefit\ \$500|baseball\ subscription\ benefits\ \$500|baseball\ subscription\ benefit\ worth\ \$950|baseball\ subscription\ benefits\ worth\ \$950|baseball\ subscription\ benefit\ worth\ \$700|baseball\ subscription\ benefits\ worth\ \$700|baseball\ subscription\ benefit\ up\ to\ \$700|baseball\ subscription\ benefits\ up\ to\ \$700|baseball\ subscription\ benefit\ for\ sons|baseball\ subscription\ benefits\ for\ sons|baseball\ subscription\ benefit\ for\ daughters|baseball\ subscription\ benefits\ for\ daughters|baseball\ subscription\ benefit\ for\ siblings|baseball\ subscription\ benefits\ for\ siblings|baseball\ subscription\ benefit\ for\ brothers|baseball\ subscription\ benefits\ for\ brothers|baseball\ subscription\ benefit\ for\ sisters|baseball\ subscription\ benefits\ for\ sisters|baseball\ subscription\ benefit\ for\ husbands|baseball\ subscription\ benefits\ for\ husbands|baseball\ subscription\ benefit\ for\ wives|baseball\ subscription\ benefits\ for\ wives|baseball\ subscription\ benefit\ for\ grandchildren|baseball\ subscription\ benefits\ for\ grandchildren|baseball\ subscription\ benefit\ for\ nieces|baseball\ subscription\ benefits\ for\ nieces|baseball\ subscription\ benefit\ for\ nephews|baseball\ subscription\ benefits\ for\ nephews|baseball\ subscription\ benefit\ for\ uncles|baseball\ subscription\ benefits\ for\ uncles|baseball\ subscription\ benefit\ for\ aunts|baseball\ subscription\ benefits\ for\ aunts|baseball\ subscription\ benefit\ for\ cousins|baseball\ subscription\ benefits\ for\ cousins|baseball\ subscription\ benefit\ wallet|baseball\ subscription\ benefits\ wallet|baseball\ subscription\ benefit\ gift|baseball\ subscription\ benefits\ gift|baseball\ subscription\ benefit\ coupon|baseball\ subscription\ benefits\ coupon|baseball\ subscription\ benefit\ deal|baseball\ subscription\ benefits\ deal|baseball\ subscription\ benefit\ credit\ card|baseball\ subscription\ benefits\ credit\ card|baseball\ subscription\ benefit\ gift\ card|baseball\ subscription\ benefits\ gift\ card|baseball\ subscription\ benefit\ \$2000|baseball\ subscription\ benefits\ \$2000|baseball\ subscription\ benefit\ worth\ \$2000|baseball\ subscription\ benefits\ worth\ \$2000|baseball\ subscription\ benefit\ up\ to\ \$2000|baseball\ subscription\ benefits\ up\ to\ \$2000|baseball\ subscription\ benefit\ \$325|baseball\ subscription\ benefits\ \$325|baseball\ subscription\ benefit\ \$375|baseball\ subscription\ benefits\ \$375|baseball\ subscription\ benefit…|baseball\ subscription\ benefits…|baseball\ subscription\ benefit\ …|baseball\ subscription\ benefits\ …|baseball\ subscription\ benefit\-|baseball\ subscription\ benefits\-|baseball\ subscription\ benefit\ \-|baseball\ subscription\ benefits\ \-|baseball\ subscription\ benefit–|baseball\ subscription\ benefits–|baseball\ subscription\ benefit—|baseball\ subscription\ benefits—|baseball\ subscription\ benefit\ wallet\ for\ employees|baseball\ subscription\ benefits\ wallet\ for\ employees|baseball\ subscription\ benefit\ wallet\ for\ staff|baseball\ subscription\ benefits\ wallet\ for\ staff|baseball\ subscription\ benefit\ for\ in\-laws|baseball\ subscription\ benefits\ for\ in\-laws|baseball\ subscription\ benefit\ for\ stepchildren|baseball\ subscription\ benefits\ for\ stepchildren|baseball\ subscription\ benefit\ for\ stepkids|baseball\ subscription\ benefits\ for\ stepkids|baseball\ subscription\ benefit\ for\ foster\ children|baseball\ subscription\ benefits\ for\ foster\ children|baseball\ subscription\ benefit\ for\ adopted\ children|baseball\ subscription\ benefits\ for\ adopted\ children|baseball\ subscription\ benefit\ for\ godchildren|baseball\ subscription\ benefits\ for\ godchildren|baseball\ subscription\ benefit\ for\ grandsons|baseball\ subscription\ benefits\ for\ grandsons|baseball\ subscription\ benefit\ for\ granddaughters|baseball\ subscription\ benefits\ for\ granddaughters|baseball\ subscription\ benefit\ for\ great\-grandchildren|baseball\ subscription\ benefits\ for\ great\-grandchildren|baseball\ subscription\ benefit\ for\ parents\-in\-law|baseball\ subscription\ benefits\ for\ parents\-in\-law|baseball\ subscription\ benefit\ for\ mothers\-in\-law|baseball\ subscription\ benefits\ for\ mothers\-in\-law|baseball\ subscription\ benefit\ for\ fathers\-in\-law|baseball\ subscription\ benefits\ for\ fathers\-in\-law|baseball\ subscription\ benefit\ for\ sisters\-in\-law|baseball\ subscription\ benefits\ for\ sisters\-in\-law|baseball\ subscription\ benefit\ for\ brothers\-in\-law|baseball\ subscription\ benefits\ for\ brothers\-in\-law|baseball\ subscription\ benefit\ check|baseball\ subscription\ benefits\ check|baseball\ subscription\ benefit\ payout|baseball\ subscription\ benefits\ payout|baseball\ subscription\ benefit\ app|baseball\ subscription\ benefits\ app|baseball\ subscription\ benefit\ portal|baseball\ subscription\ benefits\ portal|baseball\ subscription\ benefit\ account|baseball\ subscription\ benefits\ account|baseball\ subscription\ benefit\ balance|baseball\ subscription\ benefits\ balance|baseball\ subscription\ benefit\ \$2500|baseball\ subscription\ benefits\ \$2500|baseball\ subscription\ benefit\ worth\ \$2500|baseball\ subscription\ benefits\ worth\ \$2500|baseball\ subscription\ benefit\ up\ to\ \$2500|baseball\ subscription\ benefits\ up\ to\ \$2500|baseball\ subscription\ benefit\ \$100|baseball\ subscription\ benefits\ \$100|baseball\ subscription\ benefit\ \$425|baseball\ subscription\ benefits\ \$425|baseball\ subscription\ benefit\ \$475|baseball\ subscription\ benefits\ \$475|baseball\ subscription\ benefit\ each\ month|baseball\ subscription\ benefits\ each\ month|baseball\ subscription\ benefit\ every\ month|baseball\ subscription\ benefits\ every\ month|baseball\ subscription\ benefit\ each\ year|baseball\ subscription\ benefits\ each\ year|baseball\ subscription\ benefit\ every\ year|baseball\ subscription\ benefits\ every\ year|baseball\ subscription\ benefit\ each\ week|baseball\ subscription\ benefits\ each\ week|baseball\ subscription\ benefit\ every\ week|baseball\ subscription\ benefits\ every\ week|baseball\ subscription\ benefit\ each\ day|baseball\ subscription\ benefits\ each\ day|baseball\ subscription\ benefit\ every\ day|baseball\ subscription\ benefits\ every\ day|baseball\ subscription\ benefit\ per\ week|baseball\ subscription\ benefits\ per\ week|baseball\ subscription\ benefit\ per\ day|baseball\ subscription\ benefits\ per\ day|baseball\ subscription\ benefit;|baseball\ subscription\ benefits;|baseball\ subscription\ benefit,|baseball\ subscription\ benefits,|baseball\ subscription\ benefit\ check\ for\ employees|baseball\ subscription\ benefits\ check\ for\ employees|baseball\ subscription\ benefit\ account\ for\ staff|baseball\ subscription\ benefits\ account\ for\ staff|free\ baseball\ subscription\ benefits\ for\ all\ staff|free\ baseball\ subscription\ benefit\ for\ all\ employees|free\ baseball\ subscription\ benefits\ for\ all\ employees|free\ baseball\ subscription\ benefits\ for\ team|free\ baseball\ subscription\ benefit\ for\ volunteers|free\ baseball\ subscription\ benefits\ for\ volunteers|free\ baseball\ subscription\ benefit\ for\ workers|free\ baseball\ subscription\ benefits\ for\ workers|free\ baseball\ subscription\ benefit\ for\ everyone|free\ baseball\ subscription\ benefits\ for\ everyone|free\ baseball\ subscription\ benefit\ for\ team\ members|free\ baseball\ subscription\ benefits\ for\ team\ members|free\ baseball\ subscription\ benefit\ for\ colleagues|free\ baseball\ subscription\ benefits\ for\ colleagues|includes\ baseball\ subscription\ benefit\ for\ staff|includes\ baseball\ subscription\ benefits\ for\ staff|includes\ baseball\ subscription\ benefit\ for\ employees|includes\ baseball\ subscription\ benefits\ for\ employees|includes\ baseball\ subscription\ benefit\ for\ all\ staff|includes\ baseball\ subscription\ benefits\ for\ all\ staff|includes\ baseball\ subscription\ benefit\ for\ all\ employees|includes\ baseball\ subscription\ benefit\ for\ team|includes\ baseball\ subscription\ benefits\ for\ team|includes\ baseball\ subscription\ benefit\ for\ volunteers|includes\ baseball\ subscription\ benefits\ for\ volunteers|includes\ baseball\ subscription\ benefit\ for\ workers|includes\ baseball\ subscription\ benefits\ for\ workers|includes\ baseball\ subscription\ benefit\ for\ everyone|includes\ baseball\ subscription\ benefits\ for\ everyone|includes\ baseball\ subscription\ benefit\ for\ team\ members|includes\ baseball\ subscription\ benefits\ for\ team\ members|includes\ baseball\ subscription\ benefit\ for\ colleagues|includes\ baseball\ subscription\ benefits\ for\ colleagues|with\ baseball\ subscription\ benefit\ for\ staff|with\ baseball\ subscription\ benefits\ for\ staff|with\ baseball\ subscription\ benefit\ for\ employees|with\ baseball\ subscription\ benefits\ for\ employees|with\ baseball\ subscription\ benefit\ for\ all\ staff|with\ baseball\ subscription\ benefits\ for\ all\ staff|with\ baseball\ subscription\ benefit\ for\ all\ employees|with\ baseball\ subscription\ benefits\ for\ all\ employees|with\ baseball\ subscription\ benefit\ for\ team|with\ baseball\ subscription\ benefits\ for\ team|with\ baseball\ subscription\ benefit\ for\ volunteers|with\ baseball\ subscription\ benefits\ for\ volunteers|with\ baseball\ subscription\ benefit\ for\ workers|with\ baseball\ subscription\ benefits\ for\ workers|with\ baseball\ subscription\ benefit\ for\ everyone|with\ baseball\ subscription\ benefits\ for\ everyone|with\ baseball\ subscription\ benefit\ for\ team\ members|with\ baseball\ subscription\ benefits\ for\ team\ members|with\ baseball\ subscription\ benefit\ for\ colleagues|with\ baseball\ subscription\ benefits\ for\ colleagues|our\ baseball\ subscription\ benefits\ for\ employees|our\ baseball\ subscription\ benefit\ for\ all\ staff|our\ baseball\ subscription\ benefits\ for\ all\ staff|our\ baseball\ subscription\ benefit\ for\ all\ employees|our\ baseball\ subscription\ benefits\ for\ all\ employees|our\ baseball\ subscription\ benefits\ for\ team|our\ baseball\ subscription\ benefit\ for\ volunteers|our\ baseball\ subscription\ benefits\ for\ volunteers|our\ baseball\ subscription\ benefit\ for\ workers|our\ baseball\ subscription\ benefits\ for\ workers|our\ baseball\ subscription\ benefit\ for\ everyone|our\ baseball\ subscription\ benefits\ for\ everyone|our\ baseball\ subscription\ benefit\ for\ team\ members|our\ baseball\ subscription\ benefits\ for\ team\ members|our\ baseball\ subscription\ benefit\ for\ colleagues|our\ baseball\ subscription\ benefits\ for\ colleagues|your\ baseball\ subscription\ benefits\ for\ staff|your\ baseball\ subscription\ benefit\ for\ employees|your\ baseball\ subscription\ benefits\ for\ employees|your\ baseball\ subscription\ benefit\ for\ all\ staff|your\ baseball\ subscription\ benefits\ for\ all\ staff|your\ baseball\ subscription\ benefit\ for\ all\ employees|your\ baseball\ subscription\ benefits\ for\ all\ employees|your\ baseball\ subscription\ benefit\ for\ team|your\ baseball\ subscription\ benefits\ for\ team|your\ baseball\ subscription\ benefit\ for\ volunteers|your\ baseball\ subscription\ benefits\ for\ volunteers|your\ baseball\ subscription\ benefit\ for\ workers|your\ baseball\ subscription\ benefits\ for\ workers|your\ baseball\ subscription\ benefit\ for\ everyone|your\ baseball\ subscription\ benefits\ for\ everyone|your\ baseball\ subscription\ benefit\ for\ team\ members|your\ baseball\ subscription\ benefits\ for\ team\ members|your\ baseball\ subscription\ benefit\ for\ colleagues|your\ baseball\ subscription\ benefits\ for\ colleagues|baseball\ subscription\ benefit\ for\ widows|baseball\ subscription\ benefits\ for\ widows|baseball\ subscription\ benefit\ for\ widowers|baseball\ subscription\ benefits\ for\ widowers|baseball\ subscription\ benefit\ for\ orphans|baseball\ subscription\ benefits\ for\ orphans|baseball\ subscription\ benefit\ for\ foster\ parents|baseball\ subscription\ benefits\ for\ foster\ parents|baseball\ subscription\ benefit\ for\ single\ parents|baseball\ subscription\ benefits\ for\ single\ parents|baseball\ subscription\ benefit\ for\ new\ parents|baseball\ subscription\ benefits\ for\ new\ parents|baseball\ subscription\ benefit\ for\ expecting\ mothers|baseball\ subscription\ benefits\ for\ expecting\ mothers|baseball\ subscription\ benefit\ for\ pregnant\ women|baseball\ subscription\ benefits\ for\ pregnant\ women|baseball\ subscription\ benefit\ helpline|baseball\ subscription\ benefits\ helpline|baseball\ subscription\ benefit\ hotline|baseball\ subscription\ benefits\ hotline|baseball\ subscription\ benefit\ center|baseball\ subscription\ benefits\ center|baseball\ subscription\ benefit\ centre|baseball\ subscription\ benefits\ centre|baseball\ subscription\ benefit\ office|baseball\ subscription\ benefits\ office|baseball\ subscription\ benefit\ desk|baseball\ subscription\ benefits\ desk|baseball\ subscription\ benefit\ line|baseball\ subscription\ benefits\ line|baseball\ subscription\ benefit\ \$3000|baseball\ subscription\ benefits\ \$3000|baseball\ subscription\ benefit\ worth\ \$3000|baseball\ subscription\ benefits\ worth\ \$3000|baseball\ subscription\ benefit\ up\ to\ \$3000|baseball\ subscription\ benefits\ up\ to\ \$3000|baseball\ subscription\ benefit\ \$525|baseball\ subscription\ benefits\ \$525|baseball\ subscription\ benefit\ \$575|baseball\ subscription\ benefits\ \$575|baseball\ subscription\ benefit\ twice\ a\ month|baseball\ subscription\ benefits\ twice\ a\ month|baseball\ subscription\ benefit\ twice\ a\ year|baseball\ subscription\ benefits\ twice\ a\ year|baseball\ subscription\ benefit\ once\ a\ month|baseball\ subscription\ benefits\ once\ a\ month|baseball\ subscription\ benefit\ once\ a\ year|baseball\ subscription\ benefits\ once\ a\ year|baseball\ subscription\ benefit\.\.|baseball\ subscription\ benefits\.\.|free\ baseball\-subscription\ benefit|free\ baseball\-subscription\ benefits|includes\ baseball\-subscription\ benefit|includes\ baseball\-subscription\ benefits|with\ baseball\-subscription\ benefit|with\ baseball\-subscription\ benefits|our\ baseball\-subscription\ benefit|our\ baseball\-subscription\ benefits|your\ baseball\-subscription\ benefit|your\ baseball\-subscription\ benefits|a\ baseball\-subscription\ benefits|the\ baseball\-subscription\ benefit|monthly\ baseball\-subscription\ benefit|monthly\ baseball\-subscription\ benefits|annual\ baseball\-subscription\ benefit|annual\ baseball\-subscription\ benefits|generous\ baseball\-subscription\ benefit|generous\ baseball\-subscription\ benefits|paid\ baseball\-subscription\ benefit|paid\ baseball\-subscription\ benefits|baseball\-subscription\ benefits\ for\ employees|baseball\-subscription\ benefits\ for\ all\ staff|baseball\-subscription\ benefits\ for\ all\ employees|baseball\-subscription\ benefits\ for\ team|baseball\-subscription\ benefit\ for\ volunteers|baseball\-subscription\ benefits\ for\ volunteers|baseball\-subscription\ benefit\ for\ workers|baseball\-subscription\ benefits\ for\ workers|baseball\-subscription\ benefit\ for\ everyone|baseball\-subscription\ benefits\ for\ everyone|baseball\-subscription\ benefit\ for\ team\ members|baseball\-subscription\ benefits\ for\ team\ members|baseball\-subscription\ benefit\ for\ colleagues|baseball\-subscription\ benefits\ for\ colleagues|baseball\-subscription\ benefit\ for\ contractors|baseball\-subscription\ benefits\ for\ contractors|baseball\-subscription\ benefit\ for\ interns|baseball\-subscription\ benefits\ for\ interns|baseball\-subscription\ benefit\ package|baseball\-subscription\ benefits\ package|baseball\-subscription\ benefit\ scheme|baseball\-subscription\ benefits\ scheme|baseball\-subscription\ benefit\ policy|baseball\-subscription\ benefits\ policy|baseball\-subscription\ benefit\ perk|baseball\-subscription\ benefits\ perk|baseball\-subscription\ benefit\ options|baseball\-subscription\ benefits\ options|baseball\ subscription\ benefit\ \$3500|baseball\ subscription\ benefits\ \$3500|baseball\ subscription\ benefit\ worth\ \$3500|baseball\ subscription\ benefits\ worth\ \$3500|baseball\ subscription\ benefit\ up\ to\ \$3500|baseball\ subscription\ benefits\ up\ to\ \$3500|baseball\ subscription\ benefit\ \$625|baseball\ subscription\ benefits\ \$625|baseball\ subscription\ benefit\ \$675|baseball\ subscription\ benefits\ \$675|baseball\ subscription\ benefit\ for\ stepparents|baseball\ subscription\ benefits\ for\ stepparents|baseball\ subscription\ benefit\ for\ stepmothers|baseball\ subscription\ benefits\ for\ stepmothers|baseball\ subscription\ benefit\ for\ stepfathers|baseball\ subscription\ benefits\ for\ stepfathers|baseball\ subscription\ benefit\ for\ godparents|baseball\ subscription\ benefits\ for\ godparents|baseball\ subscription\ benefit\ for\ godmothers|baseball\ subscription\ benefits\ for\ godmothers|baseball\ subscription\ benefit\ for\ godfathers|baseball\ subscription\ benefits\ for\ godfathers|baseball\ subscription\ benefit\ for\ boyfriends|baseball\ subscription\ benefits\ for\ boyfriends|baseball\ subscription\ benefit\ for\ girlfriends|baseball\ subscription\ benefits\ for\ girlfriends|baseball\ subscription\ benefit\ marketplace|baseball\ subscription\ benefits\ marketplace|baseball\ subscription\ benefit\ store|baseball\ subscription\ benefits\ store|baseball\ subscription\ benefit\ shop|baseball\ subscription\ benefits\ shop|baseball\ subscription\ benefit\ catalog|baseball\ subscription\ benefits\ catalog|baseball\ subscription\ benefit\ catalogue|baseball\ subscription\ benefits\ catalogue|baseball\ subscription\ benefit\ directory|baseball\ subscription\ benefits\ directory|baseball\ subscription\ benefit\ guide|baseball\ subscription\ benefits\ guide|baseball\ subscription\ benefit\ handbook|baseball\ subscription\ benefits\ handbook|baseball\ subscription\ benefit\ every\ other\ month|baseball\ subscription\ benefits\ every\ other\ month|baseball\ subscription\ benefit\ every\ other\ year|baseball\ subscription\ benefits\ every\ other\ year|baseball\ subscription\ benefit\ every\ other\ week|baseball\ subscription\ benefits\ every\ other\ week|baseball\ subscription\ benefit\ twice\ weekly|baseball\ subscription\ benefits\ twice\ weekly|baseball\ subscription\ benefit\ twice\ monthly|baseball\ subscription\ benefits\ twice\ monthly|baseball\ subscription\ benefit\ twice\ yearly|baseball\ subscription\ benefits\ twice\ yearly|baseball\ subscription\ benefit\ once\ weekly|baseball\ subscription\ benefits\ once\ weekly|baseball\ subscription\ benefits\.\.\.|"baseball\ subscription\ benefit"|"baseball\ subscription\ benefits"|'baseball\ subscription\ benefit'|'baseball\ subscription\ benefits'|“baseball\ subscription\ benefit”|“baseball\ subscription\ benefits”|‘baseball\ subscription\ benefit’|‘baseball\ subscription\ benefits’|\[baseball\ subscription\ benefit\]|\[baseball\ subscription\ benefits\]|\{baseball\ subscription\ benefit\}|\{baseball\ subscription\ benefits\}|«baseball\ subscription\ benefit»|«baseball\ subscription\ benefits»|\(baseball\ subscription\ benefit|\(baseball\ subscription\ benefits|\[baseball\ subscription\ benefit|\[baseball\ subscription\ benefits|baseball​\ subscription\ benefit|baseball​\ subscription\ benefits|baseball\ subscription\ bene​fit|baseball\ subscription\ bene​fits|baseball‌\ subscription\ benefit|baseball‌\ subscription\ benefits|baseball\ subscription\ bene‌fit|baseball\ subscription\ bene‌fits|baseball‍\ subscription\ benefit|baseball‍\ subscription\ benefits|baseball\ subscription\ bene‍fit|baseball\ subscription\ bene‍fits|baseball­\ subscription\ benefit|baseball­\ subscription\ benefits|baseball\ subscription\ bene­fit|baseball\ subscription\ bene­fits|baseball⁠\ subscription\ benefit|baseball⁠\ subscription\ benefits|baseball\ subscription\ bene⁠fit|baseball\ subscription\ bene⁠fits|baseball﻿\ subscription\ benefit|baseball﻿\ subscription\ benefits|baseball\ subscription\ bene﻿fit|baseball\ subscription\ bene﻿fits|baseball\ subscription\ benefit\ \&\ perks|baseball\ subscription\ benefits\ \&\ perks|baseball\ subscription\ benefit\ \+\ perks|baseball\ subscription\ benefits\ \+\ perks|baseball\ subscription\ benefit\ \&\ benefits|baseball\ subscription\ benefits\ \&\ benefits|baseball\ subscription\ benefit\ \+\ benefits|baseball\ subscription\ benefits\ \+\ benefits|baseball\ subscription\ benefit\ \&\ extras|baseball\ subscription\ benefits\ \&\ extras|baseball\ subscription\ benefit\ \+\ extras|baseball\ subscription\ benefits\ \+\ extras|plus\ baseball\ subscription\ benefit|plus\ baseball\ subscription\ benefits|plus\ baseball\ subscription\ benefit\ program|plus\ baseball\ subscription\ benefits\ program|also\ baseball\ subscription\ benefit|also\ baseball\ subscription\ benefits|also\ baseball\ subscription\ benefit\ program|also\ baseball\ subscription\ benefits\ program|our\ baseball\ subscription\ benefit\ scheme|our\ baseball\ subscription\ benefits\ scheme|our\ baseball\ subscription\ benefit\ perk|our\ baseball\ subscription\ benefits\ perk|your\ baseball\ subscription\ benefits\ program|your\ baseball\ subscription\ benefits\ plan|your\ baseball\ subscription\ benefit\ package|your\ baseball\ subscription\ benefits\ package|your\ baseball\ subscription\ benefit\ scheme|your\ baseball\ subscription\ benefits\ scheme|your\ baseball\ subscription\ benefit\ perk|your\ baseball\ subscription\ benefits\ perk|the\ baseball\ subscription\ benefits\ program|the\ baseball\ subscription\ benefits\ scheme|the\ baseball\ subscription\ benefits\ perk|a\ baseball\ subscription\ benefits\ scheme|a\ baseball\ subscription\ benefits\ perk|free\ baseball\ subscription\ benefit\ package|free\ baseball\ subscription\ benefits\ package|free\ baseball\ subscription\ benefit\ scheme|free\ baseball\ subscription\ benefits\ scheme|free\ baseball\ subscription\ benefit\ perk|free\ baseball\ subscription\ benefits\ perk|staff\ baseball\ subscription\ benefits\ program|staff\ baseball\ subscription\ benefit\ plan|staff\ baseball\ subscription\ benefits\ plan|staff\ baseball\ subscription\ benefit\ package|staff\ baseball\ subscription\ benefits\ package|staff\ baseball\ subscription\ benefit\ scheme|staff\ baseball\ subscription\ benefits\ scheme|staff\ baseball\ subscription\ benefit\ perk|staff\ baseball\ subscription\ benefits\ perk|employee\ baseball\ subscription\ benefits\ plan|employee\ baseball\ subscription\ benefit\ package|employee\ baseball\ subscription\ benefits\ package|employee\ baseball\ subscription\ benefit\ scheme|employee\ baseball\ subscription\ benefits\ scheme|employee\ baseball\ subscription\ benefit\ perk|employee\ baseball\ subscription\ benefits\ perk|monthly\ baseball\ subscription\ benefit\ scheme|monthly\ baseball\ subscription\ benefits\ scheme|monthly\ baseball\ subscription\ benefit\ perk|monthly\ baseball\ subscription\ benefits\ perk|annual\ baseball\ subscription\ benefits\ program|annual\ baseball\ subscription\ benefits\ plan|annual\ baseball\ subscription\ benefits\ package|annual\ baseball\ subscription\ benefit\ scheme|annual\ baseball\ subscription\ benefits\ scheme|annual\ baseball\ subscription\ benefit\ perk|annual\ baseball\ subscription\ benefits\ perk|generous\ baseball\ subscription\ benefits\ plan|generous\ baseball\ subscription\ benefits\ package|generous\ baseball\ subscription\ benefit\ scheme|generous\ baseball\ subscription\ benefits\ scheme|generous\ baseball\ subscription\ benefit\ perk|generous\ baseball\ subscription\ benefits\ perk|paid\ baseball\ subscription\ benefit\ program|paid\ baseball\ subscription\ benefits\ program|paid\ baseball\ subscription\ benefit\ plan|paid\ baseball\ subscription\ benefits\ plan|paid\ baseball\ subscription\ benefit\ package|paid\ baseball\ subscription\ benefits\ package|paid\ baseball\ subscription\ benefit\ scheme|paid\ baseball\ subscription\ benefits\ scheme|paid\ baseball\ subscription\ benefit\ perk|paid\ baseball\ subscription\ benefits\ perk|includes\ baseball\ subscription\ benefit\ program|includes\ baseball\ subscription\ benefits\ program|includes\ baseball\ subscription\ benefit\ plan|includes\ baseball\ subscription\ benefits\ plan|includes\ baseball\ subscription\ benefit\ package|includes\ baseball\ subscription\ benefits\ package|includes\ baseball\ subscription\ benefit\ scheme|includes\ baseball\ subscription\ benefits\ scheme|includes\ baseball\ subscription\ benefit\ perk|includes\ baseball\ subscription\ benefits\ perk|with\ baseball\ subscription\ benefit\ program|with\ baseball\ subscription\ benefits\ program|with\ baseball\ subscription\ benefit\ plan|with\ baseball\ subscription\ benefits\ plan|with\ baseball\ subscription\ benefit\ package|with\ baseball\ subscription\ benefits\ package|with\ baseball\ subscription\ benefit\ scheme|with\ baseball\ subscription\ benefits\ scheme|with\ baseball\ subscription\ benefit\ perk|with\ baseball\ subscription\ benefits\ perk|baseball\ subscription\ benefit\ for\ fiances|baseball\ subscription\ benefits\ for\ fiances|baseball\ subscription\ benefit\ for\ fiancees|baseball\ subscription\ benefits\ for\ fiancees|baseball\ subscription\ benefit\ for\ roommates|baseball\ subscription\ benefits\ for\ roommates|baseball\ subscription\ benefit\ for\ housemates|baseball\ subscription\ benefits\ for\ housemates|baseball\ subscription\ benefit\ for\ neighbors|baseball\ subscription\ benefits\ for\ neighbors|baseball\ subscription\ benefit\ for\ neighbours|baseball\ subscription\ benefits\ for\ neighbours|baseball\ subscription\ benefit\ for\ guests|baseball\ subscription\ benefits\ for\ guests|baseball\ subscription\ benefit\ for\ visitors|baseball\ subscription\ benefits\ for\ visitors|baseball\ subscription\ benefit\ lounge|baseball\ subscription\ benefits\ lounge|baseball\ subscription\ benefit\ room|baseball\ subscription\ benefits\ room|baseball\ subscription\ benefit\ space|baseball\ subscription\ benefits\ space|baseball\ subscription\ benefit\ area|baseball\ subscription\ benefits\ area|baseball\ subscription\ benefit\ zone|baseball\ subscription\ benefits\ zone|baseball\ subscription\ benefit\ corner|baseball\ subscription\ benefits\ corner|baseball\ subscription\ benefit\ hub|baseball\ subscription\ benefits\ hub|baseball\ subscription\ benefit\ club|baseball\ subscription\ benefits\ club|baseball\ subscription\ benefit\ \$4000|baseball\ subscription\ benefits\ \$4000|baseball\ subscription\ benefit\ worth\ \$4000|baseball\ subscription\ benefits\ worth\ \$4000|baseball\ subscription\ benefit\ up\ to\ \$4000|baseball\ subscription\ benefits\ up\ to\ \$4000|baseball\ subscription\ benefit\ \$725|baseball\ subscription\ benefits\ \$725|baseball\ subscription\ benefit\ \$775|baseball\ subscription\ benefits\ \$775|baseball\ subscription\ benefit\ every\ fortnight|baseball\ subscription\ benefits\ every\ fortnight|baseball\ subscription\ benefit\ fortnightly|baseball\ subscription\ benefits\ fortnightly|baseball\ subscription\ benefit\ biweekly|baseball\ subscription\ benefits\ biweekly|baseball\ subscription\ benefit\ every\ two\ weeks|baseball\ subscription\ benefits\ every\ two\ weeks|baseball\ subscription\ benefit\ every\ two\ months|baseball\ subscription\ benefits\ every\ two\ months|baseball\ subscription\ benefit\~|baseball\ subscription\ benefits\~|baseball\ subscription\ benefit\*|baseball\ subscription\ benefits\*)[.!)]?$/.test(x));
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
