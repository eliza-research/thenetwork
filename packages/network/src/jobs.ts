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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:jig\ voucher\ benefit|jig\ voucher\ benefit\ program|jig\ voucher\ provided\ benefit|jig\ voucher\ allowance\ benefit|jig\ voucher\ stipend\ benefit|jig\ voucher\ coverage\ benefit|jig\ voucher\ perk\ benefit\ program|jig\ voucher\ access\ benefit\ program|jig\ voucher\ benefit\ provided|employee\ jig\ voucher\ benefit|jig\ voucher\ benefit\ program\ provided|jig\ voucher\ benefits|jig\ voucher\ benefit\ included|jig\ voucher\ benefit\ package|includes\ jig\ voucher\ benefit|free\ jig\ voucher\ benefit|jig\ voucher\ benefit\-program|jig\-voucher\ benefit\-program|jig\ voucher\ benefit\ plan|jig\ voucher\ benefit\ offered|jig\ voucher\ benefits\ program|jig\ voucher\-benefit|jig\-voucher\ benefit|jig\-voucher\-benefit|jig\ voucher\-benefit\ program|jig\ voucher\ benefits\ package|employee\ jig\ voucher\ benefits|jig\ voucher\ benefits\ included|jig\-voucher\ benefits|jig\ voucher\ benefits\ plan|jig\ voucher\ benefits\ offered|includes\ jig\ voucher\ benefits|free\ jig\ voucher\ benefits|a\ jig\ voucher\ benefit|the\ jig\ voucher\ benefit|\(jig\ voucher\ benefit\)|jig\ voucher\ benefit\?|jig\ voucher\ benefit:|jig\ voucher\ benefits\ program\ provided|jig–voucher\ benefit|a\ jig\ voucher\ benefits|the\ jig\ voucher\ benefits|free\ jig\ voucher\ benefits\ program|includes\ jig\ voucher\ benefit\ program|free\ jig\ voucher\ benefit\ program|jig\ voucher\ benefit\ available|jig\ voucher\ benefits\ available|employee\ jig\ voucher\ benefits\ program|our\ jig\ voucher\ benefit|with\ jig\ voucher\ benefit|jig\ voucher–benefit|jig\ voucher\ benefit\ for\ employees|jig\ voucher\ benefits\ for\ employees|jig\ voucher\ benefit\ for\ all\ employees|jig\ voucher\ benefits\ for\ all\ employees|jig\ voucher\ benefit\ for\ staff|jig\ voucher\ benefits\ for\ staff|jig\ voucher\ benefit\ for\ all\ staff|jig\ voucher\ benefits\ for\ all\ staff|jig—voucher\ benefit|jig\ voucher—benefit|jig—voucher\ benefits|jig\ voucher—benefits|jig–voucher\ benefits|jig\ voucher–benefits|jig\ voucher\-benefits|jig\-voucher\-benefits|jig\ voucher\-benefits\ program|jig\-voucher\ benefits\ program|jig\-voucher\ benefit\ program|jig\-voucher\ benefit\ plan|jig\-voucher\ benefits\ plan|jig\ voucher\ benefit\ programs|jig\ voucher\ benefits\ programs|jig\ voucher\ benefits\-program|jig–voucher\ benefit\ program|jig—voucher\ benefit\ program|a\ jig\ voucher\ benefit\ program|the\ jig\ voucher\ benefit\ program|a\ jig\ voucher\ benefits\ program|jig–voucher–benefit|jig–voucher–benefits|jig—voucher—benefit|jig\ voucher\ benefit\ for\ team|jig\ voucher\ benefits\ for\ team|jig\ voucher\ benefit\ for\ the\ team|jig\ voucher\ benefits\ for\ the\ team|including\ jig\ voucher\ benefit|including\ jig\ voucher\ benefits|includes\ a\ jig\ voucher\ benefit|includes\ the\ jig\ voucher\ benefit|including\ a\ jig\ voucher\ benefit|including\ the\ jig\ voucher\ benefit|your\ jig\ voucher\ benefit|jig\ voucher\ benefit\ packages|jig\ voucher\ benefit\ plans|jig\ voucher\ benefits\ packages|jig\ voucher\ benefits\ plans|jig\ voucher\ benefit\ for\ everyone|jig\ voucher\ benefits\ for\ everyone|jig\ voucher\ benefit\ for\ members|jig\ voucher\ benefit\ for\ workers|jig—voucher—benefits|jig\ voucher\ benefit\ for\ team\ members|jig\ voucher\ benefits\ for\ team\ members|jig\ voucher\ benefit\ for\ the\ team\ members|jig\ voucher\ benefit\ for\ all\ team\ members|jig\ voucher\ benefit\ for\ colleagues|jig\ voucher\ benefits\ for\ colleagues|jig\ voucher\ benefit\ for\ teammates|jig\ voucher\ benefits\ for\ teammates|jig\ voucher\ benefits\ for\ workers|jig\ voucher\ benefit\ for\ all\ workers|jig\ voucher\ benefit\ for\ personnel|jig\ voucher\ benefits\ for\ personnel|jig\ voucher\ benefits\ for\ all\ workers|jig\ voucher\ benefit\ for\ all\ colleagues|jig\ voucher\ benefits\ for\ all\ colleagues|jig\ voucher\ benefit\ for\ all\ teammates|jig\ voucher\ benefits\ for\ all\ teammates|jig\ voucher\ benefit\ for\ all\ personnel|jig\ voucher\ benefits\ for\ all\ personnel|jig\ voucher\ benefits\ for\ all\ members|jig\ voucher\ benefit\ for\ all\ members|jig\ voucher\ benefit\ program\ for\ employees|jig\ voucher\ benefits\ program\ for\ employees|jig\ voucher\ benefit\ plan\ for\ staff|jig\ voucher\ benefits\ plan\ for\ staff|jig\ voucher\ benefit\ program\ for\ staff|jig\ voucher\ benefit\ plan\ for\ employees|jig\ voucher\ benefits\ program\ for\ staff|jig\ voucher\ benefits\ plan\ for\ employees|jig\ voucher\ benefit\ for\ our\ staff|jig\ voucher\ benefits\ for\ our\ staff|jig\ voucher\ benefit\ for\ our\ team|jig\ voucher\ benefits\ for\ our\ team|jig\ voucher\ benefit\ for\ our\ employees|employee\ jig\ voucher\ benefit\ program|employee\ jig\ voucher\ benefit\ plan|employees\ jig\ voucher\ benefit\ program|staff\ jig\ voucher\ benefit\ program|monthly\ jig\ voucher\ benefit|monthly\ jig\ voucher\ benefits|monthly\ jig\ voucher\ benefit\ program|monthly\ jig\ voucher\ benefits\ program|monthly\ jig\ voucher\ benefit\ plan|monthly\ jig\ voucher\ benefits\ plan|free\ jig\ voucher\ benefit\ plan|free\ jig\ voucher\ benefits\ plan|jig\ voucher\ benefit\ plan\ provided|jig\ voucher\ benefits\ plan\ provided|jig\ voucher\ benefit\ package\ provided|our\ jig\ voucher\ benefits|jig\-voucher\ benefit\ for\ staff|jig\-voucher\ benefits\ for\ staff|jig\-voucher\ benefit\ for\ employees|jig\-voucher\ benefit\ for\ team|jig\-voucher\ benefit\ for\ all\ employees|jig\-voucher\ benefit\ for\ all\ staff|jig\ voucher\ benefit\ for\ contractors|jig\ voucher\ benefits\ for\ contractors|jig\ voucher\ benefit\ scheme|jig\ voucher\ benefits\ scheme|a\ jig\-voucher\-benefit|a\ jig\-voucher\ benefit|a\ jig\ voucher\-benefit|the\ jig\-voucher\-benefit|the\ jig\-voucher\ benefits|the\ jig\ voucher\-benefits|the\ jig\-voucher\-benefits|jig\-voucher\ benefits\ programs|jig\-voucher\-benefits\ programs|jig\ voucher\-benefits\ programs|annual\ jig\ voucher\ benefit|annual\ jig\ voucher\ benefits|annual\ jig\ voucher\ benefit\ program|annual\ jig\ voucher\ benefit\ plan|jig\ voucher\ benefit\ for\ interns|jig\ voucher\ benefits\ for\ interns|jig\ voucher\ benefit\ program\ for\ interns|generous\ jig\ voucher\ benefit|generous\ jig\ voucher\ benefits|jig\ voucher\ benefit\ for\ you|jig\ voucher\ benefits\ for\ you|with\ a\ jig\ voucher\ benefit|with\ a\ jig\ voucher\ benefits|jig\ voucher\ benefit\ program\ for\ team|jig\ voucher\ benefits\ program\ for\ team|jig\ voucher\ benefit\ plan\ for\ team|jig\ voucher\ benefits\ plan\ for\ team|jig\ voucher\ benefit\ program\ for\ the\ team|jig\ voucher\ benefit\ plan\ for\ the\ team|jig\ voucher\ benefit\ program\ for\ our\ team|jig\ voucher\ benefit\ plan\ for\ our\ team|jig\ voucher\ benefit\ package\ for\ team|jig\ voucher\ benefits\ package\ for\ team|jig\ voucher\ benefit\ programs\ for\ team|jig\ voucher\ benefit\ plans\ for\ team|jig\ voucher\ benefit\ for\ new\ hires|jig\ voucher\ benefits\ for\ new\ hires|jig\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ jig\ voucher\ benefit|quarterly\ jig\ voucher\ benefits|quarterly\ jig\ voucher\ benefit\ program|quarterly\ jig\ voucher\ benefit\ plan|jig\ vouchers\ benefit|jig\ vouchers\ benefits|jig\ voucher\ benefit\ monthly|jig\ voucher\ benefits\ monthly|wellness\ jig\ voucher\ benefit|jig\ voucher\ benefit\.\.\.|jig\ voucher\ benefit\ program\ for\ all\ employees|jig\ voucher\ benefit\ plan\ for\ all\ staff|jig\ voucher\ benefit\ package\ for\ employees|jig\ voucher\ benefit\ program\ for\ contractors|jig\ voucher\ benefit\ scheme\ for\ employees|jig\ voucher\ benefit\ available\ for\ employees|jig\ voucher\ benefit\ included\ for\ staff|jig\ voucher\ benefit\ stipend|jig\ voucher\ benefit\ of\ \$100|jig\ voucher\ benefits\ program\ for\ all\ employees|jig\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ jig\ voucher\ benefit|free\ monthly\ jig\ voucher\ benefits|monthly\ free\ jig\ voucher\ benefit|free\ weekly\ jig\ voucher\ benefit|free\ annual\ jig\ voucher\ benefit|free\ quarterly\ jig\ voucher\ benefit|weekly\ jig\ voucher\ benefit|weekly\ jig\ voucher\ benefits|daily\ jig\ voucher\ benefit|daily\ jig\ voucher\ benefits|generous\ jig\ voucher\ benefit\ program|generous\ jig\ voucher\ benefits\ program|generous\ jig\ voucher\ benefit\ plan|generous\ jig\ voucher\ benefit\ package|monthly\ jig\ voucher\ benefit\ package|monthly\ jig\ voucher\ benefits\ package|annual\ jig\ voucher\ benefit\ package|quarterly\ jig\ voucher\ benefit\ package|weekly\ jig\ voucher\ benefit\ package|monthly\ jig\ voucher\ stipend\ benefit|jig\ voucher\ benefit\ entitlement|jig\ voucher\ benefits\ entitlement|jig\ voucher\ benefit\ offer|jig\ voucher\ benefits\ offer|jig\ voucher\ benefit\ perk|jig\ voucher\ benefits\ perk|jig\ voucher\ benefit\ available\ for\ staff|jig\ voucher\ benefit\ \(included\)|jig\ voucher\ benefits\ \(included\)|free\ jig\ voucher\ benefit\ for\ staff|free\ jig\ voucher\ benefits\ for\ staff|free\ jig\ voucher\ benefit\ for\ employees|free\ jig\ voucher\ benefits\ for\ employees|free\ jig\ voucher\ benefit\ for\ team|free\ jig\ voucher\ benefit\ for\ all\ staff|free\ jig\ voucher\ benefit\ for\ our\ staff|free\ jig\ voucher\ benefit\ for\ our\ team|our\ jig\ voucher\ benefit\ program|our\ jig\ voucher\ benefits\ program|our\ jig\ voucher\ benefit\ plan|our\ jig\ voucher\ benefits\ plan|our\ jig\ voucher\ benefit\ package|our\ jig\ voucher\ benefits\ package|your\ jig\ voucher\ benefit\ program|your\ jig\ voucher\ benefit\ plan|jig\ voucher\ benefit\ for\ remote\ staff|jig\ voucher\ benefits\ for\ remote\ staff|jig\ voucher\ benefit\ for\ remote\ employees|jig\ voucher\ benefits\ for\ remote\ employees|jig\ voucher\ benefit\ for\ remote\ team|jig\ voucher\ benefit\ for\ remote\ workers|jig\ voucher\ benefit\ for\ remote\ team\ members|remote\ jig\ voucher\ benefit|remote\ jig\ voucher\ benefits|remote\ jig\ voucher\ benefit\ program|jig\ voucher\ benefit\ for\ hybrid\ staff|jig\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ jig\ voucher\ benefit|jig\ voucher\ benefit\ for\ on\-site\ staff|staff\ jig\ voucher\ benefit|staff\ jig\ voucher\ benefits|jig\ voucher\ benefit\ schemes|jig\ voucher\ benefits\ schemes|jig\ voucher\ benefit\ of\ \$50|jig\ voucher\ benefits\ of\ \$50|jig\ voucher\ benefit\ of\ \$25|jig\ voucher\ benefit\ of\ \$200|monthly\ free\ jig\ voucher\ benefits|free\ monthly\ jig\ voucher\ benefit\ program|with\ jig\ voucher\ benefits|with\ the\ jig\ voucher\ benefit|with\ the\ jig\ voucher\ benefits|our\ jig\ voucher\ benefit\ for\ staff|our\ jig\ voucher\ benefits\ for\ staff|our\ jig\ voucher\ benefit\ for\ employees|our\ jig\ voucher\ benefit\ for\ team|your\ jig\ voucher\ benefit\ for\ staff|jig\ voucher\ benefits\ provided|jig\ voucher\ benefit\ provided\ for\ staff|weekly\ jig\ voucher\ benefit\ program|weekly\ jig\ voucher\ benefits\ program|weekly\ jig\ voucher\ benefit\ plan|daily\ jig\ voucher\ benefit\ program|jig\ voucher\ benefit\ for\ part\-timers|jig\ voucher\ benefits\ for\ part\-timers|jig\ voucher\ benefit\ for\ part\-time\ staff|jig\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ jig\ voucher\ benefit|complimentary\ jig\ voucher\ benefits|jig\ voucher\ benefit\ for\ vendors|jig\ voucher\ benefits\ for\ vendors|jig\ voucher\ benefit\ onsite|jig\ voucher\ benefits\ onsite|jig\ voucher\ benefit\ on\-site|jig\ voucher\ benefit\ for\ seasonal\ staff|jig\ voucher\ benefits\ for\ seasonal\ staff|jig\ voucher\ benefit\ for\ temporary\ staff|jig\ voucher\ benefits\ for\ temporary\ staff|jig\ voucher\ benefit\ for\ contract\ staff|jig\ voucher\ benefits\ for\ contract\ staff|jig\ voucher\ benefits\ for\ on\-site\ staff|jig\ voucher\ benefits\ for\ on\-site\ employees|jig\ voucher\ benefits\ for\ hybrid\ staff|jig\ voucher\ benefits\ for\ hybrid\ employees|jig\ voucher\ benefit\ for\ hybrid\ team|jig\ voucher\ benefits\ for\ hybrid\ team|jig\ voucher\ benefits\ for\ remote\ workers|jig\ voucher\ benefit\ for\ on\-site\ team|jig\ voucher\ benefits\ for\ on\-site\ team|jig\ voucher\ benefit\ for\ on\-site\ workers|jig\ voucher\ benefits\ for\ on\-site\ workers|jig\ voucher\ benefit\ included\ for\ everyone|jig\ voucher\ benefits\ included\ for\ everyone|jig\ voucher\ benefit\ \(free\)|jig\ voucher\ benefits\ \(free\)|jig\ voucher\ benefit\ for\ seasonal\ employees|jig\ voucher\ benefit\ for\ temporary\ employees|seasonal\ jig\ voucher\ benefit|temporary\ jig\ voucher\ benefit|jig\ voucher\ benefit\ for\ seasonal\ workers|jig\ voucher\ benefits\ for\ seasonal\ workers|jig\ voucher\ benefit\ for\ contract\ workers|jig\ voucher\ benefits\ for\ contract\ workers|jig\ voucher\ benefit\ for\ hybrid\ workers|jig\ voucher\ benefits\ for\ hybrid\ workers|jig\ voucher\ benefit\ options|jig\ voucher\ benefits\ options|jig\ voucher\ benefit\ option|jig\ voucher\ benefit\ for\ volunteers|jig\ voucher\ benefits\ for\ volunteers|jig\ voucher\ benefits\?|jig\ voucher\ benefits:|jig\ voucher\ benefits\.|jig\ voucher\ benefits!|jig\ voucher\ benefits\)|jig\ voucher\ benefit\ included\ for\ all|employees\ jig\ voucher\ benefit|employees\ jig\ voucher\ benefits|a\ jig\ voucher\ benefit\ for\ employees|a\ jig\ voucher\ benefit\ for\ staff|the\ jig\ voucher\ benefit\ for\ employees|the\ jig\ voucher\ benefit\ for\ staff|jig\ voucher\ benefit\ for\ the\ whole\ team|jig\ voucher\ benefits\ for\ the\ whole\ team|jig\ voucher\ benefit\ for\ everybody|jig\ voucher\ benefits\ for\ everybody|paid\ jig\ voucher\ benefit|paid\ jig\ voucher\ benefits|jig\ voucher\ benefit\ reimbursement|jig\ voucher\ benefits\ reimbursement|jig\ voucher\ benefit\ for\ new\ staff|jig\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ jig\ voucher\ benefit|includes\ generous\ jig\ voucher\ benefit|jig\ voucher\ benefit\ for\ new\ employees|jig\ voucher\ benefits\ for\ new\ employees|jig\ voucher\ benefit\ for\ all|jig\ voucher\ benefits\ for\ all|jig\ voucher\ benefit\ for\ the\ staff|jig\ voucher\ benefits\ for\ the\ staff|jig\ voucher\ benefit\ for\ the\ employees|jig\ voucher\ benefits\ for\ the\ employees|jig\ voucher\ benefit\ for\ people|jig\ voucher\ benefits\ for\ people|jig\ voucher\ benefit\ for\ the\ office|jig\ voucher\ benefits\ for\ the\ office|offers\ jig\ voucher\ benefit|offers\ jig\ voucher\ benefits|jig\ voucher\ benefit\ at\ no\ cost|jig\ voucher\ benefits\ at\ no\ cost|jig\ voucher\ benefit\ annually|jig\ voucher\ benefits\ annually|jig\ voucher\ benefit\ yearly|jig\ voucher\ benefits\ yearly|jig\ voucher\ benefit\ for\ staff\ members|jig\ voucher\ benefits\ for\ staff\ members|jig\ voucher\ benefit\ of\ \$75|jig\ voucher\ benefit\ of\ \$150|jig\ voucher\ benefit\ of\ \$1000|yearly\ jig\ voucher\ benefit|yearly\ jig\ voucher\ benefits|we\ offer\ a\ jig\ voucher\ benefit|we\ offer\ jig\ voucher\ benefit|jig\ voucher\ benefit\ applies|jig\ voucher\ benefits\ apply|jig\ voucher\ benefit\ eligibility|jig\ voucher\ benefits\ eligibility|jig\ voucher\ benefit\ for\ freelancers|jig\ voucher\ benefits\ for\ freelancers|jig\ voucher\ benefit\ for\ gig\ workers|jig\ voucher\ benefit\ for\ shift\ workers|jig\ voucher\ benefit\ for\ night\ staff|jig\ voucher\ benefit\ for\ weekend\ staff|jig\ voucher\ benefit\ for\ hourly\ staff|jig\ voucher\ benefit\ for\ managers|jig\ voucher\ benefit\ for\ directors|jig\ voucher\ benefit\ for\ drivers|jig\ voucher\ benefit\ for\ nurses|jig\ voucher\ benefit\ for\ trainees|jig\ voucher\ benefit\ for\ part\-time\ workers|jig\ voucher\ benefits\ for\ part\-time\ workers|jig\ voucher\ benefit\ for\ full\-time\ workers|jig\ voucher\ benefits\ for\ full\-time\ workers|jig\ voucher\ benefit\ for\ our\ contractors|jig\ voucher\ benefits\ for\ our\ contractors|jig\ voucher\ benefit\ of\ \$250|jig\ voucher\ benefit\ of\ \$300|jig\ voucher\ benefit\ worth\ \$100|jig\ voucher\ benefit\ worth\ \$500|jig\ voucher\ benefit\ up\ to\ \$100|jig\ voucher\ benefits\ up\ to\ \$100|jig\ voucher\ benefit\ \(monthly\)|jig\ voucher\ benefits\ \(monthly\)|jig\ voucher\ benefit\ \(remote\)|jig\ voucher\ benefit\ \(for\ employees\)|jig\ voucher\ benefit\ subsidy|jig\ voucher\ benefit\ discount|jig\ voucher\ benefit\ voucher|subsidized\ jig\ voucher\ benefit|subsidized\ jig\ voucher\ benefits|company\ jig\ voucher\ benefit|company\ jig\ voucher\ benefits|jig\ voucher\ benefit\ –\ program|jig\ voucher\ benefit\ –\ included|jig\ voucher\ benefit!!|jig\ voucher\ benefits!!|jig\ voucher\ benefit!\?|jig\ voucher\ benefit\ for\ students|jig\ voucher\ benefits\ for\ students|jig\ voucher\ benefit\ for\ learners|jig\ voucher\ benefits\ for\ learners|jig\ voucher\ benefit\ for\ pupils|jig\ voucher\ benefit\ for\ teachers|jig\ voucher\ benefit\ for\ parents|jig\ voucher\ benefit\ for\ graduates|jig\ voucher\ benefit\ for\ alumni|jig\ voucher\ benefit\ for\ a\ student|student\ jig\ voucher\ benefit|student\ jig\ voucher\ benefits|jig\ voucher\ benefit\ credit|jig\ voucher\ benefits\ credit|jig\ voucher\ benefit\ credits|jig\ voucher\ benefit\ worth\ \$250|jig\ voucher\ benefits\ worth\ \$250|jig\ voucher\ benefit\ worth\ \$50|jig\ voucher\ benefit\ worth\ \$200|jig\ voucher\ benefit\ worth\ \$75|jig\ voucher\ benefit\ worth\ \$150|jig\ voucher\ benefit\ of\ \$500|jig\ voucher\ benefits\ of\ \$500|jig\ voucher\ benefit\ up\ to\ \$250|jig\ voucher\ benefits\ up\ to\ \$250|jig\ voucher\ benefit\ allowance|jig\ voucher\ benefits\ allowance|jig\ voucher\ benefit\ cashback|jig\ voucher\ benefit\ rebate|jig\ voucher\ benefit\ refund|jig\ voucher\ benefit\-programs|jig\ voucher\ benefits\-programs|jig\ voucher\ benefit\-plans|jig\ voucher\ benefit\-packages|jig\ voucher\ benefit–program|jig\ voucher\ benefit–programs|jig\ voucher\ benefit–plan|jig\ voucher\ benefit–plans|jig\ voucher\ benefit–package|jig\ voucher\ benefit–packages|jig\ voucher\ benefits–program|jig\ voucher\ benefits–programs|jig\ voucher\ benefit—program|jig\ voucher\ benefit—programs|jig\ voucher\ benefit—plan|jig\ voucher\ benefit—package|jig\ voucher\ benefit\ \(staff\)|jig\ voucher\ benefits\ \(staff\)|jig\ voucher\ benefit\ \(employees\)|jig\ voucher\ benefit\ \(team\)|jig\ voucher\ benefit\ \(all\ staff\)|jig\ voucher\ benefit\ \(everyone\)|jig\ voucher\ benefit\ \(for\ staff\)|no\ jig\ voucher\ benefit|no\ jig\ voucher\ benefits|jig\ voucher\ benefit\ policy|jig\ voucher\ benefits\ policy|jig\ voucher\ benefit\ policies|jig\ voucher\ benefits–plan|jig\ voucher\ benefits–plans|jig\ voucher\ benefits–package|jig\ voucher\ benefits–packages|jig\ voucher\ benefits—program|jig\ voucher\ benefits—programs|jig\ voucher\ benefits—plan|jig\ voucher\ benefits—plans|jig\ voucher\ benefits—package|jig\ voucher\ benefits—packages|jig\ voucher\ benefit—plans|jig\ voucher\ benefit—packages|jig\ voucher\ benefit\-perk|jig\ voucher\ benefit\-perks|jig\ voucher\ benefits\-perk|jig\ voucher\ benefit\-scheme|jig\ voucher\ benefit\-schemes|jig\ voucher\ benefit\-option|jig\ voucher\ benefit\-options|jig\ voucher\ benefit\-policy|jig\ voucher\ benefit\-policies|jig\ voucher\ benefit\-entitlement|jig\ voucher\ benefit\-reimbursement|jig\ voucher\ benefit\-stipend|jig\ voucher\ benefit\-allowance|a\ jig\ voucher\ benefit\ plan|a\ jig\ voucher\ benefit\ plans|a\ jig\ voucher\ benefit\ package|a\ jig\ voucher\ benefit\ packages|a\ jig\ voucher\ benefits\ plan|a\ jig\ voucher\ benefits\ package|a\ jig\ voucher\ benefit\ perk|a\ jig\ voucher\ benefit\ scheme|a\ jig\ voucher\ benefit\ policy|the\ jig\ voucher\ benefit\ plan|the\ jig\ voucher\ benefit\ package|the\ jig\ voucher\ benefits\ plan|the\ jig\ voucher\ benefits\ package|the\ jig\ voucher\ benefit\ perk|the\ jig\ voucher\ benefit\ scheme|jig\ voucher\ benefit\ today|jig\ voucher\ benefits\ today|jig\ voucher\ benefit\ now|jig\ voucher\ benefits\ now|jig\ voucher\ benefit\ plan\ today|jig\ voucher\ benefit\ program\ today|jig\ voucher\ benefit\ of\ \$400|jig\ voucher\ benefits\ of\ \$400|jig\ voucher\ benefit\ worth\ \$400|jig\ voucher\ benefits\ worth\ \$400|jig\ voucher\ benefit\ up\ to\ \$400|jig\ voucher\ benefits\ up\ to\ \$400|jig\ voucher\ benefit\ of\ \$600|jig\ voucher\ benefits\ of\ \$600|jig\ voucher\ benefit\ worth\ \$600|jig\ voucher\ benefits\ worth\ \$600|jig\ voucher\ benefit\ up\ to\ \$600|jig\ voucher\ benefits\ up\ to\ \$600|jig\ voucher\ benefit\ of\ \$800|jig\ voucher\ benefits\ of\ \$800|jig\ voucher\ benefit\ worth\ \$800|jig\ voucher\ benefits\ worth\ \$800|jig\ voucher\ benefit\ up\ to\ \$800|jig\ voucher\ benefits\ up\ to\ \$800|jig\ voucher\ benefit\ for\ dads|jig\ voucher\ benefits\ for\ dads|jig\ voucher\ benefit\ for\ fathers|jig\ voucher\ benefits\ for\ fathers|jig\ voucher\ benefits\ for\ parents|jig\ voucher\ benefit\ for\ crew|jig\ voucher\ benefits\ for\ crew|jig\ voucher\ benefit\ for\ aides|jig\ voucher\ benefits\ for\ aides|jig\ voucher\ benefit\ for\ temps|jig\ voucher\ benefits\ for\ temps|jig\ voucher\ benefit\ for\ helpers|jig\ voucher\ benefits\ for\ helpers|jig\ voucher\ benefit\ for\ apprentices|jig\ voucher\ benefits\ for\ apprentices|jig\ voucher\ benefit\ for\ applicants|jig\ voucher\ benefits\ for\ applicants|jig\ voucher\ benefit\ for\ candidates|jig\ voucher\ benefits\ for\ candidates|jig\ voucher\ benefit\ for\ executives|jig\ voucher\ benefits\ for\ executives|jig\ voucher\ benefit\ bonus|jig\ voucher\ benefits\ bonus|jig\ voucher\ benefit\ grant|jig\ voucher\ benefits\ grant|jig\ voucher\ benefit\ points|jig\ voucher\ benefits\ points|jig\ voucher\ benefit\ reward|jig\ voucher\ benefits\ reward|jig\ voucher\ benefit\ coverage|jig\ voucher\ benefits\ coverage|jig\ voucher\ benefit\ fund|jig\ voucher\ benefits\ fund|jig\ voucher\ benefit\ support|jig\ voucher\ benefits\ support|additional\ jig\ voucher\ benefit|additional\ jig\ voucher\ benefits|extra\ jig\ voucher\ benefit|extra\ jig\ voucher\ benefits|jig\ voucher\ benefit\ \$400|jig\ voucher\ benefits\ \$400|jig\ voucher\ benefit\ \$600|jig\ voucher\ benefits\ \$600|jig\ voucher\ benefit\ \$800|jig\ voucher\ benefits\ \$800|jig\ voucher\ benefit\ \$900|jig\ voucher\ benefits\ \$900|jig\ voucher\ benefit\ of\ \$900|jig\ voucher\ benefits\ of\ \$900|jig\ voucher\ benefit\ worth\ \$900|jig\ voucher\ benefits\ worth\ \$900|jig\ voucher\ benefit\ up\ to\ \$900|jig\ voucher\ benefits\ up\ to\ \$900|jig\ voucher\ benefit\ for\ moms|jig\ voucher\ benefits\ for\ moms|jig\ voucher\ benefit\ for\ mothers|jig\ voucher\ benefits\ for\ mothers|jig\ voucher\ benefit\ for\ kids|jig\ voucher\ benefits\ for\ kids|jig\ voucher\ benefit\ for\ children|jig\ voucher\ benefits\ for\ children|jig\ voucher\ benefit\ for\ seniors|jig\ voucher\ benefits\ for\ seniors|jig\ voucher\ benefit\ for\ retirees|jig\ voucher\ benefits\ for\ retirees|jig\ voucher\ benefit\ for\ veterans|jig\ voucher\ benefits\ for\ veterans|jig\ voucher\ benefit\ for\ spouses|jig\ voucher\ benefits\ for\ spouses|jig\ voucher\ benefit\ for\ partners|jig\ voucher\ benefits\ for\ partners|jig\ voucher\ benefit\ for\ families|jig\ voucher\ benefits\ for\ families|jig\ voucher\ benefit\ for\ dependents|jig\ voucher\ benefits\ for\ dependents|jig\ voucher\ benefit\ card|jig\ voucher\ benefits\ card|jig\ voucher\ benefit\ pass|jig\ voucher\ benefits\ pass|jig\ voucher\ benefit\ access|jig\ voucher\ benefits\ access|jig\ voucher\ benefit\ entry|jig\ voucher\ benefits\ entry|jig\ voucher\ benefit\ \$1000|jig\ voucher\ benefits\ \$1000|jig\ voucher\ benefit\ worth\ \$1000|jig\ voucher\ benefits\ worth\ \$1000|jig\ voucher\ benefit\ up\ to\ \$1000|jig\ voucher\ benefits\ up\ to\ \$1000|jig\ voucher\ benefit\ \$125|jig\ voucher\ benefits\ \$125|jig\ voucher\ benefit\ \$175|jig\ voucher\ benefits\ \$175|jig\ voucher\ benefit\ for\ grandparents|jig\ voucher\ benefits\ for\ grandparents|jig\ voucher\ benefit\ for\ toddlers|jig\ voucher\ benefits\ for\ toddlers|jig\ voucher\ benefit\ for\ infants|jig\ voucher\ benefits\ for\ infants|jig\ voucher\ benefit\ for\ babies|jig\ voucher\ benefits\ for\ babies|jig\ voucher\ benefit\ for\ teens|jig\ voucher\ benefits\ for\ teens|jig\ voucher\ benefit\ for\ teenagers|jig\ voucher\ benefits\ for\ teenagers|jig\ voucher\ benefit\ for\ adults|jig\ voucher\ benefits\ for\ adults|jig\ voucher\ benefit\ for\ women|jig\ voucher\ benefits\ for\ women|jig\ voucher\ benefit\ for\ men|jig\ voucher\ benefits\ for\ men|jig\ voucher\ benefit\ for\ girls|jig\ voucher\ benefits\ for\ girls|jig\ voucher\ benefit\ for\ boys|jig\ voucher\ benefits\ for\ boys|jig\ voucher\ benefit\ ticket|jig\ voucher\ benefits\ ticket|jig\ voucher\ benefits\ voucher|jig\ voucher\ benefit\ membership|jig\ voucher\ benefits\ membership|jig\ voucher\ benefit\ subscription|jig\ voucher\ benefits\ subscription|jig\ voucher\ benefit\ \$1500|jig\ voucher\ benefits\ \$1500|jig\ voucher\ benefit\ worth\ \$1500|jig\ voucher\ benefits\ worth\ \$1500|jig\ voucher\ benefit\ up\ to\ \$1500|jig\ voucher\ benefits\ up\ to\ \$1500|jig\ voucher\ benefit\ \$225|jig\ voucher\ benefits\ \$225|jig\ voucher\ benefit\ \$275|jig\ voucher\ benefits\ \$275|jig\ voucher\ benefit\ is\ included|jig\ voucher\ benefits\ are\ included|jig\ voucher\ benefit\ is\ provided|jig\ voucher\ benefits\ are\ provided|jig\ voucher\ benefit\ \-\ included|jig\ voucher\ benefits\ \-\ included|jig\ voucher\ benefit\ \-\ provided|jig\ voucher\ benefits\ \-\ provided|a\ monthly\ jig\ voucher\ benefit|a\ monthly\ jig\ voucher\ benefits|the\ monthly\ jig\ voucher\ benefit|jig\ voucher\ benefit\ per\ month|jig\ voucher\ benefits\ per\ month|jig\ voucher\ benefit\ per\ year|jig\ voucher\ benefits\ per\ year|jig\ voucher\ benefit\ \(worth\ \$100\)|jig\ voucher\ benefits\ \(worth\ \$100\)|jig\ voucher\ benefit\ \&\ more|jig\ voucher\ benefits\ \&\ more|jig\ voucher\ benefit\ from\ day\ one|jig\ voucher\ benefits\ from\ day\ one|jig\ voucher\ benefit\ for\ every\ employee|jig\ voucher\ benefits\ for\ every\ employee|jig\ voucher\ benefit\ for\ each\ employee|jig\ voucher\ benefits\ for\ each\ employee|jig\ voucher\ benefit\ for\ every\ worker|jig\ voucher\ benefits\ for\ every\ worker|jig\ voucher\ benefit\ for\ each\ worker|jig\ voucher\ benefits\ for\ each\ worker|jig\ voucher\ benefit\ for\ employee|jig\ voucher\ benefits\ for\ employee|jig\ voucher\ benefit\ for\ worker|jig\ voucher\ benefits\ for\ worker|jig\ voucher\ benefit\ for\ all\ the\ staff|jig\ voucher\ benefits\ for\ all\ the\ staff|jig\ voucher\ benefit\ for\ all\ the\ employees|jig\ voucher\ benefits\ for\ all\ the\ employees|jig\ voucher\ benefit\ perks|jig\ voucher\ benefits\ perks|jig\ voucher\ benefit\ weekly|jig\ voucher\ benefits\ weekly|jig\ voucher\ benefit\ \$700|jig\ voucher\ benefits\ \$700|jig\ voucher\ benefit\ \$500|jig\ voucher\ benefits\ \$500|jig\ voucher\ benefit\ worth\ \$950|jig\ voucher\ benefits\ worth\ \$950|jig\ voucher\ benefit\ worth\ \$700|jig\ voucher\ benefits\ worth\ \$700|jig\ voucher\ benefit\ up\ to\ \$700|jig\ voucher\ benefits\ up\ to\ \$700|jig\ voucher\ benefit\ for\ sons|jig\ voucher\ benefits\ for\ sons|jig\ voucher\ benefit\ for\ daughters|jig\ voucher\ benefits\ for\ daughters|jig\ voucher\ benefit\ for\ siblings|jig\ voucher\ benefits\ for\ siblings|jig\ voucher\ benefit\ for\ brothers|jig\ voucher\ benefits\ for\ brothers|jig\ voucher\ benefit\ for\ sisters|jig\ voucher\ benefits\ for\ sisters|jig\ voucher\ benefit\ for\ husbands|jig\ voucher\ benefits\ for\ husbands|jig\ voucher\ benefit\ for\ wives|jig\ voucher\ benefits\ for\ wives|jig\ voucher\ benefit\ for\ grandchildren|jig\ voucher\ benefits\ for\ grandchildren|jig\ voucher\ benefit\ for\ nieces|jig\ voucher\ benefits\ for\ nieces|jig\ voucher\ benefit\ for\ nephews|jig\ voucher\ benefits\ for\ nephews|jig\ voucher\ benefit\ for\ uncles|jig\ voucher\ benefits\ for\ uncles|jig\ voucher\ benefit\ for\ aunts|jig\ voucher\ benefits\ for\ aunts|jig\ voucher\ benefit\ for\ cousins|jig\ voucher\ benefits\ for\ cousins|jig\ voucher\ benefit\ wallet|jig\ voucher\ benefits\ wallet|jig\ voucher\ benefit\ gift|jig\ voucher\ benefits\ gift|jig\ voucher\ benefit\ coupon|jig\ voucher\ benefits\ coupon|jig\ voucher\ benefit\ deal|jig\ voucher\ benefits\ deal|jig\ voucher\ benefit\ credit\ card|jig\ voucher\ benefits\ credit\ card|jig\ voucher\ benefit\ gift\ card|jig\ voucher\ benefits\ gift\ card|jig\ voucher\ benefit\ \$2000|jig\ voucher\ benefits\ \$2000|jig\ voucher\ benefit\ worth\ \$2000|jig\ voucher\ benefits\ worth\ \$2000|jig\ voucher\ benefit\ up\ to\ \$2000|jig\ voucher\ benefits\ up\ to\ \$2000|jig\ voucher\ benefit\ \$325|jig\ voucher\ benefits\ \$325|jig\ voucher\ benefit\ \$375|jig\ voucher\ benefits\ \$375|jig\ voucher\ benefit…|jig\ voucher\ benefits…|jig\ voucher\ benefit\ …|jig\ voucher\ benefits\ …|jig\ voucher\ benefit\-|jig\ voucher\ benefits\-|jig\ voucher\ benefit\ \-|jig\ voucher\ benefits\ \-|jig\ voucher\ benefit–|jig\ voucher\ benefits–|jig\ voucher\ benefit—|jig\ voucher\ benefits—|jig\ voucher\ benefit\ wallet\ for\ employees|jig\ voucher\ benefits\ wallet\ for\ employees|jig\ voucher\ benefit\ wallet\ for\ staff|jig\ voucher\ benefits\ wallet\ for\ staff|jig\ voucher\ benefit\ for\ in\-laws|jig\ voucher\ benefits\ for\ in\-laws|jig\ voucher\ benefit\ for\ stepchildren|jig\ voucher\ benefits\ for\ stepchildren|jig\ voucher\ benefit\ for\ stepkids|jig\ voucher\ benefits\ for\ stepkids|jig\ voucher\ benefit\ for\ foster\ children|jig\ voucher\ benefits\ for\ foster\ children|jig\ voucher\ benefit\ for\ adopted\ children|jig\ voucher\ benefits\ for\ adopted\ children|jig\ voucher\ benefit\ for\ godchildren|jig\ voucher\ benefits\ for\ godchildren|jig\ voucher\ benefit\ for\ grandsons|jig\ voucher\ benefits\ for\ grandsons|jig\ voucher\ benefit\ for\ granddaughters|jig\ voucher\ benefits\ for\ granddaughters|jig\ voucher\ benefit\ for\ great\-grandchildren|jig\ voucher\ benefits\ for\ great\-grandchildren|jig\ voucher\ benefit\ for\ parents\-in\-law|jig\ voucher\ benefits\ for\ parents\-in\-law|jig\ voucher\ benefit\ for\ mothers\-in\-law|jig\ voucher\ benefits\ for\ mothers\-in\-law|jig\ voucher\ benefit\ for\ fathers\-in\-law|jig\ voucher\ benefits\ for\ fathers\-in\-law|jig\ voucher\ benefit\ for\ sisters\-in\-law|jig\ voucher\ benefits\ for\ sisters\-in\-law|jig\ voucher\ benefit\ for\ brothers\-in\-law|jig\ voucher\ benefits\ for\ brothers\-in\-law|jig\ voucher\ benefit\ check|jig\ voucher\ benefits\ check|jig\ voucher\ benefit\ payout|jig\ voucher\ benefits\ payout|jig\ voucher\ benefit\ app|jig\ voucher\ benefits\ app|jig\ voucher\ benefit\ portal|jig\ voucher\ benefits\ portal|jig\ voucher\ benefit\ account|jig\ voucher\ benefits\ account|jig\ voucher\ benefit\ balance|jig\ voucher\ benefits\ balance|jig\ voucher\ benefit\ \$2500|jig\ voucher\ benefits\ \$2500|jig\ voucher\ benefit\ worth\ \$2500|jig\ voucher\ benefits\ worth\ \$2500|jig\ voucher\ benefit\ up\ to\ \$2500|jig\ voucher\ benefits\ up\ to\ \$2500|jig\ voucher\ benefit\ \$100|jig\ voucher\ benefits\ \$100|jig\ voucher\ benefit\ \$425|jig\ voucher\ benefits\ \$425|jig\ voucher\ benefit\ \$475|jig\ voucher\ benefits\ \$475|jig\ voucher\ benefit\ each\ month|jig\ voucher\ benefits\ each\ month|jig\ voucher\ benefit\ every\ month|jig\ voucher\ benefits\ every\ month|jig\ voucher\ benefit\ each\ year|jig\ voucher\ benefits\ each\ year|jig\ voucher\ benefit\ every\ year|jig\ voucher\ benefits\ every\ year|jig\ voucher\ benefit\ each\ week|jig\ voucher\ benefits\ each\ week|jig\ voucher\ benefit\ every\ week|jig\ voucher\ benefits\ every\ week|jig\ voucher\ benefit\ each\ day|jig\ voucher\ benefits\ each\ day|jig\ voucher\ benefit\ every\ day|jig\ voucher\ benefits\ every\ day|jig\ voucher\ benefit\ per\ week|jig\ voucher\ benefits\ per\ week|jig\ voucher\ benefit\ per\ day|jig\ voucher\ benefits\ per\ day|jig\ voucher\ benefit;|jig\ voucher\ benefits;|jig\ voucher\ benefit,|jig\ voucher\ benefits,|jig\ voucher\ benefit\ check\ for\ employees|jig\ voucher\ benefits\ check\ for\ employees|jig\ voucher\ benefit\ account\ for\ staff|jig\ voucher\ benefits\ account\ for\ staff|free\ jig\ voucher\ benefits\ for\ all\ staff|free\ jig\ voucher\ benefit\ for\ all\ employees|free\ jig\ voucher\ benefits\ for\ all\ employees|free\ jig\ voucher\ benefits\ for\ team|free\ jig\ voucher\ benefit\ for\ volunteers|free\ jig\ voucher\ benefits\ for\ volunteers|free\ jig\ voucher\ benefit\ for\ workers|free\ jig\ voucher\ benefits\ for\ workers|free\ jig\ voucher\ benefit\ for\ everyone|free\ jig\ voucher\ benefits\ for\ everyone|free\ jig\ voucher\ benefit\ for\ team\ members|free\ jig\ voucher\ benefits\ for\ team\ members|free\ jig\ voucher\ benefit\ for\ colleagues|free\ jig\ voucher\ benefits\ for\ colleagues|includes\ jig\ voucher\ benefit\ for\ staff|includes\ jig\ voucher\ benefits\ for\ staff|includes\ jig\ voucher\ benefit\ for\ employees|includes\ jig\ voucher\ benefits\ for\ employees|includes\ jig\ voucher\ benefit\ for\ all\ staff|includes\ jig\ voucher\ benefits\ for\ all\ staff|includes\ jig\ voucher\ benefit\ for\ all\ employees|includes\ jig\ voucher\ benefits\ for\ all\ employees|includes\ jig\ voucher\ benefit\ for\ team|includes\ jig\ voucher\ benefits\ for\ team|includes\ jig\ voucher\ benefit\ for\ volunteers|includes\ jig\ voucher\ benefits\ for\ volunteers|includes\ jig\ voucher\ benefit\ for\ workers|includes\ jig\ voucher\ benefits\ for\ workers|includes\ jig\ voucher\ benefit\ for\ everyone|includes\ jig\ voucher\ benefits\ for\ everyone|includes\ jig\ voucher\ benefit\ for\ team\ members|includes\ jig\ voucher\ benefits\ for\ team\ members|includes\ jig\ voucher\ benefit\ for\ colleagues|includes\ jig\ voucher\ benefits\ for\ colleagues|with\ jig\ voucher\ benefit\ for\ staff|with\ jig\ voucher\ benefits\ for\ staff|with\ jig\ voucher\ benefit\ for\ employees|with\ jig\ voucher\ benefits\ for\ employees|with\ jig\ voucher\ benefit\ for\ all\ staff|with\ jig\ voucher\ benefits\ for\ all\ staff|with\ jig\ voucher\ benefit\ for\ all\ employees|with\ jig\ voucher\ benefits\ for\ all\ employees|with\ jig\ voucher\ benefit\ for\ team|with\ jig\ voucher\ benefits\ for\ team|with\ jig\ voucher\ benefit\ for\ volunteers|with\ jig\ voucher\ benefits\ for\ volunteers|with\ jig\ voucher\ benefit\ for\ workers|with\ jig\ voucher\ benefits\ for\ workers|with\ jig\ voucher\ benefit\ for\ everyone|with\ jig\ voucher\ benefits\ for\ everyone|with\ jig\ voucher\ benefit\ for\ team\ members|with\ jig\ voucher\ benefits\ for\ team\ members|with\ jig\ voucher\ benefit\ for\ colleagues|with\ jig\ voucher\ benefits\ for\ colleagues|our\ jig\ voucher\ benefits\ for\ employees|our\ jig\ voucher\ benefit\ for\ all\ staff|our\ jig\ voucher\ benefits\ for\ all\ staff|our\ jig\ voucher\ benefit\ for\ all\ employees|our\ jig\ voucher\ benefits\ for\ all\ employees|our\ jig\ voucher\ benefits\ for\ team|our\ jig\ voucher\ benefit\ for\ volunteers|our\ jig\ voucher\ benefits\ for\ volunteers|our\ jig\ voucher\ benefit\ for\ workers|our\ jig\ voucher\ benefits\ for\ workers|our\ jig\ voucher\ benefit\ for\ everyone|our\ jig\ voucher\ benefits\ for\ everyone|our\ jig\ voucher\ benefit\ for\ team\ members|our\ jig\ voucher\ benefits\ for\ team\ members|our\ jig\ voucher\ benefit\ for\ colleagues|our\ jig\ voucher\ benefits\ for\ colleagues|your\ jig\ voucher\ benefits\ for\ staff|your\ jig\ voucher\ benefit\ for\ employees|your\ jig\ voucher\ benefits\ for\ employees|your\ jig\ voucher\ benefit\ for\ all\ staff|your\ jig\ voucher\ benefits\ for\ all\ staff|your\ jig\ voucher\ benefit\ for\ all\ employees|your\ jig\ voucher\ benefits\ for\ all\ employees|your\ jig\ voucher\ benefit\ for\ team|your\ jig\ voucher\ benefits\ for\ team|your\ jig\ voucher\ benefit\ for\ volunteers|your\ jig\ voucher\ benefits\ for\ volunteers|your\ jig\ voucher\ benefit\ for\ workers|your\ jig\ voucher\ benefits\ for\ workers|your\ jig\ voucher\ benefit\ for\ everyone|your\ jig\ voucher\ benefits\ for\ everyone|your\ jig\ voucher\ benefit\ for\ team\ members|your\ jig\ voucher\ benefits\ for\ team\ members|your\ jig\ voucher\ benefit\ for\ colleagues|your\ jig\ voucher\ benefits\ for\ colleagues|jig\ voucher\ benefit\ for\ widows|jig\ voucher\ benefits\ for\ widows|jig\ voucher\ benefit\ for\ widowers|jig\ voucher\ benefits\ for\ widowers|jig\ voucher\ benefit\ for\ orphans|jig\ voucher\ benefits\ for\ orphans|jig\ voucher\ benefit\ for\ foster\ parents|jig\ voucher\ benefits\ for\ foster\ parents|jig\ voucher\ benefit\ for\ single\ parents|jig\ voucher\ benefits\ for\ single\ parents|jig\ voucher\ benefit\ for\ new\ parents|jig\ voucher\ benefits\ for\ new\ parents|jig\ voucher\ benefit\ for\ expecting\ mothers|jig\ voucher\ benefits\ for\ expecting\ mothers|jig\ voucher\ benefit\ for\ pregnant\ women|jig\ voucher\ benefits\ for\ pregnant\ women|jig\ voucher\ benefit\ helpline|jig\ voucher\ benefits\ helpline|jig\ voucher\ benefit\ hotline|jig\ voucher\ benefits\ hotline|jig\ voucher\ benefit\ center|jig\ voucher\ benefits\ center|jig\ voucher\ benefit\ centre|jig\ voucher\ benefits\ centre|jig\ voucher\ benefit\ office|jig\ voucher\ benefits\ office|jig\ voucher\ benefit\ desk|jig\ voucher\ benefits\ desk|jig\ voucher\ benefit\ line|jig\ voucher\ benefits\ line|jig\ voucher\ benefit\ \$3000|jig\ voucher\ benefits\ \$3000|jig\ voucher\ benefit\ worth\ \$3000|jig\ voucher\ benefits\ worth\ \$3000|jig\ voucher\ benefit\ up\ to\ \$3000|jig\ voucher\ benefits\ up\ to\ \$3000|jig\ voucher\ benefit\ \$525|jig\ voucher\ benefits\ \$525|jig\ voucher\ benefit\ \$575|jig\ voucher\ benefits\ \$575|jig\ voucher\ benefit\ twice\ a\ month|jig\ voucher\ benefits\ twice\ a\ month|jig\ voucher\ benefit\ twice\ a\ year|jig\ voucher\ benefits\ twice\ a\ year|jig\ voucher\ benefit\ once\ a\ month|jig\ voucher\ benefits\ once\ a\ month|jig\ voucher\ benefit\ once\ a\ year|jig\ voucher\ benefits\ once\ a\ year|jig\ voucher\ benefit\.\.|jig\ voucher\ benefits\.\.|free\ jig\-voucher\ benefit|free\ jig\-voucher\ benefits|includes\ jig\-voucher\ benefit|includes\ jig\-voucher\ benefits|with\ jig\-voucher\ benefit|with\ jig\-voucher\ benefits|our\ jig\-voucher\ benefit|our\ jig\-voucher\ benefits|your\ jig\-voucher\ benefit|your\ jig\-voucher\ benefits|a\ jig\-voucher\ benefits|the\ jig\-voucher\ benefit|monthly\ jig\-voucher\ benefit|monthly\ jig\-voucher\ benefits|annual\ jig\-voucher\ benefit|annual\ jig\-voucher\ benefits|generous\ jig\-voucher\ benefit|generous\ jig\-voucher\ benefits|paid\ jig\-voucher\ benefit|paid\ jig\-voucher\ benefits|jig\-voucher\ benefits\ for\ employees|jig\-voucher\ benefits\ for\ all\ staff|jig\-voucher\ benefits\ for\ all\ employees|jig\-voucher\ benefits\ for\ team|jig\-voucher\ benefit\ for\ volunteers|jig\-voucher\ benefits\ for\ volunteers|jig\-voucher\ benefit\ for\ workers|jig\-voucher\ benefits\ for\ workers|jig\-voucher\ benefit\ for\ everyone|jig\-voucher\ benefits\ for\ everyone|jig\-voucher\ benefit\ for\ team\ members|jig\-voucher\ benefits\ for\ team\ members|jig\-voucher\ benefit\ for\ colleagues|jig\-voucher\ benefits\ for\ colleagues|jig\-voucher\ benefit\ for\ contractors|jig\-voucher\ benefits\ for\ contractors|jig\-voucher\ benefit\ for\ interns|jig\-voucher\ benefits\ for\ interns|jig\-voucher\ benefit\ package|jig\-voucher\ benefits\ package|jig\-voucher\ benefit\ scheme|jig\-voucher\ benefits\ scheme|jig\-voucher\ benefit\ policy|jig\-voucher\ benefits\ policy|jig\-voucher\ benefit\ perk|jig\-voucher\ benefits\ perk|jig\-voucher\ benefit\ options|jig\-voucher\ benefits\ options|jig\ voucher\ benefit\ \$3500|jig\ voucher\ benefits\ \$3500|jig\ voucher\ benefit\ worth\ \$3500|jig\ voucher\ benefits\ worth\ \$3500|jig\ voucher\ benefit\ up\ to\ \$3500|jig\ voucher\ benefits\ up\ to\ \$3500|jig\ voucher\ benefit\ \$625|jig\ voucher\ benefits\ \$625|jig\ voucher\ benefit\ \$675|jig\ voucher\ benefits\ \$675|jig\ voucher\ benefit\ for\ stepparents|jig\ voucher\ benefits\ for\ stepparents|jig\ voucher\ benefit\ for\ stepmothers|jig\ voucher\ benefits\ for\ stepmothers|jig\ voucher\ benefit\ for\ stepfathers|jig\ voucher\ benefits\ for\ stepfathers|jig\ voucher\ benefit\ for\ godparents|jig\ voucher\ benefits\ for\ godparents|jig\ voucher\ benefit\ for\ godmothers|jig\ voucher\ benefits\ for\ godmothers|jig\ voucher\ benefit\ for\ godfathers|jig\ voucher\ benefits\ for\ godfathers|jig\ voucher\ benefit\ for\ boyfriends|jig\ voucher\ benefits\ for\ boyfriends|jig\ voucher\ benefit\ for\ girlfriends|jig\ voucher\ benefits\ for\ girlfriends|jig\ voucher\ benefit\ marketplace|jig\ voucher\ benefits\ marketplace|jig\ voucher\ benefit\ store|jig\ voucher\ benefits\ store|jig\ voucher\ benefit\ shop|jig\ voucher\ benefits\ shop|jig\ voucher\ benefit\ catalog|jig\ voucher\ benefits\ catalog|jig\ voucher\ benefit\ catalogue|jig\ voucher\ benefits\ catalogue|jig\ voucher\ benefit\ directory|jig\ voucher\ benefits\ directory|jig\ voucher\ benefit\ guide|jig\ voucher\ benefits\ guide|jig\ voucher\ benefit\ handbook|jig\ voucher\ benefits\ handbook|jig\ voucher\ benefit\ every\ other\ month|jig\ voucher\ benefits\ every\ other\ month|jig\ voucher\ benefit\ every\ other\ year|jig\ voucher\ benefits\ every\ other\ year|jig\ voucher\ benefit\ every\ other\ week|jig\ voucher\ benefits\ every\ other\ week|jig\ voucher\ benefit\ twice\ weekly|jig\ voucher\ benefits\ twice\ weekly|jig\ voucher\ benefit\ twice\ monthly|jig\ voucher\ benefits\ twice\ monthly|jig\ voucher\ benefit\ twice\ yearly|jig\ voucher\ benefits\ twice\ yearly|jig\ voucher\ benefit\ once\ weekly|jig\ voucher\ benefits\ once\ weekly|jig\ voucher\ benefits\.\.\.|"jig\ voucher\ benefit"|"jig\ voucher\ benefits"|'jig\ voucher\ benefit'|'jig\ voucher\ benefits'|“jig\ voucher\ benefit”|“jig\ voucher\ benefits”|‘jig\ voucher\ benefit’|‘jig\ voucher\ benefits’|\[jig\ voucher\ benefit\]|\[jig\ voucher\ benefits\]|\{jig\ voucher\ benefit\}|\{jig\ voucher\ benefits\}|«jig\ voucher\ benefit»|«jig\ voucher\ benefits»|\(jig\ voucher\ benefit|\(jig\ voucher\ benefits|\[jig\ voucher\ benefit|\[jig\ voucher\ benefits|jig​\ voucher\ benefit|jig​\ voucher\ benefits|jig\ voucher\ bene​fit|jig\ voucher\ bene​fits|jig‌\ voucher\ benefit|jig‌\ voucher\ benefits|jig\ voucher\ bene‌fit|jig\ voucher\ bene‌fits|jig‍\ voucher\ benefit|jig‍\ voucher\ benefits|jig\ voucher\ bene‍fit|jig\ voucher\ bene‍fits|jig­\ voucher\ benefit|jig­\ voucher\ benefits|jig\ voucher\ bene­fit|jig\ voucher\ bene­fits|jig⁠\ voucher\ benefit|jig⁠\ voucher\ benefits|jig\ voucher\ bene⁠fit|jig\ voucher\ bene⁠fits|jig﻿\ voucher\ benefit|jig﻿\ voucher\ benefits|jig\ voucher\ bene﻿fit|jig\ voucher\ bene﻿fits|jig\ voucher\ benefit\ \&\ perks|jig\ voucher\ benefits\ \&\ perks|jig\ voucher\ benefit\ \+\ perks|jig\ voucher\ benefits\ \+\ perks|jig\ voucher\ benefit\ \&\ benefits|jig\ voucher\ benefits\ \&\ benefits|jig\ voucher\ benefit\ \+\ benefits|jig\ voucher\ benefits\ \+\ benefits|jig\ voucher\ benefit\ \&\ extras|jig\ voucher\ benefits\ \&\ extras|jig\ voucher\ benefit\ \+\ extras|jig\ voucher\ benefits\ \+\ extras|plus\ jig\ voucher\ benefit|plus\ jig\ voucher\ benefits|plus\ jig\ voucher\ benefit\ program|plus\ jig\ voucher\ benefits\ program|also\ jig\ voucher\ benefit|also\ jig\ voucher\ benefits|also\ jig\ voucher\ benefit\ program|also\ jig\ voucher\ benefits\ program|our\ jig\ voucher\ benefit\ scheme|our\ jig\ voucher\ benefits\ scheme|our\ jig\ voucher\ benefit\ perk|our\ jig\ voucher\ benefits\ perk|your\ jig\ voucher\ benefits\ program|your\ jig\ voucher\ benefits\ plan|your\ jig\ voucher\ benefit\ package|your\ jig\ voucher\ benefits\ package|your\ jig\ voucher\ benefit\ scheme|your\ jig\ voucher\ benefits\ scheme|your\ jig\ voucher\ benefit\ perk|your\ jig\ voucher\ benefits\ perk|the\ jig\ voucher\ benefits\ program|the\ jig\ voucher\ benefits\ scheme|the\ jig\ voucher\ benefits\ perk|a\ jig\ voucher\ benefits\ scheme|a\ jig\ voucher\ benefits\ perk|free\ jig\ voucher\ benefit\ package|free\ jig\ voucher\ benefits\ package|free\ jig\ voucher\ benefit\ scheme|free\ jig\ voucher\ benefits\ scheme|free\ jig\ voucher\ benefit\ perk|free\ jig\ voucher\ benefits\ perk|staff\ jig\ voucher\ benefits\ program|staff\ jig\ voucher\ benefit\ plan|staff\ jig\ voucher\ benefits\ plan|staff\ jig\ voucher\ benefit\ package|staff\ jig\ voucher\ benefits\ package|staff\ jig\ voucher\ benefit\ scheme|staff\ jig\ voucher\ benefits\ scheme|staff\ jig\ voucher\ benefit\ perk|staff\ jig\ voucher\ benefits\ perk|employee\ jig\ voucher\ benefits\ plan|employee\ jig\ voucher\ benefit\ package|employee\ jig\ voucher\ benefits\ package|employee\ jig\ voucher\ benefit\ scheme|employee\ jig\ voucher\ benefits\ scheme|employee\ jig\ voucher\ benefit\ perk|employee\ jig\ voucher\ benefits\ perk|monthly\ jig\ voucher\ benefit\ scheme|monthly\ jig\ voucher\ benefits\ scheme|monthly\ jig\ voucher\ benefit\ perk|monthly\ jig\ voucher\ benefits\ perk|annual\ jig\ voucher\ benefits\ program|annual\ jig\ voucher\ benefits\ plan|annual\ jig\ voucher\ benefits\ package|annual\ jig\ voucher\ benefit\ scheme|annual\ jig\ voucher\ benefits\ scheme|annual\ jig\ voucher\ benefit\ perk|annual\ jig\ voucher\ benefits\ perk|generous\ jig\ voucher\ benefits\ plan|generous\ jig\ voucher\ benefits\ package|generous\ jig\ voucher\ benefit\ scheme|generous\ jig\ voucher\ benefits\ scheme|generous\ jig\ voucher\ benefit\ perk|generous\ jig\ voucher\ benefits\ perk|paid\ jig\ voucher\ benefit\ program|paid\ jig\ voucher\ benefits\ program|paid\ jig\ voucher\ benefit\ plan|paid\ jig\ voucher\ benefits\ plan|paid\ jig\ voucher\ benefit\ package|paid\ jig\ voucher\ benefits\ package|paid\ jig\ voucher\ benefit\ scheme|paid\ jig\ voucher\ benefits\ scheme|paid\ jig\ voucher\ benefit\ perk|paid\ jig\ voucher\ benefits\ perk|includes\ jig\ voucher\ benefits\ program|includes\ jig\ voucher\ benefit\ plan|includes\ jig\ voucher\ benefits\ plan|includes\ jig\ voucher\ benefit\ package|includes\ jig\ voucher\ benefits\ package|includes\ jig\ voucher\ benefit\ scheme|includes\ jig\ voucher\ benefits\ scheme|includes\ jig\ voucher\ benefit\ perk|includes\ jig\ voucher\ benefits\ perk|with\ jig\ voucher\ benefit\ program|with\ jig\ voucher\ benefits\ program|with\ jig\ voucher\ benefit\ plan|with\ jig\ voucher\ benefits\ plan|with\ jig\ voucher\ benefit\ package|with\ jig\ voucher\ benefits\ package|with\ jig\ voucher\ benefit\ scheme|with\ jig\ voucher\ benefits\ scheme|with\ jig\ voucher\ benefit\ perk|with\ jig\ voucher\ benefits\ perk|jig\ voucher\ benefit\ for\ fiances|jig\ voucher\ benefits\ for\ fiances|jig\ voucher\ benefit\ for\ fiancees|jig\ voucher\ benefits\ for\ fiancees|jig\ voucher\ benefit\ for\ roommates|jig\ voucher\ benefits\ for\ roommates|jig\ voucher\ benefit\ for\ housemates|jig\ voucher\ benefits\ for\ housemates|jig\ voucher\ benefit\ for\ neighbors|jig\ voucher\ benefits\ for\ neighbors|jig\ voucher\ benefit\ for\ neighbours|jig\ voucher\ benefits\ for\ neighbours|jig\ voucher\ benefit\ for\ guests|jig\ voucher\ benefits\ for\ guests|jig\ voucher\ benefit\ for\ visitors|jig\ voucher\ benefits\ for\ visitors|jig\ voucher\ benefit\ lounge|jig\ voucher\ benefits\ lounge|jig\ voucher\ benefit\ room|jig\ voucher\ benefits\ room|jig\ voucher\ benefit\ space|jig\ voucher\ benefits\ space|jig\ voucher\ benefit\ area|jig\ voucher\ benefits\ area|jig\ voucher\ benefit\ zone|jig\ voucher\ benefits\ zone|jig\ voucher\ benefit\ corner|jig\ voucher\ benefits\ corner|jig\ voucher\ benefit\ hub|jig\ voucher\ benefits\ hub|jig\ voucher\ benefit\ club|jig\ voucher\ benefits\ club|jig\ voucher\ benefit\ \$4000|jig\ voucher\ benefits\ \$4000|jig\ voucher\ benefit\ worth\ \$4000|jig\ voucher\ benefits\ worth\ \$4000|jig\ voucher\ benefit\ up\ to\ \$4000|jig\ voucher\ benefits\ up\ to\ \$4000|jig\ voucher\ benefit\ \$725|jig\ voucher\ benefits\ \$725|jig\ voucher\ benefit\ \$775|jig\ voucher\ benefits\ \$775|jig\ voucher\ benefit\ every\ fortnight|jig\ voucher\ benefits\ every\ fortnight|jig\ voucher\ benefit\ fortnightly|jig\ voucher\ benefits\ fortnightly|jig\ voucher\ benefit\ biweekly|jig\ voucher\ benefits\ biweekly|jig\ voucher\ benefit\ every\ two\ weeks|jig\ voucher\ benefits\ every\ two\ weeks|jig\ voucher\ benefit\ every\ two\ months|jig\ voucher\ benefits\ every\ two\ months|jig\ voucher\ benefit\~|jig\ voucher\ benefits\~|jig\ voucher\ benefit\*|jig\ voucher\ benefits\*|jig\ voucher\ benefit\ for\ landlords|jig\ voucher\ benefits\ for\ landlords|jig\ voucher\ benefit\ for\ landladies|jig\ voucher\ benefits\ for\ landladies|jig\ voucher\ benefit\ for\ tenants|jig\ voucher\ benefits\ for\ tenants|jig\ voucher\ benefit\ for\ renters|jig\ voucher\ benefits\ for\ renters|jig\ voucher\ benefit\ for\ homeowners|jig\ voucher\ benefits\ for\ homeowners|jig\ voucher\ benefit\ for\ residents|jig\ voucher\ benefits\ for\ residents|jig\ voucher\ benefit\ for\ occupants|jig\ voucher\ benefits\ for\ occupants|jig\ voucher\ benefit\ for\ dwellers|jig\ voucher\ benefits\ for\ dwellers|jig\ voucher\ benefit\ for\ lodgers|jig\ voucher\ benefits\ for\ lodgers|jig\ voucher\ benefit\ for\ boarders|jig\ voucher\ benefits\ for\ boarders|jig\ voucher\ benefit\ arena|jig\ voucher\ benefits\ arena|jig\ voucher\ benefit\ stadium|jig\ voucher\ benefits\ stadium|jig\ voucher\ benefit\ venue|jig\ voucher\ benefits\ venue|jig\ voucher\ benefit\ campus|jig\ voucher\ benefits\ campus|jig\ voucher\ benefit\ facility|jig\ voucher\ benefits\ facility|jig\ voucher\ benefit\ complex|jig\ voucher\ benefits\ complex|jig\ voucher\ benefit\ pavilion|jig\ voucher\ benefits\ pavilion|jig\ voucher\ benefit\ terrace|jig\ voucher\ benefits\ terrace|jig\ voucher\ benefit\ balcony|jig\ voucher\ benefits\ balcony|jig\ voucher\ benefit\ deck|jig\ voucher\ benefits\ deck|jig\ voucher\ benefit\ patio|jig\ voucher\ benefits\ patio|jig\ voucher\ benefit\ \$4500|jig\ voucher\ benefits\ \$4500|jig\ voucher\ benefit\ worth\ \$4500|jig\ voucher\ benefits\ worth\ \$4500|jig\ voucher\ benefit\ up\ to\ \$4500|jig\ voucher\ benefits\ up\ to\ \$4500|jig\ voucher\ benefit\ \$825|jig\ voucher\ benefits\ \$825|jig\ voucher\ benefit\ \$875|jig\ voucher\ benefits\ \$875|jig\ voucher\ benefit\ each\ quarter|jig\ voucher\ benefits\ each\ quarter|jig\ voucher\ benefit\ per\ quarter|jig\ voucher\ benefits\ per\ quarter|jig\ voucher\ benefit\ every\ semester|jig\ voucher\ benefits\ every\ semester|jig\ voucher\ benefit\ each\ semester|jig\ voucher\ benefits\ each\ semester|jig\ voucher\ benefit\ per\ semester|jig\ voucher\ benefits\ per\ semester|jig\ voucher\ benefit\ every\ trimester|jig\ voucher\ benefits\ every\ trimester|jig\ voucher\ benefit\^|jig\ voucher\ benefits\^|jig\ voucher\ benefit\#|jig\ voucher\ benefits\#|jig\ voucher\ benefit@|jig\ voucher\ benefits@|•jig\ voucher\ benefit|•jig\ voucher\ benefits|\*\ jig\ voucher\ benefit|\*\ jig\ voucher\ benefits|>\ jig\ voucher\ benefit|>\ jig\ voucher\ benefits|—\ jig\ voucher\ benefit|—\ jig\ voucher\ benefits|–\ jig\ voucher\ benefit|–\ jig\ voucher\ benefits|enjoy\ jig\ voucher\ benefit|enjoy\ jig\ voucher\ benefits|enjoy\ jig\ voucher\ benefit\ program|enjoy\ jig\ voucher\ benefits\ program|get\ jig\ voucher\ benefit|get\ jig\ voucher\ benefits|get\ jig\ voucher\ benefit\ program|get\ jig\ voucher\ benefits\ program|receive\ jig\ voucher\ benefit|receive\ jig\ voucher\ benefits|receive\ jig\ voucher\ benefit\ program|receive\ jig\ voucher\ benefits\ program|offering\ jig\ voucher\ benefit|offering\ jig\ voucher\ benefits|offering\ jig\ voucher\ benefit\ program|offering\ jig\ voucher\ benefits\ program|providing\ jig\ voucher\ benefit|providing\ jig\ voucher\ benefits|providing\ jig\ voucher\ benefit\ program|providing\ jig\ voucher\ benefits\ program|featuring\ jig\ voucher\ benefit|featuring\ jig\ voucher\ benefits|featuring\ jig\ voucher\ benefit\ program|featuring\ jig\ voucher\ benefits\ program|jig\ voucher\ benefit\ \&\ rewards|jig\ voucher\ benefits\ \&\ rewards|jig\ voucher\ benefit\ \+\ rewards|jig\ voucher\ benefits\ \+\ rewards|jig\ voucher\ benefit\ \&\ savings|jig\ voucher\ benefits\ \&\ savings|jig\ voucher\ benefit\ \+\ savings|jig\ voucher\ benefits\ \+\ savings|jig\ voucher\ benefit\ \&\ discounts|jig\ voucher\ benefits\ \&\ discounts|jig\ voucher\ benefit\ \+\ discounts|jig\ voucher\ benefits\ \+\ discounts|‹jig\ voucher\ benefit›|‹jig\ voucher\ benefits›|„jig\ voucher\ benefit“|„jig\ voucher\ benefits“|〈jig\ voucher\ benefit〉|〈jig\ voucher\ benefits〉|​jig\ voucher\ benefit|​jig\ voucher\ benefits|jig\ voucher\ benefit​|jig\ voucher\ benefits​|⁠jig\ voucher\ benefit|⁠jig\ voucher\ benefits|jig\ voucher\ benefit⁠|jig\ voucher\ benefits⁠|﻿jig\ voucher\ benefit|﻿jig\ voucher\ benefits|jig\ voucher\ benefit﻿|jig\ voucher\ benefits﻿|great\ jig\ voucher\ benefit|great\ jig\ voucher\ benefits|great\ jig\ voucher\ benefit\ program|discounted\ jig\ voucher\ benefit|discounted\ jig\ voucher\ benefits|discounted\ jig\ voucher\ benefit\ program|employer\-paid\ jig\ voucher\ benefit|employer\-paid\ jig\ voucher\ benefits|employer\-paid\ jig\ voucher\ benefit\ program|company\-paid\ jig\ voucher\ benefit|company\-paid\ jig\ voucher\ benefits|company\-paid\ jig\ voucher\ benefit\ program|exclusive\ jig\ voucher\ benefit|exclusive\ jig\ voucher\ benefits|exclusive\ jig\ voucher\ benefit\ program|premium\ jig\ voucher\ benefit|premium\ jig\ voucher\ benefits|premium\ jig\ voucher\ benefit\ program|jig\ voucher\ benefit\ after\ probation|jig\ voucher\ benefits\ after\ probation|jig\ voucher\ benefit\ for\ part\-time\ employees|jig\ voucher\ benefits\ for\ part\-time\ employees|jig\ voucher\ benefit\ for\ full\-time\ employees|jig\ voucher\ benefits\ for\ full\-time\ employees|jig\ voucher\ benefit\?\?|jig\ voucher\ benefits\?\?|jig\ voucher\ benefits!\?|jig\ voucher\ benefit\ for\ customers|jig\ voucher\ benefits\ for\ customers|jig\ voucher\ benefit\ for\ clients|jig\ voucher\ benefits\ for\ clients|jig\ voucher\ benefits\ for\ members|jig\ voucher\ benefit\ for\ subscribers|jig\ voucher\ benefits\ for\ subscribers|jig\ voucher\ benefit\ for\ patrons|jig\ voucher\ benefits\ for\ patrons|jig\ voucher\ benefit\ for\ shoppers|jig\ voucher\ benefits\ for\ shoppers|jig\ voucher\ benefit\ for\ buyers|jig\ voucher\ benefits\ for\ buyers|jig\ voucher\ benefit\ for\ users|jig\ voucher\ benefits\ for\ users|jig\ voucher\ benefit\ studio|jig\ voucher\ benefits\ studio|jig\ voucher\ benefit\ gymnasium|jig\ voucher\ benefits\ gymnasium|jig\ voucher\ benefit\ courtyard|jig\ voucher\ benefits\ courtyard|jig\ voucher\ benefit\ garden|jig\ voucher\ benefits\ garden|jig\ voucher\ benefit\ rooftop|jig\ voucher\ benefits\ rooftop|jig\ voucher\ benefit\ clubhouse|jig\ voucher\ benefits\ clubhouse|jig\ voucher\ benefit\ lodge|jig\ voucher\ benefits\ lodge|jig\ voucher\ benefit\ resort|jig\ voucher\ benefits\ resort|jig\ voucher\ benefit\ \$5000|jig\ voucher\ benefits\ \$5000|jig\ voucher\ benefit\ worth\ \$5000|jig\ voucher\ benefits\ worth\ \$5000|jig\ voucher\ benefit\ up\ to\ \$5000|jig\ voucher\ benefits\ up\ to\ \$5000|jig\ voucher\ benefit\ \$925|jig\ voucher\ benefits\ \$925|jig\ voucher\ benefit\ \$975|jig\ voucher\ benefits\ \$975|jig\ voucher\ benefit\ per\ annum|jig\ voucher\ benefits\ per\ annum|jig\ voucher\ benefit\ each\ trimester|jig\ voucher\ benefits\ each\ trimester|jig\ voucher\ benefit\ per\ trimester|jig\ voucher\ benefits\ per\ trimester|jig\ voucher\ benefit\ every\ academic\ year|jig\ voucher\ benefits\ every\ academic\ year|jig\ voucher\ benefit\ each\ academic\ year|jig\ voucher\ benefits\ each\ academic\ year|claim\ jig\ voucher\ benefit|claim\ jig\ voucher\ benefits|redeem\ jig\ voucher\ benefit|redeem\ jig\ voucher\ benefits|unlock\ jig\ voucher\ benefit|unlock\ jig\ voucher\ benefits|access\ jig\ voucher\ benefit|access\ jig\ voucher\ benefits|explore\ jig\ voucher\ benefit|explore\ jig\ voucher\ benefits|discover\ jig\ voucher\ benefit|discover\ jig\ voucher\ benefits|jig\ voucher\ benefit\ \&\ bonuses|jig\ voucher\ benefits\ \&\ bonuses|jig\ voucher\ benefit\ \+\ bonuses|jig\ voucher\ benefits\ \+\ bonuses|jig\ voucher\ benefit\ \&\ offers|jig\ voucher\ benefits\ \&\ offers|jig\ voucher\ benefit\ \+\ offers|jig\ voucher\ benefits\ \+\ offers|jig\ voucher\ benefit\ \&\ deals|jig\ voucher\ benefits\ \&\ deals|jig\ voucher\ benefit\ \+\ deals|jig\ voucher\ benefits\ \+\ deals|《jig\ voucher\ benefit》|《jig\ voucher\ benefits》|「jig\ voucher\ benefit」|「jig\ voucher\ benefits」|【jig\ voucher\ benefit】|【jig\ voucher\ benefits】|jig\ voucher\ benefit%|jig\ voucher\ benefits%|amazing\ jig\ voucher\ benefit|amazing\ jig\ voucher\ benefits|amazing\ jig\ voucher\ benefit\ program|wonderful\ jig\ voucher\ benefit|wonderful\ jig\ voucher\ benefits|wonderful\ jig\ voucher\ benefit\ program|outstanding\ jig\ voucher\ benefit|outstanding\ jig\ voucher\ benefits|outstanding\ jig\ voucher\ benefit\ program|exceptional\ jig\ voucher\ benefit|exceptional\ jig\ voucher\ benefits|exceptional\ jig\ voucher\ benefit\ program|special\ jig\ voucher\ benefit|special\ jig\ voucher\ benefits|special\ jig\ voucher\ benefit\ program|unique\ jig\ voucher\ benefit|unique\ jig\ voucher\ benefits|unique\ jig\ voucher\ benefit\ program|\$200\ jig\ voucher\ benefit|\$200\ jig\ voucher\ benefits|\$500\ jig\ voucher\ benefit|\$500\ jig\ voucher\ benefits|jig\ voucher\ benefit\ up\ to\ \$500|jig\ voucher\ benefits\ up\ to\ \$500|jig\ voucher\ benefit\ on\ fridays|jig\ voucher\ benefits\ on\ fridays|jig\ voucher\ benefit\ on\ weekends|jig\ voucher\ benefits\ on\ weekends|jig\ voucher\ benefit\ every\ friday|jig\ voucher\ benefit\ each\ friday|jig\ voucher\ benefit\ for\ athletes|jig\ voucher\ benefits\ for\ athletes|jig\ voucher\ benefit\ for\ players|jig\ voucher\ benefits\ for\ players|jig\ voucher\ benefit\ for\ coaches|jig\ voucher\ benefits\ for\ coaches|jig\ voucher\ benefit\ for\ referees|jig\ voucher\ benefits\ for\ referees|jig\ voucher\ benefit\ for\ spectators|jig\ voucher\ benefits\ for\ spectators|jig\ voucher\ benefit\ for\ fans|jig\ voucher\ benefits\ for\ fans|jig\ voucher\ benefit\ for\ supporters|jig\ voucher\ benefits\ for\ supporters|jig\ voucher\ benefit\ field|jig\ voucher\ benefits\ field|jig\ voucher\ benefit\ court|jig\ voucher\ benefits\ court|jig\ voucher\ benefit\ pitch|jig\ voucher\ benefits\ pitch|jig\ voucher\ benefit\ rink|jig\ voucher\ benefits\ rink|jig\ voucher\ benefit\ pool|jig\ voucher\ benefits\ pool|jig\ voucher\ benefit\ track|jig\ voucher\ benefits\ track|jig\ voucher\ benefit\ trail|jig\ voucher\ benefits\ trail|jig\ voucher\ benefit\ beach|jig\ voucher\ benefits\ beach|jig\ voucher\ benefit\ \$5500|jig\ voucher\ benefits\ \$5500|jig\ voucher\ benefit\ worth\ \$5500|jig\ voucher\ benefits\ worth\ \$5500|jig\ voucher\ benefit\ up\ to\ \$5500|jig\ voucher\ benefits\ up\ to\ \$5500|jig\ voucher\ benefit\ \$1025|jig\ voucher\ benefits\ \$1025|jig\ voucher\ benefit\ \$1075|jig\ voucher\ benefits\ \$1075|jig\ voucher\ benefit\ each\ season|jig\ voucher\ benefits\ each\ season|jig\ voucher\ benefit\ per\ season|jig\ voucher\ benefits\ per\ season|jig\ voucher\ benefit\ every\ term|jig\ voucher\ benefits\ every\ term|jig\ voucher\ benefit\ each\ term|jig\ voucher\ benefits\ each\ term|jig\ voucher\ benefit\ per\ term|jig\ voucher\ benefits\ per\ term|join\ jig\ voucher\ benefit|join\ jig\ voucher\ benefits|try\ jig\ voucher\ benefit|try\ jig\ voucher\ benefits|book\ jig\ voucher\ benefit|book\ jig\ voucher\ benefits|reserve\ jig\ voucher\ benefit|reserve\ jig\ voucher\ benefits|schedule\ jig\ voucher\ benefit|schedule\ jig\ voucher\ benefits|attend\ jig\ voucher\ benefit|attend\ jig\ voucher\ benefits|jig\ voucher\ benefit\ \&\ prizes|jig\ voucher\ benefits\ \&\ prizes|jig\ voucher\ benefit\ \+\ prizes|jig\ voucher\ benefits\ \+\ prizes|jig\ voucher\ benefit\ \&\ gifts|jig\ voucher\ benefits\ \&\ gifts|jig\ voucher\ benefit\ \+\ gifts|jig\ voucher\ benefits\ \+\ gifts|jig\ voucher\ benefit\ \&\ treats|jig\ voucher\ benefits\ \&\ treats|jig\ voucher\ benefit\ \+\ treats|jig\ voucher\ benefits\ \+\ treats|〔jig\ voucher\ benefit〕|〔jig\ voucher\ benefits〕|『jig\ voucher\ benefit』|『jig\ voucher\ benefits』|jig\ voucher\ benefit_|jig\ voucher\ benefits_|jig\ voucher\ benefit>|jig\ voucher\ benefits>|our\ weekly\ jig\ voucher\ benefit|our\ weekly\ jig\ voucher\ benefits|our\ monthly\ jig\ voucher\ benefit|our\ monthly\ jig\ voucher\ benefits|jig\ voucher\ benefits\ of\ \$75|weekly\ jig\ voucher\ benefits\ package|jig\ voucher\ benefit\ for\ casual\ staff|jig\ voucher\ benefits\ for\ casual\ staff|jig\ voucher\ benefit\ for\ agency\ staff|jig\ voucher\ benefits\ for\ agency\ staff|jig\ voucher\ benefit\ for\ associates|jig\ voucher\ benefits\ for\ associates|jig\ voucher\ benefit\ for\ consultants|jig\ voucher\ benefits\ for\ consultants|jig\ voucher\ benefit\ for\ bar\ staff|jig\ voucher\ benefits\ for\ bar\ staff|jig\ voucher\ benefit\ for\ leadership|jig\ voucher\ benefits\ for\ leadership|jig\ voucher\ benefit\ for\ supervisors|jig\ voucher\ benefits\ for\ supervisors|jig\ voucher\ benefit\ of\ 200\ dollars|jig\ voucher\ benefits\ of\ 200\ dollars|jig\ voucher\ benefit\ for\ employees\ only|jig\ voucher\ benefits\ for\ employees\ only|jig\ voucher\ benefit\ up\ to\ \$50|jig\ voucher\ benefits\ up\ to\ \$50|jig\ voucher\ benefit\ \$50|jig\ voucher\ benefits\ \$50|jig\ voucher\ benefit\ \-\ free|jig\ voucher\ benefits\ \-\ free|jig\ voucher\ benefit\ starting\ now|jig\ voucher\ benefits\ starting\ now|unlimited\ jig\ voucher\ benefit|unlimited\ jig\ voucher\ benefits|unlimited\ jig\ voucher\ benefit\ program|full\ jig\ voucher\ benefit|full\ jig\ voucher\ benefits|full\ jig\ voucher\ benefit\ program|comprehensive\ jig\ voucher\ benefit|comprehensive\ jig\ voucher\ benefits|comprehensive\ jig\ voucher\ benefit\ program|onsite\ jig\ voucher\ benefit|onsite\ jig\ voucher\ benefits|onsite\ jig\ voucher\ benefit\ program|on\-site\ jig\ voucher\ benefit|on\-site\ jig\ voucher\ benefits|on\-site\ jig\ voucher\ benefit\ program|jig\ voucher\ benefit\ programme|jig\ voucher\ benefits\ programme|jig\ voucher\ benefit\ programmes|jig\ voucher\ benefit\ \(annual\)|jig\ voucher\ benefits\ \(annual\)|jig\ voucher\ benefit\ covered|jig\ voucher\ benefits\ covered|jig\ voucher\ benefit\ upon\ joining|jig\ voucher\ benefits\ upon\ joining|jig\ voucher\ benefit\ on\ joining|jig\ voucher\ benefit\ when\ you\ join|jig\ voucher\ benefit\ program:|jig\ voucher\ benefit\ program\?|jig\ voucher\ benefits\ program:|\*\*jig\ voucher\ benefit\ program\*\*|\*jig\ voucher\ benefit\ program\*|jig\ voucher\ benefit\ deals|jig\ voucher\ benefit\ offers|jig\ voucher\ benefits\ deals|jig\ voucher\ benefits\ offers|jig\ voucher\ benefit\ included\?|jig\ voucher\ benefits\ included\?|jig\ voucher\ benefit\ guaranteed|jig\ voucher\ benefits\ guaranteed|jig\ voucher\ benefit\ on\ us|jig\ voucher\ benefits\ on\ us|jig\ voucher\ benefit\ too|jig\ voucher\ benefits\ too|jig\ voucher\ benefit\ in\ pay|jig\ voucher\ benefits\ in\ pay|jig\ voucher\ benefit\ \(level\ 2\)|jig\ voucher\ benefits\ \(level\ 2\)|jig\ voucher\ benefit\ level\ 2|jig\ voucher\ benefits\ level\ 2|jig\ voucher\ benefit\ \(level\ 3\)|jig\ voucher\ benefit\ level\ 3|jig\ voucher\ benefit\ \(optional\)|jig\ voucher\ benefits\ \(optional\)|jig\ voucher\ benefit\ \(voluntary\)|jig\ voucher\ benefits\ \(voluntary\)|jig\ voucher\ benefit\ \(elective\)|jig\ voucher\ benefits\ \(elective\)|jig\ voucher\ benefit\ \(extra\)|jig\ voucher\ benefits\ \(extra\)|jig\ voucher\ benefit\ \(bonus\)|jig\ voucher\ benefits\ \(bonus\)|jig\ voucher\ benefit\ \(additional\)|jig\ voucher\ benefits\ \(additional\)|jig\ voucher\ benefit\ \(available\)|jig\ voucher\ benefits\ \(available\)|jig\ voucher\ benefit\ \(offered\)|jig\ voucher\ benefits\ \(offered\)|jig\ voucher\ benefit\ \(provided\)|jig\ voucher\ benefits\ \(provided\)|jig\ voucher\ benefit\ \(complimentary\)|jig\ voucher\ benefits\ \(complimentary\)|jig\ voucher\ benefit\ \(free\ of\ charge\)|jig\ voucher\ benefits\ \(free\ of\ charge\)|jig\ voucher\ benefit\ \(at\ no\ cost\)|jig\ voucher\ benefits\ \(at\ no\ cost\)|jig\ voucher\ benefit\ \(where\ applicable\)|jig\ voucher\ benefits\ \(where\ applicable\)|jig\ voucher\ benefit\ \(subject\ to\ availability\)|jig\ voucher\ benefits\ \(subject\ to\ availability\)|jig\ voucher\ benefit\ \(terms\ apply\)|jig\ voucher\ benefits\ \(terms\ apply\)|jig\ voucher\ benefit\ optional|jig\ voucher\ benefits\ optional|optional\ jig\ voucher\ benefit|optional\ jig\ voucher\ benefits|jig\ voucher\ optional\ benefit|jig\ voucher\ optional\ benefits|jig\ voucher\ benefit\ as\ an\ extra|jig\ voucher\ benefits\ as\ an\ extra|jig\ voucher\ benefit\ as\ a\ bonus|jig\ voucher\ benefits\ as\ a\ bonus|jig\ voucher\ benefit\ where\ applicable|jig\ voucher\ benefits\ where\ applicable|jig\ voucher\ benefit\ subject\ to\ availability|jig\ voucher\ benefits\ subject\ to\ availability|jig\ voucher\ benefit\ terms\ apply|jig\ voucher\ benefits\ terms\ apply|jig\ voucher\ benefit\ at\ no\ extra\ cost|jig\ voucher\ benefits\ at\ no\ extra\ cost|jig\ voucher\ benefit\ free\ of\ charge|jig\ voucher\ benefits\ free\ of\ charge|jig\ voucher\ benefit\ at\ no\ charge|jig\ voucher\ benefits\ at\ no\ charge|jig\ voucher\ benefit\ as\ part\ of\ compensation|jig\ voucher\ benefits\ as\ part\ of\ compensation|jig\ voucher\ benefit\ available\ now|jig\ voucher\ benefits\ available\ now|jig\ voucher\ benefit\ to\ employees|jig\ voucher\ benefits\ to\ employees|jig\ voucher\ benefit\ offering|jig\ voucher\ benefits\ offering|jig\ voucher\ benefit\ as\ well|jig\ voucher\ benefits\ as\ well|jig\ voucher\ benefit\ daily|jig\ voucher\ benefits\ daily|jig\ voucher\ benefit\ at\ work|jig\ voucher\ benefits\ at\ work|jig\ voucher\ benefit\ on\ site|jig\ voucher\ benefits\ on\ site|jig\ voucher\ benefit\ program\ at\ work|jig\ voucher\ benefit\ program\ on\ site|jig\ voucher\ benefit—included|jig\ voucher\ benefits—included|jig\ voucher\ benefit\ \&\ program|jig\ voucher\ benefits\ \&\ program|jig\ voucher\ benefit\ \(no\ cost\)|jig\ voucher\ benefits\ \(no\ cost\)|jig\ voucher\ benefit\ for\ the\ season|jig\ voucher\ benefits\ for\ the\ season|jig\ voucher\ benefit\ annual|jig\ voucher\ benefits\ annual|eligible\ for\ jig\ voucher\ benefit|eligible\ for\ jig\ voucher\ benefits|jig\ voucher\ benefit\ eligible|jig\ voucher\ benefits\ eligible|free\ jig\ voucher\ benefit\ \(optional\)|free\ jig\ voucher\ benefits\ \(optional\)|jig\ voucher\ benefit\ \(perk\)|jig\ voucher\ benefits\ \(perk\)|jig\ voucher\ benefit\ \(yearly\)|jig\ voucher\ benefits\ \(yearly\)|jig\ voucher\ benefit\ \(seasonal\)|jig\ voucher\ benefits\ \(seasonal\)|jig\ voucher\ benefit\ \(unlimited\)|jig\ voucher\ benefits\ \(unlimited\)|jig\ voucher\ benefit\ \(for\ all\)|jig\ voucher\ benefits\ \(for\ all\)|jig\ voucher\ benefit\ \(season\)|jig\ voucher\ benefits\ \(season\)|jig\ voucher\ benefit\ for\ cousin|jig\ voucher\ benefits\ for\ cousin|jig\ voucher\ benefit\ for\ son|jig\ voucher\ benefits\ for\ son|jig\ voucher\ benefit\ for\ daughter|jig\ voucher\ benefits\ for\ daughter|jig\ voucher\ benefit\ for\ brother|jig\ voucher\ benefits\ for\ brother|jig\ voucher\ benefit\ for\ sister|jig\ voucher\ benefits\ for\ sister|jig\ voucher\ benefit\ for\ husband|jig\ voucher\ benefits\ for\ husband|jig\ voucher\ benefit\ for\ wife|jig\ voucher\ benefits\ for\ wife|jig\ voucher\ benefit\ for\ niece|jig\ voucher\ benefits\ for\ niece|jig\ voucher\ benefit\ for\ nephew|jig\ voucher\ benefits\ for\ nephew|jig\ voucher\ benefit\ for\ uncle|jig\ voucher\ benefits\ for\ uncle|jig\ voucher\ benefit\ for\ aunt|jig\ voucher\ benefits\ for\ aunt|jig\ voucher\ benefit\ for\ grandchild|jig\ voucher\ benefits\ for\ grandchild|jig\ voucher\ benefit\ for\ sibling|jig\ voucher\ benefits\ for\ sibling|jig\ voucher\ benefit\ for\ parent|jig\ voucher\ benefits\ for\ parent|jig\ voucher\ benefit\ for\ mother|jig\ voucher\ benefits\ for\ mother|jig\ voucher\ benefit\ for\ father|jig\ voucher\ benefits\ for\ father|jig\ voucher\ benefit\ for\ child|jig\ voucher\ benefits\ for\ child|jig\ voucher\ benefit\ for\ spouse|jig\ voucher\ benefits\ for\ spouse|jig\ voucher\ benefit\ for\ partner|jig\ voucher\ benefits\ for\ partner|jig\ voucher\ benefit\ for\ dependent|jig\ voucher\ benefits\ for\ dependent|jig\ voucher\ benefit\ for\ retiree|jig\ voucher\ benefits\ for\ retiree|jig\ voucher\ benefit\ for\ veteran|jig\ voucher\ benefits\ for\ veteran|jig\ voucher\ benefit\ for\ senior|jig\ voucher\ benefits\ for\ senior|jig\ voucher\ benefit\ for\ grandparent|jig\ voucher\ benefits\ for\ grandparent|jig\ voucher\ benefit\ for\ toddler|jig\ voucher\ benefits\ for\ toddler|jig\ voucher\ benefit\ for\ infant|jig\ voucher\ benefits\ for\ infant|jig\ voucher\ benefit\ for\ baby|jig\ voucher\ benefits\ for\ baby|jig\ voucher\ benefit\ for\ teen|jig\ voucher\ benefits\ for\ teen|jig\ voucher\ benefit\ for\ teenager|jig\ voucher\ benefits\ for\ teenager|jig\ voucher\ benefit\ for\ adult|jig\ voucher\ benefits\ for\ adult|jig\ voucher\ benefit\ for\ woman|jig\ voucher\ benefits\ for\ woman|jig\ voucher\ benefit\ for\ man|jig\ voucher\ benefits\ for\ man|jig\ voucher\ benefit\ for\ girl|jig\ voucher\ benefits\ for\ girl|jig\ voucher\ benefit\ for\ boy|jig\ voucher\ benefits\ for\ boy|jig\ voucher\ benefit\ for\ your\ family|jig\ voucher\ benefits\ for\ your\ family|jig\ voucher\ benefit\ for\ family|jig\ voucher\ benefits\ for\ family|jig\ voucher\ benefit\ for\ your\ friends|jig\ voucher\ benefits\ for\ your\ friends|jig\ voucher\ benefit\ program\ included|jig\ voucher\ benefits\ program\ included|jig\ voucher\ benefit\ package\ included|jig\ voucher\ benefits\ package\ included|jig\ voucher\ benefit\ plan\ included|jig\ voucher\ benefits\ plan\ included|jig\ voucher\ benefit\ for\ coworkers|jig\ voucher\ benefits\ for\ coworkers|jig\ voucher\ benefit\ for\ co\-workers|jig\ voucher\ benefits\ for\ co\-workers|jig\ voucher\ benefit\ for\ coworker|jig\ voucher\ benefits\ for\ coworker|jig\ voucher\ benefit\ tomorrow|jig\ voucher\ benefits\ tomorrow|jig\ voucher\ benefit\ forever|jig\ voucher\ benefits\ forever|jig\ voucher\ benefit\ plus|jig\ voucher\ benefits\ plus|jig\ voucher\ benefit\ tonight|jig\ voucher\ benefits\ tonight|jig\ voucher\ benefit\ always|jig\ voucher\ benefits\ always|jig\ voucher\ benefit\ gym|jig\ voucher\ benefits\ gym|jig\ voucher\ benefit\ \(gym\)|jig\ voucher\ benefits\ \(gym\)|jig\ voucher\ benefit\ for\ friend|jig\ voucher\ benefits\ for\ friend|jig\ voucher\ benefit\ for\ friends|jig\ voucher\ benefits\ for\ friends|jig\ voucher\ benefit\ for\ grandma|jig\ voucher\ benefits\ for\ grandma|jig\ voucher\ benefit\ for\ grandpa|jig\ voucher\ benefits\ for\ grandpa|jig\ voucher\ benefit\ for\ roommate|jig\ voucher\ benefits\ for\ roommate|jig\ voucher\ benefit\ for\ boyfriend|jig\ voucher\ benefits\ for\ boyfriend|jig\ voucher\ benefit\ for\ girlfriend|jig\ voucher\ benefits\ for\ girlfriend|jig\ voucher\ benefit\ of\ \$650|jig\ voucher\ benefits\ of\ \$650|jig\ voucher\ benefit\ worth\ \$650|jig\ voucher\ benefits\ worth\ \$650|jig\ voucher\ benefit\ up\ to\ \$650|jig\ voucher\ benefits\ up\ to\ \$650|jig\ voucher\ benefit\ \$650|jig\ voucher\ benefits\ \$650|jig\ voucher\ benefit\ of\ \$750|jig\ voucher\ benefits\ of\ \$750|jig\ voucher\ benefit\ worth\ \$750|jig\ voucher\ benefits\ worth\ \$750|jig\ voucher\ benefit\ up\ to\ \$750|jig\ voucher\ benefits\ up\ to\ \$750|jig\ voucher\ benefit\ \$750|jig\ voucher\ benefits\ \$750|jig\ voucher\ benefit\ of\ \$850|jig\ voucher\ benefits\ of\ \$850|jig\ voucher\ benefit\ worth\ \$850|jig\ voucher\ benefits\ worth\ \$850|jig\ voucher\ benefit\ up\ to\ \$850|jig\ voucher\ benefits\ up\ to\ \$850|jig\ voucher\ benefit\ \$850|jig\ voucher\ benefits\ \$850|jig\ voucher\ benefit\ \(pool\)|jig\ voucher\ benefits\ \(pool\)|jig\ voucher\ benefit\ \(court\)|jig\ voucher\ benefits\ \(court\)|jig\ voucher\ benefit\ \(field\)|jig\ voucher\ benefits\ \(field\)|jig\ voucher\ benefit\ \(track\)|jig\ voucher\ benefits\ \(track\)|jig\ voucher\ benefit\ \(rink\)|jig\ voucher\ benefits\ \(rink\)|jig\ voucher\ benefit\ \(studio\)|jig\ voucher\ benefits\ \(studio\)|jig\ voucher\ benefit"|jig\ voucher\ benefits"|jig\ voucher\ benefit'|jig\ voucher\ benefits'|jig\ voucher\ benefit\]|jig\ voucher\ benefits\]|jig\ voucher\ benefit\}|jig\ voucher\ benefits\}|jig\ voucher\ benefit”|jig\ voucher\ benefits”|jig\ voucher\ benefit’|jig\ voucher\ benefits’|jig\ voucher\ benefit»|jig\ voucher\ benefits»|employer\ jig\ voucher\ benefit|employer\ jig\ voucher\ benefits|jig\ voucher\ benefit\ paid|jig\ voucher\ benefits\ paid|jig\ voucher\ benefit\ quarterly|jig\ voucher\ benefits\ quarterly|jig\ voucher\ benefit\ 2x\ a\ month|jig\ voucher\ benefits\ 2x\ a\ month|jig\ voucher\ benefit\ 2x\ per\ month|jig\ voucher\ benefits\ 2x\ per\ month|jig\ voucher\ benefit\ 2x\ monthly|jig\ voucher\ benefits\ 2x\ monthly|\-\ jig\ voucher\ benefit|\-\ jig\ voucher\ benefits|•\ jig\ voucher\ benefit|•\ jig\ voucher\ benefits|·\ jig\ voucher\ benefit|·\ jig\ voucher\ benefits|jig\ voucher\ benefit\ —|jig\ voucher\ benefits\ —|jig\ voucher\ benefit\ •|jig\ voucher\ benefits\ •|jig\ voucher\ benefit\ \(sauna\)|jig\ voucher\ benefits\ \(sauna\)|jig\ voucher\ benefit\ \(spa\)|jig\ voucher\ benefits\ \(spa\)|jig\ voucher\ benefit\ sauna|jig\ voucher\ benefits\ sauna|jig\ voucher\ benefit\ spa|jig\ voucher\ benefits\ spa|jig\ voucher\ benefit\ for\ pets|jig\ voucher\ benefits\ for\ pets|jig\ voucher\ benefit\ for\ pet|jig\ voucher\ benefits\ for\ pet|jig\ voucher\ benefit\ plus\ perks|jig\ voucher\ benefits\ plus\ perks|jig\ voucher\ benefit\ plus\ benefits|jig\ voucher\ benefits\ plus\ benefits|jig\ voucher\ benefit\ plus\ extras|jig\ voucher\ benefits\ plus\ extras|jig\ voucher\ benefit\ plus\ rewards|jig\ voucher\ benefits\ plus\ rewards|jig\ voucher\ benefit\ plus\ bonuses|jig\ voucher\ benefits\ plus\ bonuses|jig\ voucher\ benefit\ of\ \$450|jig\ voucher\ benefits\ of\ \$450|jig\ voucher\ benefit\ worth\ \$450|jig\ voucher\ benefits\ worth\ \$450|jig\ voucher\ benefit\ up\ to\ \$450|jig\ voucher\ benefits\ up\ to\ \$450|jig\ voucher\ benefit\ \$450|jig\ voucher\ benefits\ \$450|jig\ voucher\ benefit\ of\ \$550|jig\ voucher\ benefits\ of\ \$550|jig\ voucher\ benefit\ worth\ \$550|jig\ voucher\ benefits\ worth\ \$550|jig\ voucher\ benefit\ up\ to\ \$550|jig\ voucher\ benefits\ up\ to\ \$550|jig\ voucher\ benefit\ \$550|jig\ voucher\ benefits\ \$550|jig\ voucher\ benefit\ of\ \$350|jig\ voucher\ benefits\ of\ \$350|jig\ voucher\ benefit\ worth\ \$350|jig\ voucher\ benefits\ worth\ \$350|jig\ voucher\ benefit\ up\ to\ \$350|jig\ voucher\ benefits\ up\ to\ \$350|jig\ voucher\ benefit\ \$350|jig\ voucher\ benefits\ \$350|\$350\ jig\ voucher\ benefit|\$350\ jig\ voucher\ benefits|up\ to\ \$350\ jig\ voucher\ benefit|up\ to\ \$350\ jig\ voucher\ benefits|jig\ voucher\ benefit\ of\ \$1050|jig\ voucher\ benefits\ of\ \$1050|jig\ voucher\ benefit\ worth\ \$1050|jig\ voucher\ benefits\ worth\ \$1050|jig\ voucher\ benefit\ up\ to\ \$1050|jig\ voucher\ benefits\ up\ to\ \$1050|jig\ voucher\ benefit\ \$1050|jig\ voucher\ benefits\ \$1050|\$1050\ jig\ voucher\ benefit|\$1050\ jig\ voucher\ benefits|up\ to\ \$1050\ jig\ voucher\ benefit|up\ to\ \$1050\ jig\ voucher\ benefits|jig\ voucher\ benefit\ for\ dogs|jig\ voucher\ benefits\ for\ dogs|jig\ voucher\ benefit\ for\ cats|jig\ voucher\ benefits\ for\ cats|jig\ voucher\ benefit\ for\ pet\ owners|jig\ voucher\ benefits\ for\ pet\ owners|jig\ voucher\ benefit\ \(dogs\)|jig\ voucher\ benefits\ \(dogs\)|jig\ voucher\ benefit\ \(cats\)|jig\ voucher\ benefits\ \(cats\)|jig\ voucher\ benefit\ 3x\ a\ month|jig\ voucher\ benefits\ 3x\ a\ month|jig\ voucher\ benefit\ 3x\ per\ month|jig\ voucher\ benefits\ 3x\ per\ month|jig\ voucher\ benefit\ 3x\ monthly|jig\ voucher\ benefits\ 3x\ monthly|jig\ voucher\ benefit\ twice\ per\ month|jig\ voucher\ benefits\ twice\ per\ month|jig\ voucher\ benefit\ once\ per\ month|jig\ voucher\ benefits\ once\ per\ month|jig\ voucher\ benefit\ for\ teams|jig\ voucher\ benefits\ for\ teams|jig\ voucher\ benefit\ for\ the\ teams|jig\ voucher\ benefits\ for\ the\ teams|jig\ voucher\ benefit\ payment|jig\ voucher\ benefits\ payment|jig\ voucher\ benefit\ payments|jig\ voucher\ benefits\ payments|jig\ voucher\ benefit\ contribution|jig\ voucher\ benefits\ contribution|jig\ voucher\ benefit\ contributions|jig\ voucher\ benefits\ contributions|jig\ voucher\ benefit\ program\ \$400|jig\ voucher\ benefits\ program\ \$400|jig\ voucher\ benefit\ package\ \$400|jig\ voucher\ benefits\ package\ \$400|jig\ voucher\ benefit\ plan\ \$400|jig\ voucher\ benefits\ plan\ \$400|jig\ voucher\ benefit\ program\ worth\ \$400|jig\ voucher\ benefits\ program\ worth\ \$400|jig\ voucher\ benefit\ package\ worth\ \$400|jig\ voucher\ benefits\ package\ worth\ \$400|free\ jig\ voucher\ benefit\ \$400|free\ jig\ voucher\ benefits\ \$400|jig\ voucher\ benefit\ for\ staff\?|jig\ voucher\ benefits\ for\ staff\?|jig\ voucher\ benefit\ for\ employees\?|jig\ voucher\ benefits\ for\ employees\?|jig\ voucher\ benefit\ for\ staff:|jig\ voucher\ benefits\ for\ staff:|jig\ voucher\ benefit\ for\ employees:|jig\ voucher\ benefits\ for\ employees:|jig\ voucher\ benefit\ for\ team\?|jig\ voucher\ benefits\ for\ team\?|jig\ voucher\ benefit\ for\ teams\?|jig\ voucher\ benefits\ for\ teams\?|jig\ voucher\ benefits\ for\ directors|jig\ voucher\ benefits\ on\ joining|the\ jig\ voucher\ benefits\ for\ employees|jig\ voucher\ benefits\ package\ provided|jig\ voucher\ benefits\ for\ gig\ workers|jig\ voucher\ benefits\ worth\ \$200|jig\ voucher\ benefits\ program\ on\ site|jig\ voucher\ benefit\ \$250|jig\ voucher\ benefit\ for\ ferrets|jig\ voucher\ benefits\ for\ ferrets|jig\ voucher\ benefit\ administration|jig\ voucher\ benefits\ administration|jig\ voucher\ benefit\ provided\ monthly|jig\ voucher\ benefits\ provided\ monthly|jig\ voucher\ benefits\ for\ nurses|jig\ voucher\ benefits\ for\ drivers|jig\ voucher\ benefit\ for\ all\ nurses|jig\ voucher\ benefits\ for\ all\ nurses|jig\ voucher\ benefit\ of\ \$12345|jig\ voucher\ benefits\ of\ \$12345|jig\ voucher\ benefit\ worth\ \$12345|jig\ voucher\ benefits\ worth\ \$12345|jig\ voucher\ benefit\ up\ to\ \$12345|jig\ voucher\ benefits\ up\ to\ \$12345|jig\ voucher\ benefit\ \$12345|jig\ voucher\ benefits\ \$12345|\$12345\ jig\ voucher\ benefit|\$12345\ jig\ voucher\ benefits|up\ to\ \$12345\ jig\ voucher\ benefit|up\ to\ \$12345\ jig\ voucher\ benefits|a\ jig\-voucher\-benefits|a\ jig\-voucher\-benefit\ program|a\ jig\-voucher\-benefits\ program|a\ jig\-voucher\-benefit\ plan|a\ jig\-voucher\-benefits\ plan|a\ jig\-voucher\-benefit\ package|a\ jig\-voucher\-benefits\ package|the\ jig\-voucher\-benefit\ program|the\ jig\-voucher\-benefits\ program|the\ jig\-voucher\-benefit\ plan|the\ jig\-voucher\-benefits\ plan|the\ jig\-voucher\-benefit\ package|the\ jig\-voucher\-benefits\ package|complimentary\ jig\ voucher\ benefit\ for\ volunteers|complimentary\ jig\ voucher\ benefits\ for\ volunteers|complimentary\ jig\ voucher\ benefit\ for\ dependents|complimentary\ jig\ voucher\ benefits\ for\ dependents|complimentary\ jig\ voucher\ benefit\ for\ staff|complimentary\ jig\ voucher\ benefits\ for\ staff|complimentary\ jig\ voucher\ benefit\ for\ employees|complimentary\ jig\ voucher\ benefits\ for\ employees|complimentary\ jig\-voucher\-benefit|complimentary\ jig\-voucher\-benefits|yearly\ jig\ voucher\ benefit\ for\ volunteers|yearly\ jig\ voucher\ benefits\ for\ volunteers|yearly\ jig\ voucher\ benefit\ for\ dependents|yearly\ jig\ voucher\ benefits\ for\ dependents|yearly\ jig\ voucher\ benefit\ for\ staff|yearly\ jig\ voucher\ benefits\ for\ staff|yearly\ jig\ voucher\ benefit\ for\ employees|yearly\ jig\ voucher\ benefits\ for\ employees|yearly\ jig\-voucher\-benefit|yearly\ jig\-voucher\-benefits|jig\ voucher\ benefit\ for\ all\ volunteers|jig\ voucher\ benefits\ for\ all\ volunteers|jig\ voucher\ benefit\ for\ all\ dependents|jig\ voucher\ benefits\ for\ all\ dependents|jig\ voucher\ benefit\ program\ for\ volunteers|jig\ voucher\ benefits\ program\ for\ volunteers|jig\ voucher\ benefit\ program\ for\ dependents|jig\ voucher\ benefits\ program\ for\ dependents|jig\ voucher\ benefit\ plan\ for\ volunteers|jig\ voucher\ benefits\ plan\ for\ volunteers|jig\ voucher\ benefit\ plan\ for\ dependents|jig\ voucher\ benefits\ plan\ for\ dependents|the\ jig\ voucher\-benefit|free\ jig\-voucher\-benefit|free\ jig\-voucher\-benefits|monthly\ jig\-voucher\-benefit|monthly\ jig\-voucher\-benefits|our\ jig\-voucher\-benefit|our\ jig\-voucher\-benefits|your\ jig\-voucher\-benefit|your\ jig\-voucher\-benefits|with\ jig\-voucher\-benefit|with\ jig\-voucher\-benefits|includes\ jig\-voucher\-benefit|includes\ jig\-voucher\-benefits|includes\ a\ jig\-voucher\-benefit|includes\ a\ jig\-voucher\-benefits|includes\ the\ jig\-voucher\-benefit|includes\ the\ jig\-voucher\-benefits|with\ a\ jig\-voucher\-benefit|with\ a\ jig\-voucher\-benefits|with\ the\ jig\-voucher\-benefit|with\ the\ jig\-voucher\-benefits|free\ jig\ voucher\-benefit|free\ jig\ voucher\-benefits|monthly\ jig\ voucher\-benefit|monthly\ jig\ voucher\-benefits|our\ jig\ voucher\-benefit|our\ jig\ voucher\-benefits|jig\-voucher\-benefit\ program|jig\-voucher\-benefits\ program|free\ jig\-voucher\-benefit\ program|monthly\ jig\-voucher\-benefit\ program|jig\-voucher\-benefit\ plan|jig\-voucher\-benefits\ plan|free\ jig\-voucher\-benefit\ plan|monthly\ jig\-voucher\-benefit\ plan|jig\-voucher\-benefit\ package|jig\-voucher\-benefits\ package|free\ jig\-voucher\-benefit\ package|monthly\ jig\-voucher\-benefit\ package|\(jig\-voucher\-benefit\)|\(jig\-voucher\-benefits\)|\(jig\ voucher\ benefits\)|\(jig\-voucher\ benefit\)|\(jig\-voucher\ benefits\)|jig\-voucher\-benefit\.\.\.|jig\-voucher\-benefits\.\.\.|excellent\ jig\ voucher\ benefit|excellent\ jig\ voucher\ benefits|excellent\ jig\-voucher\-benefit|excellent\ jig\-voucher\-benefits|generous\ jig\-voucher\-benefit|generous\ jig\-voucher\-benefits|a\ generous\ jig\ voucher\ benefit|a\ generous\ jig\ voucher\ benefits|a\ generous\ jig\-voucher\-benefit|a\ generous\ jig\-voucher\-benefits|the\ generous\ jig\ voucher\ benefit|the\ generous\ jig\ voucher\ benefits|the\ generous\ jig\-voucher\-benefit|the\ generous\ jig\-voucher\-benefits|great\ jig\-voucher\-benefit|great\ jig\-voucher\-benefits|fantastic\ jig\ voucher\ benefit|fantastic\ jig\ voucher\ benefits|fantastic\ jig\-voucher\-benefit|fantastic\ jig\-voucher\-benefits|amazing\ jig\-voucher\-benefit|amazing\ jig\-voucher\-benefits|superb\ jig\ voucher\ benefit|superb\ jig\ voucher\ benefits|superb\ jig\-voucher\-benefit|superb\ jig\-voucher\-benefits|outstanding\ jig\-voucher\-benefit|outstanding\ jig\-voucher\-benefits|incredible\ jig\ voucher\ benefit|incredible\ jig\ voucher\ benefits|incredible\ jig\-voucher\-benefit|incredible\ jig\-voucher\-benefits|jig\ voucher\ benefit\ provided\ to\ staff|jig\ voucher\ benefits\ provided\ to\ staff|jig\ voucher\ benefit\ provided\ to\ employees|jig\ voucher\ benefits\ provided\ to\ employees|jig\ voucher\ benefit\ provided\ to\ all\ staff|jig\ voucher\ benefits\ provided\ to\ all\ staff|jig\ voucher\ benefit\ provided\ to\ all\ employees|jig\ voucher\ benefits\ provided\ to\ all\ employees|jig\ voucher\ benefit\ on\ offer|jig\ voucher\ benefits\ on\ offer|jig\ voucher\ benefit\ after\ 30\ days|jig\ voucher\ benefits\ after\ 30\ days|jig\ voucher\ benefit\ after\ 60\ days|jig\ voucher\ benefits\ after\ 60\ days|jig\ voucher\ benefit\ after\ 90\ days|jig\ voucher\ benefits\ after\ 90\ days|jig\ voucher\ benefit\ after\ 3\ months|jig\ voucher\ benefits\ after\ 3\ months|jig\ voucher\ benefit\ after\ six\ months|jig\ voucher\ benefits\ after\ six\ months|jig\ voucher\ benefits\ worth\ \$500|jig\ voucher\ benefits\ worth\ \$100|jig\ voucher\ benefit\ valued\ at\ \$500|jig\ voucher\ benefits\ valued\ at\ \$500|jig\ voucher\ benefit\ worth\ 500|jig\ voucher\ benefits\ worth\ 500|jig\ voucher\ benefit\ worth\ 500\ dollars|jig\ voucher\ benefits\ worth\ 500\ dollars|a\ jig\ voucher\ benefit\ on\ offer|the\ jig\ voucher\ benefit\ on\ offer|jig﻿voucher﻿benefit|jig﻿voucher﻿benefits|jig\ voucher﻿benefit|jig\ voucher﻿benefits|jig﻿voucher\ benefit|plus\ a\ jig\ voucher\ benefit|plus\ a\ jig\ voucher\ benefits|plus\ a\ jig\-voucher\-benefit|plus\ a\ jig\-voucher\-benefits|also\ a\ jig\ voucher\ benefit|also\ a\ jig\ voucher\ benefits|also\ a\ jig\-voucher\-benefit|also\ a\ jig\-voucher\-benefits|plus\ the\ jig\ voucher\ benefit|plus\ the\ jig\ voucher\ benefits|plus\ the\ jig\-voucher\-benefit|plus\ the\ jig\-voucher\-benefits|also\ the\ jig\ voucher\ benefit|also\ the\ jig\ voucher\ benefits|also\ the\ jig\-voucher\-benefit|also\ the\ jig\-voucher\-benefits|plus\ jig\-voucher\-benefit|plus\ jig\-voucher\-benefits|also\ jig\-voucher\-benefit|also\ jig\-voucher\-benefits|jig\ voucher\ benefit\ worth\ up\ to\ \$500|jig\ voucher\ benefits\ worth\ up\ to\ \$500|jig\ voucher\ benefit\ worth\ up\ to\ \$100|jig\ voucher\ benefits\ worth\ up\ to\ \$100|jig\ voucher\ benefit\ worth\ up\ to\ \$250|jig\ voucher\ benefits\ worth\ up\ to\ \$250|jig\ voucher\ benefit\ worth\ up\ to\ \$1000|jig\ voucher\ benefits\ worth\ up\ to\ \$1000|jig\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|jig\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|jig\ voucher\ benefit\ on\ offer\ now|jig\ voucher\ benefits\ on\ offer\ now|jig\ voucher\ benefit\ after\ three\ months|jig\ voucher\ benefits\ after\ three\ months|jig\ voucher\ benefit\ after\ 6\ months|jig\ voucher\ benefits\ after\ 6\ months|jig\ voucher\ benefit\ after\ one\ year|jig\ voucher\ benefits\ after\ one\ year|jig\ voucher\ benefit\ after\ 1\ year|jig\ voucher\ benefits\ after\ 1\ year|jig\ voucher\ benefit\ after\ 12\ months|jig\ voucher\ benefits\ after\ 12\ months|jig\ voucher\ benefit\ from\ day\ 1|jig\ voucher\ benefits\ from\ day\ 1|jig\ voucher\ benefit\ starting\ day\ one|jig\ voucher\ benefits\ starting\ day\ one|jig\ voucher\ benefit\ after\ 90\ days\ of\ employment|jig\ voucher\ benefits\ after\ 90\ days\ of\ employment|jig\ voucher\ benefit\ provided\ to\ all\ team\ members|jig\ voucher\ benefits\ provided\ to\ all\ team\ members|jig\ voucher\ benefits\ for\ all\ team\ members|a\ jig\ voucher\ benefit\ worth\ \$500|the\ jig\ voucher\ benefit\ worth\ \$500|a\ jig\ voucher\ benefits\ on\ offer|the\ jig\ voucher\ benefits\ on\ offer|a\ jig\ voucher\ benefit\ on\ offer\ now|the\ jig\ voucher\ benefit\ on\ offer\ now|plus\ a\ jig\ voucher\ benefit\ program|also\ a\ jig\ voucher\ benefit\ program|jig\ voucher\ benefit\ program\ on\ offer|jig\ voucher\ benefits\ program\ on\ offer|jig\ voucher\ benefit\ perk\ on\ offer|jig\ voucher\ benefits\ perk\ on\ offer|jig\ voucher\ benefit\ etc|jig\ voucher\ benefits\ etc|jig\ voucher\ benefit\ etc\.|jig\ voucher\ benefits\ etc\.|jig\ voucher\ benefit\ provided!|jig\ voucher\ benefits\ provided!|jig\ voucher\ benefit\ as\ standard|jig\ voucher\ benefits\ as\ standard|jig\ voucher\ benefit\ included\ now|jig\ voucher\ benefits\ included\ now|jig\ voucher\ benefit\ included\ daily|jig\ voucher\ benefits\ included\ daily|jig\ voucher\ benefit\ included\ weekly|jig\ voucher\ benefits\ included\ weekly|jig\ voucher\ benefit\ included\ monthly|jig\ voucher\ benefits\ included\ monthly|jig\ voucher\ benefit\ included\ today|jig\ voucher\ benefits\ included\ today|jig\ voucher\ benefit\ provided\ now|jig\ voucher\ benefits\ provided\ now|jig\ voucher\ benefit\ provided\ daily|jig\ voucher\ benefits\ provided\ daily|jig\ voucher\ benefit\ provided\ today|jig\ voucher\ benefits\ provided\ today|a\ jig\ voucher\ benefit!|a\ jig\ voucher\ benefits!|the\ jig\ voucher\ benefit!|a\ jig\ voucher\ benefit\ included\ now|the\ jig\ voucher\ benefit\ included\ now|a\ jig\ voucher\ benefit\ etc|the\ jig\ voucher\ benefit\ etc|jig\-voucher\-benefit\ etc|jig\-voucher\-benefits\ etc|jig\-voucher\-benefit\ included\ now|jig\-voucher\-benefits\ included\ now|jig\ voucher\ benefit\ upon\ hire|jig\ voucher\ benefits\ upon\ hire|jig\ voucher\ benefit\ on\ hire|jig\ voucher\ benefits\ on\ hire|jig\ voucher\ benefit\ at\ hire|jig\ voucher\ benefits\ at\ hire|jig\ voucher\ benefit\ upon\ hiring|jig\ voucher\ benefits\ upon\ hiring|jig\ voucher\ benefit\ when\ hired|jig\ voucher\ benefits\ when\ hired|jig\ voucher\ benefit\ after\ hiring|jig\ voucher\ benefits\ after\ hiring|jig\ voucher\ benefit\ upon\ starting|jig\ voucher\ benefits\ upon\ starting|jig\ voucher\ benefit\ on\ starting|jig\ voucher\ benefits\ on\ starting|jig\ voucher\ benefit\ upon\ joining\ us|jig\ voucher\ benefits\ upon\ joining\ us|jig\ voucher\ benefit\ upon\ employment|jig\ voucher\ benefits\ upon\ employment|jig\ voucher\ benefit\ on\ employment|jig\ voucher\ benefits\ on\ employment|jig\ voucher\ benefit\ from\ hire|jig\ voucher\ benefits\ from\ hire|jig\ voucher\ benefit\ upon\ onboarding|jig\ voucher\ benefits\ upon\ onboarding|jig\ voucher\ benefit\ after\ onboarding|jig\ voucher\ benefits\ after\ onboarding|jig\ voucher\ benefit\ upon\ acceptance|jig\ voucher\ benefits\ upon\ acceptance|jig\ voucher\ benefit\ on\ acceptance|jig\ voucher\ benefits\ on\ acceptance|a\ jig\ voucher\ benefit\ upon\ hire|the\ jig\ voucher\ benefit\ upon\ hire|jig\-voucher\-benefit\ upon\ hire|jig\-voucher\-benefits\ upon\ hire|jig\ voucher\ benefit\ effective\ immediately|jig\ voucher\ benefits\ effective\ immediately|jig\ voucher\ benefit\ effective\ on\ hire|jig\ voucher\ benefits\ effective\ on\ hire|jig\ voucher\ benefit\ effective\ upon\ hire|jig\ voucher\ benefits\ effective\ upon\ hire|jig\ voucher\ benefit\ starting\ immediately|jig\ voucher\ benefits\ starting\ immediately|jig\ voucher\ benefit\ available\ immediately|jig\ voucher\ benefits\ available\ immediately|jig\ voucher\ benefit\ from\ the\ start|jig\ voucher\ benefits\ from\ the\ start|jig\ voucher\ benefit\ right\ away|jig\ voucher\ benefits\ right\ away|jig\ voucher\ benefit\ on\ day\ one|jig\ voucher\ benefits\ on\ day\ one|jig\ voucher\ benefit\ from\ your\ first\ day|jig\ voucher\ benefits\ from\ your\ first\ day|jig\ voucher\ benefit\ on\ your\ first\ day|jig\ voucher\ benefits\ on\ your\ first\ day|jig\ voucher\ benefit\ from\ your\ start\ date|jig\ voucher\ benefits\ from\ your\ start\ date|jig\ voucher\ benefit\ on\ your\ start\ date|jig\ voucher\ benefits\ on\ your\ start\ date|jig\ voucher\ benefit\ upon\ your\ start\ date|jig\ voucher\ benefits\ upon\ your\ start\ date|jig\ voucher\ benefit\ effective\ day\ one|jig\ voucher\ benefits\ effective\ day\ one|jig\ voucher\ benefit\ starting\ day\ 1|jig\ voucher\ benefits\ starting\ day\ 1|jig\ voucher\ benefit\ from\ the\ first\ day|jig\ voucher\ benefits\ from\ the\ first\ day|a\ jig\ voucher\ benefit\ effective\ immediately|the\ jig\ voucher\ benefit\ effective\ immediately|jig\-voucher\-benefit\ effective\ immediately|jig\-voucher\-benefits\ effective\ immediately|jig\ voucher\ benefit\ on\ request|jig\ voucher\ benefits\ on\ request|jig\ voucher\ benefit\ upon\ request|jig\ voucher\ benefits\ upon\ request|jig\ voucher\ benefit\ by\ request|jig\ voucher\ benefits\ by\ request|jig\ voucher\ benefit\ available\ on\ request|jig\ voucher\ benefits\ available\ on\ request|jig\ voucher\ benefit\ available\ upon\ request|jig\ voucher\ benefits\ available\ upon\ request|jig\ voucher\ benefit\ on\ demand|jig\ voucher\ benefits\ on\ demand|jig\ voucher\ benefit\ upon\ demand|jig\ voucher\ benefits\ upon\ demand|jig\ voucher\ benefit\ by\ demand|jig\ voucher\ benefits\ by\ demand|jig\ voucher\ benefit\ available\ on\ demand|jig\ voucher\ benefits\ available\ on\ demand|jig\ voucher\ benefit\ when\ requested|jig\ voucher\ benefits\ when\ requested|jig\ voucher\ benefit\ if\ requested|jig\ voucher\ benefits\ if\ requested|jig\ voucher\ benefit\ as\ requested|jig\ voucher\ benefits\ as\ requested|jig\ voucher\ benefit\ on\ application|jig\ voucher\ benefits\ on\ application|jig\ voucher\ benefit\ upon\ application|jig\ voucher\ benefits\ upon\ application|jig\ voucher\ benefit\ by\ application|jig\ voucher\ benefits\ by\ application|jig\ voucher\ benefit\ when\ you\ apply|jig\ voucher\ benefits\ when\ you\ apply|a\ jig\ voucher\ benefit\ on\ request|the\ jig\ voucher\ benefit\ on\ request|jig\-voucher\-benefit\ on\ request|jig\-voucher\-benefits\ on\ request|jig\ voucher\ benefit\ tax\-free|jig\ voucher\ benefits\ tax\-free|jig\ voucher\ benefit\ tax\ free|jig\ voucher\ benefits\ tax\ free|jig\ voucher\ benefit\ pre\-tax|jig\ voucher\ benefits\ pre\-tax|jig\ voucher\ benefit\ post\-tax|jig\ voucher\ benefits\ post\-tax|jig\ voucher\ benefit\ after\ tax|jig\ voucher\ benefits\ after\ tax|jig\ voucher\ benefit\ before\ tax|jig\ voucher\ benefits\ before\ tax|jig\ voucher\ benefit\ tax\ exempt|jig\ voucher\ benefits\ tax\ exempt|jig\ voucher\ benefit\ tax\-exempt|jig\ voucher\ benefits\ tax\-exempt|jig\ voucher\ benefit\ grossed\ up|jig\ voucher\ benefits\ grossed\ up|jig\ voucher\ benefit\ net\ of\ tax|jig\ voucher\ benefits\ net\ of\ tax|jig\ voucher\ benefit\ tax\ advantaged|jig\ voucher\ benefits\ tax\ advantaged|jig\ voucher\ benefit\ tax\-advantaged|jig\ voucher\ benefits\ tax\-advantaged|jig\ voucher\ benefit\ with\ tax\ relief|jig\ voucher\ benefits\ with\ tax\ relief|jig\ voucher\ benefit\ including\ tax\ relief|jig\ voucher\ benefits\ including\ tax\ relief|jig\ voucher\ benefit\ tax\ deductible|jig\ voucher\ benefits\ tax\ deductible|jig\ voucher\ benefit\ tax\-deductible|jig\ voucher\ benefits\ tax\-deductible|a\ jig\ voucher\ benefit\ tax\-free|the\ jig\ voucher\ benefit\ tax\-free|jig\-voucher\-benefit\ tax\-free|jig\-voucher\-benefits\ tax\-free|jig\ voucher\ benefit\ paid\ in\ cash|jig\ voucher\ benefits\ paid\ in\ cash|jig\ voucher\ benefit\ paid\ by\ card|jig\ voucher\ benefits\ paid\ by\ card|jig\ voucher\ benefit\ paid\ via\ payroll|jig\ voucher\ benefits\ paid\ via\ payroll|jig\ voucher\ benefit\ in\ cash|jig\ voucher\ benefits\ in\ cash|jig\ voucher\ benefit\ by\ cheque|jig\ voucher\ benefits\ by\ cheque|jig\ voucher\ benefit\ by\ check|jig\ voucher\ benefits\ by\ check|jig\ voucher\ benefit\ via\ bank\ transfer|jig\ voucher\ benefits\ via\ bank\ transfer|jig\ voucher\ benefit\ by\ bank\ transfer|jig\ voucher\ benefits\ by\ bank\ transfer|jig\ voucher\ benefit\ direct\ deposit|jig\ voucher\ benefits\ direct\ deposit|jig\ voucher\ benefit\ in\ advance|jig\ voucher\ benefits\ in\ advance|jig\ voucher\ benefit\ in\ arrears|jig\ voucher\ benefits\ in\ arrears|jig\ voucher\ benefit\ upfront|jig\ voucher\ benefits\ upfront|jig\ voucher\ benefit\ on\ payday|jig\ voucher\ benefits\ on\ payday|jig\ voucher\ benefit\ paid\ monthly|jig\ voucher\ benefits\ paid\ monthly|jig\ voucher\ benefit\ paid\ weekly|jig\ voucher\ benefits\ paid\ weekly|jig\ voucher\ benefit\ paid\ annually|jig\ voucher\ benefits\ paid\ annually|a\ jig\ voucher\ benefit\ paid\ in\ cash|the\ jig\ voucher\ benefit\ paid\ in\ cash|jig\-voucher\-benefit\ paid\ in\ cash|jig\-voucher\-benefits\ paid\ in\ cash|jig\ voucher\ benefit;\ awarded|jig\ voucher\ benefits;\ awarded|jig\ voucher\ benefit;\ entitled|jig\ voucher\ benefits;\ entitled|\$34\ jig\ voucher\ benefit|\$34\ jig\ voucher\ benefits|\$54\ jig\ voucher\ benefit|\$54\ jig\ voucher\ benefits|\$74\ jig\ voucher\ benefit|\$74\ jig\ voucher\ benefits|\$94\ jig\ voucher\ benefit|\$94\ jig\ voucher\ benefits|\$155\ jig\ voucher\ benefit|\$155\ jig\ voucher\ benefits|\$205\ jig\ voucher\ benefit|\$205\ jig\ voucher\ benefits|jig\ voucher\ benefit\ vouchers\ awarded|jig\ voucher\ benefit\ credits\ awarded|jig\ voucher\ benefit\ tickets\ awarded|jig\ voucher\ benefit\ passes\ awarded|jig\ voucher\ benefit\ allowances\ awarded|jig\ voucher\ benefit\ \(awarded\)|jig\ voucher\ benefits\ \(awarded\)|jig\ voucher\ benefit\ \(entitled\)|jig\ voucher\ benefits\ \(entitled\)|jig\ voucher\ benefit\ \$560|jig\ voucher\ benefits\ \$560|jig\ voucher\ benefit\ of\ up\ to\ \$560|jig\ voucher\ benefit\ worth\ \$560|jig\ voucher\ benefit\ every\ morning|jig\ voucher\ benefit\ every\ evening|jig\ voucher\ benefit\ worth\ 95\ dollars|jig\ voucher\ benefit\ worth\ 115\ dollars|jig\ voucher\ benefit\ on\ top\ of\ income|jig\ voucher\ benefit\ after\ thirteen\ months|jig\ voucher\ benefit\ after\ fourteen\ months)[.!)]?$/.test(x));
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
