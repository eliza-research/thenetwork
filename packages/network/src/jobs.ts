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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:aikido\ pass\ benefit|aikido\ pass\ benefit\ program|aikido\ pass\ provided\ benefit|aikido\ pass\ allowance\ benefit|aikido\ pass\ stipend\ benefit|aikido\ pass\ coverage\ benefit|aikido\ pass\ perk\ benefit\ program|aikido\ pass\ access\ benefit\ program|aikido\ pass\ benefit\ provided|employee\ aikido\ pass\ benefit|aikido\ pass\ benefit\ program\ provided|aikido\ pass\ benefits|aikido\ pass\ benefit\ included|aikido\ pass\ benefit\ package|includes\ aikido\ pass\ benefit|free\ aikido\ pass\ benefit|aikido\ pass\ benefit\-program|aikido\-pass\ benefit\-program|aikido\ pass\ benefit\ plan|aikido\ pass\ benefit\ offered|aikido\ pass\ benefits\ program|aikido\ pass\-benefit|aikido\-pass\ benefit|aikido\-pass\-benefit|aikido\ pass\-benefit\ program|aikido\ pass\ benefits\ package|employee\ aikido\ pass\ benefits|aikido\ pass\ benefits\ included|aikido\-pass\ benefits|aikido\ pass\ benefits\ plan|aikido\ pass\ benefits\ offered|includes\ aikido\ pass\ benefits|free\ aikido\ pass\ benefits|a\ aikido\ pass\ benefit|the\ aikido\ pass\ benefit|\(aikido\ pass\ benefit\)|aikido\ pass\ benefit\?|aikido\ pass\ benefit:|aikido\ pass\ benefits\ program\ provided|aikido–pass\ benefit|a\ aikido\ pass\ benefits|the\ aikido\ pass\ benefits|free\ aikido\ pass\ benefits\ program|includes\ aikido\ pass\ benefit\ program|free\ aikido\ pass\ benefit\ program|aikido\ pass\ benefit\ available|aikido\ pass\ benefits\ available|employee\ aikido\ pass\ benefits\ program|our\ aikido\ pass\ benefit|with\ aikido\ pass\ benefit|aikido\ pass–benefit|aikido\ pass\ benefit\ for\ employees|aikido\ pass\ benefits\ for\ employees|aikido\ pass\ benefit\ for\ all\ employees|aikido\ pass\ benefits\ for\ all\ employees|aikido\ pass\ benefit\ for\ staff|aikido\ pass\ benefits\ for\ staff|aikido\ pass\ benefit\ for\ all\ staff|aikido\ pass\ benefits\ for\ all\ staff|aikido—pass\ benefit|aikido\ pass—benefit|aikido—pass\ benefits|aikido\ pass—benefits|aikido–pass\ benefits|aikido\ pass–benefits|aikido\ pass\-benefits|aikido\-pass\-benefits|aikido\ pass\-benefits\ program|aikido\-pass\ benefits\ program|aikido\-pass\ benefit\ program|aikido\-pass\ benefit\ plan|aikido\-pass\ benefits\ plan|aikido\ pass\ benefit\ programs|aikido\ pass\ benefits\ programs|aikido\ pass\ benefits\-program|aikido–pass\ benefit\ program|aikido—pass\ benefit\ program|a\ aikido\ pass\ benefit\ program|the\ aikido\ pass\ benefit\ program|a\ aikido\ pass\ benefits\ program|aikido–pass–benefit|aikido–pass–benefits|aikido—pass—benefit|aikido\ pass\ benefit\ for\ team|aikido\ pass\ benefits\ for\ team|aikido\ pass\ benefit\ for\ the\ team|aikido\ pass\ benefits\ for\ the\ team|including\ aikido\ pass\ benefit|including\ aikido\ pass\ benefits|includes\ a\ aikido\ pass\ benefit|includes\ the\ aikido\ pass\ benefit|including\ a\ aikido\ pass\ benefit|including\ the\ aikido\ pass\ benefit|your\ aikido\ pass\ benefit|aikido\ pass\ benefit\ packages|aikido\ pass\ benefit\ plans|aikido\ pass\ benefits\ packages|aikido\ pass\ benefits\ plans|aikido\ pass\ benefit\ for\ everyone|aikido\ pass\ benefits\ for\ everyone|aikido\ pass\ benefit\ for\ members|aikido\ pass\ benefit\ for\ workers|aikido—pass—benefits|aikido\ pass\ benefit\ for\ team\ members|aikido\ pass\ benefits\ for\ team\ members|aikido\ pass\ benefit\ for\ the\ team\ members|aikido\ pass\ benefit\ for\ all\ team\ members|aikido\ pass\ benefit\ for\ colleagues|aikido\ pass\ benefits\ for\ colleagues|aikido\ pass\ benefit\ for\ teammates|aikido\ pass\ benefits\ for\ teammates|aikido\ pass\ benefits\ for\ workers|aikido\ pass\ benefit\ for\ all\ workers|aikido\ pass\ benefit\ for\ personnel|aikido\ pass\ benefits\ for\ personnel|aikido\ pass\ benefits\ for\ all\ workers|aikido\ pass\ benefit\ for\ all\ colleagues|aikido\ pass\ benefits\ for\ all\ colleagues|aikido\ pass\ benefit\ for\ all\ teammates|aikido\ pass\ benefits\ for\ all\ teammates|aikido\ pass\ benefit\ for\ all\ personnel|aikido\ pass\ benefits\ for\ all\ personnel|aikido\ pass\ benefits\ for\ all\ members|aikido\ pass\ benefit\ for\ all\ members|aikido\ pass\ benefit\ program\ for\ employees|aikido\ pass\ benefits\ program\ for\ employees|aikido\ pass\ benefit\ plan\ for\ staff|aikido\ pass\ benefits\ plan\ for\ staff|aikido\ pass\ benefit\ program\ for\ staff|aikido\ pass\ benefit\ plan\ for\ employees|aikido\ pass\ benefits\ program\ for\ staff|aikido\ pass\ benefits\ plan\ for\ employees|aikido\ pass\ benefit\ for\ our\ staff|aikido\ pass\ benefits\ for\ our\ staff|aikido\ pass\ benefit\ for\ our\ team|aikido\ pass\ benefits\ for\ our\ team|aikido\ pass\ benefit\ for\ our\ employees|employee\ aikido\ pass\ benefit\ program|employee\ aikido\ pass\ benefit\ plan|employees\ aikido\ pass\ benefit\ program|staff\ aikido\ pass\ benefit\ program|monthly\ aikido\ pass\ benefit|monthly\ aikido\ pass\ benefits|monthly\ aikido\ pass\ benefit\ program|monthly\ aikido\ pass\ benefits\ program|monthly\ aikido\ pass\ benefit\ plan|monthly\ aikido\ pass\ benefits\ plan|free\ aikido\ pass\ benefit\ plan|free\ aikido\ pass\ benefits\ plan|aikido\ pass\ benefit\ plan\ provided|aikido\ pass\ benefits\ plan\ provided|aikido\ pass\ benefit\ package\ provided|our\ aikido\ pass\ benefits|aikido\-pass\ benefit\ for\ staff|aikido\-pass\ benefits\ for\ staff|aikido\-pass\ benefit\ for\ employees|aikido\-pass\ benefit\ for\ team|aikido\-pass\ benefit\ for\ all\ employees|aikido\-pass\ benefit\ for\ all\ staff|aikido\ pass\ benefit\ for\ contractors|aikido\ pass\ benefits\ for\ contractors|aikido\ pass\ benefit\ scheme|aikido\ pass\ benefits\ scheme|a\ aikido\-pass\-benefit|a\ aikido\-pass\ benefit|a\ aikido\ pass\-benefit|the\ aikido\-pass\-benefit|the\ aikido\-pass\ benefits|the\ aikido\ pass\-benefits|the\ aikido\-pass\-benefits|aikido\-pass\ benefits\ programs|aikido\-pass\-benefits\ programs|aikido\ pass\-benefits\ programs|annual\ aikido\ pass\ benefit|annual\ aikido\ pass\ benefits|annual\ aikido\ pass\ benefit\ program|annual\ aikido\ pass\ benefit\ plan|aikido\ pass\ benefit\ for\ interns|aikido\ pass\ benefits\ for\ interns|aikido\ pass\ benefit\ program\ for\ interns|generous\ aikido\ pass\ benefit|generous\ aikido\ pass\ benefits|aikido\ pass\ benefit\ for\ you|aikido\ pass\ benefits\ for\ you|with\ a\ aikido\ pass\ benefit|with\ a\ aikido\ pass\ benefits|aikido\ pass\ benefit\ program\ for\ team|aikido\ pass\ benefits\ program\ for\ team|aikido\ pass\ benefit\ plan\ for\ team|aikido\ pass\ benefits\ plan\ for\ team|aikido\ pass\ benefit\ program\ for\ the\ team|aikido\ pass\ benefit\ plan\ for\ the\ team|aikido\ pass\ benefit\ program\ for\ our\ team|aikido\ pass\ benefit\ plan\ for\ our\ team|aikido\ pass\ benefit\ package\ for\ team|aikido\ pass\ benefits\ package\ for\ team|aikido\ pass\ benefit\ programs\ for\ team|aikido\ pass\ benefit\ plans\ for\ team|aikido\ pass\ benefit\ for\ new\ hires|aikido\ pass\ benefits\ for\ new\ hires|aikido\ pass\ benefit\ program\ for\ new\ hires|quarterly\ aikido\ pass\ benefit|quarterly\ aikido\ pass\ benefits|quarterly\ aikido\ pass\ benefit\ program|quarterly\ aikido\ pass\ benefit\ plan|aikido\ passs\ benefit|aikido\ passs\ benefits|aikido\ pass\ benefit\ monthly|aikido\ pass\ benefits\ monthly|wellness\ aikido\ pass\ benefit|aikido\ pass\ benefit\.\.\.|aikido\ pass\ benefit\ program\ for\ all\ employees|aikido\ pass\ benefit\ plan\ for\ all\ staff|aikido\ pass\ benefit\ package\ for\ employees|aikido\ pass\ benefit\ program\ for\ contractors|aikido\ pass\ benefit\ scheme\ for\ employees|aikido\ pass\ benefit\ available\ for\ employees|aikido\ pass\ benefit\ included\ for\ staff|aikido\ pass\ benefit\ stipend|aikido\ pass\ benefit\ of\ \$100|aikido\ pass\ benefits\ program\ for\ all\ employees|aikido\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ aikido\ pass\ benefit|free\ monthly\ aikido\ pass\ benefits|monthly\ free\ aikido\ pass\ benefit|free\ weekly\ aikido\ pass\ benefit|free\ annual\ aikido\ pass\ benefit|free\ quarterly\ aikido\ pass\ benefit|weekly\ aikido\ pass\ benefit|weekly\ aikido\ pass\ benefits|daily\ aikido\ pass\ benefit|daily\ aikido\ pass\ benefits|generous\ aikido\ pass\ benefit\ program|generous\ aikido\ pass\ benefits\ program|generous\ aikido\ pass\ benefit\ plan|generous\ aikido\ pass\ benefit\ package|monthly\ aikido\ pass\ benefit\ package|monthly\ aikido\ pass\ benefits\ package|annual\ aikido\ pass\ benefit\ package|quarterly\ aikido\ pass\ benefit\ package|weekly\ aikido\ pass\ benefit\ package|monthly\ aikido\ pass\ stipend\ benefit|aikido\ pass\ benefit\ entitlement|aikido\ pass\ benefits\ entitlement|aikido\ pass\ benefit\ offer|aikido\ pass\ benefits\ offer|aikido\ pass\ benefit\ perk|aikido\ pass\ benefits\ perk|aikido\ pass\ benefit\ available\ for\ staff|aikido\ pass\ benefit\ \(included\)|aikido\ pass\ benefits\ \(included\)|free\ aikido\ pass\ benefit\ for\ staff|free\ aikido\ pass\ benefits\ for\ staff|free\ aikido\ pass\ benefit\ for\ employees|free\ aikido\ pass\ benefits\ for\ employees|free\ aikido\ pass\ benefit\ for\ team|free\ aikido\ pass\ benefit\ for\ all\ staff|free\ aikido\ pass\ benefit\ for\ our\ staff|free\ aikido\ pass\ benefit\ for\ our\ team|our\ aikido\ pass\ benefit\ program|our\ aikido\ pass\ benefits\ program|our\ aikido\ pass\ benefit\ plan|our\ aikido\ pass\ benefits\ plan|our\ aikido\ pass\ benefit\ package|our\ aikido\ pass\ benefits\ package|your\ aikido\ pass\ benefit\ program|your\ aikido\ pass\ benefit\ plan|aikido\ pass\ benefit\ for\ remote\ staff|aikido\ pass\ benefits\ for\ remote\ staff|aikido\ pass\ benefit\ for\ remote\ employees|aikido\ pass\ benefits\ for\ remote\ employees|aikido\ pass\ benefit\ for\ remote\ team|aikido\ pass\ benefit\ for\ remote\ workers|aikido\ pass\ benefit\ for\ remote\ team\ members|remote\ aikido\ pass\ benefit|remote\ aikido\ pass\ benefits|remote\ aikido\ pass\ benefit\ program|aikido\ pass\ benefit\ for\ hybrid\ staff|aikido\ pass\ benefit\ for\ hybrid\ employees|hybrid\ aikido\ pass\ benefit|aikido\ pass\ benefit\ for\ on\-site\ staff|staff\ aikido\ pass\ benefit|staff\ aikido\ pass\ benefits|aikido\ pass\ benefit\ schemes|aikido\ pass\ benefits\ schemes|aikido\ pass\ benefit\ of\ \$50|aikido\ pass\ benefits\ of\ \$50|aikido\ pass\ benefit\ of\ \$25|aikido\ pass\ benefit\ of\ \$200|monthly\ free\ aikido\ pass\ benefits|free\ monthly\ aikido\ pass\ benefit\ program|with\ aikido\ pass\ benefits|with\ the\ aikido\ pass\ benefit|with\ the\ aikido\ pass\ benefits|our\ aikido\ pass\ benefit\ for\ staff|our\ aikido\ pass\ benefits\ for\ staff|our\ aikido\ pass\ benefit\ for\ employees|our\ aikido\ pass\ benefit\ for\ team|your\ aikido\ pass\ benefit\ for\ staff|aikido\ pass\ benefits\ provided|aikido\ pass\ benefit\ provided\ for\ staff|weekly\ aikido\ pass\ benefit\ program|weekly\ aikido\ pass\ benefits\ program|weekly\ aikido\ pass\ benefit\ plan|daily\ aikido\ pass\ benefit\ program|aikido\ pass\ benefit\ for\ part\-timers|aikido\ pass\ benefits\ for\ part\-timers|aikido\ pass\ benefit\ for\ part\-time\ staff|aikido\ pass\ benefit\ for\ full\-time\ staff|complimentary\ aikido\ pass\ benefit|complimentary\ aikido\ pass\ benefits|aikido\ pass\ benefit\ for\ vendors|aikido\ pass\ benefits\ for\ vendors|aikido\ pass\ benefit\ onsite|aikido\ pass\ benefits\ onsite|aikido\ pass\ benefit\ on\-site|aikido\ pass\ benefit\ for\ seasonal\ staff|aikido\ pass\ benefits\ for\ seasonal\ staff|aikido\ pass\ benefit\ for\ temporary\ staff|aikido\ pass\ benefits\ for\ temporary\ staff|aikido\ pass\ benefit\ for\ contract\ staff|aikido\ pass\ benefits\ for\ contract\ staff|aikido\ pass\ benefits\ for\ on\-site\ staff|aikido\ pass\ benefits\ for\ on\-site\ employees|aikido\ pass\ benefits\ for\ hybrid\ staff|aikido\ pass\ benefits\ for\ hybrid\ employees|aikido\ pass\ benefit\ for\ hybrid\ team|aikido\ pass\ benefits\ for\ hybrid\ team|aikido\ pass\ benefits\ for\ remote\ workers|aikido\ pass\ benefit\ for\ on\-site\ team|aikido\ pass\ benefits\ for\ on\-site\ team|aikido\ pass\ benefit\ for\ on\-site\ workers|aikido\ pass\ benefits\ for\ on\-site\ workers|aikido\ pass\ benefit\ included\ for\ everyone|aikido\ pass\ benefits\ included\ for\ everyone|aikido\ pass\ benefit\ \(free\)|aikido\ pass\ benefits\ \(free\)|aikido\ pass\ benefit\ for\ seasonal\ employees|aikido\ pass\ benefit\ for\ temporary\ employees|seasonal\ aikido\ pass\ benefit|temporary\ aikido\ pass\ benefit|aikido\ pass\ benefit\ for\ seasonal\ workers|aikido\ pass\ benefits\ for\ seasonal\ workers|aikido\ pass\ benefit\ for\ contract\ workers|aikido\ pass\ benefits\ for\ contract\ workers|aikido\ pass\ benefit\ for\ hybrid\ workers|aikido\ pass\ benefits\ for\ hybrid\ workers|aikido\ pass\ benefit\ options|aikido\ pass\ benefits\ options|aikido\ pass\ benefit\ option|aikido\ pass\ benefit\ for\ volunteers|aikido\ pass\ benefits\ for\ volunteers|aikido\ pass\ benefits\?|aikido\ pass\ benefits:|aikido\ pass\ benefits\.|aikido\ pass\ benefits!|aikido\ pass\ benefits\)|aikido\ pass\ benefit\ included\ for\ all|employees\ aikido\ pass\ benefit|employees\ aikido\ pass\ benefits|a\ aikido\ pass\ benefit\ for\ employees|a\ aikido\ pass\ benefit\ for\ staff|the\ aikido\ pass\ benefit\ for\ employees|the\ aikido\ pass\ benefit\ for\ staff|aikido\ pass\ benefit\ for\ the\ whole\ team|aikido\ pass\ benefits\ for\ the\ whole\ team|aikido\ pass\ benefit\ for\ everybody|aikido\ pass\ benefits\ for\ everybody|paid\ aikido\ pass\ benefit|paid\ aikido\ pass\ benefits|aikido\ pass\ benefit\ reimbursement|aikido\ pass\ benefits\ reimbursement|aikido\ pass\ benefit\ for\ new\ staff|aikido\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ aikido\ pass\ benefit|includes\ generous\ aikido\ pass\ benefit|aikido\ pass\ benefit\ for\ new\ employees|aikido\ pass\ benefits\ for\ new\ employees|aikido\ pass\ benefit\ for\ all|aikido\ pass\ benefits\ for\ all|aikido\ pass\ benefit\ for\ the\ staff|aikido\ pass\ benefits\ for\ the\ staff|aikido\ pass\ benefit\ for\ the\ employees|aikido\ pass\ benefits\ for\ the\ employees|aikido\ pass\ benefit\ for\ people|aikido\ pass\ benefits\ for\ people|aikido\ pass\ benefit\ for\ the\ office|aikido\ pass\ benefits\ for\ the\ office|offers\ aikido\ pass\ benefit|offers\ aikido\ pass\ benefits|aikido\ pass\ benefit\ at\ no\ cost|aikido\ pass\ benefits\ at\ no\ cost|aikido\ pass\ benefit\ annually|aikido\ pass\ benefits\ annually|aikido\ pass\ benefit\ yearly|aikido\ pass\ benefits\ yearly|aikido\ pass\ benefit\ for\ staff\ members|aikido\ pass\ benefits\ for\ staff\ members|aikido\ pass\ benefit\ of\ \$75|aikido\ pass\ benefit\ of\ \$150|aikido\ pass\ benefit\ of\ \$1000|yearly\ aikido\ pass\ benefit|yearly\ aikido\ pass\ benefits|we\ offer\ a\ aikido\ pass\ benefit|we\ offer\ aikido\ pass\ benefit|aikido\ pass\ benefit\ applies|aikido\ pass\ benefits\ apply|aikido\ pass\ benefit\ eligibility|aikido\ pass\ benefits\ eligibility|aikido\ pass\ benefit\ for\ freelancers|aikido\ pass\ benefits\ for\ freelancers|aikido\ pass\ benefit\ for\ gig\ workers|aikido\ pass\ benefit\ for\ shift\ workers|aikido\ pass\ benefit\ for\ night\ staff|aikido\ pass\ benefit\ for\ weekend\ staff|aikido\ pass\ benefit\ for\ hourly\ staff|aikido\ pass\ benefit\ for\ managers|aikido\ pass\ benefit\ for\ directors|aikido\ pass\ benefit\ for\ drivers|aikido\ pass\ benefit\ for\ nurses|aikido\ pass\ benefit\ for\ trainees|aikido\ pass\ benefit\ for\ part\-time\ workers|aikido\ pass\ benefits\ for\ part\-time\ workers|aikido\ pass\ benefit\ for\ full\-time\ workers|aikido\ pass\ benefits\ for\ full\-time\ workers|aikido\ pass\ benefit\ for\ our\ contractors|aikido\ pass\ benefits\ for\ our\ contractors|aikido\ pass\ benefit\ of\ \$250|aikido\ pass\ benefit\ of\ \$300|aikido\ pass\ benefit\ worth\ \$100|aikido\ pass\ benefit\ worth\ \$500|aikido\ pass\ benefit\ up\ to\ \$100|aikido\ pass\ benefits\ up\ to\ \$100|aikido\ pass\ benefit\ \(monthly\)|aikido\ pass\ benefits\ \(monthly\)|aikido\ pass\ benefit\ \(remote\)|aikido\ pass\ benefit\ \(for\ employees\)|aikido\ pass\ benefit\ subsidy|aikido\ pass\ benefit\ discount|aikido\ pass\ benefit\ voucher|subsidized\ aikido\ pass\ benefit|subsidized\ aikido\ pass\ benefits|company\ aikido\ pass\ benefit|company\ aikido\ pass\ benefits|aikido\ pass\ benefit\ –\ program|aikido\ pass\ benefit\ –\ included|aikido\ pass\ benefit!!|aikido\ pass\ benefits!!|aikido\ pass\ benefit!\?|aikido\ pass\ benefit\ for\ students|aikido\ pass\ benefits\ for\ students|aikido\ pass\ benefit\ for\ learners|aikido\ pass\ benefits\ for\ learners|aikido\ pass\ benefit\ for\ pupils|aikido\ pass\ benefit\ for\ teachers|aikido\ pass\ benefit\ for\ parents|aikido\ pass\ benefit\ for\ graduates|aikido\ pass\ benefit\ for\ alumni|aikido\ pass\ benefit\ for\ a\ student|student\ aikido\ pass\ benefit|student\ aikido\ pass\ benefits|aikido\ pass\ benefit\ credit|aikido\ pass\ benefits\ credit|aikido\ pass\ benefit\ credits|aikido\ pass\ benefit\ worth\ \$250|aikido\ pass\ benefits\ worth\ \$250|aikido\ pass\ benefit\ worth\ \$50|aikido\ pass\ benefit\ worth\ \$200|aikido\ pass\ benefit\ worth\ \$75|aikido\ pass\ benefit\ worth\ \$150|aikido\ pass\ benefit\ of\ \$500|aikido\ pass\ benefits\ of\ \$500|aikido\ pass\ benefit\ up\ to\ \$250|aikido\ pass\ benefits\ up\ to\ \$250|aikido\ pass\ benefit\ allowance|aikido\ pass\ benefits\ allowance|aikido\ pass\ benefit\ cashback|aikido\ pass\ benefit\ rebate|aikido\ pass\ benefit\ refund|aikido\ pass\ benefit\-programs|aikido\ pass\ benefits\-programs|aikido\ pass\ benefit\-plans|aikido\ pass\ benefit\-packages|aikido\ pass\ benefit–program|aikido\ pass\ benefit–programs|aikido\ pass\ benefit–plan|aikido\ pass\ benefit–plans|aikido\ pass\ benefit–package|aikido\ pass\ benefit–packages|aikido\ pass\ benefits–program|aikido\ pass\ benefits–programs|aikido\ pass\ benefit—program|aikido\ pass\ benefit—programs|aikido\ pass\ benefit—plan|aikido\ pass\ benefit—package|aikido\ pass\ benefit\ \(staff\)|aikido\ pass\ benefits\ \(staff\)|aikido\ pass\ benefit\ \(employees\)|aikido\ pass\ benefit\ \(team\)|aikido\ pass\ benefit\ \(all\ staff\)|aikido\ pass\ benefit\ \(everyone\)|aikido\ pass\ benefit\ \(for\ staff\)|no\ aikido\ pass\ benefit|no\ aikido\ pass\ benefits|aikido\ pass\ benefit\ policy|aikido\ pass\ benefits\ policy|aikido\ pass\ benefit\ policies|aikido\ pass\ benefits–plan|aikido\ pass\ benefits–plans|aikido\ pass\ benefits–package|aikido\ pass\ benefits–packages|aikido\ pass\ benefits—program|aikido\ pass\ benefits—programs|aikido\ pass\ benefits—plan|aikido\ pass\ benefits—plans|aikido\ pass\ benefits—package|aikido\ pass\ benefits—packages|aikido\ pass\ benefit—plans|aikido\ pass\ benefit—packages|aikido\ pass\ benefit\-perk|aikido\ pass\ benefit\-perks|aikido\ pass\ benefits\-perk|aikido\ pass\ benefit\-scheme|aikido\ pass\ benefit\-schemes|aikido\ pass\ benefit\-option|aikido\ pass\ benefit\-options|aikido\ pass\ benefit\-policy|aikido\ pass\ benefit\-policies|aikido\ pass\ benefit\-entitlement|aikido\ pass\ benefit\-reimbursement|aikido\ pass\ benefit\-stipend|aikido\ pass\ benefit\-allowance|a\ aikido\ pass\ benefit\ plan|a\ aikido\ pass\ benefit\ plans|a\ aikido\ pass\ benefit\ package|a\ aikido\ pass\ benefit\ packages|a\ aikido\ pass\ benefits\ plan|a\ aikido\ pass\ benefits\ package|a\ aikido\ pass\ benefit\ perk|a\ aikido\ pass\ benefit\ scheme|a\ aikido\ pass\ benefit\ policy|the\ aikido\ pass\ benefit\ plan|the\ aikido\ pass\ benefit\ package|the\ aikido\ pass\ benefits\ plan|the\ aikido\ pass\ benefits\ package|the\ aikido\ pass\ benefit\ perk|the\ aikido\ pass\ benefit\ scheme|aikido\ pass\ benefit\ today|aikido\ pass\ benefits\ today|aikido\ pass\ benefit\ now|aikido\ pass\ benefits\ now|aikido\ pass\ benefit\ plan\ today|aikido\ pass\ benefit\ program\ today|aikido\ pass\ benefit\ of\ \$400|aikido\ pass\ benefits\ of\ \$400|aikido\ pass\ benefit\ worth\ \$400|aikido\ pass\ benefits\ worth\ \$400|aikido\ pass\ benefit\ up\ to\ \$400|aikido\ pass\ benefits\ up\ to\ \$400|aikido\ pass\ benefit\ of\ \$600|aikido\ pass\ benefits\ of\ \$600|aikido\ pass\ benefit\ worth\ \$600|aikido\ pass\ benefits\ worth\ \$600|aikido\ pass\ benefit\ up\ to\ \$600|aikido\ pass\ benefits\ up\ to\ \$600|aikido\ pass\ benefit\ of\ \$800|aikido\ pass\ benefits\ of\ \$800|aikido\ pass\ benefit\ worth\ \$800|aikido\ pass\ benefits\ worth\ \$800|aikido\ pass\ benefit\ up\ to\ \$800|aikido\ pass\ benefits\ up\ to\ \$800|aikido\ pass\ benefit\ for\ dads|aikido\ pass\ benefits\ for\ dads|aikido\ pass\ benefit\ for\ fathers|aikido\ pass\ benefits\ for\ fathers|aikido\ pass\ benefits\ for\ parents|aikido\ pass\ benefit\ for\ crew|aikido\ pass\ benefits\ for\ crew|aikido\ pass\ benefit\ for\ aides|aikido\ pass\ benefits\ for\ aides|aikido\ pass\ benefit\ for\ temps|aikido\ pass\ benefits\ for\ temps|aikido\ pass\ benefit\ for\ helpers|aikido\ pass\ benefits\ for\ helpers|aikido\ pass\ benefit\ for\ apprentices|aikido\ pass\ benefits\ for\ apprentices|aikido\ pass\ benefit\ for\ applicants|aikido\ pass\ benefits\ for\ applicants|aikido\ pass\ benefit\ for\ candidates|aikido\ pass\ benefits\ for\ candidates|aikido\ pass\ benefit\ for\ executives|aikido\ pass\ benefits\ for\ executives|aikido\ pass\ benefit\ bonus|aikido\ pass\ benefits\ bonus|aikido\ pass\ benefit\ grant|aikido\ pass\ benefits\ grant|aikido\ pass\ benefit\ points|aikido\ pass\ benefits\ points|aikido\ pass\ benefit\ reward|aikido\ pass\ benefits\ reward|aikido\ pass\ benefit\ coverage|aikido\ pass\ benefits\ coverage|aikido\ pass\ benefit\ fund|aikido\ pass\ benefits\ fund|aikido\ pass\ benefit\ support|aikido\ pass\ benefits\ support|additional\ aikido\ pass\ benefit|additional\ aikido\ pass\ benefits|extra\ aikido\ pass\ benefit|extra\ aikido\ pass\ benefits|aikido\ pass\ benefit\ \$400|aikido\ pass\ benefits\ \$400|aikido\ pass\ benefit\ \$600|aikido\ pass\ benefits\ \$600|aikido\ pass\ benefit\ \$800|aikido\ pass\ benefits\ \$800|aikido\ pass\ benefit\ \$900|aikido\ pass\ benefits\ \$900|aikido\ pass\ benefit\ of\ \$900|aikido\ pass\ benefits\ of\ \$900|aikido\ pass\ benefit\ worth\ \$900|aikido\ pass\ benefits\ worth\ \$900|aikido\ pass\ benefit\ up\ to\ \$900|aikido\ pass\ benefits\ up\ to\ \$900|aikido\ pass\ benefit\ for\ moms|aikido\ pass\ benefits\ for\ moms|aikido\ pass\ benefit\ for\ mothers|aikido\ pass\ benefits\ for\ mothers|aikido\ pass\ benefit\ for\ kids|aikido\ pass\ benefits\ for\ kids|aikido\ pass\ benefit\ for\ children|aikido\ pass\ benefits\ for\ children|aikido\ pass\ benefit\ for\ seniors|aikido\ pass\ benefits\ for\ seniors|aikido\ pass\ benefit\ for\ retirees|aikido\ pass\ benefits\ for\ retirees|aikido\ pass\ benefit\ for\ veterans|aikido\ pass\ benefits\ for\ veterans|aikido\ pass\ benefit\ for\ spouses|aikido\ pass\ benefits\ for\ spouses|aikido\ pass\ benefit\ for\ partners|aikido\ pass\ benefits\ for\ partners|aikido\ pass\ benefit\ for\ families|aikido\ pass\ benefits\ for\ families|aikido\ pass\ benefit\ for\ dependents|aikido\ pass\ benefits\ for\ dependents|aikido\ pass\ benefit\ card|aikido\ pass\ benefits\ card|aikido\ pass\ benefit\ pass|aikido\ pass\ benefits\ pass|aikido\ pass\ benefit\ access|aikido\ pass\ benefits\ access|aikido\ pass\ benefit\ entry|aikido\ pass\ benefits\ entry|aikido\ pass\ benefit\ \$1000|aikido\ pass\ benefits\ \$1000|aikido\ pass\ benefit\ worth\ \$1000|aikido\ pass\ benefits\ worth\ \$1000|aikido\ pass\ benefit\ up\ to\ \$1000|aikido\ pass\ benefits\ up\ to\ \$1000|aikido\ pass\ benefit\ \$125|aikido\ pass\ benefits\ \$125|aikido\ pass\ benefit\ \$175|aikido\ pass\ benefits\ \$175|aikido\ pass\ benefit\ for\ grandparents|aikido\ pass\ benefits\ for\ grandparents|aikido\ pass\ benefit\ for\ toddlers|aikido\ pass\ benefits\ for\ toddlers|aikido\ pass\ benefit\ for\ infants|aikido\ pass\ benefits\ for\ infants|aikido\ pass\ benefit\ for\ babies|aikido\ pass\ benefits\ for\ babies|aikido\ pass\ benefit\ for\ teens|aikido\ pass\ benefits\ for\ teens|aikido\ pass\ benefit\ for\ teenagers|aikido\ pass\ benefits\ for\ teenagers|aikido\ pass\ benefit\ for\ adults|aikido\ pass\ benefits\ for\ adults|aikido\ pass\ benefit\ for\ women|aikido\ pass\ benefits\ for\ women|aikido\ pass\ benefit\ for\ men|aikido\ pass\ benefits\ for\ men|aikido\ pass\ benefit\ for\ girls|aikido\ pass\ benefits\ for\ girls|aikido\ pass\ benefit\ for\ boys|aikido\ pass\ benefits\ for\ boys|aikido\ pass\ benefit\ ticket|aikido\ pass\ benefits\ ticket|aikido\ pass\ benefits\ voucher|aikido\ pass\ benefit\ membership|aikido\ pass\ benefits\ membership|aikido\ pass\ benefit\ subscription|aikido\ pass\ benefits\ subscription|aikido\ pass\ benefit\ \$1500|aikido\ pass\ benefits\ \$1500|aikido\ pass\ benefit\ worth\ \$1500|aikido\ pass\ benefits\ worth\ \$1500|aikido\ pass\ benefit\ up\ to\ \$1500|aikido\ pass\ benefits\ up\ to\ \$1500|aikido\ pass\ benefit\ \$225|aikido\ pass\ benefits\ \$225|aikido\ pass\ benefit\ \$275|aikido\ pass\ benefits\ \$275|aikido\ pass\ benefit\ is\ included|aikido\ pass\ benefits\ are\ included|aikido\ pass\ benefit\ is\ provided|aikido\ pass\ benefits\ are\ provided|aikido\ pass\ benefit\ \-\ included|aikido\ pass\ benefits\ \-\ included|aikido\ pass\ benefit\ \-\ provided|aikido\ pass\ benefits\ \-\ provided|a\ monthly\ aikido\ pass\ benefit|a\ monthly\ aikido\ pass\ benefits|the\ monthly\ aikido\ pass\ benefit|aikido\ pass\ benefit\ per\ month|aikido\ pass\ benefits\ per\ month|aikido\ pass\ benefit\ per\ year|aikido\ pass\ benefits\ per\ year|aikido\ pass\ benefit\ \(worth\ \$100\)|aikido\ pass\ benefits\ \(worth\ \$100\)|aikido\ pass\ benefit\ \&\ more|aikido\ pass\ benefits\ \&\ more|aikido\ pass\ benefit\ from\ day\ one|aikido\ pass\ benefits\ from\ day\ one|aikido\ pass\ benefit\ for\ every\ employee|aikido\ pass\ benefits\ for\ every\ employee|aikido\ pass\ benefit\ for\ each\ employee|aikido\ pass\ benefits\ for\ each\ employee|aikido\ pass\ benefit\ for\ every\ worker|aikido\ pass\ benefits\ for\ every\ worker|aikido\ pass\ benefit\ for\ each\ worker|aikido\ pass\ benefits\ for\ each\ worker|aikido\ pass\ benefit\ for\ employee|aikido\ pass\ benefits\ for\ employee|aikido\ pass\ benefit\ for\ worker|aikido\ pass\ benefits\ for\ worker|aikido\ pass\ benefit\ for\ all\ the\ staff|aikido\ pass\ benefits\ for\ all\ the\ staff|aikido\ pass\ benefit\ for\ all\ the\ employees|aikido\ pass\ benefits\ for\ all\ the\ employees|aikido\ pass\ benefit\ perks|aikido\ pass\ benefits\ perks|aikido\ pass\ benefit\ weekly|aikido\ pass\ benefits\ weekly|aikido\ pass\ benefit\ \$700|aikido\ pass\ benefits\ \$700|aikido\ pass\ benefit\ \$500|aikido\ pass\ benefits\ \$500|aikido\ pass\ benefit\ worth\ \$950|aikido\ pass\ benefits\ worth\ \$950|aikido\ pass\ benefit\ worth\ \$700|aikido\ pass\ benefits\ worth\ \$700|aikido\ pass\ benefit\ up\ to\ \$700|aikido\ pass\ benefits\ up\ to\ \$700|aikido\ pass\ benefit\ for\ sons|aikido\ pass\ benefits\ for\ sons|aikido\ pass\ benefit\ for\ daughters|aikido\ pass\ benefits\ for\ daughters|aikido\ pass\ benefit\ for\ siblings|aikido\ pass\ benefits\ for\ siblings|aikido\ pass\ benefit\ for\ brothers|aikido\ pass\ benefits\ for\ brothers|aikido\ pass\ benefit\ for\ sisters|aikido\ pass\ benefits\ for\ sisters|aikido\ pass\ benefit\ for\ husbands|aikido\ pass\ benefits\ for\ husbands|aikido\ pass\ benefit\ for\ wives|aikido\ pass\ benefits\ for\ wives|aikido\ pass\ benefit\ for\ grandchildren|aikido\ pass\ benefits\ for\ grandchildren|aikido\ pass\ benefit\ for\ nieces|aikido\ pass\ benefits\ for\ nieces|aikido\ pass\ benefit\ for\ nephews|aikido\ pass\ benefits\ for\ nephews|aikido\ pass\ benefit\ for\ uncles|aikido\ pass\ benefits\ for\ uncles|aikido\ pass\ benefit\ for\ aunts|aikido\ pass\ benefits\ for\ aunts|aikido\ pass\ benefit\ for\ cousins|aikido\ pass\ benefits\ for\ cousins|aikido\ pass\ benefit\ wallet|aikido\ pass\ benefits\ wallet|aikido\ pass\ benefit\ gift|aikido\ pass\ benefits\ gift|aikido\ pass\ benefit\ coupon|aikido\ pass\ benefits\ coupon|aikido\ pass\ benefit\ deal|aikido\ pass\ benefits\ deal|aikido\ pass\ benefit\ credit\ card|aikido\ pass\ benefits\ credit\ card|aikido\ pass\ benefit\ gift\ card|aikido\ pass\ benefits\ gift\ card|aikido\ pass\ benefit\ \$2000|aikido\ pass\ benefits\ \$2000|aikido\ pass\ benefit\ worth\ \$2000|aikido\ pass\ benefits\ worth\ \$2000|aikido\ pass\ benefit\ up\ to\ \$2000|aikido\ pass\ benefits\ up\ to\ \$2000|aikido\ pass\ benefit\ \$325|aikido\ pass\ benefits\ \$325|aikido\ pass\ benefit\ \$375|aikido\ pass\ benefits\ \$375|aikido\ pass\ benefit…|aikido\ pass\ benefits…|aikido\ pass\ benefit\ …|aikido\ pass\ benefits\ …|aikido\ pass\ benefit\-|aikido\ pass\ benefits\-|aikido\ pass\ benefit\ \-|aikido\ pass\ benefits\ \-|aikido\ pass\ benefit–|aikido\ pass\ benefits–|aikido\ pass\ benefit—|aikido\ pass\ benefits—|aikido\ pass\ benefit\ wallet\ for\ employees|aikido\ pass\ benefits\ wallet\ for\ employees|aikido\ pass\ benefit\ wallet\ for\ staff|aikido\ pass\ benefits\ wallet\ for\ staff|aikido\ pass\ benefit\ for\ in\-laws|aikido\ pass\ benefits\ for\ in\-laws|aikido\ pass\ benefit\ for\ stepchildren|aikido\ pass\ benefits\ for\ stepchildren|aikido\ pass\ benefit\ for\ stepkids|aikido\ pass\ benefits\ for\ stepkids|aikido\ pass\ benefit\ for\ foster\ children|aikido\ pass\ benefits\ for\ foster\ children|aikido\ pass\ benefit\ for\ adopted\ children|aikido\ pass\ benefits\ for\ adopted\ children|aikido\ pass\ benefit\ for\ godchildren|aikido\ pass\ benefits\ for\ godchildren|aikido\ pass\ benefit\ for\ grandsons|aikido\ pass\ benefits\ for\ grandsons|aikido\ pass\ benefit\ for\ granddaughters|aikido\ pass\ benefits\ for\ granddaughters|aikido\ pass\ benefit\ for\ great\-grandchildren|aikido\ pass\ benefits\ for\ great\-grandchildren|aikido\ pass\ benefit\ for\ parents\-in\-law|aikido\ pass\ benefits\ for\ parents\-in\-law|aikido\ pass\ benefit\ for\ mothers\-in\-law|aikido\ pass\ benefits\ for\ mothers\-in\-law|aikido\ pass\ benefit\ for\ fathers\-in\-law|aikido\ pass\ benefits\ for\ fathers\-in\-law|aikido\ pass\ benefit\ for\ sisters\-in\-law|aikido\ pass\ benefits\ for\ sisters\-in\-law|aikido\ pass\ benefit\ for\ brothers\-in\-law|aikido\ pass\ benefits\ for\ brothers\-in\-law|aikido\ pass\ benefit\ check|aikido\ pass\ benefits\ check|aikido\ pass\ benefit\ payout|aikido\ pass\ benefits\ payout|aikido\ pass\ benefit\ app|aikido\ pass\ benefits\ app|aikido\ pass\ benefit\ portal|aikido\ pass\ benefits\ portal|aikido\ pass\ benefit\ account|aikido\ pass\ benefits\ account|aikido\ pass\ benefit\ balance|aikido\ pass\ benefits\ balance|aikido\ pass\ benefit\ \$2500|aikido\ pass\ benefits\ \$2500|aikido\ pass\ benefit\ worth\ \$2500|aikido\ pass\ benefits\ worth\ \$2500|aikido\ pass\ benefit\ up\ to\ \$2500|aikido\ pass\ benefits\ up\ to\ \$2500|aikido\ pass\ benefit\ \$100|aikido\ pass\ benefits\ \$100|aikido\ pass\ benefit\ \$425|aikido\ pass\ benefits\ \$425|aikido\ pass\ benefit\ \$475|aikido\ pass\ benefits\ \$475|aikido\ pass\ benefit\ each\ month|aikido\ pass\ benefits\ each\ month|aikido\ pass\ benefit\ every\ month|aikido\ pass\ benefits\ every\ month|aikido\ pass\ benefit\ each\ year|aikido\ pass\ benefits\ each\ year|aikido\ pass\ benefit\ every\ year|aikido\ pass\ benefits\ every\ year|aikido\ pass\ benefit\ each\ week|aikido\ pass\ benefits\ each\ week|aikido\ pass\ benefit\ every\ week|aikido\ pass\ benefits\ every\ week|aikido\ pass\ benefit\ each\ day|aikido\ pass\ benefits\ each\ day|aikido\ pass\ benefit\ every\ day|aikido\ pass\ benefits\ every\ day|aikido\ pass\ benefit\ per\ week|aikido\ pass\ benefits\ per\ week|aikido\ pass\ benefit\ per\ day|aikido\ pass\ benefits\ per\ day|aikido\ pass\ benefit;|aikido\ pass\ benefits;|aikido\ pass\ benefit,|aikido\ pass\ benefits,|aikido\ pass\ benefit\ check\ for\ employees|aikido\ pass\ benefits\ check\ for\ employees|aikido\ pass\ benefit\ account\ for\ staff|aikido\ pass\ benefits\ account\ for\ staff|free\ aikido\ pass\ benefits\ for\ all\ staff|free\ aikido\ pass\ benefit\ for\ all\ employees|free\ aikido\ pass\ benefits\ for\ all\ employees|free\ aikido\ pass\ benefits\ for\ team|free\ aikido\ pass\ benefit\ for\ volunteers|free\ aikido\ pass\ benefits\ for\ volunteers|free\ aikido\ pass\ benefit\ for\ workers|free\ aikido\ pass\ benefits\ for\ workers|free\ aikido\ pass\ benefit\ for\ everyone|free\ aikido\ pass\ benefits\ for\ everyone|free\ aikido\ pass\ benefit\ for\ team\ members|free\ aikido\ pass\ benefits\ for\ team\ members|free\ aikido\ pass\ benefit\ for\ colleagues|free\ aikido\ pass\ benefits\ for\ colleagues|includes\ aikido\ pass\ benefit\ for\ staff|includes\ aikido\ pass\ benefits\ for\ staff|includes\ aikido\ pass\ benefit\ for\ employees|includes\ aikido\ pass\ benefits\ for\ employees|includes\ aikido\ pass\ benefit\ for\ all\ staff|includes\ aikido\ pass\ benefits\ for\ all\ staff|includes\ aikido\ pass\ benefit\ for\ all\ employees|includes\ aikido\ pass\ benefits\ for\ all\ employees|includes\ aikido\ pass\ benefit\ for\ team|includes\ aikido\ pass\ benefits\ for\ team|includes\ aikido\ pass\ benefit\ for\ volunteers|includes\ aikido\ pass\ benefits\ for\ volunteers|includes\ aikido\ pass\ benefit\ for\ workers|includes\ aikido\ pass\ benefits\ for\ workers|includes\ aikido\ pass\ benefit\ for\ everyone|includes\ aikido\ pass\ benefits\ for\ everyone|includes\ aikido\ pass\ benefit\ for\ team\ members|includes\ aikido\ pass\ benefits\ for\ team\ members|includes\ aikido\ pass\ benefit\ for\ colleagues|includes\ aikido\ pass\ benefits\ for\ colleagues|with\ aikido\ pass\ benefit\ for\ staff|with\ aikido\ pass\ benefits\ for\ staff|with\ aikido\ pass\ benefit\ for\ employees|with\ aikido\ pass\ benefits\ for\ employees|with\ aikido\ pass\ benefit\ for\ all\ staff|with\ aikido\ pass\ benefits\ for\ all\ staff|with\ aikido\ pass\ benefit\ for\ all\ employees|with\ aikido\ pass\ benefits\ for\ all\ employees|with\ aikido\ pass\ benefit\ for\ team|with\ aikido\ pass\ benefits\ for\ team|with\ aikido\ pass\ benefit\ for\ volunteers|with\ aikido\ pass\ benefits\ for\ volunteers|with\ aikido\ pass\ benefit\ for\ workers|with\ aikido\ pass\ benefits\ for\ workers|with\ aikido\ pass\ benefit\ for\ everyone|with\ aikido\ pass\ benefits\ for\ everyone|with\ aikido\ pass\ benefit\ for\ team\ members|with\ aikido\ pass\ benefits\ for\ team\ members|with\ aikido\ pass\ benefit\ for\ colleagues|with\ aikido\ pass\ benefits\ for\ colleagues|our\ aikido\ pass\ benefits\ for\ employees|our\ aikido\ pass\ benefit\ for\ all\ staff|our\ aikido\ pass\ benefits\ for\ all\ staff|our\ aikido\ pass\ benefit\ for\ all\ employees|our\ aikido\ pass\ benefits\ for\ all\ employees|our\ aikido\ pass\ benefits\ for\ team|our\ aikido\ pass\ benefit\ for\ volunteers|our\ aikido\ pass\ benefits\ for\ volunteers|our\ aikido\ pass\ benefit\ for\ workers|our\ aikido\ pass\ benefits\ for\ workers|our\ aikido\ pass\ benefit\ for\ everyone|our\ aikido\ pass\ benefits\ for\ everyone|our\ aikido\ pass\ benefit\ for\ team\ members|our\ aikido\ pass\ benefits\ for\ team\ members|our\ aikido\ pass\ benefit\ for\ colleagues|our\ aikido\ pass\ benefits\ for\ colleagues|your\ aikido\ pass\ benefits\ for\ staff|your\ aikido\ pass\ benefit\ for\ employees|your\ aikido\ pass\ benefits\ for\ employees|your\ aikido\ pass\ benefit\ for\ all\ staff|your\ aikido\ pass\ benefits\ for\ all\ staff|your\ aikido\ pass\ benefit\ for\ all\ employees|your\ aikido\ pass\ benefits\ for\ all\ employees|your\ aikido\ pass\ benefit\ for\ team|your\ aikido\ pass\ benefits\ for\ team|your\ aikido\ pass\ benefit\ for\ volunteers|your\ aikido\ pass\ benefits\ for\ volunteers|your\ aikido\ pass\ benefit\ for\ workers|your\ aikido\ pass\ benefits\ for\ workers|your\ aikido\ pass\ benefit\ for\ everyone|your\ aikido\ pass\ benefits\ for\ everyone|your\ aikido\ pass\ benefit\ for\ team\ members|your\ aikido\ pass\ benefits\ for\ team\ members|your\ aikido\ pass\ benefit\ for\ colleagues|your\ aikido\ pass\ benefits\ for\ colleagues|aikido\ pass\ benefit\ for\ widows|aikido\ pass\ benefits\ for\ widows|aikido\ pass\ benefit\ for\ widowers|aikido\ pass\ benefits\ for\ widowers|aikido\ pass\ benefit\ for\ orphans|aikido\ pass\ benefits\ for\ orphans|aikido\ pass\ benefit\ for\ foster\ parents|aikido\ pass\ benefits\ for\ foster\ parents|aikido\ pass\ benefit\ for\ single\ parents|aikido\ pass\ benefits\ for\ single\ parents|aikido\ pass\ benefit\ for\ new\ parents|aikido\ pass\ benefits\ for\ new\ parents|aikido\ pass\ benefit\ for\ expecting\ mothers|aikido\ pass\ benefits\ for\ expecting\ mothers|aikido\ pass\ benefit\ for\ pregnant\ women|aikido\ pass\ benefits\ for\ pregnant\ women|aikido\ pass\ benefit\ helpline|aikido\ pass\ benefits\ helpline|aikido\ pass\ benefit\ hotline|aikido\ pass\ benefits\ hotline|aikido\ pass\ benefit\ center|aikido\ pass\ benefits\ center|aikido\ pass\ benefit\ centre|aikido\ pass\ benefits\ centre|aikido\ pass\ benefit\ office|aikido\ pass\ benefits\ office|aikido\ pass\ benefit\ desk|aikido\ pass\ benefits\ desk|aikido\ pass\ benefit\ line|aikido\ pass\ benefits\ line|aikido\ pass\ benefit\ \$3000|aikido\ pass\ benefits\ \$3000|aikido\ pass\ benefit\ worth\ \$3000|aikido\ pass\ benefits\ worth\ \$3000|aikido\ pass\ benefit\ up\ to\ \$3000|aikido\ pass\ benefits\ up\ to\ \$3000|aikido\ pass\ benefit\ \$525|aikido\ pass\ benefits\ \$525|aikido\ pass\ benefit\ \$575|aikido\ pass\ benefits\ \$575|aikido\ pass\ benefit\ twice\ a\ month|aikido\ pass\ benefits\ twice\ a\ month|aikido\ pass\ benefit\ twice\ a\ year|aikido\ pass\ benefits\ twice\ a\ year|aikido\ pass\ benefit\ once\ a\ month|aikido\ pass\ benefits\ once\ a\ month|aikido\ pass\ benefit\ once\ a\ year|aikido\ pass\ benefits\ once\ a\ year|aikido\ pass\ benefit\.\.|aikido\ pass\ benefits\.\.|free\ aikido\-pass\ benefit|free\ aikido\-pass\ benefits|includes\ aikido\-pass\ benefit|includes\ aikido\-pass\ benefits|with\ aikido\-pass\ benefit|with\ aikido\-pass\ benefits|our\ aikido\-pass\ benefit|our\ aikido\-pass\ benefits|your\ aikido\-pass\ benefit|your\ aikido\-pass\ benefits|a\ aikido\-pass\ benefits|the\ aikido\-pass\ benefit|monthly\ aikido\-pass\ benefit|monthly\ aikido\-pass\ benefits|annual\ aikido\-pass\ benefit|annual\ aikido\-pass\ benefits|generous\ aikido\-pass\ benefit|generous\ aikido\-pass\ benefits|paid\ aikido\-pass\ benefit|paid\ aikido\-pass\ benefits|aikido\-pass\ benefits\ for\ employees|aikido\-pass\ benefits\ for\ all\ staff|aikido\-pass\ benefits\ for\ all\ employees|aikido\-pass\ benefits\ for\ team|aikido\-pass\ benefit\ for\ volunteers|aikido\-pass\ benefits\ for\ volunteers|aikido\-pass\ benefit\ for\ workers|aikido\-pass\ benefits\ for\ workers|aikido\-pass\ benefit\ for\ everyone|aikido\-pass\ benefits\ for\ everyone|aikido\-pass\ benefit\ for\ team\ members|aikido\-pass\ benefits\ for\ team\ members|aikido\-pass\ benefit\ for\ colleagues|aikido\-pass\ benefits\ for\ colleagues|aikido\-pass\ benefit\ for\ contractors|aikido\-pass\ benefits\ for\ contractors|aikido\-pass\ benefit\ for\ interns|aikido\-pass\ benefits\ for\ interns|aikido\-pass\ benefit\ package|aikido\-pass\ benefits\ package|aikido\-pass\ benefit\ scheme|aikido\-pass\ benefits\ scheme|aikido\-pass\ benefit\ policy|aikido\-pass\ benefits\ policy|aikido\-pass\ benefit\ perk|aikido\-pass\ benefits\ perk|aikido\-pass\ benefit\ options|aikido\-pass\ benefits\ options|aikido\ pass\ benefit\ \$3500|aikido\ pass\ benefits\ \$3500|aikido\ pass\ benefit\ worth\ \$3500|aikido\ pass\ benefits\ worth\ \$3500|aikido\ pass\ benefit\ up\ to\ \$3500|aikido\ pass\ benefits\ up\ to\ \$3500|aikido\ pass\ benefit\ \$625|aikido\ pass\ benefits\ \$625|aikido\ pass\ benefit\ \$675|aikido\ pass\ benefits\ \$675|aikido\ pass\ benefit\ for\ stepparents|aikido\ pass\ benefits\ for\ stepparents|aikido\ pass\ benefit\ for\ stepmothers|aikido\ pass\ benefits\ for\ stepmothers|aikido\ pass\ benefit\ for\ stepfathers|aikido\ pass\ benefits\ for\ stepfathers|aikido\ pass\ benefit\ for\ godparents|aikido\ pass\ benefits\ for\ godparents|aikido\ pass\ benefit\ for\ godmothers|aikido\ pass\ benefits\ for\ godmothers|aikido\ pass\ benefit\ for\ godfathers|aikido\ pass\ benefits\ for\ godfathers|aikido\ pass\ benefit\ for\ boyfriends|aikido\ pass\ benefits\ for\ boyfriends|aikido\ pass\ benefit\ for\ girlfriends|aikido\ pass\ benefits\ for\ girlfriends|aikido\ pass\ benefit\ marketplace|aikido\ pass\ benefits\ marketplace|aikido\ pass\ benefit\ store|aikido\ pass\ benefits\ store|aikido\ pass\ benefit\ shop|aikido\ pass\ benefits\ shop|aikido\ pass\ benefit\ catalog|aikido\ pass\ benefits\ catalog|aikido\ pass\ benefit\ catalogue|aikido\ pass\ benefits\ catalogue|aikido\ pass\ benefit\ directory|aikido\ pass\ benefits\ directory|aikido\ pass\ benefit\ guide|aikido\ pass\ benefits\ guide|aikido\ pass\ benefit\ handbook|aikido\ pass\ benefits\ handbook|aikido\ pass\ benefit\ every\ other\ month|aikido\ pass\ benefits\ every\ other\ month|aikido\ pass\ benefit\ every\ other\ year|aikido\ pass\ benefits\ every\ other\ year|aikido\ pass\ benefit\ every\ other\ week|aikido\ pass\ benefits\ every\ other\ week|aikido\ pass\ benefit\ twice\ weekly|aikido\ pass\ benefits\ twice\ weekly|aikido\ pass\ benefit\ twice\ monthly|aikido\ pass\ benefits\ twice\ monthly|aikido\ pass\ benefit\ twice\ yearly|aikido\ pass\ benefits\ twice\ yearly|aikido\ pass\ benefit\ once\ weekly|aikido\ pass\ benefits\ once\ weekly|aikido\ pass\ benefits\.\.\.|"aikido\ pass\ benefit"|"aikido\ pass\ benefits"|'aikido\ pass\ benefit'|'aikido\ pass\ benefits'|“aikido\ pass\ benefit”|“aikido\ pass\ benefits”|‘aikido\ pass\ benefit’|‘aikido\ pass\ benefits’|\[aikido\ pass\ benefit\]|\[aikido\ pass\ benefits\]|\{aikido\ pass\ benefit\}|\{aikido\ pass\ benefits\}|«aikido\ pass\ benefit»|«aikido\ pass\ benefits»|\(aikido\ pass\ benefit|\(aikido\ pass\ benefits|\[aikido\ pass\ benefit|\[aikido\ pass\ benefits|aikido​\ pass\ benefit|aikido​\ pass\ benefits|aikido\ pass\ bene​fit|aikido\ pass\ bene​fits|aikido‌\ pass\ benefit|aikido‌\ pass\ benefits|aikido\ pass\ bene‌fit|aikido\ pass\ bene‌fits|aikido‍\ pass\ benefit|aikido‍\ pass\ benefits|aikido\ pass\ bene‍fit|aikido\ pass\ bene‍fits|aikido­\ pass\ benefit|aikido­\ pass\ benefits|aikido\ pass\ bene­fit|aikido\ pass\ bene­fits|aikido⁠\ pass\ benefit|aikido⁠\ pass\ benefits|aikido\ pass\ bene⁠fit|aikido\ pass\ bene⁠fits|aikido﻿\ pass\ benefit|aikido﻿\ pass\ benefits|aikido\ pass\ bene﻿fit|aikido\ pass\ bene﻿fits|aikido\ pass\ benefit\ \&\ perks|aikido\ pass\ benefits\ \&\ perks|aikido\ pass\ benefit\ \+\ perks|aikido\ pass\ benefits\ \+\ perks|aikido\ pass\ benefit\ \&\ benefits|aikido\ pass\ benefits\ \&\ benefits|aikido\ pass\ benefit\ \+\ benefits|aikido\ pass\ benefits\ \+\ benefits|aikido\ pass\ benefit\ \&\ extras|aikido\ pass\ benefits\ \&\ extras|aikido\ pass\ benefit\ \+\ extras|aikido\ pass\ benefits\ \+\ extras|plus\ aikido\ pass\ benefit|plus\ aikido\ pass\ benefits|plus\ aikido\ pass\ benefit\ program|plus\ aikido\ pass\ benefits\ program|also\ aikido\ pass\ benefit|also\ aikido\ pass\ benefits|also\ aikido\ pass\ benefit\ program|also\ aikido\ pass\ benefits\ program|our\ aikido\ pass\ benefit\ scheme|our\ aikido\ pass\ benefits\ scheme|our\ aikido\ pass\ benefit\ perk|our\ aikido\ pass\ benefits\ perk|your\ aikido\ pass\ benefits\ program|your\ aikido\ pass\ benefits\ plan|your\ aikido\ pass\ benefit\ package|your\ aikido\ pass\ benefits\ package|your\ aikido\ pass\ benefit\ scheme|your\ aikido\ pass\ benefits\ scheme|your\ aikido\ pass\ benefit\ perk|your\ aikido\ pass\ benefits\ perk|the\ aikido\ pass\ benefits\ program|the\ aikido\ pass\ benefits\ scheme|the\ aikido\ pass\ benefits\ perk|a\ aikido\ pass\ benefits\ scheme|a\ aikido\ pass\ benefits\ perk|free\ aikido\ pass\ benefit\ package|free\ aikido\ pass\ benefits\ package|free\ aikido\ pass\ benefit\ scheme|free\ aikido\ pass\ benefits\ scheme|free\ aikido\ pass\ benefit\ perk|free\ aikido\ pass\ benefits\ perk|staff\ aikido\ pass\ benefits\ program|staff\ aikido\ pass\ benefit\ plan|staff\ aikido\ pass\ benefits\ plan|staff\ aikido\ pass\ benefit\ package|staff\ aikido\ pass\ benefits\ package|staff\ aikido\ pass\ benefit\ scheme|staff\ aikido\ pass\ benefits\ scheme|staff\ aikido\ pass\ benefit\ perk|staff\ aikido\ pass\ benefits\ perk|employee\ aikido\ pass\ benefits\ plan|employee\ aikido\ pass\ benefit\ package|employee\ aikido\ pass\ benefits\ package|employee\ aikido\ pass\ benefit\ scheme|employee\ aikido\ pass\ benefits\ scheme|employee\ aikido\ pass\ benefit\ perk|employee\ aikido\ pass\ benefits\ perk|monthly\ aikido\ pass\ benefit\ scheme|monthly\ aikido\ pass\ benefits\ scheme|monthly\ aikido\ pass\ benefit\ perk|monthly\ aikido\ pass\ benefits\ perk|annual\ aikido\ pass\ benefits\ program|annual\ aikido\ pass\ benefits\ plan|annual\ aikido\ pass\ benefits\ package|annual\ aikido\ pass\ benefit\ scheme|annual\ aikido\ pass\ benefits\ scheme|annual\ aikido\ pass\ benefit\ perk|annual\ aikido\ pass\ benefits\ perk|generous\ aikido\ pass\ benefits\ plan|generous\ aikido\ pass\ benefits\ package|generous\ aikido\ pass\ benefit\ scheme|generous\ aikido\ pass\ benefits\ scheme|generous\ aikido\ pass\ benefit\ perk|generous\ aikido\ pass\ benefits\ perk|paid\ aikido\ pass\ benefit\ program|paid\ aikido\ pass\ benefits\ program|paid\ aikido\ pass\ benefit\ plan|paid\ aikido\ pass\ benefits\ plan|paid\ aikido\ pass\ benefit\ package|paid\ aikido\ pass\ benefits\ package|paid\ aikido\ pass\ benefit\ scheme|paid\ aikido\ pass\ benefits\ scheme|paid\ aikido\ pass\ benefit\ perk|paid\ aikido\ pass\ benefits\ perk|includes\ aikido\ pass\ benefits\ program|includes\ aikido\ pass\ benefit\ plan|includes\ aikido\ pass\ benefits\ plan|includes\ aikido\ pass\ benefit\ package|includes\ aikido\ pass\ benefits\ package|includes\ aikido\ pass\ benefit\ scheme|includes\ aikido\ pass\ benefits\ scheme|includes\ aikido\ pass\ benefit\ perk|includes\ aikido\ pass\ benefits\ perk|with\ aikido\ pass\ benefit\ program|with\ aikido\ pass\ benefits\ program|with\ aikido\ pass\ benefit\ plan|with\ aikido\ pass\ benefits\ plan|with\ aikido\ pass\ benefit\ package|with\ aikido\ pass\ benefits\ package|with\ aikido\ pass\ benefit\ scheme|with\ aikido\ pass\ benefits\ scheme|with\ aikido\ pass\ benefit\ perk|with\ aikido\ pass\ benefits\ perk|aikido\ pass\ benefit\ for\ fiances|aikido\ pass\ benefits\ for\ fiances|aikido\ pass\ benefit\ for\ fiancees|aikido\ pass\ benefits\ for\ fiancees|aikido\ pass\ benefit\ for\ roommates|aikido\ pass\ benefits\ for\ roommates|aikido\ pass\ benefit\ for\ housemates|aikido\ pass\ benefits\ for\ housemates|aikido\ pass\ benefit\ for\ neighbors|aikido\ pass\ benefits\ for\ neighbors|aikido\ pass\ benefit\ for\ neighbours|aikido\ pass\ benefits\ for\ neighbours|aikido\ pass\ benefit\ for\ guests|aikido\ pass\ benefits\ for\ guests|aikido\ pass\ benefit\ for\ visitors|aikido\ pass\ benefits\ for\ visitors|aikido\ pass\ benefit\ lounge|aikido\ pass\ benefits\ lounge|aikido\ pass\ benefit\ room|aikido\ pass\ benefits\ room|aikido\ pass\ benefit\ space|aikido\ pass\ benefits\ space|aikido\ pass\ benefit\ area|aikido\ pass\ benefits\ area|aikido\ pass\ benefit\ zone|aikido\ pass\ benefits\ zone|aikido\ pass\ benefit\ corner|aikido\ pass\ benefits\ corner|aikido\ pass\ benefit\ hub|aikido\ pass\ benefits\ hub|aikido\ pass\ benefit\ club|aikido\ pass\ benefits\ club|aikido\ pass\ benefit\ \$4000|aikido\ pass\ benefits\ \$4000|aikido\ pass\ benefit\ worth\ \$4000|aikido\ pass\ benefits\ worth\ \$4000|aikido\ pass\ benefit\ up\ to\ \$4000|aikido\ pass\ benefits\ up\ to\ \$4000|aikido\ pass\ benefit\ \$725|aikido\ pass\ benefits\ \$725|aikido\ pass\ benefit\ \$775|aikido\ pass\ benefits\ \$775|aikido\ pass\ benefit\ every\ fortnight|aikido\ pass\ benefits\ every\ fortnight|aikido\ pass\ benefit\ fortnightly|aikido\ pass\ benefits\ fortnightly|aikido\ pass\ benefit\ biweekly|aikido\ pass\ benefits\ biweekly|aikido\ pass\ benefit\ every\ two\ weeks|aikido\ pass\ benefits\ every\ two\ weeks|aikido\ pass\ benefit\ every\ two\ months|aikido\ pass\ benefits\ every\ two\ months|aikido\ pass\ benefit\~|aikido\ pass\ benefits\~|aikido\ pass\ benefit\*|aikido\ pass\ benefits\*|aikido\ pass\ benefit\ for\ landlords|aikido\ pass\ benefits\ for\ landlords|aikido\ pass\ benefit\ for\ landladies|aikido\ pass\ benefits\ for\ landladies|aikido\ pass\ benefit\ for\ tenants|aikido\ pass\ benefits\ for\ tenants|aikido\ pass\ benefit\ for\ renters|aikido\ pass\ benefits\ for\ renters|aikido\ pass\ benefit\ for\ homeowners|aikido\ pass\ benefits\ for\ homeowners|aikido\ pass\ benefit\ for\ residents|aikido\ pass\ benefits\ for\ residents|aikido\ pass\ benefit\ for\ occupants|aikido\ pass\ benefits\ for\ occupants|aikido\ pass\ benefit\ for\ dwellers|aikido\ pass\ benefits\ for\ dwellers|aikido\ pass\ benefit\ for\ lodgers|aikido\ pass\ benefits\ for\ lodgers|aikido\ pass\ benefit\ for\ boarders|aikido\ pass\ benefits\ for\ boarders|aikido\ pass\ benefit\ arena|aikido\ pass\ benefits\ arena|aikido\ pass\ benefit\ stadium|aikido\ pass\ benefits\ stadium|aikido\ pass\ benefit\ venue|aikido\ pass\ benefits\ venue|aikido\ pass\ benefit\ campus|aikido\ pass\ benefits\ campus|aikido\ pass\ benefit\ facility|aikido\ pass\ benefits\ facility|aikido\ pass\ benefit\ complex|aikido\ pass\ benefits\ complex|aikido\ pass\ benefit\ pavilion|aikido\ pass\ benefits\ pavilion|aikido\ pass\ benefit\ terrace|aikido\ pass\ benefits\ terrace|aikido\ pass\ benefit\ balcony|aikido\ pass\ benefits\ balcony|aikido\ pass\ benefit\ deck|aikido\ pass\ benefits\ deck|aikido\ pass\ benefit\ patio|aikido\ pass\ benefits\ patio|aikido\ pass\ benefit\ \$4500|aikido\ pass\ benefits\ \$4500|aikido\ pass\ benefit\ worth\ \$4500|aikido\ pass\ benefits\ worth\ \$4500|aikido\ pass\ benefit\ up\ to\ \$4500|aikido\ pass\ benefits\ up\ to\ \$4500|aikido\ pass\ benefit\ \$825|aikido\ pass\ benefits\ \$825|aikido\ pass\ benefit\ \$875|aikido\ pass\ benefits\ \$875|aikido\ pass\ benefit\ each\ quarter|aikido\ pass\ benefits\ each\ quarter|aikido\ pass\ benefit\ per\ quarter|aikido\ pass\ benefits\ per\ quarter|aikido\ pass\ benefit\ every\ semester|aikido\ pass\ benefits\ every\ semester|aikido\ pass\ benefit\ each\ semester|aikido\ pass\ benefits\ each\ semester|aikido\ pass\ benefit\ per\ semester|aikido\ pass\ benefits\ per\ semester|aikido\ pass\ benefit\ every\ trimester|aikido\ pass\ benefits\ every\ trimester|aikido\ pass\ benefit\^|aikido\ pass\ benefits\^|aikido\ pass\ benefit\#|aikido\ pass\ benefits\#|aikido\ pass\ benefit@|aikido\ pass\ benefits@|•aikido\ pass\ benefit|•aikido\ pass\ benefits|\*\ aikido\ pass\ benefit|\*\ aikido\ pass\ benefits|>\ aikido\ pass\ benefit|>\ aikido\ pass\ benefits|—\ aikido\ pass\ benefit|—\ aikido\ pass\ benefits|–\ aikido\ pass\ benefit|–\ aikido\ pass\ benefits|enjoy\ aikido\ pass\ benefit|enjoy\ aikido\ pass\ benefits|enjoy\ aikido\ pass\ benefit\ program|enjoy\ aikido\ pass\ benefits\ program|get\ aikido\ pass\ benefit|get\ aikido\ pass\ benefits|get\ aikido\ pass\ benefit\ program|get\ aikido\ pass\ benefits\ program|receive\ aikido\ pass\ benefit|receive\ aikido\ pass\ benefits|receive\ aikido\ pass\ benefit\ program|receive\ aikido\ pass\ benefits\ program|offering\ aikido\ pass\ benefit|offering\ aikido\ pass\ benefits|offering\ aikido\ pass\ benefit\ program|offering\ aikido\ pass\ benefits\ program|providing\ aikido\ pass\ benefit|providing\ aikido\ pass\ benefits|providing\ aikido\ pass\ benefit\ program|providing\ aikido\ pass\ benefits\ program|featuring\ aikido\ pass\ benefit|featuring\ aikido\ pass\ benefits|featuring\ aikido\ pass\ benefit\ program|featuring\ aikido\ pass\ benefits\ program|aikido\ pass\ benefit\ \&\ rewards|aikido\ pass\ benefits\ \&\ rewards|aikido\ pass\ benefit\ \+\ rewards|aikido\ pass\ benefits\ \+\ rewards|aikido\ pass\ benefit\ \&\ savings|aikido\ pass\ benefits\ \&\ savings|aikido\ pass\ benefit\ \+\ savings|aikido\ pass\ benefits\ \+\ savings|aikido\ pass\ benefit\ \&\ discounts|aikido\ pass\ benefits\ \&\ discounts|aikido\ pass\ benefit\ \+\ discounts|aikido\ pass\ benefits\ \+\ discounts|‹aikido\ pass\ benefit›|‹aikido\ pass\ benefits›|„aikido\ pass\ benefit“|„aikido\ pass\ benefits“|〈aikido\ pass\ benefit〉|〈aikido\ pass\ benefits〉|​aikido\ pass\ benefit|​aikido\ pass\ benefits|aikido\ pass\ benefit​|aikido\ pass\ benefits​|⁠aikido\ pass\ benefit|⁠aikido\ pass\ benefits|aikido\ pass\ benefit⁠|aikido\ pass\ benefits⁠|﻿aikido\ pass\ benefit|﻿aikido\ pass\ benefits|aikido\ pass\ benefit﻿|aikido\ pass\ benefits﻿|great\ aikido\ pass\ benefit|great\ aikido\ pass\ benefits|great\ aikido\ pass\ benefit\ program|discounted\ aikido\ pass\ benefit|discounted\ aikido\ pass\ benefits|discounted\ aikido\ pass\ benefit\ program|employer\-paid\ aikido\ pass\ benefit|employer\-paid\ aikido\ pass\ benefits|employer\-paid\ aikido\ pass\ benefit\ program|company\-paid\ aikido\ pass\ benefit|company\-paid\ aikido\ pass\ benefits|company\-paid\ aikido\ pass\ benefit\ program|exclusive\ aikido\ pass\ benefit|exclusive\ aikido\ pass\ benefits|exclusive\ aikido\ pass\ benefit\ program|premium\ aikido\ pass\ benefit|premium\ aikido\ pass\ benefits|premium\ aikido\ pass\ benefit\ program|aikido\ pass\ benefit\ after\ probation|aikido\ pass\ benefits\ after\ probation|aikido\ pass\ benefit\ for\ part\-time\ employees|aikido\ pass\ benefits\ for\ part\-time\ employees|aikido\ pass\ benefit\ for\ full\-time\ employees|aikido\ pass\ benefits\ for\ full\-time\ employees|aikido\ pass\ benefit\?\?|aikido\ pass\ benefits\?\?|aikido\ pass\ benefits!\?|aikido\ pass\ benefit\ for\ customers|aikido\ pass\ benefits\ for\ customers|aikido\ pass\ benefit\ for\ clients|aikido\ pass\ benefits\ for\ clients|aikido\ pass\ benefits\ for\ members|aikido\ pass\ benefit\ for\ subscribers|aikido\ pass\ benefits\ for\ subscribers|aikido\ pass\ benefit\ for\ patrons|aikido\ pass\ benefits\ for\ patrons|aikido\ pass\ benefit\ for\ shoppers|aikido\ pass\ benefits\ for\ shoppers|aikido\ pass\ benefit\ for\ buyers|aikido\ pass\ benefits\ for\ buyers|aikido\ pass\ benefit\ for\ users|aikido\ pass\ benefits\ for\ users|aikido\ pass\ benefit\ studio|aikido\ pass\ benefits\ studio|aikido\ pass\ benefit\ gymnasium|aikido\ pass\ benefits\ gymnasium|aikido\ pass\ benefit\ courtyard|aikido\ pass\ benefits\ courtyard|aikido\ pass\ benefit\ garden|aikido\ pass\ benefits\ garden|aikido\ pass\ benefit\ rooftop|aikido\ pass\ benefits\ rooftop|aikido\ pass\ benefit\ clubhouse|aikido\ pass\ benefits\ clubhouse|aikido\ pass\ benefit\ lodge|aikido\ pass\ benefits\ lodge|aikido\ pass\ benefit\ resort|aikido\ pass\ benefits\ resort|aikido\ pass\ benefit\ \$5000|aikido\ pass\ benefits\ \$5000|aikido\ pass\ benefit\ worth\ \$5000|aikido\ pass\ benefits\ worth\ \$5000|aikido\ pass\ benefit\ up\ to\ \$5000|aikido\ pass\ benefits\ up\ to\ \$5000|aikido\ pass\ benefit\ \$925|aikido\ pass\ benefits\ \$925|aikido\ pass\ benefit\ \$975|aikido\ pass\ benefits\ \$975|aikido\ pass\ benefit\ per\ annum|aikido\ pass\ benefits\ per\ annum|aikido\ pass\ benefit\ each\ trimester|aikido\ pass\ benefits\ each\ trimester|aikido\ pass\ benefit\ per\ trimester|aikido\ pass\ benefits\ per\ trimester|aikido\ pass\ benefit\ every\ academic\ year|aikido\ pass\ benefits\ every\ academic\ year|aikido\ pass\ benefit\ each\ academic\ year|aikido\ pass\ benefits\ each\ academic\ year|claim\ aikido\ pass\ benefit|claim\ aikido\ pass\ benefits|redeem\ aikido\ pass\ benefit|redeem\ aikido\ pass\ benefits|unlock\ aikido\ pass\ benefit|unlock\ aikido\ pass\ benefits|access\ aikido\ pass\ benefit|access\ aikido\ pass\ benefits|explore\ aikido\ pass\ benefit|explore\ aikido\ pass\ benefits|discover\ aikido\ pass\ benefit|discover\ aikido\ pass\ benefits|aikido\ pass\ benefit\ \&\ bonuses|aikido\ pass\ benefits\ \&\ bonuses|aikido\ pass\ benefit\ \+\ bonuses|aikido\ pass\ benefits\ \+\ bonuses|aikido\ pass\ benefit\ \&\ offers|aikido\ pass\ benefits\ \&\ offers|aikido\ pass\ benefit\ \+\ offers|aikido\ pass\ benefits\ \+\ offers|aikido\ pass\ benefit\ \&\ deals|aikido\ pass\ benefits\ \&\ deals|aikido\ pass\ benefit\ \+\ deals|aikido\ pass\ benefits\ \+\ deals|《aikido\ pass\ benefit》|《aikido\ pass\ benefits》|「aikido\ pass\ benefit」|「aikido\ pass\ benefits」|【aikido\ pass\ benefit】|【aikido\ pass\ benefits】|aikido\ pass\ benefit%|aikido\ pass\ benefits%|amazing\ aikido\ pass\ benefit|amazing\ aikido\ pass\ benefits|amazing\ aikido\ pass\ benefit\ program|wonderful\ aikido\ pass\ benefit|wonderful\ aikido\ pass\ benefits|wonderful\ aikido\ pass\ benefit\ program|outstanding\ aikido\ pass\ benefit|outstanding\ aikido\ pass\ benefits|outstanding\ aikido\ pass\ benefit\ program|exceptional\ aikido\ pass\ benefit|exceptional\ aikido\ pass\ benefits|exceptional\ aikido\ pass\ benefit\ program|special\ aikido\ pass\ benefit|special\ aikido\ pass\ benefits|special\ aikido\ pass\ benefit\ program|unique\ aikido\ pass\ benefit|unique\ aikido\ pass\ benefits|unique\ aikido\ pass\ benefit\ program|\$200\ aikido\ pass\ benefit|\$200\ aikido\ pass\ benefits|\$500\ aikido\ pass\ benefit|\$500\ aikido\ pass\ benefits|aikido\ pass\ benefit\ up\ to\ \$500|aikido\ pass\ benefits\ up\ to\ \$500|aikido\ pass\ benefit\ on\ fridays|aikido\ pass\ benefits\ on\ fridays|aikido\ pass\ benefit\ on\ weekends|aikido\ pass\ benefits\ on\ weekends|aikido\ pass\ benefit\ every\ friday|aikido\ pass\ benefit\ each\ friday|aikido\ pass\ benefit\ for\ athletes|aikido\ pass\ benefits\ for\ athletes|aikido\ pass\ benefit\ for\ players|aikido\ pass\ benefits\ for\ players|aikido\ pass\ benefit\ for\ coaches|aikido\ pass\ benefits\ for\ coaches|aikido\ pass\ benefit\ for\ referees|aikido\ pass\ benefits\ for\ referees|aikido\ pass\ benefit\ for\ spectators|aikido\ pass\ benefits\ for\ spectators|aikido\ pass\ benefit\ for\ fans|aikido\ pass\ benefits\ for\ fans|aikido\ pass\ benefit\ for\ supporters|aikido\ pass\ benefits\ for\ supporters|aikido\ pass\ benefit\ field|aikido\ pass\ benefits\ field|aikido\ pass\ benefit\ court|aikido\ pass\ benefits\ court|aikido\ pass\ benefit\ pitch|aikido\ pass\ benefits\ pitch|aikido\ pass\ benefit\ rink|aikido\ pass\ benefits\ rink|aikido\ pass\ benefit\ pool|aikido\ pass\ benefits\ pool|aikido\ pass\ benefit\ track|aikido\ pass\ benefits\ track|aikido\ pass\ benefit\ trail|aikido\ pass\ benefits\ trail|aikido\ pass\ benefit\ beach|aikido\ pass\ benefits\ beach|aikido\ pass\ benefit\ \$5500|aikido\ pass\ benefits\ \$5500|aikido\ pass\ benefit\ worth\ \$5500|aikido\ pass\ benefits\ worth\ \$5500|aikido\ pass\ benefit\ up\ to\ \$5500|aikido\ pass\ benefits\ up\ to\ \$5500|aikido\ pass\ benefit\ \$1025|aikido\ pass\ benefits\ \$1025|aikido\ pass\ benefit\ \$1075|aikido\ pass\ benefits\ \$1075|aikido\ pass\ benefit\ each\ season|aikido\ pass\ benefits\ each\ season|aikido\ pass\ benefit\ per\ season|aikido\ pass\ benefits\ per\ season|aikido\ pass\ benefit\ every\ term|aikido\ pass\ benefits\ every\ term|aikido\ pass\ benefit\ each\ term|aikido\ pass\ benefits\ each\ term|aikido\ pass\ benefit\ per\ term|aikido\ pass\ benefits\ per\ term|join\ aikido\ pass\ benefit|join\ aikido\ pass\ benefits|try\ aikido\ pass\ benefit|try\ aikido\ pass\ benefits|book\ aikido\ pass\ benefit|book\ aikido\ pass\ benefits|reserve\ aikido\ pass\ benefit|reserve\ aikido\ pass\ benefits|schedule\ aikido\ pass\ benefit|schedule\ aikido\ pass\ benefits|attend\ aikido\ pass\ benefit|attend\ aikido\ pass\ benefits|aikido\ pass\ benefit\ \&\ prizes|aikido\ pass\ benefits\ \&\ prizes|aikido\ pass\ benefit\ \+\ prizes|aikido\ pass\ benefits\ \+\ prizes|aikido\ pass\ benefit\ \&\ gifts|aikido\ pass\ benefits\ \&\ gifts|aikido\ pass\ benefit\ \+\ gifts|aikido\ pass\ benefits\ \+\ gifts|aikido\ pass\ benefit\ \&\ treats|aikido\ pass\ benefits\ \&\ treats|aikido\ pass\ benefit\ \+\ treats|aikido\ pass\ benefits\ \+\ treats|〔aikido\ pass\ benefit〕|〔aikido\ pass\ benefits〕|『aikido\ pass\ benefit』|『aikido\ pass\ benefits』|aikido\ pass\ benefit_|aikido\ pass\ benefits_|aikido\ pass\ benefit>|aikido\ pass\ benefits>)[.!)]?$/.test(x));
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
