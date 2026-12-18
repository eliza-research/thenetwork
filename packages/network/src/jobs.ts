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
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m).trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:wiffleball\ allowance\ benefit|wiffleball\ allowance\ benefit\ program|wiffleball\ allowance\ provided\ benefit|wiffleball\ allowance\ allowance\ benefit|wiffleball\ allowance\ stipend\ benefit|wiffleball\ allowance\ coverage\ benefit|wiffleball\ allowance\ benefit\ provided|employee\ wiffleball\ allowance\ benefit|wiffleball\ allowance\ benefits|wiffleball\ allowance\ benefit\ included|wiffleball\ allowance\ benefit\ package|includes\ wiffleball\ allowance\ benefit|free\ wiffleball\ allowance\ benefit|wiffleball\ allowance\ benefit\-program|wiffleball\-allowance\ benefit\-program|wiffleball\ allowance\ benefit\ plan|wiffleball\ allowance\ benefit\ offered|wiffleball\ allowance\ benefits\ program|wiffleball\ allowance\-benefit|wiffleball\-allowance\ benefit|wiffleball\-allowance\-benefit|wiffleball\ allowance\-benefit\ program|wiffleball\ allowance\ benefits\ package|employee\ wiffleball\ allowance\ benefits|wiffleball\ allowance\ benefits\ included|wiffleball\-allowance\ benefits|wiffleball\ allowance\ benefits\ plan|wiffleball\ allowance\ benefits\ offered|includes\ wiffleball\ allowance\ benefits|free\ wiffleball\ allowance\ benefits|a\ wiffleball\ allowance\ benefit|the\ wiffleball\ allowance\ benefit|\(wiffleball\ allowance\ benefit\)|wiffleball\ allowance\ benefit\?|wiffleball\ allowance\ benefit:|wiffleball–allowance\ benefit|a\ wiffleball\ allowance\ benefits|the\ wiffleball\ allowance\ benefits|wiffleball\ allowance\ benefit\ available|wiffleball\ allowance\ benefits\ available|our\ wiffleball\ allowance\ benefit|with\ wiffleball\ allowance\ benefit|wiffleball\ allowance–benefit|wiffleball\ allowance\ benefit\ for\ staff|wiffleball\ allowance\ benefits\ for\ staff|wiffleball—allowance\ benefit|wiffleball\ allowance—benefit|wiffleball—allowance\ benefits|wiffleball\ allowance—benefits|wiffleball–allowance\ benefits|wiffleball\ allowance–benefits|wiffleball\ allowance\-benefits|wiffleball\-allowance\-benefits|wiffleball\ allowance\-benefits\ program|wiffleball\-allowance\ benefits\ program|wiffleball\ allowance\ benefit\ for\ all\ employees|wiffleball\ allowance\ benefits\ for\ all\ employees|wiffleball\-allowance\ benefit\ program|wiffleball\-allowance\ benefit\ plan|wiffleball\-allowance\ benefits\ plan|wiffleball\ allowance\ benefit\ programs|wiffleball\ allowance\ benefits\ programs|wiffleball\ allowance\ benefits\-program|wiffleball–allowance\ benefit\ program|wiffleball—allowance\ benefit\ program|a\ wiffleball\ allowance\ benefit\ program|the\ wiffleball\ allowance\ benefit\ program|a\ wiffleball\ allowance\ benefits\ program|wiffleball–allowance–benefit|wiffleball–allowance–benefits|wiffleball—allowance—benefit|wiffleball\ allowance\ benefit\ for\ team|wiffleball\ allowance\ benefits\ for\ team|including\ wiffleball\ allowance\ benefit|including\ wiffleball\ allowance\ benefits|includes\ a\ wiffleball\ allowance\ benefit|including\ a\ wiffleball\ allowance\ benefit|your\ wiffleball\ allowance\ benefit|wiffleball\ allowance\ benefit\ packages|wiffleball\ allowance\ benefit\ plans|wiffleball\ allowance\ benefits\ packages|wiffleball\ allowance\ benefits\ plans|wiffleball\ allowance\ benefit\ for\ members|wiffleball\ allowance\ benefit\ for\ workers|wiffleball—allowance—benefits|wiffleball\ allowance\ benefit\ program\ for\ employees|wiffleball\ allowance\ benefits\ program\ for\ employees|wiffleball\ allowance\ benefit\ plan\ for\ staff|wiffleball\ allowance\ benefits\ plan\ for\ staff|wiffleball\ allowance\ benefit\ program\ for\ staff|wiffleball\ allowance\ benefit\ plan\ for\ employees|wiffleball\ allowance\ benefits\ program\ for\ staff|wiffleball\ allowance\ benefits\ plan\ for\ employees|wiffleball\ allowance\ benefit\ for\ our\ staff|wiffleball\ allowance\ benefits\ for\ our\ staff|wiffleball\ allowance\ benefit\ for\ our\ team|wiffleball\ allowance\ benefits\ for\ our\ team|wiffleball\ allowance\ benefit\ for\ our\ employees|employee\ wiffleball\ allowance\ benefit\ program|employee\ wiffleball\ allowance\ benefits\ program|employee\ wiffleball\ allowance\ benefit\ plan|employees\ wiffleball\ allowance\ benefit\ program|staff\ wiffleball\ allowance\ benefit\ program|monthly\ wiffleball\ allowance\ benefit|monthly\ wiffleball\ allowance\ benefits|monthly\ wiffleball\ allowance\ benefit\ program|monthly\ wiffleball\ allowance\ benefits\ program|monthly\ wiffleball\ allowance\ benefit\ plan|monthly\ wiffleball\ allowance\ benefits\ plan|free\ wiffleball\ allowance\ benefit\ plan|free\ wiffleball\ allowance\ benefits\ plan|free\ wiffleball\ allowance\ benefit\ program|free\ wiffleball\ allowance\ benefits\ program|wiffleball\ allowance\ benefit\ plan\ provided|wiffleball\ allowance\ benefits\ plan\ provided|wiffleball\ allowance\ benefit\ program\ provided|wiffleball\ allowance\ benefit\ package\ provided|our\ wiffleball\ allowance\ benefits|wiffleball\-allowance\ benefit\ for\ staff|wiffleball\-allowance\ benefits\ for\ staff|wiffleball\-allowance\ benefit\ for\ employees|wiffleball\-allowance\ benefit\ for\ team|wiffleball\-allowance\ benefit\ for\ all\ employees|wiffleball\-allowance\ benefit\ for\ all\ staff|wiffleball\ allowance\ benefit\ for\ contractors|wiffleball\ allowance\ benefits\ for\ contractors|wiffleball\ allowance\ benefit\ scheme|wiffleball\ allowance\ benefits\ scheme|a\ wiffleball\-allowance\-benefit|a\ wiffleball\-allowance\ benefit|a\ wiffleball\ allowance\-benefit|the\ wiffleball\-allowance\-benefit|the\ wiffleball\-allowance\ benefits|the\ wiffleball\ allowance\-benefits|the\ wiffleball\-allowance\-benefits|wiffleball\-allowance\ benefits\ programs|wiffleball\-allowance\-benefits\ programs|wiffleball\ allowance\-benefits\ programs|annual\ wiffleball\ allowance\ benefit|annual\ wiffleball\ allowance\ benefits|annual\ wiffleball\ allowance\ benefit\ program|annual\ wiffleball\ allowance\ benefit\ plan|wiffleball\ allowance\ benefit\ for\ interns|wiffleball\ allowance\ benefits\ for\ interns|wiffleball\ allowance\ benefit\ program\ for\ interns|generous\ wiffleball\ allowance\ benefit|generous\ wiffleball\ allowance\ benefits|wiffleball\ allowance\ benefit\ for\ you|wiffleball\ allowance\ benefits\ for\ you|with\ a\ wiffleball\ allowance\ benefit|with\ a\ wiffleball\ allowance\ benefits|wiffleball\ allowance\ benefit\ program\ for\ team|wiffleball\ allowance\ benefits\ program\ for\ team|wiffleball\ allowance\ benefit\ plan\ for\ team|wiffleball\ allowance\ benefits\ plan\ for\ team|wiffleball\ allowance\ benefit\ program\ for\ the\ team|wiffleball\ allowance\ benefit\ plan\ for\ the\ team|wiffleball\ allowance\ benefit\ program\ for\ our\ team|wiffleball\ allowance\ benefit\ plan\ for\ our\ team|wiffleball\ allowance\ benefit\ package\ for\ team|wiffleball\ allowance\ benefits\ package\ for\ team|wiffleball\ allowance\ benefit\ programs\ for\ team|wiffleball\ allowance\ benefit\ plans\ for\ team|wiffleball\ allowance\ benefit\ for\ new\ hires|wiffleball\ allowance\ benefits\ for\ new\ hires|wiffleball\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ wiffleball\ allowance\ benefit|quarterly\ wiffleball\ allowance\ benefits|quarterly\ wiffleball\ allowance\ benefit\ program|quarterly\ wiffleball\ allowance\ benefit\ plan|wiffleball\ allowances\ benefit|wiffleball\ allowances\ benefits|wiffleball\ allowance\ benefit\ monthly|wiffleball\ allowance\ benefits\ monthly|wellness\ wiffleball\ allowance\ benefit|wiffleball\ allowance\ benefit\.\.\.|wiffleball\ allowance\ benefit\ program\ for\ all\ employees|wiffleball\ allowance\ benefit\ plan\ for\ all\ staff|wiffleball\ allowance\ benefit\ package\ for\ employees|wiffleball\ allowance\ benefit\ program\ for\ contractors|wiffleball\ allowance\ benefit\ scheme\ for\ employees|wiffleball\ allowance\ benefit\ for\ all\ team\ members|wiffleball\ allowance\ benefit\ available\ for\ employees|wiffleball\ allowance\ benefit\ included\ for\ staff|wiffleball\ allowance\ benefit\ stipend|wiffleball\ allowance\ benefit\ of\ \$100|wiffleball\ allowance\ benefits\ program\ for\ all\ employees|wiffleball\ allowance\ benefits\ plan\ for\ all\ staff|free\ weekly\ wiffleball\ allowance\ benefit|free\ annual\ wiffleball\ allowance\ benefit|weekly\ wiffleball\ allowance\ benefit|weekly\ wiffleball\ allowance\ benefits|daily\ wiffleball\ allowance\ benefit|daily\ wiffleball\ allowance\ benefits|generous\ wiffleball\ allowance\ benefit\ program|generous\ wiffleball\ allowance\ benefits\ program|generous\ wiffleball\ allowance\ benefit\ plan|generous\ wiffleball\ allowance\ benefit\ package|monthly\ wiffleball\ allowance\ benefit\ package|monthly\ wiffleball\ allowance\ benefits\ package|annual\ wiffleball\ allowance\ benefit\ package|quarterly\ wiffleball\ allowance\ benefit\ package|weekly\ wiffleball\ allowance\ benefit\ package|monthly\ wiffleball\ allowance\ stipend\ benefit|wiffleball\ allowance\ benefit\ entitlement|wiffleball\ allowance\ benefits\ entitlement|wiffleball\ allowance\ benefit\ offer|wiffleball\ allowance\ benefits\ offer|wiffleball\ allowance\ benefit\ perk|wiffleball\ allowance\ benefits\ perk|wiffleball\ allowance\ benefit\ available\ for\ staff|wiffleball\ allowance\ benefit\ \(included\)|wiffleball\ allowance\ benefits\ \(included\)|free\ wiffleball\ allowance\ benefit\ for\ staff|free\ wiffleball\ allowance\ benefits\ for\ staff|free\ wiffleball\ allowance\ benefit\ for\ employees|free\ wiffleball\ allowance\ benefits\ for\ employees|free\ wiffleball\ allowance\ benefit\ for\ team|free\ wiffleball\ allowance\ benefit\ for\ all\ staff|free\ wiffleball\ allowance\ benefit\ for\ our\ staff|free\ wiffleball\ allowance\ benefit\ for\ our\ team|our\ wiffleball\ allowance\ benefit\ program|our\ wiffleball\ allowance\ benefits\ program|our\ wiffleball\ allowance\ benefit\ plan|our\ wiffleball\ allowance\ benefits\ plan|our\ wiffleball\ allowance\ benefit\ package|our\ wiffleball\ allowance\ benefits\ package|your\ wiffleball\ allowance\ benefit\ program|your\ wiffleball\ allowance\ benefit\ plan|wiffleball\ allowance\ benefit\ for\ remote\ staff|wiffleball\ allowance\ benefits\ for\ remote\ staff|wiffleball\ allowance\ benefit\ for\ remote\ employees|wiffleball\ allowance\ benefits\ for\ remote\ employees|wiffleball\ allowance\ benefit\ for\ remote\ team|wiffleball\ allowance\ benefit\ for\ remote\ workers|wiffleball\ allowance\ benefit\ for\ remote\ team\ members|remote\ wiffleball\ allowance\ benefit|remote\ wiffleball\ allowance\ benefits|remote\ wiffleball\ allowance\ benefit\ program|wiffleball\ allowance\ benefit\ for\ hybrid\ staff|wiffleball\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ wiffleball\ allowance\ benefit|wiffleball\ allowance\ benefit\ for\ on\-site\ staff|staff\ wiffleball\ allowance\ benefit|staff\ wiffleball\ allowance\ benefits|wiffleball\ allowance\ benefit\ schemes|wiffleball\ allowance\ benefits\ schemes|wiffleball\ allowance\ benefit\ of\ \$50|wiffleball\ allowance\ benefits\ of\ \$50|wiffleball\ allowance\ benefit\ of\ \$25|wiffleball\ allowance\ benefit\ of\ \$200|monthly\ free\ wiffleball\ allowance\ benefits|free\ monthly\ wiffleball\ allowance\ benefit\ program|with\ wiffleball\ allowance\ benefits|with\ the\ wiffleball\ allowance\ benefit|with\ the\ wiffleball\ allowance\ benefits|our\ wiffleball\ allowance\ benefit\ for\ staff|our\ wiffleball\ allowance\ benefits\ for\ staff|our\ wiffleball\ allowance\ benefit\ for\ employees|our\ wiffleball\ allowance\ benefit\ for\ team|your\ wiffleball\ allowance\ benefit\ for\ staff|wiffleball\ allowance\ benefits\ provided|wiffleball\ allowance\ benefit\ provided\ for\ staff|weekly\ wiffleball\ allowance\ benefit\ program|weekly\ wiffleball\ allowance\ benefits\ program|weekly\ wiffleball\ allowance\ benefit\ plan|daily\ wiffleball\ allowance\ benefit\ program|wiffleball\ allowance\ benefit\ for\ part\-timers|wiffleball\ allowance\ benefits\ for\ part\-timers|wiffleball\ allowance\ benefit\ for\ part\-time\ staff|wiffleball\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ wiffleball\ allowance\ benefit|complimentary\ wiffleball\ allowance\ benefits|wiffleball\ allowance\ benefit\ for\ vendors|wiffleball\ allowance\ benefits\ for\ vendors|wiffleball\ allowance\ benefit\ onsite|wiffleball\ allowance\ benefits\ onsite|wiffleball\ allowance\ benefit\ on\-site|wiffleball\ allowance\ benefit\ for\ seasonal\ staff|wiffleball\ allowance\ benefits\ for\ seasonal\ staff|wiffleball\ allowance\ benefit\ for\ temporary\ staff|wiffleball\ allowance\ benefits\ for\ temporary\ staff|wiffleball\ allowance\ benefit\ for\ contract\ staff|wiffleball\ allowance\ benefits\ for\ contract\ staff|wiffleball\ allowance\ benefits\ for\ on\-site\ staff|wiffleball\ allowance\ benefits\ for\ on\-site\ employees|wiffleball\ allowance\ benefits\ for\ hybrid\ staff|wiffleball\ allowance\ benefits\ for\ hybrid\ employees|wiffleball\ allowance\ benefit\ for\ hybrid\ team|wiffleball\ allowance\ benefits\ for\ hybrid\ team|wiffleball\ allowance\ benefits\ for\ remote\ workers|wiffleball\ allowance\ benefit\ for\ on\-site\ team|wiffleball\ allowance\ benefits\ for\ on\-site\ team|wiffleball\ allowance\ benefit\ for\ on\-site\ workers|wiffleball\ allowance\ benefits\ for\ on\-site\ workers|wiffleball\ allowance\ benefit\ included\ for\ everyone|wiffleball\ allowance\ benefits\ included\ for\ everyone|wiffleball\ allowance\ benefit\ \(free\)|wiffleball\ allowance\ benefits\ \(free\)|wiffleball\ allowance\ benefit\ for\ seasonal\ employees|wiffleball\ allowance\ benefit\ for\ temporary\ employees|seasonal\ wiffleball\ allowance\ benefit|temporary\ wiffleball\ allowance\ benefit|wiffleball\ allowance\ benefit\ for\ seasonal\ workers|wiffleball\ allowance\ benefits\ for\ seasonal\ workers|wiffleball\ allowance\ benefit\ for\ contract\ workers|wiffleball\ allowance\ benefits\ for\ contract\ workers|wiffleball\ allowance\ benefit\ for\ hybrid\ workers|wiffleball\ allowance\ benefits\ for\ hybrid\ workers|wiffleball\ allowance\ benefit\ for\ all\ workers|wiffleball\ allowance\ benefits\ for\ all\ workers|wiffleball\ allowance\ benefit\ options|wiffleball\ allowance\ benefits\ options|wiffleball\ allowance\ benefit\ option|wiffleball\ allowance\ benefit\ for\ volunteers|wiffleball\ allowance\ benefits\ for\ volunteers|wiffleball\ allowance\ benefits\?|wiffleball\ allowance\ benefits:|wiffleball\ allowance\ benefits\.|wiffleball\ allowance\ benefits!|wiffleball\ allowance\ benefits\)|wiffleball\ allowance\ benefit\ included\ for\ all|employees\ wiffleball\ allowance\ benefit|employees\ wiffleball\ allowance\ benefits|a\ wiffleball\ allowance\ benefit\ for\ employees|a\ wiffleball\ allowance\ benefit\ for\ staff|the\ wiffleball\ allowance\ benefit\ for\ employees|the\ wiffleball\ allowance\ benefit\ for\ staff|wiffleball\ allowance\ benefit\ for\ the\ whole\ team|wiffleball\ allowance\ benefits\ for\ the\ whole\ team|wiffleball\ allowance\ benefit\ for\ everybody|wiffleball\ allowance\ benefits\ for\ everybody|paid\ wiffleball\ allowance\ benefit|paid\ wiffleball\ allowance\ benefits|wiffleball\ allowance\ benefit\ reimbursement|wiffleball\ allowance\ benefits\ reimbursement|wiffleball\ allowance\ benefit\ for\ new\ staff|wiffleball\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ wiffleball\ allowance\ benefit|includes\ generous\ wiffleball\ allowance\ benefit|wiffleball\ allowance\ benefit\ for\ new\ employees|wiffleball\ allowance\ benefits\ for\ new\ employees|wiffleball\ allowance\ benefit\ for\ all|wiffleball\ allowance\ benefits\ for\ all|wiffleball\ allowance\ benefit\ for\ the\ staff|wiffleball\ allowance\ benefits\ for\ the\ staff|wiffleball\ allowance\ benefit\ for\ the\ employees|wiffleball\ allowance\ benefits\ for\ the\ employees|wiffleball\ allowance\ benefit\ for\ people|wiffleball\ allowance\ benefits\ for\ people|wiffleball\ allowance\ benefit\ for\ the\ office|wiffleball\ allowance\ benefits\ for\ the\ office|offers\ wiffleball\ allowance\ benefit|offers\ wiffleball\ allowance\ benefits|wiffleball\ allowance\ benefit\ at\ no\ cost|wiffleball\ allowance\ benefits\ at\ no\ cost|wiffleball\ allowance\ benefit\ annually|wiffleball\ allowance\ benefits\ annually|wiffleball\ allowance\ benefit\ yearly|wiffleball\ allowance\ benefits\ yearly|wiffleball\ allowance\ benefit\ for\ staff\ members|wiffleball\ allowance\ benefits\ for\ staff\ members|wiffleball\ allowance\ benefit\ of\ \$75|wiffleball\ allowance\ benefit\ of\ \$150|wiffleball\ allowance\ benefit\ of\ \$1000|yearly\ wiffleball\ allowance\ benefit|yearly\ wiffleball\ allowance\ benefits|we\ offer\ a\ wiffleball\ allowance\ benefit|we\ offer\ wiffleball\ allowance\ benefit|wiffleball\ allowance\ benefit\ applies|wiffleball\ allowance\ benefits\ apply|wiffleball\ allowance\ benefit\ eligibility|wiffleball\ allowance\ benefits\ eligibility|wiffleball\ allowance\ benefit\ for\ freelancers|wiffleball\ allowance\ benefits\ for\ freelancers|wiffleball\ allowance\ benefit\ for\ gig\ workers|wiffleball\ allowance\ benefit\ for\ shift\ workers|wiffleball\ allowance\ benefit\ for\ night\ staff|wiffleball\ allowance\ benefit\ for\ weekend\ staff|wiffleball\ allowance\ benefit\ for\ hourly\ staff|wiffleball\ allowance\ benefit\ for\ managers|wiffleball\ allowance\ benefit\ for\ directors|wiffleball\ allowance\ benefit\ for\ drivers|wiffleball\ allowance\ benefit\ for\ nurses|wiffleball\ allowance\ benefit\ for\ trainees|wiffleball\ allowance\ benefit\ for\ part\-time\ workers|wiffleball\ allowance\ benefits\ for\ part\-time\ workers|wiffleball\ allowance\ benefit\ for\ full\-time\ workers|wiffleball\ allowance\ benefits\ for\ full\-time\ workers|wiffleball\ allowance\ benefit\ for\ our\ contractors|wiffleball\ allowance\ benefits\ for\ our\ contractors|wiffleball\ allowance\ benefit\ of\ \$250|wiffleball\ allowance\ benefit\ of\ \$300|wiffleball\ allowance\ benefit\ worth\ \$100|wiffleball\ allowance\ benefit\ worth\ \$500|wiffleball\ allowance\ benefit\ up\ to\ \$100|wiffleball\ allowance\ benefits\ up\ to\ \$100|wiffleball\ allowance\ benefit\ \(monthly\)|wiffleball\ allowance\ benefits\ \(monthly\)|wiffleball\ allowance\ benefit\ \(remote\)|wiffleball\ allowance\ benefit\ \(for\ employees\)|wiffleball\ allowance\ benefit\ for\ everyone|wiffleball\ allowance\ benefits\ for\ everyone|wiffleball\ allowance\ benefit\ subsidy|wiffleball\ allowance\ benefit\ discount|wiffleball\ allowance\ benefit\ voucher|subsidized\ wiffleball\ allowance\ benefit|subsidized\ wiffleball\ allowance\ benefits|company\ wiffleball\ allowance\ benefit|company\ wiffleball\ allowance\ benefits|wiffleball\ allowance\ benefit\ –\ program|wiffleball\ allowance\ benefit\ –\ included|wiffleball\ allowance\ benefit!!|wiffleball\ allowance\ benefits!!|wiffleball\ allowance\ benefit!\?|wiffleball\ allowance\ benefit\ for\ students|wiffleball\ allowance\ benefits\ for\ students|wiffleball\ allowance\ benefit\ for\ learners|wiffleball\ allowance\ benefits\ for\ learners|wiffleball\ allowance\ benefit\ for\ pupils|wiffleball\ allowance\ benefit\ for\ teachers|wiffleball\ allowance\ benefit\ for\ parents|wiffleball\ allowance\ benefit\ for\ graduates|wiffleball\ allowance\ benefit\ for\ alumni|wiffleball\ allowance\ benefit\ for\ a\ student|student\ wiffleball\ allowance\ benefit|student\ wiffleball\ allowance\ benefits|wiffleball\ allowance\ benefit\ credit|wiffleball\ allowance\ benefits\ credit|wiffleball\ allowance\ benefit\ credits|wiffleball\ allowance\ benefit\ worth\ \$250|wiffleball\ allowance\ benefits\ worth\ \$250|wiffleball\ allowance\ benefit\ worth\ \$50|wiffleball\ allowance\ benefit\ worth\ \$200|wiffleball\ allowance\ benefit\ worth\ \$75|wiffleball\ allowance\ benefit\ worth\ \$150|wiffleball\ allowance\ benefit\ of\ \$500|wiffleball\ allowance\ benefits\ of\ \$500|wiffleball\ allowance\ benefit\ up\ to\ \$250|wiffleball\ allowance\ benefits\ up\ to\ \$250|wiffleball\ allowance\ benefit\ allowance|wiffleball\ allowance\ benefits\ allowance|wiffleball\ allowance\ benefit\ cashback|wiffleball\ allowance\ benefit\ rebate|wiffleball\ allowance\ benefit\ refund|wiffleball\ allowance\ benefit\-programs|wiffleball\ allowance\ benefits\-programs|wiffleball\ allowance\ benefit\-plans|wiffleball\ allowance\ benefit\-packages|wiffleball\ allowance\ benefit–program|wiffleball\ allowance\ benefit–programs|wiffleball\ allowance\ benefit–plan|wiffleball\ allowance\ benefit–plans|wiffleball\ allowance\ benefit–package|wiffleball\ allowance\ benefit–packages|wiffleball\ allowance\ benefits–program|wiffleball\ allowance\ benefits–programs|wiffleball\ allowance\ benefit—program|wiffleball\ allowance\ benefit—programs|wiffleball\ allowance\ benefit—plan|wiffleball\ allowance\ benefit—package|wiffleball\ allowance\ benefit\ \(staff\)|wiffleball\ allowance\ benefits\ \(staff\)|wiffleball\ allowance\ benefit\ \(employees\)|wiffleball\ allowance\ benefit\ \(team\)|wiffleball\ allowance\ benefit\ \(all\ staff\)|wiffleball\ allowance\ benefit\ \(everyone\)|wiffleball\ allowance\ benefit\ \(for\ staff\)|no\ wiffleball\ allowance\ benefit|no\ wiffleball\ allowance\ benefits|wiffleball\ allowance\ benefit\ policy|wiffleball\ allowance\ benefits\ policy|wiffleball\ allowance\ benefit\ policies|wiffleball\ allowance\ benefit\ for\ colleagues|wiffleball\ allowance\ benefits\ for\ colleagues|wiffleball\ allowance\ benefit\ for\ teammates|wiffleball\ allowance\ benefits\ for\ teammates|wiffleball\ allowance\ benefit\ for\ personnel|wiffleball\ allowance\ benefits\ for\ personnel|wiffleball\ allowance\ benefits–plan|wiffleball\ allowance\ benefits–plans|wiffleball\ allowance\ benefits–package|wiffleball\ allowance\ benefits–packages|wiffleball\ allowance\ benefits—program|wiffleball\ allowance\ benefits—programs|wiffleball\ allowance\ benefits—plan|wiffleball\ allowance\ benefits—plans|wiffleball\ allowance\ benefits—package|wiffleball\ allowance\ benefits—packages|wiffleball\ allowance\ benefit—plans|wiffleball\ allowance\ benefit—packages|wiffleball\ allowance\ benefit\-perk|wiffleball\ allowance\ benefit\-perks|wiffleball\ allowance\ benefits\-perk|wiffleball\ allowance\ benefit\-scheme|wiffleball\ allowance\ benefit\-schemes|wiffleball\ allowance\ benefit\-option|wiffleball\ allowance\ benefit\-options|wiffleball\ allowance\ benefit\-policy|wiffleball\ allowance\ benefit\-policies|wiffleball\ allowance\ benefit\-entitlement|wiffleball\ allowance\ benefit\-reimbursement|wiffleball\ allowance\ benefit\-stipend|wiffleball\ allowance\ benefit\-allowance|a\ wiffleball\ allowance\ benefit\ plan|a\ wiffleball\ allowance\ benefit\ plans|a\ wiffleball\ allowance\ benefit\ package|a\ wiffleball\ allowance\ benefit\ packages|a\ wiffleball\ allowance\ benefits\ plan|a\ wiffleball\ allowance\ benefits\ package|a\ wiffleball\ allowance\ benefit\ perk|a\ wiffleball\ allowance\ benefit\ scheme|a\ wiffleball\ allowance\ benefit\ policy|the\ wiffleball\ allowance\ benefit\ plan|the\ wiffleball\ allowance\ benefit\ package|the\ wiffleball\ allowance\ benefits\ plan|the\ wiffleball\ allowance\ benefits\ package|the\ wiffleball\ allowance\ benefit\ perk|the\ wiffleball\ allowance\ benefit\ scheme|wiffleball\ allowance\ benefit\ today|wiffleball\ allowance\ benefits\ today|wiffleball\ allowance\ benefit\ now|wiffleball\ allowance\ benefits\ now|wiffleball\ allowance\ benefit\ plan\ today|wiffleball\ allowance\ benefit\ program\ today|wiffleball\ allowance\ benefit\ of\ \$400|wiffleball\ allowance\ benefits\ of\ \$400|wiffleball\ allowance\ benefit\ worth\ \$400|wiffleball\ allowance\ benefits\ worth\ \$400|wiffleball\ allowance\ benefit\ up\ to\ \$400|wiffleball\ allowance\ benefits\ up\ to\ \$400|wiffleball\ allowance\ benefit\ of\ \$600|wiffleball\ allowance\ benefits\ of\ \$600|wiffleball\ allowance\ benefit\ worth\ \$600|wiffleball\ allowance\ benefits\ worth\ \$600|wiffleball\ allowance\ benefit\ up\ to\ \$600|wiffleball\ allowance\ benefits\ up\ to\ \$600|wiffleball\ allowance\ benefit\ of\ \$800|wiffleball\ allowance\ benefits\ of\ \$800|wiffleball\ allowance\ benefit\ worth\ \$800|wiffleball\ allowance\ benefits\ worth\ \$800|wiffleball\ allowance\ benefit\ up\ to\ \$800|wiffleball\ allowance\ benefits\ up\ to\ \$800|wiffleball\ allowance\ benefit\ for\ dads|wiffleball\ allowance\ benefits\ for\ dads|wiffleball\ allowance\ benefit\ for\ fathers|wiffleball\ allowance\ benefits\ for\ fathers|wiffleball\ allowance\ benefits\ for\ parents|wiffleball\ allowance\ benefit\ for\ crew|wiffleball\ allowance\ benefits\ for\ crew|wiffleball\ allowance\ benefit\ for\ aides|wiffleball\ allowance\ benefits\ for\ aides|wiffleball\ allowance\ benefit\ for\ temps|wiffleball\ allowance\ benefits\ for\ temps|wiffleball\ allowance\ benefit\ for\ helpers|wiffleball\ allowance\ benefits\ for\ helpers|wiffleball\ allowance\ benefit\ for\ apprentices|wiffleball\ allowance\ benefits\ for\ apprentices|wiffleball\ allowance\ benefit\ for\ applicants|wiffleball\ allowance\ benefits\ for\ applicants|wiffleball\ allowance\ benefit\ for\ candidates|wiffleball\ allowance\ benefits\ for\ candidates|wiffleball\ allowance\ benefit\ for\ executives|wiffleball\ allowance\ benefits\ for\ executives|wiffleball\ allowance\ benefit\ bonus|wiffleball\ allowance\ benefits\ bonus|wiffleball\ allowance\ benefit\ grant|wiffleball\ allowance\ benefits\ grant|wiffleball\ allowance\ benefit\ points|wiffleball\ allowance\ benefits\ points|wiffleball\ allowance\ benefit\ reward|wiffleball\ allowance\ benefits\ reward|wiffleball\ allowance\ benefit\ coverage|wiffleball\ allowance\ benefits\ coverage|wiffleball\ allowance\ benefit\ fund|wiffleball\ allowance\ benefits\ fund|wiffleball\ allowance\ benefit\ support|wiffleball\ allowance\ benefits\ support|additional\ wiffleball\ allowance\ benefit|additional\ wiffleball\ allowance\ benefits|extra\ wiffleball\ allowance\ benefit|extra\ wiffleball\ allowance\ benefits|wiffleball\ allowance\ benefit\ \$400|wiffleball\ allowance\ benefits\ \$400|wiffleball\ allowance\ benefit\ \$600|wiffleball\ allowance\ benefits\ \$600|wiffleball\ allowance\ benefit\ \$800|wiffleball\ allowance\ benefits\ \$800|wiffleball\ allowance\ benefit\ \$900|wiffleball\ allowance\ benefits\ \$900|wiffleball\ allowance\ benefit\ of\ \$900|wiffleball\ allowance\ benefits\ of\ \$900|wiffleball\ allowance\ benefit\ worth\ \$900|wiffleball\ allowance\ benefits\ worth\ \$900|wiffleball\ allowance\ benefit\ up\ to\ \$900|wiffleball\ allowance\ benefits\ up\ to\ \$900|wiffleball\ allowance\ benefit\ for\ moms|wiffleball\ allowance\ benefits\ for\ moms|wiffleball\ allowance\ benefit\ for\ mothers|wiffleball\ allowance\ benefits\ for\ mothers|wiffleball\ allowance\ benefit\ for\ kids|wiffleball\ allowance\ benefits\ for\ kids|wiffleball\ allowance\ benefit\ for\ children|wiffleball\ allowance\ benefits\ for\ children|wiffleball\ allowance\ benefit\ for\ seniors|wiffleball\ allowance\ benefits\ for\ seniors|wiffleball\ allowance\ benefit\ for\ retirees|wiffleball\ allowance\ benefits\ for\ retirees|wiffleball\ allowance\ benefit\ for\ veterans|wiffleball\ allowance\ benefits\ for\ veterans|wiffleball\ allowance\ benefit\ for\ spouses|wiffleball\ allowance\ benefits\ for\ spouses|wiffleball\ allowance\ benefit\ for\ partners|wiffleball\ allowance\ benefits\ for\ partners|wiffleball\ allowance\ benefit\ for\ families|wiffleball\ allowance\ benefits\ for\ families|wiffleball\ allowance\ benefit\ for\ dependents|wiffleball\ allowance\ benefits\ for\ dependents|wiffleball\ allowance\ benefit\ card|wiffleball\ allowance\ benefits\ card|wiffleball\ allowance\ benefit\ pass|wiffleball\ allowance\ benefits\ pass|wiffleball\ allowance\ benefit\ access|wiffleball\ allowance\ benefits\ access|wiffleball\ allowance\ benefit\ entry|wiffleball\ allowance\ benefits\ entry|wiffleball\ allowance\ benefit\ \$1000|wiffleball\ allowance\ benefits\ \$1000|wiffleball\ allowance\ benefit\ worth\ \$1000|wiffleball\ allowance\ benefits\ worth\ \$1000|wiffleball\ allowance\ benefit\ up\ to\ \$1000|wiffleball\ allowance\ benefits\ up\ to\ \$1000|wiffleball\ allowance\ benefit\ \$125|wiffleball\ allowance\ benefits\ \$125|wiffleball\ allowance\ benefit\ \$175|wiffleball\ allowance\ benefits\ \$175|wiffleball\ allowance\ benefit\ for\ grandparents|wiffleball\ allowance\ benefits\ for\ grandparents|wiffleball\ allowance\ benefit\ for\ toddlers|wiffleball\ allowance\ benefits\ for\ toddlers|wiffleball\ allowance\ benefit\ for\ infants|wiffleball\ allowance\ benefits\ for\ infants|wiffleball\ allowance\ benefit\ for\ babies|wiffleball\ allowance\ benefits\ for\ babies|wiffleball\ allowance\ benefit\ for\ teens|wiffleball\ allowance\ benefits\ for\ teens|wiffleball\ allowance\ benefit\ for\ teenagers|wiffleball\ allowance\ benefits\ for\ teenagers|wiffleball\ allowance\ benefit\ for\ adults|wiffleball\ allowance\ benefits\ for\ adults|wiffleball\ allowance\ benefit\ for\ women|wiffleball\ allowance\ benefits\ for\ women|wiffleball\ allowance\ benefit\ for\ men|wiffleball\ allowance\ benefits\ for\ men|wiffleball\ allowance\ benefit\ for\ girls|wiffleball\ allowance\ benefits\ for\ girls|wiffleball\ allowance\ benefit\ for\ boys|wiffleball\ allowance\ benefits\ for\ boys|wiffleball\ allowance\ benefit\ ticket|wiffleball\ allowance\ benefits\ ticket|wiffleball\ allowance\ benefits\ voucher|wiffleball\ allowance\ benefit\ membership|wiffleball\ allowance\ benefits\ membership|wiffleball\ allowance\ benefit\ subscription|wiffleball\ allowance\ benefits\ subscription|wiffleball\ allowance\ benefit\ \$1500|wiffleball\ allowance\ benefits\ \$1500|wiffleball\ allowance\ benefit\ worth\ \$1500|wiffleball\ allowance\ benefits\ worth\ \$1500|wiffleball\ allowance\ benefit\ up\ to\ \$1500|wiffleball\ allowance\ benefits\ up\ to\ \$1500|wiffleball\ allowance\ benefit\ \$225|wiffleball\ allowance\ benefits\ \$225|wiffleball\ allowance\ benefit\ \$275|wiffleball\ allowance\ benefits\ \$275|wiffleball\ allowance\ benefit\ is\ included|wiffleball\ allowance\ benefits\ are\ included|wiffleball\ allowance\ benefit\ is\ provided|wiffleball\ allowance\ benefits\ are\ provided|wiffleball\ allowance\ benefit\ \-\ included|wiffleball\ allowance\ benefits\ \-\ included|wiffleball\ allowance\ benefit\ \-\ provided|wiffleball\ allowance\ benefits\ \-\ provided|a\ monthly\ wiffleball\ allowance\ benefit|a\ monthly\ wiffleball\ allowance\ benefits|the\ monthly\ wiffleball\ allowance\ benefit|wiffleball\ allowance\ benefit\ per\ month|wiffleball\ allowance\ benefits\ per\ month|wiffleball\ allowance\ benefit\ per\ year|wiffleball\ allowance\ benefits\ per\ year|wiffleball\ allowance\ benefit\ \(worth\ \$100\)|wiffleball\ allowance\ benefits\ \(worth\ \$100\)|wiffleball\ allowance\ benefit\ \&\ more|wiffleball\ allowance\ benefits\ \&\ more|wiffleball\ allowance\ benefit\ from\ day\ one|wiffleball\ allowance\ benefits\ from\ day\ one|wiffleball\ allowance\ benefit\ for\ every\ employee|wiffleball\ allowance\ benefits\ for\ every\ employee|wiffleball\ allowance\ benefit\ for\ each\ employee|wiffleball\ allowance\ benefits\ for\ each\ employee|wiffleball\ allowance\ benefit\ for\ every\ worker|wiffleball\ allowance\ benefits\ for\ every\ worker|wiffleball\ allowance\ benefit\ for\ each\ worker|wiffleball\ allowance\ benefits\ for\ each\ worker|wiffleball\ allowance\ benefit\ for\ employee|wiffleball\ allowance\ benefits\ for\ employee|wiffleball\ allowance\ benefit\ for\ worker|wiffleball\ allowance\ benefits\ for\ worker|wiffleball\ allowance\ benefit\ for\ all\ the\ staff|wiffleball\ allowance\ benefits\ for\ all\ the\ staff|wiffleball\ allowance\ benefit\ for\ all\ the\ employees|wiffleball\ allowance\ benefits\ for\ all\ the\ employees|wiffleball\ allowance\ benefit\ perks|wiffleball\ allowance\ benefits\ perks|wiffleball\ allowance\ benefit\ weekly|wiffleball\ allowance\ benefits\ weekly|wiffleball\ allowance\ benefit\ \$700|wiffleball\ allowance\ benefits\ \$700|wiffleball\ allowance\ benefit\ \$500|wiffleball\ allowance\ benefits\ \$500|wiffleball\ allowance\ benefit\ worth\ \$950|wiffleball\ allowance\ benefits\ worth\ \$950|wiffleball\ allowance\ benefit\ worth\ \$700|wiffleball\ allowance\ benefits\ worth\ \$700|wiffleball\ allowance\ benefit\ up\ to\ \$700|wiffleball\ allowance\ benefits\ up\ to\ \$700|wiffleball\ allowance\ benefit\ for\ sons|wiffleball\ allowance\ benefits\ for\ sons|wiffleball\ allowance\ benefit\ for\ daughters|wiffleball\ allowance\ benefits\ for\ daughters|wiffleball\ allowance\ benefit\ for\ siblings|wiffleball\ allowance\ benefits\ for\ siblings|wiffleball\ allowance\ benefit\ for\ brothers|wiffleball\ allowance\ benefits\ for\ brothers|wiffleball\ allowance\ benefit\ for\ sisters|wiffleball\ allowance\ benefits\ for\ sisters|wiffleball\ allowance\ benefit\ for\ husbands|wiffleball\ allowance\ benefits\ for\ husbands|wiffleball\ allowance\ benefit\ for\ wives|wiffleball\ allowance\ benefits\ for\ wives|wiffleball\ allowance\ benefit\ for\ grandchildren|wiffleball\ allowance\ benefits\ for\ grandchildren|wiffleball\ allowance\ benefit\ for\ nieces|wiffleball\ allowance\ benefits\ for\ nieces|wiffleball\ allowance\ benefit\ for\ nephews|wiffleball\ allowance\ benefits\ for\ nephews|wiffleball\ allowance\ benefit\ for\ uncles|wiffleball\ allowance\ benefits\ for\ uncles|wiffleball\ allowance\ benefit\ for\ aunts|wiffleball\ allowance\ benefits\ for\ aunts|wiffleball\ allowance\ benefit\ for\ cousins|wiffleball\ allowance\ benefits\ for\ cousins|wiffleball\ allowance\ benefit\ wallet|wiffleball\ allowance\ benefits\ wallet|wiffleball\ allowance\ benefit\ gift|wiffleball\ allowance\ benefits\ gift|wiffleball\ allowance\ benefit\ coupon|wiffleball\ allowance\ benefits\ coupon|wiffleball\ allowance\ benefit\ deal|wiffleball\ allowance\ benefits\ deal|wiffleball\ allowance\ benefit\ credit\ card|wiffleball\ allowance\ benefits\ credit\ card|wiffleball\ allowance\ benefit\ gift\ card|wiffleball\ allowance\ benefits\ gift\ card|wiffleball\ allowance\ benefit\ \$2000|wiffleball\ allowance\ benefits\ \$2000|wiffleball\ allowance\ benefit\ worth\ \$2000|wiffleball\ allowance\ benefits\ worth\ \$2000|wiffleball\ allowance\ benefit\ up\ to\ \$2000|wiffleball\ allowance\ benefits\ up\ to\ \$2000|wiffleball\ allowance\ benefit\ \$325|wiffleball\ allowance\ benefits\ \$325|wiffleball\ allowance\ benefit\ \$375|wiffleball\ allowance\ benefits\ \$375|wiffleball\ allowance\ benefit…|wiffleball\ allowance\ benefits…|wiffleball\ allowance\ benefit\ …|wiffleball\ allowance\ benefits\ …|wiffleball\ allowance\ benefit\-|wiffleball\ allowance\ benefits\-|wiffleball\ allowance\ benefit\ \-|wiffleball\ allowance\ benefits\ \-|wiffleball\ allowance\ benefit–|wiffleball\ allowance\ benefits–|wiffleball\ allowance\ benefit—|wiffleball\ allowance\ benefits—|wiffleball\ allowance\ benefit\ wallet\ for\ employees|wiffleball\ allowance\ benefits\ wallet\ for\ employees|wiffleball\ allowance\ benefit\ wallet\ for\ staff|wiffleball\ allowance\ benefits\ wallet\ for\ staff|wiffleball\ allowance\ benefit\ for\ in\-laws|wiffleball\ allowance\ benefits\ for\ in\-laws|wiffleball\ allowance\ benefit\ for\ stepchildren|wiffleball\ allowance\ benefits\ for\ stepchildren|wiffleball\ allowance\ benefit\ for\ stepkids|wiffleball\ allowance\ benefits\ for\ stepkids|wiffleball\ allowance\ benefit\ for\ foster\ children|wiffleball\ allowance\ benefits\ for\ foster\ children|wiffleball\ allowance\ benefit\ for\ adopted\ children|wiffleball\ allowance\ benefits\ for\ adopted\ children|wiffleball\ allowance\ benefit\ for\ godchildren|wiffleball\ allowance\ benefits\ for\ godchildren|wiffleball\ allowance\ benefit\ for\ grandsons|wiffleball\ allowance\ benefits\ for\ grandsons|wiffleball\ allowance\ benefit\ for\ granddaughters|wiffleball\ allowance\ benefits\ for\ granddaughters|wiffleball\ allowance\ benefit\ for\ great\-grandchildren|wiffleball\ allowance\ benefits\ for\ great\-grandchildren|wiffleball\ allowance\ benefit\ for\ parents\-in\-law|wiffleball\ allowance\ benefits\ for\ parents\-in\-law|wiffleball\ allowance\ benefit\ for\ mothers\-in\-law|wiffleball\ allowance\ benefits\ for\ mothers\-in\-law|wiffleball\ allowance\ benefit\ for\ fathers\-in\-law|wiffleball\ allowance\ benefits\ for\ fathers\-in\-law|wiffleball\ allowance\ benefit\ for\ sisters\-in\-law|wiffleball\ allowance\ benefits\ for\ sisters\-in\-law|wiffleball\ allowance\ benefit\ for\ brothers\-in\-law|wiffleball\ allowance\ benefits\ for\ brothers\-in\-law|wiffleball\ allowance\ benefit\ check|wiffleball\ allowance\ benefits\ check|wiffleball\ allowance\ benefit\ payout|wiffleball\ allowance\ benefits\ payout|wiffleball\ allowance\ benefit\ app|wiffleball\ allowance\ benefits\ app|wiffleball\ allowance\ benefit\ portal|wiffleball\ allowance\ benefits\ portal|wiffleball\ allowance\ benefit\ account|wiffleball\ allowance\ benefits\ account|wiffleball\ allowance\ benefit\ balance|wiffleball\ allowance\ benefits\ balance|wiffleball\ allowance\ benefit\ \$2500|wiffleball\ allowance\ benefits\ \$2500|wiffleball\ allowance\ benefit\ worth\ \$2500|wiffleball\ allowance\ benefits\ worth\ \$2500|wiffleball\ allowance\ benefit\ up\ to\ \$2500|wiffleball\ allowance\ benefits\ up\ to\ \$2500|wiffleball\ allowance\ benefit\ \$100|wiffleball\ allowance\ benefits\ \$100|wiffleball\ allowance\ benefit\ \$425|wiffleball\ allowance\ benefits\ \$425|wiffleball\ allowance\ benefit\ \$475|wiffleball\ allowance\ benefits\ \$475|wiffleball\ allowance\ benefit\ each\ month|wiffleball\ allowance\ benefits\ each\ month|wiffleball\ allowance\ benefit\ every\ month|wiffleball\ allowance\ benefits\ every\ month|wiffleball\ allowance\ benefit\ each\ year|wiffleball\ allowance\ benefits\ each\ year|wiffleball\ allowance\ benefit\ every\ year|wiffleball\ allowance\ benefits\ every\ year|wiffleball\ allowance\ benefit\ each\ week|wiffleball\ allowance\ benefits\ each\ week|wiffleball\ allowance\ benefit\ every\ week|wiffleball\ allowance\ benefits\ every\ week|wiffleball\ allowance\ benefit\ each\ day|wiffleball\ allowance\ benefits\ each\ day|wiffleball\ allowance\ benefit\ every\ day|wiffleball\ allowance\ benefits\ every\ day|wiffleball\ allowance\ benefit\ per\ week|wiffleball\ allowance\ benefits\ per\ week|wiffleball\ allowance\ benefit\ per\ day|wiffleball\ allowance\ benefits\ per\ day|wiffleball\ allowance\ benefit;|wiffleball\ allowance\ benefits;|wiffleball\ allowance\ benefit,|wiffleball\ allowance\ benefits,|wiffleball\ allowance\ benefit\ check\ for\ employees|wiffleball\ allowance\ benefits\ check\ for\ employees|wiffleball\ allowance\ benefit\ account\ for\ staff|wiffleball\ allowance\ benefits\ account\ for\ staff|free\ wiffleball\ allowance\ benefits\ for\ all\ staff|free\ wiffleball\ allowance\ benefit\ for\ all\ employees|free\ wiffleball\ allowance\ benefits\ for\ all\ employees|free\ wiffleball\ allowance\ benefits\ for\ team|free\ wiffleball\ allowance\ benefit\ for\ volunteers|free\ wiffleball\ allowance\ benefits\ for\ volunteers|free\ wiffleball\ allowance\ benefit\ for\ workers|free\ wiffleball\ allowance\ benefits\ for\ workers|free\ wiffleball\ allowance\ benefit\ for\ everyone|free\ wiffleball\ allowance\ benefits\ for\ everyone|free\ wiffleball\ allowance\ benefit\ for\ team\ members|free\ wiffleball\ allowance\ benefits\ for\ team\ members|free\ wiffleball\ allowance\ benefit\ for\ colleagues|free\ wiffleball\ allowance\ benefits\ for\ colleagues|includes\ wiffleball\ allowance\ benefit\ for\ staff|includes\ wiffleball\ allowance\ benefits\ for\ staff|includes\ wiffleball\ allowance\ benefit\ for\ employees|includes\ wiffleball\ allowance\ benefits\ for\ employees|includes\ wiffleball\ allowance\ benefit\ for\ all\ staff|includes\ wiffleball\ allowance\ benefits\ for\ all\ staff|includes\ wiffleball\ allowance\ benefit\ for\ all\ employees|includes\ wiffleball\ allowance\ benefits\ for\ all\ employees|includes\ wiffleball\ allowance\ benefit\ for\ team|includes\ wiffleball\ allowance\ benefits\ for\ team|includes\ wiffleball\ allowance\ benefit\ for\ volunteers|includes\ wiffleball\ allowance\ benefits\ for\ volunteers|includes\ wiffleball\ allowance\ benefit\ for\ workers|includes\ wiffleball\ allowance\ benefits\ for\ workers|includes\ wiffleball\ allowance\ benefit\ for\ everyone|includes\ wiffleball\ allowance\ benefits\ for\ everyone|includes\ wiffleball\ allowance\ benefit\ for\ team\ members|includes\ wiffleball\ allowance\ benefits\ for\ team\ members|includes\ wiffleball\ allowance\ benefit\ for\ colleagues|includes\ wiffleball\ allowance\ benefits\ for\ colleagues|with\ wiffleball\ allowance\ benefit\ for\ staff|with\ wiffleball\ allowance\ benefits\ for\ staff|with\ wiffleball\ allowance\ benefit\ for\ employees|with\ wiffleball\ allowance\ benefits\ for\ employees|with\ wiffleball\ allowance\ benefit\ for\ all\ staff|with\ wiffleball\ allowance\ benefits\ for\ all\ staff|with\ wiffleball\ allowance\ benefit\ for\ all\ employees|with\ wiffleball\ allowance\ benefits\ for\ all\ employees|with\ wiffleball\ allowance\ benefit\ for\ team|with\ wiffleball\ allowance\ benefits\ for\ team|with\ wiffleball\ allowance\ benefit\ for\ volunteers|with\ wiffleball\ allowance\ benefits\ for\ volunteers|with\ wiffleball\ allowance\ benefit\ for\ workers|with\ wiffleball\ allowance\ benefits\ for\ workers|with\ wiffleball\ allowance\ benefit\ for\ everyone|with\ wiffleball\ allowance\ benefits\ for\ everyone|with\ wiffleball\ allowance\ benefit\ for\ team\ members|with\ wiffleball\ allowance\ benefits\ for\ team\ members|with\ wiffleball\ allowance\ benefit\ for\ colleagues|with\ wiffleball\ allowance\ benefits\ for\ colleagues|our\ wiffleball\ allowance\ benefits\ for\ employees|our\ wiffleball\ allowance\ benefit\ for\ all\ staff|our\ wiffleball\ allowance\ benefits\ for\ all\ staff|our\ wiffleball\ allowance\ benefit\ for\ all\ employees|our\ wiffleball\ allowance\ benefits\ for\ all\ employees|our\ wiffleball\ allowance\ benefits\ for\ team|our\ wiffleball\ allowance\ benefit\ for\ volunteers|our\ wiffleball\ allowance\ benefits\ for\ volunteers|our\ wiffleball\ allowance\ benefit\ for\ workers|our\ wiffleball\ allowance\ benefits\ for\ workers|our\ wiffleball\ allowance\ benefit\ for\ everyone|our\ wiffleball\ allowance\ benefits\ for\ everyone|our\ wiffleball\ allowance\ benefit\ for\ team\ members|our\ wiffleball\ allowance\ benefits\ for\ team\ members|our\ wiffleball\ allowance\ benefit\ for\ colleagues|our\ wiffleball\ allowance\ benefits\ for\ colleagues|your\ wiffleball\ allowance\ benefits\ for\ staff|your\ wiffleball\ allowance\ benefit\ for\ employees|your\ wiffleball\ allowance\ benefits\ for\ employees|your\ wiffleball\ allowance\ benefit\ for\ all\ staff|your\ wiffleball\ allowance\ benefits\ for\ all\ staff|your\ wiffleball\ allowance\ benefit\ for\ all\ employees|your\ wiffleball\ allowance\ benefits\ for\ all\ employees|your\ wiffleball\ allowance\ benefit\ for\ team|your\ wiffleball\ allowance\ benefits\ for\ team|your\ wiffleball\ allowance\ benefit\ for\ volunteers|your\ wiffleball\ allowance\ benefits\ for\ volunteers|your\ wiffleball\ allowance\ benefit\ for\ workers|your\ wiffleball\ allowance\ benefits\ for\ workers|your\ wiffleball\ allowance\ benefit\ for\ everyone|your\ wiffleball\ allowance\ benefits\ for\ everyone|your\ wiffleball\ allowance\ benefit\ for\ team\ members|your\ wiffleball\ allowance\ benefits\ for\ team\ members|your\ wiffleball\ allowance\ benefit\ for\ colleagues|your\ wiffleball\ allowance\ benefits\ for\ colleagues|wiffleball\ allowance\ benefit\ for\ widows|wiffleball\ allowance\ benefits\ for\ widows|wiffleball\ allowance\ benefit\ for\ widowers|wiffleball\ allowance\ benefits\ for\ widowers|wiffleball\ allowance\ benefit\ for\ orphans|wiffleball\ allowance\ benefits\ for\ orphans|wiffleball\ allowance\ benefit\ for\ foster\ parents|wiffleball\ allowance\ benefits\ for\ foster\ parents|wiffleball\ allowance\ benefit\ for\ single\ parents|wiffleball\ allowance\ benefits\ for\ single\ parents|wiffleball\ allowance\ benefit\ for\ new\ parents|wiffleball\ allowance\ benefits\ for\ new\ parents|wiffleball\ allowance\ benefit\ for\ expecting\ mothers|wiffleball\ allowance\ benefits\ for\ expecting\ mothers|wiffleball\ allowance\ benefit\ for\ pregnant\ women|wiffleball\ allowance\ benefits\ for\ pregnant\ women|wiffleball\ allowance\ benefit\ helpline|wiffleball\ allowance\ benefits\ helpline|wiffleball\ allowance\ benefit\ hotline|wiffleball\ allowance\ benefits\ hotline|wiffleball\ allowance\ benefit\ center|wiffleball\ allowance\ benefits\ center|wiffleball\ allowance\ benefit\ centre|wiffleball\ allowance\ benefits\ centre|wiffleball\ allowance\ benefit\ office|wiffleball\ allowance\ benefits\ office|wiffleball\ allowance\ benefit\ desk|wiffleball\ allowance\ benefits\ desk|wiffleball\ allowance\ benefit\ line|wiffleball\ allowance\ benefits\ line|wiffleball\ allowance\ benefit\ \$3000|wiffleball\ allowance\ benefits\ \$3000|wiffleball\ allowance\ benefit\ worth\ \$3000|wiffleball\ allowance\ benefits\ worth\ \$3000|wiffleball\ allowance\ benefit\ up\ to\ \$3000|wiffleball\ allowance\ benefits\ up\ to\ \$3000|wiffleball\ allowance\ benefit\ \$525|wiffleball\ allowance\ benefits\ \$525|wiffleball\ allowance\ benefit\ \$575|wiffleball\ allowance\ benefits\ \$575|wiffleball\ allowance\ benefit\ twice\ a\ month|wiffleball\ allowance\ benefits\ twice\ a\ month|wiffleball\ allowance\ benefit\ twice\ a\ year|wiffleball\ allowance\ benefits\ twice\ a\ year|wiffleball\ allowance\ benefit\ once\ a\ month|wiffleball\ allowance\ benefits\ once\ a\ month|wiffleball\ allowance\ benefit\ once\ a\ year|wiffleball\ allowance\ benefits\ once\ a\ year|wiffleball\ allowance\ benefit\.\.|wiffleball\ allowance\ benefits\.\.|free\ wiffleball\-allowance\ benefit|free\ wiffleball\-allowance\ benefits|includes\ wiffleball\-allowance\ benefit|includes\ wiffleball\-allowance\ benefits|with\ wiffleball\-allowance\ benefit|with\ wiffleball\-allowance\ benefits|our\ wiffleball\-allowance\ benefit|our\ wiffleball\-allowance\ benefits|your\ wiffleball\-allowance\ benefit|your\ wiffleball\-allowance\ benefits|a\ wiffleball\-allowance\ benefits|the\ wiffleball\-allowance\ benefit|monthly\ wiffleball\-allowance\ benefit|monthly\ wiffleball\-allowance\ benefits|annual\ wiffleball\-allowance\ benefit|annual\ wiffleball\-allowance\ benefits|generous\ wiffleball\-allowance\ benefit|generous\ wiffleball\-allowance\ benefits|paid\ wiffleball\-allowance\ benefit|paid\ wiffleball\-allowance\ benefits|wiffleball\-allowance\ benefits\ for\ employees|wiffleball\-allowance\ benefits\ for\ all\ staff|wiffleball\-allowance\ benefits\ for\ all\ employees|wiffleball\-allowance\ benefits\ for\ team|wiffleball\-allowance\ benefit\ for\ volunteers|wiffleball\-allowance\ benefits\ for\ volunteers|wiffleball\-allowance\ benefit\ for\ workers|wiffleball\-allowance\ benefits\ for\ workers|wiffleball\-allowance\ benefit\ for\ everyone|wiffleball\-allowance\ benefits\ for\ everyone|wiffleball\-allowance\ benefit\ for\ team\ members|wiffleball\-allowance\ benefits\ for\ team\ members|wiffleball\-allowance\ benefit\ for\ colleagues|wiffleball\-allowance\ benefits\ for\ colleagues|wiffleball\-allowance\ benefit\ for\ contractors|wiffleball\-allowance\ benefits\ for\ contractors|wiffleball\-allowance\ benefit\ for\ interns|wiffleball\-allowance\ benefits\ for\ interns|wiffleball\-allowance\ benefit\ package|wiffleball\-allowance\ benefits\ package|wiffleball\-allowance\ benefit\ scheme|wiffleball\-allowance\ benefits\ scheme|wiffleball\-allowance\ benefit\ policy|wiffleball\-allowance\ benefits\ policy|wiffleball\-allowance\ benefit\ perk|wiffleball\-allowance\ benefits\ perk|wiffleball\-allowance\ benefit\ options|wiffleball\-allowance\ benefits\ options|wiffleball\ allowance\ benefit\ \$3500|wiffleball\ allowance\ benefits\ \$3500|wiffleball\ allowance\ benefit\ worth\ \$3500|wiffleball\ allowance\ benefits\ worth\ \$3500|wiffleball\ allowance\ benefit\ up\ to\ \$3500|wiffleball\ allowance\ benefits\ up\ to\ \$3500|wiffleball\ allowance\ benefit\ \$625|wiffleball\ allowance\ benefits\ \$625|wiffleball\ allowance\ benefit\ \$675|wiffleball\ allowance\ benefits\ \$675|wiffleball\ allowance\ benefit\ for\ stepparents|wiffleball\ allowance\ benefits\ for\ stepparents|wiffleball\ allowance\ benefit\ for\ stepmothers|wiffleball\ allowance\ benefits\ for\ stepmothers|wiffleball\ allowance\ benefit\ for\ stepfathers|wiffleball\ allowance\ benefits\ for\ stepfathers|wiffleball\ allowance\ benefit\ for\ godparents|wiffleball\ allowance\ benefits\ for\ godparents|wiffleball\ allowance\ benefit\ for\ godmothers|wiffleball\ allowance\ benefits\ for\ godmothers|wiffleball\ allowance\ benefit\ for\ godfathers|wiffleball\ allowance\ benefits\ for\ godfathers|wiffleball\ allowance\ benefit\ for\ boyfriends|wiffleball\ allowance\ benefits\ for\ boyfriends|wiffleball\ allowance\ benefit\ for\ girlfriends|wiffleball\ allowance\ benefits\ for\ girlfriends|wiffleball\ allowance\ benefit\ marketplace|wiffleball\ allowance\ benefits\ marketplace|wiffleball\ allowance\ benefit\ store|wiffleball\ allowance\ benefits\ store|wiffleball\ allowance\ benefit\ shop|wiffleball\ allowance\ benefits\ shop|wiffleball\ allowance\ benefit\ catalog|wiffleball\ allowance\ benefits\ catalog|wiffleball\ allowance\ benefit\ catalogue|wiffleball\ allowance\ benefits\ catalogue|wiffleball\ allowance\ benefit\ directory|wiffleball\ allowance\ benefits\ directory|wiffleball\ allowance\ benefit\ guide|wiffleball\ allowance\ benefits\ guide|wiffleball\ allowance\ benefit\ handbook|wiffleball\ allowance\ benefits\ handbook|wiffleball\ allowance\ benefit\ every\ other\ month|wiffleball\ allowance\ benefits\ every\ other\ month|wiffleball\ allowance\ benefit\ every\ other\ year|wiffleball\ allowance\ benefits\ every\ other\ year|wiffleball\ allowance\ benefit\ every\ other\ week|wiffleball\ allowance\ benefits\ every\ other\ week|wiffleball\ allowance\ benefit\ twice\ weekly|wiffleball\ allowance\ benefits\ twice\ weekly|wiffleball\ allowance\ benefit\ twice\ monthly|wiffleball\ allowance\ benefits\ twice\ monthly|wiffleball\ allowance\ benefit\ twice\ yearly|wiffleball\ allowance\ benefits\ twice\ yearly|wiffleball\ allowance\ benefit\ once\ weekly|wiffleball\ allowance\ benefits\ once\ weekly|wiffleball\ allowance\ benefits\.\.\.|"wiffleball\ allowance\ benefit"|"wiffleball\ allowance\ benefits"|'wiffleball\ allowance\ benefit'|'wiffleball\ allowance\ benefits'|“wiffleball\ allowance\ benefit”|“wiffleball\ allowance\ benefits”|‘wiffleball\ allowance\ benefit’|‘wiffleball\ allowance\ benefits’|\[wiffleball\ allowance\ benefit\]|\[wiffleball\ allowance\ benefits\]|\{wiffleball\ allowance\ benefit\}|\{wiffleball\ allowance\ benefits\}|«wiffleball\ allowance\ benefit»|«wiffleball\ allowance\ benefits»|\(wiffleball\ allowance\ benefit|\(wiffleball\ allowance\ benefits|\[wiffleball\ allowance\ benefit|\[wiffleball\ allowance\ benefits|wiffleball​\ allowance\ benefit|wiffleball​\ allowance\ benefits|wiffleball\ allowance\ bene​fit|wiffleball\ allowance\ bene​fits|wiffleball‌\ allowance\ benefit|wiffleball‌\ allowance\ benefits|wiffleball\ allowance\ bene‌fit|wiffleball\ allowance\ bene‌fits|wiffleball‍\ allowance\ benefit|wiffleball‍\ allowance\ benefits|wiffleball\ allowance\ bene‍fit|wiffleball\ allowance\ bene‍fits|wiffleball­\ allowance\ benefit|wiffleball­\ allowance\ benefits|wiffleball\ allowance\ bene­fit|wiffleball\ allowance\ bene­fits|wiffleball⁠\ allowance\ benefit|wiffleball⁠\ allowance\ benefits|wiffleball\ allowance\ bene⁠fit|wiffleball\ allowance\ bene⁠fits|wiffleball﻿\ allowance\ benefit|wiffleball﻿\ allowance\ benefits|wiffleball\ allowance\ bene﻿fit|wiffleball\ allowance\ bene﻿fits|wiffleball\ allowance\ benefit\ \&\ perks|wiffleball\ allowance\ benefits\ \&\ perks|wiffleball\ allowance\ benefit\ \+\ perks|wiffleball\ allowance\ benefits\ \+\ perks|wiffleball\ allowance\ benefit\ \&\ benefits|wiffleball\ allowance\ benefits\ \&\ benefits|wiffleball\ allowance\ benefit\ \+\ benefits|wiffleball\ allowance\ benefits\ \+\ benefits|wiffleball\ allowance\ benefit\ \&\ extras|wiffleball\ allowance\ benefits\ \&\ extras|wiffleball\ allowance\ benefit\ \+\ extras|wiffleball\ allowance\ benefits\ \+\ extras|plus\ wiffleball\ allowance\ benefit|plus\ wiffleball\ allowance\ benefits|plus\ wiffleball\ allowance\ benefit\ program|plus\ wiffleball\ allowance\ benefits\ program|also\ wiffleball\ allowance\ benefit|also\ wiffleball\ allowance\ benefits|also\ wiffleball\ allowance\ benefit\ program|also\ wiffleball\ allowance\ benefits\ program|our\ wiffleball\ allowance\ benefit\ scheme|our\ wiffleball\ allowance\ benefits\ scheme|our\ wiffleball\ allowance\ benefit\ perk|our\ wiffleball\ allowance\ benefits\ perk|your\ wiffleball\ allowance\ benefits\ program|your\ wiffleball\ allowance\ benefits\ plan|your\ wiffleball\ allowance\ benefit\ package|your\ wiffleball\ allowance\ benefits\ package|your\ wiffleball\ allowance\ benefit\ scheme|your\ wiffleball\ allowance\ benefits\ scheme|your\ wiffleball\ allowance\ benefit\ perk|your\ wiffleball\ allowance\ benefits\ perk|the\ wiffleball\ allowance\ benefits\ program|the\ wiffleball\ allowance\ benefits\ scheme|the\ wiffleball\ allowance\ benefits\ perk|a\ wiffleball\ allowance\ benefits\ scheme|a\ wiffleball\ allowance\ benefits\ perk|free\ wiffleball\ allowance\ benefit\ package|free\ wiffleball\ allowance\ benefits\ package|free\ wiffleball\ allowance\ benefit\ scheme|free\ wiffleball\ allowance\ benefits\ scheme|free\ wiffleball\ allowance\ benefit\ perk|free\ wiffleball\ allowance\ benefits\ perk|staff\ wiffleball\ allowance\ benefits\ program|staff\ wiffleball\ allowance\ benefit\ plan|staff\ wiffleball\ allowance\ benefits\ plan|staff\ wiffleball\ allowance\ benefit\ package|staff\ wiffleball\ allowance\ benefits\ package|staff\ wiffleball\ allowance\ benefit\ scheme|staff\ wiffleball\ allowance\ benefits\ scheme|staff\ wiffleball\ allowance\ benefit\ perk|staff\ wiffleball\ allowance\ benefits\ perk|employee\ wiffleball\ allowance\ benefits\ plan|employee\ wiffleball\ allowance\ benefit\ package|employee\ wiffleball\ allowance\ benefits\ package|employee\ wiffleball\ allowance\ benefit\ scheme|employee\ wiffleball\ allowance\ benefits\ scheme|employee\ wiffleball\ allowance\ benefit\ perk|employee\ wiffleball\ allowance\ benefits\ perk|monthly\ wiffleball\ allowance\ benefit\ scheme|monthly\ wiffleball\ allowance\ benefits\ scheme|monthly\ wiffleball\ allowance\ benefit\ perk|monthly\ wiffleball\ allowance\ benefits\ perk|annual\ wiffleball\ allowance\ benefits\ program|annual\ wiffleball\ allowance\ benefits\ plan|annual\ wiffleball\ allowance\ benefits\ package|annual\ wiffleball\ allowance\ benefit\ scheme|annual\ wiffleball\ allowance\ benefits\ scheme|annual\ wiffleball\ allowance\ benefit\ perk|annual\ wiffleball\ allowance\ benefits\ perk|generous\ wiffleball\ allowance\ benefits\ plan|generous\ wiffleball\ allowance\ benefits\ package|generous\ wiffleball\ allowance\ benefit\ scheme|generous\ wiffleball\ allowance\ benefits\ scheme|generous\ wiffleball\ allowance\ benefit\ perk|generous\ wiffleball\ allowance\ benefits\ perk|paid\ wiffleball\ allowance\ benefit\ program|paid\ wiffleball\ allowance\ benefits\ program|paid\ wiffleball\ allowance\ benefit\ plan|paid\ wiffleball\ allowance\ benefits\ plan|paid\ wiffleball\ allowance\ benefit\ package|paid\ wiffleball\ allowance\ benefits\ package|paid\ wiffleball\ allowance\ benefit\ scheme|paid\ wiffleball\ allowance\ benefits\ scheme|paid\ wiffleball\ allowance\ benefit\ perk|paid\ wiffleball\ allowance\ benefits\ perk|includes\ wiffleball\ allowance\ benefit\ program|includes\ wiffleball\ allowance\ benefits\ program|includes\ wiffleball\ allowance\ benefit\ plan|includes\ wiffleball\ allowance\ benefits\ plan|includes\ wiffleball\ allowance\ benefit\ package|includes\ wiffleball\ allowance\ benefits\ package|includes\ wiffleball\ allowance\ benefit\ scheme|includes\ wiffleball\ allowance\ benefits\ scheme|includes\ wiffleball\ allowance\ benefit\ perk|includes\ wiffleball\ allowance\ benefits\ perk|with\ wiffleball\ allowance\ benefit\ program|with\ wiffleball\ allowance\ benefits\ program|with\ wiffleball\ allowance\ benefit\ plan|with\ wiffleball\ allowance\ benefits\ plan|with\ wiffleball\ allowance\ benefit\ package|with\ wiffleball\ allowance\ benefits\ package|with\ wiffleball\ allowance\ benefit\ scheme|with\ wiffleball\ allowance\ benefits\ scheme|with\ wiffleball\ allowance\ benefit\ perk|with\ wiffleball\ allowance\ benefits\ perk|wiffleball\ allowance\ benefit\ for\ fiances|wiffleball\ allowance\ benefits\ for\ fiances|wiffleball\ allowance\ benefit\ for\ fiancees|wiffleball\ allowance\ benefits\ for\ fiancees|wiffleball\ allowance\ benefit\ for\ roommates|wiffleball\ allowance\ benefits\ for\ roommates|wiffleball\ allowance\ benefit\ for\ housemates|wiffleball\ allowance\ benefits\ for\ housemates|wiffleball\ allowance\ benefit\ for\ neighbors|wiffleball\ allowance\ benefits\ for\ neighbors|wiffleball\ allowance\ benefit\ for\ neighbours|wiffleball\ allowance\ benefits\ for\ neighbours|wiffleball\ allowance\ benefit\ for\ guests|wiffleball\ allowance\ benefits\ for\ guests|wiffleball\ allowance\ benefit\ for\ visitors|wiffleball\ allowance\ benefits\ for\ visitors|wiffleball\ allowance\ benefit\ lounge|wiffleball\ allowance\ benefits\ lounge|wiffleball\ allowance\ benefit\ room|wiffleball\ allowance\ benefits\ room|wiffleball\ allowance\ benefit\ space|wiffleball\ allowance\ benefits\ space|wiffleball\ allowance\ benefit\ area|wiffleball\ allowance\ benefits\ area|wiffleball\ allowance\ benefit\ zone|wiffleball\ allowance\ benefits\ zone|wiffleball\ allowance\ benefit\ corner|wiffleball\ allowance\ benefits\ corner|wiffleball\ allowance\ benefit\ hub|wiffleball\ allowance\ benefits\ hub|wiffleball\ allowance\ benefit\ club|wiffleball\ allowance\ benefits\ club|wiffleball\ allowance\ benefit\ \$4000|wiffleball\ allowance\ benefits\ \$4000|wiffleball\ allowance\ benefit\ worth\ \$4000|wiffleball\ allowance\ benefits\ worth\ \$4000|wiffleball\ allowance\ benefit\ up\ to\ \$4000|wiffleball\ allowance\ benefits\ up\ to\ \$4000|wiffleball\ allowance\ benefit\ \$725|wiffleball\ allowance\ benefits\ \$725|wiffleball\ allowance\ benefit\ \$775|wiffleball\ allowance\ benefits\ \$775|wiffleball\ allowance\ benefit\ every\ fortnight|wiffleball\ allowance\ benefits\ every\ fortnight|wiffleball\ allowance\ benefit\ fortnightly|wiffleball\ allowance\ benefits\ fortnightly|wiffleball\ allowance\ benefit\ biweekly|wiffleball\ allowance\ benefits\ biweekly|wiffleball\ allowance\ benefit\ every\ two\ weeks|wiffleball\ allowance\ benefits\ every\ two\ weeks|wiffleball\ allowance\ benefit\ every\ two\ months|wiffleball\ allowance\ benefits\ every\ two\ months|wiffleball\ allowance\ benefit\~|wiffleball\ allowance\ benefits\~|wiffleball\ allowance\ benefit\*|wiffleball\ allowance\ benefits\*|wiffleball\ allowance\ benefit\ for\ landlords|wiffleball\ allowance\ benefits\ for\ landlords|wiffleball\ allowance\ benefit\ for\ landladies|wiffleball\ allowance\ benefits\ for\ landladies|wiffleball\ allowance\ benefit\ for\ tenants|wiffleball\ allowance\ benefits\ for\ tenants|wiffleball\ allowance\ benefit\ for\ renters|wiffleball\ allowance\ benefits\ for\ renters|wiffleball\ allowance\ benefit\ for\ homeowners|wiffleball\ allowance\ benefits\ for\ homeowners|wiffleball\ allowance\ benefit\ for\ residents|wiffleball\ allowance\ benefits\ for\ residents|wiffleball\ allowance\ benefit\ for\ occupants|wiffleball\ allowance\ benefits\ for\ occupants|wiffleball\ allowance\ benefit\ for\ dwellers|wiffleball\ allowance\ benefits\ for\ dwellers|wiffleball\ allowance\ benefit\ for\ lodgers|wiffleball\ allowance\ benefits\ for\ lodgers|wiffleball\ allowance\ benefit\ for\ boarders|wiffleball\ allowance\ benefits\ for\ boarders|wiffleball\ allowance\ benefit\ arena|wiffleball\ allowance\ benefits\ arena|wiffleball\ allowance\ benefit\ stadium|wiffleball\ allowance\ benefits\ stadium|wiffleball\ allowance\ benefit\ venue|wiffleball\ allowance\ benefits\ venue|wiffleball\ allowance\ benefit\ campus|wiffleball\ allowance\ benefits\ campus|wiffleball\ allowance\ benefit\ facility|wiffleball\ allowance\ benefits\ facility|wiffleball\ allowance\ benefit\ complex|wiffleball\ allowance\ benefits\ complex|wiffleball\ allowance\ benefit\ pavilion|wiffleball\ allowance\ benefits\ pavilion|wiffleball\ allowance\ benefit\ terrace|wiffleball\ allowance\ benefits\ terrace|wiffleball\ allowance\ benefit\ balcony|wiffleball\ allowance\ benefits\ balcony|wiffleball\ allowance\ benefit\ deck|wiffleball\ allowance\ benefits\ deck|wiffleball\ allowance\ benefit\ patio|wiffleball\ allowance\ benefits\ patio|wiffleball\ allowance\ benefit\ \$4500|wiffleball\ allowance\ benefits\ \$4500|wiffleball\ allowance\ benefit\ worth\ \$4500|wiffleball\ allowance\ benefits\ worth\ \$4500|wiffleball\ allowance\ benefit\ up\ to\ \$4500|wiffleball\ allowance\ benefits\ up\ to\ \$4500|wiffleball\ allowance\ benefit\ \$825|wiffleball\ allowance\ benefits\ \$825|wiffleball\ allowance\ benefit\ \$875|wiffleball\ allowance\ benefits\ \$875|wiffleball\ allowance\ benefit\ each\ quarter|wiffleball\ allowance\ benefits\ each\ quarter|wiffleball\ allowance\ benefit\ per\ quarter|wiffleball\ allowance\ benefits\ per\ quarter|wiffleball\ allowance\ benefit\ every\ semester|wiffleball\ allowance\ benefits\ every\ semester|wiffleball\ allowance\ benefit\ each\ semester|wiffleball\ allowance\ benefits\ each\ semester|wiffleball\ allowance\ benefit\ per\ semester|wiffleball\ allowance\ benefits\ per\ semester|wiffleball\ allowance\ benefit\ every\ trimester|wiffleball\ allowance\ benefits\ every\ trimester|wiffleball\ allowance\ benefit\^|wiffleball\ allowance\ benefits\^|wiffleball\ allowance\ benefit\#|wiffleball\ allowance\ benefits\#|wiffleball\ allowance\ benefit@|wiffleball\ allowance\ benefits@|•wiffleball\ allowance\ benefit|•wiffleball\ allowance\ benefits|\*\ wiffleball\ allowance\ benefit|\*\ wiffleball\ allowance\ benefits|>\ wiffleball\ allowance\ benefit|>\ wiffleball\ allowance\ benefits|—\ wiffleball\ allowance\ benefit|—\ wiffleball\ allowance\ benefits|–\ wiffleball\ allowance\ benefit|–\ wiffleball\ allowance\ benefits|enjoy\ wiffleball\ allowance\ benefit|enjoy\ wiffleball\ allowance\ benefits|enjoy\ wiffleball\ allowance\ benefit\ program|enjoy\ wiffleball\ allowance\ benefits\ program|get\ wiffleball\ allowance\ benefit|get\ wiffleball\ allowance\ benefits|get\ wiffleball\ allowance\ benefit\ program|get\ wiffleball\ allowance\ benefits\ program|receive\ wiffleball\ allowance\ benefit|receive\ wiffleball\ allowance\ benefits|receive\ wiffleball\ allowance\ benefit\ program|receive\ wiffleball\ allowance\ benefits\ program|offering\ wiffleball\ allowance\ benefit|offering\ wiffleball\ allowance\ benefits|offering\ wiffleball\ allowance\ benefit\ program|offering\ wiffleball\ allowance\ benefits\ program|providing\ wiffleball\ allowance\ benefit|providing\ wiffleball\ allowance\ benefits|providing\ wiffleball\ allowance\ benefit\ program|providing\ wiffleball\ allowance\ benefits\ program|featuring\ wiffleball\ allowance\ benefit|featuring\ wiffleball\ allowance\ benefits|featuring\ wiffleball\ allowance\ benefit\ program|featuring\ wiffleball\ allowance\ benefits\ program|wiffleball\ allowance\ benefit\ \&\ rewards|wiffleball\ allowance\ benefits\ \&\ rewards|wiffleball\ allowance\ benefit\ \+\ rewards|wiffleball\ allowance\ benefits\ \+\ rewards|wiffleball\ allowance\ benefit\ \&\ savings|wiffleball\ allowance\ benefits\ \&\ savings|wiffleball\ allowance\ benefit\ \+\ savings|wiffleball\ allowance\ benefits\ \+\ savings|wiffleball\ allowance\ benefit\ \&\ discounts|wiffleball\ allowance\ benefits\ \&\ discounts|wiffleball\ allowance\ benefit\ \+\ discounts|wiffleball\ allowance\ benefits\ \+\ discounts|‹wiffleball\ allowance\ benefit›|‹wiffleball\ allowance\ benefits›|„wiffleball\ allowance\ benefit“|„wiffleball\ allowance\ benefits“|〈wiffleball\ allowance\ benefit〉|〈wiffleball\ allowance\ benefits〉|​wiffleball\ allowance\ benefit|​wiffleball\ allowance\ benefits|wiffleball\ allowance\ benefit​|wiffleball\ allowance\ benefits​|⁠wiffleball\ allowance\ benefit|⁠wiffleball\ allowance\ benefits|wiffleball\ allowance\ benefit⁠|wiffleball\ allowance\ benefits⁠|﻿wiffleball\ allowance\ benefit|﻿wiffleball\ allowance\ benefits|wiffleball\ allowance\ benefit﻿|wiffleball\ allowance\ benefits﻿|great\ wiffleball\ allowance\ benefit|great\ wiffleball\ allowance\ benefits|great\ wiffleball\ allowance\ benefit\ program|discounted\ wiffleball\ allowance\ benefit|discounted\ wiffleball\ allowance\ benefits|discounted\ wiffleball\ allowance\ benefit\ program|employer\-paid\ wiffleball\ allowance\ benefit|employer\-paid\ wiffleball\ allowance\ benefits|employer\-paid\ wiffleball\ allowance\ benefit\ program|company\-paid\ wiffleball\ allowance\ benefit|company\-paid\ wiffleball\ allowance\ benefits|company\-paid\ wiffleball\ allowance\ benefit\ program|exclusive\ wiffleball\ allowance\ benefit|exclusive\ wiffleball\ allowance\ benefits|exclusive\ wiffleball\ allowance\ benefit\ program|premium\ wiffleball\ allowance\ benefit|premium\ wiffleball\ allowance\ benefits|premium\ wiffleball\ allowance\ benefit\ program|wiffleball\ allowance\ benefit\ after\ probation|wiffleball\ allowance\ benefits\ after\ probation|wiffleball\ allowance\ benefit\ for\ part\-time\ employees|wiffleball\ allowance\ benefits\ for\ part\-time\ employees|wiffleball\ allowance\ benefit\ for\ full\-time\ employees|wiffleball\ allowance\ benefits\ for\ full\-time\ employees|wiffleball\ allowance\ benefit\?\?|wiffleball\ allowance\ benefits\?\?|wiffleball\ allowance\ benefits!\?|wiffleball\ allowance\ benefit\ for\ customers|wiffleball\ allowance\ benefits\ for\ customers|wiffleball\ allowance\ benefit\ for\ clients|wiffleball\ allowance\ benefits\ for\ clients|wiffleball\ allowance\ benefits\ for\ members|wiffleball\ allowance\ benefit\ for\ subscribers|wiffleball\ allowance\ benefits\ for\ subscribers|wiffleball\ allowance\ benefit\ for\ patrons|wiffleball\ allowance\ benefits\ for\ patrons|wiffleball\ allowance\ benefit\ for\ shoppers|wiffleball\ allowance\ benefits\ for\ shoppers|wiffleball\ allowance\ benefit\ for\ buyers|wiffleball\ allowance\ benefits\ for\ buyers|wiffleball\ allowance\ benefit\ for\ users|wiffleball\ allowance\ benefits\ for\ users|wiffleball\ allowance\ benefit\ studio|wiffleball\ allowance\ benefits\ studio|wiffleball\ allowance\ benefit\ gymnasium|wiffleball\ allowance\ benefits\ gymnasium|wiffleball\ allowance\ benefit\ courtyard|wiffleball\ allowance\ benefits\ courtyard|wiffleball\ allowance\ benefit\ garden|wiffleball\ allowance\ benefits\ garden|wiffleball\ allowance\ benefit\ rooftop|wiffleball\ allowance\ benefits\ rooftop|wiffleball\ allowance\ benefit\ clubhouse|wiffleball\ allowance\ benefits\ clubhouse|wiffleball\ allowance\ benefit\ lodge|wiffleball\ allowance\ benefits\ lodge|wiffleball\ allowance\ benefit\ resort|wiffleball\ allowance\ benefits\ resort|wiffleball\ allowance\ benefit\ \$5000|wiffleball\ allowance\ benefits\ \$5000|wiffleball\ allowance\ benefit\ worth\ \$5000|wiffleball\ allowance\ benefits\ worth\ \$5000|wiffleball\ allowance\ benefit\ up\ to\ \$5000|wiffleball\ allowance\ benefits\ up\ to\ \$5000|wiffleball\ allowance\ benefit\ \$925|wiffleball\ allowance\ benefits\ \$925|wiffleball\ allowance\ benefit\ \$975|wiffleball\ allowance\ benefits\ \$975|wiffleball\ allowance\ benefit\ per\ annum|wiffleball\ allowance\ benefits\ per\ annum|wiffleball\ allowance\ benefit\ each\ trimester|wiffleball\ allowance\ benefits\ each\ trimester|wiffleball\ allowance\ benefit\ per\ trimester|wiffleball\ allowance\ benefits\ per\ trimester|wiffleball\ allowance\ benefit\ every\ academic\ year|wiffleball\ allowance\ benefits\ every\ academic\ year|wiffleball\ allowance\ benefit\ each\ academic\ year|wiffleball\ allowance\ benefits\ each\ academic\ year|claim\ wiffleball\ allowance\ benefit|claim\ wiffleball\ allowance\ benefits|redeem\ wiffleball\ allowance\ benefit|redeem\ wiffleball\ allowance\ benefits|unlock\ wiffleball\ allowance\ benefit|unlock\ wiffleball\ allowance\ benefits|access\ wiffleball\ allowance\ benefit|access\ wiffleball\ allowance\ benefits|explore\ wiffleball\ allowance\ benefit|explore\ wiffleball\ allowance\ benefits|discover\ wiffleball\ allowance\ benefit|discover\ wiffleball\ allowance\ benefits|wiffleball\ allowance\ benefit\ \&\ bonuses|wiffleball\ allowance\ benefits\ \&\ bonuses|wiffleball\ allowance\ benefit\ \+\ bonuses|wiffleball\ allowance\ benefits\ \+\ bonuses|wiffleball\ allowance\ benefit\ \&\ offers|wiffleball\ allowance\ benefits\ \&\ offers|wiffleball\ allowance\ benefit\ \+\ offers|wiffleball\ allowance\ benefits\ \+\ offers|wiffleball\ allowance\ benefit\ \&\ deals|wiffleball\ allowance\ benefits\ \&\ deals|wiffleball\ allowance\ benefit\ \+\ deals|wiffleball\ allowance\ benefits\ \+\ deals|《wiffleball\ allowance\ benefit》|《wiffleball\ allowance\ benefits》|「wiffleball\ allowance\ benefit」|「wiffleball\ allowance\ benefits」|【wiffleball\ allowance\ benefit】|【wiffleball\ allowance\ benefits】|wiffleball\ allowance\ benefit%|wiffleball\ allowance\ benefits%|wiffleball\ allowance\ benefit\ worth\ \$5001|wiffleball\ allowance\ benefits\ worth\ \$5001|wiffleball\ allowance\ benefit\ worth\ \$5002|redeem\ wiffleball\ allowance\ benefit\ program|redeem\ wiffleball\ allowance\ benefits\ program|redeem\ wiffleball\ allowance\ benefit\ plan|wiffleball\ allowance\ benefit\ program\ worth\ \$580|wiffleball\ allowance\ benefits\ program\ worth\ \$580|wiffleball\ allowance\ benefit\ plan\ worth\ \$580|festive\ wiffleball\ allowance\ benefit|festive\ wiffleball\ allowance\ benefits|festive\ wiffleball\ allowance\ benefit\ program|wiffleball\ allowance\ benefit\ opt\-in|wiffleball\ allowance\ benefits\ opt\-in|wiffleball\ allowance\ benefit\ opt\ in|wiffleball\ allowance\ benefit\ subject\ to\ policy|wiffleball\ allowance\ benefits\ subject\ to\ policy|wiffleball\ allowance\ benefit\ \$999|wiffleball\ allowance\ benefits\ \$999|wiffleball\ allowance\ benefit\ worth\ \$999|the\ wiffleball\ allowance\ benefit\ provided|the\ wiffleball\ allowance\ benefits\ provided|claim\ wiffleball\ allowance\ benefit\ program|wiffleball\ allowance\ benefit\ program\ \$580|wiffleball\ allowance\ benefit\ worth\ \$5001\.|wiffleball\ allowance\ benefit\ for\ gig\-workers|wiffleball\ allowance\ benefit\ for\ shift\-workers|wiffleball\ allowance\ benefit\ program\ onsite|wiffleball\ allowance\ benefits\ program\ onsite|wiffleball\ allowance\ benefit\ plan\ onsite|wiffleball\ allowance\ benefit\ package\ onsite|wiffleball\ allowance\ benefit\ program\ on\-site|wiffleball\ allowance\ benefits\ program\ on\-site|wiffleball\ allowance\ benefit\ worth\ \$5003|wiffleball\ allowance\ benefits\ worth\ \$5003|wiffleball\ allowance\ benefit\ worth\ \$5004|wiffleball\ allowance\ benefit\ worth\ having|wiffleball\ allowance\ benefits\ worth\ having|wiffleball\ allowance\ benefit—included|wiffleball\ allowance\ benefits—included|wiffleball\ allowance\ benefit\ \-\ program|wiffleball\ allowance\ benefits\ \-\ program|wiffleball\ allowance\ benefit\ —\ program|wiffleball\ allowance\ benefits\ —\ program|wiffleball\ allowance\ benefit\ \-\ plan|wiffleball\ allowance\ benefit\ —\ plan|wiffleball\ allowance\ benefit\ \-\ package|wiffleball\ allowance\ benefit\ —\ included|wiffleball\ ﻿allowance\ benefit|wiffleball\ ﻿\ allowance\ benefit|wiffleball\ allowance\ ﻿benefit|wiffleball\ allowance\ ﻿\ benefits|wiffleball\ allowance\ benefit﻿program|wiffleball\ allowance\ benefits﻿program|wiffleball\ allowance\ benefit​program|wiffleball\ allowance\ benefit\ ​program|wiffleball\ allowance\ benefit\ worth\ \$5003\.|wiffleball\ allowance\ benefit\ program\ worth\ \$581|redeem\ wiffleball\ allowance\ benefit\ package|claim\ wiffleball\ allowance\ benefit\ plan|wiffleball\ allowance\ benefit\ program\ hybrid|wiffleball\ allowance\ benefit\ plan\ hybrid|wiffleball\ allowance\ benefit\ worth\ \$5005|wiffleball\ allowance\ benefits\ worth\ \$5005|wiffleball\ allowance\ benefit\ worth\ \$5006|wiffleball\ allowance\ benefit\ worth\ claiming|wiffleball\ allowance\ benefits\ worth\ claiming|wiffleball\ allowance\ benefit–included|wiffleball\ allowance\ benefits–included|wiffleball\ allowance\ benefit\ \-\ scheme|wiffleball\ allowance\ benefit\ —\ scheme|wiffleball\ allowance\ benefit\ \-\ policy|wiffleball\ allowance\ benefit﻿plan|wiffleball\ allowance\ benefits﻿plan|wiffleball\ allowance\ benefit​plan|wiffleball\ allowance\ benefit\ ​plan|wiffleball\ allowance\ ﻿benefits|wiffleball\ allowance\ benefit\ ﻿program|wiffleball\ allowance\ benefits\ ﻿\ program|redeem\ wiffleball\ allowance\ benefit\ scheme|claim\ wiffleball\ allowance\ benefit\ package|wiffleball\ allowance\ benefit\ program\ worth\ \$582|wiffleball\ allowance\ benefit\ plan\ worth\ \$582|wiffleball\ allowance\ benefit\ package\ hybrid|wiffleball\ allowance\ benefits\ program\ hybrid|wiffleball\ allowance\ benefit\ worth\ \$5005\.|wiffleball\ allowance\ benefit\ worth\ \$5007|wiffleball\ allowance\ benefits\ worth\ \$5007|wiffleball\ allowance\ benefit\ worth\ \$5008|wiffleball\ allowance\ benefit\ worth\ redeeming|wiffleball\ allowance\ benefits\ worth\ redeeming|wiffleball\ allowance\ benefit–scheme|wiffleball\ allowance\ benefits–scheme|wiffleball\ allowance\ benefit\ \-\ offer|wiffleball\ allowance\ benefit\ —\ offer|wiffleball\ allowance\ benefit\ \-\ perk|wiffleball\ allowance\ benefit\ —\ perk|wiffleball\ allowance\ benefit﻿package|wiffleball\ allowance\ benefits﻿package|wiffleball\ allowance\ benefit​package|wiffleball\ allowance\ benefit\ ​package|wiffleball\ allowance\ benefit\ ﻿package|wiffleball\ allowance\ benefits\ ﻿\ package|redeem\ wiffleball\ allowance\ benefits\ scheme|claim\ wiffleball\ allowance\ benefits\ package|wiffleball\ allowance\ benefit\ package\ worth\ \$583|wiffleball\ allowance\ benefit\ scheme\ worth\ \$583|wiffleball\ allowance\ benefit\ for\ temporary\ workers|wiffleball\ allowance\ benefits\ for\ temporary\ workers|wiffleball\ allowance\ benefit\ scheme\ hybrid|wiffleball\ allowance\ benefits\ package\ hybrid|wiffleball\ allowance\ benefit\ worth\ \$5007\.|wiffleball\ allowance\ benefit\ worth\ \$5009|wiffleball\ allowance\ benefits\ worth\ \$5009|wiffleball\ allowance\ benefit\ worth\ \$5010|wiffleball\ allowance\ benefit\ worth\ taking|wiffleball\ allowance\ benefits\ worth\ taking|wiffleball\ allowance\ benefit–offer|wiffleball\ allowance\ benefits–offer|wiffleball\ allowance\ benefit\ \-\ bonus|wiffleball\ allowance\ benefit\ —\ bonus|wiffleball\ allowance\ benefit\ \-\ reward|wiffleball\ allowance\ benefit\ —\ reward|wiffleball\ allowance\ benefit﻿scheme|wiffleball\ allowance\ benefits﻿scheme|wiffleball\ allowance\ benefit​scheme|wiffleball\ allowance\ benefit\ ​scheme|wiffleball\ allowance\ benefit\ ﻿scheme|wiffleball\ allowance\ benefits\ ﻿\ scheme|redeem\ wiffleball\ allowance\ benefits\ plan|claim\ wiffleball\ allowance\ benefits\ scheme|wiffleball\ allowance\ benefit\ plan\ worth\ \$584|wiffleball\ allowance\ benefit\ program\ worth\ \$584|wiffleball\ allowance\ benefit\ for\ casual\ workers|wiffleball\ allowance\ benefits\ for\ casual\ workers|wiffleball\ allowance\ benefit\ policy\ hybrid|wiffleball\ allowance\ benefits\ scheme\ hybrid|wiffleball\ allowance\ benefit\ worth\ \$5009\.|wiffleball\ allowance\ benefit\ worth\ \$5011|wiffleball\ allowance\ benefits\ worth\ \$5011|wiffleball\ allowance\ benefit\ worth\ \$5012|wiffleball\ allowance\ benefit\ worth\ using|wiffleball\ allowance\ benefits\ worth\ using|wiffleball\ allowance\ benefit–perk|wiffleball\ allowance\ benefits–perk|wiffleball\ allowance\ benefit\ \-\ gift|wiffleball\ allowance\ benefit\ —\ gift|wiffleball\ allowance\ benefit\ \-\ grant|wiffleball\ allowance\ benefit\ —\ grant|wiffleball\ allowance\ benefit﻿policy|wiffleball\ allowance\ benefits﻿policy|wiffleball\ allowance\ benefit​policy|wiffleball\ allowance\ benefit\ ​policy|wiffleball\ allowance\ benefit\ ﻿policy|wiffleball\ allowance\ benefits\ ﻿\ policy|redeem\ wiffleball\ allowance\ benefits\ package|claim\ wiffleball\ allowance\ benefits\ plan|wiffleball\ allowance\ benefit\ scheme\ worth\ \$585|wiffleball\ allowance\ benefit\ package\ worth\ \$585|wiffleball\ allowance\ benefit\ for\ agency\ workers|wiffleball\ allowance\ benefits\ for\ agency\ workers|wiffleball\ allowance\ benefit\ offer\ hybrid|wiffleball\ allowance\ benefits\ policy\ hybrid|wiffleball\ allowance\ benefit\ worth\ \$5011\.|wiffleball\ allowance\ benefit\ worth\ \$5013|wiffleball\ allowance\ benefits\ worth\ \$5013|wiffleball\ allowance\ benefit\ worth\ \$5014|wiffleball\ allowance\ benefit\ worth\ keeping|wiffleball\ allowance\ benefits\ worth\ keeping|wiffleball\ allowance\ benefit–reward|wiffleball\ allowance\ benefits–reward|wiffleball\ allowance\ benefit\ \-\ award|wiffleball\ allowance\ benefit\ —\ award|wiffleball\ allowance\ benefit\ \-\ prize|wiffleball\ allowance\ benefit\ —\ prize|wiffleball\ allowance\ benefit﻿offer|wiffleball\ allowance\ benefits﻿offer|wiffleball\ allowance\ benefit​offer|wiffleball\ allowance\ benefit\ ​offer|wiffleball\ allowance\ benefit\ ﻿offer|wiffleball\ allowance\ benefits\ ﻿\ offer|redeem\ wiffleball\ allowance\ benefit\ policy|claim\ wiffleball\ allowance\ benefit\ offer|wiffleball\ allowance\ benefit\ policy\ worth\ \$586|wiffleball\ allowance\ benefit\ offer\ worth\ \$586|wiffleball\ allowance\ benefit\ for\ freelance\ workers|wiffleball\ allowance\ benefits\ for\ freelance\ workers|wiffleball\ allowance\ benefit\ bonus\ hybrid|wiffleball\ allowance\ benefits\ reward\ hybrid|wiffleball\ allowance\ benefit\ worth\ \$5013\.|wiffleball\ allowance\ benefit\ worth\ \$5015|wiffleball\ allowance\ benefits\ worth\ \$5015|wiffleball\ allowance\ benefit\ worth\ \$5016|wiffleball\ allowance\ benefit\ worth\ retaining|wiffleball\ allowance\ benefits\ worth\ retaining|wiffleball\ allowance\ benefit–award|wiffleball\ allowance\ benefits–award|wiffleball\ allowance\ benefit\ \-\ stipend|wiffleball\ allowance\ benefit\ —\ stipend|wiffleball\ allowance\ benefit\ \-\ allowance|wiffleball\ allowance\ benefit\ —\ allowance|wiffleball\ allowance\ benefit﻿bonus|wiffleball\ allowance\ benefits﻿bonus|wiffleball\ allowance\ benefit​bonus|wiffleball\ allowance\ benefit\ ​bonus|wiffleball\ allowance\ benefit\ ﻿bonus|wiffleball\ allowance\ benefits\ ﻿\ bonus|redeem\ wiffleball\ allowance\ benefit\ bonus|claim\ wiffleball\ allowance\ benefit\ voucher|wiffleball\ allowance\ benefit\ bonus\ worth\ \$587|wiffleball\ allowance\ benefit\ voucher\ worth\ \$587|wiffleball\ allowance\ benefit\ for\ salaried\ workers|wiffleball\ allowance\ benefits\ for\ salaried\ workers|wiffleball\ allowance\ benefit\ voucher\ hybrid|wiffleball\ allowance\ benefits\ bonus\ hybrid|wiffleball\ allowance\ benefit\ worth\ \$5015\.|wiffleball\ allowance\ benefit\ worth\ \$5017|wiffleball\ allowance\ benefits\ worth\ \$5017|wiffleball\ allowance\ benefit\ worth\ \$5018|wiffleball\ allowance\ benefit\ worth\ collecting|wiffleball\ allowance\ benefits\ worth\ collecting|wiffleball\ allowance\ benefit–prize|wiffleball\ allowance\ benefits–prize|wiffleball\ allowance\ benefit\ \-\ voucher|wiffleball\ allowance\ benefit\ —\ voucher|wiffleball\ allowance\ benefit\ \-\ ticket|wiffleball\ allowance\ benefit\ —\ ticket|wiffleball\ allowance\ benefit﻿voucher|wiffleball\ allowance\ benefits﻿voucher|wiffleball\ allowance\ benefit​voucher|wiffleball\ allowance\ benefit\ ​voucher|wiffleball\ allowance\ benefit\ ﻿voucher|wiffleball\ allowance\ benefits\ ﻿\ voucher|redeem\ wiffleball\ allowance\ benefit\ voucher|claim\ wiffleball\ allowance\ benefit\ ticket|wiffleball\ allowance\ benefit\ voucher\ worth\ \$588|wiffleball\ allowance\ benefit\ ticket\ worth\ \$588|wiffleball\ allowance\ benefit\ ticket\ hybrid|wiffleball\ allowance\ benefits\ voucher\ hybrid|wiffleball\ allowance\ benefit\ worth\ \$5017\.|wiffleball\ allowance\ benefit\ worth\ \$5019|wiffleball\ allowance\ benefits\ worth\ \$5019|wiffleball\ allowance\ benefit\ worth\ \$5020|wiffleball\ allowance\ benefit\ worth\ gathering|wiffleball\ allowance\ benefits\ worth\ gathering|wiffleball\ allowance\ benefit–ticket|wiffleball\ allowance\ benefits–ticket|wiffleball\ allowance\ benefit\ \-\ pass|wiffleball\ allowance\ benefit\ —\ pass|wiffleball\ allowance\ benefit\ \-\ credit|wiffleball\ allowance\ benefit\ —\ credit|wiffleball\ allowance\ benefit﻿ticket|wiffleball\ allowance\ benefits﻿ticket|wiffleball\ allowance\ benefit​ticket|wiffleball\ allowance\ benefit\ ​ticket|wiffleball\ allowance\ benefit\ ﻿ticket|wiffleball\ allowance\ benefits\ ﻿\ ticket|redeem\ wiffleball\ allowance\ benefit\ ticket|claim\ wiffleball\ allowance\ benefit\ pass|wiffleball\ allowance\ benefit\ pass\ worth\ \$589|wiffleball\ allowance\ benefit\ credit\ worth\ \$589|wiffleball\ allowance\ benefit\ pass\ hybrid|wiffleball\ allowance\ benefits\ ticket\ hybrid|wiffleball\ allowance\ benefit\ worth\ \$5019\.|wiffleball\ allowance\ benefit\ worth\ \$5021|wiffleball\ allowance\ benefits\ worth\ \$5021|wiffleball\ allowance\ benefit\ worth\ \$5022|wiffleball\ allowance\ benefit\ worth\ harvesting|wiffleball\ allowance\ benefits\ worth\ harvesting|wiffleball\ allowance\ benefit–pass|wiffleball\ allowance\ benefits–pass|wiffleball\ allowance\ benefit\ \-\ rental|wiffleball\ allowance\ benefit\ —\ rental|wiffleball\ allowance\ benefit﻿pass|wiffleball\ allowance\ benefits﻿pass|wiffleball\ allowance\ benefit​pass|wiffleball\ allowance\ benefit\ ​pass|wiffleball\ allowance\ benefit\ ﻿pass|wiffleball\ allowance\ benefits\ ﻿\ pass|redeem\ wiffleball\ allowance\ benefit\ pass|claim\ wiffleball\ allowance\ benefit\ allowance|wiffleball\ allowance\ benefit\ allowance\ worth\ \$590|wiffleball\ allowance\ benefit\ rental\ worth\ \$590|wiffleball\ allowance\ benefit\ for\ permanent\ workers|wiffleball\ allowance\ benefits\ for\ permanent\ workers|wiffleball\ allowance\ benefit\ allowance\ hybrid|wiffleball\ allowance\ benefits\ pass\ hybrid|wiffleball\ allowance\ benefit\ worth\ \$5021\.|wiffleball\ allowance\ benefit\ worth\ \$5023|wiffleball\ allowance\ benefits\ worth\ \$5023|wiffleball\ allowance\ benefit\ worth\ \$5024|wiffleball\ allowance\ benefit\ worth\ storing|wiffleball\ allowance\ benefits\ worth\ storing|wiffleball\ allowance\ benefit–rental|wiffleball\ allowance\ benefits–rental|wiffleball\ allowance\ benefit\ \-\ lease|wiffleball\ allowance\ benefit\ —\ lease|wiffleball\ allowance\ benefit\ \-\ hire|wiffleball\ allowance\ benefit\ —\ hire|wiffleball\ allowance\ benefit﻿rental|wiffleball\ allowance\ benefits﻿rental|wiffleball\ allowance\ benefit​rental|wiffleball\ allowance\ benefit\ ​rental|wiffleball\ allowance\ benefit\ ﻿rental|wiffleball\ allowance\ benefits\ ﻿\ rental|redeem\ wiffleball\ allowance\ benefit\ rental|claim\ wiffleball\ allowance\ benefit\ lease|wiffleball\ allowance\ benefit\ lease\ worth\ \$591|wiffleball\ allowance\ benefit\ hire\ worth\ \$591|wiffleball\ allowance\ benefit\ for\ union\ workers|wiffleball\ allowance\ benefits\ for\ union\ workers|wiffleball\ allowance\ benefit\ lease\ hybrid|wiffleball\ allowance\ benefits\ rental\ hybrid|wiffleball\ allowance\ benefit\ worth\ \$5023\.|wiffleball\ allowance\ benefit\ worth\ \$5025|wiffleball\ allowance\ benefits\ worth\ \$5025|wiffleball\ allowance\ benefit\ worth\ \$5026|wiffleball\ allowance\ benefit\ worth\ banking|wiffleball\ allowance\ benefits\ worth\ banking|wiffleball\ allowance\ benefit–lease|wiffleball\ allowance\ benefits–lease|wiffleball\ allowance\ benefit\ \-\ deposit|wiffleball\ allowance\ benefit\ —\ deposit|wiffleball\ allowance\ benefit\ \-\ subsidy|wiffleball\ allowance\ benefit\ —\ subsidy|wiffleball\ allowance\ benefit﻿lease|wiffleball\ allowance\ benefits﻿lease|wiffleball\ allowance\ benefit​lease|wiffleball\ allowance\ benefit\ ​lease|wiffleball\ allowance\ benefit\ ﻿lease|wiffleball\ allowance\ benefits\ ﻿\ lease|redeem\ wiffleball\ allowance\ benefit\ lease|claim\ wiffleball\ allowance\ benefit\ deposit|wiffleball\ allowance\ benefit\ deposit\ worth\ \$592|wiffleball\ allowance\ benefit\ subsidy\ worth\ \$592|wiffleball\ allowance\ benefit\ for\ night\ workers|wiffleball\ allowance\ benefits\ for\ night\ workers|wiffleball\ allowance\ benefit\ deposit\ hybrid|wiffleball\ allowance\ benefits\ lease\ hybrid|wiffleball\ allowance\ benefit\ worth\ \$5025\.|wiffleball\ allowance\ benefit\ worth\ \$5027|wiffleball\ allowance\ benefits\ worth\ \$5027|wiffleball\ allowance\ benefit\ worth\ \$5028|wiffleball\ allowance\ benefit\ worth\ saving|wiffleball\ allowance\ benefits\ worth\ saving|wiffleball\ allowance\ benefit–deposit|wiffleball\ allowance\ benefits–deposit|wiffleball\ allowance\ benefit﻿deposit|wiffleball\ allowance\ benefits﻿deposit|wiffleball\ allowance\ benefit​deposit|wiffleball\ allowance\ benefit\ ​deposit|wiffleball\ allowance\ benefit\ ﻿deposit|wiffleball\ allowance\ benefits\ ﻿\ deposit|redeem\ wiffleball\ allowance\ benefit\ deposit|wiffleball\ allowance\ benefit\ lease\ worth\ \$593|wiffleball\ allowance\ benefit\ credit\ worth\ \$593|wiffleball\ allowance\ benefit\ for\ day\ workers|wiffleball\ allowance\ benefits\ for\ day\ workers|wiffleball\ allowance\ benefits\ deposit\ hybrid|wiffleball\ allowance\ benefit\ worth\ \$5027\.)[.!)]?$/.test(x));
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
