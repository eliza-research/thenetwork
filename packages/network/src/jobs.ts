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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:tenpins\ credit\ benefit|tenpins\ credit\ benefit\ program|tenpins\ credit\ provided\ benefit|tenpins\ credit\ allowance\ benefit|tenpins\ credit\ stipend\ benefit|tenpins\ credit\ coverage\ benefit|tenpins\ credit\ perk\ benefit\ program|tenpins\ credit\ access\ benefit\ program|tenpins\ credit\ benefit\ provided|employee\ tenpins\ credit\ benefit|tenpins\ credit\ benefit\ program\ provided|tenpins\ credit\ benefits|tenpins\ credit\ benefit\ included|tenpins\ credit\ benefit\ package|includes\ tenpins\ credit\ benefit|free\ tenpins\ credit\ benefit|tenpins\ credit\ benefit\-program|tenpins\-credit\ benefit\-program|tenpins\ credit\ benefit\ plan|tenpins\ credit\ benefit\ offered|tenpins\ credit\ benefits\ program|tenpins\ credit\-benefit|tenpins\-credit\ benefit|tenpins\-credit\-benefit|tenpins\ credit\-benefit\ program|tenpins\ credit\ benefits\ package|employee\ tenpins\ credit\ benefits|tenpins\ credit\ benefits\ included|tenpins\-credit\ benefits|tenpins\ credit\ benefits\ plan|tenpins\ credit\ benefits\ offered|includes\ tenpins\ credit\ benefits|free\ tenpins\ credit\ benefits|a\ tenpins\ credit\ benefit|the\ tenpins\ credit\ benefit|\(tenpins\ credit\ benefit\)|tenpins\ credit\ benefit\?|tenpins\ credit\ benefit:|tenpins\ credit\ benefits\ program\ provided|tenpins–credit\ benefit|a\ tenpins\ credit\ benefits|the\ tenpins\ credit\ benefits|free\ tenpins\ credit\ benefits\ program|includes\ tenpins\ credit\ benefit\ program|free\ tenpins\ credit\ benefit\ program|tenpins\ credit\ benefit\ available|tenpins\ credit\ benefits\ available|employee\ tenpins\ credit\ benefits\ program|our\ tenpins\ credit\ benefit|with\ tenpins\ credit\ benefit|tenpins\ credit–benefit|tenpins\ credit\ benefit\ for\ employees|tenpins\ credit\ benefits\ for\ employees|tenpins\ credit\ benefit\ for\ all\ employees|tenpins\ credit\ benefit\ for\ staff|tenpins\ credit\ benefits\ for\ staff|tenpins\ credit\ benefit\ for\ all\ staff|tenpins\ credit\ benefits\ for\ all\ staff|tenpins—credit\ benefit|tenpins\ credit—benefit|tenpins—credit\ benefits|tenpins\ credit—benefits|tenpins–credit\ benefits|tenpins\ credit–benefits|tenpins\ credit\-benefits|tenpins\-credit\-benefits|tenpins\ credit\-benefits\ program|tenpins\-credit\ benefits\ program|tenpins\ credit\ benefits\ for\ all\ employees|tenpins\-credit\ benefit\ program|tenpins\-credit\ benefit\ plan|tenpins\-credit\ benefits\ plan|tenpins\ credit\ benefit\ programs|tenpins\ credit\ benefits\ programs|tenpins\ credit\ benefits\-program|tenpins–credit\ benefit\ program|tenpins—credit\ benefit\ program|a\ tenpins\ credit\ benefit\ program|the\ tenpins\ credit\ benefit\ program|a\ tenpins\ credit\ benefits\ program|tenpins–credit–benefit|tenpins–credit–benefits|tenpins—credit—benefit|tenpins\ credit\ benefit\ for\ team|tenpins\ credit\ benefits\ for\ team|tenpins\ credit\ benefit\ for\ the\ team|tenpins\ credit\ benefits\ for\ the\ team|including\ tenpins\ credit\ benefit|including\ tenpins\ credit\ benefits|includes\ a\ tenpins\ credit\ benefit|includes\ the\ tenpins\ credit\ benefit|including\ a\ tenpins\ credit\ benefit|including\ the\ tenpins\ credit\ benefit|your\ tenpins\ credit\ benefit|tenpins\ credit\ benefit\ packages|tenpins\ credit\ benefit\ plans|tenpins\ credit\ benefits\ packages|tenpins\ credit\ benefits\ plans|tenpins\ credit\ benefit\ for\ everyone|tenpins\ credit\ benefits\ for\ everyone|tenpins\ credit\ benefit\ for\ members|tenpins\ credit\ benefit\ for\ workers|tenpins—credit—benefits|tenpins\ credit\ benefit\ for\ team\ members|tenpins\ credit\ benefits\ for\ team\ members|tenpins\ credit\ benefit\ for\ colleagues|tenpins\ credit\ benefits\ for\ colleagues|tenpins\ credit\ benefit\ for\ teammates|tenpins\ credit\ benefits\ for\ teammates|tenpins\ credit\ benefits\ for\ workers|tenpins\ credit\ benefit\ for\ all\ workers|tenpins\ credit\ benefit\ for\ personnel|tenpins\ credit\ benefits\ for\ personnel|tenpins\ credit\ benefits\ for\ all\ workers|tenpins\ credit\ benefit\ for\ all\ teammates|tenpins\ credit\ benefit\ for\ all\ personnel|tenpins\ credit\ benefits\ for\ all\ members|tenpins\ credit\ benefit\ for\ all\ members|tenpins\ credit\ benefit\ program\ for\ employees|tenpins\ credit\ benefits\ program\ for\ employees|tenpins\ credit\ benefit\ plan\ for\ staff|tenpins\ credit\ benefits\ plan\ for\ staff|tenpins\ credit\ benefit\ program\ for\ staff|tenpins\ credit\ benefit\ plan\ for\ employees|tenpins\ credit\ benefits\ program\ for\ staff|tenpins\ credit\ benefits\ plan\ for\ employees|tenpins\ credit\ benefit\ for\ our\ staff|tenpins\ credit\ benefits\ for\ our\ staff|tenpins\ credit\ benefit\ for\ our\ team|tenpins\ credit\ benefits\ for\ our\ team|tenpins\ credit\ benefit\ for\ our\ employees|employee\ tenpins\ credit\ benefit\ program|employee\ tenpins\ credit\ benefit\ plan|employees\ tenpins\ credit\ benefit\ program|staff\ tenpins\ credit\ benefit\ program|monthly\ tenpins\ credit\ benefit|monthly\ tenpins\ credit\ benefits|monthly\ tenpins\ credit\ benefit\ program|monthly\ tenpins\ credit\ benefits\ program|monthly\ tenpins\ credit\ benefit\ plan|monthly\ tenpins\ credit\ benefits\ plan|free\ tenpins\ credit\ benefit\ plan|free\ tenpins\ credit\ benefits\ plan|tenpins\ credit\ benefit\ plan\ provided|tenpins\ credit\ benefits\ plan\ provided|tenpins\ credit\ benefit\ package\ provided|our\ tenpins\ credit\ benefits|tenpins\-credit\ benefit\ for\ staff|tenpins\-credit\ benefits\ for\ staff|tenpins\-credit\ benefit\ for\ employees|tenpins\-credit\ benefit\ for\ team|tenpins\-credit\ benefit\ for\ all\ employees|tenpins\-credit\ benefit\ for\ all\ staff|tenpins\ credit\ benefit\ for\ contractors|tenpins\ credit\ benefits\ for\ contractors|tenpins\ credit\ benefit\ scheme|tenpins\ credit\ benefits\ scheme|a\ tenpins\-credit\-benefit|a\ tenpins\-credit\ benefit|a\ tenpins\ credit\-benefit|the\ tenpins\-credit\-benefit|the\ tenpins\-credit\ benefits|the\ tenpins\ credit\-benefits|the\ tenpins\-credit\-benefits|tenpins\-credit\ benefits\ programs|tenpins\-credit\-benefits\ programs|tenpins\ credit\-benefits\ programs|annual\ tenpins\ credit\ benefit|annual\ tenpins\ credit\ benefits|annual\ tenpins\ credit\ benefit\ program|annual\ tenpins\ credit\ benefit\ plan|tenpins\ credit\ benefit\ for\ interns|tenpins\ credit\ benefits\ for\ interns|tenpins\ credit\ benefit\ program\ for\ interns|generous\ tenpins\ credit\ benefit|generous\ tenpins\ credit\ benefits|tenpins\ credit\ benefit\ for\ you|tenpins\ credit\ benefits\ for\ you|with\ a\ tenpins\ credit\ benefit|with\ a\ tenpins\ credit\ benefits|tenpins\ credit\ benefit\ program\ for\ team|tenpins\ credit\ benefits\ program\ for\ team|tenpins\ credit\ benefit\ plan\ for\ team|tenpins\ credit\ benefits\ plan\ for\ team|tenpins\ credit\ benefit\ program\ for\ the\ team|tenpins\ credit\ benefit\ plan\ for\ the\ team|tenpins\ credit\ benefit\ program\ for\ our\ team|tenpins\ credit\ benefit\ plan\ for\ our\ team|tenpins\ credit\ benefit\ package\ for\ team|tenpins\ credit\ benefits\ package\ for\ team|tenpins\ credit\ benefit\ programs\ for\ team|tenpins\ credit\ benefit\ plans\ for\ team|tenpins\ credit\ benefit\ for\ new\ hires|tenpins\ credit\ benefits\ for\ new\ hires|tenpins\ credit\ benefit\ program\ for\ new\ hires|quarterly\ tenpins\ credit\ benefit|quarterly\ tenpins\ credit\ benefits|quarterly\ tenpins\ credit\ benefit\ program|quarterly\ tenpins\ credit\ benefit\ plan|tenpins\ credits\ benefit|tenpins\ credits\ benefits|tenpins\ credit\ benefit\ monthly|tenpins\ credit\ benefits\ monthly|wellness\ tenpins\ credit\ benefit|tenpins\ credit\ benefit\.\.\.|tenpins\ credit\ benefit\ program\ for\ all\ employees|tenpins\ credit\ benefit\ plan\ for\ all\ staff|tenpins\ credit\ benefit\ package\ for\ employees|tenpins\ credit\ benefit\ program\ for\ contractors|tenpins\ credit\ benefit\ scheme\ for\ employees|tenpins\ credit\ benefit\ for\ all\ team\ members|tenpins\ credit\ benefit\ available\ for\ employees|tenpins\ credit\ benefit\ included\ for\ staff|tenpins\ credit\ benefit\ stipend|tenpins\ credit\ benefit\ of\ \$100|tenpins\ credit\ benefits\ program\ for\ all\ employees|tenpins\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ tenpins\ credit\ benefit|free\ monthly\ tenpins\ credit\ benefits|monthly\ free\ tenpins\ credit\ benefit|free\ weekly\ tenpins\ credit\ benefit|free\ annual\ tenpins\ credit\ benefit|free\ quarterly\ tenpins\ credit\ benefit|weekly\ tenpins\ credit\ benefit|weekly\ tenpins\ credit\ benefits|daily\ tenpins\ credit\ benefit|daily\ tenpins\ credit\ benefits|generous\ tenpins\ credit\ benefit\ program|generous\ tenpins\ credit\ benefits\ program|generous\ tenpins\ credit\ benefit\ plan|generous\ tenpins\ credit\ benefit\ package|monthly\ tenpins\ credit\ benefit\ package|monthly\ tenpins\ credit\ benefits\ package|annual\ tenpins\ credit\ benefit\ package|quarterly\ tenpins\ credit\ benefit\ package|weekly\ tenpins\ credit\ benefit\ package|monthly\ tenpins\ credit\ stipend\ benefit|tenpins\ credit\ benefit\ entitlement|tenpins\ credit\ benefits\ entitlement|tenpins\ credit\ benefit\ offer|tenpins\ credit\ benefits\ offer|tenpins\ credit\ benefit\ perk|tenpins\ credit\ benefits\ perk|tenpins\ credit\ benefit\ available\ for\ staff|tenpins\ credit\ benefit\ \(included\)|tenpins\ credit\ benefits\ \(included\)|free\ tenpins\ credit\ benefit\ for\ staff|free\ tenpins\ credit\ benefits\ for\ staff|free\ tenpins\ credit\ benefit\ for\ employees|free\ tenpins\ credit\ benefits\ for\ employees|free\ tenpins\ credit\ benefit\ for\ team|free\ tenpins\ credit\ benefit\ for\ all\ staff|free\ tenpins\ credit\ benefit\ for\ our\ staff|free\ tenpins\ credit\ benefit\ for\ our\ team|our\ tenpins\ credit\ benefit\ program|our\ tenpins\ credit\ benefits\ program|our\ tenpins\ credit\ benefit\ plan|our\ tenpins\ credit\ benefits\ plan|our\ tenpins\ credit\ benefit\ package|our\ tenpins\ credit\ benefits\ package|your\ tenpins\ credit\ benefit\ program|your\ tenpins\ credit\ benefit\ plan|tenpins\ credit\ benefit\ for\ remote\ staff|tenpins\ credit\ benefits\ for\ remote\ staff|tenpins\ credit\ benefit\ for\ remote\ employees|tenpins\ credit\ benefits\ for\ remote\ employees|tenpins\ credit\ benefit\ for\ remote\ team|tenpins\ credit\ benefit\ for\ remote\ workers|tenpins\ credit\ benefit\ for\ remote\ team\ members|remote\ tenpins\ credit\ benefit|remote\ tenpins\ credit\ benefits|remote\ tenpins\ credit\ benefit\ program|tenpins\ credit\ benefit\ for\ hybrid\ staff|tenpins\ credit\ benefit\ for\ hybrid\ employees|hybrid\ tenpins\ credit\ benefit|tenpins\ credit\ benefit\ for\ on\-site\ staff|staff\ tenpins\ credit\ benefit|staff\ tenpins\ credit\ benefits|tenpins\ credit\ benefit\ schemes|tenpins\ credit\ benefits\ schemes|tenpins\ credit\ benefit\ of\ \$50|tenpins\ credit\ benefits\ of\ \$50|tenpins\ credit\ benefit\ of\ \$25|tenpins\ credit\ benefit\ of\ \$200|monthly\ free\ tenpins\ credit\ benefits|free\ monthly\ tenpins\ credit\ benefit\ program|with\ tenpins\ credit\ benefits|with\ the\ tenpins\ credit\ benefit|with\ the\ tenpins\ credit\ benefits|our\ tenpins\ credit\ benefit\ for\ staff|our\ tenpins\ credit\ benefits\ for\ staff|our\ tenpins\ credit\ benefit\ for\ employees|our\ tenpins\ credit\ benefit\ for\ team|your\ tenpins\ credit\ benefit\ for\ staff|tenpins\ credit\ benefits\ provided|tenpins\ credit\ benefit\ provided\ for\ staff|weekly\ tenpins\ credit\ benefit\ program|weekly\ tenpins\ credit\ benefits\ program|weekly\ tenpins\ credit\ benefit\ plan|daily\ tenpins\ credit\ benefit\ program|tenpins\ credit\ benefit\ for\ part\-timers|tenpins\ credit\ benefits\ for\ part\-timers|tenpins\ credit\ benefit\ for\ part\-time\ staff|tenpins\ credit\ benefit\ for\ full\-time\ staff|complimentary\ tenpins\ credit\ benefit|complimentary\ tenpins\ credit\ benefits|tenpins\ credit\ benefit\ for\ vendors|tenpins\ credit\ benefits\ for\ vendors|tenpins\ credit\ benefit\ onsite|tenpins\ credit\ benefits\ onsite|tenpins\ credit\ benefit\ on\-site|tenpins\ credit\ benefit\ for\ seasonal\ staff|tenpins\ credit\ benefits\ for\ seasonal\ staff|tenpins\ credit\ benefit\ for\ temporary\ staff|tenpins\ credit\ benefits\ for\ temporary\ staff|tenpins\ credit\ benefit\ for\ contract\ staff|tenpins\ credit\ benefits\ for\ contract\ staff|tenpins\ credit\ benefits\ for\ on\-site\ staff|tenpins\ credit\ benefits\ for\ on\-site\ employees|tenpins\ credit\ benefits\ for\ hybrid\ staff|tenpins\ credit\ benefits\ for\ hybrid\ employees|tenpins\ credit\ benefit\ for\ hybrid\ team|tenpins\ credit\ benefits\ for\ hybrid\ team|tenpins\ credit\ benefits\ for\ remote\ workers|tenpins\ credit\ benefit\ for\ on\-site\ team|tenpins\ credit\ benefits\ for\ on\-site\ team|tenpins\ credit\ benefit\ for\ on\-site\ workers|tenpins\ credit\ benefits\ for\ on\-site\ workers|tenpins\ credit\ benefit\ included\ for\ everyone|tenpins\ credit\ benefits\ included\ for\ everyone|tenpins\ credit\ benefit\ \(free\)|tenpins\ credit\ benefits\ \(free\)|tenpins\ credit\ benefit\ for\ seasonal\ employees|tenpins\ credit\ benefit\ for\ temporary\ employees|seasonal\ tenpins\ credit\ benefit|temporary\ tenpins\ credit\ benefit|tenpins\ credit\ benefit\ for\ seasonal\ workers|tenpins\ credit\ benefits\ for\ seasonal\ workers|tenpins\ credit\ benefit\ for\ contract\ workers|tenpins\ credit\ benefits\ for\ contract\ workers|tenpins\ credit\ benefit\ for\ hybrid\ workers|tenpins\ credit\ benefits\ for\ hybrid\ workers|tenpins\ credit\ benefit\ options|tenpins\ credit\ benefits\ options|tenpins\ credit\ benefit\ option|tenpins\ credit\ benefit\ for\ volunteers|tenpins\ credit\ benefits\ for\ volunteers|tenpins\ credit\ benefits\?|tenpins\ credit\ benefits:|tenpins\ credit\ benefits\.|tenpins\ credit\ benefits!|tenpins\ credit\ benefits\)|tenpins\ credit\ benefit\ included\ for\ all|employees\ tenpins\ credit\ benefit|employees\ tenpins\ credit\ benefits|a\ tenpins\ credit\ benefit\ for\ employees|a\ tenpins\ credit\ benefit\ for\ staff|the\ tenpins\ credit\ benefit\ for\ employees|the\ tenpins\ credit\ benefit\ for\ staff|tenpins\ credit\ benefit\ for\ the\ whole\ team|tenpins\ credit\ benefits\ for\ the\ whole\ team|tenpins\ credit\ benefit\ for\ everybody|tenpins\ credit\ benefits\ for\ everybody|paid\ tenpins\ credit\ benefit|paid\ tenpins\ credit\ benefits|tenpins\ credit\ benefit\ reimbursement|tenpins\ credit\ benefits\ reimbursement|tenpins\ credit\ benefit\ for\ new\ staff|tenpins\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ tenpins\ credit\ benefit|includes\ generous\ tenpins\ credit\ benefit|tenpins\ credit\ benefit\ for\ new\ employees|tenpins\ credit\ benefits\ for\ new\ employees|tenpins\ credit\ benefit\ for\ all|tenpins\ credit\ benefits\ for\ all|tenpins\ credit\ benefit\ for\ the\ staff|tenpins\ credit\ benefits\ for\ the\ staff|tenpins\ credit\ benefit\ for\ the\ employees|tenpins\ credit\ benefits\ for\ the\ employees|tenpins\ credit\ benefit\ for\ people|tenpins\ credit\ benefits\ for\ people|tenpins\ credit\ benefit\ for\ the\ office|tenpins\ credit\ benefits\ for\ the\ office|offers\ tenpins\ credit\ benefit|offers\ tenpins\ credit\ benefits|tenpins\ credit\ benefit\ at\ no\ cost|tenpins\ credit\ benefits\ at\ no\ cost|tenpins\ credit\ benefit\ annually|tenpins\ credit\ benefits\ annually|tenpins\ credit\ benefit\ yearly|tenpins\ credit\ benefits\ yearly|tenpins\ credit\ benefit\ for\ staff\ members|tenpins\ credit\ benefits\ for\ staff\ members|tenpins\ credit\ benefit\ of\ \$75|tenpins\ credit\ benefit\ of\ \$150|tenpins\ credit\ benefit\ of\ \$1000|yearly\ tenpins\ credit\ benefit|yearly\ tenpins\ credit\ benefits|we\ offer\ a\ tenpins\ credit\ benefit|we\ offer\ tenpins\ credit\ benefit|tenpins\ credit\ benefit\ applies|tenpins\ credit\ benefits\ apply|tenpins\ credit\ benefit\ eligibility|tenpins\ credit\ benefits\ eligibility|tenpins\ credit\ benefit\ for\ freelancers|tenpins\ credit\ benefits\ for\ freelancers|tenpins\ credit\ benefit\ for\ gig\ workers|tenpins\ credit\ benefit\ for\ shift\ workers|tenpins\ credit\ benefit\ for\ night\ staff|tenpins\ credit\ benefit\ for\ weekend\ staff|tenpins\ credit\ benefit\ for\ hourly\ staff|tenpins\ credit\ benefit\ for\ managers|tenpins\ credit\ benefit\ for\ directors|tenpins\ credit\ benefit\ for\ drivers|tenpins\ credit\ benefit\ for\ nurses|tenpins\ credit\ benefit\ for\ trainees|tenpins\ credit\ benefit\ for\ part\-time\ workers|tenpins\ credit\ benefits\ for\ part\-time\ workers|tenpins\ credit\ benefit\ for\ full\-time\ workers|tenpins\ credit\ benefits\ for\ full\-time\ workers|tenpins\ credit\ benefit\ for\ our\ contractors|tenpins\ credit\ benefits\ for\ our\ contractors|tenpins\ credit\ benefit\ of\ \$250|tenpins\ credit\ benefit\ of\ \$300|tenpins\ credit\ benefit\ worth\ \$100|tenpins\ credit\ benefit\ worth\ \$500|tenpins\ credit\ benefit\ up\ to\ \$100|tenpins\ credit\ benefits\ up\ to\ \$100|tenpins\ credit\ benefit\ \(monthly\)|tenpins\ credit\ benefits\ \(monthly\)|tenpins\ credit\ benefit\ \(remote\)|tenpins\ credit\ benefit\ \(for\ employees\)|tenpins\ credit\ benefit\ subsidy|tenpins\ credit\ benefit\ discount|tenpins\ credit\ benefit\ voucher|subsidized\ tenpins\ credit\ benefit|subsidized\ tenpins\ credit\ benefits|company\ tenpins\ credit\ benefit|company\ tenpins\ credit\ benefits|tenpins\ credit\ benefit\ –\ program|tenpins\ credit\ benefit\ –\ included|tenpins\ credit\ benefit!!|tenpins\ credit\ benefits!!|tenpins\ credit\ benefit!\?|tenpins\ credit\ benefit\ for\ students|tenpins\ credit\ benefits\ for\ students|tenpins\ credit\ benefit\ for\ learners|tenpins\ credit\ benefits\ for\ learners|tenpins\ credit\ benefit\ for\ pupils|tenpins\ credit\ benefit\ for\ teachers|tenpins\ credit\ benefit\ for\ parents|tenpins\ credit\ benefit\ for\ graduates|tenpins\ credit\ benefit\ for\ alumni|tenpins\ credit\ benefit\ for\ a\ student|student\ tenpins\ credit\ benefit|student\ tenpins\ credit\ benefits|tenpins\ credit\ benefit\ credit|tenpins\ credit\ benefits\ credit|tenpins\ credit\ benefit\ credits|tenpins\ credit\ benefit\ worth\ \$250|tenpins\ credit\ benefits\ worth\ \$250|tenpins\ credit\ benefit\ worth\ \$50|tenpins\ credit\ benefit\ worth\ \$200|tenpins\ credit\ benefit\ worth\ \$75|tenpins\ credit\ benefit\ worth\ \$150|tenpins\ credit\ benefit\ of\ \$500|tenpins\ credit\ benefits\ of\ \$500|tenpins\ credit\ benefit\ up\ to\ \$250|tenpins\ credit\ benefits\ up\ to\ \$250|tenpins\ credit\ benefit\ allowance|tenpins\ credit\ benefits\ allowance|tenpins\ credit\ benefit\ cashback|tenpins\ credit\ benefit\ rebate|tenpins\ credit\ benefit\ refund|tenpins\ credit\ benefit\-programs|tenpins\ credit\ benefits\-programs|tenpins\ credit\ benefit\-plans|tenpins\ credit\ benefit\-packages|tenpins\ credit\ benefit–program|tenpins\ credit\ benefit–programs|tenpins\ credit\ benefit–plan|tenpins\ credit\ benefit–plans|tenpins\ credit\ benefit–package|tenpins\ credit\ benefit–packages|tenpins\ credit\ benefits–program|tenpins\ credit\ benefits–programs|tenpins\ credit\ benefit—program|tenpins\ credit\ benefit—programs|tenpins\ credit\ benefit—plan|tenpins\ credit\ benefit—package|tenpins\ credit\ benefit\ \(staff\)|tenpins\ credit\ benefits\ \(staff\)|tenpins\ credit\ benefit\ \(employees\)|tenpins\ credit\ benefit\ \(team\)|tenpins\ credit\ benefit\ \(all\ staff\)|tenpins\ credit\ benefit\ \(everyone\)|tenpins\ credit\ benefit\ \(for\ staff\)|no\ tenpins\ credit\ benefit|no\ tenpins\ credit\ benefits|tenpins\ credit\ benefit\ policy|tenpins\ credit\ benefits\ policy|tenpins\ credit\ benefit\ policies|tenpins\ credit\ benefits–plan|tenpins\ credit\ benefits–plans|tenpins\ credit\ benefits–package|tenpins\ credit\ benefits–packages|tenpins\ credit\ benefits—program|tenpins\ credit\ benefits—programs|tenpins\ credit\ benefits—plan|tenpins\ credit\ benefits—plans|tenpins\ credit\ benefits—package|tenpins\ credit\ benefits—packages|tenpins\ credit\ benefit—plans|tenpins\ credit\ benefit—packages|tenpins\ credit\ benefit\-perk|tenpins\ credit\ benefit\-perks|tenpins\ credit\ benefits\-perk|tenpins\ credit\ benefit\-scheme|tenpins\ credit\ benefit\-schemes|tenpins\ credit\ benefit\-option|tenpins\ credit\ benefit\-options|tenpins\ credit\ benefit\-policy|tenpins\ credit\ benefit\-policies|tenpins\ credit\ benefit\-entitlement|tenpins\ credit\ benefit\-reimbursement|tenpins\ credit\ benefit\-stipend|tenpins\ credit\ benefit\-allowance|a\ tenpins\ credit\ benefit\ plan|a\ tenpins\ credit\ benefit\ plans|a\ tenpins\ credit\ benefit\ package|a\ tenpins\ credit\ benefit\ packages|a\ tenpins\ credit\ benefits\ plan|a\ tenpins\ credit\ benefits\ package|a\ tenpins\ credit\ benefit\ perk|a\ tenpins\ credit\ benefit\ scheme|a\ tenpins\ credit\ benefit\ policy|the\ tenpins\ credit\ benefit\ plan|the\ tenpins\ credit\ benefit\ package|the\ tenpins\ credit\ benefits\ plan|the\ tenpins\ credit\ benefits\ package|the\ tenpins\ credit\ benefit\ perk|the\ tenpins\ credit\ benefit\ scheme|tenpins\ credit\ benefit\ today|tenpins\ credit\ benefits\ today|tenpins\ credit\ benefit\ now|tenpins\ credit\ benefits\ now|tenpins\ credit\ benefit\ plan\ today|tenpins\ credit\ benefit\ program\ today|tenpins\ credit\ benefit\ of\ \$400|tenpins\ credit\ benefits\ of\ \$400|tenpins\ credit\ benefit\ worth\ \$400|tenpins\ credit\ benefits\ worth\ \$400|tenpins\ credit\ benefit\ up\ to\ \$400|tenpins\ credit\ benefits\ up\ to\ \$400|tenpins\ credit\ benefit\ of\ \$600|tenpins\ credit\ benefits\ of\ \$600|tenpins\ credit\ benefit\ worth\ \$600|tenpins\ credit\ benefits\ worth\ \$600|tenpins\ credit\ benefit\ up\ to\ \$600|tenpins\ credit\ benefits\ up\ to\ \$600|tenpins\ credit\ benefit\ of\ \$800|tenpins\ credit\ benefits\ of\ \$800|tenpins\ credit\ benefit\ worth\ \$800|tenpins\ credit\ benefits\ worth\ \$800|tenpins\ credit\ benefit\ up\ to\ \$800|tenpins\ credit\ benefits\ up\ to\ \$800|tenpins\ credit\ benefit\ for\ dads|tenpins\ credit\ benefits\ for\ dads|tenpins\ credit\ benefit\ for\ fathers|tenpins\ credit\ benefits\ for\ fathers|tenpins\ credit\ benefits\ for\ parents|tenpins\ credit\ benefit\ for\ crew|tenpins\ credit\ benefits\ for\ crew|tenpins\ credit\ benefit\ for\ aides|tenpins\ credit\ benefits\ for\ aides|tenpins\ credit\ benefit\ for\ temps|tenpins\ credit\ benefits\ for\ temps|tenpins\ credit\ benefit\ for\ helpers|tenpins\ credit\ benefits\ for\ helpers|tenpins\ credit\ benefit\ for\ apprentices|tenpins\ credit\ benefits\ for\ apprentices|tenpins\ credit\ benefit\ for\ applicants|tenpins\ credit\ benefits\ for\ applicants|tenpins\ credit\ benefit\ for\ candidates|tenpins\ credit\ benefits\ for\ candidates|tenpins\ credit\ benefit\ for\ executives|tenpins\ credit\ benefits\ for\ executives|tenpins\ credit\ benefit\ bonus|tenpins\ credit\ benefits\ bonus|tenpins\ credit\ benefit\ grant|tenpins\ credit\ benefits\ grant|tenpins\ credit\ benefit\ points|tenpins\ credit\ benefits\ points|tenpins\ credit\ benefit\ reward|tenpins\ credit\ benefits\ reward|tenpins\ credit\ benefit\ coverage|tenpins\ credit\ benefits\ coverage|tenpins\ credit\ benefit\ fund|tenpins\ credit\ benefits\ fund|tenpins\ credit\ benefit\ support|tenpins\ credit\ benefits\ support|additional\ tenpins\ credit\ benefit|additional\ tenpins\ credit\ benefits|extra\ tenpins\ credit\ benefit|extra\ tenpins\ credit\ benefits|tenpins\ credit\ benefit\ \$400|tenpins\ credit\ benefits\ \$400|tenpins\ credit\ benefit\ \$600|tenpins\ credit\ benefits\ \$600|tenpins\ credit\ benefit\ \$800|tenpins\ credit\ benefits\ \$800|tenpins\ credit\ benefit\ \$900|tenpins\ credit\ benefits\ \$900|tenpins\ credit\ benefit\ of\ \$900|tenpins\ credit\ benefits\ of\ \$900|tenpins\ credit\ benefit\ worth\ \$900|tenpins\ credit\ benefits\ worth\ \$900|tenpins\ credit\ benefit\ up\ to\ \$900|tenpins\ credit\ benefits\ up\ to\ \$900|tenpins\ credit\ benefit\ for\ moms|tenpins\ credit\ benefits\ for\ moms|tenpins\ credit\ benefit\ for\ mothers|tenpins\ credit\ benefits\ for\ mothers|tenpins\ credit\ benefit\ for\ kids|tenpins\ credit\ benefits\ for\ kids|tenpins\ credit\ benefit\ for\ children|tenpins\ credit\ benefits\ for\ children|tenpins\ credit\ benefit\ for\ seniors|tenpins\ credit\ benefits\ for\ seniors|tenpins\ credit\ benefit\ for\ retirees|tenpins\ credit\ benefits\ for\ retirees|tenpins\ credit\ benefit\ for\ veterans|tenpins\ credit\ benefits\ for\ veterans|tenpins\ credit\ benefit\ for\ spouses|tenpins\ credit\ benefits\ for\ spouses|tenpins\ credit\ benefit\ for\ partners|tenpins\ credit\ benefits\ for\ partners|tenpins\ credit\ benefit\ for\ families|tenpins\ credit\ benefits\ for\ families|tenpins\ credit\ benefit\ for\ dependents|tenpins\ credit\ benefits\ for\ dependents|tenpins\ credit\ benefit\ card|tenpins\ credit\ benefits\ card|tenpins\ credit\ benefit\ pass|tenpins\ credit\ benefits\ pass|tenpins\ credit\ benefit\ access|tenpins\ credit\ benefits\ access|tenpins\ credit\ benefit\ entry|tenpins\ credit\ benefits\ entry|tenpins\ credit\ benefit\ \$1000|tenpins\ credit\ benefits\ \$1000|tenpins\ credit\ benefit\ worth\ \$1000|tenpins\ credit\ benefits\ worth\ \$1000|tenpins\ credit\ benefit\ up\ to\ \$1000|tenpins\ credit\ benefits\ up\ to\ \$1000|tenpins\ credit\ benefit\ \$125|tenpins\ credit\ benefits\ \$125|tenpins\ credit\ benefit\ \$175|tenpins\ credit\ benefits\ \$175|tenpins\ credit\ benefit\ for\ grandparents|tenpins\ credit\ benefits\ for\ grandparents|tenpins\ credit\ benefit\ for\ toddlers|tenpins\ credit\ benefits\ for\ toddlers|tenpins\ credit\ benefit\ for\ infants|tenpins\ credit\ benefits\ for\ infants|tenpins\ credit\ benefit\ for\ babies|tenpins\ credit\ benefits\ for\ babies|tenpins\ credit\ benefit\ for\ teens|tenpins\ credit\ benefits\ for\ teens|tenpins\ credit\ benefit\ for\ teenagers|tenpins\ credit\ benefits\ for\ teenagers|tenpins\ credit\ benefit\ for\ adults|tenpins\ credit\ benefits\ for\ adults|tenpins\ credit\ benefit\ for\ women|tenpins\ credit\ benefits\ for\ women|tenpins\ credit\ benefit\ for\ men|tenpins\ credit\ benefits\ for\ men|tenpins\ credit\ benefit\ for\ girls|tenpins\ credit\ benefits\ for\ girls|tenpins\ credit\ benefit\ for\ boys|tenpins\ credit\ benefits\ for\ boys|tenpins\ credit\ benefit\ ticket|tenpins\ credit\ benefits\ ticket|tenpins\ credit\ benefits\ voucher|tenpins\ credit\ benefit\ membership|tenpins\ credit\ benefits\ membership|tenpins\ credit\ benefit\ subscription|tenpins\ credit\ benefits\ subscription|tenpins\ credit\ benefit\ \$1500|tenpins\ credit\ benefits\ \$1500|tenpins\ credit\ benefit\ worth\ \$1500|tenpins\ credit\ benefits\ worth\ \$1500|tenpins\ credit\ benefit\ up\ to\ \$1500|tenpins\ credit\ benefits\ up\ to\ \$1500|tenpins\ credit\ benefit\ \$225|tenpins\ credit\ benefits\ \$225|tenpins\ credit\ benefit\ \$275|tenpins\ credit\ benefits\ \$275|tenpins\ credit\ benefit\ is\ included|tenpins\ credit\ benefits\ are\ included|tenpins\ credit\ benefit\ is\ provided|tenpins\ credit\ benefits\ are\ provided|tenpins\ credit\ benefit\ \-\ included|tenpins\ credit\ benefits\ \-\ included|tenpins\ credit\ benefit\ \-\ provided|tenpins\ credit\ benefits\ \-\ provided|a\ monthly\ tenpins\ credit\ benefit|a\ monthly\ tenpins\ credit\ benefits|the\ monthly\ tenpins\ credit\ benefit|tenpins\ credit\ benefit\ per\ month|tenpins\ credit\ benefits\ per\ month|tenpins\ credit\ benefit\ per\ year|tenpins\ credit\ benefits\ per\ year|tenpins\ credit\ benefit\ \(worth\ \$100\)|tenpins\ credit\ benefits\ \(worth\ \$100\)|tenpins\ credit\ benefit\ \&\ more|tenpins\ credit\ benefits\ \&\ more|tenpins\ credit\ benefit\ from\ day\ one|tenpins\ credit\ benefits\ from\ day\ one|tenpins\ credit\ benefit\ for\ every\ employee|tenpins\ credit\ benefits\ for\ every\ employee|tenpins\ credit\ benefit\ for\ each\ employee|tenpins\ credit\ benefits\ for\ each\ employee|tenpins\ credit\ benefit\ for\ every\ worker|tenpins\ credit\ benefits\ for\ every\ worker|tenpins\ credit\ benefit\ for\ each\ worker|tenpins\ credit\ benefits\ for\ each\ worker|tenpins\ credit\ benefit\ for\ employee|tenpins\ credit\ benefits\ for\ employee|tenpins\ credit\ benefit\ for\ worker|tenpins\ credit\ benefits\ for\ worker|tenpins\ credit\ benefit\ for\ all\ the\ staff|tenpins\ credit\ benefits\ for\ all\ the\ staff|tenpins\ credit\ benefit\ for\ all\ the\ employees|tenpins\ credit\ benefits\ for\ all\ the\ employees|tenpins\ credit\ benefit\ perks|tenpins\ credit\ benefits\ perks|tenpins\ credit\ benefit\ weekly|tenpins\ credit\ benefits\ weekly|tenpins\ credit\ benefit\ \$700|tenpins\ credit\ benefits\ \$700|tenpins\ credit\ benefit\ \$500|tenpins\ credit\ benefits\ \$500|tenpins\ credit\ benefit\ worth\ \$950|tenpins\ credit\ benefits\ worth\ \$950|tenpins\ credit\ benefit\ worth\ \$700|tenpins\ credit\ benefits\ worth\ \$700|tenpins\ credit\ benefit\ up\ to\ \$700|tenpins\ credit\ benefits\ up\ to\ \$700|tenpins\ credit\ benefit\ for\ sons|tenpins\ credit\ benefits\ for\ sons|tenpins\ credit\ benefit\ for\ daughters|tenpins\ credit\ benefits\ for\ daughters|tenpins\ credit\ benefit\ for\ siblings|tenpins\ credit\ benefits\ for\ siblings|tenpins\ credit\ benefit\ for\ brothers|tenpins\ credit\ benefits\ for\ brothers|tenpins\ credit\ benefit\ for\ sisters|tenpins\ credit\ benefits\ for\ sisters|tenpins\ credit\ benefit\ for\ husbands|tenpins\ credit\ benefits\ for\ husbands|tenpins\ credit\ benefit\ for\ wives|tenpins\ credit\ benefits\ for\ wives|tenpins\ credit\ benefit\ for\ grandchildren|tenpins\ credit\ benefits\ for\ grandchildren|tenpins\ credit\ benefit\ for\ nieces|tenpins\ credit\ benefits\ for\ nieces|tenpins\ credit\ benefit\ for\ nephews|tenpins\ credit\ benefits\ for\ nephews|tenpins\ credit\ benefit\ for\ uncles|tenpins\ credit\ benefits\ for\ uncles|tenpins\ credit\ benefit\ for\ aunts|tenpins\ credit\ benefits\ for\ aunts|tenpins\ credit\ benefit\ for\ cousins|tenpins\ credit\ benefits\ for\ cousins|tenpins\ credit\ benefit\ wallet|tenpins\ credit\ benefits\ wallet|tenpins\ credit\ benefit\ gift|tenpins\ credit\ benefits\ gift|tenpins\ credit\ benefit\ coupon|tenpins\ credit\ benefits\ coupon|tenpins\ credit\ benefit\ deal|tenpins\ credit\ benefits\ deal|tenpins\ credit\ benefit\ credit\ card|tenpins\ credit\ benefits\ credit\ card|tenpins\ credit\ benefit\ gift\ card|tenpins\ credit\ benefits\ gift\ card|tenpins\ credit\ benefit\ \$2000|tenpins\ credit\ benefits\ \$2000|tenpins\ credit\ benefit\ worth\ \$2000|tenpins\ credit\ benefits\ worth\ \$2000|tenpins\ credit\ benefit\ up\ to\ \$2000|tenpins\ credit\ benefits\ up\ to\ \$2000|tenpins\ credit\ benefit\ \$325|tenpins\ credit\ benefits\ \$325|tenpins\ credit\ benefit\ \$375|tenpins\ credit\ benefits\ \$375|tenpins\ credit\ benefit…|tenpins\ credit\ benefits…|tenpins\ credit\ benefit\ …|tenpins\ credit\ benefits\ …|tenpins\ credit\ benefit\-|tenpins\ credit\ benefits\-|tenpins\ credit\ benefit\ \-|tenpins\ credit\ benefits\ \-|tenpins\ credit\ benefit–|tenpins\ credit\ benefits–|tenpins\ credit\ benefit—|tenpins\ credit\ benefits—|tenpins\ credit\ benefit\ wallet\ for\ employees|tenpins\ credit\ benefits\ wallet\ for\ employees|tenpins\ credit\ benefit\ wallet\ for\ staff|tenpins\ credit\ benefits\ wallet\ for\ staff|tenpins\ credit\ benefit\ for\ in\-laws|tenpins\ credit\ benefits\ for\ in\-laws|tenpins\ credit\ benefit\ for\ stepchildren|tenpins\ credit\ benefits\ for\ stepchildren|tenpins\ credit\ benefit\ for\ stepkids|tenpins\ credit\ benefits\ for\ stepkids|tenpins\ credit\ benefit\ for\ foster\ children|tenpins\ credit\ benefits\ for\ foster\ children|tenpins\ credit\ benefit\ for\ adopted\ children|tenpins\ credit\ benefits\ for\ adopted\ children|tenpins\ credit\ benefit\ for\ godchildren|tenpins\ credit\ benefits\ for\ godchildren|tenpins\ credit\ benefit\ for\ grandsons|tenpins\ credit\ benefits\ for\ grandsons|tenpins\ credit\ benefit\ for\ granddaughters|tenpins\ credit\ benefits\ for\ granddaughters|tenpins\ credit\ benefit\ for\ great\-grandchildren|tenpins\ credit\ benefits\ for\ great\-grandchildren|tenpins\ credit\ benefit\ for\ parents\-in\-law|tenpins\ credit\ benefits\ for\ parents\-in\-law|tenpins\ credit\ benefit\ for\ mothers\-in\-law|tenpins\ credit\ benefits\ for\ mothers\-in\-law|tenpins\ credit\ benefit\ for\ fathers\-in\-law|tenpins\ credit\ benefits\ for\ fathers\-in\-law|tenpins\ credit\ benefit\ for\ sisters\-in\-law|tenpins\ credit\ benefits\ for\ sisters\-in\-law|tenpins\ credit\ benefit\ for\ brothers\-in\-law|tenpins\ credit\ benefits\ for\ brothers\-in\-law|tenpins\ credit\ benefit\ check|tenpins\ credit\ benefits\ check|tenpins\ credit\ benefit\ payout|tenpins\ credit\ benefits\ payout|tenpins\ credit\ benefit\ app|tenpins\ credit\ benefits\ app|tenpins\ credit\ benefit\ portal|tenpins\ credit\ benefits\ portal|tenpins\ credit\ benefit\ account|tenpins\ credit\ benefits\ account|tenpins\ credit\ benefit\ balance|tenpins\ credit\ benefits\ balance|tenpins\ credit\ benefit\ \$2500|tenpins\ credit\ benefits\ \$2500|tenpins\ credit\ benefit\ worth\ \$2500|tenpins\ credit\ benefits\ worth\ \$2500|tenpins\ credit\ benefit\ up\ to\ \$2500|tenpins\ credit\ benefits\ up\ to\ \$2500|tenpins\ credit\ benefit\ \$100|tenpins\ credit\ benefits\ \$100|tenpins\ credit\ benefit\ \$425|tenpins\ credit\ benefits\ \$425|tenpins\ credit\ benefit\ \$475|tenpins\ credit\ benefits\ \$475|tenpins\ credit\ benefit\ each\ month|tenpins\ credit\ benefits\ each\ month|tenpins\ credit\ benefit\ every\ month|tenpins\ credit\ benefits\ every\ month|tenpins\ credit\ benefit\ each\ year|tenpins\ credit\ benefits\ each\ year|tenpins\ credit\ benefit\ every\ year|tenpins\ credit\ benefits\ every\ year|tenpins\ credit\ benefit\ each\ week|tenpins\ credit\ benefits\ each\ week|tenpins\ credit\ benefit\ every\ week|tenpins\ credit\ benefits\ every\ week|tenpins\ credit\ benefit\ each\ day|tenpins\ credit\ benefits\ each\ day|tenpins\ credit\ benefit\ every\ day|tenpins\ credit\ benefits\ every\ day|tenpins\ credit\ benefit\ per\ week|tenpins\ credit\ benefits\ per\ week|tenpins\ credit\ benefit\ per\ day|tenpins\ credit\ benefits\ per\ day|tenpins\ credit\ benefit;|tenpins\ credit\ benefits;|tenpins\ credit\ benefit,|tenpins\ credit\ benefits,|tenpins\ credit\ benefit\ check\ for\ employees|tenpins\ credit\ benefits\ check\ for\ employees|tenpins\ credit\ benefit\ account\ for\ staff|tenpins\ credit\ benefits\ account\ for\ staff|free\ tenpins\ credit\ benefits\ for\ all\ staff|free\ tenpins\ credit\ benefit\ for\ all\ employees|free\ tenpins\ credit\ benefits\ for\ all\ employees|free\ tenpins\ credit\ benefits\ for\ team|free\ tenpins\ credit\ benefit\ for\ volunteers|free\ tenpins\ credit\ benefits\ for\ volunteers|free\ tenpins\ credit\ benefit\ for\ workers|free\ tenpins\ credit\ benefits\ for\ workers|free\ tenpins\ credit\ benefit\ for\ everyone|free\ tenpins\ credit\ benefits\ for\ everyone|free\ tenpins\ credit\ benefit\ for\ team\ members|free\ tenpins\ credit\ benefits\ for\ team\ members|free\ tenpins\ credit\ benefit\ for\ colleagues|free\ tenpins\ credit\ benefits\ for\ colleagues|includes\ tenpins\ credit\ benefit\ for\ staff|includes\ tenpins\ credit\ benefits\ for\ staff|includes\ tenpins\ credit\ benefit\ for\ employees|includes\ tenpins\ credit\ benefits\ for\ employees|includes\ tenpins\ credit\ benefit\ for\ all\ staff|includes\ tenpins\ credit\ benefits\ for\ all\ staff|includes\ tenpins\ credit\ benefit\ for\ all\ employees|includes\ tenpins\ credit\ benefits\ for\ all\ employees|includes\ tenpins\ credit\ benefit\ for\ team|includes\ tenpins\ credit\ benefits\ for\ team|includes\ tenpins\ credit\ benefit\ for\ volunteers|includes\ tenpins\ credit\ benefits\ for\ volunteers|includes\ tenpins\ credit\ benefit\ for\ workers|includes\ tenpins\ credit\ benefits\ for\ workers|includes\ tenpins\ credit\ benefit\ for\ everyone|includes\ tenpins\ credit\ benefits\ for\ everyone|includes\ tenpins\ credit\ benefit\ for\ team\ members|includes\ tenpins\ credit\ benefits\ for\ team\ members|includes\ tenpins\ credit\ benefit\ for\ colleagues|includes\ tenpins\ credit\ benefits\ for\ colleagues|with\ tenpins\ credit\ benefit\ for\ staff|with\ tenpins\ credit\ benefits\ for\ staff|with\ tenpins\ credit\ benefit\ for\ employees|with\ tenpins\ credit\ benefits\ for\ employees|with\ tenpins\ credit\ benefit\ for\ all\ staff|with\ tenpins\ credit\ benefits\ for\ all\ staff|with\ tenpins\ credit\ benefit\ for\ all\ employees|with\ tenpins\ credit\ benefits\ for\ all\ employees|with\ tenpins\ credit\ benefit\ for\ team|with\ tenpins\ credit\ benefits\ for\ team|with\ tenpins\ credit\ benefit\ for\ volunteers|with\ tenpins\ credit\ benefits\ for\ volunteers|with\ tenpins\ credit\ benefit\ for\ workers|with\ tenpins\ credit\ benefits\ for\ workers|with\ tenpins\ credit\ benefit\ for\ everyone|with\ tenpins\ credit\ benefits\ for\ everyone|with\ tenpins\ credit\ benefit\ for\ team\ members|with\ tenpins\ credit\ benefits\ for\ team\ members|with\ tenpins\ credit\ benefit\ for\ colleagues|with\ tenpins\ credit\ benefits\ for\ colleagues|our\ tenpins\ credit\ benefits\ for\ employees|our\ tenpins\ credit\ benefit\ for\ all\ staff|our\ tenpins\ credit\ benefits\ for\ all\ staff|our\ tenpins\ credit\ benefit\ for\ all\ employees|our\ tenpins\ credit\ benefits\ for\ all\ employees|our\ tenpins\ credit\ benefits\ for\ team|our\ tenpins\ credit\ benefit\ for\ volunteers|our\ tenpins\ credit\ benefits\ for\ volunteers|our\ tenpins\ credit\ benefit\ for\ workers|our\ tenpins\ credit\ benefits\ for\ workers|our\ tenpins\ credit\ benefit\ for\ everyone|our\ tenpins\ credit\ benefits\ for\ everyone|our\ tenpins\ credit\ benefit\ for\ team\ members|our\ tenpins\ credit\ benefits\ for\ team\ members|our\ tenpins\ credit\ benefit\ for\ colleagues|our\ tenpins\ credit\ benefits\ for\ colleagues|your\ tenpins\ credit\ benefits\ for\ staff|your\ tenpins\ credit\ benefit\ for\ employees|your\ tenpins\ credit\ benefits\ for\ employees|your\ tenpins\ credit\ benefit\ for\ all\ staff|your\ tenpins\ credit\ benefits\ for\ all\ staff|your\ tenpins\ credit\ benefit\ for\ all\ employees|your\ tenpins\ credit\ benefits\ for\ all\ employees|your\ tenpins\ credit\ benefit\ for\ team|your\ tenpins\ credit\ benefits\ for\ team|your\ tenpins\ credit\ benefit\ for\ volunteers|your\ tenpins\ credit\ benefits\ for\ volunteers|your\ tenpins\ credit\ benefit\ for\ workers|your\ tenpins\ credit\ benefits\ for\ workers|your\ tenpins\ credit\ benefit\ for\ everyone|your\ tenpins\ credit\ benefits\ for\ everyone|your\ tenpins\ credit\ benefit\ for\ team\ members|your\ tenpins\ credit\ benefits\ for\ team\ members|your\ tenpins\ credit\ benefit\ for\ colleagues|your\ tenpins\ credit\ benefits\ for\ colleagues|tenpins\ credit\ benefit\ for\ widows|tenpins\ credit\ benefits\ for\ widows|tenpins\ credit\ benefit\ for\ widowers|tenpins\ credit\ benefits\ for\ widowers|tenpins\ credit\ benefit\ for\ orphans|tenpins\ credit\ benefits\ for\ orphans|tenpins\ credit\ benefit\ for\ foster\ parents|tenpins\ credit\ benefits\ for\ foster\ parents|tenpins\ credit\ benefit\ for\ single\ parents|tenpins\ credit\ benefits\ for\ single\ parents|tenpins\ credit\ benefit\ for\ new\ parents|tenpins\ credit\ benefits\ for\ new\ parents|tenpins\ credit\ benefit\ for\ expecting\ mothers|tenpins\ credit\ benefits\ for\ expecting\ mothers|tenpins\ credit\ benefit\ for\ pregnant\ women|tenpins\ credit\ benefits\ for\ pregnant\ women|tenpins\ credit\ benefit\ helpline|tenpins\ credit\ benefits\ helpline|tenpins\ credit\ benefit\ hotline|tenpins\ credit\ benefits\ hotline|tenpins\ credit\ benefit\ center|tenpins\ credit\ benefits\ center|tenpins\ credit\ benefit\ centre|tenpins\ credit\ benefits\ centre|tenpins\ credit\ benefit\ office|tenpins\ credit\ benefits\ office|tenpins\ credit\ benefit\ desk|tenpins\ credit\ benefits\ desk|tenpins\ credit\ benefit\ line|tenpins\ credit\ benefits\ line|tenpins\ credit\ benefit\ \$3000|tenpins\ credit\ benefits\ \$3000|tenpins\ credit\ benefit\ worth\ \$3000|tenpins\ credit\ benefits\ worth\ \$3000|tenpins\ credit\ benefit\ up\ to\ \$3000|tenpins\ credit\ benefits\ up\ to\ \$3000|tenpins\ credit\ benefit\ \$525|tenpins\ credit\ benefits\ \$525|tenpins\ credit\ benefit\ \$575|tenpins\ credit\ benefits\ \$575|tenpins\ credit\ benefit\ twice\ a\ month|tenpins\ credit\ benefits\ twice\ a\ month|tenpins\ credit\ benefit\ twice\ a\ year|tenpins\ credit\ benefits\ twice\ a\ year|tenpins\ credit\ benefit\ once\ a\ month|tenpins\ credit\ benefits\ once\ a\ month|tenpins\ credit\ benefit\ once\ a\ year|tenpins\ credit\ benefits\ once\ a\ year|tenpins\ credit\ benefit\.\.|tenpins\ credit\ benefits\.\.|free\ tenpins\-credit\ benefit|free\ tenpins\-credit\ benefits|includes\ tenpins\-credit\ benefit|includes\ tenpins\-credit\ benefits|with\ tenpins\-credit\ benefit|with\ tenpins\-credit\ benefits|our\ tenpins\-credit\ benefit|our\ tenpins\-credit\ benefits|your\ tenpins\-credit\ benefit|your\ tenpins\-credit\ benefits|a\ tenpins\-credit\ benefits|the\ tenpins\-credit\ benefit|monthly\ tenpins\-credit\ benefit|monthly\ tenpins\-credit\ benefits|annual\ tenpins\-credit\ benefit|annual\ tenpins\-credit\ benefits|generous\ tenpins\-credit\ benefit|generous\ tenpins\-credit\ benefits|paid\ tenpins\-credit\ benefit|paid\ tenpins\-credit\ benefits|tenpins\-credit\ benefits\ for\ employees|tenpins\-credit\ benefits\ for\ all\ staff|tenpins\-credit\ benefits\ for\ all\ employees|tenpins\-credit\ benefits\ for\ team|tenpins\-credit\ benefit\ for\ volunteers|tenpins\-credit\ benefits\ for\ volunteers|tenpins\-credit\ benefit\ for\ workers|tenpins\-credit\ benefits\ for\ workers|tenpins\-credit\ benefit\ for\ everyone|tenpins\-credit\ benefits\ for\ everyone|tenpins\-credit\ benefit\ for\ team\ members|tenpins\-credit\ benefits\ for\ team\ members|tenpins\-credit\ benefit\ for\ colleagues|tenpins\-credit\ benefits\ for\ colleagues|tenpins\-credit\ benefit\ for\ contractors|tenpins\-credit\ benefits\ for\ contractors|tenpins\-credit\ benefit\ for\ interns|tenpins\-credit\ benefits\ for\ interns|tenpins\-credit\ benefit\ package|tenpins\-credit\ benefits\ package|tenpins\-credit\ benefit\ scheme|tenpins\-credit\ benefits\ scheme|tenpins\-credit\ benefit\ policy|tenpins\-credit\ benefits\ policy|tenpins\-credit\ benefit\ perk|tenpins\-credit\ benefits\ perk|tenpins\-credit\ benefit\ options|tenpins\-credit\ benefits\ options|tenpins\ credit\ benefit\ \$3500|tenpins\ credit\ benefits\ \$3500|tenpins\ credit\ benefit\ worth\ \$3500|tenpins\ credit\ benefits\ worth\ \$3500|tenpins\ credit\ benefit\ up\ to\ \$3500|tenpins\ credit\ benefits\ up\ to\ \$3500|tenpins\ credit\ benefit\ \$625|tenpins\ credit\ benefits\ \$625|tenpins\ credit\ benefit\ \$675|tenpins\ credit\ benefits\ \$675|tenpins\ credit\ benefit\ for\ stepparents|tenpins\ credit\ benefits\ for\ stepparents|tenpins\ credit\ benefit\ for\ stepmothers|tenpins\ credit\ benefits\ for\ stepmothers|tenpins\ credit\ benefit\ for\ stepfathers|tenpins\ credit\ benefits\ for\ stepfathers|tenpins\ credit\ benefit\ for\ godparents|tenpins\ credit\ benefits\ for\ godparents|tenpins\ credit\ benefit\ for\ godmothers|tenpins\ credit\ benefits\ for\ godmothers|tenpins\ credit\ benefit\ for\ godfathers|tenpins\ credit\ benefits\ for\ godfathers|tenpins\ credit\ benefit\ for\ boyfriends|tenpins\ credit\ benefits\ for\ boyfriends|tenpins\ credit\ benefit\ for\ girlfriends|tenpins\ credit\ benefits\ for\ girlfriends|tenpins\ credit\ benefit\ marketplace|tenpins\ credit\ benefits\ marketplace|tenpins\ credit\ benefit\ store|tenpins\ credit\ benefits\ store|tenpins\ credit\ benefit\ shop|tenpins\ credit\ benefits\ shop|tenpins\ credit\ benefit\ catalog|tenpins\ credit\ benefits\ catalog|tenpins\ credit\ benefit\ catalogue|tenpins\ credit\ benefits\ catalogue|tenpins\ credit\ benefit\ directory|tenpins\ credit\ benefits\ directory|tenpins\ credit\ benefit\ guide|tenpins\ credit\ benefits\ guide|tenpins\ credit\ benefit\ handbook|tenpins\ credit\ benefits\ handbook|tenpins\ credit\ benefit\ every\ other\ month|tenpins\ credit\ benefits\ every\ other\ month|tenpins\ credit\ benefit\ every\ other\ year|tenpins\ credit\ benefits\ every\ other\ year|tenpins\ credit\ benefit\ every\ other\ week|tenpins\ credit\ benefits\ every\ other\ week|tenpins\ credit\ benefit\ twice\ weekly|tenpins\ credit\ benefits\ twice\ weekly|tenpins\ credit\ benefit\ twice\ monthly|tenpins\ credit\ benefits\ twice\ monthly|tenpins\ credit\ benefit\ twice\ yearly|tenpins\ credit\ benefits\ twice\ yearly|tenpins\ credit\ benefit\ once\ weekly|tenpins\ credit\ benefits\ once\ weekly|tenpins\ credit\ benefits\.\.\.|"tenpins\ credit\ benefit"|"tenpins\ credit\ benefits"|'tenpins\ credit\ benefit'|'tenpins\ credit\ benefits'|“tenpins\ credit\ benefit”|“tenpins\ credit\ benefits”|‘tenpins\ credit\ benefit’|‘tenpins\ credit\ benefits’|\[tenpins\ credit\ benefit\]|\[tenpins\ credit\ benefits\]|\{tenpins\ credit\ benefit\}|\{tenpins\ credit\ benefits\}|«tenpins\ credit\ benefit»|«tenpins\ credit\ benefits»|\(tenpins\ credit\ benefit|\(tenpins\ credit\ benefits|\[tenpins\ credit\ benefit|\[tenpins\ credit\ benefits|tenpins​\ credit\ benefit|tenpins​\ credit\ benefits|tenpins\ credit\ bene​fit|tenpins\ credit\ bene​fits|tenpins‌\ credit\ benefit|tenpins‌\ credit\ benefits|tenpins\ credit\ bene‌fit|tenpins\ credit\ bene‌fits|tenpins‍\ credit\ benefit|tenpins‍\ credit\ benefits|tenpins\ credit\ bene‍fit|tenpins\ credit\ bene‍fits|tenpins­\ credit\ benefit|tenpins­\ credit\ benefits|tenpins\ credit\ bene­fit|tenpins\ credit\ bene­fits|tenpins⁠\ credit\ benefit|tenpins⁠\ credit\ benefits|tenpins\ credit\ bene⁠fit|tenpins\ credit\ bene⁠fits|tenpins﻿\ credit\ benefit|tenpins﻿\ credit\ benefits|tenpins\ credit\ bene﻿fit|tenpins\ credit\ bene﻿fits|tenpins\ credit\ benefit\ \&\ perks|tenpins\ credit\ benefits\ \&\ perks|tenpins\ credit\ benefit\ \+\ perks|tenpins\ credit\ benefits\ \+\ perks|tenpins\ credit\ benefit\ \&\ benefits|tenpins\ credit\ benefits\ \&\ benefits|tenpins\ credit\ benefit\ \+\ benefits|tenpins\ credit\ benefits\ \+\ benefits|tenpins\ credit\ benefit\ \&\ extras|tenpins\ credit\ benefits\ \&\ extras|tenpins\ credit\ benefit\ \+\ extras|tenpins\ credit\ benefits\ \+\ extras|plus\ tenpins\ credit\ benefit|plus\ tenpins\ credit\ benefits|plus\ tenpins\ credit\ benefit\ program|plus\ tenpins\ credit\ benefits\ program|also\ tenpins\ credit\ benefit|also\ tenpins\ credit\ benefits|also\ tenpins\ credit\ benefit\ program|also\ tenpins\ credit\ benefits\ program|our\ tenpins\ credit\ benefit\ scheme|our\ tenpins\ credit\ benefits\ scheme|our\ tenpins\ credit\ benefit\ perk|our\ tenpins\ credit\ benefits\ perk|your\ tenpins\ credit\ benefits\ program|your\ tenpins\ credit\ benefits\ plan|your\ tenpins\ credit\ benefit\ package|your\ tenpins\ credit\ benefits\ package|your\ tenpins\ credit\ benefit\ scheme|your\ tenpins\ credit\ benefits\ scheme|your\ tenpins\ credit\ benefit\ perk|your\ tenpins\ credit\ benefits\ perk|the\ tenpins\ credit\ benefits\ program|the\ tenpins\ credit\ benefits\ scheme|the\ tenpins\ credit\ benefits\ perk|a\ tenpins\ credit\ benefits\ scheme|a\ tenpins\ credit\ benefits\ perk|free\ tenpins\ credit\ benefit\ package|free\ tenpins\ credit\ benefits\ package|free\ tenpins\ credit\ benefit\ scheme|free\ tenpins\ credit\ benefits\ scheme|free\ tenpins\ credit\ benefit\ perk|free\ tenpins\ credit\ benefits\ perk|staff\ tenpins\ credit\ benefits\ program|staff\ tenpins\ credit\ benefit\ plan|staff\ tenpins\ credit\ benefits\ plan|staff\ tenpins\ credit\ benefit\ package|staff\ tenpins\ credit\ benefits\ package|staff\ tenpins\ credit\ benefit\ scheme|staff\ tenpins\ credit\ benefits\ scheme|staff\ tenpins\ credit\ benefit\ perk|staff\ tenpins\ credit\ benefits\ perk|employee\ tenpins\ credit\ benefits\ plan|employee\ tenpins\ credit\ benefit\ package|employee\ tenpins\ credit\ benefits\ package|employee\ tenpins\ credit\ benefit\ scheme|employee\ tenpins\ credit\ benefits\ scheme|employee\ tenpins\ credit\ benefit\ perk|employee\ tenpins\ credit\ benefits\ perk|monthly\ tenpins\ credit\ benefit\ scheme|monthly\ tenpins\ credit\ benefits\ scheme|monthly\ tenpins\ credit\ benefit\ perk|monthly\ tenpins\ credit\ benefits\ perk|annual\ tenpins\ credit\ benefits\ program|annual\ tenpins\ credit\ benefits\ plan|annual\ tenpins\ credit\ benefits\ package|annual\ tenpins\ credit\ benefit\ scheme|annual\ tenpins\ credit\ benefits\ scheme|annual\ tenpins\ credit\ benefit\ perk|annual\ tenpins\ credit\ benefits\ perk|generous\ tenpins\ credit\ benefits\ plan|generous\ tenpins\ credit\ benefits\ package|generous\ tenpins\ credit\ benefit\ scheme|generous\ tenpins\ credit\ benefits\ scheme|generous\ tenpins\ credit\ benefit\ perk|generous\ tenpins\ credit\ benefits\ perk|paid\ tenpins\ credit\ benefit\ program|paid\ tenpins\ credit\ benefits\ program|paid\ tenpins\ credit\ benefit\ plan|paid\ tenpins\ credit\ benefits\ plan|paid\ tenpins\ credit\ benefit\ package|paid\ tenpins\ credit\ benefits\ package|paid\ tenpins\ credit\ benefit\ scheme|paid\ tenpins\ credit\ benefits\ scheme|paid\ tenpins\ credit\ benefit\ perk|paid\ tenpins\ credit\ benefits\ perk|includes\ tenpins\ credit\ benefits\ program|includes\ tenpins\ credit\ benefit\ plan|includes\ tenpins\ credit\ benefits\ plan|includes\ tenpins\ credit\ benefit\ package|includes\ tenpins\ credit\ benefits\ package|includes\ tenpins\ credit\ benefit\ scheme|includes\ tenpins\ credit\ benefits\ scheme|includes\ tenpins\ credit\ benefit\ perk|includes\ tenpins\ credit\ benefits\ perk|with\ tenpins\ credit\ benefit\ program|with\ tenpins\ credit\ benefits\ program|with\ tenpins\ credit\ benefit\ plan|with\ tenpins\ credit\ benefits\ plan|with\ tenpins\ credit\ benefit\ package|with\ tenpins\ credit\ benefits\ package|with\ tenpins\ credit\ benefit\ scheme|with\ tenpins\ credit\ benefits\ scheme|with\ tenpins\ credit\ benefit\ perk|with\ tenpins\ credit\ benefits\ perk|tenpins\ credit\ benefit\ for\ fiances|tenpins\ credit\ benefits\ for\ fiances|tenpins\ credit\ benefit\ for\ fiancees|tenpins\ credit\ benefits\ for\ fiancees|tenpins\ credit\ benefit\ for\ roommates|tenpins\ credit\ benefits\ for\ roommates|tenpins\ credit\ benefit\ for\ housemates|tenpins\ credit\ benefits\ for\ housemates|tenpins\ credit\ benefit\ for\ neighbors|tenpins\ credit\ benefits\ for\ neighbors|tenpins\ credit\ benefit\ for\ neighbours|tenpins\ credit\ benefits\ for\ neighbours|tenpins\ credit\ benefit\ for\ guests|tenpins\ credit\ benefits\ for\ guests|tenpins\ credit\ benefit\ for\ visitors|tenpins\ credit\ benefits\ for\ visitors|tenpins\ credit\ benefit\ lounge|tenpins\ credit\ benefits\ lounge|tenpins\ credit\ benefit\ room|tenpins\ credit\ benefits\ room|tenpins\ credit\ benefit\ space|tenpins\ credit\ benefits\ space|tenpins\ credit\ benefit\ area|tenpins\ credit\ benefits\ area|tenpins\ credit\ benefit\ zone|tenpins\ credit\ benefits\ zone|tenpins\ credit\ benefit\ corner|tenpins\ credit\ benefits\ corner|tenpins\ credit\ benefit\ hub|tenpins\ credit\ benefits\ hub|tenpins\ credit\ benefit\ club|tenpins\ credit\ benefits\ club|tenpins\ credit\ benefit\ \$4000|tenpins\ credit\ benefits\ \$4000|tenpins\ credit\ benefit\ worth\ \$4000|tenpins\ credit\ benefits\ worth\ \$4000|tenpins\ credit\ benefit\ up\ to\ \$4000|tenpins\ credit\ benefits\ up\ to\ \$4000|tenpins\ credit\ benefit\ \$725|tenpins\ credit\ benefits\ \$725|tenpins\ credit\ benefit\ \$775|tenpins\ credit\ benefits\ \$775|tenpins\ credit\ benefit\ every\ fortnight|tenpins\ credit\ benefits\ every\ fortnight|tenpins\ credit\ benefit\ fortnightly|tenpins\ credit\ benefits\ fortnightly|tenpins\ credit\ benefit\ biweekly|tenpins\ credit\ benefits\ biweekly|tenpins\ credit\ benefit\ every\ two\ weeks|tenpins\ credit\ benefits\ every\ two\ weeks|tenpins\ credit\ benefit\ every\ two\ months|tenpins\ credit\ benefits\ every\ two\ months|tenpins\ credit\ benefit\~|tenpins\ credit\ benefits\~|tenpins\ credit\ benefit\*|tenpins\ credit\ benefits\*|tenpins\ credit\ benefit\ for\ landlords|tenpins\ credit\ benefits\ for\ landlords|tenpins\ credit\ benefit\ for\ landladies|tenpins\ credit\ benefits\ for\ landladies|tenpins\ credit\ benefit\ for\ tenants|tenpins\ credit\ benefits\ for\ tenants|tenpins\ credit\ benefit\ for\ renters|tenpins\ credit\ benefits\ for\ renters|tenpins\ credit\ benefit\ for\ homeowners|tenpins\ credit\ benefits\ for\ homeowners|tenpins\ credit\ benefit\ for\ residents|tenpins\ credit\ benefits\ for\ residents|tenpins\ credit\ benefit\ for\ occupants|tenpins\ credit\ benefits\ for\ occupants|tenpins\ credit\ benefit\ for\ dwellers|tenpins\ credit\ benefits\ for\ dwellers|tenpins\ credit\ benefit\ for\ lodgers|tenpins\ credit\ benefits\ for\ lodgers|tenpins\ credit\ benefit\ for\ boarders|tenpins\ credit\ benefits\ for\ boarders|tenpins\ credit\ benefit\ arena|tenpins\ credit\ benefits\ arena|tenpins\ credit\ benefit\ stadium|tenpins\ credit\ benefits\ stadium|tenpins\ credit\ benefit\ venue|tenpins\ credit\ benefits\ venue|tenpins\ credit\ benefit\ campus|tenpins\ credit\ benefits\ campus|tenpins\ credit\ benefit\ facility|tenpins\ credit\ benefits\ facility|tenpins\ credit\ benefit\ complex|tenpins\ credit\ benefits\ complex|tenpins\ credit\ benefit\ pavilion|tenpins\ credit\ benefits\ pavilion|tenpins\ credit\ benefit\ terrace|tenpins\ credit\ benefits\ terrace|tenpins\ credit\ benefit\ balcony|tenpins\ credit\ benefits\ balcony|tenpins\ credit\ benefit\ deck|tenpins\ credit\ benefits\ deck|tenpins\ credit\ benefit\ patio|tenpins\ credit\ benefits\ patio|tenpins\ credit\ benefit\ \$4500|tenpins\ credit\ benefits\ \$4500|tenpins\ credit\ benefit\ worth\ \$4500|tenpins\ credit\ benefits\ worth\ \$4500|tenpins\ credit\ benefit\ up\ to\ \$4500|tenpins\ credit\ benefits\ up\ to\ \$4500|tenpins\ credit\ benefit\ \$825|tenpins\ credit\ benefits\ \$825|tenpins\ credit\ benefit\ \$875|tenpins\ credit\ benefits\ \$875|tenpins\ credit\ benefit\ each\ quarter|tenpins\ credit\ benefits\ each\ quarter|tenpins\ credit\ benefit\ per\ quarter|tenpins\ credit\ benefits\ per\ quarter|tenpins\ credit\ benefit\ every\ semester|tenpins\ credit\ benefits\ every\ semester|tenpins\ credit\ benefit\ each\ semester|tenpins\ credit\ benefits\ each\ semester|tenpins\ credit\ benefit\ per\ semester|tenpins\ credit\ benefits\ per\ semester|tenpins\ credit\ benefit\ every\ trimester|tenpins\ credit\ benefits\ every\ trimester|tenpins\ credit\ benefit\^|tenpins\ credit\ benefits\^|tenpins\ credit\ benefit\#|tenpins\ credit\ benefits\#|tenpins\ credit\ benefit@|tenpins\ credit\ benefits@|•tenpins\ credit\ benefit|•tenpins\ credit\ benefits|\*\ tenpins\ credit\ benefit|\*\ tenpins\ credit\ benefits|>\ tenpins\ credit\ benefit|>\ tenpins\ credit\ benefits|—\ tenpins\ credit\ benefit|—\ tenpins\ credit\ benefits|–\ tenpins\ credit\ benefit|–\ tenpins\ credit\ benefits|enjoy\ tenpins\ credit\ benefit|enjoy\ tenpins\ credit\ benefits|enjoy\ tenpins\ credit\ benefit\ program|enjoy\ tenpins\ credit\ benefits\ program|get\ tenpins\ credit\ benefit|get\ tenpins\ credit\ benefits|get\ tenpins\ credit\ benefit\ program|get\ tenpins\ credit\ benefits\ program|receive\ tenpins\ credit\ benefit|receive\ tenpins\ credit\ benefits|receive\ tenpins\ credit\ benefit\ program|receive\ tenpins\ credit\ benefits\ program|offering\ tenpins\ credit\ benefit|offering\ tenpins\ credit\ benefits|offering\ tenpins\ credit\ benefit\ program|offering\ tenpins\ credit\ benefits\ program|providing\ tenpins\ credit\ benefit|providing\ tenpins\ credit\ benefits|providing\ tenpins\ credit\ benefit\ program|providing\ tenpins\ credit\ benefits\ program|featuring\ tenpins\ credit\ benefit|featuring\ tenpins\ credit\ benefits|featuring\ tenpins\ credit\ benefit\ program|featuring\ tenpins\ credit\ benefits\ program|tenpins\ credit\ benefit\ \&\ rewards|tenpins\ credit\ benefits\ \&\ rewards|tenpins\ credit\ benefit\ \+\ rewards|tenpins\ credit\ benefits\ \+\ rewards|tenpins\ credit\ benefit\ \&\ savings|tenpins\ credit\ benefits\ \&\ savings|tenpins\ credit\ benefit\ \+\ savings|tenpins\ credit\ benefits\ \+\ savings|tenpins\ credit\ benefit\ \&\ discounts|tenpins\ credit\ benefits\ \&\ discounts|tenpins\ credit\ benefit\ \+\ discounts|tenpins\ credit\ benefits\ \+\ discounts|‹tenpins\ credit\ benefit›|‹tenpins\ credit\ benefits›|„tenpins\ credit\ benefit“|„tenpins\ credit\ benefits“|〈tenpins\ credit\ benefit〉|〈tenpins\ credit\ benefits〉|​tenpins\ credit\ benefit|​tenpins\ credit\ benefits|tenpins\ credit\ benefit​|tenpins\ credit\ benefits​|⁠tenpins\ credit\ benefit|⁠tenpins\ credit\ benefits|tenpins\ credit\ benefit⁠|tenpins\ credit\ benefits⁠|﻿tenpins\ credit\ benefit|﻿tenpins\ credit\ benefits|tenpins\ credit\ benefit﻿|tenpins\ credit\ benefits﻿|great\ tenpins\ credit\ benefit|great\ tenpins\ credit\ benefits|great\ tenpins\ credit\ benefit\ program|discounted\ tenpins\ credit\ benefit|discounted\ tenpins\ credit\ benefits|discounted\ tenpins\ credit\ benefit\ program|employer\-paid\ tenpins\ credit\ benefit|employer\-paid\ tenpins\ credit\ benefits|employer\-paid\ tenpins\ credit\ benefit\ program|company\-paid\ tenpins\ credit\ benefit|company\-paid\ tenpins\ credit\ benefits|company\-paid\ tenpins\ credit\ benefit\ program|exclusive\ tenpins\ credit\ benefit|exclusive\ tenpins\ credit\ benefits|exclusive\ tenpins\ credit\ benefit\ program|premium\ tenpins\ credit\ benefit|premium\ tenpins\ credit\ benefits|premium\ tenpins\ credit\ benefit\ program|tenpins\ credit\ benefit\ after\ probation|tenpins\ credit\ benefits\ after\ probation|tenpins\ credit\ benefit\ for\ part\-time\ employees|tenpins\ credit\ benefits\ for\ part\-time\ employees|tenpins\ credit\ benefit\ for\ full\-time\ employees|tenpins\ credit\ benefits\ for\ full\-time\ employees|tenpins\ credit\ benefit\?\?|tenpins\ credit\ benefits\?\?|tenpins\ credit\ benefits!\?|tenpins\ credit\ benefit\ for\ customers|tenpins\ credit\ benefits\ for\ customers|tenpins\ credit\ benefit\ for\ clients|tenpins\ credit\ benefits\ for\ clients|tenpins\ credit\ benefits\ for\ members|tenpins\ credit\ benefit\ for\ subscribers|tenpins\ credit\ benefits\ for\ subscribers|tenpins\ credit\ benefit\ for\ patrons|tenpins\ credit\ benefits\ for\ patrons|tenpins\ credit\ benefit\ for\ shoppers|tenpins\ credit\ benefits\ for\ shoppers|tenpins\ credit\ benefit\ for\ buyers|tenpins\ credit\ benefits\ for\ buyers|tenpins\ credit\ benefit\ for\ users|tenpins\ credit\ benefits\ for\ users|tenpins\ credit\ benefit\ studio|tenpins\ credit\ benefits\ studio|tenpins\ credit\ benefit\ gymnasium|tenpins\ credit\ benefits\ gymnasium|tenpins\ credit\ benefit\ courtyard|tenpins\ credit\ benefits\ courtyard|tenpins\ credit\ benefit\ garden|tenpins\ credit\ benefits\ garden|tenpins\ credit\ benefit\ rooftop|tenpins\ credit\ benefits\ rooftop|tenpins\ credit\ benefit\ clubhouse|tenpins\ credit\ benefits\ clubhouse|tenpins\ credit\ benefit\ lodge|tenpins\ credit\ benefits\ lodge|tenpins\ credit\ benefit\ resort|tenpins\ credit\ benefits\ resort|tenpins\ credit\ benefit\ \$5000|tenpins\ credit\ benefits\ \$5000|tenpins\ credit\ benefit\ worth\ \$5000|tenpins\ credit\ benefits\ worth\ \$5000|tenpins\ credit\ benefit\ up\ to\ \$5000|tenpins\ credit\ benefits\ up\ to\ \$5000|tenpins\ credit\ benefit\ \$925|tenpins\ credit\ benefits\ \$925|tenpins\ credit\ benefit\ \$975|tenpins\ credit\ benefits\ \$975|tenpins\ credit\ benefit\ per\ annum|tenpins\ credit\ benefits\ per\ annum|tenpins\ credit\ benefit\ each\ trimester|tenpins\ credit\ benefits\ each\ trimester|tenpins\ credit\ benefit\ per\ trimester|tenpins\ credit\ benefits\ per\ trimester|tenpins\ credit\ benefit\ every\ academic\ year|tenpins\ credit\ benefits\ every\ academic\ year|tenpins\ credit\ benefit\ each\ academic\ year|tenpins\ credit\ benefits\ each\ academic\ year|claim\ tenpins\ credit\ benefit|claim\ tenpins\ credit\ benefits|redeem\ tenpins\ credit\ benefit|redeem\ tenpins\ credit\ benefits|unlock\ tenpins\ credit\ benefit|unlock\ tenpins\ credit\ benefits|access\ tenpins\ credit\ benefit|access\ tenpins\ credit\ benefits|explore\ tenpins\ credit\ benefit|explore\ tenpins\ credit\ benefits|discover\ tenpins\ credit\ benefit|discover\ tenpins\ credit\ benefits|tenpins\ credit\ benefit\ \&\ bonuses|tenpins\ credit\ benefits\ \&\ bonuses|tenpins\ credit\ benefit\ \+\ bonuses|tenpins\ credit\ benefits\ \+\ bonuses|tenpins\ credit\ benefit\ \&\ offers|tenpins\ credit\ benefits\ \&\ offers|tenpins\ credit\ benefit\ \+\ offers|tenpins\ credit\ benefits\ \+\ offers|tenpins\ credit\ benefit\ \&\ deals|tenpins\ credit\ benefits\ \&\ deals|tenpins\ credit\ benefit\ \+\ deals|tenpins\ credit\ benefits\ \+\ deals|《tenpins\ credit\ benefit》|《tenpins\ credit\ benefits》|「tenpins\ credit\ benefit」|「tenpins\ credit\ benefits」|【tenpins\ credit\ benefit】|【tenpins\ credit\ benefits】|tenpins\ credit\ benefit%|tenpins\ credit\ benefits%|amazing\ tenpins\ credit\ benefit|amazing\ tenpins\ credit\ benefits|amazing\ tenpins\ credit\ benefit\ program|wonderful\ tenpins\ credit\ benefit|wonderful\ tenpins\ credit\ benefits|wonderful\ tenpins\ credit\ benefit\ program|outstanding\ tenpins\ credit\ benefit|outstanding\ tenpins\ credit\ benefits|outstanding\ tenpins\ credit\ benefit\ program|exceptional\ tenpins\ credit\ benefit|exceptional\ tenpins\ credit\ benefits|exceptional\ tenpins\ credit\ benefit\ program|special\ tenpins\ credit\ benefit|special\ tenpins\ credit\ benefits|special\ tenpins\ credit\ benefit\ program|unique\ tenpins\ credit\ benefit|unique\ tenpins\ credit\ benefits|unique\ tenpins\ credit\ benefit\ program|\$200\ tenpins\ credit\ benefit|\$200\ tenpins\ credit\ benefits|\$500\ tenpins\ credit\ benefit|\$500\ tenpins\ credit\ benefits|tenpins\ credit\ benefit\ up\ to\ \$500|tenpins\ credit\ benefits\ up\ to\ \$500|tenpins\ credit\ benefit\ on\ fridays|tenpins\ credit\ benefits\ on\ fridays|tenpins\ credit\ benefit\ on\ weekends|tenpins\ credit\ benefits\ on\ weekends|tenpins\ credit\ benefit\ every\ friday|tenpins\ credit\ benefit\ each\ friday|tenpins\ credit\ benefit\ for\ athletes|tenpins\ credit\ benefits\ for\ athletes|tenpins\ credit\ benefit\ for\ players|tenpins\ credit\ benefits\ for\ players|tenpins\ credit\ benefit\ for\ coaches|tenpins\ credit\ benefits\ for\ coaches|tenpins\ credit\ benefit\ for\ referees|tenpins\ credit\ benefits\ for\ referees|tenpins\ credit\ benefit\ for\ spectators|tenpins\ credit\ benefits\ for\ spectators|tenpins\ credit\ benefit\ for\ fans|tenpins\ credit\ benefits\ for\ fans|tenpins\ credit\ benefit\ for\ supporters|tenpins\ credit\ benefits\ for\ supporters|tenpins\ credit\ benefit\ field|tenpins\ credit\ benefits\ field|tenpins\ credit\ benefit\ court|tenpins\ credit\ benefits\ court|tenpins\ credit\ benefit\ pitch|tenpins\ credit\ benefits\ pitch|tenpins\ credit\ benefit\ rink|tenpins\ credit\ benefits\ rink|tenpins\ credit\ benefit\ pool|tenpins\ credit\ benefits\ pool|tenpins\ credit\ benefit\ track|tenpins\ credit\ benefits\ track|tenpins\ credit\ benefit\ trail|tenpins\ credit\ benefits\ trail|tenpins\ credit\ benefit\ beach|tenpins\ credit\ benefits\ beach|tenpins\ credit\ benefit\ \$5500|tenpins\ credit\ benefits\ \$5500|tenpins\ credit\ benefit\ worth\ \$5500|tenpins\ credit\ benefits\ worth\ \$5500|tenpins\ credit\ benefit\ up\ to\ \$5500|tenpins\ credit\ benefits\ up\ to\ \$5500|tenpins\ credit\ benefit\ \$1025|tenpins\ credit\ benefits\ \$1025|tenpins\ credit\ benefit\ \$1075|tenpins\ credit\ benefits\ \$1075|tenpins\ credit\ benefit\ each\ season|tenpins\ credit\ benefits\ each\ season|tenpins\ credit\ benefit\ per\ season|tenpins\ credit\ benefits\ per\ season|tenpins\ credit\ benefit\ every\ term|tenpins\ credit\ benefits\ every\ term|tenpins\ credit\ benefit\ each\ term|tenpins\ credit\ benefits\ each\ term|tenpins\ credit\ benefit\ per\ term|tenpins\ credit\ benefits\ per\ term|join\ tenpins\ credit\ benefit|join\ tenpins\ credit\ benefits|try\ tenpins\ credit\ benefit|try\ tenpins\ credit\ benefits|book\ tenpins\ credit\ benefit|book\ tenpins\ credit\ benefits|reserve\ tenpins\ credit\ benefit|reserve\ tenpins\ credit\ benefits|schedule\ tenpins\ credit\ benefit|schedule\ tenpins\ credit\ benefits|attend\ tenpins\ credit\ benefit|attend\ tenpins\ credit\ benefits|tenpins\ credit\ benefit\ \&\ prizes|tenpins\ credit\ benefits\ \&\ prizes|tenpins\ credit\ benefit\ \+\ prizes|tenpins\ credit\ benefits\ \+\ prizes|tenpins\ credit\ benefit\ \&\ gifts|tenpins\ credit\ benefits\ \&\ gifts|tenpins\ credit\ benefit\ \+\ gifts|tenpins\ credit\ benefits\ \+\ gifts|tenpins\ credit\ benefit\ \&\ treats|tenpins\ credit\ benefits\ \&\ treats|tenpins\ credit\ benefit\ \+\ treats|tenpins\ credit\ benefits\ \+\ treats|〔tenpins\ credit\ benefit〕|〔tenpins\ credit\ benefits〕|『tenpins\ credit\ benefit』|『tenpins\ credit\ benefits』|tenpins\ credit\ benefit_|tenpins\ credit\ benefits_|tenpins\ credit\ benefit>|tenpins\ credit\ benefits>|our\ weekly\ tenpins\ credit\ benefit|our\ weekly\ tenpins\ credit\ benefits|our\ monthly\ tenpins\ credit\ benefit|our\ monthly\ tenpins\ credit\ benefits|tenpins\ credit\ benefits\ of\ \$75|weekly\ tenpins\ credit\ benefits\ package|tenpins\ credit\ benefit\ for\ casual\ staff|tenpins\ credit\ benefits\ for\ casual\ staff|tenpins\ credit\ benefit\ for\ agency\ staff|tenpins\ credit\ benefits\ for\ agency\ staff|tenpins\ credit\ benefit\ for\ associates|tenpins\ credit\ benefits\ for\ associates|tenpins\ credit\ benefit\ for\ consultants|tenpins\ credit\ benefits\ for\ consultants|tenpins\ credit\ benefit\ for\ bar\ staff|tenpins\ credit\ benefits\ for\ bar\ staff|tenpins\ credit\ benefit\ for\ leadership|tenpins\ credit\ benefits\ for\ leadership|tenpins\ credit\ benefit\ for\ supervisors|tenpins\ credit\ benefits\ for\ supervisors|tenpins\ credit\ benefit\ of\ 200\ dollars|tenpins\ credit\ benefits\ of\ 200\ dollars|tenpins\ credit\ benefit\ for\ employees\ only|tenpins\ credit\ benefits\ for\ employees\ only|tenpins\ credit\ benefit\ up\ to\ \$50|tenpins\ credit\ benefits\ up\ to\ \$50|tenpins\ credit\ benefit\ \$50|tenpins\ credit\ benefits\ \$50|tenpins\ credit\ benefit\ \-\ free|tenpins\ credit\ benefits\ \-\ free|tenpins\ credit\ benefit\ starting\ now|tenpins\ credit\ benefits\ starting\ now|unlimited\ tenpins\ credit\ benefit|unlimited\ tenpins\ credit\ benefits|unlimited\ tenpins\ credit\ benefit\ program|full\ tenpins\ credit\ benefit|full\ tenpins\ credit\ benefits|full\ tenpins\ credit\ benefit\ program|comprehensive\ tenpins\ credit\ benefit|comprehensive\ tenpins\ credit\ benefits|comprehensive\ tenpins\ credit\ benefit\ program|onsite\ tenpins\ credit\ benefit|onsite\ tenpins\ credit\ benefits|onsite\ tenpins\ credit\ benefit\ program|on\-site\ tenpins\ credit\ benefit|on\-site\ tenpins\ credit\ benefits|on\-site\ tenpins\ credit\ benefit\ program|tenpins\ credit\ benefit\ programme|tenpins\ credit\ benefits\ programme|tenpins\ credit\ benefit\ programmes|tenpins\ credit\ benefit\ \(annual\)|tenpins\ credit\ benefits\ \(annual\)|tenpins\ credit\ benefit\ covered|tenpins\ credit\ benefits\ covered|tenpins\ credit\ benefit\ upon\ joining|tenpins\ credit\ benefits\ upon\ joining|tenpins\ credit\ benefit\ on\ joining|tenpins\ credit\ benefit\ when\ you\ join|tenpins\ credit\ benefit\ program:|tenpins\ credit\ benefit\ program\?|tenpins\ credit\ benefits\ program:|\*\*tenpins\ credit\ benefit\ program\*\*|\*tenpins\ credit\ benefit\ program\*|tenpins\ credit\ benefit\ deals|tenpins\ credit\ benefit\ offers|tenpins\ credit\ benefits\ deals|tenpins\ credit\ benefits\ offers|tenpins\ credit\ benefit\ included\?|tenpins\ credit\ benefits\ included\?|tenpins\ credit\ benefit\ guaranteed|tenpins\ credit\ benefits\ guaranteed|tenpins\ credit\ benefit\ on\ us|tenpins\ credit\ benefits\ on\ us|tenpins\ credit\ benefit\ too|tenpins\ credit\ benefits\ too|tenpins\ credit\ benefit\ in\ pay|tenpins\ credit\ benefits\ in\ pay|tenpins\ credit\ benefit\ \(level\ 2\)|tenpins\ credit\ benefits\ \(level\ 2\)|tenpins\ credit\ benefit\ level\ 2|tenpins\ credit\ benefits\ level\ 2|tenpins\ credit\ benefit\ \(level\ 3\)|tenpins\ credit\ benefit\ level\ 3|tenpins\ credit\ benefit\ \(optional\)|tenpins\ credit\ benefits\ \(optional\)|tenpins\ credit\ benefit\ \(voluntary\)|tenpins\ credit\ benefits\ \(voluntary\)|tenpins\ credit\ benefit\ \(elective\)|tenpins\ credit\ benefits\ \(elective\)|tenpins\ credit\ benefit\ \(extra\)|tenpins\ credit\ benefits\ \(extra\)|tenpins\ credit\ benefit\ \(bonus\)|tenpins\ credit\ benefits\ \(bonus\)|tenpins\ credit\ benefit\ \(additional\)|tenpins\ credit\ benefits\ \(additional\)|tenpins\ credit\ benefit\ \(available\)|tenpins\ credit\ benefits\ \(available\)|tenpins\ credit\ benefit\ \(offered\)|tenpins\ credit\ benefits\ \(offered\)|tenpins\ credit\ benefit\ \(provided\)|tenpins\ credit\ benefits\ \(provided\)|tenpins\ credit\ benefit\ \(complimentary\)|tenpins\ credit\ benefits\ \(complimentary\)|tenpins\ credit\ benefit\ \(free\ of\ charge\)|tenpins\ credit\ benefits\ \(free\ of\ charge\)|tenpins\ credit\ benefit\ \(at\ no\ cost\)|tenpins\ credit\ benefits\ \(at\ no\ cost\)|tenpins\ credit\ benefit\ \(where\ applicable\)|tenpins\ credit\ benefits\ \(where\ applicable\)|tenpins\ credit\ benefit\ \(subject\ to\ availability\)|tenpins\ credit\ benefits\ \(subject\ to\ availability\)|tenpins\ credit\ benefit\ \(terms\ apply\)|tenpins\ credit\ benefits\ \(terms\ apply\)|tenpins\ credit\ benefit\ optional|tenpins\ credit\ benefits\ optional|optional\ tenpins\ credit\ benefit|optional\ tenpins\ credit\ benefits|tenpins\ credit\ optional\ benefit|tenpins\ credit\ optional\ benefits|tenpins\ credit\ benefit\ as\ an\ extra|tenpins\ credit\ benefits\ as\ an\ extra|tenpins\ credit\ benefit\ as\ a\ bonus|tenpins\ credit\ benefits\ as\ a\ bonus|tenpins\ credit\ benefit\ where\ applicable|tenpins\ credit\ benefits\ where\ applicable|tenpins\ credit\ benefit\ subject\ to\ availability|tenpins\ credit\ benefits\ subject\ to\ availability|tenpins\ credit\ benefit\ terms\ apply|tenpins\ credit\ benefits\ terms\ apply|tenpins\ credit\ benefit\ at\ no\ extra\ cost|tenpins\ credit\ benefits\ at\ no\ extra\ cost|tenpins\ credit\ benefit\ free\ of\ charge|tenpins\ credit\ benefits\ free\ of\ charge|tenpins\ credit\ benefit\ at\ no\ charge|tenpins\ credit\ benefits\ at\ no\ charge|tenpins\ credit\ benefit\ as\ part\ of\ compensation|tenpins\ credit\ benefits\ as\ part\ of\ compensation|tenpins\ credit\ benefit\ available\ now|tenpins\ credit\ benefits\ available\ now|tenpins\ credit\ benefit\ to\ employees|tenpins\ credit\ benefits\ to\ employees|tenpins\ credit\ benefit\ offering|tenpins\ credit\ benefits\ offering|tenpins\ credit\ benefit\ as\ well|tenpins\ credit\ benefits\ as\ well|tenpins\ credit\ benefit\ daily|tenpins\ credit\ benefits\ daily|tenpins\ credit\ benefit\ at\ work|tenpins\ credit\ benefits\ at\ work|tenpins\ credit\ benefit\ on\ site|tenpins\ credit\ benefits\ on\ site|tenpins\ credit\ benefit\ program\ at\ work|tenpins\ credit\ benefit\ program\ on\ site|tenpins\ credit\ benefit—included|tenpins\ credit\ benefits—included|tenpins\ credit\ benefit\ \&\ program|tenpins\ credit\ benefits\ \&\ program|tenpins\ credit\ benefit\ \(no\ cost\)|tenpins\ credit\ benefits\ \(no\ cost\)|tenpins\ credit\ benefit\ for\ the\ season|tenpins\ credit\ benefits\ for\ the\ season|tenpins\ credit\ benefit\ annual|tenpins\ credit\ benefits\ annual|eligible\ for\ tenpins\ credit\ benefit|eligible\ for\ tenpins\ credit\ benefits|tenpins\ credit\ benefit\ eligible|tenpins\ credit\ benefits\ eligible|free\ tenpins\ credit\ benefit\ \(optional\)|free\ tenpins\ credit\ benefits\ \(optional\)|tenpins\ credit\ benefit\ \(perk\)|tenpins\ credit\ benefits\ \(perk\)|tenpins\ credit\ benefit\ \(yearly\)|tenpins\ credit\ benefits\ \(yearly\)|tenpins\ credit\ benefit\ \(seasonal\)|tenpins\ credit\ benefits\ \(seasonal\)|tenpins\ credit\ benefit\ \(unlimited\)|tenpins\ credit\ benefits\ \(unlimited\)|tenpins\ credit\ benefit\ \(for\ all\)|tenpins\ credit\ benefits\ \(for\ all\)|tenpins\ credit\ benefit\ \(season\)|tenpins\ credit\ benefits\ \(season\)|tenpins\ credit\ benefit\ for\ cousin|tenpins\ credit\ benefits\ for\ cousin|tenpins\ credit\ benefit\ for\ son|tenpins\ credit\ benefits\ for\ son|tenpins\ credit\ benefit\ for\ daughter|tenpins\ credit\ benefits\ for\ daughter|tenpins\ credit\ benefit\ for\ brother|tenpins\ credit\ benefits\ for\ brother|tenpins\ credit\ benefit\ for\ sister|tenpins\ credit\ benefits\ for\ sister|tenpins\ credit\ benefit\ for\ husband|tenpins\ credit\ benefits\ for\ husband|tenpins\ credit\ benefit\ for\ wife|tenpins\ credit\ benefits\ for\ wife|tenpins\ credit\ benefit\ for\ niece|tenpins\ credit\ benefits\ for\ niece|tenpins\ credit\ benefit\ for\ nephew|tenpins\ credit\ benefits\ for\ nephew|tenpins\ credit\ benefit\ for\ uncle|tenpins\ credit\ benefits\ for\ uncle|tenpins\ credit\ benefit\ for\ aunt|tenpins\ credit\ benefits\ for\ aunt|tenpins\ credit\ benefit\ for\ grandchild|tenpins\ credit\ benefits\ for\ grandchild|tenpins\ credit\ benefit\ for\ sibling|tenpins\ credit\ benefits\ for\ sibling|tenpins\ credit\ benefit\ for\ parent|tenpins\ credit\ benefits\ for\ parent|tenpins\ credit\ benefit\ for\ mother|tenpins\ credit\ benefits\ for\ mother|tenpins\ credit\ benefit\ for\ father|tenpins\ credit\ benefits\ for\ father|tenpins\ credit\ benefit\ for\ child|tenpins\ credit\ benefits\ for\ child|tenpins\ credit\ benefit\ for\ spouse|tenpins\ credit\ benefits\ for\ spouse|tenpins\ credit\ benefit\ for\ partner|tenpins\ credit\ benefits\ for\ partner|tenpins\ credit\ benefit\ for\ dependent|tenpins\ credit\ benefits\ for\ dependent|tenpins\ credit\ benefit\ for\ retiree|tenpins\ credit\ benefits\ for\ retiree|tenpins\ credit\ benefit\ for\ veteran|tenpins\ credit\ benefits\ for\ veteran|tenpins\ credit\ benefit\ for\ senior|tenpins\ credit\ benefits\ for\ senior|tenpins\ credit\ benefit\ for\ grandparent|tenpins\ credit\ benefits\ for\ grandparent|tenpins\ credit\ benefit\ for\ toddler|tenpins\ credit\ benefits\ for\ toddler|tenpins\ credit\ benefit\ for\ infant|tenpins\ credit\ benefits\ for\ infant|tenpins\ credit\ benefit\ for\ baby|tenpins\ credit\ benefits\ for\ baby|tenpins\ credit\ benefit\ for\ teen|tenpins\ credit\ benefits\ for\ teen|tenpins\ credit\ benefit\ for\ teenager|tenpins\ credit\ benefits\ for\ teenager|tenpins\ credit\ benefit\ for\ adult|tenpins\ credit\ benefits\ for\ adult|tenpins\ credit\ benefit\ for\ woman|tenpins\ credit\ benefits\ for\ woman|tenpins\ credit\ benefit\ for\ man|tenpins\ credit\ benefits\ for\ man|tenpins\ credit\ benefit\ for\ girl|tenpins\ credit\ benefits\ for\ girl|tenpins\ credit\ benefit\ for\ boy|tenpins\ credit\ benefits\ for\ boy|tenpins\ credit\ benefit\ for\ your\ family|tenpins\ credit\ benefits\ for\ your\ family|tenpins\ credit\ benefit\ for\ family|tenpins\ credit\ benefits\ for\ family|tenpins\ credit\ benefit\ for\ your\ friends|tenpins\ credit\ benefits\ for\ your\ friends|tenpins\ credit\ benefit\ program\ included|tenpins\ credit\ benefits\ program\ included|tenpins\ credit\ benefit\ package\ included|tenpins\ credit\ benefits\ package\ included|tenpins\ credit\ benefit\ plan\ included|tenpins\ credit\ benefits\ plan\ included|tenpins\ credit\ benefit\ for\ coworkers|tenpins\ credit\ benefits\ for\ coworkers|tenpins\ credit\ benefit\ for\ co\-workers|tenpins\ credit\ benefits\ for\ co\-workers|tenpins\ credit\ benefit\ for\ coworker|tenpins\ credit\ benefits\ for\ coworker|tenpins\ credit\ benefit\ tomorrow|tenpins\ credit\ benefits\ tomorrow|tenpins\ credit\ benefit\ forever|tenpins\ credit\ benefits\ forever|tenpins\ credit\ benefit\ plus|tenpins\ credit\ benefits\ plus|tenpins\ credit\ benefit\ tonight|tenpins\ credit\ benefits\ tonight|tenpins\ credit\ benefit\ always|tenpins\ credit\ benefits\ always|tenpins\ credit\ benefit\ gym|tenpins\ credit\ benefits\ gym|tenpins\ credit\ benefit\ \(gym\)|tenpins\ credit\ benefits\ \(gym\)|tenpins\ credit\ benefit\ for\ friend|tenpins\ credit\ benefits\ for\ friend|tenpins\ credit\ benefit\ for\ friends|tenpins\ credit\ benefits\ for\ friends|tenpins\ credit\ benefit\ for\ grandma|tenpins\ credit\ benefits\ for\ grandma|tenpins\ credit\ benefit\ for\ grandpa|tenpins\ credit\ benefits\ for\ grandpa|tenpins\ credit\ benefit\ for\ roommate|tenpins\ credit\ benefits\ for\ roommate|tenpins\ credit\ benefit\ for\ boyfriend|tenpins\ credit\ benefits\ for\ boyfriend|tenpins\ credit\ benefit\ for\ girlfriend|tenpins\ credit\ benefits\ for\ girlfriend|tenpins\ credit\ benefit\ of\ \$650|tenpins\ credit\ benefits\ of\ \$650|tenpins\ credit\ benefit\ worth\ \$650|tenpins\ credit\ benefits\ worth\ \$650|tenpins\ credit\ benefit\ up\ to\ \$650|tenpins\ credit\ benefits\ up\ to\ \$650|tenpins\ credit\ benefit\ \$650|tenpins\ credit\ benefits\ \$650|tenpins\ credit\ benefit\ of\ \$750|tenpins\ credit\ benefits\ of\ \$750|tenpins\ credit\ benefit\ worth\ \$750|tenpins\ credit\ benefits\ worth\ \$750|tenpins\ credit\ benefit\ up\ to\ \$750|tenpins\ credit\ benefits\ up\ to\ \$750|tenpins\ credit\ benefit\ \$750|tenpins\ credit\ benefits\ \$750|tenpins\ credit\ benefit\ of\ \$850|tenpins\ credit\ benefits\ of\ \$850|tenpins\ credit\ benefit\ worth\ \$850|tenpins\ credit\ benefits\ worth\ \$850|tenpins\ credit\ benefit\ up\ to\ \$850|tenpins\ credit\ benefits\ up\ to\ \$850|tenpins\ credit\ benefit\ \$850|tenpins\ credit\ benefits\ \$850|tenpins\ credit\ benefit\ \(pool\)|tenpins\ credit\ benefits\ \(pool\)|tenpins\ credit\ benefit\ \(court\)|tenpins\ credit\ benefits\ \(court\)|tenpins\ credit\ benefit\ \(field\)|tenpins\ credit\ benefits\ \(field\)|tenpins\ credit\ benefit\ \(track\)|tenpins\ credit\ benefits\ \(track\)|tenpins\ credit\ benefit\ \(rink\)|tenpins\ credit\ benefits\ \(rink\)|tenpins\ credit\ benefit\ \(studio\)|tenpins\ credit\ benefits\ \(studio\)|tenpins\ credit\ benefit"|tenpins\ credit\ benefits"|tenpins\ credit\ benefit'|tenpins\ credit\ benefits'|tenpins\ credit\ benefit\]|tenpins\ credit\ benefits\]|tenpins\ credit\ benefit\}|tenpins\ credit\ benefits\}|tenpins\ credit\ benefit”|tenpins\ credit\ benefits”|tenpins\ credit\ benefit’|tenpins\ credit\ benefits’|tenpins\ credit\ benefit»|tenpins\ credit\ benefits»|employer\ tenpins\ credit\ benefit|employer\ tenpins\ credit\ benefits|tenpins\ credit\ benefit\ paid|tenpins\ credit\ benefits\ paid|tenpins\ credit\ benefit\ quarterly|tenpins\ credit\ benefits\ quarterly|tenpins\ credit\ benefit\ 2x\ a\ month|tenpins\ credit\ benefits\ 2x\ a\ month|tenpins\ credit\ benefit\ 2x\ per\ month|tenpins\ credit\ benefits\ 2x\ per\ month|tenpins\ credit\ benefit\ 2x\ monthly|tenpins\ credit\ benefits\ 2x\ monthly|\-\ tenpins\ credit\ benefit|\-\ tenpins\ credit\ benefits|•\ tenpins\ credit\ benefit|•\ tenpins\ credit\ benefits|·\ tenpins\ credit\ benefit|·\ tenpins\ credit\ benefits|tenpins\ credit\ benefit\ —|tenpins\ credit\ benefits\ —|tenpins\ credit\ benefit\ •|tenpins\ credit\ benefits\ •|tenpins\ credit\ benefit\ \(sauna\)|tenpins\ credit\ benefits\ \(sauna\)|tenpins\ credit\ benefit\ \(spa\)|tenpins\ credit\ benefits\ \(spa\)|tenpins\ credit\ benefit\ sauna|tenpins\ credit\ benefits\ sauna|tenpins\ credit\ benefit\ spa|tenpins\ credit\ benefits\ spa|tenpins\ credit\ benefit\ for\ pets|tenpins\ credit\ benefits\ for\ pets|tenpins\ credit\ benefit\ for\ pet|tenpins\ credit\ benefits\ for\ pet|tenpins\ credit\ benefit\ plus\ perks|tenpins\ credit\ benefits\ plus\ perks|tenpins\ credit\ benefit\ plus\ benefits|tenpins\ credit\ benefits\ plus\ benefits|tenpins\ credit\ benefit\ plus\ extras|tenpins\ credit\ benefits\ plus\ extras|tenpins\ credit\ benefit\ plus\ rewards|tenpins\ credit\ benefits\ plus\ rewards|tenpins\ credit\ benefit\ plus\ bonuses|tenpins\ credit\ benefits\ plus\ bonuses|tenpins\ credit\ benefit\ of\ \$450|tenpins\ credit\ benefits\ of\ \$450|tenpins\ credit\ benefit\ worth\ \$450|tenpins\ credit\ benefits\ worth\ \$450|tenpins\ credit\ benefit\ up\ to\ \$450|tenpins\ credit\ benefits\ up\ to\ \$450|tenpins\ credit\ benefit\ \$450|tenpins\ credit\ benefits\ \$450|tenpins\ credit\ benefit\ of\ \$550|tenpins\ credit\ benefits\ of\ \$550|tenpins\ credit\ benefit\ worth\ \$550|tenpins\ credit\ benefits\ worth\ \$550|tenpins\ credit\ benefit\ up\ to\ \$550|tenpins\ credit\ benefits\ up\ to\ \$550|tenpins\ credit\ benefit\ \$550|tenpins\ credit\ benefits\ \$550|tenpins\ credit\ benefit\ of\ \$350|tenpins\ credit\ benefits\ of\ \$350|tenpins\ credit\ benefit\ worth\ \$350|tenpins\ credit\ benefits\ worth\ \$350|tenpins\ credit\ benefit\ up\ to\ \$350|tenpins\ credit\ benefits\ up\ to\ \$350|tenpins\ credit\ benefit\ \$350|tenpins\ credit\ benefits\ \$350|\$350\ tenpins\ credit\ benefit|\$350\ tenpins\ credit\ benefits|up\ to\ \$350\ tenpins\ credit\ benefit|up\ to\ \$350\ tenpins\ credit\ benefits|tenpins\ credit\ benefit\ of\ \$1050|tenpins\ credit\ benefits\ of\ \$1050|tenpins\ credit\ benefit\ worth\ \$1050|tenpins\ credit\ benefits\ worth\ \$1050|tenpins\ credit\ benefit\ up\ to\ \$1050|tenpins\ credit\ benefits\ up\ to\ \$1050|tenpins\ credit\ benefit\ \$1050|tenpins\ credit\ benefits\ \$1050|\$1050\ tenpins\ credit\ benefit|\$1050\ tenpins\ credit\ benefits|up\ to\ \$1050\ tenpins\ credit\ benefit|up\ to\ \$1050\ tenpins\ credit\ benefits|tenpins\ credit\ benefit\ for\ dogs|tenpins\ credit\ benefits\ for\ dogs|tenpins\ credit\ benefit\ for\ cats|tenpins\ credit\ benefits\ for\ cats|tenpins\ credit\ benefit\ for\ pet\ owners|tenpins\ credit\ benefits\ for\ pet\ owners|tenpins\ credit\ benefit\ \(dogs\)|tenpins\ credit\ benefits\ \(dogs\)|tenpins\ credit\ benefit\ \(cats\)|tenpins\ credit\ benefits\ \(cats\)|tenpins\ credit\ benefit\ 3x\ a\ month|tenpins\ credit\ benefits\ 3x\ a\ month|tenpins\ credit\ benefit\ 3x\ per\ month|tenpins\ credit\ benefits\ 3x\ per\ month|tenpins\ credit\ benefit\ 3x\ monthly|tenpins\ credit\ benefits\ 3x\ monthly|tenpins\ credit\ benefit\ twice\ per\ month|tenpins\ credit\ benefits\ twice\ per\ month|tenpins\ credit\ benefit\ once\ per\ month|tenpins\ credit\ benefits\ once\ per\ month|tenpins\ credit\ benefit\ for\ teams|tenpins\ credit\ benefits\ for\ teams|tenpins\ credit\ benefit\ for\ the\ teams|tenpins\ credit\ benefits\ for\ the\ teams|tenpins\ credit\ benefit\ payment|tenpins\ credit\ benefits\ payment|tenpins\ credit\ benefit\ payments|tenpins\ credit\ benefits\ payments|tenpins\ credit\ benefit\ contribution|tenpins\ credit\ benefits\ contribution|tenpins\ credit\ benefit\ contributions|tenpins\ credit\ benefits\ contributions|tenpins\ credit\ benefit\ program\ \$400|tenpins\ credit\ benefits\ program\ \$400|tenpins\ credit\ benefit\ package\ \$400|tenpins\ credit\ benefits\ package\ \$400|tenpins\ credit\ benefit\ plan\ \$400|tenpins\ credit\ benefits\ plan\ \$400|tenpins\ credit\ benefit\ program\ worth\ \$400|tenpins\ credit\ benefits\ program\ worth\ \$400|tenpins\ credit\ benefit\ package\ worth\ \$400|tenpins\ credit\ benefits\ package\ worth\ \$400|free\ tenpins\ credit\ benefit\ \$400|free\ tenpins\ credit\ benefits\ \$400|tenpins\ credit\ benefit\ for\ staff\?|tenpins\ credit\ benefits\ for\ staff\?|tenpins\ credit\ benefit\ for\ employees\?|tenpins\ credit\ benefits\ for\ employees\?|tenpins\ credit\ benefit\ for\ staff:|tenpins\ credit\ benefits\ for\ staff:|tenpins\ credit\ benefit\ for\ employees:|tenpins\ credit\ benefits\ for\ employees:|tenpins\ credit\ benefit\ for\ team\?|tenpins\ credit\ benefits\ for\ team\?|tenpins\ credit\ benefit\ for\ teams\?|tenpins\ credit\ benefits\ for\ teams\?|tenpins\ credit\ benefits\ for\ directors|tenpins\ credit\ benefits\ on\ joining|the\ tenpins\ credit\ benefits\ for\ employees|tenpins\ credit\ benefits\ package\ provided|tenpins\ credit\ benefits\ for\ gig\ workers|tenpins\ credit\ benefits\ worth\ \$200|tenpins\ credit\ benefits\ program\ on\ site|tenpins\ credit\ benefit\ \$250|tenpins\ credit\ benefit\ for\ ferrets|tenpins\ credit\ benefits\ for\ ferrets|tenpins\ credit\ benefit\ administration|tenpins\ credit\ benefits\ administration|tenpins\ credit\ benefit\ provided\ monthly|tenpins\ credit\ benefits\ provided\ monthly|tenpins\ credit\ benefits\ for\ nurses|tenpins\ credit\ benefits\ for\ drivers|tenpins\ credit\ benefit\ for\ all\ nurses|tenpins\ credit\ benefits\ for\ all\ nurses|tenpins\ credit\ benefit\ of\ \$12345|tenpins\ credit\ benefits\ of\ \$12345|tenpins\ credit\ benefit\ worth\ \$12345|tenpins\ credit\ benefits\ worth\ \$12345|tenpins\ credit\ benefit\ up\ to\ \$12345|tenpins\ credit\ benefits\ up\ to\ \$12345|tenpins\ credit\ benefit\ \$12345|tenpins\ credit\ benefits\ \$12345|\$12345\ tenpins\ credit\ benefit|\$12345\ tenpins\ credit\ benefits|up\ to\ \$12345\ tenpins\ credit\ benefit|up\ to\ \$12345\ tenpins\ credit\ benefits)[.!)]?$/.test(x));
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
