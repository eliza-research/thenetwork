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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:hustle\ pass\ benefit|hustle\ pass\ benefit\ program|hustle\ pass\ provided\ benefit|hustle\ pass\ allowance\ benefit|hustle\ pass\ stipend\ benefit|hustle\ pass\ coverage\ benefit|hustle\ pass\ perk\ benefit\ program|hustle\ pass\ access\ benefit\ program|hustle\ pass\ benefit\ provided|employee\ hustle\ pass\ benefit|hustle\ pass\ benefit\ program\ provided|hustle\ pass\ benefits|hustle\ pass\ benefit\ included|hustle\ pass\ benefit\ package|includes\ hustle\ pass\ benefit|free\ hustle\ pass\ benefit|hustle\ pass\ benefit\-program|hustle\-pass\ benefit\-program|hustle\ pass\ benefit\ plan|hustle\ pass\ benefit\ offered|hustle\ pass\ benefits\ program|hustle\ pass\-benefit|hustle\-pass\ benefit|hustle\-pass\-benefit|hustle\ pass\-benefit\ program|hustle\ pass\ benefits\ package|employee\ hustle\ pass\ benefits|hustle\ pass\ benefits\ included|hustle\-pass\ benefits|hustle\ pass\ benefits\ plan|hustle\ pass\ benefits\ offered|includes\ hustle\ pass\ benefits|free\ hustle\ pass\ benefits|a\ hustle\ pass\ benefit|the\ hustle\ pass\ benefit|\(hustle\ pass\ benefit\)|hustle\ pass\ benefit\?|hustle\ pass\ benefit:|hustle\ pass\ benefits\ program\ provided|hustle–pass\ benefit|a\ hustle\ pass\ benefits|the\ hustle\ pass\ benefits|free\ hustle\ pass\ benefits\ program|includes\ hustle\ pass\ benefit\ program|free\ hustle\ pass\ benefit\ program|hustle\ pass\ benefit\ available|hustle\ pass\ benefits\ available|employee\ hustle\ pass\ benefits\ program|our\ hustle\ pass\ benefit|with\ hustle\ pass\ benefit|hustle\ pass–benefit|hustle\ pass\ benefit\ for\ employees|hustle\ pass\ benefits\ for\ employees|hustle\ pass\ benefit\ for\ all\ employees|hustle\ pass\ benefits\ for\ all\ employees|hustle\ pass\ benefit\ for\ staff|hustle\ pass\ benefits\ for\ staff|hustle\ pass\ benefit\ for\ all\ staff|hustle\ pass\ benefits\ for\ all\ staff|hustle—pass\ benefit|hustle\ pass—benefit|hustle—pass\ benefits|hustle\ pass—benefits|hustle–pass\ benefits|hustle\ pass–benefits|hustle\ pass\-benefits|hustle\-pass\-benefits|hustle\ pass\-benefits\ program|hustle\-pass\ benefits\ program|hustle\-pass\ benefit\ program|hustle\-pass\ benefit\ plan|hustle\-pass\ benefits\ plan|hustle\ pass\ benefit\ programs|hustle\ pass\ benefits\ programs|hustle\ pass\ benefits\-program|hustle–pass\ benefit\ program|hustle—pass\ benefit\ program|a\ hustle\ pass\ benefit\ program|the\ hustle\ pass\ benefit\ program|a\ hustle\ pass\ benefits\ program|hustle–pass–benefit|hustle–pass–benefits|hustle—pass—benefit|hustle\ pass\ benefit\ for\ team|hustle\ pass\ benefits\ for\ team|hustle\ pass\ benefit\ for\ the\ team|hustle\ pass\ benefits\ for\ the\ team|including\ hustle\ pass\ benefit|including\ hustle\ pass\ benefits|includes\ a\ hustle\ pass\ benefit|includes\ the\ hustle\ pass\ benefit|including\ a\ hustle\ pass\ benefit|including\ the\ hustle\ pass\ benefit|your\ hustle\ pass\ benefit|hustle\ pass\ benefit\ packages|hustle\ pass\ benefit\ plans|hustle\ pass\ benefits\ packages|hustle\ pass\ benefits\ plans|hustle\ pass\ benefit\ for\ everyone|hustle\ pass\ benefits\ for\ everyone|hustle\ pass\ benefit\ for\ members|hustle\ pass\ benefit\ for\ workers|hustle—pass—benefits|hustle\ pass\ benefit\ for\ team\ members|hustle\ pass\ benefits\ for\ team\ members|hustle\ pass\ benefit\ for\ the\ team\ members|hustle\ pass\ benefit\ for\ all\ team\ members|hustle\ pass\ benefit\ for\ colleagues|hustle\ pass\ benefits\ for\ colleagues|hustle\ pass\ benefit\ for\ teammates|hustle\ pass\ benefits\ for\ teammates|hustle\ pass\ benefits\ for\ workers|hustle\ pass\ benefit\ for\ all\ workers|hustle\ pass\ benefit\ for\ personnel|hustle\ pass\ benefits\ for\ personnel|hustle\ pass\ benefits\ for\ all\ workers|hustle\ pass\ benefit\ for\ all\ colleagues|hustle\ pass\ benefits\ for\ all\ colleagues|hustle\ pass\ benefit\ for\ all\ teammates|hustle\ pass\ benefits\ for\ all\ teammates|hustle\ pass\ benefit\ for\ all\ personnel|hustle\ pass\ benefits\ for\ all\ personnel|hustle\ pass\ benefits\ for\ all\ members|hustle\ pass\ benefit\ for\ all\ members|hustle\ pass\ benefit\ program\ for\ employees|hustle\ pass\ benefits\ program\ for\ employees|hustle\ pass\ benefit\ plan\ for\ staff|hustle\ pass\ benefits\ plan\ for\ staff|hustle\ pass\ benefit\ program\ for\ staff|hustle\ pass\ benefit\ plan\ for\ employees|hustle\ pass\ benefits\ program\ for\ staff|hustle\ pass\ benefits\ plan\ for\ employees|hustle\ pass\ benefit\ for\ our\ staff|hustle\ pass\ benefits\ for\ our\ staff|hustle\ pass\ benefit\ for\ our\ team|hustle\ pass\ benefits\ for\ our\ team|hustle\ pass\ benefit\ for\ our\ employees|employee\ hustle\ pass\ benefit\ program|employee\ hustle\ pass\ benefit\ plan|employees\ hustle\ pass\ benefit\ program|staff\ hustle\ pass\ benefit\ program|monthly\ hustle\ pass\ benefit|monthly\ hustle\ pass\ benefits|monthly\ hustle\ pass\ benefit\ program|monthly\ hustle\ pass\ benefits\ program|monthly\ hustle\ pass\ benefit\ plan|monthly\ hustle\ pass\ benefits\ plan|free\ hustle\ pass\ benefit\ plan|free\ hustle\ pass\ benefits\ plan|hustle\ pass\ benefit\ plan\ provided|hustle\ pass\ benefits\ plan\ provided|hustle\ pass\ benefit\ package\ provided|our\ hustle\ pass\ benefits|hustle\-pass\ benefit\ for\ staff|hustle\-pass\ benefits\ for\ staff|hustle\-pass\ benefit\ for\ employees|hustle\-pass\ benefit\ for\ team|hustle\-pass\ benefit\ for\ all\ employees|hustle\-pass\ benefit\ for\ all\ staff|hustle\ pass\ benefit\ for\ contractors|hustle\ pass\ benefits\ for\ contractors|hustle\ pass\ benefit\ scheme|hustle\ pass\ benefits\ scheme|a\ hustle\-pass\-benefit|a\ hustle\-pass\ benefit|a\ hustle\ pass\-benefit|the\ hustle\-pass\-benefit|the\ hustle\-pass\ benefits|the\ hustle\ pass\-benefits|the\ hustle\-pass\-benefits|hustle\-pass\ benefits\ programs|hustle\-pass\-benefits\ programs|hustle\ pass\-benefits\ programs|annual\ hustle\ pass\ benefit|annual\ hustle\ pass\ benefits|annual\ hustle\ pass\ benefit\ program|annual\ hustle\ pass\ benefit\ plan|hustle\ pass\ benefit\ for\ interns|hustle\ pass\ benefits\ for\ interns|hustle\ pass\ benefit\ program\ for\ interns|generous\ hustle\ pass\ benefit|generous\ hustle\ pass\ benefits|hustle\ pass\ benefit\ for\ you|hustle\ pass\ benefits\ for\ you|with\ a\ hustle\ pass\ benefit|with\ a\ hustle\ pass\ benefits|hustle\ pass\ benefit\ program\ for\ team|hustle\ pass\ benefits\ program\ for\ team|hustle\ pass\ benefit\ plan\ for\ team|hustle\ pass\ benefits\ plan\ for\ team|hustle\ pass\ benefit\ program\ for\ the\ team|hustle\ pass\ benefit\ plan\ for\ the\ team|hustle\ pass\ benefit\ program\ for\ our\ team|hustle\ pass\ benefit\ plan\ for\ our\ team|hustle\ pass\ benefit\ package\ for\ team|hustle\ pass\ benefits\ package\ for\ team|hustle\ pass\ benefit\ programs\ for\ team|hustle\ pass\ benefit\ plans\ for\ team|hustle\ pass\ benefit\ for\ new\ hires|hustle\ pass\ benefits\ for\ new\ hires|hustle\ pass\ benefit\ program\ for\ new\ hires|quarterly\ hustle\ pass\ benefit|quarterly\ hustle\ pass\ benefits|quarterly\ hustle\ pass\ benefit\ program|quarterly\ hustle\ pass\ benefit\ plan|hustle\ passs\ benefit|hustle\ passs\ benefits|hustle\ pass\ benefit\ monthly|hustle\ pass\ benefits\ monthly|wellness\ hustle\ pass\ benefit|hustle\ pass\ benefit\.\.\.|hustle\ pass\ benefit\ program\ for\ all\ employees|hustle\ pass\ benefit\ plan\ for\ all\ staff|hustle\ pass\ benefit\ package\ for\ employees|hustle\ pass\ benefit\ program\ for\ contractors|hustle\ pass\ benefit\ scheme\ for\ employees|hustle\ pass\ benefit\ available\ for\ employees|hustle\ pass\ benefit\ included\ for\ staff|hustle\ pass\ benefit\ stipend|hustle\ pass\ benefit\ of\ \$100|hustle\ pass\ benefits\ program\ for\ all\ employees|hustle\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ hustle\ pass\ benefit|free\ monthly\ hustle\ pass\ benefits|monthly\ free\ hustle\ pass\ benefit|free\ weekly\ hustle\ pass\ benefit|free\ annual\ hustle\ pass\ benefit|free\ quarterly\ hustle\ pass\ benefit|weekly\ hustle\ pass\ benefit|weekly\ hustle\ pass\ benefits|daily\ hustle\ pass\ benefit|daily\ hustle\ pass\ benefits|generous\ hustle\ pass\ benefit\ program|generous\ hustle\ pass\ benefits\ program|generous\ hustle\ pass\ benefit\ plan|generous\ hustle\ pass\ benefit\ package|monthly\ hustle\ pass\ benefit\ package|monthly\ hustle\ pass\ benefits\ package|annual\ hustle\ pass\ benefit\ package|quarterly\ hustle\ pass\ benefit\ package|weekly\ hustle\ pass\ benefit\ package|monthly\ hustle\ pass\ stipend\ benefit|hustle\ pass\ benefit\ entitlement|hustle\ pass\ benefits\ entitlement|hustle\ pass\ benefit\ offer|hustle\ pass\ benefits\ offer|hustle\ pass\ benefit\ perk|hustle\ pass\ benefits\ perk|hustle\ pass\ benefit\ available\ for\ staff|hustle\ pass\ benefit\ \(included\)|hustle\ pass\ benefits\ \(included\)|free\ hustle\ pass\ benefit\ for\ staff|free\ hustle\ pass\ benefits\ for\ staff|free\ hustle\ pass\ benefit\ for\ employees|free\ hustle\ pass\ benefits\ for\ employees|free\ hustle\ pass\ benefit\ for\ team|free\ hustle\ pass\ benefit\ for\ all\ staff|free\ hustle\ pass\ benefit\ for\ our\ staff|free\ hustle\ pass\ benefit\ for\ our\ team|our\ hustle\ pass\ benefit\ program|our\ hustle\ pass\ benefits\ program|our\ hustle\ pass\ benefit\ plan|our\ hustle\ pass\ benefits\ plan|our\ hustle\ pass\ benefit\ package|our\ hustle\ pass\ benefits\ package|your\ hustle\ pass\ benefit\ program|your\ hustle\ pass\ benefit\ plan|hustle\ pass\ benefit\ for\ remote\ staff|hustle\ pass\ benefits\ for\ remote\ staff|hustle\ pass\ benefit\ for\ remote\ employees|hustle\ pass\ benefits\ for\ remote\ employees|hustle\ pass\ benefit\ for\ remote\ team|hustle\ pass\ benefit\ for\ remote\ workers|hustle\ pass\ benefit\ for\ remote\ team\ members|remote\ hustle\ pass\ benefit|remote\ hustle\ pass\ benefits|remote\ hustle\ pass\ benefit\ program|hustle\ pass\ benefit\ for\ hybrid\ staff|hustle\ pass\ benefit\ for\ hybrid\ employees|hybrid\ hustle\ pass\ benefit|hustle\ pass\ benefit\ for\ on\-site\ staff|staff\ hustle\ pass\ benefit|staff\ hustle\ pass\ benefits|hustle\ pass\ benefit\ schemes|hustle\ pass\ benefits\ schemes|hustle\ pass\ benefit\ of\ \$50|hustle\ pass\ benefits\ of\ \$50|hustle\ pass\ benefit\ of\ \$25|hustle\ pass\ benefit\ of\ \$200|monthly\ free\ hustle\ pass\ benefits|free\ monthly\ hustle\ pass\ benefit\ program|with\ hustle\ pass\ benefits|with\ the\ hustle\ pass\ benefit|with\ the\ hustle\ pass\ benefits|our\ hustle\ pass\ benefit\ for\ staff|our\ hustle\ pass\ benefits\ for\ staff|our\ hustle\ pass\ benefit\ for\ employees|our\ hustle\ pass\ benefit\ for\ team|your\ hustle\ pass\ benefit\ for\ staff|hustle\ pass\ benefits\ provided|hustle\ pass\ benefit\ provided\ for\ staff|weekly\ hustle\ pass\ benefit\ program|weekly\ hustle\ pass\ benefits\ program|weekly\ hustle\ pass\ benefit\ plan|daily\ hustle\ pass\ benefit\ program|hustle\ pass\ benefit\ for\ part\-timers|hustle\ pass\ benefits\ for\ part\-timers|hustle\ pass\ benefit\ for\ part\-time\ staff|hustle\ pass\ benefit\ for\ full\-time\ staff|complimentary\ hustle\ pass\ benefit|complimentary\ hustle\ pass\ benefits|hustle\ pass\ benefit\ for\ vendors|hustle\ pass\ benefits\ for\ vendors|hustle\ pass\ benefit\ onsite|hustle\ pass\ benefits\ onsite|hustle\ pass\ benefit\ on\-site|hustle\ pass\ benefit\ for\ seasonal\ staff|hustle\ pass\ benefits\ for\ seasonal\ staff|hustle\ pass\ benefit\ for\ temporary\ staff|hustle\ pass\ benefits\ for\ temporary\ staff|hustle\ pass\ benefit\ for\ contract\ staff|hustle\ pass\ benefits\ for\ contract\ staff|hustle\ pass\ benefits\ for\ on\-site\ staff|hustle\ pass\ benefits\ for\ on\-site\ employees|hustle\ pass\ benefits\ for\ hybrid\ staff|hustle\ pass\ benefits\ for\ hybrid\ employees|hustle\ pass\ benefit\ for\ hybrid\ team|hustle\ pass\ benefits\ for\ hybrid\ team|hustle\ pass\ benefits\ for\ remote\ workers|hustle\ pass\ benefit\ for\ on\-site\ team|hustle\ pass\ benefits\ for\ on\-site\ team|hustle\ pass\ benefit\ for\ on\-site\ workers|hustle\ pass\ benefits\ for\ on\-site\ workers|hustle\ pass\ benefit\ included\ for\ everyone|hustle\ pass\ benefits\ included\ for\ everyone|hustle\ pass\ benefit\ \(free\)|hustle\ pass\ benefits\ \(free\)|hustle\ pass\ benefit\ for\ seasonal\ employees|hustle\ pass\ benefit\ for\ temporary\ employees|seasonal\ hustle\ pass\ benefit|temporary\ hustle\ pass\ benefit|hustle\ pass\ benefit\ for\ seasonal\ workers|hustle\ pass\ benefits\ for\ seasonal\ workers|hustle\ pass\ benefit\ for\ contract\ workers|hustle\ pass\ benefits\ for\ contract\ workers|hustle\ pass\ benefit\ for\ hybrid\ workers|hustle\ pass\ benefits\ for\ hybrid\ workers|hustle\ pass\ benefit\ options|hustle\ pass\ benefits\ options|hustle\ pass\ benefit\ option|hustle\ pass\ benefit\ for\ volunteers|hustle\ pass\ benefits\ for\ volunteers|hustle\ pass\ benefits\?|hustle\ pass\ benefits:|hustle\ pass\ benefits\.|hustle\ pass\ benefits!|hustle\ pass\ benefits\)|hustle\ pass\ benefit\ included\ for\ all|employees\ hustle\ pass\ benefit|employees\ hustle\ pass\ benefits|a\ hustle\ pass\ benefit\ for\ employees|a\ hustle\ pass\ benefit\ for\ staff|the\ hustle\ pass\ benefit\ for\ employees|the\ hustle\ pass\ benefit\ for\ staff|hustle\ pass\ benefit\ for\ the\ whole\ team|hustle\ pass\ benefits\ for\ the\ whole\ team|hustle\ pass\ benefit\ for\ everybody|hustle\ pass\ benefits\ for\ everybody|paid\ hustle\ pass\ benefit|paid\ hustle\ pass\ benefits|hustle\ pass\ benefit\ reimbursement|hustle\ pass\ benefits\ reimbursement|hustle\ pass\ benefit\ for\ new\ staff|hustle\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ hustle\ pass\ benefit|includes\ generous\ hustle\ pass\ benefit|hustle\ pass\ benefit\ for\ new\ employees|hustle\ pass\ benefits\ for\ new\ employees|hustle\ pass\ benefit\ for\ all|hustle\ pass\ benefits\ for\ all|hustle\ pass\ benefit\ for\ the\ staff|hustle\ pass\ benefits\ for\ the\ staff|hustle\ pass\ benefit\ for\ the\ employees|hustle\ pass\ benefits\ for\ the\ employees|hustle\ pass\ benefit\ for\ people|hustle\ pass\ benefits\ for\ people|hustle\ pass\ benefit\ for\ the\ office|hustle\ pass\ benefits\ for\ the\ office|offers\ hustle\ pass\ benefit|offers\ hustle\ pass\ benefits|hustle\ pass\ benefit\ at\ no\ cost|hustle\ pass\ benefits\ at\ no\ cost|hustle\ pass\ benefit\ annually|hustle\ pass\ benefits\ annually|hustle\ pass\ benefit\ yearly|hustle\ pass\ benefits\ yearly|hustle\ pass\ benefit\ for\ staff\ members|hustle\ pass\ benefits\ for\ staff\ members|hustle\ pass\ benefit\ of\ \$75|hustle\ pass\ benefit\ of\ \$150|hustle\ pass\ benefit\ of\ \$1000|yearly\ hustle\ pass\ benefit|yearly\ hustle\ pass\ benefits|we\ offer\ a\ hustle\ pass\ benefit|we\ offer\ hustle\ pass\ benefit|hustle\ pass\ benefit\ applies|hustle\ pass\ benefits\ apply|hustle\ pass\ benefit\ eligibility|hustle\ pass\ benefits\ eligibility|hustle\ pass\ benefit\ for\ freelancers|hustle\ pass\ benefits\ for\ freelancers|hustle\ pass\ benefit\ for\ gig\ workers|hustle\ pass\ benefit\ for\ shift\ workers|hustle\ pass\ benefit\ for\ night\ staff|hustle\ pass\ benefit\ for\ weekend\ staff|hustle\ pass\ benefit\ for\ hourly\ staff|hustle\ pass\ benefit\ for\ managers|hustle\ pass\ benefit\ for\ directors|hustle\ pass\ benefit\ for\ drivers|hustle\ pass\ benefit\ for\ nurses|hustle\ pass\ benefit\ for\ trainees|hustle\ pass\ benefit\ for\ part\-time\ workers|hustle\ pass\ benefits\ for\ part\-time\ workers|hustle\ pass\ benefit\ for\ full\-time\ workers|hustle\ pass\ benefits\ for\ full\-time\ workers|hustle\ pass\ benefit\ for\ our\ contractors|hustle\ pass\ benefits\ for\ our\ contractors|hustle\ pass\ benefit\ of\ \$250|hustle\ pass\ benefit\ of\ \$300|hustle\ pass\ benefit\ worth\ \$100|hustle\ pass\ benefit\ worth\ \$500|hustle\ pass\ benefit\ up\ to\ \$100|hustle\ pass\ benefits\ up\ to\ \$100|hustle\ pass\ benefit\ \(monthly\)|hustle\ pass\ benefits\ \(monthly\)|hustle\ pass\ benefit\ \(remote\)|hustle\ pass\ benefit\ \(for\ employees\)|hustle\ pass\ benefit\ subsidy|hustle\ pass\ benefit\ discount|hustle\ pass\ benefit\ voucher|subsidized\ hustle\ pass\ benefit|subsidized\ hustle\ pass\ benefits|company\ hustle\ pass\ benefit|company\ hustle\ pass\ benefits|hustle\ pass\ benefit\ –\ program|hustle\ pass\ benefit\ –\ included|hustle\ pass\ benefit!!|hustle\ pass\ benefits!!|hustle\ pass\ benefit!\?|hustle\ pass\ benefit\ for\ students|hustle\ pass\ benefits\ for\ students|hustle\ pass\ benefit\ for\ learners|hustle\ pass\ benefits\ for\ learners|hustle\ pass\ benefit\ for\ pupils|hustle\ pass\ benefit\ for\ teachers|hustle\ pass\ benefit\ for\ parents|hustle\ pass\ benefit\ for\ graduates|hustle\ pass\ benefit\ for\ alumni|hustle\ pass\ benefit\ for\ a\ student|student\ hustle\ pass\ benefit|student\ hustle\ pass\ benefits|hustle\ pass\ benefit\ credit|hustle\ pass\ benefits\ credit|hustle\ pass\ benefit\ credits|hustle\ pass\ benefit\ worth\ \$250|hustle\ pass\ benefits\ worth\ \$250|hustle\ pass\ benefit\ worth\ \$50|hustle\ pass\ benefit\ worth\ \$200|hustle\ pass\ benefit\ worth\ \$75|hustle\ pass\ benefit\ worth\ \$150|hustle\ pass\ benefit\ of\ \$500|hustle\ pass\ benefits\ of\ \$500|hustle\ pass\ benefit\ up\ to\ \$250|hustle\ pass\ benefits\ up\ to\ \$250|hustle\ pass\ benefit\ allowance|hustle\ pass\ benefits\ allowance|hustle\ pass\ benefit\ cashback|hustle\ pass\ benefit\ rebate|hustle\ pass\ benefit\ refund|hustle\ pass\ benefit\-programs|hustle\ pass\ benefits\-programs|hustle\ pass\ benefit\-plans|hustle\ pass\ benefit\-packages|hustle\ pass\ benefit–program|hustle\ pass\ benefit–programs|hustle\ pass\ benefit–plan|hustle\ pass\ benefit–plans|hustle\ pass\ benefit–package|hustle\ pass\ benefit–packages|hustle\ pass\ benefits–program|hustle\ pass\ benefits–programs|hustle\ pass\ benefit—program|hustle\ pass\ benefit—programs|hustle\ pass\ benefit—plan|hustle\ pass\ benefit—package|hustle\ pass\ benefit\ \(staff\)|hustle\ pass\ benefits\ \(staff\)|hustle\ pass\ benefit\ \(employees\)|hustle\ pass\ benefit\ \(team\)|hustle\ pass\ benefit\ \(all\ staff\)|hustle\ pass\ benefit\ \(everyone\)|hustle\ pass\ benefit\ \(for\ staff\)|no\ hustle\ pass\ benefit|no\ hustle\ pass\ benefits|hustle\ pass\ benefit\ policy|hustle\ pass\ benefits\ policy|hustle\ pass\ benefit\ policies|hustle\ pass\ benefits–plan|hustle\ pass\ benefits–plans|hustle\ pass\ benefits–package|hustle\ pass\ benefits–packages|hustle\ pass\ benefits—program|hustle\ pass\ benefits—programs|hustle\ pass\ benefits—plan|hustle\ pass\ benefits—plans|hustle\ pass\ benefits—package|hustle\ pass\ benefits—packages|hustle\ pass\ benefit—plans|hustle\ pass\ benefit—packages|hustle\ pass\ benefit\-perk|hustle\ pass\ benefit\-perks|hustle\ pass\ benefits\-perk|hustle\ pass\ benefit\-scheme|hustle\ pass\ benefit\-schemes|hustle\ pass\ benefit\-option|hustle\ pass\ benefit\-options|hustle\ pass\ benefit\-policy|hustle\ pass\ benefit\-policies|hustle\ pass\ benefit\-entitlement|hustle\ pass\ benefit\-reimbursement|hustle\ pass\ benefit\-stipend|hustle\ pass\ benefit\-allowance|a\ hustle\ pass\ benefit\ plan|a\ hustle\ pass\ benefit\ plans|a\ hustle\ pass\ benefit\ package|a\ hustle\ pass\ benefit\ packages|a\ hustle\ pass\ benefits\ plan|a\ hustle\ pass\ benefits\ package|a\ hustle\ pass\ benefit\ perk|a\ hustle\ pass\ benefit\ scheme|a\ hustle\ pass\ benefit\ policy|the\ hustle\ pass\ benefit\ plan|the\ hustle\ pass\ benefit\ package|the\ hustle\ pass\ benefits\ plan|the\ hustle\ pass\ benefits\ package|the\ hustle\ pass\ benefit\ perk|the\ hustle\ pass\ benefit\ scheme|hustle\ pass\ benefit\ today|hustle\ pass\ benefits\ today|hustle\ pass\ benefit\ now|hustle\ pass\ benefits\ now|hustle\ pass\ benefit\ plan\ today|hustle\ pass\ benefit\ program\ today|hustle\ pass\ benefit\ of\ \$400|hustle\ pass\ benefits\ of\ \$400|hustle\ pass\ benefit\ worth\ \$400|hustle\ pass\ benefits\ worth\ \$400|hustle\ pass\ benefit\ up\ to\ \$400|hustle\ pass\ benefits\ up\ to\ \$400|hustle\ pass\ benefit\ of\ \$600|hustle\ pass\ benefits\ of\ \$600|hustle\ pass\ benefit\ worth\ \$600|hustle\ pass\ benefits\ worth\ \$600|hustle\ pass\ benefit\ up\ to\ \$600|hustle\ pass\ benefits\ up\ to\ \$600|hustle\ pass\ benefit\ of\ \$800|hustle\ pass\ benefits\ of\ \$800|hustle\ pass\ benefit\ worth\ \$800|hustle\ pass\ benefits\ worth\ \$800|hustle\ pass\ benefit\ up\ to\ \$800|hustle\ pass\ benefits\ up\ to\ \$800|hustle\ pass\ benefit\ for\ dads|hustle\ pass\ benefits\ for\ dads|hustle\ pass\ benefit\ for\ fathers|hustle\ pass\ benefits\ for\ fathers|hustle\ pass\ benefits\ for\ parents|hustle\ pass\ benefit\ for\ crew|hustle\ pass\ benefits\ for\ crew|hustle\ pass\ benefit\ for\ aides|hustle\ pass\ benefits\ for\ aides|hustle\ pass\ benefit\ for\ temps|hustle\ pass\ benefits\ for\ temps|hustle\ pass\ benefit\ for\ helpers|hustle\ pass\ benefits\ for\ helpers|hustle\ pass\ benefit\ for\ apprentices|hustle\ pass\ benefits\ for\ apprentices|hustle\ pass\ benefit\ for\ applicants|hustle\ pass\ benefits\ for\ applicants|hustle\ pass\ benefit\ for\ candidates|hustle\ pass\ benefits\ for\ candidates|hustle\ pass\ benefit\ for\ executives|hustle\ pass\ benefits\ for\ executives|hustle\ pass\ benefit\ bonus|hustle\ pass\ benefits\ bonus|hustle\ pass\ benefit\ grant|hustle\ pass\ benefits\ grant|hustle\ pass\ benefit\ points|hustle\ pass\ benefits\ points|hustle\ pass\ benefit\ reward|hustle\ pass\ benefits\ reward|hustle\ pass\ benefit\ coverage|hustle\ pass\ benefits\ coverage|hustle\ pass\ benefit\ fund|hustle\ pass\ benefits\ fund|hustle\ pass\ benefit\ support|hustle\ pass\ benefits\ support|additional\ hustle\ pass\ benefit|additional\ hustle\ pass\ benefits|extra\ hustle\ pass\ benefit|extra\ hustle\ pass\ benefits|hustle\ pass\ benefit\ \$400|hustle\ pass\ benefits\ \$400|hustle\ pass\ benefit\ \$600|hustle\ pass\ benefits\ \$600|hustle\ pass\ benefit\ \$800|hustle\ pass\ benefits\ \$800|hustle\ pass\ benefit\ \$900|hustle\ pass\ benefits\ \$900|hustle\ pass\ benefit\ of\ \$900|hustle\ pass\ benefits\ of\ \$900|hustle\ pass\ benefit\ worth\ \$900|hustle\ pass\ benefits\ worth\ \$900|hustle\ pass\ benefit\ up\ to\ \$900|hustle\ pass\ benefits\ up\ to\ \$900|hustle\ pass\ benefit\ for\ moms|hustle\ pass\ benefits\ for\ moms|hustle\ pass\ benefit\ for\ mothers|hustle\ pass\ benefits\ for\ mothers|hustle\ pass\ benefit\ for\ kids|hustle\ pass\ benefits\ for\ kids|hustle\ pass\ benefit\ for\ children|hustle\ pass\ benefits\ for\ children|hustle\ pass\ benefit\ for\ seniors|hustle\ pass\ benefits\ for\ seniors|hustle\ pass\ benefit\ for\ retirees|hustle\ pass\ benefits\ for\ retirees|hustle\ pass\ benefit\ for\ veterans|hustle\ pass\ benefits\ for\ veterans|hustle\ pass\ benefit\ for\ spouses|hustle\ pass\ benefits\ for\ spouses|hustle\ pass\ benefit\ for\ partners|hustle\ pass\ benefits\ for\ partners|hustle\ pass\ benefit\ for\ families|hustle\ pass\ benefits\ for\ families|hustle\ pass\ benefit\ for\ dependents|hustle\ pass\ benefits\ for\ dependents|hustle\ pass\ benefit\ card|hustle\ pass\ benefits\ card|hustle\ pass\ benefit\ pass|hustle\ pass\ benefits\ pass|hustle\ pass\ benefit\ access|hustle\ pass\ benefits\ access|hustle\ pass\ benefit\ entry|hustle\ pass\ benefits\ entry|hustle\ pass\ benefit\ \$1000|hustle\ pass\ benefits\ \$1000|hustle\ pass\ benefit\ worth\ \$1000|hustle\ pass\ benefits\ worth\ \$1000|hustle\ pass\ benefit\ up\ to\ \$1000|hustle\ pass\ benefits\ up\ to\ \$1000|hustle\ pass\ benefit\ \$125|hustle\ pass\ benefits\ \$125|hustle\ pass\ benefit\ \$175|hustle\ pass\ benefits\ \$175|hustle\ pass\ benefit\ for\ grandparents|hustle\ pass\ benefits\ for\ grandparents|hustle\ pass\ benefit\ for\ toddlers|hustle\ pass\ benefits\ for\ toddlers|hustle\ pass\ benefit\ for\ infants|hustle\ pass\ benefits\ for\ infants|hustle\ pass\ benefit\ for\ babies|hustle\ pass\ benefits\ for\ babies|hustle\ pass\ benefit\ for\ teens|hustle\ pass\ benefits\ for\ teens|hustle\ pass\ benefit\ for\ teenagers|hustle\ pass\ benefits\ for\ teenagers|hustle\ pass\ benefit\ for\ adults|hustle\ pass\ benefits\ for\ adults|hustle\ pass\ benefit\ for\ women|hustle\ pass\ benefits\ for\ women|hustle\ pass\ benefit\ for\ men|hustle\ pass\ benefits\ for\ men|hustle\ pass\ benefit\ for\ girls|hustle\ pass\ benefits\ for\ girls|hustle\ pass\ benefit\ for\ boys|hustle\ pass\ benefits\ for\ boys|hustle\ pass\ benefit\ ticket|hustle\ pass\ benefits\ ticket|hustle\ pass\ benefits\ voucher|hustle\ pass\ benefit\ membership|hustle\ pass\ benefits\ membership|hustle\ pass\ benefit\ subscription|hustle\ pass\ benefits\ subscription|hustle\ pass\ benefit\ \$1500|hustle\ pass\ benefits\ \$1500|hustle\ pass\ benefit\ worth\ \$1500|hustle\ pass\ benefits\ worth\ \$1500|hustle\ pass\ benefit\ up\ to\ \$1500|hustle\ pass\ benefits\ up\ to\ \$1500|hustle\ pass\ benefit\ \$225|hustle\ pass\ benefits\ \$225|hustle\ pass\ benefit\ \$275|hustle\ pass\ benefits\ \$275|hustle\ pass\ benefit\ is\ included|hustle\ pass\ benefits\ are\ included|hustle\ pass\ benefit\ is\ provided|hustle\ pass\ benefits\ are\ provided|hustle\ pass\ benefit\ \-\ included|hustle\ pass\ benefits\ \-\ included|hustle\ pass\ benefit\ \-\ provided|hustle\ pass\ benefits\ \-\ provided|a\ monthly\ hustle\ pass\ benefit|a\ monthly\ hustle\ pass\ benefits|the\ monthly\ hustle\ pass\ benefit|hustle\ pass\ benefit\ per\ month|hustle\ pass\ benefits\ per\ month|hustle\ pass\ benefit\ per\ year|hustle\ pass\ benefits\ per\ year|hustle\ pass\ benefit\ \(worth\ \$100\)|hustle\ pass\ benefits\ \(worth\ \$100\)|hustle\ pass\ benefit\ \&\ more|hustle\ pass\ benefits\ \&\ more|hustle\ pass\ benefit\ from\ day\ one|hustle\ pass\ benefits\ from\ day\ one|hustle\ pass\ benefit\ for\ every\ employee|hustle\ pass\ benefits\ for\ every\ employee|hustle\ pass\ benefit\ for\ each\ employee|hustle\ pass\ benefits\ for\ each\ employee|hustle\ pass\ benefit\ for\ every\ worker|hustle\ pass\ benefits\ for\ every\ worker|hustle\ pass\ benefit\ for\ each\ worker|hustle\ pass\ benefits\ for\ each\ worker|hustle\ pass\ benefit\ for\ employee|hustle\ pass\ benefits\ for\ employee|hustle\ pass\ benefit\ for\ worker|hustle\ pass\ benefits\ for\ worker|hustle\ pass\ benefit\ for\ all\ the\ staff|hustle\ pass\ benefits\ for\ all\ the\ staff|hustle\ pass\ benefit\ for\ all\ the\ employees|hustle\ pass\ benefits\ for\ all\ the\ employees|hustle\ pass\ benefit\ perks|hustle\ pass\ benefits\ perks|hustle\ pass\ benefit\ weekly|hustle\ pass\ benefits\ weekly|hustle\ pass\ benefit\ \$700|hustle\ pass\ benefits\ \$700|hustle\ pass\ benefit\ \$500|hustle\ pass\ benefits\ \$500|hustle\ pass\ benefit\ worth\ \$950|hustle\ pass\ benefits\ worth\ \$950|hustle\ pass\ benefit\ worth\ \$700|hustle\ pass\ benefits\ worth\ \$700|hustle\ pass\ benefit\ up\ to\ \$700|hustle\ pass\ benefits\ up\ to\ \$700|hustle\ pass\ benefit\ for\ sons|hustle\ pass\ benefits\ for\ sons|hustle\ pass\ benefit\ for\ daughters|hustle\ pass\ benefits\ for\ daughters|hustle\ pass\ benefit\ for\ siblings|hustle\ pass\ benefits\ for\ siblings|hustle\ pass\ benefit\ for\ brothers|hustle\ pass\ benefits\ for\ brothers|hustle\ pass\ benefit\ for\ sisters|hustle\ pass\ benefits\ for\ sisters|hustle\ pass\ benefit\ for\ husbands|hustle\ pass\ benefits\ for\ husbands|hustle\ pass\ benefit\ for\ wives|hustle\ pass\ benefits\ for\ wives|hustle\ pass\ benefit\ for\ grandchildren|hustle\ pass\ benefits\ for\ grandchildren|hustle\ pass\ benefit\ for\ nieces|hustle\ pass\ benefits\ for\ nieces|hustle\ pass\ benefit\ for\ nephews|hustle\ pass\ benefits\ for\ nephews|hustle\ pass\ benefit\ for\ uncles|hustle\ pass\ benefits\ for\ uncles|hustle\ pass\ benefit\ for\ aunts|hustle\ pass\ benefits\ for\ aunts|hustle\ pass\ benefit\ for\ cousins|hustle\ pass\ benefits\ for\ cousins|hustle\ pass\ benefit\ wallet|hustle\ pass\ benefits\ wallet|hustle\ pass\ benefit\ gift|hustle\ pass\ benefits\ gift|hustle\ pass\ benefit\ coupon|hustle\ pass\ benefits\ coupon|hustle\ pass\ benefit\ deal|hustle\ pass\ benefits\ deal|hustle\ pass\ benefit\ credit\ card|hustle\ pass\ benefits\ credit\ card|hustle\ pass\ benefit\ gift\ card|hustle\ pass\ benefits\ gift\ card|hustle\ pass\ benefit\ \$2000|hustle\ pass\ benefits\ \$2000|hustle\ pass\ benefit\ worth\ \$2000|hustle\ pass\ benefits\ worth\ \$2000|hustle\ pass\ benefit\ up\ to\ \$2000|hustle\ pass\ benefits\ up\ to\ \$2000|hustle\ pass\ benefit\ \$325|hustle\ pass\ benefits\ \$325|hustle\ pass\ benefit\ \$375|hustle\ pass\ benefits\ \$375|hustle\ pass\ benefit…|hustle\ pass\ benefits…|hustle\ pass\ benefit\ …|hustle\ pass\ benefits\ …|hustle\ pass\ benefit\-|hustle\ pass\ benefits\-|hustle\ pass\ benefit\ \-|hustle\ pass\ benefits\ \-|hustle\ pass\ benefit–|hustle\ pass\ benefits–|hustle\ pass\ benefit—|hustle\ pass\ benefits—|hustle\ pass\ benefit\ wallet\ for\ employees|hustle\ pass\ benefits\ wallet\ for\ employees|hustle\ pass\ benefit\ wallet\ for\ staff|hustle\ pass\ benefits\ wallet\ for\ staff|hustle\ pass\ benefit\ for\ in\-laws|hustle\ pass\ benefits\ for\ in\-laws|hustle\ pass\ benefit\ for\ stepchildren|hustle\ pass\ benefits\ for\ stepchildren|hustle\ pass\ benefit\ for\ stepkids|hustle\ pass\ benefits\ for\ stepkids|hustle\ pass\ benefit\ for\ foster\ children|hustle\ pass\ benefits\ for\ foster\ children|hustle\ pass\ benefit\ for\ adopted\ children|hustle\ pass\ benefits\ for\ adopted\ children|hustle\ pass\ benefit\ for\ godchildren|hustle\ pass\ benefits\ for\ godchildren|hustle\ pass\ benefit\ for\ grandsons|hustle\ pass\ benefits\ for\ grandsons|hustle\ pass\ benefit\ for\ granddaughters|hustle\ pass\ benefits\ for\ granddaughters|hustle\ pass\ benefit\ for\ great\-grandchildren|hustle\ pass\ benefits\ for\ great\-grandchildren|hustle\ pass\ benefit\ for\ parents\-in\-law|hustle\ pass\ benefits\ for\ parents\-in\-law|hustle\ pass\ benefit\ for\ mothers\-in\-law|hustle\ pass\ benefits\ for\ mothers\-in\-law|hustle\ pass\ benefit\ for\ fathers\-in\-law|hustle\ pass\ benefits\ for\ fathers\-in\-law|hustle\ pass\ benefit\ for\ sisters\-in\-law|hustle\ pass\ benefits\ for\ sisters\-in\-law|hustle\ pass\ benefit\ for\ brothers\-in\-law|hustle\ pass\ benefits\ for\ brothers\-in\-law|hustle\ pass\ benefit\ check|hustle\ pass\ benefits\ check|hustle\ pass\ benefit\ payout|hustle\ pass\ benefits\ payout|hustle\ pass\ benefit\ app|hustle\ pass\ benefits\ app|hustle\ pass\ benefit\ portal|hustle\ pass\ benefits\ portal|hustle\ pass\ benefit\ account|hustle\ pass\ benefits\ account|hustle\ pass\ benefit\ balance|hustle\ pass\ benefits\ balance|hustle\ pass\ benefit\ \$2500|hustle\ pass\ benefits\ \$2500|hustle\ pass\ benefit\ worth\ \$2500|hustle\ pass\ benefits\ worth\ \$2500|hustle\ pass\ benefit\ up\ to\ \$2500|hustle\ pass\ benefits\ up\ to\ \$2500|hustle\ pass\ benefit\ \$100|hustle\ pass\ benefits\ \$100|hustle\ pass\ benefit\ \$425|hustle\ pass\ benefits\ \$425|hustle\ pass\ benefit\ \$475|hustle\ pass\ benefits\ \$475|hustle\ pass\ benefit\ each\ month|hustle\ pass\ benefits\ each\ month|hustle\ pass\ benefit\ every\ month|hustle\ pass\ benefits\ every\ month|hustle\ pass\ benefit\ each\ year|hustle\ pass\ benefits\ each\ year|hustle\ pass\ benefit\ every\ year|hustle\ pass\ benefits\ every\ year|hustle\ pass\ benefit\ each\ week|hustle\ pass\ benefits\ each\ week|hustle\ pass\ benefit\ every\ week|hustle\ pass\ benefits\ every\ week|hustle\ pass\ benefit\ each\ day|hustle\ pass\ benefits\ each\ day|hustle\ pass\ benefit\ every\ day|hustle\ pass\ benefits\ every\ day|hustle\ pass\ benefit\ per\ week|hustle\ pass\ benefits\ per\ week|hustle\ pass\ benefit\ per\ day|hustle\ pass\ benefits\ per\ day|hustle\ pass\ benefit;|hustle\ pass\ benefits;|hustle\ pass\ benefit,|hustle\ pass\ benefits,|hustle\ pass\ benefit\ check\ for\ employees|hustle\ pass\ benefits\ check\ for\ employees|hustle\ pass\ benefit\ account\ for\ staff|hustle\ pass\ benefits\ account\ for\ staff|free\ hustle\ pass\ benefits\ for\ all\ staff|free\ hustle\ pass\ benefit\ for\ all\ employees|free\ hustle\ pass\ benefits\ for\ all\ employees|free\ hustle\ pass\ benefits\ for\ team|free\ hustle\ pass\ benefit\ for\ volunteers|free\ hustle\ pass\ benefits\ for\ volunteers|free\ hustle\ pass\ benefit\ for\ workers|free\ hustle\ pass\ benefits\ for\ workers|free\ hustle\ pass\ benefit\ for\ everyone|free\ hustle\ pass\ benefits\ for\ everyone|free\ hustle\ pass\ benefit\ for\ team\ members|free\ hustle\ pass\ benefits\ for\ team\ members|free\ hustle\ pass\ benefit\ for\ colleagues|free\ hustle\ pass\ benefits\ for\ colleagues|includes\ hustle\ pass\ benefit\ for\ staff|includes\ hustle\ pass\ benefits\ for\ staff|includes\ hustle\ pass\ benefit\ for\ employees|includes\ hustle\ pass\ benefits\ for\ employees|includes\ hustle\ pass\ benefit\ for\ all\ staff|includes\ hustle\ pass\ benefits\ for\ all\ staff|includes\ hustle\ pass\ benefit\ for\ all\ employees|includes\ hustle\ pass\ benefits\ for\ all\ employees|includes\ hustle\ pass\ benefit\ for\ team|includes\ hustle\ pass\ benefits\ for\ team|includes\ hustle\ pass\ benefit\ for\ volunteers|includes\ hustle\ pass\ benefits\ for\ volunteers|includes\ hustle\ pass\ benefit\ for\ workers|includes\ hustle\ pass\ benefits\ for\ workers|includes\ hustle\ pass\ benefit\ for\ everyone|includes\ hustle\ pass\ benefits\ for\ everyone|includes\ hustle\ pass\ benefit\ for\ team\ members|includes\ hustle\ pass\ benefits\ for\ team\ members|includes\ hustle\ pass\ benefit\ for\ colleagues|includes\ hustle\ pass\ benefits\ for\ colleagues|with\ hustle\ pass\ benefit\ for\ staff|with\ hustle\ pass\ benefits\ for\ staff|with\ hustle\ pass\ benefit\ for\ employees|with\ hustle\ pass\ benefits\ for\ employees|with\ hustle\ pass\ benefit\ for\ all\ staff|with\ hustle\ pass\ benefits\ for\ all\ staff|with\ hustle\ pass\ benefit\ for\ all\ employees|with\ hustle\ pass\ benefits\ for\ all\ employees|with\ hustle\ pass\ benefit\ for\ team|with\ hustle\ pass\ benefits\ for\ team|with\ hustle\ pass\ benefit\ for\ volunteers|with\ hustle\ pass\ benefits\ for\ volunteers|with\ hustle\ pass\ benefit\ for\ workers|with\ hustle\ pass\ benefits\ for\ workers|with\ hustle\ pass\ benefit\ for\ everyone|with\ hustle\ pass\ benefits\ for\ everyone|with\ hustle\ pass\ benefit\ for\ team\ members|with\ hustle\ pass\ benefits\ for\ team\ members|with\ hustle\ pass\ benefit\ for\ colleagues|with\ hustle\ pass\ benefits\ for\ colleagues|our\ hustle\ pass\ benefits\ for\ employees|our\ hustle\ pass\ benefit\ for\ all\ staff|our\ hustle\ pass\ benefits\ for\ all\ staff|our\ hustle\ pass\ benefit\ for\ all\ employees|our\ hustle\ pass\ benefits\ for\ all\ employees|our\ hustle\ pass\ benefits\ for\ team|our\ hustle\ pass\ benefit\ for\ volunteers|our\ hustle\ pass\ benefits\ for\ volunteers|our\ hustle\ pass\ benefit\ for\ workers|our\ hustle\ pass\ benefits\ for\ workers|our\ hustle\ pass\ benefit\ for\ everyone|our\ hustle\ pass\ benefits\ for\ everyone|our\ hustle\ pass\ benefit\ for\ team\ members|our\ hustle\ pass\ benefits\ for\ team\ members|our\ hustle\ pass\ benefit\ for\ colleagues|our\ hustle\ pass\ benefits\ for\ colleagues|your\ hustle\ pass\ benefits\ for\ staff|your\ hustle\ pass\ benefit\ for\ employees|your\ hustle\ pass\ benefits\ for\ employees|your\ hustle\ pass\ benefit\ for\ all\ staff|your\ hustle\ pass\ benefits\ for\ all\ staff|your\ hustle\ pass\ benefit\ for\ all\ employees|your\ hustle\ pass\ benefits\ for\ all\ employees|your\ hustle\ pass\ benefit\ for\ team|your\ hustle\ pass\ benefits\ for\ team|your\ hustle\ pass\ benefit\ for\ volunteers|your\ hustle\ pass\ benefits\ for\ volunteers|your\ hustle\ pass\ benefit\ for\ workers|your\ hustle\ pass\ benefits\ for\ workers|your\ hustle\ pass\ benefit\ for\ everyone|your\ hustle\ pass\ benefits\ for\ everyone|your\ hustle\ pass\ benefit\ for\ team\ members|your\ hustle\ pass\ benefits\ for\ team\ members|your\ hustle\ pass\ benefit\ for\ colleagues|your\ hustle\ pass\ benefits\ for\ colleagues|hustle\ pass\ benefit\ for\ widows|hustle\ pass\ benefits\ for\ widows|hustle\ pass\ benefit\ for\ widowers|hustle\ pass\ benefits\ for\ widowers|hustle\ pass\ benefit\ for\ orphans|hustle\ pass\ benefits\ for\ orphans|hustle\ pass\ benefit\ for\ foster\ parents|hustle\ pass\ benefits\ for\ foster\ parents|hustle\ pass\ benefit\ for\ single\ parents|hustle\ pass\ benefits\ for\ single\ parents|hustle\ pass\ benefit\ for\ new\ parents|hustle\ pass\ benefits\ for\ new\ parents|hustle\ pass\ benefit\ for\ expecting\ mothers|hustle\ pass\ benefits\ for\ expecting\ mothers|hustle\ pass\ benefit\ for\ pregnant\ women|hustle\ pass\ benefits\ for\ pregnant\ women|hustle\ pass\ benefit\ helpline|hustle\ pass\ benefits\ helpline|hustle\ pass\ benefit\ hotline|hustle\ pass\ benefits\ hotline|hustle\ pass\ benefit\ center|hustle\ pass\ benefits\ center|hustle\ pass\ benefit\ centre|hustle\ pass\ benefits\ centre|hustle\ pass\ benefit\ office|hustle\ pass\ benefits\ office|hustle\ pass\ benefit\ desk|hustle\ pass\ benefits\ desk|hustle\ pass\ benefit\ line|hustle\ pass\ benefits\ line|hustle\ pass\ benefit\ \$3000|hustle\ pass\ benefits\ \$3000|hustle\ pass\ benefit\ worth\ \$3000|hustle\ pass\ benefits\ worth\ \$3000|hustle\ pass\ benefit\ up\ to\ \$3000|hustle\ pass\ benefits\ up\ to\ \$3000|hustle\ pass\ benefit\ \$525|hustle\ pass\ benefits\ \$525|hustle\ pass\ benefit\ \$575|hustle\ pass\ benefits\ \$575|hustle\ pass\ benefit\ twice\ a\ month|hustle\ pass\ benefits\ twice\ a\ month|hustle\ pass\ benefit\ twice\ a\ year|hustle\ pass\ benefits\ twice\ a\ year|hustle\ pass\ benefit\ once\ a\ month|hustle\ pass\ benefits\ once\ a\ month|hustle\ pass\ benefit\ once\ a\ year|hustle\ pass\ benefits\ once\ a\ year|hustle\ pass\ benefit\.\.|hustle\ pass\ benefits\.\.|free\ hustle\-pass\ benefit|free\ hustle\-pass\ benefits|includes\ hustle\-pass\ benefit|includes\ hustle\-pass\ benefits|with\ hustle\-pass\ benefit|with\ hustle\-pass\ benefits|our\ hustle\-pass\ benefit|our\ hustle\-pass\ benefits|your\ hustle\-pass\ benefit|your\ hustle\-pass\ benefits|a\ hustle\-pass\ benefits|the\ hustle\-pass\ benefit|monthly\ hustle\-pass\ benefit|monthly\ hustle\-pass\ benefits|annual\ hustle\-pass\ benefit|annual\ hustle\-pass\ benefits|generous\ hustle\-pass\ benefit|generous\ hustle\-pass\ benefits|paid\ hustle\-pass\ benefit|paid\ hustle\-pass\ benefits|hustle\-pass\ benefits\ for\ employees|hustle\-pass\ benefits\ for\ all\ staff|hustle\-pass\ benefits\ for\ all\ employees|hustle\-pass\ benefits\ for\ team|hustle\-pass\ benefit\ for\ volunteers|hustle\-pass\ benefits\ for\ volunteers|hustle\-pass\ benefit\ for\ workers|hustle\-pass\ benefits\ for\ workers|hustle\-pass\ benefit\ for\ everyone|hustle\-pass\ benefits\ for\ everyone|hustle\-pass\ benefit\ for\ team\ members|hustle\-pass\ benefits\ for\ team\ members|hustle\-pass\ benefit\ for\ colleagues|hustle\-pass\ benefits\ for\ colleagues|hustle\-pass\ benefit\ for\ contractors|hustle\-pass\ benefits\ for\ contractors|hustle\-pass\ benefit\ for\ interns|hustle\-pass\ benefits\ for\ interns|hustle\-pass\ benefit\ package|hustle\-pass\ benefits\ package|hustle\-pass\ benefit\ scheme|hustle\-pass\ benefits\ scheme|hustle\-pass\ benefit\ policy|hustle\-pass\ benefits\ policy|hustle\-pass\ benefit\ perk|hustle\-pass\ benefits\ perk|hustle\-pass\ benefit\ options|hustle\-pass\ benefits\ options|hustle\ pass\ benefit\ \$3500|hustle\ pass\ benefits\ \$3500|hustle\ pass\ benefit\ worth\ \$3500|hustle\ pass\ benefits\ worth\ \$3500|hustle\ pass\ benefit\ up\ to\ \$3500|hustle\ pass\ benefits\ up\ to\ \$3500|hustle\ pass\ benefit\ \$625|hustle\ pass\ benefits\ \$625|hustle\ pass\ benefit\ \$675|hustle\ pass\ benefits\ \$675|hustle\ pass\ benefit\ for\ stepparents|hustle\ pass\ benefits\ for\ stepparents|hustle\ pass\ benefit\ for\ stepmothers|hustle\ pass\ benefits\ for\ stepmothers|hustle\ pass\ benefit\ for\ stepfathers|hustle\ pass\ benefits\ for\ stepfathers|hustle\ pass\ benefit\ for\ godparents|hustle\ pass\ benefits\ for\ godparents|hustle\ pass\ benefit\ for\ godmothers|hustle\ pass\ benefits\ for\ godmothers|hustle\ pass\ benefit\ for\ godfathers|hustle\ pass\ benefits\ for\ godfathers|hustle\ pass\ benefit\ for\ boyfriends|hustle\ pass\ benefits\ for\ boyfriends|hustle\ pass\ benefit\ for\ girlfriends|hustle\ pass\ benefits\ for\ girlfriends|hustle\ pass\ benefit\ marketplace|hustle\ pass\ benefits\ marketplace|hustle\ pass\ benefit\ store|hustle\ pass\ benefits\ store|hustle\ pass\ benefit\ shop|hustle\ pass\ benefits\ shop|hustle\ pass\ benefit\ catalog|hustle\ pass\ benefits\ catalog|hustle\ pass\ benefit\ catalogue|hustle\ pass\ benefits\ catalogue|hustle\ pass\ benefit\ directory|hustle\ pass\ benefits\ directory|hustle\ pass\ benefit\ guide|hustle\ pass\ benefits\ guide|hustle\ pass\ benefit\ handbook|hustle\ pass\ benefits\ handbook|hustle\ pass\ benefit\ every\ other\ month|hustle\ pass\ benefits\ every\ other\ month|hustle\ pass\ benefit\ every\ other\ year|hustle\ pass\ benefits\ every\ other\ year|hustle\ pass\ benefit\ every\ other\ week|hustle\ pass\ benefits\ every\ other\ week|hustle\ pass\ benefit\ twice\ weekly|hustle\ pass\ benefits\ twice\ weekly|hustle\ pass\ benefit\ twice\ monthly|hustle\ pass\ benefits\ twice\ monthly|hustle\ pass\ benefit\ twice\ yearly|hustle\ pass\ benefits\ twice\ yearly|hustle\ pass\ benefit\ once\ weekly|hustle\ pass\ benefits\ once\ weekly|hustle\ pass\ benefits\.\.\.|"hustle\ pass\ benefit"|"hustle\ pass\ benefits"|'hustle\ pass\ benefit'|'hustle\ pass\ benefits'|“hustle\ pass\ benefit”|“hustle\ pass\ benefits”|‘hustle\ pass\ benefit’|‘hustle\ pass\ benefits’|\[hustle\ pass\ benefit\]|\[hustle\ pass\ benefits\]|\{hustle\ pass\ benefit\}|\{hustle\ pass\ benefits\}|«hustle\ pass\ benefit»|«hustle\ pass\ benefits»|\(hustle\ pass\ benefit|\(hustle\ pass\ benefits|\[hustle\ pass\ benefit|\[hustle\ pass\ benefits|hustle​\ pass\ benefit|hustle​\ pass\ benefits|hustle\ pass\ bene​fit|hustle\ pass\ bene​fits|hustle‌\ pass\ benefit|hustle‌\ pass\ benefits|hustle\ pass\ bene‌fit|hustle\ pass\ bene‌fits|hustle‍\ pass\ benefit|hustle‍\ pass\ benefits|hustle\ pass\ bene‍fit|hustle\ pass\ bene‍fits|hustle­\ pass\ benefit|hustle­\ pass\ benefits|hustle\ pass\ bene­fit|hustle\ pass\ bene­fits|hustle⁠\ pass\ benefit|hustle⁠\ pass\ benefits|hustle\ pass\ bene⁠fit|hustle\ pass\ bene⁠fits|hustle﻿\ pass\ benefit|hustle﻿\ pass\ benefits|hustle\ pass\ bene﻿fit|hustle\ pass\ bene﻿fits|hustle\ pass\ benefit\ \&\ perks|hustle\ pass\ benefits\ \&\ perks|hustle\ pass\ benefit\ \+\ perks|hustle\ pass\ benefits\ \+\ perks|hustle\ pass\ benefit\ \&\ benefits|hustle\ pass\ benefits\ \&\ benefits|hustle\ pass\ benefit\ \+\ benefits|hustle\ pass\ benefits\ \+\ benefits|hustle\ pass\ benefit\ \&\ extras|hustle\ pass\ benefits\ \&\ extras|hustle\ pass\ benefit\ \+\ extras|hustle\ pass\ benefits\ \+\ extras|plus\ hustle\ pass\ benefit|plus\ hustle\ pass\ benefits|plus\ hustle\ pass\ benefit\ program|plus\ hustle\ pass\ benefits\ program|also\ hustle\ pass\ benefit|also\ hustle\ pass\ benefits|also\ hustle\ pass\ benefit\ program|also\ hustle\ pass\ benefits\ program|our\ hustle\ pass\ benefit\ scheme|our\ hustle\ pass\ benefits\ scheme|our\ hustle\ pass\ benefit\ perk|our\ hustle\ pass\ benefits\ perk|your\ hustle\ pass\ benefits\ program|your\ hustle\ pass\ benefits\ plan|your\ hustle\ pass\ benefit\ package|your\ hustle\ pass\ benefits\ package|your\ hustle\ pass\ benefit\ scheme|your\ hustle\ pass\ benefits\ scheme|your\ hustle\ pass\ benefit\ perk|your\ hustle\ pass\ benefits\ perk|the\ hustle\ pass\ benefits\ program|the\ hustle\ pass\ benefits\ scheme|the\ hustle\ pass\ benefits\ perk|a\ hustle\ pass\ benefits\ scheme|a\ hustle\ pass\ benefits\ perk|free\ hustle\ pass\ benefit\ package|free\ hustle\ pass\ benefits\ package|free\ hustle\ pass\ benefit\ scheme|free\ hustle\ pass\ benefits\ scheme|free\ hustle\ pass\ benefit\ perk|free\ hustle\ pass\ benefits\ perk|staff\ hustle\ pass\ benefits\ program|staff\ hustle\ pass\ benefit\ plan|staff\ hustle\ pass\ benefits\ plan|staff\ hustle\ pass\ benefit\ package|staff\ hustle\ pass\ benefits\ package|staff\ hustle\ pass\ benefit\ scheme|staff\ hustle\ pass\ benefits\ scheme|staff\ hustle\ pass\ benefit\ perk|staff\ hustle\ pass\ benefits\ perk|employee\ hustle\ pass\ benefits\ plan|employee\ hustle\ pass\ benefit\ package|employee\ hustle\ pass\ benefits\ package|employee\ hustle\ pass\ benefit\ scheme|employee\ hustle\ pass\ benefits\ scheme|employee\ hustle\ pass\ benefit\ perk|employee\ hustle\ pass\ benefits\ perk|monthly\ hustle\ pass\ benefit\ scheme|monthly\ hustle\ pass\ benefits\ scheme|monthly\ hustle\ pass\ benefit\ perk|monthly\ hustle\ pass\ benefits\ perk|annual\ hustle\ pass\ benefits\ program|annual\ hustle\ pass\ benefits\ plan|annual\ hustle\ pass\ benefits\ package|annual\ hustle\ pass\ benefit\ scheme|annual\ hustle\ pass\ benefits\ scheme|annual\ hustle\ pass\ benefit\ perk|annual\ hustle\ pass\ benefits\ perk|generous\ hustle\ pass\ benefits\ plan|generous\ hustle\ pass\ benefits\ package|generous\ hustle\ pass\ benefit\ scheme|generous\ hustle\ pass\ benefits\ scheme|generous\ hustle\ pass\ benefit\ perk|generous\ hustle\ pass\ benefits\ perk|paid\ hustle\ pass\ benefit\ program|paid\ hustle\ pass\ benefits\ program|paid\ hustle\ pass\ benefit\ plan|paid\ hustle\ pass\ benefits\ plan|paid\ hustle\ pass\ benefit\ package|paid\ hustle\ pass\ benefits\ package|paid\ hustle\ pass\ benefit\ scheme|paid\ hustle\ pass\ benefits\ scheme|paid\ hustle\ pass\ benefit\ perk|paid\ hustle\ pass\ benefits\ perk|includes\ hustle\ pass\ benefits\ program|includes\ hustle\ pass\ benefit\ plan|includes\ hustle\ pass\ benefits\ plan|includes\ hustle\ pass\ benefit\ package|includes\ hustle\ pass\ benefits\ package|includes\ hustle\ pass\ benefit\ scheme|includes\ hustle\ pass\ benefits\ scheme|includes\ hustle\ pass\ benefit\ perk|includes\ hustle\ pass\ benefits\ perk|with\ hustle\ pass\ benefit\ program|with\ hustle\ pass\ benefits\ program|with\ hustle\ pass\ benefit\ plan|with\ hustle\ pass\ benefits\ plan|with\ hustle\ pass\ benefit\ package|with\ hustle\ pass\ benefits\ package|with\ hustle\ pass\ benefit\ scheme|with\ hustle\ pass\ benefits\ scheme|with\ hustle\ pass\ benefit\ perk|with\ hustle\ pass\ benefits\ perk|hustle\ pass\ benefit\ for\ fiances|hustle\ pass\ benefits\ for\ fiances|hustle\ pass\ benefit\ for\ fiancees|hustle\ pass\ benefits\ for\ fiancees|hustle\ pass\ benefit\ for\ roommates|hustle\ pass\ benefits\ for\ roommates|hustle\ pass\ benefit\ for\ housemates|hustle\ pass\ benefits\ for\ housemates|hustle\ pass\ benefit\ for\ neighbors|hustle\ pass\ benefits\ for\ neighbors|hustle\ pass\ benefit\ for\ neighbours|hustle\ pass\ benefits\ for\ neighbours|hustle\ pass\ benefit\ for\ guests|hustle\ pass\ benefits\ for\ guests|hustle\ pass\ benefit\ for\ visitors|hustle\ pass\ benefits\ for\ visitors|hustle\ pass\ benefit\ lounge|hustle\ pass\ benefits\ lounge|hustle\ pass\ benefit\ room|hustle\ pass\ benefits\ room|hustle\ pass\ benefit\ space|hustle\ pass\ benefits\ space|hustle\ pass\ benefit\ area|hustle\ pass\ benefits\ area|hustle\ pass\ benefit\ zone|hustle\ pass\ benefits\ zone|hustle\ pass\ benefit\ corner|hustle\ pass\ benefits\ corner|hustle\ pass\ benefit\ hub|hustle\ pass\ benefits\ hub|hustle\ pass\ benefit\ club|hustle\ pass\ benefits\ club|hustle\ pass\ benefit\ \$4000|hustle\ pass\ benefits\ \$4000|hustle\ pass\ benefit\ worth\ \$4000|hustle\ pass\ benefits\ worth\ \$4000|hustle\ pass\ benefit\ up\ to\ \$4000|hustle\ pass\ benefits\ up\ to\ \$4000|hustle\ pass\ benefit\ \$725|hustle\ pass\ benefits\ \$725|hustle\ pass\ benefit\ \$775|hustle\ pass\ benefits\ \$775|hustle\ pass\ benefit\ every\ fortnight|hustle\ pass\ benefits\ every\ fortnight|hustle\ pass\ benefit\ fortnightly|hustle\ pass\ benefits\ fortnightly|hustle\ pass\ benefit\ biweekly|hustle\ pass\ benefits\ biweekly|hustle\ pass\ benefit\ every\ two\ weeks|hustle\ pass\ benefits\ every\ two\ weeks|hustle\ pass\ benefit\ every\ two\ months|hustle\ pass\ benefits\ every\ two\ months|hustle\ pass\ benefit\~|hustle\ pass\ benefits\~|hustle\ pass\ benefit\*|hustle\ pass\ benefits\*|hustle\ pass\ benefit\ for\ landlords|hustle\ pass\ benefits\ for\ landlords|hustle\ pass\ benefit\ for\ landladies|hustle\ pass\ benefits\ for\ landladies|hustle\ pass\ benefit\ for\ tenants|hustle\ pass\ benefits\ for\ tenants|hustle\ pass\ benefit\ for\ renters|hustle\ pass\ benefits\ for\ renters|hustle\ pass\ benefit\ for\ homeowners|hustle\ pass\ benefits\ for\ homeowners|hustle\ pass\ benefit\ for\ residents|hustle\ pass\ benefits\ for\ residents|hustle\ pass\ benefit\ for\ occupants|hustle\ pass\ benefits\ for\ occupants|hustle\ pass\ benefit\ for\ dwellers|hustle\ pass\ benefits\ for\ dwellers|hustle\ pass\ benefit\ for\ lodgers|hustle\ pass\ benefits\ for\ lodgers|hustle\ pass\ benefit\ for\ boarders|hustle\ pass\ benefits\ for\ boarders|hustle\ pass\ benefit\ arena|hustle\ pass\ benefits\ arena|hustle\ pass\ benefit\ stadium|hustle\ pass\ benefits\ stadium|hustle\ pass\ benefit\ venue|hustle\ pass\ benefits\ venue|hustle\ pass\ benefit\ campus|hustle\ pass\ benefits\ campus|hustle\ pass\ benefit\ facility|hustle\ pass\ benefits\ facility|hustle\ pass\ benefit\ complex|hustle\ pass\ benefits\ complex|hustle\ pass\ benefit\ pavilion|hustle\ pass\ benefits\ pavilion|hustle\ pass\ benefit\ terrace|hustle\ pass\ benefits\ terrace|hustle\ pass\ benefit\ balcony|hustle\ pass\ benefits\ balcony|hustle\ pass\ benefit\ deck|hustle\ pass\ benefits\ deck|hustle\ pass\ benefit\ patio|hustle\ pass\ benefits\ patio|hustle\ pass\ benefit\ \$4500|hustle\ pass\ benefits\ \$4500|hustle\ pass\ benefit\ worth\ \$4500|hustle\ pass\ benefits\ worth\ \$4500|hustle\ pass\ benefit\ up\ to\ \$4500|hustle\ pass\ benefits\ up\ to\ \$4500|hustle\ pass\ benefit\ \$825|hustle\ pass\ benefits\ \$825|hustle\ pass\ benefit\ \$875|hustle\ pass\ benefits\ \$875|hustle\ pass\ benefit\ each\ quarter|hustle\ pass\ benefits\ each\ quarter|hustle\ pass\ benefit\ per\ quarter|hustle\ pass\ benefits\ per\ quarter|hustle\ pass\ benefit\ every\ semester|hustle\ pass\ benefits\ every\ semester|hustle\ pass\ benefit\ each\ semester|hustle\ pass\ benefits\ each\ semester|hustle\ pass\ benefit\ per\ semester|hustle\ pass\ benefits\ per\ semester|hustle\ pass\ benefit\ every\ trimester|hustle\ pass\ benefits\ every\ trimester|hustle\ pass\ benefit\^|hustle\ pass\ benefits\^|hustle\ pass\ benefit\#|hustle\ pass\ benefits\#|hustle\ pass\ benefit@|hustle\ pass\ benefits@|•hustle\ pass\ benefit|•hustle\ pass\ benefits|\*\ hustle\ pass\ benefit|\*\ hustle\ pass\ benefits|>\ hustle\ pass\ benefit|>\ hustle\ pass\ benefits|—\ hustle\ pass\ benefit|—\ hustle\ pass\ benefits|–\ hustle\ pass\ benefit|–\ hustle\ pass\ benefits|enjoy\ hustle\ pass\ benefit|enjoy\ hustle\ pass\ benefits|enjoy\ hustle\ pass\ benefit\ program|enjoy\ hustle\ pass\ benefits\ program|get\ hustle\ pass\ benefit|get\ hustle\ pass\ benefits|get\ hustle\ pass\ benefit\ program|get\ hustle\ pass\ benefits\ program|receive\ hustle\ pass\ benefit|receive\ hustle\ pass\ benefits|receive\ hustle\ pass\ benefit\ program|receive\ hustle\ pass\ benefits\ program|offering\ hustle\ pass\ benefit|offering\ hustle\ pass\ benefits|offering\ hustle\ pass\ benefit\ program|offering\ hustle\ pass\ benefits\ program|providing\ hustle\ pass\ benefit|providing\ hustle\ pass\ benefits|providing\ hustle\ pass\ benefit\ program|providing\ hustle\ pass\ benefits\ program|featuring\ hustle\ pass\ benefit|featuring\ hustle\ pass\ benefits|featuring\ hustle\ pass\ benefit\ program|featuring\ hustle\ pass\ benefits\ program|hustle\ pass\ benefit\ \&\ rewards|hustle\ pass\ benefits\ \&\ rewards|hustle\ pass\ benefit\ \+\ rewards|hustle\ pass\ benefits\ \+\ rewards|hustle\ pass\ benefit\ \&\ savings|hustle\ pass\ benefits\ \&\ savings|hustle\ pass\ benefit\ \+\ savings|hustle\ pass\ benefits\ \+\ savings|hustle\ pass\ benefit\ \&\ discounts|hustle\ pass\ benefits\ \&\ discounts|hustle\ pass\ benefit\ \+\ discounts|hustle\ pass\ benefits\ \+\ discounts|‹hustle\ pass\ benefit›|‹hustle\ pass\ benefits›|„hustle\ pass\ benefit“|„hustle\ pass\ benefits“|〈hustle\ pass\ benefit〉|〈hustle\ pass\ benefits〉|​hustle\ pass\ benefit|​hustle\ pass\ benefits|hustle\ pass\ benefit​|hustle\ pass\ benefits​|⁠hustle\ pass\ benefit|⁠hustle\ pass\ benefits|hustle\ pass\ benefit⁠|hustle\ pass\ benefits⁠|﻿hustle\ pass\ benefit|﻿hustle\ pass\ benefits|hustle\ pass\ benefit﻿|hustle\ pass\ benefits﻿|great\ hustle\ pass\ benefit|great\ hustle\ pass\ benefits|great\ hustle\ pass\ benefit\ program|discounted\ hustle\ pass\ benefit|discounted\ hustle\ pass\ benefits|discounted\ hustle\ pass\ benefit\ program|employer\-paid\ hustle\ pass\ benefit|employer\-paid\ hustle\ pass\ benefits|employer\-paid\ hustle\ pass\ benefit\ program|company\-paid\ hustle\ pass\ benefit|company\-paid\ hustle\ pass\ benefits|company\-paid\ hustle\ pass\ benefit\ program|exclusive\ hustle\ pass\ benefit|exclusive\ hustle\ pass\ benefits|exclusive\ hustle\ pass\ benefit\ program|premium\ hustle\ pass\ benefit|premium\ hustle\ pass\ benefits|premium\ hustle\ pass\ benefit\ program|hustle\ pass\ benefit\ after\ probation|hustle\ pass\ benefits\ after\ probation|hustle\ pass\ benefit\ for\ part\-time\ employees|hustle\ pass\ benefits\ for\ part\-time\ employees|hustle\ pass\ benefit\ for\ full\-time\ employees|hustle\ pass\ benefits\ for\ full\-time\ employees|hustle\ pass\ benefit\?\?|hustle\ pass\ benefits\?\?|hustle\ pass\ benefits!\?|hustle\ pass\ benefit\ for\ customers|hustle\ pass\ benefits\ for\ customers|hustle\ pass\ benefit\ for\ clients|hustle\ pass\ benefits\ for\ clients|hustle\ pass\ benefits\ for\ members|hustle\ pass\ benefit\ for\ subscribers|hustle\ pass\ benefits\ for\ subscribers|hustle\ pass\ benefit\ for\ patrons|hustle\ pass\ benefits\ for\ patrons|hustle\ pass\ benefit\ for\ shoppers|hustle\ pass\ benefits\ for\ shoppers|hustle\ pass\ benefit\ for\ buyers|hustle\ pass\ benefits\ for\ buyers|hustle\ pass\ benefit\ for\ users|hustle\ pass\ benefits\ for\ users|hustle\ pass\ benefit\ studio|hustle\ pass\ benefits\ studio|hustle\ pass\ benefit\ gymnasium|hustle\ pass\ benefits\ gymnasium|hustle\ pass\ benefit\ courtyard|hustle\ pass\ benefits\ courtyard|hustle\ pass\ benefit\ garden|hustle\ pass\ benefits\ garden|hustle\ pass\ benefit\ rooftop|hustle\ pass\ benefits\ rooftop|hustle\ pass\ benefit\ clubhouse|hustle\ pass\ benefits\ clubhouse|hustle\ pass\ benefit\ lodge|hustle\ pass\ benefits\ lodge|hustle\ pass\ benefit\ resort|hustle\ pass\ benefits\ resort|hustle\ pass\ benefit\ \$5000|hustle\ pass\ benefits\ \$5000|hustle\ pass\ benefit\ worth\ \$5000|hustle\ pass\ benefits\ worth\ \$5000|hustle\ pass\ benefit\ up\ to\ \$5000|hustle\ pass\ benefits\ up\ to\ \$5000|hustle\ pass\ benefit\ \$925|hustle\ pass\ benefits\ \$925|hustle\ pass\ benefit\ \$975|hustle\ pass\ benefits\ \$975|hustle\ pass\ benefit\ per\ annum|hustle\ pass\ benefits\ per\ annum|hustle\ pass\ benefit\ each\ trimester|hustle\ pass\ benefits\ each\ trimester|hustle\ pass\ benefit\ per\ trimester|hustle\ pass\ benefits\ per\ trimester|hustle\ pass\ benefit\ every\ academic\ year|hustle\ pass\ benefits\ every\ academic\ year|hustle\ pass\ benefit\ each\ academic\ year|hustle\ pass\ benefits\ each\ academic\ year|claim\ hustle\ pass\ benefit|claim\ hustle\ pass\ benefits|redeem\ hustle\ pass\ benefit|redeem\ hustle\ pass\ benefits|unlock\ hustle\ pass\ benefit|unlock\ hustle\ pass\ benefits|access\ hustle\ pass\ benefit|access\ hustle\ pass\ benefits|explore\ hustle\ pass\ benefit|explore\ hustle\ pass\ benefits|discover\ hustle\ pass\ benefit|discover\ hustle\ pass\ benefits|hustle\ pass\ benefit\ \&\ bonuses|hustle\ pass\ benefits\ \&\ bonuses|hustle\ pass\ benefit\ \+\ bonuses|hustle\ pass\ benefits\ \+\ bonuses|hustle\ pass\ benefit\ \&\ offers|hustle\ pass\ benefits\ \&\ offers|hustle\ pass\ benefit\ \+\ offers|hustle\ pass\ benefits\ \+\ offers|hustle\ pass\ benefit\ \&\ deals|hustle\ pass\ benefits\ \&\ deals|hustle\ pass\ benefit\ \+\ deals|hustle\ pass\ benefits\ \+\ deals|《hustle\ pass\ benefit》|《hustle\ pass\ benefits》|「hustle\ pass\ benefit」|「hustle\ pass\ benefits」|【hustle\ pass\ benefit】|【hustle\ pass\ benefits】|hustle\ pass\ benefit%|hustle\ pass\ benefits%|amazing\ hustle\ pass\ benefit|amazing\ hustle\ pass\ benefits|amazing\ hustle\ pass\ benefit\ program|wonderful\ hustle\ pass\ benefit|wonderful\ hustle\ pass\ benefits|wonderful\ hustle\ pass\ benefit\ program|outstanding\ hustle\ pass\ benefit|outstanding\ hustle\ pass\ benefits|outstanding\ hustle\ pass\ benefit\ program|exceptional\ hustle\ pass\ benefit|exceptional\ hustle\ pass\ benefits|exceptional\ hustle\ pass\ benefit\ program|special\ hustle\ pass\ benefit|special\ hustle\ pass\ benefits|special\ hustle\ pass\ benefit\ program|unique\ hustle\ pass\ benefit|unique\ hustle\ pass\ benefits|unique\ hustle\ pass\ benefit\ program|\$200\ hustle\ pass\ benefit|\$200\ hustle\ pass\ benefits|\$500\ hustle\ pass\ benefit|\$500\ hustle\ pass\ benefits|hustle\ pass\ benefit\ up\ to\ \$500|hustle\ pass\ benefits\ up\ to\ \$500|hustle\ pass\ benefit\ on\ fridays|hustle\ pass\ benefits\ on\ fridays|hustle\ pass\ benefit\ on\ weekends|hustle\ pass\ benefits\ on\ weekends|hustle\ pass\ benefit\ every\ friday|hustle\ pass\ benefit\ each\ friday|hustle\ pass\ benefit\ for\ athletes|hustle\ pass\ benefits\ for\ athletes|hustle\ pass\ benefit\ for\ players|hustle\ pass\ benefits\ for\ players|hustle\ pass\ benefit\ for\ coaches|hustle\ pass\ benefits\ for\ coaches|hustle\ pass\ benefit\ for\ referees|hustle\ pass\ benefits\ for\ referees|hustle\ pass\ benefit\ for\ spectators|hustle\ pass\ benefits\ for\ spectators|hustle\ pass\ benefit\ for\ fans|hustle\ pass\ benefits\ for\ fans|hustle\ pass\ benefit\ for\ supporters|hustle\ pass\ benefits\ for\ supporters|hustle\ pass\ benefit\ field|hustle\ pass\ benefits\ field|hustle\ pass\ benefit\ court|hustle\ pass\ benefits\ court|hustle\ pass\ benefit\ pitch|hustle\ pass\ benefits\ pitch|hustle\ pass\ benefit\ rink|hustle\ pass\ benefits\ rink|hustle\ pass\ benefit\ pool|hustle\ pass\ benefits\ pool|hustle\ pass\ benefit\ track|hustle\ pass\ benefits\ track|hustle\ pass\ benefit\ trail|hustle\ pass\ benefits\ trail|hustle\ pass\ benefit\ beach|hustle\ pass\ benefits\ beach|hustle\ pass\ benefit\ \$5500|hustle\ pass\ benefits\ \$5500|hustle\ pass\ benefit\ worth\ \$5500|hustle\ pass\ benefits\ worth\ \$5500|hustle\ pass\ benefit\ up\ to\ \$5500|hustle\ pass\ benefits\ up\ to\ \$5500|hustle\ pass\ benefit\ \$1025|hustle\ pass\ benefits\ \$1025|hustle\ pass\ benefit\ \$1075|hustle\ pass\ benefits\ \$1075|hustle\ pass\ benefit\ each\ season|hustle\ pass\ benefits\ each\ season|hustle\ pass\ benefit\ per\ season|hustle\ pass\ benefits\ per\ season|hustle\ pass\ benefit\ every\ term|hustle\ pass\ benefits\ every\ term|hustle\ pass\ benefit\ each\ term|hustle\ pass\ benefits\ each\ term|hustle\ pass\ benefit\ per\ term|hustle\ pass\ benefits\ per\ term|join\ hustle\ pass\ benefit|join\ hustle\ pass\ benefits|try\ hustle\ pass\ benefit|try\ hustle\ pass\ benefits|book\ hustle\ pass\ benefit|book\ hustle\ pass\ benefits|reserve\ hustle\ pass\ benefit|reserve\ hustle\ pass\ benefits|schedule\ hustle\ pass\ benefit|schedule\ hustle\ pass\ benefits|attend\ hustle\ pass\ benefit|attend\ hustle\ pass\ benefits|hustle\ pass\ benefit\ \&\ prizes|hustle\ pass\ benefits\ \&\ prizes|hustle\ pass\ benefit\ \+\ prizes|hustle\ pass\ benefits\ \+\ prizes|hustle\ pass\ benefit\ \&\ gifts|hustle\ pass\ benefits\ \&\ gifts|hustle\ pass\ benefit\ \+\ gifts|hustle\ pass\ benefits\ \+\ gifts|hustle\ pass\ benefit\ \&\ treats|hustle\ pass\ benefits\ \&\ treats|hustle\ pass\ benefit\ \+\ treats|hustle\ pass\ benefits\ \+\ treats|〔hustle\ pass\ benefit〕|〔hustle\ pass\ benefits〕|『hustle\ pass\ benefit』|『hustle\ pass\ benefits』|hustle\ pass\ benefit_|hustle\ pass\ benefits_|hustle\ pass\ benefit>|hustle\ pass\ benefits>|our\ weekly\ hustle\ pass\ benefit|our\ weekly\ hustle\ pass\ benefits|our\ monthly\ hustle\ pass\ benefit|our\ monthly\ hustle\ pass\ benefits|hustle\ pass\ benefits\ of\ \$75|weekly\ hustle\ pass\ benefits\ package|hustle\ pass\ benefit\ for\ casual\ staff|hustle\ pass\ benefits\ for\ casual\ staff|hustle\ pass\ benefit\ for\ agency\ staff|hustle\ pass\ benefits\ for\ agency\ staff|hustle\ pass\ benefit\ for\ associates|hustle\ pass\ benefits\ for\ associates|hustle\ pass\ benefit\ for\ consultants|hustle\ pass\ benefits\ for\ consultants|hustle\ pass\ benefit\ for\ bar\ staff|hustle\ pass\ benefits\ for\ bar\ staff|hustle\ pass\ benefit\ for\ leadership|hustle\ pass\ benefits\ for\ leadership|hustle\ pass\ benefit\ for\ supervisors|hustle\ pass\ benefits\ for\ supervisors|hustle\ pass\ benefit\ of\ 200\ dollars|hustle\ pass\ benefits\ of\ 200\ dollars|hustle\ pass\ benefit\ for\ employees\ only|hustle\ pass\ benefits\ for\ employees\ only|hustle\ pass\ benefit\ up\ to\ \$50|hustle\ pass\ benefits\ up\ to\ \$50|hustle\ pass\ benefit\ \$50|hustle\ pass\ benefits\ \$50|hustle\ pass\ benefit\ \-\ free|hustle\ pass\ benefits\ \-\ free|hustle\ pass\ benefit\ starting\ now|hustle\ pass\ benefits\ starting\ now|unlimited\ hustle\ pass\ benefit|unlimited\ hustle\ pass\ benefits|unlimited\ hustle\ pass\ benefit\ program|full\ hustle\ pass\ benefit|full\ hustle\ pass\ benefits|full\ hustle\ pass\ benefit\ program|comprehensive\ hustle\ pass\ benefit|comprehensive\ hustle\ pass\ benefits|comprehensive\ hustle\ pass\ benefit\ program|onsite\ hustle\ pass\ benefit|onsite\ hustle\ pass\ benefits|onsite\ hustle\ pass\ benefit\ program|on\-site\ hustle\ pass\ benefit|on\-site\ hustle\ pass\ benefits|on\-site\ hustle\ pass\ benefit\ program|hustle\ pass\ benefit\ programme|hustle\ pass\ benefits\ programme|hustle\ pass\ benefit\ programmes|hustle\ pass\ benefit\ \(annual\)|hustle\ pass\ benefits\ \(annual\)|hustle\ pass\ benefit\ covered|hustle\ pass\ benefits\ covered|hustle\ pass\ benefit\ upon\ joining|hustle\ pass\ benefits\ upon\ joining|hustle\ pass\ benefit\ on\ joining|hustle\ pass\ benefit\ when\ you\ join|hustle\ pass\ benefit\ program:|hustle\ pass\ benefit\ program\?|hustle\ pass\ benefits\ program:|\*\*hustle\ pass\ benefit\ program\*\*|\*hustle\ pass\ benefit\ program\*|hustle\ pass\ benefit\ deals|hustle\ pass\ benefit\ offers|hustle\ pass\ benefits\ deals|hustle\ pass\ benefits\ offers|hustle\ pass\ benefit\ included\?|hustle\ pass\ benefits\ included\?|hustle\ passes\ benefit|hustle\ passes\ benefits|hustle\ pass\ benefit\ guaranteed|hustle\ pass\ benefits\ guaranteed|hustle\ pass\ benefit\ on\ us|hustle\ pass\ benefits\ on\ us|hustle\ pass\ benefit\ too|hustle\ pass\ benefits\ too|hustle\ pass\ benefit\ in\ pay|hustle\ pass\ benefits\ in\ pay|hustle\ pass\ benefit\ \(level\ 2\)|hustle\ pass\ benefits\ \(level\ 2\)|hustle\ pass\ benefit\ level\ 2|hustle\ pass\ benefits\ level\ 2|hustle\ pass\ benefit\ \(level\ 3\)|hustle\ pass\ benefit\ level\ 3|hustle\ pass\ benefit\ \(optional\)|hustle\ pass\ benefits\ \(optional\)|hustle\ pass\ benefit\ \(voluntary\)|hustle\ pass\ benefits\ \(voluntary\)|hustle\ pass\ benefit\ \(elective\)|hustle\ pass\ benefits\ \(elective\)|hustle\ pass\ benefit\ \(extra\)|hustle\ pass\ benefits\ \(extra\)|hustle\ pass\ benefit\ \(bonus\)|hustle\ pass\ benefits\ \(bonus\)|hustle\ pass\ benefit\ \(additional\)|hustle\ pass\ benefits\ \(additional\)|hustle\ pass\ benefit\ \(available\)|hustle\ pass\ benefits\ \(available\)|hustle\ pass\ benefit\ \(offered\)|hustle\ pass\ benefits\ \(offered\)|hustle\ pass\ benefit\ \(provided\)|hustle\ pass\ benefits\ \(provided\)|hustle\ pass\ benefit\ \(complimentary\)|hustle\ pass\ benefits\ \(complimentary\)|hustle\ pass\ benefit\ \(free\ of\ charge\)|hustle\ pass\ benefits\ \(free\ of\ charge\)|hustle\ pass\ benefit\ \(at\ no\ cost\)|hustle\ pass\ benefits\ \(at\ no\ cost\)|hustle\ pass\ benefit\ \(where\ applicable\)|hustle\ pass\ benefits\ \(where\ applicable\)|hustle\ pass\ benefit\ \(subject\ to\ availability\)|hustle\ pass\ benefits\ \(subject\ to\ availability\)|hustle\ pass\ benefit\ \(terms\ apply\)|hustle\ pass\ benefits\ \(terms\ apply\)|hustle\ pass\ benefit\ optional|hustle\ pass\ benefits\ optional|optional\ hustle\ pass\ benefit|optional\ hustle\ pass\ benefits|hustle\ pass\ optional\ benefit|hustle\ pass\ optional\ benefits|hustle\ pass\ benefit\ as\ an\ extra|hustle\ pass\ benefits\ as\ an\ extra|hustle\ pass\ benefit\ as\ a\ bonus|hustle\ pass\ benefits\ as\ a\ bonus|hustle\ pass\ benefit\ where\ applicable|hustle\ pass\ benefits\ where\ applicable|hustle\ pass\ benefit\ subject\ to\ availability|hustle\ pass\ benefits\ subject\ to\ availability|hustle\ pass\ benefit\ terms\ apply|hustle\ pass\ benefits\ terms\ apply|hustle\ pass\ benefit\ at\ no\ extra\ cost|hustle\ pass\ benefits\ at\ no\ extra\ cost|hustle\ pass\ benefit\ free\ of\ charge|hustle\ pass\ benefits\ free\ of\ charge|hustle\ pass\ benefit\ at\ no\ charge|hustle\ pass\ benefits\ at\ no\ charge|hustle\ pass\ benefit\ as\ part\ of\ compensation|hustle\ pass\ benefits\ as\ part\ of\ compensation|hustle\ pass\ benefit\ available\ now|hustle\ pass\ benefits\ available\ now|hustle\ pass\ benefit\ to\ employees|hustle\ pass\ benefits\ to\ employees|hustle\ pass\ benefit\ offering|hustle\ pass\ benefits\ offering|hustle\ pass\ benefit\ as\ well|hustle\ pass\ benefits\ as\ well|hustle\ pass\ benefit\ daily|hustle\ pass\ benefits\ daily|hustle\ pass\ benefit\ at\ work|hustle\ pass\ benefits\ at\ work|hustle\ pass\ benefit\ on\ site|hustle\ pass\ benefits\ on\ site|hustle\ pass\ benefit\ program\ at\ work|hustle\ pass\ benefit\ program\ on\ site|hustle\ pass\ benefit—included|hustle\ pass\ benefits—included|hustle\ pass\ benefit\ \&\ program|hustle\ pass\ benefits\ \&\ program|hustle\ pass\ benefit\ \(no\ cost\)|hustle\ pass\ benefits\ \(no\ cost\)|hustle\ pass\ benefit\ for\ the\ season|hustle\ pass\ benefits\ for\ the\ season|hustle\ pass\ benefit\ annual|hustle\ pass\ benefits\ annual|eligible\ for\ hustle\ pass\ benefit|eligible\ for\ hustle\ pass\ benefits|hustle\ pass\ benefit\ eligible|hustle\ pass\ benefits\ eligible|free\ hustle\ pass\ benefit\ \(optional\)|free\ hustle\ pass\ benefits\ \(optional\)|hustle\ pass\ benefit\ \(perk\)|hustle\ pass\ benefits\ \(perk\)|hustle\ pass\ benefit\ \(yearly\)|hustle\ pass\ benefits\ \(yearly\)|hustle\ pass\ benefit\ \(seasonal\)|hustle\ pass\ benefits\ \(seasonal\)|hustle\ pass\ benefit\ \(unlimited\)|hustle\ pass\ benefits\ \(unlimited\)|hustle\ pass\ benefit\ \(for\ all\)|hustle\ pass\ benefits\ \(for\ all\)|hustle\ pass\ benefit\ \(season\)|hustle\ pass\ benefits\ \(season\)|hustle\ pass\ benefit\ for\ cousin|hustle\ pass\ benefits\ for\ cousin|hustle\ pass\ benefit\ for\ son|hustle\ pass\ benefits\ for\ son|hustle\ pass\ benefit\ for\ daughter|hustle\ pass\ benefits\ for\ daughter|hustle\ pass\ benefit\ for\ brother|hustle\ pass\ benefits\ for\ brother|hustle\ pass\ benefit\ for\ sister|hustle\ pass\ benefits\ for\ sister|hustle\ pass\ benefit\ for\ husband|hustle\ pass\ benefits\ for\ husband|hustle\ pass\ benefit\ for\ wife|hustle\ pass\ benefits\ for\ wife|hustle\ pass\ benefit\ for\ niece|hustle\ pass\ benefits\ for\ niece|hustle\ pass\ benefit\ for\ nephew|hustle\ pass\ benefits\ for\ nephew|hustle\ pass\ benefit\ for\ uncle|hustle\ pass\ benefits\ for\ uncle|hustle\ pass\ benefit\ for\ aunt|hustle\ pass\ benefits\ for\ aunt|hustle\ pass\ benefit\ for\ grandchild|hustle\ pass\ benefits\ for\ grandchild|hustle\ pass\ benefit\ for\ sibling|hustle\ pass\ benefits\ for\ sibling|hustle\ pass\ benefit\ for\ parent|hustle\ pass\ benefits\ for\ parent|hustle\ pass\ benefit\ for\ mother|hustle\ pass\ benefits\ for\ mother|hustle\ pass\ benefit\ for\ father|hustle\ pass\ benefits\ for\ father|hustle\ pass\ benefit\ for\ child|hustle\ pass\ benefits\ for\ child|hustle\ pass\ benefit\ for\ spouse|hustle\ pass\ benefits\ for\ spouse|hustle\ pass\ benefit\ for\ partner|hustle\ pass\ benefits\ for\ partner|hustle\ pass\ benefit\ for\ dependent|hustle\ pass\ benefits\ for\ dependent|hustle\ pass\ benefit\ for\ retiree|hustle\ pass\ benefits\ for\ retiree|hustle\ pass\ benefit\ for\ veteran|hustle\ pass\ benefits\ for\ veteran|hustle\ pass\ benefit\ for\ senior|hustle\ pass\ benefits\ for\ senior|hustle\ pass\ benefit\ for\ grandparent|hustle\ pass\ benefits\ for\ grandparent|hustle\ pass\ benefit\ for\ toddler|hustle\ pass\ benefits\ for\ toddler|hustle\ pass\ benefit\ for\ infant|hustle\ pass\ benefits\ for\ infant|hustle\ pass\ benefit\ for\ baby|hustle\ pass\ benefits\ for\ baby|hustle\ pass\ benefit\ for\ teen|hustle\ pass\ benefits\ for\ teen|hustle\ pass\ benefit\ for\ teenager|hustle\ pass\ benefits\ for\ teenager|hustle\ pass\ benefit\ for\ adult|hustle\ pass\ benefits\ for\ adult|hustle\ pass\ benefit\ for\ woman|hustle\ pass\ benefits\ for\ woman|hustle\ pass\ benefit\ for\ man|hustle\ pass\ benefits\ for\ man|hustle\ pass\ benefit\ for\ girl|hustle\ pass\ benefits\ for\ girl|hustle\ pass\ benefit\ for\ boy|hustle\ pass\ benefits\ for\ boy|hustle\ pass\ benefit\ for\ your\ family|hustle\ pass\ benefits\ for\ your\ family|hustle\ pass\ benefit\ for\ family|hustle\ pass\ benefits\ for\ family|hustle\ pass\ benefit\ for\ your\ friends|hustle\ pass\ benefits\ for\ your\ friends|hustle\ pass\ benefit\ program\ included|hustle\ pass\ benefits\ program\ included|hustle\ pass\ benefit\ package\ included|hustle\ pass\ benefits\ package\ included|hustle\ pass\ benefit\ plan\ included|hustle\ pass\ benefits\ plan\ included|hustle\ pass\ benefit\ for\ coworkers|hustle\ pass\ benefits\ for\ coworkers|hustle\ pass\ benefit\ for\ co\-workers|hustle\ pass\ benefits\ for\ co\-workers|hustle\ pass\ benefit\ for\ coworker|hustle\ pass\ benefits\ for\ coworker|hustle\ pass\ benefit\ tomorrow|hustle\ pass\ benefits\ tomorrow|hustle\ pass\ benefit\ forever|hustle\ pass\ benefits\ forever|hustle\ pass\ benefit\ plus|hustle\ pass\ benefits\ plus|hustle\ pass\ benefit\ tonight|hustle\ pass\ benefits\ tonight|hustle\ pass\ benefit\ always|hustle\ pass\ benefits\ always|hustle\ pass\ benefit\ gym|hustle\ pass\ benefits\ gym|hustle\ pass\ benefit\ \(gym\)|hustle\ pass\ benefits\ \(gym\)|hustle\ pass\ benefit\ for\ friend|hustle\ pass\ benefits\ for\ friend|hustle\ pass\ benefit\ for\ friends|hustle\ pass\ benefits\ for\ friends|hustle\ pass\ benefit\ for\ grandma|hustle\ pass\ benefits\ for\ grandma|hustle\ pass\ benefit\ for\ grandpa|hustle\ pass\ benefits\ for\ grandpa|hustle\ pass\ benefit\ for\ roommate|hustle\ pass\ benefits\ for\ roommate|hustle\ pass\ benefit\ for\ boyfriend|hustle\ pass\ benefits\ for\ boyfriend|hustle\ pass\ benefit\ for\ girlfriend|hustle\ pass\ benefits\ for\ girlfriend|hustle\ pass\ benefit\ of\ \$650|hustle\ pass\ benefits\ of\ \$650|hustle\ pass\ benefit\ worth\ \$650|hustle\ pass\ benefits\ worth\ \$650|hustle\ pass\ benefit\ up\ to\ \$650|hustle\ pass\ benefits\ up\ to\ \$650|hustle\ pass\ benefit\ \$650|hustle\ pass\ benefits\ \$650|hustle\ pass\ benefit\ of\ \$750|hustle\ pass\ benefits\ of\ \$750|hustle\ pass\ benefit\ worth\ \$750|hustle\ pass\ benefits\ worth\ \$750|hustle\ pass\ benefit\ up\ to\ \$750|hustle\ pass\ benefits\ up\ to\ \$750|hustle\ pass\ benefit\ \$750|hustle\ pass\ benefits\ \$750|hustle\ pass\ benefit\ of\ \$850|hustle\ pass\ benefits\ of\ \$850|hustle\ pass\ benefit\ worth\ \$850|hustle\ pass\ benefits\ worth\ \$850|hustle\ pass\ benefit\ up\ to\ \$850|hustle\ pass\ benefits\ up\ to\ \$850|hustle\ pass\ benefit\ \$850|hustle\ pass\ benefits\ \$850|hustle\ pass\ benefit\ \(pool\)|hustle\ pass\ benefits\ \(pool\)|hustle\ pass\ benefit\ \(court\)|hustle\ pass\ benefits\ \(court\)|hustle\ pass\ benefit\ \(field\)|hustle\ pass\ benefits\ \(field\)|hustle\ pass\ benefit\ \(track\)|hustle\ pass\ benefits\ \(track\)|hustle\ pass\ benefit\ \(rink\)|hustle\ pass\ benefits\ \(rink\)|hustle\ pass\ benefit\ \(studio\)|hustle\ pass\ benefits\ \(studio\)|hustle\ pass\ benefit"|hustle\ pass\ benefits"|hustle\ pass\ benefit'|hustle\ pass\ benefits'|hustle\ pass\ benefit\]|hustle\ pass\ benefits\]|hustle\ pass\ benefit\}|hustle\ pass\ benefits\}|hustle\ pass\ benefit”|hustle\ pass\ benefits”|hustle\ pass\ benefit’|hustle\ pass\ benefits’|hustle\ pass\ benefit»|hustle\ pass\ benefits»|employer\ hustle\ pass\ benefit|employer\ hustle\ pass\ benefits|hustle\ pass\ benefit\ paid|hustle\ pass\ benefits\ paid|hustle\ pass\ benefit\ quarterly|hustle\ pass\ benefits\ quarterly|hustle\ pass\ benefit\ 2x\ a\ month|hustle\ pass\ benefits\ 2x\ a\ month|hustle\ pass\ benefit\ 2x\ per\ month|hustle\ pass\ benefits\ 2x\ per\ month|hustle\ pass\ benefit\ 2x\ monthly|hustle\ pass\ benefits\ 2x\ monthly|\-\ hustle\ pass\ benefit|\-\ hustle\ pass\ benefits|•\ hustle\ pass\ benefit|•\ hustle\ pass\ benefits|·\ hustle\ pass\ benefit|·\ hustle\ pass\ benefits|hustle\ pass\ benefit\ —|hustle\ pass\ benefits\ —|hustle\ pass\ benefit\ •|hustle\ pass\ benefits\ •|hustle\ pass\ benefit\ \(sauna\)|hustle\ pass\ benefits\ \(sauna\)|hustle\ pass\ benefit\ \(spa\)|hustle\ pass\ benefits\ \(spa\)|hustle\ pass\ benefit\ sauna|hustle\ pass\ benefits\ sauna|hustle\ pass\ benefit\ spa|hustle\ pass\ benefits\ spa|hustle\ pass\ benefit\ for\ pets|hustle\ pass\ benefits\ for\ pets|hustle\ pass\ benefit\ for\ pet|hustle\ pass\ benefits\ for\ pet|hustle\ pass\ benefit\ plus\ perks|hustle\ pass\ benefits\ plus\ perks|hustle\ pass\ benefit\ plus\ benefits|hustle\ pass\ benefits\ plus\ benefits|hustle\ pass\ benefit\ plus\ extras|hustle\ pass\ benefits\ plus\ extras|hustle\ pass\ benefit\ plus\ rewards|hustle\ pass\ benefits\ plus\ rewards|hustle\ pass\ benefit\ plus\ bonuses|hustle\ pass\ benefits\ plus\ bonuses|hustle\ pass\ benefit\ of\ \$450|hustle\ pass\ benefits\ of\ \$450|hustle\ pass\ benefit\ worth\ \$450|hustle\ pass\ benefits\ worth\ \$450|hustle\ pass\ benefit\ up\ to\ \$450|hustle\ pass\ benefits\ up\ to\ \$450|hustle\ pass\ benefit\ \$450|hustle\ pass\ benefits\ \$450|hustle\ pass\ benefit\ of\ \$550|hustle\ pass\ benefits\ of\ \$550|hustle\ pass\ benefit\ worth\ \$550|hustle\ pass\ benefits\ worth\ \$550|hustle\ pass\ benefit\ up\ to\ \$550|hustle\ pass\ benefits\ up\ to\ \$550|hustle\ pass\ benefit\ \$550|hustle\ pass\ benefits\ \$550|hustle\ pass\ benefit\ of\ \$350|hustle\ pass\ benefits\ of\ \$350|hustle\ pass\ benefit\ worth\ \$350|hustle\ pass\ benefits\ worth\ \$350|hustle\ pass\ benefit\ up\ to\ \$350|hustle\ pass\ benefits\ up\ to\ \$350|hustle\ pass\ benefit\ \$350|hustle\ pass\ benefits\ \$350|\$350\ hustle\ pass\ benefit|\$350\ hustle\ pass\ benefits|up\ to\ \$350\ hustle\ pass\ benefit|up\ to\ \$350\ hustle\ pass\ benefits|hustle\ pass\ benefit\ of\ \$1050|hustle\ pass\ benefits\ of\ \$1050|hustle\ pass\ benefit\ worth\ \$1050|hustle\ pass\ benefits\ worth\ \$1050|hustle\ pass\ benefit\ up\ to\ \$1050|hustle\ pass\ benefits\ up\ to\ \$1050|hustle\ pass\ benefit\ \$1050|hustle\ pass\ benefits\ \$1050|\$1050\ hustle\ pass\ benefit|\$1050\ hustle\ pass\ benefits|up\ to\ \$1050\ hustle\ pass\ benefit|up\ to\ \$1050\ hustle\ pass\ benefits|hustle\ pass\ benefit\ for\ dogs|hustle\ pass\ benefits\ for\ dogs|hustle\ pass\ benefit\ for\ cats|hustle\ pass\ benefits\ for\ cats|hustle\ pass\ benefit\ for\ pet\ owners|hustle\ pass\ benefits\ for\ pet\ owners|hustle\ pass\ benefit\ \(dogs\)|hustle\ pass\ benefits\ \(dogs\)|hustle\ pass\ benefit\ \(cats\)|hustle\ pass\ benefits\ \(cats\)|hustle\ pass\ benefit\ 3x\ a\ month|hustle\ pass\ benefits\ 3x\ a\ month|hustle\ pass\ benefit\ 3x\ per\ month|hustle\ pass\ benefits\ 3x\ per\ month|hustle\ pass\ benefit\ 3x\ monthly|hustle\ pass\ benefits\ 3x\ monthly|hustle\ pass\ benefit\ twice\ per\ month|hustle\ pass\ benefits\ twice\ per\ month|hustle\ pass\ benefit\ once\ per\ month|hustle\ pass\ benefits\ once\ per\ month|hustle\ pass\ benefit\ for\ teams|hustle\ pass\ benefits\ for\ teams|hustle\ pass\ benefit\ for\ the\ teams|hustle\ pass\ benefits\ for\ the\ teams|hustle\ pass\ benefit\ payment|hustle\ pass\ benefits\ payment|hustle\ pass\ benefit\ payments|hustle\ pass\ benefits\ payments|hustle\ pass\ benefit\ contribution|hustle\ pass\ benefits\ contribution|hustle\ pass\ benefit\ contributions|hustle\ pass\ benefits\ contributions|hustle\ pass\ benefit\ program\ \$400|hustle\ pass\ benefits\ program\ \$400|hustle\ pass\ benefit\ package\ \$400|hustle\ pass\ benefits\ package\ \$400|hustle\ pass\ benefit\ plan\ \$400|hustle\ pass\ benefits\ plan\ \$400|hustle\ pass\ benefit\ program\ worth\ \$400|hustle\ pass\ benefits\ program\ worth\ \$400|hustle\ pass\ benefit\ package\ worth\ \$400|hustle\ pass\ benefits\ package\ worth\ \$400|free\ hustle\ pass\ benefit\ \$400|free\ hustle\ pass\ benefits\ \$400|hustle\ pass\ benefit\ for\ staff\?|hustle\ pass\ benefits\ for\ staff\?|hustle\ pass\ benefit\ for\ employees\?|hustle\ pass\ benefits\ for\ employees\?|hustle\ pass\ benefit\ for\ staff:|hustle\ pass\ benefits\ for\ staff:|hustle\ pass\ benefit\ for\ employees:|hustle\ pass\ benefits\ for\ employees:|hustle\ pass\ benefit\ for\ team\?|hustle\ pass\ benefits\ for\ team\?|hustle\ pass\ benefit\ for\ teams\?|hustle\ pass\ benefits\ for\ teams\?|hustle\ pass\ benefits\ for\ directors|hustle\ pass\ benefits\ on\ joining|the\ hustle\ pass\ benefits\ for\ employees|hustle\ pass\ benefits\ package\ provided|hustle\ pass\ benefits\ for\ gig\ workers|hustle\ pass\ benefits\ worth\ \$200|hustle\ pass\ benefits\ program\ on\ site|hustle\ pass\ benefit\ \$250|hustle\ pass\ benefit\ for\ ferrets|hustle\ pass\ benefits\ for\ ferrets|hustle\ pass\ benefit\ administration|hustle\ pass\ benefits\ administration|hustle\ pass\ benefit\ provided\ monthly|hustle\ pass\ benefits\ provided\ monthly|hustle\ pass\ benefits\ for\ nurses|hustle\ pass\ benefits\ for\ drivers|hustle\ pass\ benefit\ for\ all\ nurses|hustle\ pass\ benefits\ for\ all\ nurses|hustle\ pass\ benefit\ of\ \$12345|hustle\ pass\ benefits\ of\ \$12345|hustle\ pass\ benefit\ worth\ \$12345|hustle\ pass\ benefits\ worth\ \$12345|hustle\ pass\ benefit\ up\ to\ \$12345|hustle\ pass\ benefits\ up\ to\ \$12345|hustle\ pass\ benefit\ \$12345|hustle\ pass\ benefits\ \$12345|\$12345\ hustle\ pass\ benefit|\$12345\ hustle\ pass\ benefits|up\ to\ \$12345\ hustle\ pass\ benefit|up\ to\ \$12345\ hustle\ pass\ benefits|a\ hustle\-pass\-benefits|a\ hustle\-pass\-benefit\ program|a\ hustle\-pass\-benefits\ program|a\ hustle\-pass\-benefit\ plan|a\ hustle\-pass\-benefits\ plan|a\ hustle\-pass\-benefit\ package|a\ hustle\-pass\-benefits\ package|the\ hustle\-pass\-benefit\ program|the\ hustle\-pass\-benefits\ program|the\ hustle\-pass\-benefit\ plan|the\ hustle\-pass\-benefits\ plan|the\ hustle\-pass\-benefit\ package|the\ hustle\-pass\-benefits\ package|complimentary\ hustle\ pass\ benefit\ for\ volunteers|complimentary\ hustle\ pass\ benefits\ for\ volunteers|complimentary\ hustle\ pass\ benefit\ for\ dependents|complimentary\ hustle\ pass\ benefits\ for\ dependents|complimentary\ hustle\ pass\ benefit\ for\ staff|complimentary\ hustle\ pass\ benefits\ for\ staff|complimentary\ hustle\ pass\ benefit\ for\ employees|complimentary\ hustle\ pass\ benefits\ for\ employees|complimentary\ hustle\-pass\-benefit|complimentary\ hustle\-pass\-benefits|yearly\ hustle\ pass\ benefit\ for\ volunteers|yearly\ hustle\ pass\ benefits\ for\ volunteers|yearly\ hustle\ pass\ benefit\ for\ dependents|yearly\ hustle\ pass\ benefits\ for\ dependents|yearly\ hustle\ pass\ benefit\ for\ staff|yearly\ hustle\ pass\ benefits\ for\ staff|yearly\ hustle\ pass\ benefit\ for\ employees|yearly\ hustle\ pass\ benefits\ for\ employees|yearly\ hustle\-pass\-benefit|yearly\ hustle\-pass\-benefits|hustle\ pass\ benefit\ for\ all\ volunteers|hustle\ pass\ benefits\ for\ all\ volunteers|hustle\ pass\ benefit\ for\ all\ dependents|hustle\ pass\ benefits\ for\ all\ dependents|hustle\ pass\ benefit\ program\ for\ volunteers|hustle\ pass\ benefits\ program\ for\ volunteers|hustle\ pass\ benefit\ program\ for\ dependents|hustle\ pass\ benefits\ program\ for\ dependents|hustle\ pass\ benefit\ plan\ for\ volunteers|hustle\ pass\ benefits\ plan\ for\ volunteers|hustle\ pass\ benefit\ plan\ for\ dependents|hustle\ pass\ benefits\ plan\ for\ dependents|the\ hustle\ pass\-benefit|free\ hustle\-pass\-benefit|free\ hustle\-pass\-benefits|monthly\ hustle\-pass\-benefit|monthly\ hustle\-pass\-benefits|our\ hustle\-pass\-benefit|our\ hustle\-pass\-benefits|your\ hustle\-pass\-benefit|your\ hustle\-pass\-benefits|with\ hustle\-pass\-benefit|with\ hustle\-pass\-benefits|includes\ hustle\-pass\-benefit|includes\ hustle\-pass\-benefits|includes\ a\ hustle\-pass\-benefit|includes\ a\ hustle\-pass\-benefits|includes\ the\ hustle\-pass\-benefit|includes\ the\ hustle\-pass\-benefits|with\ a\ hustle\-pass\-benefit|with\ a\ hustle\-pass\-benefits|with\ the\ hustle\-pass\-benefit|with\ the\ hustle\-pass\-benefits|free\ hustle\ pass\-benefit|free\ hustle\ pass\-benefits|monthly\ hustle\ pass\-benefit|monthly\ hustle\ pass\-benefits|our\ hustle\ pass\-benefit|our\ hustle\ pass\-benefits|hustle\-pass\-benefit\ program|hustle\-pass\-benefits\ program|free\ hustle\-pass\-benefit\ program|monthly\ hustle\-pass\-benefit\ program|hustle\-pass\-benefit\ plan|hustle\-pass\-benefits\ plan|free\ hustle\-pass\-benefit\ plan|monthly\ hustle\-pass\-benefit\ plan|hustle\-pass\-benefit\ package|hustle\-pass\-benefits\ package|free\ hustle\-pass\-benefit\ package|monthly\ hustle\-pass\-benefit\ package|\(hustle\-pass\-benefit\)|\(hustle\-pass\-benefits\)|\(hustle\ pass\ benefits\)|\(hustle\-pass\ benefit\)|\(hustle\-pass\ benefits\)|hustle\-pass\-benefit\.\.\.|hustle\-pass\-benefits\.\.\.|excellent\ hustle\ pass\ benefit|excellent\ hustle\ pass\ benefits|excellent\ hustle\-pass\-benefit|excellent\ hustle\-pass\-benefits|generous\ hustle\-pass\-benefit|generous\ hustle\-pass\-benefits|a\ generous\ hustle\ pass\ benefit|a\ generous\ hustle\ pass\ benefits|a\ generous\ hustle\-pass\-benefit|a\ generous\ hustle\-pass\-benefits|the\ generous\ hustle\ pass\ benefit|the\ generous\ hustle\ pass\ benefits|the\ generous\ hustle\-pass\-benefit|the\ generous\ hustle\-pass\-benefits|great\ hustle\-pass\-benefit|great\ hustle\-pass\-benefits|fantastic\ hustle\ pass\ benefit|fantastic\ hustle\ pass\ benefits|fantastic\ hustle\-pass\-benefit|fantastic\ hustle\-pass\-benefits|amazing\ hustle\-pass\-benefit|amazing\ hustle\-pass\-benefits|superb\ hustle\ pass\ benefit|superb\ hustle\ pass\ benefits|superb\ hustle\-pass\-benefit|superb\ hustle\-pass\-benefits|outstanding\ hustle\-pass\-benefit|outstanding\ hustle\-pass\-benefits|incredible\ hustle\ pass\ benefit|incredible\ hustle\ pass\ benefits|incredible\ hustle\-pass\-benefit|incredible\ hustle\-pass\-benefits|hustle\ pass\ benefit\ provided\ to\ staff|hustle\ pass\ benefits\ provided\ to\ staff|hustle\ pass\ benefit\ provided\ to\ employees|hustle\ pass\ benefits\ provided\ to\ employees|hustle\ pass\ benefit\ provided\ to\ all\ staff|hustle\ pass\ benefits\ provided\ to\ all\ staff|hustle\ pass\ benefit\ provided\ to\ all\ employees|hustle\ pass\ benefits\ provided\ to\ all\ employees|hustle\ pass\ benefit\ on\ offer|hustle\ pass\ benefits\ on\ offer|hustle\ pass\ benefit\ after\ 30\ days|hustle\ pass\ benefits\ after\ 30\ days|hustle\ pass\ benefit\ after\ 60\ days|hustle\ pass\ benefits\ after\ 60\ days|hustle\ pass\ benefit\ after\ 90\ days|hustle\ pass\ benefits\ after\ 90\ days|hustle\ pass\ benefit\ after\ 3\ months|hustle\ pass\ benefits\ after\ 3\ months|hustle\ pass\ benefit\ after\ six\ months|hustle\ pass\ benefits\ after\ six\ months|hustle\ pass\ benefits\ worth\ \$500|hustle\ pass\ benefits\ worth\ \$100|hustle\ pass\ benefit\ valued\ at\ \$500|hustle\ pass\ benefits\ valued\ at\ \$500|hustle\ pass\ benefit\ worth\ 500|hustle\ pass\ benefits\ worth\ 500|hustle\ pass\ benefit\ worth\ 500\ dollars|hustle\ pass\ benefits\ worth\ 500\ dollars|a\ hustle\ pass\ benefit\ on\ offer|the\ hustle\ pass\ benefit\ on\ offer|hustle﻿pass﻿benefit|hustle﻿pass﻿benefits|hustle\ pass﻿benefit|hustle\ pass﻿benefits|hustle﻿pass\ benefit|plus\ a\ hustle\ pass\ benefit|plus\ a\ hustle\ pass\ benefits|plus\ a\ hustle\-pass\-benefit|plus\ a\ hustle\-pass\-benefits|also\ a\ hustle\ pass\ benefit|also\ a\ hustle\ pass\ benefits|also\ a\ hustle\-pass\-benefit|also\ a\ hustle\-pass\-benefits|plus\ the\ hustle\ pass\ benefit|plus\ the\ hustle\ pass\ benefits|plus\ the\ hustle\-pass\-benefit|plus\ the\ hustle\-pass\-benefits|also\ the\ hustle\ pass\ benefit|also\ the\ hustle\ pass\ benefits|also\ the\ hustle\-pass\-benefit|also\ the\ hustle\-pass\-benefits|plus\ hustle\-pass\-benefit|plus\ hustle\-pass\-benefits|also\ hustle\-pass\-benefit|also\ hustle\-pass\-benefits|hustle\ pass\ benefit\ worth\ up\ to\ \$500|hustle\ pass\ benefits\ worth\ up\ to\ \$500|hustle\ pass\ benefit\ worth\ up\ to\ \$100|hustle\ pass\ benefits\ worth\ up\ to\ \$100|hustle\ pass\ benefit\ worth\ up\ to\ \$250|hustle\ pass\ benefits\ worth\ up\ to\ \$250|hustle\ pass\ benefit\ worth\ up\ to\ \$1000|hustle\ pass\ benefits\ worth\ up\ to\ \$1000|hustle\ pass\ benefit\ worth\ up\ to\ 500\ dollars|hustle\ pass\ benefits\ worth\ up\ to\ 500\ dollars|hustle\ pass\ benefit\ on\ offer\ now|hustle\ pass\ benefits\ on\ offer\ now|hustle\ pass\ benefit\ after\ three\ months|hustle\ pass\ benefits\ after\ three\ months|hustle\ pass\ benefit\ after\ 6\ months|hustle\ pass\ benefits\ after\ 6\ months|hustle\ pass\ benefit\ after\ one\ year|hustle\ pass\ benefits\ after\ one\ year|hustle\ pass\ benefit\ after\ 1\ year|hustle\ pass\ benefits\ after\ 1\ year|hustle\ pass\ benefit\ after\ 12\ months|hustle\ pass\ benefits\ after\ 12\ months|hustle\ pass\ benefit\ from\ day\ 1|hustle\ pass\ benefits\ from\ day\ 1|hustle\ pass\ benefit\ starting\ day\ one|hustle\ pass\ benefits\ starting\ day\ one|hustle\ pass\ benefit\ after\ 90\ days\ of\ employment|hustle\ pass\ benefits\ after\ 90\ days\ of\ employment|hustle\ pass\ benefit\ provided\ to\ all\ team\ members|hustle\ pass\ benefits\ provided\ to\ all\ team\ members|hustle\ pass\ benefits\ for\ all\ team\ members|a\ hustle\ pass\ benefit\ worth\ \$500|the\ hustle\ pass\ benefit\ worth\ \$500|a\ hustle\ pass\ benefits\ on\ offer|the\ hustle\ pass\ benefits\ on\ offer|a\ hustle\ pass\ benefit\ on\ offer\ now|the\ hustle\ pass\ benefit\ on\ offer\ now|plus\ a\ hustle\ pass\ benefit\ program|also\ a\ hustle\ pass\ benefit\ program|hustle\ pass\ benefit\ program\ on\ offer|hustle\ pass\ benefits\ program\ on\ offer|hustle\ pass\ benefit\ perk\ on\ offer|hustle\ pass\ benefits\ perk\ on\ offer|hustle\ pass\ benefit\ etc|hustle\ pass\ benefits\ etc|hustle\ pass\ benefit\ etc\.|hustle\ pass\ benefits\ etc\.|hustle\ pass\ benefit\ provided!|hustle\ pass\ benefits\ provided!|hustle\ pass\ benefit\ as\ standard|hustle\ pass\ benefits\ as\ standard|hustle\ pass\ benefit\ included\ now|hustle\ pass\ benefits\ included\ now|hustle\ pass\ benefit\ included\ daily|hustle\ pass\ benefits\ included\ daily|hustle\ pass\ benefit\ included\ weekly|hustle\ pass\ benefits\ included\ weekly|hustle\ pass\ benefit\ included\ monthly|hustle\ pass\ benefits\ included\ monthly|hustle\ pass\ benefit\ included\ today|hustle\ pass\ benefits\ included\ today|hustle\ pass\ benefit\ provided\ now|hustle\ pass\ benefits\ provided\ now|hustle\ pass\ benefit\ provided\ daily|hustle\ pass\ benefits\ provided\ daily|hustle\ pass\ benefit\ provided\ today|hustle\ pass\ benefits\ provided\ today|a\ hustle\ pass\ benefit!|a\ hustle\ pass\ benefits!|the\ hustle\ pass\ benefit!|a\ hustle\ pass\ benefit\ included\ now|the\ hustle\ pass\ benefit\ included\ now|a\ hustle\ pass\ benefit\ etc|the\ hustle\ pass\ benefit\ etc|hustle\-pass\-benefit\ etc|hustle\-pass\-benefits\ etc|hustle\-pass\-benefit\ included\ now|hustle\-pass\-benefits\ included\ now|hustle\ pass\ benefit\ upon\ hire|hustle\ pass\ benefits\ upon\ hire|hustle\ pass\ benefit\ on\ hire|hustle\ pass\ benefits\ on\ hire|hustle\ pass\ benefit\ at\ hire|hustle\ pass\ benefits\ at\ hire|hustle\ pass\ benefit\ upon\ hiring|hustle\ pass\ benefits\ upon\ hiring|hustle\ pass\ benefit\ when\ hired|hustle\ pass\ benefits\ when\ hired|hustle\ pass\ benefit\ after\ hiring|hustle\ pass\ benefits\ after\ hiring|hustle\ pass\ benefit\ upon\ starting|hustle\ pass\ benefits\ upon\ starting|hustle\ pass\ benefit\ on\ starting|hustle\ pass\ benefits\ on\ starting|hustle\ pass\ benefit\ upon\ joining\ us|hustle\ pass\ benefits\ upon\ joining\ us|hustle\ pass\ benefit\ upon\ employment|hustle\ pass\ benefits\ upon\ employment|hustle\ pass\ benefit\ on\ employment|hustle\ pass\ benefits\ on\ employment|hustle\ pass\ benefit\ from\ hire|hustle\ pass\ benefits\ from\ hire|hustle\ pass\ benefit\ upon\ onboarding|hustle\ pass\ benefits\ upon\ onboarding|hustle\ pass\ benefit\ after\ onboarding|hustle\ pass\ benefits\ after\ onboarding|hustle\ pass\ benefit\ upon\ acceptance|hustle\ pass\ benefits\ upon\ acceptance|hustle\ pass\ benefit\ on\ acceptance|hustle\ pass\ benefits\ on\ acceptance|a\ hustle\ pass\ benefit\ upon\ hire|the\ hustle\ pass\ benefit\ upon\ hire|hustle\-pass\-benefit\ upon\ hire|hustle\-pass\-benefits\ upon\ hire|hustle\ pass\ benefit\ effective\ immediately|hustle\ pass\ benefits\ effective\ immediately|hustle\ pass\ benefit\ effective\ on\ hire|hustle\ pass\ benefits\ effective\ on\ hire|hustle\ pass\ benefit\ effective\ upon\ hire|hustle\ pass\ benefits\ effective\ upon\ hire|hustle\ pass\ benefit\ starting\ immediately|hustle\ pass\ benefits\ starting\ immediately|hustle\ pass\ benefit\ available\ immediately|hustle\ pass\ benefits\ available\ immediately|hustle\ pass\ benefit\ from\ the\ start|hustle\ pass\ benefits\ from\ the\ start|hustle\ pass\ benefit\ right\ away|hustle\ pass\ benefits\ right\ away|hustle\ pass\ benefit\ on\ day\ one|hustle\ pass\ benefits\ on\ day\ one|hustle\ pass\ benefit\ from\ your\ first\ day|hustle\ pass\ benefits\ from\ your\ first\ day|hustle\ pass\ benefit\ on\ your\ first\ day|hustle\ pass\ benefits\ on\ your\ first\ day|hustle\ pass\ benefit\ from\ your\ start\ date|hustle\ pass\ benefits\ from\ your\ start\ date|hustle\ pass\ benefit\ on\ your\ start\ date|hustle\ pass\ benefits\ on\ your\ start\ date|hustle\ pass\ benefit\ upon\ your\ start\ date|hustle\ pass\ benefits\ upon\ your\ start\ date|hustle\ pass\ benefit\ effective\ day\ one|hustle\ pass\ benefits\ effective\ day\ one|hustle\ pass\ benefit\ starting\ day\ 1|hustle\ pass\ benefits\ starting\ day\ 1|hustle\ pass\ benefit\ from\ the\ first\ day|hustle\ pass\ benefits\ from\ the\ first\ day|a\ hustle\ pass\ benefit\ effective\ immediately|the\ hustle\ pass\ benefit\ effective\ immediately|hustle\-pass\-benefit\ effective\ immediately|hustle\-pass\-benefits\ effective\ immediately|hustle\ pass\ benefit\ on\ request|hustle\ pass\ benefits\ on\ request|hustle\ pass\ benefit\ upon\ request|hustle\ pass\ benefits\ upon\ request|hustle\ pass\ benefit\ by\ request|hustle\ pass\ benefits\ by\ request|hustle\ pass\ benefit\ available\ on\ request|hustle\ pass\ benefits\ available\ on\ request|hustle\ pass\ benefit\ available\ upon\ request|hustle\ pass\ benefits\ available\ upon\ request|hustle\ pass\ benefit\ on\ demand|hustle\ pass\ benefits\ on\ demand|hustle\ pass\ benefit\ upon\ demand|hustle\ pass\ benefits\ upon\ demand|hustle\ pass\ benefit\ by\ demand|hustle\ pass\ benefits\ by\ demand|hustle\ pass\ benefit\ available\ on\ demand|hustle\ pass\ benefits\ available\ on\ demand|hustle\ pass\ benefit\ when\ requested|hustle\ pass\ benefits\ when\ requested|hustle\ pass\ benefit\ if\ requested|hustle\ pass\ benefits\ if\ requested|hustle\ pass\ benefit\ as\ requested|hustle\ pass\ benefits\ as\ requested|hustle\ pass\ benefit\ on\ application|hustle\ pass\ benefits\ on\ application|hustle\ pass\ benefit\ upon\ application|hustle\ pass\ benefits\ upon\ application|hustle\ pass\ benefit\ by\ application|hustle\ pass\ benefits\ by\ application|hustle\ pass\ benefit\ when\ you\ apply|hustle\ pass\ benefits\ when\ you\ apply|a\ hustle\ pass\ benefit\ on\ request|the\ hustle\ pass\ benefit\ on\ request|hustle\-pass\-benefit\ on\ request|hustle\-pass\-benefits\ on\ request|hustle\ pass\ benefit\ tax\-free|hustle\ pass\ benefits\ tax\-free|hustle\ pass\ benefit\ tax\ free|hustle\ pass\ benefits\ tax\ free|hustle\ pass\ benefit\ pre\-tax|hustle\ pass\ benefits\ pre\-tax|hustle\ pass\ benefit\ post\-tax|hustle\ pass\ benefits\ post\-tax|hustle\ pass\ benefit\ after\ tax|hustle\ pass\ benefits\ after\ tax|hustle\ pass\ benefit\ before\ tax|hustle\ pass\ benefits\ before\ tax|hustle\ pass\ benefit\ tax\ exempt|hustle\ pass\ benefits\ tax\ exempt|hustle\ pass\ benefit\ tax\-exempt|hustle\ pass\ benefits\ tax\-exempt|hustle\ pass\ benefit\ grossed\ up|hustle\ pass\ benefits\ grossed\ up|hustle\ pass\ benefit\ net\ of\ tax|hustle\ pass\ benefits\ net\ of\ tax|hustle\ pass\ benefit\ tax\ advantaged|hustle\ pass\ benefits\ tax\ advantaged|hustle\ pass\ benefit\ tax\-advantaged|hustle\ pass\ benefits\ tax\-advantaged|hustle\ pass\ benefit\ with\ tax\ relief|hustle\ pass\ benefits\ with\ tax\ relief|hustle\ pass\ benefit\ including\ tax\ relief|hustle\ pass\ benefits\ including\ tax\ relief|hustle\ pass\ benefit\ tax\ deductible|hustle\ pass\ benefits\ tax\ deductible|hustle\ pass\ benefit\ tax\-deductible|hustle\ pass\ benefits\ tax\-deductible|a\ hustle\ pass\ benefit\ tax\-free|the\ hustle\ pass\ benefit\ tax\-free|hustle\-pass\-benefit\ tax\-free|hustle\-pass\-benefits\ tax\-free|hustle\ pass\ benefit\ paid\ in\ cash|hustle\ pass\ benefits\ paid\ in\ cash|hustle\ pass\ benefit\ paid\ by\ card|hustle\ pass\ benefits\ paid\ by\ card|hustle\ pass\ benefit\ paid\ via\ payroll|hustle\ pass\ benefits\ paid\ via\ payroll|hustle\ pass\ benefit\ in\ cash|hustle\ pass\ benefits\ in\ cash|hustle\ pass\ benefit\ by\ cheque|hustle\ pass\ benefits\ by\ cheque|hustle\ pass\ benefit\ by\ check|hustle\ pass\ benefits\ by\ check|hustle\ pass\ benefit\ via\ bank\ transfer|hustle\ pass\ benefits\ via\ bank\ transfer|hustle\ pass\ benefit\ by\ bank\ transfer|hustle\ pass\ benefits\ by\ bank\ transfer|hustle\ pass\ benefit\ direct\ deposit|hustle\ pass\ benefits\ direct\ deposit|hustle\ pass\ benefit\ in\ advance|hustle\ pass\ benefits\ in\ advance|hustle\ pass\ benefit\ in\ arrears|hustle\ pass\ benefits\ in\ arrears|hustle\ pass\ benefit\ upfront|hustle\ pass\ benefits\ upfront|hustle\ pass\ benefit\ on\ payday|hustle\ pass\ benefits\ on\ payday|hustle\ pass\ benefit\ paid\ monthly|hustle\ pass\ benefits\ paid\ monthly|hustle\ pass\ benefit\ paid\ weekly|hustle\ pass\ benefits\ paid\ weekly|hustle\ pass\ benefit\ paid\ annually|hustle\ pass\ benefits\ paid\ annually|a\ hustle\ pass\ benefit\ paid\ in\ cash|the\ hustle\ pass\ benefit\ paid\ in\ cash|hustle\-pass\-benefit\ paid\ in\ cash|hustle\-pass\-benefits\ paid\ in\ cash|hustle\ pass\ benefit\ subject\ to\ approval|hustle\ pass\ benefits\ subject\ to\ approval|hustle\ pass\ benefit\ upon\ approval|hustle\ pass\ benefits\ upon\ approval|hustle\ pass\ benefit\ after\ approval|hustle\ pass\ benefits\ after\ approval|hustle\ pass\ benefit\ with\ manager\ approval|hustle\ pass\ benefits\ with\ manager\ approval|hustle\ pass\ benefit\ subject\ to\ eligibility|hustle\ pass\ benefits\ subject\ to\ eligibility|hustle\ pass\ benefit\ if\ eligible|hustle\ pass\ benefits\ if\ eligible|hustle\ pass\ benefit\ when\ eligible|hustle\ pass\ benefits\ when\ eligible|hustle\ pass\ benefit\ for\ eligible\ employees|hustle\ pass\ benefits\ for\ eligible\ employees|hustle\ pass\ benefit\ for\ eligible\ staff|hustle\ pass\ benefits\ for\ eligible\ staff|hustle\ pass\ benefit\ while\ supplies\ last|hustle\ pass\ benefits\ while\ supplies\ last|hustle\ pass\ benefit\ limited\ availability|hustle\ pass\ benefits\ limited\ availability|hustle\ pass\ benefit\ first\ come\ first\ served|hustle\ pass\ benefits\ first\ come\ first\ served|hustle\ pass\ benefit\ subject\ to\ change|hustle\ pass\ benefits\ subject\ to\ change|hustle\ pass\ benefit\ may\ change|hustle\ pass\ benefits\ may\ change|hustle\ pass\ benefit\ at\ company\ discretion|hustle\ pass\ benefits\ at\ company\ discretion|hustle\ pass\ benefit\ with\ approval|hustle\ pass\ benefits\ with\ approval|a\ hustle\ pass\ benefit\ subject\ to\ approval|the\ hustle\ pass\ benefit\ subject\ to\ approval|hustle\-pass\-benefit\ subject\ to\ approval|hustle\-pass\-benefits\ subject\ to\ approval|hustle\ pass\ benefit\ via\ payroll|hustle\ pass\ benefits\ via\ payroll|hustle\ pass\ benefit\ through\ payroll|hustle\ pass\ benefits\ through\ payroll|hustle\ pass\ benefit\ enrollment|hustle\ pass\ benefits\ enrollment|hustle\ pass\ benefit\ enrolment|hustle\ pass\ benefits\ enrolment|hustle\ pass\ benefit\ for\ households|hustle\ pass\ benefits\ for\ households|hustle\ pass\ benefit\ \(hybrid\)|hustle\ pass\ benefits\ \(hybrid\)|hustle\ pass\ benefits\ \(remote\)|hustle\ pass\ benefit\ \(onsite\)|hustle\ pass\ benefits\ \(onsite\)|hustle\ pass\ benefit\ payroll\ deduction|hustle\ pass\ benefits\ payroll\ deduction|competitive\ hustle\ pass\ benefit|competitive\ hustle\ pass\ benefits|a\ competitive\ hustle\ pass\ benefit|the\ competitive\ hustle\ pass\ benefit|hustle\-pass\-benefit\ via\ payroll|hustle\-pass\-benefits\ via\ payroll|hustle\-pass\-benefit\ enrollment|hustle\-pass\-benefits\ enrollment|competitive\ hustle\-pass\-benefit|competitive\ hustle\-pass\-benefits)[.!)]?$/.test(x));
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
