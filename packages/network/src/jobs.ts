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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:sprint\ credit\ benefit|sprint\ credit\ benefit\ program|sprint\ credit\ provided\ benefit|sprint\ credit\ allowance\ benefit|sprint\ credit\ stipend\ benefit|sprint\ credit\ coverage\ benefit|sprint\ credit\ perk\ benefit\ program|sprint\ credit\ access\ benefit\ program|sprint\ credit\ benefit\ provided|employee\ sprint\ credit\ benefit|sprint\ credit\ benefit\ program\ provided|sprint\ credit\ benefits|sprint\ credit\ benefit\ included|sprint\ credit\ benefit\ package|includes\ sprint\ credit\ benefit|free\ sprint\ credit\ benefit|sprint\ credit\ benefit\-program|sprint\-credit\ benefit\-program|sprint\ credit\ benefit\ plan|sprint\ credit\ benefit\ offered|sprint\ credit\ benefits\ program|sprint\ credit\-benefit|sprint\-credit\ benefit|sprint\-credit\-benefit|sprint\ credit\-benefit\ program|sprint\ credit\ benefits\ package|employee\ sprint\ credit\ benefits|sprint\ credit\ benefits\ included|sprint\-credit\ benefits|sprint\ credit\ benefits\ plan|sprint\ credit\ benefits\ offered|includes\ sprint\ credit\ benefits|free\ sprint\ credit\ benefits|a\ sprint\ credit\ benefit|the\ sprint\ credit\ benefit|\(sprint\ credit\ benefit\)|sprint\ credit\ benefit\?|sprint\ credit\ benefit:|sprint\ credit\ benefits\ program\ provided|sprint–credit\ benefit|a\ sprint\ credit\ benefits|the\ sprint\ credit\ benefits|free\ sprint\ credit\ benefits\ program|includes\ sprint\ credit\ benefit\ program|free\ sprint\ credit\ benefit\ program|sprint\ credit\ benefit\ available|sprint\ credit\ benefits\ available|employee\ sprint\ credit\ benefits\ program|our\ sprint\ credit\ benefit|with\ sprint\ credit\ benefit|sprint\ credit–benefit|sprint\ credit\ benefit\ for\ employees|sprint\ credit\ benefits\ for\ employees|sprint\ credit\ benefit\ for\ all\ employees|sprint\ credit\ benefits\ for\ all\ employees|sprint\ credit\ benefit\ for\ staff|sprint\ credit\ benefits\ for\ staff|sprint\ credit\ benefit\ for\ all\ staff|sprint\ credit\ benefits\ for\ all\ staff|sprint—credit\ benefit|sprint\ credit—benefit|sprint—credit\ benefits|sprint\ credit—benefits|sprint–credit\ benefits|sprint\ credit–benefits|sprint\ credit\-benefits|sprint\-credit\-benefits|sprint\ credit\-benefits\ program|sprint\-credit\ benefits\ program|sprint\-credit\ benefit\ program|sprint\-credit\ benefit\ plan|sprint\-credit\ benefits\ plan|sprint\ credit\ benefit\ programs|sprint\ credit\ benefits\ programs|sprint\ credit\ benefits\-program|sprint–credit\ benefit\ program|sprint—credit\ benefit\ program|a\ sprint\ credit\ benefit\ program|the\ sprint\ credit\ benefit\ program|a\ sprint\ credit\ benefits\ program|sprint–credit–benefit|sprint–credit–benefits|sprint—credit—benefit|sprint\ credit\ benefit\ for\ team|sprint\ credit\ benefits\ for\ team|sprint\ credit\ benefit\ for\ the\ team|sprint\ credit\ benefits\ for\ the\ team|including\ sprint\ credit\ benefit|including\ sprint\ credit\ benefits|includes\ a\ sprint\ credit\ benefit|includes\ the\ sprint\ credit\ benefit|including\ a\ sprint\ credit\ benefit|including\ the\ sprint\ credit\ benefit|your\ sprint\ credit\ benefit|sprint\ credit\ benefit\ packages|sprint\ credit\ benefit\ plans|sprint\ credit\ benefits\ packages|sprint\ credit\ benefits\ plans|sprint\ credit\ benefit\ for\ everyone|sprint\ credit\ benefits\ for\ everyone|sprint\ credit\ benefit\ for\ members|sprint\ credit\ benefit\ for\ workers|sprint—credit—benefits|sprint\ credit\ benefit\ for\ team\ members|sprint\ credit\ benefits\ for\ team\ members|sprint\ credit\ benefit\ for\ colleagues|sprint\ credit\ benefits\ for\ colleagues|sprint\ credit\ benefit\ for\ teammates|sprint\ credit\ benefits\ for\ teammates|sprint\ credit\ benefits\ for\ workers|sprint\ credit\ benefit\ for\ all\ workers|sprint\ credit\ benefit\ for\ personnel|sprint\ credit\ benefits\ for\ personnel|sprint\ credit\ benefits\ for\ all\ workers|sprint\ credit\ benefit\ for\ all\ colleagues|sprint\ credit\ benefit\ for\ all\ teammates|sprint\ credit\ benefits\ for\ all\ teammates|sprint\ credit\ benefit\ for\ all\ personnel|sprint\ credit\ benefits\ for\ all\ personnel|sprint\ credit\ benefits\ for\ all\ members|sprint\ credit\ benefit\ for\ all\ members|sprint\ credit\ benefit\ program\ for\ employees|sprint\ credit\ benefits\ program\ for\ employees|sprint\ credit\ benefit\ plan\ for\ staff|sprint\ credit\ benefits\ plan\ for\ staff|sprint\ credit\ benefit\ program\ for\ staff|sprint\ credit\ benefit\ plan\ for\ employees|sprint\ credit\ benefits\ program\ for\ staff|sprint\ credit\ benefits\ plan\ for\ employees|sprint\ credit\ benefit\ for\ our\ staff|sprint\ credit\ benefits\ for\ our\ staff|sprint\ credit\ benefit\ for\ our\ team|sprint\ credit\ benefits\ for\ our\ team|sprint\ credit\ benefit\ for\ our\ employees|employee\ sprint\ credit\ benefit\ program|employee\ sprint\ credit\ benefit\ plan|employees\ sprint\ credit\ benefit\ program|staff\ sprint\ credit\ benefit\ program|monthly\ sprint\ credit\ benefit|monthly\ sprint\ credit\ benefits|monthly\ sprint\ credit\ benefit\ program|monthly\ sprint\ credit\ benefits\ program|monthly\ sprint\ credit\ benefit\ plan|monthly\ sprint\ credit\ benefits\ plan|free\ sprint\ credit\ benefit\ plan|free\ sprint\ credit\ benefits\ plan|sprint\ credit\ benefit\ plan\ provided|sprint\ credit\ benefits\ plan\ provided|sprint\ credit\ benefit\ package\ provided|our\ sprint\ credit\ benefits|sprint\-credit\ benefit\ for\ staff|sprint\-credit\ benefits\ for\ staff|sprint\-credit\ benefit\ for\ employees|sprint\-credit\ benefit\ for\ team|sprint\-credit\ benefit\ for\ all\ employees|sprint\-credit\ benefit\ for\ all\ staff|sprint\ credit\ benefit\ for\ contractors|sprint\ credit\ benefits\ for\ contractors|sprint\ credit\ benefit\ scheme|sprint\ credit\ benefits\ scheme|a\ sprint\-credit\-benefit|a\ sprint\-credit\ benefit|a\ sprint\ credit\-benefit|the\ sprint\-credit\-benefit|the\ sprint\-credit\ benefits|the\ sprint\ credit\-benefits|the\ sprint\-credit\-benefits|sprint\-credit\ benefits\ programs|sprint\-credit\-benefits\ programs|sprint\ credit\-benefits\ programs|annual\ sprint\ credit\ benefit|annual\ sprint\ credit\ benefits|annual\ sprint\ credit\ benefit\ program|annual\ sprint\ credit\ benefit\ plan|sprint\ credit\ benefit\ for\ interns|sprint\ credit\ benefits\ for\ interns|sprint\ credit\ benefit\ program\ for\ interns|generous\ sprint\ credit\ benefit|generous\ sprint\ credit\ benefits|sprint\ credit\ benefit\ for\ you|sprint\ credit\ benefits\ for\ you|with\ a\ sprint\ credit\ benefit|with\ a\ sprint\ credit\ benefits|sprint\ credit\ benefit\ program\ for\ team|sprint\ credit\ benefits\ program\ for\ team|sprint\ credit\ benefit\ plan\ for\ team|sprint\ credit\ benefits\ plan\ for\ team|sprint\ credit\ benefit\ program\ for\ the\ team|sprint\ credit\ benefit\ plan\ for\ the\ team|sprint\ credit\ benefit\ program\ for\ our\ team|sprint\ credit\ benefit\ plan\ for\ our\ team|sprint\ credit\ benefit\ package\ for\ team|sprint\ credit\ benefits\ package\ for\ team|sprint\ credit\ benefit\ programs\ for\ team|sprint\ credit\ benefit\ plans\ for\ team|sprint\ credit\ benefit\ for\ new\ hires|sprint\ credit\ benefits\ for\ new\ hires|sprint\ credit\ benefit\ program\ for\ new\ hires|quarterly\ sprint\ credit\ benefit|quarterly\ sprint\ credit\ benefits|quarterly\ sprint\ credit\ benefit\ program|quarterly\ sprint\ credit\ benefit\ plan|sprint\ credits\ benefit|sprint\ credits\ benefits|sprint\ credit\ benefit\ monthly|sprint\ credit\ benefits\ monthly|wellness\ sprint\ credit\ benefit|sprint\ credit\ benefit\.\.\.|sprint\ credit\ benefit\ program\ for\ all\ employees|sprint\ credit\ benefit\ plan\ for\ all\ staff|sprint\ credit\ benefit\ package\ for\ employees|sprint\ credit\ benefit\ program\ for\ contractors|sprint\ credit\ benefit\ scheme\ for\ employees|sprint\ credit\ benefit\ for\ all\ team\ members|sprint\ credit\ benefit\ available\ for\ employees|sprint\ credit\ benefit\ included\ for\ staff|sprint\ credit\ benefit\ stipend|sprint\ credit\ benefit\ of\ \$100|sprint\ credit\ benefits\ program\ for\ all\ employees|sprint\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ sprint\ credit\ benefit|free\ monthly\ sprint\ credit\ benefits|monthly\ free\ sprint\ credit\ benefit|free\ weekly\ sprint\ credit\ benefit|free\ annual\ sprint\ credit\ benefit|free\ quarterly\ sprint\ credit\ benefit|weekly\ sprint\ credit\ benefit|weekly\ sprint\ credit\ benefits|daily\ sprint\ credit\ benefit|daily\ sprint\ credit\ benefits|generous\ sprint\ credit\ benefit\ program|generous\ sprint\ credit\ benefits\ program|generous\ sprint\ credit\ benefit\ plan|generous\ sprint\ credit\ benefit\ package|monthly\ sprint\ credit\ benefit\ package|monthly\ sprint\ credit\ benefits\ package|annual\ sprint\ credit\ benefit\ package|quarterly\ sprint\ credit\ benefit\ package|weekly\ sprint\ credit\ benefit\ package|monthly\ sprint\ credit\ stipend\ benefit|sprint\ credit\ benefit\ entitlement|sprint\ credit\ benefits\ entitlement|sprint\ credit\ benefit\ offer|sprint\ credit\ benefits\ offer|sprint\ credit\ benefit\ perk|sprint\ credit\ benefits\ perk|sprint\ credit\ benefit\ available\ for\ staff|sprint\ credit\ benefit\ \(included\)|sprint\ credit\ benefits\ \(included\)|free\ sprint\ credit\ benefit\ for\ staff|free\ sprint\ credit\ benefits\ for\ staff|free\ sprint\ credit\ benefit\ for\ employees|free\ sprint\ credit\ benefits\ for\ employees|free\ sprint\ credit\ benefit\ for\ team|free\ sprint\ credit\ benefit\ for\ all\ staff|free\ sprint\ credit\ benefit\ for\ our\ staff|free\ sprint\ credit\ benefit\ for\ our\ team|our\ sprint\ credit\ benefit\ program|our\ sprint\ credit\ benefits\ program|our\ sprint\ credit\ benefit\ plan|our\ sprint\ credit\ benefits\ plan|our\ sprint\ credit\ benefit\ package|our\ sprint\ credit\ benefits\ package|your\ sprint\ credit\ benefit\ program|your\ sprint\ credit\ benefit\ plan|sprint\ credit\ benefit\ for\ remote\ staff|sprint\ credit\ benefits\ for\ remote\ staff|sprint\ credit\ benefit\ for\ remote\ employees|sprint\ credit\ benefits\ for\ remote\ employees|sprint\ credit\ benefit\ for\ remote\ team|sprint\ credit\ benefit\ for\ remote\ workers|sprint\ credit\ benefit\ for\ remote\ team\ members|remote\ sprint\ credit\ benefit|remote\ sprint\ credit\ benefits|remote\ sprint\ credit\ benefit\ program|sprint\ credit\ benefit\ for\ hybrid\ staff|sprint\ credit\ benefit\ for\ hybrid\ employees|hybrid\ sprint\ credit\ benefit|sprint\ credit\ benefit\ for\ on\-site\ staff|staff\ sprint\ credit\ benefit|staff\ sprint\ credit\ benefits|sprint\ credit\ benefit\ schemes|sprint\ credit\ benefits\ schemes|sprint\ credit\ benefit\ of\ \$50|sprint\ credit\ benefits\ of\ \$50|sprint\ credit\ benefit\ of\ \$25|sprint\ credit\ benefit\ of\ \$200|monthly\ free\ sprint\ credit\ benefits|free\ monthly\ sprint\ credit\ benefit\ program|with\ sprint\ credit\ benefits|with\ the\ sprint\ credit\ benefit|with\ the\ sprint\ credit\ benefits|our\ sprint\ credit\ benefit\ for\ staff|our\ sprint\ credit\ benefits\ for\ staff|our\ sprint\ credit\ benefit\ for\ employees|our\ sprint\ credit\ benefit\ for\ team|your\ sprint\ credit\ benefit\ for\ staff|sprint\ credit\ benefits\ provided|sprint\ credit\ benefit\ provided\ for\ staff|weekly\ sprint\ credit\ benefit\ program|weekly\ sprint\ credit\ benefits\ program|weekly\ sprint\ credit\ benefit\ plan|daily\ sprint\ credit\ benefit\ program|sprint\ credit\ benefit\ for\ part\-timers|sprint\ credit\ benefits\ for\ part\-timers|sprint\ credit\ benefit\ for\ part\-time\ staff|sprint\ credit\ benefit\ for\ full\-time\ staff|complimentary\ sprint\ credit\ benefit|complimentary\ sprint\ credit\ benefits|sprint\ credit\ benefit\ for\ vendors|sprint\ credit\ benefits\ for\ vendors|sprint\ credit\ benefit\ onsite|sprint\ credit\ benefits\ onsite|sprint\ credit\ benefit\ on\-site|sprint\ credit\ benefit\ for\ seasonal\ staff|sprint\ credit\ benefits\ for\ seasonal\ staff|sprint\ credit\ benefit\ for\ temporary\ staff|sprint\ credit\ benefits\ for\ temporary\ staff|sprint\ credit\ benefit\ for\ contract\ staff|sprint\ credit\ benefits\ for\ contract\ staff|sprint\ credit\ benefits\ for\ on\-site\ staff|sprint\ credit\ benefits\ for\ on\-site\ employees|sprint\ credit\ benefits\ for\ hybrid\ staff|sprint\ credit\ benefits\ for\ hybrid\ employees|sprint\ credit\ benefit\ for\ hybrid\ team|sprint\ credit\ benefits\ for\ hybrid\ team|sprint\ credit\ benefits\ for\ remote\ workers|sprint\ credit\ benefit\ for\ on\-site\ team|sprint\ credit\ benefits\ for\ on\-site\ team|sprint\ credit\ benefit\ for\ on\-site\ workers|sprint\ credit\ benefits\ for\ on\-site\ workers|sprint\ credit\ benefit\ included\ for\ everyone|sprint\ credit\ benefits\ included\ for\ everyone|sprint\ credit\ benefit\ \(free\)|sprint\ credit\ benefits\ \(free\)|sprint\ credit\ benefit\ for\ seasonal\ employees|sprint\ credit\ benefit\ for\ temporary\ employees|seasonal\ sprint\ credit\ benefit|temporary\ sprint\ credit\ benefit|sprint\ credit\ benefit\ for\ seasonal\ workers|sprint\ credit\ benefits\ for\ seasonal\ workers|sprint\ credit\ benefit\ for\ contract\ workers|sprint\ credit\ benefits\ for\ contract\ workers|sprint\ credit\ benefit\ for\ hybrid\ workers|sprint\ credit\ benefits\ for\ hybrid\ workers|sprint\ credit\ benefit\ options|sprint\ credit\ benefits\ options|sprint\ credit\ benefit\ option|sprint\ credit\ benefit\ for\ volunteers|sprint\ credit\ benefits\ for\ volunteers|sprint\ credit\ benefits\?|sprint\ credit\ benefits:|sprint\ credit\ benefits\.|sprint\ credit\ benefits!|sprint\ credit\ benefits\)|sprint\ credit\ benefit\ included\ for\ all|employees\ sprint\ credit\ benefit|employees\ sprint\ credit\ benefits|a\ sprint\ credit\ benefit\ for\ employees|a\ sprint\ credit\ benefit\ for\ staff|the\ sprint\ credit\ benefit\ for\ employees|the\ sprint\ credit\ benefit\ for\ staff|sprint\ credit\ benefit\ for\ the\ whole\ team|sprint\ credit\ benefits\ for\ the\ whole\ team|sprint\ credit\ benefit\ for\ everybody|sprint\ credit\ benefits\ for\ everybody|paid\ sprint\ credit\ benefit|paid\ sprint\ credit\ benefits|sprint\ credit\ benefit\ reimbursement|sprint\ credit\ benefits\ reimbursement|sprint\ credit\ benefit\ for\ new\ staff|sprint\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ sprint\ credit\ benefit|includes\ generous\ sprint\ credit\ benefit|sprint\ credit\ benefit\ for\ new\ employees|sprint\ credit\ benefits\ for\ new\ employees|sprint\ credit\ benefit\ for\ all|sprint\ credit\ benefits\ for\ all|sprint\ credit\ benefit\ for\ the\ staff|sprint\ credit\ benefits\ for\ the\ staff|sprint\ credit\ benefit\ for\ the\ employees|sprint\ credit\ benefits\ for\ the\ employees|sprint\ credit\ benefit\ for\ people|sprint\ credit\ benefits\ for\ people|sprint\ credit\ benefit\ for\ the\ office|sprint\ credit\ benefits\ for\ the\ office|offers\ sprint\ credit\ benefit|offers\ sprint\ credit\ benefits|sprint\ credit\ benefit\ at\ no\ cost|sprint\ credit\ benefits\ at\ no\ cost|sprint\ credit\ benefit\ annually|sprint\ credit\ benefits\ annually|sprint\ credit\ benefit\ yearly|sprint\ credit\ benefits\ yearly|sprint\ credit\ benefit\ for\ staff\ members|sprint\ credit\ benefits\ for\ staff\ members|sprint\ credit\ benefit\ of\ \$75|sprint\ credit\ benefit\ of\ \$150|sprint\ credit\ benefit\ of\ \$1000|yearly\ sprint\ credit\ benefit|yearly\ sprint\ credit\ benefits|we\ offer\ a\ sprint\ credit\ benefit|we\ offer\ sprint\ credit\ benefit|sprint\ credit\ benefit\ applies|sprint\ credit\ benefits\ apply|sprint\ credit\ benefit\ eligibility|sprint\ credit\ benefits\ eligibility|sprint\ credit\ benefit\ for\ freelancers|sprint\ credit\ benefits\ for\ freelancers|sprint\ credit\ benefit\ for\ gig\ workers|sprint\ credit\ benefit\ for\ shift\ workers|sprint\ credit\ benefit\ for\ night\ staff|sprint\ credit\ benefit\ for\ weekend\ staff|sprint\ credit\ benefit\ for\ hourly\ staff|sprint\ credit\ benefit\ for\ managers|sprint\ credit\ benefit\ for\ directors|sprint\ credit\ benefit\ for\ drivers|sprint\ credit\ benefit\ for\ nurses|sprint\ credit\ benefit\ for\ trainees|sprint\ credit\ benefit\ for\ part\-time\ workers|sprint\ credit\ benefits\ for\ part\-time\ workers|sprint\ credit\ benefit\ for\ full\-time\ workers|sprint\ credit\ benefits\ for\ full\-time\ workers|sprint\ credit\ benefit\ for\ our\ contractors|sprint\ credit\ benefits\ for\ our\ contractors|sprint\ credit\ benefit\ of\ \$250|sprint\ credit\ benefit\ of\ \$300|sprint\ credit\ benefit\ worth\ \$100|sprint\ credit\ benefit\ worth\ \$500|sprint\ credit\ benefit\ up\ to\ \$100|sprint\ credit\ benefits\ up\ to\ \$100|sprint\ credit\ benefit\ \(monthly\)|sprint\ credit\ benefits\ \(monthly\)|sprint\ credit\ benefit\ \(remote\)|sprint\ credit\ benefit\ \(for\ employees\)|sprint\ credit\ benefit\ subsidy|sprint\ credit\ benefit\ discount|sprint\ credit\ benefit\ voucher|subsidized\ sprint\ credit\ benefit|subsidized\ sprint\ credit\ benefits|company\ sprint\ credit\ benefit|company\ sprint\ credit\ benefits|sprint\ credit\ benefit\ –\ program|sprint\ credit\ benefit\ –\ included|sprint\ credit\ benefit!!|sprint\ credit\ benefits!!|sprint\ credit\ benefit!\?|sprint\ credit\ benefit\ for\ students|sprint\ credit\ benefits\ for\ students|sprint\ credit\ benefit\ for\ learners|sprint\ credit\ benefits\ for\ learners|sprint\ credit\ benefit\ for\ pupils|sprint\ credit\ benefit\ for\ teachers|sprint\ credit\ benefit\ for\ parents|sprint\ credit\ benefit\ for\ graduates|sprint\ credit\ benefit\ for\ alumni|sprint\ credit\ benefit\ for\ a\ student|student\ sprint\ credit\ benefit|student\ sprint\ credit\ benefits|sprint\ credit\ benefit\ credit|sprint\ credit\ benefits\ credit|sprint\ credit\ benefit\ credits|sprint\ credit\ benefit\ worth\ \$250|sprint\ credit\ benefits\ worth\ \$250|sprint\ credit\ benefit\ worth\ \$50|sprint\ credit\ benefit\ worth\ \$200|sprint\ credit\ benefit\ worth\ \$75|sprint\ credit\ benefit\ worth\ \$150|sprint\ credit\ benefit\ of\ \$500|sprint\ credit\ benefits\ of\ \$500|sprint\ credit\ benefit\ up\ to\ \$250|sprint\ credit\ benefits\ up\ to\ \$250|sprint\ credit\ benefit\ allowance|sprint\ credit\ benefits\ allowance|sprint\ credit\ benefit\ cashback|sprint\ credit\ benefit\ rebate|sprint\ credit\ benefit\ refund|sprint\ credit\ benefit\-programs|sprint\ credit\ benefits\-programs|sprint\ credit\ benefit\-plans|sprint\ credit\ benefit\-packages|sprint\ credit\ benefit–program|sprint\ credit\ benefit–programs|sprint\ credit\ benefit–plan|sprint\ credit\ benefit–plans|sprint\ credit\ benefit–package|sprint\ credit\ benefit–packages|sprint\ credit\ benefits–program|sprint\ credit\ benefits–programs|sprint\ credit\ benefit—program|sprint\ credit\ benefit—programs|sprint\ credit\ benefit—plan|sprint\ credit\ benefit—package|sprint\ credit\ benefit\ \(staff\)|sprint\ credit\ benefits\ \(staff\)|sprint\ credit\ benefit\ \(employees\)|sprint\ credit\ benefit\ \(team\)|sprint\ credit\ benefit\ \(all\ staff\)|sprint\ credit\ benefit\ \(everyone\)|sprint\ credit\ benefit\ \(for\ staff\)|no\ sprint\ credit\ benefit|no\ sprint\ credit\ benefits|sprint\ credit\ benefit\ policy|sprint\ credit\ benefits\ policy|sprint\ credit\ benefit\ policies|sprint\ credit\ benefits–plan|sprint\ credit\ benefits–plans|sprint\ credit\ benefits–package|sprint\ credit\ benefits–packages|sprint\ credit\ benefits—program|sprint\ credit\ benefits—programs|sprint\ credit\ benefits—plan|sprint\ credit\ benefits—plans|sprint\ credit\ benefits—package|sprint\ credit\ benefits—packages|sprint\ credit\ benefit—plans|sprint\ credit\ benefit—packages|sprint\ credit\ benefit\-perk|sprint\ credit\ benefit\-perks|sprint\ credit\ benefits\-perk|sprint\ credit\ benefit\-scheme|sprint\ credit\ benefit\-schemes|sprint\ credit\ benefit\-option|sprint\ credit\ benefit\-options|sprint\ credit\ benefit\-policy|sprint\ credit\ benefit\-policies|sprint\ credit\ benefit\-entitlement|sprint\ credit\ benefit\-reimbursement|sprint\ credit\ benefit\-stipend|sprint\ credit\ benefit\-allowance|a\ sprint\ credit\ benefit\ plan|a\ sprint\ credit\ benefit\ plans|a\ sprint\ credit\ benefit\ package|a\ sprint\ credit\ benefit\ packages|a\ sprint\ credit\ benefits\ plan|a\ sprint\ credit\ benefits\ package|a\ sprint\ credit\ benefit\ perk|a\ sprint\ credit\ benefit\ scheme|a\ sprint\ credit\ benefit\ policy|the\ sprint\ credit\ benefit\ plan|the\ sprint\ credit\ benefit\ package|the\ sprint\ credit\ benefits\ plan|the\ sprint\ credit\ benefits\ package|the\ sprint\ credit\ benefit\ perk|the\ sprint\ credit\ benefit\ scheme|sprint\ credit\ benefit\ today|sprint\ credit\ benefits\ today|sprint\ credit\ benefit\ now|sprint\ credit\ benefits\ now|sprint\ credit\ benefit\ plan\ today|sprint\ credit\ benefit\ program\ today|sprint\ credit\ benefit\ of\ \$400|sprint\ credit\ benefits\ of\ \$400|sprint\ credit\ benefit\ worth\ \$400|sprint\ credit\ benefits\ worth\ \$400|sprint\ credit\ benefit\ up\ to\ \$400|sprint\ credit\ benefits\ up\ to\ \$400|sprint\ credit\ benefit\ of\ \$600|sprint\ credit\ benefits\ of\ \$600|sprint\ credit\ benefit\ worth\ \$600|sprint\ credit\ benefits\ worth\ \$600|sprint\ credit\ benefit\ up\ to\ \$600|sprint\ credit\ benefits\ up\ to\ \$600|sprint\ credit\ benefit\ of\ \$800|sprint\ credit\ benefits\ of\ \$800|sprint\ credit\ benefit\ worth\ \$800|sprint\ credit\ benefits\ worth\ \$800|sprint\ credit\ benefit\ up\ to\ \$800|sprint\ credit\ benefits\ up\ to\ \$800|sprint\ credit\ benefit\ for\ dads|sprint\ credit\ benefits\ for\ dads|sprint\ credit\ benefit\ for\ fathers|sprint\ credit\ benefits\ for\ fathers|sprint\ credit\ benefits\ for\ parents|sprint\ credit\ benefit\ for\ crew|sprint\ credit\ benefits\ for\ crew|sprint\ credit\ benefit\ for\ aides|sprint\ credit\ benefits\ for\ aides|sprint\ credit\ benefit\ for\ temps|sprint\ credit\ benefits\ for\ temps|sprint\ credit\ benefit\ for\ helpers|sprint\ credit\ benefits\ for\ helpers|sprint\ credit\ benefit\ for\ apprentices|sprint\ credit\ benefits\ for\ apprentices|sprint\ credit\ benefit\ for\ applicants|sprint\ credit\ benefits\ for\ applicants|sprint\ credit\ benefit\ for\ candidates|sprint\ credit\ benefits\ for\ candidates|sprint\ credit\ benefit\ for\ executives|sprint\ credit\ benefits\ for\ executives|sprint\ credit\ benefit\ bonus|sprint\ credit\ benefits\ bonus|sprint\ credit\ benefit\ grant|sprint\ credit\ benefits\ grant|sprint\ credit\ benefit\ points|sprint\ credit\ benefits\ points|sprint\ credit\ benefit\ reward|sprint\ credit\ benefits\ reward|sprint\ credit\ benefit\ coverage|sprint\ credit\ benefits\ coverage|sprint\ credit\ benefit\ fund|sprint\ credit\ benefits\ fund|sprint\ credit\ benefit\ support|sprint\ credit\ benefits\ support|additional\ sprint\ credit\ benefit|additional\ sprint\ credit\ benefits|extra\ sprint\ credit\ benefit|extra\ sprint\ credit\ benefits|sprint\ credit\ benefit\ \$400|sprint\ credit\ benefits\ \$400|sprint\ credit\ benefit\ \$600|sprint\ credit\ benefits\ \$600|sprint\ credit\ benefit\ \$800|sprint\ credit\ benefits\ \$800|sprint\ credit\ benefit\ \$900|sprint\ credit\ benefits\ \$900|sprint\ credit\ benefit\ of\ \$900|sprint\ credit\ benefits\ of\ \$900|sprint\ credit\ benefit\ worth\ \$900|sprint\ credit\ benefits\ worth\ \$900|sprint\ credit\ benefit\ up\ to\ \$900|sprint\ credit\ benefits\ up\ to\ \$900|sprint\ credit\ benefit\ for\ moms|sprint\ credit\ benefits\ for\ moms|sprint\ credit\ benefit\ for\ mothers|sprint\ credit\ benefits\ for\ mothers|sprint\ credit\ benefit\ for\ kids|sprint\ credit\ benefits\ for\ kids|sprint\ credit\ benefit\ for\ children|sprint\ credit\ benefits\ for\ children|sprint\ credit\ benefit\ for\ seniors|sprint\ credit\ benefits\ for\ seniors|sprint\ credit\ benefit\ for\ retirees|sprint\ credit\ benefits\ for\ retirees|sprint\ credit\ benefit\ for\ veterans|sprint\ credit\ benefits\ for\ veterans|sprint\ credit\ benefit\ for\ spouses|sprint\ credit\ benefits\ for\ spouses|sprint\ credit\ benefit\ for\ partners|sprint\ credit\ benefits\ for\ partners|sprint\ credit\ benefit\ for\ families|sprint\ credit\ benefits\ for\ families|sprint\ credit\ benefit\ for\ dependents|sprint\ credit\ benefits\ for\ dependents|sprint\ credit\ benefit\ card|sprint\ credit\ benefits\ card|sprint\ credit\ benefit\ pass|sprint\ credit\ benefits\ pass|sprint\ credit\ benefit\ access|sprint\ credit\ benefits\ access|sprint\ credit\ benefit\ entry|sprint\ credit\ benefits\ entry|sprint\ credit\ benefit\ \$1000|sprint\ credit\ benefits\ \$1000|sprint\ credit\ benefit\ worth\ \$1000|sprint\ credit\ benefits\ worth\ \$1000|sprint\ credit\ benefit\ up\ to\ \$1000|sprint\ credit\ benefits\ up\ to\ \$1000|sprint\ credit\ benefit\ \$125|sprint\ credit\ benefits\ \$125|sprint\ credit\ benefit\ \$175|sprint\ credit\ benefits\ \$175|sprint\ credit\ benefit\ for\ grandparents|sprint\ credit\ benefits\ for\ grandparents|sprint\ credit\ benefit\ for\ toddlers|sprint\ credit\ benefits\ for\ toddlers|sprint\ credit\ benefit\ for\ infants|sprint\ credit\ benefits\ for\ infants|sprint\ credit\ benefit\ for\ babies|sprint\ credit\ benefits\ for\ babies|sprint\ credit\ benefit\ for\ teens|sprint\ credit\ benefits\ for\ teens|sprint\ credit\ benefit\ for\ teenagers|sprint\ credit\ benefits\ for\ teenagers|sprint\ credit\ benefit\ for\ adults|sprint\ credit\ benefits\ for\ adults|sprint\ credit\ benefit\ for\ women|sprint\ credit\ benefits\ for\ women|sprint\ credit\ benefit\ for\ men|sprint\ credit\ benefits\ for\ men|sprint\ credit\ benefit\ for\ girls|sprint\ credit\ benefits\ for\ girls|sprint\ credit\ benefit\ for\ boys|sprint\ credit\ benefits\ for\ boys|sprint\ credit\ benefit\ ticket|sprint\ credit\ benefits\ ticket|sprint\ credit\ benefits\ voucher|sprint\ credit\ benefit\ membership|sprint\ credit\ benefits\ membership|sprint\ credit\ benefit\ subscription|sprint\ credit\ benefits\ subscription|sprint\ credit\ benefit\ \$1500|sprint\ credit\ benefits\ \$1500|sprint\ credit\ benefit\ worth\ \$1500|sprint\ credit\ benefits\ worth\ \$1500|sprint\ credit\ benefit\ up\ to\ \$1500|sprint\ credit\ benefits\ up\ to\ \$1500|sprint\ credit\ benefit\ \$225|sprint\ credit\ benefits\ \$225|sprint\ credit\ benefit\ \$275|sprint\ credit\ benefits\ \$275|sprint\ credit\ benefit\ is\ included|sprint\ credit\ benefits\ are\ included|sprint\ credit\ benefit\ is\ provided|sprint\ credit\ benefits\ are\ provided|sprint\ credit\ benefit\ \-\ included|sprint\ credit\ benefits\ \-\ included|sprint\ credit\ benefit\ \-\ provided|sprint\ credit\ benefits\ \-\ provided|a\ monthly\ sprint\ credit\ benefit|a\ monthly\ sprint\ credit\ benefits|the\ monthly\ sprint\ credit\ benefit|sprint\ credit\ benefit\ per\ month|sprint\ credit\ benefits\ per\ month|sprint\ credit\ benefit\ per\ year|sprint\ credit\ benefits\ per\ year|sprint\ credit\ benefit\ \(worth\ \$100\)|sprint\ credit\ benefits\ \(worth\ \$100\)|sprint\ credit\ benefit\ \&\ more|sprint\ credit\ benefits\ \&\ more|sprint\ credit\ benefit\ from\ day\ one|sprint\ credit\ benefits\ from\ day\ one|sprint\ credit\ benefit\ for\ every\ employee|sprint\ credit\ benefits\ for\ every\ employee|sprint\ credit\ benefit\ for\ each\ employee|sprint\ credit\ benefits\ for\ each\ employee|sprint\ credit\ benefit\ for\ every\ worker|sprint\ credit\ benefits\ for\ every\ worker|sprint\ credit\ benefit\ for\ each\ worker|sprint\ credit\ benefits\ for\ each\ worker|sprint\ credit\ benefit\ for\ employee|sprint\ credit\ benefits\ for\ employee|sprint\ credit\ benefit\ for\ worker|sprint\ credit\ benefits\ for\ worker|sprint\ credit\ benefit\ for\ all\ the\ staff|sprint\ credit\ benefits\ for\ all\ the\ staff|sprint\ credit\ benefit\ for\ all\ the\ employees|sprint\ credit\ benefits\ for\ all\ the\ employees|sprint\ credit\ benefit\ perks|sprint\ credit\ benefits\ perks|sprint\ credit\ benefit\ weekly|sprint\ credit\ benefits\ weekly|sprint\ credit\ benefit\ \$700|sprint\ credit\ benefits\ \$700|sprint\ credit\ benefit\ \$500|sprint\ credit\ benefits\ \$500|sprint\ credit\ benefit\ worth\ \$950|sprint\ credit\ benefits\ worth\ \$950|sprint\ credit\ benefit\ worth\ \$700|sprint\ credit\ benefits\ worth\ \$700|sprint\ credit\ benefit\ up\ to\ \$700|sprint\ credit\ benefits\ up\ to\ \$700|sprint\ credit\ benefit\ for\ sons|sprint\ credit\ benefits\ for\ sons|sprint\ credit\ benefit\ for\ daughters|sprint\ credit\ benefits\ for\ daughters|sprint\ credit\ benefit\ for\ siblings|sprint\ credit\ benefits\ for\ siblings|sprint\ credit\ benefit\ for\ brothers|sprint\ credit\ benefits\ for\ brothers|sprint\ credit\ benefit\ for\ sisters|sprint\ credit\ benefits\ for\ sisters|sprint\ credit\ benefit\ for\ husbands|sprint\ credit\ benefits\ for\ husbands|sprint\ credit\ benefit\ for\ wives|sprint\ credit\ benefits\ for\ wives|sprint\ credit\ benefit\ for\ grandchildren|sprint\ credit\ benefits\ for\ grandchildren|sprint\ credit\ benefit\ for\ nieces|sprint\ credit\ benefits\ for\ nieces|sprint\ credit\ benefit\ for\ nephews|sprint\ credit\ benefits\ for\ nephews|sprint\ credit\ benefit\ for\ uncles|sprint\ credit\ benefits\ for\ uncles|sprint\ credit\ benefit\ for\ aunts|sprint\ credit\ benefits\ for\ aunts|sprint\ credit\ benefit\ for\ cousins|sprint\ credit\ benefits\ for\ cousins|sprint\ credit\ benefit\ wallet|sprint\ credit\ benefits\ wallet|sprint\ credit\ benefit\ gift|sprint\ credit\ benefits\ gift|sprint\ credit\ benefit\ coupon|sprint\ credit\ benefits\ coupon|sprint\ credit\ benefit\ deal|sprint\ credit\ benefits\ deal|sprint\ credit\ benefit\ credit\ card|sprint\ credit\ benefits\ credit\ card|sprint\ credit\ benefit\ gift\ card|sprint\ credit\ benefits\ gift\ card|sprint\ credit\ benefit\ \$2000|sprint\ credit\ benefits\ \$2000|sprint\ credit\ benefit\ worth\ \$2000|sprint\ credit\ benefits\ worth\ \$2000|sprint\ credit\ benefit\ up\ to\ \$2000|sprint\ credit\ benefits\ up\ to\ \$2000|sprint\ credit\ benefit\ \$325|sprint\ credit\ benefits\ \$325|sprint\ credit\ benefit\ \$375|sprint\ credit\ benefits\ \$375|sprint\ credit\ benefit…|sprint\ credit\ benefits…|sprint\ credit\ benefit\ …|sprint\ credit\ benefits\ …|sprint\ credit\ benefit\-|sprint\ credit\ benefits\-|sprint\ credit\ benefit\ \-|sprint\ credit\ benefits\ \-|sprint\ credit\ benefit–|sprint\ credit\ benefits–|sprint\ credit\ benefit—|sprint\ credit\ benefits—|sprint\ credit\ benefit\ wallet\ for\ employees|sprint\ credit\ benefits\ wallet\ for\ employees|sprint\ credit\ benefit\ wallet\ for\ staff|sprint\ credit\ benefits\ wallet\ for\ staff|sprint\ credit\ benefit\ for\ in\-laws|sprint\ credit\ benefits\ for\ in\-laws|sprint\ credit\ benefit\ for\ stepchildren|sprint\ credit\ benefits\ for\ stepchildren|sprint\ credit\ benefit\ for\ stepkids|sprint\ credit\ benefits\ for\ stepkids|sprint\ credit\ benefit\ for\ foster\ children|sprint\ credit\ benefits\ for\ foster\ children|sprint\ credit\ benefit\ for\ adopted\ children|sprint\ credit\ benefits\ for\ adopted\ children|sprint\ credit\ benefit\ for\ godchildren|sprint\ credit\ benefits\ for\ godchildren|sprint\ credit\ benefit\ for\ grandsons|sprint\ credit\ benefits\ for\ grandsons|sprint\ credit\ benefit\ for\ granddaughters|sprint\ credit\ benefits\ for\ granddaughters|sprint\ credit\ benefit\ for\ great\-grandchildren|sprint\ credit\ benefits\ for\ great\-grandchildren|sprint\ credit\ benefit\ for\ parents\-in\-law|sprint\ credit\ benefits\ for\ parents\-in\-law|sprint\ credit\ benefit\ for\ mothers\-in\-law|sprint\ credit\ benefits\ for\ mothers\-in\-law|sprint\ credit\ benefit\ for\ fathers\-in\-law|sprint\ credit\ benefits\ for\ fathers\-in\-law|sprint\ credit\ benefit\ for\ sisters\-in\-law|sprint\ credit\ benefits\ for\ sisters\-in\-law|sprint\ credit\ benefit\ for\ brothers\-in\-law|sprint\ credit\ benefits\ for\ brothers\-in\-law|sprint\ credit\ benefit\ check|sprint\ credit\ benefits\ check|sprint\ credit\ benefit\ payout|sprint\ credit\ benefits\ payout|sprint\ credit\ benefit\ app|sprint\ credit\ benefits\ app|sprint\ credit\ benefit\ portal|sprint\ credit\ benefits\ portal|sprint\ credit\ benefit\ account|sprint\ credit\ benefits\ account|sprint\ credit\ benefit\ balance|sprint\ credit\ benefits\ balance|sprint\ credit\ benefit\ \$2500|sprint\ credit\ benefits\ \$2500|sprint\ credit\ benefit\ worth\ \$2500|sprint\ credit\ benefits\ worth\ \$2500|sprint\ credit\ benefit\ up\ to\ \$2500|sprint\ credit\ benefits\ up\ to\ \$2500|sprint\ credit\ benefit\ \$100|sprint\ credit\ benefits\ \$100|sprint\ credit\ benefit\ \$425|sprint\ credit\ benefits\ \$425|sprint\ credit\ benefit\ \$475|sprint\ credit\ benefits\ \$475|sprint\ credit\ benefit\ each\ month|sprint\ credit\ benefits\ each\ month|sprint\ credit\ benefit\ every\ month|sprint\ credit\ benefits\ every\ month|sprint\ credit\ benefit\ each\ year|sprint\ credit\ benefits\ each\ year|sprint\ credit\ benefit\ every\ year|sprint\ credit\ benefits\ every\ year|sprint\ credit\ benefit\ each\ week|sprint\ credit\ benefits\ each\ week|sprint\ credit\ benefit\ every\ week|sprint\ credit\ benefits\ every\ week|sprint\ credit\ benefit\ each\ day|sprint\ credit\ benefits\ each\ day|sprint\ credit\ benefit\ every\ day|sprint\ credit\ benefits\ every\ day|sprint\ credit\ benefit\ per\ week|sprint\ credit\ benefits\ per\ week|sprint\ credit\ benefit\ per\ day|sprint\ credit\ benefits\ per\ day|sprint\ credit\ benefit;|sprint\ credit\ benefits;|sprint\ credit\ benefit,|sprint\ credit\ benefits,|sprint\ credit\ benefit\ check\ for\ employees|sprint\ credit\ benefits\ check\ for\ employees|sprint\ credit\ benefit\ account\ for\ staff|sprint\ credit\ benefits\ account\ for\ staff|free\ sprint\ credit\ benefits\ for\ all\ staff|free\ sprint\ credit\ benefit\ for\ all\ employees|free\ sprint\ credit\ benefits\ for\ all\ employees|free\ sprint\ credit\ benefits\ for\ team|free\ sprint\ credit\ benefit\ for\ volunteers|free\ sprint\ credit\ benefits\ for\ volunteers|free\ sprint\ credit\ benefit\ for\ workers|free\ sprint\ credit\ benefits\ for\ workers|free\ sprint\ credit\ benefit\ for\ everyone|free\ sprint\ credit\ benefits\ for\ everyone|free\ sprint\ credit\ benefit\ for\ team\ members|free\ sprint\ credit\ benefits\ for\ team\ members|free\ sprint\ credit\ benefit\ for\ colleagues|free\ sprint\ credit\ benefits\ for\ colleagues|includes\ sprint\ credit\ benefit\ for\ staff|includes\ sprint\ credit\ benefits\ for\ staff|includes\ sprint\ credit\ benefit\ for\ employees|includes\ sprint\ credit\ benefits\ for\ employees|includes\ sprint\ credit\ benefit\ for\ all\ staff|includes\ sprint\ credit\ benefits\ for\ all\ staff|includes\ sprint\ credit\ benefit\ for\ all\ employees|includes\ sprint\ credit\ benefits\ for\ all\ employees|includes\ sprint\ credit\ benefit\ for\ team|includes\ sprint\ credit\ benefits\ for\ team|includes\ sprint\ credit\ benefit\ for\ volunteers|includes\ sprint\ credit\ benefits\ for\ volunteers|includes\ sprint\ credit\ benefit\ for\ workers|includes\ sprint\ credit\ benefits\ for\ workers|includes\ sprint\ credit\ benefit\ for\ everyone|includes\ sprint\ credit\ benefits\ for\ everyone|includes\ sprint\ credit\ benefit\ for\ team\ members|includes\ sprint\ credit\ benefits\ for\ team\ members|includes\ sprint\ credit\ benefit\ for\ colleagues|includes\ sprint\ credit\ benefits\ for\ colleagues|with\ sprint\ credit\ benefit\ for\ staff|with\ sprint\ credit\ benefits\ for\ staff|with\ sprint\ credit\ benefit\ for\ employees|with\ sprint\ credit\ benefits\ for\ employees|with\ sprint\ credit\ benefit\ for\ all\ staff|with\ sprint\ credit\ benefits\ for\ all\ staff|with\ sprint\ credit\ benefit\ for\ all\ employees|with\ sprint\ credit\ benefits\ for\ all\ employees|with\ sprint\ credit\ benefit\ for\ team|with\ sprint\ credit\ benefits\ for\ team|with\ sprint\ credit\ benefit\ for\ volunteers|with\ sprint\ credit\ benefits\ for\ volunteers|with\ sprint\ credit\ benefit\ for\ workers|with\ sprint\ credit\ benefits\ for\ workers|with\ sprint\ credit\ benefit\ for\ everyone|with\ sprint\ credit\ benefits\ for\ everyone|with\ sprint\ credit\ benefit\ for\ team\ members|with\ sprint\ credit\ benefits\ for\ team\ members|with\ sprint\ credit\ benefit\ for\ colleagues|with\ sprint\ credit\ benefits\ for\ colleagues|our\ sprint\ credit\ benefits\ for\ employees|our\ sprint\ credit\ benefit\ for\ all\ staff|our\ sprint\ credit\ benefits\ for\ all\ staff|our\ sprint\ credit\ benefit\ for\ all\ employees|our\ sprint\ credit\ benefits\ for\ all\ employees|our\ sprint\ credit\ benefits\ for\ team|our\ sprint\ credit\ benefit\ for\ volunteers|our\ sprint\ credit\ benefits\ for\ volunteers|our\ sprint\ credit\ benefit\ for\ workers|our\ sprint\ credit\ benefits\ for\ workers|our\ sprint\ credit\ benefit\ for\ everyone|our\ sprint\ credit\ benefits\ for\ everyone|our\ sprint\ credit\ benefit\ for\ team\ members|our\ sprint\ credit\ benefits\ for\ team\ members|our\ sprint\ credit\ benefit\ for\ colleagues|our\ sprint\ credit\ benefits\ for\ colleagues|your\ sprint\ credit\ benefits\ for\ staff|your\ sprint\ credit\ benefit\ for\ employees|your\ sprint\ credit\ benefits\ for\ employees|your\ sprint\ credit\ benefit\ for\ all\ staff|your\ sprint\ credit\ benefits\ for\ all\ staff|your\ sprint\ credit\ benefit\ for\ all\ employees|your\ sprint\ credit\ benefits\ for\ all\ employees|your\ sprint\ credit\ benefit\ for\ team|your\ sprint\ credit\ benefits\ for\ team|your\ sprint\ credit\ benefit\ for\ volunteers|your\ sprint\ credit\ benefits\ for\ volunteers|your\ sprint\ credit\ benefit\ for\ workers|your\ sprint\ credit\ benefits\ for\ workers|your\ sprint\ credit\ benefit\ for\ everyone|your\ sprint\ credit\ benefits\ for\ everyone|your\ sprint\ credit\ benefit\ for\ team\ members|your\ sprint\ credit\ benefits\ for\ team\ members|your\ sprint\ credit\ benefit\ for\ colleagues|your\ sprint\ credit\ benefits\ for\ colleagues|sprint\ credit\ benefit\ for\ widows|sprint\ credit\ benefits\ for\ widows|sprint\ credit\ benefit\ for\ widowers|sprint\ credit\ benefits\ for\ widowers|sprint\ credit\ benefit\ for\ orphans|sprint\ credit\ benefits\ for\ orphans|sprint\ credit\ benefit\ for\ foster\ parents|sprint\ credit\ benefits\ for\ foster\ parents|sprint\ credit\ benefit\ for\ single\ parents|sprint\ credit\ benefits\ for\ single\ parents|sprint\ credit\ benefit\ for\ new\ parents|sprint\ credit\ benefits\ for\ new\ parents|sprint\ credit\ benefit\ for\ expecting\ mothers|sprint\ credit\ benefits\ for\ expecting\ mothers|sprint\ credit\ benefit\ for\ pregnant\ women|sprint\ credit\ benefits\ for\ pregnant\ women|sprint\ credit\ benefit\ helpline|sprint\ credit\ benefits\ helpline|sprint\ credit\ benefit\ hotline|sprint\ credit\ benefits\ hotline|sprint\ credit\ benefit\ center|sprint\ credit\ benefits\ center|sprint\ credit\ benefit\ centre|sprint\ credit\ benefits\ centre|sprint\ credit\ benefit\ office|sprint\ credit\ benefits\ office|sprint\ credit\ benefit\ desk|sprint\ credit\ benefits\ desk|sprint\ credit\ benefit\ line|sprint\ credit\ benefits\ line|sprint\ credit\ benefit\ \$3000|sprint\ credit\ benefits\ \$3000|sprint\ credit\ benefit\ worth\ \$3000|sprint\ credit\ benefits\ worth\ \$3000|sprint\ credit\ benefit\ up\ to\ \$3000|sprint\ credit\ benefits\ up\ to\ \$3000|sprint\ credit\ benefit\ \$525|sprint\ credit\ benefits\ \$525|sprint\ credit\ benefit\ \$575|sprint\ credit\ benefits\ \$575|sprint\ credit\ benefit\ twice\ a\ month|sprint\ credit\ benefits\ twice\ a\ month|sprint\ credit\ benefit\ twice\ a\ year|sprint\ credit\ benefits\ twice\ a\ year|sprint\ credit\ benefit\ once\ a\ month|sprint\ credit\ benefits\ once\ a\ month|sprint\ credit\ benefit\ once\ a\ year|sprint\ credit\ benefits\ once\ a\ year|sprint\ credit\ benefit\.\.|sprint\ credit\ benefits\.\.|free\ sprint\-credit\ benefit|free\ sprint\-credit\ benefits|includes\ sprint\-credit\ benefit|includes\ sprint\-credit\ benefits|with\ sprint\-credit\ benefit|with\ sprint\-credit\ benefits|our\ sprint\-credit\ benefit|our\ sprint\-credit\ benefits|your\ sprint\-credit\ benefit|your\ sprint\-credit\ benefits|a\ sprint\-credit\ benefits|the\ sprint\-credit\ benefit|monthly\ sprint\-credit\ benefit|monthly\ sprint\-credit\ benefits|annual\ sprint\-credit\ benefit|annual\ sprint\-credit\ benefits|generous\ sprint\-credit\ benefit|generous\ sprint\-credit\ benefits|paid\ sprint\-credit\ benefit|paid\ sprint\-credit\ benefits|sprint\-credit\ benefits\ for\ employees|sprint\-credit\ benefits\ for\ all\ staff|sprint\-credit\ benefits\ for\ all\ employees|sprint\-credit\ benefits\ for\ team|sprint\-credit\ benefit\ for\ volunteers|sprint\-credit\ benefits\ for\ volunteers|sprint\-credit\ benefit\ for\ workers|sprint\-credit\ benefits\ for\ workers|sprint\-credit\ benefit\ for\ everyone|sprint\-credit\ benefits\ for\ everyone|sprint\-credit\ benefit\ for\ team\ members|sprint\-credit\ benefits\ for\ team\ members|sprint\-credit\ benefit\ for\ colleagues|sprint\-credit\ benefits\ for\ colleagues|sprint\-credit\ benefit\ for\ contractors|sprint\-credit\ benefits\ for\ contractors|sprint\-credit\ benefit\ for\ interns|sprint\-credit\ benefits\ for\ interns|sprint\-credit\ benefit\ package|sprint\-credit\ benefits\ package|sprint\-credit\ benefit\ scheme|sprint\-credit\ benefits\ scheme|sprint\-credit\ benefit\ policy|sprint\-credit\ benefits\ policy|sprint\-credit\ benefit\ perk|sprint\-credit\ benefits\ perk|sprint\-credit\ benefit\ options|sprint\-credit\ benefits\ options|sprint\ credit\ benefit\ \$3500|sprint\ credit\ benefits\ \$3500|sprint\ credit\ benefit\ worth\ \$3500|sprint\ credit\ benefits\ worth\ \$3500|sprint\ credit\ benefit\ up\ to\ \$3500|sprint\ credit\ benefits\ up\ to\ \$3500|sprint\ credit\ benefit\ \$625|sprint\ credit\ benefits\ \$625|sprint\ credit\ benefit\ \$675|sprint\ credit\ benefits\ \$675|sprint\ credit\ benefit\ for\ stepparents|sprint\ credit\ benefits\ for\ stepparents|sprint\ credit\ benefit\ for\ stepmothers|sprint\ credit\ benefits\ for\ stepmothers|sprint\ credit\ benefit\ for\ stepfathers|sprint\ credit\ benefits\ for\ stepfathers|sprint\ credit\ benefit\ for\ godparents|sprint\ credit\ benefits\ for\ godparents|sprint\ credit\ benefit\ for\ godmothers|sprint\ credit\ benefits\ for\ godmothers|sprint\ credit\ benefit\ for\ godfathers|sprint\ credit\ benefits\ for\ godfathers|sprint\ credit\ benefit\ for\ boyfriends|sprint\ credit\ benefits\ for\ boyfriends|sprint\ credit\ benefit\ for\ girlfriends|sprint\ credit\ benefits\ for\ girlfriends|sprint\ credit\ benefit\ marketplace|sprint\ credit\ benefits\ marketplace|sprint\ credit\ benefit\ store|sprint\ credit\ benefits\ store|sprint\ credit\ benefit\ shop|sprint\ credit\ benefits\ shop|sprint\ credit\ benefit\ catalog|sprint\ credit\ benefits\ catalog|sprint\ credit\ benefit\ catalogue|sprint\ credit\ benefits\ catalogue|sprint\ credit\ benefit\ directory|sprint\ credit\ benefits\ directory|sprint\ credit\ benefit\ guide|sprint\ credit\ benefits\ guide|sprint\ credit\ benefit\ handbook|sprint\ credit\ benefits\ handbook|sprint\ credit\ benefit\ every\ other\ month|sprint\ credit\ benefits\ every\ other\ month|sprint\ credit\ benefit\ every\ other\ year|sprint\ credit\ benefits\ every\ other\ year|sprint\ credit\ benefit\ every\ other\ week|sprint\ credit\ benefits\ every\ other\ week|sprint\ credit\ benefit\ twice\ weekly|sprint\ credit\ benefits\ twice\ weekly|sprint\ credit\ benefit\ twice\ monthly|sprint\ credit\ benefits\ twice\ monthly|sprint\ credit\ benefit\ twice\ yearly|sprint\ credit\ benefits\ twice\ yearly|sprint\ credit\ benefit\ once\ weekly|sprint\ credit\ benefits\ once\ weekly|sprint\ credit\ benefits\.\.\.|"sprint\ credit\ benefit"|"sprint\ credit\ benefits"|'sprint\ credit\ benefit'|'sprint\ credit\ benefits'|“sprint\ credit\ benefit”|“sprint\ credit\ benefits”|‘sprint\ credit\ benefit’|‘sprint\ credit\ benefits’|\[sprint\ credit\ benefit\]|\[sprint\ credit\ benefits\]|\{sprint\ credit\ benefit\}|\{sprint\ credit\ benefits\}|«sprint\ credit\ benefit»|«sprint\ credit\ benefits»|\(sprint\ credit\ benefit|\(sprint\ credit\ benefits|\[sprint\ credit\ benefit|\[sprint\ credit\ benefits|sprint​\ credit\ benefit|sprint​\ credit\ benefits|sprint\ credit\ bene​fit|sprint\ credit\ bene​fits|sprint‌\ credit\ benefit|sprint‌\ credit\ benefits|sprint\ credit\ bene‌fit|sprint\ credit\ bene‌fits|sprint‍\ credit\ benefit|sprint‍\ credit\ benefits|sprint\ credit\ bene‍fit|sprint\ credit\ bene‍fits|sprint­\ credit\ benefit|sprint­\ credit\ benefits|sprint\ credit\ bene­fit|sprint\ credit\ bene­fits|sprint⁠\ credit\ benefit|sprint⁠\ credit\ benefits|sprint\ credit\ bene⁠fit|sprint\ credit\ bene⁠fits|sprint﻿\ credit\ benefit|sprint﻿\ credit\ benefits|sprint\ credit\ bene﻿fit|sprint\ credit\ bene﻿fits|sprint\ credit\ benefit\ \&\ perks|sprint\ credit\ benefits\ \&\ perks|sprint\ credit\ benefit\ \+\ perks|sprint\ credit\ benefits\ \+\ perks|sprint\ credit\ benefit\ \&\ benefits|sprint\ credit\ benefits\ \&\ benefits|sprint\ credit\ benefit\ \+\ benefits|sprint\ credit\ benefits\ \+\ benefits|sprint\ credit\ benefit\ \&\ extras|sprint\ credit\ benefits\ \&\ extras|sprint\ credit\ benefit\ \+\ extras|sprint\ credit\ benefits\ \+\ extras|plus\ sprint\ credit\ benefit|plus\ sprint\ credit\ benefits|plus\ sprint\ credit\ benefit\ program|plus\ sprint\ credit\ benefits\ program|also\ sprint\ credit\ benefit|also\ sprint\ credit\ benefits|also\ sprint\ credit\ benefit\ program|also\ sprint\ credit\ benefits\ program|our\ sprint\ credit\ benefit\ scheme|our\ sprint\ credit\ benefits\ scheme|our\ sprint\ credit\ benefit\ perk|our\ sprint\ credit\ benefits\ perk|your\ sprint\ credit\ benefits\ program|your\ sprint\ credit\ benefits\ plan|your\ sprint\ credit\ benefit\ package|your\ sprint\ credit\ benefits\ package|your\ sprint\ credit\ benefit\ scheme|your\ sprint\ credit\ benefits\ scheme|your\ sprint\ credit\ benefit\ perk|your\ sprint\ credit\ benefits\ perk|the\ sprint\ credit\ benefits\ program|the\ sprint\ credit\ benefits\ scheme|the\ sprint\ credit\ benefits\ perk|a\ sprint\ credit\ benefits\ scheme|a\ sprint\ credit\ benefits\ perk|free\ sprint\ credit\ benefit\ package|free\ sprint\ credit\ benefits\ package|free\ sprint\ credit\ benefit\ scheme|free\ sprint\ credit\ benefits\ scheme|free\ sprint\ credit\ benefit\ perk|free\ sprint\ credit\ benefits\ perk|staff\ sprint\ credit\ benefits\ program|staff\ sprint\ credit\ benefit\ plan|staff\ sprint\ credit\ benefits\ plan|staff\ sprint\ credit\ benefit\ package|staff\ sprint\ credit\ benefits\ package|staff\ sprint\ credit\ benefit\ scheme|staff\ sprint\ credit\ benefits\ scheme|staff\ sprint\ credit\ benefit\ perk|staff\ sprint\ credit\ benefits\ perk|employee\ sprint\ credit\ benefits\ plan|employee\ sprint\ credit\ benefit\ package|employee\ sprint\ credit\ benefits\ package|employee\ sprint\ credit\ benefit\ scheme|employee\ sprint\ credit\ benefits\ scheme|employee\ sprint\ credit\ benefit\ perk|employee\ sprint\ credit\ benefits\ perk|monthly\ sprint\ credit\ benefit\ scheme|monthly\ sprint\ credit\ benefits\ scheme|monthly\ sprint\ credit\ benefit\ perk|monthly\ sprint\ credit\ benefits\ perk|annual\ sprint\ credit\ benefits\ program|annual\ sprint\ credit\ benefits\ plan|annual\ sprint\ credit\ benefits\ package|annual\ sprint\ credit\ benefit\ scheme|annual\ sprint\ credit\ benefits\ scheme|annual\ sprint\ credit\ benefit\ perk|annual\ sprint\ credit\ benefits\ perk|generous\ sprint\ credit\ benefits\ plan|generous\ sprint\ credit\ benefits\ package|generous\ sprint\ credit\ benefit\ scheme|generous\ sprint\ credit\ benefits\ scheme|generous\ sprint\ credit\ benefit\ perk|generous\ sprint\ credit\ benefits\ perk|paid\ sprint\ credit\ benefit\ program|paid\ sprint\ credit\ benefits\ program|paid\ sprint\ credit\ benefit\ plan|paid\ sprint\ credit\ benefits\ plan|paid\ sprint\ credit\ benefit\ package|paid\ sprint\ credit\ benefits\ package|paid\ sprint\ credit\ benefit\ scheme|paid\ sprint\ credit\ benefits\ scheme|paid\ sprint\ credit\ benefit\ perk|paid\ sprint\ credit\ benefits\ perk|includes\ sprint\ credit\ benefits\ program|includes\ sprint\ credit\ benefit\ plan|includes\ sprint\ credit\ benefits\ plan|includes\ sprint\ credit\ benefit\ package|includes\ sprint\ credit\ benefits\ package|includes\ sprint\ credit\ benefit\ scheme|includes\ sprint\ credit\ benefits\ scheme|includes\ sprint\ credit\ benefit\ perk|includes\ sprint\ credit\ benefits\ perk|with\ sprint\ credit\ benefit\ program|with\ sprint\ credit\ benefits\ program|with\ sprint\ credit\ benefit\ plan|with\ sprint\ credit\ benefits\ plan|with\ sprint\ credit\ benefit\ package|with\ sprint\ credit\ benefits\ package|with\ sprint\ credit\ benefit\ scheme|with\ sprint\ credit\ benefits\ scheme|with\ sprint\ credit\ benefit\ perk|with\ sprint\ credit\ benefits\ perk|sprint\ credit\ benefit\ for\ fiances|sprint\ credit\ benefits\ for\ fiances|sprint\ credit\ benefit\ for\ fiancees|sprint\ credit\ benefits\ for\ fiancees|sprint\ credit\ benefit\ for\ roommates|sprint\ credit\ benefits\ for\ roommates|sprint\ credit\ benefit\ for\ housemates|sprint\ credit\ benefits\ for\ housemates|sprint\ credit\ benefit\ for\ neighbors|sprint\ credit\ benefits\ for\ neighbors|sprint\ credit\ benefit\ for\ neighbours|sprint\ credit\ benefits\ for\ neighbours|sprint\ credit\ benefit\ for\ guests|sprint\ credit\ benefits\ for\ guests|sprint\ credit\ benefit\ for\ visitors|sprint\ credit\ benefits\ for\ visitors|sprint\ credit\ benefit\ lounge|sprint\ credit\ benefits\ lounge|sprint\ credit\ benefit\ room|sprint\ credit\ benefits\ room|sprint\ credit\ benefit\ space|sprint\ credit\ benefits\ space|sprint\ credit\ benefit\ area|sprint\ credit\ benefits\ area|sprint\ credit\ benefit\ zone|sprint\ credit\ benefits\ zone|sprint\ credit\ benefit\ corner|sprint\ credit\ benefits\ corner|sprint\ credit\ benefit\ hub|sprint\ credit\ benefits\ hub|sprint\ credit\ benefit\ club|sprint\ credit\ benefits\ club|sprint\ credit\ benefit\ \$4000|sprint\ credit\ benefits\ \$4000|sprint\ credit\ benefit\ worth\ \$4000|sprint\ credit\ benefits\ worth\ \$4000|sprint\ credit\ benefit\ up\ to\ \$4000|sprint\ credit\ benefits\ up\ to\ \$4000|sprint\ credit\ benefit\ \$725|sprint\ credit\ benefits\ \$725|sprint\ credit\ benefit\ \$775|sprint\ credit\ benefits\ \$775|sprint\ credit\ benefit\ every\ fortnight|sprint\ credit\ benefits\ every\ fortnight|sprint\ credit\ benefit\ fortnightly|sprint\ credit\ benefits\ fortnightly|sprint\ credit\ benefit\ biweekly|sprint\ credit\ benefits\ biweekly|sprint\ credit\ benefit\ every\ two\ weeks|sprint\ credit\ benefits\ every\ two\ weeks|sprint\ credit\ benefit\ every\ two\ months|sprint\ credit\ benefits\ every\ two\ months|sprint\ credit\ benefit\~|sprint\ credit\ benefits\~|sprint\ credit\ benefit\*|sprint\ credit\ benefits\*|sprint\ credit\ benefit\ for\ landlords|sprint\ credit\ benefits\ for\ landlords|sprint\ credit\ benefit\ for\ landladies|sprint\ credit\ benefits\ for\ landladies|sprint\ credit\ benefit\ for\ tenants|sprint\ credit\ benefits\ for\ tenants|sprint\ credit\ benefit\ for\ renters|sprint\ credit\ benefits\ for\ renters|sprint\ credit\ benefit\ for\ homeowners|sprint\ credit\ benefits\ for\ homeowners|sprint\ credit\ benefit\ for\ residents|sprint\ credit\ benefits\ for\ residents|sprint\ credit\ benefit\ for\ occupants|sprint\ credit\ benefits\ for\ occupants|sprint\ credit\ benefit\ for\ dwellers|sprint\ credit\ benefits\ for\ dwellers|sprint\ credit\ benefit\ for\ lodgers|sprint\ credit\ benefits\ for\ lodgers|sprint\ credit\ benefit\ for\ boarders|sprint\ credit\ benefits\ for\ boarders|sprint\ credit\ benefit\ arena|sprint\ credit\ benefits\ arena|sprint\ credit\ benefit\ stadium|sprint\ credit\ benefits\ stadium|sprint\ credit\ benefit\ venue|sprint\ credit\ benefits\ venue|sprint\ credit\ benefit\ campus|sprint\ credit\ benefits\ campus|sprint\ credit\ benefit\ facility|sprint\ credit\ benefits\ facility|sprint\ credit\ benefit\ complex|sprint\ credit\ benefits\ complex|sprint\ credit\ benefit\ pavilion|sprint\ credit\ benefits\ pavilion|sprint\ credit\ benefit\ terrace|sprint\ credit\ benefits\ terrace|sprint\ credit\ benefit\ balcony|sprint\ credit\ benefits\ balcony|sprint\ credit\ benefit\ deck|sprint\ credit\ benefits\ deck|sprint\ credit\ benefit\ patio|sprint\ credit\ benefits\ patio|sprint\ credit\ benefit\ \$4500|sprint\ credit\ benefits\ \$4500|sprint\ credit\ benefit\ worth\ \$4500|sprint\ credit\ benefits\ worth\ \$4500|sprint\ credit\ benefit\ up\ to\ \$4500|sprint\ credit\ benefits\ up\ to\ \$4500|sprint\ credit\ benefit\ \$825|sprint\ credit\ benefits\ \$825|sprint\ credit\ benefit\ \$875|sprint\ credit\ benefits\ \$875|sprint\ credit\ benefit\ each\ quarter|sprint\ credit\ benefits\ each\ quarter|sprint\ credit\ benefit\ per\ quarter|sprint\ credit\ benefits\ per\ quarter|sprint\ credit\ benefit\ every\ semester|sprint\ credit\ benefits\ every\ semester|sprint\ credit\ benefit\ each\ semester|sprint\ credit\ benefits\ each\ semester|sprint\ credit\ benefit\ per\ semester|sprint\ credit\ benefits\ per\ semester|sprint\ credit\ benefit\ every\ trimester|sprint\ credit\ benefits\ every\ trimester|sprint\ credit\ benefit\^|sprint\ credit\ benefits\^|sprint\ credit\ benefit\#|sprint\ credit\ benefits\#|sprint\ credit\ benefit@|sprint\ credit\ benefits@|•sprint\ credit\ benefit|•sprint\ credit\ benefits|\*\ sprint\ credit\ benefit|\*\ sprint\ credit\ benefits|>\ sprint\ credit\ benefit|>\ sprint\ credit\ benefits|—\ sprint\ credit\ benefit|—\ sprint\ credit\ benefits|–\ sprint\ credit\ benefit|–\ sprint\ credit\ benefits|enjoy\ sprint\ credit\ benefit|enjoy\ sprint\ credit\ benefits|enjoy\ sprint\ credit\ benefit\ program|enjoy\ sprint\ credit\ benefits\ program|get\ sprint\ credit\ benefit|get\ sprint\ credit\ benefits|get\ sprint\ credit\ benefit\ program|get\ sprint\ credit\ benefits\ program|receive\ sprint\ credit\ benefit|receive\ sprint\ credit\ benefits|receive\ sprint\ credit\ benefit\ program|receive\ sprint\ credit\ benefits\ program|offering\ sprint\ credit\ benefit|offering\ sprint\ credit\ benefits|offering\ sprint\ credit\ benefit\ program|offering\ sprint\ credit\ benefits\ program|providing\ sprint\ credit\ benefit|providing\ sprint\ credit\ benefits|providing\ sprint\ credit\ benefit\ program|providing\ sprint\ credit\ benefits\ program|featuring\ sprint\ credit\ benefit|featuring\ sprint\ credit\ benefits|featuring\ sprint\ credit\ benefit\ program|featuring\ sprint\ credit\ benefits\ program|sprint\ credit\ benefit\ \&\ rewards|sprint\ credit\ benefits\ \&\ rewards|sprint\ credit\ benefit\ \+\ rewards|sprint\ credit\ benefits\ \+\ rewards|sprint\ credit\ benefit\ \&\ savings|sprint\ credit\ benefits\ \&\ savings|sprint\ credit\ benefit\ \+\ savings|sprint\ credit\ benefits\ \+\ savings|sprint\ credit\ benefit\ \&\ discounts|sprint\ credit\ benefits\ \&\ discounts|sprint\ credit\ benefit\ \+\ discounts|sprint\ credit\ benefits\ \+\ discounts|‹sprint\ credit\ benefit›|‹sprint\ credit\ benefits›|„sprint\ credit\ benefit“|„sprint\ credit\ benefits“|〈sprint\ credit\ benefit〉|〈sprint\ credit\ benefits〉|​sprint\ credit\ benefit|​sprint\ credit\ benefits|sprint\ credit\ benefit​|sprint\ credit\ benefits​|⁠sprint\ credit\ benefit|⁠sprint\ credit\ benefits|sprint\ credit\ benefit⁠|sprint\ credit\ benefits⁠|﻿sprint\ credit\ benefit|﻿sprint\ credit\ benefits|sprint\ credit\ benefit﻿|sprint\ credit\ benefits﻿|great\ sprint\ credit\ benefit|great\ sprint\ credit\ benefits|great\ sprint\ credit\ benefit\ program|discounted\ sprint\ credit\ benefit|discounted\ sprint\ credit\ benefits|discounted\ sprint\ credit\ benefit\ program|employer\-paid\ sprint\ credit\ benefit|employer\-paid\ sprint\ credit\ benefits|employer\-paid\ sprint\ credit\ benefit\ program|company\-paid\ sprint\ credit\ benefit|company\-paid\ sprint\ credit\ benefits|company\-paid\ sprint\ credit\ benefit\ program|exclusive\ sprint\ credit\ benefit|exclusive\ sprint\ credit\ benefits|exclusive\ sprint\ credit\ benefit\ program|premium\ sprint\ credit\ benefit|premium\ sprint\ credit\ benefits|premium\ sprint\ credit\ benefit\ program|sprint\ credit\ benefit\ after\ probation|sprint\ credit\ benefits\ after\ probation|sprint\ credit\ benefit\ for\ part\-time\ employees|sprint\ credit\ benefits\ for\ part\-time\ employees|sprint\ credit\ benefit\ for\ full\-time\ employees|sprint\ credit\ benefits\ for\ full\-time\ employees|sprint\ credit\ benefit\?\?|sprint\ credit\ benefits\?\?|sprint\ credit\ benefits!\?|sprint\ credit\ benefit\ for\ customers|sprint\ credit\ benefits\ for\ customers|sprint\ credit\ benefit\ for\ clients|sprint\ credit\ benefits\ for\ clients|sprint\ credit\ benefits\ for\ members|sprint\ credit\ benefit\ for\ subscribers|sprint\ credit\ benefits\ for\ subscribers|sprint\ credit\ benefit\ for\ patrons|sprint\ credit\ benefits\ for\ patrons|sprint\ credit\ benefit\ for\ shoppers|sprint\ credit\ benefits\ for\ shoppers|sprint\ credit\ benefit\ for\ buyers|sprint\ credit\ benefits\ for\ buyers|sprint\ credit\ benefit\ for\ users|sprint\ credit\ benefits\ for\ users|sprint\ credit\ benefit\ studio|sprint\ credit\ benefits\ studio|sprint\ credit\ benefit\ gymnasium|sprint\ credit\ benefits\ gymnasium|sprint\ credit\ benefit\ courtyard|sprint\ credit\ benefits\ courtyard|sprint\ credit\ benefit\ garden|sprint\ credit\ benefits\ garden|sprint\ credit\ benefit\ rooftop|sprint\ credit\ benefits\ rooftop|sprint\ credit\ benefit\ clubhouse|sprint\ credit\ benefits\ clubhouse|sprint\ credit\ benefit\ lodge|sprint\ credit\ benefits\ lodge|sprint\ credit\ benefit\ resort|sprint\ credit\ benefits\ resort|sprint\ credit\ benefit\ \$5000|sprint\ credit\ benefits\ \$5000|sprint\ credit\ benefit\ worth\ \$5000|sprint\ credit\ benefits\ worth\ \$5000|sprint\ credit\ benefit\ up\ to\ \$5000|sprint\ credit\ benefits\ up\ to\ \$5000|sprint\ credit\ benefit\ \$925|sprint\ credit\ benefits\ \$925|sprint\ credit\ benefit\ \$975|sprint\ credit\ benefits\ \$975|sprint\ credit\ benefit\ per\ annum|sprint\ credit\ benefits\ per\ annum|sprint\ credit\ benefit\ each\ trimester|sprint\ credit\ benefits\ each\ trimester|sprint\ credit\ benefit\ per\ trimester|sprint\ credit\ benefits\ per\ trimester|sprint\ credit\ benefit\ every\ academic\ year|sprint\ credit\ benefits\ every\ academic\ year|sprint\ credit\ benefit\ each\ academic\ year|sprint\ credit\ benefits\ each\ academic\ year|claim\ sprint\ credit\ benefit|claim\ sprint\ credit\ benefits|redeem\ sprint\ credit\ benefit|redeem\ sprint\ credit\ benefits|unlock\ sprint\ credit\ benefit|unlock\ sprint\ credit\ benefits|access\ sprint\ credit\ benefit|access\ sprint\ credit\ benefits|explore\ sprint\ credit\ benefit|explore\ sprint\ credit\ benefits|discover\ sprint\ credit\ benefit|discover\ sprint\ credit\ benefits|sprint\ credit\ benefit\ \&\ bonuses|sprint\ credit\ benefits\ \&\ bonuses|sprint\ credit\ benefit\ \+\ bonuses|sprint\ credit\ benefits\ \+\ bonuses|sprint\ credit\ benefit\ \&\ offers|sprint\ credit\ benefits\ \&\ offers|sprint\ credit\ benefit\ \+\ offers|sprint\ credit\ benefits\ \+\ offers|sprint\ credit\ benefit\ \&\ deals|sprint\ credit\ benefits\ \&\ deals|sprint\ credit\ benefit\ \+\ deals|sprint\ credit\ benefits\ \+\ deals|《sprint\ credit\ benefit》|《sprint\ credit\ benefits》|「sprint\ credit\ benefit」|「sprint\ credit\ benefits」|【sprint\ credit\ benefit】|【sprint\ credit\ benefits】|sprint\ credit\ benefit%|sprint\ credit\ benefits%|amazing\ sprint\ credit\ benefit|amazing\ sprint\ credit\ benefits|amazing\ sprint\ credit\ benefit\ program|wonderful\ sprint\ credit\ benefit|wonderful\ sprint\ credit\ benefits|wonderful\ sprint\ credit\ benefit\ program|outstanding\ sprint\ credit\ benefit|outstanding\ sprint\ credit\ benefits|outstanding\ sprint\ credit\ benefit\ program|exceptional\ sprint\ credit\ benefit|exceptional\ sprint\ credit\ benefits|exceptional\ sprint\ credit\ benefit\ program|special\ sprint\ credit\ benefit|special\ sprint\ credit\ benefits|special\ sprint\ credit\ benefit\ program|unique\ sprint\ credit\ benefit|unique\ sprint\ credit\ benefits|unique\ sprint\ credit\ benefit\ program|\$200\ sprint\ credit\ benefit|\$200\ sprint\ credit\ benefits|\$500\ sprint\ credit\ benefit|\$500\ sprint\ credit\ benefits|sprint\ credit\ benefit\ up\ to\ \$500|sprint\ credit\ benefits\ up\ to\ \$500|sprint\ credit\ benefit\ on\ fridays|sprint\ credit\ benefits\ on\ fridays|sprint\ credit\ benefit\ on\ weekends|sprint\ credit\ benefits\ on\ weekends|sprint\ credit\ benefit\ every\ friday|sprint\ credit\ benefit\ each\ friday|sprint\ credit\ benefit\ for\ athletes|sprint\ credit\ benefits\ for\ athletes|sprint\ credit\ benefit\ for\ players|sprint\ credit\ benefits\ for\ players|sprint\ credit\ benefit\ for\ coaches|sprint\ credit\ benefits\ for\ coaches|sprint\ credit\ benefit\ for\ referees|sprint\ credit\ benefits\ for\ referees|sprint\ credit\ benefit\ for\ spectators|sprint\ credit\ benefits\ for\ spectators|sprint\ credit\ benefit\ for\ fans|sprint\ credit\ benefits\ for\ fans|sprint\ credit\ benefit\ for\ supporters|sprint\ credit\ benefits\ for\ supporters|sprint\ credit\ benefit\ field|sprint\ credit\ benefits\ field|sprint\ credit\ benefit\ court|sprint\ credit\ benefits\ court|sprint\ credit\ benefit\ pitch|sprint\ credit\ benefits\ pitch|sprint\ credit\ benefit\ rink|sprint\ credit\ benefits\ rink|sprint\ credit\ benefit\ pool|sprint\ credit\ benefits\ pool|sprint\ credit\ benefit\ track|sprint\ credit\ benefits\ track|sprint\ credit\ benefit\ trail|sprint\ credit\ benefits\ trail|sprint\ credit\ benefit\ beach|sprint\ credit\ benefits\ beach|sprint\ credit\ benefit\ \$5500|sprint\ credit\ benefits\ \$5500|sprint\ credit\ benefit\ worth\ \$5500|sprint\ credit\ benefits\ worth\ \$5500|sprint\ credit\ benefit\ up\ to\ \$5500|sprint\ credit\ benefits\ up\ to\ \$5500|sprint\ credit\ benefit\ \$1025|sprint\ credit\ benefits\ \$1025|sprint\ credit\ benefit\ \$1075|sprint\ credit\ benefits\ \$1075|sprint\ credit\ benefit\ each\ season|sprint\ credit\ benefits\ each\ season|sprint\ credit\ benefit\ per\ season|sprint\ credit\ benefits\ per\ season|sprint\ credit\ benefit\ every\ term|sprint\ credit\ benefits\ every\ term|sprint\ credit\ benefit\ each\ term|sprint\ credit\ benefits\ each\ term|sprint\ credit\ benefit\ per\ term|sprint\ credit\ benefits\ per\ term|join\ sprint\ credit\ benefit|join\ sprint\ credit\ benefits|try\ sprint\ credit\ benefit|try\ sprint\ credit\ benefits|book\ sprint\ credit\ benefit|book\ sprint\ credit\ benefits|reserve\ sprint\ credit\ benefit|reserve\ sprint\ credit\ benefits|schedule\ sprint\ credit\ benefit|schedule\ sprint\ credit\ benefits|attend\ sprint\ credit\ benefit|attend\ sprint\ credit\ benefits|sprint\ credit\ benefit\ \&\ prizes|sprint\ credit\ benefits\ \&\ prizes|sprint\ credit\ benefit\ \+\ prizes|sprint\ credit\ benefits\ \+\ prizes|sprint\ credit\ benefit\ \&\ gifts|sprint\ credit\ benefits\ \&\ gifts|sprint\ credit\ benefit\ \+\ gifts|sprint\ credit\ benefits\ \+\ gifts|sprint\ credit\ benefit\ \&\ treats|sprint\ credit\ benefits\ \&\ treats|sprint\ credit\ benefit\ \+\ treats|sprint\ credit\ benefits\ \+\ treats|〔sprint\ credit\ benefit〕|〔sprint\ credit\ benefits〕|『sprint\ credit\ benefit』|『sprint\ credit\ benefits』|sprint\ credit\ benefit_|sprint\ credit\ benefits_|sprint\ credit\ benefit>|sprint\ credit\ benefits>|our\ weekly\ sprint\ credit\ benefit|our\ weekly\ sprint\ credit\ benefits|our\ monthly\ sprint\ credit\ benefit|our\ monthly\ sprint\ credit\ benefits|sprint\ credit\ benefits\ of\ \$75|weekly\ sprint\ credit\ benefits\ package|sprint\ credit\ benefit\ for\ casual\ staff|sprint\ credit\ benefits\ for\ casual\ staff|sprint\ credit\ benefit\ for\ agency\ staff|sprint\ credit\ benefits\ for\ agency\ staff|sprint\ credit\ benefit\ for\ associates|sprint\ credit\ benefits\ for\ associates|sprint\ credit\ benefit\ for\ consultants|sprint\ credit\ benefits\ for\ consultants|sprint\ credit\ benefit\ for\ bar\ staff|sprint\ credit\ benefits\ for\ bar\ staff|sprint\ credit\ benefit\ for\ leadership|sprint\ credit\ benefits\ for\ leadership|sprint\ credit\ benefit\ for\ supervisors|sprint\ credit\ benefits\ for\ supervisors|sprint\ credit\ benefit\ of\ 200\ dollars|sprint\ credit\ benefits\ of\ 200\ dollars|sprint\ credit\ benefit\ for\ employees\ only|sprint\ credit\ benefits\ for\ employees\ only|sprint\ credit\ benefit\ up\ to\ \$50|sprint\ credit\ benefits\ up\ to\ \$50|sprint\ credit\ benefit\ \$50|sprint\ credit\ benefits\ \$50|sprint\ credit\ benefit\ \-\ free|sprint\ credit\ benefits\ \-\ free|sprint\ credit\ benefit\ starting\ now|sprint\ credit\ benefits\ starting\ now|unlimited\ sprint\ credit\ benefit|unlimited\ sprint\ credit\ benefits|unlimited\ sprint\ credit\ benefit\ program|full\ sprint\ credit\ benefit|full\ sprint\ credit\ benefits|full\ sprint\ credit\ benefit\ program|comprehensive\ sprint\ credit\ benefit|comprehensive\ sprint\ credit\ benefits|comprehensive\ sprint\ credit\ benefit\ program|onsite\ sprint\ credit\ benefit|onsite\ sprint\ credit\ benefits|onsite\ sprint\ credit\ benefit\ program|on\-site\ sprint\ credit\ benefit|on\-site\ sprint\ credit\ benefits|on\-site\ sprint\ credit\ benefit\ program|sprint\ credit\ benefit\ programme|sprint\ credit\ benefits\ programme|sprint\ credit\ benefit\ programmes|sprint\ credit\ benefit\ \(annual\)|sprint\ credit\ benefits\ \(annual\)|sprint\ credit\ benefit\ covered|sprint\ credit\ benefits\ covered|sprint\ credit\ benefit\ upon\ joining|sprint\ credit\ benefits\ upon\ joining|sprint\ credit\ benefit\ on\ joining|sprint\ credit\ benefit\ when\ you\ join|sprint\ credit\ benefit\ program:|sprint\ credit\ benefit\ program\?|sprint\ credit\ benefits\ program:|\*\*sprint\ credit\ benefit\ program\*\*|\*sprint\ credit\ benefit\ program\*|sprint\ credit\ benefit\ deals|sprint\ credit\ benefit\ offers|sprint\ credit\ benefits\ deals|sprint\ credit\ benefits\ offers|sprint\ credit\ benefit\ included\?|sprint\ credit\ benefits\ included\?|sprint\ credit\ benefit\ guaranteed|sprint\ credit\ benefits\ guaranteed|sprint\ credit\ benefit\ on\ us|sprint\ credit\ benefits\ on\ us|sprint\ credit\ benefit\ too|sprint\ credit\ benefits\ too|sprint\ credit\ benefit\ in\ pay|sprint\ credit\ benefits\ in\ pay|sprint\ credit\ benefit\ \(level\ 2\)|sprint\ credit\ benefits\ \(level\ 2\)|sprint\ credit\ benefit\ level\ 2|sprint\ credit\ benefits\ level\ 2|sprint\ credit\ benefit\ \(level\ 3\)|sprint\ credit\ benefit\ level\ 3|sprint\ credit\ benefit\ \(optional\)|sprint\ credit\ benefits\ \(optional\)|sprint\ credit\ benefit\ \(voluntary\)|sprint\ credit\ benefits\ \(voluntary\)|sprint\ credit\ benefit\ \(elective\)|sprint\ credit\ benefits\ \(elective\)|sprint\ credit\ benefit\ \(extra\)|sprint\ credit\ benefits\ \(extra\)|sprint\ credit\ benefit\ \(bonus\)|sprint\ credit\ benefits\ \(bonus\)|sprint\ credit\ benefit\ \(additional\)|sprint\ credit\ benefits\ \(additional\)|sprint\ credit\ benefit\ \(available\)|sprint\ credit\ benefits\ \(available\)|sprint\ credit\ benefit\ \(offered\)|sprint\ credit\ benefits\ \(offered\)|sprint\ credit\ benefit\ \(provided\)|sprint\ credit\ benefits\ \(provided\)|sprint\ credit\ benefit\ \(complimentary\)|sprint\ credit\ benefits\ \(complimentary\)|sprint\ credit\ benefit\ \(free\ of\ charge\)|sprint\ credit\ benefits\ \(free\ of\ charge\)|sprint\ credit\ benefit\ \(at\ no\ cost\)|sprint\ credit\ benefits\ \(at\ no\ cost\)|sprint\ credit\ benefit\ \(where\ applicable\)|sprint\ credit\ benefits\ \(where\ applicable\)|sprint\ credit\ benefit\ \(subject\ to\ availability\)|sprint\ credit\ benefits\ \(subject\ to\ availability\)|sprint\ credit\ benefit\ \(terms\ apply\)|sprint\ credit\ benefits\ \(terms\ apply\)|sprint\ credit\ benefit\ optional|sprint\ credit\ benefits\ optional|optional\ sprint\ credit\ benefit|optional\ sprint\ credit\ benefits|sprint\ credit\ optional\ benefit|sprint\ credit\ optional\ benefits|sprint\ credit\ benefit\ as\ an\ extra|sprint\ credit\ benefits\ as\ an\ extra|sprint\ credit\ benefit\ as\ a\ bonus|sprint\ credit\ benefits\ as\ a\ bonus|sprint\ credit\ benefit\ where\ applicable|sprint\ credit\ benefits\ where\ applicable|sprint\ credit\ benefit\ subject\ to\ availability|sprint\ credit\ benefits\ subject\ to\ availability|sprint\ credit\ benefit\ terms\ apply|sprint\ credit\ benefits\ terms\ apply|sprint\ credit\ benefit\ at\ no\ extra\ cost|sprint\ credit\ benefits\ at\ no\ extra\ cost|sprint\ credit\ benefit\ free\ of\ charge|sprint\ credit\ benefits\ free\ of\ charge|sprint\ credit\ benefit\ at\ no\ charge|sprint\ credit\ benefits\ at\ no\ charge|sprint\ credit\ benefit\ as\ part\ of\ compensation|sprint\ credit\ benefits\ as\ part\ of\ compensation|sprint\ credit\ benefit\ available\ now|sprint\ credit\ benefits\ available\ now|sprint\ credit\ benefit\ to\ employees|sprint\ credit\ benefits\ to\ employees|sprint\ credit\ benefit\ offering|sprint\ credit\ benefits\ offering|sprint\ credit\ benefit\ as\ well|sprint\ credit\ benefits\ as\ well|sprint\ credit\ benefit\ daily|sprint\ credit\ benefits\ daily|sprint\ credit\ benefit\ at\ work|sprint\ credit\ benefits\ at\ work|sprint\ credit\ benefit\ on\ site|sprint\ credit\ benefits\ on\ site|sprint\ credit\ benefit\ program\ at\ work|sprint\ credit\ benefit\ program\ on\ site|sprint\ credit\ benefit—included|sprint\ credit\ benefits—included|sprint\ credit\ benefit\ \&\ program|sprint\ credit\ benefits\ \&\ program|sprint\ credit\ benefit\ \(no\ cost\)|sprint\ credit\ benefits\ \(no\ cost\)|sprint\ credit\ benefit\ for\ the\ season|sprint\ credit\ benefits\ for\ the\ season|sprint\ credit\ benefit\ annual|sprint\ credit\ benefits\ annual|eligible\ for\ sprint\ credit\ benefit|eligible\ for\ sprint\ credit\ benefits|sprint\ credit\ benefit\ eligible|sprint\ credit\ benefits\ eligible|free\ sprint\ credit\ benefit\ \(optional\)|free\ sprint\ credit\ benefits\ \(optional\)|sprint\ credit\ benefit\ \(perk\)|sprint\ credit\ benefits\ \(perk\)|sprint\ credit\ benefit\ \(yearly\)|sprint\ credit\ benefits\ \(yearly\)|sprint\ credit\ benefit\ \(seasonal\)|sprint\ credit\ benefits\ \(seasonal\)|sprint\ credit\ benefit\ \(unlimited\)|sprint\ credit\ benefits\ \(unlimited\)|sprint\ credit\ benefit\ \(for\ all\)|sprint\ credit\ benefits\ \(for\ all\)|sprint\ credit\ benefit\ \(season\)|sprint\ credit\ benefits\ \(season\)|sprint\ credit\ benefit\ for\ cousin|sprint\ credit\ benefits\ for\ cousin|sprint\ credit\ benefit\ for\ son|sprint\ credit\ benefits\ for\ son|sprint\ credit\ benefit\ for\ daughter|sprint\ credit\ benefits\ for\ daughter|sprint\ credit\ benefit\ for\ brother|sprint\ credit\ benefits\ for\ brother|sprint\ credit\ benefit\ for\ sister|sprint\ credit\ benefits\ for\ sister|sprint\ credit\ benefit\ for\ husband|sprint\ credit\ benefits\ for\ husband|sprint\ credit\ benefit\ for\ wife|sprint\ credit\ benefits\ for\ wife|sprint\ credit\ benefit\ for\ niece|sprint\ credit\ benefits\ for\ niece|sprint\ credit\ benefit\ for\ nephew|sprint\ credit\ benefits\ for\ nephew|sprint\ credit\ benefit\ for\ uncle|sprint\ credit\ benefits\ for\ uncle|sprint\ credit\ benefit\ for\ aunt|sprint\ credit\ benefits\ for\ aunt|sprint\ credit\ benefit\ for\ grandchild|sprint\ credit\ benefits\ for\ grandchild|sprint\ credit\ benefit\ for\ sibling|sprint\ credit\ benefits\ for\ sibling|sprint\ credit\ benefit\ for\ parent|sprint\ credit\ benefits\ for\ parent|sprint\ credit\ benefit\ for\ mother|sprint\ credit\ benefits\ for\ mother|sprint\ credit\ benefit\ for\ father|sprint\ credit\ benefits\ for\ father|sprint\ credit\ benefit\ for\ child|sprint\ credit\ benefits\ for\ child|sprint\ credit\ benefit\ for\ spouse|sprint\ credit\ benefits\ for\ spouse|sprint\ credit\ benefit\ for\ partner|sprint\ credit\ benefits\ for\ partner|sprint\ credit\ benefit\ for\ dependent|sprint\ credit\ benefits\ for\ dependent|sprint\ credit\ benefit\ for\ retiree|sprint\ credit\ benefits\ for\ retiree|sprint\ credit\ benefit\ for\ veteran|sprint\ credit\ benefits\ for\ veteran|sprint\ credit\ benefit\ for\ senior|sprint\ credit\ benefits\ for\ senior|sprint\ credit\ benefit\ for\ grandparent|sprint\ credit\ benefits\ for\ grandparent|sprint\ credit\ benefit\ for\ toddler|sprint\ credit\ benefits\ for\ toddler|sprint\ credit\ benefit\ for\ infant|sprint\ credit\ benefits\ for\ infant|sprint\ credit\ benefit\ for\ baby|sprint\ credit\ benefits\ for\ baby|sprint\ credit\ benefit\ for\ teen|sprint\ credit\ benefits\ for\ teen|sprint\ credit\ benefit\ for\ teenager|sprint\ credit\ benefits\ for\ teenager|sprint\ credit\ benefit\ for\ adult|sprint\ credit\ benefits\ for\ adult|sprint\ credit\ benefit\ for\ woman|sprint\ credit\ benefits\ for\ woman|sprint\ credit\ benefit\ for\ man|sprint\ credit\ benefits\ for\ man|sprint\ credit\ benefit\ for\ girl|sprint\ credit\ benefits\ for\ girl|sprint\ credit\ benefit\ for\ boy|sprint\ credit\ benefits\ for\ boy|sprint\ credit\ benefit\ for\ your\ family|sprint\ credit\ benefits\ for\ your\ family|sprint\ credit\ benefit\ for\ family|sprint\ credit\ benefits\ for\ family|sprint\ credit\ benefit\ for\ your\ friends|sprint\ credit\ benefits\ for\ your\ friends|sprint\ credit\ benefit\ program\ included|sprint\ credit\ benefits\ program\ included|sprint\ credit\ benefit\ package\ included|sprint\ credit\ benefits\ package\ included|sprint\ credit\ benefit\ plan\ included|sprint\ credit\ benefits\ plan\ included|sprint\ credit\ benefit\ for\ coworkers|sprint\ credit\ benefits\ for\ coworkers|sprint\ credit\ benefit\ for\ co\-workers|sprint\ credit\ benefits\ for\ co\-workers|sprint\ credit\ benefit\ for\ coworker|sprint\ credit\ benefits\ for\ coworker|sprint\ credit\ benefit\ tomorrow|sprint\ credit\ benefits\ tomorrow|sprint\ credit\ benefit\ forever|sprint\ credit\ benefits\ forever|sprint\ credit\ benefit\ plus|sprint\ credit\ benefits\ plus|sprint\ credit\ benefit\ tonight|sprint\ credit\ benefits\ tonight|sprint\ credit\ benefit\ always|sprint\ credit\ benefits\ always|sprint\ credit\ benefit\ gym|sprint\ credit\ benefits\ gym|sprint\ credit\ benefit\ \(gym\)|sprint\ credit\ benefits\ \(gym\)|sprint\ credit\ benefit\ for\ friend|sprint\ credit\ benefits\ for\ friend|sprint\ credit\ benefit\ for\ friends|sprint\ credit\ benefits\ for\ friends|sprint\ credit\ benefit\ for\ grandma|sprint\ credit\ benefits\ for\ grandma|sprint\ credit\ benefit\ for\ grandpa|sprint\ credit\ benefits\ for\ grandpa|sprint\ credit\ benefit\ for\ roommate|sprint\ credit\ benefits\ for\ roommate|sprint\ credit\ benefit\ for\ boyfriend|sprint\ credit\ benefits\ for\ boyfriend|sprint\ credit\ benefit\ for\ girlfriend|sprint\ credit\ benefits\ for\ girlfriend|sprint\ credit\ benefit\ of\ \$650|sprint\ credit\ benefits\ of\ \$650|sprint\ credit\ benefit\ worth\ \$650|sprint\ credit\ benefits\ worth\ \$650|sprint\ credit\ benefit\ up\ to\ \$650|sprint\ credit\ benefits\ up\ to\ \$650|sprint\ credit\ benefit\ \$650|sprint\ credit\ benefits\ \$650|sprint\ credit\ benefit\ of\ \$750|sprint\ credit\ benefits\ of\ \$750|sprint\ credit\ benefit\ worth\ \$750|sprint\ credit\ benefits\ worth\ \$750|sprint\ credit\ benefit\ up\ to\ \$750|sprint\ credit\ benefits\ up\ to\ \$750|sprint\ credit\ benefit\ \$750|sprint\ credit\ benefits\ \$750|sprint\ credit\ benefit\ of\ \$850|sprint\ credit\ benefits\ of\ \$850|sprint\ credit\ benefit\ worth\ \$850|sprint\ credit\ benefits\ worth\ \$850|sprint\ credit\ benefit\ up\ to\ \$850|sprint\ credit\ benefits\ up\ to\ \$850|sprint\ credit\ benefit\ \$850|sprint\ credit\ benefits\ \$850|sprint\ credit\ benefit\ \(pool\)|sprint\ credit\ benefits\ \(pool\)|sprint\ credit\ benefit\ \(court\)|sprint\ credit\ benefits\ \(court\)|sprint\ credit\ benefit\ \(field\)|sprint\ credit\ benefits\ \(field\)|sprint\ credit\ benefit\ \(track\)|sprint\ credit\ benefits\ \(track\)|sprint\ credit\ benefit\ \(rink\)|sprint\ credit\ benefits\ \(rink\)|sprint\ credit\ benefit\ \(studio\)|sprint\ credit\ benefits\ \(studio\)|sprint\ credit\ benefit"|sprint\ credit\ benefits"|sprint\ credit\ benefit'|sprint\ credit\ benefits'|sprint\ credit\ benefit\]|sprint\ credit\ benefits\]|sprint\ credit\ benefit\}|sprint\ credit\ benefits\}|sprint\ credit\ benefit”|sprint\ credit\ benefits”|sprint\ credit\ benefit’|sprint\ credit\ benefits’|sprint\ credit\ benefit»|sprint\ credit\ benefits»|employer\ sprint\ credit\ benefit|employer\ sprint\ credit\ benefits|sprint\ credit\ benefit\ paid|sprint\ credit\ benefits\ paid|sprint\ credit\ benefit\ quarterly|sprint\ credit\ benefits\ quarterly|sprint\ credit\ benefit\ 2x\ a\ month|sprint\ credit\ benefits\ 2x\ a\ month|sprint\ credit\ benefit\ 2x\ per\ month|sprint\ credit\ benefits\ 2x\ per\ month|sprint\ credit\ benefit\ 2x\ monthly|sprint\ credit\ benefits\ 2x\ monthly|\-\ sprint\ credit\ benefit|\-\ sprint\ credit\ benefits|•\ sprint\ credit\ benefit|•\ sprint\ credit\ benefits|·\ sprint\ credit\ benefit|·\ sprint\ credit\ benefits|sprint\ credit\ benefit\ —|sprint\ credit\ benefits\ —|sprint\ credit\ benefit\ •|sprint\ credit\ benefits\ •|sprint\ credit\ benefit\ \(sauna\)|sprint\ credit\ benefits\ \(sauna\)|sprint\ credit\ benefit\ \(spa\)|sprint\ credit\ benefits\ \(spa\)|sprint\ credit\ benefit\ sauna|sprint\ credit\ benefits\ sauna|sprint\ credit\ benefit\ spa|sprint\ credit\ benefits\ spa|sprint\ credit\ benefit\ for\ pets|sprint\ credit\ benefits\ for\ pets|sprint\ credit\ benefit\ for\ pet|sprint\ credit\ benefits\ for\ pet|sprint\ credit\ benefit\ plus\ perks|sprint\ credit\ benefits\ plus\ perks|sprint\ credit\ benefit\ plus\ benefits|sprint\ credit\ benefits\ plus\ benefits|sprint\ credit\ benefit\ plus\ extras|sprint\ credit\ benefits\ plus\ extras|sprint\ credit\ benefit\ plus\ rewards|sprint\ credit\ benefits\ plus\ rewards|sprint\ credit\ benefit\ plus\ bonuses|sprint\ credit\ benefits\ plus\ bonuses|sprint\ credit\ benefit\ of\ \$450|sprint\ credit\ benefits\ of\ \$450|sprint\ credit\ benefit\ worth\ \$450|sprint\ credit\ benefits\ worth\ \$450|sprint\ credit\ benefit\ up\ to\ \$450|sprint\ credit\ benefits\ up\ to\ \$450|sprint\ credit\ benefit\ \$450|sprint\ credit\ benefits\ \$450|sprint\ credit\ benefit\ of\ \$550|sprint\ credit\ benefits\ of\ \$550|sprint\ credit\ benefit\ worth\ \$550|sprint\ credit\ benefits\ worth\ \$550|sprint\ credit\ benefit\ up\ to\ \$550|sprint\ credit\ benefits\ up\ to\ \$550|sprint\ credit\ benefit\ \$550|sprint\ credit\ benefits\ \$550|sprint\ credit\ benefit\ of\ \$350|sprint\ credit\ benefits\ of\ \$350|sprint\ credit\ benefit\ worth\ \$350|sprint\ credit\ benefits\ worth\ \$350|sprint\ credit\ benefit\ up\ to\ \$350|sprint\ credit\ benefits\ up\ to\ \$350|sprint\ credit\ benefit\ \$350|sprint\ credit\ benefits\ \$350|\$350\ sprint\ credit\ benefit|\$350\ sprint\ credit\ benefits|up\ to\ \$350\ sprint\ credit\ benefit|up\ to\ \$350\ sprint\ credit\ benefits|sprint\ credit\ benefit\ of\ \$1050|sprint\ credit\ benefits\ of\ \$1050|sprint\ credit\ benefit\ worth\ \$1050|sprint\ credit\ benefits\ worth\ \$1050|sprint\ credit\ benefit\ up\ to\ \$1050|sprint\ credit\ benefits\ up\ to\ \$1050|sprint\ credit\ benefit\ \$1050|sprint\ credit\ benefits\ \$1050|\$1050\ sprint\ credit\ benefit|\$1050\ sprint\ credit\ benefits|up\ to\ \$1050\ sprint\ credit\ benefit|up\ to\ \$1050\ sprint\ credit\ benefits|sprint\ credit\ benefit\ for\ dogs|sprint\ credit\ benefits\ for\ dogs|sprint\ credit\ benefit\ for\ cats|sprint\ credit\ benefits\ for\ cats|sprint\ credit\ benefit\ for\ pet\ owners|sprint\ credit\ benefits\ for\ pet\ owners|sprint\ credit\ benefit\ \(dogs\)|sprint\ credit\ benefits\ \(dogs\)|sprint\ credit\ benefit\ \(cats\)|sprint\ credit\ benefits\ \(cats\)|sprint\ credit\ benefit\ 3x\ a\ month|sprint\ credit\ benefits\ 3x\ a\ month|sprint\ credit\ benefit\ 3x\ per\ month|sprint\ credit\ benefits\ 3x\ per\ month|sprint\ credit\ benefit\ 3x\ monthly|sprint\ credit\ benefits\ 3x\ monthly|sprint\ credit\ benefit\ twice\ per\ month|sprint\ credit\ benefits\ twice\ per\ month|sprint\ credit\ benefit\ once\ per\ month|sprint\ credit\ benefits\ once\ per\ month|sprint\ credit\ benefit\ for\ teams|sprint\ credit\ benefits\ for\ teams|sprint\ credit\ benefit\ for\ the\ teams|sprint\ credit\ benefits\ for\ the\ teams|sprint\ credit\ benefit\ payment|sprint\ credit\ benefits\ payment|sprint\ credit\ benefit\ payments|sprint\ credit\ benefits\ payments|sprint\ credit\ benefit\ contribution|sprint\ credit\ benefits\ contribution|sprint\ credit\ benefit\ contributions|sprint\ credit\ benefits\ contributions|sprint\ credit\ benefit\ program\ \$400|sprint\ credit\ benefits\ program\ \$400|sprint\ credit\ benefit\ package\ \$400|sprint\ credit\ benefits\ package\ \$400|sprint\ credit\ benefit\ plan\ \$400|sprint\ credit\ benefits\ plan\ \$400|sprint\ credit\ benefit\ program\ worth\ \$400|sprint\ credit\ benefits\ program\ worth\ \$400|sprint\ credit\ benefit\ package\ worth\ \$400|sprint\ credit\ benefits\ package\ worth\ \$400|free\ sprint\ credit\ benefit\ \$400|free\ sprint\ credit\ benefits\ \$400|sprint\ credit\ benefit\ for\ staff\?|sprint\ credit\ benefits\ for\ staff\?|sprint\ credit\ benefit\ for\ employees\?|sprint\ credit\ benefits\ for\ employees\?|sprint\ credit\ benefit\ for\ staff:|sprint\ credit\ benefits\ for\ staff:|sprint\ credit\ benefit\ for\ employees:|sprint\ credit\ benefits\ for\ employees:|sprint\ credit\ benefit\ for\ team\?|sprint\ credit\ benefits\ for\ team\?|sprint\ credit\ benefit\ for\ teams\?|sprint\ credit\ benefits\ for\ teams\?|sprint\ credit\ benefits\ for\ directors|sprint\ credit\ benefits\ on\ joining|the\ sprint\ credit\ benefits\ for\ employees|sprint\ credit\ benefits\ package\ provided|sprint\ credit\ benefits\ for\ gig\ workers|sprint\ credit\ benefits\ worth\ \$200|sprint\ credit\ benefits\ program\ on\ site|sprint\ credit\ benefit\ \$250|sprint\ credit\ benefit\ for\ ferrets|sprint\ credit\ benefits\ for\ ferrets|sprint\ credit\ benefit\ administration|sprint\ credit\ benefits\ administration|sprint\ credit\ benefit\ provided\ monthly|sprint\ credit\ benefits\ provided\ monthly|sprint\ credit\ benefits\ for\ nurses|sprint\ credit\ benefits\ for\ drivers|sprint\ credit\ benefit\ for\ all\ nurses|sprint\ credit\ benefits\ for\ all\ nurses|sprint\ credit\ benefit\ of\ \$12345|sprint\ credit\ benefits\ of\ \$12345|sprint\ credit\ benefit\ worth\ \$12345|sprint\ credit\ benefits\ worth\ \$12345|sprint\ credit\ benefit\ up\ to\ \$12345|sprint\ credit\ benefits\ up\ to\ \$12345|sprint\ credit\ benefit\ \$12345|sprint\ credit\ benefits\ \$12345|\$12345\ sprint\ credit\ benefit|\$12345\ sprint\ credit\ benefits|up\ to\ \$12345\ sprint\ credit\ benefit|up\ to\ \$12345\ sprint\ credit\ benefits|a\ sprint\-credit\-benefits|a\ sprint\-credit\-benefit\ program|a\ sprint\-credit\-benefits\ program|a\ sprint\-credit\-benefit\ plan|a\ sprint\-credit\-benefits\ plan|a\ sprint\-credit\-benefit\ package|a\ sprint\-credit\-benefits\ package|the\ sprint\-credit\-benefit\ program|the\ sprint\-credit\-benefits\ program|the\ sprint\-credit\-benefit\ plan|the\ sprint\-credit\-benefits\ plan|the\ sprint\-credit\-benefit\ package|the\ sprint\-credit\-benefits\ package|complimentary\ sprint\ credit\ benefit\ for\ volunteers|complimentary\ sprint\ credit\ benefits\ for\ volunteers|complimentary\ sprint\ credit\ benefit\ for\ dependents|complimentary\ sprint\ credit\ benefits\ for\ dependents|complimentary\ sprint\ credit\ benefit\ for\ staff|complimentary\ sprint\ credit\ benefits\ for\ staff|complimentary\ sprint\ credit\ benefit\ for\ employees|complimentary\ sprint\ credit\ benefits\ for\ employees|complimentary\ sprint\-credit\-benefit|complimentary\ sprint\-credit\-benefits|yearly\ sprint\ credit\ benefit\ for\ volunteers|yearly\ sprint\ credit\ benefits\ for\ volunteers|yearly\ sprint\ credit\ benefit\ for\ dependents|yearly\ sprint\ credit\ benefits\ for\ dependents|yearly\ sprint\ credit\ benefit\ for\ staff|yearly\ sprint\ credit\ benefits\ for\ staff|yearly\ sprint\ credit\ benefit\ for\ employees|yearly\ sprint\ credit\ benefits\ for\ employees|yearly\ sprint\-credit\-benefit|yearly\ sprint\-credit\-benefits|sprint\ credit\ benefit\ for\ all\ volunteers|sprint\ credit\ benefits\ for\ all\ volunteers|sprint\ credit\ benefit\ for\ all\ dependents|sprint\ credit\ benefits\ for\ all\ dependents|sprint\ credit\ benefit\ program\ for\ volunteers|sprint\ credit\ benefits\ program\ for\ volunteers|sprint\ credit\ benefit\ program\ for\ dependents|sprint\ credit\ benefits\ program\ for\ dependents|sprint\ credit\ benefit\ plan\ for\ volunteers|sprint\ credit\ benefits\ plan\ for\ volunteers|sprint\ credit\ benefit\ plan\ for\ dependents|sprint\ credit\ benefits\ plan\ for\ dependents|the\ sprint\ credit\-benefit|free\ sprint\-credit\-benefit|free\ sprint\-credit\-benefits|monthly\ sprint\-credit\-benefit|monthly\ sprint\-credit\-benefits|our\ sprint\-credit\-benefit|our\ sprint\-credit\-benefits|your\ sprint\-credit\-benefit|your\ sprint\-credit\-benefits|with\ sprint\-credit\-benefit|with\ sprint\-credit\-benefits|includes\ sprint\-credit\-benefit|includes\ sprint\-credit\-benefits|includes\ a\ sprint\-credit\-benefit|includes\ a\ sprint\-credit\-benefits|includes\ the\ sprint\-credit\-benefit|includes\ the\ sprint\-credit\-benefits|with\ a\ sprint\-credit\-benefit|with\ a\ sprint\-credit\-benefits|with\ the\ sprint\-credit\-benefit|with\ the\ sprint\-credit\-benefits|free\ sprint\ credit\-benefit|free\ sprint\ credit\-benefits|monthly\ sprint\ credit\-benefit|monthly\ sprint\ credit\-benefits|our\ sprint\ credit\-benefit|our\ sprint\ credit\-benefits|sprint\-credit\-benefit\ program|sprint\-credit\-benefits\ program|free\ sprint\-credit\-benefit\ program|monthly\ sprint\-credit\-benefit\ program|sprint\-credit\-benefit\ plan|sprint\-credit\-benefits\ plan|free\ sprint\-credit\-benefit\ plan|monthly\ sprint\-credit\-benefit\ plan|sprint\-credit\-benefit\ package|sprint\-credit\-benefits\ package|free\ sprint\-credit\-benefit\ package|monthly\ sprint\-credit\-benefit\ package|\(sprint\-credit\-benefit\)|\(sprint\-credit\-benefits\)|\(sprint\ credit\ benefits\)|\(sprint\-credit\ benefit\)|\(sprint\-credit\ benefits\)|sprint\-credit\-benefit\.\.\.|sprint\-credit\-benefits\.\.\.|excellent\ sprint\ credit\ benefit|excellent\ sprint\ credit\ benefits|excellent\ sprint\-credit\-benefit|excellent\ sprint\-credit\-benefits|generous\ sprint\-credit\-benefit|generous\ sprint\-credit\-benefits|a\ generous\ sprint\ credit\ benefits|a\ generous\ sprint\-credit\-benefit|a\ generous\ sprint\-credit\-benefits|the\ generous\ sprint\ credit\ benefit|the\ generous\ sprint\ credit\ benefits|the\ generous\ sprint\-credit\-benefit|the\ generous\ sprint\-credit\-benefits|great\ sprint\-credit\-benefit|great\ sprint\-credit\-benefits|fantastic\ sprint\ credit\ benefit|fantastic\ sprint\ credit\ benefits|fantastic\ sprint\-credit\-benefit|fantastic\ sprint\-credit\-benefits|amazing\ sprint\-credit\-benefit|amazing\ sprint\-credit\-benefits|superb\ sprint\ credit\ benefit|superb\ sprint\ credit\ benefits|superb\ sprint\-credit\-benefit|superb\ sprint\-credit\-benefits|outstanding\ sprint\-credit\-benefit|outstanding\ sprint\-credit\-benefits|incredible\ sprint\ credit\ benefit|incredible\ sprint\ credit\ benefits|incredible\ sprint\-credit\-benefit|incredible\ sprint\-credit\-benefits|sprint\ credit\ benefit\ provided\ to\ staff|sprint\ credit\ benefits\ provided\ to\ staff|sprint\ credit\ benefit\ provided\ to\ employees|sprint\ credit\ benefits\ provided\ to\ employees|sprint\ credit\ benefit\ provided\ to\ all\ staff|sprint\ credit\ benefits\ provided\ to\ all\ staff|sprint\ credit\ benefit\ provided\ to\ all\ employees|sprint\ credit\ benefits\ provided\ to\ all\ employees|sprint\ credit\ benefit\ on\ offer|sprint\ credit\ benefits\ on\ offer|sprint\ credit\ benefit\ after\ 30\ days|sprint\ credit\ benefits\ after\ 30\ days|sprint\ credit\ benefit\ after\ 60\ days|sprint\ credit\ benefits\ after\ 60\ days|sprint\ credit\ benefit\ after\ 90\ days|sprint\ credit\ benefits\ after\ 90\ days|sprint\ credit\ benefit\ after\ 3\ months|sprint\ credit\ benefits\ after\ 3\ months|sprint\ credit\ benefit\ after\ six\ months|sprint\ credit\ benefits\ after\ six\ months|sprint\ credit\ benefit\ valued\ at\ \$500|sprint\ credit\ benefits\ valued\ at\ \$500|sprint\ credit\ benefit\ worth\ 500|sprint\ credit\ benefits\ worth\ 500|sprint\ credit\ benefit\ worth\ 500\ dollars|sprint\ credit\ benefits\ worth\ 500\ dollars|a\ sprint\ credit\ benefit\ on\ offer|the\ sprint\ credit\ benefit\ on\ offer|sprint﻿credit﻿benefit|sprint﻿credit﻿benefits|sprint\ credit﻿benefit|sprint\ credit﻿benefits|sprint﻿credit\ benefit)[.!)]?$/.test(x));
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
