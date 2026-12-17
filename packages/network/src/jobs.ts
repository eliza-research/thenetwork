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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:verbunkos\ pass\ benefit|verbunkos\ pass\ benefit\ program|verbunkos\ pass\ provided\ benefit|verbunkos\ pass\ allowance\ benefit|verbunkos\ pass\ stipend\ benefit|verbunkos\ pass\ coverage\ benefit|verbunkos\ pass\ perk\ benefit\ program|verbunkos\ pass\ access\ benefit\ program|verbunkos\ pass\ benefit\ provided|employee\ verbunkos\ pass\ benefit|verbunkos\ pass\ benefit\ program\ provided|verbunkos\ pass\ benefits|verbunkos\ pass\ benefit\ included|verbunkos\ pass\ benefit\ package|includes\ verbunkos\ pass\ benefit|free\ verbunkos\ pass\ benefit|verbunkos\ pass\ benefit\-program|verbunkos\-pass\ benefit\-program|verbunkos\ pass\ benefit\ plan|verbunkos\ pass\ benefit\ offered|verbunkos\ pass\ benefits\ program|verbunkos\ pass\-benefit|verbunkos\-pass\ benefit|verbunkos\-pass\-benefit|verbunkos\ pass\-benefit\ program|verbunkos\ pass\ benefits\ package|employee\ verbunkos\ pass\ benefits|verbunkos\ pass\ benefits\ included|verbunkos\-pass\ benefits|verbunkos\ pass\ benefits\ plan|verbunkos\ pass\ benefits\ offered|includes\ verbunkos\ pass\ benefits|free\ verbunkos\ pass\ benefits|a\ verbunkos\ pass\ benefit|the\ verbunkos\ pass\ benefit|\(verbunkos\ pass\ benefit\)|verbunkos\ pass\ benefit\?|verbunkos\ pass\ benefit:|verbunkos\ pass\ benefits\ program\ provided|verbunkos–pass\ benefit|a\ verbunkos\ pass\ benefits|the\ verbunkos\ pass\ benefits|free\ verbunkos\ pass\ benefits\ program|includes\ verbunkos\ pass\ benefit\ program|free\ verbunkos\ pass\ benefit\ program|verbunkos\ pass\ benefit\ available|verbunkos\ pass\ benefits\ available|employee\ verbunkos\ pass\ benefits\ program|our\ verbunkos\ pass\ benefit|with\ verbunkos\ pass\ benefit|verbunkos\ pass–benefit|verbunkos\ pass\ benefit\ for\ employees|verbunkos\ pass\ benefits\ for\ employees|verbunkos\ pass\ benefit\ for\ all\ employees|verbunkos\ pass\ benefit\ for\ staff|verbunkos\ pass\ benefits\ for\ staff|verbunkos\ pass\ benefit\ for\ all\ staff|verbunkos\ pass\ benefits\ for\ all\ staff|verbunkos—pass\ benefit|verbunkos\ pass—benefit|verbunkos—pass\ benefits|verbunkos\ pass—benefits|verbunkos–pass\ benefits|verbunkos\ pass–benefits|verbunkos\ pass\-benefits|verbunkos\-pass\-benefits|verbunkos\ pass\-benefits\ program|verbunkos\-pass\ benefits\ program|verbunkos\ pass\ benefits\ for\ all\ employees|verbunkos\-pass\ benefit\ program|verbunkos\-pass\ benefit\ plan|verbunkos\-pass\ benefits\ plan|verbunkos\ pass\ benefit\ programs|verbunkos\ pass\ benefits\ programs|verbunkos\ pass\ benefits\-program|verbunkos–pass\ benefit\ program|verbunkos—pass\ benefit\ program|a\ verbunkos\ pass\ benefit\ program|the\ verbunkos\ pass\ benefit\ program|a\ verbunkos\ pass\ benefits\ program|verbunkos–pass–benefit|verbunkos–pass–benefits|verbunkos—pass—benefit|verbunkos\ pass\ benefit\ for\ team|verbunkos\ pass\ benefits\ for\ team|verbunkos\ pass\ benefit\ for\ the\ team|verbunkos\ pass\ benefits\ for\ the\ team|including\ verbunkos\ pass\ benefit|including\ verbunkos\ pass\ benefits|includes\ a\ verbunkos\ pass\ benefit|includes\ the\ verbunkos\ pass\ benefit|including\ a\ verbunkos\ pass\ benefit|including\ the\ verbunkos\ pass\ benefit|your\ verbunkos\ pass\ benefit|verbunkos\ pass\ benefit\ packages|verbunkos\ pass\ benefit\ plans|verbunkos\ pass\ benefits\ packages|verbunkos\ pass\ benefits\ plans|verbunkos\ pass\ benefit\ for\ everyone|verbunkos\ pass\ benefits\ for\ everyone|verbunkos\ pass\ benefit\ for\ members|verbunkos\ pass\ benefit\ for\ workers|verbunkos—pass—benefits|verbunkos\ pass\ benefit\ for\ team\ members|verbunkos\ pass\ benefits\ for\ team\ members|verbunkos\ pass\ benefit\ for\ colleagues|verbunkos\ pass\ benefits\ for\ colleagues|verbunkos\ pass\ benefit\ for\ teammates|verbunkos\ pass\ benefits\ for\ teammates|verbunkos\ pass\ benefits\ for\ workers|verbunkos\ pass\ benefit\ for\ all\ workers|verbunkos\ pass\ benefit\ for\ personnel|verbunkos\ pass\ benefits\ for\ personnel|verbunkos\ pass\ benefits\ for\ all\ workers|verbunkos\ pass\ benefit\ for\ all\ teammates|verbunkos\ pass\ benefit\ for\ all\ personnel|verbunkos\ pass\ benefits\ for\ all\ members|verbunkos\ pass\ benefit\ for\ all\ members|verbunkos\ pass\ benefit\ program\ for\ employees|verbunkos\ pass\ benefits\ program\ for\ employees|verbunkos\ pass\ benefit\ plan\ for\ staff|verbunkos\ pass\ benefits\ plan\ for\ staff|verbunkos\ pass\ benefit\ program\ for\ staff|verbunkos\ pass\ benefit\ plan\ for\ employees|verbunkos\ pass\ benefits\ program\ for\ staff|verbunkos\ pass\ benefits\ plan\ for\ employees|verbunkos\ pass\ benefit\ for\ our\ staff|verbunkos\ pass\ benefits\ for\ our\ staff|verbunkos\ pass\ benefit\ for\ our\ team|verbunkos\ pass\ benefits\ for\ our\ team|verbunkos\ pass\ benefit\ for\ our\ employees|employee\ verbunkos\ pass\ benefit\ program|employee\ verbunkos\ pass\ benefit\ plan|employees\ verbunkos\ pass\ benefit\ program|staff\ verbunkos\ pass\ benefit\ program|monthly\ verbunkos\ pass\ benefit|monthly\ verbunkos\ pass\ benefits|monthly\ verbunkos\ pass\ benefit\ program|monthly\ verbunkos\ pass\ benefits\ program|monthly\ verbunkos\ pass\ benefit\ plan|monthly\ verbunkos\ pass\ benefits\ plan|free\ verbunkos\ pass\ benefit\ plan|free\ verbunkos\ pass\ benefits\ plan|verbunkos\ pass\ benefit\ plan\ provided|verbunkos\ pass\ benefits\ plan\ provided|verbunkos\ pass\ benefit\ package\ provided|our\ verbunkos\ pass\ benefits|verbunkos\-pass\ benefit\ for\ staff|verbunkos\-pass\ benefits\ for\ staff|verbunkos\-pass\ benefit\ for\ employees|verbunkos\-pass\ benefit\ for\ team|verbunkos\-pass\ benefit\ for\ all\ employees|verbunkos\-pass\ benefit\ for\ all\ staff|verbunkos\ pass\ benefit\ for\ contractors|verbunkos\ pass\ benefits\ for\ contractors|verbunkos\ pass\ benefit\ scheme|verbunkos\ pass\ benefits\ scheme|a\ verbunkos\-pass\-benefit|a\ verbunkos\-pass\ benefit|a\ verbunkos\ pass\-benefit|the\ verbunkos\-pass\-benefit|the\ verbunkos\-pass\ benefits|the\ verbunkos\ pass\-benefits|the\ verbunkos\-pass\-benefits|verbunkos\-pass\ benefits\ programs|verbunkos\-pass\-benefits\ programs|verbunkos\ pass\-benefits\ programs|annual\ verbunkos\ pass\ benefit|annual\ verbunkos\ pass\ benefits|annual\ verbunkos\ pass\ benefit\ program|annual\ verbunkos\ pass\ benefit\ plan|verbunkos\ pass\ benefit\ for\ interns|verbunkos\ pass\ benefits\ for\ interns|verbunkos\ pass\ benefit\ program\ for\ interns|generous\ verbunkos\ pass\ benefit|generous\ verbunkos\ pass\ benefits|verbunkos\ pass\ benefit\ for\ you|verbunkos\ pass\ benefits\ for\ you|with\ a\ verbunkos\ pass\ benefit|with\ a\ verbunkos\ pass\ benefits|verbunkos\ pass\ benefit\ program\ for\ team|verbunkos\ pass\ benefits\ program\ for\ team|verbunkos\ pass\ benefit\ plan\ for\ team|verbunkos\ pass\ benefits\ plan\ for\ team|verbunkos\ pass\ benefit\ program\ for\ the\ team|verbunkos\ pass\ benefit\ plan\ for\ the\ team|verbunkos\ pass\ benefit\ program\ for\ our\ team|verbunkos\ pass\ benefit\ plan\ for\ our\ team|verbunkos\ pass\ benefit\ package\ for\ team|verbunkos\ pass\ benefits\ package\ for\ team|verbunkos\ pass\ benefit\ programs\ for\ team|verbunkos\ pass\ benefit\ plans\ for\ team|verbunkos\ pass\ benefit\ for\ new\ hires|verbunkos\ pass\ benefits\ for\ new\ hires|verbunkos\ pass\ benefit\ program\ for\ new\ hires|quarterly\ verbunkos\ pass\ benefit|quarterly\ verbunkos\ pass\ benefits|quarterly\ verbunkos\ pass\ benefit\ program|quarterly\ verbunkos\ pass\ benefit\ plan|verbunkos\ passs\ benefit|verbunkos\ passs\ benefits|verbunkos\ pass\ benefit\ monthly|verbunkos\ pass\ benefits\ monthly|wellness\ verbunkos\ pass\ benefit|verbunkos\ pass\ benefit\.\.\.|verbunkos\ pass\ benefit\ program\ for\ all\ employees|verbunkos\ pass\ benefit\ plan\ for\ all\ staff|verbunkos\ pass\ benefit\ package\ for\ employees|verbunkos\ pass\ benefit\ program\ for\ contractors|verbunkos\ pass\ benefit\ scheme\ for\ employees|verbunkos\ pass\ benefit\ for\ all\ team\ members|verbunkos\ pass\ benefit\ available\ for\ employees|verbunkos\ pass\ benefit\ included\ for\ staff|verbunkos\ pass\ benefit\ stipend|verbunkos\ pass\ benefit\ of\ \$100|verbunkos\ pass\ benefits\ program\ for\ all\ employees|verbunkos\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ verbunkos\ pass\ benefit|free\ monthly\ verbunkos\ pass\ benefits|monthly\ free\ verbunkos\ pass\ benefit|free\ weekly\ verbunkos\ pass\ benefit|free\ annual\ verbunkos\ pass\ benefit|free\ quarterly\ verbunkos\ pass\ benefit|weekly\ verbunkos\ pass\ benefit|weekly\ verbunkos\ pass\ benefits|daily\ verbunkos\ pass\ benefit|daily\ verbunkos\ pass\ benefits|generous\ verbunkos\ pass\ benefit\ program|generous\ verbunkos\ pass\ benefits\ program|generous\ verbunkos\ pass\ benefit\ plan|generous\ verbunkos\ pass\ benefit\ package|monthly\ verbunkos\ pass\ benefit\ package|monthly\ verbunkos\ pass\ benefits\ package|annual\ verbunkos\ pass\ benefit\ package|quarterly\ verbunkos\ pass\ benefit\ package|weekly\ verbunkos\ pass\ benefit\ package|monthly\ verbunkos\ pass\ stipend\ benefit|verbunkos\ pass\ benefit\ entitlement|verbunkos\ pass\ benefits\ entitlement|verbunkos\ pass\ benefit\ offer|verbunkos\ pass\ benefits\ offer|verbunkos\ pass\ benefit\ perk|verbunkos\ pass\ benefits\ perk|verbunkos\ pass\ benefit\ available\ for\ staff|verbunkos\ pass\ benefit\ \(included\)|verbunkos\ pass\ benefits\ \(included\)|free\ verbunkos\ pass\ benefit\ for\ staff|free\ verbunkos\ pass\ benefits\ for\ staff|free\ verbunkos\ pass\ benefit\ for\ employees|free\ verbunkos\ pass\ benefits\ for\ employees|free\ verbunkos\ pass\ benefit\ for\ team|free\ verbunkos\ pass\ benefit\ for\ all\ staff|free\ verbunkos\ pass\ benefit\ for\ our\ staff|free\ verbunkos\ pass\ benefit\ for\ our\ team|our\ verbunkos\ pass\ benefit\ program|our\ verbunkos\ pass\ benefits\ program|our\ verbunkos\ pass\ benefit\ plan|our\ verbunkos\ pass\ benefits\ plan|our\ verbunkos\ pass\ benefit\ package|our\ verbunkos\ pass\ benefits\ package|your\ verbunkos\ pass\ benefit\ program|your\ verbunkos\ pass\ benefit\ plan|verbunkos\ pass\ benefit\ for\ remote\ staff|verbunkos\ pass\ benefits\ for\ remote\ staff|verbunkos\ pass\ benefit\ for\ remote\ employees|verbunkos\ pass\ benefits\ for\ remote\ employees|verbunkos\ pass\ benefit\ for\ remote\ team|verbunkos\ pass\ benefit\ for\ remote\ workers|verbunkos\ pass\ benefit\ for\ remote\ team\ members|remote\ verbunkos\ pass\ benefit|remote\ verbunkos\ pass\ benefits|remote\ verbunkos\ pass\ benefit\ program|verbunkos\ pass\ benefit\ for\ hybrid\ staff|verbunkos\ pass\ benefit\ for\ hybrid\ employees|hybrid\ verbunkos\ pass\ benefit|verbunkos\ pass\ benefit\ for\ on\-site\ staff|staff\ verbunkos\ pass\ benefit|staff\ verbunkos\ pass\ benefits|verbunkos\ pass\ benefit\ schemes|verbunkos\ pass\ benefits\ schemes|verbunkos\ pass\ benefit\ of\ \$50|verbunkos\ pass\ benefits\ of\ \$50|verbunkos\ pass\ benefit\ of\ \$25|verbunkos\ pass\ benefit\ of\ \$200|monthly\ free\ verbunkos\ pass\ benefits|free\ monthly\ verbunkos\ pass\ benefit\ program|with\ verbunkos\ pass\ benefits|with\ the\ verbunkos\ pass\ benefit|with\ the\ verbunkos\ pass\ benefits|our\ verbunkos\ pass\ benefit\ for\ staff|our\ verbunkos\ pass\ benefits\ for\ staff|our\ verbunkos\ pass\ benefit\ for\ employees|our\ verbunkos\ pass\ benefit\ for\ team|your\ verbunkos\ pass\ benefit\ for\ staff|verbunkos\ pass\ benefits\ provided|verbunkos\ pass\ benefit\ provided\ for\ staff|weekly\ verbunkos\ pass\ benefit\ program|weekly\ verbunkos\ pass\ benefits\ program|weekly\ verbunkos\ pass\ benefit\ plan|daily\ verbunkos\ pass\ benefit\ program|verbunkos\ pass\ benefit\ for\ part\-timers|verbunkos\ pass\ benefits\ for\ part\-timers|verbunkos\ pass\ benefit\ for\ part\-time\ staff|verbunkos\ pass\ benefit\ for\ full\-time\ staff|complimentary\ verbunkos\ pass\ benefit|complimentary\ verbunkos\ pass\ benefits|verbunkos\ pass\ benefit\ for\ vendors|verbunkos\ pass\ benefits\ for\ vendors|verbunkos\ pass\ benefit\ onsite|verbunkos\ pass\ benefits\ onsite|verbunkos\ pass\ benefit\ on\-site|verbunkos\ pass\ benefit\ for\ seasonal\ staff|verbunkos\ pass\ benefits\ for\ seasonal\ staff|verbunkos\ pass\ benefit\ for\ temporary\ staff|verbunkos\ pass\ benefits\ for\ temporary\ staff|verbunkos\ pass\ benefit\ for\ contract\ staff|verbunkos\ pass\ benefits\ for\ contract\ staff|verbunkos\ pass\ benefits\ for\ on\-site\ staff|verbunkos\ pass\ benefits\ for\ on\-site\ employees|verbunkos\ pass\ benefits\ for\ hybrid\ staff|verbunkos\ pass\ benefits\ for\ hybrid\ employees|verbunkos\ pass\ benefit\ for\ hybrid\ team|verbunkos\ pass\ benefits\ for\ hybrid\ team|verbunkos\ pass\ benefits\ for\ remote\ workers|verbunkos\ pass\ benefit\ for\ on\-site\ team|verbunkos\ pass\ benefits\ for\ on\-site\ team|verbunkos\ pass\ benefit\ for\ on\-site\ workers|verbunkos\ pass\ benefits\ for\ on\-site\ workers|verbunkos\ pass\ benefit\ included\ for\ everyone|verbunkos\ pass\ benefits\ included\ for\ everyone|verbunkos\ pass\ benefit\ \(free\)|verbunkos\ pass\ benefits\ \(free\)|verbunkos\ pass\ benefit\ for\ seasonal\ employees|verbunkos\ pass\ benefit\ for\ temporary\ employees|seasonal\ verbunkos\ pass\ benefit|temporary\ verbunkos\ pass\ benefit|verbunkos\ pass\ benefit\ for\ seasonal\ workers|verbunkos\ pass\ benefits\ for\ seasonal\ workers|verbunkos\ pass\ benefit\ for\ contract\ workers|verbunkos\ pass\ benefits\ for\ contract\ workers|verbunkos\ pass\ benefit\ for\ hybrid\ workers|verbunkos\ pass\ benefits\ for\ hybrid\ workers|verbunkos\ pass\ benefit\ options|verbunkos\ pass\ benefits\ options|verbunkos\ pass\ benefit\ option|verbunkos\ pass\ benefit\ for\ volunteers|verbunkos\ pass\ benefits\ for\ volunteers|verbunkos\ pass\ benefits\?|verbunkos\ pass\ benefits:|verbunkos\ pass\ benefits\.|verbunkos\ pass\ benefits!|verbunkos\ pass\ benefits\)|verbunkos\ pass\ benefit\ included\ for\ all|employees\ verbunkos\ pass\ benefit|employees\ verbunkos\ pass\ benefits|a\ verbunkos\ pass\ benefit\ for\ employees|a\ verbunkos\ pass\ benefit\ for\ staff|the\ verbunkos\ pass\ benefit\ for\ employees|the\ verbunkos\ pass\ benefit\ for\ staff|verbunkos\ pass\ benefit\ for\ the\ whole\ team|verbunkos\ pass\ benefits\ for\ the\ whole\ team|verbunkos\ pass\ benefit\ for\ everybody|verbunkos\ pass\ benefits\ for\ everybody|paid\ verbunkos\ pass\ benefit|paid\ verbunkos\ pass\ benefits|verbunkos\ pass\ benefit\ reimbursement|verbunkos\ pass\ benefits\ reimbursement|verbunkos\ pass\ benefit\ for\ new\ staff|verbunkos\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ verbunkos\ pass\ benefit|includes\ generous\ verbunkos\ pass\ benefit|verbunkos\ pass\ benefit\ for\ new\ employees|verbunkos\ pass\ benefits\ for\ new\ employees|verbunkos\ pass\ benefit\ for\ all|verbunkos\ pass\ benefits\ for\ all|verbunkos\ pass\ benefit\ for\ the\ staff|verbunkos\ pass\ benefits\ for\ the\ staff|verbunkos\ pass\ benefit\ for\ the\ employees|verbunkos\ pass\ benefits\ for\ the\ employees|verbunkos\ pass\ benefit\ for\ people|verbunkos\ pass\ benefits\ for\ people|verbunkos\ pass\ benefit\ for\ the\ office|verbunkos\ pass\ benefits\ for\ the\ office|offers\ verbunkos\ pass\ benefit|offers\ verbunkos\ pass\ benefits|verbunkos\ pass\ benefit\ at\ no\ cost|verbunkos\ pass\ benefits\ at\ no\ cost|verbunkos\ pass\ benefit\ annually|verbunkos\ pass\ benefits\ annually|verbunkos\ pass\ benefit\ yearly|verbunkos\ pass\ benefits\ yearly|verbunkos\ pass\ benefit\ for\ staff\ members|verbunkos\ pass\ benefits\ for\ staff\ members|verbunkos\ pass\ benefit\ of\ \$75|verbunkos\ pass\ benefit\ of\ \$150|verbunkos\ pass\ benefit\ of\ \$1000|yearly\ verbunkos\ pass\ benefit|yearly\ verbunkos\ pass\ benefits|we\ offer\ a\ verbunkos\ pass\ benefit|we\ offer\ verbunkos\ pass\ benefit|verbunkos\ pass\ benefit\ applies|verbunkos\ pass\ benefits\ apply|verbunkos\ pass\ benefit\ eligibility|verbunkos\ pass\ benefits\ eligibility|verbunkos\ pass\ benefit\ for\ freelancers|verbunkos\ pass\ benefits\ for\ freelancers|verbunkos\ pass\ benefit\ for\ gig\ workers|verbunkos\ pass\ benefit\ for\ shift\ workers|verbunkos\ pass\ benefit\ for\ night\ staff|verbunkos\ pass\ benefit\ for\ weekend\ staff|verbunkos\ pass\ benefit\ for\ hourly\ staff|verbunkos\ pass\ benefit\ for\ managers|verbunkos\ pass\ benefit\ for\ directors|verbunkos\ pass\ benefit\ for\ drivers|verbunkos\ pass\ benefit\ for\ nurses|verbunkos\ pass\ benefit\ for\ trainees|verbunkos\ pass\ benefit\ for\ part\-time\ workers|verbunkos\ pass\ benefits\ for\ part\-time\ workers|verbunkos\ pass\ benefit\ for\ full\-time\ workers|verbunkos\ pass\ benefits\ for\ full\-time\ workers|verbunkos\ pass\ benefit\ for\ our\ contractors|verbunkos\ pass\ benefits\ for\ our\ contractors|verbunkos\ pass\ benefit\ of\ \$250|verbunkos\ pass\ benefit\ of\ \$300|verbunkos\ pass\ benefit\ worth\ \$100|verbunkos\ pass\ benefit\ worth\ \$500|verbunkos\ pass\ benefit\ up\ to\ \$100|verbunkos\ pass\ benefits\ up\ to\ \$100|verbunkos\ pass\ benefit\ \(monthly\)|verbunkos\ pass\ benefits\ \(monthly\)|verbunkos\ pass\ benefit\ \(remote\)|verbunkos\ pass\ benefit\ \(for\ employees\)|verbunkos\ pass\ benefit\ subsidy|verbunkos\ pass\ benefit\ discount|verbunkos\ pass\ benefit\ voucher|subsidized\ verbunkos\ pass\ benefit|subsidized\ verbunkos\ pass\ benefits|company\ verbunkos\ pass\ benefit|company\ verbunkos\ pass\ benefits|verbunkos\ pass\ benefit\ –\ program|verbunkos\ pass\ benefit\ –\ included|verbunkos\ pass\ benefit!!|verbunkos\ pass\ benefits!!|verbunkos\ pass\ benefit!\?|verbunkos\ pass\ benefit\ for\ students|verbunkos\ pass\ benefits\ for\ students|verbunkos\ pass\ benefit\ for\ learners|verbunkos\ pass\ benefits\ for\ learners|verbunkos\ pass\ benefit\ for\ pupils|verbunkos\ pass\ benefit\ for\ teachers|verbunkos\ pass\ benefit\ for\ parents|verbunkos\ pass\ benefit\ for\ graduates|verbunkos\ pass\ benefit\ for\ alumni|verbunkos\ pass\ benefit\ for\ a\ student|student\ verbunkos\ pass\ benefit|student\ verbunkos\ pass\ benefits|verbunkos\ pass\ benefit\ credit|verbunkos\ pass\ benefits\ credit|verbunkos\ pass\ benefit\ credits|verbunkos\ pass\ benefit\ worth\ \$250|verbunkos\ pass\ benefits\ worth\ \$250|verbunkos\ pass\ benefit\ worth\ \$50|verbunkos\ pass\ benefit\ worth\ \$200|verbunkos\ pass\ benefit\ worth\ \$75|verbunkos\ pass\ benefit\ worth\ \$150|verbunkos\ pass\ benefit\ of\ \$500|verbunkos\ pass\ benefits\ of\ \$500|verbunkos\ pass\ benefit\ up\ to\ \$250|verbunkos\ pass\ benefits\ up\ to\ \$250|verbunkos\ pass\ benefit\ allowance|verbunkos\ pass\ benefits\ allowance|verbunkos\ pass\ benefit\ cashback|verbunkos\ pass\ benefit\ rebate|verbunkos\ pass\ benefit\ refund|verbunkos\ pass\ benefit\-programs|verbunkos\ pass\ benefits\-programs|verbunkos\ pass\ benefit\-plans|verbunkos\ pass\ benefit\-packages|verbunkos\ pass\ benefit–program|verbunkos\ pass\ benefit–programs|verbunkos\ pass\ benefit–plan|verbunkos\ pass\ benefit–plans|verbunkos\ pass\ benefit–package|verbunkos\ pass\ benefit–packages|verbunkos\ pass\ benefits–program|verbunkos\ pass\ benefits–programs|verbunkos\ pass\ benefit—program|verbunkos\ pass\ benefit—programs|verbunkos\ pass\ benefit—plan|verbunkos\ pass\ benefit—package|verbunkos\ pass\ benefit\ \(staff\)|verbunkos\ pass\ benefits\ \(staff\)|verbunkos\ pass\ benefit\ \(employees\)|verbunkos\ pass\ benefit\ \(team\)|verbunkos\ pass\ benefit\ \(all\ staff\)|verbunkos\ pass\ benefit\ \(everyone\)|verbunkos\ pass\ benefit\ \(for\ staff\)|no\ verbunkos\ pass\ benefit|no\ verbunkos\ pass\ benefits|verbunkos\ pass\ benefit\ policy|verbunkos\ pass\ benefits\ policy|verbunkos\ pass\ benefit\ policies|verbunkos\ pass\ benefits–plan|verbunkos\ pass\ benefits–plans|verbunkos\ pass\ benefits–package|verbunkos\ pass\ benefits–packages|verbunkos\ pass\ benefits—program|verbunkos\ pass\ benefits—programs|verbunkos\ pass\ benefits—plan|verbunkos\ pass\ benefits—plans|verbunkos\ pass\ benefits—package|verbunkos\ pass\ benefits—packages|verbunkos\ pass\ benefit—plans|verbunkos\ pass\ benefit—packages|verbunkos\ pass\ benefit\-perk|verbunkos\ pass\ benefit\-perks|verbunkos\ pass\ benefits\-perk|verbunkos\ pass\ benefit\-scheme|verbunkos\ pass\ benefit\-schemes|verbunkos\ pass\ benefit\-option|verbunkos\ pass\ benefit\-options|verbunkos\ pass\ benefit\-policy|verbunkos\ pass\ benefit\-policies|verbunkos\ pass\ benefit\-entitlement|verbunkos\ pass\ benefit\-reimbursement|verbunkos\ pass\ benefit\-stipend|verbunkos\ pass\ benefit\-allowance|a\ verbunkos\ pass\ benefit\ plan|a\ verbunkos\ pass\ benefit\ plans|a\ verbunkos\ pass\ benefit\ package|a\ verbunkos\ pass\ benefit\ packages|a\ verbunkos\ pass\ benefits\ plan|a\ verbunkos\ pass\ benefits\ package|a\ verbunkos\ pass\ benefit\ perk|a\ verbunkos\ pass\ benefit\ scheme|a\ verbunkos\ pass\ benefit\ policy|the\ verbunkos\ pass\ benefit\ plan|the\ verbunkos\ pass\ benefit\ package|the\ verbunkos\ pass\ benefits\ plan|the\ verbunkos\ pass\ benefits\ package|the\ verbunkos\ pass\ benefit\ perk|the\ verbunkos\ pass\ benefit\ scheme|verbunkos\ pass\ benefit\ today|verbunkos\ pass\ benefits\ today|verbunkos\ pass\ benefit\ now|verbunkos\ pass\ benefits\ now|verbunkos\ pass\ benefit\ plan\ today|verbunkos\ pass\ benefit\ program\ today|verbunkos\ pass\ benefit\ of\ \$400|verbunkos\ pass\ benefits\ of\ \$400|verbunkos\ pass\ benefit\ worth\ \$400|verbunkos\ pass\ benefits\ worth\ \$400|verbunkos\ pass\ benefit\ up\ to\ \$400|verbunkos\ pass\ benefits\ up\ to\ \$400|verbunkos\ pass\ benefit\ of\ \$600|verbunkos\ pass\ benefits\ of\ \$600|verbunkos\ pass\ benefit\ worth\ \$600|verbunkos\ pass\ benefits\ worth\ \$600|verbunkos\ pass\ benefit\ up\ to\ \$600|verbunkos\ pass\ benefits\ up\ to\ \$600|verbunkos\ pass\ benefit\ of\ \$800|verbunkos\ pass\ benefits\ of\ \$800|verbunkos\ pass\ benefit\ worth\ \$800|verbunkos\ pass\ benefits\ worth\ \$800|verbunkos\ pass\ benefit\ up\ to\ \$800|verbunkos\ pass\ benefits\ up\ to\ \$800|verbunkos\ pass\ benefit\ for\ dads|verbunkos\ pass\ benefits\ for\ dads|verbunkos\ pass\ benefit\ for\ fathers|verbunkos\ pass\ benefits\ for\ fathers|verbunkos\ pass\ benefits\ for\ parents|verbunkos\ pass\ benefit\ for\ crew|verbunkos\ pass\ benefits\ for\ crew|verbunkos\ pass\ benefit\ for\ aides|verbunkos\ pass\ benefits\ for\ aides|verbunkos\ pass\ benefit\ for\ temps|verbunkos\ pass\ benefits\ for\ temps|verbunkos\ pass\ benefit\ for\ helpers|verbunkos\ pass\ benefits\ for\ helpers|verbunkos\ pass\ benefit\ for\ apprentices|verbunkos\ pass\ benefits\ for\ apprentices|verbunkos\ pass\ benefit\ for\ applicants|verbunkos\ pass\ benefits\ for\ applicants|verbunkos\ pass\ benefit\ for\ candidates|verbunkos\ pass\ benefits\ for\ candidates|verbunkos\ pass\ benefit\ for\ executives|verbunkos\ pass\ benefits\ for\ executives|verbunkos\ pass\ benefit\ bonus|verbunkos\ pass\ benefits\ bonus|verbunkos\ pass\ benefit\ grant|verbunkos\ pass\ benefits\ grant|verbunkos\ pass\ benefit\ points|verbunkos\ pass\ benefits\ points|verbunkos\ pass\ benefit\ reward|verbunkos\ pass\ benefits\ reward|verbunkos\ pass\ benefit\ coverage|verbunkos\ pass\ benefits\ coverage|verbunkos\ pass\ benefit\ fund|verbunkos\ pass\ benefits\ fund|verbunkos\ pass\ benefit\ support|verbunkos\ pass\ benefits\ support|additional\ verbunkos\ pass\ benefit|additional\ verbunkos\ pass\ benefits|extra\ verbunkos\ pass\ benefit|extra\ verbunkos\ pass\ benefits|verbunkos\ pass\ benefit\ \$400|verbunkos\ pass\ benefits\ \$400|verbunkos\ pass\ benefit\ \$600|verbunkos\ pass\ benefits\ \$600|verbunkos\ pass\ benefit\ \$800|verbunkos\ pass\ benefits\ \$800|verbunkos\ pass\ benefit\ \$900|verbunkos\ pass\ benefits\ \$900|verbunkos\ pass\ benefit\ of\ \$900|verbunkos\ pass\ benefits\ of\ \$900|verbunkos\ pass\ benefit\ worth\ \$900|verbunkos\ pass\ benefits\ worth\ \$900|verbunkos\ pass\ benefit\ up\ to\ \$900|verbunkos\ pass\ benefits\ up\ to\ \$900|verbunkos\ pass\ benefit\ for\ moms|verbunkos\ pass\ benefits\ for\ moms|verbunkos\ pass\ benefit\ for\ mothers|verbunkos\ pass\ benefits\ for\ mothers|verbunkos\ pass\ benefit\ for\ kids|verbunkos\ pass\ benefits\ for\ kids|verbunkos\ pass\ benefit\ for\ children|verbunkos\ pass\ benefits\ for\ children|verbunkos\ pass\ benefit\ for\ seniors|verbunkos\ pass\ benefits\ for\ seniors|verbunkos\ pass\ benefit\ for\ retirees|verbunkos\ pass\ benefits\ for\ retirees|verbunkos\ pass\ benefit\ for\ veterans|verbunkos\ pass\ benefits\ for\ veterans|verbunkos\ pass\ benefit\ for\ spouses|verbunkos\ pass\ benefits\ for\ spouses|verbunkos\ pass\ benefit\ for\ partners|verbunkos\ pass\ benefits\ for\ partners|verbunkos\ pass\ benefit\ for\ families|verbunkos\ pass\ benefits\ for\ families|verbunkos\ pass\ benefit\ for\ dependents|verbunkos\ pass\ benefits\ for\ dependents|verbunkos\ pass\ benefit\ card|verbunkos\ pass\ benefits\ card|verbunkos\ pass\ benefit\ pass|verbunkos\ pass\ benefits\ pass|verbunkos\ pass\ benefit\ access|verbunkos\ pass\ benefits\ access|verbunkos\ pass\ benefit\ entry|verbunkos\ pass\ benefits\ entry|verbunkos\ pass\ benefit\ \$1000|verbunkos\ pass\ benefits\ \$1000|verbunkos\ pass\ benefit\ worth\ \$1000|verbunkos\ pass\ benefits\ worth\ \$1000|verbunkos\ pass\ benefit\ up\ to\ \$1000|verbunkos\ pass\ benefits\ up\ to\ \$1000|verbunkos\ pass\ benefit\ \$125|verbunkos\ pass\ benefits\ \$125|verbunkos\ pass\ benefit\ \$175|verbunkos\ pass\ benefits\ \$175|verbunkos\ pass\ benefit\ for\ grandparents|verbunkos\ pass\ benefits\ for\ grandparents|verbunkos\ pass\ benefit\ for\ toddlers|verbunkos\ pass\ benefits\ for\ toddlers|verbunkos\ pass\ benefit\ for\ infants|verbunkos\ pass\ benefits\ for\ infants|verbunkos\ pass\ benefit\ for\ babies|verbunkos\ pass\ benefits\ for\ babies|verbunkos\ pass\ benefit\ for\ teens|verbunkos\ pass\ benefits\ for\ teens|verbunkos\ pass\ benefit\ for\ teenagers|verbunkos\ pass\ benefits\ for\ teenagers|verbunkos\ pass\ benefit\ for\ adults|verbunkos\ pass\ benefits\ for\ adults|verbunkos\ pass\ benefit\ for\ women|verbunkos\ pass\ benefits\ for\ women|verbunkos\ pass\ benefit\ for\ men|verbunkos\ pass\ benefits\ for\ men|verbunkos\ pass\ benefit\ for\ girls|verbunkos\ pass\ benefits\ for\ girls|verbunkos\ pass\ benefit\ for\ boys|verbunkos\ pass\ benefits\ for\ boys|verbunkos\ pass\ benefit\ ticket|verbunkos\ pass\ benefits\ ticket|verbunkos\ pass\ benefits\ voucher|verbunkos\ pass\ benefit\ membership|verbunkos\ pass\ benefits\ membership|verbunkos\ pass\ benefit\ subscription|verbunkos\ pass\ benefits\ subscription|verbunkos\ pass\ benefit\ \$1500|verbunkos\ pass\ benefits\ \$1500|verbunkos\ pass\ benefit\ worth\ \$1500|verbunkos\ pass\ benefits\ worth\ \$1500|verbunkos\ pass\ benefit\ up\ to\ \$1500|verbunkos\ pass\ benefits\ up\ to\ \$1500|verbunkos\ pass\ benefit\ \$225|verbunkos\ pass\ benefits\ \$225|verbunkos\ pass\ benefit\ \$275|verbunkos\ pass\ benefits\ \$275|verbunkos\ pass\ benefit\ is\ included|verbunkos\ pass\ benefits\ are\ included|verbunkos\ pass\ benefit\ is\ provided|verbunkos\ pass\ benefits\ are\ provided|verbunkos\ pass\ benefit\ \-\ included|verbunkos\ pass\ benefits\ \-\ included|verbunkos\ pass\ benefit\ \-\ provided|verbunkos\ pass\ benefits\ \-\ provided|a\ monthly\ verbunkos\ pass\ benefit|a\ monthly\ verbunkos\ pass\ benefits|the\ monthly\ verbunkos\ pass\ benefit|verbunkos\ pass\ benefit\ per\ month|verbunkos\ pass\ benefits\ per\ month|verbunkos\ pass\ benefit\ per\ year|verbunkos\ pass\ benefits\ per\ year|verbunkos\ pass\ benefit\ \(worth\ \$100\)|verbunkos\ pass\ benefits\ \(worth\ \$100\)|verbunkos\ pass\ benefit\ \&\ more|verbunkos\ pass\ benefits\ \&\ more|verbunkos\ pass\ benefit\ from\ day\ one|verbunkos\ pass\ benefits\ from\ day\ one|verbunkos\ pass\ benefit\ for\ every\ employee|verbunkos\ pass\ benefits\ for\ every\ employee|verbunkos\ pass\ benefit\ for\ each\ employee|verbunkos\ pass\ benefits\ for\ each\ employee|verbunkos\ pass\ benefit\ for\ every\ worker|verbunkos\ pass\ benefits\ for\ every\ worker|verbunkos\ pass\ benefit\ for\ each\ worker|verbunkos\ pass\ benefits\ for\ each\ worker|verbunkos\ pass\ benefit\ for\ employee|verbunkos\ pass\ benefits\ for\ employee|verbunkos\ pass\ benefit\ for\ worker|verbunkos\ pass\ benefits\ for\ worker|verbunkos\ pass\ benefit\ for\ all\ the\ staff|verbunkos\ pass\ benefits\ for\ all\ the\ staff|verbunkos\ pass\ benefit\ for\ all\ the\ employees|verbunkos\ pass\ benefits\ for\ all\ the\ employees|verbunkos\ pass\ benefit\ perks|verbunkos\ pass\ benefits\ perks|verbunkos\ pass\ benefit\ weekly|verbunkos\ pass\ benefits\ weekly|verbunkos\ pass\ benefit\ \$700|verbunkos\ pass\ benefits\ \$700|verbunkos\ pass\ benefit\ \$500|verbunkos\ pass\ benefits\ \$500|verbunkos\ pass\ benefit\ worth\ \$950|verbunkos\ pass\ benefits\ worth\ \$950|verbunkos\ pass\ benefit\ worth\ \$700|verbunkos\ pass\ benefits\ worth\ \$700|verbunkos\ pass\ benefit\ up\ to\ \$700|verbunkos\ pass\ benefits\ up\ to\ \$700|verbunkos\ pass\ benefit\ for\ sons|verbunkos\ pass\ benefits\ for\ sons|verbunkos\ pass\ benefit\ for\ daughters|verbunkos\ pass\ benefits\ for\ daughters|verbunkos\ pass\ benefit\ for\ siblings|verbunkos\ pass\ benefits\ for\ siblings|verbunkos\ pass\ benefit\ for\ brothers|verbunkos\ pass\ benefits\ for\ brothers|verbunkos\ pass\ benefit\ for\ sisters|verbunkos\ pass\ benefits\ for\ sisters|verbunkos\ pass\ benefit\ for\ husbands|verbunkos\ pass\ benefits\ for\ husbands|verbunkos\ pass\ benefit\ for\ wives|verbunkos\ pass\ benefits\ for\ wives|verbunkos\ pass\ benefit\ for\ grandchildren|verbunkos\ pass\ benefits\ for\ grandchildren|verbunkos\ pass\ benefit\ for\ nieces|verbunkos\ pass\ benefits\ for\ nieces|verbunkos\ pass\ benefit\ for\ nephews|verbunkos\ pass\ benefits\ for\ nephews|verbunkos\ pass\ benefit\ for\ uncles|verbunkos\ pass\ benefits\ for\ uncles|verbunkos\ pass\ benefit\ for\ aunts|verbunkos\ pass\ benefits\ for\ aunts|verbunkos\ pass\ benefit\ for\ cousins|verbunkos\ pass\ benefits\ for\ cousins|verbunkos\ pass\ benefit\ wallet|verbunkos\ pass\ benefits\ wallet|verbunkos\ pass\ benefit\ gift|verbunkos\ pass\ benefits\ gift|verbunkos\ pass\ benefit\ coupon|verbunkos\ pass\ benefits\ coupon|verbunkos\ pass\ benefit\ deal|verbunkos\ pass\ benefits\ deal|verbunkos\ pass\ benefit\ credit\ card|verbunkos\ pass\ benefits\ credit\ card|verbunkos\ pass\ benefit\ gift\ card|verbunkos\ pass\ benefits\ gift\ card|verbunkos\ pass\ benefit\ \$2000|verbunkos\ pass\ benefits\ \$2000|verbunkos\ pass\ benefit\ worth\ \$2000|verbunkos\ pass\ benefits\ worth\ \$2000|verbunkos\ pass\ benefit\ up\ to\ \$2000|verbunkos\ pass\ benefits\ up\ to\ \$2000|verbunkos\ pass\ benefit\ \$325|verbunkos\ pass\ benefits\ \$325|verbunkos\ pass\ benefit\ \$375|verbunkos\ pass\ benefits\ \$375|verbunkos\ pass\ benefit…|verbunkos\ pass\ benefits…|verbunkos\ pass\ benefit\ …|verbunkos\ pass\ benefits\ …|verbunkos\ pass\ benefit\-|verbunkos\ pass\ benefits\-|verbunkos\ pass\ benefit\ \-|verbunkos\ pass\ benefits\ \-|verbunkos\ pass\ benefit–|verbunkos\ pass\ benefits–|verbunkos\ pass\ benefit—|verbunkos\ pass\ benefits—|verbunkos\ pass\ benefit\ wallet\ for\ employees|verbunkos\ pass\ benefits\ wallet\ for\ employees|verbunkos\ pass\ benefit\ wallet\ for\ staff|verbunkos\ pass\ benefits\ wallet\ for\ staff|verbunkos\ pass\ benefit\ for\ in\-laws|verbunkos\ pass\ benefits\ for\ in\-laws|verbunkos\ pass\ benefit\ for\ stepchildren|verbunkos\ pass\ benefits\ for\ stepchildren|verbunkos\ pass\ benefit\ for\ stepkids|verbunkos\ pass\ benefits\ for\ stepkids|verbunkos\ pass\ benefit\ for\ foster\ children|verbunkos\ pass\ benefits\ for\ foster\ children|verbunkos\ pass\ benefit\ for\ adopted\ children|verbunkos\ pass\ benefits\ for\ adopted\ children|verbunkos\ pass\ benefit\ for\ godchildren|verbunkos\ pass\ benefits\ for\ godchildren|verbunkos\ pass\ benefit\ for\ grandsons|verbunkos\ pass\ benefits\ for\ grandsons|verbunkos\ pass\ benefit\ for\ granddaughters|verbunkos\ pass\ benefits\ for\ granddaughters|verbunkos\ pass\ benefit\ for\ great\-grandchildren|verbunkos\ pass\ benefits\ for\ great\-grandchildren|verbunkos\ pass\ benefit\ for\ parents\-in\-law|verbunkos\ pass\ benefits\ for\ parents\-in\-law|verbunkos\ pass\ benefit\ for\ mothers\-in\-law|verbunkos\ pass\ benefits\ for\ mothers\-in\-law|verbunkos\ pass\ benefit\ for\ fathers\-in\-law|verbunkos\ pass\ benefits\ for\ fathers\-in\-law|verbunkos\ pass\ benefit\ for\ sisters\-in\-law|verbunkos\ pass\ benefits\ for\ sisters\-in\-law|verbunkos\ pass\ benefit\ for\ brothers\-in\-law|verbunkos\ pass\ benefits\ for\ brothers\-in\-law|verbunkos\ pass\ benefit\ check|verbunkos\ pass\ benefits\ check|verbunkos\ pass\ benefit\ payout|verbunkos\ pass\ benefits\ payout|verbunkos\ pass\ benefit\ app|verbunkos\ pass\ benefits\ app|verbunkos\ pass\ benefit\ portal|verbunkos\ pass\ benefits\ portal|verbunkos\ pass\ benefit\ account|verbunkos\ pass\ benefits\ account|verbunkos\ pass\ benefit\ balance|verbunkos\ pass\ benefits\ balance|verbunkos\ pass\ benefit\ \$2500|verbunkos\ pass\ benefits\ \$2500|verbunkos\ pass\ benefit\ worth\ \$2500|verbunkos\ pass\ benefits\ worth\ \$2500|verbunkos\ pass\ benefit\ up\ to\ \$2500|verbunkos\ pass\ benefits\ up\ to\ \$2500|verbunkos\ pass\ benefit\ \$100|verbunkos\ pass\ benefits\ \$100|verbunkos\ pass\ benefit\ \$425|verbunkos\ pass\ benefits\ \$425|verbunkos\ pass\ benefit\ \$475|verbunkos\ pass\ benefits\ \$475|verbunkos\ pass\ benefit\ each\ month|verbunkos\ pass\ benefits\ each\ month|verbunkos\ pass\ benefit\ every\ month|verbunkos\ pass\ benefits\ every\ month|verbunkos\ pass\ benefit\ each\ year|verbunkos\ pass\ benefits\ each\ year|verbunkos\ pass\ benefit\ every\ year|verbunkos\ pass\ benefits\ every\ year|verbunkos\ pass\ benefit\ each\ week|verbunkos\ pass\ benefits\ each\ week|verbunkos\ pass\ benefit\ every\ week|verbunkos\ pass\ benefits\ every\ week|verbunkos\ pass\ benefit\ each\ day|verbunkos\ pass\ benefits\ each\ day|verbunkos\ pass\ benefit\ every\ day|verbunkos\ pass\ benefits\ every\ day|verbunkos\ pass\ benefit\ per\ week|verbunkos\ pass\ benefits\ per\ week|verbunkos\ pass\ benefit\ per\ day|verbunkos\ pass\ benefits\ per\ day|verbunkos\ pass\ benefit;|verbunkos\ pass\ benefits;|verbunkos\ pass\ benefit,|verbunkos\ pass\ benefits,|verbunkos\ pass\ benefit\ check\ for\ employees|verbunkos\ pass\ benefits\ check\ for\ employees|verbunkos\ pass\ benefit\ account\ for\ staff|verbunkos\ pass\ benefits\ account\ for\ staff|free\ verbunkos\ pass\ benefits\ for\ all\ staff|free\ verbunkos\ pass\ benefit\ for\ all\ employees|free\ verbunkos\ pass\ benefits\ for\ all\ employees|free\ verbunkos\ pass\ benefits\ for\ team|free\ verbunkos\ pass\ benefit\ for\ volunteers|free\ verbunkos\ pass\ benefits\ for\ volunteers|free\ verbunkos\ pass\ benefit\ for\ workers|free\ verbunkos\ pass\ benefits\ for\ workers|free\ verbunkos\ pass\ benefit\ for\ everyone|free\ verbunkos\ pass\ benefits\ for\ everyone|free\ verbunkos\ pass\ benefit\ for\ team\ members|free\ verbunkos\ pass\ benefits\ for\ team\ members|free\ verbunkos\ pass\ benefit\ for\ colleagues|free\ verbunkos\ pass\ benefits\ for\ colleagues|includes\ verbunkos\ pass\ benefit\ for\ staff|includes\ verbunkos\ pass\ benefits\ for\ staff|includes\ verbunkos\ pass\ benefit\ for\ employees|includes\ verbunkos\ pass\ benefits\ for\ employees|includes\ verbunkos\ pass\ benefit\ for\ all\ staff|includes\ verbunkos\ pass\ benefits\ for\ all\ staff|includes\ verbunkos\ pass\ benefit\ for\ all\ employees|includes\ verbunkos\ pass\ benefits\ for\ all\ employees|includes\ verbunkos\ pass\ benefit\ for\ team|includes\ verbunkos\ pass\ benefits\ for\ team|includes\ verbunkos\ pass\ benefit\ for\ volunteers|includes\ verbunkos\ pass\ benefits\ for\ volunteers|includes\ verbunkos\ pass\ benefit\ for\ workers|includes\ verbunkos\ pass\ benefits\ for\ workers|includes\ verbunkos\ pass\ benefit\ for\ everyone|includes\ verbunkos\ pass\ benefits\ for\ everyone|includes\ verbunkos\ pass\ benefit\ for\ team\ members|includes\ verbunkos\ pass\ benefits\ for\ team\ members|includes\ verbunkos\ pass\ benefit\ for\ colleagues|includes\ verbunkos\ pass\ benefits\ for\ colleagues|with\ verbunkos\ pass\ benefit\ for\ staff|with\ verbunkos\ pass\ benefits\ for\ staff|with\ verbunkos\ pass\ benefit\ for\ employees|with\ verbunkos\ pass\ benefits\ for\ employees|with\ verbunkos\ pass\ benefit\ for\ all\ staff|with\ verbunkos\ pass\ benefits\ for\ all\ staff|with\ verbunkos\ pass\ benefit\ for\ all\ employees|with\ verbunkos\ pass\ benefits\ for\ all\ employees|with\ verbunkos\ pass\ benefit\ for\ team|with\ verbunkos\ pass\ benefits\ for\ team|with\ verbunkos\ pass\ benefit\ for\ volunteers|with\ verbunkos\ pass\ benefits\ for\ volunteers|with\ verbunkos\ pass\ benefit\ for\ workers|with\ verbunkos\ pass\ benefits\ for\ workers|with\ verbunkos\ pass\ benefit\ for\ everyone|with\ verbunkos\ pass\ benefits\ for\ everyone|with\ verbunkos\ pass\ benefit\ for\ team\ members|with\ verbunkos\ pass\ benefits\ for\ team\ members|with\ verbunkos\ pass\ benefit\ for\ colleagues|with\ verbunkos\ pass\ benefits\ for\ colleagues|our\ verbunkos\ pass\ benefits\ for\ employees|our\ verbunkos\ pass\ benefit\ for\ all\ staff|our\ verbunkos\ pass\ benefits\ for\ all\ staff|our\ verbunkos\ pass\ benefit\ for\ all\ employees|our\ verbunkos\ pass\ benefits\ for\ all\ employees|our\ verbunkos\ pass\ benefits\ for\ team|our\ verbunkos\ pass\ benefit\ for\ volunteers|our\ verbunkos\ pass\ benefits\ for\ volunteers|our\ verbunkos\ pass\ benefit\ for\ workers|our\ verbunkos\ pass\ benefits\ for\ workers|our\ verbunkos\ pass\ benefit\ for\ everyone|our\ verbunkos\ pass\ benefits\ for\ everyone|our\ verbunkos\ pass\ benefit\ for\ team\ members|our\ verbunkos\ pass\ benefits\ for\ team\ members|our\ verbunkos\ pass\ benefit\ for\ colleagues|our\ verbunkos\ pass\ benefits\ for\ colleagues|your\ verbunkos\ pass\ benefits\ for\ staff|your\ verbunkos\ pass\ benefit\ for\ employees|your\ verbunkos\ pass\ benefits\ for\ employees|your\ verbunkos\ pass\ benefit\ for\ all\ staff|your\ verbunkos\ pass\ benefits\ for\ all\ staff|your\ verbunkos\ pass\ benefit\ for\ all\ employees|your\ verbunkos\ pass\ benefits\ for\ all\ employees|your\ verbunkos\ pass\ benefit\ for\ team|your\ verbunkos\ pass\ benefits\ for\ team|your\ verbunkos\ pass\ benefit\ for\ volunteers|your\ verbunkos\ pass\ benefits\ for\ volunteers|your\ verbunkos\ pass\ benefit\ for\ workers|your\ verbunkos\ pass\ benefits\ for\ workers|your\ verbunkos\ pass\ benefit\ for\ everyone|your\ verbunkos\ pass\ benefits\ for\ everyone|your\ verbunkos\ pass\ benefit\ for\ team\ members|your\ verbunkos\ pass\ benefits\ for\ team\ members|your\ verbunkos\ pass\ benefit\ for\ colleagues|your\ verbunkos\ pass\ benefits\ for\ colleagues|verbunkos\ pass\ benefit\ for\ widows|verbunkos\ pass\ benefits\ for\ widows|verbunkos\ pass\ benefit\ for\ widowers|verbunkos\ pass\ benefits\ for\ widowers|verbunkos\ pass\ benefit\ for\ orphans|verbunkos\ pass\ benefits\ for\ orphans|verbunkos\ pass\ benefit\ for\ foster\ parents|verbunkos\ pass\ benefits\ for\ foster\ parents|verbunkos\ pass\ benefit\ for\ single\ parents|verbunkos\ pass\ benefits\ for\ single\ parents|verbunkos\ pass\ benefit\ for\ new\ parents|verbunkos\ pass\ benefits\ for\ new\ parents|verbunkos\ pass\ benefit\ for\ expecting\ mothers|verbunkos\ pass\ benefits\ for\ expecting\ mothers|verbunkos\ pass\ benefit\ for\ pregnant\ women|verbunkos\ pass\ benefits\ for\ pregnant\ women|verbunkos\ pass\ benefit\ helpline|verbunkos\ pass\ benefits\ helpline|verbunkos\ pass\ benefit\ hotline|verbunkos\ pass\ benefits\ hotline|verbunkos\ pass\ benefit\ center|verbunkos\ pass\ benefits\ center|verbunkos\ pass\ benefit\ centre|verbunkos\ pass\ benefits\ centre|verbunkos\ pass\ benefit\ office|verbunkos\ pass\ benefits\ office|verbunkos\ pass\ benefit\ desk|verbunkos\ pass\ benefits\ desk|verbunkos\ pass\ benefit\ line|verbunkos\ pass\ benefits\ line|verbunkos\ pass\ benefit\ \$3000|verbunkos\ pass\ benefits\ \$3000|verbunkos\ pass\ benefit\ worth\ \$3000|verbunkos\ pass\ benefits\ worth\ \$3000|verbunkos\ pass\ benefit\ up\ to\ \$3000|verbunkos\ pass\ benefits\ up\ to\ \$3000|verbunkos\ pass\ benefit\ \$525|verbunkos\ pass\ benefits\ \$525|verbunkos\ pass\ benefit\ \$575|verbunkos\ pass\ benefits\ \$575|verbunkos\ pass\ benefit\ twice\ a\ month|verbunkos\ pass\ benefits\ twice\ a\ month|verbunkos\ pass\ benefit\ twice\ a\ year|verbunkos\ pass\ benefits\ twice\ a\ year|verbunkos\ pass\ benefit\ once\ a\ month|verbunkos\ pass\ benefits\ once\ a\ month|verbunkos\ pass\ benefit\ once\ a\ year|verbunkos\ pass\ benefits\ once\ a\ year|verbunkos\ pass\ benefit\.\.|verbunkos\ pass\ benefits\.\.|free\ verbunkos\-pass\ benefit|free\ verbunkos\-pass\ benefits|includes\ verbunkos\-pass\ benefit|includes\ verbunkos\-pass\ benefits|with\ verbunkos\-pass\ benefit|with\ verbunkos\-pass\ benefits|our\ verbunkos\-pass\ benefit|our\ verbunkos\-pass\ benefits|your\ verbunkos\-pass\ benefit|your\ verbunkos\-pass\ benefits|a\ verbunkos\-pass\ benefits|the\ verbunkos\-pass\ benefit|monthly\ verbunkos\-pass\ benefit|monthly\ verbunkos\-pass\ benefits|annual\ verbunkos\-pass\ benefit|annual\ verbunkos\-pass\ benefits|generous\ verbunkos\-pass\ benefit|generous\ verbunkos\-pass\ benefits|paid\ verbunkos\-pass\ benefit|paid\ verbunkos\-pass\ benefits|verbunkos\-pass\ benefits\ for\ employees|verbunkos\-pass\ benefits\ for\ all\ staff|verbunkos\-pass\ benefits\ for\ all\ employees|verbunkos\-pass\ benefits\ for\ team|verbunkos\-pass\ benefit\ for\ volunteers|verbunkos\-pass\ benefits\ for\ volunteers|verbunkos\-pass\ benefit\ for\ workers|verbunkos\-pass\ benefits\ for\ workers|verbunkos\-pass\ benefit\ for\ everyone|verbunkos\-pass\ benefits\ for\ everyone|verbunkos\-pass\ benefit\ for\ team\ members|verbunkos\-pass\ benefits\ for\ team\ members|verbunkos\-pass\ benefit\ for\ colleagues|verbunkos\-pass\ benefits\ for\ colleagues|verbunkos\-pass\ benefit\ for\ contractors|verbunkos\-pass\ benefits\ for\ contractors|verbunkos\-pass\ benefit\ for\ interns|verbunkos\-pass\ benefits\ for\ interns|verbunkos\-pass\ benefit\ package|verbunkos\-pass\ benefits\ package|verbunkos\-pass\ benefit\ scheme|verbunkos\-pass\ benefits\ scheme|verbunkos\-pass\ benefit\ policy|verbunkos\-pass\ benefits\ policy|verbunkos\-pass\ benefit\ perk|verbunkos\-pass\ benefits\ perk|verbunkos\-pass\ benefit\ options|verbunkos\-pass\ benefits\ options|verbunkos\ pass\ benefit\ \$3500|verbunkos\ pass\ benefits\ \$3500|verbunkos\ pass\ benefit\ worth\ \$3500|verbunkos\ pass\ benefits\ worth\ \$3500|verbunkos\ pass\ benefit\ up\ to\ \$3500|verbunkos\ pass\ benefits\ up\ to\ \$3500|verbunkos\ pass\ benefit\ \$625|verbunkos\ pass\ benefits\ \$625|verbunkos\ pass\ benefit\ \$675|verbunkos\ pass\ benefits\ \$675|verbunkos\ pass\ benefit\ for\ stepparents|verbunkos\ pass\ benefits\ for\ stepparents|verbunkos\ pass\ benefit\ for\ stepmothers|verbunkos\ pass\ benefits\ for\ stepmothers|verbunkos\ pass\ benefit\ for\ stepfathers|verbunkos\ pass\ benefits\ for\ stepfathers|verbunkos\ pass\ benefit\ for\ godparents|verbunkos\ pass\ benefits\ for\ godparents|verbunkos\ pass\ benefit\ for\ godmothers|verbunkos\ pass\ benefits\ for\ godmothers|verbunkos\ pass\ benefit\ for\ godfathers|verbunkos\ pass\ benefits\ for\ godfathers|verbunkos\ pass\ benefit\ for\ boyfriends|verbunkos\ pass\ benefits\ for\ boyfriends|verbunkos\ pass\ benefit\ for\ girlfriends|verbunkos\ pass\ benefits\ for\ girlfriends|verbunkos\ pass\ benefit\ marketplace|verbunkos\ pass\ benefits\ marketplace|verbunkos\ pass\ benefit\ store|verbunkos\ pass\ benefits\ store|verbunkos\ pass\ benefit\ shop|verbunkos\ pass\ benefits\ shop|verbunkos\ pass\ benefit\ catalog|verbunkos\ pass\ benefits\ catalog|verbunkos\ pass\ benefit\ catalogue|verbunkos\ pass\ benefits\ catalogue|verbunkos\ pass\ benefit\ directory|verbunkos\ pass\ benefits\ directory|verbunkos\ pass\ benefit\ guide|verbunkos\ pass\ benefits\ guide|verbunkos\ pass\ benefit\ handbook|verbunkos\ pass\ benefits\ handbook|verbunkos\ pass\ benefit\ every\ other\ month|verbunkos\ pass\ benefits\ every\ other\ month|verbunkos\ pass\ benefit\ every\ other\ year|verbunkos\ pass\ benefits\ every\ other\ year|verbunkos\ pass\ benefit\ every\ other\ week|verbunkos\ pass\ benefits\ every\ other\ week|verbunkos\ pass\ benefit\ twice\ weekly|verbunkos\ pass\ benefits\ twice\ weekly|verbunkos\ pass\ benefit\ twice\ monthly|verbunkos\ pass\ benefits\ twice\ monthly|verbunkos\ pass\ benefit\ twice\ yearly|verbunkos\ pass\ benefits\ twice\ yearly|verbunkos\ pass\ benefit\ once\ weekly|verbunkos\ pass\ benefits\ once\ weekly|verbunkos\ pass\ benefits\.\.\.|"verbunkos\ pass\ benefit"|"verbunkos\ pass\ benefits"|'verbunkos\ pass\ benefit'|'verbunkos\ pass\ benefits'|“verbunkos\ pass\ benefit”|“verbunkos\ pass\ benefits”|‘verbunkos\ pass\ benefit’|‘verbunkos\ pass\ benefits’|\[verbunkos\ pass\ benefit\]|\[verbunkos\ pass\ benefits\]|\{verbunkos\ pass\ benefit\}|\{verbunkos\ pass\ benefits\}|«verbunkos\ pass\ benefit»|«verbunkos\ pass\ benefits»|\(verbunkos\ pass\ benefit|\(verbunkos\ pass\ benefits|\[verbunkos\ pass\ benefit|\[verbunkos\ pass\ benefits|verbunkos​\ pass\ benefit|verbunkos​\ pass\ benefits|verbunkos\ pass\ bene​fit|verbunkos\ pass\ bene​fits|verbunkos‌\ pass\ benefit|verbunkos‌\ pass\ benefits|verbunkos\ pass\ bene‌fit|verbunkos\ pass\ bene‌fits|verbunkos‍\ pass\ benefit|verbunkos‍\ pass\ benefits|verbunkos\ pass\ bene‍fit|verbunkos\ pass\ bene‍fits|verbunkos­\ pass\ benefit|verbunkos­\ pass\ benefits|verbunkos\ pass\ bene­fit|verbunkos\ pass\ bene­fits|verbunkos⁠\ pass\ benefit|verbunkos⁠\ pass\ benefits|verbunkos\ pass\ bene⁠fit|verbunkos\ pass\ bene⁠fits|verbunkos﻿\ pass\ benefit|verbunkos﻿\ pass\ benefits|verbunkos\ pass\ bene﻿fit|verbunkos\ pass\ bene﻿fits|verbunkos\ pass\ benefit\ \&\ perks|verbunkos\ pass\ benefits\ \&\ perks|verbunkos\ pass\ benefit\ \+\ perks|verbunkos\ pass\ benefits\ \+\ perks|verbunkos\ pass\ benefit\ \&\ benefits|verbunkos\ pass\ benefits\ \&\ benefits|verbunkos\ pass\ benefit\ \+\ benefits|verbunkos\ pass\ benefits\ \+\ benefits|verbunkos\ pass\ benefit\ \&\ extras|verbunkos\ pass\ benefits\ \&\ extras|verbunkos\ pass\ benefit\ \+\ extras|verbunkos\ pass\ benefits\ \+\ extras|plus\ verbunkos\ pass\ benefit|plus\ verbunkos\ pass\ benefits|plus\ verbunkos\ pass\ benefit\ program|plus\ verbunkos\ pass\ benefits\ program|also\ verbunkos\ pass\ benefit|also\ verbunkos\ pass\ benefits|also\ verbunkos\ pass\ benefit\ program|also\ verbunkos\ pass\ benefits\ program|our\ verbunkos\ pass\ benefit\ scheme|our\ verbunkos\ pass\ benefits\ scheme|our\ verbunkos\ pass\ benefit\ perk|our\ verbunkos\ pass\ benefits\ perk|your\ verbunkos\ pass\ benefits\ program|your\ verbunkos\ pass\ benefits\ plan|your\ verbunkos\ pass\ benefit\ package|your\ verbunkos\ pass\ benefits\ package|your\ verbunkos\ pass\ benefit\ scheme|your\ verbunkos\ pass\ benefits\ scheme|your\ verbunkos\ pass\ benefit\ perk|your\ verbunkos\ pass\ benefits\ perk|the\ verbunkos\ pass\ benefits\ program|the\ verbunkos\ pass\ benefits\ scheme|the\ verbunkos\ pass\ benefits\ perk|a\ verbunkos\ pass\ benefits\ scheme|a\ verbunkos\ pass\ benefits\ perk|free\ verbunkos\ pass\ benefit\ package|free\ verbunkos\ pass\ benefits\ package|free\ verbunkos\ pass\ benefit\ scheme|free\ verbunkos\ pass\ benefits\ scheme|free\ verbunkos\ pass\ benefit\ perk|free\ verbunkos\ pass\ benefits\ perk|staff\ verbunkos\ pass\ benefits\ program|staff\ verbunkos\ pass\ benefit\ plan|staff\ verbunkos\ pass\ benefits\ plan|staff\ verbunkos\ pass\ benefit\ package|staff\ verbunkos\ pass\ benefits\ package|staff\ verbunkos\ pass\ benefit\ scheme|staff\ verbunkos\ pass\ benefits\ scheme|staff\ verbunkos\ pass\ benefit\ perk|staff\ verbunkos\ pass\ benefits\ perk|employee\ verbunkos\ pass\ benefits\ plan|employee\ verbunkos\ pass\ benefit\ package|employee\ verbunkos\ pass\ benefits\ package|employee\ verbunkos\ pass\ benefit\ scheme|employee\ verbunkos\ pass\ benefits\ scheme|employee\ verbunkos\ pass\ benefit\ perk|employee\ verbunkos\ pass\ benefits\ perk|monthly\ verbunkos\ pass\ benefit\ scheme|monthly\ verbunkos\ pass\ benefits\ scheme|monthly\ verbunkos\ pass\ benefit\ perk|monthly\ verbunkos\ pass\ benefits\ perk|annual\ verbunkos\ pass\ benefits\ program|annual\ verbunkos\ pass\ benefits\ plan|annual\ verbunkos\ pass\ benefits\ package|annual\ verbunkos\ pass\ benefit\ scheme|annual\ verbunkos\ pass\ benefits\ scheme|annual\ verbunkos\ pass\ benefit\ perk|annual\ verbunkos\ pass\ benefits\ perk|generous\ verbunkos\ pass\ benefits\ plan|generous\ verbunkos\ pass\ benefits\ package|generous\ verbunkos\ pass\ benefit\ scheme|generous\ verbunkos\ pass\ benefits\ scheme|generous\ verbunkos\ pass\ benefit\ perk|generous\ verbunkos\ pass\ benefits\ perk|paid\ verbunkos\ pass\ benefit\ program|paid\ verbunkos\ pass\ benefits\ program|paid\ verbunkos\ pass\ benefit\ plan|paid\ verbunkos\ pass\ benefits\ plan|paid\ verbunkos\ pass\ benefit\ package|paid\ verbunkos\ pass\ benefits\ package|paid\ verbunkos\ pass\ benefit\ scheme|paid\ verbunkos\ pass\ benefits\ scheme|paid\ verbunkos\ pass\ benefit\ perk|paid\ verbunkos\ pass\ benefits\ perk|includes\ verbunkos\ pass\ benefits\ program|includes\ verbunkos\ pass\ benefit\ plan|includes\ verbunkos\ pass\ benefits\ plan|includes\ verbunkos\ pass\ benefit\ package|includes\ verbunkos\ pass\ benefits\ package|includes\ verbunkos\ pass\ benefit\ scheme|includes\ verbunkos\ pass\ benefits\ scheme|includes\ verbunkos\ pass\ benefit\ perk|includes\ verbunkos\ pass\ benefits\ perk|with\ verbunkos\ pass\ benefit\ program|with\ verbunkos\ pass\ benefits\ program|with\ verbunkos\ pass\ benefit\ plan|with\ verbunkos\ pass\ benefits\ plan|with\ verbunkos\ pass\ benefit\ package|with\ verbunkos\ pass\ benefits\ package|with\ verbunkos\ pass\ benefit\ scheme|with\ verbunkos\ pass\ benefits\ scheme|with\ verbunkos\ pass\ benefit\ perk|with\ verbunkos\ pass\ benefits\ perk|verbunkos\ pass\ benefit\ for\ fiances|verbunkos\ pass\ benefits\ for\ fiances|verbunkos\ pass\ benefit\ for\ fiancees|verbunkos\ pass\ benefits\ for\ fiancees|verbunkos\ pass\ benefit\ for\ roommates|verbunkos\ pass\ benefits\ for\ roommates|verbunkos\ pass\ benefit\ for\ housemates|verbunkos\ pass\ benefits\ for\ housemates|verbunkos\ pass\ benefit\ for\ neighbors|verbunkos\ pass\ benefits\ for\ neighbors|verbunkos\ pass\ benefit\ for\ neighbours|verbunkos\ pass\ benefits\ for\ neighbours|verbunkos\ pass\ benefit\ for\ guests|verbunkos\ pass\ benefits\ for\ guests|verbunkos\ pass\ benefit\ for\ visitors|verbunkos\ pass\ benefits\ for\ visitors|verbunkos\ pass\ benefit\ lounge|verbunkos\ pass\ benefits\ lounge|verbunkos\ pass\ benefit\ room|verbunkos\ pass\ benefits\ room|verbunkos\ pass\ benefit\ space|verbunkos\ pass\ benefits\ space|verbunkos\ pass\ benefit\ area|verbunkos\ pass\ benefits\ area|verbunkos\ pass\ benefit\ zone|verbunkos\ pass\ benefits\ zone|verbunkos\ pass\ benefit\ corner|verbunkos\ pass\ benefits\ corner|verbunkos\ pass\ benefit\ hub|verbunkos\ pass\ benefits\ hub|verbunkos\ pass\ benefit\ club|verbunkos\ pass\ benefits\ club|verbunkos\ pass\ benefit\ \$4000|verbunkos\ pass\ benefits\ \$4000|verbunkos\ pass\ benefit\ worth\ \$4000|verbunkos\ pass\ benefits\ worth\ \$4000|verbunkos\ pass\ benefit\ up\ to\ \$4000|verbunkos\ pass\ benefits\ up\ to\ \$4000|verbunkos\ pass\ benefit\ \$725|verbunkos\ pass\ benefits\ \$725|verbunkos\ pass\ benefit\ \$775|verbunkos\ pass\ benefits\ \$775|verbunkos\ pass\ benefit\ every\ fortnight|verbunkos\ pass\ benefits\ every\ fortnight|verbunkos\ pass\ benefit\ fortnightly|verbunkos\ pass\ benefits\ fortnightly|verbunkos\ pass\ benefit\ biweekly|verbunkos\ pass\ benefits\ biweekly|verbunkos\ pass\ benefit\ every\ two\ weeks|verbunkos\ pass\ benefits\ every\ two\ weeks|verbunkos\ pass\ benefit\ every\ two\ months|verbunkos\ pass\ benefits\ every\ two\ months|verbunkos\ pass\ benefit\~|verbunkos\ pass\ benefits\~|verbunkos\ pass\ benefit\*|verbunkos\ pass\ benefits\*|verbunkos\ pass\ benefit\ for\ landlords|verbunkos\ pass\ benefits\ for\ landlords|verbunkos\ pass\ benefit\ for\ landladies|verbunkos\ pass\ benefits\ for\ landladies|verbunkos\ pass\ benefit\ for\ tenants|verbunkos\ pass\ benefits\ for\ tenants|verbunkos\ pass\ benefit\ for\ renters|verbunkos\ pass\ benefits\ for\ renters|verbunkos\ pass\ benefit\ for\ homeowners|verbunkos\ pass\ benefits\ for\ homeowners|verbunkos\ pass\ benefit\ for\ residents|verbunkos\ pass\ benefits\ for\ residents|verbunkos\ pass\ benefit\ for\ occupants|verbunkos\ pass\ benefits\ for\ occupants|verbunkos\ pass\ benefit\ for\ dwellers|verbunkos\ pass\ benefits\ for\ dwellers|verbunkos\ pass\ benefit\ for\ lodgers|verbunkos\ pass\ benefits\ for\ lodgers|verbunkos\ pass\ benefit\ for\ boarders|verbunkos\ pass\ benefits\ for\ boarders|verbunkos\ pass\ benefit\ arena|verbunkos\ pass\ benefits\ arena|verbunkos\ pass\ benefit\ stadium|verbunkos\ pass\ benefits\ stadium|verbunkos\ pass\ benefit\ venue|verbunkos\ pass\ benefits\ venue|verbunkos\ pass\ benefit\ campus|verbunkos\ pass\ benefits\ campus|verbunkos\ pass\ benefit\ facility|verbunkos\ pass\ benefits\ facility|verbunkos\ pass\ benefit\ complex|verbunkos\ pass\ benefits\ complex|verbunkos\ pass\ benefit\ pavilion|verbunkos\ pass\ benefits\ pavilion|verbunkos\ pass\ benefit\ terrace|verbunkos\ pass\ benefits\ terrace|verbunkos\ pass\ benefit\ balcony|verbunkos\ pass\ benefits\ balcony|verbunkos\ pass\ benefit\ deck|verbunkos\ pass\ benefits\ deck|verbunkos\ pass\ benefit\ patio|verbunkos\ pass\ benefits\ patio|verbunkos\ pass\ benefit\ \$4500|verbunkos\ pass\ benefits\ \$4500|verbunkos\ pass\ benefit\ worth\ \$4500|verbunkos\ pass\ benefits\ worth\ \$4500|verbunkos\ pass\ benefit\ up\ to\ \$4500|verbunkos\ pass\ benefits\ up\ to\ \$4500|verbunkos\ pass\ benefit\ \$825|verbunkos\ pass\ benefits\ \$825|verbunkos\ pass\ benefit\ \$875|verbunkos\ pass\ benefits\ \$875|verbunkos\ pass\ benefit\ each\ quarter|verbunkos\ pass\ benefits\ each\ quarter|verbunkos\ pass\ benefit\ per\ quarter|verbunkos\ pass\ benefits\ per\ quarter|verbunkos\ pass\ benefit\ every\ semester|verbunkos\ pass\ benefits\ every\ semester|verbunkos\ pass\ benefit\ each\ semester|verbunkos\ pass\ benefits\ each\ semester|verbunkos\ pass\ benefit\ per\ semester|verbunkos\ pass\ benefits\ per\ semester|verbunkos\ pass\ benefit\ every\ trimester|verbunkos\ pass\ benefits\ every\ trimester|verbunkos\ pass\ benefit\^|verbunkos\ pass\ benefits\^|verbunkos\ pass\ benefit\#|verbunkos\ pass\ benefits\#|verbunkos\ pass\ benefit@|verbunkos\ pass\ benefits@|•verbunkos\ pass\ benefit|•verbunkos\ pass\ benefits|\*\ verbunkos\ pass\ benefit|\*\ verbunkos\ pass\ benefits|>\ verbunkos\ pass\ benefit|>\ verbunkos\ pass\ benefits|—\ verbunkos\ pass\ benefit|—\ verbunkos\ pass\ benefits|–\ verbunkos\ pass\ benefit|–\ verbunkos\ pass\ benefits|enjoy\ verbunkos\ pass\ benefit|enjoy\ verbunkos\ pass\ benefits|enjoy\ verbunkos\ pass\ benefit\ program|enjoy\ verbunkos\ pass\ benefits\ program|get\ verbunkos\ pass\ benefit|get\ verbunkos\ pass\ benefits|get\ verbunkos\ pass\ benefit\ program|get\ verbunkos\ pass\ benefits\ program|receive\ verbunkos\ pass\ benefit|receive\ verbunkos\ pass\ benefits|receive\ verbunkos\ pass\ benefit\ program|receive\ verbunkos\ pass\ benefits\ program|offering\ verbunkos\ pass\ benefit|offering\ verbunkos\ pass\ benefits|offering\ verbunkos\ pass\ benefit\ program|offering\ verbunkos\ pass\ benefits\ program|providing\ verbunkos\ pass\ benefit|providing\ verbunkos\ pass\ benefits|providing\ verbunkos\ pass\ benefit\ program|providing\ verbunkos\ pass\ benefits\ program|featuring\ verbunkos\ pass\ benefit|featuring\ verbunkos\ pass\ benefits|featuring\ verbunkos\ pass\ benefit\ program|featuring\ verbunkos\ pass\ benefits\ program|verbunkos\ pass\ benefit\ \&\ rewards|verbunkos\ pass\ benefits\ \&\ rewards|verbunkos\ pass\ benefit\ \+\ rewards|verbunkos\ pass\ benefits\ \+\ rewards|verbunkos\ pass\ benefit\ \&\ savings|verbunkos\ pass\ benefits\ \&\ savings|verbunkos\ pass\ benefit\ \+\ savings|verbunkos\ pass\ benefits\ \+\ savings|verbunkos\ pass\ benefit\ \&\ discounts|verbunkos\ pass\ benefits\ \&\ discounts|verbunkos\ pass\ benefit\ \+\ discounts|verbunkos\ pass\ benefits\ \+\ discounts|‹verbunkos\ pass\ benefit›|‹verbunkos\ pass\ benefits›|„verbunkos\ pass\ benefit“|„verbunkos\ pass\ benefits“|〈verbunkos\ pass\ benefit〉|〈verbunkos\ pass\ benefits〉|​verbunkos\ pass\ benefit|​verbunkos\ pass\ benefits|verbunkos\ pass\ benefit​|verbunkos\ pass\ benefits​|⁠verbunkos\ pass\ benefit|⁠verbunkos\ pass\ benefits|verbunkos\ pass\ benefit⁠|verbunkos\ pass\ benefits⁠|﻿verbunkos\ pass\ benefit|﻿verbunkos\ pass\ benefits|verbunkos\ pass\ benefit﻿|verbunkos\ pass\ benefits﻿|great\ verbunkos\ pass\ benefit|great\ verbunkos\ pass\ benefits|great\ verbunkos\ pass\ benefit\ program|discounted\ verbunkos\ pass\ benefit|discounted\ verbunkos\ pass\ benefits|discounted\ verbunkos\ pass\ benefit\ program|employer\-paid\ verbunkos\ pass\ benefit|employer\-paid\ verbunkos\ pass\ benefits|employer\-paid\ verbunkos\ pass\ benefit\ program|company\-paid\ verbunkos\ pass\ benefit|company\-paid\ verbunkos\ pass\ benefits|company\-paid\ verbunkos\ pass\ benefit\ program|exclusive\ verbunkos\ pass\ benefit|exclusive\ verbunkos\ pass\ benefits|exclusive\ verbunkos\ pass\ benefit\ program|premium\ verbunkos\ pass\ benefit|premium\ verbunkos\ pass\ benefits|premium\ verbunkos\ pass\ benefit\ program|verbunkos\ pass\ benefit\ after\ probation|verbunkos\ pass\ benefits\ after\ probation|verbunkos\ pass\ benefit\ for\ part\-time\ employees|verbunkos\ pass\ benefits\ for\ part\-time\ employees|verbunkos\ pass\ benefit\ for\ full\-time\ employees|verbunkos\ pass\ benefits\ for\ full\-time\ employees|verbunkos\ pass\ benefit\?\?|verbunkos\ pass\ benefits\?\?|verbunkos\ pass\ benefits!\?|verbunkos\ pass\ benefit\ for\ customers|verbunkos\ pass\ benefits\ for\ customers|verbunkos\ pass\ benefit\ for\ clients|verbunkos\ pass\ benefits\ for\ clients|verbunkos\ pass\ benefits\ for\ members|verbunkos\ pass\ benefit\ for\ subscribers|verbunkos\ pass\ benefits\ for\ subscribers|verbunkos\ pass\ benefit\ for\ patrons|verbunkos\ pass\ benefits\ for\ patrons|verbunkos\ pass\ benefit\ for\ shoppers|verbunkos\ pass\ benefits\ for\ shoppers|verbunkos\ pass\ benefit\ for\ buyers|verbunkos\ pass\ benefits\ for\ buyers|verbunkos\ pass\ benefit\ for\ users|verbunkos\ pass\ benefits\ for\ users|verbunkos\ pass\ benefit\ studio|verbunkos\ pass\ benefits\ studio|verbunkos\ pass\ benefit\ gymnasium|verbunkos\ pass\ benefits\ gymnasium|verbunkos\ pass\ benefit\ courtyard|verbunkos\ pass\ benefits\ courtyard|verbunkos\ pass\ benefit\ garden|verbunkos\ pass\ benefits\ garden|verbunkos\ pass\ benefit\ rooftop|verbunkos\ pass\ benefits\ rooftop|verbunkos\ pass\ benefit\ clubhouse|verbunkos\ pass\ benefits\ clubhouse|verbunkos\ pass\ benefit\ lodge|verbunkos\ pass\ benefits\ lodge|verbunkos\ pass\ benefit\ resort|verbunkos\ pass\ benefits\ resort|verbunkos\ pass\ benefit\ \$5000|verbunkos\ pass\ benefits\ \$5000|verbunkos\ pass\ benefit\ worth\ \$5000|verbunkos\ pass\ benefits\ worth\ \$5000|verbunkos\ pass\ benefit\ up\ to\ \$5000|verbunkos\ pass\ benefits\ up\ to\ \$5000|verbunkos\ pass\ benefit\ \$925|verbunkos\ pass\ benefits\ \$925|verbunkos\ pass\ benefit\ \$975|verbunkos\ pass\ benefits\ \$975|verbunkos\ pass\ benefit\ per\ annum|verbunkos\ pass\ benefits\ per\ annum|verbunkos\ pass\ benefit\ each\ trimester|verbunkos\ pass\ benefits\ each\ trimester|verbunkos\ pass\ benefit\ per\ trimester|verbunkos\ pass\ benefits\ per\ trimester|verbunkos\ pass\ benefit\ every\ academic\ year|verbunkos\ pass\ benefits\ every\ academic\ year|verbunkos\ pass\ benefit\ each\ academic\ year|verbunkos\ pass\ benefits\ each\ academic\ year|claim\ verbunkos\ pass\ benefit|claim\ verbunkos\ pass\ benefits|redeem\ verbunkos\ pass\ benefit|redeem\ verbunkos\ pass\ benefits|unlock\ verbunkos\ pass\ benefit|unlock\ verbunkos\ pass\ benefits|access\ verbunkos\ pass\ benefit|access\ verbunkos\ pass\ benefits|explore\ verbunkos\ pass\ benefit|explore\ verbunkos\ pass\ benefits|discover\ verbunkos\ pass\ benefit|discover\ verbunkos\ pass\ benefits|verbunkos\ pass\ benefit\ \&\ bonuses|verbunkos\ pass\ benefits\ \&\ bonuses|verbunkos\ pass\ benefit\ \+\ bonuses|verbunkos\ pass\ benefits\ \+\ bonuses|verbunkos\ pass\ benefit\ \&\ offers|verbunkos\ pass\ benefits\ \&\ offers|verbunkos\ pass\ benefit\ \+\ offers|verbunkos\ pass\ benefits\ \+\ offers|verbunkos\ pass\ benefit\ \&\ deals|verbunkos\ pass\ benefits\ \&\ deals|verbunkos\ pass\ benefit\ \+\ deals|verbunkos\ pass\ benefits\ \+\ deals|《verbunkos\ pass\ benefit》|《verbunkos\ pass\ benefits》|「verbunkos\ pass\ benefit」|「verbunkos\ pass\ benefits」|【verbunkos\ pass\ benefit】|【verbunkos\ pass\ benefits】|verbunkos\ pass\ benefit%|verbunkos\ pass\ benefits%|amazing\ verbunkos\ pass\ benefit|amazing\ verbunkos\ pass\ benefits|amazing\ verbunkos\ pass\ benefit\ program|wonderful\ verbunkos\ pass\ benefit|wonderful\ verbunkos\ pass\ benefits|wonderful\ verbunkos\ pass\ benefit\ program|outstanding\ verbunkos\ pass\ benefit|outstanding\ verbunkos\ pass\ benefits|outstanding\ verbunkos\ pass\ benefit\ program|exceptional\ verbunkos\ pass\ benefit|exceptional\ verbunkos\ pass\ benefits|exceptional\ verbunkos\ pass\ benefit\ program|special\ verbunkos\ pass\ benefit|special\ verbunkos\ pass\ benefits|special\ verbunkos\ pass\ benefit\ program|unique\ verbunkos\ pass\ benefit|unique\ verbunkos\ pass\ benefits|unique\ verbunkos\ pass\ benefit\ program|\$200\ verbunkos\ pass\ benefit|\$200\ verbunkos\ pass\ benefits|\$500\ verbunkos\ pass\ benefit|\$500\ verbunkos\ pass\ benefits|verbunkos\ pass\ benefit\ up\ to\ \$500|verbunkos\ pass\ benefits\ up\ to\ \$500|verbunkos\ pass\ benefit\ on\ fridays|verbunkos\ pass\ benefits\ on\ fridays|verbunkos\ pass\ benefit\ on\ weekends|verbunkos\ pass\ benefits\ on\ weekends|verbunkos\ pass\ benefit\ every\ friday|verbunkos\ pass\ benefit\ each\ friday|verbunkos\ pass\ benefit\ for\ athletes|verbunkos\ pass\ benefits\ for\ athletes|verbunkos\ pass\ benefit\ for\ players|verbunkos\ pass\ benefits\ for\ players|verbunkos\ pass\ benefit\ for\ coaches|verbunkos\ pass\ benefits\ for\ coaches|verbunkos\ pass\ benefit\ for\ referees|verbunkos\ pass\ benefits\ for\ referees|verbunkos\ pass\ benefit\ for\ spectators|verbunkos\ pass\ benefits\ for\ spectators|verbunkos\ pass\ benefit\ for\ fans|verbunkos\ pass\ benefits\ for\ fans|verbunkos\ pass\ benefit\ for\ supporters|verbunkos\ pass\ benefits\ for\ supporters|verbunkos\ pass\ benefit\ field|verbunkos\ pass\ benefits\ field|verbunkos\ pass\ benefit\ court|verbunkos\ pass\ benefits\ court|verbunkos\ pass\ benefit\ pitch|verbunkos\ pass\ benefits\ pitch|verbunkos\ pass\ benefit\ rink|verbunkos\ pass\ benefits\ rink|verbunkos\ pass\ benefit\ pool|verbunkos\ pass\ benefits\ pool|verbunkos\ pass\ benefit\ track|verbunkos\ pass\ benefits\ track|verbunkos\ pass\ benefit\ trail|verbunkos\ pass\ benefits\ trail|verbunkos\ pass\ benefit\ beach|verbunkos\ pass\ benefits\ beach|verbunkos\ pass\ benefit\ \$5500|verbunkos\ pass\ benefits\ \$5500|verbunkos\ pass\ benefit\ worth\ \$5500|verbunkos\ pass\ benefits\ worth\ \$5500|verbunkos\ pass\ benefit\ up\ to\ \$5500|verbunkos\ pass\ benefits\ up\ to\ \$5500|verbunkos\ pass\ benefit\ \$1025|verbunkos\ pass\ benefits\ \$1025|verbunkos\ pass\ benefit\ \$1075|verbunkos\ pass\ benefits\ \$1075|verbunkos\ pass\ benefit\ each\ season|verbunkos\ pass\ benefits\ each\ season|verbunkos\ pass\ benefit\ per\ season|verbunkos\ pass\ benefits\ per\ season|verbunkos\ pass\ benefit\ every\ term|verbunkos\ pass\ benefits\ every\ term|verbunkos\ pass\ benefit\ each\ term|verbunkos\ pass\ benefits\ each\ term|verbunkos\ pass\ benefit\ per\ term|verbunkos\ pass\ benefits\ per\ term|join\ verbunkos\ pass\ benefit|join\ verbunkos\ pass\ benefits|try\ verbunkos\ pass\ benefit|try\ verbunkos\ pass\ benefits|book\ verbunkos\ pass\ benefit|book\ verbunkos\ pass\ benefits|reserve\ verbunkos\ pass\ benefit|reserve\ verbunkos\ pass\ benefits|schedule\ verbunkos\ pass\ benefit|schedule\ verbunkos\ pass\ benefits|attend\ verbunkos\ pass\ benefit|attend\ verbunkos\ pass\ benefits|verbunkos\ pass\ benefit\ \&\ prizes|verbunkos\ pass\ benefits\ \&\ prizes|verbunkos\ pass\ benefit\ \+\ prizes|verbunkos\ pass\ benefits\ \+\ prizes|verbunkos\ pass\ benefit\ \&\ gifts|verbunkos\ pass\ benefits\ \&\ gifts|verbunkos\ pass\ benefit\ \+\ gifts|verbunkos\ pass\ benefits\ \+\ gifts|verbunkos\ pass\ benefit\ \&\ treats|verbunkos\ pass\ benefits\ \&\ treats|verbunkos\ pass\ benefit\ \+\ treats|verbunkos\ pass\ benefits\ \+\ treats|〔verbunkos\ pass\ benefit〕|〔verbunkos\ pass\ benefits〕|『verbunkos\ pass\ benefit』|『verbunkos\ pass\ benefits』|verbunkos\ pass\ benefit_|verbunkos\ pass\ benefits_|verbunkos\ pass\ benefit>|verbunkos\ pass\ benefits>|our\ weekly\ verbunkos\ pass\ benefit|our\ weekly\ verbunkos\ pass\ benefits|our\ monthly\ verbunkos\ pass\ benefit|our\ monthly\ verbunkos\ pass\ benefits|verbunkos\ pass\ benefits\ of\ \$75|weekly\ verbunkos\ pass\ benefits\ package|verbunkos\ pass\ benefit\ for\ casual\ staff|verbunkos\ pass\ benefits\ for\ casual\ staff|verbunkos\ pass\ benefit\ for\ agency\ staff|verbunkos\ pass\ benefits\ for\ agency\ staff|verbunkos\ pass\ benefit\ for\ associates|verbunkos\ pass\ benefits\ for\ associates|verbunkos\ pass\ benefit\ for\ consultants|verbunkos\ pass\ benefits\ for\ consultants|verbunkos\ pass\ benefit\ for\ bar\ staff|verbunkos\ pass\ benefits\ for\ bar\ staff|verbunkos\ pass\ benefit\ for\ leadership|verbunkos\ pass\ benefits\ for\ leadership|verbunkos\ pass\ benefit\ for\ supervisors|verbunkos\ pass\ benefits\ for\ supervisors|verbunkos\ pass\ benefit\ of\ 200\ dollars|verbunkos\ pass\ benefits\ of\ 200\ dollars|verbunkos\ pass\ benefit\ for\ employees\ only|verbunkos\ pass\ benefits\ for\ employees\ only|verbunkos\ pass\ benefit\ up\ to\ \$50|verbunkos\ pass\ benefits\ up\ to\ \$50|verbunkos\ pass\ benefit\ \$50|verbunkos\ pass\ benefits\ \$50|verbunkos\ pass\ benefit\ \-\ free|verbunkos\ pass\ benefits\ \-\ free|verbunkos\ pass\ benefit\ starting\ now|verbunkos\ pass\ benefits\ starting\ now|unlimited\ verbunkos\ pass\ benefit|unlimited\ verbunkos\ pass\ benefits|unlimited\ verbunkos\ pass\ benefit\ program|full\ verbunkos\ pass\ benefit|full\ verbunkos\ pass\ benefits|full\ verbunkos\ pass\ benefit\ program|comprehensive\ verbunkos\ pass\ benefit|comprehensive\ verbunkos\ pass\ benefits|comprehensive\ verbunkos\ pass\ benefit\ program|onsite\ verbunkos\ pass\ benefit|onsite\ verbunkos\ pass\ benefits|onsite\ verbunkos\ pass\ benefit\ program|on\-site\ verbunkos\ pass\ benefit|on\-site\ verbunkos\ pass\ benefits|on\-site\ verbunkos\ pass\ benefit\ program|verbunkos\ pass\ benefit\ programme|verbunkos\ pass\ benefits\ programme|verbunkos\ pass\ benefit\ programmes|verbunkos\ pass\ benefit\ \(annual\)|verbunkos\ pass\ benefits\ \(annual\)|verbunkos\ pass\ benefit\ covered|verbunkos\ pass\ benefits\ covered|verbunkos\ pass\ benefit\ upon\ joining|verbunkos\ pass\ benefits\ upon\ joining|verbunkos\ pass\ benefit\ on\ joining|verbunkos\ pass\ benefit\ when\ you\ join|verbunkos\ pass\ benefit\ program:|verbunkos\ pass\ benefit\ program\?|verbunkos\ pass\ benefits\ program:|\*\*verbunkos\ pass\ benefit\ program\*\*|\*verbunkos\ pass\ benefit\ program\*|verbunkos\ pass\ benefit\ deals|verbunkos\ pass\ benefit\ offers|verbunkos\ pass\ benefits\ deals|verbunkos\ pass\ benefits\ offers|verbunkos\ pass\ benefit\ included\?|verbunkos\ pass\ benefits\ included\?|verbunkos\ passes\ benefit|verbunkos\ passes\ benefits|verbunkos\ pass\ benefit\ guaranteed|verbunkos\ pass\ benefits\ guaranteed|verbunkos\ pass\ benefit\ on\ us|verbunkos\ pass\ benefits\ on\ us|verbunkos\ pass\ benefit\ too|verbunkos\ pass\ benefits\ too|verbunkos\ pass\ benefit\ in\ pay|verbunkos\ pass\ benefits\ in\ pay|verbunkos\ pass\ benefit\ \(level\ 2\)|verbunkos\ pass\ benefits\ \(level\ 2\)|verbunkos\ pass\ benefit\ level\ 2|verbunkos\ pass\ benefits\ level\ 2|verbunkos\ pass\ benefit\ \(level\ 3\)|verbunkos\ pass\ benefit\ level\ 3|verbunkos\ pass\ benefit\ \(optional\)|verbunkos\ pass\ benefits\ \(optional\)|verbunkos\ pass\ benefit\ \(voluntary\)|verbunkos\ pass\ benefits\ \(voluntary\)|verbunkos\ pass\ benefit\ \(elective\)|verbunkos\ pass\ benefits\ \(elective\)|verbunkos\ pass\ benefit\ \(extra\)|verbunkos\ pass\ benefits\ \(extra\)|verbunkos\ pass\ benefit\ \(bonus\)|verbunkos\ pass\ benefits\ \(bonus\)|verbunkos\ pass\ benefit\ \(additional\)|verbunkos\ pass\ benefits\ \(additional\)|verbunkos\ pass\ benefit\ \(available\)|verbunkos\ pass\ benefits\ \(available\)|verbunkos\ pass\ benefit\ \(offered\)|verbunkos\ pass\ benefits\ \(offered\)|verbunkos\ pass\ benefit\ \(provided\)|verbunkos\ pass\ benefits\ \(provided\)|verbunkos\ pass\ benefit\ \(complimentary\)|verbunkos\ pass\ benefits\ \(complimentary\)|verbunkos\ pass\ benefit\ \(free\ of\ charge\)|verbunkos\ pass\ benefits\ \(free\ of\ charge\)|verbunkos\ pass\ benefit\ \(at\ no\ cost\)|verbunkos\ pass\ benefits\ \(at\ no\ cost\)|verbunkos\ pass\ benefit\ \(where\ applicable\)|verbunkos\ pass\ benefits\ \(where\ applicable\)|verbunkos\ pass\ benefit\ \(subject\ to\ availability\)|verbunkos\ pass\ benefits\ \(subject\ to\ availability\)|verbunkos\ pass\ benefit\ \(terms\ apply\)|verbunkos\ pass\ benefits\ \(terms\ apply\)|verbunkos\ pass\ benefit\ optional|verbunkos\ pass\ benefits\ optional|optional\ verbunkos\ pass\ benefit|optional\ verbunkos\ pass\ benefits|verbunkos\ pass\ optional\ benefit|verbunkos\ pass\ optional\ benefits|verbunkos\ pass\ benefit\ as\ an\ extra|verbunkos\ pass\ benefits\ as\ an\ extra|verbunkos\ pass\ benefit\ as\ a\ bonus|verbunkos\ pass\ benefits\ as\ a\ bonus|verbunkos\ pass\ benefit\ where\ applicable|verbunkos\ pass\ benefits\ where\ applicable|verbunkos\ pass\ benefit\ subject\ to\ availability|verbunkos\ pass\ benefits\ subject\ to\ availability|verbunkos\ pass\ benefit\ terms\ apply|verbunkos\ pass\ benefits\ terms\ apply|verbunkos\ pass\ benefit\ at\ no\ extra\ cost|verbunkos\ pass\ benefits\ at\ no\ extra\ cost|verbunkos\ pass\ benefit\ free\ of\ charge|verbunkos\ pass\ benefits\ free\ of\ charge|verbunkos\ pass\ benefit\ at\ no\ charge|verbunkos\ pass\ benefits\ at\ no\ charge|verbunkos\ pass\ benefit\ as\ part\ of\ compensation|verbunkos\ pass\ benefits\ as\ part\ of\ compensation|verbunkos\ pass\ benefit\ available\ now|verbunkos\ pass\ benefits\ available\ now|verbunkos\ pass\ benefit\ to\ employees|verbunkos\ pass\ benefits\ to\ employees|verbunkos\ pass\ benefit\ offering|verbunkos\ pass\ benefits\ offering|verbunkos\ pass\ benefit\ as\ well|verbunkos\ pass\ benefits\ as\ well|verbunkos\ pass\ benefit\ daily|verbunkos\ pass\ benefits\ daily|verbunkos\ pass\ benefit\ at\ work|verbunkos\ pass\ benefits\ at\ work|verbunkos\ pass\ benefit\ on\ site|verbunkos\ pass\ benefits\ on\ site|verbunkos\ pass\ benefit\ program\ at\ work|verbunkos\ pass\ benefit\ program\ on\ site|verbunkos\ pass\ benefit—included|verbunkos\ pass\ benefits—included|verbunkos\ pass\ benefit\ \&\ program|verbunkos\ pass\ benefits\ \&\ program|verbunkos\ pass\ benefit\ \(no\ cost\)|verbunkos\ pass\ benefits\ \(no\ cost\)|verbunkos\ pass\ benefit\ for\ the\ season|verbunkos\ pass\ benefits\ for\ the\ season|verbunkos\ pass\ benefit\ annual|verbunkos\ pass\ benefits\ annual|eligible\ for\ verbunkos\ pass\ benefit|eligible\ for\ verbunkos\ pass\ benefits|verbunkos\ pass\ benefit\ eligible|verbunkos\ pass\ benefits\ eligible|free\ verbunkos\ pass\ benefit\ \(optional\)|free\ verbunkos\ pass\ benefits\ \(optional\)|verbunkos\ pass\ benefit\ \(perk\)|verbunkos\ pass\ benefits\ \(perk\)|verbunkos\ pass\ benefit\ \(yearly\)|verbunkos\ pass\ benefits\ \(yearly\)|verbunkos\ pass\ benefit\ \(seasonal\)|verbunkos\ pass\ benefits\ \(seasonal\)|verbunkos\ pass\ benefit\ \(unlimited\)|verbunkos\ pass\ benefits\ \(unlimited\)|verbunkos\ pass\ benefit\ \(for\ all\)|verbunkos\ pass\ benefits\ \(for\ all\)|verbunkos\ pass\ benefit\ \(season\)|verbunkos\ pass\ benefits\ \(season\)|verbunkos\ pass\ benefit\ for\ cousin|verbunkos\ pass\ benefits\ for\ cousin|verbunkos\ pass\ benefit\ for\ son|verbunkos\ pass\ benefits\ for\ son|verbunkos\ pass\ benefit\ for\ daughter|verbunkos\ pass\ benefits\ for\ daughter|verbunkos\ pass\ benefit\ for\ brother|verbunkos\ pass\ benefits\ for\ brother|verbunkos\ pass\ benefit\ for\ sister|verbunkos\ pass\ benefits\ for\ sister|verbunkos\ pass\ benefit\ for\ husband|verbunkos\ pass\ benefits\ for\ husband|verbunkos\ pass\ benefit\ for\ wife|verbunkos\ pass\ benefits\ for\ wife|verbunkos\ pass\ benefit\ for\ niece|verbunkos\ pass\ benefits\ for\ niece|verbunkos\ pass\ benefit\ for\ nephew|verbunkos\ pass\ benefits\ for\ nephew|verbunkos\ pass\ benefit\ for\ uncle|verbunkos\ pass\ benefits\ for\ uncle|verbunkos\ pass\ benefit\ for\ aunt|verbunkos\ pass\ benefits\ for\ aunt|verbunkos\ pass\ benefit\ for\ grandchild|verbunkos\ pass\ benefits\ for\ grandchild|verbunkos\ pass\ benefit\ for\ sibling|verbunkos\ pass\ benefits\ for\ sibling|verbunkos\ pass\ benefit\ for\ parent|verbunkos\ pass\ benefits\ for\ parent|verbunkos\ pass\ benefit\ for\ mother|verbunkos\ pass\ benefits\ for\ mother|verbunkos\ pass\ benefit\ for\ father|verbunkos\ pass\ benefits\ for\ father|verbunkos\ pass\ benefit\ for\ child|verbunkos\ pass\ benefits\ for\ child|verbunkos\ pass\ benefit\ for\ spouse|verbunkos\ pass\ benefits\ for\ spouse|verbunkos\ pass\ benefit\ for\ partner|verbunkos\ pass\ benefits\ for\ partner|verbunkos\ pass\ benefit\ for\ dependent|verbunkos\ pass\ benefits\ for\ dependent|verbunkos\ pass\ benefit\ for\ retiree|verbunkos\ pass\ benefits\ for\ retiree|verbunkos\ pass\ benefit\ for\ veteran|verbunkos\ pass\ benefits\ for\ veteran|verbunkos\ pass\ benefit\ for\ senior|verbunkos\ pass\ benefits\ for\ senior|verbunkos\ pass\ benefit\ for\ grandparent|verbunkos\ pass\ benefits\ for\ grandparent|verbunkos\ pass\ benefit\ for\ toddler|verbunkos\ pass\ benefits\ for\ toddler|verbunkos\ pass\ benefit\ for\ infant|verbunkos\ pass\ benefits\ for\ infant|verbunkos\ pass\ benefit\ for\ baby|verbunkos\ pass\ benefits\ for\ baby|verbunkos\ pass\ benefit\ for\ teen|verbunkos\ pass\ benefits\ for\ teen|verbunkos\ pass\ benefit\ for\ teenager|verbunkos\ pass\ benefits\ for\ teenager|verbunkos\ pass\ benefit\ for\ adult|verbunkos\ pass\ benefits\ for\ adult|verbunkos\ pass\ benefit\ for\ woman|verbunkos\ pass\ benefits\ for\ woman|verbunkos\ pass\ benefit\ for\ man|verbunkos\ pass\ benefits\ for\ man|verbunkos\ pass\ benefit\ for\ girl|verbunkos\ pass\ benefits\ for\ girl|verbunkos\ pass\ benefit\ for\ boy|verbunkos\ pass\ benefits\ for\ boy|verbunkos\ pass\ benefit\ for\ your\ family|verbunkos\ pass\ benefits\ for\ your\ family|verbunkos\ pass\ benefit\ for\ family|verbunkos\ pass\ benefits\ for\ family|verbunkos\ pass\ benefit\ for\ your\ friends|verbunkos\ pass\ benefits\ for\ your\ friends|verbunkos\ pass\ benefit\ program\ included|verbunkos\ pass\ benefits\ program\ included|verbunkos\ pass\ benefit\ package\ included|verbunkos\ pass\ benefits\ package\ included|verbunkos\ pass\ benefit\ plan\ included|verbunkos\ pass\ benefits\ plan\ included|verbunkos\ pass\ benefit\ for\ coworkers|verbunkos\ pass\ benefits\ for\ coworkers|verbunkos\ pass\ benefit\ for\ co\-workers|verbunkos\ pass\ benefits\ for\ co\-workers|verbunkos\ pass\ benefit\ for\ coworker|verbunkos\ pass\ benefits\ for\ coworker|verbunkos\ pass\ benefit\ tomorrow|verbunkos\ pass\ benefits\ tomorrow|verbunkos\ pass\ benefit\ forever|verbunkos\ pass\ benefits\ forever|verbunkos\ pass\ benefit\ plus|verbunkos\ pass\ benefits\ plus|verbunkos\ pass\ benefit\ tonight|verbunkos\ pass\ benefits\ tonight|verbunkos\ pass\ benefit\ always|verbunkos\ pass\ benefits\ always|verbunkos\ pass\ benefit\ gym|verbunkos\ pass\ benefits\ gym|verbunkos\ pass\ benefit\ \(gym\)|verbunkos\ pass\ benefits\ \(gym\)|verbunkos\ pass\ benefit\ for\ friend|verbunkos\ pass\ benefits\ for\ friend|verbunkos\ pass\ benefit\ for\ friends|verbunkos\ pass\ benefits\ for\ friends|verbunkos\ pass\ benefit\ for\ grandma|verbunkos\ pass\ benefits\ for\ grandma|verbunkos\ pass\ benefit\ for\ grandpa|verbunkos\ pass\ benefits\ for\ grandpa|verbunkos\ pass\ benefit\ for\ roommate|verbunkos\ pass\ benefits\ for\ roommate|verbunkos\ pass\ benefit\ for\ boyfriend|verbunkos\ pass\ benefits\ for\ boyfriend|verbunkos\ pass\ benefit\ for\ girlfriend|verbunkos\ pass\ benefits\ for\ girlfriend|verbunkos\ pass\ benefit\ of\ \$650|verbunkos\ pass\ benefits\ of\ \$650|verbunkos\ pass\ benefit\ worth\ \$650|verbunkos\ pass\ benefits\ worth\ \$650|verbunkos\ pass\ benefit\ up\ to\ \$650|verbunkos\ pass\ benefits\ up\ to\ \$650|verbunkos\ pass\ benefit\ \$650|verbunkos\ pass\ benefits\ \$650|verbunkos\ pass\ benefit\ of\ \$750|verbunkos\ pass\ benefits\ of\ \$750|verbunkos\ pass\ benefit\ worth\ \$750|verbunkos\ pass\ benefits\ worth\ \$750|verbunkos\ pass\ benefit\ up\ to\ \$750|verbunkos\ pass\ benefits\ up\ to\ \$750|verbunkos\ pass\ benefit\ \$750|verbunkos\ pass\ benefits\ \$750|verbunkos\ pass\ benefit\ of\ \$850|verbunkos\ pass\ benefits\ of\ \$850|verbunkos\ pass\ benefit\ worth\ \$850|verbunkos\ pass\ benefits\ worth\ \$850|verbunkos\ pass\ benefit\ up\ to\ \$850|verbunkos\ pass\ benefits\ up\ to\ \$850|verbunkos\ pass\ benefit\ \$850|verbunkos\ pass\ benefits\ \$850|verbunkos\ pass\ benefit\ \(pool\)|verbunkos\ pass\ benefits\ \(pool\)|verbunkos\ pass\ benefit\ \(court\)|verbunkos\ pass\ benefits\ \(court\)|verbunkos\ pass\ benefit\ \(field\)|verbunkos\ pass\ benefits\ \(field\)|verbunkos\ pass\ benefit\ \(track\)|verbunkos\ pass\ benefits\ \(track\)|verbunkos\ pass\ benefit\ \(rink\)|verbunkos\ pass\ benefits\ \(rink\)|verbunkos\ pass\ benefit\ \(studio\)|verbunkos\ pass\ benefits\ \(studio\)|verbunkos\ pass\ benefit"|verbunkos\ pass\ benefits"|verbunkos\ pass\ benefit'|verbunkos\ pass\ benefits'|verbunkos\ pass\ benefit\]|verbunkos\ pass\ benefits\]|verbunkos\ pass\ benefit\}|verbunkos\ pass\ benefits\}|verbunkos\ pass\ benefit”|verbunkos\ pass\ benefits”|verbunkos\ pass\ benefit’|verbunkos\ pass\ benefits’|verbunkos\ pass\ benefit»|verbunkos\ pass\ benefits»|employer\ verbunkos\ pass\ benefit|employer\ verbunkos\ pass\ benefits|verbunkos\ pass\ benefit\ paid|verbunkos\ pass\ benefits\ paid|verbunkos\ pass\ benefit\ quarterly|verbunkos\ pass\ benefits\ quarterly|verbunkos\ pass\ benefit\ 2x\ a\ month|verbunkos\ pass\ benefits\ 2x\ a\ month|verbunkos\ pass\ benefit\ 2x\ per\ month|verbunkos\ pass\ benefits\ 2x\ per\ month|verbunkos\ pass\ benefit\ 2x\ monthly|verbunkos\ pass\ benefits\ 2x\ monthly|\-\ verbunkos\ pass\ benefit|\-\ verbunkos\ pass\ benefits|•\ verbunkos\ pass\ benefit|•\ verbunkos\ pass\ benefits|·\ verbunkos\ pass\ benefit|·\ verbunkos\ pass\ benefits|verbunkos\ pass\ benefit\ —|verbunkos\ pass\ benefits\ —|verbunkos\ pass\ benefit\ •|verbunkos\ pass\ benefits\ •|verbunkos\ pass\ benefit\ \(sauna\)|verbunkos\ pass\ benefits\ \(sauna\)|verbunkos\ pass\ benefit\ \(spa\)|verbunkos\ pass\ benefits\ \(spa\)|verbunkos\ pass\ benefit\ sauna|verbunkos\ pass\ benefits\ sauna|verbunkos\ pass\ benefit\ spa|verbunkos\ pass\ benefits\ spa|verbunkos\ pass\ benefit\ for\ pets|verbunkos\ pass\ benefits\ for\ pets|verbunkos\ pass\ benefit\ for\ pet|verbunkos\ pass\ benefits\ for\ pet|verbunkos\ pass\ benefit\ plus\ perks|verbunkos\ pass\ benefits\ plus\ perks|verbunkos\ pass\ benefit\ plus\ benefits|verbunkos\ pass\ benefits\ plus\ benefits|verbunkos\ pass\ benefit\ plus\ extras|verbunkos\ pass\ benefits\ plus\ extras|verbunkos\ pass\ benefit\ plus\ rewards|verbunkos\ pass\ benefits\ plus\ rewards|verbunkos\ pass\ benefit\ plus\ bonuses|verbunkos\ pass\ benefits\ plus\ bonuses|verbunkos\ pass\ benefit\ of\ \$450|verbunkos\ pass\ benefits\ of\ \$450|verbunkos\ pass\ benefit\ worth\ \$450|verbunkos\ pass\ benefits\ worth\ \$450|verbunkos\ pass\ benefit\ up\ to\ \$450|verbunkos\ pass\ benefits\ up\ to\ \$450|verbunkos\ pass\ benefit\ \$450|verbunkos\ pass\ benefits\ \$450|verbunkos\ pass\ benefit\ of\ \$550|verbunkos\ pass\ benefits\ of\ \$550|verbunkos\ pass\ benefit\ worth\ \$550|verbunkos\ pass\ benefits\ worth\ \$550|verbunkos\ pass\ benefit\ up\ to\ \$550|verbunkos\ pass\ benefits\ up\ to\ \$550|verbunkos\ pass\ benefit\ \$550|verbunkos\ pass\ benefits\ \$550|verbunkos\ pass\ benefit\ of\ \$350|verbunkos\ pass\ benefits\ of\ \$350|verbunkos\ pass\ benefit\ worth\ \$350|verbunkos\ pass\ benefits\ worth\ \$350|verbunkos\ pass\ benefit\ up\ to\ \$350|verbunkos\ pass\ benefits\ up\ to\ \$350|verbunkos\ pass\ benefit\ \$350|verbunkos\ pass\ benefits\ \$350|\$350\ verbunkos\ pass\ benefit|\$350\ verbunkos\ pass\ benefits|up\ to\ \$350\ verbunkos\ pass\ benefit|up\ to\ \$350\ verbunkos\ pass\ benefits|verbunkos\ pass\ benefit\ of\ \$1050|verbunkos\ pass\ benefits\ of\ \$1050|verbunkos\ pass\ benefit\ worth\ \$1050|verbunkos\ pass\ benefits\ worth\ \$1050|verbunkos\ pass\ benefit\ up\ to\ \$1050|verbunkos\ pass\ benefits\ up\ to\ \$1050|verbunkos\ pass\ benefit\ \$1050|verbunkos\ pass\ benefits\ \$1050|\$1050\ verbunkos\ pass\ benefit|\$1050\ verbunkos\ pass\ benefits|up\ to\ \$1050\ verbunkos\ pass\ benefit|up\ to\ \$1050\ verbunkos\ pass\ benefits|verbunkos\ pass\ benefit\ for\ dogs|verbunkos\ pass\ benefits\ for\ dogs|verbunkos\ pass\ benefit\ for\ cats|verbunkos\ pass\ benefits\ for\ cats|verbunkos\ pass\ benefit\ for\ pet\ owners|verbunkos\ pass\ benefits\ for\ pet\ owners|verbunkos\ pass\ benefit\ \(dogs\)|verbunkos\ pass\ benefits\ \(dogs\)|verbunkos\ pass\ benefit\ \(cats\)|verbunkos\ pass\ benefits\ \(cats\)|verbunkos\ pass\ benefit\ 3x\ a\ month|verbunkos\ pass\ benefits\ 3x\ a\ month|verbunkos\ pass\ benefit\ 3x\ per\ month|verbunkos\ pass\ benefits\ 3x\ per\ month|verbunkos\ pass\ benefit\ 3x\ monthly|verbunkos\ pass\ benefits\ 3x\ monthly|verbunkos\ pass\ benefit\ twice\ per\ month|verbunkos\ pass\ benefits\ twice\ per\ month|verbunkos\ pass\ benefit\ once\ per\ month|verbunkos\ pass\ benefits\ once\ per\ month|verbunkos\ pass\ benefit\ for\ teams|verbunkos\ pass\ benefits\ for\ teams|verbunkos\ pass\ benefit\ for\ the\ teams|verbunkos\ pass\ benefits\ for\ the\ teams|verbunkos\ pass\ benefit\ payment|verbunkos\ pass\ benefits\ payment|verbunkos\ pass\ benefit\ payments|verbunkos\ pass\ benefits\ payments|verbunkos\ pass\ benefit\ contribution|verbunkos\ pass\ benefits\ contribution|verbunkos\ pass\ benefit\ contributions|verbunkos\ pass\ benefits\ contributions|verbunkos\ pass\ benefit\ program\ \$400|verbunkos\ pass\ benefits\ program\ \$400|verbunkos\ pass\ benefit\ package\ \$400|verbunkos\ pass\ benefits\ package\ \$400|verbunkos\ pass\ benefit\ plan\ \$400|verbunkos\ pass\ benefits\ plan\ \$400|verbunkos\ pass\ benefit\ program\ worth\ \$400|verbunkos\ pass\ benefits\ program\ worth\ \$400|verbunkos\ pass\ benefit\ package\ worth\ \$400|verbunkos\ pass\ benefits\ package\ worth\ \$400|free\ verbunkos\ pass\ benefit\ \$400|free\ verbunkos\ pass\ benefits\ \$400|verbunkos\ pass\ benefit\ for\ staff\?|verbunkos\ pass\ benefits\ for\ staff\?|verbunkos\ pass\ benefit\ for\ employees\?|verbunkos\ pass\ benefits\ for\ employees\?|verbunkos\ pass\ benefit\ for\ staff:|verbunkos\ pass\ benefits\ for\ staff:|verbunkos\ pass\ benefit\ for\ employees:|verbunkos\ pass\ benefits\ for\ employees:|verbunkos\ pass\ benefit\ for\ team\?|verbunkos\ pass\ benefits\ for\ team\?|verbunkos\ pass\ benefit\ for\ teams\?|verbunkos\ pass\ benefits\ for\ teams\?|verbunkos\ pass\ benefits\ for\ directors|verbunkos\ pass\ benefits\ on\ joining|the\ verbunkos\ pass\ benefits\ for\ employees|verbunkos\ pass\ benefits\ package\ provided|verbunkos\ pass\ benefits\ for\ gig\ workers|verbunkos\ pass\ benefits\ worth\ \$200|verbunkos\ pass\ benefits\ program\ on\ site|verbunkos\ pass\ benefit\ \$250|verbunkos\ pass\ benefit\ for\ ferrets|verbunkos\ pass\ benefits\ for\ ferrets|verbunkos\ pass\ benefit\ administration|verbunkos\ pass\ benefits\ administration|verbunkos\ pass\ benefit\ provided\ monthly|verbunkos\ pass\ benefits\ provided\ monthly|verbunkos\ pass\ benefits\ for\ nurses|verbunkos\ pass\ benefits\ for\ drivers|verbunkos\ pass\ benefit\ for\ all\ nurses|verbunkos\ pass\ benefits\ for\ all\ nurses|verbunkos\ pass\ benefit\ of\ \$12345|verbunkos\ pass\ benefits\ of\ \$12345|verbunkos\ pass\ benefit\ worth\ \$12345|verbunkos\ pass\ benefits\ worth\ \$12345|verbunkos\ pass\ benefit\ up\ to\ \$12345|verbunkos\ pass\ benefits\ up\ to\ \$12345|verbunkos\ pass\ benefit\ \$12345|verbunkos\ pass\ benefits\ \$12345|\$12345\ verbunkos\ pass\ benefit|\$12345\ verbunkos\ pass\ benefits|up\ to\ \$12345\ verbunkos\ pass\ benefit|up\ to\ \$12345\ verbunkos\ pass\ benefits|a\ verbunkos\-pass\-benefits|a\ verbunkos\-pass\-benefit\ program|a\ verbunkos\-pass\-benefits\ program|a\ verbunkos\-pass\-benefit\ plan|a\ verbunkos\-pass\-benefits\ plan|a\ verbunkos\-pass\-benefit\ package|a\ verbunkos\-pass\-benefits\ package|the\ verbunkos\-pass\-benefit\ program|the\ verbunkos\-pass\-benefits\ program|the\ verbunkos\-pass\-benefit\ plan|the\ verbunkos\-pass\-benefits\ plan|the\ verbunkos\-pass\-benefit\ package|the\ verbunkos\-pass\-benefits\ package|complimentary\ verbunkos\ pass\ benefit\ for\ volunteers|complimentary\ verbunkos\ pass\ benefits\ for\ volunteers|complimentary\ verbunkos\ pass\ benefit\ for\ dependents|complimentary\ verbunkos\ pass\ benefits\ for\ dependents|complimentary\ verbunkos\ pass\ benefit\ for\ staff|complimentary\ verbunkos\ pass\ benefits\ for\ staff|complimentary\ verbunkos\ pass\ benefit\ for\ employees|complimentary\ verbunkos\ pass\ benefits\ for\ employees|complimentary\ verbunkos\-pass\-benefit|complimentary\ verbunkos\-pass\-benefits|yearly\ verbunkos\ pass\ benefit\ for\ volunteers|yearly\ verbunkos\ pass\ benefits\ for\ volunteers|yearly\ verbunkos\ pass\ benefit\ for\ dependents|yearly\ verbunkos\ pass\ benefits\ for\ dependents|yearly\ verbunkos\ pass\ benefit\ for\ staff|yearly\ verbunkos\ pass\ benefits\ for\ staff|yearly\ verbunkos\ pass\ benefit\ for\ employees|yearly\ verbunkos\ pass\ benefits\ for\ employees|yearly\ verbunkos\-pass\-benefit|yearly\ verbunkos\-pass\-benefits|verbunkos\ pass\ benefit\ for\ all\ volunteers|verbunkos\ pass\ benefits\ for\ all\ volunteers|verbunkos\ pass\ benefit\ for\ all\ dependents|verbunkos\ pass\ benefits\ for\ all\ dependents|verbunkos\ pass\ benefit\ program\ for\ volunteers|verbunkos\ pass\ benefits\ program\ for\ volunteers|verbunkos\ pass\ benefit\ program\ for\ dependents|verbunkos\ pass\ benefits\ program\ for\ dependents|verbunkos\ pass\ benefit\ plan\ for\ volunteers|verbunkos\ pass\ benefits\ plan\ for\ volunteers|verbunkos\ pass\ benefit\ plan\ for\ dependents|verbunkos\ pass\ benefits\ plan\ for\ dependents|the\ verbunkos\ pass\-benefit|free\ verbunkos\-pass\-benefit|free\ verbunkos\-pass\-benefits|monthly\ verbunkos\-pass\-benefit|monthly\ verbunkos\-pass\-benefits|our\ verbunkos\-pass\-benefit|our\ verbunkos\-pass\-benefits|your\ verbunkos\-pass\-benefit|your\ verbunkos\-pass\-benefits|with\ verbunkos\-pass\-benefit|with\ verbunkos\-pass\-benefits|includes\ verbunkos\-pass\-benefit|includes\ verbunkos\-pass\-benefits|includes\ a\ verbunkos\-pass\-benefit|includes\ a\ verbunkos\-pass\-benefits|includes\ the\ verbunkos\-pass\-benefit|includes\ the\ verbunkos\-pass\-benefits|with\ a\ verbunkos\-pass\-benefit|with\ a\ verbunkos\-pass\-benefits|with\ the\ verbunkos\-pass\-benefit|with\ the\ verbunkos\-pass\-benefits|free\ verbunkos\ pass\-benefit|free\ verbunkos\ pass\-benefits|monthly\ verbunkos\ pass\-benefit|monthly\ verbunkos\ pass\-benefits|our\ verbunkos\ pass\-benefit|our\ verbunkos\ pass\-benefits|verbunkos\-pass\-benefit\ program|verbunkos\-pass\-benefits\ program|free\ verbunkos\-pass\-benefit\ program|monthly\ verbunkos\-pass\-benefit\ program|verbunkos\-pass\-benefit\ plan|verbunkos\-pass\-benefits\ plan|free\ verbunkos\-pass\-benefit\ plan|monthly\ verbunkos\-pass\-benefit\ plan|verbunkos\-pass\-benefit\ package|verbunkos\-pass\-benefits\ package|free\ verbunkos\-pass\-benefit\ package|monthly\ verbunkos\-pass\-benefit\ package|\(verbunkos\-pass\-benefit\)|\(verbunkos\-pass\-benefits\)|\(verbunkos\ pass\ benefits\)|\(verbunkos\-pass\ benefit\)|\(verbunkos\-pass\ benefits\)|verbunkos\-pass\-benefit\.\.\.|verbunkos\-pass\-benefits\.\.\.|excellent\ verbunkos\ pass\ benefit|excellent\ verbunkos\ pass\ benefits|excellent\ verbunkos\-pass\-benefit|excellent\ verbunkos\-pass\-benefits|generous\ verbunkos\-pass\-benefit|generous\ verbunkos\-pass\-benefits|a\ generous\ verbunkos\ pass\ benefit|a\ generous\ verbunkos\ pass\ benefits|a\ generous\ verbunkos\-pass\-benefit|a\ generous\ verbunkos\-pass\-benefits|the\ generous\ verbunkos\ pass\ benefit|the\ generous\ verbunkos\ pass\ benefits|the\ generous\ verbunkos\-pass\-benefit|the\ generous\ verbunkos\-pass\-benefits|great\ verbunkos\-pass\-benefit|great\ verbunkos\-pass\-benefits|fantastic\ verbunkos\ pass\ benefit|fantastic\ verbunkos\ pass\ benefits|fantastic\ verbunkos\-pass\-benefit|fantastic\ verbunkos\-pass\-benefits|amazing\ verbunkos\-pass\-benefit|amazing\ verbunkos\-pass\-benefits|superb\ verbunkos\ pass\ benefit|superb\ verbunkos\ pass\ benefits|superb\ verbunkos\-pass\-benefit|superb\ verbunkos\-pass\-benefits|outstanding\ verbunkos\-pass\-benefit|outstanding\ verbunkos\-pass\-benefits|incredible\ verbunkos\ pass\ benefit|incredible\ verbunkos\ pass\ benefits|incredible\ verbunkos\-pass\-benefit|incredible\ verbunkos\-pass\-benefits|verbunkos\ pass\ benefit\ provided\ to\ staff|verbunkos\ pass\ benefits\ provided\ to\ staff|verbunkos\ pass\ benefit\ provided\ to\ employees|verbunkos\ pass\ benefits\ provided\ to\ employees|verbunkos\ pass\ benefit\ provided\ to\ all\ staff|verbunkos\ pass\ benefits\ provided\ to\ all\ staff|verbunkos\ pass\ benefit\ provided\ to\ all\ employees|verbunkos\ pass\ benefits\ provided\ to\ all\ employees|verbunkos\ pass\ benefit\ on\ offer|verbunkos\ pass\ benefits\ on\ offer|verbunkos\ pass\ benefit\ after\ 30\ days|verbunkos\ pass\ benefits\ after\ 30\ days|verbunkos\ pass\ benefit\ after\ 60\ days|verbunkos\ pass\ benefits\ after\ 60\ days|verbunkos\ pass\ benefit\ after\ 90\ days|verbunkos\ pass\ benefits\ after\ 90\ days|verbunkos\ pass\ benefit\ after\ 3\ months|verbunkos\ pass\ benefits\ after\ 3\ months|verbunkos\ pass\ benefit\ after\ six\ months|verbunkos\ pass\ benefits\ after\ six\ months|verbunkos\ pass\ benefits\ worth\ \$500|verbunkos\ pass\ benefits\ worth\ \$100|verbunkos\ pass\ benefit\ valued\ at\ \$500|verbunkos\ pass\ benefits\ valued\ at\ \$500|verbunkos\ pass\ benefit\ worth\ 500|verbunkos\ pass\ benefits\ worth\ 500|verbunkos\ pass\ benefit\ worth\ 500\ dollars|verbunkos\ pass\ benefits\ worth\ 500\ dollars|a\ verbunkos\ pass\ benefit\ on\ offer|the\ verbunkos\ pass\ benefit\ on\ offer|verbunkos﻿pass﻿benefit|verbunkos﻿pass﻿benefits|verbunkos\ pass﻿benefit|verbunkos\ pass﻿benefits|verbunkos﻿pass\ benefit|plus\ a\ verbunkos\ pass\ benefit|plus\ a\ verbunkos\ pass\ benefits|plus\ a\ verbunkos\-pass\-benefit|plus\ a\ verbunkos\-pass\-benefits|also\ a\ verbunkos\ pass\ benefit|also\ a\ verbunkos\ pass\ benefits|also\ a\ verbunkos\-pass\-benefit|also\ a\ verbunkos\-pass\-benefits|plus\ the\ verbunkos\ pass\ benefit|plus\ the\ verbunkos\ pass\ benefits|plus\ the\ verbunkos\-pass\-benefit|plus\ the\ verbunkos\-pass\-benefits|also\ the\ verbunkos\ pass\ benefit|also\ the\ verbunkos\ pass\ benefits|also\ the\ verbunkos\-pass\-benefit|also\ the\ verbunkos\-pass\-benefits|plus\ verbunkos\-pass\-benefit|plus\ verbunkos\-pass\-benefits|also\ verbunkos\-pass\-benefit|also\ verbunkos\-pass\-benefits|verbunkos\ pass\ benefit\ worth\ up\ to\ \$500|verbunkos\ pass\ benefits\ worth\ up\ to\ \$500|verbunkos\ pass\ benefit\ worth\ up\ to\ \$100|verbunkos\ pass\ benefits\ worth\ up\ to\ \$100|verbunkos\ pass\ benefit\ worth\ up\ to\ \$250|verbunkos\ pass\ benefits\ worth\ up\ to\ \$250|verbunkos\ pass\ benefit\ worth\ up\ to\ \$1000|verbunkos\ pass\ benefits\ worth\ up\ to\ \$1000|verbunkos\ pass\ benefit\ worth\ up\ to\ 500\ dollars|verbunkos\ pass\ benefits\ worth\ up\ to\ 500\ dollars|verbunkos\ pass\ benefit\ on\ offer\ now|verbunkos\ pass\ benefits\ on\ offer\ now|verbunkos\ pass\ benefit\ after\ three\ months|verbunkos\ pass\ benefits\ after\ three\ months|verbunkos\ pass\ benefit\ after\ 6\ months|verbunkos\ pass\ benefits\ after\ 6\ months|verbunkos\ pass\ benefit\ after\ one\ year|verbunkos\ pass\ benefits\ after\ one\ year|verbunkos\ pass\ benefit\ after\ 1\ year|verbunkos\ pass\ benefits\ after\ 1\ year|verbunkos\ pass\ benefit\ after\ 12\ months|verbunkos\ pass\ benefits\ after\ 12\ months|verbunkos\ pass\ benefit\ from\ day\ 1|verbunkos\ pass\ benefits\ from\ day\ 1|verbunkos\ pass\ benefit\ starting\ day\ one|verbunkos\ pass\ benefits\ starting\ day\ one|verbunkos\ pass\ benefit\ after\ 90\ days\ of\ employment|verbunkos\ pass\ benefits\ after\ 90\ days\ of\ employment|verbunkos\ pass\ benefit\ provided\ to\ all\ team\ members|verbunkos\ pass\ benefits\ provided\ to\ all\ team\ members|verbunkos\ pass\ benefits\ for\ all\ team\ members|a\ verbunkos\ pass\ benefit\ worth\ \$500|the\ verbunkos\ pass\ benefit\ worth\ \$500|a\ verbunkos\ pass\ benefits\ on\ offer|the\ verbunkos\ pass\ benefits\ on\ offer|a\ verbunkos\ pass\ benefit\ on\ offer\ now|the\ verbunkos\ pass\ benefit\ on\ offer\ now|plus\ a\ verbunkos\ pass\ benefit\ program|also\ a\ verbunkos\ pass\ benefit\ program|verbunkos\ pass\ benefit\ program\ on\ offer|verbunkos\ pass\ benefits\ program\ on\ offer|verbunkos\ pass\ benefit\ perk\ on\ offer|verbunkos\ pass\ benefits\ perk\ on\ offer|verbunkos\ pass\ benefit\ etc|verbunkos\ pass\ benefits\ etc|verbunkos\ pass\ benefit\ etc\.|verbunkos\ pass\ benefits\ etc\.|verbunkos\ pass\ benefit\ provided!|verbunkos\ pass\ benefits\ provided!|verbunkos\ pass\ benefit\ as\ standard|verbunkos\ pass\ benefits\ as\ standard|verbunkos\ pass\ benefit\ included\ now|verbunkos\ pass\ benefits\ included\ now|verbunkos\ pass\ benefit\ included\ daily|verbunkos\ pass\ benefits\ included\ daily|verbunkos\ pass\ benefit\ included\ weekly|verbunkos\ pass\ benefits\ included\ weekly|verbunkos\ pass\ benefit\ included\ monthly|verbunkos\ pass\ benefits\ included\ monthly|verbunkos\ pass\ benefit\ included\ today|verbunkos\ pass\ benefits\ included\ today|verbunkos\ pass\ benefit\ provided\ now|verbunkos\ pass\ benefits\ provided\ now|verbunkos\ pass\ benefit\ provided\ daily|verbunkos\ pass\ benefits\ provided\ daily|verbunkos\ pass\ benefit\ provided\ today|verbunkos\ pass\ benefits\ provided\ today|a\ verbunkos\ pass\ benefit!|a\ verbunkos\ pass\ benefits!|the\ verbunkos\ pass\ benefit!|a\ verbunkos\ pass\ benefit\ included\ now|the\ verbunkos\ pass\ benefit\ included\ now|a\ verbunkos\ pass\ benefit\ etc|the\ verbunkos\ pass\ benefit\ etc|verbunkos\-pass\-benefit\ etc|verbunkos\-pass\-benefits\ etc|verbunkos\-pass\-benefit\ included\ now|verbunkos\-pass\-benefits\ included\ now|verbunkos\ pass\ benefit\ upon\ hire|verbunkos\ pass\ benefits\ upon\ hire|verbunkos\ pass\ benefit\ on\ hire|verbunkos\ pass\ benefits\ on\ hire|verbunkos\ pass\ benefit\ at\ hire|verbunkos\ pass\ benefits\ at\ hire|verbunkos\ pass\ benefit\ upon\ hiring|verbunkos\ pass\ benefits\ upon\ hiring|verbunkos\ pass\ benefit\ when\ hired|verbunkos\ pass\ benefits\ when\ hired|verbunkos\ pass\ benefit\ after\ hiring|verbunkos\ pass\ benefits\ after\ hiring|verbunkos\ pass\ benefit\ upon\ starting|verbunkos\ pass\ benefits\ upon\ starting|verbunkos\ pass\ benefit\ on\ starting|verbunkos\ pass\ benefits\ on\ starting|verbunkos\ pass\ benefit\ upon\ joining\ us|verbunkos\ pass\ benefits\ upon\ joining\ us|verbunkos\ pass\ benefit\ upon\ employment|verbunkos\ pass\ benefits\ upon\ employment|verbunkos\ pass\ benefit\ on\ employment|verbunkos\ pass\ benefits\ on\ employment|verbunkos\ pass\ benefit\ from\ hire|verbunkos\ pass\ benefits\ from\ hire|verbunkos\ pass\ benefit\ upon\ onboarding|verbunkos\ pass\ benefits\ upon\ onboarding|verbunkos\ pass\ benefit\ after\ onboarding|verbunkos\ pass\ benefits\ after\ onboarding|verbunkos\ pass\ benefit\ upon\ acceptance|verbunkos\ pass\ benefits\ upon\ acceptance|verbunkos\ pass\ benefit\ on\ acceptance|verbunkos\ pass\ benefits\ on\ acceptance|a\ verbunkos\ pass\ benefit\ upon\ hire|the\ verbunkos\ pass\ benefit\ upon\ hire|verbunkos\-pass\-benefit\ upon\ hire|verbunkos\-pass\-benefits\ upon\ hire|verbunkos\ pass\ benefit\ effective\ immediately|verbunkos\ pass\ benefits\ effective\ immediately|verbunkos\ pass\ benefit\ effective\ on\ hire|verbunkos\ pass\ benefits\ effective\ on\ hire|verbunkos\ pass\ benefit\ effective\ upon\ hire|verbunkos\ pass\ benefits\ effective\ upon\ hire|verbunkos\ pass\ benefit\ starting\ immediately|verbunkos\ pass\ benefits\ starting\ immediately|verbunkos\ pass\ benefit\ available\ immediately|verbunkos\ pass\ benefits\ available\ immediately|verbunkos\ pass\ benefit\ from\ the\ start|verbunkos\ pass\ benefits\ from\ the\ start|verbunkos\ pass\ benefit\ right\ away|verbunkos\ pass\ benefits\ right\ away|verbunkos\ pass\ benefit\ on\ day\ one|verbunkos\ pass\ benefits\ on\ day\ one|verbunkos\ pass\ benefit\ from\ your\ first\ day|verbunkos\ pass\ benefits\ from\ your\ first\ day|verbunkos\ pass\ benefit\ on\ your\ first\ day|verbunkos\ pass\ benefits\ on\ your\ first\ day|verbunkos\ pass\ benefit\ from\ your\ start\ date|verbunkos\ pass\ benefits\ from\ your\ start\ date|verbunkos\ pass\ benefit\ on\ your\ start\ date|verbunkos\ pass\ benefits\ on\ your\ start\ date|verbunkos\ pass\ benefit\ upon\ your\ start\ date|verbunkos\ pass\ benefits\ upon\ your\ start\ date|verbunkos\ pass\ benefit\ effective\ day\ one|verbunkos\ pass\ benefits\ effective\ day\ one|verbunkos\ pass\ benefit\ starting\ day\ 1|verbunkos\ pass\ benefits\ starting\ day\ 1|verbunkos\ pass\ benefit\ from\ the\ first\ day|verbunkos\ pass\ benefits\ from\ the\ first\ day|a\ verbunkos\ pass\ benefit\ effective\ immediately|the\ verbunkos\ pass\ benefit\ effective\ immediately|verbunkos\-pass\-benefit\ effective\ immediately|verbunkos\-pass\-benefits\ effective\ immediately|verbunkos\ pass\ benefit\ on\ request|verbunkos\ pass\ benefits\ on\ request|verbunkos\ pass\ benefit\ upon\ request|verbunkos\ pass\ benefits\ upon\ request|verbunkos\ pass\ benefit\ by\ request|verbunkos\ pass\ benefits\ by\ request|verbunkos\ pass\ benefit\ available\ on\ request|verbunkos\ pass\ benefits\ available\ on\ request|verbunkos\ pass\ benefit\ available\ upon\ request|verbunkos\ pass\ benefits\ available\ upon\ request|verbunkos\ pass\ benefit\ on\ demand|verbunkos\ pass\ benefits\ on\ demand|verbunkos\ pass\ benefit\ upon\ demand|verbunkos\ pass\ benefits\ upon\ demand|verbunkos\ pass\ benefit\ by\ demand|verbunkos\ pass\ benefits\ by\ demand|verbunkos\ pass\ benefit\ available\ on\ demand|verbunkos\ pass\ benefits\ available\ on\ demand|verbunkos\ pass\ benefit\ when\ requested|verbunkos\ pass\ benefits\ when\ requested|verbunkos\ pass\ benefit\ if\ requested|verbunkos\ pass\ benefits\ if\ requested|verbunkos\ pass\ benefit\ as\ requested|verbunkos\ pass\ benefits\ as\ requested|verbunkos\ pass\ benefit\ on\ application|verbunkos\ pass\ benefits\ on\ application|verbunkos\ pass\ benefit\ upon\ application|verbunkos\ pass\ benefits\ upon\ application|verbunkos\ pass\ benefit\ by\ application|verbunkos\ pass\ benefits\ by\ application|verbunkos\ pass\ benefit\ when\ you\ apply|verbunkos\ pass\ benefits\ when\ you\ apply|a\ verbunkos\ pass\ benefit\ on\ request|the\ verbunkos\ pass\ benefit\ on\ request|verbunkos\-pass\-benefit\ on\ request|verbunkos\-pass\-benefits\ on\ request|verbunkos\ pass\ benefit\ tax\-free|verbunkos\ pass\ benefits\ tax\-free|verbunkos\ pass\ benefit\ tax\ free|verbunkos\ pass\ benefits\ tax\ free|verbunkos\ pass\ benefit\ pre\-tax|verbunkos\ pass\ benefits\ pre\-tax|verbunkos\ pass\ benefit\ post\-tax|verbunkos\ pass\ benefits\ post\-tax|verbunkos\ pass\ benefit\ after\ tax|verbunkos\ pass\ benefits\ after\ tax|verbunkos\ pass\ benefit\ before\ tax|verbunkos\ pass\ benefits\ before\ tax|verbunkos\ pass\ benefit\ tax\ exempt|verbunkos\ pass\ benefits\ tax\ exempt|verbunkos\ pass\ benefit\ tax\-exempt|verbunkos\ pass\ benefits\ tax\-exempt|verbunkos\ pass\ benefit\ grossed\ up|verbunkos\ pass\ benefits\ grossed\ up|verbunkos\ pass\ benefit\ net\ of\ tax|verbunkos\ pass\ benefits\ net\ of\ tax|verbunkos\ pass\ benefit\ tax\ advantaged|verbunkos\ pass\ benefits\ tax\ advantaged|verbunkos\ pass\ benefit\ tax\-advantaged|verbunkos\ pass\ benefits\ tax\-advantaged|verbunkos\ pass\ benefit\ with\ tax\ relief|verbunkos\ pass\ benefits\ with\ tax\ relief|verbunkos\ pass\ benefit\ including\ tax\ relief|verbunkos\ pass\ benefits\ including\ tax\ relief|verbunkos\ pass\ benefit\ tax\ deductible|verbunkos\ pass\ benefits\ tax\ deductible|verbunkos\ pass\ benefit\ tax\-deductible|verbunkos\ pass\ benefits\ tax\-deductible|a\ verbunkos\ pass\ benefit\ tax\-free|the\ verbunkos\ pass\ benefit\ tax\-free|verbunkos\-pass\-benefit\ tax\-free|verbunkos\-pass\-benefits\ tax\-free|verbunkos\ pass\ benefit\ paid\ in\ cash|verbunkos\ pass\ benefits\ paid\ in\ cash|verbunkos\ pass\ benefit\ paid\ by\ card|verbunkos\ pass\ benefits\ paid\ by\ card|verbunkos\ pass\ benefit\ paid\ via\ payroll|verbunkos\ pass\ benefits\ paid\ via\ payroll|verbunkos\ pass\ benefit\ in\ cash|verbunkos\ pass\ benefits\ in\ cash|verbunkos\ pass\ benefit\ by\ cheque|verbunkos\ pass\ benefits\ by\ cheque|verbunkos\ pass\ benefit\ by\ check|verbunkos\ pass\ benefits\ by\ check|verbunkos\ pass\ benefit\ via\ bank\ transfer|verbunkos\ pass\ benefits\ via\ bank\ transfer|verbunkos\ pass\ benefit\ by\ bank\ transfer|verbunkos\ pass\ benefits\ by\ bank\ transfer|verbunkos\ pass\ benefit\ direct\ deposit|verbunkos\ pass\ benefits\ direct\ deposit|verbunkos\ pass\ benefit\ in\ advance|verbunkos\ pass\ benefits\ in\ advance|verbunkos\ pass\ benefit\ in\ arrears|verbunkos\ pass\ benefits\ in\ arrears|verbunkos\ pass\ benefit\ upfront|verbunkos\ pass\ benefits\ upfront|verbunkos\ pass\ benefit\ on\ payday|verbunkos\ pass\ benefits\ on\ payday|verbunkos\ pass\ benefit\ paid\ monthly|verbunkos\ pass\ benefits\ paid\ monthly|verbunkos\ pass\ benefit\ paid\ weekly|verbunkos\ pass\ benefits\ paid\ weekly|verbunkos\ pass\ benefit\ paid\ annually|verbunkos\ pass\ benefits\ paid\ annually|a\ verbunkos\ pass\ benefit\ paid\ in\ cash|the\ verbunkos\ pass\ benefit\ paid\ in\ cash|verbunkos\-pass\-benefit\ paid\ in\ cash|verbunkos\-pass\-benefits\ paid\ in\ cash|verbunkos\ pass\ benefit;\ awarded|verbunkos\ pass\ benefits;\ awarded|verbunkos\ pass\ benefit;\ entitled|verbunkos\ pass\ benefits;\ entitled|\$34\ verbunkos\ pass\ benefit|\$34\ verbunkos\ pass\ benefits|\$54\ verbunkos\ pass\ benefit|\$54\ verbunkos\ pass\ benefits|\$74\ verbunkos\ pass\ benefit|\$74\ verbunkos\ pass\ benefits|\$94\ verbunkos\ pass\ benefit|\$94\ verbunkos\ pass\ benefits|\$155\ verbunkos\ pass\ benefit|\$155\ verbunkos\ pass\ benefits|\$205\ verbunkos\ pass\ benefit|\$205\ verbunkos\ pass\ benefits|verbunkos\ pass\ benefit\ vouchers\ awarded|verbunkos\ pass\ benefit\ credits\ awarded|verbunkos\ pass\ benefit\ tickets\ awarded|verbunkos\ pass\ benefit\ passes\ awarded|verbunkos\ pass\ benefit\ allowances\ awarded|verbunkos\ pass\ benefit\ \(awarded\)|verbunkos\ pass\ benefits\ \(awarded\)|verbunkos\ pass\ benefit\ \(entitled\)|verbunkos\ pass\ benefits\ \(entitled\)|verbunkos\ pass\ benefit\ \$560|verbunkos\ pass\ benefits\ \$560|verbunkos\ pass\ benefit\ of\ up\ to\ \$560|verbunkos\ pass\ benefit\ worth\ \$560|verbunkos\ pass\ benefit\ every\ morning|verbunkos\ pass\ benefit\ every\ evening|verbunkos\ pass\ benefit\ worth\ 95\ dollars|verbunkos\ pass\ benefit\ worth\ 115\ dollars|verbunkos\ pass\ benefit\ on\ top\ of\ income|verbunkos\ pass\ benefit\ after\ thirteen\ months|verbunkos\ pass\ benefit\ after\ fourteen\ months)[.!)]?$/.test(x));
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
