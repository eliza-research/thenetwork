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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:rounders\ ticket\ benefit|rounders\ ticket\ benefit\ program|rounders\ ticket\ provided\ benefit|rounders\ ticket\ allowance\ benefit|rounders\ ticket\ stipend\ benefit|rounders\ ticket\ coverage\ benefit|rounders\ ticket\ perk\ benefit\ program|rounders\ ticket\ access\ benefit\ program|rounders\ ticket\ benefit\ provided|employee\ rounders\ ticket\ benefit|rounders\ ticket\ benefit\ program\ provided|rounders\ ticket\ benefits|rounders\ ticket\ benefit\ included|rounders\ ticket\ benefit\ package|includes\ rounders\ ticket\ benefit|free\ rounders\ ticket\ benefit|rounders\ ticket\ benefit\-program|rounders\-ticket\ benefit\-program|rounders\ ticket\ benefit\ plan|rounders\ ticket\ benefit\ offered|rounders\ ticket\ benefits\ program|rounders\ ticket\-benefit|rounders\-ticket\ benefit|rounders\-ticket\-benefit|rounders\ ticket\-benefit\ program|rounders\ ticket\ benefits\ package|employee\ rounders\ ticket\ benefits|rounders\ ticket\ benefits\ included|rounders\-ticket\ benefits|rounders\ ticket\ benefits\ plan|rounders\ ticket\ benefits\ offered|includes\ rounders\ ticket\ benefits|free\ rounders\ ticket\ benefits|a\ rounders\ ticket\ benefit|the\ rounders\ ticket\ benefit|\(rounders\ ticket\ benefit\)|rounders\ ticket\ benefit\?|rounders\ ticket\ benefit:|rounders–ticket\ benefit|a\ rounders\ ticket\ benefits|the\ rounders\ ticket\ benefits|free\ rounders\ ticket\ benefits\ program|includes\ rounders\ ticket\ benefit\ program|free\ rounders\ ticket\ benefit\ program|rounders\ ticket\ benefit\ available|rounders\ ticket\ benefits\ available|our\ rounders\ ticket\ benefit|with\ rounders\ ticket\ benefit|rounders\ ticket–benefit|rounders\ ticket\ benefit\ for\ employees|rounders\ ticket\ benefits\ for\ employees|rounders\ ticket\ benefit\ for\ staff|rounders\ ticket\ benefits\ for\ staff|rounders\ ticket\ benefit\ for\ all\ staff|rounders\ ticket\ benefits\ for\ all\ staff|rounders—ticket\ benefit|rounders\ ticket—benefit|rounders—ticket\ benefits|rounders\ ticket—benefits|rounders–ticket\ benefits|rounders\ ticket–benefits|rounders\ ticket\-benefits|rounders\-ticket\-benefits|rounders\ ticket\-benefits\ program|rounders\-ticket\ benefits\ program|rounders\ ticket\ benefit\ for\ all\ employees|rounders\ ticket\ benefits\ for\ all\ employees|rounders\-ticket\ benefit\ program|rounders\-ticket\ benefit\ plan|rounders\-ticket\ benefits\ plan|rounders\ ticket\ benefit\ programs|rounders\ ticket\ benefits\ programs|rounders\ ticket\ benefits\-program|rounders–ticket\ benefit\ program|rounders—ticket\ benefit\ program|a\ rounders\ ticket\ benefit\ program|the\ rounders\ ticket\ benefit\ program|a\ rounders\ ticket\ benefits\ program|rounders–ticket–benefit|rounders–ticket–benefits|rounders—ticket—benefit|rounders\ ticket\ benefit\ for\ team|rounders\ ticket\ benefits\ for\ team|rounders\ ticket\ benefit\ for\ the\ team|rounders\ ticket\ benefits\ for\ the\ team|including\ rounders\ ticket\ benefit|including\ rounders\ ticket\ benefits|includes\ a\ rounders\ ticket\ benefit|includes\ the\ rounders\ ticket\ benefit|including\ a\ rounders\ ticket\ benefit|including\ the\ rounders\ ticket\ benefit|your\ rounders\ ticket\ benefit|rounders\ ticket\ benefit\ packages|rounders\ ticket\ benefit\ plans|rounders\ ticket\ benefits\ packages|rounders\ ticket\ benefits\ plans|rounders\ ticket\ benefit\ for\ everyone|rounders\ ticket\ benefits\ for\ everyone|rounders\ ticket\ benefit\ for\ members|rounders\ ticket\ benefit\ for\ workers|rounders—ticket—benefits|rounders\ ticket\ benefit\ for\ team\ members|rounders\ ticket\ benefit\ for\ colleagues|rounders\ ticket\ benefits\ for\ colleagues|rounders\ ticket\ benefit\ for\ teammates|rounders\ ticket\ benefits\ for\ teammates|rounders\ ticket\ benefits\ for\ workers|rounders\ ticket\ benefit\ for\ all\ workers|rounders\ ticket\ benefit\ for\ personnel|rounders\ ticket\ benefits\ for\ personnel|rounders\ ticket\ benefits\ for\ all\ workers|rounders\ ticket\ benefits\ for\ all\ members|rounders\ ticket\ benefit\ for\ all\ members|rounders\ ticket\ benefit\ program\ for\ employees|rounders\ ticket\ benefits\ program\ for\ employees|rounders\ ticket\ benefit\ plan\ for\ staff|rounders\ ticket\ benefits\ plan\ for\ staff|rounders\ ticket\ benefit\ program\ for\ staff|rounders\ ticket\ benefit\ plan\ for\ employees|rounders\ ticket\ benefits\ program\ for\ staff|rounders\ ticket\ benefits\ plan\ for\ employees|rounders\ ticket\ benefit\ for\ our\ staff|rounders\ ticket\ benefits\ for\ our\ staff|rounders\ ticket\ benefit\ for\ our\ team|rounders\ ticket\ benefits\ for\ our\ team|rounders\ ticket\ benefit\ for\ our\ employees|employee\ rounders\ ticket\ benefit\ program|employee\ rounders\ ticket\ benefits\ program|employee\ rounders\ ticket\ benefit\ plan|employees\ rounders\ ticket\ benefit\ program|staff\ rounders\ ticket\ benefit\ program|monthly\ rounders\ ticket\ benefit|monthly\ rounders\ ticket\ benefits|monthly\ rounders\ ticket\ benefit\ program|monthly\ rounders\ ticket\ benefits\ program|monthly\ rounders\ ticket\ benefit\ plan|monthly\ rounders\ ticket\ benefits\ plan|free\ rounders\ ticket\ benefit\ plan|free\ rounders\ ticket\ benefits\ plan|rounders\ ticket\ benefit\ plan\ provided|rounders\ ticket\ benefits\ plan\ provided|rounders\ ticket\ benefit\ package\ provided|our\ rounders\ ticket\ benefits|rounders\-ticket\ benefit\ for\ staff|rounders\-ticket\ benefits\ for\ staff|rounders\-ticket\ benefit\ for\ employees|rounders\-ticket\ benefit\ for\ team|rounders\-ticket\ benefit\ for\ all\ employees|rounders\-ticket\ benefit\ for\ all\ staff|rounders\ ticket\ benefit\ for\ contractors|rounders\ ticket\ benefits\ for\ contractors|rounders\ ticket\ benefit\ scheme|rounders\ ticket\ benefits\ scheme|a\ rounders\-ticket\-benefit|a\ rounders\-ticket\ benefit|a\ rounders\ ticket\-benefit|the\ rounders\-ticket\-benefit|the\ rounders\-ticket\ benefits|the\ rounders\ ticket\-benefits|the\ rounders\-ticket\-benefits|rounders\-ticket\ benefits\ programs|rounders\-ticket\-benefits\ programs|rounders\ ticket\-benefits\ programs|annual\ rounders\ ticket\ benefit|annual\ rounders\ ticket\ benefits|annual\ rounders\ ticket\ benefit\ program|annual\ rounders\ ticket\ benefit\ plan|rounders\ ticket\ benefit\ for\ interns|rounders\ ticket\ benefits\ for\ interns|rounders\ ticket\ benefit\ program\ for\ interns|generous\ rounders\ ticket\ benefit|generous\ rounders\ ticket\ benefits|rounders\ ticket\ benefit\ for\ you|rounders\ ticket\ benefits\ for\ you|with\ a\ rounders\ ticket\ benefit|with\ a\ rounders\ ticket\ benefits|rounders\ ticket\ benefit\ program\ for\ team|rounders\ ticket\ benefits\ program\ for\ team|rounders\ ticket\ benefit\ plan\ for\ team|rounders\ ticket\ benefits\ plan\ for\ team|rounders\ ticket\ benefit\ program\ for\ the\ team|rounders\ ticket\ benefit\ plan\ for\ the\ team|rounders\ ticket\ benefit\ program\ for\ our\ team|rounders\ ticket\ benefit\ plan\ for\ our\ team|rounders\ ticket\ benefit\ package\ for\ team|rounders\ ticket\ benefits\ package\ for\ team|rounders\ ticket\ benefit\ programs\ for\ team|rounders\ ticket\ benefit\ plans\ for\ team|rounders\ ticket\ benefit\ for\ new\ hires|rounders\ ticket\ benefits\ for\ new\ hires|rounders\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ rounders\ ticket\ benefit|quarterly\ rounders\ ticket\ benefits|quarterly\ rounders\ ticket\ benefit\ program|quarterly\ rounders\ ticket\ benefit\ plan|rounders\ tickets\ benefit|rounders\ tickets\ benefits|rounders\ ticket\ benefit\ monthly|rounders\ ticket\ benefits\ monthly|wellness\ rounders\ ticket\ benefit|rounders\ ticket\ benefit\.\.\.|rounders\ ticket\ benefit\ program\ for\ all\ employees|rounders\ ticket\ benefit\ plan\ for\ all\ staff|rounders\ ticket\ benefit\ package\ for\ employees|rounders\ ticket\ benefit\ program\ for\ contractors|rounders\ ticket\ benefit\ scheme\ for\ employees|rounders\ ticket\ benefit\ for\ all\ team\ members|rounders\ ticket\ benefit\ available\ for\ employees|rounders\ ticket\ benefit\ included\ for\ staff|rounders\ ticket\ benefit\ stipend|rounders\ ticket\ benefit\ of\ \$100|rounders\ ticket\ benefits\ program\ for\ all\ employees|rounders\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ rounders\ ticket\ benefit|free\ monthly\ rounders\ ticket\ benefits|monthly\ free\ rounders\ ticket\ benefit|free\ weekly\ rounders\ ticket\ benefit|free\ annual\ rounders\ ticket\ benefit|free\ quarterly\ rounders\ ticket\ benefit|weekly\ rounders\ ticket\ benefit|weekly\ rounders\ ticket\ benefits|daily\ rounders\ ticket\ benefit|daily\ rounders\ ticket\ benefits|generous\ rounders\ ticket\ benefit\ program|generous\ rounders\ ticket\ benefits\ program|generous\ rounders\ ticket\ benefit\ plan|generous\ rounders\ ticket\ benefit\ package|monthly\ rounders\ ticket\ benefit\ package|monthly\ rounders\ ticket\ benefits\ package|annual\ rounders\ ticket\ benefit\ package|quarterly\ rounders\ ticket\ benefit\ package|weekly\ rounders\ ticket\ benefit\ package|monthly\ rounders\ ticket\ stipend\ benefit|rounders\ ticket\ benefit\ entitlement|rounders\ ticket\ benefits\ entitlement|rounders\ ticket\ benefit\ offer|rounders\ ticket\ benefits\ offer|rounders\ ticket\ benefit\ perk|rounders\ ticket\ benefits\ perk|rounders\ ticket\ benefit\ available\ for\ staff|rounders\ ticket\ benefit\ \(included\)|rounders\ ticket\ benefits\ \(included\)|free\ rounders\ ticket\ benefit\ for\ staff|free\ rounders\ ticket\ benefits\ for\ staff|free\ rounders\ ticket\ benefit\ for\ employees|free\ rounders\ ticket\ benefits\ for\ employees|free\ rounders\ ticket\ benefit\ for\ team|free\ rounders\ ticket\ benefit\ for\ all\ staff|free\ rounders\ ticket\ benefit\ for\ our\ staff|free\ rounders\ ticket\ benefit\ for\ our\ team|our\ rounders\ ticket\ benefit\ program|our\ rounders\ ticket\ benefits\ program|our\ rounders\ ticket\ benefit\ plan|our\ rounders\ ticket\ benefits\ plan|our\ rounders\ ticket\ benefit\ package|our\ rounders\ ticket\ benefits\ package|your\ rounders\ ticket\ benefit\ program|your\ rounders\ ticket\ benefit\ plan|rounders\ ticket\ benefit\ for\ remote\ staff|rounders\ ticket\ benefits\ for\ remote\ staff|rounders\ ticket\ benefit\ for\ remote\ employees|rounders\ ticket\ benefits\ for\ remote\ employees|rounders\ ticket\ benefit\ for\ remote\ team|rounders\ ticket\ benefit\ for\ remote\ workers|rounders\ ticket\ benefit\ for\ remote\ team\ members|remote\ rounders\ ticket\ benefit|remote\ rounders\ ticket\ benefits|remote\ rounders\ ticket\ benefit\ program|rounders\ ticket\ benefit\ for\ hybrid\ staff|rounders\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ rounders\ ticket\ benefit|rounders\ ticket\ benefit\ for\ on\-site\ staff|staff\ rounders\ ticket\ benefit|staff\ rounders\ ticket\ benefits|rounders\ ticket\ benefit\ schemes|rounders\ ticket\ benefits\ schemes|rounders\ ticket\ benefit\ of\ \$50|rounders\ ticket\ benefits\ of\ \$50|rounders\ ticket\ benefit\ of\ \$25|rounders\ ticket\ benefit\ of\ \$200|monthly\ free\ rounders\ ticket\ benefits|free\ monthly\ rounders\ ticket\ benefit\ program|with\ rounders\ ticket\ benefits|with\ the\ rounders\ ticket\ benefit|with\ the\ rounders\ ticket\ benefits|our\ rounders\ ticket\ benefit\ for\ staff|our\ rounders\ ticket\ benefits\ for\ staff|our\ rounders\ ticket\ benefit\ for\ employees|our\ rounders\ ticket\ benefit\ for\ team|your\ rounders\ ticket\ benefit\ for\ staff|rounders\ ticket\ benefits\ provided|rounders\ ticket\ benefit\ provided\ for\ staff|weekly\ rounders\ ticket\ benefit\ program|weekly\ rounders\ ticket\ benefits\ program|weekly\ rounders\ ticket\ benefit\ plan|daily\ rounders\ ticket\ benefit\ program|rounders\ ticket\ benefit\ for\ part\-timers|rounders\ ticket\ benefits\ for\ part\-timers|rounders\ ticket\ benefit\ for\ part\-time\ staff|rounders\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ rounders\ ticket\ benefit|complimentary\ rounders\ ticket\ benefits|rounders\ ticket\ benefit\ for\ vendors|rounders\ ticket\ benefits\ for\ vendors|rounders\ ticket\ benefit\ onsite|rounders\ ticket\ benefits\ onsite|rounders\ ticket\ benefit\ on\-site|rounders\ ticket\ benefit\ for\ seasonal\ staff|rounders\ ticket\ benefits\ for\ seasonal\ staff|rounders\ ticket\ benefit\ for\ temporary\ staff|rounders\ ticket\ benefits\ for\ temporary\ staff|rounders\ ticket\ benefit\ for\ contract\ staff|rounders\ ticket\ benefits\ for\ contract\ staff|rounders\ ticket\ benefits\ for\ on\-site\ staff|rounders\ ticket\ benefits\ for\ on\-site\ employees|rounders\ ticket\ benefits\ for\ hybrid\ staff|rounders\ ticket\ benefits\ for\ hybrid\ employees|rounders\ ticket\ benefit\ for\ hybrid\ team|rounders\ ticket\ benefits\ for\ hybrid\ team|rounders\ ticket\ benefits\ for\ remote\ workers|rounders\ ticket\ benefit\ for\ on\-site\ team|rounders\ ticket\ benefits\ for\ on\-site\ team|rounders\ ticket\ benefit\ for\ on\-site\ workers|rounders\ ticket\ benefits\ for\ on\-site\ workers|rounders\ ticket\ benefit\ included\ for\ everyone|rounders\ ticket\ benefits\ included\ for\ everyone|rounders\ ticket\ benefit\ \(free\)|rounders\ ticket\ benefits\ \(free\)|rounders\ ticket\ benefit\ for\ seasonal\ employees|rounders\ ticket\ benefit\ for\ temporary\ employees|seasonal\ rounders\ ticket\ benefit|temporary\ rounders\ ticket\ benefit|rounders\ ticket\ benefit\ for\ seasonal\ workers|rounders\ ticket\ benefits\ for\ seasonal\ workers|rounders\ ticket\ benefit\ for\ contract\ workers|rounders\ ticket\ benefits\ for\ contract\ workers|rounders\ ticket\ benefit\ for\ hybrid\ workers|rounders\ ticket\ benefits\ for\ hybrid\ workers|rounders\ ticket\ benefit\ options|rounders\ ticket\ benefits\ options|rounders\ ticket\ benefit\ option|rounders\ ticket\ benefit\ for\ volunteers|rounders\ ticket\ benefits\ for\ volunteers|rounders\ ticket\ benefits\?|rounders\ ticket\ benefits:|rounders\ ticket\ benefits\.|rounders\ ticket\ benefits!|rounders\ ticket\ benefits\)|rounders\ ticket\ benefit\ included\ for\ all|employees\ rounders\ ticket\ benefit|employees\ rounders\ ticket\ benefits|a\ rounders\ ticket\ benefit\ for\ employees|a\ rounders\ ticket\ benefit\ for\ staff|the\ rounders\ ticket\ benefit\ for\ employees|the\ rounders\ ticket\ benefit\ for\ staff|rounders\ ticket\ benefit\ for\ the\ whole\ team|rounders\ ticket\ benefits\ for\ the\ whole\ team|rounders\ ticket\ benefit\ for\ everybody|rounders\ ticket\ benefits\ for\ everybody|paid\ rounders\ ticket\ benefit|paid\ rounders\ ticket\ benefits|rounders\ ticket\ benefit\ reimbursement|rounders\ ticket\ benefits\ reimbursement|rounders\ ticket\ benefit\ for\ new\ staff|rounders\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ rounders\ ticket\ benefit|includes\ generous\ rounders\ ticket\ benefit|rounders\ ticket\ benefit\ for\ new\ employees|rounders\ ticket\ benefits\ for\ new\ employees|rounders\ ticket\ benefit\ for\ all|rounders\ ticket\ benefits\ for\ all|rounders\ ticket\ benefit\ for\ the\ staff|rounders\ ticket\ benefits\ for\ the\ staff|rounders\ ticket\ benefit\ for\ the\ employees|rounders\ ticket\ benefits\ for\ the\ employees|rounders\ ticket\ benefit\ for\ people|rounders\ ticket\ benefits\ for\ people|rounders\ ticket\ benefit\ for\ the\ office|rounders\ ticket\ benefits\ for\ the\ office|offers\ rounders\ ticket\ benefit|offers\ rounders\ ticket\ benefits|rounders\ ticket\ benefit\ at\ no\ cost|rounders\ ticket\ benefits\ at\ no\ cost|rounders\ ticket\ benefit\ annually|rounders\ ticket\ benefits\ annually|rounders\ ticket\ benefit\ yearly|rounders\ ticket\ benefits\ yearly|rounders\ ticket\ benefit\ for\ staff\ members|rounders\ ticket\ benefits\ for\ staff\ members|rounders\ ticket\ benefit\ of\ \$75|rounders\ ticket\ benefit\ of\ \$150|rounders\ ticket\ benefit\ of\ \$1000|yearly\ rounders\ ticket\ benefit|yearly\ rounders\ ticket\ benefits|we\ offer\ a\ rounders\ ticket\ benefit|we\ offer\ rounders\ ticket\ benefit|rounders\ ticket\ benefit\ applies|rounders\ ticket\ benefits\ apply|rounders\ ticket\ benefit\ eligibility|rounders\ ticket\ benefits\ eligibility|rounders\ ticket\ benefit\ for\ freelancers|rounders\ ticket\ benefits\ for\ freelancers|rounders\ ticket\ benefit\ for\ gig\ workers|rounders\ ticket\ benefit\ for\ shift\ workers|rounders\ ticket\ benefit\ for\ night\ staff|rounders\ ticket\ benefit\ for\ weekend\ staff|rounders\ ticket\ benefit\ for\ hourly\ staff|rounders\ ticket\ benefit\ for\ managers|rounders\ ticket\ benefit\ for\ directors|rounders\ ticket\ benefit\ for\ drivers|rounders\ ticket\ benefit\ for\ nurses|rounders\ ticket\ benefit\ for\ trainees|rounders\ ticket\ benefit\ for\ part\-time\ workers|rounders\ ticket\ benefits\ for\ part\-time\ workers|rounders\ ticket\ benefit\ for\ full\-time\ workers|rounders\ ticket\ benefits\ for\ full\-time\ workers|rounders\ ticket\ benefit\ for\ our\ contractors|rounders\ ticket\ benefits\ for\ our\ contractors|rounders\ ticket\ benefit\ of\ \$250|rounders\ ticket\ benefit\ of\ \$300|rounders\ ticket\ benefit\ worth\ \$100|rounders\ ticket\ benefit\ worth\ \$500|rounders\ ticket\ benefit\ up\ to\ \$100|rounders\ ticket\ benefits\ up\ to\ \$100|rounders\ ticket\ benefit\ \(monthly\)|rounders\ ticket\ benefits\ \(monthly\)|rounders\ ticket\ benefit\ \(remote\)|rounders\ ticket\ benefit\ \(for\ employees\)|rounders\ ticket\ benefit\ subsidy|rounders\ ticket\ benefit\ discount|rounders\ ticket\ benefit\ voucher|subsidized\ rounders\ ticket\ benefit|subsidized\ rounders\ ticket\ benefits|company\ rounders\ ticket\ benefit|company\ rounders\ ticket\ benefits|rounders\ ticket\ benefit\ –\ program|rounders\ ticket\ benefit\ –\ included|rounders\ ticket\ benefit!!|rounders\ ticket\ benefits!!|rounders\ ticket\ benefit!\?|rounders\ ticket\ benefit\ for\ students|rounders\ ticket\ benefits\ for\ students|rounders\ ticket\ benefit\ for\ learners|rounders\ ticket\ benefits\ for\ learners|rounders\ ticket\ benefit\ for\ pupils|rounders\ ticket\ benefit\ for\ teachers|rounders\ ticket\ benefit\ for\ parents|rounders\ ticket\ benefit\ for\ graduates|rounders\ ticket\ benefit\ for\ alumni|rounders\ ticket\ benefit\ for\ a\ student|student\ rounders\ ticket\ benefit|student\ rounders\ ticket\ benefits|rounders\ ticket\ benefit\ credit|rounders\ ticket\ benefits\ credit|rounders\ ticket\ benefit\ credits|rounders\ ticket\ benefit\ worth\ \$250|rounders\ ticket\ benefits\ worth\ \$250|rounders\ ticket\ benefit\ worth\ \$50|rounders\ ticket\ benefit\ worth\ \$200|rounders\ ticket\ benefit\ worth\ \$75|rounders\ ticket\ benefit\ worth\ \$150|rounders\ ticket\ benefit\ of\ \$500|rounders\ ticket\ benefits\ of\ \$500|rounders\ ticket\ benefit\ up\ to\ \$250|rounders\ ticket\ benefits\ up\ to\ \$250|rounders\ ticket\ benefit\ allowance|rounders\ ticket\ benefits\ allowance|rounders\ ticket\ benefit\ cashback|rounders\ ticket\ benefit\ rebate|rounders\ ticket\ benefit\ refund|rounders\ ticket\ benefit\-programs|rounders\ ticket\ benefits\-programs|rounders\ ticket\ benefit\-plans|rounders\ ticket\ benefit\-packages|rounders\ ticket\ benefit–program|rounders\ ticket\ benefit–programs|rounders\ ticket\ benefit–plan|rounders\ ticket\ benefit–plans|rounders\ ticket\ benefit–package|rounders\ ticket\ benefit–packages|rounders\ ticket\ benefits–program|rounders\ ticket\ benefits–programs|rounders\ ticket\ benefit—program|rounders\ ticket\ benefit—programs|rounders\ ticket\ benefit—plan|rounders\ ticket\ benefit—package|rounders\ ticket\ benefit\ \(staff\)|rounders\ ticket\ benefits\ \(staff\)|rounders\ ticket\ benefit\ \(employees\)|rounders\ ticket\ benefit\ \(team\)|rounders\ ticket\ benefit\ \(all\ staff\)|rounders\ ticket\ benefit\ \(everyone\)|rounders\ ticket\ benefit\ \(for\ staff\)|no\ rounders\ ticket\ benefit|no\ rounders\ ticket\ benefits|rounders\ ticket\ benefit\ policy|rounders\ ticket\ benefits\ policy|rounders\ ticket\ benefit\ policies|rounders\ ticket\ benefits–plan|rounders\ ticket\ benefits–plans|rounders\ ticket\ benefits–package|rounders\ ticket\ benefits–packages|rounders\ ticket\ benefits—program|rounders\ ticket\ benefits—programs|rounders\ ticket\ benefits—plan|rounders\ ticket\ benefits—plans|rounders\ ticket\ benefits—package|rounders\ ticket\ benefits—packages|rounders\ ticket\ benefit—plans|rounders\ ticket\ benefit—packages|rounders\ ticket\ benefit\-perk|rounders\ ticket\ benefit\-perks|rounders\ ticket\ benefits\-perk|rounders\ ticket\ benefit\-scheme|rounders\ ticket\ benefit\-schemes|rounders\ ticket\ benefit\-option|rounders\ ticket\ benefit\-options|rounders\ ticket\ benefit\-policy|rounders\ ticket\ benefit\-policies|rounders\ ticket\ benefit\-entitlement|rounders\ ticket\ benefit\-reimbursement|rounders\ ticket\ benefit\-stipend|rounders\ ticket\ benefit\-allowance|a\ rounders\ ticket\ benefit\ plan|a\ rounders\ ticket\ benefit\ plans|a\ rounders\ ticket\ benefit\ package|a\ rounders\ ticket\ benefit\ packages|a\ rounders\ ticket\ benefits\ plan|a\ rounders\ ticket\ benefits\ package|a\ rounders\ ticket\ benefit\ perk|a\ rounders\ ticket\ benefit\ scheme|a\ rounders\ ticket\ benefit\ policy|the\ rounders\ ticket\ benefit\ plan|the\ rounders\ ticket\ benefit\ package|the\ rounders\ ticket\ benefits\ plan|the\ rounders\ ticket\ benefits\ package|the\ rounders\ ticket\ benefit\ perk|the\ rounders\ ticket\ benefit\ scheme|rounders\ ticket\ benefit\ today|rounders\ ticket\ benefits\ today|rounders\ ticket\ benefit\ now|rounders\ ticket\ benefits\ now|rounders\ ticket\ benefit\ plan\ today|rounders\ ticket\ benefit\ program\ today|rounders\ ticket\ benefit\ of\ \$400|rounders\ ticket\ benefits\ of\ \$400|rounders\ ticket\ benefit\ worth\ \$400|rounders\ ticket\ benefits\ worth\ \$400|rounders\ ticket\ benefit\ up\ to\ \$400|rounders\ ticket\ benefits\ up\ to\ \$400|rounders\ ticket\ benefit\ of\ \$600|rounders\ ticket\ benefits\ of\ \$600|rounders\ ticket\ benefit\ worth\ \$600|rounders\ ticket\ benefits\ worth\ \$600|rounders\ ticket\ benefit\ up\ to\ \$600|rounders\ ticket\ benefits\ up\ to\ \$600|rounders\ ticket\ benefit\ of\ \$800|rounders\ ticket\ benefits\ of\ \$800|rounders\ ticket\ benefit\ worth\ \$800|rounders\ ticket\ benefits\ worth\ \$800|rounders\ ticket\ benefit\ up\ to\ \$800|rounders\ ticket\ benefits\ up\ to\ \$800|rounders\ ticket\ benefit\ for\ dads|rounders\ ticket\ benefits\ for\ dads|rounders\ ticket\ benefit\ for\ fathers|rounders\ ticket\ benefits\ for\ fathers|rounders\ ticket\ benefits\ for\ parents|rounders\ ticket\ benefit\ for\ crew|rounders\ ticket\ benefits\ for\ crew|rounders\ ticket\ benefit\ for\ aides|rounders\ ticket\ benefits\ for\ aides|rounders\ ticket\ benefit\ for\ temps|rounders\ ticket\ benefits\ for\ temps|rounders\ ticket\ benefit\ for\ helpers|rounders\ ticket\ benefits\ for\ helpers|rounders\ ticket\ benefit\ for\ apprentices|rounders\ ticket\ benefits\ for\ apprentices|rounders\ ticket\ benefit\ for\ applicants|rounders\ ticket\ benefits\ for\ applicants|rounders\ ticket\ benefit\ for\ candidates|rounders\ ticket\ benefits\ for\ candidates|rounders\ ticket\ benefit\ for\ executives|rounders\ ticket\ benefits\ for\ executives|rounders\ ticket\ benefit\ bonus|rounders\ ticket\ benefits\ bonus|rounders\ ticket\ benefit\ grant|rounders\ ticket\ benefits\ grant|rounders\ ticket\ benefit\ points|rounders\ ticket\ benefits\ points|rounders\ ticket\ benefit\ reward|rounders\ ticket\ benefits\ reward|rounders\ ticket\ benefit\ coverage|rounders\ ticket\ benefits\ coverage|rounders\ ticket\ benefit\ fund|rounders\ ticket\ benefits\ fund|rounders\ ticket\ benefit\ support|rounders\ ticket\ benefits\ support|additional\ rounders\ ticket\ benefit|additional\ rounders\ ticket\ benefits|extra\ rounders\ ticket\ benefit|extra\ rounders\ ticket\ benefits|rounders\ ticket\ benefit\ \$400|rounders\ ticket\ benefits\ \$400|rounders\ ticket\ benefit\ \$600|rounders\ ticket\ benefits\ \$600|rounders\ ticket\ benefit\ \$800|rounders\ ticket\ benefits\ \$800|rounders\ ticket\ benefit\ \$900|rounders\ ticket\ benefits\ \$900|rounders\ ticket\ benefit\ of\ \$900|rounders\ ticket\ benefits\ of\ \$900|rounders\ ticket\ benefit\ worth\ \$900|rounders\ ticket\ benefits\ worth\ \$900|rounders\ ticket\ benefit\ up\ to\ \$900|rounders\ ticket\ benefits\ up\ to\ \$900|rounders\ ticket\ benefit\ for\ moms|rounders\ ticket\ benefits\ for\ moms|rounders\ ticket\ benefit\ for\ mothers|rounders\ ticket\ benefits\ for\ mothers|rounders\ ticket\ benefit\ for\ kids|rounders\ ticket\ benefits\ for\ kids|rounders\ ticket\ benefit\ for\ children|rounders\ ticket\ benefits\ for\ children|rounders\ ticket\ benefit\ for\ seniors|rounders\ ticket\ benefits\ for\ seniors|rounders\ ticket\ benefit\ for\ retirees|rounders\ ticket\ benefits\ for\ retirees|rounders\ ticket\ benefit\ for\ veterans|rounders\ ticket\ benefits\ for\ veterans|rounders\ ticket\ benefit\ for\ spouses|rounders\ ticket\ benefits\ for\ spouses|rounders\ ticket\ benefit\ for\ partners|rounders\ ticket\ benefits\ for\ partners|rounders\ ticket\ benefit\ for\ families|rounders\ ticket\ benefits\ for\ families|rounders\ ticket\ benefit\ for\ dependents|rounders\ ticket\ benefits\ for\ dependents|rounders\ ticket\ benefit\ card|rounders\ ticket\ benefits\ card|rounders\ ticket\ benefit\ pass|rounders\ ticket\ benefits\ pass|rounders\ ticket\ benefit\ access|rounders\ ticket\ benefits\ access|rounders\ ticket\ benefit\ entry|rounders\ ticket\ benefits\ entry|rounders\ ticket\ benefit\ \$1000|rounders\ ticket\ benefits\ \$1000|rounders\ ticket\ benefit\ worth\ \$1000|rounders\ ticket\ benefits\ worth\ \$1000|rounders\ ticket\ benefit\ up\ to\ \$1000|rounders\ ticket\ benefits\ up\ to\ \$1000|rounders\ ticket\ benefit\ \$125|rounders\ ticket\ benefits\ \$125|rounders\ ticket\ benefit\ \$175|rounders\ ticket\ benefits\ \$175|rounders\ ticket\ benefit\ for\ grandparents|rounders\ ticket\ benefits\ for\ grandparents|rounders\ ticket\ benefit\ for\ toddlers|rounders\ ticket\ benefits\ for\ toddlers|rounders\ ticket\ benefit\ for\ infants|rounders\ ticket\ benefits\ for\ infants|rounders\ ticket\ benefit\ for\ babies|rounders\ ticket\ benefits\ for\ babies|rounders\ ticket\ benefit\ for\ teens|rounders\ ticket\ benefits\ for\ teens|rounders\ ticket\ benefit\ for\ teenagers|rounders\ ticket\ benefits\ for\ teenagers|rounders\ ticket\ benefit\ for\ adults|rounders\ ticket\ benefits\ for\ adults|rounders\ ticket\ benefit\ for\ women|rounders\ ticket\ benefits\ for\ women|rounders\ ticket\ benefit\ for\ men|rounders\ ticket\ benefits\ for\ men|rounders\ ticket\ benefit\ for\ girls|rounders\ ticket\ benefits\ for\ girls|rounders\ ticket\ benefit\ for\ boys|rounders\ ticket\ benefits\ for\ boys|rounders\ ticket\ benefit\ ticket|rounders\ ticket\ benefits\ ticket|rounders\ ticket\ benefits\ voucher|rounders\ ticket\ benefit\ membership|rounders\ ticket\ benefits\ membership|rounders\ ticket\ benefit\ subscription|rounders\ ticket\ benefits\ subscription|rounders\ ticket\ benefit\ \$1500|rounders\ ticket\ benefits\ \$1500|rounders\ ticket\ benefit\ worth\ \$1500|rounders\ ticket\ benefits\ worth\ \$1500|rounders\ ticket\ benefit\ up\ to\ \$1500|rounders\ ticket\ benefits\ up\ to\ \$1500|rounders\ ticket\ benefit\ \$225|rounders\ ticket\ benefits\ \$225|rounders\ ticket\ benefit\ \$275|rounders\ ticket\ benefits\ \$275|rounders\ ticket\ benefit\ is\ included|rounders\ ticket\ benefits\ are\ included|rounders\ ticket\ benefit\ is\ provided|rounders\ ticket\ benefits\ are\ provided|rounders\ ticket\ benefit\ \-\ included|rounders\ ticket\ benefits\ \-\ included|rounders\ ticket\ benefit\ \-\ provided|rounders\ ticket\ benefits\ \-\ provided|a\ monthly\ rounders\ ticket\ benefit|a\ monthly\ rounders\ ticket\ benefits|the\ monthly\ rounders\ ticket\ benefit|rounders\ ticket\ benefit\ per\ month|rounders\ ticket\ benefits\ per\ month|rounders\ ticket\ benefit\ per\ year|rounders\ ticket\ benefits\ per\ year|rounders\ ticket\ benefit\ \(worth\ \$100\)|rounders\ ticket\ benefits\ \(worth\ \$100\)|rounders\ ticket\ benefit\ \&\ more|rounders\ ticket\ benefits\ \&\ more|rounders\ ticket\ benefit\ from\ day\ one|rounders\ ticket\ benefits\ from\ day\ one|rounders\ ticket\ benefit\ for\ every\ employee|rounders\ ticket\ benefits\ for\ every\ employee|rounders\ ticket\ benefit\ for\ each\ employee|rounders\ ticket\ benefits\ for\ each\ employee|rounders\ ticket\ benefit\ for\ every\ worker|rounders\ ticket\ benefits\ for\ every\ worker|rounders\ ticket\ benefit\ for\ each\ worker|rounders\ ticket\ benefits\ for\ each\ worker|rounders\ ticket\ benefit\ for\ employee|rounders\ ticket\ benefits\ for\ employee|rounders\ ticket\ benefit\ for\ worker|rounders\ ticket\ benefits\ for\ worker|rounders\ ticket\ benefit\ for\ all\ the\ staff|rounders\ ticket\ benefits\ for\ all\ the\ staff|rounders\ ticket\ benefit\ for\ all\ the\ employees|rounders\ ticket\ benefits\ for\ all\ the\ employees|rounders\ ticket\ benefit\ perks|rounders\ ticket\ benefits\ perks|rounders\ ticket\ benefit\ weekly|rounders\ ticket\ benefits\ weekly|rounders\ ticket\ benefit\ \$700|rounders\ ticket\ benefits\ \$700|rounders\ ticket\ benefit\ \$500|rounders\ ticket\ benefits\ \$500|rounders\ ticket\ benefit\ worth\ \$950|rounders\ ticket\ benefits\ worth\ \$950|rounders\ ticket\ benefit\ worth\ \$700|rounders\ ticket\ benefits\ worth\ \$700|rounders\ ticket\ benefit\ up\ to\ \$700|rounders\ ticket\ benefits\ up\ to\ \$700|rounders\ ticket\ benefit\ for\ sons|rounders\ ticket\ benefits\ for\ sons|rounders\ ticket\ benefit\ for\ daughters|rounders\ ticket\ benefits\ for\ daughters|rounders\ ticket\ benefit\ for\ siblings|rounders\ ticket\ benefits\ for\ siblings|rounders\ ticket\ benefit\ for\ brothers|rounders\ ticket\ benefits\ for\ brothers|rounders\ ticket\ benefit\ for\ sisters|rounders\ ticket\ benefits\ for\ sisters|rounders\ ticket\ benefit\ for\ husbands|rounders\ ticket\ benefits\ for\ husbands|rounders\ ticket\ benefit\ for\ wives|rounders\ ticket\ benefits\ for\ wives|rounders\ ticket\ benefit\ for\ grandchildren|rounders\ ticket\ benefits\ for\ grandchildren|rounders\ ticket\ benefit\ for\ nieces|rounders\ ticket\ benefits\ for\ nieces|rounders\ ticket\ benefit\ for\ nephews|rounders\ ticket\ benefits\ for\ nephews|rounders\ ticket\ benefit\ for\ uncles|rounders\ ticket\ benefits\ for\ uncles|rounders\ ticket\ benefit\ for\ aunts|rounders\ ticket\ benefits\ for\ aunts|rounders\ ticket\ benefit\ for\ cousins|rounders\ ticket\ benefits\ for\ cousins|rounders\ ticket\ benefit\ wallet|rounders\ ticket\ benefits\ wallet|rounders\ ticket\ benefit\ gift|rounders\ ticket\ benefits\ gift|rounders\ ticket\ benefit\ coupon|rounders\ ticket\ benefits\ coupon|rounders\ ticket\ benefit\ deal|rounders\ ticket\ benefits\ deal|rounders\ ticket\ benefit\ credit\ card|rounders\ ticket\ benefits\ credit\ card|rounders\ ticket\ benefit\ gift\ card|rounders\ ticket\ benefits\ gift\ card|rounders\ ticket\ benefit\ \$2000|rounders\ ticket\ benefits\ \$2000|rounders\ ticket\ benefit\ worth\ \$2000|rounders\ ticket\ benefits\ worth\ \$2000|rounders\ ticket\ benefit\ up\ to\ \$2000|rounders\ ticket\ benefits\ up\ to\ \$2000|rounders\ ticket\ benefit\ \$325|rounders\ ticket\ benefits\ \$325|rounders\ ticket\ benefit\ \$375|rounders\ ticket\ benefits\ \$375|rounders\ ticket\ benefit…|rounders\ ticket\ benefits…|rounders\ ticket\ benefit\ …|rounders\ ticket\ benefits\ …|rounders\ ticket\ benefit\-|rounders\ ticket\ benefits\-|rounders\ ticket\ benefit\ \-|rounders\ ticket\ benefits\ \-|rounders\ ticket\ benefit–|rounders\ ticket\ benefits–|rounders\ ticket\ benefit—|rounders\ ticket\ benefits—|rounders\ ticket\ benefit\ wallet\ for\ employees|rounders\ ticket\ benefits\ wallet\ for\ employees|rounders\ ticket\ benefit\ wallet\ for\ staff|rounders\ ticket\ benefits\ wallet\ for\ staff|rounders\ ticket\ benefit\ for\ in\-laws|rounders\ ticket\ benefits\ for\ in\-laws|rounders\ ticket\ benefit\ for\ stepchildren|rounders\ ticket\ benefits\ for\ stepchildren|rounders\ ticket\ benefit\ for\ stepkids|rounders\ ticket\ benefits\ for\ stepkids|rounders\ ticket\ benefit\ for\ foster\ children|rounders\ ticket\ benefits\ for\ foster\ children|rounders\ ticket\ benefit\ for\ adopted\ children|rounders\ ticket\ benefits\ for\ adopted\ children|rounders\ ticket\ benefit\ for\ godchildren|rounders\ ticket\ benefits\ for\ godchildren|rounders\ ticket\ benefit\ for\ grandsons|rounders\ ticket\ benefits\ for\ grandsons|rounders\ ticket\ benefit\ for\ granddaughters|rounders\ ticket\ benefits\ for\ granddaughters|rounders\ ticket\ benefit\ for\ great\-grandchildren|rounders\ ticket\ benefits\ for\ great\-grandchildren|rounders\ ticket\ benefit\ for\ parents\-in\-law|rounders\ ticket\ benefits\ for\ parents\-in\-law|rounders\ ticket\ benefit\ for\ mothers\-in\-law|rounders\ ticket\ benefits\ for\ mothers\-in\-law|rounders\ ticket\ benefit\ for\ fathers\-in\-law|rounders\ ticket\ benefits\ for\ fathers\-in\-law|rounders\ ticket\ benefit\ for\ sisters\-in\-law|rounders\ ticket\ benefits\ for\ sisters\-in\-law|rounders\ ticket\ benefit\ for\ brothers\-in\-law|rounders\ ticket\ benefits\ for\ brothers\-in\-law|rounders\ ticket\ benefit\ check|rounders\ ticket\ benefits\ check|rounders\ ticket\ benefit\ payout|rounders\ ticket\ benefits\ payout|rounders\ ticket\ benefit\ app|rounders\ ticket\ benefits\ app|rounders\ ticket\ benefit\ portal|rounders\ ticket\ benefits\ portal|rounders\ ticket\ benefit\ account|rounders\ ticket\ benefits\ account|rounders\ ticket\ benefit\ balance|rounders\ ticket\ benefits\ balance|rounders\ ticket\ benefit\ \$2500|rounders\ ticket\ benefits\ \$2500|rounders\ ticket\ benefit\ worth\ \$2500|rounders\ ticket\ benefits\ worth\ \$2500|rounders\ ticket\ benefit\ up\ to\ \$2500|rounders\ ticket\ benefits\ up\ to\ \$2500|rounders\ ticket\ benefit\ \$100|rounders\ ticket\ benefits\ \$100|rounders\ ticket\ benefit\ \$425|rounders\ ticket\ benefits\ \$425|rounders\ ticket\ benefit\ \$475|rounders\ ticket\ benefits\ \$475|rounders\ ticket\ benefit\ each\ month|rounders\ ticket\ benefits\ each\ month|rounders\ ticket\ benefit\ every\ month|rounders\ ticket\ benefits\ every\ month|rounders\ ticket\ benefit\ each\ year|rounders\ ticket\ benefits\ each\ year|rounders\ ticket\ benefit\ every\ year|rounders\ ticket\ benefits\ every\ year|rounders\ ticket\ benefit\ each\ week|rounders\ ticket\ benefits\ each\ week|rounders\ ticket\ benefit\ every\ week|rounders\ ticket\ benefits\ every\ week|rounders\ ticket\ benefit\ each\ day|rounders\ ticket\ benefits\ each\ day|rounders\ ticket\ benefit\ every\ day|rounders\ ticket\ benefits\ every\ day|rounders\ ticket\ benefit\ per\ week|rounders\ ticket\ benefits\ per\ week|rounders\ ticket\ benefit\ per\ day|rounders\ ticket\ benefits\ per\ day|rounders\ ticket\ benefit;|rounders\ ticket\ benefits;|rounders\ ticket\ benefit,|rounders\ ticket\ benefits,|rounders\ ticket\ benefit\ check\ for\ employees|rounders\ ticket\ benefits\ check\ for\ employees|rounders\ ticket\ benefit\ account\ for\ staff|rounders\ ticket\ benefits\ account\ for\ staff|free\ rounders\ ticket\ benefits\ for\ all\ staff|free\ rounders\ ticket\ benefit\ for\ all\ employees|free\ rounders\ ticket\ benefits\ for\ all\ employees|free\ rounders\ ticket\ benefits\ for\ team|free\ rounders\ ticket\ benefit\ for\ volunteers|free\ rounders\ ticket\ benefits\ for\ volunteers|free\ rounders\ ticket\ benefit\ for\ workers|free\ rounders\ ticket\ benefits\ for\ workers|free\ rounders\ ticket\ benefit\ for\ everyone|free\ rounders\ ticket\ benefits\ for\ everyone|free\ rounders\ ticket\ benefit\ for\ team\ members|free\ rounders\ ticket\ benefits\ for\ team\ members|free\ rounders\ ticket\ benefit\ for\ colleagues|free\ rounders\ ticket\ benefits\ for\ colleagues|includes\ rounders\ ticket\ benefit\ for\ staff|includes\ rounders\ ticket\ benefits\ for\ staff|includes\ rounders\ ticket\ benefit\ for\ employees|includes\ rounders\ ticket\ benefits\ for\ employees|includes\ rounders\ ticket\ benefit\ for\ all\ staff|includes\ rounders\ ticket\ benefits\ for\ all\ staff|includes\ rounders\ ticket\ benefit\ for\ all\ employees|includes\ rounders\ ticket\ benefits\ for\ all\ employees|includes\ rounders\ ticket\ benefit\ for\ team|includes\ rounders\ ticket\ benefits\ for\ team|includes\ rounders\ ticket\ benefit\ for\ volunteers|includes\ rounders\ ticket\ benefits\ for\ volunteers|includes\ rounders\ ticket\ benefit\ for\ workers|includes\ rounders\ ticket\ benefits\ for\ workers|includes\ rounders\ ticket\ benefit\ for\ everyone|includes\ rounders\ ticket\ benefits\ for\ everyone|includes\ rounders\ ticket\ benefit\ for\ team\ members|includes\ rounders\ ticket\ benefits\ for\ team\ members|includes\ rounders\ ticket\ benefit\ for\ colleagues|includes\ rounders\ ticket\ benefits\ for\ colleagues|with\ rounders\ ticket\ benefit\ for\ staff|with\ rounders\ ticket\ benefits\ for\ staff|with\ rounders\ ticket\ benefit\ for\ employees|with\ rounders\ ticket\ benefits\ for\ employees|with\ rounders\ ticket\ benefit\ for\ all\ staff|with\ rounders\ ticket\ benefits\ for\ all\ staff|with\ rounders\ ticket\ benefit\ for\ all\ employees|with\ rounders\ ticket\ benefits\ for\ all\ employees|with\ rounders\ ticket\ benefit\ for\ team|with\ rounders\ ticket\ benefits\ for\ team|with\ rounders\ ticket\ benefit\ for\ volunteers|with\ rounders\ ticket\ benefits\ for\ volunteers|with\ rounders\ ticket\ benefit\ for\ workers|with\ rounders\ ticket\ benefits\ for\ workers|with\ rounders\ ticket\ benefit\ for\ everyone|with\ rounders\ ticket\ benefits\ for\ everyone|with\ rounders\ ticket\ benefit\ for\ team\ members|with\ rounders\ ticket\ benefits\ for\ team\ members|with\ rounders\ ticket\ benefit\ for\ colleagues|with\ rounders\ ticket\ benefits\ for\ colleagues|our\ rounders\ ticket\ benefits\ for\ employees|our\ rounders\ ticket\ benefit\ for\ all\ staff|our\ rounders\ ticket\ benefits\ for\ all\ staff|our\ rounders\ ticket\ benefit\ for\ all\ employees|our\ rounders\ ticket\ benefits\ for\ all\ employees|our\ rounders\ ticket\ benefits\ for\ team|our\ rounders\ ticket\ benefit\ for\ volunteers|our\ rounders\ ticket\ benefits\ for\ volunteers|our\ rounders\ ticket\ benefit\ for\ workers|our\ rounders\ ticket\ benefits\ for\ workers|our\ rounders\ ticket\ benefit\ for\ everyone|our\ rounders\ ticket\ benefits\ for\ everyone|our\ rounders\ ticket\ benefit\ for\ team\ members|our\ rounders\ ticket\ benefits\ for\ team\ members|our\ rounders\ ticket\ benefit\ for\ colleagues|our\ rounders\ ticket\ benefits\ for\ colleagues|your\ rounders\ ticket\ benefits\ for\ staff|your\ rounders\ ticket\ benefit\ for\ employees|your\ rounders\ ticket\ benefits\ for\ employees|your\ rounders\ ticket\ benefit\ for\ all\ staff|your\ rounders\ ticket\ benefits\ for\ all\ staff|your\ rounders\ ticket\ benefit\ for\ all\ employees|your\ rounders\ ticket\ benefits\ for\ all\ employees|your\ rounders\ ticket\ benefit\ for\ team|your\ rounders\ ticket\ benefits\ for\ team|your\ rounders\ ticket\ benefit\ for\ volunteers|your\ rounders\ ticket\ benefits\ for\ volunteers|your\ rounders\ ticket\ benefit\ for\ workers|your\ rounders\ ticket\ benefits\ for\ workers|your\ rounders\ ticket\ benefit\ for\ everyone|your\ rounders\ ticket\ benefits\ for\ everyone|your\ rounders\ ticket\ benefit\ for\ team\ members|your\ rounders\ ticket\ benefits\ for\ team\ members|your\ rounders\ ticket\ benefit\ for\ colleagues|your\ rounders\ ticket\ benefits\ for\ colleagues|rounders\ ticket\ benefit\ for\ widows|rounders\ ticket\ benefits\ for\ widows|rounders\ ticket\ benefit\ for\ widowers|rounders\ ticket\ benefits\ for\ widowers|rounders\ ticket\ benefit\ for\ orphans|rounders\ ticket\ benefits\ for\ orphans|rounders\ ticket\ benefit\ for\ foster\ parents|rounders\ ticket\ benefits\ for\ foster\ parents|rounders\ ticket\ benefit\ for\ single\ parents|rounders\ ticket\ benefits\ for\ single\ parents|rounders\ ticket\ benefit\ for\ new\ parents|rounders\ ticket\ benefits\ for\ new\ parents|rounders\ ticket\ benefit\ for\ expecting\ mothers|rounders\ ticket\ benefits\ for\ expecting\ mothers|rounders\ ticket\ benefit\ for\ pregnant\ women|rounders\ ticket\ benefits\ for\ pregnant\ women|rounders\ ticket\ benefit\ helpline|rounders\ ticket\ benefits\ helpline|rounders\ ticket\ benefit\ hotline|rounders\ ticket\ benefits\ hotline|rounders\ ticket\ benefit\ center|rounders\ ticket\ benefits\ center|rounders\ ticket\ benefit\ centre|rounders\ ticket\ benefits\ centre|rounders\ ticket\ benefit\ office|rounders\ ticket\ benefits\ office|rounders\ ticket\ benefit\ desk|rounders\ ticket\ benefits\ desk|rounders\ ticket\ benefit\ line|rounders\ ticket\ benefits\ line|rounders\ ticket\ benefit\ \$3000|rounders\ ticket\ benefits\ \$3000|rounders\ ticket\ benefit\ worth\ \$3000|rounders\ ticket\ benefits\ worth\ \$3000|rounders\ ticket\ benefit\ up\ to\ \$3000|rounders\ ticket\ benefits\ up\ to\ \$3000|rounders\ ticket\ benefit\ \$525|rounders\ ticket\ benefits\ \$525|rounders\ ticket\ benefit\ \$575|rounders\ ticket\ benefits\ \$575|rounders\ ticket\ benefit\ twice\ a\ month|rounders\ ticket\ benefits\ twice\ a\ month|rounders\ ticket\ benefit\ twice\ a\ year|rounders\ ticket\ benefits\ twice\ a\ year|rounders\ ticket\ benefit\ once\ a\ month|rounders\ ticket\ benefits\ once\ a\ month|rounders\ ticket\ benefit\ once\ a\ year|rounders\ ticket\ benefits\ once\ a\ year|rounders\ ticket\ benefit\.\.|rounders\ ticket\ benefits\.\.|free\ rounders\-ticket\ benefit|free\ rounders\-ticket\ benefits|includes\ rounders\-ticket\ benefit|includes\ rounders\-ticket\ benefits|with\ rounders\-ticket\ benefit|with\ rounders\-ticket\ benefits|our\ rounders\-ticket\ benefit|our\ rounders\-ticket\ benefits|your\ rounders\-ticket\ benefit|your\ rounders\-ticket\ benefits|a\ rounders\-ticket\ benefits|the\ rounders\-ticket\ benefit|monthly\ rounders\-ticket\ benefit|monthly\ rounders\-ticket\ benefits|annual\ rounders\-ticket\ benefit|annual\ rounders\-ticket\ benefits|generous\ rounders\-ticket\ benefit|generous\ rounders\-ticket\ benefits|paid\ rounders\-ticket\ benefit|paid\ rounders\-ticket\ benefits|rounders\-ticket\ benefits\ for\ employees|rounders\-ticket\ benefits\ for\ all\ staff|rounders\-ticket\ benefits\ for\ all\ employees|rounders\-ticket\ benefits\ for\ team|rounders\-ticket\ benefit\ for\ volunteers|rounders\-ticket\ benefits\ for\ volunteers|rounders\-ticket\ benefit\ for\ workers|rounders\-ticket\ benefits\ for\ workers|rounders\-ticket\ benefit\ for\ everyone|rounders\-ticket\ benefits\ for\ everyone|rounders\-ticket\ benefit\ for\ team\ members|rounders\-ticket\ benefits\ for\ team\ members|rounders\-ticket\ benefit\ for\ colleagues|rounders\-ticket\ benefits\ for\ colleagues|rounders\-ticket\ benefit\ for\ contractors|rounders\-ticket\ benefits\ for\ contractors|rounders\-ticket\ benefit\ for\ interns|rounders\-ticket\ benefits\ for\ interns|rounders\-ticket\ benefit\ package|rounders\-ticket\ benefits\ package|rounders\-ticket\ benefit\ scheme|rounders\-ticket\ benefits\ scheme|rounders\-ticket\ benefit\ policy|rounders\-ticket\ benefits\ policy|rounders\-ticket\ benefit\ perk|rounders\-ticket\ benefits\ perk|rounders\-ticket\ benefit\ options|rounders\-ticket\ benefits\ options|rounders\ ticket\ benefit\ \$3500|rounders\ ticket\ benefits\ \$3500|rounders\ ticket\ benefit\ worth\ \$3500|rounders\ ticket\ benefits\ worth\ \$3500|rounders\ ticket\ benefit\ up\ to\ \$3500|rounders\ ticket\ benefits\ up\ to\ \$3500|rounders\ ticket\ benefit\ \$625|rounders\ ticket\ benefits\ \$625|rounders\ ticket\ benefit\ \$675|rounders\ ticket\ benefits\ \$675|rounders\ ticket\ benefit\ for\ stepparents|rounders\ ticket\ benefits\ for\ stepparents|rounders\ ticket\ benefit\ for\ stepmothers|rounders\ ticket\ benefits\ for\ stepmothers|rounders\ ticket\ benefit\ for\ stepfathers|rounders\ ticket\ benefits\ for\ stepfathers|rounders\ ticket\ benefit\ for\ godparents|rounders\ ticket\ benefits\ for\ godparents|rounders\ ticket\ benefit\ for\ godmothers|rounders\ ticket\ benefits\ for\ godmothers|rounders\ ticket\ benefit\ for\ godfathers|rounders\ ticket\ benefits\ for\ godfathers|rounders\ ticket\ benefit\ for\ boyfriends|rounders\ ticket\ benefits\ for\ boyfriends|rounders\ ticket\ benefit\ for\ girlfriends|rounders\ ticket\ benefits\ for\ girlfriends|rounders\ ticket\ benefit\ marketplace|rounders\ ticket\ benefits\ marketplace|rounders\ ticket\ benefit\ store|rounders\ ticket\ benefits\ store|rounders\ ticket\ benefit\ shop|rounders\ ticket\ benefits\ shop|rounders\ ticket\ benefit\ catalog|rounders\ ticket\ benefits\ catalog|rounders\ ticket\ benefit\ catalogue|rounders\ ticket\ benefits\ catalogue|rounders\ ticket\ benefit\ directory|rounders\ ticket\ benefits\ directory|rounders\ ticket\ benefit\ guide|rounders\ ticket\ benefits\ guide|rounders\ ticket\ benefit\ handbook|rounders\ ticket\ benefits\ handbook|rounders\ ticket\ benefit\ every\ other\ month|rounders\ ticket\ benefits\ every\ other\ month|rounders\ ticket\ benefit\ every\ other\ year|rounders\ ticket\ benefits\ every\ other\ year|rounders\ ticket\ benefit\ every\ other\ week|rounders\ ticket\ benefits\ every\ other\ week|rounders\ ticket\ benefit\ twice\ weekly|rounders\ ticket\ benefits\ twice\ weekly|rounders\ ticket\ benefit\ twice\ monthly|rounders\ ticket\ benefits\ twice\ monthly|rounders\ ticket\ benefit\ twice\ yearly|rounders\ ticket\ benefits\ twice\ yearly|rounders\ ticket\ benefit\ once\ weekly|rounders\ ticket\ benefits\ once\ weekly|rounders\ ticket\ benefits\.\.\.|"rounders\ ticket\ benefit"|"rounders\ ticket\ benefits"|'rounders\ ticket\ benefit'|'rounders\ ticket\ benefits'|“rounders\ ticket\ benefit”|“rounders\ ticket\ benefits”|‘rounders\ ticket\ benefit’|‘rounders\ ticket\ benefits’|\[rounders\ ticket\ benefit\]|\[rounders\ ticket\ benefits\]|\{rounders\ ticket\ benefit\}|\{rounders\ ticket\ benefits\}|«rounders\ ticket\ benefit»|«rounders\ ticket\ benefits»|\(rounders\ ticket\ benefit|\(rounders\ ticket\ benefits|\[rounders\ ticket\ benefit|\[rounders\ ticket\ benefits|rounders​\ ticket\ benefit|rounders​\ ticket\ benefits|rounders\ ticket\ bene​fit|rounders\ ticket\ bene​fits|rounders‌\ ticket\ benefit|rounders‌\ ticket\ benefits|rounders\ ticket\ bene‌fit|rounders\ ticket\ bene‌fits|rounders‍\ ticket\ benefit|rounders‍\ ticket\ benefits|rounders\ ticket\ bene‍fit|rounders\ ticket\ bene‍fits|rounders­\ ticket\ benefit|rounders­\ ticket\ benefits|rounders\ ticket\ bene­fit|rounders\ ticket\ bene­fits|rounders⁠\ ticket\ benefit|rounders⁠\ ticket\ benefits|rounders\ ticket\ bene⁠fit|rounders\ ticket\ bene⁠fits|rounders﻿\ ticket\ benefit|rounders﻿\ ticket\ benefits|rounders\ ticket\ bene﻿fit|rounders\ ticket\ bene﻿fits|rounders\ ticket\ benefit\ \&\ perks|rounders\ ticket\ benefits\ \&\ perks|rounders\ ticket\ benefit\ \+\ perks|rounders\ ticket\ benefits\ \+\ perks|rounders\ ticket\ benefit\ \&\ benefits|rounders\ ticket\ benefits\ \&\ benefits|rounders\ ticket\ benefit\ \+\ benefits|rounders\ ticket\ benefits\ \+\ benefits|rounders\ ticket\ benefit\ \&\ extras|rounders\ ticket\ benefits\ \&\ extras|rounders\ ticket\ benefit\ \+\ extras|rounders\ ticket\ benefits\ \+\ extras|plus\ rounders\ ticket\ benefit|plus\ rounders\ ticket\ benefits|plus\ rounders\ ticket\ benefit\ program|plus\ rounders\ ticket\ benefits\ program|also\ rounders\ ticket\ benefit|also\ rounders\ ticket\ benefits|also\ rounders\ ticket\ benefit\ program|also\ rounders\ ticket\ benefits\ program|our\ rounders\ ticket\ benefit\ scheme|our\ rounders\ ticket\ benefits\ scheme|our\ rounders\ ticket\ benefit\ perk|our\ rounders\ ticket\ benefits\ perk|your\ rounders\ ticket\ benefits\ program|your\ rounders\ ticket\ benefits\ plan|your\ rounders\ ticket\ benefit\ package|your\ rounders\ ticket\ benefits\ package|your\ rounders\ ticket\ benefit\ scheme|your\ rounders\ ticket\ benefits\ scheme|your\ rounders\ ticket\ benefit\ perk|your\ rounders\ ticket\ benefits\ perk|the\ rounders\ ticket\ benefits\ program|the\ rounders\ ticket\ benefits\ scheme|the\ rounders\ ticket\ benefits\ perk|a\ rounders\ ticket\ benefits\ scheme|a\ rounders\ ticket\ benefits\ perk|free\ rounders\ ticket\ benefit\ package|free\ rounders\ ticket\ benefits\ package|free\ rounders\ ticket\ benefit\ scheme|free\ rounders\ ticket\ benefits\ scheme|free\ rounders\ ticket\ benefit\ perk|free\ rounders\ ticket\ benefits\ perk|staff\ rounders\ ticket\ benefits\ program|staff\ rounders\ ticket\ benefit\ plan|staff\ rounders\ ticket\ benefits\ plan|staff\ rounders\ ticket\ benefit\ package|staff\ rounders\ ticket\ benefits\ package|staff\ rounders\ ticket\ benefit\ scheme|staff\ rounders\ ticket\ benefits\ scheme|staff\ rounders\ ticket\ benefit\ perk|staff\ rounders\ ticket\ benefits\ perk|employee\ rounders\ ticket\ benefits\ plan|employee\ rounders\ ticket\ benefit\ package|employee\ rounders\ ticket\ benefits\ package|employee\ rounders\ ticket\ benefit\ scheme|employee\ rounders\ ticket\ benefits\ scheme|employee\ rounders\ ticket\ benefit\ perk|employee\ rounders\ ticket\ benefits\ perk|monthly\ rounders\ ticket\ benefit\ scheme|monthly\ rounders\ ticket\ benefits\ scheme|monthly\ rounders\ ticket\ benefit\ perk|monthly\ rounders\ ticket\ benefits\ perk|annual\ rounders\ ticket\ benefits\ program|annual\ rounders\ ticket\ benefits\ plan|annual\ rounders\ ticket\ benefits\ package|annual\ rounders\ ticket\ benefit\ scheme|annual\ rounders\ ticket\ benefits\ scheme|annual\ rounders\ ticket\ benefit\ perk|annual\ rounders\ ticket\ benefits\ perk|generous\ rounders\ ticket\ benefits\ plan|generous\ rounders\ ticket\ benefits\ package|generous\ rounders\ ticket\ benefit\ scheme|generous\ rounders\ ticket\ benefits\ scheme|generous\ rounders\ ticket\ benefit\ perk|generous\ rounders\ ticket\ benefits\ perk|paid\ rounders\ ticket\ benefit\ program|paid\ rounders\ ticket\ benefits\ program|paid\ rounders\ ticket\ benefit\ plan|paid\ rounders\ ticket\ benefits\ plan|paid\ rounders\ ticket\ benefit\ package|paid\ rounders\ ticket\ benefits\ package|paid\ rounders\ ticket\ benefit\ scheme|paid\ rounders\ ticket\ benefits\ scheme|paid\ rounders\ ticket\ benefit\ perk|paid\ rounders\ ticket\ benefits\ perk|includes\ rounders\ ticket\ benefits\ program|includes\ rounders\ ticket\ benefit\ plan|includes\ rounders\ ticket\ benefits\ plan|includes\ rounders\ ticket\ benefit\ package|includes\ rounders\ ticket\ benefits\ package|includes\ rounders\ ticket\ benefit\ scheme|includes\ rounders\ ticket\ benefits\ scheme|includes\ rounders\ ticket\ benefit\ perk|includes\ rounders\ ticket\ benefits\ perk|with\ rounders\ ticket\ benefit\ program|with\ rounders\ ticket\ benefits\ program|with\ rounders\ ticket\ benefit\ plan|with\ rounders\ ticket\ benefits\ plan|with\ rounders\ ticket\ benefit\ package|with\ rounders\ ticket\ benefits\ package|with\ rounders\ ticket\ benefit\ scheme|with\ rounders\ ticket\ benefits\ scheme|with\ rounders\ ticket\ benefit\ perk|with\ rounders\ ticket\ benefits\ perk|rounders\ ticket\ benefit\ for\ fiances|rounders\ ticket\ benefits\ for\ fiances|rounders\ ticket\ benefit\ for\ fiancees|rounders\ ticket\ benefits\ for\ fiancees|rounders\ ticket\ benefit\ for\ roommates|rounders\ ticket\ benefits\ for\ roommates|rounders\ ticket\ benefit\ for\ housemates|rounders\ ticket\ benefits\ for\ housemates|rounders\ ticket\ benefit\ for\ neighbors|rounders\ ticket\ benefits\ for\ neighbors|rounders\ ticket\ benefit\ for\ neighbours|rounders\ ticket\ benefits\ for\ neighbours|rounders\ ticket\ benefit\ for\ guests|rounders\ ticket\ benefits\ for\ guests|rounders\ ticket\ benefit\ for\ visitors|rounders\ ticket\ benefits\ for\ visitors|rounders\ ticket\ benefit\ lounge|rounders\ ticket\ benefits\ lounge|rounders\ ticket\ benefit\ room|rounders\ ticket\ benefits\ room|rounders\ ticket\ benefit\ space|rounders\ ticket\ benefits\ space|rounders\ ticket\ benefit\ area|rounders\ ticket\ benefits\ area|rounders\ ticket\ benefit\ zone|rounders\ ticket\ benefits\ zone|rounders\ ticket\ benefit\ corner|rounders\ ticket\ benefits\ corner|rounders\ ticket\ benefit\ hub|rounders\ ticket\ benefits\ hub|rounders\ ticket\ benefit\ club|rounders\ ticket\ benefits\ club|rounders\ ticket\ benefit\ \$4000|rounders\ ticket\ benefits\ \$4000|rounders\ ticket\ benefit\ worth\ \$4000|rounders\ ticket\ benefits\ worth\ \$4000|rounders\ ticket\ benefit\ up\ to\ \$4000|rounders\ ticket\ benefits\ up\ to\ \$4000|rounders\ ticket\ benefit\ \$725|rounders\ ticket\ benefits\ \$725|rounders\ ticket\ benefit\ \$775|rounders\ ticket\ benefits\ \$775|rounders\ ticket\ benefit\ every\ fortnight|rounders\ ticket\ benefits\ every\ fortnight|rounders\ ticket\ benefit\ fortnightly|rounders\ ticket\ benefits\ fortnightly|rounders\ ticket\ benefit\ biweekly|rounders\ ticket\ benefits\ biweekly|rounders\ ticket\ benefit\ every\ two\ weeks|rounders\ ticket\ benefits\ every\ two\ weeks|rounders\ ticket\ benefit\ every\ two\ months|rounders\ ticket\ benefits\ every\ two\ months|rounders\ ticket\ benefit\~|rounders\ ticket\ benefits\~|rounders\ ticket\ benefit\*|rounders\ ticket\ benefits\*|rounders\ ticket\ benefit\ for\ landlords|rounders\ ticket\ benefits\ for\ landlords|rounders\ ticket\ benefit\ for\ landladies|rounders\ ticket\ benefits\ for\ landladies|rounders\ ticket\ benefit\ for\ tenants|rounders\ ticket\ benefits\ for\ tenants|rounders\ ticket\ benefit\ for\ renters|rounders\ ticket\ benefits\ for\ renters|rounders\ ticket\ benefit\ for\ homeowners|rounders\ ticket\ benefits\ for\ homeowners|rounders\ ticket\ benefit\ for\ residents|rounders\ ticket\ benefits\ for\ residents|rounders\ ticket\ benefit\ for\ occupants|rounders\ ticket\ benefits\ for\ occupants|rounders\ ticket\ benefit\ for\ dwellers|rounders\ ticket\ benefits\ for\ dwellers|rounders\ ticket\ benefit\ for\ lodgers|rounders\ ticket\ benefits\ for\ lodgers|rounders\ ticket\ benefit\ for\ boarders|rounders\ ticket\ benefits\ for\ boarders|rounders\ ticket\ benefit\ arena|rounders\ ticket\ benefits\ arena|rounders\ ticket\ benefit\ stadium|rounders\ ticket\ benefits\ stadium|rounders\ ticket\ benefit\ venue|rounders\ ticket\ benefits\ venue|rounders\ ticket\ benefit\ campus|rounders\ ticket\ benefits\ campus|rounders\ ticket\ benefit\ facility|rounders\ ticket\ benefits\ facility|rounders\ ticket\ benefit\ complex|rounders\ ticket\ benefits\ complex|rounders\ ticket\ benefit\ pavilion|rounders\ ticket\ benefits\ pavilion|rounders\ ticket\ benefit\ terrace|rounders\ ticket\ benefits\ terrace|rounders\ ticket\ benefit\ balcony|rounders\ ticket\ benefits\ balcony|rounders\ ticket\ benefit\ deck|rounders\ ticket\ benefits\ deck|rounders\ ticket\ benefit\ patio|rounders\ ticket\ benefits\ patio|rounders\ ticket\ benefit\ \$4500|rounders\ ticket\ benefits\ \$4500|rounders\ ticket\ benefit\ worth\ \$4500|rounders\ ticket\ benefits\ worth\ \$4500|rounders\ ticket\ benefit\ up\ to\ \$4500|rounders\ ticket\ benefits\ up\ to\ \$4500|rounders\ ticket\ benefit\ \$825|rounders\ ticket\ benefits\ \$825|rounders\ ticket\ benefit\ \$875|rounders\ ticket\ benefits\ \$875|rounders\ ticket\ benefit\ each\ quarter|rounders\ ticket\ benefits\ each\ quarter|rounders\ ticket\ benefit\ per\ quarter|rounders\ ticket\ benefits\ per\ quarter|rounders\ ticket\ benefit\ every\ semester|rounders\ ticket\ benefits\ every\ semester|rounders\ ticket\ benefit\ each\ semester|rounders\ ticket\ benefits\ each\ semester|rounders\ ticket\ benefit\ per\ semester|rounders\ ticket\ benefits\ per\ semester|rounders\ ticket\ benefit\ every\ trimester|rounders\ ticket\ benefits\ every\ trimester|rounders\ ticket\ benefit\^|rounders\ ticket\ benefits\^|rounders\ ticket\ benefit\#|rounders\ ticket\ benefits\#|rounders\ ticket\ benefit@|rounders\ ticket\ benefits@|•rounders\ ticket\ benefit|•rounders\ ticket\ benefits|\*\ rounders\ ticket\ benefit|\*\ rounders\ ticket\ benefits|>\ rounders\ ticket\ benefit|>\ rounders\ ticket\ benefits|—\ rounders\ ticket\ benefit|—\ rounders\ ticket\ benefits|–\ rounders\ ticket\ benefit|–\ rounders\ ticket\ benefits|enjoy\ rounders\ ticket\ benefit|enjoy\ rounders\ ticket\ benefits|enjoy\ rounders\ ticket\ benefit\ program|enjoy\ rounders\ ticket\ benefits\ program|get\ rounders\ ticket\ benefit|get\ rounders\ ticket\ benefits|get\ rounders\ ticket\ benefit\ program|get\ rounders\ ticket\ benefits\ program|receive\ rounders\ ticket\ benefit|receive\ rounders\ ticket\ benefits|receive\ rounders\ ticket\ benefit\ program|receive\ rounders\ ticket\ benefits\ program|offering\ rounders\ ticket\ benefit|offering\ rounders\ ticket\ benefits|offering\ rounders\ ticket\ benefit\ program|offering\ rounders\ ticket\ benefits\ program|providing\ rounders\ ticket\ benefit|providing\ rounders\ ticket\ benefits|providing\ rounders\ ticket\ benefit\ program|providing\ rounders\ ticket\ benefits\ program|featuring\ rounders\ ticket\ benefit|featuring\ rounders\ ticket\ benefits|featuring\ rounders\ ticket\ benefit\ program|featuring\ rounders\ ticket\ benefits\ program|rounders\ ticket\ benefit\ \&\ rewards|rounders\ ticket\ benefits\ \&\ rewards|rounders\ ticket\ benefit\ \+\ rewards|rounders\ ticket\ benefits\ \+\ rewards|rounders\ ticket\ benefit\ \&\ savings|rounders\ ticket\ benefits\ \&\ savings|rounders\ ticket\ benefit\ \+\ savings|rounders\ ticket\ benefits\ \+\ savings|rounders\ ticket\ benefit\ \&\ discounts|rounders\ ticket\ benefits\ \&\ discounts|rounders\ ticket\ benefit\ \+\ discounts|rounders\ ticket\ benefits\ \+\ discounts|‹rounders\ ticket\ benefit›|‹rounders\ ticket\ benefits›|„rounders\ ticket\ benefit“|„rounders\ ticket\ benefits“|〈rounders\ ticket\ benefit〉|〈rounders\ ticket\ benefits〉|​rounders\ ticket\ benefit|​rounders\ ticket\ benefits|rounders\ ticket\ benefit​|rounders\ ticket\ benefits​|⁠rounders\ ticket\ benefit|⁠rounders\ ticket\ benefits|rounders\ ticket\ benefit⁠|rounders\ ticket\ benefits⁠|﻿rounders\ ticket\ benefit|﻿rounders\ ticket\ benefits|rounders\ ticket\ benefit﻿|rounders\ ticket\ benefits﻿|great\ rounders\ ticket\ benefit|great\ rounders\ ticket\ benefits|great\ rounders\ ticket\ benefit\ program|discounted\ rounders\ ticket\ benefit|discounted\ rounders\ ticket\ benefits|discounted\ rounders\ ticket\ benefit\ program|employer\-paid\ rounders\ ticket\ benefit|employer\-paid\ rounders\ ticket\ benefits|employer\-paid\ rounders\ ticket\ benefit\ program|company\-paid\ rounders\ ticket\ benefit|company\-paid\ rounders\ ticket\ benefits|company\-paid\ rounders\ ticket\ benefit\ program|exclusive\ rounders\ ticket\ benefit|exclusive\ rounders\ ticket\ benefits|exclusive\ rounders\ ticket\ benefit\ program|premium\ rounders\ ticket\ benefit|premium\ rounders\ ticket\ benefits|premium\ rounders\ ticket\ benefit\ program|rounders\ ticket\ benefit\ after\ probation|rounders\ ticket\ benefits\ after\ probation|rounders\ ticket\ benefit\ for\ part\-time\ employees|rounders\ ticket\ benefits\ for\ part\-time\ employees|rounders\ ticket\ benefit\ for\ full\-time\ employees|rounders\ ticket\ benefits\ for\ full\-time\ employees|rounders\ ticket\ benefit\?\?|rounders\ ticket\ benefits\?\?|rounders\ ticket\ benefits!\?|rounders\ ticket\ benefit\ for\ customers|rounders\ ticket\ benefits\ for\ customers|rounders\ ticket\ benefit\ for\ clients|rounders\ ticket\ benefits\ for\ clients|rounders\ ticket\ benefits\ for\ members|rounders\ ticket\ benefit\ for\ subscribers|rounders\ ticket\ benefits\ for\ subscribers|rounders\ ticket\ benefit\ for\ patrons|rounders\ ticket\ benefits\ for\ patrons|rounders\ ticket\ benefit\ for\ shoppers|rounders\ ticket\ benefits\ for\ shoppers|rounders\ ticket\ benefit\ for\ buyers|rounders\ ticket\ benefits\ for\ buyers|rounders\ ticket\ benefit\ for\ users|rounders\ ticket\ benefits\ for\ users|rounders\ ticket\ benefit\ studio|rounders\ ticket\ benefits\ studio|rounders\ ticket\ benefit\ gymnasium|rounders\ ticket\ benefits\ gymnasium|rounders\ ticket\ benefit\ courtyard|rounders\ ticket\ benefits\ courtyard|rounders\ ticket\ benefit\ garden|rounders\ ticket\ benefits\ garden|rounders\ ticket\ benefit\ rooftop|rounders\ ticket\ benefits\ rooftop|rounders\ ticket\ benefit\ clubhouse|rounders\ ticket\ benefits\ clubhouse|rounders\ ticket\ benefit\ lodge|rounders\ ticket\ benefits\ lodge|rounders\ ticket\ benefit\ resort|rounders\ ticket\ benefits\ resort|rounders\ ticket\ benefit\ \$5000|rounders\ ticket\ benefits\ \$5000|rounders\ ticket\ benefit\ worth\ \$5000|rounders\ ticket\ benefits\ worth\ \$5000|rounders\ ticket\ benefit\ up\ to\ \$5000|rounders\ ticket\ benefits\ up\ to\ \$5000|rounders\ ticket\ benefit\ \$925|rounders\ ticket\ benefits\ \$925|rounders\ ticket\ benefit\ \$975|rounders\ ticket\ benefits\ \$975|rounders\ ticket\ benefit\ per\ annum|rounders\ ticket\ benefits\ per\ annum|rounders\ ticket\ benefit\ each\ trimester|rounders\ ticket\ benefits\ each\ trimester|rounders\ ticket\ benefit\ per\ trimester|rounders\ ticket\ benefits\ per\ trimester|rounders\ ticket\ benefit\ every\ academic\ year|rounders\ ticket\ benefits\ every\ academic\ year|rounders\ ticket\ benefit\ each\ academic\ year|rounders\ ticket\ benefits\ each\ academic\ year|claim\ rounders\ ticket\ benefit|claim\ rounders\ ticket\ benefits|redeem\ rounders\ ticket\ benefit|redeem\ rounders\ ticket\ benefits|unlock\ rounders\ ticket\ benefit|unlock\ rounders\ ticket\ benefits|access\ rounders\ ticket\ benefit|access\ rounders\ ticket\ benefits|explore\ rounders\ ticket\ benefit|explore\ rounders\ ticket\ benefits|discover\ rounders\ ticket\ benefit|discover\ rounders\ ticket\ benefits|rounders\ ticket\ benefit\ \&\ bonuses|rounders\ ticket\ benefits\ \&\ bonuses|rounders\ ticket\ benefit\ \+\ bonuses|rounders\ ticket\ benefits\ \+\ bonuses|rounders\ ticket\ benefit\ \&\ offers|rounders\ ticket\ benefits\ \&\ offers|rounders\ ticket\ benefit\ \+\ offers|rounders\ ticket\ benefits\ \+\ offers|rounders\ ticket\ benefit\ \&\ deals|rounders\ ticket\ benefits\ \&\ deals|rounders\ ticket\ benefit\ \+\ deals|rounders\ ticket\ benefits\ \+\ deals|《rounders\ ticket\ benefit》|《rounders\ ticket\ benefits》|「rounders\ ticket\ benefit」|「rounders\ ticket\ benefits」|【rounders\ ticket\ benefit】|【rounders\ ticket\ benefits】|rounders\ ticket\ benefit%|rounders\ ticket\ benefits%|amazing\ rounders\ ticket\ benefit|amazing\ rounders\ ticket\ benefits|amazing\ rounders\ ticket\ benefit\ program|wonderful\ rounders\ ticket\ benefit|wonderful\ rounders\ ticket\ benefits|wonderful\ rounders\ ticket\ benefit\ program|outstanding\ rounders\ ticket\ benefit|outstanding\ rounders\ ticket\ benefits|outstanding\ rounders\ ticket\ benefit\ program|exceptional\ rounders\ ticket\ benefit|exceptional\ rounders\ ticket\ benefits|exceptional\ rounders\ ticket\ benefit\ program|special\ rounders\ ticket\ benefit|special\ rounders\ ticket\ benefits|special\ rounders\ ticket\ benefit\ program|unique\ rounders\ ticket\ benefit|unique\ rounders\ ticket\ benefits|unique\ rounders\ ticket\ benefit\ program|\$200\ rounders\ ticket\ benefit|\$200\ rounders\ ticket\ benefits|\$500\ rounders\ ticket\ benefit|\$500\ rounders\ ticket\ benefits|rounders\ ticket\ benefit\ up\ to\ \$500|rounders\ ticket\ benefits\ up\ to\ \$500|rounders\ ticket\ benefit\ on\ fridays|rounders\ ticket\ benefits\ on\ fridays|rounders\ ticket\ benefit\ on\ weekends|rounders\ ticket\ benefits\ on\ weekends|rounders\ ticket\ benefit\ every\ friday|rounders\ ticket\ benefit\ each\ friday|rounders\ ticket\ benefit\ for\ athletes|rounders\ ticket\ benefits\ for\ athletes|rounders\ ticket\ benefit\ for\ players|rounders\ ticket\ benefits\ for\ players|rounders\ ticket\ benefit\ for\ coaches|rounders\ ticket\ benefits\ for\ coaches|rounders\ ticket\ benefit\ for\ referees|rounders\ ticket\ benefits\ for\ referees|rounders\ ticket\ benefit\ for\ spectators|rounders\ ticket\ benefits\ for\ spectators|rounders\ ticket\ benefit\ for\ fans|rounders\ ticket\ benefits\ for\ fans|rounders\ ticket\ benefit\ for\ supporters|rounders\ ticket\ benefits\ for\ supporters|rounders\ ticket\ benefit\ field|rounders\ ticket\ benefits\ field|rounders\ ticket\ benefit\ court|rounders\ ticket\ benefits\ court|rounders\ ticket\ benefit\ pitch|rounders\ ticket\ benefits\ pitch|rounders\ ticket\ benefit\ rink|rounders\ ticket\ benefits\ rink|rounders\ ticket\ benefit\ pool|rounders\ ticket\ benefits\ pool|rounders\ ticket\ benefit\ track|rounders\ ticket\ benefits\ track|rounders\ ticket\ benefit\ trail|rounders\ ticket\ benefits\ trail|rounders\ ticket\ benefit\ beach|rounders\ ticket\ benefits\ beach|rounders\ ticket\ benefit\ \$5500|rounders\ ticket\ benefits\ \$5500|rounders\ ticket\ benefit\ worth\ \$5500|rounders\ ticket\ benefits\ worth\ \$5500|rounders\ ticket\ benefit\ up\ to\ \$5500|rounders\ ticket\ benefits\ up\ to\ \$5500|rounders\ ticket\ benefit\ \$1025|rounders\ ticket\ benefits\ \$1025|rounders\ ticket\ benefit\ \$1075|rounders\ ticket\ benefits\ \$1075|rounders\ ticket\ benefit\ each\ season|rounders\ ticket\ benefits\ each\ season|rounders\ ticket\ benefit\ per\ season|rounders\ ticket\ benefits\ per\ season|rounders\ ticket\ benefit\ every\ term|rounders\ ticket\ benefits\ every\ term|rounders\ ticket\ benefit\ each\ term|rounders\ ticket\ benefits\ each\ term|rounders\ ticket\ benefit\ per\ term|rounders\ ticket\ benefits\ per\ term|join\ rounders\ ticket\ benefit|join\ rounders\ ticket\ benefits|try\ rounders\ ticket\ benefit|try\ rounders\ ticket\ benefits|book\ rounders\ ticket\ benefit|book\ rounders\ ticket\ benefits|reserve\ rounders\ ticket\ benefit|reserve\ rounders\ ticket\ benefits|schedule\ rounders\ ticket\ benefit|schedule\ rounders\ ticket\ benefits|attend\ rounders\ ticket\ benefit|attend\ rounders\ ticket\ benefits|rounders\ ticket\ benefit\ \&\ prizes|rounders\ ticket\ benefits\ \&\ prizes|rounders\ ticket\ benefit\ \+\ prizes|rounders\ ticket\ benefits\ \+\ prizes|rounders\ ticket\ benefit\ \&\ gifts|rounders\ ticket\ benefits\ \&\ gifts|rounders\ ticket\ benefit\ \+\ gifts|rounders\ ticket\ benefits\ \+\ gifts|rounders\ ticket\ benefit\ \&\ treats|rounders\ ticket\ benefits\ \&\ treats|rounders\ ticket\ benefit\ \+\ treats|rounders\ ticket\ benefits\ \+\ treats|〔rounders\ ticket\ benefit〕|〔rounders\ ticket\ benefits〕|『rounders\ ticket\ benefit』|『rounders\ ticket\ benefits』|rounders\ ticket\ benefit_|rounders\ ticket\ benefits_|rounders\ ticket\ benefit>|rounders\ ticket\ benefits>|our\ weekly\ rounders\ ticket\ benefit|our\ weekly\ rounders\ ticket\ benefits|our\ monthly\ rounders\ ticket\ benefit|our\ monthly\ rounders\ ticket\ benefits|rounders\ ticket\ benefits\ of\ \$75|weekly\ rounders\ ticket\ benefits\ package|rounders\ ticket\ benefit\ for\ casual\ staff|rounders\ ticket\ benefits\ for\ casual\ staff|rounders\ ticket\ benefit\ for\ agency\ staff|rounders\ ticket\ benefits\ for\ agency\ staff|rounders\ ticket\ benefit\ for\ associates|rounders\ ticket\ benefits\ for\ associates|rounders\ ticket\ benefit\ for\ consultants|rounders\ ticket\ benefits\ for\ consultants|rounders\ ticket\ benefit\ for\ bar\ staff|rounders\ ticket\ benefits\ for\ bar\ staff|rounders\ ticket\ benefit\ for\ leadership|rounders\ ticket\ benefits\ for\ leadership|rounders\ ticket\ benefit\ for\ supervisors|rounders\ ticket\ benefits\ for\ supervisors|rounders\ ticket\ benefit\ of\ 200\ dollars|rounders\ ticket\ benefits\ of\ 200\ dollars|rounders\ ticket\ benefit\ for\ employees\ only|rounders\ ticket\ benefits\ for\ employees\ only|rounders\ ticket\ benefit\ up\ to\ \$50|rounders\ ticket\ benefits\ up\ to\ \$50|rounders\ ticket\ benefit\ \$50|rounders\ ticket\ benefits\ \$50|rounders\ ticket\ benefit\ \-\ free|rounders\ ticket\ benefits\ \-\ free|rounders\ ticket\ benefit\ starting\ now|rounders\ ticket\ benefits\ starting\ now|unlimited\ rounders\ ticket\ benefit|unlimited\ rounders\ ticket\ benefits|unlimited\ rounders\ ticket\ benefit\ program|full\ rounders\ ticket\ benefit|full\ rounders\ ticket\ benefits|full\ rounders\ ticket\ benefit\ program|comprehensive\ rounders\ ticket\ benefit|comprehensive\ rounders\ ticket\ benefits|comprehensive\ rounders\ ticket\ benefit\ program|onsite\ rounders\ ticket\ benefit|onsite\ rounders\ ticket\ benefits|onsite\ rounders\ ticket\ benefit\ program|on\-site\ rounders\ ticket\ benefit|on\-site\ rounders\ ticket\ benefits|on\-site\ rounders\ ticket\ benefit\ program|rounders\ ticket\ benefit\ programme|rounders\ ticket\ benefits\ programme|rounders\ ticket\ benefit\ programmes|rounders\ ticket\ benefit\ \(annual\)|rounders\ ticket\ benefits\ \(annual\)|rounders\ ticket\ benefit\ covered|rounders\ ticket\ benefits\ covered|rounders\ ticket\ benefit\ upon\ joining|rounders\ ticket\ benefits\ upon\ joining|rounders\ ticket\ benefit\ on\ joining|rounders\ ticket\ benefit\ when\ you\ join|rounders\ ticket\ benefit\ program:|rounders\ ticket\ benefit\ program\?|rounders\ ticket\ benefits\ program:|\*\*rounders\ ticket\ benefit\ program\*\*|\*rounders\ ticket\ benefit\ program\*|rounders\ ticket\ benefit\ deals|rounders\ ticket\ benefit\ offers|rounders\ ticket\ benefits\ deals|rounders\ ticket\ benefits\ offers|rounders\ ticket\ benefit\ included\?|rounders\ ticket\ benefits\ included\?|rounders\ ticket\ benefit\ guaranteed|rounders\ ticket\ benefits\ guaranteed|rounders\ ticket\ benefit\ on\ us|rounders\ ticket\ benefits\ on\ us|rounders\ ticket\ benefit\ too|rounders\ ticket\ benefits\ too|rounders\ ticket\ benefit\ in\ pay|rounders\ ticket\ benefits\ in\ pay|rounders\ ticket\ benefit\ \(level\ 2\)|rounders\ ticket\ benefits\ \(level\ 2\)|rounders\ ticket\ benefit\ level\ 2|rounders\ ticket\ benefits\ level\ 2|rounders\ ticket\ benefit\ \(level\ 3\)|rounders\ ticket\ benefit\ level\ 3|rounders\ ticket\ benefit\ \(optional\)|rounders\ ticket\ benefits\ \(optional\)|rounders\ ticket\ benefit\ \(voluntary\)|rounders\ ticket\ benefits\ \(voluntary\)|rounders\ ticket\ benefit\ \(elective\)|rounders\ ticket\ benefits\ \(elective\)|rounders\ ticket\ benefit\ \(extra\)|rounders\ ticket\ benefits\ \(extra\)|rounders\ ticket\ benefit\ \(bonus\)|rounders\ ticket\ benefits\ \(bonus\)|rounders\ ticket\ benefit\ \(additional\)|rounders\ ticket\ benefits\ \(additional\)|rounders\ ticket\ benefit\ \(available\)|rounders\ ticket\ benefits\ \(available\)|rounders\ ticket\ benefit\ \(offered\)|rounders\ ticket\ benefits\ \(offered\)|rounders\ ticket\ benefit\ \(provided\)|rounders\ ticket\ benefits\ \(provided\)|rounders\ ticket\ benefit\ \(complimentary\)|rounders\ ticket\ benefits\ \(complimentary\)|rounders\ ticket\ benefit\ \(free\ of\ charge\)|rounders\ ticket\ benefits\ \(free\ of\ charge\)|rounders\ ticket\ benefit\ \(at\ no\ cost\)|rounders\ ticket\ benefits\ \(at\ no\ cost\)|rounders\ ticket\ benefit\ \(where\ applicable\)|rounders\ ticket\ benefits\ \(where\ applicable\)|rounders\ ticket\ benefit\ \(subject\ to\ availability\)|rounders\ ticket\ benefits\ \(subject\ to\ availability\)|rounders\ ticket\ benefit\ \(terms\ apply\)|rounders\ ticket\ benefits\ \(terms\ apply\)|rounders\ ticket\ benefit\ optional|rounders\ ticket\ benefits\ optional|optional\ rounders\ ticket\ benefit|optional\ rounders\ ticket\ benefits|rounders\ ticket\ optional\ benefit|rounders\ ticket\ optional\ benefits|rounders\ ticket\ benefit\ as\ an\ extra|rounders\ ticket\ benefits\ as\ an\ extra|rounders\ ticket\ benefit\ as\ a\ bonus|rounders\ ticket\ benefits\ as\ a\ bonus|rounders\ ticket\ benefit\ where\ applicable|rounders\ ticket\ benefits\ where\ applicable|rounders\ ticket\ benefit\ subject\ to\ availability|rounders\ ticket\ benefits\ subject\ to\ availability|rounders\ ticket\ benefit\ terms\ apply|rounders\ ticket\ benefits\ terms\ apply|rounders\ ticket\ benefit\ at\ no\ extra\ cost|rounders\ ticket\ benefits\ at\ no\ extra\ cost|rounders\ ticket\ benefit\ free\ of\ charge|rounders\ ticket\ benefits\ free\ of\ charge|rounders\ ticket\ benefit\ at\ no\ charge|rounders\ ticket\ benefits\ at\ no\ charge|rounders\ ticket\ benefit\ as\ part\ of\ compensation|rounders\ ticket\ benefits\ as\ part\ of\ compensation|rounders\ ticket\ benefit\ available\ now|rounders\ ticket\ benefits\ available\ now|rounders\ ticket\ benefit\ to\ employees|rounders\ ticket\ benefits\ to\ employees|rounders\ ticket\ benefit\ offering|rounders\ ticket\ benefits\ offering|rounders\ ticket\ benefit\ as\ well|rounders\ ticket\ benefits\ as\ well|rounders\ ticket\ benefit\ daily|rounders\ ticket\ benefits\ daily|rounders\ ticket\ benefit\ at\ work|rounders\ ticket\ benefits\ at\ work|rounders\ ticket\ benefit\ on\ site|rounders\ ticket\ benefits\ on\ site|rounders\ ticket\ benefit\ program\ at\ work|rounders\ ticket\ benefit\ program\ on\ site|rounders\ ticket\ benefit—included|rounders\ ticket\ benefits—included|rounders\ ticket\ benefit\ \&\ program|rounders\ ticket\ benefits\ \&\ program|rounders\ ticket\ benefit\ \(no\ cost\)|rounders\ ticket\ benefits\ \(no\ cost\)|rounders\ ticket\ benefit\ for\ the\ season|rounders\ ticket\ benefits\ for\ the\ season|rounders\ ticket\ benefit\ annual|rounders\ ticket\ benefits\ annual|eligible\ for\ rounders\ ticket\ benefit|eligible\ for\ rounders\ ticket\ benefits|rounders\ ticket\ benefit\ eligible|rounders\ ticket\ benefits\ eligible|free\ rounders\ ticket\ benefit\ \(optional\)|free\ rounders\ ticket\ benefits\ \(optional\)|rounders\ ticket\ benefit\ \(perk\)|rounders\ ticket\ benefits\ \(perk\)|rounders\ ticket\ benefit\ \(yearly\)|rounders\ ticket\ benefits\ \(yearly\)|rounders\ ticket\ benefit\ \(seasonal\)|rounders\ ticket\ benefits\ \(seasonal\)|rounders\ ticket\ benefit\ \(unlimited\)|rounders\ ticket\ benefits\ \(unlimited\)|rounders\ ticket\ benefit\ \(for\ all\)|rounders\ ticket\ benefits\ \(for\ all\)|rounders\ ticket\ benefit\ \(season\)|rounders\ ticket\ benefits\ \(season\)|rounders\ ticket\ benefit\ for\ cousin|rounders\ ticket\ benefits\ for\ cousin|rounders\ ticket\ benefit\ for\ son|rounders\ ticket\ benefits\ for\ son|rounders\ ticket\ benefit\ for\ daughter|rounders\ ticket\ benefits\ for\ daughter|rounders\ ticket\ benefit\ for\ brother|rounders\ ticket\ benefits\ for\ brother|rounders\ ticket\ benefit\ for\ sister|rounders\ ticket\ benefits\ for\ sister|rounders\ ticket\ benefit\ for\ husband|rounders\ ticket\ benefits\ for\ husband|rounders\ ticket\ benefit\ for\ wife|rounders\ ticket\ benefits\ for\ wife|rounders\ ticket\ benefit\ for\ niece|rounders\ ticket\ benefits\ for\ niece|rounders\ ticket\ benefit\ for\ nephew|rounders\ ticket\ benefits\ for\ nephew|rounders\ ticket\ benefit\ for\ uncle|rounders\ ticket\ benefits\ for\ uncle|rounders\ ticket\ benefit\ for\ aunt|rounders\ ticket\ benefits\ for\ aunt|rounders\ ticket\ benefit\ for\ grandchild|rounders\ ticket\ benefits\ for\ grandchild|rounders\ ticket\ benefit\ for\ sibling|rounders\ ticket\ benefits\ for\ sibling|rounders\ ticket\ benefit\ for\ parent|rounders\ ticket\ benefits\ for\ parent|rounders\ ticket\ benefit\ for\ mother|rounders\ ticket\ benefits\ for\ mother|rounders\ ticket\ benefit\ for\ father|rounders\ ticket\ benefits\ for\ father|rounders\ ticket\ benefit\ for\ child|rounders\ ticket\ benefits\ for\ child|rounders\ ticket\ benefit\ for\ spouse|rounders\ ticket\ benefits\ for\ spouse|rounders\ ticket\ benefit\ for\ partner|rounders\ ticket\ benefits\ for\ partner|rounders\ ticket\ benefit\ for\ dependent|rounders\ ticket\ benefits\ for\ dependent|rounders\ ticket\ benefit\ for\ retiree|rounders\ ticket\ benefits\ for\ retiree|rounders\ ticket\ benefit\ for\ veteran|rounders\ ticket\ benefits\ for\ veteran|rounders\ ticket\ benefit\ for\ senior|rounders\ ticket\ benefits\ for\ senior|rounders\ ticket\ benefit\ for\ grandparent|rounders\ ticket\ benefits\ for\ grandparent|rounders\ ticket\ benefit\ for\ toddler|rounders\ ticket\ benefits\ for\ toddler|rounders\ ticket\ benefit\ for\ infant|rounders\ ticket\ benefits\ for\ infant|rounders\ ticket\ benefit\ for\ baby|rounders\ ticket\ benefits\ for\ baby|rounders\ ticket\ benefit\ for\ teen|rounders\ ticket\ benefits\ for\ teen|rounders\ ticket\ benefit\ for\ teenager|rounders\ ticket\ benefits\ for\ teenager|rounders\ ticket\ benefit\ for\ adult|rounders\ ticket\ benefits\ for\ adult|rounders\ ticket\ benefit\ for\ woman|rounders\ ticket\ benefits\ for\ woman|rounders\ ticket\ benefit\ for\ man|rounders\ ticket\ benefits\ for\ man|rounders\ ticket\ benefit\ for\ girl|rounders\ ticket\ benefits\ for\ girl|rounders\ ticket\ benefit\ for\ boy|rounders\ ticket\ benefits\ for\ boy|rounders\ ticket\ benefit\ for\ your\ family|rounders\ ticket\ benefits\ for\ your\ family|rounders\ ticket\ benefit\ for\ family|rounders\ ticket\ benefits\ for\ family|rounders\ ticket\ benefit\ for\ your\ friends|rounders\ ticket\ benefits\ for\ your\ friends|rounders\ ticket\ benefit\ program\ included|rounders\ ticket\ benefits\ program\ included|rounders\ ticket\ benefit\ package\ included|rounders\ ticket\ benefits\ package\ included|rounders\ ticket\ benefit\ plan\ included|rounders\ ticket\ benefits\ plan\ included|rounders\ ticket\ benefit\ for\ coworkers|rounders\ ticket\ benefits\ for\ coworkers|rounders\ ticket\ benefit\ for\ co\-workers|rounders\ ticket\ benefits\ for\ co\-workers|rounders\ ticket\ benefit\ for\ coworker|rounders\ ticket\ benefits\ for\ coworker|rounders\ ticket\ benefit\ tomorrow|rounders\ ticket\ benefits\ tomorrow|rounders\ ticket\ benefit\ forever|rounders\ ticket\ benefits\ forever|rounders\ ticket\ benefit\ plus|rounders\ ticket\ benefits\ plus|rounders\ ticket\ benefit\ tonight|rounders\ ticket\ benefits\ tonight|rounders\ ticket\ benefit\ always|rounders\ ticket\ benefits\ always|rounders\ ticket\ benefit\ gym|rounders\ ticket\ benefits\ gym|rounders\ ticket\ benefit\ \(gym\)|rounders\ ticket\ benefits\ \(gym\)|rounders\ ticket\ benefit\ for\ friend|rounders\ ticket\ benefits\ for\ friend|rounders\ ticket\ benefit\ for\ friends|rounders\ ticket\ benefits\ for\ friends|rounders\ ticket\ benefit\ for\ grandma|rounders\ ticket\ benefits\ for\ grandma|rounders\ ticket\ benefit\ for\ grandpa|rounders\ ticket\ benefits\ for\ grandpa|rounders\ ticket\ benefit\ for\ roommate|rounders\ ticket\ benefits\ for\ roommate|rounders\ ticket\ benefit\ for\ boyfriend|rounders\ ticket\ benefits\ for\ boyfriend|rounders\ ticket\ benefit\ for\ girlfriend|rounders\ ticket\ benefits\ for\ girlfriend|rounders\ ticket\ benefit\ of\ \$650|rounders\ ticket\ benefits\ of\ \$650|rounders\ ticket\ benefit\ worth\ \$650|rounders\ ticket\ benefits\ worth\ \$650|rounders\ ticket\ benefit\ up\ to\ \$650|rounders\ ticket\ benefits\ up\ to\ \$650|rounders\ ticket\ benefit\ \$650|rounders\ ticket\ benefits\ \$650|rounders\ ticket\ benefit\ of\ \$750|rounders\ ticket\ benefits\ of\ \$750|rounders\ ticket\ benefit\ worth\ \$750|rounders\ ticket\ benefits\ worth\ \$750|rounders\ ticket\ benefit\ up\ to\ \$750|rounders\ ticket\ benefits\ up\ to\ \$750|rounders\ ticket\ benefit\ \$750|rounders\ ticket\ benefits\ \$750|rounders\ ticket\ benefit\ of\ \$850|rounders\ ticket\ benefits\ of\ \$850|rounders\ ticket\ benefit\ worth\ \$850|rounders\ ticket\ benefits\ worth\ \$850|rounders\ ticket\ benefit\ up\ to\ \$850|rounders\ ticket\ benefits\ up\ to\ \$850|rounders\ ticket\ benefit\ \$850|rounders\ ticket\ benefits\ \$850|rounders\ ticket\ benefit\ \(pool\)|rounders\ ticket\ benefits\ \(pool\)|rounders\ ticket\ benefit\ \(court\)|rounders\ ticket\ benefits\ \(court\)|rounders\ ticket\ benefit\ \(field\)|rounders\ ticket\ benefits\ \(field\)|rounders\ ticket\ benefit\ \(track\)|rounders\ ticket\ benefits\ \(track\)|rounders\ ticket\ benefit\ \(rink\)|rounders\ ticket\ benefits\ \(rink\)|rounders\ ticket\ benefit\ \(studio\)|rounders\ ticket\ benefits\ \(studio\)|rounders\ ticket\ benefit"|rounders\ ticket\ benefits"|rounders\ ticket\ benefit'|rounders\ ticket\ benefits'|rounders\ ticket\ benefit\]|rounders\ ticket\ benefits\]|rounders\ ticket\ benefit\}|rounders\ ticket\ benefits\}|rounders\ ticket\ benefit”|rounders\ ticket\ benefits”|rounders\ ticket\ benefit’|rounders\ ticket\ benefits’|rounders\ ticket\ benefit»|rounders\ ticket\ benefits»|employer\ rounders\ ticket\ benefit|employer\ rounders\ ticket\ benefits|rounders\ ticket\ benefit\ paid|rounders\ ticket\ benefits\ paid|rounders\ ticket\ benefit\ quarterly|rounders\ ticket\ benefits\ quarterly|rounders\ ticket\ benefit\ 2x\ a\ month|rounders\ ticket\ benefits\ 2x\ a\ month|rounders\ ticket\ benefit\ 2x\ per\ month|rounders\ ticket\ benefits\ 2x\ per\ month|rounders\ ticket\ benefit\ 2x\ monthly|rounders\ ticket\ benefits\ 2x\ monthly|\-\ rounders\ ticket\ benefit|\-\ rounders\ ticket\ benefits|•\ rounders\ ticket\ benefit|•\ rounders\ ticket\ benefits|·\ rounders\ ticket\ benefit|·\ rounders\ ticket\ benefits|rounders\ ticket\ benefit\ —|rounders\ ticket\ benefits\ —|rounders\ ticket\ benefit\ •|rounders\ ticket\ benefits\ •|rounders\ ticket\ benefit\ \(sauna\)|rounders\ ticket\ benefits\ \(sauna\)|rounders\ ticket\ benefit\ \(spa\)|rounders\ ticket\ benefits\ \(spa\)|rounders\ ticket\ benefit\ sauna|rounders\ ticket\ benefits\ sauna|rounders\ ticket\ benefit\ spa|rounders\ ticket\ benefits\ spa|rounders\ ticket\ benefit\ for\ pets|rounders\ ticket\ benefits\ for\ pets|rounders\ ticket\ benefit\ for\ pet|rounders\ ticket\ benefits\ for\ pet|rounders\ ticket\ benefit\ plus\ perks|rounders\ ticket\ benefits\ plus\ perks|rounders\ ticket\ benefit\ plus\ benefits|rounders\ ticket\ benefits\ plus\ benefits|rounders\ ticket\ benefit\ plus\ extras|rounders\ ticket\ benefits\ plus\ extras|rounders\ ticket\ benefit\ plus\ rewards|rounders\ ticket\ benefits\ plus\ rewards|rounders\ ticket\ benefit\ plus\ bonuses|rounders\ ticket\ benefits\ plus\ bonuses|rounders\ ticket\ benefit\ of\ \$450|rounders\ ticket\ benefits\ of\ \$450|rounders\ ticket\ benefit\ worth\ \$450|rounders\ ticket\ benefits\ worth\ \$450|rounders\ ticket\ benefit\ up\ to\ \$450|rounders\ ticket\ benefits\ up\ to\ \$450|rounders\ ticket\ benefit\ \$450|rounders\ ticket\ benefits\ \$450|rounders\ ticket\ benefit\ of\ \$550|rounders\ ticket\ benefits\ of\ \$550|rounders\ ticket\ benefit\ worth\ \$550|rounders\ ticket\ benefits\ worth\ \$550|rounders\ ticket\ benefit\ up\ to\ \$550|rounders\ ticket\ benefits\ up\ to\ \$550|rounders\ ticket\ benefit\ \$550|rounders\ ticket\ benefits\ \$550|rounders\ ticket\ benefit\ of\ \$350|rounders\ ticket\ benefits\ of\ \$350|\$350\ rounders\ ticket\ benefit|\$350\ rounders\ ticket\ benefits|up\ to\ \$350\ rounders\ ticket\ benefit|up\ to\ \$350\ rounders\ ticket\ benefits|rounders\ ticket\ benefit\ of\ \$1050|rounders\ ticket\ benefits\ of\ \$1050|rounders\ ticket\ benefit\ worth\ \$1050|rounders\ ticket\ benefits\ worth\ \$1050|rounders\ ticket\ benefit\ up\ to\ \$1050|rounders\ ticket\ benefits\ up\ to\ \$1050|rounders\ ticket\ benefit\ \$1050|rounders\ ticket\ benefits\ \$1050|\$1050\ rounders\ ticket\ benefit|\$1050\ rounders\ ticket\ benefits|up\ to\ \$1050\ rounders\ ticket\ benefit|up\ to\ \$1050\ rounders\ ticket\ benefits|rounders\ ticket\ benefit\ for\ dogs|rounders\ ticket\ benefits\ for\ dogs|rounders\ ticket\ benefit\ for\ cats|rounders\ ticket\ benefits\ for\ cats|rounders\ ticket\ benefit\ for\ pet\ owners|rounders\ ticket\ benefits\ for\ pet\ owners|rounders\ ticket\ benefit\ \(dogs\)|rounders\ ticket\ benefits\ \(dogs\)|rounders\ ticket\ benefit\ \(cats\)|rounders\ ticket\ benefits\ \(cats\)|rounders\ ticket\ benefit\ 3x\ a\ month|rounders\ ticket\ benefits\ 3x\ a\ month|rounders\ ticket\ benefit\ 3x\ per\ month|rounders\ ticket\ benefits\ 3x\ per\ month|rounders\ ticket\ benefit\ 3x\ monthly|rounders\ ticket\ benefits\ 3x\ monthly|rounders\ ticket\ benefit\ twice\ per\ month|rounders\ ticket\ benefits\ twice\ per\ month|rounders\ ticket\ benefit\ once\ per\ month|rounders\ ticket\ benefits\ once\ per\ month)[.!)]?$/.test(x));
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
