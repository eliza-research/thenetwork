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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:ceilidh\ ticket\ benefit|ceilidh\ ticket\ benefit\ program|ceilidh\ ticket\ provided\ benefit|ceilidh\ ticket\ allowance\ benefit|ceilidh\ ticket\ stipend\ benefit|ceilidh\ ticket\ coverage\ benefit|ceilidh\ ticket\ perk\ benefit\ program|ceilidh\ ticket\ access\ benefit\ program|ceilidh\ ticket\ benefit\ provided|employee\ ceilidh\ ticket\ benefit|ceilidh\ ticket\ benefit\ program\ provided|ceilidh\ ticket\ benefits|ceilidh\ ticket\ benefit\ included|ceilidh\ ticket\ benefit\ package|includes\ ceilidh\ ticket\ benefit|free\ ceilidh\ ticket\ benefit|ceilidh\ ticket\ benefit\-program|ceilidh\-ticket\ benefit\-program|ceilidh\ ticket\ benefit\ plan|ceilidh\ ticket\ benefit\ offered|ceilidh\ ticket\ benefits\ program|ceilidh\ ticket\-benefit|ceilidh\-ticket\ benefit|ceilidh\-ticket\-benefit|ceilidh\ ticket\-benefit\ program|ceilidh\ ticket\ benefits\ package|employee\ ceilidh\ ticket\ benefits|ceilidh\ ticket\ benefits\ included|ceilidh\-ticket\ benefits|ceilidh\ ticket\ benefits\ plan|ceilidh\ ticket\ benefits\ offered|includes\ ceilidh\ ticket\ benefits|free\ ceilidh\ ticket\ benefits|a\ ceilidh\ ticket\ benefit|the\ ceilidh\ ticket\ benefit|\(ceilidh\ ticket\ benefit\)|ceilidh\ ticket\ benefit\?|ceilidh\ ticket\ benefit:|ceilidh\ ticket\ benefits\ program\ provided|ceilidh–ticket\ benefit|a\ ceilidh\ ticket\ benefits|the\ ceilidh\ ticket\ benefits|free\ ceilidh\ ticket\ benefits\ program|includes\ ceilidh\ ticket\ benefit\ program|free\ ceilidh\ ticket\ benefit\ program|ceilidh\ ticket\ benefit\ available|ceilidh\ ticket\ benefits\ available|employee\ ceilidh\ ticket\ benefits\ program|our\ ceilidh\ ticket\ benefit|with\ ceilidh\ ticket\ benefit|ceilidh\ ticket–benefit|ceilidh\ ticket\ benefit\ for\ employees|ceilidh\ ticket\ benefits\ for\ employees|ceilidh\ ticket\ benefit\ for\ all\ employees|ceilidh\ ticket\ benefit\ for\ staff|ceilidh\ ticket\ benefits\ for\ staff|ceilidh\ ticket\ benefit\ for\ all\ staff|ceilidh\ ticket\ benefits\ for\ all\ staff|ceilidh—ticket\ benefit|ceilidh\ ticket—benefit|ceilidh—ticket\ benefits|ceilidh\ ticket—benefits|ceilidh–ticket\ benefits|ceilidh\ ticket–benefits|ceilidh\ ticket\-benefits|ceilidh\-ticket\-benefits|ceilidh\ ticket\-benefits\ program|ceilidh\-ticket\ benefits\ program|ceilidh\ ticket\ benefits\ for\ all\ employees|ceilidh\-ticket\ benefit\ program|ceilidh\-ticket\ benefit\ plan|ceilidh\-ticket\ benefits\ plan|ceilidh\ ticket\ benefit\ programs|ceilidh\ ticket\ benefits\ programs|ceilidh\ ticket\ benefits\-program|ceilidh–ticket\ benefit\ program|ceilidh—ticket\ benefit\ program|a\ ceilidh\ ticket\ benefit\ program|the\ ceilidh\ ticket\ benefit\ program|a\ ceilidh\ ticket\ benefits\ program|ceilidh–ticket–benefit|ceilidh–ticket–benefits|ceilidh—ticket—benefit|ceilidh\ ticket\ benefit\ for\ team|ceilidh\ ticket\ benefits\ for\ team|ceilidh\ ticket\ benefit\ for\ the\ team|ceilidh\ ticket\ benefits\ for\ the\ team|including\ ceilidh\ ticket\ benefit|including\ ceilidh\ ticket\ benefits|includes\ a\ ceilidh\ ticket\ benefit|includes\ the\ ceilidh\ ticket\ benefit|including\ a\ ceilidh\ ticket\ benefit|including\ the\ ceilidh\ ticket\ benefit|your\ ceilidh\ ticket\ benefit|ceilidh\ ticket\ benefit\ packages|ceilidh\ ticket\ benefit\ plans|ceilidh\ ticket\ benefits\ packages|ceilidh\ ticket\ benefits\ plans|ceilidh\ ticket\ benefit\ for\ everyone|ceilidh\ ticket\ benefits\ for\ everyone|ceilidh\ ticket\ benefit\ for\ members|ceilidh\ ticket\ benefit\ for\ workers|ceilidh—ticket—benefits|ceilidh\ ticket\ benefit\ for\ team\ members|ceilidh\ ticket\ benefits\ for\ team\ members|ceilidh\ ticket\ benefit\ for\ colleagues|ceilidh\ ticket\ benefits\ for\ colleagues|ceilidh\ ticket\ benefit\ for\ teammates|ceilidh\ ticket\ benefits\ for\ teammates|ceilidh\ ticket\ benefits\ for\ workers|ceilidh\ ticket\ benefit\ for\ all\ workers|ceilidh\ ticket\ benefit\ for\ personnel|ceilidh\ ticket\ benefits\ for\ personnel|ceilidh\ ticket\ benefits\ for\ all\ workers|ceilidh\ ticket\ benefit\ for\ all\ teammates|ceilidh\ ticket\ benefit\ for\ all\ personnel|ceilidh\ ticket\ benefits\ for\ all\ members|ceilidh\ ticket\ benefit\ for\ all\ members|ceilidh\ ticket\ benefit\ program\ for\ employees|ceilidh\ ticket\ benefits\ program\ for\ employees|ceilidh\ ticket\ benefit\ plan\ for\ staff|ceilidh\ ticket\ benefits\ plan\ for\ staff|ceilidh\ ticket\ benefit\ program\ for\ staff|ceilidh\ ticket\ benefit\ plan\ for\ employees|ceilidh\ ticket\ benefits\ program\ for\ staff|ceilidh\ ticket\ benefits\ plan\ for\ employees|ceilidh\ ticket\ benefit\ for\ our\ staff|ceilidh\ ticket\ benefits\ for\ our\ staff|ceilidh\ ticket\ benefit\ for\ our\ team|ceilidh\ ticket\ benefits\ for\ our\ team|ceilidh\ ticket\ benefit\ for\ our\ employees|employee\ ceilidh\ ticket\ benefit\ program|employee\ ceilidh\ ticket\ benefit\ plan|employees\ ceilidh\ ticket\ benefit\ program|staff\ ceilidh\ ticket\ benefit\ program|monthly\ ceilidh\ ticket\ benefit|monthly\ ceilidh\ ticket\ benefits|monthly\ ceilidh\ ticket\ benefit\ program|monthly\ ceilidh\ ticket\ benefits\ program|monthly\ ceilidh\ ticket\ benefit\ plan|monthly\ ceilidh\ ticket\ benefits\ plan|free\ ceilidh\ ticket\ benefit\ plan|free\ ceilidh\ ticket\ benefits\ plan|ceilidh\ ticket\ benefit\ plan\ provided|ceilidh\ ticket\ benefits\ plan\ provided|ceilidh\ ticket\ benefit\ package\ provided|our\ ceilidh\ ticket\ benefits|ceilidh\-ticket\ benefit\ for\ staff|ceilidh\-ticket\ benefits\ for\ staff|ceilidh\-ticket\ benefit\ for\ employees|ceilidh\-ticket\ benefit\ for\ team|ceilidh\-ticket\ benefit\ for\ all\ employees|ceilidh\-ticket\ benefit\ for\ all\ staff|ceilidh\ ticket\ benefit\ for\ contractors|ceilidh\ ticket\ benefits\ for\ contractors|ceilidh\ ticket\ benefit\ scheme|ceilidh\ ticket\ benefits\ scheme|a\ ceilidh\-ticket\-benefit|a\ ceilidh\-ticket\ benefit|a\ ceilidh\ ticket\-benefit|the\ ceilidh\-ticket\-benefit|the\ ceilidh\-ticket\ benefits|the\ ceilidh\ ticket\-benefits|the\ ceilidh\-ticket\-benefits|ceilidh\-ticket\ benefits\ programs|ceilidh\-ticket\-benefits\ programs|ceilidh\ ticket\-benefits\ programs|annual\ ceilidh\ ticket\ benefit|annual\ ceilidh\ ticket\ benefits|annual\ ceilidh\ ticket\ benefit\ program|annual\ ceilidh\ ticket\ benefit\ plan|ceilidh\ ticket\ benefit\ for\ interns|ceilidh\ ticket\ benefits\ for\ interns|ceilidh\ ticket\ benefit\ program\ for\ interns|generous\ ceilidh\ ticket\ benefit|generous\ ceilidh\ ticket\ benefits|ceilidh\ ticket\ benefit\ for\ you|ceilidh\ ticket\ benefits\ for\ you|with\ a\ ceilidh\ ticket\ benefit|with\ a\ ceilidh\ ticket\ benefits|ceilidh\ ticket\ benefit\ program\ for\ team|ceilidh\ ticket\ benefits\ program\ for\ team|ceilidh\ ticket\ benefit\ plan\ for\ team|ceilidh\ ticket\ benefits\ plan\ for\ team|ceilidh\ ticket\ benefit\ program\ for\ the\ team|ceilidh\ ticket\ benefit\ plan\ for\ the\ team|ceilidh\ ticket\ benefit\ program\ for\ our\ team|ceilidh\ ticket\ benefit\ plan\ for\ our\ team|ceilidh\ ticket\ benefit\ package\ for\ team|ceilidh\ ticket\ benefits\ package\ for\ team|ceilidh\ ticket\ benefit\ programs\ for\ team|ceilidh\ ticket\ benefit\ plans\ for\ team|ceilidh\ ticket\ benefit\ for\ new\ hires|ceilidh\ ticket\ benefits\ for\ new\ hires|ceilidh\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ ceilidh\ ticket\ benefit|quarterly\ ceilidh\ ticket\ benefits|quarterly\ ceilidh\ ticket\ benefit\ program|quarterly\ ceilidh\ ticket\ benefit\ plan|ceilidh\ tickets\ benefit|ceilidh\ tickets\ benefits|ceilidh\ ticket\ benefit\ monthly|ceilidh\ ticket\ benefits\ monthly|wellness\ ceilidh\ ticket\ benefit|ceilidh\ ticket\ benefit\.\.\.|ceilidh\ ticket\ benefit\ program\ for\ all\ employees|ceilidh\ ticket\ benefit\ plan\ for\ all\ staff|ceilidh\ ticket\ benefit\ package\ for\ employees|ceilidh\ ticket\ benefit\ program\ for\ contractors|ceilidh\ ticket\ benefit\ scheme\ for\ employees|ceilidh\ ticket\ benefit\ for\ all\ team\ members|ceilidh\ ticket\ benefit\ available\ for\ employees|ceilidh\ ticket\ benefit\ included\ for\ staff|ceilidh\ ticket\ benefit\ stipend|ceilidh\ ticket\ benefit\ of\ \$100|ceilidh\ ticket\ benefits\ program\ for\ all\ employees|ceilidh\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ ceilidh\ ticket\ benefit|free\ monthly\ ceilidh\ ticket\ benefits|monthly\ free\ ceilidh\ ticket\ benefit|free\ weekly\ ceilidh\ ticket\ benefit|free\ annual\ ceilidh\ ticket\ benefit|free\ quarterly\ ceilidh\ ticket\ benefit|weekly\ ceilidh\ ticket\ benefit|weekly\ ceilidh\ ticket\ benefits|daily\ ceilidh\ ticket\ benefit|daily\ ceilidh\ ticket\ benefits|generous\ ceilidh\ ticket\ benefit\ program|generous\ ceilidh\ ticket\ benefits\ program|generous\ ceilidh\ ticket\ benefit\ plan|generous\ ceilidh\ ticket\ benefit\ package|monthly\ ceilidh\ ticket\ benefit\ package|monthly\ ceilidh\ ticket\ benefits\ package|annual\ ceilidh\ ticket\ benefit\ package|quarterly\ ceilidh\ ticket\ benefit\ package|weekly\ ceilidh\ ticket\ benefit\ package|monthly\ ceilidh\ ticket\ stipend\ benefit|ceilidh\ ticket\ benefit\ entitlement|ceilidh\ ticket\ benefits\ entitlement|ceilidh\ ticket\ benefit\ offer|ceilidh\ ticket\ benefits\ offer|ceilidh\ ticket\ benefit\ perk|ceilidh\ ticket\ benefits\ perk|ceilidh\ ticket\ benefit\ available\ for\ staff|ceilidh\ ticket\ benefit\ \(included\)|ceilidh\ ticket\ benefits\ \(included\)|free\ ceilidh\ ticket\ benefit\ for\ staff|free\ ceilidh\ ticket\ benefits\ for\ staff|free\ ceilidh\ ticket\ benefit\ for\ employees|free\ ceilidh\ ticket\ benefits\ for\ employees|free\ ceilidh\ ticket\ benefit\ for\ team|free\ ceilidh\ ticket\ benefit\ for\ all\ staff|free\ ceilidh\ ticket\ benefit\ for\ our\ staff|free\ ceilidh\ ticket\ benefit\ for\ our\ team|our\ ceilidh\ ticket\ benefit\ program|our\ ceilidh\ ticket\ benefits\ program|our\ ceilidh\ ticket\ benefit\ plan|our\ ceilidh\ ticket\ benefits\ plan|our\ ceilidh\ ticket\ benefit\ package|our\ ceilidh\ ticket\ benefits\ package|your\ ceilidh\ ticket\ benefit\ program|your\ ceilidh\ ticket\ benefit\ plan|ceilidh\ ticket\ benefit\ for\ remote\ staff|ceilidh\ ticket\ benefits\ for\ remote\ staff|ceilidh\ ticket\ benefit\ for\ remote\ employees|ceilidh\ ticket\ benefits\ for\ remote\ employees|ceilidh\ ticket\ benefit\ for\ remote\ team|ceilidh\ ticket\ benefit\ for\ remote\ workers|ceilidh\ ticket\ benefit\ for\ remote\ team\ members|remote\ ceilidh\ ticket\ benefit|remote\ ceilidh\ ticket\ benefits|remote\ ceilidh\ ticket\ benefit\ program|ceilidh\ ticket\ benefit\ for\ hybrid\ staff|ceilidh\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ ceilidh\ ticket\ benefit|ceilidh\ ticket\ benefit\ for\ on\-site\ staff|staff\ ceilidh\ ticket\ benefit|staff\ ceilidh\ ticket\ benefits|ceilidh\ ticket\ benefit\ schemes|ceilidh\ ticket\ benefits\ schemes|ceilidh\ ticket\ benefit\ of\ \$50|ceilidh\ ticket\ benefits\ of\ \$50|ceilidh\ ticket\ benefit\ of\ \$25|ceilidh\ ticket\ benefit\ of\ \$200|monthly\ free\ ceilidh\ ticket\ benefits|free\ monthly\ ceilidh\ ticket\ benefit\ program|with\ ceilidh\ ticket\ benefits|with\ the\ ceilidh\ ticket\ benefit|with\ the\ ceilidh\ ticket\ benefits|our\ ceilidh\ ticket\ benefit\ for\ staff|our\ ceilidh\ ticket\ benefits\ for\ staff|our\ ceilidh\ ticket\ benefit\ for\ employees|our\ ceilidh\ ticket\ benefit\ for\ team|your\ ceilidh\ ticket\ benefit\ for\ staff|ceilidh\ ticket\ benefits\ provided|ceilidh\ ticket\ benefit\ provided\ for\ staff|weekly\ ceilidh\ ticket\ benefit\ program|weekly\ ceilidh\ ticket\ benefits\ program|weekly\ ceilidh\ ticket\ benefit\ plan|daily\ ceilidh\ ticket\ benefit\ program|ceilidh\ ticket\ benefit\ for\ part\-timers|ceilidh\ ticket\ benefits\ for\ part\-timers|ceilidh\ ticket\ benefit\ for\ part\-time\ staff|ceilidh\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ ceilidh\ ticket\ benefit|complimentary\ ceilidh\ ticket\ benefits|ceilidh\ ticket\ benefit\ for\ vendors|ceilidh\ ticket\ benefits\ for\ vendors|ceilidh\ ticket\ benefit\ onsite|ceilidh\ ticket\ benefits\ onsite|ceilidh\ ticket\ benefit\ on\-site|ceilidh\ ticket\ benefit\ for\ seasonal\ staff|ceilidh\ ticket\ benefits\ for\ seasonal\ staff|ceilidh\ ticket\ benefit\ for\ temporary\ staff|ceilidh\ ticket\ benefits\ for\ temporary\ staff|ceilidh\ ticket\ benefit\ for\ contract\ staff|ceilidh\ ticket\ benefits\ for\ contract\ staff|ceilidh\ ticket\ benefits\ for\ on\-site\ staff|ceilidh\ ticket\ benefits\ for\ on\-site\ employees|ceilidh\ ticket\ benefits\ for\ hybrid\ staff|ceilidh\ ticket\ benefits\ for\ hybrid\ employees|ceilidh\ ticket\ benefit\ for\ hybrid\ team|ceilidh\ ticket\ benefits\ for\ hybrid\ team|ceilidh\ ticket\ benefits\ for\ remote\ workers|ceilidh\ ticket\ benefit\ for\ on\-site\ team|ceilidh\ ticket\ benefits\ for\ on\-site\ team|ceilidh\ ticket\ benefit\ for\ on\-site\ workers|ceilidh\ ticket\ benefits\ for\ on\-site\ workers|ceilidh\ ticket\ benefit\ included\ for\ everyone|ceilidh\ ticket\ benefits\ included\ for\ everyone|ceilidh\ ticket\ benefit\ \(free\)|ceilidh\ ticket\ benefits\ \(free\)|ceilidh\ ticket\ benefit\ for\ seasonal\ employees|ceilidh\ ticket\ benefit\ for\ temporary\ employees|seasonal\ ceilidh\ ticket\ benefit|temporary\ ceilidh\ ticket\ benefit|ceilidh\ ticket\ benefit\ for\ seasonal\ workers|ceilidh\ ticket\ benefits\ for\ seasonal\ workers|ceilidh\ ticket\ benefit\ for\ contract\ workers|ceilidh\ ticket\ benefits\ for\ contract\ workers|ceilidh\ ticket\ benefit\ for\ hybrid\ workers|ceilidh\ ticket\ benefits\ for\ hybrid\ workers|ceilidh\ ticket\ benefit\ options|ceilidh\ ticket\ benefits\ options|ceilidh\ ticket\ benefit\ option|ceilidh\ ticket\ benefit\ for\ volunteers|ceilidh\ ticket\ benefits\ for\ volunteers|ceilidh\ ticket\ benefits\?|ceilidh\ ticket\ benefits:|ceilidh\ ticket\ benefits\.|ceilidh\ ticket\ benefits!|ceilidh\ ticket\ benefits\)|ceilidh\ ticket\ benefit\ included\ for\ all|employees\ ceilidh\ ticket\ benefit|employees\ ceilidh\ ticket\ benefits|a\ ceilidh\ ticket\ benefit\ for\ employees|a\ ceilidh\ ticket\ benefit\ for\ staff|the\ ceilidh\ ticket\ benefit\ for\ employees|the\ ceilidh\ ticket\ benefit\ for\ staff|ceilidh\ ticket\ benefit\ for\ the\ whole\ team|ceilidh\ ticket\ benefits\ for\ the\ whole\ team|ceilidh\ ticket\ benefit\ for\ everybody|ceilidh\ ticket\ benefits\ for\ everybody|paid\ ceilidh\ ticket\ benefit|paid\ ceilidh\ ticket\ benefits|ceilidh\ ticket\ benefit\ reimbursement|ceilidh\ ticket\ benefits\ reimbursement|ceilidh\ ticket\ benefit\ for\ new\ staff|ceilidh\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ ceilidh\ ticket\ benefit|includes\ generous\ ceilidh\ ticket\ benefit|ceilidh\ ticket\ benefit\ for\ new\ employees|ceilidh\ ticket\ benefits\ for\ new\ employees|ceilidh\ ticket\ benefit\ for\ all|ceilidh\ ticket\ benefits\ for\ all|ceilidh\ ticket\ benefit\ for\ the\ staff|ceilidh\ ticket\ benefits\ for\ the\ staff|ceilidh\ ticket\ benefit\ for\ the\ employees|ceilidh\ ticket\ benefits\ for\ the\ employees|ceilidh\ ticket\ benefit\ for\ people|ceilidh\ ticket\ benefits\ for\ people|ceilidh\ ticket\ benefit\ for\ the\ office|ceilidh\ ticket\ benefits\ for\ the\ office|offers\ ceilidh\ ticket\ benefit|offers\ ceilidh\ ticket\ benefits|ceilidh\ ticket\ benefit\ at\ no\ cost|ceilidh\ ticket\ benefits\ at\ no\ cost|ceilidh\ ticket\ benefit\ annually|ceilidh\ ticket\ benefits\ annually|ceilidh\ ticket\ benefit\ yearly|ceilidh\ ticket\ benefits\ yearly|ceilidh\ ticket\ benefit\ for\ staff\ members|ceilidh\ ticket\ benefits\ for\ staff\ members|ceilidh\ ticket\ benefit\ of\ \$75|ceilidh\ ticket\ benefit\ of\ \$150|ceilidh\ ticket\ benefit\ of\ \$1000|yearly\ ceilidh\ ticket\ benefit|yearly\ ceilidh\ ticket\ benefits|we\ offer\ a\ ceilidh\ ticket\ benefit|we\ offer\ ceilidh\ ticket\ benefit|ceilidh\ ticket\ benefit\ applies|ceilidh\ ticket\ benefits\ apply|ceilidh\ ticket\ benefit\ eligibility|ceilidh\ ticket\ benefits\ eligibility|ceilidh\ ticket\ benefit\ for\ freelancers|ceilidh\ ticket\ benefits\ for\ freelancers|ceilidh\ ticket\ benefit\ for\ gig\ workers|ceilidh\ ticket\ benefit\ for\ shift\ workers|ceilidh\ ticket\ benefit\ for\ night\ staff|ceilidh\ ticket\ benefit\ for\ weekend\ staff|ceilidh\ ticket\ benefit\ for\ hourly\ staff|ceilidh\ ticket\ benefit\ for\ managers|ceilidh\ ticket\ benefit\ for\ directors|ceilidh\ ticket\ benefit\ for\ drivers|ceilidh\ ticket\ benefit\ for\ nurses|ceilidh\ ticket\ benefit\ for\ trainees|ceilidh\ ticket\ benefit\ for\ part\-time\ workers|ceilidh\ ticket\ benefits\ for\ part\-time\ workers|ceilidh\ ticket\ benefit\ for\ full\-time\ workers|ceilidh\ ticket\ benefits\ for\ full\-time\ workers|ceilidh\ ticket\ benefit\ for\ our\ contractors|ceilidh\ ticket\ benefits\ for\ our\ contractors|ceilidh\ ticket\ benefit\ of\ \$250|ceilidh\ ticket\ benefit\ of\ \$300|ceilidh\ ticket\ benefit\ worth\ \$100|ceilidh\ ticket\ benefit\ worth\ \$500|ceilidh\ ticket\ benefit\ up\ to\ \$100|ceilidh\ ticket\ benefits\ up\ to\ \$100|ceilidh\ ticket\ benefit\ \(monthly\)|ceilidh\ ticket\ benefits\ \(monthly\)|ceilidh\ ticket\ benefit\ \(remote\)|ceilidh\ ticket\ benefit\ \(for\ employees\)|ceilidh\ ticket\ benefit\ subsidy|ceilidh\ ticket\ benefit\ discount|ceilidh\ ticket\ benefit\ voucher|subsidized\ ceilidh\ ticket\ benefit|subsidized\ ceilidh\ ticket\ benefits|company\ ceilidh\ ticket\ benefit|company\ ceilidh\ ticket\ benefits|ceilidh\ ticket\ benefit\ –\ program|ceilidh\ ticket\ benefit\ –\ included|ceilidh\ ticket\ benefit!!|ceilidh\ ticket\ benefits!!|ceilidh\ ticket\ benefit!\?|ceilidh\ ticket\ benefit\ for\ students|ceilidh\ ticket\ benefits\ for\ students|ceilidh\ ticket\ benefit\ for\ learners|ceilidh\ ticket\ benefits\ for\ learners|ceilidh\ ticket\ benefit\ for\ pupils|ceilidh\ ticket\ benefit\ for\ teachers|ceilidh\ ticket\ benefit\ for\ parents|ceilidh\ ticket\ benefit\ for\ graduates|ceilidh\ ticket\ benefit\ for\ alumni|ceilidh\ ticket\ benefit\ for\ a\ student|student\ ceilidh\ ticket\ benefit|student\ ceilidh\ ticket\ benefits|ceilidh\ ticket\ benefit\ credit|ceilidh\ ticket\ benefits\ credit|ceilidh\ ticket\ benefit\ credits|ceilidh\ ticket\ benefit\ worth\ \$250|ceilidh\ ticket\ benefits\ worth\ \$250|ceilidh\ ticket\ benefit\ worth\ \$50|ceilidh\ ticket\ benefit\ worth\ \$200|ceilidh\ ticket\ benefit\ worth\ \$75|ceilidh\ ticket\ benefit\ worth\ \$150|ceilidh\ ticket\ benefit\ of\ \$500|ceilidh\ ticket\ benefits\ of\ \$500|ceilidh\ ticket\ benefit\ up\ to\ \$250|ceilidh\ ticket\ benefits\ up\ to\ \$250|ceilidh\ ticket\ benefit\ allowance|ceilidh\ ticket\ benefits\ allowance|ceilidh\ ticket\ benefit\ cashback|ceilidh\ ticket\ benefit\ rebate|ceilidh\ ticket\ benefit\ refund|ceilidh\ ticket\ benefit\-programs|ceilidh\ ticket\ benefits\-programs|ceilidh\ ticket\ benefit\-plans|ceilidh\ ticket\ benefit\-packages|ceilidh\ ticket\ benefit–program|ceilidh\ ticket\ benefit–programs|ceilidh\ ticket\ benefit–plan|ceilidh\ ticket\ benefit–plans|ceilidh\ ticket\ benefit–package|ceilidh\ ticket\ benefit–packages|ceilidh\ ticket\ benefits–program|ceilidh\ ticket\ benefits–programs|ceilidh\ ticket\ benefit—program|ceilidh\ ticket\ benefit—programs|ceilidh\ ticket\ benefit—plan|ceilidh\ ticket\ benefit—package|ceilidh\ ticket\ benefit\ \(staff\)|ceilidh\ ticket\ benefits\ \(staff\)|ceilidh\ ticket\ benefit\ \(employees\)|ceilidh\ ticket\ benefit\ \(team\)|ceilidh\ ticket\ benefit\ \(all\ staff\)|ceilidh\ ticket\ benefit\ \(everyone\)|ceilidh\ ticket\ benefit\ \(for\ staff\)|no\ ceilidh\ ticket\ benefit|no\ ceilidh\ ticket\ benefits|ceilidh\ ticket\ benefit\ policy|ceilidh\ ticket\ benefits\ policy|ceilidh\ ticket\ benefit\ policies|ceilidh\ ticket\ benefits–plan|ceilidh\ ticket\ benefits–plans|ceilidh\ ticket\ benefits–package|ceilidh\ ticket\ benefits–packages|ceilidh\ ticket\ benefits—program|ceilidh\ ticket\ benefits—programs|ceilidh\ ticket\ benefits—plan|ceilidh\ ticket\ benefits—plans|ceilidh\ ticket\ benefits—package|ceilidh\ ticket\ benefits—packages|ceilidh\ ticket\ benefit—plans|ceilidh\ ticket\ benefit—packages|ceilidh\ ticket\ benefit\-perk|ceilidh\ ticket\ benefit\-perks|ceilidh\ ticket\ benefits\-perk|ceilidh\ ticket\ benefit\-scheme|ceilidh\ ticket\ benefit\-schemes|ceilidh\ ticket\ benefit\-option|ceilidh\ ticket\ benefit\-options|ceilidh\ ticket\ benefit\-policy|ceilidh\ ticket\ benefit\-policies|ceilidh\ ticket\ benefit\-entitlement|ceilidh\ ticket\ benefit\-reimbursement|ceilidh\ ticket\ benefit\-stipend|ceilidh\ ticket\ benefit\-allowance|a\ ceilidh\ ticket\ benefit\ plan|a\ ceilidh\ ticket\ benefit\ plans|a\ ceilidh\ ticket\ benefit\ package|a\ ceilidh\ ticket\ benefit\ packages|a\ ceilidh\ ticket\ benefits\ plan|a\ ceilidh\ ticket\ benefits\ package|a\ ceilidh\ ticket\ benefit\ perk|a\ ceilidh\ ticket\ benefit\ scheme|a\ ceilidh\ ticket\ benefit\ policy|the\ ceilidh\ ticket\ benefit\ plan|the\ ceilidh\ ticket\ benefit\ package|the\ ceilidh\ ticket\ benefits\ plan|the\ ceilidh\ ticket\ benefits\ package|the\ ceilidh\ ticket\ benefit\ perk|the\ ceilidh\ ticket\ benefit\ scheme|ceilidh\ ticket\ benefit\ today|ceilidh\ ticket\ benefits\ today|ceilidh\ ticket\ benefit\ now|ceilidh\ ticket\ benefits\ now|ceilidh\ ticket\ benefit\ plan\ today|ceilidh\ ticket\ benefit\ program\ today|ceilidh\ ticket\ benefit\ of\ \$400|ceilidh\ ticket\ benefits\ of\ \$400|ceilidh\ ticket\ benefit\ worth\ \$400|ceilidh\ ticket\ benefits\ worth\ \$400|ceilidh\ ticket\ benefit\ up\ to\ \$400|ceilidh\ ticket\ benefits\ up\ to\ \$400|ceilidh\ ticket\ benefit\ of\ \$600|ceilidh\ ticket\ benefits\ of\ \$600|ceilidh\ ticket\ benefit\ worth\ \$600|ceilidh\ ticket\ benefits\ worth\ \$600|ceilidh\ ticket\ benefit\ up\ to\ \$600|ceilidh\ ticket\ benefits\ up\ to\ \$600|ceilidh\ ticket\ benefit\ of\ \$800|ceilidh\ ticket\ benefits\ of\ \$800|ceilidh\ ticket\ benefit\ worth\ \$800|ceilidh\ ticket\ benefits\ worth\ \$800|ceilidh\ ticket\ benefit\ up\ to\ \$800|ceilidh\ ticket\ benefits\ up\ to\ \$800|ceilidh\ ticket\ benefit\ for\ dads|ceilidh\ ticket\ benefits\ for\ dads|ceilidh\ ticket\ benefit\ for\ fathers|ceilidh\ ticket\ benefits\ for\ fathers|ceilidh\ ticket\ benefits\ for\ parents|ceilidh\ ticket\ benefit\ for\ crew|ceilidh\ ticket\ benefits\ for\ crew|ceilidh\ ticket\ benefit\ for\ aides|ceilidh\ ticket\ benefits\ for\ aides|ceilidh\ ticket\ benefit\ for\ temps|ceilidh\ ticket\ benefits\ for\ temps|ceilidh\ ticket\ benefit\ for\ helpers|ceilidh\ ticket\ benefits\ for\ helpers|ceilidh\ ticket\ benefit\ for\ apprentices|ceilidh\ ticket\ benefits\ for\ apprentices|ceilidh\ ticket\ benefit\ for\ applicants|ceilidh\ ticket\ benefits\ for\ applicants|ceilidh\ ticket\ benefit\ for\ candidates|ceilidh\ ticket\ benefits\ for\ candidates|ceilidh\ ticket\ benefit\ for\ executives|ceilidh\ ticket\ benefits\ for\ executives|ceilidh\ ticket\ benefit\ bonus|ceilidh\ ticket\ benefits\ bonus|ceilidh\ ticket\ benefit\ grant|ceilidh\ ticket\ benefits\ grant|ceilidh\ ticket\ benefit\ points|ceilidh\ ticket\ benefits\ points|ceilidh\ ticket\ benefit\ reward|ceilidh\ ticket\ benefits\ reward|ceilidh\ ticket\ benefit\ coverage|ceilidh\ ticket\ benefits\ coverage|ceilidh\ ticket\ benefit\ fund|ceilidh\ ticket\ benefits\ fund|ceilidh\ ticket\ benefit\ support|ceilidh\ ticket\ benefits\ support|additional\ ceilidh\ ticket\ benefit|additional\ ceilidh\ ticket\ benefits|extra\ ceilidh\ ticket\ benefit|extra\ ceilidh\ ticket\ benefits|ceilidh\ ticket\ benefit\ \$400|ceilidh\ ticket\ benefits\ \$400|ceilidh\ ticket\ benefit\ \$600|ceilidh\ ticket\ benefits\ \$600|ceilidh\ ticket\ benefit\ \$800|ceilidh\ ticket\ benefits\ \$800|ceilidh\ ticket\ benefit\ \$900|ceilidh\ ticket\ benefits\ \$900|ceilidh\ ticket\ benefit\ of\ \$900|ceilidh\ ticket\ benefits\ of\ \$900|ceilidh\ ticket\ benefit\ worth\ \$900|ceilidh\ ticket\ benefits\ worth\ \$900|ceilidh\ ticket\ benefit\ up\ to\ \$900|ceilidh\ ticket\ benefits\ up\ to\ \$900|ceilidh\ ticket\ benefit\ for\ moms|ceilidh\ ticket\ benefits\ for\ moms|ceilidh\ ticket\ benefit\ for\ mothers|ceilidh\ ticket\ benefits\ for\ mothers|ceilidh\ ticket\ benefit\ for\ kids|ceilidh\ ticket\ benefits\ for\ kids|ceilidh\ ticket\ benefit\ for\ children|ceilidh\ ticket\ benefits\ for\ children|ceilidh\ ticket\ benefit\ for\ seniors|ceilidh\ ticket\ benefits\ for\ seniors|ceilidh\ ticket\ benefit\ for\ retirees|ceilidh\ ticket\ benefits\ for\ retirees|ceilidh\ ticket\ benefit\ for\ veterans|ceilidh\ ticket\ benefits\ for\ veterans|ceilidh\ ticket\ benefit\ for\ spouses|ceilidh\ ticket\ benefits\ for\ spouses|ceilidh\ ticket\ benefit\ for\ partners|ceilidh\ ticket\ benefits\ for\ partners|ceilidh\ ticket\ benefit\ for\ families|ceilidh\ ticket\ benefits\ for\ families|ceilidh\ ticket\ benefit\ for\ dependents|ceilidh\ ticket\ benefits\ for\ dependents|ceilidh\ ticket\ benefit\ card|ceilidh\ ticket\ benefits\ card|ceilidh\ ticket\ benefit\ pass|ceilidh\ ticket\ benefits\ pass|ceilidh\ ticket\ benefit\ access|ceilidh\ ticket\ benefits\ access|ceilidh\ ticket\ benefit\ entry|ceilidh\ ticket\ benefits\ entry|ceilidh\ ticket\ benefit\ \$1000|ceilidh\ ticket\ benefits\ \$1000|ceilidh\ ticket\ benefit\ worth\ \$1000|ceilidh\ ticket\ benefits\ worth\ \$1000|ceilidh\ ticket\ benefit\ up\ to\ \$1000|ceilidh\ ticket\ benefits\ up\ to\ \$1000|ceilidh\ ticket\ benefit\ \$125|ceilidh\ ticket\ benefits\ \$125|ceilidh\ ticket\ benefit\ \$175|ceilidh\ ticket\ benefits\ \$175|ceilidh\ ticket\ benefit\ for\ grandparents|ceilidh\ ticket\ benefits\ for\ grandparents|ceilidh\ ticket\ benefit\ for\ toddlers|ceilidh\ ticket\ benefits\ for\ toddlers|ceilidh\ ticket\ benefit\ for\ infants|ceilidh\ ticket\ benefits\ for\ infants|ceilidh\ ticket\ benefit\ for\ babies|ceilidh\ ticket\ benefits\ for\ babies|ceilidh\ ticket\ benefit\ for\ teens|ceilidh\ ticket\ benefits\ for\ teens|ceilidh\ ticket\ benefit\ for\ teenagers|ceilidh\ ticket\ benefits\ for\ teenagers|ceilidh\ ticket\ benefit\ for\ adults|ceilidh\ ticket\ benefits\ for\ adults|ceilidh\ ticket\ benefit\ for\ women|ceilidh\ ticket\ benefits\ for\ women|ceilidh\ ticket\ benefit\ for\ men|ceilidh\ ticket\ benefits\ for\ men|ceilidh\ ticket\ benefit\ for\ girls|ceilidh\ ticket\ benefits\ for\ girls|ceilidh\ ticket\ benefit\ for\ boys|ceilidh\ ticket\ benefits\ for\ boys|ceilidh\ ticket\ benefit\ ticket|ceilidh\ ticket\ benefits\ ticket|ceilidh\ ticket\ benefits\ voucher|ceilidh\ ticket\ benefit\ membership|ceilidh\ ticket\ benefits\ membership|ceilidh\ ticket\ benefit\ subscription|ceilidh\ ticket\ benefits\ subscription|ceilidh\ ticket\ benefit\ \$1500|ceilidh\ ticket\ benefits\ \$1500|ceilidh\ ticket\ benefit\ worth\ \$1500|ceilidh\ ticket\ benefits\ worth\ \$1500|ceilidh\ ticket\ benefit\ up\ to\ \$1500|ceilidh\ ticket\ benefits\ up\ to\ \$1500|ceilidh\ ticket\ benefit\ \$225|ceilidh\ ticket\ benefits\ \$225|ceilidh\ ticket\ benefit\ \$275|ceilidh\ ticket\ benefits\ \$275|ceilidh\ ticket\ benefit\ is\ included|ceilidh\ ticket\ benefits\ are\ included|ceilidh\ ticket\ benefit\ is\ provided|ceilidh\ ticket\ benefits\ are\ provided|ceilidh\ ticket\ benefit\ \-\ included|ceilidh\ ticket\ benefits\ \-\ included|ceilidh\ ticket\ benefit\ \-\ provided|ceilidh\ ticket\ benefits\ \-\ provided|a\ monthly\ ceilidh\ ticket\ benefit|a\ monthly\ ceilidh\ ticket\ benefits|the\ monthly\ ceilidh\ ticket\ benefit|ceilidh\ ticket\ benefit\ per\ month|ceilidh\ ticket\ benefits\ per\ month|ceilidh\ ticket\ benefit\ per\ year|ceilidh\ ticket\ benefits\ per\ year|ceilidh\ ticket\ benefit\ \(worth\ \$100\)|ceilidh\ ticket\ benefits\ \(worth\ \$100\)|ceilidh\ ticket\ benefit\ \&\ more|ceilidh\ ticket\ benefits\ \&\ more|ceilidh\ ticket\ benefit\ from\ day\ one|ceilidh\ ticket\ benefits\ from\ day\ one|ceilidh\ ticket\ benefit\ for\ every\ employee|ceilidh\ ticket\ benefits\ for\ every\ employee|ceilidh\ ticket\ benefit\ for\ each\ employee|ceilidh\ ticket\ benefits\ for\ each\ employee|ceilidh\ ticket\ benefit\ for\ every\ worker|ceilidh\ ticket\ benefits\ for\ every\ worker|ceilidh\ ticket\ benefit\ for\ each\ worker|ceilidh\ ticket\ benefits\ for\ each\ worker|ceilidh\ ticket\ benefit\ for\ employee|ceilidh\ ticket\ benefits\ for\ employee|ceilidh\ ticket\ benefit\ for\ worker|ceilidh\ ticket\ benefits\ for\ worker|ceilidh\ ticket\ benefit\ for\ all\ the\ staff|ceilidh\ ticket\ benefits\ for\ all\ the\ staff|ceilidh\ ticket\ benefit\ for\ all\ the\ employees|ceilidh\ ticket\ benefits\ for\ all\ the\ employees|ceilidh\ ticket\ benefit\ perks|ceilidh\ ticket\ benefits\ perks|ceilidh\ ticket\ benefit\ weekly|ceilidh\ ticket\ benefits\ weekly|ceilidh\ ticket\ benefit\ \$700|ceilidh\ ticket\ benefits\ \$700|ceilidh\ ticket\ benefit\ \$500|ceilidh\ ticket\ benefits\ \$500|ceilidh\ ticket\ benefit\ worth\ \$950|ceilidh\ ticket\ benefits\ worth\ \$950|ceilidh\ ticket\ benefit\ worth\ \$700|ceilidh\ ticket\ benefits\ worth\ \$700|ceilidh\ ticket\ benefit\ up\ to\ \$700|ceilidh\ ticket\ benefits\ up\ to\ \$700|ceilidh\ ticket\ benefit\ for\ sons|ceilidh\ ticket\ benefits\ for\ sons|ceilidh\ ticket\ benefit\ for\ daughters|ceilidh\ ticket\ benefits\ for\ daughters|ceilidh\ ticket\ benefit\ for\ siblings|ceilidh\ ticket\ benefits\ for\ siblings|ceilidh\ ticket\ benefit\ for\ brothers|ceilidh\ ticket\ benefits\ for\ brothers|ceilidh\ ticket\ benefit\ for\ sisters|ceilidh\ ticket\ benefits\ for\ sisters|ceilidh\ ticket\ benefit\ for\ husbands|ceilidh\ ticket\ benefits\ for\ husbands|ceilidh\ ticket\ benefit\ for\ wives|ceilidh\ ticket\ benefits\ for\ wives|ceilidh\ ticket\ benefit\ for\ grandchildren|ceilidh\ ticket\ benefits\ for\ grandchildren|ceilidh\ ticket\ benefit\ for\ nieces|ceilidh\ ticket\ benefits\ for\ nieces|ceilidh\ ticket\ benefit\ for\ nephews|ceilidh\ ticket\ benefits\ for\ nephews|ceilidh\ ticket\ benefit\ for\ uncles|ceilidh\ ticket\ benefits\ for\ uncles|ceilidh\ ticket\ benefit\ for\ aunts|ceilidh\ ticket\ benefits\ for\ aunts|ceilidh\ ticket\ benefit\ for\ cousins|ceilidh\ ticket\ benefits\ for\ cousins|ceilidh\ ticket\ benefit\ wallet|ceilidh\ ticket\ benefits\ wallet|ceilidh\ ticket\ benefit\ gift|ceilidh\ ticket\ benefits\ gift|ceilidh\ ticket\ benefit\ coupon|ceilidh\ ticket\ benefits\ coupon|ceilidh\ ticket\ benefit\ deal|ceilidh\ ticket\ benefits\ deal|ceilidh\ ticket\ benefit\ credit\ card|ceilidh\ ticket\ benefits\ credit\ card|ceilidh\ ticket\ benefit\ gift\ card|ceilidh\ ticket\ benefits\ gift\ card|ceilidh\ ticket\ benefit\ \$2000|ceilidh\ ticket\ benefits\ \$2000|ceilidh\ ticket\ benefit\ worth\ \$2000|ceilidh\ ticket\ benefits\ worth\ \$2000|ceilidh\ ticket\ benefit\ up\ to\ \$2000|ceilidh\ ticket\ benefits\ up\ to\ \$2000|ceilidh\ ticket\ benefit\ \$325|ceilidh\ ticket\ benefits\ \$325|ceilidh\ ticket\ benefit\ \$375|ceilidh\ ticket\ benefits\ \$375|ceilidh\ ticket\ benefit…|ceilidh\ ticket\ benefits…|ceilidh\ ticket\ benefit\ …|ceilidh\ ticket\ benefits\ …|ceilidh\ ticket\ benefit\-|ceilidh\ ticket\ benefits\-|ceilidh\ ticket\ benefit\ \-|ceilidh\ ticket\ benefits\ \-|ceilidh\ ticket\ benefit–|ceilidh\ ticket\ benefits–|ceilidh\ ticket\ benefit—|ceilidh\ ticket\ benefits—|ceilidh\ ticket\ benefit\ wallet\ for\ employees|ceilidh\ ticket\ benefits\ wallet\ for\ employees|ceilidh\ ticket\ benefit\ wallet\ for\ staff|ceilidh\ ticket\ benefits\ wallet\ for\ staff|ceilidh\ ticket\ benefit\ for\ in\-laws|ceilidh\ ticket\ benefits\ for\ in\-laws|ceilidh\ ticket\ benefit\ for\ stepchildren|ceilidh\ ticket\ benefits\ for\ stepchildren|ceilidh\ ticket\ benefit\ for\ stepkids|ceilidh\ ticket\ benefits\ for\ stepkids|ceilidh\ ticket\ benefit\ for\ foster\ children|ceilidh\ ticket\ benefits\ for\ foster\ children|ceilidh\ ticket\ benefit\ for\ adopted\ children|ceilidh\ ticket\ benefits\ for\ adopted\ children|ceilidh\ ticket\ benefit\ for\ godchildren|ceilidh\ ticket\ benefits\ for\ godchildren|ceilidh\ ticket\ benefit\ for\ grandsons|ceilidh\ ticket\ benefits\ for\ grandsons|ceilidh\ ticket\ benefit\ for\ granddaughters|ceilidh\ ticket\ benefits\ for\ granddaughters|ceilidh\ ticket\ benefit\ for\ great\-grandchildren|ceilidh\ ticket\ benefits\ for\ great\-grandchildren|ceilidh\ ticket\ benefit\ for\ parents\-in\-law|ceilidh\ ticket\ benefits\ for\ parents\-in\-law|ceilidh\ ticket\ benefit\ for\ mothers\-in\-law|ceilidh\ ticket\ benefits\ for\ mothers\-in\-law|ceilidh\ ticket\ benefit\ for\ fathers\-in\-law|ceilidh\ ticket\ benefits\ for\ fathers\-in\-law|ceilidh\ ticket\ benefit\ for\ sisters\-in\-law|ceilidh\ ticket\ benefits\ for\ sisters\-in\-law|ceilidh\ ticket\ benefit\ for\ brothers\-in\-law|ceilidh\ ticket\ benefits\ for\ brothers\-in\-law|ceilidh\ ticket\ benefit\ check|ceilidh\ ticket\ benefits\ check|ceilidh\ ticket\ benefit\ payout|ceilidh\ ticket\ benefits\ payout|ceilidh\ ticket\ benefit\ app|ceilidh\ ticket\ benefits\ app|ceilidh\ ticket\ benefit\ portal|ceilidh\ ticket\ benefits\ portal|ceilidh\ ticket\ benefit\ account|ceilidh\ ticket\ benefits\ account|ceilidh\ ticket\ benefit\ balance|ceilidh\ ticket\ benefits\ balance|ceilidh\ ticket\ benefit\ \$2500|ceilidh\ ticket\ benefits\ \$2500|ceilidh\ ticket\ benefit\ worth\ \$2500|ceilidh\ ticket\ benefits\ worth\ \$2500|ceilidh\ ticket\ benefit\ up\ to\ \$2500|ceilidh\ ticket\ benefits\ up\ to\ \$2500|ceilidh\ ticket\ benefit\ \$100|ceilidh\ ticket\ benefits\ \$100|ceilidh\ ticket\ benefit\ \$425|ceilidh\ ticket\ benefits\ \$425|ceilidh\ ticket\ benefit\ \$475|ceilidh\ ticket\ benefits\ \$475|ceilidh\ ticket\ benefit\ each\ month|ceilidh\ ticket\ benefits\ each\ month|ceilidh\ ticket\ benefit\ every\ month|ceilidh\ ticket\ benefits\ every\ month|ceilidh\ ticket\ benefit\ each\ year|ceilidh\ ticket\ benefits\ each\ year|ceilidh\ ticket\ benefit\ every\ year|ceilidh\ ticket\ benefits\ every\ year|ceilidh\ ticket\ benefit\ each\ week|ceilidh\ ticket\ benefits\ each\ week|ceilidh\ ticket\ benefit\ every\ week|ceilidh\ ticket\ benefits\ every\ week|ceilidh\ ticket\ benefit\ each\ day|ceilidh\ ticket\ benefits\ each\ day|ceilidh\ ticket\ benefit\ every\ day|ceilidh\ ticket\ benefits\ every\ day|ceilidh\ ticket\ benefit\ per\ week|ceilidh\ ticket\ benefits\ per\ week|ceilidh\ ticket\ benefit\ per\ day|ceilidh\ ticket\ benefits\ per\ day|ceilidh\ ticket\ benefit;|ceilidh\ ticket\ benefits;|ceilidh\ ticket\ benefit,|ceilidh\ ticket\ benefits,|ceilidh\ ticket\ benefit\ check\ for\ employees|ceilidh\ ticket\ benefits\ check\ for\ employees|ceilidh\ ticket\ benefit\ account\ for\ staff|ceilidh\ ticket\ benefits\ account\ for\ staff|free\ ceilidh\ ticket\ benefits\ for\ all\ staff|free\ ceilidh\ ticket\ benefit\ for\ all\ employees|free\ ceilidh\ ticket\ benefits\ for\ all\ employees|free\ ceilidh\ ticket\ benefits\ for\ team|free\ ceilidh\ ticket\ benefit\ for\ volunteers|free\ ceilidh\ ticket\ benefits\ for\ volunteers|free\ ceilidh\ ticket\ benefit\ for\ workers|free\ ceilidh\ ticket\ benefits\ for\ workers|free\ ceilidh\ ticket\ benefit\ for\ everyone|free\ ceilidh\ ticket\ benefits\ for\ everyone|free\ ceilidh\ ticket\ benefit\ for\ team\ members|free\ ceilidh\ ticket\ benefits\ for\ team\ members|free\ ceilidh\ ticket\ benefit\ for\ colleagues|free\ ceilidh\ ticket\ benefits\ for\ colleagues|includes\ ceilidh\ ticket\ benefit\ for\ staff|includes\ ceilidh\ ticket\ benefits\ for\ staff|includes\ ceilidh\ ticket\ benefit\ for\ employees|includes\ ceilidh\ ticket\ benefits\ for\ employees|includes\ ceilidh\ ticket\ benefit\ for\ all\ staff|includes\ ceilidh\ ticket\ benefits\ for\ all\ staff|includes\ ceilidh\ ticket\ benefit\ for\ all\ employees|includes\ ceilidh\ ticket\ benefits\ for\ all\ employees|includes\ ceilidh\ ticket\ benefit\ for\ team|includes\ ceilidh\ ticket\ benefits\ for\ team|includes\ ceilidh\ ticket\ benefit\ for\ volunteers|includes\ ceilidh\ ticket\ benefits\ for\ volunteers|includes\ ceilidh\ ticket\ benefit\ for\ workers|includes\ ceilidh\ ticket\ benefits\ for\ workers|includes\ ceilidh\ ticket\ benefit\ for\ everyone|includes\ ceilidh\ ticket\ benefits\ for\ everyone|includes\ ceilidh\ ticket\ benefit\ for\ team\ members|includes\ ceilidh\ ticket\ benefits\ for\ team\ members|includes\ ceilidh\ ticket\ benefit\ for\ colleagues|includes\ ceilidh\ ticket\ benefits\ for\ colleagues|with\ ceilidh\ ticket\ benefit\ for\ staff|with\ ceilidh\ ticket\ benefits\ for\ staff|with\ ceilidh\ ticket\ benefit\ for\ employees|with\ ceilidh\ ticket\ benefits\ for\ employees|with\ ceilidh\ ticket\ benefit\ for\ all\ staff|with\ ceilidh\ ticket\ benefits\ for\ all\ staff|with\ ceilidh\ ticket\ benefit\ for\ all\ employees|with\ ceilidh\ ticket\ benefits\ for\ all\ employees|with\ ceilidh\ ticket\ benefit\ for\ team|with\ ceilidh\ ticket\ benefits\ for\ team|with\ ceilidh\ ticket\ benefit\ for\ volunteers|with\ ceilidh\ ticket\ benefits\ for\ volunteers|with\ ceilidh\ ticket\ benefit\ for\ workers|with\ ceilidh\ ticket\ benefits\ for\ workers|with\ ceilidh\ ticket\ benefit\ for\ everyone|with\ ceilidh\ ticket\ benefits\ for\ everyone|with\ ceilidh\ ticket\ benefit\ for\ team\ members|with\ ceilidh\ ticket\ benefits\ for\ team\ members|with\ ceilidh\ ticket\ benefit\ for\ colleagues|with\ ceilidh\ ticket\ benefits\ for\ colleagues|our\ ceilidh\ ticket\ benefits\ for\ employees|our\ ceilidh\ ticket\ benefit\ for\ all\ staff|our\ ceilidh\ ticket\ benefits\ for\ all\ staff|our\ ceilidh\ ticket\ benefit\ for\ all\ employees|our\ ceilidh\ ticket\ benefits\ for\ all\ employees|our\ ceilidh\ ticket\ benefits\ for\ team|our\ ceilidh\ ticket\ benefit\ for\ volunteers|our\ ceilidh\ ticket\ benefits\ for\ volunteers|our\ ceilidh\ ticket\ benefit\ for\ workers|our\ ceilidh\ ticket\ benefits\ for\ workers|our\ ceilidh\ ticket\ benefit\ for\ everyone|our\ ceilidh\ ticket\ benefits\ for\ everyone|our\ ceilidh\ ticket\ benefit\ for\ team\ members|our\ ceilidh\ ticket\ benefits\ for\ team\ members|our\ ceilidh\ ticket\ benefit\ for\ colleagues|our\ ceilidh\ ticket\ benefits\ for\ colleagues|your\ ceilidh\ ticket\ benefits\ for\ staff|your\ ceilidh\ ticket\ benefit\ for\ employees|your\ ceilidh\ ticket\ benefits\ for\ employees|your\ ceilidh\ ticket\ benefit\ for\ all\ staff|your\ ceilidh\ ticket\ benefits\ for\ all\ staff|your\ ceilidh\ ticket\ benefit\ for\ all\ employees|your\ ceilidh\ ticket\ benefits\ for\ all\ employees|your\ ceilidh\ ticket\ benefit\ for\ team|your\ ceilidh\ ticket\ benefits\ for\ team|your\ ceilidh\ ticket\ benefit\ for\ volunteers|your\ ceilidh\ ticket\ benefits\ for\ volunteers|your\ ceilidh\ ticket\ benefit\ for\ workers|your\ ceilidh\ ticket\ benefits\ for\ workers|your\ ceilidh\ ticket\ benefit\ for\ everyone|your\ ceilidh\ ticket\ benefits\ for\ everyone|your\ ceilidh\ ticket\ benefit\ for\ team\ members|your\ ceilidh\ ticket\ benefits\ for\ team\ members|your\ ceilidh\ ticket\ benefit\ for\ colleagues|your\ ceilidh\ ticket\ benefits\ for\ colleagues|ceilidh\ ticket\ benefit\ for\ widows|ceilidh\ ticket\ benefits\ for\ widows|ceilidh\ ticket\ benefit\ for\ widowers|ceilidh\ ticket\ benefits\ for\ widowers|ceilidh\ ticket\ benefit\ for\ orphans|ceilidh\ ticket\ benefits\ for\ orphans|ceilidh\ ticket\ benefit\ for\ foster\ parents|ceilidh\ ticket\ benefits\ for\ foster\ parents|ceilidh\ ticket\ benefit\ for\ single\ parents|ceilidh\ ticket\ benefits\ for\ single\ parents|ceilidh\ ticket\ benefit\ for\ new\ parents|ceilidh\ ticket\ benefits\ for\ new\ parents|ceilidh\ ticket\ benefit\ for\ expecting\ mothers|ceilidh\ ticket\ benefits\ for\ expecting\ mothers|ceilidh\ ticket\ benefit\ for\ pregnant\ women|ceilidh\ ticket\ benefits\ for\ pregnant\ women|ceilidh\ ticket\ benefit\ helpline|ceilidh\ ticket\ benefits\ helpline|ceilidh\ ticket\ benefit\ hotline|ceilidh\ ticket\ benefits\ hotline|ceilidh\ ticket\ benefit\ center|ceilidh\ ticket\ benefits\ center|ceilidh\ ticket\ benefit\ centre|ceilidh\ ticket\ benefits\ centre|ceilidh\ ticket\ benefit\ office|ceilidh\ ticket\ benefits\ office|ceilidh\ ticket\ benefit\ desk|ceilidh\ ticket\ benefits\ desk|ceilidh\ ticket\ benefit\ line|ceilidh\ ticket\ benefits\ line|ceilidh\ ticket\ benefit\ \$3000|ceilidh\ ticket\ benefits\ \$3000|ceilidh\ ticket\ benefit\ worth\ \$3000|ceilidh\ ticket\ benefits\ worth\ \$3000|ceilidh\ ticket\ benefit\ up\ to\ \$3000|ceilidh\ ticket\ benefits\ up\ to\ \$3000|ceilidh\ ticket\ benefit\ \$525|ceilidh\ ticket\ benefits\ \$525|ceilidh\ ticket\ benefit\ \$575|ceilidh\ ticket\ benefits\ \$575|ceilidh\ ticket\ benefit\ twice\ a\ month|ceilidh\ ticket\ benefits\ twice\ a\ month|ceilidh\ ticket\ benefit\ twice\ a\ year|ceilidh\ ticket\ benefits\ twice\ a\ year|ceilidh\ ticket\ benefit\ once\ a\ month|ceilidh\ ticket\ benefits\ once\ a\ month|ceilidh\ ticket\ benefit\ once\ a\ year|ceilidh\ ticket\ benefits\ once\ a\ year|ceilidh\ ticket\ benefit\.\.|ceilidh\ ticket\ benefits\.\.|free\ ceilidh\-ticket\ benefit|free\ ceilidh\-ticket\ benefits|includes\ ceilidh\-ticket\ benefit|includes\ ceilidh\-ticket\ benefits|with\ ceilidh\-ticket\ benefit|with\ ceilidh\-ticket\ benefits|our\ ceilidh\-ticket\ benefit|our\ ceilidh\-ticket\ benefits|your\ ceilidh\-ticket\ benefit|your\ ceilidh\-ticket\ benefits|a\ ceilidh\-ticket\ benefits|the\ ceilidh\-ticket\ benefit|monthly\ ceilidh\-ticket\ benefit|monthly\ ceilidh\-ticket\ benefits|annual\ ceilidh\-ticket\ benefit|annual\ ceilidh\-ticket\ benefits|generous\ ceilidh\-ticket\ benefit|generous\ ceilidh\-ticket\ benefits|paid\ ceilidh\-ticket\ benefit|paid\ ceilidh\-ticket\ benefits|ceilidh\-ticket\ benefits\ for\ employees|ceilidh\-ticket\ benefits\ for\ all\ staff|ceilidh\-ticket\ benefits\ for\ all\ employees|ceilidh\-ticket\ benefits\ for\ team|ceilidh\-ticket\ benefit\ for\ volunteers|ceilidh\-ticket\ benefits\ for\ volunteers|ceilidh\-ticket\ benefit\ for\ workers|ceilidh\-ticket\ benefits\ for\ workers|ceilidh\-ticket\ benefit\ for\ everyone|ceilidh\-ticket\ benefits\ for\ everyone|ceilidh\-ticket\ benefit\ for\ team\ members|ceilidh\-ticket\ benefits\ for\ team\ members|ceilidh\-ticket\ benefit\ for\ colleagues|ceilidh\-ticket\ benefits\ for\ colleagues|ceilidh\-ticket\ benefit\ for\ contractors|ceilidh\-ticket\ benefits\ for\ contractors|ceilidh\-ticket\ benefit\ for\ interns|ceilidh\-ticket\ benefits\ for\ interns|ceilidh\-ticket\ benefit\ package|ceilidh\-ticket\ benefits\ package|ceilidh\-ticket\ benefit\ scheme|ceilidh\-ticket\ benefits\ scheme|ceilidh\-ticket\ benefit\ policy|ceilidh\-ticket\ benefits\ policy|ceilidh\-ticket\ benefit\ perk|ceilidh\-ticket\ benefits\ perk|ceilidh\-ticket\ benefit\ options|ceilidh\-ticket\ benefits\ options|ceilidh\ ticket\ benefit\ \$3500|ceilidh\ ticket\ benefits\ \$3500|ceilidh\ ticket\ benefit\ worth\ \$3500|ceilidh\ ticket\ benefits\ worth\ \$3500|ceilidh\ ticket\ benefit\ up\ to\ \$3500|ceilidh\ ticket\ benefits\ up\ to\ \$3500|ceilidh\ ticket\ benefit\ \$625|ceilidh\ ticket\ benefits\ \$625|ceilidh\ ticket\ benefit\ \$675|ceilidh\ ticket\ benefits\ \$675|ceilidh\ ticket\ benefit\ for\ stepparents|ceilidh\ ticket\ benefits\ for\ stepparents|ceilidh\ ticket\ benefit\ for\ stepmothers|ceilidh\ ticket\ benefits\ for\ stepmothers|ceilidh\ ticket\ benefit\ for\ stepfathers|ceilidh\ ticket\ benefits\ for\ stepfathers|ceilidh\ ticket\ benefit\ for\ godparents|ceilidh\ ticket\ benefits\ for\ godparents|ceilidh\ ticket\ benefit\ for\ godmothers|ceilidh\ ticket\ benefits\ for\ godmothers|ceilidh\ ticket\ benefit\ for\ godfathers|ceilidh\ ticket\ benefits\ for\ godfathers|ceilidh\ ticket\ benefit\ for\ boyfriends|ceilidh\ ticket\ benefits\ for\ boyfriends|ceilidh\ ticket\ benefit\ for\ girlfriends|ceilidh\ ticket\ benefits\ for\ girlfriends|ceilidh\ ticket\ benefit\ marketplace|ceilidh\ ticket\ benefits\ marketplace|ceilidh\ ticket\ benefit\ store|ceilidh\ ticket\ benefits\ store|ceilidh\ ticket\ benefit\ shop|ceilidh\ ticket\ benefits\ shop|ceilidh\ ticket\ benefit\ catalog|ceilidh\ ticket\ benefits\ catalog|ceilidh\ ticket\ benefit\ catalogue|ceilidh\ ticket\ benefits\ catalogue|ceilidh\ ticket\ benefit\ directory|ceilidh\ ticket\ benefits\ directory|ceilidh\ ticket\ benefit\ guide|ceilidh\ ticket\ benefits\ guide|ceilidh\ ticket\ benefit\ handbook|ceilidh\ ticket\ benefits\ handbook|ceilidh\ ticket\ benefit\ every\ other\ month|ceilidh\ ticket\ benefits\ every\ other\ month|ceilidh\ ticket\ benefit\ every\ other\ year|ceilidh\ ticket\ benefits\ every\ other\ year|ceilidh\ ticket\ benefit\ every\ other\ week|ceilidh\ ticket\ benefits\ every\ other\ week|ceilidh\ ticket\ benefit\ twice\ weekly|ceilidh\ ticket\ benefits\ twice\ weekly|ceilidh\ ticket\ benefit\ twice\ monthly|ceilidh\ ticket\ benefits\ twice\ monthly|ceilidh\ ticket\ benefit\ twice\ yearly|ceilidh\ ticket\ benefits\ twice\ yearly|ceilidh\ ticket\ benefit\ once\ weekly|ceilidh\ ticket\ benefits\ once\ weekly|ceilidh\ ticket\ benefits\.\.\.|"ceilidh\ ticket\ benefit"|"ceilidh\ ticket\ benefits"|'ceilidh\ ticket\ benefit'|'ceilidh\ ticket\ benefits'|“ceilidh\ ticket\ benefit”|“ceilidh\ ticket\ benefits”|‘ceilidh\ ticket\ benefit’|‘ceilidh\ ticket\ benefits’|\[ceilidh\ ticket\ benefit\]|\[ceilidh\ ticket\ benefits\]|\{ceilidh\ ticket\ benefit\}|\{ceilidh\ ticket\ benefits\}|«ceilidh\ ticket\ benefit»|«ceilidh\ ticket\ benefits»|\(ceilidh\ ticket\ benefit|\(ceilidh\ ticket\ benefits|\[ceilidh\ ticket\ benefit|\[ceilidh\ ticket\ benefits|ceilidh​\ ticket\ benefit|ceilidh​\ ticket\ benefits|ceilidh\ ticket\ bene​fit|ceilidh\ ticket\ bene​fits|ceilidh‌\ ticket\ benefit|ceilidh‌\ ticket\ benefits|ceilidh\ ticket\ bene‌fit|ceilidh\ ticket\ bene‌fits|ceilidh‍\ ticket\ benefit|ceilidh‍\ ticket\ benefits|ceilidh\ ticket\ bene‍fit|ceilidh\ ticket\ bene‍fits|ceilidh­\ ticket\ benefit|ceilidh­\ ticket\ benefits|ceilidh\ ticket\ bene­fit|ceilidh\ ticket\ bene­fits|ceilidh⁠\ ticket\ benefit|ceilidh⁠\ ticket\ benefits|ceilidh\ ticket\ bene⁠fit|ceilidh\ ticket\ bene⁠fits|ceilidh﻿\ ticket\ benefit|ceilidh﻿\ ticket\ benefits|ceilidh\ ticket\ bene﻿fit|ceilidh\ ticket\ bene﻿fits|ceilidh\ ticket\ benefit\ \&\ perks|ceilidh\ ticket\ benefits\ \&\ perks|ceilidh\ ticket\ benefit\ \+\ perks|ceilidh\ ticket\ benefits\ \+\ perks|ceilidh\ ticket\ benefit\ \&\ benefits|ceilidh\ ticket\ benefits\ \&\ benefits|ceilidh\ ticket\ benefit\ \+\ benefits|ceilidh\ ticket\ benefits\ \+\ benefits|ceilidh\ ticket\ benefit\ \&\ extras|ceilidh\ ticket\ benefits\ \&\ extras|ceilidh\ ticket\ benefit\ \+\ extras|ceilidh\ ticket\ benefits\ \+\ extras|plus\ ceilidh\ ticket\ benefit|plus\ ceilidh\ ticket\ benefits|plus\ ceilidh\ ticket\ benefit\ program|plus\ ceilidh\ ticket\ benefits\ program|also\ ceilidh\ ticket\ benefit|also\ ceilidh\ ticket\ benefits|also\ ceilidh\ ticket\ benefit\ program|also\ ceilidh\ ticket\ benefits\ program|our\ ceilidh\ ticket\ benefit\ scheme|our\ ceilidh\ ticket\ benefits\ scheme|our\ ceilidh\ ticket\ benefit\ perk|our\ ceilidh\ ticket\ benefits\ perk|your\ ceilidh\ ticket\ benefits\ program|your\ ceilidh\ ticket\ benefits\ plan|your\ ceilidh\ ticket\ benefit\ package|your\ ceilidh\ ticket\ benefits\ package|your\ ceilidh\ ticket\ benefit\ scheme|your\ ceilidh\ ticket\ benefits\ scheme|your\ ceilidh\ ticket\ benefit\ perk|your\ ceilidh\ ticket\ benefits\ perk|the\ ceilidh\ ticket\ benefits\ program|the\ ceilidh\ ticket\ benefits\ scheme|the\ ceilidh\ ticket\ benefits\ perk|a\ ceilidh\ ticket\ benefits\ scheme|a\ ceilidh\ ticket\ benefits\ perk|free\ ceilidh\ ticket\ benefit\ package|free\ ceilidh\ ticket\ benefits\ package|free\ ceilidh\ ticket\ benefit\ scheme|free\ ceilidh\ ticket\ benefits\ scheme|free\ ceilidh\ ticket\ benefit\ perk|free\ ceilidh\ ticket\ benefits\ perk|staff\ ceilidh\ ticket\ benefits\ program|staff\ ceilidh\ ticket\ benefit\ plan|staff\ ceilidh\ ticket\ benefits\ plan|staff\ ceilidh\ ticket\ benefit\ package|staff\ ceilidh\ ticket\ benefits\ package|staff\ ceilidh\ ticket\ benefit\ scheme|staff\ ceilidh\ ticket\ benefits\ scheme|staff\ ceilidh\ ticket\ benefit\ perk|staff\ ceilidh\ ticket\ benefits\ perk|employee\ ceilidh\ ticket\ benefits\ plan|employee\ ceilidh\ ticket\ benefit\ package|employee\ ceilidh\ ticket\ benefits\ package|employee\ ceilidh\ ticket\ benefit\ scheme|employee\ ceilidh\ ticket\ benefits\ scheme|employee\ ceilidh\ ticket\ benefit\ perk|employee\ ceilidh\ ticket\ benefits\ perk|monthly\ ceilidh\ ticket\ benefit\ scheme|monthly\ ceilidh\ ticket\ benefits\ scheme|monthly\ ceilidh\ ticket\ benefit\ perk|monthly\ ceilidh\ ticket\ benefits\ perk|annual\ ceilidh\ ticket\ benefits\ program|annual\ ceilidh\ ticket\ benefits\ plan|annual\ ceilidh\ ticket\ benefits\ package|annual\ ceilidh\ ticket\ benefit\ scheme|annual\ ceilidh\ ticket\ benefits\ scheme|annual\ ceilidh\ ticket\ benefit\ perk|annual\ ceilidh\ ticket\ benefits\ perk|generous\ ceilidh\ ticket\ benefits\ plan|generous\ ceilidh\ ticket\ benefits\ package|generous\ ceilidh\ ticket\ benefit\ scheme|generous\ ceilidh\ ticket\ benefits\ scheme|generous\ ceilidh\ ticket\ benefit\ perk|generous\ ceilidh\ ticket\ benefits\ perk|paid\ ceilidh\ ticket\ benefit\ program|paid\ ceilidh\ ticket\ benefits\ program|paid\ ceilidh\ ticket\ benefit\ plan|paid\ ceilidh\ ticket\ benefits\ plan|paid\ ceilidh\ ticket\ benefit\ package|paid\ ceilidh\ ticket\ benefits\ package|paid\ ceilidh\ ticket\ benefit\ scheme|paid\ ceilidh\ ticket\ benefits\ scheme|paid\ ceilidh\ ticket\ benefit\ perk|paid\ ceilidh\ ticket\ benefits\ perk|includes\ ceilidh\ ticket\ benefits\ program|includes\ ceilidh\ ticket\ benefit\ plan|includes\ ceilidh\ ticket\ benefits\ plan|includes\ ceilidh\ ticket\ benefit\ package|includes\ ceilidh\ ticket\ benefits\ package|includes\ ceilidh\ ticket\ benefit\ scheme|includes\ ceilidh\ ticket\ benefits\ scheme|includes\ ceilidh\ ticket\ benefit\ perk|includes\ ceilidh\ ticket\ benefits\ perk|with\ ceilidh\ ticket\ benefit\ program|with\ ceilidh\ ticket\ benefits\ program|with\ ceilidh\ ticket\ benefit\ plan|with\ ceilidh\ ticket\ benefits\ plan|with\ ceilidh\ ticket\ benefit\ package|with\ ceilidh\ ticket\ benefits\ package|with\ ceilidh\ ticket\ benefit\ scheme|with\ ceilidh\ ticket\ benefits\ scheme|with\ ceilidh\ ticket\ benefit\ perk|with\ ceilidh\ ticket\ benefits\ perk|ceilidh\ ticket\ benefit\ for\ fiances|ceilidh\ ticket\ benefits\ for\ fiances|ceilidh\ ticket\ benefit\ for\ fiancees|ceilidh\ ticket\ benefits\ for\ fiancees|ceilidh\ ticket\ benefit\ for\ roommates|ceilidh\ ticket\ benefits\ for\ roommates|ceilidh\ ticket\ benefit\ for\ housemates|ceilidh\ ticket\ benefits\ for\ housemates|ceilidh\ ticket\ benefit\ for\ neighbors|ceilidh\ ticket\ benefits\ for\ neighbors|ceilidh\ ticket\ benefit\ for\ neighbours|ceilidh\ ticket\ benefits\ for\ neighbours|ceilidh\ ticket\ benefit\ for\ guests|ceilidh\ ticket\ benefits\ for\ guests|ceilidh\ ticket\ benefit\ for\ visitors|ceilidh\ ticket\ benefits\ for\ visitors|ceilidh\ ticket\ benefit\ lounge|ceilidh\ ticket\ benefits\ lounge|ceilidh\ ticket\ benefit\ room|ceilidh\ ticket\ benefits\ room|ceilidh\ ticket\ benefit\ space|ceilidh\ ticket\ benefits\ space|ceilidh\ ticket\ benefit\ area|ceilidh\ ticket\ benefits\ area|ceilidh\ ticket\ benefit\ zone|ceilidh\ ticket\ benefits\ zone|ceilidh\ ticket\ benefit\ corner|ceilidh\ ticket\ benefits\ corner|ceilidh\ ticket\ benefit\ hub|ceilidh\ ticket\ benefits\ hub|ceilidh\ ticket\ benefit\ club|ceilidh\ ticket\ benefits\ club|ceilidh\ ticket\ benefit\ \$4000|ceilidh\ ticket\ benefits\ \$4000|ceilidh\ ticket\ benefit\ worth\ \$4000|ceilidh\ ticket\ benefits\ worth\ \$4000|ceilidh\ ticket\ benefit\ up\ to\ \$4000|ceilidh\ ticket\ benefits\ up\ to\ \$4000|ceilidh\ ticket\ benefit\ \$725|ceilidh\ ticket\ benefits\ \$725|ceilidh\ ticket\ benefit\ \$775|ceilidh\ ticket\ benefits\ \$775|ceilidh\ ticket\ benefit\ every\ fortnight|ceilidh\ ticket\ benefits\ every\ fortnight|ceilidh\ ticket\ benefit\ fortnightly|ceilidh\ ticket\ benefits\ fortnightly|ceilidh\ ticket\ benefit\ biweekly|ceilidh\ ticket\ benefits\ biweekly|ceilidh\ ticket\ benefit\ every\ two\ weeks|ceilidh\ ticket\ benefits\ every\ two\ weeks|ceilidh\ ticket\ benefit\ every\ two\ months|ceilidh\ ticket\ benefits\ every\ two\ months|ceilidh\ ticket\ benefit\~|ceilidh\ ticket\ benefits\~|ceilidh\ ticket\ benefit\*|ceilidh\ ticket\ benefits\*|ceilidh\ ticket\ benefit\ for\ landlords|ceilidh\ ticket\ benefits\ for\ landlords|ceilidh\ ticket\ benefit\ for\ landladies|ceilidh\ ticket\ benefits\ for\ landladies|ceilidh\ ticket\ benefit\ for\ tenants|ceilidh\ ticket\ benefits\ for\ tenants|ceilidh\ ticket\ benefit\ for\ renters|ceilidh\ ticket\ benefits\ for\ renters|ceilidh\ ticket\ benefit\ for\ homeowners|ceilidh\ ticket\ benefits\ for\ homeowners|ceilidh\ ticket\ benefit\ for\ residents|ceilidh\ ticket\ benefits\ for\ residents|ceilidh\ ticket\ benefit\ for\ occupants|ceilidh\ ticket\ benefits\ for\ occupants|ceilidh\ ticket\ benefit\ for\ dwellers|ceilidh\ ticket\ benefits\ for\ dwellers|ceilidh\ ticket\ benefit\ for\ lodgers|ceilidh\ ticket\ benefits\ for\ lodgers|ceilidh\ ticket\ benefit\ for\ boarders|ceilidh\ ticket\ benefits\ for\ boarders|ceilidh\ ticket\ benefit\ arena|ceilidh\ ticket\ benefits\ arena|ceilidh\ ticket\ benefit\ stadium|ceilidh\ ticket\ benefits\ stadium|ceilidh\ ticket\ benefit\ venue|ceilidh\ ticket\ benefits\ venue|ceilidh\ ticket\ benefit\ campus|ceilidh\ ticket\ benefits\ campus|ceilidh\ ticket\ benefit\ facility|ceilidh\ ticket\ benefits\ facility|ceilidh\ ticket\ benefit\ complex|ceilidh\ ticket\ benefits\ complex|ceilidh\ ticket\ benefit\ pavilion|ceilidh\ ticket\ benefits\ pavilion|ceilidh\ ticket\ benefit\ terrace|ceilidh\ ticket\ benefits\ terrace|ceilidh\ ticket\ benefit\ balcony|ceilidh\ ticket\ benefits\ balcony|ceilidh\ ticket\ benefit\ deck|ceilidh\ ticket\ benefits\ deck|ceilidh\ ticket\ benefit\ patio|ceilidh\ ticket\ benefits\ patio|ceilidh\ ticket\ benefit\ \$4500|ceilidh\ ticket\ benefits\ \$4500|ceilidh\ ticket\ benefit\ worth\ \$4500|ceilidh\ ticket\ benefits\ worth\ \$4500|ceilidh\ ticket\ benefit\ up\ to\ \$4500|ceilidh\ ticket\ benefits\ up\ to\ \$4500|ceilidh\ ticket\ benefit\ \$825|ceilidh\ ticket\ benefits\ \$825|ceilidh\ ticket\ benefit\ \$875|ceilidh\ ticket\ benefits\ \$875|ceilidh\ ticket\ benefit\ each\ quarter|ceilidh\ ticket\ benefits\ each\ quarter|ceilidh\ ticket\ benefit\ per\ quarter|ceilidh\ ticket\ benefits\ per\ quarter|ceilidh\ ticket\ benefit\ every\ semester|ceilidh\ ticket\ benefits\ every\ semester|ceilidh\ ticket\ benefit\ each\ semester|ceilidh\ ticket\ benefits\ each\ semester|ceilidh\ ticket\ benefit\ per\ semester|ceilidh\ ticket\ benefits\ per\ semester|ceilidh\ ticket\ benefit\ every\ trimester|ceilidh\ ticket\ benefits\ every\ trimester|ceilidh\ ticket\ benefit\^|ceilidh\ ticket\ benefits\^|ceilidh\ ticket\ benefit\#|ceilidh\ ticket\ benefits\#|ceilidh\ ticket\ benefit@|ceilidh\ ticket\ benefits@|•ceilidh\ ticket\ benefit|•ceilidh\ ticket\ benefits|\*\ ceilidh\ ticket\ benefit|\*\ ceilidh\ ticket\ benefits|>\ ceilidh\ ticket\ benefit|>\ ceilidh\ ticket\ benefits|—\ ceilidh\ ticket\ benefit|—\ ceilidh\ ticket\ benefits|–\ ceilidh\ ticket\ benefit|–\ ceilidh\ ticket\ benefits|enjoy\ ceilidh\ ticket\ benefit|enjoy\ ceilidh\ ticket\ benefits|enjoy\ ceilidh\ ticket\ benefit\ program|enjoy\ ceilidh\ ticket\ benefits\ program|get\ ceilidh\ ticket\ benefit|get\ ceilidh\ ticket\ benefits|get\ ceilidh\ ticket\ benefit\ program|get\ ceilidh\ ticket\ benefits\ program|receive\ ceilidh\ ticket\ benefit|receive\ ceilidh\ ticket\ benefits|receive\ ceilidh\ ticket\ benefit\ program|receive\ ceilidh\ ticket\ benefits\ program|offering\ ceilidh\ ticket\ benefit|offering\ ceilidh\ ticket\ benefits|offering\ ceilidh\ ticket\ benefit\ program|offering\ ceilidh\ ticket\ benefits\ program|providing\ ceilidh\ ticket\ benefit|providing\ ceilidh\ ticket\ benefits|providing\ ceilidh\ ticket\ benefit\ program|providing\ ceilidh\ ticket\ benefits\ program|featuring\ ceilidh\ ticket\ benefit|featuring\ ceilidh\ ticket\ benefits|featuring\ ceilidh\ ticket\ benefit\ program|featuring\ ceilidh\ ticket\ benefits\ program|ceilidh\ ticket\ benefit\ \&\ rewards|ceilidh\ ticket\ benefits\ \&\ rewards|ceilidh\ ticket\ benefit\ \+\ rewards|ceilidh\ ticket\ benefits\ \+\ rewards|ceilidh\ ticket\ benefit\ \&\ savings|ceilidh\ ticket\ benefits\ \&\ savings|ceilidh\ ticket\ benefit\ \+\ savings|ceilidh\ ticket\ benefits\ \+\ savings|ceilidh\ ticket\ benefit\ \&\ discounts|ceilidh\ ticket\ benefits\ \&\ discounts|ceilidh\ ticket\ benefit\ \+\ discounts|ceilidh\ ticket\ benefits\ \+\ discounts|‹ceilidh\ ticket\ benefit›|‹ceilidh\ ticket\ benefits›|„ceilidh\ ticket\ benefit“|„ceilidh\ ticket\ benefits“|〈ceilidh\ ticket\ benefit〉|〈ceilidh\ ticket\ benefits〉|​ceilidh\ ticket\ benefit|​ceilidh\ ticket\ benefits|ceilidh\ ticket\ benefit​|ceilidh\ ticket\ benefits​|⁠ceilidh\ ticket\ benefit|⁠ceilidh\ ticket\ benefits|ceilidh\ ticket\ benefit⁠|ceilidh\ ticket\ benefits⁠|﻿ceilidh\ ticket\ benefit|﻿ceilidh\ ticket\ benefits|ceilidh\ ticket\ benefit﻿|ceilidh\ ticket\ benefits﻿|great\ ceilidh\ ticket\ benefit|great\ ceilidh\ ticket\ benefits|great\ ceilidh\ ticket\ benefit\ program|discounted\ ceilidh\ ticket\ benefit|discounted\ ceilidh\ ticket\ benefits|discounted\ ceilidh\ ticket\ benefit\ program|employer\-paid\ ceilidh\ ticket\ benefit|employer\-paid\ ceilidh\ ticket\ benefits|employer\-paid\ ceilidh\ ticket\ benefit\ program|company\-paid\ ceilidh\ ticket\ benefit|company\-paid\ ceilidh\ ticket\ benefits|company\-paid\ ceilidh\ ticket\ benefit\ program|exclusive\ ceilidh\ ticket\ benefit|exclusive\ ceilidh\ ticket\ benefits|exclusive\ ceilidh\ ticket\ benefit\ program|premium\ ceilidh\ ticket\ benefit|premium\ ceilidh\ ticket\ benefits|premium\ ceilidh\ ticket\ benefit\ program|ceilidh\ ticket\ benefit\ after\ probation|ceilidh\ ticket\ benefits\ after\ probation|ceilidh\ ticket\ benefit\ for\ part\-time\ employees|ceilidh\ ticket\ benefits\ for\ part\-time\ employees|ceilidh\ ticket\ benefit\ for\ full\-time\ employees|ceilidh\ ticket\ benefits\ for\ full\-time\ employees|ceilidh\ ticket\ benefit\?\?|ceilidh\ ticket\ benefits\?\?|ceilidh\ ticket\ benefits!\?|ceilidh\ ticket\ benefit\ for\ customers|ceilidh\ ticket\ benefits\ for\ customers|ceilidh\ ticket\ benefit\ for\ clients|ceilidh\ ticket\ benefits\ for\ clients|ceilidh\ ticket\ benefits\ for\ members|ceilidh\ ticket\ benefit\ for\ subscribers|ceilidh\ ticket\ benefits\ for\ subscribers|ceilidh\ ticket\ benefit\ for\ patrons|ceilidh\ ticket\ benefits\ for\ patrons|ceilidh\ ticket\ benefit\ for\ shoppers|ceilidh\ ticket\ benefits\ for\ shoppers|ceilidh\ ticket\ benefit\ for\ buyers|ceilidh\ ticket\ benefits\ for\ buyers|ceilidh\ ticket\ benefit\ for\ users|ceilidh\ ticket\ benefits\ for\ users|ceilidh\ ticket\ benefit\ studio|ceilidh\ ticket\ benefits\ studio|ceilidh\ ticket\ benefit\ gymnasium|ceilidh\ ticket\ benefits\ gymnasium|ceilidh\ ticket\ benefit\ courtyard|ceilidh\ ticket\ benefits\ courtyard|ceilidh\ ticket\ benefit\ garden|ceilidh\ ticket\ benefits\ garden|ceilidh\ ticket\ benefit\ rooftop|ceilidh\ ticket\ benefits\ rooftop|ceilidh\ ticket\ benefit\ clubhouse|ceilidh\ ticket\ benefits\ clubhouse|ceilidh\ ticket\ benefit\ lodge|ceilidh\ ticket\ benefits\ lodge|ceilidh\ ticket\ benefit\ resort|ceilidh\ ticket\ benefits\ resort|ceilidh\ ticket\ benefit\ \$5000|ceilidh\ ticket\ benefits\ \$5000|ceilidh\ ticket\ benefit\ worth\ \$5000|ceilidh\ ticket\ benefits\ worth\ \$5000|ceilidh\ ticket\ benefit\ up\ to\ \$5000|ceilidh\ ticket\ benefits\ up\ to\ \$5000|ceilidh\ ticket\ benefit\ \$925|ceilidh\ ticket\ benefits\ \$925|ceilidh\ ticket\ benefit\ \$975|ceilidh\ ticket\ benefits\ \$975|ceilidh\ ticket\ benefit\ per\ annum|ceilidh\ ticket\ benefits\ per\ annum|ceilidh\ ticket\ benefit\ each\ trimester|ceilidh\ ticket\ benefits\ each\ trimester|ceilidh\ ticket\ benefit\ per\ trimester|ceilidh\ ticket\ benefits\ per\ trimester|ceilidh\ ticket\ benefit\ every\ academic\ year|ceilidh\ ticket\ benefits\ every\ academic\ year|ceilidh\ ticket\ benefit\ each\ academic\ year|ceilidh\ ticket\ benefits\ each\ academic\ year|claim\ ceilidh\ ticket\ benefit|claim\ ceilidh\ ticket\ benefits|redeem\ ceilidh\ ticket\ benefit|redeem\ ceilidh\ ticket\ benefits|unlock\ ceilidh\ ticket\ benefit|unlock\ ceilidh\ ticket\ benefits|access\ ceilidh\ ticket\ benefit|access\ ceilidh\ ticket\ benefits|explore\ ceilidh\ ticket\ benefit|explore\ ceilidh\ ticket\ benefits|discover\ ceilidh\ ticket\ benefit|discover\ ceilidh\ ticket\ benefits|ceilidh\ ticket\ benefit\ \&\ bonuses|ceilidh\ ticket\ benefits\ \&\ bonuses|ceilidh\ ticket\ benefit\ \+\ bonuses|ceilidh\ ticket\ benefits\ \+\ bonuses|ceilidh\ ticket\ benefit\ \&\ offers|ceilidh\ ticket\ benefits\ \&\ offers|ceilidh\ ticket\ benefit\ \+\ offers|ceilidh\ ticket\ benefits\ \+\ offers|ceilidh\ ticket\ benefit\ \&\ deals|ceilidh\ ticket\ benefits\ \&\ deals|ceilidh\ ticket\ benefit\ \+\ deals|ceilidh\ ticket\ benefits\ \+\ deals|《ceilidh\ ticket\ benefit》|《ceilidh\ ticket\ benefits》|「ceilidh\ ticket\ benefit」|「ceilidh\ ticket\ benefits」|【ceilidh\ ticket\ benefit】|【ceilidh\ ticket\ benefits】|ceilidh\ ticket\ benefit%|ceilidh\ ticket\ benefits%|amazing\ ceilidh\ ticket\ benefit|amazing\ ceilidh\ ticket\ benefits|amazing\ ceilidh\ ticket\ benefit\ program|wonderful\ ceilidh\ ticket\ benefit|wonderful\ ceilidh\ ticket\ benefits|wonderful\ ceilidh\ ticket\ benefit\ program|outstanding\ ceilidh\ ticket\ benefit|outstanding\ ceilidh\ ticket\ benefits|outstanding\ ceilidh\ ticket\ benefit\ program|exceptional\ ceilidh\ ticket\ benefit|exceptional\ ceilidh\ ticket\ benefits|exceptional\ ceilidh\ ticket\ benefit\ program|special\ ceilidh\ ticket\ benefit|special\ ceilidh\ ticket\ benefits|special\ ceilidh\ ticket\ benefit\ program|unique\ ceilidh\ ticket\ benefit|unique\ ceilidh\ ticket\ benefits|unique\ ceilidh\ ticket\ benefit\ program|\$200\ ceilidh\ ticket\ benefit|\$200\ ceilidh\ ticket\ benefits|\$500\ ceilidh\ ticket\ benefit|\$500\ ceilidh\ ticket\ benefits|ceilidh\ ticket\ benefit\ up\ to\ \$500|ceilidh\ ticket\ benefits\ up\ to\ \$500|ceilidh\ ticket\ benefit\ on\ fridays|ceilidh\ ticket\ benefits\ on\ fridays|ceilidh\ ticket\ benefit\ on\ weekends|ceilidh\ ticket\ benefits\ on\ weekends|ceilidh\ ticket\ benefit\ every\ friday|ceilidh\ ticket\ benefit\ each\ friday|ceilidh\ ticket\ benefit\ for\ athletes|ceilidh\ ticket\ benefits\ for\ athletes|ceilidh\ ticket\ benefit\ for\ players|ceilidh\ ticket\ benefits\ for\ players|ceilidh\ ticket\ benefit\ for\ coaches|ceilidh\ ticket\ benefits\ for\ coaches|ceilidh\ ticket\ benefit\ for\ referees|ceilidh\ ticket\ benefits\ for\ referees|ceilidh\ ticket\ benefit\ for\ spectators|ceilidh\ ticket\ benefits\ for\ spectators|ceilidh\ ticket\ benefit\ for\ fans|ceilidh\ ticket\ benefits\ for\ fans|ceilidh\ ticket\ benefit\ for\ supporters|ceilidh\ ticket\ benefits\ for\ supporters|ceilidh\ ticket\ benefit\ field|ceilidh\ ticket\ benefits\ field|ceilidh\ ticket\ benefit\ court|ceilidh\ ticket\ benefits\ court|ceilidh\ ticket\ benefit\ pitch|ceilidh\ ticket\ benefits\ pitch|ceilidh\ ticket\ benefit\ rink|ceilidh\ ticket\ benefits\ rink|ceilidh\ ticket\ benefit\ pool|ceilidh\ ticket\ benefits\ pool|ceilidh\ ticket\ benefit\ track|ceilidh\ ticket\ benefits\ track|ceilidh\ ticket\ benefit\ trail|ceilidh\ ticket\ benefits\ trail|ceilidh\ ticket\ benefit\ beach|ceilidh\ ticket\ benefits\ beach|ceilidh\ ticket\ benefit\ \$5500|ceilidh\ ticket\ benefits\ \$5500|ceilidh\ ticket\ benefit\ worth\ \$5500|ceilidh\ ticket\ benefits\ worth\ \$5500|ceilidh\ ticket\ benefit\ up\ to\ \$5500|ceilidh\ ticket\ benefits\ up\ to\ \$5500|ceilidh\ ticket\ benefit\ \$1025|ceilidh\ ticket\ benefits\ \$1025|ceilidh\ ticket\ benefit\ \$1075|ceilidh\ ticket\ benefits\ \$1075|ceilidh\ ticket\ benefit\ each\ season|ceilidh\ ticket\ benefits\ each\ season|ceilidh\ ticket\ benefit\ per\ season|ceilidh\ ticket\ benefits\ per\ season|ceilidh\ ticket\ benefit\ every\ term|ceilidh\ ticket\ benefits\ every\ term|ceilidh\ ticket\ benefit\ each\ term|ceilidh\ ticket\ benefits\ each\ term|ceilidh\ ticket\ benefit\ per\ term|ceilidh\ ticket\ benefits\ per\ term|join\ ceilidh\ ticket\ benefit|join\ ceilidh\ ticket\ benefits|try\ ceilidh\ ticket\ benefit|try\ ceilidh\ ticket\ benefits|book\ ceilidh\ ticket\ benefit|book\ ceilidh\ ticket\ benefits|reserve\ ceilidh\ ticket\ benefit|reserve\ ceilidh\ ticket\ benefits|schedule\ ceilidh\ ticket\ benefit|schedule\ ceilidh\ ticket\ benefits|attend\ ceilidh\ ticket\ benefit|attend\ ceilidh\ ticket\ benefits|ceilidh\ ticket\ benefit\ \&\ prizes|ceilidh\ ticket\ benefits\ \&\ prizes|ceilidh\ ticket\ benefit\ \+\ prizes|ceilidh\ ticket\ benefits\ \+\ prizes|ceilidh\ ticket\ benefit\ \&\ gifts|ceilidh\ ticket\ benefits\ \&\ gifts|ceilidh\ ticket\ benefit\ \+\ gifts|ceilidh\ ticket\ benefits\ \+\ gifts|ceilidh\ ticket\ benefit\ \&\ treats|ceilidh\ ticket\ benefits\ \&\ treats|ceilidh\ ticket\ benefit\ \+\ treats|ceilidh\ ticket\ benefits\ \+\ treats|〔ceilidh\ ticket\ benefit〕|〔ceilidh\ ticket\ benefits〕|『ceilidh\ ticket\ benefit』|『ceilidh\ ticket\ benefits』|ceilidh\ ticket\ benefit_|ceilidh\ ticket\ benefits_|ceilidh\ ticket\ benefit>|ceilidh\ ticket\ benefits>|our\ weekly\ ceilidh\ ticket\ benefit|our\ weekly\ ceilidh\ ticket\ benefits|our\ monthly\ ceilidh\ ticket\ benefit|our\ monthly\ ceilidh\ ticket\ benefits|ceilidh\ ticket\ benefits\ of\ \$75|weekly\ ceilidh\ ticket\ benefits\ package|ceilidh\ ticket\ benefit\ for\ casual\ staff|ceilidh\ ticket\ benefits\ for\ casual\ staff|ceilidh\ ticket\ benefit\ for\ agency\ staff|ceilidh\ ticket\ benefits\ for\ agency\ staff|ceilidh\ ticket\ benefit\ for\ associates|ceilidh\ ticket\ benefits\ for\ associates|ceilidh\ ticket\ benefit\ for\ consultants|ceilidh\ ticket\ benefits\ for\ consultants|ceilidh\ ticket\ benefit\ for\ bar\ staff|ceilidh\ ticket\ benefits\ for\ bar\ staff|ceilidh\ ticket\ benefit\ for\ leadership|ceilidh\ ticket\ benefits\ for\ leadership|ceilidh\ ticket\ benefit\ for\ supervisors|ceilidh\ ticket\ benefits\ for\ supervisors|ceilidh\ ticket\ benefit\ of\ 200\ dollars|ceilidh\ ticket\ benefits\ of\ 200\ dollars|ceilidh\ ticket\ benefit\ for\ employees\ only|ceilidh\ ticket\ benefits\ for\ employees\ only|ceilidh\ ticket\ benefit\ up\ to\ \$50|ceilidh\ ticket\ benefits\ up\ to\ \$50|ceilidh\ ticket\ benefit\ \$50|ceilidh\ ticket\ benefits\ \$50|ceilidh\ ticket\ benefit\ \-\ free|ceilidh\ ticket\ benefits\ \-\ free|ceilidh\ ticket\ benefit\ starting\ now|ceilidh\ ticket\ benefits\ starting\ now|unlimited\ ceilidh\ ticket\ benefit|unlimited\ ceilidh\ ticket\ benefits|unlimited\ ceilidh\ ticket\ benefit\ program|full\ ceilidh\ ticket\ benefit|full\ ceilidh\ ticket\ benefits|full\ ceilidh\ ticket\ benefit\ program|comprehensive\ ceilidh\ ticket\ benefit|comprehensive\ ceilidh\ ticket\ benefits|comprehensive\ ceilidh\ ticket\ benefit\ program|onsite\ ceilidh\ ticket\ benefit|onsite\ ceilidh\ ticket\ benefits|onsite\ ceilidh\ ticket\ benefit\ program|on\-site\ ceilidh\ ticket\ benefit|on\-site\ ceilidh\ ticket\ benefits|on\-site\ ceilidh\ ticket\ benefit\ program|ceilidh\ ticket\ benefit\ programme|ceilidh\ ticket\ benefits\ programme|ceilidh\ ticket\ benefit\ programmes|ceilidh\ ticket\ benefit\ \(annual\)|ceilidh\ ticket\ benefits\ \(annual\)|ceilidh\ ticket\ benefit\ covered|ceilidh\ ticket\ benefits\ covered|ceilidh\ ticket\ benefit\ upon\ joining|ceilidh\ ticket\ benefits\ upon\ joining|ceilidh\ ticket\ benefit\ on\ joining|ceilidh\ ticket\ benefit\ when\ you\ join|ceilidh\ ticket\ benefit\ program:|ceilidh\ ticket\ benefit\ program\?|ceilidh\ ticket\ benefits\ program:|\*\*ceilidh\ ticket\ benefit\ program\*\*|\*ceilidh\ ticket\ benefit\ program\*|ceilidh\ ticket\ benefit\ deals|ceilidh\ ticket\ benefit\ offers|ceilidh\ ticket\ benefits\ deals|ceilidh\ ticket\ benefits\ offers|ceilidh\ ticket\ benefit\ included\?|ceilidh\ ticket\ benefits\ included\?|ceilidh\ ticket\ benefit\ guaranteed|ceilidh\ ticket\ benefits\ guaranteed|ceilidh\ ticket\ benefit\ on\ us|ceilidh\ ticket\ benefits\ on\ us|ceilidh\ ticket\ benefit\ too|ceilidh\ ticket\ benefits\ too|ceilidh\ ticket\ benefit\ in\ pay|ceilidh\ ticket\ benefits\ in\ pay|ceilidh\ ticket\ benefit\ \(level\ 2\)|ceilidh\ ticket\ benefits\ \(level\ 2\)|ceilidh\ ticket\ benefit\ level\ 2|ceilidh\ ticket\ benefits\ level\ 2|ceilidh\ ticket\ benefit\ \(level\ 3\)|ceilidh\ ticket\ benefit\ level\ 3|ceilidh\ ticket\ benefit\ \(optional\)|ceilidh\ ticket\ benefits\ \(optional\)|ceilidh\ ticket\ benefit\ \(voluntary\)|ceilidh\ ticket\ benefits\ \(voluntary\)|ceilidh\ ticket\ benefit\ \(elective\)|ceilidh\ ticket\ benefits\ \(elective\)|ceilidh\ ticket\ benefit\ \(extra\)|ceilidh\ ticket\ benefits\ \(extra\)|ceilidh\ ticket\ benefit\ \(bonus\)|ceilidh\ ticket\ benefits\ \(bonus\)|ceilidh\ ticket\ benefit\ \(additional\)|ceilidh\ ticket\ benefits\ \(additional\)|ceilidh\ ticket\ benefit\ \(available\)|ceilidh\ ticket\ benefits\ \(available\)|ceilidh\ ticket\ benefit\ \(offered\)|ceilidh\ ticket\ benefits\ \(offered\)|ceilidh\ ticket\ benefit\ \(provided\)|ceilidh\ ticket\ benefits\ \(provided\)|ceilidh\ ticket\ benefit\ \(complimentary\)|ceilidh\ ticket\ benefits\ \(complimentary\)|ceilidh\ ticket\ benefit\ \(free\ of\ charge\)|ceilidh\ ticket\ benefits\ \(free\ of\ charge\)|ceilidh\ ticket\ benefit\ \(at\ no\ cost\)|ceilidh\ ticket\ benefits\ \(at\ no\ cost\)|ceilidh\ ticket\ benefit\ \(where\ applicable\)|ceilidh\ ticket\ benefits\ \(where\ applicable\)|ceilidh\ ticket\ benefit\ \(subject\ to\ availability\)|ceilidh\ ticket\ benefits\ \(subject\ to\ availability\)|ceilidh\ ticket\ benefit\ \(terms\ apply\)|ceilidh\ ticket\ benefits\ \(terms\ apply\)|ceilidh\ ticket\ benefit\ optional|ceilidh\ ticket\ benefits\ optional|optional\ ceilidh\ ticket\ benefit|optional\ ceilidh\ ticket\ benefits|ceilidh\ ticket\ optional\ benefit|ceilidh\ ticket\ optional\ benefits|ceilidh\ ticket\ benefit\ as\ an\ extra|ceilidh\ ticket\ benefits\ as\ an\ extra|ceilidh\ ticket\ benefit\ as\ a\ bonus|ceilidh\ ticket\ benefits\ as\ a\ bonus|ceilidh\ ticket\ benefit\ where\ applicable|ceilidh\ ticket\ benefits\ where\ applicable|ceilidh\ ticket\ benefit\ subject\ to\ availability|ceilidh\ ticket\ benefits\ subject\ to\ availability|ceilidh\ ticket\ benefit\ terms\ apply|ceilidh\ ticket\ benefits\ terms\ apply|ceilidh\ ticket\ benefit\ at\ no\ extra\ cost|ceilidh\ ticket\ benefits\ at\ no\ extra\ cost|ceilidh\ ticket\ benefit\ free\ of\ charge|ceilidh\ ticket\ benefits\ free\ of\ charge|ceilidh\ ticket\ benefit\ at\ no\ charge|ceilidh\ ticket\ benefits\ at\ no\ charge|ceilidh\ ticket\ benefit\ as\ part\ of\ compensation|ceilidh\ ticket\ benefits\ as\ part\ of\ compensation|ceilidh\ ticket\ benefit\ available\ now|ceilidh\ ticket\ benefits\ available\ now|ceilidh\ ticket\ benefit\ to\ employees|ceilidh\ ticket\ benefits\ to\ employees|ceilidh\ ticket\ benefit\ offering|ceilidh\ ticket\ benefits\ offering|ceilidh\ ticket\ benefit\ as\ well|ceilidh\ ticket\ benefits\ as\ well|ceilidh\ ticket\ benefit\ daily|ceilidh\ ticket\ benefits\ daily|ceilidh\ ticket\ benefit\ at\ work|ceilidh\ ticket\ benefits\ at\ work|ceilidh\ ticket\ benefit\ on\ site|ceilidh\ ticket\ benefits\ on\ site|ceilidh\ ticket\ benefit\ program\ at\ work|ceilidh\ ticket\ benefit\ program\ on\ site|ceilidh\ ticket\ benefit—included|ceilidh\ ticket\ benefits—included|ceilidh\ ticket\ benefit\ \&\ program|ceilidh\ ticket\ benefits\ \&\ program|ceilidh\ ticket\ benefit\ \(no\ cost\)|ceilidh\ ticket\ benefits\ \(no\ cost\)|ceilidh\ ticket\ benefit\ for\ the\ season|ceilidh\ ticket\ benefits\ for\ the\ season|ceilidh\ ticket\ benefit\ annual|ceilidh\ ticket\ benefits\ annual|eligible\ for\ ceilidh\ ticket\ benefit|eligible\ for\ ceilidh\ ticket\ benefits|ceilidh\ ticket\ benefit\ eligible|ceilidh\ ticket\ benefits\ eligible|free\ ceilidh\ ticket\ benefit\ \(optional\)|free\ ceilidh\ ticket\ benefits\ \(optional\)|ceilidh\ ticket\ benefit\ \(perk\)|ceilidh\ ticket\ benefits\ \(perk\)|ceilidh\ ticket\ benefit\ \(yearly\)|ceilidh\ ticket\ benefits\ \(yearly\)|ceilidh\ ticket\ benefit\ \(seasonal\)|ceilidh\ ticket\ benefits\ \(seasonal\)|ceilidh\ ticket\ benefit\ \(unlimited\)|ceilidh\ ticket\ benefits\ \(unlimited\)|ceilidh\ ticket\ benefit\ \(for\ all\)|ceilidh\ ticket\ benefits\ \(for\ all\)|ceilidh\ ticket\ benefit\ \(season\)|ceilidh\ ticket\ benefits\ \(season\)|ceilidh\ ticket\ benefit\ for\ cousin|ceilidh\ ticket\ benefits\ for\ cousin|ceilidh\ ticket\ benefit\ for\ son|ceilidh\ ticket\ benefits\ for\ son|ceilidh\ ticket\ benefit\ for\ daughter|ceilidh\ ticket\ benefits\ for\ daughter|ceilidh\ ticket\ benefit\ for\ brother|ceilidh\ ticket\ benefits\ for\ brother|ceilidh\ ticket\ benefit\ for\ sister|ceilidh\ ticket\ benefits\ for\ sister|ceilidh\ ticket\ benefit\ for\ husband|ceilidh\ ticket\ benefits\ for\ husband|ceilidh\ ticket\ benefit\ for\ wife|ceilidh\ ticket\ benefits\ for\ wife|ceilidh\ ticket\ benefit\ for\ niece|ceilidh\ ticket\ benefits\ for\ niece|ceilidh\ ticket\ benefit\ for\ nephew|ceilidh\ ticket\ benefits\ for\ nephew|ceilidh\ ticket\ benefit\ for\ uncle|ceilidh\ ticket\ benefits\ for\ uncle|ceilidh\ ticket\ benefit\ for\ aunt|ceilidh\ ticket\ benefits\ for\ aunt|ceilidh\ ticket\ benefit\ for\ grandchild|ceilidh\ ticket\ benefits\ for\ grandchild|ceilidh\ ticket\ benefit\ for\ sibling|ceilidh\ ticket\ benefits\ for\ sibling|ceilidh\ ticket\ benefit\ for\ parent|ceilidh\ ticket\ benefits\ for\ parent|ceilidh\ ticket\ benefit\ for\ mother|ceilidh\ ticket\ benefits\ for\ mother|ceilidh\ ticket\ benefit\ for\ father|ceilidh\ ticket\ benefits\ for\ father|ceilidh\ ticket\ benefit\ for\ child|ceilidh\ ticket\ benefits\ for\ child|ceilidh\ ticket\ benefit\ for\ spouse|ceilidh\ ticket\ benefits\ for\ spouse|ceilidh\ ticket\ benefit\ for\ partner|ceilidh\ ticket\ benefits\ for\ partner|ceilidh\ ticket\ benefit\ for\ dependent|ceilidh\ ticket\ benefits\ for\ dependent|ceilidh\ ticket\ benefit\ for\ retiree|ceilidh\ ticket\ benefits\ for\ retiree|ceilidh\ ticket\ benefit\ for\ veteran|ceilidh\ ticket\ benefits\ for\ veteran|ceilidh\ ticket\ benefit\ for\ senior|ceilidh\ ticket\ benefits\ for\ senior|ceilidh\ ticket\ benefit\ for\ grandparent|ceilidh\ ticket\ benefits\ for\ grandparent|ceilidh\ ticket\ benefit\ for\ toddler|ceilidh\ ticket\ benefits\ for\ toddler|ceilidh\ ticket\ benefit\ for\ infant|ceilidh\ ticket\ benefits\ for\ infant|ceilidh\ ticket\ benefit\ for\ baby|ceilidh\ ticket\ benefits\ for\ baby|ceilidh\ ticket\ benefit\ for\ teen|ceilidh\ ticket\ benefits\ for\ teen|ceilidh\ ticket\ benefit\ for\ teenager|ceilidh\ ticket\ benefits\ for\ teenager|ceilidh\ ticket\ benefit\ for\ adult|ceilidh\ ticket\ benefits\ for\ adult|ceilidh\ ticket\ benefit\ for\ woman|ceilidh\ ticket\ benefits\ for\ woman|ceilidh\ ticket\ benefit\ for\ man|ceilidh\ ticket\ benefits\ for\ man|ceilidh\ ticket\ benefit\ for\ girl|ceilidh\ ticket\ benefits\ for\ girl|ceilidh\ ticket\ benefit\ for\ boy|ceilidh\ ticket\ benefits\ for\ boy|ceilidh\ ticket\ benefit\ for\ your\ family|ceilidh\ ticket\ benefits\ for\ your\ family|ceilidh\ ticket\ benefit\ for\ family|ceilidh\ ticket\ benefits\ for\ family|ceilidh\ ticket\ benefit\ for\ your\ friends|ceilidh\ ticket\ benefits\ for\ your\ friends|ceilidh\ ticket\ benefit\ program\ included|ceilidh\ ticket\ benefits\ program\ included|ceilidh\ ticket\ benefit\ package\ included|ceilidh\ ticket\ benefits\ package\ included|ceilidh\ ticket\ benefit\ plan\ included|ceilidh\ ticket\ benefits\ plan\ included|ceilidh\ ticket\ benefit\ for\ coworkers|ceilidh\ ticket\ benefits\ for\ coworkers|ceilidh\ ticket\ benefit\ for\ co\-workers|ceilidh\ ticket\ benefits\ for\ co\-workers|ceilidh\ ticket\ benefit\ for\ coworker|ceilidh\ ticket\ benefits\ for\ coworker|ceilidh\ ticket\ benefit\ tomorrow|ceilidh\ ticket\ benefits\ tomorrow|ceilidh\ ticket\ benefit\ forever|ceilidh\ ticket\ benefits\ forever|ceilidh\ ticket\ benefit\ plus|ceilidh\ ticket\ benefits\ plus|ceilidh\ ticket\ benefit\ tonight|ceilidh\ ticket\ benefits\ tonight|ceilidh\ ticket\ benefit\ always|ceilidh\ ticket\ benefits\ always|ceilidh\ ticket\ benefit\ gym|ceilidh\ ticket\ benefits\ gym|ceilidh\ ticket\ benefit\ \(gym\)|ceilidh\ ticket\ benefits\ \(gym\)|ceilidh\ ticket\ benefit\ for\ friend|ceilidh\ ticket\ benefits\ for\ friend|ceilidh\ ticket\ benefit\ for\ friends|ceilidh\ ticket\ benefits\ for\ friends|ceilidh\ ticket\ benefit\ for\ grandma|ceilidh\ ticket\ benefits\ for\ grandma|ceilidh\ ticket\ benefit\ for\ grandpa|ceilidh\ ticket\ benefits\ for\ grandpa|ceilidh\ ticket\ benefit\ for\ roommate|ceilidh\ ticket\ benefits\ for\ roommate|ceilidh\ ticket\ benefit\ for\ boyfriend|ceilidh\ ticket\ benefits\ for\ boyfriend|ceilidh\ ticket\ benefit\ for\ girlfriend|ceilidh\ ticket\ benefits\ for\ girlfriend|ceilidh\ ticket\ benefit\ of\ \$650|ceilidh\ ticket\ benefits\ of\ \$650|ceilidh\ ticket\ benefit\ worth\ \$650|ceilidh\ ticket\ benefits\ worth\ \$650|ceilidh\ ticket\ benefit\ up\ to\ \$650|ceilidh\ ticket\ benefits\ up\ to\ \$650|ceilidh\ ticket\ benefit\ \$650|ceilidh\ ticket\ benefits\ \$650|ceilidh\ ticket\ benefit\ of\ \$750|ceilidh\ ticket\ benefits\ of\ \$750|ceilidh\ ticket\ benefit\ worth\ \$750|ceilidh\ ticket\ benefits\ worth\ \$750|ceilidh\ ticket\ benefit\ up\ to\ \$750|ceilidh\ ticket\ benefits\ up\ to\ \$750|ceilidh\ ticket\ benefit\ \$750|ceilidh\ ticket\ benefits\ \$750|ceilidh\ ticket\ benefit\ of\ \$850|ceilidh\ ticket\ benefits\ of\ \$850|ceilidh\ ticket\ benefit\ worth\ \$850|ceilidh\ ticket\ benefits\ worth\ \$850|ceilidh\ ticket\ benefit\ up\ to\ \$850|ceilidh\ ticket\ benefits\ up\ to\ \$850|ceilidh\ ticket\ benefit\ \$850|ceilidh\ ticket\ benefits\ \$850|ceilidh\ ticket\ benefit\ \(pool\)|ceilidh\ ticket\ benefits\ \(pool\)|ceilidh\ ticket\ benefit\ \(court\)|ceilidh\ ticket\ benefits\ \(court\)|ceilidh\ ticket\ benefit\ \(field\)|ceilidh\ ticket\ benefits\ \(field\)|ceilidh\ ticket\ benefit\ \(track\)|ceilidh\ ticket\ benefits\ \(track\)|ceilidh\ ticket\ benefit\ \(rink\)|ceilidh\ ticket\ benefits\ \(rink\)|ceilidh\ ticket\ benefit\ \(studio\)|ceilidh\ ticket\ benefits\ \(studio\)|ceilidh\ ticket\ benefit"|ceilidh\ ticket\ benefits"|ceilidh\ ticket\ benefit'|ceilidh\ ticket\ benefits'|ceilidh\ ticket\ benefit\]|ceilidh\ ticket\ benefits\]|ceilidh\ ticket\ benefit\}|ceilidh\ ticket\ benefits\}|ceilidh\ ticket\ benefit”|ceilidh\ ticket\ benefits”|ceilidh\ ticket\ benefit’|ceilidh\ ticket\ benefits’|ceilidh\ ticket\ benefit»|ceilidh\ ticket\ benefits»|employer\ ceilidh\ ticket\ benefit|employer\ ceilidh\ ticket\ benefits|ceilidh\ ticket\ benefit\ paid|ceilidh\ ticket\ benefits\ paid|ceilidh\ ticket\ benefit\ quarterly|ceilidh\ ticket\ benefits\ quarterly|ceilidh\ ticket\ benefit\ 2x\ a\ month|ceilidh\ ticket\ benefits\ 2x\ a\ month|ceilidh\ ticket\ benefit\ 2x\ per\ month|ceilidh\ ticket\ benefits\ 2x\ per\ month|ceilidh\ ticket\ benefit\ 2x\ monthly|ceilidh\ ticket\ benefits\ 2x\ monthly|\-\ ceilidh\ ticket\ benefit|\-\ ceilidh\ ticket\ benefits|•\ ceilidh\ ticket\ benefit|•\ ceilidh\ ticket\ benefits|·\ ceilidh\ ticket\ benefit|·\ ceilidh\ ticket\ benefits|ceilidh\ ticket\ benefit\ —|ceilidh\ ticket\ benefits\ —|ceilidh\ ticket\ benefit\ •|ceilidh\ ticket\ benefits\ •|ceilidh\ ticket\ benefit\ \(sauna\)|ceilidh\ ticket\ benefits\ \(sauna\)|ceilidh\ ticket\ benefit\ \(spa\)|ceilidh\ ticket\ benefits\ \(spa\)|ceilidh\ ticket\ benefit\ sauna|ceilidh\ ticket\ benefits\ sauna|ceilidh\ ticket\ benefit\ spa|ceilidh\ ticket\ benefits\ spa|ceilidh\ ticket\ benefit\ for\ pets|ceilidh\ ticket\ benefits\ for\ pets|ceilidh\ ticket\ benefit\ for\ pet|ceilidh\ ticket\ benefits\ for\ pet|ceilidh\ ticket\ benefit\ plus\ perks|ceilidh\ ticket\ benefits\ plus\ perks|ceilidh\ ticket\ benefit\ plus\ benefits|ceilidh\ ticket\ benefits\ plus\ benefits|ceilidh\ ticket\ benefit\ plus\ extras|ceilidh\ ticket\ benefits\ plus\ extras|ceilidh\ ticket\ benefit\ plus\ rewards|ceilidh\ ticket\ benefits\ plus\ rewards|ceilidh\ ticket\ benefit\ plus\ bonuses|ceilidh\ ticket\ benefits\ plus\ bonuses|ceilidh\ ticket\ benefit\ of\ \$450|ceilidh\ ticket\ benefits\ of\ \$450|ceilidh\ ticket\ benefit\ worth\ \$450|ceilidh\ ticket\ benefits\ worth\ \$450|ceilidh\ ticket\ benefit\ up\ to\ \$450|ceilidh\ ticket\ benefits\ up\ to\ \$450|ceilidh\ ticket\ benefit\ \$450|ceilidh\ ticket\ benefits\ \$450|ceilidh\ ticket\ benefit\ of\ \$550|ceilidh\ ticket\ benefits\ of\ \$550|ceilidh\ ticket\ benefit\ worth\ \$550|ceilidh\ ticket\ benefits\ worth\ \$550|ceilidh\ ticket\ benefit\ up\ to\ \$550|ceilidh\ ticket\ benefits\ up\ to\ \$550|ceilidh\ ticket\ benefit\ \$550|ceilidh\ ticket\ benefits\ \$550|ceilidh\ ticket\ benefit\ of\ \$350|ceilidh\ ticket\ benefits\ of\ \$350|ceilidh\ ticket\ benefit\ worth\ \$350|ceilidh\ ticket\ benefits\ worth\ \$350|ceilidh\ ticket\ benefit\ up\ to\ \$350|ceilidh\ ticket\ benefits\ up\ to\ \$350|ceilidh\ ticket\ benefit\ \$350|ceilidh\ ticket\ benefits\ \$350|\$350\ ceilidh\ ticket\ benefit|\$350\ ceilidh\ ticket\ benefits|up\ to\ \$350\ ceilidh\ ticket\ benefit|up\ to\ \$350\ ceilidh\ ticket\ benefits|ceilidh\ ticket\ benefit\ of\ \$1050|ceilidh\ ticket\ benefits\ of\ \$1050|ceilidh\ ticket\ benefit\ worth\ \$1050|ceilidh\ ticket\ benefits\ worth\ \$1050|ceilidh\ ticket\ benefit\ up\ to\ \$1050|ceilidh\ ticket\ benefits\ up\ to\ \$1050|ceilidh\ ticket\ benefit\ \$1050|ceilidh\ ticket\ benefits\ \$1050|\$1050\ ceilidh\ ticket\ benefit|\$1050\ ceilidh\ ticket\ benefits|up\ to\ \$1050\ ceilidh\ ticket\ benefit|up\ to\ \$1050\ ceilidh\ ticket\ benefits|ceilidh\ ticket\ benefit\ for\ dogs|ceilidh\ ticket\ benefits\ for\ dogs|ceilidh\ ticket\ benefit\ for\ cats|ceilidh\ ticket\ benefits\ for\ cats|ceilidh\ ticket\ benefit\ for\ pet\ owners|ceilidh\ ticket\ benefits\ for\ pet\ owners|ceilidh\ ticket\ benefit\ \(dogs\)|ceilidh\ ticket\ benefits\ \(dogs\)|ceilidh\ ticket\ benefit\ \(cats\)|ceilidh\ ticket\ benefits\ \(cats\)|ceilidh\ ticket\ benefit\ 3x\ a\ month|ceilidh\ ticket\ benefits\ 3x\ a\ month|ceilidh\ ticket\ benefit\ 3x\ per\ month|ceilidh\ ticket\ benefits\ 3x\ per\ month|ceilidh\ ticket\ benefit\ 3x\ monthly|ceilidh\ ticket\ benefits\ 3x\ monthly|ceilidh\ ticket\ benefit\ twice\ per\ month|ceilidh\ ticket\ benefits\ twice\ per\ month|ceilidh\ ticket\ benefit\ once\ per\ month|ceilidh\ ticket\ benefits\ once\ per\ month|ceilidh\ ticket\ benefit\ for\ teams|ceilidh\ ticket\ benefits\ for\ teams|ceilidh\ ticket\ benefit\ for\ the\ teams|ceilidh\ ticket\ benefits\ for\ the\ teams|ceilidh\ ticket\ benefit\ payment|ceilidh\ ticket\ benefits\ payment|ceilidh\ ticket\ benefit\ payments|ceilidh\ ticket\ benefits\ payments|ceilidh\ ticket\ benefit\ contribution|ceilidh\ ticket\ benefits\ contribution|ceilidh\ ticket\ benefit\ contributions|ceilidh\ ticket\ benefits\ contributions|ceilidh\ ticket\ benefit\ program\ \$400|ceilidh\ ticket\ benefits\ program\ \$400|ceilidh\ ticket\ benefit\ package\ \$400|ceilidh\ ticket\ benefits\ package\ \$400|ceilidh\ ticket\ benefit\ plan\ \$400|ceilidh\ ticket\ benefits\ plan\ \$400|ceilidh\ ticket\ benefit\ program\ worth\ \$400|ceilidh\ ticket\ benefits\ program\ worth\ \$400|ceilidh\ ticket\ benefit\ package\ worth\ \$400|ceilidh\ ticket\ benefits\ package\ worth\ \$400|free\ ceilidh\ ticket\ benefit\ \$400|free\ ceilidh\ ticket\ benefits\ \$400|ceilidh\ ticket\ benefit\ for\ staff\?|ceilidh\ ticket\ benefits\ for\ staff\?|ceilidh\ ticket\ benefit\ for\ employees\?|ceilidh\ ticket\ benefits\ for\ employees\?|ceilidh\ ticket\ benefit\ for\ staff:|ceilidh\ ticket\ benefits\ for\ staff:|ceilidh\ ticket\ benefit\ for\ employees:|ceilidh\ ticket\ benefits\ for\ employees:|ceilidh\ ticket\ benefit\ for\ team\?|ceilidh\ ticket\ benefits\ for\ team\?|ceilidh\ ticket\ benefit\ for\ teams\?|ceilidh\ ticket\ benefits\ for\ teams\?|ceilidh\ ticket\ benefits\ for\ directors|ceilidh\ ticket\ benefits\ on\ joining|the\ ceilidh\ ticket\ benefits\ for\ employees|ceilidh\ ticket\ benefits\ package\ provided|ceilidh\ ticket\ benefits\ for\ gig\ workers|ceilidh\ ticket\ benefits\ worth\ \$200|ceilidh\ ticket\ benefits\ program\ on\ site|ceilidh\ ticket\ benefit\ \$250|ceilidh\ ticket\ benefit\ for\ ferrets|ceilidh\ ticket\ benefits\ for\ ferrets|ceilidh\ ticket\ benefit\ administration|ceilidh\ ticket\ benefits\ administration|ceilidh\ ticket\ benefit\ provided\ monthly|ceilidh\ ticket\ benefits\ provided\ monthly|ceilidh\ ticket\ benefits\ for\ nurses|ceilidh\ ticket\ benefits\ for\ drivers|ceilidh\ ticket\ benefit\ for\ all\ nurses|ceilidh\ ticket\ benefits\ for\ all\ nurses|ceilidh\ ticket\ benefit\ of\ \$12345|ceilidh\ ticket\ benefits\ of\ \$12345|ceilidh\ ticket\ benefit\ worth\ \$12345|ceilidh\ ticket\ benefits\ worth\ \$12345|ceilidh\ ticket\ benefit\ up\ to\ \$12345|ceilidh\ ticket\ benefits\ up\ to\ \$12345|ceilidh\ ticket\ benefit\ \$12345|ceilidh\ ticket\ benefits\ \$12345|\$12345\ ceilidh\ ticket\ benefit|\$12345\ ceilidh\ ticket\ benefits|up\ to\ \$12345\ ceilidh\ ticket\ benefit|up\ to\ \$12345\ ceilidh\ ticket\ benefits|a\ ceilidh\-ticket\-benefits|a\ ceilidh\-ticket\-benefit\ program|a\ ceilidh\-ticket\-benefits\ program|a\ ceilidh\-ticket\-benefit\ plan|a\ ceilidh\-ticket\-benefits\ plan|a\ ceilidh\-ticket\-benefit\ package|a\ ceilidh\-ticket\-benefits\ package|the\ ceilidh\-ticket\-benefit\ program|the\ ceilidh\-ticket\-benefits\ program|the\ ceilidh\-ticket\-benefit\ plan|the\ ceilidh\-ticket\-benefits\ plan|the\ ceilidh\-ticket\-benefit\ package|the\ ceilidh\-ticket\-benefits\ package|complimentary\ ceilidh\ ticket\ benefit\ for\ volunteers|complimentary\ ceilidh\ ticket\ benefits\ for\ volunteers|complimentary\ ceilidh\ ticket\ benefit\ for\ dependents|complimentary\ ceilidh\ ticket\ benefits\ for\ dependents|complimentary\ ceilidh\ ticket\ benefit\ for\ staff|complimentary\ ceilidh\ ticket\ benefits\ for\ staff|complimentary\ ceilidh\ ticket\ benefit\ for\ employees|complimentary\ ceilidh\ ticket\ benefits\ for\ employees|complimentary\ ceilidh\-ticket\-benefit|complimentary\ ceilidh\-ticket\-benefits|yearly\ ceilidh\ ticket\ benefit\ for\ volunteers|yearly\ ceilidh\ ticket\ benefits\ for\ volunteers|yearly\ ceilidh\ ticket\ benefit\ for\ dependents|yearly\ ceilidh\ ticket\ benefits\ for\ dependents|yearly\ ceilidh\ ticket\ benefit\ for\ staff|yearly\ ceilidh\ ticket\ benefits\ for\ staff|yearly\ ceilidh\ ticket\ benefit\ for\ employees|yearly\ ceilidh\ ticket\ benefits\ for\ employees|yearly\ ceilidh\-ticket\-benefit|yearly\ ceilidh\-ticket\-benefits|ceilidh\ ticket\ benefit\ for\ all\ volunteers|ceilidh\ ticket\ benefits\ for\ all\ volunteers|ceilidh\ ticket\ benefit\ for\ all\ dependents|ceilidh\ ticket\ benefits\ for\ all\ dependents|ceilidh\ ticket\ benefit\ program\ for\ volunteers|ceilidh\ ticket\ benefits\ program\ for\ volunteers|ceilidh\ ticket\ benefit\ program\ for\ dependents|ceilidh\ ticket\ benefits\ program\ for\ dependents|ceilidh\ ticket\ benefit\ plan\ for\ volunteers|ceilidh\ ticket\ benefits\ plan\ for\ volunteers|ceilidh\ ticket\ benefit\ plan\ for\ dependents|ceilidh\ ticket\ benefits\ plan\ for\ dependents|the\ ceilidh\ ticket\-benefit|free\ ceilidh\-ticket\-benefit|free\ ceilidh\-ticket\-benefits|monthly\ ceilidh\-ticket\-benefit|monthly\ ceilidh\-ticket\-benefits|our\ ceilidh\-ticket\-benefit|our\ ceilidh\-ticket\-benefits|your\ ceilidh\-ticket\-benefit|your\ ceilidh\-ticket\-benefits|with\ ceilidh\-ticket\-benefit|with\ ceilidh\-ticket\-benefits|includes\ ceilidh\-ticket\-benefit|includes\ ceilidh\-ticket\-benefits|includes\ a\ ceilidh\-ticket\-benefit|includes\ a\ ceilidh\-ticket\-benefits|includes\ the\ ceilidh\-ticket\-benefit|includes\ the\ ceilidh\-ticket\-benefits|with\ a\ ceilidh\-ticket\-benefit|with\ a\ ceilidh\-ticket\-benefits|with\ the\ ceilidh\-ticket\-benefit|with\ the\ ceilidh\-ticket\-benefits|free\ ceilidh\ ticket\-benefit|free\ ceilidh\ ticket\-benefits|monthly\ ceilidh\ ticket\-benefit|monthly\ ceilidh\ ticket\-benefits|our\ ceilidh\ ticket\-benefit|our\ ceilidh\ ticket\-benefits|ceilidh\-ticket\-benefit\ program|ceilidh\-ticket\-benefits\ program|free\ ceilidh\-ticket\-benefit\ program|monthly\ ceilidh\-ticket\-benefit\ program|ceilidh\-ticket\-benefit\ plan|ceilidh\-ticket\-benefits\ plan|free\ ceilidh\-ticket\-benefit\ plan|monthly\ ceilidh\-ticket\-benefit\ plan|ceilidh\-ticket\-benefit\ package|ceilidh\-ticket\-benefits\ package|free\ ceilidh\-ticket\-benefit\ package|monthly\ ceilidh\-ticket\-benefit\ package|\(ceilidh\-ticket\-benefit\)|\(ceilidh\-ticket\-benefits\)|\(ceilidh\ ticket\ benefits\)|\(ceilidh\-ticket\ benefit\)|\(ceilidh\-ticket\ benefits\)|ceilidh\-ticket\-benefit\.\.\.|ceilidh\-ticket\-benefits\.\.\.|excellent\ ceilidh\ ticket\ benefit|excellent\ ceilidh\ ticket\ benefits|excellent\ ceilidh\-ticket\-benefit|excellent\ ceilidh\-ticket\-benefits|generous\ ceilidh\-ticket\-benefit|generous\ ceilidh\-ticket\-benefits|a\ generous\ ceilidh\ ticket\ benefit|a\ generous\ ceilidh\ ticket\ benefits|a\ generous\ ceilidh\-ticket\-benefit|a\ generous\ ceilidh\-ticket\-benefits|the\ generous\ ceilidh\ ticket\ benefit|the\ generous\ ceilidh\ ticket\ benefits|the\ generous\ ceilidh\-ticket\-benefit|the\ generous\ ceilidh\-ticket\-benefits|great\ ceilidh\-ticket\-benefit|great\ ceilidh\-ticket\-benefits|fantastic\ ceilidh\ ticket\ benefit|fantastic\ ceilidh\ ticket\ benefits|fantastic\ ceilidh\-ticket\-benefit|fantastic\ ceilidh\-ticket\-benefits|amazing\ ceilidh\-ticket\-benefit|amazing\ ceilidh\-ticket\-benefits|superb\ ceilidh\ ticket\ benefit|superb\ ceilidh\ ticket\ benefits|superb\ ceilidh\-ticket\-benefit|superb\ ceilidh\-ticket\-benefits|outstanding\ ceilidh\-ticket\-benefit|outstanding\ ceilidh\-ticket\-benefits|incredible\ ceilidh\ ticket\ benefit|incredible\ ceilidh\ ticket\ benefits|incredible\ ceilidh\-ticket\-benefit|incredible\ ceilidh\-ticket\-benefits|ceilidh\ ticket\ benefit\ provided\ to\ staff|ceilidh\ ticket\ benefits\ provided\ to\ staff|ceilidh\ ticket\ benefit\ provided\ to\ employees|ceilidh\ ticket\ benefits\ provided\ to\ employees|ceilidh\ ticket\ benefit\ provided\ to\ all\ staff|ceilidh\ ticket\ benefits\ provided\ to\ all\ staff|ceilidh\ ticket\ benefit\ provided\ to\ all\ employees|ceilidh\ ticket\ benefits\ provided\ to\ all\ employees|ceilidh\ ticket\ benefit\ on\ offer|ceilidh\ ticket\ benefits\ on\ offer|ceilidh\ ticket\ benefit\ after\ 30\ days|ceilidh\ ticket\ benefits\ after\ 30\ days|ceilidh\ ticket\ benefit\ after\ 60\ days|ceilidh\ ticket\ benefits\ after\ 60\ days|ceilidh\ ticket\ benefit\ after\ 90\ days|ceilidh\ ticket\ benefits\ after\ 90\ days|ceilidh\ ticket\ benefit\ after\ 3\ months|ceilidh\ ticket\ benefits\ after\ 3\ months|ceilidh\ ticket\ benefit\ after\ six\ months|ceilidh\ ticket\ benefits\ after\ six\ months|ceilidh\ ticket\ benefits\ worth\ \$500|ceilidh\ ticket\ benefits\ worth\ \$100|ceilidh\ ticket\ benefit\ valued\ at\ \$500|ceilidh\ ticket\ benefits\ valued\ at\ \$500|ceilidh\ ticket\ benefit\ worth\ 500|ceilidh\ ticket\ benefits\ worth\ 500|ceilidh\ ticket\ benefit\ worth\ 500\ dollars|ceilidh\ ticket\ benefits\ worth\ 500\ dollars|a\ ceilidh\ ticket\ benefit\ on\ offer|the\ ceilidh\ ticket\ benefit\ on\ offer|ceilidh﻿ticket﻿benefit|ceilidh﻿ticket﻿benefits|ceilidh\ ticket﻿benefit|ceilidh\ ticket﻿benefits|ceilidh﻿ticket\ benefit|plus\ a\ ceilidh\ ticket\ benefit|plus\ a\ ceilidh\ ticket\ benefits|plus\ a\ ceilidh\-ticket\-benefit|plus\ a\ ceilidh\-ticket\-benefits|also\ a\ ceilidh\ ticket\ benefit|also\ a\ ceilidh\ ticket\ benefits|also\ a\ ceilidh\-ticket\-benefit|also\ a\ ceilidh\-ticket\-benefits|plus\ the\ ceilidh\ ticket\ benefit|plus\ the\ ceilidh\ ticket\ benefits|plus\ the\ ceilidh\-ticket\-benefit|plus\ the\ ceilidh\-ticket\-benefits|also\ the\ ceilidh\ ticket\ benefit|also\ the\ ceilidh\ ticket\ benefits|also\ the\ ceilidh\-ticket\-benefit|also\ the\ ceilidh\-ticket\-benefits|plus\ ceilidh\-ticket\-benefit|plus\ ceilidh\-ticket\-benefits|also\ ceilidh\-ticket\-benefit|also\ ceilidh\-ticket\-benefits|ceilidh\ ticket\ benefit\ worth\ up\ to\ \$500|ceilidh\ ticket\ benefits\ worth\ up\ to\ \$500|ceilidh\ ticket\ benefit\ worth\ up\ to\ \$100|ceilidh\ ticket\ benefits\ worth\ up\ to\ \$100|ceilidh\ ticket\ benefit\ worth\ up\ to\ \$250|ceilidh\ ticket\ benefits\ worth\ up\ to\ \$250|ceilidh\ ticket\ benefit\ worth\ up\ to\ \$1000|ceilidh\ ticket\ benefits\ worth\ up\ to\ \$1000|ceilidh\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|ceilidh\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|ceilidh\ ticket\ benefit\ on\ offer\ now|ceilidh\ ticket\ benefits\ on\ offer\ now|ceilidh\ ticket\ benefit\ after\ three\ months|ceilidh\ ticket\ benefits\ after\ three\ months|ceilidh\ ticket\ benefit\ after\ 6\ months|ceilidh\ ticket\ benefits\ after\ 6\ months|ceilidh\ ticket\ benefit\ after\ one\ year|ceilidh\ ticket\ benefits\ after\ one\ year|ceilidh\ ticket\ benefit\ after\ 1\ year|ceilidh\ ticket\ benefits\ after\ 1\ year|ceilidh\ ticket\ benefit\ after\ 12\ months|ceilidh\ ticket\ benefits\ after\ 12\ months|ceilidh\ ticket\ benefit\ from\ day\ 1|ceilidh\ ticket\ benefits\ from\ day\ 1|ceilidh\ ticket\ benefit\ starting\ day\ one|ceilidh\ ticket\ benefits\ starting\ day\ one|ceilidh\ ticket\ benefit\ after\ 90\ days\ of\ employment|ceilidh\ ticket\ benefits\ after\ 90\ days\ of\ employment|ceilidh\ ticket\ benefit\ provided\ to\ all\ team\ members|ceilidh\ ticket\ benefits\ provided\ to\ all\ team\ members|ceilidh\ ticket\ benefits\ for\ all\ team\ members|a\ ceilidh\ ticket\ benefit\ worth\ \$500|the\ ceilidh\ ticket\ benefit\ worth\ \$500|a\ ceilidh\ ticket\ benefits\ on\ offer|the\ ceilidh\ ticket\ benefits\ on\ offer|a\ ceilidh\ ticket\ benefit\ on\ offer\ now|the\ ceilidh\ ticket\ benefit\ on\ offer\ now|plus\ a\ ceilidh\ ticket\ benefit\ program|also\ a\ ceilidh\ ticket\ benefit\ program|ceilidh\ ticket\ benefit\ program\ on\ offer|ceilidh\ ticket\ benefits\ program\ on\ offer|ceilidh\ ticket\ benefit\ perk\ on\ offer|ceilidh\ ticket\ benefits\ perk\ on\ offer|ceilidh\ ticket\ benefit\ etc|ceilidh\ ticket\ benefits\ etc|ceilidh\ ticket\ benefit\ etc\.|ceilidh\ ticket\ benefits\ etc\.|ceilidh\ ticket\ benefit\ provided!|ceilidh\ ticket\ benefits\ provided!|ceilidh\ ticket\ benefit\ as\ standard|ceilidh\ ticket\ benefits\ as\ standard|ceilidh\ ticket\ benefit\ included\ now|ceilidh\ ticket\ benefits\ included\ now|ceilidh\ ticket\ benefit\ included\ daily|ceilidh\ ticket\ benefits\ included\ daily|ceilidh\ ticket\ benefit\ included\ weekly|ceilidh\ ticket\ benefits\ included\ weekly|ceilidh\ ticket\ benefit\ included\ monthly|ceilidh\ ticket\ benefits\ included\ monthly|ceilidh\ ticket\ benefit\ included\ today|ceilidh\ ticket\ benefits\ included\ today|ceilidh\ ticket\ benefit\ provided\ now|ceilidh\ ticket\ benefits\ provided\ now|ceilidh\ ticket\ benefit\ provided\ daily|ceilidh\ ticket\ benefits\ provided\ daily|ceilidh\ ticket\ benefit\ provided\ today|ceilidh\ ticket\ benefits\ provided\ today|a\ ceilidh\ ticket\ benefit!|a\ ceilidh\ ticket\ benefits!|the\ ceilidh\ ticket\ benefit!|a\ ceilidh\ ticket\ benefit\ included\ now|the\ ceilidh\ ticket\ benefit\ included\ now|a\ ceilidh\ ticket\ benefit\ etc|the\ ceilidh\ ticket\ benefit\ etc|ceilidh\-ticket\-benefit\ etc|ceilidh\-ticket\-benefits\ etc|ceilidh\-ticket\-benefit\ included\ now|ceilidh\-ticket\-benefits\ included\ now|ceilidh\ ticket\ benefit\ upon\ hire|ceilidh\ ticket\ benefits\ upon\ hire|ceilidh\ ticket\ benefit\ on\ hire|ceilidh\ ticket\ benefits\ on\ hire|ceilidh\ ticket\ benefit\ at\ hire|ceilidh\ ticket\ benefits\ at\ hire|ceilidh\ ticket\ benefit\ upon\ hiring|ceilidh\ ticket\ benefits\ upon\ hiring|ceilidh\ ticket\ benefit\ when\ hired|ceilidh\ ticket\ benefits\ when\ hired|ceilidh\ ticket\ benefit\ after\ hiring|ceilidh\ ticket\ benefits\ after\ hiring|ceilidh\ ticket\ benefit\ upon\ starting|ceilidh\ ticket\ benefits\ upon\ starting|ceilidh\ ticket\ benefit\ on\ starting|ceilidh\ ticket\ benefits\ on\ starting|ceilidh\ ticket\ benefit\ upon\ joining\ us|ceilidh\ ticket\ benefits\ upon\ joining\ us|ceilidh\ ticket\ benefit\ upon\ employment|ceilidh\ ticket\ benefits\ upon\ employment|ceilidh\ ticket\ benefit\ on\ employment|ceilidh\ ticket\ benefits\ on\ employment|ceilidh\ ticket\ benefit\ from\ hire|ceilidh\ ticket\ benefits\ from\ hire|ceilidh\ ticket\ benefit\ upon\ onboarding|ceilidh\ ticket\ benefits\ upon\ onboarding|ceilidh\ ticket\ benefit\ after\ onboarding|ceilidh\ ticket\ benefits\ after\ onboarding|ceilidh\ ticket\ benefit\ upon\ acceptance|ceilidh\ ticket\ benefits\ upon\ acceptance|ceilidh\ ticket\ benefit\ on\ acceptance|ceilidh\ ticket\ benefits\ on\ acceptance|a\ ceilidh\ ticket\ benefit\ upon\ hire|the\ ceilidh\ ticket\ benefit\ upon\ hire|ceilidh\-ticket\-benefit\ upon\ hire|ceilidh\-ticket\-benefits\ upon\ hire)[.!)]?$/.test(x));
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
