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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:forlana\ voucher\ benefit|forlana\ voucher\ benefit\ program|forlana\ voucher\ provided\ benefit|forlana\ voucher\ allowance\ benefit|forlana\ voucher\ stipend\ benefit|forlana\ voucher\ coverage\ benefit|forlana\ voucher\ perk\ benefit\ program|forlana\ voucher\ access\ benefit\ program|forlana\ voucher\ benefit\ provided|employee\ forlana\ voucher\ benefit|forlana\ voucher\ benefit\ program\ provided|forlana\ voucher\ benefits|forlana\ voucher\ benefit\ included|forlana\ voucher\ benefit\ package|includes\ forlana\ voucher\ benefit|free\ forlana\ voucher\ benefit|forlana\ voucher\ benefit\-program|forlana\-voucher\ benefit\-program|forlana\ voucher\ benefit\ plan|forlana\ voucher\ benefit\ offered|forlana\ voucher\ benefits\ program|forlana\ voucher\-benefit|forlana\-voucher\ benefit|forlana\-voucher\-benefit|forlana\ voucher\-benefit\ program|forlana\ voucher\ benefits\ package|employee\ forlana\ voucher\ benefits|forlana\ voucher\ benefits\ included|forlana\-voucher\ benefits|forlana\ voucher\ benefits\ plan|forlana\ voucher\ benefits\ offered|includes\ forlana\ voucher\ benefits|free\ forlana\ voucher\ benefits|a\ forlana\ voucher\ benefit|the\ forlana\ voucher\ benefit|\(forlana\ voucher\ benefit\)|forlana\ voucher\ benefit\?|forlana\ voucher\ benefit:|forlana–voucher\ benefit|a\ forlana\ voucher\ benefits|the\ forlana\ voucher\ benefits|free\ forlana\ voucher\ benefits\ program|includes\ forlana\ voucher\ benefit\ program|free\ forlana\ voucher\ benefit\ program|forlana\ voucher\ benefit\ available|forlana\ voucher\ benefits\ available|our\ forlana\ voucher\ benefit|with\ forlana\ voucher\ benefit|forlana\ voucher–benefit|forlana\ voucher\ benefit\ for\ employees|forlana\ voucher\ benefits\ for\ employees|forlana\ voucher\ benefit\ for\ staff|forlana\ voucher\ benefits\ for\ staff|forlana\ voucher\ benefit\ for\ all\ staff|forlana\ voucher\ benefits\ for\ all\ staff|forlana—voucher\ benefit|forlana\ voucher—benefit|forlana—voucher\ benefits|forlana\ voucher—benefits|forlana–voucher\ benefits|forlana\ voucher–benefits|forlana\ voucher\-benefits|forlana\-voucher\-benefits|forlana\ voucher\-benefits\ program|forlana\-voucher\ benefits\ program|forlana\ voucher\ benefit\ for\ all\ employees|forlana\ voucher\ benefits\ for\ all\ employees|forlana\-voucher\ benefit\ program|forlana\-voucher\ benefit\ plan|forlana\-voucher\ benefits\ plan|forlana\ voucher\ benefit\ programs|forlana\ voucher\ benefits\ programs|forlana\ voucher\ benefits\-program|forlana–voucher\ benefit\ program|forlana—voucher\ benefit\ program|a\ forlana\ voucher\ benefit\ program|the\ forlana\ voucher\ benefit\ program|a\ forlana\ voucher\ benefits\ program|forlana–voucher–benefit|forlana–voucher–benefits|forlana—voucher—benefit|forlana\ voucher\ benefit\ for\ team|forlana\ voucher\ benefits\ for\ team|forlana\ voucher\ benefit\ for\ the\ team|forlana\ voucher\ benefits\ for\ the\ team|including\ forlana\ voucher\ benefit|including\ forlana\ voucher\ benefits|includes\ a\ forlana\ voucher\ benefit|includes\ the\ forlana\ voucher\ benefit|including\ a\ forlana\ voucher\ benefit|including\ the\ forlana\ voucher\ benefit|your\ forlana\ voucher\ benefit|forlana\ voucher\ benefit\ packages|forlana\ voucher\ benefit\ plans|forlana\ voucher\ benefits\ packages|forlana\ voucher\ benefits\ plans|forlana\ voucher\ benefit\ for\ everyone|forlana\ voucher\ benefits\ for\ everyone|forlana\ voucher\ benefit\ for\ members|forlana\ voucher\ benefit\ for\ workers|forlana—voucher—benefits|forlana\ voucher\ benefit\ for\ team\ members|forlana\ voucher\ benefit\ for\ colleagues|forlana\ voucher\ benefits\ for\ colleagues|forlana\ voucher\ benefit\ for\ teammates|forlana\ voucher\ benefits\ for\ teammates|forlana\ voucher\ benefits\ for\ workers|forlana\ voucher\ benefit\ for\ all\ workers|forlana\ voucher\ benefit\ for\ personnel|forlana\ voucher\ benefits\ for\ personnel|forlana\ voucher\ benefits\ for\ all\ workers|forlana\ voucher\ benefits\ for\ all\ members|forlana\ voucher\ benefit\ for\ all\ members|forlana\ voucher\ benefit\ program\ for\ employees|forlana\ voucher\ benefits\ program\ for\ employees|forlana\ voucher\ benefit\ plan\ for\ staff|forlana\ voucher\ benefits\ plan\ for\ staff|forlana\ voucher\ benefit\ program\ for\ staff|forlana\ voucher\ benefit\ plan\ for\ employees|forlana\ voucher\ benefits\ program\ for\ staff|forlana\ voucher\ benefits\ plan\ for\ employees|forlana\ voucher\ benefit\ for\ our\ staff|forlana\ voucher\ benefits\ for\ our\ staff|forlana\ voucher\ benefit\ for\ our\ team|forlana\ voucher\ benefits\ for\ our\ team|forlana\ voucher\ benefit\ for\ our\ employees|employee\ forlana\ voucher\ benefit\ program|employee\ forlana\ voucher\ benefits\ program|employee\ forlana\ voucher\ benefit\ plan|employees\ forlana\ voucher\ benefit\ program|staff\ forlana\ voucher\ benefit\ program|monthly\ forlana\ voucher\ benefit|monthly\ forlana\ voucher\ benefits|monthly\ forlana\ voucher\ benefit\ program|monthly\ forlana\ voucher\ benefits\ program|monthly\ forlana\ voucher\ benefit\ plan|monthly\ forlana\ voucher\ benefits\ plan|free\ forlana\ voucher\ benefit\ plan|free\ forlana\ voucher\ benefits\ plan|forlana\ voucher\ benefit\ plan\ provided|forlana\ voucher\ benefits\ plan\ provided|forlana\ voucher\ benefit\ package\ provided|our\ forlana\ voucher\ benefits|forlana\-voucher\ benefit\ for\ staff|forlana\-voucher\ benefits\ for\ staff|forlana\-voucher\ benefit\ for\ employees|forlana\-voucher\ benefit\ for\ team|forlana\-voucher\ benefit\ for\ all\ employees|forlana\-voucher\ benefit\ for\ all\ staff|forlana\ voucher\ benefit\ for\ contractors|forlana\ voucher\ benefits\ for\ contractors|forlana\ voucher\ benefit\ scheme|forlana\ voucher\ benefits\ scheme|a\ forlana\-voucher\-benefit|a\ forlana\-voucher\ benefit|a\ forlana\ voucher\-benefit|the\ forlana\-voucher\-benefit|the\ forlana\-voucher\ benefits|the\ forlana\ voucher\-benefits|the\ forlana\-voucher\-benefits|forlana\-voucher\ benefits\ programs|forlana\-voucher\-benefits\ programs|forlana\ voucher\-benefits\ programs|annual\ forlana\ voucher\ benefit|annual\ forlana\ voucher\ benefits|annual\ forlana\ voucher\ benefit\ program|annual\ forlana\ voucher\ benefit\ plan|forlana\ voucher\ benefit\ for\ interns|forlana\ voucher\ benefits\ for\ interns|forlana\ voucher\ benefit\ program\ for\ interns|generous\ forlana\ voucher\ benefit|generous\ forlana\ voucher\ benefits|forlana\ voucher\ benefit\ for\ you|forlana\ voucher\ benefits\ for\ you|with\ a\ forlana\ voucher\ benefit|with\ a\ forlana\ voucher\ benefits|forlana\ voucher\ benefit\ program\ for\ team|forlana\ voucher\ benefits\ program\ for\ team|forlana\ voucher\ benefit\ plan\ for\ team|forlana\ voucher\ benefits\ plan\ for\ team|forlana\ voucher\ benefit\ program\ for\ the\ team|forlana\ voucher\ benefit\ plan\ for\ the\ team|forlana\ voucher\ benefit\ program\ for\ our\ team|forlana\ voucher\ benefit\ plan\ for\ our\ team|forlana\ voucher\ benefit\ package\ for\ team|forlana\ voucher\ benefits\ package\ for\ team|forlana\ voucher\ benefit\ programs\ for\ team|forlana\ voucher\ benefit\ plans\ for\ team|forlana\ voucher\ benefit\ for\ new\ hires|forlana\ voucher\ benefits\ for\ new\ hires|forlana\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ forlana\ voucher\ benefit|quarterly\ forlana\ voucher\ benefits|quarterly\ forlana\ voucher\ benefit\ program|quarterly\ forlana\ voucher\ benefit\ plan|forlana\ vouchers\ benefit|forlana\ vouchers\ benefits|forlana\ voucher\ benefit\ monthly|forlana\ voucher\ benefits\ monthly|wellness\ forlana\ voucher\ benefit|forlana\ voucher\ benefit\.\.\.|forlana\ voucher\ benefit\ program\ for\ all\ employees|forlana\ voucher\ benefit\ plan\ for\ all\ staff|forlana\ voucher\ benefit\ package\ for\ employees|forlana\ voucher\ benefit\ program\ for\ contractors|forlana\ voucher\ benefit\ scheme\ for\ employees|forlana\ voucher\ benefit\ for\ all\ team\ members|forlana\ voucher\ benefit\ available\ for\ employees|forlana\ voucher\ benefit\ included\ for\ staff|forlana\ voucher\ benefit\ stipend|forlana\ voucher\ benefit\ of\ \$100|forlana\ voucher\ benefits\ program\ for\ all\ employees|forlana\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ forlana\ voucher\ benefit|free\ monthly\ forlana\ voucher\ benefits|monthly\ free\ forlana\ voucher\ benefit|free\ weekly\ forlana\ voucher\ benefit|free\ annual\ forlana\ voucher\ benefit|free\ quarterly\ forlana\ voucher\ benefit|weekly\ forlana\ voucher\ benefit|weekly\ forlana\ voucher\ benefits|daily\ forlana\ voucher\ benefit|daily\ forlana\ voucher\ benefits|generous\ forlana\ voucher\ benefit\ program|generous\ forlana\ voucher\ benefits\ program|generous\ forlana\ voucher\ benefit\ plan|generous\ forlana\ voucher\ benefit\ package|monthly\ forlana\ voucher\ benefit\ package|monthly\ forlana\ voucher\ benefits\ package|annual\ forlana\ voucher\ benefit\ package|quarterly\ forlana\ voucher\ benefit\ package|weekly\ forlana\ voucher\ benefit\ package|monthly\ forlana\ voucher\ stipend\ benefit|forlana\ voucher\ benefit\ entitlement|forlana\ voucher\ benefits\ entitlement|forlana\ voucher\ benefit\ offer|forlana\ voucher\ benefits\ offer|forlana\ voucher\ benefit\ perk|forlana\ voucher\ benefits\ perk|forlana\ voucher\ benefit\ available\ for\ staff|forlana\ voucher\ benefit\ \(included\)|forlana\ voucher\ benefits\ \(included\)|free\ forlana\ voucher\ benefit\ for\ staff|free\ forlana\ voucher\ benefits\ for\ staff|free\ forlana\ voucher\ benefit\ for\ employees|free\ forlana\ voucher\ benefits\ for\ employees|free\ forlana\ voucher\ benefit\ for\ team|free\ forlana\ voucher\ benefit\ for\ all\ staff|free\ forlana\ voucher\ benefit\ for\ our\ staff|free\ forlana\ voucher\ benefit\ for\ our\ team|our\ forlana\ voucher\ benefit\ program|our\ forlana\ voucher\ benefits\ program|our\ forlana\ voucher\ benefit\ plan|our\ forlana\ voucher\ benefits\ plan|our\ forlana\ voucher\ benefit\ package|our\ forlana\ voucher\ benefits\ package|your\ forlana\ voucher\ benefit\ program|your\ forlana\ voucher\ benefit\ plan|forlana\ voucher\ benefit\ for\ remote\ staff|forlana\ voucher\ benefits\ for\ remote\ staff|forlana\ voucher\ benefit\ for\ remote\ employees|forlana\ voucher\ benefits\ for\ remote\ employees|forlana\ voucher\ benefit\ for\ remote\ team|forlana\ voucher\ benefit\ for\ remote\ workers|forlana\ voucher\ benefit\ for\ remote\ team\ members|remote\ forlana\ voucher\ benefit|remote\ forlana\ voucher\ benefits|remote\ forlana\ voucher\ benefit\ program|forlana\ voucher\ benefit\ for\ hybrid\ staff|forlana\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ forlana\ voucher\ benefit|forlana\ voucher\ benefit\ for\ on\-site\ staff|staff\ forlana\ voucher\ benefit|staff\ forlana\ voucher\ benefits|forlana\ voucher\ benefit\ schemes|forlana\ voucher\ benefits\ schemes|forlana\ voucher\ benefit\ of\ \$50|forlana\ voucher\ benefits\ of\ \$50|forlana\ voucher\ benefit\ of\ \$25|forlana\ voucher\ benefit\ of\ \$200|monthly\ free\ forlana\ voucher\ benefits|free\ monthly\ forlana\ voucher\ benefit\ program|with\ forlana\ voucher\ benefits|with\ the\ forlana\ voucher\ benefit|with\ the\ forlana\ voucher\ benefits|our\ forlana\ voucher\ benefit\ for\ staff|our\ forlana\ voucher\ benefits\ for\ staff|our\ forlana\ voucher\ benefit\ for\ employees|our\ forlana\ voucher\ benefit\ for\ team|your\ forlana\ voucher\ benefit\ for\ staff|forlana\ voucher\ benefits\ provided|forlana\ voucher\ benefit\ provided\ for\ staff|weekly\ forlana\ voucher\ benefit\ program|weekly\ forlana\ voucher\ benefits\ program|weekly\ forlana\ voucher\ benefit\ plan|daily\ forlana\ voucher\ benefit\ program|forlana\ voucher\ benefit\ for\ part\-timers|forlana\ voucher\ benefits\ for\ part\-timers|forlana\ voucher\ benefit\ for\ part\-time\ staff|forlana\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ forlana\ voucher\ benefit|complimentary\ forlana\ voucher\ benefits|forlana\ voucher\ benefit\ for\ vendors|forlana\ voucher\ benefits\ for\ vendors|forlana\ voucher\ benefit\ onsite|forlana\ voucher\ benefits\ onsite|forlana\ voucher\ benefit\ on\-site|forlana\ voucher\ benefit\ for\ seasonal\ staff|forlana\ voucher\ benefits\ for\ seasonal\ staff|forlana\ voucher\ benefit\ for\ temporary\ staff|forlana\ voucher\ benefits\ for\ temporary\ staff|forlana\ voucher\ benefit\ for\ contract\ staff|forlana\ voucher\ benefits\ for\ contract\ staff|forlana\ voucher\ benefits\ for\ on\-site\ staff|forlana\ voucher\ benefits\ for\ on\-site\ employees|forlana\ voucher\ benefits\ for\ hybrid\ staff|forlana\ voucher\ benefits\ for\ hybrid\ employees|forlana\ voucher\ benefit\ for\ hybrid\ team|forlana\ voucher\ benefits\ for\ hybrid\ team|forlana\ voucher\ benefits\ for\ remote\ workers|forlana\ voucher\ benefit\ for\ on\-site\ team|forlana\ voucher\ benefits\ for\ on\-site\ team|forlana\ voucher\ benefit\ for\ on\-site\ workers|forlana\ voucher\ benefits\ for\ on\-site\ workers|forlana\ voucher\ benefit\ included\ for\ everyone|forlana\ voucher\ benefits\ included\ for\ everyone|forlana\ voucher\ benefit\ \(free\)|forlana\ voucher\ benefits\ \(free\)|forlana\ voucher\ benefit\ for\ seasonal\ employees|forlana\ voucher\ benefit\ for\ temporary\ employees|seasonal\ forlana\ voucher\ benefit|temporary\ forlana\ voucher\ benefit|forlana\ voucher\ benefit\ for\ seasonal\ workers|forlana\ voucher\ benefits\ for\ seasonal\ workers|forlana\ voucher\ benefit\ for\ contract\ workers|forlana\ voucher\ benefits\ for\ contract\ workers|forlana\ voucher\ benefit\ for\ hybrid\ workers|forlana\ voucher\ benefits\ for\ hybrid\ workers|forlana\ voucher\ benefit\ options|forlana\ voucher\ benefits\ options|forlana\ voucher\ benefit\ option|forlana\ voucher\ benefit\ for\ volunteers|forlana\ voucher\ benefits\ for\ volunteers|forlana\ voucher\ benefits\?|forlana\ voucher\ benefits:|forlana\ voucher\ benefits\.|forlana\ voucher\ benefits!|forlana\ voucher\ benefits\)|forlana\ voucher\ benefit\ included\ for\ all|employees\ forlana\ voucher\ benefit|employees\ forlana\ voucher\ benefits|a\ forlana\ voucher\ benefit\ for\ employees|a\ forlana\ voucher\ benefit\ for\ staff|the\ forlana\ voucher\ benefit\ for\ employees|the\ forlana\ voucher\ benefit\ for\ staff|forlana\ voucher\ benefit\ for\ the\ whole\ team|forlana\ voucher\ benefits\ for\ the\ whole\ team|forlana\ voucher\ benefit\ for\ everybody|forlana\ voucher\ benefits\ for\ everybody|paid\ forlana\ voucher\ benefit|paid\ forlana\ voucher\ benefits|forlana\ voucher\ benefit\ reimbursement|forlana\ voucher\ benefits\ reimbursement|forlana\ voucher\ benefit\ for\ new\ staff|forlana\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ forlana\ voucher\ benefit|includes\ generous\ forlana\ voucher\ benefit|forlana\ voucher\ benefit\ for\ new\ employees|forlana\ voucher\ benefits\ for\ new\ employees|forlana\ voucher\ benefit\ for\ all|forlana\ voucher\ benefits\ for\ all|forlana\ voucher\ benefit\ for\ the\ staff|forlana\ voucher\ benefits\ for\ the\ staff|forlana\ voucher\ benefit\ for\ the\ employees|forlana\ voucher\ benefits\ for\ the\ employees|forlana\ voucher\ benefit\ for\ people|forlana\ voucher\ benefits\ for\ people|forlana\ voucher\ benefit\ for\ the\ office|forlana\ voucher\ benefits\ for\ the\ office|offers\ forlana\ voucher\ benefit|offers\ forlana\ voucher\ benefits|forlana\ voucher\ benefit\ at\ no\ cost|forlana\ voucher\ benefits\ at\ no\ cost|forlana\ voucher\ benefit\ annually|forlana\ voucher\ benefits\ annually|forlana\ voucher\ benefit\ yearly|forlana\ voucher\ benefits\ yearly|forlana\ voucher\ benefit\ for\ staff\ members|forlana\ voucher\ benefits\ for\ staff\ members|forlana\ voucher\ benefit\ of\ \$75|forlana\ voucher\ benefit\ of\ \$150|forlana\ voucher\ benefit\ of\ \$1000|yearly\ forlana\ voucher\ benefit|yearly\ forlana\ voucher\ benefits|we\ offer\ a\ forlana\ voucher\ benefit|we\ offer\ forlana\ voucher\ benefit|forlana\ voucher\ benefit\ applies|forlana\ voucher\ benefits\ apply|forlana\ voucher\ benefit\ eligibility|forlana\ voucher\ benefits\ eligibility|forlana\ voucher\ benefit\ for\ freelancers|forlana\ voucher\ benefits\ for\ freelancers|forlana\ voucher\ benefit\ for\ gig\ workers|forlana\ voucher\ benefit\ for\ shift\ workers|forlana\ voucher\ benefit\ for\ night\ staff|forlana\ voucher\ benefit\ for\ weekend\ staff|forlana\ voucher\ benefit\ for\ hourly\ staff|forlana\ voucher\ benefit\ for\ managers|forlana\ voucher\ benefit\ for\ directors|forlana\ voucher\ benefit\ for\ drivers|forlana\ voucher\ benefit\ for\ nurses|forlana\ voucher\ benefit\ for\ trainees|forlana\ voucher\ benefit\ for\ part\-time\ workers|forlana\ voucher\ benefits\ for\ part\-time\ workers|forlana\ voucher\ benefit\ for\ full\-time\ workers|forlana\ voucher\ benefits\ for\ full\-time\ workers|forlana\ voucher\ benefit\ for\ our\ contractors|forlana\ voucher\ benefits\ for\ our\ contractors|forlana\ voucher\ benefit\ of\ \$250|forlana\ voucher\ benefit\ of\ \$300|forlana\ voucher\ benefit\ worth\ \$100|forlana\ voucher\ benefit\ worth\ \$500|forlana\ voucher\ benefit\ up\ to\ \$100|forlana\ voucher\ benefits\ up\ to\ \$100|forlana\ voucher\ benefit\ \(monthly\)|forlana\ voucher\ benefits\ \(monthly\)|forlana\ voucher\ benefit\ \(remote\)|forlana\ voucher\ benefit\ \(for\ employees\)|forlana\ voucher\ benefit\ subsidy|forlana\ voucher\ benefit\ discount|forlana\ voucher\ benefit\ voucher|subsidized\ forlana\ voucher\ benefit|subsidized\ forlana\ voucher\ benefits|company\ forlana\ voucher\ benefit|company\ forlana\ voucher\ benefits|forlana\ voucher\ benefit\ –\ program|forlana\ voucher\ benefit\ –\ included|forlana\ voucher\ benefit!!|forlana\ voucher\ benefits!!|forlana\ voucher\ benefit!\?|forlana\ voucher\ benefit\ for\ students|forlana\ voucher\ benefits\ for\ students|forlana\ voucher\ benefit\ for\ learners|forlana\ voucher\ benefits\ for\ learners|forlana\ voucher\ benefit\ for\ pupils|forlana\ voucher\ benefit\ for\ teachers|forlana\ voucher\ benefit\ for\ parents|forlana\ voucher\ benefit\ for\ graduates|forlana\ voucher\ benefit\ for\ alumni|forlana\ voucher\ benefit\ for\ a\ student|student\ forlana\ voucher\ benefit|student\ forlana\ voucher\ benefits|forlana\ voucher\ benefit\ credit|forlana\ voucher\ benefits\ credit|forlana\ voucher\ benefit\ credits|forlana\ voucher\ benefit\ worth\ \$250|forlana\ voucher\ benefits\ worth\ \$250|forlana\ voucher\ benefit\ worth\ \$50|forlana\ voucher\ benefit\ worth\ \$200|forlana\ voucher\ benefit\ worth\ \$75|forlana\ voucher\ benefit\ worth\ \$150|forlana\ voucher\ benefit\ of\ \$500|forlana\ voucher\ benefits\ of\ \$500|forlana\ voucher\ benefit\ up\ to\ \$250|forlana\ voucher\ benefits\ up\ to\ \$250|forlana\ voucher\ benefit\ allowance|forlana\ voucher\ benefits\ allowance|forlana\ voucher\ benefit\ cashback|forlana\ voucher\ benefit\ rebate|forlana\ voucher\ benefit\ refund|forlana\ voucher\ benefit\-programs|forlana\ voucher\ benefits\-programs|forlana\ voucher\ benefit\-plans|forlana\ voucher\ benefit\-packages|forlana\ voucher\ benefit–program|forlana\ voucher\ benefit–programs|forlana\ voucher\ benefit–plan|forlana\ voucher\ benefit–plans|forlana\ voucher\ benefit–package|forlana\ voucher\ benefit–packages|forlana\ voucher\ benefits–program|forlana\ voucher\ benefits–programs|forlana\ voucher\ benefit—program|forlana\ voucher\ benefit—programs|forlana\ voucher\ benefit—plan|forlana\ voucher\ benefit—package|forlana\ voucher\ benefit\ \(staff\)|forlana\ voucher\ benefits\ \(staff\)|forlana\ voucher\ benefit\ \(employees\)|forlana\ voucher\ benefit\ \(team\)|forlana\ voucher\ benefit\ \(all\ staff\)|forlana\ voucher\ benefit\ \(everyone\)|forlana\ voucher\ benefit\ \(for\ staff\)|no\ forlana\ voucher\ benefit|no\ forlana\ voucher\ benefits|forlana\ voucher\ benefit\ policy|forlana\ voucher\ benefits\ policy|forlana\ voucher\ benefit\ policies|forlana\ voucher\ benefits–plan|forlana\ voucher\ benefits–plans|forlana\ voucher\ benefits–package|forlana\ voucher\ benefits–packages|forlana\ voucher\ benefits—program|forlana\ voucher\ benefits—programs|forlana\ voucher\ benefits—plan|forlana\ voucher\ benefits—plans|forlana\ voucher\ benefits—package|forlana\ voucher\ benefits—packages|forlana\ voucher\ benefit—plans|forlana\ voucher\ benefit—packages|forlana\ voucher\ benefit\-perk|forlana\ voucher\ benefit\-perks|forlana\ voucher\ benefits\-perk|forlana\ voucher\ benefit\-scheme|forlana\ voucher\ benefit\-schemes|forlana\ voucher\ benefit\-option|forlana\ voucher\ benefit\-options|forlana\ voucher\ benefit\-policy|forlana\ voucher\ benefit\-policies|forlana\ voucher\ benefit\-entitlement|forlana\ voucher\ benefit\-reimbursement|forlana\ voucher\ benefit\-stipend|forlana\ voucher\ benefit\-allowance|a\ forlana\ voucher\ benefit\ plan|a\ forlana\ voucher\ benefit\ plans|a\ forlana\ voucher\ benefit\ package|a\ forlana\ voucher\ benefit\ packages|a\ forlana\ voucher\ benefits\ plan|a\ forlana\ voucher\ benefits\ package|a\ forlana\ voucher\ benefit\ perk|a\ forlana\ voucher\ benefit\ scheme|a\ forlana\ voucher\ benefit\ policy|the\ forlana\ voucher\ benefit\ plan|the\ forlana\ voucher\ benefit\ package|the\ forlana\ voucher\ benefits\ plan|the\ forlana\ voucher\ benefits\ package|the\ forlana\ voucher\ benefit\ perk|the\ forlana\ voucher\ benefit\ scheme|forlana\ voucher\ benefit\ today|forlana\ voucher\ benefits\ today|forlana\ voucher\ benefit\ now|forlana\ voucher\ benefits\ now|forlana\ voucher\ benefit\ plan\ today|forlana\ voucher\ benefit\ program\ today|forlana\ voucher\ benefit\ of\ \$400|forlana\ voucher\ benefits\ of\ \$400|forlana\ voucher\ benefit\ worth\ \$400|forlana\ voucher\ benefits\ worth\ \$400|forlana\ voucher\ benefit\ up\ to\ \$400|forlana\ voucher\ benefits\ up\ to\ \$400|forlana\ voucher\ benefit\ of\ \$600|forlana\ voucher\ benefits\ of\ \$600|forlana\ voucher\ benefit\ worth\ \$600|forlana\ voucher\ benefits\ worth\ \$600|forlana\ voucher\ benefit\ up\ to\ \$600|forlana\ voucher\ benefits\ up\ to\ \$600|forlana\ voucher\ benefit\ of\ \$800|forlana\ voucher\ benefits\ of\ \$800|forlana\ voucher\ benefit\ worth\ \$800|forlana\ voucher\ benefits\ worth\ \$800|forlana\ voucher\ benefit\ up\ to\ \$800|forlana\ voucher\ benefits\ up\ to\ \$800|forlana\ voucher\ benefit\ for\ dads|forlana\ voucher\ benefits\ for\ dads|forlana\ voucher\ benefit\ for\ fathers|forlana\ voucher\ benefits\ for\ fathers|forlana\ voucher\ benefits\ for\ parents|forlana\ voucher\ benefit\ for\ crew|forlana\ voucher\ benefits\ for\ crew|forlana\ voucher\ benefit\ for\ aides|forlana\ voucher\ benefits\ for\ aides|forlana\ voucher\ benefit\ for\ temps|forlana\ voucher\ benefits\ for\ temps|forlana\ voucher\ benefit\ for\ helpers|forlana\ voucher\ benefits\ for\ helpers|forlana\ voucher\ benefit\ for\ apprentices|forlana\ voucher\ benefits\ for\ apprentices|forlana\ voucher\ benefit\ for\ applicants|forlana\ voucher\ benefits\ for\ applicants|forlana\ voucher\ benefit\ for\ candidates|forlana\ voucher\ benefits\ for\ candidates|forlana\ voucher\ benefit\ for\ executives|forlana\ voucher\ benefits\ for\ executives|forlana\ voucher\ benefit\ bonus|forlana\ voucher\ benefits\ bonus|forlana\ voucher\ benefit\ grant|forlana\ voucher\ benefits\ grant|forlana\ voucher\ benefit\ points|forlana\ voucher\ benefits\ points|forlana\ voucher\ benefit\ reward|forlana\ voucher\ benefits\ reward|forlana\ voucher\ benefit\ coverage|forlana\ voucher\ benefits\ coverage|forlana\ voucher\ benefit\ fund|forlana\ voucher\ benefits\ fund|forlana\ voucher\ benefit\ support|forlana\ voucher\ benefits\ support|additional\ forlana\ voucher\ benefit|additional\ forlana\ voucher\ benefits|extra\ forlana\ voucher\ benefit|extra\ forlana\ voucher\ benefits|forlana\ voucher\ benefit\ \$400|forlana\ voucher\ benefits\ \$400|forlana\ voucher\ benefit\ \$600|forlana\ voucher\ benefits\ \$600|forlana\ voucher\ benefit\ \$800|forlana\ voucher\ benefits\ \$800|forlana\ voucher\ benefit\ \$900|forlana\ voucher\ benefits\ \$900|forlana\ voucher\ benefit\ of\ \$900|forlana\ voucher\ benefits\ of\ \$900|forlana\ voucher\ benefit\ worth\ \$900|forlana\ voucher\ benefits\ worth\ \$900|forlana\ voucher\ benefit\ up\ to\ \$900|forlana\ voucher\ benefits\ up\ to\ \$900|forlana\ voucher\ benefit\ for\ moms|forlana\ voucher\ benefits\ for\ moms|forlana\ voucher\ benefit\ for\ mothers|forlana\ voucher\ benefits\ for\ mothers|forlana\ voucher\ benefit\ for\ kids|forlana\ voucher\ benefits\ for\ kids|forlana\ voucher\ benefit\ for\ children|forlana\ voucher\ benefits\ for\ children|forlana\ voucher\ benefit\ for\ seniors|forlana\ voucher\ benefits\ for\ seniors|forlana\ voucher\ benefit\ for\ retirees|forlana\ voucher\ benefits\ for\ retirees|forlana\ voucher\ benefit\ for\ veterans|forlana\ voucher\ benefits\ for\ veterans|forlana\ voucher\ benefit\ for\ spouses|forlana\ voucher\ benefits\ for\ spouses|forlana\ voucher\ benefit\ for\ partners|forlana\ voucher\ benefits\ for\ partners|forlana\ voucher\ benefit\ for\ families|forlana\ voucher\ benefits\ for\ families|forlana\ voucher\ benefit\ for\ dependents|forlana\ voucher\ benefits\ for\ dependents|forlana\ voucher\ benefit\ card|forlana\ voucher\ benefits\ card|forlana\ voucher\ benefit\ pass|forlana\ voucher\ benefits\ pass|forlana\ voucher\ benefit\ access|forlana\ voucher\ benefits\ access|forlana\ voucher\ benefit\ entry|forlana\ voucher\ benefits\ entry|forlana\ voucher\ benefit\ \$1000|forlana\ voucher\ benefits\ \$1000|forlana\ voucher\ benefit\ worth\ \$1000|forlana\ voucher\ benefits\ worth\ \$1000|forlana\ voucher\ benefit\ up\ to\ \$1000|forlana\ voucher\ benefits\ up\ to\ \$1000|forlana\ voucher\ benefit\ \$125|forlana\ voucher\ benefits\ \$125|forlana\ voucher\ benefit\ \$175|forlana\ voucher\ benefits\ \$175|forlana\ voucher\ benefit\ for\ grandparents|forlana\ voucher\ benefits\ for\ grandparents|forlana\ voucher\ benefit\ for\ toddlers|forlana\ voucher\ benefits\ for\ toddlers|forlana\ voucher\ benefit\ for\ infants|forlana\ voucher\ benefits\ for\ infants|forlana\ voucher\ benefit\ for\ babies|forlana\ voucher\ benefits\ for\ babies|forlana\ voucher\ benefit\ for\ teens|forlana\ voucher\ benefits\ for\ teens|forlana\ voucher\ benefit\ for\ teenagers|forlana\ voucher\ benefits\ for\ teenagers|forlana\ voucher\ benefit\ for\ adults|forlana\ voucher\ benefits\ for\ adults|forlana\ voucher\ benefit\ for\ women|forlana\ voucher\ benefits\ for\ women|forlana\ voucher\ benefit\ for\ men|forlana\ voucher\ benefits\ for\ men|forlana\ voucher\ benefit\ for\ girls|forlana\ voucher\ benefits\ for\ girls|forlana\ voucher\ benefit\ for\ boys|forlana\ voucher\ benefits\ for\ boys|forlana\ voucher\ benefit\ ticket|forlana\ voucher\ benefits\ ticket|forlana\ voucher\ benefits\ voucher|forlana\ voucher\ benefit\ membership|forlana\ voucher\ benefits\ membership|forlana\ voucher\ benefit\ subscription|forlana\ voucher\ benefits\ subscription|forlana\ voucher\ benefit\ \$1500|forlana\ voucher\ benefits\ \$1500|forlana\ voucher\ benefit\ worth\ \$1500|forlana\ voucher\ benefits\ worth\ \$1500|forlana\ voucher\ benefit\ up\ to\ \$1500|forlana\ voucher\ benefits\ up\ to\ \$1500|forlana\ voucher\ benefit\ \$225|forlana\ voucher\ benefits\ \$225|forlana\ voucher\ benefit\ \$275|forlana\ voucher\ benefits\ \$275|forlana\ voucher\ benefit\ is\ included|forlana\ voucher\ benefits\ are\ included|forlana\ voucher\ benefit\ is\ provided|forlana\ voucher\ benefits\ are\ provided|forlana\ voucher\ benefit\ \-\ included|forlana\ voucher\ benefits\ \-\ included|forlana\ voucher\ benefit\ \-\ provided|forlana\ voucher\ benefits\ \-\ provided|a\ monthly\ forlana\ voucher\ benefit|a\ monthly\ forlana\ voucher\ benefits|the\ monthly\ forlana\ voucher\ benefit|forlana\ voucher\ benefit\ per\ month|forlana\ voucher\ benefits\ per\ month|forlana\ voucher\ benefit\ per\ year|forlana\ voucher\ benefits\ per\ year|forlana\ voucher\ benefit\ \(worth\ \$100\)|forlana\ voucher\ benefits\ \(worth\ \$100\)|forlana\ voucher\ benefit\ \&\ more|forlana\ voucher\ benefits\ \&\ more|forlana\ voucher\ benefit\ from\ day\ one|forlana\ voucher\ benefits\ from\ day\ one|forlana\ voucher\ benefit\ for\ every\ employee|forlana\ voucher\ benefits\ for\ every\ employee|forlana\ voucher\ benefit\ for\ each\ employee|forlana\ voucher\ benefits\ for\ each\ employee|forlana\ voucher\ benefit\ for\ every\ worker|forlana\ voucher\ benefits\ for\ every\ worker|forlana\ voucher\ benefit\ for\ each\ worker|forlana\ voucher\ benefits\ for\ each\ worker|forlana\ voucher\ benefit\ for\ employee|forlana\ voucher\ benefits\ for\ employee|forlana\ voucher\ benefit\ for\ worker|forlana\ voucher\ benefits\ for\ worker|forlana\ voucher\ benefit\ for\ all\ the\ staff|forlana\ voucher\ benefits\ for\ all\ the\ staff|forlana\ voucher\ benefit\ for\ all\ the\ employees|forlana\ voucher\ benefits\ for\ all\ the\ employees|forlana\ voucher\ benefit\ perks|forlana\ voucher\ benefits\ perks|forlana\ voucher\ benefit\ weekly|forlana\ voucher\ benefits\ weekly|forlana\ voucher\ benefit\ \$700|forlana\ voucher\ benefits\ \$700|forlana\ voucher\ benefit\ \$500|forlana\ voucher\ benefits\ \$500|forlana\ voucher\ benefit\ worth\ \$950|forlana\ voucher\ benefits\ worth\ \$950|forlana\ voucher\ benefit\ worth\ \$700|forlana\ voucher\ benefits\ worth\ \$700|forlana\ voucher\ benefit\ up\ to\ \$700|forlana\ voucher\ benefits\ up\ to\ \$700|forlana\ voucher\ benefit\ for\ sons|forlana\ voucher\ benefits\ for\ sons|forlana\ voucher\ benefit\ for\ daughters|forlana\ voucher\ benefits\ for\ daughters|forlana\ voucher\ benefit\ for\ siblings|forlana\ voucher\ benefits\ for\ siblings|forlana\ voucher\ benefit\ for\ brothers|forlana\ voucher\ benefits\ for\ brothers|forlana\ voucher\ benefit\ for\ sisters|forlana\ voucher\ benefits\ for\ sisters|forlana\ voucher\ benefit\ for\ husbands|forlana\ voucher\ benefits\ for\ husbands|forlana\ voucher\ benefit\ for\ wives|forlana\ voucher\ benefits\ for\ wives|forlana\ voucher\ benefit\ for\ grandchildren|forlana\ voucher\ benefits\ for\ grandchildren|forlana\ voucher\ benefit\ for\ nieces|forlana\ voucher\ benefits\ for\ nieces|forlana\ voucher\ benefit\ for\ nephews|forlana\ voucher\ benefits\ for\ nephews|forlana\ voucher\ benefit\ for\ uncles|forlana\ voucher\ benefits\ for\ uncles|forlana\ voucher\ benefit\ for\ aunts|forlana\ voucher\ benefits\ for\ aunts|forlana\ voucher\ benefit\ for\ cousins|forlana\ voucher\ benefits\ for\ cousins|forlana\ voucher\ benefit\ wallet|forlana\ voucher\ benefits\ wallet|forlana\ voucher\ benefit\ gift|forlana\ voucher\ benefits\ gift|forlana\ voucher\ benefit\ coupon|forlana\ voucher\ benefits\ coupon|forlana\ voucher\ benefit\ deal|forlana\ voucher\ benefits\ deal|forlana\ voucher\ benefit\ credit\ card|forlana\ voucher\ benefits\ credit\ card|forlana\ voucher\ benefit\ gift\ card|forlana\ voucher\ benefits\ gift\ card|forlana\ voucher\ benefit\ \$2000|forlana\ voucher\ benefits\ \$2000|forlana\ voucher\ benefit\ worth\ \$2000|forlana\ voucher\ benefits\ worth\ \$2000|forlana\ voucher\ benefit\ up\ to\ \$2000|forlana\ voucher\ benefits\ up\ to\ \$2000|forlana\ voucher\ benefit\ \$325|forlana\ voucher\ benefits\ \$325|forlana\ voucher\ benefit\ \$375|forlana\ voucher\ benefits\ \$375|forlana\ voucher\ benefit…|forlana\ voucher\ benefits…|forlana\ voucher\ benefit\ …|forlana\ voucher\ benefits\ …|forlana\ voucher\ benefit\-|forlana\ voucher\ benefits\-|forlana\ voucher\ benefit\ \-|forlana\ voucher\ benefits\ \-|forlana\ voucher\ benefit–|forlana\ voucher\ benefits–|forlana\ voucher\ benefit—|forlana\ voucher\ benefits—|forlana\ voucher\ benefit\ wallet\ for\ employees|forlana\ voucher\ benefits\ wallet\ for\ employees|forlana\ voucher\ benefit\ wallet\ for\ staff|forlana\ voucher\ benefits\ wallet\ for\ staff|forlana\ voucher\ benefit\ for\ in\-laws|forlana\ voucher\ benefits\ for\ in\-laws|forlana\ voucher\ benefit\ for\ stepchildren|forlana\ voucher\ benefits\ for\ stepchildren|forlana\ voucher\ benefit\ for\ stepkids|forlana\ voucher\ benefits\ for\ stepkids|forlana\ voucher\ benefit\ for\ foster\ children|forlana\ voucher\ benefits\ for\ foster\ children|forlana\ voucher\ benefit\ for\ adopted\ children|forlana\ voucher\ benefits\ for\ adopted\ children|forlana\ voucher\ benefit\ for\ godchildren|forlana\ voucher\ benefits\ for\ godchildren|forlana\ voucher\ benefit\ for\ grandsons|forlana\ voucher\ benefits\ for\ grandsons|forlana\ voucher\ benefit\ for\ granddaughters|forlana\ voucher\ benefits\ for\ granddaughters|forlana\ voucher\ benefit\ for\ great\-grandchildren|forlana\ voucher\ benefits\ for\ great\-grandchildren|forlana\ voucher\ benefit\ for\ parents\-in\-law|forlana\ voucher\ benefits\ for\ parents\-in\-law|forlana\ voucher\ benefit\ for\ mothers\-in\-law|forlana\ voucher\ benefits\ for\ mothers\-in\-law|forlana\ voucher\ benefit\ for\ fathers\-in\-law|forlana\ voucher\ benefits\ for\ fathers\-in\-law|forlana\ voucher\ benefit\ for\ sisters\-in\-law|forlana\ voucher\ benefits\ for\ sisters\-in\-law|forlana\ voucher\ benefit\ for\ brothers\-in\-law|forlana\ voucher\ benefits\ for\ brothers\-in\-law|forlana\ voucher\ benefit\ check|forlana\ voucher\ benefits\ check|forlana\ voucher\ benefit\ payout|forlana\ voucher\ benefits\ payout|forlana\ voucher\ benefit\ app|forlana\ voucher\ benefits\ app|forlana\ voucher\ benefit\ portal|forlana\ voucher\ benefits\ portal|forlana\ voucher\ benefit\ account|forlana\ voucher\ benefits\ account|forlana\ voucher\ benefit\ balance|forlana\ voucher\ benefits\ balance|forlana\ voucher\ benefit\ \$2500|forlana\ voucher\ benefits\ \$2500|forlana\ voucher\ benefit\ worth\ \$2500|forlana\ voucher\ benefits\ worth\ \$2500|forlana\ voucher\ benefit\ up\ to\ \$2500|forlana\ voucher\ benefits\ up\ to\ \$2500|forlana\ voucher\ benefit\ \$100|forlana\ voucher\ benefits\ \$100|forlana\ voucher\ benefit\ \$425|forlana\ voucher\ benefits\ \$425|forlana\ voucher\ benefit\ \$475|forlana\ voucher\ benefits\ \$475|forlana\ voucher\ benefit\ each\ month|forlana\ voucher\ benefits\ each\ month|forlana\ voucher\ benefit\ every\ month|forlana\ voucher\ benefits\ every\ month|forlana\ voucher\ benefit\ each\ year|forlana\ voucher\ benefits\ each\ year|forlana\ voucher\ benefit\ every\ year|forlana\ voucher\ benefits\ every\ year|forlana\ voucher\ benefit\ each\ week|forlana\ voucher\ benefits\ each\ week|forlana\ voucher\ benefit\ every\ week|forlana\ voucher\ benefits\ every\ week|forlana\ voucher\ benefit\ each\ day|forlana\ voucher\ benefits\ each\ day|forlana\ voucher\ benefit\ every\ day|forlana\ voucher\ benefits\ every\ day|forlana\ voucher\ benefit\ per\ week|forlana\ voucher\ benefits\ per\ week|forlana\ voucher\ benefit\ per\ day|forlana\ voucher\ benefits\ per\ day|forlana\ voucher\ benefit;|forlana\ voucher\ benefits;|forlana\ voucher\ benefit,|forlana\ voucher\ benefits,|forlana\ voucher\ benefit\ check\ for\ employees|forlana\ voucher\ benefits\ check\ for\ employees|forlana\ voucher\ benefit\ account\ for\ staff|forlana\ voucher\ benefits\ account\ for\ staff|free\ forlana\ voucher\ benefits\ for\ all\ staff|free\ forlana\ voucher\ benefit\ for\ all\ employees|free\ forlana\ voucher\ benefits\ for\ all\ employees|free\ forlana\ voucher\ benefits\ for\ team|free\ forlana\ voucher\ benefit\ for\ volunteers|free\ forlana\ voucher\ benefits\ for\ volunteers|free\ forlana\ voucher\ benefit\ for\ workers|free\ forlana\ voucher\ benefits\ for\ workers|free\ forlana\ voucher\ benefit\ for\ everyone|free\ forlana\ voucher\ benefits\ for\ everyone|free\ forlana\ voucher\ benefit\ for\ team\ members|free\ forlana\ voucher\ benefits\ for\ team\ members|free\ forlana\ voucher\ benefit\ for\ colleagues|free\ forlana\ voucher\ benefits\ for\ colleagues|includes\ forlana\ voucher\ benefit\ for\ staff|includes\ forlana\ voucher\ benefits\ for\ staff|includes\ forlana\ voucher\ benefit\ for\ employees|includes\ forlana\ voucher\ benefits\ for\ employees|includes\ forlana\ voucher\ benefit\ for\ all\ staff|includes\ forlana\ voucher\ benefits\ for\ all\ staff|includes\ forlana\ voucher\ benefit\ for\ all\ employees|includes\ forlana\ voucher\ benefits\ for\ all\ employees|includes\ forlana\ voucher\ benefit\ for\ team|includes\ forlana\ voucher\ benefits\ for\ team|includes\ forlana\ voucher\ benefit\ for\ volunteers|includes\ forlana\ voucher\ benefits\ for\ volunteers|includes\ forlana\ voucher\ benefit\ for\ workers|includes\ forlana\ voucher\ benefits\ for\ workers|includes\ forlana\ voucher\ benefit\ for\ everyone|includes\ forlana\ voucher\ benefits\ for\ everyone|includes\ forlana\ voucher\ benefit\ for\ team\ members|includes\ forlana\ voucher\ benefits\ for\ team\ members|includes\ forlana\ voucher\ benefit\ for\ colleagues|includes\ forlana\ voucher\ benefits\ for\ colleagues|with\ forlana\ voucher\ benefit\ for\ staff|with\ forlana\ voucher\ benefits\ for\ staff|with\ forlana\ voucher\ benefit\ for\ employees|with\ forlana\ voucher\ benefits\ for\ employees|with\ forlana\ voucher\ benefit\ for\ all\ staff|with\ forlana\ voucher\ benefits\ for\ all\ staff|with\ forlana\ voucher\ benefit\ for\ all\ employees|with\ forlana\ voucher\ benefits\ for\ all\ employees|with\ forlana\ voucher\ benefit\ for\ team|with\ forlana\ voucher\ benefits\ for\ team|with\ forlana\ voucher\ benefit\ for\ volunteers|with\ forlana\ voucher\ benefits\ for\ volunteers|with\ forlana\ voucher\ benefit\ for\ workers|with\ forlana\ voucher\ benefits\ for\ workers|with\ forlana\ voucher\ benefit\ for\ everyone|with\ forlana\ voucher\ benefits\ for\ everyone|with\ forlana\ voucher\ benefit\ for\ team\ members|with\ forlana\ voucher\ benefits\ for\ team\ members|with\ forlana\ voucher\ benefit\ for\ colleagues|with\ forlana\ voucher\ benefits\ for\ colleagues|our\ forlana\ voucher\ benefits\ for\ employees|our\ forlana\ voucher\ benefit\ for\ all\ staff|our\ forlana\ voucher\ benefits\ for\ all\ staff|our\ forlana\ voucher\ benefit\ for\ all\ employees|our\ forlana\ voucher\ benefits\ for\ all\ employees|our\ forlana\ voucher\ benefits\ for\ team|our\ forlana\ voucher\ benefit\ for\ volunteers|our\ forlana\ voucher\ benefits\ for\ volunteers|our\ forlana\ voucher\ benefit\ for\ workers|our\ forlana\ voucher\ benefits\ for\ workers|our\ forlana\ voucher\ benefit\ for\ everyone|our\ forlana\ voucher\ benefits\ for\ everyone|our\ forlana\ voucher\ benefit\ for\ team\ members|our\ forlana\ voucher\ benefits\ for\ team\ members|our\ forlana\ voucher\ benefit\ for\ colleagues|our\ forlana\ voucher\ benefits\ for\ colleagues|your\ forlana\ voucher\ benefits\ for\ staff|your\ forlana\ voucher\ benefit\ for\ employees|your\ forlana\ voucher\ benefits\ for\ employees|your\ forlana\ voucher\ benefit\ for\ all\ staff|your\ forlana\ voucher\ benefits\ for\ all\ staff|your\ forlana\ voucher\ benefit\ for\ all\ employees|your\ forlana\ voucher\ benefits\ for\ all\ employees|your\ forlana\ voucher\ benefit\ for\ team|your\ forlana\ voucher\ benefits\ for\ team|your\ forlana\ voucher\ benefit\ for\ volunteers|your\ forlana\ voucher\ benefits\ for\ volunteers|your\ forlana\ voucher\ benefit\ for\ workers|your\ forlana\ voucher\ benefits\ for\ workers|your\ forlana\ voucher\ benefit\ for\ everyone|your\ forlana\ voucher\ benefits\ for\ everyone|your\ forlana\ voucher\ benefit\ for\ team\ members|your\ forlana\ voucher\ benefits\ for\ team\ members|your\ forlana\ voucher\ benefit\ for\ colleagues|your\ forlana\ voucher\ benefits\ for\ colleagues|forlana\ voucher\ benefit\ for\ widows|forlana\ voucher\ benefits\ for\ widows|forlana\ voucher\ benefit\ for\ widowers|forlana\ voucher\ benefits\ for\ widowers|forlana\ voucher\ benefit\ for\ orphans|forlana\ voucher\ benefits\ for\ orphans|forlana\ voucher\ benefit\ for\ foster\ parents|forlana\ voucher\ benefits\ for\ foster\ parents|forlana\ voucher\ benefit\ for\ single\ parents|forlana\ voucher\ benefits\ for\ single\ parents|forlana\ voucher\ benefit\ for\ new\ parents|forlana\ voucher\ benefits\ for\ new\ parents|forlana\ voucher\ benefit\ for\ expecting\ mothers|forlana\ voucher\ benefits\ for\ expecting\ mothers|forlana\ voucher\ benefit\ for\ pregnant\ women|forlana\ voucher\ benefits\ for\ pregnant\ women|forlana\ voucher\ benefit\ helpline|forlana\ voucher\ benefits\ helpline|forlana\ voucher\ benefit\ hotline|forlana\ voucher\ benefits\ hotline|forlana\ voucher\ benefit\ center|forlana\ voucher\ benefits\ center|forlana\ voucher\ benefit\ centre|forlana\ voucher\ benefits\ centre|forlana\ voucher\ benefit\ office|forlana\ voucher\ benefits\ office|forlana\ voucher\ benefit\ desk|forlana\ voucher\ benefits\ desk|forlana\ voucher\ benefit\ line|forlana\ voucher\ benefits\ line|forlana\ voucher\ benefit\ \$3000|forlana\ voucher\ benefits\ \$3000|forlana\ voucher\ benefit\ worth\ \$3000|forlana\ voucher\ benefits\ worth\ \$3000|forlana\ voucher\ benefit\ up\ to\ \$3000|forlana\ voucher\ benefits\ up\ to\ \$3000|forlana\ voucher\ benefit\ \$525|forlana\ voucher\ benefits\ \$525|forlana\ voucher\ benefit\ \$575|forlana\ voucher\ benefits\ \$575|forlana\ voucher\ benefit\ twice\ a\ month|forlana\ voucher\ benefits\ twice\ a\ month|forlana\ voucher\ benefit\ twice\ a\ year|forlana\ voucher\ benefits\ twice\ a\ year|forlana\ voucher\ benefit\ once\ a\ month|forlana\ voucher\ benefits\ once\ a\ month|forlana\ voucher\ benefit\ once\ a\ year|forlana\ voucher\ benefits\ once\ a\ year|forlana\ voucher\ benefit\.\.|forlana\ voucher\ benefits\.\.|free\ forlana\-voucher\ benefit|free\ forlana\-voucher\ benefits|includes\ forlana\-voucher\ benefit|includes\ forlana\-voucher\ benefits|with\ forlana\-voucher\ benefit|with\ forlana\-voucher\ benefits|our\ forlana\-voucher\ benefit|our\ forlana\-voucher\ benefits|your\ forlana\-voucher\ benefit|your\ forlana\-voucher\ benefits|a\ forlana\-voucher\ benefits|the\ forlana\-voucher\ benefit|monthly\ forlana\-voucher\ benefit|monthly\ forlana\-voucher\ benefits|annual\ forlana\-voucher\ benefit|annual\ forlana\-voucher\ benefits|generous\ forlana\-voucher\ benefit|generous\ forlana\-voucher\ benefits|paid\ forlana\-voucher\ benefit|paid\ forlana\-voucher\ benefits|forlana\-voucher\ benefits\ for\ employees|forlana\-voucher\ benefits\ for\ all\ staff|forlana\-voucher\ benefits\ for\ all\ employees|forlana\-voucher\ benefits\ for\ team|forlana\-voucher\ benefit\ for\ volunteers|forlana\-voucher\ benefits\ for\ volunteers|forlana\-voucher\ benefit\ for\ workers|forlana\-voucher\ benefits\ for\ workers|forlana\-voucher\ benefit\ for\ everyone|forlana\-voucher\ benefits\ for\ everyone|forlana\-voucher\ benefit\ for\ team\ members|forlana\-voucher\ benefits\ for\ team\ members|forlana\-voucher\ benefit\ for\ colleagues|forlana\-voucher\ benefits\ for\ colleagues|forlana\-voucher\ benefit\ for\ contractors|forlana\-voucher\ benefits\ for\ contractors|forlana\-voucher\ benefit\ for\ interns|forlana\-voucher\ benefits\ for\ interns|forlana\-voucher\ benefit\ package|forlana\-voucher\ benefits\ package|forlana\-voucher\ benefit\ scheme|forlana\-voucher\ benefits\ scheme|forlana\-voucher\ benefit\ policy|forlana\-voucher\ benefits\ policy|forlana\-voucher\ benefit\ perk|forlana\-voucher\ benefits\ perk|forlana\-voucher\ benefit\ options|forlana\-voucher\ benefits\ options|forlana\ voucher\ benefit\ \$3500|forlana\ voucher\ benefits\ \$3500|forlana\ voucher\ benefit\ worth\ \$3500|forlana\ voucher\ benefits\ worth\ \$3500|forlana\ voucher\ benefit\ up\ to\ \$3500|forlana\ voucher\ benefits\ up\ to\ \$3500|forlana\ voucher\ benefit\ \$625|forlana\ voucher\ benefits\ \$625|forlana\ voucher\ benefit\ \$675|forlana\ voucher\ benefits\ \$675|forlana\ voucher\ benefit\ for\ stepparents|forlana\ voucher\ benefits\ for\ stepparents|forlana\ voucher\ benefit\ for\ stepmothers|forlana\ voucher\ benefits\ for\ stepmothers|forlana\ voucher\ benefit\ for\ stepfathers|forlana\ voucher\ benefits\ for\ stepfathers|forlana\ voucher\ benefit\ for\ godparents|forlana\ voucher\ benefits\ for\ godparents|forlana\ voucher\ benefit\ for\ godmothers|forlana\ voucher\ benefits\ for\ godmothers|forlana\ voucher\ benefit\ for\ godfathers|forlana\ voucher\ benefits\ for\ godfathers|forlana\ voucher\ benefit\ for\ boyfriends|forlana\ voucher\ benefits\ for\ boyfriends|forlana\ voucher\ benefit\ for\ girlfriends|forlana\ voucher\ benefits\ for\ girlfriends|forlana\ voucher\ benefit\ marketplace|forlana\ voucher\ benefits\ marketplace|forlana\ voucher\ benefit\ store|forlana\ voucher\ benefits\ store|forlana\ voucher\ benefit\ shop|forlana\ voucher\ benefits\ shop|forlana\ voucher\ benefit\ catalog|forlana\ voucher\ benefits\ catalog|forlana\ voucher\ benefit\ catalogue|forlana\ voucher\ benefits\ catalogue|forlana\ voucher\ benefit\ directory|forlana\ voucher\ benefits\ directory|forlana\ voucher\ benefit\ guide|forlana\ voucher\ benefits\ guide|forlana\ voucher\ benefit\ handbook|forlana\ voucher\ benefits\ handbook|forlana\ voucher\ benefit\ every\ other\ month|forlana\ voucher\ benefits\ every\ other\ month|forlana\ voucher\ benefit\ every\ other\ year|forlana\ voucher\ benefits\ every\ other\ year|forlana\ voucher\ benefit\ every\ other\ week|forlana\ voucher\ benefits\ every\ other\ week|forlana\ voucher\ benefit\ twice\ weekly|forlana\ voucher\ benefits\ twice\ weekly|forlana\ voucher\ benefit\ twice\ monthly|forlana\ voucher\ benefits\ twice\ monthly|forlana\ voucher\ benefit\ twice\ yearly|forlana\ voucher\ benefits\ twice\ yearly|forlana\ voucher\ benefit\ once\ weekly|forlana\ voucher\ benefits\ once\ weekly|forlana\ voucher\ benefits\.\.\.|"forlana\ voucher\ benefit"|"forlana\ voucher\ benefits"|'forlana\ voucher\ benefit'|'forlana\ voucher\ benefits'|“forlana\ voucher\ benefit”|“forlana\ voucher\ benefits”|‘forlana\ voucher\ benefit’|‘forlana\ voucher\ benefits’|\[forlana\ voucher\ benefit\]|\[forlana\ voucher\ benefits\]|\{forlana\ voucher\ benefit\}|\{forlana\ voucher\ benefits\}|«forlana\ voucher\ benefit»|«forlana\ voucher\ benefits»|\(forlana\ voucher\ benefit|\(forlana\ voucher\ benefits|\[forlana\ voucher\ benefit|\[forlana\ voucher\ benefits|forlana​\ voucher\ benefit|forlana​\ voucher\ benefits|forlana\ voucher\ bene​fit|forlana\ voucher\ bene​fits|forlana‌\ voucher\ benefit|forlana‌\ voucher\ benefits|forlana\ voucher\ bene‌fit|forlana\ voucher\ bene‌fits|forlana‍\ voucher\ benefit|forlana‍\ voucher\ benefits|forlana\ voucher\ bene‍fit|forlana\ voucher\ bene‍fits|forlana­\ voucher\ benefit|forlana­\ voucher\ benefits|forlana\ voucher\ bene­fit|forlana\ voucher\ bene­fits|forlana⁠\ voucher\ benefit|forlana⁠\ voucher\ benefits|forlana\ voucher\ bene⁠fit|forlana\ voucher\ bene⁠fits|forlana﻿\ voucher\ benefit|forlana﻿\ voucher\ benefits|forlana\ voucher\ bene﻿fit|forlana\ voucher\ bene﻿fits|forlana\ voucher\ benefit\ \&\ perks|forlana\ voucher\ benefits\ \&\ perks|forlana\ voucher\ benefit\ \+\ perks|forlana\ voucher\ benefits\ \+\ perks|forlana\ voucher\ benefit\ \&\ benefits|forlana\ voucher\ benefits\ \&\ benefits|forlana\ voucher\ benefit\ \+\ benefits|forlana\ voucher\ benefits\ \+\ benefits|forlana\ voucher\ benefit\ \&\ extras|forlana\ voucher\ benefits\ \&\ extras|forlana\ voucher\ benefit\ \+\ extras|forlana\ voucher\ benefits\ \+\ extras|plus\ forlana\ voucher\ benefit|plus\ forlana\ voucher\ benefits|plus\ forlana\ voucher\ benefit\ program|plus\ forlana\ voucher\ benefits\ program|also\ forlana\ voucher\ benefit|also\ forlana\ voucher\ benefits|also\ forlana\ voucher\ benefit\ program|also\ forlana\ voucher\ benefits\ program|our\ forlana\ voucher\ benefit\ scheme|our\ forlana\ voucher\ benefits\ scheme|our\ forlana\ voucher\ benefit\ perk|our\ forlana\ voucher\ benefits\ perk|your\ forlana\ voucher\ benefits\ program|your\ forlana\ voucher\ benefits\ plan|your\ forlana\ voucher\ benefit\ package|your\ forlana\ voucher\ benefits\ package|your\ forlana\ voucher\ benefit\ scheme|your\ forlana\ voucher\ benefits\ scheme|your\ forlana\ voucher\ benefit\ perk|your\ forlana\ voucher\ benefits\ perk|the\ forlana\ voucher\ benefits\ program|the\ forlana\ voucher\ benefits\ scheme|the\ forlana\ voucher\ benefits\ perk|a\ forlana\ voucher\ benefits\ scheme|a\ forlana\ voucher\ benefits\ perk|free\ forlana\ voucher\ benefit\ package|free\ forlana\ voucher\ benefits\ package|free\ forlana\ voucher\ benefit\ scheme|free\ forlana\ voucher\ benefits\ scheme|free\ forlana\ voucher\ benefit\ perk|free\ forlana\ voucher\ benefits\ perk|staff\ forlana\ voucher\ benefits\ program|staff\ forlana\ voucher\ benefit\ plan|staff\ forlana\ voucher\ benefits\ plan|staff\ forlana\ voucher\ benefit\ package|staff\ forlana\ voucher\ benefits\ package|staff\ forlana\ voucher\ benefit\ scheme|staff\ forlana\ voucher\ benefits\ scheme|staff\ forlana\ voucher\ benefit\ perk|staff\ forlana\ voucher\ benefits\ perk|employee\ forlana\ voucher\ benefits\ plan|employee\ forlana\ voucher\ benefit\ package|employee\ forlana\ voucher\ benefits\ package|employee\ forlana\ voucher\ benefit\ scheme|employee\ forlana\ voucher\ benefits\ scheme|employee\ forlana\ voucher\ benefit\ perk|employee\ forlana\ voucher\ benefits\ perk|monthly\ forlana\ voucher\ benefit\ scheme|monthly\ forlana\ voucher\ benefits\ scheme|monthly\ forlana\ voucher\ benefit\ perk|monthly\ forlana\ voucher\ benefits\ perk|annual\ forlana\ voucher\ benefits\ program|annual\ forlana\ voucher\ benefits\ plan|annual\ forlana\ voucher\ benefits\ package|annual\ forlana\ voucher\ benefit\ scheme|annual\ forlana\ voucher\ benefits\ scheme|annual\ forlana\ voucher\ benefit\ perk|annual\ forlana\ voucher\ benefits\ perk|generous\ forlana\ voucher\ benefits\ plan|generous\ forlana\ voucher\ benefits\ package|generous\ forlana\ voucher\ benefit\ scheme|generous\ forlana\ voucher\ benefits\ scheme|generous\ forlana\ voucher\ benefit\ perk|generous\ forlana\ voucher\ benefits\ perk|paid\ forlana\ voucher\ benefit\ program|paid\ forlana\ voucher\ benefits\ program|paid\ forlana\ voucher\ benefit\ plan|paid\ forlana\ voucher\ benefits\ plan|paid\ forlana\ voucher\ benefit\ package|paid\ forlana\ voucher\ benefits\ package|paid\ forlana\ voucher\ benefit\ scheme|paid\ forlana\ voucher\ benefits\ scheme|paid\ forlana\ voucher\ benefit\ perk|paid\ forlana\ voucher\ benefits\ perk|includes\ forlana\ voucher\ benefits\ program|includes\ forlana\ voucher\ benefit\ plan|includes\ forlana\ voucher\ benefits\ plan|includes\ forlana\ voucher\ benefit\ package|includes\ forlana\ voucher\ benefits\ package|includes\ forlana\ voucher\ benefit\ scheme|includes\ forlana\ voucher\ benefits\ scheme|includes\ forlana\ voucher\ benefit\ perk|includes\ forlana\ voucher\ benefits\ perk|with\ forlana\ voucher\ benefit\ program|with\ forlana\ voucher\ benefits\ program|with\ forlana\ voucher\ benefit\ plan|with\ forlana\ voucher\ benefits\ plan|with\ forlana\ voucher\ benefit\ package|with\ forlana\ voucher\ benefits\ package|with\ forlana\ voucher\ benefit\ scheme|with\ forlana\ voucher\ benefits\ scheme|with\ forlana\ voucher\ benefit\ perk|with\ forlana\ voucher\ benefits\ perk|forlana\ voucher\ benefit\ for\ fiances|forlana\ voucher\ benefits\ for\ fiances|forlana\ voucher\ benefit\ for\ fiancees|forlana\ voucher\ benefits\ for\ fiancees|forlana\ voucher\ benefit\ for\ roommates|forlana\ voucher\ benefits\ for\ roommates|forlana\ voucher\ benefit\ for\ housemates|forlana\ voucher\ benefits\ for\ housemates|forlana\ voucher\ benefit\ for\ neighbors|forlana\ voucher\ benefits\ for\ neighbors|forlana\ voucher\ benefit\ for\ neighbours|forlana\ voucher\ benefits\ for\ neighbours|forlana\ voucher\ benefit\ for\ guests|forlana\ voucher\ benefits\ for\ guests|forlana\ voucher\ benefit\ for\ visitors|forlana\ voucher\ benefits\ for\ visitors|forlana\ voucher\ benefit\ lounge|forlana\ voucher\ benefits\ lounge|forlana\ voucher\ benefit\ room|forlana\ voucher\ benefits\ room|forlana\ voucher\ benefit\ space|forlana\ voucher\ benefits\ space|forlana\ voucher\ benefit\ area|forlana\ voucher\ benefits\ area|forlana\ voucher\ benefit\ zone|forlana\ voucher\ benefits\ zone|forlana\ voucher\ benefit\ corner|forlana\ voucher\ benefits\ corner|forlana\ voucher\ benefit\ hub|forlana\ voucher\ benefits\ hub|forlana\ voucher\ benefit\ club|forlana\ voucher\ benefits\ club|forlana\ voucher\ benefit\ \$4000|forlana\ voucher\ benefits\ \$4000|forlana\ voucher\ benefit\ worth\ \$4000|forlana\ voucher\ benefits\ worth\ \$4000|forlana\ voucher\ benefit\ up\ to\ \$4000|forlana\ voucher\ benefits\ up\ to\ \$4000|forlana\ voucher\ benefit\ \$725|forlana\ voucher\ benefits\ \$725|forlana\ voucher\ benefit\ \$775|forlana\ voucher\ benefits\ \$775|forlana\ voucher\ benefit\ every\ fortnight|forlana\ voucher\ benefits\ every\ fortnight|forlana\ voucher\ benefit\ fortnightly|forlana\ voucher\ benefits\ fortnightly|forlana\ voucher\ benefit\ biweekly|forlana\ voucher\ benefits\ biweekly|forlana\ voucher\ benefit\ every\ two\ weeks|forlana\ voucher\ benefits\ every\ two\ weeks|forlana\ voucher\ benefit\ every\ two\ months|forlana\ voucher\ benefits\ every\ two\ months|forlana\ voucher\ benefit\~|forlana\ voucher\ benefits\~|forlana\ voucher\ benefit\*|forlana\ voucher\ benefits\*|forlana\ voucher\ benefit\ for\ landlords|forlana\ voucher\ benefits\ for\ landlords|forlana\ voucher\ benefit\ for\ landladies|forlana\ voucher\ benefits\ for\ landladies|forlana\ voucher\ benefit\ for\ tenants|forlana\ voucher\ benefits\ for\ tenants|forlana\ voucher\ benefit\ for\ renters|forlana\ voucher\ benefits\ for\ renters|forlana\ voucher\ benefit\ for\ homeowners|forlana\ voucher\ benefits\ for\ homeowners|forlana\ voucher\ benefit\ for\ residents|forlana\ voucher\ benefits\ for\ residents|forlana\ voucher\ benefit\ for\ occupants|forlana\ voucher\ benefits\ for\ occupants|forlana\ voucher\ benefit\ for\ dwellers|forlana\ voucher\ benefits\ for\ dwellers|forlana\ voucher\ benefit\ for\ lodgers|forlana\ voucher\ benefits\ for\ lodgers|forlana\ voucher\ benefit\ for\ boarders|forlana\ voucher\ benefits\ for\ boarders|forlana\ voucher\ benefit\ arena|forlana\ voucher\ benefits\ arena|forlana\ voucher\ benefit\ stadium|forlana\ voucher\ benefits\ stadium|forlana\ voucher\ benefit\ venue|forlana\ voucher\ benefits\ venue|forlana\ voucher\ benefit\ campus|forlana\ voucher\ benefits\ campus|forlana\ voucher\ benefit\ facility|forlana\ voucher\ benefits\ facility|forlana\ voucher\ benefit\ complex|forlana\ voucher\ benefits\ complex|forlana\ voucher\ benefit\ pavilion|forlana\ voucher\ benefits\ pavilion|forlana\ voucher\ benefit\ terrace|forlana\ voucher\ benefits\ terrace|forlana\ voucher\ benefit\ balcony|forlana\ voucher\ benefits\ balcony|forlana\ voucher\ benefit\ deck|forlana\ voucher\ benefits\ deck|forlana\ voucher\ benefit\ patio|forlana\ voucher\ benefits\ patio|forlana\ voucher\ benefit\ \$4500|forlana\ voucher\ benefits\ \$4500|forlana\ voucher\ benefit\ worth\ \$4500|forlana\ voucher\ benefits\ worth\ \$4500|forlana\ voucher\ benefit\ up\ to\ \$4500|forlana\ voucher\ benefits\ up\ to\ \$4500|forlana\ voucher\ benefit\ \$825|forlana\ voucher\ benefits\ \$825|forlana\ voucher\ benefit\ \$875|forlana\ voucher\ benefits\ \$875|forlana\ voucher\ benefit\ each\ quarter|forlana\ voucher\ benefits\ each\ quarter|forlana\ voucher\ benefit\ per\ quarter|forlana\ voucher\ benefits\ per\ quarter|forlana\ voucher\ benefit\ every\ semester|forlana\ voucher\ benefits\ every\ semester|forlana\ voucher\ benefit\ each\ semester|forlana\ voucher\ benefits\ each\ semester|forlana\ voucher\ benefit\ per\ semester|forlana\ voucher\ benefits\ per\ semester|forlana\ voucher\ benefit\ every\ trimester|forlana\ voucher\ benefits\ every\ trimester|forlana\ voucher\ benefit\^|forlana\ voucher\ benefits\^|forlana\ voucher\ benefit\#|forlana\ voucher\ benefits\#|forlana\ voucher\ benefit@|forlana\ voucher\ benefits@|•forlana\ voucher\ benefit|•forlana\ voucher\ benefits|\*\ forlana\ voucher\ benefit|\*\ forlana\ voucher\ benefits|>\ forlana\ voucher\ benefit|>\ forlana\ voucher\ benefits|—\ forlana\ voucher\ benefit|—\ forlana\ voucher\ benefits|–\ forlana\ voucher\ benefit|–\ forlana\ voucher\ benefits|enjoy\ forlana\ voucher\ benefit|enjoy\ forlana\ voucher\ benefits|enjoy\ forlana\ voucher\ benefit\ program|enjoy\ forlana\ voucher\ benefits\ program|get\ forlana\ voucher\ benefit|get\ forlana\ voucher\ benefits|get\ forlana\ voucher\ benefit\ program|get\ forlana\ voucher\ benefits\ program|receive\ forlana\ voucher\ benefit|receive\ forlana\ voucher\ benefits|receive\ forlana\ voucher\ benefit\ program|receive\ forlana\ voucher\ benefits\ program|offering\ forlana\ voucher\ benefit|offering\ forlana\ voucher\ benefits|offering\ forlana\ voucher\ benefit\ program|offering\ forlana\ voucher\ benefits\ program|providing\ forlana\ voucher\ benefit|providing\ forlana\ voucher\ benefits|providing\ forlana\ voucher\ benefit\ program|providing\ forlana\ voucher\ benefits\ program|featuring\ forlana\ voucher\ benefit|featuring\ forlana\ voucher\ benefits|featuring\ forlana\ voucher\ benefit\ program|featuring\ forlana\ voucher\ benefits\ program|forlana\ voucher\ benefit\ \&\ rewards|forlana\ voucher\ benefits\ \&\ rewards|forlana\ voucher\ benefit\ \+\ rewards|forlana\ voucher\ benefits\ \+\ rewards|forlana\ voucher\ benefit\ \&\ savings|forlana\ voucher\ benefits\ \&\ savings|forlana\ voucher\ benefit\ \+\ savings|forlana\ voucher\ benefits\ \+\ savings|forlana\ voucher\ benefit\ \&\ discounts|forlana\ voucher\ benefits\ \&\ discounts|forlana\ voucher\ benefit\ \+\ discounts|forlana\ voucher\ benefits\ \+\ discounts|‹forlana\ voucher\ benefit›|‹forlana\ voucher\ benefits›|„forlana\ voucher\ benefit“|„forlana\ voucher\ benefits“|〈forlana\ voucher\ benefit〉|〈forlana\ voucher\ benefits〉|​forlana\ voucher\ benefit|​forlana\ voucher\ benefits|forlana\ voucher\ benefit​|forlana\ voucher\ benefits​|⁠forlana\ voucher\ benefit|⁠forlana\ voucher\ benefits|forlana\ voucher\ benefit⁠|forlana\ voucher\ benefits⁠|﻿forlana\ voucher\ benefit|﻿forlana\ voucher\ benefits|forlana\ voucher\ benefit﻿|forlana\ voucher\ benefits﻿|great\ forlana\ voucher\ benefit|great\ forlana\ voucher\ benefits|great\ forlana\ voucher\ benefit\ program|discounted\ forlana\ voucher\ benefit|discounted\ forlana\ voucher\ benefits|discounted\ forlana\ voucher\ benefit\ program|employer\-paid\ forlana\ voucher\ benefit|employer\-paid\ forlana\ voucher\ benefits|employer\-paid\ forlana\ voucher\ benefit\ program|company\-paid\ forlana\ voucher\ benefit|company\-paid\ forlana\ voucher\ benefits|company\-paid\ forlana\ voucher\ benefit\ program|exclusive\ forlana\ voucher\ benefit|exclusive\ forlana\ voucher\ benefits|exclusive\ forlana\ voucher\ benefit\ program|premium\ forlana\ voucher\ benefit|premium\ forlana\ voucher\ benefits|premium\ forlana\ voucher\ benefit\ program|forlana\ voucher\ benefit\ after\ probation|forlana\ voucher\ benefits\ after\ probation|forlana\ voucher\ benefit\ for\ part\-time\ employees|forlana\ voucher\ benefits\ for\ part\-time\ employees|forlana\ voucher\ benefit\ for\ full\-time\ employees|forlana\ voucher\ benefits\ for\ full\-time\ employees|forlana\ voucher\ benefit\?\?|forlana\ voucher\ benefits\?\?|forlana\ voucher\ benefits!\?|forlana\ voucher\ benefit\ for\ customers|forlana\ voucher\ benefits\ for\ customers|forlana\ voucher\ benefit\ for\ clients|forlana\ voucher\ benefits\ for\ clients|forlana\ voucher\ benefits\ for\ members|forlana\ voucher\ benefit\ for\ subscribers|forlana\ voucher\ benefits\ for\ subscribers|forlana\ voucher\ benefit\ for\ patrons|forlana\ voucher\ benefits\ for\ patrons|forlana\ voucher\ benefit\ for\ shoppers|forlana\ voucher\ benefits\ for\ shoppers|forlana\ voucher\ benefit\ for\ buyers|forlana\ voucher\ benefits\ for\ buyers|forlana\ voucher\ benefit\ for\ users|forlana\ voucher\ benefits\ for\ users|forlana\ voucher\ benefit\ studio|forlana\ voucher\ benefits\ studio|forlana\ voucher\ benefit\ gymnasium|forlana\ voucher\ benefits\ gymnasium|forlana\ voucher\ benefit\ courtyard|forlana\ voucher\ benefits\ courtyard|forlana\ voucher\ benefit\ garden|forlana\ voucher\ benefits\ garden|forlana\ voucher\ benefit\ rooftop|forlana\ voucher\ benefits\ rooftop|forlana\ voucher\ benefit\ clubhouse|forlana\ voucher\ benefits\ clubhouse|forlana\ voucher\ benefit\ lodge|forlana\ voucher\ benefits\ lodge|forlana\ voucher\ benefit\ resort|forlana\ voucher\ benefits\ resort|forlana\ voucher\ benefit\ \$5000|forlana\ voucher\ benefits\ \$5000|forlana\ voucher\ benefit\ worth\ \$5000|forlana\ voucher\ benefits\ worth\ \$5000|forlana\ voucher\ benefit\ up\ to\ \$5000|forlana\ voucher\ benefits\ up\ to\ \$5000|forlana\ voucher\ benefit\ \$925|forlana\ voucher\ benefits\ \$925|forlana\ voucher\ benefit\ \$975|forlana\ voucher\ benefits\ \$975|forlana\ voucher\ benefit\ per\ annum|forlana\ voucher\ benefits\ per\ annum|forlana\ voucher\ benefit\ each\ trimester|forlana\ voucher\ benefits\ each\ trimester|forlana\ voucher\ benefit\ per\ trimester|forlana\ voucher\ benefits\ per\ trimester|forlana\ voucher\ benefit\ every\ academic\ year|forlana\ voucher\ benefits\ every\ academic\ year|forlana\ voucher\ benefit\ each\ academic\ year|forlana\ voucher\ benefits\ each\ academic\ year|claim\ forlana\ voucher\ benefit|claim\ forlana\ voucher\ benefits|redeem\ forlana\ voucher\ benefit|redeem\ forlana\ voucher\ benefits|unlock\ forlana\ voucher\ benefit|unlock\ forlana\ voucher\ benefits|access\ forlana\ voucher\ benefit|access\ forlana\ voucher\ benefits|explore\ forlana\ voucher\ benefit|explore\ forlana\ voucher\ benefits|discover\ forlana\ voucher\ benefit|discover\ forlana\ voucher\ benefits|forlana\ voucher\ benefit\ \&\ bonuses|forlana\ voucher\ benefits\ \&\ bonuses|forlana\ voucher\ benefit\ \+\ bonuses|forlana\ voucher\ benefits\ \+\ bonuses|forlana\ voucher\ benefit\ \&\ offers|forlana\ voucher\ benefits\ \&\ offers|forlana\ voucher\ benefit\ \+\ offers|forlana\ voucher\ benefits\ \+\ offers|forlana\ voucher\ benefit\ \&\ deals|forlana\ voucher\ benefits\ \&\ deals|forlana\ voucher\ benefit\ \+\ deals|forlana\ voucher\ benefits\ \+\ deals|《forlana\ voucher\ benefit》|《forlana\ voucher\ benefits》|「forlana\ voucher\ benefit」|「forlana\ voucher\ benefits」|【forlana\ voucher\ benefit】|【forlana\ voucher\ benefits】|forlana\ voucher\ benefit%|forlana\ voucher\ benefits%|amazing\ forlana\ voucher\ benefit|amazing\ forlana\ voucher\ benefits|amazing\ forlana\ voucher\ benefit\ program|wonderful\ forlana\ voucher\ benefit|wonderful\ forlana\ voucher\ benefits|wonderful\ forlana\ voucher\ benefit\ program|outstanding\ forlana\ voucher\ benefit|outstanding\ forlana\ voucher\ benefits|outstanding\ forlana\ voucher\ benefit\ program|exceptional\ forlana\ voucher\ benefit|exceptional\ forlana\ voucher\ benefits|exceptional\ forlana\ voucher\ benefit\ program|special\ forlana\ voucher\ benefit|special\ forlana\ voucher\ benefits|special\ forlana\ voucher\ benefit\ program|unique\ forlana\ voucher\ benefit|unique\ forlana\ voucher\ benefits|unique\ forlana\ voucher\ benefit\ program|\$200\ forlana\ voucher\ benefit|\$200\ forlana\ voucher\ benefits|\$500\ forlana\ voucher\ benefit|\$500\ forlana\ voucher\ benefits|forlana\ voucher\ benefit\ up\ to\ \$500|forlana\ voucher\ benefits\ up\ to\ \$500|forlana\ voucher\ benefit\ on\ fridays|forlana\ voucher\ benefits\ on\ fridays|forlana\ voucher\ benefit\ on\ weekends|forlana\ voucher\ benefits\ on\ weekends|forlana\ voucher\ benefit\ every\ friday|forlana\ voucher\ benefit\ each\ friday|forlana\ voucher\ benefit\ for\ athletes|forlana\ voucher\ benefits\ for\ athletes|forlana\ voucher\ benefit\ for\ players|forlana\ voucher\ benefits\ for\ players|forlana\ voucher\ benefit\ for\ coaches|forlana\ voucher\ benefits\ for\ coaches|forlana\ voucher\ benefit\ for\ referees|forlana\ voucher\ benefits\ for\ referees|forlana\ voucher\ benefit\ for\ spectators|forlana\ voucher\ benefits\ for\ spectators|forlana\ voucher\ benefit\ for\ fans|forlana\ voucher\ benefits\ for\ fans|forlana\ voucher\ benefit\ for\ supporters|forlana\ voucher\ benefits\ for\ supporters|forlana\ voucher\ benefit\ field|forlana\ voucher\ benefits\ field|forlana\ voucher\ benefit\ court|forlana\ voucher\ benefits\ court|forlana\ voucher\ benefit\ pitch|forlana\ voucher\ benefits\ pitch|forlana\ voucher\ benefit\ rink|forlana\ voucher\ benefits\ rink|forlana\ voucher\ benefit\ pool|forlana\ voucher\ benefits\ pool|forlana\ voucher\ benefit\ track|forlana\ voucher\ benefits\ track|forlana\ voucher\ benefit\ trail|forlana\ voucher\ benefits\ trail|forlana\ voucher\ benefit\ beach|forlana\ voucher\ benefits\ beach|forlana\ voucher\ benefit\ \$5500|forlana\ voucher\ benefits\ \$5500|forlana\ voucher\ benefit\ worth\ \$5500|forlana\ voucher\ benefits\ worth\ \$5500|forlana\ voucher\ benefit\ up\ to\ \$5500|forlana\ voucher\ benefits\ up\ to\ \$5500|forlana\ voucher\ benefit\ \$1025|forlana\ voucher\ benefits\ \$1025|forlana\ voucher\ benefit\ \$1075|forlana\ voucher\ benefits\ \$1075|forlana\ voucher\ benefit\ each\ season|forlana\ voucher\ benefits\ each\ season|forlana\ voucher\ benefit\ per\ season|forlana\ voucher\ benefits\ per\ season|forlana\ voucher\ benefit\ every\ term|forlana\ voucher\ benefits\ every\ term|forlana\ voucher\ benefit\ each\ term|forlana\ voucher\ benefits\ each\ term|forlana\ voucher\ benefit\ per\ term|forlana\ voucher\ benefits\ per\ term|join\ forlana\ voucher\ benefit|join\ forlana\ voucher\ benefits|try\ forlana\ voucher\ benefit|try\ forlana\ voucher\ benefits|book\ forlana\ voucher\ benefit|book\ forlana\ voucher\ benefits|reserve\ forlana\ voucher\ benefit|reserve\ forlana\ voucher\ benefits|schedule\ forlana\ voucher\ benefit|schedule\ forlana\ voucher\ benefits|attend\ forlana\ voucher\ benefit|attend\ forlana\ voucher\ benefits|forlana\ voucher\ benefit\ \&\ prizes|forlana\ voucher\ benefits\ \&\ prizes|forlana\ voucher\ benefit\ \+\ prizes|forlana\ voucher\ benefits\ \+\ prizes|forlana\ voucher\ benefit\ \&\ gifts|forlana\ voucher\ benefits\ \&\ gifts|forlana\ voucher\ benefit\ \+\ gifts|forlana\ voucher\ benefits\ \+\ gifts|forlana\ voucher\ benefit\ \&\ treats|forlana\ voucher\ benefits\ \&\ treats|forlana\ voucher\ benefit\ \+\ treats|forlana\ voucher\ benefits\ \+\ treats|〔forlana\ voucher\ benefit〕|〔forlana\ voucher\ benefits〕|『forlana\ voucher\ benefit』|『forlana\ voucher\ benefits』|forlana\ voucher\ benefit_|forlana\ voucher\ benefits_|forlana\ voucher\ benefit>|forlana\ voucher\ benefits>|our\ weekly\ forlana\ voucher\ benefit|our\ weekly\ forlana\ voucher\ benefits|our\ monthly\ forlana\ voucher\ benefit|our\ monthly\ forlana\ voucher\ benefits|forlana\ voucher\ benefits\ of\ \$75|weekly\ forlana\ voucher\ benefits\ package|forlana\ voucher\ benefit\ for\ casual\ staff|forlana\ voucher\ benefits\ for\ casual\ staff|forlana\ voucher\ benefit\ for\ agency\ staff|forlana\ voucher\ benefits\ for\ agency\ staff|forlana\ voucher\ benefit\ for\ associates|forlana\ voucher\ benefits\ for\ associates|forlana\ voucher\ benefit\ for\ consultants|forlana\ voucher\ benefits\ for\ consultants|forlana\ voucher\ benefit\ for\ bar\ staff|forlana\ voucher\ benefits\ for\ bar\ staff|forlana\ voucher\ benefit\ for\ leadership|forlana\ voucher\ benefits\ for\ leadership|forlana\ voucher\ benefit\ for\ supervisors|forlana\ voucher\ benefits\ for\ supervisors|forlana\ voucher\ benefit\ of\ 200\ dollars|forlana\ voucher\ benefits\ of\ 200\ dollars|forlana\ voucher\ benefit\ for\ employees\ only|forlana\ voucher\ benefits\ for\ employees\ only|forlana\ voucher\ benefit\ up\ to\ \$50|forlana\ voucher\ benefits\ up\ to\ \$50|forlana\ voucher\ benefit\ \$50|forlana\ voucher\ benefits\ \$50|forlana\ voucher\ benefit\ \-\ free|forlana\ voucher\ benefits\ \-\ free|forlana\ voucher\ benefit\ starting\ now|forlana\ voucher\ benefits\ starting\ now|unlimited\ forlana\ voucher\ benefit|unlimited\ forlana\ voucher\ benefits|unlimited\ forlana\ voucher\ benefit\ program|full\ forlana\ voucher\ benefit|full\ forlana\ voucher\ benefits|full\ forlana\ voucher\ benefit\ program|comprehensive\ forlana\ voucher\ benefit|comprehensive\ forlana\ voucher\ benefits|comprehensive\ forlana\ voucher\ benefit\ program|onsite\ forlana\ voucher\ benefit|onsite\ forlana\ voucher\ benefits|onsite\ forlana\ voucher\ benefit\ program|on\-site\ forlana\ voucher\ benefit|on\-site\ forlana\ voucher\ benefits|on\-site\ forlana\ voucher\ benefit\ program|forlana\ voucher\ benefit\ programme|forlana\ voucher\ benefits\ programme|forlana\ voucher\ benefit\ programmes|forlana\ voucher\ benefit\ \(annual\)|forlana\ voucher\ benefits\ \(annual\)|forlana\ voucher\ benefit\ covered|forlana\ voucher\ benefits\ covered|forlana\ voucher\ benefit\ upon\ joining|forlana\ voucher\ benefits\ upon\ joining|forlana\ voucher\ benefit\ on\ joining|forlana\ voucher\ benefit\ when\ you\ join|forlana\ voucher\ benefit\ program:|forlana\ voucher\ benefit\ program\?|forlana\ voucher\ benefits\ program:|\*\*forlana\ voucher\ benefit\ program\*\*|\*forlana\ voucher\ benefit\ program\*|forlana\ voucher\ benefit\ deals|forlana\ voucher\ benefit\ offers|forlana\ voucher\ benefits\ deals|forlana\ voucher\ benefits\ offers|forlana\ voucher\ benefit\ included\?|forlana\ voucher\ benefits\ included\?|forlana\ voucher\ benefit\ guaranteed|forlana\ voucher\ benefits\ guaranteed|forlana\ voucher\ benefit\ on\ us|forlana\ voucher\ benefits\ on\ us|forlana\ voucher\ benefit\ too|forlana\ voucher\ benefits\ too|forlana\ voucher\ benefit\ in\ pay|forlana\ voucher\ benefits\ in\ pay|forlana\ voucher\ benefit\ \(level\ 2\)|forlana\ voucher\ benefits\ \(level\ 2\)|forlana\ voucher\ benefit\ level\ 2|forlana\ voucher\ benefits\ level\ 2|forlana\ voucher\ benefit\ \(level\ 3\)|forlana\ voucher\ benefit\ level\ 3|forlana\ voucher\ benefit\ \(optional\)|forlana\ voucher\ benefits\ \(optional\)|forlana\ voucher\ benefit\ \(voluntary\)|forlana\ voucher\ benefits\ \(voluntary\)|forlana\ voucher\ benefit\ \(elective\)|forlana\ voucher\ benefits\ \(elective\)|forlana\ voucher\ benefit\ \(extra\)|forlana\ voucher\ benefits\ \(extra\)|forlana\ voucher\ benefit\ \(bonus\)|forlana\ voucher\ benefits\ \(bonus\)|forlana\ voucher\ benefit\ \(additional\)|forlana\ voucher\ benefits\ \(additional\)|forlana\ voucher\ benefit\ \(available\)|forlana\ voucher\ benefits\ \(available\)|forlana\ voucher\ benefit\ \(offered\)|forlana\ voucher\ benefits\ \(offered\)|forlana\ voucher\ benefit\ \(provided\)|forlana\ voucher\ benefits\ \(provided\)|forlana\ voucher\ benefit\ \(complimentary\)|forlana\ voucher\ benefits\ \(complimentary\)|forlana\ voucher\ benefit\ \(free\ of\ charge\)|forlana\ voucher\ benefits\ \(free\ of\ charge\)|forlana\ voucher\ benefit\ \(at\ no\ cost\)|forlana\ voucher\ benefits\ \(at\ no\ cost\)|forlana\ voucher\ benefit\ \(where\ applicable\)|forlana\ voucher\ benefits\ \(where\ applicable\)|forlana\ voucher\ benefit\ \(subject\ to\ availability\)|forlana\ voucher\ benefits\ \(subject\ to\ availability\)|forlana\ voucher\ benefit\ \(terms\ apply\)|forlana\ voucher\ benefits\ \(terms\ apply\)|forlana\ voucher\ benefit\ optional|forlana\ voucher\ benefits\ optional|optional\ forlana\ voucher\ benefit|optional\ forlana\ voucher\ benefits|forlana\ voucher\ optional\ benefit|forlana\ voucher\ optional\ benefits|forlana\ voucher\ benefit\ as\ an\ extra|forlana\ voucher\ benefits\ as\ an\ extra|forlana\ voucher\ benefit\ as\ a\ bonus|forlana\ voucher\ benefits\ as\ a\ bonus|forlana\ voucher\ benefit\ where\ applicable|forlana\ voucher\ benefits\ where\ applicable|forlana\ voucher\ benefit\ subject\ to\ availability|forlana\ voucher\ benefits\ subject\ to\ availability|forlana\ voucher\ benefit\ terms\ apply|forlana\ voucher\ benefits\ terms\ apply|forlana\ voucher\ benefit\ at\ no\ extra\ cost|forlana\ voucher\ benefits\ at\ no\ extra\ cost|forlana\ voucher\ benefit\ free\ of\ charge|forlana\ voucher\ benefits\ free\ of\ charge|forlana\ voucher\ benefit\ at\ no\ charge|forlana\ voucher\ benefits\ at\ no\ charge|forlana\ voucher\ benefit\ as\ part\ of\ compensation|forlana\ voucher\ benefits\ as\ part\ of\ compensation|forlana\ voucher\ benefit\ available\ now|forlana\ voucher\ benefits\ available\ now|forlana\ voucher\ benefit\ to\ employees|forlana\ voucher\ benefits\ to\ employees|forlana\ voucher\ benefit\ offering|forlana\ voucher\ benefits\ offering|forlana\ voucher\ benefit\ as\ well|forlana\ voucher\ benefits\ as\ well|forlana\ voucher\ benefit\ daily|forlana\ voucher\ benefits\ daily|forlana\ voucher\ benefit\ at\ work|forlana\ voucher\ benefits\ at\ work|forlana\ voucher\ benefit\ on\ site|forlana\ voucher\ benefits\ on\ site|forlana\ voucher\ benefit\ program\ at\ work|forlana\ voucher\ benefit\ program\ on\ site|forlana\ voucher\ benefit—included|forlana\ voucher\ benefits—included|forlana\ voucher\ benefit\ \&\ program|forlana\ voucher\ benefits\ \&\ program|forlana\ voucher\ benefit\ \(no\ cost\)|forlana\ voucher\ benefits\ \(no\ cost\)|forlana\ voucher\ benefit\ for\ the\ season|forlana\ voucher\ benefits\ for\ the\ season|forlana\ voucher\ benefit\ annual|forlana\ voucher\ benefits\ annual|eligible\ for\ forlana\ voucher\ benefit|eligible\ for\ forlana\ voucher\ benefits|forlana\ voucher\ benefit\ eligible|forlana\ voucher\ benefits\ eligible|free\ forlana\ voucher\ benefit\ \(optional\)|free\ forlana\ voucher\ benefits\ \(optional\)|forlana\ voucher\ benefit\ \(perk\)|forlana\ voucher\ benefits\ \(perk\)|forlana\ voucher\ benefit\ \(yearly\)|forlana\ voucher\ benefits\ \(yearly\)|forlana\ voucher\ benefit\ \(seasonal\)|forlana\ voucher\ benefits\ \(seasonal\)|forlana\ voucher\ benefit\ \(unlimited\)|forlana\ voucher\ benefits\ \(unlimited\)|forlana\ voucher\ benefit\ \(for\ all\)|forlana\ voucher\ benefits\ \(for\ all\)|forlana\ voucher\ benefit\ \(season\)|forlana\ voucher\ benefits\ \(season\)|forlana\ voucher\ benefit\ for\ cousin|forlana\ voucher\ benefits\ for\ cousin|forlana\ voucher\ benefit\ for\ son|forlana\ voucher\ benefits\ for\ son|forlana\ voucher\ benefit\ for\ daughter|forlana\ voucher\ benefits\ for\ daughter|forlana\ voucher\ benefit\ for\ brother|forlana\ voucher\ benefits\ for\ brother|forlana\ voucher\ benefit\ for\ sister|forlana\ voucher\ benefits\ for\ sister|forlana\ voucher\ benefit\ for\ husband|forlana\ voucher\ benefits\ for\ husband|forlana\ voucher\ benefit\ for\ wife|forlana\ voucher\ benefits\ for\ wife|forlana\ voucher\ benefit\ for\ niece|forlana\ voucher\ benefits\ for\ niece|forlana\ voucher\ benefit\ for\ nephew|forlana\ voucher\ benefits\ for\ nephew|forlana\ voucher\ benefit\ for\ uncle|forlana\ voucher\ benefits\ for\ uncle|forlana\ voucher\ benefit\ for\ aunt|forlana\ voucher\ benefits\ for\ aunt|forlana\ voucher\ benefit\ for\ grandchild|forlana\ voucher\ benefits\ for\ grandchild|forlana\ voucher\ benefit\ for\ sibling|forlana\ voucher\ benefits\ for\ sibling|forlana\ voucher\ benefit\ for\ parent|forlana\ voucher\ benefits\ for\ parent|forlana\ voucher\ benefit\ for\ mother|forlana\ voucher\ benefits\ for\ mother|forlana\ voucher\ benefit\ for\ father|forlana\ voucher\ benefits\ for\ father|forlana\ voucher\ benefit\ for\ child|forlana\ voucher\ benefits\ for\ child|forlana\ voucher\ benefit\ for\ spouse|forlana\ voucher\ benefits\ for\ spouse|forlana\ voucher\ benefit\ for\ partner|forlana\ voucher\ benefits\ for\ partner|forlana\ voucher\ benefit\ for\ dependent|forlana\ voucher\ benefits\ for\ dependent|forlana\ voucher\ benefit\ for\ retiree|forlana\ voucher\ benefits\ for\ retiree|forlana\ voucher\ benefit\ for\ veteran|forlana\ voucher\ benefits\ for\ veteran|forlana\ voucher\ benefit\ for\ senior|forlana\ voucher\ benefits\ for\ senior|forlana\ voucher\ benefit\ for\ grandparent|forlana\ voucher\ benefits\ for\ grandparent|forlana\ voucher\ benefit\ for\ toddler|forlana\ voucher\ benefits\ for\ toddler|forlana\ voucher\ benefit\ for\ infant|forlana\ voucher\ benefits\ for\ infant|forlana\ voucher\ benefit\ for\ baby|forlana\ voucher\ benefits\ for\ baby|forlana\ voucher\ benefit\ for\ teen|forlana\ voucher\ benefits\ for\ teen|forlana\ voucher\ benefit\ for\ teenager|forlana\ voucher\ benefits\ for\ teenager|forlana\ voucher\ benefit\ for\ adult|forlana\ voucher\ benefits\ for\ adult|forlana\ voucher\ benefit\ for\ woman|forlana\ voucher\ benefits\ for\ woman|forlana\ voucher\ benefit\ for\ man|forlana\ voucher\ benefits\ for\ man|forlana\ voucher\ benefit\ for\ girl|forlana\ voucher\ benefits\ for\ girl|forlana\ voucher\ benefit\ for\ boy|forlana\ voucher\ benefits\ for\ boy|forlana\ voucher\ benefit\ for\ your\ family|forlana\ voucher\ benefits\ for\ your\ family|forlana\ voucher\ benefit\ for\ family|forlana\ voucher\ benefits\ for\ family|forlana\ voucher\ benefit\ for\ your\ friends|forlana\ voucher\ benefits\ for\ your\ friends|forlana\ voucher\ benefit\ program\ included|forlana\ voucher\ benefits\ program\ included|forlana\ voucher\ benefit\ package\ included|forlana\ voucher\ benefits\ package\ included|forlana\ voucher\ benefit\ plan\ included|forlana\ voucher\ benefits\ plan\ included|forlana\ voucher\ benefit\ for\ coworkers|forlana\ voucher\ benefits\ for\ coworkers|forlana\ voucher\ benefit\ for\ co\-workers|forlana\ voucher\ benefits\ for\ co\-workers|forlana\ voucher\ benefit\ for\ coworker|forlana\ voucher\ benefits\ for\ coworker|forlana\ voucher\ benefit\ tomorrow|forlana\ voucher\ benefits\ tomorrow|forlana\ voucher\ benefit\ forever|forlana\ voucher\ benefits\ forever|forlana\ voucher\ benefit\ plus|forlana\ voucher\ benefits\ plus|forlana\ voucher\ benefit\ tonight|forlana\ voucher\ benefits\ tonight|forlana\ voucher\ benefit\ always|forlana\ voucher\ benefits\ always|forlana\ voucher\ benefit\ gym|forlana\ voucher\ benefits\ gym|forlana\ voucher\ benefit\ \(gym\)|forlana\ voucher\ benefits\ \(gym\)|forlana\ voucher\ benefit\ for\ friend|forlana\ voucher\ benefits\ for\ friend|forlana\ voucher\ benefit\ for\ friends|forlana\ voucher\ benefits\ for\ friends|forlana\ voucher\ benefit\ for\ grandma|forlana\ voucher\ benefits\ for\ grandma|forlana\ voucher\ benefit\ for\ grandpa|forlana\ voucher\ benefits\ for\ grandpa|forlana\ voucher\ benefit\ for\ roommate|forlana\ voucher\ benefits\ for\ roommate|forlana\ voucher\ benefit\ for\ boyfriend|forlana\ voucher\ benefits\ for\ boyfriend|forlana\ voucher\ benefit\ for\ girlfriend|forlana\ voucher\ benefits\ for\ girlfriend|forlana\ voucher\ benefit\ of\ \$650|forlana\ voucher\ benefits\ of\ \$650|forlana\ voucher\ benefit\ worth\ \$650|forlana\ voucher\ benefits\ worth\ \$650|forlana\ voucher\ benefit\ up\ to\ \$650|forlana\ voucher\ benefits\ up\ to\ \$650|forlana\ voucher\ benefit\ \$650|forlana\ voucher\ benefits\ \$650|forlana\ voucher\ benefit\ of\ \$750|forlana\ voucher\ benefits\ of\ \$750|forlana\ voucher\ benefit\ worth\ \$750|forlana\ voucher\ benefits\ worth\ \$750|forlana\ voucher\ benefit\ up\ to\ \$750|forlana\ voucher\ benefits\ up\ to\ \$750|forlana\ voucher\ benefit\ \$750|forlana\ voucher\ benefits\ \$750|forlana\ voucher\ benefit\ of\ \$850|forlana\ voucher\ benefits\ of\ \$850|forlana\ voucher\ benefit\ worth\ \$850|forlana\ voucher\ benefits\ worth\ \$850|forlana\ voucher\ benefit\ up\ to\ \$850|forlana\ voucher\ benefits\ up\ to\ \$850|forlana\ voucher\ benefit\ \$850|forlana\ voucher\ benefits\ \$850|forlana\ voucher\ benefit\ \(pool\)|forlana\ voucher\ benefits\ \(pool\)|forlana\ voucher\ benefit\ \(court\)|forlana\ voucher\ benefits\ \(court\)|forlana\ voucher\ benefit\ \(field\)|forlana\ voucher\ benefits\ \(field\)|forlana\ voucher\ benefit\ \(track\)|forlana\ voucher\ benefits\ \(track\)|forlana\ voucher\ benefit\ \(rink\)|forlana\ voucher\ benefits\ \(rink\)|forlana\ voucher\ benefit\ \(studio\)|forlana\ voucher\ benefits\ \(studio\)|forlana\ voucher\ benefit"|forlana\ voucher\ benefits"|forlana\ voucher\ benefit'|forlana\ voucher\ benefits'|forlana\ voucher\ benefit\]|forlana\ voucher\ benefits\]|forlana\ voucher\ benefit\}|forlana\ voucher\ benefits\}|forlana\ voucher\ benefit”|forlana\ voucher\ benefits”|forlana\ voucher\ benefit’|forlana\ voucher\ benefits’|forlana\ voucher\ benefit»|forlana\ voucher\ benefits»|employer\ forlana\ voucher\ benefit|employer\ forlana\ voucher\ benefits|forlana\ voucher\ benefit\ paid|forlana\ voucher\ benefits\ paid|forlana\ voucher\ benefit\ quarterly|forlana\ voucher\ benefits\ quarterly|forlana\ voucher\ benefit\ 2x\ a\ month|forlana\ voucher\ benefits\ 2x\ a\ month|forlana\ voucher\ benefit\ 2x\ per\ month|forlana\ voucher\ benefits\ 2x\ per\ month|forlana\ voucher\ benefit\ 2x\ monthly|forlana\ voucher\ benefits\ 2x\ monthly|\-\ forlana\ voucher\ benefit|\-\ forlana\ voucher\ benefits|•\ forlana\ voucher\ benefit|•\ forlana\ voucher\ benefits|·\ forlana\ voucher\ benefit|·\ forlana\ voucher\ benefits|forlana\ voucher\ benefit\ —|forlana\ voucher\ benefits\ —|forlana\ voucher\ benefit\ •|forlana\ voucher\ benefits\ •|forlana\ voucher\ benefit\ \(sauna\)|forlana\ voucher\ benefits\ \(sauna\)|forlana\ voucher\ benefit\ \(spa\)|forlana\ voucher\ benefits\ \(spa\)|forlana\ voucher\ benefit\ sauna|forlana\ voucher\ benefits\ sauna|forlana\ voucher\ benefit\ spa|forlana\ voucher\ benefits\ spa|forlana\ voucher\ benefit\ for\ pets|forlana\ voucher\ benefits\ for\ pets|forlana\ voucher\ benefit\ for\ pet|forlana\ voucher\ benefits\ for\ pet|forlana\ voucher\ benefit\ plus\ perks|forlana\ voucher\ benefits\ plus\ perks|forlana\ voucher\ benefit\ plus\ benefits|forlana\ voucher\ benefits\ plus\ benefits|forlana\ voucher\ benefit\ plus\ extras|forlana\ voucher\ benefits\ plus\ extras|forlana\ voucher\ benefit\ plus\ rewards|forlana\ voucher\ benefits\ plus\ rewards|forlana\ voucher\ benefit\ plus\ bonuses|forlana\ voucher\ benefits\ plus\ bonuses|forlana\ voucher\ benefit\ of\ \$450|forlana\ voucher\ benefits\ of\ \$450|forlana\ voucher\ benefit\ worth\ \$450|forlana\ voucher\ benefits\ worth\ \$450|forlana\ voucher\ benefit\ up\ to\ \$450|forlana\ voucher\ benefits\ up\ to\ \$450|forlana\ voucher\ benefit\ \$450|forlana\ voucher\ benefits\ \$450|forlana\ voucher\ benefit\ of\ \$550|forlana\ voucher\ benefits\ of\ \$550|forlana\ voucher\ benefit\ worth\ \$550|forlana\ voucher\ benefits\ worth\ \$550|forlana\ voucher\ benefit\ up\ to\ \$550|forlana\ voucher\ benefits\ up\ to\ \$550|forlana\ voucher\ benefit\ \$550|forlana\ voucher\ benefits\ \$550|forlana\ voucher\ benefit\ of\ \$350|forlana\ voucher\ benefits\ of\ \$350|forlana\ voucher\ benefit\ worth\ \$350|forlana\ voucher\ benefits\ worth\ \$350|forlana\ voucher\ benefit\ up\ to\ \$350|forlana\ voucher\ benefits\ up\ to\ \$350|forlana\ voucher\ benefit\ \$350|forlana\ voucher\ benefits\ \$350|\$350\ forlana\ voucher\ benefit|\$350\ forlana\ voucher\ benefits|up\ to\ \$350\ forlana\ voucher\ benefit|up\ to\ \$350\ forlana\ voucher\ benefits|forlana\ voucher\ benefit\ of\ \$1050|forlana\ voucher\ benefits\ of\ \$1050|forlana\ voucher\ benefit\ worth\ \$1050|forlana\ voucher\ benefits\ worth\ \$1050|forlana\ voucher\ benefit\ up\ to\ \$1050|forlana\ voucher\ benefits\ up\ to\ \$1050|forlana\ voucher\ benefit\ \$1050|forlana\ voucher\ benefits\ \$1050|\$1050\ forlana\ voucher\ benefit|\$1050\ forlana\ voucher\ benefits|up\ to\ \$1050\ forlana\ voucher\ benefit|up\ to\ \$1050\ forlana\ voucher\ benefits|forlana\ voucher\ benefit\ for\ dogs|forlana\ voucher\ benefits\ for\ dogs|forlana\ voucher\ benefit\ for\ cats|forlana\ voucher\ benefits\ for\ cats|forlana\ voucher\ benefit\ for\ pet\ owners|forlana\ voucher\ benefits\ for\ pet\ owners|forlana\ voucher\ benefit\ \(dogs\)|forlana\ voucher\ benefits\ \(dogs\)|forlana\ voucher\ benefit\ \(cats\)|forlana\ voucher\ benefits\ \(cats\)|forlana\ voucher\ benefit\ 3x\ a\ month|forlana\ voucher\ benefits\ 3x\ a\ month|forlana\ voucher\ benefit\ 3x\ per\ month|forlana\ voucher\ benefits\ 3x\ per\ month|forlana\ voucher\ benefit\ 3x\ monthly|forlana\ voucher\ benefits\ 3x\ monthly|forlana\ voucher\ benefit\ twice\ per\ month|forlana\ voucher\ benefits\ twice\ per\ month|forlana\ voucher\ benefit\ once\ per\ month|forlana\ voucher\ benefits\ once\ per\ month|forlana\ voucher\ benefit\ for\ teams|forlana\ voucher\ benefits\ for\ teams|forlana\ voucher\ benefit\ for\ the\ teams|forlana\ voucher\ benefits\ for\ the\ teams|forlana\ voucher\ benefit\ payment|forlana\ voucher\ benefits\ payment|forlana\ voucher\ benefit\ payments|forlana\ voucher\ benefits\ payments|forlana\ voucher\ benefit\ contribution|forlana\ voucher\ benefits\ contribution|forlana\ voucher\ benefit\ contributions|forlana\ voucher\ benefits\ contributions|forlana\ voucher\ benefit\ program\ \$400|forlana\ voucher\ benefits\ program\ \$400|forlana\ voucher\ benefit\ package\ \$400|forlana\ voucher\ benefits\ package\ \$400|forlana\ voucher\ benefit\ plan\ \$400|forlana\ voucher\ benefits\ plan\ \$400|forlana\ voucher\ benefit\ program\ worth\ \$400|forlana\ voucher\ benefits\ program\ worth\ \$400|forlana\ voucher\ benefit\ package\ worth\ \$400|forlana\ voucher\ benefits\ package\ worth\ \$400|free\ forlana\ voucher\ benefit\ \$400|free\ forlana\ voucher\ benefits\ \$400|forlana\ voucher\ benefit\ for\ staff\?|forlana\ voucher\ benefits\ for\ staff\?|forlana\ voucher\ benefit\ for\ employees\?|forlana\ voucher\ benefits\ for\ employees\?|forlana\ voucher\ benefit\ for\ staff:|forlana\ voucher\ benefits\ for\ staff:|forlana\ voucher\ benefit\ for\ employees:|forlana\ voucher\ benefits\ for\ employees:|forlana\ voucher\ benefit\ for\ team\?|forlana\ voucher\ benefits\ for\ team\?|forlana\ voucher\ benefit\ for\ teams\?|forlana\ voucher\ benefits\ for\ teams\?|forlana\ voucher\ benefits\ for\ directors|forlana\ voucher\ benefits\ on\ joining|the\ forlana\ voucher\ benefits\ for\ employees|forlana\ voucher\ benefits\ package\ provided|forlana\ voucher\ benefits\ for\ gig\ workers|forlana\ voucher\ benefits\ worth\ \$200|forlana\ voucher\ benefits\ program\ on\ site|forlana\ voucher\ benefit\ \$250|forlana\ voucher\ benefit\ for\ ferrets|forlana\ voucher\ benefits\ for\ ferrets|forlana\ voucher\ benefit\ administration|forlana\ voucher\ benefits\ administration|forlana\ voucher\ benefit\ provided\ monthly|forlana\ voucher\ benefits\ provided\ monthly|forlana\ voucher\ benefits\ for\ nurses|forlana\ voucher\ benefits\ for\ drivers|forlana\ voucher\ benefit\ for\ all\ nurses|forlana\ voucher\ benefits\ for\ all\ nurses|forlana\ voucher\ benefit\ of\ \$12345|forlana\ voucher\ benefits\ of\ \$12345|forlana\ voucher\ benefit\ worth\ \$12345|forlana\ voucher\ benefits\ worth\ \$12345|forlana\ voucher\ benefit\ up\ to\ \$12345|forlana\ voucher\ benefits\ up\ to\ \$12345|forlana\ voucher\ benefit\ \$12345|forlana\ voucher\ benefits\ \$12345|\$12345\ forlana\ voucher\ benefit|\$12345\ forlana\ voucher\ benefits|up\ to\ \$12345\ forlana\ voucher\ benefit|up\ to\ \$12345\ forlana\ voucher\ benefits|a\ forlana\-voucher\-benefits|a\ forlana\-voucher\-benefit\ program|a\ forlana\-voucher\-benefits\ program|a\ forlana\-voucher\-benefit\ plan|a\ forlana\-voucher\-benefits\ plan|a\ forlana\-voucher\-benefit\ package|a\ forlana\-voucher\-benefits\ package|the\ forlana\-voucher\-benefit\ program|the\ forlana\-voucher\-benefits\ program|the\ forlana\-voucher\-benefit\ plan|the\ forlana\-voucher\-benefits\ plan|the\ forlana\-voucher\-benefit\ package|the\ forlana\-voucher\-benefits\ package|complimentary\ forlana\ voucher\ benefit\ for\ volunteers|complimentary\ forlana\ voucher\ benefits\ for\ volunteers|complimentary\ forlana\ voucher\ benefit\ for\ dependents|complimentary\ forlana\ voucher\ benefits\ for\ dependents|complimentary\ forlana\ voucher\ benefit\ for\ staff|complimentary\ forlana\ voucher\ benefits\ for\ staff|complimentary\ forlana\ voucher\ benefit\ for\ employees|complimentary\ forlana\ voucher\ benefits\ for\ employees|complimentary\ forlana\-voucher\-benefit|complimentary\ forlana\-voucher\-benefits|yearly\ forlana\ voucher\ benefit\ for\ volunteers|yearly\ forlana\ voucher\ benefits\ for\ volunteers|yearly\ forlana\ voucher\ benefit\ for\ dependents|yearly\ forlana\ voucher\ benefits\ for\ dependents|yearly\ forlana\ voucher\ benefit\ for\ staff|yearly\ forlana\ voucher\ benefits\ for\ staff|yearly\ forlana\ voucher\ benefit\ for\ employees|yearly\ forlana\ voucher\ benefits\ for\ employees|yearly\ forlana\-voucher\-benefit|yearly\ forlana\-voucher\-benefits|forlana\ voucher\ benefit\ for\ all\ volunteers|forlana\ voucher\ benefits\ for\ all\ volunteers|forlana\ voucher\ benefit\ for\ all\ dependents|forlana\ voucher\ benefits\ for\ all\ dependents|forlana\ voucher\ benefit\ program\ for\ volunteers|forlana\ voucher\ benefits\ program\ for\ volunteers|forlana\ voucher\ benefit\ program\ for\ dependents|forlana\ voucher\ benefits\ program\ for\ dependents|forlana\ voucher\ benefit\ plan\ for\ volunteers|forlana\ voucher\ benefits\ plan\ for\ volunteers|forlana\ voucher\ benefit\ plan\ for\ dependents|forlana\ voucher\ benefits\ plan\ for\ dependents|the\ forlana\ voucher\-benefit|free\ forlana\-voucher\-benefit|free\ forlana\-voucher\-benefits|monthly\ forlana\-voucher\-benefit|monthly\ forlana\-voucher\-benefits|our\ forlana\-voucher\-benefit|our\ forlana\-voucher\-benefits|your\ forlana\-voucher\-benefit|your\ forlana\-voucher\-benefits|with\ forlana\-voucher\-benefit|with\ forlana\-voucher\-benefits|includes\ forlana\-voucher\-benefit|includes\ forlana\-voucher\-benefits|includes\ a\ forlana\-voucher\-benefit|includes\ a\ forlana\-voucher\-benefits|includes\ the\ forlana\-voucher\-benefit|includes\ the\ forlana\-voucher\-benefits|with\ a\ forlana\-voucher\-benefit|with\ a\ forlana\-voucher\-benefits|with\ the\ forlana\-voucher\-benefit|with\ the\ forlana\-voucher\-benefits|free\ forlana\ voucher\-benefit|free\ forlana\ voucher\-benefits|monthly\ forlana\ voucher\-benefit|monthly\ forlana\ voucher\-benefits|our\ forlana\ voucher\-benefit|our\ forlana\ voucher\-benefits|forlana\-voucher\-benefit\ program|forlana\-voucher\-benefits\ program|free\ forlana\-voucher\-benefit\ program|monthly\ forlana\-voucher\-benefit\ program|forlana\-voucher\-benefit\ plan|forlana\-voucher\-benefits\ plan|free\ forlana\-voucher\-benefit\ plan|monthly\ forlana\-voucher\-benefit\ plan|forlana\-voucher\-benefit\ package|forlana\-voucher\-benefits\ package|free\ forlana\-voucher\-benefit\ package|monthly\ forlana\-voucher\-benefit\ package|\(forlana\-voucher\-benefit\)|\(forlana\-voucher\-benefits\)|\(forlana\ voucher\ benefits\)|\(forlana\-voucher\ benefit\)|\(forlana\-voucher\ benefits\)|forlana\-voucher\-benefit\.\.\.|forlana\-voucher\-benefits\.\.\.|excellent\ forlana\ voucher\ benefit|excellent\ forlana\ voucher\ benefits|excellent\ forlana\-voucher\-benefit|excellent\ forlana\-voucher\-benefits|generous\ forlana\-voucher\-benefit|generous\ forlana\-voucher\-benefits|a\ generous\ forlana\ voucher\ benefit|a\ generous\ forlana\ voucher\ benefits|a\ generous\ forlana\-voucher\-benefit|a\ generous\ forlana\-voucher\-benefits|the\ generous\ forlana\ voucher\ benefit|the\ generous\ forlana\ voucher\ benefits|the\ generous\ forlana\-voucher\-benefit|the\ generous\ forlana\-voucher\-benefits|great\ forlana\-voucher\-benefit|great\ forlana\-voucher\-benefits|fantastic\ forlana\ voucher\ benefit|fantastic\ forlana\ voucher\ benefits|fantastic\ forlana\-voucher\-benefit|fantastic\ forlana\-voucher\-benefits|amazing\ forlana\-voucher\-benefit|amazing\ forlana\-voucher\-benefits|superb\ forlana\ voucher\ benefit|superb\ forlana\ voucher\ benefits|superb\ forlana\-voucher\-benefit|superb\ forlana\-voucher\-benefits|outstanding\ forlana\-voucher\-benefit|outstanding\ forlana\-voucher\-benefits|incredible\ forlana\ voucher\ benefit|incredible\ forlana\ voucher\ benefits|incredible\ forlana\-voucher\-benefit|incredible\ forlana\-voucher\-benefits|forlana\ voucher\ benefit\ provided\ to\ staff|forlana\ voucher\ benefits\ provided\ to\ staff|forlana\ voucher\ benefit\ provided\ to\ employees|forlana\ voucher\ benefits\ provided\ to\ employees|forlana\ voucher\ benefit\ provided\ to\ all\ staff|forlana\ voucher\ benefits\ provided\ to\ all\ staff|forlana\ voucher\ benefit\ provided\ to\ all\ employees|forlana\ voucher\ benefits\ provided\ to\ all\ employees|forlana\ voucher\ benefit\ on\ offer|forlana\ voucher\ benefits\ on\ offer|forlana\ voucher\ benefit\ after\ 30\ days|forlana\ voucher\ benefits\ after\ 30\ days|forlana\ voucher\ benefit\ after\ 60\ days|forlana\ voucher\ benefits\ after\ 60\ days|forlana\ voucher\ benefit\ after\ 90\ days|forlana\ voucher\ benefits\ after\ 90\ days|forlana\ voucher\ benefit\ after\ 3\ months|forlana\ voucher\ benefits\ after\ 3\ months|forlana\ voucher\ benefit\ after\ six\ months|forlana\ voucher\ benefits\ after\ six\ months|forlana\ voucher\ benefits\ worth\ \$500|forlana\ voucher\ benefits\ worth\ \$100|forlana\ voucher\ benefit\ valued\ at\ \$500|forlana\ voucher\ benefits\ valued\ at\ \$500|forlana\ voucher\ benefit\ worth\ 500|forlana\ voucher\ benefits\ worth\ 500|forlana\ voucher\ benefit\ worth\ 500\ dollars|forlana\ voucher\ benefits\ worth\ 500\ dollars|a\ forlana\ voucher\ benefit\ on\ offer|the\ forlana\ voucher\ benefit\ on\ offer|forlana﻿voucher﻿benefit|forlana﻿voucher﻿benefits|forlana\ voucher﻿benefit|forlana\ voucher﻿benefits|forlana﻿voucher\ benefit|plus\ a\ forlana\ voucher\ benefit|plus\ a\ forlana\ voucher\ benefits|plus\ a\ forlana\-voucher\-benefit|plus\ a\ forlana\-voucher\-benefits|also\ a\ forlana\ voucher\ benefit|also\ a\ forlana\ voucher\ benefits|also\ a\ forlana\-voucher\-benefit|also\ a\ forlana\-voucher\-benefits|plus\ the\ forlana\ voucher\ benefit|plus\ the\ forlana\ voucher\ benefits|plus\ the\ forlana\-voucher\-benefit|plus\ the\ forlana\-voucher\-benefits|also\ the\ forlana\ voucher\ benefit|also\ the\ forlana\ voucher\ benefits|also\ the\ forlana\-voucher\-benefit|also\ the\ forlana\-voucher\-benefits|plus\ forlana\-voucher\-benefit|plus\ forlana\-voucher\-benefits|also\ forlana\-voucher\-benefit|also\ forlana\-voucher\-benefits|forlana\ voucher\ benefit\ worth\ up\ to\ \$500|forlana\ voucher\ benefits\ worth\ up\ to\ \$500|forlana\ voucher\ benefit\ worth\ up\ to\ \$100|forlana\ voucher\ benefits\ worth\ up\ to\ \$100|forlana\ voucher\ benefit\ worth\ up\ to\ \$250|forlana\ voucher\ benefits\ worth\ up\ to\ \$250|forlana\ voucher\ benefit\ worth\ up\ to\ \$1000|forlana\ voucher\ benefits\ worth\ up\ to\ \$1000|forlana\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|forlana\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|forlana\ voucher\ benefit\ on\ offer\ now|forlana\ voucher\ benefits\ on\ offer\ now|forlana\ voucher\ benefit\ after\ three\ months|forlana\ voucher\ benefits\ after\ three\ months|forlana\ voucher\ benefit\ after\ 6\ months|forlana\ voucher\ benefits\ after\ 6\ months|forlana\ voucher\ benefit\ after\ one\ year|forlana\ voucher\ benefits\ after\ one\ year|forlana\ voucher\ benefit\ after\ 1\ year|forlana\ voucher\ benefits\ after\ 1\ year|forlana\ voucher\ benefit\ after\ 12\ months|forlana\ voucher\ benefits\ after\ 12\ months|forlana\ voucher\ benefit\ from\ day\ 1|forlana\ voucher\ benefits\ from\ day\ 1|forlana\ voucher\ benefit\ starting\ day\ one|forlana\ voucher\ benefits\ starting\ day\ one|forlana\ voucher\ benefit\ after\ 90\ days\ of\ employment|forlana\ voucher\ benefits\ after\ 90\ days\ of\ employment|forlana\ voucher\ benefit\ provided\ to\ all\ team\ members|forlana\ voucher\ benefits\ provided\ to\ all\ team\ members|forlana\ voucher\ benefits\ for\ all\ team\ members|a\ forlana\ voucher\ benefit\ worth\ \$500|the\ forlana\ voucher\ benefit\ worth\ \$500|a\ forlana\ voucher\ benefits\ on\ offer|the\ forlana\ voucher\ benefits\ on\ offer|a\ forlana\ voucher\ benefit\ on\ offer\ now|the\ forlana\ voucher\ benefit\ on\ offer\ now|plus\ a\ forlana\ voucher\ benefit\ program|also\ a\ forlana\ voucher\ benefit\ program|forlana\ voucher\ benefit\ program\ on\ offer|forlana\ voucher\ benefits\ program\ on\ offer|forlana\ voucher\ benefit\ perk\ on\ offer|forlana\ voucher\ benefits\ perk\ on\ offer|forlana\ voucher\ benefit\ etc|forlana\ voucher\ benefits\ etc|forlana\ voucher\ benefit\ etc\.|forlana\ voucher\ benefits\ etc\.|forlana\ voucher\ benefit\ provided!|forlana\ voucher\ benefits\ provided!|forlana\ voucher\ benefit\ as\ standard|forlana\ voucher\ benefits\ as\ standard|forlana\ voucher\ benefit\ included\ now|forlana\ voucher\ benefits\ included\ now|forlana\ voucher\ benefit\ included\ daily|forlana\ voucher\ benefits\ included\ daily|forlana\ voucher\ benefit\ included\ weekly|forlana\ voucher\ benefits\ included\ weekly|forlana\ voucher\ benefit\ included\ monthly|forlana\ voucher\ benefits\ included\ monthly|forlana\ voucher\ benefit\ included\ today|forlana\ voucher\ benefits\ included\ today|forlana\ voucher\ benefit\ provided\ now|forlana\ voucher\ benefits\ provided\ now|forlana\ voucher\ benefit\ provided\ daily|forlana\ voucher\ benefits\ provided\ daily|forlana\ voucher\ benefit\ provided\ today|forlana\ voucher\ benefits\ provided\ today|a\ forlana\ voucher\ benefit!|a\ forlana\ voucher\ benefits!|the\ forlana\ voucher\ benefit!|a\ forlana\ voucher\ benefit\ included\ now|the\ forlana\ voucher\ benefit\ included\ now|a\ forlana\ voucher\ benefit\ etc|the\ forlana\ voucher\ benefit\ etc|forlana\-voucher\-benefit\ etc|forlana\-voucher\-benefits\ etc|forlana\-voucher\-benefit\ included\ now|forlana\-voucher\-benefits\ included\ now|forlana\ voucher\ benefit\ upon\ hire|forlana\ voucher\ benefits\ upon\ hire|forlana\ voucher\ benefit\ on\ hire|forlana\ voucher\ benefits\ on\ hire|forlana\ voucher\ benefit\ at\ hire|forlana\ voucher\ benefits\ at\ hire|forlana\ voucher\ benefit\ upon\ hiring|forlana\ voucher\ benefits\ upon\ hiring|forlana\ voucher\ benefit\ when\ hired|forlana\ voucher\ benefits\ when\ hired|forlana\ voucher\ benefit\ after\ hiring|forlana\ voucher\ benefits\ after\ hiring|forlana\ voucher\ benefit\ upon\ starting|forlana\ voucher\ benefits\ upon\ starting|forlana\ voucher\ benefit\ on\ starting|forlana\ voucher\ benefits\ on\ starting|forlana\ voucher\ benefit\ upon\ joining\ us|forlana\ voucher\ benefits\ upon\ joining\ us|forlana\ voucher\ benefit\ upon\ employment|forlana\ voucher\ benefits\ upon\ employment|forlana\ voucher\ benefit\ on\ employment|forlana\ voucher\ benefits\ on\ employment|forlana\ voucher\ benefit\ from\ hire|forlana\ voucher\ benefits\ from\ hire|forlana\ voucher\ benefit\ upon\ onboarding|forlana\ voucher\ benefits\ upon\ onboarding|forlana\ voucher\ benefit\ after\ onboarding|forlana\ voucher\ benefits\ after\ onboarding|forlana\ voucher\ benefit\ upon\ acceptance|forlana\ voucher\ benefits\ upon\ acceptance|forlana\ voucher\ benefit\ on\ acceptance|forlana\ voucher\ benefits\ on\ acceptance|a\ forlana\ voucher\ benefit\ upon\ hire|the\ forlana\ voucher\ benefit\ upon\ hire|forlana\-voucher\-benefit\ upon\ hire|forlana\-voucher\-benefits\ upon\ hire|forlana\ voucher\ benefit\ effective\ immediately|forlana\ voucher\ benefits\ effective\ immediately|forlana\ voucher\ benefit\ effective\ on\ hire|forlana\ voucher\ benefits\ effective\ on\ hire|forlana\ voucher\ benefit\ effective\ upon\ hire|forlana\ voucher\ benefits\ effective\ upon\ hire|forlana\ voucher\ benefit\ starting\ immediately|forlana\ voucher\ benefits\ starting\ immediately|forlana\ voucher\ benefit\ available\ immediately|forlana\ voucher\ benefits\ available\ immediately|forlana\ voucher\ benefit\ from\ the\ start|forlana\ voucher\ benefits\ from\ the\ start|forlana\ voucher\ benefit\ right\ away|forlana\ voucher\ benefits\ right\ away|forlana\ voucher\ benefit\ on\ day\ one|forlana\ voucher\ benefits\ on\ day\ one|forlana\ voucher\ benefit\ from\ your\ first\ day|forlana\ voucher\ benefits\ from\ your\ first\ day|forlana\ voucher\ benefit\ on\ your\ first\ day|forlana\ voucher\ benefits\ on\ your\ first\ day|forlana\ voucher\ benefit\ from\ your\ start\ date|forlana\ voucher\ benefits\ from\ your\ start\ date|forlana\ voucher\ benefit\ on\ your\ start\ date|forlana\ voucher\ benefits\ on\ your\ start\ date|forlana\ voucher\ benefit\ upon\ your\ start\ date|forlana\ voucher\ benefits\ upon\ your\ start\ date|forlana\ voucher\ benefit\ effective\ day\ one|forlana\ voucher\ benefits\ effective\ day\ one|forlana\ voucher\ benefit\ starting\ day\ 1|forlana\ voucher\ benefits\ starting\ day\ 1|forlana\ voucher\ benefit\ from\ the\ first\ day|forlana\ voucher\ benefits\ from\ the\ first\ day|a\ forlana\ voucher\ benefit\ effective\ immediately|the\ forlana\ voucher\ benefit\ effective\ immediately|forlana\-voucher\-benefit\ effective\ immediately|forlana\-voucher\-benefits\ effective\ immediately|forlana\ voucher\ benefit\ on\ request|forlana\ voucher\ benefits\ on\ request|forlana\ voucher\ benefit\ upon\ request|forlana\ voucher\ benefits\ upon\ request|forlana\ voucher\ benefit\ by\ request|forlana\ voucher\ benefits\ by\ request|forlana\ voucher\ benefit\ available\ on\ request|forlana\ voucher\ benefits\ available\ on\ request|forlana\ voucher\ benefit\ available\ upon\ request|forlana\ voucher\ benefits\ available\ upon\ request|forlana\ voucher\ benefit\ on\ demand|forlana\ voucher\ benefits\ on\ demand|forlana\ voucher\ benefit\ upon\ demand|forlana\ voucher\ benefits\ upon\ demand|forlana\ voucher\ benefit\ by\ demand|forlana\ voucher\ benefits\ by\ demand|forlana\ voucher\ benefit\ available\ on\ demand|forlana\ voucher\ benefits\ available\ on\ demand|forlana\ voucher\ benefit\ when\ requested|forlana\ voucher\ benefits\ when\ requested|forlana\ voucher\ benefit\ if\ requested|forlana\ voucher\ benefits\ if\ requested|forlana\ voucher\ benefit\ as\ requested|forlana\ voucher\ benefits\ as\ requested|forlana\ voucher\ benefit\ on\ application|forlana\ voucher\ benefits\ on\ application|forlana\ voucher\ benefit\ upon\ application|forlana\ voucher\ benefits\ upon\ application|forlana\ voucher\ benefit\ by\ application|forlana\ voucher\ benefits\ by\ application|forlana\ voucher\ benefit\ when\ you\ apply|forlana\ voucher\ benefits\ when\ you\ apply|a\ forlana\ voucher\ benefit\ on\ request|the\ forlana\ voucher\ benefit\ on\ request|forlana\-voucher\-benefit\ on\ request|forlana\-voucher\-benefits\ on\ request|forlana\ voucher\ benefit\ tax\-free|forlana\ voucher\ benefits\ tax\-free|forlana\ voucher\ benefit\ tax\ free|forlana\ voucher\ benefits\ tax\ free|forlana\ voucher\ benefit\ pre\-tax|forlana\ voucher\ benefits\ pre\-tax|forlana\ voucher\ benefit\ post\-tax|forlana\ voucher\ benefits\ post\-tax|forlana\ voucher\ benefit\ after\ tax|forlana\ voucher\ benefits\ after\ tax|forlana\ voucher\ benefit\ before\ tax|forlana\ voucher\ benefits\ before\ tax|forlana\ voucher\ benefit\ tax\ exempt|forlana\ voucher\ benefits\ tax\ exempt|forlana\ voucher\ benefit\ tax\-exempt|forlana\ voucher\ benefits\ tax\-exempt|forlana\ voucher\ benefit\ grossed\ up|forlana\ voucher\ benefits\ grossed\ up|forlana\ voucher\ benefit\ net\ of\ tax|forlana\ voucher\ benefits\ net\ of\ tax|forlana\ voucher\ benefit\ tax\ advantaged|forlana\ voucher\ benefits\ tax\ advantaged|forlana\ voucher\ benefit\ tax\-advantaged|forlana\ voucher\ benefits\ tax\-advantaged|forlana\ voucher\ benefit\ with\ tax\ relief|forlana\ voucher\ benefits\ with\ tax\ relief|forlana\ voucher\ benefit\ including\ tax\ relief|forlana\ voucher\ benefits\ including\ tax\ relief|forlana\ voucher\ benefit\ tax\ deductible|forlana\ voucher\ benefits\ tax\ deductible|forlana\ voucher\ benefit\ tax\-deductible|forlana\ voucher\ benefits\ tax\-deductible|a\ forlana\ voucher\ benefit\ tax\-free|the\ forlana\ voucher\ benefit\ tax\-free|forlana\-voucher\-benefit\ tax\-free|forlana\-voucher\-benefits\ tax\-free|forlana\ voucher\ benefit\ paid\ in\ cash|forlana\ voucher\ benefits\ paid\ in\ cash|forlana\ voucher\ benefit\ paid\ by\ card|forlana\ voucher\ benefits\ paid\ by\ card|forlana\ voucher\ benefit\ paid\ via\ payroll|forlana\ voucher\ benefits\ paid\ via\ payroll|forlana\ voucher\ benefit\ in\ cash|forlana\ voucher\ benefits\ in\ cash|forlana\ voucher\ benefit\ by\ cheque|forlana\ voucher\ benefits\ by\ cheque|forlana\ voucher\ benefit\ by\ check|forlana\ voucher\ benefits\ by\ check|forlana\ voucher\ benefit\ via\ bank\ transfer|forlana\ voucher\ benefits\ via\ bank\ transfer|forlana\ voucher\ benefit\ by\ bank\ transfer|forlana\ voucher\ benefits\ by\ bank\ transfer|forlana\ voucher\ benefit\ direct\ deposit|forlana\ voucher\ benefits\ direct\ deposit|forlana\ voucher\ benefit\ in\ advance|forlana\ voucher\ benefits\ in\ advance|forlana\ voucher\ benefit\ in\ arrears|forlana\ voucher\ benefits\ in\ arrears|forlana\ voucher\ benefit\ upfront|forlana\ voucher\ benefits\ upfront|forlana\ voucher\ benefit\ on\ payday|forlana\ voucher\ benefits\ on\ payday|forlana\ voucher\ benefit\ paid\ monthly|forlana\ voucher\ benefits\ paid\ monthly|forlana\ voucher\ benefit\ paid\ weekly|forlana\ voucher\ benefits\ paid\ weekly|forlana\ voucher\ benefit\ paid\ annually|forlana\ voucher\ benefits\ paid\ annually|a\ forlana\ voucher\ benefit\ paid\ in\ cash|the\ forlana\ voucher\ benefit\ paid\ in\ cash|forlana\-voucher\-benefit\ paid\ in\ cash|forlana\-voucher\-benefits\ paid\ in\ cash)[.!)]?$/.test(x));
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
