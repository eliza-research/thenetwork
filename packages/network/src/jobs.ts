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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kwela\ credit\ benefit|kwela\ credit\ benefit\ program|kwela\ credit\ provided\ benefit|kwela\ credit\ allowance\ benefit|kwela\ credit\ stipend\ benefit|kwela\ credit\ coverage\ benefit|kwela\ credit\ perk\ benefit\ program|kwela\ credit\ access\ benefit\ program|kwela\ credit\ benefit\ provided|employee\ kwela\ credit\ benefit|kwela\ credit\ benefit\ program\ provided|kwela\ credit\ benefits|kwela\ credit\ benefit\ included|kwela\ credit\ benefit\ package|includes\ kwela\ credit\ benefit|free\ kwela\ credit\ benefit|kwela\ credit\ benefit\-program|kwela\-credit\ benefit\-program|kwela\ credit\ benefit\ plan|kwela\ credit\ benefit\ offered|kwela\ credit\ benefits\ program|kwela\ credit\-benefit|kwela\-credit\ benefit|kwela\-credit\-benefit|kwela\ credit\-benefit\ program|kwela\ credit\ benefits\ package|employee\ kwela\ credit\ benefits|kwela\ credit\ benefits\ included|kwela\-credit\ benefits|kwela\ credit\ benefits\ plan|kwela\ credit\ benefits\ offered|includes\ kwela\ credit\ benefits|free\ kwela\ credit\ benefits|a\ kwela\ credit\ benefit|the\ kwela\ credit\ benefit|\(kwela\ credit\ benefit\)|kwela\ credit\ benefit\?|kwela\ credit\ benefit:|kwela\ credit\ benefits\ program\ provided|kwela–credit\ benefit|a\ kwela\ credit\ benefits|the\ kwela\ credit\ benefits|free\ kwela\ credit\ benefits\ program|includes\ kwela\ credit\ benefit\ program|free\ kwela\ credit\ benefit\ program|kwela\ credit\ benefit\ available|kwela\ credit\ benefits\ available|employee\ kwela\ credit\ benefits\ program|our\ kwela\ credit\ benefit|with\ kwela\ credit\ benefit|kwela\ credit–benefit|kwela\ credit\ benefit\ for\ employees|kwela\ credit\ benefits\ for\ employees|kwela\ credit\ benefit\ for\ all\ employees|kwela\ credit\ benefits\ for\ all\ employees|kwela\ credit\ benefit\ for\ staff|kwela\ credit\ benefits\ for\ staff|kwela\ credit\ benefit\ for\ all\ staff|kwela\ credit\ benefits\ for\ all\ staff|kwela—credit\ benefit|kwela\ credit—benefit|kwela—credit\ benefits|kwela\ credit—benefits|kwela–credit\ benefits|kwela\ credit–benefits|kwela\ credit\-benefits|kwela\-credit\-benefits|kwela\ credit\-benefits\ program|kwela\-credit\ benefits\ program|kwela\-credit\ benefit\ program|kwela\-credit\ benefit\ plan|kwela\-credit\ benefits\ plan|kwela\ credit\ benefit\ programs|kwela\ credit\ benefits\ programs|kwela\ credit\ benefits\-program|kwela–credit\ benefit\ program|kwela—credit\ benefit\ program|a\ kwela\ credit\ benefit\ program|the\ kwela\ credit\ benefit\ program|a\ kwela\ credit\ benefits\ program|kwela–credit–benefit|kwela–credit–benefits|kwela—credit—benefit|kwela\ credit\ benefit\ for\ team|kwela\ credit\ benefits\ for\ team|kwela\ credit\ benefit\ for\ the\ team|kwela\ credit\ benefits\ for\ the\ team|including\ kwela\ credit\ benefit|including\ kwela\ credit\ benefits|includes\ a\ kwela\ credit\ benefit|includes\ the\ kwela\ credit\ benefit|including\ a\ kwela\ credit\ benefit|including\ the\ kwela\ credit\ benefit|your\ kwela\ credit\ benefit|kwela\ credit\ benefit\ packages|kwela\ credit\ benefit\ plans|kwela\ credit\ benefits\ packages|kwela\ credit\ benefits\ plans|kwela\ credit\ benefit\ for\ everyone|kwela\ credit\ benefits\ for\ everyone|kwela\ credit\ benefit\ for\ members|kwela\ credit\ benefit\ for\ workers|kwela—credit—benefits|kwela\ credit\ benefit\ for\ team\ members|kwela\ credit\ benefits\ for\ team\ members|kwela\ credit\ benefit\ for\ colleagues|kwela\ credit\ benefits\ for\ colleagues|kwela\ credit\ benefit\ for\ teammates|kwela\ credit\ benefits\ for\ teammates|kwela\ credit\ benefits\ for\ workers|kwela\ credit\ benefit\ for\ all\ workers|kwela\ credit\ benefit\ for\ personnel|kwela\ credit\ benefits\ for\ personnel|kwela\ credit\ benefits\ for\ all\ workers|kwela\ credit\ benefit\ for\ all\ colleagues|kwela\ credit\ benefits\ for\ all\ colleagues|kwela\ credit\ benefit\ for\ all\ teammates|kwela\ credit\ benefits\ for\ all\ teammates|kwela\ credit\ benefit\ for\ all\ personnel|kwela\ credit\ benefits\ for\ all\ personnel|kwela\ credit\ benefits\ for\ all\ members|kwela\ credit\ benefit\ for\ all\ members|kwela\ credit\ benefit\ program\ for\ employees|kwela\ credit\ benefits\ program\ for\ employees|kwela\ credit\ benefit\ plan\ for\ staff|kwela\ credit\ benefits\ plan\ for\ staff|kwela\ credit\ benefit\ program\ for\ staff|kwela\ credit\ benefit\ plan\ for\ employees|kwela\ credit\ benefits\ program\ for\ staff|kwela\ credit\ benefits\ plan\ for\ employees|kwela\ credit\ benefit\ for\ our\ staff|kwela\ credit\ benefits\ for\ our\ staff|kwela\ credit\ benefit\ for\ our\ team|kwela\ credit\ benefits\ for\ our\ team|kwela\ credit\ benefit\ for\ our\ employees|employee\ kwela\ credit\ benefit\ program|employee\ kwela\ credit\ benefit\ plan|employees\ kwela\ credit\ benefit\ program|staff\ kwela\ credit\ benefit\ program|monthly\ kwela\ credit\ benefit|monthly\ kwela\ credit\ benefits|monthly\ kwela\ credit\ benefit\ program|monthly\ kwela\ credit\ benefits\ program|monthly\ kwela\ credit\ benefit\ plan|monthly\ kwela\ credit\ benefits\ plan|free\ kwela\ credit\ benefit\ plan|free\ kwela\ credit\ benefits\ plan|kwela\ credit\ benefit\ plan\ provided|kwela\ credit\ benefits\ plan\ provided|kwela\ credit\ benefit\ package\ provided|our\ kwela\ credit\ benefits|kwela\-credit\ benefit\ for\ staff|kwela\-credit\ benefits\ for\ staff|kwela\-credit\ benefit\ for\ employees|kwela\-credit\ benefit\ for\ team|kwela\-credit\ benefit\ for\ all\ employees|kwela\-credit\ benefit\ for\ all\ staff|kwela\ credit\ benefit\ for\ contractors|kwela\ credit\ benefits\ for\ contractors|kwela\ credit\ benefit\ scheme|kwela\ credit\ benefits\ scheme|a\ kwela\-credit\-benefit|a\ kwela\-credit\ benefit|a\ kwela\ credit\-benefit|the\ kwela\-credit\-benefit|the\ kwela\-credit\ benefits|the\ kwela\ credit\-benefits|the\ kwela\-credit\-benefits|kwela\-credit\ benefits\ programs|kwela\-credit\-benefits\ programs|kwela\ credit\-benefits\ programs|annual\ kwela\ credit\ benefit|annual\ kwela\ credit\ benefits|annual\ kwela\ credit\ benefit\ program|annual\ kwela\ credit\ benefit\ plan|kwela\ credit\ benefit\ for\ interns|kwela\ credit\ benefits\ for\ interns|kwela\ credit\ benefit\ program\ for\ interns|generous\ kwela\ credit\ benefit|generous\ kwela\ credit\ benefits|kwela\ credit\ benefit\ for\ you|kwela\ credit\ benefits\ for\ you|with\ a\ kwela\ credit\ benefit|with\ a\ kwela\ credit\ benefits|kwela\ credit\ benefit\ program\ for\ team|kwela\ credit\ benefits\ program\ for\ team|kwela\ credit\ benefit\ plan\ for\ team|kwela\ credit\ benefits\ plan\ for\ team|kwela\ credit\ benefit\ program\ for\ the\ team|kwela\ credit\ benefit\ plan\ for\ the\ team|kwela\ credit\ benefit\ program\ for\ our\ team|kwela\ credit\ benefit\ plan\ for\ our\ team|kwela\ credit\ benefit\ package\ for\ team|kwela\ credit\ benefits\ package\ for\ team|kwela\ credit\ benefit\ programs\ for\ team|kwela\ credit\ benefit\ plans\ for\ team|kwela\ credit\ benefit\ for\ new\ hires|kwela\ credit\ benefits\ for\ new\ hires|kwela\ credit\ benefit\ program\ for\ new\ hires|quarterly\ kwela\ credit\ benefit|quarterly\ kwela\ credit\ benefits|quarterly\ kwela\ credit\ benefit\ program|quarterly\ kwela\ credit\ benefit\ plan|kwela\ credits\ benefit|kwela\ credits\ benefits|kwela\ credit\ benefit\ monthly|kwela\ credit\ benefits\ monthly|wellness\ kwela\ credit\ benefit|kwela\ credit\ benefit\.\.\.|kwela\ credit\ benefit\ program\ for\ all\ employees|kwela\ credit\ benefit\ plan\ for\ all\ staff|kwela\ credit\ benefit\ package\ for\ employees|kwela\ credit\ benefit\ program\ for\ contractors|kwela\ credit\ benefit\ scheme\ for\ employees|kwela\ credit\ benefit\ for\ all\ team\ members|kwela\ credit\ benefit\ available\ for\ employees|kwela\ credit\ benefit\ included\ for\ staff|kwela\ credit\ benefit\ stipend|kwela\ credit\ benefit\ of\ \$100|kwela\ credit\ benefits\ program\ for\ all\ employees|kwela\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ kwela\ credit\ benefit|free\ monthly\ kwela\ credit\ benefits|monthly\ free\ kwela\ credit\ benefit|free\ weekly\ kwela\ credit\ benefit|free\ annual\ kwela\ credit\ benefit|free\ quarterly\ kwela\ credit\ benefit|weekly\ kwela\ credit\ benefit|weekly\ kwela\ credit\ benefits|daily\ kwela\ credit\ benefit|daily\ kwela\ credit\ benefits|generous\ kwela\ credit\ benefit\ program|generous\ kwela\ credit\ benefits\ program|generous\ kwela\ credit\ benefit\ plan|generous\ kwela\ credit\ benefit\ package|monthly\ kwela\ credit\ benefit\ package|monthly\ kwela\ credit\ benefits\ package|annual\ kwela\ credit\ benefit\ package|quarterly\ kwela\ credit\ benefit\ package|weekly\ kwela\ credit\ benefit\ package|monthly\ kwela\ credit\ stipend\ benefit|kwela\ credit\ benefit\ entitlement|kwela\ credit\ benefits\ entitlement|kwela\ credit\ benefit\ offer|kwela\ credit\ benefits\ offer|kwela\ credit\ benefit\ perk|kwela\ credit\ benefits\ perk|kwela\ credit\ benefit\ available\ for\ staff|kwela\ credit\ benefit\ \(included\)|kwela\ credit\ benefits\ \(included\)|free\ kwela\ credit\ benefit\ for\ staff|free\ kwela\ credit\ benefits\ for\ staff|free\ kwela\ credit\ benefit\ for\ employees|free\ kwela\ credit\ benefits\ for\ employees|free\ kwela\ credit\ benefit\ for\ team|free\ kwela\ credit\ benefit\ for\ all\ staff|free\ kwela\ credit\ benefit\ for\ our\ staff|free\ kwela\ credit\ benefit\ for\ our\ team|our\ kwela\ credit\ benefit\ program|our\ kwela\ credit\ benefits\ program|our\ kwela\ credit\ benefit\ plan|our\ kwela\ credit\ benefits\ plan|our\ kwela\ credit\ benefit\ package|our\ kwela\ credit\ benefits\ package|your\ kwela\ credit\ benefit\ program|your\ kwela\ credit\ benefit\ plan|kwela\ credit\ benefit\ for\ remote\ staff|kwela\ credit\ benefits\ for\ remote\ staff|kwela\ credit\ benefit\ for\ remote\ employees|kwela\ credit\ benefits\ for\ remote\ employees|kwela\ credit\ benefit\ for\ remote\ team|kwela\ credit\ benefit\ for\ remote\ workers|kwela\ credit\ benefit\ for\ remote\ team\ members|remote\ kwela\ credit\ benefit|remote\ kwela\ credit\ benefits|remote\ kwela\ credit\ benefit\ program|kwela\ credit\ benefit\ for\ hybrid\ staff|kwela\ credit\ benefit\ for\ hybrid\ employees|hybrid\ kwela\ credit\ benefit|kwela\ credit\ benefit\ for\ on\-site\ staff|staff\ kwela\ credit\ benefit|staff\ kwela\ credit\ benefits|kwela\ credit\ benefit\ schemes|kwela\ credit\ benefits\ schemes|kwela\ credit\ benefit\ of\ \$50|kwela\ credit\ benefits\ of\ \$50|kwela\ credit\ benefit\ of\ \$25|kwela\ credit\ benefit\ of\ \$200|monthly\ free\ kwela\ credit\ benefits|free\ monthly\ kwela\ credit\ benefit\ program|with\ kwela\ credit\ benefits|with\ the\ kwela\ credit\ benefit|with\ the\ kwela\ credit\ benefits|our\ kwela\ credit\ benefit\ for\ staff|our\ kwela\ credit\ benefits\ for\ staff|our\ kwela\ credit\ benefit\ for\ employees|our\ kwela\ credit\ benefit\ for\ team|your\ kwela\ credit\ benefit\ for\ staff|kwela\ credit\ benefits\ provided|kwela\ credit\ benefit\ provided\ for\ staff|weekly\ kwela\ credit\ benefit\ program|weekly\ kwela\ credit\ benefits\ program|weekly\ kwela\ credit\ benefit\ plan|daily\ kwela\ credit\ benefit\ program|kwela\ credit\ benefit\ for\ part\-timers|kwela\ credit\ benefits\ for\ part\-timers|kwela\ credit\ benefit\ for\ part\-time\ staff|kwela\ credit\ benefit\ for\ full\-time\ staff|complimentary\ kwela\ credit\ benefit|complimentary\ kwela\ credit\ benefits|kwela\ credit\ benefit\ for\ vendors|kwela\ credit\ benefits\ for\ vendors|kwela\ credit\ benefit\ onsite|kwela\ credit\ benefits\ onsite|kwela\ credit\ benefit\ on\-site|kwela\ credit\ benefit\ for\ seasonal\ staff|kwela\ credit\ benefits\ for\ seasonal\ staff|kwela\ credit\ benefit\ for\ temporary\ staff|kwela\ credit\ benefits\ for\ temporary\ staff|kwela\ credit\ benefit\ for\ contract\ staff|kwela\ credit\ benefits\ for\ contract\ staff|kwela\ credit\ benefits\ for\ on\-site\ staff|kwela\ credit\ benefits\ for\ on\-site\ employees|kwela\ credit\ benefits\ for\ hybrid\ staff|kwela\ credit\ benefits\ for\ hybrid\ employees|kwela\ credit\ benefit\ for\ hybrid\ team|kwela\ credit\ benefits\ for\ hybrid\ team|kwela\ credit\ benefits\ for\ remote\ workers|kwela\ credit\ benefit\ for\ on\-site\ team|kwela\ credit\ benefits\ for\ on\-site\ team|kwela\ credit\ benefit\ for\ on\-site\ workers|kwela\ credit\ benefits\ for\ on\-site\ workers|kwela\ credit\ benefit\ included\ for\ everyone|kwela\ credit\ benefits\ included\ for\ everyone|kwela\ credit\ benefit\ \(free\)|kwela\ credit\ benefits\ \(free\)|kwela\ credit\ benefit\ for\ seasonal\ employees|kwela\ credit\ benefit\ for\ temporary\ employees|seasonal\ kwela\ credit\ benefit|temporary\ kwela\ credit\ benefit|kwela\ credit\ benefit\ for\ seasonal\ workers|kwela\ credit\ benefits\ for\ seasonal\ workers|kwela\ credit\ benefit\ for\ contract\ workers|kwela\ credit\ benefits\ for\ contract\ workers|kwela\ credit\ benefit\ for\ hybrid\ workers|kwela\ credit\ benefits\ for\ hybrid\ workers|kwela\ credit\ benefit\ options|kwela\ credit\ benefits\ options|kwela\ credit\ benefit\ option|kwela\ credit\ benefit\ for\ volunteers|kwela\ credit\ benefits\ for\ volunteers|kwela\ credit\ benefits\?|kwela\ credit\ benefits:|kwela\ credit\ benefits\.|kwela\ credit\ benefits!|kwela\ credit\ benefits\)|kwela\ credit\ benefit\ included\ for\ all|employees\ kwela\ credit\ benefit|employees\ kwela\ credit\ benefits|a\ kwela\ credit\ benefit\ for\ employees|a\ kwela\ credit\ benefit\ for\ staff|the\ kwela\ credit\ benefit\ for\ employees|the\ kwela\ credit\ benefit\ for\ staff|kwela\ credit\ benefit\ for\ the\ whole\ team|kwela\ credit\ benefits\ for\ the\ whole\ team|kwela\ credit\ benefit\ for\ everybody|kwela\ credit\ benefits\ for\ everybody|paid\ kwela\ credit\ benefit|paid\ kwela\ credit\ benefits|kwela\ credit\ benefit\ reimbursement|kwela\ credit\ benefits\ reimbursement|kwela\ credit\ benefit\ for\ new\ staff|kwela\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ kwela\ credit\ benefit|includes\ generous\ kwela\ credit\ benefit|kwela\ credit\ benefit\ for\ new\ employees|kwela\ credit\ benefits\ for\ new\ employees|kwela\ credit\ benefit\ for\ all|kwela\ credit\ benefits\ for\ all|kwela\ credit\ benefit\ for\ the\ staff|kwela\ credit\ benefits\ for\ the\ staff|kwela\ credit\ benefit\ for\ the\ employees|kwela\ credit\ benefits\ for\ the\ employees|kwela\ credit\ benefit\ for\ people|kwela\ credit\ benefits\ for\ people|kwela\ credit\ benefit\ for\ the\ office|kwela\ credit\ benefits\ for\ the\ office|offers\ kwela\ credit\ benefit|offers\ kwela\ credit\ benefits|kwela\ credit\ benefit\ at\ no\ cost|kwela\ credit\ benefits\ at\ no\ cost|kwela\ credit\ benefit\ annually|kwela\ credit\ benefits\ annually|kwela\ credit\ benefit\ yearly|kwela\ credit\ benefits\ yearly|kwela\ credit\ benefit\ for\ staff\ members|kwela\ credit\ benefits\ for\ staff\ members|kwela\ credit\ benefit\ of\ \$75|kwela\ credit\ benefit\ of\ \$150|kwela\ credit\ benefit\ of\ \$1000|yearly\ kwela\ credit\ benefit|yearly\ kwela\ credit\ benefits|we\ offer\ a\ kwela\ credit\ benefit|we\ offer\ kwela\ credit\ benefit|kwela\ credit\ benefit\ applies|kwela\ credit\ benefits\ apply|kwela\ credit\ benefit\ eligibility|kwela\ credit\ benefits\ eligibility|kwela\ credit\ benefit\ for\ freelancers|kwela\ credit\ benefits\ for\ freelancers|kwela\ credit\ benefit\ for\ gig\ workers|kwela\ credit\ benefit\ for\ shift\ workers|kwela\ credit\ benefit\ for\ night\ staff|kwela\ credit\ benefit\ for\ weekend\ staff|kwela\ credit\ benefit\ for\ hourly\ staff|kwela\ credit\ benefit\ for\ managers|kwela\ credit\ benefit\ for\ directors|kwela\ credit\ benefit\ for\ drivers|kwela\ credit\ benefit\ for\ nurses|kwela\ credit\ benefit\ for\ trainees|kwela\ credit\ benefit\ for\ part\-time\ workers|kwela\ credit\ benefits\ for\ part\-time\ workers|kwela\ credit\ benefit\ for\ full\-time\ workers|kwela\ credit\ benefits\ for\ full\-time\ workers|kwela\ credit\ benefit\ for\ our\ contractors|kwela\ credit\ benefits\ for\ our\ contractors|kwela\ credit\ benefit\ of\ \$250|kwela\ credit\ benefit\ of\ \$300|kwela\ credit\ benefit\ worth\ \$100|kwela\ credit\ benefit\ worth\ \$500|kwela\ credit\ benefit\ up\ to\ \$100|kwela\ credit\ benefits\ up\ to\ \$100|kwela\ credit\ benefit\ \(monthly\)|kwela\ credit\ benefits\ \(monthly\)|kwela\ credit\ benefit\ \(remote\)|kwela\ credit\ benefit\ \(for\ employees\)|kwela\ credit\ benefit\ subsidy|kwela\ credit\ benefit\ discount|kwela\ credit\ benefit\ voucher|subsidized\ kwela\ credit\ benefit|subsidized\ kwela\ credit\ benefits|company\ kwela\ credit\ benefit|company\ kwela\ credit\ benefits|kwela\ credit\ benefit\ –\ program|kwela\ credit\ benefit\ –\ included|kwela\ credit\ benefit!!|kwela\ credit\ benefits!!|kwela\ credit\ benefit!\?|kwela\ credit\ benefit\ for\ students|kwela\ credit\ benefits\ for\ students|kwela\ credit\ benefit\ for\ learners|kwela\ credit\ benefits\ for\ learners|kwela\ credit\ benefit\ for\ pupils|kwela\ credit\ benefit\ for\ teachers|kwela\ credit\ benefit\ for\ parents|kwela\ credit\ benefit\ for\ graduates|kwela\ credit\ benefit\ for\ alumni|kwela\ credit\ benefit\ for\ a\ student|student\ kwela\ credit\ benefit|student\ kwela\ credit\ benefits|kwela\ credit\ benefit\ credit|kwela\ credit\ benefits\ credit|kwela\ credit\ benefit\ credits|kwela\ credit\ benefit\ worth\ \$250|kwela\ credit\ benefits\ worth\ \$250|kwela\ credit\ benefit\ worth\ \$50|kwela\ credit\ benefit\ worth\ \$200|kwela\ credit\ benefit\ worth\ \$75|kwela\ credit\ benefit\ worth\ \$150|kwela\ credit\ benefit\ of\ \$500|kwela\ credit\ benefits\ of\ \$500|kwela\ credit\ benefit\ up\ to\ \$250|kwela\ credit\ benefits\ up\ to\ \$250|kwela\ credit\ benefit\ allowance|kwela\ credit\ benefits\ allowance|kwela\ credit\ benefit\ cashback|kwela\ credit\ benefit\ rebate|kwela\ credit\ benefit\ refund|kwela\ credit\ benefit\-programs|kwela\ credit\ benefits\-programs|kwela\ credit\ benefit\-plans|kwela\ credit\ benefit\-packages|kwela\ credit\ benefit–program|kwela\ credit\ benefit–programs|kwela\ credit\ benefit–plan|kwela\ credit\ benefit–plans|kwela\ credit\ benefit–package|kwela\ credit\ benefit–packages|kwela\ credit\ benefits–program|kwela\ credit\ benefits–programs|kwela\ credit\ benefit—program|kwela\ credit\ benefit—programs|kwela\ credit\ benefit—plan|kwela\ credit\ benefit—package|kwela\ credit\ benefit\ \(staff\)|kwela\ credit\ benefits\ \(staff\)|kwela\ credit\ benefit\ \(employees\)|kwela\ credit\ benefit\ \(team\)|kwela\ credit\ benefit\ \(all\ staff\)|kwela\ credit\ benefit\ \(everyone\)|kwela\ credit\ benefit\ \(for\ staff\)|no\ kwela\ credit\ benefit|no\ kwela\ credit\ benefits|kwela\ credit\ benefit\ policy|kwela\ credit\ benefits\ policy|kwela\ credit\ benefit\ policies|kwela\ credit\ benefits–plan|kwela\ credit\ benefits–plans|kwela\ credit\ benefits–package|kwela\ credit\ benefits–packages|kwela\ credit\ benefits—program|kwela\ credit\ benefits—programs|kwela\ credit\ benefits—plan|kwela\ credit\ benefits—plans|kwela\ credit\ benefits—package|kwela\ credit\ benefits—packages|kwela\ credit\ benefit—plans|kwela\ credit\ benefit—packages|kwela\ credit\ benefit\-perk|kwela\ credit\ benefit\-perks|kwela\ credit\ benefits\-perk|kwela\ credit\ benefit\-scheme|kwela\ credit\ benefit\-schemes|kwela\ credit\ benefit\-option|kwela\ credit\ benefit\-options|kwela\ credit\ benefit\-policy|kwela\ credit\ benefit\-policies|kwela\ credit\ benefit\-entitlement|kwela\ credit\ benefit\-reimbursement|kwela\ credit\ benefit\-stipend|kwela\ credit\ benefit\-allowance|a\ kwela\ credit\ benefit\ plan|a\ kwela\ credit\ benefit\ plans|a\ kwela\ credit\ benefit\ package|a\ kwela\ credit\ benefit\ packages|a\ kwela\ credit\ benefits\ plan|a\ kwela\ credit\ benefits\ package|a\ kwela\ credit\ benefit\ perk|a\ kwela\ credit\ benefit\ scheme|a\ kwela\ credit\ benefit\ policy|the\ kwela\ credit\ benefit\ plan|the\ kwela\ credit\ benefit\ package|the\ kwela\ credit\ benefits\ plan|the\ kwela\ credit\ benefits\ package|the\ kwela\ credit\ benefit\ perk|the\ kwela\ credit\ benefit\ scheme|kwela\ credit\ benefit\ today|kwela\ credit\ benefits\ today|kwela\ credit\ benefit\ now|kwela\ credit\ benefits\ now|kwela\ credit\ benefit\ plan\ today|kwela\ credit\ benefit\ program\ today|kwela\ credit\ benefit\ of\ \$400|kwela\ credit\ benefits\ of\ \$400|kwela\ credit\ benefit\ worth\ \$400|kwela\ credit\ benefits\ worth\ \$400|kwela\ credit\ benefit\ up\ to\ \$400|kwela\ credit\ benefits\ up\ to\ \$400|kwela\ credit\ benefit\ of\ \$600|kwela\ credit\ benefits\ of\ \$600|kwela\ credit\ benefit\ worth\ \$600|kwela\ credit\ benefits\ worth\ \$600|kwela\ credit\ benefit\ up\ to\ \$600|kwela\ credit\ benefits\ up\ to\ \$600|kwela\ credit\ benefit\ of\ \$800|kwela\ credit\ benefits\ of\ \$800|kwela\ credit\ benefit\ worth\ \$800|kwela\ credit\ benefits\ worth\ \$800|kwela\ credit\ benefit\ up\ to\ \$800|kwela\ credit\ benefits\ up\ to\ \$800|kwela\ credit\ benefit\ for\ dads|kwela\ credit\ benefits\ for\ dads|kwela\ credit\ benefit\ for\ fathers|kwela\ credit\ benefits\ for\ fathers|kwela\ credit\ benefits\ for\ parents|kwela\ credit\ benefit\ for\ crew|kwela\ credit\ benefits\ for\ crew|kwela\ credit\ benefit\ for\ aides|kwela\ credit\ benefits\ for\ aides|kwela\ credit\ benefit\ for\ temps|kwela\ credit\ benefits\ for\ temps|kwela\ credit\ benefit\ for\ helpers|kwela\ credit\ benefits\ for\ helpers|kwela\ credit\ benefit\ for\ apprentices|kwela\ credit\ benefits\ for\ apprentices|kwela\ credit\ benefit\ for\ applicants|kwela\ credit\ benefits\ for\ applicants|kwela\ credit\ benefit\ for\ candidates|kwela\ credit\ benefits\ for\ candidates|kwela\ credit\ benefit\ for\ executives|kwela\ credit\ benefits\ for\ executives|kwela\ credit\ benefit\ bonus|kwela\ credit\ benefits\ bonus|kwela\ credit\ benefit\ grant|kwela\ credit\ benefits\ grant|kwela\ credit\ benefit\ points|kwela\ credit\ benefits\ points|kwela\ credit\ benefit\ reward|kwela\ credit\ benefits\ reward|kwela\ credit\ benefit\ coverage|kwela\ credit\ benefits\ coverage|kwela\ credit\ benefit\ fund|kwela\ credit\ benefits\ fund|kwela\ credit\ benefit\ support|kwela\ credit\ benefits\ support|additional\ kwela\ credit\ benefit|additional\ kwela\ credit\ benefits|extra\ kwela\ credit\ benefit|extra\ kwela\ credit\ benefits|kwela\ credit\ benefit\ \$400|kwela\ credit\ benefits\ \$400|kwela\ credit\ benefit\ \$600|kwela\ credit\ benefits\ \$600|kwela\ credit\ benefit\ \$800|kwela\ credit\ benefits\ \$800|kwela\ credit\ benefit\ \$900|kwela\ credit\ benefits\ \$900|kwela\ credit\ benefit\ of\ \$900|kwela\ credit\ benefits\ of\ \$900|kwela\ credit\ benefit\ worth\ \$900|kwela\ credit\ benefits\ worth\ \$900|kwela\ credit\ benefit\ up\ to\ \$900|kwela\ credit\ benefits\ up\ to\ \$900|kwela\ credit\ benefit\ for\ moms|kwela\ credit\ benefits\ for\ moms|kwela\ credit\ benefit\ for\ mothers|kwela\ credit\ benefits\ for\ mothers|kwela\ credit\ benefit\ for\ kids|kwela\ credit\ benefits\ for\ kids|kwela\ credit\ benefit\ for\ children|kwela\ credit\ benefits\ for\ children|kwela\ credit\ benefit\ for\ seniors|kwela\ credit\ benefits\ for\ seniors|kwela\ credit\ benefit\ for\ retirees|kwela\ credit\ benefits\ for\ retirees|kwela\ credit\ benefit\ for\ veterans|kwela\ credit\ benefits\ for\ veterans|kwela\ credit\ benefit\ for\ spouses|kwela\ credit\ benefits\ for\ spouses|kwela\ credit\ benefit\ for\ partners|kwela\ credit\ benefits\ for\ partners|kwela\ credit\ benefit\ for\ families|kwela\ credit\ benefits\ for\ families|kwela\ credit\ benefit\ for\ dependents|kwela\ credit\ benefits\ for\ dependents|kwela\ credit\ benefit\ card|kwela\ credit\ benefits\ card|kwela\ credit\ benefit\ pass|kwela\ credit\ benefits\ pass|kwela\ credit\ benefit\ access|kwela\ credit\ benefits\ access|kwela\ credit\ benefit\ entry|kwela\ credit\ benefits\ entry|kwela\ credit\ benefit\ \$1000|kwela\ credit\ benefits\ \$1000|kwela\ credit\ benefit\ worth\ \$1000|kwela\ credit\ benefits\ worth\ \$1000|kwela\ credit\ benefit\ up\ to\ \$1000|kwela\ credit\ benefits\ up\ to\ \$1000|kwela\ credit\ benefit\ \$125|kwela\ credit\ benefits\ \$125|kwela\ credit\ benefit\ \$175|kwela\ credit\ benefits\ \$175|kwela\ credit\ benefit\ for\ grandparents|kwela\ credit\ benefits\ for\ grandparents|kwela\ credit\ benefit\ for\ toddlers|kwela\ credit\ benefits\ for\ toddlers|kwela\ credit\ benefit\ for\ infants|kwela\ credit\ benefits\ for\ infants|kwela\ credit\ benefit\ for\ babies|kwela\ credit\ benefits\ for\ babies|kwela\ credit\ benefit\ for\ teens|kwela\ credit\ benefits\ for\ teens|kwela\ credit\ benefit\ for\ teenagers|kwela\ credit\ benefits\ for\ teenagers|kwela\ credit\ benefit\ for\ adults|kwela\ credit\ benefits\ for\ adults|kwela\ credit\ benefit\ for\ women|kwela\ credit\ benefits\ for\ women|kwela\ credit\ benefit\ for\ men|kwela\ credit\ benefits\ for\ men|kwela\ credit\ benefit\ for\ girls|kwela\ credit\ benefits\ for\ girls|kwela\ credit\ benefit\ for\ boys|kwela\ credit\ benefits\ for\ boys|kwela\ credit\ benefit\ ticket|kwela\ credit\ benefits\ ticket|kwela\ credit\ benefits\ voucher|kwela\ credit\ benefit\ membership|kwela\ credit\ benefits\ membership|kwela\ credit\ benefit\ subscription|kwela\ credit\ benefits\ subscription|kwela\ credit\ benefit\ \$1500|kwela\ credit\ benefits\ \$1500|kwela\ credit\ benefit\ worth\ \$1500|kwela\ credit\ benefits\ worth\ \$1500|kwela\ credit\ benefit\ up\ to\ \$1500|kwela\ credit\ benefits\ up\ to\ \$1500|kwela\ credit\ benefit\ \$225|kwela\ credit\ benefits\ \$225|kwela\ credit\ benefit\ \$275|kwela\ credit\ benefits\ \$275|kwela\ credit\ benefit\ is\ included|kwela\ credit\ benefits\ are\ included|kwela\ credit\ benefit\ is\ provided|kwela\ credit\ benefits\ are\ provided|kwela\ credit\ benefit\ \-\ included|kwela\ credit\ benefits\ \-\ included|kwela\ credit\ benefit\ \-\ provided|kwela\ credit\ benefits\ \-\ provided|a\ monthly\ kwela\ credit\ benefit|a\ monthly\ kwela\ credit\ benefits|the\ monthly\ kwela\ credit\ benefit|kwela\ credit\ benefit\ per\ month|kwela\ credit\ benefits\ per\ month|kwela\ credit\ benefit\ per\ year|kwela\ credit\ benefits\ per\ year|kwela\ credit\ benefit\ \(worth\ \$100\)|kwela\ credit\ benefits\ \(worth\ \$100\)|kwela\ credit\ benefit\ \&\ more|kwela\ credit\ benefits\ \&\ more|kwela\ credit\ benefit\ from\ day\ one|kwela\ credit\ benefits\ from\ day\ one|kwela\ credit\ benefit\ for\ every\ employee|kwela\ credit\ benefits\ for\ every\ employee|kwela\ credit\ benefit\ for\ each\ employee|kwela\ credit\ benefits\ for\ each\ employee|kwela\ credit\ benefit\ for\ every\ worker|kwela\ credit\ benefits\ for\ every\ worker|kwela\ credit\ benefit\ for\ each\ worker|kwela\ credit\ benefits\ for\ each\ worker|kwela\ credit\ benefit\ for\ employee|kwela\ credit\ benefits\ for\ employee|kwela\ credit\ benefit\ for\ worker|kwela\ credit\ benefits\ for\ worker|kwela\ credit\ benefit\ for\ all\ the\ staff|kwela\ credit\ benefits\ for\ all\ the\ staff|kwela\ credit\ benefit\ for\ all\ the\ employees|kwela\ credit\ benefits\ for\ all\ the\ employees|kwela\ credit\ benefit\ perks|kwela\ credit\ benefits\ perks|kwela\ credit\ benefit\ weekly|kwela\ credit\ benefits\ weekly|kwela\ credit\ benefit\ \$700|kwela\ credit\ benefits\ \$700|kwela\ credit\ benefit\ \$500|kwela\ credit\ benefits\ \$500|kwela\ credit\ benefit\ worth\ \$950|kwela\ credit\ benefits\ worth\ \$950|kwela\ credit\ benefit\ worth\ \$700|kwela\ credit\ benefits\ worth\ \$700|kwela\ credit\ benefit\ up\ to\ \$700|kwela\ credit\ benefits\ up\ to\ \$700|kwela\ credit\ benefit\ for\ sons|kwela\ credit\ benefits\ for\ sons|kwela\ credit\ benefit\ for\ daughters|kwela\ credit\ benefits\ for\ daughters|kwela\ credit\ benefit\ for\ siblings|kwela\ credit\ benefits\ for\ siblings|kwela\ credit\ benefit\ for\ brothers|kwela\ credit\ benefits\ for\ brothers|kwela\ credit\ benefit\ for\ sisters|kwela\ credit\ benefits\ for\ sisters|kwela\ credit\ benefit\ for\ husbands|kwela\ credit\ benefits\ for\ husbands|kwela\ credit\ benefit\ for\ wives|kwela\ credit\ benefits\ for\ wives|kwela\ credit\ benefit\ for\ grandchildren|kwela\ credit\ benefits\ for\ grandchildren|kwela\ credit\ benefit\ for\ nieces|kwela\ credit\ benefits\ for\ nieces|kwela\ credit\ benefit\ for\ nephews|kwela\ credit\ benefits\ for\ nephews|kwela\ credit\ benefit\ for\ uncles|kwela\ credit\ benefits\ for\ uncles|kwela\ credit\ benefit\ for\ aunts|kwela\ credit\ benefits\ for\ aunts|kwela\ credit\ benefit\ for\ cousins|kwela\ credit\ benefits\ for\ cousins|kwela\ credit\ benefit\ wallet|kwela\ credit\ benefits\ wallet|kwela\ credit\ benefit\ gift|kwela\ credit\ benefits\ gift|kwela\ credit\ benefit\ coupon|kwela\ credit\ benefits\ coupon|kwela\ credit\ benefit\ deal|kwela\ credit\ benefits\ deal|kwela\ credit\ benefit\ credit\ card|kwela\ credit\ benefits\ credit\ card|kwela\ credit\ benefit\ gift\ card|kwela\ credit\ benefits\ gift\ card|kwela\ credit\ benefit\ \$2000|kwela\ credit\ benefits\ \$2000|kwela\ credit\ benefit\ worth\ \$2000|kwela\ credit\ benefits\ worth\ \$2000|kwela\ credit\ benefit\ up\ to\ \$2000|kwela\ credit\ benefits\ up\ to\ \$2000|kwela\ credit\ benefit\ \$325|kwela\ credit\ benefits\ \$325|kwela\ credit\ benefit\ \$375|kwela\ credit\ benefits\ \$375|kwela\ credit\ benefit…|kwela\ credit\ benefits…|kwela\ credit\ benefit\ …|kwela\ credit\ benefits\ …|kwela\ credit\ benefit\-|kwela\ credit\ benefits\-|kwela\ credit\ benefit\ \-|kwela\ credit\ benefits\ \-|kwela\ credit\ benefit–|kwela\ credit\ benefits–|kwela\ credit\ benefit—|kwela\ credit\ benefits—|kwela\ credit\ benefit\ wallet\ for\ employees|kwela\ credit\ benefits\ wallet\ for\ employees|kwela\ credit\ benefit\ wallet\ for\ staff|kwela\ credit\ benefits\ wallet\ for\ staff|kwela\ credit\ benefit\ for\ in\-laws|kwela\ credit\ benefits\ for\ in\-laws|kwela\ credit\ benefit\ for\ stepchildren|kwela\ credit\ benefits\ for\ stepchildren|kwela\ credit\ benefit\ for\ stepkids|kwela\ credit\ benefits\ for\ stepkids|kwela\ credit\ benefit\ for\ foster\ children|kwela\ credit\ benefits\ for\ foster\ children|kwela\ credit\ benefit\ for\ adopted\ children|kwela\ credit\ benefits\ for\ adopted\ children|kwela\ credit\ benefit\ for\ godchildren|kwela\ credit\ benefits\ for\ godchildren|kwela\ credit\ benefit\ for\ grandsons|kwela\ credit\ benefits\ for\ grandsons|kwela\ credit\ benefit\ for\ granddaughters|kwela\ credit\ benefits\ for\ granddaughters|kwela\ credit\ benefit\ for\ great\-grandchildren|kwela\ credit\ benefits\ for\ great\-grandchildren|kwela\ credit\ benefit\ for\ parents\-in\-law|kwela\ credit\ benefits\ for\ parents\-in\-law|kwela\ credit\ benefit\ for\ mothers\-in\-law|kwela\ credit\ benefits\ for\ mothers\-in\-law|kwela\ credit\ benefit\ for\ fathers\-in\-law|kwela\ credit\ benefits\ for\ fathers\-in\-law|kwela\ credit\ benefit\ for\ sisters\-in\-law|kwela\ credit\ benefits\ for\ sisters\-in\-law|kwela\ credit\ benefit\ for\ brothers\-in\-law|kwela\ credit\ benefits\ for\ brothers\-in\-law|kwela\ credit\ benefit\ check|kwela\ credit\ benefits\ check|kwela\ credit\ benefit\ payout|kwela\ credit\ benefits\ payout|kwela\ credit\ benefit\ app|kwela\ credit\ benefits\ app|kwela\ credit\ benefit\ portal|kwela\ credit\ benefits\ portal|kwela\ credit\ benefit\ account|kwela\ credit\ benefits\ account|kwela\ credit\ benefit\ balance|kwela\ credit\ benefits\ balance|kwela\ credit\ benefit\ \$2500|kwela\ credit\ benefits\ \$2500|kwela\ credit\ benefit\ worth\ \$2500|kwela\ credit\ benefits\ worth\ \$2500|kwela\ credit\ benefit\ up\ to\ \$2500|kwela\ credit\ benefits\ up\ to\ \$2500|kwela\ credit\ benefit\ \$100|kwela\ credit\ benefits\ \$100|kwela\ credit\ benefit\ \$425|kwela\ credit\ benefits\ \$425|kwela\ credit\ benefit\ \$475|kwela\ credit\ benefits\ \$475|kwela\ credit\ benefit\ each\ month|kwela\ credit\ benefits\ each\ month|kwela\ credit\ benefit\ every\ month|kwela\ credit\ benefits\ every\ month|kwela\ credit\ benefit\ each\ year|kwela\ credit\ benefits\ each\ year|kwela\ credit\ benefit\ every\ year|kwela\ credit\ benefits\ every\ year|kwela\ credit\ benefit\ each\ week|kwela\ credit\ benefits\ each\ week|kwela\ credit\ benefit\ every\ week|kwela\ credit\ benefits\ every\ week|kwela\ credit\ benefit\ each\ day|kwela\ credit\ benefits\ each\ day|kwela\ credit\ benefit\ every\ day|kwela\ credit\ benefits\ every\ day|kwela\ credit\ benefit\ per\ week|kwela\ credit\ benefits\ per\ week|kwela\ credit\ benefit\ per\ day|kwela\ credit\ benefits\ per\ day|kwela\ credit\ benefit;|kwela\ credit\ benefits;|kwela\ credit\ benefit,|kwela\ credit\ benefits,|kwela\ credit\ benefit\ check\ for\ employees|kwela\ credit\ benefits\ check\ for\ employees|kwela\ credit\ benefit\ account\ for\ staff|kwela\ credit\ benefits\ account\ for\ staff|free\ kwela\ credit\ benefits\ for\ all\ staff|free\ kwela\ credit\ benefit\ for\ all\ employees|free\ kwela\ credit\ benefits\ for\ all\ employees|free\ kwela\ credit\ benefits\ for\ team|free\ kwela\ credit\ benefit\ for\ volunteers|free\ kwela\ credit\ benefits\ for\ volunteers|free\ kwela\ credit\ benefit\ for\ workers|free\ kwela\ credit\ benefits\ for\ workers|free\ kwela\ credit\ benefit\ for\ everyone|free\ kwela\ credit\ benefits\ for\ everyone|free\ kwela\ credit\ benefit\ for\ team\ members|free\ kwela\ credit\ benefits\ for\ team\ members|free\ kwela\ credit\ benefit\ for\ colleagues|free\ kwela\ credit\ benefits\ for\ colleagues|includes\ kwela\ credit\ benefit\ for\ staff|includes\ kwela\ credit\ benefits\ for\ staff|includes\ kwela\ credit\ benefit\ for\ employees|includes\ kwela\ credit\ benefits\ for\ employees|includes\ kwela\ credit\ benefit\ for\ all\ staff|includes\ kwela\ credit\ benefits\ for\ all\ staff|includes\ kwela\ credit\ benefit\ for\ all\ employees|includes\ kwela\ credit\ benefits\ for\ all\ employees|includes\ kwela\ credit\ benefit\ for\ team|includes\ kwela\ credit\ benefits\ for\ team|includes\ kwela\ credit\ benefit\ for\ volunteers|includes\ kwela\ credit\ benefits\ for\ volunteers|includes\ kwela\ credit\ benefit\ for\ workers|includes\ kwela\ credit\ benefits\ for\ workers|includes\ kwela\ credit\ benefit\ for\ everyone|includes\ kwela\ credit\ benefits\ for\ everyone|includes\ kwela\ credit\ benefit\ for\ team\ members|includes\ kwela\ credit\ benefits\ for\ team\ members|includes\ kwela\ credit\ benefit\ for\ colleagues|includes\ kwela\ credit\ benefits\ for\ colleagues|with\ kwela\ credit\ benefit\ for\ staff|with\ kwela\ credit\ benefits\ for\ staff|with\ kwela\ credit\ benefit\ for\ employees|with\ kwela\ credit\ benefits\ for\ employees|with\ kwela\ credit\ benefit\ for\ all\ staff|with\ kwela\ credit\ benefits\ for\ all\ staff|with\ kwela\ credit\ benefit\ for\ all\ employees|with\ kwela\ credit\ benefits\ for\ all\ employees|with\ kwela\ credit\ benefit\ for\ team|with\ kwela\ credit\ benefits\ for\ team|with\ kwela\ credit\ benefit\ for\ volunteers|with\ kwela\ credit\ benefits\ for\ volunteers|with\ kwela\ credit\ benefit\ for\ workers|with\ kwela\ credit\ benefits\ for\ workers|with\ kwela\ credit\ benefit\ for\ everyone|with\ kwela\ credit\ benefits\ for\ everyone|with\ kwela\ credit\ benefit\ for\ team\ members|with\ kwela\ credit\ benefits\ for\ team\ members|with\ kwela\ credit\ benefit\ for\ colleagues|with\ kwela\ credit\ benefits\ for\ colleagues|our\ kwela\ credit\ benefits\ for\ employees|our\ kwela\ credit\ benefit\ for\ all\ staff|our\ kwela\ credit\ benefits\ for\ all\ staff|our\ kwela\ credit\ benefit\ for\ all\ employees|our\ kwela\ credit\ benefits\ for\ all\ employees|our\ kwela\ credit\ benefits\ for\ team|our\ kwela\ credit\ benefit\ for\ volunteers|our\ kwela\ credit\ benefits\ for\ volunteers|our\ kwela\ credit\ benefit\ for\ workers|our\ kwela\ credit\ benefits\ for\ workers|our\ kwela\ credit\ benefit\ for\ everyone|our\ kwela\ credit\ benefits\ for\ everyone|our\ kwela\ credit\ benefit\ for\ team\ members|our\ kwela\ credit\ benefits\ for\ team\ members|our\ kwela\ credit\ benefit\ for\ colleagues|our\ kwela\ credit\ benefits\ for\ colleagues|your\ kwela\ credit\ benefits\ for\ staff|your\ kwela\ credit\ benefit\ for\ employees|your\ kwela\ credit\ benefits\ for\ employees|your\ kwela\ credit\ benefit\ for\ all\ staff|your\ kwela\ credit\ benefits\ for\ all\ staff|your\ kwela\ credit\ benefit\ for\ all\ employees|your\ kwela\ credit\ benefits\ for\ all\ employees|your\ kwela\ credit\ benefit\ for\ team|your\ kwela\ credit\ benefits\ for\ team|your\ kwela\ credit\ benefit\ for\ volunteers|your\ kwela\ credit\ benefits\ for\ volunteers|your\ kwela\ credit\ benefit\ for\ workers|your\ kwela\ credit\ benefits\ for\ workers|your\ kwela\ credit\ benefit\ for\ everyone|your\ kwela\ credit\ benefits\ for\ everyone|your\ kwela\ credit\ benefit\ for\ team\ members|your\ kwela\ credit\ benefits\ for\ team\ members|your\ kwela\ credit\ benefit\ for\ colleagues|your\ kwela\ credit\ benefits\ for\ colleagues|kwela\ credit\ benefit\ for\ widows|kwela\ credit\ benefits\ for\ widows|kwela\ credit\ benefit\ for\ widowers|kwela\ credit\ benefits\ for\ widowers|kwela\ credit\ benefit\ for\ orphans|kwela\ credit\ benefits\ for\ orphans|kwela\ credit\ benefit\ for\ foster\ parents|kwela\ credit\ benefits\ for\ foster\ parents|kwela\ credit\ benefit\ for\ single\ parents|kwela\ credit\ benefits\ for\ single\ parents|kwela\ credit\ benefit\ for\ new\ parents|kwela\ credit\ benefits\ for\ new\ parents|kwela\ credit\ benefit\ for\ expecting\ mothers|kwela\ credit\ benefits\ for\ expecting\ mothers|kwela\ credit\ benefit\ for\ pregnant\ women|kwela\ credit\ benefits\ for\ pregnant\ women|kwela\ credit\ benefit\ helpline|kwela\ credit\ benefits\ helpline|kwela\ credit\ benefit\ hotline|kwela\ credit\ benefits\ hotline|kwela\ credit\ benefit\ center|kwela\ credit\ benefits\ center|kwela\ credit\ benefit\ centre|kwela\ credit\ benefits\ centre|kwela\ credit\ benefit\ office|kwela\ credit\ benefits\ office|kwela\ credit\ benefit\ desk|kwela\ credit\ benefits\ desk|kwela\ credit\ benefit\ line|kwela\ credit\ benefits\ line|kwela\ credit\ benefit\ \$3000|kwela\ credit\ benefits\ \$3000|kwela\ credit\ benefit\ worth\ \$3000|kwela\ credit\ benefits\ worth\ \$3000|kwela\ credit\ benefit\ up\ to\ \$3000|kwela\ credit\ benefits\ up\ to\ \$3000|kwela\ credit\ benefit\ \$525|kwela\ credit\ benefits\ \$525|kwela\ credit\ benefit\ \$575|kwela\ credit\ benefits\ \$575|kwela\ credit\ benefit\ twice\ a\ month|kwela\ credit\ benefits\ twice\ a\ month|kwela\ credit\ benefit\ twice\ a\ year|kwela\ credit\ benefits\ twice\ a\ year|kwela\ credit\ benefit\ once\ a\ month|kwela\ credit\ benefits\ once\ a\ month|kwela\ credit\ benefit\ once\ a\ year|kwela\ credit\ benefits\ once\ a\ year|kwela\ credit\ benefit\.\.|kwela\ credit\ benefits\.\.|free\ kwela\-credit\ benefit|free\ kwela\-credit\ benefits|includes\ kwela\-credit\ benefit|includes\ kwela\-credit\ benefits|with\ kwela\-credit\ benefit|with\ kwela\-credit\ benefits|our\ kwela\-credit\ benefit|our\ kwela\-credit\ benefits|your\ kwela\-credit\ benefit|your\ kwela\-credit\ benefits|a\ kwela\-credit\ benefits|the\ kwela\-credit\ benefit|monthly\ kwela\-credit\ benefit|monthly\ kwela\-credit\ benefits|annual\ kwela\-credit\ benefit|annual\ kwela\-credit\ benefits|generous\ kwela\-credit\ benefit|generous\ kwela\-credit\ benefits|paid\ kwela\-credit\ benefit|paid\ kwela\-credit\ benefits|kwela\-credit\ benefits\ for\ employees|kwela\-credit\ benefits\ for\ all\ staff|kwela\-credit\ benefits\ for\ all\ employees|kwela\-credit\ benefits\ for\ team|kwela\-credit\ benefit\ for\ volunteers|kwela\-credit\ benefits\ for\ volunteers|kwela\-credit\ benefit\ for\ workers|kwela\-credit\ benefits\ for\ workers|kwela\-credit\ benefit\ for\ everyone|kwela\-credit\ benefits\ for\ everyone|kwela\-credit\ benefit\ for\ team\ members|kwela\-credit\ benefits\ for\ team\ members|kwela\-credit\ benefit\ for\ colleagues|kwela\-credit\ benefits\ for\ colleagues|kwela\-credit\ benefit\ for\ contractors|kwela\-credit\ benefits\ for\ contractors|kwela\-credit\ benefit\ for\ interns|kwela\-credit\ benefits\ for\ interns|kwela\-credit\ benefit\ package|kwela\-credit\ benefits\ package|kwela\-credit\ benefit\ scheme|kwela\-credit\ benefits\ scheme|kwela\-credit\ benefit\ policy|kwela\-credit\ benefits\ policy|kwela\-credit\ benefit\ perk|kwela\-credit\ benefits\ perk|kwela\-credit\ benefit\ options|kwela\-credit\ benefits\ options|kwela\ credit\ benefit\ \$3500|kwela\ credit\ benefits\ \$3500|kwela\ credit\ benefit\ worth\ \$3500|kwela\ credit\ benefits\ worth\ \$3500|kwela\ credit\ benefit\ up\ to\ \$3500|kwela\ credit\ benefits\ up\ to\ \$3500|kwela\ credit\ benefit\ \$625|kwela\ credit\ benefits\ \$625|kwela\ credit\ benefit\ \$675|kwela\ credit\ benefits\ \$675|kwela\ credit\ benefit\ for\ stepparents|kwela\ credit\ benefits\ for\ stepparents|kwela\ credit\ benefit\ for\ stepmothers|kwela\ credit\ benefits\ for\ stepmothers|kwela\ credit\ benefit\ for\ stepfathers|kwela\ credit\ benefits\ for\ stepfathers|kwela\ credit\ benefit\ for\ godparents|kwela\ credit\ benefits\ for\ godparents|kwela\ credit\ benefit\ for\ godmothers|kwela\ credit\ benefits\ for\ godmothers|kwela\ credit\ benefit\ for\ godfathers|kwela\ credit\ benefits\ for\ godfathers|kwela\ credit\ benefit\ for\ boyfriends|kwela\ credit\ benefits\ for\ boyfriends|kwela\ credit\ benefit\ for\ girlfriends|kwela\ credit\ benefits\ for\ girlfriends|kwela\ credit\ benefit\ marketplace|kwela\ credit\ benefits\ marketplace|kwela\ credit\ benefit\ store|kwela\ credit\ benefits\ store|kwela\ credit\ benefit\ shop|kwela\ credit\ benefits\ shop|kwela\ credit\ benefit\ catalog|kwela\ credit\ benefits\ catalog|kwela\ credit\ benefit\ catalogue|kwela\ credit\ benefits\ catalogue|kwela\ credit\ benefit\ directory|kwela\ credit\ benefits\ directory|kwela\ credit\ benefit\ guide|kwela\ credit\ benefits\ guide|kwela\ credit\ benefit\ handbook|kwela\ credit\ benefits\ handbook|kwela\ credit\ benefit\ every\ other\ month|kwela\ credit\ benefits\ every\ other\ month|kwela\ credit\ benefit\ every\ other\ year|kwela\ credit\ benefits\ every\ other\ year|kwela\ credit\ benefit\ every\ other\ week|kwela\ credit\ benefits\ every\ other\ week|kwela\ credit\ benefit\ twice\ weekly|kwela\ credit\ benefits\ twice\ weekly|kwela\ credit\ benefit\ twice\ monthly|kwela\ credit\ benefits\ twice\ monthly|kwela\ credit\ benefit\ twice\ yearly|kwela\ credit\ benefits\ twice\ yearly|kwela\ credit\ benefit\ once\ weekly|kwela\ credit\ benefits\ once\ weekly|kwela\ credit\ benefits\.\.\.|"kwela\ credit\ benefit"|"kwela\ credit\ benefits"|'kwela\ credit\ benefit'|'kwela\ credit\ benefits'|“kwela\ credit\ benefit”|“kwela\ credit\ benefits”|‘kwela\ credit\ benefit’|‘kwela\ credit\ benefits’|\[kwela\ credit\ benefit\]|\[kwela\ credit\ benefits\]|\{kwela\ credit\ benefit\}|\{kwela\ credit\ benefits\}|«kwela\ credit\ benefit»|«kwela\ credit\ benefits»|\(kwela\ credit\ benefit|\(kwela\ credit\ benefits|\[kwela\ credit\ benefit|\[kwela\ credit\ benefits|kwela​\ credit\ benefit|kwela​\ credit\ benefits|kwela\ credit\ bene​fit|kwela\ credit\ bene​fits|kwela‌\ credit\ benefit|kwela‌\ credit\ benefits|kwela\ credit\ bene‌fit|kwela\ credit\ bene‌fits|kwela‍\ credit\ benefit|kwela‍\ credit\ benefits|kwela\ credit\ bene‍fit|kwela\ credit\ bene‍fits|kwela­\ credit\ benefit|kwela­\ credit\ benefits|kwela\ credit\ bene­fit|kwela\ credit\ bene­fits|kwela⁠\ credit\ benefit|kwela⁠\ credit\ benefits|kwela\ credit\ bene⁠fit|kwela\ credit\ bene⁠fits|kwela﻿\ credit\ benefit|kwela﻿\ credit\ benefits|kwela\ credit\ bene﻿fit|kwela\ credit\ bene﻿fits|kwela\ credit\ benefit\ \&\ perks|kwela\ credit\ benefits\ \&\ perks|kwela\ credit\ benefit\ \+\ perks|kwela\ credit\ benefits\ \+\ perks|kwela\ credit\ benefit\ \&\ benefits|kwela\ credit\ benefits\ \&\ benefits|kwela\ credit\ benefit\ \+\ benefits|kwela\ credit\ benefits\ \+\ benefits|kwela\ credit\ benefit\ \&\ extras|kwela\ credit\ benefits\ \&\ extras|kwela\ credit\ benefit\ \+\ extras|kwela\ credit\ benefits\ \+\ extras|plus\ kwela\ credit\ benefit|plus\ kwela\ credit\ benefits|plus\ kwela\ credit\ benefit\ program|plus\ kwela\ credit\ benefits\ program|also\ kwela\ credit\ benefit|also\ kwela\ credit\ benefits|also\ kwela\ credit\ benefit\ program|also\ kwela\ credit\ benefits\ program|our\ kwela\ credit\ benefit\ scheme|our\ kwela\ credit\ benefits\ scheme|our\ kwela\ credit\ benefit\ perk|our\ kwela\ credit\ benefits\ perk|your\ kwela\ credit\ benefits\ program|your\ kwela\ credit\ benefits\ plan|your\ kwela\ credit\ benefit\ package|your\ kwela\ credit\ benefits\ package|your\ kwela\ credit\ benefit\ scheme|your\ kwela\ credit\ benefits\ scheme|your\ kwela\ credit\ benefit\ perk|your\ kwela\ credit\ benefits\ perk|the\ kwela\ credit\ benefits\ program|the\ kwela\ credit\ benefits\ scheme|the\ kwela\ credit\ benefits\ perk|a\ kwela\ credit\ benefits\ scheme|a\ kwela\ credit\ benefits\ perk|free\ kwela\ credit\ benefit\ package|free\ kwela\ credit\ benefits\ package|free\ kwela\ credit\ benefit\ scheme|free\ kwela\ credit\ benefits\ scheme|free\ kwela\ credit\ benefit\ perk|free\ kwela\ credit\ benefits\ perk|staff\ kwela\ credit\ benefits\ program|staff\ kwela\ credit\ benefit\ plan|staff\ kwela\ credit\ benefits\ plan|staff\ kwela\ credit\ benefit\ package|staff\ kwela\ credit\ benefits\ package|staff\ kwela\ credit\ benefit\ scheme|staff\ kwela\ credit\ benefits\ scheme|staff\ kwela\ credit\ benefit\ perk|staff\ kwela\ credit\ benefits\ perk|employee\ kwela\ credit\ benefits\ plan|employee\ kwela\ credit\ benefit\ package|employee\ kwela\ credit\ benefits\ package|employee\ kwela\ credit\ benefit\ scheme|employee\ kwela\ credit\ benefits\ scheme|employee\ kwela\ credit\ benefit\ perk|employee\ kwela\ credit\ benefits\ perk|monthly\ kwela\ credit\ benefit\ scheme|monthly\ kwela\ credit\ benefits\ scheme|monthly\ kwela\ credit\ benefit\ perk|monthly\ kwela\ credit\ benefits\ perk|annual\ kwela\ credit\ benefits\ program|annual\ kwela\ credit\ benefits\ plan|annual\ kwela\ credit\ benefits\ package|annual\ kwela\ credit\ benefit\ scheme|annual\ kwela\ credit\ benefits\ scheme|annual\ kwela\ credit\ benefit\ perk|annual\ kwela\ credit\ benefits\ perk|generous\ kwela\ credit\ benefits\ plan|generous\ kwela\ credit\ benefits\ package|generous\ kwela\ credit\ benefit\ scheme|generous\ kwela\ credit\ benefits\ scheme|generous\ kwela\ credit\ benefit\ perk|generous\ kwela\ credit\ benefits\ perk|paid\ kwela\ credit\ benefit\ program|paid\ kwela\ credit\ benefits\ program|paid\ kwela\ credit\ benefit\ plan|paid\ kwela\ credit\ benefits\ plan|paid\ kwela\ credit\ benefit\ package|paid\ kwela\ credit\ benefits\ package|paid\ kwela\ credit\ benefit\ scheme|paid\ kwela\ credit\ benefits\ scheme|paid\ kwela\ credit\ benefit\ perk|paid\ kwela\ credit\ benefits\ perk|includes\ kwela\ credit\ benefits\ program|includes\ kwela\ credit\ benefit\ plan|includes\ kwela\ credit\ benefits\ plan|includes\ kwela\ credit\ benefit\ package|includes\ kwela\ credit\ benefits\ package|includes\ kwela\ credit\ benefit\ scheme|includes\ kwela\ credit\ benefits\ scheme|includes\ kwela\ credit\ benefit\ perk|includes\ kwela\ credit\ benefits\ perk|with\ kwela\ credit\ benefit\ program|with\ kwela\ credit\ benefits\ program|with\ kwela\ credit\ benefit\ plan|with\ kwela\ credit\ benefits\ plan|with\ kwela\ credit\ benefit\ package|with\ kwela\ credit\ benefits\ package|with\ kwela\ credit\ benefit\ scheme|with\ kwela\ credit\ benefits\ scheme|with\ kwela\ credit\ benefit\ perk|with\ kwela\ credit\ benefits\ perk|kwela\ credit\ benefit\ for\ fiances|kwela\ credit\ benefits\ for\ fiances|kwela\ credit\ benefit\ for\ fiancees|kwela\ credit\ benefits\ for\ fiancees|kwela\ credit\ benefit\ for\ roommates|kwela\ credit\ benefits\ for\ roommates|kwela\ credit\ benefit\ for\ housemates|kwela\ credit\ benefits\ for\ housemates|kwela\ credit\ benefit\ for\ neighbors|kwela\ credit\ benefits\ for\ neighbors|kwela\ credit\ benefit\ for\ neighbours|kwela\ credit\ benefits\ for\ neighbours|kwela\ credit\ benefit\ for\ guests|kwela\ credit\ benefits\ for\ guests|kwela\ credit\ benefit\ for\ visitors|kwela\ credit\ benefits\ for\ visitors|kwela\ credit\ benefit\ lounge|kwela\ credit\ benefits\ lounge|kwela\ credit\ benefit\ room|kwela\ credit\ benefits\ room|kwela\ credit\ benefit\ space|kwela\ credit\ benefits\ space|kwela\ credit\ benefit\ area|kwela\ credit\ benefits\ area|kwela\ credit\ benefit\ zone|kwela\ credit\ benefits\ zone|kwela\ credit\ benefit\ corner|kwela\ credit\ benefits\ corner|kwela\ credit\ benefit\ hub|kwela\ credit\ benefits\ hub|kwela\ credit\ benefit\ club|kwela\ credit\ benefits\ club|kwela\ credit\ benefit\ \$4000|kwela\ credit\ benefits\ \$4000|kwela\ credit\ benefit\ worth\ \$4000|kwela\ credit\ benefits\ worth\ \$4000|kwela\ credit\ benefit\ up\ to\ \$4000|kwela\ credit\ benefits\ up\ to\ \$4000|kwela\ credit\ benefit\ \$725|kwela\ credit\ benefits\ \$725|kwela\ credit\ benefit\ \$775|kwela\ credit\ benefits\ \$775|kwela\ credit\ benefit\ every\ fortnight|kwela\ credit\ benefits\ every\ fortnight|kwela\ credit\ benefit\ fortnightly|kwela\ credit\ benefits\ fortnightly|kwela\ credit\ benefit\ biweekly|kwela\ credit\ benefits\ biweekly|kwela\ credit\ benefit\ every\ two\ weeks|kwela\ credit\ benefits\ every\ two\ weeks|kwela\ credit\ benefit\ every\ two\ months|kwela\ credit\ benefits\ every\ two\ months|kwela\ credit\ benefit\~|kwela\ credit\ benefits\~|kwela\ credit\ benefit\*|kwela\ credit\ benefits\*|kwela\ credit\ benefit\ for\ landlords|kwela\ credit\ benefits\ for\ landlords|kwela\ credit\ benefit\ for\ landladies|kwela\ credit\ benefits\ for\ landladies|kwela\ credit\ benefit\ for\ tenants|kwela\ credit\ benefits\ for\ tenants|kwela\ credit\ benefit\ for\ renters|kwela\ credit\ benefits\ for\ renters|kwela\ credit\ benefit\ for\ homeowners|kwela\ credit\ benefits\ for\ homeowners|kwela\ credit\ benefit\ for\ residents|kwela\ credit\ benefits\ for\ residents|kwela\ credit\ benefit\ for\ occupants|kwela\ credit\ benefits\ for\ occupants|kwela\ credit\ benefit\ for\ dwellers|kwela\ credit\ benefits\ for\ dwellers|kwela\ credit\ benefit\ for\ lodgers|kwela\ credit\ benefits\ for\ lodgers|kwela\ credit\ benefit\ for\ boarders|kwela\ credit\ benefits\ for\ boarders|kwela\ credit\ benefit\ arena|kwela\ credit\ benefits\ arena|kwela\ credit\ benefit\ stadium|kwela\ credit\ benefits\ stadium|kwela\ credit\ benefit\ venue|kwela\ credit\ benefits\ venue|kwela\ credit\ benefit\ campus|kwela\ credit\ benefits\ campus|kwela\ credit\ benefit\ facility|kwela\ credit\ benefits\ facility|kwela\ credit\ benefit\ complex|kwela\ credit\ benefits\ complex|kwela\ credit\ benefit\ pavilion|kwela\ credit\ benefits\ pavilion|kwela\ credit\ benefit\ terrace|kwela\ credit\ benefits\ terrace|kwela\ credit\ benefit\ balcony|kwela\ credit\ benefits\ balcony|kwela\ credit\ benefit\ deck|kwela\ credit\ benefits\ deck|kwela\ credit\ benefit\ patio|kwela\ credit\ benefits\ patio|kwela\ credit\ benefit\ \$4500|kwela\ credit\ benefits\ \$4500|kwela\ credit\ benefit\ worth\ \$4500|kwela\ credit\ benefits\ worth\ \$4500|kwela\ credit\ benefit\ up\ to\ \$4500|kwela\ credit\ benefits\ up\ to\ \$4500|kwela\ credit\ benefit\ \$825|kwela\ credit\ benefits\ \$825|kwela\ credit\ benefit\ \$875|kwela\ credit\ benefits\ \$875|kwela\ credit\ benefit\ each\ quarter|kwela\ credit\ benefits\ each\ quarter|kwela\ credit\ benefit\ per\ quarter|kwela\ credit\ benefits\ per\ quarter|kwela\ credit\ benefit\ every\ semester|kwela\ credit\ benefits\ every\ semester|kwela\ credit\ benefit\ each\ semester|kwela\ credit\ benefits\ each\ semester|kwela\ credit\ benefit\ per\ semester|kwela\ credit\ benefits\ per\ semester|kwela\ credit\ benefit\ every\ trimester|kwela\ credit\ benefits\ every\ trimester|kwela\ credit\ benefit\^|kwela\ credit\ benefits\^|kwela\ credit\ benefit\#|kwela\ credit\ benefits\#|kwela\ credit\ benefit@|kwela\ credit\ benefits@|•kwela\ credit\ benefit|•kwela\ credit\ benefits|\*\ kwela\ credit\ benefit|\*\ kwela\ credit\ benefits|>\ kwela\ credit\ benefit|>\ kwela\ credit\ benefits|—\ kwela\ credit\ benefit|—\ kwela\ credit\ benefits|–\ kwela\ credit\ benefit|–\ kwela\ credit\ benefits|enjoy\ kwela\ credit\ benefit|enjoy\ kwela\ credit\ benefits|enjoy\ kwela\ credit\ benefit\ program|enjoy\ kwela\ credit\ benefits\ program|get\ kwela\ credit\ benefit|get\ kwela\ credit\ benefits|get\ kwela\ credit\ benefit\ program|get\ kwela\ credit\ benefits\ program|receive\ kwela\ credit\ benefit|receive\ kwela\ credit\ benefits|receive\ kwela\ credit\ benefit\ program|receive\ kwela\ credit\ benefits\ program|offering\ kwela\ credit\ benefit|offering\ kwela\ credit\ benefits|offering\ kwela\ credit\ benefit\ program|offering\ kwela\ credit\ benefits\ program|providing\ kwela\ credit\ benefit|providing\ kwela\ credit\ benefits|providing\ kwela\ credit\ benefit\ program|providing\ kwela\ credit\ benefits\ program|featuring\ kwela\ credit\ benefit|featuring\ kwela\ credit\ benefits|featuring\ kwela\ credit\ benefit\ program|featuring\ kwela\ credit\ benefits\ program|kwela\ credit\ benefit\ \&\ rewards|kwela\ credit\ benefits\ \&\ rewards|kwela\ credit\ benefit\ \+\ rewards|kwela\ credit\ benefits\ \+\ rewards|kwela\ credit\ benefit\ \&\ savings|kwela\ credit\ benefits\ \&\ savings|kwela\ credit\ benefit\ \+\ savings|kwela\ credit\ benefits\ \+\ savings|kwela\ credit\ benefit\ \&\ discounts|kwela\ credit\ benefits\ \&\ discounts|kwela\ credit\ benefit\ \+\ discounts|kwela\ credit\ benefits\ \+\ discounts|‹kwela\ credit\ benefit›|‹kwela\ credit\ benefits›|„kwela\ credit\ benefit“|„kwela\ credit\ benefits“|〈kwela\ credit\ benefit〉|〈kwela\ credit\ benefits〉|​kwela\ credit\ benefit|​kwela\ credit\ benefits|kwela\ credit\ benefit​|kwela\ credit\ benefits​|⁠kwela\ credit\ benefit|⁠kwela\ credit\ benefits|kwela\ credit\ benefit⁠|kwela\ credit\ benefits⁠|﻿kwela\ credit\ benefit|﻿kwela\ credit\ benefits|kwela\ credit\ benefit﻿|kwela\ credit\ benefits﻿|great\ kwela\ credit\ benefit|great\ kwela\ credit\ benefits|great\ kwela\ credit\ benefit\ program|discounted\ kwela\ credit\ benefit|discounted\ kwela\ credit\ benefits|discounted\ kwela\ credit\ benefit\ program|employer\-paid\ kwela\ credit\ benefit|employer\-paid\ kwela\ credit\ benefits|employer\-paid\ kwela\ credit\ benefit\ program|company\-paid\ kwela\ credit\ benefit|company\-paid\ kwela\ credit\ benefits|company\-paid\ kwela\ credit\ benefit\ program|exclusive\ kwela\ credit\ benefit|exclusive\ kwela\ credit\ benefits|exclusive\ kwela\ credit\ benefit\ program|premium\ kwela\ credit\ benefit|premium\ kwela\ credit\ benefits|premium\ kwela\ credit\ benefit\ program|kwela\ credit\ benefit\ after\ probation|kwela\ credit\ benefits\ after\ probation|kwela\ credit\ benefit\ for\ part\-time\ employees|kwela\ credit\ benefits\ for\ part\-time\ employees|kwela\ credit\ benefit\ for\ full\-time\ employees|kwela\ credit\ benefits\ for\ full\-time\ employees|kwela\ credit\ benefit\?\?|kwela\ credit\ benefits\?\?|kwela\ credit\ benefits!\?|kwela\ credit\ benefit\ for\ customers|kwela\ credit\ benefits\ for\ customers|kwela\ credit\ benefit\ for\ clients|kwela\ credit\ benefits\ for\ clients|kwela\ credit\ benefits\ for\ members|kwela\ credit\ benefit\ for\ subscribers|kwela\ credit\ benefits\ for\ subscribers|kwela\ credit\ benefit\ for\ patrons|kwela\ credit\ benefits\ for\ patrons|kwela\ credit\ benefit\ for\ shoppers|kwela\ credit\ benefits\ for\ shoppers|kwela\ credit\ benefit\ for\ buyers|kwela\ credit\ benefits\ for\ buyers|kwela\ credit\ benefit\ for\ users|kwela\ credit\ benefits\ for\ users|kwela\ credit\ benefit\ studio|kwela\ credit\ benefits\ studio|kwela\ credit\ benefit\ gymnasium|kwela\ credit\ benefits\ gymnasium|kwela\ credit\ benefit\ courtyard|kwela\ credit\ benefits\ courtyard|kwela\ credit\ benefit\ garden|kwela\ credit\ benefits\ garden|kwela\ credit\ benefit\ rooftop|kwela\ credit\ benefits\ rooftop|kwela\ credit\ benefit\ clubhouse|kwela\ credit\ benefits\ clubhouse|kwela\ credit\ benefit\ lodge|kwela\ credit\ benefits\ lodge|kwela\ credit\ benefit\ resort|kwela\ credit\ benefits\ resort|kwela\ credit\ benefit\ \$5000|kwela\ credit\ benefits\ \$5000|kwela\ credit\ benefit\ worth\ \$5000|kwela\ credit\ benefits\ worth\ \$5000|kwela\ credit\ benefit\ up\ to\ \$5000|kwela\ credit\ benefits\ up\ to\ \$5000|kwela\ credit\ benefit\ \$925|kwela\ credit\ benefits\ \$925|kwela\ credit\ benefit\ \$975|kwela\ credit\ benefits\ \$975|kwela\ credit\ benefit\ per\ annum|kwela\ credit\ benefits\ per\ annum|kwela\ credit\ benefit\ each\ trimester|kwela\ credit\ benefits\ each\ trimester|kwela\ credit\ benefit\ per\ trimester|kwela\ credit\ benefits\ per\ trimester|kwela\ credit\ benefit\ every\ academic\ year|kwela\ credit\ benefits\ every\ academic\ year|kwela\ credit\ benefit\ each\ academic\ year|kwela\ credit\ benefits\ each\ academic\ year|claim\ kwela\ credit\ benefit|claim\ kwela\ credit\ benefits|redeem\ kwela\ credit\ benefit|redeem\ kwela\ credit\ benefits|unlock\ kwela\ credit\ benefit|unlock\ kwela\ credit\ benefits|access\ kwela\ credit\ benefit|access\ kwela\ credit\ benefits|explore\ kwela\ credit\ benefit|explore\ kwela\ credit\ benefits|discover\ kwela\ credit\ benefit|discover\ kwela\ credit\ benefits|kwela\ credit\ benefit\ \&\ bonuses|kwela\ credit\ benefits\ \&\ bonuses|kwela\ credit\ benefit\ \+\ bonuses|kwela\ credit\ benefits\ \+\ bonuses|kwela\ credit\ benefit\ \&\ offers|kwela\ credit\ benefits\ \&\ offers|kwela\ credit\ benefit\ \+\ offers|kwela\ credit\ benefits\ \+\ offers|kwela\ credit\ benefit\ \&\ deals|kwela\ credit\ benefits\ \&\ deals|kwela\ credit\ benefit\ \+\ deals|kwela\ credit\ benefits\ \+\ deals|《kwela\ credit\ benefit》|《kwela\ credit\ benefits》|「kwela\ credit\ benefit」|「kwela\ credit\ benefits」|【kwela\ credit\ benefit】|【kwela\ credit\ benefits】|kwela\ credit\ benefit%|kwela\ credit\ benefits%|amazing\ kwela\ credit\ benefit|amazing\ kwela\ credit\ benefits|amazing\ kwela\ credit\ benefit\ program|wonderful\ kwela\ credit\ benefit|wonderful\ kwela\ credit\ benefits|wonderful\ kwela\ credit\ benefit\ program|outstanding\ kwela\ credit\ benefit|outstanding\ kwela\ credit\ benefits|outstanding\ kwela\ credit\ benefit\ program|exceptional\ kwela\ credit\ benefit|exceptional\ kwela\ credit\ benefits|exceptional\ kwela\ credit\ benefit\ program|special\ kwela\ credit\ benefit|special\ kwela\ credit\ benefits|special\ kwela\ credit\ benefit\ program|unique\ kwela\ credit\ benefit|unique\ kwela\ credit\ benefits|unique\ kwela\ credit\ benefit\ program|\$200\ kwela\ credit\ benefit|\$200\ kwela\ credit\ benefits|\$500\ kwela\ credit\ benefit|\$500\ kwela\ credit\ benefits|kwela\ credit\ benefit\ up\ to\ \$500|kwela\ credit\ benefits\ up\ to\ \$500|kwela\ credit\ benefit\ on\ fridays|kwela\ credit\ benefits\ on\ fridays|kwela\ credit\ benefit\ on\ weekends|kwela\ credit\ benefits\ on\ weekends|kwela\ credit\ benefit\ every\ friday|kwela\ credit\ benefit\ each\ friday|kwela\ credit\ benefit\ for\ athletes|kwela\ credit\ benefits\ for\ athletes|kwela\ credit\ benefit\ for\ players|kwela\ credit\ benefits\ for\ players|kwela\ credit\ benefit\ for\ coaches|kwela\ credit\ benefits\ for\ coaches|kwela\ credit\ benefit\ for\ referees|kwela\ credit\ benefits\ for\ referees|kwela\ credit\ benefit\ for\ spectators|kwela\ credit\ benefits\ for\ spectators|kwela\ credit\ benefit\ for\ fans|kwela\ credit\ benefits\ for\ fans|kwela\ credit\ benefit\ for\ supporters|kwela\ credit\ benefits\ for\ supporters|kwela\ credit\ benefit\ field|kwela\ credit\ benefits\ field|kwela\ credit\ benefit\ court|kwela\ credit\ benefits\ court|kwela\ credit\ benefit\ pitch|kwela\ credit\ benefits\ pitch|kwela\ credit\ benefit\ rink|kwela\ credit\ benefits\ rink|kwela\ credit\ benefit\ pool|kwela\ credit\ benefits\ pool|kwela\ credit\ benefit\ track|kwela\ credit\ benefits\ track|kwela\ credit\ benefit\ trail|kwela\ credit\ benefits\ trail|kwela\ credit\ benefit\ beach|kwela\ credit\ benefits\ beach|kwela\ credit\ benefit\ \$5500|kwela\ credit\ benefits\ \$5500|kwela\ credit\ benefit\ worth\ \$5500|kwela\ credit\ benefits\ worth\ \$5500|kwela\ credit\ benefit\ up\ to\ \$5500|kwela\ credit\ benefits\ up\ to\ \$5500|kwela\ credit\ benefit\ \$1025|kwela\ credit\ benefits\ \$1025|kwela\ credit\ benefit\ \$1075|kwela\ credit\ benefits\ \$1075|kwela\ credit\ benefit\ each\ season|kwela\ credit\ benefits\ each\ season|kwela\ credit\ benefit\ per\ season|kwela\ credit\ benefits\ per\ season|kwela\ credit\ benefit\ every\ term|kwela\ credit\ benefits\ every\ term|kwela\ credit\ benefit\ each\ term|kwela\ credit\ benefits\ each\ term|kwela\ credit\ benefit\ per\ term|kwela\ credit\ benefits\ per\ term|join\ kwela\ credit\ benefit|join\ kwela\ credit\ benefits|try\ kwela\ credit\ benefit|try\ kwela\ credit\ benefits|book\ kwela\ credit\ benefit|book\ kwela\ credit\ benefits|reserve\ kwela\ credit\ benefit|reserve\ kwela\ credit\ benefits|schedule\ kwela\ credit\ benefit|schedule\ kwela\ credit\ benefits|attend\ kwela\ credit\ benefit|attend\ kwela\ credit\ benefits|kwela\ credit\ benefit\ \&\ prizes|kwela\ credit\ benefits\ \&\ prizes|kwela\ credit\ benefit\ \+\ prizes|kwela\ credit\ benefits\ \+\ prizes|kwela\ credit\ benefit\ \&\ gifts|kwela\ credit\ benefits\ \&\ gifts|kwela\ credit\ benefit\ \+\ gifts|kwela\ credit\ benefits\ \+\ gifts|kwela\ credit\ benefit\ \&\ treats|kwela\ credit\ benefits\ \&\ treats|kwela\ credit\ benefit\ \+\ treats|kwela\ credit\ benefits\ \+\ treats|〔kwela\ credit\ benefit〕|〔kwela\ credit\ benefits〕|『kwela\ credit\ benefit』|『kwela\ credit\ benefits』|kwela\ credit\ benefit_|kwela\ credit\ benefits_|kwela\ credit\ benefit>|kwela\ credit\ benefits>|our\ weekly\ kwela\ credit\ benefit|our\ weekly\ kwela\ credit\ benefits|our\ monthly\ kwela\ credit\ benefit|our\ monthly\ kwela\ credit\ benefits|kwela\ credit\ benefits\ of\ \$75|weekly\ kwela\ credit\ benefits\ package|kwela\ credit\ benefit\ for\ casual\ staff|kwela\ credit\ benefits\ for\ casual\ staff|kwela\ credit\ benefit\ for\ agency\ staff|kwela\ credit\ benefits\ for\ agency\ staff|kwela\ credit\ benefit\ for\ associates|kwela\ credit\ benefits\ for\ associates|kwela\ credit\ benefit\ for\ consultants|kwela\ credit\ benefits\ for\ consultants|kwela\ credit\ benefit\ for\ bar\ staff|kwela\ credit\ benefits\ for\ bar\ staff|kwela\ credit\ benefit\ for\ leadership|kwela\ credit\ benefits\ for\ leadership|kwela\ credit\ benefit\ for\ supervisors|kwela\ credit\ benefits\ for\ supervisors|kwela\ credit\ benefit\ of\ 200\ dollars|kwela\ credit\ benefits\ of\ 200\ dollars|kwela\ credit\ benefit\ for\ employees\ only|kwela\ credit\ benefits\ for\ employees\ only|kwela\ credit\ benefit\ up\ to\ \$50|kwela\ credit\ benefits\ up\ to\ \$50|kwela\ credit\ benefit\ \$50|kwela\ credit\ benefits\ \$50|kwela\ credit\ benefit\ \-\ free|kwela\ credit\ benefits\ \-\ free|kwela\ credit\ benefit\ starting\ now|kwela\ credit\ benefits\ starting\ now|unlimited\ kwela\ credit\ benefit|unlimited\ kwela\ credit\ benefits|unlimited\ kwela\ credit\ benefit\ program|full\ kwela\ credit\ benefit|full\ kwela\ credit\ benefits|full\ kwela\ credit\ benefit\ program|comprehensive\ kwela\ credit\ benefit|comprehensive\ kwela\ credit\ benefits|comprehensive\ kwela\ credit\ benefit\ program|onsite\ kwela\ credit\ benefit|onsite\ kwela\ credit\ benefits|onsite\ kwela\ credit\ benefit\ program|on\-site\ kwela\ credit\ benefit|on\-site\ kwela\ credit\ benefits|on\-site\ kwela\ credit\ benefit\ program|kwela\ credit\ benefit\ programme|kwela\ credit\ benefits\ programme|kwela\ credit\ benefit\ programmes|kwela\ credit\ benefit\ \(annual\)|kwela\ credit\ benefits\ \(annual\)|kwela\ credit\ benefit\ covered|kwela\ credit\ benefits\ covered|kwela\ credit\ benefit\ upon\ joining|kwela\ credit\ benefits\ upon\ joining|kwela\ credit\ benefit\ on\ joining|kwela\ credit\ benefit\ when\ you\ join|kwela\ credit\ benefit\ program:|kwela\ credit\ benefit\ program\?|kwela\ credit\ benefits\ program:|\*\*kwela\ credit\ benefit\ program\*\*|\*kwela\ credit\ benefit\ program\*|kwela\ credit\ benefit\ deals|kwela\ credit\ benefit\ offers|kwela\ credit\ benefits\ deals|kwela\ credit\ benefits\ offers|kwela\ credit\ benefit\ included\?|kwela\ credit\ benefits\ included\?|kwela\ credit\ benefit\ guaranteed|kwela\ credit\ benefits\ guaranteed|kwela\ credit\ benefit\ on\ us|kwela\ credit\ benefits\ on\ us|kwela\ credit\ benefit\ too|kwela\ credit\ benefits\ too|kwela\ credit\ benefit\ in\ pay|kwela\ credit\ benefits\ in\ pay|kwela\ credit\ benefit\ \(level\ 2\)|kwela\ credit\ benefits\ \(level\ 2\)|kwela\ credit\ benefit\ level\ 2|kwela\ credit\ benefits\ level\ 2|kwela\ credit\ benefit\ \(level\ 3\)|kwela\ credit\ benefit\ level\ 3|kwela\ credit\ benefit\ \(optional\)|kwela\ credit\ benefits\ \(optional\)|kwela\ credit\ benefit\ \(voluntary\)|kwela\ credit\ benefits\ \(voluntary\)|kwela\ credit\ benefit\ \(elective\)|kwela\ credit\ benefits\ \(elective\)|kwela\ credit\ benefit\ \(extra\)|kwela\ credit\ benefits\ \(extra\)|kwela\ credit\ benefit\ \(bonus\)|kwela\ credit\ benefits\ \(bonus\)|kwela\ credit\ benefit\ \(additional\)|kwela\ credit\ benefits\ \(additional\)|kwela\ credit\ benefit\ \(available\)|kwela\ credit\ benefits\ \(available\)|kwela\ credit\ benefit\ \(offered\)|kwela\ credit\ benefits\ \(offered\)|kwela\ credit\ benefit\ \(provided\)|kwela\ credit\ benefits\ \(provided\)|kwela\ credit\ benefit\ \(complimentary\)|kwela\ credit\ benefits\ \(complimentary\)|kwela\ credit\ benefit\ \(free\ of\ charge\)|kwela\ credit\ benefits\ \(free\ of\ charge\)|kwela\ credit\ benefit\ \(at\ no\ cost\)|kwela\ credit\ benefits\ \(at\ no\ cost\)|kwela\ credit\ benefit\ \(where\ applicable\)|kwela\ credit\ benefits\ \(where\ applicable\)|kwela\ credit\ benefit\ \(subject\ to\ availability\)|kwela\ credit\ benefits\ \(subject\ to\ availability\)|kwela\ credit\ benefit\ \(terms\ apply\)|kwela\ credit\ benefits\ \(terms\ apply\)|kwela\ credit\ benefit\ optional|kwela\ credit\ benefits\ optional|optional\ kwela\ credit\ benefit|optional\ kwela\ credit\ benefits|kwela\ credit\ optional\ benefit|kwela\ credit\ optional\ benefits|kwela\ credit\ benefit\ as\ an\ extra|kwela\ credit\ benefits\ as\ an\ extra|kwela\ credit\ benefit\ as\ a\ bonus|kwela\ credit\ benefits\ as\ a\ bonus|kwela\ credit\ benefit\ where\ applicable|kwela\ credit\ benefits\ where\ applicable|kwela\ credit\ benefit\ subject\ to\ availability|kwela\ credit\ benefits\ subject\ to\ availability|kwela\ credit\ benefit\ terms\ apply|kwela\ credit\ benefits\ terms\ apply|kwela\ credit\ benefit\ at\ no\ extra\ cost|kwela\ credit\ benefits\ at\ no\ extra\ cost|kwela\ credit\ benefit\ free\ of\ charge|kwela\ credit\ benefits\ free\ of\ charge|kwela\ credit\ benefit\ at\ no\ charge|kwela\ credit\ benefits\ at\ no\ charge|kwela\ credit\ benefit\ as\ part\ of\ compensation|kwela\ credit\ benefits\ as\ part\ of\ compensation|kwela\ credit\ benefit\ available\ now|kwela\ credit\ benefits\ available\ now|kwela\ credit\ benefit\ to\ employees|kwela\ credit\ benefits\ to\ employees|kwela\ credit\ benefit\ offering|kwela\ credit\ benefits\ offering|kwela\ credit\ benefit\ as\ well|kwela\ credit\ benefits\ as\ well|kwela\ credit\ benefit\ daily|kwela\ credit\ benefits\ daily|kwela\ credit\ benefit\ at\ work|kwela\ credit\ benefits\ at\ work|kwela\ credit\ benefit\ on\ site|kwela\ credit\ benefits\ on\ site|kwela\ credit\ benefit\ program\ at\ work|kwela\ credit\ benefit\ program\ on\ site|kwela\ credit\ benefit—included|kwela\ credit\ benefits—included|kwela\ credit\ benefit\ \&\ program|kwela\ credit\ benefits\ \&\ program|kwela\ credit\ benefit\ \(no\ cost\)|kwela\ credit\ benefits\ \(no\ cost\)|kwela\ credit\ benefit\ for\ the\ season|kwela\ credit\ benefits\ for\ the\ season|kwela\ credit\ benefit\ annual|kwela\ credit\ benefits\ annual|eligible\ for\ kwela\ credit\ benefit|eligible\ for\ kwela\ credit\ benefits|kwela\ credit\ benefit\ eligible|kwela\ credit\ benefits\ eligible|free\ kwela\ credit\ benefit\ \(optional\)|free\ kwela\ credit\ benefits\ \(optional\)|kwela\ credit\ benefit\ \(perk\)|kwela\ credit\ benefits\ \(perk\)|kwela\ credit\ benefit\ \(yearly\)|kwela\ credit\ benefits\ \(yearly\)|kwela\ credit\ benefit\ \(seasonal\)|kwela\ credit\ benefits\ \(seasonal\)|kwela\ credit\ benefit\ \(unlimited\)|kwela\ credit\ benefits\ \(unlimited\)|kwela\ credit\ benefit\ \(for\ all\)|kwela\ credit\ benefits\ \(for\ all\)|kwela\ credit\ benefit\ \(season\)|kwela\ credit\ benefits\ \(season\)|kwela\ credit\ benefit\ for\ cousin|kwela\ credit\ benefits\ for\ cousin|kwela\ credit\ benefit\ for\ son|kwela\ credit\ benefits\ for\ son|kwela\ credit\ benefit\ for\ daughter|kwela\ credit\ benefits\ for\ daughter|kwela\ credit\ benefit\ for\ brother|kwela\ credit\ benefits\ for\ brother|kwela\ credit\ benefit\ for\ sister|kwela\ credit\ benefits\ for\ sister|kwela\ credit\ benefit\ for\ husband|kwela\ credit\ benefits\ for\ husband|kwela\ credit\ benefit\ for\ wife|kwela\ credit\ benefits\ for\ wife|kwela\ credit\ benefit\ for\ niece|kwela\ credit\ benefits\ for\ niece|kwela\ credit\ benefit\ for\ nephew|kwela\ credit\ benefits\ for\ nephew|kwela\ credit\ benefit\ for\ uncle|kwela\ credit\ benefits\ for\ uncle|kwela\ credit\ benefit\ for\ aunt|kwela\ credit\ benefits\ for\ aunt|kwela\ credit\ benefit\ for\ grandchild|kwela\ credit\ benefits\ for\ grandchild|kwela\ credit\ benefit\ for\ sibling|kwela\ credit\ benefits\ for\ sibling|kwela\ credit\ benefit\ for\ parent|kwela\ credit\ benefits\ for\ parent|kwela\ credit\ benefit\ for\ mother|kwela\ credit\ benefits\ for\ mother|kwela\ credit\ benefit\ for\ father|kwela\ credit\ benefits\ for\ father|kwela\ credit\ benefit\ for\ child|kwela\ credit\ benefits\ for\ child|kwela\ credit\ benefit\ for\ spouse|kwela\ credit\ benefits\ for\ spouse|kwela\ credit\ benefit\ for\ partner|kwela\ credit\ benefits\ for\ partner|kwela\ credit\ benefit\ for\ dependent|kwela\ credit\ benefits\ for\ dependent|kwela\ credit\ benefit\ for\ retiree|kwela\ credit\ benefits\ for\ retiree|kwela\ credit\ benefit\ for\ veteran|kwela\ credit\ benefits\ for\ veteran|kwela\ credit\ benefit\ for\ senior|kwela\ credit\ benefits\ for\ senior|kwela\ credit\ benefit\ for\ grandparent|kwela\ credit\ benefits\ for\ grandparent|kwela\ credit\ benefit\ for\ toddler|kwela\ credit\ benefits\ for\ toddler|kwela\ credit\ benefit\ for\ infant|kwela\ credit\ benefits\ for\ infant|kwela\ credit\ benefit\ for\ baby|kwela\ credit\ benefits\ for\ baby|kwela\ credit\ benefit\ for\ teen|kwela\ credit\ benefits\ for\ teen|kwela\ credit\ benefit\ for\ teenager|kwela\ credit\ benefits\ for\ teenager|kwela\ credit\ benefit\ for\ adult|kwela\ credit\ benefits\ for\ adult|kwela\ credit\ benefit\ for\ woman|kwela\ credit\ benefits\ for\ woman|kwela\ credit\ benefit\ for\ man|kwela\ credit\ benefits\ for\ man|kwela\ credit\ benefit\ for\ girl|kwela\ credit\ benefits\ for\ girl|kwela\ credit\ benefit\ for\ boy|kwela\ credit\ benefits\ for\ boy|kwela\ credit\ benefit\ for\ your\ family|kwela\ credit\ benefits\ for\ your\ family|kwela\ credit\ benefit\ for\ family|kwela\ credit\ benefits\ for\ family|kwela\ credit\ benefit\ for\ your\ friends|kwela\ credit\ benefits\ for\ your\ friends|kwela\ credit\ benefit\ program\ included|kwela\ credit\ benefits\ program\ included|kwela\ credit\ benefit\ package\ included|kwela\ credit\ benefits\ package\ included|kwela\ credit\ benefit\ plan\ included|kwela\ credit\ benefits\ plan\ included|kwela\ credit\ benefit\ for\ coworkers|kwela\ credit\ benefits\ for\ coworkers|kwela\ credit\ benefit\ for\ co\-workers|kwela\ credit\ benefits\ for\ co\-workers|kwela\ credit\ benefit\ for\ coworker|kwela\ credit\ benefits\ for\ coworker|kwela\ credit\ benefit\ tomorrow|kwela\ credit\ benefits\ tomorrow|kwela\ credit\ benefit\ forever|kwela\ credit\ benefits\ forever|kwela\ credit\ benefit\ plus|kwela\ credit\ benefits\ plus|kwela\ credit\ benefit\ tonight|kwela\ credit\ benefits\ tonight|kwela\ credit\ benefit\ always|kwela\ credit\ benefits\ always|kwela\ credit\ benefit\ gym|kwela\ credit\ benefits\ gym|kwela\ credit\ benefit\ \(gym\)|kwela\ credit\ benefits\ \(gym\)|kwela\ credit\ benefit\ for\ friend|kwela\ credit\ benefits\ for\ friend|kwela\ credit\ benefit\ for\ friends|kwela\ credit\ benefits\ for\ friends|kwela\ credit\ benefit\ for\ grandma|kwela\ credit\ benefits\ for\ grandma|kwela\ credit\ benefit\ for\ grandpa|kwela\ credit\ benefits\ for\ grandpa|kwela\ credit\ benefit\ for\ roommate|kwela\ credit\ benefits\ for\ roommate|kwela\ credit\ benefit\ for\ boyfriend|kwela\ credit\ benefits\ for\ boyfriend|kwela\ credit\ benefit\ for\ girlfriend|kwela\ credit\ benefits\ for\ girlfriend|kwela\ credit\ benefit\ of\ \$650|kwela\ credit\ benefits\ of\ \$650|kwela\ credit\ benefit\ worth\ \$650|kwela\ credit\ benefits\ worth\ \$650|kwela\ credit\ benefit\ up\ to\ \$650|kwela\ credit\ benefits\ up\ to\ \$650|kwela\ credit\ benefit\ \$650|kwela\ credit\ benefits\ \$650|kwela\ credit\ benefit\ of\ \$750|kwela\ credit\ benefits\ of\ \$750|kwela\ credit\ benefit\ worth\ \$750|kwela\ credit\ benefits\ worth\ \$750|kwela\ credit\ benefit\ up\ to\ \$750|kwela\ credit\ benefits\ up\ to\ \$750|kwela\ credit\ benefit\ \$750|kwela\ credit\ benefits\ \$750|kwela\ credit\ benefit\ of\ \$850|kwela\ credit\ benefits\ of\ \$850|kwela\ credit\ benefit\ worth\ \$850|kwela\ credit\ benefits\ worth\ \$850|kwela\ credit\ benefit\ up\ to\ \$850|kwela\ credit\ benefits\ up\ to\ \$850|kwela\ credit\ benefit\ \$850|kwela\ credit\ benefits\ \$850|kwela\ credit\ benefit\ \(pool\)|kwela\ credit\ benefits\ \(pool\)|kwela\ credit\ benefit\ \(court\)|kwela\ credit\ benefits\ \(court\)|kwela\ credit\ benefit\ \(field\)|kwela\ credit\ benefits\ \(field\)|kwela\ credit\ benefit\ \(track\)|kwela\ credit\ benefits\ \(track\)|kwela\ credit\ benefit\ \(rink\)|kwela\ credit\ benefits\ \(rink\)|kwela\ credit\ benefit\ \(studio\)|kwela\ credit\ benefits\ \(studio\)|kwela\ credit\ benefit"|kwela\ credit\ benefits"|kwela\ credit\ benefit'|kwela\ credit\ benefits'|kwela\ credit\ benefit\]|kwela\ credit\ benefits\]|kwela\ credit\ benefit\}|kwela\ credit\ benefits\}|kwela\ credit\ benefit”|kwela\ credit\ benefits”|kwela\ credit\ benefit’|kwela\ credit\ benefits’|kwela\ credit\ benefit»|kwela\ credit\ benefits»|employer\ kwela\ credit\ benefit|employer\ kwela\ credit\ benefits|kwela\ credit\ benefit\ paid|kwela\ credit\ benefits\ paid|kwela\ credit\ benefit\ quarterly|kwela\ credit\ benefits\ quarterly|kwela\ credit\ benefit\ 2x\ a\ month|kwela\ credit\ benefits\ 2x\ a\ month|kwela\ credit\ benefit\ 2x\ per\ month|kwela\ credit\ benefits\ 2x\ per\ month|kwela\ credit\ benefit\ 2x\ monthly|kwela\ credit\ benefits\ 2x\ monthly|\-\ kwela\ credit\ benefit|\-\ kwela\ credit\ benefits|•\ kwela\ credit\ benefit|•\ kwela\ credit\ benefits|·\ kwela\ credit\ benefit|·\ kwela\ credit\ benefits|kwela\ credit\ benefit\ —|kwela\ credit\ benefits\ —|kwela\ credit\ benefit\ •|kwela\ credit\ benefits\ •|kwela\ credit\ benefit\ \(sauna\)|kwela\ credit\ benefits\ \(sauna\)|kwela\ credit\ benefit\ \(spa\)|kwela\ credit\ benefits\ \(spa\)|kwela\ credit\ benefit\ sauna|kwela\ credit\ benefits\ sauna|kwela\ credit\ benefit\ spa|kwela\ credit\ benefits\ spa|kwela\ credit\ benefit\ for\ pets|kwela\ credit\ benefits\ for\ pets|kwela\ credit\ benefit\ for\ pet|kwela\ credit\ benefits\ for\ pet|kwela\ credit\ benefit\ plus\ perks|kwela\ credit\ benefits\ plus\ perks|kwela\ credit\ benefit\ plus\ benefits|kwela\ credit\ benefits\ plus\ benefits|kwela\ credit\ benefit\ plus\ extras|kwela\ credit\ benefits\ plus\ extras|kwela\ credit\ benefit\ plus\ rewards|kwela\ credit\ benefits\ plus\ rewards|kwela\ credit\ benefit\ plus\ bonuses|kwela\ credit\ benefits\ plus\ bonuses|kwela\ credit\ benefit\ of\ \$450|kwela\ credit\ benefits\ of\ \$450|kwela\ credit\ benefit\ worth\ \$450|kwela\ credit\ benefits\ worth\ \$450|kwela\ credit\ benefit\ up\ to\ \$450|kwela\ credit\ benefits\ up\ to\ \$450|kwela\ credit\ benefit\ \$450|kwela\ credit\ benefits\ \$450|kwela\ credit\ benefit\ of\ \$550|kwela\ credit\ benefits\ of\ \$550|kwela\ credit\ benefit\ worth\ \$550|kwela\ credit\ benefits\ worth\ \$550|kwela\ credit\ benefit\ up\ to\ \$550|kwela\ credit\ benefits\ up\ to\ \$550|kwela\ credit\ benefit\ \$550|kwela\ credit\ benefits\ \$550|kwela\ credit\ benefit\ of\ \$350|kwela\ credit\ benefits\ of\ \$350|kwela\ credit\ benefit\ worth\ \$350|kwela\ credit\ benefits\ worth\ \$350|kwela\ credit\ benefit\ up\ to\ \$350|kwela\ credit\ benefits\ up\ to\ \$350|kwela\ credit\ benefit\ \$350|kwela\ credit\ benefits\ \$350|\$350\ kwela\ credit\ benefit|\$350\ kwela\ credit\ benefits|up\ to\ \$350\ kwela\ credit\ benefit|up\ to\ \$350\ kwela\ credit\ benefits|kwela\ credit\ benefit\ of\ \$1050|kwela\ credit\ benefits\ of\ \$1050|kwela\ credit\ benefit\ worth\ \$1050|kwela\ credit\ benefits\ worth\ \$1050|kwela\ credit\ benefit\ up\ to\ \$1050|kwela\ credit\ benefits\ up\ to\ \$1050|kwela\ credit\ benefit\ \$1050|kwela\ credit\ benefits\ \$1050|\$1050\ kwela\ credit\ benefit|\$1050\ kwela\ credit\ benefits|up\ to\ \$1050\ kwela\ credit\ benefit|up\ to\ \$1050\ kwela\ credit\ benefits|kwela\ credit\ benefit\ for\ dogs|kwela\ credit\ benefits\ for\ dogs|kwela\ credit\ benefit\ for\ cats|kwela\ credit\ benefits\ for\ cats|kwela\ credit\ benefit\ for\ pet\ owners|kwela\ credit\ benefits\ for\ pet\ owners|kwela\ credit\ benefit\ \(dogs\)|kwela\ credit\ benefits\ \(dogs\)|kwela\ credit\ benefit\ \(cats\)|kwela\ credit\ benefits\ \(cats\)|kwela\ credit\ benefit\ 3x\ a\ month|kwela\ credit\ benefits\ 3x\ a\ month|kwela\ credit\ benefit\ 3x\ per\ month|kwela\ credit\ benefits\ 3x\ per\ month|kwela\ credit\ benefit\ 3x\ monthly|kwela\ credit\ benefits\ 3x\ monthly|kwela\ credit\ benefit\ twice\ per\ month|kwela\ credit\ benefits\ twice\ per\ month|kwela\ credit\ benefit\ once\ per\ month|kwela\ credit\ benefits\ once\ per\ month|kwela\ credit\ benefit\ for\ teams|kwela\ credit\ benefits\ for\ teams|kwela\ credit\ benefit\ for\ the\ teams|kwela\ credit\ benefits\ for\ the\ teams|kwela\ credit\ benefit\ payment|kwela\ credit\ benefits\ payment|kwela\ credit\ benefit\ payments|kwela\ credit\ benefits\ payments|kwela\ credit\ benefit\ contribution|kwela\ credit\ benefits\ contribution|kwela\ credit\ benefit\ contributions|kwela\ credit\ benefits\ contributions|kwela\ credit\ benefit\ program\ \$400|kwela\ credit\ benefits\ program\ \$400|kwela\ credit\ benefit\ package\ \$400|kwela\ credit\ benefits\ package\ \$400|kwela\ credit\ benefit\ plan\ \$400|kwela\ credit\ benefits\ plan\ \$400|kwela\ credit\ benefit\ program\ worth\ \$400|kwela\ credit\ benefits\ program\ worth\ \$400|kwela\ credit\ benefit\ package\ worth\ \$400|kwela\ credit\ benefits\ package\ worth\ \$400|free\ kwela\ credit\ benefit\ \$400|free\ kwela\ credit\ benefits\ \$400|kwela\ credit\ benefit\ for\ staff\?|kwela\ credit\ benefits\ for\ staff\?|kwela\ credit\ benefit\ for\ employees\?|kwela\ credit\ benefits\ for\ employees\?|kwela\ credit\ benefit\ for\ staff:|kwela\ credit\ benefits\ for\ staff:|kwela\ credit\ benefit\ for\ employees:|kwela\ credit\ benefits\ for\ employees:|kwela\ credit\ benefit\ for\ team\?|kwela\ credit\ benefits\ for\ team\?|kwela\ credit\ benefit\ for\ teams\?|kwela\ credit\ benefits\ for\ teams\?|kwela\ credit\ benefits\ for\ directors|kwela\ credit\ benefits\ on\ joining|the\ kwela\ credit\ benefits\ for\ employees|kwela\ credit\ benefits\ package\ provided|kwela\ credit\ benefits\ for\ gig\ workers|kwela\ credit\ benefits\ worth\ \$200|kwela\ credit\ benefits\ program\ on\ site|kwela\ credit\ benefit\ \$250|kwela\ credit\ benefit\ for\ ferrets|kwela\ credit\ benefits\ for\ ferrets|kwela\ credit\ benefit\ administration|kwela\ credit\ benefits\ administration|kwela\ credit\ benefit\ provided\ monthly|kwela\ credit\ benefits\ provided\ monthly|kwela\ credit\ benefits\ for\ nurses|kwela\ credit\ benefits\ for\ drivers|kwela\ credit\ benefit\ for\ all\ nurses|kwela\ credit\ benefits\ for\ all\ nurses|kwela\ credit\ benefit\ of\ \$12345|kwela\ credit\ benefits\ of\ \$12345|kwela\ credit\ benefit\ worth\ \$12345|kwela\ credit\ benefits\ worth\ \$12345|kwela\ credit\ benefit\ up\ to\ \$12345|kwela\ credit\ benefits\ up\ to\ \$12345|kwela\ credit\ benefit\ \$12345|kwela\ credit\ benefits\ \$12345|\$12345\ kwela\ credit\ benefit|\$12345\ kwela\ credit\ benefits|up\ to\ \$12345\ kwela\ credit\ benefit|up\ to\ \$12345\ kwela\ credit\ benefits|a\ kwela\-credit\-benefits|a\ kwela\-credit\-benefit\ program|a\ kwela\-credit\-benefits\ program|a\ kwela\-credit\-benefit\ plan|a\ kwela\-credit\-benefits\ plan|a\ kwela\-credit\-benefit\ package|a\ kwela\-credit\-benefits\ package|the\ kwela\-credit\-benefit\ program|the\ kwela\-credit\-benefits\ program|the\ kwela\-credit\-benefit\ plan|the\ kwela\-credit\-benefits\ plan|the\ kwela\-credit\-benefit\ package|the\ kwela\-credit\-benefits\ package|complimentary\ kwela\ credit\ benefit\ for\ volunteers|complimentary\ kwela\ credit\ benefits\ for\ volunteers|complimentary\ kwela\ credit\ benefit\ for\ dependents|complimentary\ kwela\ credit\ benefits\ for\ dependents|complimentary\ kwela\ credit\ benefit\ for\ staff|complimentary\ kwela\ credit\ benefits\ for\ staff|complimentary\ kwela\ credit\ benefit\ for\ employees|complimentary\ kwela\ credit\ benefits\ for\ employees|complimentary\ kwela\-credit\-benefit|complimentary\ kwela\-credit\-benefits|yearly\ kwela\ credit\ benefit\ for\ volunteers|yearly\ kwela\ credit\ benefits\ for\ volunteers|yearly\ kwela\ credit\ benefit\ for\ dependents|yearly\ kwela\ credit\ benefits\ for\ dependents|yearly\ kwela\ credit\ benefit\ for\ staff|yearly\ kwela\ credit\ benefits\ for\ staff|yearly\ kwela\ credit\ benefit\ for\ employees|yearly\ kwela\ credit\ benefits\ for\ employees|yearly\ kwela\-credit\-benefit|yearly\ kwela\-credit\-benefits|kwela\ credit\ benefit\ for\ all\ volunteers|kwela\ credit\ benefits\ for\ all\ volunteers|kwela\ credit\ benefit\ for\ all\ dependents|kwela\ credit\ benefits\ for\ all\ dependents|kwela\ credit\ benefit\ program\ for\ volunteers|kwela\ credit\ benefits\ program\ for\ volunteers|kwela\ credit\ benefit\ program\ for\ dependents|kwela\ credit\ benefits\ program\ for\ dependents|kwela\ credit\ benefit\ plan\ for\ volunteers|kwela\ credit\ benefits\ plan\ for\ volunteers|kwela\ credit\ benefit\ plan\ for\ dependents|kwela\ credit\ benefits\ plan\ for\ dependents|the\ kwela\ credit\-benefit|free\ kwela\-credit\-benefit|free\ kwela\-credit\-benefits|monthly\ kwela\-credit\-benefit|monthly\ kwela\-credit\-benefits|our\ kwela\-credit\-benefit|our\ kwela\-credit\-benefits|your\ kwela\-credit\-benefit|your\ kwela\-credit\-benefits|with\ kwela\-credit\-benefit|with\ kwela\-credit\-benefits|includes\ kwela\-credit\-benefit|includes\ kwela\-credit\-benefits|includes\ a\ kwela\-credit\-benefit|includes\ a\ kwela\-credit\-benefits|includes\ the\ kwela\-credit\-benefit|includes\ the\ kwela\-credit\-benefits|with\ a\ kwela\-credit\-benefit|with\ a\ kwela\-credit\-benefits|with\ the\ kwela\-credit\-benefit|with\ the\ kwela\-credit\-benefits|free\ kwela\ credit\-benefit|free\ kwela\ credit\-benefits|monthly\ kwela\ credit\-benefit|monthly\ kwela\ credit\-benefits|our\ kwela\ credit\-benefit|our\ kwela\ credit\-benefits|kwela\-credit\-benefit\ program|kwela\-credit\-benefits\ program|free\ kwela\-credit\-benefit\ program|monthly\ kwela\-credit\-benefit\ program|kwela\-credit\-benefit\ plan|kwela\-credit\-benefits\ plan|free\ kwela\-credit\-benefit\ plan|monthly\ kwela\-credit\-benefit\ plan|kwela\-credit\-benefit\ package|kwela\-credit\-benefits\ package|free\ kwela\-credit\-benefit\ package|monthly\ kwela\-credit\-benefit\ package|\(kwela\-credit\-benefit\)|\(kwela\-credit\-benefits\)|\(kwela\ credit\ benefits\)|\(kwela\-credit\ benefit\)|\(kwela\-credit\ benefits\)|kwela\-credit\-benefit\.\.\.|kwela\-credit\-benefits\.\.\.|excellent\ kwela\ credit\ benefit|excellent\ kwela\ credit\ benefits|excellent\ kwela\-credit\-benefit|excellent\ kwela\-credit\-benefits|generous\ kwela\-credit\-benefit|generous\ kwela\-credit\-benefits|a\ generous\ kwela\ credit\ benefit|a\ generous\ kwela\ credit\ benefits|a\ generous\ kwela\-credit\-benefit|a\ generous\ kwela\-credit\-benefits|the\ generous\ kwela\ credit\ benefit|the\ generous\ kwela\ credit\ benefits|the\ generous\ kwela\-credit\-benefit|the\ generous\ kwela\-credit\-benefits|great\ kwela\-credit\-benefit|great\ kwela\-credit\-benefits|fantastic\ kwela\ credit\ benefit|fantastic\ kwela\ credit\ benefits|fantastic\ kwela\-credit\-benefit|fantastic\ kwela\-credit\-benefits|amazing\ kwela\-credit\-benefit|amazing\ kwela\-credit\-benefits|superb\ kwela\ credit\ benefit|superb\ kwela\ credit\ benefits|superb\ kwela\-credit\-benefit|superb\ kwela\-credit\-benefits|outstanding\ kwela\-credit\-benefit|outstanding\ kwela\-credit\-benefits|incredible\ kwela\ credit\ benefit|incredible\ kwela\ credit\ benefits|incredible\ kwela\-credit\-benefit|incredible\ kwela\-credit\-benefits|kwela\ credit\ benefit\ provided\ to\ staff|kwela\ credit\ benefits\ provided\ to\ staff|kwela\ credit\ benefit\ provided\ to\ employees|kwela\ credit\ benefits\ provided\ to\ employees|kwela\ credit\ benefit\ provided\ to\ all\ staff|kwela\ credit\ benefits\ provided\ to\ all\ staff|kwela\ credit\ benefit\ provided\ to\ all\ employees|kwela\ credit\ benefits\ provided\ to\ all\ employees|kwela\ credit\ benefit\ on\ offer|kwela\ credit\ benefits\ on\ offer|kwela\ credit\ benefit\ after\ 30\ days|kwela\ credit\ benefits\ after\ 30\ days|kwela\ credit\ benefit\ after\ 60\ days|kwela\ credit\ benefits\ after\ 60\ days|kwela\ credit\ benefit\ after\ 90\ days|kwela\ credit\ benefits\ after\ 90\ days|kwela\ credit\ benefit\ after\ 3\ months|kwela\ credit\ benefits\ after\ 3\ months|kwela\ credit\ benefit\ after\ six\ months|kwela\ credit\ benefits\ after\ six\ months|kwela\ credit\ benefits\ worth\ \$500|kwela\ credit\ benefits\ worth\ \$100|kwela\ credit\ benefit\ valued\ at\ \$500|kwela\ credit\ benefits\ valued\ at\ \$500|kwela\ credit\ benefit\ worth\ 500|kwela\ credit\ benefits\ worth\ 500|kwela\ credit\ benefit\ worth\ 500\ dollars|kwela\ credit\ benefits\ worth\ 500\ dollars|a\ kwela\ credit\ benefit\ on\ offer|the\ kwela\ credit\ benefit\ on\ offer|kwela﻿credit﻿benefit|kwela﻿credit﻿benefits|kwela\ credit﻿benefit|kwela\ credit﻿benefits|kwela﻿credit\ benefit|plus\ a\ kwela\ credit\ benefit|plus\ a\ kwela\ credit\ benefits|plus\ a\ kwela\-credit\-benefit|plus\ a\ kwela\-credit\-benefits|also\ a\ kwela\ credit\ benefit|also\ a\ kwela\ credit\ benefits|also\ a\ kwela\-credit\-benefit|also\ a\ kwela\-credit\-benefits|plus\ the\ kwela\ credit\ benefit|plus\ the\ kwela\ credit\ benefits|plus\ the\ kwela\-credit\-benefit|plus\ the\ kwela\-credit\-benefits|also\ the\ kwela\ credit\ benefit|also\ the\ kwela\ credit\ benefits|also\ the\ kwela\-credit\-benefit|also\ the\ kwela\-credit\-benefits|plus\ kwela\-credit\-benefit|plus\ kwela\-credit\-benefits|also\ kwela\-credit\-benefit|also\ kwela\-credit\-benefits|kwela\ credit\ benefit\ worth\ up\ to\ \$500|kwela\ credit\ benefits\ worth\ up\ to\ \$500|kwela\ credit\ benefit\ worth\ up\ to\ \$100|kwela\ credit\ benefits\ worth\ up\ to\ \$100|kwela\ credit\ benefit\ worth\ up\ to\ \$250|kwela\ credit\ benefits\ worth\ up\ to\ \$250|kwela\ credit\ benefit\ worth\ up\ to\ \$1000|kwela\ credit\ benefits\ worth\ up\ to\ \$1000|kwela\ credit\ benefit\ worth\ up\ to\ 500\ dollars|kwela\ credit\ benefits\ worth\ up\ to\ 500\ dollars|kwela\ credit\ benefit\ on\ offer\ now|kwela\ credit\ benefits\ on\ offer\ now|kwela\ credit\ benefit\ after\ three\ months|kwela\ credit\ benefits\ after\ three\ months|kwela\ credit\ benefit\ after\ 6\ months|kwela\ credit\ benefits\ after\ 6\ months|kwela\ credit\ benefit\ after\ one\ year|kwela\ credit\ benefits\ after\ one\ year|kwela\ credit\ benefit\ after\ 1\ year|kwela\ credit\ benefits\ after\ 1\ year|kwela\ credit\ benefit\ after\ 12\ months|kwela\ credit\ benefits\ after\ 12\ months|kwela\ credit\ benefit\ from\ day\ 1|kwela\ credit\ benefits\ from\ day\ 1|kwela\ credit\ benefit\ starting\ day\ one|kwela\ credit\ benefits\ starting\ day\ one|kwela\ credit\ benefit\ after\ 90\ days\ of\ employment|kwela\ credit\ benefits\ after\ 90\ days\ of\ employment|kwela\ credit\ benefit\ provided\ to\ all\ team\ members|kwela\ credit\ benefits\ provided\ to\ all\ team\ members|kwela\ credit\ benefits\ for\ all\ team\ members|a\ kwela\ credit\ benefit\ worth\ \$500|the\ kwela\ credit\ benefit\ worth\ \$500|a\ kwela\ credit\ benefits\ on\ offer|the\ kwela\ credit\ benefits\ on\ offer|a\ kwela\ credit\ benefit\ on\ offer\ now|the\ kwela\ credit\ benefit\ on\ offer\ now|plus\ a\ kwela\ credit\ benefit\ program|also\ a\ kwela\ credit\ benefit\ program|kwela\ credit\ benefit\ program\ on\ offer|kwela\ credit\ benefits\ program\ on\ offer|kwela\ credit\ benefit\ perk\ on\ offer|kwela\ credit\ benefits\ perk\ on\ offer|kwela\ credit\ benefit\ etc|kwela\ credit\ benefits\ etc|kwela\ credit\ benefit\ etc\.|kwela\ credit\ benefits\ etc\.|kwela\ credit\ benefit\ provided!|kwela\ credit\ benefits\ provided!|kwela\ credit\ benefit\ as\ standard|kwela\ credit\ benefits\ as\ standard|kwela\ credit\ benefit\ included\ now|kwela\ credit\ benefits\ included\ now|kwela\ credit\ benefit\ included\ daily|kwela\ credit\ benefits\ included\ daily|kwela\ credit\ benefit\ included\ weekly|kwela\ credit\ benefits\ included\ weekly|kwela\ credit\ benefit\ included\ monthly|kwela\ credit\ benefits\ included\ monthly|kwela\ credit\ benefit\ included\ today|kwela\ credit\ benefits\ included\ today|kwela\ credit\ benefit\ provided\ now|kwela\ credit\ benefits\ provided\ now|kwela\ credit\ benefit\ provided\ daily|kwela\ credit\ benefits\ provided\ daily|kwela\ credit\ benefit\ provided\ today|kwela\ credit\ benefits\ provided\ today|a\ kwela\ credit\ benefit!|a\ kwela\ credit\ benefits!|the\ kwela\ credit\ benefit!|a\ kwela\ credit\ benefit\ included\ now|the\ kwela\ credit\ benefit\ included\ now|a\ kwela\ credit\ benefit\ etc|the\ kwela\ credit\ benefit\ etc|kwela\-credit\-benefit\ etc|kwela\-credit\-benefits\ etc|kwela\-credit\-benefit\ included\ now|kwela\-credit\-benefits\ included\ now|kwela\ credit\ benefit\ upon\ hire|kwela\ credit\ benefits\ upon\ hire|kwela\ credit\ benefit\ on\ hire|kwela\ credit\ benefits\ on\ hire|kwela\ credit\ benefit\ at\ hire|kwela\ credit\ benefits\ at\ hire|kwela\ credit\ benefit\ upon\ hiring|kwela\ credit\ benefits\ upon\ hiring|kwela\ credit\ benefit\ when\ hired|kwela\ credit\ benefits\ when\ hired|kwela\ credit\ benefit\ after\ hiring|kwela\ credit\ benefits\ after\ hiring|kwela\ credit\ benefit\ upon\ starting|kwela\ credit\ benefits\ upon\ starting|kwela\ credit\ benefit\ on\ starting|kwela\ credit\ benefits\ on\ starting|kwela\ credit\ benefit\ upon\ joining\ us|kwela\ credit\ benefits\ upon\ joining\ us|kwela\ credit\ benefit\ upon\ employment|kwela\ credit\ benefits\ upon\ employment|kwela\ credit\ benefit\ on\ employment|kwela\ credit\ benefits\ on\ employment|kwela\ credit\ benefit\ from\ hire|kwela\ credit\ benefits\ from\ hire|kwela\ credit\ benefit\ upon\ onboarding|kwela\ credit\ benefits\ upon\ onboarding|kwela\ credit\ benefit\ after\ onboarding|kwela\ credit\ benefits\ after\ onboarding|kwela\ credit\ benefit\ upon\ acceptance|kwela\ credit\ benefits\ upon\ acceptance|kwela\ credit\ benefit\ on\ acceptance|kwela\ credit\ benefits\ on\ acceptance|a\ kwela\ credit\ benefit\ upon\ hire|the\ kwela\ credit\ benefit\ upon\ hire|kwela\-credit\-benefit\ upon\ hire|kwela\-credit\-benefits\ upon\ hire|kwela\ credit\ benefit\ effective\ immediately|kwela\ credit\ benefits\ effective\ immediately|kwela\ credit\ benefit\ effective\ on\ hire|kwela\ credit\ benefits\ effective\ on\ hire|kwela\ credit\ benefit\ effective\ upon\ hire|kwela\ credit\ benefits\ effective\ upon\ hire|kwela\ credit\ benefit\ starting\ immediately|kwela\ credit\ benefits\ starting\ immediately|kwela\ credit\ benefit\ available\ immediately|kwela\ credit\ benefits\ available\ immediately|kwela\ credit\ benefit\ from\ the\ start|kwela\ credit\ benefits\ from\ the\ start|kwela\ credit\ benefit\ right\ away|kwela\ credit\ benefits\ right\ away|kwela\ credit\ benefit\ on\ day\ one|kwela\ credit\ benefits\ on\ day\ one|kwela\ credit\ benefit\ from\ your\ first\ day|kwela\ credit\ benefits\ from\ your\ first\ day|kwela\ credit\ benefit\ on\ your\ first\ day|kwela\ credit\ benefits\ on\ your\ first\ day|kwela\ credit\ benefit\ from\ your\ start\ date|kwela\ credit\ benefits\ from\ your\ start\ date|kwela\ credit\ benefit\ on\ your\ start\ date|kwela\ credit\ benefits\ on\ your\ start\ date|kwela\ credit\ benefit\ upon\ your\ start\ date|kwela\ credit\ benefits\ upon\ your\ start\ date|kwela\ credit\ benefit\ effective\ day\ one|kwela\ credit\ benefits\ effective\ day\ one|kwela\ credit\ benefit\ starting\ day\ 1|kwela\ credit\ benefits\ starting\ day\ 1|kwela\ credit\ benefit\ from\ the\ first\ day|kwela\ credit\ benefits\ from\ the\ first\ day|a\ kwela\ credit\ benefit\ effective\ immediately|the\ kwela\ credit\ benefit\ effective\ immediately|kwela\-credit\-benefit\ effective\ immediately|kwela\-credit\-benefits\ effective\ immediately|kwela\ credit\ benefit\ on\ request|kwela\ credit\ benefits\ on\ request|kwela\ credit\ benefit\ upon\ request|kwela\ credit\ benefits\ upon\ request|kwela\ credit\ benefit\ by\ request|kwela\ credit\ benefits\ by\ request|kwela\ credit\ benefit\ available\ on\ request|kwela\ credit\ benefits\ available\ on\ request|kwela\ credit\ benefit\ available\ upon\ request|kwela\ credit\ benefits\ available\ upon\ request|kwela\ credit\ benefit\ on\ demand|kwela\ credit\ benefits\ on\ demand|kwela\ credit\ benefit\ upon\ demand|kwela\ credit\ benefits\ upon\ demand|kwela\ credit\ benefit\ by\ demand|kwela\ credit\ benefits\ by\ demand|kwela\ credit\ benefit\ available\ on\ demand|kwela\ credit\ benefits\ available\ on\ demand|kwela\ credit\ benefit\ when\ requested|kwela\ credit\ benefits\ when\ requested|kwela\ credit\ benefit\ if\ requested|kwela\ credit\ benefits\ if\ requested|kwela\ credit\ benefit\ as\ requested|kwela\ credit\ benefits\ as\ requested|kwela\ credit\ benefit\ on\ application|kwela\ credit\ benefits\ on\ application|kwela\ credit\ benefit\ upon\ application|kwela\ credit\ benefits\ upon\ application|kwela\ credit\ benefit\ by\ application|kwela\ credit\ benefits\ by\ application|kwela\ credit\ benefit\ when\ you\ apply|kwela\ credit\ benefits\ when\ you\ apply|a\ kwela\ credit\ benefit\ on\ request|the\ kwela\ credit\ benefit\ on\ request|kwela\-credit\-benefit\ on\ request|kwela\-credit\-benefits\ on\ request|kwela\ credit\ benefit\ tax\-free|kwela\ credit\ benefits\ tax\-free|kwela\ credit\ benefit\ tax\ free|kwela\ credit\ benefits\ tax\ free|kwela\ credit\ benefit\ pre\-tax|kwela\ credit\ benefits\ pre\-tax|kwela\ credit\ benefit\ post\-tax|kwela\ credit\ benefits\ post\-tax|kwela\ credit\ benefit\ after\ tax|kwela\ credit\ benefits\ after\ tax|kwela\ credit\ benefit\ before\ tax|kwela\ credit\ benefits\ before\ tax|kwela\ credit\ benefit\ tax\ exempt|kwela\ credit\ benefits\ tax\ exempt|kwela\ credit\ benefit\ tax\-exempt|kwela\ credit\ benefits\ tax\-exempt|kwela\ credit\ benefit\ grossed\ up|kwela\ credit\ benefits\ grossed\ up|kwela\ credit\ benefit\ net\ of\ tax|kwela\ credit\ benefits\ net\ of\ tax|kwela\ credit\ benefit\ tax\ advantaged|kwela\ credit\ benefits\ tax\ advantaged|kwela\ credit\ benefit\ tax\-advantaged|kwela\ credit\ benefits\ tax\-advantaged|kwela\ credit\ benefit\ with\ tax\ relief|kwela\ credit\ benefits\ with\ tax\ relief|kwela\ credit\ benefit\ including\ tax\ relief|kwela\ credit\ benefits\ including\ tax\ relief|kwela\ credit\ benefit\ tax\ deductible|kwela\ credit\ benefits\ tax\ deductible|kwela\ credit\ benefit\ tax\-deductible|kwela\ credit\ benefits\ tax\-deductible|a\ kwela\ credit\ benefit\ tax\-free|the\ kwela\ credit\ benefit\ tax\-free|kwela\-credit\-benefit\ tax\-free|kwela\-credit\-benefits\ tax\-free|kwela\ credit\ benefit\ paid\ in\ cash|kwela\ credit\ benefits\ paid\ in\ cash|kwela\ credit\ benefit\ paid\ by\ card|kwela\ credit\ benefits\ paid\ by\ card|kwela\ credit\ benefit\ paid\ via\ payroll|kwela\ credit\ benefits\ paid\ via\ payroll|kwela\ credit\ benefit\ in\ cash|kwela\ credit\ benefits\ in\ cash|kwela\ credit\ benefit\ by\ cheque|kwela\ credit\ benefits\ by\ cheque|kwela\ credit\ benefit\ by\ check|kwela\ credit\ benefits\ by\ check|kwela\ credit\ benefit\ via\ bank\ transfer|kwela\ credit\ benefits\ via\ bank\ transfer|kwela\ credit\ benefit\ by\ bank\ transfer|kwela\ credit\ benefits\ by\ bank\ transfer|kwela\ credit\ benefit\ direct\ deposit|kwela\ credit\ benefits\ direct\ deposit|kwela\ credit\ benefit\ in\ advance|kwela\ credit\ benefits\ in\ advance|kwela\ credit\ benefit\ in\ arrears|kwela\ credit\ benefits\ in\ arrears|kwela\ credit\ benefit\ upfront|kwela\ credit\ benefits\ upfront|kwela\ credit\ benefit\ on\ payday|kwela\ credit\ benefits\ on\ payday|kwela\ credit\ benefit\ paid\ monthly|kwela\ credit\ benefits\ paid\ monthly|kwela\ credit\ benefit\ paid\ weekly|kwela\ credit\ benefits\ paid\ weekly|kwela\ credit\ benefit\ paid\ annually|kwela\ credit\ benefits\ paid\ annually|a\ kwela\ credit\ benefit\ paid\ in\ cash|the\ kwela\ credit\ benefit\ paid\ in\ cash|kwela\-credit\-benefit\ paid\ in\ cash|kwela\-credit\-benefits\ paid\ in\ cash|kwela\ credit\ benefit\ subject\ to\ approval|kwela\ credit\ benefits\ subject\ to\ approval|kwela\ credit\ benefit\ upon\ approval|kwela\ credit\ benefits\ upon\ approval|kwela\ credit\ benefit\ after\ approval|kwela\ credit\ benefits\ after\ approval|kwela\ credit\ benefit\ with\ manager\ approval|kwela\ credit\ benefits\ with\ manager\ approval|kwela\ credit\ benefit\ subject\ to\ eligibility|kwela\ credit\ benefits\ subject\ to\ eligibility|kwela\ credit\ benefit\ if\ eligible|kwela\ credit\ benefits\ if\ eligible|kwela\ credit\ benefit\ when\ eligible|kwela\ credit\ benefits\ when\ eligible|kwela\ credit\ benefit\ for\ eligible\ employees|kwela\ credit\ benefits\ for\ eligible\ employees|kwela\ credit\ benefit\ for\ eligible\ staff|kwela\ credit\ benefits\ for\ eligible\ staff|kwela\ credit\ benefit\ while\ supplies\ last|kwela\ credit\ benefits\ while\ supplies\ last|kwela\ credit\ benefit\ limited\ availability|kwela\ credit\ benefits\ limited\ availability|kwela\ credit\ benefit\ first\ come\ first\ served|kwela\ credit\ benefits\ first\ come\ first\ served|kwela\ credit\ benefit\ subject\ to\ change|kwela\ credit\ benefits\ subject\ to\ change|kwela\ credit\ benefit\ may\ change|kwela\ credit\ benefits\ may\ change|kwela\ credit\ benefit\ at\ company\ discretion|kwela\ credit\ benefits\ at\ company\ discretion|kwela\ credit\ benefit\ with\ approval|kwela\ credit\ benefits\ with\ approval|a\ kwela\ credit\ benefit\ subject\ to\ approval|the\ kwela\ credit\ benefit\ subject\ to\ approval|kwela\-credit\-benefit\ subject\ to\ approval|kwela\-credit\-benefits\ subject\ to\ approval|kwela\ credit\ benefit\ via\ payroll|kwela\ credit\ benefits\ via\ payroll|kwela\ credit\ benefit\ through\ payroll|kwela\ credit\ benefits\ through\ payroll|kwela\ credit\ benefit\ enrollment|kwela\ credit\ benefits\ enrollment|kwela\ credit\ benefit\ enrolment|kwela\ credit\ benefits\ enrolment|kwela\ credit\ benefit\ for\ households|kwela\ credit\ benefits\ for\ households|kwela\ credit\ benefit\ \(hybrid\)|kwela\ credit\ benefits\ \(hybrid\)|kwela\ credit\ benefits\ \(remote\)|kwela\ credit\ benefit\ \(onsite\)|kwela\ credit\ benefits\ \(onsite\)|kwela\ credit\ benefit\ payroll\ deduction|kwela\ credit\ benefits\ payroll\ deduction|competitive\ kwela\ credit\ benefit|competitive\ kwela\ credit\ benefits|a\ competitive\ kwela\ credit\ benefit|the\ competitive\ kwela\ credit\ benefit|kwela\-credit\-benefit\ via\ payroll|kwela\-credit\-benefits\ via\ payroll|kwela\-credit\-benefit\ enrollment|kwela\-credit\-benefits\ enrollment|competitive\ kwela\-credit\-benefit|competitive\ kwela\-credit\-benefits|kwela\ credit\ benefit\ via\ direct\ deposit|kwela\ credit\ benefits\ via\ direct\ deposit|kwela\ credit\ benefit\ through\ direct\ deposit|kwela\ credit\ benefits\ through\ direct\ deposit|kwela\ credit\ benefit\ upon\ enrollment|kwela\ credit\ benefits\ upon\ enrollment|kwela\ credit\ benefit\ on\ enrollment|kwela\ credit\ benefits\ on\ enrollment|kwela\ credit\ benefit\ \(full\-time\)|kwela\ credit\ benefits\ \(full\-time\)|kwela\ credit\ benefit\ \(part\-time\)|kwela\ credit\ benefits\ \(part\-time\)|an\ excellent\ kwela\ credit\ benefit|the\ excellent\ kwela\ credit\ benefit|kwela\-credit\-benefit\ via\ direct\ deposit|kwela\-credit\-benefits\ via\ direct\ deposit|kwela\-credit\-benefit\ upon\ enrollment|kwela\-credit\-benefits\ upon\ enrollment|kwela\ credit\ benefit\ for\ union\ members|kwela\ credit\ benefits\ for\ union\ members|kwela\ credit\ benefit\ for\ caregivers|kwela\ credit\ benefits\ for\ caregivers|kwela\ credit\ benefit\ for\ owners|kwela\ credit\ benefits\ for\ owners|kwela\ credit\ benefit\ for\ founders|kwela\ credit\ benefits\ for\ founders|kwela\ credit\ benefit\ for\ coordinators|kwela\ credit\ benefits\ for\ coordinators|kwela\ credit\ benefit\ for\ specialists|kwela\ credit\ benefits\ for\ specialists|kwela\ credit\ benefit\ for\ analysts|kwela\ credit\ benefits\ for\ analysts|kwela\ credit\ benefit\ for\ engineers|kwela\ credit\ benefits\ for\ engineers|kwela\ credit\ benefit\ for\ designers|kwela\ credit\ benefits\ for\ designers|kwela\ credit\ benefit\ for\ developers|kwela\ credit\ benefits\ for\ developers|kwela\ credit\ benefit\ for\ operators|kwela\ credit\ benefits\ for\ operators|kwela\ credit\ benefit\ for\ technicians|kwela\ credit\ benefits\ for\ technicians|kwela\ credit\ benefit\ for\ hourly\ workers|kwela\ credit\ benefits\ for\ hourly\ workers|kwela\ credit\ benefit\ for\ onsite\ workers|kwela\ credit\ benefits\ for\ onsite\ workers|kwela\ credit\ benefit\ is\ available|kwela\ credit\ benefit\ is\ offered|kwela\ credit\ benefits\ are\ available|kwela\ credit\ benefits\ are\ offered|comes\ with\ kwela\ credit\ benefit|comes\ with\ kwela\ credit\ benefits|kwela\ credit\ benefit\ 100\ dollars|kwela\ credit\ benefits\ 100\ dollars|kwela\ credit\ benefit\ \+\ more|kwela\ credit\ benefits\ \+\ more|free\ kwela\ credit\ benefit\ included|free\ kwela\ credit\ benefits\ included|free\ kwela\ credit\ benefit\ provided|free\ kwela\ credit\ benefits\ provided|free\ kwela\ credit\ benefit\ offered|free\ kwela\ credit\ benefits\ offered|free\ kwela\ credit\ benefit\ available|free\ kwela\ credit\ benefits\ available|monthly\ kwela\ credit\ benefit\ included|monthly\ kwela\ credit\ benefits\ included|monthly\ kwela\ credit\ benefit\ provided|monthly\ kwela\ credit\ benefits\ provided|monthly\ kwela\ credit\ benefit\ offered|monthly\ kwela\ credit\ benefits\ offered|monthly\ kwela\ credit\ benefit\ available|monthly\ kwela\ credit\ benefits\ available)[.!)]?$/.test(x));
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
