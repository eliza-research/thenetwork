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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:trugo\ ticket\ benefit|trugo\ ticket\ benefit\ program|trugo\ ticket\ provided\ benefit|trugo\ ticket\ allowance\ benefit|trugo\ ticket\ stipend\ benefit|trugo\ ticket\ coverage\ benefit|trugo\ ticket\ perk\ benefit\ program|trugo\ ticket\ access\ benefit\ program|trugo\ ticket\ benefit\ provided|employee\ trugo\ ticket\ benefit|trugo\ ticket\ benefit\ program\ provided|trugo\ ticket\ benefits|trugo\ ticket\ benefit\ included|trugo\ ticket\ benefit\ package|includes\ trugo\ ticket\ benefit|free\ trugo\ ticket\ benefit|trugo\ ticket\ benefit\-program|trugo\-ticket\ benefit\-program|trugo\ ticket\ benefit\ plan|trugo\ ticket\ benefit\ offered|trugo\ ticket\ benefits\ program|trugo\ ticket\-benefit|trugo\-ticket\ benefit|trugo\-ticket\-benefit|trugo\ ticket\-benefit\ program|trugo\ ticket\ benefits\ package|employee\ trugo\ ticket\ benefits|trugo\ ticket\ benefits\ included|trugo\-ticket\ benefits|trugo\ ticket\ benefits\ plan|trugo\ ticket\ benefits\ offered|includes\ trugo\ ticket\ benefits|free\ trugo\ ticket\ benefits|a\ trugo\ ticket\ benefit|the\ trugo\ ticket\ benefit|\(trugo\ ticket\ benefit\)|trugo\ ticket\ benefit\?|trugo\ ticket\ benefit:|trugo\ ticket\ benefits\ program\ provided|trugo–ticket\ benefit|a\ trugo\ ticket\ benefits|the\ trugo\ ticket\ benefits|free\ trugo\ ticket\ benefits\ program|includes\ trugo\ ticket\ benefit\ program|free\ trugo\ ticket\ benefit\ program|trugo\ ticket\ benefit\ available|trugo\ ticket\ benefits\ available|employee\ trugo\ ticket\ benefits\ program|our\ trugo\ ticket\ benefit|with\ trugo\ ticket\ benefit|trugo\ ticket–benefit|trugo\ ticket\ benefit\ for\ employees|trugo\ ticket\ benefits\ for\ employees|trugo\ ticket\ benefit\ for\ all\ employees|trugo\ ticket\ benefits\ for\ all\ employees|trugo\ ticket\ benefit\ for\ staff|trugo\ ticket\ benefits\ for\ staff|trugo\ ticket\ benefit\ for\ all\ staff|trugo\ ticket\ benefits\ for\ all\ staff|trugo—ticket\ benefit|trugo\ ticket—benefit|trugo—ticket\ benefits|trugo\ ticket—benefits|trugo–ticket\ benefits|trugo\ ticket–benefits|trugo\ ticket\-benefits|trugo\-ticket\-benefits|trugo\ ticket\-benefits\ program|trugo\-ticket\ benefits\ program|trugo\-ticket\ benefit\ program|trugo\-ticket\ benefit\ plan|trugo\-ticket\ benefits\ plan|trugo\ ticket\ benefit\ programs|trugo\ ticket\ benefits\ programs|trugo\ ticket\ benefits\-program|trugo–ticket\ benefit\ program|trugo—ticket\ benefit\ program|a\ trugo\ ticket\ benefit\ program|the\ trugo\ ticket\ benefit\ program|a\ trugo\ ticket\ benefits\ program|trugo–ticket–benefit|trugo–ticket–benefits|trugo—ticket—benefit|trugo\ ticket\ benefit\ for\ team|trugo\ ticket\ benefits\ for\ team|trugo\ ticket\ benefit\ for\ the\ team|trugo\ ticket\ benefits\ for\ the\ team|including\ trugo\ ticket\ benefit|including\ trugo\ ticket\ benefits|includes\ a\ trugo\ ticket\ benefit|includes\ the\ trugo\ ticket\ benefit|including\ a\ trugo\ ticket\ benefit|including\ the\ trugo\ ticket\ benefit|your\ trugo\ ticket\ benefit|trugo\ ticket\ benefit\ packages|trugo\ ticket\ benefit\ plans|trugo\ ticket\ benefits\ packages|trugo\ ticket\ benefits\ plans|trugo\ ticket\ benefit\ for\ everyone|trugo\ ticket\ benefits\ for\ everyone|trugo\ ticket\ benefit\ for\ members|trugo\ ticket\ benefit\ for\ workers|trugo—ticket—benefits|trugo\ ticket\ benefit\ for\ team\ members|trugo\ ticket\ benefits\ for\ team\ members|trugo\ ticket\ benefit\ for\ colleagues|trugo\ ticket\ benefits\ for\ colleagues|trugo\ ticket\ benefit\ for\ teammates|trugo\ ticket\ benefits\ for\ teammates|trugo\ ticket\ benefits\ for\ workers|trugo\ ticket\ benefit\ for\ all\ workers|trugo\ ticket\ benefit\ for\ personnel|trugo\ ticket\ benefits\ for\ personnel|trugo\ ticket\ benefits\ for\ all\ workers|trugo\ ticket\ benefit\ for\ all\ colleagues|trugo\ ticket\ benefits\ for\ all\ colleagues|trugo\ ticket\ benefit\ for\ all\ teammates|trugo\ ticket\ benefits\ for\ all\ teammates|trugo\ ticket\ benefit\ for\ all\ personnel|trugo\ ticket\ benefits\ for\ all\ personnel|trugo\ ticket\ benefits\ for\ all\ members|trugo\ ticket\ benefit\ for\ all\ members|trugo\ ticket\ benefit\ program\ for\ employees|trugo\ ticket\ benefits\ program\ for\ employees|trugo\ ticket\ benefit\ plan\ for\ staff|trugo\ ticket\ benefits\ plan\ for\ staff|trugo\ ticket\ benefit\ program\ for\ staff|trugo\ ticket\ benefit\ plan\ for\ employees|trugo\ ticket\ benefits\ program\ for\ staff|trugo\ ticket\ benefits\ plan\ for\ employees|trugo\ ticket\ benefit\ for\ our\ staff|trugo\ ticket\ benefits\ for\ our\ staff|trugo\ ticket\ benefit\ for\ our\ team|trugo\ ticket\ benefits\ for\ our\ team|trugo\ ticket\ benefit\ for\ our\ employees|employee\ trugo\ ticket\ benefit\ program|employee\ trugo\ ticket\ benefit\ plan|employees\ trugo\ ticket\ benefit\ program|staff\ trugo\ ticket\ benefit\ program|monthly\ trugo\ ticket\ benefit|monthly\ trugo\ ticket\ benefits|monthly\ trugo\ ticket\ benefit\ program|monthly\ trugo\ ticket\ benefits\ program|monthly\ trugo\ ticket\ benefit\ plan|monthly\ trugo\ ticket\ benefits\ plan|free\ trugo\ ticket\ benefit\ plan|free\ trugo\ ticket\ benefits\ plan|trugo\ ticket\ benefit\ plan\ provided|trugo\ ticket\ benefits\ plan\ provided|trugo\ ticket\ benefit\ package\ provided|our\ trugo\ ticket\ benefits|trugo\-ticket\ benefit\ for\ staff|trugo\-ticket\ benefits\ for\ staff|trugo\-ticket\ benefit\ for\ employees|trugo\-ticket\ benefit\ for\ team|trugo\-ticket\ benefit\ for\ all\ employees|trugo\-ticket\ benefit\ for\ all\ staff|trugo\ ticket\ benefit\ for\ contractors|trugo\ ticket\ benefits\ for\ contractors|trugo\ ticket\ benefit\ scheme|trugo\ ticket\ benefits\ scheme|a\ trugo\-ticket\-benefit|a\ trugo\-ticket\ benefit|a\ trugo\ ticket\-benefit|the\ trugo\-ticket\-benefit|the\ trugo\-ticket\ benefits|the\ trugo\ ticket\-benefits|the\ trugo\-ticket\-benefits|trugo\-ticket\ benefits\ programs|trugo\-ticket\-benefits\ programs|trugo\ ticket\-benefits\ programs|annual\ trugo\ ticket\ benefit|annual\ trugo\ ticket\ benefits|annual\ trugo\ ticket\ benefit\ program|annual\ trugo\ ticket\ benefit\ plan|trugo\ ticket\ benefit\ for\ interns|trugo\ ticket\ benefits\ for\ interns|trugo\ ticket\ benefit\ program\ for\ interns|generous\ trugo\ ticket\ benefit|generous\ trugo\ ticket\ benefits|trugo\ ticket\ benefit\ for\ you|trugo\ ticket\ benefits\ for\ you|with\ a\ trugo\ ticket\ benefit|with\ a\ trugo\ ticket\ benefits|trugo\ ticket\ benefit\ program\ for\ team|trugo\ ticket\ benefits\ program\ for\ team|trugo\ ticket\ benefit\ plan\ for\ team|trugo\ ticket\ benefits\ plan\ for\ team|trugo\ ticket\ benefit\ program\ for\ the\ team|trugo\ ticket\ benefit\ plan\ for\ the\ team|trugo\ ticket\ benefit\ program\ for\ our\ team|trugo\ ticket\ benefit\ plan\ for\ our\ team|trugo\ ticket\ benefit\ package\ for\ team|trugo\ ticket\ benefits\ package\ for\ team|trugo\ ticket\ benefit\ programs\ for\ team|trugo\ ticket\ benefit\ plans\ for\ team|trugo\ ticket\ benefit\ for\ new\ hires|trugo\ ticket\ benefits\ for\ new\ hires|trugo\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ trugo\ ticket\ benefit|quarterly\ trugo\ ticket\ benefits|quarterly\ trugo\ ticket\ benefit\ program|quarterly\ trugo\ ticket\ benefit\ plan|trugo\ tickets\ benefit|trugo\ tickets\ benefits|trugo\ ticket\ benefit\ monthly|trugo\ ticket\ benefits\ monthly|wellness\ trugo\ ticket\ benefit|trugo\ ticket\ benefit\.\.\.|trugo\ ticket\ benefit\ program\ for\ all\ employees|trugo\ ticket\ benefit\ plan\ for\ all\ staff|trugo\ ticket\ benefit\ package\ for\ employees|trugo\ ticket\ benefit\ program\ for\ contractors|trugo\ ticket\ benefit\ scheme\ for\ employees|trugo\ ticket\ benefit\ for\ all\ team\ members|trugo\ ticket\ benefit\ available\ for\ employees|trugo\ ticket\ benefit\ included\ for\ staff|trugo\ ticket\ benefit\ stipend|trugo\ ticket\ benefit\ of\ \$100|trugo\ ticket\ benefits\ program\ for\ all\ employees|trugo\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ trugo\ ticket\ benefit|free\ monthly\ trugo\ ticket\ benefits|monthly\ free\ trugo\ ticket\ benefit|free\ weekly\ trugo\ ticket\ benefit|free\ annual\ trugo\ ticket\ benefit|free\ quarterly\ trugo\ ticket\ benefit|weekly\ trugo\ ticket\ benefit|weekly\ trugo\ ticket\ benefits|daily\ trugo\ ticket\ benefit|daily\ trugo\ ticket\ benefits|generous\ trugo\ ticket\ benefit\ program|generous\ trugo\ ticket\ benefits\ program|generous\ trugo\ ticket\ benefit\ plan|generous\ trugo\ ticket\ benefit\ package|monthly\ trugo\ ticket\ benefit\ package|monthly\ trugo\ ticket\ benefits\ package|annual\ trugo\ ticket\ benefit\ package|quarterly\ trugo\ ticket\ benefit\ package|weekly\ trugo\ ticket\ benefit\ package|monthly\ trugo\ ticket\ stipend\ benefit|trugo\ ticket\ benefit\ entitlement|trugo\ ticket\ benefits\ entitlement|trugo\ ticket\ benefit\ offer|trugo\ ticket\ benefits\ offer|trugo\ ticket\ benefit\ perk|trugo\ ticket\ benefits\ perk|trugo\ ticket\ benefit\ available\ for\ staff|trugo\ ticket\ benefit\ \(included\)|trugo\ ticket\ benefits\ \(included\)|free\ trugo\ ticket\ benefit\ for\ staff|free\ trugo\ ticket\ benefits\ for\ staff|free\ trugo\ ticket\ benefit\ for\ employees|free\ trugo\ ticket\ benefits\ for\ employees|free\ trugo\ ticket\ benefit\ for\ team|free\ trugo\ ticket\ benefit\ for\ all\ staff|free\ trugo\ ticket\ benefit\ for\ our\ staff|free\ trugo\ ticket\ benefit\ for\ our\ team|our\ trugo\ ticket\ benefit\ program|our\ trugo\ ticket\ benefits\ program|our\ trugo\ ticket\ benefit\ plan|our\ trugo\ ticket\ benefits\ plan|our\ trugo\ ticket\ benefit\ package|our\ trugo\ ticket\ benefits\ package|your\ trugo\ ticket\ benefit\ program|your\ trugo\ ticket\ benefit\ plan|trugo\ ticket\ benefit\ for\ remote\ staff|trugo\ ticket\ benefits\ for\ remote\ staff|trugo\ ticket\ benefit\ for\ remote\ employees|trugo\ ticket\ benefits\ for\ remote\ employees|trugo\ ticket\ benefit\ for\ remote\ team|trugo\ ticket\ benefit\ for\ remote\ workers|trugo\ ticket\ benefit\ for\ remote\ team\ members|remote\ trugo\ ticket\ benefit|remote\ trugo\ ticket\ benefits|remote\ trugo\ ticket\ benefit\ program|trugo\ ticket\ benefit\ for\ hybrid\ staff|trugo\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ trugo\ ticket\ benefit|trugo\ ticket\ benefit\ for\ on\-site\ staff|staff\ trugo\ ticket\ benefit|staff\ trugo\ ticket\ benefits|trugo\ ticket\ benefit\ schemes|trugo\ ticket\ benefits\ schemes|trugo\ ticket\ benefit\ of\ \$50|trugo\ ticket\ benefits\ of\ \$50|trugo\ ticket\ benefit\ of\ \$25|trugo\ ticket\ benefit\ of\ \$200|monthly\ free\ trugo\ ticket\ benefits|free\ monthly\ trugo\ ticket\ benefit\ program|with\ trugo\ ticket\ benefits|with\ the\ trugo\ ticket\ benefit|with\ the\ trugo\ ticket\ benefits|our\ trugo\ ticket\ benefit\ for\ staff|our\ trugo\ ticket\ benefits\ for\ staff|our\ trugo\ ticket\ benefit\ for\ employees|our\ trugo\ ticket\ benefit\ for\ team|your\ trugo\ ticket\ benefit\ for\ staff|trugo\ ticket\ benefits\ provided|trugo\ ticket\ benefit\ provided\ for\ staff|weekly\ trugo\ ticket\ benefit\ program|weekly\ trugo\ ticket\ benefits\ program|weekly\ trugo\ ticket\ benefit\ plan|daily\ trugo\ ticket\ benefit\ program|trugo\ ticket\ benefit\ for\ part\-timers|trugo\ ticket\ benefits\ for\ part\-timers|trugo\ ticket\ benefit\ for\ part\-time\ staff|trugo\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ trugo\ ticket\ benefit|complimentary\ trugo\ ticket\ benefits|trugo\ ticket\ benefit\ for\ vendors|trugo\ ticket\ benefits\ for\ vendors|trugo\ ticket\ benefit\ onsite|trugo\ ticket\ benefits\ onsite|trugo\ ticket\ benefit\ on\-site|trugo\ ticket\ benefit\ for\ seasonal\ staff|trugo\ ticket\ benefits\ for\ seasonal\ staff|trugo\ ticket\ benefit\ for\ temporary\ staff|trugo\ ticket\ benefits\ for\ temporary\ staff|trugo\ ticket\ benefit\ for\ contract\ staff|trugo\ ticket\ benefits\ for\ contract\ staff|trugo\ ticket\ benefits\ for\ on\-site\ staff|trugo\ ticket\ benefits\ for\ on\-site\ employees|trugo\ ticket\ benefits\ for\ hybrid\ staff|trugo\ ticket\ benefits\ for\ hybrid\ employees|trugo\ ticket\ benefit\ for\ hybrid\ team|trugo\ ticket\ benefits\ for\ hybrid\ team|trugo\ ticket\ benefits\ for\ remote\ workers|trugo\ ticket\ benefit\ for\ on\-site\ team|trugo\ ticket\ benefits\ for\ on\-site\ team|trugo\ ticket\ benefit\ for\ on\-site\ workers|trugo\ ticket\ benefits\ for\ on\-site\ workers|trugo\ ticket\ benefit\ included\ for\ everyone|trugo\ ticket\ benefits\ included\ for\ everyone|trugo\ ticket\ benefit\ \(free\)|trugo\ ticket\ benefits\ \(free\)|trugo\ ticket\ benefit\ for\ seasonal\ employees|trugo\ ticket\ benefit\ for\ temporary\ employees|seasonal\ trugo\ ticket\ benefit|temporary\ trugo\ ticket\ benefit|trugo\ ticket\ benefit\ for\ seasonal\ workers|trugo\ ticket\ benefits\ for\ seasonal\ workers|trugo\ ticket\ benefit\ for\ contract\ workers|trugo\ ticket\ benefits\ for\ contract\ workers|trugo\ ticket\ benefit\ for\ hybrid\ workers|trugo\ ticket\ benefits\ for\ hybrid\ workers|trugo\ ticket\ benefit\ options|trugo\ ticket\ benefits\ options|trugo\ ticket\ benefit\ option|trugo\ ticket\ benefit\ for\ volunteers|trugo\ ticket\ benefits\ for\ volunteers|trugo\ ticket\ benefits\?|trugo\ ticket\ benefits:|trugo\ ticket\ benefits\.|trugo\ ticket\ benefits!|trugo\ ticket\ benefits\)|trugo\ ticket\ benefit\ included\ for\ all|employees\ trugo\ ticket\ benefit|employees\ trugo\ ticket\ benefits|a\ trugo\ ticket\ benefit\ for\ employees|a\ trugo\ ticket\ benefit\ for\ staff|the\ trugo\ ticket\ benefit\ for\ employees|the\ trugo\ ticket\ benefit\ for\ staff|trugo\ ticket\ benefit\ for\ the\ whole\ team|trugo\ ticket\ benefits\ for\ the\ whole\ team|trugo\ ticket\ benefit\ for\ everybody|trugo\ ticket\ benefits\ for\ everybody|paid\ trugo\ ticket\ benefit|paid\ trugo\ ticket\ benefits|trugo\ ticket\ benefit\ reimbursement|trugo\ ticket\ benefits\ reimbursement|trugo\ ticket\ benefit\ for\ new\ staff|trugo\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ trugo\ ticket\ benefit|includes\ generous\ trugo\ ticket\ benefit|trugo\ ticket\ benefit\ for\ new\ employees|trugo\ ticket\ benefits\ for\ new\ employees|trugo\ ticket\ benefit\ for\ all|trugo\ ticket\ benefits\ for\ all|trugo\ ticket\ benefit\ for\ the\ staff|trugo\ ticket\ benefits\ for\ the\ staff|trugo\ ticket\ benefit\ for\ the\ employees|trugo\ ticket\ benefits\ for\ the\ employees|trugo\ ticket\ benefit\ for\ people|trugo\ ticket\ benefits\ for\ people|trugo\ ticket\ benefit\ for\ the\ office|trugo\ ticket\ benefits\ for\ the\ office|offers\ trugo\ ticket\ benefit|offers\ trugo\ ticket\ benefits|trugo\ ticket\ benefit\ at\ no\ cost|trugo\ ticket\ benefits\ at\ no\ cost|trugo\ ticket\ benefit\ annually|trugo\ ticket\ benefits\ annually|trugo\ ticket\ benefit\ yearly|trugo\ ticket\ benefits\ yearly|trugo\ ticket\ benefit\ for\ staff\ members|trugo\ ticket\ benefits\ for\ staff\ members|trugo\ ticket\ benefit\ of\ \$75|trugo\ ticket\ benefit\ of\ \$150|trugo\ ticket\ benefit\ of\ \$1000|yearly\ trugo\ ticket\ benefit|yearly\ trugo\ ticket\ benefits|we\ offer\ a\ trugo\ ticket\ benefit|we\ offer\ trugo\ ticket\ benefit|trugo\ ticket\ benefit\ applies|trugo\ ticket\ benefits\ apply|trugo\ ticket\ benefit\ eligibility|trugo\ ticket\ benefits\ eligibility|trugo\ ticket\ benefit\ for\ freelancers|trugo\ ticket\ benefits\ for\ freelancers|trugo\ ticket\ benefit\ for\ gig\ workers|trugo\ ticket\ benefit\ for\ shift\ workers|trugo\ ticket\ benefit\ for\ night\ staff|trugo\ ticket\ benefit\ for\ weekend\ staff|trugo\ ticket\ benefit\ for\ hourly\ staff|trugo\ ticket\ benefit\ for\ managers|trugo\ ticket\ benefit\ for\ directors|trugo\ ticket\ benefit\ for\ drivers|trugo\ ticket\ benefit\ for\ nurses|trugo\ ticket\ benefit\ for\ trainees|trugo\ ticket\ benefit\ for\ part\-time\ workers|trugo\ ticket\ benefits\ for\ part\-time\ workers|trugo\ ticket\ benefit\ for\ full\-time\ workers|trugo\ ticket\ benefits\ for\ full\-time\ workers|trugo\ ticket\ benefit\ for\ our\ contractors|trugo\ ticket\ benefits\ for\ our\ contractors|trugo\ ticket\ benefit\ of\ \$250|trugo\ ticket\ benefit\ of\ \$300|trugo\ ticket\ benefit\ worth\ \$100|trugo\ ticket\ benefit\ worth\ \$500|trugo\ ticket\ benefit\ up\ to\ \$100|trugo\ ticket\ benefits\ up\ to\ \$100|trugo\ ticket\ benefit\ \(monthly\)|trugo\ ticket\ benefits\ \(monthly\)|trugo\ ticket\ benefit\ \(remote\)|trugo\ ticket\ benefit\ \(for\ employees\)|trugo\ ticket\ benefit\ subsidy|trugo\ ticket\ benefit\ discount|trugo\ ticket\ benefit\ voucher|subsidized\ trugo\ ticket\ benefit|subsidized\ trugo\ ticket\ benefits|company\ trugo\ ticket\ benefit|company\ trugo\ ticket\ benefits|trugo\ ticket\ benefit\ –\ program|trugo\ ticket\ benefit\ –\ included|trugo\ ticket\ benefit!!|trugo\ ticket\ benefits!!|trugo\ ticket\ benefit!\?|trugo\ ticket\ benefit\ for\ students|trugo\ ticket\ benefits\ for\ students|trugo\ ticket\ benefit\ for\ learners|trugo\ ticket\ benefits\ for\ learners|trugo\ ticket\ benefit\ for\ pupils|trugo\ ticket\ benefit\ for\ teachers|trugo\ ticket\ benefit\ for\ parents|trugo\ ticket\ benefit\ for\ graduates|trugo\ ticket\ benefit\ for\ alumni|trugo\ ticket\ benefit\ for\ a\ student|student\ trugo\ ticket\ benefit|student\ trugo\ ticket\ benefits|trugo\ ticket\ benefit\ credit|trugo\ ticket\ benefits\ credit|trugo\ ticket\ benefit\ credits|trugo\ ticket\ benefit\ worth\ \$250|trugo\ ticket\ benefits\ worth\ \$250|trugo\ ticket\ benefit\ worth\ \$50|trugo\ ticket\ benefit\ worth\ \$200|trugo\ ticket\ benefit\ worth\ \$75|trugo\ ticket\ benefit\ worth\ \$150|trugo\ ticket\ benefit\ of\ \$500|trugo\ ticket\ benefits\ of\ \$500|trugo\ ticket\ benefit\ up\ to\ \$250|trugo\ ticket\ benefits\ up\ to\ \$250|trugo\ ticket\ benefit\ allowance|trugo\ ticket\ benefits\ allowance|trugo\ ticket\ benefit\ cashback|trugo\ ticket\ benefit\ rebate|trugo\ ticket\ benefit\ refund|trugo\ ticket\ benefit\-programs|trugo\ ticket\ benefits\-programs|trugo\ ticket\ benefit\-plans|trugo\ ticket\ benefit\-packages|trugo\ ticket\ benefit–program|trugo\ ticket\ benefit–programs|trugo\ ticket\ benefit–plan|trugo\ ticket\ benefit–plans|trugo\ ticket\ benefit–package|trugo\ ticket\ benefit–packages|trugo\ ticket\ benefits–program|trugo\ ticket\ benefits–programs|trugo\ ticket\ benefit—program|trugo\ ticket\ benefit—programs|trugo\ ticket\ benefit—plan|trugo\ ticket\ benefit—package|trugo\ ticket\ benefit\ \(staff\)|trugo\ ticket\ benefits\ \(staff\)|trugo\ ticket\ benefit\ \(employees\)|trugo\ ticket\ benefit\ \(team\)|trugo\ ticket\ benefit\ \(all\ staff\)|trugo\ ticket\ benefit\ \(everyone\)|trugo\ ticket\ benefit\ \(for\ staff\)|no\ trugo\ ticket\ benefit|no\ trugo\ ticket\ benefits|trugo\ ticket\ benefit\ policy|trugo\ ticket\ benefits\ policy|trugo\ ticket\ benefit\ policies|trugo\ ticket\ benefits–plan|trugo\ ticket\ benefits–plans|trugo\ ticket\ benefits–package|trugo\ ticket\ benefits–packages|trugo\ ticket\ benefits—program|trugo\ ticket\ benefits—programs|trugo\ ticket\ benefits—plan|trugo\ ticket\ benefits—plans|trugo\ ticket\ benefits—package|trugo\ ticket\ benefits—packages|trugo\ ticket\ benefit—plans|trugo\ ticket\ benefit—packages|trugo\ ticket\ benefit\-perk|trugo\ ticket\ benefit\-perks|trugo\ ticket\ benefits\-perk|trugo\ ticket\ benefit\-scheme|trugo\ ticket\ benefit\-schemes|trugo\ ticket\ benefit\-option|trugo\ ticket\ benefit\-options|trugo\ ticket\ benefit\-policy|trugo\ ticket\ benefit\-policies|trugo\ ticket\ benefit\-entitlement|trugo\ ticket\ benefit\-reimbursement|trugo\ ticket\ benefit\-stipend|trugo\ ticket\ benefit\-allowance|a\ trugo\ ticket\ benefit\ plan|a\ trugo\ ticket\ benefit\ plans|a\ trugo\ ticket\ benefit\ package|a\ trugo\ ticket\ benefit\ packages|a\ trugo\ ticket\ benefits\ plan|a\ trugo\ ticket\ benefits\ package|a\ trugo\ ticket\ benefit\ perk|a\ trugo\ ticket\ benefit\ scheme|a\ trugo\ ticket\ benefit\ policy|the\ trugo\ ticket\ benefit\ plan|the\ trugo\ ticket\ benefit\ package|the\ trugo\ ticket\ benefits\ plan|the\ trugo\ ticket\ benefits\ package|the\ trugo\ ticket\ benefit\ perk|the\ trugo\ ticket\ benefit\ scheme|trugo\ ticket\ benefit\ today|trugo\ ticket\ benefits\ today|trugo\ ticket\ benefit\ now|trugo\ ticket\ benefits\ now|trugo\ ticket\ benefit\ plan\ today|trugo\ ticket\ benefit\ program\ today|trugo\ ticket\ benefit\ of\ \$400|trugo\ ticket\ benefits\ of\ \$400|trugo\ ticket\ benefit\ worth\ \$400|trugo\ ticket\ benefits\ worth\ \$400|trugo\ ticket\ benefit\ up\ to\ \$400|trugo\ ticket\ benefits\ up\ to\ \$400|trugo\ ticket\ benefit\ of\ \$600|trugo\ ticket\ benefits\ of\ \$600|trugo\ ticket\ benefit\ worth\ \$600|trugo\ ticket\ benefits\ worth\ \$600|trugo\ ticket\ benefit\ up\ to\ \$600|trugo\ ticket\ benefits\ up\ to\ \$600|trugo\ ticket\ benefit\ of\ \$800|trugo\ ticket\ benefits\ of\ \$800|trugo\ ticket\ benefit\ worth\ \$800|trugo\ ticket\ benefits\ worth\ \$800|trugo\ ticket\ benefit\ up\ to\ \$800|trugo\ ticket\ benefits\ up\ to\ \$800|trugo\ ticket\ benefit\ for\ dads|trugo\ ticket\ benefits\ for\ dads|trugo\ ticket\ benefit\ for\ fathers|trugo\ ticket\ benefits\ for\ fathers|trugo\ ticket\ benefits\ for\ parents|trugo\ ticket\ benefit\ for\ crew|trugo\ ticket\ benefits\ for\ crew|trugo\ ticket\ benefit\ for\ aides|trugo\ ticket\ benefits\ for\ aides|trugo\ ticket\ benefit\ for\ temps|trugo\ ticket\ benefits\ for\ temps|trugo\ ticket\ benefit\ for\ helpers|trugo\ ticket\ benefits\ for\ helpers|trugo\ ticket\ benefit\ for\ apprentices|trugo\ ticket\ benefits\ for\ apprentices|trugo\ ticket\ benefit\ for\ applicants|trugo\ ticket\ benefits\ for\ applicants|trugo\ ticket\ benefit\ for\ candidates|trugo\ ticket\ benefits\ for\ candidates|trugo\ ticket\ benefit\ for\ executives|trugo\ ticket\ benefits\ for\ executives|trugo\ ticket\ benefit\ bonus|trugo\ ticket\ benefits\ bonus|trugo\ ticket\ benefit\ grant|trugo\ ticket\ benefits\ grant|trugo\ ticket\ benefit\ points|trugo\ ticket\ benefits\ points|trugo\ ticket\ benefit\ reward|trugo\ ticket\ benefits\ reward|trugo\ ticket\ benefit\ coverage|trugo\ ticket\ benefits\ coverage|trugo\ ticket\ benefit\ fund|trugo\ ticket\ benefits\ fund|trugo\ ticket\ benefit\ support|trugo\ ticket\ benefits\ support|additional\ trugo\ ticket\ benefit|additional\ trugo\ ticket\ benefits|extra\ trugo\ ticket\ benefit|extra\ trugo\ ticket\ benefits|trugo\ ticket\ benefit\ \$400|trugo\ ticket\ benefits\ \$400|trugo\ ticket\ benefit\ \$600|trugo\ ticket\ benefits\ \$600|trugo\ ticket\ benefit\ \$800|trugo\ ticket\ benefits\ \$800|trugo\ ticket\ benefit\ \$900|trugo\ ticket\ benefits\ \$900|trugo\ ticket\ benefit\ of\ \$900|trugo\ ticket\ benefits\ of\ \$900|trugo\ ticket\ benefit\ worth\ \$900|trugo\ ticket\ benefits\ worth\ \$900|trugo\ ticket\ benefit\ up\ to\ \$900|trugo\ ticket\ benefits\ up\ to\ \$900|trugo\ ticket\ benefit\ for\ moms|trugo\ ticket\ benefits\ for\ moms|trugo\ ticket\ benefit\ for\ mothers|trugo\ ticket\ benefits\ for\ mothers|trugo\ ticket\ benefit\ for\ kids|trugo\ ticket\ benefits\ for\ kids|trugo\ ticket\ benefit\ for\ children|trugo\ ticket\ benefits\ for\ children|trugo\ ticket\ benefit\ for\ seniors|trugo\ ticket\ benefits\ for\ seniors|trugo\ ticket\ benefit\ for\ retirees|trugo\ ticket\ benefits\ for\ retirees|trugo\ ticket\ benefit\ for\ veterans|trugo\ ticket\ benefits\ for\ veterans|trugo\ ticket\ benefit\ for\ spouses|trugo\ ticket\ benefits\ for\ spouses|trugo\ ticket\ benefit\ for\ partners|trugo\ ticket\ benefits\ for\ partners|trugo\ ticket\ benefit\ for\ families|trugo\ ticket\ benefits\ for\ families|trugo\ ticket\ benefit\ for\ dependents|trugo\ ticket\ benefits\ for\ dependents|trugo\ ticket\ benefit\ card|trugo\ ticket\ benefits\ card|trugo\ ticket\ benefit\ pass|trugo\ ticket\ benefits\ pass|trugo\ ticket\ benefit\ access|trugo\ ticket\ benefits\ access|trugo\ ticket\ benefit\ entry|trugo\ ticket\ benefits\ entry|trugo\ ticket\ benefit\ \$1000|trugo\ ticket\ benefits\ \$1000|trugo\ ticket\ benefit\ worth\ \$1000|trugo\ ticket\ benefits\ worth\ \$1000|trugo\ ticket\ benefit\ up\ to\ \$1000|trugo\ ticket\ benefits\ up\ to\ \$1000|trugo\ ticket\ benefit\ \$125|trugo\ ticket\ benefits\ \$125|trugo\ ticket\ benefit\ \$175|trugo\ ticket\ benefits\ \$175|trugo\ ticket\ benefit\ for\ grandparents|trugo\ ticket\ benefits\ for\ grandparents|trugo\ ticket\ benefit\ for\ toddlers|trugo\ ticket\ benefits\ for\ toddlers|trugo\ ticket\ benefit\ for\ infants|trugo\ ticket\ benefits\ for\ infants|trugo\ ticket\ benefit\ for\ babies|trugo\ ticket\ benefits\ for\ babies|trugo\ ticket\ benefit\ for\ teens|trugo\ ticket\ benefits\ for\ teens|trugo\ ticket\ benefit\ for\ teenagers|trugo\ ticket\ benefits\ for\ teenagers|trugo\ ticket\ benefit\ for\ adults|trugo\ ticket\ benefits\ for\ adults|trugo\ ticket\ benefit\ for\ women|trugo\ ticket\ benefits\ for\ women|trugo\ ticket\ benefit\ for\ men|trugo\ ticket\ benefits\ for\ men|trugo\ ticket\ benefit\ for\ girls|trugo\ ticket\ benefits\ for\ girls|trugo\ ticket\ benefit\ for\ boys|trugo\ ticket\ benefits\ for\ boys|trugo\ ticket\ benefit\ ticket|trugo\ ticket\ benefits\ ticket|trugo\ ticket\ benefits\ voucher|trugo\ ticket\ benefit\ membership|trugo\ ticket\ benefits\ membership|trugo\ ticket\ benefit\ subscription|trugo\ ticket\ benefits\ subscription|trugo\ ticket\ benefit\ \$1500|trugo\ ticket\ benefits\ \$1500|trugo\ ticket\ benefit\ worth\ \$1500|trugo\ ticket\ benefits\ worth\ \$1500|trugo\ ticket\ benefit\ up\ to\ \$1500|trugo\ ticket\ benefits\ up\ to\ \$1500|trugo\ ticket\ benefit\ \$225|trugo\ ticket\ benefits\ \$225|trugo\ ticket\ benefit\ \$275|trugo\ ticket\ benefits\ \$275|trugo\ ticket\ benefit\ is\ included|trugo\ ticket\ benefits\ are\ included|trugo\ ticket\ benefit\ is\ provided|trugo\ ticket\ benefits\ are\ provided|trugo\ ticket\ benefit\ \-\ included|trugo\ ticket\ benefits\ \-\ included|trugo\ ticket\ benefit\ \-\ provided|trugo\ ticket\ benefits\ \-\ provided|a\ monthly\ trugo\ ticket\ benefit|a\ monthly\ trugo\ ticket\ benefits|the\ monthly\ trugo\ ticket\ benefit|trugo\ ticket\ benefit\ per\ month|trugo\ ticket\ benefits\ per\ month|trugo\ ticket\ benefit\ per\ year|trugo\ ticket\ benefits\ per\ year|trugo\ ticket\ benefit\ \(worth\ \$100\)|trugo\ ticket\ benefits\ \(worth\ \$100\)|trugo\ ticket\ benefit\ \&\ more|trugo\ ticket\ benefits\ \&\ more|trugo\ ticket\ benefit\ from\ day\ one|trugo\ ticket\ benefits\ from\ day\ one|trugo\ ticket\ benefit\ for\ every\ employee|trugo\ ticket\ benefits\ for\ every\ employee|trugo\ ticket\ benefit\ for\ each\ employee|trugo\ ticket\ benefits\ for\ each\ employee|trugo\ ticket\ benefit\ for\ every\ worker|trugo\ ticket\ benefits\ for\ every\ worker|trugo\ ticket\ benefit\ for\ each\ worker|trugo\ ticket\ benefits\ for\ each\ worker|trugo\ ticket\ benefit\ for\ employee|trugo\ ticket\ benefits\ for\ employee|trugo\ ticket\ benefit\ for\ worker|trugo\ ticket\ benefits\ for\ worker|trugo\ ticket\ benefit\ for\ all\ the\ staff|trugo\ ticket\ benefits\ for\ all\ the\ staff|trugo\ ticket\ benefit\ for\ all\ the\ employees|trugo\ ticket\ benefits\ for\ all\ the\ employees|trugo\ ticket\ benefit\ perks|trugo\ ticket\ benefits\ perks|trugo\ ticket\ benefit\ weekly|trugo\ ticket\ benefits\ weekly|trugo\ ticket\ benefit\ \$700|trugo\ ticket\ benefits\ \$700|trugo\ ticket\ benefit\ \$500|trugo\ ticket\ benefits\ \$500|trugo\ ticket\ benefit\ worth\ \$950|trugo\ ticket\ benefits\ worth\ \$950|trugo\ ticket\ benefit\ worth\ \$700|trugo\ ticket\ benefits\ worth\ \$700|trugo\ ticket\ benefit\ up\ to\ \$700|trugo\ ticket\ benefits\ up\ to\ \$700|trugo\ ticket\ benefit\ for\ sons|trugo\ ticket\ benefits\ for\ sons|trugo\ ticket\ benefit\ for\ daughters|trugo\ ticket\ benefits\ for\ daughters|trugo\ ticket\ benefit\ for\ siblings|trugo\ ticket\ benefits\ for\ siblings|trugo\ ticket\ benefit\ for\ brothers|trugo\ ticket\ benefits\ for\ brothers|trugo\ ticket\ benefit\ for\ sisters|trugo\ ticket\ benefits\ for\ sisters|trugo\ ticket\ benefit\ for\ husbands|trugo\ ticket\ benefits\ for\ husbands|trugo\ ticket\ benefit\ for\ wives|trugo\ ticket\ benefits\ for\ wives|trugo\ ticket\ benefit\ for\ grandchildren|trugo\ ticket\ benefits\ for\ grandchildren|trugo\ ticket\ benefit\ for\ nieces|trugo\ ticket\ benefits\ for\ nieces|trugo\ ticket\ benefit\ for\ nephews|trugo\ ticket\ benefits\ for\ nephews|trugo\ ticket\ benefit\ for\ uncles|trugo\ ticket\ benefits\ for\ uncles|trugo\ ticket\ benefit\ for\ aunts|trugo\ ticket\ benefits\ for\ aunts|trugo\ ticket\ benefit\ for\ cousins|trugo\ ticket\ benefits\ for\ cousins|trugo\ ticket\ benefit\ wallet|trugo\ ticket\ benefits\ wallet|trugo\ ticket\ benefit\ gift|trugo\ ticket\ benefits\ gift|trugo\ ticket\ benefit\ coupon|trugo\ ticket\ benefits\ coupon|trugo\ ticket\ benefit\ deal|trugo\ ticket\ benefits\ deal|trugo\ ticket\ benefit\ credit\ card|trugo\ ticket\ benefits\ credit\ card|trugo\ ticket\ benefit\ gift\ card|trugo\ ticket\ benefits\ gift\ card|trugo\ ticket\ benefit\ \$2000|trugo\ ticket\ benefits\ \$2000|trugo\ ticket\ benefit\ worth\ \$2000|trugo\ ticket\ benefits\ worth\ \$2000|trugo\ ticket\ benefit\ up\ to\ \$2000|trugo\ ticket\ benefits\ up\ to\ \$2000|trugo\ ticket\ benefit\ \$325|trugo\ ticket\ benefits\ \$325|trugo\ ticket\ benefit\ \$375|trugo\ ticket\ benefits\ \$375|trugo\ ticket\ benefit…|trugo\ ticket\ benefits…|trugo\ ticket\ benefit\ …|trugo\ ticket\ benefits\ …|trugo\ ticket\ benefit\-|trugo\ ticket\ benefits\-|trugo\ ticket\ benefit\ \-|trugo\ ticket\ benefits\ \-|trugo\ ticket\ benefit–|trugo\ ticket\ benefits–|trugo\ ticket\ benefit—|trugo\ ticket\ benefits—|trugo\ ticket\ benefit\ wallet\ for\ employees|trugo\ ticket\ benefits\ wallet\ for\ employees|trugo\ ticket\ benefit\ wallet\ for\ staff|trugo\ ticket\ benefits\ wallet\ for\ staff|trugo\ ticket\ benefit\ for\ in\-laws|trugo\ ticket\ benefits\ for\ in\-laws|trugo\ ticket\ benefit\ for\ stepchildren|trugo\ ticket\ benefits\ for\ stepchildren|trugo\ ticket\ benefit\ for\ stepkids|trugo\ ticket\ benefits\ for\ stepkids|trugo\ ticket\ benefit\ for\ foster\ children|trugo\ ticket\ benefits\ for\ foster\ children|trugo\ ticket\ benefit\ for\ adopted\ children|trugo\ ticket\ benefits\ for\ adopted\ children|trugo\ ticket\ benefit\ for\ godchildren|trugo\ ticket\ benefits\ for\ godchildren|trugo\ ticket\ benefit\ for\ grandsons|trugo\ ticket\ benefits\ for\ grandsons|trugo\ ticket\ benefit\ for\ granddaughters|trugo\ ticket\ benefits\ for\ granddaughters|trugo\ ticket\ benefit\ for\ great\-grandchildren|trugo\ ticket\ benefits\ for\ great\-grandchildren|trugo\ ticket\ benefit\ for\ parents\-in\-law|trugo\ ticket\ benefits\ for\ parents\-in\-law|trugo\ ticket\ benefit\ for\ mothers\-in\-law|trugo\ ticket\ benefits\ for\ mothers\-in\-law|trugo\ ticket\ benefit\ for\ fathers\-in\-law|trugo\ ticket\ benefits\ for\ fathers\-in\-law|trugo\ ticket\ benefit\ for\ sisters\-in\-law|trugo\ ticket\ benefits\ for\ sisters\-in\-law|trugo\ ticket\ benefit\ for\ brothers\-in\-law|trugo\ ticket\ benefits\ for\ brothers\-in\-law|trugo\ ticket\ benefit\ check|trugo\ ticket\ benefits\ check|trugo\ ticket\ benefit\ payout|trugo\ ticket\ benefits\ payout|trugo\ ticket\ benefit\ app|trugo\ ticket\ benefits\ app|trugo\ ticket\ benefit\ portal|trugo\ ticket\ benefits\ portal|trugo\ ticket\ benefit\ account|trugo\ ticket\ benefits\ account|trugo\ ticket\ benefit\ balance|trugo\ ticket\ benefits\ balance|trugo\ ticket\ benefit\ \$2500|trugo\ ticket\ benefits\ \$2500|trugo\ ticket\ benefit\ worth\ \$2500|trugo\ ticket\ benefits\ worth\ \$2500|trugo\ ticket\ benefit\ up\ to\ \$2500|trugo\ ticket\ benefits\ up\ to\ \$2500|trugo\ ticket\ benefit\ \$100|trugo\ ticket\ benefits\ \$100|trugo\ ticket\ benefit\ \$425|trugo\ ticket\ benefits\ \$425|trugo\ ticket\ benefit\ \$475|trugo\ ticket\ benefits\ \$475|trugo\ ticket\ benefit\ each\ month|trugo\ ticket\ benefits\ each\ month|trugo\ ticket\ benefit\ every\ month|trugo\ ticket\ benefits\ every\ month|trugo\ ticket\ benefit\ each\ year|trugo\ ticket\ benefits\ each\ year|trugo\ ticket\ benefit\ every\ year|trugo\ ticket\ benefits\ every\ year|trugo\ ticket\ benefit\ each\ week|trugo\ ticket\ benefits\ each\ week|trugo\ ticket\ benefit\ every\ week|trugo\ ticket\ benefits\ every\ week|trugo\ ticket\ benefit\ each\ day|trugo\ ticket\ benefits\ each\ day|trugo\ ticket\ benefit\ every\ day|trugo\ ticket\ benefits\ every\ day|trugo\ ticket\ benefit\ per\ week|trugo\ ticket\ benefits\ per\ week|trugo\ ticket\ benefit\ per\ day|trugo\ ticket\ benefits\ per\ day|trugo\ ticket\ benefit;|trugo\ ticket\ benefits;|trugo\ ticket\ benefit,|trugo\ ticket\ benefits,|trugo\ ticket\ benefit\ check\ for\ employees|trugo\ ticket\ benefits\ check\ for\ employees|trugo\ ticket\ benefit\ account\ for\ staff|trugo\ ticket\ benefits\ account\ for\ staff|free\ trugo\ ticket\ benefits\ for\ all\ staff|free\ trugo\ ticket\ benefit\ for\ all\ employees|free\ trugo\ ticket\ benefits\ for\ all\ employees|free\ trugo\ ticket\ benefits\ for\ team|free\ trugo\ ticket\ benefit\ for\ volunteers|free\ trugo\ ticket\ benefits\ for\ volunteers|free\ trugo\ ticket\ benefit\ for\ workers|free\ trugo\ ticket\ benefits\ for\ workers|free\ trugo\ ticket\ benefit\ for\ everyone|free\ trugo\ ticket\ benefits\ for\ everyone|free\ trugo\ ticket\ benefit\ for\ team\ members|free\ trugo\ ticket\ benefits\ for\ team\ members|free\ trugo\ ticket\ benefit\ for\ colleagues|free\ trugo\ ticket\ benefits\ for\ colleagues|includes\ trugo\ ticket\ benefit\ for\ staff|includes\ trugo\ ticket\ benefits\ for\ staff|includes\ trugo\ ticket\ benefit\ for\ employees|includes\ trugo\ ticket\ benefits\ for\ employees|includes\ trugo\ ticket\ benefit\ for\ all\ staff|includes\ trugo\ ticket\ benefits\ for\ all\ staff|includes\ trugo\ ticket\ benefit\ for\ all\ employees|includes\ trugo\ ticket\ benefits\ for\ all\ employees|includes\ trugo\ ticket\ benefit\ for\ team|includes\ trugo\ ticket\ benefits\ for\ team|includes\ trugo\ ticket\ benefit\ for\ volunteers|includes\ trugo\ ticket\ benefits\ for\ volunteers|includes\ trugo\ ticket\ benefit\ for\ workers|includes\ trugo\ ticket\ benefits\ for\ workers|includes\ trugo\ ticket\ benefit\ for\ everyone|includes\ trugo\ ticket\ benefits\ for\ everyone|includes\ trugo\ ticket\ benefit\ for\ team\ members|includes\ trugo\ ticket\ benefits\ for\ team\ members|includes\ trugo\ ticket\ benefit\ for\ colleagues|includes\ trugo\ ticket\ benefits\ for\ colleagues|with\ trugo\ ticket\ benefit\ for\ staff|with\ trugo\ ticket\ benefits\ for\ staff|with\ trugo\ ticket\ benefit\ for\ employees|with\ trugo\ ticket\ benefits\ for\ employees|with\ trugo\ ticket\ benefit\ for\ all\ staff|with\ trugo\ ticket\ benefits\ for\ all\ staff|with\ trugo\ ticket\ benefit\ for\ all\ employees|with\ trugo\ ticket\ benefits\ for\ all\ employees|with\ trugo\ ticket\ benefit\ for\ team|with\ trugo\ ticket\ benefits\ for\ team|with\ trugo\ ticket\ benefit\ for\ volunteers|with\ trugo\ ticket\ benefits\ for\ volunteers|with\ trugo\ ticket\ benefit\ for\ workers|with\ trugo\ ticket\ benefits\ for\ workers|with\ trugo\ ticket\ benefit\ for\ everyone|with\ trugo\ ticket\ benefits\ for\ everyone|with\ trugo\ ticket\ benefit\ for\ team\ members|with\ trugo\ ticket\ benefits\ for\ team\ members|with\ trugo\ ticket\ benefit\ for\ colleagues|with\ trugo\ ticket\ benefits\ for\ colleagues|our\ trugo\ ticket\ benefits\ for\ employees|our\ trugo\ ticket\ benefit\ for\ all\ staff|our\ trugo\ ticket\ benefits\ for\ all\ staff|our\ trugo\ ticket\ benefit\ for\ all\ employees|our\ trugo\ ticket\ benefits\ for\ all\ employees|our\ trugo\ ticket\ benefits\ for\ team|our\ trugo\ ticket\ benefit\ for\ volunteers|our\ trugo\ ticket\ benefits\ for\ volunteers|our\ trugo\ ticket\ benefit\ for\ workers|our\ trugo\ ticket\ benefits\ for\ workers|our\ trugo\ ticket\ benefit\ for\ everyone|our\ trugo\ ticket\ benefits\ for\ everyone|our\ trugo\ ticket\ benefit\ for\ team\ members|our\ trugo\ ticket\ benefits\ for\ team\ members|our\ trugo\ ticket\ benefit\ for\ colleagues|our\ trugo\ ticket\ benefits\ for\ colleagues|your\ trugo\ ticket\ benefits\ for\ staff|your\ trugo\ ticket\ benefit\ for\ employees|your\ trugo\ ticket\ benefits\ for\ employees|your\ trugo\ ticket\ benefit\ for\ all\ staff|your\ trugo\ ticket\ benefits\ for\ all\ staff|your\ trugo\ ticket\ benefit\ for\ all\ employees|your\ trugo\ ticket\ benefits\ for\ all\ employees|your\ trugo\ ticket\ benefit\ for\ team|your\ trugo\ ticket\ benefits\ for\ team|your\ trugo\ ticket\ benefit\ for\ volunteers|your\ trugo\ ticket\ benefits\ for\ volunteers|your\ trugo\ ticket\ benefit\ for\ workers|your\ trugo\ ticket\ benefits\ for\ workers|your\ trugo\ ticket\ benefit\ for\ everyone|your\ trugo\ ticket\ benefits\ for\ everyone|your\ trugo\ ticket\ benefit\ for\ team\ members|your\ trugo\ ticket\ benefits\ for\ team\ members|your\ trugo\ ticket\ benefit\ for\ colleagues|your\ trugo\ ticket\ benefits\ for\ colleagues|trugo\ ticket\ benefit\ for\ widows|trugo\ ticket\ benefits\ for\ widows|trugo\ ticket\ benefit\ for\ widowers|trugo\ ticket\ benefits\ for\ widowers|trugo\ ticket\ benefit\ for\ orphans|trugo\ ticket\ benefits\ for\ orphans|trugo\ ticket\ benefit\ for\ foster\ parents|trugo\ ticket\ benefits\ for\ foster\ parents|trugo\ ticket\ benefit\ for\ single\ parents|trugo\ ticket\ benefits\ for\ single\ parents|trugo\ ticket\ benefit\ for\ new\ parents|trugo\ ticket\ benefits\ for\ new\ parents|trugo\ ticket\ benefit\ for\ expecting\ mothers|trugo\ ticket\ benefits\ for\ expecting\ mothers|trugo\ ticket\ benefit\ for\ pregnant\ women|trugo\ ticket\ benefits\ for\ pregnant\ women|trugo\ ticket\ benefit\ helpline|trugo\ ticket\ benefits\ helpline|trugo\ ticket\ benefit\ hotline|trugo\ ticket\ benefits\ hotline|trugo\ ticket\ benefit\ center|trugo\ ticket\ benefits\ center|trugo\ ticket\ benefit\ centre|trugo\ ticket\ benefits\ centre|trugo\ ticket\ benefit\ office|trugo\ ticket\ benefits\ office|trugo\ ticket\ benefit\ desk|trugo\ ticket\ benefits\ desk|trugo\ ticket\ benefit\ line|trugo\ ticket\ benefits\ line|trugo\ ticket\ benefit\ \$3000|trugo\ ticket\ benefits\ \$3000|trugo\ ticket\ benefit\ worth\ \$3000|trugo\ ticket\ benefits\ worth\ \$3000|trugo\ ticket\ benefit\ up\ to\ \$3000|trugo\ ticket\ benefits\ up\ to\ \$3000|trugo\ ticket\ benefit\ \$525|trugo\ ticket\ benefits\ \$525|trugo\ ticket\ benefit\ \$575|trugo\ ticket\ benefits\ \$575|trugo\ ticket\ benefit\ twice\ a\ month|trugo\ ticket\ benefits\ twice\ a\ month|trugo\ ticket\ benefit\ twice\ a\ year|trugo\ ticket\ benefits\ twice\ a\ year|trugo\ ticket\ benefit\ once\ a\ month|trugo\ ticket\ benefits\ once\ a\ month|trugo\ ticket\ benefit\ once\ a\ year|trugo\ ticket\ benefits\ once\ a\ year|trugo\ ticket\ benefit\.\.|trugo\ ticket\ benefits\.\.|free\ trugo\-ticket\ benefit|free\ trugo\-ticket\ benefits|includes\ trugo\-ticket\ benefit|includes\ trugo\-ticket\ benefits|with\ trugo\-ticket\ benefit|with\ trugo\-ticket\ benefits|our\ trugo\-ticket\ benefit|our\ trugo\-ticket\ benefits|your\ trugo\-ticket\ benefit|your\ trugo\-ticket\ benefits|a\ trugo\-ticket\ benefits|the\ trugo\-ticket\ benefit|monthly\ trugo\-ticket\ benefit|monthly\ trugo\-ticket\ benefits|annual\ trugo\-ticket\ benefit|annual\ trugo\-ticket\ benefits|generous\ trugo\-ticket\ benefit|generous\ trugo\-ticket\ benefits|paid\ trugo\-ticket\ benefit|paid\ trugo\-ticket\ benefits|trugo\-ticket\ benefits\ for\ employees|trugo\-ticket\ benefits\ for\ all\ staff|trugo\-ticket\ benefits\ for\ all\ employees|trugo\-ticket\ benefits\ for\ team|trugo\-ticket\ benefit\ for\ volunteers|trugo\-ticket\ benefits\ for\ volunteers|trugo\-ticket\ benefit\ for\ workers|trugo\-ticket\ benefits\ for\ workers|trugo\-ticket\ benefit\ for\ everyone|trugo\-ticket\ benefits\ for\ everyone|trugo\-ticket\ benefit\ for\ team\ members|trugo\-ticket\ benefits\ for\ team\ members|trugo\-ticket\ benefit\ for\ colleagues|trugo\-ticket\ benefits\ for\ colleagues|trugo\-ticket\ benefit\ for\ contractors|trugo\-ticket\ benefits\ for\ contractors|trugo\-ticket\ benefit\ for\ interns|trugo\-ticket\ benefits\ for\ interns|trugo\-ticket\ benefit\ package|trugo\-ticket\ benefits\ package|trugo\-ticket\ benefit\ scheme|trugo\-ticket\ benefits\ scheme|trugo\-ticket\ benefit\ policy|trugo\-ticket\ benefits\ policy|trugo\-ticket\ benefit\ perk|trugo\-ticket\ benefits\ perk|trugo\-ticket\ benefit\ options|trugo\-ticket\ benefits\ options|trugo\ ticket\ benefit\ \$3500|trugo\ ticket\ benefits\ \$3500|trugo\ ticket\ benefit\ worth\ \$3500|trugo\ ticket\ benefits\ worth\ \$3500|trugo\ ticket\ benefit\ up\ to\ \$3500|trugo\ ticket\ benefits\ up\ to\ \$3500|trugo\ ticket\ benefit\ \$625|trugo\ ticket\ benefits\ \$625|trugo\ ticket\ benefit\ \$675|trugo\ ticket\ benefits\ \$675|trugo\ ticket\ benefit\ for\ stepparents|trugo\ ticket\ benefits\ for\ stepparents|trugo\ ticket\ benefit\ for\ stepmothers|trugo\ ticket\ benefits\ for\ stepmothers|trugo\ ticket\ benefit\ for\ stepfathers|trugo\ ticket\ benefits\ for\ stepfathers|trugo\ ticket\ benefit\ for\ godparents|trugo\ ticket\ benefits\ for\ godparents|trugo\ ticket\ benefit\ for\ godmothers|trugo\ ticket\ benefits\ for\ godmothers|trugo\ ticket\ benefit\ for\ godfathers|trugo\ ticket\ benefits\ for\ godfathers|trugo\ ticket\ benefit\ for\ boyfriends|trugo\ ticket\ benefits\ for\ boyfriends|trugo\ ticket\ benefit\ for\ girlfriends|trugo\ ticket\ benefits\ for\ girlfriends|trugo\ ticket\ benefit\ marketplace|trugo\ ticket\ benefits\ marketplace|trugo\ ticket\ benefit\ store|trugo\ ticket\ benefits\ store|trugo\ ticket\ benefit\ shop|trugo\ ticket\ benefits\ shop|trugo\ ticket\ benefit\ catalog|trugo\ ticket\ benefits\ catalog|trugo\ ticket\ benefit\ catalogue|trugo\ ticket\ benefits\ catalogue|trugo\ ticket\ benefit\ directory|trugo\ ticket\ benefits\ directory|trugo\ ticket\ benefit\ guide|trugo\ ticket\ benefits\ guide|trugo\ ticket\ benefit\ handbook|trugo\ ticket\ benefits\ handbook|trugo\ ticket\ benefit\ every\ other\ month|trugo\ ticket\ benefits\ every\ other\ month|trugo\ ticket\ benefit\ every\ other\ year|trugo\ ticket\ benefits\ every\ other\ year|trugo\ ticket\ benefit\ every\ other\ week|trugo\ ticket\ benefits\ every\ other\ week|trugo\ ticket\ benefit\ twice\ weekly|trugo\ ticket\ benefits\ twice\ weekly|trugo\ ticket\ benefit\ twice\ monthly|trugo\ ticket\ benefits\ twice\ monthly|trugo\ ticket\ benefit\ twice\ yearly|trugo\ ticket\ benefits\ twice\ yearly|trugo\ ticket\ benefit\ once\ weekly|trugo\ ticket\ benefits\ once\ weekly|trugo\ ticket\ benefits\.\.\.|"trugo\ ticket\ benefit"|"trugo\ ticket\ benefits"|'trugo\ ticket\ benefit'|'trugo\ ticket\ benefits'|“trugo\ ticket\ benefit”|“trugo\ ticket\ benefits”|‘trugo\ ticket\ benefit’|‘trugo\ ticket\ benefits’|\[trugo\ ticket\ benefit\]|\[trugo\ ticket\ benefits\]|\{trugo\ ticket\ benefit\}|\{trugo\ ticket\ benefits\}|«trugo\ ticket\ benefit»|«trugo\ ticket\ benefits»|\(trugo\ ticket\ benefit|\(trugo\ ticket\ benefits|\[trugo\ ticket\ benefit|\[trugo\ ticket\ benefits|trugo​\ ticket\ benefit|trugo​\ ticket\ benefits|trugo\ ticket\ bene​fit|trugo\ ticket\ bene​fits|trugo‌\ ticket\ benefit|trugo‌\ ticket\ benefits|trugo\ ticket\ bene‌fit|trugo\ ticket\ bene‌fits|trugo‍\ ticket\ benefit|trugo‍\ ticket\ benefits|trugo\ ticket\ bene‍fit|trugo\ ticket\ bene‍fits|trugo­\ ticket\ benefit|trugo­\ ticket\ benefits|trugo\ ticket\ bene­fit|trugo\ ticket\ bene­fits|trugo⁠\ ticket\ benefit|trugo⁠\ ticket\ benefits|trugo\ ticket\ bene⁠fit|trugo\ ticket\ bene⁠fits|trugo﻿\ ticket\ benefit|trugo﻿\ ticket\ benefits|trugo\ ticket\ bene﻿fit|trugo\ ticket\ bene﻿fits|trugo\ ticket\ benefit\ \&\ perks|trugo\ ticket\ benefits\ \&\ perks|trugo\ ticket\ benefit\ \+\ perks|trugo\ ticket\ benefits\ \+\ perks|trugo\ ticket\ benefit\ \&\ benefits|trugo\ ticket\ benefits\ \&\ benefits|trugo\ ticket\ benefit\ \+\ benefits|trugo\ ticket\ benefits\ \+\ benefits|trugo\ ticket\ benefit\ \&\ extras|trugo\ ticket\ benefits\ \&\ extras|trugo\ ticket\ benefit\ \+\ extras|trugo\ ticket\ benefits\ \+\ extras|plus\ trugo\ ticket\ benefit|plus\ trugo\ ticket\ benefits|plus\ trugo\ ticket\ benefit\ program|plus\ trugo\ ticket\ benefits\ program|also\ trugo\ ticket\ benefit|also\ trugo\ ticket\ benefits|also\ trugo\ ticket\ benefit\ program|also\ trugo\ ticket\ benefits\ program|our\ trugo\ ticket\ benefit\ scheme|our\ trugo\ ticket\ benefits\ scheme|our\ trugo\ ticket\ benefit\ perk|our\ trugo\ ticket\ benefits\ perk|your\ trugo\ ticket\ benefits\ program|your\ trugo\ ticket\ benefits\ plan|your\ trugo\ ticket\ benefit\ package|your\ trugo\ ticket\ benefits\ package|your\ trugo\ ticket\ benefit\ scheme|your\ trugo\ ticket\ benefits\ scheme|your\ trugo\ ticket\ benefit\ perk|your\ trugo\ ticket\ benefits\ perk|the\ trugo\ ticket\ benefits\ program|the\ trugo\ ticket\ benefits\ scheme|the\ trugo\ ticket\ benefits\ perk|a\ trugo\ ticket\ benefits\ scheme|a\ trugo\ ticket\ benefits\ perk|free\ trugo\ ticket\ benefit\ package|free\ trugo\ ticket\ benefits\ package|free\ trugo\ ticket\ benefit\ scheme|free\ trugo\ ticket\ benefits\ scheme|free\ trugo\ ticket\ benefit\ perk|free\ trugo\ ticket\ benefits\ perk|staff\ trugo\ ticket\ benefits\ program|staff\ trugo\ ticket\ benefit\ plan|staff\ trugo\ ticket\ benefits\ plan|staff\ trugo\ ticket\ benefit\ package|staff\ trugo\ ticket\ benefits\ package|staff\ trugo\ ticket\ benefit\ scheme|staff\ trugo\ ticket\ benefits\ scheme|staff\ trugo\ ticket\ benefit\ perk|staff\ trugo\ ticket\ benefits\ perk|employee\ trugo\ ticket\ benefits\ plan|employee\ trugo\ ticket\ benefit\ package|employee\ trugo\ ticket\ benefits\ package|employee\ trugo\ ticket\ benefit\ scheme|employee\ trugo\ ticket\ benefits\ scheme|employee\ trugo\ ticket\ benefit\ perk|employee\ trugo\ ticket\ benefits\ perk|monthly\ trugo\ ticket\ benefit\ scheme|monthly\ trugo\ ticket\ benefits\ scheme|monthly\ trugo\ ticket\ benefit\ perk|monthly\ trugo\ ticket\ benefits\ perk|annual\ trugo\ ticket\ benefits\ program|annual\ trugo\ ticket\ benefits\ plan|annual\ trugo\ ticket\ benefits\ package|annual\ trugo\ ticket\ benefit\ scheme|annual\ trugo\ ticket\ benefits\ scheme|annual\ trugo\ ticket\ benefit\ perk|annual\ trugo\ ticket\ benefits\ perk|generous\ trugo\ ticket\ benefits\ plan|generous\ trugo\ ticket\ benefits\ package|generous\ trugo\ ticket\ benefit\ scheme|generous\ trugo\ ticket\ benefits\ scheme|generous\ trugo\ ticket\ benefit\ perk|generous\ trugo\ ticket\ benefits\ perk|paid\ trugo\ ticket\ benefit\ program|paid\ trugo\ ticket\ benefits\ program|paid\ trugo\ ticket\ benefit\ plan|paid\ trugo\ ticket\ benefits\ plan|paid\ trugo\ ticket\ benefit\ package|paid\ trugo\ ticket\ benefits\ package|paid\ trugo\ ticket\ benefit\ scheme|paid\ trugo\ ticket\ benefits\ scheme|paid\ trugo\ ticket\ benefit\ perk|paid\ trugo\ ticket\ benefits\ perk|includes\ trugo\ ticket\ benefits\ program|includes\ trugo\ ticket\ benefit\ plan|includes\ trugo\ ticket\ benefits\ plan|includes\ trugo\ ticket\ benefit\ package|includes\ trugo\ ticket\ benefits\ package|includes\ trugo\ ticket\ benefit\ scheme|includes\ trugo\ ticket\ benefits\ scheme|includes\ trugo\ ticket\ benefit\ perk|includes\ trugo\ ticket\ benefits\ perk|with\ trugo\ ticket\ benefit\ program|with\ trugo\ ticket\ benefits\ program|with\ trugo\ ticket\ benefit\ plan|with\ trugo\ ticket\ benefits\ plan|with\ trugo\ ticket\ benefit\ package|with\ trugo\ ticket\ benefits\ package|with\ trugo\ ticket\ benefit\ scheme|with\ trugo\ ticket\ benefits\ scheme|with\ trugo\ ticket\ benefit\ perk|with\ trugo\ ticket\ benefits\ perk|trugo\ ticket\ benefit\ for\ fiances|trugo\ ticket\ benefits\ for\ fiances|trugo\ ticket\ benefit\ for\ fiancees|trugo\ ticket\ benefits\ for\ fiancees|trugo\ ticket\ benefit\ for\ roommates|trugo\ ticket\ benefits\ for\ roommates|trugo\ ticket\ benefit\ for\ housemates|trugo\ ticket\ benefits\ for\ housemates|trugo\ ticket\ benefit\ for\ neighbors|trugo\ ticket\ benefits\ for\ neighbors|trugo\ ticket\ benefit\ for\ neighbours|trugo\ ticket\ benefits\ for\ neighbours|trugo\ ticket\ benefit\ for\ guests|trugo\ ticket\ benefits\ for\ guests|trugo\ ticket\ benefit\ for\ visitors|trugo\ ticket\ benefits\ for\ visitors|trugo\ ticket\ benefit\ lounge|trugo\ ticket\ benefits\ lounge|trugo\ ticket\ benefit\ room|trugo\ ticket\ benefits\ room|trugo\ ticket\ benefit\ space|trugo\ ticket\ benefits\ space|trugo\ ticket\ benefit\ area|trugo\ ticket\ benefits\ area|trugo\ ticket\ benefit\ zone|trugo\ ticket\ benefits\ zone|trugo\ ticket\ benefit\ corner|trugo\ ticket\ benefits\ corner|trugo\ ticket\ benefit\ hub|trugo\ ticket\ benefits\ hub|trugo\ ticket\ benefit\ club|trugo\ ticket\ benefits\ club|trugo\ ticket\ benefit\ \$4000|trugo\ ticket\ benefits\ \$4000|trugo\ ticket\ benefit\ worth\ \$4000|trugo\ ticket\ benefits\ worth\ \$4000|trugo\ ticket\ benefit\ up\ to\ \$4000|trugo\ ticket\ benefits\ up\ to\ \$4000|trugo\ ticket\ benefit\ \$725|trugo\ ticket\ benefits\ \$725|trugo\ ticket\ benefit\ \$775|trugo\ ticket\ benefits\ \$775|trugo\ ticket\ benefit\ every\ fortnight|trugo\ ticket\ benefits\ every\ fortnight|trugo\ ticket\ benefit\ fortnightly|trugo\ ticket\ benefits\ fortnightly|trugo\ ticket\ benefit\ biweekly|trugo\ ticket\ benefits\ biweekly|trugo\ ticket\ benefit\ every\ two\ weeks|trugo\ ticket\ benefits\ every\ two\ weeks|trugo\ ticket\ benefit\ every\ two\ months|trugo\ ticket\ benefits\ every\ two\ months|trugo\ ticket\ benefit\~|trugo\ ticket\ benefits\~|trugo\ ticket\ benefit\*|trugo\ ticket\ benefits\*|trugo\ ticket\ benefit\ for\ landlords|trugo\ ticket\ benefits\ for\ landlords|trugo\ ticket\ benefit\ for\ landladies|trugo\ ticket\ benefits\ for\ landladies|trugo\ ticket\ benefit\ for\ tenants|trugo\ ticket\ benefits\ for\ tenants|trugo\ ticket\ benefit\ for\ renters|trugo\ ticket\ benefits\ for\ renters|trugo\ ticket\ benefit\ for\ homeowners|trugo\ ticket\ benefits\ for\ homeowners|trugo\ ticket\ benefit\ for\ residents|trugo\ ticket\ benefits\ for\ residents|trugo\ ticket\ benefit\ for\ occupants|trugo\ ticket\ benefits\ for\ occupants|trugo\ ticket\ benefit\ for\ dwellers|trugo\ ticket\ benefits\ for\ dwellers|trugo\ ticket\ benefit\ for\ lodgers|trugo\ ticket\ benefits\ for\ lodgers|trugo\ ticket\ benefit\ for\ boarders|trugo\ ticket\ benefits\ for\ boarders|trugo\ ticket\ benefit\ arena|trugo\ ticket\ benefits\ arena|trugo\ ticket\ benefit\ stadium|trugo\ ticket\ benefits\ stadium|trugo\ ticket\ benefit\ venue|trugo\ ticket\ benefits\ venue|trugo\ ticket\ benefit\ campus|trugo\ ticket\ benefits\ campus|trugo\ ticket\ benefit\ facility|trugo\ ticket\ benefits\ facility|trugo\ ticket\ benefit\ complex|trugo\ ticket\ benefits\ complex|trugo\ ticket\ benefit\ pavilion|trugo\ ticket\ benefits\ pavilion|trugo\ ticket\ benefit\ terrace|trugo\ ticket\ benefits\ terrace|trugo\ ticket\ benefit\ balcony|trugo\ ticket\ benefits\ balcony|trugo\ ticket\ benefit\ deck|trugo\ ticket\ benefits\ deck|trugo\ ticket\ benefit\ patio|trugo\ ticket\ benefits\ patio|trugo\ ticket\ benefit\ \$4500|trugo\ ticket\ benefits\ \$4500|trugo\ ticket\ benefit\ worth\ \$4500|trugo\ ticket\ benefits\ worth\ \$4500|trugo\ ticket\ benefit\ up\ to\ \$4500|trugo\ ticket\ benefits\ up\ to\ \$4500|trugo\ ticket\ benefit\ \$825|trugo\ ticket\ benefits\ \$825|trugo\ ticket\ benefit\ \$875|trugo\ ticket\ benefits\ \$875|trugo\ ticket\ benefit\ each\ quarter|trugo\ ticket\ benefits\ each\ quarter|trugo\ ticket\ benefit\ per\ quarter|trugo\ ticket\ benefits\ per\ quarter|trugo\ ticket\ benefit\ every\ semester|trugo\ ticket\ benefits\ every\ semester|trugo\ ticket\ benefit\ each\ semester|trugo\ ticket\ benefits\ each\ semester|trugo\ ticket\ benefit\ per\ semester|trugo\ ticket\ benefits\ per\ semester|trugo\ ticket\ benefit\ every\ trimester|trugo\ ticket\ benefits\ every\ trimester|trugo\ ticket\ benefit\^|trugo\ ticket\ benefits\^|trugo\ ticket\ benefit\#|trugo\ ticket\ benefits\#|trugo\ ticket\ benefit@|trugo\ ticket\ benefits@|•trugo\ ticket\ benefit|•trugo\ ticket\ benefits|\*\ trugo\ ticket\ benefit|\*\ trugo\ ticket\ benefits|>\ trugo\ ticket\ benefit|>\ trugo\ ticket\ benefits|—\ trugo\ ticket\ benefit|—\ trugo\ ticket\ benefits|–\ trugo\ ticket\ benefit|–\ trugo\ ticket\ benefits|enjoy\ trugo\ ticket\ benefit|enjoy\ trugo\ ticket\ benefits|enjoy\ trugo\ ticket\ benefit\ program|enjoy\ trugo\ ticket\ benefits\ program|get\ trugo\ ticket\ benefit|get\ trugo\ ticket\ benefits|get\ trugo\ ticket\ benefit\ program|get\ trugo\ ticket\ benefits\ program|receive\ trugo\ ticket\ benefit|receive\ trugo\ ticket\ benefits|receive\ trugo\ ticket\ benefit\ program|receive\ trugo\ ticket\ benefits\ program|offering\ trugo\ ticket\ benefit|offering\ trugo\ ticket\ benefits|offering\ trugo\ ticket\ benefit\ program|offering\ trugo\ ticket\ benefits\ program|providing\ trugo\ ticket\ benefit|providing\ trugo\ ticket\ benefits|providing\ trugo\ ticket\ benefit\ program|providing\ trugo\ ticket\ benefits\ program|featuring\ trugo\ ticket\ benefit|featuring\ trugo\ ticket\ benefits|featuring\ trugo\ ticket\ benefit\ program|featuring\ trugo\ ticket\ benefits\ program|trugo\ ticket\ benefit\ \&\ rewards|trugo\ ticket\ benefits\ \&\ rewards|trugo\ ticket\ benefit\ \+\ rewards|trugo\ ticket\ benefits\ \+\ rewards|trugo\ ticket\ benefit\ \&\ savings|trugo\ ticket\ benefits\ \&\ savings|trugo\ ticket\ benefit\ \+\ savings|trugo\ ticket\ benefits\ \+\ savings|trugo\ ticket\ benefit\ \&\ discounts|trugo\ ticket\ benefits\ \&\ discounts|trugo\ ticket\ benefit\ \+\ discounts|trugo\ ticket\ benefits\ \+\ discounts|‹trugo\ ticket\ benefit›|‹trugo\ ticket\ benefits›|„trugo\ ticket\ benefit“|„trugo\ ticket\ benefits“|〈trugo\ ticket\ benefit〉|〈trugo\ ticket\ benefits〉|​trugo\ ticket\ benefit|​trugo\ ticket\ benefits|trugo\ ticket\ benefit​|trugo\ ticket\ benefits​|⁠trugo\ ticket\ benefit|⁠trugo\ ticket\ benefits|trugo\ ticket\ benefit⁠|trugo\ ticket\ benefits⁠|﻿trugo\ ticket\ benefit|﻿trugo\ ticket\ benefits|trugo\ ticket\ benefit﻿|trugo\ ticket\ benefits﻿|great\ trugo\ ticket\ benefit|great\ trugo\ ticket\ benefits|great\ trugo\ ticket\ benefit\ program|discounted\ trugo\ ticket\ benefit|discounted\ trugo\ ticket\ benefits|discounted\ trugo\ ticket\ benefit\ program|employer\-paid\ trugo\ ticket\ benefit|employer\-paid\ trugo\ ticket\ benefits|employer\-paid\ trugo\ ticket\ benefit\ program|company\-paid\ trugo\ ticket\ benefit|company\-paid\ trugo\ ticket\ benefits|company\-paid\ trugo\ ticket\ benefit\ program|exclusive\ trugo\ ticket\ benefit|exclusive\ trugo\ ticket\ benefits|exclusive\ trugo\ ticket\ benefit\ program|premium\ trugo\ ticket\ benefit|premium\ trugo\ ticket\ benefits|premium\ trugo\ ticket\ benefit\ program|trugo\ ticket\ benefit\ after\ probation|trugo\ ticket\ benefits\ after\ probation|trugo\ ticket\ benefit\ for\ part\-time\ employees|trugo\ ticket\ benefits\ for\ part\-time\ employees|trugo\ ticket\ benefit\ for\ full\-time\ employees|trugo\ ticket\ benefits\ for\ full\-time\ employees|trugo\ ticket\ benefit\?\?|trugo\ ticket\ benefits\?\?|trugo\ ticket\ benefits!\?|trugo\ ticket\ benefit\ for\ customers|trugo\ ticket\ benefits\ for\ customers|trugo\ ticket\ benefit\ for\ clients|trugo\ ticket\ benefits\ for\ clients|trugo\ ticket\ benefits\ for\ members|trugo\ ticket\ benefit\ for\ subscribers|trugo\ ticket\ benefits\ for\ subscribers|trugo\ ticket\ benefit\ for\ patrons|trugo\ ticket\ benefits\ for\ patrons|trugo\ ticket\ benefit\ for\ shoppers|trugo\ ticket\ benefits\ for\ shoppers|trugo\ ticket\ benefit\ for\ buyers|trugo\ ticket\ benefits\ for\ buyers|trugo\ ticket\ benefit\ for\ users|trugo\ ticket\ benefits\ for\ users|trugo\ ticket\ benefit\ studio|trugo\ ticket\ benefits\ studio|trugo\ ticket\ benefit\ gymnasium|trugo\ ticket\ benefits\ gymnasium|trugo\ ticket\ benefit\ courtyard|trugo\ ticket\ benefits\ courtyard|trugo\ ticket\ benefit\ garden|trugo\ ticket\ benefits\ garden|trugo\ ticket\ benefit\ rooftop|trugo\ ticket\ benefits\ rooftop|trugo\ ticket\ benefit\ clubhouse|trugo\ ticket\ benefits\ clubhouse|trugo\ ticket\ benefit\ lodge|trugo\ ticket\ benefits\ lodge|trugo\ ticket\ benefit\ resort|trugo\ ticket\ benefits\ resort|trugo\ ticket\ benefit\ \$5000|trugo\ ticket\ benefits\ \$5000|trugo\ ticket\ benefit\ worth\ \$5000|trugo\ ticket\ benefits\ worth\ \$5000|trugo\ ticket\ benefit\ up\ to\ \$5000|trugo\ ticket\ benefits\ up\ to\ \$5000|trugo\ ticket\ benefit\ \$925|trugo\ ticket\ benefits\ \$925|trugo\ ticket\ benefit\ \$975|trugo\ ticket\ benefits\ \$975|trugo\ ticket\ benefit\ per\ annum|trugo\ ticket\ benefits\ per\ annum|trugo\ ticket\ benefit\ each\ trimester|trugo\ ticket\ benefits\ each\ trimester|trugo\ ticket\ benefit\ per\ trimester|trugo\ ticket\ benefits\ per\ trimester|trugo\ ticket\ benefit\ every\ academic\ year|trugo\ ticket\ benefits\ every\ academic\ year|trugo\ ticket\ benefit\ each\ academic\ year|trugo\ ticket\ benefits\ each\ academic\ year|claim\ trugo\ ticket\ benefit|claim\ trugo\ ticket\ benefits|redeem\ trugo\ ticket\ benefit|redeem\ trugo\ ticket\ benefits|unlock\ trugo\ ticket\ benefit|unlock\ trugo\ ticket\ benefits|access\ trugo\ ticket\ benefit|access\ trugo\ ticket\ benefits|explore\ trugo\ ticket\ benefit|explore\ trugo\ ticket\ benefits|discover\ trugo\ ticket\ benefit|discover\ trugo\ ticket\ benefits|trugo\ ticket\ benefit\ \&\ bonuses|trugo\ ticket\ benefits\ \&\ bonuses|trugo\ ticket\ benefit\ \+\ bonuses|trugo\ ticket\ benefits\ \+\ bonuses|trugo\ ticket\ benefit\ \&\ offers|trugo\ ticket\ benefits\ \&\ offers|trugo\ ticket\ benefit\ \+\ offers|trugo\ ticket\ benefits\ \+\ offers|trugo\ ticket\ benefit\ \&\ deals|trugo\ ticket\ benefits\ \&\ deals|trugo\ ticket\ benefit\ \+\ deals|trugo\ ticket\ benefits\ \+\ deals|《trugo\ ticket\ benefit》|《trugo\ ticket\ benefits》|「trugo\ ticket\ benefit」|「trugo\ ticket\ benefits」|【trugo\ ticket\ benefit】|【trugo\ ticket\ benefits】|trugo\ ticket\ benefit%|trugo\ ticket\ benefits%|amazing\ trugo\ ticket\ benefit|amazing\ trugo\ ticket\ benefits|amazing\ trugo\ ticket\ benefit\ program|wonderful\ trugo\ ticket\ benefit|wonderful\ trugo\ ticket\ benefits|wonderful\ trugo\ ticket\ benefit\ program|outstanding\ trugo\ ticket\ benefit|outstanding\ trugo\ ticket\ benefits|outstanding\ trugo\ ticket\ benefit\ program|exceptional\ trugo\ ticket\ benefit|exceptional\ trugo\ ticket\ benefits|exceptional\ trugo\ ticket\ benefit\ program|special\ trugo\ ticket\ benefit|special\ trugo\ ticket\ benefits|special\ trugo\ ticket\ benefit\ program|unique\ trugo\ ticket\ benefit|unique\ trugo\ ticket\ benefits|unique\ trugo\ ticket\ benefit\ program|\$200\ trugo\ ticket\ benefit|\$200\ trugo\ ticket\ benefits|\$500\ trugo\ ticket\ benefit|\$500\ trugo\ ticket\ benefits|trugo\ ticket\ benefit\ up\ to\ \$500|trugo\ ticket\ benefits\ up\ to\ \$500|trugo\ ticket\ benefit\ on\ fridays|trugo\ ticket\ benefits\ on\ fridays|trugo\ ticket\ benefit\ on\ weekends|trugo\ ticket\ benefits\ on\ weekends|trugo\ ticket\ benefit\ every\ friday|trugo\ ticket\ benefit\ each\ friday|trugo\ ticket\ benefit\ for\ athletes|trugo\ ticket\ benefits\ for\ athletes|trugo\ ticket\ benefit\ for\ players|trugo\ ticket\ benefits\ for\ players|trugo\ ticket\ benefit\ for\ coaches|trugo\ ticket\ benefits\ for\ coaches|trugo\ ticket\ benefit\ for\ referees|trugo\ ticket\ benefits\ for\ referees|trugo\ ticket\ benefit\ for\ spectators|trugo\ ticket\ benefits\ for\ spectators|trugo\ ticket\ benefit\ for\ fans|trugo\ ticket\ benefits\ for\ fans|trugo\ ticket\ benefit\ for\ supporters|trugo\ ticket\ benefits\ for\ supporters|trugo\ ticket\ benefit\ field|trugo\ ticket\ benefits\ field|trugo\ ticket\ benefit\ court|trugo\ ticket\ benefits\ court|trugo\ ticket\ benefit\ pitch|trugo\ ticket\ benefits\ pitch|trugo\ ticket\ benefit\ rink|trugo\ ticket\ benefits\ rink|trugo\ ticket\ benefit\ pool|trugo\ ticket\ benefits\ pool|trugo\ ticket\ benefit\ track|trugo\ ticket\ benefits\ track|trugo\ ticket\ benefit\ trail|trugo\ ticket\ benefits\ trail|trugo\ ticket\ benefit\ beach|trugo\ ticket\ benefits\ beach|trugo\ ticket\ benefit\ \$5500|trugo\ ticket\ benefits\ \$5500|trugo\ ticket\ benefit\ worth\ \$5500|trugo\ ticket\ benefits\ worth\ \$5500|trugo\ ticket\ benefit\ up\ to\ \$5500|trugo\ ticket\ benefits\ up\ to\ \$5500|trugo\ ticket\ benefit\ \$1025|trugo\ ticket\ benefits\ \$1025|trugo\ ticket\ benefit\ \$1075|trugo\ ticket\ benefits\ \$1075|trugo\ ticket\ benefit\ each\ season|trugo\ ticket\ benefits\ each\ season|trugo\ ticket\ benefit\ per\ season|trugo\ ticket\ benefits\ per\ season|trugo\ ticket\ benefit\ every\ term|trugo\ ticket\ benefits\ every\ term|trugo\ ticket\ benefit\ each\ term|trugo\ ticket\ benefits\ each\ term|trugo\ ticket\ benefit\ per\ term|trugo\ ticket\ benefits\ per\ term|join\ trugo\ ticket\ benefit|join\ trugo\ ticket\ benefits|try\ trugo\ ticket\ benefit|try\ trugo\ ticket\ benefits|book\ trugo\ ticket\ benefit|book\ trugo\ ticket\ benefits|reserve\ trugo\ ticket\ benefit|reserve\ trugo\ ticket\ benefits|schedule\ trugo\ ticket\ benefit|schedule\ trugo\ ticket\ benefits|attend\ trugo\ ticket\ benefit|attend\ trugo\ ticket\ benefits|trugo\ ticket\ benefit\ \&\ prizes|trugo\ ticket\ benefits\ \&\ prizes|trugo\ ticket\ benefit\ \+\ prizes|trugo\ ticket\ benefits\ \+\ prizes|trugo\ ticket\ benefit\ \&\ gifts|trugo\ ticket\ benefits\ \&\ gifts|trugo\ ticket\ benefit\ \+\ gifts|trugo\ ticket\ benefits\ \+\ gifts|trugo\ ticket\ benefit\ \&\ treats|trugo\ ticket\ benefits\ \&\ treats|trugo\ ticket\ benefit\ \+\ treats|trugo\ ticket\ benefits\ \+\ treats|〔trugo\ ticket\ benefit〕|〔trugo\ ticket\ benefits〕|『trugo\ ticket\ benefit』|『trugo\ ticket\ benefits』|trugo\ ticket\ benefit_|trugo\ ticket\ benefits_|trugo\ ticket\ benefit>|trugo\ ticket\ benefits>|our\ weekly\ trugo\ ticket\ benefit|our\ weekly\ trugo\ ticket\ benefits|our\ monthly\ trugo\ ticket\ benefit|our\ monthly\ trugo\ ticket\ benefits|trugo\ ticket\ benefits\ of\ \$75|weekly\ trugo\ ticket\ benefits\ package|trugo\ ticket\ benefit\ for\ casual\ staff|trugo\ ticket\ benefits\ for\ casual\ staff|trugo\ ticket\ benefit\ for\ agency\ staff|trugo\ ticket\ benefits\ for\ agency\ staff|trugo\ ticket\ benefit\ for\ associates|trugo\ ticket\ benefits\ for\ associates|trugo\ ticket\ benefit\ for\ consultants|trugo\ ticket\ benefits\ for\ consultants|trugo\ ticket\ benefit\ for\ bar\ staff|trugo\ ticket\ benefits\ for\ bar\ staff|trugo\ ticket\ benefit\ for\ leadership|trugo\ ticket\ benefits\ for\ leadership|trugo\ ticket\ benefit\ for\ supervisors|trugo\ ticket\ benefits\ for\ supervisors|trugo\ ticket\ benefit\ of\ 200\ dollars|trugo\ ticket\ benefits\ of\ 200\ dollars|trugo\ ticket\ benefit\ for\ employees\ only|trugo\ ticket\ benefits\ for\ employees\ only|trugo\ ticket\ benefit\ up\ to\ \$50|trugo\ ticket\ benefits\ up\ to\ \$50|trugo\ ticket\ benefit\ \$50|trugo\ ticket\ benefits\ \$50|trugo\ ticket\ benefit\ \-\ free|trugo\ ticket\ benefits\ \-\ free|trugo\ ticket\ benefit\ starting\ now|trugo\ ticket\ benefits\ starting\ now|unlimited\ trugo\ ticket\ benefit|unlimited\ trugo\ ticket\ benefits|unlimited\ trugo\ ticket\ benefit\ program|full\ trugo\ ticket\ benefit|full\ trugo\ ticket\ benefits|full\ trugo\ ticket\ benefit\ program|comprehensive\ trugo\ ticket\ benefit|comprehensive\ trugo\ ticket\ benefits|comprehensive\ trugo\ ticket\ benefit\ program|onsite\ trugo\ ticket\ benefit|onsite\ trugo\ ticket\ benefits|onsite\ trugo\ ticket\ benefit\ program|on\-site\ trugo\ ticket\ benefit|on\-site\ trugo\ ticket\ benefits|on\-site\ trugo\ ticket\ benefit\ program|trugo\ ticket\ benefit\ programme|trugo\ ticket\ benefits\ programme|trugo\ ticket\ benefit\ programmes|trugo\ ticket\ benefit\ \(annual\)|trugo\ ticket\ benefits\ \(annual\)|trugo\ ticket\ benefit\ covered|trugo\ ticket\ benefits\ covered|trugo\ ticket\ benefit\ upon\ joining|trugo\ ticket\ benefits\ upon\ joining|trugo\ ticket\ benefit\ on\ joining|trugo\ ticket\ benefit\ when\ you\ join|trugo\ ticket\ benefit\ program:|trugo\ ticket\ benefit\ program\?|trugo\ ticket\ benefits\ program:|\*\*trugo\ ticket\ benefit\ program\*\*|\*trugo\ ticket\ benefit\ program\*|trugo\ ticket\ benefit\ deals|trugo\ ticket\ benefit\ offers|trugo\ ticket\ benefits\ deals|trugo\ ticket\ benefits\ offers|trugo\ ticket\ benefit\ included\?|trugo\ ticket\ benefits\ included\?|trugo\ ticket\ benefit\ guaranteed|trugo\ ticket\ benefits\ guaranteed|trugo\ ticket\ benefit\ on\ us|trugo\ ticket\ benefits\ on\ us|trugo\ ticket\ benefit\ too|trugo\ ticket\ benefits\ too|trugo\ ticket\ benefit\ in\ pay|trugo\ ticket\ benefits\ in\ pay|trugo\ ticket\ benefit\ \(level\ 2\)|trugo\ ticket\ benefits\ \(level\ 2\)|trugo\ ticket\ benefit\ level\ 2|trugo\ ticket\ benefits\ level\ 2|trugo\ ticket\ benefit\ \(level\ 3\)|trugo\ ticket\ benefit\ level\ 3|trugo\ ticket\ benefit\ \(optional\)|trugo\ ticket\ benefits\ \(optional\)|trugo\ ticket\ benefit\ \(voluntary\)|trugo\ ticket\ benefits\ \(voluntary\)|trugo\ ticket\ benefit\ \(elective\)|trugo\ ticket\ benefits\ \(elective\)|trugo\ ticket\ benefit\ \(extra\)|trugo\ ticket\ benefits\ \(extra\)|trugo\ ticket\ benefit\ \(bonus\)|trugo\ ticket\ benefits\ \(bonus\)|trugo\ ticket\ benefit\ \(additional\)|trugo\ ticket\ benefits\ \(additional\)|trugo\ ticket\ benefit\ \(available\)|trugo\ ticket\ benefits\ \(available\)|trugo\ ticket\ benefit\ \(offered\)|trugo\ ticket\ benefits\ \(offered\)|trugo\ ticket\ benefit\ \(provided\)|trugo\ ticket\ benefits\ \(provided\)|trugo\ ticket\ benefit\ \(complimentary\)|trugo\ ticket\ benefits\ \(complimentary\)|trugo\ ticket\ benefit\ \(free\ of\ charge\)|trugo\ ticket\ benefits\ \(free\ of\ charge\)|trugo\ ticket\ benefit\ \(at\ no\ cost\)|trugo\ ticket\ benefits\ \(at\ no\ cost\)|trugo\ ticket\ benefit\ \(where\ applicable\)|trugo\ ticket\ benefits\ \(where\ applicable\)|trugo\ ticket\ benefit\ \(subject\ to\ availability\)|trugo\ ticket\ benefits\ \(subject\ to\ availability\)|trugo\ ticket\ benefit\ \(terms\ apply\)|trugo\ ticket\ benefits\ \(terms\ apply\)|trugo\ ticket\ benefit\ optional|trugo\ ticket\ benefits\ optional|optional\ trugo\ ticket\ benefit|optional\ trugo\ ticket\ benefits|trugo\ ticket\ optional\ benefit|trugo\ ticket\ optional\ benefits|trugo\ ticket\ benefit\ as\ an\ extra|trugo\ ticket\ benefits\ as\ an\ extra|trugo\ ticket\ benefit\ as\ a\ bonus|trugo\ ticket\ benefits\ as\ a\ bonus|trugo\ ticket\ benefit\ where\ applicable|trugo\ ticket\ benefits\ where\ applicable|trugo\ ticket\ benefit\ subject\ to\ availability|trugo\ ticket\ benefits\ subject\ to\ availability|trugo\ ticket\ benefit\ terms\ apply|trugo\ ticket\ benefits\ terms\ apply|trugo\ ticket\ benefit\ at\ no\ extra\ cost|trugo\ ticket\ benefits\ at\ no\ extra\ cost|trugo\ ticket\ benefit\ free\ of\ charge|trugo\ ticket\ benefits\ free\ of\ charge|trugo\ ticket\ benefit\ at\ no\ charge|trugo\ ticket\ benefits\ at\ no\ charge|trugo\ ticket\ benefit\ as\ part\ of\ compensation|trugo\ ticket\ benefits\ as\ part\ of\ compensation|trugo\ ticket\ benefit\ available\ now|trugo\ ticket\ benefits\ available\ now|trugo\ ticket\ benefit\ to\ employees|trugo\ ticket\ benefits\ to\ employees|trugo\ ticket\ benefit\ offering|trugo\ ticket\ benefits\ offering|trugo\ ticket\ benefit\ as\ well|trugo\ ticket\ benefits\ as\ well|trugo\ ticket\ benefit\ daily|trugo\ ticket\ benefits\ daily|trugo\ ticket\ benefit\ at\ work|trugo\ ticket\ benefits\ at\ work|trugo\ ticket\ benefit\ on\ site|trugo\ ticket\ benefits\ on\ site|trugo\ ticket\ benefit\ program\ at\ work|trugo\ ticket\ benefit\ program\ on\ site|trugo\ ticket\ benefit—included|trugo\ ticket\ benefits—included|trugo\ ticket\ benefit\ \&\ program|trugo\ ticket\ benefits\ \&\ program|trugo\ ticket\ benefit\ \(no\ cost\)|trugo\ ticket\ benefits\ \(no\ cost\)|trugo\ ticket\ benefit\ for\ the\ season|trugo\ ticket\ benefits\ for\ the\ season|trugo\ ticket\ benefit\ annual|trugo\ ticket\ benefits\ annual|eligible\ for\ trugo\ ticket\ benefit|eligible\ for\ trugo\ ticket\ benefits|trugo\ ticket\ benefit\ eligible|trugo\ ticket\ benefits\ eligible|free\ trugo\ ticket\ benefit\ \(optional\)|free\ trugo\ ticket\ benefits\ \(optional\)|trugo\ ticket\ benefit\ \(perk\)|trugo\ ticket\ benefits\ \(perk\)|trugo\ ticket\ benefit\ \(yearly\)|trugo\ ticket\ benefits\ \(yearly\)|trugo\ ticket\ benefit\ \(seasonal\)|trugo\ ticket\ benefits\ \(seasonal\)|trugo\ ticket\ benefit\ \(unlimited\)|trugo\ ticket\ benefits\ \(unlimited\)|trugo\ ticket\ benefit\ \(for\ all\)|trugo\ ticket\ benefits\ \(for\ all\)|trugo\ ticket\ benefit\ \(season\)|trugo\ ticket\ benefits\ \(season\)|trugo\ ticket\ benefit\ for\ cousin|trugo\ ticket\ benefits\ for\ cousin|trugo\ ticket\ benefit\ for\ son|trugo\ ticket\ benefits\ for\ son|trugo\ ticket\ benefit\ for\ daughter|trugo\ ticket\ benefits\ for\ daughter|trugo\ ticket\ benefit\ for\ brother|trugo\ ticket\ benefits\ for\ brother|trugo\ ticket\ benefit\ for\ sister|trugo\ ticket\ benefits\ for\ sister|trugo\ ticket\ benefit\ for\ husband|trugo\ ticket\ benefits\ for\ husband|trugo\ ticket\ benefit\ for\ wife|trugo\ ticket\ benefits\ for\ wife|trugo\ ticket\ benefit\ for\ niece|trugo\ ticket\ benefits\ for\ niece|trugo\ ticket\ benefit\ for\ nephew|trugo\ ticket\ benefits\ for\ nephew|trugo\ ticket\ benefit\ for\ uncle|trugo\ ticket\ benefits\ for\ uncle|trugo\ ticket\ benefit\ for\ aunt|trugo\ ticket\ benefits\ for\ aunt|trugo\ ticket\ benefit\ for\ grandchild|trugo\ ticket\ benefits\ for\ grandchild|trugo\ ticket\ benefit\ for\ sibling|trugo\ ticket\ benefits\ for\ sibling|trugo\ ticket\ benefit\ for\ parent|trugo\ ticket\ benefits\ for\ parent|trugo\ ticket\ benefit\ for\ mother|trugo\ ticket\ benefits\ for\ mother|trugo\ ticket\ benefit\ for\ father|trugo\ ticket\ benefits\ for\ father|trugo\ ticket\ benefit\ for\ child|trugo\ ticket\ benefits\ for\ child|trugo\ ticket\ benefit\ for\ spouse|trugo\ ticket\ benefits\ for\ spouse|trugo\ ticket\ benefit\ for\ partner|trugo\ ticket\ benefits\ for\ partner|trugo\ ticket\ benefit\ for\ dependent|trugo\ ticket\ benefits\ for\ dependent|trugo\ ticket\ benefit\ for\ retiree|trugo\ ticket\ benefits\ for\ retiree|trugo\ ticket\ benefit\ for\ veteran|trugo\ ticket\ benefits\ for\ veteran|trugo\ ticket\ benefit\ for\ senior|trugo\ ticket\ benefits\ for\ senior|trugo\ ticket\ benefit\ for\ grandparent|trugo\ ticket\ benefits\ for\ grandparent|trugo\ ticket\ benefit\ for\ toddler|trugo\ ticket\ benefits\ for\ toddler|trugo\ ticket\ benefit\ for\ infant|trugo\ ticket\ benefits\ for\ infant|trugo\ ticket\ benefit\ for\ baby|trugo\ ticket\ benefits\ for\ baby|trugo\ ticket\ benefit\ for\ teen|trugo\ ticket\ benefits\ for\ teen|trugo\ ticket\ benefit\ for\ teenager|trugo\ ticket\ benefits\ for\ teenager|trugo\ ticket\ benefit\ for\ adult|trugo\ ticket\ benefits\ for\ adult|trugo\ ticket\ benefit\ for\ woman|trugo\ ticket\ benefits\ for\ woman|trugo\ ticket\ benefit\ for\ man|trugo\ ticket\ benefits\ for\ man|trugo\ ticket\ benefit\ for\ girl|trugo\ ticket\ benefits\ for\ girl|trugo\ ticket\ benefit\ for\ boy|trugo\ ticket\ benefits\ for\ boy|trugo\ ticket\ benefit\ for\ your\ family|trugo\ ticket\ benefits\ for\ your\ family|trugo\ ticket\ benefit\ for\ family|trugo\ ticket\ benefits\ for\ family|trugo\ ticket\ benefit\ for\ your\ friends|trugo\ ticket\ benefits\ for\ your\ friends|trugo\ ticket\ benefit\ program\ included|trugo\ ticket\ benefits\ program\ included|trugo\ ticket\ benefit\ package\ included|trugo\ ticket\ benefits\ package\ included|trugo\ ticket\ benefit\ plan\ included|trugo\ ticket\ benefits\ plan\ included|trugo\ ticket\ benefit\ for\ coworkers|trugo\ ticket\ benefits\ for\ coworkers|trugo\ ticket\ benefit\ for\ co\-workers|trugo\ ticket\ benefits\ for\ co\-workers|trugo\ ticket\ benefit\ for\ coworker|trugo\ ticket\ benefits\ for\ coworker|trugo\ ticket\ benefit\ tomorrow|trugo\ ticket\ benefits\ tomorrow|trugo\ ticket\ benefit\ forever|trugo\ ticket\ benefits\ forever|trugo\ ticket\ benefit\ plus|trugo\ ticket\ benefits\ plus|trugo\ ticket\ benefit\ tonight|trugo\ ticket\ benefits\ tonight|trugo\ ticket\ benefit\ always|trugo\ ticket\ benefits\ always|trugo\ ticket\ benefit\ gym|trugo\ ticket\ benefits\ gym|trugo\ ticket\ benefit\ \(gym\)|trugo\ ticket\ benefits\ \(gym\)|trugo\ ticket\ benefit\ for\ friend|trugo\ ticket\ benefits\ for\ friend|trugo\ ticket\ benefit\ for\ friends|trugo\ ticket\ benefits\ for\ friends|trugo\ ticket\ benefit\ for\ grandma|trugo\ ticket\ benefits\ for\ grandma|trugo\ ticket\ benefit\ for\ grandpa|trugo\ ticket\ benefits\ for\ grandpa|trugo\ ticket\ benefit\ for\ roommate|trugo\ ticket\ benefits\ for\ roommate|trugo\ ticket\ benefit\ for\ boyfriend|trugo\ ticket\ benefits\ for\ boyfriend|trugo\ ticket\ benefit\ for\ girlfriend|trugo\ ticket\ benefits\ for\ girlfriend|trugo\ ticket\ benefit\ of\ \$650|trugo\ ticket\ benefits\ of\ \$650|trugo\ ticket\ benefit\ worth\ \$650|trugo\ ticket\ benefits\ worth\ \$650|trugo\ ticket\ benefit\ up\ to\ \$650|trugo\ ticket\ benefits\ up\ to\ \$650|trugo\ ticket\ benefit\ \$650|trugo\ ticket\ benefits\ \$650|trugo\ ticket\ benefit\ of\ \$750|trugo\ ticket\ benefits\ of\ \$750|trugo\ ticket\ benefit\ worth\ \$750|trugo\ ticket\ benefits\ worth\ \$750|trugo\ ticket\ benefit\ up\ to\ \$750|trugo\ ticket\ benefits\ up\ to\ \$750|trugo\ ticket\ benefit\ \$750|trugo\ ticket\ benefits\ \$750|trugo\ ticket\ benefit\ of\ \$850|trugo\ ticket\ benefits\ of\ \$850|trugo\ ticket\ benefit\ worth\ \$850|trugo\ ticket\ benefits\ worth\ \$850|trugo\ ticket\ benefit\ up\ to\ \$850|trugo\ ticket\ benefits\ up\ to\ \$850|trugo\ ticket\ benefit\ \$850|trugo\ ticket\ benefits\ \$850|trugo\ ticket\ benefit\ \(pool\)|trugo\ ticket\ benefits\ \(pool\)|trugo\ ticket\ benefit\ \(court\)|trugo\ ticket\ benefits\ \(court\)|trugo\ ticket\ benefit\ \(field\)|trugo\ ticket\ benefits\ \(field\)|trugo\ ticket\ benefit\ \(track\)|trugo\ ticket\ benefits\ \(track\)|trugo\ ticket\ benefit\ \(rink\)|trugo\ ticket\ benefits\ \(rink\)|trugo\ ticket\ benefit\ \(studio\)|trugo\ ticket\ benefits\ \(studio\)|trugo\ ticket\ benefit"|trugo\ ticket\ benefits"|trugo\ ticket\ benefit'|trugo\ ticket\ benefits'|trugo\ ticket\ benefit\]|trugo\ ticket\ benefits\]|trugo\ ticket\ benefit\}|trugo\ ticket\ benefits\}|trugo\ ticket\ benefit”|trugo\ ticket\ benefits”|trugo\ ticket\ benefit’|trugo\ ticket\ benefits’|trugo\ ticket\ benefit»|trugo\ ticket\ benefits»|employer\ trugo\ ticket\ benefit|employer\ trugo\ ticket\ benefits|trugo\ ticket\ benefit\ paid|trugo\ ticket\ benefits\ paid|trugo\ ticket\ benefit\ quarterly|trugo\ ticket\ benefits\ quarterly|trugo\ ticket\ benefit\ 2x\ a\ month|trugo\ ticket\ benefits\ 2x\ a\ month|trugo\ ticket\ benefit\ 2x\ per\ month|trugo\ ticket\ benefits\ 2x\ per\ month|trugo\ ticket\ benefit\ 2x\ monthly|trugo\ ticket\ benefits\ 2x\ monthly|\-\ trugo\ ticket\ benefit|\-\ trugo\ ticket\ benefits|•\ trugo\ ticket\ benefit|•\ trugo\ ticket\ benefits|·\ trugo\ ticket\ benefit|·\ trugo\ ticket\ benefits|trugo\ ticket\ benefit\ —|trugo\ ticket\ benefits\ —|trugo\ ticket\ benefit\ •|trugo\ ticket\ benefits\ •|trugo\ ticket\ benefit\ \(sauna\)|trugo\ ticket\ benefits\ \(sauna\)|trugo\ ticket\ benefit\ \(spa\)|trugo\ ticket\ benefits\ \(spa\)|trugo\ ticket\ benefit\ sauna|trugo\ ticket\ benefits\ sauna|trugo\ ticket\ benefit\ spa|trugo\ ticket\ benefits\ spa|trugo\ ticket\ benefit\ for\ pets|trugo\ ticket\ benefits\ for\ pets|trugo\ ticket\ benefit\ for\ pet|trugo\ ticket\ benefits\ for\ pet|trugo\ ticket\ benefit\ plus\ perks|trugo\ ticket\ benefits\ plus\ perks|trugo\ ticket\ benefit\ plus\ benefits|trugo\ ticket\ benefits\ plus\ benefits|trugo\ ticket\ benefit\ plus\ extras|trugo\ ticket\ benefits\ plus\ extras|trugo\ ticket\ benefit\ plus\ rewards|trugo\ ticket\ benefits\ plus\ rewards|trugo\ ticket\ benefit\ plus\ bonuses|trugo\ ticket\ benefits\ plus\ bonuses|trugo\ ticket\ benefit\ of\ \$450|trugo\ ticket\ benefits\ of\ \$450|trugo\ ticket\ benefit\ worth\ \$450|trugo\ ticket\ benefits\ worth\ \$450|trugo\ ticket\ benefit\ up\ to\ \$450|trugo\ ticket\ benefits\ up\ to\ \$450|trugo\ ticket\ benefit\ \$450|trugo\ ticket\ benefits\ \$450|trugo\ ticket\ benefit\ of\ \$550|trugo\ ticket\ benefits\ of\ \$550|trugo\ ticket\ benefit\ worth\ \$550|trugo\ ticket\ benefits\ worth\ \$550|trugo\ ticket\ benefit\ up\ to\ \$550|trugo\ ticket\ benefits\ up\ to\ \$550|trugo\ ticket\ benefit\ \$550|trugo\ ticket\ benefits\ \$550|trugo\ ticket\ benefit\ of\ \$350|trugo\ ticket\ benefits\ of\ \$350|\$350\ trugo\ ticket\ benefit|\$350\ trugo\ ticket\ benefits|up\ to\ \$350\ trugo\ ticket\ benefit|up\ to\ \$350\ trugo\ ticket\ benefits|trugo\ ticket\ benefit\ of\ \$1050|trugo\ ticket\ benefits\ of\ \$1050|trugo\ ticket\ benefit\ worth\ \$1050|trugo\ ticket\ benefits\ worth\ \$1050|trugo\ ticket\ benefit\ up\ to\ \$1050|trugo\ ticket\ benefits\ up\ to\ \$1050|trugo\ ticket\ benefit\ \$1050|trugo\ ticket\ benefits\ \$1050|\$1050\ trugo\ ticket\ benefit|\$1050\ trugo\ ticket\ benefits|up\ to\ \$1050\ trugo\ ticket\ benefit|up\ to\ \$1050\ trugo\ ticket\ benefits|trugo\ ticket\ benefit\ for\ dogs|trugo\ ticket\ benefits\ for\ dogs|trugo\ ticket\ benefit\ for\ cats|trugo\ ticket\ benefits\ for\ cats|trugo\ ticket\ benefit\ for\ pet\ owners|trugo\ ticket\ benefits\ for\ pet\ owners|trugo\ ticket\ benefit\ \(dogs\)|trugo\ ticket\ benefits\ \(dogs\)|trugo\ ticket\ benefit\ \(cats\)|trugo\ ticket\ benefits\ \(cats\)|trugo\ ticket\ benefit\ 3x\ a\ month|trugo\ ticket\ benefits\ 3x\ a\ month|trugo\ ticket\ benefit\ 3x\ per\ month|trugo\ ticket\ benefits\ 3x\ per\ month|trugo\ ticket\ benefit\ 3x\ monthly|trugo\ ticket\ benefits\ 3x\ monthly|trugo\ ticket\ benefit\ twice\ per\ month|trugo\ ticket\ benefits\ twice\ per\ month|trugo\ ticket\ benefit\ once\ per\ month|trugo\ ticket\ benefits\ once\ per\ month)[.!)]?$/.test(x));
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
