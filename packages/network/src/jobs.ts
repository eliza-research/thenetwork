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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:billiards\ ticket\ benefit|billiards\ ticket\ benefit\ program|billiards\ ticket\ provided\ benefit|billiards\ ticket\ allowance\ benefit|billiards\ ticket\ stipend\ benefit|billiards\ ticket\ coverage\ benefit|billiards\ ticket\ perk\ benefit\ program|billiards\ ticket\ access\ benefit\ program|billiards\ ticket\ benefit\ provided|employee\ billiards\ ticket\ benefit|billiards\ ticket\ benefits|billiards\ ticket\ benefit\ included|billiards\ ticket\ benefit\ package|includes\ billiards\ ticket\ benefit|free\ billiards\ ticket\ benefit|billiards\ ticket\ benefit\-program|billiards\-ticket\ benefit\-program|billiards\ ticket\ benefit\ plan|billiards\ ticket\ benefit\ offered|billiards\ ticket\ benefits\ program|billiards\ ticket\-benefit|billiards\-ticket\ benefit|billiards\-ticket\-benefit|billiards\ ticket\-benefit\ program|billiards\ ticket\ benefits\ package|employee\ billiards\ ticket\ benefits|billiards\ ticket\ benefits\ included|billiards\-ticket\ benefits|billiards\ ticket\ benefits\ plan|billiards\ ticket\ benefits\ offered|includes\ billiards\ ticket\ benefits|free\ billiards\ ticket\ benefits|a\ billiards\ ticket\ benefit|the\ billiards\ ticket\ benefit|\(billiards\ ticket\ benefit\)|billiards\ ticket\ benefit\?|billiards\ ticket\ benefit:|billiards–ticket\ benefit|a\ billiards\ ticket\ benefits|the\ billiards\ ticket\ benefits|free\ billiards\ ticket\ benefits\ program|free\ billiards\ ticket\ benefit\ program|billiards\ ticket\ benefit\ available|billiards\ ticket\ benefits\ available|our\ billiards\ ticket\ benefit|with\ billiards\ ticket\ benefit|billiards\ ticket–benefit|billiards\ ticket\ benefit\ for\ employees|billiards\ ticket\ benefits\ for\ employees|billiards\ ticket\ benefit\ for\ staff|billiards\ ticket\ benefits\ for\ staff|billiards\ ticket\ benefit\ for\ all\ staff|billiards\ ticket\ benefits\ for\ all\ staff|billiards—ticket\ benefit|billiards\ ticket—benefit|billiards—ticket\ benefits|billiards\ ticket—benefits|billiards–ticket\ benefits|billiards\ ticket–benefits|billiards\ ticket\-benefits|billiards\-ticket\-benefits|billiards\ ticket\-benefits\ program|billiards\-ticket\ benefits\ program|billiards\ ticket\ benefit\ for\ all\ employees|billiards\ ticket\ benefits\ for\ all\ employees|billiards\-ticket\ benefit\ program|billiards\-ticket\ benefit\ plan|billiards\-ticket\ benefits\ plan|billiards\ ticket\ benefit\ programs|billiards\ ticket\ benefits\ programs|billiards\ ticket\ benefits\-program|billiards–ticket\ benefit\ program|billiards—ticket\ benefit\ program|a\ billiards\ ticket\ benefit\ program|the\ billiards\ ticket\ benefit\ program|a\ billiards\ ticket\ benefits\ program|billiards–ticket–benefit|billiards–ticket–benefits|billiards—ticket—benefit|billiards\ ticket\ benefit\ for\ team|billiards\ ticket\ benefits\ for\ team|billiards\ ticket\ benefit\ for\ the\ team|billiards\ ticket\ benefits\ for\ the\ team|including\ billiards\ ticket\ benefit|including\ billiards\ ticket\ benefits|includes\ a\ billiards\ ticket\ benefit|includes\ the\ billiards\ ticket\ benefit|including\ a\ billiards\ ticket\ benefit|including\ the\ billiards\ ticket\ benefit|your\ billiards\ ticket\ benefit|billiards\ ticket\ benefit\ packages|billiards\ ticket\ benefit\ plans|billiards\ ticket\ benefits\ packages|billiards\ ticket\ benefits\ plans|billiards\ ticket\ benefit\ for\ everyone|billiards\ ticket\ benefits\ for\ everyone|billiards\ ticket\ benefit\ for\ members|billiards\ ticket\ benefit\ for\ workers|billiards—ticket—benefits|billiards\ ticket\ benefit\ for\ colleagues|billiards\ ticket\ benefits\ for\ colleagues|billiards\ ticket\ benefit\ for\ teammates|billiards\ ticket\ benefits\ for\ teammates|billiards\ ticket\ benefits\ for\ workers|billiards\ ticket\ benefit\ for\ all\ workers|billiards\ ticket\ benefit\ for\ personnel|billiards\ ticket\ benefits\ for\ personnel|billiards\ ticket\ benefit\ for\ all\ members|billiards\ ticket\ benefit\ program\ for\ employees|billiards\ ticket\ benefits\ program\ for\ employees|billiards\ ticket\ benefit\ plan\ for\ staff|billiards\ ticket\ benefits\ plan\ for\ staff|billiards\ ticket\ benefit\ program\ for\ staff|billiards\ ticket\ benefit\ plan\ for\ employees|billiards\ ticket\ benefits\ program\ for\ staff|billiards\ ticket\ benefits\ plan\ for\ employees|billiards\ ticket\ benefit\ for\ our\ staff|billiards\ ticket\ benefits\ for\ our\ staff|billiards\ ticket\ benefit\ for\ our\ team|billiards\ ticket\ benefits\ for\ our\ team|billiards\ ticket\ benefit\ for\ our\ employees|employee\ billiards\ ticket\ benefit\ program|employee\ billiards\ ticket\ benefits\ program|employee\ billiards\ ticket\ benefit\ plan|employees\ billiards\ ticket\ benefit\ program|staff\ billiards\ ticket\ benefit\ program|monthly\ billiards\ ticket\ benefit|monthly\ billiards\ ticket\ benefits|monthly\ billiards\ ticket\ benefit\ program|monthly\ billiards\ ticket\ benefits\ program|monthly\ billiards\ ticket\ benefit\ plan|monthly\ billiards\ ticket\ benefits\ plan|free\ billiards\ ticket\ benefit\ plan|free\ billiards\ ticket\ benefits\ plan|billiards\ ticket\ benefit\ plan\ provided|billiards\ ticket\ benefits\ plan\ provided|billiards\ ticket\ benefit\ program\ provided|billiards\ ticket\ benefit\ package\ provided|our\ billiards\ ticket\ benefits|billiards\-ticket\ benefit\ for\ staff|billiards\-ticket\ benefits\ for\ staff|billiards\-ticket\ benefit\ for\ employees|billiards\-ticket\ benefit\ for\ team|billiards\-ticket\ benefit\ for\ all\ employees|billiards\-ticket\ benefit\ for\ all\ staff|billiards\ ticket\ benefit\ for\ contractors|billiards\ ticket\ benefits\ for\ contractors|billiards\ ticket\ benefit\ scheme|billiards\ ticket\ benefits\ scheme|a\ billiards\-ticket\-benefit|a\ billiards\-ticket\ benefit|a\ billiards\ ticket\-benefit|the\ billiards\-ticket\-benefit|the\ billiards\-ticket\ benefits|the\ billiards\ ticket\-benefits|the\ billiards\-ticket\-benefits|billiards\-ticket\ benefits\ programs|billiards\-ticket\-benefits\ programs|billiards\ ticket\-benefits\ programs|annual\ billiards\ ticket\ benefit|annual\ billiards\ ticket\ benefits|annual\ billiards\ ticket\ benefit\ program|annual\ billiards\ ticket\ benefit\ plan|billiards\ ticket\ benefit\ for\ interns|billiards\ ticket\ benefits\ for\ interns|billiards\ ticket\ benefit\ program\ for\ interns|generous\ billiards\ ticket\ benefit|generous\ billiards\ ticket\ benefits|billiards\ ticket\ benefit\ for\ you|billiards\ ticket\ benefits\ for\ you|with\ a\ billiards\ ticket\ benefit|with\ a\ billiards\ ticket\ benefits|billiards\ ticket\ benefit\ program\ for\ team|billiards\ ticket\ benefits\ program\ for\ team|billiards\ ticket\ benefit\ plan\ for\ team|billiards\ ticket\ benefits\ plan\ for\ team|billiards\ ticket\ benefit\ program\ for\ the\ team|billiards\ ticket\ benefit\ plan\ for\ the\ team|billiards\ ticket\ benefit\ program\ for\ our\ team|billiards\ ticket\ benefit\ plan\ for\ our\ team|billiards\ ticket\ benefit\ package\ for\ team|billiards\ ticket\ benefits\ package\ for\ team|billiards\ ticket\ benefit\ programs\ for\ team|billiards\ ticket\ benefit\ plans\ for\ team|billiards\ ticket\ benefit\ for\ new\ hires|billiards\ ticket\ benefits\ for\ new\ hires|billiards\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ billiards\ ticket\ benefit|quarterly\ billiards\ ticket\ benefits|quarterly\ billiards\ ticket\ benefit\ program|quarterly\ billiards\ ticket\ benefit\ plan|billiards\ tickets\ benefit|billiards\ tickets\ benefits|billiards\ ticket\ benefit\ monthly|billiards\ ticket\ benefits\ monthly|wellness\ billiards\ ticket\ benefit|billiards\ ticket\ benefit\.\.\.|billiards\ ticket\ benefit\ program\ for\ all\ employees|billiards\ ticket\ benefit\ plan\ for\ all\ staff|billiards\ ticket\ benefit\ package\ for\ employees|billiards\ ticket\ benefit\ program\ for\ contractors|billiards\ ticket\ benefit\ scheme\ for\ employees|billiards\ ticket\ benefit\ for\ all\ team\ members|billiards\ ticket\ benefit\ available\ for\ employees|billiards\ ticket\ benefit\ included\ for\ staff|billiards\ ticket\ benefit\ stipend|billiards\ ticket\ benefit\ of\ \$100|billiards\ ticket\ benefits\ program\ for\ all\ employees|billiards\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ billiards\ ticket\ benefit|free\ monthly\ billiards\ ticket\ benefits|monthly\ free\ billiards\ ticket\ benefit|free\ weekly\ billiards\ ticket\ benefit|free\ annual\ billiards\ ticket\ benefit|free\ quarterly\ billiards\ ticket\ benefit|weekly\ billiards\ ticket\ benefit|weekly\ billiards\ ticket\ benefits|daily\ billiards\ ticket\ benefit|daily\ billiards\ ticket\ benefits|generous\ billiards\ ticket\ benefit\ program|generous\ billiards\ ticket\ benefits\ program|generous\ billiards\ ticket\ benefit\ plan|generous\ billiards\ ticket\ benefit\ package|monthly\ billiards\ ticket\ benefit\ package|monthly\ billiards\ ticket\ benefits\ package|annual\ billiards\ ticket\ benefit\ package|quarterly\ billiards\ ticket\ benefit\ package|weekly\ billiards\ ticket\ benefit\ package|monthly\ billiards\ ticket\ stipend\ benefit|billiards\ ticket\ benefit\ entitlement|billiards\ ticket\ benefits\ entitlement|billiards\ ticket\ benefit\ offer|billiards\ ticket\ benefits\ offer|billiards\ ticket\ benefit\ perk|billiards\ ticket\ benefits\ perk|billiards\ ticket\ benefit\ available\ for\ staff|billiards\ ticket\ benefit\ \(included\)|billiards\ ticket\ benefits\ \(included\)|free\ billiards\ ticket\ benefit\ for\ staff|free\ billiards\ ticket\ benefits\ for\ staff|free\ billiards\ ticket\ benefit\ for\ employees|free\ billiards\ ticket\ benefits\ for\ employees|free\ billiards\ ticket\ benefit\ for\ team|free\ billiards\ ticket\ benefit\ for\ all\ staff|free\ billiards\ ticket\ benefit\ for\ our\ staff|free\ billiards\ ticket\ benefit\ for\ our\ team|our\ billiards\ ticket\ benefit\ program|our\ billiards\ ticket\ benefits\ program|our\ billiards\ ticket\ benefit\ plan|our\ billiards\ ticket\ benefits\ plan|our\ billiards\ ticket\ benefit\ package|our\ billiards\ ticket\ benefits\ package|your\ billiards\ ticket\ benefit\ program|your\ billiards\ ticket\ benefit\ plan|billiards\ ticket\ benefit\ for\ remote\ staff|billiards\ ticket\ benefits\ for\ remote\ staff|billiards\ ticket\ benefit\ for\ remote\ employees|billiards\ ticket\ benefits\ for\ remote\ employees|billiards\ ticket\ benefit\ for\ remote\ team|billiards\ ticket\ benefit\ for\ remote\ workers|billiards\ ticket\ benefit\ for\ remote\ team\ members|remote\ billiards\ ticket\ benefit|remote\ billiards\ ticket\ benefits|remote\ billiards\ ticket\ benefit\ program|billiards\ ticket\ benefit\ for\ hybrid\ staff|billiards\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ billiards\ ticket\ benefit|billiards\ ticket\ benefit\ for\ on\-site\ staff|staff\ billiards\ ticket\ benefit|staff\ billiards\ ticket\ benefits|billiards\ ticket\ benefit\ schemes|billiards\ ticket\ benefits\ schemes|billiards\ ticket\ benefit\ of\ \$50|billiards\ ticket\ benefits\ of\ \$50|billiards\ ticket\ benefit\ of\ \$25|billiards\ ticket\ benefit\ of\ \$200|monthly\ free\ billiards\ ticket\ benefits|free\ monthly\ billiards\ ticket\ benefit\ program|with\ billiards\ ticket\ benefits|with\ the\ billiards\ ticket\ benefit|with\ the\ billiards\ ticket\ benefits|our\ billiards\ ticket\ benefit\ for\ staff|our\ billiards\ ticket\ benefits\ for\ staff|our\ billiards\ ticket\ benefit\ for\ employees|our\ billiards\ ticket\ benefit\ for\ team|your\ billiards\ ticket\ benefit\ for\ staff|billiards\ ticket\ benefits\ provided|billiards\ ticket\ benefit\ provided\ for\ staff|weekly\ billiards\ ticket\ benefit\ program|weekly\ billiards\ ticket\ benefits\ program|weekly\ billiards\ ticket\ benefit\ plan|daily\ billiards\ ticket\ benefit\ program|billiards\ ticket\ benefit\ for\ part\-timers|billiards\ ticket\ benefits\ for\ part\-timers|billiards\ ticket\ benefit\ for\ part\-time\ staff|billiards\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ billiards\ ticket\ benefit|complimentary\ billiards\ ticket\ benefits|billiards\ ticket\ benefit\ for\ vendors|billiards\ ticket\ benefits\ for\ vendors|billiards\ ticket\ benefit\ onsite|billiards\ ticket\ benefits\ onsite|billiards\ ticket\ benefit\ on\-site|billiards\ ticket\ benefit\ for\ seasonal\ staff|billiards\ ticket\ benefits\ for\ seasonal\ staff|billiards\ ticket\ benefit\ for\ temporary\ staff|billiards\ ticket\ benefits\ for\ temporary\ staff|billiards\ ticket\ benefit\ for\ contract\ staff|billiards\ ticket\ benefits\ for\ contract\ staff|billiards\ ticket\ benefits\ for\ on\-site\ staff|billiards\ ticket\ benefits\ for\ on\-site\ employees|billiards\ ticket\ benefits\ for\ hybrid\ staff|billiards\ ticket\ benefits\ for\ hybrid\ employees|billiards\ ticket\ benefit\ for\ hybrid\ team|billiards\ ticket\ benefits\ for\ hybrid\ team|billiards\ ticket\ benefits\ for\ remote\ workers|billiards\ ticket\ benefit\ for\ on\-site\ team|billiards\ ticket\ benefits\ for\ on\-site\ team|billiards\ ticket\ benefit\ for\ on\-site\ workers|billiards\ ticket\ benefits\ for\ on\-site\ workers|billiards\ ticket\ benefit\ included\ for\ everyone|billiards\ ticket\ benefits\ included\ for\ everyone|billiards\ ticket\ benefit\ \(free\)|billiards\ ticket\ benefits\ \(free\)|billiards\ ticket\ benefit\ for\ seasonal\ employees|billiards\ ticket\ benefit\ for\ temporary\ employees|seasonal\ billiards\ ticket\ benefit|temporary\ billiards\ ticket\ benefit|billiards\ ticket\ benefit\ for\ seasonal\ workers|billiards\ ticket\ benefits\ for\ seasonal\ workers|billiards\ ticket\ benefit\ for\ contract\ workers|billiards\ ticket\ benefits\ for\ contract\ workers|billiards\ ticket\ benefit\ for\ hybrid\ workers|billiards\ ticket\ benefits\ for\ hybrid\ workers|billiards\ ticket\ benefits\ for\ all\ workers|billiards\ ticket\ benefit\ options|billiards\ ticket\ benefits\ options|billiards\ ticket\ benefit\ option|billiards\ ticket\ benefit\ for\ volunteers|billiards\ ticket\ benefits\ for\ volunteers|billiards\ ticket\ benefits\?|billiards\ ticket\ benefits:|billiards\ ticket\ benefits\.|billiards\ ticket\ benefits!|billiards\ ticket\ benefits\)|billiards\ ticket\ benefit\ included\ for\ all|employees\ billiards\ ticket\ benefit|employees\ billiards\ ticket\ benefits|a\ billiards\ ticket\ benefit\ for\ employees|a\ billiards\ ticket\ benefit\ for\ staff|the\ billiards\ ticket\ benefit\ for\ employees|the\ billiards\ ticket\ benefit\ for\ staff|billiards\ ticket\ benefit\ for\ the\ whole\ team|billiards\ ticket\ benefits\ for\ the\ whole\ team|billiards\ ticket\ benefit\ for\ everybody|billiards\ ticket\ benefits\ for\ everybody|paid\ billiards\ ticket\ benefit|paid\ billiards\ ticket\ benefits|billiards\ ticket\ benefit\ reimbursement|billiards\ ticket\ benefits\ reimbursement|billiards\ ticket\ benefit\ for\ new\ staff|billiards\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ billiards\ ticket\ benefit|includes\ generous\ billiards\ ticket\ benefit|billiards\ ticket\ benefit\ for\ new\ employees|billiards\ ticket\ benefits\ for\ new\ employees|billiards\ ticket\ benefit\ for\ all|billiards\ ticket\ benefits\ for\ all|billiards\ ticket\ benefit\ for\ the\ staff|billiards\ ticket\ benefits\ for\ the\ staff|billiards\ ticket\ benefit\ for\ the\ employees|billiards\ ticket\ benefits\ for\ the\ employees|billiards\ ticket\ benefit\ for\ people|billiards\ ticket\ benefits\ for\ people|billiards\ ticket\ benefit\ for\ the\ office|billiards\ ticket\ benefits\ for\ the\ office|offers\ billiards\ ticket\ benefit|offers\ billiards\ ticket\ benefits|billiards\ ticket\ benefit\ at\ no\ cost|billiards\ ticket\ benefits\ at\ no\ cost|billiards\ ticket\ benefit\ annually|billiards\ ticket\ benefits\ annually|billiards\ ticket\ benefit\ yearly|billiards\ ticket\ benefits\ yearly|billiards\ ticket\ benefit\ for\ staff\ members|billiards\ ticket\ benefits\ for\ staff\ members|billiards\ ticket\ benefit\ of\ \$75|billiards\ ticket\ benefit\ of\ \$150|billiards\ ticket\ benefit\ of\ \$1000|yearly\ billiards\ ticket\ benefit|yearly\ billiards\ ticket\ benefits|we\ offer\ a\ billiards\ ticket\ benefit|we\ offer\ billiards\ ticket\ benefit|billiards\ ticket\ benefit\ applies|billiards\ ticket\ benefits\ apply|billiards\ ticket\ benefit\ eligibility|billiards\ ticket\ benefits\ eligibility|billiards\ ticket\ benefit\ for\ freelancers|billiards\ ticket\ benefits\ for\ freelancers|billiards\ ticket\ benefit\ for\ gig\ workers|billiards\ ticket\ benefit\ for\ shift\ workers|billiards\ ticket\ benefit\ for\ night\ staff|billiards\ ticket\ benefit\ for\ weekend\ staff|billiards\ ticket\ benefit\ for\ hourly\ staff|billiards\ ticket\ benefit\ for\ managers|billiards\ ticket\ benefit\ for\ directors|billiards\ ticket\ benefit\ for\ drivers|billiards\ ticket\ benefit\ for\ nurses|billiards\ ticket\ benefit\ for\ trainees|billiards\ ticket\ benefit\ for\ part\-time\ workers|billiards\ ticket\ benefits\ for\ part\-time\ workers|billiards\ ticket\ benefit\ for\ full\-time\ workers|billiards\ ticket\ benefits\ for\ full\-time\ workers|billiards\ ticket\ benefit\ for\ our\ contractors|billiards\ ticket\ benefits\ for\ our\ contractors|billiards\ ticket\ benefit\ of\ \$250|billiards\ ticket\ benefit\ of\ \$300|billiards\ ticket\ benefit\ worth\ \$100|billiards\ ticket\ benefit\ worth\ \$500|billiards\ ticket\ benefit\ up\ to\ \$100|billiards\ ticket\ benefits\ up\ to\ \$100|billiards\ ticket\ benefit\ \(monthly\)|billiards\ ticket\ benefits\ \(monthly\)|billiards\ ticket\ benefit\ \(remote\)|billiards\ ticket\ benefit\ \(for\ employees\)|billiards\ ticket\ benefit\ subsidy|billiards\ ticket\ benefit\ discount|billiards\ ticket\ benefit\ voucher|subsidized\ billiards\ ticket\ benefit|subsidized\ billiards\ ticket\ benefits|company\ billiards\ ticket\ benefit|company\ billiards\ ticket\ benefits|billiards\ ticket\ benefit\ –\ program|billiards\ ticket\ benefit\ –\ included|billiards\ ticket\ benefit!!|billiards\ ticket\ benefits!!|billiards\ ticket\ benefit!\?|billiards\ ticket\ benefit\ for\ students|billiards\ ticket\ benefits\ for\ students|billiards\ ticket\ benefit\ for\ learners|billiards\ ticket\ benefits\ for\ learners|billiards\ ticket\ benefit\ for\ pupils|billiards\ ticket\ benefit\ for\ teachers|billiards\ ticket\ benefit\ for\ parents|billiards\ ticket\ benefit\ for\ graduates|billiards\ ticket\ benefit\ for\ alumni|billiards\ ticket\ benefit\ for\ a\ student|student\ billiards\ ticket\ benefit|student\ billiards\ ticket\ benefits|billiards\ ticket\ benefit\ credit|billiards\ ticket\ benefits\ credit|billiards\ ticket\ benefit\ credits|billiards\ ticket\ benefit\ worth\ \$250|billiards\ ticket\ benefits\ worth\ \$250|billiards\ ticket\ benefit\ worth\ \$50|billiards\ ticket\ benefit\ worth\ \$200|billiards\ ticket\ benefit\ worth\ \$75|billiards\ ticket\ benefit\ worth\ \$150|billiards\ ticket\ benefit\ of\ \$500|billiards\ ticket\ benefits\ of\ \$500|billiards\ ticket\ benefit\ up\ to\ \$250|billiards\ ticket\ benefits\ up\ to\ \$250|billiards\ ticket\ benefit\ allowance|billiards\ ticket\ benefits\ allowance|billiards\ ticket\ benefit\ cashback|billiards\ ticket\ benefit\ rebate|billiards\ ticket\ benefit\ refund|billiards\ ticket\ benefit\-programs|billiards\ ticket\ benefits\-programs|billiards\ ticket\ benefit\-plans|billiards\ ticket\ benefit\-packages|billiards\ ticket\ benefit–program|billiards\ ticket\ benefit–programs|billiards\ ticket\ benefit–plan|billiards\ ticket\ benefit–plans|billiards\ ticket\ benefit–package|billiards\ ticket\ benefit–packages|billiards\ ticket\ benefits–program|billiards\ ticket\ benefits–programs|billiards\ ticket\ benefit—program|billiards\ ticket\ benefit—programs|billiards\ ticket\ benefit—plan|billiards\ ticket\ benefit—package|billiards\ ticket\ benefit\ \(staff\)|billiards\ ticket\ benefits\ \(staff\)|billiards\ ticket\ benefit\ \(employees\)|billiards\ ticket\ benefit\ \(team\)|billiards\ ticket\ benefit\ \(all\ staff\)|billiards\ ticket\ benefit\ \(everyone\)|billiards\ ticket\ benefit\ \(for\ staff\)|no\ billiards\ ticket\ benefit|no\ billiards\ ticket\ benefits|billiards\ ticket\ benefit\ policy|billiards\ ticket\ benefits\ policy|billiards\ ticket\ benefit\ policies|billiards\ ticket\ benefits–plan|billiards\ ticket\ benefits–plans|billiards\ ticket\ benefits–package|billiards\ ticket\ benefits–packages|billiards\ ticket\ benefits—program|billiards\ ticket\ benefits—programs|billiards\ ticket\ benefits—plan|billiards\ ticket\ benefits—plans|billiards\ ticket\ benefits—package|billiards\ ticket\ benefits—packages|billiards\ ticket\ benefit—plans|billiards\ ticket\ benefit—packages|billiards\ ticket\ benefit\-perk|billiards\ ticket\ benefit\-perks|billiards\ ticket\ benefits\-perk|billiards\ ticket\ benefit\-scheme|billiards\ ticket\ benefit\-schemes|billiards\ ticket\ benefit\-option|billiards\ ticket\ benefit\-options|billiards\ ticket\ benefit\-policy|billiards\ ticket\ benefit\-policies|billiards\ ticket\ benefit\-entitlement|billiards\ ticket\ benefit\-reimbursement|billiards\ ticket\ benefit\-stipend|billiards\ ticket\ benefit\-allowance|a\ billiards\ ticket\ benefit\ plan|a\ billiards\ ticket\ benefit\ plans|a\ billiards\ ticket\ benefit\ package|a\ billiards\ ticket\ benefit\ packages|a\ billiards\ ticket\ benefits\ plan|a\ billiards\ ticket\ benefits\ package|a\ billiards\ ticket\ benefit\ perk|a\ billiards\ ticket\ benefit\ scheme|a\ billiards\ ticket\ benefit\ policy|the\ billiards\ ticket\ benefit\ plan|the\ billiards\ ticket\ benefit\ package|the\ billiards\ ticket\ benefits\ plan|the\ billiards\ ticket\ benefits\ package|the\ billiards\ ticket\ benefit\ perk|the\ billiards\ ticket\ benefit\ scheme|billiards\ ticket\ benefit\ today|billiards\ ticket\ benefits\ today|billiards\ ticket\ benefit\ now|billiards\ ticket\ benefits\ now|billiards\ ticket\ benefit\ plan\ today|billiards\ ticket\ benefit\ program\ today|billiards\ ticket\ benefit\ of\ \$400|billiards\ ticket\ benefits\ of\ \$400|billiards\ ticket\ benefit\ worth\ \$400|billiards\ ticket\ benefits\ worth\ \$400|billiards\ ticket\ benefit\ up\ to\ \$400|billiards\ ticket\ benefits\ up\ to\ \$400|billiards\ ticket\ benefit\ of\ \$600|billiards\ ticket\ benefits\ of\ \$600|billiards\ ticket\ benefit\ worth\ \$600|billiards\ ticket\ benefits\ worth\ \$600|billiards\ ticket\ benefit\ up\ to\ \$600|billiards\ ticket\ benefits\ up\ to\ \$600|billiards\ ticket\ benefit\ of\ \$800|billiards\ ticket\ benefits\ of\ \$800|billiards\ ticket\ benefit\ worth\ \$800|billiards\ ticket\ benefits\ worth\ \$800|billiards\ ticket\ benefit\ up\ to\ \$800|billiards\ ticket\ benefits\ up\ to\ \$800|billiards\ ticket\ benefit\ for\ dads|billiards\ ticket\ benefits\ for\ dads|billiards\ ticket\ benefit\ for\ fathers|billiards\ ticket\ benefits\ for\ fathers|billiards\ ticket\ benefits\ for\ parents|billiards\ ticket\ benefit\ for\ crew|billiards\ ticket\ benefits\ for\ crew|billiards\ ticket\ benefit\ for\ aides|billiards\ ticket\ benefits\ for\ aides|billiards\ ticket\ benefit\ for\ temps|billiards\ ticket\ benefits\ for\ temps|billiards\ ticket\ benefit\ for\ helpers|billiards\ ticket\ benefits\ for\ helpers|billiards\ ticket\ benefit\ for\ apprentices|billiards\ ticket\ benefits\ for\ apprentices|billiards\ ticket\ benefit\ for\ applicants|billiards\ ticket\ benefits\ for\ applicants|billiards\ ticket\ benefit\ for\ candidates|billiards\ ticket\ benefits\ for\ candidates|billiards\ ticket\ benefit\ for\ executives|billiards\ ticket\ benefits\ for\ executives|billiards\ ticket\ benefit\ bonus|billiards\ ticket\ benefits\ bonus|billiards\ ticket\ benefit\ grant|billiards\ ticket\ benefits\ grant|billiards\ ticket\ benefit\ points|billiards\ ticket\ benefits\ points|billiards\ ticket\ benefit\ reward|billiards\ ticket\ benefits\ reward|billiards\ ticket\ benefit\ coverage|billiards\ ticket\ benefits\ coverage|billiards\ ticket\ benefit\ fund|billiards\ ticket\ benefits\ fund|billiards\ ticket\ benefit\ support|billiards\ ticket\ benefits\ support|additional\ billiards\ ticket\ benefit|additional\ billiards\ ticket\ benefits|extra\ billiards\ ticket\ benefit|extra\ billiards\ ticket\ benefits|billiards\ ticket\ benefit\ \$400|billiards\ ticket\ benefits\ \$400|billiards\ ticket\ benefit\ \$600|billiards\ ticket\ benefits\ \$600|billiards\ ticket\ benefit\ \$800|billiards\ ticket\ benefits\ \$800|billiards\ ticket\ benefit\ \$900|billiards\ ticket\ benefits\ \$900|billiards\ ticket\ benefit\ of\ \$900|billiards\ ticket\ benefits\ of\ \$900|billiards\ ticket\ benefit\ worth\ \$900|billiards\ ticket\ benefits\ worth\ \$900|billiards\ ticket\ benefit\ up\ to\ \$900|billiards\ ticket\ benefits\ up\ to\ \$900|billiards\ ticket\ benefit\ for\ moms|billiards\ ticket\ benefits\ for\ moms|billiards\ ticket\ benefit\ for\ mothers|billiards\ ticket\ benefits\ for\ mothers|billiards\ ticket\ benefit\ for\ kids|billiards\ ticket\ benefits\ for\ kids|billiards\ ticket\ benefit\ for\ children|billiards\ ticket\ benefits\ for\ children|billiards\ ticket\ benefit\ for\ seniors|billiards\ ticket\ benefits\ for\ seniors|billiards\ ticket\ benefit\ for\ retirees|billiards\ ticket\ benefits\ for\ retirees|billiards\ ticket\ benefit\ for\ veterans|billiards\ ticket\ benefits\ for\ veterans|billiards\ ticket\ benefit\ for\ spouses|billiards\ ticket\ benefits\ for\ spouses|billiards\ ticket\ benefit\ for\ partners|billiards\ ticket\ benefits\ for\ partners|billiards\ ticket\ benefit\ for\ families|billiards\ ticket\ benefits\ for\ families|billiards\ ticket\ benefit\ for\ dependents|billiards\ ticket\ benefits\ for\ dependents|billiards\ ticket\ benefit\ card|billiards\ ticket\ benefits\ card|billiards\ ticket\ benefit\ pass|billiards\ ticket\ benefits\ pass|billiards\ ticket\ benefit\ access|billiards\ ticket\ benefits\ access|billiards\ ticket\ benefit\ entry|billiards\ ticket\ benefits\ entry|billiards\ ticket\ benefit\ \$1000|billiards\ ticket\ benefits\ \$1000|billiards\ ticket\ benefit\ worth\ \$1000|billiards\ ticket\ benefits\ worth\ \$1000|billiards\ ticket\ benefit\ up\ to\ \$1000|billiards\ ticket\ benefits\ up\ to\ \$1000|billiards\ ticket\ benefit\ \$125|billiards\ ticket\ benefits\ \$125|billiards\ ticket\ benefit\ \$175|billiards\ ticket\ benefits\ \$175|billiards\ ticket\ benefit\ for\ grandparents|billiards\ ticket\ benefits\ for\ grandparents|billiards\ ticket\ benefit\ for\ toddlers|billiards\ ticket\ benefits\ for\ toddlers|billiards\ ticket\ benefit\ for\ infants|billiards\ ticket\ benefits\ for\ infants|billiards\ ticket\ benefit\ for\ babies|billiards\ ticket\ benefits\ for\ babies|billiards\ ticket\ benefit\ for\ teens|billiards\ ticket\ benefits\ for\ teens|billiards\ ticket\ benefit\ for\ teenagers|billiards\ ticket\ benefits\ for\ teenagers|billiards\ ticket\ benefit\ for\ adults|billiards\ ticket\ benefits\ for\ adults|billiards\ ticket\ benefit\ for\ women|billiards\ ticket\ benefits\ for\ women|billiards\ ticket\ benefit\ for\ men|billiards\ ticket\ benefits\ for\ men|billiards\ ticket\ benefit\ for\ girls|billiards\ ticket\ benefits\ for\ girls|billiards\ ticket\ benefit\ for\ boys|billiards\ ticket\ benefits\ for\ boys|billiards\ ticket\ benefit\ ticket|billiards\ ticket\ benefits\ ticket|billiards\ ticket\ benefits\ voucher|billiards\ ticket\ benefit\ membership|billiards\ ticket\ benefits\ membership|billiards\ ticket\ benefit\ subscription|billiards\ ticket\ benefits\ subscription|billiards\ ticket\ benefit\ \$1500|billiards\ ticket\ benefits\ \$1500|billiards\ ticket\ benefit\ worth\ \$1500|billiards\ ticket\ benefits\ worth\ \$1500|billiards\ ticket\ benefit\ up\ to\ \$1500|billiards\ ticket\ benefits\ up\ to\ \$1500|billiards\ ticket\ benefit\ \$225|billiards\ ticket\ benefits\ \$225|billiards\ ticket\ benefit\ \$275|billiards\ ticket\ benefits\ \$275|billiards\ ticket\ benefit\ is\ included|billiards\ ticket\ benefits\ are\ included|billiards\ ticket\ benefit\ is\ provided|billiards\ ticket\ benefits\ are\ provided|billiards\ ticket\ benefit\ \-\ included|billiards\ ticket\ benefits\ \-\ included|billiards\ ticket\ benefit\ \-\ provided|billiards\ ticket\ benefits\ \-\ provided|a\ monthly\ billiards\ ticket\ benefit|a\ monthly\ billiards\ ticket\ benefits|the\ monthly\ billiards\ ticket\ benefit|billiards\ ticket\ benefit\ per\ month|billiards\ ticket\ benefits\ per\ month|billiards\ ticket\ benefit\ per\ year|billiards\ ticket\ benefits\ per\ year|billiards\ ticket\ benefit\ \(worth\ \$100\)|billiards\ ticket\ benefits\ \(worth\ \$100\)|billiards\ ticket\ benefit\ \&\ more|billiards\ ticket\ benefits\ \&\ more|billiards\ ticket\ benefit\ from\ day\ one|billiards\ ticket\ benefits\ from\ day\ one|billiards\ ticket\ benefit\ for\ every\ employee|billiards\ ticket\ benefits\ for\ every\ employee|billiards\ ticket\ benefit\ for\ each\ employee|billiards\ ticket\ benefits\ for\ each\ employee|billiards\ ticket\ benefit\ for\ every\ worker|billiards\ ticket\ benefits\ for\ every\ worker|billiards\ ticket\ benefit\ for\ each\ worker|billiards\ ticket\ benefits\ for\ each\ worker|billiards\ ticket\ benefit\ for\ employee|billiards\ ticket\ benefits\ for\ employee|billiards\ ticket\ benefit\ for\ worker|billiards\ ticket\ benefits\ for\ worker|billiards\ ticket\ benefit\ for\ all\ the\ staff|billiards\ ticket\ benefits\ for\ all\ the\ staff|billiards\ ticket\ benefit\ for\ all\ the\ employees|billiards\ ticket\ benefits\ for\ all\ the\ employees|billiards\ ticket\ benefit\ perks|billiards\ ticket\ benefits\ perks|billiards\ ticket\ benefit\ weekly|billiards\ ticket\ benefits\ weekly|billiards\ ticket\ benefit\ \$700|billiards\ ticket\ benefits\ \$700|billiards\ ticket\ benefit\ \$500|billiards\ ticket\ benefits\ \$500|billiards\ ticket\ benefit\ worth\ \$950|billiards\ ticket\ benefits\ worth\ \$950|billiards\ ticket\ benefit\ worth\ \$700|billiards\ ticket\ benefits\ worth\ \$700|billiards\ ticket\ benefit\ up\ to\ \$700|billiards\ ticket\ benefits\ up\ to\ \$700|billiards\ ticket\ benefit\ for\ sons|billiards\ ticket\ benefits\ for\ sons|billiards\ ticket\ benefit\ for\ daughters|billiards\ ticket\ benefits\ for\ daughters|billiards\ ticket\ benefit\ for\ siblings|billiards\ ticket\ benefits\ for\ siblings|billiards\ ticket\ benefit\ for\ brothers|billiards\ ticket\ benefits\ for\ brothers|billiards\ ticket\ benefit\ for\ sisters|billiards\ ticket\ benefits\ for\ sisters|billiards\ ticket\ benefit\ for\ husbands|billiards\ ticket\ benefits\ for\ husbands|billiards\ ticket\ benefit\ for\ wives|billiards\ ticket\ benefits\ for\ wives|billiards\ ticket\ benefit\ for\ grandchildren|billiards\ ticket\ benefits\ for\ grandchildren|billiards\ ticket\ benefit\ for\ nieces|billiards\ ticket\ benefits\ for\ nieces|billiards\ ticket\ benefit\ for\ nephews|billiards\ ticket\ benefits\ for\ nephews|billiards\ ticket\ benefit\ for\ uncles|billiards\ ticket\ benefits\ for\ uncles|billiards\ ticket\ benefit\ for\ aunts|billiards\ ticket\ benefits\ for\ aunts|billiards\ ticket\ benefit\ for\ cousins|billiards\ ticket\ benefits\ for\ cousins|billiards\ ticket\ benefit\ wallet|billiards\ ticket\ benefits\ wallet|billiards\ ticket\ benefit\ gift|billiards\ ticket\ benefits\ gift|billiards\ ticket\ benefit\ coupon|billiards\ ticket\ benefits\ coupon|billiards\ ticket\ benefit\ deal|billiards\ ticket\ benefits\ deal|billiards\ ticket\ benefit\ credit\ card|billiards\ ticket\ benefits\ credit\ card|billiards\ ticket\ benefit\ gift\ card|billiards\ ticket\ benefits\ gift\ card|billiards\ ticket\ benefit\ \$2000|billiards\ ticket\ benefits\ \$2000|billiards\ ticket\ benefit\ worth\ \$2000|billiards\ ticket\ benefits\ worth\ \$2000|billiards\ ticket\ benefit\ up\ to\ \$2000|billiards\ ticket\ benefits\ up\ to\ \$2000|billiards\ ticket\ benefit\ \$325|billiards\ ticket\ benefits\ \$325|billiards\ ticket\ benefit\ \$375|billiards\ ticket\ benefits\ \$375|billiards\ ticket\ benefit…|billiards\ ticket\ benefits…|billiards\ ticket\ benefit\ …|billiards\ ticket\ benefits\ …|billiards\ ticket\ benefit\-|billiards\ ticket\ benefits\-|billiards\ ticket\ benefit\ \-|billiards\ ticket\ benefits\ \-|billiards\ ticket\ benefit–|billiards\ ticket\ benefits–|billiards\ ticket\ benefit—|billiards\ ticket\ benefits—|billiards\ ticket\ benefit\ wallet\ for\ employees|billiards\ ticket\ benefits\ wallet\ for\ employees|billiards\ ticket\ benefit\ wallet\ for\ staff|billiards\ ticket\ benefits\ wallet\ for\ staff|billiards\ ticket\ benefit\ for\ in\-laws|billiards\ ticket\ benefits\ for\ in\-laws|billiards\ ticket\ benefit\ for\ stepchildren|billiards\ ticket\ benefits\ for\ stepchildren|billiards\ ticket\ benefit\ for\ stepkids|billiards\ ticket\ benefits\ for\ stepkids|billiards\ ticket\ benefit\ for\ foster\ children|billiards\ ticket\ benefits\ for\ foster\ children|billiards\ ticket\ benefit\ for\ adopted\ children|billiards\ ticket\ benefits\ for\ adopted\ children|billiards\ ticket\ benefit\ for\ godchildren|billiards\ ticket\ benefits\ for\ godchildren|billiards\ ticket\ benefit\ for\ grandsons|billiards\ ticket\ benefits\ for\ grandsons|billiards\ ticket\ benefit\ for\ granddaughters|billiards\ ticket\ benefits\ for\ granddaughters|billiards\ ticket\ benefit\ for\ great\-grandchildren|billiards\ ticket\ benefits\ for\ great\-grandchildren|billiards\ ticket\ benefit\ for\ parents\-in\-law|billiards\ ticket\ benefits\ for\ parents\-in\-law|billiards\ ticket\ benefit\ for\ mothers\-in\-law|billiards\ ticket\ benefits\ for\ mothers\-in\-law|billiards\ ticket\ benefit\ for\ fathers\-in\-law|billiards\ ticket\ benefits\ for\ fathers\-in\-law|billiards\ ticket\ benefit\ for\ sisters\-in\-law|billiards\ ticket\ benefits\ for\ sisters\-in\-law|billiards\ ticket\ benefit\ for\ brothers\-in\-law|billiards\ ticket\ benefits\ for\ brothers\-in\-law|billiards\ ticket\ benefit\ check|billiards\ ticket\ benefits\ check|billiards\ ticket\ benefit\ payout|billiards\ ticket\ benefits\ payout|billiards\ ticket\ benefit\ app|billiards\ ticket\ benefits\ app|billiards\ ticket\ benefit\ portal|billiards\ ticket\ benefits\ portal|billiards\ ticket\ benefit\ account|billiards\ ticket\ benefits\ account|billiards\ ticket\ benefit\ balance|billiards\ ticket\ benefits\ balance|billiards\ ticket\ benefit\ \$2500|billiards\ ticket\ benefits\ \$2500|billiards\ ticket\ benefit\ worth\ \$2500|billiards\ ticket\ benefits\ worth\ \$2500|billiards\ ticket\ benefit\ up\ to\ \$2500|billiards\ ticket\ benefits\ up\ to\ \$2500|billiards\ ticket\ benefit\ \$100|billiards\ ticket\ benefits\ \$100|billiards\ ticket\ benefit\ \$425|billiards\ ticket\ benefits\ \$425|billiards\ ticket\ benefit\ \$475|billiards\ ticket\ benefits\ \$475|billiards\ ticket\ benefit\ each\ month|billiards\ ticket\ benefits\ each\ month|billiards\ ticket\ benefit\ every\ month|billiards\ ticket\ benefits\ every\ month|billiards\ ticket\ benefit\ each\ year|billiards\ ticket\ benefits\ each\ year|billiards\ ticket\ benefit\ every\ year|billiards\ ticket\ benefits\ every\ year|billiards\ ticket\ benefit\ each\ week|billiards\ ticket\ benefits\ each\ week|billiards\ ticket\ benefit\ every\ week|billiards\ ticket\ benefits\ every\ week|billiards\ ticket\ benefit\ each\ day|billiards\ ticket\ benefits\ each\ day|billiards\ ticket\ benefit\ every\ day|billiards\ ticket\ benefits\ every\ day|billiards\ ticket\ benefit\ per\ week|billiards\ ticket\ benefits\ per\ week|billiards\ ticket\ benefit\ per\ day|billiards\ ticket\ benefits\ per\ day|billiards\ ticket\ benefit;|billiards\ ticket\ benefits;|billiards\ ticket\ benefit,|billiards\ ticket\ benefits,|billiards\ ticket\ benefit\ check\ for\ employees|billiards\ ticket\ benefits\ check\ for\ employees|billiards\ ticket\ benefit\ account\ for\ staff|billiards\ ticket\ benefits\ account\ for\ staff|free\ billiards\ ticket\ benefits\ for\ all\ staff|free\ billiards\ ticket\ benefit\ for\ all\ employees|free\ billiards\ ticket\ benefits\ for\ all\ employees|free\ billiards\ ticket\ benefits\ for\ team|free\ billiards\ ticket\ benefit\ for\ volunteers|free\ billiards\ ticket\ benefits\ for\ volunteers|free\ billiards\ ticket\ benefit\ for\ workers|free\ billiards\ ticket\ benefits\ for\ workers|free\ billiards\ ticket\ benefit\ for\ everyone|free\ billiards\ ticket\ benefits\ for\ everyone|free\ billiards\ ticket\ benefit\ for\ team\ members|free\ billiards\ ticket\ benefits\ for\ team\ members|free\ billiards\ ticket\ benefit\ for\ colleagues|free\ billiards\ ticket\ benefits\ for\ colleagues|includes\ billiards\ ticket\ benefit\ for\ staff|includes\ billiards\ ticket\ benefits\ for\ staff|includes\ billiards\ ticket\ benefit\ for\ employees|includes\ billiards\ ticket\ benefits\ for\ employees|includes\ billiards\ ticket\ benefit\ for\ all\ staff|includes\ billiards\ ticket\ benefits\ for\ all\ staff|includes\ billiards\ ticket\ benefit\ for\ all\ employees|includes\ billiards\ ticket\ benefits\ for\ all\ employees|includes\ billiards\ ticket\ benefit\ for\ team|includes\ billiards\ ticket\ benefits\ for\ team|includes\ billiards\ ticket\ benefit\ for\ volunteers|includes\ billiards\ ticket\ benefits\ for\ volunteers|includes\ billiards\ ticket\ benefit\ for\ workers|includes\ billiards\ ticket\ benefits\ for\ workers|includes\ billiards\ ticket\ benefit\ for\ everyone|includes\ billiards\ ticket\ benefits\ for\ everyone|includes\ billiards\ ticket\ benefit\ for\ team\ members|includes\ billiards\ ticket\ benefits\ for\ team\ members|includes\ billiards\ ticket\ benefit\ for\ colleagues|includes\ billiards\ ticket\ benefits\ for\ colleagues|with\ billiards\ ticket\ benefit\ for\ staff|with\ billiards\ ticket\ benefits\ for\ staff|with\ billiards\ ticket\ benefit\ for\ employees|with\ billiards\ ticket\ benefits\ for\ employees|with\ billiards\ ticket\ benefit\ for\ all\ staff|with\ billiards\ ticket\ benefits\ for\ all\ staff|with\ billiards\ ticket\ benefit\ for\ all\ employees|with\ billiards\ ticket\ benefits\ for\ all\ employees|with\ billiards\ ticket\ benefit\ for\ team|with\ billiards\ ticket\ benefits\ for\ team|with\ billiards\ ticket\ benefit\ for\ volunteers|with\ billiards\ ticket\ benefits\ for\ volunteers|with\ billiards\ ticket\ benefit\ for\ workers|with\ billiards\ ticket\ benefits\ for\ workers|with\ billiards\ ticket\ benefit\ for\ everyone|with\ billiards\ ticket\ benefits\ for\ everyone|with\ billiards\ ticket\ benefit\ for\ team\ members|with\ billiards\ ticket\ benefits\ for\ team\ members|with\ billiards\ ticket\ benefit\ for\ colleagues|with\ billiards\ ticket\ benefits\ for\ colleagues|our\ billiards\ ticket\ benefits\ for\ employees|our\ billiards\ ticket\ benefit\ for\ all\ staff|our\ billiards\ ticket\ benefits\ for\ all\ staff|our\ billiards\ ticket\ benefit\ for\ all\ employees|our\ billiards\ ticket\ benefits\ for\ all\ employees|our\ billiards\ ticket\ benefits\ for\ team|our\ billiards\ ticket\ benefit\ for\ volunteers|our\ billiards\ ticket\ benefits\ for\ volunteers|our\ billiards\ ticket\ benefit\ for\ workers|our\ billiards\ ticket\ benefits\ for\ workers|our\ billiards\ ticket\ benefit\ for\ everyone|our\ billiards\ ticket\ benefits\ for\ everyone|our\ billiards\ ticket\ benefit\ for\ team\ members|our\ billiards\ ticket\ benefits\ for\ team\ members|our\ billiards\ ticket\ benefit\ for\ colleagues|our\ billiards\ ticket\ benefits\ for\ colleagues|your\ billiards\ ticket\ benefits\ for\ staff|your\ billiards\ ticket\ benefit\ for\ employees|your\ billiards\ ticket\ benefits\ for\ employees|your\ billiards\ ticket\ benefit\ for\ all\ staff|your\ billiards\ ticket\ benefits\ for\ all\ staff|your\ billiards\ ticket\ benefit\ for\ all\ employees|your\ billiards\ ticket\ benefits\ for\ all\ employees|your\ billiards\ ticket\ benefit\ for\ team|your\ billiards\ ticket\ benefits\ for\ team|your\ billiards\ ticket\ benefit\ for\ volunteers|your\ billiards\ ticket\ benefits\ for\ volunteers|your\ billiards\ ticket\ benefit\ for\ workers|your\ billiards\ ticket\ benefits\ for\ workers|your\ billiards\ ticket\ benefit\ for\ everyone|your\ billiards\ ticket\ benefits\ for\ everyone|your\ billiards\ ticket\ benefit\ for\ team\ members|your\ billiards\ ticket\ benefits\ for\ team\ members|your\ billiards\ ticket\ benefit\ for\ colleagues|your\ billiards\ ticket\ benefits\ for\ colleagues|billiards\ ticket\ benefit\ for\ widows|billiards\ ticket\ benefits\ for\ widows|billiards\ ticket\ benefit\ for\ widowers|billiards\ ticket\ benefits\ for\ widowers|billiards\ ticket\ benefit\ for\ orphans|billiards\ ticket\ benefits\ for\ orphans|billiards\ ticket\ benefit\ for\ foster\ parents|billiards\ ticket\ benefits\ for\ foster\ parents|billiards\ ticket\ benefit\ for\ single\ parents|billiards\ ticket\ benefits\ for\ single\ parents|billiards\ ticket\ benefit\ for\ new\ parents|billiards\ ticket\ benefits\ for\ new\ parents|billiards\ ticket\ benefit\ for\ expecting\ mothers|billiards\ ticket\ benefits\ for\ expecting\ mothers|billiards\ ticket\ benefit\ for\ pregnant\ women|billiards\ ticket\ benefits\ for\ pregnant\ women|billiards\ ticket\ benefit\ helpline|billiards\ ticket\ benefits\ helpline|billiards\ ticket\ benefit\ hotline|billiards\ ticket\ benefits\ hotline|billiards\ ticket\ benefit\ center|billiards\ ticket\ benefits\ center|billiards\ ticket\ benefit\ centre|billiards\ ticket\ benefits\ centre|billiards\ ticket\ benefit\ office|billiards\ ticket\ benefits\ office|billiards\ ticket\ benefit\ desk|billiards\ ticket\ benefits\ desk|billiards\ ticket\ benefit\ line|billiards\ ticket\ benefits\ line|billiards\ ticket\ benefit\ \$3000|billiards\ ticket\ benefits\ \$3000|billiards\ ticket\ benefit\ worth\ \$3000|billiards\ ticket\ benefits\ worth\ \$3000|billiards\ ticket\ benefit\ up\ to\ \$3000|billiards\ ticket\ benefits\ up\ to\ \$3000|billiards\ ticket\ benefit\ \$525|billiards\ ticket\ benefits\ \$525|billiards\ ticket\ benefit\ \$575|billiards\ ticket\ benefits\ \$575|billiards\ ticket\ benefit\ twice\ a\ month|billiards\ ticket\ benefits\ twice\ a\ month|billiards\ ticket\ benefit\ twice\ a\ year|billiards\ ticket\ benefits\ twice\ a\ year|billiards\ ticket\ benefit\ once\ a\ month|billiards\ ticket\ benefits\ once\ a\ month|billiards\ ticket\ benefit\ once\ a\ year|billiards\ ticket\ benefits\ once\ a\ year|billiards\ ticket\ benefit\.\.|billiards\ ticket\ benefits\.\.|free\ billiards\-ticket\ benefit|free\ billiards\-ticket\ benefits|includes\ billiards\-ticket\ benefit|includes\ billiards\-ticket\ benefits|with\ billiards\-ticket\ benefit|with\ billiards\-ticket\ benefits|our\ billiards\-ticket\ benefit|our\ billiards\-ticket\ benefits|your\ billiards\-ticket\ benefit|your\ billiards\-ticket\ benefits|a\ billiards\-ticket\ benefits|the\ billiards\-ticket\ benefit|monthly\ billiards\-ticket\ benefit|monthly\ billiards\-ticket\ benefits|annual\ billiards\-ticket\ benefit|annual\ billiards\-ticket\ benefits|generous\ billiards\-ticket\ benefit|generous\ billiards\-ticket\ benefits|paid\ billiards\-ticket\ benefit|paid\ billiards\-ticket\ benefits|billiards\-ticket\ benefits\ for\ employees|billiards\-ticket\ benefits\ for\ all\ staff|billiards\-ticket\ benefits\ for\ all\ employees|billiards\-ticket\ benefits\ for\ team|billiards\-ticket\ benefit\ for\ volunteers|billiards\-ticket\ benefits\ for\ volunteers|billiards\-ticket\ benefit\ for\ workers|billiards\-ticket\ benefits\ for\ workers|billiards\-ticket\ benefit\ for\ everyone|billiards\-ticket\ benefits\ for\ everyone|billiards\-ticket\ benefit\ for\ team\ members|billiards\-ticket\ benefits\ for\ team\ members|billiards\-ticket\ benefit\ for\ colleagues|billiards\-ticket\ benefits\ for\ colleagues|billiards\-ticket\ benefit\ for\ contractors|billiards\-ticket\ benefits\ for\ contractors|billiards\-ticket\ benefit\ for\ interns|billiards\-ticket\ benefits\ for\ interns|billiards\-ticket\ benefit\ package|billiards\-ticket\ benefits\ package|billiards\-ticket\ benefit\ scheme|billiards\-ticket\ benefits\ scheme|billiards\-ticket\ benefit\ policy|billiards\-ticket\ benefits\ policy|billiards\-ticket\ benefit\ perk|billiards\-ticket\ benefits\ perk|billiards\-ticket\ benefit\ options|billiards\-ticket\ benefits\ options|billiards\ ticket\ benefit\ \$3500|billiards\ ticket\ benefits\ \$3500|billiards\ ticket\ benefit\ worth\ \$3500|billiards\ ticket\ benefits\ worth\ \$3500|billiards\ ticket\ benefit\ up\ to\ \$3500|billiards\ ticket\ benefits\ up\ to\ \$3500|billiards\ ticket\ benefit\ \$625|billiards\ ticket\ benefits\ \$625|billiards\ ticket\ benefit\ \$675|billiards\ ticket\ benefits\ \$675|billiards\ ticket\ benefit\ for\ stepparents|billiards\ ticket\ benefits\ for\ stepparents|billiards\ ticket\ benefit\ for\ stepmothers|billiards\ ticket\ benefits\ for\ stepmothers|billiards\ ticket\ benefit\ for\ stepfathers|billiards\ ticket\ benefits\ for\ stepfathers|billiards\ ticket\ benefit\ for\ godparents|billiards\ ticket\ benefits\ for\ godparents|billiards\ ticket\ benefit\ for\ godmothers|billiards\ ticket\ benefits\ for\ godmothers|billiards\ ticket\ benefit\ for\ godfathers|billiards\ ticket\ benefits\ for\ godfathers|billiards\ ticket\ benefit\ for\ boyfriends|billiards\ ticket\ benefits\ for\ boyfriends|billiards\ ticket\ benefit\ for\ girlfriends|billiards\ ticket\ benefits\ for\ girlfriends|billiards\ ticket\ benefit\ marketplace|billiards\ ticket\ benefits\ marketplace|billiards\ ticket\ benefit\ store|billiards\ ticket\ benefits\ store|billiards\ ticket\ benefit\ shop|billiards\ ticket\ benefits\ shop|billiards\ ticket\ benefit\ catalog|billiards\ ticket\ benefits\ catalog|billiards\ ticket\ benefit\ catalogue|billiards\ ticket\ benefits\ catalogue|billiards\ ticket\ benefit\ directory|billiards\ ticket\ benefits\ directory|billiards\ ticket\ benefit\ guide|billiards\ ticket\ benefits\ guide|billiards\ ticket\ benefit\ handbook|billiards\ ticket\ benefits\ handbook|billiards\ ticket\ benefit\ every\ other\ month|billiards\ ticket\ benefits\ every\ other\ month|billiards\ ticket\ benefit\ every\ other\ year|billiards\ ticket\ benefits\ every\ other\ year|billiards\ ticket\ benefit\ every\ other\ week|billiards\ ticket\ benefits\ every\ other\ week|billiards\ ticket\ benefit\ twice\ weekly|billiards\ ticket\ benefits\ twice\ weekly|billiards\ ticket\ benefit\ twice\ monthly|billiards\ ticket\ benefits\ twice\ monthly|billiards\ ticket\ benefit\ twice\ yearly|billiards\ ticket\ benefits\ twice\ yearly|billiards\ ticket\ benefit\ once\ weekly|billiards\ ticket\ benefits\ once\ weekly|billiards\ ticket\ benefits\.\.\.|"billiards\ ticket\ benefit"|"billiards\ ticket\ benefits"|'billiards\ ticket\ benefit'|'billiards\ ticket\ benefits'|“billiards\ ticket\ benefit”|“billiards\ ticket\ benefits”|‘billiards\ ticket\ benefit’|‘billiards\ ticket\ benefits’|\[billiards\ ticket\ benefit\]|\[billiards\ ticket\ benefits\]|\{billiards\ ticket\ benefit\}|\{billiards\ ticket\ benefits\}|«billiards\ ticket\ benefit»|«billiards\ ticket\ benefits»|\(billiards\ ticket\ benefit|\(billiards\ ticket\ benefits|\[billiards\ ticket\ benefit|\[billiards\ ticket\ benefits|billiards​\ ticket\ benefit|billiards​\ ticket\ benefits|billiards\ ticket\ bene​fit|billiards\ ticket\ bene​fits|billiards‌\ ticket\ benefit|billiards‌\ ticket\ benefits|billiards\ ticket\ bene‌fit|billiards\ ticket\ bene‌fits|billiards‍\ ticket\ benefit|billiards‍\ ticket\ benefits|billiards\ ticket\ bene‍fit|billiards\ ticket\ bene‍fits|billiards­\ ticket\ benefit|billiards­\ ticket\ benefits|billiards\ ticket\ bene­fit|billiards\ ticket\ bene­fits|billiards⁠\ ticket\ benefit|billiards⁠\ ticket\ benefits|billiards\ ticket\ bene⁠fit|billiards\ ticket\ bene⁠fits|billiards﻿\ ticket\ benefit|billiards﻿\ ticket\ benefits|billiards\ ticket\ bene﻿fit|billiards\ ticket\ bene﻿fits|billiards\ ticket\ benefit\ \&\ perks|billiards\ ticket\ benefits\ \&\ perks|billiards\ ticket\ benefit\ \+\ perks|billiards\ ticket\ benefits\ \+\ perks|billiards\ ticket\ benefit\ \&\ benefits|billiards\ ticket\ benefits\ \&\ benefits|billiards\ ticket\ benefit\ \+\ benefits|billiards\ ticket\ benefits\ \+\ benefits|billiards\ ticket\ benefit\ \&\ extras|billiards\ ticket\ benefits\ \&\ extras|billiards\ ticket\ benefit\ \+\ extras|billiards\ ticket\ benefits\ \+\ extras|plus\ billiards\ ticket\ benefit|plus\ billiards\ ticket\ benefits|plus\ billiards\ ticket\ benefit\ program|plus\ billiards\ ticket\ benefits\ program|also\ billiards\ ticket\ benefit|also\ billiards\ ticket\ benefits|also\ billiards\ ticket\ benefit\ program|also\ billiards\ ticket\ benefits\ program|our\ billiards\ ticket\ benefit\ scheme|our\ billiards\ ticket\ benefits\ scheme|our\ billiards\ ticket\ benefit\ perk|our\ billiards\ ticket\ benefits\ perk|your\ billiards\ ticket\ benefits\ program|your\ billiards\ ticket\ benefits\ plan|your\ billiards\ ticket\ benefit\ package|your\ billiards\ ticket\ benefits\ package|your\ billiards\ ticket\ benefit\ scheme|your\ billiards\ ticket\ benefits\ scheme|your\ billiards\ ticket\ benefit\ perk|your\ billiards\ ticket\ benefits\ perk|the\ billiards\ ticket\ benefits\ program|the\ billiards\ ticket\ benefits\ scheme|the\ billiards\ ticket\ benefits\ perk|a\ billiards\ ticket\ benefits\ scheme|a\ billiards\ ticket\ benefits\ perk|free\ billiards\ ticket\ benefit\ package|free\ billiards\ ticket\ benefits\ package|free\ billiards\ ticket\ benefit\ scheme|free\ billiards\ ticket\ benefits\ scheme|free\ billiards\ ticket\ benefit\ perk|free\ billiards\ ticket\ benefits\ perk|staff\ billiards\ ticket\ benefits\ program|staff\ billiards\ ticket\ benefit\ plan|staff\ billiards\ ticket\ benefits\ plan|staff\ billiards\ ticket\ benefit\ package|staff\ billiards\ ticket\ benefits\ package|staff\ billiards\ ticket\ benefit\ scheme|staff\ billiards\ ticket\ benefits\ scheme|staff\ billiards\ ticket\ benefit\ perk|staff\ billiards\ ticket\ benefits\ perk|employee\ billiards\ ticket\ benefits\ plan|employee\ billiards\ ticket\ benefit\ package|employee\ billiards\ ticket\ benefits\ package|employee\ billiards\ ticket\ benefit\ scheme|employee\ billiards\ ticket\ benefits\ scheme|employee\ billiards\ ticket\ benefit\ perk|employee\ billiards\ ticket\ benefits\ perk|monthly\ billiards\ ticket\ benefit\ scheme|monthly\ billiards\ ticket\ benefits\ scheme|monthly\ billiards\ ticket\ benefit\ perk|monthly\ billiards\ ticket\ benefits\ perk|annual\ billiards\ ticket\ benefits\ program|annual\ billiards\ ticket\ benefits\ plan|annual\ billiards\ ticket\ benefits\ package|annual\ billiards\ ticket\ benefit\ scheme|annual\ billiards\ ticket\ benefits\ scheme|annual\ billiards\ ticket\ benefit\ perk|annual\ billiards\ ticket\ benefits\ perk|generous\ billiards\ ticket\ benefits\ plan|generous\ billiards\ ticket\ benefits\ package|generous\ billiards\ ticket\ benefit\ scheme|generous\ billiards\ ticket\ benefits\ scheme|generous\ billiards\ ticket\ benefit\ perk|generous\ billiards\ ticket\ benefits\ perk|paid\ billiards\ ticket\ benefit\ program|paid\ billiards\ ticket\ benefits\ program|paid\ billiards\ ticket\ benefit\ plan|paid\ billiards\ ticket\ benefits\ plan|paid\ billiards\ ticket\ benefit\ package|paid\ billiards\ ticket\ benefits\ package|paid\ billiards\ ticket\ benefit\ scheme|paid\ billiards\ ticket\ benefits\ scheme|paid\ billiards\ ticket\ benefit\ perk|paid\ billiards\ ticket\ benefits\ perk|includes\ billiards\ ticket\ benefit\ program|includes\ billiards\ ticket\ benefits\ program|includes\ billiards\ ticket\ benefit\ plan|includes\ billiards\ ticket\ benefits\ plan|includes\ billiards\ ticket\ benefit\ package|includes\ billiards\ ticket\ benefits\ package|includes\ billiards\ ticket\ benefit\ scheme|includes\ billiards\ ticket\ benefits\ scheme|includes\ billiards\ ticket\ benefit\ perk|includes\ billiards\ ticket\ benefits\ perk|with\ billiards\ ticket\ benefit\ program|with\ billiards\ ticket\ benefits\ program|with\ billiards\ ticket\ benefit\ plan|with\ billiards\ ticket\ benefits\ plan|with\ billiards\ ticket\ benefit\ package|with\ billiards\ ticket\ benefits\ package|with\ billiards\ ticket\ benefit\ scheme|with\ billiards\ ticket\ benefits\ scheme|with\ billiards\ ticket\ benefit\ perk|with\ billiards\ ticket\ benefits\ perk|billiards\ ticket\ benefit\ for\ fiances|billiards\ ticket\ benefits\ for\ fiances|billiards\ ticket\ benefit\ for\ fiancees|billiards\ ticket\ benefits\ for\ fiancees|billiards\ ticket\ benefit\ for\ roommates|billiards\ ticket\ benefits\ for\ roommates|billiards\ ticket\ benefit\ for\ housemates|billiards\ ticket\ benefits\ for\ housemates|billiards\ ticket\ benefit\ for\ neighbors|billiards\ ticket\ benefits\ for\ neighbors|billiards\ ticket\ benefit\ for\ neighbours|billiards\ ticket\ benefits\ for\ neighbours|billiards\ ticket\ benefit\ for\ guests|billiards\ ticket\ benefits\ for\ guests|billiards\ ticket\ benefit\ for\ visitors|billiards\ ticket\ benefits\ for\ visitors|billiards\ ticket\ benefit\ lounge|billiards\ ticket\ benefits\ lounge|billiards\ ticket\ benefit\ room|billiards\ ticket\ benefits\ room|billiards\ ticket\ benefit\ space|billiards\ ticket\ benefits\ space|billiards\ ticket\ benefit\ area|billiards\ ticket\ benefits\ area|billiards\ ticket\ benefit\ zone|billiards\ ticket\ benefits\ zone|billiards\ ticket\ benefit\ corner|billiards\ ticket\ benefits\ corner|billiards\ ticket\ benefit\ hub|billiards\ ticket\ benefits\ hub|billiards\ ticket\ benefit\ club|billiards\ ticket\ benefits\ club|billiards\ ticket\ benefit\ \$4000|billiards\ ticket\ benefits\ \$4000|billiards\ ticket\ benefit\ worth\ \$4000|billiards\ ticket\ benefits\ worth\ \$4000|billiards\ ticket\ benefit\ up\ to\ \$4000|billiards\ ticket\ benefits\ up\ to\ \$4000|billiards\ ticket\ benefit\ \$725|billiards\ ticket\ benefits\ \$725|billiards\ ticket\ benefit\ \$775|billiards\ ticket\ benefits\ \$775|billiards\ ticket\ benefit\ every\ fortnight|billiards\ ticket\ benefits\ every\ fortnight|billiards\ ticket\ benefit\ fortnightly|billiards\ ticket\ benefits\ fortnightly|billiards\ ticket\ benefit\ biweekly|billiards\ ticket\ benefits\ biweekly|billiards\ ticket\ benefit\ every\ two\ weeks|billiards\ ticket\ benefits\ every\ two\ weeks|billiards\ ticket\ benefit\ every\ two\ months|billiards\ ticket\ benefits\ every\ two\ months|billiards\ ticket\ benefit\~|billiards\ ticket\ benefits\~|billiards\ ticket\ benefit\*|billiards\ ticket\ benefits\*|billiards\ ticket\ benefit\ for\ landlords|billiards\ ticket\ benefits\ for\ landlords|billiards\ ticket\ benefit\ for\ landladies|billiards\ ticket\ benefits\ for\ landladies|billiards\ ticket\ benefit\ for\ tenants|billiards\ ticket\ benefits\ for\ tenants|billiards\ ticket\ benefit\ for\ renters|billiards\ ticket\ benefits\ for\ renters|billiards\ ticket\ benefit\ for\ homeowners|billiards\ ticket\ benefits\ for\ homeowners|billiards\ ticket\ benefit\ for\ residents|billiards\ ticket\ benefits\ for\ residents|billiards\ ticket\ benefit\ for\ occupants|billiards\ ticket\ benefits\ for\ occupants|billiards\ ticket\ benefit\ for\ dwellers|billiards\ ticket\ benefits\ for\ dwellers|billiards\ ticket\ benefit\ for\ lodgers|billiards\ ticket\ benefits\ for\ lodgers|billiards\ ticket\ benefit\ for\ boarders|billiards\ ticket\ benefits\ for\ boarders|billiards\ ticket\ benefit\ arena|billiards\ ticket\ benefits\ arena|billiards\ ticket\ benefit\ stadium|billiards\ ticket\ benefits\ stadium|billiards\ ticket\ benefit\ venue|billiards\ ticket\ benefits\ venue|billiards\ ticket\ benefit\ campus|billiards\ ticket\ benefits\ campus|billiards\ ticket\ benefit\ facility|billiards\ ticket\ benefits\ facility|billiards\ ticket\ benefit\ complex|billiards\ ticket\ benefits\ complex|billiards\ ticket\ benefit\ pavilion|billiards\ ticket\ benefits\ pavilion|billiards\ ticket\ benefit\ terrace|billiards\ ticket\ benefits\ terrace|billiards\ ticket\ benefit\ balcony|billiards\ ticket\ benefits\ balcony|billiards\ ticket\ benefit\ deck|billiards\ ticket\ benefits\ deck|billiards\ ticket\ benefit\ patio|billiards\ ticket\ benefits\ patio|billiards\ ticket\ benefit\ \$4500|billiards\ ticket\ benefits\ \$4500|billiards\ ticket\ benefit\ worth\ \$4500|billiards\ ticket\ benefits\ worth\ \$4500|billiards\ ticket\ benefit\ up\ to\ \$4500|billiards\ ticket\ benefits\ up\ to\ \$4500|billiards\ ticket\ benefit\ \$825|billiards\ ticket\ benefits\ \$825|billiards\ ticket\ benefit\ \$875|billiards\ ticket\ benefits\ \$875|billiards\ ticket\ benefit\ each\ quarter|billiards\ ticket\ benefits\ each\ quarter|billiards\ ticket\ benefit\ per\ quarter|billiards\ ticket\ benefits\ per\ quarter|billiards\ ticket\ benefit\ every\ semester|billiards\ ticket\ benefits\ every\ semester|billiards\ ticket\ benefit\ each\ semester|billiards\ ticket\ benefits\ each\ semester|billiards\ ticket\ benefit\ per\ semester|billiards\ ticket\ benefits\ per\ semester|billiards\ ticket\ benefit\ every\ trimester|billiards\ ticket\ benefits\ every\ trimester|billiards\ ticket\ benefit\^|billiards\ ticket\ benefits\^|billiards\ ticket\ benefit\#|billiards\ ticket\ benefits\#|billiards\ ticket\ benefit@|billiards\ ticket\ benefits@|•billiards\ ticket\ benefit|•billiards\ ticket\ benefits|\*\ billiards\ ticket\ benefit|\*\ billiards\ ticket\ benefits|>\ billiards\ ticket\ benefit|>\ billiards\ ticket\ benefits|—\ billiards\ ticket\ benefit|—\ billiards\ ticket\ benefits|–\ billiards\ ticket\ benefit|–\ billiards\ ticket\ benefits|enjoy\ billiards\ ticket\ benefit|enjoy\ billiards\ ticket\ benefits|enjoy\ billiards\ ticket\ benefit\ program|enjoy\ billiards\ ticket\ benefits\ program|get\ billiards\ ticket\ benefit|get\ billiards\ ticket\ benefits|get\ billiards\ ticket\ benefit\ program|get\ billiards\ ticket\ benefits\ program|receive\ billiards\ ticket\ benefit|receive\ billiards\ ticket\ benefits|receive\ billiards\ ticket\ benefit\ program|receive\ billiards\ ticket\ benefits\ program|offering\ billiards\ ticket\ benefit|offering\ billiards\ ticket\ benefits|offering\ billiards\ ticket\ benefit\ program|offering\ billiards\ ticket\ benefits\ program|providing\ billiards\ ticket\ benefit|providing\ billiards\ ticket\ benefits|providing\ billiards\ ticket\ benefit\ program|providing\ billiards\ ticket\ benefits\ program|featuring\ billiards\ ticket\ benefit|featuring\ billiards\ ticket\ benefits|featuring\ billiards\ ticket\ benefit\ program|featuring\ billiards\ ticket\ benefits\ program|billiards\ ticket\ benefit\ \&\ rewards|billiards\ ticket\ benefits\ \&\ rewards|billiards\ ticket\ benefit\ \+\ rewards|billiards\ ticket\ benefits\ \+\ rewards|billiards\ ticket\ benefit\ \&\ savings|billiards\ ticket\ benefits\ \&\ savings|billiards\ ticket\ benefit\ \+\ savings|billiards\ ticket\ benefits\ \+\ savings|billiards\ ticket\ benefit\ \&\ discounts|billiards\ ticket\ benefits\ \&\ discounts|billiards\ ticket\ benefit\ \+\ discounts|billiards\ ticket\ benefits\ \+\ discounts|‹billiards\ ticket\ benefit›|‹billiards\ ticket\ benefits›|„billiards\ ticket\ benefit“|„billiards\ ticket\ benefits“|〈billiards\ ticket\ benefit〉|〈billiards\ ticket\ benefits〉|​billiards\ ticket\ benefit|​billiards\ ticket\ benefits|billiards\ ticket\ benefit​|billiards\ ticket\ benefits​|⁠billiards\ ticket\ benefit|⁠billiards\ ticket\ benefits|billiards\ ticket\ benefit⁠|billiards\ ticket\ benefits⁠|﻿billiards\ ticket\ benefit|﻿billiards\ ticket\ benefits|billiards\ ticket\ benefit﻿|billiards\ ticket\ benefits﻿|great\ billiards\ ticket\ benefit|great\ billiards\ ticket\ benefits|great\ billiards\ ticket\ benefit\ program|discounted\ billiards\ ticket\ benefit|discounted\ billiards\ ticket\ benefits|discounted\ billiards\ ticket\ benefit\ program|employer\-paid\ billiards\ ticket\ benefit|employer\-paid\ billiards\ ticket\ benefits|employer\-paid\ billiards\ ticket\ benefit\ program|company\-paid\ billiards\ ticket\ benefit|company\-paid\ billiards\ ticket\ benefits|company\-paid\ billiards\ ticket\ benefit\ program|exclusive\ billiards\ ticket\ benefit|exclusive\ billiards\ ticket\ benefits|exclusive\ billiards\ ticket\ benefit\ program|premium\ billiards\ ticket\ benefit|premium\ billiards\ ticket\ benefits|premium\ billiards\ ticket\ benefit\ program|billiards\ ticket\ benefit\ after\ probation|billiards\ ticket\ benefits\ after\ probation|billiards\ ticket\ benefit\ for\ part\-time\ employees|billiards\ ticket\ benefits\ for\ part\-time\ employees|billiards\ ticket\ benefit\ for\ full\-time\ employees|billiards\ ticket\ benefits\ for\ full\-time\ employees|billiards\ ticket\ benefit\?\?|billiards\ ticket\ benefits\?\?|billiards\ ticket\ benefits!\?|billiards\ ticket\ benefit\ for\ customers|billiards\ ticket\ benefits\ for\ customers|billiards\ ticket\ benefit\ for\ clients|billiards\ ticket\ benefits\ for\ clients|billiards\ ticket\ benefits\ for\ members|billiards\ ticket\ benefit\ for\ subscribers|billiards\ ticket\ benefits\ for\ subscribers|billiards\ ticket\ benefit\ for\ patrons|billiards\ ticket\ benefits\ for\ patrons|billiards\ ticket\ benefit\ for\ shoppers|billiards\ ticket\ benefits\ for\ shoppers|billiards\ ticket\ benefit\ for\ buyers|billiards\ ticket\ benefits\ for\ buyers|billiards\ ticket\ benefit\ for\ users|billiards\ ticket\ benefits\ for\ users|billiards\ ticket\ benefit\ studio|billiards\ ticket\ benefits\ studio|billiards\ ticket\ benefit\ gymnasium|billiards\ ticket\ benefits\ gymnasium|billiards\ ticket\ benefit\ courtyard|billiards\ ticket\ benefits\ courtyard|billiards\ ticket\ benefit\ garden|billiards\ ticket\ benefits\ garden|billiards\ ticket\ benefit\ rooftop|billiards\ ticket\ benefits\ rooftop|billiards\ ticket\ benefit\ clubhouse|billiards\ ticket\ benefits\ clubhouse|billiards\ ticket\ benefit\ lodge|billiards\ ticket\ benefits\ lodge|billiards\ ticket\ benefit\ resort|billiards\ ticket\ benefits\ resort|billiards\ ticket\ benefit\ \$5000|billiards\ ticket\ benefits\ \$5000|billiards\ ticket\ benefit\ worth\ \$5000|billiards\ ticket\ benefits\ worth\ \$5000|billiards\ ticket\ benefit\ up\ to\ \$5000|billiards\ ticket\ benefits\ up\ to\ \$5000|billiards\ ticket\ benefit\ \$925|billiards\ ticket\ benefits\ \$925|billiards\ ticket\ benefit\ \$975|billiards\ ticket\ benefits\ \$975|billiards\ ticket\ benefit\ per\ annum|billiards\ ticket\ benefits\ per\ annum|billiards\ ticket\ benefit\ each\ trimester|billiards\ ticket\ benefits\ each\ trimester|billiards\ ticket\ benefit\ per\ trimester|billiards\ ticket\ benefits\ per\ trimester|billiards\ ticket\ benefit\ every\ academic\ year|billiards\ ticket\ benefits\ every\ academic\ year|billiards\ ticket\ benefit\ each\ academic\ year|billiards\ ticket\ benefits\ each\ academic\ year|claim\ billiards\ ticket\ benefit|claim\ billiards\ ticket\ benefits|redeem\ billiards\ ticket\ benefit|redeem\ billiards\ ticket\ benefits|unlock\ billiards\ ticket\ benefit|unlock\ billiards\ ticket\ benefits|access\ billiards\ ticket\ benefit|access\ billiards\ ticket\ benefits|explore\ billiards\ ticket\ benefit|explore\ billiards\ ticket\ benefits|discover\ billiards\ ticket\ benefit|discover\ billiards\ ticket\ benefits|billiards\ ticket\ benefit\ \&\ bonuses|billiards\ ticket\ benefits\ \&\ bonuses|billiards\ ticket\ benefit\ \+\ bonuses|billiards\ ticket\ benefits\ \+\ bonuses|billiards\ ticket\ benefit\ \&\ offers|billiards\ ticket\ benefits\ \&\ offers|billiards\ ticket\ benefit\ \+\ offers|billiards\ ticket\ benefits\ \+\ offers|billiards\ ticket\ benefit\ \&\ deals|billiards\ ticket\ benefits\ \&\ deals|billiards\ ticket\ benefit\ \+\ deals|billiards\ ticket\ benefits\ \+\ deals|《billiards\ ticket\ benefit》|《billiards\ ticket\ benefits》|「billiards\ ticket\ benefit」|「billiards\ ticket\ benefits」|【billiards\ ticket\ benefit】|【billiards\ ticket\ benefits】|billiards\ ticket\ benefit%|billiards\ ticket\ benefits%|amazing\ billiards\ ticket\ benefit|amazing\ billiards\ ticket\ benefits|amazing\ billiards\ ticket\ benefit\ program|wonderful\ billiards\ ticket\ benefit|wonderful\ billiards\ ticket\ benefits|wonderful\ billiards\ ticket\ benefit\ program|outstanding\ billiards\ ticket\ benefit|outstanding\ billiards\ ticket\ benefits|outstanding\ billiards\ ticket\ benefit\ program|exceptional\ billiards\ ticket\ benefit|exceptional\ billiards\ ticket\ benefits|exceptional\ billiards\ ticket\ benefit\ program|special\ billiards\ ticket\ benefit|special\ billiards\ ticket\ benefits|special\ billiards\ ticket\ benefit\ program|unique\ billiards\ ticket\ benefit|unique\ billiards\ ticket\ benefits|unique\ billiards\ ticket\ benefit\ program|\$200\ billiards\ ticket\ benefit|\$200\ billiards\ ticket\ benefits|\$500\ billiards\ ticket\ benefit|\$500\ billiards\ ticket\ benefits|billiards\ ticket\ benefit\ up\ to\ \$500|billiards\ ticket\ benefits\ up\ to\ \$500|billiards\ ticket\ benefit\ on\ fridays|billiards\ ticket\ benefits\ on\ fridays|billiards\ ticket\ benefit\ on\ weekends|billiards\ ticket\ benefits\ on\ weekends|billiards\ ticket\ benefit\ every\ friday|billiards\ ticket\ benefit\ each\ friday|billiards\ ticket\ benefit\ for\ athletes|billiards\ ticket\ benefits\ for\ athletes|billiards\ ticket\ benefit\ for\ players|billiards\ ticket\ benefits\ for\ players|billiards\ ticket\ benefit\ for\ coaches|billiards\ ticket\ benefits\ for\ coaches|billiards\ ticket\ benefit\ for\ referees|billiards\ ticket\ benefits\ for\ referees|billiards\ ticket\ benefit\ for\ spectators|billiards\ ticket\ benefits\ for\ spectators|billiards\ ticket\ benefit\ for\ fans|billiards\ ticket\ benefits\ for\ fans|billiards\ ticket\ benefit\ for\ supporters|billiards\ ticket\ benefits\ for\ supporters|billiards\ ticket\ benefit\ field|billiards\ ticket\ benefits\ field|billiards\ ticket\ benefit\ court|billiards\ ticket\ benefits\ court|billiards\ ticket\ benefit\ pitch|billiards\ ticket\ benefits\ pitch|billiards\ ticket\ benefit\ rink|billiards\ ticket\ benefits\ rink|billiards\ ticket\ benefit\ pool|billiards\ ticket\ benefits\ pool|billiards\ ticket\ benefit\ track|billiards\ ticket\ benefits\ track|billiards\ ticket\ benefit\ trail|billiards\ ticket\ benefits\ trail|billiards\ ticket\ benefit\ beach|billiards\ ticket\ benefits\ beach|billiards\ ticket\ benefit\ \$5500|billiards\ ticket\ benefits\ \$5500|billiards\ ticket\ benefit\ worth\ \$5500|billiards\ ticket\ benefits\ worth\ \$5500|billiards\ ticket\ benefit\ up\ to\ \$5500|billiards\ ticket\ benefits\ up\ to\ \$5500|billiards\ ticket\ benefit\ \$1025|billiards\ ticket\ benefits\ \$1025|billiards\ ticket\ benefit\ \$1075|billiards\ ticket\ benefits\ \$1075|billiards\ ticket\ benefit\ each\ season|billiards\ ticket\ benefits\ each\ season|billiards\ ticket\ benefit\ per\ season|billiards\ ticket\ benefits\ per\ season|billiards\ ticket\ benefit\ every\ term|billiards\ ticket\ benefits\ every\ term|billiards\ ticket\ benefit\ each\ term|billiards\ ticket\ benefits\ each\ term|billiards\ ticket\ benefit\ per\ term|billiards\ ticket\ benefits\ per\ term|join\ billiards\ ticket\ benefit|join\ billiards\ ticket\ benefits|try\ billiards\ ticket\ benefit|try\ billiards\ ticket\ benefits|book\ billiards\ ticket\ benefit|book\ billiards\ ticket\ benefits|reserve\ billiards\ ticket\ benefit|reserve\ billiards\ ticket\ benefits|schedule\ billiards\ ticket\ benefit|schedule\ billiards\ ticket\ benefits|attend\ billiards\ ticket\ benefit|attend\ billiards\ ticket\ benefits|billiards\ ticket\ benefit\ \&\ prizes|billiards\ ticket\ benefits\ \&\ prizes|billiards\ ticket\ benefit\ \+\ prizes|billiards\ ticket\ benefits\ \+\ prizes|billiards\ ticket\ benefit\ \&\ gifts|billiards\ ticket\ benefits\ \&\ gifts|billiards\ ticket\ benefit\ \+\ gifts|billiards\ ticket\ benefits\ \+\ gifts|billiards\ ticket\ benefit\ \&\ treats|billiards\ ticket\ benefits\ \&\ treats|billiards\ ticket\ benefit\ \+\ treats|billiards\ ticket\ benefits\ \+\ treats|〔billiards\ ticket\ benefit〕|〔billiards\ ticket\ benefits〕|『billiards\ ticket\ benefit』|『billiards\ ticket\ benefits』|billiards\ ticket\ benefit_|billiards\ ticket\ benefits_|billiards\ ticket\ benefit>|billiards\ ticket\ benefits>|our\ weekly\ billiards\ ticket\ benefit|our\ weekly\ billiards\ ticket\ benefits|our\ monthly\ billiards\ ticket\ benefit|our\ monthly\ billiards\ ticket\ benefits|billiards\ ticket\ benefits\ of\ \$75|weekly\ billiards\ ticket\ benefits\ package|billiards\ ticket\ benefit\ for\ casual\ staff|billiards\ ticket\ benefits\ for\ casual\ staff|billiards\ ticket\ benefit\ for\ agency\ staff|billiards\ ticket\ benefits\ for\ agency\ staff|billiards\ ticket\ benefit\ for\ associates|billiards\ ticket\ benefits\ for\ associates|billiards\ ticket\ benefit\ for\ consultants|billiards\ ticket\ benefits\ for\ consultants|billiards\ ticket\ benefit\ for\ bar\ staff|billiards\ ticket\ benefits\ for\ bar\ staff|billiards\ ticket\ benefit\ for\ leadership|billiards\ ticket\ benefits\ for\ leadership|billiards\ ticket\ benefit\ for\ supervisors|billiards\ ticket\ benefits\ for\ supervisors|billiards\ ticket\ benefit\ of\ 200\ dollars|billiards\ ticket\ benefits\ of\ 200\ dollars|billiards\ ticket\ benefit\ for\ employees\ only|billiards\ ticket\ benefits\ for\ employees\ only|billiards\ ticket\ benefit\ up\ to\ \$50|billiards\ ticket\ benefits\ up\ to\ \$50|billiards\ ticket\ benefit\ \$50|billiards\ ticket\ benefits\ \$50|billiards\ ticket\ benefit\ \-\ free|billiards\ ticket\ benefits\ \-\ free|billiards\ ticket\ benefit\ starting\ now|billiards\ ticket\ benefits\ starting\ now|unlimited\ billiards\ ticket\ benefit|unlimited\ billiards\ ticket\ benefits|unlimited\ billiards\ ticket\ benefit\ program|full\ billiards\ ticket\ benefit|full\ billiards\ ticket\ benefits|full\ billiards\ ticket\ benefit\ program|comprehensive\ billiards\ ticket\ benefit|comprehensive\ billiards\ ticket\ benefits|comprehensive\ billiards\ ticket\ benefit\ program|onsite\ billiards\ ticket\ benefit|onsite\ billiards\ ticket\ benefits|onsite\ billiards\ ticket\ benefit\ program|on\-site\ billiards\ ticket\ benefit|on\-site\ billiards\ ticket\ benefits|on\-site\ billiards\ ticket\ benefit\ program|billiards\ ticket\ benefit\ programme|billiards\ ticket\ benefits\ programme|billiards\ ticket\ benefit\ programmes|billiards\ ticket\ benefit\ \(annual\)|billiards\ ticket\ benefits\ \(annual\)|billiards\ ticket\ benefit\ covered|billiards\ ticket\ benefits\ covered|billiards\ ticket\ benefit\ upon\ joining|billiards\ ticket\ benefits\ upon\ joining|billiards\ ticket\ benefit\ on\ joining|billiards\ ticket\ benefit\ when\ you\ join|billiards\ ticket\ benefit\ program:|billiards\ ticket\ benefit\ program\?|billiards\ ticket\ benefits\ program:|\*\*billiards\ ticket\ benefit\ program\*\*|\*billiards\ ticket\ benefit\ program\*|billiards\ ticket\ benefit\ deals|billiards\ ticket\ benefit\ offers|billiards\ ticket\ benefits\ deals|billiards\ ticket\ benefits\ offers|billiards\ ticket\ benefit\ included\?|billiards\ ticket\ benefits\ included\?|billiards\ ticket\ benefit\ guaranteed|billiards\ ticket\ benefits\ guaranteed|billiards\ ticket\ benefit\ on\ us|billiards\ ticket\ benefits\ on\ us|billiards\ ticket\ benefit\ too|billiards\ ticket\ benefits\ too|billiards\ ticket\ benefit\ in\ pay|billiards\ ticket\ benefits\ in\ pay|billiards\ ticket\ benefit\ \(level\ 2\)|billiards\ ticket\ benefits\ \(level\ 2\)|billiards\ ticket\ benefit\ level\ 2|billiards\ ticket\ benefits\ level\ 2|billiards\ ticket\ benefit\ \(level\ 3\)|billiards\ ticket\ benefit\ level\ 3)[.!)]?$/.test(x));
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
