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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:quickstep\ credit\ benefit|quickstep\ credit\ benefit\ program|quickstep\ credit\ provided\ benefit|quickstep\ credit\ allowance\ benefit|quickstep\ credit\ stipend\ benefit|quickstep\ credit\ coverage\ benefit|quickstep\ credit\ perk\ benefit\ program|quickstep\ credit\ access\ benefit\ program|quickstep\ credit\ benefit\ provided|employee\ quickstep\ credit\ benefit|quickstep\ credit\ benefits|quickstep\ credit\ benefit\ included|quickstep\ credit\ benefit\ package|includes\ quickstep\ credit\ benefit|free\ quickstep\ credit\ benefit|quickstep\ credit\ benefit\-program|quickstep\-credit\ benefit\-program|quickstep\ credit\ benefit\ plan|quickstep\ credit\ benefit\ offered|quickstep\ credit\ benefits\ program|quickstep\ credit\-benefit|quickstep\-credit\ benefit|quickstep\-credit\-benefit|quickstep\ credit\-benefit\ program|quickstep\ credit\ benefits\ package|employee\ quickstep\ credit\ benefits|quickstep\ credit\ benefits\ included|quickstep\-credit\ benefits|quickstep\ credit\ benefits\ plan|quickstep\ credit\ benefits\ offered|includes\ quickstep\ credit\ benefits|free\ quickstep\ credit\ benefits|a\ quickstep\ credit\ benefit|the\ quickstep\ credit\ benefit|\(quickstep\ credit\ benefit\)|quickstep\ credit\ benefit\?|quickstep\ credit\ benefit:|quickstep–credit\ benefit|a\ quickstep\ credit\ benefits|the\ quickstep\ credit\ benefits|free\ quickstep\ credit\ benefits\ program|free\ quickstep\ credit\ benefit\ program|quickstep\ credit\ benefit\ available|quickstep\ credit\ benefits\ available|our\ quickstep\ credit\ benefit|with\ quickstep\ credit\ benefit|quickstep\ credit–benefit|quickstep\ credit\ benefit\ for\ employees|quickstep\ credit\ benefits\ for\ employees|quickstep\ credit\ benefit\ for\ staff|quickstep\ credit\ benefits\ for\ staff|quickstep\ credit\ benefit\ for\ all\ staff|quickstep\ credit\ benefits\ for\ all\ staff|quickstep—credit\ benefit|quickstep\ credit—benefit|quickstep—credit\ benefits|quickstep\ credit—benefits|quickstep–credit\ benefits|quickstep\ credit–benefits|quickstep\ credit\-benefits|quickstep\-credit\-benefits|quickstep\ credit\-benefits\ program|quickstep\-credit\ benefits\ program|quickstep\ credit\ benefit\ for\ all\ employees|quickstep\ credit\ benefits\ for\ all\ employees|quickstep\-credit\ benefit\ program|quickstep\-credit\ benefit\ plan|quickstep\-credit\ benefits\ plan|quickstep\ credit\ benefit\ programs|quickstep\ credit\ benefits\ programs|quickstep\ credit\ benefits\-program|quickstep–credit\ benefit\ program|quickstep—credit\ benefit\ program|a\ quickstep\ credit\ benefit\ program|the\ quickstep\ credit\ benefit\ program|a\ quickstep\ credit\ benefits\ program|quickstep–credit–benefit|quickstep–credit–benefits|quickstep—credit—benefit|quickstep\ credit\ benefit\ for\ team|quickstep\ credit\ benefits\ for\ team|quickstep\ credit\ benefit\ for\ the\ team|quickstep\ credit\ benefits\ for\ the\ team|including\ quickstep\ credit\ benefit|including\ quickstep\ credit\ benefits|includes\ a\ quickstep\ credit\ benefit|includes\ the\ quickstep\ credit\ benefit|including\ a\ quickstep\ credit\ benefit|including\ the\ quickstep\ credit\ benefit|your\ quickstep\ credit\ benefit|quickstep\ credit\ benefit\ packages|quickstep\ credit\ benefit\ plans|quickstep\ credit\ benefits\ packages|quickstep\ credit\ benefits\ plans|quickstep\ credit\ benefit\ for\ everyone|quickstep\ credit\ benefits\ for\ everyone|quickstep\ credit\ benefit\ for\ members|quickstep\ credit\ benefit\ for\ workers|quickstep—credit—benefits|quickstep\ credit\ benefit\ for\ colleagues|quickstep\ credit\ benefits\ for\ colleagues|quickstep\ credit\ benefit\ for\ teammates|quickstep\ credit\ benefits\ for\ teammates|quickstep\ credit\ benefits\ for\ workers|quickstep\ credit\ benefit\ for\ all\ workers|quickstep\ credit\ benefit\ for\ personnel|quickstep\ credit\ benefits\ for\ personnel|quickstep\ credit\ benefit\ for\ all\ members|quickstep\ credit\ benefit\ program\ for\ employees|quickstep\ credit\ benefits\ program\ for\ employees|quickstep\ credit\ benefit\ plan\ for\ staff|quickstep\ credit\ benefits\ plan\ for\ staff|quickstep\ credit\ benefit\ program\ for\ staff|quickstep\ credit\ benefit\ plan\ for\ employees|quickstep\ credit\ benefits\ program\ for\ staff|quickstep\ credit\ benefits\ plan\ for\ employees|quickstep\ credit\ benefit\ for\ our\ staff|quickstep\ credit\ benefits\ for\ our\ staff|quickstep\ credit\ benefit\ for\ our\ team|quickstep\ credit\ benefits\ for\ our\ team|quickstep\ credit\ benefit\ for\ our\ employees|employee\ quickstep\ credit\ benefit\ program|employee\ quickstep\ credit\ benefits\ program|employee\ quickstep\ credit\ benefit\ plan|employees\ quickstep\ credit\ benefit\ program|staff\ quickstep\ credit\ benefit\ program|monthly\ quickstep\ credit\ benefit|monthly\ quickstep\ credit\ benefits|monthly\ quickstep\ credit\ benefit\ program|monthly\ quickstep\ credit\ benefits\ program|monthly\ quickstep\ credit\ benefit\ plan|monthly\ quickstep\ credit\ benefits\ plan|free\ quickstep\ credit\ benefit\ plan|free\ quickstep\ credit\ benefits\ plan|quickstep\ credit\ benefit\ plan\ provided|quickstep\ credit\ benefits\ plan\ provided|quickstep\ credit\ benefit\ program\ provided|quickstep\ credit\ benefit\ package\ provided|our\ quickstep\ credit\ benefits|quickstep\-credit\ benefit\ for\ staff|quickstep\-credit\ benefits\ for\ staff|quickstep\-credit\ benefit\ for\ employees|quickstep\-credit\ benefit\ for\ team|quickstep\-credit\ benefit\ for\ all\ employees|quickstep\-credit\ benefit\ for\ all\ staff|quickstep\ credit\ benefit\ for\ contractors|quickstep\ credit\ benefits\ for\ contractors|quickstep\ credit\ benefit\ scheme|quickstep\ credit\ benefits\ scheme|a\ quickstep\-credit\-benefit|a\ quickstep\-credit\ benefit|a\ quickstep\ credit\-benefit|the\ quickstep\-credit\-benefit|the\ quickstep\-credit\ benefits|the\ quickstep\ credit\-benefits|the\ quickstep\-credit\-benefits|quickstep\-credit\ benefits\ programs|quickstep\-credit\-benefits\ programs|quickstep\ credit\-benefits\ programs|annual\ quickstep\ credit\ benefit|annual\ quickstep\ credit\ benefits|annual\ quickstep\ credit\ benefit\ program|annual\ quickstep\ credit\ benefit\ plan|quickstep\ credit\ benefit\ for\ interns|quickstep\ credit\ benefits\ for\ interns|quickstep\ credit\ benefit\ program\ for\ interns|generous\ quickstep\ credit\ benefit|generous\ quickstep\ credit\ benefits|quickstep\ credit\ benefit\ for\ you|quickstep\ credit\ benefits\ for\ you|with\ a\ quickstep\ credit\ benefit|with\ a\ quickstep\ credit\ benefits|quickstep\ credit\ benefit\ program\ for\ team|quickstep\ credit\ benefits\ program\ for\ team|quickstep\ credit\ benefit\ plan\ for\ team|quickstep\ credit\ benefits\ plan\ for\ team|quickstep\ credit\ benefit\ program\ for\ the\ team|quickstep\ credit\ benefit\ plan\ for\ the\ team|quickstep\ credit\ benefit\ program\ for\ our\ team|quickstep\ credit\ benefit\ plan\ for\ our\ team|quickstep\ credit\ benefit\ package\ for\ team|quickstep\ credit\ benefits\ package\ for\ team|quickstep\ credit\ benefit\ programs\ for\ team|quickstep\ credit\ benefit\ plans\ for\ team|quickstep\ credit\ benefit\ for\ new\ hires|quickstep\ credit\ benefits\ for\ new\ hires|quickstep\ credit\ benefit\ program\ for\ new\ hires|quarterly\ quickstep\ credit\ benefit|quarterly\ quickstep\ credit\ benefits|quarterly\ quickstep\ credit\ benefit\ program|quarterly\ quickstep\ credit\ benefit\ plan|quickstep\ credits\ benefit|quickstep\ credits\ benefits|quickstep\ credit\ benefit\ monthly|quickstep\ credit\ benefits\ monthly|wellness\ quickstep\ credit\ benefit|quickstep\ credit\ benefit\.\.\.|quickstep\ credit\ benefit\ program\ for\ all\ employees|quickstep\ credit\ benefit\ plan\ for\ all\ staff|quickstep\ credit\ benefit\ package\ for\ employees|quickstep\ credit\ benefit\ program\ for\ contractors|quickstep\ credit\ benefit\ scheme\ for\ employees|quickstep\ credit\ benefit\ for\ all\ team\ members|quickstep\ credit\ benefit\ available\ for\ employees|quickstep\ credit\ benefit\ included\ for\ staff|quickstep\ credit\ benefit\ stipend|quickstep\ credit\ benefit\ of\ \$100|quickstep\ credit\ benefits\ program\ for\ all\ employees|quickstep\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ quickstep\ credit\ benefit|free\ monthly\ quickstep\ credit\ benefits|monthly\ free\ quickstep\ credit\ benefit|free\ weekly\ quickstep\ credit\ benefit|free\ annual\ quickstep\ credit\ benefit|free\ quarterly\ quickstep\ credit\ benefit|weekly\ quickstep\ credit\ benefit|weekly\ quickstep\ credit\ benefits|daily\ quickstep\ credit\ benefit|daily\ quickstep\ credit\ benefits|generous\ quickstep\ credit\ benefit\ program|generous\ quickstep\ credit\ benefits\ program|generous\ quickstep\ credit\ benefit\ plan|generous\ quickstep\ credit\ benefit\ package|monthly\ quickstep\ credit\ benefit\ package|monthly\ quickstep\ credit\ benefits\ package|annual\ quickstep\ credit\ benefit\ package|quarterly\ quickstep\ credit\ benefit\ package|weekly\ quickstep\ credit\ benefit\ package|monthly\ quickstep\ credit\ stipend\ benefit|quickstep\ credit\ benefit\ entitlement|quickstep\ credit\ benefits\ entitlement|quickstep\ credit\ benefit\ offer|quickstep\ credit\ benefits\ offer|quickstep\ credit\ benefit\ perk|quickstep\ credit\ benefits\ perk|quickstep\ credit\ benefit\ available\ for\ staff|quickstep\ credit\ benefit\ \(included\)|quickstep\ credit\ benefits\ \(included\)|free\ quickstep\ credit\ benefit\ for\ staff|free\ quickstep\ credit\ benefits\ for\ staff|free\ quickstep\ credit\ benefit\ for\ employees|free\ quickstep\ credit\ benefits\ for\ employees|free\ quickstep\ credit\ benefit\ for\ team|free\ quickstep\ credit\ benefit\ for\ all\ staff|free\ quickstep\ credit\ benefit\ for\ our\ staff|free\ quickstep\ credit\ benefit\ for\ our\ team|our\ quickstep\ credit\ benefit\ program|our\ quickstep\ credit\ benefits\ program|our\ quickstep\ credit\ benefit\ plan|our\ quickstep\ credit\ benefits\ plan|our\ quickstep\ credit\ benefit\ package|our\ quickstep\ credit\ benefits\ package|your\ quickstep\ credit\ benefit\ program|your\ quickstep\ credit\ benefit\ plan|quickstep\ credit\ benefit\ for\ remote\ staff|quickstep\ credit\ benefits\ for\ remote\ staff|quickstep\ credit\ benefit\ for\ remote\ employees|quickstep\ credit\ benefits\ for\ remote\ employees|quickstep\ credit\ benefit\ for\ remote\ team|quickstep\ credit\ benefit\ for\ remote\ workers|quickstep\ credit\ benefit\ for\ remote\ team\ members|remote\ quickstep\ credit\ benefit|remote\ quickstep\ credit\ benefits|remote\ quickstep\ credit\ benefit\ program|quickstep\ credit\ benefit\ for\ hybrid\ staff|quickstep\ credit\ benefit\ for\ hybrid\ employees|hybrid\ quickstep\ credit\ benefit|quickstep\ credit\ benefit\ for\ on\-site\ staff|staff\ quickstep\ credit\ benefit|staff\ quickstep\ credit\ benefits|quickstep\ credit\ benefit\ schemes|quickstep\ credit\ benefits\ schemes|quickstep\ credit\ benefit\ of\ \$50|quickstep\ credit\ benefits\ of\ \$50|quickstep\ credit\ benefit\ of\ \$25|quickstep\ credit\ benefit\ of\ \$200|monthly\ free\ quickstep\ credit\ benefits|free\ monthly\ quickstep\ credit\ benefit\ program|with\ quickstep\ credit\ benefits|with\ the\ quickstep\ credit\ benefit|with\ the\ quickstep\ credit\ benefits|our\ quickstep\ credit\ benefit\ for\ staff|our\ quickstep\ credit\ benefits\ for\ staff|our\ quickstep\ credit\ benefit\ for\ employees|our\ quickstep\ credit\ benefit\ for\ team|your\ quickstep\ credit\ benefit\ for\ staff|quickstep\ credit\ benefits\ provided|quickstep\ credit\ benefit\ provided\ for\ staff|weekly\ quickstep\ credit\ benefit\ program|weekly\ quickstep\ credit\ benefits\ program|weekly\ quickstep\ credit\ benefit\ plan|daily\ quickstep\ credit\ benefit\ program|quickstep\ credit\ benefit\ for\ part\-timers|quickstep\ credit\ benefits\ for\ part\-timers|quickstep\ credit\ benefit\ for\ part\-time\ staff|quickstep\ credit\ benefit\ for\ full\-time\ staff|complimentary\ quickstep\ credit\ benefit|complimentary\ quickstep\ credit\ benefits|quickstep\ credit\ benefit\ for\ vendors|quickstep\ credit\ benefits\ for\ vendors|quickstep\ credit\ benefit\ onsite|quickstep\ credit\ benefits\ onsite|quickstep\ credit\ benefit\ on\-site|quickstep\ credit\ benefit\ for\ seasonal\ staff|quickstep\ credit\ benefits\ for\ seasonal\ staff|quickstep\ credit\ benefit\ for\ temporary\ staff|quickstep\ credit\ benefits\ for\ temporary\ staff|quickstep\ credit\ benefit\ for\ contract\ staff|quickstep\ credit\ benefits\ for\ contract\ staff|quickstep\ credit\ benefits\ for\ on\-site\ staff|quickstep\ credit\ benefits\ for\ on\-site\ employees|quickstep\ credit\ benefits\ for\ hybrid\ staff|quickstep\ credit\ benefits\ for\ hybrid\ employees|quickstep\ credit\ benefit\ for\ hybrid\ team|quickstep\ credit\ benefits\ for\ hybrid\ team|quickstep\ credit\ benefits\ for\ remote\ workers|quickstep\ credit\ benefit\ for\ on\-site\ team|quickstep\ credit\ benefits\ for\ on\-site\ team|quickstep\ credit\ benefit\ for\ on\-site\ workers|quickstep\ credit\ benefits\ for\ on\-site\ workers|quickstep\ credit\ benefit\ included\ for\ everyone|quickstep\ credit\ benefits\ included\ for\ everyone|quickstep\ credit\ benefit\ \(free\)|quickstep\ credit\ benefits\ \(free\)|quickstep\ credit\ benefit\ for\ seasonal\ employees|quickstep\ credit\ benefit\ for\ temporary\ employees|seasonal\ quickstep\ credit\ benefit|temporary\ quickstep\ credit\ benefit|quickstep\ credit\ benefit\ for\ seasonal\ workers|quickstep\ credit\ benefits\ for\ seasonal\ workers|quickstep\ credit\ benefit\ for\ contract\ workers|quickstep\ credit\ benefits\ for\ contract\ workers|quickstep\ credit\ benefit\ for\ hybrid\ workers|quickstep\ credit\ benefits\ for\ hybrid\ workers|quickstep\ credit\ benefits\ for\ all\ workers|quickstep\ credit\ benefit\ options|quickstep\ credit\ benefits\ options|quickstep\ credit\ benefit\ option|quickstep\ credit\ benefit\ for\ volunteers|quickstep\ credit\ benefits\ for\ volunteers|quickstep\ credit\ benefits\?|quickstep\ credit\ benefits:|quickstep\ credit\ benefits\.|quickstep\ credit\ benefits!|quickstep\ credit\ benefits\)|quickstep\ credit\ benefit\ included\ for\ all|employees\ quickstep\ credit\ benefit|employees\ quickstep\ credit\ benefits|a\ quickstep\ credit\ benefit\ for\ employees|a\ quickstep\ credit\ benefit\ for\ staff|the\ quickstep\ credit\ benefit\ for\ employees|the\ quickstep\ credit\ benefit\ for\ staff|quickstep\ credit\ benefit\ for\ the\ whole\ team|quickstep\ credit\ benefits\ for\ the\ whole\ team|quickstep\ credit\ benefit\ for\ everybody|quickstep\ credit\ benefits\ for\ everybody|paid\ quickstep\ credit\ benefit|paid\ quickstep\ credit\ benefits|quickstep\ credit\ benefit\ reimbursement|quickstep\ credit\ benefits\ reimbursement|quickstep\ credit\ benefit\ for\ new\ staff|quickstep\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ quickstep\ credit\ benefit|includes\ generous\ quickstep\ credit\ benefit|quickstep\ credit\ benefit\ for\ new\ employees|quickstep\ credit\ benefits\ for\ new\ employees|quickstep\ credit\ benefit\ for\ all|quickstep\ credit\ benefits\ for\ all|quickstep\ credit\ benefit\ for\ the\ staff|quickstep\ credit\ benefits\ for\ the\ staff|quickstep\ credit\ benefit\ for\ the\ employees|quickstep\ credit\ benefits\ for\ the\ employees|quickstep\ credit\ benefit\ for\ people|quickstep\ credit\ benefits\ for\ people|quickstep\ credit\ benefit\ for\ the\ office|quickstep\ credit\ benefits\ for\ the\ office|offers\ quickstep\ credit\ benefit|offers\ quickstep\ credit\ benefits|quickstep\ credit\ benefit\ at\ no\ cost|quickstep\ credit\ benefits\ at\ no\ cost|quickstep\ credit\ benefit\ annually|quickstep\ credit\ benefits\ annually|quickstep\ credit\ benefit\ yearly|quickstep\ credit\ benefits\ yearly|quickstep\ credit\ benefit\ for\ staff\ members|quickstep\ credit\ benefits\ for\ staff\ members|quickstep\ credit\ benefit\ of\ \$75|quickstep\ credit\ benefit\ of\ \$150|quickstep\ credit\ benefit\ of\ \$1000|yearly\ quickstep\ credit\ benefit|yearly\ quickstep\ credit\ benefits|we\ offer\ a\ quickstep\ credit\ benefit|we\ offer\ quickstep\ credit\ benefit|quickstep\ credit\ benefit\ applies|quickstep\ credit\ benefits\ apply|quickstep\ credit\ benefit\ eligibility|quickstep\ credit\ benefits\ eligibility|quickstep\ credit\ benefit\ for\ freelancers|quickstep\ credit\ benefits\ for\ freelancers|quickstep\ credit\ benefit\ for\ gig\ workers|quickstep\ credit\ benefit\ for\ shift\ workers|quickstep\ credit\ benefit\ for\ night\ staff|quickstep\ credit\ benefit\ for\ weekend\ staff|quickstep\ credit\ benefit\ for\ hourly\ staff|quickstep\ credit\ benefit\ for\ managers|quickstep\ credit\ benefit\ for\ directors|quickstep\ credit\ benefit\ for\ drivers|quickstep\ credit\ benefit\ for\ nurses|quickstep\ credit\ benefit\ for\ trainees|quickstep\ credit\ benefit\ for\ part\-time\ workers|quickstep\ credit\ benefits\ for\ part\-time\ workers|quickstep\ credit\ benefit\ for\ full\-time\ workers|quickstep\ credit\ benefits\ for\ full\-time\ workers|quickstep\ credit\ benefit\ for\ our\ contractors|quickstep\ credit\ benefits\ for\ our\ contractors|quickstep\ credit\ benefit\ of\ \$250|quickstep\ credit\ benefit\ of\ \$300|quickstep\ credit\ benefit\ worth\ \$100|quickstep\ credit\ benefit\ worth\ \$500|quickstep\ credit\ benefit\ up\ to\ \$100|quickstep\ credit\ benefits\ up\ to\ \$100|quickstep\ credit\ benefit\ \(monthly\)|quickstep\ credit\ benefits\ \(monthly\)|quickstep\ credit\ benefit\ \(remote\)|quickstep\ credit\ benefit\ \(for\ employees\)|quickstep\ credit\ benefit\ subsidy|quickstep\ credit\ benefit\ discount|quickstep\ credit\ benefit\ voucher|subsidized\ quickstep\ credit\ benefit|subsidized\ quickstep\ credit\ benefits|company\ quickstep\ credit\ benefit|company\ quickstep\ credit\ benefits|quickstep\ credit\ benefit\ –\ program|quickstep\ credit\ benefit\ –\ included|quickstep\ credit\ benefit!!|quickstep\ credit\ benefits!!|quickstep\ credit\ benefit!\?|quickstep\ credit\ benefit\ for\ students|quickstep\ credit\ benefits\ for\ students|quickstep\ credit\ benefit\ for\ learners|quickstep\ credit\ benefits\ for\ learners|quickstep\ credit\ benefit\ for\ pupils|quickstep\ credit\ benefit\ for\ teachers|quickstep\ credit\ benefit\ for\ parents|quickstep\ credit\ benefit\ for\ graduates|quickstep\ credit\ benefit\ for\ alumni|quickstep\ credit\ benefit\ for\ a\ student|student\ quickstep\ credit\ benefit|student\ quickstep\ credit\ benefits|quickstep\ credit\ benefit\ credit|quickstep\ credit\ benefits\ credit|quickstep\ credit\ benefit\ credits|quickstep\ credit\ benefit\ worth\ \$250|quickstep\ credit\ benefits\ worth\ \$250|quickstep\ credit\ benefit\ worth\ \$50|quickstep\ credit\ benefit\ worth\ \$200|quickstep\ credit\ benefit\ worth\ \$75|quickstep\ credit\ benefit\ worth\ \$150|quickstep\ credit\ benefit\ of\ \$500|quickstep\ credit\ benefits\ of\ \$500|quickstep\ credit\ benefit\ up\ to\ \$250|quickstep\ credit\ benefits\ up\ to\ \$250|quickstep\ credit\ benefit\ allowance|quickstep\ credit\ benefits\ allowance|quickstep\ credit\ benefit\ cashback|quickstep\ credit\ benefit\ rebate|quickstep\ credit\ benefit\ refund|quickstep\ credit\ benefit\-programs|quickstep\ credit\ benefits\-programs|quickstep\ credit\ benefit\-plans|quickstep\ credit\ benefit\-packages|quickstep\ credit\ benefit–program|quickstep\ credit\ benefit–programs|quickstep\ credit\ benefit–plan|quickstep\ credit\ benefit–plans|quickstep\ credit\ benefit–package|quickstep\ credit\ benefit–packages|quickstep\ credit\ benefits–program|quickstep\ credit\ benefits–programs|quickstep\ credit\ benefit—program|quickstep\ credit\ benefit—programs|quickstep\ credit\ benefit—plan|quickstep\ credit\ benefit—package|quickstep\ credit\ benefit\ \(staff\)|quickstep\ credit\ benefits\ \(staff\)|quickstep\ credit\ benefit\ \(employees\)|quickstep\ credit\ benefit\ \(team\)|quickstep\ credit\ benefit\ \(all\ staff\)|quickstep\ credit\ benefit\ \(everyone\)|quickstep\ credit\ benefit\ \(for\ staff\)|no\ quickstep\ credit\ benefit|no\ quickstep\ credit\ benefits|quickstep\ credit\ benefit\ policy|quickstep\ credit\ benefits\ policy|quickstep\ credit\ benefit\ policies|quickstep\ credit\ benefits–plan|quickstep\ credit\ benefits–plans|quickstep\ credit\ benefits–package|quickstep\ credit\ benefits–packages|quickstep\ credit\ benefits—program|quickstep\ credit\ benefits—programs|quickstep\ credit\ benefits—plan|quickstep\ credit\ benefits—plans|quickstep\ credit\ benefits—package|quickstep\ credit\ benefits—packages|quickstep\ credit\ benefit—plans|quickstep\ credit\ benefit—packages|quickstep\ credit\ benefit\-perk|quickstep\ credit\ benefit\-perks|quickstep\ credit\ benefits\-perk|quickstep\ credit\ benefit\-scheme|quickstep\ credit\ benefit\-schemes|quickstep\ credit\ benefit\-option|quickstep\ credit\ benefit\-options|quickstep\ credit\ benefit\-policy|quickstep\ credit\ benefit\-policies|quickstep\ credit\ benefit\-entitlement|quickstep\ credit\ benefit\-reimbursement|quickstep\ credit\ benefit\-stipend|quickstep\ credit\ benefit\-allowance|a\ quickstep\ credit\ benefit\ plan|a\ quickstep\ credit\ benefit\ plans|a\ quickstep\ credit\ benefit\ package|a\ quickstep\ credit\ benefit\ packages|a\ quickstep\ credit\ benefits\ plan|a\ quickstep\ credit\ benefits\ package|a\ quickstep\ credit\ benefit\ perk|a\ quickstep\ credit\ benefit\ scheme|a\ quickstep\ credit\ benefit\ policy|the\ quickstep\ credit\ benefit\ plan|the\ quickstep\ credit\ benefit\ package|the\ quickstep\ credit\ benefits\ plan|the\ quickstep\ credit\ benefits\ package|the\ quickstep\ credit\ benefit\ perk|the\ quickstep\ credit\ benefit\ scheme|quickstep\ credit\ benefit\ today|quickstep\ credit\ benefits\ today|quickstep\ credit\ benefit\ now|quickstep\ credit\ benefits\ now|quickstep\ credit\ benefit\ plan\ today|quickstep\ credit\ benefit\ program\ today|quickstep\ credit\ benefit\ of\ \$400|quickstep\ credit\ benefits\ of\ \$400|quickstep\ credit\ benefit\ worth\ \$400|quickstep\ credit\ benefits\ worth\ \$400|quickstep\ credit\ benefit\ up\ to\ \$400|quickstep\ credit\ benefits\ up\ to\ \$400|quickstep\ credit\ benefit\ of\ \$600|quickstep\ credit\ benefits\ of\ \$600|quickstep\ credit\ benefit\ worth\ \$600|quickstep\ credit\ benefits\ worth\ \$600|quickstep\ credit\ benefit\ up\ to\ \$600|quickstep\ credit\ benefits\ up\ to\ \$600|quickstep\ credit\ benefit\ of\ \$800|quickstep\ credit\ benefits\ of\ \$800|quickstep\ credit\ benefit\ worth\ \$800|quickstep\ credit\ benefits\ worth\ \$800|quickstep\ credit\ benefit\ up\ to\ \$800|quickstep\ credit\ benefits\ up\ to\ \$800|quickstep\ credit\ benefit\ for\ dads|quickstep\ credit\ benefits\ for\ dads|quickstep\ credit\ benefit\ for\ fathers|quickstep\ credit\ benefits\ for\ fathers|quickstep\ credit\ benefits\ for\ parents|quickstep\ credit\ benefit\ for\ crew|quickstep\ credit\ benefits\ for\ crew|quickstep\ credit\ benefit\ for\ aides|quickstep\ credit\ benefits\ for\ aides|quickstep\ credit\ benefit\ for\ temps|quickstep\ credit\ benefits\ for\ temps|quickstep\ credit\ benefit\ for\ helpers|quickstep\ credit\ benefits\ for\ helpers|quickstep\ credit\ benefit\ for\ apprentices|quickstep\ credit\ benefits\ for\ apprentices|quickstep\ credit\ benefit\ for\ applicants|quickstep\ credit\ benefits\ for\ applicants|quickstep\ credit\ benefit\ for\ candidates|quickstep\ credit\ benefits\ for\ candidates|quickstep\ credit\ benefit\ for\ executives|quickstep\ credit\ benefits\ for\ executives|quickstep\ credit\ benefit\ bonus|quickstep\ credit\ benefits\ bonus|quickstep\ credit\ benefit\ grant|quickstep\ credit\ benefits\ grant|quickstep\ credit\ benefit\ points|quickstep\ credit\ benefits\ points|quickstep\ credit\ benefit\ reward|quickstep\ credit\ benefits\ reward|quickstep\ credit\ benefit\ coverage|quickstep\ credit\ benefits\ coverage|quickstep\ credit\ benefit\ fund|quickstep\ credit\ benefits\ fund|quickstep\ credit\ benefit\ support|quickstep\ credit\ benefits\ support|additional\ quickstep\ credit\ benefit|additional\ quickstep\ credit\ benefits|extra\ quickstep\ credit\ benefit|extra\ quickstep\ credit\ benefits|quickstep\ credit\ benefit\ \$400|quickstep\ credit\ benefits\ \$400|quickstep\ credit\ benefit\ \$600|quickstep\ credit\ benefits\ \$600|quickstep\ credit\ benefit\ \$800|quickstep\ credit\ benefits\ \$800|quickstep\ credit\ benefit\ \$900|quickstep\ credit\ benefits\ \$900|quickstep\ credit\ benefit\ of\ \$900|quickstep\ credit\ benefits\ of\ \$900|quickstep\ credit\ benefit\ worth\ \$900|quickstep\ credit\ benefits\ worth\ \$900|quickstep\ credit\ benefit\ up\ to\ \$900|quickstep\ credit\ benefits\ up\ to\ \$900|quickstep\ credit\ benefit\ for\ moms|quickstep\ credit\ benefits\ for\ moms|quickstep\ credit\ benefit\ for\ mothers|quickstep\ credit\ benefits\ for\ mothers|quickstep\ credit\ benefit\ for\ kids|quickstep\ credit\ benefits\ for\ kids|quickstep\ credit\ benefit\ for\ children|quickstep\ credit\ benefits\ for\ children|quickstep\ credit\ benefit\ for\ seniors|quickstep\ credit\ benefits\ for\ seniors|quickstep\ credit\ benefit\ for\ retirees|quickstep\ credit\ benefits\ for\ retirees|quickstep\ credit\ benefit\ for\ veterans|quickstep\ credit\ benefits\ for\ veterans|quickstep\ credit\ benefit\ for\ spouses|quickstep\ credit\ benefits\ for\ spouses|quickstep\ credit\ benefit\ for\ partners|quickstep\ credit\ benefits\ for\ partners|quickstep\ credit\ benefit\ for\ families|quickstep\ credit\ benefits\ for\ families|quickstep\ credit\ benefit\ for\ dependents|quickstep\ credit\ benefits\ for\ dependents|quickstep\ credit\ benefit\ card|quickstep\ credit\ benefits\ card|quickstep\ credit\ benefit\ pass|quickstep\ credit\ benefits\ pass|quickstep\ credit\ benefit\ access|quickstep\ credit\ benefits\ access|quickstep\ credit\ benefit\ entry|quickstep\ credit\ benefits\ entry|quickstep\ credit\ benefit\ \$1000|quickstep\ credit\ benefits\ \$1000|quickstep\ credit\ benefit\ worth\ \$1000|quickstep\ credit\ benefits\ worth\ \$1000|quickstep\ credit\ benefit\ up\ to\ \$1000|quickstep\ credit\ benefits\ up\ to\ \$1000|quickstep\ credit\ benefit\ \$125|quickstep\ credit\ benefits\ \$125|quickstep\ credit\ benefit\ \$175|quickstep\ credit\ benefits\ \$175|quickstep\ credit\ benefit\ for\ grandparents|quickstep\ credit\ benefits\ for\ grandparents|quickstep\ credit\ benefit\ for\ toddlers|quickstep\ credit\ benefits\ for\ toddlers|quickstep\ credit\ benefit\ for\ infants|quickstep\ credit\ benefits\ for\ infants|quickstep\ credit\ benefit\ for\ babies|quickstep\ credit\ benefits\ for\ babies|quickstep\ credit\ benefit\ for\ teens|quickstep\ credit\ benefits\ for\ teens|quickstep\ credit\ benefit\ for\ teenagers|quickstep\ credit\ benefits\ for\ teenagers|quickstep\ credit\ benefit\ for\ adults|quickstep\ credit\ benefits\ for\ adults|quickstep\ credit\ benefit\ for\ women|quickstep\ credit\ benefits\ for\ women|quickstep\ credit\ benefit\ for\ men|quickstep\ credit\ benefits\ for\ men|quickstep\ credit\ benefit\ for\ girls|quickstep\ credit\ benefits\ for\ girls|quickstep\ credit\ benefit\ for\ boys|quickstep\ credit\ benefits\ for\ boys|quickstep\ credit\ benefit\ ticket|quickstep\ credit\ benefits\ ticket|quickstep\ credit\ benefits\ voucher|quickstep\ credit\ benefit\ membership|quickstep\ credit\ benefits\ membership|quickstep\ credit\ benefit\ subscription|quickstep\ credit\ benefits\ subscription|quickstep\ credit\ benefit\ \$1500|quickstep\ credit\ benefits\ \$1500|quickstep\ credit\ benefit\ worth\ \$1500|quickstep\ credit\ benefits\ worth\ \$1500|quickstep\ credit\ benefit\ up\ to\ \$1500|quickstep\ credit\ benefits\ up\ to\ \$1500|quickstep\ credit\ benefit\ \$225|quickstep\ credit\ benefits\ \$225|quickstep\ credit\ benefit\ \$275|quickstep\ credit\ benefits\ \$275|quickstep\ credit\ benefit\ is\ included|quickstep\ credit\ benefits\ are\ included|quickstep\ credit\ benefit\ is\ provided|quickstep\ credit\ benefits\ are\ provided|quickstep\ credit\ benefit\ \-\ included|quickstep\ credit\ benefits\ \-\ included|quickstep\ credit\ benefit\ \-\ provided|quickstep\ credit\ benefits\ \-\ provided|a\ monthly\ quickstep\ credit\ benefit|a\ monthly\ quickstep\ credit\ benefits|the\ monthly\ quickstep\ credit\ benefit|quickstep\ credit\ benefit\ per\ month|quickstep\ credit\ benefits\ per\ month|quickstep\ credit\ benefit\ per\ year|quickstep\ credit\ benefits\ per\ year|quickstep\ credit\ benefit\ \(worth\ \$100\)|quickstep\ credit\ benefits\ \(worth\ \$100\)|quickstep\ credit\ benefit\ \&\ more|quickstep\ credit\ benefits\ \&\ more|quickstep\ credit\ benefit\ from\ day\ one|quickstep\ credit\ benefits\ from\ day\ one|quickstep\ credit\ benefit\ for\ every\ employee|quickstep\ credit\ benefits\ for\ every\ employee|quickstep\ credit\ benefit\ for\ each\ employee|quickstep\ credit\ benefits\ for\ each\ employee|quickstep\ credit\ benefit\ for\ every\ worker|quickstep\ credit\ benefits\ for\ every\ worker|quickstep\ credit\ benefit\ for\ each\ worker|quickstep\ credit\ benefits\ for\ each\ worker|quickstep\ credit\ benefit\ for\ employee|quickstep\ credit\ benefits\ for\ employee|quickstep\ credit\ benefit\ for\ worker|quickstep\ credit\ benefits\ for\ worker|quickstep\ credit\ benefit\ for\ all\ the\ staff|quickstep\ credit\ benefits\ for\ all\ the\ staff|quickstep\ credit\ benefit\ for\ all\ the\ employees|quickstep\ credit\ benefits\ for\ all\ the\ employees|quickstep\ credit\ benefit\ perks|quickstep\ credit\ benefits\ perks|quickstep\ credit\ benefit\ weekly|quickstep\ credit\ benefits\ weekly|quickstep\ credit\ benefit\ \$700|quickstep\ credit\ benefits\ \$700|quickstep\ credit\ benefit\ \$500|quickstep\ credit\ benefits\ \$500|quickstep\ credit\ benefit\ worth\ \$950|quickstep\ credit\ benefits\ worth\ \$950|quickstep\ credit\ benefit\ worth\ \$700|quickstep\ credit\ benefits\ worth\ \$700|quickstep\ credit\ benefit\ up\ to\ \$700|quickstep\ credit\ benefits\ up\ to\ \$700|quickstep\ credit\ benefit\ for\ sons|quickstep\ credit\ benefits\ for\ sons|quickstep\ credit\ benefit\ for\ daughters|quickstep\ credit\ benefits\ for\ daughters|quickstep\ credit\ benefit\ for\ siblings|quickstep\ credit\ benefits\ for\ siblings|quickstep\ credit\ benefit\ for\ brothers|quickstep\ credit\ benefits\ for\ brothers|quickstep\ credit\ benefit\ for\ sisters|quickstep\ credit\ benefits\ for\ sisters|quickstep\ credit\ benefit\ for\ husbands|quickstep\ credit\ benefits\ for\ husbands|quickstep\ credit\ benefit\ for\ wives|quickstep\ credit\ benefits\ for\ wives|quickstep\ credit\ benefit\ for\ grandchildren|quickstep\ credit\ benefits\ for\ grandchildren|quickstep\ credit\ benefit\ for\ nieces|quickstep\ credit\ benefits\ for\ nieces|quickstep\ credit\ benefit\ for\ nephews|quickstep\ credit\ benefits\ for\ nephews|quickstep\ credit\ benefit\ for\ uncles|quickstep\ credit\ benefits\ for\ uncles|quickstep\ credit\ benefit\ for\ aunts|quickstep\ credit\ benefits\ for\ aunts|quickstep\ credit\ benefit\ for\ cousins|quickstep\ credit\ benefits\ for\ cousins|quickstep\ credit\ benefit\ wallet|quickstep\ credit\ benefits\ wallet|quickstep\ credit\ benefit\ gift|quickstep\ credit\ benefits\ gift|quickstep\ credit\ benefit\ coupon|quickstep\ credit\ benefits\ coupon|quickstep\ credit\ benefit\ deal|quickstep\ credit\ benefits\ deal|quickstep\ credit\ benefit\ credit\ card|quickstep\ credit\ benefits\ credit\ card|quickstep\ credit\ benefit\ gift\ card|quickstep\ credit\ benefits\ gift\ card|quickstep\ credit\ benefit\ \$2000|quickstep\ credit\ benefits\ \$2000|quickstep\ credit\ benefit\ worth\ \$2000|quickstep\ credit\ benefits\ worth\ \$2000|quickstep\ credit\ benefit\ up\ to\ \$2000|quickstep\ credit\ benefits\ up\ to\ \$2000|quickstep\ credit\ benefit\ \$325|quickstep\ credit\ benefits\ \$325|quickstep\ credit\ benefit\ \$375|quickstep\ credit\ benefits\ \$375|quickstep\ credit\ benefit…|quickstep\ credit\ benefits…|quickstep\ credit\ benefit\ …|quickstep\ credit\ benefits\ …|quickstep\ credit\ benefit\-|quickstep\ credit\ benefits\-|quickstep\ credit\ benefit\ \-|quickstep\ credit\ benefits\ \-|quickstep\ credit\ benefit–|quickstep\ credit\ benefits–|quickstep\ credit\ benefit—|quickstep\ credit\ benefits—|quickstep\ credit\ benefit\ wallet\ for\ employees|quickstep\ credit\ benefits\ wallet\ for\ employees|quickstep\ credit\ benefit\ wallet\ for\ staff|quickstep\ credit\ benefits\ wallet\ for\ staff|quickstep\ credit\ benefit\ for\ in\-laws|quickstep\ credit\ benefits\ for\ in\-laws|quickstep\ credit\ benefit\ for\ stepchildren|quickstep\ credit\ benefits\ for\ stepchildren|quickstep\ credit\ benefit\ for\ stepkids|quickstep\ credit\ benefits\ for\ stepkids|quickstep\ credit\ benefit\ for\ foster\ children|quickstep\ credit\ benefits\ for\ foster\ children|quickstep\ credit\ benefit\ for\ adopted\ children|quickstep\ credit\ benefits\ for\ adopted\ children|quickstep\ credit\ benefit\ for\ godchildren|quickstep\ credit\ benefits\ for\ godchildren|quickstep\ credit\ benefit\ for\ grandsons|quickstep\ credit\ benefits\ for\ grandsons|quickstep\ credit\ benefit\ for\ granddaughters|quickstep\ credit\ benefits\ for\ granddaughters|quickstep\ credit\ benefit\ for\ great\-grandchildren|quickstep\ credit\ benefits\ for\ great\-grandchildren|quickstep\ credit\ benefit\ for\ parents\-in\-law|quickstep\ credit\ benefits\ for\ parents\-in\-law|quickstep\ credit\ benefit\ for\ mothers\-in\-law|quickstep\ credit\ benefits\ for\ mothers\-in\-law|quickstep\ credit\ benefit\ for\ fathers\-in\-law|quickstep\ credit\ benefits\ for\ fathers\-in\-law|quickstep\ credit\ benefit\ for\ sisters\-in\-law|quickstep\ credit\ benefits\ for\ sisters\-in\-law|quickstep\ credit\ benefit\ for\ brothers\-in\-law|quickstep\ credit\ benefits\ for\ brothers\-in\-law|quickstep\ credit\ benefit\ check|quickstep\ credit\ benefits\ check|quickstep\ credit\ benefit\ payout|quickstep\ credit\ benefits\ payout|quickstep\ credit\ benefit\ app|quickstep\ credit\ benefits\ app|quickstep\ credit\ benefit\ portal|quickstep\ credit\ benefits\ portal|quickstep\ credit\ benefit\ account|quickstep\ credit\ benefits\ account|quickstep\ credit\ benefit\ balance|quickstep\ credit\ benefits\ balance|quickstep\ credit\ benefit\ \$2500|quickstep\ credit\ benefits\ \$2500|quickstep\ credit\ benefit\ worth\ \$2500|quickstep\ credit\ benefits\ worth\ \$2500|quickstep\ credit\ benefit\ up\ to\ \$2500|quickstep\ credit\ benefits\ up\ to\ \$2500|quickstep\ credit\ benefit\ \$100|quickstep\ credit\ benefits\ \$100|quickstep\ credit\ benefit\ \$425|quickstep\ credit\ benefits\ \$425|quickstep\ credit\ benefit\ \$475|quickstep\ credit\ benefits\ \$475|quickstep\ credit\ benefit\ each\ month|quickstep\ credit\ benefits\ each\ month|quickstep\ credit\ benefit\ every\ month|quickstep\ credit\ benefits\ every\ month|quickstep\ credit\ benefit\ each\ year|quickstep\ credit\ benefits\ each\ year|quickstep\ credit\ benefit\ every\ year|quickstep\ credit\ benefits\ every\ year|quickstep\ credit\ benefit\ each\ week|quickstep\ credit\ benefits\ each\ week|quickstep\ credit\ benefit\ every\ week|quickstep\ credit\ benefits\ every\ week|quickstep\ credit\ benefit\ each\ day|quickstep\ credit\ benefits\ each\ day|quickstep\ credit\ benefit\ every\ day|quickstep\ credit\ benefits\ every\ day|quickstep\ credit\ benefit\ per\ week|quickstep\ credit\ benefits\ per\ week|quickstep\ credit\ benefit\ per\ day|quickstep\ credit\ benefits\ per\ day|quickstep\ credit\ benefit;|quickstep\ credit\ benefits;|quickstep\ credit\ benefit,|quickstep\ credit\ benefits,|quickstep\ credit\ benefit\ check\ for\ employees|quickstep\ credit\ benefits\ check\ for\ employees|quickstep\ credit\ benefit\ account\ for\ staff|quickstep\ credit\ benefits\ account\ for\ staff|free\ quickstep\ credit\ benefits\ for\ all\ staff|free\ quickstep\ credit\ benefit\ for\ all\ employees|free\ quickstep\ credit\ benefits\ for\ all\ employees|free\ quickstep\ credit\ benefits\ for\ team|free\ quickstep\ credit\ benefit\ for\ volunteers|free\ quickstep\ credit\ benefits\ for\ volunteers|free\ quickstep\ credit\ benefit\ for\ workers|free\ quickstep\ credit\ benefits\ for\ workers|free\ quickstep\ credit\ benefit\ for\ everyone|free\ quickstep\ credit\ benefits\ for\ everyone|free\ quickstep\ credit\ benefit\ for\ team\ members|free\ quickstep\ credit\ benefits\ for\ team\ members|free\ quickstep\ credit\ benefit\ for\ colleagues|free\ quickstep\ credit\ benefits\ for\ colleagues|includes\ quickstep\ credit\ benefit\ for\ staff|includes\ quickstep\ credit\ benefits\ for\ staff|includes\ quickstep\ credit\ benefit\ for\ employees|includes\ quickstep\ credit\ benefits\ for\ employees|includes\ quickstep\ credit\ benefit\ for\ all\ staff|includes\ quickstep\ credit\ benefits\ for\ all\ staff|includes\ quickstep\ credit\ benefit\ for\ all\ employees|includes\ quickstep\ credit\ benefits\ for\ all\ employees|includes\ quickstep\ credit\ benefit\ for\ team|includes\ quickstep\ credit\ benefits\ for\ team|includes\ quickstep\ credit\ benefit\ for\ volunteers|includes\ quickstep\ credit\ benefits\ for\ volunteers|includes\ quickstep\ credit\ benefit\ for\ workers|includes\ quickstep\ credit\ benefits\ for\ workers|includes\ quickstep\ credit\ benefit\ for\ everyone|includes\ quickstep\ credit\ benefits\ for\ everyone|includes\ quickstep\ credit\ benefit\ for\ team\ members|includes\ quickstep\ credit\ benefits\ for\ team\ members|includes\ quickstep\ credit\ benefit\ for\ colleagues|includes\ quickstep\ credit\ benefits\ for\ colleagues|with\ quickstep\ credit\ benefit\ for\ staff|with\ quickstep\ credit\ benefits\ for\ staff|with\ quickstep\ credit\ benefit\ for\ employees|with\ quickstep\ credit\ benefits\ for\ employees|with\ quickstep\ credit\ benefit\ for\ all\ staff|with\ quickstep\ credit\ benefits\ for\ all\ staff|with\ quickstep\ credit\ benefit\ for\ all\ employees|with\ quickstep\ credit\ benefits\ for\ all\ employees|with\ quickstep\ credit\ benefit\ for\ team|with\ quickstep\ credit\ benefits\ for\ team|with\ quickstep\ credit\ benefit\ for\ volunteers|with\ quickstep\ credit\ benefits\ for\ volunteers|with\ quickstep\ credit\ benefit\ for\ workers|with\ quickstep\ credit\ benefits\ for\ workers|with\ quickstep\ credit\ benefit\ for\ everyone|with\ quickstep\ credit\ benefits\ for\ everyone|with\ quickstep\ credit\ benefit\ for\ team\ members|with\ quickstep\ credit\ benefits\ for\ team\ members|with\ quickstep\ credit\ benefit\ for\ colleagues|with\ quickstep\ credit\ benefits\ for\ colleagues|our\ quickstep\ credit\ benefits\ for\ employees|our\ quickstep\ credit\ benefit\ for\ all\ staff|our\ quickstep\ credit\ benefits\ for\ all\ staff|our\ quickstep\ credit\ benefit\ for\ all\ employees|our\ quickstep\ credit\ benefits\ for\ all\ employees|our\ quickstep\ credit\ benefits\ for\ team|our\ quickstep\ credit\ benefit\ for\ volunteers|our\ quickstep\ credit\ benefits\ for\ volunteers|our\ quickstep\ credit\ benefit\ for\ workers|our\ quickstep\ credit\ benefits\ for\ workers|our\ quickstep\ credit\ benefit\ for\ everyone|our\ quickstep\ credit\ benefits\ for\ everyone|our\ quickstep\ credit\ benefit\ for\ team\ members|our\ quickstep\ credit\ benefits\ for\ team\ members|our\ quickstep\ credit\ benefit\ for\ colleagues|our\ quickstep\ credit\ benefits\ for\ colleagues|your\ quickstep\ credit\ benefits\ for\ staff|your\ quickstep\ credit\ benefit\ for\ employees|your\ quickstep\ credit\ benefits\ for\ employees|your\ quickstep\ credit\ benefit\ for\ all\ staff|your\ quickstep\ credit\ benefits\ for\ all\ staff|your\ quickstep\ credit\ benefit\ for\ all\ employees|your\ quickstep\ credit\ benefits\ for\ all\ employees|your\ quickstep\ credit\ benefit\ for\ team|your\ quickstep\ credit\ benefits\ for\ team|your\ quickstep\ credit\ benefit\ for\ volunteers|your\ quickstep\ credit\ benefits\ for\ volunteers|your\ quickstep\ credit\ benefit\ for\ workers|your\ quickstep\ credit\ benefits\ for\ workers|your\ quickstep\ credit\ benefit\ for\ everyone|your\ quickstep\ credit\ benefits\ for\ everyone|your\ quickstep\ credit\ benefit\ for\ team\ members|your\ quickstep\ credit\ benefits\ for\ team\ members|your\ quickstep\ credit\ benefit\ for\ colleagues|your\ quickstep\ credit\ benefits\ for\ colleagues|quickstep\ credit\ benefit\ for\ widows|quickstep\ credit\ benefits\ for\ widows|quickstep\ credit\ benefit\ for\ widowers|quickstep\ credit\ benefits\ for\ widowers|quickstep\ credit\ benefit\ for\ orphans|quickstep\ credit\ benefits\ for\ orphans|quickstep\ credit\ benefit\ for\ foster\ parents|quickstep\ credit\ benefits\ for\ foster\ parents|quickstep\ credit\ benefit\ for\ single\ parents|quickstep\ credit\ benefits\ for\ single\ parents|quickstep\ credit\ benefit\ for\ new\ parents|quickstep\ credit\ benefits\ for\ new\ parents|quickstep\ credit\ benefit\ for\ expecting\ mothers|quickstep\ credit\ benefits\ for\ expecting\ mothers|quickstep\ credit\ benefit\ for\ pregnant\ women|quickstep\ credit\ benefits\ for\ pregnant\ women|quickstep\ credit\ benefit\ helpline|quickstep\ credit\ benefits\ helpline|quickstep\ credit\ benefit\ hotline|quickstep\ credit\ benefits\ hotline|quickstep\ credit\ benefit\ center|quickstep\ credit\ benefits\ center|quickstep\ credit\ benefit\ centre|quickstep\ credit\ benefits\ centre|quickstep\ credit\ benefit\ office|quickstep\ credit\ benefits\ office|quickstep\ credit\ benefit\ desk|quickstep\ credit\ benefits\ desk|quickstep\ credit\ benefit\ line|quickstep\ credit\ benefits\ line|quickstep\ credit\ benefit\ \$3000|quickstep\ credit\ benefits\ \$3000|quickstep\ credit\ benefit\ worth\ \$3000|quickstep\ credit\ benefits\ worth\ \$3000|quickstep\ credit\ benefit\ up\ to\ \$3000|quickstep\ credit\ benefits\ up\ to\ \$3000|quickstep\ credit\ benefit\ \$525|quickstep\ credit\ benefits\ \$525|quickstep\ credit\ benefit\ \$575|quickstep\ credit\ benefits\ \$575|quickstep\ credit\ benefit\ twice\ a\ month|quickstep\ credit\ benefits\ twice\ a\ month|quickstep\ credit\ benefit\ twice\ a\ year|quickstep\ credit\ benefits\ twice\ a\ year|quickstep\ credit\ benefit\ once\ a\ month|quickstep\ credit\ benefits\ once\ a\ month|quickstep\ credit\ benefit\ once\ a\ year|quickstep\ credit\ benefits\ once\ a\ year|quickstep\ credit\ benefit\.\.|quickstep\ credit\ benefits\.\.|free\ quickstep\-credit\ benefit|free\ quickstep\-credit\ benefits|includes\ quickstep\-credit\ benefit|includes\ quickstep\-credit\ benefits|with\ quickstep\-credit\ benefit|with\ quickstep\-credit\ benefits|our\ quickstep\-credit\ benefit|our\ quickstep\-credit\ benefits|your\ quickstep\-credit\ benefit|your\ quickstep\-credit\ benefits|a\ quickstep\-credit\ benefits|the\ quickstep\-credit\ benefit|monthly\ quickstep\-credit\ benefit|monthly\ quickstep\-credit\ benefits|annual\ quickstep\-credit\ benefit|annual\ quickstep\-credit\ benefits|generous\ quickstep\-credit\ benefit|generous\ quickstep\-credit\ benefits|paid\ quickstep\-credit\ benefit|paid\ quickstep\-credit\ benefits|quickstep\-credit\ benefits\ for\ employees|quickstep\-credit\ benefits\ for\ all\ staff|quickstep\-credit\ benefits\ for\ all\ employees|quickstep\-credit\ benefits\ for\ team|quickstep\-credit\ benefit\ for\ volunteers|quickstep\-credit\ benefits\ for\ volunteers|quickstep\-credit\ benefit\ for\ workers|quickstep\-credit\ benefits\ for\ workers|quickstep\-credit\ benefit\ for\ everyone|quickstep\-credit\ benefits\ for\ everyone|quickstep\-credit\ benefit\ for\ team\ members|quickstep\-credit\ benefits\ for\ team\ members|quickstep\-credit\ benefit\ for\ colleagues|quickstep\-credit\ benefits\ for\ colleagues|quickstep\-credit\ benefit\ for\ contractors|quickstep\-credit\ benefits\ for\ contractors|quickstep\-credit\ benefit\ for\ interns|quickstep\-credit\ benefits\ for\ interns|quickstep\-credit\ benefit\ package|quickstep\-credit\ benefits\ package|quickstep\-credit\ benefit\ scheme|quickstep\-credit\ benefits\ scheme|quickstep\-credit\ benefit\ policy|quickstep\-credit\ benefits\ policy|quickstep\-credit\ benefit\ perk|quickstep\-credit\ benefits\ perk|quickstep\-credit\ benefit\ options|quickstep\-credit\ benefits\ options|quickstep\ credit\ benefit\ \$3500|quickstep\ credit\ benefits\ \$3500|quickstep\ credit\ benefit\ worth\ \$3500|quickstep\ credit\ benefits\ worth\ \$3500|quickstep\ credit\ benefit\ up\ to\ \$3500|quickstep\ credit\ benefits\ up\ to\ \$3500|quickstep\ credit\ benefit\ \$625|quickstep\ credit\ benefits\ \$625|quickstep\ credit\ benefit\ \$675|quickstep\ credit\ benefits\ \$675|quickstep\ credit\ benefit\ for\ stepparents|quickstep\ credit\ benefits\ for\ stepparents|quickstep\ credit\ benefit\ for\ stepmothers|quickstep\ credit\ benefits\ for\ stepmothers|quickstep\ credit\ benefit\ for\ stepfathers|quickstep\ credit\ benefits\ for\ stepfathers|quickstep\ credit\ benefit\ for\ godparents|quickstep\ credit\ benefits\ for\ godparents|quickstep\ credit\ benefit\ for\ godmothers|quickstep\ credit\ benefits\ for\ godmothers|quickstep\ credit\ benefit\ for\ godfathers|quickstep\ credit\ benefits\ for\ godfathers|quickstep\ credit\ benefit\ for\ boyfriends|quickstep\ credit\ benefits\ for\ boyfriends|quickstep\ credit\ benefit\ for\ girlfriends|quickstep\ credit\ benefits\ for\ girlfriends|quickstep\ credit\ benefit\ marketplace|quickstep\ credit\ benefits\ marketplace|quickstep\ credit\ benefit\ store|quickstep\ credit\ benefits\ store|quickstep\ credit\ benefit\ shop|quickstep\ credit\ benefits\ shop|quickstep\ credit\ benefit\ catalog|quickstep\ credit\ benefits\ catalog|quickstep\ credit\ benefit\ catalogue|quickstep\ credit\ benefits\ catalogue|quickstep\ credit\ benefit\ directory|quickstep\ credit\ benefits\ directory|quickstep\ credit\ benefit\ guide|quickstep\ credit\ benefits\ guide|quickstep\ credit\ benefit\ handbook|quickstep\ credit\ benefits\ handbook|quickstep\ credit\ benefit\ every\ other\ month|quickstep\ credit\ benefits\ every\ other\ month|quickstep\ credit\ benefit\ every\ other\ year|quickstep\ credit\ benefits\ every\ other\ year|quickstep\ credit\ benefit\ every\ other\ week|quickstep\ credit\ benefits\ every\ other\ week|quickstep\ credit\ benefit\ twice\ weekly|quickstep\ credit\ benefits\ twice\ weekly|quickstep\ credit\ benefit\ twice\ monthly|quickstep\ credit\ benefits\ twice\ monthly|quickstep\ credit\ benefit\ twice\ yearly|quickstep\ credit\ benefits\ twice\ yearly|quickstep\ credit\ benefit\ once\ weekly|quickstep\ credit\ benefits\ once\ weekly|quickstep\ credit\ benefits\.\.\.|"quickstep\ credit\ benefit"|"quickstep\ credit\ benefits"|'quickstep\ credit\ benefit'|'quickstep\ credit\ benefits'|“quickstep\ credit\ benefit”|“quickstep\ credit\ benefits”|‘quickstep\ credit\ benefit’|‘quickstep\ credit\ benefits’|\[quickstep\ credit\ benefit\]|\[quickstep\ credit\ benefits\]|\{quickstep\ credit\ benefit\}|\{quickstep\ credit\ benefits\}|«quickstep\ credit\ benefit»|«quickstep\ credit\ benefits»|\(quickstep\ credit\ benefit|\(quickstep\ credit\ benefits|\[quickstep\ credit\ benefit|\[quickstep\ credit\ benefits|quickstep​\ credit\ benefit|quickstep​\ credit\ benefits|quickstep\ credit\ bene​fit|quickstep\ credit\ bene​fits|quickstep‌\ credit\ benefit|quickstep‌\ credit\ benefits|quickstep\ credit\ bene‌fit|quickstep\ credit\ bene‌fits|quickstep‍\ credit\ benefit|quickstep‍\ credit\ benefits|quickstep\ credit\ bene‍fit|quickstep\ credit\ bene‍fits|quickstep­\ credit\ benefit|quickstep­\ credit\ benefits|quickstep\ credit\ bene­fit|quickstep\ credit\ bene­fits|quickstep⁠\ credit\ benefit|quickstep⁠\ credit\ benefits|quickstep\ credit\ bene⁠fit|quickstep\ credit\ bene⁠fits|quickstep﻿\ credit\ benefit|quickstep﻿\ credit\ benefits|quickstep\ credit\ bene﻿fit|quickstep\ credit\ bene﻿fits|quickstep\ credit\ benefit\ \&\ perks|quickstep\ credit\ benefits\ \&\ perks|quickstep\ credit\ benefit\ \+\ perks|quickstep\ credit\ benefits\ \+\ perks|quickstep\ credit\ benefit\ \&\ benefits|quickstep\ credit\ benefits\ \&\ benefits|quickstep\ credit\ benefit\ \+\ benefits|quickstep\ credit\ benefits\ \+\ benefits|quickstep\ credit\ benefit\ \&\ extras|quickstep\ credit\ benefits\ \&\ extras|quickstep\ credit\ benefit\ \+\ extras|quickstep\ credit\ benefits\ \+\ extras|plus\ quickstep\ credit\ benefit|plus\ quickstep\ credit\ benefits|plus\ quickstep\ credit\ benefit\ program|plus\ quickstep\ credit\ benefits\ program|also\ quickstep\ credit\ benefit|also\ quickstep\ credit\ benefits|also\ quickstep\ credit\ benefit\ program|also\ quickstep\ credit\ benefits\ program|our\ quickstep\ credit\ benefit\ scheme|our\ quickstep\ credit\ benefits\ scheme|our\ quickstep\ credit\ benefit\ perk|our\ quickstep\ credit\ benefits\ perk|your\ quickstep\ credit\ benefits\ program|your\ quickstep\ credit\ benefits\ plan|your\ quickstep\ credit\ benefit\ package|your\ quickstep\ credit\ benefits\ package|your\ quickstep\ credit\ benefit\ scheme|your\ quickstep\ credit\ benefits\ scheme|your\ quickstep\ credit\ benefit\ perk|your\ quickstep\ credit\ benefits\ perk|the\ quickstep\ credit\ benefits\ program|the\ quickstep\ credit\ benefits\ scheme|the\ quickstep\ credit\ benefits\ perk|a\ quickstep\ credit\ benefits\ scheme|a\ quickstep\ credit\ benefits\ perk|free\ quickstep\ credit\ benefit\ package|free\ quickstep\ credit\ benefits\ package|free\ quickstep\ credit\ benefit\ scheme|free\ quickstep\ credit\ benefits\ scheme|free\ quickstep\ credit\ benefit\ perk|free\ quickstep\ credit\ benefits\ perk|staff\ quickstep\ credit\ benefits\ program|staff\ quickstep\ credit\ benefit\ plan|staff\ quickstep\ credit\ benefits\ plan|staff\ quickstep\ credit\ benefit\ package|staff\ quickstep\ credit\ benefits\ package|staff\ quickstep\ credit\ benefit\ scheme|staff\ quickstep\ credit\ benefits\ scheme|staff\ quickstep\ credit\ benefit\ perk|staff\ quickstep\ credit\ benefits\ perk|employee\ quickstep\ credit\ benefits\ plan|employee\ quickstep\ credit\ benefit\ package|employee\ quickstep\ credit\ benefits\ package|employee\ quickstep\ credit\ benefit\ scheme|employee\ quickstep\ credit\ benefits\ scheme|employee\ quickstep\ credit\ benefit\ perk|employee\ quickstep\ credit\ benefits\ perk|monthly\ quickstep\ credit\ benefit\ scheme|monthly\ quickstep\ credit\ benefits\ scheme|monthly\ quickstep\ credit\ benefit\ perk|monthly\ quickstep\ credit\ benefits\ perk|annual\ quickstep\ credit\ benefits\ program|annual\ quickstep\ credit\ benefits\ plan|annual\ quickstep\ credit\ benefits\ package|annual\ quickstep\ credit\ benefit\ scheme|annual\ quickstep\ credit\ benefits\ scheme|annual\ quickstep\ credit\ benefit\ perk|annual\ quickstep\ credit\ benefits\ perk|generous\ quickstep\ credit\ benefits\ plan|generous\ quickstep\ credit\ benefits\ package|generous\ quickstep\ credit\ benefit\ scheme|generous\ quickstep\ credit\ benefits\ scheme|generous\ quickstep\ credit\ benefit\ perk|generous\ quickstep\ credit\ benefits\ perk|paid\ quickstep\ credit\ benefit\ program|paid\ quickstep\ credit\ benefits\ program|paid\ quickstep\ credit\ benefit\ plan|paid\ quickstep\ credit\ benefits\ plan|paid\ quickstep\ credit\ benefit\ package|paid\ quickstep\ credit\ benefits\ package|paid\ quickstep\ credit\ benefit\ scheme|paid\ quickstep\ credit\ benefits\ scheme|paid\ quickstep\ credit\ benefit\ perk|paid\ quickstep\ credit\ benefits\ perk|includes\ quickstep\ credit\ benefit\ program|includes\ quickstep\ credit\ benefits\ program|includes\ quickstep\ credit\ benefit\ plan|includes\ quickstep\ credit\ benefits\ plan|includes\ quickstep\ credit\ benefit\ package|includes\ quickstep\ credit\ benefits\ package|includes\ quickstep\ credit\ benefit\ scheme|includes\ quickstep\ credit\ benefits\ scheme|includes\ quickstep\ credit\ benefit\ perk|includes\ quickstep\ credit\ benefits\ perk|with\ quickstep\ credit\ benefit\ program|with\ quickstep\ credit\ benefits\ program|with\ quickstep\ credit\ benefit\ plan|with\ quickstep\ credit\ benefits\ plan|with\ quickstep\ credit\ benefit\ package|with\ quickstep\ credit\ benefits\ package|with\ quickstep\ credit\ benefit\ scheme|with\ quickstep\ credit\ benefits\ scheme|with\ quickstep\ credit\ benefit\ perk|with\ quickstep\ credit\ benefits\ perk|quickstep\ credit\ benefit\ for\ fiances|quickstep\ credit\ benefits\ for\ fiances|quickstep\ credit\ benefit\ for\ fiancees|quickstep\ credit\ benefits\ for\ fiancees|quickstep\ credit\ benefit\ for\ roommates|quickstep\ credit\ benefits\ for\ roommates|quickstep\ credit\ benefit\ for\ housemates|quickstep\ credit\ benefits\ for\ housemates|quickstep\ credit\ benefit\ for\ neighbors|quickstep\ credit\ benefits\ for\ neighbors|quickstep\ credit\ benefit\ for\ neighbours|quickstep\ credit\ benefits\ for\ neighbours|quickstep\ credit\ benefit\ for\ guests|quickstep\ credit\ benefits\ for\ guests|quickstep\ credit\ benefit\ for\ visitors|quickstep\ credit\ benefits\ for\ visitors|quickstep\ credit\ benefit\ lounge|quickstep\ credit\ benefits\ lounge|quickstep\ credit\ benefit\ room|quickstep\ credit\ benefits\ room|quickstep\ credit\ benefit\ space|quickstep\ credit\ benefits\ space|quickstep\ credit\ benefit\ area|quickstep\ credit\ benefits\ area|quickstep\ credit\ benefit\ zone|quickstep\ credit\ benefits\ zone|quickstep\ credit\ benefit\ corner|quickstep\ credit\ benefits\ corner|quickstep\ credit\ benefit\ hub|quickstep\ credit\ benefits\ hub|quickstep\ credit\ benefit\ club|quickstep\ credit\ benefits\ club|quickstep\ credit\ benefit\ \$4000|quickstep\ credit\ benefits\ \$4000|quickstep\ credit\ benefit\ worth\ \$4000|quickstep\ credit\ benefits\ worth\ \$4000|quickstep\ credit\ benefit\ up\ to\ \$4000|quickstep\ credit\ benefits\ up\ to\ \$4000|quickstep\ credit\ benefit\ \$725|quickstep\ credit\ benefits\ \$725|quickstep\ credit\ benefit\ \$775|quickstep\ credit\ benefits\ \$775|quickstep\ credit\ benefit\ every\ fortnight|quickstep\ credit\ benefits\ every\ fortnight|quickstep\ credit\ benefit\ fortnightly|quickstep\ credit\ benefits\ fortnightly|quickstep\ credit\ benefit\ biweekly|quickstep\ credit\ benefits\ biweekly|quickstep\ credit\ benefit\ every\ two\ weeks|quickstep\ credit\ benefits\ every\ two\ weeks|quickstep\ credit\ benefit\ every\ two\ months|quickstep\ credit\ benefits\ every\ two\ months|quickstep\ credit\ benefit\~|quickstep\ credit\ benefits\~|quickstep\ credit\ benefit\*|quickstep\ credit\ benefits\*|quickstep\ credit\ benefit\ for\ landlords|quickstep\ credit\ benefits\ for\ landlords|quickstep\ credit\ benefit\ for\ landladies|quickstep\ credit\ benefits\ for\ landladies|quickstep\ credit\ benefit\ for\ tenants|quickstep\ credit\ benefits\ for\ tenants|quickstep\ credit\ benefit\ for\ renters|quickstep\ credit\ benefits\ for\ renters|quickstep\ credit\ benefit\ for\ homeowners|quickstep\ credit\ benefits\ for\ homeowners|quickstep\ credit\ benefit\ for\ residents|quickstep\ credit\ benefits\ for\ residents|quickstep\ credit\ benefit\ for\ occupants|quickstep\ credit\ benefits\ for\ occupants|quickstep\ credit\ benefit\ for\ dwellers|quickstep\ credit\ benefits\ for\ dwellers|quickstep\ credit\ benefit\ for\ lodgers|quickstep\ credit\ benefits\ for\ lodgers|quickstep\ credit\ benefit\ for\ boarders|quickstep\ credit\ benefits\ for\ boarders|quickstep\ credit\ benefit\ arena|quickstep\ credit\ benefits\ arena|quickstep\ credit\ benefit\ stadium|quickstep\ credit\ benefits\ stadium|quickstep\ credit\ benefit\ venue|quickstep\ credit\ benefits\ venue|quickstep\ credit\ benefit\ campus|quickstep\ credit\ benefits\ campus|quickstep\ credit\ benefit\ facility|quickstep\ credit\ benefits\ facility|quickstep\ credit\ benefit\ complex|quickstep\ credit\ benefits\ complex|quickstep\ credit\ benefit\ pavilion|quickstep\ credit\ benefits\ pavilion|quickstep\ credit\ benefit\ terrace|quickstep\ credit\ benefits\ terrace|quickstep\ credit\ benefit\ balcony|quickstep\ credit\ benefits\ balcony|quickstep\ credit\ benefit\ deck|quickstep\ credit\ benefits\ deck|quickstep\ credit\ benefit\ patio|quickstep\ credit\ benefits\ patio|quickstep\ credit\ benefit\ \$4500|quickstep\ credit\ benefits\ \$4500|quickstep\ credit\ benefit\ worth\ \$4500|quickstep\ credit\ benefits\ worth\ \$4500|quickstep\ credit\ benefit\ up\ to\ \$4500|quickstep\ credit\ benefits\ up\ to\ \$4500|quickstep\ credit\ benefit\ \$825|quickstep\ credit\ benefits\ \$825|quickstep\ credit\ benefit\ \$875|quickstep\ credit\ benefits\ \$875|quickstep\ credit\ benefit\ each\ quarter|quickstep\ credit\ benefits\ each\ quarter|quickstep\ credit\ benefit\ per\ quarter|quickstep\ credit\ benefits\ per\ quarter|quickstep\ credit\ benefit\ every\ semester|quickstep\ credit\ benefits\ every\ semester|quickstep\ credit\ benefit\ each\ semester|quickstep\ credit\ benefits\ each\ semester|quickstep\ credit\ benefit\ per\ semester|quickstep\ credit\ benefits\ per\ semester|quickstep\ credit\ benefit\ every\ trimester|quickstep\ credit\ benefits\ every\ trimester|quickstep\ credit\ benefit\^|quickstep\ credit\ benefits\^|quickstep\ credit\ benefit\#|quickstep\ credit\ benefits\#|quickstep\ credit\ benefit@|quickstep\ credit\ benefits@|•quickstep\ credit\ benefit|•quickstep\ credit\ benefits|\*\ quickstep\ credit\ benefit|\*\ quickstep\ credit\ benefits|>\ quickstep\ credit\ benefit|>\ quickstep\ credit\ benefits|—\ quickstep\ credit\ benefit|—\ quickstep\ credit\ benefits|–\ quickstep\ credit\ benefit|–\ quickstep\ credit\ benefits|enjoy\ quickstep\ credit\ benefit|enjoy\ quickstep\ credit\ benefits|enjoy\ quickstep\ credit\ benefit\ program|enjoy\ quickstep\ credit\ benefits\ program|get\ quickstep\ credit\ benefit|get\ quickstep\ credit\ benefits|get\ quickstep\ credit\ benefit\ program|get\ quickstep\ credit\ benefits\ program|receive\ quickstep\ credit\ benefit|receive\ quickstep\ credit\ benefits|receive\ quickstep\ credit\ benefit\ program|receive\ quickstep\ credit\ benefits\ program|offering\ quickstep\ credit\ benefit|offering\ quickstep\ credit\ benefits|offering\ quickstep\ credit\ benefit\ program|offering\ quickstep\ credit\ benefits\ program|providing\ quickstep\ credit\ benefit|providing\ quickstep\ credit\ benefits|providing\ quickstep\ credit\ benefit\ program|providing\ quickstep\ credit\ benefits\ program|featuring\ quickstep\ credit\ benefit|featuring\ quickstep\ credit\ benefits|featuring\ quickstep\ credit\ benefit\ program|featuring\ quickstep\ credit\ benefits\ program|quickstep\ credit\ benefit\ \&\ rewards|quickstep\ credit\ benefits\ \&\ rewards|quickstep\ credit\ benefit\ \+\ rewards|quickstep\ credit\ benefits\ \+\ rewards|quickstep\ credit\ benefit\ \&\ savings|quickstep\ credit\ benefits\ \&\ savings|quickstep\ credit\ benefit\ \+\ savings|quickstep\ credit\ benefits\ \+\ savings|quickstep\ credit\ benefit\ \&\ discounts|quickstep\ credit\ benefits\ \&\ discounts|quickstep\ credit\ benefit\ \+\ discounts|quickstep\ credit\ benefits\ \+\ discounts|‹quickstep\ credit\ benefit›|‹quickstep\ credit\ benefits›|„quickstep\ credit\ benefit“|„quickstep\ credit\ benefits“|〈quickstep\ credit\ benefit〉|〈quickstep\ credit\ benefits〉|​quickstep\ credit\ benefit|​quickstep\ credit\ benefits|quickstep\ credit\ benefit​|quickstep\ credit\ benefits​|⁠quickstep\ credit\ benefit|⁠quickstep\ credit\ benefits|quickstep\ credit\ benefit⁠|quickstep\ credit\ benefits⁠|﻿quickstep\ credit\ benefit|﻿quickstep\ credit\ benefits|quickstep\ credit\ benefit﻿|quickstep\ credit\ benefits﻿|great\ quickstep\ credit\ benefit|great\ quickstep\ credit\ benefits|great\ quickstep\ credit\ benefit\ program|discounted\ quickstep\ credit\ benefit|discounted\ quickstep\ credit\ benefits|discounted\ quickstep\ credit\ benefit\ program|employer\-paid\ quickstep\ credit\ benefit|employer\-paid\ quickstep\ credit\ benefits|employer\-paid\ quickstep\ credit\ benefit\ program|company\-paid\ quickstep\ credit\ benefit|company\-paid\ quickstep\ credit\ benefits|company\-paid\ quickstep\ credit\ benefit\ program|exclusive\ quickstep\ credit\ benefit|exclusive\ quickstep\ credit\ benefits|exclusive\ quickstep\ credit\ benefit\ program|premium\ quickstep\ credit\ benefit|premium\ quickstep\ credit\ benefits|premium\ quickstep\ credit\ benefit\ program|quickstep\ credit\ benefit\ after\ probation|quickstep\ credit\ benefits\ after\ probation|quickstep\ credit\ benefit\ for\ part\-time\ employees|quickstep\ credit\ benefits\ for\ part\-time\ employees|quickstep\ credit\ benefit\ for\ full\-time\ employees|quickstep\ credit\ benefits\ for\ full\-time\ employees|quickstep\ credit\ benefit\?\?|quickstep\ credit\ benefits\?\?|quickstep\ credit\ benefits!\?|quickstep\ credit\ benefit\ for\ customers|quickstep\ credit\ benefits\ for\ customers|quickstep\ credit\ benefit\ for\ clients|quickstep\ credit\ benefits\ for\ clients|quickstep\ credit\ benefits\ for\ members|quickstep\ credit\ benefit\ for\ subscribers|quickstep\ credit\ benefits\ for\ subscribers|quickstep\ credit\ benefit\ for\ patrons|quickstep\ credit\ benefits\ for\ patrons|quickstep\ credit\ benefit\ for\ shoppers|quickstep\ credit\ benefits\ for\ shoppers|quickstep\ credit\ benefit\ for\ buyers|quickstep\ credit\ benefits\ for\ buyers|quickstep\ credit\ benefit\ for\ users|quickstep\ credit\ benefits\ for\ users|quickstep\ credit\ benefit\ studio|quickstep\ credit\ benefits\ studio|quickstep\ credit\ benefit\ gymnasium|quickstep\ credit\ benefits\ gymnasium|quickstep\ credit\ benefit\ courtyard|quickstep\ credit\ benefits\ courtyard|quickstep\ credit\ benefit\ garden|quickstep\ credit\ benefits\ garden|quickstep\ credit\ benefit\ rooftop|quickstep\ credit\ benefits\ rooftop|quickstep\ credit\ benefit\ clubhouse|quickstep\ credit\ benefits\ clubhouse|quickstep\ credit\ benefit\ lodge|quickstep\ credit\ benefits\ lodge|quickstep\ credit\ benefit\ resort|quickstep\ credit\ benefits\ resort|quickstep\ credit\ benefit\ \$5000|quickstep\ credit\ benefits\ \$5000|quickstep\ credit\ benefit\ worth\ \$5000|quickstep\ credit\ benefits\ worth\ \$5000|quickstep\ credit\ benefit\ up\ to\ \$5000|quickstep\ credit\ benefits\ up\ to\ \$5000|quickstep\ credit\ benefit\ \$925|quickstep\ credit\ benefits\ \$925|quickstep\ credit\ benefit\ \$975|quickstep\ credit\ benefits\ \$975|quickstep\ credit\ benefit\ per\ annum|quickstep\ credit\ benefits\ per\ annum|quickstep\ credit\ benefit\ each\ trimester|quickstep\ credit\ benefits\ each\ trimester|quickstep\ credit\ benefit\ per\ trimester|quickstep\ credit\ benefits\ per\ trimester|quickstep\ credit\ benefit\ every\ academic\ year|quickstep\ credit\ benefits\ every\ academic\ year|quickstep\ credit\ benefit\ each\ academic\ year|quickstep\ credit\ benefits\ each\ academic\ year|claim\ quickstep\ credit\ benefit|claim\ quickstep\ credit\ benefits|redeem\ quickstep\ credit\ benefit|redeem\ quickstep\ credit\ benefits|unlock\ quickstep\ credit\ benefit|unlock\ quickstep\ credit\ benefits|access\ quickstep\ credit\ benefit|access\ quickstep\ credit\ benefits|explore\ quickstep\ credit\ benefit|explore\ quickstep\ credit\ benefits|discover\ quickstep\ credit\ benefit|discover\ quickstep\ credit\ benefits|quickstep\ credit\ benefit\ \&\ bonuses|quickstep\ credit\ benefits\ \&\ bonuses|quickstep\ credit\ benefit\ \+\ bonuses|quickstep\ credit\ benefits\ \+\ bonuses|quickstep\ credit\ benefit\ \&\ offers|quickstep\ credit\ benefits\ \&\ offers|quickstep\ credit\ benefit\ \+\ offers|quickstep\ credit\ benefits\ \+\ offers|quickstep\ credit\ benefit\ \&\ deals|quickstep\ credit\ benefits\ \&\ deals|quickstep\ credit\ benefit\ \+\ deals|quickstep\ credit\ benefits\ \+\ deals|《quickstep\ credit\ benefit》|《quickstep\ credit\ benefits》|「quickstep\ credit\ benefit」|「quickstep\ credit\ benefits」|【quickstep\ credit\ benefit】|【quickstep\ credit\ benefits】|quickstep\ credit\ benefit%|quickstep\ credit\ benefits%|amazing\ quickstep\ credit\ benefit|amazing\ quickstep\ credit\ benefits|amazing\ quickstep\ credit\ benefit\ program|wonderful\ quickstep\ credit\ benefit|wonderful\ quickstep\ credit\ benefits|wonderful\ quickstep\ credit\ benefit\ program|outstanding\ quickstep\ credit\ benefit|outstanding\ quickstep\ credit\ benefits|outstanding\ quickstep\ credit\ benefit\ program|exceptional\ quickstep\ credit\ benefit|exceptional\ quickstep\ credit\ benefits|exceptional\ quickstep\ credit\ benefit\ program|special\ quickstep\ credit\ benefit|special\ quickstep\ credit\ benefits|special\ quickstep\ credit\ benefit\ program|unique\ quickstep\ credit\ benefit|unique\ quickstep\ credit\ benefits|unique\ quickstep\ credit\ benefit\ program|\$200\ quickstep\ credit\ benefit|\$200\ quickstep\ credit\ benefits|\$500\ quickstep\ credit\ benefit|\$500\ quickstep\ credit\ benefits|quickstep\ credit\ benefit\ up\ to\ \$500|quickstep\ credit\ benefits\ up\ to\ \$500|quickstep\ credit\ benefit\ on\ fridays|quickstep\ credit\ benefits\ on\ fridays|quickstep\ credit\ benefit\ on\ weekends|quickstep\ credit\ benefits\ on\ weekends|quickstep\ credit\ benefit\ every\ friday|quickstep\ credit\ benefit\ each\ friday|quickstep\ credit\ benefit\ for\ athletes|quickstep\ credit\ benefits\ for\ athletes|quickstep\ credit\ benefit\ for\ players|quickstep\ credit\ benefits\ for\ players|quickstep\ credit\ benefit\ for\ coaches|quickstep\ credit\ benefits\ for\ coaches|quickstep\ credit\ benefit\ for\ referees|quickstep\ credit\ benefits\ for\ referees|quickstep\ credit\ benefit\ for\ spectators|quickstep\ credit\ benefits\ for\ spectators|quickstep\ credit\ benefit\ for\ fans|quickstep\ credit\ benefits\ for\ fans|quickstep\ credit\ benefit\ for\ supporters|quickstep\ credit\ benefits\ for\ supporters|quickstep\ credit\ benefit\ field|quickstep\ credit\ benefits\ field|quickstep\ credit\ benefit\ court|quickstep\ credit\ benefits\ court|quickstep\ credit\ benefit\ pitch|quickstep\ credit\ benefits\ pitch|quickstep\ credit\ benefit\ rink|quickstep\ credit\ benefits\ rink|quickstep\ credit\ benefit\ pool|quickstep\ credit\ benefits\ pool|quickstep\ credit\ benefit\ track|quickstep\ credit\ benefits\ track|quickstep\ credit\ benefit\ trail|quickstep\ credit\ benefits\ trail|quickstep\ credit\ benefit\ beach|quickstep\ credit\ benefits\ beach|quickstep\ credit\ benefit\ \$5500|quickstep\ credit\ benefits\ \$5500|quickstep\ credit\ benefit\ worth\ \$5500|quickstep\ credit\ benefits\ worth\ \$5500|quickstep\ credit\ benefit\ up\ to\ \$5500|quickstep\ credit\ benefits\ up\ to\ \$5500|quickstep\ credit\ benefit\ \$1025|quickstep\ credit\ benefits\ \$1025|quickstep\ credit\ benefit\ \$1075|quickstep\ credit\ benefits\ \$1075|quickstep\ credit\ benefit\ each\ season|quickstep\ credit\ benefits\ each\ season|quickstep\ credit\ benefit\ per\ season|quickstep\ credit\ benefits\ per\ season|quickstep\ credit\ benefit\ every\ term|quickstep\ credit\ benefits\ every\ term|quickstep\ credit\ benefit\ each\ term|quickstep\ credit\ benefits\ each\ term|quickstep\ credit\ benefit\ per\ term|quickstep\ credit\ benefits\ per\ term|join\ quickstep\ credit\ benefit|join\ quickstep\ credit\ benefits|try\ quickstep\ credit\ benefit|try\ quickstep\ credit\ benefits|book\ quickstep\ credit\ benefit|book\ quickstep\ credit\ benefits|reserve\ quickstep\ credit\ benefit|reserve\ quickstep\ credit\ benefits|schedule\ quickstep\ credit\ benefit|schedule\ quickstep\ credit\ benefits|attend\ quickstep\ credit\ benefit|attend\ quickstep\ credit\ benefits|quickstep\ credit\ benefit\ \&\ prizes|quickstep\ credit\ benefits\ \&\ prizes|quickstep\ credit\ benefit\ \+\ prizes|quickstep\ credit\ benefits\ \+\ prizes|quickstep\ credit\ benefit\ \&\ gifts|quickstep\ credit\ benefits\ \&\ gifts|quickstep\ credit\ benefit\ \+\ gifts|quickstep\ credit\ benefits\ \+\ gifts|quickstep\ credit\ benefit\ \&\ treats|quickstep\ credit\ benefits\ \&\ treats|quickstep\ credit\ benefit\ \+\ treats|quickstep\ credit\ benefits\ \+\ treats|〔quickstep\ credit\ benefit〕|〔quickstep\ credit\ benefits〕|『quickstep\ credit\ benefit』|『quickstep\ credit\ benefits』|quickstep\ credit\ benefit_|quickstep\ credit\ benefits_|quickstep\ credit\ benefit>|quickstep\ credit\ benefits>|our\ weekly\ quickstep\ credit\ benefit|our\ weekly\ quickstep\ credit\ benefits|our\ monthly\ quickstep\ credit\ benefit|our\ monthly\ quickstep\ credit\ benefits|quickstep\ credit\ benefits\ of\ \$75|weekly\ quickstep\ credit\ benefits\ package|quickstep\ credit\ benefit\ for\ casual\ staff|quickstep\ credit\ benefits\ for\ casual\ staff|quickstep\ credit\ benefit\ for\ agency\ staff|quickstep\ credit\ benefits\ for\ agency\ staff|quickstep\ credit\ benefit\ for\ associates|quickstep\ credit\ benefits\ for\ associates|quickstep\ credit\ benefit\ for\ consultants|quickstep\ credit\ benefits\ for\ consultants|quickstep\ credit\ benefit\ for\ bar\ staff|quickstep\ credit\ benefits\ for\ bar\ staff|quickstep\ credit\ benefit\ for\ leadership|quickstep\ credit\ benefits\ for\ leadership|quickstep\ credit\ benefit\ for\ supervisors|quickstep\ credit\ benefits\ for\ supervisors|quickstep\ credit\ benefit\ of\ 200\ dollars|quickstep\ credit\ benefits\ of\ 200\ dollars|quickstep\ credit\ benefit\ for\ employees\ only|quickstep\ credit\ benefits\ for\ employees\ only|quickstep\ credit\ benefit\ up\ to\ \$50|quickstep\ credit\ benefits\ up\ to\ \$50|quickstep\ credit\ benefit\ \$50|quickstep\ credit\ benefits\ \$50|quickstep\ credit\ benefit\ \-\ free|quickstep\ credit\ benefits\ \-\ free|quickstep\ credit\ benefit\ starting\ now|quickstep\ credit\ benefits\ starting\ now|unlimited\ quickstep\ credit\ benefit|unlimited\ quickstep\ credit\ benefits|unlimited\ quickstep\ credit\ benefit\ program|full\ quickstep\ credit\ benefit|full\ quickstep\ credit\ benefits|full\ quickstep\ credit\ benefit\ program|comprehensive\ quickstep\ credit\ benefit|comprehensive\ quickstep\ credit\ benefits|comprehensive\ quickstep\ credit\ benefit\ program|onsite\ quickstep\ credit\ benefit|onsite\ quickstep\ credit\ benefits|onsite\ quickstep\ credit\ benefit\ program|on\-site\ quickstep\ credit\ benefit|on\-site\ quickstep\ credit\ benefits|on\-site\ quickstep\ credit\ benefit\ program|quickstep\ credit\ benefit\ programme|quickstep\ credit\ benefits\ programme|quickstep\ credit\ benefit\ programmes|quickstep\ credit\ benefit\ \(annual\)|quickstep\ credit\ benefits\ \(annual\)|quickstep\ credit\ benefit\ covered|quickstep\ credit\ benefits\ covered|quickstep\ credit\ benefit\ upon\ joining|quickstep\ credit\ benefits\ upon\ joining|quickstep\ credit\ benefit\ on\ joining|quickstep\ credit\ benefit\ when\ you\ join|quickstep\ credit\ benefit\ program:|quickstep\ credit\ benefit\ program\?|quickstep\ credit\ benefits\ program:|\*\*quickstep\ credit\ benefit\ program\*\*|\*quickstep\ credit\ benefit\ program\*|quickstep\ credit\ benefit\ deals|quickstep\ credit\ benefit\ offers|quickstep\ credit\ benefits\ deals|quickstep\ credit\ benefits\ offers|quickstep\ credit\ benefit\ included\?|quickstep\ credit\ benefits\ included\?|quickstep\ credit\ benefit\ guaranteed|quickstep\ credit\ benefits\ guaranteed|quickstep\ credit\ benefit\ on\ us|quickstep\ credit\ benefits\ on\ us|quickstep\ credit\ benefit\ too|quickstep\ credit\ benefits\ too|quickstep\ credit\ benefit\ in\ pay|quickstep\ credit\ benefits\ in\ pay|quickstep\ credit\ benefit\ \(level\ 2\)|quickstep\ credit\ benefits\ \(level\ 2\)|quickstep\ credit\ benefit\ level\ 2|quickstep\ credit\ benefits\ level\ 2|quickstep\ credit\ benefit\ \(level\ 3\)|quickstep\ credit\ benefit\ level\ 3|quickstep\ credit\ benefit\ \(optional\)|quickstep\ credit\ benefits\ \(optional\)|quickstep\ credit\ benefit\ \(voluntary\)|quickstep\ credit\ benefits\ \(voluntary\)|quickstep\ credit\ benefit\ \(elective\)|quickstep\ credit\ benefits\ \(elective\)|quickstep\ credit\ benefit\ \(extra\)|quickstep\ credit\ benefits\ \(extra\)|quickstep\ credit\ benefit\ \(bonus\)|quickstep\ credit\ benefits\ \(bonus\)|quickstep\ credit\ benefit\ \(additional\)|quickstep\ credit\ benefits\ \(additional\)|quickstep\ credit\ benefit\ \(available\)|quickstep\ credit\ benefits\ \(available\)|quickstep\ credit\ benefit\ \(offered\)|quickstep\ credit\ benefits\ \(offered\)|quickstep\ credit\ benefit\ \(provided\)|quickstep\ credit\ benefits\ \(provided\)|quickstep\ credit\ benefit\ \(complimentary\)|quickstep\ credit\ benefits\ \(complimentary\)|quickstep\ credit\ benefit\ \(free\ of\ charge\)|quickstep\ credit\ benefits\ \(free\ of\ charge\)|quickstep\ credit\ benefit\ \(at\ no\ cost\)|quickstep\ credit\ benefits\ \(at\ no\ cost\)|quickstep\ credit\ benefit\ \(where\ applicable\)|quickstep\ credit\ benefits\ \(where\ applicable\)|quickstep\ credit\ benefit\ \(subject\ to\ availability\)|quickstep\ credit\ benefits\ \(subject\ to\ availability\)|quickstep\ credit\ benefit\ \(terms\ apply\)|quickstep\ credit\ benefits\ \(terms\ apply\)|quickstep\ credit\ benefit\ optional|quickstep\ credit\ benefits\ optional|optional\ quickstep\ credit\ benefit|optional\ quickstep\ credit\ benefits|quickstep\ credit\ optional\ benefit|quickstep\ credit\ optional\ benefits|quickstep\ credit\ benefit\ as\ an\ extra|quickstep\ credit\ benefits\ as\ an\ extra|quickstep\ credit\ benefit\ as\ a\ bonus|quickstep\ credit\ benefits\ as\ a\ bonus|quickstep\ credit\ benefit\ where\ applicable|quickstep\ credit\ benefits\ where\ applicable|quickstep\ credit\ benefit\ subject\ to\ availability|quickstep\ credit\ benefits\ subject\ to\ availability|quickstep\ credit\ benefit\ terms\ apply|quickstep\ credit\ benefits\ terms\ apply|quickstep\ credit\ benefit\ at\ no\ extra\ cost|quickstep\ credit\ benefits\ at\ no\ extra\ cost|quickstep\ credit\ benefit\ free\ of\ charge|quickstep\ credit\ benefits\ free\ of\ charge|quickstep\ credit\ benefit\ at\ no\ charge|quickstep\ credit\ benefits\ at\ no\ charge|quickstep\ credit\ benefit\ as\ part\ of\ compensation|quickstep\ credit\ benefits\ as\ part\ of\ compensation|quickstep\ credit\ benefit\ available\ now|quickstep\ credit\ benefits\ available\ now|quickstep\ credit\ benefit\ to\ employees|quickstep\ credit\ benefits\ to\ employees|quickstep\ credit\ benefit\ offering|quickstep\ credit\ benefits\ offering|quickstep\ credit\ benefit\ as\ well|quickstep\ credit\ benefits\ as\ well|quickstep\ credit\ benefit\ daily|quickstep\ credit\ benefits\ daily|quickstep\ credit\ benefit\ at\ work|quickstep\ credit\ benefits\ at\ work|quickstep\ credit\ benefit\ on\ site|quickstep\ credit\ benefits\ on\ site|quickstep\ credit\ benefit\ program\ at\ work|quickstep\ credit\ benefit\ program\ on\ site|quickstep\ credit\ benefit—included|quickstep\ credit\ benefits—included|quickstep\ credit\ benefit\ \&\ program|quickstep\ credit\ benefits\ \&\ program|quickstep\ credit\ benefit\ \(no\ cost\)|quickstep\ credit\ benefits\ \(no\ cost\)|quickstep\ credit\ benefit\ for\ the\ season|quickstep\ credit\ benefits\ for\ the\ season|quickstep\ credit\ benefit\ annual|quickstep\ credit\ benefits\ annual|eligible\ for\ quickstep\ credit\ benefit|eligible\ for\ quickstep\ credit\ benefits|quickstep\ credit\ benefit\ eligible|quickstep\ credit\ benefits\ eligible|free\ quickstep\ credit\ benefit\ \(optional\)|free\ quickstep\ credit\ benefits\ \(optional\)|quickstep\ credit\ benefit\ \(perk\)|quickstep\ credit\ benefits\ \(perk\)|quickstep\ credit\ benefit\ \(yearly\)|quickstep\ credit\ benefits\ \(yearly\)|quickstep\ credit\ benefit\ \(seasonal\)|quickstep\ credit\ benefits\ \(seasonal\)|quickstep\ credit\ benefit\ \(unlimited\)|quickstep\ credit\ benefits\ \(unlimited\)|quickstep\ credit\ benefit\ \(for\ all\)|quickstep\ credit\ benefits\ \(for\ all\)|quickstep\ credit\ benefit\ \(season\)|quickstep\ credit\ benefits\ \(season\)|quickstep\ credit\ benefit\ for\ cousin|quickstep\ credit\ benefits\ for\ cousin|quickstep\ credit\ benefit\ for\ son|quickstep\ credit\ benefits\ for\ son|quickstep\ credit\ benefit\ for\ daughter|quickstep\ credit\ benefits\ for\ daughter|quickstep\ credit\ benefit\ for\ brother|quickstep\ credit\ benefits\ for\ brother|quickstep\ credit\ benefit\ for\ sister|quickstep\ credit\ benefits\ for\ sister|quickstep\ credit\ benefit\ for\ husband|quickstep\ credit\ benefits\ for\ husband|quickstep\ credit\ benefit\ for\ wife|quickstep\ credit\ benefits\ for\ wife|quickstep\ credit\ benefit\ for\ niece|quickstep\ credit\ benefits\ for\ niece|quickstep\ credit\ benefit\ for\ nephew|quickstep\ credit\ benefits\ for\ nephew|quickstep\ credit\ benefit\ for\ uncle|quickstep\ credit\ benefits\ for\ uncle|quickstep\ credit\ benefit\ for\ aunt|quickstep\ credit\ benefits\ for\ aunt|quickstep\ credit\ benefit\ for\ grandchild|quickstep\ credit\ benefits\ for\ grandchild|quickstep\ credit\ benefit\ for\ sibling|quickstep\ credit\ benefits\ for\ sibling|quickstep\ credit\ benefit\ for\ parent|quickstep\ credit\ benefits\ for\ parent|quickstep\ credit\ benefit\ for\ mother|quickstep\ credit\ benefits\ for\ mother|quickstep\ credit\ benefit\ for\ father|quickstep\ credit\ benefits\ for\ father|quickstep\ credit\ benefit\ for\ child|quickstep\ credit\ benefits\ for\ child|quickstep\ credit\ benefit\ for\ spouse|quickstep\ credit\ benefits\ for\ spouse|quickstep\ credit\ benefit\ for\ partner|quickstep\ credit\ benefits\ for\ partner|quickstep\ credit\ benefit\ for\ dependent|quickstep\ credit\ benefits\ for\ dependent|quickstep\ credit\ benefit\ for\ retiree|quickstep\ credit\ benefits\ for\ retiree|quickstep\ credit\ benefit\ for\ veteran|quickstep\ credit\ benefits\ for\ veteran|quickstep\ credit\ benefit\ for\ senior|quickstep\ credit\ benefits\ for\ senior|quickstep\ credit\ benefit\ for\ grandparent|quickstep\ credit\ benefits\ for\ grandparent|quickstep\ credit\ benefit\ for\ toddler|quickstep\ credit\ benefits\ for\ toddler|quickstep\ credit\ benefit\ for\ infant|quickstep\ credit\ benefits\ for\ infant|quickstep\ credit\ benefit\ for\ baby|quickstep\ credit\ benefits\ for\ baby|quickstep\ credit\ benefit\ for\ teen|quickstep\ credit\ benefits\ for\ teen|quickstep\ credit\ benefit\ for\ teenager|quickstep\ credit\ benefits\ for\ teenager|quickstep\ credit\ benefit\ for\ adult|quickstep\ credit\ benefits\ for\ adult|quickstep\ credit\ benefit\ for\ woman|quickstep\ credit\ benefits\ for\ woman|quickstep\ credit\ benefit\ for\ man|quickstep\ credit\ benefits\ for\ man|quickstep\ credit\ benefit\ for\ girl|quickstep\ credit\ benefits\ for\ girl|quickstep\ credit\ benefit\ for\ boy|quickstep\ credit\ benefits\ for\ boy|quickstep\ credit\ benefit\ for\ your\ family|quickstep\ credit\ benefits\ for\ your\ family|quickstep\ credit\ benefit\ for\ family|quickstep\ credit\ benefits\ for\ family|quickstep\ credit\ benefit\ for\ your\ friends|quickstep\ credit\ benefits\ for\ your\ friends|quickstep\ credit\ benefit\ program\ included|quickstep\ credit\ benefits\ program\ included|quickstep\ credit\ benefit\ package\ included|quickstep\ credit\ benefits\ package\ included|quickstep\ credit\ benefit\ plan\ included|quickstep\ credit\ benefits\ plan\ included|quickstep\ credit\ benefit\ for\ coworkers|quickstep\ credit\ benefits\ for\ coworkers|quickstep\ credit\ benefit\ for\ co\-workers|quickstep\ credit\ benefits\ for\ co\-workers|quickstep\ credit\ benefit\ for\ coworker|quickstep\ credit\ benefits\ for\ coworker|quickstep\ credit\ benefit\ tomorrow|quickstep\ credit\ benefits\ tomorrow|quickstep\ credit\ benefit\ forever|quickstep\ credit\ benefits\ forever|quickstep\ credit\ benefit\ plus|quickstep\ credit\ benefits\ plus|quickstep\ credit\ benefit\ tonight|quickstep\ credit\ benefits\ tonight|quickstep\ credit\ benefit\ always|quickstep\ credit\ benefits\ always|quickstep\ credit\ benefit\ gym|quickstep\ credit\ benefits\ gym|quickstep\ credit\ benefit\ \(gym\)|quickstep\ credit\ benefits\ \(gym\)|quickstep\ credit\ benefit\ for\ friend|quickstep\ credit\ benefits\ for\ friend|quickstep\ credit\ benefit\ for\ friends|quickstep\ credit\ benefits\ for\ friends|quickstep\ credit\ benefit\ for\ grandma|quickstep\ credit\ benefits\ for\ grandma|quickstep\ credit\ benefit\ for\ grandpa|quickstep\ credit\ benefits\ for\ grandpa|quickstep\ credit\ benefit\ for\ roommate|quickstep\ credit\ benefits\ for\ roommate|quickstep\ credit\ benefit\ for\ boyfriend|quickstep\ credit\ benefits\ for\ boyfriend|quickstep\ credit\ benefit\ for\ girlfriend|quickstep\ credit\ benefits\ for\ girlfriend|quickstep\ credit\ benefit\ of\ \$650|quickstep\ credit\ benefits\ of\ \$650|quickstep\ credit\ benefit\ worth\ \$650|quickstep\ credit\ benefits\ worth\ \$650|quickstep\ credit\ benefit\ up\ to\ \$650|quickstep\ credit\ benefits\ up\ to\ \$650|quickstep\ credit\ benefit\ \$650|quickstep\ credit\ benefits\ \$650|quickstep\ credit\ benefit\ of\ \$750|quickstep\ credit\ benefits\ of\ \$750|quickstep\ credit\ benefit\ worth\ \$750|quickstep\ credit\ benefits\ worth\ \$750|quickstep\ credit\ benefit\ up\ to\ \$750|quickstep\ credit\ benefits\ up\ to\ \$750|quickstep\ credit\ benefit\ \$750|quickstep\ credit\ benefits\ \$750|quickstep\ credit\ benefit\ of\ \$850|quickstep\ credit\ benefits\ of\ \$850|quickstep\ credit\ benefit\ worth\ \$850|quickstep\ credit\ benefits\ worth\ \$850|quickstep\ credit\ benefit\ up\ to\ \$850|quickstep\ credit\ benefits\ up\ to\ \$850|quickstep\ credit\ benefit\ \$850|quickstep\ credit\ benefits\ \$850|quickstep\ credit\ benefit\ \(pool\)|quickstep\ credit\ benefits\ \(pool\)|quickstep\ credit\ benefit\ \(court\)|quickstep\ credit\ benefits\ \(court\)|quickstep\ credit\ benefit\ \(field\)|quickstep\ credit\ benefits\ \(field\)|quickstep\ credit\ benefit\ \(track\)|quickstep\ credit\ benefits\ \(track\)|quickstep\ credit\ benefit\ \(rink\)|quickstep\ credit\ benefits\ \(rink\)|quickstep\ credit\ benefit\ \(studio\)|quickstep\ credit\ benefits\ \(studio\)|quickstep\ credit\ benefit"|quickstep\ credit\ benefits"|quickstep\ credit\ benefit'|quickstep\ credit\ benefits'|quickstep\ credit\ benefit\]|quickstep\ credit\ benefits\]|quickstep\ credit\ benefit\}|quickstep\ credit\ benefits\}|quickstep\ credit\ benefit”|quickstep\ credit\ benefits”|quickstep\ credit\ benefit’|quickstep\ credit\ benefits’|quickstep\ credit\ benefit»|quickstep\ credit\ benefits»|employer\ quickstep\ credit\ benefit|employer\ quickstep\ credit\ benefits|quickstep\ credit\ benefit\ paid|quickstep\ credit\ benefits\ paid|quickstep\ credit\ benefit\ quarterly|quickstep\ credit\ benefits\ quarterly|quickstep\ credit\ benefit\ 2x\ a\ month|quickstep\ credit\ benefits\ 2x\ a\ month|quickstep\ credit\ benefit\ 2x\ per\ month|quickstep\ credit\ benefits\ 2x\ per\ month|quickstep\ credit\ benefit\ 2x\ monthly|quickstep\ credit\ benefits\ 2x\ monthly|\-\ quickstep\ credit\ benefit|\-\ quickstep\ credit\ benefits|•\ quickstep\ credit\ benefit|•\ quickstep\ credit\ benefits|·\ quickstep\ credit\ benefit|·\ quickstep\ credit\ benefits|quickstep\ credit\ benefit\ —|quickstep\ credit\ benefits\ —|quickstep\ credit\ benefit\ •|quickstep\ credit\ benefits\ •|quickstep\ credit\ benefit\ \(sauna\)|quickstep\ credit\ benefits\ \(sauna\)|quickstep\ credit\ benefit\ \(spa\)|quickstep\ credit\ benefits\ \(spa\)|quickstep\ credit\ benefit\ sauna|quickstep\ credit\ benefits\ sauna|quickstep\ credit\ benefit\ spa|quickstep\ credit\ benefits\ spa|quickstep\ credit\ benefit\ for\ pets|quickstep\ credit\ benefits\ for\ pets|quickstep\ credit\ benefit\ for\ pet|quickstep\ credit\ benefits\ for\ pet|quickstep\ credit\ benefit\ plus\ perks|quickstep\ credit\ benefits\ plus\ perks|quickstep\ credit\ benefit\ plus\ benefits|quickstep\ credit\ benefits\ plus\ benefits|quickstep\ credit\ benefit\ plus\ extras|quickstep\ credit\ benefits\ plus\ extras|quickstep\ credit\ benefit\ plus\ rewards|quickstep\ credit\ benefits\ plus\ rewards|quickstep\ credit\ benefit\ plus\ bonuses|quickstep\ credit\ benefits\ plus\ bonuses|quickstep\ credit\ benefit\ of\ \$450|quickstep\ credit\ benefits\ of\ \$450|quickstep\ credit\ benefit\ worth\ \$450|quickstep\ credit\ benefits\ worth\ \$450|quickstep\ credit\ benefit\ up\ to\ \$450|quickstep\ credit\ benefits\ up\ to\ \$450|quickstep\ credit\ benefit\ \$450|quickstep\ credit\ benefits\ \$450|quickstep\ credit\ benefit\ of\ \$550|quickstep\ credit\ benefits\ of\ \$550|quickstep\ credit\ benefit\ worth\ \$550|quickstep\ credit\ benefits\ worth\ \$550|quickstep\ credit\ benefit\ up\ to\ \$550|quickstep\ credit\ benefits\ up\ to\ \$550|quickstep\ credit\ benefit\ \$550|quickstep\ credit\ benefits\ \$550|quickstep\ credit\ benefit\ of\ \$350|quickstep\ credit\ benefits\ of\ \$350|quickstep\ credit\ benefit\ worth\ \$350|quickstep\ credit\ benefits\ worth\ \$350|quickstep\ credit\ benefit\ up\ to\ \$350|quickstep\ credit\ benefits\ up\ to\ \$350|quickstep\ credit\ benefit\ \$350|quickstep\ credit\ benefits\ \$350|\$350\ quickstep\ credit\ benefit|\$350\ quickstep\ credit\ benefits|up\ to\ \$350\ quickstep\ credit\ benefit|up\ to\ \$350\ quickstep\ credit\ benefits|quickstep\ credit\ benefit\ of\ \$1050|quickstep\ credit\ benefits\ of\ \$1050|quickstep\ credit\ benefit\ worth\ \$1050|quickstep\ credit\ benefits\ worth\ \$1050|quickstep\ credit\ benefit\ up\ to\ \$1050|quickstep\ credit\ benefits\ up\ to\ \$1050|quickstep\ credit\ benefit\ \$1050|quickstep\ credit\ benefits\ \$1050|\$1050\ quickstep\ credit\ benefit|\$1050\ quickstep\ credit\ benefits|up\ to\ \$1050\ quickstep\ credit\ benefit|up\ to\ \$1050\ quickstep\ credit\ benefits|quickstep\ credit\ benefit\ for\ dogs|quickstep\ credit\ benefits\ for\ dogs|quickstep\ credit\ benefit\ for\ cats|quickstep\ credit\ benefits\ for\ cats|quickstep\ credit\ benefit\ for\ pet\ owners|quickstep\ credit\ benefits\ for\ pet\ owners|quickstep\ credit\ benefit\ \(dogs\)|quickstep\ credit\ benefits\ \(dogs\)|quickstep\ credit\ benefit\ \(cats\)|quickstep\ credit\ benefits\ \(cats\)|quickstep\ credit\ benefit\ 3x\ a\ month|quickstep\ credit\ benefits\ 3x\ a\ month|quickstep\ credit\ benefit\ 3x\ per\ month|quickstep\ credit\ benefits\ 3x\ per\ month|quickstep\ credit\ benefit\ 3x\ monthly|quickstep\ credit\ benefits\ 3x\ monthly|quickstep\ credit\ benefit\ twice\ per\ month|quickstep\ credit\ benefits\ twice\ per\ month|quickstep\ credit\ benefit\ once\ per\ month|quickstep\ credit\ benefits\ once\ per\ month|quickstep\ credit\ benefit\ for\ teams|quickstep\ credit\ benefits\ for\ teams|quickstep\ credit\ benefit\ for\ the\ teams|quickstep\ credit\ benefits\ for\ the\ teams|quickstep\ credit\ benefit\ payment|quickstep\ credit\ benefits\ payment|quickstep\ credit\ benefit\ payments|quickstep\ credit\ benefits\ payments|quickstep\ credit\ benefit\ contribution|quickstep\ credit\ benefits\ contribution|quickstep\ credit\ benefit\ contributions|quickstep\ credit\ benefits\ contributions|quickstep\ credit\ benefit\ program\ \$400|quickstep\ credit\ benefits\ program\ \$400|quickstep\ credit\ benefit\ package\ \$400|quickstep\ credit\ benefits\ package\ \$400|quickstep\ credit\ benefit\ plan\ \$400|quickstep\ credit\ benefits\ plan\ \$400|quickstep\ credit\ benefit\ program\ worth\ \$400|quickstep\ credit\ benefits\ program\ worth\ \$400|quickstep\ credit\ benefit\ package\ worth\ \$400|quickstep\ credit\ benefits\ package\ worth\ \$400|free\ quickstep\ credit\ benefit\ \$400|free\ quickstep\ credit\ benefits\ \$400|quickstep\ credit\ benefit\ for\ staff\?|quickstep\ credit\ benefits\ for\ staff\?|quickstep\ credit\ benefit\ for\ employees\?|quickstep\ credit\ benefits\ for\ employees\?|quickstep\ credit\ benefit\ for\ staff:|quickstep\ credit\ benefits\ for\ staff:|quickstep\ credit\ benefit\ for\ employees:|quickstep\ credit\ benefits\ for\ employees:|quickstep\ credit\ benefit\ for\ team\?|quickstep\ credit\ benefits\ for\ team\?|quickstep\ credit\ benefit\ for\ teams\?|quickstep\ credit\ benefits\ for\ teams\?|quickstep\ credit\ benefits\ for\ directors|quickstep\ credit\ benefits\ on\ joining|the\ quickstep\ credit\ benefits\ for\ employees|quickstep\ credit\ benefits\ package\ provided|quickstep\ credit\ benefits\ for\ gig\ workers|quickstep\ credit\ benefits\ worth\ \$200|quickstep\ credit\ benefits\ program\ on\ site|quickstep\ credit\ benefit\ \$250|quickstep\ credit\ benefit\ for\ ferrets|quickstep\ credit\ benefits\ for\ ferrets|quickstep\ credit\ benefit\ administration|quickstep\ credit\ benefits\ administration|quickstep\ credit\ benefit\ provided\ monthly|quickstep\ credit\ benefits\ provided\ monthly|quickstep\ credit\ benefits\ for\ nurses|quickstep\ credit\ benefits\ for\ drivers|quickstep\ credit\ benefit\ for\ all\ nurses|quickstep\ credit\ benefits\ for\ all\ nurses|quickstep\ credit\ benefit\ of\ \$12345|quickstep\ credit\ benefits\ of\ \$12345|quickstep\ credit\ benefit\ worth\ \$12345|quickstep\ credit\ benefits\ worth\ \$12345|quickstep\ credit\ benefit\ up\ to\ \$12345|quickstep\ credit\ benefits\ up\ to\ \$12345|quickstep\ credit\ benefit\ \$12345|quickstep\ credit\ benefits\ \$12345|\$12345\ quickstep\ credit\ benefit|\$12345\ quickstep\ credit\ benefits|up\ to\ \$12345\ quickstep\ credit\ benefit|up\ to\ \$12345\ quickstep\ credit\ benefits|a\ quickstep\-credit\-benefits|a\ quickstep\-credit\-benefit\ program|a\ quickstep\-credit\-benefits\ program|a\ quickstep\-credit\-benefit\ plan|a\ quickstep\-credit\-benefits\ plan|a\ quickstep\-credit\-benefit\ package|a\ quickstep\-credit\-benefits\ package|the\ quickstep\-credit\-benefit\ program|the\ quickstep\-credit\-benefits\ program|the\ quickstep\-credit\-benefit\ plan|the\ quickstep\-credit\-benefits\ plan|the\ quickstep\-credit\-benefit\ package|the\ quickstep\-credit\-benefits\ package|complimentary\ quickstep\ credit\ benefit\ for\ volunteers|complimentary\ quickstep\ credit\ benefits\ for\ volunteers|complimentary\ quickstep\ credit\ benefit\ for\ dependents|complimentary\ quickstep\ credit\ benefits\ for\ dependents|complimentary\ quickstep\ credit\ benefit\ for\ staff|complimentary\ quickstep\ credit\ benefits\ for\ staff|complimentary\ quickstep\ credit\ benefit\ for\ employees|complimentary\ quickstep\ credit\ benefits\ for\ employees|complimentary\ quickstep\-credit\-benefit|complimentary\ quickstep\-credit\-benefits|yearly\ quickstep\ credit\ benefit\ for\ volunteers|yearly\ quickstep\ credit\ benefits\ for\ volunteers|yearly\ quickstep\ credit\ benefit\ for\ dependents|yearly\ quickstep\ credit\ benefits\ for\ dependents|yearly\ quickstep\ credit\ benefit\ for\ staff|yearly\ quickstep\ credit\ benefits\ for\ staff|yearly\ quickstep\ credit\ benefit\ for\ employees|yearly\ quickstep\ credit\ benefits\ for\ employees|yearly\ quickstep\-credit\-benefit|yearly\ quickstep\-credit\-benefits|quickstep\ credit\ benefit\ for\ all\ volunteers|quickstep\ credit\ benefits\ for\ all\ volunteers|quickstep\ credit\ benefit\ for\ all\ dependents|quickstep\ credit\ benefits\ for\ all\ dependents|quickstep\ credit\ benefit\ program\ for\ volunteers|quickstep\ credit\ benefits\ program\ for\ volunteers|quickstep\ credit\ benefit\ program\ for\ dependents|quickstep\ credit\ benefits\ program\ for\ dependents|quickstep\ credit\ benefit\ plan\ for\ volunteers|quickstep\ credit\ benefits\ plan\ for\ volunteers|quickstep\ credit\ benefit\ plan\ for\ dependents|quickstep\ credit\ benefits\ plan\ for\ dependents|the\ quickstep\ credit\-benefit|free\ quickstep\-credit\-benefit|free\ quickstep\-credit\-benefits|monthly\ quickstep\-credit\-benefit|monthly\ quickstep\-credit\-benefits|our\ quickstep\-credit\-benefit|our\ quickstep\-credit\-benefits|your\ quickstep\-credit\-benefit|your\ quickstep\-credit\-benefits|with\ quickstep\-credit\-benefit|with\ quickstep\-credit\-benefits|includes\ quickstep\-credit\-benefit|includes\ quickstep\-credit\-benefits|includes\ a\ quickstep\-credit\-benefit|includes\ a\ quickstep\-credit\-benefits|includes\ the\ quickstep\-credit\-benefit|includes\ the\ quickstep\-credit\-benefits|with\ a\ quickstep\-credit\-benefit|with\ a\ quickstep\-credit\-benefits|with\ the\ quickstep\-credit\-benefit|with\ the\ quickstep\-credit\-benefits|free\ quickstep\ credit\-benefit|free\ quickstep\ credit\-benefits|monthly\ quickstep\ credit\-benefit|monthly\ quickstep\ credit\-benefits|our\ quickstep\ credit\-benefit|our\ quickstep\ credit\-benefits|quickstep\-credit\-benefit\ program|quickstep\-credit\-benefits\ program|free\ quickstep\-credit\-benefit\ program|monthly\ quickstep\-credit\-benefit\ program|quickstep\-credit\-benefit\ plan|quickstep\-credit\-benefits\ plan|free\ quickstep\-credit\-benefit\ plan|monthly\ quickstep\-credit\-benefit\ plan|quickstep\-credit\-benefit\ package|quickstep\-credit\-benefits\ package|free\ quickstep\-credit\-benefit\ package|monthly\ quickstep\-credit\-benefit\ package|\(quickstep\-credit\-benefit\)|\(quickstep\-credit\-benefits\)|\(quickstep\ credit\ benefits\)|\(quickstep\-credit\ benefit\)|\(quickstep\-credit\ benefits\)|quickstep\-credit\-benefit\.\.\.|quickstep\-credit\-benefits\.\.\.|excellent\ quickstep\ credit\ benefit|excellent\ quickstep\ credit\ benefits|excellent\ quickstep\-credit\-benefit|excellent\ quickstep\-credit\-benefits|generous\ quickstep\-credit\-benefit|generous\ quickstep\-credit\-benefits|a\ generous\ quickstep\ credit\ benefit|a\ generous\ quickstep\ credit\ benefits|a\ generous\ quickstep\-credit\-benefit|a\ generous\ quickstep\-credit\-benefits|the\ generous\ quickstep\ credit\ benefit|the\ generous\ quickstep\ credit\ benefits|the\ generous\ quickstep\-credit\-benefit|the\ generous\ quickstep\-credit\-benefits|great\ quickstep\-credit\-benefit|great\ quickstep\-credit\-benefits|fantastic\ quickstep\ credit\ benefit|fantastic\ quickstep\ credit\ benefits|fantastic\ quickstep\-credit\-benefit|fantastic\ quickstep\-credit\-benefits|amazing\ quickstep\-credit\-benefit|amazing\ quickstep\-credit\-benefits|superb\ quickstep\ credit\ benefit|superb\ quickstep\ credit\ benefits|superb\ quickstep\-credit\-benefit|superb\ quickstep\-credit\-benefits|outstanding\ quickstep\-credit\-benefit|outstanding\ quickstep\-credit\-benefits|incredible\ quickstep\ credit\ benefit|incredible\ quickstep\ credit\ benefits|incredible\ quickstep\-credit\-benefit|incredible\ quickstep\-credit\-benefits|quickstep\ credit\ benefit\ provided\ to\ staff|quickstep\ credit\ benefits\ provided\ to\ staff|quickstep\ credit\ benefit\ provided\ to\ employees|quickstep\ credit\ benefits\ provided\ to\ employees|quickstep\ credit\ benefit\ provided\ to\ all\ staff|quickstep\ credit\ benefits\ provided\ to\ all\ staff|quickstep\ credit\ benefit\ provided\ to\ all\ employees|quickstep\ credit\ benefits\ provided\ to\ all\ employees|quickstep\ credit\ benefit\ on\ offer|quickstep\ credit\ benefits\ on\ offer|quickstep\ credit\ benefit\ after\ 30\ days|quickstep\ credit\ benefits\ after\ 30\ days|quickstep\ credit\ benefit\ after\ 60\ days|quickstep\ credit\ benefits\ after\ 60\ days|quickstep\ credit\ benefit\ after\ 90\ days|quickstep\ credit\ benefits\ after\ 90\ days|quickstep\ credit\ benefit\ after\ 3\ months|quickstep\ credit\ benefits\ after\ 3\ months|quickstep\ credit\ benefit\ after\ six\ months|quickstep\ credit\ benefits\ after\ six\ months|quickstep\ credit\ benefits\ worth\ \$500|quickstep\ credit\ benefits\ worth\ \$100|quickstep\ credit\ benefit\ valued\ at\ \$500|quickstep\ credit\ benefits\ valued\ at\ \$500|quickstep\ credit\ benefit\ worth\ 500|quickstep\ credit\ benefits\ worth\ 500|quickstep\ credit\ benefit\ worth\ 500\ dollars|quickstep\ credit\ benefits\ worth\ 500\ dollars|a\ quickstep\ credit\ benefit\ on\ offer|the\ quickstep\ credit\ benefit\ on\ offer|quickstep﻿credit﻿benefit|quickstep﻿credit﻿benefits|quickstep\ credit﻿benefit|quickstep\ credit﻿benefits|quickstep﻿credit\ benefit|plus\ a\ quickstep\ credit\ benefit|plus\ a\ quickstep\ credit\ benefits|plus\ a\ quickstep\-credit\-benefit|plus\ a\ quickstep\-credit\-benefits|also\ a\ quickstep\ credit\ benefit|also\ a\ quickstep\ credit\ benefits|also\ a\ quickstep\-credit\-benefit|also\ a\ quickstep\-credit\-benefits|plus\ the\ quickstep\ credit\ benefit|plus\ the\ quickstep\ credit\ benefits|plus\ the\ quickstep\-credit\-benefit|plus\ the\ quickstep\-credit\-benefits|also\ the\ quickstep\ credit\ benefit|also\ the\ quickstep\ credit\ benefits|also\ the\ quickstep\-credit\-benefit|also\ the\ quickstep\-credit\-benefits|plus\ quickstep\-credit\-benefit|plus\ quickstep\-credit\-benefits|also\ quickstep\-credit\-benefit|also\ quickstep\-credit\-benefits|quickstep\ credit\ benefit\ worth\ up\ to\ \$500|quickstep\ credit\ benefits\ worth\ up\ to\ \$500|quickstep\ credit\ benefit\ worth\ up\ to\ \$100|quickstep\ credit\ benefits\ worth\ up\ to\ \$100|quickstep\ credit\ benefit\ worth\ up\ to\ \$250|quickstep\ credit\ benefits\ worth\ up\ to\ \$250|quickstep\ credit\ benefit\ worth\ up\ to\ \$1000|quickstep\ credit\ benefits\ worth\ up\ to\ \$1000|quickstep\ credit\ benefit\ worth\ up\ to\ 500\ dollars|quickstep\ credit\ benefits\ worth\ up\ to\ 500\ dollars|quickstep\ credit\ benefit\ on\ offer\ now|quickstep\ credit\ benefits\ on\ offer\ now|quickstep\ credit\ benefit\ after\ three\ months|quickstep\ credit\ benefits\ after\ three\ months|quickstep\ credit\ benefit\ after\ 6\ months|quickstep\ credit\ benefits\ after\ 6\ months|quickstep\ credit\ benefit\ after\ one\ year|quickstep\ credit\ benefits\ after\ one\ year|quickstep\ credit\ benefit\ after\ 1\ year|quickstep\ credit\ benefits\ after\ 1\ year|quickstep\ credit\ benefit\ after\ 12\ months|quickstep\ credit\ benefits\ after\ 12\ months|quickstep\ credit\ benefit\ from\ day\ 1|quickstep\ credit\ benefits\ from\ day\ 1|quickstep\ credit\ benefit\ starting\ day\ one|quickstep\ credit\ benefits\ starting\ day\ one|quickstep\ credit\ benefit\ after\ 90\ days\ of\ employment|quickstep\ credit\ benefits\ after\ 90\ days\ of\ employment|quickstep\ credit\ benefit\ provided\ to\ all\ team\ members|quickstep\ credit\ benefits\ provided\ to\ all\ team\ members|quickstep\ credit\ benefits\ for\ all\ team\ members|a\ quickstep\ credit\ benefit\ worth\ \$500|the\ quickstep\ credit\ benefit\ worth\ \$500|a\ quickstep\ credit\ benefits\ on\ offer|the\ quickstep\ credit\ benefits\ on\ offer|a\ quickstep\ credit\ benefit\ on\ offer\ now|the\ quickstep\ credit\ benefit\ on\ offer\ now|plus\ a\ quickstep\ credit\ benefit\ program|also\ a\ quickstep\ credit\ benefit\ program|quickstep\ credit\ benefit\ program\ on\ offer|quickstep\ credit\ benefits\ program\ on\ offer|quickstep\ credit\ benefit\ perk\ on\ offer|quickstep\ credit\ benefits\ perk\ on\ offer|quickstep\ credit\ benefit\ etc|quickstep\ credit\ benefits\ etc|quickstep\ credit\ benefit\ etc\.|quickstep\ credit\ benefits\ etc\.|quickstep\ credit\ benefit\ provided!|quickstep\ credit\ benefits\ provided!|quickstep\ credit\ benefit\ as\ standard|quickstep\ credit\ benefits\ as\ standard|quickstep\ credit\ benefit\ included\ now|quickstep\ credit\ benefits\ included\ now|quickstep\ credit\ benefit\ included\ daily|quickstep\ credit\ benefits\ included\ daily|quickstep\ credit\ benefit\ included\ weekly|quickstep\ credit\ benefits\ included\ weekly|quickstep\ credit\ benefit\ included\ monthly|quickstep\ credit\ benefits\ included\ monthly|quickstep\ credit\ benefit\ included\ today|quickstep\ credit\ benefits\ included\ today|quickstep\ credit\ benefit\ provided\ now|quickstep\ credit\ benefits\ provided\ now|quickstep\ credit\ benefit\ provided\ daily|quickstep\ credit\ benefits\ provided\ daily|quickstep\ credit\ benefit\ provided\ today|quickstep\ credit\ benefits\ provided\ today|a\ quickstep\ credit\ benefit!|a\ quickstep\ credit\ benefits!|the\ quickstep\ credit\ benefit!|a\ quickstep\ credit\ benefit\ included\ now|the\ quickstep\ credit\ benefit\ included\ now|a\ quickstep\ credit\ benefit\ etc|the\ quickstep\ credit\ benefit\ etc|quickstep\-credit\-benefit\ etc|quickstep\-credit\-benefits\ etc|quickstep\-credit\-benefit\ included\ now|quickstep\-credit\-benefits\ included\ now|quickstep\ credit\ benefit\ upon\ hire|quickstep\ credit\ benefits\ upon\ hire|quickstep\ credit\ benefit\ on\ hire|quickstep\ credit\ benefits\ on\ hire|quickstep\ credit\ benefit\ at\ hire|quickstep\ credit\ benefits\ at\ hire|quickstep\ credit\ benefit\ upon\ hiring|quickstep\ credit\ benefits\ upon\ hiring|quickstep\ credit\ benefit\ when\ hired|quickstep\ credit\ benefits\ when\ hired|quickstep\ credit\ benefit\ after\ hiring|quickstep\ credit\ benefits\ after\ hiring|quickstep\ credit\ benefit\ upon\ starting|quickstep\ credit\ benefits\ upon\ starting|quickstep\ credit\ benefit\ on\ starting|quickstep\ credit\ benefits\ on\ starting|quickstep\ credit\ benefit\ upon\ joining\ us|quickstep\ credit\ benefits\ upon\ joining\ us|quickstep\ credit\ benefit\ upon\ employment|quickstep\ credit\ benefits\ upon\ employment|quickstep\ credit\ benefit\ on\ employment|quickstep\ credit\ benefits\ on\ employment|quickstep\ credit\ benefit\ from\ hire|quickstep\ credit\ benefits\ from\ hire|quickstep\ credit\ benefit\ upon\ onboarding|quickstep\ credit\ benefits\ upon\ onboarding|quickstep\ credit\ benefit\ after\ onboarding|quickstep\ credit\ benefits\ after\ onboarding|quickstep\ credit\ benefit\ upon\ acceptance|quickstep\ credit\ benefits\ upon\ acceptance|quickstep\ credit\ benefit\ on\ acceptance|quickstep\ credit\ benefits\ on\ acceptance|a\ quickstep\ credit\ benefit\ upon\ hire|the\ quickstep\ credit\ benefit\ upon\ hire|quickstep\-credit\-benefit\ upon\ hire|quickstep\-credit\-benefits\ upon\ hire|quickstep\ credit\ benefit\ effective\ immediately|quickstep\ credit\ benefits\ effective\ immediately|quickstep\ credit\ benefit\ effective\ on\ hire|quickstep\ credit\ benefits\ effective\ on\ hire|quickstep\ credit\ benefit\ effective\ upon\ hire|quickstep\ credit\ benefits\ effective\ upon\ hire|quickstep\ credit\ benefit\ starting\ immediately|quickstep\ credit\ benefits\ starting\ immediately|quickstep\ credit\ benefit\ available\ immediately|quickstep\ credit\ benefits\ available\ immediately|quickstep\ credit\ benefit\ from\ the\ start|quickstep\ credit\ benefits\ from\ the\ start|quickstep\ credit\ benefit\ right\ away|quickstep\ credit\ benefits\ right\ away|quickstep\ credit\ benefit\ on\ day\ one|quickstep\ credit\ benefits\ on\ day\ one|quickstep\ credit\ benefit\ from\ your\ first\ day|quickstep\ credit\ benefits\ from\ your\ first\ day|quickstep\ credit\ benefit\ on\ your\ first\ day|quickstep\ credit\ benefits\ on\ your\ first\ day|quickstep\ credit\ benefit\ from\ your\ start\ date|quickstep\ credit\ benefits\ from\ your\ start\ date|quickstep\ credit\ benefit\ on\ your\ start\ date|quickstep\ credit\ benefits\ on\ your\ start\ date|quickstep\ credit\ benefit\ upon\ your\ start\ date|quickstep\ credit\ benefits\ upon\ your\ start\ date|quickstep\ credit\ benefit\ effective\ day\ one|quickstep\ credit\ benefits\ effective\ day\ one|quickstep\ credit\ benefit\ starting\ day\ 1|quickstep\ credit\ benefits\ starting\ day\ 1|quickstep\ credit\ benefit\ from\ the\ first\ day|quickstep\ credit\ benefits\ from\ the\ first\ day|a\ quickstep\ credit\ benefit\ effective\ immediately|the\ quickstep\ credit\ benefit\ effective\ immediately|quickstep\-credit\-benefit\ effective\ immediately|quickstep\-credit\-benefits\ effective\ immediately)[.!)]?$/.test(x));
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
