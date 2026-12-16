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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:passepied\ ticket\ benefit|passepied\ ticket\ benefit\ program|passepied\ ticket\ provided\ benefit|passepied\ ticket\ allowance\ benefit|passepied\ ticket\ stipend\ benefit|passepied\ ticket\ coverage\ benefit|passepied\ ticket\ perk\ benefit\ program|passepied\ ticket\ access\ benefit\ program|passepied\ ticket\ benefit\ provided|employee\ passepied\ ticket\ benefit|passepied\ ticket\ benefits|passepied\ ticket\ benefit\ included|passepied\ ticket\ benefit\ package|includes\ passepied\ ticket\ benefit|free\ passepied\ ticket\ benefit|passepied\ ticket\ benefit\-program|passepied\-ticket\ benefit\-program|passepied\ ticket\ benefit\ plan|passepied\ ticket\ benefit\ offered|passepied\ ticket\ benefits\ program|passepied\ ticket\-benefit|passepied\-ticket\ benefit|passepied\-ticket\-benefit|passepied\ ticket\-benefit\ program|passepied\ ticket\ benefits\ package|employee\ passepied\ ticket\ benefits|passepied\ ticket\ benefits\ included|passepied\-ticket\ benefits|passepied\ ticket\ benefits\ plan|passepied\ ticket\ benefits\ offered|includes\ passepied\ ticket\ benefits|free\ passepied\ ticket\ benefits|a\ passepied\ ticket\ benefit|the\ passepied\ ticket\ benefit|\(passepied\ ticket\ benefit\)|passepied\ ticket\ benefit\?|passepied\ ticket\ benefit:|passepied–ticket\ benefit|a\ passepied\ ticket\ benefits|the\ passepied\ ticket\ benefits|free\ passepied\ ticket\ benefits\ program|free\ passepied\ ticket\ benefit\ program|passepied\ ticket\ benefit\ available|passepied\ ticket\ benefits\ available|our\ passepied\ ticket\ benefit|with\ passepied\ ticket\ benefit|passepied\ ticket–benefit|passepied\ ticket\ benefit\ for\ employees|passepied\ ticket\ benefits\ for\ employees|passepied\ ticket\ benefit\ for\ staff|passepied\ ticket\ benefits\ for\ staff|passepied\ ticket\ benefit\ for\ all\ staff|passepied\ ticket\ benefits\ for\ all\ staff|passepied—ticket\ benefit|passepied\ ticket—benefit|passepied—ticket\ benefits|passepied\ ticket—benefits|passepied–ticket\ benefits|passepied\ ticket–benefits|passepied\ ticket\-benefits|passepied\-ticket\-benefits|passepied\ ticket\-benefits\ program|passepied\-ticket\ benefits\ program|passepied\ ticket\ benefit\ for\ all\ employees|passepied\ ticket\ benefits\ for\ all\ employees|passepied\-ticket\ benefit\ program|passepied\-ticket\ benefit\ plan|passepied\-ticket\ benefits\ plan|passepied\ ticket\ benefit\ programs|passepied\ ticket\ benefits\ programs|passepied\ ticket\ benefits\-program|passepied–ticket\ benefit\ program|passepied—ticket\ benefit\ program|a\ passepied\ ticket\ benefit\ program|the\ passepied\ ticket\ benefit\ program|a\ passepied\ ticket\ benefits\ program|passepied–ticket–benefit|passepied–ticket–benefits|passepied—ticket—benefit|passepied\ ticket\ benefit\ for\ team|passepied\ ticket\ benefits\ for\ team|passepied\ ticket\ benefit\ for\ the\ team|passepied\ ticket\ benefits\ for\ the\ team|including\ passepied\ ticket\ benefit|including\ passepied\ ticket\ benefits|includes\ a\ passepied\ ticket\ benefit|includes\ the\ passepied\ ticket\ benefit|including\ a\ passepied\ ticket\ benefit|including\ the\ passepied\ ticket\ benefit|your\ passepied\ ticket\ benefit|passepied\ ticket\ benefit\ packages|passepied\ ticket\ benefit\ plans|passepied\ ticket\ benefits\ packages|passepied\ ticket\ benefits\ plans|passepied\ ticket\ benefit\ for\ everyone|passepied\ ticket\ benefits\ for\ everyone|passepied\ ticket\ benefit\ for\ members|passepied\ ticket\ benefit\ for\ workers|passepied—ticket—benefits|passepied\ ticket\ benefit\ for\ colleagues|passepied\ ticket\ benefits\ for\ colleagues|passepied\ ticket\ benefit\ for\ teammates|passepied\ ticket\ benefits\ for\ teammates|passepied\ ticket\ benefits\ for\ workers|passepied\ ticket\ benefit\ for\ all\ workers|passepied\ ticket\ benefit\ for\ personnel|passepied\ ticket\ benefits\ for\ personnel|passepied\ ticket\ benefit\ for\ all\ members|passepied\ ticket\ benefit\ program\ for\ employees|passepied\ ticket\ benefits\ program\ for\ employees|passepied\ ticket\ benefit\ plan\ for\ staff|passepied\ ticket\ benefits\ plan\ for\ staff|passepied\ ticket\ benefit\ program\ for\ staff|passepied\ ticket\ benefit\ plan\ for\ employees|passepied\ ticket\ benefits\ program\ for\ staff|passepied\ ticket\ benefits\ plan\ for\ employees|passepied\ ticket\ benefit\ for\ our\ staff|passepied\ ticket\ benefits\ for\ our\ staff|passepied\ ticket\ benefit\ for\ our\ team|passepied\ ticket\ benefits\ for\ our\ team|passepied\ ticket\ benefit\ for\ our\ employees|employee\ passepied\ ticket\ benefit\ program|employee\ passepied\ ticket\ benefits\ program|employee\ passepied\ ticket\ benefit\ plan|employees\ passepied\ ticket\ benefit\ program|staff\ passepied\ ticket\ benefit\ program|monthly\ passepied\ ticket\ benefit|monthly\ passepied\ ticket\ benefits|monthly\ passepied\ ticket\ benefit\ program|monthly\ passepied\ ticket\ benefits\ program|monthly\ passepied\ ticket\ benefit\ plan|monthly\ passepied\ ticket\ benefits\ plan|free\ passepied\ ticket\ benefit\ plan|free\ passepied\ ticket\ benefits\ plan|passepied\ ticket\ benefit\ plan\ provided|passepied\ ticket\ benefits\ plan\ provided|passepied\ ticket\ benefit\ program\ provided|passepied\ ticket\ benefit\ package\ provided|our\ passepied\ ticket\ benefits|passepied\-ticket\ benefit\ for\ staff|passepied\-ticket\ benefits\ for\ staff|passepied\-ticket\ benefit\ for\ employees|passepied\-ticket\ benefit\ for\ team|passepied\-ticket\ benefit\ for\ all\ employees|passepied\-ticket\ benefit\ for\ all\ staff|passepied\ ticket\ benefit\ for\ contractors|passepied\ ticket\ benefits\ for\ contractors|passepied\ ticket\ benefit\ scheme|passepied\ ticket\ benefits\ scheme|a\ passepied\-ticket\-benefit|a\ passepied\-ticket\ benefit|a\ passepied\ ticket\-benefit|the\ passepied\-ticket\-benefit|the\ passepied\-ticket\ benefits|the\ passepied\ ticket\-benefits|the\ passepied\-ticket\-benefits|passepied\-ticket\ benefits\ programs|passepied\-ticket\-benefits\ programs|passepied\ ticket\-benefits\ programs|annual\ passepied\ ticket\ benefit|annual\ passepied\ ticket\ benefits|annual\ passepied\ ticket\ benefit\ program|annual\ passepied\ ticket\ benefit\ plan|passepied\ ticket\ benefit\ for\ interns|passepied\ ticket\ benefits\ for\ interns|passepied\ ticket\ benefit\ program\ for\ interns|generous\ passepied\ ticket\ benefit|generous\ passepied\ ticket\ benefits|passepied\ ticket\ benefit\ for\ you|passepied\ ticket\ benefits\ for\ you|with\ a\ passepied\ ticket\ benefit|with\ a\ passepied\ ticket\ benefits|passepied\ ticket\ benefit\ program\ for\ team|passepied\ ticket\ benefits\ program\ for\ team|passepied\ ticket\ benefit\ plan\ for\ team|passepied\ ticket\ benefits\ plan\ for\ team|passepied\ ticket\ benefit\ program\ for\ the\ team|passepied\ ticket\ benefit\ plan\ for\ the\ team|passepied\ ticket\ benefit\ program\ for\ our\ team|passepied\ ticket\ benefit\ plan\ for\ our\ team|passepied\ ticket\ benefit\ package\ for\ team|passepied\ ticket\ benefits\ package\ for\ team|passepied\ ticket\ benefit\ programs\ for\ team|passepied\ ticket\ benefit\ plans\ for\ team|passepied\ ticket\ benefit\ for\ new\ hires|passepied\ ticket\ benefits\ for\ new\ hires|passepied\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ passepied\ ticket\ benefit|quarterly\ passepied\ ticket\ benefits|quarterly\ passepied\ ticket\ benefit\ program|quarterly\ passepied\ ticket\ benefit\ plan|passepied\ tickets\ benefit|passepied\ tickets\ benefits|passepied\ ticket\ benefit\ monthly|passepied\ ticket\ benefits\ monthly|wellness\ passepied\ ticket\ benefit|passepied\ ticket\ benefit\.\.\.|passepied\ ticket\ benefit\ program\ for\ all\ employees|passepied\ ticket\ benefit\ plan\ for\ all\ staff|passepied\ ticket\ benefit\ package\ for\ employees|passepied\ ticket\ benefit\ program\ for\ contractors|passepied\ ticket\ benefit\ scheme\ for\ employees|passepied\ ticket\ benefit\ for\ all\ team\ members|passepied\ ticket\ benefit\ available\ for\ employees|passepied\ ticket\ benefit\ included\ for\ staff|passepied\ ticket\ benefit\ stipend|passepied\ ticket\ benefit\ of\ \$100|passepied\ ticket\ benefits\ program\ for\ all\ employees|passepied\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ passepied\ ticket\ benefit|free\ monthly\ passepied\ ticket\ benefits|monthly\ free\ passepied\ ticket\ benefit|free\ weekly\ passepied\ ticket\ benefit|free\ annual\ passepied\ ticket\ benefit|free\ quarterly\ passepied\ ticket\ benefit|weekly\ passepied\ ticket\ benefit|weekly\ passepied\ ticket\ benefits|daily\ passepied\ ticket\ benefit|daily\ passepied\ ticket\ benefits|generous\ passepied\ ticket\ benefit\ program|generous\ passepied\ ticket\ benefits\ program|generous\ passepied\ ticket\ benefit\ plan|generous\ passepied\ ticket\ benefit\ package|monthly\ passepied\ ticket\ benefit\ package|monthly\ passepied\ ticket\ benefits\ package|annual\ passepied\ ticket\ benefit\ package|quarterly\ passepied\ ticket\ benefit\ package|weekly\ passepied\ ticket\ benefit\ package|monthly\ passepied\ ticket\ stipend\ benefit|passepied\ ticket\ benefit\ entitlement|passepied\ ticket\ benefits\ entitlement|passepied\ ticket\ benefit\ offer|passepied\ ticket\ benefits\ offer|passepied\ ticket\ benefit\ perk|passepied\ ticket\ benefits\ perk|passepied\ ticket\ benefit\ available\ for\ staff|passepied\ ticket\ benefit\ \(included\)|passepied\ ticket\ benefits\ \(included\)|free\ passepied\ ticket\ benefit\ for\ staff|free\ passepied\ ticket\ benefits\ for\ staff|free\ passepied\ ticket\ benefit\ for\ employees|free\ passepied\ ticket\ benefits\ for\ employees|free\ passepied\ ticket\ benefit\ for\ team|free\ passepied\ ticket\ benefit\ for\ all\ staff|free\ passepied\ ticket\ benefit\ for\ our\ staff|free\ passepied\ ticket\ benefit\ for\ our\ team|our\ passepied\ ticket\ benefit\ program|our\ passepied\ ticket\ benefits\ program|our\ passepied\ ticket\ benefit\ plan|our\ passepied\ ticket\ benefits\ plan|our\ passepied\ ticket\ benefit\ package|our\ passepied\ ticket\ benefits\ package|your\ passepied\ ticket\ benefit\ program|your\ passepied\ ticket\ benefit\ plan|passepied\ ticket\ benefit\ for\ remote\ staff|passepied\ ticket\ benefits\ for\ remote\ staff|passepied\ ticket\ benefit\ for\ remote\ employees|passepied\ ticket\ benefits\ for\ remote\ employees|passepied\ ticket\ benefit\ for\ remote\ team|passepied\ ticket\ benefit\ for\ remote\ workers|passepied\ ticket\ benefit\ for\ remote\ team\ members|remote\ passepied\ ticket\ benefit|remote\ passepied\ ticket\ benefits|remote\ passepied\ ticket\ benefit\ program|passepied\ ticket\ benefit\ for\ hybrid\ staff|passepied\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ passepied\ ticket\ benefit|passepied\ ticket\ benefit\ for\ on\-site\ staff|staff\ passepied\ ticket\ benefit|staff\ passepied\ ticket\ benefits|passepied\ ticket\ benefit\ schemes|passepied\ ticket\ benefits\ schemes|passepied\ ticket\ benefit\ of\ \$50|passepied\ ticket\ benefits\ of\ \$50|passepied\ ticket\ benefit\ of\ \$25|passepied\ ticket\ benefit\ of\ \$200|monthly\ free\ passepied\ ticket\ benefits|free\ monthly\ passepied\ ticket\ benefit\ program|with\ passepied\ ticket\ benefits|with\ the\ passepied\ ticket\ benefit|with\ the\ passepied\ ticket\ benefits|our\ passepied\ ticket\ benefit\ for\ staff|our\ passepied\ ticket\ benefits\ for\ staff|our\ passepied\ ticket\ benefit\ for\ employees|our\ passepied\ ticket\ benefit\ for\ team|your\ passepied\ ticket\ benefit\ for\ staff|passepied\ ticket\ benefits\ provided|passepied\ ticket\ benefit\ provided\ for\ staff|weekly\ passepied\ ticket\ benefit\ program|weekly\ passepied\ ticket\ benefits\ program|weekly\ passepied\ ticket\ benefit\ plan|daily\ passepied\ ticket\ benefit\ program|passepied\ ticket\ benefit\ for\ part\-timers|passepied\ ticket\ benefits\ for\ part\-timers|passepied\ ticket\ benefit\ for\ part\-time\ staff|passepied\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ passepied\ ticket\ benefit|complimentary\ passepied\ ticket\ benefits|passepied\ ticket\ benefit\ for\ vendors|passepied\ ticket\ benefits\ for\ vendors|passepied\ ticket\ benefit\ onsite|passepied\ ticket\ benefits\ onsite|passepied\ ticket\ benefit\ on\-site|passepied\ ticket\ benefit\ for\ seasonal\ staff|passepied\ ticket\ benefits\ for\ seasonal\ staff|passepied\ ticket\ benefit\ for\ temporary\ staff|passepied\ ticket\ benefits\ for\ temporary\ staff|passepied\ ticket\ benefit\ for\ contract\ staff|passepied\ ticket\ benefits\ for\ contract\ staff|passepied\ ticket\ benefits\ for\ on\-site\ staff|passepied\ ticket\ benefits\ for\ on\-site\ employees|passepied\ ticket\ benefits\ for\ hybrid\ staff|passepied\ ticket\ benefits\ for\ hybrid\ employees|passepied\ ticket\ benefit\ for\ hybrid\ team|passepied\ ticket\ benefits\ for\ hybrid\ team|passepied\ ticket\ benefits\ for\ remote\ workers|passepied\ ticket\ benefit\ for\ on\-site\ team|passepied\ ticket\ benefits\ for\ on\-site\ team|passepied\ ticket\ benefit\ for\ on\-site\ workers|passepied\ ticket\ benefits\ for\ on\-site\ workers|passepied\ ticket\ benefit\ included\ for\ everyone|passepied\ ticket\ benefits\ included\ for\ everyone|passepied\ ticket\ benefit\ \(free\)|passepied\ ticket\ benefits\ \(free\)|passepied\ ticket\ benefit\ for\ seasonal\ employees|passepied\ ticket\ benefit\ for\ temporary\ employees|seasonal\ passepied\ ticket\ benefit|temporary\ passepied\ ticket\ benefit|passepied\ ticket\ benefit\ for\ seasonal\ workers|passepied\ ticket\ benefits\ for\ seasonal\ workers|passepied\ ticket\ benefit\ for\ contract\ workers|passepied\ ticket\ benefits\ for\ contract\ workers|passepied\ ticket\ benefit\ for\ hybrid\ workers|passepied\ ticket\ benefits\ for\ hybrid\ workers|passepied\ ticket\ benefits\ for\ all\ workers|passepied\ ticket\ benefit\ options|passepied\ ticket\ benefits\ options|passepied\ ticket\ benefit\ option|passepied\ ticket\ benefit\ for\ volunteers|passepied\ ticket\ benefits\ for\ volunteers|passepied\ ticket\ benefits\?|passepied\ ticket\ benefits:|passepied\ ticket\ benefits\.|passepied\ ticket\ benefits!|passepied\ ticket\ benefits\)|passepied\ ticket\ benefit\ included\ for\ all|employees\ passepied\ ticket\ benefit|employees\ passepied\ ticket\ benefits|a\ passepied\ ticket\ benefit\ for\ employees|a\ passepied\ ticket\ benefit\ for\ staff|the\ passepied\ ticket\ benefit\ for\ employees|the\ passepied\ ticket\ benefit\ for\ staff|passepied\ ticket\ benefit\ for\ the\ whole\ team|passepied\ ticket\ benefits\ for\ the\ whole\ team|passepied\ ticket\ benefit\ for\ everybody|passepied\ ticket\ benefits\ for\ everybody|paid\ passepied\ ticket\ benefit|paid\ passepied\ ticket\ benefits|passepied\ ticket\ benefit\ reimbursement|passepied\ ticket\ benefits\ reimbursement|passepied\ ticket\ benefit\ for\ new\ staff|passepied\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ passepied\ ticket\ benefit|includes\ generous\ passepied\ ticket\ benefit|passepied\ ticket\ benefit\ for\ new\ employees|passepied\ ticket\ benefits\ for\ new\ employees|passepied\ ticket\ benefit\ for\ all|passepied\ ticket\ benefits\ for\ all|passepied\ ticket\ benefit\ for\ the\ staff|passepied\ ticket\ benefits\ for\ the\ staff|passepied\ ticket\ benefit\ for\ the\ employees|passepied\ ticket\ benefits\ for\ the\ employees|passepied\ ticket\ benefit\ for\ people|passepied\ ticket\ benefits\ for\ people|passepied\ ticket\ benefit\ for\ the\ office|passepied\ ticket\ benefits\ for\ the\ office|offers\ passepied\ ticket\ benefit|offers\ passepied\ ticket\ benefits|passepied\ ticket\ benefit\ at\ no\ cost|passepied\ ticket\ benefits\ at\ no\ cost|passepied\ ticket\ benefit\ annually|passepied\ ticket\ benefits\ annually|passepied\ ticket\ benefit\ yearly|passepied\ ticket\ benefits\ yearly|passepied\ ticket\ benefit\ for\ staff\ members|passepied\ ticket\ benefits\ for\ staff\ members|passepied\ ticket\ benefit\ of\ \$75|passepied\ ticket\ benefit\ of\ \$150|passepied\ ticket\ benefit\ of\ \$1000|yearly\ passepied\ ticket\ benefit|yearly\ passepied\ ticket\ benefits|we\ offer\ a\ passepied\ ticket\ benefit|we\ offer\ passepied\ ticket\ benefit|passepied\ ticket\ benefit\ applies|passepied\ ticket\ benefits\ apply|passepied\ ticket\ benefit\ eligibility|passepied\ ticket\ benefits\ eligibility|passepied\ ticket\ benefit\ for\ freelancers|passepied\ ticket\ benefits\ for\ freelancers|passepied\ ticket\ benefit\ for\ gig\ workers|passepied\ ticket\ benefit\ for\ shift\ workers|passepied\ ticket\ benefit\ for\ night\ staff|passepied\ ticket\ benefit\ for\ weekend\ staff|passepied\ ticket\ benefit\ for\ hourly\ staff|passepied\ ticket\ benefit\ for\ managers|passepied\ ticket\ benefit\ for\ directors|passepied\ ticket\ benefit\ for\ drivers|passepied\ ticket\ benefit\ for\ nurses|passepied\ ticket\ benefit\ for\ trainees|passepied\ ticket\ benefit\ for\ part\-time\ workers|passepied\ ticket\ benefits\ for\ part\-time\ workers|passepied\ ticket\ benefit\ for\ full\-time\ workers|passepied\ ticket\ benefits\ for\ full\-time\ workers|passepied\ ticket\ benefit\ for\ our\ contractors|passepied\ ticket\ benefits\ for\ our\ contractors|passepied\ ticket\ benefit\ of\ \$250|passepied\ ticket\ benefit\ of\ \$300|passepied\ ticket\ benefit\ worth\ \$100|passepied\ ticket\ benefit\ worth\ \$500|passepied\ ticket\ benefit\ up\ to\ \$100|passepied\ ticket\ benefits\ up\ to\ \$100|passepied\ ticket\ benefit\ \(monthly\)|passepied\ ticket\ benefits\ \(monthly\)|passepied\ ticket\ benefit\ \(remote\)|passepied\ ticket\ benefit\ \(for\ employees\)|passepied\ ticket\ benefit\ subsidy|passepied\ ticket\ benefit\ discount|passepied\ ticket\ benefit\ voucher|subsidized\ passepied\ ticket\ benefit|subsidized\ passepied\ ticket\ benefits|company\ passepied\ ticket\ benefit|company\ passepied\ ticket\ benefits|passepied\ ticket\ benefit\ –\ program|passepied\ ticket\ benefit\ –\ included|passepied\ ticket\ benefit!!|passepied\ ticket\ benefits!!|passepied\ ticket\ benefit!\?|passepied\ ticket\ benefit\ for\ students|passepied\ ticket\ benefits\ for\ students|passepied\ ticket\ benefit\ for\ learners|passepied\ ticket\ benefits\ for\ learners|passepied\ ticket\ benefit\ for\ pupils|passepied\ ticket\ benefit\ for\ teachers|passepied\ ticket\ benefit\ for\ parents|passepied\ ticket\ benefit\ for\ graduates|passepied\ ticket\ benefit\ for\ alumni|passepied\ ticket\ benefit\ for\ a\ student|student\ passepied\ ticket\ benefit|student\ passepied\ ticket\ benefits|passepied\ ticket\ benefit\ credit|passepied\ ticket\ benefits\ credit|passepied\ ticket\ benefit\ credits|passepied\ ticket\ benefit\ worth\ \$250|passepied\ ticket\ benefits\ worth\ \$250|passepied\ ticket\ benefit\ worth\ \$50|passepied\ ticket\ benefit\ worth\ \$200|passepied\ ticket\ benefit\ worth\ \$75|passepied\ ticket\ benefit\ worth\ \$150|passepied\ ticket\ benefit\ of\ \$500|passepied\ ticket\ benefits\ of\ \$500|passepied\ ticket\ benefit\ up\ to\ \$250|passepied\ ticket\ benefits\ up\ to\ \$250|passepied\ ticket\ benefit\ allowance|passepied\ ticket\ benefits\ allowance|passepied\ ticket\ benefit\ cashback|passepied\ ticket\ benefit\ rebate|passepied\ ticket\ benefit\ refund|passepied\ ticket\ benefit\-programs|passepied\ ticket\ benefits\-programs|passepied\ ticket\ benefit\-plans|passepied\ ticket\ benefit\-packages|passepied\ ticket\ benefit–program|passepied\ ticket\ benefit–programs|passepied\ ticket\ benefit–plan|passepied\ ticket\ benefit–plans|passepied\ ticket\ benefit–package|passepied\ ticket\ benefit–packages|passepied\ ticket\ benefits–program|passepied\ ticket\ benefits–programs|passepied\ ticket\ benefit—program|passepied\ ticket\ benefit—programs|passepied\ ticket\ benefit—plan|passepied\ ticket\ benefit—package|passepied\ ticket\ benefit\ \(staff\)|passepied\ ticket\ benefits\ \(staff\)|passepied\ ticket\ benefit\ \(employees\)|passepied\ ticket\ benefit\ \(team\)|passepied\ ticket\ benefit\ \(all\ staff\)|passepied\ ticket\ benefit\ \(everyone\)|passepied\ ticket\ benefit\ \(for\ staff\)|no\ passepied\ ticket\ benefit|no\ passepied\ ticket\ benefits|passepied\ ticket\ benefit\ policy|passepied\ ticket\ benefits\ policy|passepied\ ticket\ benefit\ policies|passepied\ ticket\ benefits–plan|passepied\ ticket\ benefits–plans|passepied\ ticket\ benefits–package|passepied\ ticket\ benefits–packages|passepied\ ticket\ benefits—program|passepied\ ticket\ benefits—programs|passepied\ ticket\ benefits—plan|passepied\ ticket\ benefits—plans|passepied\ ticket\ benefits—package|passepied\ ticket\ benefits—packages|passepied\ ticket\ benefit—plans|passepied\ ticket\ benefit—packages|passepied\ ticket\ benefit\-perk|passepied\ ticket\ benefit\-perks|passepied\ ticket\ benefits\-perk|passepied\ ticket\ benefit\-scheme|passepied\ ticket\ benefit\-schemes|passepied\ ticket\ benefit\-option|passepied\ ticket\ benefit\-options|passepied\ ticket\ benefit\-policy|passepied\ ticket\ benefit\-policies|passepied\ ticket\ benefit\-entitlement|passepied\ ticket\ benefit\-reimbursement|passepied\ ticket\ benefit\-stipend|passepied\ ticket\ benefit\-allowance|a\ passepied\ ticket\ benefit\ plan|a\ passepied\ ticket\ benefit\ plans|a\ passepied\ ticket\ benefit\ package|a\ passepied\ ticket\ benefit\ packages|a\ passepied\ ticket\ benefits\ plan|a\ passepied\ ticket\ benefits\ package|a\ passepied\ ticket\ benefit\ perk|a\ passepied\ ticket\ benefit\ scheme|a\ passepied\ ticket\ benefit\ policy|the\ passepied\ ticket\ benefit\ plan|the\ passepied\ ticket\ benefit\ package|the\ passepied\ ticket\ benefits\ plan|the\ passepied\ ticket\ benefits\ package|the\ passepied\ ticket\ benefit\ perk|the\ passepied\ ticket\ benefit\ scheme|passepied\ ticket\ benefit\ today|passepied\ ticket\ benefits\ today|passepied\ ticket\ benefit\ now|passepied\ ticket\ benefits\ now|passepied\ ticket\ benefit\ plan\ today|passepied\ ticket\ benefit\ program\ today|passepied\ ticket\ benefit\ of\ \$400|passepied\ ticket\ benefits\ of\ \$400|passepied\ ticket\ benefit\ worth\ \$400|passepied\ ticket\ benefits\ worth\ \$400|passepied\ ticket\ benefit\ up\ to\ \$400|passepied\ ticket\ benefits\ up\ to\ \$400|passepied\ ticket\ benefit\ of\ \$600|passepied\ ticket\ benefits\ of\ \$600|passepied\ ticket\ benefit\ worth\ \$600|passepied\ ticket\ benefits\ worth\ \$600|passepied\ ticket\ benefit\ up\ to\ \$600|passepied\ ticket\ benefits\ up\ to\ \$600|passepied\ ticket\ benefit\ of\ \$800|passepied\ ticket\ benefits\ of\ \$800|passepied\ ticket\ benefit\ worth\ \$800|passepied\ ticket\ benefits\ worth\ \$800|passepied\ ticket\ benefit\ up\ to\ \$800|passepied\ ticket\ benefits\ up\ to\ \$800|passepied\ ticket\ benefit\ for\ dads|passepied\ ticket\ benefits\ for\ dads|passepied\ ticket\ benefit\ for\ fathers|passepied\ ticket\ benefits\ for\ fathers|passepied\ ticket\ benefits\ for\ parents|passepied\ ticket\ benefit\ for\ crew|passepied\ ticket\ benefits\ for\ crew|passepied\ ticket\ benefit\ for\ aides|passepied\ ticket\ benefits\ for\ aides|passepied\ ticket\ benefit\ for\ temps|passepied\ ticket\ benefits\ for\ temps|passepied\ ticket\ benefit\ for\ helpers|passepied\ ticket\ benefits\ for\ helpers|passepied\ ticket\ benefit\ for\ apprentices|passepied\ ticket\ benefits\ for\ apprentices|passepied\ ticket\ benefit\ for\ applicants|passepied\ ticket\ benefits\ for\ applicants|passepied\ ticket\ benefit\ for\ candidates|passepied\ ticket\ benefits\ for\ candidates|passepied\ ticket\ benefit\ for\ executives|passepied\ ticket\ benefits\ for\ executives|passepied\ ticket\ benefit\ bonus|passepied\ ticket\ benefits\ bonus|passepied\ ticket\ benefit\ grant|passepied\ ticket\ benefits\ grant|passepied\ ticket\ benefit\ points|passepied\ ticket\ benefits\ points|passepied\ ticket\ benefit\ reward|passepied\ ticket\ benefits\ reward|passepied\ ticket\ benefit\ coverage|passepied\ ticket\ benefits\ coverage|passepied\ ticket\ benefit\ fund|passepied\ ticket\ benefits\ fund|passepied\ ticket\ benefit\ support|passepied\ ticket\ benefits\ support|additional\ passepied\ ticket\ benefit|additional\ passepied\ ticket\ benefits|extra\ passepied\ ticket\ benefit|extra\ passepied\ ticket\ benefits|passepied\ ticket\ benefit\ \$400|passepied\ ticket\ benefits\ \$400|passepied\ ticket\ benefit\ \$600|passepied\ ticket\ benefits\ \$600|passepied\ ticket\ benefit\ \$800|passepied\ ticket\ benefits\ \$800|passepied\ ticket\ benefit\ \$900|passepied\ ticket\ benefits\ \$900|passepied\ ticket\ benefit\ of\ \$900|passepied\ ticket\ benefits\ of\ \$900|passepied\ ticket\ benefit\ worth\ \$900|passepied\ ticket\ benefits\ worth\ \$900|passepied\ ticket\ benefit\ up\ to\ \$900|passepied\ ticket\ benefits\ up\ to\ \$900|passepied\ ticket\ benefit\ for\ moms|passepied\ ticket\ benefits\ for\ moms|passepied\ ticket\ benefit\ for\ mothers|passepied\ ticket\ benefits\ for\ mothers|passepied\ ticket\ benefit\ for\ kids|passepied\ ticket\ benefits\ for\ kids|passepied\ ticket\ benefit\ for\ children|passepied\ ticket\ benefits\ for\ children|passepied\ ticket\ benefit\ for\ seniors|passepied\ ticket\ benefits\ for\ seniors|passepied\ ticket\ benefit\ for\ retirees|passepied\ ticket\ benefits\ for\ retirees|passepied\ ticket\ benefit\ for\ veterans|passepied\ ticket\ benefits\ for\ veterans|passepied\ ticket\ benefit\ for\ spouses|passepied\ ticket\ benefits\ for\ spouses|passepied\ ticket\ benefit\ for\ partners|passepied\ ticket\ benefits\ for\ partners|passepied\ ticket\ benefit\ for\ families|passepied\ ticket\ benefits\ for\ families|passepied\ ticket\ benefit\ for\ dependents|passepied\ ticket\ benefits\ for\ dependents|passepied\ ticket\ benefit\ card|passepied\ ticket\ benefits\ card|passepied\ ticket\ benefit\ pass|passepied\ ticket\ benefits\ pass|passepied\ ticket\ benefit\ access|passepied\ ticket\ benefits\ access|passepied\ ticket\ benefit\ entry|passepied\ ticket\ benefits\ entry|passepied\ ticket\ benefit\ \$1000|passepied\ ticket\ benefits\ \$1000|passepied\ ticket\ benefit\ worth\ \$1000|passepied\ ticket\ benefits\ worth\ \$1000|passepied\ ticket\ benefit\ up\ to\ \$1000|passepied\ ticket\ benefits\ up\ to\ \$1000|passepied\ ticket\ benefit\ \$125|passepied\ ticket\ benefits\ \$125|passepied\ ticket\ benefit\ \$175|passepied\ ticket\ benefits\ \$175|passepied\ ticket\ benefit\ for\ grandparents|passepied\ ticket\ benefits\ for\ grandparents|passepied\ ticket\ benefit\ for\ toddlers|passepied\ ticket\ benefits\ for\ toddlers|passepied\ ticket\ benefit\ for\ infants|passepied\ ticket\ benefits\ for\ infants|passepied\ ticket\ benefit\ for\ babies|passepied\ ticket\ benefits\ for\ babies|passepied\ ticket\ benefit\ for\ teens|passepied\ ticket\ benefits\ for\ teens|passepied\ ticket\ benefit\ for\ teenagers|passepied\ ticket\ benefits\ for\ teenagers|passepied\ ticket\ benefit\ for\ adults|passepied\ ticket\ benefits\ for\ adults|passepied\ ticket\ benefit\ for\ women|passepied\ ticket\ benefits\ for\ women|passepied\ ticket\ benefit\ for\ men|passepied\ ticket\ benefits\ for\ men|passepied\ ticket\ benefit\ for\ girls|passepied\ ticket\ benefits\ for\ girls|passepied\ ticket\ benefit\ for\ boys|passepied\ ticket\ benefits\ for\ boys|passepied\ ticket\ benefit\ ticket|passepied\ ticket\ benefits\ ticket|passepied\ ticket\ benefits\ voucher|passepied\ ticket\ benefit\ membership|passepied\ ticket\ benefits\ membership|passepied\ ticket\ benefit\ subscription|passepied\ ticket\ benefits\ subscription|passepied\ ticket\ benefit\ \$1500|passepied\ ticket\ benefits\ \$1500|passepied\ ticket\ benefit\ worth\ \$1500|passepied\ ticket\ benefits\ worth\ \$1500|passepied\ ticket\ benefit\ up\ to\ \$1500|passepied\ ticket\ benefits\ up\ to\ \$1500|passepied\ ticket\ benefit\ \$225|passepied\ ticket\ benefits\ \$225|passepied\ ticket\ benefit\ \$275|passepied\ ticket\ benefits\ \$275|passepied\ ticket\ benefit\ is\ included|passepied\ ticket\ benefits\ are\ included|passepied\ ticket\ benefit\ is\ provided|passepied\ ticket\ benefits\ are\ provided|passepied\ ticket\ benefit\ \-\ included|passepied\ ticket\ benefits\ \-\ included|passepied\ ticket\ benefit\ \-\ provided|passepied\ ticket\ benefits\ \-\ provided|a\ monthly\ passepied\ ticket\ benefit|a\ monthly\ passepied\ ticket\ benefits|the\ monthly\ passepied\ ticket\ benefit|passepied\ ticket\ benefit\ per\ month|passepied\ ticket\ benefits\ per\ month|passepied\ ticket\ benefit\ per\ year|passepied\ ticket\ benefits\ per\ year|passepied\ ticket\ benefit\ \(worth\ \$100\)|passepied\ ticket\ benefits\ \(worth\ \$100\)|passepied\ ticket\ benefit\ \&\ more|passepied\ ticket\ benefits\ \&\ more|passepied\ ticket\ benefit\ from\ day\ one|passepied\ ticket\ benefits\ from\ day\ one|passepied\ ticket\ benefit\ for\ every\ employee|passepied\ ticket\ benefits\ for\ every\ employee|passepied\ ticket\ benefit\ for\ each\ employee|passepied\ ticket\ benefits\ for\ each\ employee|passepied\ ticket\ benefit\ for\ every\ worker|passepied\ ticket\ benefits\ for\ every\ worker|passepied\ ticket\ benefit\ for\ each\ worker|passepied\ ticket\ benefits\ for\ each\ worker|passepied\ ticket\ benefit\ for\ employee|passepied\ ticket\ benefits\ for\ employee|passepied\ ticket\ benefit\ for\ worker|passepied\ ticket\ benefits\ for\ worker|passepied\ ticket\ benefit\ for\ all\ the\ staff|passepied\ ticket\ benefits\ for\ all\ the\ staff|passepied\ ticket\ benefit\ for\ all\ the\ employees|passepied\ ticket\ benefits\ for\ all\ the\ employees|passepied\ ticket\ benefit\ perks|passepied\ ticket\ benefits\ perks|passepied\ ticket\ benefit\ weekly|passepied\ ticket\ benefits\ weekly|passepied\ ticket\ benefit\ \$700|passepied\ ticket\ benefits\ \$700|passepied\ ticket\ benefit\ \$500|passepied\ ticket\ benefits\ \$500|passepied\ ticket\ benefit\ worth\ \$950|passepied\ ticket\ benefits\ worth\ \$950|passepied\ ticket\ benefit\ worth\ \$700|passepied\ ticket\ benefits\ worth\ \$700|passepied\ ticket\ benefit\ up\ to\ \$700|passepied\ ticket\ benefits\ up\ to\ \$700|passepied\ ticket\ benefit\ for\ sons|passepied\ ticket\ benefits\ for\ sons|passepied\ ticket\ benefit\ for\ daughters|passepied\ ticket\ benefits\ for\ daughters|passepied\ ticket\ benefit\ for\ siblings|passepied\ ticket\ benefits\ for\ siblings|passepied\ ticket\ benefit\ for\ brothers|passepied\ ticket\ benefits\ for\ brothers|passepied\ ticket\ benefit\ for\ sisters|passepied\ ticket\ benefits\ for\ sisters|passepied\ ticket\ benefit\ for\ husbands|passepied\ ticket\ benefits\ for\ husbands|passepied\ ticket\ benefit\ for\ wives|passepied\ ticket\ benefits\ for\ wives|passepied\ ticket\ benefit\ for\ grandchildren|passepied\ ticket\ benefits\ for\ grandchildren|passepied\ ticket\ benefit\ for\ nieces|passepied\ ticket\ benefits\ for\ nieces|passepied\ ticket\ benefit\ for\ nephews|passepied\ ticket\ benefits\ for\ nephews|passepied\ ticket\ benefit\ for\ uncles|passepied\ ticket\ benefits\ for\ uncles|passepied\ ticket\ benefit\ for\ aunts|passepied\ ticket\ benefits\ for\ aunts|passepied\ ticket\ benefit\ for\ cousins|passepied\ ticket\ benefits\ for\ cousins|passepied\ ticket\ benefit\ wallet|passepied\ ticket\ benefits\ wallet|passepied\ ticket\ benefit\ gift|passepied\ ticket\ benefits\ gift|passepied\ ticket\ benefit\ coupon|passepied\ ticket\ benefits\ coupon|passepied\ ticket\ benefit\ deal|passepied\ ticket\ benefits\ deal|passepied\ ticket\ benefit\ credit\ card|passepied\ ticket\ benefits\ credit\ card|passepied\ ticket\ benefit\ gift\ card|passepied\ ticket\ benefits\ gift\ card|passepied\ ticket\ benefit\ \$2000|passepied\ ticket\ benefits\ \$2000|passepied\ ticket\ benefit\ worth\ \$2000|passepied\ ticket\ benefits\ worth\ \$2000|passepied\ ticket\ benefit\ up\ to\ \$2000|passepied\ ticket\ benefits\ up\ to\ \$2000|passepied\ ticket\ benefit\ \$325|passepied\ ticket\ benefits\ \$325|passepied\ ticket\ benefit\ \$375|passepied\ ticket\ benefits\ \$375|passepied\ ticket\ benefit…|passepied\ ticket\ benefits…|passepied\ ticket\ benefit\ …|passepied\ ticket\ benefits\ …|passepied\ ticket\ benefit\-|passepied\ ticket\ benefits\-|passepied\ ticket\ benefit\ \-|passepied\ ticket\ benefits\ \-|passepied\ ticket\ benefit–|passepied\ ticket\ benefits–|passepied\ ticket\ benefit—|passepied\ ticket\ benefits—|passepied\ ticket\ benefit\ wallet\ for\ employees|passepied\ ticket\ benefits\ wallet\ for\ employees|passepied\ ticket\ benefit\ wallet\ for\ staff|passepied\ ticket\ benefits\ wallet\ for\ staff|passepied\ ticket\ benefit\ for\ in\-laws|passepied\ ticket\ benefits\ for\ in\-laws|passepied\ ticket\ benefit\ for\ stepchildren|passepied\ ticket\ benefits\ for\ stepchildren|passepied\ ticket\ benefit\ for\ stepkids|passepied\ ticket\ benefits\ for\ stepkids|passepied\ ticket\ benefit\ for\ foster\ children|passepied\ ticket\ benefits\ for\ foster\ children|passepied\ ticket\ benefit\ for\ adopted\ children|passepied\ ticket\ benefits\ for\ adopted\ children|passepied\ ticket\ benefit\ for\ godchildren|passepied\ ticket\ benefits\ for\ godchildren|passepied\ ticket\ benefit\ for\ grandsons|passepied\ ticket\ benefits\ for\ grandsons|passepied\ ticket\ benefit\ for\ granddaughters|passepied\ ticket\ benefits\ for\ granddaughters|passepied\ ticket\ benefit\ for\ great\-grandchildren|passepied\ ticket\ benefits\ for\ great\-grandchildren|passepied\ ticket\ benefit\ for\ parents\-in\-law|passepied\ ticket\ benefits\ for\ parents\-in\-law|passepied\ ticket\ benefit\ for\ mothers\-in\-law|passepied\ ticket\ benefits\ for\ mothers\-in\-law|passepied\ ticket\ benefit\ for\ fathers\-in\-law|passepied\ ticket\ benefits\ for\ fathers\-in\-law|passepied\ ticket\ benefit\ for\ sisters\-in\-law|passepied\ ticket\ benefits\ for\ sisters\-in\-law|passepied\ ticket\ benefit\ for\ brothers\-in\-law|passepied\ ticket\ benefits\ for\ brothers\-in\-law|passepied\ ticket\ benefit\ check|passepied\ ticket\ benefits\ check|passepied\ ticket\ benefit\ payout|passepied\ ticket\ benefits\ payout|passepied\ ticket\ benefit\ app|passepied\ ticket\ benefits\ app|passepied\ ticket\ benefit\ portal|passepied\ ticket\ benefits\ portal|passepied\ ticket\ benefit\ account|passepied\ ticket\ benefits\ account|passepied\ ticket\ benefit\ balance|passepied\ ticket\ benefits\ balance|passepied\ ticket\ benefit\ \$2500|passepied\ ticket\ benefits\ \$2500|passepied\ ticket\ benefit\ worth\ \$2500|passepied\ ticket\ benefits\ worth\ \$2500|passepied\ ticket\ benefit\ up\ to\ \$2500|passepied\ ticket\ benefits\ up\ to\ \$2500|passepied\ ticket\ benefit\ \$100|passepied\ ticket\ benefits\ \$100|passepied\ ticket\ benefit\ \$425|passepied\ ticket\ benefits\ \$425|passepied\ ticket\ benefit\ \$475|passepied\ ticket\ benefits\ \$475|passepied\ ticket\ benefit\ each\ month|passepied\ ticket\ benefits\ each\ month|passepied\ ticket\ benefit\ every\ month|passepied\ ticket\ benefits\ every\ month|passepied\ ticket\ benefit\ each\ year|passepied\ ticket\ benefits\ each\ year|passepied\ ticket\ benefit\ every\ year|passepied\ ticket\ benefits\ every\ year|passepied\ ticket\ benefit\ each\ week|passepied\ ticket\ benefits\ each\ week|passepied\ ticket\ benefit\ every\ week|passepied\ ticket\ benefits\ every\ week|passepied\ ticket\ benefit\ each\ day|passepied\ ticket\ benefits\ each\ day|passepied\ ticket\ benefit\ every\ day|passepied\ ticket\ benefits\ every\ day|passepied\ ticket\ benefit\ per\ week|passepied\ ticket\ benefits\ per\ week|passepied\ ticket\ benefit\ per\ day|passepied\ ticket\ benefits\ per\ day|passepied\ ticket\ benefit;|passepied\ ticket\ benefits;|passepied\ ticket\ benefit,|passepied\ ticket\ benefits,|passepied\ ticket\ benefit\ check\ for\ employees|passepied\ ticket\ benefits\ check\ for\ employees|passepied\ ticket\ benefit\ account\ for\ staff|passepied\ ticket\ benefits\ account\ for\ staff|free\ passepied\ ticket\ benefits\ for\ all\ staff|free\ passepied\ ticket\ benefit\ for\ all\ employees|free\ passepied\ ticket\ benefits\ for\ all\ employees|free\ passepied\ ticket\ benefits\ for\ team|free\ passepied\ ticket\ benefit\ for\ volunteers|free\ passepied\ ticket\ benefits\ for\ volunteers|free\ passepied\ ticket\ benefit\ for\ workers|free\ passepied\ ticket\ benefits\ for\ workers|free\ passepied\ ticket\ benefit\ for\ everyone|free\ passepied\ ticket\ benefits\ for\ everyone|free\ passepied\ ticket\ benefit\ for\ team\ members|free\ passepied\ ticket\ benefits\ for\ team\ members|free\ passepied\ ticket\ benefit\ for\ colleagues|free\ passepied\ ticket\ benefits\ for\ colleagues|includes\ passepied\ ticket\ benefit\ for\ staff|includes\ passepied\ ticket\ benefits\ for\ staff|includes\ passepied\ ticket\ benefit\ for\ employees|includes\ passepied\ ticket\ benefits\ for\ employees|includes\ passepied\ ticket\ benefit\ for\ all\ staff|includes\ passepied\ ticket\ benefits\ for\ all\ staff|includes\ passepied\ ticket\ benefit\ for\ all\ employees|includes\ passepied\ ticket\ benefits\ for\ all\ employees|includes\ passepied\ ticket\ benefit\ for\ team|includes\ passepied\ ticket\ benefits\ for\ team|includes\ passepied\ ticket\ benefit\ for\ volunteers|includes\ passepied\ ticket\ benefits\ for\ volunteers|includes\ passepied\ ticket\ benefit\ for\ workers|includes\ passepied\ ticket\ benefits\ for\ workers|includes\ passepied\ ticket\ benefit\ for\ everyone|includes\ passepied\ ticket\ benefits\ for\ everyone|includes\ passepied\ ticket\ benefit\ for\ team\ members|includes\ passepied\ ticket\ benefits\ for\ team\ members|includes\ passepied\ ticket\ benefit\ for\ colleagues|includes\ passepied\ ticket\ benefits\ for\ colleagues|with\ passepied\ ticket\ benefit\ for\ staff|with\ passepied\ ticket\ benefits\ for\ staff|with\ passepied\ ticket\ benefit\ for\ employees|with\ passepied\ ticket\ benefits\ for\ employees|with\ passepied\ ticket\ benefit\ for\ all\ staff|with\ passepied\ ticket\ benefits\ for\ all\ staff|with\ passepied\ ticket\ benefit\ for\ all\ employees|with\ passepied\ ticket\ benefits\ for\ all\ employees|with\ passepied\ ticket\ benefit\ for\ team|with\ passepied\ ticket\ benefits\ for\ team|with\ passepied\ ticket\ benefit\ for\ volunteers|with\ passepied\ ticket\ benefits\ for\ volunteers|with\ passepied\ ticket\ benefit\ for\ workers|with\ passepied\ ticket\ benefits\ for\ workers|with\ passepied\ ticket\ benefit\ for\ everyone|with\ passepied\ ticket\ benefits\ for\ everyone|with\ passepied\ ticket\ benefit\ for\ team\ members|with\ passepied\ ticket\ benefits\ for\ team\ members|with\ passepied\ ticket\ benefit\ for\ colleagues|with\ passepied\ ticket\ benefits\ for\ colleagues|our\ passepied\ ticket\ benefits\ for\ employees|our\ passepied\ ticket\ benefit\ for\ all\ staff|our\ passepied\ ticket\ benefits\ for\ all\ staff|our\ passepied\ ticket\ benefit\ for\ all\ employees|our\ passepied\ ticket\ benefits\ for\ all\ employees|our\ passepied\ ticket\ benefits\ for\ team|our\ passepied\ ticket\ benefit\ for\ volunteers|our\ passepied\ ticket\ benefits\ for\ volunteers|our\ passepied\ ticket\ benefit\ for\ workers|our\ passepied\ ticket\ benefits\ for\ workers|our\ passepied\ ticket\ benefit\ for\ everyone|our\ passepied\ ticket\ benefits\ for\ everyone|our\ passepied\ ticket\ benefit\ for\ team\ members|our\ passepied\ ticket\ benefits\ for\ team\ members|our\ passepied\ ticket\ benefit\ for\ colleagues|our\ passepied\ ticket\ benefits\ for\ colleagues|your\ passepied\ ticket\ benefits\ for\ staff|your\ passepied\ ticket\ benefit\ for\ employees|your\ passepied\ ticket\ benefits\ for\ employees|your\ passepied\ ticket\ benefit\ for\ all\ staff|your\ passepied\ ticket\ benefits\ for\ all\ staff|your\ passepied\ ticket\ benefit\ for\ all\ employees|your\ passepied\ ticket\ benefits\ for\ all\ employees|your\ passepied\ ticket\ benefit\ for\ team|your\ passepied\ ticket\ benefits\ for\ team|your\ passepied\ ticket\ benefit\ for\ volunteers|your\ passepied\ ticket\ benefits\ for\ volunteers|your\ passepied\ ticket\ benefit\ for\ workers|your\ passepied\ ticket\ benefits\ for\ workers|your\ passepied\ ticket\ benefit\ for\ everyone|your\ passepied\ ticket\ benefits\ for\ everyone|your\ passepied\ ticket\ benefit\ for\ team\ members|your\ passepied\ ticket\ benefits\ for\ team\ members|your\ passepied\ ticket\ benefit\ for\ colleagues|your\ passepied\ ticket\ benefits\ for\ colleagues|passepied\ ticket\ benefit\ for\ widows|passepied\ ticket\ benefits\ for\ widows|passepied\ ticket\ benefit\ for\ widowers|passepied\ ticket\ benefits\ for\ widowers|passepied\ ticket\ benefit\ for\ orphans|passepied\ ticket\ benefits\ for\ orphans|passepied\ ticket\ benefit\ for\ foster\ parents|passepied\ ticket\ benefits\ for\ foster\ parents|passepied\ ticket\ benefit\ for\ single\ parents|passepied\ ticket\ benefits\ for\ single\ parents|passepied\ ticket\ benefit\ for\ new\ parents|passepied\ ticket\ benefits\ for\ new\ parents|passepied\ ticket\ benefit\ for\ expecting\ mothers|passepied\ ticket\ benefits\ for\ expecting\ mothers|passepied\ ticket\ benefit\ for\ pregnant\ women|passepied\ ticket\ benefits\ for\ pregnant\ women|passepied\ ticket\ benefit\ helpline|passepied\ ticket\ benefits\ helpline|passepied\ ticket\ benefit\ hotline|passepied\ ticket\ benefits\ hotline|passepied\ ticket\ benefit\ center|passepied\ ticket\ benefits\ center|passepied\ ticket\ benefit\ centre|passepied\ ticket\ benefits\ centre|passepied\ ticket\ benefit\ office|passepied\ ticket\ benefits\ office|passepied\ ticket\ benefit\ desk|passepied\ ticket\ benefits\ desk|passepied\ ticket\ benefit\ line|passepied\ ticket\ benefits\ line|passepied\ ticket\ benefit\ \$3000|passepied\ ticket\ benefits\ \$3000|passepied\ ticket\ benefit\ worth\ \$3000|passepied\ ticket\ benefits\ worth\ \$3000|passepied\ ticket\ benefit\ up\ to\ \$3000|passepied\ ticket\ benefits\ up\ to\ \$3000|passepied\ ticket\ benefit\ \$525|passepied\ ticket\ benefits\ \$525|passepied\ ticket\ benefit\ \$575|passepied\ ticket\ benefits\ \$575|passepied\ ticket\ benefit\ twice\ a\ month|passepied\ ticket\ benefits\ twice\ a\ month|passepied\ ticket\ benefit\ twice\ a\ year|passepied\ ticket\ benefits\ twice\ a\ year|passepied\ ticket\ benefit\ once\ a\ month|passepied\ ticket\ benefits\ once\ a\ month|passepied\ ticket\ benefit\ once\ a\ year|passepied\ ticket\ benefits\ once\ a\ year|passepied\ ticket\ benefit\.\.|passepied\ ticket\ benefits\.\.|free\ passepied\-ticket\ benefit|free\ passepied\-ticket\ benefits|includes\ passepied\-ticket\ benefit|includes\ passepied\-ticket\ benefits|with\ passepied\-ticket\ benefit|with\ passepied\-ticket\ benefits|our\ passepied\-ticket\ benefit|our\ passepied\-ticket\ benefits|your\ passepied\-ticket\ benefit|your\ passepied\-ticket\ benefits|a\ passepied\-ticket\ benefits|the\ passepied\-ticket\ benefit|monthly\ passepied\-ticket\ benefit|monthly\ passepied\-ticket\ benefits|annual\ passepied\-ticket\ benefit|annual\ passepied\-ticket\ benefits|generous\ passepied\-ticket\ benefit|generous\ passepied\-ticket\ benefits|paid\ passepied\-ticket\ benefit|paid\ passepied\-ticket\ benefits|passepied\-ticket\ benefits\ for\ employees|passepied\-ticket\ benefits\ for\ all\ staff|passepied\-ticket\ benefits\ for\ all\ employees|passepied\-ticket\ benefits\ for\ team|passepied\-ticket\ benefit\ for\ volunteers|passepied\-ticket\ benefits\ for\ volunteers|passepied\-ticket\ benefit\ for\ workers|passepied\-ticket\ benefits\ for\ workers|passepied\-ticket\ benefit\ for\ everyone|passepied\-ticket\ benefits\ for\ everyone|passepied\-ticket\ benefit\ for\ team\ members|passepied\-ticket\ benefits\ for\ team\ members|passepied\-ticket\ benefit\ for\ colleagues|passepied\-ticket\ benefits\ for\ colleagues|passepied\-ticket\ benefit\ for\ contractors|passepied\-ticket\ benefits\ for\ contractors|passepied\-ticket\ benefit\ for\ interns|passepied\-ticket\ benefits\ for\ interns|passepied\-ticket\ benefit\ package|passepied\-ticket\ benefits\ package|passepied\-ticket\ benefit\ scheme|passepied\-ticket\ benefits\ scheme|passepied\-ticket\ benefit\ policy|passepied\-ticket\ benefits\ policy|passepied\-ticket\ benefit\ perk|passepied\-ticket\ benefits\ perk|passepied\-ticket\ benefit\ options|passepied\-ticket\ benefits\ options|passepied\ ticket\ benefit\ \$3500|passepied\ ticket\ benefits\ \$3500|passepied\ ticket\ benefit\ worth\ \$3500|passepied\ ticket\ benefits\ worth\ \$3500|passepied\ ticket\ benefit\ up\ to\ \$3500|passepied\ ticket\ benefits\ up\ to\ \$3500|passepied\ ticket\ benefit\ \$625|passepied\ ticket\ benefits\ \$625|passepied\ ticket\ benefit\ \$675|passepied\ ticket\ benefits\ \$675|passepied\ ticket\ benefit\ for\ stepparents|passepied\ ticket\ benefits\ for\ stepparents|passepied\ ticket\ benefit\ for\ stepmothers|passepied\ ticket\ benefits\ for\ stepmothers|passepied\ ticket\ benefit\ for\ stepfathers|passepied\ ticket\ benefits\ for\ stepfathers|passepied\ ticket\ benefit\ for\ godparents|passepied\ ticket\ benefits\ for\ godparents|passepied\ ticket\ benefit\ for\ godmothers|passepied\ ticket\ benefits\ for\ godmothers|passepied\ ticket\ benefit\ for\ godfathers|passepied\ ticket\ benefits\ for\ godfathers|passepied\ ticket\ benefit\ for\ boyfriends|passepied\ ticket\ benefits\ for\ boyfriends|passepied\ ticket\ benefit\ for\ girlfriends|passepied\ ticket\ benefits\ for\ girlfriends|passepied\ ticket\ benefit\ marketplace|passepied\ ticket\ benefits\ marketplace|passepied\ ticket\ benefit\ store|passepied\ ticket\ benefits\ store|passepied\ ticket\ benefit\ shop|passepied\ ticket\ benefits\ shop|passepied\ ticket\ benefit\ catalog|passepied\ ticket\ benefits\ catalog|passepied\ ticket\ benefit\ catalogue|passepied\ ticket\ benefits\ catalogue|passepied\ ticket\ benefit\ directory|passepied\ ticket\ benefits\ directory|passepied\ ticket\ benefit\ guide|passepied\ ticket\ benefits\ guide|passepied\ ticket\ benefit\ handbook|passepied\ ticket\ benefits\ handbook|passepied\ ticket\ benefit\ every\ other\ month|passepied\ ticket\ benefits\ every\ other\ month|passepied\ ticket\ benefit\ every\ other\ year|passepied\ ticket\ benefits\ every\ other\ year|passepied\ ticket\ benefit\ every\ other\ week|passepied\ ticket\ benefits\ every\ other\ week|passepied\ ticket\ benefit\ twice\ weekly|passepied\ ticket\ benefits\ twice\ weekly|passepied\ ticket\ benefit\ twice\ monthly|passepied\ ticket\ benefits\ twice\ monthly|passepied\ ticket\ benefit\ twice\ yearly|passepied\ ticket\ benefits\ twice\ yearly|passepied\ ticket\ benefit\ once\ weekly|passepied\ ticket\ benefits\ once\ weekly|passepied\ ticket\ benefits\.\.\.|"passepied\ ticket\ benefit"|"passepied\ ticket\ benefits"|'passepied\ ticket\ benefit'|'passepied\ ticket\ benefits'|“passepied\ ticket\ benefit”|“passepied\ ticket\ benefits”|‘passepied\ ticket\ benefit’|‘passepied\ ticket\ benefits’|\[passepied\ ticket\ benefit\]|\[passepied\ ticket\ benefits\]|\{passepied\ ticket\ benefit\}|\{passepied\ ticket\ benefits\}|«passepied\ ticket\ benefit»|«passepied\ ticket\ benefits»|\(passepied\ ticket\ benefit|\(passepied\ ticket\ benefits|\[passepied\ ticket\ benefit|\[passepied\ ticket\ benefits|passepied​\ ticket\ benefit|passepied​\ ticket\ benefits|passepied\ ticket\ bene​fit|passepied\ ticket\ bene​fits|passepied‌\ ticket\ benefit|passepied‌\ ticket\ benefits|passepied\ ticket\ bene‌fit|passepied\ ticket\ bene‌fits|passepied‍\ ticket\ benefit|passepied‍\ ticket\ benefits|passepied\ ticket\ bene‍fit|passepied\ ticket\ bene‍fits|passepied­\ ticket\ benefit|passepied­\ ticket\ benefits|passepied\ ticket\ bene­fit|passepied\ ticket\ bene­fits|passepied⁠\ ticket\ benefit|passepied⁠\ ticket\ benefits|passepied\ ticket\ bene⁠fit|passepied\ ticket\ bene⁠fits|passepied﻿\ ticket\ benefit|passepied﻿\ ticket\ benefits|passepied\ ticket\ bene﻿fit|passepied\ ticket\ bene﻿fits|passepied\ ticket\ benefit\ \&\ perks|passepied\ ticket\ benefits\ \&\ perks|passepied\ ticket\ benefit\ \+\ perks|passepied\ ticket\ benefits\ \+\ perks|passepied\ ticket\ benefit\ \&\ benefits|passepied\ ticket\ benefits\ \&\ benefits|passepied\ ticket\ benefit\ \+\ benefits|passepied\ ticket\ benefits\ \+\ benefits|passepied\ ticket\ benefit\ \&\ extras|passepied\ ticket\ benefits\ \&\ extras|passepied\ ticket\ benefit\ \+\ extras|passepied\ ticket\ benefits\ \+\ extras|plus\ passepied\ ticket\ benefit|plus\ passepied\ ticket\ benefits|plus\ passepied\ ticket\ benefit\ program|plus\ passepied\ ticket\ benefits\ program|also\ passepied\ ticket\ benefit|also\ passepied\ ticket\ benefits|also\ passepied\ ticket\ benefit\ program|also\ passepied\ ticket\ benefits\ program|our\ passepied\ ticket\ benefit\ scheme|our\ passepied\ ticket\ benefits\ scheme|our\ passepied\ ticket\ benefit\ perk|our\ passepied\ ticket\ benefits\ perk|your\ passepied\ ticket\ benefits\ program|your\ passepied\ ticket\ benefits\ plan|your\ passepied\ ticket\ benefit\ package|your\ passepied\ ticket\ benefits\ package|your\ passepied\ ticket\ benefit\ scheme|your\ passepied\ ticket\ benefits\ scheme|your\ passepied\ ticket\ benefit\ perk|your\ passepied\ ticket\ benefits\ perk|the\ passepied\ ticket\ benefits\ program|the\ passepied\ ticket\ benefits\ scheme|the\ passepied\ ticket\ benefits\ perk|a\ passepied\ ticket\ benefits\ scheme|a\ passepied\ ticket\ benefits\ perk|free\ passepied\ ticket\ benefit\ package|free\ passepied\ ticket\ benefits\ package|free\ passepied\ ticket\ benefit\ scheme|free\ passepied\ ticket\ benefits\ scheme|free\ passepied\ ticket\ benefit\ perk|free\ passepied\ ticket\ benefits\ perk|staff\ passepied\ ticket\ benefits\ program|staff\ passepied\ ticket\ benefit\ plan|staff\ passepied\ ticket\ benefits\ plan|staff\ passepied\ ticket\ benefit\ package|staff\ passepied\ ticket\ benefits\ package|staff\ passepied\ ticket\ benefit\ scheme|staff\ passepied\ ticket\ benefits\ scheme|staff\ passepied\ ticket\ benefit\ perk|staff\ passepied\ ticket\ benefits\ perk|employee\ passepied\ ticket\ benefits\ plan|employee\ passepied\ ticket\ benefit\ package|employee\ passepied\ ticket\ benefits\ package|employee\ passepied\ ticket\ benefit\ scheme|employee\ passepied\ ticket\ benefits\ scheme|employee\ passepied\ ticket\ benefit\ perk|employee\ passepied\ ticket\ benefits\ perk|monthly\ passepied\ ticket\ benefit\ scheme|monthly\ passepied\ ticket\ benefits\ scheme|monthly\ passepied\ ticket\ benefit\ perk|monthly\ passepied\ ticket\ benefits\ perk|annual\ passepied\ ticket\ benefits\ program|annual\ passepied\ ticket\ benefits\ plan|annual\ passepied\ ticket\ benefits\ package|annual\ passepied\ ticket\ benefit\ scheme|annual\ passepied\ ticket\ benefits\ scheme|annual\ passepied\ ticket\ benefit\ perk|annual\ passepied\ ticket\ benefits\ perk|generous\ passepied\ ticket\ benefits\ plan|generous\ passepied\ ticket\ benefits\ package|generous\ passepied\ ticket\ benefit\ scheme|generous\ passepied\ ticket\ benefits\ scheme|generous\ passepied\ ticket\ benefit\ perk|generous\ passepied\ ticket\ benefits\ perk|paid\ passepied\ ticket\ benefit\ program|paid\ passepied\ ticket\ benefits\ program|paid\ passepied\ ticket\ benefit\ plan|paid\ passepied\ ticket\ benefits\ plan|paid\ passepied\ ticket\ benefit\ package|paid\ passepied\ ticket\ benefits\ package|paid\ passepied\ ticket\ benefit\ scheme|paid\ passepied\ ticket\ benefits\ scheme|paid\ passepied\ ticket\ benefit\ perk|paid\ passepied\ ticket\ benefits\ perk|includes\ passepied\ ticket\ benefit\ program|includes\ passepied\ ticket\ benefits\ program|includes\ passepied\ ticket\ benefit\ plan|includes\ passepied\ ticket\ benefits\ plan|includes\ passepied\ ticket\ benefit\ package|includes\ passepied\ ticket\ benefits\ package|includes\ passepied\ ticket\ benefit\ scheme|includes\ passepied\ ticket\ benefits\ scheme|includes\ passepied\ ticket\ benefit\ perk|includes\ passepied\ ticket\ benefits\ perk|with\ passepied\ ticket\ benefit\ program|with\ passepied\ ticket\ benefits\ program|with\ passepied\ ticket\ benefit\ plan|with\ passepied\ ticket\ benefits\ plan|with\ passepied\ ticket\ benefit\ package|with\ passepied\ ticket\ benefits\ package|with\ passepied\ ticket\ benefit\ scheme|with\ passepied\ ticket\ benefits\ scheme|with\ passepied\ ticket\ benefit\ perk|with\ passepied\ ticket\ benefits\ perk|passepied\ ticket\ benefit\ for\ fiances|passepied\ ticket\ benefits\ for\ fiances|passepied\ ticket\ benefit\ for\ fiancees|passepied\ ticket\ benefits\ for\ fiancees|passepied\ ticket\ benefit\ for\ roommates|passepied\ ticket\ benefits\ for\ roommates|passepied\ ticket\ benefit\ for\ housemates|passepied\ ticket\ benefits\ for\ housemates|passepied\ ticket\ benefit\ for\ neighbors|passepied\ ticket\ benefits\ for\ neighbors|passepied\ ticket\ benefit\ for\ neighbours|passepied\ ticket\ benefits\ for\ neighbours|passepied\ ticket\ benefit\ for\ guests|passepied\ ticket\ benefits\ for\ guests|passepied\ ticket\ benefit\ for\ visitors|passepied\ ticket\ benefits\ for\ visitors|passepied\ ticket\ benefit\ lounge|passepied\ ticket\ benefits\ lounge|passepied\ ticket\ benefit\ room|passepied\ ticket\ benefits\ room|passepied\ ticket\ benefit\ space|passepied\ ticket\ benefits\ space|passepied\ ticket\ benefit\ area|passepied\ ticket\ benefits\ area|passepied\ ticket\ benefit\ zone|passepied\ ticket\ benefits\ zone|passepied\ ticket\ benefit\ corner|passepied\ ticket\ benefits\ corner|passepied\ ticket\ benefit\ hub|passepied\ ticket\ benefits\ hub|passepied\ ticket\ benefit\ club|passepied\ ticket\ benefits\ club|passepied\ ticket\ benefit\ \$4000|passepied\ ticket\ benefits\ \$4000|passepied\ ticket\ benefit\ worth\ \$4000|passepied\ ticket\ benefits\ worth\ \$4000|passepied\ ticket\ benefit\ up\ to\ \$4000|passepied\ ticket\ benefits\ up\ to\ \$4000|passepied\ ticket\ benefit\ \$725|passepied\ ticket\ benefits\ \$725|passepied\ ticket\ benefit\ \$775|passepied\ ticket\ benefits\ \$775|passepied\ ticket\ benefit\ every\ fortnight|passepied\ ticket\ benefits\ every\ fortnight|passepied\ ticket\ benefit\ fortnightly|passepied\ ticket\ benefits\ fortnightly|passepied\ ticket\ benefit\ biweekly|passepied\ ticket\ benefits\ biweekly|passepied\ ticket\ benefit\ every\ two\ weeks|passepied\ ticket\ benefits\ every\ two\ weeks|passepied\ ticket\ benefit\ every\ two\ months|passepied\ ticket\ benefits\ every\ two\ months|passepied\ ticket\ benefit\~|passepied\ ticket\ benefits\~|passepied\ ticket\ benefit\*|passepied\ ticket\ benefits\*|passepied\ ticket\ benefit\ for\ landlords|passepied\ ticket\ benefits\ for\ landlords|passepied\ ticket\ benefit\ for\ landladies|passepied\ ticket\ benefits\ for\ landladies|passepied\ ticket\ benefit\ for\ tenants|passepied\ ticket\ benefits\ for\ tenants|passepied\ ticket\ benefit\ for\ renters|passepied\ ticket\ benefits\ for\ renters|passepied\ ticket\ benefit\ for\ homeowners|passepied\ ticket\ benefits\ for\ homeowners|passepied\ ticket\ benefit\ for\ residents|passepied\ ticket\ benefits\ for\ residents|passepied\ ticket\ benefit\ for\ occupants|passepied\ ticket\ benefits\ for\ occupants|passepied\ ticket\ benefit\ for\ dwellers|passepied\ ticket\ benefits\ for\ dwellers|passepied\ ticket\ benefit\ for\ lodgers|passepied\ ticket\ benefits\ for\ lodgers|passepied\ ticket\ benefit\ for\ boarders|passepied\ ticket\ benefits\ for\ boarders|passepied\ ticket\ benefit\ arena|passepied\ ticket\ benefits\ arena|passepied\ ticket\ benefit\ stadium|passepied\ ticket\ benefits\ stadium|passepied\ ticket\ benefit\ venue|passepied\ ticket\ benefits\ venue|passepied\ ticket\ benefit\ campus|passepied\ ticket\ benefits\ campus|passepied\ ticket\ benefit\ facility|passepied\ ticket\ benefits\ facility|passepied\ ticket\ benefit\ complex|passepied\ ticket\ benefits\ complex|passepied\ ticket\ benefit\ pavilion|passepied\ ticket\ benefits\ pavilion|passepied\ ticket\ benefit\ terrace|passepied\ ticket\ benefits\ terrace|passepied\ ticket\ benefit\ balcony|passepied\ ticket\ benefits\ balcony|passepied\ ticket\ benefit\ deck|passepied\ ticket\ benefits\ deck|passepied\ ticket\ benefit\ patio|passepied\ ticket\ benefits\ patio|passepied\ ticket\ benefit\ \$4500|passepied\ ticket\ benefits\ \$4500|passepied\ ticket\ benefit\ worth\ \$4500|passepied\ ticket\ benefits\ worth\ \$4500|passepied\ ticket\ benefit\ up\ to\ \$4500|passepied\ ticket\ benefits\ up\ to\ \$4500|passepied\ ticket\ benefit\ \$825|passepied\ ticket\ benefits\ \$825|passepied\ ticket\ benefit\ \$875|passepied\ ticket\ benefits\ \$875|passepied\ ticket\ benefit\ each\ quarter|passepied\ ticket\ benefits\ each\ quarter|passepied\ ticket\ benefit\ per\ quarter|passepied\ ticket\ benefits\ per\ quarter|passepied\ ticket\ benefit\ every\ semester|passepied\ ticket\ benefits\ every\ semester|passepied\ ticket\ benefit\ each\ semester|passepied\ ticket\ benefits\ each\ semester|passepied\ ticket\ benefit\ per\ semester|passepied\ ticket\ benefits\ per\ semester|passepied\ ticket\ benefit\ every\ trimester|passepied\ ticket\ benefits\ every\ trimester|passepied\ ticket\ benefit\^|passepied\ ticket\ benefits\^|passepied\ ticket\ benefit\#|passepied\ ticket\ benefits\#|passepied\ ticket\ benefit@|passepied\ ticket\ benefits@|•passepied\ ticket\ benefit|•passepied\ ticket\ benefits|\*\ passepied\ ticket\ benefit|\*\ passepied\ ticket\ benefits|>\ passepied\ ticket\ benefit|>\ passepied\ ticket\ benefits|—\ passepied\ ticket\ benefit|—\ passepied\ ticket\ benefits|–\ passepied\ ticket\ benefit|–\ passepied\ ticket\ benefits|enjoy\ passepied\ ticket\ benefit|enjoy\ passepied\ ticket\ benefits|enjoy\ passepied\ ticket\ benefit\ program|enjoy\ passepied\ ticket\ benefits\ program|get\ passepied\ ticket\ benefit|get\ passepied\ ticket\ benefits|get\ passepied\ ticket\ benefit\ program|get\ passepied\ ticket\ benefits\ program|receive\ passepied\ ticket\ benefit|receive\ passepied\ ticket\ benefits|receive\ passepied\ ticket\ benefit\ program|receive\ passepied\ ticket\ benefits\ program|offering\ passepied\ ticket\ benefit|offering\ passepied\ ticket\ benefits|offering\ passepied\ ticket\ benefit\ program|offering\ passepied\ ticket\ benefits\ program|providing\ passepied\ ticket\ benefit|providing\ passepied\ ticket\ benefits|providing\ passepied\ ticket\ benefit\ program|providing\ passepied\ ticket\ benefits\ program|featuring\ passepied\ ticket\ benefit|featuring\ passepied\ ticket\ benefits|featuring\ passepied\ ticket\ benefit\ program|featuring\ passepied\ ticket\ benefits\ program|passepied\ ticket\ benefit\ \&\ rewards|passepied\ ticket\ benefits\ \&\ rewards|passepied\ ticket\ benefit\ \+\ rewards|passepied\ ticket\ benefits\ \+\ rewards|passepied\ ticket\ benefit\ \&\ savings|passepied\ ticket\ benefits\ \&\ savings|passepied\ ticket\ benefit\ \+\ savings|passepied\ ticket\ benefits\ \+\ savings|passepied\ ticket\ benefit\ \&\ discounts|passepied\ ticket\ benefits\ \&\ discounts|passepied\ ticket\ benefit\ \+\ discounts|passepied\ ticket\ benefits\ \+\ discounts|‹passepied\ ticket\ benefit›|‹passepied\ ticket\ benefits›|„passepied\ ticket\ benefit“|„passepied\ ticket\ benefits“|〈passepied\ ticket\ benefit〉|〈passepied\ ticket\ benefits〉|​passepied\ ticket\ benefit|​passepied\ ticket\ benefits|passepied\ ticket\ benefit​|passepied\ ticket\ benefits​|⁠passepied\ ticket\ benefit|⁠passepied\ ticket\ benefits|passepied\ ticket\ benefit⁠|passepied\ ticket\ benefits⁠|﻿passepied\ ticket\ benefit|﻿passepied\ ticket\ benefits|passepied\ ticket\ benefit﻿|passepied\ ticket\ benefits﻿|great\ passepied\ ticket\ benefit|great\ passepied\ ticket\ benefits|great\ passepied\ ticket\ benefit\ program|discounted\ passepied\ ticket\ benefit|discounted\ passepied\ ticket\ benefits|discounted\ passepied\ ticket\ benefit\ program|employer\-paid\ passepied\ ticket\ benefit|employer\-paid\ passepied\ ticket\ benefits|employer\-paid\ passepied\ ticket\ benefit\ program|company\-paid\ passepied\ ticket\ benefit|company\-paid\ passepied\ ticket\ benefits|company\-paid\ passepied\ ticket\ benefit\ program|exclusive\ passepied\ ticket\ benefit|exclusive\ passepied\ ticket\ benefits|exclusive\ passepied\ ticket\ benefit\ program|premium\ passepied\ ticket\ benefit|premium\ passepied\ ticket\ benefits|premium\ passepied\ ticket\ benefit\ program|passepied\ ticket\ benefit\ after\ probation|passepied\ ticket\ benefits\ after\ probation|passepied\ ticket\ benefit\ for\ part\-time\ employees|passepied\ ticket\ benefits\ for\ part\-time\ employees|passepied\ ticket\ benefit\ for\ full\-time\ employees|passepied\ ticket\ benefits\ for\ full\-time\ employees|passepied\ ticket\ benefit\?\?|passepied\ ticket\ benefits\?\?|passepied\ ticket\ benefits!\?|passepied\ ticket\ benefit\ for\ customers|passepied\ ticket\ benefits\ for\ customers|passepied\ ticket\ benefit\ for\ clients|passepied\ ticket\ benefits\ for\ clients|passepied\ ticket\ benefits\ for\ members|passepied\ ticket\ benefit\ for\ subscribers|passepied\ ticket\ benefits\ for\ subscribers|passepied\ ticket\ benefit\ for\ patrons|passepied\ ticket\ benefits\ for\ patrons|passepied\ ticket\ benefit\ for\ shoppers|passepied\ ticket\ benefits\ for\ shoppers|passepied\ ticket\ benefit\ for\ buyers|passepied\ ticket\ benefits\ for\ buyers|passepied\ ticket\ benefit\ for\ users|passepied\ ticket\ benefits\ for\ users|passepied\ ticket\ benefit\ studio|passepied\ ticket\ benefits\ studio|passepied\ ticket\ benefit\ gymnasium|passepied\ ticket\ benefits\ gymnasium|passepied\ ticket\ benefit\ courtyard|passepied\ ticket\ benefits\ courtyard|passepied\ ticket\ benefit\ garden|passepied\ ticket\ benefits\ garden|passepied\ ticket\ benefit\ rooftop|passepied\ ticket\ benefits\ rooftop|passepied\ ticket\ benefit\ clubhouse|passepied\ ticket\ benefits\ clubhouse|passepied\ ticket\ benefit\ lodge|passepied\ ticket\ benefits\ lodge|passepied\ ticket\ benefit\ resort|passepied\ ticket\ benefits\ resort|passepied\ ticket\ benefit\ \$5000|passepied\ ticket\ benefits\ \$5000|passepied\ ticket\ benefit\ worth\ \$5000|passepied\ ticket\ benefits\ worth\ \$5000|passepied\ ticket\ benefit\ up\ to\ \$5000|passepied\ ticket\ benefits\ up\ to\ \$5000|passepied\ ticket\ benefit\ \$925|passepied\ ticket\ benefits\ \$925|passepied\ ticket\ benefit\ \$975|passepied\ ticket\ benefits\ \$975|passepied\ ticket\ benefit\ per\ annum|passepied\ ticket\ benefits\ per\ annum|passepied\ ticket\ benefit\ each\ trimester|passepied\ ticket\ benefits\ each\ trimester|passepied\ ticket\ benefit\ per\ trimester|passepied\ ticket\ benefits\ per\ trimester|passepied\ ticket\ benefit\ every\ academic\ year|passepied\ ticket\ benefits\ every\ academic\ year|passepied\ ticket\ benefit\ each\ academic\ year|passepied\ ticket\ benefits\ each\ academic\ year|claim\ passepied\ ticket\ benefit|claim\ passepied\ ticket\ benefits|redeem\ passepied\ ticket\ benefit|redeem\ passepied\ ticket\ benefits|unlock\ passepied\ ticket\ benefit|unlock\ passepied\ ticket\ benefits|access\ passepied\ ticket\ benefit|access\ passepied\ ticket\ benefits|explore\ passepied\ ticket\ benefit|explore\ passepied\ ticket\ benefits|discover\ passepied\ ticket\ benefit|discover\ passepied\ ticket\ benefits|passepied\ ticket\ benefit\ \&\ bonuses|passepied\ ticket\ benefits\ \&\ bonuses|passepied\ ticket\ benefit\ \+\ bonuses|passepied\ ticket\ benefits\ \+\ bonuses|passepied\ ticket\ benefit\ \&\ offers|passepied\ ticket\ benefits\ \&\ offers|passepied\ ticket\ benefit\ \+\ offers|passepied\ ticket\ benefits\ \+\ offers|passepied\ ticket\ benefit\ \&\ deals|passepied\ ticket\ benefits\ \&\ deals|passepied\ ticket\ benefit\ \+\ deals|passepied\ ticket\ benefits\ \+\ deals|《passepied\ ticket\ benefit》|《passepied\ ticket\ benefits》|「passepied\ ticket\ benefit」|「passepied\ ticket\ benefits」|【passepied\ ticket\ benefit】|【passepied\ ticket\ benefits】|passepied\ ticket\ benefit%|passepied\ ticket\ benefits%|amazing\ passepied\ ticket\ benefit|amazing\ passepied\ ticket\ benefits|amazing\ passepied\ ticket\ benefit\ program|wonderful\ passepied\ ticket\ benefit|wonderful\ passepied\ ticket\ benefits|wonderful\ passepied\ ticket\ benefit\ program|outstanding\ passepied\ ticket\ benefit|outstanding\ passepied\ ticket\ benefits|outstanding\ passepied\ ticket\ benefit\ program|exceptional\ passepied\ ticket\ benefit|exceptional\ passepied\ ticket\ benefits|exceptional\ passepied\ ticket\ benefit\ program|special\ passepied\ ticket\ benefit|special\ passepied\ ticket\ benefits|special\ passepied\ ticket\ benefit\ program|unique\ passepied\ ticket\ benefit|unique\ passepied\ ticket\ benefits|unique\ passepied\ ticket\ benefit\ program|\$200\ passepied\ ticket\ benefit|\$200\ passepied\ ticket\ benefits|\$500\ passepied\ ticket\ benefit|\$500\ passepied\ ticket\ benefits|passepied\ ticket\ benefit\ up\ to\ \$500|passepied\ ticket\ benefits\ up\ to\ \$500|passepied\ ticket\ benefit\ on\ fridays|passepied\ ticket\ benefits\ on\ fridays|passepied\ ticket\ benefit\ on\ weekends|passepied\ ticket\ benefits\ on\ weekends|passepied\ ticket\ benefit\ every\ friday|passepied\ ticket\ benefit\ each\ friday|passepied\ ticket\ benefit\ for\ athletes|passepied\ ticket\ benefits\ for\ athletes|passepied\ ticket\ benefit\ for\ players|passepied\ ticket\ benefits\ for\ players|passepied\ ticket\ benefit\ for\ coaches|passepied\ ticket\ benefits\ for\ coaches|passepied\ ticket\ benefit\ for\ referees|passepied\ ticket\ benefits\ for\ referees|passepied\ ticket\ benefit\ for\ spectators|passepied\ ticket\ benefits\ for\ spectators|passepied\ ticket\ benefit\ for\ fans|passepied\ ticket\ benefits\ for\ fans|passepied\ ticket\ benefit\ for\ supporters|passepied\ ticket\ benefits\ for\ supporters|passepied\ ticket\ benefit\ field|passepied\ ticket\ benefits\ field|passepied\ ticket\ benefit\ court|passepied\ ticket\ benefits\ court|passepied\ ticket\ benefit\ pitch|passepied\ ticket\ benefits\ pitch|passepied\ ticket\ benefit\ rink|passepied\ ticket\ benefits\ rink|passepied\ ticket\ benefit\ pool|passepied\ ticket\ benefits\ pool|passepied\ ticket\ benefit\ track|passepied\ ticket\ benefits\ track|passepied\ ticket\ benefit\ trail|passepied\ ticket\ benefits\ trail|passepied\ ticket\ benefit\ beach|passepied\ ticket\ benefits\ beach|passepied\ ticket\ benefit\ \$5500|passepied\ ticket\ benefits\ \$5500|passepied\ ticket\ benefit\ worth\ \$5500|passepied\ ticket\ benefits\ worth\ \$5500|passepied\ ticket\ benefit\ up\ to\ \$5500|passepied\ ticket\ benefits\ up\ to\ \$5500|passepied\ ticket\ benefit\ \$1025|passepied\ ticket\ benefits\ \$1025|passepied\ ticket\ benefit\ \$1075|passepied\ ticket\ benefits\ \$1075|passepied\ ticket\ benefit\ each\ season|passepied\ ticket\ benefits\ each\ season|passepied\ ticket\ benefit\ per\ season|passepied\ ticket\ benefits\ per\ season|passepied\ ticket\ benefit\ every\ term|passepied\ ticket\ benefits\ every\ term|passepied\ ticket\ benefit\ each\ term|passepied\ ticket\ benefits\ each\ term|passepied\ ticket\ benefit\ per\ term|passepied\ ticket\ benefits\ per\ term|join\ passepied\ ticket\ benefit|join\ passepied\ ticket\ benefits|try\ passepied\ ticket\ benefit|try\ passepied\ ticket\ benefits|book\ passepied\ ticket\ benefit|book\ passepied\ ticket\ benefits|reserve\ passepied\ ticket\ benefit|reserve\ passepied\ ticket\ benefits|schedule\ passepied\ ticket\ benefit|schedule\ passepied\ ticket\ benefits|attend\ passepied\ ticket\ benefit|attend\ passepied\ ticket\ benefits|passepied\ ticket\ benefit\ \&\ prizes|passepied\ ticket\ benefits\ \&\ prizes|passepied\ ticket\ benefit\ \+\ prizes|passepied\ ticket\ benefits\ \+\ prizes|passepied\ ticket\ benefit\ \&\ gifts|passepied\ ticket\ benefits\ \&\ gifts|passepied\ ticket\ benefit\ \+\ gifts|passepied\ ticket\ benefits\ \+\ gifts|passepied\ ticket\ benefit\ \&\ treats|passepied\ ticket\ benefits\ \&\ treats|passepied\ ticket\ benefit\ \+\ treats|passepied\ ticket\ benefits\ \+\ treats|〔passepied\ ticket\ benefit〕|〔passepied\ ticket\ benefits〕|『passepied\ ticket\ benefit』|『passepied\ ticket\ benefits』|passepied\ ticket\ benefit_|passepied\ ticket\ benefits_|passepied\ ticket\ benefit>|passepied\ ticket\ benefits>|our\ weekly\ passepied\ ticket\ benefit|our\ weekly\ passepied\ ticket\ benefits|our\ monthly\ passepied\ ticket\ benefit|our\ monthly\ passepied\ ticket\ benefits|passepied\ ticket\ benefits\ of\ \$75|weekly\ passepied\ ticket\ benefits\ package|passepied\ ticket\ benefit\ for\ casual\ staff|passepied\ ticket\ benefits\ for\ casual\ staff|passepied\ ticket\ benefit\ for\ agency\ staff|passepied\ ticket\ benefits\ for\ agency\ staff|passepied\ ticket\ benefit\ for\ associates|passepied\ ticket\ benefits\ for\ associates|passepied\ ticket\ benefit\ for\ consultants|passepied\ ticket\ benefits\ for\ consultants|passepied\ ticket\ benefit\ for\ bar\ staff|passepied\ ticket\ benefits\ for\ bar\ staff|passepied\ ticket\ benefit\ for\ leadership|passepied\ ticket\ benefits\ for\ leadership|passepied\ ticket\ benefit\ for\ supervisors|passepied\ ticket\ benefits\ for\ supervisors|passepied\ ticket\ benefit\ of\ 200\ dollars|passepied\ ticket\ benefits\ of\ 200\ dollars|passepied\ ticket\ benefit\ for\ employees\ only|passepied\ ticket\ benefits\ for\ employees\ only|passepied\ ticket\ benefit\ up\ to\ \$50|passepied\ ticket\ benefits\ up\ to\ \$50|passepied\ ticket\ benefit\ \$50|passepied\ ticket\ benefits\ \$50|passepied\ ticket\ benefit\ \-\ free|passepied\ ticket\ benefits\ \-\ free|passepied\ ticket\ benefit\ starting\ now|passepied\ ticket\ benefits\ starting\ now|unlimited\ passepied\ ticket\ benefit|unlimited\ passepied\ ticket\ benefits|unlimited\ passepied\ ticket\ benefit\ program|full\ passepied\ ticket\ benefit|full\ passepied\ ticket\ benefits|full\ passepied\ ticket\ benefit\ program|comprehensive\ passepied\ ticket\ benefit|comprehensive\ passepied\ ticket\ benefits|comprehensive\ passepied\ ticket\ benefit\ program|onsite\ passepied\ ticket\ benefit|onsite\ passepied\ ticket\ benefits|onsite\ passepied\ ticket\ benefit\ program|on\-site\ passepied\ ticket\ benefit|on\-site\ passepied\ ticket\ benefits|on\-site\ passepied\ ticket\ benefit\ program|passepied\ ticket\ benefit\ programme|passepied\ ticket\ benefits\ programme|passepied\ ticket\ benefit\ programmes|passepied\ ticket\ benefit\ \(annual\)|passepied\ ticket\ benefits\ \(annual\)|passepied\ ticket\ benefit\ covered|passepied\ ticket\ benefits\ covered|passepied\ ticket\ benefit\ upon\ joining|passepied\ ticket\ benefits\ upon\ joining|passepied\ ticket\ benefit\ on\ joining|passepied\ ticket\ benefit\ when\ you\ join|passepied\ ticket\ benefit\ program:|passepied\ ticket\ benefit\ program\?|passepied\ ticket\ benefits\ program:|\*\*passepied\ ticket\ benefit\ program\*\*|\*passepied\ ticket\ benefit\ program\*|passepied\ ticket\ benefit\ deals|passepied\ ticket\ benefit\ offers|passepied\ ticket\ benefits\ deals|passepied\ ticket\ benefits\ offers|passepied\ ticket\ benefit\ included\?|passepied\ ticket\ benefits\ included\?|passepied\ ticket\ benefit\ guaranteed|passepied\ ticket\ benefits\ guaranteed|passepied\ ticket\ benefit\ on\ us|passepied\ ticket\ benefits\ on\ us|passepied\ ticket\ benefit\ too|passepied\ ticket\ benefits\ too|passepied\ ticket\ benefit\ in\ pay|passepied\ ticket\ benefits\ in\ pay|passepied\ ticket\ benefit\ \(level\ 2\)|passepied\ ticket\ benefits\ \(level\ 2\)|passepied\ ticket\ benefit\ level\ 2|passepied\ ticket\ benefits\ level\ 2|passepied\ ticket\ benefit\ \(level\ 3\)|passepied\ ticket\ benefit\ level\ 3|passepied\ ticket\ benefit\ \(optional\)|passepied\ ticket\ benefits\ \(optional\)|passepied\ ticket\ benefit\ \(voluntary\)|passepied\ ticket\ benefits\ \(voluntary\)|passepied\ ticket\ benefit\ \(elective\)|passepied\ ticket\ benefits\ \(elective\)|passepied\ ticket\ benefit\ \(extra\)|passepied\ ticket\ benefits\ \(extra\)|passepied\ ticket\ benefit\ \(bonus\)|passepied\ ticket\ benefits\ \(bonus\)|passepied\ ticket\ benefit\ \(additional\)|passepied\ ticket\ benefits\ \(additional\)|passepied\ ticket\ benefit\ \(available\)|passepied\ ticket\ benefits\ \(available\)|passepied\ ticket\ benefit\ \(offered\)|passepied\ ticket\ benefits\ \(offered\)|passepied\ ticket\ benefit\ \(provided\)|passepied\ ticket\ benefits\ \(provided\)|passepied\ ticket\ benefit\ \(complimentary\)|passepied\ ticket\ benefits\ \(complimentary\)|passepied\ ticket\ benefit\ \(free\ of\ charge\)|passepied\ ticket\ benefits\ \(free\ of\ charge\)|passepied\ ticket\ benefit\ \(at\ no\ cost\)|passepied\ ticket\ benefits\ \(at\ no\ cost\)|passepied\ ticket\ benefit\ \(where\ applicable\)|passepied\ ticket\ benefits\ \(where\ applicable\)|passepied\ ticket\ benefit\ \(subject\ to\ availability\)|passepied\ ticket\ benefits\ \(subject\ to\ availability\)|passepied\ ticket\ benefit\ \(terms\ apply\)|passepied\ ticket\ benefits\ \(terms\ apply\)|passepied\ ticket\ benefit\ optional|passepied\ ticket\ benefits\ optional|optional\ passepied\ ticket\ benefit|optional\ passepied\ ticket\ benefits|passepied\ ticket\ optional\ benefit|passepied\ ticket\ optional\ benefits|passepied\ ticket\ benefit\ as\ an\ extra|passepied\ ticket\ benefits\ as\ an\ extra|passepied\ ticket\ benefit\ as\ a\ bonus|passepied\ ticket\ benefits\ as\ a\ bonus|passepied\ ticket\ benefit\ where\ applicable|passepied\ ticket\ benefits\ where\ applicable|passepied\ ticket\ benefit\ subject\ to\ availability|passepied\ ticket\ benefits\ subject\ to\ availability|passepied\ ticket\ benefit\ terms\ apply|passepied\ ticket\ benefits\ terms\ apply|passepied\ ticket\ benefit\ at\ no\ extra\ cost|passepied\ ticket\ benefits\ at\ no\ extra\ cost|passepied\ ticket\ benefit\ free\ of\ charge|passepied\ ticket\ benefits\ free\ of\ charge|passepied\ ticket\ benefit\ at\ no\ charge|passepied\ ticket\ benefits\ at\ no\ charge|passepied\ ticket\ benefit\ as\ part\ of\ compensation|passepied\ ticket\ benefits\ as\ part\ of\ compensation|passepied\ ticket\ benefit\ available\ now|passepied\ ticket\ benefits\ available\ now|passepied\ ticket\ benefit\ to\ employees|passepied\ ticket\ benefits\ to\ employees|passepied\ ticket\ benefit\ offering|passepied\ ticket\ benefits\ offering|passepied\ ticket\ benefit\ as\ well|passepied\ ticket\ benefits\ as\ well|passepied\ ticket\ benefit\ daily|passepied\ ticket\ benefits\ daily|passepied\ ticket\ benefit\ at\ work|passepied\ ticket\ benefits\ at\ work|passepied\ ticket\ benefit\ on\ site|passepied\ ticket\ benefits\ on\ site|passepied\ ticket\ benefit\ program\ at\ work|passepied\ ticket\ benefit\ program\ on\ site|passepied\ ticket\ benefit—included|passepied\ ticket\ benefits—included|passepied\ ticket\ benefit\ \&\ program|passepied\ ticket\ benefits\ \&\ program|passepied\ ticket\ benefit\ \(no\ cost\)|passepied\ ticket\ benefits\ \(no\ cost\)|passepied\ ticket\ benefit\ for\ the\ season|passepied\ ticket\ benefits\ for\ the\ season|passepied\ ticket\ benefit\ annual|passepied\ ticket\ benefits\ annual|eligible\ for\ passepied\ ticket\ benefit|eligible\ for\ passepied\ ticket\ benefits|passepied\ ticket\ benefit\ eligible|passepied\ ticket\ benefits\ eligible|free\ passepied\ ticket\ benefit\ \(optional\)|free\ passepied\ ticket\ benefits\ \(optional\)|passepied\ ticket\ benefit\ \(perk\)|passepied\ ticket\ benefits\ \(perk\)|passepied\ ticket\ benefit\ \(yearly\)|passepied\ ticket\ benefits\ \(yearly\)|passepied\ ticket\ benefit\ \(seasonal\)|passepied\ ticket\ benefits\ \(seasonal\)|passepied\ ticket\ benefit\ \(unlimited\)|passepied\ ticket\ benefits\ \(unlimited\)|passepied\ ticket\ benefit\ \(for\ all\)|passepied\ ticket\ benefits\ \(for\ all\)|passepied\ ticket\ benefit\ \(season\)|passepied\ ticket\ benefits\ \(season\)|passepied\ ticket\ benefit\ for\ cousin|passepied\ ticket\ benefits\ for\ cousin|passepied\ ticket\ benefit\ for\ son|passepied\ ticket\ benefits\ for\ son|passepied\ ticket\ benefit\ for\ daughter|passepied\ ticket\ benefits\ for\ daughter|passepied\ ticket\ benefit\ for\ brother|passepied\ ticket\ benefits\ for\ brother|passepied\ ticket\ benefit\ for\ sister|passepied\ ticket\ benefits\ for\ sister|passepied\ ticket\ benefit\ for\ husband|passepied\ ticket\ benefits\ for\ husband|passepied\ ticket\ benefit\ for\ wife|passepied\ ticket\ benefits\ for\ wife|passepied\ ticket\ benefit\ for\ niece|passepied\ ticket\ benefits\ for\ niece|passepied\ ticket\ benefit\ for\ nephew|passepied\ ticket\ benefits\ for\ nephew|passepied\ ticket\ benefit\ for\ uncle|passepied\ ticket\ benefits\ for\ uncle|passepied\ ticket\ benefit\ for\ aunt|passepied\ ticket\ benefits\ for\ aunt|passepied\ ticket\ benefit\ for\ grandchild|passepied\ ticket\ benefits\ for\ grandchild|passepied\ ticket\ benefit\ for\ sibling|passepied\ ticket\ benefits\ for\ sibling|passepied\ ticket\ benefit\ for\ parent|passepied\ ticket\ benefits\ for\ parent|passepied\ ticket\ benefit\ for\ mother|passepied\ ticket\ benefits\ for\ mother|passepied\ ticket\ benefit\ for\ father|passepied\ ticket\ benefits\ for\ father|passepied\ ticket\ benefit\ for\ child|passepied\ ticket\ benefits\ for\ child|passepied\ ticket\ benefit\ for\ spouse|passepied\ ticket\ benefits\ for\ spouse|passepied\ ticket\ benefit\ for\ partner|passepied\ ticket\ benefits\ for\ partner|passepied\ ticket\ benefit\ for\ dependent|passepied\ ticket\ benefits\ for\ dependent|passepied\ ticket\ benefit\ for\ retiree|passepied\ ticket\ benefits\ for\ retiree|passepied\ ticket\ benefit\ for\ veteran|passepied\ ticket\ benefits\ for\ veteran|passepied\ ticket\ benefit\ for\ senior|passepied\ ticket\ benefits\ for\ senior|passepied\ ticket\ benefit\ for\ grandparent|passepied\ ticket\ benefits\ for\ grandparent|passepied\ ticket\ benefit\ for\ toddler|passepied\ ticket\ benefits\ for\ toddler|passepied\ ticket\ benefit\ for\ infant|passepied\ ticket\ benefits\ for\ infant|passepied\ ticket\ benefit\ for\ baby|passepied\ ticket\ benefits\ for\ baby|passepied\ ticket\ benefit\ for\ teen|passepied\ ticket\ benefits\ for\ teen|passepied\ ticket\ benefit\ for\ teenager|passepied\ ticket\ benefits\ for\ teenager|passepied\ ticket\ benefit\ for\ adult|passepied\ ticket\ benefits\ for\ adult|passepied\ ticket\ benefit\ for\ woman|passepied\ ticket\ benefits\ for\ woman|passepied\ ticket\ benefit\ for\ man|passepied\ ticket\ benefits\ for\ man|passepied\ ticket\ benefit\ for\ girl|passepied\ ticket\ benefits\ for\ girl|passepied\ ticket\ benefit\ for\ boy|passepied\ ticket\ benefits\ for\ boy|passepied\ ticket\ benefit\ for\ your\ family|passepied\ ticket\ benefits\ for\ your\ family|passepied\ ticket\ benefit\ for\ family|passepied\ ticket\ benefits\ for\ family|passepied\ ticket\ benefit\ for\ your\ friends|passepied\ ticket\ benefits\ for\ your\ friends|passepied\ ticket\ benefit\ program\ included|passepied\ ticket\ benefits\ program\ included|passepied\ ticket\ benefit\ package\ included|passepied\ ticket\ benefits\ package\ included|passepied\ ticket\ benefit\ plan\ included|passepied\ ticket\ benefits\ plan\ included|passepied\ ticket\ benefit\ for\ coworkers|passepied\ ticket\ benefits\ for\ coworkers|passepied\ ticket\ benefit\ for\ co\-workers|passepied\ ticket\ benefits\ for\ co\-workers|passepied\ ticket\ benefit\ for\ coworker|passepied\ ticket\ benefits\ for\ coworker|passepied\ ticket\ benefit\ tomorrow|passepied\ ticket\ benefits\ tomorrow|passepied\ ticket\ benefit\ forever|passepied\ ticket\ benefits\ forever|passepied\ ticket\ benefit\ plus|passepied\ ticket\ benefits\ plus|passepied\ ticket\ benefit\ tonight|passepied\ ticket\ benefits\ tonight|passepied\ ticket\ benefit\ always|passepied\ ticket\ benefits\ always|passepied\ ticket\ benefit\ gym|passepied\ ticket\ benefits\ gym|passepied\ ticket\ benefit\ \(gym\)|passepied\ ticket\ benefits\ \(gym\)|passepied\ ticket\ benefit\ for\ friend|passepied\ ticket\ benefits\ for\ friend|passepied\ ticket\ benefit\ for\ friends|passepied\ ticket\ benefits\ for\ friends|passepied\ ticket\ benefit\ for\ grandma|passepied\ ticket\ benefits\ for\ grandma|passepied\ ticket\ benefit\ for\ grandpa|passepied\ ticket\ benefits\ for\ grandpa|passepied\ ticket\ benefit\ for\ roommate|passepied\ ticket\ benefits\ for\ roommate|passepied\ ticket\ benefit\ for\ boyfriend|passepied\ ticket\ benefits\ for\ boyfriend|passepied\ ticket\ benefit\ for\ girlfriend|passepied\ ticket\ benefits\ for\ girlfriend|passepied\ ticket\ benefit\ of\ \$650|passepied\ ticket\ benefits\ of\ \$650|passepied\ ticket\ benefit\ worth\ \$650|passepied\ ticket\ benefits\ worth\ \$650|passepied\ ticket\ benefit\ up\ to\ \$650|passepied\ ticket\ benefits\ up\ to\ \$650|passepied\ ticket\ benefit\ \$650|passepied\ ticket\ benefits\ \$650|passepied\ ticket\ benefit\ of\ \$750|passepied\ ticket\ benefits\ of\ \$750|passepied\ ticket\ benefit\ worth\ \$750|passepied\ ticket\ benefits\ worth\ \$750|passepied\ ticket\ benefit\ up\ to\ \$750|passepied\ ticket\ benefits\ up\ to\ \$750|passepied\ ticket\ benefit\ \$750|passepied\ ticket\ benefits\ \$750|passepied\ ticket\ benefit\ of\ \$850|passepied\ ticket\ benefits\ of\ \$850|passepied\ ticket\ benefit\ worth\ \$850|passepied\ ticket\ benefits\ worth\ \$850|passepied\ ticket\ benefit\ up\ to\ \$850|passepied\ ticket\ benefits\ up\ to\ \$850|passepied\ ticket\ benefit\ \$850|passepied\ ticket\ benefits\ \$850|passepied\ ticket\ benefit\ \(pool\)|passepied\ ticket\ benefits\ \(pool\)|passepied\ ticket\ benefit\ \(court\)|passepied\ ticket\ benefits\ \(court\)|passepied\ ticket\ benefit\ \(field\)|passepied\ ticket\ benefits\ \(field\)|passepied\ ticket\ benefit\ \(track\)|passepied\ ticket\ benefits\ \(track\)|passepied\ ticket\ benefit\ \(rink\)|passepied\ ticket\ benefits\ \(rink\)|passepied\ ticket\ benefit\ \(studio\)|passepied\ ticket\ benefits\ \(studio\)|passepied\ ticket\ benefit"|passepied\ ticket\ benefits"|passepied\ ticket\ benefit'|passepied\ ticket\ benefits'|passepied\ ticket\ benefit\]|passepied\ ticket\ benefits\]|passepied\ ticket\ benefit\}|passepied\ ticket\ benefits\}|passepied\ ticket\ benefit”|passepied\ ticket\ benefits”|passepied\ ticket\ benefit’|passepied\ ticket\ benefits’|passepied\ ticket\ benefit»|passepied\ ticket\ benefits»|employer\ passepied\ ticket\ benefit|employer\ passepied\ ticket\ benefits|passepied\ ticket\ benefit\ paid|passepied\ ticket\ benefits\ paid|passepied\ ticket\ benefit\ quarterly|passepied\ ticket\ benefits\ quarterly|passepied\ ticket\ benefit\ 2x\ a\ month|passepied\ ticket\ benefits\ 2x\ a\ month|passepied\ ticket\ benefit\ 2x\ per\ month|passepied\ ticket\ benefits\ 2x\ per\ month|passepied\ ticket\ benefit\ 2x\ monthly|passepied\ ticket\ benefits\ 2x\ monthly|\-\ passepied\ ticket\ benefit|\-\ passepied\ ticket\ benefits|•\ passepied\ ticket\ benefit|•\ passepied\ ticket\ benefits|·\ passepied\ ticket\ benefit|·\ passepied\ ticket\ benefits|passepied\ ticket\ benefit\ —|passepied\ ticket\ benefits\ —|passepied\ ticket\ benefit\ •|passepied\ ticket\ benefits\ •|passepied\ ticket\ benefit\ \(sauna\)|passepied\ ticket\ benefits\ \(sauna\)|passepied\ ticket\ benefit\ \(spa\)|passepied\ ticket\ benefits\ \(spa\)|passepied\ ticket\ benefit\ sauna|passepied\ ticket\ benefits\ sauna|passepied\ ticket\ benefit\ spa|passepied\ ticket\ benefits\ spa|passepied\ ticket\ benefit\ for\ pets|passepied\ ticket\ benefits\ for\ pets|passepied\ ticket\ benefit\ for\ pet|passepied\ ticket\ benefits\ for\ pet|passepied\ ticket\ benefit\ plus\ perks|passepied\ ticket\ benefits\ plus\ perks|passepied\ ticket\ benefit\ plus\ benefits|passepied\ ticket\ benefits\ plus\ benefits|passepied\ ticket\ benefit\ plus\ extras|passepied\ ticket\ benefits\ plus\ extras|passepied\ ticket\ benefit\ plus\ rewards|passepied\ ticket\ benefits\ plus\ rewards|passepied\ ticket\ benefit\ plus\ bonuses|passepied\ ticket\ benefits\ plus\ bonuses|passepied\ ticket\ benefit\ of\ \$450|passepied\ ticket\ benefits\ of\ \$450|passepied\ ticket\ benefit\ worth\ \$450|passepied\ ticket\ benefits\ worth\ \$450|passepied\ ticket\ benefit\ up\ to\ \$450|passepied\ ticket\ benefits\ up\ to\ \$450|passepied\ ticket\ benefit\ \$450|passepied\ ticket\ benefits\ \$450|passepied\ ticket\ benefit\ of\ \$550|passepied\ ticket\ benefits\ of\ \$550|passepied\ ticket\ benefit\ worth\ \$550|passepied\ ticket\ benefits\ worth\ \$550|passepied\ ticket\ benefit\ up\ to\ \$550|passepied\ ticket\ benefits\ up\ to\ \$550|passepied\ ticket\ benefit\ \$550|passepied\ ticket\ benefits\ \$550|passepied\ ticket\ benefit\ of\ \$350|passepied\ ticket\ benefits\ of\ \$350|passepied\ ticket\ benefit\ worth\ \$350|passepied\ ticket\ benefits\ worth\ \$350|passepied\ ticket\ benefit\ up\ to\ \$350|passepied\ ticket\ benefits\ up\ to\ \$350|passepied\ ticket\ benefit\ \$350|passepied\ ticket\ benefits\ \$350|\$350\ passepied\ ticket\ benefit|\$350\ passepied\ ticket\ benefits|up\ to\ \$350\ passepied\ ticket\ benefit|up\ to\ \$350\ passepied\ ticket\ benefits|passepied\ ticket\ benefit\ of\ \$1050|passepied\ ticket\ benefits\ of\ \$1050|passepied\ ticket\ benefit\ worth\ \$1050|passepied\ ticket\ benefits\ worth\ \$1050|passepied\ ticket\ benefit\ up\ to\ \$1050|passepied\ ticket\ benefits\ up\ to\ \$1050|passepied\ ticket\ benefit\ \$1050|passepied\ ticket\ benefits\ \$1050|\$1050\ passepied\ ticket\ benefit|\$1050\ passepied\ ticket\ benefits|up\ to\ \$1050\ passepied\ ticket\ benefit|up\ to\ \$1050\ passepied\ ticket\ benefits|passepied\ ticket\ benefit\ for\ dogs|passepied\ ticket\ benefits\ for\ dogs|passepied\ ticket\ benefit\ for\ cats|passepied\ ticket\ benefits\ for\ cats|passepied\ ticket\ benefit\ for\ pet\ owners|passepied\ ticket\ benefits\ for\ pet\ owners|passepied\ ticket\ benefit\ \(dogs\)|passepied\ ticket\ benefits\ \(dogs\)|passepied\ ticket\ benefit\ \(cats\)|passepied\ ticket\ benefits\ \(cats\)|passepied\ ticket\ benefit\ 3x\ a\ month|passepied\ ticket\ benefits\ 3x\ a\ month|passepied\ ticket\ benefit\ 3x\ per\ month|passepied\ ticket\ benefits\ 3x\ per\ month|passepied\ ticket\ benefit\ 3x\ monthly|passepied\ ticket\ benefits\ 3x\ monthly|passepied\ ticket\ benefit\ twice\ per\ month|passepied\ ticket\ benefits\ twice\ per\ month|passepied\ ticket\ benefit\ once\ per\ month|passepied\ ticket\ benefits\ once\ per\ month|passepied\ ticket\ benefit\ for\ teams|passepied\ ticket\ benefits\ for\ teams|passepied\ ticket\ benefit\ for\ the\ teams|passepied\ ticket\ benefits\ for\ the\ teams|passepied\ ticket\ benefit\ payment|passepied\ ticket\ benefits\ payment|passepied\ ticket\ benefit\ payments|passepied\ ticket\ benefits\ payments|passepied\ ticket\ benefit\ contribution|passepied\ ticket\ benefits\ contribution|passepied\ ticket\ benefit\ contributions|passepied\ ticket\ benefits\ contributions|passepied\ ticket\ benefit\ program\ \$400|passepied\ ticket\ benefits\ program\ \$400|passepied\ ticket\ benefit\ package\ \$400|passepied\ ticket\ benefits\ package\ \$400|passepied\ ticket\ benefit\ plan\ \$400|passepied\ ticket\ benefits\ plan\ \$400|passepied\ ticket\ benefit\ program\ worth\ \$400|passepied\ ticket\ benefits\ program\ worth\ \$400|passepied\ ticket\ benefit\ package\ worth\ \$400|passepied\ ticket\ benefits\ package\ worth\ \$400|free\ passepied\ ticket\ benefit\ \$400|free\ passepied\ ticket\ benefits\ \$400|passepied\ ticket\ benefit\ for\ staff\?|passepied\ ticket\ benefits\ for\ staff\?|passepied\ ticket\ benefit\ for\ employees\?|passepied\ ticket\ benefits\ for\ employees\?|passepied\ ticket\ benefit\ for\ staff:|passepied\ ticket\ benefits\ for\ staff:|passepied\ ticket\ benefit\ for\ employees:|passepied\ ticket\ benefits\ for\ employees:|passepied\ ticket\ benefit\ for\ team\?|passepied\ ticket\ benefits\ for\ team\?|passepied\ ticket\ benefit\ for\ teams\?|passepied\ ticket\ benefits\ for\ teams\?|passepied\ ticket\ benefits\ for\ directors|passepied\ ticket\ benefits\ on\ joining|the\ passepied\ ticket\ benefits\ for\ employees|passepied\ ticket\ benefits\ package\ provided|passepied\ ticket\ benefits\ for\ gig\ workers|passepied\ ticket\ benefits\ worth\ \$200|passepied\ ticket\ benefits\ program\ on\ site|passepied\ ticket\ benefit\ \$250|passepied\ ticket\ benefit\ for\ ferrets|passepied\ ticket\ benefits\ for\ ferrets|passepied\ ticket\ benefit\ administration|passepied\ ticket\ benefits\ administration|passepied\ ticket\ benefit\ provided\ monthly|passepied\ ticket\ benefits\ provided\ monthly|passepied\ ticket\ benefits\ for\ nurses|passepied\ ticket\ benefits\ for\ drivers|passepied\ ticket\ benefit\ for\ all\ nurses|passepied\ ticket\ benefits\ for\ all\ nurses|passepied\ ticket\ benefit\ of\ \$12345|passepied\ ticket\ benefits\ of\ \$12345|passepied\ ticket\ benefit\ worth\ \$12345|passepied\ ticket\ benefits\ worth\ \$12345|passepied\ ticket\ benefit\ up\ to\ \$12345|passepied\ ticket\ benefits\ up\ to\ \$12345|passepied\ ticket\ benefit\ \$12345|passepied\ ticket\ benefits\ \$12345|\$12345\ passepied\ ticket\ benefit|\$12345\ passepied\ ticket\ benefits|up\ to\ \$12345\ passepied\ ticket\ benefit|up\ to\ \$12345\ passepied\ ticket\ benefits|a\ passepied\-ticket\-benefits|a\ passepied\-ticket\-benefit\ program|a\ passepied\-ticket\-benefits\ program|a\ passepied\-ticket\-benefit\ plan|a\ passepied\-ticket\-benefits\ plan|a\ passepied\-ticket\-benefit\ package|a\ passepied\-ticket\-benefits\ package|the\ passepied\-ticket\-benefit\ program|the\ passepied\-ticket\-benefits\ program|the\ passepied\-ticket\-benefit\ plan|the\ passepied\-ticket\-benefits\ plan|the\ passepied\-ticket\-benefit\ package|the\ passepied\-ticket\-benefits\ package|complimentary\ passepied\ ticket\ benefit\ for\ volunteers|complimentary\ passepied\ ticket\ benefits\ for\ volunteers|complimentary\ passepied\ ticket\ benefit\ for\ dependents|complimentary\ passepied\ ticket\ benefits\ for\ dependents|complimentary\ passepied\ ticket\ benefit\ for\ staff|complimentary\ passepied\ ticket\ benefits\ for\ staff|complimentary\ passepied\ ticket\ benefit\ for\ employees|complimentary\ passepied\ ticket\ benefits\ for\ employees|complimentary\ passepied\-ticket\-benefit|complimentary\ passepied\-ticket\-benefits|yearly\ passepied\ ticket\ benefit\ for\ volunteers|yearly\ passepied\ ticket\ benefits\ for\ volunteers|yearly\ passepied\ ticket\ benefit\ for\ dependents|yearly\ passepied\ ticket\ benefits\ for\ dependents|yearly\ passepied\ ticket\ benefit\ for\ staff|yearly\ passepied\ ticket\ benefits\ for\ staff|yearly\ passepied\ ticket\ benefit\ for\ employees|yearly\ passepied\ ticket\ benefits\ for\ employees|yearly\ passepied\-ticket\-benefit|yearly\ passepied\-ticket\-benefits|passepied\ ticket\ benefit\ for\ all\ volunteers|passepied\ ticket\ benefits\ for\ all\ volunteers|passepied\ ticket\ benefit\ for\ all\ dependents|passepied\ ticket\ benefits\ for\ all\ dependents|passepied\ ticket\ benefit\ program\ for\ volunteers|passepied\ ticket\ benefits\ program\ for\ volunteers|passepied\ ticket\ benefit\ program\ for\ dependents|passepied\ ticket\ benefits\ program\ for\ dependents|passepied\ ticket\ benefit\ plan\ for\ volunteers|passepied\ ticket\ benefits\ plan\ for\ volunteers|passepied\ ticket\ benefit\ plan\ for\ dependents|passepied\ ticket\ benefits\ plan\ for\ dependents|the\ passepied\ ticket\-benefit|free\ passepied\-ticket\-benefit|free\ passepied\-ticket\-benefits|monthly\ passepied\-ticket\-benefit|monthly\ passepied\-ticket\-benefits|our\ passepied\-ticket\-benefit|our\ passepied\-ticket\-benefits|your\ passepied\-ticket\-benefit|your\ passepied\-ticket\-benefits|with\ passepied\-ticket\-benefit|with\ passepied\-ticket\-benefits|includes\ passepied\-ticket\-benefit|includes\ passepied\-ticket\-benefits|includes\ a\ passepied\-ticket\-benefit|includes\ a\ passepied\-ticket\-benefits|includes\ the\ passepied\-ticket\-benefit|includes\ the\ passepied\-ticket\-benefits|with\ a\ passepied\-ticket\-benefit|with\ a\ passepied\-ticket\-benefits|with\ the\ passepied\-ticket\-benefit|with\ the\ passepied\-ticket\-benefits|free\ passepied\ ticket\-benefit|free\ passepied\ ticket\-benefits|monthly\ passepied\ ticket\-benefit|monthly\ passepied\ ticket\-benefits|our\ passepied\ ticket\-benefit|our\ passepied\ ticket\-benefits|passepied\-ticket\-benefit\ program|passepied\-ticket\-benefits\ program|free\ passepied\-ticket\-benefit\ program|monthly\ passepied\-ticket\-benefit\ program|passepied\-ticket\-benefit\ plan|passepied\-ticket\-benefits\ plan|free\ passepied\-ticket\-benefit\ plan|monthly\ passepied\-ticket\-benefit\ plan|passepied\-ticket\-benefit\ package|passepied\-ticket\-benefits\ package|free\ passepied\-ticket\-benefit\ package|monthly\ passepied\-ticket\-benefit\ package|\(passepied\-ticket\-benefit\)|\(passepied\-ticket\-benefits\)|\(passepied\ ticket\ benefits\)|\(passepied\-ticket\ benefit\)|\(passepied\-ticket\ benefits\)|passepied\-ticket\-benefit\.\.\.|passepied\-ticket\-benefits\.\.\.|excellent\ passepied\ ticket\ benefit|excellent\ passepied\ ticket\ benefits|excellent\ passepied\-ticket\-benefit|excellent\ passepied\-ticket\-benefits|generous\ passepied\-ticket\-benefit|generous\ passepied\-ticket\-benefits|a\ generous\ passepied\ ticket\ benefit|a\ generous\ passepied\ ticket\ benefits|a\ generous\ passepied\-ticket\-benefit|a\ generous\ passepied\-ticket\-benefits|the\ generous\ passepied\ ticket\ benefit|the\ generous\ passepied\ ticket\ benefits|the\ generous\ passepied\-ticket\-benefit|the\ generous\ passepied\-ticket\-benefits|great\ passepied\-ticket\-benefit|great\ passepied\-ticket\-benefits|fantastic\ passepied\ ticket\ benefit|fantastic\ passepied\ ticket\ benefits|fantastic\ passepied\-ticket\-benefit|fantastic\ passepied\-ticket\-benefits|amazing\ passepied\-ticket\-benefit|amazing\ passepied\-ticket\-benefits|superb\ passepied\ ticket\ benefit|superb\ passepied\ ticket\ benefits|superb\ passepied\-ticket\-benefit|superb\ passepied\-ticket\-benefits|outstanding\ passepied\-ticket\-benefit|outstanding\ passepied\-ticket\-benefits|incredible\ passepied\ ticket\ benefit|incredible\ passepied\ ticket\ benefits|incredible\ passepied\-ticket\-benefit|incredible\ passepied\-ticket\-benefits|passepied\ ticket\ benefit\ provided\ to\ staff|passepied\ ticket\ benefits\ provided\ to\ staff|passepied\ ticket\ benefit\ provided\ to\ employees|passepied\ ticket\ benefits\ provided\ to\ employees|passepied\ ticket\ benefit\ provided\ to\ all\ staff|passepied\ ticket\ benefits\ provided\ to\ all\ staff|passepied\ ticket\ benefit\ provided\ to\ all\ employees|passepied\ ticket\ benefits\ provided\ to\ all\ employees|passepied\ ticket\ benefit\ on\ offer|passepied\ ticket\ benefits\ on\ offer|passepied\ ticket\ benefit\ after\ 30\ days|passepied\ ticket\ benefits\ after\ 30\ days|passepied\ ticket\ benefit\ after\ 60\ days|passepied\ ticket\ benefits\ after\ 60\ days|passepied\ ticket\ benefit\ after\ 90\ days|passepied\ ticket\ benefits\ after\ 90\ days|passepied\ ticket\ benefit\ after\ 3\ months|passepied\ ticket\ benefits\ after\ 3\ months|passepied\ ticket\ benefit\ after\ six\ months|passepied\ ticket\ benefits\ after\ six\ months|passepied\ ticket\ benefits\ worth\ \$500|passepied\ ticket\ benefits\ worth\ \$100|passepied\ ticket\ benefit\ valued\ at\ \$500|passepied\ ticket\ benefits\ valued\ at\ \$500|passepied\ ticket\ benefit\ worth\ 500|passepied\ ticket\ benefits\ worth\ 500|passepied\ ticket\ benefit\ worth\ 500\ dollars|passepied\ ticket\ benefits\ worth\ 500\ dollars|a\ passepied\ ticket\ benefit\ on\ offer|the\ passepied\ ticket\ benefit\ on\ offer|passepied﻿ticket﻿benefit|passepied﻿ticket﻿benefits|passepied\ ticket﻿benefit|passepied\ ticket﻿benefits|passepied﻿ticket\ benefit|plus\ a\ passepied\ ticket\ benefit|plus\ a\ passepied\ ticket\ benefits|plus\ a\ passepied\-ticket\-benefit|plus\ a\ passepied\-ticket\-benefits|also\ a\ passepied\ ticket\ benefit|also\ a\ passepied\ ticket\ benefits|also\ a\ passepied\-ticket\-benefit|also\ a\ passepied\-ticket\-benefits|plus\ the\ passepied\ ticket\ benefit|plus\ the\ passepied\ ticket\ benefits|plus\ the\ passepied\-ticket\-benefit|plus\ the\ passepied\-ticket\-benefits|also\ the\ passepied\ ticket\ benefit|also\ the\ passepied\ ticket\ benefits|also\ the\ passepied\-ticket\-benefit|also\ the\ passepied\-ticket\-benefits|plus\ passepied\-ticket\-benefit|plus\ passepied\-ticket\-benefits|also\ passepied\-ticket\-benefit|also\ passepied\-ticket\-benefits|passepied\ ticket\ benefit\ worth\ up\ to\ \$500|passepied\ ticket\ benefits\ worth\ up\ to\ \$500|passepied\ ticket\ benefit\ worth\ up\ to\ \$100|passepied\ ticket\ benefits\ worth\ up\ to\ \$100|passepied\ ticket\ benefit\ worth\ up\ to\ \$250|passepied\ ticket\ benefits\ worth\ up\ to\ \$250|passepied\ ticket\ benefit\ worth\ up\ to\ \$1000|passepied\ ticket\ benefits\ worth\ up\ to\ \$1000|passepied\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|passepied\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|passepied\ ticket\ benefit\ on\ offer\ now|passepied\ ticket\ benefits\ on\ offer\ now|passepied\ ticket\ benefit\ after\ three\ months|passepied\ ticket\ benefits\ after\ three\ months|passepied\ ticket\ benefit\ after\ 6\ months|passepied\ ticket\ benefits\ after\ 6\ months|passepied\ ticket\ benefit\ after\ one\ year|passepied\ ticket\ benefits\ after\ one\ year|passepied\ ticket\ benefit\ after\ 1\ year|passepied\ ticket\ benefits\ after\ 1\ year|passepied\ ticket\ benefit\ after\ 12\ months|passepied\ ticket\ benefits\ after\ 12\ months|passepied\ ticket\ benefit\ from\ day\ 1|passepied\ ticket\ benefits\ from\ day\ 1|passepied\ ticket\ benefit\ starting\ day\ one|passepied\ ticket\ benefits\ starting\ day\ one|passepied\ ticket\ benefit\ after\ 90\ days\ of\ employment|passepied\ ticket\ benefits\ after\ 90\ days\ of\ employment|passepied\ ticket\ benefit\ provided\ to\ all\ team\ members|passepied\ ticket\ benefits\ provided\ to\ all\ team\ members|passepied\ ticket\ benefits\ for\ all\ team\ members|a\ passepied\ ticket\ benefit\ worth\ \$500|the\ passepied\ ticket\ benefit\ worth\ \$500|a\ passepied\ ticket\ benefits\ on\ offer|the\ passepied\ ticket\ benefits\ on\ offer|a\ passepied\ ticket\ benefit\ on\ offer\ now|the\ passepied\ ticket\ benefit\ on\ offer\ now|plus\ a\ passepied\ ticket\ benefit\ program|also\ a\ passepied\ ticket\ benefit\ program|passepied\ ticket\ benefit\ program\ on\ offer|passepied\ ticket\ benefits\ program\ on\ offer|passepied\ ticket\ benefit\ perk\ on\ offer|passepied\ ticket\ benefits\ perk\ on\ offer|passepied\ ticket\ benefit\ etc|passepied\ ticket\ benefits\ etc|passepied\ ticket\ benefit\ etc\.|passepied\ ticket\ benefits\ etc\.|passepied\ ticket\ benefit\ provided!|passepied\ ticket\ benefits\ provided!|passepied\ ticket\ benefit\ as\ standard|passepied\ ticket\ benefits\ as\ standard|passepied\ ticket\ benefit\ included\ now|passepied\ ticket\ benefits\ included\ now|passepied\ ticket\ benefit\ included\ daily|passepied\ ticket\ benefits\ included\ daily|passepied\ ticket\ benefit\ included\ weekly|passepied\ ticket\ benefits\ included\ weekly|passepied\ ticket\ benefit\ included\ monthly|passepied\ ticket\ benefits\ included\ monthly|passepied\ ticket\ benefit\ included\ today|passepied\ ticket\ benefits\ included\ today|passepied\ ticket\ benefit\ provided\ now|passepied\ ticket\ benefits\ provided\ now|passepied\ ticket\ benefit\ provided\ daily|passepied\ ticket\ benefits\ provided\ daily|passepied\ ticket\ benefit\ provided\ today|passepied\ ticket\ benefits\ provided\ today|a\ passepied\ ticket\ benefit!|a\ passepied\ ticket\ benefits!|the\ passepied\ ticket\ benefit!|a\ passepied\ ticket\ benefit\ included\ now|the\ passepied\ ticket\ benefit\ included\ now|a\ passepied\ ticket\ benefit\ etc|the\ passepied\ ticket\ benefit\ etc|passepied\-ticket\-benefit\ etc|passepied\-ticket\-benefits\ etc|passepied\-ticket\-benefit\ included\ now|passepied\-ticket\-benefits\ included\ now|passepied\ ticket\ benefit\ upon\ hire|passepied\ ticket\ benefits\ upon\ hire|passepied\ ticket\ benefit\ on\ hire|passepied\ ticket\ benefits\ on\ hire|passepied\ ticket\ benefit\ at\ hire|passepied\ ticket\ benefits\ at\ hire|passepied\ ticket\ benefit\ upon\ hiring|passepied\ ticket\ benefits\ upon\ hiring|passepied\ ticket\ benefit\ when\ hired|passepied\ ticket\ benefits\ when\ hired|passepied\ ticket\ benefit\ after\ hiring|passepied\ ticket\ benefits\ after\ hiring|passepied\ ticket\ benefit\ upon\ starting|passepied\ ticket\ benefits\ upon\ starting|passepied\ ticket\ benefit\ on\ starting|passepied\ ticket\ benefits\ on\ starting|passepied\ ticket\ benefit\ upon\ joining\ us|passepied\ ticket\ benefits\ upon\ joining\ us|passepied\ ticket\ benefit\ upon\ employment|passepied\ ticket\ benefits\ upon\ employment|passepied\ ticket\ benefit\ on\ employment|passepied\ ticket\ benefits\ on\ employment|passepied\ ticket\ benefit\ from\ hire|passepied\ ticket\ benefits\ from\ hire|passepied\ ticket\ benefit\ upon\ onboarding|passepied\ ticket\ benefits\ upon\ onboarding|passepied\ ticket\ benefit\ after\ onboarding|passepied\ ticket\ benefits\ after\ onboarding|passepied\ ticket\ benefit\ upon\ acceptance|passepied\ ticket\ benefits\ upon\ acceptance|passepied\ ticket\ benefit\ on\ acceptance|passepied\ ticket\ benefits\ on\ acceptance|a\ passepied\ ticket\ benefit\ upon\ hire|the\ passepied\ ticket\ benefit\ upon\ hire|passepied\-ticket\-benefit\ upon\ hire|passepied\-ticket\-benefits\ upon\ hire|passepied\ ticket\ benefit\ effective\ immediately|passepied\ ticket\ benefits\ effective\ immediately|passepied\ ticket\ benefit\ effective\ on\ hire|passepied\ ticket\ benefits\ effective\ on\ hire|passepied\ ticket\ benefit\ effective\ upon\ hire|passepied\ ticket\ benefits\ effective\ upon\ hire|passepied\ ticket\ benefit\ starting\ immediately|passepied\ ticket\ benefits\ starting\ immediately|passepied\ ticket\ benefit\ available\ immediately|passepied\ ticket\ benefits\ available\ immediately|passepied\ ticket\ benefit\ from\ the\ start|passepied\ ticket\ benefits\ from\ the\ start|passepied\ ticket\ benefit\ right\ away|passepied\ ticket\ benefits\ right\ away|passepied\ ticket\ benefit\ on\ day\ one|passepied\ ticket\ benefits\ on\ day\ one|passepied\ ticket\ benefit\ from\ your\ first\ day|passepied\ ticket\ benefits\ from\ your\ first\ day|passepied\ ticket\ benefit\ on\ your\ first\ day|passepied\ ticket\ benefits\ on\ your\ first\ day|passepied\ ticket\ benefit\ from\ your\ start\ date|passepied\ ticket\ benefits\ from\ your\ start\ date|passepied\ ticket\ benefit\ on\ your\ start\ date|passepied\ ticket\ benefits\ on\ your\ start\ date|passepied\ ticket\ benefit\ upon\ your\ start\ date|passepied\ ticket\ benefits\ upon\ your\ start\ date|passepied\ ticket\ benefit\ effective\ day\ one|passepied\ ticket\ benefits\ effective\ day\ one|passepied\ ticket\ benefit\ starting\ day\ 1|passepied\ ticket\ benefits\ starting\ day\ 1|passepied\ ticket\ benefit\ from\ the\ first\ day|passepied\ ticket\ benefits\ from\ the\ first\ day|a\ passepied\ ticket\ benefit\ effective\ immediately|the\ passepied\ ticket\ benefit\ effective\ immediately|passepied\-ticket\-benefit\ effective\ immediately|passepied\-ticket\-benefits\ effective\ immediately|passepied\ ticket\ benefit\ on\ request|passepied\ ticket\ benefits\ on\ request|passepied\ ticket\ benefit\ upon\ request|passepied\ ticket\ benefits\ upon\ request|passepied\ ticket\ benefit\ by\ request|passepied\ ticket\ benefits\ by\ request|passepied\ ticket\ benefit\ available\ on\ request|passepied\ ticket\ benefits\ available\ on\ request|passepied\ ticket\ benefit\ available\ upon\ request|passepied\ ticket\ benefits\ available\ upon\ request|passepied\ ticket\ benefit\ on\ demand|passepied\ ticket\ benefits\ on\ demand|passepied\ ticket\ benefit\ upon\ demand|passepied\ ticket\ benefits\ upon\ demand|passepied\ ticket\ benefit\ by\ demand|passepied\ ticket\ benefits\ by\ demand|passepied\ ticket\ benefit\ available\ on\ demand|passepied\ ticket\ benefits\ available\ on\ demand|passepied\ ticket\ benefit\ when\ requested|passepied\ ticket\ benefits\ when\ requested|passepied\ ticket\ benefit\ if\ requested|passepied\ ticket\ benefits\ if\ requested|passepied\ ticket\ benefit\ as\ requested|passepied\ ticket\ benefits\ as\ requested|passepied\ ticket\ benefit\ on\ application|passepied\ ticket\ benefits\ on\ application|passepied\ ticket\ benefit\ upon\ application|passepied\ ticket\ benefits\ upon\ application|passepied\ ticket\ benefit\ by\ application|passepied\ ticket\ benefits\ by\ application|passepied\ ticket\ benefit\ when\ you\ apply|passepied\ ticket\ benefits\ when\ you\ apply|a\ passepied\ ticket\ benefit\ on\ request|the\ passepied\ ticket\ benefit\ on\ request|passepied\-ticket\-benefit\ on\ request|passepied\-ticket\-benefits\ on\ request)[.!)]?$/.test(x));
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
