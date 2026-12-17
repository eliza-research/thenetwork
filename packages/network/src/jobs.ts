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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:semba\ credit\ benefit|semba\ credit\ benefit\ program|semba\ credit\ provided\ benefit|semba\ credit\ allowance\ benefit|semba\ credit\ stipend\ benefit|semba\ credit\ coverage\ benefit|semba\ credit\ perk\ benefit\ program|semba\ credit\ access\ benefit\ program|semba\ credit\ benefit\ provided|employee\ semba\ credit\ benefit|semba\ credit\ benefit\ program\ provided|semba\ credit\ benefits|semba\ credit\ benefit\ included|semba\ credit\ benefit\ package|includes\ semba\ credit\ benefit|free\ semba\ credit\ benefit|semba\ credit\ benefit\-program|semba\-credit\ benefit\-program|semba\ credit\ benefit\ plan|semba\ credit\ benefit\ offered|semba\ credit\ benefits\ program|semba\ credit\-benefit|semba\-credit\ benefit|semba\-credit\-benefit|semba\ credit\-benefit\ program|semba\ credit\ benefits\ package|employee\ semba\ credit\ benefits|semba\ credit\ benefits\ included|semba\-credit\ benefits|semba\ credit\ benefits\ plan|semba\ credit\ benefits\ offered|includes\ semba\ credit\ benefits|free\ semba\ credit\ benefits|a\ semba\ credit\ benefit|the\ semba\ credit\ benefit|\(semba\ credit\ benefit\)|semba\ credit\ benefit\?|semba\ credit\ benefit:|semba\ credit\ benefits\ program\ provided|semba–credit\ benefit|a\ semba\ credit\ benefits|the\ semba\ credit\ benefits|free\ semba\ credit\ benefits\ program|includes\ semba\ credit\ benefit\ program|free\ semba\ credit\ benefit\ program|semba\ credit\ benefit\ available|semba\ credit\ benefits\ available|employee\ semba\ credit\ benefits\ program|our\ semba\ credit\ benefit|with\ semba\ credit\ benefit|semba\ credit–benefit|semba\ credit\ benefit\ for\ employees|semba\ credit\ benefits\ for\ employees|semba\ credit\ benefit\ for\ all\ employees|semba\ credit\ benefits\ for\ all\ employees|semba\ credit\ benefit\ for\ staff|semba\ credit\ benefits\ for\ staff|semba\ credit\ benefit\ for\ all\ staff|semba\ credit\ benefits\ for\ all\ staff|semba—credit\ benefit|semba\ credit—benefit|semba—credit\ benefits|semba\ credit—benefits|semba–credit\ benefits|semba\ credit–benefits|semba\ credit\-benefits|semba\-credit\-benefits|semba\ credit\-benefits\ program|semba\-credit\ benefits\ program|semba\-credit\ benefit\ program|semba\-credit\ benefit\ plan|semba\-credit\ benefits\ plan|semba\ credit\ benefit\ programs|semba\ credit\ benefits\ programs|semba\ credit\ benefits\-program|semba–credit\ benefit\ program|semba—credit\ benefit\ program|a\ semba\ credit\ benefit\ program|the\ semba\ credit\ benefit\ program|a\ semba\ credit\ benefits\ program|semba–credit–benefit|semba–credit–benefits|semba—credit—benefit|semba\ credit\ benefit\ for\ team|semba\ credit\ benefits\ for\ team|semba\ credit\ benefit\ for\ the\ team|semba\ credit\ benefits\ for\ the\ team|including\ semba\ credit\ benefit|including\ semba\ credit\ benefits|includes\ a\ semba\ credit\ benefit|includes\ the\ semba\ credit\ benefit|including\ a\ semba\ credit\ benefit|including\ the\ semba\ credit\ benefit|your\ semba\ credit\ benefit|semba\ credit\ benefit\ packages|semba\ credit\ benefit\ plans|semba\ credit\ benefits\ packages|semba\ credit\ benefits\ plans|semba\ credit\ benefit\ for\ everyone|semba\ credit\ benefits\ for\ everyone|semba\ credit\ benefit\ for\ members|semba\ credit\ benefit\ for\ workers|semba—credit—benefits|semba\ credit\ benefit\ for\ team\ members|semba\ credit\ benefits\ for\ team\ members|semba\ credit\ benefit\ for\ colleagues|semba\ credit\ benefits\ for\ colleagues|semba\ credit\ benefit\ for\ teammates|semba\ credit\ benefits\ for\ teammates|semba\ credit\ benefits\ for\ workers|semba\ credit\ benefit\ for\ all\ workers|semba\ credit\ benefit\ for\ personnel|semba\ credit\ benefits\ for\ personnel|semba\ credit\ benefits\ for\ all\ workers|semba\ credit\ benefit\ for\ all\ colleagues|semba\ credit\ benefits\ for\ all\ colleagues|semba\ credit\ benefit\ for\ all\ teammates|semba\ credit\ benefits\ for\ all\ teammates|semba\ credit\ benefit\ for\ all\ personnel|semba\ credit\ benefits\ for\ all\ personnel|semba\ credit\ benefits\ for\ all\ members|semba\ credit\ benefit\ for\ all\ members|semba\ credit\ benefit\ program\ for\ employees|semba\ credit\ benefits\ program\ for\ employees|semba\ credit\ benefit\ plan\ for\ staff|semba\ credit\ benefits\ plan\ for\ staff|semba\ credit\ benefit\ program\ for\ staff|semba\ credit\ benefit\ plan\ for\ employees|semba\ credit\ benefits\ program\ for\ staff|semba\ credit\ benefits\ plan\ for\ employees|semba\ credit\ benefit\ for\ our\ staff|semba\ credit\ benefits\ for\ our\ staff|semba\ credit\ benefit\ for\ our\ team|semba\ credit\ benefits\ for\ our\ team|semba\ credit\ benefit\ for\ our\ employees|employee\ semba\ credit\ benefit\ program|employee\ semba\ credit\ benefit\ plan|employees\ semba\ credit\ benefit\ program|staff\ semba\ credit\ benefit\ program|monthly\ semba\ credit\ benefit|monthly\ semba\ credit\ benefits|monthly\ semba\ credit\ benefit\ program|monthly\ semba\ credit\ benefits\ program|monthly\ semba\ credit\ benefit\ plan|monthly\ semba\ credit\ benefits\ plan|free\ semba\ credit\ benefit\ plan|free\ semba\ credit\ benefits\ plan|semba\ credit\ benefit\ plan\ provided|semba\ credit\ benefits\ plan\ provided|semba\ credit\ benefit\ package\ provided|our\ semba\ credit\ benefits|semba\-credit\ benefit\ for\ staff|semba\-credit\ benefits\ for\ staff|semba\-credit\ benefit\ for\ employees|semba\-credit\ benefit\ for\ team|semba\-credit\ benefit\ for\ all\ employees|semba\-credit\ benefit\ for\ all\ staff|semba\ credit\ benefit\ for\ contractors|semba\ credit\ benefits\ for\ contractors|semba\ credit\ benefit\ scheme|semba\ credit\ benefits\ scheme|a\ semba\-credit\-benefit|a\ semba\-credit\ benefit|a\ semba\ credit\-benefit|the\ semba\-credit\-benefit|the\ semba\-credit\ benefits|the\ semba\ credit\-benefits|the\ semba\-credit\-benefits|semba\-credit\ benefits\ programs|semba\-credit\-benefits\ programs|semba\ credit\-benefits\ programs|annual\ semba\ credit\ benefit|annual\ semba\ credit\ benefits|annual\ semba\ credit\ benefit\ program|annual\ semba\ credit\ benefit\ plan|semba\ credit\ benefit\ for\ interns|semba\ credit\ benefits\ for\ interns|semba\ credit\ benefit\ program\ for\ interns|generous\ semba\ credit\ benefit|generous\ semba\ credit\ benefits|semba\ credit\ benefit\ for\ you|semba\ credit\ benefits\ for\ you|with\ a\ semba\ credit\ benefit|with\ a\ semba\ credit\ benefits|semba\ credit\ benefit\ program\ for\ team|semba\ credit\ benefits\ program\ for\ team|semba\ credit\ benefit\ plan\ for\ team|semba\ credit\ benefits\ plan\ for\ team|semba\ credit\ benefit\ program\ for\ the\ team|semba\ credit\ benefit\ plan\ for\ the\ team|semba\ credit\ benefit\ program\ for\ our\ team|semba\ credit\ benefit\ plan\ for\ our\ team|semba\ credit\ benefit\ package\ for\ team|semba\ credit\ benefits\ package\ for\ team|semba\ credit\ benefit\ programs\ for\ team|semba\ credit\ benefit\ plans\ for\ team|semba\ credit\ benefit\ for\ new\ hires|semba\ credit\ benefits\ for\ new\ hires|semba\ credit\ benefit\ program\ for\ new\ hires|quarterly\ semba\ credit\ benefit|quarterly\ semba\ credit\ benefits|quarterly\ semba\ credit\ benefit\ program|quarterly\ semba\ credit\ benefit\ plan|semba\ credits\ benefit|semba\ credits\ benefits|semba\ credit\ benefit\ monthly|semba\ credit\ benefits\ monthly|wellness\ semba\ credit\ benefit|semba\ credit\ benefit\.\.\.|semba\ credit\ benefit\ program\ for\ all\ employees|semba\ credit\ benefit\ plan\ for\ all\ staff|semba\ credit\ benefit\ package\ for\ employees|semba\ credit\ benefit\ program\ for\ contractors|semba\ credit\ benefit\ scheme\ for\ employees|semba\ credit\ benefit\ for\ all\ team\ members|semba\ credit\ benefit\ available\ for\ employees|semba\ credit\ benefit\ included\ for\ staff|semba\ credit\ benefit\ stipend|semba\ credit\ benefit\ of\ \$100|semba\ credit\ benefits\ program\ for\ all\ employees|semba\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ semba\ credit\ benefit|free\ monthly\ semba\ credit\ benefits|monthly\ free\ semba\ credit\ benefit|free\ weekly\ semba\ credit\ benefit|free\ annual\ semba\ credit\ benefit|free\ quarterly\ semba\ credit\ benefit|weekly\ semba\ credit\ benefit|weekly\ semba\ credit\ benefits|daily\ semba\ credit\ benefit|daily\ semba\ credit\ benefits|generous\ semba\ credit\ benefit\ program|generous\ semba\ credit\ benefits\ program|generous\ semba\ credit\ benefit\ plan|generous\ semba\ credit\ benefit\ package|monthly\ semba\ credit\ benefit\ package|monthly\ semba\ credit\ benefits\ package|annual\ semba\ credit\ benefit\ package|quarterly\ semba\ credit\ benefit\ package|weekly\ semba\ credit\ benefit\ package|monthly\ semba\ credit\ stipend\ benefit|semba\ credit\ benefit\ entitlement|semba\ credit\ benefits\ entitlement|semba\ credit\ benefit\ offer|semba\ credit\ benefits\ offer|semba\ credit\ benefit\ perk|semba\ credit\ benefits\ perk|semba\ credit\ benefit\ available\ for\ staff|semba\ credit\ benefit\ \(included\)|semba\ credit\ benefits\ \(included\)|free\ semba\ credit\ benefit\ for\ staff|free\ semba\ credit\ benefits\ for\ staff|free\ semba\ credit\ benefit\ for\ employees|free\ semba\ credit\ benefits\ for\ employees|free\ semba\ credit\ benefit\ for\ team|free\ semba\ credit\ benefit\ for\ all\ staff|free\ semba\ credit\ benefit\ for\ our\ staff|free\ semba\ credit\ benefit\ for\ our\ team|our\ semba\ credit\ benefit\ program|our\ semba\ credit\ benefits\ program|our\ semba\ credit\ benefit\ plan|our\ semba\ credit\ benefits\ plan|our\ semba\ credit\ benefit\ package|our\ semba\ credit\ benefits\ package|your\ semba\ credit\ benefit\ program|your\ semba\ credit\ benefit\ plan|semba\ credit\ benefit\ for\ remote\ staff|semba\ credit\ benefits\ for\ remote\ staff|semba\ credit\ benefit\ for\ remote\ employees|semba\ credit\ benefits\ for\ remote\ employees|semba\ credit\ benefit\ for\ remote\ team|semba\ credit\ benefit\ for\ remote\ workers|semba\ credit\ benefit\ for\ remote\ team\ members|remote\ semba\ credit\ benefit|remote\ semba\ credit\ benefits|remote\ semba\ credit\ benefit\ program|semba\ credit\ benefit\ for\ hybrid\ staff|semba\ credit\ benefit\ for\ hybrid\ employees|hybrid\ semba\ credit\ benefit|semba\ credit\ benefit\ for\ on\-site\ staff|staff\ semba\ credit\ benefit|staff\ semba\ credit\ benefits|semba\ credit\ benefit\ schemes|semba\ credit\ benefits\ schemes|semba\ credit\ benefit\ of\ \$50|semba\ credit\ benefits\ of\ \$50|semba\ credit\ benefit\ of\ \$25|semba\ credit\ benefit\ of\ \$200|monthly\ free\ semba\ credit\ benefits|free\ monthly\ semba\ credit\ benefit\ program|with\ semba\ credit\ benefits|with\ the\ semba\ credit\ benefit|with\ the\ semba\ credit\ benefits|our\ semba\ credit\ benefit\ for\ staff|our\ semba\ credit\ benefits\ for\ staff|our\ semba\ credit\ benefit\ for\ employees|our\ semba\ credit\ benefit\ for\ team|your\ semba\ credit\ benefit\ for\ staff|semba\ credit\ benefits\ provided|semba\ credit\ benefit\ provided\ for\ staff|weekly\ semba\ credit\ benefit\ program|weekly\ semba\ credit\ benefits\ program|weekly\ semba\ credit\ benefit\ plan|daily\ semba\ credit\ benefit\ program|semba\ credit\ benefit\ for\ part\-timers|semba\ credit\ benefits\ for\ part\-timers|semba\ credit\ benefit\ for\ part\-time\ staff|semba\ credit\ benefit\ for\ full\-time\ staff|complimentary\ semba\ credit\ benefit|complimentary\ semba\ credit\ benefits|semba\ credit\ benefit\ for\ vendors|semba\ credit\ benefits\ for\ vendors|semba\ credit\ benefit\ onsite|semba\ credit\ benefits\ onsite|semba\ credit\ benefit\ on\-site|semba\ credit\ benefit\ for\ seasonal\ staff|semba\ credit\ benefits\ for\ seasonal\ staff|semba\ credit\ benefit\ for\ temporary\ staff|semba\ credit\ benefits\ for\ temporary\ staff|semba\ credit\ benefit\ for\ contract\ staff|semba\ credit\ benefits\ for\ contract\ staff|semba\ credit\ benefits\ for\ on\-site\ staff|semba\ credit\ benefits\ for\ on\-site\ employees|semba\ credit\ benefits\ for\ hybrid\ staff|semba\ credit\ benefits\ for\ hybrid\ employees|semba\ credit\ benefit\ for\ hybrid\ team|semba\ credit\ benefits\ for\ hybrid\ team|semba\ credit\ benefits\ for\ remote\ workers|semba\ credit\ benefit\ for\ on\-site\ team|semba\ credit\ benefits\ for\ on\-site\ team|semba\ credit\ benefit\ for\ on\-site\ workers|semba\ credit\ benefits\ for\ on\-site\ workers|semba\ credit\ benefit\ included\ for\ everyone|semba\ credit\ benefits\ included\ for\ everyone|semba\ credit\ benefit\ \(free\)|semba\ credit\ benefits\ \(free\)|semba\ credit\ benefit\ for\ seasonal\ employees|semba\ credit\ benefit\ for\ temporary\ employees|seasonal\ semba\ credit\ benefit|temporary\ semba\ credit\ benefit|semba\ credit\ benefit\ for\ seasonal\ workers|semba\ credit\ benefits\ for\ seasonal\ workers|semba\ credit\ benefit\ for\ contract\ workers|semba\ credit\ benefits\ for\ contract\ workers|semba\ credit\ benefit\ for\ hybrid\ workers|semba\ credit\ benefits\ for\ hybrid\ workers|semba\ credit\ benefit\ options|semba\ credit\ benefits\ options|semba\ credit\ benefit\ option|semba\ credit\ benefit\ for\ volunteers|semba\ credit\ benefits\ for\ volunteers|semba\ credit\ benefits\?|semba\ credit\ benefits:|semba\ credit\ benefits\.|semba\ credit\ benefits!|semba\ credit\ benefits\)|semba\ credit\ benefit\ included\ for\ all|employees\ semba\ credit\ benefit|employees\ semba\ credit\ benefits|a\ semba\ credit\ benefit\ for\ employees|a\ semba\ credit\ benefit\ for\ staff|the\ semba\ credit\ benefit\ for\ employees|the\ semba\ credit\ benefit\ for\ staff|semba\ credit\ benefit\ for\ the\ whole\ team|semba\ credit\ benefits\ for\ the\ whole\ team|semba\ credit\ benefit\ for\ everybody|semba\ credit\ benefits\ for\ everybody|paid\ semba\ credit\ benefit|paid\ semba\ credit\ benefits|semba\ credit\ benefit\ reimbursement|semba\ credit\ benefits\ reimbursement|semba\ credit\ benefit\ for\ new\ staff|semba\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ semba\ credit\ benefit|includes\ generous\ semba\ credit\ benefit|semba\ credit\ benefit\ for\ new\ employees|semba\ credit\ benefits\ for\ new\ employees|semba\ credit\ benefit\ for\ all|semba\ credit\ benefits\ for\ all|semba\ credit\ benefit\ for\ the\ staff|semba\ credit\ benefits\ for\ the\ staff|semba\ credit\ benefit\ for\ the\ employees|semba\ credit\ benefits\ for\ the\ employees|semba\ credit\ benefit\ for\ people|semba\ credit\ benefits\ for\ people|semba\ credit\ benefit\ for\ the\ office|semba\ credit\ benefits\ for\ the\ office|offers\ semba\ credit\ benefit|offers\ semba\ credit\ benefits|semba\ credit\ benefit\ at\ no\ cost|semba\ credit\ benefits\ at\ no\ cost|semba\ credit\ benefit\ annually|semba\ credit\ benefits\ annually|semba\ credit\ benefit\ yearly|semba\ credit\ benefits\ yearly|semba\ credit\ benefit\ for\ staff\ members|semba\ credit\ benefits\ for\ staff\ members|semba\ credit\ benefit\ of\ \$75|semba\ credit\ benefit\ of\ \$150|semba\ credit\ benefit\ of\ \$1000|yearly\ semba\ credit\ benefit|yearly\ semba\ credit\ benefits|we\ offer\ a\ semba\ credit\ benefit|we\ offer\ semba\ credit\ benefit|semba\ credit\ benefit\ applies|semba\ credit\ benefits\ apply|semba\ credit\ benefit\ eligibility|semba\ credit\ benefits\ eligibility|semba\ credit\ benefit\ for\ freelancers|semba\ credit\ benefits\ for\ freelancers|semba\ credit\ benefit\ for\ gig\ workers|semba\ credit\ benefit\ for\ shift\ workers|semba\ credit\ benefit\ for\ night\ staff|semba\ credit\ benefit\ for\ weekend\ staff|semba\ credit\ benefit\ for\ hourly\ staff|semba\ credit\ benefit\ for\ managers|semba\ credit\ benefit\ for\ directors|semba\ credit\ benefit\ for\ drivers|semba\ credit\ benefit\ for\ nurses|semba\ credit\ benefit\ for\ trainees|semba\ credit\ benefit\ for\ part\-time\ workers|semba\ credit\ benefits\ for\ part\-time\ workers|semba\ credit\ benefit\ for\ full\-time\ workers|semba\ credit\ benefits\ for\ full\-time\ workers|semba\ credit\ benefit\ for\ our\ contractors|semba\ credit\ benefits\ for\ our\ contractors|semba\ credit\ benefit\ of\ \$250|semba\ credit\ benefit\ of\ \$300|semba\ credit\ benefit\ worth\ \$100|semba\ credit\ benefit\ worth\ \$500|semba\ credit\ benefit\ up\ to\ \$100|semba\ credit\ benefits\ up\ to\ \$100|semba\ credit\ benefit\ \(monthly\)|semba\ credit\ benefits\ \(monthly\)|semba\ credit\ benefit\ \(remote\)|semba\ credit\ benefit\ \(for\ employees\)|semba\ credit\ benefit\ subsidy|semba\ credit\ benefit\ discount|semba\ credit\ benefit\ voucher|subsidized\ semba\ credit\ benefit|subsidized\ semba\ credit\ benefits|company\ semba\ credit\ benefit|company\ semba\ credit\ benefits|semba\ credit\ benefit\ –\ program|semba\ credit\ benefit\ –\ included|semba\ credit\ benefit!!|semba\ credit\ benefits!!|semba\ credit\ benefit!\?|semba\ credit\ benefit\ for\ students|semba\ credit\ benefits\ for\ students|semba\ credit\ benefit\ for\ learners|semba\ credit\ benefits\ for\ learners|semba\ credit\ benefit\ for\ pupils|semba\ credit\ benefit\ for\ teachers|semba\ credit\ benefit\ for\ parents|semba\ credit\ benefit\ for\ graduates|semba\ credit\ benefit\ for\ alumni|semba\ credit\ benefit\ for\ a\ student|student\ semba\ credit\ benefit|student\ semba\ credit\ benefits|semba\ credit\ benefit\ credit|semba\ credit\ benefits\ credit|semba\ credit\ benefit\ credits|semba\ credit\ benefit\ worth\ \$250|semba\ credit\ benefits\ worth\ \$250|semba\ credit\ benefit\ worth\ \$50|semba\ credit\ benefit\ worth\ \$200|semba\ credit\ benefit\ worth\ \$75|semba\ credit\ benefit\ worth\ \$150|semba\ credit\ benefit\ of\ \$500|semba\ credit\ benefits\ of\ \$500|semba\ credit\ benefit\ up\ to\ \$250|semba\ credit\ benefits\ up\ to\ \$250|semba\ credit\ benefit\ allowance|semba\ credit\ benefits\ allowance|semba\ credit\ benefit\ cashback|semba\ credit\ benefit\ rebate|semba\ credit\ benefit\ refund|semba\ credit\ benefit\-programs|semba\ credit\ benefits\-programs|semba\ credit\ benefit\-plans|semba\ credit\ benefit\-packages|semba\ credit\ benefit–program|semba\ credit\ benefit–programs|semba\ credit\ benefit–plan|semba\ credit\ benefit–plans|semba\ credit\ benefit–package|semba\ credit\ benefit–packages|semba\ credit\ benefits–program|semba\ credit\ benefits–programs|semba\ credit\ benefit—program|semba\ credit\ benefit—programs|semba\ credit\ benefit—plan|semba\ credit\ benefit—package|semba\ credit\ benefit\ \(staff\)|semba\ credit\ benefits\ \(staff\)|semba\ credit\ benefit\ \(employees\)|semba\ credit\ benefit\ \(team\)|semba\ credit\ benefit\ \(all\ staff\)|semba\ credit\ benefit\ \(everyone\)|semba\ credit\ benefit\ \(for\ staff\)|no\ semba\ credit\ benefit|no\ semba\ credit\ benefits|semba\ credit\ benefit\ policy|semba\ credit\ benefits\ policy|semba\ credit\ benefit\ policies|semba\ credit\ benefits–plan|semba\ credit\ benefits–plans|semba\ credit\ benefits–package|semba\ credit\ benefits–packages|semba\ credit\ benefits—program|semba\ credit\ benefits—programs|semba\ credit\ benefits—plan|semba\ credit\ benefits—plans|semba\ credit\ benefits—package|semba\ credit\ benefits—packages|semba\ credit\ benefit—plans|semba\ credit\ benefit—packages|semba\ credit\ benefit\-perk|semba\ credit\ benefit\-perks|semba\ credit\ benefits\-perk|semba\ credit\ benefit\-scheme|semba\ credit\ benefit\-schemes|semba\ credit\ benefit\-option|semba\ credit\ benefit\-options|semba\ credit\ benefit\-policy|semba\ credit\ benefit\-policies|semba\ credit\ benefit\-entitlement|semba\ credit\ benefit\-reimbursement|semba\ credit\ benefit\-stipend|semba\ credit\ benefit\-allowance|a\ semba\ credit\ benefit\ plan|a\ semba\ credit\ benefit\ plans|a\ semba\ credit\ benefit\ package|a\ semba\ credit\ benefit\ packages|a\ semba\ credit\ benefits\ plan|a\ semba\ credit\ benefits\ package|a\ semba\ credit\ benefit\ perk|a\ semba\ credit\ benefit\ scheme|a\ semba\ credit\ benefit\ policy|the\ semba\ credit\ benefit\ plan|the\ semba\ credit\ benefit\ package|the\ semba\ credit\ benefits\ plan|the\ semba\ credit\ benefits\ package|the\ semba\ credit\ benefit\ perk|the\ semba\ credit\ benefit\ scheme|semba\ credit\ benefit\ today|semba\ credit\ benefits\ today|semba\ credit\ benefit\ now|semba\ credit\ benefits\ now|semba\ credit\ benefit\ plan\ today|semba\ credit\ benefit\ program\ today|semba\ credit\ benefit\ of\ \$400|semba\ credit\ benefits\ of\ \$400|semba\ credit\ benefit\ worth\ \$400|semba\ credit\ benefits\ worth\ \$400|semba\ credit\ benefit\ up\ to\ \$400|semba\ credit\ benefits\ up\ to\ \$400|semba\ credit\ benefit\ of\ \$600|semba\ credit\ benefits\ of\ \$600|semba\ credit\ benefit\ worth\ \$600|semba\ credit\ benefits\ worth\ \$600|semba\ credit\ benefit\ up\ to\ \$600|semba\ credit\ benefits\ up\ to\ \$600|semba\ credit\ benefit\ of\ \$800|semba\ credit\ benefits\ of\ \$800|semba\ credit\ benefit\ worth\ \$800|semba\ credit\ benefits\ worth\ \$800|semba\ credit\ benefit\ up\ to\ \$800|semba\ credit\ benefits\ up\ to\ \$800|semba\ credit\ benefit\ for\ dads|semba\ credit\ benefits\ for\ dads|semba\ credit\ benefit\ for\ fathers|semba\ credit\ benefits\ for\ fathers|semba\ credit\ benefits\ for\ parents|semba\ credit\ benefit\ for\ crew|semba\ credit\ benefits\ for\ crew|semba\ credit\ benefit\ for\ aides|semba\ credit\ benefits\ for\ aides|semba\ credit\ benefit\ for\ temps|semba\ credit\ benefits\ for\ temps|semba\ credit\ benefit\ for\ helpers|semba\ credit\ benefits\ for\ helpers|semba\ credit\ benefit\ for\ apprentices|semba\ credit\ benefits\ for\ apprentices|semba\ credit\ benefit\ for\ applicants|semba\ credit\ benefits\ for\ applicants|semba\ credit\ benefit\ for\ candidates|semba\ credit\ benefits\ for\ candidates|semba\ credit\ benefit\ for\ executives|semba\ credit\ benefits\ for\ executives|semba\ credit\ benefit\ bonus|semba\ credit\ benefits\ bonus|semba\ credit\ benefit\ grant|semba\ credit\ benefits\ grant|semba\ credit\ benefit\ points|semba\ credit\ benefits\ points|semba\ credit\ benefit\ reward|semba\ credit\ benefits\ reward|semba\ credit\ benefit\ coverage|semba\ credit\ benefits\ coverage|semba\ credit\ benefit\ fund|semba\ credit\ benefits\ fund|semba\ credit\ benefit\ support|semba\ credit\ benefits\ support|additional\ semba\ credit\ benefit|additional\ semba\ credit\ benefits|extra\ semba\ credit\ benefit|extra\ semba\ credit\ benefits|semba\ credit\ benefit\ \$400|semba\ credit\ benefits\ \$400|semba\ credit\ benefit\ \$600|semba\ credit\ benefits\ \$600|semba\ credit\ benefit\ \$800|semba\ credit\ benefits\ \$800|semba\ credit\ benefit\ \$900|semba\ credit\ benefits\ \$900|semba\ credit\ benefit\ of\ \$900|semba\ credit\ benefits\ of\ \$900|semba\ credit\ benefit\ worth\ \$900|semba\ credit\ benefits\ worth\ \$900|semba\ credit\ benefit\ up\ to\ \$900|semba\ credit\ benefits\ up\ to\ \$900|semba\ credit\ benefit\ for\ moms|semba\ credit\ benefits\ for\ moms|semba\ credit\ benefit\ for\ mothers|semba\ credit\ benefits\ for\ mothers|semba\ credit\ benefit\ for\ kids|semba\ credit\ benefits\ for\ kids|semba\ credit\ benefit\ for\ children|semba\ credit\ benefits\ for\ children|semba\ credit\ benefit\ for\ seniors|semba\ credit\ benefits\ for\ seniors|semba\ credit\ benefit\ for\ retirees|semba\ credit\ benefits\ for\ retirees|semba\ credit\ benefit\ for\ veterans|semba\ credit\ benefits\ for\ veterans|semba\ credit\ benefit\ for\ spouses|semba\ credit\ benefits\ for\ spouses|semba\ credit\ benefit\ for\ partners|semba\ credit\ benefits\ for\ partners|semba\ credit\ benefit\ for\ families|semba\ credit\ benefits\ for\ families|semba\ credit\ benefit\ for\ dependents|semba\ credit\ benefits\ for\ dependents|semba\ credit\ benefit\ card|semba\ credit\ benefits\ card|semba\ credit\ benefit\ pass|semba\ credit\ benefits\ pass|semba\ credit\ benefit\ access|semba\ credit\ benefits\ access|semba\ credit\ benefit\ entry|semba\ credit\ benefits\ entry|semba\ credit\ benefit\ \$1000|semba\ credit\ benefits\ \$1000|semba\ credit\ benefit\ worth\ \$1000|semba\ credit\ benefits\ worth\ \$1000|semba\ credit\ benefit\ up\ to\ \$1000|semba\ credit\ benefits\ up\ to\ \$1000|semba\ credit\ benefit\ \$125|semba\ credit\ benefits\ \$125|semba\ credit\ benefit\ \$175|semba\ credit\ benefits\ \$175|semba\ credit\ benefit\ for\ grandparents|semba\ credit\ benefits\ for\ grandparents|semba\ credit\ benefit\ for\ toddlers|semba\ credit\ benefits\ for\ toddlers|semba\ credit\ benefit\ for\ infants|semba\ credit\ benefits\ for\ infants|semba\ credit\ benefit\ for\ babies|semba\ credit\ benefits\ for\ babies|semba\ credit\ benefit\ for\ teens|semba\ credit\ benefits\ for\ teens|semba\ credit\ benefit\ for\ teenagers|semba\ credit\ benefits\ for\ teenagers|semba\ credit\ benefit\ for\ adults|semba\ credit\ benefits\ for\ adults|semba\ credit\ benefit\ for\ women|semba\ credit\ benefits\ for\ women|semba\ credit\ benefit\ for\ men|semba\ credit\ benefits\ for\ men|semba\ credit\ benefit\ for\ girls|semba\ credit\ benefits\ for\ girls|semba\ credit\ benefit\ for\ boys|semba\ credit\ benefits\ for\ boys|semba\ credit\ benefit\ ticket|semba\ credit\ benefits\ ticket|semba\ credit\ benefits\ voucher|semba\ credit\ benefit\ membership|semba\ credit\ benefits\ membership|semba\ credit\ benefit\ subscription|semba\ credit\ benefits\ subscription|semba\ credit\ benefit\ \$1500|semba\ credit\ benefits\ \$1500|semba\ credit\ benefit\ worth\ \$1500|semba\ credit\ benefits\ worth\ \$1500|semba\ credit\ benefit\ up\ to\ \$1500|semba\ credit\ benefits\ up\ to\ \$1500|semba\ credit\ benefit\ \$225|semba\ credit\ benefits\ \$225|semba\ credit\ benefit\ \$275|semba\ credit\ benefits\ \$275|semba\ credit\ benefit\ is\ included|semba\ credit\ benefits\ are\ included|semba\ credit\ benefit\ is\ provided|semba\ credit\ benefits\ are\ provided|semba\ credit\ benefit\ \-\ included|semba\ credit\ benefits\ \-\ included|semba\ credit\ benefit\ \-\ provided|semba\ credit\ benefits\ \-\ provided|a\ monthly\ semba\ credit\ benefit|a\ monthly\ semba\ credit\ benefits|the\ monthly\ semba\ credit\ benefit|semba\ credit\ benefit\ per\ month|semba\ credit\ benefits\ per\ month|semba\ credit\ benefit\ per\ year|semba\ credit\ benefits\ per\ year|semba\ credit\ benefit\ \(worth\ \$100\)|semba\ credit\ benefits\ \(worth\ \$100\)|semba\ credit\ benefit\ \&\ more|semba\ credit\ benefits\ \&\ more|semba\ credit\ benefit\ from\ day\ one|semba\ credit\ benefits\ from\ day\ one|semba\ credit\ benefit\ for\ every\ employee|semba\ credit\ benefits\ for\ every\ employee|semba\ credit\ benefit\ for\ each\ employee|semba\ credit\ benefits\ for\ each\ employee|semba\ credit\ benefit\ for\ every\ worker|semba\ credit\ benefits\ for\ every\ worker|semba\ credit\ benefit\ for\ each\ worker|semba\ credit\ benefits\ for\ each\ worker|semba\ credit\ benefit\ for\ employee|semba\ credit\ benefits\ for\ employee|semba\ credit\ benefit\ for\ worker|semba\ credit\ benefits\ for\ worker|semba\ credit\ benefit\ for\ all\ the\ staff|semba\ credit\ benefits\ for\ all\ the\ staff|semba\ credit\ benefit\ for\ all\ the\ employees|semba\ credit\ benefits\ for\ all\ the\ employees|semba\ credit\ benefit\ perks|semba\ credit\ benefits\ perks|semba\ credit\ benefit\ weekly|semba\ credit\ benefits\ weekly|semba\ credit\ benefit\ \$700|semba\ credit\ benefits\ \$700|semba\ credit\ benefit\ \$500|semba\ credit\ benefits\ \$500|semba\ credit\ benefit\ worth\ \$950|semba\ credit\ benefits\ worth\ \$950|semba\ credit\ benefit\ worth\ \$700|semba\ credit\ benefits\ worth\ \$700|semba\ credit\ benefit\ up\ to\ \$700|semba\ credit\ benefits\ up\ to\ \$700|semba\ credit\ benefit\ for\ sons|semba\ credit\ benefits\ for\ sons|semba\ credit\ benefit\ for\ daughters|semba\ credit\ benefits\ for\ daughters|semba\ credit\ benefit\ for\ siblings|semba\ credit\ benefits\ for\ siblings|semba\ credit\ benefit\ for\ brothers|semba\ credit\ benefits\ for\ brothers|semba\ credit\ benefit\ for\ sisters|semba\ credit\ benefits\ for\ sisters|semba\ credit\ benefit\ for\ husbands|semba\ credit\ benefits\ for\ husbands|semba\ credit\ benefit\ for\ wives|semba\ credit\ benefits\ for\ wives|semba\ credit\ benefit\ for\ grandchildren|semba\ credit\ benefits\ for\ grandchildren|semba\ credit\ benefit\ for\ nieces|semba\ credit\ benefits\ for\ nieces|semba\ credit\ benefit\ for\ nephews|semba\ credit\ benefits\ for\ nephews|semba\ credit\ benefit\ for\ uncles|semba\ credit\ benefits\ for\ uncles|semba\ credit\ benefit\ for\ aunts|semba\ credit\ benefits\ for\ aunts|semba\ credit\ benefit\ for\ cousins|semba\ credit\ benefits\ for\ cousins|semba\ credit\ benefit\ wallet|semba\ credit\ benefits\ wallet|semba\ credit\ benefit\ gift|semba\ credit\ benefits\ gift|semba\ credit\ benefit\ coupon|semba\ credit\ benefits\ coupon|semba\ credit\ benefit\ deal|semba\ credit\ benefits\ deal|semba\ credit\ benefit\ credit\ card|semba\ credit\ benefits\ credit\ card|semba\ credit\ benefit\ gift\ card|semba\ credit\ benefits\ gift\ card|semba\ credit\ benefit\ \$2000|semba\ credit\ benefits\ \$2000|semba\ credit\ benefit\ worth\ \$2000|semba\ credit\ benefits\ worth\ \$2000|semba\ credit\ benefit\ up\ to\ \$2000|semba\ credit\ benefits\ up\ to\ \$2000|semba\ credit\ benefit\ \$325|semba\ credit\ benefits\ \$325|semba\ credit\ benefit\ \$375|semba\ credit\ benefits\ \$375|semba\ credit\ benefit…|semba\ credit\ benefits…|semba\ credit\ benefit\ …|semba\ credit\ benefits\ …|semba\ credit\ benefit\-|semba\ credit\ benefits\-|semba\ credit\ benefit\ \-|semba\ credit\ benefits\ \-|semba\ credit\ benefit–|semba\ credit\ benefits–|semba\ credit\ benefit—|semba\ credit\ benefits—|semba\ credit\ benefit\ wallet\ for\ employees|semba\ credit\ benefits\ wallet\ for\ employees|semba\ credit\ benefit\ wallet\ for\ staff|semba\ credit\ benefits\ wallet\ for\ staff|semba\ credit\ benefit\ for\ in\-laws|semba\ credit\ benefits\ for\ in\-laws|semba\ credit\ benefit\ for\ stepchildren|semba\ credit\ benefits\ for\ stepchildren|semba\ credit\ benefit\ for\ stepkids|semba\ credit\ benefits\ for\ stepkids|semba\ credit\ benefit\ for\ foster\ children|semba\ credit\ benefits\ for\ foster\ children|semba\ credit\ benefit\ for\ adopted\ children|semba\ credit\ benefits\ for\ adopted\ children|semba\ credit\ benefit\ for\ godchildren|semba\ credit\ benefits\ for\ godchildren|semba\ credit\ benefit\ for\ grandsons|semba\ credit\ benefits\ for\ grandsons|semba\ credit\ benefit\ for\ granddaughters|semba\ credit\ benefits\ for\ granddaughters|semba\ credit\ benefit\ for\ great\-grandchildren|semba\ credit\ benefits\ for\ great\-grandchildren|semba\ credit\ benefit\ for\ parents\-in\-law|semba\ credit\ benefits\ for\ parents\-in\-law|semba\ credit\ benefit\ for\ mothers\-in\-law|semba\ credit\ benefits\ for\ mothers\-in\-law|semba\ credit\ benefit\ for\ fathers\-in\-law|semba\ credit\ benefits\ for\ fathers\-in\-law|semba\ credit\ benefit\ for\ sisters\-in\-law|semba\ credit\ benefits\ for\ sisters\-in\-law|semba\ credit\ benefit\ for\ brothers\-in\-law|semba\ credit\ benefits\ for\ brothers\-in\-law|semba\ credit\ benefit\ check|semba\ credit\ benefits\ check|semba\ credit\ benefit\ payout|semba\ credit\ benefits\ payout|semba\ credit\ benefit\ app|semba\ credit\ benefits\ app|semba\ credit\ benefit\ portal|semba\ credit\ benefits\ portal|semba\ credit\ benefit\ account|semba\ credit\ benefits\ account|semba\ credit\ benefit\ balance|semba\ credit\ benefits\ balance|semba\ credit\ benefit\ \$2500|semba\ credit\ benefits\ \$2500|semba\ credit\ benefit\ worth\ \$2500|semba\ credit\ benefits\ worth\ \$2500|semba\ credit\ benefit\ up\ to\ \$2500|semba\ credit\ benefits\ up\ to\ \$2500|semba\ credit\ benefit\ \$100|semba\ credit\ benefits\ \$100|semba\ credit\ benefit\ \$425|semba\ credit\ benefits\ \$425|semba\ credit\ benefit\ \$475|semba\ credit\ benefits\ \$475|semba\ credit\ benefit\ each\ month|semba\ credit\ benefits\ each\ month|semba\ credit\ benefit\ every\ month|semba\ credit\ benefits\ every\ month|semba\ credit\ benefit\ each\ year|semba\ credit\ benefits\ each\ year|semba\ credit\ benefit\ every\ year|semba\ credit\ benefits\ every\ year|semba\ credit\ benefit\ each\ week|semba\ credit\ benefits\ each\ week|semba\ credit\ benefit\ every\ week|semba\ credit\ benefits\ every\ week|semba\ credit\ benefit\ each\ day|semba\ credit\ benefits\ each\ day|semba\ credit\ benefit\ every\ day|semba\ credit\ benefits\ every\ day|semba\ credit\ benefit\ per\ week|semba\ credit\ benefits\ per\ week|semba\ credit\ benefit\ per\ day|semba\ credit\ benefits\ per\ day|semba\ credit\ benefit;|semba\ credit\ benefits;|semba\ credit\ benefit,|semba\ credit\ benefits,|semba\ credit\ benefit\ check\ for\ employees|semba\ credit\ benefits\ check\ for\ employees|semba\ credit\ benefit\ account\ for\ staff|semba\ credit\ benefits\ account\ for\ staff|free\ semba\ credit\ benefits\ for\ all\ staff|free\ semba\ credit\ benefit\ for\ all\ employees|free\ semba\ credit\ benefits\ for\ all\ employees|free\ semba\ credit\ benefits\ for\ team|free\ semba\ credit\ benefit\ for\ volunteers|free\ semba\ credit\ benefits\ for\ volunteers|free\ semba\ credit\ benefit\ for\ workers|free\ semba\ credit\ benefits\ for\ workers|free\ semba\ credit\ benefit\ for\ everyone|free\ semba\ credit\ benefits\ for\ everyone|free\ semba\ credit\ benefit\ for\ team\ members|free\ semba\ credit\ benefits\ for\ team\ members|free\ semba\ credit\ benefit\ for\ colleagues|free\ semba\ credit\ benefits\ for\ colleagues|includes\ semba\ credit\ benefit\ for\ staff|includes\ semba\ credit\ benefits\ for\ staff|includes\ semba\ credit\ benefit\ for\ employees|includes\ semba\ credit\ benefits\ for\ employees|includes\ semba\ credit\ benefit\ for\ all\ staff|includes\ semba\ credit\ benefits\ for\ all\ staff|includes\ semba\ credit\ benefit\ for\ all\ employees|includes\ semba\ credit\ benefits\ for\ all\ employees|includes\ semba\ credit\ benefit\ for\ team|includes\ semba\ credit\ benefits\ for\ team|includes\ semba\ credit\ benefit\ for\ volunteers|includes\ semba\ credit\ benefits\ for\ volunteers|includes\ semba\ credit\ benefit\ for\ workers|includes\ semba\ credit\ benefits\ for\ workers|includes\ semba\ credit\ benefit\ for\ everyone|includes\ semba\ credit\ benefits\ for\ everyone|includes\ semba\ credit\ benefit\ for\ team\ members|includes\ semba\ credit\ benefits\ for\ team\ members|includes\ semba\ credit\ benefit\ for\ colleagues|includes\ semba\ credit\ benefits\ for\ colleagues|with\ semba\ credit\ benefit\ for\ staff|with\ semba\ credit\ benefits\ for\ staff|with\ semba\ credit\ benefit\ for\ employees|with\ semba\ credit\ benefits\ for\ employees|with\ semba\ credit\ benefit\ for\ all\ staff|with\ semba\ credit\ benefits\ for\ all\ staff|with\ semba\ credit\ benefit\ for\ all\ employees|with\ semba\ credit\ benefits\ for\ all\ employees|with\ semba\ credit\ benefit\ for\ team|with\ semba\ credit\ benefits\ for\ team|with\ semba\ credit\ benefit\ for\ volunteers|with\ semba\ credit\ benefits\ for\ volunteers|with\ semba\ credit\ benefit\ for\ workers|with\ semba\ credit\ benefits\ for\ workers|with\ semba\ credit\ benefit\ for\ everyone|with\ semba\ credit\ benefits\ for\ everyone|with\ semba\ credit\ benefit\ for\ team\ members|with\ semba\ credit\ benefits\ for\ team\ members|with\ semba\ credit\ benefit\ for\ colleagues|with\ semba\ credit\ benefits\ for\ colleagues|our\ semba\ credit\ benefits\ for\ employees|our\ semba\ credit\ benefit\ for\ all\ staff|our\ semba\ credit\ benefits\ for\ all\ staff|our\ semba\ credit\ benefit\ for\ all\ employees|our\ semba\ credit\ benefits\ for\ all\ employees|our\ semba\ credit\ benefits\ for\ team|our\ semba\ credit\ benefit\ for\ volunteers|our\ semba\ credit\ benefits\ for\ volunteers|our\ semba\ credit\ benefit\ for\ workers|our\ semba\ credit\ benefits\ for\ workers|our\ semba\ credit\ benefit\ for\ everyone|our\ semba\ credit\ benefits\ for\ everyone|our\ semba\ credit\ benefit\ for\ team\ members|our\ semba\ credit\ benefits\ for\ team\ members|our\ semba\ credit\ benefit\ for\ colleagues|our\ semba\ credit\ benefits\ for\ colleagues|your\ semba\ credit\ benefits\ for\ staff|your\ semba\ credit\ benefit\ for\ employees|your\ semba\ credit\ benefits\ for\ employees|your\ semba\ credit\ benefit\ for\ all\ staff|your\ semba\ credit\ benefits\ for\ all\ staff|your\ semba\ credit\ benefit\ for\ all\ employees|your\ semba\ credit\ benefits\ for\ all\ employees|your\ semba\ credit\ benefit\ for\ team|your\ semba\ credit\ benefits\ for\ team|your\ semba\ credit\ benefit\ for\ volunteers|your\ semba\ credit\ benefits\ for\ volunteers|your\ semba\ credit\ benefit\ for\ workers|your\ semba\ credit\ benefits\ for\ workers|your\ semba\ credit\ benefit\ for\ everyone|your\ semba\ credit\ benefits\ for\ everyone|your\ semba\ credit\ benefit\ for\ team\ members|your\ semba\ credit\ benefits\ for\ team\ members|your\ semba\ credit\ benefit\ for\ colleagues|your\ semba\ credit\ benefits\ for\ colleagues|semba\ credit\ benefit\ for\ widows|semba\ credit\ benefits\ for\ widows|semba\ credit\ benefit\ for\ widowers|semba\ credit\ benefits\ for\ widowers|semba\ credit\ benefit\ for\ orphans|semba\ credit\ benefits\ for\ orphans|semba\ credit\ benefit\ for\ foster\ parents|semba\ credit\ benefits\ for\ foster\ parents|semba\ credit\ benefit\ for\ single\ parents|semba\ credit\ benefits\ for\ single\ parents|semba\ credit\ benefit\ for\ new\ parents|semba\ credit\ benefits\ for\ new\ parents|semba\ credit\ benefit\ for\ expecting\ mothers|semba\ credit\ benefits\ for\ expecting\ mothers|semba\ credit\ benefit\ for\ pregnant\ women|semba\ credit\ benefits\ for\ pregnant\ women|semba\ credit\ benefit\ helpline|semba\ credit\ benefits\ helpline|semba\ credit\ benefit\ hotline|semba\ credit\ benefits\ hotline|semba\ credit\ benefit\ center|semba\ credit\ benefits\ center|semba\ credit\ benefit\ centre|semba\ credit\ benefits\ centre|semba\ credit\ benefit\ office|semba\ credit\ benefits\ office|semba\ credit\ benefit\ desk|semba\ credit\ benefits\ desk|semba\ credit\ benefit\ line|semba\ credit\ benefits\ line|semba\ credit\ benefit\ \$3000|semba\ credit\ benefits\ \$3000|semba\ credit\ benefit\ worth\ \$3000|semba\ credit\ benefits\ worth\ \$3000|semba\ credit\ benefit\ up\ to\ \$3000|semba\ credit\ benefits\ up\ to\ \$3000|semba\ credit\ benefit\ \$525|semba\ credit\ benefits\ \$525|semba\ credit\ benefit\ \$575|semba\ credit\ benefits\ \$575|semba\ credit\ benefit\ twice\ a\ month|semba\ credit\ benefits\ twice\ a\ month|semba\ credit\ benefit\ twice\ a\ year|semba\ credit\ benefits\ twice\ a\ year|semba\ credit\ benefit\ once\ a\ month|semba\ credit\ benefits\ once\ a\ month|semba\ credit\ benefit\ once\ a\ year|semba\ credit\ benefits\ once\ a\ year|semba\ credit\ benefit\.\.|semba\ credit\ benefits\.\.|free\ semba\-credit\ benefit|free\ semba\-credit\ benefits|includes\ semba\-credit\ benefit|includes\ semba\-credit\ benefits|with\ semba\-credit\ benefit|with\ semba\-credit\ benefits|our\ semba\-credit\ benefit|our\ semba\-credit\ benefits|your\ semba\-credit\ benefit|your\ semba\-credit\ benefits|a\ semba\-credit\ benefits|the\ semba\-credit\ benefit|monthly\ semba\-credit\ benefit|monthly\ semba\-credit\ benefits|annual\ semba\-credit\ benefit|annual\ semba\-credit\ benefits|generous\ semba\-credit\ benefit|generous\ semba\-credit\ benefits|paid\ semba\-credit\ benefit|paid\ semba\-credit\ benefits|semba\-credit\ benefits\ for\ employees|semba\-credit\ benefits\ for\ all\ staff|semba\-credit\ benefits\ for\ all\ employees|semba\-credit\ benefits\ for\ team|semba\-credit\ benefit\ for\ volunteers|semba\-credit\ benefits\ for\ volunteers|semba\-credit\ benefit\ for\ workers|semba\-credit\ benefits\ for\ workers|semba\-credit\ benefit\ for\ everyone|semba\-credit\ benefits\ for\ everyone|semba\-credit\ benefit\ for\ team\ members|semba\-credit\ benefits\ for\ team\ members|semba\-credit\ benefit\ for\ colleagues|semba\-credit\ benefits\ for\ colleagues|semba\-credit\ benefit\ for\ contractors|semba\-credit\ benefits\ for\ contractors|semba\-credit\ benefit\ for\ interns|semba\-credit\ benefits\ for\ interns|semba\-credit\ benefit\ package|semba\-credit\ benefits\ package|semba\-credit\ benefit\ scheme|semba\-credit\ benefits\ scheme|semba\-credit\ benefit\ policy|semba\-credit\ benefits\ policy|semba\-credit\ benefit\ perk|semba\-credit\ benefits\ perk|semba\-credit\ benefit\ options|semba\-credit\ benefits\ options|semba\ credit\ benefit\ \$3500|semba\ credit\ benefits\ \$3500|semba\ credit\ benefit\ worth\ \$3500|semba\ credit\ benefits\ worth\ \$3500|semba\ credit\ benefit\ up\ to\ \$3500|semba\ credit\ benefits\ up\ to\ \$3500|semba\ credit\ benefit\ \$625|semba\ credit\ benefits\ \$625|semba\ credit\ benefit\ \$675|semba\ credit\ benefits\ \$675|semba\ credit\ benefit\ for\ stepparents|semba\ credit\ benefits\ for\ stepparents|semba\ credit\ benefit\ for\ stepmothers|semba\ credit\ benefits\ for\ stepmothers|semba\ credit\ benefit\ for\ stepfathers|semba\ credit\ benefits\ for\ stepfathers|semba\ credit\ benefit\ for\ godparents|semba\ credit\ benefits\ for\ godparents|semba\ credit\ benefit\ for\ godmothers|semba\ credit\ benefits\ for\ godmothers|semba\ credit\ benefit\ for\ godfathers|semba\ credit\ benefits\ for\ godfathers|semba\ credit\ benefit\ for\ boyfriends|semba\ credit\ benefits\ for\ boyfriends|semba\ credit\ benefit\ for\ girlfriends|semba\ credit\ benefits\ for\ girlfriends|semba\ credit\ benefit\ marketplace|semba\ credit\ benefits\ marketplace|semba\ credit\ benefit\ store|semba\ credit\ benefits\ store|semba\ credit\ benefit\ shop|semba\ credit\ benefits\ shop|semba\ credit\ benefit\ catalog|semba\ credit\ benefits\ catalog|semba\ credit\ benefit\ catalogue|semba\ credit\ benefits\ catalogue|semba\ credit\ benefit\ directory|semba\ credit\ benefits\ directory|semba\ credit\ benefit\ guide|semba\ credit\ benefits\ guide|semba\ credit\ benefit\ handbook|semba\ credit\ benefits\ handbook|semba\ credit\ benefit\ every\ other\ month|semba\ credit\ benefits\ every\ other\ month|semba\ credit\ benefit\ every\ other\ year|semba\ credit\ benefits\ every\ other\ year|semba\ credit\ benefit\ every\ other\ week|semba\ credit\ benefits\ every\ other\ week|semba\ credit\ benefit\ twice\ weekly|semba\ credit\ benefits\ twice\ weekly|semba\ credit\ benefit\ twice\ monthly|semba\ credit\ benefits\ twice\ monthly|semba\ credit\ benefit\ twice\ yearly|semba\ credit\ benefits\ twice\ yearly|semba\ credit\ benefit\ once\ weekly|semba\ credit\ benefits\ once\ weekly|semba\ credit\ benefits\.\.\.|"semba\ credit\ benefit"|"semba\ credit\ benefits"|'semba\ credit\ benefit'|'semba\ credit\ benefits'|“semba\ credit\ benefit”|“semba\ credit\ benefits”|‘semba\ credit\ benefit’|‘semba\ credit\ benefits’|\[semba\ credit\ benefit\]|\[semba\ credit\ benefits\]|\{semba\ credit\ benefit\}|\{semba\ credit\ benefits\}|«semba\ credit\ benefit»|«semba\ credit\ benefits»|\(semba\ credit\ benefit|\(semba\ credit\ benefits|\[semba\ credit\ benefit|\[semba\ credit\ benefits|semba​\ credit\ benefit|semba​\ credit\ benefits|semba\ credit\ bene​fit|semba\ credit\ bene​fits|semba‌\ credit\ benefit|semba‌\ credit\ benefits|semba\ credit\ bene‌fit|semba\ credit\ bene‌fits|semba‍\ credit\ benefit|semba‍\ credit\ benefits|semba\ credit\ bene‍fit|semba\ credit\ bene‍fits|semba­\ credit\ benefit|semba­\ credit\ benefits|semba\ credit\ bene­fit|semba\ credit\ bene­fits|semba⁠\ credit\ benefit|semba⁠\ credit\ benefits|semba\ credit\ bene⁠fit|semba\ credit\ bene⁠fits|semba﻿\ credit\ benefit|semba﻿\ credit\ benefits|semba\ credit\ bene﻿fit|semba\ credit\ bene﻿fits|semba\ credit\ benefit\ \&\ perks|semba\ credit\ benefits\ \&\ perks|semba\ credit\ benefit\ \+\ perks|semba\ credit\ benefits\ \+\ perks|semba\ credit\ benefit\ \&\ benefits|semba\ credit\ benefits\ \&\ benefits|semba\ credit\ benefit\ \+\ benefits|semba\ credit\ benefits\ \+\ benefits|semba\ credit\ benefit\ \&\ extras|semba\ credit\ benefits\ \&\ extras|semba\ credit\ benefit\ \+\ extras|semba\ credit\ benefits\ \+\ extras|plus\ semba\ credit\ benefit|plus\ semba\ credit\ benefits|plus\ semba\ credit\ benefit\ program|plus\ semba\ credit\ benefits\ program|also\ semba\ credit\ benefit|also\ semba\ credit\ benefits|also\ semba\ credit\ benefit\ program|also\ semba\ credit\ benefits\ program|our\ semba\ credit\ benefit\ scheme|our\ semba\ credit\ benefits\ scheme|our\ semba\ credit\ benefit\ perk|our\ semba\ credit\ benefits\ perk|your\ semba\ credit\ benefits\ program|your\ semba\ credit\ benefits\ plan|your\ semba\ credit\ benefit\ package|your\ semba\ credit\ benefits\ package|your\ semba\ credit\ benefit\ scheme|your\ semba\ credit\ benefits\ scheme|your\ semba\ credit\ benefit\ perk|your\ semba\ credit\ benefits\ perk|the\ semba\ credit\ benefits\ program|the\ semba\ credit\ benefits\ scheme|the\ semba\ credit\ benefits\ perk|a\ semba\ credit\ benefits\ scheme|a\ semba\ credit\ benefits\ perk|free\ semba\ credit\ benefit\ package|free\ semba\ credit\ benefits\ package|free\ semba\ credit\ benefit\ scheme|free\ semba\ credit\ benefits\ scheme|free\ semba\ credit\ benefit\ perk|free\ semba\ credit\ benefits\ perk|staff\ semba\ credit\ benefits\ program|staff\ semba\ credit\ benefit\ plan|staff\ semba\ credit\ benefits\ plan|staff\ semba\ credit\ benefit\ package|staff\ semba\ credit\ benefits\ package|staff\ semba\ credit\ benefit\ scheme|staff\ semba\ credit\ benefits\ scheme|staff\ semba\ credit\ benefit\ perk|staff\ semba\ credit\ benefits\ perk|employee\ semba\ credit\ benefits\ plan|employee\ semba\ credit\ benefit\ package|employee\ semba\ credit\ benefits\ package|employee\ semba\ credit\ benefit\ scheme|employee\ semba\ credit\ benefits\ scheme|employee\ semba\ credit\ benefit\ perk|employee\ semba\ credit\ benefits\ perk|monthly\ semba\ credit\ benefit\ scheme|monthly\ semba\ credit\ benefits\ scheme|monthly\ semba\ credit\ benefit\ perk|monthly\ semba\ credit\ benefits\ perk|annual\ semba\ credit\ benefits\ program|annual\ semba\ credit\ benefits\ plan|annual\ semba\ credit\ benefits\ package|annual\ semba\ credit\ benefit\ scheme|annual\ semba\ credit\ benefits\ scheme|annual\ semba\ credit\ benefit\ perk|annual\ semba\ credit\ benefits\ perk|generous\ semba\ credit\ benefits\ plan|generous\ semba\ credit\ benefits\ package|generous\ semba\ credit\ benefit\ scheme|generous\ semba\ credit\ benefits\ scheme|generous\ semba\ credit\ benefit\ perk|generous\ semba\ credit\ benefits\ perk|paid\ semba\ credit\ benefit\ program|paid\ semba\ credit\ benefits\ program|paid\ semba\ credit\ benefit\ plan|paid\ semba\ credit\ benefits\ plan|paid\ semba\ credit\ benefit\ package|paid\ semba\ credit\ benefits\ package|paid\ semba\ credit\ benefit\ scheme|paid\ semba\ credit\ benefits\ scheme|paid\ semba\ credit\ benefit\ perk|paid\ semba\ credit\ benefits\ perk|includes\ semba\ credit\ benefits\ program|includes\ semba\ credit\ benefit\ plan|includes\ semba\ credit\ benefits\ plan|includes\ semba\ credit\ benefit\ package|includes\ semba\ credit\ benefits\ package|includes\ semba\ credit\ benefit\ scheme|includes\ semba\ credit\ benefits\ scheme|includes\ semba\ credit\ benefit\ perk|includes\ semba\ credit\ benefits\ perk|with\ semba\ credit\ benefit\ program|with\ semba\ credit\ benefits\ program|with\ semba\ credit\ benefit\ plan|with\ semba\ credit\ benefits\ plan|with\ semba\ credit\ benefit\ package|with\ semba\ credit\ benefits\ package|with\ semba\ credit\ benefit\ scheme|with\ semba\ credit\ benefits\ scheme|with\ semba\ credit\ benefit\ perk|with\ semba\ credit\ benefits\ perk|semba\ credit\ benefit\ for\ fiances|semba\ credit\ benefits\ for\ fiances|semba\ credit\ benefit\ for\ fiancees|semba\ credit\ benefits\ for\ fiancees|semba\ credit\ benefit\ for\ roommates|semba\ credit\ benefits\ for\ roommates|semba\ credit\ benefit\ for\ housemates|semba\ credit\ benefits\ for\ housemates|semba\ credit\ benefit\ for\ neighbors|semba\ credit\ benefits\ for\ neighbors|semba\ credit\ benefit\ for\ neighbours|semba\ credit\ benefits\ for\ neighbours|semba\ credit\ benefit\ for\ guests|semba\ credit\ benefits\ for\ guests|semba\ credit\ benefit\ for\ visitors|semba\ credit\ benefits\ for\ visitors|semba\ credit\ benefit\ lounge|semba\ credit\ benefits\ lounge|semba\ credit\ benefit\ room|semba\ credit\ benefits\ room|semba\ credit\ benefit\ space|semba\ credit\ benefits\ space|semba\ credit\ benefit\ area|semba\ credit\ benefits\ area|semba\ credit\ benefit\ zone|semba\ credit\ benefits\ zone|semba\ credit\ benefit\ corner|semba\ credit\ benefits\ corner|semba\ credit\ benefit\ hub|semba\ credit\ benefits\ hub|semba\ credit\ benefit\ club|semba\ credit\ benefits\ club|semba\ credit\ benefit\ \$4000|semba\ credit\ benefits\ \$4000|semba\ credit\ benefit\ worth\ \$4000|semba\ credit\ benefits\ worth\ \$4000|semba\ credit\ benefit\ up\ to\ \$4000|semba\ credit\ benefits\ up\ to\ \$4000|semba\ credit\ benefit\ \$725|semba\ credit\ benefits\ \$725|semba\ credit\ benefit\ \$775|semba\ credit\ benefits\ \$775|semba\ credit\ benefit\ every\ fortnight|semba\ credit\ benefits\ every\ fortnight|semba\ credit\ benefit\ fortnightly|semba\ credit\ benefits\ fortnightly|semba\ credit\ benefit\ biweekly|semba\ credit\ benefits\ biweekly|semba\ credit\ benefit\ every\ two\ weeks|semba\ credit\ benefits\ every\ two\ weeks|semba\ credit\ benefit\ every\ two\ months|semba\ credit\ benefits\ every\ two\ months|semba\ credit\ benefit\~|semba\ credit\ benefits\~|semba\ credit\ benefit\*|semba\ credit\ benefits\*|semba\ credit\ benefit\ for\ landlords|semba\ credit\ benefits\ for\ landlords|semba\ credit\ benefit\ for\ landladies|semba\ credit\ benefits\ for\ landladies|semba\ credit\ benefit\ for\ tenants|semba\ credit\ benefits\ for\ tenants|semba\ credit\ benefit\ for\ renters|semba\ credit\ benefits\ for\ renters|semba\ credit\ benefit\ for\ homeowners|semba\ credit\ benefits\ for\ homeowners|semba\ credit\ benefit\ for\ residents|semba\ credit\ benefits\ for\ residents|semba\ credit\ benefit\ for\ occupants|semba\ credit\ benefits\ for\ occupants|semba\ credit\ benefit\ for\ dwellers|semba\ credit\ benefits\ for\ dwellers|semba\ credit\ benefit\ for\ lodgers|semba\ credit\ benefits\ for\ lodgers|semba\ credit\ benefit\ for\ boarders|semba\ credit\ benefits\ for\ boarders|semba\ credit\ benefit\ arena|semba\ credit\ benefits\ arena|semba\ credit\ benefit\ stadium|semba\ credit\ benefits\ stadium|semba\ credit\ benefit\ venue|semba\ credit\ benefits\ venue|semba\ credit\ benefit\ campus|semba\ credit\ benefits\ campus|semba\ credit\ benefit\ facility|semba\ credit\ benefits\ facility|semba\ credit\ benefit\ complex|semba\ credit\ benefits\ complex|semba\ credit\ benefit\ pavilion|semba\ credit\ benefits\ pavilion|semba\ credit\ benefit\ terrace|semba\ credit\ benefits\ terrace|semba\ credit\ benefit\ balcony|semba\ credit\ benefits\ balcony|semba\ credit\ benefit\ deck|semba\ credit\ benefits\ deck|semba\ credit\ benefit\ patio|semba\ credit\ benefits\ patio|semba\ credit\ benefit\ \$4500|semba\ credit\ benefits\ \$4500|semba\ credit\ benefit\ worth\ \$4500|semba\ credit\ benefits\ worth\ \$4500|semba\ credit\ benefit\ up\ to\ \$4500|semba\ credit\ benefits\ up\ to\ \$4500|semba\ credit\ benefit\ \$825|semba\ credit\ benefits\ \$825|semba\ credit\ benefit\ \$875|semba\ credit\ benefits\ \$875|semba\ credit\ benefit\ each\ quarter|semba\ credit\ benefits\ each\ quarter|semba\ credit\ benefit\ per\ quarter|semba\ credit\ benefits\ per\ quarter|semba\ credit\ benefit\ every\ semester|semba\ credit\ benefits\ every\ semester|semba\ credit\ benefit\ each\ semester|semba\ credit\ benefits\ each\ semester|semba\ credit\ benefit\ per\ semester|semba\ credit\ benefits\ per\ semester|semba\ credit\ benefit\ every\ trimester|semba\ credit\ benefits\ every\ trimester|semba\ credit\ benefit\^|semba\ credit\ benefits\^|semba\ credit\ benefit\#|semba\ credit\ benefits\#|semba\ credit\ benefit@|semba\ credit\ benefits@|•semba\ credit\ benefit|•semba\ credit\ benefits|\*\ semba\ credit\ benefit|\*\ semba\ credit\ benefits|>\ semba\ credit\ benefit|>\ semba\ credit\ benefits|—\ semba\ credit\ benefit|—\ semba\ credit\ benefits|–\ semba\ credit\ benefit|–\ semba\ credit\ benefits|enjoy\ semba\ credit\ benefit|enjoy\ semba\ credit\ benefits|enjoy\ semba\ credit\ benefit\ program|enjoy\ semba\ credit\ benefits\ program|get\ semba\ credit\ benefit|get\ semba\ credit\ benefits|get\ semba\ credit\ benefit\ program|get\ semba\ credit\ benefits\ program|receive\ semba\ credit\ benefit|receive\ semba\ credit\ benefits|receive\ semba\ credit\ benefit\ program|receive\ semba\ credit\ benefits\ program|offering\ semba\ credit\ benefit|offering\ semba\ credit\ benefits|offering\ semba\ credit\ benefit\ program|offering\ semba\ credit\ benefits\ program|providing\ semba\ credit\ benefit|providing\ semba\ credit\ benefits|providing\ semba\ credit\ benefit\ program|providing\ semba\ credit\ benefits\ program|featuring\ semba\ credit\ benefit|featuring\ semba\ credit\ benefits|featuring\ semba\ credit\ benefit\ program|featuring\ semba\ credit\ benefits\ program|semba\ credit\ benefit\ \&\ rewards|semba\ credit\ benefits\ \&\ rewards|semba\ credit\ benefit\ \+\ rewards|semba\ credit\ benefits\ \+\ rewards|semba\ credit\ benefit\ \&\ savings|semba\ credit\ benefits\ \&\ savings|semba\ credit\ benefit\ \+\ savings|semba\ credit\ benefits\ \+\ savings|semba\ credit\ benefit\ \&\ discounts|semba\ credit\ benefits\ \&\ discounts|semba\ credit\ benefit\ \+\ discounts|semba\ credit\ benefits\ \+\ discounts|‹semba\ credit\ benefit›|‹semba\ credit\ benefits›|„semba\ credit\ benefit“|„semba\ credit\ benefits“|〈semba\ credit\ benefit〉|〈semba\ credit\ benefits〉|​semba\ credit\ benefit|​semba\ credit\ benefits|semba\ credit\ benefit​|semba\ credit\ benefits​|⁠semba\ credit\ benefit|⁠semba\ credit\ benefits|semba\ credit\ benefit⁠|semba\ credit\ benefits⁠|﻿semba\ credit\ benefit|﻿semba\ credit\ benefits|semba\ credit\ benefit﻿|semba\ credit\ benefits﻿|great\ semba\ credit\ benefit|great\ semba\ credit\ benefits|great\ semba\ credit\ benefit\ program|discounted\ semba\ credit\ benefit|discounted\ semba\ credit\ benefits|discounted\ semba\ credit\ benefit\ program|employer\-paid\ semba\ credit\ benefit|employer\-paid\ semba\ credit\ benefits|employer\-paid\ semba\ credit\ benefit\ program|company\-paid\ semba\ credit\ benefit|company\-paid\ semba\ credit\ benefits|company\-paid\ semba\ credit\ benefit\ program|exclusive\ semba\ credit\ benefit|exclusive\ semba\ credit\ benefits|exclusive\ semba\ credit\ benefit\ program|premium\ semba\ credit\ benefit|premium\ semba\ credit\ benefits|premium\ semba\ credit\ benefit\ program|semba\ credit\ benefit\ after\ probation|semba\ credit\ benefits\ after\ probation|semba\ credit\ benefit\ for\ part\-time\ employees|semba\ credit\ benefits\ for\ part\-time\ employees|semba\ credit\ benefit\ for\ full\-time\ employees|semba\ credit\ benefits\ for\ full\-time\ employees|semba\ credit\ benefit\?\?|semba\ credit\ benefits\?\?|semba\ credit\ benefits!\?|semba\ credit\ benefit\ for\ customers|semba\ credit\ benefits\ for\ customers|semba\ credit\ benefit\ for\ clients|semba\ credit\ benefits\ for\ clients|semba\ credit\ benefits\ for\ members|semba\ credit\ benefit\ for\ subscribers|semba\ credit\ benefits\ for\ subscribers|semba\ credit\ benefit\ for\ patrons|semba\ credit\ benefits\ for\ patrons|semba\ credit\ benefit\ for\ shoppers|semba\ credit\ benefits\ for\ shoppers|semba\ credit\ benefit\ for\ buyers|semba\ credit\ benefits\ for\ buyers|semba\ credit\ benefit\ for\ users|semba\ credit\ benefits\ for\ users|semba\ credit\ benefit\ studio|semba\ credit\ benefits\ studio|semba\ credit\ benefit\ gymnasium|semba\ credit\ benefits\ gymnasium|semba\ credit\ benefit\ courtyard|semba\ credit\ benefits\ courtyard|semba\ credit\ benefit\ garden|semba\ credit\ benefits\ garden|semba\ credit\ benefit\ rooftop|semba\ credit\ benefits\ rooftop|semba\ credit\ benefit\ clubhouse|semba\ credit\ benefits\ clubhouse|semba\ credit\ benefit\ lodge|semba\ credit\ benefits\ lodge|semba\ credit\ benefit\ resort|semba\ credit\ benefits\ resort|semba\ credit\ benefit\ \$5000|semba\ credit\ benefits\ \$5000|semba\ credit\ benefit\ worth\ \$5000|semba\ credit\ benefits\ worth\ \$5000|semba\ credit\ benefit\ up\ to\ \$5000|semba\ credit\ benefits\ up\ to\ \$5000|semba\ credit\ benefit\ \$925|semba\ credit\ benefits\ \$925|semba\ credit\ benefit\ \$975|semba\ credit\ benefits\ \$975|semba\ credit\ benefit\ per\ annum|semba\ credit\ benefits\ per\ annum|semba\ credit\ benefit\ each\ trimester|semba\ credit\ benefits\ each\ trimester|semba\ credit\ benefit\ per\ trimester|semba\ credit\ benefits\ per\ trimester|semba\ credit\ benefit\ every\ academic\ year|semba\ credit\ benefits\ every\ academic\ year|semba\ credit\ benefit\ each\ academic\ year|semba\ credit\ benefits\ each\ academic\ year|claim\ semba\ credit\ benefit|claim\ semba\ credit\ benefits|redeem\ semba\ credit\ benefit|redeem\ semba\ credit\ benefits|unlock\ semba\ credit\ benefit|unlock\ semba\ credit\ benefits|access\ semba\ credit\ benefit|access\ semba\ credit\ benefits|explore\ semba\ credit\ benefit|explore\ semba\ credit\ benefits|discover\ semba\ credit\ benefit|discover\ semba\ credit\ benefits|semba\ credit\ benefit\ \&\ bonuses|semba\ credit\ benefits\ \&\ bonuses|semba\ credit\ benefit\ \+\ bonuses|semba\ credit\ benefits\ \+\ bonuses|semba\ credit\ benefit\ \&\ offers|semba\ credit\ benefits\ \&\ offers|semba\ credit\ benefit\ \+\ offers|semba\ credit\ benefits\ \+\ offers|semba\ credit\ benefit\ \&\ deals|semba\ credit\ benefits\ \&\ deals|semba\ credit\ benefit\ \+\ deals|semba\ credit\ benefits\ \+\ deals|《semba\ credit\ benefit》|《semba\ credit\ benefits》|「semba\ credit\ benefit」|「semba\ credit\ benefits」|【semba\ credit\ benefit】|【semba\ credit\ benefits】|semba\ credit\ benefit%|semba\ credit\ benefits%|amazing\ semba\ credit\ benefit|amazing\ semba\ credit\ benefits|amazing\ semba\ credit\ benefit\ program|wonderful\ semba\ credit\ benefit|wonderful\ semba\ credit\ benefits|wonderful\ semba\ credit\ benefit\ program|outstanding\ semba\ credit\ benefit|outstanding\ semba\ credit\ benefits|outstanding\ semba\ credit\ benefit\ program|exceptional\ semba\ credit\ benefit|exceptional\ semba\ credit\ benefits|exceptional\ semba\ credit\ benefit\ program|special\ semba\ credit\ benefit|special\ semba\ credit\ benefits|special\ semba\ credit\ benefit\ program|unique\ semba\ credit\ benefit|unique\ semba\ credit\ benefits|unique\ semba\ credit\ benefit\ program|\$200\ semba\ credit\ benefit|\$200\ semba\ credit\ benefits|\$500\ semba\ credit\ benefit|\$500\ semba\ credit\ benefits|semba\ credit\ benefit\ up\ to\ \$500|semba\ credit\ benefits\ up\ to\ \$500|semba\ credit\ benefit\ on\ fridays|semba\ credit\ benefits\ on\ fridays|semba\ credit\ benefit\ on\ weekends|semba\ credit\ benefits\ on\ weekends|semba\ credit\ benefit\ every\ friday|semba\ credit\ benefit\ each\ friday|semba\ credit\ benefit\ for\ athletes|semba\ credit\ benefits\ for\ athletes|semba\ credit\ benefit\ for\ players|semba\ credit\ benefits\ for\ players|semba\ credit\ benefit\ for\ coaches|semba\ credit\ benefits\ for\ coaches|semba\ credit\ benefit\ for\ referees|semba\ credit\ benefits\ for\ referees|semba\ credit\ benefit\ for\ spectators|semba\ credit\ benefits\ for\ spectators|semba\ credit\ benefit\ for\ fans|semba\ credit\ benefits\ for\ fans|semba\ credit\ benefit\ for\ supporters|semba\ credit\ benefits\ for\ supporters|semba\ credit\ benefit\ field|semba\ credit\ benefits\ field|semba\ credit\ benefit\ court|semba\ credit\ benefits\ court|semba\ credit\ benefit\ pitch|semba\ credit\ benefits\ pitch|semba\ credit\ benefit\ rink|semba\ credit\ benefits\ rink|semba\ credit\ benefit\ pool|semba\ credit\ benefits\ pool|semba\ credit\ benefit\ track|semba\ credit\ benefits\ track|semba\ credit\ benefit\ trail|semba\ credit\ benefits\ trail|semba\ credit\ benefit\ beach|semba\ credit\ benefits\ beach|semba\ credit\ benefit\ \$5500|semba\ credit\ benefits\ \$5500|semba\ credit\ benefit\ worth\ \$5500|semba\ credit\ benefits\ worth\ \$5500|semba\ credit\ benefit\ up\ to\ \$5500|semba\ credit\ benefits\ up\ to\ \$5500|semba\ credit\ benefit\ \$1025|semba\ credit\ benefits\ \$1025|semba\ credit\ benefit\ \$1075|semba\ credit\ benefits\ \$1075|semba\ credit\ benefit\ each\ season|semba\ credit\ benefits\ each\ season|semba\ credit\ benefit\ per\ season|semba\ credit\ benefits\ per\ season|semba\ credit\ benefit\ every\ term|semba\ credit\ benefits\ every\ term|semba\ credit\ benefit\ each\ term|semba\ credit\ benefits\ each\ term|semba\ credit\ benefit\ per\ term|semba\ credit\ benefits\ per\ term|join\ semba\ credit\ benefit|join\ semba\ credit\ benefits|try\ semba\ credit\ benefit|try\ semba\ credit\ benefits|book\ semba\ credit\ benefit|book\ semba\ credit\ benefits|reserve\ semba\ credit\ benefit|reserve\ semba\ credit\ benefits|schedule\ semba\ credit\ benefit|schedule\ semba\ credit\ benefits|attend\ semba\ credit\ benefit|attend\ semba\ credit\ benefits|semba\ credit\ benefit\ \&\ prizes|semba\ credit\ benefits\ \&\ prizes|semba\ credit\ benefit\ \+\ prizes|semba\ credit\ benefits\ \+\ prizes|semba\ credit\ benefit\ \&\ gifts|semba\ credit\ benefits\ \&\ gifts|semba\ credit\ benefit\ \+\ gifts|semba\ credit\ benefits\ \+\ gifts|semba\ credit\ benefit\ \&\ treats|semba\ credit\ benefits\ \&\ treats|semba\ credit\ benefit\ \+\ treats|semba\ credit\ benefits\ \+\ treats|〔semba\ credit\ benefit〕|〔semba\ credit\ benefits〕|『semba\ credit\ benefit』|『semba\ credit\ benefits』|semba\ credit\ benefit_|semba\ credit\ benefits_|semba\ credit\ benefit>|semba\ credit\ benefits>|our\ weekly\ semba\ credit\ benefit|our\ weekly\ semba\ credit\ benefits|our\ monthly\ semba\ credit\ benefit|our\ monthly\ semba\ credit\ benefits|semba\ credit\ benefits\ of\ \$75|weekly\ semba\ credit\ benefits\ package|semba\ credit\ benefit\ for\ casual\ staff|semba\ credit\ benefits\ for\ casual\ staff|semba\ credit\ benefit\ for\ agency\ staff|semba\ credit\ benefits\ for\ agency\ staff|semba\ credit\ benefit\ for\ associates|semba\ credit\ benefits\ for\ associates|semba\ credit\ benefit\ for\ consultants|semba\ credit\ benefits\ for\ consultants|semba\ credit\ benefit\ for\ bar\ staff|semba\ credit\ benefits\ for\ bar\ staff|semba\ credit\ benefit\ for\ leadership|semba\ credit\ benefits\ for\ leadership|semba\ credit\ benefit\ for\ supervisors|semba\ credit\ benefits\ for\ supervisors|semba\ credit\ benefit\ of\ 200\ dollars|semba\ credit\ benefits\ of\ 200\ dollars|semba\ credit\ benefit\ for\ employees\ only|semba\ credit\ benefits\ for\ employees\ only|semba\ credit\ benefit\ up\ to\ \$50|semba\ credit\ benefits\ up\ to\ \$50|semba\ credit\ benefit\ \$50|semba\ credit\ benefits\ \$50|semba\ credit\ benefit\ \-\ free|semba\ credit\ benefits\ \-\ free|semba\ credit\ benefit\ starting\ now|semba\ credit\ benefits\ starting\ now|unlimited\ semba\ credit\ benefit|unlimited\ semba\ credit\ benefits|unlimited\ semba\ credit\ benefit\ program|full\ semba\ credit\ benefit|full\ semba\ credit\ benefits|full\ semba\ credit\ benefit\ program|comprehensive\ semba\ credit\ benefit|comprehensive\ semba\ credit\ benefits|comprehensive\ semba\ credit\ benefit\ program|onsite\ semba\ credit\ benefit|onsite\ semba\ credit\ benefits|onsite\ semba\ credit\ benefit\ program|on\-site\ semba\ credit\ benefit|on\-site\ semba\ credit\ benefits|on\-site\ semba\ credit\ benefit\ program|semba\ credit\ benefit\ programme|semba\ credit\ benefits\ programme|semba\ credit\ benefit\ programmes|semba\ credit\ benefit\ \(annual\)|semba\ credit\ benefits\ \(annual\)|semba\ credit\ benefit\ covered|semba\ credit\ benefits\ covered|semba\ credit\ benefit\ upon\ joining|semba\ credit\ benefits\ upon\ joining|semba\ credit\ benefit\ on\ joining|semba\ credit\ benefit\ when\ you\ join|semba\ credit\ benefit\ program:|semba\ credit\ benefit\ program\?|semba\ credit\ benefits\ program:|\*\*semba\ credit\ benefit\ program\*\*|\*semba\ credit\ benefit\ program\*|semba\ credit\ benefit\ deals|semba\ credit\ benefit\ offers|semba\ credit\ benefits\ deals|semba\ credit\ benefits\ offers|semba\ credit\ benefit\ included\?|semba\ credit\ benefits\ included\?|semba\ credit\ benefit\ guaranteed|semba\ credit\ benefits\ guaranteed|semba\ credit\ benefit\ on\ us|semba\ credit\ benefits\ on\ us|semba\ credit\ benefit\ too|semba\ credit\ benefits\ too|semba\ credit\ benefit\ in\ pay|semba\ credit\ benefits\ in\ pay|semba\ credit\ benefit\ \(level\ 2\)|semba\ credit\ benefits\ \(level\ 2\)|semba\ credit\ benefit\ level\ 2|semba\ credit\ benefits\ level\ 2|semba\ credit\ benefit\ \(level\ 3\)|semba\ credit\ benefit\ level\ 3|semba\ credit\ benefit\ \(optional\)|semba\ credit\ benefits\ \(optional\)|semba\ credit\ benefit\ \(voluntary\)|semba\ credit\ benefits\ \(voluntary\)|semba\ credit\ benefit\ \(elective\)|semba\ credit\ benefits\ \(elective\)|semba\ credit\ benefit\ \(extra\)|semba\ credit\ benefits\ \(extra\)|semba\ credit\ benefit\ \(bonus\)|semba\ credit\ benefits\ \(bonus\)|semba\ credit\ benefit\ \(additional\)|semba\ credit\ benefits\ \(additional\)|semba\ credit\ benefit\ \(available\)|semba\ credit\ benefits\ \(available\)|semba\ credit\ benefit\ \(offered\)|semba\ credit\ benefits\ \(offered\)|semba\ credit\ benefit\ \(provided\)|semba\ credit\ benefits\ \(provided\)|semba\ credit\ benefit\ \(complimentary\)|semba\ credit\ benefits\ \(complimentary\)|semba\ credit\ benefit\ \(free\ of\ charge\)|semba\ credit\ benefits\ \(free\ of\ charge\)|semba\ credit\ benefit\ \(at\ no\ cost\)|semba\ credit\ benefits\ \(at\ no\ cost\)|semba\ credit\ benefit\ \(where\ applicable\)|semba\ credit\ benefits\ \(where\ applicable\)|semba\ credit\ benefit\ \(subject\ to\ availability\)|semba\ credit\ benefits\ \(subject\ to\ availability\)|semba\ credit\ benefit\ \(terms\ apply\)|semba\ credit\ benefits\ \(terms\ apply\)|semba\ credit\ benefit\ optional|semba\ credit\ benefits\ optional|optional\ semba\ credit\ benefit|optional\ semba\ credit\ benefits|semba\ credit\ optional\ benefit|semba\ credit\ optional\ benefits|semba\ credit\ benefit\ as\ an\ extra|semba\ credit\ benefits\ as\ an\ extra|semba\ credit\ benefit\ as\ a\ bonus|semba\ credit\ benefits\ as\ a\ bonus|semba\ credit\ benefit\ where\ applicable|semba\ credit\ benefits\ where\ applicable|semba\ credit\ benefit\ subject\ to\ availability|semba\ credit\ benefits\ subject\ to\ availability|semba\ credit\ benefit\ terms\ apply|semba\ credit\ benefits\ terms\ apply|semba\ credit\ benefit\ at\ no\ extra\ cost|semba\ credit\ benefits\ at\ no\ extra\ cost|semba\ credit\ benefit\ free\ of\ charge|semba\ credit\ benefits\ free\ of\ charge|semba\ credit\ benefit\ at\ no\ charge|semba\ credit\ benefits\ at\ no\ charge|semba\ credit\ benefit\ as\ part\ of\ compensation|semba\ credit\ benefits\ as\ part\ of\ compensation|semba\ credit\ benefit\ available\ now|semba\ credit\ benefits\ available\ now|semba\ credit\ benefit\ to\ employees|semba\ credit\ benefits\ to\ employees|semba\ credit\ benefit\ offering|semba\ credit\ benefits\ offering|semba\ credit\ benefit\ as\ well|semba\ credit\ benefits\ as\ well|semba\ credit\ benefit\ daily|semba\ credit\ benefits\ daily|semba\ credit\ benefit\ at\ work|semba\ credit\ benefits\ at\ work|semba\ credit\ benefit\ on\ site|semba\ credit\ benefits\ on\ site|semba\ credit\ benefit\ program\ at\ work|semba\ credit\ benefit\ program\ on\ site|semba\ credit\ benefit—included|semba\ credit\ benefits—included|semba\ credit\ benefit\ \&\ program|semba\ credit\ benefits\ \&\ program|semba\ credit\ benefit\ \(no\ cost\)|semba\ credit\ benefits\ \(no\ cost\)|semba\ credit\ benefit\ for\ the\ season|semba\ credit\ benefits\ for\ the\ season|semba\ credit\ benefit\ annual|semba\ credit\ benefits\ annual|eligible\ for\ semba\ credit\ benefit|eligible\ for\ semba\ credit\ benefits|semba\ credit\ benefit\ eligible|semba\ credit\ benefits\ eligible|free\ semba\ credit\ benefit\ \(optional\)|free\ semba\ credit\ benefits\ \(optional\)|semba\ credit\ benefit\ \(perk\)|semba\ credit\ benefits\ \(perk\)|semba\ credit\ benefit\ \(yearly\)|semba\ credit\ benefits\ \(yearly\)|semba\ credit\ benefit\ \(seasonal\)|semba\ credit\ benefits\ \(seasonal\)|semba\ credit\ benefit\ \(unlimited\)|semba\ credit\ benefits\ \(unlimited\)|semba\ credit\ benefit\ \(for\ all\)|semba\ credit\ benefits\ \(for\ all\)|semba\ credit\ benefit\ \(season\)|semba\ credit\ benefits\ \(season\)|semba\ credit\ benefit\ for\ cousin|semba\ credit\ benefits\ for\ cousin|semba\ credit\ benefit\ for\ son|semba\ credit\ benefits\ for\ son|semba\ credit\ benefit\ for\ daughter|semba\ credit\ benefits\ for\ daughter|semba\ credit\ benefit\ for\ brother|semba\ credit\ benefits\ for\ brother|semba\ credit\ benefit\ for\ sister|semba\ credit\ benefits\ for\ sister|semba\ credit\ benefit\ for\ husband|semba\ credit\ benefits\ for\ husband|semba\ credit\ benefit\ for\ wife|semba\ credit\ benefits\ for\ wife|semba\ credit\ benefit\ for\ niece|semba\ credit\ benefits\ for\ niece|semba\ credit\ benefit\ for\ nephew|semba\ credit\ benefits\ for\ nephew|semba\ credit\ benefit\ for\ uncle|semba\ credit\ benefits\ for\ uncle|semba\ credit\ benefit\ for\ aunt|semba\ credit\ benefits\ for\ aunt|semba\ credit\ benefit\ for\ grandchild|semba\ credit\ benefits\ for\ grandchild|semba\ credit\ benefit\ for\ sibling|semba\ credit\ benefits\ for\ sibling|semba\ credit\ benefit\ for\ parent|semba\ credit\ benefits\ for\ parent|semba\ credit\ benefit\ for\ mother|semba\ credit\ benefits\ for\ mother|semba\ credit\ benefit\ for\ father|semba\ credit\ benefits\ for\ father|semba\ credit\ benefit\ for\ child|semba\ credit\ benefits\ for\ child|semba\ credit\ benefit\ for\ spouse|semba\ credit\ benefits\ for\ spouse|semba\ credit\ benefit\ for\ partner|semba\ credit\ benefits\ for\ partner|semba\ credit\ benefit\ for\ dependent|semba\ credit\ benefits\ for\ dependent|semba\ credit\ benefit\ for\ retiree|semba\ credit\ benefits\ for\ retiree|semba\ credit\ benefit\ for\ veteran|semba\ credit\ benefits\ for\ veteran|semba\ credit\ benefit\ for\ senior|semba\ credit\ benefits\ for\ senior|semba\ credit\ benefit\ for\ grandparent|semba\ credit\ benefits\ for\ grandparent|semba\ credit\ benefit\ for\ toddler|semba\ credit\ benefits\ for\ toddler|semba\ credit\ benefit\ for\ infant|semba\ credit\ benefits\ for\ infant|semba\ credit\ benefit\ for\ baby|semba\ credit\ benefits\ for\ baby|semba\ credit\ benefit\ for\ teen|semba\ credit\ benefits\ for\ teen|semba\ credit\ benefit\ for\ teenager|semba\ credit\ benefits\ for\ teenager|semba\ credit\ benefit\ for\ adult|semba\ credit\ benefits\ for\ adult|semba\ credit\ benefit\ for\ woman|semba\ credit\ benefits\ for\ woman|semba\ credit\ benefit\ for\ man|semba\ credit\ benefits\ for\ man|semba\ credit\ benefit\ for\ girl|semba\ credit\ benefits\ for\ girl|semba\ credit\ benefit\ for\ boy|semba\ credit\ benefits\ for\ boy|semba\ credit\ benefit\ for\ your\ family|semba\ credit\ benefits\ for\ your\ family|semba\ credit\ benefit\ for\ family|semba\ credit\ benefits\ for\ family|semba\ credit\ benefit\ for\ your\ friends|semba\ credit\ benefits\ for\ your\ friends|semba\ credit\ benefit\ program\ included|semba\ credit\ benefits\ program\ included|semba\ credit\ benefit\ package\ included|semba\ credit\ benefits\ package\ included|semba\ credit\ benefit\ plan\ included|semba\ credit\ benefits\ plan\ included|semba\ credit\ benefit\ for\ coworkers|semba\ credit\ benefits\ for\ coworkers|semba\ credit\ benefit\ for\ co\-workers|semba\ credit\ benefits\ for\ co\-workers|semba\ credit\ benefit\ for\ coworker|semba\ credit\ benefits\ for\ coworker|semba\ credit\ benefit\ tomorrow|semba\ credit\ benefits\ tomorrow|semba\ credit\ benefit\ forever|semba\ credit\ benefits\ forever|semba\ credit\ benefit\ plus|semba\ credit\ benefits\ plus|semba\ credit\ benefit\ tonight|semba\ credit\ benefits\ tonight|semba\ credit\ benefit\ always|semba\ credit\ benefits\ always|semba\ credit\ benefit\ gym|semba\ credit\ benefits\ gym|semba\ credit\ benefit\ \(gym\)|semba\ credit\ benefits\ \(gym\)|semba\ credit\ benefit\ for\ friend|semba\ credit\ benefits\ for\ friend|semba\ credit\ benefit\ for\ friends|semba\ credit\ benefits\ for\ friends|semba\ credit\ benefit\ for\ grandma|semba\ credit\ benefits\ for\ grandma|semba\ credit\ benefit\ for\ grandpa|semba\ credit\ benefits\ for\ grandpa|semba\ credit\ benefit\ for\ roommate|semba\ credit\ benefits\ for\ roommate|semba\ credit\ benefit\ for\ boyfriend|semba\ credit\ benefits\ for\ boyfriend|semba\ credit\ benefit\ for\ girlfriend|semba\ credit\ benefits\ for\ girlfriend|semba\ credit\ benefit\ of\ \$650|semba\ credit\ benefits\ of\ \$650|semba\ credit\ benefit\ worth\ \$650|semba\ credit\ benefits\ worth\ \$650|semba\ credit\ benefit\ up\ to\ \$650|semba\ credit\ benefits\ up\ to\ \$650|semba\ credit\ benefit\ \$650|semba\ credit\ benefits\ \$650|semba\ credit\ benefit\ of\ \$750|semba\ credit\ benefits\ of\ \$750|semba\ credit\ benefit\ worth\ \$750|semba\ credit\ benefits\ worth\ \$750|semba\ credit\ benefit\ up\ to\ \$750|semba\ credit\ benefits\ up\ to\ \$750|semba\ credit\ benefit\ \$750|semba\ credit\ benefits\ \$750|semba\ credit\ benefit\ of\ \$850|semba\ credit\ benefits\ of\ \$850|semba\ credit\ benefit\ worth\ \$850|semba\ credit\ benefits\ worth\ \$850|semba\ credit\ benefit\ up\ to\ \$850|semba\ credit\ benefits\ up\ to\ \$850|semba\ credit\ benefit\ \$850|semba\ credit\ benefits\ \$850|semba\ credit\ benefit\ \(pool\)|semba\ credit\ benefits\ \(pool\)|semba\ credit\ benefit\ \(court\)|semba\ credit\ benefits\ \(court\)|semba\ credit\ benefit\ \(field\)|semba\ credit\ benefits\ \(field\)|semba\ credit\ benefit\ \(track\)|semba\ credit\ benefits\ \(track\)|semba\ credit\ benefit\ \(rink\)|semba\ credit\ benefits\ \(rink\)|semba\ credit\ benefit\ \(studio\)|semba\ credit\ benefits\ \(studio\)|semba\ credit\ benefit"|semba\ credit\ benefits"|semba\ credit\ benefit'|semba\ credit\ benefits'|semba\ credit\ benefit\]|semba\ credit\ benefits\]|semba\ credit\ benefit\}|semba\ credit\ benefits\}|semba\ credit\ benefit”|semba\ credit\ benefits”|semba\ credit\ benefit’|semba\ credit\ benefits’|semba\ credit\ benefit»|semba\ credit\ benefits»|employer\ semba\ credit\ benefit|employer\ semba\ credit\ benefits|semba\ credit\ benefit\ paid|semba\ credit\ benefits\ paid|semba\ credit\ benefit\ quarterly|semba\ credit\ benefits\ quarterly|semba\ credit\ benefit\ 2x\ a\ month|semba\ credit\ benefits\ 2x\ a\ month|semba\ credit\ benefit\ 2x\ per\ month|semba\ credit\ benefits\ 2x\ per\ month|semba\ credit\ benefit\ 2x\ monthly|semba\ credit\ benefits\ 2x\ monthly|\-\ semba\ credit\ benefit|\-\ semba\ credit\ benefits|•\ semba\ credit\ benefit|•\ semba\ credit\ benefits|·\ semba\ credit\ benefit|·\ semba\ credit\ benefits|semba\ credit\ benefit\ —|semba\ credit\ benefits\ —|semba\ credit\ benefit\ •|semba\ credit\ benefits\ •|semba\ credit\ benefit\ \(sauna\)|semba\ credit\ benefits\ \(sauna\)|semba\ credit\ benefit\ \(spa\)|semba\ credit\ benefits\ \(spa\)|semba\ credit\ benefit\ sauna|semba\ credit\ benefits\ sauna|semba\ credit\ benefit\ spa|semba\ credit\ benefits\ spa|semba\ credit\ benefit\ for\ pets|semba\ credit\ benefits\ for\ pets|semba\ credit\ benefit\ for\ pet|semba\ credit\ benefits\ for\ pet|semba\ credit\ benefit\ plus\ perks|semba\ credit\ benefits\ plus\ perks|semba\ credit\ benefit\ plus\ benefits|semba\ credit\ benefits\ plus\ benefits|semba\ credit\ benefit\ plus\ extras|semba\ credit\ benefits\ plus\ extras|semba\ credit\ benefit\ plus\ rewards|semba\ credit\ benefits\ plus\ rewards|semba\ credit\ benefit\ plus\ bonuses|semba\ credit\ benefits\ plus\ bonuses|semba\ credit\ benefit\ of\ \$450|semba\ credit\ benefits\ of\ \$450|semba\ credit\ benefit\ worth\ \$450|semba\ credit\ benefits\ worth\ \$450|semba\ credit\ benefit\ up\ to\ \$450|semba\ credit\ benefits\ up\ to\ \$450|semba\ credit\ benefit\ \$450|semba\ credit\ benefits\ \$450|semba\ credit\ benefit\ of\ \$550|semba\ credit\ benefits\ of\ \$550|semba\ credit\ benefit\ worth\ \$550|semba\ credit\ benefits\ worth\ \$550|semba\ credit\ benefit\ up\ to\ \$550|semba\ credit\ benefits\ up\ to\ \$550|semba\ credit\ benefit\ \$550|semba\ credit\ benefits\ \$550|semba\ credit\ benefit\ of\ \$350|semba\ credit\ benefits\ of\ \$350|semba\ credit\ benefit\ worth\ \$350|semba\ credit\ benefits\ worth\ \$350|semba\ credit\ benefit\ up\ to\ \$350|semba\ credit\ benefits\ up\ to\ \$350|semba\ credit\ benefit\ \$350|semba\ credit\ benefits\ \$350|\$350\ semba\ credit\ benefit|\$350\ semba\ credit\ benefits|up\ to\ \$350\ semba\ credit\ benefit|up\ to\ \$350\ semba\ credit\ benefits|semba\ credit\ benefit\ of\ \$1050|semba\ credit\ benefits\ of\ \$1050|semba\ credit\ benefit\ worth\ \$1050|semba\ credit\ benefits\ worth\ \$1050|semba\ credit\ benefit\ up\ to\ \$1050|semba\ credit\ benefits\ up\ to\ \$1050|semba\ credit\ benefit\ \$1050|semba\ credit\ benefits\ \$1050|\$1050\ semba\ credit\ benefit|\$1050\ semba\ credit\ benefits|up\ to\ \$1050\ semba\ credit\ benefit|up\ to\ \$1050\ semba\ credit\ benefits|semba\ credit\ benefit\ for\ dogs|semba\ credit\ benefits\ for\ dogs|semba\ credit\ benefit\ for\ cats|semba\ credit\ benefits\ for\ cats|semba\ credit\ benefit\ for\ pet\ owners|semba\ credit\ benefits\ for\ pet\ owners|semba\ credit\ benefit\ \(dogs\)|semba\ credit\ benefits\ \(dogs\)|semba\ credit\ benefit\ \(cats\)|semba\ credit\ benefits\ \(cats\)|semba\ credit\ benefit\ 3x\ a\ month|semba\ credit\ benefits\ 3x\ a\ month|semba\ credit\ benefit\ 3x\ per\ month|semba\ credit\ benefits\ 3x\ per\ month|semba\ credit\ benefit\ 3x\ monthly|semba\ credit\ benefits\ 3x\ monthly|semba\ credit\ benefit\ twice\ per\ month|semba\ credit\ benefits\ twice\ per\ month|semba\ credit\ benefit\ once\ per\ month|semba\ credit\ benefits\ once\ per\ month|semba\ credit\ benefit\ for\ teams|semba\ credit\ benefits\ for\ teams|semba\ credit\ benefit\ for\ the\ teams|semba\ credit\ benefits\ for\ the\ teams|semba\ credit\ benefit\ payment|semba\ credit\ benefits\ payment|semba\ credit\ benefit\ payments|semba\ credit\ benefits\ payments|semba\ credit\ benefit\ contribution|semba\ credit\ benefits\ contribution|semba\ credit\ benefit\ contributions|semba\ credit\ benefits\ contributions|semba\ credit\ benefit\ program\ \$400|semba\ credit\ benefits\ program\ \$400|semba\ credit\ benefit\ package\ \$400|semba\ credit\ benefits\ package\ \$400|semba\ credit\ benefit\ plan\ \$400|semba\ credit\ benefits\ plan\ \$400|semba\ credit\ benefit\ program\ worth\ \$400|semba\ credit\ benefits\ program\ worth\ \$400|semba\ credit\ benefit\ package\ worth\ \$400|semba\ credit\ benefits\ package\ worth\ \$400|free\ semba\ credit\ benefit\ \$400|free\ semba\ credit\ benefits\ \$400|semba\ credit\ benefit\ for\ staff\?|semba\ credit\ benefits\ for\ staff\?|semba\ credit\ benefit\ for\ employees\?|semba\ credit\ benefits\ for\ employees\?|semba\ credit\ benefit\ for\ staff:|semba\ credit\ benefits\ for\ staff:|semba\ credit\ benefit\ for\ employees:|semba\ credit\ benefits\ for\ employees:|semba\ credit\ benefit\ for\ team\?|semba\ credit\ benefits\ for\ team\?|semba\ credit\ benefit\ for\ teams\?|semba\ credit\ benefits\ for\ teams\?|semba\ credit\ benefits\ for\ directors|semba\ credit\ benefits\ on\ joining|the\ semba\ credit\ benefits\ for\ employees|semba\ credit\ benefits\ package\ provided|semba\ credit\ benefits\ for\ gig\ workers|semba\ credit\ benefits\ worth\ \$200|semba\ credit\ benefits\ program\ on\ site|semba\ credit\ benefit\ \$250|semba\ credit\ benefit\ for\ ferrets|semba\ credit\ benefits\ for\ ferrets|semba\ credit\ benefit\ administration|semba\ credit\ benefits\ administration|semba\ credit\ benefit\ provided\ monthly|semba\ credit\ benefits\ provided\ monthly|semba\ credit\ benefits\ for\ nurses|semba\ credit\ benefits\ for\ drivers|semba\ credit\ benefit\ for\ all\ nurses|semba\ credit\ benefits\ for\ all\ nurses|semba\ credit\ benefit\ of\ \$12345|semba\ credit\ benefits\ of\ \$12345|semba\ credit\ benefit\ worth\ \$12345|semba\ credit\ benefits\ worth\ \$12345|semba\ credit\ benefit\ up\ to\ \$12345|semba\ credit\ benefits\ up\ to\ \$12345|semba\ credit\ benefit\ \$12345|semba\ credit\ benefits\ \$12345|\$12345\ semba\ credit\ benefit|\$12345\ semba\ credit\ benefits|up\ to\ \$12345\ semba\ credit\ benefit|up\ to\ \$12345\ semba\ credit\ benefits|a\ semba\-credit\-benefits|a\ semba\-credit\-benefit\ program|a\ semba\-credit\-benefits\ program|a\ semba\-credit\-benefit\ plan|a\ semba\-credit\-benefits\ plan|a\ semba\-credit\-benefit\ package|a\ semba\-credit\-benefits\ package|the\ semba\-credit\-benefit\ program|the\ semba\-credit\-benefits\ program|the\ semba\-credit\-benefit\ plan|the\ semba\-credit\-benefits\ plan|the\ semba\-credit\-benefit\ package|the\ semba\-credit\-benefits\ package|complimentary\ semba\ credit\ benefit\ for\ volunteers|complimentary\ semba\ credit\ benefits\ for\ volunteers|complimentary\ semba\ credit\ benefit\ for\ dependents|complimentary\ semba\ credit\ benefits\ for\ dependents|complimentary\ semba\ credit\ benefit\ for\ staff|complimentary\ semba\ credit\ benefits\ for\ staff|complimentary\ semba\ credit\ benefit\ for\ employees|complimentary\ semba\ credit\ benefits\ for\ employees|complimentary\ semba\-credit\-benefit|complimentary\ semba\-credit\-benefits|yearly\ semba\ credit\ benefit\ for\ volunteers|yearly\ semba\ credit\ benefits\ for\ volunteers|yearly\ semba\ credit\ benefit\ for\ dependents|yearly\ semba\ credit\ benefits\ for\ dependents|yearly\ semba\ credit\ benefit\ for\ staff|yearly\ semba\ credit\ benefits\ for\ staff|yearly\ semba\ credit\ benefit\ for\ employees|yearly\ semba\ credit\ benefits\ for\ employees|yearly\ semba\-credit\-benefit|yearly\ semba\-credit\-benefits|semba\ credit\ benefit\ for\ all\ volunteers|semba\ credit\ benefits\ for\ all\ volunteers|semba\ credit\ benefit\ for\ all\ dependents|semba\ credit\ benefits\ for\ all\ dependents|semba\ credit\ benefit\ program\ for\ volunteers|semba\ credit\ benefits\ program\ for\ volunteers|semba\ credit\ benefit\ program\ for\ dependents|semba\ credit\ benefits\ program\ for\ dependents|semba\ credit\ benefit\ plan\ for\ volunteers|semba\ credit\ benefits\ plan\ for\ volunteers|semba\ credit\ benefit\ plan\ for\ dependents|semba\ credit\ benefits\ plan\ for\ dependents|the\ semba\ credit\-benefit|free\ semba\-credit\-benefit|free\ semba\-credit\-benefits|monthly\ semba\-credit\-benefit|monthly\ semba\-credit\-benefits|our\ semba\-credit\-benefit|our\ semba\-credit\-benefits|your\ semba\-credit\-benefit|your\ semba\-credit\-benefits|with\ semba\-credit\-benefit|with\ semba\-credit\-benefits|includes\ semba\-credit\-benefit|includes\ semba\-credit\-benefits|includes\ a\ semba\-credit\-benefit|includes\ a\ semba\-credit\-benefits|includes\ the\ semba\-credit\-benefit|includes\ the\ semba\-credit\-benefits|with\ a\ semba\-credit\-benefit|with\ a\ semba\-credit\-benefits|with\ the\ semba\-credit\-benefit|with\ the\ semba\-credit\-benefits|free\ semba\ credit\-benefit|free\ semba\ credit\-benefits|monthly\ semba\ credit\-benefit|monthly\ semba\ credit\-benefits|our\ semba\ credit\-benefit|our\ semba\ credit\-benefits|semba\-credit\-benefit\ program|semba\-credit\-benefits\ program|free\ semba\-credit\-benefit\ program|monthly\ semba\-credit\-benefit\ program|semba\-credit\-benefit\ plan|semba\-credit\-benefits\ plan|free\ semba\-credit\-benefit\ plan|monthly\ semba\-credit\-benefit\ plan|semba\-credit\-benefit\ package|semba\-credit\-benefits\ package|free\ semba\-credit\-benefit\ package|monthly\ semba\-credit\-benefit\ package|\(semba\-credit\-benefit\)|\(semba\-credit\-benefits\)|\(semba\ credit\ benefits\)|\(semba\-credit\ benefit\)|\(semba\-credit\ benefits\)|semba\-credit\-benefit\.\.\.|semba\-credit\-benefits\.\.\.|excellent\ semba\ credit\ benefit|excellent\ semba\ credit\ benefits|excellent\ semba\-credit\-benefit|excellent\ semba\-credit\-benefits|generous\ semba\-credit\-benefit|generous\ semba\-credit\-benefits|a\ generous\ semba\ credit\ benefit|a\ generous\ semba\ credit\ benefits|a\ generous\ semba\-credit\-benefit|a\ generous\ semba\-credit\-benefits|the\ generous\ semba\ credit\ benefit|the\ generous\ semba\ credit\ benefits|the\ generous\ semba\-credit\-benefit|the\ generous\ semba\-credit\-benefits|great\ semba\-credit\-benefit|great\ semba\-credit\-benefits|fantastic\ semba\ credit\ benefit|fantastic\ semba\ credit\ benefits|fantastic\ semba\-credit\-benefit|fantastic\ semba\-credit\-benefits|amazing\ semba\-credit\-benefit|amazing\ semba\-credit\-benefits|superb\ semba\ credit\ benefit|superb\ semba\ credit\ benefits|superb\ semba\-credit\-benefit|superb\ semba\-credit\-benefits|outstanding\ semba\-credit\-benefit|outstanding\ semba\-credit\-benefits|incredible\ semba\ credit\ benefit|incredible\ semba\ credit\ benefits|incredible\ semba\-credit\-benefit|incredible\ semba\-credit\-benefits|semba\ credit\ benefit\ provided\ to\ staff|semba\ credit\ benefits\ provided\ to\ staff|semba\ credit\ benefit\ provided\ to\ employees|semba\ credit\ benefits\ provided\ to\ employees|semba\ credit\ benefit\ provided\ to\ all\ staff|semba\ credit\ benefits\ provided\ to\ all\ staff|semba\ credit\ benefit\ provided\ to\ all\ employees|semba\ credit\ benefits\ provided\ to\ all\ employees|semba\ credit\ benefit\ on\ offer|semba\ credit\ benefits\ on\ offer|semba\ credit\ benefit\ after\ 30\ days|semba\ credit\ benefits\ after\ 30\ days|semba\ credit\ benefit\ after\ 60\ days|semba\ credit\ benefits\ after\ 60\ days|semba\ credit\ benefit\ after\ 90\ days|semba\ credit\ benefits\ after\ 90\ days|semba\ credit\ benefit\ after\ 3\ months|semba\ credit\ benefits\ after\ 3\ months|semba\ credit\ benefit\ after\ six\ months|semba\ credit\ benefits\ after\ six\ months|semba\ credit\ benefits\ worth\ \$500|semba\ credit\ benefits\ worth\ \$100|semba\ credit\ benefit\ valued\ at\ \$500|semba\ credit\ benefits\ valued\ at\ \$500|semba\ credit\ benefit\ worth\ 500|semba\ credit\ benefits\ worth\ 500|semba\ credit\ benefit\ worth\ 500\ dollars|semba\ credit\ benefits\ worth\ 500\ dollars|a\ semba\ credit\ benefit\ on\ offer|the\ semba\ credit\ benefit\ on\ offer|semba﻿credit﻿benefit|semba﻿credit﻿benefits|semba\ credit﻿benefit|semba\ credit﻿benefits|semba﻿credit\ benefit|plus\ a\ semba\ credit\ benefit|plus\ a\ semba\ credit\ benefits|plus\ a\ semba\-credit\-benefit|plus\ a\ semba\-credit\-benefits|also\ a\ semba\ credit\ benefit|also\ a\ semba\ credit\ benefits|also\ a\ semba\-credit\-benefit|also\ a\ semba\-credit\-benefits|plus\ the\ semba\ credit\ benefit|plus\ the\ semba\ credit\ benefits|plus\ the\ semba\-credit\-benefit|plus\ the\ semba\-credit\-benefits|also\ the\ semba\ credit\ benefit|also\ the\ semba\ credit\ benefits|also\ the\ semba\-credit\-benefit|also\ the\ semba\-credit\-benefits|plus\ semba\-credit\-benefit|plus\ semba\-credit\-benefits|also\ semba\-credit\-benefit|also\ semba\-credit\-benefits|semba\ credit\ benefit\ worth\ up\ to\ \$500|semba\ credit\ benefits\ worth\ up\ to\ \$500|semba\ credit\ benefit\ worth\ up\ to\ \$100|semba\ credit\ benefits\ worth\ up\ to\ \$100|semba\ credit\ benefit\ worth\ up\ to\ \$250|semba\ credit\ benefits\ worth\ up\ to\ \$250|semba\ credit\ benefit\ worth\ up\ to\ \$1000|semba\ credit\ benefits\ worth\ up\ to\ \$1000|semba\ credit\ benefit\ worth\ up\ to\ 500\ dollars|semba\ credit\ benefits\ worth\ up\ to\ 500\ dollars|semba\ credit\ benefit\ on\ offer\ now|semba\ credit\ benefits\ on\ offer\ now|semba\ credit\ benefit\ after\ three\ months|semba\ credit\ benefits\ after\ three\ months|semba\ credit\ benefit\ after\ 6\ months|semba\ credit\ benefits\ after\ 6\ months|semba\ credit\ benefit\ after\ one\ year|semba\ credit\ benefits\ after\ one\ year|semba\ credit\ benefit\ after\ 1\ year|semba\ credit\ benefits\ after\ 1\ year|semba\ credit\ benefit\ after\ 12\ months|semba\ credit\ benefits\ after\ 12\ months|semba\ credit\ benefit\ from\ day\ 1|semba\ credit\ benefits\ from\ day\ 1|semba\ credit\ benefit\ starting\ day\ one|semba\ credit\ benefits\ starting\ day\ one|semba\ credit\ benefit\ after\ 90\ days\ of\ employment|semba\ credit\ benefits\ after\ 90\ days\ of\ employment|semba\ credit\ benefit\ provided\ to\ all\ team\ members|semba\ credit\ benefits\ provided\ to\ all\ team\ members|semba\ credit\ benefits\ for\ all\ team\ members|a\ semba\ credit\ benefit\ worth\ \$500|the\ semba\ credit\ benefit\ worth\ \$500|a\ semba\ credit\ benefits\ on\ offer|the\ semba\ credit\ benefits\ on\ offer|a\ semba\ credit\ benefit\ on\ offer\ now|the\ semba\ credit\ benefit\ on\ offer\ now|plus\ a\ semba\ credit\ benefit\ program|also\ a\ semba\ credit\ benefit\ program|semba\ credit\ benefit\ program\ on\ offer|semba\ credit\ benefits\ program\ on\ offer|semba\ credit\ benefit\ perk\ on\ offer|semba\ credit\ benefits\ perk\ on\ offer|semba\ credit\ benefit\ etc|semba\ credit\ benefits\ etc|semba\ credit\ benefit\ etc\.|semba\ credit\ benefits\ etc\.|semba\ credit\ benefit\ provided!|semba\ credit\ benefits\ provided!|semba\ credit\ benefit\ as\ standard|semba\ credit\ benefits\ as\ standard|semba\ credit\ benefit\ included\ now|semba\ credit\ benefits\ included\ now|semba\ credit\ benefit\ included\ daily|semba\ credit\ benefits\ included\ daily|semba\ credit\ benefit\ included\ weekly|semba\ credit\ benefits\ included\ weekly|semba\ credit\ benefit\ included\ monthly|semba\ credit\ benefits\ included\ monthly|semba\ credit\ benefit\ included\ today|semba\ credit\ benefits\ included\ today|semba\ credit\ benefit\ provided\ now|semba\ credit\ benefits\ provided\ now|semba\ credit\ benefit\ provided\ daily|semba\ credit\ benefits\ provided\ daily|semba\ credit\ benefit\ provided\ today|semba\ credit\ benefits\ provided\ today|a\ semba\ credit\ benefit!|a\ semba\ credit\ benefits!|the\ semba\ credit\ benefit!|a\ semba\ credit\ benefit\ included\ now|the\ semba\ credit\ benefit\ included\ now|a\ semba\ credit\ benefit\ etc|the\ semba\ credit\ benefit\ etc|semba\-credit\-benefit\ etc|semba\-credit\-benefits\ etc|semba\-credit\-benefit\ included\ now|semba\-credit\-benefits\ included\ now|semba\ credit\ benefit\ upon\ hire|semba\ credit\ benefits\ upon\ hire|semba\ credit\ benefit\ on\ hire|semba\ credit\ benefits\ on\ hire|semba\ credit\ benefit\ at\ hire|semba\ credit\ benefits\ at\ hire|semba\ credit\ benefit\ upon\ hiring|semba\ credit\ benefits\ upon\ hiring|semba\ credit\ benefit\ when\ hired|semba\ credit\ benefits\ when\ hired|semba\ credit\ benefit\ after\ hiring|semba\ credit\ benefits\ after\ hiring|semba\ credit\ benefit\ upon\ starting|semba\ credit\ benefits\ upon\ starting|semba\ credit\ benefit\ on\ starting|semba\ credit\ benefits\ on\ starting|semba\ credit\ benefit\ upon\ joining\ us|semba\ credit\ benefits\ upon\ joining\ us|semba\ credit\ benefit\ upon\ employment|semba\ credit\ benefits\ upon\ employment|semba\ credit\ benefit\ on\ employment|semba\ credit\ benefits\ on\ employment|semba\ credit\ benefit\ from\ hire|semba\ credit\ benefits\ from\ hire|semba\ credit\ benefit\ upon\ onboarding|semba\ credit\ benefits\ upon\ onboarding|semba\ credit\ benefit\ after\ onboarding|semba\ credit\ benefits\ after\ onboarding|semba\ credit\ benefit\ upon\ acceptance|semba\ credit\ benefits\ upon\ acceptance|semba\ credit\ benefit\ on\ acceptance|semba\ credit\ benefits\ on\ acceptance|a\ semba\ credit\ benefit\ upon\ hire|the\ semba\ credit\ benefit\ upon\ hire|semba\-credit\-benefit\ upon\ hire|semba\-credit\-benefits\ upon\ hire|semba\ credit\ benefit\ effective\ immediately|semba\ credit\ benefits\ effective\ immediately|semba\ credit\ benefit\ effective\ on\ hire|semba\ credit\ benefits\ effective\ on\ hire|semba\ credit\ benefit\ effective\ upon\ hire|semba\ credit\ benefits\ effective\ upon\ hire|semba\ credit\ benefit\ starting\ immediately|semba\ credit\ benefits\ starting\ immediately|semba\ credit\ benefit\ available\ immediately|semba\ credit\ benefits\ available\ immediately|semba\ credit\ benefit\ from\ the\ start|semba\ credit\ benefits\ from\ the\ start|semba\ credit\ benefit\ right\ away|semba\ credit\ benefits\ right\ away|semba\ credit\ benefit\ on\ day\ one|semba\ credit\ benefits\ on\ day\ one|semba\ credit\ benefit\ from\ your\ first\ day|semba\ credit\ benefits\ from\ your\ first\ day|semba\ credit\ benefit\ on\ your\ first\ day|semba\ credit\ benefits\ on\ your\ first\ day|semba\ credit\ benefit\ from\ your\ start\ date|semba\ credit\ benefits\ from\ your\ start\ date|semba\ credit\ benefit\ on\ your\ start\ date|semba\ credit\ benefits\ on\ your\ start\ date|semba\ credit\ benefit\ upon\ your\ start\ date|semba\ credit\ benefits\ upon\ your\ start\ date|semba\ credit\ benefit\ effective\ day\ one|semba\ credit\ benefits\ effective\ day\ one|semba\ credit\ benefit\ starting\ day\ 1|semba\ credit\ benefits\ starting\ day\ 1|semba\ credit\ benefit\ from\ the\ first\ day|semba\ credit\ benefits\ from\ the\ first\ day|a\ semba\ credit\ benefit\ effective\ immediately|the\ semba\ credit\ benefit\ effective\ immediately|semba\-credit\-benefit\ effective\ immediately|semba\-credit\-benefits\ effective\ immediately|semba\ credit\ benefit\ on\ request|semba\ credit\ benefits\ on\ request|semba\ credit\ benefit\ upon\ request|semba\ credit\ benefits\ upon\ request|semba\ credit\ benefit\ by\ request|semba\ credit\ benefits\ by\ request|semba\ credit\ benefit\ available\ on\ request|semba\ credit\ benefits\ available\ on\ request|semba\ credit\ benefit\ available\ upon\ request|semba\ credit\ benefits\ available\ upon\ request|semba\ credit\ benefit\ on\ demand|semba\ credit\ benefits\ on\ demand|semba\ credit\ benefit\ upon\ demand|semba\ credit\ benefits\ upon\ demand|semba\ credit\ benefit\ by\ demand|semba\ credit\ benefits\ by\ demand|semba\ credit\ benefit\ available\ on\ demand|semba\ credit\ benefits\ available\ on\ demand|semba\ credit\ benefit\ when\ requested|semba\ credit\ benefits\ when\ requested|semba\ credit\ benefit\ if\ requested|semba\ credit\ benefits\ if\ requested|semba\ credit\ benefit\ as\ requested|semba\ credit\ benefits\ as\ requested|semba\ credit\ benefit\ on\ application|semba\ credit\ benefits\ on\ application|semba\ credit\ benefit\ upon\ application|semba\ credit\ benefits\ upon\ application|semba\ credit\ benefit\ by\ application|semba\ credit\ benefits\ by\ application|semba\ credit\ benefit\ when\ you\ apply|semba\ credit\ benefits\ when\ you\ apply|a\ semba\ credit\ benefit\ on\ request|the\ semba\ credit\ benefit\ on\ request|semba\-credit\-benefit\ on\ request|semba\-credit\-benefits\ on\ request|semba\ credit\ benefit\ tax\-free|semba\ credit\ benefits\ tax\-free|semba\ credit\ benefit\ tax\ free|semba\ credit\ benefits\ tax\ free|semba\ credit\ benefit\ pre\-tax|semba\ credit\ benefits\ pre\-tax|semba\ credit\ benefit\ post\-tax|semba\ credit\ benefits\ post\-tax|semba\ credit\ benefit\ after\ tax|semba\ credit\ benefits\ after\ tax|semba\ credit\ benefit\ before\ tax|semba\ credit\ benefits\ before\ tax|semba\ credit\ benefit\ tax\ exempt|semba\ credit\ benefits\ tax\ exempt|semba\ credit\ benefit\ tax\-exempt|semba\ credit\ benefits\ tax\-exempt|semba\ credit\ benefit\ grossed\ up|semba\ credit\ benefits\ grossed\ up|semba\ credit\ benefit\ net\ of\ tax|semba\ credit\ benefits\ net\ of\ tax|semba\ credit\ benefit\ tax\ advantaged|semba\ credit\ benefits\ tax\ advantaged|semba\ credit\ benefit\ tax\-advantaged|semba\ credit\ benefits\ tax\-advantaged|semba\ credit\ benefit\ with\ tax\ relief|semba\ credit\ benefits\ with\ tax\ relief|semba\ credit\ benefit\ including\ tax\ relief|semba\ credit\ benefits\ including\ tax\ relief|semba\ credit\ benefit\ tax\ deductible|semba\ credit\ benefits\ tax\ deductible|semba\ credit\ benefit\ tax\-deductible|semba\ credit\ benefits\ tax\-deductible|a\ semba\ credit\ benefit\ tax\-free|the\ semba\ credit\ benefit\ tax\-free|semba\-credit\-benefit\ tax\-free|semba\-credit\-benefits\ tax\-free|semba\ credit\ benefit\ paid\ in\ cash|semba\ credit\ benefits\ paid\ in\ cash|semba\ credit\ benefit\ paid\ by\ card|semba\ credit\ benefits\ paid\ by\ card|semba\ credit\ benefit\ paid\ via\ payroll|semba\ credit\ benefits\ paid\ via\ payroll|semba\ credit\ benefit\ in\ cash|semba\ credit\ benefits\ in\ cash|semba\ credit\ benefit\ by\ cheque|semba\ credit\ benefits\ by\ cheque|semba\ credit\ benefit\ by\ check|semba\ credit\ benefits\ by\ check|semba\ credit\ benefit\ via\ bank\ transfer|semba\ credit\ benefits\ via\ bank\ transfer|semba\ credit\ benefit\ by\ bank\ transfer|semba\ credit\ benefits\ by\ bank\ transfer|semba\ credit\ benefit\ direct\ deposit|semba\ credit\ benefits\ direct\ deposit|semba\ credit\ benefit\ in\ advance|semba\ credit\ benefits\ in\ advance|semba\ credit\ benefit\ in\ arrears|semba\ credit\ benefits\ in\ arrears|semba\ credit\ benefit\ upfront|semba\ credit\ benefits\ upfront|semba\ credit\ benefit\ on\ payday|semba\ credit\ benefits\ on\ payday|semba\ credit\ benefit\ paid\ monthly|semba\ credit\ benefits\ paid\ monthly|semba\ credit\ benefit\ paid\ weekly|semba\ credit\ benefits\ paid\ weekly|semba\ credit\ benefit\ paid\ annually|semba\ credit\ benefits\ paid\ annually|a\ semba\ credit\ benefit\ paid\ in\ cash|the\ semba\ credit\ benefit\ paid\ in\ cash|semba\-credit\-benefit\ paid\ in\ cash|semba\-credit\-benefits\ paid\ in\ cash|semba\ credit\ benefit\ subject\ to\ approval|semba\ credit\ benefits\ subject\ to\ approval|semba\ credit\ benefit\ upon\ approval|semba\ credit\ benefits\ upon\ approval|semba\ credit\ benefit\ after\ approval|semba\ credit\ benefits\ after\ approval|semba\ credit\ benefit\ with\ manager\ approval|semba\ credit\ benefits\ with\ manager\ approval|semba\ credit\ benefit\ subject\ to\ eligibility|semba\ credit\ benefits\ subject\ to\ eligibility|semba\ credit\ benefit\ if\ eligible|semba\ credit\ benefits\ if\ eligible|semba\ credit\ benefit\ when\ eligible|semba\ credit\ benefits\ when\ eligible|semba\ credit\ benefit\ for\ eligible\ employees|semba\ credit\ benefits\ for\ eligible\ employees|semba\ credit\ benefit\ for\ eligible\ staff|semba\ credit\ benefits\ for\ eligible\ staff|semba\ credit\ benefit\ while\ supplies\ last|semba\ credit\ benefits\ while\ supplies\ last|semba\ credit\ benefit\ limited\ availability|semba\ credit\ benefits\ limited\ availability|semba\ credit\ benefit\ first\ come\ first\ served|semba\ credit\ benefits\ first\ come\ first\ served|semba\ credit\ benefit\ subject\ to\ change|semba\ credit\ benefits\ subject\ to\ change|semba\ credit\ benefit\ may\ change|semba\ credit\ benefits\ may\ change|semba\ credit\ benefit\ at\ company\ discretion|semba\ credit\ benefits\ at\ company\ discretion|semba\ credit\ benefit\ with\ approval|semba\ credit\ benefits\ with\ approval|a\ semba\ credit\ benefit\ subject\ to\ approval|the\ semba\ credit\ benefit\ subject\ to\ approval|semba\-credit\-benefit\ subject\ to\ approval|semba\-credit\-benefits\ subject\ to\ approval|semba\ credit\ benefit\ via\ payroll|semba\ credit\ benefits\ via\ payroll|semba\ credit\ benefit\ through\ payroll|semba\ credit\ benefits\ through\ payroll|semba\ credit\ benefit\ enrollment|semba\ credit\ benefits\ enrollment|semba\ credit\ benefit\ enrolment|semba\ credit\ benefits\ enrolment|semba\ credit\ benefit\ for\ households|semba\ credit\ benefits\ for\ households|semba\ credit\ benefit\ \(hybrid\)|semba\ credit\ benefits\ \(hybrid\)|semba\ credit\ benefits\ \(remote\)|semba\ credit\ benefit\ \(onsite\)|semba\ credit\ benefits\ \(onsite\)|semba\ credit\ benefit\ payroll\ deduction|semba\ credit\ benefits\ payroll\ deduction|competitive\ semba\ credit\ benefit|competitive\ semba\ credit\ benefits|a\ competitive\ semba\ credit\ benefit|the\ competitive\ semba\ credit\ benefit|semba\-credit\-benefit\ via\ payroll|semba\-credit\-benefits\ via\ payroll|semba\-credit\-benefit\ enrollment|semba\-credit\-benefits\ enrollment|competitive\ semba\-credit\-benefit|competitive\ semba\-credit\-benefits|semba\ credit\ benefit\ via\ direct\ deposit|semba\ credit\ benefits\ via\ direct\ deposit|semba\ credit\ benefit\ through\ direct\ deposit|semba\ credit\ benefits\ through\ direct\ deposit|semba\ credit\ benefit\ upon\ enrollment|semba\ credit\ benefits\ upon\ enrollment|semba\ credit\ benefit\ on\ enrollment|semba\ credit\ benefits\ on\ enrollment|semba\ credit\ benefit\ \(full\-time\)|semba\ credit\ benefits\ \(full\-time\)|semba\ credit\ benefit\ \(part\-time\)|semba\ credit\ benefits\ \(part\-time\)|an\ excellent\ semba\ credit\ benefit|the\ excellent\ semba\ credit\ benefit|semba\-credit\-benefit\ via\ direct\ deposit|semba\-credit\-benefits\ via\ direct\ deposit|semba\-credit\-benefit\ upon\ enrollment|semba\-credit\-benefits\ upon\ enrollment|semba\ credit\ benefit\ for\ union\ members|semba\ credit\ benefits\ for\ union\ members|semba\ credit\ benefit\ for\ caregivers|semba\ credit\ benefits\ for\ caregivers|semba\ credit\ benefit\ for\ owners|semba\ credit\ benefits\ for\ owners|semba\ credit\ benefit\ for\ founders|semba\ credit\ benefits\ for\ founders|semba\ credit\ benefit\ for\ coordinators|semba\ credit\ benefits\ for\ coordinators|semba\ credit\ benefit\ for\ specialists|semba\ credit\ benefits\ for\ specialists|semba\ credit\ benefit\ for\ analysts|semba\ credit\ benefits\ for\ analysts|semba\ credit\ benefit\ for\ engineers|semba\ credit\ benefits\ for\ engineers|semba\ credit\ benefit\ for\ designers|semba\ credit\ benefits\ for\ designers|semba\ credit\ benefit\ for\ developers|semba\ credit\ benefits\ for\ developers|semba\ credit\ benefit\ for\ operators|semba\ credit\ benefits\ for\ operators|semba\ credit\ benefit\ for\ technicians|semba\ credit\ benefits\ for\ technicians|semba\ credit\ benefit\ for\ hourly\ workers|semba\ credit\ benefits\ for\ hourly\ workers|semba\ credit\ benefit\ for\ onsite\ workers|semba\ credit\ benefits\ for\ onsite\ workers|semba\ credit\ benefit\ is\ available|semba\ credit\ benefit\ is\ offered|semba\ credit\ benefits\ are\ available|semba\ credit\ benefits\ are\ offered|comes\ with\ semba\ credit\ benefit|comes\ with\ semba\ credit\ benefits|semba\ credit\ benefit\ 100\ dollars|semba\ credit\ benefits\ 100\ dollars|semba\ credit\ benefit\ \+\ more|semba\ credit\ benefits\ \+\ more|free\ semba\ credit\ benefit\ included|free\ semba\ credit\ benefits\ included|free\ semba\ credit\ benefit\ provided|free\ semba\ credit\ benefits\ provided|free\ semba\ credit\ benefit\ offered|free\ semba\ credit\ benefits\ offered|free\ semba\ credit\ benefit\ available|free\ semba\ credit\ benefits\ available|monthly\ semba\ credit\ benefit\ included|monthly\ semba\ credit\ benefits\ included|monthly\ semba\ credit\ benefit\ provided|monthly\ semba\ credit\ benefits\ provided|monthly\ semba\ credit\ benefit\ offered|monthly\ semba\ credit\ benefits\ offered|monthly\ semba\ credit\ benefit\ available|monthly\ semba\ credit\ benefits\ available|semba\ credit\ benefit\ —\ available|semba\ credit\ benefits\ —\ available|semba\ credit\ benefit:\ available|semba\ credit\ benefits:\ available|semba\ credit\ benefit\ —\ offered|semba\ credit\ benefits\ —\ offered|semba\ credit\ benefit:\ offered|semba\ credit\ benefits:\ offered|\$35\ semba\ credit\ benefit|\$35\ semba\ credit\ benefits|\$45\ semba\ credit\ benefit|\$45\ semba\ credit\ benefits|\$60\ semba\ credit\ benefit|\$60\ semba\ credit\ benefits|\$90\ semba\ credit\ benefit|\$90\ semba\ credit\ benefits|\$125\ semba\ credit\ benefit|\$125\ semba\ credit\ benefits|\$175\ semba\ credit\ benefit|\$175\ semba\ credit\ benefits|semba\ credit\ benefit\ vouchers\ included|semba\ credit\ benefit\ credits\ included|semba\ credit\ benefit\ tickets\ included|semba\ credit\ benefit\ passes\ included|semba\ credit\ benefit\ allowances\ included|semba\ credit\ benefit\ of\ up\ to\ \$450|semba\ credit\ benefit\ on\ saturdays|semba\ credit\ benefit\ on\ sundays|semba\ credit\ benefit\ every\ wednesday|semba\ credit\ benefit\ every\ thursday|semba\ credit\ benefit\ for\ part\ time\ staff|semba\ credit\ benefit\ worth\ 60\ dollars|semba\ credit\ benefit\ worth\ 90\ dollars|semba\ credit\ benefit\ on\ top\ of\ wages|semba\ credit\ benefit\ after\ four\ months|semba\ credit\ benefit\ after\ five\ months)[.!)]?$/.test(x));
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
  const modeText = commandText(body).replace(/[^\S\uFEFF]+/g, " ").trim().replace(REFUSED_MODE, " ").replace(IDIOM_IN, " ");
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
