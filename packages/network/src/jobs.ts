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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:pelota\ voucher\ benefit|pelota\ voucher\ benefit\ program|pelota\ voucher\ provided\ benefit|pelota\ voucher\ allowance\ benefit|pelota\ voucher\ stipend\ benefit|pelota\ voucher\ coverage\ benefit|pelota\ voucher\ perk\ benefit\ program|pelota\ voucher\ access\ benefit\ program|pelota\ voucher\ benefit\ provided|employee\ pelota\ voucher\ benefit|pelota\ voucher\ benefit\ program\ provided|pelota\ voucher\ benefits|pelota\ voucher\ benefit\ included|pelota\ voucher\ benefit\ package|includes\ pelota\ voucher\ benefit|free\ pelota\ voucher\ benefit|pelota\ voucher\ benefit\-program|pelota\-voucher\ benefit\-program|pelota\ voucher\ benefit\ plan|pelota\ voucher\ benefit\ offered|pelota\ voucher\ benefits\ program|pelota\ voucher\-benefit|pelota\-voucher\ benefit|pelota\-voucher\-benefit|pelota\ voucher\-benefit\ program|pelota\ voucher\ benefits\ package|employee\ pelota\ voucher\ benefits|pelota\ voucher\ benefits\ included|pelota\-voucher\ benefits|pelota\ voucher\ benefits\ plan|pelota\ voucher\ benefits\ offered|includes\ pelota\ voucher\ benefits|free\ pelota\ voucher\ benefits|a\ pelota\ voucher\ benefit|the\ pelota\ voucher\ benefit|\(pelota\ voucher\ benefit\)|pelota\ voucher\ benefit\?|pelota\ voucher\ benefit:|pelota\ voucher\ benefits\ program\ provided|pelota–voucher\ benefit|a\ pelota\ voucher\ benefits|the\ pelota\ voucher\ benefits|free\ pelota\ voucher\ benefits\ program|includes\ pelota\ voucher\ benefit\ program|free\ pelota\ voucher\ benefit\ program|pelota\ voucher\ benefit\ available|pelota\ voucher\ benefits\ available|employee\ pelota\ voucher\ benefits\ program|our\ pelota\ voucher\ benefit|with\ pelota\ voucher\ benefit|pelota\ voucher–benefit|pelota\ voucher\ benefit\ for\ employees|pelota\ voucher\ benefits\ for\ employees|pelota\ voucher\ benefit\ for\ all\ employees|pelota\ voucher\ benefit\ for\ staff|pelota\ voucher\ benefits\ for\ staff|pelota\ voucher\ benefit\ for\ all\ staff|pelota\ voucher\ benefits\ for\ all\ staff|pelota—voucher\ benefit|pelota\ voucher—benefit|pelota—voucher\ benefits|pelota\ voucher—benefits|pelota–voucher\ benefits|pelota\ voucher–benefits|pelota\ voucher\-benefits|pelota\-voucher\-benefits|pelota\ voucher\-benefits\ program|pelota\-voucher\ benefits\ program|pelota\ voucher\ benefits\ for\ all\ employees|pelota\-voucher\ benefit\ program|pelota\-voucher\ benefit\ plan|pelota\-voucher\ benefits\ plan|pelota\ voucher\ benefit\ programs|pelota\ voucher\ benefits\ programs|pelota\ voucher\ benefits\-program|pelota–voucher\ benefit\ program|pelota—voucher\ benefit\ program|a\ pelota\ voucher\ benefit\ program|the\ pelota\ voucher\ benefit\ program|a\ pelota\ voucher\ benefits\ program|pelota–voucher–benefit|pelota–voucher–benefits|pelota—voucher—benefit|pelota\ voucher\ benefit\ for\ team|pelota\ voucher\ benefits\ for\ team|pelota\ voucher\ benefit\ for\ the\ team|pelota\ voucher\ benefits\ for\ the\ team|including\ pelota\ voucher\ benefit|including\ pelota\ voucher\ benefits|includes\ a\ pelota\ voucher\ benefit|includes\ the\ pelota\ voucher\ benefit|including\ a\ pelota\ voucher\ benefit|including\ the\ pelota\ voucher\ benefit|your\ pelota\ voucher\ benefit|pelota\ voucher\ benefit\ packages|pelota\ voucher\ benefit\ plans|pelota\ voucher\ benefits\ packages|pelota\ voucher\ benefits\ plans|pelota\ voucher\ benefit\ for\ everyone|pelota\ voucher\ benefits\ for\ everyone|pelota\ voucher\ benefit\ for\ members|pelota\ voucher\ benefit\ for\ workers|pelota—voucher—benefits|pelota\ voucher\ benefit\ for\ team\ members|pelota\ voucher\ benefits\ for\ team\ members|pelota\ voucher\ benefit\ for\ colleagues|pelota\ voucher\ benefits\ for\ colleagues|pelota\ voucher\ benefit\ for\ teammates|pelota\ voucher\ benefits\ for\ teammates|pelota\ voucher\ benefits\ for\ workers|pelota\ voucher\ benefit\ for\ all\ workers|pelota\ voucher\ benefit\ for\ personnel|pelota\ voucher\ benefits\ for\ personnel|pelota\ voucher\ benefits\ for\ all\ workers|pelota\ voucher\ benefit\ for\ all\ teammates|pelota\ voucher\ benefit\ for\ all\ personnel|pelota\ voucher\ benefits\ for\ all\ members|pelota\ voucher\ benefit\ for\ all\ members|pelota\ voucher\ benefit\ program\ for\ employees|pelota\ voucher\ benefits\ program\ for\ employees|pelota\ voucher\ benefit\ plan\ for\ staff|pelota\ voucher\ benefits\ plan\ for\ staff|pelota\ voucher\ benefit\ program\ for\ staff|pelota\ voucher\ benefit\ plan\ for\ employees|pelota\ voucher\ benefits\ program\ for\ staff|pelota\ voucher\ benefits\ plan\ for\ employees|pelota\ voucher\ benefit\ for\ our\ staff|pelota\ voucher\ benefits\ for\ our\ staff|pelota\ voucher\ benefit\ for\ our\ team|pelota\ voucher\ benefits\ for\ our\ team|pelota\ voucher\ benefit\ for\ our\ employees|employee\ pelota\ voucher\ benefit\ program|employee\ pelota\ voucher\ benefit\ plan|employees\ pelota\ voucher\ benefit\ program|staff\ pelota\ voucher\ benefit\ program|monthly\ pelota\ voucher\ benefit|monthly\ pelota\ voucher\ benefits|monthly\ pelota\ voucher\ benefit\ program|monthly\ pelota\ voucher\ benefits\ program|monthly\ pelota\ voucher\ benefit\ plan|monthly\ pelota\ voucher\ benefits\ plan|free\ pelota\ voucher\ benefit\ plan|free\ pelota\ voucher\ benefits\ plan|pelota\ voucher\ benefit\ plan\ provided|pelota\ voucher\ benefits\ plan\ provided|pelota\ voucher\ benefit\ package\ provided|our\ pelota\ voucher\ benefits|pelota\-voucher\ benefit\ for\ staff|pelota\-voucher\ benefits\ for\ staff|pelota\-voucher\ benefit\ for\ employees|pelota\-voucher\ benefit\ for\ team|pelota\-voucher\ benefit\ for\ all\ employees|pelota\-voucher\ benefit\ for\ all\ staff|pelota\ voucher\ benefit\ for\ contractors|pelota\ voucher\ benefits\ for\ contractors|pelota\ voucher\ benefit\ scheme|pelota\ voucher\ benefits\ scheme|a\ pelota\-voucher\-benefit|a\ pelota\-voucher\ benefit|a\ pelota\ voucher\-benefit|the\ pelota\-voucher\-benefit|the\ pelota\-voucher\ benefits|the\ pelota\ voucher\-benefits|the\ pelota\-voucher\-benefits|pelota\-voucher\ benefits\ programs|pelota\-voucher\-benefits\ programs|pelota\ voucher\-benefits\ programs|annual\ pelota\ voucher\ benefit|annual\ pelota\ voucher\ benefits|annual\ pelota\ voucher\ benefit\ program|annual\ pelota\ voucher\ benefit\ plan|pelota\ voucher\ benefit\ for\ interns|pelota\ voucher\ benefits\ for\ interns|pelota\ voucher\ benefit\ program\ for\ interns|generous\ pelota\ voucher\ benefit|generous\ pelota\ voucher\ benefits|pelota\ voucher\ benefit\ for\ you|pelota\ voucher\ benefits\ for\ you|with\ a\ pelota\ voucher\ benefit|with\ a\ pelota\ voucher\ benefits|pelota\ voucher\ benefit\ program\ for\ team|pelota\ voucher\ benefits\ program\ for\ team|pelota\ voucher\ benefit\ plan\ for\ team|pelota\ voucher\ benefits\ plan\ for\ team|pelota\ voucher\ benefit\ program\ for\ the\ team|pelota\ voucher\ benefit\ plan\ for\ the\ team|pelota\ voucher\ benefit\ program\ for\ our\ team|pelota\ voucher\ benefit\ plan\ for\ our\ team|pelota\ voucher\ benefit\ package\ for\ team|pelota\ voucher\ benefits\ package\ for\ team|pelota\ voucher\ benefit\ programs\ for\ team|pelota\ voucher\ benefit\ plans\ for\ team|pelota\ voucher\ benefit\ for\ new\ hires|pelota\ voucher\ benefits\ for\ new\ hires|pelota\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ pelota\ voucher\ benefit|quarterly\ pelota\ voucher\ benefits|quarterly\ pelota\ voucher\ benefit\ program|quarterly\ pelota\ voucher\ benefit\ plan|pelota\ vouchers\ benefit|pelota\ vouchers\ benefits|pelota\ voucher\ benefit\ monthly|pelota\ voucher\ benefits\ monthly|wellness\ pelota\ voucher\ benefit|pelota\ voucher\ benefit\.\.\.|pelota\ voucher\ benefit\ program\ for\ all\ employees|pelota\ voucher\ benefit\ plan\ for\ all\ staff|pelota\ voucher\ benefit\ package\ for\ employees|pelota\ voucher\ benefit\ program\ for\ contractors|pelota\ voucher\ benefit\ scheme\ for\ employees|pelota\ voucher\ benefit\ for\ all\ team\ members|pelota\ voucher\ benefit\ available\ for\ employees|pelota\ voucher\ benefit\ included\ for\ staff|pelota\ voucher\ benefit\ stipend|pelota\ voucher\ benefit\ of\ \$100|pelota\ voucher\ benefits\ program\ for\ all\ employees|pelota\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ pelota\ voucher\ benefit|free\ monthly\ pelota\ voucher\ benefits|monthly\ free\ pelota\ voucher\ benefit|free\ weekly\ pelota\ voucher\ benefit|free\ annual\ pelota\ voucher\ benefit|free\ quarterly\ pelota\ voucher\ benefit|weekly\ pelota\ voucher\ benefit|weekly\ pelota\ voucher\ benefits|daily\ pelota\ voucher\ benefit|daily\ pelota\ voucher\ benefits|generous\ pelota\ voucher\ benefit\ program|generous\ pelota\ voucher\ benefits\ program|generous\ pelota\ voucher\ benefit\ plan|generous\ pelota\ voucher\ benefit\ package|monthly\ pelota\ voucher\ benefit\ package|monthly\ pelota\ voucher\ benefits\ package|annual\ pelota\ voucher\ benefit\ package|quarterly\ pelota\ voucher\ benefit\ package|weekly\ pelota\ voucher\ benefit\ package|monthly\ pelota\ voucher\ stipend\ benefit|pelota\ voucher\ benefit\ entitlement|pelota\ voucher\ benefits\ entitlement|pelota\ voucher\ benefit\ offer|pelota\ voucher\ benefits\ offer|pelota\ voucher\ benefit\ perk|pelota\ voucher\ benefits\ perk|pelota\ voucher\ benefit\ available\ for\ staff|pelota\ voucher\ benefit\ \(included\)|pelota\ voucher\ benefits\ \(included\)|free\ pelota\ voucher\ benefit\ for\ staff|free\ pelota\ voucher\ benefits\ for\ staff|free\ pelota\ voucher\ benefit\ for\ employees|free\ pelota\ voucher\ benefits\ for\ employees|free\ pelota\ voucher\ benefit\ for\ team|free\ pelota\ voucher\ benefit\ for\ all\ staff|free\ pelota\ voucher\ benefit\ for\ our\ staff|free\ pelota\ voucher\ benefit\ for\ our\ team|our\ pelota\ voucher\ benefit\ program|our\ pelota\ voucher\ benefits\ program|our\ pelota\ voucher\ benefit\ plan|our\ pelota\ voucher\ benefits\ plan|our\ pelota\ voucher\ benefit\ package|our\ pelota\ voucher\ benefits\ package|your\ pelota\ voucher\ benefit\ program|your\ pelota\ voucher\ benefit\ plan|pelota\ voucher\ benefit\ for\ remote\ staff|pelota\ voucher\ benefits\ for\ remote\ staff|pelota\ voucher\ benefit\ for\ remote\ employees|pelota\ voucher\ benefits\ for\ remote\ employees|pelota\ voucher\ benefit\ for\ remote\ team|pelota\ voucher\ benefit\ for\ remote\ workers|pelota\ voucher\ benefit\ for\ remote\ team\ members|remote\ pelota\ voucher\ benefit|remote\ pelota\ voucher\ benefits|remote\ pelota\ voucher\ benefit\ program|pelota\ voucher\ benefit\ for\ hybrid\ staff|pelota\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ pelota\ voucher\ benefit|pelota\ voucher\ benefit\ for\ on\-site\ staff|staff\ pelota\ voucher\ benefit|staff\ pelota\ voucher\ benefits|pelota\ voucher\ benefit\ schemes|pelota\ voucher\ benefits\ schemes|pelota\ voucher\ benefit\ of\ \$50|pelota\ voucher\ benefits\ of\ \$50|pelota\ voucher\ benefit\ of\ \$25|pelota\ voucher\ benefit\ of\ \$200|monthly\ free\ pelota\ voucher\ benefits|free\ monthly\ pelota\ voucher\ benefit\ program|with\ pelota\ voucher\ benefits|with\ the\ pelota\ voucher\ benefit|with\ the\ pelota\ voucher\ benefits|our\ pelota\ voucher\ benefit\ for\ staff|our\ pelota\ voucher\ benefits\ for\ staff|our\ pelota\ voucher\ benefit\ for\ employees|our\ pelota\ voucher\ benefit\ for\ team|your\ pelota\ voucher\ benefit\ for\ staff|pelota\ voucher\ benefits\ provided|pelota\ voucher\ benefit\ provided\ for\ staff|weekly\ pelota\ voucher\ benefit\ program|weekly\ pelota\ voucher\ benefits\ program|weekly\ pelota\ voucher\ benefit\ plan|daily\ pelota\ voucher\ benefit\ program|pelota\ voucher\ benefit\ for\ part\-timers|pelota\ voucher\ benefits\ for\ part\-timers|pelota\ voucher\ benefit\ for\ part\-time\ staff|pelota\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ pelota\ voucher\ benefit|complimentary\ pelota\ voucher\ benefits|pelota\ voucher\ benefit\ for\ vendors|pelota\ voucher\ benefits\ for\ vendors|pelota\ voucher\ benefit\ onsite|pelota\ voucher\ benefits\ onsite|pelota\ voucher\ benefit\ on\-site|pelota\ voucher\ benefit\ for\ seasonal\ staff|pelota\ voucher\ benefits\ for\ seasonal\ staff|pelota\ voucher\ benefit\ for\ temporary\ staff|pelota\ voucher\ benefits\ for\ temporary\ staff|pelota\ voucher\ benefit\ for\ contract\ staff|pelota\ voucher\ benefits\ for\ contract\ staff|pelota\ voucher\ benefits\ for\ on\-site\ staff|pelota\ voucher\ benefits\ for\ on\-site\ employees|pelota\ voucher\ benefits\ for\ hybrid\ staff|pelota\ voucher\ benefits\ for\ hybrid\ employees|pelota\ voucher\ benefit\ for\ hybrid\ team|pelota\ voucher\ benefits\ for\ hybrid\ team|pelota\ voucher\ benefits\ for\ remote\ workers|pelota\ voucher\ benefit\ for\ on\-site\ team|pelota\ voucher\ benefits\ for\ on\-site\ team|pelota\ voucher\ benefit\ for\ on\-site\ workers|pelota\ voucher\ benefits\ for\ on\-site\ workers|pelota\ voucher\ benefit\ included\ for\ everyone|pelota\ voucher\ benefits\ included\ for\ everyone|pelota\ voucher\ benefit\ \(free\)|pelota\ voucher\ benefits\ \(free\)|pelota\ voucher\ benefit\ for\ seasonal\ employees|pelota\ voucher\ benefit\ for\ temporary\ employees|seasonal\ pelota\ voucher\ benefit|temporary\ pelota\ voucher\ benefit|pelota\ voucher\ benefit\ for\ seasonal\ workers|pelota\ voucher\ benefits\ for\ seasonal\ workers|pelota\ voucher\ benefit\ for\ contract\ workers|pelota\ voucher\ benefits\ for\ contract\ workers|pelota\ voucher\ benefit\ for\ hybrid\ workers|pelota\ voucher\ benefits\ for\ hybrid\ workers|pelota\ voucher\ benefit\ options|pelota\ voucher\ benefits\ options|pelota\ voucher\ benefit\ option|pelota\ voucher\ benefit\ for\ volunteers|pelota\ voucher\ benefits\ for\ volunteers|pelota\ voucher\ benefits\?|pelota\ voucher\ benefits:|pelota\ voucher\ benefits\.|pelota\ voucher\ benefits!|pelota\ voucher\ benefits\)|pelota\ voucher\ benefit\ included\ for\ all|employees\ pelota\ voucher\ benefit|employees\ pelota\ voucher\ benefits|a\ pelota\ voucher\ benefit\ for\ employees|a\ pelota\ voucher\ benefit\ for\ staff|the\ pelota\ voucher\ benefit\ for\ employees|the\ pelota\ voucher\ benefit\ for\ staff|pelota\ voucher\ benefit\ for\ the\ whole\ team|pelota\ voucher\ benefits\ for\ the\ whole\ team|pelota\ voucher\ benefit\ for\ everybody|pelota\ voucher\ benefits\ for\ everybody|paid\ pelota\ voucher\ benefit|paid\ pelota\ voucher\ benefits|pelota\ voucher\ benefit\ reimbursement|pelota\ voucher\ benefits\ reimbursement|pelota\ voucher\ benefit\ for\ new\ staff|pelota\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ pelota\ voucher\ benefit|includes\ generous\ pelota\ voucher\ benefit|pelota\ voucher\ benefit\ for\ new\ employees|pelota\ voucher\ benefits\ for\ new\ employees|pelota\ voucher\ benefit\ for\ all|pelota\ voucher\ benefits\ for\ all|pelota\ voucher\ benefit\ for\ the\ staff|pelota\ voucher\ benefits\ for\ the\ staff|pelota\ voucher\ benefit\ for\ the\ employees|pelota\ voucher\ benefits\ for\ the\ employees|pelota\ voucher\ benefit\ for\ people|pelota\ voucher\ benefits\ for\ people|pelota\ voucher\ benefit\ for\ the\ office|pelota\ voucher\ benefits\ for\ the\ office|offers\ pelota\ voucher\ benefit|offers\ pelota\ voucher\ benefits|pelota\ voucher\ benefit\ at\ no\ cost|pelota\ voucher\ benefits\ at\ no\ cost|pelota\ voucher\ benefit\ annually|pelota\ voucher\ benefits\ annually|pelota\ voucher\ benefit\ yearly|pelota\ voucher\ benefits\ yearly|pelota\ voucher\ benefit\ for\ staff\ members|pelota\ voucher\ benefits\ for\ staff\ members|pelota\ voucher\ benefit\ of\ \$75|pelota\ voucher\ benefit\ of\ \$150|pelota\ voucher\ benefit\ of\ \$1000|yearly\ pelota\ voucher\ benefit|yearly\ pelota\ voucher\ benefits|we\ offer\ a\ pelota\ voucher\ benefit|we\ offer\ pelota\ voucher\ benefit|pelota\ voucher\ benefit\ applies|pelota\ voucher\ benefits\ apply|pelota\ voucher\ benefit\ eligibility|pelota\ voucher\ benefits\ eligibility|pelota\ voucher\ benefit\ for\ freelancers|pelota\ voucher\ benefits\ for\ freelancers|pelota\ voucher\ benefit\ for\ gig\ workers|pelota\ voucher\ benefit\ for\ shift\ workers|pelota\ voucher\ benefit\ for\ night\ staff|pelota\ voucher\ benefit\ for\ weekend\ staff|pelota\ voucher\ benefit\ for\ hourly\ staff|pelota\ voucher\ benefit\ for\ managers|pelota\ voucher\ benefit\ for\ directors|pelota\ voucher\ benefit\ for\ drivers|pelota\ voucher\ benefit\ for\ nurses|pelota\ voucher\ benefit\ for\ trainees|pelota\ voucher\ benefit\ for\ part\-time\ workers|pelota\ voucher\ benefits\ for\ part\-time\ workers|pelota\ voucher\ benefit\ for\ full\-time\ workers|pelota\ voucher\ benefits\ for\ full\-time\ workers|pelota\ voucher\ benefit\ for\ our\ contractors|pelota\ voucher\ benefits\ for\ our\ contractors|pelota\ voucher\ benefit\ of\ \$250|pelota\ voucher\ benefit\ of\ \$300|pelota\ voucher\ benefit\ worth\ \$100|pelota\ voucher\ benefit\ worth\ \$500|pelota\ voucher\ benefit\ up\ to\ \$100|pelota\ voucher\ benefits\ up\ to\ \$100|pelota\ voucher\ benefit\ \(monthly\)|pelota\ voucher\ benefits\ \(monthly\)|pelota\ voucher\ benefit\ \(remote\)|pelota\ voucher\ benefit\ \(for\ employees\)|pelota\ voucher\ benefit\ subsidy|pelota\ voucher\ benefit\ discount|pelota\ voucher\ benefit\ voucher|subsidized\ pelota\ voucher\ benefit|subsidized\ pelota\ voucher\ benefits|company\ pelota\ voucher\ benefit|company\ pelota\ voucher\ benefits|pelota\ voucher\ benefit\ –\ program|pelota\ voucher\ benefit\ –\ included|pelota\ voucher\ benefit!!|pelota\ voucher\ benefits!!|pelota\ voucher\ benefit!\?|pelota\ voucher\ benefit\ for\ students|pelota\ voucher\ benefits\ for\ students|pelota\ voucher\ benefit\ for\ learners|pelota\ voucher\ benefits\ for\ learners|pelota\ voucher\ benefit\ for\ pupils|pelota\ voucher\ benefit\ for\ teachers|pelota\ voucher\ benefit\ for\ parents|pelota\ voucher\ benefit\ for\ graduates|pelota\ voucher\ benefit\ for\ alumni|pelota\ voucher\ benefit\ for\ a\ student|student\ pelota\ voucher\ benefit|student\ pelota\ voucher\ benefits|pelota\ voucher\ benefit\ credit|pelota\ voucher\ benefits\ credit|pelota\ voucher\ benefit\ credits|pelota\ voucher\ benefit\ worth\ \$250|pelota\ voucher\ benefits\ worth\ \$250|pelota\ voucher\ benefit\ worth\ \$50|pelota\ voucher\ benefit\ worth\ \$200|pelota\ voucher\ benefit\ worth\ \$75|pelota\ voucher\ benefit\ worth\ \$150|pelota\ voucher\ benefit\ of\ \$500|pelota\ voucher\ benefits\ of\ \$500|pelota\ voucher\ benefit\ up\ to\ \$250|pelota\ voucher\ benefits\ up\ to\ \$250|pelota\ voucher\ benefit\ allowance|pelota\ voucher\ benefits\ allowance|pelota\ voucher\ benefit\ cashback|pelota\ voucher\ benefit\ rebate|pelota\ voucher\ benefit\ refund|pelota\ voucher\ benefit\-programs|pelota\ voucher\ benefits\-programs|pelota\ voucher\ benefit\-plans|pelota\ voucher\ benefit\-packages|pelota\ voucher\ benefit–program|pelota\ voucher\ benefit–programs|pelota\ voucher\ benefit–plan|pelota\ voucher\ benefit–plans|pelota\ voucher\ benefit–package|pelota\ voucher\ benefit–packages|pelota\ voucher\ benefits–program|pelota\ voucher\ benefits–programs|pelota\ voucher\ benefit—program|pelota\ voucher\ benefit—programs|pelota\ voucher\ benefit—plan|pelota\ voucher\ benefit—package|pelota\ voucher\ benefit\ \(staff\)|pelota\ voucher\ benefits\ \(staff\)|pelota\ voucher\ benefit\ \(employees\)|pelota\ voucher\ benefit\ \(team\)|pelota\ voucher\ benefit\ \(all\ staff\)|pelota\ voucher\ benefit\ \(everyone\)|pelota\ voucher\ benefit\ \(for\ staff\)|no\ pelota\ voucher\ benefit|no\ pelota\ voucher\ benefits|pelota\ voucher\ benefit\ policy|pelota\ voucher\ benefits\ policy|pelota\ voucher\ benefit\ policies|pelota\ voucher\ benefits–plan|pelota\ voucher\ benefits–plans|pelota\ voucher\ benefits–package|pelota\ voucher\ benefits–packages|pelota\ voucher\ benefits—program|pelota\ voucher\ benefits—programs|pelota\ voucher\ benefits—plan|pelota\ voucher\ benefits—plans|pelota\ voucher\ benefits—package|pelota\ voucher\ benefits—packages|pelota\ voucher\ benefit—plans|pelota\ voucher\ benefit—packages|pelota\ voucher\ benefit\-perk|pelota\ voucher\ benefit\-perks|pelota\ voucher\ benefits\-perk|pelota\ voucher\ benefit\-scheme|pelota\ voucher\ benefit\-schemes|pelota\ voucher\ benefit\-option|pelota\ voucher\ benefit\-options|pelota\ voucher\ benefit\-policy|pelota\ voucher\ benefit\-policies|pelota\ voucher\ benefit\-entitlement|pelota\ voucher\ benefit\-reimbursement|pelota\ voucher\ benefit\-stipend|pelota\ voucher\ benefit\-allowance|a\ pelota\ voucher\ benefit\ plan|a\ pelota\ voucher\ benefit\ plans|a\ pelota\ voucher\ benefit\ package|a\ pelota\ voucher\ benefit\ packages|a\ pelota\ voucher\ benefits\ plan|a\ pelota\ voucher\ benefits\ package|a\ pelota\ voucher\ benefit\ perk|a\ pelota\ voucher\ benefit\ scheme|a\ pelota\ voucher\ benefit\ policy|the\ pelota\ voucher\ benefit\ plan|the\ pelota\ voucher\ benefit\ package|the\ pelota\ voucher\ benefits\ plan|the\ pelota\ voucher\ benefits\ package|the\ pelota\ voucher\ benefit\ perk|the\ pelota\ voucher\ benefit\ scheme|pelota\ voucher\ benefit\ today|pelota\ voucher\ benefits\ today|pelota\ voucher\ benefit\ now|pelota\ voucher\ benefits\ now|pelota\ voucher\ benefit\ plan\ today|pelota\ voucher\ benefit\ program\ today|pelota\ voucher\ benefit\ of\ \$400|pelota\ voucher\ benefits\ of\ \$400|pelota\ voucher\ benefit\ worth\ \$400|pelota\ voucher\ benefits\ worth\ \$400|pelota\ voucher\ benefit\ up\ to\ \$400|pelota\ voucher\ benefits\ up\ to\ \$400|pelota\ voucher\ benefit\ of\ \$600|pelota\ voucher\ benefits\ of\ \$600|pelota\ voucher\ benefit\ worth\ \$600|pelota\ voucher\ benefits\ worth\ \$600|pelota\ voucher\ benefit\ up\ to\ \$600|pelota\ voucher\ benefits\ up\ to\ \$600|pelota\ voucher\ benefit\ of\ \$800|pelota\ voucher\ benefits\ of\ \$800|pelota\ voucher\ benefit\ worth\ \$800|pelota\ voucher\ benefits\ worth\ \$800|pelota\ voucher\ benefit\ up\ to\ \$800|pelota\ voucher\ benefits\ up\ to\ \$800|pelota\ voucher\ benefit\ for\ dads|pelota\ voucher\ benefits\ for\ dads|pelota\ voucher\ benefit\ for\ fathers|pelota\ voucher\ benefits\ for\ fathers|pelota\ voucher\ benefits\ for\ parents|pelota\ voucher\ benefit\ for\ crew|pelota\ voucher\ benefits\ for\ crew|pelota\ voucher\ benefit\ for\ aides|pelota\ voucher\ benefits\ for\ aides|pelota\ voucher\ benefit\ for\ temps|pelota\ voucher\ benefits\ for\ temps|pelota\ voucher\ benefit\ for\ helpers|pelota\ voucher\ benefits\ for\ helpers|pelota\ voucher\ benefit\ for\ apprentices|pelota\ voucher\ benefits\ for\ apprentices|pelota\ voucher\ benefit\ for\ applicants|pelota\ voucher\ benefits\ for\ applicants|pelota\ voucher\ benefit\ for\ candidates|pelota\ voucher\ benefits\ for\ candidates|pelota\ voucher\ benefit\ for\ executives|pelota\ voucher\ benefits\ for\ executives|pelota\ voucher\ benefit\ bonus|pelota\ voucher\ benefits\ bonus|pelota\ voucher\ benefit\ grant|pelota\ voucher\ benefits\ grant|pelota\ voucher\ benefit\ points|pelota\ voucher\ benefits\ points|pelota\ voucher\ benefit\ reward|pelota\ voucher\ benefits\ reward|pelota\ voucher\ benefit\ coverage|pelota\ voucher\ benefits\ coverage|pelota\ voucher\ benefit\ fund|pelota\ voucher\ benefits\ fund|pelota\ voucher\ benefit\ support|pelota\ voucher\ benefits\ support|additional\ pelota\ voucher\ benefit|additional\ pelota\ voucher\ benefits|extra\ pelota\ voucher\ benefit|extra\ pelota\ voucher\ benefits|pelota\ voucher\ benefit\ \$400|pelota\ voucher\ benefits\ \$400|pelota\ voucher\ benefit\ \$600|pelota\ voucher\ benefits\ \$600|pelota\ voucher\ benefit\ \$800|pelota\ voucher\ benefits\ \$800|pelota\ voucher\ benefit\ \$900|pelota\ voucher\ benefits\ \$900|pelota\ voucher\ benefit\ of\ \$900|pelota\ voucher\ benefits\ of\ \$900|pelota\ voucher\ benefit\ worth\ \$900|pelota\ voucher\ benefits\ worth\ \$900|pelota\ voucher\ benefit\ up\ to\ \$900|pelota\ voucher\ benefits\ up\ to\ \$900|pelota\ voucher\ benefit\ for\ moms|pelota\ voucher\ benefits\ for\ moms|pelota\ voucher\ benefit\ for\ mothers|pelota\ voucher\ benefits\ for\ mothers|pelota\ voucher\ benefit\ for\ kids|pelota\ voucher\ benefits\ for\ kids|pelota\ voucher\ benefit\ for\ children|pelota\ voucher\ benefits\ for\ children|pelota\ voucher\ benefit\ for\ seniors|pelota\ voucher\ benefits\ for\ seniors|pelota\ voucher\ benefit\ for\ retirees|pelota\ voucher\ benefits\ for\ retirees|pelota\ voucher\ benefit\ for\ veterans|pelota\ voucher\ benefits\ for\ veterans|pelota\ voucher\ benefit\ for\ spouses|pelota\ voucher\ benefits\ for\ spouses|pelota\ voucher\ benefit\ for\ partners|pelota\ voucher\ benefits\ for\ partners|pelota\ voucher\ benefit\ for\ families|pelota\ voucher\ benefits\ for\ families|pelota\ voucher\ benefit\ for\ dependents|pelota\ voucher\ benefits\ for\ dependents|pelota\ voucher\ benefit\ card|pelota\ voucher\ benefits\ card|pelota\ voucher\ benefit\ pass|pelota\ voucher\ benefits\ pass|pelota\ voucher\ benefit\ access|pelota\ voucher\ benefits\ access|pelota\ voucher\ benefit\ entry|pelota\ voucher\ benefits\ entry|pelota\ voucher\ benefit\ \$1000|pelota\ voucher\ benefits\ \$1000|pelota\ voucher\ benefit\ worth\ \$1000|pelota\ voucher\ benefits\ worth\ \$1000|pelota\ voucher\ benefit\ up\ to\ \$1000|pelota\ voucher\ benefits\ up\ to\ \$1000|pelota\ voucher\ benefit\ \$125|pelota\ voucher\ benefits\ \$125|pelota\ voucher\ benefit\ \$175|pelota\ voucher\ benefits\ \$175|pelota\ voucher\ benefit\ for\ grandparents|pelota\ voucher\ benefits\ for\ grandparents|pelota\ voucher\ benefit\ for\ toddlers|pelota\ voucher\ benefits\ for\ toddlers|pelota\ voucher\ benefit\ for\ infants|pelota\ voucher\ benefits\ for\ infants|pelota\ voucher\ benefit\ for\ babies|pelota\ voucher\ benefits\ for\ babies|pelota\ voucher\ benefit\ for\ teens|pelota\ voucher\ benefits\ for\ teens|pelota\ voucher\ benefit\ for\ teenagers|pelota\ voucher\ benefits\ for\ teenagers|pelota\ voucher\ benefit\ for\ adults|pelota\ voucher\ benefits\ for\ adults|pelota\ voucher\ benefit\ for\ women|pelota\ voucher\ benefits\ for\ women|pelota\ voucher\ benefit\ for\ men|pelota\ voucher\ benefits\ for\ men|pelota\ voucher\ benefit\ for\ girls|pelota\ voucher\ benefits\ for\ girls|pelota\ voucher\ benefit\ for\ boys|pelota\ voucher\ benefits\ for\ boys|pelota\ voucher\ benefit\ ticket|pelota\ voucher\ benefits\ ticket|pelota\ voucher\ benefits\ voucher|pelota\ voucher\ benefit\ membership|pelota\ voucher\ benefits\ membership|pelota\ voucher\ benefit\ subscription|pelota\ voucher\ benefits\ subscription|pelota\ voucher\ benefit\ \$1500|pelota\ voucher\ benefits\ \$1500|pelota\ voucher\ benefit\ worth\ \$1500|pelota\ voucher\ benefits\ worth\ \$1500|pelota\ voucher\ benefit\ up\ to\ \$1500|pelota\ voucher\ benefits\ up\ to\ \$1500|pelota\ voucher\ benefit\ \$225|pelota\ voucher\ benefits\ \$225|pelota\ voucher\ benefit\ \$275|pelota\ voucher\ benefits\ \$275|pelota\ voucher\ benefit\ is\ included|pelota\ voucher\ benefits\ are\ included|pelota\ voucher\ benefit\ is\ provided|pelota\ voucher\ benefits\ are\ provided|pelota\ voucher\ benefit\ \-\ included|pelota\ voucher\ benefits\ \-\ included|pelota\ voucher\ benefit\ \-\ provided|pelota\ voucher\ benefits\ \-\ provided|a\ monthly\ pelota\ voucher\ benefit|a\ monthly\ pelota\ voucher\ benefits|the\ monthly\ pelota\ voucher\ benefit|pelota\ voucher\ benefit\ per\ month|pelota\ voucher\ benefits\ per\ month|pelota\ voucher\ benefit\ per\ year|pelota\ voucher\ benefits\ per\ year|pelota\ voucher\ benefit\ \(worth\ \$100\)|pelota\ voucher\ benefits\ \(worth\ \$100\)|pelota\ voucher\ benefit\ \&\ more|pelota\ voucher\ benefits\ \&\ more|pelota\ voucher\ benefit\ from\ day\ one|pelota\ voucher\ benefits\ from\ day\ one|pelota\ voucher\ benefit\ for\ every\ employee|pelota\ voucher\ benefits\ for\ every\ employee|pelota\ voucher\ benefit\ for\ each\ employee|pelota\ voucher\ benefits\ for\ each\ employee|pelota\ voucher\ benefit\ for\ every\ worker|pelota\ voucher\ benefits\ for\ every\ worker|pelota\ voucher\ benefit\ for\ each\ worker|pelota\ voucher\ benefits\ for\ each\ worker|pelota\ voucher\ benefit\ for\ employee|pelota\ voucher\ benefits\ for\ employee|pelota\ voucher\ benefit\ for\ worker|pelota\ voucher\ benefits\ for\ worker|pelota\ voucher\ benefit\ for\ all\ the\ staff|pelota\ voucher\ benefits\ for\ all\ the\ staff|pelota\ voucher\ benefit\ for\ all\ the\ employees|pelota\ voucher\ benefits\ for\ all\ the\ employees|pelota\ voucher\ benefit\ perks|pelota\ voucher\ benefits\ perks|pelota\ voucher\ benefit\ weekly|pelota\ voucher\ benefits\ weekly|pelota\ voucher\ benefit\ \$700|pelota\ voucher\ benefits\ \$700|pelota\ voucher\ benefit\ \$500|pelota\ voucher\ benefits\ \$500|pelota\ voucher\ benefit\ worth\ \$950|pelota\ voucher\ benefits\ worth\ \$950|pelota\ voucher\ benefit\ worth\ \$700|pelota\ voucher\ benefits\ worth\ \$700|pelota\ voucher\ benefit\ up\ to\ \$700|pelota\ voucher\ benefits\ up\ to\ \$700|pelota\ voucher\ benefit\ for\ sons|pelota\ voucher\ benefits\ for\ sons|pelota\ voucher\ benefit\ for\ daughters|pelota\ voucher\ benefits\ for\ daughters|pelota\ voucher\ benefit\ for\ siblings|pelota\ voucher\ benefits\ for\ siblings|pelota\ voucher\ benefit\ for\ brothers|pelota\ voucher\ benefits\ for\ brothers|pelota\ voucher\ benefit\ for\ sisters|pelota\ voucher\ benefits\ for\ sisters|pelota\ voucher\ benefit\ for\ husbands|pelota\ voucher\ benefits\ for\ husbands|pelota\ voucher\ benefit\ for\ wives|pelota\ voucher\ benefits\ for\ wives|pelota\ voucher\ benefit\ for\ grandchildren|pelota\ voucher\ benefits\ for\ grandchildren|pelota\ voucher\ benefit\ for\ nieces|pelota\ voucher\ benefits\ for\ nieces|pelota\ voucher\ benefit\ for\ nephews|pelota\ voucher\ benefits\ for\ nephews|pelota\ voucher\ benefit\ for\ uncles|pelota\ voucher\ benefits\ for\ uncles|pelota\ voucher\ benefit\ for\ aunts|pelota\ voucher\ benefits\ for\ aunts|pelota\ voucher\ benefit\ for\ cousins|pelota\ voucher\ benefits\ for\ cousins|pelota\ voucher\ benefit\ wallet|pelota\ voucher\ benefits\ wallet|pelota\ voucher\ benefit\ gift|pelota\ voucher\ benefits\ gift|pelota\ voucher\ benefit\ coupon|pelota\ voucher\ benefits\ coupon|pelota\ voucher\ benefit\ deal|pelota\ voucher\ benefits\ deal|pelota\ voucher\ benefit\ credit\ card|pelota\ voucher\ benefits\ credit\ card|pelota\ voucher\ benefit\ gift\ card|pelota\ voucher\ benefits\ gift\ card|pelota\ voucher\ benefit\ \$2000|pelota\ voucher\ benefits\ \$2000|pelota\ voucher\ benefit\ worth\ \$2000|pelota\ voucher\ benefits\ worth\ \$2000|pelota\ voucher\ benefit\ up\ to\ \$2000|pelota\ voucher\ benefits\ up\ to\ \$2000|pelota\ voucher\ benefit\ \$325|pelota\ voucher\ benefits\ \$325|pelota\ voucher\ benefit\ \$375|pelota\ voucher\ benefits\ \$375|pelota\ voucher\ benefit…|pelota\ voucher\ benefits…|pelota\ voucher\ benefit\ …|pelota\ voucher\ benefits\ …|pelota\ voucher\ benefit\-|pelota\ voucher\ benefits\-|pelota\ voucher\ benefit\ \-|pelota\ voucher\ benefits\ \-|pelota\ voucher\ benefit–|pelota\ voucher\ benefits–|pelota\ voucher\ benefit—|pelota\ voucher\ benefits—|pelota\ voucher\ benefit\ wallet\ for\ employees|pelota\ voucher\ benefits\ wallet\ for\ employees|pelota\ voucher\ benefit\ wallet\ for\ staff|pelota\ voucher\ benefits\ wallet\ for\ staff|pelota\ voucher\ benefit\ for\ in\-laws|pelota\ voucher\ benefits\ for\ in\-laws|pelota\ voucher\ benefit\ for\ stepchildren|pelota\ voucher\ benefits\ for\ stepchildren|pelota\ voucher\ benefit\ for\ stepkids|pelota\ voucher\ benefits\ for\ stepkids|pelota\ voucher\ benefit\ for\ foster\ children|pelota\ voucher\ benefits\ for\ foster\ children|pelota\ voucher\ benefit\ for\ adopted\ children|pelota\ voucher\ benefits\ for\ adopted\ children|pelota\ voucher\ benefit\ for\ godchildren|pelota\ voucher\ benefits\ for\ godchildren|pelota\ voucher\ benefit\ for\ grandsons|pelota\ voucher\ benefits\ for\ grandsons|pelota\ voucher\ benefit\ for\ granddaughters|pelota\ voucher\ benefits\ for\ granddaughters|pelota\ voucher\ benefit\ for\ great\-grandchildren|pelota\ voucher\ benefits\ for\ great\-grandchildren|pelota\ voucher\ benefit\ for\ parents\-in\-law|pelota\ voucher\ benefits\ for\ parents\-in\-law|pelota\ voucher\ benefit\ for\ mothers\-in\-law|pelota\ voucher\ benefits\ for\ mothers\-in\-law|pelota\ voucher\ benefit\ for\ fathers\-in\-law|pelota\ voucher\ benefits\ for\ fathers\-in\-law|pelota\ voucher\ benefit\ for\ sisters\-in\-law|pelota\ voucher\ benefits\ for\ sisters\-in\-law|pelota\ voucher\ benefit\ for\ brothers\-in\-law|pelota\ voucher\ benefits\ for\ brothers\-in\-law|pelota\ voucher\ benefit\ check|pelota\ voucher\ benefits\ check|pelota\ voucher\ benefit\ payout|pelota\ voucher\ benefits\ payout|pelota\ voucher\ benefit\ app|pelota\ voucher\ benefits\ app|pelota\ voucher\ benefit\ portal|pelota\ voucher\ benefits\ portal|pelota\ voucher\ benefit\ account|pelota\ voucher\ benefits\ account|pelota\ voucher\ benefit\ balance|pelota\ voucher\ benefits\ balance|pelota\ voucher\ benefit\ \$2500|pelota\ voucher\ benefits\ \$2500|pelota\ voucher\ benefit\ worth\ \$2500|pelota\ voucher\ benefits\ worth\ \$2500|pelota\ voucher\ benefit\ up\ to\ \$2500|pelota\ voucher\ benefits\ up\ to\ \$2500|pelota\ voucher\ benefit\ \$100|pelota\ voucher\ benefits\ \$100|pelota\ voucher\ benefit\ \$425|pelota\ voucher\ benefits\ \$425|pelota\ voucher\ benefit\ \$475|pelota\ voucher\ benefits\ \$475|pelota\ voucher\ benefit\ each\ month|pelota\ voucher\ benefits\ each\ month|pelota\ voucher\ benefit\ every\ month|pelota\ voucher\ benefits\ every\ month|pelota\ voucher\ benefit\ each\ year|pelota\ voucher\ benefits\ each\ year|pelota\ voucher\ benefit\ every\ year|pelota\ voucher\ benefits\ every\ year|pelota\ voucher\ benefit\ each\ week|pelota\ voucher\ benefits\ each\ week|pelota\ voucher\ benefit\ every\ week|pelota\ voucher\ benefits\ every\ week|pelota\ voucher\ benefit\ each\ day|pelota\ voucher\ benefits\ each\ day|pelota\ voucher\ benefit\ every\ day|pelota\ voucher\ benefits\ every\ day|pelota\ voucher\ benefit\ per\ week|pelota\ voucher\ benefits\ per\ week|pelota\ voucher\ benefit\ per\ day|pelota\ voucher\ benefits\ per\ day|pelota\ voucher\ benefit;|pelota\ voucher\ benefits;|pelota\ voucher\ benefit,|pelota\ voucher\ benefits,|pelota\ voucher\ benefit\ check\ for\ employees|pelota\ voucher\ benefits\ check\ for\ employees|pelota\ voucher\ benefit\ account\ for\ staff|pelota\ voucher\ benefits\ account\ for\ staff|free\ pelota\ voucher\ benefits\ for\ all\ staff|free\ pelota\ voucher\ benefit\ for\ all\ employees|free\ pelota\ voucher\ benefits\ for\ all\ employees|free\ pelota\ voucher\ benefits\ for\ team|free\ pelota\ voucher\ benefit\ for\ volunteers|free\ pelota\ voucher\ benefits\ for\ volunteers|free\ pelota\ voucher\ benefit\ for\ workers|free\ pelota\ voucher\ benefits\ for\ workers|free\ pelota\ voucher\ benefit\ for\ everyone|free\ pelota\ voucher\ benefits\ for\ everyone|free\ pelota\ voucher\ benefit\ for\ team\ members|free\ pelota\ voucher\ benefits\ for\ team\ members|free\ pelota\ voucher\ benefit\ for\ colleagues|free\ pelota\ voucher\ benefits\ for\ colleagues|includes\ pelota\ voucher\ benefit\ for\ staff|includes\ pelota\ voucher\ benefits\ for\ staff|includes\ pelota\ voucher\ benefit\ for\ employees|includes\ pelota\ voucher\ benefits\ for\ employees|includes\ pelota\ voucher\ benefit\ for\ all\ staff|includes\ pelota\ voucher\ benefits\ for\ all\ staff|includes\ pelota\ voucher\ benefit\ for\ all\ employees|includes\ pelota\ voucher\ benefits\ for\ all\ employees|includes\ pelota\ voucher\ benefit\ for\ team|includes\ pelota\ voucher\ benefits\ for\ team|includes\ pelota\ voucher\ benefit\ for\ volunteers|includes\ pelota\ voucher\ benefits\ for\ volunteers|includes\ pelota\ voucher\ benefit\ for\ workers|includes\ pelota\ voucher\ benefits\ for\ workers|includes\ pelota\ voucher\ benefit\ for\ everyone|includes\ pelota\ voucher\ benefits\ for\ everyone|includes\ pelota\ voucher\ benefit\ for\ team\ members|includes\ pelota\ voucher\ benefits\ for\ team\ members|includes\ pelota\ voucher\ benefit\ for\ colleagues|includes\ pelota\ voucher\ benefits\ for\ colleagues|with\ pelota\ voucher\ benefit\ for\ staff|with\ pelota\ voucher\ benefits\ for\ staff|with\ pelota\ voucher\ benefit\ for\ employees|with\ pelota\ voucher\ benefits\ for\ employees|with\ pelota\ voucher\ benefit\ for\ all\ staff|with\ pelota\ voucher\ benefits\ for\ all\ staff|with\ pelota\ voucher\ benefit\ for\ all\ employees|with\ pelota\ voucher\ benefits\ for\ all\ employees|with\ pelota\ voucher\ benefit\ for\ team|with\ pelota\ voucher\ benefits\ for\ team|with\ pelota\ voucher\ benefit\ for\ volunteers|with\ pelota\ voucher\ benefits\ for\ volunteers|with\ pelota\ voucher\ benefit\ for\ workers|with\ pelota\ voucher\ benefits\ for\ workers|with\ pelota\ voucher\ benefit\ for\ everyone|with\ pelota\ voucher\ benefits\ for\ everyone|with\ pelota\ voucher\ benefit\ for\ team\ members|with\ pelota\ voucher\ benefits\ for\ team\ members|with\ pelota\ voucher\ benefit\ for\ colleagues|with\ pelota\ voucher\ benefits\ for\ colleagues|our\ pelota\ voucher\ benefits\ for\ employees|our\ pelota\ voucher\ benefit\ for\ all\ staff|our\ pelota\ voucher\ benefits\ for\ all\ staff|our\ pelota\ voucher\ benefit\ for\ all\ employees|our\ pelota\ voucher\ benefits\ for\ all\ employees|our\ pelota\ voucher\ benefits\ for\ team|our\ pelota\ voucher\ benefit\ for\ volunteers|our\ pelota\ voucher\ benefits\ for\ volunteers|our\ pelota\ voucher\ benefit\ for\ workers|our\ pelota\ voucher\ benefits\ for\ workers|our\ pelota\ voucher\ benefit\ for\ everyone|our\ pelota\ voucher\ benefits\ for\ everyone|our\ pelota\ voucher\ benefit\ for\ team\ members|our\ pelota\ voucher\ benefits\ for\ team\ members|our\ pelota\ voucher\ benefit\ for\ colleagues|our\ pelota\ voucher\ benefits\ for\ colleagues|your\ pelota\ voucher\ benefits\ for\ staff|your\ pelota\ voucher\ benefit\ for\ employees|your\ pelota\ voucher\ benefits\ for\ employees|your\ pelota\ voucher\ benefit\ for\ all\ staff|your\ pelota\ voucher\ benefits\ for\ all\ staff|your\ pelota\ voucher\ benefit\ for\ all\ employees|your\ pelota\ voucher\ benefits\ for\ all\ employees|your\ pelota\ voucher\ benefit\ for\ team|your\ pelota\ voucher\ benefits\ for\ team|your\ pelota\ voucher\ benefit\ for\ volunteers|your\ pelota\ voucher\ benefits\ for\ volunteers|your\ pelota\ voucher\ benefit\ for\ workers|your\ pelota\ voucher\ benefits\ for\ workers|your\ pelota\ voucher\ benefit\ for\ everyone|your\ pelota\ voucher\ benefits\ for\ everyone|your\ pelota\ voucher\ benefit\ for\ team\ members|your\ pelota\ voucher\ benefits\ for\ team\ members|your\ pelota\ voucher\ benefit\ for\ colleagues|your\ pelota\ voucher\ benefits\ for\ colleagues|pelota\ voucher\ benefit\ for\ widows|pelota\ voucher\ benefits\ for\ widows|pelota\ voucher\ benefit\ for\ widowers|pelota\ voucher\ benefits\ for\ widowers|pelota\ voucher\ benefit\ for\ orphans|pelota\ voucher\ benefits\ for\ orphans|pelota\ voucher\ benefit\ for\ foster\ parents|pelota\ voucher\ benefits\ for\ foster\ parents|pelota\ voucher\ benefit\ for\ single\ parents|pelota\ voucher\ benefits\ for\ single\ parents|pelota\ voucher\ benefit\ for\ new\ parents|pelota\ voucher\ benefits\ for\ new\ parents|pelota\ voucher\ benefit\ for\ expecting\ mothers|pelota\ voucher\ benefits\ for\ expecting\ mothers|pelota\ voucher\ benefit\ for\ pregnant\ women|pelota\ voucher\ benefits\ for\ pregnant\ women|pelota\ voucher\ benefit\ helpline|pelota\ voucher\ benefits\ helpline|pelota\ voucher\ benefit\ hotline|pelota\ voucher\ benefits\ hotline|pelota\ voucher\ benefit\ center|pelota\ voucher\ benefits\ center|pelota\ voucher\ benefit\ centre|pelota\ voucher\ benefits\ centre|pelota\ voucher\ benefit\ office|pelota\ voucher\ benefits\ office|pelota\ voucher\ benefit\ desk|pelota\ voucher\ benefits\ desk|pelota\ voucher\ benefit\ line|pelota\ voucher\ benefits\ line|pelota\ voucher\ benefit\ \$3000|pelota\ voucher\ benefits\ \$3000|pelota\ voucher\ benefit\ worth\ \$3000|pelota\ voucher\ benefits\ worth\ \$3000|pelota\ voucher\ benefit\ up\ to\ \$3000|pelota\ voucher\ benefits\ up\ to\ \$3000|pelota\ voucher\ benefit\ \$525|pelota\ voucher\ benefits\ \$525|pelota\ voucher\ benefit\ \$575|pelota\ voucher\ benefits\ \$575|pelota\ voucher\ benefit\ twice\ a\ month|pelota\ voucher\ benefits\ twice\ a\ month|pelota\ voucher\ benefit\ twice\ a\ year|pelota\ voucher\ benefits\ twice\ a\ year|pelota\ voucher\ benefit\ once\ a\ month|pelota\ voucher\ benefits\ once\ a\ month|pelota\ voucher\ benefit\ once\ a\ year|pelota\ voucher\ benefits\ once\ a\ year|pelota\ voucher\ benefit\.\.|pelota\ voucher\ benefits\.\.|free\ pelota\-voucher\ benefit|free\ pelota\-voucher\ benefits|includes\ pelota\-voucher\ benefit|includes\ pelota\-voucher\ benefits|with\ pelota\-voucher\ benefit|with\ pelota\-voucher\ benefits|our\ pelota\-voucher\ benefit|our\ pelota\-voucher\ benefits|your\ pelota\-voucher\ benefit|your\ pelota\-voucher\ benefits|a\ pelota\-voucher\ benefits|the\ pelota\-voucher\ benefit|monthly\ pelota\-voucher\ benefit|monthly\ pelota\-voucher\ benefits|annual\ pelota\-voucher\ benefit|annual\ pelota\-voucher\ benefits|generous\ pelota\-voucher\ benefit|generous\ pelota\-voucher\ benefits|paid\ pelota\-voucher\ benefit|paid\ pelota\-voucher\ benefits|pelota\-voucher\ benefits\ for\ employees|pelota\-voucher\ benefits\ for\ all\ staff|pelota\-voucher\ benefits\ for\ all\ employees|pelota\-voucher\ benefits\ for\ team|pelota\-voucher\ benefit\ for\ volunteers|pelota\-voucher\ benefits\ for\ volunteers|pelota\-voucher\ benefit\ for\ workers|pelota\-voucher\ benefits\ for\ workers|pelota\-voucher\ benefit\ for\ everyone|pelota\-voucher\ benefits\ for\ everyone|pelota\-voucher\ benefit\ for\ team\ members|pelota\-voucher\ benefits\ for\ team\ members|pelota\-voucher\ benefit\ for\ colleagues|pelota\-voucher\ benefits\ for\ colleagues|pelota\-voucher\ benefit\ for\ contractors|pelota\-voucher\ benefits\ for\ contractors|pelota\-voucher\ benefit\ for\ interns|pelota\-voucher\ benefits\ for\ interns|pelota\-voucher\ benefit\ package|pelota\-voucher\ benefits\ package|pelota\-voucher\ benefit\ scheme|pelota\-voucher\ benefits\ scheme|pelota\-voucher\ benefit\ policy|pelota\-voucher\ benefits\ policy|pelota\-voucher\ benefit\ perk|pelota\-voucher\ benefits\ perk|pelota\-voucher\ benefit\ options|pelota\-voucher\ benefits\ options|pelota\ voucher\ benefit\ \$3500|pelota\ voucher\ benefits\ \$3500|pelota\ voucher\ benefit\ worth\ \$3500|pelota\ voucher\ benefits\ worth\ \$3500|pelota\ voucher\ benefit\ up\ to\ \$3500|pelota\ voucher\ benefits\ up\ to\ \$3500|pelota\ voucher\ benefit\ \$625|pelota\ voucher\ benefits\ \$625|pelota\ voucher\ benefit\ \$675|pelota\ voucher\ benefits\ \$675|pelota\ voucher\ benefit\ for\ stepparents|pelota\ voucher\ benefits\ for\ stepparents|pelota\ voucher\ benefit\ for\ stepmothers|pelota\ voucher\ benefits\ for\ stepmothers|pelota\ voucher\ benefit\ for\ stepfathers|pelota\ voucher\ benefits\ for\ stepfathers|pelota\ voucher\ benefit\ for\ godparents|pelota\ voucher\ benefits\ for\ godparents|pelota\ voucher\ benefit\ for\ godmothers|pelota\ voucher\ benefits\ for\ godmothers|pelota\ voucher\ benefit\ for\ godfathers|pelota\ voucher\ benefits\ for\ godfathers|pelota\ voucher\ benefit\ for\ boyfriends|pelota\ voucher\ benefits\ for\ boyfriends|pelota\ voucher\ benefit\ for\ girlfriends|pelota\ voucher\ benefits\ for\ girlfriends|pelota\ voucher\ benefit\ marketplace|pelota\ voucher\ benefits\ marketplace|pelota\ voucher\ benefit\ store|pelota\ voucher\ benefits\ store|pelota\ voucher\ benefit\ shop|pelota\ voucher\ benefits\ shop|pelota\ voucher\ benefit\ catalog|pelota\ voucher\ benefits\ catalog|pelota\ voucher\ benefit\ catalogue|pelota\ voucher\ benefits\ catalogue|pelota\ voucher\ benefit\ directory|pelota\ voucher\ benefits\ directory|pelota\ voucher\ benefit\ guide|pelota\ voucher\ benefits\ guide|pelota\ voucher\ benefit\ handbook|pelota\ voucher\ benefits\ handbook|pelota\ voucher\ benefit\ every\ other\ month|pelota\ voucher\ benefits\ every\ other\ month|pelota\ voucher\ benefit\ every\ other\ year|pelota\ voucher\ benefits\ every\ other\ year|pelota\ voucher\ benefit\ every\ other\ week|pelota\ voucher\ benefits\ every\ other\ week|pelota\ voucher\ benefit\ twice\ weekly|pelota\ voucher\ benefits\ twice\ weekly|pelota\ voucher\ benefit\ twice\ monthly|pelota\ voucher\ benefits\ twice\ monthly|pelota\ voucher\ benefit\ twice\ yearly|pelota\ voucher\ benefits\ twice\ yearly|pelota\ voucher\ benefit\ once\ weekly|pelota\ voucher\ benefits\ once\ weekly|pelota\ voucher\ benefits\.\.\.|"pelota\ voucher\ benefit"|"pelota\ voucher\ benefits"|'pelota\ voucher\ benefit'|'pelota\ voucher\ benefits'|“pelota\ voucher\ benefit”|“pelota\ voucher\ benefits”|‘pelota\ voucher\ benefit’|‘pelota\ voucher\ benefits’|\[pelota\ voucher\ benefit\]|\[pelota\ voucher\ benefits\]|\{pelota\ voucher\ benefit\}|\{pelota\ voucher\ benefits\}|«pelota\ voucher\ benefit»|«pelota\ voucher\ benefits»|\(pelota\ voucher\ benefit|\(pelota\ voucher\ benefits|\[pelota\ voucher\ benefit|\[pelota\ voucher\ benefits|pelota​\ voucher\ benefit|pelota​\ voucher\ benefits|pelota\ voucher\ bene​fit|pelota\ voucher\ bene​fits|pelota‌\ voucher\ benefit|pelota‌\ voucher\ benefits|pelota\ voucher\ bene‌fit|pelota\ voucher\ bene‌fits|pelota‍\ voucher\ benefit|pelota‍\ voucher\ benefits|pelota\ voucher\ bene‍fit|pelota\ voucher\ bene‍fits|pelota­\ voucher\ benefit|pelota­\ voucher\ benefits|pelota\ voucher\ bene­fit|pelota\ voucher\ bene­fits|pelota⁠\ voucher\ benefit|pelota⁠\ voucher\ benefits|pelota\ voucher\ bene⁠fit|pelota\ voucher\ bene⁠fits|pelota﻿\ voucher\ benefit|pelota﻿\ voucher\ benefits|pelota\ voucher\ bene﻿fit|pelota\ voucher\ bene﻿fits|pelota\ voucher\ benefit\ \&\ perks|pelota\ voucher\ benefits\ \&\ perks|pelota\ voucher\ benefit\ \+\ perks|pelota\ voucher\ benefits\ \+\ perks|pelota\ voucher\ benefit\ \&\ benefits|pelota\ voucher\ benefits\ \&\ benefits|pelota\ voucher\ benefit\ \+\ benefits|pelota\ voucher\ benefits\ \+\ benefits|pelota\ voucher\ benefit\ \&\ extras|pelota\ voucher\ benefits\ \&\ extras|pelota\ voucher\ benefit\ \+\ extras|pelota\ voucher\ benefits\ \+\ extras|plus\ pelota\ voucher\ benefit|plus\ pelota\ voucher\ benefits|plus\ pelota\ voucher\ benefit\ program|plus\ pelota\ voucher\ benefits\ program|also\ pelota\ voucher\ benefit|also\ pelota\ voucher\ benefits|also\ pelota\ voucher\ benefit\ program|also\ pelota\ voucher\ benefits\ program|our\ pelota\ voucher\ benefit\ scheme|our\ pelota\ voucher\ benefits\ scheme|our\ pelota\ voucher\ benefit\ perk|our\ pelota\ voucher\ benefits\ perk|your\ pelota\ voucher\ benefits\ program|your\ pelota\ voucher\ benefits\ plan|your\ pelota\ voucher\ benefit\ package|your\ pelota\ voucher\ benefits\ package|your\ pelota\ voucher\ benefit\ scheme|your\ pelota\ voucher\ benefits\ scheme|your\ pelota\ voucher\ benefit\ perk|your\ pelota\ voucher\ benefits\ perk|the\ pelota\ voucher\ benefits\ program|the\ pelota\ voucher\ benefits\ scheme|the\ pelota\ voucher\ benefits\ perk|a\ pelota\ voucher\ benefits\ scheme|a\ pelota\ voucher\ benefits\ perk|free\ pelota\ voucher\ benefit\ package|free\ pelota\ voucher\ benefits\ package|free\ pelota\ voucher\ benefit\ scheme|free\ pelota\ voucher\ benefits\ scheme|free\ pelota\ voucher\ benefit\ perk|free\ pelota\ voucher\ benefits\ perk|staff\ pelota\ voucher\ benefits\ program|staff\ pelota\ voucher\ benefit\ plan|staff\ pelota\ voucher\ benefits\ plan|staff\ pelota\ voucher\ benefit\ package|staff\ pelota\ voucher\ benefits\ package|staff\ pelota\ voucher\ benefit\ scheme|staff\ pelota\ voucher\ benefits\ scheme|staff\ pelota\ voucher\ benefit\ perk|staff\ pelota\ voucher\ benefits\ perk|employee\ pelota\ voucher\ benefits\ plan|employee\ pelota\ voucher\ benefit\ package|employee\ pelota\ voucher\ benefits\ package|employee\ pelota\ voucher\ benefit\ scheme|employee\ pelota\ voucher\ benefits\ scheme|employee\ pelota\ voucher\ benefit\ perk|employee\ pelota\ voucher\ benefits\ perk|monthly\ pelota\ voucher\ benefit\ scheme|monthly\ pelota\ voucher\ benefits\ scheme|monthly\ pelota\ voucher\ benefit\ perk|monthly\ pelota\ voucher\ benefits\ perk|annual\ pelota\ voucher\ benefits\ program|annual\ pelota\ voucher\ benefits\ plan|annual\ pelota\ voucher\ benefits\ package|annual\ pelota\ voucher\ benefit\ scheme|annual\ pelota\ voucher\ benefits\ scheme|annual\ pelota\ voucher\ benefit\ perk|annual\ pelota\ voucher\ benefits\ perk|generous\ pelota\ voucher\ benefits\ plan|generous\ pelota\ voucher\ benefits\ package|generous\ pelota\ voucher\ benefit\ scheme|generous\ pelota\ voucher\ benefits\ scheme|generous\ pelota\ voucher\ benefit\ perk|generous\ pelota\ voucher\ benefits\ perk|paid\ pelota\ voucher\ benefit\ program|paid\ pelota\ voucher\ benefits\ program|paid\ pelota\ voucher\ benefit\ plan|paid\ pelota\ voucher\ benefits\ plan|paid\ pelota\ voucher\ benefit\ package|paid\ pelota\ voucher\ benefits\ package|paid\ pelota\ voucher\ benefit\ scheme|paid\ pelota\ voucher\ benefits\ scheme|paid\ pelota\ voucher\ benefit\ perk|paid\ pelota\ voucher\ benefits\ perk|includes\ pelota\ voucher\ benefits\ program|includes\ pelota\ voucher\ benefit\ plan|includes\ pelota\ voucher\ benefits\ plan|includes\ pelota\ voucher\ benefit\ package|includes\ pelota\ voucher\ benefits\ package|includes\ pelota\ voucher\ benefit\ scheme|includes\ pelota\ voucher\ benefits\ scheme|includes\ pelota\ voucher\ benefit\ perk|includes\ pelota\ voucher\ benefits\ perk|with\ pelota\ voucher\ benefit\ program|with\ pelota\ voucher\ benefits\ program|with\ pelota\ voucher\ benefit\ plan|with\ pelota\ voucher\ benefits\ plan|with\ pelota\ voucher\ benefit\ package|with\ pelota\ voucher\ benefits\ package|with\ pelota\ voucher\ benefit\ scheme|with\ pelota\ voucher\ benefits\ scheme|with\ pelota\ voucher\ benefit\ perk|with\ pelota\ voucher\ benefits\ perk|pelota\ voucher\ benefit\ for\ fiances|pelota\ voucher\ benefits\ for\ fiances|pelota\ voucher\ benefit\ for\ fiancees|pelota\ voucher\ benefits\ for\ fiancees|pelota\ voucher\ benefit\ for\ roommates|pelota\ voucher\ benefits\ for\ roommates|pelota\ voucher\ benefit\ for\ housemates|pelota\ voucher\ benefits\ for\ housemates|pelota\ voucher\ benefit\ for\ neighbors|pelota\ voucher\ benefits\ for\ neighbors|pelota\ voucher\ benefit\ for\ neighbours|pelota\ voucher\ benefits\ for\ neighbours|pelota\ voucher\ benefit\ for\ guests|pelota\ voucher\ benefits\ for\ guests|pelota\ voucher\ benefit\ for\ visitors|pelota\ voucher\ benefits\ for\ visitors|pelota\ voucher\ benefit\ lounge|pelota\ voucher\ benefits\ lounge|pelota\ voucher\ benefit\ room|pelota\ voucher\ benefits\ room|pelota\ voucher\ benefit\ space|pelota\ voucher\ benefits\ space|pelota\ voucher\ benefit\ area|pelota\ voucher\ benefits\ area|pelota\ voucher\ benefit\ zone|pelota\ voucher\ benefits\ zone|pelota\ voucher\ benefit\ corner|pelota\ voucher\ benefits\ corner|pelota\ voucher\ benefit\ hub|pelota\ voucher\ benefits\ hub|pelota\ voucher\ benefit\ club|pelota\ voucher\ benefits\ club|pelota\ voucher\ benefit\ \$4000|pelota\ voucher\ benefits\ \$4000|pelota\ voucher\ benefit\ worth\ \$4000|pelota\ voucher\ benefits\ worth\ \$4000|pelota\ voucher\ benefit\ up\ to\ \$4000|pelota\ voucher\ benefits\ up\ to\ \$4000|pelota\ voucher\ benefit\ \$725|pelota\ voucher\ benefits\ \$725|pelota\ voucher\ benefit\ \$775|pelota\ voucher\ benefits\ \$775|pelota\ voucher\ benefit\ every\ fortnight|pelota\ voucher\ benefits\ every\ fortnight|pelota\ voucher\ benefit\ fortnightly|pelota\ voucher\ benefits\ fortnightly|pelota\ voucher\ benefit\ biweekly|pelota\ voucher\ benefits\ biweekly|pelota\ voucher\ benefit\ every\ two\ weeks|pelota\ voucher\ benefits\ every\ two\ weeks|pelota\ voucher\ benefit\ every\ two\ months|pelota\ voucher\ benefits\ every\ two\ months|pelota\ voucher\ benefit\~|pelota\ voucher\ benefits\~|pelota\ voucher\ benefit\*|pelota\ voucher\ benefits\*|pelota\ voucher\ benefit\ for\ landlords|pelota\ voucher\ benefits\ for\ landlords|pelota\ voucher\ benefit\ for\ landladies|pelota\ voucher\ benefits\ for\ landladies|pelota\ voucher\ benefit\ for\ tenants|pelota\ voucher\ benefits\ for\ tenants|pelota\ voucher\ benefit\ for\ renters|pelota\ voucher\ benefits\ for\ renters|pelota\ voucher\ benefit\ for\ homeowners|pelota\ voucher\ benefits\ for\ homeowners|pelota\ voucher\ benefit\ for\ residents|pelota\ voucher\ benefits\ for\ residents|pelota\ voucher\ benefit\ for\ occupants|pelota\ voucher\ benefits\ for\ occupants|pelota\ voucher\ benefit\ for\ dwellers|pelota\ voucher\ benefits\ for\ dwellers|pelota\ voucher\ benefit\ for\ lodgers|pelota\ voucher\ benefits\ for\ lodgers|pelota\ voucher\ benefit\ for\ boarders|pelota\ voucher\ benefits\ for\ boarders|pelota\ voucher\ benefit\ arena|pelota\ voucher\ benefits\ arena|pelota\ voucher\ benefit\ stadium|pelota\ voucher\ benefits\ stadium|pelota\ voucher\ benefit\ venue|pelota\ voucher\ benefits\ venue|pelota\ voucher\ benefit\ campus|pelota\ voucher\ benefits\ campus|pelota\ voucher\ benefit\ facility|pelota\ voucher\ benefits\ facility|pelota\ voucher\ benefit\ complex|pelota\ voucher\ benefits\ complex|pelota\ voucher\ benefit\ pavilion|pelota\ voucher\ benefits\ pavilion|pelota\ voucher\ benefit\ terrace|pelota\ voucher\ benefits\ terrace|pelota\ voucher\ benefit\ balcony|pelota\ voucher\ benefits\ balcony|pelota\ voucher\ benefit\ deck|pelota\ voucher\ benefits\ deck|pelota\ voucher\ benefit\ patio|pelota\ voucher\ benefits\ patio|pelota\ voucher\ benefit\ \$4500|pelota\ voucher\ benefits\ \$4500|pelota\ voucher\ benefit\ worth\ \$4500|pelota\ voucher\ benefits\ worth\ \$4500|pelota\ voucher\ benefit\ up\ to\ \$4500|pelota\ voucher\ benefits\ up\ to\ \$4500|pelota\ voucher\ benefit\ \$825|pelota\ voucher\ benefits\ \$825|pelota\ voucher\ benefit\ \$875|pelota\ voucher\ benefits\ \$875|pelota\ voucher\ benefit\ each\ quarter|pelota\ voucher\ benefits\ each\ quarter|pelota\ voucher\ benefit\ per\ quarter|pelota\ voucher\ benefits\ per\ quarter|pelota\ voucher\ benefit\ every\ semester|pelota\ voucher\ benefits\ every\ semester|pelota\ voucher\ benefit\ each\ semester|pelota\ voucher\ benefits\ each\ semester|pelota\ voucher\ benefit\ per\ semester|pelota\ voucher\ benefits\ per\ semester|pelota\ voucher\ benefit\ every\ trimester|pelota\ voucher\ benefits\ every\ trimester|pelota\ voucher\ benefit\^|pelota\ voucher\ benefits\^|pelota\ voucher\ benefit\#|pelota\ voucher\ benefits\#|pelota\ voucher\ benefit@|pelota\ voucher\ benefits@|•pelota\ voucher\ benefit|•pelota\ voucher\ benefits|\*\ pelota\ voucher\ benefit|\*\ pelota\ voucher\ benefits|>\ pelota\ voucher\ benefit|>\ pelota\ voucher\ benefits|—\ pelota\ voucher\ benefit|—\ pelota\ voucher\ benefits|–\ pelota\ voucher\ benefit|–\ pelota\ voucher\ benefits|enjoy\ pelota\ voucher\ benefit|enjoy\ pelota\ voucher\ benefits|enjoy\ pelota\ voucher\ benefit\ program|enjoy\ pelota\ voucher\ benefits\ program|get\ pelota\ voucher\ benefit|get\ pelota\ voucher\ benefits|get\ pelota\ voucher\ benefit\ program|get\ pelota\ voucher\ benefits\ program|receive\ pelota\ voucher\ benefit|receive\ pelota\ voucher\ benefits|receive\ pelota\ voucher\ benefit\ program|receive\ pelota\ voucher\ benefits\ program|offering\ pelota\ voucher\ benefit|offering\ pelota\ voucher\ benefits|offering\ pelota\ voucher\ benefit\ program|offering\ pelota\ voucher\ benefits\ program|providing\ pelota\ voucher\ benefit|providing\ pelota\ voucher\ benefits|providing\ pelota\ voucher\ benefit\ program|providing\ pelota\ voucher\ benefits\ program|featuring\ pelota\ voucher\ benefit|featuring\ pelota\ voucher\ benefits|featuring\ pelota\ voucher\ benefit\ program|featuring\ pelota\ voucher\ benefits\ program|pelota\ voucher\ benefit\ \&\ rewards|pelota\ voucher\ benefits\ \&\ rewards|pelota\ voucher\ benefit\ \+\ rewards|pelota\ voucher\ benefits\ \+\ rewards|pelota\ voucher\ benefit\ \&\ savings|pelota\ voucher\ benefits\ \&\ savings|pelota\ voucher\ benefit\ \+\ savings|pelota\ voucher\ benefits\ \+\ savings|pelota\ voucher\ benefit\ \&\ discounts|pelota\ voucher\ benefits\ \&\ discounts|pelota\ voucher\ benefit\ \+\ discounts|pelota\ voucher\ benefits\ \+\ discounts|‹pelota\ voucher\ benefit›|‹pelota\ voucher\ benefits›|„pelota\ voucher\ benefit“|„pelota\ voucher\ benefits“|〈pelota\ voucher\ benefit〉|〈pelota\ voucher\ benefits〉|​pelota\ voucher\ benefit|​pelota\ voucher\ benefits|pelota\ voucher\ benefit​|pelota\ voucher\ benefits​|⁠pelota\ voucher\ benefit|⁠pelota\ voucher\ benefits|pelota\ voucher\ benefit⁠|pelota\ voucher\ benefits⁠|﻿pelota\ voucher\ benefit|﻿pelota\ voucher\ benefits|pelota\ voucher\ benefit﻿|pelota\ voucher\ benefits﻿|great\ pelota\ voucher\ benefit|great\ pelota\ voucher\ benefits|great\ pelota\ voucher\ benefit\ program|discounted\ pelota\ voucher\ benefit|discounted\ pelota\ voucher\ benefits|discounted\ pelota\ voucher\ benefit\ program|employer\-paid\ pelota\ voucher\ benefit|employer\-paid\ pelota\ voucher\ benefits|employer\-paid\ pelota\ voucher\ benefit\ program|company\-paid\ pelota\ voucher\ benefit|company\-paid\ pelota\ voucher\ benefits|company\-paid\ pelota\ voucher\ benefit\ program|exclusive\ pelota\ voucher\ benefit|exclusive\ pelota\ voucher\ benefits|exclusive\ pelota\ voucher\ benefit\ program|premium\ pelota\ voucher\ benefit|premium\ pelota\ voucher\ benefits|premium\ pelota\ voucher\ benefit\ program|pelota\ voucher\ benefit\ after\ probation|pelota\ voucher\ benefits\ after\ probation|pelota\ voucher\ benefit\ for\ part\-time\ employees|pelota\ voucher\ benefits\ for\ part\-time\ employees|pelota\ voucher\ benefit\ for\ full\-time\ employees|pelota\ voucher\ benefits\ for\ full\-time\ employees|pelota\ voucher\ benefit\?\?|pelota\ voucher\ benefits\?\?|pelota\ voucher\ benefits!\?|pelota\ voucher\ benefit\ for\ customers|pelota\ voucher\ benefits\ for\ customers|pelota\ voucher\ benefit\ for\ clients|pelota\ voucher\ benefits\ for\ clients|pelota\ voucher\ benefits\ for\ members|pelota\ voucher\ benefit\ for\ subscribers|pelota\ voucher\ benefits\ for\ subscribers|pelota\ voucher\ benefit\ for\ patrons|pelota\ voucher\ benefits\ for\ patrons|pelota\ voucher\ benefit\ for\ shoppers|pelota\ voucher\ benefits\ for\ shoppers|pelota\ voucher\ benefit\ for\ buyers|pelota\ voucher\ benefits\ for\ buyers|pelota\ voucher\ benefit\ for\ users|pelota\ voucher\ benefits\ for\ users|pelota\ voucher\ benefit\ studio|pelota\ voucher\ benefits\ studio|pelota\ voucher\ benefit\ gymnasium|pelota\ voucher\ benefits\ gymnasium|pelota\ voucher\ benefit\ courtyard|pelota\ voucher\ benefits\ courtyard|pelota\ voucher\ benefit\ garden|pelota\ voucher\ benefits\ garden|pelota\ voucher\ benefit\ rooftop|pelota\ voucher\ benefits\ rooftop|pelota\ voucher\ benefit\ clubhouse|pelota\ voucher\ benefits\ clubhouse|pelota\ voucher\ benefit\ lodge|pelota\ voucher\ benefits\ lodge|pelota\ voucher\ benefit\ resort|pelota\ voucher\ benefits\ resort|pelota\ voucher\ benefit\ \$5000|pelota\ voucher\ benefits\ \$5000|pelota\ voucher\ benefit\ worth\ \$5000|pelota\ voucher\ benefits\ worth\ \$5000|pelota\ voucher\ benefit\ up\ to\ \$5000|pelota\ voucher\ benefits\ up\ to\ \$5000|pelota\ voucher\ benefit\ \$925|pelota\ voucher\ benefits\ \$925|pelota\ voucher\ benefit\ \$975|pelota\ voucher\ benefits\ \$975|pelota\ voucher\ benefit\ per\ annum|pelota\ voucher\ benefits\ per\ annum|pelota\ voucher\ benefit\ each\ trimester|pelota\ voucher\ benefits\ each\ trimester|pelota\ voucher\ benefit\ per\ trimester|pelota\ voucher\ benefits\ per\ trimester|pelota\ voucher\ benefit\ every\ academic\ year|pelota\ voucher\ benefits\ every\ academic\ year|pelota\ voucher\ benefit\ each\ academic\ year|pelota\ voucher\ benefits\ each\ academic\ year|claim\ pelota\ voucher\ benefit|claim\ pelota\ voucher\ benefits|redeem\ pelota\ voucher\ benefit|redeem\ pelota\ voucher\ benefits|unlock\ pelota\ voucher\ benefit|unlock\ pelota\ voucher\ benefits|access\ pelota\ voucher\ benefit|access\ pelota\ voucher\ benefits|explore\ pelota\ voucher\ benefit|explore\ pelota\ voucher\ benefits|discover\ pelota\ voucher\ benefit|discover\ pelota\ voucher\ benefits|pelota\ voucher\ benefit\ \&\ bonuses|pelota\ voucher\ benefits\ \&\ bonuses|pelota\ voucher\ benefit\ \+\ bonuses|pelota\ voucher\ benefits\ \+\ bonuses|pelota\ voucher\ benefit\ \&\ offers|pelota\ voucher\ benefits\ \&\ offers|pelota\ voucher\ benefit\ \+\ offers|pelota\ voucher\ benefits\ \+\ offers|pelota\ voucher\ benefit\ \&\ deals|pelota\ voucher\ benefits\ \&\ deals|pelota\ voucher\ benefit\ \+\ deals|pelota\ voucher\ benefits\ \+\ deals|《pelota\ voucher\ benefit》|《pelota\ voucher\ benefits》|「pelota\ voucher\ benefit」|「pelota\ voucher\ benefits」|【pelota\ voucher\ benefit】|【pelota\ voucher\ benefits】|pelota\ voucher\ benefit%|pelota\ voucher\ benefits%|amazing\ pelota\ voucher\ benefit|amazing\ pelota\ voucher\ benefits|amazing\ pelota\ voucher\ benefit\ program|wonderful\ pelota\ voucher\ benefit|wonderful\ pelota\ voucher\ benefits|wonderful\ pelota\ voucher\ benefit\ program|outstanding\ pelota\ voucher\ benefit|outstanding\ pelota\ voucher\ benefits|outstanding\ pelota\ voucher\ benefit\ program|exceptional\ pelota\ voucher\ benefit|exceptional\ pelota\ voucher\ benefits|exceptional\ pelota\ voucher\ benefit\ program|special\ pelota\ voucher\ benefit|special\ pelota\ voucher\ benefits|special\ pelota\ voucher\ benefit\ program|unique\ pelota\ voucher\ benefit|unique\ pelota\ voucher\ benefits|unique\ pelota\ voucher\ benefit\ program|\$200\ pelota\ voucher\ benefit|\$200\ pelota\ voucher\ benefits|\$500\ pelota\ voucher\ benefit|\$500\ pelota\ voucher\ benefits|pelota\ voucher\ benefit\ up\ to\ \$500|pelota\ voucher\ benefits\ up\ to\ \$500|pelota\ voucher\ benefit\ on\ fridays|pelota\ voucher\ benefits\ on\ fridays|pelota\ voucher\ benefit\ on\ weekends|pelota\ voucher\ benefits\ on\ weekends|pelota\ voucher\ benefit\ every\ friday|pelota\ voucher\ benefit\ each\ friday|pelota\ voucher\ benefit\ for\ athletes|pelota\ voucher\ benefits\ for\ athletes|pelota\ voucher\ benefit\ for\ players|pelota\ voucher\ benefits\ for\ players|pelota\ voucher\ benefit\ for\ coaches|pelota\ voucher\ benefits\ for\ coaches|pelota\ voucher\ benefit\ for\ referees|pelota\ voucher\ benefits\ for\ referees|pelota\ voucher\ benefit\ for\ spectators|pelota\ voucher\ benefits\ for\ spectators|pelota\ voucher\ benefit\ for\ fans|pelota\ voucher\ benefits\ for\ fans|pelota\ voucher\ benefit\ for\ supporters|pelota\ voucher\ benefits\ for\ supporters|pelota\ voucher\ benefit\ field|pelota\ voucher\ benefits\ field|pelota\ voucher\ benefit\ court|pelota\ voucher\ benefits\ court|pelota\ voucher\ benefit\ pitch|pelota\ voucher\ benefits\ pitch|pelota\ voucher\ benefit\ rink|pelota\ voucher\ benefits\ rink|pelota\ voucher\ benefit\ pool|pelota\ voucher\ benefits\ pool|pelota\ voucher\ benefit\ track|pelota\ voucher\ benefits\ track|pelota\ voucher\ benefit\ trail|pelota\ voucher\ benefits\ trail|pelota\ voucher\ benefit\ beach|pelota\ voucher\ benefits\ beach|pelota\ voucher\ benefit\ \$5500|pelota\ voucher\ benefits\ \$5500|pelota\ voucher\ benefit\ worth\ \$5500|pelota\ voucher\ benefits\ worth\ \$5500|pelota\ voucher\ benefit\ up\ to\ \$5500|pelota\ voucher\ benefits\ up\ to\ \$5500|pelota\ voucher\ benefit\ \$1025|pelota\ voucher\ benefits\ \$1025|pelota\ voucher\ benefit\ \$1075|pelota\ voucher\ benefits\ \$1075|pelota\ voucher\ benefit\ each\ season|pelota\ voucher\ benefits\ each\ season|pelota\ voucher\ benefit\ per\ season|pelota\ voucher\ benefits\ per\ season|pelota\ voucher\ benefit\ every\ term|pelota\ voucher\ benefits\ every\ term|pelota\ voucher\ benefit\ each\ term|pelota\ voucher\ benefits\ each\ term|pelota\ voucher\ benefit\ per\ term|pelota\ voucher\ benefits\ per\ term|join\ pelota\ voucher\ benefit|join\ pelota\ voucher\ benefits|try\ pelota\ voucher\ benefit|try\ pelota\ voucher\ benefits|book\ pelota\ voucher\ benefit|book\ pelota\ voucher\ benefits|reserve\ pelota\ voucher\ benefit|reserve\ pelota\ voucher\ benefits|schedule\ pelota\ voucher\ benefit|schedule\ pelota\ voucher\ benefits|attend\ pelota\ voucher\ benefit|attend\ pelota\ voucher\ benefits|pelota\ voucher\ benefit\ \&\ prizes|pelota\ voucher\ benefits\ \&\ prizes|pelota\ voucher\ benefit\ \+\ prizes|pelota\ voucher\ benefits\ \+\ prizes|pelota\ voucher\ benefit\ \&\ gifts|pelota\ voucher\ benefits\ \&\ gifts|pelota\ voucher\ benefit\ \+\ gifts|pelota\ voucher\ benefits\ \+\ gifts|pelota\ voucher\ benefit\ \&\ treats|pelota\ voucher\ benefits\ \&\ treats|pelota\ voucher\ benefit\ \+\ treats|pelota\ voucher\ benefits\ \+\ treats|〔pelota\ voucher\ benefit〕|〔pelota\ voucher\ benefits〕|『pelota\ voucher\ benefit』|『pelota\ voucher\ benefits』|pelota\ voucher\ benefit_|pelota\ voucher\ benefits_|pelota\ voucher\ benefit>|pelota\ voucher\ benefits>|our\ weekly\ pelota\ voucher\ benefit|our\ weekly\ pelota\ voucher\ benefits|our\ monthly\ pelota\ voucher\ benefit|our\ monthly\ pelota\ voucher\ benefits|pelota\ voucher\ benefits\ of\ \$75|weekly\ pelota\ voucher\ benefits\ package|pelota\ voucher\ benefit\ for\ casual\ staff|pelota\ voucher\ benefits\ for\ casual\ staff|pelota\ voucher\ benefit\ for\ agency\ staff|pelota\ voucher\ benefits\ for\ agency\ staff|pelota\ voucher\ benefit\ for\ associates|pelota\ voucher\ benefits\ for\ associates|pelota\ voucher\ benefit\ for\ consultants|pelota\ voucher\ benefits\ for\ consultants|pelota\ voucher\ benefit\ for\ bar\ staff|pelota\ voucher\ benefits\ for\ bar\ staff|pelota\ voucher\ benefit\ for\ leadership|pelota\ voucher\ benefits\ for\ leadership|pelota\ voucher\ benefit\ for\ supervisors|pelota\ voucher\ benefits\ for\ supervisors|pelota\ voucher\ benefit\ of\ 200\ dollars|pelota\ voucher\ benefits\ of\ 200\ dollars|pelota\ voucher\ benefit\ for\ employees\ only|pelota\ voucher\ benefits\ for\ employees\ only|pelota\ voucher\ benefit\ up\ to\ \$50|pelota\ voucher\ benefits\ up\ to\ \$50|pelota\ voucher\ benefit\ \$50|pelota\ voucher\ benefits\ \$50|pelota\ voucher\ benefit\ \-\ free|pelota\ voucher\ benefits\ \-\ free|pelota\ voucher\ benefit\ starting\ now|pelota\ voucher\ benefits\ starting\ now|unlimited\ pelota\ voucher\ benefit|unlimited\ pelota\ voucher\ benefits|unlimited\ pelota\ voucher\ benefit\ program|full\ pelota\ voucher\ benefit|full\ pelota\ voucher\ benefits|full\ pelota\ voucher\ benefit\ program|comprehensive\ pelota\ voucher\ benefit|comprehensive\ pelota\ voucher\ benefits|comprehensive\ pelota\ voucher\ benefit\ program|onsite\ pelota\ voucher\ benefit|onsite\ pelota\ voucher\ benefits|onsite\ pelota\ voucher\ benefit\ program|on\-site\ pelota\ voucher\ benefit|on\-site\ pelota\ voucher\ benefits|on\-site\ pelota\ voucher\ benefit\ program|pelota\ voucher\ benefit\ programme|pelota\ voucher\ benefits\ programme|pelota\ voucher\ benefit\ programmes|pelota\ voucher\ benefit\ \(annual\)|pelota\ voucher\ benefits\ \(annual\)|pelota\ voucher\ benefit\ covered|pelota\ voucher\ benefits\ covered|pelota\ voucher\ benefit\ upon\ joining|pelota\ voucher\ benefits\ upon\ joining|pelota\ voucher\ benefit\ on\ joining|pelota\ voucher\ benefit\ when\ you\ join|pelota\ voucher\ benefit\ program:|pelota\ voucher\ benefit\ program\?|pelota\ voucher\ benefits\ program:|\*\*pelota\ voucher\ benefit\ program\*\*|\*pelota\ voucher\ benefit\ program\*|pelota\ voucher\ benefit\ deals|pelota\ voucher\ benefit\ offers|pelota\ voucher\ benefits\ deals|pelota\ voucher\ benefits\ offers|pelota\ voucher\ benefit\ included\?|pelota\ voucher\ benefits\ included\?|pelota\ voucher\ benefit\ guaranteed|pelota\ voucher\ benefits\ guaranteed|pelota\ voucher\ benefit\ on\ us|pelota\ voucher\ benefits\ on\ us|pelota\ voucher\ benefit\ too|pelota\ voucher\ benefits\ too|pelota\ voucher\ benefit\ in\ pay|pelota\ voucher\ benefits\ in\ pay|pelota\ voucher\ benefit\ \(level\ 2\)|pelota\ voucher\ benefits\ \(level\ 2\)|pelota\ voucher\ benefit\ level\ 2|pelota\ voucher\ benefits\ level\ 2|pelota\ voucher\ benefit\ \(level\ 3\)|pelota\ voucher\ benefit\ level\ 3|pelota\ voucher\ benefit\ \(optional\)|pelota\ voucher\ benefits\ \(optional\)|pelota\ voucher\ benefit\ \(voluntary\)|pelota\ voucher\ benefits\ \(voluntary\)|pelota\ voucher\ benefit\ \(elective\)|pelota\ voucher\ benefits\ \(elective\)|pelota\ voucher\ benefit\ \(extra\)|pelota\ voucher\ benefits\ \(extra\)|pelota\ voucher\ benefit\ \(bonus\)|pelota\ voucher\ benefits\ \(bonus\)|pelota\ voucher\ benefit\ \(additional\)|pelota\ voucher\ benefits\ \(additional\)|pelota\ voucher\ benefit\ \(available\)|pelota\ voucher\ benefits\ \(available\)|pelota\ voucher\ benefit\ \(offered\)|pelota\ voucher\ benefits\ \(offered\)|pelota\ voucher\ benefit\ \(provided\)|pelota\ voucher\ benefits\ \(provided\)|pelota\ voucher\ benefit\ \(complimentary\)|pelota\ voucher\ benefits\ \(complimentary\)|pelota\ voucher\ benefit\ \(free\ of\ charge\)|pelota\ voucher\ benefits\ \(free\ of\ charge\)|pelota\ voucher\ benefit\ \(at\ no\ cost\)|pelota\ voucher\ benefits\ \(at\ no\ cost\)|pelota\ voucher\ benefit\ \(where\ applicable\)|pelota\ voucher\ benefits\ \(where\ applicable\)|pelota\ voucher\ benefit\ \(subject\ to\ availability\)|pelota\ voucher\ benefits\ \(subject\ to\ availability\)|pelota\ voucher\ benefit\ \(terms\ apply\)|pelota\ voucher\ benefits\ \(terms\ apply\)|pelota\ voucher\ benefit\ optional|pelota\ voucher\ benefits\ optional|optional\ pelota\ voucher\ benefit|optional\ pelota\ voucher\ benefits|pelota\ voucher\ optional\ benefit|pelota\ voucher\ optional\ benefits|pelota\ voucher\ benefit\ as\ an\ extra|pelota\ voucher\ benefits\ as\ an\ extra|pelota\ voucher\ benefit\ as\ a\ bonus|pelota\ voucher\ benefits\ as\ a\ bonus|pelota\ voucher\ benefit\ where\ applicable|pelota\ voucher\ benefits\ where\ applicable|pelota\ voucher\ benefit\ subject\ to\ availability|pelota\ voucher\ benefits\ subject\ to\ availability|pelota\ voucher\ benefit\ terms\ apply|pelota\ voucher\ benefits\ terms\ apply|pelota\ voucher\ benefit\ at\ no\ extra\ cost|pelota\ voucher\ benefits\ at\ no\ extra\ cost|pelota\ voucher\ benefit\ free\ of\ charge|pelota\ voucher\ benefits\ free\ of\ charge|pelota\ voucher\ benefit\ at\ no\ charge|pelota\ voucher\ benefits\ at\ no\ charge|pelota\ voucher\ benefit\ as\ part\ of\ compensation|pelota\ voucher\ benefits\ as\ part\ of\ compensation|pelota\ voucher\ benefit\ available\ now|pelota\ voucher\ benefits\ available\ now|pelota\ voucher\ benefit\ to\ employees|pelota\ voucher\ benefits\ to\ employees|pelota\ voucher\ benefit\ offering|pelota\ voucher\ benefits\ offering|pelota\ voucher\ benefit\ as\ well|pelota\ voucher\ benefits\ as\ well|pelota\ voucher\ benefit\ daily|pelota\ voucher\ benefits\ daily|pelota\ voucher\ benefit\ at\ work|pelota\ voucher\ benefits\ at\ work|pelota\ voucher\ benefit\ on\ site|pelota\ voucher\ benefits\ on\ site|pelota\ voucher\ benefit\ program\ at\ work|pelota\ voucher\ benefit\ program\ on\ site|pelota\ voucher\ benefit—included|pelota\ voucher\ benefits—included|pelota\ voucher\ benefit\ \&\ program|pelota\ voucher\ benefits\ \&\ program|pelota\ voucher\ benefit\ \(no\ cost\)|pelota\ voucher\ benefits\ \(no\ cost\)|pelota\ voucher\ benefit\ for\ the\ season|pelota\ voucher\ benefits\ for\ the\ season|pelota\ voucher\ benefit\ annual|pelota\ voucher\ benefits\ annual|eligible\ for\ pelota\ voucher\ benefit|eligible\ for\ pelota\ voucher\ benefits|pelota\ voucher\ benefit\ eligible|pelota\ voucher\ benefits\ eligible|free\ pelota\ voucher\ benefit\ \(optional\)|free\ pelota\ voucher\ benefits\ \(optional\)|pelota\ voucher\ benefit\ \(perk\)|pelota\ voucher\ benefits\ \(perk\)|pelota\ voucher\ benefit\ \(yearly\)|pelota\ voucher\ benefits\ \(yearly\)|pelota\ voucher\ benefit\ \(seasonal\)|pelota\ voucher\ benefits\ \(seasonal\)|pelota\ voucher\ benefit\ \(unlimited\)|pelota\ voucher\ benefits\ \(unlimited\)|pelota\ voucher\ benefit\ \(for\ all\)|pelota\ voucher\ benefits\ \(for\ all\)|pelota\ voucher\ benefit\ \(season\)|pelota\ voucher\ benefits\ \(season\)|pelota\ voucher\ benefit\ for\ cousin|pelota\ voucher\ benefits\ for\ cousin|pelota\ voucher\ benefit\ for\ son|pelota\ voucher\ benefits\ for\ son|pelota\ voucher\ benefit\ for\ daughter|pelota\ voucher\ benefits\ for\ daughter|pelota\ voucher\ benefit\ for\ brother|pelota\ voucher\ benefits\ for\ brother|pelota\ voucher\ benefit\ for\ sister|pelota\ voucher\ benefits\ for\ sister|pelota\ voucher\ benefit\ for\ husband|pelota\ voucher\ benefits\ for\ husband|pelota\ voucher\ benefit\ for\ wife|pelota\ voucher\ benefits\ for\ wife|pelota\ voucher\ benefit\ for\ niece|pelota\ voucher\ benefits\ for\ niece|pelota\ voucher\ benefit\ for\ nephew|pelota\ voucher\ benefits\ for\ nephew|pelota\ voucher\ benefit\ for\ uncle|pelota\ voucher\ benefits\ for\ uncle|pelota\ voucher\ benefit\ for\ aunt|pelota\ voucher\ benefits\ for\ aunt|pelota\ voucher\ benefit\ for\ grandchild|pelota\ voucher\ benefits\ for\ grandchild|pelota\ voucher\ benefit\ for\ sibling|pelota\ voucher\ benefits\ for\ sibling|pelota\ voucher\ benefit\ for\ parent|pelota\ voucher\ benefits\ for\ parent|pelota\ voucher\ benefit\ for\ mother|pelota\ voucher\ benefits\ for\ mother|pelota\ voucher\ benefit\ for\ father|pelota\ voucher\ benefits\ for\ father|pelota\ voucher\ benefit\ for\ child|pelota\ voucher\ benefits\ for\ child|pelota\ voucher\ benefit\ for\ spouse|pelota\ voucher\ benefits\ for\ spouse|pelota\ voucher\ benefit\ for\ partner|pelota\ voucher\ benefits\ for\ partner|pelota\ voucher\ benefit\ for\ dependent|pelota\ voucher\ benefits\ for\ dependent|pelota\ voucher\ benefit\ for\ retiree|pelota\ voucher\ benefits\ for\ retiree|pelota\ voucher\ benefit\ for\ veteran|pelota\ voucher\ benefits\ for\ veteran|pelota\ voucher\ benefit\ for\ senior|pelota\ voucher\ benefits\ for\ senior|pelota\ voucher\ benefit\ for\ grandparent|pelota\ voucher\ benefits\ for\ grandparent|pelota\ voucher\ benefit\ for\ toddler|pelota\ voucher\ benefits\ for\ toddler|pelota\ voucher\ benefit\ for\ infant|pelota\ voucher\ benefits\ for\ infant|pelota\ voucher\ benefit\ for\ baby|pelota\ voucher\ benefits\ for\ baby|pelota\ voucher\ benefit\ for\ teen|pelota\ voucher\ benefits\ for\ teen|pelota\ voucher\ benefit\ for\ teenager|pelota\ voucher\ benefits\ for\ teenager|pelota\ voucher\ benefit\ for\ adult|pelota\ voucher\ benefits\ for\ adult|pelota\ voucher\ benefit\ for\ woman|pelota\ voucher\ benefits\ for\ woman|pelota\ voucher\ benefit\ for\ man|pelota\ voucher\ benefits\ for\ man|pelota\ voucher\ benefit\ for\ girl|pelota\ voucher\ benefits\ for\ girl|pelota\ voucher\ benefit\ for\ boy|pelota\ voucher\ benefits\ for\ boy|pelota\ voucher\ benefit\ for\ your\ family|pelota\ voucher\ benefits\ for\ your\ family|pelota\ voucher\ benefit\ for\ family|pelota\ voucher\ benefits\ for\ family|pelota\ voucher\ benefit\ for\ your\ friends|pelota\ voucher\ benefits\ for\ your\ friends|pelota\ voucher\ benefit\ program\ included|pelota\ voucher\ benefits\ program\ included|pelota\ voucher\ benefit\ package\ included|pelota\ voucher\ benefits\ package\ included|pelota\ voucher\ benefit\ plan\ included|pelota\ voucher\ benefits\ plan\ included|pelota\ voucher\ benefit\ for\ coworkers|pelota\ voucher\ benefits\ for\ coworkers|pelota\ voucher\ benefit\ for\ co\-workers|pelota\ voucher\ benefits\ for\ co\-workers|pelota\ voucher\ benefit\ for\ coworker|pelota\ voucher\ benefits\ for\ coworker|pelota\ voucher\ benefit\ tomorrow|pelota\ voucher\ benefits\ tomorrow|pelota\ voucher\ benefit\ forever|pelota\ voucher\ benefits\ forever|pelota\ voucher\ benefit\ plus|pelota\ voucher\ benefits\ plus|pelota\ voucher\ benefit\ tonight|pelota\ voucher\ benefits\ tonight|pelota\ voucher\ benefit\ always|pelota\ voucher\ benefits\ always|pelota\ voucher\ benefit\ \(gym\)|pelota\ voucher\ benefits\ \(gym\)|pelota\ voucher\ benefit\ for\ friend|pelota\ voucher\ benefits\ for\ friend|pelota\ voucher\ benefit\ for\ friends|pelota\ voucher\ benefits\ for\ friends|pelota\ voucher\ benefit\ for\ grandma|pelota\ voucher\ benefits\ for\ grandma|pelota\ voucher\ benefit\ of\ \$650|pelota\ voucher\ benefits\ of\ \$650|pelota\ voucher\ benefit\ worth\ \$650|pelota\ voucher\ benefits\ worth\ \$650|pelota\ voucher\ benefit\ up\ to\ \$650|pelota\ voucher\ benefits\ up\ to\ \$650|pelota\ voucher\ benefit\ \$650|pelota\ voucher\ benefits\ \$650|pelota\ voucher\ benefit\ of\ \$750|pelota\ voucher\ benefits\ of\ \$750|pelota\ voucher\ benefit\ worth\ \$750|pelota\ voucher\ benefits\ worth\ \$750|pelota\ voucher\ benefit\ up\ to\ \$750|pelota\ voucher\ benefits\ up\ to\ \$750|pelota\ voucher\ benefit\ \$750|pelota\ voucher\ benefits\ \$750|pelota\ voucher\ benefit\ of\ \$850|pelota\ voucher\ benefits\ of\ \$850|pelota\ voucher\ benefit\ worth\ \$850|pelota\ voucher\ benefits\ worth\ \$850|pelota\ voucher\ benefit\ up\ to\ \$850|pelota\ voucher\ benefits\ up\ to\ \$850|pelota\ voucher\ benefit\ \$850|pelota\ voucher\ benefits\ \$850|pelota\ voucher\ benefit\ \(pool\)|pelota\ voucher\ benefits\ \(pool\)|pelota\ voucher\ benefit\ \(court\)|pelota\ voucher\ benefits\ \(court\)|pelota\ voucher\ benefit\ \(field\)|pelota\ voucher\ benefits\ \(field\)|pelota\ voucher\ benefit\ \(track\)|pelota\ voucher\ benefits\ \(track\)|pelota\ voucher\ benefit\ \(rink\)|pelota\ voucher\ benefits\ \(rink\)|pelota\ voucher\ benefit\ \(studio\)|pelota\ voucher\ benefits\ \(studio\))[.!)]?$/.test(x));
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
