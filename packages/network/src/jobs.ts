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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:hackysack\ pass\ benefit|hackysack\ pass\ benefit\ program|hackysack\ pass\ provided\ benefit|hackysack\ pass\ allowance\ benefit|hackysack\ pass\ stipend\ benefit|hackysack\ pass\ coverage\ benefit|hackysack\ pass\ perk\ benefit\ program|hackysack\ pass\ access\ benefit\ program|hackysack\ pass\ benefit\ provided|employee\ hackysack\ pass\ benefit|hackysack\ pass\ benefit\ program\ provided|hackysack\ pass\ benefits|hackysack\ pass\ benefit\ included|hackysack\ pass\ benefit\ package|includes\ hackysack\ pass\ benefit|free\ hackysack\ pass\ benefit|hackysack\ pass\ benefit\-program|hackysack\-pass\ benefit\-program|hackysack\ pass\ benefit\ plan|hackysack\ pass\ benefit\ offered|hackysack\ pass\ benefits\ program|hackysack\ pass\-benefit|hackysack\-pass\ benefit|hackysack\-pass\-benefit|hackysack\ pass\-benefit\ program|hackysack\ pass\ benefits\ package|employee\ hackysack\ pass\ benefits|hackysack\ pass\ benefits\ included|hackysack\-pass\ benefits|hackysack\ pass\ benefits\ plan|hackysack\ pass\ benefits\ offered|includes\ hackysack\ pass\ benefits|free\ hackysack\ pass\ benefits|a\ hackysack\ pass\ benefit|the\ hackysack\ pass\ benefit|\(hackysack\ pass\ benefit\)|hackysack\ pass\ benefit\?|hackysack\ pass\ benefit:|hackysack\ pass\ benefits\ program\ provided|hackysack–pass\ benefit|a\ hackysack\ pass\ benefits|the\ hackysack\ pass\ benefits|free\ hackysack\ pass\ benefits\ program|includes\ hackysack\ pass\ benefit\ program|free\ hackysack\ pass\ benefit\ program|hackysack\ pass\ benefit\ available|hackysack\ pass\ benefits\ available|employee\ hackysack\ pass\ benefits\ program|our\ hackysack\ pass\ benefit|with\ hackysack\ pass\ benefit|hackysack\ pass–benefit|hackysack\ pass\ benefit\ for\ employees|hackysack\ pass\ benefits\ for\ employees|hackysack\ pass\ benefit\ for\ all\ employees|hackysack\ pass\ benefit\ for\ staff|hackysack\ pass\ benefits\ for\ staff|hackysack\ pass\ benefit\ for\ all\ staff|hackysack\ pass\ benefits\ for\ all\ staff|hackysack—pass\ benefit|hackysack\ pass—benefit|hackysack—pass\ benefits|hackysack\ pass—benefits|hackysack–pass\ benefits|hackysack\ pass–benefits|hackysack\ pass\-benefits|hackysack\-pass\-benefits|hackysack\ pass\-benefits\ program|hackysack\-pass\ benefits\ program|hackysack\ pass\ benefits\ for\ all\ employees|hackysack\-pass\ benefit\ program|hackysack\-pass\ benefit\ plan|hackysack\-pass\ benefits\ plan|hackysack\ pass\ benefit\ programs|hackysack\ pass\ benefits\ programs|hackysack\ pass\ benefits\-program|hackysack–pass\ benefit\ program|hackysack—pass\ benefit\ program|a\ hackysack\ pass\ benefit\ program|the\ hackysack\ pass\ benefit\ program|a\ hackysack\ pass\ benefits\ program|hackysack–pass–benefit|hackysack–pass–benefits|hackysack—pass—benefit|hackysack\ pass\ benefit\ for\ team|hackysack\ pass\ benefits\ for\ team|hackysack\ pass\ benefit\ for\ the\ team|hackysack\ pass\ benefits\ for\ the\ team|including\ hackysack\ pass\ benefit|including\ hackysack\ pass\ benefits|includes\ a\ hackysack\ pass\ benefit|includes\ the\ hackysack\ pass\ benefit|including\ a\ hackysack\ pass\ benefit|including\ the\ hackysack\ pass\ benefit|your\ hackysack\ pass\ benefit|hackysack\ pass\ benefit\ packages|hackysack\ pass\ benefit\ plans|hackysack\ pass\ benefits\ packages|hackysack\ pass\ benefits\ plans|hackysack\ pass\ benefit\ for\ everyone|hackysack\ pass\ benefits\ for\ everyone|hackysack\ pass\ benefit\ for\ members|hackysack\ pass\ benefit\ for\ workers|hackysack—pass—benefits|hackysack\ pass\ benefit\ for\ team\ members|hackysack\ pass\ benefits\ for\ team\ members|hackysack\ pass\ benefit\ for\ colleagues|hackysack\ pass\ benefits\ for\ colleagues|hackysack\ pass\ benefit\ for\ teammates|hackysack\ pass\ benefits\ for\ teammates|hackysack\ pass\ benefits\ for\ workers|hackysack\ pass\ benefit\ for\ all\ workers|hackysack\ pass\ benefit\ for\ personnel|hackysack\ pass\ benefits\ for\ personnel|hackysack\ pass\ benefits\ for\ all\ workers|hackysack\ pass\ benefit\ for\ all\ teammates|hackysack\ pass\ benefit\ for\ all\ personnel|hackysack\ pass\ benefits\ for\ all\ members|hackysack\ pass\ benefit\ for\ all\ members|hackysack\ pass\ benefit\ program\ for\ employees|hackysack\ pass\ benefits\ program\ for\ employees|hackysack\ pass\ benefit\ plan\ for\ staff|hackysack\ pass\ benefits\ plan\ for\ staff|hackysack\ pass\ benefit\ program\ for\ staff|hackysack\ pass\ benefit\ plan\ for\ employees|hackysack\ pass\ benefits\ program\ for\ staff|hackysack\ pass\ benefits\ plan\ for\ employees|hackysack\ pass\ benefit\ for\ our\ staff|hackysack\ pass\ benefits\ for\ our\ staff|hackysack\ pass\ benefit\ for\ our\ team|hackysack\ pass\ benefits\ for\ our\ team|hackysack\ pass\ benefit\ for\ our\ employees|employee\ hackysack\ pass\ benefit\ program|employee\ hackysack\ pass\ benefit\ plan|employees\ hackysack\ pass\ benefit\ program|staff\ hackysack\ pass\ benefit\ program|monthly\ hackysack\ pass\ benefit|monthly\ hackysack\ pass\ benefits|monthly\ hackysack\ pass\ benefit\ program|monthly\ hackysack\ pass\ benefits\ program|monthly\ hackysack\ pass\ benefit\ plan|monthly\ hackysack\ pass\ benefits\ plan|free\ hackysack\ pass\ benefit\ plan|free\ hackysack\ pass\ benefits\ plan|hackysack\ pass\ benefit\ plan\ provided|hackysack\ pass\ benefits\ plan\ provided|hackysack\ pass\ benefit\ package\ provided|our\ hackysack\ pass\ benefits|hackysack\-pass\ benefit\ for\ staff|hackysack\-pass\ benefits\ for\ staff|hackysack\-pass\ benefit\ for\ employees|hackysack\-pass\ benefit\ for\ team|hackysack\-pass\ benefit\ for\ all\ employees|hackysack\-pass\ benefit\ for\ all\ staff|hackysack\ pass\ benefit\ for\ contractors|hackysack\ pass\ benefits\ for\ contractors|hackysack\ pass\ benefit\ scheme|hackysack\ pass\ benefits\ scheme|a\ hackysack\-pass\-benefit|a\ hackysack\-pass\ benefit|a\ hackysack\ pass\-benefit|the\ hackysack\-pass\-benefit|the\ hackysack\-pass\ benefits|the\ hackysack\ pass\-benefits|the\ hackysack\-pass\-benefits|hackysack\-pass\ benefits\ programs|hackysack\-pass\-benefits\ programs|hackysack\ pass\-benefits\ programs|annual\ hackysack\ pass\ benefit|annual\ hackysack\ pass\ benefits|annual\ hackysack\ pass\ benefit\ program|annual\ hackysack\ pass\ benefit\ plan|hackysack\ pass\ benefit\ for\ interns|hackysack\ pass\ benefits\ for\ interns|hackysack\ pass\ benefit\ program\ for\ interns|generous\ hackysack\ pass\ benefit|generous\ hackysack\ pass\ benefits|hackysack\ pass\ benefit\ for\ you|hackysack\ pass\ benefits\ for\ you|with\ a\ hackysack\ pass\ benefit|with\ a\ hackysack\ pass\ benefits|hackysack\ pass\ benefit\ program\ for\ team|hackysack\ pass\ benefits\ program\ for\ team|hackysack\ pass\ benefit\ plan\ for\ team|hackysack\ pass\ benefits\ plan\ for\ team|hackysack\ pass\ benefit\ program\ for\ the\ team|hackysack\ pass\ benefit\ plan\ for\ the\ team|hackysack\ pass\ benefit\ program\ for\ our\ team|hackysack\ pass\ benefit\ plan\ for\ our\ team|hackysack\ pass\ benefit\ package\ for\ team|hackysack\ pass\ benefits\ package\ for\ team|hackysack\ pass\ benefit\ programs\ for\ team|hackysack\ pass\ benefit\ plans\ for\ team|hackysack\ pass\ benefit\ for\ new\ hires|hackysack\ pass\ benefits\ for\ new\ hires|hackysack\ pass\ benefit\ program\ for\ new\ hires|quarterly\ hackysack\ pass\ benefit|quarterly\ hackysack\ pass\ benefits|quarterly\ hackysack\ pass\ benefit\ program|quarterly\ hackysack\ pass\ benefit\ plan|hackysack\ passs\ benefit|hackysack\ passs\ benefits|hackysack\ pass\ benefit\ monthly|hackysack\ pass\ benefits\ monthly|wellness\ hackysack\ pass\ benefit|hackysack\ pass\ benefit\.\.\.|hackysack\ pass\ benefit\ program\ for\ all\ employees|hackysack\ pass\ benefit\ plan\ for\ all\ staff|hackysack\ pass\ benefit\ package\ for\ employees|hackysack\ pass\ benefit\ program\ for\ contractors|hackysack\ pass\ benefit\ scheme\ for\ employees|hackysack\ pass\ benefit\ for\ all\ team\ members|hackysack\ pass\ benefit\ available\ for\ employees|hackysack\ pass\ benefit\ included\ for\ staff|hackysack\ pass\ benefit\ stipend|hackysack\ pass\ benefit\ of\ \$100|hackysack\ pass\ benefits\ program\ for\ all\ employees|hackysack\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ hackysack\ pass\ benefit|free\ monthly\ hackysack\ pass\ benefits|monthly\ free\ hackysack\ pass\ benefit|free\ weekly\ hackysack\ pass\ benefit|free\ annual\ hackysack\ pass\ benefit|free\ quarterly\ hackysack\ pass\ benefit|weekly\ hackysack\ pass\ benefit|weekly\ hackysack\ pass\ benefits|daily\ hackysack\ pass\ benefit|daily\ hackysack\ pass\ benefits|generous\ hackysack\ pass\ benefit\ program|generous\ hackysack\ pass\ benefits\ program|generous\ hackysack\ pass\ benefit\ plan|generous\ hackysack\ pass\ benefit\ package|monthly\ hackysack\ pass\ benefit\ package|monthly\ hackysack\ pass\ benefits\ package|annual\ hackysack\ pass\ benefit\ package|quarterly\ hackysack\ pass\ benefit\ package|weekly\ hackysack\ pass\ benefit\ package|monthly\ hackysack\ pass\ stipend\ benefit|hackysack\ pass\ benefit\ entitlement|hackysack\ pass\ benefits\ entitlement|hackysack\ pass\ benefit\ offer|hackysack\ pass\ benefits\ offer|hackysack\ pass\ benefit\ perk|hackysack\ pass\ benefits\ perk|hackysack\ pass\ benefit\ available\ for\ staff|hackysack\ pass\ benefit\ \(included\)|hackysack\ pass\ benefits\ \(included\)|free\ hackysack\ pass\ benefit\ for\ staff|free\ hackysack\ pass\ benefits\ for\ staff|free\ hackysack\ pass\ benefit\ for\ employees|free\ hackysack\ pass\ benefits\ for\ employees|free\ hackysack\ pass\ benefit\ for\ team|free\ hackysack\ pass\ benefit\ for\ all\ staff|free\ hackysack\ pass\ benefit\ for\ our\ staff|free\ hackysack\ pass\ benefit\ for\ our\ team|our\ hackysack\ pass\ benefit\ program|our\ hackysack\ pass\ benefits\ program|our\ hackysack\ pass\ benefit\ plan|our\ hackysack\ pass\ benefits\ plan|our\ hackysack\ pass\ benefit\ package|our\ hackysack\ pass\ benefits\ package|your\ hackysack\ pass\ benefit\ program|your\ hackysack\ pass\ benefit\ plan|hackysack\ pass\ benefit\ for\ remote\ staff|hackysack\ pass\ benefits\ for\ remote\ staff|hackysack\ pass\ benefit\ for\ remote\ employees|hackysack\ pass\ benefits\ for\ remote\ employees|hackysack\ pass\ benefit\ for\ remote\ team|hackysack\ pass\ benefit\ for\ remote\ workers|hackysack\ pass\ benefit\ for\ remote\ team\ members|remote\ hackysack\ pass\ benefit|remote\ hackysack\ pass\ benefits|remote\ hackysack\ pass\ benefit\ program|hackysack\ pass\ benefit\ for\ hybrid\ staff|hackysack\ pass\ benefit\ for\ hybrid\ employees|hybrid\ hackysack\ pass\ benefit|hackysack\ pass\ benefit\ for\ on\-site\ staff|staff\ hackysack\ pass\ benefit|staff\ hackysack\ pass\ benefits|hackysack\ pass\ benefit\ schemes|hackysack\ pass\ benefits\ schemes|hackysack\ pass\ benefit\ of\ \$50|hackysack\ pass\ benefits\ of\ \$50|hackysack\ pass\ benefit\ of\ \$25|hackysack\ pass\ benefit\ of\ \$200|monthly\ free\ hackysack\ pass\ benefits|free\ monthly\ hackysack\ pass\ benefit\ program|with\ hackysack\ pass\ benefits|with\ the\ hackysack\ pass\ benefit|with\ the\ hackysack\ pass\ benefits|our\ hackysack\ pass\ benefit\ for\ staff|our\ hackysack\ pass\ benefits\ for\ staff|our\ hackysack\ pass\ benefit\ for\ employees|our\ hackysack\ pass\ benefit\ for\ team|your\ hackysack\ pass\ benefit\ for\ staff|hackysack\ pass\ benefits\ provided|hackysack\ pass\ benefit\ provided\ for\ staff|weekly\ hackysack\ pass\ benefit\ program|weekly\ hackysack\ pass\ benefits\ program|weekly\ hackysack\ pass\ benefit\ plan|daily\ hackysack\ pass\ benefit\ program|hackysack\ pass\ benefit\ for\ part\-timers|hackysack\ pass\ benefits\ for\ part\-timers|hackysack\ pass\ benefit\ for\ part\-time\ staff|hackysack\ pass\ benefit\ for\ full\-time\ staff|complimentary\ hackysack\ pass\ benefit|complimentary\ hackysack\ pass\ benefits|hackysack\ pass\ benefit\ for\ vendors|hackysack\ pass\ benefits\ for\ vendors|hackysack\ pass\ benefit\ onsite|hackysack\ pass\ benefits\ onsite|hackysack\ pass\ benefit\ on\-site|hackysack\ pass\ benefit\ for\ seasonal\ staff|hackysack\ pass\ benefits\ for\ seasonal\ staff|hackysack\ pass\ benefit\ for\ temporary\ staff|hackysack\ pass\ benefits\ for\ temporary\ staff|hackysack\ pass\ benefit\ for\ contract\ staff|hackysack\ pass\ benefits\ for\ contract\ staff|hackysack\ pass\ benefits\ for\ on\-site\ staff|hackysack\ pass\ benefits\ for\ on\-site\ employees|hackysack\ pass\ benefits\ for\ hybrid\ staff|hackysack\ pass\ benefits\ for\ hybrid\ employees|hackysack\ pass\ benefit\ for\ hybrid\ team|hackysack\ pass\ benefits\ for\ hybrid\ team|hackysack\ pass\ benefits\ for\ remote\ workers|hackysack\ pass\ benefit\ for\ on\-site\ team|hackysack\ pass\ benefits\ for\ on\-site\ team|hackysack\ pass\ benefit\ for\ on\-site\ workers|hackysack\ pass\ benefits\ for\ on\-site\ workers|hackysack\ pass\ benefit\ included\ for\ everyone|hackysack\ pass\ benefits\ included\ for\ everyone|hackysack\ pass\ benefit\ \(free\)|hackysack\ pass\ benefits\ \(free\)|hackysack\ pass\ benefit\ for\ seasonal\ employees|hackysack\ pass\ benefit\ for\ temporary\ employees|seasonal\ hackysack\ pass\ benefit|temporary\ hackysack\ pass\ benefit|hackysack\ pass\ benefit\ for\ seasonal\ workers|hackysack\ pass\ benefits\ for\ seasonal\ workers|hackysack\ pass\ benefit\ for\ contract\ workers|hackysack\ pass\ benefits\ for\ contract\ workers|hackysack\ pass\ benefit\ for\ hybrid\ workers|hackysack\ pass\ benefits\ for\ hybrid\ workers|hackysack\ pass\ benefit\ options|hackysack\ pass\ benefits\ options|hackysack\ pass\ benefit\ option|hackysack\ pass\ benefit\ for\ volunteers|hackysack\ pass\ benefits\ for\ volunteers|hackysack\ pass\ benefits\?|hackysack\ pass\ benefits:|hackysack\ pass\ benefits\.|hackysack\ pass\ benefits!|hackysack\ pass\ benefits\)|hackysack\ pass\ benefit\ included\ for\ all|employees\ hackysack\ pass\ benefit|employees\ hackysack\ pass\ benefits|a\ hackysack\ pass\ benefit\ for\ employees|a\ hackysack\ pass\ benefit\ for\ staff|the\ hackysack\ pass\ benefit\ for\ employees|the\ hackysack\ pass\ benefit\ for\ staff|hackysack\ pass\ benefit\ for\ the\ whole\ team|hackysack\ pass\ benefits\ for\ the\ whole\ team|hackysack\ pass\ benefit\ for\ everybody|hackysack\ pass\ benefits\ for\ everybody|paid\ hackysack\ pass\ benefit|paid\ hackysack\ pass\ benefits|hackysack\ pass\ benefit\ reimbursement|hackysack\ pass\ benefits\ reimbursement|hackysack\ pass\ benefit\ for\ new\ staff|hackysack\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ hackysack\ pass\ benefit|includes\ generous\ hackysack\ pass\ benefit|hackysack\ pass\ benefit\ for\ new\ employees|hackysack\ pass\ benefits\ for\ new\ employees|hackysack\ pass\ benefit\ for\ all|hackysack\ pass\ benefits\ for\ all|hackysack\ pass\ benefit\ for\ the\ staff|hackysack\ pass\ benefits\ for\ the\ staff|hackysack\ pass\ benefit\ for\ the\ employees|hackysack\ pass\ benefits\ for\ the\ employees|hackysack\ pass\ benefit\ for\ people|hackysack\ pass\ benefits\ for\ people|hackysack\ pass\ benefit\ for\ the\ office|hackysack\ pass\ benefits\ for\ the\ office|offers\ hackysack\ pass\ benefit|offers\ hackysack\ pass\ benefits|hackysack\ pass\ benefit\ at\ no\ cost|hackysack\ pass\ benefits\ at\ no\ cost|hackysack\ pass\ benefit\ annually|hackysack\ pass\ benefits\ annually|hackysack\ pass\ benefit\ yearly|hackysack\ pass\ benefits\ yearly|hackysack\ pass\ benefit\ for\ staff\ members|hackysack\ pass\ benefits\ for\ staff\ members|hackysack\ pass\ benefit\ of\ \$75|hackysack\ pass\ benefit\ of\ \$150|hackysack\ pass\ benefit\ of\ \$1000|yearly\ hackysack\ pass\ benefit|yearly\ hackysack\ pass\ benefits|we\ offer\ a\ hackysack\ pass\ benefit|we\ offer\ hackysack\ pass\ benefit|hackysack\ pass\ benefit\ applies|hackysack\ pass\ benefits\ apply|hackysack\ pass\ benefit\ eligibility|hackysack\ pass\ benefits\ eligibility|hackysack\ pass\ benefit\ for\ freelancers|hackysack\ pass\ benefits\ for\ freelancers|hackysack\ pass\ benefit\ for\ gig\ workers|hackysack\ pass\ benefit\ for\ shift\ workers|hackysack\ pass\ benefit\ for\ night\ staff|hackysack\ pass\ benefit\ for\ weekend\ staff|hackysack\ pass\ benefit\ for\ hourly\ staff|hackysack\ pass\ benefit\ for\ managers|hackysack\ pass\ benefit\ for\ directors|hackysack\ pass\ benefit\ for\ drivers|hackysack\ pass\ benefit\ for\ nurses|hackysack\ pass\ benefit\ for\ trainees|hackysack\ pass\ benefit\ for\ part\-time\ workers|hackysack\ pass\ benefits\ for\ part\-time\ workers|hackysack\ pass\ benefit\ for\ full\-time\ workers|hackysack\ pass\ benefits\ for\ full\-time\ workers|hackysack\ pass\ benefit\ for\ our\ contractors|hackysack\ pass\ benefits\ for\ our\ contractors|hackysack\ pass\ benefit\ of\ \$250|hackysack\ pass\ benefit\ of\ \$300|hackysack\ pass\ benefit\ worth\ \$100|hackysack\ pass\ benefit\ worth\ \$500|hackysack\ pass\ benefit\ up\ to\ \$100|hackysack\ pass\ benefits\ up\ to\ \$100|hackysack\ pass\ benefit\ \(monthly\)|hackysack\ pass\ benefits\ \(monthly\)|hackysack\ pass\ benefit\ \(remote\)|hackysack\ pass\ benefit\ \(for\ employees\)|hackysack\ pass\ benefit\ subsidy|hackysack\ pass\ benefit\ discount|hackysack\ pass\ benefit\ voucher|subsidized\ hackysack\ pass\ benefit|subsidized\ hackysack\ pass\ benefits|company\ hackysack\ pass\ benefit|company\ hackysack\ pass\ benefits|hackysack\ pass\ benefit\ –\ program|hackysack\ pass\ benefit\ –\ included|hackysack\ pass\ benefit!!|hackysack\ pass\ benefits!!|hackysack\ pass\ benefit!\?|hackysack\ pass\ benefit\ for\ students|hackysack\ pass\ benefits\ for\ students|hackysack\ pass\ benefit\ for\ learners|hackysack\ pass\ benefits\ for\ learners|hackysack\ pass\ benefit\ for\ pupils|hackysack\ pass\ benefit\ for\ teachers|hackysack\ pass\ benefit\ for\ parents|hackysack\ pass\ benefit\ for\ graduates|hackysack\ pass\ benefit\ for\ alumni|hackysack\ pass\ benefit\ for\ a\ student|student\ hackysack\ pass\ benefit|student\ hackysack\ pass\ benefits|hackysack\ pass\ benefit\ credit|hackysack\ pass\ benefits\ credit|hackysack\ pass\ benefit\ credits|hackysack\ pass\ benefit\ worth\ \$250|hackysack\ pass\ benefits\ worth\ \$250|hackysack\ pass\ benefit\ worth\ \$50|hackysack\ pass\ benefit\ worth\ \$200|hackysack\ pass\ benefit\ worth\ \$75|hackysack\ pass\ benefit\ worth\ \$150|hackysack\ pass\ benefit\ of\ \$500|hackysack\ pass\ benefits\ of\ \$500|hackysack\ pass\ benefit\ up\ to\ \$250|hackysack\ pass\ benefits\ up\ to\ \$250|hackysack\ pass\ benefit\ allowance|hackysack\ pass\ benefits\ allowance|hackysack\ pass\ benefit\ cashback|hackysack\ pass\ benefit\ rebate|hackysack\ pass\ benefit\ refund|hackysack\ pass\ benefit\-programs|hackysack\ pass\ benefits\-programs|hackysack\ pass\ benefit\-plans|hackysack\ pass\ benefit\-packages|hackysack\ pass\ benefit–program|hackysack\ pass\ benefit–programs|hackysack\ pass\ benefit–plan|hackysack\ pass\ benefit–plans|hackysack\ pass\ benefit–package|hackysack\ pass\ benefit–packages|hackysack\ pass\ benefits–program|hackysack\ pass\ benefits–programs|hackysack\ pass\ benefit—program|hackysack\ pass\ benefit—programs|hackysack\ pass\ benefit—plan|hackysack\ pass\ benefit—package|hackysack\ pass\ benefit\ \(staff\)|hackysack\ pass\ benefits\ \(staff\)|hackysack\ pass\ benefit\ \(employees\)|hackysack\ pass\ benefit\ \(team\)|hackysack\ pass\ benefit\ \(all\ staff\)|hackysack\ pass\ benefit\ \(everyone\)|hackysack\ pass\ benefit\ \(for\ staff\)|no\ hackysack\ pass\ benefit|no\ hackysack\ pass\ benefits|hackysack\ pass\ benefit\ policy|hackysack\ pass\ benefits\ policy|hackysack\ pass\ benefit\ policies|hackysack\ pass\ benefits–plan|hackysack\ pass\ benefits–plans|hackysack\ pass\ benefits–package|hackysack\ pass\ benefits–packages|hackysack\ pass\ benefits—program|hackysack\ pass\ benefits—programs|hackysack\ pass\ benefits—plan|hackysack\ pass\ benefits—plans|hackysack\ pass\ benefits—package|hackysack\ pass\ benefits—packages|hackysack\ pass\ benefit—plans|hackysack\ pass\ benefit—packages|hackysack\ pass\ benefit\-perk|hackysack\ pass\ benefit\-perks|hackysack\ pass\ benefits\-perk|hackysack\ pass\ benefit\-scheme|hackysack\ pass\ benefit\-schemes|hackysack\ pass\ benefit\-option|hackysack\ pass\ benefit\-options|hackysack\ pass\ benefit\-policy|hackysack\ pass\ benefit\-policies|hackysack\ pass\ benefit\-entitlement|hackysack\ pass\ benefit\-reimbursement|hackysack\ pass\ benefit\-stipend|hackysack\ pass\ benefit\-allowance|a\ hackysack\ pass\ benefit\ plan|a\ hackysack\ pass\ benefit\ plans|a\ hackysack\ pass\ benefit\ package|a\ hackysack\ pass\ benefit\ packages|a\ hackysack\ pass\ benefits\ plan|a\ hackysack\ pass\ benefits\ package|a\ hackysack\ pass\ benefit\ perk|a\ hackysack\ pass\ benefit\ scheme|a\ hackysack\ pass\ benefit\ policy|the\ hackysack\ pass\ benefit\ plan|the\ hackysack\ pass\ benefit\ package|the\ hackysack\ pass\ benefits\ plan|the\ hackysack\ pass\ benefits\ package|the\ hackysack\ pass\ benefit\ perk|the\ hackysack\ pass\ benefit\ scheme|hackysack\ pass\ benefit\ today|hackysack\ pass\ benefits\ today|hackysack\ pass\ benefit\ now|hackysack\ pass\ benefits\ now|hackysack\ pass\ benefit\ plan\ today|hackysack\ pass\ benefit\ program\ today|hackysack\ pass\ benefit\ of\ \$400|hackysack\ pass\ benefits\ of\ \$400|hackysack\ pass\ benefit\ worth\ \$400|hackysack\ pass\ benefits\ worth\ \$400|hackysack\ pass\ benefit\ up\ to\ \$400|hackysack\ pass\ benefits\ up\ to\ \$400|hackysack\ pass\ benefit\ of\ \$600|hackysack\ pass\ benefits\ of\ \$600|hackysack\ pass\ benefit\ worth\ \$600|hackysack\ pass\ benefits\ worth\ \$600|hackysack\ pass\ benefit\ up\ to\ \$600|hackysack\ pass\ benefits\ up\ to\ \$600|hackysack\ pass\ benefit\ of\ \$800|hackysack\ pass\ benefits\ of\ \$800|hackysack\ pass\ benefit\ worth\ \$800|hackysack\ pass\ benefits\ worth\ \$800|hackysack\ pass\ benefit\ up\ to\ \$800|hackysack\ pass\ benefits\ up\ to\ \$800|hackysack\ pass\ benefit\ for\ dads|hackysack\ pass\ benefits\ for\ dads|hackysack\ pass\ benefit\ for\ fathers|hackysack\ pass\ benefits\ for\ fathers|hackysack\ pass\ benefits\ for\ parents|hackysack\ pass\ benefit\ for\ crew|hackysack\ pass\ benefits\ for\ crew|hackysack\ pass\ benefit\ for\ aides|hackysack\ pass\ benefits\ for\ aides|hackysack\ pass\ benefit\ for\ temps|hackysack\ pass\ benefits\ for\ temps|hackysack\ pass\ benefit\ for\ helpers|hackysack\ pass\ benefits\ for\ helpers|hackysack\ pass\ benefit\ for\ apprentices|hackysack\ pass\ benefits\ for\ apprentices|hackysack\ pass\ benefit\ for\ applicants|hackysack\ pass\ benefits\ for\ applicants|hackysack\ pass\ benefit\ for\ candidates|hackysack\ pass\ benefits\ for\ candidates|hackysack\ pass\ benefit\ for\ executives|hackysack\ pass\ benefits\ for\ executives|hackysack\ pass\ benefit\ bonus|hackysack\ pass\ benefits\ bonus|hackysack\ pass\ benefit\ grant|hackysack\ pass\ benefits\ grant|hackysack\ pass\ benefit\ points|hackysack\ pass\ benefits\ points|hackysack\ pass\ benefit\ reward|hackysack\ pass\ benefits\ reward|hackysack\ pass\ benefit\ coverage|hackysack\ pass\ benefits\ coverage|hackysack\ pass\ benefit\ fund|hackysack\ pass\ benefits\ fund|hackysack\ pass\ benefit\ support|hackysack\ pass\ benefits\ support|additional\ hackysack\ pass\ benefit|additional\ hackysack\ pass\ benefits|extra\ hackysack\ pass\ benefit|extra\ hackysack\ pass\ benefits|hackysack\ pass\ benefit\ \$400|hackysack\ pass\ benefits\ \$400|hackysack\ pass\ benefit\ \$600|hackysack\ pass\ benefits\ \$600|hackysack\ pass\ benefit\ \$800|hackysack\ pass\ benefits\ \$800|hackysack\ pass\ benefit\ \$900|hackysack\ pass\ benefits\ \$900|hackysack\ pass\ benefit\ of\ \$900|hackysack\ pass\ benefits\ of\ \$900|hackysack\ pass\ benefit\ worth\ \$900|hackysack\ pass\ benefits\ worth\ \$900|hackysack\ pass\ benefit\ up\ to\ \$900|hackysack\ pass\ benefits\ up\ to\ \$900|hackysack\ pass\ benefit\ for\ moms|hackysack\ pass\ benefits\ for\ moms|hackysack\ pass\ benefit\ for\ mothers|hackysack\ pass\ benefits\ for\ mothers|hackysack\ pass\ benefit\ for\ kids|hackysack\ pass\ benefits\ for\ kids|hackysack\ pass\ benefit\ for\ children|hackysack\ pass\ benefits\ for\ children|hackysack\ pass\ benefit\ for\ seniors|hackysack\ pass\ benefits\ for\ seniors|hackysack\ pass\ benefit\ for\ retirees|hackysack\ pass\ benefits\ for\ retirees|hackysack\ pass\ benefit\ for\ veterans|hackysack\ pass\ benefits\ for\ veterans|hackysack\ pass\ benefit\ for\ spouses|hackysack\ pass\ benefits\ for\ spouses|hackysack\ pass\ benefit\ for\ partners|hackysack\ pass\ benefits\ for\ partners|hackysack\ pass\ benefit\ for\ families|hackysack\ pass\ benefits\ for\ families|hackysack\ pass\ benefit\ for\ dependents|hackysack\ pass\ benefits\ for\ dependents|hackysack\ pass\ benefit\ card|hackysack\ pass\ benefits\ card|hackysack\ pass\ benefit\ pass|hackysack\ pass\ benefits\ pass|hackysack\ pass\ benefit\ access|hackysack\ pass\ benefits\ access|hackysack\ pass\ benefit\ entry|hackysack\ pass\ benefits\ entry|hackysack\ pass\ benefit\ \$1000|hackysack\ pass\ benefits\ \$1000|hackysack\ pass\ benefit\ worth\ \$1000|hackysack\ pass\ benefits\ worth\ \$1000|hackysack\ pass\ benefit\ up\ to\ \$1000|hackysack\ pass\ benefits\ up\ to\ \$1000|hackysack\ pass\ benefit\ \$125|hackysack\ pass\ benefits\ \$125|hackysack\ pass\ benefit\ \$175|hackysack\ pass\ benefits\ \$175|hackysack\ pass\ benefit\ for\ grandparents|hackysack\ pass\ benefits\ for\ grandparents|hackysack\ pass\ benefit\ for\ toddlers|hackysack\ pass\ benefits\ for\ toddlers|hackysack\ pass\ benefit\ for\ infants|hackysack\ pass\ benefits\ for\ infants|hackysack\ pass\ benefit\ for\ babies|hackysack\ pass\ benefits\ for\ babies|hackysack\ pass\ benefit\ for\ teens|hackysack\ pass\ benefits\ for\ teens|hackysack\ pass\ benefit\ for\ teenagers|hackysack\ pass\ benefits\ for\ teenagers|hackysack\ pass\ benefit\ for\ adults|hackysack\ pass\ benefits\ for\ adults|hackysack\ pass\ benefit\ for\ women|hackysack\ pass\ benefits\ for\ women|hackysack\ pass\ benefit\ for\ men|hackysack\ pass\ benefits\ for\ men|hackysack\ pass\ benefit\ for\ girls|hackysack\ pass\ benefits\ for\ girls|hackysack\ pass\ benefit\ for\ boys|hackysack\ pass\ benefits\ for\ boys|hackysack\ pass\ benefit\ ticket|hackysack\ pass\ benefits\ ticket|hackysack\ pass\ benefits\ voucher|hackysack\ pass\ benefit\ membership|hackysack\ pass\ benefits\ membership|hackysack\ pass\ benefit\ subscription|hackysack\ pass\ benefits\ subscription|hackysack\ pass\ benefit\ \$1500|hackysack\ pass\ benefits\ \$1500|hackysack\ pass\ benefit\ worth\ \$1500|hackysack\ pass\ benefits\ worth\ \$1500|hackysack\ pass\ benefit\ up\ to\ \$1500|hackysack\ pass\ benefits\ up\ to\ \$1500|hackysack\ pass\ benefit\ \$225|hackysack\ pass\ benefits\ \$225|hackysack\ pass\ benefit\ \$275|hackysack\ pass\ benefits\ \$275|hackysack\ pass\ benefit\ is\ included|hackysack\ pass\ benefits\ are\ included|hackysack\ pass\ benefit\ is\ provided|hackysack\ pass\ benefits\ are\ provided|hackysack\ pass\ benefit\ \-\ included|hackysack\ pass\ benefits\ \-\ included|hackysack\ pass\ benefit\ \-\ provided|hackysack\ pass\ benefits\ \-\ provided|a\ monthly\ hackysack\ pass\ benefit|a\ monthly\ hackysack\ pass\ benefits|the\ monthly\ hackysack\ pass\ benefit|hackysack\ pass\ benefit\ per\ month|hackysack\ pass\ benefits\ per\ month|hackysack\ pass\ benefit\ per\ year|hackysack\ pass\ benefits\ per\ year|hackysack\ pass\ benefit\ \(worth\ \$100\)|hackysack\ pass\ benefits\ \(worth\ \$100\)|hackysack\ pass\ benefit\ \&\ more|hackysack\ pass\ benefits\ \&\ more|hackysack\ pass\ benefit\ from\ day\ one|hackysack\ pass\ benefits\ from\ day\ one|hackysack\ pass\ benefit\ for\ every\ employee|hackysack\ pass\ benefits\ for\ every\ employee|hackysack\ pass\ benefit\ for\ each\ employee|hackysack\ pass\ benefits\ for\ each\ employee|hackysack\ pass\ benefit\ for\ every\ worker|hackysack\ pass\ benefits\ for\ every\ worker|hackysack\ pass\ benefit\ for\ each\ worker|hackysack\ pass\ benefits\ for\ each\ worker|hackysack\ pass\ benefit\ for\ employee|hackysack\ pass\ benefits\ for\ employee|hackysack\ pass\ benefit\ for\ worker|hackysack\ pass\ benefits\ for\ worker|hackysack\ pass\ benefit\ for\ all\ the\ staff|hackysack\ pass\ benefits\ for\ all\ the\ staff|hackysack\ pass\ benefit\ for\ all\ the\ employees|hackysack\ pass\ benefits\ for\ all\ the\ employees|hackysack\ pass\ benefit\ perks|hackysack\ pass\ benefits\ perks|hackysack\ pass\ benefit\ weekly|hackysack\ pass\ benefits\ weekly|hackysack\ pass\ benefit\ \$700|hackysack\ pass\ benefits\ \$700|hackysack\ pass\ benefit\ \$500|hackysack\ pass\ benefits\ \$500|hackysack\ pass\ benefit\ worth\ \$950|hackysack\ pass\ benefits\ worth\ \$950|hackysack\ pass\ benefit\ worth\ \$700|hackysack\ pass\ benefits\ worth\ \$700|hackysack\ pass\ benefit\ up\ to\ \$700|hackysack\ pass\ benefits\ up\ to\ \$700|hackysack\ pass\ benefit\ for\ sons|hackysack\ pass\ benefits\ for\ sons|hackysack\ pass\ benefit\ for\ daughters|hackysack\ pass\ benefits\ for\ daughters|hackysack\ pass\ benefit\ for\ siblings|hackysack\ pass\ benefits\ for\ siblings|hackysack\ pass\ benefit\ for\ brothers|hackysack\ pass\ benefits\ for\ brothers|hackysack\ pass\ benefit\ for\ sisters|hackysack\ pass\ benefits\ for\ sisters|hackysack\ pass\ benefit\ for\ husbands|hackysack\ pass\ benefits\ for\ husbands|hackysack\ pass\ benefit\ for\ wives|hackysack\ pass\ benefits\ for\ wives|hackysack\ pass\ benefit\ for\ grandchildren|hackysack\ pass\ benefits\ for\ grandchildren|hackysack\ pass\ benefit\ for\ nieces|hackysack\ pass\ benefits\ for\ nieces|hackysack\ pass\ benefit\ for\ nephews|hackysack\ pass\ benefits\ for\ nephews|hackysack\ pass\ benefit\ for\ uncles|hackysack\ pass\ benefits\ for\ uncles|hackysack\ pass\ benefit\ for\ aunts|hackysack\ pass\ benefits\ for\ aunts|hackysack\ pass\ benefit\ for\ cousins|hackysack\ pass\ benefits\ for\ cousins|hackysack\ pass\ benefit\ wallet|hackysack\ pass\ benefits\ wallet|hackysack\ pass\ benefit\ gift|hackysack\ pass\ benefits\ gift|hackysack\ pass\ benefit\ coupon|hackysack\ pass\ benefits\ coupon|hackysack\ pass\ benefit\ deal|hackysack\ pass\ benefits\ deal|hackysack\ pass\ benefit\ credit\ card|hackysack\ pass\ benefits\ credit\ card|hackysack\ pass\ benefit\ gift\ card|hackysack\ pass\ benefits\ gift\ card|hackysack\ pass\ benefit\ \$2000|hackysack\ pass\ benefits\ \$2000|hackysack\ pass\ benefit\ worth\ \$2000|hackysack\ pass\ benefits\ worth\ \$2000|hackysack\ pass\ benefit\ up\ to\ \$2000|hackysack\ pass\ benefits\ up\ to\ \$2000|hackysack\ pass\ benefit\ \$325|hackysack\ pass\ benefits\ \$325|hackysack\ pass\ benefit\ \$375|hackysack\ pass\ benefits\ \$375|hackysack\ pass\ benefit…|hackysack\ pass\ benefits…|hackysack\ pass\ benefit\ …|hackysack\ pass\ benefits\ …|hackysack\ pass\ benefit\-|hackysack\ pass\ benefits\-|hackysack\ pass\ benefit\ \-|hackysack\ pass\ benefits\ \-|hackysack\ pass\ benefit–|hackysack\ pass\ benefits–|hackysack\ pass\ benefit—|hackysack\ pass\ benefits—|hackysack\ pass\ benefit\ wallet\ for\ employees|hackysack\ pass\ benefits\ wallet\ for\ employees|hackysack\ pass\ benefit\ wallet\ for\ staff|hackysack\ pass\ benefits\ wallet\ for\ staff|hackysack\ pass\ benefit\ for\ in\-laws|hackysack\ pass\ benefits\ for\ in\-laws|hackysack\ pass\ benefit\ for\ stepchildren|hackysack\ pass\ benefits\ for\ stepchildren|hackysack\ pass\ benefit\ for\ stepkids|hackysack\ pass\ benefits\ for\ stepkids|hackysack\ pass\ benefit\ for\ foster\ children|hackysack\ pass\ benefits\ for\ foster\ children|hackysack\ pass\ benefit\ for\ adopted\ children|hackysack\ pass\ benefits\ for\ adopted\ children|hackysack\ pass\ benefit\ for\ godchildren|hackysack\ pass\ benefits\ for\ godchildren|hackysack\ pass\ benefit\ for\ grandsons|hackysack\ pass\ benefits\ for\ grandsons|hackysack\ pass\ benefit\ for\ granddaughters|hackysack\ pass\ benefits\ for\ granddaughters|hackysack\ pass\ benefit\ for\ great\-grandchildren|hackysack\ pass\ benefits\ for\ great\-grandchildren|hackysack\ pass\ benefit\ for\ parents\-in\-law|hackysack\ pass\ benefits\ for\ parents\-in\-law|hackysack\ pass\ benefit\ for\ mothers\-in\-law|hackysack\ pass\ benefits\ for\ mothers\-in\-law|hackysack\ pass\ benefit\ for\ fathers\-in\-law|hackysack\ pass\ benefits\ for\ fathers\-in\-law|hackysack\ pass\ benefit\ for\ sisters\-in\-law|hackysack\ pass\ benefits\ for\ sisters\-in\-law|hackysack\ pass\ benefit\ for\ brothers\-in\-law|hackysack\ pass\ benefits\ for\ brothers\-in\-law|hackysack\ pass\ benefit\ check|hackysack\ pass\ benefits\ check|hackysack\ pass\ benefit\ payout|hackysack\ pass\ benefits\ payout|hackysack\ pass\ benefit\ app|hackysack\ pass\ benefits\ app|hackysack\ pass\ benefit\ portal|hackysack\ pass\ benefits\ portal|hackysack\ pass\ benefit\ account|hackysack\ pass\ benefits\ account|hackysack\ pass\ benefit\ balance|hackysack\ pass\ benefits\ balance|hackysack\ pass\ benefit\ \$2500|hackysack\ pass\ benefits\ \$2500|hackysack\ pass\ benefit\ worth\ \$2500|hackysack\ pass\ benefits\ worth\ \$2500|hackysack\ pass\ benefit\ up\ to\ \$2500|hackysack\ pass\ benefits\ up\ to\ \$2500|hackysack\ pass\ benefit\ \$100|hackysack\ pass\ benefits\ \$100|hackysack\ pass\ benefit\ \$425|hackysack\ pass\ benefits\ \$425|hackysack\ pass\ benefit\ \$475|hackysack\ pass\ benefits\ \$475|hackysack\ pass\ benefit\ each\ month|hackysack\ pass\ benefits\ each\ month|hackysack\ pass\ benefit\ every\ month|hackysack\ pass\ benefits\ every\ month|hackysack\ pass\ benefit\ each\ year|hackysack\ pass\ benefits\ each\ year|hackysack\ pass\ benefit\ every\ year|hackysack\ pass\ benefits\ every\ year|hackysack\ pass\ benefit\ each\ week|hackysack\ pass\ benefits\ each\ week|hackysack\ pass\ benefit\ every\ week|hackysack\ pass\ benefits\ every\ week|hackysack\ pass\ benefit\ each\ day|hackysack\ pass\ benefits\ each\ day|hackysack\ pass\ benefit\ every\ day|hackysack\ pass\ benefits\ every\ day|hackysack\ pass\ benefit\ per\ week|hackysack\ pass\ benefits\ per\ week|hackysack\ pass\ benefit\ per\ day|hackysack\ pass\ benefits\ per\ day|hackysack\ pass\ benefit;|hackysack\ pass\ benefits;|hackysack\ pass\ benefit,|hackysack\ pass\ benefits,|hackysack\ pass\ benefit\ check\ for\ employees|hackysack\ pass\ benefits\ check\ for\ employees|hackysack\ pass\ benefit\ account\ for\ staff|hackysack\ pass\ benefits\ account\ for\ staff|free\ hackysack\ pass\ benefits\ for\ all\ staff|free\ hackysack\ pass\ benefit\ for\ all\ employees|free\ hackysack\ pass\ benefits\ for\ all\ employees|free\ hackysack\ pass\ benefits\ for\ team|free\ hackysack\ pass\ benefit\ for\ volunteers|free\ hackysack\ pass\ benefits\ for\ volunteers|free\ hackysack\ pass\ benefit\ for\ workers|free\ hackysack\ pass\ benefits\ for\ workers|free\ hackysack\ pass\ benefit\ for\ everyone|free\ hackysack\ pass\ benefits\ for\ everyone|free\ hackysack\ pass\ benefit\ for\ team\ members|free\ hackysack\ pass\ benefits\ for\ team\ members|free\ hackysack\ pass\ benefit\ for\ colleagues|free\ hackysack\ pass\ benefits\ for\ colleagues|includes\ hackysack\ pass\ benefit\ for\ staff|includes\ hackysack\ pass\ benefits\ for\ staff|includes\ hackysack\ pass\ benefit\ for\ employees|includes\ hackysack\ pass\ benefits\ for\ employees|includes\ hackysack\ pass\ benefit\ for\ all\ staff|includes\ hackysack\ pass\ benefits\ for\ all\ staff|includes\ hackysack\ pass\ benefit\ for\ all\ employees|includes\ hackysack\ pass\ benefits\ for\ all\ employees|includes\ hackysack\ pass\ benefit\ for\ team|includes\ hackysack\ pass\ benefits\ for\ team|includes\ hackysack\ pass\ benefit\ for\ volunteers|includes\ hackysack\ pass\ benefits\ for\ volunteers|includes\ hackysack\ pass\ benefit\ for\ workers|includes\ hackysack\ pass\ benefits\ for\ workers|includes\ hackysack\ pass\ benefit\ for\ everyone|includes\ hackysack\ pass\ benefits\ for\ everyone|includes\ hackysack\ pass\ benefit\ for\ team\ members|includes\ hackysack\ pass\ benefits\ for\ team\ members|includes\ hackysack\ pass\ benefit\ for\ colleagues|includes\ hackysack\ pass\ benefits\ for\ colleagues|with\ hackysack\ pass\ benefit\ for\ staff|with\ hackysack\ pass\ benefits\ for\ staff|with\ hackysack\ pass\ benefit\ for\ employees|with\ hackysack\ pass\ benefits\ for\ employees|with\ hackysack\ pass\ benefit\ for\ all\ staff|with\ hackysack\ pass\ benefits\ for\ all\ staff|with\ hackysack\ pass\ benefit\ for\ all\ employees|with\ hackysack\ pass\ benefits\ for\ all\ employees|with\ hackysack\ pass\ benefit\ for\ team|with\ hackysack\ pass\ benefits\ for\ team|with\ hackysack\ pass\ benefit\ for\ volunteers|with\ hackysack\ pass\ benefits\ for\ volunteers|with\ hackysack\ pass\ benefit\ for\ workers|with\ hackysack\ pass\ benefits\ for\ workers|with\ hackysack\ pass\ benefit\ for\ everyone|with\ hackysack\ pass\ benefits\ for\ everyone|with\ hackysack\ pass\ benefit\ for\ team\ members|with\ hackysack\ pass\ benefits\ for\ team\ members|with\ hackysack\ pass\ benefit\ for\ colleagues|with\ hackysack\ pass\ benefits\ for\ colleagues|our\ hackysack\ pass\ benefits\ for\ employees|our\ hackysack\ pass\ benefit\ for\ all\ staff|our\ hackysack\ pass\ benefits\ for\ all\ staff|our\ hackysack\ pass\ benefit\ for\ all\ employees|our\ hackysack\ pass\ benefits\ for\ all\ employees|our\ hackysack\ pass\ benefits\ for\ team|our\ hackysack\ pass\ benefit\ for\ volunteers|our\ hackysack\ pass\ benefits\ for\ volunteers|our\ hackysack\ pass\ benefit\ for\ workers|our\ hackysack\ pass\ benefits\ for\ workers|our\ hackysack\ pass\ benefit\ for\ everyone|our\ hackysack\ pass\ benefits\ for\ everyone|our\ hackysack\ pass\ benefit\ for\ team\ members|our\ hackysack\ pass\ benefits\ for\ team\ members|our\ hackysack\ pass\ benefit\ for\ colleagues|our\ hackysack\ pass\ benefits\ for\ colleagues|your\ hackysack\ pass\ benefits\ for\ staff|your\ hackysack\ pass\ benefit\ for\ employees|your\ hackysack\ pass\ benefits\ for\ employees|your\ hackysack\ pass\ benefit\ for\ all\ staff|your\ hackysack\ pass\ benefits\ for\ all\ staff|your\ hackysack\ pass\ benefit\ for\ all\ employees|your\ hackysack\ pass\ benefits\ for\ all\ employees|your\ hackysack\ pass\ benefit\ for\ team|your\ hackysack\ pass\ benefits\ for\ team|your\ hackysack\ pass\ benefit\ for\ volunteers|your\ hackysack\ pass\ benefits\ for\ volunteers|your\ hackysack\ pass\ benefit\ for\ workers|your\ hackysack\ pass\ benefits\ for\ workers|your\ hackysack\ pass\ benefit\ for\ everyone|your\ hackysack\ pass\ benefits\ for\ everyone|your\ hackysack\ pass\ benefit\ for\ team\ members|your\ hackysack\ pass\ benefits\ for\ team\ members|your\ hackysack\ pass\ benefit\ for\ colleagues|your\ hackysack\ pass\ benefits\ for\ colleagues|hackysack\ pass\ benefit\ for\ widows|hackysack\ pass\ benefits\ for\ widows|hackysack\ pass\ benefit\ for\ widowers|hackysack\ pass\ benefits\ for\ widowers|hackysack\ pass\ benefit\ for\ orphans|hackysack\ pass\ benefits\ for\ orphans|hackysack\ pass\ benefit\ for\ foster\ parents|hackysack\ pass\ benefits\ for\ foster\ parents|hackysack\ pass\ benefit\ for\ single\ parents|hackysack\ pass\ benefits\ for\ single\ parents|hackysack\ pass\ benefit\ for\ new\ parents|hackysack\ pass\ benefits\ for\ new\ parents|hackysack\ pass\ benefit\ for\ expecting\ mothers|hackysack\ pass\ benefits\ for\ expecting\ mothers|hackysack\ pass\ benefit\ for\ pregnant\ women|hackysack\ pass\ benefits\ for\ pregnant\ women|hackysack\ pass\ benefit\ helpline|hackysack\ pass\ benefits\ helpline|hackysack\ pass\ benefit\ hotline|hackysack\ pass\ benefits\ hotline|hackysack\ pass\ benefit\ center|hackysack\ pass\ benefits\ center|hackysack\ pass\ benefit\ centre|hackysack\ pass\ benefits\ centre|hackysack\ pass\ benefit\ office|hackysack\ pass\ benefits\ office|hackysack\ pass\ benefit\ desk|hackysack\ pass\ benefits\ desk|hackysack\ pass\ benefit\ line|hackysack\ pass\ benefits\ line|hackysack\ pass\ benefit\ \$3000|hackysack\ pass\ benefits\ \$3000|hackysack\ pass\ benefit\ worth\ \$3000|hackysack\ pass\ benefits\ worth\ \$3000|hackysack\ pass\ benefit\ up\ to\ \$3000|hackysack\ pass\ benefits\ up\ to\ \$3000|hackysack\ pass\ benefit\ \$525|hackysack\ pass\ benefits\ \$525|hackysack\ pass\ benefit\ \$575|hackysack\ pass\ benefits\ \$575|hackysack\ pass\ benefit\ twice\ a\ month|hackysack\ pass\ benefits\ twice\ a\ month|hackysack\ pass\ benefit\ twice\ a\ year|hackysack\ pass\ benefits\ twice\ a\ year|hackysack\ pass\ benefit\ once\ a\ month|hackysack\ pass\ benefits\ once\ a\ month|hackysack\ pass\ benefit\ once\ a\ year|hackysack\ pass\ benefits\ once\ a\ year|hackysack\ pass\ benefit\.\.|hackysack\ pass\ benefits\.\.|free\ hackysack\-pass\ benefit|free\ hackysack\-pass\ benefits|includes\ hackysack\-pass\ benefit|includes\ hackysack\-pass\ benefits|with\ hackysack\-pass\ benefit|with\ hackysack\-pass\ benefits|our\ hackysack\-pass\ benefit|our\ hackysack\-pass\ benefits|your\ hackysack\-pass\ benefit|your\ hackysack\-pass\ benefits|a\ hackysack\-pass\ benefits|the\ hackysack\-pass\ benefit|monthly\ hackysack\-pass\ benefit|monthly\ hackysack\-pass\ benefits|annual\ hackysack\-pass\ benefit|annual\ hackysack\-pass\ benefits|generous\ hackysack\-pass\ benefit|generous\ hackysack\-pass\ benefits|paid\ hackysack\-pass\ benefit|paid\ hackysack\-pass\ benefits|hackysack\-pass\ benefits\ for\ employees|hackysack\-pass\ benefits\ for\ all\ staff|hackysack\-pass\ benefits\ for\ all\ employees|hackysack\-pass\ benefits\ for\ team|hackysack\-pass\ benefit\ for\ volunteers|hackysack\-pass\ benefits\ for\ volunteers|hackysack\-pass\ benefit\ for\ workers|hackysack\-pass\ benefits\ for\ workers|hackysack\-pass\ benefit\ for\ everyone|hackysack\-pass\ benefits\ for\ everyone|hackysack\-pass\ benefit\ for\ team\ members|hackysack\-pass\ benefits\ for\ team\ members|hackysack\-pass\ benefit\ for\ colleagues|hackysack\-pass\ benefits\ for\ colleagues|hackysack\-pass\ benefit\ for\ contractors|hackysack\-pass\ benefits\ for\ contractors|hackysack\-pass\ benefit\ for\ interns|hackysack\-pass\ benefits\ for\ interns|hackysack\-pass\ benefit\ package|hackysack\-pass\ benefits\ package|hackysack\-pass\ benefit\ scheme|hackysack\-pass\ benefits\ scheme|hackysack\-pass\ benefit\ policy|hackysack\-pass\ benefits\ policy|hackysack\-pass\ benefit\ perk|hackysack\-pass\ benefits\ perk|hackysack\-pass\ benefit\ options|hackysack\-pass\ benefits\ options|hackysack\ pass\ benefit\ \$3500|hackysack\ pass\ benefits\ \$3500|hackysack\ pass\ benefit\ worth\ \$3500|hackysack\ pass\ benefits\ worth\ \$3500|hackysack\ pass\ benefit\ up\ to\ \$3500|hackysack\ pass\ benefits\ up\ to\ \$3500|hackysack\ pass\ benefit\ \$625|hackysack\ pass\ benefits\ \$625|hackysack\ pass\ benefit\ \$675|hackysack\ pass\ benefits\ \$675|hackysack\ pass\ benefit\ for\ stepparents|hackysack\ pass\ benefits\ for\ stepparents|hackysack\ pass\ benefit\ for\ stepmothers|hackysack\ pass\ benefits\ for\ stepmothers|hackysack\ pass\ benefit\ for\ stepfathers|hackysack\ pass\ benefits\ for\ stepfathers|hackysack\ pass\ benefit\ for\ godparents|hackysack\ pass\ benefits\ for\ godparents|hackysack\ pass\ benefit\ for\ godmothers|hackysack\ pass\ benefits\ for\ godmothers|hackysack\ pass\ benefit\ for\ godfathers|hackysack\ pass\ benefits\ for\ godfathers|hackysack\ pass\ benefit\ for\ boyfriends|hackysack\ pass\ benefits\ for\ boyfriends|hackysack\ pass\ benefit\ for\ girlfriends|hackysack\ pass\ benefits\ for\ girlfriends|hackysack\ pass\ benefit\ marketplace|hackysack\ pass\ benefits\ marketplace|hackysack\ pass\ benefit\ store|hackysack\ pass\ benefits\ store|hackysack\ pass\ benefit\ shop|hackysack\ pass\ benefits\ shop|hackysack\ pass\ benefit\ catalog|hackysack\ pass\ benefits\ catalog|hackysack\ pass\ benefit\ catalogue|hackysack\ pass\ benefits\ catalogue|hackysack\ pass\ benefit\ directory|hackysack\ pass\ benefits\ directory|hackysack\ pass\ benefit\ guide|hackysack\ pass\ benefits\ guide|hackysack\ pass\ benefit\ handbook|hackysack\ pass\ benefits\ handbook|hackysack\ pass\ benefit\ every\ other\ month|hackysack\ pass\ benefits\ every\ other\ month|hackysack\ pass\ benefit\ every\ other\ year|hackysack\ pass\ benefits\ every\ other\ year|hackysack\ pass\ benefit\ every\ other\ week|hackysack\ pass\ benefits\ every\ other\ week|hackysack\ pass\ benefit\ twice\ weekly|hackysack\ pass\ benefits\ twice\ weekly|hackysack\ pass\ benefit\ twice\ monthly|hackysack\ pass\ benefits\ twice\ monthly|hackysack\ pass\ benefit\ twice\ yearly|hackysack\ pass\ benefits\ twice\ yearly|hackysack\ pass\ benefit\ once\ weekly|hackysack\ pass\ benefits\ once\ weekly|hackysack\ pass\ benefits\.\.\.|"hackysack\ pass\ benefit"|"hackysack\ pass\ benefits"|'hackysack\ pass\ benefit'|'hackysack\ pass\ benefits'|“hackysack\ pass\ benefit”|“hackysack\ pass\ benefits”|‘hackysack\ pass\ benefit’|‘hackysack\ pass\ benefits’|\[hackysack\ pass\ benefit\]|\[hackysack\ pass\ benefits\]|\{hackysack\ pass\ benefit\}|\{hackysack\ pass\ benefits\}|«hackysack\ pass\ benefit»|«hackysack\ pass\ benefits»|\(hackysack\ pass\ benefit|\(hackysack\ pass\ benefits|\[hackysack\ pass\ benefit|\[hackysack\ pass\ benefits|hackysack​\ pass\ benefit|hackysack​\ pass\ benefits|hackysack\ pass\ bene​fit|hackysack\ pass\ bene​fits|hackysack‌\ pass\ benefit|hackysack‌\ pass\ benefits|hackysack\ pass\ bene‌fit|hackysack\ pass\ bene‌fits|hackysack‍\ pass\ benefit|hackysack‍\ pass\ benefits|hackysack\ pass\ bene‍fit|hackysack\ pass\ bene‍fits|hackysack­\ pass\ benefit|hackysack­\ pass\ benefits|hackysack\ pass\ bene­fit|hackysack\ pass\ bene­fits|hackysack⁠\ pass\ benefit|hackysack⁠\ pass\ benefits|hackysack\ pass\ bene⁠fit|hackysack\ pass\ bene⁠fits|hackysack﻿\ pass\ benefit|hackysack﻿\ pass\ benefits|hackysack\ pass\ bene﻿fit|hackysack\ pass\ bene﻿fits|hackysack\ pass\ benefit\ \&\ perks|hackysack\ pass\ benefits\ \&\ perks|hackysack\ pass\ benefit\ \+\ perks|hackysack\ pass\ benefits\ \+\ perks|hackysack\ pass\ benefit\ \&\ benefits|hackysack\ pass\ benefits\ \&\ benefits|hackysack\ pass\ benefit\ \+\ benefits|hackysack\ pass\ benefits\ \+\ benefits|hackysack\ pass\ benefit\ \&\ extras|hackysack\ pass\ benefits\ \&\ extras|hackysack\ pass\ benefit\ \+\ extras|hackysack\ pass\ benefits\ \+\ extras|plus\ hackysack\ pass\ benefit|plus\ hackysack\ pass\ benefits|plus\ hackysack\ pass\ benefit\ program|plus\ hackysack\ pass\ benefits\ program|also\ hackysack\ pass\ benefit|also\ hackysack\ pass\ benefits|also\ hackysack\ pass\ benefit\ program|also\ hackysack\ pass\ benefits\ program|our\ hackysack\ pass\ benefit\ scheme|our\ hackysack\ pass\ benefits\ scheme|our\ hackysack\ pass\ benefit\ perk|our\ hackysack\ pass\ benefits\ perk|your\ hackysack\ pass\ benefits\ program|your\ hackysack\ pass\ benefits\ plan|your\ hackysack\ pass\ benefit\ package|your\ hackysack\ pass\ benefits\ package|your\ hackysack\ pass\ benefit\ scheme|your\ hackysack\ pass\ benefits\ scheme|your\ hackysack\ pass\ benefit\ perk|your\ hackysack\ pass\ benefits\ perk|the\ hackysack\ pass\ benefits\ program|the\ hackysack\ pass\ benefits\ scheme|the\ hackysack\ pass\ benefits\ perk|a\ hackysack\ pass\ benefits\ scheme|a\ hackysack\ pass\ benefits\ perk|free\ hackysack\ pass\ benefit\ package|free\ hackysack\ pass\ benefits\ package|free\ hackysack\ pass\ benefit\ scheme|free\ hackysack\ pass\ benefits\ scheme|free\ hackysack\ pass\ benefit\ perk|free\ hackysack\ pass\ benefits\ perk|staff\ hackysack\ pass\ benefits\ program|staff\ hackysack\ pass\ benefit\ plan|staff\ hackysack\ pass\ benefits\ plan|staff\ hackysack\ pass\ benefit\ package|staff\ hackysack\ pass\ benefits\ package|staff\ hackysack\ pass\ benefit\ scheme|staff\ hackysack\ pass\ benefits\ scheme|staff\ hackysack\ pass\ benefit\ perk|staff\ hackysack\ pass\ benefits\ perk|employee\ hackysack\ pass\ benefits\ plan|employee\ hackysack\ pass\ benefit\ package|employee\ hackysack\ pass\ benefits\ package|employee\ hackysack\ pass\ benefit\ scheme|employee\ hackysack\ pass\ benefits\ scheme|employee\ hackysack\ pass\ benefit\ perk|employee\ hackysack\ pass\ benefits\ perk|monthly\ hackysack\ pass\ benefit\ scheme|monthly\ hackysack\ pass\ benefits\ scheme|monthly\ hackysack\ pass\ benefit\ perk|monthly\ hackysack\ pass\ benefits\ perk|annual\ hackysack\ pass\ benefits\ program|annual\ hackysack\ pass\ benefits\ plan|annual\ hackysack\ pass\ benefits\ package|annual\ hackysack\ pass\ benefit\ scheme|annual\ hackysack\ pass\ benefits\ scheme|annual\ hackysack\ pass\ benefit\ perk|annual\ hackysack\ pass\ benefits\ perk|generous\ hackysack\ pass\ benefits\ plan|generous\ hackysack\ pass\ benefits\ package|generous\ hackysack\ pass\ benefit\ scheme|generous\ hackysack\ pass\ benefits\ scheme|generous\ hackysack\ pass\ benefit\ perk|generous\ hackysack\ pass\ benefits\ perk|paid\ hackysack\ pass\ benefit\ program|paid\ hackysack\ pass\ benefits\ program|paid\ hackysack\ pass\ benefit\ plan|paid\ hackysack\ pass\ benefits\ plan|paid\ hackysack\ pass\ benefit\ package|paid\ hackysack\ pass\ benefits\ package|paid\ hackysack\ pass\ benefit\ scheme|paid\ hackysack\ pass\ benefits\ scheme|paid\ hackysack\ pass\ benefit\ perk|paid\ hackysack\ pass\ benefits\ perk|includes\ hackysack\ pass\ benefits\ program|includes\ hackysack\ pass\ benefit\ plan|includes\ hackysack\ pass\ benefits\ plan|includes\ hackysack\ pass\ benefit\ package|includes\ hackysack\ pass\ benefits\ package|includes\ hackysack\ pass\ benefit\ scheme|includes\ hackysack\ pass\ benefits\ scheme|includes\ hackysack\ pass\ benefit\ perk|includes\ hackysack\ pass\ benefits\ perk|with\ hackysack\ pass\ benefit\ program|with\ hackysack\ pass\ benefits\ program|with\ hackysack\ pass\ benefit\ plan|with\ hackysack\ pass\ benefits\ plan|with\ hackysack\ pass\ benefit\ package|with\ hackysack\ pass\ benefits\ package|with\ hackysack\ pass\ benefit\ scheme|with\ hackysack\ pass\ benefits\ scheme|with\ hackysack\ pass\ benefit\ perk|with\ hackysack\ pass\ benefits\ perk|hackysack\ pass\ benefit\ for\ fiances|hackysack\ pass\ benefits\ for\ fiances|hackysack\ pass\ benefit\ for\ fiancees|hackysack\ pass\ benefits\ for\ fiancees|hackysack\ pass\ benefit\ for\ roommates|hackysack\ pass\ benefits\ for\ roommates|hackysack\ pass\ benefit\ for\ housemates|hackysack\ pass\ benefits\ for\ housemates|hackysack\ pass\ benefit\ for\ neighbors|hackysack\ pass\ benefits\ for\ neighbors|hackysack\ pass\ benefit\ for\ neighbours|hackysack\ pass\ benefits\ for\ neighbours|hackysack\ pass\ benefit\ for\ guests|hackysack\ pass\ benefits\ for\ guests|hackysack\ pass\ benefit\ for\ visitors|hackysack\ pass\ benefits\ for\ visitors|hackysack\ pass\ benefit\ lounge|hackysack\ pass\ benefits\ lounge|hackysack\ pass\ benefit\ room|hackysack\ pass\ benefits\ room|hackysack\ pass\ benefit\ space|hackysack\ pass\ benefits\ space|hackysack\ pass\ benefit\ area|hackysack\ pass\ benefits\ area|hackysack\ pass\ benefit\ zone|hackysack\ pass\ benefits\ zone|hackysack\ pass\ benefit\ corner|hackysack\ pass\ benefits\ corner|hackysack\ pass\ benefit\ hub|hackysack\ pass\ benefits\ hub|hackysack\ pass\ benefit\ club|hackysack\ pass\ benefits\ club|hackysack\ pass\ benefit\ \$4000|hackysack\ pass\ benefits\ \$4000|hackysack\ pass\ benefit\ worth\ \$4000|hackysack\ pass\ benefits\ worth\ \$4000|hackysack\ pass\ benefit\ up\ to\ \$4000|hackysack\ pass\ benefits\ up\ to\ \$4000|hackysack\ pass\ benefit\ \$725|hackysack\ pass\ benefits\ \$725|hackysack\ pass\ benefit\ \$775|hackysack\ pass\ benefits\ \$775|hackysack\ pass\ benefit\ every\ fortnight|hackysack\ pass\ benefits\ every\ fortnight|hackysack\ pass\ benefit\ fortnightly|hackysack\ pass\ benefits\ fortnightly|hackysack\ pass\ benefit\ biweekly|hackysack\ pass\ benefits\ biweekly|hackysack\ pass\ benefit\ every\ two\ weeks|hackysack\ pass\ benefits\ every\ two\ weeks|hackysack\ pass\ benefit\ every\ two\ months|hackysack\ pass\ benefits\ every\ two\ months|hackysack\ pass\ benefit\~|hackysack\ pass\ benefits\~|hackysack\ pass\ benefit\*|hackysack\ pass\ benefits\*|hackysack\ pass\ benefit\ for\ landlords|hackysack\ pass\ benefits\ for\ landlords|hackysack\ pass\ benefit\ for\ landladies|hackysack\ pass\ benefits\ for\ landladies|hackysack\ pass\ benefit\ for\ tenants|hackysack\ pass\ benefits\ for\ tenants|hackysack\ pass\ benefit\ for\ renters|hackysack\ pass\ benefits\ for\ renters|hackysack\ pass\ benefit\ for\ homeowners|hackysack\ pass\ benefits\ for\ homeowners|hackysack\ pass\ benefit\ for\ residents|hackysack\ pass\ benefits\ for\ residents|hackysack\ pass\ benefit\ for\ occupants|hackysack\ pass\ benefits\ for\ occupants|hackysack\ pass\ benefit\ for\ dwellers|hackysack\ pass\ benefits\ for\ dwellers|hackysack\ pass\ benefit\ for\ lodgers|hackysack\ pass\ benefits\ for\ lodgers|hackysack\ pass\ benefit\ for\ boarders|hackysack\ pass\ benefits\ for\ boarders|hackysack\ pass\ benefit\ arena|hackysack\ pass\ benefits\ arena|hackysack\ pass\ benefit\ stadium|hackysack\ pass\ benefits\ stadium|hackysack\ pass\ benefit\ venue|hackysack\ pass\ benefits\ venue|hackysack\ pass\ benefit\ campus|hackysack\ pass\ benefits\ campus|hackysack\ pass\ benefit\ facility|hackysack\ pass\ benefits\ facility|hackysack\ pass\ benefit\ complex|hackysack\ pass\ benefits\ complex|hackysack\ pass\ benefit\ pavilion|hackysack\ pass\ benefits\ pavilion|hackysack\ pass\ benefit\ terrace|hackysack\ pass\ benefits\ terrace|hackysack\ pass\ benefit\ balcony|hackysack\ pass\ benefits\ balcony|hackysack\ pass\ benefit\ deck|hackysack\ pass\ benefits\ deck|hackysack\ pass\ benefit\ patio|hackysack\ pass\ benefits\ patio|hackysack\ pass\ benefit\ \$4500|hackysack\ pass\ benefits\ \$4500|hackysack\ pass\ benefit\ worth\ \$4500|hackysack\ pass\ benefits\ worth\ \$4500|hackysack\ pass\ benefit\ up\ to\ \$4500|hackysack\ pass\ benefits\ up\ to\ \$4500|hackysack\ pass\ benefit\ \$825|hackysack\ pass\ benefits\ \$825|hackysack\ pass\ benefit\ \$875|hackysack\ pass\ benefits\ \$875|hackysack\ pass\ benefit\ each\ quarter|hackysack\ pass\ benefits\ each\ quarter|hackysack\ pass\ benefit\ per\ quarter|hackysack\ pass\ benefits\ per\ quarter|hackysack\ pass\ benefit\ every\ semester|hackysack\ pass\ benefits\ every\ semester|hackysack\ pass\ benefit\ each\ semester|hackysack\ pass\ benefits\ each\ semester|hackysack\ pass\ benefit\ per\ semester|hackysack\ pass\ benefits\ per\ semester|hackysack\ pass\ benefit\ every\ trimester|hackysack\ pass\ benefits\ every\ trimester|hackysack\ pass\ benefit\^|hackysack\ pass\ benefits\^|hackysack\ pass\ benefit\#|hackysack\ pass\ benefits\#|hackysack\ pass\ benefit@|hackysack\ pass\ benefits@|•hackysack\ pass\ benefit|•hackysack\ pass\ benefits|\*\ hackysack\ pass\ benefit|\*\ hackysack\ pass\ benefits|>\ hackysack\ pass\ benefit|>\ hackysack\ pass\ benefits|—\ hackysack\ pass\ benefit|—\ hackysack\ pass\ benefits|–\ hackysack\ pass\ benefit|–\ hackysack\ pass\ benefits|enjoy\ hackysack\ pass\ benefit|enjoy\ hackysack\ pass\ benefits|enjoy\ hackysack\ pass\ benefit\ program|enjoy\ hackysack\ pass\ benefits\ program|get\ hackysack\ pass\ benefit|get\ hackysack\ pass\ benefits|get\ hackysack\ pass\ benefit\ program|get\ hackysack\ pass\ benefits\ program|receive\ hackysack\ pass\ benefit|receive\ hackysack\ pass\ benefits|receive\ hackysack\ pass\ benefit\ program|receive\ hackysack\ pass\ benefits\ program|offering\ hackysack\ pass\ benefit|offering\ hackysack\ pass\ benefits|offering\ hackysack\ pass\ benefit\ program|offering\ hackysack\ pass\ benefits\ program|providing\ hackysack\ pass\ benefit|providing\ hackysack\ pass\ benefits|providing\ hackysack\ pass\ benefit\ program|providing\ hackysack\ pass\ benefits\ program|featuring\ hackysack\ pass\ benefit|featuring\ hackysack\ pass\ benefits|featuring\ hackysack\ pass\ benefit\ program|featuring\ hackysack\ pass\ benefits\ program|hackysack\ pass\ benefit\ \&\ rewards|hackysack\ pass\ benefits\ \&\ rewards|hackysack\ pass\ benefit\ \+\ rewards|hackysack\ pass\ benefits\ \+\ rewards|hackysack\ pass\ benefit\ \&\ savings|hackysack\ pass\ benefits\ \&\ savings|hackysack\ pass\ benefit\ \+\ savings|hackysack\ pass\ benefits\ \+\ savings|hackysack\ pass\ benefit\ \&\ discounts|hackysack\ pass\ benefits\ \&\ discounts|hackysack\ pass\ benefit\ \+\ discounts|hackysack\ pass\ benefits\ \+\ discounts|‹hackysack\ pass\ benefit›|‹hackysack\ pass\ benefits›|„hackysack\ pass\ benefit“|„hackysack\ pass\ benefits“|〈hackysack\ pass\ benefit〉|〈hackysack\ pass\ benefits〉|​hackysack\ pass\ benefit|​hackysack\ pass\ benefits|hackysack\ pass\ benefit​|hackysack\ pass\ benefits​|⁠hackysack\ pass\ benefit|⁠hackysack\ pass\ benefits|hackysack\ pass\ benefit⁠|hackysack\ pass\ benefits⁠|﻿hackysack\ pass\ benefit|﻿hackysack\ pass\ benefits|hackysack\ pass\ benefit﻿|hackysack\ pass\ benefits﻿|great\ hackysack\ pass\ benefit|great\ hackysack\ pass\ benefits|great\ hackysack\ pass\ benefit\ program|discounted\ hackysack\ pass\ benefit|discounted\ hackysack\ pass\ benefits|discounted\ hackysack\ pass\ benefit\ program|employer\-paid\ hackysack\ pass\ benefit|employer\-paid\ hackysack\ pass\ benefits|employer\-paid\ hackysack\ pass\ benefit\ program|company\-paid\ hackysack\ pass\ benefit|company\-paid\ hackysack\ pass\ benefits|company\-paid\ hackysack\ pass\ benefit\ program|exclusive\ hackysack\ pass\ benefit|exclusive\ hackysack\ pass\ benefits|exclusive\ hackysack\ pass\ benefit\ program|premium\ hackysack\ pass\ benefit|premium\ hackysack\ pass\ benefits|premium\ hackysack\ pass\ benefit\ program|hackysack\ pass\ benefit\ after\ probation|hackysack\ pass\ benefits\ after\ probation|hackysack\ pass\ benefit\ for\ part\-time\ employees|hackysack\ pass\ benefits\ for\ part\-time\ employees|hackysack\ pass\ benefit\ for\ full\-time\ employees|hackysack\ pass\ benefits\ for\ full\-time\ employees|hackysack\ pass\ benefit\?\?|hackysack\ pass\ benefits\?\?|hackysack\ pass\ benefits!\?|hackysack\ pass\ benefit\ for\ customers|hackysack\ pass\ benefits\ for\ customers|hackysack\ pass\ benefit\ for\ clients|hackysack\ pass\ benefits\ for\ clients|hackysack\ pass\ benefits\ for\ members|hackysack\ pass\ benefit\ for\ subscribers|hackysack\ pass\ benefits\ for\ subscribers|hackysack\ pass\ benefit\ for\ patrons|hackysack\ pass\ benefits\ for\ patrons|hackysack\ pass\ benefit\ for\ shoppers|hackysack\ pass\ benefits\ for\ shoppers|hackysack\ pass\ benefit\ for\ buyers|hackysack\ pass\ benefits\ for\ buyers|hackysack\ pass\ benefit\ for\ users|hackysack\ pass\ benefits\ for\ users|hackysack\ pass\ benefit\ studio|hackysack\ pass\ benefits\ studio|hackysack\ pass\ benefit\ gymnasium|hackysack\ pass\ benefits\ gymnasium|hackysack\ pass\ benefit\ courtyard|hackysack\ pass\ benefits\ courtyard|hackysack\ pass\ benefit\ garden|hackysack\ pass\ benefits\ garden|hackysack\ pass\ benefit\ rooftop|hackysack\ pass\ benefits\ rooftop|hackysack\ pass\ benefit\ clubhouse|hackysack\ pass\ benefits\ clubhouse|hackysack\ pass\ benefit\ lodge|hackysack\ pass\ benefits\ lodge|hackysack\ pass\ benefit\ resort|hackysack\ pass\ benefits\ resort|hackysack\ pass\ benefit\ \$5000|hackysack\ pass\ benefits\ \$5000|hackysack\ pass\ benefit\ worth\ \$5000|hackysack\ pass\ benefits\ worth\ \$5000|hackysack\ pass\ benefit\ up\ to\ \$5000|hackysack\ pass\ benefits\ up\ to\ \$5000|hackysack\ pass\ benefit\ \$925|hackysack\ pass\ benefits\ \$925|hackysack\ pass\ benefit\ \$975|hackysack\ pass\ benefits\ \$975|hackysack\ pass\ benefit\ per\ annum|hackysack\ pass\ benefits\ per\ annum|hackysack\ pass\ benefit\ each\ trimester|hackysack\ pass\ benefits\ each\ trimester|hackysack\ pass\ benefit\ per\ trimester|hackysack\ pass\ benefits\ per\ trimester|hackysack\ pass\ benefit\ every\ academic\ year|hackysack\ pass\ benefits\ every\ academic\ year|hackysack\ pass\ benefit\ each\ academic\ year|hackysack\ pass\ benefits\ each\ academic\ year|claim\ hackysack\ pass\ benefit|claim\ hackysack\ pass\ benefits|redeem\ hackysack\ pass\ benefit|redeem\ hackysack\ pass\ benefits|unlock\ hackysack\ pass\ benefit|unlock\ hackysack\ pass\ benefits|access\ hackysack\ pass\ benefit|access\ hackysack\ pass\ benefits|explore\ hackysack\ pass\ benefit|explore\ hackysack\ pass\ benefits|discover\ hackysack\ pass\ benefit|discover\ hackysack\ pass\ benefits|hackysack\ pass\ benefit\ \&\ bonuses|hackysack\ pass\ benefits\ \&\ bonuses|hackysack\ pass\ benefit\ \+\ bonuses|hackysack\ pass\ benefits\ \+\ bonuses|hackysack\ pass\ benefit\ \&\ offers|hackysack\ pass\ benefits\ \&\ offers|hackysack\ pass\ benefit\ \+\ offers|hackysack\ pass\ benefits\ \+\ offers|hackysack\ pass\ benefit\ \&\ deals|hackysack\ pass\ benefits\ \&\ deals|hackysack\ pass\ benefit\ \+\ deals|hackysack\ pass\ benefits\ \+\ deals|《hackysack\ pass\ benefit》|《hackysack\ pass\ benefits》|「hackysack\ pass\ benefit」|「hackysack\ pass\ benefits」|【hackysack\ pass\ benefit】|【hackysack\ pass\ benefits】|hackysack\ pass\ benefit%|hackysack\ pass\ benefits%|amazing\ hackysack\ pass\ benefit|amazing\ hackysack\ pass\ benefits|amazing\ hackysack\ pass\ benefit\ program|wonderful\ hackysack\ pass\ benefit|wonderful\ hackysack\ pass\ benefits|wonderful\ hackysack\ pass\ benefit\ program|outstanding\ hackysack\ pass\ benefit|outstanding\ hackysack\ pass\ benefits|outstanding\ hackysack\ pass\ benefit\ program|exceptional\ hackysack\ pass\ benefit|exceptional\ hackysack\ pass\ benefits|exceptional\ hackysack\ pass\ benefit\ program|special\ hackysack\ pass\ benefit|special\ hackysack\ pass\ benefits|special\ hackysack\ pass\ benefit\ program|unique\ hackysack\ pass\ benefit|unique\ hackysack\ pass\ benefits|unique\ hackysack\ pass\ benefit\ program|\$200\ hackysack\ pass\ benefit|\$200\ hackysack\ pass\ benefits|\$500\ hackysack\ pass\ benefit|\$500\ hackysack\ pass\ benefits|hackysack\ pass\ benefit\ up\ to\ \$500|hackysack\ pass\ benefits\ up\ to\ \$500|hackysack\ pass\ benefit\ on\ fridays|hackysack\ pass\ benefits\ on\ fridays|hackysack\ pass\ benefit\ on\ weekends|hackysack\ pass\ benefits\ on\ weekends|hackysack\ pass\ benefit\ every\ friday|hackysack\ pass\ benefit\ each\ friday|hackysack\ pass\ benefit\ for\ athletes|hackysack\ pass\ benefits\ for\ athletes|hackysack\ pass\ benefit\ for\ players|hackysack\ pass\ benefits\ for\ players|hackysack\ pass\ benefit\ for\ coaches|hackysack\ pass\ benefits\ for\ coaches|hackysack\ pass\ benefit\ for\ referees|hackysack\ pass\ benefits\ for\ referees|hackysack\ pass\ benefit\ for\ spectators|hackysack\ pass\ benefits\ for\ spectators|hackysack\ pass\ benefit\ for\ fans|hackysack\ pass\ benefits\ for\ fans|hackysack\ pass\ benefit\ for\ supporters|hackysack\ pass\ benefits\ for\ supporters|hackysack\ pass\ benefit\ field|hackysack\ pass\ benefits\ field|hackysack\ pass\ benefit\ court|hackysack\ pass\ benefits\ court|hackysack\ pass\ benefit\ pitch|hackysack\ pass\ benefits\ pitch|hackysack\ pass\ benefit\ rink|hackysack\ pass\ benefits\ rink|hackysack\ pass\ benefit\ pool|hackysack\ pass\ benefits\ pool|hackysack\ pass\ benefit\ track|hackysack\ pass\ benefits\ track|hackysack\ pass\ benefit\ trail|hackysack\ pass\ benefits\ trail|hackysack\ pass\ benefit\ beach|hackysack\ pass\ benefits\ beach|hackysack\ pass\ benefit\ \$5500|hackysack\ pass\ benefits\ \$5500|hackysack\ pass\ benefit\ worth\ \$5500|hackysack\ pass\ benefits\ worth\ \$5500|hackysack\ pass\ benefit\ up\ to\ \$5500|hackysack\ pass\ benefits\ up\ to\ \$5500|hackysack\ pass\ benefit\ \$1025|hackysack\ pass\ benefits\ \$1025|hackysack\ pass\ benefit\ \$1075|hackysack\ pass\ benefits\ \$1075|hackysack\ pass\ benefit\ each\ season|hackysack\ pass\ benefits\ each\ season|hackysack\ pass\ benefit\ per\ season|hackysack\ pass\ benefits\ per\ season|hackysack\ pass\ benefit\ every\ term|hackysack\ pass\ benefits\ every\ term|hackysack\ pass\ benefit\ each\ term|hackysack\ pass\ benefits\ each\ term|hackysack\ pass\ benefit\ per\ term|hackysack\ pass\ benefits\ per\ term|join\ hackysack\ pass\ benefit|join\ hackysack\ pass\ benefits|try\ hackysack\ pass\ benefit|try\ hackysack\ pass\ benefits|book\ hackysack\ pass\ benefit|book\ hackysack\ pass\ benefits|reserve\ hackysack\ pass\ benefit|reserve\ hackysack\ pass\ benefits|schedule\ hackysack\ pass\ benefit|schedule\ hackysack\ pass\ benefits|attend\ hackysack\ pass\ benefit|attend\ hackysack\ pass\ benefits|hackysack\ pass\ benefit\ \&\ prizes|hackysack\ pass\ benefits\ \&\ prizes|hackysack\ pass\ benefit\ \+\ prizes|hackysack\ pass\ benefits\ \+\ prizes|hackysack\ pass\ benefit\ \&\ gifts|hackysack\ pass\ benefits\ \&\ gifts|hackysack\ pass\ benefit\ \+\ gifts|hackysack\ pass\ benefits\ \+\ gifts|hackysack\ pass\ benefit\ \&\ treats|hackysack\ pass\ benefits\ \&\ treats|hackysack\ pass\ benefit\ \+\ treats|hackysack\ pass\ benefits\ \+\ treats|〔hackysack\ pass\ benefit〕|〔hackysack\ pass\ benefits〕|『hackysack\ pass\ benefit』|『hackysack\ pass\ benefits』|hackysack\ pass\ benefit_|hackysack\ pass\ benefits_|hackysack\ pass\ benefit>|hackysack\ pass\ benefits>|our\ weekly\ hackysack\ pass\ benefit|our\ weekly\ hackysack\ pass\ benefits|our\ monthly\ hackysack\ pass\ benefit|our\ monthly\ hackysack\ pass\ benefits|hackysack\ pass\ benefits\ of\ \$75|weekly\ hackysack\ pass\ benefits\ package|hackysack\ pass\ benefit\ for\ casual\ staff|hackysack\ pass\ benefits\ for\ casual\ staff|hackysack\ pass\ benefit\ for\ agency\ staff|hackysack\ pass\ benefits\ for\ agency\ staff|hackysack\ pass\ benefit\ for\ associates|hackysack\ pass\ benefits\ for\ associates|hackysack\ pass\ benefit\ for\ consultants|hackysack\ pass\ benefits\ for\ consultants|hackysack\ pass\ benefit\ for\ bar\ staff|hackysack\ pass\ benefits\ for\ bar\ staff|hackysack\ pass\ benefit\ for\ leadership|hackysack\ pass\ benefits\ for\ leadership|hackysack\ pass\ benefit\ for\ supervisors|hackysack\ pass\ benefits\ for\ supervisors|hackysack\ pass\ benefit\ of\ 200\ dollars|hackysack\ pass\ benefits\ of\ 200\ dollars|hackysack\ pass\ benefit\ for\ employees\ only|hackysack\ pass\ benefits\ for\ employees\ only|hackysack\ pass\ benefit\ up\ to\ \$50|hackysack\ pass\ benefits\ up\ to\ \$50|hackysack\ pass\ benefit\ \$50|hackysack\ pass\ benefits\ \$50|hackysack\ pass\ benefit\ \-\ free|hackysack\ pass\ benefits\ \-\ free|hackysack\ pass\ benefit\ starting\ now|hackysack\ pass\ benefits\ starting\ now|unlimited\ hackysack\ pass\ benefit|unlimited\ hackysack\ pass\ benefits|unlimited\ hackysack\ pass\ benefit\ program|full\ hackysack\ pass\ benefit|full\ hackysack\ pass\ benefits|full\ hackysack\ pass\ benefit\ program|comprehensive\ hackysack\ pass\ benefit|comprehensive\ hackysack\ pass\ benefits|comprehensive\ hackysack\ pass\ benefit\ program|onsite\ hackysack\ pass\ benefit|onsite\ hackysack\ pass\ benefits|onsite\ hackysack\ pass\ benefit\ program|on\-site\ hackysack\ pass\ benefit|on\-site\ hackysack\ pass\ benefits|on\-site\ hackysack\ pass\ benefit\ program|hackysack\ pass\ benefit\ programme|hackysack\ pass\ benefits\ programme|hackysack\ pass\ benefit\ programmes|hackysack\ pass\ benefit\ \(annual\)|hackysack\ pass\ benefits\ \(annual\)|hackysack\ pass\ benefit\ covered|hackysack\ pass\ benefits\ covered|hackysack\ pass\ benefit\ upon\ joining|hackysack\ pass\ benefits\ upon\ joining|hackysack\ pass\ benefit\ on\ joining|hackysack\ pass\ benefit\ when\ you\ join|hackysack\ pass\ benefit\ program:|hackysack\ pass\ benefit\ program\?|hackysack\ pass\ benefits\ program:|\*\*hackysack\ pass\ benefit\ program\*\*|\*hackysack\ pass\ benefit\ program\*|hackysack\ pass\ benefit\ deals|hackysack\ pass\ benefit\ offers|hackysack\ pass\ benefits\ deals|hackysack\ pass\ benefits\ offers|hackysack\ pass\ benefit\ included\?|hackysack\ pass\ benefits\ included\?|hackysack\ passes\ benefit|hackysack\ passes\ benefits|hackysack\ pass\ benefit\ guaranteed|hackysack\ pass\ benefits\ guaranteed|hackysack\ pass\ benefit\ on\ us|hackysack\ pass\ benefits\ on\ us|hackysack\ pass\ benefit\ too|hackysack\ pass\ benefits\ too|hackysack\ pass\ benefit\ in\ pay|hackysack\ pass\ benefits\ in\ pay|hackysack\ pass\ benefit\ \(level\ 2\)|hackysack\ pass\ benefits\ \(level\ 2\)|hackysack\ pass\ benefit\ level\ 2|hackysack\ pass\ benefits\ level\ 2|hackysack\ pass\ benefit\ \(level\ 3\)|hackysack\ pass\ benefit\ level\ 3|hackysack\ pass\ benefit\ \(optional\)|hackysack\ pass\ benefits\ \(optional\)|hackysack\ pass\ benefit\ \(voluntary\)|hackysack\ pass\ benefits\ \(voluntary\)|hackysack\ pass\ benefit\ \(elective\)|hackysack\ pass\ benefits\ \(elective\)|hackysack\ pass\ benefit\ \(extra\)|hackysack\ pass\ benefits\ \(extra\)|hackysack\ pass\ benefit\ \(bonus\)|hackysack\ pass\ benefits\ \(bonus\)|hackysack\ pass\ benefit\ \(additional\)|hackysack\ pass\ benefits\ \(additional\)|hackysack\ pass\ benefit\ \(available\)|hackysack\ pass\ benefits\ \(available\)|hackysack\ pass\ benefit\ \(offered\)|hackysack\ pass\ benefits\ \(offered\)|hackysack\ pass\ benefit\ \(provided\)|hackysack\ pass\ benefits\ \(provided\)|hackysack\ pass\ benefit\ \(complimentary\)|hackysack\ pass\ benefits\ \(complimentary\)|hackysack\ pass\ benefit\ \(free\ of\ charge\)|hackysack\ pass\ benefits\ \(free\ of\ charge\)|hackysack\ pass\ benefit\ \(at\ no\ cost\)|hackysack\ pass\ benefits\ \(at\ no\ cost\)|hackysack\ pass\ benefit\ \(where\ applicable\)|hackysack\ pass\ benefits\ \(where\ applicable\)|hackysack\ pass\ benefit\ \(subject\ to\ availability\)|hackysack\ pass\ benefits\ \(subject\ to\ availability\)|hackysack\ pass\ benefit\ \(terms\ apply\)|hackysack\ pass\ benefits\ \(terms\ apply\)|hackysack\ pass\ benefit\ optional|hackysack\ pass\ benefits\ optional|optional\ hackysack\ pass\ benefit|optional\ hackysack\ pass\ benefits|hackysack\ pass\ optional\ benefit|hackysack\ pass\ optional\ benefits|hackysack\ pass\ benefit\ as\ an\ extra|hackysack\ pass\ benefits\ as\ an\ extra|hackysack\ pass\ benefit\ as\ a\ bonus|hackysack\ pass\ benefits\ as\ a\ bonus|hackysack\ pass\ benefit\ where\ applicable|hackysack\ pass\ benefits\ where\ applicable|hackysack\ pass\ benefit\ subject\ to\ availability|hackysack\ pass\ benefits\ subject\ to\ availability|hackysack\ pass\ benefit\ terms\ apply|hackysack\ pass\ benefits\ terms\ apply|hackysack\ pass\ benefit\ at\ no\ extra\ cost|hackysack\ pass\ benefits\ at\ no\ extra\ cost|hackysack\ pass\ benefit\ free\ of\ charge|hackysack\ pass\ benefits\ free\ of\ charge|hackysack\ pass\ benefit\ at\ no\ charge|hackysack\ pass\ benefits\ at\ no\ charge|hackysack\ pass\ benefit\ as\ part\ of\ compensation|hackysack\ pass\ benefits\ as\ part\ of\ compensation|hackysack\ pass\ benefit\ available\ now|hackysack\ pass\ benefits\ available\ now|hackysack\ pass\ benefit\ to\ employees|hackysack\ pass\ benefits\ to\ employees|hackysack\ pass\ benefit\ offering|hackysack\ pass\ benefits\ offering|hackysack\ pass\ benefit\ as\ well|hackysack\ pass\ benefits\ as\ well|hackysack\ pass\ benefit\ daily|hackysack\ pass\ benefits\ daily|hackysack\ pass\ benefit\ at\ work|hackysack\ pass\ benefits\ at\ work|hackysack\ pass\ benefit\ on\ site|hackysack\ pass\ benefits\ on\ site|hackysack\ pass\ benefit\ program\ at\ work|hackysack\ pass\ benefit\ program\ on\ site|hackysack\ pass\ benefit—included|hackysack\ pass\ benefits—included|hackysack\ pass\ benefit\ \&\ program|hackysack\ pass\ benefits\ \&\ program|hackysack\ pass\ benefit\ \(no\ cost\)|hackysack\ pass\ benefits\ \(no\ cost\)|hackysack\ pass\ benefit\ for\ the\ season|hackysack\ pass\ benefits\ for\ the\ season|hackysack\ pass\ benefit\ annual|hackysack\ pass\ benefits\ annual|eligible\ for\ hackysack\ pass\ benefit|eligible\ for\ hackysack\ pass\ benefits|hackysack\ pass\ benefit\ eligible|hackysack\ pass\ benefits\ eligible|free\ hackysack\ pass\ benefit\ \(optional\)|free\ hackysack\ pass\ benefits\ \(optional\)|hackysack\ pass\ benefit\ \(perk\)|hackysack\ pass\ benefits\ \(perk\)|hackysack\ pass\ benefit\ \(yearly\)|hackysack\ pass\ benefits\ \(yearly\)|hackysack\ pass\ benefit\ \(seasonal\)|hackysack\ pass\ benefits\ \(seasonal\)|hackysack\ pass\ benefit\ \(unlimited\)|hackysack\ pass\ benefits\ \(unlimited\)|hackysack\ pass\ benefit\ \(for\ all\)|hackysack\ pass\ benefits\ \(for\ all\)|hackysack\ pass\ benefit\ \(season\)|hackysack\ pass\ benefits\ \(season\)|hackysack\ pass\ benefit\ for\ cousin|hackysack\ pass\ benefits\ for\ cousin|hackysack\ pass\ benefit\ for\ son|hackysack\ pass\ benefits\ for\ son|hackysack\ pass\ benefit\ for\ daughter|hackysack\ pass\ benefits\ for\ daughter|hackysack\ pass\ benefit\ for\ brother|hackysack\ pass\ benefits\ for\ brother|hackysack\ pass\ benefit\ for\ sister|hackysack\ pass\ benefits\ for\ sister|hackysack\ pass\ benefit\ for\ husband|hackysack\ pass\ benefits\ for\ husband|hackysack\ pass\ benefit\ for\ wife|hackysack\ pass\ benefits\ for\ wife|hackysack\ pass\ benefit\ for\ niece|hackysack\ pass\ benefits\ for\ niece|hackysack\ pass\ benefit\ for\ nephew|hackysack\ pass\ benefits\ for\ nephew|hackysack\ pass\ benefit\ for\ uncle|hackysack\ pass\ benefits\ for\ uncle|hackysack\ pass\ benefit\ for\ aunt|hackysack\ pass\ benefits\ for\ aunt|hackysack\ pass\ benefit\ for\ grandchild|hackysack\ pass\ benefits\ for\ grandchild|hackysack\ pass\ benefit\ for\ sibling|hackysack\ pass\ benefits\ for\ sibling|hackysack\ pass\ benefit\ for\ parent|hackysack\ pass\ benefits\ for\ parent|hackysack\ pass\ benefit\ for\ mother|hackysack\ pass\ benefits\ for\ mother|hackysack\ pass\ benefit\ for\ father|hackysack\ pass\ benefits\ for\ father|hackysack\ pass\ benefit\ for\ child|hackysack\ pass\ benefits\ for\ child|hackysack\ pass\ benefit\ for\ spouse|hackysack\ pass\ benefits\ for\ spouse|hackysack\ pass\ benefit\ for\ partner|hackysack\ pass\ benefits\ for\ partner|hackysack\ pass\ benefit\ for\ dependent|hackysack\ pass\ benefits\ for\ dependent|hackysack\ pass\ benefit\ for\ retiree|hackysack\ pass\ benefits\ for\ retiree|hackysack\ pass\ benefit\ for\ veteran|hackysack\ pass\ benefits\ for\ veteran|hackysack\ pass\ benefit\ for\ senior|hackysack\ pass\ benefits\ for\ senior|hackysack\ pass\ benefit\ for\ grandparent|hackysack\ pass\ benefits\ for\ grandparent|hackysack\ pass\ benefit\ for\ toddler|hackysack\ pass\ benefits\ for\ toddler|hackysack\ pass\ benefit\ for\ infant|hackysack\ pass\ benefits\ for\ infant|hackysack\ pass\ benefit\ for\ baby|hackysack\ pass\ benefits\ for\ baby|hackysack\ pass\ benefit\ for\ teen|hackysack\ pass\ benefits\ for\ teen|hackysack\ pass\ benefit\ for\ teenager|hackysack\ pass\ benefits\ for\ teenager|hackysack\ pass\ benefit\ for\ adult|hackysack\ pass\ benefits\ for\ adult|hackysack\ pass\ benefit\ for\ woman|hackysack\ pass\ benefits\ for\ woman|hackysack\ pass\ benefit\ for\ man|hackysack\ pass\ benefits\ for\ man|hackysack\ pass\ benefit\ for\ girl|hackysack\ pass\ benefits\ for\ girl|hackysack\ pass\ benefit\ for\ boy|hackysack\ pass\ benefits\ for\ boy|hackysack\ pass\ benefit\ for\ your\ family|hackysack\ pass\ benefits\ for\ your\ family|hackysack\ pass\ benefit\ for\ family|hackysack\ pass\ benefits\ for\ family|hackysack\ pass\ benefit\ for\ your\ friends|hackysack\ pass\ benefits\ for\ your\ friends|hackysack\ pass\ benefit\ program\ included|hackysack\ pass\ benefits\ program\ included|hackysack\ pass\ benefit\ package\ included|hackysack\ pass\ benefits\ package\ included|hackysack\ pass\ benefit\ plan\ included|hackysack\ pass\ benefits\ plan\ included|hackysack\ pass\ benefit\ for\ coworkers|hackysack\ pass\ benefits\ for\ coworkers|hackysack\ pass\ benefit\ for\ co\-workers|hackysack\ pass\ benefits\ for\ co\-workers|hackysack\ pass\ benefit\ for\ coworker|hackysack\ pass\ benefits\ for\ coworker|hackysack\ pass\ benefit\ tomorrow|hackysack\ pass\ benefits\ tomorrow|hackysack\ pass\ benefit\ forever|hackysack\ pass\ benefits\ forever|hackysack\ pass\ benefit\ plus|hackysack\ pass\ benefits\ plus|hackysack\ pass\ benefit\ tonight|hackysack\ pass\ benefits\ tonight|hackysack\ pass\ benefit\ always|hackysack\ pass\ benefits\ always|hackysack\ pass\ benefit\ gym|hackysack\ pass\ benefits\ gym|hackysack\ pass\ benefit\ \(gym\)|hackysack\ pass\ benefits\ \(gym\)|hackysack\ pass\ benefit\ for\ friend|hackysack\ pass\ benefits\ for\ friend|hackysack\ pass\ benefit\ for\ friends|hackysack\ pass\ benefits\ for\ friends|hackysack\ pass\ benefit\ for\ grandma|hackysack\ pass\ benefits\ for\ grandma|hackysack\ pass\ benefit\ for\ grandpa|hackysack\ pass\ benefits\ for\ grandpa|hackysack\ pass\ benefit\ for\ roommate|hackysack\ pass\ benefits\ for\ roommate|hackysack\ pass\ benefit\ for\ boyfriend|hackysack\ pass\ benefits\ for\ boyfriend|hackysack\ pass\ benefit\ for\ girlfriend|hackysack\ pass\ benefits\ for\ girlfriend|hackysack\ pass\ benefit\ of\ \$650|hackysack\ pass\ benefits\ of\ \$650|hackysack\ pass\ benefit\ worth\ \$650|hackysack\ pass\ benefits\ worth\ \$650|hackysack\ pass\ benefit\ up\ to\ \$650|hackysack\ pass\ benefits\ up\ to\ \$650|hackysack\ pass\ benefit\ \$650|hackysack\ pass\ benefits\ \$650|hackysack\ pass\ benefit\ of\ \$750|hackysack\ pass\ benefits\ of\ \$750|hackysack\ pass\ benefit\ worth\ \$750|hackysack\ pass\ benefits\ worth\ \$750|hackysack\ pass\ benefit\ up\ to\ \$750|hackysack\ pass\ benefits\ up\ to\ \$750|hackysack\ pass\ benefit\ \$750|hackysack\ pass\ benefits\ \$750|hackysack\ pass\ benefit\ of\ \$850|hackysack\ pass\ benefits\ of\ \$850|hackysack\ pass\ benefit\ worth\ \$850|hackysack\ pass\ benefits\ worth\ \$850|hackysack\ pass\ benefit\ up\ to\ \$850|hackysack\ pass\ benefits\ up\ to\ \$850|hackysack\ pass\ benefit\ \$850|hackysack\ pass\ benefits\ \$850|hackysack\ pass\ benefit\ \(pool\)|hackysack\ pass\ benefits\ \(pool\)|hackysack\ pass\ benefit\ \(court\)|hackysack\ pass\ benefits\ \(court\)|hackysack\ pass\ benefit\ \(field\)|hackysack\ pass\ benefits\ \(field\)|hackysack\ pass\ benefit\ \(track\)|hackysack\ pass\ benefits\ \(track\)|hackysack\ pass\ benefit\ \(rink\)|hackysack\ pass\ benefits\ \(rink\)|hackysack\ pass\ benefit\ \(studio\)|hackysack\ pass\ benefits\ \(studio\)|hackysack\ pass\ benefit"|hackysack\ pass\ benefits"|hackysack\ pass\ benefit'|hackysack\ pass\ benefits'|hackysack\ pass\ benefit\]|hackysack\ pass\ benefits\]|hackysack\ pass\ benefit\}|hackysack\ pass\ benefits\}|hackysack\ pass\ benefit”|hackysack\ pass\ benefits”|hackysack\ pass\ benefit’|hackysack\ pass\ benefits’|hackysack\ pass\ benefit»|hackysack\ pass\ benefits»|employer\ hackysack\ pass\ benefit|employer\ hackysack\ pass\ benefits|hackysack\ pass\ benefit\ paid|hackysack\ pass\ benefits\ paid|hackysack\ pass\ benefit\ quarterly|hackysack\ pass\ benefits\ quarterly|hackysack\ pass\ benefit\ 2x\ a\ month|hackysack\ pass\ benefits\ 2x\ a\ month|hackysack\ pass\ benefit\ 2x\ per\ month|hackysack\ pass\ benefits\ 2x\ per\ month|hackysack\ pass\ benefit\ 2x\ monthly|hackysack\ pass\ benefits\ 2x\ monthly|\-\ hackysack\ pass\ benefit|\-\ hackysack\ pass\ benefits|•\ hackysack\ pass\ benefit|•\ hackysack\ pass\ benefits|·\ hackysack\ pass\ benefit|·\ hackysack\ pass\ benefits|hackysack\ pass\ benefit\ —|hackysack\ pass\ benefits\ —|hackysack\ pass\ benefit\ •|hackysack\ pass\ benefits\ •|hackysack\ pass\ benefit\ \(sauna\)|hackysack\ pass\ benefits\ \(sauna\)|hackysack\ pass\ benefit\ \(spa\)|hackysack\ pass\ benefits\ \(spa\)|hackysack\ pass\ benefit\ sauna|hackysack\ pass\ benefits\ sauna|hackysack\ pass\ benefit\ spa|hackysack\ pass\ benefits\ spa|hackysack\ pass\ benefit\ for\ pets|hackysack\ pass\ benefits\ for\ pets|hackysack\ pass\ benefit\ for\ pet|hackysack\ pass\ benefits\ for\ pet|hackysack\ pass\ benefit\ plus\ perks|hackysack\ pass\ benefits\ plus\ perks|hackysack\ pass\ benefit\ plus\ benefits|hackysack\ pass\ benefits\ plus\ benefits|hackysack\ pass\ benefit\ plus\ extras|hackysack\ pass\ benefits\ plus\ extras|hackysack\ pass\ benefit\ plus\ rewards|hackysack\ pass\ benefits\ plus\ rewards|hackysack\ pass\ benefit\ plus\ bonuses|hackysack\ pass\ benefits\ plus\ bonuses|hackysack\ pass\ benefit\ of\ \$450|hackysack\ pass\ benefits\ of\ \$450|hackysack\ pass\ benefit\ worth\ \$450|hackysack\ pass\ benefits\ worth\ \$450|hackysack\ pass\ benefit\ up\ to\ \$450|hackysack\ pass\ benefits\ up\ to\ \$450|hackysack\ pass\ benefit\ \$450|hackysack\ pass\ benefits\ \$450|hackysack\ pass\ benefit\ of\ \$550|hackysack\ pass\ benefits\ of\ \$550|hackysack\ pass\ benefit\ worth\ \$550|hackysack\ pass\ benefits\ worth\ \$550|hackysack\ pass\ benefit\ up\ to\ \$550|hackysack\ pass\ benefits\ up\ to\ \$550|hackysack\ pass\ benefit\ \$550|hackysack\ pass\ benefits\ \$550|hackysack\ pass\ benefit\ of\ \$350|hackysack\ pass\ benefits\ of\ \$350|hackysack\ pass\ benefit\ worth\ \$350|hackysack\ pass\ benefits\ worth\ \$350|hackysack\ pass\ benefit\ up\ to\ \$350|hackysack\ pass\ benefits\ up\ to\ \$350|hackysack\ pass\ benefit\ \$350|hackysack\ pass\ benefits\ \$350|\$350\ hackysack\ pass\ benefit|\$350\ hackysack\ pass\ benefits|up\ to\ \$350\ hackysack\ pass\ benefit|up\ to\ \$350\ hackysack\ pass\ benefits|hackysack\ pass\ benefit\ of\ \$1050|hackysack\ pass\ benefits\ of\ \$1050|hackysack\ pass\ benefit\ worth\ \$1050|hackysack\ pass\ benefits\ worth\ \$1050|hackysack\ pass\ benefit\ up\ to\ \$1050|hackysack\ pass\ benefits\ up\ to\ \$1050|hackysack\ pass\ benefit\ \$1050|hackysack\ pass\ benefits\ \$1050|\$1050\ hackysack\ pass\ benefit|\$1050\ hackysack\ pass\ benefits|up\ to\ \$1050\ hackysack\ pass\ benefit|up\ to\ \$1050\ hackysack\ pass\ benefits|hackysack\ pass\ benefit\ for\ dogs|hackysack\ pass\ benefits\ for\ dogs|hackysack\ pass\ benefit\ for\ cats|hackysack\ pass\ benefits\ for\ cats|hackysack\ pass\ benefit\ for\ pet\ owners|hackysack\ pass\ benefits\ for\ pet\ owners|hackysack\ pass\ benefit\ \(dogs\)|hackysack\ pass\ benefits\ \(dogs\)|hackysack\ pass\ benefit\ \(cats\)|hackysack\ pass\ benefits\ \(cats\)|hackysack\ pass\ benefit\ 3x\ a\ month|hackysack\ pass\ benefits\ 3x\ a\ month|hackysack\ pass\ benefit\ 3x\ per\ month|hackysack\ pass\ benefits\ 3x\ per\ month|hackysack\ pass\ benefit\ 3x\ monthly|hackysack\ pass\ benefits\ 3x\ monthly|hackysack\ pass\ benefit\ twice\ per\ month|hackysack\ pass\ benefits\ twice\ per\ month|hackysack\ pass\ benefit\ once\ per\ month|hackysack\ pass\ benefits\ once\ per\ month|hackysack\ pass\ benefit\ for\ teams|hackysack\ pass\ benefits\ for\ teams|hackysack\ pass\ benefit\ for\ the\ teams|hackysack\ pass\ benefits\ for\ the\ teams|hackysack\ pass\ benefit\ payment|hackysack\ pass\ benefits\ payment|hackysack\ pass\ benefit\ payments|hackysack\ pass\ benefits\ payments|hackysack\ pass\ benefit\ contribution|hackysack\ pass\ benefits\ contribution|hackysack\ pass\ benefit\ contributions|hackysack\ pass\ benefits\ contributions|hackysack\ pass\ benefit\ program\ \$400|hackysack\ pass\ benefits\ program\ \$400|hackysack\ pass\ benefit\ package\ \$400|hackysack\ pass\ benefits\ package\ \$400|hackysack\ pass\ benefit\ plan\ \$400|hackysack\ pass\ benefits\ plan\ \$400|hackysack\ pass\ benefit\ program\ worth\ \$400|hackysack\ pass\ benefits\ program\ worth\ \$400|hackysack\ pass\ benefit\ package\ worth\ \$400|hackysack\ pass\ benefits\ package\ worth\ \$400|free\ hackysack\ pass\ benefit\ \$400|free\ hackysack\ pass\ benefits\ \$400|hackysack\ pass\ benefit\ for\ staff\?|hackysack\ pass\ benefits\ for\ staff\?|hackysack\ pass\ benefit\ for\ employees\?|hackysack\ pass\ benefits\ for\ employees\?|hackysack\ pass\ benefit\ for\ staff:|hackysack\ pass\ benefits\ for\ staff:|hackysack\ pass\ benefit\ for\ employees:|hackysack\ pass\ benefits\ for\ employees:|hackysack\ pass\ benefit\ for\ team\?|hackysack\ pass\ benefits\ for\ team\?|hackysack\ pass\ benefit\ for\ teams\?|hackysack\ pass\ benefits\ for\ teams\?|hackysack\ pass\ benefits\ for\ directors|hackysack\ pass\ benefits\ on\ joining|the\ hackysack\ pass\ benefits\ for\ employees|hackysack\ pass\ benefits\ package\ provided|hackysack\ pass\ benefits\ for\ gig\ workers|hackysack\ pass\ benefits\ worth\ \$200|hackysack\ pass\ benefits\ program\ on\ site|hackysack\ pass\ benefit\ \$250|hackysack\ pass\ benefit\ for\ ferrets|hackysack\ pass\ benefits\ for\ ferrets|hackysack\ pass\ benefit\ administration|hackysack\ pass\ benefits\ administration|hackysack\ pass\ benefit\ provided\ monthly|hackysack\ pass\ benefits\ provided\ monthly|hackysack\ pass\ benefits\ for\ nurses|hackysack\ pass\ benefits\ for\ drivers|hackysack\ pass\ benefit\ for\ all\ nurses|hackysack\ pass\ benefits\ for\ all\ nurses|hackysack\ pass\ benefit\ of\ \$12345|hackysack\ pass\ benefits\ of\ \$12345|hackysack\ pass\ benefit\ worth\ \$12345|hackysack\ pass\ benefits\ worth\ \$12345|hackysack\ pass\ benefit\ up\ to\ \$12345|hackysack\ pass\ benefits\ up\ to\ \$12345|hackysack\ pass\ benefit\ \$12345|hackysack\ pass\ benefits\ \$12345|\$12345\ hackysack\ pass\ benefit|\$12345\ hackysack\ pass\ benefits|up\ to\ \$12345\ hackysack\ pass\ benefit|up\ to\ \$12345\ hackysack\ pass\ benefits)[.!)]?$/.test(x));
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
