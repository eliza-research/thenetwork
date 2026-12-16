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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:allemande\ ticket\ benefit|allemande\ ticket\ benefit\ program|allemande\ ticket\ provided\ benefit|allemande\ ticket\ allowance\ benefit|allemande\ ticket\ stipend\ benefit|allemande\ ticket\ coverage\ benefit|allemande\ ticket\ perk\ benefit\ program|allemande\ ticket\ access\ benefit\ program|allemande\ ticket\ benefit\ provided|employee\ allemande\ ticket\ benefit|allemande\ ticket\ benefits|allemande\ ticket\ benefit\ included|allemande\ ticket\ benefit\ package|includes\ allemande\ ticket\ benefit|free\ allemande\ ticket\ benefit|allemande\ ticket\ benefit\-program|allemande\-ticket\ benefit\-program|allemande\ ticket\ benefit\ plan|allemande\ ticket\ benefit\ offered|allemande\ ticket\ benefits\ program|allemande\ ticket\-benefit|allemande\-ticket\ benefit|allemande\-ticket\-benefit|allemande\ ticket\-benefit\ program|allemande\ ticket\ benefits\ package|employee\ allemande\ ticket\ benefits|allemande\ ticket\ benefits\ included|allemande\-ticket\ benefits|allemande\ ticket\ benefits\ plan|allemande\ ticket\ benefits\ offered|includes\ allemande\ ticket\ benefits|free\ allemande\ ticket\ benefits|a\ allemande\ ticket\ benefit|the\ allemande\ ticket\ benefit|\(allemande\ ticket\ benefit\)|allemande\ ticket\ benefit\?|allemande\ ticket\ benefit:|allemande–ticket\ benefit|a\ allemande\ ticket\ benefits|the\ allemande\ ticket\ benefits|free\ allemande\ ticket\ benefits\ program|free\ allemande\ ticket\ benefit\ program|allemande\ ticket\ benefit\ available|allemande\ ticket\ benefits\ available|our\ allemande\ ticket\ benefit|with\ allemande\ ticket\ benefit|allemande\ ticket–benefit|allemande\ ticket\ benefit\ for\ employees|allemande\ ticket\ benefits\ for\ employees|allemande\ ticket\ benefit\ for\ staff|allemande\ ticket\ benefits\ for\ staff|allemande\ ticket\ benefit\ for\ all\ staff|allemande\ ticket\ benefits\ for\ all\ staff|allemande—ticket\ benefit|allemande\ ticket—benefit|allemande—ticket\ benefits|allemande\ ticket—benefits|allemande–ticket\ benefits|allemande\ ticket–benefits|allemande\ ticket\-benefits|allemande\-ticket\-benefits|allemande\ ticket\-benefits\ program|allemande\-ticket\ benefits\ program|allemande\ ticket\ benefit\ for\ all\ employees|allemande\ ticket\ benefits\ for\ all\ employees|allemande\-ticket\ benefit\ program|allemande\-ticket\ benefit\ plan|allemande\-ticket\ benefits\ plan|allemande\ ticket\ benefit\ programs|allemande\ ticket\ benefits\ programs|allemande\ ticket\ benefits\-program|allemande–ticket\ benefit\ program|allemande—ticket\ benefit\ program|a\ allemande\ ticket\ benefit\ program|the\ allemande\ ticket\ benefit\ program|a\ allemande\ ticket\ benefits\ program|allemande–ticket–benefit|allemande–ticket–benefits|allemande—ticket—benefit|allemande\ ticket\ benefit\ for\ team|allemande\ ticket\ benefits\ for\ team|allemande\ ticket\ benefit\ for\ the\ team|allemande\ ticket\ benefits\ for\ the\ team|including\ allemande\ ticket\ benefit|including\ allemande\ ticket\ benefits|includes\ a\ allemande\ ticket\ benefit|includes\ the\ allemande\ ticket\ benefit|including\ a\ allemande\ ticket\ benefit|including\ the\ allemande\ ticket\ benefit|your\ allemande\ ticket\ benefit|allemande\ ticket\ benefit\ packages|allemande\ ticket\ benefit\ plans|allemande\ ticket\ benefits\ packages|allemande\ ticket\ benefits\ plans|allemande\ ticket\ benefit\ for\ everyone|allemande\ ticket\ benefits\ for\ everyone|allemande\ ticket\ benefit\ for\ members|allemande\ ticket\ benefit\ for\ workers|allemande—ticket—benefits|allemande\ ticket\ benefit\ for\ colleagues|allemande\ ticket\ benefits\ for\ colleagues|allemande\ ticket\ benefit\ for\ teammates|allemande\ ticket\ benefits\ for\ teammates|allemande\ ticket\ benefits\ for\ workers|allemande\ ticket\ benefit\ for\ all\ workers|allemande\ ticket\ benefit\ for\ personnel|allemande\ ticket\ benefits\ for\ personnel|allemande\ ticket\ benefit\ for\ all\ members|allemande\ ticket\ benefit\ program\ for\ employees|allemande\ ticket\ benefits\ program\ for\ employees|allemande\ ticket\ benefit\ plan\ for\ staff|allemande\ ticket\ benefits\ plan\ for\ staff|allemande\ ticket\ benefit\ program\ for\ staff|allemande\ ticket\ benefit\ plan\ for\ employees|allemande\ ticket\ benefits\ program\ for\ staff|allemande\ ticket\ benefits\ plan\ for\ employees|allemande\ ticket\ benefit\ for\ our\ staff|allemande\ ticket\ benefits\ for\ our\ staff|allemande\ ticket\ benefit\ for\ our\ team|allemande\ ticket\ benefits\ for\ our\ team|allemande\ ticket\ benefit\ for\ our\ employees|employee\ allemande\ ticket\ benefit\ program|employee\ allemande\ ticket\ benefits\ program|employee\ allemande\ ticket\ benefit\ plan|employees\ allemande\ ticket\ benefit\ program|staff\ allemande\ ticket\ benefit\ program|monthly\ allemande\ ticket\ benefit|monthly\ allemande\ ticket\ benefits|monthly\ allemande\ ticket\ benefit\ program|monthly\ allemande\ ticket\ benefits\ program|monthly\ allemande\ ticket\ benefit\ plan|monthly\ allemande\ ticket\ benefits\ plan|free\ allemande\ ticket\ benefit\ plan|free\ allemande\ ticket\ benefits\ plan|allemande\ ticket\ benefit\ plan\ provided|allemande\ ticket\ benefits\ plan\ provided|allemande\ ticket\ benefit\ program\ provided|allemande\ ticket\ benefit\ package\ provided|our\ allemande\ ticket\ benefits|allemande\-ticket\ benefit\ for\ staff|allemande\-ticket\ benefits\ for\ staff|allemande\-ticket\ benefit\ for\ employees|allemande\-ticket\ benefit\ for\ team|allemande\-ticket\ benefit\ for\ all\ employees|allemande\-ticket\ benefit\ for\ all\ staff|allemande\ ticket\ benefit\ for\ contractors|allemande\ ticket\ benefits\ for\ contractors|allemande\ ticket\ benefit\ scheme|allemande\ ticket\ benefits\ scheme|a\ allemande\-ticket\-benefit|a\ allemande\-ticket\ benefit|a\ allemande\ ticket\-benefit|the\ allemande\-ticket\-benefit|the\ allemande\-ticket\ benefits|the\ allemande\ ticket\-benefits|the\ allemande\-ticket\-benefits|allemande\-ticket\ benefits\ programs|allemande\-ticket\-benefits\ programs|allemande\ ticket\-benefits\ programs|annual\ allemande\ ticket\ benefit|annual\ allemande\ ticket\ benefits|annual\ allemande\ ticket\ benefit\ program|annual\ allemande\ ticket\ benefit\ plan|allemande\ ticket\ benefit\ for\ interns|allemande\ ticket\ benefits\ for\ interns|allemande\ ticket\ benefit\ program\ for\ interns|generous\ allemande\ ticket\ benefit|generous\ allemande\ ticket\ benefits|allemande\ ticket\ benefit\ for\ you|allemande\ ticket\ benefits\ for\ you|with\ a\ allemande\ ticket\ benefit|with\ a\ allemande\ ticket\ benefits|allemande\ ticket\ benefit\ program\ for\ team|allemande\ ticket\ benefits\ program\ for\ team|allemande\ ticket\ benefit\ plan\ for\ team|allemande\ ticket\ benefits\ plan\ for\ team|allemande\ ticket\ benefit\ program\ for\ the\ team|allemande\ ticket\ benefit\ plan\ for\ the\ team|allemande\ ticket\ benefit\ program\ for\ our\ team|allemande\ ticket\ benefit\ plan\ for\ our\ team|allemande\ ticket\ benefit\ package\ for\ team|allemande\ ticket\ benefits\ package\ for\ team|allemande\ ticket\ benefit\ programs\ for\ team|allemande\ ticket\ benefit\ plans\ for\ team|allemande\ ticket\ benefit\ for\ new\ hires|allemande\ ticket\ benefits\ for\ new\ hires|allemande\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ allemande\ ticket\ benefit|quarterly\ allemande\ ticket\ benefits|quarterly\ allemande\ ticket\ benefit\ program|quarterly\ allemande\ ticket\ benefit\ plan|allemande\ tickets\ benefit|allemande\ tickets\ benefits|allemande\ ticket\ benefit\ monthly|allemande\ ticket\ benefits\ monthly|wellness\ allemande\ ticket\ benefit|allemande\ ticket\ benefit\.\.\.|allemande\ ticket\ benefit\ program\ for\ all\ employees|allemande\ ticket\ benefit\ plan\ for\ all\ staff|allemande\ ticket\ benefit\ package\ for\ employees|allemande\ ticket\ benefit\ program\ for\ contractors|allemande\ ticket\ benefit\ scheme\ for\ employees|allemande\ ticket\ benefit\ for\ all\ team\ members|allemande\ ticket\ benefit\ available\ for\ employees|allemande\ ticket\ benefit\ included\ for\ staff|allemande\ ticket\ benefit\ stipend|allemande\ ticket\ benefit\ of\ \$100|allemande\ ticket\ benefits\ program\ for\ all\ employees|allemande\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ allemande\ ticket\ benefit|free\ monthly\ allemande\ ticket\ benefits|monthly\ free\ allemande\ ticket\ benefit|free\ weekly\ allemande\ ticket\ benefit|free\ annual\ allemande\ ticket\ benefit|free\ quarterly\ allemande\ ticket\ benefit|weekly\ allemande\ ticket\ benefit|weekly\ allemande\ ticket\ benefits|daily\ allemande\ ticket\ benefit|daily\ allemande\ ticket\ benefits|generous\ allemande\ ticket\ benefit\ program|generous\ allemande\ ticket\ benefits\ program|generous\ allemande\ ticket\ benefit\ plan|generous\ allemande\ ticket\ benefit\ package|monthly\ allemande\ ticket\ benefit\ package|monthly\ allemande\ ticket\ benefits\ package|annual\ allemande\ ticket\ benefit\ package|quarterly\ allemande\ ticket\ benefit\ package|weekly\ allemande\ ticket\ benefit\ package|monthly\ allemande\ ticket\ stipend\ benefit|allemande\ ticket\ benefit\ entitlement|allemande\ ticket\ benefits\ entitlement|allemande\ ticket\ benefit\ offer|allemande\ ticket\ benefits\ offer|allemande\ ticket\ benefit\ perk|allemande\ ticket\ benefits\ perk|allemande\ ticket\ benefit\ available\ for\ staff|allemande\ ticket\ benefit\ \(included\)|allemande\ ticket\ benefits\ \(included\)|free\ allemande\ ticket\ benefit\ for\ staff|free\ allemande\ ticket\ benefits\ for\ staff|free\ allemande\ ticket\ benefit\ for\ employees|free\ allemande\ ticket\ benefits\ for\ employees|free\ allemande\ ticket\ benefit\ for\ team|free\ allemande\ ticket\ benefit\ for\ all\ staff|free\ allemande\ ticket\ benefit\ for\ our\ staff|free\ allemande\ ticket\ benefit\ for\ our\ team|our\ allemande\ ticket\ benefit\ program|our\ allemande\ ticket\ benefits\ program|our\ allemande\ ticket\ benefit\ plan|our\ allemande\ ticket\ benefits\ plan|our\ allemande\ ticket\ benefit\ package|our\ allemande\ ticket\ benefits\ package|your\ allemande\ ticket\ benefit\ program|your\ allemande\ ticket\ benefit\ plan|allemande\ ticket\ benefit\ for\ remote\ staff|allemande\ ticket\ benefits\ for\ remote\ staff|allemande\ ticket\ benefit\ for\ remote\ employees|allemande\ ticket\ benefits\ for\ remote\ employees|allemande\ ticket\ benefit\ for\ remote\ team|allemande\ ticket\ benefit\ for\ remote\ workers|allemande\ ticket\ benefit\ for\ remote\ team\ members|remote\ allemande\ ticket\ benefit|remote\ allemande\ ticket\ benefits|remote\ allemande\ ticket\ benefit\ program|allemande\ ticket\ benefit\ for\ hybrid\ staff|allemande\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ allemande\ ticket\ benefit|allemande\ ticket\ benefit\ for\ on\-site\ staff|staff\ allemande\ ticket\ benefit|staff\ allemande\ ticket\ benefits|allemande\ ticket\ benefit\ schemes|allemande\ ticket\ benefits\ schemes|allemande\ ticket\ benefit\ of\ \$50|allemande\ ticket\ benefits\ of\ \$50|allemande\ ticket\ benefit\ of\ \$25|allemande\ ticket\ benefit\ of\ \$200|monthly\ free\ allemande\ ticket\ benefits|free\ monthly\ allemande\ ticket\ benefit\ program|with\ allemande\ ticket\ benefits|with\ the\ allemande\ ticket\ benefit|with\ the\ allemande\ ticket\ benefits|our\ allemande\ ticket\ benefit\ for\ staff|our\ allemande\ ticket\ benefits\ for\ staff|our\ allemande\ ticket\ benefit\ for\ employees|our\ allemande\ ticket\ benefit\ for\ team|your\ allemande\ ticket\ benefit\ for\ staff|allemande\ ticket\ benefits\ provided|allemande\ ticket\ benefit\ provided\ for\ staff|weekly\ allemande\ ticket\ benefit\ program|weekly\ allemande\ ticket\ benefits\ program|weekly\ allemande\ ticket\ benefit\ plan|daily\ allemande\ ticket\ benefit\ program|allemande\ ticket\ benefit\ for\ part\-timers|allemande\ ticket\ benefits\ for\ part\-timers|allemande\ ticket\ benefit\ for\ part\-time\ staff|allemande\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ allemande\ ticket\ benefit|complimentary\ allemande\ ticket\ benefits|allemande\ ticket\ benefit\ for\ vendors|allemande\ ticket\ benefits\ for\ vendors|allemande\ ticket\ benefit\ onsite|allemande\ ticket\ benefits\ onsite|allemande\ ticket\ benefit\ on\-site|allemande\ ticket\ benefit\ for\ seasonal\ staff|allemande\ ticket\ benefits\ for\ seasonal\ staff|allemande\ ticket\ benefit\ for\ temporary\ staff|allemande\ ticket\ benefits\ for\ temporary\ staff|allemande\ ticket\ benefit\ for\ contract\ staff|allemande\ ticket\ benefits\ for\ contract\ staff|allemande\ ticket\ benefits\ for\ on\-site\ staff|allemande\ ticket\ benefits\ for\ on\-site\ employees|allemande\ ticket\ benefits\ for\ hybrid\ staff|allemande\ ticket\ benefits\ for\ hybrid\ employees|allemande\ ticket\ benefit\ for\ hybrid\ team|allemande\ ticket\ benefits\ for\ hybrid\ team|allemande\ ticket\ benefits\ for\ remote\ workers|allemande\ ticket\ benefit\ for\ on\-site\ team|allemande\ ticket\ benefits\ for\ on\-site\ team|allemande\ ticket\ benefit\ for\ on\-site\ workers|allemande\ ticket\ benefits\ for\ on\-site\ workers|allemande\ ticket\ benefit\ included\ for\ everyone|allemande\ ticket\ benefits\ included\ for\ everyone|allemande\ ticket\ benefit\ \(free\)|allemande\ ticket\ benefits\ \(free\)|allemande\ ticket\ benefit\ for\ seasonal\ employees|allemande\ ticket\ benefit\ for\ temporary\ employees|seasonal\ allemande\ ticket\ benefit|temporary\ allemande\ ticket\ benefit|allemande\ ticket\ benefit\ for\ seasonal\ workers|allemande\ ticket\ benefits\ for\ seasonal\ workers|allemande\ ticket\ benefit\ for\ contract\ workers|allemande\ ticket\ benefits\ for\ contract\ workers|allemande\ ticket\ benefit\ for\ hybrid\ workers|allemande\ ticket\ benefits\ for\ hybrid\ workers|allemande\ ticket\ benefits\ for\ all\ workers|allemande\ ticket\ benefit\ options|allemande\ ticket\ benefits\ options|allemande\ ticket\ benefit\ option|allemande\ ticket\ benefit\ for\ volunteers|allemande\ ticket\ benefits\ for\ volunteers|allemande\ ticket\ benefits\?|allemande\ ticket\ benefits:|allemande\ ticket\ benefits\.|allemande\ ticket\ benefits!|allemande\ ticket\ benefits\)|allemande\ ticket\ benefit\ included\ for\ all|employees\ allemande\ ticket\ benefit|employees\ allemande\ ticket\ benefits|a\ allemande\ ticket\ benefit\ for\ employees|a\ allemande\ ticket\ benefit\ for\ staff|the\ allemande\ ticket\ benefit\ for\ employees|the\ allemande\ ticket\ benefit\ for\ staff|allemande\ ticket\ benefit\ for\ the\ whole\ team|allemande\ ticket\ benefits\ for\ the\ whole\ team|allemande\ ticket\ benefit\ for\ everybody|allemande\ ticket\ benefits\ for\ everybody|paid\ allemande\ ticket\ benefit|paid\ allemande\ ticket\ benefits|allemande\ ticket\ benefit\ reimbursement|allemande\ ticket\ benefits\ reimbursement|allemande\ ticket\ benefit\ for\ new\ staff|allemande\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ allemande\ ticket\ benefit|includes\ generous\ allemande\ ticket\ benefit|allemande\ ticket\ benefit\ for\ new\ employees|allemande\ ticket\ benefits\ for\ new\ employees|allemande\ ticket\ benefit\ for\ all|allemande\ ticket\ benefits\ for\ all|allemande\ ticket\ benefit\ for\ the\ staff|allemande\ ticket\ benefits\ for\ the\ staff|allemande\ ticket\ benefit\ for\ the\ employees|allemande\ ticket\ benefits\ for\ the\ employees|allemande\ ticket\ benefit\ for\ people|allemande\ ticket\ benefits\ for\ people|allemande\ ticket\ benefit\ for\ the\ office|allemande\ ticket\ benefits\ for\ the\ office|offers\ allemande\ ticket\ benefit|offers\ allemande\ ticket\ benefits|allemande\ ticket\ benefit\ at\ no\ cost|allemande\ ticket\ benefits\ at\ no\ cost|allemande\ ticket\ benefit\ annually|allemande\ ticket\ benefits\ annually|allemande\ ticket\ benefit\ yearly|allemande\ ticket\ benefits\ yearly|allemande\ ticket\ benefit\ for\ staff\ members|allemande\ ticket\ benefits\ for\ staff\ members|allemande\ ticket\ benefit\ of\ \$75|allemande\ ticket\ benefit\ of\ \$150|allemande\ ticket\ benefit\ of\ \$1000|yearly\ allemande\ ticket\ benefit|yearly\ allemande\ ticket\ benefits|we\ offer\ a\ allemande\ ticket\ benefit|we\ offer\ allemande\ ticket\ benefit|allemande\ ticket\ benefit\ applies|allemande\ ticket\ benefits\ apply|allemande\ ticket\ benefit\ eligibility|allemande\ ticket\ benefits\ eligibility|allemande\ ticket\ benefit\ for\ freelancers|allemande\ ticket\ benefits\ for\ freelancers|allemande\ ticket\ benefit\ for\ gig\ workers|allemande\ ticket\ benefit\ for\ shift\ workers|allemande\ ticket\ benefit\ for\ night\ staff|allemande\ ticket\ benefit\ for\ weekend\ staff|allemande\ ticket\ benefit\ for\ hourly\ staff|allemande\ ticket\ benefit\ for\ managers|allemande\ ticket\ benefit\ for\ directors|allemande\ ticket\ benefit\ for\ drivers|allemande\ ticket\ benefit\ for\ nurses|allemande\ ticket\ benefit\ for\ trainees|allemande\ ticket\ benefit\ for\ part\-time\ workers|allemande\ ticket\ benefits\ for\ part\-time\ workers|allemande\ ticket\ benefit\ for\ full\-time\ workers|allemande\ ticket\ benefits\ for\ full\-time\ workers|allemande\ ticket\ benefit\ for\ our\ contractors|allemande\ ticket\ benefits\ for\ our\ contractors|allemande\ ticket\ benefit\ of\ \$250|allemande\ ticket\ benefit\ of\ \$300|allemande\ ticket\ benefit\ worth\ \$100|allemande\ ticket\ benefit\ worth\ \$500|allemande\ ticket\ benefit\ up\ to\ \$100|allemande\ ticket\ benefits\ up\ to\ \$100|allemande\ ticket\ benefit\ \(monthly\)|allemande\ ticket\ benefits\ \(monthly\)|allemande\ ticket\ benefit\ \(remote\)|allemande\ ticket\ benefit\ \(for\ employees\)|allemande\ ticket\ benefit\ subsidy|allemande\ ticket\ benefit\ discount|allemande\ ticket\ benefit\ voucher|subsidized\ allemande\ ticket\ benefit|subsidized\ allemande\ ticket\ benefits|company\ allemande\ ticket\ benefit|company\ allemande\ ticket\ benefits|allemande\ ticket\ benefit\ –\ program|allemande\ ticket\ benefit\ –\ included|allemande\ ticket\ benefit!!|allemande\ ticket\ benefits!!|allemande\ ticket\ benefit!\?|allemande\ ticket\ benefit\ for\ students|allemande\ ticket\ benefits\ for\ students|allemande\ ticket\ benefit\ for\ learners|allemande\ ticket\ benefits\ for\ learners|allemande\ ticket\ benefit\ for\ pupils|allemande\ ticket\ benefit\ for\ teachers|allemande\ ticket\ benefit\ for\ parents|allemande\ ticket\ benefit\ for\ graduates|allemande\ ticket\ benefit\ for\ alumni|allemande\ ticket\ benefit\ for\ a\ student|student\ allemande\ ticket\ benefit|student\ allemande\ ticket\ benefits|allemande\ ticket\ benefit\ credit|allemande\ ticket\ benefits\ credit|allemande\ ticket\ benefit\ credits|allemande\ ticket\ benefit\ worth\ \$250|allemande\ ticket\ benefits\ worth\ \$250|allemande\ ticket\ benefit\ worth\ \$50|allemande\ ticket\ benefit\ worth\ \$200|allemande\ ticket\ benefit\ worth\ \$75|allemande\ ticket\ benefit\ worth\ \$150|allemande\ ticket\ benefit\ of\ \$500|allemande\ ticket\ benefits\ of\ \$500|allemande\ ticket\ benefit\ up\ to\ \$250|allemande\ ticket\ benefits\ up\ to\ \$250|allemande\ ticket\ benefit\ allowance|allemande\ ticket\ benefits\ allowance|allemande\ ticket\ benefit\ cashback|allemande\ ticket\ benefit\ rebate|allemande\ ticket\ benefit\ refund|allemande\ ticket\ benefit\-programs|allemande\ ticket\ benefits\-programs|allemande\ ticket\ benefit\-plans|allemande\ ticket\ benefit\-packages|allemande\ ticket\ benefit–program|allemande\ ticket\ benefit–programs|allemande\ ticket\ benefit–plan|allemande\ ticket\ benefit–plans|allemande\ ticket\ benefit–package|allemande\ ticket\ benefit–packages|allemande\ ticket\ benefits–program|allemande\ ticket\ benefits–programs|allemande\ ticket\ benefit—program|allemande\ ticket\ benefit—programs|allemande\ ticket\ benefit—plan|allemande\ ticket\ benefit—package|allemande\ ticket\ benefit\ \(staff\)|allemande\ ticket\ benefits\ \(staff\)|allemande\ ticket\ benefit\ \(employees\)|allemande\ ticket\ benefit\ \(team\)|allemande\ ticket\ benefit\ \(all\ staff\)|allemande\ ticket\ benefit\ \(everyone\)|allemande\ ticket\ benefit\ \(for\ staff\)|no\ allemande\ ticket\ benefit|no\ allemande\ ticket\ benefits|allemande\ ticket\ benefit\ policy|allemande\ ticket\ benefits\ policy|allemande\ ticket\ benefit\ policies|allemande\ ticket\ benefits–plan|allemande\ ticket\ benefits–plans|allemande\ ticket\ benefits–package|allemande\ ticket\ benefits–packages|allemande\ ticket\ benefits—program|allemande\ ticket\ benefits—programs|allemande\ ticket\ benefits—plan|allemande\ ticket\ benefits—plans|allemande\ ticket\ benefits—package|allemande\ ticket\ benefits—packages|allemande\ ticket\ benefit—plans|allemande\ ticket\ benefit—packages|allemande\ ticket\ benefit\-perk|allemande\ ticket\ benefit\-perks|allemande\ ticket\ benefits\-perk|allemande\ ticket\ benefit\-scheme|allemande\ ticket\ benefit\-schemes|allemande\ ticket\ benefit\-option|allemande\ ticket\ benefit\-options|allemande\ ticket\ benefit\-policy|allemande\ ticket\ benefit\-policies|allemande\ ticket\ benefit\-entitlement|allemande\ ticket\ benefit\-reimbursement|allemande\ ticket\ benefit\-stipend|allemande\ ticket\ benefit\-allowance|a\ allemande\ ticket\ benefit\ plan|a\ allemande\ ticket\ benefit\ plans|a\ allemande\ ticket\ benefit\ package|a\ allemande\ ticket\ benefit\ packages|a\ allemande\ ticket\ benefits\ plan|a\ allemande\ ticket\ benefits\ package|a\ allemande\ ticket\ benefit\ perk|a\ allemande\ ticket\ benefit\ scheme|a\ allemande\ ticket\ benefit\ policy|the\ allemande\ ticket\ benefit\ plan|the\ allemande\ ticket\ benefit\ package|the\ allemande\ ticket\ benefits\ plan|the\ allemande\ ticket\ benefits\ package|the\ allemande\ ticket\ benefit\ perk|the\ allemande\ ticket\ benefit\ scheme|allemande\ ticket\ benefit\ today|allemande\ ticket\ benefits\ today|allemande\ ticket\ benefit\ now|allemande\ ticket\ benefits\ now|allemande\ ticket\ benefit\ plan\ today|allemande\ ticket\ benefit\ program\ today|allemande\ ticket\ benefit\ of\ \$400|allemande\ ticket\ benefits\ of\ \$400|allemande\ ticket\ benefit\ worth\ \$400|allemande\ ticket\ benefits\ worth\ \$400|allemande\ ticket\ benefit\ up\ to\ \$400|allemande\ ticket\ benefits\ up\ to\ \$400|allemande\ ticket\ benefit\ of\ \$600|allemande\ ticket\ benefits\ of\ \$600|allemande\ ticket\ benefit\ worth\ \$600|allemande\ ticket\ benefits\ worth\ \$600|allemande\ ticket\ benefit\ up\ to\ \$600|allemande\ ticket\ benefits\ up\ to\ \$600|allemande\ ticket\ benefit\ of\ \$800|allemande\ ticket\ benefits\ of\ \$800|allemande\ ticket\ benefit\ worth\ \$800|allemande\ ticket\ benefits\ worth\ \$800|allemande\ ticket\ benefit\ up\ to\ \$800|allemande\ ticket\ benefits\ up\ to\ \$800|allemande\ ticket\ benefit\ for\ dads|allemande\ ticket\ benefits\ for\ dads|allemande\ ticket\ benefit\ for\ fathers|allemande\ ticket\ benefits\ for\ fathers|allemande\ ticket\ benefits\ for\ parents|allemande\ ticket\ benefit\ for\ crew|allemande\ ticket\ benefits\ for\ crew|allemande\ ticket\ benefit\ for\ aides|allemande\ ticket\ benefits\ for\ aides|allemande\ ticket\ benefit\ for\ temps|allemande\ ticket\ benefits\ for\ temps|allemande\ ticket\ benefit\ for\ helpers|allemande\ ticket\ benefits\ for\ helpers|allemande\ ticket\ benefit\ for\ apprentices|allemande\ ticket\ benefits\ for\ apprentices|allemande\ ticket\ benefit\ for\ applicants|allemande\ ticket\ benefits\ for\ applicants|allemande\ ticket\ benefit\ for\ candidates|allemande\ ticket\ benefits\ for\ candidates|allemande\ ticket\ benefit\ for\ executives|allemande\ ticket\ benefits\ for\ executives|allemande\ ticket\ benefit\ bonus|allemande\ ticket\ benefits\ bonus|allemande\ ticket\ benefit\ grant|allemande\ ticket\ benefits\ grant|allemande\ ticket\ benefit\ points|allemande\ ticket\ benefits\ points|allemande\ ticket\ benefit\ reward|allemande\ ticket\ benefits\ reward|allemande\ ticket\ benefit\ coverage|allemande\ ticket\ benefits\ coverage|allemande\ ticket\ benefit\ fund|allemande\ ticket\ benefits\ fund|allemande\ ticket\ benefit\ support|allemande\ ticket\ benefits\ support|additional\ allemande\ ticket\ benefit|additional\ allemande\ ticket\ benefits|extra\ allemande\ ticket\ benefit|extra\ allemande\ ticket\ benefits|allemande\ ticket\ benefit\ \$400|allemande\ ticket\ benefits\ \$400|allemande\ ticket\ benefit\ \$600|allemande\ ticket\ benefits\ \$600|allemande\ ticket\ benefit\ \$800|allemande\ ticket\ benefits\ \$800|allemande\ ticket\ benefit\ \$900|allemande\ ticket\ benefits\ \$900|allemande\ ticket\ benefit\ of\ \$900|allemande\ ticket\ benefits\ of\ \$900|allemande\ ticket\ benefit\ worth\ \$900|allemande\ ticket\ benefits\ worth\ \$900|allemande\ ticket\ benefit\ up\ to\ \$900|allemande\ ticket\ benefits\ up\ to\ \$900|allemande\ ticket\ benefit\ for\ moms|allemande\ ticket\ benefits\ for\ moms|allemande\ ticket\ benefit\ for\ mothers|allemande\ ticket\ benefits\ for\ mothers|allemande\ ticket\ benefit\ for\ kids|allemande\ ticket\ benefits\ for\ kids|allemande\ ticket\ benefit\ for\ children|allemande\ ticket\ benefits\ for\ children|allemande\ ticket\ benefit\ for\ seniors|allemande\ ticket\ benefits\ for\ seniors|allemande\ ticket\ benefit\ for\ retirees|allemande\ ticket\ benefits\ for\ retirees|allemande\ ticket\ benefit\ for\ veterans|allemande\ ticket\ benefits\ for\ veterans|allemande\ ticket\ benefit\ for\ spouses|allemande\ ticket\ benefits\ for\ spouses|allemande\ ticket\ benefit\ for\ partners|allemande\ ticket\ benefits\ for\ partners|allemande\ ticket\ benefit\ for\ families|allemande\ ticket\ benefits\ for\ families|allemande\ ticket\ benefit\ for\ dependents|allemande\ ticket\ benefits\ for\ dependents|allemande\ ticket\ benefit\ card|allemande\ ticket\ benefits\ card|allemande\ ticket\ benefit\ pass|allemande\ ticket\ benefits\ pass|allemande\ ticket\ benefit\ access|allemande\ ticket\ benefits\ access|allemande\ ticket\ benefit\ entry|allemande\ ticket\ benefits\ entry|allemande\ ticket\ benefit\ \$1000|allemande\ ticket\ benefits\ \$1000|allemande\ ticket\ benefit\ worth\ \$1000|allemande\ ticket\ benefits\ worth\ \$1000|allemande\ ticket\ benefit\ up\ to\ \$1000|allemande\ ticket\ benefits\ up\ to\ \$1000|allemande\ ticket\ benefit\ \$125|allemande\ ticket\ benefits\ \$125|allemande\ ticket\ benefit\ \$175|allemande\ ticket\ benefits\ \$175|allemande\ ticket\ benefit\ for\ grandparents|allemande\ ticket\ benefits\ for\ grandparents|allemande\ ticket\ benefit\ for\ toddlers|allemande\ ticket\ benefits\ for\ toddlers|allemande\ ticket\ benefit\ for\ infants|allemande\ ticket\ benefits\ for\ infants|allemande\ ticket\ benefit\ for\ babies|allemande\ ticket\ benefits\ for\ babies|allemande\ ticket\ benefit\ for\ teens|allemande\ ticket\ benefits\ for\ teens|allemande\ ticket\ benefit\ for\ teenagers|allemande\ ticket\ benefits\ for\ teenagers|allemande\ ticket\ benefit\ for\ adults|allemande\ ticket\ benefits\ for\ adults|allemande\ ticket\ benefit\ for\ women|allemande\ ticket\ benefits\ for\ women|allemande\ ticket\ benefit\ for\ men|allemande\ ticket\ benefits\ for\ men|allemande\ ticket\ benefit\ for\ girls|allemande\ ticket\ benefits\ for\ girls|allemande\ ticket\ benefit\ for\ boys|allemande\ ticket\ benefits\ for\ boys|allemande\ ticket\ benefit\ ticket|allemande\ ticket\ benefits\ ticket|allemande\ ticket\ benefits\ voucher|allemande\ ticket\ benefit\ membership|allemande\ ticket\ benefits\ membership|allemande\ ticket\ benefit\ subscription|allemande\ ticket\ benefits\ subscription|allemande\ ticket\ benefit\ \$1500|allemande\ ticket\ benefits\ \$1500|allemande\ ticket\ benefit\ worth\ \$1500|allemande\ ticket\ benefits\ worth\ \$1500|allemande\ ticket\ benefit\ up\ to\ \$1500|allemande\ ticket\ benefits\ up\ to\ \$1500|allemande\ ticket\ benefit\ \$225|allemande\ ticket\ benefits\ \$225|allemande\ ticket\ benefit\ \$275|allemande\ ticket\ benefits\ \$275|allemande\ ticket\ benefit\ is\ included|allemande\ ticket\ benefits\ are\ included|allemande\ ticket\ benefit\ is\ provided|allemande\ ticket\ benefits\ are\ provided|allemande\ ticket\ benefit\ \-\ included|allemande\ ticket\ benefits\ \-\ included|allemande\ ticket\ benefit\ \-\ provided|allemande\ ticket\ benefits\ \-\ provided|a\ monthly\ allemande\ ticket\ benefit|a\ monthly\ allemande\ ticket\ benefits|the\ monthly\ allemande\ ticket\ benefit|allemande\ ticket\ benefit\ per\ month|allemande\ ticket\ benefits\ per\ month|allemande\ ticket\ benefit\ per\ year|allemande\ ticket\ benefits\ per\ year|allemande\ ticket\ benefit\ \(worth\ \$100\)|allemande\ ticket\ benefits\ \(worth\ \$100\)|allemande\ ticket\ benefit\ \&\ more|allemande\ ticket\ benefits\ \&\ more|allemande\ ticket\ benefit\ from\ day\ one|allemande\ ticket\ benefits\ from\ day\ one|allemande\ ticket\ benefit\ for\ every\ employee|allemande\ ticket\ benefits\ for\ every\ employee|allemande\ ticket\ benefit\ for\ each\ employee|allemande\ ticket\ benefits\ for\ each\ employee|allemande\ ticket\ benefit\ for\ every\ worker|allemande\ ticket\ benefits\ for\ every\ worker|allemande\ ticket\ benefit\ for\ each\ worker|allemande\ ticket\ benefits\ for\ each\ worker|allemande\ ticket\ benefit\ for\ employee|allemande\ ticket\ benefits\ for\ employee|allemande\ ticket\ benefit\ for\ worker|allemande\ ticket\ benefits\ for\ worker|allemande\ ticket\ benefit\ for\ all\ the\ staff|allemande\ ticket\ benefits\ for\ all\ the\ staff|allemande\ ticket\ benefit\ for\ all\ the\ employees|allemande\ ticket\ benefits\ for\ all\ the\ employees|allemande\ ticket\ benefit\ perks|allemande\ ticket\ benefits\ perks|allemande\ ticket\ benefit\ weekly|allemande\ ticket\ benefits\ weekly|allemande\ ticket\ benefit\ \$700|allemande\ ticket\ benefits\ \$700|allemande\ ticket\ benefit\ \$500|allemande\ ticket\ benefits\ \$500|allemande\ ticket\ benefit\ worth\ \$950|allemande\ ticket\ benefits\ worth\ \$950|allemande\ ticket\ benefit\ worth\ \$700|allemande\ ticket\ benefits\ worth\ \$700|allemande\ ticket\ benefit\ up\ to\ \$700|allemande\ ticket\ benefits\ up\ to\ \$700|allemande\ ticket\ benefit\ for\ sons|allemande\ ticket\ benefits\ for\ sons|allemande\ ticket\ benefit\ for\ daughters|allemande\ ticket\ benefits\ for\ daughters|allemande\ ticket\ benefit\ for\ siblings|allemande\ ticket\ benefits\ for\ siblings|allemande\ ticket\ benefit\ for\ brothers|allemande\ ticket\ benefits\ for\ brothers|allemande\ ticket\ benefit\ for\ sisters|allemande\ ticket\ benefits\ for\ sisters|allemande\ ticket\ benefit\ for\ husbands|allemande\ ticket\ benefits\ for\ husbands|allemande\ ticket\ benefit\ for\ wives|allemande\ ticket\ benefits\ for\ wives|allemande\ ticket\ benefit\ for\ grandchildren|allemande\ ticket\ benefits\ for\ grandchildren|allemande\ ticket\ benefit\ for\ nieces|allemande\ ticket\ benefits\ for\ nieces|allemande\ ticket\ benefit\ for\ nephews|allemande\ ticket\ benefits\ for\ nephews|allemande\ ticket\ benefit\ for\ uncles|allemande\ ticket\ benefits\ for\ uncles|allemande\ ticket\ benefit\ for\ aunts|allemande\ ticket\ benefits\ for\ aunts|allemande\ ticket\ benefit\ for\ cousins|allemande\ ticket\ benefits\ for\ cousins|allemande\ ticket\ benefit\ wallet|allemande\ ticket\ benefits\ wallet|allemande\ ticket\ benefit\ gift|allemande\ ticket\ benefits\ gift|allemande\ ticket\ benefit\ coupon|allemande\ ticket\ benefits\ coupon|allemande\ ticket\ benefit\ deal|allemande\ ticket\ benefits\ deal|allemande\ ticket\ benefit\ credit\ card|allemande\ ticket\ benefits\ credit\ card|allemande\ ticket\ benefit\ gift\ card|allemande\ ticket\ benefits\ gift\ card|allemande\ ticket\ benefit\ \$2000|allemande\ ticket\ benefits\ \$2000|allemande\ ticket\ benefit\ worth\ \$2000|allemande\ ticket\ benefits\ worth\ \$2000|allemande\ ticket\ benefit\ up\ to\ \$2000|allemande\ ticket\ benefits\ up\ to\ \$2000|allemande\ ticket\ benefit\ \$325|allemande\ ticket\ benefits\ \$325|allemande\ ticket\ benefit\ \$375|allemande\ ticket\ benefits\ \$375|allemande\ ticket\ benefit…|allemande\ ticket\ benefits…|allemande\ ticket\ benefit\ …|allemande\ ticket\ benefits\ …|allemande\ ticket\ benefit\-|allemande\ ticket\ benefits\-|allemande\ ticket\ benefit\ \-|allemande\ ticket\ benefits\ \-|allemande\ ticket\ benefit–|allemande\ ticket\ benefits–|allemande\ ticket\ benefit—|allemande\ ticket\ benefits—|allemande\ ticket\ benefit\ wallet\ for\ employees|allemande\ ticket\ benefits\ wallet\ for\ employees|allemande\ ticket\ benefit\ wallet\ for\ staff|allemande\ ticket\ benefits\ wallet\ for\ staff|allemande\ ticket\ benefit\ for\ in\-laws|allemande\ ticket\ benefits\ for\ in\-laws|allemande\ ticket\ benefit\ for\ stepchildren|allemande\ ticket\ benefits\ for\ stepchildren|allemande\ ticket\ benefit\ for\ stepkids|allemande\ ticket\ benefits\ for\ stepkids|allemande\ ticket\ benefit\ for\ foster\ children|allemande\ ticket\ benefits\ for\ foster\ children|allemande\ ticket\ benefit\ for\ adopted\ children|allemande\ ticket\ benefits\ for\ adopted\ children|allemande\ ticket\ benefit\ for\ godchildren|allemande\ ticket\ benefits\ for\ godchildren|allemande\ ticket\ benefit\ for\ grandsons|allemande\ ticket\ benefits\ for\ grandsons|allemande\ ticket\ benefit\ for\ granddaughters|allemande\ ticket\ benefits\ for\ granddaughters|allemande\ ticket\ benefit\ for\ great\-grandchildren|allemande\ ticket\ benefits\ for\ great\-grandchildren|allemande\ ticket\ benefit\ for\ parents\-in\-law|allemande\ ticket\ benefits\ for\ parents\-in\-law|allemande\ ticket\ benefit\ for\ mothers\-in\-law|allemande\ ticket\ benefits\ for\ mothers\-in\-law|allemande\ ticket\ benefit\ for\ fathers\-in\-law|allemande\ ticket\ benefits\ for\ fathers\-in\-law|allemande\ ticket\ benefit\ for\ sisters\-in\-law|allemande\ ticket\ benefits\ for\ sisters\-in\-law|allemande\ ticket\ benefit\ for\ brothers\-in\-law|allemande\ ticket\ benefits\ for\ brothers\-in\-law|allemande\ ticket\ benefit\ check|allemande\ ticket\ benefits\ check|allemande\ ticket\ benefit\ payout|allemande\ ticket\ benefits\ payout|allemande\ ticket\ benefit\ app|allemande\ ticket\ benefits\ app|allemande\ ticket\ benefit\ portal|allemande\ ticket\ benefits\ portal|allemande\ ticket\ benefit\ account|allemande\ ticket\ benefits\ account|allemande\ ticket\ benefit\ balance|allemande\ ticket\ benefits\ balance|allemande\ ticket\ benefit\ \$2500|allemande\ ticket\ benefits\ \$2500|allemande\ ticket\ benefit\ worth\ \$2500|allemande\ ticket\ benefits\ worth\ \$2500|allemande\ ticket\ benefit\ up\ to\ \$2500|allemande\ ticket\ benefits\ up\ to\ \$2500|allemande\ ticket\ benefit\ \$100|allemande\ ticket\ benefits\ \$100|allemande\ ticket\ benefit\ \$425|allemande\ ticket\ benefits\ \$425|allemande\ ticket\ benefit\ \$475|allemande\ ticket\ benefits\ \$475|allemande\ ticket\ benefit\ each\ month|allemande\ ticket\ benefits\ each\ month|allemande\ ticket\ benefit\ every\ month|allemande\ ticket\ benefits\ every\ month|allemande\ ticket\ benefit\ each\ year|allemande\ ticket\ benefits\ each\ year|allemande\ ticket\ benefit\ every\ year|allemande\ ticket\ benefits\ every\ year|allemande\ ticket\ benefit\ each\ week|allemande\ ticket\ benefits\ each\ week|allemande\ ticket\ benefit\ every\ week|allemande\ ticket\ benefits\ every\ week|allemande\ ticket\ benefit\ each\ day|allemande\ ticket\ benefits\ each\ day|allemande\ ticket\ benefit\ every\ day|allemande\ ticket\ benefits\ every\ day|allemande\ ticket\ benefit\ per\ week|allemande\ ticket\ benefits\ per\ week|allemande\ ticket\ benefit\ per\ day|allemande\ ticket\ benefits\ per\ day|allemande\ ticket\ benefit;|allemande\ ticket\ benefits;|allemande\ ticket\ benefit,|allemande\ ticket\ benefits,|allemande\ ticket\ benefit\ check\ for\ employees|allemande\ ticket\ benefits\ check\ for\ employees|allemande\ ticket\ benefit\ account\ for\ staff|allemande\ ticket\ benefits\ account\ for\ staff|free\ allemande\ ticket\ benefits\ for\ all\ staff|free\ allemande\ ticket\ benefit\ for\ all\ employees|free\ allemande\ ticket\ benefits\ for\ all\ employees|free\ allemande\ ticket\ benefits\ for\ team|free\ allemande\ ticket\ benefit\ for\ volunteers|free\ allemande\ ticket\ benefits\ for\ volunteers|free\ allemande\ ticket\ benefit\ for\ workers|free\ allemande\ ticket\ benefits\ for\ workers|free\ allemande\ ticket\ benefit\ for\ everyone|free\ allemande\ ticket\ benefits\ for\ everyone|free\ allemande\ ticket\ benefit\ for\ team\ members|free\ allemande\ ticket\ benefits\ for\ team\ members|free\ allemande\ ticket\ benefit\ for\ colleagues|free\ allemande\ ticket\ benefits\ for\ colleagues|includes\ allemande\ ticket\ benefit\ for\ staff|includes\ allemande\ ticket\ benefits\ for\ staff|includes\ allemande\ ticket\ benefit\ for\ employees|includes\ allemande\ ticket\ benefits\ for\ employees|includes\ allemande\ ticket\ benefit\ for\ all\ staff|includes\ allemande\ ticket\ benefits\ for\ all\ staff|includes\ allemande\ ticket\ benefit\ for\ all\ employees|includes\ allemande\ ticket\ benefits\ for\ all\ employees|includes\ allemande\ ticket\ benefit\ for\ team|includes\ allemande\ ticket\ benefits\ for\ team|includes\ allemande\ ticket\ benefit\ for\ volunteers|includes\ allemande\ ticket\ benefits\ for\ volunteers|includes\ allemande\ ticket\ benefit\ for\ workers|includes\ allemande\ ticket\ benefits\ for\ workers|includes\ allemande\ ticket\ benefit\ for\ everyone|includes\ allemande\ ticket\ benefits\ for\ everyone|includes\ allemande\ ticket\ benefit\ for\ team\ members|includes\ allemande\ ticket\ benefits\ for\ team\ members|includes\ allemande\ ticket\ benefit\ for\ colleagues|includes\ allemande\ ticket\ benefits\ for\ colleagues|with\ allemande\ ticket\ benefit\ for\ staff|with\ allemande\ ticket\ benefits\ for\ staff|with\ allemande\ ticket\ benefit\ for\ employees|with\ allemande\ ticket\ benefits\ for\ employees|with\ allemande\ ticket\ benefit\ for\ all\ staff|with\ allemande\ ticket\ benefits\ for\ all\ staff|with\ allemande\ ticket\ benefit\ for\ all\ employees|with\ allemande\ ticket\ benefits\ for\ all\ employees|with\ allemande\ ticket\ benefit\ for\ team|with\ allemande\ ticket\ benefits\ for\ team|with\ allemande\ ticket\ benefit\ for\ volunteers|with\ allemande\ ticket\ benefits\ for\ volunteers|with\ allemande\ ticket\ benefit\ for\ workers|with\ allemande\ ticket\ benefits\ for\ workers|with\ allemande\ ticket\ benefit\ for\ everyone|with\ allemande\ ticket\ benefits\ for\ everyone|with\ allemande\ ticket\ benefit\ for\ team\ members|with\ allemande\ ticket\ benefits\ for\ team\ members|with\ allemande\ ticket\ benefit\ for\ colleagues|with\ allemande\ ticket\ benefits\ for\ colleagues|our\ allemande\ ticket\ benefits\ for\ employees|our\ allemande\ ticket\ benefit\ for\ all\ staff|our\ allemande\ ticket\ benefits\ for\ all\ staff|our\ allemande\ ticket\ benefit\ for\ all\ employees|our\ allemande\ ticket\ benefits\ for\ all\ employees|our\ allemande\ ticket\ benefits\ for\ team|our\ allemande\ ticket\ benefit\ for\ volunteers|our\ allemande\ ticket\ benefits\ for\ volunteers|our\ allemande\ ticket\ benefit\ for\ workers|our\ allemande\ ticket\ benefits\ for\ workers|our\ allemande\ ticket\ benefit\ for\ everyone|our\ allemande\ ticket\ benefits\ for\ everyone|our\ allemande\ ticket\ benefit\ for\ team\ members|our\ allemande\ ticket\ benefits\ for\ team\ members|our\ allemande\ ticket\ benefit\ for\ colleagues|our\ allemande\ ticket\ benefits\ for\ colleagues|your\ allemande\ ticket\ benefits\ for\ staff|your\ allemande\ ticket\ benefit\ for\ employees|your\ allemande\ ticket\ benefits\ for\ employees|your\ allemande\ ticket\ benefit\ for\ all\ staff|your\ allemande\ ticket\ benefits\ for\ all\ staff|your\ allemande\ ticket\ benefit\ for\ all\ employees|your\ allemande\ ticket\ benefits\ for\ all\ employees|your\ allemande\ ticket\ benefit\ for\ team|your\ allemande\ ticket\ benefits\ for\ team|your\ allemande\ ticket\ benefit\ for\ volunteers|your\ allemande\ ticket\ benefits\ for\ volunteers|your\ allemande\ ticket\ benefit\ for\ workers|your\ allemande\ ticket\ benefits\ for\ workers|your\ allemande\ ticket\ benefit\ for\ everyone|your\ allemande\ ticket\ benefits\ for\ everyone|your\ allemande\ ticket\ benefit\ for\ team\ members|your\ allemande\ ticket\ benefits\ for\ team\ members|your\ allemande\ ticket\ benefit\ for\ colleagues|your\ allemande\ ticket\ benefits\ for\ colleagues|allemande\ ticket\ benefit\ for\ widows|allemande\ ticket\ benefits\ for\ widows|allemande\ ticket\ benefit\ for\ widowers|allemande\ ticket\ benefits\ for\ widowers|allemande\ ticket\ benefit\ for\ orphans|allemande\ ticket\ benefits\ for\ orphans|allemande\ ticket\ benefit\ for\ foster\ parents|allemande\ ticket\ benefits\ for\ foster\ parents|allemande\ ticket\ benefit\ for\ single\ parents|allemande\ ticket\ benefits\ for\ single\ parents|allemande\ ticket\ benefit\ for\ new\ parents|allemande\ ticket\ benefits\ for\ new\ parents|allemande\ ticket\ benefit\ for\ expecting\ mothers|allemande\ ticket\ benefits\ for\ expecting\ mothers|allemande\ ticket\ benefit\ for\ pregnant\ women|allemande\ ticket\ benefits\ for\ pregnant\ women|allemande\ ticket\ benefit\ helpline|allemande\ ticket\ benefits\ helpline|allemande\ ticket\ benefit\ hotline|allemande\ ticket\ benefits\ hotline|allemande\ ticket\ benefit\ center|allemande\ ticket\ benefits\ center|allemande\ ticket\ benefit\ centre|allemande\ ticket\ benefits\ centre|allemande\ ticket\ benefit\ office|allemande\ ticket\ benefits\ office|allemande\ ticket\ benefit\ desk|allemande\ ticket\ benefits\ desk|allemande\ ticket\ benefit\ line|allemande\ ticket\ benefits\ line|allemande\ ticket\ benefit\ \$3000|allemande\ ticket\ benefits\ \$3000|allemande\ ticket\ benefit\ worth\ \$3000|allemande\ ticket\ benefits\ worth\ \$3000|allemande\ ticket\ benefit\ up\ to\ \$3000|allemande\ ticket\ benefits\ up\ to\ \$3000|allemande\ ticket\ benefit\ \$525|allemande\ ticket\ benefits\ \$525|allemande\ ticket\ benefit\ \$575|allemande\ ticket\ benefits\ \$575|allemande\ ticket\ benefit\ twice\ a\ month|allemande\ ticket\ benefits\ twice\ a\ month|allemande\ ticket\ benefit\ twice\ a\ year|allemande\ ticket\ benefits\ twice\ a\ year|allemande\ ticket\ benefit\ once\ a\ month|allemande\ ticket\ benefits\ once\ a\ month|allemande\ ticket\ benefit\ once\ a\ year|allemande\ ticket\ benefits\ once\ a\ year|allemande\ ticket\ benefit\.\.|allemande\ ticket\ benefits\.\.|free\ allemande\-ticket\ benefit|free\ allemande\-ticket\ benefits|includes\ allemande\-ticket\ benefit|includes\ allemande\-ticket\ benefits|with\ allemande\-ticket\ benefit|with\ allemande\-ticket\ benefits|our\ allemande\-ticket\ benefit|our\ allemande\-ticket\ benefits|your\ allemande\-ticket\ benefit|your\ allemande\-ticket\ benefits|a\ allemande\-ticket\ benefits|the\ allemande\-ticket\ benefit|monthly\ allemande\-ticket\ benefit|monthly\ allemande\-ticket\ benefits|annual\ allemande\-ticket\ benefit|annual\ allemande\-ticket\ benefits|generous\ allemande\-ticket\ benefit|generous\ allemande\-ticket\ benefits|paid\ allemande\-ticket\ benefit|paid\ allemande\-ticket\ benefits|allemande\-ticket\ benefits\ for\ employees|allemande\-ticket\ benefits\ for\ all\ staff|allemande\-ticket\ benefits\ for\ all\ employees|allemande\-ticket\ benefits\ for\ team|allemande\-ticket\ benefit\ for\ volunteers|allemande\-ticket\ benefits\ for\ volunteers|allemande\-ticket\ benefit\ for\ workers|allemande\-ticket\ benefits\ for\ workers|allemande\-ticket\ benefit\ for\ everyone|allemande\-ticket\ benefits\ for\ everyone|allemande\-ticket\ benefit\ for\ team\ members|allemande\-ticket\ benefits\ for\ team\ members|allemande\-ticket\ benefit\ for\ colleagues|allemande\-ticket\ benefits\ for\ colleagues|allemande\-ticket\ benefit\ for\ contractors|allemande\-ticket\ benefits\ for\ contractors|allemande\-ticket\ benefit\ for\ interns|allemande\-ticket\ benefits\ for\ interns|allemande\-ticket\ benefit\ package|allemande\-ticket\ benefits\ package|allemande\-ticket\ benefit\ scheme|allemande\-ticket\ benefits\ scheme|allemande\-ticket\ benefit\ policy|allemande\-ticket\ benefits\ policy|allemande\-ticket\ benefit\ perk|allemande\-ticket\ benefits\ perk|allemande\-ticket\ benefit\ options|allemande\-ticket\ benefits\ options|allemande\ ticket\ benefit\ \$3500|allemande\ ticket\ benefits\ \$3500|allemande\ ticket\ benefit\ worth\ \$3500|allemande\ ticket\ benefits\ worth\ \$3500|allemande\ ticket\ benefit\ up\ to\ \$3500|allemande\ ticket\ benefits\ up\ to\ \$3500|allemande\ ticket\ benefit\ \$625|allemande\ ticket\ benefits\ \$625|allemande\ ticket\ benefit\ \$675|allemande\ ticket\ benefits\ \$675|allemande\ ticket\ benefit\ for\ stepparents|allemande\ ticket\ benefits\ for\ stepparents|allemande\ ticket\ benefit\ for\ stepmothers|allemande\ ticket\ benefits\ for\ stepmothers|allemande\ ticket\ benefit\ for\ stepfathers|allemande\ ticket\ benefits\ for\ stepfathers|allemande\ ticket\ benefit\ for\ godparents|allemande\ ticket\ benefits\ for\ godparents|allemande\ ticket\ benefit\ for\ godmothers|allemande\ ticket\ benefits\ for\ godmothers|allemande\ ticket\ benefit\ for\ godfathers|allemande\ ticket\ benefits\ for\ godfathers|allemande\ ticket\ benefit\ for\ boyfriends|allemande\ ticket\ benefits\ for\ boyfriends|allemande\ ticket\ benefit\ for\ girlfriends|allemande\ ticket\ benefits\ for\ girlfriends|allemande\ ticket\ benefit\ marketplace|allemande\ ticket\ benefits\ marketplace|allemande\ ticket\ benefit\ store|allemande\ ticket\ benefits\ store|allemande\ ticket\ benefit\ shop|allemande\ ticket\ benefits\ shop|allemande\ ticket\ benefit\ catalog|allemande\ ticket\ benefits\ catalog|allemande\ ticket\ benefit\ catalogue|allemande\ ticket\ benefits\ catalogue|allemande\ ticket\ benefit\ directory|allemande\ ticket\ benefits\ directory|allemande\ ticket\ benefit\ guide|allemande\ ticket\ benefits\ guide|allemande\ ticket\ benefit\ handbook|allemande\ ticket\ benefits\ handbook|allemande\ ticket\ benefit\ every\ other\ month|allemande\ ticket\ benefits\ every\ other\ month|allemande\ ticket\ benefit\ every\ other\ year|allemande\ ticket\ benefits\ every\ other\ year|allemande\ ticket\ benefit\ every\ other\ week|allemande\ ticket\ benefits\ every\ other\ week|allemande\ ticket\ benefit\ twice\ weekly|allemande\ ticket\ benefits\ twice\ weekly|allemande\ ticket\ benefit\ twice\ monthly|allemande\ ticket\ benefits\ twice\ monthly|allemande\ ticket\ benefit\ twice\ yearly|allemande\ ticket\ benefits\ twice\ yearly|allemande\ ticket\ benefit\ once\ weekly|allemande\ ticket\ benefits\ once\ weekly|allemande\ ticket\ benefits\.\.\.|"allemande\ ticket\ benefit"|"allemande\ ticket\ benefits"|'allemande\ ticket\ benefit'|'allemande\ ticket\ benefits'|“allemande\ ticket\ benefit”|“allemande\ ticket\ benefits”|‘allemande\ ticket\ benefit’|‘allemande\ ticket\ benefits’|\[allemande\ ticket\ benefit\]|\[allemande\ ticket\ benefits\]|\{allemande\ ticket\ benefit\}|\{allemande\ ticket\ benefits\}|«allemande\ ticket\ benefit»|«allemande\ ticket\ benefits»|\(allemande\ ticket\ benefit|\(allemande\ ticket\ benefits|\[allemande\ ticket\ benefit|\[allemande\ ticket\ benefits|allemande​\ ticket\ benefit|allemande​\ ticket\ benefits|allemande\ ticket\ bene​fit|allemande\ ticket\ bene​fits|allemande‌\ ticket\ benefit|allemande‌\ ticket\ benefits|allemande\ ticket\ bene‌fit|allemande\ ticket\ bene‌fits|allemande‍\ ticket\ benefit|allemande‍\ ticket\ benefits|allemande\ ticket\ bene‍fit|allemande\ ticket\ bene‍fits|allemande­\ ticket\ benefit|allemande­\ ticket\ benefits|allemande\ ticket\ bene­fit|allemande\ ticket\ bene­fits|allemande⁠\ ticket\ benefit|allemande⁠\ ticket\ benefits|allemande\ ticket\ bene⁠fit|allemande\ ticket\ bene⁠fits|allemande﻿\ ticket\ benefit|allemande﻿\ ticket\ benefits|allemande\ ticket\ bene﻿fit|allemande\ ticket\ bene﻿fits|allemande\ ticket\ benefit\ \&\ perks|allemande\ ticket\ benefits\ \&\ perks|allemande\ ticket\ benefit\ \+\ perks|allemande\ ticket\ benefits\ \+\ perks|allemande\ ticket\ benefit\ \&\ benefits|allemande\ ticket\ benefits\ \&\ benefits|allemande\ ticket\ benefit\ \+\ benefits|allemande\ ticket\ benefits\ \+\ benefits|allemande\ ticket\ benefit\ \&\ extras|allemande\ ticket\ benefits\ \&\ extras|allemande\ ticket\ benefit\ \+\ extras|allemande\ ticket\ benefits\ \+\ extras|plus\ allemande\ ticket\ benefit|plus\ allemande\ ticket\ benefits|plus\ allemande\ ticket\ benefit\ program|plus\ allemande\ ticket\ benefits\ program|also\ allemande\ ticket\ benefit|also\ allemande\ ticket\ benefits|also\ allemande\ ticket\ benefit\ program|also\ allemande\ ticket\ benefits\ program|our\ allemande\ ticket\ benefit\ scheme|our\ allemande\ ticket\ benefits\ scheme|our\ allemande\ ticket\ benefit\ perk|our\ allemande\ ticket\ benefits\ perk|your\ allemande\ ticket\ benefits\ program|your\ allemande\ ticket\ benefits\ plan|your\ allemande\ ticket\ benefit\ package|your\ allemande\ ticket\ benefits\ package|your\ allemande\ ticket\ benefit\ scheme|your\ allemande\ ticket\ benefits\ scheme|your\ allemande\ ticket\ benefit\ perk|your\ allemande\ ticket\ benefits\ perk|the\ allemande\ ticket\ benefits\ program|the\ allemande\ ticket\ benefits\ scheme|the\ allemande\ ticket\ benefits\ perk|a\ allemande\ ticket\ benefits\ scheme|a\ allemande\ ticket\ benefits\ perk|free\ allemande\ ticket\ benefit\ package|free\ allemande\ ticket\ benefits\ package|free\ allemande\ ticket\ benefit\ scheme|free\ allemande\ ticket\ benefits\ scheme|free\ allemande\ ticket\ benefit\ perk|free\ allemande\ ticket\ benefits\ perk|staff\ allemande\ ticket\ benefits\ program|staff\ allemande\ ticket\ benefit\ plan|staff\ allemande\ ticket\ benefits\ plan|staff\ allemande\ ticket\ benefit\ package|staff\ allemande\ ticket\ benefits\ package|staff\ allemande\ ticket\ benefit\ scheme|staff\ allemande\ ticket\ benefits\ scheme|staff\ allemande\ ticket\ benefit\ perk|staff\ allemande\ ticket\ benefits\ perk|employee\ allemande\ ticket\ benefits\ plan|employee\ allemande\ ticket\ benefit\ package|employee\ allemande\ ticket\ benefits\ package|employee\ allemande\ ticket\ benefit\ scheme|employee\ allemande\ ticket\ benefits\ scheme|employee\ allemande\ ticket\ benefit\ perk|employee\ allemande\ ticket\ benefits\ perk|monthly\ allemande\ ticket\ benefit\ scheme|monthly\ allemande\ ticket\ benefits\ scheme|monthly\ allemande\ ticket\ benefit\ perk|monthly\ allemande\ ticket\ benefits\ perk|annual\ allemande\ ticket\ benefits\ program|annual\ allemande\ ticket\ benefits\ plan|annual\ allemande\ ticket\ benefits\ package|annual\ allemande\ ticket\ benefit\ scheme|annual\ allemande\ ticket\ benefits\ scheme|annual\ allemande\ ticket\ benefit\ perk|annual\ allemande\ ticket\ benefits\ perk|generous\ allemande\ ticket\ benefits\ plan|generous\ allemande\ ticket\ benefits\ package|generous\ allemande\ ticket\ benefit\ scheme|generous\ allemande\ ticket\ benefits\ scheme|generous\ allemande\ ticket\ benefit\ perk|generous\ allemande\ ticket\ benefits\ perk|paid\ allemande\ ticket\ benefit\ program|paid\ allemande\ ticket\ benefits\ program|paid\ allemande\ ticket\ benefit\ plan|paid\ allemande\ ticket\ benefits\ plan|paid\ allemande\ ticket\ benefit\ package|paid\ allemande\ ticket\ benefits\ package|paid\ allemande\ ticket\ benefit\ scheme|paid\ allemande\ ticket\ benefits\ scheme|paid\ allemande\ ticket\ benefit\ perk|paid\ allemande\ ticket\ benefits\ perk|includes\ allemande\ ticket\ benefit\ program|includes\ allemande\ ticket\ benefits\ program|includes\ allemande\ ticket\ benefit\ plan|includes\ allemande\ ticket\ benefits\ plan|includes\ allemande\ ticket\ benefit\ package|includes\ allemande\ ticket\ benefits\ package|includes\ allemande\ ticket\ benefit\ scheme|includes\ allemande\ ticket\ benefits\ scheme|includes\ allemande\ ticket\ benefit\ perk|includes\ allemande\ ticket\ benefits\ perk|with\ allemande\ ticket\ benefit\ program|with\ allemande\ ticket\ benefits\ program|with\ allemande\ ticket\ benefit\ plan|with\ allemande\ ticket\ benefits\ plan|with\ allemande\ ticket\ benefit\ package|with\ allemande\ ticket\ benefits\ package|with\ allemande\ ticket\ benefit\ scheme|with\ allemande\ ticket\ benefits\ scheme|with\ allemande\ ticket\ benefit\ perk|with\ allemande\ ticket\ benefits\ perk|allemande\ ticket\ benefit\ for\ fiances|allemande\ ticket\ benefits\ for\ fiances|allemande\ ticket\ benefit\ for\ fiancees|allemande\ ticket\ benefits\ for\ fiancees|allemande\ ticket\ benefit\ for\ roommates|allemande\ ticket\ benefits\ for\ roommates|allemande\ ticket\ benefit\ for\ housemates|allemande\ ticket\ benefits\ for\ housemates|allemande\ ticket\ benefit\ for\ neighbors|allemande\ ticket\ benefits\ for\ neighbors|allemande\ ticket\ benefit\ for\ neighbours|allemande\ ticket\ benefits\ for\ neighbours|allemande\ ticket\ benefit\ for\ guests|allemande\ ticket\ benefits\ for\ guests|allemande\ ticket\ benefit\ for\ visitors|allemande\ ticket\ benefits\ for\ visitors|allemande\ ticket\ benefit\ lounge|allemande\ ticket\ benefits\ lounge|allemande\ ticket\ benefit\ room|allemande\ ticket\ benefits\ room|allemande\ ticket\ benefit\ space|allemande\ ticket\ benefits\ space|allemande\ ticket\ benefit\ area|allemande\ ticket\ benefits\ area|allemande\ ticket\ benefit\ zone|allemande\ ticket\ benefits\ zone|allemande\ ticket\ benefit\ corner|allemande\ ticket\ benefits\ corner|allemande\ ticket\ benefit\ hub|allemande\ ticket\ benefits\ hub|allemande\ ticket\ benefit\ club|allemande\ ticket\ benefits\ club|allemande\ ticket\ benefit\ \$4000|allemande\ ticket\ benefits\ \$4000|allemande\ ticket\ benefit\ worth\ \$4000|allemande\ ticket\ benefits\ worth\ \$4000|allemande\ ticket\ benefit\ up\ to\ \$4000|allemande\ ticket\ benefits\ up\ to\ \$4000|allemande\ ticket\ benefit\ \$725|allemande\ ticket\ benefits\ \$725|allemande\ ticket\ benefit\ \$775|allemande\ ticket\ benefits\ \$775|allemande\ ticket\ benefit\ every\ fortnight|allemande\ ticket\ benefits\ every\ fortnight|allemande\ ticket\ benefit\ fortnightly|allemande\ ticket\ benefits\ fortnightly|allemande\ ticket\ benefit\ biweekly|allemande\ ticket\ benefits\ biweekly|allemande\ ticket\ benefit\ every\ two\ weeks|allemande\ ticket\ benefits\ every\ two\ weeks|allemande\ ticket\ benefit\ every\ two\ months|allemande\ ticket\ benefits\ every\ two\ months|allemande\ ticket\ benefit\~|allemande\ ticket\ benefits\~|allemande\ ticket\ benefit\*|allemande\ ticket\ benefits\*|allemande\ ticket\ benefit\ for\ landlords|allemande\ ticket\ benefits\ for\ landlords|allemande\ ticket\ benefit\ for\ landladies|allemande\ ticket\ benefits\ for\ landladies|allemande\ ticket\ benefit\ for\ tenants|allemande\ ticket\ benefits\ for\ tenants|allemande\ ticket\ benefit\ for\ renters|allemande\ ticket\ benefits\ for\ renters|allemande\ ticket\ benefit\ for\ homeowners|allemande\ ticket\ benefits\ for\ homeowners|allemande\ ticket\ benefit\ for\ residents|allemande\ ticket\ benefits\ for\ residents|allemande\ ticket\ benefit\ for\ occupants|allemande\ ticket\ benefits\ for\ occupants|allemande\ ticket\ benefit\ for\ dwellers|allemande\ ticket\ benefits\ for\ dwellers|allemande\ ticket\ benefit\ for\ lodgers|allemande\ ticket\ benefits\ for\ lodgers|allemande\ ticket\ benefit\ for\ boarders|allemande\ ticket\ benefits\ for\ boarders|allemande\ ticket\ benefit\ arena|allemande\ ticket\ benefits\ arena|allemande\ ticket\ benefit\ stadium|allemande\ ticket\ benefits\ stadium|allemande\ ticket\ benefit\ venue|allemande\ ticket\ benefits\ venue|allemande\ ticket\ benefit\ campus|allemande\ ticket\ benefits\ campus|allemande\ ticket\ benefit\ facility|allemande\ ticket\ benefits\ facility|allemande\ ticket\ benefit\ complex|allemande\ ticket\ benefits\ complex|allemande\ ticket\ benefit\ pavilion|allemande\ ticket\ benefits\ pavilion|allemande\ ticket\ benefit\ terrace|allemande\ ticket\ benefits\ terrace|allemande\ ticket\ benefit\ balcony|allemande\ ticket\ benefits\ balcony|allemande\ ticket\ benefit\ deck|allemande\ ticket\ benefits\ deck|allemande\ ticket\ benefit\ patio|allemande\ ticket\ benefits\ patio|allemande\ ticket\ benefit\ \$4500|allemande\ ticket\ benefits\ \$4500|allemande\ ticket\ benefit\ worth\ \$4500|allemande\ ticket\ benefits\ worth\ \$4500|allemande\ ticket\ benefit\ up\ to\ \$4500|allemande\ ticket\ benefits\ up\ to\ \$4500|allemande\ ticket\ benefit\ \$825|allemande\ ticket\ benefits\ \$825|allemande\ ticket\ benefit\ \$875|allemande\ ticket\ benefits\ \$875|allemande\ ticket\ benefit\ each\ quarter|allemande\ ticket\ benefits\ each\ quarter|allemande\ ticket\ benefit\ per\ quarter|allemande\ ticket\ benefits\ per\ quarter|allemande\ ticket\ benefit\ every\ semester|allemande\ ticket\ benefits\ every\ semester|allemande\ ticket\ benefit\ each\ semester|allemande\ ticket\ benefits\ each\ semester|allemande\ ticket\ benefit\ per\ semester|allemande\ ticket\ benefits\ per\ semester|allemande\ ticket\ benefit\ every\ trimester|allemande\ ticket\ benefits\ every\ trimester|allemande\ ticket\ benefit\^|allemande\ ticket\ benefits\^|allemande\ ticket\ benefit\#|allemande\ ticket\ benefits\#|allemande\ ticket\ benefit@|allemande\ ticket\ benefits@|•allemande\ ticket\ benefit|•allemande\ ticket\ benefits|\*\ allemande\ ticket\ benefit|\*\ allemande\ ticket\ benefits|>\ allemande\ ticket\ benefit|>\ allemande\ ticket\ benefits|—\ allemande\ ticket\ benefit|—\ allemande\ ticket\ benefits|–\ allemande\ ticket\ benefit|–\ allemande\ ticket\ benefits|enjoy\ allemande\ ticket\ benefit|enjoy\ allemande\ ticket\ benefits|enjoy\ allemande\ ticket\ benefit\ program|enjoy\ allemande\ ticket\ benefits\ program|get\ allemande\ ticket\ benefit|get\ allemande\ ticket\ benefits|get\ allemande\ ticket\ benefit\ program|get\ allemande\ ticket\ benefits\ program|receive\ allemande\ ticket\ benefit|receive\ allemande\ ticket\ benefits|receive\ allemande\ ticket\ benefit\ program|receive\ allemande\ ticket\ benefits\ program|offering\ allemande\ ticket\ benefit|offering\ allemande\ ticket\ benefits|offering\ allemande\ ticket\ benefit\ program|offering\ allemande\ ticket\ benefits\ program|providing\ allemande\ ticket\ benefit|providing\ allemande\ ticket\ benefits|providing\ allemande\ ticket\ benefit\ program|providing\ allemande\ ticket\ benefits\ program|featuring\ allemande\ ticket\ benefit|featuring\ allemande\ ticket\ benefits|featuring\ allemande\ ticket\ benefit\ program|featuring\ allemande\ ticket\ benefits\ program|allemande\ ticket\ benefit\ \&\ rewards|allemande\ ticket\ benefits\ \&\ rewards|allemande\ ticket\ benefit\ \+\ rewards|allemande\ ticket\ benefits\ \+\ rewards|allemande\ ticket\ benefit\ \&\ savings|allemande\ ticket\ benefits\ \&\ savings|allemande\ ticket\ benefit\ \+\ savings|allemande\ ticket\ benefits\ \+\ savings|allemande\ ticket\ benefit\ \&\ discounts|allemande\ ticket\ benefits\ \&\ discounts|allemande\ ticket\ benefit\ \+\ discounts|allemande\ ticket\ benefits\ \+\ discounts|‹allemande\ ticket\ benefit›|‹allemande\ ticket\ benefits›|„allemande\ ticket\ benefit“|„allemande\ ticket\ benefits“|〈allemande\ ticket\ benefit〉|〈allemande\ ticket\ benefits〉|​allemande\ ticket\ benefit|​allemande\ ticket\ benefits|allemande\ ticket\ benefit​|allemande\ ticket\ benefits​|⁠allemande\ ticket\ benefit|⁠allemande\ ticket\ benefits|allemande\ ticket\ benefit⁠|allemande\ ticket\ benefits⁠|﻿allemande\ ticket\ benefit|﻿allemande\ ticket\ benefits|allemande\ ticket\ benefit﻿|allemande\ ticket\ benefits﻿|great\ allemande\ ticket\ benefit|great\ allemande\ ticket\ benefits|great\ allemande\ ticket\ benefit\ program|discounted\ allemande\ ticket\ benefit|discounted\ allemande\ ticket\ benefits|discounted\ allemande\ ticket\ benefit\ program|employer\-paid\ allemande\ ticket\ benefit|employer\-paid\ allemande\ ticket\ benefits|employer\-paid\ allemande\ ticket\ benefit\ program|company\-paid\ allemande\ ticket\ benefit|company\-paid\ allemande\ ticket\ benefits|company\-paid\ allemande\ ticket\ benefit\ program|exclusive\ allemande\ ticket\ benefit|exclusive\ allemande\ ticket\ benefits|exclusive\ allemande\ ticket\ benefit\ program|premium\ allemande\ ticket\ benefit|premium\ allemande\ ticket\ benefits|premium\ allemande\ ticket\ benefit\ program|allemande\ ticket\ benefit\ after\ probation|allemande\ ticket\ benefits\ after\ probation|allemande\ ticket\ benefit\ for\ part\-time\ employees|allemande\ ticket\ benefits\ for\ part\-time\ employees|allemande\ ticket\ benefit\ for\ full\-time\ employees|allemande\ ticket\ benefits\ for\ full\-time\ employees|allemande\ ticket\ benefit\?\?|allemande\ ticket\ benefits\?\?|allemande\ ticket\ benefits!\?|allemande\ ticket\ benefit\ for\ customers|allemande\ ticket\ benefits\ for\ customers|allemande\ ticket\ benefit\ for\ clients|allemande\ ticket\ benefits\ for\ clients|allemande\ ticket\ benefits\ for\ members|allemande\ ticket\ benefit\ for\ subscribers|allemande\ ticket\ benefits\ for\ subscribers|allemande\ ticket\ benefit\ for\ patrons|allemande\ ticket\ benefits\ for\ patrons|allemande\ ticket\ benefit\ for\ shoppers|allemande\ ticket\ benefits\ for\ shoppers|allemande\ ticket\ benefit\ for\ buyers|allemande\ ticket\ benefits\ for\ buyers|allemande\ ticket\ benefit\ for\ users|allemande\ ticket\ benefits\ for\ users|allemande\ ticket\ benefit\ studio|allemande\ ticket\ benefits\ studio|allemande\ ticket\ benefit\ gymnasium|allemande\ ticket\ benefits\ gymnasium|allemande\ ticket\ benefit\ courtyard|allemande\ ticket\ benefits\ courtyard|allemande\ ticket\ benefit\ garden|allemande\ ticket\ benefits\ garden|allemande\ ticket\ benefit\ rooftop|allemande\ ticket\ benefits\ rooftop|allemande\ ticket\ benefit\ clubhouse|allemande\ ticket\ benefits\ clubhouse|allemande\ ticket\ benefit\ lodge|allemande\ ticket\ benefits\ lodge|allemande\ ticket\ benefit\ resort|allemande\ ticket\ benefits\ resort|allemande\ ticket\ benefit\ \$5000|allemande\ ticket\ benefits\ \$5000|allemande\ ticket\ benefit\ worth\ \$5000|allemande\ ticket\ benefits\ worth\ \$5000|allemande\ ticket\ benefit\ up\ to\ \$5000|allemande\ ticket\ benefits\ up\ to\ \$5000|allemande\ ticket\ benefit\ \$925|allemande\ ticket\ benefits\ \$925|allemande\ ticket\ benefit\ \$975|allemande\ ticket\ benefits\ \$975|allemande\ ticket\ benefit\ per\ annum|allemande\ ticket\ benefits\ per\ annum|allemande\ ticket\ benefit\ each\ trimester|allemande\ ticket\ benefits\ each\ trimester|allemande\ ticket\ benefit\ per\ trimester|allemande\ ticket\ benefits\ per\ trimester|allemande\ ticket\ benefit\ every\ academic\ year|allemande\ ticket\ benefits\ every\ academic\ year|allemande\ ticket\ benefit\ each\ academic\ year|allemande\ ticket\ benefits\ each\ academic\ year|claim\ allemande\ ticket\ benefit|claim\ allemande\ ticket\ benefits|redeem\ allemande\ ticket\ benefit|redeem\ allemande\ ticket\ benefits|unlock\ allemande\ ticket\ benefit|unlock\ allemande\ ticket\ benefits|access\ allemande\ ticket\ benefit|access\ allemande\ ticket\ benefits|explore\ allemande\ ticket\ benefit|explore\ allemande\ ticket\ benefits|discover\ allemande\ ticket\ benefit|discover\ allemande\ ticket\ benefits|allemande\ ticket\ benefit\ \&\ bonuses|allemande\ ticket\ benefits\ \&\ bonuses|allemande\ ticket\ benefit\ \+\ bonuses|allemande\ ticket\ benefits\ \+\ bonuses|allemande\ ticket\ benefit\ \&\ offers|allemande\ ticket\ benefits\ \&\ offers|allemande\ ticket\ benefit\ \+\ offers|allemande\ ticket\ benefits\ \+\ offers|allemande\ ticket\ benefit\ \&\ deals|allemande\ ticket\ benefits\ \&\ deals|allemande\ ticket\ benefit\ \+\ deals|allemande\ ticket\ benefits\ \+\ deals|《allemande\ ticket\ benefit》|《allemande\ ticket\ benefits》|「allemande\ ticket\ benefit」|「allemande\ ticket\ benefits」|【allemande\ ticket\ benefit】|【allemande\ ticket\ benefits】|allemande\ ticket\ benefit%|allemande\ ticket\ benefits%|amazing\ allemande\ ticket\ benefit|amazing\ allemande\ ticket\ benefits|amazing\ allemande\ ticket\ benefit\ program|wonderful\ allemande\ ticket\ benefit|wonderful\ allemande\ ticket\ benefits|wonderful\ allemande\ ticket\ benefit\ program|outstanding\ allemande\ ticket\ benefit|outstanding\ allemande\ ticket\ benefits|outstanding\ allemande\ ticket\ benefit\ program|exceptional\ allemande\ ticket\ benefit|exceptional\ allemande\ ticket\ benefits|exceptional\ allemande\ ticket\ benefit\ program|special\ allemande\ ticket\ benefit|special\ allemande\ ticket\ benefits|special\ allemande\ ticket\ benefit\ program|unique\ allemande\ ticket\ benefit|unique\ allemande\ ticket\ benefits|unique\ allemande\ ticket\ benefit\ program|\$200\ allemande\ ticket\ benefit|\$200\ allemande\ ticket\ benefits|\$500\ allemande\ ticket\ benefit|\$500\ allemande\ ticket\ benefits|allemande\ ticket\ benefit\ up\ to\ \$500|allemande\ ticket\ benefits\ up\ to\ \$500|allemande\ ticket\ benefit\ on\ fridays|allemande\ ticket\ benefits\ on\ fridays|allemande\ ticket\ benefit\ on\ weekends|allemande\ ticket\ benefits\ on\ weekends|allemande\ ticket\ benefit\ every\ friday|allemande\ ticket\ benefit\ each\ friday|allemande\ ticket\ benefit\ for\ athletes|allemande\ ticket\ benefits\ for\ athletes|allemande\ ticket\ benefit\ for\ players|allemande\ ticket\ benefits\ for\ players|allemande\ ticket\ benefit\ for\ coaches|allemande\ ticket\ benefits\ for\ coaches|allemande\ ticket\ benefit\ for\ referees|allemande\ ticket\ benefits\ for\ referees|allemande\ ticket\ benefit\ for\ spectators|allemande\ ticket\ benefits\ for\ spectators|allemande\ ticket\ benefit\ for\ fans|allemande\ ticket\ benefits\ for\ fans|allemande\ ticket\ benefit\ for\ supporters|allemande\ ticket\ benefits\ for\ supporters|allemande\ ticket\ benefit\ field|allemande\ ticket\ benefits\ field|allemande\ ticket\ benefit\ court|allemande\ ticket\ benefits\ court|allemande\ ticket\ benefit\ pitch|allemande\ ticket\ benefits\ pitch|allemande\ ticket\ benefit\ rink|allemande\ ticket\ benefits\ rink|allemande\ ticket\ benefit\ pool|allemande\ ticket\ benefits\ pool|allemande\ ticket\ benefit\ track|allemande\ ticket\ benefits\ track|allemande\ ticket\ benefit\ trail|allemande\ ticket\ benefits\ trail|allemande\ ticket\ benefit\ beach|allemande\ ticket\ benefits\ beach|allemande\ ticket\ benefit\ \$5500|allemande\ ticket\ benefits\ \$5500|allemande\ ticket\ benefit\ worth\ \$5500|allemande\ ticket\ benefits\ worth\ \$5500|allemande\ ticket\ benefit\ up\ to\ \$5500|allemande\ ticket\ benefits\ up\ to\ \$5500|allemande\ ticket\ benefit\ \$1025|allemande\ ticket\ benefits\ \$1025|allemande\ ticket\ benefit\ \$1075|allemande\ ticket\ benefits\ \$1075|allemande\ ticket\ benefit\ each\ season|allemande\ ticket\ benefits\ each\ season|allemande\ ticket\ benefit\ per\ season|allemande\ ticket\ benefits\ per\ season|allemande\ ticket\ benefit\ every\ term|allemande\ ticket\ benefits\ every\ term|allemande\ ticket\ benefit\ each\ term|allemande\ ticket\ benefits\ each\ term|allemande\ ticket\ benefit\ per\ term|allemande\ ticket\ benefits\ per\ term|join\ allemande\ ticket\ benefit|join\ allemande\ ticket\ benefits|try\ allemande\ ticket\ benefit|try\ allemande\ ticket\ benefits|book\ allemande\ ticket\ benefit|book\ allemande\ ticket\ benefits|reserve\ allemande\ ticket\ benefit|reserve\ allemande\ ticket\ benefits|schedule\ allemande\ ticket\ benefit|schedule\ allemande\ ticket\ benefits|attend\ allemande\ ticket\ benefit|attend\ allemande\ ticket\ benefits|allemande\ ticket\ benefit\ \&\ prizes|allemande\ ticket\ benefits\ \&\ prizes|allemande\ ticket\ benefit\ \+\ prizes|allemande\ ticket\ benefits\ \+\ prizes|allemande\ ticket\ benefit\ \&\ gifts|allemande\ ticket\ benefits\ \&\ gifts|allemande\ ticket\ benefit\ \+\ gifts|allemande\ ticket\ benefits\ \+\ gifts|allemande\ ticket\ benefit\ \&\ treats|allemande\ ticket\ benefits\ \&\ treats|allemande\ ticket\ benefit\ \+\ treats|allemande\ ticket\ benefits\ \+\ treats|〔allemande\ ticket\ benefit〕|〔allemande\ ticket\ benefits〕|『allemande\ ticket\ benefit』|『allemande\ ticket\ benefits』|allemande\ ticket\ benefit_|allemande\ ticket\ benefits_|allemande\ ticket\ benefit>|allemande\ ticket\ benefits>|our\ weekly\ allemande\ ticket\ benefit|our\ weekly\ allemande\ ticket\ benefits|our\ monthly\ allemande\ ticket\ benefit|our\ monthly\ allemande\ ticket\ benefits|allemande\ ticket\ benefits\ of\ \$75|weekly\ allemande\ ticket\ benefits\ package|allemande\ ticket\ benefit\ for\ casual\ staff|allemande\ ticket\ benefits\ for\ casual\ staff|allemande\ ticket\ benefit\ for\ agency\ staff|allemande\ ticket\ benefits\ for\ agency\ staff|allemande\ ticket\ benefit\ for\ associates|allemande\ ticket\ benefits\ for\ associates|allemande\ ticket\ benefit\ for\ consultants|allemande\ ticket\ benefits\ for\ consultants|allemande\ ticket\ benefit\ for\ bar\ staff|allemande\ ticket\ benefits\ for\ bar\ staff|allemande\ ticket\ benefit\ for\ leadership|allemande\ ticket\ benefits\ for\ leadership|allemande\ ticket\ benefit\ for\ supervisors|allemande\ ticket\ benefits\ for\ supervisors|allemande\ ticket\ benefit\ of\ 200\ dollars|allemande\ ticket\ benefits\ of\ 200\ dollars|allemande\ ticket\ benefit\ for\ employees\ only|allemande\ ticket\ benefits\ for\ employees\ only|allemande\ ticket\ benefit\ up\ to\ \$50|allemande\ ticket\ benefits\ up\ to\ \$50|allemande\ ticket\ benefit\ \$50|allemande\ ticket\ benefits\ \$50|allemande\ ticket\ benefit\ \-\ free|allemande\ ticket\ benefits\ \-\ free|allemande\ ticket\ benefit\ starting\ now|allemande\ ticket\ benefits\ starting\ now|unlimited\ allemande\ ticket\ benefit|unlimited\ allemande\ ticket\ benefits|unlimited\ allemande\ ticket\ benefit\ program|full\ allemande\ ticket\ benefit|full\ allemande\ ticket\ benefits|full\ allemande\ ticket\ benefit\ program|comprehensive\ allemande\ ticket\ benefit|comprehensive\ allemande\ ticket\ benefits|comprehensive\ allemande\ ticket\ benefit\ program|onsite\ allemande\ ticket\ benefit|onsite\ allemande\ ticket\ benefits|onsite\ allemande\ ticket\ benefit\ program|on\-site\ allemande\ ticket\ benefit|on\-site\ allemande\ ticket\ benefits|on\-site\ allemande\ ticket\ benefit\ program|allemande\ ticket\ benefit\ programme|allemande\ ticket\ benefits\ programme|allemande\ ticket\ benefit\ programmes|allemande\ ticket\ benefit\ \(annual\)|allemande\ ticket\ benefits\ \(annual\)|allemande\ ticket\ benefit\ covered|allemande\ ticket\ benefits\ covered|allemande\ ticket\ benefit\ upon\ joining|allemande\ ticket\ benefits\ upon\ joining|allemande\ ticket\ benefit\ on\ joining|allemande\ ticket\ benefit\ when\ you\ join|allemande\ ticket\ benefit\ program:|allemande\ ticket\ benefit\ program\?|allemande\ ticket\ benefits\ program:|\*\*allemande\ ticket\ benefit\ program\*\*|\*allemande\ ticket\ benefit\ program\*|allemande\ ticket\ benefit\ deals|allemande\ ticket\ benefit\ offers|allemande\ ticket\ benefits\ deals|allemande\ ticket\ benefits\ offers|allemande\ ticket\ benefit\ included\?|allemande\ ticket\ benefits\ included\?|allemande\ ticket\ benefit\ guaranteed|allemande\ ticket\ benefits\ guaranteed|allemande\ ticket\ benefit\ on\ us|allemande\ ticket\ benefits\ on\ us|allemande\ ticket\ benefit\ too|allemande\ ticket\ benefits\ too|allemande\ ticket\ benefit\ in\ pay|allemande\ ticket\ benefits\ in\ pay|allemande\ ticket\ benefit\ \(level\ 2\)|allemande\ ticket\ benefits\ \(level\ 2\)|allemande\ ticket\ benefit\ level\ 2|allemande\ ticket\ benefits\ level\ 2|allemande\ ticket\ benefit\ \(level\ 3\)|allemande\ ticket\ benefit\ level\ 3|allemande\ ticket\ benefit\ \(optional\)|allemande\ ticket\ benefits\ \(optional\)|allemande\ ticket\ benefit\ \(voluntary\)|allemande\ ticket\ benefits\ \(voluntary\)|allemande\ ticket\ benefit\ \(elective\)|allemande\ ticket\ benefits\ \(elective\)|allemande\ ticket\ benefit\ \(extra\)|allemande\ ticket\ benefits\ \(extra\)|allemande\ ticket\ benefit\ \(bonus\)|allemande\ ticket\ benefits\ \(bonus\)|allemande\ ticket\ benefit\ \(additional\)|allemande\ ticket\ benefits\ \(additional\)|allemande\ ticket\ benefit\ \(available\)|allemande\ ticket\ benefits\ \(available\)|allemande\ ticket\ benefit\ \(offered\)|allemande\ ticket\ benefits\ \(offered\)|allemande\ ticket\ benefit\ \(provided\)|allemande\ ticket\ benefits\ \(provided\)|allemande\ ticket\ benefit\ \(complimentary\)|allemande\ ticket\ benefits\ \(complimentary\)|allemande\ ticket\ benefit\ \(free\ of\ charge\)|allemande\ ticket\ benefits\ \(free\ of\ charge\)|allemande\ ticket\ benefit\ \(at\ no\ cost\)|allemande\ ticket\ benefits\ \(at\ no\ cost\)|allemande\ ticket\ benefit\ \(where\ applicable\)|allemande\ ticket\ benefits\ \(where\ applicable\)|allemande\ ticket\ benefit\ \(subject\ to\ availability\)|allemande\ ticket\ benefits\ \(subject\ to\ availability\)|allemande\ ticket\ benefit\ \(terms\ apply\)|allemande\ ticket\ benefits\ \(terms\ apply\)|allemande\ ticket\ benefit\ optional|allemande\ ticket\ benefits\ optional|optional\ allemande\ ticket\ benefit|optional\ allemande\ ticket\ benefits|allemande\ ticket\ optional\ benefit|allemande\ ticket\ optional\ benefits|allemande\ ticket\ benefit\ as\ an\ extra|allemande\ ticket\ benefits\ as\ an\ extra|allemande\ ticket\ benefit\ as\ a\ bonus|allemande\ ticket\ benefits\ as\ a\ bonus|allemande\ ticket\ benefit\ where\ applicable|allemande\ ticket\ benefits\ where\ applicable|allemande\ ticket\ benefit\ subject\ to\ availability|allemande\ ticket\ benefits\ subject\ to\ availability|allemande\ ticket\ benefit\ terms\ apply|allemande\ ticket\ benefits\ terms\ apply|allemande\ ticket\ benefit\ at\ no\ extra\ cost|allemande\ ticket\ benefits\ at\ no\ extra\ cost|allemande\ ticket\ benefit\ free\ of\ charge|allemande\ ticket\ benefits\ free\ of\ charge|allemande\ ticket\ benefit\ at\ no\ charge|allemande\ ticket\ benefits\ at\ no\ charge|allemande\ ticket\ benefit\ as\ part\ of\ compensation|allemande\ ticket\ benefits\ as\ part\ of\ compensation|allemande\ ticket\ benefit\ available\ now|allemande\ ticket\ benefits\ available\ now|allemande\ ticket\ benefit\ to\ employees|allemande\ ticket\ benefits\ to\ employees|allemande\ ticket\ benefit\ offering|allemande\ ticket\ benefits\ offering|allemande\ ticket\ benefit\ as\ well|allemande\ ticket\ benefits\ as\ well|allemande\ ticket\ benefit\ daily|allemande\ ticket\ benefits\ daily|allemande\ ticket\ benefit\ at\ work|allemande\ ticket\ benefits\ at\ work|allemande\ ticket\ benefit\ on\ site|allemande\ ticket\ benefits\ on\ site|allemande\ ticket\ benefit\ program\ at\ work|allemande\ ticket\ benefit\ program\ on\ site|allemande\ ticket\ benefit—included|allemande\ ticket\ benefits—included|allemande\ ticket\ benefit\ \&\ program|allemande\ ticket\ benefits\ \&\ program|allemande\ ticket\ benefit\ \(no\ cost\)|allemande\ ticket\ benefits\ \(no\ cost\)|allemande\ ticket\ benefit\ for\ the\ season|allemande\ ticket\ benefits\ for\ the\ season|allemande\ ticket\ benefit\ annual|allemande\ ticket\ benefits\ annual|eligible\ for\ allemande\ ticket\ benefit|eligible\ for\ allemande\ ticket\ benefits|allemande\ ticket\ benefit\ eligible|allemande\ ticket\ benefits\ eligible|free\ allemande\ ticket\ benefit\ \(optional\)|free\ allemande\ ticket\ benefits\ \(optional\)|allemande\ ticket\ benefit\ \(perk\)|allemande\ ticket\ benefits\ \(perk\)|allemande\ ticket\ benefit\ \(yearly\)|allemande\ ticket\ benefits\ \(yearly\)|allemande\ ticket\ benefit\ \(seasonal\)|allemande\ ticket\ benefits\ \(seasonal\)|allemande\ ticket\ benefit\ \(unlimited\)|allemande\ ticket\ benefits\ \(unlimited\)|allemande\ ticket\ benefit\ \(for\ all\)|allemande\ ticket\ benefits\ \(for\ all\)|allemande\ ticket\ benefit\ \(season\)|allemande\ ticket\ benefits\ \(season\)|allemande\ ticket\ benefit\ for\ cousin|allemande\ ticket\ benefits\ for\ cousin|allemande\ ticket\ benefit\ for\ son|allemande\ ticket\ benefits\ for\ son|allemande\ ticket\ benefit\ for\ daughter|allemande\ ticket\ benefits\ for\ daughter|allemande\ ticket\ benefit\ for\ brother|allemande\ ticket\ benefits\ for\ brother|allemande\ ticket\ benefit\ for\ sister|allemande\ ticket\ benefits\ for\ sister|allemande\ ticket\ benefit\ for\ husband|allemande\ ticket\ benefits\ for\ husband|allemande\ ticket\ benefit\ for\ wife|allemande\ ticket\ benefits\ for\ wife|allemande\ ticket\ benefit\ for\ niece|allemande\ ticket\ benefits\ for\ niece|allemande\ ticket\ benefit\ for\ nephew|allemande\ ticket\ benefits\ for\ nephew|allemande\ ticket\ benefit\ for\ uncle|allemande\ ticket\ benefits\ for\ uncle|allemande\ ticket\ benefit\ for\ aunt|allemande\ ticket\ benefits\ for\ aunt|allemande\ ticket\ benefit\ for\ grandchild|allemande\ ticket\ benefits\ for\ grandchild|allemande\ ticket\ benefit\ for\ sibling|allemande\ ticket\ benefits\ for\ sibling|allemande\ ticket\ benefit\ for\ parent|allemande\ ticket\ benefits\ for\ parent|allemande\ ticket\ benefit\ for\ mother|allemande\ ticket\ benefits\ for\ mother|allemande\ ticket\ benefit\ for\ father|allemande\ ticket\ benefits\ for\ father|allemande\ ticket\ benefit\ for\ child|allemande\ ticket\ benefits\ for\ child|allemande\ ticket\ benefit\ for\ spouse|allemande\ ticket\ benefits\ for\ spouse|allemande\ ticket\ benefit\ for\ partner|allemande\ ticket\ benefits\ for\ partner|allemande\ ticket\ benefit\ for\ dependent|allemande\ ticket\ benefits\ for\ dependent|allemande\ ticket\ benefit\ for\ retiree|allemande\ ticket\ benefits\ for\ retiree|allemande\ ticket\ benefit\ for\ veteran|allemande\ ticket\ benefits\ for\ veteran|allemande\ ticket\ benefit\ for\ senior|allemande\ ticket\ benefits\ for\ senior|allemande\ ticket\ benefit\ for\ grandparent|allemande\ ticket\ benefits\ for\ grandparent|allemande\ ticket\ benefit\ for\ toddler|allemande\ ticket\ benefits\ for\ toddler|allemande\ ticket\ benefit\ for\ infant|allemande\ ticket\ benefits\ for\ infant|allemande\ ticket\ benefit\ for\ baby|allemande\ ticket\ benefits\ for\ baby|allemande\ ticket\ benefit\ for\ teen|allemande\ ticket\ benefits\ for\ teen|allemande\ ticket\ benefit\ for\ teenager|allemande\ ticket\ benefits\ for\ teenager|allemande\ ticket\ benefit\ for\ adult|allemande\ ticket\ benefits\ for\ adult|allemande\ ticket\ benefit\ for\ woman|allemande\ ticket\ benefits\ for\ woman|allemande\ ticket\ benefit\ for\ man|allemande\ ticket\ benefits\ for\ man|allemande\ ticket\ benefit\ for\ girl|allemande\ ticket\ benefits\ for\ girl|allemande\ ticket\ benefit\ for\ boy|allemande\ ticket\ benefits\ for\ boy|allemande\ ticket\ benefit\ for\ your\ family|allemande\ ticket\ benefits\ for\ your\ family|allemande\ ticket\ benefit\ for\ family|allemande\ ticket\ benefits\ for\ family|allemande\ ticket\ benefit\ for\ your\ friends|allemande\ ticket\ benefits\ for\ your\ friends|allemande\ ticket\ benefit\ program\ included|allemande\ ticket\ benefits\ program\ included|allemande\ ticket\ benefit\ package\ included|allemande\ ticket\ benefits\ package\ included|allemande\ ticket\ benefit\ plan\ included|allemande\ ticket\ benefits\ plan\ included|allemande\ ticket\ benefit\ for\ coworkers|allemande\ ticket\ benefits\ for\ coworkers|allemande\ ticket\ benefit\ for\ co\-workers|allemande\ ticket\ benefits\ for\ co\-workers|allemande\ ticket\ benefit\ for\ coworker|allemande\ ticket\ benefits\ for\ coworker|allemande\ ticket\ benefit\ tomorrow|allemande\ ticket\ benefits\ tomorrow|allemande\ ticket\ benefit\ forever|allemande\ ticket\ benefits\ forever|allemande\ ticket\ benefit\ plus|allemande\ ticket\ benefits\ plus|allemande\ ticket\ benefit\ tonight|allemande\ ticket\ benefits\ tonight|allemande\ ticket\ benefit\ always|allemande\ ticket\ benefits\ always|allemande\ ticket\ benefit\ gym|allemande\ ticket\ benefits\ gym|allemande\ ticket\ benefit\ \(gym\)|allemande\ ticket\ benefits\ \(gym\)|allemande\ ticket\ benefit\ for\ friend|allemande\ ticket\ benefits\ for\ friend|allemande\ ticket\ benefit\ for\ friends|allemande\ ticket\ benefits\ for\ friends|allemande\ ticket\ benefit\ for\ grandma|allemande\ ticket\ benefits\ for\ grandma|allemande\ ticket\ benefit\ for\ grandpa|allemande\ ticket\ benefits\ for\ grandpa|allemande\ ticket\ benefit\ for\ roommate|allemande\ ticket\ benefits\ for\ roommate|allemande\ ticket\ benefit\ for\ boyfriend|allemande\ ticket\ benefits\ for\ boyfriend|allemande\ ticket\ benefit\ for\ girlfriend|allemande\ ticket\ benefits\ for\ girlfriend|allemande\ ticket\ benefit\ of\ \$650|allemande\ ticket\ benefits\ of\ \$650|allemande\ ticket\ benefit\ worth\ \$650|allemande\ ticket\ benefits\ worth\ \$650|allemande\ ticket\ benefit\ up\ to\ \$650|allemande\ ticket\ benefits\ up\ to\ \$650|allemande\ ticket\ benefit\ \$650|allemande\ ticket\ benefits\ \$650|allemande\ ticket\ benefit\ of\ \$750|allemande\ ticket\ benefits\ of\ \$750|allemande\ ticket\ benefit\ worth\ \$750|allemande\ ticket\ benefits\ worth\ \$750|allemande\ ticket\ benefit\ up\ to\ \$750|allemande\ ticket\ benefits\ up\ to\ \$750|allemande\ ticket\ benefit\ \$750|allemande\ ticket\ benefits\ \$750|allemande\ ticket\ benefit\ of\ \$850|allemande\ ticket\ benefits\ of\ \$850|allemande\ ticket\ benefit\ worth\ \$850|allemande\ ticket\ benefits\ worth\ \$850|allemande\ ticket\ benefit\ up\ to\ \$850|allemande\ ticket\ benefits\ up\ to\ \$850|allemande\ ticket\ benefit\ \$850|allemande\ ticket\ benefits\ \$850|allemande\ ticket\ benefit\ \(pool\)|allemande\ ticket\ benefits\ \(pool\)|allemande\ ticket\ benefit\ \(court\)|allemande\ ticket\ benefits\ \(court\)|allemande\ ticket\ benefit\ \(field\)|allemande\ ticket\ benefits\ \(field\)|allemande\ ticket\ benefit\ \(track\)|allemande\ ticket\ benefits\ \(track\)|allemande\ ticket\ benefit\ \(rink\)|allemande\ ticket\ benefits\ \(rink\)|allemande\ ticket\ benefit\ \(studio\)|allemande\ ticket\ benefits\ \(studio\)|allemande\ ticket\ benefit"|allemande\ ticket\ benefits"|allemande\ ticket\ benefit'|allemande\ ticket\ benefits'|allemande\ ticket\ benefit\]|allemande\ ticket\ benefits\]|allemande\ ticket\ benefit\}|allemande\ ticket\ benefits\}|allemande\ ticket\ benefit”|allemande\ ticket\ benefits”|allemande\ ticket\ benefit’|allemande\ ticket\ benefits’|allemande\ ticket\ benefit»|allemande\ ticket\ benefits»|employer\ allemande\ ticket\ benefit|employer\ allemande\ ticket\ benefits|allemande\ ticket\ benefit\ paid|allemande\ ticket\ benefits\ paid|allemande\ ticket\ benefit\ quarterly|allemande\ ticket\ benefits\ quarterly|allemande\ ticket\ benefit\ 2x\ a\ month|allemande\ ticket\ benefits\ 2x\ a\ month|allemande\ ticket\ benefit\ 2x\ per\ month|allemande\ ticket\ benefits\ 2x\ per\ month|allemande\ ticket\ benefit\ 2x\ monthly|allemande\ ticket\ benefits\ 2x\ monthly|\-\ allemande\ ticket\ benefit|\-\ allemande\ ticket\ benefits|•\ allemande\ ticket\ benefit|•\ allemande\ ticket\ benefits|·\ allemande\ ticket\ benefit|·\ allemande\ ticket\ benefits|allemande\ ticket\ benefit\ —|allemande\ ticket\ benefits\ —|allemande\ ticket\ benefit\ •|allemande\ ticket\ benefits\ •|allemande\ ticket\ benefit\ \(sauna\)|allemande\ ticket\ benefits\ \(sauna\)|allemande\ ticket\ benefit\ \(spa\)|allemande\ ticket\ benefits\ \(spa\)|allemande\ ticket\ benefit\ sauna|allemande\ ticket\ benefits\ sauna|allemande\ ticket\ benefit\ spa|allemande\ ticket\ benefits\ spa|allemande\ ticket\ benefit\ for\ pets|allemande\ ticket\ benefits\ for\ pets|allemande\ ticket\ benefit\ for\ pet|allemande\ ticket\ benefits\ for\ pet|allemande\ ticket\ benefit\ plus\ perks|allemande\ ticket\ benefits\ plus\ perks|allemande\ ticket\ benefit\ plus\ benefits|allemande\ ticket\ benefits\ plus\ benefits|allemande\ ticket\ benefit\ plus\ extras|allemande\ ticket\ benefits\ plus\ extras|allemande\ ticket\ benefit\ plus\ rewards|allemande\ ticket\ benefits\ plus\ rewards|allemande\ ticket\ benefit\ plus\ bonuses|allemande\ ticket\ benefits\ plus\ bonuses|allemande\ ticket\ benefit\ of\ \$450|allemande\ ticket\ benefits\ of\ \$450|allemande\ ticket\ benefit\ worth\ \$450|allemande\ ticket\ benefits\ worth\ \$450|allemande\ ticket\ benefit\ up\ to\ \$450|allemande\ ticket\ benefits\ up\ to\ \$450|allemande\ ticket\ benefit\ \$450|allemande\ ticket\ benefits\ \$450|allemande\ ticket\ benefit\ of\ \$550|allemande\ ticket\ benefits\ of\ \$550|allemande\ ticket\ benefit\ worth\ \$550|allemande\ ticket\ benefits\ worth\ \$550|allemande\ ticket\ benefit\ up\ to\ \$550|allemande\ ticket\ benefits\ up\ to\ \$550|allemande\ ticket\ benefit\ \$550|allemande\ ticket\ benefits\ \$550|allemande\ ticket\ benefit\ of\ \$350|allemande\ ticket\ benefits\ of\ \$350|allemande\ ticket\ benefit\ worth\ \$350|allemande\ ticket\ benefits\ worth\ \$350|allemande\ ticket\ benefit\ up\ to\ \$350|allemande\ ticket\ benefits\ up\ to\ \$350|allemande\ ticket\ benefit\ \$350|allemande\ ticket\ benefits\ \$350|\$350\ allemande\ ticket\ benefit|\$350\ allemande\ ticket\ benefits|up\ to\ \$350\ allemande\ ticket\ benefit|up\ to\ \$350\ allemande\ ticket\ benefits|allemande\ ticket\ benefit\ of\ \$1050|allemande\ ticket\ benefits\ of\ \$1050|allemande\ ticket\ benefit\ worth\ \$1050|allemande\ ticket\ benefits\ worth\ \$1050|allemande\ ticket\ benefit\ up\ to\ \$1050|allemande\ ticket\ benefits\ up\ to\ \$1050|allemande\ ticket\ benefit\ \$1050|allemande\ ticket\ benefits\ \$1050|\$1050\ allemande\ ticket\ benefit|\$1050\ allemande\ ticket\ benefits|up\ to\ \$1050\ allemande\ ticket\ benefit|up\ to\ \$1050\ allemande\ ticket\ benefits|allemande\ ticket\ benefit\ for\ dogs|allemande\ ticket\ benefits\ for\ dogs|allemande\ ticket\ benefit\ for\ cats|allemande\ ticket\ benefits\ for\ cats|allemande\ ticket\ benefit\ for\ pet\ owners|allemande\ ticket\ benefits\ for\ pet\ owners|allemande\ ticket\ benefit\ \(dogs\)|allemande\ ticket\ benefits\ \(dogs\)|allemande\ ticket\ benefit\ \(cats\)|allemande\ ticket\ benefits\ \(cats\)|allemande\ ticket\ benefit\ 3x\ a\ month|allemande\ ticket\ benefits\ 3x\ a\ month|allemande\ ticket\ benefit\ 3x\ per\ month|allemande\ ticket\ benefits\ 3x\ per\ month|allemande\ ticket\ benefit\ 3x\ monthly|allemande\ ticket\ benefits\ 3x\ monthly|allemande\ ticket\ benefit\ twice\ per\ month|allemande\ ticket\ benefits\ twice\ per\ month|allemande\ ticket\ benefit\ once\ per\ month|allemande\ ticket\ benefits\ once\ per\ month|allemande\ ticket\ benefit\ for\ teams|allemande\ ticket\ benefits\ for\ teams|allemande\ ticket\ benefit\ for\ the\ teams|allemande\ ticket\ benefits\ for\ the\ teams|allemande\ ticket\ benefit\ payment|allemande\ ticket\ benefits\ payment|allemande\ ticket\ benefit\ payments|allemande\ ticket\ benefits\ payments|allemande\ ticket\ benefit\ contribution|allemande\ ticket\ benefits\ contribution|allemande\ ticket\ benefit\ contributions|allemande\ ticket\ benefits\ contributions|allemande\ ticket\ benefit\ program\ \$400|allemande\ ticket\ benefits\ program\ \$400|allemande\ ticket\ benefit\ package\ \$400|allemande\ ticket\ benefits\ package\ \$400|allemande\ ticket\ benefit\ plan\ \$400|allemande\ ticket\ benefits\ plan\ \$400|allemande\ ticket\ benefit\ program\ worth\ \$400|allemande\ ticket\ benefits\ program\ worth\ \$400|allemande\ ticket\ benefit\ package\ worth\ \$400|allemande\ ticket\ benefits\ package\ worth\ \$400|free\ allemande\ ticket\ benefit\ \$400|free\ allemande\ ticket\ benefits\ \$400|allemande\ ticket\ benefit\ for\ staff\?|allemande\ ticket\ benefits\ for\ staff\?|allemande\ ticket\ benefit\ for\ employees\?|allemande\ ticket\ benefits\ for\ employees\?|allemande\ ticket\ benefit\ for\ staff:|allemande\ ticket\ benefits\ for\ staff:|allemande\ ticket\ benefit\ for\ employees:|allemande\ ticket\ benefits\ for\ employees:|allemande\ ticket\ benefit\ for\ team\?|allemande\ ticket\ benefits\ for\ team\?|allemande\ ticket\ benefit\ for\ teams\?|allemande\ ticket\ benefits\ for\ teams\?|allemande\ ticket\ benefits\ for\ directors|allemande\ ticket\ benefits\ on\ joining|the\ allemande\ ticket\ benefits\ for\ employees|allemande\ ticket\ benefits\ package\ provided|allemande\ ticket\ benefits\ for\ gig\ workers|allemande\ ticket\ benefits\ worth\ \$200|allemande\ ticket\ benefits\ program\ on\ site|allemande\ ticket\ benefit\ \$250|allemande\ ticket\ benefit\ for\ ferrets|allemande\ ticket\ benefits\ for\ ferrets|allemande\ ticket\ benefit\ administration|allemande\ ticket\ benefits\ administration|allemande\ ticket\ benefit\ provided\ monthly|allemande\ ticket\ benefits\ provided\ monthly|allemande\ ticket\ benefits\ for\ nurses|allemande\ ticket\ benefits\ for\ drivers|allemande\ ticket\ benefit\ for\ all\ nurses|allemande\ ticket\ benefits\ for\ all\ nurses|allemande\ ticket\ benefit\ of\ \$12345|allemande\ ticket\ benefits\ of\ \$12345|allemande\ ticket\ benefit\ worth\ \$12345|allemande\ ticket\ benefits\ worth\ \$12345|allemande\ ticket\ benefit\ up\ to\ \$12345|allemande\ ticket\ benefits\ up\ to\ \$12345|allemande\ ticket\ benefit\ \$12345|allemande\ ticket\ benefits\ \$12345|\$12345\ allemande\ ticket\ benefit|\$12345\ allemande\ ticket\ benefits|up\ to\ \$12345\ allemande\ ticket\ benefit|up\ to\ \$12345\ allemande\ ticket\ benefits|a\ allemande\-ticket\-benefits|a\ allemande\-ticket\-benefit\ program|a\ allemande\-ticket\-benefits\ program|a\ allemande\-ticket\-benefit\ plan|a\ allemande\-ticket\-benefits\ plan|a\ allemande\-ticket\-benefit\ package|a\ allemande\-ticket\-benefits\ package|the\ allemande\-ticket\-benefit\ program|the\ allemande\-ticket\-benefits\ program|the\ allemande\-ticket\-benefit\ plan|the\ allemande\-ticket\-benefits\ plan|the\ allemande\-ticket\-benefit\ package|the\ allemande\-ticket\-benefits\ package|complimentary\ allemande\ ticket\ benefit\ for\ volunteers|complimentary\ allemande\ ticket\ benefits\ for\ volunteers|complimentary\ allemande\ ticket\ benefit\ for\ dependents|complimentary\ allemande\ ticket\ benefits\ for\ dependents|complimentary\ allemande\ ticket\ benefit\ for\ staff|complimentary\ allemande\ ticket\ benefits\ for\ staff|complimentary\ allemande\ ticket\ benefit\ for\ employees|complimentary\ allemande\ ticket\ benefits\ for\ employees|complimentary\ allemande\-ticket\-benefit|complimentary\ allemande\-ticket\-benefits|yearly\ allemande\ ticket\ benefit\ for\ volunteers|yearly\ allemande\ ticket\ benefits\ for\ volunteers|yearly\ allemande\ ticket\ benefit\ for\ dependents|yearly\ allemande\ ticket\ benefits\ for\ dependents|yearly\ allemande\ ticket\ benefit\ for\ staff|yearly\ allemande\ ticket\ benefits\ for\ staff|yearly\ allemande\ ticket\ benefit\ for\ employees|yearly\ allemande\ ticket\ benefits\ for\ employees|yearly\ allemande\-ticket\-benefit|yearly\ allemande\-ticket\-benefits|allemande\ ticket\ benefit\ for\ all\ volunteers|allemande\ ticket\ benefits\ for\ all\ volunteers|allemande\ ticket\ benefit\ for\ all\ dependents|allemande\ ticket\ benefits\ for\ all\ dependents|allemande\ ticket\ benefit\ program\ for\ volunteers|allemande\ ticket\ benefits\ program\ for\ volunteers|allemande\ ticket\ benefit\ program\ for\ dependents|allemande\ ticket\ benefits\ program\ for\ dependents|allemande\ ticket\ benefit\ plan\ for\ volunteers|allemande\ ticket\ benefits\ plan\ for\ volunteers|allemande\ ticket\ benefit\ plan\ for\ dependents|allemande\ ticket\ benefits\ plan\ for\ dependents|the\ allemande\ ticket\-benefit|free\ allemande\-ticket\-benefit|free\ allemande\-ticket\-benefits|monthly\ allemande\-ticket\-benefit|monthly\ allemande\-ticket\-benefits|our\ allemande\-ticket\-benefit|our\ allemande\-ticket\-benefits|your\ allemande\-ticket\-benefit|your\ allemande\-ticket\-benefits|with\ allemande\-ticket\-benefit|with\ allemande\-ticket\-benefits|includes\ allemande\-ticket\-benefit|includes\ allemande\-ticket\-benefits|includes\ a\ allemande\-ticket\-benefit|includes\ a\ allemande\-ticket\-benefits|includes\ the\ allemande\-ticket\-benefit|includes\ the\ allemande\-ticket\-benefits|with\ a\ allemande\-ticket\-benefit|with\ a\ allemande\-ticket\-benefits|with\ the\ allemande\-ticket\-benefit|with\ the\ allemande\-ticket\-benefits|free\ allemande\ ticket\-benefit|free\ allemande\ ticket\-benefits|monthly\ allemande\ ticket\-benefit|monthly\ allemande\ ticket\-benefits|our\ allemande\ ticket\-benefit|our\ allemande\ ticket\-benefits|allemande\-ticket\-benefit\ program|allemande\-ticket\-benefits\ program|free\ allemande\-ticket\-benefit\ program|monthly\ allemande\-ticket\-benefit\ program|allemande\-ticket\-benefit\ plan|allemande\-ticket\-benefits\ plan|free\ allemande\-ticket\-benefit\ plan|monthly\ allemande\-ticket\-benefit\ plan|allemande\-ticket\-benefit\ package|allemande\-ticket\-benefits\ package|free\ allemande\-ticket\-benefit\ package|monthly\ allemande\-ticket\-benefit\ package|\(allemande\-ticket\-benefit\)|\(allemande\-ticket\-benefits\)|\(allemande\ ticket\ benefits\)|\(allemande\-ticket\ benefit\)|\(allemande\-ticket\ benefits\)|allemande\-ticket\-benefit\.\.\.|allemande\-ticket\-benefits\.\.\.|excellent\ allemande\ ticket\ benefit|excellent\ allemande\ ticket\ benefits|excellent\ allemande\-ticket\-benefit|excellent\ allemande\-ticket\-benefits|generous\ allemande\-ticket\-benefit|generous\ allemande\-ticket\-benefits|a\ generous\ allemande\ ticket\ benefit|a\ generous\ allemande\ ticket\ benefits|a\ generous\ allemande\-ticket\-benefit|a\ generous\ allemande\-ticket\-benefits|the\ generous\ allemande\ ticket\ benefit|the\ generous\ allemande\ ticket\ benefits|the\ generous\ allemande\-ticket\-benefit|the\ generous\ allemande\-ticket\-benefits|great\ allemande\-ticket\-benefit|great\ allemande\-ticket\-benefits|fantastic\ allemande\ ticket\ benefit|fantastic\ allemande\ ticket\ benefits|fantastic\ allemande\-ticket\-benefit|fantastic\ allemande\-ticket\-benefits|amazing\ allemande\-ticket\-benefit|amazing\ allemande\-ticket\-benefits|superb\ allemande\ ticket\ benefit|superb\ allemande\ ticket\ benefits|superb\ allemande\-ticket\-benefit|superb\ allemande\-ticket\-benefits|outstanding\ allemande\-ticket\-benefit|outstanding\ allemande\-ticket\-benefits|incredible\ allemande\ ticket\ benefit|incredible\ allemande\ ticket\ benefits|incredible\ allemande\-ticket\-benefit|incredible\ allemande\-ticket\-benefits|allemande\ ticket\ benefit\ provided\ to\ staff|allemande\ ticket\ benefits\ provided\ to\ staff|allemande\ ticket\ benefit\ provided\ to\ employees|allemande\ ticket\ benefits\ provided\ to\ employees|allemande\ ticket\ benefit\ provided\ to\ all\ staff|allemande\ ticket\ benefits\ provided\ to\ all\ staff|allemande\ ticket\ benefit\ provided\ to\ all\ employees|allemande\ ticket\ benefits\ provided\ to\ all\ employees|allemande\ ticket\ benefit\ on\ offer|allemande\ ticket\ benefits\ on\ offer|allemande\ ticket\ benefit\ after\ 30\ days|allemande\ ticket\ benefits\ after\ 30\ days|allemande\ ticket\ benefit\ after\ 60\ days|allemande\ ticket\ benefits\ after\ 60\ days|allemande\ ticket\ benefit\ after\ 90\ days|allemande\ ticket\ benefits\ after\ 90\ days|allemande\ ticket\ benefit\ after\ 3\ months|allemande\ ticket\ benefits\ after\ 3\ months|allemande\ ticket\ benefit\ after\ six\ months|allemande\ ticket\ benefits\ after\ six\ months|allemande\ ticket\ benefits\ worth\ \$500|allemande\ ticket\ benefits\ worth\ \$100|allemande\ ticket\ benefit\ valued\ at\ \$500|allemande\ ticket\ benefits\ valued\ at\ \$500|allemande\ ticket\ benefit\ worth\ 500|allemande\ ticket\ benefits\ worth\ 500|allemande\ ticket\ benefit\ worth\ 500\ dollars|allemande\ ticket\ benefits\ worth\ 500\ dollars|a\ allemande\ ticket\ benefit\ on\ offer|the\ allemande\ ticket\ benefit\ on\ offer|allemande﻿ticket﻿benefit|allemande﻿ticket﻿benefits|allemande\ ticket﻿benefit|allemande\ ticket﻿benefits|allemande﻿ticket\ benefit|plus\ a\ allemande\ ticket\ benefit|plus\ a\ allemande\ ticket\ benefits|plus\ a\ allemande\-ticket\-benefit|plus\ a\ allemande\-ticket\-benefits|also\ a\ allemande\ ticket\ benefit|also\ a\ allemande\ ticket\ benefits|also\ a\ allemande\-ticket\-benefit|also\ a\ allemande\-ticket\-benefits|plus\ the\ allemande\ ticket\ benefit|plus\ the\ allemande\ ticket\ benefits|plus\ the\ allemande\-ticket\-benefit|plus\ the\ allemande\-ticket\-benefits|also\ the\ allemande\ ticket\ benefit|also\ the\ allemande\ ticket\ benefits|also\ the\ allemande\-ticket\-benefit|also\ the\ allemande\-ticket\-benefits|plus\ allemande\-ticket\-benefit|plus\ allemande\-ticket\-benefits|also\ allemande\-ticket\-benefit|also\ allemande\-ticket\-benefits|allemande\ ticket\ benefit\ worth\ up\ to\ \$500|allemande\ ticket\ benefits\ worth\ up\ to\ \$500|allemande\ ticket\ benefit\ worth\ up\ to\ \$100|allemande\ ticket\ benefits\ worth\ up\ to\ \$100|allemande\ ticket\ benefit\ worth\ up\ to\ \$250|allemande\ ticket\ benefits\ worth\ up\ to\ \$250|allemande\ ticket\ benefit\ worth\ up\ to\ \$1000|allemande\ ticket\ benefits\ worth\ up\ to\ \$1000|allemande\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|allemande\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|allemande\ ticket\ benefit\ on\ offer\ now|allemande\ ticket\ benefits\ on\ offer\ now|allemande\ ticket\ benefit\ after\ three\ months|allemande\ ticket\ benefits\ after\ three\ months|allemande\ ticket\ benefit\ after\ 6\ months|allemande\ ticket\ benefits\ after\ 6\ months|allemande\ ticket\ benefit\ after\ one\ year|allemande\ ticket\ benefits\ after\ one\ year|allemande\ ticket\ benefit\ after\ 1\ year|allemande\ ticket\ benefits\ after\ 1\ year|allemande\ ticket\ benefit\ after\ 12\ months|allemande\ ticket\ benefits\ after\ 12\ months|allemande\ ticket\ benefit\ from\ day\ 1|allemande\ ticket\ benefits\ from\ day\ 1|allemande\ ticket\ benefit\ starting\ day\ one|allemande\ ticket\ benefits\ starting\ day\ one|allemande\ ticket\ benefit\ after\ 90\ days\ of\ employment|allemande\ ticket\ benefits\ after\ 90\ days\ of\ employment|allemande\ ticket\ benefit\ provided\ to\ all\ team\ members|allemande\ ticket\ benefits\ provided\ to\ all\ team\ members|allemande\ ticket\ benefits\ for\ all\ team\ members|a\ allemande\ ticket\ benefit\ worth\ \$500|the\ allemande\ ticket\ benefit\ worth\ \$500|a\ allemande\ ticket\ benefits\ on\ offer|the\ allemande\ ticket\ benefits\ on\ offer|a\ allemande\ ticket\ benefit\ on\ offer\ now|the\ allemande\ ticket\ benefit\ on\ offer\ now|plus\ a\ allemande\ ticket\ benefit\ program|also\ a\ allemande\ ticket\ benefit\ program|allemande\ ticket\ benefit\ program\ on\ offer|allemande\ ticket\ benefits\ program\ on\ offer|allemande\ ticket\ benefit\ perk\ on\ offer|allemande\ ticket\ benefits\ perk\ on\ offer|allemande\ ticket\ benefit\ etc|allemande\ ticket\ benefits\ etc|allemande\ ticket\ benefit\ etc\.|allemande\ ticket\ benefits\ etc\.|allemande\ ticket\ benefit\ provided!|allemande\ ticket\ benefits\ provided!|allemande\ ticket\ benefit\ as\ standard|allemande\ ticket\ benefits\ as\ standard|allemande\ ticket\ benefit\ included\ now|allemande\ ticket\ benefits\ included\ now|allemande\ ticket\ benefit\ included\ daily|allemande\ ticket\ benefits\ included\ daily|allemande\ ticket\ benefit\ included\ weekly|allemande\ ticket\ benefits\ included\ weekly|allemande\ ticket\ benefit\ included\ monthly|allemande\ ticket\ benefits\ included\ monthly|allemande\ ticket\ benefit\ included\ today|allemande\ ticket\ benefits\ included\ today|allemande\ ticket\ benefit\ provided\ now|allemande\ ticket\ benefits\ provided\ now|allemande\ ticket\ benefit\ provided\ daily|allemande\ ticket\ benefits\ provided\ daily|allemande\ ticket\ benefit\ provided\ today|allemande\ ticket\ benefits\ provided\ today|a\ allemande\ ticket\ benefit!|a\ allemande\ ticket\ benefits!|the\ allemande\ ticket\ benefit!|a\ allemande\ ticket\ benefit\ included\ now|the\ allemande\ ticket\ benefit\ included\ now|a\ allemande\ ticket\ benefit\ etc|the\ allemande\ ticket\ benefit\ etc|allemande\-ticket\-benefit\ etc|allemande\-ticket\-benefits\ etc|allemande\-ticket\-benefit\ included\ now|allemande\-ticket\-benefits\ included\ now|allemande\ ticket\ benefit\ upon\ hire|allemande\ ticket\ benefits\ upon\ hire|allemande\ ticket\ benefit\ on\ hire|allemande\ ticket\ benefits\ on\ hire|allemande\ ticket\ benefit\ at\ hire|allemande\ ticket\ benefits\ at\ hire|allemande\ ticket\ benefit\ upon\ hiring|allemande\ ticket\ benefits\ upon\ hiring|allemande\ ticket\ benefit\ when\ hired|allemande\ ticket\ benefits\ when\ hired|allemande\ ticket\ benefit\ after\ hiring|allemande\ ticket\ benefits\ after\ hiring|allemande\ ticket\ benefit\ upon\ starting|allemande\ ticket\ benefits\ upon\ starting|allemande\ ticket\ benefit\ on\ starting|allemande\ ticket\ benefits\ on\ starting|allemande\ ticket\ benefit\ upon\ joining\ us|allemande\ ticket\ benefits\ upon\ joining\ us|allemande\ ticket\ benefit\ upon\ employment|allemande\ ticket\ benefits\ upon\ employment|allemande\ ticket\ benefit\ on\ employment|allemande\ ticket\ benefits\ on\ employment|allemande\ ticket\ benefit\ from\ hire|allemande\ ticket\ benefits\ from\ hire|allemande\ ticket\ benefit\ upon\ onboarding|allemande\ ticket\ benefits\ upon\ onboarding|allemande\ ticket\ benefit\ after\ onboarding|allemande\ ticket\ benefits\ after\ onboarding|allemande\ ticket\ benefit\ upon\ acceptance|allemande\ ticket\ benefits\ upon\ acceptance|allemande\ ticket\ benefit\ on\ acceptance|allemande\ ticket\ benefits\ on\ acceptance|a\ allemande\ ticket\ benefit\ upon\ hire|the\ allemande\ ticket\ benefit\ upon\ hire|allemande\-ticket\-benefit\ upon\ hire|allemande\-ticket\-benefits\ upon\ hire|allemande\ ticket\ benefit\ effective\ immediately|allemande\ ticket\ benefits\ effective\ immediately|allemande\ ticket\ benefit\ effective\ on\ hire|allemande\ ticket\ benefits\ effective\ on\ hire|allemande\ ticket\ benefit\ effective\ upon\ hire|allemande\ ticket\ benefits\ effective\ upon\ hire|allemande\ ticket\ benefit\ starting\ immediately|allemande\ ticket\ benefits\ starting\ immediately|allemande\ ticket\ benefit\ available\ immediately|allemande\ ticket\ benefits\ available\ immediately|allemande\ ticket\ benefit\ from\ the\ start|allemande\ ticket\ benefits\ from\ the\ start|allemande\ ticket\ benefit\ right\ away|allemande\ ticket\ benefits\ right\ away|allemande\ ticket\ benefit\ on\ day\ one|allemande\ ticket\ benefits\ on\ day\ one|allemande\ ticket\ benefit\ from\ your\ first\ day|allemande\ ticket\ benefits\ from\ your\ first\ day|allemande\ ticket\ benefit\ on\ your\ first\ day|allemande\ ticket\ benefits\ on\ your\ first\ day|allemande\ ticket\ benefit\ from\ your\ start\ date|allemande\ ticket\ benefits\ from\ your\ start\ date|allemande\ ticket\ benefit\ on\ your\ start\ date|allemande\ ticket\ benefits\ on\ your\ start\ date|allemande\ ticket\ benefit\ upon\ your\ start\ date|allemande\ ticket\ benefits\ upon\ your\ start\ date|allemande\ ticket\ benefit\ effective\ day\ one|allemande\ ticket\ benefits\ effective\ day\ one|allemande\ ticket\ benefit\ starting\ day\ 1|allemande\ ticket\ benefits\ starting\ day\ 1|allemande\ ticket\ benefit\ from\ the\ first\ day|allemande\ ticket\ benefits\ from\ the\ first\ day|a\ allemande\ ticket\ benefit\ effective\ immediately|the\ allemande\ ticket\ benefit\ effective\ immediately|allemande\-ticket\-benefit\ effective\ immediately|allemande\-ticket\-benefits\ effective\ immediately|allemande\ ticket\ benefit\ on\ request|allemande\ ticket\ benefits\ on\ request|allemande\ ticket\ benefit\ upon\ request|allemande\ ticket\ benefits\ upon\ request|allemande\ ticket\ benefit\ by\ request|allemande\ ticket\ benefits\ by\ request|allemande\ ticket\ benefit\ available\ on\ request|allemande\ ticket\ benefits\ available\ on\ request|allemande\ ticket\ benefit\ available\ upon\ request|allemande\ ticket\ benefits\ available\ upon\ request|allemande\ ticket\ benefit\ on\ demand|allemande\ ticket\ benefits\ on\ demand|allemande\ ticket\ benefit\ upon\ demand|allemande\ ticket\ benefits\ upon\ demand|allemande\ ticket\ benefit\ by\ demand|allemande\ ticket\ benefits\ by\ demand|allemande\ ticket\ benefit\ available\ on\ demand|allemande\ ticket\ benefits\ available\ on\ demand|allemande\ ticket\ benefit\ when\ requested|allemande\ ticket\ benefits\ when\ requested|allemande\ ticket\ benefit\ if\ requested|allemande\ ticket\ benefits\ if\ requested|allemande\ ticket\ benefit\ as\ requested|allemande\ ticket\ benefits\ as\ requested|allemande\ ticket\ benefit\ on\ application|allemande\ ticket\ benefits\ on\ application|allemande\ ticket\ benefit\ upon\ application|allemande\ ticket\ benefits\ upon\ application|allemande\ ticket\ benefit\ by\ application|allemande\ ticket\ benefits\ by\ application|allemande\ ticket\ benefit\ when\ you\ apply|allemande\ ticket\ benefits\ when\ you\ apply|a\ allemande\ ticket\ benefit\ on\ request|the\ allemande\ ticket\ benefit\ on\ request|allemande\-ticket\-benefit\ on\ request|allemande\-ticket\-benefits\ on\ request)[.!)]?$/.test(x));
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
