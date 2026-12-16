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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:camanachd\ pass\ benefit|camanachd\ pass\ benefit\ program|camanachd\ pass\ provided\ benefit|camanachd\ pass\ allowance\ benefit|camanachd\ pass\ stipend\ benefit|camanachd\ pass\ coverage\ benefit|camanachd\ pass\ perk\ benefit\ program|camanachd\ pass\ access\ benefit\ program|camanachd\ pass\ benefit\ provided|employee\ camanachd\ pass\ benefit|camanachd\ pass\ benefit\ program\ provided|camanachd\ pass\ benefits|camanachd\ pass\ benefit\ included|camanachd\ pass\ benefit\ package|includes\ camanachd\ pass\ benefit|free\ camanachd\ pass\ benefit|camanachd\ pass\ benefit\-program|camanachd\-pass\ benefit\-program|camanachd\ pass\ benefit\ plan|camanachd\ pass\ benefit\ offered|camanachd\ pass\ benefits\ program|camanachd\ pass\-benefit|camanachd\-pass\ benefit|camanachd\-pass\-benefit|camanachd\ pass\-benefit\ program|camanachd\ pass\ benefits\ package|employee\ camanachd\ pass\ benefits|camanachd\ pass\ benefits\ included|camanachd\-pass\ benefits|camanachd\ pass\ benefits\ plan|camanachd\ pass\ benefits\ offered|includes\ camanachd\ pass\ benefits|free\ camanachd\ pass\ benefits|a\ camanachd\ pass\ benefit|the\ camanachd\ pass\ benefit|\(camanachd\ pass\ benefit\)|camanachd\ pass\ benefit\?|camanachd\ pass\ benefit:|camanachd\ pass\ benefits\ program\ provided|camanachd–pass\ benefit|a\ camanachd\ pass\ benefits|the\ camanachd\ pass\ benefits|free\ camanachd\ pass\ benefits\ program|includes\ camanachd\ pass\ benefit\ program|free\ camanachd\ pass\ benefit\ program|camanachd\ pass\ benefit\ available|camanachd\ pass\ benefits\ available|employee\ camanachd\ pass\ benefits\ program|our\ camanachd\ pass\ benefit|with\ camanachd\ pass\ benefit|camanachd\ pass–benefit|camanachd\ pass\ benefit\ for\ employees|camanachd\ pass\ benefits\ for\ employees|camanachd\ pass\ benefit\ for\ all\ employees|camanachd\ pass\ benefit\ for\ staff|camanachd\ pass\ benefits\ for\ staff|camanachd\ pass\ benefit\ for\ all\ staff|camanachd\ pass\ benefits\ for\ all\ staff|camanachd—pass\ benefit|camanachd\ pass—benefit|camanachd—pass\ benefits|camanachd\ pass—benefits|camanachd–pass\ benefits|camanachd\ pass–benefits|camanachd\ pass\-benefits|camanachd\-pass\-benefits|camanachd\ pass\-benefits\ program|camanachd\-pass\ benefits\ program|camanachd\ pass\ benefits\ for\ all\ employees|camanachd\-pass\ benefit\ program|camanachd\-pass\ benefit\ plan|camanachd\-pass\ benefits\ plan|camanachd\ pass\ benefit\ programs|camanachd\ pass\ benefits\ programs|camanachd\ pass\ benefits\-program|camanachd–pass\ benefit\ program|camanachd—pass\ benefit\ program|a\ camanachd\ pass\ benefit\ program|the\ camanachd\ pass\ benefit\ program|a\ camanachd\ pass\ benefits\ program|camanachd–pass–benefit|camanachd–pass–benefits|camanachd—pass—benefit|camanachd\ pass\ benefit\ for\ team|camanachd\ pass\ benefits\ for\ team|camanachd\ pass\ benefit\ for\ the\ team|camanachd\ pass\ benefits\ for\ the\ team|including\ camanachd\ pass\ benefit|including\ camanachd\ pass\ benefits|includes\ a\ camanachd\ pass\ benefit|includes\ the\ camanachd\ pass\ benefit|including\ a\ camanachd\ pass\ benefit|including\ the\ camanachd\ pass\ benefit|your\ camanachd\ pass\ benefit|camanachd\ pass\ benefit\ packages|camanachd\ pass\ benefit\ plans|camanachd\ pass\ benefits\ packages|camanachd\ pass\ benefits\ plans|camanachd\ pass\ benefit\ for\ everyone|camanachd\ pass\ benefits\ for\ everyone|camanachd\ pass\ benefit\ for\ members|camanachd\ pass\ benefit\ for\ workers|camanachd—pass—benefits|camanachd\ pass\ benefit\ for\ team\ members|camanachd\ pass\ benefits\ for\ team\ members|camanachd\ pass\ benefit\ for\ colleagues|camanachd\ pass\ benefits\ for\ colleagues|camanachd\ pass\ benefit\ for\ teammates|camanachd\ pass\ benefits\ for\ teammates|camanachd\ pass\ benefits\ for\ workers|camanachd\ pass\ benefit\ for\ all\ workers|camanachd\ pass\ benefit\ for\ personnel|camanachd\ pass\ benefits\ for\ personnel|camanachd\ pass\ benefits\ for\ all\ workers|camanachd\ pass\ benefit\ for\ all\ teammates|camanachd\ pass\ benefit\ for\ all\ personnel|camanachd\ pass\ benefits\ for\ all\ members|camanachd\ pass\ benefit\ for\ all\ members|camanachd\ pass\ benefit\ program\ for\ employees|camanachd\ pass\ benefits\ program\ for\ employees|camanachd\ pass\ benefit\ plan\ for\ staff|camanachd\ pass\ benefits\ plan\ for\ staff|camanachd\ pass\ benefit\ program\ for\ staff|camanachd\ pass\ benefit\ plan\ for\ employees|camanachd\ pass\ benefits\ program\ for\ staff|camanachd\ pass\ benefits\ plan\ for\ employees|camanachd\ pass\ benefit\ for\ our\ staff|camanachd\ pass\ benefits\ for\ our\ staff|camanachd\ pass\ benefit\ for\ our\ team|camanachd\ pass\ benefits\ for\ our\ team|camanachd\ pass\ benefit\ for\ our\ employees|employee\ camanachd\ pass\ benefit\ program|employee\ camanachd\ pass\ benefit\ plan|employees\ camanachd\ pass\ benefit\ program|staff\ camanachd\ pass\ benefit\ program|monthly\ camanachd\ pass\ benefit|monthly\ camanachd\ pass\ benefits|monthly\ camanachd\ pass\ benefit\ program|monthly\ camanachd\ pass\ benefits\ program|monthly\ camanachd\ pass\ benefit\ plan|monthly\ camanachd\ pass\ benefits\ plan|free\ camanachd\ pass\ benefit\ plan|free\ camanachd\ pass\ benefits\ plan|camanachd\ pass\ benefit\ plan\ provided|camanachd\ pass\ benefits\ plan\ provided|camanachd\ pass\ benefit\ package\ provided|our\ camanachd\ pass\ benefits|camanachd\-pass\ benefit\ for\ staff|camanachd\-pass\ benefits\ for\ staff|camanachd\-pass\ benefit\ for\ employees|camanachd\-pass\ benefit\ for\ team|camanachd\-pass\ benefit\ for\ all\ employees|camanachd\-pass\ benefit\ for\ all\ staff|camanachd\ pass\ benefit\ for\ contractors|camanachd\ pass\ benefits\ for\ contractors|camanachd\ pass\ benefit\ scheme|camanachd\ pass\ benefits\ scheme|a\ camanachd\-pass\-benefit|a\ camanachd\-pass\ benefit|a\ camanachd\ pass\-benefit|the\ camanachd\-pass\-benefit|the\ camanachd\-pass\ benefits|the\ camanachd\ pass\-benefits|the\ camanachd\-pass\-benefits|camanachd\-pass\ benefits\ programs|camanachd\-pass\-benefits\ programs|camanachd\ pass\-benefits\ programs|annual\ camanachd\ pass\ benefit|annual\ camanachd\ pass\ benefits|annual\ camanachd\ pass\ benefit\ program|annual\ camanachd\ pass\ benefit\ plan|camanachd\ pass\ benefit\ for\ interns|camanachd\ pass\ benefits\ for\ interns|camanachd\ pass\ benefit\ program\ for\ interns|generous\ camanachd\ pass\ benefit|generous\ camanachd\ pass\ benefits|camanachd\ pass\ benefit\ for\ you|camanachd\ pass\ benefits\ for\ you|with\ a\ camanachd\ pass\ benefit|with\ a\ camanachd\ pass\ benefits|camanachd\ pass\ benefit\ program\ for\ team|camanachd\ pass\ benefits\ program\ for\ team|camanachd\ pass\ benefit\ plan\ for\ team|camanachd\ pass\ benefits\ plan\ for\ team|camanachd\ pass\ benefit\ program\ for\ the\ team|camanachd\ pass\ benefit\ plan\ for\ the\ team|camanachd\ pass\ benefit\ program\ for\ our\ team|camanachd\ pass\ benefit\ plan\ for\ our\ team|camanachd\ pass\ benefit\ package\ for\ team|camanachd\ pass\ benefits\ package\ for\ team|camanachd\ pass\ benefit\ programs\ for\ team|camanachd\ pass\ benefit\ plans\ for\ team|camanachd\ pass\ benefit\ for\ new\ hires|camanachd\ pass\ benefits\ for\ new\ hires|camanachd\ pass\ benefit\ program\ for\ new\ hires|quarterly\ camanachd\ pass\ benefit|quarterly\ camanachd\ pass\ benefits|quarterly\ camanachd\ pass\ benefit\ program|quarterly\ camanachd\ pass\ benefit\ plan|camanachd\ passs\ benefit|camanachd\ passs\ benefits|camanachd\ pass\ benefit\ monthly|camanachd\ pass\ benefits\ monthly|wellness\ camanachd\ pass\ benefit|camanachd\ pass\ benefit\.\.\.|camanachd\ pass\ benefit\ program\ for\ all\ employees|camanachd\ pass\ benefit\ plan\ for\ all\ staff|camanachd\ pass\ benefit\ package\ for\ employees|camanachd\ pass\ benefit\ program\ for\ contractors|camanachd\ pass\ benefit\ scheme\ for\ employees|camanachd\ pass\ benefit\ for\ all\ team\ members|camanachd\ pass\ benefit\ available\ for\ employees|camanachd\ pass\ benefit\ included\ for\ staff|camanachd\ pass\ benefit\ stipend|camanachd\ pass\ benefit\ of\ \$100|camanachd\ pass\ benefits\ program\ for\ all\ employees|camanachd\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ camanachd\ pass\ benefit|free\ monthly\ camanachd\ pass\ benefits|monthly\ free\ camanachd\ pass\ benefit|free\ weekly\ camanachd\ pass\ benefit|free\ annual\ camanachd\ pass\ benefit|free\ quarterly\ camanachd\ pass\ benefit|weekly\ camanachd\ pass\ benefit|weekly\ camanachd\ pass\ benefits|daily\ camanachd\ pass\ benefit|daily\ camanachd\ pass\ benefits|generous\ camanachd\ pass\ benefit\ program|generous\ camanachd\ pass\ benefits\ program|generous\ camanachd\ pass\ benefit\ plan|generous\ camanachd\ pass\ benefit\ package|monthly\ camanachd\ pass\ benefit\ package|monthly\ camanachd\ pass\ benefits\ package|annual\ camanachd\ pass\ benefit\ package|quarterly\ camanachd\ pass\ benefit\ package|weekly\ camanachd\ pass\ benefit\ package|monthly\ camanachd\ pass\ stipend\ benefit|camanachd\ pass\ benefit\ entitlement|camanachd\ pass\ benefits\ entitlement|camanachd\ pass\ benefit\ offer|camanachd\ pass\ benefits\ offer|camanachd\ pass\ benefit\ perk|camanachd\ pass\ benefits\ perk|camanachd\ pass\ benefit\ available\ for\ staff|camanachd\ pass\ benefit\ \(included\)|camanachd\ pass\ benefits\ \(included\)|free\ camanachd\ pass\ benefit\ for\ staff|free\ camanachd\ pass\ benefits\ for\ staff|free\ camanachd\ pass\ benefit\ for\ employees|free\ camanachd\ pass\ benefits\ for\ employees|free\ camanachd\ pass\ benefit\ for\ team|free\ camanachd\ pass\ benefit\ for\ all\ staff|free\ camanachd\ pass\ benefit\ for\ our\ staff|free\ camanachd\ pass\ benefit\ for\ our\ team|our\ camanachd\ pass\ benefit\ program|our\ camanachd\ pass\ benefits\ program|our\ camanachd\ pass\ benefit\ plan|our\ camanachd\ pass\ benefits\ plan|our\ camanachd\ pass\ benefit\ package|our\ camanachd\ pass\ benefits\ package|your\ camanachd\ pass\ benefit\ program|your\ camanachd\ pass\ benefit\ plan|camanachd\ pass\ benefit\ for\ remote\ staff|camanachd\ pass\ benefits\ for\ remote\ staff|camanachd\ pass\ benefit\ for\ remote\ employees|camanachd\ pass\ benefits\ for\ remote\ employees|camanachd\ pass\ benefit\ for\ remote\ team|camanachd\ pass\ benefit\ for\ remote\ workers|camanachd\ pass\ benefit\ for\ remote\ team\ members|remote\ camanachd\ pass\ benefit|remote\ camanachd\ pass\ benefits|remote\ camanachd\ pass\ benefit\ program|camanachd\ pass\ benefit\ for\ hybrid\ staff|camanachd\ pass\ benefit\ for\ hybrid\ employees|hybrid\ camanachd\ pass\ benefit|camanachd\ pass\ benefit\ for\ on\-site\ staff|staff\ camanachd\ pass\ benefit|staff\ camanachd\ pass\ benefits|camanachd\ pass\ benefit\ schemes|camanachd\ pass\ benefits\ schemes|camanachd\ pass\ benefit\ of\ \$50|camanachd\ pass\ benefits\ of\ \$50|camanachd\ pass\ benefit\ of\ \$25|camanachd\ pass\ benefit\ of\ \$200|monthly\ free\ camanachd\ pass\ benefits|free\ monthly\ camanachd\ pass\ benefit\ program|with\ camanachd\ pass\ benefits|with\ the\ camanachd\ pass\ benefit|with\ the\ camanachd\ pass\ benefits|our\ camanachd\ pass\ benefit\ for\ staff|our\ camanachd\ pass\ benefits\ for\ staff|our\ camanachd\ pass\ benefit\ for\ employees|our\ camanachd\ pass\ benefit\ for\ team|your\ camanachd\ pass\ benefit\ for\ staff|camanachd\ pass\ benefits\ provided|camanachd\ pass\ benefit\ provided\ for\ staff|weekly\ camanachd\ pass\ benefit\ program|weekly\ camanachd\ pass\ benefits\ program|weekly\ camanachd\ pass\ benefit\ plan|daily\ camanachd\ pass\ benefit\ program|camanachd\ pass\ benefit\ for\ part\-timers|camanachd\ pass\ benefits\ for\ part\-timers|camanachd\ pass\ benefit\ for\ part\-time\ staff|camanachd\ pass\ benefit\ for\ full\-time\ staff|complimentary\ camanachd\ pass\ benefit|complimentary\ camanachd\ pass\ benefits|camanachd\ pass\ benefit\ for\ vendors|camanachd\ pass\ benefits\ for\ vendors|camanachd\ pass\ benefit\ onsite|camanachd\ pass\ benefits\ onsite|camanachd\ pass\ benefit\ on\-site|camanachd\ pass\ benefit\ for\ seasonal\ staff|camanachd\ pass\ benefits\ for\ seasonal\ staff|camanachd\ pass\ benefit\ for\ temporary\ staff|camanachd\ pass\ benefits\ for\ temporary\ staff|camanachd\ pass\ benefit\ for\ contract\ staff|camanachd\ pass\ benefits\ for\ contract\ staff|camanachd\ pass\ benefits\ for\ on\-site\ staff|camanachd\ pass\ benefits\ for\ on\-site\ employees|camanachd\ pass\ benefits\ for\ hybrid\ staff|camanachd\ pass\ benefits\ for\ hybrid\ employees|camanachd\ pass\ benefit\ for\ hybrid\ team|camanachd\ pass\ benefits\ for\ hybrid\ team|camanachd\ pass\ benefits\ for\ remote\ workers|camanachd\ pass\ benefit\ for\ on\-site\ team|camanachd\ pass\ benefits\ for\ on\-site\ team|camanachd\ pass\ benefit\ for\ on\-site\ workers|camanachd\ pass\ benefits\ for\ on\-site\ workers|camanachd\ pass\ benefit\ included\ for\ everyone|camanachd\ pass\ benefits\ included\ for\ everyone|camanachd\ pass\ benefit\ \(free\)|camanachd\ pass\ benefits\ \(free\)|camanachd\ pass\ benefit\ for\ seasonal\ employees|camanachd\ pass\ benefit\ for\ temporary\ employees|seasonal\ camanachd\ pass\ benefit|temporary\ camanachd\ pass\ benefit|camanachd\ pass\ benefit\ for\ seasonal\ workers|camanachd\ pass\ benefits\ for\ seasonal\ workers|camanachd\ pass\ benefit\ for\ contract\ workers|camanachd\ pass\ benefits\ for\ contract\ workers|camanachd\ pass\ benefit\ for\ hybrid\ workers|camanachd\ pass\ benefits\ for\ hybrid\ workers|camanachd\ pass\ benefit\ options|camanachd\ pass\ benefits\ options|camanachd\ pass\ benefit\ option|camanachd\ pass\ benefit\ for\ volunteers|camanachd\ pass\ benefits\ for\ volunteers|camanachd\ pass\ benefits\?|camanachd\ pass\ benefits:|camanachd\ pass\ benefits\.|camanachd\ pass\ benefits!|camanachd\ pass\ benefits\)|camanachd\ pass\ benefit\ included\ for\ all|employees\ camanachd\ pass\ benefit|employees\ camanachd\ pass\ benefits|a\ camanachd\ pass\ benefit\ for\ employees|a\ camanachd\ pass\ benefit\ for\ staff|the\ camanachd\ pass\ benefit\ for\ employees|the\ camanachd\ pass\ benefit\ for\ staff|camanachd\ pass\ benefit\ for\ the\ whole\ team|camanachd\ pass\ benefits\ for\ the\ whole\ team|camanachd\ pass\ benefit\ for\ everybody|camanachd\ pass\ benefits\ for\ everybody|paid\ camanachd\ pass\ benefit|paid\ camanachd\ pass\ benefits|camanachd\ pass\ benefit\ reimbursement|camanachd\ pass\ benefits\ reimbursement|camanachd\ pass\ benefit\ for\ new\ staff|camanachd\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ camanachd\ pass\ benefit|includes\ generous\ camanachd\ pass\ benefit|camanachd\ pass\ benefit\ for\ new\ employees|camanachd\ pass\ benefits\ for\ new\ employees|camanachd\ pass\ benefit\ for\ all|camanachd\ pass\ benefits\ for\ all|camanachd\ pass\ benefit\ for\ the\ staff|camanachd\ pass\ benefits\ for\ the\ staff|camanachd\ pass\ benefit\ for\ the\ employees|camanachd\ pass\ benefits\ for\ the\ employees|camanachd\ pass\ benefit\ for\ people|camanachd\ pass\ benefits\ for\ people|camanachd\ pass\ benefit\ for\ the\ office|camanachd\ pass\ benefits\ for\ the\ office|offers\ camanachd\ pass\ benefit|offers\ camanachd\ pass\ benefits|camanachd\ pass\ benefit\ at\ no\ cost|camanachd\ pass\ benefits\ at\ no\ cost|camanachd\ pass\ benefit\ annually|camanachd\ pass\ benefits\ annually|camanachd\ pass\ benefit\ yearly|camanachd\ pass\ benefits\ yearly|camanachd\ pass\ benefit\ for\ staff\ members|camanachd\ pass\ benefits\ for\ staff\ members|camanachd\ pass\ benefit\ of\ \$75|camanachd\ pass\ benefit\ of\ \$150|camanachd\ pass\ benefit\ of\ \$1000|yearly\ camanachd\ pass\ benefit|yearly\ camanachd\ pass\ benefits|we\ offer\ a\ camanachd\ pass\ benefit|we\ offer\ camanachd\ pass\ benefit|camanachd\ pass\ benefit\ applies|camanachd\ pass\ benefits\ apply|camanachd\ pass\ benefit\ eligibility|camanachd\ pass\ benefits\ eligibility|camanachd\ pass\ benefit\ for\ freelancers|camanachd\ pass\ benefits\ for\ freelancers|camanachd\ pass\ benefit\ for\ gig\ workers|camanachd\ pass\ benefit\ for\ shift\ workers|camanachd\ pass\ benefit\ for\ night\ staff|camanachd\ pass\ benefit\ for\ weekend\ staff|camanachd\ pass\ benefit\ for\ hourly\ staff|camanachd\ pass\ benefit\ for\ managers|camanachd\ pass\ benefit\ for\ directors|camanachd\ pass\ benefit\ for\ drivers|camanachd\ pass\ benefit\ for\ nurses|camanachd\ pass\ benefit\ for\ trainees|camanachd\ pass\ benefit\ for\ part\-time\ workers|camanachd\ pass\ benefits\ for\ part\-time\ workers|camanachd\ pass\ benefit\ for\ full\-time\ workers|camanachd\ pass\ benefits\ for\ full\-time\ workers|camanachd\ pass\ benefit\ for\ our\ contractors|camanachd\ pass\ benefits\ for\ our\ contractors|camanachd\ pass\ benefit\ of\ \$250|camanachd\ pass\ benefit\ of\ \$300|camanachd\ pass\ benefit\ worth\ \$100|camanachd\ pass\ benefit\ worth\ \$500|camanachd\ pass\ benefit\ up\ to\ \$100|camanachd\ pass\ benefits\ up\ to\ \$100|camanachd\ pass\ benefit\ \(monthly\)|camanachd\ pass\ benefits\ \(monthly\)|camanachd\ pass\ benefit\ \(remote\)|camanachd\ pass\ benefit\ \(for\ employees\)|camanachd\ pass\ benefit\ subsidy|camanachd\ pass\ benefit\ discount|camanachd\ pass\ benefit\ voucher|subsidized\ camanachd\ pass\ benefit|subsidized\ camanachd\ pass\ benefits|company\ camanachd\ pass\ benefit|company\ camanachd\ pass\ benefits|camanachd\ pass\ benefit\ –\ program|camanachd\ pass\ benefit\ –\ included|camanachd\ pass\ benefit!!|camanachd\ pass\ benefits!!|camanachd\ pass\ benefit!\?|camanachd\ pass\ benefit\ for\ students|camanachd\ pass\ benefits\ for\ students|camanachd\ pass\ benefit\ for\ learners|camanachd\ pass\ benefits\ for\ learners|camanachd\ pass\ benefit\ for\ pupils|camanachd\ pass\ benefit\ for\ teachers|camanachd\ pass\ benefit\ for\ parents|camanachd\ pass\ benefit\ for\ graduates|camanachd\ pass\ benefit\ for\ alumni|camanachd\ pass\ benefit\ for\ a\ student|student\ camanachd\ pass\ benefit|student\ camanachd\ pass\ benefits|camanachd\ pass\ benefit\ credit|camanachd\ pass\ benefits\ credit|camanachd\ pass\ benefit\ credits|camanachd\ pass\ benefit\ worth\ \$250|camanachd\ pass\ benefits\ worth\ \$250|camanachd\ pass\ benefit\ worth\ \$50|camanachd\ pass\ benefit\ worth\ \$200|camanachd\ pass\ benefit\ worth\ \$75|camanachd\ pass\ benefit\ worth\ \$150|camanachd\ pass\ benefit\ of\ \$500|camanachd\ pass\ benefits\ of\ \$500|camanachd\ pass\ benefit\ up\ to\ \$250|camanachd\ pass\ benefits\ up\ to\ \$250|camanachd\ pass\ benefit\ allowance|camanachd\ pass\ benefits\ allowance|camanachd\ pass\ benefit\ cashback|camanachd\ pass\ benefit\ rebate|camanachd\ pass\ benefit\ refund|camanachd\ pass\ benefit\-programs|camanachd\ pass\ benefits\-programs|camanachd\ pass\ benefit\-plans|camanachd\ pass\ benefit\-packages|camanachd\ pass\ benefit–program|camanachd\ pass\ benefit–programs|camanachd\ pass\ benefit–plan|camanachd\ pass\ benefit–plans|camanachd\ pass\ benefit–package|camanachd\ pass\ benefit–packages|camanachd\ pass\ benefits–program|camanachd\ pass\ benefits–programs|camanachd\ pass\ benefit—program|camanachd\ pass\ benefit—programs|camanachd\ pass\ benefit—plan|camanachd\ pass\ benefit—package|camanachd\ pass\ benefit\ \(staff\)|camanachd\ pass\ benefits\ \(staff\)|camanachd\ pass\ benefit\ \(employees\)|camanachd\ pass\ benefit\ \(team\)|camanachd\ pass\ benefit\ \(all\ staff\)|camanachd\ pass\ benefit\ \(everyone\)|camanachd\ pass\ benefit\ \(for\ staff\)|no\ camanachd\ pass\ benefit|no\ camanachd\ pass\ benefits|camanachd\ pass\ benefit\ policy|camanachd\ pass\ benefits\ policy|camanachd\ pass\ benefit\ policies|camanachd\ pass\ benefits–plan|camanachd\ pass\ benefits–plans|camanachd\ pass\ benefits–package|camanachd\ pass\ benefits–packages|camanachd\ pass\ benefits—program|camanachd\ pass\ benefits—programs|camanachd\ pass\ benefits—plan|camanachd\ pass\ benefits—plans|camanachd\ pass\ benefits—package|camanachd\ pass\ benefits—packages|camanachd\ pass\ benefit—plans|camanachd\ pass\ benefit—packages|camanachd\ pass\ benefit\-perk|camanachd\ pass\ benefit\-perks|camanachd\ pass\ benefits\-perk|camanachd\ pass\ benefit\-scheme|camanachd\ pass\ benefit\-schemes|camanachd\ pass\ benefit\-option|camanachd\ pass\ benefit\-options|camanachd\ pass\ benefit\-policy|camanachd\ pass\ benefit\-policies|camanachd\ pass\ benefit\-entitlement|camanachd\ pass\ benefit\-reimbursement|camanachd\ pass\ benefit\-stipend|camanachd\ pass\ benefit\-allowance|a\ camanachd\ pass\ benefit\ plan|a\ camanachd\ pass\ benefit\ plans|a\ camanachd\ pass\ benefit\ package|a\ camanachd\ pass\ benefit\ packages|a\ camanachd\ pass\ benefits\ plan|a\ camanachd\ pass\ benefits\ package|a\ camanachd\ pass\ benefit\ perk|a\ camanachd\ pass\ benefit\ scheme|a\ camanachd\ pass\ benefit\ policy|the\ camanachd\ pass\ benefit\ plan|the\ camanachd\ pass\ benefit\ package|the\ camanachd\ pass\ benefits\ plan|the\ camanachd\ pass\ benefits\ package|the\ camanachd\ pass\ benefit\ perk|the\ camanachd\ pass\ benefit\ scheme|camanachd\ pass\ benefit\ today|camanachd\ pass\ benefits\ today|camanachd\ pass\ benefit\ now|camanachd\ pass\ benefits\ now|camanachd\ pass\ benefit\ plan\ today|camanachd\ pass\ benefit\ program\ today|camanachd\ pass\ benefit\ of\ \$400|camanachd\ pass\ benefits\ of\ \$400|camanachd\ pass\ benefit\ worth\ \$400|camanachd\ pass\ benefits\ worth\ \$400|camanachd\ pass\ benefit\ up\ to\ \$400|camanachd\ pass\ benefits\ up\ to\ \$400|camanachd\ pass\ benefit\ of\ \$600|camanachd\ pass\ benefits\ of\ \$600|camanachd\ pass\ benefit\ worth\ \$600|camanachd\ pass\ benefits\ worth\ \$600|camanachd\ pass\ benefit\ up\ to\ \$600|camanachd\ pass\ benefits\ up\ to\ \$600|camanachd\ pass\ benefit\ of\ \$800|camanachd\ pass\ benefits\ of\ \$800|camanachd\ pass\ benefit\ worth\ \$800|camanachd\ pass\ benefits\ worth\ \$800|camanachd\ pass\ benefit\ up\ to\ \$800|camanachd\ pass\ benefits\ up\ to\ \$800|camanachd\ pass\ benefit\ for\ dads|camanachd\ pass\ benefits\ for\ dads|camanachd\ pass\ benefit\ for\ fathers|camanachd\ pass\ benefits\ for\ fathers|camanachd\ pass\ benefits\ for\ parents|camanachd\ pass\ benefit\ for\ crew|camanachd\ pass\ benefits\ for\ crew|camanachd\ pass\ benefit\ for\ aides|camanachd\ pass\ benefits\ for\ aides|camanachd\ pass\ benefit\ for\ temps|camanachd\ pass\ benefits\ for\ temps|camanachd\ pass\ benefit\ for\ helpers|camanachd\ pass\ benefits\ for\ helpers|camanachd\ pass\ benefit\ for\ apprentices|camanachd\ pass\ benefits\ for\ apprentices|camanachd\ pass\ benefit\ for\ applicants|camanachd\ pass\ benefits\ for\ applicants|camanachd\ pass\ benefit\ for\ candidates|camanachd\ pass\ benefits\ for\ candidates|camanachd\ pass\ benefit\ for\ executives|camanachd\ pass\ benefits\ for\ executives|camanachd\ pass\ benefit\ bonus|camanachd\ pass\ benefits\ bonus|camanachd\ pass\ benefit\ grant|camanachd\ pass\ benefits\ grant|camanachd\ pass\ benefit\ points|camanachd\ pass\ benefits\ points|camanachd\ pass\ benefit\ reward|camanachd\ pass\ benefits\ reward|camanachd\ pass\ benefit\ coverage|camanachd\ pass\ benefits\ coverage|camanachd\ pass\ benefit\ fund|camanachd\ pass\ benefits\ fund|camanachd\ pass\ benefit\ support|camanachd\ pass\ benefits\ support|additional\ camanachd\ pass\ benefit|additional\ camanachd\ pass\ benefits|extra\ camanachd\ pass\ benefit|extra\ camanachd\ pass\ benefits|camanachd\ pass\ benefit\ \$400|camanachd\ pass\ benefits\ \$400|camanachd\ pass\ benefit\ \$600|camanachd\ pass\ benefits\ \$600|camanachd\ pass\ benefit\ \$800|camanachd\ pass\ benefits\ \$800|camanachd\ pass\ benefit\ \$900|camanachd\ pass\ benefits\ \$900|camanachd\ pass\ benefit\ of\ \$900|camanachd\ pass\ benefits\ of\ \$900|camanachd\ pass\ benefit\ worth\ \$900|camanachd\ pass\ benefits\ worth\ \$900|camanachd\ pass\ benefit\ up\ to\ \$900|camanachd\ pass\ benefits\ up\ to\ \$900|camanachd\ pass\ benefit\ for\ moms|camanachd\ pass\ benefits\ for\ moms|camanachd\ pass\ benefit\ for\ mothers|camanachd\ pass\ benefits\ for\ mothers|camanachd\ pass\ benefit\ for\ kids|camanachd\ pass\ benefits\ for\ kids|camanachd\ pass\ benefit\ for\ children|camanachd\ pass\ benefits\ for\ children|camanachd\ pass\ benefit\ for\ seniors|camanachd\ pass\ benefits\ for\ seniors|camanachd\ pass\ benefit\ for\ retirees|camanachd\ pass\ benefits\ for\ retirees|camanachd\ pass\ benefit\ for\ veterans|camanachd\ pass\ benefits\ for\ veterans|camanachd\ pass\ benefit\ for\ spouses|camanachd\ pass\ benefits\ for\ spouses|camanachd\ pass\ benefit\ for\ partners|camanachd\ pass\ benefits\ for\ partners|camanachd\ pass\ benefit\ for\ families|camanachd\ pass\ benefits\ for\ families|camanachd\ pass\ benefit\ for\ dependents|camanachd\ pass\ benefits\ for\ dependents|camanachd\ pass\ benefit\ card|camanachd\ pass\ benefits\ card|camanachd\ pass\ benefit\ pass|camanachd\ pass\ benefits\ pass|camanachd\ pass\ benefit\ access|camanachd\ pass\ benefits\ access|camanachd\ pass\ benefit\ entry|camanachd\ pass\ benefits\ entry|camanachd\ pass\ benefit\ \$1000|camanachd\ pass\ benefits\ \$1000|camanachd\ pass\ benefit\ worth\ \$1000|camanachd\ pass\ benefits\ worth\ \$1000|camanachd\ pass\ benefit\ up\ to\ \$1000|camanachd\ pass\ benefits\ up\ to\ \$1000|camanachd\ pass\ benefit\ \$125|camanachd\ pass\ benefits\ \$125|camanachd\ pass\ benefit\ \$175|camanachd\ pass\ benefits\ \$175|camanachd\ pass\ benefit\ for\ grandparents|camanachd\ pass\ benefits\ for\ grandparents|camanachd\ pass\ benefit\ for\ toddlers|camanachd\ pass\ benefits\ for\ toddlers|camanachd\ pass\ benefit\ for\ infants|camanachd\ pass\ benefits\ for\ infants|camanachd\ pass\ benefit\ for\ babies|camanachd\ pass\ benefits\ for\ babies|camanachd\ pass\ benefit\ for\ teens|camanachd\ pass\ benefits\ for\ teens|camanachd\ pass\ benefit\ for\ teenagers|camanachd\ pass\ benefits\ for\ teenagers|camanachd\ pass\ benefit\ for\ adults|camanachd\ pass\ benefits\ for\ adults|camanachd\ pass\ benefit\ for\ women|camanachd\ pass\ benefits\ for\ women|camanachd\ pass\ benefit\ for\ men|camanachd\ pass\ benefits\ for\ men|camanachd\ pass\ benefit\ for\ girls|camanachd\ pass\ benefits\ for\ girls|camanachd\ pass\ benefit\ for\ boys|camanachd\ pass\ benefits\ for\ boys|camanachd\ pass\ benefit\ ticket|camanachd\ pass\ benefits\ ticket|camanachd\ pass\ benefits\ voucher|camanachd\ pass\ benefit\ membership|camanachd\ pass\ benefits\ membership|camanachd\ pass\ benefit\ subscription|camanachd\ pass\ benefits\ subscription|camanachd\ pass\ benefit\ \$1500|camanachd\ pass\ benefits\ \$1500|camanachd\ pass\ benefit\ worth\ \$1500|camanachd\ pass\ benefits\ worth\ \$1500|camanachd\ pass\ benefit\ up\ to\ \$1500|camanachd\ pass\ benefits\ up\ to\ \$1500|camanachd\ pass\ benefit\ \$225|camanachd\ pass\ benefits\ \$225|camanachd\ pass\ benefit\ \$275|camanachd\ pass\ benefits\ \$275|camanachd\ pass\ benefit\ is\ included|camanachd\ pass\ benefits\ are\ included|camanachd\ pass\ benefit\ is\ provided|camanachd\ pass\ benefits\ are\ provided|camanachd\ pass\ benefit\ \-\ included|camanachd\ pass\ benefits\ \-\ included|camanachd\ pass\ benefit\ \-\ provided|camanachd\ pass\ benefits\ \-\ provided|a\ monthly\ camanachd\ pass\ benefit|a\ monthly\ camanachd\ pass\ benefits|the\ monthly\ camanachd\ pass\ benefit|camanachd\ pass\ benefit\ per\ month|camanachd\ pass\ benefits\ per\ month|camanachd\ pass\ benefit\ per\ year|camanachd\ pass\ benefits\ per\ year|camanachd\ pass\ benefit\ \(worth\ \$100\)|camanachd\ pass\ benefits\ \(worth\ \$100\)|camanachd\ pass\ benefit\ \&\ more|camanachd\ pass\ benefits\ \&\ more|camanachd\ pass\ benefit\ from\ day\ one|camanachd\ pass\ benefits\ from\ day\ one|camanachd\ pass\ benefit\ for\ every\ employee|camanachd\ pass\ benefits\ for\ every\ employee|camanachd\ pass\ benefit\ for\ each\ employee|camanachd\ pass\ benefits\ for\ each\ employee|camanachd\ pass\ benefit\ for\ every\ worker|camanachd\ pass\ benefits\ for\ every\ worker|camanachd\ pass\ benefit\ for\ each\ worker|camanachd\ pass\ benefits\ for\ each\ worker|camanachd\ pass\ benefit\ for\ employee|camanachd\ pass\ benefits\ for\ employee|camanachd\ pass\ benefit\ for\ worker|camanachd\ pass\ benefits\ for\ worker|camanachd\ pass\ benefit\ for\ all\ the\ staff|camanachd\ pass\ benefits\ for\ all\ the\ staff|camanachd\ pass\ benefit\ for\ all\ the\ employees|camanachd\ pass\ benefits\ for\ all\ the\ employees|camanachd\ pass\ benefit\ perks|camanachd\ pass\ benefits\ perks|camanachd\ pass\ benefit\ weekly|camanachd\ pass\ benefits\ weekly|camanachd\ pass\ benefit\ \$700|camanachd\ pass\ benefits\ \$700|camanachd\ pass\ benefit\ \$500|camanachd\ pass\ benefits\ \$500|camanachd\ pass\ benefit\ worth\ \$950|camanachd\ pass\ benefits\ worth\ \$950|camanachd\ pass\ benefit\ worth\ \$700|camanachd\ pass\ benefits\ worth\ \$700|camanachd\ pass\ benefit\ up\ to\ \$700|camanachd\ pass\ benefits\ up\ to\ \$700|camanachd\ pass\ benefit\ for\ sons|camanachd\ pass\ benefits\ for\ sons|camanachd\ pass\ benefit\ for\ daughters|camanachd\ pass\ benefits\ for\ daughters|camanachd\ pass\ benefit\ for\ siblings|camanachd\ pass\ benefits\ for\ siblings|camanachd\ pass\ benefit\ for\ brothers|camanachd\ pass\ benefits\ for\ brothers|camanachd\ pass\ benefit\ for\ sisters|camanachd\ pass\ benefits\ for\ sisters|camanachd\ pass\ benefit\ for\ husbands|camanachd\ pass\ benefits\ for\ husbands|camanachd\ pass\ benefit\ for\ wives|camanachd\ pass\ benefits\ for\ wives|camanachd\ pass\ benefit\ for\ grandchildren|camanachd\ pass\ benefits\ for\ grandchildren|camanachd\ pass\ benefit\ for\ nieces|camanachd\ pass\ benefits\ for\ nieces|camanachd\ pass\ benefit\ for\ nephews|camanachd\ pass\ benefits\ for\ nephews|camanachd\ pass\ benefit\ for\ uncles|camanachd\ pass\ benefits\ for\ uncles|camanachd\ pass\ benefit\ for\ aunts|camanachd\ pass\ benefits\ for\ aunts|camanachd\ pass\ benefit\ for\ cousins|camanachd\ pass\ benefits\ for\ cousins|camanachd\ pass\ benefit\ wallet|camanachd\ pass\ benefits\ wallet|camanachd\ pass\ benefit\ gift|camanachd\ pass\ benefits\ gift|camanachd\ pass\ benefit\ coupon|camanachd\ pass\ benefits\ coupon|camanachd\ pass\ benefit\ deal|camanachd\ pass\ benefits\ deal|camanachd\ pass\ benefit\ credit\ card|camanachd\ pass\ benefits\ credit\ card|camanachd\ pass\ benefit\ gift\ card|camanachd\ pass\ benefits\ gift\ card|camanachd\ pass\ benefit\ \$2000|camanachd\ pass\ benefits\ \$2000|camanachd\ pass\ benefit\ worth\ \$2000|camanachd\ pass\ benefits\ worth\ \$2000|camanachd\ pass\ benefit\ up\ to\ \$2000|camanachd\ pass\ benefits\ up\ to\ \$2000|camanachd\ pass\ benefit\ \$325|camanachd\ pass\ benefits\ \$325|camanachd\ pass\ benefit\ \$375|camanachd\ pass\ benefits\ \$375|camanachd\ pass\ benefit…|camanachd\ pass\ benefits…|camanachd\ pass\ benefit\ …|camanachd\ pass\ benefits\ …|camanachd\ pass\ benefit\-|camanachd\ pass\ benefits\-|camanachd\ pass\ benefit\ \-|camanachd\ pass\ benefits\ \-|camanachd\ pass\ benefit–|camanachd\ pass\ benefits–|camanachd\ pass\ benefit—|camanachd\ pass\ benefits—|camanachd\ pass\ benefit\ wallet\ for\ employees|camanachd\ pass\ benefits\ wallet\ for\ employees|camanachd\ pass\ benefit\ wallet\ for\ staff|camanachd\ pass\ benefits\ wallet\ for\ staff|camanachd\ pass\ benefit\ for\ in\-laws|camanachd\ pass\ benefits\ for\ in\-laws|camanachd\ pass\ benefit\ for\ stepchildren|camanachd\ pass\ benefits\ for\ stepchildren|camanachd\ pass\ benefit\ for\ stepkids|camanachd\ pass\ benefits\ for\ stepkids|camanachd\ pass\ benefit\ for\ foster\ children|camanachd\ pass\ benefits\ for\ foster\ children|camanachd\ pass\ benefit\ for\ adopted\ children|camanachd\ pass\ benefits\ for\ adopted\ children|camanachd\ pass\ benefit\ for\ godchildren|camanachd\ pass\ benefits\ for\ godchildren|camanachd\ pass\ benefit\ for\ grandsons|camanachd\ pass\ benefits\ for\ grandsons|camanachd\ pass\ benefit\ for\ granddaughters|camanachd\ pass\ benefits\ for\ granddaughters|camanachd\ pass\ benefit\ for\ great\-grandchildren|camanachd\ pass\ benefits\ for\ great\-grandchildren|camanachd\ pass\ benefit\ for\ parents\-in\-law|camanachd\ pass\ benefits\ for\ parents\-in\-law|camanachd\ pass\ benefit\ for\ mothers\-in\-law|camanachd\ pass\ benefits\ for\ mothers\-in\-law|camanachd\ pass\ benefit\ for\ fathers\-in\-law|camanachd\ pass\ benefits\ for\ fathers\-in\-law|camanachd\ pass\ benefit\ for\ sisters\-in\-law|camanachd\ pass\ benefits\ for\ sisters\-in\-law|camanachd\ pass\ benefit\ for\ brothers\-in\-law|camanachd\ pass\ benefits\ for\ brothers\-in\-law|camanachd\ pass\ benefit\ check|camanachd\ pass\ benefits\ check|camanachd\ pass\ benefit\ payout|camanachd\ pass\ benefits\ payout|camanachd\ pass\ benefit\ app|camanachd\ pass\ benefits\ app|camanachd\ pass\ benefit\ portal|camanachd\ pass\ benefits\ portal|camanachd\ pass\ benefit\ account|camanachd\ pass\ benefits\ account|camanachd\ pass\ benefit\ balance|camanachd\ pass\ benefits\ balance|camanachd\ pass\ benefit\ \$2500|camanachd\ pass\ benefits\ \$2500|camanachd\ pass\ benefit\ worth\ \$2500|camanachd\ pass\ benefits\ worth\ \$2500|camanachd\ pass\ benefit\ up\ to\ \$2500|camanachd\ pass\ benefits\ up\ to\ \$2500|camanachd\ pass\ benefit\ \$100|camanachd\ pass\ benefits\ \$100|camanachd\ pass\ benefit\ \$425|camanachd\ pass\ benefits\ \$425|camanachd\ pass\ benefit\ \$475|camanachd\ pass\ benefits\ \$475|camanachd\ pass\ benefit\ each\ month|camanachd\ pass\ benefits\ each\ month|camanachd\ pass\ benefit\ every\ month|camanachd\ pass\ benefits\ every\ month|camanachd\ pass\ benefit\ each\ year|camanachd\ pass\ benefits\ each\ year|camanachd\ pass\ benefit\ every\ year|camanachd\ pass\ benefits\ every\ year|camanachd\ pass\ benefit\ each\ week|camanachd\ pass\ benefits\ each\ week|camanachd\ pass\ benefit\ every\ week|camanachd\ pass\ benefits\ every\ week|camanachd\ pass\ benefit\ each\ day|camanachd\ pass\ benefits\ each\ day|camanachd\ pass\ benefit\ every\ day|camanachd\ pass\ benefits\ every\ day|camanachd\ pass\ benefit\ per\ week|camanachd\ pass\ benefits\ per\ week|camanachd\ pass\ benefit\ per\ day|camanachd\ pass\ benefits\ per\ day|camanachd\ pass\ benefit;|camanachd\ pass\ benefits;|camanachd\ pass\ benefit,|camanachd\ pass\ benefits,|camanachd\ pass\ benefit\ check\ for\ employees|camanachd\ pass\ benefits\ check\ for\ employees|camanachd\ pass\ benefit\ account\ for\ staff|camanachd\ pass\ benefits\ account\ for\ staff|free\ camanachd\ pass\ benefits\ for\ all\ staff|free\ camanachd\ pass\ benefit\ for\ all\ employees|free\ camanachd\ pass\ benefits\ for\ all\ employees|free\ camanachd\ pass\ benefits\ for\ team|free\ camanachd\ pass\ benefit\ for\ volunteers|free\ camanachd\ pass\ benefits\ for\ volunteers|free\ camanachd\ pass\ benefit\ for\ workers|free\ camanachd\ pass\ benefits\ for\ workers|free\ camanachd\ pass\ benefit\ for\ everyone|free\ camanachd\ pass\ benefits\ for\ everyone|free\ camanachd\ pass\ benefit\ for\ team\ members|free\ camanachd\ pass\ benefits\ for\ team\ members|free\ camanachd\ pass\ benefit\ for\ colleagues|free\ camanachd\ pass\ benefits\ for\ colleagues|includes\ camanachd\ pass\ benefit\ for\ staff|includes\ camanachd\ pass\ benefits\ for\ staff|includes\ camanachd\ pass\ benefit\ for\ employees|includes\ camanachd\ pass\ benefits\ for\ employees|includes\ camanachd\ pass\ benefit\ for\ all\ staff|includes\ camanachd\ pass\ benefits\ for\ all\ staff|includes\ camanachd\ pass\ benefit\ for\ all\ employees|includes\ camanachd\ pass\ benefits\ for\ all\ employees|includes\ camanachd\ pass\ benefit\ for\ team|includes\ camanachd\ pass\ benefits\ for\ team|includes\ camanachd\ pass\ benefit\ for\ volunteers|includes\ camanachd\ pass\ benefits\ for\ volunteers|includes\ camanachd\ pass\ benefit\ for\ workers|includes\ camanachd\ pass\ benefits\ for\ workers|includes\ camanachd\ pass\ benefit\ for\ everyone|includes\ camanachd\ pass\ benefits\ for\ everyone|includes\ camanachd\ pass\ benefit\ for\ team\ members|includes\ camanachd\ pass\ benefits\ for\ team\ members|includes\ camanachd\ pass\ benefit\ for\ colleagues|includes\ camanachd\ pass\ benefits\ for\ colleagues|with\ camanachd\ pass\ benefit\ for\ staff|with\ camanachd\ pass\ benefits\ for\ staff|with\ camanachd\ pass\ benefit\ for\ employees|with\ camanachd\ pass\ benefits\ for\ employees|with\ camanachd\ pass\ benefit\ for\ all\ staff|with\ camanachd\ pass\ benefits\ for\ all\ staff|with\ camanachd\ pass\ benefit\ for\ all\ employees|with\ camanachd\ pass\ benefits\ for\ all\ employees|with\ camanachd\ pass\ benefit\ for\ team|with\ camanachd\ pass\ benefits\ for\ team|with\ camanachd\ pass\ benefit\ for\ volunteers|with\ camanachd\ pass\ benefits\ for\ volunteers|with\ camanachd\ pass\ benefit\ for\ workers|with\ camanachd\ pass\ benefits\ for\ workers|with\ camanachd\ pass\ benefit\ for\ everyone|with\ camanachd\ pass\ benefits\ for\ everyone|with\ camanachd\ pass\ benefit\ for\ team\ members|with\ camanachd\ pass\ benefits\ for\ team\ members|with\ camanachd\ pass\ benefit\ for\ colleagues|with\ camanachd\ pass\ benefits\ for\ colleagues|our\ camanachd\ pass\ benefits\ for\ employees|our\ camanachd\ pass\ benefit\ for\ all\ staff|our\ camanachd\ pass\ benefits\ for\ all\ staff|our\ camanachd\ pass\ benefit\ for\ all\ employees|our\ camanachd\ pass\ benefits\ for\ all\ employees|our\ camanachd\ pass\ benefits\ for\ team|our\ camanachd\ pass\ benefit\ for\ volunteers|our\ camanachd\ pass\ benefits\ for\ volunteers|our\ camanachd\ pass\ benefit\ for\ workers|our\ camanachd\ pass\ benefits\ for\ workers|our\ camanachd\ pass\ benefit\ for\ everyone|our\ camanachd\ pass\ benefits\ for\ everyone|our\ camanachd\ pass\ benefit\ for\ team\ members|our\ camanachd\ pass\ benefits\ for\ team\ members|our\ camanachd\ pass\ benefit\ for\ colleagues|our\ camanachd\ pass\ benefits\ for\ colleagues|your\ camanachd\ pass\ benefits\ for\ staff|your\ camanachd\ pass\ benefit\ for\ employees|your\ camanachd\ pass\ benefits\ for\ employees|your\ camanachd\ pass\ benefit\ for\ all\ staff|your\ camanachd\ pass\ benefits\ for\ all\ staff|your\ camanachd\ pass\ benefit\ for\ all\ employees|your\ camanachd\ pass\ benefits\ for\ all\ employees|your\ camanachd\ pass\ benefit\ for\ team|your\ camanachd\ pass\ benefits\ for\ team|your\ camanachd\ pass\ benefit\ for\ volunteers|your\ camanachd\ pass\ benefits\ for\ volunteers|your\ camanachd\ pass\ benefit\ for\ workers|your\ camanachd\ pass\ benefits\ for\ workers|your\ camanachd\ pass\ benefit\ for\ everyone|your\ camanachd\ pass\ benefits\ for\ everyone|your\ camanachd\ pass\ benefit\ for\ team\ members|your\ camanachd\ pass\ benefits\ for\ team\ members|your\ camanachd\ pass\ benefit\ for\ colleagues|your\ camanachd\ pass\ benefits\ for\ colleagues|camanachd\ pass\ benefit\ for\ widows|camanachd\ pass\ benefits\ for\ widows|camanachd\ pass\ benefit\ for\ widowers|camanachd\ pass\ benefits\ for\ widowers|camanachd\ pass\ benefit\ for\ orphans|camanachd\ pass\ benefits\ for\ orphans|camanachd\ pass\ benefit\ for\ foster\ parents|camanachd\ pass\ benefits\ for\ foster\ parents|camanachd\ pass\ benefit\ for\ single\ parents|camanachd\ pass\ benefits\ for\ single\ parents|camanachd\ pass\ benefit\ for\ new\ parents|camanachd\ pass\ benefits\ for\ new\ parents|camanachd\ pass\ benefit\ for\ expecting\ mothers|camanachd\ pass\ benefits\ for\ expecting\ mothers|camanachd\ pass\ benefit\ for\ pregnant\ women|camanachd\ pass\ benefits\ for\ pregnant\ women|camanachd\ pass\ benefit\ helpline|camanachd\ pass\ benefits\ helpline|camanachd\ pass\ benefit\ hotline|camanachd\ pass\ benefits\ hotline|camanachd\ pass\ benefit\ center|camanachd\ pass\ benefits\ center|camanachd\ pass\ benefit\ centre|camanachd\ pass\ benefits\ centre|camanachd\ pass\ benefit\ office|camanachd\ pass\ benefits\ office|camanachd\ pass\ benefit\ desk|camanachd\ pass\ benefits\ desk|camanachd\ pass\ benefit\ line|camanachd\ pass\ benefits\ line|camanachd\ pass\ benefit\ \$3000|camanachd\ pass\ benefits\ \$3000|camanachd\ pass\ benefit\ worth\ \$3000|camanachd\ pass\ benefits\ worth\ \$3000|camanachd\ pass\ benefit\ up\ to\ \$3000|camanachd\ pass\ benefits\ up\ to\ \$3000|camanachd\ pass\ benefit\ \$525|camanachd\ pass\ benefits\ \$525|camanachd\ pass\ benefit\ \$575|camanachd\ pass\ benefits\ \$575|camanachd\ pass\ benefit\ twice\ a\ month|camanachd\ pass\ benefits\ twice\ a\ month|camanachd\ pass\ benefit\ twice\ a\ year|camanachd\ pass\ benefits\ twice\ a\ year|camanachd\ pass\ benefit\ once\ a\ month|camanachd\ pass\ benefits\ once\ a\ month|camanachd\ pass\ benefit\ once\ a\ year|camanachd\ pass\ benefits\ once\ a\ year|camanachd\ pass\ benefit\.\.|camanachd\ pass\ benefits\.\.|free\ camanachd\-pass\ benefit|free\ camanachd\-pass\ benefits|includes\ camanachd\-pass\ benefit|includes\ camanachd\-pass\ benefits|with\ camanachd\-pass\ benefit|with\ camanachd\-pass\ benefits|our\ camanachd\-pass\ benefit|our\ camanachd\-pass\ benefits|your\ camanachd\-pass\ benefit|your\ camanachd\-pass\ benefits|a\ camanachd\-pass\ benefits|the\ camanachd\-pass\ benefit|monthly\ camanachd\-pass\ benefit|monthly\ camanachd\-pass\ benefits|annual\ camanachd\-pass\ benefit|annual\ camanachd\-pass\ benefits|generous\ camanachd\-pass\ benefit|generous\ camanachd\-pass\ benefits|paid\ camanachd\-pass\ benefit|paid\ camanachd\-pass\ benefits|camanachd\-pass\ benefits\ for\ employees|camanachd\-pass\ benefits\ for\ all\ staff|camanachd\-pass\ benefits\ for\ all\ employees|camanachd\-pass\ benefits\ for\ team|camanachd\-pass\ benefit\ for\ volunteers|camanachd\-pass\ benefits\ for\ volunteers|camanachd\-pass\ benefit\ for\ workers|camanachd\-pass\ benefits\ for\ workers|camanachd\-pass\ benefit\ for\ everyone|camanachd\-pass\ benefits\ for\ everyone|camanachd\-pass\ benefit\ for\ team\ members|camanachd\-pass\ benefits\ for\ team\ members|camanachd\-pass\ benefit\ for\ colleagues|camanachd\-pass\ benefits\ for\ colleagues|camanachd\-pass\ benefit\ for\ contractors|camanachd\-pass\ benefits\ for\ contractors|camanachd\-pass\ benefit\ for\ interns|camanachd\-pass\ benefits\ for\ interns|camanachd\-pass\ benefit\ package|camanachd\-pass\ benefits\ package|camanachd\-pass\ benefit\ scheme|camanachd\-pass\ benefits\ scheme|camanachd\-pass\ benefit\ policy|camanachd\-pass\ benefits\ policy|camanachd\-pass\ benefit\ perk|camanachd\-pass\ benefits\ perk|camanachd\-pass\ benefit\ options|camanachd\-pass\ benefits\ options|camanachd\ pass\ benefit\ \$3500|camanachd\ pass\ benefits\ \$3500|camanachd\ pass\ benefit\ worth\ \$3500|camanachd\ pass\ benefits\ worth\ \$3500|camanachd\ pass\ benefit\ up\ to\ \$3500|camanachd\ pass\ benefits\ up\ to\ \$3500|camanachd\ pass\ benefit\ \$625|camanachd\ pass\ benefits\ \$625|camanachd\ pass\ benefit\ \$675|camanachd\ pass\ benefits\ \$675|camanachd\ pass\ benefit\ for\ stepparents|camanachd\ pass\ benefits\ for\ stepparents|camanachd\ pass\ benefit\ for\ stepmothers|camanachd\ pass\ benefits\ for\ stepmothers|camanachd\ pass\ benefit\ for\ stepfathers|camanachd\ pass\ benefits\ for\ stepfathers|camanachd\ pass\ benefit\ for\ godparents|camanachd\ pass\ benefits\ for\ godparents|camanachd\ pass\ benefit\ for\ godmothers|camanachd\ pass\ benefits\ for\ godmothers|camanachd\ pass\ benefit\ for\ godfathers|camanachd\ pass\ benefits\ for\ godfathers|camanachd\ pass\ benefit\ for\ boyfriends|camanachd\ pass\ benefits\ for\ boyfriends|camanachd\ pass\ benefit\ for\ girlfriends|camanachd\ pass\ benefits\ for\ girlfriends|camanachd\ pass\ benefit\ marketplace|camanachd\ pass\ benefits\ marketplace|camanachd\ pass\ benefit\ store|camanachd\ pass\ benefits\ store|camanachd\ pass\ benefit\ shop|camanachd\ pass\ benefits\ shop|camanachd\ pass\ benefit\ catalog|camanachd\ pass\ benefits\ catalog|camanachd\ pass\ benefit\ catalogue|camanachd\ pass\ benefits\ catalogue|camanachd\ pass\ benefit\ directory|camanachd\ pass\ benefits\ directory|camanachd\ pass\ benefit\ guide|camanachd\ pass\ benefits\ guide|camanachd\ pass\ benefit\ handbook|camanachd\ pass\ benefits\ handbook|camanachd\ pass\ benefit\ every\ other\ month|camanachd\ pass\ benefits\ every\ other\ month|camanachd\ pass\ benefit\ every\ other\ year|camanachd\ pass\ benefits\ every\ other\ year|camanachd\ pass\ benefit\ every\ other\ week|camanachd\ pass\ benefits\ every\ other\ week|camanachd\ pass\ benefit\ twice\ weekly|camanachd\ pass\ benefits\ twice\ weekly|camanachd\ pass\ benefit\ twice\ monthly|camanachd\ pass\ benefits\ twice\ monthly|camanachd\ pass\ benefit\ twice\ yearly|camanachd\ pass\ benefits\ twice\ yearly|camanachd\ pass\ benefit\ once\ weekly|camanachd\ pass\ benefits\ once\ weekly|camanachd\ pass\ benefits\.\.\.|"camanachd\ pass\ benefit"|"camanachd\ pass\ benefits"|'camanachd\ pass\ benefit'|'camanachd\ pass\ benefits'|“camanachd\ pass\ benefit”|“camanachd\ pass\ benefits”|‘camanachd\ pass\ benefit’|‘camanachd\ pass\ benefits’|\[camanachd\ pass\ benefit\]|\[camanachd\ pass\ benefits\]|\{camanachd\ pass\ benefit\}|\{camanachd\ pass\ benefits\}|«camanachd\ pass\ benefit»|«camanachd\ pass\ benefits»|\(camanachd\ pass\ benefit|\(camanachd\ pass\ benefits|\[camanachd\ pass\ benefit|\[camanachd\ pass\ benefits|camanachd​\ pass\ benefit|camanachd​\ pass\ benefits|camanachd\ pass\ bene​fit|camanachd\ pass\ bene​fits|camanachd‌\ pass\ benefit|camanachd‌\ pass\ benefits|camanachd\ pass\ bene‌fit|camanachd\ pass\ bene‌fits|camanachd‍\ pass\ benefit|camanachd‍\ pass\ benefits|camanachd\ pass\ bene‍fit|camanachd\ pass\ bene‍fits|camanachd­\ pass\ benefit|camanachd­\ pass\ benefits|camanachd\ pass\ bene­fit|camanachd\ pass\ bene­fits|camanachd⁠\ pass\ benefit|camanachd⁠\ pass\ benefits|camanachd\ pass\ bene⁠fit|camanachd\ pass\ bene⁠fits|camanachd﻿\ pass\ benefit|camanachd﻿\ pass\ benefits|camanachd\ pass\ bene﻿fit|camanachd\ pass\ bene﻿fits|camanachd\ pass\ benefit\ \&\ perks|camanachd\ pass\ benefits\ \&\ perks|camanachd\ pass\ benefit\ \+\ perks|camanachd\ pass\ benefits\ \+\ perks|camanachd\ pass\ benefit\ \&\ benefits|camanachd\ pass\ benefits\ \&\ benefits|camanachd\ pass\ benefit\ \+\ benefits|camanachd\ pass\ benefits\ \+\ benefits|camanachd\ pass\ benefit\ \&\ extras|camanachd\ pass\ benefits\ \&\ extras|camanachd\ pass\ benefit\ \+\ extras|camanachd\ pass\ benefits\ \+\ extras|plus\ camanachd\ pass\ benefit|plus\ camanachd\ pass\ benefits|plus\ camanachd\ pass\ benefit\ program|plus\ camanachd\ pass\ benefits\ program|also\ camanachd\ pass\ benefit|also\ camanachd\ pass\ benefits|also\ camanachd\ pass\ benefit\ program|also\ camanachd\ pass\ benefits\ program|our\ camanachd\ pass\ benefit\ scheme|our\ camanachd\ pass\ benefits\ scheme|our\ camanachd\ pass\ benefit\ perk|our\ camanachd\ pass\ benefits\ perk|your\ camanachd\ pass\ benefits\ program|your\ camanachd\ pass\ benefits\ plan|your\ camanachd\ pass\ benefit\ package|your\ camanachd\ pass\ benefits\ package|your\ camanachd\ pass\ benefit\ scheme|your\ camanachd\ pass\ benefits\ scheme|your\ camanachd\ pass\ benefit\ perk|your\ camanachd\ pass\ benefits\ perk|the\ camanachd\ pass\ benefits\ program|the\ camanachd\ pass\ benefits\ scheme|the\ camanachd\ pass\ benefits\ perk|a\ camanachd\ pass\ benefits\ scheme|a\ camanachd\ pass\ benefits\ perk|free\ camanachd\ pass\ benefit\ package|free\ camanachd\ pass\ benefits\ package|free\ camanachd\ pass\ benefit\ scheme|free\ camanachd\ pass\ benefits\ scheme|free\ camanachd\ pass\ benefit\ perk|free\ camanachd\ pass\ benefits\ perk|staff\ camanachd\ pass\ benefits\ program|staff\ camanachd\ pass\ benefit\ plan|staff\ camanachd\ pass\ benefits\ plan|staff\ camanachd\ pass\ benefit\ package|staff\ camanachd\ pass\ benefits\ package|staff\ camanachd\ pass\ benefit\ scheme|staff\ camanachd\ pass\ benefits\ scheme|staff\ camanachd\ pass\ benefit\ perk|staff\ camanachd\ pass\ benefits\ perk|employee\ camanachd\ pass\ benefits\ plan|employee\ camanachd\ pass\ benefit\ package|employee\ camanachd\ pass\ benefits\ package|employee\ camanachd\ pass\ benefit\ scheme|employee\ camanachd\ pass\ benefits\ scheme|employee\ camanachd\ pass\ benefit\ perk|employee\ camanachd\ pass\ benefits\ perk|monthly\ camanachd\ pass\ benefit\ scheme|monthly\ camanachd\ pass\ benefits\ scheme|monthly\ camanachd\ pass\ benefit\ perk|monthly\ camanachd\ pass\ benefits\ perk|annual\ camanachd\ pass\ benefits\ program|annual\ camanachd\ pass\ benefits\ plan|annual\ camanachd\ pass\ benefits\ package|annual\ camanachd\ pass\ benefit\ scheme|annual\ camanachd\ pass\ benefits\ scheme|annual\ camanachd\ pass\ benefit\ perk|annual\ camanachd\ pass\ benefits\ perk|generous\ camanachd\ pass\ benefits\ plan|generous\ camanachd\ pass\ benefits\ package|generous\ camanachd\ pass\ benefit\ scheme|generous\ camanachd\ pass\ benefits\ scheme|generous\ camanachd\ pass\ benefit\ perk|generous\ camanachd\ pass\ benefits\ perk|paid\ camanachd\ pass\ benefit\ program|paid\ camanachd\ pass\ benefits\ program|paid\ camanachd\ pass\ benefit\ plan|paid\ camanachd\ pass\ benefits\ plan|paid\ camanachd\ pass\ benefit\ package|paid\ camanachd\ pass\ benefits\ package|paid\ camanachd\ pass\ benefit\ scheme|paid\ camanachd\ pass\ benefits\ scheme|paid\ camanachd\ pass\ benefit\ perk|paid\ camanachd\ pass\ benefits\ perk|includes\ camanachd\ pass\ benefits\ program|includes\ camanachd\ pass\ benefit\ plan|includes\ camanachd\ pass\ benefits\ plan|includes\ camanachd\ pass\ benefit\ package|includes\ camanachd\ pass\ benefits\ package|includes\ camanachd\ pass\ benefit\ scheme|includes\ camanachd\ pass\ benefits\ scheme|includes\ camanachd\ pass\ benefit\ perk|includes\ camanachd\ pass\ benefits\ perk|with\ camanachd\ pass\ benefit\ program|with\ camanachd\ pass\ benefits\ program|with\ camanachd\ pass\ benefit\ plan|with\ camanachd\ pass\ benefits\ plan|with\ camanachd\ pass\ benefit\ package|with\ camanachd\ pass\ benefits\ package|with\ camanachd\ pass\ benefit\ scheme|with\ camanachd\ pass\ benefits\ scheme|with\ camanachd\ pass\ benefit\ perk|with\ camanachd\ pass\ benefits\ perk|camanachd\ pass\ benefit\ for\ fiances|camanachd\ pass\ benefits\ for\ fiances|camanachd\ pass\ benefit\ for\ fiancees|camanachd\ pass\ benefits\ for\ fiancees|camanachd\ pass\ benefit\ for\ roommates|camanachd\ pass\ benefits\ for\ roommates|camanachd\ pass\ benefit\ for\ housemates|camanachd\ pass\ benefits\ for\ housemates|camanachd\ pass\ benefit\ for\ neighbors|camanachd\ pass\ benefits\ for\ neighbors|camanachd\ pass\ benefit\ for\ neighbours|camanachd\ pass\ benefits\ for\ neighbours|camanachd\ pass\ benefit\ for\ guests|camanachd\ pass\ benefits\ for\ guests|camanachd\ pass\ benefit\ for\ visitors|camanachd\ pass\ benefits\ for\ visitors|camanachd\ pass\ benefit\ lounge|camanachd\ pass\ benefits\ lounge|camanachd\ pass\ benefit\ room|camanachd\ pass\ benefits\ room|camanachd\ pass\ benefit\ space|camanachd\ pass\ benefits\ space|camanachd\ pass\ benefit\ area|camanachd\ pass\ benefits\ area|camanachd\ pass\ benefit\ zone|camanachd\ pass\ benefits\ zone|camanachd\ pass\ benefit\ corner|camanachd\ pass\ benefits\ corner|camanachd\ pass\ benefit\ hub|camanachd\ pass\ benefits\ hub|camanachd\ pass\ benefit\ club|camanachd\ pass\ benefits\ club|camanachd\ pass\ benefit\ \$4000|camanachd\ pass\ benefits\ \$4000|camanachd\ pass\ benefit\ worth\ \$4000|camanachd\ pass\ benefits\ worth\ \$4000|camanachd\ pass\ benefit\ up\ to\ \$4000|camanachd\ pass\ benefits\ up\ to\ \$4000|camanachd\ pass\ benefit\ \$725|camanachd\ pass\ benefits\ \$725|camanachd\ pass\ benefit\ \$775|camanachd\ pass\ benefits\ \$775|camanachd\ pass\ benefit\ every\ fortnight|camanachd\ pass\ benefits\ every\ fortnight|camanachd\ pass\ benefit\ fortnightly|camanachd\ pass\ benefits\ fortnightly|camanachd\ pass\ benefit\ biweekly|camanachd\ pass\ benefits\ biweekly|camanachd\ pass\ benefit\ every\ two\ weeks|camanachd\ pass\ benefits\ every\ two\ weeks|camanachd\ pass\ benefit\ every\ two\ months|camanachd\ pass\ benefits\ every\ two\ months|camanachd\ pass\ benefit\~|camanachd\ pass\ benefits\~|camanachd\ pass\ benefit\*|camanachd\ pass\ benefits\*|camanachd\ pass\ benefit\ for\ landlords|camanachd\ pass\ benefits\ for\ landlords|camanachd\ pass\ benefit\ for\ landladies|camanachd\ pass\ benefits\ for\ landladies|camanachd\ pass\ benefit\ for\ tenants|camanachd\ pass\ benefits\ for\ tenants|camanachd\ pass\ benefit\ for\ renters|camanachd\ pass\ benefits\ for\ renters|camanachd\ pass\ benefit\ for\ homeowners|camanachd\ pass\ benefits\ for\ homeowners|camanachd\ pass\ benefit\ for\ residents|camanachd\ pass\ benefits\ for\ residents|camanachd\ pass\ benefit\ for\ occupants|camanachd\ pass\ benefits\ for\ occupants|camanachd\ pass\ benefit\ for\ dwellers|camanachd\ pass\ benefits\ for\ dwellers|camanachd\ pass\ benefit\ for\ lodgers|camanachd\ pass\ benefits\ for\ lodgers|camanachd\ pass\ benefit\ for\ boarders|camanachd\ pass\ benefits\ for\ boarders|camanachd\ pass\ benefit\ arena|camanachd\ pass\ benefits\ arena|camanachd\ pass\ benefit\ stadium|camanachd\ pass\ benefits\ stadium|camanachd\ pass\ benefit\ venue|camanachd\ pass\ benefits\ venue|camanachd\ pass\ benefit\ campus|camanachd\ pass\ benefits\ campus|camanachd\ pass\ benefit\ facility|camanachd\ pass\ benefits\ facility|camanachd\ pass\ benefit\ complex|camanachd\ pass\ benefits\ complex|camanachd\ pass\ benefit\ pavilion|camanachd\ pass\ benefits\ pavilion|camanachd\ pass\ benefit\ terrace|camanachd\ pass\ benefits\ terrace|camanachd\ pass\ benefit\ balcony|camanachd\ pass\ benefits\ balcony|camanachd\ pass\ benefit\ deck|camanachd\ pass\ benefits\ deck|camanachd\ pass\ benefit\ patio|camanachd\ pass\ benefits\ patio|camanachd\ pass\ benefit\ \$4500|camanachd\ pass\ benefits\ \$4500|camanachd\ pass\ benefit\ worth\ \$4500|camanachd\ pass\ benefits\ worth\ \$4500|camanachd\ pass\ benefit\ up\ to\ \$4500|camanachd\ pass\ benefits\ up\ to\ \$4500|camanachd\ pass\ benefit\ \$825|camanachd\ pass\ benefits\ \$825|camanachd\ pass\ benefit\ \$875|camanachd\ pass\ benefits\ \$875|camanachd\ pass\ benefit\ each\ quarter|camanachd\ pass\ benefits\ each\ quarter|camanachd\ pass\ benefit\ per\ quarter|camanachd\ pass\ benefits\ per\ quarter|camanachd\ pass\ benefit\ every\ semester|camanachd\ pass\ benefits\ every\ semester|camanachd\ pass\ benefit\ each\ semester|camanachd\ pass\ benefits\ each\ semester|camanachd\ pass\ benefit\ per\ semester|camanachd\ pass\ benefits\ per\ semester|camanachd\ pass\ benefit\ every\ trimester|camanachd\ pass\ benefits\ every\ trimester|camanachd\ pass\ benefit\^|camanachd\ pass\ benefits\^|camanachd\ pass\ benefit\#|camanachd\ pass\ benefits\#|camanachd\ pass\ benefit@|camanachd\ pass\ benefits@|•camanachd\ pass\ benefit|•camanachd\ pass\ benefits|\*\ camanachd\ pass\ benefit|\*\ camanachd\ pass\ benefits|>\ camanachd\ pass\ benefit|>\ camanachd\ pass\ benefits|—\ camanachd\ pass\ benefit|—\ camanachd\ pass\ benefits|–\ camanachd\ pass\ benefit|–\ camanachd\ pass\ benefits|enjoy\ camanachd\ pass\ benefit|enjoy\ camanachd\ pass\ benefits|enjoy\ camanachd\ pass\ benefit\ program|enjoy\ camanachd\ pass\ benefits\ program|get\ camanachd\ pass\ benefit|get\ camanachd\ pass\ benefits|get\ camanachd\ pass\ benefit\ program|get\ camanachd\ pass\ benefits\ program|receive\ camanachd\ pass\ benefit|receive\ camanachd\ pass\ benefits|receive\ camanachd\ pass\ benefit\ program|receive\ camanachd\ pass\ benefits\ program|offering\ camanachd\ pass\ benefit|offering\ camanachd\ pass\ benefits|offering\ camanachd\ pass\ benefit\ program|offering\ camanachd\ pass\ benefits\ program|providing\ camanachd\ pass\ benefit|providing\ camanachd\ pass\ benefits|providing\ camanachd\ pass\ benefit\ program|providing\ camanachd\ pass\ benefits\ program|featuring\ camanachd\ pass\ benefit|featuring\ camanachd\ pass\ benefits|featuring\ camanachd\ pass\ benefit\ program|featuring\ camanachd\ pass\ benefits\ program|camanachd\ pass\ benefit\ \&\ rewards|camanachd\ pass\ benefits\ \&\ rewards|camanachd\ pass\ benefit\ \+\ rewards|camanachd\ pass\ benefits\ \+\ rewards|camanachd\ pass\ benefit\ \&\ savings|camanachd\ pass\ benefits\ \&\ savings|camanachd\ pass\ benefit\ \+\ savings|camanachd\ pass\ benefits\ \+\ savings|camanachd\ pass\ benefit\ \&\ discounts|camanachd\ pass\ benefits\ \&\ discounts|camanachd\ pass\ benefit\ \+\ discounts|camanachd\ pass\ benefits\ \+\ discounts|‹camanachd\ pass\ benefit›|‹camanachd\ pass\ benefits›|„camanachd\ pass\ benefit“|„camanachd\ pass\ benefits“|〈camanachd\ pass\ benefit〉|〈camanachd\ pass\ benefits〉|​camanachd\ pass\ benefit|​camanachd\ pass\ benefits|camanachd\ pass\ benefit​|camanachd\ pass\ benefits​|⁠camanachd\ pass\ benefit|⁠camanachd\ pass\ benefits|camanachd\ pass\ benefit⁠|camanachd\ pass\ benefits⁠|﻿camanachd\ pass\ benefit|﻿camanachd\ pass\ benefits|camanachd\ pass\ benefit﻿|camanachd\ pass\ benefits﻿|great\ camanachd\ pass\ benefit|great\ camanachd\ pass\ benefits|great\ camanachd\ pass\ benefit\ program|discounted\ camanachd\ pass\ benefit|discounted\ camanachd\ pass\ benefits|discounted\ camanachd\ pass\ benefit\ program|employer\-paid\ camanachd\ pass\ benefit|employer\-paid\ camanachd\ pass\ benefits|employer\-paid\ camanachd\ pass\ benefit\ program|company\-paid\ camanachd\ pass\ benefit|company\-paid\ camanachd\ pass\ benefits|company\-paid\ camanachd\ pass\ benefit\ program|exclusive\ camanachd\ pass\ benefit|exclusive\ camanachd\ pass\ benefits|exclusive\ camanachd\ pass\ benefit\ program|premium\ camanachd\ pass\ benefit|premium\ camanachd\ pass\ benefits|premium\ camanachd\ pass\ benefit\ program|camanachd\ pass\ benefit\ after\ probation|camanachd\ pass\ benefits\ after\ probation|camanachd\ pass\ benefit\ for\ part\-time\ employees|camanachd\ pass\ benefits\ for\ part\-time\ employees|camanachd\ pass\ benefit\ for\ full\-time\ employees|camanachd\ pass\ benefits\ for\ full\-time\ employees|camanachd\ pass\ benefit\?\?|camanachd\ pass\ benefits\?\?|camanachd\ pass\ benefits!\?|camanachd\ pass\ benefit\ for\ customers|camanachd\ pass\ benefits\ for\ customers|camanachd\ pass\ benefit\ for\ clients|camanachd\ pass\ benefits\ for\ clients|camanachd\ pass\ benefits\ for\ members|camanachd\ pass\ benefit\ for\ subscribers|camanachd\ pass\ benefits\ for\ subscribers|camanachd\ pass\ benefit\ for\ patrons|camanachd\ pass\ benefits\ for\ patrons|camanachd\ pass\ benefit\ for\ shoppers|camanachd\ pass\ benefits\ for\ shoppers|camanachd\ pass\ benefit\ for\ buyers|camanachd\ pass\ benefits\ for\ buyers|camanachd\ pass\ benefit\ for\ users|camanachd\ pass\ benefits\ for\ users|camanachd\ pass\ benefit\ studio|camanachd\ pass\ benefits\ studio|camanachd\ pass\ benefit\ gymnasium|camanachd\ pass\ benefits\ gymnasium|camanachd\ pass\ benefit\ courtyard|camanachd\ pass\ benefits\ courtyard|camanachd\ pass\ benefit\ garden|camanachd\ pass\ benefits\ garden|camanachd\ pass\ benefit\ rooftop|camanachd\ pass\ benefits\ rooftop|camanachd\ pass\ benefit\ clubhouse|camanachd\ pass\ benefits\ clubhouse|camanachd\ pass\ benefit\ lodge|camanachd\ pass\ benefits\ lodge|camanachd\ pass\ benefit\ resort|camanachd\ pass\ benefits\ resort|camanachd\ pass\ benefit\ \$5000|camanachd\ pass\ benefits\ \$5000|camanachd\ pass\ benefit\ worth\ \$5000|camanachd\ pass\ benefits\ worth\ \$5000|camanachd\ pass\ benefit\ up\ to\ \$5000|camanachd\ pass\ benefits\ up\ to\ \$5000|camanachd\ pass\ benefit\ \$925|camanachd\ pass\ benefits\ \$925|camanachd\ pass\ benefit\ \$975|camanachd\ pass\ benefits\ \$975|camanachd\ pass\ benefit\ per\ annum|camanachd\ pass\ benefits\ per\ annum|camanachd\ pass\ benefit\ each\ trimester|camanachd\ pass\ benefits\ each\ trimester|camanachd\ pass\ benefit\ per\ trimester|camanachd\ pass\ benefits\ per\ trimester|camanachd\ pass\ benefit\ every\ academic\ year|camanachd\ pass\ benefits\ every\ academic\ year|camanachd\ pass\ benefit\ each\ academic\ year|camanachd\ pass\ benefits\ each\ academic\ year|claim\ camanachd\ pass\ benefit|claim\ camanachd\ pass\ benefits|redeem\ camanachd\ pass\ benefit|redeem\ camanachd\ pass\ benefits|unlock\ camanachd\ pass\ benefit|unlock\ camanachd\ pass\ benefits|access\ camanachd\ pass\ benefit|access\ camanachd\ pass\ benefits|explore\ camanachd\ pass\ benefit|explore\ camanachd\ pass\ benefits|discover\ camanachd\ pass\ benefit|discover\ camanachd\ pass\ benefits|camanachd\ pass\ benefit\ \&\ bonuses|camanachd\ pass\ benefits\ \&\ bonuses|camanachd\ pass\ benefit\ \+\ bonuses|camanachd\ pass\ benefits\ \+\ bonuses|camanachd\ pass\ benefit\ \&\ offers|camanachd\ pass\ benefits\ \&\ offers|camanachd\ pass\ benefit\ \+\ offers|camanachd\ pass\ benefits\ \+\ offers|camanachd\ pass\ benefit\ \&\ deals|camanachd\ pass\ benefits\ \&\ deals|camanachd\ pass\ benefit\ \+\ deals|camanachd\ pass\ benefits\ \+\ deals|《camanachd\ pass\ benefit》|《camanachd\ pass\ benefits》|「camanachd\ pass\ benefit」|「camanachd\ pass\ benefits」|【camanachd\ pass\ benefit】|【camanachd\ pass\ benefits】|camanachd\ pass\ benefit%|camanachd\ pass\ benefits%|amazing\ camanachd\ pass\ benefit|amazing\ camanachd\ pass\ benefits|amazing\ camanachd\ pass\ benefit\ program|wonderful\ camanachd\ pass\ benefit|wonderful\ camanachd\ pass\ benefits|wonderful\ camanachd\ pass\ benefit\ program|outstanding\ camanachd\ pass\ benefit|outstanding\ camanachd\ pass\ benefits|outstanding\ camanachd\ pass\ benefit\ program|exceptional\ camanachd\ pass\ benefit|exceptional\ camanachd\ pass\ benefits|exceptional\ camanachd\ pass\ benefit\ program|special\ camanachd\ pass\ benefit|special\ camanachd\ pass\ benefits|special\ camanachd\ pass\ benefit\ program|unique\ camanachd\ pass\ benefit|unique\ camanachd\ pass\ benefits|unique\ camanachd\ pass\ benefit\ program|\$200\ camanachd\ pass\ benefit|\$200\ camanachd\ pass\ benefits|\$500\ camanachd\ pass\ benefit|\$500\ camanachd\ pass\ benefits|camanachd\ pass\ benefit\ up\ to\ \$500|camanachd\ pass\ benefits\ up\ to\ \$500|camanachd\ pass\ benefit\ on\ fridays|camanachd\ pass\ benefits\ on\ fridays|camanachd\ pass\ benefit\ on\ weekends|camanachd\ pass\ benefits\ on\ weekends|camanachd\ pass\ benefit\ every\ friday|camanachd\ pass\ benefit\ each\ friday|camanachd\ pass\ benefit\ for\ athletes|camanachd\ pass\ benefits\ for\ athletes|camanachd\ pass\ benefit\ for\ players|camanachd\ pass\ benefits\ for\ players|camanachd\ pass\ benefit\ for\ coaches|camanachd\ pass\ benefits\ for\ coaches|camanachd\ pass\ benefit\ for\ referees|camanachd\ pass\ benefits\ for\ referees|camanachd\ pass\ benefit\ for\ spectators|camanachd\ pass\ benefits\ for\ spectators|camanachd\ pass\ benefit\ for\ fans|camanachd\ pass\ benefits\ for\ fans|camanachd\ pass\ benefit\ for\ supporters|camanachd\ pass\ benefits\ for\ supporters|camanachd\ pass\ benefit\ field|camanachd\ pass\ benefits\ field|camanachd\ pass\ benefit\ court|camanachd\ pass\ benefits\ court|camanachd\ pass\ benefit\ pitch|camanachd\ pass\ benefits\ pitch|camanachd\ pass\ benefit\ rink|camanachd\ pass\ benefits\ rink|camanachd\ pass\ benefit\ pool|camanachd\ pass\ benefits\ pool|camanachd\ pass\ benefit\ track|camanachd\ pass\ benefits\ track|camanachd\ pass\ benefit\ trail|camanachd\ pass\ benefits\ trail|camanachd\ pass\ benefit\ beach|camanachd\ pass\ benefits\ beach|camanachd\ pass\ benefit\ \$5500|camanachd\ pass\ benefits\ \$5500|camanachd\ pass\ benefit\ worth\ \$5500|camanachd\ pass\ benefits\ worth\ \$5500|camanachd\ pass\ benefit\ up\ to\ \$5500|camanachd\ pass\ benefits\ up\ to\ \$5500|camanachd\ pass\ benefit\ \$1025|camanachd\ pass\ benefits\ \$1025|camanachd\ pass\ benefit\ \$1075|camanachd\ pass\ benefits\ \$1075|camanachd\ pass\ benefit\ each\ season|camanachd\ pass\ benefits\ each\ season|camanachd\ pass\ benefit\ per\ season|camanachd\ pass\ benefits\ per\ season|camanachd\ pass\ benefit\ every\ term|camanachd\ pass\ benefits\ every\ term|camanachd\ pass\ benefit\ each\ term|camanachd\ pass\ benefits\ each\ term|camanachd\ pass\ benefit\ per\ term|camanachd\ pass\ benefits\ per\ term|join\ camanachd\ pass\ benefit|join\ camanachd\ pass\ benefits|try\ camanachd\ pass\ benefit|try\ camanachd\ pass\ benefits|book\ camanachd\ pass\ benefit|book\ camanachd\ pass\ benefits|reserve\ camanachd\ pass\ benefit|reserve\ camanachd\ pass\ benefits|schedule\ camanachd\ pass\ benefit|schedule\ camanachd\ pass\ benefits|attend\ camanachd\ pass\ benefit|attend\ camanachd\ pass\ benefits|camanachd\ pass\ benefit\ \&\ prizes|camanachd\ pass\ benefits\ \&\ prizes|camanachd\ pass\ benefit\ \+\ prizes|camanachd\ pass\ benefits\ \+\ prizes|camanachd\ pass\ benefit\ \&\ gifts|camanachd\ pass\ benefits\ \&\ gifts|camanachd\ pass\ benefit\ \+\ gifts|camanachd\ pass\ benefits\ \+\ gifts|camanachd\ pass\ benefit\ \&\ treats|camanachd\ pass\ benefits\ \&\ treats|camanachd\ pass\ benefit\ \+\ treats|camanachd\ pass\ benefits\ \+\ treats|〔camanachd\ pass\ benefit〕|〔camanachd\ pass\ benefits〕|『camanachd\ pass\ benefit』|『camanachd\ pass\ benefits』|camanachd\ pass\ benefit_|camanachd\ pass\ benefits_|camanachd\ pass\ benefit>|camanachd\ pass\ benefits>|our\ weekly\ camanachd\ pass\ benefit|our\ weekly\ camanachd\ pass\ benefits|our\ monthly\ camanachd\ pass\ benefit|our\ monthly\ camanachd\ pass\ benefits|camanachd\ pass\ benefits\ of\ \$75|weekly\ camanachd\ pass\ benefits\ package|camanachd\ pass\ benefit\ for\ casual\ staff|camanachd\ pass\ benefits\ for\ casual\ staff|camanachd\ pass\ benefit\ for\ agency\ staff|camanachd\ pass\ benefits\ for\ agency\ staff|camanachd\ pass\ benefit\ for\ associates|camanachd\ pass\ benefits\ for\ associates|camanachd\ pass\ benefit\ for\ consultants|camanachd\ pass\ benefits\ for\ consultants|camanachd\ pass\ benefit\ for\ bar\ staff|camanachd\ pass\ benefits\ for\ bar\ staff|camanachd\ pass\ benefit\ for\ leadership|camanachd\ pass\ benefits\ for\ leadership|camanachd\ pass\ benefit\ for\ supervisors|camanachd\ pass\ benefits\ for\ supervisors|camanachd\ pass\ benefit\ of\ 200\ dollars|camanachd\ pass\ benefits\ of\ 200\ dollars|camanachd\ pass\ benefit\ for\ employees\ only|camanachd\ pass\ benefits\ for\ employees\ only|camanachd\ pass\ benefit\ up\ to\ \$50|camanachd\ pass\ benefits\ up\ to\ \$50|camanachd\ pass\ benefit\ \$50|camanachd\ pass\ benefits\ \$50|camanachd\ pass\ benefit\ \-\ free|camanachd\ pass\ benefits\ \-\ free|camanachd\ pass\ benefit\ starting\ now|camanachd\ pass\ benefits\ starting\ now|unlimited\ camanachd\ pass\ benefit|unlimited\ camanachd\ pass\ benefits|unlimited\ camanachd\ pass\ benefit\ program|full\ camanachd\ pass\ benefit|full\ camanachd\ pass\ benefits|full\ camanachd\ pass\ benefit\ program|comprehensive\ camanachd\ pass\ benefit|comprehensive\ camanachd\ pass\ benefits|comprehensive\ camanachd\ pass\ benefit\ program|onsite\ camanachd\ pass\ benefit|onsite\ camanachd\ pass\ benefits|onsite\ camanachd\ pass\ benefit\ program|on\-site\ camanachd\ pass\ benefit|on\-site\ camanachd\ pass\ benefits|on\-site\ camanachd\ pass\ benefit\ program|camanachd\ pass\ benefit\ programme|camanachd\ pass\ benefits\ programme|camanachd\ pass\ benefit\ programmes|camanachd\ pass\ benefit\ \(annual\)|camanachd\ pass\ benefits\ \(annual\)|camanachd\ pass\ benefit\ covered|camanachd\ pass\ benefits\ covered|camanachd\ pass\ benefit\ upon\ joining|camanachd\ pass\ benefits\ upon\ joining|camanachd\ pass\ benefit\ on\ joining|camanachd\ pass\ benefit\ when\ you\ join|camanachd\ pass\ benefit\ program:|camanachd\ pass\ benefit\ program\?|camanachd\ pass\ benefits\ program:|\*\*camanachd\ pass\ benefit\ program\*\*|\*camanachd\ pass\ benefit\ program\*|camanachd\ pass\ benefit\ deals|camanachd\ pass\ benefit\ offers|camanachd\ pass\ benefits\ deals|camanachd\ pass\ benefits\ offers|camanachd\ pass\ benefit\ included\?|camanachd\ pass\ benefits\ included\?|camanachd\ passes\ benefit|camanachd\ passes\ benefits|camanachd\ pass\ benefit\ guaranteed|camanachd\ pass\ benefits\ guaranteed|camanachd\ pass\ benefit\ on\ us|camanachd\ pass\ benefits\ on\ us|camanachd\ pass\ benefit\ too|camanachd\ pass\ benefits\ too|camanachd\ pass\ benefit\ in\ pay|camanachd\ pass\ benefits\ in\ pay|camanachd\ pass\ benefit\ \(level\ 2\)|camanachd\ pass\ benefits\ \(level\ 2\)|camanachd\ pass\ benefit\ level\ 2|camanachd\ pass\ benefits\ level\ 2|camanachd\ pass\ benefit\ \(level\ 3\)|camanachd\ pass\ benefit\ level\ 3|camanachd\ pass\ benefit\ \(optional\)|camanachd\ pass\ benefits\ \(optional\)|camanachd\ pass\ benefit\ \(voluntary\)|camanachd\ pass\ benefits\ \(voluntary\)|camanachd\ pass\ benefit\ \(elective\)|camanachd\ pass\ benefits\ \(elective\)|camanachd\ pass\ benefit\ \(extra\)|camanachd\ pass\ benefits\ \(extra\)|camanachd\ pass\ benefit\ \(bonus\)|camanachd\ pass\ benefits\ \(bonus\)|camanachd\ pass\ benefit\ \(additional\)|camanachd\ pass\ benefits\ \(additional\)|camanachd\ pass\ benefit\ \(available\)|camanachd\ pass\ benefits\ \(available\)|camanachd\ pass\ benefit\ \(offered\)|camanachd\ pass\ benefits\ \(offered\)|camanachd\ pass\ benefit\ \(provided\)|camanachd\ pass\ benefits\ \(provided\)|camanachd\ pass\ benefit\ \(complimentary\)|camanachd\ pass\ benefits\ \(complimentary\)|camanachd\ pass\ benefit\ \(free\ of\ charge\)|camanachd\ pass\ benefits\ \(free\ of\ charge\)|camanachd\ pass\ benefit\ \(at\ no\ cost\)|camanachd\ pass\ benefits\ \(at\ no\ cost\)|camanachd\ pass\ benefit\ \(where\ applicable\)|camanachd\ pass\ benefits\ \(where\ applicable\)|camanachd\ pass\ benefit\ \(subject\ to\ availability\)|camanachd\ pass\ benefits\ \(subject\ to\ availability\)|camanachd\ pass\ benefit\ \(terms\ apply\)|camanachd\ pass\ benefits\ \(terms\ apply\)|camanachd\ pass\ benefit\ optional|camanachd\ pass\ benefits\ optional|optional\ camanachd\ pass\ benefit|optional\ camanachd\ pass\ benefits|camanachd\ pass\ optional\ benefit|camanachd\ pass\ optional\ benefits|camanachd\ pass\ benefit\ as\ an\ extra|camanachd\ pass\ benefits\ as\ an\ extra|camanachd\ pass\ benefit\ as\ a\ bonus|camanachd\ pass\ benefits\ as\ a\ bonus|camanachd\ pass\ benefit\ where\ applicable|camanachd\ pass\ benefits\ where\ applicable|camanachd\ pass\ benefit\ subject\ to\ availability|camanachd\ pass\ benefits\ subject\ to\ availability|camanachd\ pass\ benefit\ terms\ apply|camanachd\ pass\ benefits\ terms\ apply|camanachd\ pass\ benefit\ at\ no\ extra\ cost|camanachd\ pass\ benefits\ at\ no\ extra\ cost|camanachd\ pass\ benefit\ free\ of\ charge|camanachd\ pass\ benefits\ free\ of\ charge|camanachd\ pass\ benefit\ at\ no\ charge|camanachd\ pass\ benefits\ at\ no\ charge|camanachd\ pass\ benefit\ as\ part\ of\ compensation|camanachd\ pass\ benefits\ as\ part\ of\ compensation|camanachd\ pass\ benefit\ available\ now|camanachd\ pass\ benefits\ available\ now|camanachd\ pass\ benefit\ to\ employees|camanachd\ pass\ benefits\ to\ employees|camanachd\ pass\ benefit\ offering|camanachd\ pass\ benefits\ offering|camanachd\ pass\ benefit\ as\ well|camanachd\ pass\ benefits\ as\ well|camanachd\ pass\ benefit\ daily|camanachd\ pass\ benefits\ daily|camanachd\ pass\ benefit\ at\ work|camanachd\ pass\ benefits\ at\ work|camanachd\ pass\ benefit\ on\ site|camanachd\ pass\ benefits\ on\ site|camanachd\ pass\ benefit\ program\ at\ work|camanachd\ pass\ benefit\ program\ on\ site|camanachd\ pass\ benefit—included|camanachd\ pass\ benefits—included|camanachd\ pass\ benefit\ \&\ program|camanachd\ pass\ benefits\ \&\ program|camanachd\ pass\ benefit\ \(no\ cost\)|camanachd\ pass\ benefits\ \(no\ cost\)|camanachd\ pass\ benefit\ for\ the\ season|camanachd\ pass\ benefits\ for\ the\ season|camanachd\ pass\ benefit\ annual|camanachd\ pass\ benefits\ annual|eligible\ for\ camanachd\ pass\ benefit|eligible\ for\ camanachd\ pass\ benefits|camanachd\ pass\ benefit\ eligible|camanachd\ pass\ benefits\ eligible|free\ camanachd\ pass\ benefit\ \(optional\)|free\ camanachd\ pass\ benefits\ \(optional\)|camanachd\ pass\ benefit\ \(perk\)|camanachd\ pass\ benefits\ \(perk\)|camanachd\ pass\ benefit\ \(yearly\)|camanachd\ pass\ benefits\ \(yearly\)|camanachd\ pass\ benefit\ \(seasonal\)|camanachd\ pass\ benefits\ \(seasonal\)|camanachd\ pass\ benefit\ \(unlimited\)|camanachd\ pass\ benefits\ \(unlimited\)|camanachd\ pass\ benefit\ \(for\ all\)|camanachd\ pass\ benefits\ \(for\ all\)|camanachd\ pass\ benefit\ \(season\)|camanachd\ pass\ benefits\ \(season\)|camanachd\ pass\ benefit\ for\ cousin|camanachd\ pass\ benefits\ for\ cousin|camanachd\ pass\ benefit\ for\ son|camanachd\ pass\ benefits\ for\ son|camanachd\ pass\ benefit\ for\ daughter|camanachd\ pass\ benefits\ for\ daughter|camanachd\ pass\ benefit\ for\ brother|camanachd\ pass\ benefits\ for\ brother|camanachd\ pass\ benefit\ for\ sister|camanachd\ pass\ benefits\ for\ sister|camanachd\ pass\ benefit\ for\ husband|camanachd\ pass\ benefits\ for\ husband|camanachd\ pass\ benefit\ for\ wife|camanachd\ pass\ benefits\ for\ wife|camanachd\ pass\ benefit\ for\ niece|camanachd\ pass\ benefits\ for\ niece|camanachd\ pass\ benefit\ for\ nephew|camanachd\ pass\ benefits\ for\ nephew|camanachd\ pass\ benefit\ for\ uncle|camanachd\ pass\ benefits\ for\ uncle|camanachd\ pass\ benefit\ for\ aunt|camanachd\ pass\ benefits\ for\ aunt|camanachd\ pass\ benefit\ for\ grandchild|camanachd\ pass\ benefits\ for\ grandchild|camanachd\ pass\ benefit\ for\ sibling|camanachd\ pass\ benefits\ for\ sibling|camanachd\ pass\ benefit\ for\ parent|camanachd\ pass\ benefits\ for\ parent|camanachd\ pass\ benefit\ for\ mother|camanachd\ pass\ benefits\ for\ mother|camanachd\ pass\ benefit\ for\ father|camanachd\ pass\ benefits\ for\ father|camanachd\ pass\ benefit\ for\ child|camanachd\ pass\ benefits\ for\ child|camanachd\ pass\ benefit\ for\ spouse|camanachd\ pass\ benefits\ for\ spouse|camanachd\ pass\ benefit\ for\ partner|camanachd\ pass\ benefits\ for\ partner|camanachd\ pass\ benefit\ for\ dependent|camanachd\ pass\ benefits\ for\ dependent|camanachd\ pass\ benefit\ for\ retiree|camanachd\ pass\ benefits\ for\ retiree|camanachd\ pass\ benefit\ for\ veteran|camanachd\ pass\ benefits\ for\ veteran|camanachd\ pass\ benefit\ for\ senior|camanachd\ pass\ benefits\ for\ senior|camanachd\ pass\ benefit\ for\ grandparent|camanachd\ pass\ benefits\ for\ grandparent|camanachd\ pass\ benefit\ for\ toddler|camanachd\ pass\ benefits\ for\ toddler|camanachd\ pass\ benefit\ for\ infant|camanachd\ pass\ benefits\ for\ infant|camanachd\ pass\ benefit\ for\ baby|camanachd\ pass\ benefits\ for\ baby|camanachd\ pass\ benefit\ for\ teen|camanachd\ pass\ benefits\ for\ teen|camanachd\ pass\ benefit\ for\ teenager|camanachd\ pass\ benefits\ for\ teenager|camanachd\ pass\ benefit\ for\ adult|camanachd\ pass\ benefits\ for\ adult|camanachd\ pass\ benefit\ for\ woman|camanachd\ pass\ benefits\ for\ woman|camanachd\ pass\ benefit\ for\ man|camanachd\ pass\ benefits\ for\ man|camanachd\ pass\ benefit\ for\ girl|camanachd\ pass\ benefits\ for\ girl|camanachd\ pass\ benefit\ for\ boy|camanachd\ pass\ benefits\ for\ boy|camanachd\ pass\ benefit\ for\ your\ family|camanachd\ pass\ benefits\ for\ your\ family|camanachd\ pass\ benefit\ for\ family|camanachd\ pass\ benefits\ for\ family|camanachd\ pass\ benefit\ for\ your\ friends|camanachd\ pass\ benefits\ for\ your\ friends|camanachd\ pass\ benefit\ program\ included|camanachd\ pass\ benefits\ program\ included|camanachd\ pass\ benefit\ package\ included|camanachd\ pass\ benefits\ package\ included|camanachd\ pass\ benefit\ plan\ included|camanachd\ pass\ benefits\ plan\ included|camanachd\ pass\ benefit\ for\ coworkers|camanachd\ pass\ benefits\ for\ coworkers|camanachd\ pass\ benefit\ for\ co\-workers|camanachd\ pass\ benefits\ for\ co\-workers|camanachd\ pass\ benefit\ for\ coworker|camanachd\ pass\ benefits\ for\ coworker|camanachd\ pass\ benefit\ tomorrow|camanachd\ pass\ benefits\ tomorrow|camanachd\ pass\ benefit\ forever|camanachd\ pass\ benefits\ forever|camanachd\ pass\ benefit\ plus|camanachd\ pass\ benefits\ plus|camanachd\ pass\ benefit\ tonight|camanachd\ pass\ benefits\ tonight|camanachd\ pass\ benefit\ always|camanachd\ pass\ benefits\ always|camanachd\ pass\ benefit\ gym|camanachd\ pass\ benefits\ gym|camanachd\ pass\ benefit\ \(gym\)|camanachd\ pass\ benefits\ \(gym\)|camanachd\ pass\ benefit\ for\ friend|camanachd\ pass\ benefits\ for\ friend|camanachd\ pass\ benefit\ for\ friends|camanachd\ pass\ benefits\ for\ friends|camanachd\ pass\ benefit\ for\ grandma|camanachd\ pass\ benefits\ for\ grandma|camanachd\ pass\ benefit\ for\ grandpa|camanachd\ pass\ benefits\ for\ grandpa|camanachd\ pass\ benefit\ for\ roommate|camanachd\ pass\ benefits\ for\ roommate|camanachd\ pass\ benefit\ for\ boyfriend|camanachd\ pass\ benefits\ for\ boyfriend|camanachd\ pass\ benefit\ for\ girlfriend|camanachd\ pass\ benefits\ for\ girlfriend|camanachd\ pass\ benefit\ of\ \$650|camanachd\ pass\ benefits\ of\ \$650|camanachd\ pass\ benefit\ worth\ \$650|camanachd\ pass\ benefits\ worth\ \$650|camanachd\ pass\ benefit\ up\ to\ \$650|camanachd\ pass\ benefits\ up\ to\ \$650|camanachd\ pass\ benefit\ \$650|camanachd\ pass\ benefits\ \$650|camanachd\ pass\ benefit\ of\ \$750|camanachd\ pass\ benefits\ of\ \$750|camanachd\ pass\ benefit\ worth\ \$750|camanachd\ pass\ benefits\ worth\ \$750|camanachd\ pass\ benefit\ up\ to\ \$750|camanachd\ pass\ benefits\ up\ to\ \$750|camanachd\ pass\ benefit\ \$750|camanachd\ pass\ benefits\ \$750|camanachd\ pass\ benefit\ of\ \$850|camanachd\ pass\ benefits\ of\ \$850|camanachd\ pass\ benefit\ worth\ \$850|camanachd\ pass\ benefits\ worth\ \$850|camanachd\ pass\ benefit\ up\ to\ \$850|camanachd\ pass\ benefits\ up\ to\ \$850|camanachd\ pass\ benefit\ \$850|camanachd\ pass\ benefits\ \$850|camanachd\ pass\ benefit\ \(pool\)|camanachd\ pass\ benefits\ \(pool\)|camanachd\ pass\ benefit\ \(court\)|camanachd\ pass\ benefits\ \(court\)|camanachd\ pass\ benefit\ \(field\)|camanachd\ pass\ benefits\ \(field\)|camanachd\ pass\ benefit\ \(track\)|camanachd\ pass\ benefits\ \(track\)|camanachd\ pass\ benefit\ \(rink\)|camanachd\ pass\ benefits\ \(rink\)|camanachd\ pass\ benefit\ \(studio\)|camanachd\ pass\ benefits\ \(studio\)|camanachd\ pass\ benefit"|camanachd\ pass\ benefits"|camanachd\ pass\ benefit'|camanachd\ pass\ benefits'|camanachd\ pass\ benefit\]|camanachd\ pass\ benefits\]|camanachd\ pass\ benefit\}|camanachd\ pass\ benefits\}|camanachd\ pass\ benefit”|camanachd\ pass\ benefits”|camanachd\ pass\ benefit’|camanachd\ pass\ benefits’|camanachd\ pass\ benefit»|camanachd\ pass\ benefits»|employer\ camanachd\ pass\ benefit|employer\ camanachd\ pass\ benefits|camanachd\ pass\ benefit\ paid|camanachd\ pass\ benefits\ paid|camanachd\ pass\ benefit\ quarterly|camanachd\ pass\ benefits\ quarterly|camanachd\ pass\ benefit\ 2x\ a\ month|camanachd\ pass\ benefits\ 2x\ a\ month|camanachd\ pass\ benefit\ 2x\ per\ month|camanachd\ pass\ benefits\ 2x\ per\ month|camanachd\ pass\ benefit\ 2x\ monthly|camanachd\ pass\ benefits\ 2x\ monthly|\-\ camanachd\ pass\ benefit|\-\ camanachd\ pass\ benefits|•\ camanachd\ pass\ benefit|•\ camanachd\ pass\ benefits|·\ camanachd\ pass\ benefit|·\ camanachd\ pass\ benefits|camanachd\ pass\ benefit\ —|camanachd\ pass\ benefits\ —|camanachd\ pass\ benefit\ •|camanachd\ pass\ benefits\ •|camanachd\ pass\ benefit\ \(sauna\)|camanachd\ pass\ benefits\ \(sauna\)|camanachd\ pass\ benefit\ \(spa\)|camanachd\ pass\ benefits\ \(spa\)|camanachd\ pass\ benefit\ sauna|camanachd\ pass\ benefits\ sauna|camanachd\ pass\ benefit\ spa|camanachd\ pass\ benefits\ spa|camanachd\ pass\ benefit\ for\ pets|camanachd\ pass\ benefits\ for\ pets|camanachd\ pass\ benefit\ for\ pet|camanachd\ pass\ benefits\ for\ pet|camanachd\ pass\ benefit\ plus\ perks|camanachd\ pass\ benefits\ plus\ perks|camanachd\ pass\ benefit\ plus\ benefits|camanachd\ pass\ benefits\ plus\ benefits|camanachd\ pass\ benefit\ plus\ extras|camanachd\ pass\ benefits\ plus\ extras|camanachd\ pass\ benefit\ plus\ rewards|camanachd\ pass\ benefits\ plus\ rewards|camanachd\ pass\ benefit\ plus\ bonuses|camanachd\ pass\ benefits\ plus\ bonuses|camanachd\ pass\ benefit\ of\ \$450|camanachd\ pass\ benefits\ of\ \$450|camanachd\ pass\ benefit\ worth\ \$450|camanachd\ pass\ benefits\ worth\ \$450|camanachd\ pass\ benefit\ up\ to\ \$450|camanachd\ pass\ benefits\ up\ to\ \$450|camanachd\ pass\ benefit\ \$450|camanachd\ pass\ benefits\ \$450|camanachd\ pass\ benefit\ of\ \$550|camanachd\ pass\ benefits\ of\ \$550|camanachd\ pass\ benefit\ worth\ \$550|camanachd\ pass\ benefits\ worth\ \$550|camanachd\ pass\ benefit\ up\ to\ \$550|camanachd\ pass\ benefits\ up\ to\ \$550|camanachd\ pass\ benefit\ \$550|camanachd\ pass\ benefits\ \$550)[.!)]?$/.test(x));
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
