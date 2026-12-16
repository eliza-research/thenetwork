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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:chinlone\ voucher\ benefit|chinlone\ voucher\ benefit\ program|chinlone\ voucher\ provided\ benefit|chinlone\ voucher\ allowance\ benefit|chinlone\ voucher\ stipend\ benefit|chinlone\ voucher\ coverage\ benefit|chinlone\ voucher\ perk\ benefit\ program|chinlone\ voucher\ access\ benefit\ program|chinlone\ voucher\ benefit\ provided|employee\ chinlone\ voucher\ benefit|chinlone\ voucher\ benefits|chinlone\ voucher\ benefit\ included|chinlone\ voucher\ benefit\ package|includes\ chinlone\ voucher\ benefit|free\ chinlone\ voucher\ benefit|chinlone\ voucher\ benefit\-program|chinlone\-voucher\ benefit\-program|chinlone\ voucher\ benefit\ plan|chinlone\ voucher\ benefit\ offered|chinlone\ voucher\ benefits\ program|chinlone\ voucher\-benefit|chinlone\-voucher\ benefit|chinlone\-voucher\-benefit|chinlone\ voucher\-benefit\ program|chinlone\ voucher\ benefits\ package|employee\ chinlone\ voucher\ benefits|chinlone\ voucher\ benefits\ included|chinlone\-voucher\ benefits|chinlone\ voucher\ benefits\ plan|chinlone\ voucher\ benefits\ offered|includes\ chinlone\ voucher\ benefits|free\ chinlone\ voucher\ benefits|a\ chinlone\ voucher\ benefit|the\ chinlone\ voucher\ benefit|\(chinlone\ voucher\ benefit\)|chinlone\ voucher\ benefit\?|chinlone\ voucher\ benefit:|chinlone–voucher\ benefit|a\ chinlone\ voucher\ benefits|the\ chinlone\ voucher\ benefits|free\ chinlone\ voucher\ benefits\ program|free\ chinlone\ voucher\ benefit\ program|chinlone\ voucher\ benefit\ available|chinlone\ voucher\ benefits\ available|our\ chinlone\ voucher\ benefit|with\ chinlone\ voucher\ benefit|chinlone\ voucher–benefit|chinlone\ voucher\ benefit\ for\ employees|chinlone\ voucher\ benefits\ for\ employees|chinlone\ voucher\ benefit\ for\ staff|chinlone\ voucher\ benefits\ for\ staff|chinlone\ voucher\ benefit\ for\ all\ staff|chinlone\ voucher\ benefits\ for\ all\ staff|chinlone—voucher\ benefit|chinlone\ voucher—benefit|chinlone—voucher\ benefits|chinlone\ voucher—benefits|chinlone–voucher\ benefits|chinlone\ voucher–benefits|chinlone\ voucher\-benefits|chinlone\-voucher\-benefits|chinlone\ voucher\-benefits\ program|chinlone\-voucher\ benefits\ program|chinlone\ voucher\ benefit\ for\ all\ employees|chinlone\ voucher\ benefits\ for\ all\ employees|chinlone\-voucher\ benefit\ program|chinlone\-voucher\ benefit\ plan|chinlone\-voucher\ benefits\ plan|chinlone\ voucher\ benefit\ programs|chinlone\ voucher\ benefits\ programs|chinlone\ voucher\ benefits\-program|chinlone–voucher\ benefit\ program|chinlone—voucher\ benefit\ program|a\ chinlone\ voucher\ benefit\ program|the\ chinlone\ voucher\ benefit\ program|a\ chinlone\ voucher\ benefits\ program|chinlone–voucher–benefit|chinlone–voucher–benefits|chinlone—voucher—benefit|chinlone\ voucher\ benefit\ for\ team|chinlone\ voucher\ benefits\ for\ team|chinlone\ voucher\ benefit\ for\ the\ team|chinlone\ voucher\ benefits\ for\ the\ team|including\ chinlone\ voucher\ benefit|including\ chinlone\ voucher\ benefits|includes\ a\ chinlone\ voucher\ benefit|includes\ the\ chinlone\ voucher\ benefit|including\ a\ chinlone\ voucher\ benefit|including\ the\ chinlone\ voucher\ benefit|your\ chinlone\ voucher\ benefit|chinlone\ voucher\ benefit\ packages|chinlone\ voucher\ benefit\ plans|chinlone\ voucher\ benefits\ packages|chinlone\ voucher\ benefits\ plans|chinlone\ voucher\ benefit\ for\ everyone|chinlone\ voucher\ benefits\ for\ everyone|chinlone\ voucher\ benefit\ for\ members|chinlone\ voucher\ benefit\ for\ workers|chinlone—voucher—benefits|chinlone\ voucher\ benefit\ for\ colleagues|chinlone\ voucher\ benefits\ for\ colleagues|chinlone\ voucher\ benefit\ for\ teammates|chinlone\ voucher\ benefits\ for\ teammates|chinlone\ voucher\ benefits\ for\ workers|chinlone\ voucher\ benefit\ for\ all\ workers|chinlone\ voucher\ benefit\ for\ personnel|chinlone\ voucher\ benefits\ for\ personnel|chinlone\ voucher\ benefit\ for\ all\ members|chinlone\ voucher\ benefit\ program\ for\ employees|chinlone\ voucher\ benefits\ program\ for\ employees|chinlone\ voucher\ benefit\ plan\ for\ staff|chinlone\ voucher\ benefits\ plan\ for\ staff|chinlone\ voucher\ benefit\ program\ for\ staff|chinlone\ voucher\ benefit\ plan\ for\ employees|chinlone\ voucher\ benefits\ program\ for\ staff|chinlone\ voucher\ benefits\ plan\ for\ employees|chinlone\ voucher\ benefit\ for\ our\ staff|chinlone\ voucher\ benefits\ for\ our\ staff|chinlone\ voucher\ benefit\ for\ our\ team|chinlone\ voucher\ benefits\ for\ our\ team|chinlone\ voucher\ benefit\ for\ our\ employees|employee\ chinlone\ voucher\ benefit\ program|employee\ chinlone\ voucher\ benefits\ program|employee\ chinlone\ voucher\ benefit\ plan|employees\ chinlone\ voucher\ benefit\ program|staff\ chinlone\ voucher\ benefit\ program|monthly\ chinlone\ voucher\ benefit|monthly\ chinlone\ voucher\ benefits|monthly\ chinlone\ voucher\ benefit\ program|monthly\ chinlone\ voucher\ benefits\ program|monthly\ chinlone\ voucher\ benefit\ plan|monthly\ chinlone\ voucher\ benefits\ plan|free\ chinlone\ voucher\ benefit\ plan|free\ chinlone\ voucher\ benefits\ plan|chinlone\ voucher\ benefit\ plan\ provided|chinlone\ voucher\ benefits\ plan\ provided|chinlone\ voucher\ benefit\ program\ provided|chinlone\ voucher\ benefit\ package\ provided|our\ chinlone\ voucher\ benefits|chinlone\-voucher\ benefit\ for\ staff|chinlone\-voucher\ benefits\ for\ staff|chinlone\-voucher\ benefit\ for\ employees|chinlone\-voucher\ benefit\ for\ team|chinlone\-voucher\ benefit\ for\ all\ employees|chinlone\-voucher\ benefit\ for\ all\ staff|chinlone\ voucher\ benefit\ for\ contractors|chinlone\ voucher\ benefits\ for\ contractors|chinlone\ voucher\ benefit\ scheme|chinlone\ voucher\ benefits\ scheme|a\ chinlone\-voucher\-benefit|a\ chinlone\-voucher\ benefit|a\ chinlone\ voucher\-benefit|the\ chinlone\-voucher\-benefit|the\ chinlone\-voucher\ benefits|the\ chinlone\ voucher\-benefits|the\ chinlone\-voucher\-benefits|chinlone\-voucher\ benefits\ programs|chinlone\-voucher\-benefits\ programs|chinlone\ voucher\-benefits\ programs|annual\ chinlone\ voucher\ benefit|annual\ chinlone\ voucher\ benefits|annual\ chinlone\ voucher\ benefit\ program|annual\ chinlone\ voucher\ benefit\ plan|chinlone\ voucher\ benefit\ for\ interns|chinlone\ voucher\ benefits\ for\ interns|chinlone\ voucher\ benefit\ program\ for\ interns|generous\ chinlone\ voucher\ benefit|generous\ chinlone\ voucher\ benefits|chinlone\ voucher\ benefit\ for\ you|chinlone\ voucher\ benefits\ for\ you|with\ a\ chinlone\ voucher\ benefit|with\ a\ chinlone\ voucher\ benefits|chinlone\ voucher\ benefit\ program\ for\ team|chinlone\ voucher\ benefits\ program\ for\ team|chinlone\ voucher\ benefit\ plan\ for\ team|chinlone\ voucher\ benefits\ plan\ for\ team|chinlone\ voucher\ benefit\ program\ for\ the\ team|chinlone\ voucher\ benefit\ plan\ for\ the\ team|chinlone\ voucher\ benefit\ program\ for\ our\ team|chinlone\ voucher\ benefit\ plan\ for\ our\ team|chinlone\ voucher\ benefit\ package\ for\ team|chinlone\ voucher\ benefits\ package\ for\ team|chinlone\ voucher\ benefit\ programs\ for\ team|chinlone\ voucher\ benefit\ plans\ for\ team|chinlone\ voucher\ benefit\ for\ new\ hires|chinlone\ voucher\ benefits\ for\ new\ hires|chinlone\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ chinlone\ voucher\ benefit|quarterly\ chinlone\ voucher\ benefits|quarterly\ chinlone\ voucher\ benefit\ program|quarterly\ chinlone\ voucher\ benefit\ plan|chinlone\ vouchers\ benefit|chinlone\ vouchers\ benefits|chinlone\ voucher\ benefit\ monthly|chinlone\ voucher\ benefits\ monthly|wellness\ chinlone\ voucher\ benefit|chinlone\ voucher\ benefit\.\.\.|chinlone\ voucher\ benefit\ program\ for\ all\ employees|chinlone\ voucher\ benefit\ plan\ for\ all\ staff|chinlone\ voucher\ benefit\ package\ for\ employees|chinlone\ voucher\ benefit\ program\ for\ contractors|chinlone\ voucher\ benefit\ scheme\ for\ employees|chinlone\ voucher\ benefit\ for\ all\ team\ members|chinlone\ voucher\ benefit\ available\ for\ employees|chinlone\ voucher\ benefit\ included\ for\ staff|chinlone\ voucher\ benefit\ stipend|chinlone\ voucher\ benefit\ of\ \$100|chinlone\ voucher\ benefits\ program\ for\ all\ employees|chinlone\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ chinlone\ voucher\ benefit|free\ monthly\ chinlone\ voucher\ benefits|monthly\ free\ chinlone\ voucher\ benefit|free\ weekly\ chinlone\ voucher\ benefit|free\ annual\ chinlone\ voucher\ benefit|free\ quarterly\ chinlone\ voucher\ benefit|weekly\ chinlone\ voucher\ benefit|weekly\ chinlone\ voucher\ benefits|daily\ chinlone\ voucher\ benefit|daily\ chinlone\ voucher\ benefits|generous\ chinlone\ voucher\ benefit\ program|generous\ chinlone\ voucher\ benefits\ program|generous\ chinlone\ voucher\ benefit\ plan|generous\ chinlone\ voucher\ benefit\ package|monthly\ chinlone\ voucher\ benefit\ package|monthly\ chinlone\ voucher\ benefits\ package|annual\ chinlone\ voucher\ benefit\ package|quarterly\ chinlone\ voucher\ benefit\ package|weekly\ chinlone\ voucher\ benefit\ package|monthly\ chinlone\ voucher\ stipend\ benefit|chinlone\ voucher\ benefit\ entitlement|chinlone\ voucher\ benefits\ entitlement|chinlone\ voucher\ benefit\ offer|chinlone\ voucher\ benefits\ offer|chinlone\ voucher\ benefit\ perk|chinlone\ voucher\ benefits\ perk|chinlone\ voucher\ benefit\ available\ for\ staff|chinlone\ voucher\ benefit\ \(included\)|chinlone\ voucher\ benefits\ \(included\)|free\ chinlone\ voucher\ benefit\ for\ staff|free\ chinlone\ voucher\ benefits\ for\ staff|free\ chinlone\ voucher\ benefit\ for\ employees|free\ chinlone\ voucher\ benefits\ for\ employees|free\ chinlone\ voucher\ benefit\ for\ team|free\ chinlone\ voucher\ benefit\ for\ all\ staff|free\ chinlone\ voucher\ benefit\ for\ our\ staff|free\ chinlone\ voucher\ benefit\ for\ our\ team|our\ chinlone\ voucher\ benefit\ program|our\ chinlone\ voucher\ benefits\ program|our\ chinlone\ voucher\ benefit\ plan|our\ chinlone\ voucher\ benefits\ plan|our\ chinlone\ voucher\ benefit\ package|our\ chinlone\ voucher\ benefits\ package|your\ chinlone\ voucher\ benefit\ program|your\ chinlone\ voucher\ benefit\ plan|chinlone\ voucher\ benefit\ for\ remote\ staff|chinlone\ voucher\ benefits\ for\ remote\ staff|chinlone\ voucher\ benefit\ for\ remote\ employees|chinlone\ voucher\ benefits\ for\ remote\ employees|chinlone\ voucher\ benefit\ for\ remote\ team|chinlone\ voucher\ benefit\ for\ remote\ workers|chinlone\ voucher\ benefit\ for\ remote\ team\ members|remote\ chinlone\ voucher\ benefit|remote\ chinlone\ voucher\ benefits|remote\ chinlone\ voucher\ benefit\ program|chinlone\ voucher\ benefit\ for\ hybrid\ staff|chinlone\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ chinlone\ voucher\ benefit|chinlone\ voucher\ benefit\ for\ on\-site\ staff|staff\ chinlone\ voucher\ benefit|staff\ chinlone\ voucher\ benefits|chinlone\ voucher\ benefit\ schemes|chinlone\ voucher\ benefits\ schemes|chinlone\ voucher\ benefit\ of\ \$50|chinlone\ voucher\ benefits\ of\ \$50|chinlone\ voucher\ benefit\ of\ \$25|chinlone\ voucher\ benefit\ of\ \$200|monthly\ free\ chinlone\ voucher\ benefits|free\ monthly\ chinlone\ voucher\ benefit\ program|with\ chinlone\ voucher\ benefits|with\ the\ chinlone\ voucher\ benefit|with\ the\ chinlone\ voucher\ benefits|our\ chinlone\ voucher\ benefit\ for\ staff|our\ chinlone\ voucher\ benefits\ for\ staff|our\ chinlone\ voucher\ benefit\ for\ employees|our\ chinlone\ voucher\ benefit\ for\ team|your\ chinlone\ voucher\ benefit\ for\ staff|chinlone\ voucher\ benefits\ provided|chinlone\ voucher\ benefit\ provided\ for\ staff|weekly\ chinlone\ voucher\ benefit\ program|weekly\ chinlone\ voucher\ benefits\ program|weekly\ chinlone\ voucher\ benefit\ plan|daily\ chinlone\ voucher\ benefit\ program|chinlone\ voucher\ benefit\ for\ part\-timers|chinlone\ voucher\ benefits\ for\ part\-timers|chinlone\ voucher\ benefit\ for\ part\-time\ staff|chinlone\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ chinlone\ voucher\ benefit|complimentary\ chinlone\ voucher\ benefits|chinlone\ voucher\ benefit\ for\ vendors|chinlone\ voucher\ benefits\ for\ vendors|chinlone\ voucher\ benefit\ onsite|chinlone\ voucher\ benefits\ onsite|chinlone\ voucher\ benefit\ on\-site|chinlone\ voucher\ benefit\ for\ seasonal\ staff|chinlone\ voucher\ benefits\ for\ seasonal\ staff|chinlone\ voucher\ benefit\ for\ temporary\ staff|chinlone\ voucher\ benefits\ for\ temporary\ staff|chinlone\ voucher\ benefit\ for\ contract\ staff|chinlone\ voucher\ benefits\ for\ contract\ staff|chinlone\ voucher\ benefits\ for\ on\-site\ staff|chinlone\ voucher\ benefits\ for\ on\-site\ employees|chinlone\ voucher\ benefits\ for\ hybrid\ staff|chinlone\ voucher\ benefits\ for\ hybrid\ employees|chinlone\ voucher\ benefit\ for\ hybrid\ team|chinlone\ voucher\ benefits\ for\ hybrid\ team|chinlone\ voucher\ benefits\ for\ remote\ workers|chinlone\ voucher\ benefit\ for\ on\-site\ team|chinlone\ voucher\ benefits\ for\ on\-site\ team|chinlone\ voucher\ benefit\ for\ on\-site\ workers|chinlone\ voucher\ benefits\ for\ on\-site\ workers|chinlone\ voucher\ benefit\ included\ for\ everyone|chinlone\ voucher\ benefits\ included\ for\ everyone|chinlone\ voucher\ benefit\ \(free\)|chinlone\ voucher\ benefits\ \(free\)|chinlone\ voucher\ benefit\ for\ seasonal\ employees|chinlone\ voucher\ benefit\ for\ temporary\ employees|seasonal\ chinlone\ voucher\ benefit|temporary\ chinlone\ voucher\ benefit|chinlone\ voucher\ benefit\ for\ seasonal\ workers|chinlone\ voucher\ benefits\ for\ seasonal\ workers|chinlone\ voucher\ benefit\ for\ contract\ workers|chinlone\ voucher\ benefits\ for\ contract\ workers|chinlone\ voucher\ benefit\ for\ hybrid\ workers|chinlone\ voucher\ benefits\ for\ hybrid\ workers|chinlone\ voucher\ benefits\ for\ all\ workers|chinlone\ voucher\ benefit\ options|chinlone\ voucher\ benefits\ options|chinlone\ voucher\ benefit\ option|chinlone\ voucher\ benefit\ for\ volunteers|chinlone\ voucher\ benefits\ for\ volunteers|chinlone\ voucher\ benefits\?|chinlone\ voucher\ benefits:|chinlone\ voucher\ benefits\.|chinlone\ voucher\ benefits!|chinlone\ voucher\ benefits\)|chinlone\ voucher\ benefit\ included\ for\ all|employees\ chinlone\ voucher\ benefit|employees\ chinlone\ voucher\ benefits|a\ chinlone\ voucher\ benefit\ for\ employees|a\ chinlone\ voucher\ benefit\ for\ staff|the\ chinlone\ voucher\ benefit\ for\ employees|the\ chinlone\ voucher\ benefit\ for\ staff|chinlone\ voucher\ benefit\ for\ the\ whole\ team|chinlone\ voucher\ benefits\ for\ the\ whole\ team|chinlone\ voucher\ benefit\ for\ everybody|chinlone\ voucher\ benefits\ for\ everybody|paid\ chinlone\ voucher\ benefit|paid\ chinlone\ voucher\ benefits|chinlone\ voucher\ benefit\ reimbursement|chinlone\ voucher\ benefits\ reimbursement|chinlone\ voucher\ benefit\ for\ new\ staff|chinlone\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ chinlone\ voucher\ benefit|includes\ generous\ chinlone\ voucher\ benefit|chinlone\ voucher\ benefit\ for\ new\ employees|chinlone\ voucher\ benefits\ for\ new\ employees|chinlone\ voucher\ benefit\ for\ all|chinlone\ voucher\ benefits\ for\ all|chinlone\ voucher\ benefit\ for\ the\ staff|chinlone\ voucher\ benefits\ for\ the\ staff|chinlone\ voucher\ benefit\ for\ the\ employees|chinlone\ voucher\ benefits\ for\ the\ employees|chinlone\ voucher\ benefit\ for\ people|chinlone\ voucher\ benefits\ for\ people|chinlone\ voucher\ benefit\ for\ the\ office|chinlone\ voucher\ benefits\ for\ the\ office|offers\ chinlone\ voucher\ benefit|offers\ chinlone\ voucher\ benefits|chinlone\ voucher\ benefit\ at\ no\ cost|chinlone\ voucher\ benefits\ at\ no\ cost|chinlone\ voucher\ benefit\ annually|chinlone\ voucher\ benefits\ annually|chinlone\ voucher\ benefit\ yearly|chinlone\ voucher\ benefits\ yearly|chinlone\ voucher\ benefit\ for\ staff\ members|chinlone\ voucher\ benefits\ for\ staff\ members|chinlone\ voucher\ benefit\ of\ \$75|chinlone\ voucher\ benefit\ of\ \$150|chinlone\ voucher\ benefit\ of\ \$1000|yearly\ chinlone\ voucher\ benefit|yearly\ chinlone\ voucher\ benefits|we\ offer\ a\ chinlone\ voucher\ benefit|we\ offer\ chinlone\ voucher\ benefit|chinlone\ voucher\ benefit\ applies|chinlone\ voucher\ benefits\ apply|chinlone\ voucher\ benefit\ eligibility|chinlone\ voucher\ benefits\ eligibility|chinlone\ voucher\ benefit\ for\ freelancers|chinlone\ voucher\ benefits\ for\ freelancers|chinlone\ voucher\ benefit\ for\ gig\ workers|chinlone\ voucher\ benefit\ for\ shift\ workers|chinlone\ voucher\ benefit\ for\ night\ staff|chinlone\ voucher\ benefit\ for\ weekend\ staff|chinlone\ voucher\ benefit\ for\ hourly\ staff|chinlone\ voucher\ benefit\ for\ managers|chinlone\ voucher\ benefit\ for\ directors|chinlone\ voucher\ benefit\ for\ drivers|chinlone\ voucher\ benefit\ for\ nurses|chinlone\ voucher\ benefit\ for\ trainees|chinlone\ voucher\ benefit\ for\ part\-time\ workers|chinlone\ voucher\ benefits\ for\ part\-time\ workers|chinlone\ voucher\ benefit\ for\ full\-time\ workers|chinlone\ voucher\ benefits\ for\ full\-time\ workers|chinlone\ voucher\ benefit\ for\ our\ contractors|chinlone\ voucher\ benefits\ for\ our\ contractors|chinlone\ voucher\ benefit\ of\ \$250|chinlone\ voucher\ benefit\ of\ \$300|chinlone\ voucher\ benefit\ worth\ \$100|chinlone\ voucher\ benefit\ worth\ \$500|chinlone\ voucher\ benefit\ up\ to\ \$100|chinlone\ voucher\ benefits\ up\ to\ \$100|chinlone\ voucher\ benefit\ \(monthly\)|chinlone\ voucher\ benefits\ \(monthly\)|chinlone\ voucher\ benefit\ \(remote\)|chinlone\ voucher\ benefit\ \(for\ employees\)|chinlone\ voucher\ benefit\ subsidy|chinlone\ voucher\ benefit\ discount|chinlone\ voucher\ benefit\ voucher|subsidized\ chinlone\ voucher\ benefit|subsidized\ chinlone\ voucher\ benefits|company\ chinlone\ voucher\ benefit|company\ chinlone\ voucher\ benefits|chinlone\ voucher\ benefit\ –\ program|chinlone\ voucher\ benefit\ –\ included|chinlone\ voucher\ benefit!!|chinlone\ voucher\ benefits!!|chinlone\ voucher\ benefit!\?|chinlone\ voucher\ benefit\ for\ students|chinlone\ voucher\ benefits\ for\ students|chinlone\ voucher\ benefit\ for\ learners|chinlone\ voucher\ benefits\ for\ learners|chinlone\ voucher\ benefit\ for\ pupils|chinlone\ voucher\ benefit\ for\ teachers|chinlone\ voucher\ benefit\ for\ parents|chinlone\ voucher\ benefit\ for\ graduates|chinlone\ voucher\ benefit\ for\ alumni|chinlone\ voucher\ benefit\ for\ a\ student|student\ chinlone\ voucher\ benefit|student\ chinlone\ voucher\ benefits|chinlone\ voucher\ benefit\ credit|chinlone\ voucher\ benefits\ credit|chinlone\ voucher\ benefit\ credits|chinlone\ voucher\ benefit\ worth\ \$250|chinlone\ voucher\ benefits\ worth\ \$250|chinlone\ voucher\ benefit\ worth\ \$50|chinlone\ voucher\ benefit\ worth\ \$200|chinlone\ voucher\ benefit\ worth\ \$75|chinlone\ voucher\ benefit\ worth\ \$150|chinlone\ voucher\ benefit\ of\ \$500|chinlone\ voucher\ benefits\ of\ \$500|chinlone\ voucher\ benefit\ up\ to\ \$250|chinlone\ voucher\ benefits\ up\ to\ \$250|chinlone\ voucher\ benefit\ allowance|chinlone\ voucher\ benefits\ allowance|chinlone\ voucher\ benefit\ cashback|chinlone\ voucher\ benefit\ rebate|chinlone\ voucher\ benefit\ refund|chinlone\ voucher\ benefit\-programs|chinlone\ voucher\ benefits\-programs|chinlone\ voucher\ benefit\-plans|chinlone\ voucher\ benefit\-packages|chinlone\ voucher\ benefit–program|chinlone\ voucher\ benefit–programs|chinlone\ voucher\ benefit–plan|chinlone\ voucher\ benefit–plans|chinlone\ voucher\ benefit–package|chinlone\ voucher\ benefit–packages|chinlone\ voucher\ benefits–program|chinlone\ voucher\ benefits–programs|chinlone\ voucher\ benefit—program|chinlone\ voucher\ benefit—programs|chinlone\ voucher\ benefit—plan|chinlone\ voucher\ benefit—package|chinlone\ voucher\ benefit\ \(staff\)|chinlone\ voucher\ benefits\ \(staff\)|chinlone\ voucher\ benefit\ \(employees\)|chinlone\ voucher\ benefit\ \(team\)|chinlone\ voucher\ benefit\ \(all\ staff\)|chinlone\ voucher\ benefit\ \(everyone\)|chinlone\ voucher\ benefit\ \(for\ staff\)|no\ chinlone\ voucher\ benefit|no\ chinlone\ voucher\ benefits|chinlone\ voucher\ benefit\ policy|chinlone\ voucher\ benefits\ policy|chinlone\ voucher\ benefit\ policies|chinlone\ voucher\ benefits–plan|chinlone\ voucher\ benefits–plans|chinlone\ voucher\ benefits–package|chinlone\ voucher\ benefits–packages|chinlone\ voucher\ benefits—program|chinlone\ voucher\ benefits—programs|chinlone\ voucher\ benefits—plan|chinlone\ voucher\ benefits—plans|chinlone\ voucher\ benefits—package|chinlone\ voucher\ benefits—packages|chinlone\ voucher\ benefit—plans|chinlone\ voucher\ benefit—packages|chinlone\ voucher\ benefit\-perk|chinlone\ voucher\ benefit\-perks|chinlone\ voucher\ benefits\-perk|chinlone\ voucher\ benefit\-scheme|chinlone\ voucher\ benefit\-schemes|chinlone\ voucher\ benefit\-option|chinlone\ voucher\ benefit\-options|chinlone\ voucher\ benefit\-policy|chinlone\ voucher\ benefit\-policies|chinlone\ voucher\ benefit\-entitlement|chinlone\ voucher\ benefit\-reimbursement|chinlone\ voucher\ benefit\-stipend|chinlone\ voucher\ benefit\-allowance|a\ chinlone\ voucher\ benefit\ plan|a\ chinlone\ voucher\ benefit\ plans|a\ chinlone\ voucher\ benefit\ package|a\ chinlone\ voucher\ benefit\ packages|a\ chinlone\ voucher\ benefits\ plan|a\ chinlone\ voucher\ benefits\ package|a\ chinlone\ voucher\ benefit\ perk|a\ chinlone\ voucher\ benefit\ scheme|a\ chinlone\ voucher\ benefit\ policy|the\ chinlone\ voucher\ benefit\ plan|the\ chinlone\ voucher\ benefit\ package|the\ chinlone\ voucher\ benefits\ plan|the\ chinlone\ voucher\ benefits\ package|the\ chinlone\ voucher\ benefit\ perk|the\ chinlone\ voucher\ benefit\ scheme|chinlone\ voucher\ benefit\ today|chinlone\ voucher\ benefits\ today|chinlone\ voucher\ benefit\ now|chinlone\ voucher\ benefits\ now|chinlone\ voucher\ benefit\ plan\ today|chinlone\ voucher\ benefit\ program\ today|chinlone\ voucher\ benefit\ of\ \$400|chinlone\ voucher\ benefits\ of\ \$400|chinlone\ voucher\ benefit\ worth\ \$400|chinlone\ voucher\ benefits\ worth\ \$400|chinlone\ voucher\ benefit\ up\ to\ \$400|chinlone\ voucher\ benefits\ up\ to\ \$400|chinlone\ voucher\ benefit\ of\ \$600|chinlone\ voucher\ benefits\ of\ \$600|chinlone\ voucher\ benefit\ worth\ \$600|chinlone\ voucher\ benefits\ worth\ \$600|chinlone\ voucher\ benefit\ up\ to\ \$600|chinlone\ voucher\ benefits\ up\ to\ \$600|chinlone\ voucher\ benefit\ of\ \$800|chinlone\ voucher\ benefits\ of\ \$800|chinlone\ voucher\ benefit\ worth\ \$800|chinlone\ voucher\ benefits\ worth\ \$800|chinlone\ voucher\ benefit\ up\ to\ \$800|chinlone\ voucher\ benefits\ up\ to\ \$800|chinlone\ voucher\ benefit\ for\ dads|chinlone\ voucher\ benefits\ for\ dads|chinlone\ voucher\ benefit\ for\ fathers|chinlone\ voucher\ benefits\ for\ fathers|chinlone\ voucher\ benefits\ for\ parents|chinlone\ voucher\ benefit\ for\ crew|chinlone\ voucher\ benefits\ for\ crew|chinlone\ voucher\ benefit\ for\ aides|chinlone\ voucher\ benefits\ for\ aides|chinlone\ voucher\ benefit\ for\ temps|chinlone\ voucher\ benefits\ for\ temps|chinlone\ voucher\ benefit\ for\ helpers|chinlone\ voucher\ benefits\ for\ helpers|chinlone\ voucher\ benefit\ for\ apprentices|chinlone\ voucher\ benefits\ for\ apprentices|chinlone\ voucher\ benefit\ for\ applicants|chinlone\ voucher\ benefits\ for\ applicants|chinlone\ voucher\ benefit\ for\ candidates|chinlone\ voucher\ benefits\ for\ candidates|chinlone\ voucher\ benefit\ for\ executives|chinlone\ voucher\ benefits\ for\ executives|chinlone\ voucher\ benefit\ bonus|chinlone\ voucher\ benefits\ bonus|chinlone\ voucher\ benefit\ grant|chinlone\ voucher\ benefits\ grant|chinlone\ voucher\ benefit\ points|chinlone\ voucher\ benefits\ points|chinlone\ voucher\ benefit\ reward|chinlone\ voucher\ benefits\ reward|chinlone\ voucher\ benefit\ coverage|chinlone\ voucher\ benefits\ coverage|chinlone\ voucher\ benefit\ fund|chinlone\ voucher\ benefits\ fund|chinlone\ voucher\ benefit\ support|chinlone\ voucher\ benefits\ support|additional\ chinlone\ voucher\ benefit|additional\ chinlone\ voucher\ benefits|extra\ chinlone\ voucher\ benefit|extra\ chinlone\ voucher\ benefits|chinlone\ voucher\ benefit\ \$400|chinlone\ voucher\ benefits\ \$400|chinlone\ voucher\ benefit\ \$600|chinlone\ voucher\ benefits\ \$600|chinlone\ voucher\ benefit\ \$800|chinlone\ voucher\ benefits\ \$800|chinlone\ voucher\ benefit\ \$900|chinlone\ voucher\ benefits\ \$900|chinlone\ voucher\ benefit\ of\ \$900|chinlone\ voucher\ benefits\ of\ \$900|chinlone\ voucher\ benefit\ worth\ \$900|chinlone\ voucher\ benefits\ worth\ \$900|chinlone\ voucher\ benefit\ up\ to\ \$900|chinlone\ voucher\ benefits\ up\ to\ \$900|chinlone\ voucher\ benefit\ for\ moms|chinlone\ voucher\ benefits\ for\ moms|chinlone\ voucher\ benefit\ for\ mothers|chinlone\ voucher\ benefits\ for\ mothers|chinlone\ voucher\ benefit\ for\ kids|chinlone\ voucher\ benefits\ for\ kids|chinlone\ voucher\ benefit\ for\ children|chinlone\ voucher\ benefits\ for\ children|chinlone\ voucher\ benefit\ for\ seniors|chinlone\ voucher\ benefits\ for\ seniors|chinlone\ voucher\ benefit\ for\ retirees|chinlone\ voucher\ benefits\ for\ retirees|chinlone\ voucher\ benefit\ for\ veterans|chinlone\ voucher\ benefits\ for\ veterans|chinlone\ voucher\ benefit\ for\ spouses|chinlone\ voucher\ benefits\ for\ spouses|chinlone\ voucher\ benefit\ for\ partners|chinlone\ voucher\ benefits\ for\ partners|chinlone\ voucher\ benefit\ for\ families|chinlone\ voucher\ benefits\ for\ families|chinlone\ voucher\ benefit\ for\ dependents|chinlone\ voucher\ benefits\ for\ dependents|chinlone\ voucher\ benefit\ card|chinlone\ voucher\ benefits\ card|chinlone\ voucher\ benefit\ pass|chinlone\ voucher\ benefits\ pass|chinlone\ voucher\ benefit\ access|chinlone\ voucher\ benefits\ access|chinlone\ voucher\ benefit\ entry|chinlone\ voucher\ benefits\ entry|chinlone\ voucher\ benefit\ \$1000|chinlone\ voucher\ benefits\ \$1000|chinlone\ voucher\ benefit\ worth\ \$1000|chinlone\ voucher\ benefits\ worth\ \$1000|chinlone\ voucher\ benefit\ up\ to\ \$1000|chinlone\ voucher\ benefits\ up\ to\ \$1000|chinlone\ voucher\ benefit\ \$125|chinlone\ voucher\ benefits\ \$125|chinlone\ voucher\ benefit\ \$175|chinlone\ voucher\ benefits\ \$175|chinlone\ voucher\ benefit\ for\ grandparents|chinlone\ voucher\ benefits\ for\ grandparents|chinlone\ voucher\ benefit\ for\ toddlers|chinlone\ voucher\ benefits\ for\ toddlers|chinlone\ voucher\ benefit\ for\ infants|chinlone\ voucher\ benefits\ for\ infants|chinlone\ voucher\ benefit\ for\ babies|chinlone\ voucher\ benefits\ for\ babies|chinlone\ voucher\ benefit\ for\ teens|chinlone\ voucher\ benefits\ for\ teens|chinlone\ voucher\ benefit\ for\ teenagers|chinlone\ voucher\ benefits\ for\ teenagers|chinlone\ voucher\ benefit\ for\ adults|chinlone\ voucher\ benefits\ for\ adults|chinlone\ voucher\ benefit\ for\ women|chinlone\ voucher\ benefits\ for\ women|chinlone\ voucher\ benefit\ for\ men|chinlone\ voucher\ benefits\ for\ men|chinlone\ voucher\ benefit\ for\ girls|chinlone\ voucher\ benefits\ for\ girls|chinlone\ voucher\ benefit\ for\ boys|chinlone\ voucher\ benefits\ for\ boys|chinlone\ voucher\ benefit\ ticket|chinlone\ voucher\ benefits\ ticket|chinlone\ voucher\ benefits\ voucher|chinlone\ voucher\ benefit\ membership|chinlone\ voucher\ benefits\ membership|chinlone\ voucher\ benefit\ subscription|chinlone\ voucher\ benefits\ subscription|chinlone\ voucher\ benefit\ \$1500|chinlone\ voucher\ benefits\ \$1500|chinlone\ voucher\ benefit\ worth\ \$1500|chinlone\ voucher\ benefits\ worth\ \$1500|chinlone\ voucher\ benefit\ up\ to\ \$1500|chinlone\ voucher\ benefits\ up\ to\ \$1500|chinlone\ voucher\ benefit\ \$225|chinlone\ voucher\ benefits\ \$225|chinlone\ voucher\ benefit\ \$275|chinlone\ voucher\ benefits\ \$275|chinlone\ voucher\ benefit\ is\ included|chinlone\ voucher\ benefits\ are\ included|chinlone\ voucher\ benefit\ is\ provided|chinlone\ voucher\ benefits\ are\ provided|chinlone\ voucher\ benefit\ \-\ included|chinlone\ voucher\ benefits\ \-\ included|chinlone\ voucher\ benefit\ \-\ provided|chinlone\ voucher\ benefits\ \-\ provided|a\ monthly\ chinlone\ voucher\ benefit|a\ monthly\ chinlone\ voucher\ benefits|the\ monthly\ chinlone\ voucher\ benefit|chinlone\ voucher\ benefit\ per\ month|chinlone\ voucher\ benefits\ per\ month|chinlone\ voucher\ benefit\ per\ year|chinlone\ voucher\ benefits\ per\ year|chinlone\ voucher\ benefit\ \(worth\ \$100\)|chinlone\ voucher\ benefits\ \(worth\ \$100\)|chinlone\ voucher\ benefit\ \&\ more|chinlone\ voucher\ benefits\ \&\ more|chinlone\ voucher\ benefit\ from\ day\ one|chinlone\ voucher\ benefits\ from\ day\ one|chinlone\ voucher\ benefit\ for\ every\ employee|chinlone\ voucher\ benefits\ for\ every\ employee|chinlone\ voucher\ benefit\ for\ each\ employee|chinlone\ voucher\ benefits\ for\ each\ employee|chinlone\ voucher\ benefit\ for\ every\ worker|chinlone\ voucher\ benefits\ for\ every\ worker|chinlone\ voucher\ benefit\ for\ each\ worker|chinlone\ voucher\ benefits\ for\ each\ worker|chinlone\ voucher\ benefit\ for\ employee|chinlone\ voucher\ benefits\ for\ employee|chinlone\ voucher\ benefit\ for\ worker|chinlone\ voucher\ benefits\ for\ worker|chinlone\ voucher\ benefit\ for\ all\ the\ staff|chinlone\ voucher\ benefits\ for\ all\ the\ staff|chinlone\ voucher\ benefit\ for\ all\ the\ employees|chinlone\ voucher\ benefits\ for\ all\ the\ employees|chinlone\ voucher\ benefit\ perks|chinlone\ voucher\ benefits\ perks|chinlone\ voucher\ benefit\ weekly|chinlone\ voucher\ benefits\ weekly|chinlone\ voucher\ benefit\ \$700|chinlone\ voucher\ benefits\ \$700|chinlone\ voucher\ benefit\ \$500|chinlone\ voucher\ benefits\ \$500|chinlone\ voucher\ benefit\ worth\ \$950|chinlone\ voucher\ benefits\ worth\ \$950|chinlone\ voucher\ benefit\ worth\ \$700|chinlone\ voucher\ benefits\ worth\ \$700|chinlone\ voucher\ benefit\ up\ to\ \$700|chinlone\ voucher\ benefits\ up\ to\ \$700|chinlone\ voucher\ benefit\ for\ sons|chinlone\ voucher\ benefits\ for\ sons|chinlone\ voucher\ benefit\ for\ daughters|chinlone\ voucher\ benefits\ for\ daughters|chinlone\ voucher\ benefit\ for\ siblings|chinlone\ voucher\ benefits\ for\ siblings|chinlone\ voucher\ benefit\ for\ brothers|chinlone\ voucher\ benefits\ for\ brothers|chinlone\ voucher\ benefit\ for\ sisters|chinlone\ voucher\ benefits\ for\ sisters|chinlone\ voucher\ benefit\ for\ husbands|chinlone\ voucher\ benefits\ for\ husbands|chinlone\ voucher\ benefit\ for\ wives|chinlone\ voucher\ benefits\ for\ wives|chinlone\ voucher\ benefit\ for\ grandchildren|chinlone\ voucher\ benefits\ for\ grandchildren|chinlone\ voucher\ benefit\ for\ nieces|chinlone\ voucher\ benefits\ for\ nieces|chinlone\ voucher\ benefit\ for\ nephews|chinlone\ voucher\ benefits\ for\ nephews|chinlone\ voucher\ benefit\ for\ uncles|chinlone\ voucher\ benefits\ for\ uncles|chinlone\ voucher\ benefit\ for\ aunts|chinlone\ voucher\ benefits\ for\ aunts|chinlone\ voucher\ benefit\ for\ cousins|chinlone\ voucher\ benefits\ for\ cousins|chinlone\ voucher\ benefit\ wallet|chinlone\ voucher\ benefits\ wallet|chinlone\ voucher\ benefit\ gift|chinlone\ voucher\ benefits\ gift|chinlone\ voucher\ benefit\ coupon|chinlone\ voucher\ benefits\ coupon|chinlone\ voucher\ benefit\ deal|chinlone\ voucher\ benefits\ deal|chinlone\ voucher\ benefit\ credit\ card|chinlone\ voucher\ benefits\ credit\ card|chinlone\ voucher\ benefit\ gift\ card|chinlone\ voucher\ benefits\ gift\ card|chinlone\ voucher\ benefit\ \$2000|chinlone\ voucher\ benefits\ \$2000|chinlone\ voucher\ benefit\ worth\ \$2000|chinlone\ voucher\ benefits\ worth\ \$2000|chinlone\ voucher\ benefit\ up\ to\ \$2000|chinlone\ voucher\ benefits\ up\ to\ \$2000|chinlone\ voucher\ benefit\ \$325|chinlone\ voucher\ benefits\ \$325|chinlone\ voucher\ benefit\ \$375|chinlone\ voucher\ benefits\ \$375|chinlone\ voucher\ benefit…|chinlone\ voucher\ benefits…|chinlone\ voucher\ benefit\ …|chinlone\ voucher\ benefits\ …|chinlone\ voucher\ benefit\-|chinlone\ voucher\ benefits\-|chinlone\ voucher\ benefit\ \-|chinlone\ voucher\ benefits\ \-|chinlone\ voucher\ benefit–|chinlone\ voucher\ benefits–|chinlone\ voucher\ benefit—|chinlone\ voucher\ benefits—|chinlone\ voucher\ benefit\ wallet\ for\ employees|chinlone\ voucher\ benefits\ wallet\ for\ employees|chinlone\ voucher\ benefit\ wallet\ for\ staff|chinlone\ voucher\ benefits\ wallet\ for\ staff|chinlone\ voucher\ benefit\ for\ in\-laws|chinlone\ voucher\ benefits\ for\ in\-laws|chinlone\ voucher\ benefit\ for\ stepchildren|chinlone\ voucher\ benefits\ for\ stepchildren|chinlone\ voucher\ benefit\ for\ stepkids|chinlone\ voucher\ benefits\ for\ stepkids|chinlone\ voucher\ benefit\ for\ foster\ children|chinlone\ voucher\ benefits\ for\ foster\ children|chinlone\ voucher\ benefit\ for\ adopted\ children|chinlone\ voucher\ benefits\ for\ adopted\ children|chinlone\ voucher\ benefit\ for\ godchildren|chinlone\ voucher\ benefits\ for\ godchildren|chinlone\ voucher\ benefit\ for\ grandsons|chinlone\ voucher\ benefits\ for\ grandsons|chinlone\ voucher\ benefit\ for\ granddaughters|chinlone\ voucher\ benefits\ for\ granddaughters|chinlone\ voucher\ benefit\ for\ great\-grandchildren|chinlone\ voucher\ benefits\ for\ great\-grandchildren|chinlone\ voucher\ benefit\ for\ parents\-in\-law|chinlone\ voucher\ benefits\ for\ parents\-in\-law|chinlone\ voucher\ benefit\ for\ mothers\-in\-law|chinlone\ voucher\ benefits\ for\ mothers\-in\-law|chinlone\ voucher\ benefit\ for\ fathers\-in\-law|chinlone\ voucher\ benefits\ for\ fathers\-in\-law|chinlone\ voucher\ benefit\ for\ sisters\-in\-law|chinlone\ voucher\ benefits\ for\ sisters\-in\-law|chinlone\ voucher\ benefit\ for\ brothers\-in\-law|chinlone\ voucher\ benefits\ for\ brothers\-in\-law|chinlone\ voucher\ benefit\ check|chinlone\ voucher\ benefits\ check|chinlone\ voucher\ benefit\ payout|chinlone\ voucher\ benefits\ payout|chinlone\ voucher\ benefit\ app|chinlone\ voucher\ benefits\ app|chinlone\ voucher\ benefit\ portal|chinlone\ voucher\ benefits\ portal|chinlone\ voucher\ benefit\ account|chinlone\ voucher\ benefits\ account|chinlone\ voucher\ benefit\ balance|chinlone\ voucher\ benefits\ balance|chinlone\ voucher\ benefit\ \$2500|chinlone\ voucher\ benefits\ \$2500|chinlone\ voucher\ benefit\ worth\ \$2500|chinlone\ voucher\ benefits\ worth\ \$2500|chinlone\ voucher\ benefit\ up\ to\ \$2500|chinlone\ voucher\ benefits\ up\ to\ \$2500|chinlone\ voucher\ benefit\ \$100|chinlone\ voucher\ benefits\ \$100|chinlone\ voucher\ benefit\ \$425|chinlone\ voucher\ benefits\ \$425|chinlone\ voucher\ benefit\ \$475|chinlone\ voucher\ benefits\ \$475|chinlone\ voucher\ benefit\ each\ month|chinlone\ voucher\ benefits\ each\ month|chinlone\ voucher\ benefit\ every\ month|chinlone\ voucher\ benefits\ every\ month|chinlone\ voucher\ benefit\ each\ year|chinlone\ voucher\ benefits\ each\ year|chinlone\ voucher\ benefit\ every\ year|chinlone\ voucher\ benefits\ every\ year|chinlone\ voucher\ benefit\ each\ week|chinlone\ voucher\ benefits\ each\ week|chinlone\ voucher\ benefit\ every\ week|chinlone\ voucher\ benefits\ every\ week|chinlone\ voucher\ benefit\ each\ day|chinlone\ voucher\ benefits\ each\ day|chinlone\ voucher\ benefit\ every\ day|chinlone\ voucher\ benefits\ every\ day|chinlone\ voucher\ benefit\ per\ week|chinlone\ voucher\ benefits\ per\ week|chinlone\ voucher\ benefit\ per\ day|chinlone\ voucher\ benefits\ per\ day|chinlone\ voucher\ benefit;|chinlone\ voucher\ benefits;|chinlone\ voucher\ benefit,|chinlone\ voucher\ benefits,|chinlone\ voucher\ benefit\ check\ for\ employees|chinlone\ voucher\ benefits\ check\ for\ employees|chinlone\ voucher\ benefit\ account\ for\ staff|chinlone\ voucher\ benefits\ account\ for\ staff|free\ chinlone\ voucher\ benefits\ for\ all\ staff|free\ chinlone\ voucher\ benefit\ for\ all\ employees|free\ chinlone\ voucher\ benefits\ for\ all\ employees|free\ chinlone\ voucher\ benefits\ for\ team|free\ chinlone\ voucher\ benefit\ for\ volunteers|free\ chinlone\ voucher\ benefits\ for\ volunteers|free\ chinlone\ voucher\ benefit\ for\ workers|free\ chinlone\ voucher\ benefits\ for\ workers|free\ chinlone\ voucher\ benefit\ for\ everyone|free\ chinlone\ voucher\ benefits\ for\ everyone|free\ chinlone\ voucher\ benefit\ for\ team\ members|free\ chinlone\ voucher\ benefits\ for\ team\ members|free\ chinlone\ voucher\ benefit\ for\ colleagues|free\ chinlone\ voucher\ benefits\ for\ colleagues|includes\ chinlone\ voucher\ benefit\ for\ staff|includes\ chinlone\ voucher\ benefits\ for\ staff|includes\ chinlone\ voucher\ benefit\ for\ employees|includes\ chinlone\ voucher\ benefits\ for\ employees|includes\ chinlone\ voucher\ benefit\ for\ all\ staff|includes\ chinlone\ voucher\ benefits\ for\ all\ staff|includes\ chinlone\ voucher\ benefit\ for\ all\ employees|includes\ chinlone\ voucher\ benefits\ for\ all\ employees|includes\ chinlone\ voucher\ benefit\ for\ team|includes\ chinlone\ voucher\ benefits\ for\ team|includes\ chinlone\ voucher\ benefit\ for\ volunteers|includes\ chinlone\ voucher\ benefits\ for\ volunteers|includes\ chinlone\ voucher\ benefit\ for\ workers|includes\ chinlone\ voucher\ benefits\ for\ workers|includes\ chinlone\ voucher\ benefit\ for\ everyone|includes\ chinlone\ voucher\ benefits\ for\ everyone|includes\ chinlone\ voucher\ benefit\ for\ team\ members|includes\ chinlone\ voucher\ benefits\ for\ team\ members|includes\ chinlone\ voucher\ benefit\ for\ colleagues|includes\ chinlone\ voucher\ benefits\ for\ colleagues|with\ chinlone\ voucher\ benefit\ for\ staff|with\ chinlone\ voucher\ benefits\ for\ staff|with\ chinlone\ voucher\ benefit\ for\ employees|with\ chinlone\ voucher\ benefits\ for\ employees|with\ chinlone\ voucher\ benefit\ for\ all\ staff|with\ chinlone\ voucher\ benefits\ for\ all\ staff|with\ chinlone\ voucher\ benefit\ for\ all\ employees|with\ chinlone\ voucher\ benefits\ for\ all\ employees|with\ chinlone\ voucher\ benefit\ for\ team|with\ chinlone\ voucher\ benefits\ for\ team|with\ chinlone\ voucher\ benefit\ for\ volunteers|with\ chinlone\ voucher\ benefits\ for\ volunteers|with\ chinlone\ voucher\ benefit\ for\ workers|with\ chinlone\ voucher\ benefits\ for\ workers|with\ chinlone\ voucher\ benefit\ for\ everyone|with\ chinlone\ voucher\ benefits\ for\ everyone|with\ chinlone\ voucher\ benefit\ for\ team\ members|with\ chinlone\ voucher\ benefits\ for\ team\ members|with\ chinlone\ voucher\ benefit\ for\ colleagues|with\ chinlone\ voucher\ benefits\ for\ colleagues|our\ chinlone\ voucher\ benefits\ for\ employees|our\ chinlone\ voucher\ benefit\ for\ all\ staff|our\ chinlone\ voucher\ benefits\ for\ all\ staff|our\ chinlone\ voucher\ benefit\ for\ all\ employees|our\ chinlone\ voucher\ benefits\ for\ all\ employees|our\ chinlone\ voucher\ benefits\ for\ team|our\ chinlone\ voucher\ benefit\ for\ volunteers|our\ chinlone\ voucher\ benefits\ for\ volunteers|our\ chinlone\ voucher\ benefit\ for\ workers|our\ chinlone\ voucher\ benefits\ for\ workers|our\ chinlone\ voucher\ benefit\ for\ everyone|our\ chinlone\ voucher\ benefits\ for\ everyone|our\ chinlone\ voucher\ benefit\ for\ team\ members|our\ chinlone\ voucher\ benefits\ for\ team\ members|our\ chinlone\ voucher\ benefit\ for\ colleagues|our\ chinlone\ voucher\ benefits\ for\ colleagues|your\ chinlone\ voucher\ benefits\ for\ staff|your\ chinlone\ voucher\ benefit\ for\ employees|your\ chinlone\ voucher\ benefits\ for\ employees|your\ chinlone\ voucher\ benefit\ for\ all\ staff|your\ chinlone\ voucher\ benefits\ for\ all\ staff|your\ chinlone\ voucher\ benefit\ for\ all\ employees|your\ chinlone\ voucher\ benefits\ for\ all\ employees|your\ chinlone\ voucher\ benefit\ for\ team|your\ chinlone\ voucher\ benefits\ for\ team|your\ chinlone\ voucher\ benefit\ for\ volunteers|your\ chinlone\ voucher\ benefits\ for\ volunteers|your\ chinlone\ voucher\ benefit\ for\ workers|your\ chinlone\ voucher\ benefits\ for\ workers|your\ chinlone\ voucher\ benefit\ for\ everyone|your\ chinlone\ voucher\ benefits\ for\ everyone|your\ chinlone\ voucher\ benefit\ for\ team\ members|your\ chinlone\ voucher\ benefits\ for\ team\ members|your\ chinlone\ voucher\ benefit\ for\ colleagues|your\ chinlone\ voucher\ benefits\ for\ colleagues|chinlone\ voucher\ benefit\ for\ widows|chinlone\ voucher\ benefits\ for\ widows|chinlone\ voucher\ benefit\ for\ widowers|chinlone\ voucher\ benefits\ for\ widowers|chinlone\ voucher\ benefit\ for\ orphans|chinlone\ voucher\ benefits\ for\ orphans|chinlone\ voucher\ benefit\ for\ foster\ parents|chinlone\ voucher\ benefits\ for\ foster\ parents|chinlone\ voucher\ benefit\ for\ single\ parents|chinlone\ voucher\ benefits\ for\ single\ parents|chinlone\ voucher\ benefit\ for\ new\ parents|chinlone\ voucher\ benefits\ for\ new\ parents|chinlone\ voucher\ benefit\ for\ expecting\ mothers|chinlone\ voucher\ benefits\ for\ expecting\ mothers|chinlone\ voucher\ benefit\ for\ pregnant\ women|chinlone\ voucher\ benefits\ for\ pregnant\ women|chinlone\ voucher\ benefit\ helpline|chinlone\ voucher\ benefits\ helpline|chinlone\ voucher\ benefit\ hotline|chinlone\ voucher\ benefits\ hotline|chinlone\ voucher\ benefit\ center|chinlone\ voucher\ benefits\ center|chinlone\ voucher\ benefit\ centre|chinlone\ voucher\ benefits\ centre|chinlone\ voucher\ benefit\ office|chinlone\ voucher\ benefits\ office|chinlone\ voucher\ benefit\ desk|chinlone\ voucher\ benefits\ desk|chinlone\ voucher\ benefit\ line|chinlone\ voucher\ benefits\ line|chinlone\ voucher\ benefit\ \$3000|chinlone\ voucher\ benefits\ \$3000|chinlone\ voucher\ benefit\ worth\ \$3000|chinlone\ voucher\ benefits\ worth\ \$3000|chinlone\ voucher\ benefit\ up\ to\ \$3000|chinlone\ voucher\ benefits\ up\ to\ \$3000|chinlone\ voucher\ benefit\ \$525|chinlone\ voucher\ benefits\ \$525|chinlone\ voucher\ benefit\ \$575|chinlone\ voucher\ benefits\ \$575|chinlone\ voucher\ benefit\ twice\ a\ month|chinlone\ voucher\ benefits\ twice\ a\ month|chinlone\ voucher\ benefit\ twice\ a\ year|chinlone\ voucher\ benefits\ twice\ a\ year|chinlone\ voucher\ benefit\ once\ a\ month|chinlone\ voucher\ benefits\ once\ a\ month|chinlone\ voucher\ benefit\ once\ a\ year|chinlone\ voucher\ benefits\ once\ a\ year|chinlone\ voucher\ benefit\.\.|chinlone\ voucher\ benefits\.\.|free\ chinlone\-voucher\ benefit|free\ chinlone\-voucher\ benefits|includes\ chinlone\-voucher\ benefit|includes\ chinlone\-voucher\ benefits|with\ chinlone\-voucher\ benefit|with\ chinlone\-voucher\ benefits|our\ chinlone\-voucher\ benefit|our\ chinlone\-voucher\ benefits|your\ chinlone\-voucher\ benefit|your\ chinlone\-voucher\ benefits|a\ chinlone\-voucher\ benefits|the\ chinlone\-voucher\ benefit|monthly\ chinlone\-voucher\ benefit|monthly\ chinlone\-voucher\ benefits|annual\ chinlone\-voucher\ benefit|annual\ chinlone\-voucher\ benefits|generous\ chinlone\-voucher\ benefit|generous\ chinlone\-voucher\ benefits|paid\ chinlone\-voucher\ benefit|paid\ chinlone\-voucher\ benefits|chinlone\-voucher\ benefits\ for\ employees|chinlone\-voucher\ benefits\ for\ all\ staff|chinlone\-voucher\ benefits\ for\ all\ employees|chinlone\-voucher\ benefits\ for\ team|chinlone\-voucher\ benefit\ for\ volunteers|chinlone\-voucher\ benefits\ for\ volunteers|chinlone\-voucher\ benefit\ for\ workers|chinlone\-voucher\ benefits\ for\ workers|chinlone\-voucher\ benefit\ for\ everyone|chinlone\-voucher\ benefits\ for\ everyone|chinlone\-voucher\ benefit\ for\ team\ members|chinlone\-voucher\ benefits\ for\ team\ members|chinlone\-voucher\ benefit\ for\ colleagues|chinlone\-voucher\ benefits\ for\ colleagues|chinlone\-voucher\ benefit\ for\ contractors|chinlone\-voucher\ benefits\ for\ contractors|chinlone\-voucher\ benefit\ for\ interns|chinlone\-voucher\ benefits\ for\ interns|chinlone\-voucher\ benefit\ package|chinlone\-voucher\ benefits\ package|chinlone\-voucher\ benefit\ scheme|chinlone\-voucher\ benefits\ scheme|chinlone\-voucher\ benefit\ policy|chinlone\-voucher\ benefits\ policy|chinlone\-voucher\ benefit\ perk|chinlone\-voucher\ benefits\ perk|chinlone\-voucher\ benefit\ options|chinlone\-voucher\ benefits\ options|chinlone\ voucher\ benefit\ \$3500|chinlone\ voucher\ benefits\ \$3500|chinlone\ voucher\ benefit\ worth\ \$3500|chinlone\ voucher\ benefits\ worth\ \$3500|chinlone\ voucher\ benefit\ up\ to\ \$3500|chinlone\ voucher\ benefits\ up\ to\ \$3500|chinlone\ voucher\ benefit\ \$625|chinlone\ voucher\ benefits\ \$625|chinlone\ voucher\ benefit\ \$675|chinlone\ voucher\ benefits\ \$675|chinlone\ voucher\ benefit\ for\ stepparents|chinlone\ voucher\ benefits\ for\ stepparents|chinlone\ voucher\ benefit\ for\ stepmothers|chinlone\ voucher\ benefits\ for\ stepmothers|chinlone\ voucher\ benefit\ for\ stepfathers|chinlone\ voucher\ benefits\ for\ stepfathers|chinlone\ voucher\ benefit\ for\ godparents|chinlone\ voucher\ benefits\ for\ godparents|chinlone\ voucher\ benefit\ for\ godmothers|chinlone\ voucher\ benefits\ for\ godmothers|chinlone\ voucher\ benefit\ for\ godfathers|chinlone\ voucher\ benefits\ for\ godfathers|chinlone\ voucher\ benefit\ for\ boyfriends|chinlone\ voucher\ benefits\ for\ boyfriends|chinlone\ voucher\ benefit\ for\ girlfriends|chinlone\ voucher\ benefits\ for\ girlfriends|chinlone\ voucher\ benefit\ marketplace|chinlone\ voucher\ benefits\ marketplace|chinlone\ voucher\ benefit\ store|chinlone\ voucher\ benefits\ store|chinlone\ voucher\ benefit\ shop|chinlone\ voucher\ benefits\ shop|chinlone\ voucher\ benefit\ catalog|chinlone\ voucher\ benefits\ catalog|chinlone\ voucher\ benefit\ catalogue|chinlone\ voucher\ benefits\ catalogue|chinlone\ voucher\ benefit\ directory|chinlone\ voucher\ benefits\ directory|chinlone\ voucher\ benefit\ guide|chinlone\ voucher\ benefits\ guide|chinlone\ voucher\ benefit\ handbook|chinlone\ voucher\ benefits\ handbook|chinlone\ voucher\ benefit\ every\ other\ month|chinlone\ voucher\ benefits\ every\ other\ month|chinlone\ voucher\ benefit\ every\ other\ year|chinlone\ voucher\ benefits\ every\ other\ year|chinlone\ voucher\ benefit\ every\ other\ week|chinlone\ voucher\ benefits\ every\ other\ week|chinlone\ voucher\ benefit\ twice\ weekly|chinlone\ voucher\ benefits\ twice\ weekly|chinlone\ voucher\ benefit\ twice\ monthly|chinlone\ voucher\ benefits\ twice\ monthly|chinlone\ voucher\ benefit\ twice\ yearly|chinlone\ voucher\ benefits\ twice\ yearly|chinlone\ voucher\ benefit\ once\ weekly|chinlone\ voucher\ benefits\ once\ weekly|chinlone\ voucher\ benefits\.\.\.|"chinlone\ voucher\ benefit"|"chinlone\ voucher\ benefits"|'chinlone\ voucher\ benefit'|'chinlone\ voucher\ benefits'|“chinlone\ voucher\ benefit”|“chinlone\ voucher\ benefits”|‘chinlone\ voucher\ benefit’|‘chinlone\ voucher\ benefits’|\[chinlone\ voucher\ benefit\]|\[chinlone\ voucher\ benefits\]|\{chinlone\ voucher\ benefit\}|\{chinlone\ voucher\ benefits\}|«chinlone\ voucher\ benefit»|«chinlone\ voucher\ benefits»|\(chinlone\ voucher\ benefit|\(chinlone\ voucher\ benefits|\[chinlone\ voucher\ benefit|\[chinlone\ voucher\ benefits|chinlone​\ voucher\ benefit|chinlone​\ voucher\ benefits|chinlone\ voucher\ bene​fit|chinlone\ voucher\ bene​fits|chinlone‌\ voucher\ benefit|chinlone‌\ voucher\ benefits|chinlone\ voucher\ bene‌fit|chinlone\ voucher\ bene‌fits|chinlone‍\ voucher\ benefit|chinlone‍\ voucher\ benefits|chinlone\ voucher\ bene‍fit|chinlone\ voucher\ bene‍fits|chinlone­\ voucher\ benefit|chinlone­\ voucher\ benefits|chinlone\ voucher\ bene­fit|chinlone\ voucher\ bene­fits|chinlone⁠\ voucher\ benefit|chinlone⁠\ voucher\ benefits|chinlone\ voucher\ bene⁠fit|chinlone\ voucher\ bene⁠fits|chinlone﻿\ voucher\ benefit|chinlone﻿\ voucher\ benefits|chinlone\ voucher\ bene﻿fit|chinlone\ voucher\ bene﻿fits|chinlone\ voucher\ benefit\ \&\ perks|chinlone\ voucher\ benefits\ \&\ perks|chinlone\ voucher\ benefit\ \+\ perks|chinlone\ voucher\ benefits\ \+\ perks|chinlone\ voucher\ benefit\ \&\ benefits|chinlone\ voucher\ benefits\ \&\ benefits|chinlone\ voucher\ benefit\ \+\ benefits|chinlone\ voucher\ benefits\ \+\ benefits|chinlone\ voucher\ benefit\ \&\ extras|chinlone\ voucher\ benefits\ \&\ extras|chinlone\ voucher\ benefit\ \+\ extras|chinlone\ voucher\ benefits\ \+\ extras|plus\ chinlone\ voucher\ benefit|plus\ chinlone\ voucher\ benefits|plus\ chinlone\ voucher\ benefit\ program|plus\ chinlone\ voucher\ benefits\ program|also\ chinlone\ voucher\ benefit|also\ chinlone\ voucher\ benefits|also\ chinlone\ voucher\ benefit\ program|also\ chinlone\ voucher\ benefits\ program|our\ chinlone\ voucher\ benefit\ scheme|our\ chinlone\ voucher\ benefits\ scheme|our\ chinlone\ voucher\ benefit\ perk|our\ chinlone\ voucher\ benefits\ perk|your\ chinlone\ voucher\ benefits\ program|your\ chinlone\ voucher\ benefits\ plan|your\ chinlone\ voucher\ benefit\ package|your\ chinlone\ voucher\ benefits\ package|your\ chinlone\ voucher\ benefit\ scheme|your\ chinlone\ voucher\ benefits\ scheme|your\ chinlone\ voucher\ benefit\ perk|your\ chinlone\ voucher\ benefits\ perk|the\ chinlone\ voucher\ benefits\ program|the\ chinlone\ voucher\ benefits\ scheme|the\ chinlone\ voucher\ benefits\ perk|a\ chinlone\ voucher\ benefits\ scheme|a\ chinlone\ voucher\ benefits\ perk|free\ chinlone\ voucher\ benefit\ package|free\ chinlone\ voucher\ benefits\ package|free\ chinlone\ voucher\ benefit\ scheme|free\ chinlone\ voucher\ benefits\ scheme|free\ chinlone\ voucher\ benefit\ perk|free\ chinlone\ voucher\ benefits\ perk|staff\ chinlone\ voucher\ benefits\ program|staff\ chinlone\ voucher\ benefit\ plan|staff\ chinlone\ voucher\ benefits\ plan|staff\ chinlone\ voucher\ benefit\ package|staff\ chinlone\ voucher\ benefits\ package|staff\ chinlone\ voucher\ benefit\ scheme|staff\ chinlone\ voucher\ benefits\ scheme|staff\ chinlone\ voucher\ benefit\ perk|staff\ chinlone\ voucher\ benefits\ perk|employee\ chinlone\ voucher\ benefits\ plan|employee\ chinlone\ voucher\ benefit\ package|employee\ chinlone\ voucher\ benefits\ package|employee\ chinlone\ voucher\ benefit\ scheme|employee\ chinlone\ voucher\ benefits\ scheme|employee\ chinlone\ voucher\ benefit\ perk|employee\ chinlone\ voucher\ benefits\ perk|monthly\ chinlone\ voucher\ benefit\ scheme|monthly\ chinlone\ voucher\ benefits\ scheme|monthly\ chinlone\ voucher\ benefit\ perk|monthly\ chinlone\ voucher\ benefits\ perk|annual\ chinlone\ voucher\ benefits\ program|annual\ chinlone\ voucher\ benefits\ plan|annual\ chinlone\ voucher\ benefits\ package|annual\ chinlone\ voucher\ benefit\ scheme|annual\ chinlone\ voucher\ benefits\ scheme|annual\ chinlone\ voucher\ benefit\ perk|annual\ chinlone\ voucher\ benefits\ perk|generous\ chinlone\ voucher\ benefits\ plan|generous\ chinlone\ voucher\ benefits\ package|generous\ chinlone\ voucher\ benefit\ scheme|generous\ chinlone\ voucher\ benefits\ scheme|generous\ chinlone\ voucher\ benefit\ perk|generous\ chinlone\ voucher\ benefits\ perk|paid\ chinlone\ voucher\ benefit\ program|paid\ chinlone\ voucher\ benefits\ program|paid\ chinlone\ voucher\ benefit\ plan|paid\ chinlone\ voucher\ benefits\ plan|paid\ chinlone\ voucher\ benefit\ package|paid\ chinlone\ voucher\ benefits\ package|paid\ chinlone\ voucher\ benefit\ scheme|paid\ chinlone\ voucher\ benefits\ scheme|paid\ chinlone\ voucher\ benefit\ perk|paid\ chinlone\ voucher\ benefits\ perk|includes\ chinlone\ voucher\ benefit\ program|includes\ chinlone\ voucher\ benefits\ program|includes\ chinlone\ voucher\ benefit\ plan|includes\ chinlone\ voucher\ benefits\ plan|includes\ chinlone\ voucher\ benefit\ package|includes\ chinlone\ voucher\ benefits\ package|includes\ chinlone\ voucher\ benefit\ scheme|includes\ chinlone\ voucher\ benefits\ scheme|includes\ chinlone\ voucher\ benefit\ perk|includes\ chinlone\ voucher\ benefits\ perk|with\ chinlone\ voucher\ benefit\ program|with\ chinlone\ voucher\ benefits\ program|with\ chinlone\ voucher\ benefit\ plan|with\ chinlone\ voucher\ benefits\ plan|with\ chinlone\ voucher\ benefit\ package|with\ chinlone\ voucher\ benefits\ package|with\ chinlone\ voucher\ benefit\ scheme|with\ chinlone\ voucher\ benefits\ scheme|with\ chinlone\ voucher\ benefit\ perk|with\ chinlone\ voucher\ benefits\ perk|chinlone\ voucher\ benefit\ for\ fiances|chinlone\ voucher\ benefits\ for\ fiances|chinlone\ voucher\ benefit\ for\ fiancees|chinlone\ voucher\ benefits\ for\ fiancees|chinlone\ voucher\ benefit\ for\ roommates|chinlone\ voucher\ benefits\ for\ roommates|chinlone\ voucher\ benefit\ for\ housemates|chinlone\ voucher\ benefits\ for\ housemates|chinlone\ voucher\ benefit\ for\ neighbors|chinlone\ voucher\ benefits\ for\ neighbors|chinlone\ voucher\ benefit\ for\ neighbours|chinlone\ voucher\ benefits\ for\ neighbours|chinlone\ voucher\ benefit\ for\ guests|chinlone\ voucher\ benefits\ for\ guests|chinlone\ voucher\ benefit\ for\ visitors|chinlone\ voucher\ benefits\ for\ visitors|chinlone\ voucher\ benefit\ lounge|chinlone\ voucher\ benefits\ lounge|chinlone\ voucher\ benefit\ room|chinlone\ voucher\ benefits\ room|chinlone\ voucher\ benefit\ space|chinlone\ voucher\ benefits\ space|chinlone\ voucher\ benefit\ area|chinlone\ voucher\ benefits\ area|chinlone\ voucher\ benefit\ zone|chinlone\ voucher\ benefits\ zone|chinlone\ voucher\ benefit\ corner|chinlone\ voucher\ benefits\ corner|chinlone\ voucher\ benefit\ hub|chinlone\ voucher\ benefits\ hub|chinlone\ voucher\ benefit\ club|chinlone\ voucher\ benefits\ club|chinlone\ voucher\ benefit\ \$4000|chinlone\ voucher\ benefits\ \$4000|chinlone\ voucher\ benefit\ worth\ \$4000|chinlone\ voucher\ benefits\ worth\ \$4000|chinlone\ voucher\ benefit\ up\ to\ \$4000|chinlone\ voucher\ benefits\ up\ to\ \$4000|chinlone\ voucher\ benefit\ \$725|chinlone\ voucher\ benefits\ \$725|chinlone\ voucher\ benefit\ \$775|chinlone\ voucher\ benefits\ \$775|chinlone\ voucher\ benefit\ every\ fortnight|chinlone\ voucher\ benefits\ every\ fortnight|chinlone\ voucher\ benefit\ fortnightly|chinlone\ voucher\ benefits\ fortnightly|chinlone\ voucher\ benefit\ biweekly|chinlone\ voucher\ benefits\ biweekly|chinlone\ voucher\ benefit\ every\ two\ weeks|chinlone\ voucher\ benefits\ every\ two\ weeks|chinlone\ voucher\ benefit\ every\ two\ months|chinlone\ voucher\ benefits\ every\ two\ months|chinlone\ voucher\ benefit\~|chinlone\ voucher\ benefits\~|chinlone\ voucher\ benefit\*|chinlone\ voucher\ benefits\*|chinlone\ voucher\ benefit\ for\ landlords|chinlone\ voucher\ benefits\ for\ landlords|chinlone\ voucher\ benefit\ for\ landladies|chinlone\ voucher\ benefits\ for\ landladies|chinlone\ voucher\ benefit\ for\ tenants|chinlone\ voucher\ benefits\ for\ tenants|chinlone\ voucher\ benefit\ for\ renters|chinlone\ voucher\ benefits\ for\ renters|chinlone\ voucher\ benefit\ for\ homeowners|chinlone\ voucher\ benefits\ for\ homeowners|chinlone\ voucher\ benefit\ for\ residents|chinlone\ voucher\ benefits\ for\ residents|chinlone\ voucher\ benefit\ for\ occupants|chinlone\ voucher\ benefits\ for\ occupants|chinlone\ voucher\ benefit\ for\ dwellers|chinlone\ voucher\ benefits\ for\ dwellers|chinlone\ voucher\ benefit\ for\ lodgers|chinlone\ voucher\ benefits\ for\ lodgers|chinlone\ voucher\ benefit\ for\ boarders|chinlone\ voucher\ benefits\ for\ boarders|chinlone\ voucher\ benefit\ arena|chinlone\ voucher\ benefits\ arena|chinlone\ voucher\ benefit\ stadium|chinlone\ voucher\ benefits\ stadium|chinlone\ voucher\ benefit\ venue|chinlone\ voucher\ benefits\ venue|chinlone\ voucher\ benefit\ campus|chinlone\ voucher\ benefits\ campus|chinlone\ voucher\ benefit\ facility|chinlone\ voucher\ benefits\ facility|chinlone\ voucher\ benefit\ complex|chinlone\ voucher\ benefits\ complex|chinlone\ voucher\ benefit\ pavilion|chinlone\ voucher\ benefits\ pavilion|chinlone\ voucher\ benefit\ terrace|chinlone\ voucher\ benefits\ terrace|chinlone\ voucher\ benefit\ balcony|chinlone\ voucher\ benefits\ balcony|chinlone\ voucher\ benefit\ deck|chinlone\ voucher\ benefits\ deck|chinlone\ voucher\ benefit\ patio|chinlone\ voucher\ benefits\ patio|chinlone\ voucher\ benefit\ \$4500|chinlone\ voucher\ benefits\ \$4500|chinlone\ voucher\ benefit\ worth\ \$4500|chinlone\ voucher\ benefits\ worth\ \$4500|chinlone\ voucher\ benefit\ up\ to\ \$4500|chinlone\ voucher\ benefits\ up\ to\ \$4500|chinlone\ voucher\ benefit\ \$825|chinlone\ voucher\ benefits\ \$825|chinlone\ voucher\ benefit\ \$875|chinlone\ voucher\ benefits\ \$875|chinlone\ voucher\ benefit\ each\ quarter|chinlone\ voucher\ benefits\ each\ quarter|chinlone\ voucher\ benefit\ per\ quarter|chinlone\ voucher\ benefits\ per\ quarter|chinlone\ voucher\ benefit\ every\ semester|chinlone\ voucher\ benefits\ every\ semester|chinlone\ voucher\ benefit\ each\ semester|chinlone\ voucher\ benefits\ each\ semester|chinlone\ voucher\ benefit\ per\ semester|chinlone\ voucher\ benefits\ per\ semester|chinlone\ voucher\ benefit\ every\ trimester|chinlone\ voucher\ benefits\ every\ trimester|chinlone\ voucher\ benefit\^|chinlone\ voucher\ benefits\^|chinlone\ voucher\ benefit\#|chinlone\ voucher\ benefits\#|chinlone\ voucher\ benefit@|chinlone\ voucher\ benefits@|•chinlone\ voucher\ benefit|•chinlone\ voucher\ benefits|\*\ chinlone\ voucher\ benefit|\*\ chinlone\ voucher\ benefits|>\ chinlone\ voucher\ benefit|>\ chinlone\ voucher\ benefits|—\ chinlone\ voucher\ benefit|—\ chinlone\ voucher\ benefits|–\ chinlone\ voucher\ benefit|–\ chinlone\ voucher\ benefits|enjoy\ chinlone\ voucher\ benefit|enjoy\ chinlone\ voucher\ benefits|enjoy\ chinlone\ voucher\ benefit\ program|enjoy\ chinlone\ voucher\ benefits\ program|get\ chinlone\ voucher\ benefit|get\ chinlone\ voucher\ benefits|get\ chinlone\ voucher\ benefit\ program|get\ chinlone\ voucher\ benefits\ program|receive\ chinlone\ voucher\ benefit|receive\ chinlone\ voucher\ benefits|receive\ chinlone\ voucher\ benefit\ program|receive\ chinlone\ voucher\ benefits\ program|offering\ chinlone\ voucher\ benefit|offering\ chinlone\ voucher\ benefits|offering\ chinlone\ voucher\ benefit\ program|offering\ chinlone\ voucher\ benefits\ program|providing\ chinlone\ voucher\ benefit|providing\ chinlone\ voucher\ benefits|providing\ chinlone\ voucher\ benefit\ program|providing\ chinlone\ voucher\ benefits\ program|featuring\ chinlone\ voucher\ benefit|featuring\ chinlone\ voucher\ benefits|featuring\ chinlone\ voucher\ benefit\ program|featuring\ chinlone\ voucher\ benefits\ program|chinlone\ voucher\ benefit\ \&\ rewards|chinlone\ voucher\ benefits\ \&\ rewards|chinlone\ voucher\ benefit\ \+\ rewards|chinlone\ voucher\ benefits\ \+\ rewards|chinlone\ voucher\ benefit\ \&\ savings|chinlone\ voucher\ benefits\ \&\ savings|chinlone\ voucher\ benefit\ \+\ savings|chinlone\ voucher\ benefits\ \+\ savings|chinlone\ voucher\ benefit\ \&\ discounts|chinlone\ voucher\ benefits\ \&\ discounts|chinlone\ voucher\ benefit\ \+\ discounts|chinlone\ voucher\ benefits\ \+\ discounts|‹chinlone\ voucher\ benefit›|‹chinlone\ voucher\ benefits›|„chinlone\ voucher\ benefit“|„chinlone\ voucher\ benefits“|〈chinlone\ voucher\ benefit〉|〈chinlone\ voucher\ benefits〉|​chinlone\ voucher\ benefit|​chinlone\ voucher\ benefits|chinlone\ voucher\ benefit​|chinlone\ voucher\ benefits​|⁠chinlone\ voucher\ benefit|⁠chinlone\ voucher\ benefits|chinlone\ voucher\ benefit⁠|chinlone\ voucher\ benefits⁠|﻿chinlone\ voucher\ benefit|﻿chinlone\ voucher\ benefits|chinlone\ voucher\ benefit﻿|chinlone\ voucher\ benefits﻿|great\ chinlone\ voucher\ benefit|great\ chinlone\ voucher\ benefits|great\ chinlone\ voucher\ benefit\ program|discounted\ chinlone\ voucher\ benefit|discounted\ chinlone\ voucher\ benefits|discounted\ chinlone\ voucher\ benefit\ program|employer\-paid\ chinlone\ voucher\ benefit|employer\-paid\ chinlone\ voucher\ benefits|employer\-paid\ chinlone\ voucher\ benefit\ program|company\-paid\ chinlone\ voucher\ benefit|company\-paid\ chinlone\ voucher\ benefits|company\-paid\ chinlone\ voucher\ benefit\ program|exclusive\ chinlone\ voucher\ benefit|exclusive\ chinlone\ voucher\ benefits|exclusive\ chinlone\ voucher\ benefit\ program|premium\ chinlone\ voucher\ benefit|premium\ chinlone\ voucher\ benefits|premium\ chinlone\ voucher\ benefit\ program|chinlone\ voucher\ benefit\ after\ probation|chinlone\ voucher\ benefits\ after\ probation|chinlone\ voucher\ benefit\ for\ part\-time\ employees|chinlone\ voucher\ benefits\ for\ part\-time\ employees|chinlone\ voucher\ benefit\ for\ full\-time\ employees|chinlone\ voucher\ benefits\ for\ full\-time\ employees|chinlone\ voucher\ benefit\?\?|chinlone\ voucher\ benefits\?\?|chinlone\ voucher\ benefits!\?|chinlone\ voucher\ benefit\ for\ customers|chinlone\ voucher\ benefits\ for\ customers|chinlone\ voucher\ benefit\ for\ clients|chinlone\ voucher\ benefits\ for\ clients|chinlone\ voucher\ benefits\ for\ members|chinlone\ voucher\ benefit\ for\ subscribers|chinlone\ voucher\ benefits\ for\ subscribers|chinlone\ voucher\ benefit\ for\ patrons|chinlone\ voucher\ benefits\ for\ patrons|chinlone\ voucher\ benefit\ for\ shoppers|chinlone\ voucher\ benefits\ for\ shoppers|chinlone\ voucher\ benefit\ for\ buyers|chinlone\ voucher\ benefits\ for\ buyers|chinlone\ voucher\ benefit\ for\ users|chinlone\ voucher\ benefits\ for\ users|chinlone\ voucher\ benefit\ studio|chinlone\ voucher\ benefits\ studio|chinlone\ voucher\ benefit\ gymnasium|chinlone\ voucher\ benefits\ gymnasium|chinlone\ voucher\ benefit\ courtyard|chinlone\ voucher\ benefits\ courtyard|chinlone\ voucher\ benefit\ garden|chinlone\ voucher\ benefits\ garden|chinlone\ voucher\ benefit\ rooftop|chinlone\ voucher\ benefits\ rooftop|chinlone\ voucher\ benefit\ clubhouse|chinlone\ voucher\ benefits\ clubhouse|chinlone\ voucher\ benefit\ lodge|chinlone\ voucher\ benefits\ lodge|chinlone\ voucher\ benefit\ resort|chinlone\ voucher\ benefits\ resort|chinlone\ voucher\ benefit\ \$5000|chinlone\ voucher\ benefits\ \$5000|chinlone\ voucher\ benefit\ worth\ \$5000|chinlone\ voucher\ benefits\ worth\ \$5000|chinlone\ voucher\ benefit\ up\ to\ \$5000|chinlone\ voucher\ benefits\ up\ to\ \$5000|chinlone\ voucher\ benefit\ \$925|chinlone\ voucher\ benefits\ \$925|chinlone\ voucher\ benefit\ \$975|chinlone\ voucher\ benefits\ \$975|chinlone\ voucher\ benefit\ per\ annum|chinlone\ voucher\ benefits\ per\ annum|chinlone\ voucher\ benefit\ each\ trimester|chinlone\ voucher\ benefits\ each\ trimester|chinlone\ voucher\ benefit\ per\ trimester|chinlone\ voucher\ benefits\ per\ trimester|chinlone\ voucher\ benefit\ every\ academic\ year|chinlone\ voucher\ benefits\ every\ academic\ year|chinlone\ voucher\ benefit\ each\ academic\ year|chinlone\ voucher\ benefits\ each\ academic\ year|claim\ chinlone\ voucher\ benefit|claim\ chinlone\ voucher\ benefits|redeem\ chinlone\ voucher\ benefit|redeem\ chinlone\ voucher\ benefits|unlock\ chinlone\ voucher\ benefit|unlock\ chinlone\ voucher\ benefits|access\ chinlone\ voucher\ benefit|access\ chinlone\ voucher\ benefits|explore\ chinlone\ voucher\ benefit|explore\ chinlone\ voucher\ benefits|discover\ chinlone\ voucher\ benefit|discover\ chinlone\ voucher\ benefits|chinlone\ voucher\ benefit\ \&\ bonuses|chinlone\ voucher\ benefits\ \&\ bonuses|chinlone\ voucher\ benefit\ \+\ bonuses|chinlone\ voucher\ benefits\ \+\ bonuses|chinlone\ voucher\ benefit\ \&\ offers|chinlone\ voucher\ benefits\ \&\ offers|chinlone\ voucher\ benefit\ \+\ offers|chinlone\ voucher\ benefits\ \+\ offers|chinlone\ voucher\ benefit\ \&\ deals|chinlone\ voucher\ benefits\ \&\ deals|chinlone\ voucher\ benefit\ \+\ deals|chinlone\ voucher\ benefits\ \+\ deals|《chinlone\ voucher\ benefit》|《chinlone\ voucher\ benefits》|「chinlone\ voucher\ benefit」|「chinlone\ voucher\ benefits」|【chinlone\ voucher\ benefit】|【chinlone\ voucher\ benefits】|chinlone\ voucher\ benefit%|chinlone\ voucher\ benefits%|amazing\ chinlone\ voucher\ benefit|amazing\ chinlone\ voucher\ benefits|amazing\ chinlone\ voucher\ benefit\ program|wonderful\ chinlone\ voucher\ benefit|wonderful\ chinlone\ voucher\ benefits|wonderful\ chinlone\ voucher\ benefit\ program|outstanding\ chinlone\ voucher\ benefit|outstanding\ chinlone\ voucher\ benefits|outstanding\ chinlone\ voucher\ benefit\ program|exceptional\ chinlone\ voucher\ benefit|exceptional\ chinlone\ voucher\ benefits|exceptional\ chinlone\ voucher\ benefit\ program|special\ chinlone\ voucher\ benefit|special\ chinlone\ voucher\ benefits|special\ chinlone\ voucher\ benefit\ program|unique\ chinlone\ voucher\ benefit|unique\ chinlone\ voucher\ benefits|unique\ chinlone\ voucher\ benefit\ program|\$200\ chinlone\ voucher\ benefit|\$200\ chinlone\ voucher\ benefits|\$500\ chinlone\ voucher\ benefit|\$500\ chinlone\ voucher\ benefits|chinlone\ voucher\ benefit\ up\ to\ \$500|chinlone\ voucher\ benefits\ up\ to\ \$500|chinlone\ voucher\ benefit\ on\ fridays|chinlone\ voucher\ benefits\ on\ fridays|chinlone\ voucher\ benefit\ on\ weekends|chinlone\ voucher\ benefits\ on\ weekends|chinlone\ voucher\ benefit\ every\ friday|chinlone\ voucher\ benefit\ each\ friday|chinlone\ voucher\ benefit\ for\ athletes|chinlone\ voucher\ benefits\ for\ athletes|chinlone\ voucher\ benefit\ for\ players|chinlone\ voucher\ benefits\ for\ players|chinlone\ voucher\ benefit\ for\ coaches|chinlone\ voucher\ benefits\ for\ coaches|chinlone\ voucher\ benefit\ for\ referees|chinlone\ voucher\ benefits\ for\ referees|chinlone\ voucher\ benefit\ for\ spectators|chinlone\ voucher\ benefits\ for\ spectators|chinlone\ voucher\ benefit\ for\ fans|chinlone\ voucher\ benefits\ for\ fans|chinlone\ voucher\ benefit\ for\ supporters|chinlone\ voucher\ benefits\ for\ supporters|chinlone\ voucher\ benefit\ field|chinlone\ voucher\ benefits\ field|chinlone\ voucher\ benefit\ court|chinlone\ voucher\ benefits\ court|chinlone\ voucher\ benefit\ pitch|chinlone\ voucher\ benefits\ pitch|chinlone\ voucher\ benefit\ rink|chinlone\ voucher\ benefits\ rink|chinlone\ voucher\ benefit\ pool|chinlone\ voucher\ benefits\ pool|chinlone\ voucher\ benefit\ track|chinlone\ voucher\ benefits\ track|chinlone\ voucher\ benefit\ trail|chinlone\ voucher\ benefits\ trail|chinlone\ voucher\ benefit\ beach|chinlone\ voucher\ benefits\ beach|chinlone\ voucher\ benefit\ \$5500|chinlone\ voucher\ benefits\ \$5500|chinlone\ voucher\ benefit\ worth\ \$5500|chinlone\ voucher\ benefits\ worth\ \$5500|chinlone\ voucher\ benefit\ up\ to\ \$5500|chinlone\ voucher\ benefits\ up\ to\ \$5500|chinlone\ voucher\ benefit\ \$1025|chinlone\ voucher\ benefits\ \$1025|chinlone\ voucher\ benefit\ \$1075|chinlone\ voucher\ benefits\ \$1075|chinlone\ voucher\ benefit\ each\ season|chinlone\ voucher\ benefits\ each\ season|chinlone\ voucher\ benefit\ per\ season|chinlone\ voucher\ benefits\ per\ season|chinlone\ voucher\ benefit\ every\ term|chinlone\ voucher\ benefits\ every\ term|chinlone\ voucher\ benefit\ each\ term|chinlone\ voucher\ benefits\ each\ term|chinlone\ voucher\ benefit\ per\ term|chinlone\ voucher\ benefits\ per\ term|join\ chinlone\ voucher\ benefit|join\ chinlone\ voucher\ benefits|try\ chinlone\ voucher\ benefit|try\ chinlone\ voucher\ benefits|book\ chinlone\ voucher\ benefit|book\ chinlone\ voucher\ benefits|reserve\ chinlone\ voucher\ benefit|reserve\ chinlone\ voucher\ benefits|schedule\ chinlone\ voucher\ benefit|schedule\ chinlone\ voucher\ benefits|attend\ chinlone\ voucher\ benefit|attend\ chinlone\ voucher\ benefits|chinlone\ voucher\ benefit\ \&\ prizes|chinlone\ voucher\ benefits\ \&\ prizes|chinlone\ voucher\ benefit\ \+\ prizes|chinlone\ voucher\ benefits\ \+\ prizes|chinlone\ voucher\ benefit\ \&\ gifts|chinlone\ voucher\ benefits\ \&\ gifts|chinlone\ voucher\ benefit\ \+\ gifts|chinlone\ voucher\ benefits\ \+\ gifts|chinlone\ voucher\ benefit\ \&\ treats|chinlone\ voucher\ benefits\ \&\ treats|chinlone\ voucher\ benefit\ \+\ treats|chinlone\ voucher\ benefits\ \+\ treats|〔chinlone\ voucher\ benefit〕|〔chinlone\ voucher\ benefits〕|『chinlone\ voucher\ benefit』|『chinlone\ voucher\ benefits』|chinlone\ voucher\ benefit_|chinlone\ voucher\ benefits_|chinlone\ voucher\ benefit>|chinlone\ voucher\ benefits>|our\ weekly\ chinlone\ voucher\ benefit|our\ weekly\ chinlone\ voucher\ benefits|our\ monthly\ chinlone\ voucher\ benefit|our\ monthly\ chinlone\ voucher\ benefits|chinlone\ voucher\ benefits\ of\ \$75|weekly\ chinlone\ voucher\ benefits\ package|chinlone\ voucher\ benefit\ for\ casual\ staff|chinlone\ voucher\ benefits\ for\ casual\ staff|chinlone\ voucher\ benefit\ for\ agency\ staff|chinlone\ voucher\ benefits\ for\ agency\ staff|chinlone\ voucher\ benefit\ for\ associates|chinlone\ voucher\ benefits\ for\ associates|chinlone\ voucher\ benefit\ for\ consultants|chinlone\ voucher\ benefits\ for\ consultants|chinlone\ voucher\ benefit\ for\ bar\ staff|chinlone\ voucher\ benefits\ for\ bar\ staff|chinlone\ voucher\ benefit\ for\ leadership|chinlone\ voucher\ benefits\ for\ leadership|chinlone\ voucher\ benefit\ for\ supervisors|chinlone\ voucher\ benefits\ for\ supervisors|chinlone\ voucher\ benefit\ of\ 200\ dollars|chinlone\ voucher\ benefits\ of\ 200\ dollars|chinlone\ voucher\ benefit\ for\ employees\ only|chinlone\ voucher\ benefits\ for\ employees\ only|chinlone\ voucher\ benefit\ up\ to\ \$50|chinlone\ voucher\ benefits\ up\ to\ \$50|chinlone\ voucher\ benefit\ \$50|chinlone\ voucher\ benefits\ \$50|chinlone\ voucher\ benefit\ \-\ free|chinlone\ voucher\ benefits\ \-\ free|chinlone\ voucher\ benefit\ starting\ now|chinlone\ voucher\ benefits\ starting\ now|unlimited\ chinlone\ voucher\ benefit|unlimited\ chinlone\ voucher\ benefits|unlimited\ chinlone\ voucher\ benefit\ program|full\ chinlone\ voucher\ benefit|full\ chinlone\ voucher\ benefits|full\ chinlone\ voucher\ benefit\ program|comprehensive\ chinlone\ voucher\ benefit|comprehensive\ chinlone\ voucher\ benefits|comprehensive\ chinlone\ voucher\ benefit\ program|onsite\ chinlone\ voucher\ benefit|onsite\ chinlone\ voucher\ benefits|onsite\ chinlone\ voucher\ benefit\ program|on\-site\ chinlone\ voucher\ benefit|on\-site\ chinlone\ voucher\ benefits|on\-site\ chinlone\ voucher\ benefit\ program|chinlone\ voucher\ benefit\ programme|chinlone\ voucher\ benefits\ programme|chinlone\ voucher\ benefit\ programmes|chinlone\ voucher\ benefit\ \(annual\)|chinlone\ voucher\ benefits\ \(annual\)|chinlone\ voucher\ benefit\ covered|chinlone\ voucher\ benefits\ covered|chinlone\ voucher\ benefit\ upon\ joining|chinlone\ voucher\ benefits\ upon\ joining|chinlone\ voucher\ benefit\ on\ joining|chinlone\ voucher\ benefit\ when\ you\ join|chinlone\ voucher\ benefit\ program:|chinlone\ voucher\ benefit\ program\?|chinlone\ voucher\ benefits\ program:|\*\*chinlone\ voucher\ benefit\ program\*\*|\*chinlone\ voucher\ benefit\ program\*|chinlone\ voucher\ benefit\ deals|chinlone\ voucher\ benefit\ offers|chinlone\ voucher\ benefits\ deals|chinlone\ voucher\ benefits\ offers|chinlone\ voucher\ benefit\ included\?|chinlone\ voucher\ benefits\ included\?|chinlone\ voucher\ benefit\ guaranteed|chinlone\ voucher\ benefits\ guaranteed|chinlone\ voucher\ benefit\ on\ us|chinlone\ voucher\ benefits\ on\ us|chinlone\ voucher\ benefit\ too|chinlone\ voucher\ benefits\ too|chinlone\ voucher\ benefit\ in\ pay|chinlone\ voucher\ benefits\ in\ pay|chinlone\ voucher\ benefit\ \(level\ 2\)|chinlone\ voucher\ benefits\ \(level\ 2\)|chinlone\ voucher\ benefit\ level\ 2|chinlone\ voucher\ benefits\ level\ 2|chinlone\ voucher\ benefit\ \(level\ 3\)|chinlone\ voucher\ benefit\ level\ 3|chinlone\ voucher\ benefit\ \(optional\)|chinlone\ voucher\ benefits\ \(optional\)|chinlone\ voucher\ benefit\ \(voluntary\)|chinlone\ voucher\ benefits\ \(voluntary\)|chinlone\ voucher\ benefit\ \(elective\)|chinlone\ voucher\ benefits\ \(elective\)|chinlone\ voucher\ benefit\ \(extra\)|chinlone\ voucher\ benefits\ \(extra\)|chinlone\ voucher\ benefit\ \(bonus\)|chinlone\ voucher\ benefits\ \(bonus\)|chinlone\ voucher\ benefit\ \(additional\)|chinlone\ voucher\ benefits\ \(additional\)|chinlone\ voucher\ benefit\ \(available\)|chinlone\ voucher\ benefits\ \(available\)|chinlone\ voucher\ benefit\ \(offered\)|chinlone\ voucher\ benefits\ \(offered\)|chinlone\ voucher\ benefit\ \(provided\)|chinlone\ voucher\ benefits\ \(provided\)|chinlone\ voucher\ benefit\ \(complimentary\)|chinlone\ voucher\ benefits\ \(complimentary\)|chinlone\ voucher\ benefit\ \(free\ of\ charge\)|chinlone\ voucher\ benefits\ \(free\ of\ charge\)|chinlone\ voucher\ benefit\ \(at\ no\ cost\)|chinlone\ voucher\ benefits\ \(at\ no\ cost\)|chinlone\ voucher\ benefit\ \(where\ applicable\)|chinlone\ voucher\ benefits\ \(where\ applicable\)|chinlone\ voucher\ benefit\ \(subject\ to\ availability\)|chinlone\ voucher\ benefits\ \(subject\ to\ availability\)|chinlone\ voucher\ benefit\ \(terms\ apply\)|chinlone\ voucher\ benefits\ \(terms\ apply\)|chinlone\ voucher\ benefit\ optional|chinlone\ voucher\ benefits\ optional|optional\ chinlone\ voucher\ benefit|optional\ chinlone\ voucher\ benefits|chinlone\ voucher\ optional\ benefit|chinlone\ voucher\ optional\ benefits|chinlone\ voucher\ benefit\ as\ an\ extra|chinlone\ voucher\ benefits\ as\ an\ extra|chinlone\ voucher\ benefit\ as\ a\ bonus|chinlone\ voucher\ benefits\ as\ a\ bonus|chinlone\ voucher\ benefit\ where\ applicable|chinlone\ voucher\ benefits\ where\ applicable|chinlone\ voucher\ benefit\ subject\ to\ availability|chinlone\ voucher\ benefits\ subject\ to\ availability|chinlone\ voucher\ benefit\ terms\ apply|chinlone\ voucher\ benefits\ terms\ apply|chinlone\ voucher\ benefit\ at\ no\ extra\ cost|chinlone\ voucher\ benefits\ at\ no\ extra\ cost|chinlone\ voucher\ benefit\ free\ of\ charge|chinlone\ voucher\ benefits\ free\ of\ charge|chinlone\ voucher\ benefit\ at\ no\ charge|chinlone\ voucher\ benefits\ at\ no\ charge|chinlone\ voucher\ benefit\ as\ part\ of\ compensation|chinlone\ voucher\ benefits\ as\ part\ of\ compensation|chinlone\ voucher\ benefit\ available\ now|chinlone\ voucher\ benefits\ available\ now|chinlone\ voucher\ benefit\ to\ employees|chinlone\ voucher\ benefits\ to\ employees|chinlone\ voucher\ benefit\ offering|chinlone\ voucher\ benefits\ offering|chinlone\ voucher\ benefit\ as\ well|chinlone\ voucher\ benefits\ as\ well|chinlone\ voucher\ benefit\ daily|chinlone\ voucher\ benefits\ daily|chinlone\ voucher\ benefit\ at\ work|chinlone\ voucher\ benefits\ at\ work|chinlone\ voucher\ benefit\ on\ site|chinlone\ voucher\ benefits\ on\ site|chinlone\ voucher\ benefit\ program\ at\ work|chinlone\ voucher\ benefit\ program\ on\ site|chinlone\ voucher\ benefit—included|chinlone\ voucher\ benefits—included|chinlone\ voucher\ benefit\ \&\ program|chinlone\ voucher\ benefits\ \&\ program|chinlone\ voucher\ benefit\ \(no\ cost\)|chinlone\ voucher\ benefits\ \(no\ cost\)|chinlone\ voucher\ benefit\ for\ the\ season|chinlone\ voucher\ benefits\ for\ the\ season|chinlone\ voucher\ benefit\ annual|chinlone\ voucher\ benefits\ annual|eligible\ for\ chinlone\ voucher\ benefit|eligible\ for\ chinlone\ voucher\ benefits|chinlone\ voucher\ benefit\ eligible|chinlone\ voucher\ benefits\ eligible|free\ chinlone\ voucher\ benefit\ \(optional\)|free\ chinlone\ voucher\ benefits\ \(optional\)|chinlone\ voucher\ benefit\ \(perk\)|chinlone\ voucher\ benefits\ \(perk\)|chinlone\ voucher\ benefit\ \(yearly\)|chinlone\ voucher\ benefits\ \(yearly\)|chinlone\ voucher\ benefit\ \(seasonal\)|chinlone\ voucher\ benefits\ \(seasonal\)|chinlone\ voucher\ benefit\ \(unlimited\)|chinlone\ voucher\ benefits\ \(unlimited\)|chinlone\ voucher\ benefit\ \(for\ all\)|chinlone\ voucher\ benefits\ \(for\ all\)|chinlone\ voucher\ benefit\ \(season\)|chinlone\ voucher\ benefits\ \(season\)|chinlone\ voucher\ benefit\ for\ cousin|chinlone\ voucher\ benefits\ for\ cousin|chinlone\ voucher\ benefit\ for\ son|chinlone\ voucher\ benefits\ for\ son|chinlone\ voucher\ benefit\ for\ daughter|chinlone\ voucher\ benefits\ for\ daughter|chinlone\ voucher\ benefit\ for\ brother|chinlone\ voucher\ benefits\ for\ brother|chinlone\ voucher\ benefit\ for\ sister|chinlone\ voucher\ benefits\ for\ sister|chinlone\ voucher\ benefit\ for\ husband|chinlone\ voucher\ benefits\ for\ husband|chinlone\ voucher\ benefit\ for\ wife|chinlone\ voucher\ benefits\ for\ wife|chinlone\ voucher\ benefit\ for\ niece|chinlone\ voucher\ benefits\ for\ niece|chinlone\ voucher\ benefit\ for\ nephew|chinlone\ voucher\ benefits\ for\ nephew|chinlone\ voucher\ benefit\ for\ uncle|chinlone\ voucher\ benefits\ for\ uncle|chinlone\ voucher\ benefit\ for\ aunt|chinlone\ voucher\ benefits\ for\ aunt|chinlone\ voucher\ benefit\ for\ grandchild|chinlone\ voucher\ benefits\ for\ grandchild|chinlone\ voucher\ benefit\ for\ sibling|chinlone\ voucher\ benefits\ for\ sibling|chinlone\ voucher\ benefit\ for\ parent|chinlone\ voucher\ benefits\ for\ parent|chinlone\ voucher\ benefit\ for\ mother|chinlone\ voucher\ benefits\ for\ mother|chinlone\ voucher\ benefit\ for\ father|chinlone\ voucher\ benefits\ for\ father|chinlone\ voucher\ benefit\ for\ child|chinlone\ voucher\ benefits\ for\ child|chinlone\ voucher\ benefit\ for\ spouse|chinlone\ voucher\ benefits\ for\ spouse|chinlone\ voucher\ benefit\ for\ partner|chinlone\ voucher\ benefits\ for\ partner|chinlone\ voucher\ benefit\ for\ dependent|chinlone\ voucher\ benefits\ for\ dependent|chinlone\ voucher\ benefit\ for\ retiree|chinlone\ voucher\ benefits\ for\ retiree|chinlone\ voucher\ benefit\ for\ veteran|chinlone\ voucher\ benefits\ for\ veteran|chinlone\ voucher\ benefit\ for\ senior|chinlone\ voucher\ benefits\ for\ senior|chinlone\ voucher\ benefit\ for\ grandparent|chinlone\ voucher\ benefits\ for\ grandparent|chinlone\ voucher\ benefit\ for\ toddler|chinlone\ voucher\ benefits\ for\ toddler|chinlone\ voucher\ benefit\ for\ infant|chinlone\ voucher\ benefits\ for\ infant|chinlone\ voucher\ benefit\ for\ baby|chinlone\ voucher\ benefits\ for\ baby|chinlone\ voucher\ benefit\ for\ teen|chinlone\ voucher\ benefits\ for\ teen|chinlone\ voucher\ benefit\ for\ teenager|chinlone\ voucher\ benefits\ for\ teenager|chinlone\ voucher\ benefit\ for\ adult|chinlone\ voucher\ benefits\ for\ adult|chinlone\ voucher\ benefit\ for\ woman|chinlone\ voucher\ benefits\ for\ woman|chinlone\ voucher\ benefit\ for\ man|chinlone\ voucher\ benefits\ for\ man|chinlone\ voucher\ benefit\ for\ girl|chinlone\ voucher\ benefits\ for\ girl|chinlone\ voucher\ benefit\ for\ boy|chinlone\ voucher\ benefits\ for\ boy)[.!)]?$/.test(x));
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
