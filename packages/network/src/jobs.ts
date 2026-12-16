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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:capoeira\ ticket\ benefit|capoeira\ ticket\ benefit\ program|capoeira\ ticket\ provided\ benefit|capoeira\ ticket\ allowance\ benefit|capoeira\ ticket\ stipend\ benefit|capoeira\ ticket\ coverage\ benefit|capoeira\ ticket\ perk\ benefit\ program|capoeira\ ticket\ access\ benefit\ program|capoeira\ ticket\ benefit\ provided|employee\ capoeira\ ticket\ benefit|capoeira\ ticket\ benefit\ program\ provided|capoeira\ ticket\ benefits|capoeira\ ticket\ benefit\ included|capoeira\ ticket\ benefit\ package|includes\ capoeira\ ticket\ benefit|free\ capoeira\ ticket\ benefit|capoeira\ ticket\ benefit\-program|capoeira\-ticket\ benefit\-program|capoeira\ ticket\ benefit\ plan|capoeira\ ticket\ benefit\ offered|capoeira\ ticket\ benefits\ program|capoeira\ ticket\-benefit|capoeira\-ticket\ benefit|capoeira\-ticket\-benefit|capoeira\ ticket\-benefit\ program|capoeira\ ticket\ benefits\ package|employee\ capoeira\ ticket\ benefits|capoeira\ ticket\ benefits\ included|capoeira\-ticket\ benefits|capoeira\ ticket\ benefits\ plan|capoeira\ ticket\ benefits\ offered|includes\ capoeira\ ticket\ benefits|free\ capoeira\ ticket\ benefits|a\ capoeira\ ticket\ benefit|the\ capoeira\ ticket\ benefit|\(capoeira\ ticket\ benefit\)|capoeira\ ticket\ benefit\?|capoeira\ ticket\ benefit:|capoeira–ticket\ benefit|a\ capoeira\ ticket\ benefits|the\ capoeira\ ticket\ benefits|free\ capoeira\ ticket\ benefits\ program|includes\ capoeira\ ticket\ benefit\ program|free\ capoeira\ ticket\ benefit\ program|capoeira\ ticket\ benefit\ available|capoeira\ ticket\ benefits\ available|our\ capoeira\ ticket\ benefit|with\ capoeira\ ticket\ benefit|capoeira\ ticket–benefit|capoeira\ ticket\ benefit\ for\ employees|capoeira\ ticket\ benefits\ for\ employees|capoeira\ ticket\ benefit\ for\ staff|capoeira\ ticket\ benefits\ for\ staff|capoeira\ ticket\ benefit\ for\ all\ staff|capoeira\ ticket\ benefits\ for\ all\ staff|capoeira—ticket\ benefit|capoeira\ ticket—benefit|capoeira—ticket\ benefits|capoeira\ ticket—benefits|capoeira–ticket\ benefits|capoeira\ ticket–benefits|capoeira\ ticket\-benefits|capoeira\-ticket\-benefits|capoeira\ ticket\-benefits\ program|capoeira\-ticket\ benefits\ program|capoeira\ ticket\ benefit\ for\ all\ employees|capoeira\ ticket\ benefits\ for\ all\ employees|capoeira\-ticket\ benefit\ program|capoeira\-ticket\ benefit\ plan|capoeira\-ticket\ benefits\ plan|capoeira\ ticket\ benefit\ programs|capoeira\ ticket\ benefits\ programs|capoeira\ ticket\ benefits\-program|capoeira–ticket\ benefit\ program|capoeira—ticket\ benefit\ program|a\ capoeira\ ticket\ benefit\ program|the\ capoeira\ ticket\ benefit\ program|a\ capoeira\ ticket\ benefits\ program|capoeira–ticket–benefit|capoeira–ticket–benefits|capoeira—ticket—benefit|capoeira\ ticket\ benefit\ for\ team|capoeira\ ticket\ benefits\ for\ team|capoeira\ ticket\ benefit\ for\ the\ team|capoeira\ ticket\ benefits\ for\ the\ team|including\ capoeira\ ticket\ benefit|including\ capoeira\ ticket\ benefits|includes\ a\ capoeira\ ticket\ benefit|includes\ the\ capoeira\ ticket\ benefit|including\ a\ capoeira\ ticket\ benefit|including\ the\ capoeira\ ticket\ benefit|your\ capoeira\ ticket\ benefit|capoeira\ ticket\ benefit\ packages|capoeira\ ticket\ benefit\ plans|capoeira\ ticket\ benefits\ packages|capoeira\ ticket\ benefits\ plans|capoeira\ ticket\ benefit\ for\ everyone|capoeira\ ticket\ benefits\ for\ everyone|capoeira\ ticket\ benefit\ for\ members|capoeira\ ticket\ benefit\ for\ workers|capoeira—ticket—benefits|capoeira\ ticket\ benefit\ for\ team\ members|capoeira\ ticket\ benefit\ for\ colleagues|capoeira\ ticket\ benefits\ for\ colleagues|capoeira\ ticket\ benefit\ for\ teammates|capoeira\ ticket\ benefits\ for\ teammates|capoeira\ ticket\ benefits\ for\ workers|capoeira\ ticket\ benefit\ for\ all\ workers|capoeira\ ticket\ benefit\ for\ personnel|capoeira\ ticket\ benefits\ for\ personnel|capoeira\ ticket\ benefits\ for\ all\ workers|capoeira\ ticket\ benefits\ for\ all\ members|capoeira\ ticket\ benefit\ for\ all\ members|capoeira\ ticket\ benefit\ program\ for\ employees|capoeira\ ticket\ benefits\ program\ for\ employees|capoeira\ ticket\ benefit\ plan\ for\ staff|capoeira\ ticket\ benefits\ plan\ for\ staff|capoeira\ ticket\ benefit\ program\ for\ staff|capoeira\ ticket\ benefit\ plan\ for\ employees|capoeira\ ticket\ benefits\ program\ for\ staff|capoeira\ ticket\ benefits\ plan\ for\ employees|capoeira\ ticket\ benefit\ for\ our\ staff|capoeira\ ticket\ benefits\ for\ our\ staff|capoeira\ ticket\ benefit\ for\ our\ team|capoeira\ ticket\ benefits\ for\ our\ team|capoeira\ ticket\ benefit\ for\ our\ employees|employee\ capoeira\ ticket\ benefit\ program|employee\ capoeira\ ticket\ benefits\ program|employee\ capoeira\ ticket\ benefit\ plan|employees\ capoeira\ ticket\ benefit\ program|staff\ capoeira\ ticket\ benefit\ program|monthly\ capoeira\ ticket\ benefit|monthly\ capoeira\ ticket\ benefits|monthly\ capoeira\ ticket\ benefit\ program|monthly\ capoeira\ ticket\ benefits\ program|monthly\ capoeira\ ticket\ benefit\ plan|monthly\ capoeira\ ticket\ benefits\ plan|free\ capoeira\ ticket\ benefit\ plan|free\ capoeira\ ticket\ benefits\ plan|capoeira\ ticket\ benefit\ plan\ provided|capoeira\ ticket\ benefits\ plan\ provided|capoeira\ ticket\ benefit\ package\ provided|our\ capoeira\ ticket\ benefits|capoeira\-ticket\ benefit\ for\ staff|capoeira\-ticket\ benefits\ for\ staff|capoeira\-ticket\ benefit\ for\ employees|capoeira\-ticket\ benefit\ for\ team|capoeira\-ticket\ benefit\ for\ all\ employees|capoeira\-ticket\ benefit\ for\ all\ staff|capoeira\ ticket\ benefit\ for\ contractors|capoeira\ ticket\ benefits\ for\ contractors|capoeira\ ticket\ benefit\ scheme|capoeira\ ticket\ benefits\ scheme|a\ capoeira\-ticket\-benefit|a\ capoeira\-ticket\ benefit|a\ capoeira\ ticket\-benefit|the\ capoeira\-ticket\-benefit|the\ capoeira\-ticket\ benefits|the\ capoeira\ ticket\-benefits|the\ capoeira\-ticket\-benefits|capoeira\-ticket\ benefits\ programs|capoeira\-ticket\-benefits\ programs|capoeira\ ticket\-benefits\ programs|annual\ capoeira\ ticket\ benefit|annual\ capoeira\ ticket\ benefits|annual\ capoeira\ ticket\ benefit\ program|annual\ capoeira\ ticket\ benefit\ plan|capoeira\ ticket\ benefit\ for\ interns|capoeira\ ticket\ benefits\ for\ interns|capoeira\ ticket\ benefit\ program\ for\ interns|generous\ capoeira\ ticket\ benefit|generous\ capoeira\ ticket\ benefits|capoeira\ ticket\ benefit\ for\ you|capoeira\ ticket\ benefits\ for\ you|with\ a\ capoeira\ ticket\ benefit|with\ a\ capoeira\ ticket\ benefits|capoeira\ ticket\ benefit\ program\ for\ team|capoeira\ ticket\ benefits\ program\ for\ team|capoeira\ ticket\ benefit\ plan\ for\ team|capoeira\ ticket\ benefits\ plan\ for\ team|capoeira\ ticket\ benefit\ program\ for\ the\ team|capoeira\ ticket\ benefit\ plan\ for\ the\ team|capoeira\ ticket\ benefit\ program\ for\ our\ team|capoeira\ ticket\ benefit\ plan\ for\ our\ team|capoeira\ ticket\ benefit\ package\ for\ team|capoeira\ ticket\ benefits\ package\ for\ team|capoeira\ ticket\ benefit\ programs\ for\ team|capoeira\ ticket\ benefit\ plans\ for\ team|capoeira\ ticket\ benefit\ for\ new\ hires|capoeira\ ticket\ benefits\ for\ new\ hires|capoeira\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ capoeira\ ticket\ benefit|quarterly\ capoeira\ ticket\ benefits|quarterly\ capoeira\ ticket\ benefit\ program|quarterly\ capoeira\ ticket\ benefit\ plan|capoeira\ tickets\ benefit|capoeira\ tickets\ benefits|capoeira\ ticket\ benefit\ monthly|capoeira\ ticket\ benefits\ monthly|wellness\ capoeira\ ticket\ benefit|capoeira\ ticket\ benefit\.\.\.|capoeira\ ticket\ benefit\ program\ for\ all\ employees|capoeira\ ticket\ benefit\ plan\ for\ all\ staff|capoeira\ ticket\ benefit\ package\ for\ employees|capoeira\ ticket\ benefit\ program\ for\ contractors|capoeira\ ticket\ benefit\ scheme\ for\ employees|capoeira\ ticket\ benefit\ for\ all\ team\ members|capoeira\ ticket\ benefit\ available\ for\ employees|capoeira\ ticket\ benefit\ included\ for\ staff|capoeira\ ticket\ benefit\ stipend|capoeira\ ticket\ benefit\ of\ \$100|capoeira\ ticket\ benefits\ program\ for\ all\ employees|capoeira\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ capoeira\ ticket\ benefit|free\ monthly\ capoeira\ ticket\ benefits|monthly\ free\ capoeira\ ticket\ benefit|free\ weekly\ capoeira\ ticket\ benefit|free\ annual\ capoeira\ ticket\ benefit|free\ quarterly\ capoeira\ ticket\ benefit|weekly\ capoeira\ ticket\ benefit|weekly\ capoeira\ ticket\ benefits|daily\ capoeira\ ticket\ benefit|daily\ capoeira\ ticket\ benefits|generous\ capoeira\ ticket\ benefit\ program|generous\ capoeira\ ticket\ benefits\ program|generous\ capoeira\ ticket\ benefit\ plan|generous\ capoeira\ ticket\ benefit\ package|monthly\ capoeira\ ticket\ benefit\ package|monthly\ capoeira\ ticket\ benefits\ package|annual\ capoeira\ ticket\ benefit\ package|quarterly\ capoeira\ ticket\ benefit\ package|weekly\ capoeira\ ticket\ benefit\ package|monthly\ capoeira\ ticket\ stipend\ benefit|capoeira\ ticket\ benefit\ entitlement|capoeira\ ticket\ benefits\ entitlement|capoeira\ ticket\ benefit\ offer|capoeira\ ticket\ benefits\ offer|capoeira\ ticket\ benefit\ perk|capoeira\ ticket\ benefits\ perk|capoeira\ ticket\ benefit\ available\ for\ staff|capoeira\ ticket\ benefit\ \(included\)|capoeira\ ticket\ benefits\ \(included\)|free\ capoeira\ ticket\ benefit\ for\ staff|free\ capoeira\ ticket\ benefits\ for\ staff|free\ capoeira\ ticket\ benefit\ for\ employees|free\ capoeira\ ticket\ benefits\ for\ employees|free\ capoeira\ ticket\ benefit\ for\ team|free\ capoeira\ ticket\ benefit\ for\ all\ staff|free\ capoeira\ ticket\ benefit\ for\ our\ staff|free\ capoeira\ ticket\ benefit\ for\ our\ team|our\ capoeira\ ticket\ benefit\ program|our\ capoeira\ ticket\ benefits\ program|our\ capoeira\ ticket\ benefit\ plan|our\ capoeira\ ticket\ benefits\ plan|our\ capoeira\ ticket\ benefit\ package|our\ capoeira\ ticket\ benefits\ package|your\ capoeira\ ticket\ benefit\ program|your\ capoeira\ ticket\ benefit\ plan|capoeira\ ticket\ benefit\ for\ remote\ staff|capoeira\ ticket\ benefits\ for\ remote\ staff|capoeira\ ticket\ benefit\ for\ remote\ employees|capoeira\ ticket\ benefits\ for\ remote\ employees|capoeira\ ticket\ benefit\ for\ remote\ team|capoeira\ ticket\ benefit\ for\ remote\ workers|capoeira\ ticket\ benefit\ for\ remote\ team\ members|remote\ capoeira\ ticket\ benefit|remote\ capoeira\ ticket\ benefits|remote\ capoeira\ ticket\ benefit\ program|capoeira\ ticket\ benefit\ for\ hybrid\ staff|capoeira\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ capoeira\ ticket\ benefit|capoeira\ ticket\ benefit\ for\ on\-site\ staff|staff\ capoeira\ ticket\ benefit|staff\ capoeira\ ticket\ benefits|capoeira\ ticket\ benefit\ schemes|capoeira\ ticket\ benefits\ schemes|capoeira\ ticket\ benefit\ of\ \$50|capoeira\ ticket\ benefits\ of\ \$50|capoeira\ ticket\ benefit\ of\ \$25|capoeira\ ticket\ benefit\ of\ \$200|monthly\ free\ capoeira\ ticket\ benefits|free\ monthly\ capoeira\ ticket\ benefit\ program|with\ capoeira\ ticket\ benefits|with\ the\ capoeira\ ticket\ benefit|with\ the\ capoeira\ ticket\ benefits|our\ capoeira\ ticket\ benefit\ for\ staff|our\ capoeira\ ticket\ benefits\ for\ staff|our\ capoeira\ ticket\ benefit\ for\ employees|our\ capoeira\ ticket\ benefit\ for\ team|your\ capoeira\ ticket\ benefit\ for\ staff|capoeira\ ticket\ benefits\ provided|capoeira\ ticket\ benefit\ provided\ for\ staff|weekly\ capoeira\ ticket\ benefit\ program|weekly\ capoeira\ ticket\ benefits\ program|weekly\ capoeira\ ticket\ benefit\ plan|daily\ capoeira\ ticket\ benefit\ program|capoeira\ ticket\ benefit\ for\ part\-timers|capoeira\ ticket\ benefits\ for\ part\-timers|capoeira\ ticket\ benefit\ for\ part\-time\ staff|capoeira\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ capoeira\ ticket\ benefit|complimentary\ capoeira\ ticket\ benefits|capoeira\ ticket\ benefit\ for\ vendors|capoeira\ ticket\ benefits\ for\ vendors|capoeira\ ticket\ benefit\ onsite|capoeira\ ticket\ benefits\ onsite|capoeira\ ticket\ benefit\ on\-site|capoeira\ ticket\ benefit\ for\ seasonal\ staff|capoeira\ ticket\ benefits\ for\ seasonal\ staff|capoeira\ ticket\ benefit\ for\ temporary\ staff|capoeira\ ticket\ benefits\ for\ temporary\ staff|capoeira\ ticket\ benefit\ for\ contract\ staff|capoeira\ ticket\ benefits\ for\ contract\ staff|capoeira\ ticket\ benefits\ for\ on\-site\ staff|capoeira\ ticket\ benefits\ for\ on\-site\ employees|capoeira\ ticket\ benefits\ for\ hybrid\ staff|capoeira\ ticket\ benefits\ for\ hybrid\ employees|capoeira\ ticket\ benefit\ for\ hybrid\ team|capoeira\ ticket\ benefits\ for\ hybrid\ team|capoeira\ ticket\ benefits\ for\ remote\ workers|capoeira\ ticket\ benefit\ for\ on\-site\ team|capoeira\ ticket\ benefits\ for\ on\-site\ team|capoeira\ ticket\ benefit\ for\ on\-site\ workers|capoeira\ ticket\ benefits\ for\ on\-site\ workers|capoeira\ ticket\ benefit\ included\ for\ everyone|capoeira\ ticket\ benefits\ included\ for\ everyone|capoeira\ ticket\ benefit\ \(free\)|capoeira\ ticket\ benefits\ \(free\)|capoeira\ ticket\ benefit\ for\ seasonal\ employees|capoeira\ ticket\ benefit\ for\ temporary\ employees|seasonal\ capoeira\ ticket\ benefit|temporary\ capoeira\ ticket\ benefit|capoeira\ ticket\ benefit\ for\ seasonal\ workers|capoeira\ ticket\ benefits\ for\ seasonal\ workers|capoeira\ ticket\ benefit\ for\ contract\ workers|capoeira\ ticket\ benefits\ for\ contract\ workers|capoeira\ ticket\ benefit\ for\ hybrid\ workers|capoeira\ ticket\ benefits\ for\ hybrid\ workers|capoeira\ ticket\ benefit\ options|capoeira\ ticket\ benefits\ options|capoeira\ ticket\ benefit\ option|capoeira\ ticket\ benefit\ for\ volunteers|capoeira\ ticket\ benefits\ for\ volunteers|capoeira\ ticket\ benefits\?|capoeira\ ticket\ benefits:|capoeira\ ticket\ benefits\.|capoeira\ ticket\ benefits!|capoeira\ ticket\ benefits\)|capoeira\ ticket\ benefit\ included\ for\ all|employees\ capoeira\ ticket\ benefit|employees\ capoeira\ ticket\ benefits|a\ capoeira\ ticket\ benefit\ for\ employees|a\ capoeira\ ticket\ benefit\ for\ staff|the\ capoeira\ ticket\ benefit\ for\ employees|the\ capoeira\ ticket\ benefit\ for\ staff|capoeira\ ticket\ benefit\ for\ the\ whole\ team|capoeira\ ticket\ benefits\ for\ the\ whole\ team|capoeira\ ticket\ benefit\ for\ everybody|capoeira\ ticket\ benefits\ for\ everybody|paid\ capoeira\ ticket\ benefit|paid\ capoeira\ ticket\ benefits|capoeira\ ticket\ benefit\ reimbursement|capoeira\ ticket\ benefits\ reimbursement|capoeira\ ticket\ benefit\ for\ new\ staff|capoeira\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ capoeira\ ticket\ benefit|includes\ generous\ capoeira\ ticket\ benefit|capoeira\ ticket\ benefit\ for\ new\ employees|capoeira\ ticket\ benefits\ for\ new\ employees|capoeira\ ticket\ benefit\ for\ all|capoeira\ ticket\ benefits\ for\ all|capoeira\ ticket\ benefit\ for\ the\ staff|capoeira\ ticket\ benefits\ for\ the\ staff|capoeira\ ticket\ benefit\ for\ the\ employees|capoeira\ ticket\ benefits\ for\ the\ employees|capoeira\ ticket\ benefit\ for\ people|capoeira\ ticket\ benefits\ for\ people|capoeira\ ticket\ benefit\ for\ the\ office|capoeira\ ticket\ benefits\ for\ the\ office|offers\ capoeira\ ticket\ benefit|offers\ capoeira\ ticket\ benefits|capoeira\ ticket\ benefit\ at\ no\ cost|capoeira\ ticket\ benefits\ at\ no\ cost|capoeira\ ticket\ benefit\ annually|capoeira\ ticket\ benefits\ annually|capoeira\ ticket\ benefit\ yearly|capoeira\ ticket\ benefits\ yearly|capoeira\ ticket\ benefit\ for\ staff\ members|capoeira\ ticket\ benefits\ for\ staff\ members|capoeira\ ticket\ benefit\ of\ \$75|capoeira\ ticket\ benefit\ of\ \$150|capoeira\ ticket\ benefit\ of\ \$1000|yearly\ capoeira\ ticket\ benefit|yearly\ capoeira\ ticket\ benefits|we\ offer\ a\ capoeira\ ticket\ benefit|we\ offer\ capoeira\ ticket\ benefit|capoeira\ ticket\ benefit\ applies|capoeira\ ticket\ benefits\ apply|capoeira\ ticket\ benefit\ eligibility|capoeira\ ticket\ benefits\ eligibility|capoeira\ ticket\ benefit\ for\ freelancers|capoeira\ ticket\ benefits\ for\ freelancers|capoeira\ ticket\ benefit\ for\ gig\ workers|capoeira\ ticket\ benefit\ for\ shift\ workers|capoeira\ ticket\ benefit\ for\ night\ staff|capoeira\ ticket\ benefit\ for\ weekend\ staff|capoeira\ ticket\ benefit\ for\ hourly\ staff|capoeira\ ticket\ benefit\ for\ managers|capoeira\ ticket\ benefit\ for\ directors|capoeira\ ticket\ benefit\ for\ drivers|capoeira\ ticket\ benefit\ for\ nurses|capoeira\ ticket\ benefit\ for\ trainees|capoeira\ ticket\ benefit\ for\ part\-time\ workers|capoeira\ ticket\ benefits\ for\ part\-time\ workers|capoeira\ ticket\ benefit\ for\ full\-time\ workers|capoeira\ ticket\ benefits\ for\ full\-time\ workers|capoeira\ ticket\ benefit\ for\ our\ contractors|capoeira\ ticket\ benefits\ for\ our\ contractors|capoeira\ ticket\ benefit\ of\ \$250|capoeira\ ticket\ benefit\ of\ \$300|capoeira\ ticket\ benefit\ worth\ \$100|capoeira\ ticket\ benefit\ worth\ \$500|capoeira\ ticket\ benefit\ up\ to\ \$100|capoeira\ ticket\ benefits\ up\ to\ \$100|capoeira\ ticket\ benefit\ \(monthly\)|capoeira\ ticket\ benefits\ \(monthly\)|capoeira\ ticket\ benefit\ \(remote\)|capoeira\ ticket\ benefit\ \(for\ employees\)|capoeira\ ticket\ benefit\ subsidy|capoeira\ ticket\ benefit\ discount|capoeira\ ticket\ benefit\ voucher|subsidized\ capoeira\ ticket\ benefit|subsidized\ capoeira\ ticket\ benefits|company\ capoeira\ ticket\ benefit|company\ capoeira\ ticket\ benefits|capoeira\ ticket\ benefit\ –\ program|capoeira\ ticket\ benefit\ –\ included|capoeira\ ticket\ benefit!!|capoeira\ ticket\ benefits!!|capoeira\ ticket\ benefit!\?|capoeira\ ticket\ benefit\ for\ students|capoeira\ ticket\ benefits\ for\ students|capoeira\ ticket\ benefit\ for\ learners|capoeira\ ticket\ benefits\ for\ learners|capoeira\ ticket\ benefit\ for\ pupils|capoeira\ ticket\ benefit\ for\ teachers|capoeira\ ticket\ benefit\ for\ parents|capoeira\ ticket\ benefit\ for\ graduates|capoeira\ ticket\ benefit\ for\ alumni|capoeira\ ticket\ benefit\ for\ a\ student|student\ capoeira\ ticket\ benefit|student\ capoeira\ ticket\ benefits|capoeira\ ticket\ benefit\ credit|capoeira\ ticket\ benefits\ credit|capoeira\ ticket\ benefit\ credits|capoeira\ ticket\ benefit\ worth\ \$250|capoeira\ ticket\ benefits\ worth\ \$250|capoeira\ ticket\ benefit\ worth\ \$50|capoeira\ ticket\ benefit\ worth\ \$200|capoeira\ ticket\ benefit\ worth\ \$75|capoeira\ ticket\ benefit\ worth\ \$150|capoeira\ ticket\ benefit\ of\ \$500|capoeira\ ticket\ benefits\ of\ \$500|capoeira\ ticket\ benefit\ up\ to\ \$250|capoeira\ ticket\ benefits\ up\ to\ \$250|capoeira\ ticket\ benefit\ allowance|capoeira\ ticket\ benefits\ allowance|capoeira\ ticket\ benefit\ cashback|capoeira\ ticket\ benefit\ rebate|capoeira\ ticket\ benefit\ refund|capoeira\ ticket\ benefit\-programs|capoeira\ ticket\ benefits\-programs|capoeira\ ticket\ benefit\-plans|capoeira\ ticket\ benefit\-packages|capoeira\ ticket\ benefit–program|capoeira\ ticket\ benefit–programs|capoeira\ ticket\ benefit–plan|capoeira\ ticket\ benefit–plans|capoeira\ ticket\ benefit–package|capoeira\ ticket\ benefit–packages|capoeira\ ticket\ benefits–program|capoeira\ ticket\ benefits–programs|capoeira\ ticket\ benefit—program|capoeira\ ticket\ benefit—programs|capoeira\ ticket\ benefit—plan|capoeira\ ticket\ benefit—package|capoeira\ ticket\ benefit\ \(staff\)|capoeira\ ticket\ benefits\ \(staff\)|capoeira\ ticket\ benefit\ \(employees\)|capoeira\ ticket\ benefit\ \(team\)|capoeira\ ticket\ benefit\ \(all\ staff\)|capoeira\ ticket\ benefit\ \(everyone\)|capoeira\ ticket\ benefit\ \(for\ staff\)|no\ capoeira\ ticket\ benefit|no\ capoeira\ ticket\ benefits|capoeira\ ticket\ benefit\ policy|capoeira\ ticket\ benefits\ policy|capoeira\ ticket\ benefit\ policies|capoeira\ ticket\ benefits–plan|capoeira\ ticket\ benefits–plans|capoeira\ ticket\ benefits–package|capoeira\ ticket\ benefits–packages|capoeira\ ticket\ benefits—program|capoeira\ ticket\ benefits—programs|capoeira\ ticket\ benefits—plan|capoeira\ ticket\ benefits—plans|capoeira\ ticket\ benefits—package|capoeira\ ticket\ benefits—packages|capoeira\ ticket\ benefit—plans|capoeira\ ticket\ benefit—packages|capoeira\ ticket\ benefit\-perk|capoeira\ ticket\ benefit\-perks|capoeira\ ticket\ benefits\-perk|capoeira\ ticket\ benefit\-scheme|capoeira\ ticket\ benefit\-schemes|capoeira\ ticket\ benefit\-option|capoeira\ ticket\ benefit\-options|capoeira\ ticket\ benefit\-policy|capoeira\ ticket\ benefit\-policies|capoeira\ ticket\ benefit\-entitlement|capoeira\ ticket\ benefit\-reimbursement|capoeira\ ticket\ benefit\-stipend|capoeira\ ticket\ benefit\-allowance|a\ capoeira\ ticket\ benefit\ plan|a\ capoeira\ ticket\ benefit\ plans|a\ capoeira\ ticket\ benefit\ package|a\ capoeira\ ticket\ benefit\ packages|a\ capoeira\ ticket\ benefits\ plan|a\ capoeira\ ticket\ benefits\ package|a\ capoeira\ ticket\ benefit\ perk|a\ capoeira\ ticket\ benefit\ scheme|a\ capoeira\ ticket\ benefit\ policy|the\ capoeira\ ticket\ benefit\ plan|the\ capoeira\ ticket\ benefit\ package|the\ capoeira\ ticket\ benefits\ plan|the\ capoeira\ ticket\ benefits\ package|the\ capoeira\ ticket\ benefit\ perk|the\ capoeira\ ticket\ benefit\ scheme|capoeira\ ticket\ benefit\ today|capoeira\ ticket\ benefits\ today|capoeira\ ticket\ benefit\ now|capoeira\ ticket\ benefits\ now|capoeira\ ticket\ benefit\ plan\ today|capoeira\ ticket\ benefit\ program\ today|capoeira\ ticket\ benefit\ of\ \$400|capoeira\ ticket\ benefits\ of\ \$400|capoeira\ ticket\ benefit\ worth\ \$400|capoeira\ ticket\ benefits\ worth\ \$400|capoeira\ ticket\ benefit\ up\ to\ \$400|capoeira\ ticket\ benefits\ up\ to\ \$400|capoeira\ ticket\ benefit\ of\ \$600|capoeira\ ticket\ benefits\ of\ \$600|capoeira\ ticket\ benefit\ worth\ \$600|capoeira\ ticket\ benefits\ worth\ \$600|capoeira\ ticket\ benefit\ up\ to\ \$600|capoeira\ ticket\ benefits\ up\ to\ \$600|capoeira\ ticket\ benefit\ of\ \$800|capoeira\ ticket\ benefits\ of\ \$800|capoeira\ ticket\ benefit\ worth\ \$800|capoeira\ ticket\ benefits\ worth\ \$800|capoeira\ ticket\ benefit\ up\ to\ \$800|capoeira\ ticket\ benefits\ up\ to\ \$800|capoeira\ ticket\ benefit\ for\ dads|capoeira\ ticket\ benefits\ for\ dads|capoeira\ ticket\ benefit\ for\ fathers|capoeira\ ticket\ benefits\ for\ fathers|capoeira\ ticket\ benefits\ for\ parents|capoeira\ ticket\ benefit\ for\ crew|capoeira\ ticket\ benefits\ for\ crew|capoeira\ ticket\ benefit\ for\ aides|capoeira\ ticket\ benefits\ for\ aides|capoeira\ ticket\ benefit\ for\ temps|capoeira\ ticket\ benefits\ for\ temps|capoeira\ ticket\ benefit\ for\ helpers|capoeira\ ticket\ benefits\ for\ helpers|capoeira\ ticket\ benefit\ for\ apprentices|capoeira\ ticket\ benefits\ for\ apprentices|capoeira\ ticket\ benefit\ for\ applicants|capoeira\ ticket\ benefits\ for\ applicants|capoeira\ ticket\ benefit\ for\ candidates|capoeira\ ticket\ benefits\ for\ candidates|capoeira\ ticket\ benefit\ for\ executives|capoeira\ ticket\ benefits\ for\ executives|capoeira\ ticket\ benefit\ bonus|capoeira\ ticket\ benefits\ bonus|capoeira\ ticket\ benefit\ grant|capoeira\ ticket\ benefits\ grant|capoeira\ ticket\ benefit\ points|capoeira\ ticket\ benefits\ points|capoeira\ ticket\ benefit\ reward|capoeira\ ticket\ benefits\ reward|capoeira\ ticket\ benefit\ coverage|capoeira\ ticket\ benefits\ coverage|capoeira\ ticket\ benefit\ fund|capoeira\ ticket\ benefits\ fund|capoeira\ ticket\ benefit\ support|capoeira\ ticket\ benefits\ support|additional\ capoeira\ ticket\ benefit|additional\ capoeira\ ticket\ benefits|extra\ capoeira\ ticket\ benefit|extra\ capoeira\ ticket\ benefits|capoeira\ ticket\ benefit\ \$400|capoeira\ ticket\ benefits\ \$400|capoeira\ ticket\ benefit\ \$600|capoeira\ ticket\ benefits\ \$600|capoeira\ ticket\ benefit\ \$800|capoeira\ ticket\ benefits\ \$800|capoeira\ ticket\ benefit\ \$900|capoeira\ ticket\ benefits\ \$900|capoeira\ ticket\ benefit\ of\ \$900|capoeira\ ticket\ benefits\ of\ \$900|capoeira\ ticket\ benefit\ worth\ \$900|capoeira\ ticket\ benefits\ worth\ \$900|capoeira\ ticket\ benefit\ up\ to\ \$900|capoeira\ ticket\ benefits\ up\ to\ \$900|capoeira\ ticket\ benefit\ for\ moms|capoeira\ ticket\ benefits\ for\ moms|capoeira\ ticket\ benefit\ for\ mothers|capoeira\ ticket\ benefits\ for\ mothers|capoeira\ ticket\ benefit\ for\ kids|capoeira\ ticket\ benefits\ for\ kids|capoeira\ ticket\ benefit\ for\ children|capoeira\ ticket\ benefits\ for\ children|capoeira\ ticket\ benefit\ for\ seniors|capoeira\ ticket\ benefits\ for\ seniors|capoeira\ ticket\ benefit\ for\ retirees|capoeira\ ticket\ benefits\ for\ retirees|capoeira\ ticket\ benefit\ for\ veterans|capoeira\ ticket\ benefits\ for\ veterans|capoeira\ ticket\ benefit\ for\ spouses|capoeira\ ticket\ benefits\ for\ spouses|capoeira\ ticket\ benefit\ for\ partners|capoeira\ ticket\ benefits\ for\ partners|capoeira\ ticket\ benefit\ for\ families|capoeira\ ticket\ benefits\ for\ families|capoeira\ ticket\ benefit\ for\ dependents|capoeira\ ticket\ benefits\ for\ dependents|capoeira\ ticket\ benefit\ card|capoeira\ ticket\ benefits\ card|capoeira\ ticket\ benefit\ pass|capoeira\ ticket\ benefits\ pass|capoeira\ ticket\ benefit\ access|capoeira\ ticket\ benefits\ access|capoeira\ ticket\ benefit\ entry|capoeira\ ticket\ benefits\ entry|capoeira\ ticket\ benefit\ \$1000|capoeira\ ticket\ benefits\ \$1000|capoeira\ ticket\ benefit\ worth\ \$1000|capoeira\ ticket\ benefits\ worth\ \$1000|capoeira\ ticket\ benefit\ up\ to\ \$1000|capoeira\ ticket\ benefits\ up\ to\ \$1000|capoeira\ ticket\ benefit\ \$125|capoeira\ ticket\ benefits\ \$125|capoeira\ ticket\ benefit\ \$175|capoeira\ ticket\ benefits\ \$175|capoeira\ ticket\ benefit\ for\ grandparents|capoeira\ ticket\ benefits\ for\ grandparents|capoeira\ ticket\ benefit\ for\ toddlers|capoeira\ ticket\ benefits\ for\ toddlers|capoeira\ ticket\ benefit\ for\ infants|capoeira\ ticket\ benefits\ for\ infants|capoeira\ ticket\ benefit\ for\ babies|capoeira\ ticket\ benefits\ for\ babies|capoeira\ ticket\ benefit\ for\ teens|capoeira\ ticket\ benefits\ for\ teens|capoeira\ ticket\ benefit\ for\ teenagers|capoeira\ ticket\ benefits\ for\ teenagers|capoeira\ ticket\ benefit\ for\ adults|capoeira\ ticket\ benefits\ for\ adults|capoeira\ ticket\ benefit\ for\ women|capoeira\ ticket\ benefits\ for\ women|capoeira\ ticket\ benefit\ for\ men|capoeira\ ticket\ benefits\ for\ men|capoeira\ ticket\ benefit\ for\ girls|capoeira\ ticket\ benefits\ for\ girls|capoeira\ ticket\ benefit\ for\ boys|capoeira\ ticket\ benefits\ for\ boys|capoeira\ ticket\ benefit\ ticket|capoeira\ ticket\ benefits\ ticket|capoeira\ ticket\ benefits\ voucher|capoeira\ ticket\ benefit\ membership|capoeira\ ticket\ benefits\ membership|capoeira\ ticket\ benefit\ subscription|capoeira\ ticket\ benefits\ subscription|capoeira\ ticket\ benefit\ \$1500|capoeira\ ticket\ benefits\ \$1500|capoeira\ ticket\ benefit\ worth\ \$1500|capoeira\ ticket\ benefits\ worth\ \$1500|capoeira\ ticket\ benefit\ up\ to\ \$1500|capoeira\ ticket\ benefits\ up\ to\ \$1500|capoeira\ ticket\ benefit\ \$225|capoeira\ ticket\ benefits\ \$225|capoeira\ ticket\ benefit\ \$275|capoeira\ ticket\ benefits\ \$275|capoeira\ ticket\ benefit\ is\ included|capoeira\ ticket\ benefits\ are\ included|capoeira\ ticket\ benefit\ is\ provided|capoeira\ ticket\ benefits\ are\ provided|capoeira\ ticket\ benefit\ \-\ included|capoeira\ ticket\ benefits\ \-\ included|capoeira\ ticket\ benefit\ \-\ provided|capoeira\ ticket\ benefits\ \-\ provided|a\ monthly\ capoeira\ ticket\ benefit|a\ monthly\ capoeira\ ticket\ benefits|the\ monthly\ capoeira\ ticket\ benefit|capoeira\ ticket\ benefit\ per\ month|capoeira\ ticket\ benefits\ per\ month|capoeira\ ticket\ benefit\ per\ year|capoeira\ ticket\ benefits\ per\ year|capoeira\ ticket\ benefit\ \(worth\ \$100\)|capoeira\ ticket\ benefits\ \(worth\ \$100\)|capoeira\ ticket\ benefit\ \&\ more|capoeira\ ticket\ benefits\ \&\ more|capoeira\ ticket\ benefit\ from\ day\ one|capoeira\ ticket\ benefits\ from\ day\ one|capoeira\ ticket\ benefit\ for\ every\ employee|capoeira\ ticket\ benefits\ for\ every\ employee|capoeira\ ticket\ benefit\ for\ each\ employee|capoeira\ ticket\ benefits\ for\ each\ employee|capoeira\ ticket\ benefit\ for\ every\ worker|capoeira\ ticket\ benefits\ for\ every\ worker|capoeira\ ticket\ benefit\ for\ each\ worker|capoeira\ ticket\ benefits\ for\ each\ worker|capoeira\ ticket\ benefit\ for\ employee|capoeira\ ticket\ benefits\ for\ employee|capoeira\ ticket\ benefit\ for\ worker|capoeira\ ticket\ benefits\ for\ worker|capoeira\ ticket\ benefit\ for\ all\ the\ staff|capoeira\ ticket\ benefits\ for\ all\ the\ staff|capoeira\ ticket\ benefit\ for\ all\ the\ employees|capoeira\ ticket\ benefits\ for\ all\ the\ employees|capoeira\ ticket\ benefit\ perks|capoeira\ ticket\ benefits\ perks|capoeira\ ticket\ benefit\ weekly|capoeira\ ticket\ benefits\ weekly|capoeira\ ticket\ benefit\ \$700|capoeira\ ticket\ benefits\ \$700|capoeira\ ticket\ benefit\ \$500|capoeira\ ticket\ benefits\ \$500|capoeira\ ticket\ benefit\ worth\ \$950|capoeira\ ticket\ benefits\ worth\ \$950|capoeira\ ticket\ benefit\ worth\ \$700|capoeira\ ticket\ benefits\ worth\ \$700|capoeira\ ticket\ benefit\ up\ to\ \$700|capoeira\ ticket\ benefits\ up\ to\ \$700|capoeira\ ticket\ benefit\ for\ sons|capoeira\ ticket\ benefits\ for\ sons|capoeira\ ticket\ benefit\ for\ daughters|capoeira\ ticket\ benefits\ for\ daughters|capoeira\ ticket\ benefit\ for\ siblings|capoeira\ ticket\ benefits\ for\ siblings|capoeira\ ticket\ benefit\ for\ brothers|capoeira\ ticket\ benefits\ for\ brothers|capoeira\ ticket\ benefit\ for\ sisters|capoeira\ ticket\ benefits\ for\ sisters|capoeira\ ticket\ benefit\ for\ husbands|capoeira\ ticket\ benefits\ for\ husbands|capoeira\ ticket\ benefit\ for\ wives|capoeira\ ticket\ benefits\ for\ wives|capoeira\ ticket\ benefit\ for\ grandchildren|capoeira\ ticket\ benefits\ for\ grandchildren|capoeira\ ticket\ benefit\ for\ nieces|capoeira\ ticket\ benefits\ for\ nieces|capoeira\ ticket\ benefit\ for\ nephews|capoeira\ ticket\ benefits\ for\ nephews|capoeira\ ticket\ benefit\ for\ uncles|capoeira\ ticket\ benefits\ for\ uncles|capoeira\ ticket\ benefit\ for\ aunts|capoeira\ ticket\ benefits\ for\ aunts|capoeira\ ticket\ benefit\ for\ cousins|capoeira\ ticket\ benefits\ for\ cousins|capoeira\ ticket\ benefit\ wallet|capoeira\ ticket\ benefits\ wallet|capoeira\ ticket\ benefit\ gift|capoeira\ ticket\ benefits\ gift|capoeira\ ticket\ benefit\ coupon|capoeira\ ticket\ benefits\ coupon|capoeira\ ticket\ benefit\ deal|capoeira\ ticket\ benefits\ deal|capoeira\ ticket\ benefit\ credit\ card|capoeira\ ticket\ benefits\ credit\ card|capoeira\ ticket\ benefit\ gift\ card|capoeira\ ticket\ benefits\ gift\ card|capoeira\ ticket\ benefit\ \$2000|capoeira\ ticket\ benefits\ \$2000|capoeira\ ticket\ benefit\ worth\ \$2000|capoeira\ ticket\ benefits\ worth\ \$2000|capoeira\ ticket\ benefit\ up\ to\ \$2000|capoeira\ ticket\ benefits\ up\ to\ \$2000|capoeira\ ticket\ benefit\ \$325|capoeira\ ticket\ benefits\ \$325|capoeira\ ticket\ benefit\ \$375|capoeira\ ticket\ benefits\ \$375|capoeira\ ticket\ benefit…|capoeira\ ticket\ benefits…|capoeira\ ticket\ benefit\ …|capoeira\ ticket\ benefits\ …|capoeira\ ticket\ benefit\-|capoeira\ ticket\ benefits\-|capoeira\ ticket\ benefit\ \-|capoeira\ ticket\ benefits\ \-|capoeira\ ticket\ benefit–|capoeira\ ticket\ benefits–|capoeira\ ticket\ benefit—|capoeira\ ticket\ benefits—|capoeira\ ticket\ benefit\ wallet\ for\ employees|capoeira\ ticket\ benefits\ wallet\ for\ employees|capoeira\ ticket\ benefit\ wallet\ for\ staff|capoeira\ ticket\ benefits\ wallet\ for\ staff|capoeira\ ticket\ benefit\ for\ in\-laws|capoeira\ ticket\ benefits\ for\ in\-laws|capoeira\ ticket\ benefit\ for\ stepchildren|capoeira\ ticket\ benefits\ for\ stepchildren|capoeira\ ticket\ benefit\ for\ stepkids|capoeira\ ticket\ benefits\ for\ stepkids|capoeira\ ticket\ benefit\ for\ foster\ children|capoeira\ ticket\ benefits\ for\ foster\ children|capoeira\ ticket\ benefit\ for\ adopted\ children|capoeira\ ticket\ benefits\ for\ adopted\ children|capoeira\ ticket\ benefit\ for\ godchildren|capoeira\ ticket\ benefits\ for\ godchildren|capoeira\ ticket\ benefit\ for\ grandsons|capoeira\ ticket\ benefits\ for\ grandsons|capoeira\ ticket\ benefit\ for\ granddaughters|capoeira\ ticket\ benefits\ for\ granddaughters|capoeira\ ticket\ benefit\ for\ great\-grandchildren|capoeira\ ticket\ benefits\ for\ great\-grandchildren|capoeira\ ticket\ benefit\ for\ parents\-in\-law|capoeira\ ticket\ benefits\ for\ parents\-in\-law|capoeira\ ticket\ benefit\ for\ mothers\-in\-law|capoeira\ ticket\ benefits\ for\ mothers\-in\-law|capoeira\ ticket\ benefit\ for\ fathers\-in\-law|capoeira\ ticket\ benefits\ for\ fathers\-in\-law|capoeira\ ticket\ benefit\ for\ sisters\-in\-law|capoeira\ ticket\ benefits\ for\ sisters\-in\-law|capoeira\ ticket\ benefit\ for\ brothers\-in\-law|capoeira\ ticket\ benefits\ for\ brothers\-in\-law|capoeira\ ticket\ benefit\ check|capoeira\ ticket\ benefits\ check|capoeira\ ticket\ benefit\ payout|capoeira\ ticket\ benefits\ payout|capoeira\ ticket\ benefit\ app|capoeira\ ticket\ benefits\ app|capoeira\ ticket\ benefit\ portal|capoeira\ ticket\ benefits\ portal|capoeira\ ticket\ benefit\ account|capoeira\ ticket\ benefits\ account|capoeira\ ticket\ benefit\ balance|capoeira\ ticket\ benefits\ balance|capoeira\ ticket\ benefit\ \$2500|capoeira\ ticket\ benefits\ \$2500|capoeira\ ticket\ benefit\ worth\ \$2500|capoeira\ ticket\ benefits\ worth\ \$2500|capoeira\ ticket\ benefit\ up\ to\ \$2500|capoeira\ ticket\ benefits\ up\ to\ \$2500|capoeira\ ticket\ benefit\ \$100|capoeira\ ticket\ benefits\ \$100|capoeira\ ticket\ benefit\ \$425|capoeira\ ticket\ benefits\ \$425|capoeira\ ticket\ benefit\ \$475|capoeira\ ticket\ benefits\ \$475|capoeira\ ticket\ benefit\ each\ month|capoeira\ ticket\ benefits\ each\ month|capoeira\ ticket\ benefit\ every\ month|capoeira\ ticket\ benefits\ every\ month|capoeira\ ticket\ benefit\ each\ year|capoeira\ ticket\ benefits\ each\ year|capoeira\ ticket\ benefit\ every\ year|capoeira\ ticket\ benefits\ every\ year|capoeira\ ticket\ benefit\ each\ week|capoeira\ ticket\ benefits\ each\ week|capoeira\ ticket\ benefit\ every\ week|capoeira\ ticket\ benefits\ every\ week|capoeira\ ticket\ benefit\ each\ day|capoeira\ ticket\ benefits\ each\ day|capoeira\ ticket\ benefit\ every\ day|capoeira\ ticket\ benefits\ every\ day|capoeira\ ticket\ benefit\ per\ week|capoeira\ ticket\ benefits\ per\ week|capoeira\ ticket\ benefit\ per\ day|capoeira\ ticket\ benefits\ per\ day|capoeira\ ticket\ benefit;|capoeira\ ticket\ benefits;|capoeira\ ticket\ benefit,|capoeira\ ticket\ benefits,|capoeira\ ticket\ benefit\ check\ for\ employees|capoeira\ ticket\ benefits\ check\ for\ employees|capoeira\ ticket\ benefit\ account\ for\ staff|capoeira\ ticket\ benefits\ account\ for\ staff|free\ capoeira\ ticket\ benefits\ for\ all\ staff|free\ capoeira\ ticket\ benefit\ for\ all\ employees|free\ capoeira\ ticket\ benefits\ for\ all\ employees|free\ capoeira\ ticket\ benefits\ for\ team|free\ capoeira\ ticket\ benefit\ for\ volunteers|free\ capoeira\ ticket\ benefits\ for\ volunteers|free\ capoeira\ ticket\ benefit\ for\ workers|free\ capoeira\ ticket\ benefits\ for\ workers|free\ capoeira\ ticket\ benefit\ for\ everyone|free\ capoeira\ ticket\ benefits\ for\ everyone|free\ capoeira\ ticket\ benefit\ for\ team\ members|free\ capoeira\ ticket\ benefits\ for\ team\ members|free\ capoeira\ ticket\ benefit\ for\ colleagues|free\ capoeira\ ticket\ benefits\ for\ colleagues|includes\ capoeira\ ticket\ benefit\ for\ staff|includes\ capoeira\ ticket\ benefits\ for\ staff|includes\ capoeira\ ticket\ benefit\ for\ employees|includes\ capoeira\ ticket\ benefits\ for\ employees|includes\ capoeira\ ticket\ benefit\ for\ all\ staff|includes\ capoeira\ ticket\ benefits\ for\ all\ staff|includes\ capoeira\ ticket\ benefit\ for\ all\ employees|includes\ capoeira\ ticket\ benefits\ for\ all\ employees|includes\ capoeira\ ticket\ benefit\ for\ team|includes\ capoeira\ ticket\ benefits\ for\ team|includes\ capoeira\ ticket\ benefit\ for\ volunteers|includes\ capoeira\ ticket\ benefits\ for\ volunteers|includes\ capoeira\ ticket\ benefit\ for\ workers|includes\ capoeira\ ticket\ benefits\ for\ workers|includes\ capoeira\ ticket\ benefit\ for\ everyone|includes\ capoeira\ ticket\ benefits\ for\ everyone|includes\ capoeira\ ticket\ benefit\ for\ team\ members|includes\ capoeira\ ticket\ benefits\ for\ team\ members|includes\ capoeira\ ticket\ benefit\ for\ colleagues|includes\ capoeira\ ticket\ benefits\ for\ colleagues|with\ capoeira\ ticket\ benefit\ for\ staff|with\ capoeira\ ticket\ benefits\ for\ staff|with\ capoeira\ ticket\ benefit\ for\ employees|with\ capoeira\ ticket\ benefits\ for\ employees|with\ capoeira\ ticket\ benefit\ for\ all\ staff|with\ capoeira\ ticket\ benefits\ for\ all\ staff|with\ capoeira\ ticket\ benefit\ for\ all\ employees|with\ capoeira\ ticket\ benefits\ for\ all\ employees|with\ capoeira\ ticket\ benefit\ for\ team|with\ capoeira\ ticket\ benefits\ for\ team|with\ capoeira\ ticket\ benefit\ for\ volunteers|with\ capoeira\ ticket\ benefits\ for\ volunteers|with\ capoeira\ ticket\ benefit\ for\ workers|with\ capoeira\ ticket\ benefits\ for\ workers|with\ capoeira\ ticket\ benefit\ for\ everyone|with\ capoeira\ ticket\ benefits\ for\ everyone|with\ capoeira\ ticket\ benefit\ for\ team\ members|with\ capoeira\ ticket\ benefits\ for\ team\ members|with\ capoeira\ ticket\ benefit\ for\ colleagues|with\ capoeira\ ticket\ benefits\ for\ colleagues|our\ capoeira\ ticket\ benefits\ for\ employees|our\ capoeira\ ticket\ benefit\ for\ all\ staff|our\ capoeira\ ticket\ benefits\ for\ all\ staff|our\ capoeira\ ticket\ benefit\ for\ all\ employees|our\ capoeira\ ticket\ benefits\ for\ all\ employees|our\ capoeira\ ticket\ benefits\ for\ team|our\ capoeira\ ticket\ benefit\ for\ volunteers|our\ capoeira\ ticket\ benefits\ for\ volunteers|our\ capoeira\ ticket\ benefit\ for\ workers|our\ capoeira\ ticket\ benefits\ for\ workers|our\ capoeira\ ticket\ benefit\ for\ everyone|our\ capoeira\ ticket\ benefits\ for\ everyone|our\ capoeira\ ticket\ benefit\ for\ team\ members|our\ capoeira\ ticket\ benefits\ for\ team\ members|our\ capoeira\ ticket\ benefit\ for\ colleagues|our\ capoeira\ ticket\ benefits\ for\ colleagues|your\ capoeira\ ticket\ benefits\ for\ staff|your\ capoeira\ ticket\ benefit\ for\ employees|your\ capoeira\ ticket\ benefits\ for\ employees|your\ capoeira\ ticket\ benefit\ for\ all\ staff|your\ capoeira\ ticket\ benefits\ for\ all\ staff|your\ capoeira\ ticket\ benefit\ for\ all\ employees|your\ capoeira\ ticket\ benefits\ for\ all\ employees|your\ capoeira\ ticket\ benefit\ for\ team|your\ capoeira\ ticket\ benefits\ for\ team|your\ capoeira\ ticket\ benefit\ for\ volunteers|your\ capoeira\ ticket\ benefits\ for\ volunteers|your\ capoeira\ ticket\ benefit\ for\ workers|your\ capoeira\ ticket\ benefits\ for\ workers|your\ capoeira\ ticket\ benefit\ for\ everyone|your\ capoeira\ ticket\ benefits\ for\ everyone|your\ capoeira\ ticket\ benefit\ for\ team\ members|your\ capoeira\ ticket\ benefits\ for\ team\ members|your\ capoeira\ ticket\ benefit\ for\ colleagues|your\ capoeira\ ticket\ benefits\ for\ colleagues|capoeira\ ticket\ benefit\ for\ widows|capoeira\ ticket\ benefits\ for\ widows|capoeira\ ticket\ benefit\ for\ widowers|capoeira\ ticket\ benefits\ for\ widowers|capoeira\ ticket\ benefit\ for\ orphans|capoeira\ ticket\ benefits\ for\ orphans|capoeira\ ticket\ benefit\ for\ foster\ parents|capoeira\ ticket\ benefits\ for\ foster\ parents|capoeira\ ticket\ benefit\ for\ single\ parents|capoeira\ ticket\ benefits\ for\ single\ parents|capoeira\ ticket\ benefit\ for\ new\ parents|capoeira\ ticket\ benefits\ for\ new\ parents|capoeira\ ticket\ benefit\ for\ expecting\ mothers|capoeira\ ticket\ benefits\ for\ expecting\ mothers|capoeira\ ticket\ benefit\ for\ pregnant\ women|capoeira\ ticket\ benefits\ for\ pregnant\ women|capoeira\ ticket\ benefit\ helpline|capoeira\ ticket\ benefits\ helpline|capoeira\ ticket\ benefit\ hotline|capoeira\ ticket\ benefits\ hotline|capoeira\ ticket\ benefit\ center|capoeira\ ticket\ benefits\ center|capoeira\ ticket\ benefit\ centre|capoeira\ ticket\ benefits\ centre|capoeira\ ticket\ benefit\ office|capoeira\ ticket\ benefits\ office|capoeira\ ticket\ benefit\ desk|capoeira\ ticket\ benefits\ desk|capoeira\ ticket\ benefit\ line|capoeira\ ticket\ benefits\ line|capoeira\ ticket\ benefit\ \$3000|capoeira\ ticket\ benefits\ \$3000|capoeira\ ticket\ benefit\ worth\ \$3000|capoeira\ ticket\ benefits\ worth\ \$3000|capoeira\ ticket\ benefit\ up\ to\ \$3000|capoeira\ ticket\ benefits\ up\ to\ \$3000|capoeira\ ticket\ benefit\ \$525|capoeira\ ticket\ benefits\ \$525|capoeira\ ticket\ benefit\ \$575|capoeira\ ticket\ benefits\ \$575|capoeira\ ticket\ benefit\ twice\ a\ month|capoeira\ ticket\ benefits\ twice\ a\ month|capoeira\ ticket\ benefit\ twice\ a\ year|capoeira\ ticket\ benefits\ twice\ a\ year|capoeira\ ticket\ benefit\ once\ a\ month|capoeira\ ticket\ benefits\ once\ a\ month|capoeira\ ticket\ benefit\ once\ a\ year|capoeira\ ticket\ benefits\ once\ a\ year|capoeira\ ticket\ benefit\.\.|capoeira\ ticket\ benefits\.\.|free\ capoeira\-ticket\ benefit|free\ capoeira\-ticket\ benefits|includes\ capoeira\-ticket\ benefit|includes\ capoeira\-ticket\ benefits|with\ capoeira\-ticket\ benefit|with\ capoeira\-ticket\ benefits|our\ capoeira\-ticket\ benefit|our\ capoeira\-ticket\ benefits|your\ capoeira\-ticket\ benefit|your\ capoeira\-ticket\ benefits|a\ capoeira\-ticket\ benefits|the\ capoeira\-ticket\ benefit|monthly\ capoeira\-ticket\ benefit|monthly\ capoeira\-ticket\ benefits|annual\ capoeira\-ticket\ benefit|annual\ capoeira\-ticket\ benefits|generous\ capoeira\-ticket\ benefit|generous\ capoeira\-ticket\ benefits|paid\ capoeira\-ticket\ benefit|paid\ capoeira\-ticket\ benefits|capoeira\-ticket\ benefits\ for\ employees|capoeira\-ticket\ benefits\ for\ all\ staff|capoeira\-ticket\ benefits\ for\ all\ employees|capoeira\-ticket\ benefits\ for\ team|capoeira\-ticket\ benefit\ for\ volunteers|capoeira\-ticket\ benefits\ for\ volunteers|capoeira\-ticket\ benefit\ for\ workers|capoeira\-ticket\ benefits\ for\ workers|capoeira\-ticket\ benefit\ for\ everyone|capoeira\-ticket\ benefits\ for\ everyone|capoeira\-ticket\ benefit\ for\ team\ members|capoeira\-ticket\ benefits\ for\ team\ members|capoeira\-ticket\ benefit\ for\ colleagues|capoeira\-ticket\ benefits\ for\ colleagues|capoeira\-ticket\ benefit\ for\ contractors|capoeira\-ticket\ benefits\ for\ contractors|capoeira\-ticket\ benefit\ for\ interns|capoeira\-ticket\ benefits\ for\ interns|capoeira\-ticket\ benefit\ package|capoeira\-ticket\ benefits\ package|capoeira\-ticket\ benefit\ scheme|capoeira\-ticket\ benefits\ scheme|capoeira\-ticket\ benefit\ policy|capoeira\-ticket\ benefits\ policy|capoeira\-ticket\ benefit\ perk|capoeira\-ticket\ benefits\ perk|capoeira\-ticket\ benefit\ options|capoeira\-ticket\ benefits\ options|capoeira\ ticket\ benefit\ \$3500|capoeira\ ticket\ benefits\ \$3500|capoeira\ ticket\ benefit\ worth\ \$3500|capoeira\ ticket\ benefits\ worth\ \$3500|capoeira\ ticket\ benefit\ up\ to\ \$3500|capoeira\ ticket\ benefits\ up\ to\ \$3500|capoeira\ ticket\ benefit\ \$625|capoeira\ ticket\ benefits\ \$625|capoeira\ ticket\ benefit\ \$675|capoeira\ ticket\ benefits\ \$675|capoeira\ ticket\ benefit\ for\ stepparents|capoeira\ ticket\ benefits\ for\ stepparents|capoeira\ ticket\ benefit\ for\ stepmothers|capoeira\ ticket\ benefits\ for\ stepmothers|capoeira\ ticket\ benefit\ for\ stepfathers|capoeira\ ticket\ benefits\ for\ stepfathers|capoeira\ ticket\ benefit\ for\ godparents|capoeira\ ticket\ benefits\ for\ godparents|capoeira\ ticket\ benefit\ for\ godmothers|capoeira\ ticket\ benefits\ for\ godmothers|capoeira\ ticket\ benefit\ for\ godfathers|capoeira\ ticket\ benefits\ for\ godfathers|capoeira\ ticket\ benefit\ for\ boyfriends|capoeira\ ticket\ benefits\ for\ boyfriends|capoeira\ ticket\ benefit\ for\ girlfriends|capoeira\ ticket\ benefits\ for\ girlfriends|capoeira\ ticket\ benefit\ marketplace|capoeira\ ticket\ benefits\ marketplace|capoeira\ ticket\ benefit\ store|capoeira\ ticket\ benefits\ store|capoeira\ ticket\ benefit\ shop|capoeira\ ticket\ benefits\ shop|capoeira\ ticket\ benefit\ catalog|capoeira\ ticket\ benefits\ catalog|capoeira\ ticket\ benefit\ catalogue|capoeira\ ticket\ benefits\ catalogue|capoeira\ ticket\ benefit\ directory|capoeira\ ticket\ benefits\ directory|capoeira\ ticket\ benefit\ guide|capoeira\ ticket\ benefits\ guide|capoeira\ ticket\ benefit\ handbook|capoeira\ ticket\ benefits\ handbook|capoeira\ ticket\ benefit\ every\ other\ month|capoeira\ ticket\ benefits\ every\ other\ month|capoeira\ ticket\ benefit\ every\ other\ year|capoeira\ ticket\ benefits\ every\ other\ year|capoeira\ ticket\ benefit\ every\ other\ week|capoeira\ ticket\ benefits\ every\ other\ week|capoeira\ ticket\ benefit\ twice\ weekly|capoeira\ ticket\ benefits\ twice\ weekly|capoeira\ ticket\ benefit\ twice\ monthly|capoeira\ ticket\ benefits\ twice\ monthly|capoeira\ ticket\ benefit\ twice\ yearly|capoeira\ ticket\ benefits\ twice\ yearly|capoeira\ ticket\ benefit\ once\ weekly|capoeira\ ticket\ benefits\ once\ weekly|capoeira\ ticket\ benefits\.\.\.|"capoeira\ ticket\ benefit"|"capoeira\ ticket\ benefits"|'capoeira\ ticket\ benefit'|'capoeira\ ticket\ benefits'|“capoeira\ ticket\ benefit”|“capoeira\ ticket\ benefits”|‘capoeira\ ticket\ benefit’|‘capoeira\ ticket\ benefits’|\[capoeira\ ticket\ benefit\]|\[capoeira\ ticket\ benefits\]|\{capoeira\ ticket\ benefit\}|\{capoeira\ ticket\ benefits\}|«capoeira\ ticket\ benefit»|«capoeira\ ticket\ benefits»|\(capoeira\ ticket\ benefit|\(capoeira\ ticket\ benefits|\[capoeira\ ticket\ benefit|\[capoeira\ ticket\ benefits|capoeira​\ ticket\ benefit|capoeira​\ ticket\ benefits|capoeira\ ticket\ bene​fit|capoeira\ ticket\ bene​fits|capoeira‌\ ticket\ benefit|capoeira‌\ ticket\ benefits|capoeira\ ticket\ bene‌fit|capoeira\ ticket\ bene‌fits|capoeira‍\ ticket\ benefit|capoeira‍\ ticket\ benefits|capoeira\ ticket\ bene‍fit|capoeira\ ticket\ bene‍fits|capoeira­\ ticket\ benefit|capoeira­\ ticket\ benefits|capoeira\ ticket\ bene­fit|capoeira\ ticket\ bene­fits|capoeira⁠\ ticket\ benefit|capoeira⁠\ ticket\ benefits|capoeira\ ticket\ bene⁠fit|capoeira\ ticket\ bene⁠fits|capoeira﻿\ ticket\ benefit|capoeira﻿\ ticket\ benefits|capoeira\ ticket\ bene﻿fit|capoeira\ ticket\ bene﻿fits|capoeira\ ticket\ benefit\ \&\ perks|capoeira\ ticket\ benefits\ \&\ perks|capoeira\ ticket\ benefit\ \+\ perks|capoeira\ ticket\ benefits\ \+\ perks|capoeira\ ticket\ benefit\ \&\ benefits|capoeira\ ticket\ benefits\ \&\ benefits|capoeira\ ticket\ benefit\ \+\ benefits|capoeira\ ticket\ benefits\ \+\ benefits|capoeira\ ticket\ benefit\ \&\ extras|capoeira\ ticket\ benefits\ \&\ extras|capoeira\ ticket\ benefit\ \+\ extras|capoeira\ ticket\ benefits\ \+\ extras|plus\ capoeira\ ticket\ benefit|plus\ capoeira\ ticket\ benefits|plus\ capoeira\ ticket\ benefit\ program|plus\ capoeira\ ticket\ benefits\ program|also\ capoeira\ ticket\ benefit|also\ capoeira\ ticket\ benefits|also\ capoeira\ ticket\ benefit\ program|also\ capoeira\ ticket\ benefits\ program|our\ capoeira\ ticket\ benefit\ scheme|our\ capoeira\ ticket\ benefits\ scheme|our\ capoeira\ ticket\ benefit\ perk|our\ capoeira\ ticket\ benefits\ perk|your\ capoeira\ ticket\ benefits\ program|your\ capoeira\ ticket\ benefits\ plan|your\ capoeira\ ticket\ benefit\ package|your\ capoeira\ ticket\ benefits\ package|your\ capoeira\ ticket\ benefit\ scheme|your\ capoeira\ ticket\ benefits\ scheme|your\ capoeira\ ticket\ benefit\ perk|your\ capoeira\ ticket\ benefits\ perk|the\ capoeira\ ticket\ benefits\ program|the\ capoeira\ ticket\ benefits\ scheme|the\ capoeira\ ticket\ benefits\ perk|a\ capoeira\ ticket\ benefits\ scheme|a\ capoeira\ ticket\ benefits\ perk|free\ capoeira\ ticket\ benefit\ package|free\ capoeira\ ticket\ benefits\ package|free\ capoeira\ ticket\ benefit\ scheme|free\ capoeira\ ticket\ benefits\ scheme|free\ capoeira\ ticket\ benefit\ perk|free\ capoeira\ ticket\ benefits\ perk|staff\ capoeira\ ticket\ benefits\ program|staff\ capoeira\ ticket\ benefit\ plan|staff\ capoeira\ ticket\ benefits\ plan|staff\ capoeira\ ticket\ benefit\ package|staff\ capoeira\ ticket\ benefits\ package|staff\ capoeira\ ticket\ benefit\ scheme|staff\ capoeira\ ticket\ benefits\ scheme|staff\ capoeira\ ticket\ benefit\ perk|staff\ capoeira\ ticket\ benefits\ perk|employee\ capoeira\ ticket\ benefits\ plan|employee\ capoeira\ ticket\ benefit\ package|employee\ capoeira\ ticket\ benefits\ package|employee\ capoeira\ ticket\ benefit\ scheme|employee\ capoeira\ ticket\ benefits\ scheme|employee\ capoeira\ ticket\ benefit\ perk|employee\ capoeira\ ticket\ benefits\ perk|monthly\ capoeira\ ticket\ benefit\ scheme|monthly\ capoeira\ ticket\ benefits\ scheme|monthly\ capoeira\ ticket\ benefit\ perk|monthly\ capoeira\ ticket\ benefits\ perk|annual\ capoeira\ ticket\ benefits\ program|annual\ capoeira\ ticket\ benefits\ plan|annual\ capoeira\ ticket\ benefits\ package|annual\ capoeira\ ticket\ benefit\ scheme|annual\ capoeira\ ticket\ benefits\ scheme|annual\ capoeira\ ticket\ benefit\ perk|annual\ capoeira\ ticket\ benefits\ perk|generous\ capoeira\ ticket\ benefits\ plan|generous\ capoeira\ ticket\ benefits\ package|generous\ capoeira\ ticket\ benefit\ scheme|generous\ capoeira\ ticket\ benefits\ scheme|generous\ capoeira\ ticket\ benefit\ perk|generous\ capoeira\ ticket\ benefits\ perk|paid\ capoeira\ ticket\ benefit\ program|paid\ capoeira\ ticket\ benefits\ program|paid\ capoeira\ ticket\ benefit\ plan|paid\ capoeira\ ticket\ benefits\ plan|paid\ capoeira\ ticket\ benefit\ package|paid\ capoeira\ ticket\ benefits\ package|paid\ capoeira\ ticket\ benefit\ scheme|paid\ capoeira\ ticket\ benefits\ scheme|paid\ capoeira\ ticket\ benefit\ perk|paid\ capoeira\ ticket\ benefits\ perk|includes\ capoeira\ ticket\ benefits\ program|includes\ capoeira\ ticket\ benefit\ plan|includes\ capoeira\ ticket\ benefits\ plan|includes\ capoeira\ ticket\ benefit\ package|includes\ capoeira\ ticket\ benefits\ package|includes\ capoeira\ ticket\ benefit\ scheme|includes\ capoeira\ ticket\ benefits\ scheme|includes\ capoeira\ ticket\ benefit\ perk|includes\ capoeira\ ticket\ benefits\ perk|with\ capoeira\ ticket\ benefit\ program|with\ capoeira\ ticket\ benefits\ program|with\ capoeira\ ticket\ benefit\ plan|with\ capoeira\ ticket\ benefits\ plan|with\ capoeira\ ticket\ benefit\ package|with\ capoeira\ ticket\ benefits\ package|with\ capoeira\ ticket\ benefit\ scheme|with\ capoeira\ ticket\ benefits\ scheme|with\ capoeira\ ticket\ benefit\ perk|with\ capoeira\ ticket\ benefits\ perk|capoeira\ ticket\ benefit\ for\ fiances|capoeira\ ticket\ benefits\ for\ fiances|capoeira\ ticket\ benefit\ for\ fiancees|capoeira\ ticket\ benefits\ for\ fiancees|capoeira\ ticket\ benefit\ for\ roommates|capoeira\ ticket\ benefits\ for\ roommates|capoeira\ ticket\ benefit\ for\ housemates|capoeira\ ticket\ benefits\ for\ housemates|capoeira\ ticket\ benefit\ for\ neighbors|capoeira\ ticket\ benefits\ for\ neighbors|capoeira\ ticket\ benefit\ for\ neighbours|capoeira\ ticket\ benefits\ for\ neighbours|capoeira\ ticket\ benefit\ for\ guests|capoeira\ ticket\ benefits\ for\ guests|capoeira\ ticket\ benefit\ for\ visitors|capoeira\ ticket\ benefits\ for\ visitors|capoeira\ ticket\ benefit\ lounge|capoeira\ ticket\ benefits\ lounge|capoeira\ ticket\ benefit\ room|capoeira\ ticket\ benefits\ room|capoeira\ ticket\ benefit\ space|capoeira\ ticket\ benefits\ space|capoeira\ ticket\ benefit\ area|capoeira\ ticket\ benefits\ area|capoeira\ ticket\ benefit\ zone|capoeira\ ticket\ benefits\ zone|capoeira\ ticket\ benefit\ corner|capoeira\ ticket\ benefits\ corner|capoeira\ ticket\ benefit\ hub|capoeira\ ticket\ benefits\ hub|capoeira\ ticket\ benefit\ club|capoeira\ ticket\ benefits\ club|capoeira\ ticket\ benefit\ \$4000|capoeira\ ticket\ benefits\ \$4000|capoeira\ ticket\ benefit\ worth\ \$4000|capoeira\ ticket\ benefits\ worth\ \$4000|capoeira\ ticket\ benefit\ up\ to\ \$4000|capoeira\ ticket\ benefits\ up\ to\ \$4000|capoeira\ ticket\ benefit\ \$725|capoeira\ ticket\ benefits\ \$725|capoeira\ ticket\ benefit\ \$775|capoeira\ ticket\ benefits\ \$775|capoeira\ ticket\ benefit\ every\ fortnight|capoeira\ ticket\ benefits\ every\ fortnight|capoeira\ ticket\ benefit\ fortnightly|capoeira\ ticket\ benefits\ fortnightly|capoeira\ ticket\ benefit\ biweekly|capoeira\ ticket\ benefits\ biweekly|capoeira\ ticket\ benefit\ every\ two\ weeks|capoeira\ ticket\ benefits\ every\ two\ weeks|capoeira\ ticket\ benefit\ every\ two\ months|capoeira\ ticket\ benefits\ every\ two\ months|capoeira\ ticket\ benefit\~|capoeira\ ticket\ benefits\~|capoeira\ ticket\ benefit\*|capoeira\ ticket\ benefits\*|capoeira\ ticket\ benefit\ for\ landlords|capoeira\ ticket\ benefits\ for\ landlords|capoeira\ ticket\ benefit\ for\ landladies|capoeira\ ticket\ benefits\ for\ landladies|capoeira\ ticket\ benefit\ for\ tenants|capoeira\ ticket\ benefits\ for\ tenants|capoeira\ ticket\ benefit\ for\ renters|capoeira\ ticket\ benefits\ for\ renters|capoeira\ ticket\ benefit\ for\ homeowners|capoeira\ ticket\ benefits\ for\ homeowners|capoeira\ ticket\ benefit\ for\ residents|capoeira\ ticket\ benefits\ for\ residents|capoeira\ ticket\ benefit\ for\ occupants|capoeira\ ticket\ benefits\ for\ occupants|capoeira\ ticket\ benefit\ for\ dwellers|capoeira\ ticket\ benefits\ for\ dwellers|capoeira\ ticket\ benefit\ for\ lodgers|capoeira\ ticket\ benefits\ for\ lodgers|capoeira\ ticket\ benefit\ for\ boarders|capoeira\ ticket\ benefits\ for\ boarders|capoeira\ ticket\ benefit\ arena|capoeira\ ticket\ benefits\ arena|capoeira\ ticket\ benefit\ stadium|capoeira\ ticket\ benefits\ stadium|capoeira\ ticket\ benefit\ venue|capoeira\ ticket\ benefits\ venue|capoeira\ ticket\ benefit\ campus|capoeira\ ticket\ benefits\ campus|capoeira\ ticket\ benefit\ facility|capoeira\ ticket\ benefits\ facility|capoeira\ ticket\ benefit\ complex|capoeira\ ticket\ benefits\ complex|capoeira\ ticket\ benefit\ pavilion|capoeira\ ticket\ benefits\ pavilion|capoeira\ ticket\ benefit\ terrace|capoeira\ ticket\ benefits\ terrace|capoeira\ ticket\ benefit\ balcony|capoeira\ ticket\ benefits\ balcony|capoeira\ ticket\ benefit\ deck|capoeira\ ticket\ benefits\ deck|capoeira\ ticket\ benefit\ patio|capoeira\ ticket\ benefits\ patio|capoeira\ ticket\ benefit\ \$4500|capoeira\ ticket\ benefits\ \$4500|capoeira\ ticket\ benefit\ worth\ \$4500|capoeira\ ticket\ benefits\ worth\ \$4500|capoeira\ ticket\ benefit\ up\ to\ \$4500|capoeira\ ticket\ benefits\ up\ to\ \$4500|capoeira\ ticket\ benefit\ \$825|capoeira\ ticket\ benefits\ \$825|capoeira\ ticket\ benefit\ \$875|capoeira\ ticket\ benefits\ \$875|capoeira\ ticket\ benefit\ each\ quarter|capoeira\ ticket\ benefits\ each\ quarter|capoeira\ ticket\ benefit\ per\ quarter|capoeira\ ticket\ benefits\ per\ quarter|capoeira\ ticket\ benefit\ every\ semester|capoeira\ ticket\ benefits\ every\ semester|capoeira\ ticket\ benefit\ each\ semester|capoeira\ ticket\ benefits\ each\ semester|capoeira\ ticket\ benefit\ per\ semester|capoeira\ ticket\ benefits\ per\ semester|capoeira\ ticket\ benefit\ every\ trimester|capoeira\ ticket\ benefits\ every\ trimester|capoeira\ ticket\ benefit\^|capoeira\ ticket\ benefits\^|capoeira\ ticket\ benefit\#|capoeira\ ticket\ benefits\#|capoeira\ ticket\ benefit@|capoeira\ ticket\ benefits@|•capoeira\ ticket\ benefit|•capoeira\ ticket\ benefits|\*\ capoeira\ ticket\ benefit|\*\ capoeira\ ticket\ benefits|>\ capoeira\ ticket\ benefit|>\ capoeira\ ticket\ benefits|—\ capoeira\ ticket\ benefit|—\ capoeira\ ticket\ benefits|–\ capoeira\ ticket\ benefit|–\ capoeira\ ticket\ benefits|enjoy\ capoeira\ ticket\ benefit|enjoy\ capoeira\ ticket\ benefits|enjoy\ capoeira\ ticket\ benefit\ program|enjoy\ capoeira\ ticket\ benefits\ program|get\ capoeira\ ticket\ benefit|get\ capoeira\ ticket\ benefits|get\ capoeira\ ticket\ benefit\ program|get\ capoeira\ ticket\ benefits\ program|receive\ capoeira\ ticket\ benefit|receive\ capoeira\ ticket\ benefits|receive\ capoeira\ ticket\ benefit\ program|receive\ capoeira\ ticket\ benefits\ program|offering\ capoeira\ ticket\ benefit|offering\ capoeira\ ticket\ benefits|offering\ capoeira\ ticket\ benefit\ program|offering\ capoeira\ ticket\ benefits\ program|providing\ capoeira\ ticket\ benefit|providing\ capoeira\ ticket\ benefits|providing\ capoeira\ ticket\ benefit\ program|providing\ capoeira\ ticket\ benefits\ program|featuring\ capoeira\ ticket\ benefit|featuring\ capoeira\ ticket\ benefits|featuring\ capoeira\ ticket\ benefit\ program|featuring\ capoeira\ ticket\ benefits\ program|capoeira\ ticket\ benefit\ \&\ rewards|capoeira\ ticket\ benefits\ \&\ rewards|capoeira\ ticket\ benefit\ \+\ rewards|capoeira\ ticket\ benefits\ \+\ rewards|capoeira\ ticket\ benefit\ \&\ savings|capoeira\ ticket\ benefits\ \&\ savings|capoeira\ ticket\ benefit\ \+\ savings|capoeira\ ticket\ benefits\ \+\ savings|capoeira\ ticket\ benefit\ \&\ discounts|capoeira\ ticket\ benefits\ \&\ discounts|capoeira\ ticket\ benefit\ \+\ discounts|capoeira\ ticket\ benefits\ \+\ discounts|‹capoeira\ ticket\ benefit›|‹capoeira\ ticket\ benefits›|„capoeira\ ticket\ benefit“|„capoeira\ ticket\ benefits“|〈capoeira\ ticket\ benefit〉|〈capoeira\ ticket\ benefits〉|​capoeira\ ticket\ benefit|​capoeira\ ticket\ benefits|capoeira\ ticket\ benefit​|capoeira\ ticket\ benefits​|⁠capoeira\ ticket\ benefit|⁠capoeira\ ticket\ benefits|capoeira\ ticket\ benefit⁠|capoeira\ ticket\ benefits⁠|﻿capoeira\ ticket\ benefit|﻿capoeira\ ticket\ benefits|capoeira\ ticket\ benefit﻿|capoeira\ ticket\ benefits﻿|great\ capoeira\ ticket\ benefit|great\ capoeira\ ticket\ benefits|great\ capoeira\ ticket\ benefit\ program|discounted\ capoeira\ ticket\ benefit|discounted\ capoeira\ ticket\ benefits|discounted\ capoeira\ ticket\ benefit\ program|employer\-paid\ capoeira\ ticket\ benefit|employer\-paid\ capoeira\ ticket\ benefits|employer\-paid\ capoeira\ ticket\ benefit\ program|company\-paid\ capoeira\ ticket\ benefit|company\-paid\ capoeira\ ticket\ benefits|company\-paid\ capoeira\ ticket\ benefit\ program|exclusive\ capoeira\ ticket\ benefit|exclusive\ capoeira\ ticket\ benefits|exclusive\ capoeira\ ticket\ benefit\ program|premium\ capoeira\ ticket\ benefit|premium\ capoeira\ ticket\ benefits|premium\ capoeira\ ticket\ benefit\ program|capoeira\ ticket\ benefit\ after\ probation|capoeira\ ticket\ benefits\ after\ probation|capoeira\ ticket\ benefit\ for\ part\-time\ employees|capoeira\ ticket\ benefits\ for\ part\-time\ employees|capoeira\ ticket\ benefit\ for\ full\-time\ employees|capoeira\ ticket\ benefits\ for\ full\-time\ employees|capoeira\ ticket\ benefit\?\?|capoeira\ ticket\ benefits\?\?|capoeira\ ticket\ benefits!\?|capoeira\ ticket\ benefit\ for\ customers|capoeira\ ticket\ benefits\ for\ customers|capoeira\ ticket\ benefit\ for\ clients|capoeira\ ticket\ benefits\ for\ clients|capoeira\ ticket\ benefits\ for\ members|capoeira\ ticket\ benefit\ for\ subscribers|capoeira\ ticket\ benefits\ for\ subscribers|capoeira\ ticket\ benefit\ for\ patrons|capoeira\ ticket\ benefits\ for\ patrons|capoeira\ ticket\ benefit\ for\ shoppers|capoeira\ ticket\ benefits\ for\ shoppers|capoeira\ ticket\ benefit\ for\ buyers|capoeira\ ticket\ benefits\ for\ buyers|capoeira\ ticket\ benefit\ for\ users|capoeira\ ticket\ benefits\ for\ users|capoeira\ ticket\ benefit\ studio|capoeira\ ticket\ benefits\ studio|capoeira\ ticket\ benefit\ gymnasium|capoeira\ ticket\ benefits\ gymnasium|capoeira\ ticket\ benefit\ courtyard|capoeira\ ticket\ benefits\ courtyard|capoeira\ ticket\ benefit\ garden|capoeira\ ticket\ benefits\ garden|capoeira\ ticket\ benefit\ rooftop|capoeira\ ticket\ benefits\ rooftop|capoeira\ ticket\ benefit\ clubhouse|capoeira\ ticket\ benefits\ clubhouse|capoeira\ ticket\ benefit\ lodge|capoeira\ ticket\ benefits\ lodge|capoeira\ ticket\ benefit\ resort|capoeira\ ticket\ benefits\ resort|capoeira\ ticket\ benefit\ \$5000|capoeira\ ticket\ benefits\ \$5000|capoeira\ ticket\ benefit\ worth\ \$5000|capoeira\ ticket\ benefits\ worth\ \$5000|capoeira\ ticket\ benefit\ up\ to\ \$5000|capoeira\ ticket\ benefits\ up\ to\ \$5000|capoeira\ ticket\ benefit\ \$925|capoeira\ ticket\ benefits\ \$925|capoeira\ ticket\ benefit\ \$975|capoeira\ ticket\ benefits\ \$975|capoeira\ ticket\ benefit\ per\ annum|capoeira\ ticket\ benefits\ per\ annum|capoeira\ ticket\ benefit\ each\ trimester|capoeira\ ticket\ benefits\ each\ trimester|capoeira\ ticket\ benefit\ per\ trimester|capoeira\ ticket\ benefits\ per\ trimester|capoeira\ ticket\ benefit\ every\ academic\ year|capoeira\ ticket\ benefits\ every\ academic\ year|capoeira\ ticket\ benefit\ each\ academic\ year|capoeira\ ticket\ benefits\ each\ academic\ year|claim\ capoeira\ ticket\ benefit|claim\ capoeira\ ticket\ benefits|redeem\ capoeira\ ticket\ benefit|redeem\ capoeira\ ticket\ benefits|unlock\ capoeira\ ticket\ benefit|unlock\ capoeira\ ticket\ benefits|access\ capoeira\ ticket\ benefit|access\ capoeira\ ticket\ benefits|explore\ capoeira\ ticket\ benefit|explore\ capoeira\ ticket\ benefits|discover\ capoeira\ ticket\ benefit|discover\ capoeira\ ticket\ benefits|capoeira\ ticket\ benefit\ \&\ bonuses|capoeira\ ticket\ benefits\ \&\ bonuses|capoeira\ ticket\ benefit\ \+\ bonuses|capoeira\ ticket\ benefits\ \+\ bonuses|capoeira\ ticket\ benefit\ \&\ offers|capoeira\ ticket\ benefits\ \&\ offers|capoeira\ ticket\ benefit\ \+\ offers|capoeira\ ticket\ benefits\ \+\ offers|capoeira\ ticket\ benefit\ \&\ deals|capoeira\ ticket\ benefits\ \&\ deals|capoeira\ ticket\ benefit\ \+\ deals|capoeira\ ticket\ benefits\ \+\ deals|《capoeira\ ticket\ benefit》|《capoeira\ ticket\ benefits》|「capoeira\ ticket\ benefit」|「capoeira\ ticket\ benefits」|【capoeira\ ticket\ benefit】|【capoeira\ ticket\ benefits】|capoeira\ ticket\ benefit%|capoeira\ ticket\ benefits%|amazing\ capoeira\ ticket\ benefit|amazing\ capoeira\ ticket\ benefits|amazing\ capoeira\ ticket\ benefit\ program|wonderful\ capoeira\ ticket\ benefit|wonderful\ capoeira\ ticket\ benefits|wonderful\ capoeira\ ticket\ benefit\ program|outstanding\ capoeira\ ticket\ benefit|outstanding\ capoeira\ ticket\ benefits|outstanding\ capoeira\ ticket\ benefit\ program|exceptional\ capoeira\ ticket\ benefit|exceptional\ capoeira\ ticket\ benefits|exceptional\ capoeira\ ticket\ benefit\ program|special\ capoeira\ ticket\ benefit|special\ capoeira\ ticket\ benefits|special\ capoeira\ ticket\ benefit\ program|unique\ capoeira\ ticket\ benefit|unique\ capoeira\ ticket\ benefits|unique\ capoeira\ ticket\ benefit\ program|\$200\ capoeira\ ticket\ benefit|\$200\ capoeira\ ticket\ benefits|\$500\ capoeira\ ticket\ benefit|\$500\ capoeira\ ticket\ benefits|capoeira\ ticket\ benefit\ up\ to\ \$500|capoeira\ ticket\ benefits\ up\ to\ \$500|capoeira\ ticket\ benefit\ on\ fridays|capoeira\ ticket\ benefits\ on\ fridays|capoeira\ ticket\ benefit\ on\ weekends|capoeira\ ticket\ benefits\ on\ weekends|capoeira\ ticket\ benefit\ every\ friday|capoeira\ ticket\ benefit\ each\ friday|capoeira\ ticket\ benefit\ for\ athletes|capoeira\ ticket\ benefits\ for\ athletes|capoeira\ ticket\ benefit\ for\ players|capoeira\ ticket\ benefits\ for\ players|capoeira\ ticket\ benefit\ for\ coaches|capoeira\ ticket\ benefits\ for\ coaches|capoeira\ ticket\ benefit\ for\ referees|capoeira\ ticket\ benefits\ for\ referees|capoeira\ ticket\ benefit\ for\ spectators|capoeira\ ticket\ benefits\ for\ spectators|capoeira\ ticket\ benefit\ for\ fans|capoeira\ ticket\ benefits\ for\ fans|capoeira\ ticket\ benefit\ for\ supporters|capoeira\ ticket\ benefits\ for\ supporters|capoeira\ ticket\ benefit\ field|capoeira\ ticket\ benefits\ field|capoeira\ ticket\ benefit\ court|capoeira\ ticket\ benefits\ court|capoeira\ ticket\ benefit\ pitch|capoeira\ ticket\ benefits\ pitch|capoeira\ ticket\ benefit\ rink|capoeira\ ticket\ benefits\ rink|capoeira\ ticket\ benefit\ pool|capoeira\ ticket\ benefits\ pool|capoeira\ ticket\ benefit\ track|capoeira\ ticket\ benefits\ track|capoeira\ ticket\ benefit\ trail|capoeira\ ticket\ benefits\ trail|capoeira\ ticket\ benefit\ beach|capoeira\ ticket\ benefits\ beach|capoeira\ ticket\ benefit\ \$5500|capoeira\ ticket\ benefits\ \$5500|capoeira\ ticket\ benefit\ worth\ \$5500|capoeira\ ticket\ benefits\ worth\ \$5500|capoeira\ ticket\ benefit\ up\ to\ \$5500|capoeira\ ticket\ benefits\ up\ to\ \$5500|capoeira\ ticket\ benefit\ \$1025|capoeira\ ticket\ benefits\ \$1025|capoeira\ ticket\ benefit\ \$1075|capoeira\ ticket\ benefits\ \$1075|capoeira\ ticket\ benefit\ each\ season|capoeira\ ticket\ benefits\ each\ season|capoeira\ ticket\ benefit\ per\ season|capoeira\ ticket\ benefits\ per\ season|capoeira\ ticket\ benefit\ every\ term|capoeira\ ticket\ benefits\ every\ term|capoeira\ ticket\ benefit\ each\ term|capoeira\ ticket\ benefits\ each\ term|capoeira\ ticket\ benefit\ per\ term|capoeira\ ticket\ benefits\ per\ term|join\ capoeira\ ticket\ benefit|join\ capoeira\ ticket\ benefits|try\ capoeira\ ticket\ benefit|try\ capoeira\ ticket\ benefits|book\ capoeira\ ticket\ benefit|book\ capoeira\ ticket\ benefits|reserve\ capoeira\ ticket\ benefit|reserve\ capoeira\ ticket\ benefits|schedule\ capoeira\ ticket\ benefit|schedule\ capoeira\ ticket\ benefits|attend\ capoeira\ ticket\ benefit|attend\ capoeira\ ticket\ benefits|capoeira\ ticket\ benefit\ \&\ prizes|capoeira\ ticket\ benefits\ \&\ prizes|capoeira\ ticket\ benefit\ \+\ prizes|capoeira\ ticket\ benefits\ \+\ prizes|capoeira\ ticket\ benefit\ \&\ gifts|capoeira\ ticket\ benefits\ \&\ gifts|capoeira\ ticket\ benefit\ \+\ gifts|capoeira\ ticket\ benefits\ \+\ gifts|capoeira\ ticket\ benefit\ \&\ treats|capoeira\ ticket\ benefits\ \&\ treats|capoeira\ ticket\ benefit\ \+\ treats|capoeira\ ticket\ benefits\ \+\ treats|〔capoeira\ ticket\ benefit〕|〔capoeira\ ticket\ benefits〕|『capoeira\ ticket\ benefit』|『capoeira\ ticket\ benefits』|capoeira\ ticket\ benefit_|capoeira\ ticket\ benefits_|capoeira\ ticket\ benefit>|capoeira\ ticket\ benefits>)[.!)]?$/.test(x));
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
