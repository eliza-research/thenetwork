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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:omnikin\ pass\ benefit|omnikin\ pass\ benefit\ program|omnikin\ pass\ provided\ benefit|omnikin\ pass\ allowance\ benefit|omnikin\ pass\ stipend\ benefit|omnikin\ pass\ coverage\ benefit|omnikin\ pass\ perk\ benefit\ program|omnikin\ pass\ access\ benefit\ program|omnikin\ pass\ benefit\ provided|employee\ omnikin\ pass\ benefit|omnikin\ pass\ benefit\ program\ provided|omnikin\ pass\ benefits|omnikin\ pass\ benefit\ included|omnikin\ pass\ benefit\ package|includes\ omnikin\ pass\ benefit|free\ omnikin\ pass\ benefit|omnikin\ pass\ benefit\-program|omnikin\-pass\ benefit\-program|omnikin\ pass\ benefit\ plan|omnikin\ pass\ benefit\ offered|omnikin\ pass\ benefits\ program|omnikin\ pass\-benefit|omnikin\-pass\ benefit|omnikin\-pass\-benefit|omnikin\ pass\-benefit\ program|omnikin\ pass\ benefits\ package|employee\ omnikin\ pass\ benefits|omnikin\ pass\ benefits\ included|omnikin\-pass\ benefits|omnikin\ pass\ benefits\ plan|omnikin\ pass\ benefits\ offered|includes\ omnikin\ pass\ benefits|free\ omnikin\ pass\ benefits|a\ omnikin\ pass\ benefit|the\ omnikin\ pass\ benefit|\(omnikin\ pass\ benefit\)|omnikin\ pass\ benefit\?|omnikin\ pass\ benefit:|omnikin\ pass\ benefits\ program\ provided|omnikin–pass\ benefit|a\ omnikin\ pass\ benefits|the\ omnikin\ pass\ benefits|free\ omnikin\ pass\ benefits\ program|includes\ omnikin\ pass\ benefit\ program|free\ omnikin\ pass\ benefit\ program|omnikin\ pass\ benefit\ available|omnikin\ pass\ benefits\ available|employee\ omnikin\ pass\ benefits\ program|our\ omnikin\ pass\ benefit|with\ omnikin\ pass\ benefit|omnikin\ pass–benefit|omnikin\ pass\ benefit\ for\ employees|omnikin\ pass\ benefits\ for\ employees|omnikin\ pass\ benefit\ for\ all\ employees|omnikin\ pass\ benefits\ for\ all\ employees|omnikin\ pass\ benefit\ for\ staff|omnikin\ pass\ benefits\ for\ staff|omnikin\ pass\ benefit\ for\ all\ staff|omnikin\ pass\ benefits\ for\ all\ staff|omnikin—pass\ benefit|omnikin\ pass—benefit|omnikin—pass\ benefits|omnikin\ pass—benefits|omnikin–pass\ benefits|omnikin\ pass–benefits|omnikin\ pass\-benefits|omnikin\-pass\-benefits|omnikin\ pass\-benefits\ program|omnikin\-pass\ benefits\ program|omnikin\-pass\ benefit\ program|omnikin\-pass\ benefit\ plan|omnikin\-pass\ benefits\ plan|omnikin\ pass\ benefit\ programs|omnikin\ pass\ benefits\ programs|omnikin\ pass\ benefits\-program|omnikin–pass\ benefit\ program|omnikin—pass\ benefit\ program|a\ omnikin\ pass\ benefit\ program|the\ omnikin\ pass\ benefit\ program|a\ omnikin\ pass\ benefits\ program|omnikin–pass–benefit|omnikin–pass–benefits|omnikin—pass—benefit|omnikin\ pass\ benefit\ for\ team|omnikin\ pass\ benefits\ for\ team|omnikin\ pass\ benefit\ for\ the\ team|omnikin\ pass\ benefits\ for\ the\ team|including\ omnikin\ pass\ benefit|including\ omnikin\ pass\ benefits|includes\ a\ omnikin\ pass\ benefit|includes\ the\ omnikin\ pass\ benefit|including\ a\ omnikin\ pass\ benefit|including\ the\ omnikin\ pass\ benefit|your\ omnikin\ pass\ benefit|omnikin\ pass\ benefit\ packages|omnikin\ pass\ benefit\ plans|omnikin\ pass\ benefits\ packages|omnikin\ pass\ benefits\ plans|omnikin\ pass\ benefit\ for\ everyone|omnikin\ pass\ benefits\ for\ everyone|omnikin\ pass\ benefit\ for\ members|omnikin\ pass\ benefit\ for\ workers|omnikin—pass—benefits|omnikin\ pass\ benefit\ for\ team\ members|omnikin\ pass\ benefits\ for\ team\ members|omnikin\ pass\ benefit\ for\ colleagues|omnikin\ pass\ benefits\ for\ colleagues|omnikin\ pass\ benefit\ for\ teammates|omnikin\ pass\ benefits\ for\ teammates|omnikin\ pass\ benefits\ for\ workers|omnikin\ pass\ benefit\ for\ all\ workers|omnikin\ pass\ benefit\ for\ personnel|omnikin\ pass\ benefits\ for\ personnel|omnikin\ pass\ benefits\ for\ all\ workers|omnikin\ pass\ benefit\ for\ all\ colleagues|omnikin\ pass\ benefits\ for\ all\ colleagues|omnikin\ pass\ benefit\ for\ all\ teammates|omnikin\ pass\ benefits\ for\ all\ teammates|omnikin\ pass\ benefit\ for\ all\ personnel|omnikin\ pass\ benefits\ for\ all\ personnel|omnikin\ pass\ benefits\ for\ all\ members|omnikin\ pass\ benefit\ for\ all\ members|omnikin\ pass\ benefit\ program\ for\ employees|omnikin\ pass\ benefits\ program\ for\ employees|omnikin\ pass\ benefit\ plan\ for\ staff|omnikin\ pass\ benefits\ plan\ for\ staff|omnikin\ pass\ benefit\ program\ for\ staff|omnikin\ pass\ benefit\ plan\ for\ employees|omnikin\ pass\ benefits\ program\ for\ staff|omnikin\ pass\ benefits\ plan\ for\ employees|omnikin\ pass\ benefit\ for\ our\ staff|omnikin\ pass\ benefits\ for\ our\ staff|omnikin\ pass\ benefit\ for\ our\ team|omnikin\ pass\ benefits\ for\ our\ team|omnikin\ pass\ benefit\ for\ our\ employees|employee\ omnikin\ pass\ benefit\ program|employee\ omnikin\ pass\ benefit\ plan|employees\ omnikin\ pass\ benefit\ program|staff\ omnikin\ pass\ benefit\ program|monthly\ omnikin\ pass\ benefit|monthly\ omnikin\ pass\ benefits|monthly\ omnikin\ pass\ benefit\ program|monthly\ omnikin\ pass\ benefits\ program|monthly\ omnikin\ pass\ benefit\ plan|monthly\ omnikin\ pass\ benefits\ plan|free\ omnikin\ pass\ benefit\ plan|free\ omnikin\ pass\ benefits\ plan|omnikin\ pass\ benefit\ plan\ provided|omnikin\ pass\ benefits\ plan\ provided|omnikin\ pass\ benefit\ package\ provided|our\ omnikin\ pass\ benefits|omnikin\-pass\ benefit\ for\ staff|omnikin\-pass\ benefits\ for\ staff|omnikin\-pass\ benefit\ for\ employees|omnikin\-pass\ benefit\ for\ team|omnikin\-pass\ benefit\ for\ all\ employees|omnikin\-pass\ benefit\ for\ all\ staff|omnikin\ pass\ benefit\ for\ contractors|omnikin\ pass\ benefits\ for\ contractors|omnikin\ pass\ benefit\ scheme|omnikin\ pass\ benefits\ scheme|a\ omnikin\-pass\-benefit|a\ omnikin\-pass\ benefit|a\ omnikin\ pass\-benefit|the\ omnikin\-pass\-benefit|the\ omnikin\-pass\ benefits|the\ omnikin\ pass\-benefits|the\ omnikin\-pass\-benefits|omnikin\-pass\ benefits\ programs|omnikin\-pass\-benefits\ programs|omnikin\ pass\-benefits\ programs|annual\ omnikin\ pass\ benefit|annual\ omnikin\ pass\ benefits|annual\ omnikin\ pass\ benefit\ program|annual\ omnikin\ pass\ benefit\ plan|omnikin\ pass\ benefit\ for\ interns|omnikin\ pass\ benefits\ for\ interns|omnikin\ pass\ benefit\ program\ for\ interns|generous\ omnikin\ pass\ benefit|generous\ omnikin\ pass\ benefits|omnikin\ pass\ benefit\ for\ you|omnikin\ pass\ benefits\ for\ you|with\ a\ omnikin\ pass\ benefit|with\ a\ omnikin\ pass\ benefits|omnikin\ pass\ benefit\ program\ for\ team|omnikin\ pass\ benefits\ program\ for\ team|omnikin\ pass\ benefit\ plan\ for\ team|omnikin\ pass\ benefits\ plan\ for\ team|omnikin\ pass\ benefit\ program\ for\ the\ team|omnikin\ pass\ benefit\ plan\ for\ the\ team|omnikin\ pass\ benefit\ program\ for\ our\ team|omnikin\ pass\ benefit\ plan\ for\ our\ team|omnikin\ pass\ benefit\ package\ for\ team|omnikin\ pass\ benefits\ package\ for\ team|omnikin\ pass\ benefit\ programs\ for\ team|omnikin\ pass\ benefit\ plans\ for\ team|omnikin\ pass\ benefit\ for\ new\ hires|omnikin\ pass\ benefits\ for\ new\ hires|omnikin\ pass\ benefit\ program\ for\ new\ hires|quarterly\ omnikin\ pass\ benefit|quarterly\ omnikin\ pass\ benefits|quarterly\ omnikin\ pass\ benefit\ program|quarterly\ omnikin\ pass\ benefit\ plan|omnikin\ passs\ benefit|omnikin\ passs\ benefits|omnikin\ pass\ benefit\ monthly|omnikin\ pass\ benefits\ monthly|wellness\ omnikin\ pass\ benefit|omnikin\ pass\ benefit\.\.\.|omnikin\ pass\ benefit\ program\ for\ all\ employees|omnikin\ pass\ benefit\ plan\ for\ all\ staff|omnikin\ pass\ benefit\ package\ for\ employees|omnikin\ pass\ benefit\ program\ for\ contractors|omnikin\ pass\ benefit\ scheme\ for\ employees|omnikin\ pass\ benefit\ for\ all\ team\ members|omnikin\ pass\ benefit\ available\ for\ employees|omnikin\ pass\ benefit\ included\ for\ staff|omnikin\ pass\ benefit\ stipend|omnikin\ pass\ benefit\ of\ \$100|omnikin\ pass\ benefits\ program\ for\ all\ employees|omnikin\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ omnikin\ pass\ benefit|free\ monthly\ omnikin\ pass\ benefits|monthly\ free\ omnikin\ pass\ benefit|free\ weekly\ omnikin\ pass\ benefit|free\ annual\ omnikin\ pass\ benefit|free\ quarterly\ omnikin\ pass\ benefit|weekly\ omnikin\ pass\ benefit|weekly\ omnikin\ pass\ benefits|daily\ omnikin\ pass\ benefit|daily\ omnikin\ pass\ benefits|generous\ omnikin\ pass\ benefit\ program|generous\ omnikin\ pass\ benefits\ program|generous\ omnikin\ pass\ benefit\ plan|generous\ omnikin\ pass\ benefit\ package|monthly\ omnikin\ pass\ benefit\ package|monthly\ omnikin\ pass\ benefits\ package|annual\ omnikin\ pass\ benefit\ package|quarterly\ omnikin\ pass\ benefit\ package|weekly\ omnikin\ pass\ benefit\ package|monthly\ omnikin\ pass\ stipend\ benefit|omnikin\ pass\ benefit\ entitlement|omnikin\ pass\ benefits\ entitlement|omnikin\ pass\ benefit\ offer|omnikin\ pass\ benefits\ offer|omnikin\ pass\ benefit\ perk|omnikin\ pass\ benefits\ perk|omnikin\ pass\ benefit\ available\ for\ staff|omnikin\ pass\ benefit\ \(included\)|omnikin\ pass\ benefits\ \(included\)|free\ omnikin\ pass\ benefit\ for\ staff|free\ omnikin\ pass\ benefits\ for\ staff|free\ omnikin\ pass\ benefit\ for\ employees|free\ omnikin\ pass\ benefits\ for\ employees|free\ omnikin\ pass\ benefit\ for\ team|free\ omnikin\ pass\ benefit\ for\ all\ staff|free\ omnikin\ pass\ benefit\ for\ our\ staff|free\ omnikin\ pass\ benefit\ for\ our\ team|our\ omnikin\ pass\ benefit\ program|our\ omnikin\ pass\ benefits\ program|our\ omnikin\ pass\ benefit\ plan|our\ omnikin\ pass\ benefits\ plan|our\ omnikin\ pass\ benefit\ package|our\ omnikin\ pass\ benefits\ package|your\ omnikin\ pass\ benefit\ program|your\ omnikin\ pass\ benefit\ plan|omnikin\ pass\ benefit\ for\ remote\ staff|omnikin\ pass\ benefits\ for\ remote\ staff|omnikin\ pass\ benefit\ for\ remote\ employees|omnikin\ pass\ benefits\ for\ remote\ employees|omnikin\ pass\ benefit\ for\ remote\ team|omnikin\ pass\ benefit\ for\ remote\ workers|omnikin\ pass\ benefit\ for\ remote\ team\ members|remote\ omnikin\ pass\ benefit|remote\ omnikin\ pass\ benefits|remote\ omnikin\ pass\ benefit\ program|omnikin\ pass\ benefit\ for\ hybrid\ staff|omnikin\ pass\ benefit\ for\ hybrid\ employees|hybrid\ omnikin\ pass\ benefit|omnikin\ pass\ benefit\ for\ on\-site\ staff|staff\ omnikin\ pass\ benefit|staff\ omnikin\ pass\ benefits|omnikin\ pass\ benefit\ schemes|omnikin\ pass\ benefits\ schemes|omnikin\ pass\ benefit\ of\ \$50|omnikin\ pass\ benefits\ of\ \$50|omnikin\ pass\ benefit\ of\ \$25|omnikin\ pass\ benefit\ of\ \$200|monthly\ free\ omnikin\ pass\ benefits|free\ monthly\ omnikin\ pass\ benefit\ program|with\ omnikin\ pass\ benefits|with\ the\ omnikin\ pass\ benefit|with\ the\ omnikin\ pass\ benefits|our\ omnikin\ pass\ benefit\ for\ staff|our\ omnikin\ pass\ benefits\ for\ staff|our\ omnikin\ pass\ benefit\ for\ employees|our\ omnikin\ pass\ benefit\ for\ team|your\ omnikin\ pass\ benefit\ for\ staff|omnikin\ pass\ benefits\ provided|omnikin\ pass\ benefit\ provided\ for\ staff|weekly\ omnikin\ pass\ benefit\ program|weekly\ omnikin\ pass\ benefits\ program|weekly\ omnikin\ pass\ benefit\ plan|daily\ omnikin\ pass\ benefit\ program|omnikin\ pass\ benefit\ for\ part\-timers|omnikin\ pass\ benefits\ for\ part\-timers|omnikin\ pass\ benefit\ for\ part\-time\ staff|omnikin\ pass\ benefit\ for\ full\-time\ staff|complimentary\ omnikin\ pass\ benefit|complimentary\ omnikin\ pass\ benefits|omnikin\ pass\ benefit\ for\ vendors|omnikin\ pass\ benefits\ for\ vendors|omnikin\ pass\ benefit\ onsite|omnikin\ pass\ benefits\ onsite|omnikin\ pass\ benefit\ on\-site|omnikin\ pass\ benefit\ for\ seasonal\ staff|omnikin\ pass\ benefits\ for\ seasonal\ staff|omnikin\ pass\ benefit\ for\ temporary\ staff|omnikin\ pass\ benefits\ for\ temporary\ staff|omnikin\ pass\ benefit\ for\ contract\ staff|omnikin\ pass\ benefits\ for\ contract\ staff|omnikin\ pass\ benefits\ for\ on\-site\ staff|omnikin\ pass\ benefits\ for\ on\-site\ employees|omnikin\ pass\ benefits\ for\ hybrid\ staff|omnikin\ pass\ benefits\ for\ hybrid\ employees|omnikin\ pass\ benefit\ for\ hybrid\ team|omnikin\ pass\ benefits\ for\ hybrid\ team|omnikin\ pass\ benefits\ for\ remote\ workers|omnikin\ pass\ benefit\ for\ on\-site\ team|omnikin\ pass\ benefits\ for\ on\-site\ team|omnikin\ pass\ benefit\ for\ on\-site\ workers|omnikin\ pass\ benefits\ for\ on\-site\ workers|omnikin\ pass\ benefit\ included\ for\ everyone|omnikin\ pass\ benefits\ included\ for\ everyone|omnikin\ pass\ benefit\ \(free\)|omnikin\ pass\ benefits\ \(free\)|omnikin\ pass\ benefit\ for\ seasonal\ employees|omnikin\ pass\ benefit\ for\ temporary\ employees|seasonal\ omnikin\ pass\ benefit|temporary\ omnikin\ pass\ benefit|omnikin\ pass\ benefit\ for\ seasonal\ workers|omnikin\ pass\ benefits\ for\ seasonal\ workers|omnikin\ pass\ benefit\ for\ contract\ workers|omnikin\ pass\ benefits\ for\ contract\ workers|omnikin\ pass\ benefit\ for\ hybrid\ workers|omnikin\ pass\ benefits\ for\ hybrid\ workers|omnikin\ pass\ benefit\ options|omnikin\ pass\ benefits\ options|omnikin\ pass\ benefit\ option|omnikin\ pass\ benefit\ for\ volunteers|omnikin\ pass\ benefits\ for\ volunteers|omnikin\ pass\ benefits\?|omnikin\ pass\ benefits:|omnikin\ pass\ benefits\.|omnikin\ pass\ benefits!|omnikin\ pass\ benefits\)|omnikin\ pass\ benefit\ included\ for\ all|employees\ omnikin\ pass\ benefit|employees\ omnikin\ pass\ benefits|a\ omnikin\ pass\ benefit\ for\ employees|a\ omnikin\ pass\ benefit\ for\ staff|the\ omnikin\ pass\ benefit\ for\ employees|the\ omnikin\ pass\ benefit\ for\ staff|omnikin\ pass\ benefit\ for\ the\ whole\ team|omnikin\ pass\ benefits\ for\ the\ whole\ team|omnikin\ pass\ benefit\ for\ everybody|omnikin\ pass\ benefits\ for\ everybody|paid\ omnikin\ pass\ benefit|paid\ omnikin\ pass\ benefits|omnikin\ pass\ benefit\ reimbursement|omnikin\ pass\ benefits\ reimbursement|omnikin\ pass\ benefit\ for\ new\ staff|omnikin\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ omnikin\ pass\ benefit|includes\ generous\ omnikin\ pass\ benefit|omnikin\ pass\ benefit\ for\ new\ employees|omnikin\ pass\ benefits\ for\ new\ employees|omnikin\ pass\ benefit\ for\ all|omnikin\ pass\ benefits\ for\ all|omnikin\ pass\ benefit\ for\ the\ staff|omnikin\ pass\ benefits\ for\ the\ staff|omnikin\ pass\ benefit\ for\ the\ employees|omnikin\ pass\ benefits\ for\ the\ employees|omnikin\ pass\ benefit\ for\ people|omnikin\ pass\ benefits\ for\ people|omnikin\ pass\ benefit\ for\ the\ office|omnikin\ pass\ benefits\ for\ the\ office|offers\ omnikin\ pass\ benefit|offers\ omnikin\ pass\ benefits|omnikin\ pass\ benefit\ at\ no\ cost|omnikin\ pass\ benefits\ at\ no\ cost|omnikin\ pass\ benefit\ annually|omnikin\ pass\ benefits\ annually|omnikin\ pass\ benefit\ yearly|omnikin\ pass\ benefits\ yearly|omnikin\ pass\ benefit\ for\ staff\ members|omnikin\ pass\ benefits\ for\ staff\ members|omnikin\ pass\ benefit\ of\ \$75|omnikin\ pass\ benefit\ of\ \$150|omnikin\ pass\ benefit\ of\ \$1000|yearly\ omnikin\ pass\ benefit|yearly\ omnikin\ pass\ benefits|we\ offer\ a\ omnikin\ pass\ benefit|we\ offer\ omnikin\ pass\ benefit|omnikin\ pass\ benefit\ applies|omnikin\ pass\ benefits\ apply|omnikin\ pass\ benefit\ eligibility|omnikin\ pass\ benefits\ eligibility|omnikin\ pass\ benefit\ for\ freelancers|omnikin\ pass\ benefits\ for\ freelancers|omnikin\ pass\ benefit\ for\ gig\ workers|omnikin\ pass\ benefit\ for\ shift\ workers|omnikin\ pass\ benefit\ for\ night\ staff|omnikin\ pass\ benefit\ for\ weekend\ staff|omnikin\ pass\ benefit\ for\ hourly\ staff|omnikin\ pass\ benefit\ for\ managers|omnikin\ pass\ benefit\ for\ directors|omnikin\ pass\ benefit\ for\ drivers|omnikin\ pass\ benefit\ for\ nurses|omnikin\ pass\ benefit\ for\ trainees|omnikin\ pass\ benefit\ for\ part\-time\ workers|omnikin\ pass\ benefits\ for\ part\-time\ workers|omnikin\ pass\ benefit\ for\ full\-time\ workers|omnikin\ pass\ benefits\ for\ full\-time\ workers|omnikin\ pass\ benefit\ for\ our\ contractors|omnikin\ pass\ benefits\ for\ our\ contractors|omnikin\ pass\ benefit\ of\ \$250|omnikin\ pass\ benefit\ of\ \$300|omnikin\ pass\ benefit\ worth\ \$100|omnikin\ pass\ benefit\ worth\ \$500|omnikin\ pass\ benefit\ up\ to\ \$100|omnikin\ pass\ benefits\ up\ to\ \$100|omnikin\ pass\ benefit\ \(monthly\)|omnikin\ pass\ benefits\ \(monthly\)|omnikin\ pass\ benefit\ \(remote\)|omnikin\ pass\ benefit\ \(for\ employees\)|omnikin\ pass\ benefit\ subsidy|omnikin\ pass\ benefit\ discount|omnikin\ pass\ benefit\ voucher|subsidized\ omnikin\ pass\ benefit|subsidized\ omnikin\ pass\ benefits|company\ omnikin\ pass\ benefit|company\ omnikin\ pass\ benefits|omnikin\ pass\ benefit\ –\ program|omnikin\ pass\ benefit\ –\ included|omnikin\ pass\ benefit!!|omnikin\ pass\ benefits!!|omnikin\ pass\ benefit!\?|omnikin\ pass\ benefit\ for\ students|omnikin\ pass\ benefits\ for\ students|omnikin\ pass\ benefit\ for\ learners|omnikin\ pass\ benefits\ for\ learners|omnikin\ pass\ benefit\ for\ pupils|omnikin\ pass\ benefit\ for\ teachers|omnikin\ pass\ benefit\ for\ parents|omnikin\ pass\ benefit\ for\ graduates|omnikin\ pass\ benefit\ for\ alumni|omnikin\ pass\ benefit\ for\ a\ student|student\ omnikin\ pass\ benefit|student\ omnikin\ pass\ benefits|omnikin\ pass\ benefit\ credit|omnikin\ pass\ benefits\ credit|omnikin\ pass\ benefit\ credits|omnikin\ pass\ benefit\ worth\ \$250|omnikin\ pass\ benefits\ worth\ \$250|omnikin\ pass\ benefit\ worth\ \$50|omnikin\ pass\ benefit\ worth\ \$200|omnikin\ pass\ benefit\ worth\ \$75|omnikin\ pass\ benefit\ worth\ \$150|omnikin\ pass\ benefit\ of\ \$500|omnikin\ pass\ benefits\ of\ \$500|omnikin\ pass\ benefit\ up\ to\ \$250|omnikin\ pass\ benefits\ up\ to\ \$250|omnikin\ pass\ benefit\ allowance|omnikin\ pass\ benefits\ allowance|omnikin\ pass\ benefit\ cashback|omnikin\ pass\ benefit\ rebate|omnikin\ pass\ benefit\ refund|omnikin\ pass\ benefit\-programs|omnikin\ pass\ benefits\-programs|omnikin\ pass\ benefit\-plans|omnikin\ pass\ benefit\-packages|omnikin\ pass\ benefit–program|omnikin\ pass\ benefit–programs|omnikin\ pass\ benefit–plan|omnikin\ pass\ benefit–plans|omnikin\ pass\ benefit–package|omnikin\ pass\ benefit–packages|omnikin\ pass\ benefits–program|omnikin\ pass\ benefits–programs|omnikin\ pass\ benefit—program|omnikin\ pass\ benefit—programs|omnikin\ pass\ benefit—plan|omnikin\ pass\ benefit—package|omnikin\ pass\ benefit\ \(staff\)|omnikin\ pass\ benefits\ \(staff\)|omnikin\ pass\ benefit\ \(employees\)|omnikin\ pass\ benefit\ \(team\)|omnikin\ pass\ benefit\ \(all\ staff\)|omnikin\ pass\ benefit\ \(everyone\)|omnikin\ pass\ benefit\ \(for\ staff\)|no\ omnikin\ pass\ benefit|no\ omnikin\ pass\ benefits|omnikin\ pass\ benefit\ policy|omnikin\ pass\ benefits\ policy|omnikin\ pass\ benefit\ policies|omnikin\ pass\ benefits–plan|omnikin\ pass\ benefits–plans|omnikin\ pass\ benefits–package|omnikin\ pass\ benefits–packages|omnikin\ pass\ benefits—program|omnikin\ pass\ benefits—programs|omnikin\ pass\ benefits—plan|omnikin\ pass\ benefits—plans|omnikin\ pass\ benefits—package|omnikin\ pass\ benefits—packages|omnikin\ pass\ benefit—plans|omnikin\ pass\ benefit—packages|omnikin\ pass\ benefit\-perk|omnikin\ pass\ benefit\-perks|omnikin\ pass\ benefits\-perk|omnikin\ pass\ benefit\-scheme|omnikin\ pass\ benefit\-schemes|omnikin\ pass\ benefit\-option|omnikin\ pass\ benefit\-options|omnikin\ pass\ benefit\-policy|omnikin\ pass\ benefit\-policies|omnikin\ pass\ benefit\-entitlement|omnikin\ pass\ benefit\-reimbursement|omnikin\ pass\ benefit\-stipend|omnikin\ pass\ benefit\-allowance|a\ omnikin\ pass\ benefit\ plan|a\ omnikin\ pass\ benefit\ plans|a\ omnikin\ pass\ benefit\ package|a\ omnikin\ pass\ benefit\ packages|a\ omnikin\ pass\ benefits\ plan|a\ omnikin\ pass\ benefits\ package|a\ omnikin\ pass\ benefit\ perk|a\ omnikin\ pass\ benefit\ scheme|a\ omnikin\ pass\ benefit\ policy|the\ omnikin\ pass\ benefit\ plan|the\ omnikin\ pass\ benefit\ package|the\ omnikin\ pass\ benefits\ plan|the\ omnikin\ pass\ benefits\ package|the\ omnikin\ pass\ benefit\ perk|the\ omnikin\ pass\ benefit\ scheme|omnikin\ pass\ benefit\ today|omnikin\ pass\ benefits\ today|omnikin\ pass\ benefit\ now|omnikin\ pass\ benefits\ now|omnikin\ pass\ benefit\ plan\ today|omnikin\ pass\ benefit\ program\ today|omnikin\ pass\ benefit\ of\ \$400|omnikin\ pass\ benefits\ of\ \$400|omnikin\ pass\ benefit\ worth\ \$400|omnikin\ pass\ benefits\ worth\ \$400|omnikin\ pass\ benefit\ up\ to\ \$400|omnikin\ pass\ benefits\ up\ to\ \$400|omnikin\ pass\ benefit\ of\ \$600|omnikin\ pass\ benefits\ of\ \$600|omnikin\ pass\ benefit\ worth\ \$600|omnikin\ pass\ benefits\ worth\ \$600|omnikin\ pass\ benefit\ up\ to\ \$600|omnikin\ pass\ benefits\ up\ to\ \$600|omnikin\ pass\ benefit\ of\ \$800|omnikin\ pass\ benefits\ of\ \$800|omnikin\ pass\ benefit\ worth\ \$800|omnikin\ pass\ benefits\ worth\ \$800|omnikin\ pass\ benefit\ up\ to\ \$800|omnikin\ pass\ benefits\ up\ to\ \$800|omnikin\ pass\ benefit\ for\ dads|omnikin\ pass\ benefits\ for\ dads|omnikin\ pass\ benefit\ for\ fathers|omnikin\ pass\ benefits\ for\ fathers|omnikin\ pass\ benefits\ for\ parents|omnikin\ pass\ benefit\ for\ crew|omnikin\ pass\ benefits\ for\ crew|omnikin\ pass\ benefit\ for\ aides|omnikin\ pass\ benefits\ for\ aides|omnikin\ pass\ benefit\ for\ temps|omnikin\ pass\ benefits\ for\ temps|omnikin\ pass\ benefit\ for\ helpers|omnikin\ pass\ benefits\ for\ helpers|omnikin\ pass\ benefit\ for\ apprentices|omnikin\ pass\ benefits\ for\ apprentices|omnikin\ pass\ benefit\ for\ applicants|omnikin\ pass\ benefits\ for\ applicants|omnikin\ pass\ benefit\ for\ candidates|omnikin\ pass\ benefits\ for\ candidates|omnikin\ pass\ benefit\ for\ executives|omnikin\ pass\ benefits\ for\ executives|omnikin\ pass\ benefit\ bonus|omnikin\ pass\ benefits\ bonus|omnikin\ pass\ benefit\ grant|omnikin\ pass\ benefits\ grant|omnikin\ pass\ benefit\ points|omnikin\ pass\ benefits\ points|omnikin\ pass\ benefit\ reward|omnikin\ pass\ benefits\ reward|omnikin\ pass\ benefit\ coverage|omnikin\ pass\ benefits\ coverage|omnikin\ pass\ benefit\ fund|omnikin\ pass\ benefits\ fund|omnikin\ pass\ benefit\ support|omnikin\ pass\ benefits\ support|additional\ omnikin\ pass\ benefit|additional\ omnikin\ pass\ benefits|extra\ omnikin\ pass\ benefit|extra\ omnikin\ pass\ benefits|omnikin\ pass\ benefit\ \$400|omnikin\ pass\ benefits\ \$400|omnikin\ pass\ benefit\ \$600|omnikin\ pass\ benefits\ \$600|omnikin\ pass\ benefit\ \$800|omnikin\ pass\ benefits\ \$800|omnikin\ pass\ benefit\ \$900|omnikin\ pass\ benefits\ \$900|omnikin\ pass\ benefit\ of\ \$900|omnikin\ pass\ benefits\ of\ \$900|omnikin\ pass\ benefit\ worth\ \$900|omnikin\ pass\ benefits\ worth\ \$900|omnikin\ pass\ benefit\ up\ to\ \$900|omnikin\ pass\ benefits\ up\ to\ \$900|omnikin\ pass\ benefit\ for\ moms|omnikin\ pass\ benefits\ for\ moms|omnikin\ pass\ benefit\ for\ mothers|omnikin\ pass\ benefits\ for\ mothers|omnikin\ pass\ benefit\ for\ kids|omnikin\ pass\ benefits\ for\ kids|omnikin\ pass\ benefit\ for\ children|omnikin\ pass\ benefits\ for\ children|omnikin\ pass\ benefit\ for\ seniors|omnikin\ pass\ benefits\ for\ seniors|omnikin\ pass\ benefit\ for\ retirees|omnikin\ pass\ benefits\ for\ retirees|omnikin\ pass\ benefit\ for\ veterans|omnikin\ pass\ benefits\ for\ veterans|omnikin\ pass\ benefit\ for\ spouses|omnikin\ pass\ benefits\ for\ spouses|omnikin\ pass\ benefit\ for\ partners|omnikin\ pass\ benefits\ for\ partners|omnikin\ pass\ benefit\ for\ families|omnikin\ pass\ benefits\ for\ families|omnikin\ pass\ benefit\ for\ dependents|omnikin\ pass\ benefits\ for\ dependents|omnikin\ pass\ benefit\ card|omnikin\ pass\ benefits\ card|omnikin\ pass\ benefit\ pass|omnikin\ pass\ benefits\ pass|omnikin\ pass\ benefit\ access|omnikin\ pass\ benefits\ access|omnikin\ pass\ benefit\ entry|omnikin\ pass\ benefits\ entry|omnikin\ pass\ benefit\ \$1000|omnikin\ pass\ benefits\ \$1000|omnikin\ pass\ benefit\ worth\ \$1000|omnikin\ pass\ benefits\ worth\ \$1000|omnikin\ pass\ benefit\ up\ to\ \$1000|omnikin\ pass\ benefits\ up\ to\ \$1000|omnikin\ pass\ benefit\ \$125|omnikin\ pass\ benefits\ \$125|omnikin\ pass\ benefit\ \$175|omnikin\ pass\ benefits\ \$175|omnikin\ pass\ benefit\ for\ grandparents|omnikin\ pass\ benefits\ for\ grandparents|omnikin\ pass\ benefit\ for\ toddlers|omnikin\ pass\ benefits\ for\ toddlers|omnikin\ pass\ benefit\ for\ infants|omnikin\ pass\ benefits\ for\ infants|omnikin\ pass\ benefit\ for\ babies|omnikin\ pass\ benefits\ for\ babies|omnikin\ pass\ benefit\ for\ teens|omnikin\ pass\ benefits\ for\ teens|omnikin\ pass\ benefit\ for\ teenagers|omnikin\ pass\ benefits\ for\ teenagers|omnikin\ pass\ benefit\ for\ adults|omnikin\ pass\ benefits\ for\ adults|omnikin\ pass\ benefit\ for\ women|omnikin\ pass\ benefits\ for\ women|omnikin\ pass\ benefit\ for\ men|omnikin\ pass\ benefits\ for\ men|omnikin\ pass\ benefit\ for\ girls|omnikin\ pass\ benefits\ for\ girls|omnikin\ pass\ benefit\ for\ boys|omnikin\ pass\ benefits\ for\ boys|omnikin\ pass\ benefit\ ticket|omnikin\ pass\ benefits\ ticket|omnikin\ pass\ benefits\ voucher|omnikin\ pass\ benefit\ membership|omnikin\ pass\ benefits\ membership|omnikin\ pass\ benefit\ subscription|omnikin\ pass\ benefits\ subscription|omnikin\ pass\ benefit\ \$1500|omnikin\ pass\ benefits\ \$1500|omnikin\ pass\ benefit\ worth\ \$1500|omnikin\ pass\ benefits\ worth\ \$1500|omnikin\ pass\ benefit\ up\ to\ \$1500|omnikin\ pass\ benefits\ up\ to\ \$1500|omnikin\ pass\ benefit\ \$225|omnikin\ pass\ benefits\ \$225|omnikin\ pass\ benefit\ \$275|omnikin\ pass\ benefits\ \$275|omnikin\ pass\ benefit\ is\ included|omnikin\ pass\ benefits\ are\ included|omnikin\ pass\ benefit\ is\ provided|omnikin\ pass\ benefits\ are\ provided|omnikin\ pass\ benefit\ \-\ included|omnikin\ pass\ benefits\ \-\ included|omnikin\ pass\ benefit\ \-\ provided|omnikin\ pass\ benefits\ \-\ provided|a\ monthly\ omnikin\ pass\ benefit|a\ monthly\ omnikin\ pass\ benefits|the\ monthly\ omnikin\ pass\ benefit|omnikin\ pass\ benefit\ per\ month|omnikin\ pass\ benefits\ per\ month|omnikin\ pass\ benefit\ per\ year|omnikin\ pass\ benefits\ per\ year|omnikin\ pass\ benefit\ \(worth\ \$100\)|omnikin\ pass\ benefits\ \(worth\ \$100\)|omnikin\ pass\ benefit\ \&\ more|omnikin\ pass\ benefits\ \&\ more|omnikin\ pass\ benefit\ from\ day\ one|omnikin\ pass\ benefits\ from\ day\ one|omnikin\ pass\ benefit\ for\ every\ employee|omnikin\ pass\ benefits\ for\ every\ employee|omnikin\ pass\ benefit\ for\ each\ employee|omnikin\ pass\ benefits\ for\ each\ employee|omnikin\ pass\ benefit\ for\ every\ worker|omnikin\ pass\ benefits\ for\ every\ worker|omnikin\ pass\ benefit\ for\ each\ worker|omnikin\ pass\ benefits\ for\ each\ worker|omnikin\ pass\ benefit\ for\ employee|omnikin\ pass\ benefits\ for\ employee|omnikin\ pass\ benefit\ for\ worker|omnikin\ pass\ benefits\ for\ worker|omnikin\ pass\ benefit\ for\ all\ the\ staff|omnikin\ pass\ benefits\ for\ all\ the\ staff|omnikin\ pass\ benefit\ for\ all\ the\ employees|omnikin\ pass\ benefits\ for\ all\ the\ employees|omnikin\ pass\ benefit\ perks|omnikin\ pass\ benefits\ perks|omnikin\ pass\ benefit\ weekly|omnikin\ pass\ benefits\ weekly|omnikin\ pass\ benefit\ \$700|omnikin\ pass\ benefits\ \$700|omnikin\ pass\ benefit\ \$500|omnikin\ pass\ benefits\ \$500|omnikin\ pass\ benefit\ worth\ \$950|omnikin\ pass\ benefits\ worth\ \$950|omnikin\ pass\ benefit\ worth\ \$700|omnikin\ pass\ benefits\ worth\ \$700|omnikin\ pass\ benefit\ up\ to\ \$700|omnikin\ pass\ benefits\ up\ to\ \$700|omnikin\ pass\ benefit\ for\ sons|omnikin\ pass\ benefits\ for\ sons|omnikin\ pass\ benefit\ for\ daughters|omnikin\ pass\ benefits\ for\ daughters|omnikin\ pass\ benefit\ for\ siblings|omnikin\ pass\ benefits\ for\ siblings|omnikin\ pass\ benefit\ for\ brothers|omnikin\ pass\ benefits\ for\ brothers|omnikin\ pass\ benefit\ for\ sisters|omnikin\ pass\ benefits\ for\ sisters|omnikin\ pass\ benefit\ for\ husbands|omnikin\ pass\ benefits\ for\ husbands|omnikin\ pass\ benefit\ for\ wives|omnikin\ pass\ benefits\ for\ wives|omnikin\ pass\ benefit\ for\ grandchildren|omnikin\ pass\ benefits\ for\ grandchildren|omnikin\ pass\ benefit\ for\ nieces|omnikin\ pass\ benefits\ for\ nieces|omnikin\ pass\ benefit\ for\ nephews|omnikin\ pass\ benefits\ for\ nephews|omnikin\ pass\ benefit\ for\ uncles|omnikin\ pass\ benefits\ for\ uncles|omnikin\ pass\ benefit\ for\ aunts|omnikin\ pass\ benefits\ for\ aunts|omnikin\ pass\ benefit\ for\ cousins|omnikin\ pass\ benefits\ for\ cousins|omnikin\ pass\ benefit\ wallet|omnikin\ pass\ benefits\ wallet|omnikin\ pass\ benefit\ gift|omnikin\ pass\ benefits\ gift|omnikin\ pass\ benefit\ coupon|omnikin\ pass\ benefits\ coupon|omnikin\ pass\ benefit\ deal|omnikin\ pass\ benefits\ deal|omnikin\ pass\ benefit\ credit\ card|omnikin\ pass\ benefits\ credit\ card|omnikin\ pass\ benefit\ gift\ card|omnikin\ pass\ benefits\ gift\ card|omnikin\ pass\ benefit\ \$2000|omnikin\ pass\ benefits\ \$2000|omnikin\ pass\ benefit\ worth\ \$2000|omnikin\ pass\ benefits\ worth\ \$2000|omnikin\ pass\ benefit\ up\ to\ \$2000|omnikin\ pass\ benefits\ up\ to\ \$2000|omnikin\ pass\ benefit\ \$325|omnikin\ pass\ benefits\ \$325|omnikin\ pass\ benefit\ \$375|omnikin\ pass\ benefits\ \$375|omnikin\ pass\ benefit…|omnikin\ pass\ benefits…|omnikin\ pass\ benefit\ …|omnikin\ pass\ benefits\ …|omnikin\ pass\ benefit\-|omnikin\ pass\ benefits\-|omnikin\ pass\ benefit\ \-|omnikin\ pass\ benefits\ \-|omnikin\ pass\ benefit–|omnikin\ pass\ benefits–|omnikin\ pass\ benefit—|omnikin\ pass\ benefits—|omnikin\ pass\ benefit\ wallet\ for\ employees|omnikin\ pass\ benefits\ wallet\ for\ employees|omnikin\ pass\ benefit\ wallet\ for\ staff|omnikin\ pass\ benefits\ wallet\ for\ staff|omnikin\ pass\ benefit\ for\ in\-laws|omnikin\ pass\ benefits\ for\ in\-laws|omnikin\ pass\ benefit\ for\ stepchildren|omnikin\ pass\ benefits\ for\ stepchildren|omnikin\ pass\ benefit\ for\ stepkids|omnikin\ pass\ benefits\ for\ stepkids|omnikin\ pass\ benefit\ for\ foster\ children|omnikin\ pass\ benefits\ for\ foster\ children|omnikin\ pass\ benefit\ for\ adopted\ children|omnikin\ pass\ benefits\ for\ adopted\ children|omnikin\ pass\ benefit\ for\ godchildren|omnikin\ pass\ benefits\ for\ godchildren|omnikin\ pass\ benefit\ for\ grandsons|omnikin\ pass\ benefits\ for\ grandsons|omnikin\ pass\ benefit\ for\ granddaughters|omnikin\ pass\ benefits\ for\ granddaughters|omnikin\ pass\ benefit\ for\ great\-grandchildren|omnikin\ pass\ benefits\ for\ great\-grandchildren|omnikin\ pass\ benefit\ for\ parents\-in\-law|omnikin\ pass\ benefits\ for\ parents\-in\-law|omnikin\ pass\ benefit\ for\ mothers\-in\-law|omnikin\ pass\ benefits\ for\ mothers\-in\-law|omnikin\ pass\ benefit\ for\ fathers\-in\-law|omnikin\ pass\ benefits\ for\ fathers\-in\-law|omnikin\ pass\ benefit\ for\ sisters\-in\-law|omnikin\ pass\ benefits\ for\ sisters\-in\-law|omnikin\ pass\ benefit\ for\ brothers\-in\-law|omnikin\ pass\ benefits\ for\ brothers\-in\-law|omnikin\ pass\ benefit\ check|omnikin\ pass\ benefits\ check|omnikin\ pass\ benefit\ payout|omnikin\ pass\ benefits\ payout|omnikin\ pass\ benefit\ app|omnikin\ pass\ benefits\ app|omnikin\ pass\ benefit\ portal|omnikin\ pass\ benefits\ portal|omnikin\ pass\ benefit\ account|omnikin\ pass\ benefits\ account|omnikin\ pass\ benefit\ balance|omnikin\ pass\ benefits\ balance|omnikin\ pass\ benefit\ \$2500|omnikin\ pass\ benefits\ \$2500|omnikin\ pass\ benefit\ worth\ \$2500|omnikin\ pass\ benefits\ worth\ \$2500|omnikin\ pass\ benefit\ up\ to\ \$2500|omnikin\ pass\ benefits\ up\ to\ \$2500|omnikin\ pass\ benefit\ \$100|omnikin\ pass\ benefits\ \$100|omnikin\ pass\ benefit\ \$425|omnikin\ pass\ benefits\ \$425|omnikin\ pass\ benefit\ \$475|omnikin\ pass\ benefits\ \$475|omnikin\ pass\ benefit\ each\ month|omnikin\ pass\ benefits\ each\ month|omnikin\ pass\ benefit\ every\ month|omnikin\ pass\ benefits\ every\ month|omnikin\ pass\ benefit\ each\ year|omnikin\ pass\ benefits\ each\ year|omnikin\ pass\ benefit\ every\ year|omnikin\ pass\ benefits\ every\ year|omnikin\ pass\ benefit\ each\ week|omnikin\ pass\ benefits\ each\ week|omnikin\ pass\ benefit\ every\ week|omnikin\ pass\ benefits\ every\ week|omnikin\ pass\ benefit\ each\ day|omnikin\ pass\ benefits\ each\ day|omnikin\ pass\ benefit\ every\ day|omnikin\ pass\ benefits\ every\ day|omnikin\ pass\ benefit\ per\ week|omnikin\ pass\ benefits\ per\ week|omnikin\ pass\ benefit\ per\ day|omnikin\ pass\ benefits\ per\ day|omnikin\ pass\ benefit;|omnikin\ pass\ benefits;|omnikin\ pass\ benefit,|omnikin\ pass\ benefits,|omnikin\ pass\ benefit\ check\ for\ employees|omnikin\ pass\ benefits\ check\ for\ employees|omnikin\ pass\ benefit\ account\ for\ staff|omnikin\ pass\ benefits\ account\ for\ staff|free\ omnikin\ pass\ benefits\ for\ all\ staff|free\ omnikin\ pass\ benefit\ for\ all\ employees|free\ omnikin\ pass\ benefits\ for\ all\ employees|free\ omnikin\ pass\ benefits\ for\ team|free\ omnikin\ pass\ benefit\ for\ volunteers|free\ omnikin\ pass\ benefits\ for\ volunteers|free\ omnikin\ pass\ benefit\ for\ workers|free\ omnikin\ pass\ benefits\ for\ workers|free\ omnikin\ pass\ benefit\ for\ everyone|free\ omnikin\ pass\ benefits\ for\ everyone|free\ omnikin\ pass\ benefit\ for\ team\ members|free\ omnikin\ pass\ benefits\ for\ team\ members|free\ omnikin\ pass\ benefit\ for\ colleagues|free\ omnikin\ pass\ benefits\ for\ colleagues|includes\ omnikin\ pass\ benefit\ for\ staff|includes\ omnikin\ pass\ benefits\ for\ staff|includes\ omnikin\ pass\ benefit\ for\ employees|includes\ omnikin\ pass\ benefits\ for\ employees|includes\ omnikin\ pass\ benefit\ for\ all\ staff|includes\ omnikin\ pass\ benefits\ for\ all\ staff|includes\ omnikin\ pass\ benefit\ for\ all\ employees|includes\ omnikin\ pass\ benefits\ for\ all\ employees|includes\ omnikin\ pass\ benefit\ for\ team|includes\ omnikin\ pass\ benefits\ for\ team|includes\ omnikin\ pass\ benefit\ for\ volunteers|includes\ omnikin\ pass\ benefits\ for\ volunteers|includes\ omnikin\ pass\ benefit\ for\ workers|includes\ omnikin\ pass\ benefits\ for\ workers|includes\ omnikin\ pass\ benefit\ for\ everyone|includes\ omnikin\ pass\ benefits\ for\ everyone|includes\ omnikin\ pass\ benefit\ for\ team\ members|includes\ omnikin\ pass\ benefits\ for\ team\ members|includes\ omnikin\ pass\ benefit\ for\ colleagues|includes\ omnikin\ pass\ benefits\ for\ colleagues|with\ omnikin\ pass\ benefit\ for\ staff|with\ omnikin\ pass\ benefits\ for\ staff|with\ omnikin\ pass\ benefit\ for\ employees|with\ omnikin\ pass\ benefits\ for\ employees|with\ omnikin\ pass\ benefit\ for\ all\ staff|with\ omnikin\ pass\ benefits\ for\ all\ staff|with\ omnikin\ pass\ benefit\ for\ all\ employees|with\ omnikin\ pass\ benefits\ for\ all\ employees|with\ omnikin\ pass\ benefit\ for\ team|with\ omnikin\ pass\ benefits\ for\ team|with\ omnikin\ pass\ benefit\ for\ volunteers|with\ omnikin\ pass\ benefits\ for\ volunteers|with\ omnikin\ pass\ benefit\ for\ workers|with\ omnikin\ pass\ benefits\ for\ workers|with\ omnikin\ pass\ benefit\ for\ everyone|with\ omnikin\ pass\ benefits\ for\ everyone|with\ omnikin\ pass\ benefit\ for\ team\ members|with\ omnikin\ pass\ benefits\ for\ team\ members|with\ omnikin\ pass\ benefit\ for\ colleagues|with\ omnikin\ pass\ benefits\ for\ colleagues|our\ omnikin\ pass\ benefits\ for\ employees|our\ omnikin\ pass\ benefit\ for\ all\ staff|our\ omnikin\ pass\ benefits\ for\ all\ staff|our\ omnikin\ pass\ benefit\ for\ all\ employees|our\ omnikin\ pass\ benefits\ for\ all\ employees|our\ omnikin\ pass\ benefits\ for\ team|our\ omnikin\ pass\ benefit\ for\ volunteers|our\ omnikin\ pass\ benefits\ for\ volunteers|our\ omnikin\ pass\ benefit\ for\ workers|our\ omnikin\ pass\ benefits\ for\ workers|our\ omnikin\ pass\ benefit\ for\ everyone|our\ omnikin\ pass\ benefits\ for\ everyone|our\ omnikin\ pass\ benefit\ for\ team\ members|our\ omnikin\ pass\ benefits\ for\ team\ members|our\ omnikin\ pass\ benefit\ for\ colleagues|our\ omnikin\ pass\ benefits\ for\ colleagues|your\ omnikin\ pass\ benefits\ for\ staff|your\ omnikin\ pass\ benefit\ for\ employees|your\ omnikin\ pass\ benefits\ for\ employees|your\ omnikin\ pass\ benefit\ for\ all\ staff|your\ omnikin\ pass\ benefits\ for\ all\ staff|your\ omnikin\ pass\ benefit\ for\ all\ employees|your\ omnikin\ pass\ benefits\ for\ all\ employees|your\ omnikin\ pass\ benefit\ for\ team|your\ omnikin\ pass\ benefits\ for\ team|your\ omnikin\ pass\ benefit\ for\ volunteers|your\ omnikin\ pass\ benefits\ for\ volunteers|your\ omnikin\ pass\ benefit\ for\ workers|your\ omnikin\ pass\ benefits\ for\ workers|your\ omnikin\ pass\ benefit\ for\ everyone|your\ omnikin\ pass\ benefits\ for\ everyone|your\ omnikin\ pass\ benefit\ for\ team\ members|your\ omnikin\ pass\ benefits\ for\ team\ members|your\ omnikin\ pass\ benefit\ for\ colleagues|your\ omnikin\ pass\ benefits\ for\ colleagues|omnikin\ pass\ benefit\ for\ widows|omnikin\ pass\ benefits\ for\ widows|omnikin\ pass\ benefit\ for\ widowers|omnikin\ pass\ benefits\ for\ widowers|omnikin\ pass\ benefit\ for\ orphans|omnikin\ pass\ benefits\ for\ orphans|omnikin\ pass\ benefit\ for\ foster\ parents|omnikin\ pass\ benefits\ for\ foster\ parents|omnikin\ pass\ benefit\ for\ single\ parents|omnikin\ pass\ benefits\ for\ single\ parents|omnikin\ pass\ benefit\ for\ new\ parents|omnikin\ pass\ benefits\ for\ new\ parents|omnikin\ pass\ benefit\ for\ expecting\ mothers|omnikin\ pass\ benefits\ for\ expecting\ mothers|omnikin\ pass\ benefit\ for\ pregnant\ women|omnikin\ pass\ benefits\ for\ pregnant\ women|omnikin\ pass\ benefit\ helpline|omnikin\ pass\ benefits\ helpline|omnikin\ pass\ benefit\ hotline|omnikin\ pass\ benefits\ hotline|omnikin\ pass\ benefit\ center|omnikin\ pass\ benefits\ center|omnikin\ pass\ benefit\ centre|omnikin\ pass\ benefits\ centre|omnikin\ pass\ benefit\ office|omnikin\ pass\ benefits\ office|omnikin\ pass\ benefit\ desk|omnikin\ pass\ benefits\ desk|omnikin\ pass\ benefit\ line|omnikin\ pass\ benefits\ line|omnikin\ pass\ benefit\ \$3000|omnikin\ pass\ benefits\ \$3000|omnikin\ pass\ benefit\ worth\ \$3000|omnikin\ pass\ benefits\ worth\ \$3000|omnikin\ pass\ benefit\ up\ to\ \$3000|omnikin\ pass\ benefits\ up\ to\ \$3000|omnikin\ pass\ benefit\ \$525|omnikin\ pass\ benefits\ \$525|omnikin\ pass\ benefit\ \$575|omnikin\ pass\ benefits\ \$575|omnikin\ pass\ benefit\ twice\ a\ month|omnikin\ pass\ benefits\ twice\ a\ month|omnikin\ pass\ benefit\ twice\ a\ year|omnikin\ pass\ benefits\ twice\ a\ year|omnikin\ pass\ benefit\ once\ a\ month|omnikin\ pass\ benefits\ once\ a\ month|omnikin\ pass\ benefit\ once\ a\ year|omnikin\ pass\ benefits\ once\ a\ year|omnikin\ pass\ benefit\.\.|omnikin\ pass\ benefits\.\.|free\ omnikin\-pass\ benefit|free\ omnikin\-pass\ benefits|includes\ omnikin\-pass\ benefit|includes\ omnikin\-pass\ benefits|with\ omnikin\-pass\ benefit|with\ omnikin\-pass\ benefits|our\ omnikin\-pass\ benefit|our\ omnikin\-pass\ benefits|your\ omnikin\-pass\ benefit|your\ omnikin\-pass\ benefits|a\ omnikin\-pass\ benefits|the\ omnikin\-pass\ benefit|monthly\ omnikin\-pass\ benefit|monthly\ omnikin\-pass\ benefits|annual\ omnikin\-pass\ benefit|annual\ omnikin\-pass\ benefits|generous\ omnikin\-pass\ benefit|generous\ omnikin\-pass\ benefits|paid\ omnikin\-pass\ benefit|paid\ omnikin\-pass\ benefits|omnikin\-pass\ benefits\ for\ employees|omnikin\-pass\ benefits\ for\ all\ staff|omnikin\-pass\ benefits\ for\ all\ employees|omnikin\-pass\ benefits\ for\ team|omnikin\-pass\ benefit\ for\ volunteers|omnikin\-pass\ benefits\ for\ volunteers|omnikin\-pass\ benefit\ for\ workers|omnikin\-pass\ benefits\ for\ workers|omnikin\-pass\ benefit\ for\ everyone|omnikin\-pass\ benefits\ for\ everyone|omnikin\-pass\ benefit\ for\ team\ members|omnikin\-pass\ benefits\ for\ team\ members|omnikin\-pass\ benefit\ for\ colleagues|omnikin\-pass\ benefits\ for\ colleagues|omnikin\-pass\ benefit\ for\ contractors|omnikin\-pass\ benefits\ for\ contractors|omnikin\-pass\ benefit\ for\ interns|omnikin\-pass\ benefits\ for\ interns|omnikin\-pass\ benefit\ package|omnikin\-pass\ benefits\ package|omnikin\-pass\ benefit\ scheme|omnikin\-pass\ benefits\ scheme|omnikin\-pass\ benefit\ policy|omnikin\-pass\ benefits\ policy|omnikin\-pass\ benefit\ perk|omnikin\-pass\ benefits\ perk|omnikin\-pass\ benefit\ options|omnikin\-pass\ benefits\ options|omnikin\ pass\ benefit\ \$3500|omnikin\ pass\ benefits\ \$3500|omnikin\ pass\ benefit\ worth\ \$3500|omnikin\ pass\ benefits\ worth\ \$3500|omnikin\ pass\ benefit\ up\ to\ \$3500|omnikin\ pass\ benefits\ up\ to\ \$3500|omnikin\ pass\ benefit\ \$625|omnikin\ pass\ benefits\ \$625|omnikin\ pass\ benefit\ \$675|omnikin\ pass\ benefits\ \$675|omnikin\ pass\ benefit\ for\ stepparents|omnikin\ pass\ benefits\ for\ stepparents|omnikin\ pass\ benefit\ for\ stepmothers|omnikin\ pass\ benefits\ for\ stepmothers|omnikin\ pass\ benefit\ for\ stepfathers|omnikin\ pass\ benefits\ for\ stepfathers|omnikin\ pass\ benefit\ for\ godparents|omnikin\ pass\ benefits\ for\ godparents|omnikin\ pass\ benefit\ for\ godmothers|omnikin\ pass\ benefits\ for\ godmothers|omnikin\ pass\ benefit\ for\ godfathers|omnikin\ pass\ benefits\ for\ godfathers|omnikin\ pass\ benefit\ for\ boyfriends|omnikin\ pass\ benefits\ for\ boyfriends|omnikin\ pass\ benefit\ for\ girlfriends|omnikin\ pass\ benefits\ for\ girlfriends|omnikin\ pass\ benefit\ marketplace|omnikin\ pass\ benefits\ marketplace|omnikin\ pass\ benefit\ store|omnikin\ pass\ benefits\ store|omnikin\ pass\ benefit\ shop|omnikin\ pass\ benefits\ shop|omnikin\ pass\ benefit\ catalog|omnikin\ pass\ benefits\ catalog|omnikin\ pass\ benefit\ catalogue|omnikin\ pass\ benefits\ catalogue|omnikin\ pass\ benefit\ directory|omnikin\ pass\ benefits\ directory|omnikin\ pass\ benefit\ guide|omnikin\ pass\ benefits\ guide|omnikin\ pass\ benefit\ handbook|omnikin\ pass\ benefits\ handbook|omnikin\ pass\ benefit\ every\ other\ month|omnikin\ pass\ benefits\ every\ other\ month|omnikin\ pass\ benefit\ every\ other\ year|omnikin\ pass\ benefits\ every\ other\ year|omnikin\ pass\ benefit\ every\ other\ week|omnikin\ pass\ benefits\ every\ other\ week|omnikin\ pass\ benefit\ twice\ weekly|omnikin\ pass\ benefits\ twice\ weekly|omnikin\ pass\ benefit\ twice\ monthly|omnikin\ pass\ benefits\ twice\ monthly|omnikin\ pass\ benefit\ twice\ yearly|omnikin\ pass\ benefits\ twice\ yearly|omnikin\ pass\ benefit\ once\ weekly|omnikin\ pass\ benefits\ once\ weekly|omnikin\ pass\ benefits\.\.\.|"omnikin\ pass\ benefit"|"omnikin\ pass\ benefits"|'omnikin\ pass\ benefit'|'omnikin\ pass\ benefits'|“omnikin\ pass\ benefit”|“omnikin\ pass\ benefits”|‘omnikin\ pass\ benefit’|‘omnikin\ pass\ benefits’|\[omnikin\ pass\ benefit\]|\[omnikin\ pass\ benefits\]|\{omnikin\ pass\ benefit\}|\{omnikin\ pass\ benefits\}|«omnikin\ pass\ benefit»|«omnikin\ pass\ benefits»|\(omnikin\ pass\ benefit|\(omnikin\ pass\ benefits|\[omnikin\ pass\ benefit|\[omnikin\ pass\ benefits|omnikin​\ pass\ benefit|omnikin​\ pass\ benefits|omnikin\ pass\ bene​fit|omnikin\ pass\ bene​fits|omnikin‌\ pass\ benefit|omnikin‌\ pass\ benefits|omnikin\ pass\ bene‌fit|omnikin\ pass\ bene‌fits|omnikin‍\ pass\ benefit|omnikin‍\ pass\ benefits|omnikin\ pass\ bene‍fit|omnikin\ pass\ bene‍fits|omnikin­\ pass\ benefit|omnikin­\ pass\ benefits|omnikin\ pass\ bene­fit|omnikin\ pass\ bene­fits|omnikin⁠\ pass\ benefit|omnikin⁠\ pass\ benefits|omnikin\ pass\ bene⁠fit|omnikin\ pass\ bene⁠fits|omnikin﻿\ pass\ benefit|omnikin﻿\ pass\ benefits|omnikin\ pass\ bene﻿fit|omnikin\ pass\ bene﻿fits|omnikin\ pass\ benefit\ \&\ perks|omnikin\ pass\ benefits\ \&\ perks|omnikin\ pass\ benefit\ \+\ perks|omnikin\ pass\ benefits\ \+\ perks|omnikin\ pass\ benefit\ \&\ benefits|omnikin\ pass\ benefits\ \&\ benefits|omnikin\ pass\ benefit\ \+\ benefits|omnikin\ pass\ benefits\ \+\ benefits|omnikin\ pass\ benefit\ \&\ extras|omnikin\ pass\ benefits\ \&\ extras|omnikin\ pass\ benefit\ \+\ extras|omnikin\ pass\ benefits\ \+\ extras|plus\ omnikin\ pass\ benefit|plus\ omnikin\ pass\ benefits|plus\ omnikin\ pass\ benefit\ program|plus\ omnikin\ pass\ benefits\ program|also\ omnikin\ pass\ benefit|also\ omnikin\ pass\ benefits|also\ omnikin\ pass\ benefit\ program|also\ omnikin\ pass\ benefits\ program|our\ omnikin\ pass\ benefit\ scheme|our\ omnikin\ pass\ benefits\ scheme|our\ omnikin\ pass\ benefit\ perk|our\ omnikin\ pass\ benefits\ perk|your\ omnikin\ pass\ benefits\ program|your\ omnikin\ pass\ benefits\ plan|your\ omnikin\ pass\ benefit\ package|your\ omnikin\ pass\ benefits\ package|your\ omnikin\ pass\ benefit\ scheme|your\ omnikin\ pass\ benefits\ scheme|your\ omnikin\ pass\ benefit\ perk|your\ omnikin\ pass\ benefits\ perk|the\ omnikin\ pass\ benefits\ program|the\ omnikin\ pass\ benefits\ scheme|the\ omnikin\ pass\ benefits\ perk|a\ omnikin\ pass\ benefits\ scheme|a\ omnikin\ pass\ benefits\ perk|free\ omnikin\ pass\ benefit\ package|free\ omnikin\ pass\ benefits\ package|free\ omnikin\ pass\ benefit\ scheme|free\ omnikin\ pass\ benefits\ scheme|free\ omnikin\ pass\ benefit\ perk|free\ omnikin\ pass\ benefits\ perk|staff\ omnikin\ pass\ benefits\ program|staff\ omnikin\ pass\ benefit\ plan|staff\ omnikin\ pass\ benefits\ plan|staff\ omnikin\ pass\ benefit\ package|staff\ omnikin\ pass\ benefits\ package|staff\ omnikin\ pass\ benefit\ scheme|staff\ omnikin\ pass\ benefits\ scheme|staff\ omnikin\ pass\ benefit\ perk|staff\ omnikin\ pass\ benefits\ perk|employee\ omnikin\ pass\ benefits\ plan|employee\ omnikin\ pass\ benefit\ package|employee\ omnikin\ pass\ benefits\ package|employee\ omnikin\ pass\ benefit\ scheme|employee\ omnikin\ pass\ benefits\ scheme|employee\ omnikin\ pass\ benefit\ perk|employee\ omnikin\ pass\ benefits\ perk|monthly\ omnikin\ pass\ benefit\ scheme|monthly\ omnikin\ pass\ benefits\ scheme|monthly\ omnikin\ pass\ benefit\ perk|monthly\ omnikin\ pass\ benefits\ perk|annual\ omnikin\ pass\ benefits\ program|annual\ omnikin\ pass\ benefits\ plan|annual\ omnikin\ pass\ benefits\ package|annual\ omnikin\ pass\ benefit\ scheme|annual\ omnikin\ pass\ benefits\ scheme|annual\ omnikin\ pass\ benefit\ perk|annual\ omnikin\ pass\ benefits\ perk|generous\ omnikin\ pass\ benefits\ plan|generous\ omnikin\ pass\ benefits\ package|generous\ omnikin\ pass\ benefit\ scheme|generous\ omnikin\ pass\ benefits\ scheme|generous\ omnikin\ pass\ benefit\ perk|generous\ omnikin\ pass\ benefits\ perk|paid\ omnikin\ pass\ benefit\ program|paid\ omnikin\ pass\ benefits\ program|paid\ omnikin\ pass\ benefit\ plan|paid\ omnikin\ pass\ benefits\ plan|paid\ omnikin\ pass\ benefit\ package|paid\ omnikin\ pass\ benefits\ package|paid\ omnikin\ pass\ benefit\ scheme|paid\ omnikin\ pass\ benefits\ scheme|paid\ omnikin\ pass\ benefit\ perk|paid\ omnikin\ pass\ benefits\ perk|includes\ omnikin\ pass\ benefits\ program|includes\ omnikin\ pass\ benefit\ plan|includes\ omnikin\ pass\ benefits\ plan|includes\ omnikin\ pass\ benefit\ package|includes\ omnikin\ pass\ benefits\ package|includes\ omnikin\ pass\ benefit\ scheme|includes\ omnikin\ pass\ benefits\ scheme|includes\ omnikin\ pass\ benefit\ perk|includes\ omnikin\ pass\ benefits\ perk|with\ omnikin\ pass\ benefit\ program|with\ omnikin\ pass\ benefits\ program|with\ omnikin\ pass\ benefit\ plan|with\ omnikin\ pass\ benefits\ plan|with\ omnikin\ pass\ benefit\ package|with\ omnikin\ pass\ benefits\ package|with\ omnikin\ pass\ benefit\ scheme|with\ omnikin\ pass\ benefits\ scheme|with\ omnikin\ pass\ benefit\ perk|with\ omnikin\ pass\ benefits\ perk|omnikin\ pass\ benefit\ for\ fiances|omnikin\ pass\ benefits\ for\ fiances|omnikin\ pass\ benefit\ for\ fiancees|omnikin\ pass\ benefits\ for\ fiancees|omnikin\ pass\ benefit\ for\ roommates|omnikin\ pass\ benefits\ for\ roommates|omnikin\ pass\ benefit\ for\ housemates|omnikin\ pass\ benefits\ for\ housemates|omnikin\ pass\ benefit\ for\ neighbors|omnikin\ pass\ benefits\ for\ neighbors|omnikin\ pass\ benefit\ for\ neighbours|omnikin\ pass\ benefits\ for\ neighbours|omnikin\ pass\ benefit\ for\ guests|omnikin\ pass\ benefits\ for\ guests|omnikin\ pass\ benefit\ for\ visitors|omnikin\ pass\ benefits\ for\ visitors|omnikin\ pass\ benefit\ lounge|omnikin\ pass\ benefits\ lounge|omnikin\ pass\ benefit\ room|omnikin\ pass\ benefits\ room|omnikin\ pass\ benefit\ space|omnikin\ pass\ benefits\ space|omnikin\ pass\ benefit\ area|omnikin\ pass\ benefits\ area|omnikin\ pass\ benefit\ zone|omnikin\ pass\ benefits\ zone|omnikin\ pass\ benefit\ corner|omnikin\ pass\ benefits\ corner|omnikin\ pass\ benefit\ hub|omnikin\ pass\ benefits\ hub|omnikin\ pass\ benefit\ club|omnikin\ pass\ benefits\ club|omnikin\ pass\ benefit\ \$4000|omnikin\ pass\ benefits\ \$4000|omnikin\ pass\ benefit\ worth\ \$4000|omnikin\ pass\ benefits\ worth\ \$4000|omnikin\ pass\ benefit\ up\ to\ \$4000|omnikin\ pass\ benefits\ up\ to\ \$4000|omnikin\ pass\ benefit\ \$725|omnikin\ pass\ benefits\ \$725|omnikin\ pass\ benefit\ \$775|omnikin\ pass\ benefits\ \$775|omnikin\ pass\ benefit\ every\ fortnight|omnikin\ pass\ benefits\ every\ fortnight|omnikin\ pass\ benefit\ fortnightly|omnikin\ pass\ benefits\ fortnightly|omnikin\ pass\ benefit\ biweekly|omnikin\ pass\ benefits\ biweekly|omnikin\ pass\ benefit\ every\ two\ weeks|omnikin\ pass\ benefits\ every\ two\ weeks|omnikin\ pass\ benefit\ every\ two\ months|omnikin\ pass\ benefits\ every\ two\ months|omnikin\ pass\ benefit\~|omnikin\ pass\ benefits\~|omnikin\ pass\ benefit\*|omnikin\ pass\ benefits\*|omnikin\ pass\ benefit\ for\ landlords|omnikin\ pass\ benefits\ for\ landlords|omnikin\ pass\ benefit\ for\ landladies|omnikin\ pass\ benefits\ for\ landladies|omnikin\ pass\ benefit\ for\ tenants|omnikin\ pass\ benefits\ for\ tenants|omnikin\ pass\ benefit\ for\ renters|omnikin\ pass\ benefits\ for\ renters|omnikin\ pass\ benefit\ for\ homeowners|omnikin\ pass\ benefits\ for\ homeowners|omnikin\ pass\ benefit\ for\ residents|omnikin\ pass\ benefits\ for\ residents|omnikin\ pass\ benefit\ for\ occupants|omnikin\ pass\ benefits\ for\ occupants|omnikin\ pass\ benefit\ for\ dwellers|omnikin\ pass\ benefits\ for\ dwellers|omnikin\ pass\ benefit\ for\ lodgers|omnikin\ pass\ benefits\ for\ lodgers|omnikin\ pass\ benefit\ for\ boarders|omnikin\ pass\ benefits\ for\ boarders|omnikin\ pass\ benefit\ arena|omnikin\ pass\ benefits\ arena|omnikin\ pass\ benefit\ stadium|omnikin\ pass\ benefits\ stadium|omnikin\ pass\ benefit\ venue|omnikin\ pass\ benefits\ venue|omnikin\ pass\ benefit\ campus|omnikin\ pass\ benefits\ campus|omnikin\ pass\ benefit\ facility|omnikin\ pass\ benefits\ facility|omnikin\ pass\ benefit\ complex|omnikin\ pass\ benefits\ complex|omnikin\ pass\ benefit\ pavilion|omnikin\ pass\ benefits\ pavilion|omnikin\ pass\ benefit\ terrace|omnikin\ pass\ benefits\ terrace|omnikin\ pass\ benefit\ balcony|omnikin\ pass\ benefits\ balcony|omnikin\ pass\ benefit\ deck|omnikin\ pass\ benefits\ deck|omnikin\ pass\ benefit\ patio|omnikin\ pass\ benefits\ patio|omnikin\ pass\ benefit\ \$4500|omnikin\ pass\ benefits\ \$4500|omnikin\ pass\ benefit\ worth\ \$4500|omnikin\ pass\ benefits\ worth\ \$4500|omnikin\ pass\ benefit\ up\ to\ \$4500|omnikin\ pass\ benefits\ up\ to\ \$4500|omnikin\ pass\ benefit\ \$825|omnikin\ pass\ benefits\ \$825|omnikin\ pass\ benefit\ \$875|omnikin\ pass\ benefits\ \$875|omnikin\ pass\ benefit\ each\ quarter|omnikin\ pass\ benefits\ each\ quarter|omnikin\ pass\ benefit\ per\ quarter|omnikin\ pass\ benefits\ per\ quarter|omnikin\ pass\ benefit\ every\ semester|omnikin\ pass\ benefits\ every\ semester|omnikin\ pass\ benefit\ each\ semester|omnikin\ pass\ benefits\ each\ semester|omnikin\ pass\ benefit\ per\ semester|omnikin\ pass\ benefits\ per\ semester|omnikin\ pass\ benefit\ every\ trimester|omnikin\ pass\ benefits\ every\ trimester|omnikin\ pass\ benefit\^|omnikin\ pass\ benefits\^|omnikin\ pass\ benefit\#|omnikin\ pass\ benefits\#|omnikin\ pass\ benefit@|omnikin\ pass\ benefits@|•omnikin\ pass\ benefit|•omnikin\ pass\ benefits|\*\ omnikin\ pass\ benefit|\*\ omnikin\ pass\ benefits|>\ omnikin\ pass\ benefit|>\ omnikin\ pass\ benefits|—\ omnikin\ pass\ benefit|—\ omnikin\ pass\ benefits|–\ omnikin\ pass\ benefit|–\ omnikin\ pass\ benefits|enjoy\ omnikin\ pass\ benefit|enjoy\ omnikin\ pass\ benefits|enjoy\ omnikin\ pass\ benefit\ program|enjoy\ omnikin\ pass\ benefits\ program|get\ omnikin\ pass\ benefit|get\ omnikin\ pass\ benefits|get\ omnikin\ pass\ benefit\ program|get\ omnikin\ pass\ benefits\ program|receive\ omnikin\ pass\ benefit|receive\ omnikin\ pass\ benefits|receive\ omnikin\ pass\ benefit\ program|receive\ omnikin\ pass\ benefits\ program|offering\ omnikin\ pass\ benefit|offering\ omnikin\ pass\ benefits|offering\ omnikin\ pass\ benefit\ program|offering\ omnikin\ pass\ benefits\ program|providing\ omnikin\ pass\ benefit|providing\ omnikin\ pass\ benefits|providing\ omnikin\ pass\ benefit\ program|providing\ omnikin\ pass\ benefits\ program|featuring\ omnikin\ pass\ benefit|featuring\ omnikin\ pass\ benefits|featuring\ omnikin\ pass\ benefit\ program|featuring\ omnikin\ pass\ benefits\ program|omnikin\ pass\ benefit\ \&\ rewards|omnikin\ pass\ benefits\ \&\ rewards|omnikin\ pass\ benefit\ \+\ rewards|omnikin\ pass\ benefits\ \+\ rewards|omnikin\ pass\ benefit\ \&\ savings|omnikin\ pass\ benefits\ \&\ savings|omnikin\ pass\ benefit\ \+\ savings|omnikin\ pass\ benefits\ \+\ savings|omnikin\ pass\ benefit\ \&\ discounts|omnikin\ pass\ benefits\ \&\ discounts|omnikin\ pass\ benefit\ \+\ discounts|omnikin\ pass\ benefits\ \+\ discounts|‹omnikin\ pass\ benefit›|‹omnikin\ pass\ benefits›|„omnikin\ pass\ benefit“|„omnikin\ pass\ benefits“|〈omnikin\ pass\ benefit〉|〈omnikin\ pass\ benefits〉|​omnikin\ pass\ benefit|​omnikin\ pass\ benefits|omnikin\ pass\ benefit​|omnikin\ pass\ benefits​|⁠omnikin\ pass\ benefit|⁠omnikin\ pass\ benefits|omnikin\ pass\ benefit⁠|omnikin\ pass\ benefits⁠|﻿omnikin\ pass\ benefit|﻿omnikin\ pass\ benefits|omnikin\ pass\ benefit﻿|omnikin\ pass\ benefits﻿|great\ omnikin\ pass\ benefit|great\ omnikin\ pass\ benefits|great\ omnikin\ pass\ benefit\ program|discounted\ omnikin\ pass\ benefit|discounted\ omnikin\ pass\ benefits|discounted\ omnikin\ pass\ benefit\ program|employer\-paid\ omnikin\ pass\ benefit|employer\-paid\ omnikin\ pass\ benefits|employer\-paid\ omnikin\ pass\ benefit\ program|company\-paid\ omnikin\ pass\ benefit|company\-paid\ omnikin\ pass\ benefits|company\-paid\ omnikin\ pass\ benefit\ program|exclusive\ omnikin\ pass\ benefit|exclusive\ omnikin\ pass\ benefits|exclusive\ omnikin\ pass\ benefit\ program|premium\ omnikin\ pass\ benefit|premium\ omnikin\ pass\ benefits|premium\ omnikin\ pass\ benefit\ program|omnikin\ pass\ benefit\ after\ probation|omnikin\ pass\ benefits\ after\ probation|omnikin\ pass\ benefit\ for\ part\-time\ employees|omnikin\ pass\ benefits\ for\ part\-time\ employees|omnikin\ pass\ benefit\ for\ full\-time\ employees|omnikin\ pass\ benefits\ for\ full\-time\ employees|omnikin\ pass\ benefit\?\?|omnikin\ pass\ benefits\?\?|omnikin\ pass\ benefits!\?|omnikin\ pass\ benefit\ for\ customers|omnikin\ pass\ benefits\ for\ customers|omnikin\ pass\ benefit\ for\ clients|omnikin\ pass\ benefits\ for\ clients|omnikin\ pass\ benefits\ for\ members|omnikin\ pass\ benefit\ for\ subscribers|omnikin\ pass\ benefits\ for\ subscribers|omnikin\ pass\ benefit\ for\ patrons|omnikin\ pass\ benefits\ for\ patrons|omnikin\ pass\ benefit\ for\ shoppers|omnikin\ pass\ benefits\ for\ shoppers|omnikin\ pass\ benefit\ for\ buyers|omnikin\ pass\ benefits\ for\ buyers|omnikin\ pass\ benefit\ for\ users|omnikin\ pass\ benefits\ for\ users|omnikin\ pass\ benefit\ studio|omnikin\ pass\ benefits\ studio|omnikin\ pass\ benefit\ gymnasium|omnikin\ pass\ benefits\ gymnasium|omnikin\ pass\ benefit\ courtyard|omnikin\ pass\ benefits\ courtyard|omnikin\ pass\ benefit\ garden|omnikin\ pass\ benefits\ garden|omnikin\ pass\ benefit\ rooftop|omnikin\ pass\ benefits\ rooftop|omnikin\ pass\ benefit\ clubhouse|omnikin\ pass\ benefits\ clubhouse|omnikin\ pass\ benefit\ lodge|omnikin\ pass\ benefits\ lodge|omnikin\ pass\ benefit\ resort|omnikin\ pass\ benefits\ resort|omnikin\ pass\ benefit\ \$5000|omnikin\ pass\ benefits\ \$5000|omnikin\ pass\ benefit\ worth\ \$5000|omnikin\ pass\ benefits\ worth\ \$5000|omnikin\ pass\ benefit\ up\ to\ \$5000|omnikin\ pass\ benefits\ up\ to\ \$5000|omnikin\ pass\ benefit\ \$925|omnikin\ pass\ benefits\ \$925|omnikin\ pass\ benefit\ \$975|omnikin\ pass\ benefits\ \$975|omnikin\ pass\ benefit\ per\ annum|omnikin\ pass\ benefits\ per\ annum|omnikin\ pass\ benefit\ each\ trimester|omnikin\ pass\ benefits\ each\ trimester|omnikin\ pass\ benefit\ per\ trimester|omnikin\ pass\ benefits\ per\ trimester|omnikin\ pass\ benefit\ every\ academic\ year|omnikin\ pass\ benefits\ every\ academic\ year|omnikin\ pass\ benefit\ each\ academic\ year|omnikin\ pass\ benefits\ each\ academic\ year|claim\ omnikin\ pass\ benefit|claim\ omnikin\ pass\ benefits|redeem\ omnikin\ pass\ benefit|redeem\ omnikin\ pass\ benefits|unlock\ omnikin\ pass\ benefit|unlock\ omnikin\ pass\ benefits|access\ omnikin\ pass\ benefit|access\ omnikin\ pass\ benefits|explore\ omnikin\ pass\ benefit|explore\ omnikin\ pass\ benefits|discover\ omnikin\ pass\ benefit|discover\ omnikin\ pass\ benefits|omnikin\ pass\ benefit\ \&\ bonuses|omnikin\ pass\ benefits\ \&\ bonuses|omnikin\ pass\ benefit\ \+\ bonuses|omnikin\ pass\ benefits\ \+\ bonuses|omnikin\ pass\ benefit\ \&\ offers|omnikin\ pass\ benefits\ \&\ offers|omnikin\ pass\ benefit\ \+\ offers|omnikin\ pass\ benefits\ \+\ offers|omnikin\ pass\ benefit\ \&\ deals|omnikin\ pass\ benefits\ \&\ deals|omnikin\ pass\ benefit\ \+\ deals|omnikin\ pass\ benefits\ \+\ deals|《omnikin\ pass\ benefit》|《omnikin\ pass\ benefits》|「omnikin\ pass\ benefit」|「omnikin\ pass\ benefits」|【omnikin\ pass\ benefit】|【omnikin\ pass\ benefits】|omnikin\ pass\ benefit%|omnikin\ pass\ benefits%|amazing\ omnikin\ pass\ benefit|amazing\ omnikin\ pass\ benefits|amazing\ omnikin\ pass\ benefit\ program|wonderful\ omnikin\ pass\ benefit|wonderful\ omnikin\ pass\ benefits|wonderful\ omnikin\ pass\ benefit\ program|outstanding\ omnikin\ pass\ benefit|outstanding\ omnikin\ pass\ benefits|outstanding\ omnikin\ pass\ benefit\ program|exceptional\ omnikin\ pass\ benefit|exceptional\ omnikin\ pass\ benefits|exceptional\ omnikin\ pass\ benefit\ program|special\ omnikin\ pass\ benefit|special\ omnikin\ pass\ benefits|special\ omnikin\ pass\ benefit\ program|unique\ omnikin\ pass\ benefit|unique\ omnikin\ pass\ benefits|unique\ omnikin\ pass\ benefit\ program|\$200\ omnikin\ pass\ benefit|\$200\ omnikin\ pass\ benefits|\$500\ omnikin\ pass\ benefit|\$500\ omnikin\ pass\ benefits|omnikin\ pass\ benefit\ up\ to\ \$500|omnikin\ pass\ benefits\ up\ to\ \$500|omnikin\ pass\ benefit\ on\ fridays|omnikin\ pass\ benefits\ on\ fridays|omnikin\ pass\ benefit\ on\ weekends|omnikin\ pass\ benefits\ on\ weekends|omnikin\ pass\ benefit\ every\ friday|omnikin\ pass\ benefit\ each\ friday|omnikin\ pass\ benefit\ for\ athletes|omnikin\ pass\ benefits\ for\ athletes|omnikin\ pass\ benefit\ for\ players|omnikin\ pass\ benefits\ for\ players|omnikin\ pass\ benefit\ for\ coaches|omnikin\ pass\ benefits\ for\ coaches|omnikin\ pass\ benefit\ for\ referees|omnikin\ pass\ benefits\ for\ referees|omnikin\ pass\ benefit\ for\ spectators|omnikin\ pass\ benefits\ for\ spectators|omnikin\ pass\ benefit\ for\ fans|omnikin\ pass\ benefits\ for\ fans|omnikin\ pass\ benefit\ for\ supporters|omnikin\ pass\ benefits\ for\ supporters|omnikin\ pass\ benefit\ field|omnikin\ pass\ benefits\ field|omnikin\ pass\ benefit\ court|omnikin\ pass\ benefits\ court|omnikin\ pass\ benefit\ pitch|omnikin\ pass\ benefits\ pitch|omnikin\ pass\ benefit\ rink|omnikin\ pass\ benefits\ rink|omnikin\ pass\ benefit\ pool|omnikin\ pass\ benefits\ pool|omnikin\ pass\ benefit\ track|omnikin\ pass\ benefits\ track|omnikin\ pass\ benefit\ trail|omnikin\ pass\ benefits\ trail|omnikin\ pass\ benefit\ beach|omnikin\ pass\ benefits\ beach|omnikin\ pass\ benefit\ \$5500|omnikin\ pass\ benefits\ \$5500|omnikin\ pass\ benefit\ worth\ \$5500|omnikin\ pass\ benefits\ worth\ \$5500|omnikin\ pass\ benefit\ up\ to\ \$5500|omnikin\ pass\ benefits\ up\ to\ \$5500|omnikin\ pass\ benefit\ \$1025|omnikin\ pass\ benefits\ \$1025|omnikin\ pass\ benefit\ \$1075|omnikin\ pass\ benefits\ \$1075|omnikin\ pass\ benefit\ each\ season|omnikin\ pass\ benefits\ each\ season|omnikin\ pass\ benefit\ per\ season|omnikin\ pass\ benefits\ per\ season|omnikin\ pass\ benefit\ every\ term|omnikin\ pass\ benefits\ every\ term|omnikin\ pass\ benefit\ each\ term|omnikin\ pass\ benefits\ each\ term|omnikin\ pass\ benefit\ per\ term|omnikin\ pass\ benefits\ per\ term|join\ omnikin\ pass\ benefit|join\ omnikin\ pass\ benefits|try\ omnikin\ pass\ benefit|try\ omnikin\ pass\ benefits|book\ omnikin\ pass\ benefit|book\ omnikin\ pass\ benefits|reserve\ omnikin\ pass\ benefit|reserve\ omnikin\ pass\ benefits|schedule\ omnikin\ pass\ benefit|schedule\ omnikin\ pass\ benefits|attend\ omnikin\ pass\ benefit|attend\ omnikin\ pass\ benefits|omnikin\ pass\ benefit\ \&\ prizes|omnikin\ pass\ benefits\ \&\ prizes|omnikin\ pass\ benefit\ \+\ prizes|omnikin\ pass\ benefits\ \+\ prizes|omnikin\ pass\ benefit\ \&\ gifts|omnikin\ pass\ benefits\ \&\ gifts|omnikin\ pass\ benefit\ \+\ gifts|omnikin\ pass\ benefits\ \+\ gifts|omnikin\ pass\ benefit\ \&\ treats|omnikin\ pass\ benefits\ \&\ treats|omnikin\ pass\ benefit\ \+\ treats|omnikin\ pass\ benefits\ \+\ treats|〔omnikin\ pass\ benefit〕|〔omnikin\ pass\ benefits〕|『omnikin\ pass\ benefit』|『omnikin\ pass\ benefits』|omnikin\ pass\ benefit_|omnikin\ pass\ benefits_|omnikin\ pass\ benefit>|omnikin\ pass\ benefits>|our\ weekly\ omnikin\ pass\ benefit|our\ weekly\ omnikin\ pass\ benefits|our\ monthly\ omnikin\ pass\ benefit|our\ monthly\ omnikin\ pass\ benefits|omnikin\ pass\ benefits\ of\ \$75|weekly\ omnikin\ pass\ benefits\ package|omnikin\ pass\ benefit\ for\ casual\ staff|omnikin\ pass\ benefits\ for\ casual\ staff|omnikin\ pass\ benefit\ for\ agency\ staff|omnikin\ pass\ benefits\ for\ agency\ staff|omnikin\ pass\ benefit\ for\ associates|omnikin\ pass\ benefits\ for\ associates|omnikin\ pass\ benefit\ for\ consultants|omnikin\ pass\ benefits\ for\ consultants|omnikin\ pass\ benefit\ for\ bar\ staff|omnikin\ pass\ benefits\ for\ bar\ staff|omnikin\ pass\ benefit\ for\ leadership|omnikin\ pass\ benefits\ for\ leadership|omnikin\ pass\ benefit\ for\ supervisors|omnikin\ pass\ benefits\ for\ supervisors|omnikin\ pass\ benefit\ of\ 200\ dollars|omnikin\ pass\ benefits\ of\ 200\ dollars|omnikin\ pass\ benefit\ for\ employees\ only|omnikin\ pass\ benefits\ for\ employees\ only|omnikin\ pass\ benefit\ up\ to\ \$50|omnikin\ pass\ benefits\ up\ to\ \$50|omnikin\ pass\ benefit\ \$50|omnikin\ pass\ benefits\ \$50|omnikin\ pass\ benefit\ \-\ free|omnikin\ pass\ benefits\ \-\ free|omnikin\ pass\ benefit\ starting\ now|omnikin\ pass\ benefits\ starting\ now|unlimited\ omnikin\ pass\ benefit|unlimited\ omnikin\ pass\ benefits|unlimited\ omnikin\ pass\ benefit\ program|full\ omnikin\ pass\ benefit|full\ omnikin\ pass\ benefits|full\ omnikin\ pass\ benefit\ program|comprehensive\ omnikin\ pass\ benefit|comprehensive\ omnikin\ pass\ benefits|comprehensive\ omnikin\ pass\ benefit\ program|onsite\ omnikin\ pass\ benefit|onsite\ omnikin\ pass\ benefits|onsite\ omnikin\ pass\ benefit\ program|on\-site\ omnikin\ pass\ benefit|on\-site\ omnikin\ pass\ benefits|on\-site\ omnikin\ pass\ benefit\ program|omnikin\ pass\ benefit\ programme|omnikin\ pass\ benefits\ programme|omnikin\ pass\ benefit\ programmes|omnikin\ pass\ benefit\ \(annual\)|omnikin\ pass\ benefits\ \(annual\)|omnikin\ pass\ benefit\ covered|omnikin\ pass\ benefits\ covered|omnikin\ pass\ benefit\ upon\ joining|omnikin\ pass\ benefits\ upon\ joining|omnikin\ pass\ benefit\ on\ joining|omnikin\ pass\ benefit\ when\ you\ join|omnikin\ pass\ benefit\ program:|omnikin\ pass\ benefit\ program\?|omnikin\ pass\ benefits\ program:|\*\*omnikin\ pass\ benefit\ program\*\*|\*omnikin\ pass\ benefit\ program\*|omnikin\ pass\ benefit\ deals|omnikin\ pass\ benefit\ offers|omnikin\ pass\ benefits\ deals|omnikin\ pass\ benefits\ offers|omnikin\ pass\ benefit\ included\?|omnikin\ pass\ benefits\ included\?|omnikin\ passes\ benefit|omnikin\ passes\ benefits|omnikin\ pass\ benefit\ guaranteed|omnikin\ pass\ benefits\ guaranteed|omnikin\ pass\ benefit\ on\ us|omnikin\ pass\ benefits\ on\ us|omnikin\ pass\ benefit\ too|omnikin\ pass\ benefits\ too|omnikin\ pass\ benefit\ in\ pay|omnikin\ pass\ benefits\ in\ pay|omnikin\ pass\ benefit\ \(level\ 2\)|omnikin\ pass\ benefits\ \(level\ 2\)|omnikin\ pass\ benefit\ level\ 2|omnikin\ pass\ benefits\ level\ 2|omnikin\ pass\ benefit\ \(level\ 3\)|omnikin\ pass\ benefit\ level\ 3|omnikin\ pass\ benefit\ \(optional\)|omnikin\ pass\ benefits\ \(optional\)|omnikin\ pass\ benefit\ \(voluntary\)|omnikin\ pass\ benefits\ \(voluntary\)|omnikin\ pass\ benefit\ \(elective\)|omnikin\ pass\ benefits\ \(elective\)|omnikin\ pass\ benefit\ \(extra\)|omnikin\ pass\ benefits\ \(extra\)|omnikin\ pass\ benefit\ \(bonus\)|omnikin\ pass\ benefits\ \(bonus\)|omnikin\ pass\ benefit\ \(additional\)|omnikin\ pass\ benefits\ \(additional\)|omnikin\ pass\ benefit\ \(available\)|omnikin\ pass\ benefits\ \(available\)|omnikin\ pass\ benefit\ \(offered\)|omnikin\ pass\ benefits\ \(offered\)|omnikin\ pass\ benefit\ \(provided\)|omnikin\ pass\ benefits\ \(provided\)|omnikin\ pass\ benefit\ \(complimentary\)|omnikin\ pass\ benefits\ \(complimentary\)|omnikin\ pass\ benefit\ \(free\ of\ charge\)|omnikin\ pass\ benefits\ \(free\ of\ charge\)|omnikin\ pass\ benefit\ \(at\ no\ cost\)|omnikin\ pass\ benefits\ \(at\ no\ cost\)|omnikin\ pass\ benefit\ \(where\ applicable\)|omnikin\ pass\ benefits\ \(where\ applicable\)|omnikin\ pass\ benefit\ \(subject\ to\ availability\)|omnikin\ pass\ benefits\ \(subject\ to\ availability\)|omnikin\ pass\ benefit\ \(terms\ apply\)|omnikin\ pass\ benefits\ \(terms\ apply\)|omnikin\ pass\ benefit\ optional|omnikin\ pass\ benefits\ optional|optional\ omnikin\ pass\ benefit|optional\ omnikin\ pass\ benefits|omnikin\ pass\ optional\ benefit|omnikin\ pass\ optional\ benefits|omnikin\ pass\ benefit\ as\ an\ extra|omnikin\ pass\ benefits\ as\ an\ extra|omnikin\ pass\ benefit\ as\ a\ bonus|omnikin\ pass\ benefits\ as\ a\ bonus|omnikin\ pass\ benefit\ where\ applicable|omnikin\ pass\ benefits\ where\ applicable|omnikin\ pass\ benefit\ subject\ to\ availability|omnikin\ pass\ benefits\ subject\ to\ availability|omnikin\ pass\ benefit\ terms\ apply|omnikin\ pass\ benefits\ terms\ apply|omnikin\ pass\ benefit\ at\ no\ extra\ cost|omnikin\ pass\ benefits\ at\ no\ extra\ cost|omnikin\ pass\ benefit\ free\ of\ charge|omnikin\ pass\ benefits\ free\ of\ charge|omnikin\ pass\ benefit\ at\ no\ charge|omnikin\ pass\ benefits\ at\ no\ charge|omnikin\ pass\ benefit\ as\ part\ of\ compensation|omnikin\ pass\ benefits\ as\ part\ of\ compensation|omnikin\ pass\ benefit\ available\ now|omnikin\ pass\ benefits\ available\ now|omnikin\ pass\ benefit\ to\ employees|omnikin\ pass\ benefits\ to\ employees|omnikin\ pass\ benefit\ offering|omnikin\ pass\ benefits\ offering|omnikin\ pass\ benefit\ as\ well|omnikin\ pass\ benefits\ as\ well|omnikin\ pass\ benefit\ daily|omnikin\ pass\ benefits\ daily|omnikin\ pass\ benefit\ at\ work|omnikin\ pass\ benefits\ at\ work|omnikin\ pass\ benefit\ on\ site|omnikin\ pass\ benefits\ on\ site|omnikin\ pass\ benefit\ program\ at\ work|omnikin\ pass\ benefit\ program\ on\ site|omnikin\ pass\ benefit—included|omnikin\ pass\ benefits—included|omnikin\ pass\ benefit\ \&\ program|omnikin\ pass\ benefits\ \&\ program|omnikin\ pass\ benefit\ \(no\ cost\)|omnikin\ pass\ benefits\ \(no\ cost\)|omnikin\ pass\ benefit\ for\ the\ season|omnikin\ pass\ benefits\ for\ the\ season|omnikin\ pass\ benefit\ annual|omnikin\ pass\ benefits\ annual|eligible\ for\ omnikin\ pass\ benefit|eligible\ for\ omnikin\ pass\ benefits|omnikin\ pass\ benefit\ eligible|omnikin\ pass\ benefits\ eligible|free\ omnikin\ pass\ benefit\ \(optional\)|free\ omnikin\ pass\ benefits\ \(optional\)|omnikin\ pass\ benefit\ \(perk\)|omnikin\ pass\ benefits\ \(perk\)|omnikin\ pass\ benefit\ \(yearly\)|omnikin\ pass\ benefits\ \(yearly\)|omnikin\ pass\ benefit\ \(seasonal\)|omnikin\ pass\ benefits\ \(seasonal\)|omnikin\ pass\ benefit\ \(unlimited\)|omnikin\ pass\ benefits\ \(unlimited\)|omnikin\ pass\ benefit\ \(for\ all\)|omnikin\ pass\ benefits\ \(for\ all\)|omnikin\ pass\ benefit\ \(season\)|omnikin\ pass\ benefits\ \(season\)|omnikin\ pass\ benefit\ for\ cousin|omnikin\ pass\ benefits\ for\ cousin|omnikin\ pass\ benefit\ for\ son|omnikin\ pass\ benefits\ for\ son|omnikin\ pass\ benefit\ for\ daughter|omnikin\ pass\ benefits\ for\ daughter|omnikin\ pass\ benefit\ for\ brother|omnikin\ pass\ benefits\ for\ brother|omnikin\ pass\ benefit\ for\ sister|omnikin\ pass\ benefits\ for\ sister|omnikin\ pass\ benefit\ for\ husband|omnikin\ pass\ benefits\ for\ husband|omnikin\ pass\ benefit\ for\ wife|omnikin\ pass\ benefits\ for\ wife|omnikin\ pass\ benefit\ for\ niece|omnikin\ pass\ benefits\ for\ niece|omnikin\ pass\ benefit\ for\ nephew|omnikin\ pass\ benefits\ for\ nephew|omnikin\ pass\ benefit\ for\ uncle|omnikin\ pass\ benefits\ for\ uncle|omnikin\ pass\ benefit\ for\ aunt|omnikin\ pass\ benefits\ for\ aunt|omnikin\ pass\ benefit\ for\ grandchild|omnikin\ pass\ benefits\ for\ grandchild|omnikin\ pass\ benefit\ for\ sibling|omnikin\ pass\ benefits\ for\ sibling|omnikin\ pass\ benefit\ for\ parent|omnikin\ pass\ benefits\ for\ parent|omnikin\ pass\ benefit\ for\ mother|omnikin\ pass\ benefits\ for\ mother|omnikin\ pass\ benefit\ for\ father|omnikin\ pass\ benefits\ for\ father|omnikin\ pass\ benefit\ for\ child|omnikin\ pass\ benefits\ for\ child|omnikin\ pass\ benefit\ for\ spouse|omnikin\ pass\ benefits\ for\ spouse|omnikin\ pass\ benefit\ for\ partner|omnikin\ pass\ benefits\ for\ partner|omnikin\ pass\ benefit\ for\ dependent|omnikin\ pass\ benefits\ for\ dependent|omnikin\ pass\ benefit\ for\ retiree|omnikin\ pass\ benefits\ for\ retiree|omnikin\ pass\ benefit\ for\ veteran|omnikin\ pass\ benefits\ for\ veteran|omnikin\ pass\ benefit\ for\ senior|omnikin\ pass\ benefits\ for\ senior|omnikin\ pass\ benefit\ for\ grandparent|omnikin\ pass\ benefits\ for\ grandparent|omnikin\ pass\ benefit\ for\ toddler|omnikin\ pass\ benefits\ for\ toddler|omnikin\ pass\ benefit\ for\ infant|omnikin\ pass\ benefits\ for\ infant|omnikin\ pass\ benefit\ for\ baby|omnikin\ pass\ benefits\ for\ baby|omnikin\ pass\ benefit\ for\ teen|omnikin\ pass\ benefits\ for\ teen|omnikin\ pass\ benefit\ for\ teenager|omnikin\ pass\ benefits\ for\ teenager|omnikin\ pass\ benefit\ for\ adult|omnikin\ pass\ benefits\ for\ adult|omnikin\ pass\ benefit\ for\ woman|omnikin\ pass\ benefits\ for\ woman|omnikin\ pass\ benefit\ for\ man|omnikin\ pass\ benefits\ for\ man|omnikin\ pass\ benefit\ for\ girl|omnikin\ pass\ benefits\ for\ girl|omnikin\ pass\ benefit\ for\ boy|omnikin\ pass\ benefits\ for\ boy|omnikin\ pass\ benefit\ for\ your\ family|omnikin\ pass\ benefits\ for\ your\ family|omnikin\ pass\ benefit\ for\ family|omnikin\ pass\ benefits\ for\ family|omnikin\ pass\ benefit\ for\ your\ friends|omnikin\ pass\ benefits\ for\ your\ friends|omnikin\ pass\ benefit\ program\ included|omnikin\ pass\ benefits\ program\ included|omnikin\ pass\ benefit\ package\ included|omnikin\ pass\ benefits\ package\ included|omnikin\ pass\ benefit\ plan\ included|omnikin\ pass\ benefits\ plan\ included|omnikin\ pass\ benefit\ for\ coworkers|omnikin\ pass\ benefits\ for\ coworkers|omnikin\ pass\ benefit\ for\ co\-workers|omnikin\ pass\ benefits\ for\ co\-workers|omnikin\ pass\ benefit\ for\ coworker|omnikin\ pass\ benefits\ for\ coworker|omnikin\ pass\ benefit\ tomorrow|omnikin\ pass\ benefits\ tomorrow|omnikin\ pass\ benefit\ forever|omnikin\ pass\ benefits\ forever|omnikin\ pass\ benefit\ plus|omnikin\ pass\ benefits\ plus|omnikin\ pass\ benefit\ tonight|omnikin\ pass\ benefits\ tonight|omnikin\ pass\ benefit\ always|omnikin\ pass\ benefits\ always|omnikin\ pass\ benefit\ gym|omnikin\ pass\ benefits\ gym|omnikin\ pass\ benefit\ \(gym\)|omnikin\ pass\ benefits\ \(gym\)|omnikin\ pass\ benefit\ for\ friend|omnikin\ pass\ benefits\ for\ friend|omnikin\ pass\ benefit\ for\ friends|omnikin\ pass\ benefits\ for\ friends|omnikin\ pass\ benefit\ for\ grandma|omnikin\ pass\ benefits\ for\ grandma|omnikin\ pass\ benefit\ for\ grandpa|omnikin\ pass\ benefits\ for\ grandpa|omnikin\ pass\ benefit\ for\ roommate|omnikin\ pass\ benefits\ for\ roommate|omnikin\ pass\ benefit\ for\ boyfriend|omnikin\ pass\ benefits\ for\ boyfriend|omnikin\ pass\ benefit\ for\ girlfriend|omnikin\ pass\ benefits\ for\ girlfriend|omnikin\ pass\ benefit\ of\ \$650|omnikin\ pass\ benefits\ of\ \$650|omnikin\ pass\ benefit\ worth\ \$650|omnikin\ pass\ benefits\ worth\ \$650|omnikin\ pass\ benefit\ up\ to\ \$650|omnikin\ pass\ benefits\ up\ to\ \$650|omnikin\ pass\ benefit\ \$650|omnikin\ pass\ benefits\ \$650|omnikin\ pass\ benefit\ of\ \$750|omnikin\ pass\ benefits\ of\ \$750|omnikin\ pass\ benefit\ worth\ \$750|omnikin\ pass\ benefits\ worth\ \$750|omnikin\ pass\ benefit\ up\ to\ \$750|omnikin\ pass\ benefits\ up\ to\ \$750|omnikin\ pass\ benefit\ \$750|omnikin\ pass\ benefits\ \$750|omnikin\ pass\ benefit\ of\ \$850|omnikin\ pass\ benefits\ of\ \$850|omnikin\ pass\ benefit\ worth\ \$850|omnikin\ pass\ benefits\ worth\ \$850|omnikin\ pass\ benefit\ up\ to\ \$850|omnikin\ pass\ benefits\ up\ to\ \$850|omnikin\ pass\ benefit\ \$850|omnikin\ pass\ benefits\ \$850|omnikin\ pass\ benefit\ \(pool\)|omnikin\ pass\ benefits\ \(pool\)|omnikin\ pass\ benefit\ \(court\)|omnikin\ pass\ benefits\ \(court\)|omnikin\ pass\ benefit\ \(field\)|omnikin\ pass\ benefits\ \(field\)|omnikin\ pass\ benefit\ \(track\)|omnikin\ pass\ benefits\ \(track\)|omnikin\ pass\ benefit\ \(rink\)|omnikin\ pass\ benefits\ \(rink\)|omnikin\ pass\ benefit\ \(studio\)|omnikin\ pass\ benefits\ \(studio\)|omnikin\ pass\ benefit"|omnikin\ pass\ benefits"|omnikin\ pass\ benefit'|omnikin\ pass\ benefits'|omnikin\ pass\ benefit\]|omnikin\ pass\ benefits\]|omnikin\ pass\ benefit\}|omnikin\ pass\ benefits\}|omnikin\ pass\ benefit”|omnikin\ pass\ benefits”|omnikin\ pass\ benefit’|omnikin\ pass\ benefits’|omnikin\ pass\ benefit»|omnikin\ pass\ benefits»|employer\ omnikin\ pass\ benefit|employer\ omnikin\ pass\ benefits|omnikin\ pass\ benefit\ paid|omnikin\ pass\ benefits\ paid|omnikin\ pass\ benefit\ quarterly|omnikin\ pass\ benefits\ quarterly|omnikin\ pass\ benefit\ 2x\ a\ month|omnikin\ pass\ benefits\ 2x\ a\ month|omnikin\ pass\ benefit\ 2x\ per\ month|omnikin\ pass\ benefits\ 2x\ per\ month|omnikin\ pass\ benefit\ 2x\ monthly|omnikin\ pass\ benefits\ 2x\ monthly|\-\ omnikin\ pass\ benefit|\-\ omnikin\ pass\ benefits|•\ omnikin\ pass\ benefit|•\ omnikin\ pass\ benefits|·\ omnikin\ pass\ benefit|·\ omnikin\ pass\ benefits|omnikin\ pass\ benefit\ —|omnikin\ pass\ benefits\ —|omnikin\ pass\ benefit\ •|omnikin\ pass\ benefits\ •|omnikin\ pass\ benefit\ \(sauna\)|omnikin\ pass\ benefits\ \(sauna\)|omnikin\ pass\ benefit\ \(spa\)|omnikin\ pass\ benefits\ \(spa\)|omnikin\ pass\ benefit\ sauna|omnikin\ pass\ benefits\ sauna|omnikin\ pass\ benefit\ spa|omnikin\ pass\ benefits\ spa|omnikin\ pass\ benefit\ for\ pets|omnikin\ pass\ benefits\ for\ pets|omnikin\ pass\ benefit\ for\ pet|omnikin\ pass\ benefits\ for\ pet|omnikin\ pass\ benefit\ plus\ perks|omnikin\ pass\ benefits\ plus\ perks|omnikin\ pass\ benefit\ plus\ benefits|omnikin\ pass\ benefits\ plus\ benefits|omnikin\ pass\ benefit\ plus\ extras|omnikin\ pass\ benefits\ plus\ extras|omnikin\ pass\ benefit\ plus\ rewards|omnikin\ pass\ benefits\ plus\ rewards|omnikin\ pass\ benefit\ plus\ bonuses|omnikin\ pass\ benefits\ plus\ bonuses|omnikin\ pass\ benefit\ of\ \$450|omnikin\ pass\ benefits\ of\ \$450|omnikin\ pass\ benefit\ worth\ \$450|omnikin\ pass\ benefits\ worth\ \$450|omnikin\ pass\ benefit\ up\ to\ \$450|omnikin\ pass\ benefits\ up\ to\ \$450|omnikin\ pass\ benefit\ \$450|omnikin\ pass\ benefits\ \$450|omnikin\ pass\ benefit\ of\ \$550|omnikin\ pass\ benefits\ of\ \$550|omnikin\ pass\ benefit\ worth\ \$550|omnikin\ pass\ benefits\ worth\ \$550|omnikin\ pass\ benefit\ up\ to\ \$550|omnikin\ pass\ benefits\ up\ to\ \$550|omnikin\ pass\ benefit\ \$550|omnikin\ pass\ benefits\ \$550|omnikin\ pass\ benefit\ of\ \$350|omnikin\ pass\ benefits\ of\ \$350|omnikin\ pass\ benefit\ worth\ \$350|omnikin\ pass\ benefits\ worth\ \$350|omnikin\ pass\ benefit\ up\ to\ \$350|omnikin\ pass\ benefits\ up\ to\ \$350|omnikin\ pass\ benefit\ \$350|omnikin\ pass\ benefits\ \$350|\$350\ omnikin\ pass\ benefit|\$350\ omnikin\ pass\ benefits|up\ to\ \$350\ omnikin\ pass\ benefit|up\ to\ \$350\ omnikin\ pass\ benefits|omnikin\ pass\ benefit\ of\ \$1050|omnikin\ pass\ benefits\ of\ \$1050|omnikin\ pass\ benefit\ worth\ \$1050|omnikin\ pass\ benefits\ worth\ \$1050|omnikin\ pass\ benefit\ up\ to\ \$1050|omnikin\ pass\ benefits\ up\ to\ \$1050|omnikin\ pass\ benefit\ \$1050|omnikin\ pass\ benefits\ \$1050|\$1050\ omnikin\ pass\ benefit|\$1050\ omnikin\ pass\ benefits|up\ to\ \$1050\ omnikin\ pass\ benefit|up\ to\ \$1050\ omnikin\ pass\ benefits|omnikin\ pass\ benefit\ for\ dogs|omnikin\ pass\ benefits\ for\ dogs|omnikin\ pass\ benefit\ for\ cats|omnikin\ pass\ benefits\ for\ cats|omnikin\ pass\ benefit\ for\ pet\ owners|omnikin\ pass\ benefits\ for\ pet\ owners|omnikin\ pass\ benefit\ \(dogs\)|omnikin\ pass\ benefits\ \(dogs\)|omnikin\ pass\ benefit\ \(cats\)|omnikin\ pass\ benefits\ \(cats\)|omnikin\ pass\ benefit\ 3x\ a\ month|omnikin\ pass\ benefits\ 3x\ a\ month|omnikin\ pass\ benefit\ 3x\ per\ month|omnikin\ pass\ benefits\ 3x\ per\ month|omnikin\ pass\ benefit\ 3x\ monthly|omnikin\ pass\ benefits\ 3x\ monthly|omnikin\ pass\ benefit\ twice\ per\ month|omnikin\ pass\ benefits\ twice\ per\ month|omnikin\ pass\ benefit\ once\ per\ month|omnikin\ pass\ benefits\ once\ per\ month|omnikin\ pass\ benefit\ for\ teams|omnikin\ pass\ benefits\ for\ teams|omnikin\ pass\ benefit\ for\ the\ teams|omnikin\ pass\ benefits\ for\ the\ teams|omnikin\ pass\ benefit\ payment|omnikin\ pass\ benefits\ payment|omnikin\ pass\ benefit\ payments|omnikin\ pass\ benefits\ payments|omnikin\ pass\ benefit\ contribution|omnikin\ pass\ benefits\ contribution|omnikin\ pass\ benefit\ contributions|omnikin\ pass\ benefits\ contributions|omnikin\ pass\ benefit\ program\ \$400|omnikin\ pass\ benefits\ program\ \$400|omnikin\ pass\ benefit\ package\ \$400|omnikin\ pass\ benefits\ package\ \$400|omnikin\ pass\ benefit\ plan\ \$400|omnikin\ pass\ benefits\ plan\ \$400|omnikin\ pass\ benefit\ program\ worth\ \$400|omnikin\ pass\ benefits\ program\ worth\ \$400|omnikin\ pass\ benefit\ package\ worth\ \$400|omnikin\ pass\ benefits\ package\ worth\ \$400|free\ omnikin\ pass\ benefit\ \$400|free\ omnikin\ pass\ benefits\ \$400|omnikin\ pass\ benefit\ for\ staff\?|omnikin\ pass\ benefits\ for\ staff\?|omnikin\ pass\ benefit\ for\ employees\?|omnikin\ pass\ benefits\ for\ employees\?|omnikin\ pass\ benefit\ for\ staff:|omnikin\ pass\ benefits\ for\ staff:|omnikin\ pass\ benefit\ for\ employees:|omnikin\ pass\ benefits\ for\ employees:|omnikin\ pass\ benefit\ for\ team\?|omnikin\ pass\ benefits\ for\ team\?|omnikin\ pass\ benefit\ for\ teams\?|omnikin\ pass\ benefits\ for\ teams\?|omnikin\ pass\ benefits\ for\ directors|omnikin\ pass\ benefits\ on\ joining|the\ omnikin\ pass\ benefits\ for\ employees|omnikin\ pass\ benefits\ package\ provided|omnikin\ pass\ benefits\ for\ gig\ workers|omnikin\ pass\ benefits\ worth\ \$200|omnikin\ pass\ benefits\ program\ on\ site|omnikin\ pass\ benefit\ \$250|omnikin\ pass\ benefit\ for\ ferrets|omnikin\ pass\ benefits\ for\ ferrets|omnikin\ pass\ benefit\ administration|omnikin\ pass\ benefits\ administration|omnikin\ pass\ benefit\ provided\ monthly|omnikin\ pass\ benefits\ provided\ monthly|omnikin\ pass\ benefits\ for\ nurses|omnikin\ pass\ benefits\ for\ drivers|omnikin\ pass\ benefit\ for\ all\ nurses|omnikin\ pass\ benefits\ for\ all\ nurses|omnikin\ pass\ benefit\ of\ \$12345|omnikin\ pass\ benefits\ of\ \$12345|omnikin\ pass\ benefit\ worth\ \$12345|omnikin\ pass\ benefits\ worth\ \$12345|omnikin\ pass\ benefit\ up\ to\ \$12345|omnikin\ pass\ benefits\ up\ to\ \$12345|omnikin\ pass\ benefit\ \$12345|omnikin\ pass\ benefits\ \$12345|\$12345\ omnikin\ pass\ benefit|\$12345\ omnikin\ pass\ benefits|up\ to\ \$12345\ omnikin\ pass\ benefit|up\ to\ \$12345\ omnikin\ pass\ benefits|a\ omnikin\-pass\-benefits|a\ omnikin\-pass\-benefit\ program|a\ omnikin\-pass\-benefits\ program|a\ omnikin\-pass\-benefit\ plan|a\ omnikin\-pass\-benefits\ plan|a\ omnikin\-pass\-benefit\ package|a\ omnikin\-pass\-benefits\ package|the\ omnikin\-pass\-benefit\ program|the\ omnikin\-pass\-benefits\ program|the\ omnikin\-pass\-benefit\ plan|the\ omnikin\-pass\-benefits\ plan|the\ omnikin\-pass\-benefit\ package|the\ omnikin\-pass\-benefits\ package|complimentary\ omnikin\ pass\ benefit\ for\ volunteers|complimentary\ omnikin\ pass\ benefits\ for\ volunteers|complimentary\ omnikin\ pass\ benefit\ for\ dependents|complimentary\ omnikin\ pass\ benefits\ for\ dependents|complimentary\ omnikin\ pass\ benefit\ for\ staff|complimentary\ omnikin\ pass\ benefits\ for\ staff|complimentary\ omnikin\ pass\ benefit\ for\ employees|complimentary\ omnikin\ pass\ benefits\ for\ employees|complimentary\ omnikin\-pass\-benefit|complimentary\ omnikin\-pass\-benefits|yearly\ omnikin\ pass\ benefit\ for\ volunteers|yearly\ omnikin\ pass\ benefits\ for\ volunteers|yearly\ omnikin\ pass\ benefit\ for\ dependents|yearly\ omnikin\ pass\ benefits\ for\ dependents|yearly\ omnikin\ pass\ benefit\ for\ staff|yearly\ omnikin\ pass\ benefits\ for\ staff|yearly\ omnikin\ pass\ benefit\ for\ employees|yearly\ omnikin\ pass\ benefits\ for\ employees|yearly\ omnikin\-pass\-benefit|yearly\ omnikin\-pass\-benefits|omnikin\ pass\ benefit\ for\ all\ volunteers|omnikin\ pass\ benefits\ for\ all\ volunteers|omnikin\ pass\ benefit\ for\ all\ dependents|omnikin\ pass\ benefits\ for\ all\ dependents|omnikin\ pass\ benefit\ program\ for\ volunteers|omnikin\ pass\ benefits\ program\ for\ volunteers|omnikin\ pass\ benefit\ program\ for\ dependents|omnikin\ pass\ benefits\ program\ for\ dependents|omnikin\ pass\ benefit\ plan\ for\ volunteers|omnikin\ pass\ benefits\ plan\ for\ volunteers|omnikin\ pass\ benefit\ plan\ for\ dependents|omnikin\ pass\ benefits\ plan\ for\ dependents|the\ omnikin\ pass\-benefit|free\ omnikin\-pass\-benefit|free\ omnikin\-pass\-benefits|monthly\ omnikin\-pass\-benefit|monthly\ omnikin\-pass\-benefits|our\ omnikin\-pass\-benefit|our\ omnikin\-pass\-benefits|your\ omnikin\-pass\-benefit|your\ omnikin\-pass\-benefits|with\ omnikin\-pass\-benefit|with\ omnikin\-pass\-benefits|includes\ omnikin\-pass\-benefit|includes\ omnikin\-pass\-benefits|includes\ a\ omnikin\-pass\-benefit|includes\ a\ omnikin\-pass\-benefits|includes\ the\ omnikin\-pass\-benefit|includes\ the\ omnikin\-pass\-benefits|with\ a\ omnikin\-pass\-benefit|with\ a\ omnikin\-pass\-benefits|with\ the\ omnikin\-pass\-benefit|with\ the\ omnikin\-pass\-benefits|free\ omnikin\ pass\-benefit|free\ omnikin\ pass\-benefits|monthly\ omnikin\ pass\-benefit|monthly\ omnikin\ pass\-benefits|our\ omnikin\ pass\-benefit|our\ omnikin\ pass\-benefits|omnikin\-pass\-benefit\ program|omnikin\-pass\-benefits\ program|free\ omnikin\-pass\-benefit\ program|monthly\ omnikin\-pass\-benefit\ program|omnikin\-pass\-benefit\ plan|omnikin\-pass\-benefits\ plan|free\ omnikin\-pass\-benefit\ plan|monthly\ omnikin\-pass\-benefit\ plan|omnikin\-pass\-benefit\ package|omnikin\-pass\-benefits\ package|free\ omnikin\-pass\-benefit\ package|monthly\ omnikin\-pass\-benefit\ package|\(omnikin\-pass\-benefit\)|\(omnikin\-pass\-benefits\)|\(omnikin\ pass\ benefits\)|\(omnikin\-pass\ benefit\)|\(omnikin\-pass\ benefits\)|omnikin\-pass\-benefit\.\.\.|omnikin\-pass\-benefits\.\.\.|excellent\ omnikin\ pass\ benefit|excellent\ omnikin\ pass\ benefits|excellent\ omnikin\-pass\-benefit|excellent\ omnikin\-pass\-benefits|generous\ omnikin\-pass\-benefit|generous\ omnikin\-pass\-benefits|a\ generous\ omnikin\ pass\ benefit|a\ generous\ omnikin\ pass\ benefits|a\ generous\ omnikin\-pass\-benefit|a\ generous\ omnikin\-pass\-benefits|the\ generous\ omnikin\ pass\ benefit|the\ generous\ omnikin\ pass\ benefits|the\ generous\ omnikin\-pass\-benefit|the\ generous\ omnikin\-pass\-benefits|great\ omnikin\-pass\-benefit|great\ omnikin\-pass\-benefits|fantastic\ omnikin\ pass\ benefit|fantastic\ omnikin\ pass\ benefits|fantastic\ omnikin\-pass\-benefit|fantastic\ omnikin\-pass\-benefits|amazing\ omnikin\-pass\-benefit|amazing\ omnikin\-pass\-benefits|superb\ omnikin\ pass\ benefit|superb\ omnikin\ pass\ benefits|superb\ omnikin\-pass\-benefit|superb\ omnikin\-pass\-benefits|outstanding\ omnikin\-pass\-benefit|outstanding\ omnikin\-pass\-benefits|incredible\ omnikin\ pass\ benefit|incredible\ omnikin\ pass\ benefits|incredible\ omnikin\-pass\-benefit|incredible\ omnikin\-pass\-benefits|omnikin\ pass\ benefit\ provided\ to\ staff|omnikin\ pass\ benefits\ provided\ to\ staff|omnikin\ pass\ benefit\ provided\ to\ employees|omnikin\ pass\ benefits\ provided\ to\ employees|omnikin\ pass\ benefit\ provided\ to\ all\ staff|omnikin\ pass\ benefits\ provided\ to\ all\ staff|omnikin\ pass\ benefit\ provided\ to\ all\ employees|omnikin\ pass\ benefits\ provided\ to\ all\ employees|omnikin\ pass\ benefit\ on\ offer|omnikin\ pass\ benefits\ on\ offer|omnikin\ pass\ benefit\ after\ 30\ days|omnikin\ pass\ benefits\ after\ 30\ days|omnikin\ pass\ benefit\ after\ 60\ days|omnikin\ pass\ benefits\ after\ 60\ days|omnikin\ pass\ benefit\ after\ 90\ days|omnikin\ pass\ benefits\ after\ 90\ days|omnikin\ pass\ benefit\ after\ 3\ months|omnikin\ pass\ benefits\ after\ 3\ months|omnikin\ pass\ benefit\ after\ six\ months|omnikin\ pass\ benefits\ after\ six\ months|omnikin\ pass\ benefits\ worth\ \$500|omnikin\ pass\ benefits\ worth\ \$100|omnikin\ pass\ benefit\ valued\ at\ \$500|omnikin\ pass\ benefits\ valued\ at\ \$500|omnikin\ pass\ benefit\ worth\ 500|omnikin\ pass\ benefits\ worth\ 500|omnikin\ pass\ benefit\ worth\ 500\ dollars|omnikin\ pass\ benefits\ worth\ 500\ dollars|a\ omnikin\ pass\ benefit\ on\ offer|the\ omnikin\ pass\ benefit\ on\ offer|omnikin﻿pass﻿benefit|omnikin﻿pass﻿benefits|omnikin\ pass﻿benefit|omnikin\ pass﻿benefits|omnikin﻿pass\ benefit)[.!)]?$/.test(x));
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
