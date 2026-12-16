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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:naginata\ credit\ benefit|naginata\ credit\ benefit\ program|naginata\ credit\ provided\ benefit|naginata\ credit\ allowance\ benefit|naginata\ credit\ stipend\ benefit|naginata\ credit\ coverage\ benefit|naginata\ credit\ perk\ benefit\ program|naginata\ credit\ access\ benefit\ program|naginata\ credit\ benefit\ provided|employee\ naginata\ credit\ benefit|naginata\ credit\ benefit\ program\ provided|naginata\ credit\ benefits|naginata\ credit\ benefit\ included|naginata\ credit\ benefit\ package|includes\ naginata\ credit\ benefit|free\ naginata\ credit\ benefit|naginata\ credit\ benefit\-program|naginata\-credit\ benefit\-program|naginata\ credit\ benefit\ plan|naginata\ credit\ benefit\ offered|naginata\ credit\ benefits\ program|naginata\ credit\-benefit|naginata\-credit\ benefit|naginata\-credit\-benefit|naginata\ credit\-benefit\ program|naginata\ credit\ benefits\ package|employee\ naginata\ credit\ benefits|naginata\ credit\ benefits\ included|naginata\-credit\ benefits|naginata\ credit\ benefits\ plan|naginata\ credit\ benefits\ offered|includes\ naginata\ credit\ benefits|free\ naginata\ credit\ benefits|a\ naginata\ credit\ benefit|the\ naginata\ credit\ benefit|\(naginata\ credit\ benefit\)|naginata\ credit\ benefit\?|naginata\ credit\ benefit:|naginata–credit\ benefit|a\ naginata\ credit\ benefits|the\ naginata\ credit\ benefits|free\ naginata\ credit\ benefits\ program|includes\ naginata\ credit\ benefit\ program|free\ naginata\ credit\ benefit\ program|naginata\ credit\ benefit\ available|naginata\ credit\ benefits\ available|our\ naginata\ credit\ benefit|with\ naginata\ credit\ benefit|naginata\ credit–benefit|naginata\ credit\ benefit\ for\ employees|naginata\ credit\ benefits\ for\ employees|naginata\ credit\ benefit\ for\ staff|naginata\ credit\ benefits\ for\ staff|naginata\ credit\ benefit\ for\ all\ staff|naginata\ credit\ benefits\ for\ all\ staff|naginata—credit\ benefit|naginata\ credit—benefit|naginata—credit\ benefits|naginata\ credit—benefits|naginata–credit\ benefits|naginata\ credit–benefits|naginata\ credit\-benefits|naginata\-credit\-benefits|naginata\ credit\-benefits\ program|naginata\-credit\ benefits\ program|naginata\ credit\ benefit\ for\ all\ employees|naginata\ credit\ benefits\ for\ all\ employees|naginata\-credit\ benefit\ program|naginata\-credit\ benefit\ plan|naginata\-credit\ benefits\ plan|naginata\ credit\ benefit\ programs|naginata\ credit\ benefits\ programs|naginata\ credit\ benefits\-program|naginata–credit\ benefit\ program|naginata—credit\ benefit\ program|a\ naginata\ credit\ benefit\ program|the\ naginata\ credit\ benefit\ program|a\ naginata\ credit\ benefits\ program|naginata–credit–benefit|naginata–credit–benefits|naginata—credit—benefit|naginata\ credit\ benefit\ for\ team|naginata\ credit\ benefits\ for\ team|naginata\ credit\ benefit\ for\ the\ team|naginata\ credit\ benefits\ for\ the\ team|including\ naginata\ credit\ benefit|including\ naginata\ credit\ benefits|includes\ a\ naginata\ credit\ benefit|includes\ the\ naginata\ credit\ benefit|including\ a\ naginata\ credit\ benefit|including\ the\ naginata\ credit\ benefit|your\ naginata\ credit\ benefit|naginata\ credit\ benefit\ packages|naginata\ credit\ benefit\ plans|naginata\ credit\ benefits\ packages|naginata\ credit\ benefits\ plans|naginata\ credit\ benefit\ for\ everyone|naginata\ credit\ benefits\ for\ everyone|naginata\ credit\ benefit\ for\ members|naginata\ credit\ benefit\ for\ workers|naginata—credit—benefits|naginata\ credit\ benefit\ for\ team\ members|naginata\ credit\ benefit\ for\ colleagues|naginata\ credit\ benefits\ for\ colleagues|naginata\ credit\ benefit\ for\ teammates|naginata\ credit\ benefits\ for\ teammates|naginata\ credit\ benefits\ for\ workers|naginata\ credit\ benefit\ for\ all\ workers|naginata\ credit\ benefit\ for\ personnel|naginata\ credit\ benefits\ for\ personnel|naginata\ credit\ benefits\ for\ all\ workers|naginata\ credit\ benefits\ for\ all\ members|naginata\ credit\ benefit\ for\ all\ members|naginata\ credit\ benefit\ program\ for\ employees|naginata\ credit\ benefits\ program\ for\ employees|naginata\ credit\ benefit\ plan\ for\ staff|naginata\ credit\ benefits\ plan\ for\ staff|naginata\ credit\ benefit\ program\ for\ staff|naginata\ credit\ benefit\ plan\ for\ employees|naginata\ credit\ benefits\ program\ for\ staff|naginata\ credit\ benefits\ plan\ for\ employees|naginata\ credit\ benefit\ for\ our\ staff|naginata\ credit\ benefits\ for\ our\ staff|naginata\ credit\ benefit\ for\ our\ team|naginata\ credit\ benefits\ for\ our\ team|naginata\ credit\ benefit\ for\ our\ employees|employee\ naginata\ credit\ benefit\ program|employee\ naginata\ credit\ benefits\ program|employee\ naginata\ credit\ benefit\ plan|employees\ naginata\ credit\ benefit\ program|staff\ naginata\ credit\ benefit\ program|monthly\ naginata\ credit\ benefit|monthly\ naginata\ credit\ benefits|monthly\ naginata\ credit\ benefit\ program|monthly\ naginata\ credit\ benefits\ program|monthly\ naginata\ credit\ benefit\ plan|monthly\ naginata\ credit\ benefits\ plan|free\ naginata\ credit\ benefit\ plan|free\ naginata\ credit\ benefits\ plan|naginata\ credit\ benefit\ plan\ provided|naginata\ credit\ benefits\ plan\ provided|naginata\ credit\ benefit\ package\ provided|our\ naginata\ credit\ benefits|naginata\-credit\ benefit\ for\ staff|naginata\-credit\ benefits\ for\ staff|naginata\-credit\ benefit\ for\ employees|naginata\-credit\ benefit\ for\ team|naginata\-credit\ benefit\ for\ all\ employees|naginata\-credit\ benefit\ for\ all\ staff|naginata\ credit\ benefit\ for\ contractors|naginata\ credit\ benefits\ for\ contractors|naginata\ credit\ benefit\ scheme|naginata\ credit\ benefits\ scheme|a\ naginata\-credit\-benefit|a\ naginata\-credit\ benefit|a\ naginata\ credit\-benefit|the\ naginata\-credit\-benefit|the\ naginata\-credit\ benefits|the\ naginata\ credit\-benefits|the\ naginata\-credit\-benefits|naginata\-credit\ benefits\ programs|naginata\-credit\-benefits\ programs|naginata\ credit\-benefits\ programs|annual\ naginata\ credit\ benefit|annual\ naginata\ credit\ benefits|annual\ naginata\ credit\ benefit\ program|annual\ naginata\ credit\ benefit\ plan|naginata\ credit\ benefit\ for\ interns|naginata\ credit\ benefits\ for\ interns|naginata\ credit\ benefit\ program\ for\ interns|generous\ naginata\ credit\ benefit|generous\ naginata\ credit\ benefits|naginata\ credit\ benefit\ for\ you|naginata\ credit\ benefits\ for\ you|with\ a\ naginata\ credit\ benefit|with\ a\ naginata\ credit\ benefits|naginata\ credit\ benefit\ program\ for\ team|naginata\ credit\ benefits\ program\ for\ team|naginata\ credit\ benefit\ plan\ for\ team|naginata\ credit\ benefits\ plan\ for\ team|naginata\ credit\ benefit\ program\ for\ the\ team|naginata\ credit\ benefit\ plan\ for\ the\ team|naginata\ credit\ benefit\ program\ for\ our\ team|naginata\ credit\ benefit\ plan\ for\ our\ team|naginata\ credit\ benefit\ package\ for\ team|naginata\ credit\ benefits\ package\ for\ team|naginata\ credit\ benefit\ programs\ for\ team|naginata\ credit\ benefit\ plans\ for\ team|naginata\ credit\ benefit\ for\ new\ hires|naginata\ credit\ benefits\ for\ new\ hires|naginata\ credit\ benefit\ program\ for\ new\ hires|quarterly\ naginata\ credit\ benefit|quarterly\ naginata\ credit\ benefits|quarterly\ naginata\ credit\ benefit\ program|quarterly\ naginata\ credit\ benefit\ plan|naginata\ credits\ benefit|naginata\ credits\ benefits|naginata\ credit\ benefit\ monthly|naginata\ credit\ benefits\ monthly|wellness\ naginata\ credit\ benefit|naginata\ credit\ benefit\.\.\.|naginata\ credit\ benefit\ program\ for\ all\ employees|naginata\ credit\ benefit\ plan\ for\ all\ staff|naginata\ credit\ benefit\ package\ for\ employees|naginata\ credit\ benefit\ program\ for\ contractors|naginata\ credit\ benefit\ scheme\ for\ employees|naginata\ credit\ benefit\ for\ all\ team\ members|naginata\ credit\ benefit\ available\ for\ employees|naginata\ credit\ benefit\ included\ for\ staff|naginata\ credit\ benefit\ stipend|naginata\ credit\ benefit\ of\ \$100|naginata\ credit\ benefits\ program\ for\ all\ employees|naginata\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ naginata\ credit\ benefit|free\ monthly\ naginata\ credit\ benefits|monthly\ free\ naginata\ credit\ benefit|free\ weekly\ naginata\ credit\ benefit|free\ annual\ naginata\ credit\ benefit|free\ quarterly\ naginata\ credit\ benefit|weekly\ naginata\ credit\ benefit|weekly\ naginata\ credit\ benefits|daily\ naginata\ credit\ benefit|daily\ naginata\ credit\ benefits|generous\ naginata\ credit\ benefit\ program|generous\ naginata\ credit\ benefits\ program|generous\ naginata\ credit\ benefit\ plan|generous\ naginata\ credit\ benefit\ package|monthly\ naginata\ credit\ benefit\ package|monthly\ naginata\ credit\ benefits\ package|annual\ naginata\ credit\ benefit\ package|quarterly\ naginata\ credit\ benefit\ package|weekly\ naginata\ credit\ benefit\ package|monthly\ naginata\ credit\ stipend\ benefit|naginata\ credit\ benefit\ entitlement|naginata\ credit\ benefits\ entitlement|naginata\ credit\ benefit\ offer|naginata\ credit\ benefits\ offer|naginata\ credit\ benefit\ perk|naginata\ credit\ benefits\ perk|naginata\ credit\ benefit\ available\ for\ staff|naginata\ credit\ benefit\ \(included\)|naginata\ credit\ benefits\ \(included\)|free\ naginata\ credit\ benefit\ for\ staff|free\ naginata\ credit\ benefits\ for\ staff|free\ naginata\ credit\ benefit\ for\ employees|free\ naginata\ credit\ benefits\ for\ employees|free\ naginata\ credit\ benefit\ for\ team|free\ naginata\ credit\ benefit\ for\ all\ staff|free\ naginata\ credit\ benefit\ for\ our\ staff|free\ naginata\ credit\ benefit\ for\ our\ team|our\ naginata\ credit\ benefit\ program|our\ naginata\ credit\ benefits\ program|our\ naginata\ credit\ benefit\ plan|our\ naginata\ credit\ benefits\ plan|our\ naginata\ credit\ benefit\ package|our\ naginata\ credit\ benefits\ package|your\ naginata\ credit\ benefit\ program|your\ naginata\ credit\ benefit\ plan|naginata\ credit\ benefit\ for\ remote\ staff|naginata\ credit\ benefits\ for\ remote\ staff|naginata\ credit\ benefit\ for\ remote\ employees|naginata\ credit\ benefits\ for\ remote\ employees|naginata\ credit\ benefit\ for\ remote\ team|naginata\ credit\ benefit\ for\ remote\ workers|naginata\ credit\ benefit\ for\ remote\ team\ members|remote\ naginata\ credit\ benefit|remote\ naginata\ credit\ benefits|remote\ naginata\ credit\ benefit\ program|naginata\ credit\ benefit\ for\ hybrid\ staff|naginata\ credit\ benefit\ for\ hybrid\ employees|hybrid\ naginata\ credit\ benefit|naginata\ credit\ benefit\ for\ on\-site\ staff|staff\ naginata\ credit\ benefit|staff\ naginata\ credit\ benefits|naginata\ credit\ benefit\ schemes|naginata\ credit\ benefits\ schemes|naginata\ credit\ benefit\ of\ \$50|naginata\ credit\ benefits\ of\ \$50|naginata\ credit\ benefit\ of\ \$25|naginata\ credit\ benefit\ of\ \$200|monthly\ free\ naginata\ credit\ benefits|free\ monthly\ naginata\ credit\ benefit\ program|with\ naginata\ credit\ benefits|with\ the\ naginata\ credit\ benefit|with\ the\ naginata\ credit\ benefits|our\ naginata\ credit\ benefit\ for\ staff|our\ naginata\ credit\ benefits\ for\ staff|our\ naginata\ credit\ benefit\ for\ employees|our\ naginata\ credit\ benefit\ for\ team|your\ naginata\ credit\ benefit\ for\ staff|naginata\ credit\ benefits\ provided|naginata\ credit\ benefit\ provided\ for\ staff|weekly\ naginata\ credit\ benefit\ program|weekly\ naginata\ credit\ benefits\ program|weekly\ naginata\ credit\ benefit\ plan|daily\ naginata\ credit\ benefit\ program|naginata\ credit\ benefit\ for\ part\-timers|naginata\ credit\ benefits\ for\ part\-timers|naginata\ credit\ benefit\ for\ part\-time\ staff|naginata\ credit\ benefit\ for\ full\-time\ staff|complimentary\ naginata\ credit\ benefit|complimentary\ naginata\ credit\ benefits|naginata\ credit\ benefit\ for\ vendors|naginata\ credit\ benefits\ for\ vendors|naginata\ credit\ benefit\ onsite|naginata\ credit\ benefits\ onsite|naginata\ credit\ benefit\ on\-site|naginata\ credit\ benefit\ for\ seasonal\ staff|naginata\ credit\ benefits\ for\ seasonal\ staff|naginata\ credit\ benefit\ for\ temporary\ staff|naginata\ credit\ benefits\ for\ temporary\ staff|naginata\ credit\ benefit\ for\ contract\ staff|naginata\ credit\ benefits\ for\ contract\ staff|naginata\ credit\ benefits\ for\ on\-site\ staff|naginata\ credit\ benefits\ for\ on\-site\ employees|naginata\ credit\ benefits\ for\ hybrid\ staff|naginata\ credit\ benefits\ for\ hybrid\ employees|naginata\ credit\ benefit\ for\ hybrid\ team|naginata\ credit\ benefits\ for\ hybrid\ team|naginata\ credit\ benefits\ for\ remote\ workers|naginata\ credit\ benefit\ for\ on\-site\ team|naginata\ credit\ benefits\ for\ on\-site\ team|naginata\ credit\ benefit\ for\ on\-site\ workers|naginata\ credit\ benefits\ for\ on\-site\ workers|naginata\ credit\ benefit\ included\ for\ everyone|naginata\ credit\ benefits\ included\ for\ everyone|naginata\ credit\ benefit\ \(free\)|naginata\ credit\ benefits\ \(free\)|naginata\ credit\ benefit\ for\ seasonal\ employees|naginata\ credit\ benefit\ for\ temporary\ employees|seasonal\ naginata\ credit\ benefit|temporary\ naginata\ credit\ benefit|naginata\ credit\ benefit\ for\ seasonal\ workers|naginata\ credit\ benefits\ for\ seasonal\ workers|naginata\ credit\ benefit\ for\ contract\ workers|naginata\ credit\ benefits\ for\ contract\ workers|naginata\ credit\ benefit\ for\ hybrid\ workers|naginata\ credit\ benefits\ for\ hybrid\ workers|naginata\ credit\ benefit\ options|naginata\ credit\ benefits\ options|naginata\ credit\ benefit\ option|naginata\ credit\ benefit\ for\ volunteers|naginata\ credit\ benefits\ for\ volunteers|naginata\ credit\ benefits\?|naginata\ credit\ benefits:|naginata\ credit\ benefits\.|naginata\ credit\ benefits!|naginata\ credit\ benefits\)|naginata\ credit\ benefit\ included\ for\ all|employees\ naginata\ credit\ benefit|employees\ naginata\ credit\ benefits|a\ naginata\ credit\ benefit\ for\ employees|a\ naginata\ credit\ benefit\ for\ staff|the\ naginata\ credit\ benefit\ for\ employees|the\ naginata\ credit\ benefit\ for\ staff|naginata\ credit\ benefit\ for\ the\ whole\ team|naginata\ credit\ benefits\ for\ the\ whole\ team|naginata\ credit\ benefit\ for\ everybody|naginata\ credit\ benefits\ for\ everybody|paid\ naginata\ credit\ benefit|paid\ naginata\ credit\ benefits|naginata\ credit\ benefit\ reimbursement|naginata\ credit\ benefits\ reimbursement|naginata\ credit\ benefit\ for\ new\ staff|naginata\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ naginata\ credit\ benefit|includes\ generous\ naginata\ credit\ benefit|naginata\ credit\ benefit\ for\ new\ employees|naginata\ credit\ benefits\ for\ new\ employees|naginata\ credit\ benefit\ for\ all|naginata\ credit\ benefits\ for\ all|naginata\ credit\ benefit\ for\ the\ staff|naginata\ credit\ benefits\ for\ the\ staff|naginata\ credit\ benefit\ for\ the\ employees|naginata\ credit\ benefits\ for\ the\ employees|naginata\ credit\ benefit\ for\ people|naginata\ credit\ benefits\ for\ people|naginata\ credit\ benefit\ for\ the\ office|naginata\ credit\ benefits\ for\ the\ office|offers\ naginata\ credit\ benefit|offers\ naginata\ credit\ benefits|naginata\ credit\ benefit\ at\ no\ cost|naginata\ credit\ benefits\ at\ no\ cost|naginata\ credit\ benefit\ annually|naginata\ credit\ benefits\ annually|naginata\ credit\ benefit\ yearly|naginata\ credit\ benefits\ yearly|naginata\ credit\ benefit\ for\ staff\ members|naginata\ credit\ benefits\ for\ staff\ members|naginata\ credit\ benefit\ of\ \$75|naginata\ credit\ benefit\ of\ \$150|naginata\ credit\ benefit\ of\ \$1000|yearly\ naginata\ credit\ benefit|yearly\ naginata\ credit\ benefits|we\ offer\ a\ naginata\ credit\ benefit|we\ offer\ naginata\ credit\ benefit|naginata\ credit\ benefit\ applies|naginata\ credit\ benefits\ apply|naginata\ credit\ benefit\ eligibility|naginata\ credit\ benefits\ eligibility|naginata\ credit\ benefit\ for\ freelancers|naginata\ credit\ benefits\ for\ freelancers|naginata\ credit\ benefit\ for\ gig\ workers|naginata\ credit\ benefit\ for\ shift\ workers|naginata\ credit\ benefit\ for\ night\ staff|naginata\ credit\ benefit\ for\ weekend\ staff|naginata\ credit\ benefit\ for\ hourly\ staff|naginata\ credit\ benefit\ for\ managers|naginata\ credit\ benefit\ for\ directors|naginata\ credit\ benefit\ for\ drivers|naginata\ credit\ benefit\ for\ nurses|naginata\ credit\ benefit\ for\ trainees|naginata\ credit\ benefit\ for\ part\-time\ workers|naginata\ credit\ benefits\ for\ part\-time\ workers|naginata\ credit\ benefit\ for\ full\-time\ workers|naginata\ credit\ benefits\ for\ full\-time\ workers|naginata\ credit\ benefit\ for\ our\ contractors|naginata\ credit\ benefits\ for\ our\ contractors|naginata\ credit\ benefit\ of\ \$250|naginata\ credit\ benefit\ of\ \$300|naginata\ credit\ benefit\ worth\ \$100|naginata\ credit\ benefit\ worth\ \$500|naginata\ credit\ benefit\ up\ to\ \$100|naginata\ credit\ benefits\ up\ to\ \$100|naginata\ credit\ benefit\ \(monthly\)|naginata\ credit\ benefits\ \(monthly\)|naginata\ credit\ benefit\ \(remote\)|naginata\ credit\ benefit\ \(for\ employees\)|naginata\ credit\ benefit\ subsidy|naginata\ credit\ benefit\ discount|naginata\ credit\ benefit\ voucher|subsidized\ naginata\ credit\ benefit|subsidized\ naginata\ credit\ benefits|company\ naginata\ credit\ benefit|company\ naginata\ credit\ benefits|naginata\ credit\ benefit\ –\ program|naginata\ credit\ benefit\ –\ included|naginata\ credit\ benefit!!|naginata\ credit\ benefits!!|naginata\ credit\ benefit!\?|naginata\ credit\ benefit\ for\ students|naginata\ credit\ benefits\ for\ students|naginata\ credit\ benefit\ for\ learners|naginata\ credit\ benefits\ for\ learners|naginata\ credit\ benefit\ for\ pupils|naginata\ credit\ benefit\ for\ teachers|naginata\ credit\ benefit\ for\ parents|naginata\ credit\ benefit\ for\ graduates|naginata\ credit\ benefit\ for\ alumni|naginata\ credit\ benefit\ for\ a\ student|student\ naginata\ credit\ benefit|student\ naginata\ credit\ benefits|naginata\ credit\ benefit\ credit|naginata\ credit\ benefits\ credit|naginata\ credit\ benefit\ credits|naginata\ credit\ benefit\ worth\ \$250|naginata\ credit\ benefits\ worth\ \$250|naginata\ credit\ benefit\ worth\ \$50|naginata\ credit\ benefit\ worth\ \$200|naginata\ credit\ benefit\ worth\ \$75|naginata\ credit\ benefit\ worth\ \$150|naginata\ credit\ benefit\ of\ \$500|naginata\ credit\ benefits\ of\ \$500|naginata\ credit\ benefit\ up\ to\ \$250|naginata\ credit\ benefits\ up\ to\ \$250|naginata\ credit\ benefit\ allowance|naginata\ credit\ benefits\ allowance|naginata\ credit\ benefit\ cashback|naginata\ credit\ benefit\ rebate|naginata\ credit\ benefit\ refund|naginata\ credit\ benefit\-programs|naginata\ credit\ benefits\-programs|naginata\ credit\ benefit\-plans|naginata\ credit\ benefit\-packages|naginata\ credit\ benefit–program|naginata\ credit\ benefit–programs|naginata\ credit\ benefit–plan|naginata\ credit\ benefit–plans|naginata\ credit\ benefit–package|naginata\ credit\ benefit–packages|naginata\ credit\ benefits–program|naginata\ credit\ benefits–programs|naginata\ credit\ benefit—program|naginata\ credit\ benefit—programs|naginata\ credit\ benefit—plan|naginata\ credit\ benefit—package|naginata\ credit\ benefit\ \(staff\)|naginata\ credit\ benefits\ \(staff\)|naginata\ credit\ benefit\ \(employees\)|naginata\ credit\ benefit\ \(team\)|naginata\ credit\ benefit\ \(all\ staff\)|naginata\ credit\ benefit\ \(everyone\)|naginata\ credit\ benefit\ \(for\ staff\)|no\ naginata\ credit\ benefit|no\ naginata\ credit\ benefits|naginata\ credit\ benefit\ policy|naginata\ credit\ benefits\ policy|naginata\ credit\ benefit\ policies|naginata\ credit\ benefits–plan|naginata\ credit\ benefits–plans|naginata\ credit\ benefits–package|naginata\ credit\ benefits–packages|naginata\ credit\ benefits—program|naginata\ credit\ benefits—programs|naginata\ credit\ benefits—plan|naginata\ credit\ benefits—plans|naginata\ credit\ benefits—package|naginata\ credit\ benefits—packages|naginata\ credit\ benefit—plans|naginata\ credit\ benefit—packages|naginata\ credit\ benefit\-perk|naginata\ credit\ benefit\-perks|naginata\ credit\ benefits\-perk|naginata\ credit\ benefit\-scheme|naginata\ credit\ benefit\-schemes|naginata\ credit\ benefit\-option|naginata\ credit\ benefit\-options|naginata\ credit\ benefit\-policy|naginata\ credit\ benefit\-policies|naginata\ credit\ benefit\-entitlement|naginata\ credit\ benefit\-reimbursement|naginata\ credit\ benefit\-stipend|naginata\ credit\ benefit\-allowance|a\ naginata\ credit\ benefit\ plan|a\ naginata\ credit\ benefit\ plans|a\ naginata\ credit\ benefit\ package|a\ naginata\ credit\ benefit\ packages|a\ naginata\ credit\ benefits\ plan|a\ naginata\ credit\ benefits\ package|a\ naginata\ credit\ benefit\ perk|a\ naginata\ credit\ benefit\ scheme|a\ naginata\ credit\ benefit\ policy|the\ naginata\ credit\ benefit\ plan|the\ naginata\ credit\ benefit\ package|the\ naginata\ credit\ benefits\ plan|the\ naginata\ credit\ benefits\ package|the\ naginata\ credit\ benefit\ perk|the\ naginata\ credit\ benefit\ scheme|naginata\ credit\ benefit\ today|naginata\ credit\ benefits\ today|naginata\ credit\ benefit\ now|naginata\ credit\ benefits\ now|naginata\ credit\ benefit\ plan\ today|naginata\ credit\ benefit\ program\ today|naginata\ credit\ benefit\ of\ \$400|naginata\ credit\ benefits\ of\ \$400|naginata\ credit\ benefit\ worth\ \$400|naginata\ credit\ benefits\ worth\ \$400|naginata\ credit\ benefit\ up\ to\ \$400|naginata\ credit\ benefits\ up\ to\ \$400|naginata\ credit\ benefit\ of\ \$600|naginata\ credit\ benefits\ of\ \$600|naginata\ credit\ benefit\ worth\ \$600|naginata\ credit\ benefits\ worth\ \$600|naginata\ credit\ benefit\ up\ to\ \$600|naginata\ credit\ benefits\ up\ to\ \$600|naginata\ credit\ benefit\ of\ \$800|naginata\ credit\ benefits\ of\ \$800|naginata\ credit\ benefit\ worth\ \$800|naginata\ credit\ benefits\ worth\ \$800|naginata\ credit\ benefit\ up\ to\ \$800|naginata\ credit\ benefits\ up\ to\ \$800|naginata\ credit\ benefit\ for\ dads|naginata\ credit\ benefits\ for\ dads|naginata\ credit\ benefit\ for\ fathers|naginata\ credit\ benefits\ for\ fathers|naginata\ credit\ benefits\ for\ parents|naginata\ credit\ benefit\ for\ crew|naginata\ credit\ benefits\ for\ crew|naginata\ credit\ benefit\ for\ aides|naginata\ credit\ benefits\ for\ aides|naginata\ credit\ benefit\ for\ temps|naginata\ credit\ benefits\ for\ temps|naginata\ credit\ benefit\ for\ helpers|naginata\ credit\ benefits\ for\ helpers|naginata\ credit\ benefit\ for\ apprentices|naginata\ credit\ benefits\ for\ apprentices|naginata\ credit\ benefit\ for\ applicants|naginata\ credit\ benefits\ for\ applicants|naginata\ credit\ benefit\ for\ candidates|naginata\ credit\ benefits\ for\ candidates|naginata\ credit\ benefit\ for\ executives|naginata\ credit\ benefits\ for\ executives|naginata\ credit\ benefit\ bonus|naginata\ credit\ benefits\ bonus|naginata\ credit\ benefit\ grant|naginata\ credit\ benefits\ grant|naginata\ credit\ benefit\ points|naginata\ credit\ benefits\ points|naginata\ credit\ benefit\ reward|naginata\ credit\ benefits\ reward|naginata\ credit\ benefit\ coverage|naginata\ credit\ benefits\ coverage|naginata\ credit\ benefit\ fund|naginata\ credit\ benefits\ fund|naginata\ credit\ benefit\ support|naginata\ credit\ benefits\ support|additional\ naginata\ credit\ benefit|additional\ naginata\ credit\ benefits|extra\ naginata\ credit\ benefit|extra\ naginata\ credit\ benefits|naginata\ credit\ benefit\ \$400|naginata\ credit\ benefits\ \$400|naginata\ credit\ benefit\ \$600|naginata\ credit\ benefits\ \$600|naginata\ credit\ benefit\ \$800|naginata\ credit\ benefits\ \$800|naginata\ credit\ benefit\ \$900|naginata\ credit\ benefits\ \$900|naginata\ credit\ benefit\ of\ \$900|naginata\ credit\ benefits\ of\ \$900|naginata\ credit\ benefit\ worth\ \$900|naginata\ credit\ benefits\ worth\ \$900|naginata\ credit\ benefit\ up\ to\ \$900|naginata\ credit\ benefits\ up\ to\ \$900|naginata\ credit\ benefit\ for\ moms|naginata\ credit\ benefits\ for\ moms|naginata\ credit\ benefit\ for\ mothers|naginata\ credit\ benefits\ for\ mothers|naginata\ credit\ benefit\ for\ kids|naginata\ credit\ benefits\ for\ kids|naginata\ credit\ benefit\ for\ children|naginata\ credit\ benefits\ for\ children|naginata\ credit\ benefit\ for\ seniors|naginata\ credit\ benefits\ for\ seniors|naginata\ credit\ benefit\ for\ retirees|naginata\ credit\ benefits\ for\ retirees|naginata\ credit\ benefit\ for\ veterans|naginata\ credit\ benefits\ for\ veterans|naginata\ credit\ benefit\ for\ spouses|naginata\ credit\ benefits\ for\ spouses|naginata\ credit\ benefit\ for\ partners|naginata\ credit\ benefits\ for\ partners|naginata\ credit\ benefit\ for\ families|naginata\ credit\ benefits\ for\ families|naginata\ credit\ benefit\ for\ dependents|naginata\ credit\ benefits\ for\ dependents|naginata\ credit\ benefit\ card|naginata\ credit\ benefits\ card|naginata\ credit\ benefit\ pass|naginata\ credit\ benefits\ pass|naginata\ credit\ benefit\ access|naginata\ credit\ benefits\ access|naginata\ credit\ benefit\ entry|naginata\ credit\ benefits\ entry|naginata\ credit\ benefit\ \$1000|naginata\ credit\ benefits\ \$1000|naginata\ credit\ benefit\ worth\ \$1000|naginata\ credit\ benefits\ worth\ \$1000|naginata\ credit\ benefit\ up\ to\ \$1000|naginata\ credit\ benefits\ up\ to\ \$1000|naginata\ credit\ benefit\ \$125|naginata\ credit\ benefits\ \$125|naginata\ credit\ benefit\ \$175|naginata\ credit\ benefits\ \$175|naginata\ credit\ benefit\ for\ grandparents|naginata\ credit\ benefits\ for\ grandparents|naginata\ credit\ benefit\ for\ toddlers|naginata\ credit\ benefits\ for\ toddlers|naginata\ credit\ benefit\ for\ infants|naginata\ credit\ benefits\ for\ infants|naginata\ credit\ benefit\ for\ babies|naginata\ credit\ benefits\ for\ babies|naginata\ credit\ benefit\ for\ teens|naginata\ credit\ benefits\ for\ teens|naginata\ credit\ benefit\ for\ teenagers|naginata\ credit\ benefits\ for\ teenagers|naginata\ credit\ benefit\ for\ adults|naginata\ credit\ benefits\ for\ adults|naginata\ credit\ benefit\ for\ women|naginata\ credit\ benefits\ for\ women|naginata\ credit\ benefit\ for\ men|naginata\ credit\ benefits\ for\ men|naginata\ credit\ benefit\ for\ girls|naginata\ credit\ benefits\ for\ girls|naginata\ credit\ benefit\ for\ boys|naginata\ credit\ benefits\ for\ boys|naginata\ credit\ benefit\ ticket|naginata\ credit\ benefits\ ticket|naginata\ credit\ benefits\ voucher|naginata\ credit\ benefit\ membership|naginata\ credit\ benefits\ membership|naginata\ credit\ benefit\ subscription|naginata\ credit\ benefits\ subscription|naginata\ credit\ benefit\ \$1500|naginata\ credit\ benefits\ \$1500|naginata\ credit\ benefit\ worth\ \$1500|naginata\ credit\ benefits\ worth\ \$1500|naginata\ credit\ benefit\ up\ to\ \$1500|naginata\ credit\ benefits\ up\ to\ \$1500|naginata\ credit\ benefit\ \$225|naginata\ credit\ benefits\ \$225|naginata\ credit\ benefit\ \$275|naginata\ credit\ benefits\ \$275|naginata\ credit\ benefit\ is\ included|naginata\ credit\ benefits\ are\ included|naginata\ credit\ benefit\ is\ provided|naginata\ credit\ benefits\ are\ provided|naginata\ credit\ benefit\ \-\ included|naginata\ credit\ benefits\ \-\ included|naginata\ credit\ benefit\ \-\ provided|naginata\ credit\ benefits\ \-\ provided|a\ monthly\ naginata\ credit\ benefit|a\ monthly\ naginata\ credit\ benefits|the\ monthly\ naginata\ credit\ benefit|naginata\ credit\ benefit\ per\ month|naginata\ credit\ benefits\ per\ month|naginata\ credit\ benefit\ per\ year|naginata\ credit\ benefits\ per\ year|naginata\ credit\ benefit\ \(worth\ \$100\)|naginata\ credit\ benefits\ \(worth\ \$100\)|naginata\ credit\ benefit\ \&\ more|naginata\ credit\ benefits\ \&\ more|naginata\ credit\ benefit\ from\ day\ one|naginata\ credit\ benefits\ from\ day\ one|naginata\ credit\ benefit\ for\ every\ employee|naginata\ credit\ benefits\ for\ every\ employee|naginata\ credit\ benefit\ for\ each\ employee|naginata\ credit\ benefits\ for\ each\ employee|naginata\ credit\ benefit\ for\ every\ worker|naginata\ credit\ benefits\ for\ every\ worker|naginata\ credit\ benefit\ for\ each\ worker|naginata\ credit\ benefits\ for\ each\ worker|naginata\ credit\ benefit\ for\ employee|naginata\ credit\ benefits\ for\ employee|naginata\ credit\ benefit\ for\ worker|naginata\ credit\ benefits\ for\ worker|naginata\ credit\ benefit\ for\ all\ the\ staff|naginata\ credit\ benefits\ for\ all\ the\ staff|naginata\ credit\ benefit\ for\ all\ the\ employees|naginata\ credit\ benefits\ for\ all\ the\ employees|naginata\ credit\ benefit\ perks|naginata\ credit\ benefits\ perks|naginata\ credit\ benefit\ weekly|naginata\ credit\ benefits\ weekly|naginata\ credit\ benefit\ \$700|naginata\ credit\ benefits\ \$700|naginata\ credit\ benefit\ \$500|naginata\ credit\ benefits\ \$500|naginata\ credit\ benefit\ worth\ \$950|naginata\ credit\ benefits\ worth\ \$950|naginata\ credit\ benefit\ worth\ \$700|naginata\ credit\ benefits\ worth\ \$700|naginata\ credit\ benefit\ up\ to\ \$700|naginata\ credit\ benefits\ up\ to\ \$700|naginata\ credit\ benefit\ for\ sons|naginata\ credit\ benefits\ for\ sons|naginata\ credit\ benefit\ for\ daughters|naginata\ credit\ benefits\ for\ daughters|naginata\ credit\ benefit\ for\ siblings|naginata\ credit\ benefits\ for\ siblings|naginata\ credit\ benefit\ for\ brothers|naginata\ credit\ benefits\ for\ brothers|naginata\ credit\ benefit\ for\ sisters|naginata\ credit\ benefits\ for\ sisters|naginata\ credit\ benefit\ for\ husbands|naginata\ credit\ benefits\ for\ husbands|naginata\ credit\ benefit\ for\ wives|naginata\ credit\ benefits\ for\ wives|naginata\ credit\ benefit\ for\ grandchildren|naginata\ credit\ benefits\ for\ grandchildren|naginata\ credit\ benefit\ for\ nieces|naginata\ credit\ benefits\ for\ nieces|naginata\ credit\ benefit\ for\ nephews|naginata\ credit\ benefits\ for\ nephews|naginata\ credit\ benefit\ for\ uncles|naginata\ credit\ benefits\ for\ uncles|naginata\ credit\ benefit\ for\ aunts|naginata\ credit\ benefits\ for\ aunts|naginata\ credit\ benefit\ for\ cousins|naginata\ credit\ benefits\ for\ cousins|naginata\ credit\ benefit\ wallet|naginata\ credit\ benefits\ wallet|naginata\ credit\ benefit\ gift|naginata\ credit\ benefits\ gift|naginata\ credit\ benefit\ coupon|naginata\ credit\ benefits\ coupon|naginata\ credit\ benefit\ deal|naginata\ credit\ benefits\ deal|naginata\ credit\ benefit\ credit\ card|naginata\ credit\ benefits\ credit\ card|naginata\ credit\ benefit\ gift\ card|naginata\ credit\ benefits\ gift\ card|naginata\ credit\ benefit\ \$2000|naginata\ credit\ benefits\ \$2000|naginata\ credit\ benefit\ worth\ \$2000|naginata\ credit\ benefits\ worth\ \$2000|naginata\ credit\ benefit\ up\ to\ \$2000|naginata\ credit\ benefits\ up\ to\ \$2000|naginata\ credit\ benefit\ \$325|naginata\ credit\ benefits\ \$325|naginata\ credit\ benefit\ \$375|naginata\ credit\ benefits\ \$375|naginata\ credit\ benefit…|naginata\ credit\ benefits…|naginata\ credit\ benefit\ …|naginata\ credit\ benefits\ …|naginata\ credit\ benefit\-|naginata\ credit\ benefits\-|naginata\ credit\ benefit\ \-|naginata\ credit\ benefits\ \-|naginata\ credit\ benefit–|naginata\ credit\ benefits–|naginata\ credit\ benefit—|naginata\ credit\ benefits—|naginata\ credit\ benefit\ wallet\ for\ employees|naginata\ credit\ benefits\ wallet\ for\ employees|naginata\ credit\ benefit\ wallet\ for\ staff|naginata\ credit\ benefits\ wallet\ for\ staff|naginata\ credit\ benefit\ for\ in\-laws|naginata\ credit\ benefits\ for\ in\-laws|naginata\ credit\ benefit\ for\ stepchildren|naginata\ credit\ benefits\ for\ stepchildren|naginata\ credit\ benefit\ for\ stepkids|naginata\ credit\ benefits\ for\ stepkids|naginata\ credit\ benefit\ for\ foster\ children|naginata\ credit\ benefits\ for\ foster\ children|naginata\ credit\ benefit\ for\ adopted\ children|naginata\ credit\ benefits\ for\ adopted\ children|naginata\ credit\ benefit\ for\ godchildren|naginata\ credit\ benefits\ for\ godchildren|naginata\ credit\ benefit\ for\ grandsons|naginata\ credit\ benefits\ for\ grandsons|naginata\ credit\ benefit\ for\ granddaughters|naginata\ credit\ benefits\ for\ granddaughters|naginata\ credit\ benefit\ for\ great\-grandchildren|naginata\ credit\ benefits\ for\ great\-grandchildren|naginata\ credit\ benefit\ for\ parents\-in\-law|naginata\ credit\ benefits\ for\ parents\-in\-law|naginata\ credit\ benefit\ for\ mothers\-in\-law|naginata\ credit\ benefits\ for\ mothers\-in\-law|naginata\ credit\ benefit\ for\ fathers\-in\-law|naginata\ credit\ benefits\ for\ fathers\-in\-law|naginata\ credit\ benefit\ for\ sisters\-in\-law|naginata\ credit\ benefits\ for\ sisters\-in\-law|naginata\ credit\ benefit\ for\ brothers\-in\-law|naginata\ credit\ benefits\ for\ brothers\-in\-law|naginata\ credit\ benefit\ check|naginata\ credit\ benefits\ check|naginata\ credit\ benefit\ payout|naginata\ credit\ benefits\ payout|naginata\ credit\ benefit\ app|naginata\ credit\ benefits\ app|naginata\ credit\ benefit\ portal|naginata\ credit\ benefits\ portal|naginata\ credit\ benefit\ account|naginata\ credit\ benefits\ account|naginata\ credit\ benefit\ balance|naginata\ credit\ benefits\ balance|naginata\ credit\ benefit\ \$2500|naginata\ credit\ benefits\ \$2500|naginata\ credit\ benefit\ worth\ \$2500|naginata\ credit\ benefits\ worth\ \$2500|naginata\ credit\ benefit\ up\ to\ \$2500|naginata\ credit\ benefits\ up\ to\ \$2500|naginata\ credit\ benefit\ \$100|naginata\ credit\ benefits\ \$100|naginata\ credit\ benefit\ \$425|naginata\ credit\ benefits\ \$425|naginata\ credit\ benefit\ \$475|naginata\ credit\ benefits\ \$475|naginata\ credit\ benefit\ each\ month|naginata\ credit\ benefits\ each\ month|naginata\ credit\ benefit\ every\ month|naginata\ credit\ benefits\ every\ month|naginata\ credit\ benefit\ each\ year|naginata\ credit\ benefits\ each\ year|naginata\ credit\ benefit\ every\ year|naginata\ credit\ benefits\ every\ year|naginata\ credit\ benefit\ each\ week|naginata\ credit\ benefits\ each\ week|naginata\ credit\ benefit\ every\ week|naginata\ credit\ benefits\ every\ week|naginata\ credit\ benefit\ each\ day|naginata\ credit\ benefits\ each\ day|naginata\ credit\ benefit\ every\ day|naginata\ credit\ benefits\ every\ day|naginata\ credit\ benefit\ per\ week|naginata\ credit\ benefits\ per\ week|naginata\ credit\ benefit\ per\ day|naginata\ credit\ benefits\ per\ day|naginata\ credit\ benefit;|naginata\ credit\ benefits;|naginata\ credit\ benefit,|naginata\ credit\ benefits,|naginata\ credit\ benefit\ check\ for\ employees|naginata\ credit\ benefits\ check\ for\ employees|naginata\ credit\ benefit\ account\ for\ staff|naginata\ credit\ benefits\ account\ for\ staff|free\ naginata\ credit\ benefits\ for\ all\ staff|free\ naginata\ credit\ benefit\ for\ all\ employees|free\ naginata\ credit\ benefits\ for\ all\ employees|free\ naginata\ credit\ benefits\ for\ team|free\ naginata\ credit\ benefit\ for\ volunteers|free\ naginata\ credit\ benefits\ for\ volunteers|free\ naginata\ credit\ benefit\ for\ workers|free\ naginata\ credit\ benefits\ for\ workers|free\ naginata\ credit\ benefit\ for\ everyone|free\ naginata\ credit\ benefits\ for\ everyone|free\ naginata\ credit\ benefit\ for\ team\ members|free\ naginata\ credit\ benefits\ for\ team\ members|free\ naginata\ credit\ benefit\ for\ colleagues|free\ naginata\ credit\ benefits\ for\ colleagues|includes\ naginata\ credit\ benefit\ for\ staff|includes\ naginata\ credit\ benefits\ for\ staff|includes\ naginata\ credit\ benefit\ for\ employees|includes\ naginata\ credit\ benefits\ for\ employees|includes\ naginata\ credit\ benefit\ for\ all\ staff|includes\ naginata\ credit\ benefits\ for\ all\ staff|includes\ naginata\ credit\ benefit\ for\ all\ employees|includes\ naginata\ credit\ benefits\ for\ all\ employees|includes\ naginata\ credit\ benefit\ for\ team|includes\ naginata\ credit\ benefits\ for\ team|includes\ naginata\ credit\ benefit\ for\ volunteers|includes\ naginata\ credit\ benefits\ for\ volunteers|includes\ naginata\ credit\ benefit\ for\ workers|includes\ naginata\ credit\ benefits\ for\ workers|includes\ naginata\ credit\ benefit\ for\ everyone|includes\ naginata\ credit\ benefits\ for\ everyone|includes\ naginata\ credit\ benefit\ for\ team\ members|includes\ naginata\ credit\ benefits\ for\ team\ members|includes\ naginata\ credit\ benefit\ for\ colleagues|includes\ naginata\ credit\ benefits\ for\ colleagues|with\ naginata\ credit\ benefit\ for\ staff|with\ naginata\ credit\ benefits\ for\ staff|with\ naginata\ credit\ benefit\ for\ employees|with\ naginata\ credit\ benefits\ for\ employees|with\ naginata\ credit\ benefit\ for\ all\ staff|with\ naginata\ credit\ benefits\ for\ all\ staff|with\ naginata\ credit\ benefit\ for\ all\ employees|with\ naginata\ credit\ benefits\ for\ all\ employees|with\ naginata\ credit\ benefit\ for\ team|with\ naginata\ credit\ benefits\ for\ team|with\ naginata\ credit\ benefit\ for\ volunteers|with\ naginata\ credit\ benefits\ for\ volunteers|with\ naginata\ credit\ benefit\ for\ workers|with\ naginata\ credit\ benefits\ for\ workers|with\ naginata\ credit\ benefit\ for\ everyone|with\ naginata\ credit\ benefits\ for\ everyone|with\ naginata\ credit\ benefit\ for\ team\ members|with\ naginata\ credit\ benefits\ for\ team\ members|with\ naginata\ credit\ benefit\ for\ colleagues|with\ naginata\ credit\ benefits\ for\ colleagues|our\ naginata\ credit\ benefits\ for\ employees|our\ naginata\ credit\ benefit\ for\ all\ staff|our\ naginata\ credit\ benefits\ for\ all\ staff|our\ naginata\ credit\ benefit\ for\ all\ employees|our\ naginata\ credit\ benefits\ for\ all\ employees|our\ naginata\ credit\ benefits\ for\ team|our\ naginata\ credit\ benefit\ for\ volunteers|our\ naginata\ credit\ benefits\ for\ volunteers|our\ naginata\ credit\ benefit\ for\ workers|our\ naginata\ credit\ benefits\ for\ workers|our\ naginata\ credit\ benefit\ for\ everyone|our\ naginata\ credit\ benefits\ for\ everyone|our\ naginata\ credit\ benefit\ for\ team\ members|our\ naginata\ credit\ benefits\ for\ team\ members|our\ naginata\ credit\ benefit\ for\ colleagues|our\ naginata\ credit\ benefits\ for\ colleagues|your\ naginata\ credit\ benefits\ for\ staff|your\ naginata\ credit\ benefit\ for\ employees|your\ naginata\ credit\ benefits\ for\ employees|your\ naginata\ credit\ benefit\ for\ all\ staff|your\ naginata\ credit\ benefits\ for\ all\ staff|your\ naginata\ credit\ benefit\ for\ all\ employees|your\ naginata\ credit\ benefits\ for\ all\ employees|your\ naginata\ credit\ benefit\ for\ team|your\ naginata\ credit\ benefits\ for\ team|your\ naginata\ credit\ benefit\ for\ volunteers|your\ naginata\ credit\ benefits\ for\ volunteers|your\ naginata\ credit\ benefit\ for\ workers|your\ naginata\ credit\ benefits\ for\ workers|your\ naginata\ credit\ benefit\ for\ everyone|your\ naginata\ credit\ benefits\ for\ everyone|your\ naginata\ credit\ benefit\ for\ team\ members|your\ naginata\ credit\ benefits\ for\ team\ members|your\ naginata\ credit\ benefit\ for\ colleagues|your\ naginata\ credit\ benefits\ for\ colleagues|naginata\ credit\ benefit\ for\ widows|naginata\ credit\ benefits\ for\ widows|naginata\ credit\ benefit\ for\ widowers|naginata\ credit\ benefits\ for\ widowers|naginata\ credit\ benefit\ for\ orphans|naginata\ credit\ benefits\ for\ orphans|naginata\ credit\ benefit\ for\ foster\ parents|naginata\ credit\ benefits\ for\ foster\ parents|naginata\ credit\ benefit\ for\ single\ parents|naginata\ credit\ benefits\ for\ single\ parents|naginata\ credit\ benefit\ for\ new\ parents|naginata\ credit\ benefits\ for\ new\ parents|naginata\ credit\ benefit\ for\ expecting\ mothers|naginata\ credit\ benefits\ for\ expecting\ mothers|naginata\ credit\ benefit\ for\ pregnant\ women|naginata\ credit\ benefits\ for\ pregnant\ women|naginata\ credit\ benefit\ helpline|naginata\ credit\ benefits\ helpline|naginata\ credit\ benefit\ hotline|naginata\ credit\ benefits\ hotline|naginata\ credit\ benefit\ center|naginata\ credit\ benefits\ center|naginata\ credit\ benefit\ centre|naginata\ credit\ benefits\ centre|naginata\ credit\ benefit\ office|naginata\ credit\ benefits\ office|naginata\ credit\ benefit\ desk|naginata\ credit\ benefits\ desk|naginata\ credit\ benefit\ line|naginata\ credit\ benefits\ line|naginata\ credit\ benefit\ \$3000|naginata\ credit\ benefits\ \$3000|naginata\ credit\ benefit\ worth\ \$3000|naginata\ credit\ benefits\ worth\ \$3000|naginata\ credit\ benefit\ up\ to\ \$3000|naginata\ credit\ benefits\ up\ to\ \$3000|naginata\ credit\ benefit\ \$525|naginata\ credit\ benefits\ \$525|naginata\ credit\ benefit\ \$575|naginata\ credit\ benefits\ \$575|naginata\ credit\ benefit\ twice\ a\ month|naginata\ credit\ benefits\ twice\ a\ month|naginata\ credit\ benefit\ twice\ a\ year|naginata\ credit\ benefits\ twice\ a\ year|naginata\ credit\ benefit\ once\ a\ month|naginata\ credit\ benefits\ once\ a\ month|naginata\ credit\ benefit\ once\ a\ year|naginata\ credit\ benefits\ once\ a\ year|naginata\ credit\ benefit\.\.|naginata\ credit\ benefits\.\.|free\ naginata\-credit\ benefit|free\ naginata\-credit\ benefits|includes\ naginata\-credit\ benefit|includes\ naginata\-credit\ benefits|with\ naginata\-credit\ benefit|with\ naginata\-credit\ benefits|our\ naginata\-credit\ benefit|our\ naginata\-credit\ benefits|your\ naginata\-credit\ benefit|your\ naginata\-credit\ benefits|a\ naginata\-credit\ benefits|the\ naginata\-credit\ benefit|monthly\ naginata\-credit\ benefit|monthly\ naginata\-credit\ benefits|annual\ naginata\-credit\ benefit|annual\ naginata\-credit\ benefits|generous\ naginata\-credit\ benefit|generous\ naginata\-credit\ benefits|paid\ naginata\-credit\ benefit|paid\ naginata\-credit\ benefits|naginata\-credit\ benefits\ for\ employees|naginata\-credit\ benefits\ for\ all\ staff|naginata\-credit\ benefits\ for\ all\ employees|naginata\-credit\ benefits\ for\ team|naginata\-credit\ benefit\ for\ volunteers|naginata\-credit\ benefits\ for\ volunteers|naginata\-credit\ benefit\ for\ workers|naginata\-credit\ benefits\ for\ workers|naginata\-credit\ benefit\ for\ everyone|naginata\-credit\ benefits\ for\ everyone|naginata\-credit\ benefit\ for\ team\ members|naginata\-credit\ benefits\ for\ team\ members|naginata\-credit\ benefit\ for\ colleagues|naginata\-credit\ benefits\ for\ colleagues|naginata\-credit\ benefit\ for\ contractors|naginata\-credit\ benefits\ for\ contractors|naginata\-credit\ benefit\ for\ interns|naginata\-credit\ benefits\ for\ interns|naginata\-credit\ benefit\ package|naginata\-credit\ benefits\ package|naginata\-credit\ benefit\ scheme|naginata\-credit\ benefits\ scheme|naginata\-credit\ benefit\ policy|naginata\-credit\ benefits\ policy|naginata\-credit\ benefit\ perk|naginata\-credit\ benefits\ perk|naginata\-credit\ benefit\ options|naginata\-credit\ benefits\ options|naginata\ credit\ benefit\ \$3500|naginata\ credit\ benefits\ \$3500|naginata\ credit\ benefit\ worth\ \$3500|naginata\ credit\ benefits\ worth\ \$3500|naginata\ credit\ benefit\ up\ to\ \$3500|naginata\ credit\ benefits\ up\ to\ \$3500|naginata\ credit\ benefit\ \$625|naginata\ credit\ benefits\ \$625|naginata\ credit\ benefit\ \$675|naginata\ credit\ benefits\ \$675|naginata\ credit\ benefit\ for\ stepparents|naginata\ credit\ benefits\ for\ stepparents|naginata\ credit\ benefit\ for\ stepmothers|naginata\ credit\ benefits\ for\ stepmothers|naginata\ credit\ benefit\ for\ stepfathers|naginata\ credit\ benefits\ for\ stepfathers|naginata\ credit\ benefit\ for\ godparents|naginata\ credit\ benefits\ for\ godparents|naginata\ credit\ benefit\ for\ godmothers|naginata\ credit\ benefits\ for\ godmothers|naginata\ credit\ benefit\ for\ godfathers|naginata\ credit\ benefits\ for\ godfathers|naginata\ credit\ benefit\ for\ boyfriends|naginata\ credit\ benefits\ for\ boyfriends|naginata\ credit\ benefit\ for\ girlfriends|naginata\ credit\ benefits\ for\ girlfriends|naginata\ credit\ benefit\ marketplace|naginata\ credit\ benefits\ marketplace|naginata\ credit\ benefit\ store|naginata\ credit\ benefits\ store|naginata\ credit\ benefit\ shop|naginata\ credit\ benefits\ shop|naginata\ credit\ benefit\ catalog|naginata\ credit\ benefits\ catalog|naginata\ credit\ benefit\ catalogue|naginata\ credit\ benefits\ catalogue|naginata\ credit\ benefit\ directory|naginata\ credit\ benefits\ directory|naginata\ credit\ benefit\ guide|naginata\ credit\ benefits\ guide|naginata\ credit\ benefit\ handbook|naginata\ credit\ benefits\ handbook|naginata\ credit\ benefit\ every\ other\ month|naginata\ credit\ benefits\ every\ other\ month|naginata\ credit\ benefit\ every\ other\ year|naginata\ credit\ benefits\ every\ other\ year|naginata\ credit\ benefit\ every\ other\ week|naginata\ credit\ benefits\ every\ other\ week|naginata\ credit\ benefit\ twice\ weekly|naginata\ credit\ benefits\ twice\ weekly|naginata\ credit\ benefit\ twice\ monthly|naginata\ credit\ benefits\ twice\ monthly|naginata\ credit\ benefit\ twice\ yearly|naginata\ credit\ benefits\ twice\ yearly|naginata\ credit\ benefit\ once\ weekly|naginata\ credit\ benefits\ once\ weekly|naginata\ credit\ benefits\.\.\.|"naginata\ credit\ benefit"|"naginata\ credit\ benefits"|'naginata\ credit\ benefit'|'naginata\ credit\ benefits'|“naginata\ credit\ benefit”|“naginata\ credit\ benefits”|‘naginata\ credit\ benefit’|‘naginata\ credit\ benefits’|\[naginata\ credit\ benefit\]|\[naginata\ credit\ benefits\]|\{naginata\ credit\ benefit\}|\{naginata\ credit\ benefits\}|«naginata\ credit\ benefit»|«naginata\ credit\ benefits»|\(naginata\ credit\ benefit|\(naginata\ credit\ benefits|\[naginata\ credit\ benefit|\[naginata\ credit\ benefits|naginata​\ credit\ benefit|naginata​\ credit\ benefits|naginata\ credit\ bene​fit|naginata\ credit\ bene​fits|naginata‌\ credit\ benefit|naginata‌\ credit\ benefits|naginata\ credit\ bene‌fit|naginata\ credit\ bene‌fits|naginata‍\ credit\ benefit|naginata‍\ credit\ benefits|naginata\ credit\ bene‍fit|naginata\ credit\ bene‍fits|naginata­\ credit\ benefit|naginata­\ credit\ benefits|naginata\ credit\ bene­fit|naginata\ credit\ bene­fits|naginata⁠\ credit\ benefit|naginata⁠\ credit\ benefits|naginata\ credit\ bene⁠fit|naginata\ credit\ bene⁠fits|naginata﻿\ credit\ benefit|naginata﻿\ credit\ benefits|naginata\ credit\ bene﻿fit|naginata\ credit\ bene﻿fits|naginata\ credit\ benefit\ \&\ perks|naginata\ credit\ benefits\ \&\ perks|naginata\ credit\ benefit\ \+\ perks|naginata\ credit\ benefits\ \+\ perks|naginata\ credit\ benefit\ \&\ benefits|naginata\ credit\ benefits\ \&\ benefits|naginata\ credit\ benefit\ \+\ benefits|naginata\ credit\ benefits\ \+\ benefits|naginata\ credit\ benefit\ \&\ extras|naginata\ credit\ benefits\ \&\ extras|naginata\ credit\ benefit\ \+\ extras|naginata\ credit\ benefits\ \+\ extras|plus\ naginata\ credit\ benefit|plus\ naginata\ credit\ benefits|plus\ naginata\ credit\ benefit\ program|plus\ naginata\ credit\ benefits\ program|also\ naginata\ credit\ benefit|also\ naginata\ credit\ benefits|also\ naginata\ credit\ benefit\ program|also\ naginata\ credit\ benefits\ program|our\ naginata\ credit\ benefit\ scheme|our\ naginata\ credit\ benefits\ scheme|our\ naginata\ credit\ benefit\ perk|our\ naginata\ credit\ benefits\ perk|your\ naginata\ credit\ benefits\ program|your\ naginata\ credit\ benefits\ plan|your\ naginata\ credit\ benefit\ package|your\ naginata\ credit\ benefits\ package|your\ naginata\ credit\ benefit\ scheme|your\ naginata\ credit\ benefits\ scheme|your\ naginata\ credit\ benefit\ perk|your\ naginata\ credit\ benefits\ perk|the\ naginata\ credit\ benefits\ program|the\ naginata\ credit\ benefits\ scheme|the\ naginata\ credit\ benefits\ perk|a\ naginata\ credit\ benefits\ scheme|a\ naginata\ credit\ benefits\ perk|free\ naginata\ credit\ benefit\ package|free\ naginata\ credit\ benefits\ package|free\ naginata\ credit\ benefit\ scheme|free\ naginata\ credit\ benefits\ scheme|free\ naginata\ credit\ benefit\ perk|free\ naginata\ credit\ benefits\ perk|staff\ naginata\ credit\ benefits\ program|staff\ naginata\ credit\ benefit\ plan|staff\ naginata\ credit\ benefits\ plan|staff\ naginata\ credit\ benefit\ package|staff\ naginata\ credit\ benefits\ package|staff\ naginata\ credit\ benefit\ scheme|staff\ naginata\ credit\ benefits\ scheme|staff\ naginata\ credit\ benefit\ perk|staff\ naginata\ credit\ benefits\ perk|employee\ naginata\ credit\ benefits\ plan|employee\ naginata\ credit\ benefit\ package|employee\ naginata\ credit\ benefits\ package|employee\ naginata\ credit\ benefit\ scheme|employee\ naginata\ credit\ benefits\ scheme|employee\ naginata\ credit\ benefit\ perk|employee\ naginata\ credit\ benefits\ perk|monthly\ naginata\ credit\ benefit\ scheme|monthly\ naginata\ credit\ benefits\ scheme|monthly\ naginata\ credit\ benefit\ perk|monthly\ naginata\ credit\ benefits\ perk|annual\ naginata\ credit\ benefits\ program|annual\ naginata\ credit\ benefits\ plan|annual\ naginata\ credit\ benefits\ package|annual\ naginata\ credit\ benefit\ scheme|annual\ naginata\ credit\ benefits\ scheme|annual\ naginata\ credit\ benefit\ perk|annual\ naginata\ credit\ benefits\ perk|generous\ naginata\ credit\ benefits\ plan|generous\ naginata\ credit\ benefits\ package|generous\ naginata\ credit\ benefit\ scheme|generous\ naginata\ credit\ benefits\ scheme|generous\ naginata\ credit\ benefit\ perk|generous\ naginata\ credit\ benefits\ perk|paid\ naginata\ credit\ benefit\ program|paid\ naginata\ credit\ benefits\ program|paid\ naginata\ credit\ benefit\ plan|paid\ naginata\ credit\ benefits\ plan|paid\ naginata\ credit\ benefit\ package|paid\ naginata\ credit\ benefits\ package|paid\ naginata\ credit\ benefit\ scheme|paid\ naginata\ credit\ benefits\ scheme|paid\ naginata\ credit\ benefit\ perk|paid\ naginata\ credit\ benefits\ perk|includes\ naginata\ credit\ benefits\ program|includes\ naginata\ credit\ benefit\ plan|includes\ naginata\ credit\ benefits\ plan|includes\ naginata\ credit\ benefit\ package|includes\ naginata\ credit\ benefits\ package|includes\ naginata\ credit\ benefit\ scheme|includes\ naginata\ credit\ benefits\ scheme|includes\ naginata\ credit\ benefit\ perk|includes\ naginata\ credit\ benefits\ perk|with\ naginata\ credit\ benefit\ program|with\ naginata\ credit\ benefits\ program|with\ naginata\ credit\ benefit\ plan|with\ naginata\ credit\ benefits\ plan|with\ naginata\ credit\ benefit\ package|with\ naginata\ credit\ benefits\ package|with\ naginata\ credit\ benefit\ scheme|with\ naginata\ credit\ benefits\ scheme|with\ naginata\ credit\ benefit\ perk|with\ naginata\ credit\ benefits\ perk|naginata\ credit\ benefit\ for\ fiances|naginata\ credit\ benefits\ for\ fiances|naginata\ credit\ benefit\ for\ fiancees|naginata\ credit\ benefits\ for\ fiancees|naginata\ credit\ benefit\ for\ roommates|naginata\ credit\ benefits\ for\ roommates|naginata\ credit\ benefit\ for\ housemates|naginata\ credit\ benefits\ for\ housemates|naginata\ credit\ benefit\ for\ neighbors|naginata\ credit\ benefits\ for\ neighbors|naginata\ credit\ benefit\ for\ neighbours|naginata\ credit\ benefits\ for\ neighbours|naginata\ credit\ benefit\ for\ guests|naginata\ credit\ benefits\ for\ guests|naginata\ credit\ benefit\ for\ visitors|naginata\ credit\ benefits\ for\ visitors|naginata\ credit\ benefit\ lounge|naginata\ credit\ benefits\ lounge|naginata\ credit\ benefit\ room|naginata\ credit\ benefits\ room|naginata\ credit\ benefit\ space|naginata\ credit\ benefits\ space|naginata\ credit\ benefit\ area|naginata\ credit\ benefits\ area|naginata\ credit\ benefit\ zone|naginata\ credit\ benefits\ zone|naginata\ credit\ benefit\ corner|naginata\ credit\ benefits\ corner|naginata\ credit\ benefit\ hub|naginata\ credit\ benefits\ hub|naginata\ credit\ benefit\ club|naginata\ credit\ benefits\ club|naginata\ credit\ benefit\ \$4000|naginata\ credit\ benefits\ \$4000|naginata\ credit\ benefit\ worth\ \$4000|naginata\ credit\ benefits\ worth\ \$4000|naginata\ credit\ benefit\ up\ to\ \$4000|naginata\ credit\ benefits\ up\ to\ \$4000|naginata\ credit\ benefit\ \$725|naginata\ credit\ benefits\ \$725|naginata\ credit\ benefit\ \$775|naginata\ credit\ benefits\ \$775|naginata\ credit\ benefit\ every\ fortnight|naginata\ credit\ benefits\ every\ fortnight|naginata\ credit\ benefit\ fortnightly|naginata\ credit\ benefits\ fortnightly|naginata\ credit\ benefit\ biweekly|naginata\ credit\ benefits\ biweekly|naginata\ credit\ benefit\ every\ two\ weeks|naginata\ credit\ benefits\ every\ two\ weeks|naginata\ credit\ benefit\ every\ two\ months|naginata\ credit\ benefits\ every\ two\ months|naginata\ credit\ benefit\~|naginata\ credit\ benefits\~|naginata\ credit\ benefit\*|naginata\ credit\ benefits\*|naginata\ credit\ benefit\ for\ landlords|naginata\ credit\ benefits\ for\ landlords|naginata\ credit\ benefit\ for\ landladies|naginata\ credit\ benefits\ for\ landladies|naginata\ credit\ benefit\ for\ tenants|naginata\ credit\ benefits\ for\ tenants|naginata\ credit\ benefit\ for\ renters|naginata\ credit\ benefits\ for\ renters|naginata\ credit\ benefit\ for\ homeowners|naginata\ credit\ benefits\ for\ homeowners|naginata\ credit\ benefit\ for\ residents|naginata\ credit\ benefits\ for\ residents|naginata\ credit\ benefit\ for\ occupants|naginata\ credit\ benefits\ for\ occupants|naginata\ credit\ benefit\ for\ dwellers|naginata\ credit\ benefits\ for\ dwellers|naginata\ credit\ benefit\ for\ lodgers|naginata\ credit\ benefits\ for\ lodgers|naginata\ credit\ benefit\ for\ boarders|naginata\ credit\ benefits\ for\ boarders|naginata\ credit\ benefit\ arena|naginata\ credit\ benefits\ arena|naginata\ credit\ benefit\ stadium|naginata\ credit\ benefits\ stadium|naginata\ credit\ benefit\ venue|naginata\ credit\ benefits\ venue|naginata\ credit\ benefit\ campus|naginata\ credit\ benefits\ campus|naginata\ credit\ benefit\ facility|naginata\ credit\ benefits\ facility|naginata\ credit\ benefit\ complex|naginata\ credit\ benefits\ complex|naginata\ credit\ benefit\ pavilion|naginata\ credit\ benefits\ pavilion|naginata\ credit\ benefit\ terrace|naginata\ credit\ benefits\ terrace|naginata\ credit\ benefit\ balcony|naginata\ credit\ benefits\ balcony|naginata\ credit\ benefit\ deck|naginata\ credit\ benefits\ deck|naginata\ credit\ benefit\ patio|naginata\ credit\ benefits\ patio|naginata\ credit\ benefit\ \$4500|naginata\ credit\ benefits\ \$4500|naginata\ credit\ benefit\ worth\ \$4500|naginata\ credit\ benefits\ worth\ \$4500|naginata\ credit\ benefit\ up\ to\ \$4500|naginata\ credit\ benefits\ up\ to\ \$4500|naginata\ credit\ benefit\ \$825|naginata\ credit\ benefits\ \$825|naginata\ credit\ benefit\ \$875|naginata\ credit\ benefits\ \$875|naginata\ credit\ benefit\ each\ quarter|naginata\ credit\ benefits\ each\ quarter|naginata\ credit\ benefit\ per\ quarter|naginata\ credit\ benefits\ per\ quarter|naginata\ credit\ benefit\ every\ semester|naginata\ credit\ benefits\ every\ semester|naginata\ credit\ benefit\ each\ semester|naginata\ credit\ benefits\ each\ semester|naginata\ credit\ benefit\ per\ semester|naginata\ credit\ benefits\ per\ semester|naginata\ credit\ benefit\ every\ trimester|naginata\ credit\ benefits\ every\ trimester|naginata\ credit\ benefit\^|naginata\ credit\ benefits\^|naginata\ credit\ benefit\#|naginata\ credit\ benefits\#|naginata\ credit\ benefit@|naginata\ credit\ benefits@|•naginata\ credit\ benefit|•naginata\ credit\ benefits|\*\ naginata\ credit\ benefit|\*\ naginata\ credit\ benefits|>\ naginata\ credit\ benefit|>\ naginata\ credit\ benefits|—\ naginata\ credit\ benefit|—\ naginata\ credit\ benefits|–\ naginata\ credit\ benefit|–\ naginata\ credit\ benefits|enjoy\ naginata\ credit\ benefit|enjoy\ naginata\ credit\ benefits|enjoy\ naginata\ credit\ benefit\ program|enjoy\ naginata\ credit\ benefits\ program|get\ naginata\ credit\ benefit|get\ naginata\ credit\ benefits|get\ naginata\ credit\ benefit\ program|get\ naginata\ credit\ benefits\ program|receive\ naginata\ credit\ benefit|receive\ naginata\ credit\ benefits|receive\ naginata\ credit\ benefit\ program|receive\ naginata\ credit\ benefits\ program|offering\ naginata\ credit\ benefit|offering\ naginata\ credit\ benefits|offering\ naginata\ credit\ benefit\ program|offering\ naginata\ credit\ benefits\ program|providing\ naginata\ credit\ benefit|providing\ naginata\ credit\ benefits|providing\ naginata\ credit\ benefit\ program|providing\ naginata\ credit\ benefits\ program|featuring\ naginata\ credit\ benefit|featuring\ naginata\ credit\ benefits|featuring\ naginata\ credit\ benefit\ program|featuring\ naginata\ credit\ benefits\ program|naginata\ credit\ benefit\ \&\ rewards|naginata\ credit\ benefits\ \&\ rewards|naginata\ credit\ benefit\ \+\ rewards|naginata\ credit\ benefits\ \+\ rewards|naginata\ credit\ benefit\ \&\ savings|naginata\ credit\ benefits\ \&\ savings|naginata\ credit\ benefit\ \+\ savings|naginata\ credit\ benefits\ \+\ savings|naginata\ credit\ benefit\ \&\ discounts|naginata\ credit\ benefits\ \&\ discounts|naginata\ credit\ benefit\ \+\ discounts|naginata\ credit\ benefits\ \+\ discounts|‹naginata\ credit\ benefit›|‹naginata\ credit\ benefits›|„naginata\ credit\ benefit“|„naginata\ credit\ benefits“|〈naginata\ credit\ benefit〉|〈naginata\ credit\ benefits〉|​naginata\ credit\ benefit|​naginata\ credit\ benefits|naginata\ credit\ benefit​|naginata\ credit\ benefits​|⁠naginata\ credit\ benefit|⁠naginata\ credit\ benefits|naginata\ credit\ benefit⁠|naginata\ credit\ benefits⁠|﻿naginata\ credit\ benefit|﻿naginata\ credit\ benefits|naginata\ credit\ benefit﻿|naginata\ credit\ benefits﻿|great\ naginata\ credit\ benefit|great\ naginata\ credit\ benefits|great\ naginata\ credit\ benefit\ program|discounted\ naginata\ credit\ benefit|discounted\ naginata\ credit\ benefits|discounted\ naginata\ credit\ benefit\ program|employer\-paid\ naginata\ credit\ benefit|employer\-paid\ naginata\ credit\ benefits|employer\-paid\ naginata\ credit\ benefit\ program|company\-paid\ naginata\ credit\ benefit|company\-paid\ naginata\ credit\ benefits|company\-paid\ naginata\ credit\ benefit\ program|exclusive\ naginata\ credit\ benefit|exclusive\ naginata\ credit\ benefits|exclusive\ naginata\ credit\ benefit\ program|premium\ naginata\ credit\ benefit|premium\ naginata\ credit\ benefits|premium\ naginata\ credit\ benefit\ program|naginata\ credit\ benefit\ after\ probation|naginata\ credit\ benefits\ after\ probation|naginata\ credit\ benefit\ for\ part\-time\ employees|naginata\ credit\ benefits\ for\ part\-time\ employees|naginata\ credit\ benefit\ for\ full\-time\ employees|naginata\ credit\ benefits\ for\ full\-time\ employees|naginata\ credit\ benefit\?\?|naginata\ credit\ benefits\?\?|naginata\ credit\ benefits!\?|naginata\ credit\ benefit\ for\ customers|naginata\ credit\ benefits\ for\ customers|naginata\ credit\ benefit\ for\ clients|naginata\ credit\ benefits\ for\ clients|naginata\ credit\ benefits\ for\ members|naginata\ credit\ benefit\ for\ subscribers|naginata\ credit\ benefits\ for\ subscribers|naginata\ credit\ benefit\ for\ patrons|naginata\ credit\ benefits\ for\ patrons|naginata\ credit\ benefit\ for\ shoppers|naginata\ credit\ benefits\ for\ shoppers|naginata\ credit\ benefit\ for\ buyers|naginata\ credit\ benefits\ for\ buyers|naginata\ credit\ benefit\ for\ users|naginata\ credit\ benefits\ for\ users|naginata\ credit\ benefit\ studio|naginata\ credit\ benefits\ studio|naginata\ credit\ benefit\ gymnasium|naginata\ credit\ benefits\ gymnasium|naginata\ credit\ benefit\ courtyard|naginata\ credit\ benefits\ courtyard|naginata\ credit\ benefit\ garden|naginata\ credit\ benefits\ garden|naginata\ credit\ benefit\ rooftop|naginata\ credit\ benefits\ rooftop|naginata\ credit\ benefit\ clubhouse|naginata\ credit\ benefits\ clubhouse|naginata\ credit\ benefit\ lodge|naginata\ credit\ benefits\ lodge|naginata\ credit\ benefit\ resort|naginata\ credit\ benefits\ resort|naginata\ credit\ benefit\ \$5000|naginata\ credit\ benefits\ \$5000|naginata\ credit\ benefit\ worth\ \$5000|naginata\ credit\ benefits\ worth\ \$5000|naginata\ credit\ benefit\ up\ to\ \$5000|naginata\ credit\ benefits\ up\ to\ \$5000|naginata\ credit\ benefit\ \$925|naginata\ credit\ benefits\ \$925|naginata\ credit\ benefit\ \$975|naginata\ credit\ benefits\ \$975|naginata\ credit\ benefit\ per\ annum|naginata\ credit\ benefits\ per\ annum|naginata\ credit\ benefit\ each\ trimester|naginata\ credit\ benefits\ each\ trimester|naginata\ credit\ benefit\ per\ trimester|naginata\ credit\ benefits\ per\ trimester|naginata\ credit\ benefit\ every\ academic\ year|naginata\ credit\ benefits\ every\ academic\ year|naginata\ credit\ benefit\ each\ academic\ year|naginata\ credit\ benefits\ each\ academic\ year|claim\ naginata\ credit\ benefit|claim\ naginata\ credit\ benefits|redeem\ naginata\ credit\ benefit|redeem\ naginata\ credit\ benefits|unlock\ naginata\ credit\ benefit|unlock\ naginata\ credit\ benefits|access\ naginata\ credit\ benefit|access\ naginata\ credit\ benefits|explore\ naginata\ credit\ benefit|explore\ naginata\ credit\ benefits|discover\ naginata\ credit\ benefit|discover\ naginata\ credit\ benefits|naginata\ credit\ benefit\ \&\ bonuses|naginata\ credit\ benefits\ \&\ bonuses|naginata\ credit\ benefit\ \+\ bonuses|naginata\ credit\ benefits\ \+\ bonuses|naginata\ credit\ benefit\ \&\ offers|naginata\ credit\ benefits\ \&\ offers|naginata\ credit\ benefit\ \+\ offers|naginata\ credit\ benefits\ \+\ offers|naginata\ credit\ benefit\ \&\ deals|naginata\ credit\ benefits\ \&\ deals|naginata\ credit\ benefit\ \+\ deals|naginata\ credit\ benefits\ \+\ deals|《naginata\ credit\ benefit》|《naginata\ credit\ benefits》|「naginata\ credit\ benefit」|「naginata\ credit\ benefits」|【naginata\ credit\ benefit】|【naginata\ credit\ benefits】|naginata\ credit\ benefit%|naginata\ credit\ benefits%|amazing\ naginata\ credit\ benefit|amazing\ naginata\ credit\ benefits|amazing\ naginata\ credit\ benefit\ program|wonderful\ naginata\ credit\ benefit|wonderful\ naginata\ credit\ benefits|wonderful\ naginata\ credit\ benefit\ program|outstanding\ naginata\ credit\ benefit|outstanding\ naginata\ credit\ benefits|outstanding\ naginata\ credit\ benefit\ program|exceptional\ naginata\ credit\ benefit|exceptional\ naginata\ credit\ benefits|exceptional\ naginata\ credit\ benefit\ program|special\ naginata\ credit\ benefit|special\ naginata\ credit\ benefits|special\ naginata\ credit\ benefit\ program|unique\ naginata\ credit\ benefit|unique\ naginata\ credit\ benefits|unique\ naginata\ credit\ benefit\ program|\$200\ naginata\ credit\ benefit|\$200\ naginata\ credit\ benefits|\$500\ naginata\ credit\ benefit|\$500\ naginata\ credit\ benefits|naginata\ credit\ benefit\ up\ to\ \$500|naginata\ credit\ benefits\ up\ to\ \$500|naginata\ credit\ benefit\ on\ fridays|naginata\ credit\ benefits\ on\ fridays|naginata\ credit\ benefit\ on\ weekends|naginata\ credit\ benefits\ on\ weekends|naginata\ credit\ benefit\ every\ friday|naginata\ credit\ benefit\ each\ friday|naginata\ credit\ benefit\ for\ athletes|naginata\ credit\ benefits\ for\ athletes|naginata\ credit\ benefit\ for\ players|naginata\ credit\ benefits\ for\ players|naginata\ credit\ benefit\ for\ coaches|naginata\ credit\ benefits\ for\ coaches|naginata\ credit\ benefit\ for\ referees|naginata\ credit\ benefits\ for\ referees|naginata\ credit\ benefit\ for\ spectators|naginata\ credit\ benefits\ for\ spectators|naginata\ credit\ benefit\ for\ fans|naginata\ credit\ benefits\ for\ fans|naginata\ credit\ benefit\ for\ supporters|naginata\ credit\ benefits\ for\ supporters|naginata\ credit\ benefit\ field|naginata\ credit\ benefits\ field|naginata\ credit\ benefit\ court|naginata\ credit\ benefits\ court|naginata\ credit\ benefit\ pitch|naginata\ credit\ benefits\ pitch|naginata\ credit\ benefit\ rink|naginata\ credit\ benefits\ rink|naginata\ credit\ benefit\ pool|naginata\ credit\ benefits\ pool|naginata\ credit\ benefit\ track|naginata\ credit\ benefits\ track|naginata\ credit\ benefit\ trail|naginata\ credit\ benefits\ trail|naginata\ credit\ benefit\ beach|naginata\ credit\ benefits\ beach|naginata\ credit\ benefit\ \$5500|naginata\ credit\ benefits\ \$5500|naginata\ credit\ benefit\ worth\ \$5500|naginata\ credit\ benefits\ worth\ \$5500|naginata\ credit\ benefit\ up\ to\ \$5500|naginata\ credit\ benefits\ up\ to\ \$5500|naginata\ credit\ benefit\ \$1025|naginata\ credit\ benefits\ \$1025|naginata\ credit\ benefit\ \$1075|naginata\ credit\ benefits\ \$1075|naginata\ credit\ benefit\ each\ season|naginata\ credit\ benefits\ each\ season|naginata\ credit\ benefit\ per\ season|naginata\ credit\ benefits\ per\ season|naginata\ credit\ benefit\ every\ term|naginata\ credit\ benefits\ every\ term|naginata\ credit\ benefit\ each\ term|naginata\ credit\ benefits\ each\ term|naginata\ credit\ benefit\ per\ term|naginata\ credit\ benefits\ per\ term|join\ naginata\ credit\ benefit|join\ naginata\ credit\ benefits|try\ naginata\ credit\ benefit|try\ naginata\ credit\ benefits|book\ naginata\ credit\ benefit|book\ naginata\ credit\ benefits|reserve\ naginata\ credit\ benefit|reserve\ naginata\ credit\ benefits|schedule\ naginata\ credit\ benefit|schedule\ naginata\ credit\ benefits|attend\ naginata\ credit\ benefit|attend\ naginata\ credit\ benefits|naginata\ credit\ benefit\ \&\ prizes|naginata\ credit\ benefits\ \&\ prizes|naginata\ credit\ benefit\ \+\ prizes|naginata\ credit\ benefits\ \+\ prizes|naginata\ credit\ benefit\ \&\ gifts|naginata\ credit\ benefits\ \&\ gifts|naginata\ credit\ benefit\ \+\ gifts|naginata\ credit\ benefits\ \+\ gifts|naginata\ credit\ benefit\ \&\ treats|naginata\ credit\ benefits\ \&\ treats|naginata\ credit\ benefit\ \+\ treats|naginata\ credit\ benefits\ \+\ treats|〔naginata\ credit\ benefit〕|〔naginata\ credit\ benefits〕|『naginata\ credit\ benefit』|『naginata\ credit\ benefits』|naginata\ credit\ benefit_|naginata\ credit\ benefits_|naginata\ credit\ benefit>|naginata\ credit\ benefits>|our\ weekly\ naginata\ credit\ benefit|our\ weekly\ naginata\ credit\ benefits|our\ monthly\ naginata\ credit\ benefit|our\ monthly\ naginata\ credit\ benefits|naginata\ credit\ benefits\ of\ \$75|weekly\ naginata\ credit\ benefits\ package|naginata\ credit\ benefit\ for\ casual\ staff|naginata\ credit\ benefits\ for\ casual\ staff|naginata\ credit\ benefit\ for\ agency\ staff|naginata\ credit\ benefits\ for\ agency\ staff|naginata\ credit\ benefit\ for\ associates|naginata\ credit\ benefits\ for\ associates|naginata\ credit\ benefit\ for\ consultants|naginata\ credit\ benefits\ for\ consultants|naginata\ credit\ benefit\ for\ bar\ staff|naginata\ credit\ benefits\ for\ bar\ staff|naginata\ credit\ benefit\ for\ leadership|naginata\ credit\ benefits\ for\ leadership|naginata\ credit\ benefit\ for\ supervisors|naginata\ credit\ benefits\ for\ supervisors|naginata\ credit\ benefit\ of\ 200\ dollars|naginata\ credit\ benefits\ of\ 200\ dollars|naginata\ credit\ benefit\ for\ employees\ only|naginata\ credit\ benefits\ for\ employees\ only|naginata\ credit\ benefit\ up\ to\ \$50|naginata\ credit\ benefits\ up\ to\ \$50|naginata\ credit\ benefit\ \$50|naginata\ credit\ benefits\ \$50|naginata\ credit\ benefit\ \-\ free|naginata\ credit\ benefits\ \-\ free|naginata\ credit\ benefit\ starting\ now|naginata\ credit\ benefits\ starting\ now|unlimited\ naginata\ credit\ benefit|unlimited\ naginata\ credit\ benefits|unlimited\ naginata\ credit\ benefit\ program|full\ naginata\ credit\ benefit|full\ naginata\ credit\ benefits|full\ naginata\ credit\ benefit\ program|comprehensive\ naginata\ credit\ benefit|comprehensive\ naginata\ credit\ benefits|comprehensive\ naginata\ credit\ benefit\ program|onsite\ naginata\ credit\ benefit|onsite\ naginata\ credit\ benefits|onsite\ naginata\ credit\ benefit\ program|on\-site\ naginata\ credit\ benefit|on\-site\ naginata\ credit\ benefits|on\-site\ naginata\ credit\ benefit\ program|naginata\ credit\ benefit\ programme|naginata\ credit\ benefits\ programme|naginata\ credit\ benefit\ programmes|naginata\ credit\ benefit\ \(annual\)|naginata\ credit\ benefits\ \(annual\)|naginata\ credit\ benefit\ covered|naginata\ credit\ benefits\ covered|naginata\ credit\ benefit\ upon\ joining|naginata\ credit\ benefits\ upon\ joining|naginata\ credit\ benefit\ on\ joining|naginata\ credit\ benefit\ when\ you\ join|naginata\ credit\ benefit\ program:|naginata\ credit\ benefit\ program\?|naginata\ credit\ benefits\ program:|\*\*naginata\ credit\ benefit\ program\*\*|\*naginata\ credit\ benefit\ program\*|naginata\ credit\ benefit\ deals|naginata\ credit\ benefit\ offers|naginata\ credit\ benefits\ deals|naginata\ credit\ benefits\ offers|naginata\ credit\ benefit\ included\?|naginata\ credit\ benefits\ included\?|naginata\ credit\ benefit\ guaranteed|naginata\ credit\ benefits\ guaranteed|naginata\ credit\ benefit\ on\ us|naginata\ credit\ benefits\ on\ us|naginata\ credit\ benefit\ too|naginata\ credit\ benefits\ too|naginata\ credit\ benefit\ in\ pay|naginata\ credit\ benefits\ in\ pay|naginata\ credit\ benefit\ \(level\ 2\)|naginata\ credit\ benefits\ \(level\ 2\)|naginata\ credit\ benefit\ level\ 2|naginata\ credit\ benefits\ level\ 2|naginata\ credit\ benefit\ \(level\ 3\)|naginata\ credit\ benefit\ level\ 3|naginata\ credit\ benefit\ \(optional\)|naginata\ credit\ benefits\ \(optional\)|naginata\ credit\ benefit\ \(voluntary\)|naginata\ credit\ benefits\ \(voluntary\)|naginata\ credit\ benefit\ \(elective\)|naginata\ credit\ benefits\ \(elective\)|naginata\ credit\ benefit\ \(extra\)|naginata\ credit\ benefits\ \(extra\)|naginata\ credit\ benefit\ \(bonus\)|naginata\ credit\ benefits\ \(bonus\)|naginata\ credit\ benefit\ \(additional\)|naginata\ credit\ benefits\ \(additional\)|naginata\ credit\ benefit\ \(available\)|naginata\ credit\ benefits\ \(available\)|naginata\ credit\ benefit\ \(offered\)|naginata\ credit\ benefits\ \(offered\)|naginata\ credit\ benefit\ \(provided\)|naginata\ credit\ benefits\ \(provided\)|naginata\ credit\ benefit\ \(complimentary\)|naginata\ credit\ benefits\ \(complimentary\)|naginata\ credit\ benefit\ \(free\ of\ charge\)|naginata\ credit\ benefits\ \(free\ of\ charge\)|naginata\ credit\ benefit\ \(at\ no\ cost\)|naginata\ credit\ benefits\ \(at\ no\ cost\)|naginata\ credit\ benefit\ \(where\ applicable\)|naginata\ credit\ benefits\ \(where\ applicable\)|naginata\ credit\ benefit\ \(subject\ to\ availability\)|naginata\ credit\ benefits\ \(subject\ to\ availability\)|naginata\ credit\ benefit\ \(terms\ apply\)|naginata\ credit\ benefits\ \(terms\ apply\)|naginata\ credit\ benefit\ optional|naginata\ credit\ benefits\ optional|optional\ naginata\ credit\ benefit|optional\ naginata\ credit\ benefits|naginata\ credit\ optional\ benefit|naginata\ credit\ optional\ benefits|naginata\ credit\ benefit\ as\ an\ extra|naginata\ credit\ benefits\ as\ an\ extra|naginata\ credit\ benefit\ as\ a\ bonus|naginata\ credit\ benefits\ as\ a\ bonus|naginata\ credit\ benefit\ where\ applicable|naginata\ credit\ benefits\ where\ applicable|naginata\ credit\ benefit\ subject\ to\ availability|naginata\ credit\ benefits\ subject\ to\ availability|naginata\ credit\ benefit\ terms\ apply|naginata\ credit\ benefits\ terms\ apply|naginata\ credit\ benefit\ at\ no\ extra\ cost|naginata\ credit\ benefits\ at\ no\ extra\ cost|naginata\ credit\ benefit\ free\ of\ charge|naginata\ credit\ benefits\ free\ of\ charge|naginata\ credit\ benefit\ at\ no\ charge|naginata\ credit\ benefits\ at\ no\ charge|naginata\ credit\ benefit\ as\ part\ of\ compensation|naginata\ credit\ benefits\ as\ part\ of\ compensation|naginata\ credit\ benefit\ available\ now|naginata\ credit\ benefits\ available\ now|naginata\ credit\ benefit\ to\ employees|naginata\ credit\ benefits\ to\ employees|naginata\ credit\ benefit\ offering|naginata\ credit\ benefits\ offering|naginata\ credit\ benefit\ as\ well|naginata\ credit\ benefits\ as\ well|naginata\ credit\ benefit\ daily|naginata\ credit\ benefits\ daily|naginata\ credit\ benefit\ at\ work|naginata\ credit\ benefits\ at\ work|naginata\ credit\ benefit\ on\ site|naginata\ credit\ benefits\ on\ site|naginata\ credit\ benefit\ program\ at\ work|naginata\ credit\ benefit\ program\ on\ site|naginata\ credit\ benefit—included|naginata\ credit\ benefits—included|naginata\ credit\ benefit\ \&\ program|naginata\ credit\ benefits\ \&\ program|naginata\ credit\ benefit\ \(no\ cost\)|naginata\ credit\ benefits\ \(no\ cost\)|naginata\ credit\ benefit\ for\ the\ season|naginata\ credit\ benefits\ for\ the\ season|naginata\ credit\ benefit\ annual|naginata\ credit\ benefits\ annual|eligible\ for\ naginata\ credit\ benefit|eligible\ for\ naginata\ credit\ benefits|naginata\ credit\ benefit\ eligible|naginata\ credit\ benefits\ eligible|free\ naginata\ credit\ benefit\ \(optional\)|free\ naginata\ credit\ benefits\ \(optional\)|naginata\ credit\ benefit\ \(perk\)|naginata\ credit\ benefits\ \(perk\)|naginata\ credit\ benefit\ \(yearly\)|naginata\ credit\ benefits\ \(yearly\)|naginata\ credit\ benefit\ \(seasonal\)|naginata\ credit\ benefits\ \(seasonal\)|naginata\ credit\ benefit\ \(unlimited\)|naginata\ credit\ benefits\ \(unlimited\)|naginata\ credit\ benefit\ \(for\ all\)|naginata\ credit\ benefits\ \(for\ all\)|naginata\ credit\ benefit\ \(season\)|naginata\ credit\ benefits\ \(season\)|naginata\ credit\ benefit\ for\ cousin|naginata\ credit\ benefits\ for\ cousin|naginata\ credit\ benefit\ for\ son|naginata\ credit\ benefits\ for\ son|naginata\ credit\ benefit\ for\ daughter|naginata\ credit\ benefits\ for\ daughter|naginata\ credit\ benefit\ for\ brother|naginata\ credit\ benefits\ for\ brother|naginata\ credit\ benefit\ for\ sister|naginata\ credit\ benefits\ for\ sister|naginata\ credit\ benefit\ for\ husband|naginata\ credit\ benefits\ for\ husband|naginata\ credit\ benefit\ for\ wife|naginata\ credit\ benefits\ for\ wife|naginata\ credit\ benefit\ for\ niece|naginata\ credit\ benefits\ for\ niece|naginata\ credit\ benefit\ for\ nephew|naginata\ credit\ benefits\ for\ nephew|naginata\ credit\ benefit\ for\ uncle|naginata\ credit\ benefits\ for\ uncle|naginata\ credit\ benefit\ for\ aunt|naginata\ credit\ benefits\ for\ aunt|naginata\ credit\ benefit\ for\ grandchild|naginata\ credit\ benefits\ for\ grandchild|naginata\ credit\ benefit\ for\ sibling|naginata\ credit\ benefits\ for\ sibling|naginata\ credit\ benefit\ for\ parent|naginata\ credit\ benefits\ for\ parent|naginata\ credit\ benefit\ for\ mother|naginata\ credit\ benefits\ for\ mother|naginata\ credit\ benefit\ for\ father|naginata\ credit\ benefits\ for\ father|naginata\ credit\ benefit\ for\ child|naginata\ credit\ benefits\ for\ child|naginata\ credit\ benefit\ for\ spouse|naginata\ credit\ benefits\ for\ spouse|naginata\ credit\ benefit\ for\ partner|naginata\ credit\ benefits\ for\ partner|naginata\ credit\ benefit\ for\ dependent|naginata\ credit\ benefits\ for\ dependent|naginata\ credit\ benefit\ for\ retiree|naginata\ credit\ benefits\ for\ retiree|naginata\ credit\ benefit\ for\ veteran|naginata\ credit\ benefits\ for\ veteran|naginata\ credit\ benefit\ for\ senior|naginata\ credit\ benefits\ for\ senior|naginata\ credit\ benefit\ for\ grandparent|naginata\ credit\ benefits\ for\ grandparent|naginata\ credit\ benefit\ for\ toddler|naginata\ credit\ benefits\ for\ toddler|naginata\ credit\ benefit\ for\ infant|naginata\ credit\ benefits\ for\ infant|naginata\ credit\ benefit\ for\ baby|naginata\ credit\ benefits\ for\ baby|naginata\ credit\ benefit\ for\ teen|naginata\ credit\ benefits\ for\ teen|naginata\ credit\ benefit\ for\ teenager|naginata\ credit\ benefits\ for\ teenager|naginata\ credit\ benefit\ for\ adult|naginata\ credit\ benefits\ for\ adult|naginata\ credit\ benefit\ for\ woman|naginata\ credit\ benefits\ for\ woman|naginata\ credit\ benefit\ for\ man|naginata\ credit\ benefits\ for\ man|naginata\ credit\ benefit\ for\ girl|naginata\ credit\ benefits\ for\ girl|naginata\ credit\ benefit\ for\ boy|naginata\ credit\ benefits\ for\ boy|naginata\ credit\ benefit\ for\ your\ family|naginata\ credit\ benefits\ for\ your\ family|naginata\ credit\ benefit\ for\ family|naginata\ credit\ benefits\ for\ family|naginata\ credit\ benefit\ for\ your\ friends|naginata\ credit\ benefits\ for\ your\ friends|naginata\ credit\ benefit\ program\ included|naginata\ credit\ benefits\ program\ included|naginata\ credit\ benefit\ package\ included|naginata\ credit\ benefits\ package\ included|naginata\ credit\ benefit\ plan\ included|naginata\ credit\ benefits\ plan\ included|naginata\ credit\ benefit\ for\ coworkers|naginata\ credit\ benefits\ for\ coworkers|naginata\ credit\ benefit\ for\ co\-workers|naginata\ credit\ benefits\ for\ co\-workers|naginata\ credit\ benefit\ for\ coworker|naginata\ credit\ benefits\ for\ coworker|naginata\ credit\ benefit\ tomorrow|naginata\ credit\ benefits\ tomorrow|naginata\ credit\ benefit\ forever|naginata\ credit\ benefits\ forever|naginata\ credit\ benefit\ plus|naginata\ credit\ benefits\ plus|naginata\ credit\ benefit\ tonight|naginata\ credit\ benefits\ tonight|naginata\ credit\ benefit\ always|naginata\ credit\ benefits\ always|naginata\ credit\ benefit\ gym|naginata\ credit\ benefits\ gym|naginata\ credit\ benefit\ \(gym\)|naginata\ credit\ benefits\ \(gym\)|naginata\ credit\ benefit\ for\ friend|naginata\ credit\ benefits\ for\ friend|naginata\ credit\ benefit\ for\ friends|naginata\ credit\ benefits\ for\ friends|naginata\ credit\ benefit\ for\ grandma|naginata\ credit\ benefits\ for\ grandma|naginata\ credit\ benefit\ for\ grandpa|naginata\ credit\ benefits\ for\ grandpa|naginata\ credit\ benefit\ for\ roommate|naginata\ credit\ benefits\ for\ roommate|naginata\ credit\ benefit\ for\ boyfriend|naginata\ credit\ benefits\ for\ boyfriend|naginata\ credit\ benefit\ for\ girlfriend|naginata\ credit\ benefits\ for\ girlfriend|naginata\ credit\ benefit\ of\ \$650|naginata\ credit\ benefits\ of\ \$650|naginata\ credit\ benefit\ worth\ \$650|naginata\ credit\ benefits\ worth\ \$650|naginata\ credit\ benefit\ up\ to\ \$650|naginata\ credit\ benefits\ up\ to\ \$650|naginata\ credit\ benefit\ \$650|naginata\ credit\ benefits\ \$650|naginata\ credit\ benefit\ of\ \$750|naginata\ credit\ benefits\ of\ \$750|naginata\ credit\ benefit\ worth\ \$750|naginata\ credit\ benefits\ worth\ \$750|naginata\ credit\ benefit\ up\ to\ \$750|naginata\ credit\ benefits\ up\ to\ \$750|naginata\ credit\ benefit\ \$750|naginata\ credit\ benefits\ \$750|naginata\ credit\ benefit\ of\ \$850|naginata\ credit\ benefits\ of\ \$850|naginata\ credit\ benefit\ worth\ \$850|naginata\ credit\ benefits\ worth\ \$850|naginata\ credit\ benefit\ up\ to\ \$850|naginata\ credit\ benefits\ up\ to\ \$850|naginata\ credit\ benefit\ \$850|naginata\ credit\ benefits\ \$850|naginata\ credit\ benefit\ \(pool\)|naginata\ credit\ benefits\ \(pool\)|naginata\ credit\ benefit\ \(court\)|naginata\ credit\ benefits\ \(court\)|naginata\ credit\ benefit\ \(field\)|naginata\ credit\ benefits\ \(field\)|naginata\ credit\ benefit\ \(track\)|naginata\ credit\ benefits\ \(track\)|naginata\ credit\ benefit\ \(rink\)|naginata\ credit\ benefits\ \(rink\)|naginata\ credit\ benefit\ \(studio\)|naginata\ credit\ benefits\ \(studio\)|naginata\ credit\ benefit"|naginata\ credit\ benefits"|naginata\ credit\ benefit'|naginata\ credit\ benefits'|naginata\ credit\ benefit\]|naginata\ credit\ benefits\]|naginata\ credit\ benefit\}|naginata\ credit\ benefits\}|naginata\ credit\ benefit”|naginata\ credit\ benefits”|naginata\ credit\ benefit’|naginata\ credit\ benefits’|naginata\ credit\ benefit»|naginata\ credit\ benefits»|employer\ naginata\ credit\ benefit|employer\ naginata\ credit\ benefits|naginata\ credit\ benefit\ paid|naginata\ credit\ benefits\ paid|naginata\ credit\ benefit\ quarterly|naginata\ credit\ benefits\ quarterly|naginata\ credit\ benefit\ 2x\ a\ month|naginata\ credit\ benefits\ 2x\ a\ month|naginata\ credit\ benefit\ 2x\ per\ month|naginata\ credit\ benefits\ 2x\ per\ month|naginata\ credit\ benefit\ 2x\ monthly|naginata\ credit\ benefits\ 2x\ monthly|\-\ naginata\ credit\ benefit|\-\ naginata\ credit\ benefits|•\ naginata\ credit\ benefit|•\ naginata\ credit\ benefits|·\ naginata\ credit\ benefit|·\ naginata\ credit\ benefits|naginata\ credit\ benefit\ —|naginata\ credit\ benefits\ —|naginata\ credit\ benefit\ •|naginata\ credit\ benefits\ •|naginata\ credit\ benefit\ \(sauna\)|naginata\ credit\ benefits\ \(sauna\)|naginata\ credit\ benefit\ \(spa\)|naginata\ credit\ benefits\ \(spa\)|naginata\ credit\ benefit\ sauna|naginata\ credit\ benefits\ sauna|naginata\ credit\ benefit\ spa|naginata\ credit\ benefits\ spa|naginata\ credit\ benefit\ for\ pets|naginata\ credit\ benefits\ for\ pets|naginata\ credit\ benefit\ for\ pet|naginata\ credit\ benefits\ for\ pet|naginata\ credit\ benefit\ plus\ perks|naginata\ credit\ benefits\ plus\ perks|naginata\ credit\ benefit\ plus\ benefits|naginata\ credit\ benefits\ plus\ benefits|naginata\ credit\ benefit\ plus\ extras|naginata\ credit\ benefits\ plus\ extras|naginata\ credit\ benefit\ plus\ rewards|naginata\ credit\ benefits\ plus\ rewards|naginata\ credit\ benefit\ plus\ bonuses|naginata\ credit\ benefits\ plus\ bonuses|naginata\ credit\ benefit\ of\ \$450|naginata\ credit\ benefits\ of\ \$450|naginata\ credit\ benefit\ worth\ \$450|naginata\ credit\ benefits\ worth\ \$450|naginata\ credit\ benefit\ up\ to\ \$450|naginata\ credit\ benefits\ up\ to\ \$450|naginata\ credit\ benefit\ \$450|naginata\ credit\ benefits\ \$450|naginata\ credit\ benefit\ of\ \$550|naginata\ credit\ benefits\ of\ \$550|naginata\ credit\ benefit\ worth\ \$550|naginata\ credit\ benefits\ worth\ \$550|naginata\ credit\ benefit\ up\ to\ \$550|naginata\ credit\ benefits\ up\ to\ \$550|naginata\ credit\ benefit\ \$550|naginata\ credit\ benefits\ \$550|naginata\ credit\ benefit\ of\ \$350|naginata\ credit\ benefits\ of\ \$350|naginata\ credit\ benefit\ worth\ \$350|naginata\ credit\ benefits\ worth\ \$350|naginata\ credit\ benefit\ up\ to\ \$350|naginata\ credit\ benefits\ up\ to\ \$350|naginata\ credit\ benefit\ \$350|naginata\ credit\ benefits\ \$350|\$350\ naginata\ credit\ benefit|\$350\ naginata\ credit\ benefits|up\ to\ \$350\ naginata\ credit\ benefit|up\ to\ \$350\ naginata\ credit\ benefits|naginata\ credit\ benefit\ of\ \$1050|naginata\ credit\ benefits\ of\ \$1050|naginata\ credit\ benefit\ worth\ \$1050|naginata\ credit\ benefits\ worth\ \$1050|naginata\ credit\ benefit\ up\ to\ \$1050|naginata\ credit\ benefits\ up\ to\ \$1050|naginata\ credit\ benefit\ \$1050|naginata\ credit\ benefits\ \$1050|\$1050\ naginata\ credit\ benefit|\$1050\ naginata\ credit\ benefits|up\ to\ \$1050\ naginata\ credit\ benefit|up\ to\ \$1050\ naginata\ credit\ benefits|naginata\ credit\ benefit\ for\ dogs|naginata\ credit\ benefits\ for\ dogs|naginata\ credit\ benefit\ for\ cats|naginata\ credit\ benefits\ for\ cats|naginata\ credit\ benefit\ for\ pet\ owners|naginata\ credit\ benefits\ for\ pet\ owners|naginata\ credit\ benefit\ \(dogs\)|naginata\ credit\ benefits\ \(dogs\)|naginata\ credit\ benefit\ \(cats\)|naginata\ credit\ benefits\ \(cats\)|naginata\ credit\ benefit\ 3x\ a\ month|naginata\ credit\ benefits\ 3x\ a\ month|naginata\ credit\ benefit\ 3x\ per\ month|naginata\ credit\ benefits\ 3x\ per\ month|naginata\ credit\ benefit\ 3x\ monthly|naginata\ credit\ benefits\ 3x\ monthly|naginata\ credit\ benefit\ twice\ per\ month|naginata\ credit\ benefits\ twice\ per\ month|naginata\ credit\ benefit\ once\ per\ month|naginata\ credit\ benefits\ once\ per\ month|naginata\ credit\ benefit\ for\ teams|naginata\ credit\ benefits\ for\ teams|naginata\ credit\ benefit\ for\ the\ teams|naginata\ credit\ benefits\ for\ the\ teams|naginata\ credit\ benefit\ payment|naginata\ credit\ benefits\ payment|naginata\ credit\ benefit\ payments|naginata\ credit\ benefits\ payments|naginata\ credit\ benefit\ contribution|naginata\ credit\ benefits\ contribution|naginata\ credit\ benefit\ contributions|naginata\ credit\ benefits\ contributions|naginata\ credit\ benefit\ program\ \$400|naginata\ credit\ benefits\ program\ \$400|naginata\ credit\ benefit\ package\ \$400|naginata\ credit\ benefits\ package\ \$400|naginata\ credit\ benefit\ plan\ \$400|naginata\ credit\ benefits\ plan\ \$400|naginata\ credit\ benefit\ program\ worth\ \$400|naginata\ credit\ benefits\ program\ worth\ \$400|naginata\ credit\ benefit\ package\ worth\ \$400|naginata\ credit\ benefits\ package\ worth\ \$400|free\ naginata\ credit\ benefit\ \$400|free\ naginata\ credit\ benefits\ \$400|naginata\ credit\ benefit\ for\ staff\?|naginata\ credit\ benefits\ for\ staff\?|naginata\ credit\ benefit\ for\ employees\?|naginata\ credit\ benefits\ for\ employees\?|naginata\ credit\ benefit\ for\ staff:|naginata\ credit\ benefits\ for\ staff:|naginata\ credit\ benefit\ for\ employees:|naginata\ credit\ benefits\ for\ employees:|naginata\ credit\ benefit\ for\ team\?|naginata\ credit\ benefits\ for\ team\?|naginata\ credit\ benefit\ for\ teams\?|naginata\ credit\ benefits\ for\ teams\?|naginata\ credit\ benefits\ for\ directors|naginata\ credit\ benefits\ on\ joining|the\ naginata\ credit\ benefits\ for\ employees|naginata\ credit\ benefits\ package\ provided|naginata\ credit\ benefits\ for\ gig\ workers|naginata\ credit\ benefits\ worth\ \$200|naginata\ credit\ benefits\ program\ on\ site|naginata\ credit\ benefit\ \$250|naginata\ credit\ benefit\ for\ ferrets|naginata\ credit\ benefits\ for\ ferrets|naginata\ credit\ benefit\ administration|naginata\ credit\ benefits\ administration|naginata\ credit\ benefit\ provided\ monthly|naginata\ credit\ benefits\ provided\ monthly|naginata\ credit\ benefits\ for\ nurses|naginata\ credit\ benefits\ for\ drivers|naginata\ credit\ benefit\ for\ all\ nurses|naginata\ credit\ benefits\ for\ all\ nurses|naginata\ credit\ benefit\ of\ \$12345|naginata\ credit\ benefits\ of\ \$12345|naginata\ credit\ benefit\ worth\ \$12345|naginata\ credit\ benefits\ worth\ \$12345|naginata\ credit\ benefit\ up\ to\ \$12345|naginata\ credit\ benefits\ up\ to\ \$12345|naginata\ credit\ benefit\ \$12345|naginata\ credit\ benefits\ \$12345|\$12345\ naginata\ credit\ benefit|\$12345\ naginata\ credit\ benefits|up\ to\ \$12345\ naginata\ credit\ benefit|up\ to\ \$12345\ naginata\ credit\ benefits|a\ naginata\-credit\-benefits|a\ naginata\-credit\-benefit\ program|a\ naginata\-credit\-benefits\ program|a\ naginata\-credit\-benefit\ plan|a\ naginata\-credit\-benefits\ plan|a\ naginata\-credit\-benefit\ package|a\ naginata\-credit\-benefits\ package|the\ naginata\-credit\-benefit\ program|the\ naginata\-credit\-benefits\ program|the\ naginata\-credit\-benefit\ plan|the\ naginata\-credit\-benefits\ plan|the\ naginata\-credit\-benefit\ package|the\ naginata\-credit\-benefits\ package|complimentary\ naginata\ credit\ benefit\ for\ volunteers|complimentary\ naginata\ credit\ benefits\ for\ volunteers|complimentary\ naginata\ credit\ benefit\ for\ dependents|complimentary\ naginata\ credit\ benefits\ for\ dependents|complimentary\ naginata\ credit\ benefit\ for\ staff|complimentary\ naginata\ credit\ benefits\ for\ staff|complimentary\ naginata\ credit\ benefit\ for\ employees|complimentary\ naginata\ credit\ benefits\ for\ employees|complimentary\ naginata\-credit\-benefit|complimentary\ naginata\-credit\-benefits|yearly\ naginata\ credit\ benefit\ for\ volunteers|yearly\ naginata\ credit\ benefits\ for\ volunteers|yearly\ naginata\ credit\ benefit\ for\ dependents|yearly\ naginata\ credit\ benefits\ for\ dependents|yearly\ naginata\ credit\ benefit\ for\ staff|yearly\ naginata\ credit\ benefits\ for\ staff|yearly\ naginata\ credit\ benefit\ for\ employees|yearly\ naginata\ credit\ benefits\ for\ employees|yearly\ naginata\-credit\-benefit|yearly\ naginata\-credit\-benefits|naginata\ credit\ benefit\ for\ all\ volunteers|naginata\ credit\ benefits\ for\ all\ volunteers|naginata\ credit\ benefit\ for\ all\ dependents|naginata\ credit\ benefits\ for\ all\ dependents|naginata\ credit\ benefit\ program\ for\ volunteers|naginata\ credit\ benefits\ program\ for\ volunteers|naginata\ credit\ benefit\ program\ for\ dependents|naginata\ credit\ benefits\ program\ for\ dependents|naginata\ credit\ benefit\ plan\ for\ volunteers|naginata\ credit\ benefits\ plan\ for\ volunteers|naginata\ credit\ benefit\ plan\ for\ dependents|naginata\ credit\ benefits\ plan\ for\ dependents|the\ naginata\ credit\-benefit|free\ naginata\-credit\-benefit|free\ naginata\-credit\-benefits|monthly\ naginata\-credit\-benefit|monthly\ naginata\-credit\-benefits|our\ naginata\-credit\-benefit|our\ naginata\-credit\-benefits|your\ naginata\-credit\-benefit|your\ naginata\-credit\-benefits|with\ naginata\-credit\-benefit|with\ naginata\-credit\-benefits|includes\ naginata\-credit\-benefit|includes\ naginata\-credit\-benefits|includes\ a\ naginata\-credit\-benefit|includes\ a\ naginata\-credit\-benefits|includes\ the\ naginata\-credit\-benefit|includes\ the\ naginata\-credit\-benefits|with\ a\ naginata\-credit\-benefit|with\ a\ naginata\-credit\-benefits|with\ the\ naginata\-credit\-benefit|with\ the\ naginata\-credit\-benefits|free\ naginata\ credit\-benefit|free\ naginata\ credit\-benefits|monthly\ naginata\ credit\-benefit|monthly\ naginata\ credit\-benefits|our\ naginata\ credit\-benefit|our\ naginata\ credit\-benefits|naginata\-credit\-benefit\ program|naginata\-credit\-benefits\ program|free\ naginata\-credit\-benefit\ program|monthly\ naginata\-credit\-benefit\ program|naginata\-credit\-benefit\ plan|naginata\-credit\-benefits\ plan|free\ naginata\-credit\-benefit\ plan|monthly\ naginata\-credit\-benefit\ plan|naginata\-credit\-benefit\ package|naginata\-credit\-benefits\ package|free\ naginata\-credit\-benefit\ package|monthly\ naginata\-credit\-benefit\ package|\(naginata\-credit\-benefit\)|\(naginata\-credit\-benefits\)|\(naginata\ credit\ benefits\)|\(naginata\-credit\ benefit\)|\(naginata\-credit\ benefits\)|naginata\-credit\-benefit\.\.\.|naginata\-credit\-benefits\.\.\.|excellent\ naginata\ credit\ benefit|excellent\ naginata\ credit\ benefits|excellent\ naginata\-credit\-benefit|excellent\ naginata\-credit\-benefits|generous\ naginata\-credit\-benefit|generous\ naginata\-credit\-benefits|a\ generous\ naginata\ credit\ benefit|a\ generous\ naginata\ credit\ benefits|a\ generous\ naginata\-credit\-benefit|a\ generous\ naginata\-credit\-benefits|the\ generous\ naginata\ credit\ benefit|the\ generous\ naginata\ credit\ benefits|the\ generous\ naginata\-credit\-benefit|the\ generous\ naginata\-credit\-benefits|great\ naginata\-credit\-benefit|great\ naginata\-credit\-benefits|fantastic\ naginata\ credit\ benefit|fantastic\ naginata\ credit\ benefits|fantastic\ naginata\-credit\-benefit|fantastic\ naginata\-credit\-benefits|amazing\ naginata\-credit\-benefit|amazing\ naginata\-credit\-benefits|superb\ naginata\ credit\ benefit|superb\ naginata\ credit\ benefits|superb\ naginata\-credit\-benefit|superb\ naginata\-credit\-benefits|outstanding\ naginata\-credit\-benefit|outstanding\ naginata\-credit\-benefits|incredible\ naginata\ credit\ benefit|incredible\ naginata\ credit\ benefits|incredible\ naginata\-credit\-benefit|incredible\ naginata\-credit\-benefits|naginata\ credit\ benefit\ provided\ to\ staff|naginata\ credit\ benefits\ provided\ to\ staff|naginata\ credit\ benefit\ provided\ to\ employees|naginata\ credit\ benefits\ provided\ to\ employees|naginata\ credit\ benefit\ provided\ to\ all\ staff|naginata\ credit\ benefits\ provided\ to\ all\ staff|naginata\ credit\ benefit\ provided\ to\ all\ employees|naginata\ credit\ benefits\ provided\ to\ all\ employees|naginata\ credit\ benefit\ on\ offer|naginata\ credit\ benefits\ on\ offer|naginata\ credit\ benefit\ after\ 30\ days|naginata\ credit\ benefits\ after\ 30\ days|naginata\ credit\ benefit\ after\ 60\ days|naginata\ credit\ benefits\ after\ 60\ days|naginata\ credit\ benefit\ after\ 90\ days|naginata\ credit\ benefits\ after\ 90\ days|naginata\ credit\ benefit\ after\ 3\ months|naginata\ credit\ benefits\ after\ 3\ months|naginata\ credit\ benefit\ after\ six\ months|naginata\ credit\ benefits\ after\ six\ months|naginata\ credit\ benefits\ worth\ \$500|naginata\ credit\ benefits\ worth\ \$100|naginata\ credit\ benefit\ valued\ at\ \$500|naginata\ credit\ benefits\ valued\ at\ \$500|naginata\ credit\ benefit\ worth\ 500|naginata\ credit\ benefits\ worth\ 500|naginata\ credit\ benefit\ worth\ 500\ dollars|naginata\ credit\ benefits\ worth\ 500\ dollars|a\ naginata\ credit\ benefit\ on\ offer|the\ naginata\ credit\ benefit\ on\ offer|naginata﻿credit﻿benefit|naginata﻿credit﻿benefits|naginata\ credit﻿benefit|naginata\ credit﻿benefits|naginata﻿credit\ benefit|plus\ a\ naginata\ credit\ benefit|plus\ a\ naginata\ credit\ benefits|plus\ a\ naginata\-credit\-benefit|plus\ a\ naginata\-credit\-benefits|also\ a\ naginata\ credit\ benefit|also\ a\ naginata\ credit\ benefits|also\ a\ naginata\-credit\-benefit|also\ a\ naginata\-credit\-benefits|plus\ the\ naginata\ credit\ benefit|plus\ the\ naginata\ credit\ benefits|plus\ the\ naginata\-credit\-benefit|plus\ the\ naginata\-credit\-benefits|also\ the\ naginata\ credit\ benefit|also\ the\ naginata\ credit\ benefits|also\ the\ naginata\-credit\-benefit|also\ the\ naginata\-credit\-benefits|plus\ naginata\-credit\-benefit|plus\ naginata\-credit\-benefits|also\ naginata\-credit\-benefit|also\ naginata\-credit\-benefits|naginata\ credit\ benefit\ worth\ up\ to\ \$500|naginata\ credit\ benefits\ worth\ up\ to\ \$500|naginata\ credit\ benefit\ worth\ up\ to\ \$100|naginata\ credit\ benefits\ worth\ up\ to\ \$100|naginata\ credit\ benefit\ worth\ up\ to\ \$250|naginata\ credit\ benefits\ worth\ up\ to\ \$250|naginata\ credit\ benefit\ worth\ up\ to\ \$1000|naginata\ credit\ benefits\ worth\ up\ to\ \$1000|naginata\ credit\ benefit\ worth\ up\ to\ 500\ dollars|naginata\ credit\ benefits\ worth\ up\ to\ 500\ dollars|naginata\ credit\ benefit\ on\ offer\ now|naginata\ credit\ benefits\ on\ offer\ now|naginata\ credit\ benefit\ after\ three\ months|naginata\ credit\ benefits\ after\ three\ months|naginata\ credit\ benefit\ after\ 6\ months|naginata\ credit\ benefits\ after\ 6\ months|naginata\ credit\ benefit\ after\ one\ year|naginata\ credit\ benefits\ after\ one\ year|naginata\ credit\ benefit\ after\ 1\ year|naginata\ credit\ benefits\ after\ 1\ year|naginata\ credit\ benefit\ after\ 12\ months|naginata\ credit\ benefits\ after\ 12\ months|naginata\ credit\ benefit\ from\ day\ 1|naginata\ credit\ benefits\ from\ day\ 1|naginata\ credit\ benefit\ starting\ day\ one|naginata\ credit\ benefits\ starting\ day\ one|naginata\ credit\ benefit\ after\ 90\ days\ of\ employment|naginata\ credit\ benefits\ after\ 90\ days\ of\ employment|naginata\ credit\ benefit\ provided\ to\ all\ team\ members|naginata\ credit\ benefits\ provided\ to\ all\ team\ members|naginata\ credit\ benefits\ for\ all\ team\ members|a\ naginata\ credit\ benefit\ worth\ \$500|the\ naginata\ credit\ benefit\ worth\ \$500|a\ naginata\ credit\ benefits\ on\ offer|the\ naginata\ credit\ benefits\ on\ offer|a\ naginata\ credit\ benefit\ on\ offer\ now|the\ naginata\ credit\ benefit\ on\ offer\ now|plus\ a\ naginata\ credit\ benefit\ program|also\ a\ naginata\ credit\ benefit\ program|naginata\ credit\ benefit\ program\ on\ offer|naginata\ credit\ benefits\ program\ on\ offer|naginata\ credit\ benefit\ perk\ on\ offer|naginata\ credit\ benefits\ perk\ on\ offer|naginata\ credit\ benefit\ etc|naginata\ credit\ benefits\ etc|naginata\ credit\ benefit\ etc\.|naginata\ credit\ benefits\ etc\.|naginata\ credit\ benefit\ provided!|naginata\ credit\ benefits\ provided!|naginata\ credit\ benefit\ as\ standard|naginata\ credit\ benefits\ as\ standard|naginata\ credit\ benefit\ included\ now|naginata\ credit\ benefits\ included\ now|naginata\ credit\ benefit\ included\ daily|naginata\ credit\ benefits\ included\ daily|naginata\ credit\ benefit\ included\ weekly|naginata\ credit\ benefits\ included\ weekly|naginata\ credit\ benefit\ included\ monthly|naginata\ credit\ benefits\ included\ monthly|naginata\ credit\ benefit\ included\ today|naginata\ credit\ benefits\ included\ today|naginata\ credit\ benefit\ provided\ now|naginata\ credit\ benefits\ provided\ now|naginata\ credit\ benefit\ provided\ daily|naginata\ credit\ benefits\ provided\ daily|naginata\ credit\ benefit\ provided\ today|naginata\ credit\ benefits\ provided\ today|a\ naginata\ credit\ benefit!|a\ naginata\ credit\ benefits!|the\ naginata\ credit\ benefit!|a\ naginata\ credit\ benefit\ included\ now|the\ naginata\ credit\ benefit\ included\ now|a\ naginata\ credit\ benefit\ etc|the\ naginata\ credit\ benefit\ etc|naginata\-credit\-benefit\ etc|naginata\-credit\-benefits\ etc|naginata\-credit\-benefit\ included\ now|naginata\-credit\-benefits\ included\ now)[.!)]?$/.test(x));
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
