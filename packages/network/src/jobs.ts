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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:flexing\ credit\ benefit|flexing\ credit\ benefit\ program|flexing\ credit\ provided\ benefit|flexing\ credit\ allowance\ benefit|flexing\ credit\ stipend\ benefit|flexing\ credit\ coverage\ benefit|flexing\ credit\ perk\ benefit\ program|flexing\ credit\ access\ benefit\ program|flexing\ credit\ benefit\ provided|employee\ flexing\ credit\ benefit|flexing\ credit\ benefit\ program\ provided|flexing\ credit\ benefits|flexing\ credit\ benefit\ included|flexing\ credit\ benefit\ package|includes\ flexing\ credit\ benefit|free\ flexing\ credit\ benefit|flexing\ credit\ benefit\-program|flexing\-credit\ benefit\-program|flexing\ credit\ benefit\ plan|flexing\ credit\ benefit\ offered|flexing\ credit\ benefits\ program|flexing\ credit\-benefit|flexing\-credit\ benefit|flexing\-credit\-benefit|flexing\ credit\-benefit\ program|flexing\ credit\ benefits\ package|employee\ flexing\ credit\ benefits|flexing\ credit\ benefits\ included|flexing\-credit\ benefits|flexing\ credit\ benefits\ plan|flexing\ credit\ benefits\ offered|includes\ flexing\ credit\ benefits|free\ flexing\ credit\ benefits|a\ flexing\ credit\ benefit|the\ flexing\ credit\ benefit|\(flexing\ credit\ benefit\)|flexing\ credit\ benefit\?|flexing\ credit\ benefit:|flexing\ credit\ benefits\ program\ provided|flexing–credit\ benefit|a\ flexing\ credit\ benefits|the\ flexing\ credit\ benefits|free\ flexing\ credit\ benefits\ program|includes\ flexing\ credit\ benefit\ program|free\ flexing\ credit\ benefit\ program|flexing\ credit\ benefit\ available|flexing\ credit\ benefits\ available|employee\ flexing\ credit\ benefits\ program|our\ flexing\ credit\ benefit|with\ flexing\ credit\ benefit|flexing\ credit–benefit|flexing\ credit\ benefit\ for\ employees|flexing\ credit\ benefits\ for\ employees|flexing\ credit\ benefit\ for\ all\ employees|flexing\ credit\ benefit\ for\ staff|flexing\ credit\ benefits\ for\ staff|flexing\ credit\ benefit\ for\ all\ staff|flexing\ credit\ benefits\ for\ all\ staff|flexing—credit\ benefit|flexing\ credit—benefit|flexing—credit\ benefits|flexing\ credit—benefits|flexing–credit\ benefits|flexing\ credit–benefits|flexing\ credit\-benefits|flexing\-credit\-benefits|flexing\ credit\-benefits\ program|flexing\-credit\ benefits\ program|flexing\ credit\ benefits\ for\ all\ employees|flexing\-credit\ benefit\ program|flexing\-credit\ benefit\ plan|flexing\-credit\ benefits\ plan|flexing\ credit\ benefit\ programs|flexing\ credit\ benefits\ programs|flexing\ credit\ benefits\-program|flexing–credit\ benefit\ program|flexing—credit\ benefit\ program|a\ flexing\ credit\ benefit\ program|the\ flexing\ credit\ benefit\ program|a\ flexing\ credit\ benefits\ program|flexing–credit–benefit|flexing–credit–benefits|flexing—credit—benefit|flexing\ credit\ benefit\ for\ team|flexing\ credit\ benefits\ for\ team|flexing\ credit\ benefit\ for\ the\ team|flexing\ credit\ benefits\ for\ the\ team|including\ flexing\ credit\ benefit|including\ flexing\ credit\ benefits|includes\ a\ flexing\ credit\ benefit|includes\ the\ flexing\ credit\ benefit|including\ a\ flexing\ credit\ benefit|including\ the\ flexing\ credit\ benefit|your\ flexing\ credit\ benefit|flexing\ credit\ benefit\ packages|flexing\ credit\ benefit\ plans|flexing\ credit\ benefits\ packages|flexing\ credit\ benefits\ plans|flexing\ credit\ benefit\ for\ everyone|flexing\ credit\ benefits\ for\ everyone|flexing\ credit\ benefit\ for\ members|flexing\ credit\ benefit\ for\ workers|flexing—credit—benefits|flexing\ credit\ benefit\ for\ team\ members|flexing\ credit\ benefits\ for\ team\ members|flexing\ credit\ benefit\ for\ colleagues|flexing\ credit\ benefits\ for\ colleagues|flexing\ credit\ benefit\ for\ teammates|flexing\ credit\ benefits\ for\ teammates|flexing\ credit\ benefits\ for\ workers|flexing\ credit\ benefit\ for\ all\ workers|flexing\ credit\ benefit\ for\ personnel|flexing\ credit\ benefits\ for\ personnel|flexing\ credit\ benefits\ for\ all\ workers|flexing\ credit\ benefit\ for\ all\ teammates|flexing\ credit\ benefit\ for\ all\ personnel|flexing\ credit\ benefits\ for\ all\ members|flexing\ credit\ benefit\ for\ all\ members|flexing\ credit\ benefit\ program\ for\ employees|flexing\ credit\ benefits\ program\ for\ employees|flexing\ credit\ benefit\ plan\ for\ staff|flexing\ credit\ benefits\ plan\ for\ staff|flexing\ credit\ benefit\ program\ for\ staff|flexing\ credit\ benefit\ plan\ for\ employees|flexing\ credit\ benefits\ program\ for\ staff|flexing\ credit\ benefits\ plan\ for\ employees|flexing\ credit\ benefit\ for\ our\ staff|flexing\ credit\ benefits\ for\ our\ staff|flexing\ credit\ benefit\ for\ our\ team|flexing\ credit\ benefits\ for\ our\ team|flexing\ credit\ benefit\ for\ our\ employees|employee\ flexing\ credit\ benefit\ program|employee\ flexing\ credit\ benefit\ plan|employees\ flexing\ credit\ benefit\ program|staff\ flexing\ credit\ benefit\ program|monthly\ flexing\ credit\ benefit|monthly\ flexing\ credit\ benefits|monthly\ flexing\ credit\ benefit\ program|monthly\ flexing\ credit\ benefits\ program|monthly\ flexing\ credit\ benefit\ plan|monthly\ flexing\ credit\ benefits\ plan|free\ flexing\ credit\ benefit\ plan|free\ flexing\ credit\ benefits\ plan|flexing\ credit\ benefit\ plan\ provided|flexing\ credit\ benefits\ plan\ provided|flexing\ credit\ benefit\ package\ provided|our\ flexing\ credit\ benefits|flexing\-credit\ benefit\ for\ staff|flexing\-credit\ benefits\ for\ staff|flexing\-credit\ benefit\ for\ employees|flexing\-credit\ benefit\ for\ team|flexing\-credit\ benefit\ for\ all\ employees|flexing\-credit\ benefit\ for\ all\ staff|flexing\ credit\ benefit\ for\ contractors|flexing\ credit\ benefits\ for\ contractors|flexing\ credit\ benefit\ scheme|flexing\ credit\ benefits\ scheme|a\ flexing\-credit\-benefit|a\ flexing\-credit\ benefit|a\ flexing\ credit\-benefit|the\ flexing\-credit\-benefit|the\ flexing\-credit\ benefits|the\ flexing\ credit\-benefits|the\ flexing\-credit\-benefits|flexing\-credit\ benefits\ programs|flexing\-credit\-benefits\ programs|flexing\ credit\-benefits\ programs|annual\ flexing\ credit\ benefit|annual\ flexing\ credit\ benefits|annual\ flexing\ credit\ benefit\ program|annual\ flexing\ credit\ benefit\ plan|flexing\ credit\ benefit\ for\ interns|flexing\ credit\ benefits\ for\ interns|flexing\ credit\ benefit\ program\ for\ interns|generous\ flexing\ credit\ benefit|generous\ flexing\ credit\ benefits|flexing\ credit\ benefit\ for\ you|flexing\ credit\ benefits\ for\ you|with\ a\ flexing\ credit\ benefit|with\ a\ flexing\ credit\ benefits|flexing\ credit\ benefit\ program\ for\ team|flexing\ credit\ benefits\ program\ for\ team|flexing\ credit\ benefit\ plan\ for\ team|flexing\ credit\ benefits\ plan\ for\ team|flexing\ credit\ benefit\ program\ for\ the\ team|flexing\ credit\ benefit\ plan\ for\ the\ team|flexing\ credit\ benefit\ program\ for\ our\ team|flexing\ credit\ benefit\ plan\ for\ our\ team|flexing\ credit\ benefit\ package\ for\ team|flexing\ credit\ benefits\ package\ for\ team|flexing\ credit\ benefit\ programs\ for\ team|flexing\ credit\ benefit\ plans\ for\ team|flexing\ credit\ benefit\ for\ new\ hires|flexing\ credit\ benefits\ for\ new\ hires|flexing\ credit\ benefit\ program\ for\ new\ hires|quarterly\ flexing\ credit\ benefit|quarterly\ flexing\ credit\ benefits|quarterly\ flexing\ credit\ benefit\ program|quarterly\ flexing\ credit\ benefit\ plan|flexing\ credits\ benefit|flexing\ credits\ benefits|flexing\ credit\ benefit\ monthly|flexing\ credit\ benefits\ monthly|wellness\ flexing\ credit\ benefit|flexing\ credit\ benefit\.\.\.|flexing\ credit\ benefit\ program\ for\ all\ employees|flexing\ credit\ benefit\ plan\ for\ all\ staff|flexing\ credit\ benefit\ package\ for\ employees|flexing\ credit\ benefit\ program\ for\ contractors|flexing\ credit\ benefit\ scheme\ for\ employees|flexing\ credit\ benefit\ for\ all\ team\ members|flexing\ credit\ benefit\ available\ for\ employees|flexing\ credit\ benefit\ included\ for\ staff|flexing\ credit\ benefit\ stipend|flexing\ credit\ benefit\ of\ \$100|flexing\ credit\ benefits\ program\ for\ all\ employees|flexing\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ flexing\ credit\ benefit|free\ monthly\ flexing\ credit\ benefits|monthly\ free\ flexing\ credit\ benefit|free\ weekly\ flexing\ credit\ benefit|free\ annual\ flexing\ credit\ benefit|free\ quarterly\ flexing\ credit\ benefit|weekly\ flexing\ credit\ benefit|weekly\ flexing\ credit\ benefits|daily\ flexing\ credit\ benefit|daily\ flexing\ credit\ benefits|generous\ flexing\ credit\ benefit\ program|generous\ flexing\ credit\ benefits\ program|generous\ flexing\ credit\ benefit\ plan|generous\ flexing\ credit\ benefit\ package|monthly\ flexing\ credit\ benefit\ package|monthly\ flexing\ credit\ benefits\ package|annual\ flexing\ credit\ benefit\ package|quarterly\ flexing\ credit\ benefit\ package|weekly\ flexing\ credit\ benefit\ package|monthly\ flexing\ credit\ stipend\ benefit|flexing\ credit\ benefit\ entitlement|flexing\ credit\ benefits\ entitlement|flexing\ credit\ benefit\ offer|flexing\ credit\ benefits\ offer|flexing\ credit\ benefit\ perk|flexing\ credit\ benefits\ perk|flexing\ credit\ benefit\ available\ for\ staff|flexing\ credit\ benefit\ \(included\)|flexing\ credit\ benefits\ \(included\)|free\ flexing\ credit\ benefit\ for\ staff|free\ flexing\ credit\ benefits\ for\ staff|free\ flexing\ credit\ benefit\ for\ employees|free\ flexing\ credit\ benefits\ for\ employees|free\ flexing\ credit\ benefit\ for\ team|free\ flexing\ credit\ benefit\ for\ all\ staff|free\ flexing\ credit\ benefit\ for\ our\ staff|free\ flexing\ credit\ benefit\ for\ our\ team|our\ flexing\ credit\ benefit\ program|our\ flexing\ credit\ benefits\ program|our\ flexing\ credit\ benefit\ plan|our\ flexing\ credit\ benefits\ plan|our\ flexing\ credit\ benefit\ package|our\ flexing\ credit\ benefits\ package|your\ flexing\ credit\ benefit\ program|your\ flexing\ credit\ benefit\ plan|flexing\ credit\ benefit\ for\ remote\ staff|flexing\ credit\ benefits\ for\ remote\ staff|flexing\ credit\ benefit\ for\ remote\ employees|flexing\ credit\ benefits\ for\ remote\ employees|flexing\ credit\ benefit\ for\ remote\ team|flexing\ credit\ benefit\ for\ remote\ workers|flexing\ credit\ benefit\ for\ remote\ team\ members|remote\ flexing\ credit\ benefit|remote\ flexing\ credit\ benefits|remote\ flexing\ credit\ benefit\ program|flexing\ credit\ benefit\ for\ hybrid\ staff|flexing\ credit\ benefit\ for\ hybrid\ employees|hybrid\ flexing\ credit\ benefit|flexing\ credit\ benefit\ for\ on\-site\ staff|staff\ flexing\ credit\ benefit|staff\ flexing\ credit\ benefits|flexing\ credit\ benefit\ schemes|flexing\ credit\ benefits\ schemes|flexing\ credit\ benefit\ of\ \$50|flexing\ credit\ benefits\ of\ \$50|flexing\ credit\ benefit\ of\ \$25|flexing\ credit\ benefit\ of\ \$200|monthly\ free\ flexing\ credit\ benefits|free\ monthly\ flexing\ credit\ benefit\ program|with\ flexing\ credit\ benefits|with\ the\ flexing\ credit\ benefit|with\ the\ flexing\ credit\ benefits|our\ flexing\ credit\ benefit\ for\ staff|our\ flexing\ credit\ benefits\ for\ staff|our\ flexing\ credit\ benefit\ for\ employees|our\ flexing\ credit\ benefit\ for\ team|your\ flexing\ credit\ benefit\ for\ staff|flexing\ credit\ benefits\ provided|flexing\ credit\ benefit\ provided\ for\ staff|weekly\ flexing\ credit\ benefit\ program|weekly\ flexing\ credit\ benefits\ program|weekly\ flexing\ credit\ benefit\ plan|daily\ flexing\ credit\ benefit\ program|flexing\ credit\ benefit\ for\ part\-timers|flexing\ credit\ benefits\ for\ part\-timers|flexing\ credit\ benefit\ for\ part\-time\ staff|flexing\ credit\ benefit\ for\ full\-time\ staff|complimentary\ flexing\ credit\ benefit|complimentary\ flexing\ credit\ benefits|flexing\ credit\ benefit\ for\ vendors|flexing\ credit\ benefits\ for\ vendors|flexing\ credit\ benefit\ onsite|flexing\ credit\ benefits\ onsite|flexing\ credit\ benefit\ on\-site|flexing\ credit\ benefit\ for\ seasonal\ staff|flexing\ credit\ benefits\ for\ seasonal\ staff|flexing\ credit\ benefit\ for\ temporary\ staff|flexing\ credit\ benefits\ for\ temporary\ staff|flexing\ credit\ benefit\ for\ contract\ staff|flexing\ credit\ benefits\ for\ contract\ staff|flexing\ credit\ benefits\ for\ on\-site\ staff|flexing\ credit\ benefits\ for\ on\-site\ employees|flexing\ credit\ benefits\ for\ hybrid\ staff|flexing\ credit\ benefits\ for\ hybrid\ employees|flexing\ credit\ benefit\ for\ hybrid\ team|flexing\ credit\ benefits\ for\ hybrid\ team|flexing\ credit\ benefits\ for\ remote\ workers|flexing\ credit\ benefit\ for\ on\-site\ team|flexing\ credit\ benefits\ for\ on\-site\ team|flexing\ credit\ benefit\ for\ on\-site\ workers|flexing\ credit\ benefits\ for\ on\-site\ workers|flexing\ credit\ benefit\ included\ for\ everyone|flexing\ credit\ benefits\ included\ for\ everyone|flexing\ credit\ benefit\ \(free\)|flexing\ credit\ benefits\ \(free\)|flexing\ credit\ benefit\ for\ seasonal\ employees|flexing\ credit\ benefit\ for\ temporary\ employees|seasonal\ flexing\ credit\ benefit|temporary\ flexing\ credit\ benefit|flexing\ credit\ benefit\ for\ seasonal\ workers|flexing\ credit\ benefits\ for\ seasonal\ workers|flexing\ credit\ benefit\ for\ contract\ workers|flexing\ credit\ benefits\ for\ contract\ workers|flexing\ credit\ benefit\ for\ hybrid\ workers|flexing\ credit\ benefits\ for\ hybrid\ workers|flexing\ credit\ benefit\ options|flexing\ credit\ benefits\ options|flexing\ credit\ benefit\ option|flexing\ credit\ benefit\ for\ volunteers|flexing\ credit\ benefits\ for\ volunteers|flexing\ credit\ benefits\?|flexing\ credit\ benefits:|flexing\ credit\ benefits\.|flexing\ credit\ benefits!|flexing\ credit\ benefits\)|flexing\ credit\ benefit\ included\ for\ all|employees\ flexing\ credit\ benefit|employees\ flexing\ credit\ benefits|a\ flexing\ credit\ benefit\ for\ employees|a\ flexing\ credit\ benefit\ for\ staff|the\ flexing\ credit\ benefit\ for\ employees|the\ flexing\ credit\ benefit\ for\ staff|flexing\ credit\ benefit\ for\ the\ whole\ team|flexing\ credit\ benefits\ for\ the\ whole\ team|flexing\ credit\ benefit\ for\ everybody|flexing\ credit\ benefits\ for\ everybody|paid\ flexing\ credit\ benefit|paid\ flexing\ credit\ benefits|flexing\ credit\ benefit\ reimbursement|flexing\ credit\ benefits\ reimbursement|flexing\ credit\ benefit\ for\ new\ staff|flexing\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ flexing\ credit\ benefit|includes\ generous\ flexing\ credit\ benefit|flexing\ credit\ benefit\ for\ new\ employees|flexing\ credit\ benefits\ for\ new\ employees|flexing\ credit\ benefit\ for\ all|flexing\ credit\ benefits\ for\ all|flexing\ credit\ benefit\ for\ the\ staff|flexing\ credit\ benefits\ for\ the\ staff|flexing\ credit\ benefit\ for\ the\ employees|flexing\ credit\ benefits\ for\ the\ employees|flexing\ credit\ benefit\ for\ people|flexing\ credit\ benefits\ for\ people|flexing\ credit\ benefit\ for\ the\ office|flexing\ credit\ benefits\ for\ the\ office|offers\ flexing\ credit\ benefit|offers\ flexing\ credit\ benefits|flexing\ credit\ benefit\ at\ no\ cost|flexing\ credit\ benefits\ at\ no\ cost|flexing\ credit\ benefit\ annually|flexing\ credit\ benefits\ annually|flexing\ credit\ benefit\ yearly|flexing\ credit\ benefits\ yearly|flexing\ credit\ benefit\ for\ staff\ members|flexing\ credit\ benefits\ for\ staff\ members|flexing\ credit\ benefit\ of\ \$75|flexing\ credit\ benefit\ of\ \$150|flexing\ credit\ benefit\ of\ \$1000|yearly\ flexing\ credit\ benefit|yearly\ flexing\ credit\ benefits|we\ offer\ a\ flexing\ credit\ benefit|we\ offer\ flexing\ credit\ benefit|flexing\ credit\ benefit\ applies|flexing\ credit\ benefits\ apply|flexing\ credit\ benefit\ eligibility|flexing\ credit\ benefits\ eligibility|flexing\ credit\ benefit\ for\ freelancers|flexing\ credit\ benefits\ for\ freelancers|flexing\ credit\ benefit\ for\ gig\ workers|flexing\ credit\ benefit\ for\ shift\ workers|flexing\ credit\ benefit\ for\ night\ staff|flexing\ credit\ benefit\ for\ weekend\ staff|flexing\ credit\ benefit\ for\ hourly\ staff|flexing\ credit\ benefit\ for\ managers|flexing\ credit\ benefit\ for\ directors|flexing\ credit\ benefit\ for\ drivers|flexing\ credit\ benefit\ for\ nurses|flexing\ credit\ benefit\ for\ trainees|flexing\ credit\ benefit\ for\ part\-time\ workers|flexing\ credit\ benefits\ for\ part\-time\ workers|flexing\ credit\ benefit\ for\ full\-time\ workers|flexing\ credit\ benefits\ for\ full\-time\ workers|flexing\ credit\ benefit\ for\ our\ contractors|flexing\ credit\ benefits\ for\ our\ contractors|flexing\ credit\ benefit\ of\ \$250|flexing\ credit\ benefit\ of\ \$300|flexing\ credit\ benefit\ worth\ \$100|flexing\ credit\ benefit\ worth\ \$500|flexing\ credit\ benefit\ up\ to\ \$100|flexing\ credit\ benefits\ up\ to\ \$100|flexing\ credit\ benefit\ \(monthly\)|flexing\ credit\ benefits\ \(monthly\)|flexing\ credit\ benefit\ \(remote\)|flexing\ credit\ benefit\ \(for\ employees\)|flexing\ credit\ benefit\ subsidy|flexing\ credit\ benefit\ discount|flexing\ credit\ benefit\ voucher|subsidized\ flexing\ credit\ benefit|subsidized\ flexing\ credit\ benefits|company\ flexing\ credit\ benefit|company\ flexing\ credit\ benefits|flexing\ credit\ benefit\ –\ program|flexing\ credit\ benefit\ –\ included|flexing\ credit\ benefit!!|flexing\ credit\ benefits!!|flexing\ credit\ benefit!\?|flexing\ credit\ benefit\ for\ students|flexing\ credit\ benefits\ for\ students|flexing\ credit\ benefit\ for\ learners|flexing\ credit\ benefits\ for\ learners|flexing\ credit\ benefit\ for\ pupils|flexing\ credit\ benefit\ for\ teachers|flexing\ credit\ benefit\ for\ parents|flexing\ credit\ benefit\ for\ graduates|flexing\ credit\ benefit\ for\ alumni|flexing\ credit\ benefit\ for\ a\ student|student\ flexing\ credit\ benefit|student\ flexing\ credit\ benefits|flexing\ credit\ benefit\ credit|flexing\ credit\ benefits\ credit|flexing\ credit\ benefit\ credits|flexing\ credit\ benefit\ worth\ \$250|flexing\ credit\ benefits\ worth\ \$250|flexing\ credit\ benefit\ worth\ \$50|flexing\ credit\ benefit\ worth\ \$200|flexing\ credit\ benefit\ worth\ \$75|flexing\ credit\ benefit\ worth\ \$150|flexing\ credit\ benefit\ of\ \$500|flexing\ credit\ benefits\ of\ \$500|flexing\ credit\ benefit\ up\ to\ \$250|flexing\ credit\ benefits\ up\ to\ \$250|flexing\ credit\ benefit\ allowance|flexing\ credit\ benefits\ allowance|flexing\ credit\ benefit\ cashback|flexing\ credit\ benefit\ rebate|flexing\ credit\ benefit\ refund|flexing\ credit\ benefit\-programs|flexing\ credit\ benefits\-programs|flexing\ credit\ benefit\-plans|flexing\ credit\ benefit\-packages|flexing\ credit\ benefit–program|flexing\ credit\ benefit–programs|flexing\ credit\ benefit–plan|flexing\ credit\ benefit–plans|flexing\ credit\ benefit–package|flexing\ credit\ benefit–packages|flexing\ credit\ benefits–program|flexing\ credit\ benefits–programs|flexing\ credit\ benefit—program|flexing\ credit\ benefit—programs|flexing\ credit\ benefit—plan|flexing\ credit\ benefit—package|flexing\ credit\ benefit\ \(staff\)|flexing\ credit\ benefits\ \(staff\)|flexing\ credit\ benefit\ \(employees\)|flexing\ credit\ benefit\ \(team\)|flexing\ credit\ benefit\ \(all\ staff\)|flexing\ credit\ benefit\ \(everyone\)|flexing\ credit\ benefit\ \(for\ staff\)|no\ flexing\ credit\ benefit|no\ flexing\ credit\ benefits|flexing\ credit\ benefit\ policy|flexing\ credit\ benefits\ policy|flexing\ credit\ benefit\ policies|flexing\ credit\ benefits–plan|flexing\ credit\ benefits–plans|flexing\ credit\ benefits–package|flexing\ credit\ benefits–packages|flexing\ credit\ benefits—program|flexing\ credit\ benefits—programs|flexing\ credit\ benefits—plan|flexing\ credit\ benefits—plans|flexing\ credit\ benefits—package|flexing\ credit\ benefits—packages|flexing\ credit\ benefit—plans|flexing\ credit\ benefit—packages|flexing\ credit\ benefit\-perk|flexing\ credit\ benefit\-perks|flexing\ credit\ benefits\-perk|flexing\ credit\ benefit\-scheme|flexing\ credit\ benefit\-schemes|flexing\ credit\ benefit\-option|flexing\ credit\ benefit\-options|flexing\ credit\ benefit\-policy|flexing\ credit\ benefit\-policies|flexing\ credit\ benefit\-entitlement|flexing\ credit\ benefit\-reimbursement|flexing\ credit\ benefit\-stipend|flexing\ credit\ benefit\-allowance|a\ flexing\ credit\ benefit\ plan|a\ flexing\ credit\ benefit\ plans|a\ flexing\ credit\ benefit\ package|a\ flexing\ credit\ benefit\ packages|a\ flexing\ credit\ benefits\ plan|a\ flexing\ credit\ benefits\ package|a\ flexing\ credit\ benefit\ perk|a\ flexing\ credit\ benefit\ scheme|a\ flexing\ credit\ benefit\ policy|the\ flexing\ credit\ benefit\ plan|the\ flexing\ credit\ benefit\ package|the\ flexing\ credit\ benefits\ plan|the\ flexing\ credit\ benefits\ package|the\ flexing\ credit\ benefit\ perk|the\ flexing\ credit\ benefit\ scheme|flexing\ credit\ benefit\ today|flexing\ credit\ benefits\ today|flexing\ credit\ benefit\ now|flexing\ credit\ benefits\ now|flexing\ credit\ benefit\ plan\ today|flexing\ credit\ benefit\ program\ today|flexing\ credit\ benefit\ of\ \$400|flexing\ credit\ benefits\ of\ \$400|flexing\ credit\ benefit\ worth\ \$400|flexing\ credit\ benefits\ worth\ \$400|flexing\ credit\ benefit\ up\ to\ \$400|flexing\ credit\ benefits\ up\ to\ \$400|flexing\ credit\ benefit\ of\ \$600|flexing\ credit\ benefits\ of\ \$600|flexing\ credit\ benefit\ worth\ \$600|flexing\ credit\ benefits\ worth\ \$600|flexing\ credit\ benefit\ up\ to\ \$600|flexing\ credit\ benefits\ up\ to\ \$600|flexing\ credit\ benefit\ of\ \$800|flexing\ credit\ benefits\ of\ \$800|flexing\ credit\ benefit\ worth\ \$800|flexing\ credit\ benefits\ worth\ \$800|flexing\ credit\ benefit\ up\ to\ \$800|flexing\ credit\ benefits\ up\ to\ \$800|flexing\ credit\ benefit\ for\ dads|flexing\ credit\ benefits\ for\ dads|flexing\ credit\ benefit\ for\ fathers|flexing\ credit\ benefits\ for\ fathers|flexing\ credit\ benefits\ for\ parents|flexing\ credit\ benefit\ for\ crew|flexing\ credit\ benefits\ for\ crew|flexing\ credit\ benefit\ for\ aides|flexing\ credit\ benefits\ for\ aides|flexing\ credit\ benefit\ for\ temps|flexing\ credit\ benefits\ for\ temps|flexing\ credit\ benefit\ for\ helpers|flexing\ credit\ benefits\ for\ helpers|flexing\ credit\ benefit\ for\ apprentices|flexing\ credit\ benefits\ for\ apprentices|flexing\ credit\ benefit\ for\ applicants|flexing\ credit\ benefits\ for\ applicants|flexing\ credit\ benefit\ for\ candidates|flexing\ credit\ benefits\ for\ candidates|flexing\ credit\ benefit\ for\ executives|flexing\ credit\ benefits\ for\ executives|flexing\ credit\ benefit\ bonus|flexing\ credit\ benefits\ bonus|flexing\ credit\ benefit\ grant|flexing\ credit\ benefits\ grant|flexing\ credit\ benefit\ points|flexing\ credit\ benefits\ points|flexing\ credit\ benefit\ reward|flexing\ credit\ benefits\ reward|flexing\ credit\ benefit\ coverage|flexing\ credit\ benefits\ coverage|flexing\ credit\ benefit\ fund|flexing\ credit\ benefits\ fund|flexing\ credit\ benefit\ support|flexing\ credit\ benefits\ support|additional\ flexing\ credit\ benefit|additional\ flexing\ credit\ benefits|extra\ flexing\ credit\ benefit|extra\ flexing\ credit\ benefits|flexing\ credit\ benefit\ \$400|flexing\ credit\ benefits\ \$400|flexing\ credit\ benefit\ \$600|flexing\ credit\ benefits\ \$600|flexing\ credit\ benefit\ \$800|flexing\ credit\ benefits\ \$800|flexing\ credit\ benefit\ \$900|flexing\ credit\ benefits\ \$900|flexing\ credit\ benefit\ of\ \$900|flexing\ credit\ benefits\ of\ \$900|flexing\ credit\ benefit\ worth\ \$900|flexing\ credit\ benefits\ worth\ \$900|flexing\ credit\ benefit\ up\ to\ \$900|flexing\ credit\ benefits\ up\ to\ \$900|flexing\ credit\ benefit\ for\ moms|flexing\ credit\ benefits\ for\ moms|flexing\ credit\ benefit\ for\ mothers|flexing\ credit\ benefits\ for\ mothers|flexing\ credit\ benefit\ for\ kids|flexing\ credit\ benefits\ for\ kids|flexing\ credit\ benefit\ for\ children|flexing\ credit\ benefits\ for\ children|flexing\ credit\ benefit\ for\ seniors|flexing\ credit\ benefits\ for\ seniors|flexing\ credit\ benefit\ for\ retirees|flexing\ credit\ benefits\ for\ retirees|flexing\ credit\ benefit\ for\ veterans|flexing\ credit\ benefits\ for\ veterans|flexing\ credit\ benefit\ for\ spouses|flexing\ credit\ benefits\ for\ spouses|flexing\ credit\ benefit\ for\ partners|flexing\ credit\ benefits\ for\ partners|flexing\ credit\ benefit\ for\ families|flexing\ credit\ benefits\ for\ families|flexing\ credit\ benefit\ for\ dependents|flexing\ credit\ benefits\ for\ dependents|flexing\ credit\ benefit\ card|flexing\ credit\ benefits\ card|flexing\ credit\ benefit\ pass|flexing\ credit\ benefits\ pass|flexing\ credit\ benefit\ access|flexing\ credit\ benefits\ access|flexing\ credit\ benefit\ entry|flexing\ credit\ benefits\ entry|flexing\ credit\ benefit\ \$1000|flexing\ credit\ benefits\ \$1000|flexing\ credit\ benefit\ worth\ \$1000|flexing\ credit\ benefits\ worth\ \$1000|flexing\ credit\ benefit\ up\ to\ \$1000|flexing\ credit\ benefits\ up\ to\ \$1000|flexing\ credit\ benefit\ \$125|flexing\ credit\ benefits\ \$125|flexing\ credit\ benefit\ \$175|flexing\ credit\ benefits\ \$175|flexing\ credit\ benefit\ for\ grandparents|flexing\ credit\ benefits\ for\ grandparents|flexing\ credit\ benefit\ for\ toddlers|flexing\ credit\ benefits\ for\ toddlers|flexing\ credit\ benefit\ for\ infants|flexing\ credit\ benefits\ for\ infants|flexing\ credit\ benefit\ for\ babies|flexing\ credit\ benefits\ for\ babies|flexing\ credit\ benefit\ for\ teens|flexing\ credit\ benefits\ for\ teens|flexing\ credit\ benefit\ for\ teenagers|flexing\ credit\ benefits\ for\ teenagers|flexing\ credit\ benefit\ for\ adults|flexing\ credit\ benefits\ for\ adults|flexing\ credit\ benefit\ for\ women|flexing\ credit\ benefits\ for\ women|flexing\ credit\ benefit\ for\ men|flexing\ credit\ benefits\ for\ men|flexing\ credit\ benefit\ for\ girls|flexing\ credit\ benefits\ for\ girls|flexing\ credit\ benefit\ for\ boys|flexing\ credit\ benefits\ for\ boys|flexing\ credit\ benefit\ ticket|flexing\ credit\ benefits\ ticket|flexing\ credit\ benefits\ voucher|flexing\ credit\ benefit\ membership|flexing\ credit\ benefits\ membership|flexing\ credit\ benefit\ subscription|flexing\ credit\ benefits\ subscription|flexing\ credit\ benefit\ \$1500|flexing\ credit\ benefits\ \$1500|flexing\ credit\ benefit\ worth\ \$1500|flexing\ credit\ benefits\ worth\ \$1500|flexing\ credit\ benefit\ up\ to\ \$1500|flexing\ credit\ benefits\ up\ to\ \$1500|flexing\ credit\ benefit\ \$225|flexing\ credit\ benefits\ \$225|flexing\ credit\ benefit\ \$275|flexing\ credit\ benefits\ \$275|flexing\ credit\ benefit\ is\ included|flexing\ credit\ benefits\ are\ included|flexing\ credit\ benefit\ is\ provided|flexing\ credit\ benefits\ are\ provided|flexing\ credit\ benefit\ \-\ included|flexing\ credit\ benefits\ \-\ included|flexing\ credit\ benefit\ \-\ provided|flexing\ credit\ benefits\ \-\ provided|a\ monthly\ flexing\ credit\ benefit|a\ monthly\ flexing\ credit\ benefits|the\ monthly\ flexing\ credit\ benefit|flexing\ credit\ benefit\ per\ month|flexing\ credit\ benefits\ per\ month|flexing\ credit\ benefit\ per\ year|flexing\ credit\ benefits\ per\ year|flexing\ credit\ benefit\ \(worth\ \$100\)|flexing\ credit\ benefits\ \(worth\ \$100\)|flexing\ credit\ benefit\ \&\ more|flexing\ credit\ benefits\ \&\ more|flexing\ credit\ benefit\ from\ day\ one|flexing\ credit\ benefits\ from\ day\ one|flexing\ credit\ benefit\ for\ every\ employee|flexing\ credit\ benefits\ for\ every\ employee|flexing\ credit\ benefit\ for\ each\ employee|flexing\ credit\ benefits\ for\ each\ employee|flexing\ credit\ benefit\ for\ every\ worker|flexing\ credit\ benefits\ for\ every\ worker|flexing\ credit\ benefit\ for\ each\ worker|flexing\ credit\ benefits\ for\ each\ worker|flexing\ credit\ benefit\ for\ employee|flexing\ credit\ benefits\ for\ employee|flexing\ credit\ benefit\ for\ worker|flexing\ credit\ benefits\ for\ worker|flexing\ credit\ benefit\ for\ all\ the\ staff|flexing\ credit\ benefits\ for\ all\ the\ staff|flexing\ credit\ benefit\ for\ all\ the\ employees|flexing\ credit\ benefits\ for\ all\ the\ employees|flexing\ credit\ benefit\ perks|flexing\ credit\ benefits\ perks|flexing\ credit\ benefit\ weekly|flexing\ credit\ benefits\ weekly|flexing\ credit\ benefit\ \$700|flexing\ credit\ benefits\ \$700|flexing\ credit\ benefit\ \$500|flexing\ credit\ benefits\ \$500|flexing\ credit\ benefit\ worth\ \$950|flexing\ credit\ benefits\ worth\ \$950|flexing\ credit\ benefit\ worth\ \$700|flexing\ credit\ benefits\ worth\ \$700|flexing\ credit\ benefit\ up\ to\ \$700|flexing\ credit\ benefits\ up\ to\ \$700|flexing\ credit\ benefit\ for\ sons|flexing\ credit\ benefits\ for\ sons|flexing\ credit\ benefit\ for\ daughters|flexing\ credit\ benefits\ for\ daughters|flexing\ credit\ benefit\ for\ siblings|flexing\ credit\ benefits\ for\ siblings|flexing\ credit\ benefit\ for\ brothers|flexing\ credit\ benefits\ for\ brothers|flexing\ credit\ benefit\ for\ sisters|flexing\ credit\ benefits\ for\ sisters|flexing\ credit\ benefit\ for\ husbands|flexing\ credit\ benefits\ for\ husbands|flexing\ credit\ benefit\ for\ wives|flexing\ credit\ benefits\ for\ wives|flexing\ credit\ benefit\ for\ grandchildren|flexing\ credit\ benefits\ for\ grandchildren|flexing\ credit\ benefit\ for\ nieces|flexing\ credit\ benefits\ for\ nieces|flexing\ credit\ benefit\ for\ nephews|flexing\ credit\ benefits\ for\ nephews|flexing\ credit\ benefit\ for\ uncles|flexing\ credit\ benefits\ for\ uncles|flexing\ credit\ benefit\ for\ aunts|flexing\ credit\ benefits\ for\ aunts|flexing\ credit\ benefit\ for\ cousins|flexing\ credit\ benefits\ for\ cousins|flexing\ credit\ benefit\ wallet|flexing\ credit\ benefits\ wallet|flexing\ credit\ benefit\ gift|flexing\ credit\ benefits\ gift|flexing\ credit\ benefit\ coupon|flexing\ credit\ benefits\ coupon|flexing\ credit\ benefit\ deal|flexing\ credit\ benefits\ deal|flexing\ credit\ benefit\ credit\ card|flexing\ credit\ benefits\ credit\ card|flexing\ credit\ benefit\ gift\ card|flexing\ credit\ benefits\ gift\ card|flexing\ credit\ benefit\ \$2000|flexing\ credit\ benefits\ \$2000|flexing\ credit\ benefit\ worth\ \$2000|flexing\ credit\ benefits\ worth\ \$2000|flexing\ credit\ benefit\ up\ to\ \$2000|flexing\ credit\ benefits\ up\ to\ \$2000|flexing\ credit\ benefit\ \$325|flexing\ credit\ benefits\ \$325|flexing\ credit\ benefit\ \$375|flexing\ credit\ benefits\ \$375|flexing\ credit\ benefit…|flexing\ credit\ benefits…|flexing\ credit\ benefit\ …|flexing\ credit\ benefits\ …|flexing\ credit\ benefit\-|flexing\ credit\ benefits\-|flexing\ credit\ benefit\ \-|flexing\ credit\ benefits\ \-|flexing\ credit\ benefit–|flexing\ credit\ benefits–|flexing\ credit\ benefit—|flexing\ credit\ benefits—|flexing\ credit\ benefit\ wallet\ for\ employees|flexing\ credit\ benefits\ wallet\ for\ employees|flexing\ credit\ benefit\ wallet\ for\ staff|flexing\ credit\ benefits\ wallet\ for\ staff|flexing\ credit\ benefit\ for\ in\-laws|flexing\ credit\ benefits\ for\ in\-laws|flexing\ credit\ benefit\ for\ stepchildren|flexing\ credit\ benefits\ for\ stepchildren|flexing\ credit\ benefit\ for\ stepkids|flexing\ credit\ benefits\ for\ stepkids|flexing\ credit\ benefit\ for\ foster\ children|flexing\ credit\ benefits\ for\ foster\ children|flexing\ credit\ benefit\ for\ adopted\ children|flexing\ credit\ benefits\ for\ adopted\ children|flexing\ credit\ benefit\ for\ godchildren|flexing\ credit\ benefits\ for\ godchildren|flexing\ credit\ benefit\ for\ grandsons|flexing\ credit\ benefits\ for\ grandsons|flexing\ credit\ benefit\ for\ granddaughters|flexing\ credit\ benefits\ for\ granddaughters|flexing\ credit\ benefit\ for\ great\-grandchildren|flexing\ credit\ benefits\ for\ great\-grandchildren|flexing\ credit\ benefit\ for\ parents\-in\-law|flexing\ credit\ benefits\ for\ parents\-in\-law|flexing\ credit\ benefit\ for\ mothers\-in\-law|flexing\ credit\ benefits\ for\ mothers\-in\-law|flexing\ credit\ benefit\ for\ fathers\-in\-law|flexing\ credit\ benefits\ for\ fathers\-in\-law|flexing\ credit\ benefit\ for\ sisters\-in\-law|flexing\ credit\ benefits\ for\ sisters\-in\-law|flexing\ credit\ benefit\ for\ brothers\-in\-law|flexing\ credit\ benefits\ for\ brothers\-in\-law|flexing\ credit\ benefit\ check|flexing\ credit\ benefits\ check|flexing\ credit\ benefit\ payout|flexing\ credit\ benefits\ payout|flexing\ credit\ benefit\ app|flexing\ credit\ benefits\ app|flexing\ credit\ benefit\ portal|flexing\ credit\ benefits\ portal|flexing\ credit\ benefit\ account|flexing\ credit\ benefits\ account|flexing\ credit\ benefit\ balance|flexing\ credit\ benefits\ balance|flexing\ credit\ benefit\ \$2500|flexing\ credit\ benefits\ \$2500|flexing\ credit\ benefit\ worth\ \$2500|flexing\ credit\ benefits\ worth\ \$2500|flexing\ credit\ benefit\ up\ to\ \$2500|flexing\ credit\ benefits\ up\ to\ \$2500|flexing\ credit\ benefit\ \$100|flexing\ credit\ benefits\ \$100|flexing\ credit\ benefit\ \$425|flexing\ credit\ benefits\ \$425|flexing\ credit\ benefit\ \$475|flexing\ credit\ benefits\ \$475|flexing\ credit\ benefit\ each\ month|flexing\ credit\ benefits\ each\ month|flexing\ credit\ benefit\ every\ month|flexing\ credit\ benefits\ every\ month|flexing\ credit\ benefit\ each\ year|flexing\ credit\ benefits\ each\ year|flexing\ credit\ benefit\ every\ year|flexing\ credit\ benefits\ every\ year|flexing\ credit\ benefit\ each\ week|flexing\ credit\ benefits\ each\ week|flexing\ credit\ benefit\ every\ week|flexing\ credit\ benefits\ every\ week|flexing\ credit\ benefit\ each\ day|flexing\ credit\ benefits\ each\ day|flexing\ credit\ benefit\ every\ day|flexing\ credit\ benefits\ every\ day|flexing\ credit\ benefit\ per\ week|flexing\ credit\ benefits\ per\ week|flexing\ credit\ benefit\ per\ day|flexing\ credit\ benefits\ per\ day|flexing\ credit\ benefit;|flexing\ credit\ benefits;|flexing\ credit\ benefit,|flexing\ credit\ benefits,|flexing\ credit\ benefit\ check\ for\ employees|flexing\ credit\ benefits\ check\ for\ employees|flexing\ credit\ benefit\ account\ for\ staff|flexing\ credit\ benefits\ account\ for\ staff|free\ flexing\ credit\ benefits\ for\ all\ staff|free\ flexing\ credit\ benefit\ for\ all\ employees|free\ flexing\ credit\ benefits\ for\ all\ employees|free\ flexing\ credit\ benefits\ for\ team|free\ flexing\ credit\ benefit\ for\ volunteers|free\ flexing\ credit\ benefits\ for\ volunteers|free\ flexing\ credit\ benefit\ for\ workers|free\ flexing\ credit\ benefits\ for\ workers|free\ flexing\ credit\ benefit\ for\ everyone|free\ flexing\ credit\ benefits\ for\ everyone|free\ flexing\ credit\ benefit\ for\ team\ members|free\ flexing\ credit\ benefits\ for\ team\ members|free\ flexing\ credit\ benefit\ for\ colleagues|free\ flexing\ credit\ benefits\ for\ colleagues|includes\ flexing\ credit\ benefit\ for\ staff|includes\ flexing\ credit\ benefits\ for\ staff|includes\ flexing\ credit\ benefit\ for\ employees|includes\ flexing\ credit\ benefits\ for\ employees|includes\ flexing\ credit\ benefit\ for\ all\ staff|includes\ flexing\ credit\ benefits\ for\ all\ staff|includes\ flexing\ credit\ benefit\ for\ all\ employees|includes\ flexing\ credit\ benefits\ for\ all\ employees|includes\ flexing\ credit\ benefit\ for\ team|includes\ flexing\ credit\ benefits\ for\ team|includes\ flexing\ credit\ benefit\ for\ volunteers|includes\ flexing\ credit\ benefits\ for\ volunteers|includes\ flexing\ credit\ benefit\ for\ workers|includes\ flexing\ credit\ benefits\ for\ workers|includes\ flexing\ credit\ benefit\ for\ everyone|includes\ flexing\ credit\ benefits\ for\ everyone|includes\ flexing\ credit\ benefit\ for\ team\ members|includes\ flexing\ credit\ benefits\ for\ team\ members|includes\ flexing\ credit\ benefit\ for\ colleagues|includes\ flexing\ credit\ benefits\ for\ colleagues|with\ flexing\ credit\ benefit\ for\ staff|with\ flexing\ credit\ benefits\ for\ staff|with\ flexing\ credit\ benefit\ for\ employees|with\ flexing\ credit\ benefits\ for\ employees|with\ flexing\ credit\ benefit\ for\ all\ staff|with\ flexing\ credit\ benefits\ for\ all\ staff|with\ flexing\ credit\ benefit\ for\ all\ employees|with\ flexing\ credit\ benefits\ for\ all\ employees|with\ flexing\ credit\ benefit\ for\ team|with\ flexing\ credit\ benefits\ for\ team|with\ flexing\ credit\ benefit\ for\ volunteers|with\ flexing\ credit\ benefits\ for\ volunteers|with\ flexing\ credit\ benefit\ for\ workers|with\ flexing\ credit\ benefits\ for\ workers|with\ flexing\ credit\ benefit\ for\ everyone|with\ flexing\ credit\ benefits\ for\ everyone|with\ flexing\ credit\ benefit\ for\ team\ members|with\ flexing\ credit\ benefits\ for\ team\ members|with\ flexing\ credit\ benefit\ for\ colleagues|with\ flexing\ credit\ benefits\ for\ colleagues|our\ flexing\ credit\ benefits\ for\ employees|our\ flexing\ credit\ benefit\ for\ all\ staff|our\ flexing\ credit\ benefits\ for\ all\ staff|our\ flexing\ credit\ benefit\ for\ all\ employees|our\ flexing\ credit\ benefits\ for\ all\ employees|our\ flexing\ credit\ benefits\ for\ team|our\ flexing\ credit\ benefit\ for\ volunteers|our\ flexing\ credit\ benefits\ for\ volunteers|our\ flexing\ credit\ benefit\ for\ workers|our\ flexing\ credit\ benefits\ for\ workers|our\ flexing\ credit\ benefit\ for\ everyone|our\ flexing\ credit\ benefits\ for\ everyone|our\ flexing\ credit\ benefit\ for\ team\ members|our\ flexing\ credit\ benefits\ for\ team\ members|our\ flexing\ credit\ benefit\ for\ colleagues|our\ flexing\ credit\ benefits\ for\ colleagues|your\ flexing\ credit\ benefits\ for\ staff|your\ flexing\ credit\ benefit\ for\ employees|your\ flexing\ credit\ benefits\ for\ employees|your\ flexing\ credit\ benefit\ for\ all\ staff|your\ flexing\ credit\ benefits\ for\ all\ staff|your\ flexing\ credit\ benefit\ for\ all\ employees|your\ flexing\ credit\ benefits\ for\ all\ employees|your\ flexing\ credit\ benefit\ for\ team|your\ flexing\ credit\ benefits\ for\ team|your\ flexing\ credit\ benefit\ for\ volunteers|your\ flexing\ credit\ benefits\ for\ volunteers|your\ flexing\ credit\ benefit\ for\ workers|your\ flexing\ credit\ benefits\ for\ workers|your\ flexing\ credit\ benefit\ for\ everyone|your\ flexing\ credit\ benefits\ for\ everyone|your\ flexing\ credit\ benefit\ for\ team\ members|your\ flexing\ credit\ benefits\ for\ team\ members|your\ flexing\ credit\ benefit\ for\ colleagues|your\ flexing\ credit\ benefits\ for\ colleagues|flexing\ credit\ benefit\ for\ widows|flexing\ credit\ benefits\ for\ widows|flexing\ credit\ benefit\ for\ widowers|flexing\ credit\ benefits\ for\ widowers|flexing\ credit\ benefit\ for\ orphans|flexing\ credit\ benefits\ for\ orphans|flexing\ credit\ benefit\ for\ foster\ parents|flexing\ credit\ benefits\ for\ foster\ parents|flexing\ credit\ benefit\ for\ single\ parents|flexing\ credit\ benefits\ for\ single\ parents|flexing\ credit\ benefit\ for\ new\ parents|flexing\ credit\ benefits\ for\ new\ parents|flexing\ credit\ benefit\ for\ expecting\ mothers|flexing\ credit\ benefits\ for\ expecting\ mothers|flexing\ credit\ benefit\ for\ pregnant\ women|flexing\ credit\ benefits\ for\ pregnant\ women|flexing\ credit\ benefit\ helpline|flexing\ credit\ benefits\ helpline|flexing\ credit\ benefit\ hotline|flexing\ credit\ benefits\ hotline|flexing\ credit\ benefit\ center|flexing\ credit\ benefits\ center|flexing\ credit\ benefit\ centre|flexing\ credit\ benefits\ centre|flexing\ credit\ benefit\ office|flexing\ credit\ benefits\ office|flexing\ credit\ benefit\ desk|flexing\ credit\ benefits\ desk|flexing\ credit\ benefit\ line|flexing\ credit\ benefits\ line|flexing\ credit\ benefit\ \$3000|flexing\ credit\ benefits\ \$3000|flexing\ credit\ benefit\ worth\ \$3000|flexing\ credit\ benefits\ worth\ \$3000|flexing\ credit\ benefit\ up\ to\ \$3000|flexing\ credit\ benefits\ up\ to\ \$3000|flexing\ credit\ benefit\ \$525|flexing\ credit\ benefits\ \$525|flexing\ credit\ benefit\ \$575|flexing\ credit\ benefits\ \$575|flexing\ credit\ benefit\ twice\ a\ month|flexing\ credit\ benefits\ twice\ a\ month|flexing\ credit\ benefit\ twice\ a\ year|flexing\ credit\ benefits\ twice\ a\ year|flexing\ credit\ benefit\ once\ a\ month|flexing\ credit\ benefits\ once\ a\ month|flexing\ credit\ benefit\ once\ a\ year|flexing\ credit\ benefits\ once\ a\ year|flexing\ credit\ benefit\.\.|flexing\ credit\ benefits\.\.|free\ flexing\-credit\ benefit|free\ flexing\-credit\ benefits|includes\ flexing\-credit\ benefit|includes\ flexing\-credit\ benefits|with\ flexing\-credit\ benefit|with\ flexing\-credit\ benefits|our\ flexing\-credit\ benefit|our\ flexing\-credit\ benefits|your\ flexing\-credit\ benefit|your\ flexing\-credit\ benefits|a\ flexing\-credit\ benefits|the\ flexing\-credit\ benefit|monthly\ flexing\-credit\ benefit|monthly\ flexing\-credit\ benefits|annual\ flexing\-credit\ benefit|annual\ flexing\-credit\ benefits|generous\ flexing\-credit\ benefit|generous\ flexing\-credit\ benefits|paid\ flexing\-credit\ benefit|paid\ flexing\-credit\ benefits|flexing\-credit\ benefits\ for\ employees|flexing\-credit\ benefits\ for\ all\ staff|flexing\-credit\ benefits\ for\ all\ employees|flexing\-credit\ benefits\ for\ team|flexing\-credit\ benefit\ for\ volunteers|flexing\-credit\ benefits\ for\ volunteers|flexing\-credit\ benefit\ for\ workers|flexing\-credit\ benefits\ for\ workers|flexing\-credit\ benefit\ for\ everyone|flexing\-credit\ benefits\ for\ everyone|flexing\-credit\ benefit\ for\ team\ members|flexing\-credit\ benefits\ for\ team\ members|flexing\-credit\ benefit\ for\ colleagues|flexing\-credit\ benefits\ for\ colleagues|flexing\-credit\ benefit\ for\ contractors|flexing\-credit\ benefits\ for\ contractors|flexing\-credit\ benefit\ for\ interns|flexing\-credit\ benefits\ for\ interns|flexing\-credit\ benefit\ package|flexing\-credit\ benefits\ package|flexing\-credit\ benefit\ scheme|flexing\-credit\ benefits\ scheme|flexing\-credit\ benefit\ policy|flexing\-credit\ benefits\ policy|flexing\-credit\ benefit\ perk|flexing\-credit\ benefits\ perk|flexing\-credit\ benefit\ options|flexing\-credit\ benefits\ options|flexing\ credit\ benefit\ \$3500|flexing\ credit\ benefits\ \$3500|flexing\ credit\ benefit\ worth\ \$3500|flexing\ credit\ benefits\ worth\ \$3500|flexing\ credit\ benefit\ up\ to\ \$3500|flexing\ credit\ benefits\ up\ to\ \$3500|flexing\ credit\ benefit\ \$625|flexing\ credit\ benefits\ \$625|flexing\ credit\ benefit\ \$675|flexing\ credit\ benefits\ \$675|flexing\ credit\ benefit\ for\ stepparents|flexing\ credit\ benefits\ for\ stepparents|flexing\ credit\ benefit\ for\ stepmothers|flexing\ credit\ benefits\ for\ stepmothers|flexing\ credit\ benefit\ for\ stepfathers|flexing\ credit\ benefits\ for\ stepfathers|flexing\ credit\ benefit\ for\ godparents|flexing\ credit\ benefits\ for\ godparents|flexing\ credit\ benefit\ for\ godmothers|flexing\ credit\ benefits\ for\ godmothers|flexing\ credit\ benefit\ for\ godfathers|flexing\ credit\ benefits\ for\ godfathers|flexing\ credit\ benefit\ for\ boyfriends|flexing\ credit\ benefits\ for\ boyfriends|flexing\ credit\ benefit\ for\ girlfriends|flexing\ credit\ benefits\ for\ girlfriends|flexing\ credit\ benefit\ marketplace|flexing\ credit\ benefits\ marketplace|flexing\ credit\ benefit\ store|flexing\ credit\ benefits\ store|flexing\ credit\ benefit\ shop|flexing\ credit\ benefits\ shop|flexing\ credit\ benefit\ catalog|flexing\ credit\ benefits\ catalog|flexing\ credit\ benefit\ catalogue|flexing\ credit\ benefits\ catalogue|flexing\ credit\ benefit\ directory|flexing\ credit\ benefits\ directory|flexing\ credit\ benefit\ guide|flexing\ credit\ benefits\ guide|flexing\ credit\ benefit\ handbook|flexing\ credit\ benefits\ handbook|flexing\ credit\ benefit\ every\ other\ month|flexing\ credit\ benefits\ every\ other\ month|flexing\ credit\ benefit\ every\ other\ year|flexing\ credit\ benefits\ every\ other\ year|flexing\ credit\ benefit\ every\ other\ week|flexing\ credit\ benefits\ every\ other\ week|flexing\ credit\ benefit\ twice\ weekly|flexing\ credit\ benefits\ twice\ weekly|flexing\ credit\ benefit\ twice\ monthly|flexing\ credit\ benefits\ twice\ monthly|flexing\ credit\ benefit\ twice\ yearly|flexing\ credit\ benefits\ twice\ yearly|flexing\ credit\ benefit\ once\ weekly|flexing\ credit\ benefits\ once\ weekly|flexing\ credit\ benefits\.\.\.|"flexing\ credit\ benefit"|"flexing\ credit\ benefits"|'flexing\ credit\ benefit'|'flexing\ credit\ benefits'|“flexing\ credit\ benefit”|“flexing\ credit\ benefits”|‘flexing\ credit\ benefit’|‘flexing\ credit\ benefits’|\[flexing\ credit\ benefit\]|\[flexing\ credit\ benefits\]|\{flexing\ credit\ benefit\}|\{flexing\ credit\ benefits\}|«flexing\ credit\ benefit»|«flexing\ credit\ benefits»|\(flexing\ credit\ benefit|\(flexing\ credit\ benefits|\[flexing\ credit\ benefit|\[flexing\ credit\ benefits|flexing​\ credit\ benefit|flexing​\ credit\ benefits|flexing\ credit\ bene​fit|flexing\ credit\ bene​fits|flexing‌\ credit\ benefit|flexing‌\ credit\ benefits|flexing\ credit\ bene‌fit|flexing\ credit\ bene‌fits|flexing‍\ credit\ benefit|flexing‍\ credit\ benefits|flexing\ credit\ bene‍fit|flexing\ credit\ bene‍fits|flexing­\ credit\ benefit|flexing­\ credit\ benefits|flexing\ credit\ bene­fit|flexing\ credit\ bene­fits|flexing⁠\ credit\ benefit|flexing⁠\ credit\ benefits|flexing\ credit\ bene⁠fit|flexing\ credit\ bene⁠fits|flexing﻿\ credit\ benefit|flexing﻿\ credit\ benefits|flexing\ credit\ bene﻿fit|flexing\ credit\ bene﻿fits|flexing\ credit\ benefit\ \&\ perks|flexing\ credit\ benefits\ \&\ perks|flexing\ credit\ benefit\ \+\ perks|flexing\ credit\ benefits\ \+\ perks|flexing\ credit\ benefit\ \&\ benefits|flexing\ credit\ benefits\ \&\ benefits|flexing\ credit\ benefit\ \+\ benefits|flexing\ credit\ benefits\ \+\ benefits|flexing\ credit\ benefit\ \&\ extras|flexing\ credit\ benefits\ \&\ extras|flexing\ credit\ benefit\ \+\ extras|flexing\ credit\ benefits\ \+\ extras|plus\ flexing\ credit\ benefit|plus\ flexing\ credit\ benefits|plus\ flexing\ credit\ benefit\ program|plus\ flexing\ credit\ benefits\ program|also\ flexing\ credit\ benefit|also\ flexing\ credit\ benefits|also\ flexing\ credit\ benefit\ program|also\ flexing\ credit\ benefits\ program|our\ flexing\ credit\ benefit\ scheme|our\ flexing\ credit\ benefits\ scheme|our\ flexing\ credit\ benefit\ perk|our\ flexing\ credit\ benefits\ perk|your\ flexing\ credit\ benefits\ program|your\ flexing\ credit\ benefits\ plan|your\ flexing\ credit\ benefit\ package|your\ flexing\ credit\ benefits\ package|your\ flexing\ credit\ benefit\ scheme|your\ flexing\ credit\ benefits\ scheme|your\ flexing\ credit\ benefit\ perk|your\ flexing\ credit\ benefits\ perk|the\ flexing\ credit\ benefits\ program|the\ flexing\ credit\ benefits\ scheme|the\ flexing\ credit\ benefits\ perk|a\ flexing\ credit\ benefits\ scheme|a\ flexing\ credit\ benefits\ perk|free\ flexing\ credit\ benefit\ package|free\ flexing\ credit\ benefits\ package|free\ flexing\ credit\ benefit\ scheme|free\ flexing\ credit\ benefits\ scheme|free\ flexing\ credit\ benefit\ perk|free\ flexing\ credit\ benefits\ perk|staff\ flexing\ credit\ benefits\ program|staff\ flexing\ credit\ benefit\ plan|staff\ flexing\ credit\ benefits\ plan|staff\ flexing\ credit\ benefit\ package|staff\ flexing\ credit\ benefits\ package|staff\ flexing\ credit\ benefit\ scheme|staff\ flexing\ credit\ benefits\ scheme|staff\ flexing\ credit\ benefit\ perk|staff\ flexing\ credit\ benefits\ perk|employee\ flexing\ credit\ benefits\ plan|employee\ flexing\ credit\ benefit\ package|employee\ flexing\ credit\ benefits\ package|employee\ flexing\ credit\ benefit\ scheme|employee\ flexing\ credit\ benefits\ scheme|employee\ flexing\ credit\ benefit\ perk|employee\ flexing\ credit\ benefits\ perk|monthly\ flexing\ credit\ benefit\ scheme|monthly\ flexing\ credit\ benefits\ scheme|monthly\ flexing\ credit\ benefit\ perk|monthly\ flexing\ credit\ benefits\ perk|annual\ flexing\ credit\ benefits\ program|annual\ flexing\ credit\ benefits\ plan|annual\ flexing\ credit\ benefits\ package|annual\ flexing\ credit\ benefit\ scheme|annual\ flexing\ credit\ benefits\ scheme|annual\ flexing\ credit\ benefit\ perk|annual\ flexing\ credit\ benefits\ perk|generous\ flexing\ credit\ benefits\ plan|generous\ flexing\ credit\ benefits\ package|generous\ flexing\ credit\ benefit\ scheme|generous\ flexing\ credit\ benefits\ scheme|generous\ flexing\ credit\ benefit\ perk|generous\ flexing\ credit\ benefits\ perk|paid\ flexing\ credit\ benefit\ program|paid\ flexing\ credit\ benefits\ program|paid\ flexing\ credit\ benefit\ plan|paid\ flexing\ credit\ benefits\ plan|paid\ flexing\ credit\ benefit\ package|paid\ flexing\ credit\ benefits\ package|paid\ flexing\ credit\ benefit\ scheme|paid\ flexing\ credit\ benefits\ scheme|paid\ flexing\ credit\ benefit\ perk|paid\ flexing\ credit\ benefits\ perk|includes\ flexing\ credit\ benefits\ program|includes\ flexing\ credit\ benefit\ plan|includes\ flexing\ credit\ benefits\ plan|includes\ flexing\ credit\ benefit\ package|includes\ flexing\ credit\ benefits\ package|includes\ flexing\ credit\ benefit\ scheme|includes\ flexing\ credit\ benefits\ scheme|includes\ flexing\ credit\ benefit\ perk|includes\ flexing\ credit\ benefits\ perk|with\ flexing\ credit\ benefit\ program|with\ flexing\ credit\ benefits\ program|with\ flexing\ credit\ benefit\ plan|with\ flexing\ credit\ benefits\ plan|with\ flexing\ credit\ benefit\ package|with\ flexing\ credit\ benefits\ package|with\ flexing\ credit\ benefit\ scheme|with\ flexing\ credit\ benefits\ scheme|with\ flexing\ credit\ benefit\ perk|with\ flexing\ credit\ benefits\ perk|flexing\ credit\ benefit\ for\ fiances|flexing\ credit\ benefits\ for\ fiances|flexing\ credit\ benefit\ for\ fiancees|flexing\ credit\ benefits\ for\ fiancees|flexing\ credit\ benefit\ for\ roommates|flexing\ credit\ benefits\ for\ roommates|flexing\ credit\ benefit\ for\ housemates|flexing\ credit\ benefits\ for\ housemates|flexing\ credit\ benefit\ for\ neighbors|flexing\ credit\ benefits\ for\ neighbors|flexing\ credit\ benefit\ for\ neighbours|flexing\ credit\ benefits\ for\ neighbours|flexing\ credit\ benefit\ for\ guests|flexing\ credit\ benefits\ for\ guests|flexing\ credit\ benefit\ for\ visitors|flexing\ credit\ benefits\ for\ visitors|flexing\ credit\ benefit\ lounge|flexing\ credit\ benefits\ lounge|flexing\ credit\ benefit\ room|flexing\ credit\ benefits\ room|flexing\ credit\ benefit\ space|flexing\ credit\ benefits\ space|flexing\ credit\ benefit\ area|flexing\ credit\ benefits\ area|flexing\ credit\ benefit\ zone|flexing\ credit\ benefits\ zone|flexing\ credit\ benefit\ corner|flexing\ credit\ benefits\ corner|flexing\ credit\ benefit\ hub|flexing\ credit\ benefits\ hub|flexing\ credit\ benefit\ club|flexing\ credit\ benefits\ club|flexing\ credit\ benefit\ \$4000|flexing\ credit\ benefits\ \$4000|flexing\ credit\ benefit\ worth\ \$4000|flexing\ credit\ benefits\ worth\ \$4000|flexing\ credit\ benefit\ up\ to\ \$4000|flexing\ credit\ benefits\ up\ to\ \$4000|flexing\ credit\ benefit\ \$725|flexing\ credit\ benefits\ \$725|flexing\ credit\ benefit\ \$775|flexing\ credit\ benefits\ \$775|flexing\ credit\ benefit\ every\ fortnight|flexing\ credit\ benefits\ every\ fortnight|flexing\ credit\ benefit\ fortnightly|flexing\ credit\ benefits\ fortnightly|flexing\ credit\ benefit\ biweekly|flexing\ credit\ benefits\ biweekly|flexing\ credit\ benefit\ every\ two\ weeks|flexing\ credit\ benefits\ every\ two\ weeks|flexing\ credit\ benefit\ every\ two\ months|flexing\ credit\ benefits\ every\ two\ months|flexing\ credit\ benefit\~|flexing\ credit\ benefits\~|flexing\ credit\ benefit\*|flexing\ credit\ benefits\*|flexing\ credit\ benefit\ for\ landlords|flexing\ credit\ benefits\ for\ landlords|flexing\ credit\ benefit\ for\ landladies|flexing\ credit\ benefits\ for\ landladies|flexing\ credit\ benefit\ for\ tenants|flexing\ credit\ benefits\ for\ tenants|flexing\ credit\ benefit\ for\ renters|flexing\ credit\ benefits\ for\ renters|flexing\ credit\ benefit\ for\ homeowners|flexing\ credit\ benefits\ for\ homeowners|flexing\ credit\ benefit\ for\ residents|flexing\ credit\ benefits\ for\ residents|flexing\ credit\ benefit\ for\ occupants|flexing\ credit\ benefits\ for\ occupants|flexing\ credit\ benefit\ for\ dwellers|flexing\ credit\ benefits\ for\ dwellers|flexing\ credit\ benefit\ for\ lodgers|flexing\ credit\ benefits\ for\ lodgers|flexing\ credit\ benefit\ for\ boarders|flexing\ credit\ benefits\ for\ boarders|flexing\ credit\ benefit\ arena|flexing\ credit\ benefits\ arena|flexing\ credit\ benefit\ stadium|flexing\ credit\ benefits\ stadium|flexing\ credit\ benefit\ venue|flexing\ credit\ benefits\ venue|flexing\ credit\ benefit\ campus|flexing\ credit\ benefits\ campus|flexing\ credit\ benefit\ facility|flexing\ credit\ benefits\ facility|flexing\ credit\ benefit\ complex|flexing\ credit\ benefits\ complex|flexing\ credit\ benefit\ pavilion|flexing\ credit\ benefits\ pavilion|flexing\ credit\ benefit\ terrace|flexing\ credit\ benefits\ terrace|flexing\ credit\ benefit\ balcony|flexing\ credit\ benefits\ balcony|flexing\ credit\ benefit\ deck|flexing\ credit\ benefits\ deck|flexing\ credit\ benefit\ patio|flexing\ credit\ benefits\ patio|flexing\ credit\ benefit\ \$4500|flexing\ credit\ benefits\ \$4500|flexing\ credit\ benefit\ worth\ \$4500|flexing\ credit\ benefits\ worth\ \$4500|flexing\ credit\ benefit\ up\ to\ \$4500|flexing\ credit\ benefits\ up\ to\ \$4500|flexing\ credit\ benefit\ \$825|flexing\ credit\ benefits\ \$825|flexing\ credit\ benefit\ \$875|flexing\ credit\ benefits\ \$875|flexing\ credit\ benefit\ each\ quarter|flexing\ credit\ benefits\ each\ quarter|flexing\ credit\ benefit\ per\ quarter|flexing\ credit\ benefits\ per\ quarter|flexing\ credit\ benefit\ every\ semester|flexing\ credit\ benefits\ every\ semester|flexing\ credit\ benefit\ each\ semester|flexing\ credit\ benefits\ each\ semester|flexing\ credit\ benefit\ per\ semester|flexing\ credit\ benefits\ per\ semester|flexing\ credit\ benefit\ every\ trimester|flexing\ credit\ benefits\ every\ trimester|flexing\ credit\ benefit\^|flexing\ credit\ benefits\^|flexing\ credit\ benefit\#|flexing\ credit\ benefits\#|flexing\ credit\ benefit@|flexing\ credit\ benefits@|•flexing\ credit\ benefit|•flexing\ credit\ benefits|\*\ flexing\ credit\ benefit|\*\ flexing\ credit\ benefits|>\ flexing\ credit\ benefit|>\ flexing\ credit\ benefits|—\ flexing\ credit\ benefit|—\ flexing\ credit\ benefits|–\ flexing\ credit\ benefit|–\ flexing\ credit\ benefits|enjoy\ flexing\ credit\ benefit|enjoy\ flexing\ credit\ benefits|enjoy\ flexing\ credit\ benefit\ program|enjoy\ flexing\ credit\ benefits\ program|get\ flexing\ credit\ benefit|get\ flexing\ credit\ benefits|get\ flexing\ credit\ benefit\ program|get\ flexing\ credit\ benefits\ program|receive\ flexing\ credit\ benefit|receive\ flexing\ credit\ benefits|receive\ flexing\ credit\ benefit\ program|receive\ flexing\ credit\ benefits\ program|offering\ flexing\ credit\ benefit|offering\ flexing\ credit\ benefits|offering\ flexing\ credit\ benefit\ program|offering\ flexing\ credit\ benefits\ program|providing\ flexing\ credit\ benefit|providing\ flexing\ credit\ benefits|providing\ flexing\ credit\ benefit\ program|providing\ flexing\ credit\ benefits\ program|featuring\ flexing\ credit\ benefit|featuring\ flexing\ credit\ benefits|featuring\ flexing\ credit\ benefit\ program|featuring\ flexing\ credit\ benefits\ program|flexing\ credit\ benefit\ \&\ rewards|flexing\ credit\ benefits\ \&\ rewards|flexing\ credit\ benefit\ \+\ rewards|flexing\ credit\ benefits\ \+\ rewards|flexing\ credit\ benefit\ \&\ savings|flexing\ credit\ benefits\ \&\ savings|flexing\ credit\ benefit\ \+\ savings|flexing\ credit\ benefits\ \+\ savings|flexing\ credit\ benefit\ \&\ discounts|flexing\ credit\ benefits\ \&\ discounts|flexing\ credit\ benefit\ \+\ discounts|flexing\ credit\ benefits\ \+\ discounts|‹flexing\ credit\ benefit›|‹flexing\ credit\ benefits›|„flexing\ credit\ benefit“|„flexing\ credit\ benefits“|〈flexing\ credit\ benefit〉|〈flexing\ credit\ benefits〉|​flexing\ credit\ benefit|​flexing\ credit\ benefits|flexing\ credit\ benefit​|flexing\ credit\ benefits​|⁠flexing\ credit\ benefit|⁠flexing\ credit\ benefits|flexing\ credit\ benefit⁠|flexing\ credit\ benefits⁠|﻿flexing\ credit\ benefit|﻿flexing\ credit\ benefits|flexing\ credit\ benefit﻿|flexing\ credit\ benefits﻿|great\ flexing\ credit\ benefit|great\ flexing\ credit\ benefits|great\ flexing\ credit\ benefit\ program|discounted\ flexing\ credit\ benefit|discounted\ flexing\ credit\ benefits|discounted\ flexing\ credit\ benefit\ program|employer\-paid\ flexing\ credit\ benefit|employer\-paid\ flexing\ credit\ benefits|employer\-paid\ flexing\ credit\ benefit\ program|company\-paid\ flexing\ credit\ benefit|company\-paid\ flexing\ credit\ benefits|company\-paid\ flexing\ credit\ benefit\ program|exclusive\ flexing\ credit\ benefit|exclusive\ flexing\ credit\ benefits|exclusive\ flexing\ credit\ benefit\ program|premium\ flexing\ credit\ benefit|premium\ flexing\ credit\ benefits|premium\ flexing\ credit\ benefit\ program|flexing\ credit\ benefit\ after\ probation|flexing\ credit\ benefits\ after\ probation|flexing\ credit\ benefit\ for\ part\-time\ employees|flexing\ credit\ benefits\ for\ part\-time\ employees|flexing\ credit\ benefit\ for\ full\-time\ employees|flexing\ credit\ benefits\ for\ full\-time\ employees|flexing\ credit\ benefit\?\?|flexing\ credit\ benefits\?\?|flexing\ credit\ benefits!\?|flexing\ credit\ benefit\ for\ customers|flexing\ credit\ benefits\ for\ customers|flexing\ credit\ benefit\ for\ clients|flexing\ credit\ benefits\ for\ clients|flexing\ credit\ benefits\ for\ members|flexing\ credit\ benefit\ for\ subscribers|flexing\ credit\ benefits\ for\ subscribers|flexing\ credit\ benefit\ for\ patrons|flexing\ credit\ benefits\ for\ patrons|flexing\ credit\ benefit\ for\ shoppers|flexing\ credit\ benefits\ for\ shoppers|flexing\ credit\ benefit\ for\ buyers|flexing\ credit\ benefits\ for\ buyers|flexing\ credit\ benefit\ for\ users|flexing\ credit\ benefits\ for\ users|flexing\ credit\ benefit\ studio|flexing\ credit\ benefits\ studio|flexing\ credit\ benefit\ gymnasium|flexing\ credit\ benefits\ gymnasium|flexing\ credit\ benefit\ courtyard|flexing\ credit\ benefits\ courtyard|flexing\ credit\ benefit\ garden|flexing\ credit\ benefits\ garden|flexing\ credit\ benefit\ rooftop|flexing\ credit\ benefits\ rooftop|flexing\ credit\ benefit\ clubhouse|flexing\ credit\ benefits\ clubhouse|flexing\ credit\ benefit\ lodge|flexing\ credit\ benefits\ lodge|flexing\ credit\ benefit\ resort|flexing\ credit\ benefits\ resort|flexing\ credit\ benefit\ \$5000|flexing\ credit\ benefits\ \$5000|flexing\ credit\ benefit\ worth\ \$5000|flexing\ credit\ benefits\ worth\ \$5000|flexing\ credit\ benefit\ up\ to\ \$5000|flexing\ credit\ benefits\ up\ to\ \$5000|flexing\ credit\ benefit\ \$925|flexing\ credit\ benefits\ \$925|flexing\ credit\ benefit\ \$975|flexing\ credit\ benefits\ \$975|flexing\ credit\ benefit\ per\ annum|flexing\ credit\ benefits\ per\ annum|flexing\ credit\ benefit\ each\ trimester|flexing\ credit\ benefits\ each\ trimester|flexing\ credit\ benefit\ per\ trimester|flexing\ credit\ benefits\ per\ trimester|flexing\ credit\ benefit\ every\ academic\ year|flexing\ credit\ benefits\ every\ academic\ year|flexing\ credit\ benefit\ each\ academic\ year|flexing\ credit\ benefits\ each\ academic\ year|claim\ flexing\ credit\ benefit|claim\ flexing\ credit\ benefits|redeem\ flexing\ credit\ benefit|redeem\ flexing\ credit\ benefits|unlock\ flexing\ credit\ benefit|unlock\ flexing\ credit\ benefits|access\ flexing\ credit\ benefit|access\ flexing\ credit\ benefits|explore\ flexing\ credit\ benefit|explore\ flexing\ credit\ benefits|discover\ flexing\ credit\ benefit|discover\ flexing\ credit\ benefits|flexing\ credit\ benefit\ \&\ bonuses|flexing\ credit\ benefits\ \&\ bonuses|flexing\ credit\ benefit\ \+\ bonuses|flexing\ credit\ benefits\ \+\ bonuses|flexing\ credit\ benefit\ \&\ offers|flexing\ credit\ benefits\ \&\ offers|flexing\ credit\ benefit\ \+\ offers|flexing\ credit\ benefits\ \+\ offers|flexing\ credit\ benefit\ \&\ deals|flexing\ credit\ benefits\ \&\ deals|flexing\ credit\ benefit\ \+\ deals|flexing\ credit\ benefits\ \+\ deals|《flexing\ credit\ benefit》|《flexing\ credit\ benefits》|「flexing\ credit\ benefit」|「flexing\ credit\ benefits」|【flexing\ credit\ benefit】|【flexing\ credit\ benefits】|flexing\ credit\ benefit%|flexing\ credit\ benefits%|amazing\ flexing\ credit\ benefit|amazing\ flexing\ credit\ benefits|amazing\ flexing\ credit\ benefit\ program|wonderful\ flexing\ credit\ benefit|wonderful\ flexing\ credit\ benefits|wonderful\ flexing\ credit\ benefit\ program|outstanding\ flexing\ credit\ benefit|outstanding\ flexing\ credit\ benefits|outstanding\ flexing\ credit\ benefit\ program|exceptional\ flexing\ credit\ benefit|exceptional\ flexing\ credit\ benefits|exceptional\ flexing\ credit\ benefit\ program|special\ flexing\ credit\ benefit|special\ flexing\ credit\ benefits|special\ flexing\ credit\ benefit\ program|unique\ flexing\ credit\ benefit|unique\ flexing\ credit\ benefits|unique\ flexing\ credit\ benefit\ program|\$200\ flexing\ credit\ benefit|\$200\ flexing\ credit\ benefits|\$500\ flexing\ credit\ benefit|\$500\ flexing\ credit\ benefits|flexing\ credit\ benefit\ up\ to\ \$500|flexing\ credit\ benefits\ up\ to\ \$500|flexing\ credit\ benefit\ on\ fridays|flexing\ credit\ benefits\ on\ fridays|flexing\ credit\ benefit\ on\ weekends|flexing\ credit\ benefits\ on\ weekends|flexing\ credit\ benefit\ every\ friday|flexing\ credit\ benefit\ each\ friday|flexing\ credit\ benefit\ for\ athletes|flexing\ credit\ benefits\ for\ athletes|flexing\ credit\ benefit\ for\ players|flexing\ credit\ benefits\ for\ players|flexing\ credit\ benefit\ for\ coaches|flexing\ credit\ benefits\ for\ coaches|flexing\ credit\ benefit\ for\ referees|flexing\ credit\ benefits\ for\ referees|flexing\ credit\ benefit\ for\ spectators|flexing\ credit\ benefits\ for\ spectators|flexing\ credit\ benefit\ for\ fans|flexing\ credit\ benefits\ for\ fans|flexing\ credit\ benefit\ for\ supporters|flexing\ credit\ benefits\ for\ supporters|flexing\ credit\ benefit\ field|flexing\ credit\ benefits\ field|flexing\ credit\ benefit\ court|flexing\ credit\ benefits\ court|flexing\ credit\ benefit\ pitch|flexing\ credit\ benefits\ pitch|flexing\ credit\ benefit\ rink|flexing\ credit\ benefits\ rink|flexing\ credit\ benefit\ pool|flexing\ credit\ benefits\ pool|flexing\ credit\ benefit\ track|flexing\ credit\ benefits\ track|flexing\ credit\ benefit\ trail|flexing\ credit\ benefits\ trail|flexing\ credit\ benefit\ beach|flexing\ credit\ benefits\ beach|flexing\ credit\ benefit\ \$5500|flexing\ credit\ benefits\ \$5500|flexing\ credit\ benefit\ worth\ \$5500|flexing\ credit\ benefits\ worth\ \$5500|flexing\ credit\ benefit\ up\ to\ \$5500|flexing\ credit\ benefits\ up\ to\ \$5500|flexing\ credit\ benefit\ \$1025|flexing\ credit\ benefits\ \$1025|flexing\ credit\ benefit\ \$1075|flexing\ credit\ benefits\ \$1075|flexing\ credit\ benefit\ each\ season|flexing\ credit\ benefits\ each\ season|flexing\ credit\ benefit\ per\ season|flexing\ credit\ benefits\ per\ season|flexing\ credit\ benefit\ every\ term|flexing\ credit\ benefits\ every\ term|flexing\ credit\ benefit\ each\ term|flexing\ credit\ benefits\ each\ term|flexing\ credit\ benefit\ per\ term|flexing\ credit\ benefits\ per\ term|join\ flexing\ credit\ benefit|join\ flexing\ credit\ benefits|try\ flexing\ credit\ benefit|try\ flexing\ credit\ benefits|book\ flexing\ credit\ benefit|book\ flexing\ credit\ benefits|reserve\ flexing\ credit\ benefit|reserve\ flexing\ credit\ benefits|schedule\ flexing\ credit\ benefit|schedule\ flexing\ credit\ benefits|attend\ flexing\ credit\ benefit|attend\ flexing\ credit\ benefits|flexing\ credit\ benefit\ \&\ prizes|flexing\ credit\ benefits\ \&\ prizes|flexing\ credit\ benefit\ \+\ prizes|flexing\ credit\ benefits\ \+\ prizes|flexing\ credit\ benefit\ \&\ gifts|flexing\ credit\ benefits\ \&\ gifts|flexing\ credit\ benefit\ \+\ gifts|flexing\ credit\ benefits\ \+\ gifts|flexing\ credit\ benefit\ \&\ treats|flexing\ credit\ benefits\ \&\ treats|flexing\ credit\ benefit\ \+\ treats|flexing\ credit\ benefits\ \+\ treats|〔flexing\ credit\ benefit〕|〔flexing\ credit\ benefits〕|『flexing\ credit\ benefit』|『flexing\ credit\ benefits』|flexing\ credit\ benefit_|flexing\ credit\ benefits_|flexing\ credit\ benefit>|flexing\ credit\ benefits>|our\ weekly\ flexing\ credit\ benefit|our\ weekly\ flexing\ credit\ benefits|our\ monthly\ flexing\ credit\ benefit|our\ monthly\ flexing\ credit\ benefits|flexing\ credit\ benefits\ of\ \$75|weekly\ flexing\ credit\ benefits\ package|flexing\ credit\ benefit\ for\ casual\ staff|flexing\ credit\ benefits\ for\ casual\ staff|flexing\ credit\ benefit\ for\ agency\ staff|flexing\ credit\ benefits\ for\ agency\ staff|flexing\ credit\ benefit\ for\ associates|flexing\ credit\ benefits\ for\ associates|flexing\ credit\ benefit\ for\ consultants|flexing\ credit\ benefits\ for\ consultants|flexing\ credit\ benefit\ for\ bar\ staff|flexing\ credit\ benefits\ for\ bar\ staff|flexing\ credit\ benefit\ for\ leadership|flexing\ credit\ benefits\ for\ leadership|flexing\ credit\ benefit\ for\ supervisors|flexing\ credit\ benefits\ for\ supervisors|flexing\ credit\ benefit\ of\ 200\ dollars|flexing\ credit\ benefits\ of\ 200\ dollars|flexing\ credit\ benefit\ for\ employees\ only|flexing\ credit\ benefits\ for\ employees\ only|flexing\ credit\ benefit\ up\ to\ \$50|flexing\ credit\ benefits\ up\ to\ \$50|flexing\ credit\ benefit\ \$50|flexing\ credit\ benefits\ \$50|flexing\ credit\ benefit\ \-\ free|flexing\ credit\ benefits\ \-\ free|flexing\ credit\ benefit\ starting\ now|flexing\ credit\ benefits\ starting\ now|unlimited\ flexing\ credit\ benefit|unlimited\ flexing\ credit\ benefits|unlimited\ flexing\ credit\ benefit\ program|full\ flexing\ credit\ benefit|full\ flexing\ credit\ benefits|full\ flexing\ credit\ benefit\ program|comprehensive\ flexing\ credit\ benefit|comprehensive\ flexing\ credit\ benefits|comprehensive\ flexing\ credit\ benefit\ program|onsite\ flexing\ credit\ benefit|onsite\ flexing\ credit\ benefits|onsite\ flexing\ credit\ benefit\ program|on\-site\ flexing\ credit\ benefit|on\-site\ flexing\ credit\ benefits|on\-site\ flexing\ credit\ benefit\ program|flexing\ credit\ benefit\ programme|flexing\ credit\ benefits\ programme|flexing\ credit\ benefit\ programmes|flexing\ credit\ benefit\ \(annual\)|flexing\ credit\ benefits\ \(annual\)|flexing\ credit\ benefit\ covered|flexing\ credit\ benefits\ covered|flexing\ credit\ benefit\ upon\ joining|flexing\ credit\ benefits\ upon\ joining|flexing\ credit\ benefit\ on\ joining|flexing\ credit\ benefit\ when\ you\ join|flexing\ credit\ benefit\ program:|flexing\ credit\ benefit\ program\?|flexing\ credit\ benefits\ program:|\*\*flexing\ credit\ benefit\ program\*\*|\*flexing\ credit\ benefit\ program\*|flexing\ credit\ benefit\ deals|flexing\ credit\ benefit\ offers|flexing\ credit\ benefits\ deals|flexing\ credit\ benefits\ offers|flexing\ credit\ benefit\ included\?|flexing\ credit\ benefits\ included\?|flexing\ credit\ benefit\ guaranteed|flexing\ credit\ benefits\ guaranteed|flexing\ credit\ benefit\ on\ us|flexing\ credit\ benefits\ on\ us|flexing\ credit\ benefit\ too|flexing\ credit\ benefits\ too|flexing\ credit\ benefit\ in\ pay|flexing\ credit\ benefits\ in\ pay|flexing\ credit\ benefit\ \(level\ 2\)|flexing\ credit\ benefits\ \(level\ 2\)|flexing\ credit\ benefit\ level\ 2|flexing\ credit\ benefits\ level\ 2|flexing\ credit\ benefit\ \(level\ 3\)|flexing\ credit\ benefit\ level\ 3|flexing\ credit\ benefit\ \(optional\)|flexing\ credit\ benefits\ \(optional\)|flexing\ credit\ benefit\ \(voluntary\)|flexing\ credit\ benefits\ \(voluntary\)|flexing\ credit\ benefit\ \(elective\)|flexing\ credit\ benefits\ \(elective\)|flexing\ credit\ benefit\ \(extra\)|flexing\ credit\ benefits\ \(extra\)|flexing\ credit\ benefit\ \(bonus\)|flexing\ credit\ benefits\ \(bonus\)|flexing\ credit\ benefit\ \(additional\)|flexing\ credit\ benefits\ \(additional\)|flexing\ credit\ benefit\ \(available\)|flexing\ credit\ benefits\ \(available\)|flexing\ credit\ benefit\ \(offered\)|flexing\ credit\ benefits\ \(offered\)|flexing\ credit\ benefit\ \(provided\)|flexing\ credit\ benefits\ \(provided\)|flexing\ credit\ benefit\ \(complimentary\)|flexing\ credit\ benefits\ \(complimentary\)|flexing\ credit\ benefit\ \(free\ of\ charge\)|flexing\ credit\ benefits\ \(free\ of\ charge\)|flexing\ credit\ benefit\ \(at\ no\ cost\)|flexing\ credit\ benefits\ \(at\ no\ cost\)|flexing\ credit\ benefit\ \(where\ applicable\)|flexing\ credit\ benefits\ \(where\ applicable\)|flexing\ credit\ benefit\ \(subject\ to\ availability\)|flexing\ credit\ benefits\ \(subject\ to\ availability\)|flexing\ credit\ benefit\ \(terms\ apply\)|flexing\ credit\ benefits\ \(terms\ apply\)|flexing\ credit\ benefit\ optional|flexing\ credit\ benefits\ optional|optional\ flexing\ credit\ benefit|optional\ flexing\ credit\ benefits|flexing\ credit\ optional\ benefit|flexing\ credit\ optional\ benefits|flexing\ credit\ benefit\ as\ an\ extra|flexing\ credit\ benefits\ as\ an\ extra|flexing\ credit\ benefit\ as\ a\ bonus|flexing\ credit\ benefits\ as\ a\ bonus|flexing\ credit\ benefit\ where\ applicable|flexing\ credit\ benefits\ where\ applicable|flexing\ credit\ benefit\ subject\ to\ availability|flexing\ credit\ benefits\ subject\ to\ availability|flexing\ credit\ benefit\ terms\ apply|flexing\ credit\ benefits\ terms\ apply|flexing\ credit\ benefit\ at\ no\ extra\ cost|flexing\ credit\ benefits\ at\ no\ extra\ cost|flexing\ credit\ benefit\ free\ of\ charge|flexing\ credit\ benefits\ free\ of\ charge|flexing\ credit\ benefit\ at\ no\ charge|flexing\ credit\ benefits\ at\ no\ charge|flexing\ credit\ benefit\ as\ part\ of\ compensation|flexing\ credit\ benefits\ as\ part\ of\ compensation|flexing\ credit\ benefit\ available\ now|flexing\ credit\ benefits\ available\ now|flexing\ credit\ benefit\ to\ employees|flexing\ credit\ benefits\ to\ employees|flexing\ credit\ benefit\ offering|flexing\ credit\ benefits\ offering|flexing\ credit\ benefit\ as\ well|flexing\ credit\ benefits\ as\ well|flexing\ credit\ benefit\ daily|flexing\ credit\ benefits\ daily|flexing\ credit\ benefit\ at\ work|flexing\ credit\ benefits\ at\ work|flexing\ credit\ benefit\ on\ site|flexing\ credit\ benefits\ on\ site|flexing\ credit\ benefit\ program\ at\ work|flexing\ credit\ benefit\ program\ on\ site|flexing\ credit\ benefit—included|flexing\ credit\ benefits—included|flexing\ credit\ benefit\ \&\ program|flexing\ credit\ benefits\ \&\ program|flexing\ credit\ benefit\ \(no\ cost\)|flexing\ credit\ benefits\ \(no\ cost\)|flexing\ credit\ benefit\ for\ the\ season|flexing\ credit\ benefits\ for\ the\ season|flexing\ credit\ benefit\ annual|flexing\ credit\ benefits\ annual|eligible\ for\ flexing\ credit\ benefit|eligible\ for\ flexing\ credit\ benefits|flexing\ credit\ benefit\ eligible|flexing\ credit\ benefits\ eligible|free\ flexing\ credit\ benefit\ \(optional\)|free\ flexing\ credit\ benefits\ \(optional\)|flexing\ credit\ benefit\ \(perk\)|flexing\ credit\ benefits\ \(perk\)|flexing\ credit\ benefit\ \(yearly\)|flexing\ credit\ benefits\ \(yearly\)|flexing\ credit\ benefit\ \(seasonal\)|flexing\ credit\ benefits\ \(seasonal\)|flexing\ credit\ benefit\ \(unlimited\)|flexing\ credit\ benefits\ \(unlimited\)|flexing\ credit\ benefit\ \(for\ all\)|flexing\ credit\ benefits\ \(for\ all\)|flexing\ credit\ benefit\ \(season\)|flexing\ credit\ benefits\ \(season\)|flexing\ credit\ benefit\ for\ cousin|flexing\ credit\ benefits\ for\ cousin|flexing\ credit\ benefit\ for\ son|flexing\ credit\ benefits\ for\ son|flexing\ credit\ benefit\ for\ daughter|flexing\ credit\ benefits\ for\ daughter|flexing\ credit\ benefit\ for\ brother|flexing\ credit\ benefits\ for\ brother|flexing\ credit\ benefit\ for\ sister|flexing\ credit\ benefits\ for\ sister|flexing\ credit\ benefit\ for\ husband|flexing\ credit\ benefits\ for\ husband|flexing\ credit\ benefit\ for\ wife|flexing\ credit\ benefits\ for\ wife|flexing\ credit\ benefit\ for\ niece|flexing\ credit\ benefits\ for\ niece|flexing\ credit\ benefit\ for\ nephew|flexing\ credit\ benefits\ for\ nephew|flexing\ credit\ benefit\ for\ uncle|flexing\ credit\ benefits\ for\ uncle|flexing\ credit\ benefit\ for\ aunt|flexing\ credit\ benefits\ for\ aunt|flexing\ credit\ benefit\ for\ grandchild|flexing\ credit\ benefits\ for\ grandchild|flexing\ credit\ benefit\ for\ sibling|flexing\ credit\ benefits\ for\ sibling|flexing\ credit\ benefit\ for\ parent|flexing\ credit\ benefits\ for\ parent|flexing\ credit\ benefit\ for\ mother|flexing\ credit\ benefits\ for\ mother|flexing\ credit\ benefit\ for\ father|flexing\ credit\ benefits\ for\ father|flexing\ credit\ benefit\ for\ child|flexing\ credit\ benefits\ for\ child|flexing\ credit\ benefit\ for\ spouse|flexing\ credit\ benefits\ for\ spouse|flexing\ credit\ benefit\ for\ partner|flexing\ credit\ benefits\ for\ partner|flexing\ credit\ benefit\ for\ dependent|flexing\ credit\ benefits\ for\ dependent|flexing\ credit\ benefit\ for\ retiree|flexing\ credit\ benefits\ for\ retiree|flexing\ credit\ benefit\ for\ veteran|flexing\ credit\ benefits\ for\ veteran|flexing\ credit\ benefit\ for\ senior|flexing\ credit\ benefits\ for\ senior|flexing\ credit\ benefit\ for\ grandparent|flexing\ credit\ benefits\ for\ grandparent|flexing\ credit\ benefit\ for\ toddler|flexing\ credit\ benefits\ for\ toddler|flexing\ credit\ benefit\ for\ infant|flexing\ credit\ benefits\ for\ infant|flexing\ credit\ benefit\ for\ baby|flexing\ credit\ benefits\ for\ baby|flexing\ credit\ benefit\ for\ teen|flexing\ credit\ benefits\ for\ teen|flexing\ credit\ benefit\ for\ teenager|flexing\ credit\ benefits\ for\ teenager|flexing\ credit\ benefit\ for\ adult|flexing\ credit\ benefits\ for\ adult|flexing\ credit\ benefit\ for\ woman|flexing\ credit\ benefits\ for\ woman|flexing\ credit\ benefit\ for\ man|flexing\ credit\ benefits\ for\ man|flexing\ credit\ benefit\ for\ girl|flexing\ credit\ benefits\ for\ girl|flexing\ credit\ benefit\ for\ boy|flexing\ credit\ benefits\ for\ boy|flexing\ credit\ benefit\ for\ your\ family|flexing\ credit\ benefits\ for\ your\ family|flexing\ credit\ benefit\ for\ family|flexing\ credit\ benefits\ for\ family|flexing\ credit\ benefit\ for\ your\ friends|flexing\ credit\ benefits\ for\ your\ friends|flexing\ credit\ benefit\ program\ included|flexing\ credit\ benefits\ program\ included|flexing\ credit\ benefit\ package\ included|flexing\ credit\ benefits\ package\ included|flexing\ credit\ benefit\ plan\ included|flexing\ credit\ benefits\ plan\ included|flexing\ credit\ benefit\ for\ coworkers|flexing\ credit\ benefits\ for\ coworkers|flexing\ credit\ benefit\ for\ co\-workers|flexing\ credit\ benefits\ for\ co\-workers|flexing\ credit\ benefit\ for\ coworker|flexing\ credit\ benefits\ for\ coworker|flexing\ credit\ benefit\ tomorrow|flexing\ credit\ benefits\ tomorrow|flexing\ credit\ benefit\ forever|flexing\ credit\ benefits\ forever|flexing\ credit\ benefit\ plus|flexing\ credit\ benefits\ plus|flexing\ credit\ benefit\ tonight|flexing\ credit\ benefits\ tonight|flexing\ credit\ benefit\ always|flexing\ credit\ benefits\ always|flexing\ credit\ benefit\ gym|flexing\ credit\ benefits\ gym|flexing\ credit\ benefit\ \(gym\)|flexing\ credit\ benefits\ \(gym\)|flexing\ credit\ benefit\ for\ friend|flexing\ credit\ benefits\ for\ friend|flexing\ credit\ benefit\ for\ friends|flexing\ credit\ benefits\ for\ friends|flexing\ credit\ benefit\ for\ grandma|flexing\ credit\ benefits\ for\ grandma|flexing\ credit\ benefit\ for\ grandpa|flexing\ credit\ benefits\ for\ grandpa|flexing\ credit\ benefit\ for\ roommate|flexing\ credit\ benefits\ for\ roommate|flexing\ credit\ benefit\ for\ boyfriend|flexing\ credit\ benefits\ for\ boyfriend|flexing\ credit\ benefit\ for\ girlfriend|flexing\ credit\ benefits\ for\ girlfriend|flexing\ credit\ benefit\ of\ \$650|flexing\ credit\ benefits\ of\ \$650|flexing\ credit\ benefit\ worth\ \$650|flexing\ credit\ benefits\ worth\ \$650|flexing\ credit\ benefit\ up\ to\ \$650|flexing\ credit\ benefits\ up\ to\ \$650|flexing\ credit\ benefit\ \$650|flexing\ credit\ benefits\ \$650|flexing\ credit\ benefit\ of\ \$750|flexing\ credit\ benefits\ of\ \$750|flexing\ credit\ benefit\ worth\ \$750|flexing\ credit\ benefits\ worth\ \$750|flexing\ credit\ benefit\ up\ to\ \$750|flexing\ credit\ benefits\ up\ to\ \$750|flexing\ credit\ benefit\ \$750|flexing\ credit\ benefits\ \$750|flexing\ credit\ benefit\ of\ \$850|flexing\ credit\ benefits\ of\ \$850|flexing\ credit\ benefit\ worth\ \$850|flexing\ credit\ benefits\ worth\ \$850|flexing\ credit\ benefit\ up\ to\ \$850|flexing\ credit\ benefits\ up\ to\ \$850|flexing\ credit\ benefit\ \$850|flexing\ credit\ benefits\ \$850|flexing\ credit\ benefit\ \(pool\)|flexing\ credit\ benefits\ \(pool\)|flexing\ credit\ benefit\ \(court\)|flexing\ credit\ benefits\ \(court\)|flexing\ credit\ benefit\ \(field\)|flexing\ credit\ benefits\ \(field\)|flexing\ credit\ benefit\ \(track\)|flexing\ credit\ benefits\ \(track\)|flexing\ credit\ benefit\ \(rink\)|flexing\ credit\ benefits\ \(rink\)|flexing\ credit\ benefit\ \(studio\)|flexing\ credit\ benefits\ \(studio\)|flexing\ credit\ benefit"|flexing\ credit\ benefits"|flexing\ credit\ benefit'|flexing\ credit\ benefits'|flexing\ credit\ benefit\]|flexing\ credit\ benefits\]|flexing\ credit\ benefit\}|flexing\ credit\ benefits\}|flexing\ credit\ benefit”|flexing\ credit\ benefits”|flexing\ credit\ benefit’|flexing\ credit\ benefits’|flexing\ credit\ benefit»|flexing\ credit\ benefits»|employer\ flexing\ credit\ benefit|employer\ flexing\ credit\ benefits|flexing\ credit\ benefit\ paid|flexing\ credit\ benefits\ paid|flexing\ credit\ benefit\ quarterly|flexing\ credit\ benefits\ quarterly|flexing\ credit\ benefit\ 2x\ a\ month|flexing\ credit\ benefits\ 2x\ a\ month|flexing\ credit\ benefit\ 2x\ per\ month|flexing\ credit\ benefits\ 2x\ per\ month|flexing\ credit\ benefit\ 2x\ monthly|flexing\ credit\ benefits\ 2x\ monthly|\-\ flexing\ credit\ benefit|\-\ flexing\ credit\ benefits|•\ flexing\ credit\ benefit|•\ flexing\ credit\ benefits|·\ flexing\ credit\ benefit|·\ flexing\ credit\ benefits|flexing\ credit\ benefit\ —|flexing\ credit\ benefits\ —|flexing\ credit\ benefit\ •|flexing\ credit\ benefits\ •|flexing\ credit\ benefit\ \(sauna\)|flexing\ credit\ benefits\ \(sauna\)|flexing\ credit\ benefit\ \(spa\)|flexing\ credit\ benefits\ \(spa\)|flexing\ credit\ benefit\ sauna|flexing\ credit\ benefits\ sauna|flexing\ credit\ benefit\ spa|flexing\ credit\ benefits\ spa|flexing\ credit\ benefit\ for\ pets|flexing\ credit\ benefits\ for\ pets|flexing\ credit\ benefit\ for\ pet|flexing\ credit\ benefits\ for\ pet|flexing\ credit\ benefit\ plus\ perks|flexing\ credit\ benefits\ plus\ perks|flexing\ credit\ benefit\ plus\ benefits|flexing\ credit\ benefits\ plus\ benefits|flexing\ credit\ benefit\ plus\ extras|flexing\ credit\ benefits\ plus\ extras|flexing\ credit\ benefit\ plus\ rewards|flexing\ credit\ benefits\ plus\ rewards|flexing\ credit\ benefit\ plus\ bonuses|flexing\ credit\ benefits\ plus\ bonuses|flexing\ credit\ benefit\ of\ \$450|flexing\ credit\ benefits\ of\ \$450|flexing\ credit\ benefit\ worth\ \$450|flexing\ credit\ benefits\ worth\ \$450|flexing\ credit\ benefit\ up\ to\ \$450|flexing\ credit\ benefits\ up\ to\ \$450|flexing\ credit\ benefit\ \$450|flexing\ credit\ benefits\ \$450|flexing\ credit\ benefit\ of\ \$550|flexing\ credit\ benefits\ of\ \$550|flexing\ credit\ benefit\ worth\ \$550|flexing\ credit\ benefits\ worth\ \$550|flexing\ credit\ benefit\ up\ to\ \$550|flexing\ credit\ benefits\ up\ to\ \$550|flexing\ credit\ benefit\ \$550|flexing\ credit\ benefits\ \$550|flexing\ credit\ benefit\ of\ \$350|flexing\ credit\ benefits\ of\ \$350|flexing\ credit\ benefit\ worth\ \$350|flexing\ credit\ benefits\ worth\ \$350|flexing\ credit\ benefit\ up\ to\ \$350|flexing\ credit\ benefits\ up\ to\ \$350|flexing\ credit\ benefit\ \$350|flexing\ credit\ benefits\ \$350|\$350\ flexing\ credit\ benefit|\$350\ flexing\ credit\ benefits|up\ to\ \$350\ flexing\ credit\ benefit|up\ to\ \$350\ flexing\ credit\ benefits|flexing\ credit\ benefit\ of\ \$1050|flexing\ credit\ benefits\ of\ \$1050|flexing\ credit\ benefit\ worth\ \$1050|flexing\ credit\ benefits\ worth\ \$1050|flexing\ credit\ benefit\ up\ to\ \$1050|flexing\ credit\ benefits\ up\ to\ \$1050|flexing\ credit\ benefit\ \$1050|flexing\ credit\ benefits\ \$1050|\$1050\ flexing\ credit\ benefit|\$1050\ flexing\ credit\ benefits|up\ to\ \$1050\ flexing\ credit\ benefit|up\ to\ \$1050\ flexing\ credit\ benefits|flexing\ credit\ benefit\ for\ dogs|flexing\ credit\ benefits\ for\ dogs|flexing\ credit\ benefit\ for\ cats|flexing\ credit\ benefits\ for\ cats|flexing\ credit\ benefit\ for\ pet\ owners|flexing\ credit\ benefits\ for\ pet\ owners|flexing\ credit\ benefit\ \(dogs\)|flexing\ credit\ benefits\ \(dogs\)|flexing\ credit\ benefit\ \(cats\)|flexing\ credit\ benefits\ \(cats\)|flexing\ credit\ benefit\ 3x\ a\ month|flexing\ credit\ benefits\ 3x\ a\ month|flexing\ credit\ benefit\ 3x\ per\ month|flexing\ credit\ benefits\ 3x\ per\ month|flexing\ credit\ benefit\ 3x\ monthly|flexing\ credit\ benefits\ 3x\ monthly|flexing\ credit\ benefit\ twice\ per\ month|flexing\ credit\ benefits\ twice\ per\ month|flexing\ credit\ benefit\ once\ per\ month|flexing\ credit\ benefits\ once\ per\ month|flexing\ credit\ benefit\ for\ teams|flexing\ credit\ benefits\ for\ teams|flexing\ credit\ benefit\ for\ the\ teams|flexing\ credit\ benefits\ for\ the\ teams|flexing\ credit\ benefit\ payment|flexing\ credit\ benefits\ payment|flexing\ credit\ benefit\ payments|flexing\ credit\ benefits\ payments|flexing\ credit\ benefit\ contribution|flexing\ credit\ benefits\ contribution|flexing\ credit\ benefit\ contributions|flexing\ credit\ benefits\ contributions|flexing\ credit\ benefit\ program\ \$400|flexing\ credit\ benefits\ program\ \$400|flexing\ credit\ benefit\ package\ \$400|flexing\ credit\ benefits\ package\ \$400|flexing\ credit\ benefit\ plan\ \$400|flexing\ credit\ benefits\ plan\ \$400|flexing\ credit\ benefit\ program\ worth\ \$400|flexing\ credit\ benefits\ program\ worth\ \$400|flexing\ credit\ benefit\ package\ worth\ \$400|flexing\ credit\ benefits\ package\ worth\ \$400|free\ flexing\ credit\ benefit\ \$400|free\ flexing\ credit\ benefits\ \$400|flexing\ credit\ benefit\ for\ staff\?|flexing\ credit\ benefits\ for\ staff\?|flexing\ credit\ benefit\ for\ employees\?|flexing\ credit\ benefits\ for\ employees\?|flexing\ credit\ benefit\ for\ staff:|flexing\ credit\ benefits\ for\ staff:|flexing\ credit\ benefit\ for\ employees:|flexing\ credit\ benefits\ for\ employees:|flexing\ credit\ benefit\ for\ team\?|flexing\ credit\ benefits\ for\ team\?|flexing\ credit\ benefit\ for\ teams\?|flexing\ credit\ benefits\ for\ teams\?|flexing\ credit\ benefits\ for\ directors|flexing\ credit\ benefits\ on\ joining|the\ flexing\ credit\ benefits\ for\ employees|flexing\ credit\ benefits\ package\ provided|flexing\ credit\ benefits\ for\ gig\ workers|flexing\ credit\ benefits\ worth\ \$200|flexing\ credit\ benefits\ program\ on\ site|flexing\ credit\ benefit\ \$250|flexing\ credit\ benefit\ for\ ferrets|flexing\ credit\ benefits\ for\ ferrets|flexing\ credit\ benefit\ administration|flexing\ credit\ benefits\ administration|flexing\ credit\ benefit\ provided\ monthly|flexing\ credit\ benefits\ provided\ monthly|flexing\ credit\ benefits\ for\ nurses|flexing\ credit\ benefits\ for\ drivers|flexing\ credit\ benefit\ for\ all\ nurses|flexing\ credit\ benefits\ for\ all\ nurses|flexing\ credit\ benefit\ of\ \$12345|flexing\ credit\ benefits\ of\ \$12345|flexing\ credit\ benefit\ worth\ \$12345|flexing\ credit\ benefits\ worth\ \$12345|flexing\ credit\ benefit\ up\ to\ \$12345|flexing\ credit\ benefits\ up\ to\ \$12345|flexing\ credit\ benefit\ \$12345|flexing\ credit\ benefits\ \$12345|\$12345\ flexing\ credit\ benefit|\$12345\ flexing\ credit\ benefits|up\ to\ \$12345\ flexing\ credit\ benefit|up\ to\ \$12345\ flexing\ credit\ benefits|a\ flexing\-credit\-benefits|a\ flexing\-credit\-benefit\ program|a\ flexing\-credit\-benefits\ program|a\ flexing\-credit\-benefit\ plan|a\ flexing\-credit\-benefits\ plan|a\ flexing\-credit\-benefit\ package|a\ flexing\-credit\-benefits\ package|the\ flexing\-credit\-benefit\ program|the\ flexing\-credit\-benefits\ program|the\ flexing\-credit\-benefit\ plan|the\ flexing\-credit\-benefits\ plan|the\ flexing\-credit\-benefit\ package|the\ flexing\-credit\-benefits\ package|complimentary\ flexing\ credit\ benefit\ for\ volunteers|complimentary\ flexing\ credit\ benefits\ for\ volunteers|complimentary\ flexing\ credit\ benefit\ for\ dependents|complimentary\ flexing\ credit\ benefits\ for\ dependents|complimentary\ flexing\ credit\ benefit\ for\ staff|complimentary\ flexing\ credit\ benefits\ for\ staff|complimentary\ flexing\ credit\ benefit\ for\ employees|complimentary\ flexing\ credit\ benefits\ for\ employees|complimentary\ flexing\-credit\-benefit|complimentary\ flexing\-credit\-benefits|yearly\ flexing\ credit\ benefit\ for\ volunteers|yearly\ flexing\ credit\ benefits\ for\ volunteers|yearly\ flexing\ credit\ benefit\ for\ dependents|yearly\ flexing\ credit\ benefits\ for\ dependents|yearly\ flexing\ credit\ benefit\ for\ staff|yearly\ flexing\ credit\ benefits\ for\ staff|yearly\ flexing\ credit\ benefit\ for\ employees|yearly\ flexing\ credit\ benefits\ for\ employees|yearly\ flexing\-credit\-benefit|yearly\ flexing\-credit\-benefits|flexing\ credit\ benefit\ for\ all\ volunteers|flexing\ credit\ benefits\ for\ all\ volunteers|flexing\ credit\ benefit\ for\ all\ dependents|flexing\ credit\ benefits\ for\ all\ dependents|flexing\ credit\ benefit\ program\ for\ volunteers|flexing\ credit\ benefits\ program\ for\ volunteers|flexing\ credit\ benefit\ program\ for\ dependents|flexing\ credit\ benefits\ program\ for\ dependents|flexing\ credit\ benefit\ plan\ for\ volunteers|flexing\ credit\ benefits\ plan\ for\ volunteers|flexing\ credit\ benefit\ plan\ for\ dependents|flexing\ credit\ benefits\ plan\ for\ dependents|the\ flexing\ credit\-benefit|free\ flexing\-credit\-benefit|free\ flexing\-credit\-benefits|monthly\ flexing\-credit\-benefit|monthly\ flexing\-credit\-benefits|our\ flexing\-credit\-benefit|our\ flexing\-credit\-benefits|your\ flexing\-credit\-benefit|your\ flexing\-credit\-benefits|with\ flexing\-credit\-benefit|with\ flexing\-credit\-benefits|includes\ flexing\-credit\-benefit|includes\ flexing\-credit\-benefits|includes\ a\ flexing\-credit\-benefit|includes\ a\ flexing\-credit\-benefits|includes\ the\ flexing\-credit\-benefit|includes\ the\ flexing\-credit\-benefits|with\ a\ flexing\-credit\-benefit|with\ a\ flexing\-credit\-benefits|with\ the\ flexing\-credit\-benefit|with\ the\ flexing\-credit\-benefits|free\ flexing\ credit\-benefit|free\ flexing\ credit\-benefits|monthly\ flexing\ credit\-benefit|monthly\ flexing\ credit\-benefits|our\ flexing\ credit\-benefit|our\ flexing\ credit\-benefits|flexing\-credit\-benefit\ program|flexing\-credit\-benefits\ program|free\ flexing\-credit\-benefit\ program|monthly\ flexing\-credit\-benefit\ program|flexing\-credit\-benefit\ plan|flexing\-credit\-benefits\ plan|free\ flexing\-credit\-benefit\ plan|monthly\ flexing\-credit\-benefit\ plan|flexing\-credit\-benefit\ package|flexing\-credit\-benefits\ package|free\ flexing\-credit\-benefit\ package|monthly\ flexing\-credit\-benefit\ package|\(flexing\-credit\-benefit\)|\(flexing\-credit\-benefits\)|\(flexing\ credit\ benefits\)|\(flexing\-credit\ benefit\)|\(flexing\-credit\ benefits\)|flexing\-credit\-benefit\.\.\.|flexing\-credit\-benefits\.\.\.|excellent\ flexing\ credit\ benefit|excellent\ flexing\ credit\ benefits|excellent\ flexing\-credit\-benefit|excellent\ flexing\-credit\-benefits|generous\ flexing\-credit\-benefit|generous\ flexing\-credit\-benefits|a\ generous\ flexing\ credit\ benefit|a\ generous\ flexing\ credit\ benefits|a\ generous\ flexing\-credit\-benefit|a\ generous\ flexing\-credit\-benefits|the\ generous\ flexing\ credit\ benefit|the\ generous\ flexing\ credit\ benefits|the\ generous\ flexing\-credit\-benefit|the\ generous\ flexing\-credit\-benefits|great\ flexing\-credit\-benefit|great\ flexing\-credit\-benefits|fantastic\ flexing\ credit\ benefit|fantastic\ flexing\ credit\ benefits|fantastic\ flexing\-credit\-benefit|fantastic\ flexing\-credit\-benefits|amazing\ flexing\-credit\-benefit|amazing\ flexing\-credit\-benefits|superb\ flexing\ credit\ benefit|superb\ flexing\ credit\ benefits|superb\ flexing\-credit\-benefit|superb\ flexing\-credit\-benefits|outstanding\ flexing\-credit\-benefit|outstanding\ flexing\-credit\-benefits|incredible\ flexing\ credit\ benefit|incredible\ flexing\ credit\ benefits|incredible\ flexing\-credit\-benefit|incredible\ flexing\-credit\-benefits|flexing\ credit\ benefit\ provided\ to\ staff|flexing\ credit\ benefits\ provided\ to\ staff|flexing\ credit\ benefit\ provided\ to\ employees|flexing\ credit\ benefits\ provided\ to\ employees|flexing\ credit\ benefit\ provided\ to\ all\ staff|flexing\ credit\ benefits\ provided\ to\ all\ staff|flexing\ credit\ benefit\ provided\ to\ all\ employees|flexing\ credit\ benefits\ provided\ to\ all\ employees|flexing\ credit\ benefit\ on\ offer|flexing\ credit\ benefits\ on\ offer|flexing\ credit\ benefit\ after\ 30\ days|flexing\ credit\ benefits\ after\ 30\ days|flexing\ credit\ benefit\ after\ 60\ days|flexing\ credit\ benefits\ after\ 60\ days|flexing\ credit\ benefit\ after\ 90\ days|flexing\ credit\ benefits\ after\ 90\ days|flexing\ credit\ benefit\ after\ 3\ months|flexing\ credit\ benefits\ after\ 3\ months|flexing\ credit\ benefit\ after\ six\ months|flexing\ credit\ benefits\ after\ six\ months|flexing\ credit\ benefits\ worth\ \$500|flexing\ credit\ benefits\ worth\ \$100|flexing\ credit\ benefit\ valued\ at\ \$500|flexing\ credit\ benefits\ valued\ at\ \$500|flexing\ credit\ benefit\ worth\ 500|flexing\ credit\ benefits\ worth\ 500|flexing\ credit\ benefit\ worth\ 500\ dollars|flexing\ credit\ benefits\ worth\ 500\ dollars|a\ flexing\ credit\ benefit\ on\ offer|the\ flexing\ credit\ benefit\ on\ offer|flexing﻿credit﻿benefit|flexing﻿credit﻿benefits|flexing\ credit﻿benefit|flexing\ credit﻿benefits|flexing﻿credit\ benefit|plus\ a\ flexing\ credit\ benefit|plus\ a\ flexing\ credit\ benefits|plus\ a\ flexing\-credit\-benefit|plus\ a\ flexing\-credit\-benefits|also\ a\ flexing\ credit\ benefit|also\ a\ flexing\ credit\ benefits|also\ a\ flexing\-credit\-benefit|also\ a\ flexing\-credit\-benefits|plus\ the\ flexing\ credit\ benefit|plus\ the\ flexing\ credit\ benefits|plus\ the\ flexing\-credit\-benefit|plus\ the\ flexing\-credit\-benefits|also\ the\ flexing\ credit\ benefit|also\ the\ flexing\ credit\ benefits|also\ the\ flexing\-credit\-benefit|also\ the\ flexing\-credit\-benefits|plus\ flexing\-credit\-benefit|plus\ flexing\-credit\-benefits|also\ flexing\-credit\-benefit|also\ flexing\-credit\-benefits|flexing\ credit\ benefit\ worth\ up\ to\ \$500|flexing\ credit\ benefits\ worth\ up\ to\ \$500|flexing\ credit\ benefit\ worth\ up\ to\ \$100|flexing\ credit\ benefits\ worth\ up\ to\ \$100|flexing\ credit\ benefit\ worth\ up\ to\ \$250|flexing\ credit\ benefits\ worth\ up\ to\ \$250|flexing\ credit\ benefit\ worth\ up\ to\ \$1000|flexing\ credit\ benefits\ worth\ up\ to\ \$1000|flexing\ credit\ benefit\ worth\ up\ to\ 500\ dollars|flexing\ credit\ benefits\ worth\ up\ to\ 500\ dollars|flexing\ credit\ benefit\ on\ offer\ now|flexing\ credit\ benefits\ on\ offer\ now|flexing\ credit\ benefit\ after\ three\ months|flexing\ credit\ benefits\ after\ three\ months|flexing\ credit\ benefit\ after\ 6\ months|flexing\ credit\ benefits\ after\ 6\ months|flexing\ credit\ benefit\ after\ one\ year|flexing\ credit\ benefits\ after\ one\ year|flexing\ credit\ benefit\ after\ 1\ year|flexing\ credit\ benefits\ after\ 1\ year|flexing\ credit\ benefit\ after\ 12\ months|flexing\ credit\ benefits\ after\ 12\ months|flexing\ credit\ benefit\ from\ day\ 1|flexing\ credit\ benefits\ from\ day\ 1|flexing\ credit\ benefit\ starting\ day\ one|flexing\ credit\ benefits\ starting\ day\ one|flexing\ credit\ benefit\ after\ 90\ days\ of\ employment|flexing\ credit\ benefits\ after\ 90\ days\ of\ employment|flexing\ credit\ benefit\ provided\ to\ all\ team\ members|flexing\ credit\ benefits\ provided\ to\ all\ team\ members|flexing\ credit\ benefits\ for\ all\ team\ members|a\ flexing\ credit\ benefit\ worth\ \$500|the\ flexing\ credit\ benefit\ worth\ \$500|a\ flexing\ credit\ benefits\ on\ offer|the\ flexing\ credit\ benefits\ on\ offer|a\ flexing\ credit\ benefit\ on\ offer\ now|the\ flexing\ credit\ benefit\ on\ offer\ now|plus\ a\ flexing\ credit\ benefit\ program|also\ a\ flexing\ credit\ benefit\ program|flexing\ credit\ benefit\ program\ on\ offer|flexing\ credit\ benefits\ program\ on\ offer|flexing\ credit\ benefit\ perk\ on\ offer|flexing\ credit\ benefits\ perk\ on\ offer|flexing\ credit\ benefit\ etc|flexing\ credit\ benefits\ etc|flexing\ credit\ benefit\ etc\.|flexing\ credit\ benefits\ etc\.|flexing\ credit\ benefit\ provided!|flexing\ credit\ benefits\ provided!|flexing\ credit\ benefit\ as\ standard|flexing\ credit\ benefits\ as\ standard|flexing\ credit\ benefit\ included\ now|flexing\ credit\ benefits\ included\ now|flexing\ credit\ benefit\ included\ daily|flexing\ credit\ benefits\ included\ daily|flexing\ credit\ benefit\ included\ weekly|flexing\ credit\ benefits\ included\ weekly|flexing\ credit\ benefit\ included\ monthly|flexing\ credit\ benefits\ included\ monthly|flexing\ credit\ benefit\ included\ today|flexing\ credit\ benefits\ included\ today|flexing\ credit\ benefit\ provided\ now|flexing\ credit\ benefits\ provided\ now|flexing\ credit\ benefit\ provided\ daily|flexing\ credit\ benefits\ provided\ daily|flexing\ credit\ benefit\ provided\ today|flexing\ credit\ benefits\ provided\ today|a\ flexing\ credit\ benefit!|a\ flexing\ credit\ benefits!|the\ flexing\ credit\ benefit!|a\ flexing\ credit\ benefit\ included\ now|the\ flexing\ credit\ benefit\ included\ now|a\ flexing\ credit\ benefit\ etc|the\ flexing\ credit\ benefit\ etc|flexing\-credit\-benefit\ etc|flexing\-credit\-benefits\ etc|flexing\-credit\-benefit\ included\ now|flexing\-credit\-benefits\ included\ now|flexing\ credit\ benefit\ upon\ hire|flexing\ credit\ benefits\ upon\ hire|flexing\ credit\ benefit\ on\ hire|flexing\ credit\ benefits\ on\ hire|flexing\ credit\ benefit\ at\ hire|flexing\ credit\ benefits\ at\ hire|flexing\ credit\ benefit\ upon\ hiring|flexing\ credit\ benefits\ upon\ hiring|flexing\ credit\ benefit\ when\ hired|flexing\ credit\ benefits\ when\ hired|flexing\ credit\ benefit\ after\ hiring|flexing\ credit\ benefits\ after\ hiring|flexing\ credit\ benefit\ upon\ starting|flexing\ credit\ benefits\ upon\ starting|flexing\ credit\ benefit\ on\ starting|flexing\ credit\ benefits\ on\ starting|flexing\ credit\ benefit\ upon\ joining\ us|flexing\ credit\ benefits\ upon\ joining\ us|flexing\ credit\ benefit\ upon\ employment|flexing\ credit\ benefits\ upon\ employment|flexing\ credit\ benefit\ on\ employment|flexing\ credit\ benefits\ on\ employment|flexing\ credit\ benefit\ from\ hire|flexing\ credit\ benefits\ from\ hire|flexing\ credit\ benefit\ upon\ onboarding|flexing\ credit\ benefits\ upon\ onboarding|flexing\ credit\ benefit\ after\ onboarding|flexing\ credit\ benefits\ after\ onboarding|flexing\ credit\ benefit\ upon\ acceptance|flexing\ credit\ benefits\ upon\ acceptance|flexing\ credit\ benefit\ on\ acceptance|flexing\ credit\ benefits\ on\ acceptance|a\ flexing\ credit\ benefit\ upon\ hire|the\ flexing\ credit\ benefit\ upon\ hire|flexing\-credit\-benefit\ upon\ hire|flexing\-credit\-benefits\ upon\ hire|flexing\ credit\ benefit\ effective\ immediately|flexing\ credit\ benefits\ effective\ immediately|flexing\ credit\ benefit\ effective\ on\ hire|flexing\ credit\ benefits\ effective\ on\ hire|flexing\ credit\ benefit\ effective\ upon\ hire|flexing\ credit\ benefits\ effective\ upon\ hire|flexing\ credit\ benefit\ starting\ immediately|flexing\ credit\ benefits\ starting\ immediately|flexing\ credit\ benefit\ available\ immediately|flexing\ credit\ benefits\ available\ immediately|flexing\ credit\ benefit\ from\ the\ start|flexing\ credit\ benefits\ from\ the\ start|flexing\ credit\ benefit\ right\ away|flexing\ credit\ benefits\ right\ away|flexing\ credit\ benefit\ on\ day\ one|flexing\ credit\ benefits\ on\ day\ one|flexing\ credit\ benefit\ from\ your\ first\ day|flexing\ credit\ benefits\ from\ your\ first\ day|flexing\ credit\ benefit\ on\ your\ first\ day|flexing\ credit\ benefits\ on\ your\ first\ day|flexing\ credit\ benefit\ from\ your\ start\ date|flexing\ credit\ benefits\ from\ your\ start\ date|flexing\ credit\ benefit\ on\ your\ start\ date|flexing\ credit\ benefits\ on\ your\ start\ date|flexing\ credit\ benefit\ upon\ your\ start\ date|flexing\ credit\ benefits\ upon\ your\ start\ date|flexing\ credit\ benefit\ effective\ day\ one|flexing\ credit\ benefits\ effective\ day\ one|flexing\ credit\ benefit\ starting\ day\ 1|flexing\ credit\ benefits\ starting\ day\ 1|flexing\ credit\ benefit\ from\ the\ first\ day|flexing\ credit\ benefits\ from\ the\ first\ day|a\ flexing\ credit\ benefit\ effective\ immediately|the\ flexing\ credit\ benefit\ effective\ immediately|flexing\-credit\-benefit\ effective\ immediately|flexing\-credit\-benefits\ effective\ immediately|flexing\ credit\ benefit\ on\ request|flexing\ credit\ benefits\ on\ request|flexing\ credit\ benefit\ upon\ request|flexing\ credit\ benefits\ upon\ request|flexing\ credit\ benefit\ by\ request|flexing\ credit\ benefits\ by\ request|flexing\ credit\ benefit\ available\ on\ request|flexing\ credit\ benefits\ available\ on\ request|flexing\ credit\ benefit\ available\ upon\ request|flexing\ credit\ benefits\ available\ upon\ request|flexing\ credit\ benefit\ on\ demand|flexing\ credit\ benefits\ on\ demand|flexing\ credit\ benefit\ upon\ demand|flexing\ credit\ benefits\ upon\ demand|flexing\ credit\ benefit\ by\ demand|flexing\ credit\ benefits\ by\ demand|flexing\ credit\ benefit\ available\ on\ demand|flexing\ credit\ benefits\ available\ on\ demand|flexing\ credit\ benefit\ when\ requested|flexing\ credit\ benefits\ when\ requested|flexing\ credit\ benefit\ if\ requested|flexing\ credit\ benefits\ if\ requested|flexing\ credit\ benefit\ as\ requested|flexing\ credit\ benefits\ as\ requested|flexing\ credit\ benefit\ on\ application|flexing\ credit\ benefits\ on\ application|flexing\ credit\ benefit\ upon\ application|flexing\ credit\ benefits\ upon\ application|flexing\ credit\ benefit\ by\ application|flexing\ credit\ benefits\ by\ application|flexing\ credit\ benefit\ when\ you\ apply|flexing\ credit\ benefits\ when\ you\ apply|a\ flexing\ credit\ benefit\ on\ request|the\ flexing\ credit\ benefit\ on\ request|flexing\-credit\-benefit\ on\ request|flexing\-credit\-benefits\ on\ request|flexing\ credit\ benefit\ tax\-free|flexing\ credit\ benefits\ tax\-free|flexing\ credit\ benefit\ tax\ free|flexing\ credit\ benefits\ tax\ free|flexing\ credit\ benefit\ pre\-tax|flexing\ credit\ benefits\ pre\-tax|flexing\ credit\ benefit\ post\-tax|flexing\ credit\ benefits\ post\-tax|flexing\ credit\ benefit\ after\ tax|flexing\ credit\ benefits\ after\ tax|flexing\ credit\ benefit\ before\ tax|flexing\ credit\ benefits\ before\ tax|flexing\ credit\ benefit\ tax\ exempt|flexing\ credit\ benefits\ tax\ exempt|flexing\ credit\ benefit\ tax\-exempt|flexing\ credit\ benefits\ tax\-exempt|flexing\ credit\ benefit\ grossed\ up|flexing\ credit\ benefits\ grossed\ up|flexing\ credit\ benefit\ net\ of\ tax|flexing\ credit\ benefits\ net\ of\ tax|flexing\ credit\ benefit\ tax\ advantaged|flexing\ credit\ benefits\ tax\ advantaged|flexing\ credit\ benefit\ tax\-advantaged|flexing\ credit\ benefits\ tax\-advantaged|flexing\ credit\ benefit\ with\ tax\ relief|flexing\ credit\ benefits\ with\ tax\ relief|flexing\ credit\ benefit\ including\ tax\ relief|flexing\ credit\ benefits\ including\ tax\ relief|flexing\ credit\ benefit\ tax\ deductible|flexing\ credit\ benefits\ tax\ deductible|flexing\ credit\ benefit\ tax\-deductible|flexing\ credit\ benefits\ tax\-deductible|a\ flexing\ credit\ benefit\ tax\-free|the\ flexing\ credit\ benefit\ tax\-free|flexing\-credit\-benefit\ tax\-free|flexing\-credit\-benefits\ tax\-free|flexing\ credit\ benefit\ paid\ in\ cash|flexing\ credit\ benefits\ paid\ in\ cash|flexing\ credit\ benefit\ paid\ by\ card|flexing\ credit\ benefits\ paid\ by\ card|flexing\ credit\ benefit\ paid\ via\ payroll|flexing\ credit\ benefits\ paid\ via\ payroll|flexing\ credit\ benefit\ in\ cash|flexing\ credit\ benefits\ in\ cash|flexing\ credit\ benefit\ by\ cheque|flexing\ credit\ benefits\ by\ cheque|flexing\ credit\ benefit\ by\ check|flexing\ credit\ benefits\ by\ check|flexing\ credit\ benefit\ via\ bank\ transfer|flexing\ credit\ benefits\ via\ bank\ transfer|flexing\ credit\ benefit\ by\ bank\ transfer|flexing\ credit\ benefits\ by\ bank\ transfer|flexing\ credit\ benefit\ direct\ deposit|flexing\ credit\ benefits\ direct\ deposit|flexing\ credit\ benefit\ in\ advance|flexing\ credit\ benefits\ in\ advance|flexing\ credit\ benefit\ in\ arrears|flexing\ credit\ benefits\ in\ arrears|flexing\ credit\ benefit\ upfront|flexing\ credit\ benefits\ upfront|flexing\ credit\ benefit\ on\ payday|flexing\ credit\ benefits\ on\ payday|flexing\ credit\ benefit\ paid\ monthly|flexing\ credit\ benefits\ paid\ monthly|flexing\ credit\ benefit\ paid\ weekly|flexing\ credit\ benefits\ paid\ weekly|flexing\ credit\ benefit\ paid\ annually|flexing\ credit\ benefits\ paid\ annually|a\ flexing\ credit\ benefit\ paid\ in\ cash|the\ flexing\ credit\ benefit\ paid\ in\ cash|flexing\-credit\-benefit\ paid\ in\ cash|flexing\-credit\-benefits\ paid\ in\ cash|flexing\ credit\ benefit\ subject\ to\ approval|flexing\ credit\ benefits\ subject\ to\ approval|flexing\ credit\ benefit\ upon\ approval|flexing\ credit\ benefits\ upon\ approval|flexing\ credit\ benefit\ after\ approval|flexing\ credit\ benefits\ after\ approval|flexing\ credit\ benefit\ with\ manager\ approval|flexing\ credit\ benefits\ with\ manager\ approval|flexing\ credit\ benefit\ subject\ to\ eligibility|flexing\ credit\ benefits\ subject\ to\ eligibility|flexing\ credit\ benefit\ if\ eligible|flexing\ credit\ benefits\ if\ eligible|flexing\ credit\ benefit\ when\ eligible|flexing\ credit\ benefits\ when\ eligible|flexing\ credit\ benefit\ for\ eligible\ employees|flexing\ credit\ benefits\ for\ eligible\ employees|flexing\ credit\ benefit\ for\ eligible\ staff|flexing\ credit\ benefits\ for\ eligible\ staff|flexing\ credit\ benefit\ while\ supplies\ last|flexing\ credit\ benefits\ while\ supplies\ last|flexing\ credit\ benefit\ limited\ availability|flexing\ credit\ benefits\ limited\ availability|flexing\ credit\ benefit\ first\ come\ first\ served|flexing\ credit\ benefits\ first\ come\ first\ served|flexing\ credit\ benefit\ subject\ to\ change|flexing\ credit\ benefits\ subject\ to\ change|flexing\ credit\ benefit\ may\ change|flexing\ credit\ benefits\ may\ change|flexing\ credit\ benefit\ at\ company\ discretion|flexing\ credit\ benefits\ at\ company\ discretion|flexing\ credit\ benefit\ with\ approval|flexing\ credit\ benefits\ with\ approval|a\ flexing\ credit\ benefit\ subject\ to\ approval|the\ flexing\ credit\ benefit\ subject\ to\ approval|flexing\-credit\-benefit\ subject\ to\ approval|flexing\-credit\-benefits\ subject\ to\ approval)[.!)]?$/.test(x));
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
