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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:skydiving\ ticket\ benefit|skydiving\ ticket\ benefit\ program|skydiving\ ticket\ provided\ benefit|skydiving\ ticket\ allowance\ benefit|skydiving\ ticket\ stipend\ benefit|skydiving\ ticket\ coverage\ benefit|skydiving\ ticket\ perk\ benefit\ program|skydiving\ ticket\ access\ benefit\ program|skydiving\ ticket\ benefit\ provided|employee\ skydiving\ ticket\ benefit|skydiving\ ticket\ benefits|skydiving\ ticket\ benefit\ included|skydiving\ ticket\ benefit\ package|includes\ skydiving\ ticket\ benefit|free\ skydiving\ ticket\ benefit|skydiving\ ticket\ benefit\-program|skydiving\-ticket\ benefit\-program|skydiving\ ticket\ benefit\ plan|skydiving\ ticket\ benefit\ offered|skydiving\ ticket\ benefits\ program|skydiving\ ticket\-benefit|skydiving\-ticket\ benefit|skydiving\-ticket\-benefit|skydiving\ ticket\-benefit\ program|skydiving\ ticket\ benefits\ package|employee\ skydiving\ ticket\ benefits|skydiving\ ticket\ benefits\ included|skydiving\-ticket\ benefits|skydiving\ ticket\ benefits\ plan|skydiving\ ticket\ benefits\ offered|includes\ skydiving\ ticket\ benefits|free\ skydiving\ ticket\ benefits|a\ skydiving\ ticket\ benefit|the\ skydiving\ ticket\ benefit|\(skydiving\ ticket\ benefit\)|skydiving\ ticket\ benefit\?|skydiving\ ticket\ benefit:|skydiving–ticket\ benefit|a\ skydiving\ ticket\ benefits|the\ skydiving\ ticket\ benefits|free\ skydiving\ ticket\ benefits\ program|free\ skydiving\ ticket\ benefit\ program|skydiving\ ticket\ benefit\ available|skydiving\ ticket\ benefits\ available|our\ skydiving\ ticket\ benefit|with\ skydiving\ ticket\ benefit|skydiving\ ticket–benefit|skydiving\ ticket\ benefit\ for\ employees|skydiving\ ticket\ benefits\ for\ employees|skydiving\ ticket\ benefit\ for\ staff|skydiving\ ticket\ benefits\ for\ staff|skydiving\ ticket\ benefit\ for\ all\ staff|skydiving\ ticket\ benefits\ for\ all\ staff|skydiving—ticket\ benefit|skydiving\ ticket—benefit|skydiving—ticket\ benefits|skydiving\ ticket—benefits|skydiving–ticket\ benefits|skydiving\ ticket–benefits|skydiving\ ticket\-benefits|skydiving\-ticket\-benefits|skydiving\ ticket\-benefits\ program|skydiving\-ticket\ benefits\ program|skydiving\ ticket\ benefit\ for\ all\ employees|skydiving\ ticket\ benefits\ for\ all\ employees|skydiving\-ticket\ benefit\ program|skydiving\-ticket\ benefit\ plan|skydiving\-ticket\ benefits\ plan|skydiving\ ticket\ benefit\ programs|skydiving\ ticket\ benefits\ programs|skydiving\ ticket\ benefits\-program|skydiving–ticket\ benefit\ program|skydiving—ticket\ benefit\ program|a\ skydiving\ ticket\ benefit\ program|the\ skydiving\ ticket\ benefit\ program|a\ skydiving\ ticket\ benefits\ program|skydiving–ticket–benefit|skydiving–ticket–benefits|skydiving—ticket—benefit|skydiving\ ticket\ benefit\ for\ team|skydiving\ ticket\ benefits\ for\ team|skydiving\ ticket\ benefit\ for\ the\ team|skydiving\ ticket\ benefits\ for\ the\ team|including\ skydiving\ ticket\ benefit|including\ skydiving\ ticket\ benefits|includes\ a\ skydiving\ ticket\ benefit|includes\ the\ skydiving\ ticket\ benefit|including\ a\ skydiving\ ticket\ benefit|including\ the\ skydiving\ ticket\ benefit|your\ skydiving\ ticket\ benefit|skydiving\ ticket\ benefit\ packages|skydiving\ ticket\ benefit\ plans|skydiving\ ticket\ benefits\ packages|skydiving\ ticket\ benefits\ plans|skydiving\ ticket\ benefit\ for\ everyone|skydiving\ ticket\ benefits\ for\ everyone|skydiving\ ticket\ benefit\ for\ members|skydiving\ ticket\ benefit\ for\ workers|skydiving—ticket—benefits|skydiving\ ticket\ benefit\ for\ colleagues|skydiving\ ticket\ benefits\ for\ colleagues|skydiving\ ticket\ benefit\ for\ teammates|skydiving\ ticket\ benefits\ for\ teammates|skydiving\ ticket\ benefits\ for\ workers|skydiving\ ticket\ benefit\ for\ all\ workers|skydiving\ ticket\ benefit\ for\ personnel|skydiving\ ticket\ benefits\ for\ personnel|skydiving\ ticket\ benefit\ for\ all\ members|skydiving\ ticket\ benefit\ program\ for\ employees|skydiving\ ticket\ benefits\ program\ for\ employees|skydiving\ ticket\ benefit\ plan\ for\ staff|skydiving\ ticket\ benefits\ plan\ for\ staff|skydiving\ ticket\ benefit\ program\ for\ staff|skydiving\ ticket\ benefit\ plan\ for\ employees|skydiving\ ticket\ benefits\ program\ for\ staff|skydiving\ ticket\ benefits\ plan\ for\ employees|skydiving\ ticket\ benefit\ for\ our\ staff|skydiving\ ticket\ benefits\ for\ our\ staff|skydiving\ ticket\ benefit\ for\ our\ team|skydiving\ ticket\ benefits\ for\ our\ team|skydiving\ ticket\ benefit\ for\ our\ employees|employee\ skydiving\ ticket\ benefit\ program|employee\ skydiving\ ticket\ benefits\ program|employee\ skydiving\ ticket\ benefit\ plan|employees\ skydiving\ ticket\ benefit\ program|staff\ skydiving\ ticket\ benefit\ program|monthly\ skydiving\ ticket\ benefit|monthly\ skydiving\ ticket\ benefits|monthly\ skydiving\ ticket\ benefit\ program|monthly\ skydiving\ ticket\ benefits\ program|monthly\ skydiving\ ticket\ benefit\ plan|monthly\ skydiving\ ticket\ benefits\ plan|free\ skydiving\ ticket\ benefit\ plan|free\ skydiving\ ticket\ benefits\ plan|skydiving\ ticket\ benefit\ plan\ provided|skydiving\ ticket\ benefits\ plan\ provided|skydiving\ ticket\ benefit\ program\ provided|skydiving\ ticket\ benefit\ package\ provided|our\ skydiving\ ticket\ benefits|skydiving\-ticket\ benefit\ for\ staff|skydiving\-ticket\ benefits\ for\ staff|skydiving\-ticket\ benefit\ for\ employees|skydiving\-ticket\ benefit\ for\ team|skydiving\-ticket\ benefit\ for\ all\ employees|skydiving\-ticket\ benefit\ for\ all\ staff|skydiving\ ticket\ benefit\ for\ contractors|skydiving\ ticket\ benefits\ for\ contractors|skydiving\ ticket\ benefit\ scheme|skydiving\ ticket\ benefits\ scheme|a\ skydiving\-ticket\-benefit|a\ skydiving\-ticket\ benefit|a\ skydiving\ ticket\-benefit|the\ skydiving\-ticket\-benefit|the\ skydiving\-ticket\ benefits|the\ skydiving\ ticket\-benefits|the\ skydiving\-ticket\-benefits|skydiving\-ticket\ benefits\ programs|skydiving\-ticket\-benefits\ programs|skydiving\ ticket\-benefits\ programs|annual\ skydiving\ ticket\ benefit|annual\ skydiving\ ticket\ benefits|annual\ skydiving\ ticket\ benefit\ program|annual\ skydiving\ ticket\ benefit\ plan|skydiving\ ticket\ benefit\ for\ interns|skydiving\ ticket\ benefits\ for\ interns|skydiving\ ticket\ benefit\ program\ for\ interns|generous\ skydiving\ ticket\ benefit|generous\ skydiving\ ticket\ benefits|skydiving\ ticket\ benefit\ for\ you|skydiving\ ticket\ benefits\ for\ you|with\ a\ skydiving\ ticket\ benefit|with\ a\ skydiving\ ticket\ benefits|skydiving\ ticket\ benefit\ program\ for\ team|skydiving\ ticket\ benefits\ program\ for\ team|skydiving\ ticket\ benefit\ plan\ for\ team|skydiving\ ticket\ benefits\ plan\ for\ team|skydiving\ ticket\ benefit\ program\ for\ the\ team|skydiving\ ticket\ benefit\ plan\ for\ the\ team|skydiving\ ticket\ benefit\ program\ for\ our\ team|skydiving\ ticket\ benefit\ plan\ for\ our\ team|skydiving\ ticket\ benefit\ package\ for\ team|skydiving\ ticket\ benefits\ package\ for\ team|skydiving\ ticket\ benefit\ programs\ for\ team|skydiving\ ticket\ benefit\ plans\ for\ team|skydiving\ ticket\ benefit\ for\ new\ hires|skydiving\ ticket\ benefits\ for\ new\ hires|skydiving\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ skydiving\ ticket\ benefit|quarterly\ skydiving\ ticket\ benefits|quarterly\ skydiving\ ticket\ benefit\ program|quarterly\ skydiving\ ticket\ benefit\ plan|skydiving\ tickets\ benefit|skydiving\ tickets\ benefits|skydiving\ ticket\ benefit\ monthly|skydiving\ ticket\ benefits\ monthly|wellness\ skydiving\ ticket\ benefit|skydiving\ ticket\ benefit\.\.\.|skydiving\ ticket\ benefit\ program\ for\ all\ employees|skydiving\ ticket\ benefit\ plan\ for\ all\ staff|skydiving\ ticket\ benefit\ package\ for\ employees|skydiving\ ticket\ benefit\ program\ for\ contractors|skydiving\ ticket\ benefit\ scheme\ for\ employees|skydiving\ ticket\ benefit\ for\ all\ team\ members|skydiving\ ticket\ benefit\ available\ for\ employees|skydiving\ ticket\ benefit\ included\ for\ staff|skydiving\ ticket\ benefit\ stipend|skydiving\ ticket\ benefit\ of\ \$100|skydiving\ ticket\ benefits\ program\ for\ all\ employees|skydiving\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ skydiving\ ticket\ benefit|free\ monthly\ skydiving\ ticket\ benefits|monthly\ free\ skydiving\ ticket\ benefit|free\ weekly\ skydiving\ ticket\ benefit|free\ annual\ skydiving\ ticket\ benefit|free\ quarterly\ skydiving\ ticket\ benefit|weekly\ skydiving\ ticket\ benefit|weekly\ skydiving\ ticket\ benefits|daily\ skydiving\ ticket\ benefit|daily\ skydiving\ ticket\ benefits|generous\ skydiving\ ticket\ benefit\ program|generous\ skydiving\ ticket\ benefits\ program|generous\ skydiving\ ticket\ benefit\ plan|generous\ skydiving\ ticket\ benefit\ package|monthly\ skydiving\ ticket\ benefit\ package|monthly\ skydiving\ ticket\ benefits\ package|annual\ skydiving\ ticket\ benefit\ package|quarterly\ skydiving\ ticket\ benefit\ package|weekly\ skydiving\ ticket\ benefit\ package|monthly\ skydiving\ ticket\ stipend\ benefit|skydiving\ ticket\ benefit\ entitlement|skydiving\ ticket\ benefits\ entitlement|skydiving\ ticket\ benefit\ offer|skydiving\ ticket\ benefits\ offer|skydiving\ ticket\ benefit\ perk|skydiving\ ticket\ benefits\ perk|skydiving\ ticket\ benefit\ available\ for\ staff|skydiving\ ticket\ benefit\ \(included\)|skydiving\ ticket\ benefits\ \(included\)|free\ skydiving\ ticket\ benefit\ for\ staff|free\ skydiving\ ticket\ benefits\ for\ staff|free\ skydiving\ ticket\ benefit\ for\ employees|free\ skydiving\ ticket\ benefits\ for\ employees|free\ skydiving\ ticket\ benefit\ for\ team|free\ skydiving\ ticket\ benefit\ for\ all\ staff|free\ skydiving\ ticket\ benefit\ for\ our\ staff|free\ skydiving\ ticket\ benefit\ for\ our\ team|our\ skydiving\ ticket\ benefit\ program|our\ skydiving\ ticket\ benefits\ program|our\ skydiving\ ticket\ benefit\ plan|our\ skydiving\ ticket\ benefits\ plan|our\ skydiving\ ticket\ benefit\ package|our\ skydiving\ ticket\ benefits\ package|your\ skydiving\ ticket\ benefit\ program|your\ skydiving\ ticket\ benefit\ plan|skydiving\ ticket\ benefit\ for\ remote\ staff|skydiving\ ticket\ benefits\ for\ remote\ staff|skydiving\ ticket\ benefit\ for\ remote\ employees|skydiving\ ticket\ benefits\ for\ remote\ employees|skydiving\ ticket\ benefit\ for\ remote\ team|skydiving\ ticket\ benefit\ for\ remote\ workers|skydiving\ ticket\ benefit\ for\ remote\ team\ members|remote\ skydiving\ ticket\ benefit|remote\ skydiving\ ticket\ benefits|remote\ skydiving\ ticket\ benefit\ program|skydiving\ ticket\ benefit\ for\ hybrid\ staff|skydiving\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ skydiving\ ticket\ benefit|skydiving\ ticket\ benefit\ for\ on\-site\ staff|staff\ skydiving\ ticket\ benefit|staff\ skydiving\ ticket\ benefits|skydiving\ ticket\ benefit\ schemes|skydiving\ ticket\ benefits\ schemes|skydiving\ ticket\ benefit\ of\ \$50|skydiving\ ticket\ benefits\ of\ \$50|skydiving\ ticket\ benefit\ of\ \$25|skydiving\ ticket\ benefit\ of\ \$200|monthly\ free\ skydiving\ ticket\ benefits|free\ monthly\ skydiving\ ticket\ benefit\ program|with\ skydiving\ ticket\ benefits|with\ the\ skydiving\ ticket\ benefit|with\ the\ skydiving\ ticket\ benefits|our\ skydiving\ ticket\ benefit\ for\ staff|our\ skydiving\ ticket\ benefits\ for\ staff|our\ skydiving\ ticket\ benefit\ for\ employees|our\ skydiving\ ticket\ benefit\ for\ team|your\ skydiving\ ticket\ benefit\ for\ staff|skydiving\ ticket\ benefits\ provided|skydiving\ ticket\ benefit\ provided\ for\ staff|weekly\ skydiving\ ticket\ benefit\ program|weekly\ skydiving\ ticket\ benefits\ program|weekly\ skydiving\ ticket\ benefit\ plan|daily\ skydiving\ ticket\ benefit\ program|skydiving\ ticket\ benefit\ for\ part\-timers|skydiving\ ticket\ benefits\ for\ part\-timers|skydiving\ ticket\ benefit\ for\ part\-time\ staff|skydiving\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ skydiving\ ticket\ benefit|complimentary\ skydiving\ ticket\ benefits|skydiving\ ticket\ benefit\ for\ vendors|skydiving\ ticket\ benefits\ for\ vendors|skydiving\ ticket\ benefit\ onsite|skydiving\ ticket\ benefits\ onsite|skydiving\ ticket\ benefit\ on\-site|skydiving\ ticket\ benefit\ for\ seasonal\ staff|skydiving\ ticket\ benefits\ for\ seasonal\ staff|skydiving\ ticket\ benefit\ for\ temporary\ staff|skydiving\ ticket\ benefits\ for\ temporary\ staff|skydiving\ ticket\ benefit\ for\ contract\ staff|skydiving\ ticket\ benefits\ for\ contract\ staff|skydiving\ ticket\ benefits\ for\ on\-site\ staff|skydiving\ ticket\ benefits\ for\ on\-site\ employees|skydiving\ ticket\ benefits\ for\ hybrid\ staff|skydiving\ ticket\ benefits\ for\ hybrid\ employees|skydiving\ ticket\ benefit\ for\ hybrid\ team|skydiving\ ticket\ benefits\ for\ hybrid\ team|skydiving\ ticket\ benefits\ for\ remote\ workers|skydiving\ ticket\ benefit\ for\ on\-site\ team|skydiving\ ticket\ benefits\ for\ on\-site\ team|skydiving\ ticket\ benefit\ for\ on\-site\ workers|skydiving\ ticket\ benefits\ for\ on\-site\ workers|skydiving\ ticket\ benefit\ included\ for\ everyone|skydiving\ ticket\ benefits\ included\ for\ everyone|skydiving\ ticket\ benefit\ \(free\)|skydiving\ ticket\ benefits\ \(free\)|skydiving\ ticket\ benefit\ for\ seasonal\ employees|skydiving\ ticket\ benefit\ for\ temporary\ employees|seasonal\ skydiving\ ticket\ benefit|temporary\ skydiving\ ticket\ benefit|skydiving\ ticket\ benefit\ for\ seasonal\ workers|skydiving\ ticket\ benefits\ for\ seasonal\ workers|skydiving\ ticket\ benefit\ for\ contract\ workers|skydiving\ ticket\ benefits\ for\ contract\ workers|skydiving\ ticket\ benefit\ for\ hybrid\ workers|skydiving\ ticket\ benefits\ for\ hybrid\ workers|skydiving\ ticket\ benefits\ for\ all\ workers|skydiving\ ticket\ benefit\ options|skydiving\ ticket\ benefits\ options|skydiving\ ticket\ benefit\ option|skydiving\ ticket\ benefit\ for\ volunteers|skydiving\ ticket\ benefits\ for\ volunteers|skydiving\ ticket\ benefits\?|skydiving\ ticket\ benefits:|skydiving\ ticket\ benefits\.|skydiving\ ticket\ benefits!|skydiving\ ticket\ benefits\)|skydiving\ ticket\ benefit\ included\ for\ all|employees\ skydiving\ ticket\ benefit|employees\ skydiving\ ticket\ benefits|a\ skydiving\ ticket\ benefit\ for\ employees|a\ skydiving\ ticket\ benefit\ for\ staff|the\ skydiving\ ticket\ benefit\ for\ employees|the\ skydiving\ ticket\ benefit\ for\ staff|skydiving\ ticket\ benefit\ for\ the\ whole\ team|skydiving\ ticket\ benefits\ for\ the\ whole\ team|skydiving\ ticket\ benefit\ for\ everybody|skydiving\ ticket\ benefits\ for\ everybody|paid\ skydiving\ ticket\ benefit|paid\ skydiving\ ticket\ benefits|skydiving\ ticket\ benefit\ reimbursement|skydiving\ ticket\ benefits\ reimbursement|skydiving\ ticket\ benefit\ for\ new\ staff|skydiving\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ skydiving\ ticket\ benefit|includes\ generous\ skydiving\ ticket\ benefit|skydiving\ ticket\ benefit\ for\ new\ employees|skydiving\ ticket\ benefits\ for\ new\ employees|skydiving\ ticket\ benefit\ for\ all|skydiving\ ticket\ benefits\ for\ all|skydiving\ ticket\ benefit\ for\ the\ staff|skydiving\ ticket\ benefits\ for\ the\ staff|skydiving\ ticket\ benefit\ for\ the\ employees|skydiving\ ticket\ benefits\ for\ the\ employees|skydiving\ ticket\ benefit\ for\ people|skydiving\ ticket\ benefits\ for\ people|skydiving\ ticket\ benefit\ for\ the\ office|skydiving\ ticket\ benefits\ for\ the\ office|offers\ skydiving\ ticket\ benefit|offers\ skydiving\ ticket\ benefits|skydiving\ ticket\ benefit\ at\ no\ cost|skydiving\ ticket\ benefits\ at\ no\ cost|skydiving\ ticket\ benefit\ annually|skydiving\ ticket\ benefits\ annually|skydiving\ ticket\ benefit\ yearly|skydiving\ ticket\ benefits\ yearly|skydiving\ ticket\ benefit\ for\ staff\ members|skydiving\ ticket\ benefits\ for\ staff\ members|skydiving\ ticket\ benefit\ of\ \$75|skydiving\ ticket\ benefit\ of\ \$150|skydiving\ ticket\ benefit\ of\ \$1000|yearly\ skydiving\ ticket\ benefit|yearly\ skydiving\ ticket\ benefits|we\ offer\ a\ skydiving\ ticket\ benefit|we\ offer\ skydiving\ ticket\ benefit|skydiving\ ticket\ benefit\ applies|skydiving\ ticket\ benefits\ apply|skydiving\ ticket\ benefit\ eligibility|skydiving\ ticket\ benefits\ eligibility|skydiving\ ticket\ benefit\ for\ freelancers|skydiving\ ticket\ benefits\ for\ freelancers|skydiving\ ticket\ benefit\ for\ gig\ workers|skydiving\ ticket\ benefit\ for\ shift\ workers|skydiving\ ticket\ benefit\ for\ night\ staff|skydiving\ ticket\ benefit\ for\ weekend\ staff|skydiving\ ticket\ benefit\ for\ hourly\ staff|skydiving\ ticket\ benefit\ for\ managers|skydiving\ ticket\ benefit\ for\ directors|skydiving\ ticket\ benefit\ for\ drivers|skydiving\ ticket\ benefit\ for\ nurses|skydiving\ ticket\ benefit\ for\ trainees|skydiving\ ticket\ benefit\ for\ part\-time\ workers|skydiving\ ticket\ benefits\ for\ part\-time\ workers|skydiving\ ticket\ benefit\ for\ full\-time\ workers|skydiving\ ticket\ benefits\ for\ full\-time\ workers|skydiving\ ticket\ benefit\ for\ our\ contractors|skydiving\ ticket\ benefits\ for\ our\ contractors|skydiving\ ticket\ benefit\ of\ \$250|skydiving\ ticket\ benefit\ of\ \$300|skydiving\ ticket\ benefit\ worth\ \$100|skydiving\ ticket\ benefit\ worth\ \$500|skydiving\ ticket\ benefit\ up\ to\ \$100|skydiving\ ticket\ benefits\ up\ to\ \$100|skydiving\ ticket\ benefit\ \(monthly\)|skydiving\ ticket\ benefits\ \(monthly\)|skydiving\ ticket\ benefit\ \(remote\)|skydiving\ ticket\ benefit\ \(for\ employees\)|skydiving\ ticket\ benefit\ subsidy|skydiving\ ticket\ benefit\ discount|skydiving\ ticket\ benefit\ voucher|subsidized\ skydiving\ ticket\ benefit|subsidized\ skydiving\ ticket\ benefits|company\ skydiving\ ticket\ benefit|company\ skydiving\ ticket\ benefits|skydiving\ ticket\ benefit\ –\ program|skydiving\ ticket\ benefit\ –\ included|skydiving\ ticket\ benefit!!|skydiving\ ticket\ benefits!!|skydiving\ ticket\ benefit!\?|skydiving\ ticket\ benefit\ for\ students|skydiving\ ticket\ benefits\ for\ students|skydiving\ ticket\ benefit\ for\ learners|skydiving\ ticket\ benefits\ for\ learners|skydiving\ ticket\ benefit\ for\ pupils|skydiving\ ticket\ benefit\ for\ teachers|skydiving\ ticket\ benefit\ for\ parents|skydiving\ ticket\ benefit\ for\ graduates|skydiving\ ticket\ benefit\ for\ alumni|skydiving\ ticket\ benefit\ for\ a\ student|student\ skydiving\ ticket\ benefit|student\ skydiving\ ticket\ benefits|skydiving\ ticket\ benefit\ credit|skydiving\ ticket\ benefits\ credit|skydiving\ ticket\ benefit\ credits|skydiving\ ticket\ benefit\ worth\ \$250|skydiving\ ticket\ benefits\ worth\ \$250|skydiving\ ticket\ benefit\ worth\ \$50|skydiving\ ticket\ benefit\ worth\ \$200|skydiving\ ticket\ benefit\ worth\ \$75|skydiving\ ticket\ benefit\ worth\ \$150|skydiving\ ticket\ benefit\ of\ \$500|skydiving\ ticket\ benefits\ of\ \$500|skydiving\ ticket\ benefit\ up\ to\ \$250|skydiving\ ticket\ benefits\ up\ to\ \$250|skydiving\ ticket\ benefit\ allowance|skydiving\ ticket\ benefits\ allowance|skydiving\ ticket\ benefit\ cashback|skydiving\ ticket\ benefit\ rebate|skydiving\ ticket\ benefit\ refund|skydiving\ ticket\ benefit\-programs|skydiving\ ticket\ benefits\-programs|skydiving\ ticket\ benefit\-plans|skydiving\ ticket\ benefit\-packages|skydiving\ ticket\ benefit–program|skydiving\ ticket\ benefit–programs|skydiving\ ticket\ benefit–plan|skydiving\ ticket\ benefit–plans|skydiving\ ticket\ benefit–package|skydiving\ ticket\ benefit–packages|skydiving\ ticket\ benefits–program|skydiving\ ticket\ benefits–programs|skydiving\ ticket\ benefit—program|skydiving\ ticket\ benefit—programs|skydiving\ ticket\ benefit—plan|skydiving\ ticket\ benefit—package|skydiving\ ticket\ benefit\ \(staff\)|skydiving\ ticket\ benefits\ \(staff\)|skydiving\ ticket\ benefit\ \(employees\)|skydiving\ ticket\ benefit\ \(team\)|skydiving\ ticket\ benefit\ \(all\ staff\)|skydiving\ ticket\ benefit\ \(everyone\)|skydiving\ ticket\ benefit\ \(for\ staff\)|no\ skydiving\ ticket\ benefit|no\ skydiving\ ticket\ benefits|skydiving\ ticket\ benefit\ policy|skydiving\ ticket\ benefits\ policy|skydiving\ ticket\ benefit\ policies|skydiving\ ticket\ benefits–plan|skydiving\ ticket\ benefits–plans|skydiving\ ticket\ benefits–package|skydiving\ ticket\ benefits–packages|skydiving\ ticket\ benefits—program|skydiving\ ticket\ benefits—programs|skydiving\ ticket\ benefits—plan|skydiving\ ticket\ benefits—plans|skydiving\ ticket\ benefits—package|skydiving\ ticket\ benefits—packages|skydiving\ ticket\ benefit—plans|skydiving\ ticket\ benefit—packages|skydiving\ ticket\ benefit\-perk|skydiving\ ticket\ benefit\-perks|skydiving\ ticket\ benefits\-perk|skydiving\ ticket\ benefit\-scheme|skydiving\ ticket\ benefit\-schemes|skydiving\ ticket\ benefit\-option|skydiving\ ticket\ benefit\-options|skydiving\ ticket\ benefit\-policy|skydiving\ ticket\ benefit\-policies|skydiving\ ticket\ benefit\-entitlement|skydiving\ ticket\ benefit\-reimbursement|skydiving\ ticket\ benefit\-stipend|skydiving\ ticket\ benefit\-allowance|a\ skydiving\ ticket\ benefit\ plan|a\ skydiving\ ticket\ benefit\ plans|a\ skydiving\ ticket\ benefit\ package|a\ skydiving\ ticket\ benefit\ packages|a\ skydiving\ ticket\ benefits\ plan|a\ skydiving\ ticket\ benefits\ package|a\ skydiving\ ticket\ benefit\ perk|a\ skydiving\ ticket\ benefit\ scheme|a\ skydiving\ ticket\ benefit\ policy|the\ skydiving\ ticket\ benefit\ plan|the\ skydiving\ ticket\ benefit\ package|the\ skydiving\ ticket\ benefits\ plan|the\ skydiving\ ticket\ benefits\ package|the\ skydiving\ ticket\ benefit\ perk|the\ skydiving\ ticket\ benefit\ scheme|skydiving\ ticket\ benefit\ today|skydiving\ ticket\ benefits\ today|skydiving\ ticket\ benefit\ now|skydiving\ ticket\ benefits\ now|skydiving\ ticket\ benefit\ plan\ today|skydiving\ ticket\ benefit\ program\ today|skydiving\ ticket\ benefit\ of\ \$400|skydiving\ ticket\ benefits\ of\ \$400|skydiving\ ticket\ benefit\ worth\ \$400|skydiving\ ticket\ benefits\ worth\ \$400|skydiving\ ticket\ benefit\ up\ to\ \$400|skydiving\ ticket\ benefits\ up\ to\ \$400|skydiving\ ticket\ benefit\ of\ \$600|skydiving\ ticket\ benefits\ of\ \$600|skydiving\ ticket\ benefit\ worth\ \$600|skydiving\ ticket\ benefits\ worth\ \$600|skydiving\ ticket\ benefit\ up\ to\ \$600|skydiving\ ticket\ benefits\ up\ to\ \$600|skydiving\ ticket\ benefit\ of\ \$800|skydiving\ ticket\ benefits\ of\ \$800|skydiving\ ticket\ benefit\ worth\ \$800|skydiving\ ticket\ benefits\ worth\ \$800|skydiving\ ticket\ benefit\ up\ to\ \$800|skydiving\ ticket\ benefits\ up\ to\ \$800|skydiving\ ticket\ benefit\ for\ dads|skydiving\ ticket\ benefits\ for\ dads|skydiving\ ticket\ benefit\ for\ fathers|skydiving\ ticket\ benefits\ for\ fathers|skydiving\ ticket\ benefits\ for\ parents|skydiving\ ticket\ benefit\ for\ crew|skydiving\ ticket\ benefits\ for\ crew|skydiving\ ticket\ benefit\ for\ aides|skydiving\ ticket\ benefits\ for\ aides|skydiving\ ticket\ benefit\ for\ temps|skydiving\ ticket\ benefits\ for\ temps|skydiving\ ticket\ benefit\ for\ helpers|skydiving\ ticket\ benefits\ for\ helpers|skydiving\ ticket\ benefit\ for\ apprentices|skydiving\ ticket\ benefits\ for\ apprentices|skydiving\ ticket\ benefit\ for\ applicants|skydiving\ ticket\ benefits\ for\ applicants|skydiving\ ticket\ benefit\ for\ candidates|skydiving\ ticket\ benefits\ for\ candidates|skydiving\ ticket\ benefit\ for\ executives|skydiving\ ticket\ benefits\ for\ executives|skydiving\ ticket\ benefit\ bonus|skydiving\ ticket\ benefits\ bonus|skydiving\ ticket\ benefit\ grant|skydiving\ ticket\ benefits\ grant|skydiving\ ticket\ benefit\ points|skydiving\ ticket\ benefits\ points|skydiving\ ticket\ benefit\ reward|skydiving\ ticket\ benefits\ reward|skydiving\ ticket\ benefit\ coverage|skydiving\ ticket\ benefits\ coverage|skydiving\ ticket\ benefit\ fund|skydiving\ ticket\ benefits\ fund|skydiving\ ticket\ benefit\ support|skydiving\ ticket\ benefits\ support|additional\ skydiving\ ticket\ benefit|additional\ skydiving\ ticket\ benefits|extra\ skydiving\ ticket\ benefit|extra\ skydiving\ ticket\ benefits|skydiving\ ticket\ benefit\ \$400|skydiving\ ticket\ benefits\ \$400|skydiving\ ticket\ benefit\ \$600|skydiving\ ticket\ benefits\ \$600|skydiving\ ticket\ benefit\ \$800|skydiving\ ticket\ benefits\ \$800|skydiving\ ticket\ benefit\ \$900|skydiving\ ticket\ benefits\ \$900|skydiving\ ticket\ benefit\ of\ \$900|skydiving\ ticket\ benefits\ of\ \$900|skydiving\ ticket\ benefit\ worth\ \$900|skydiving\ ticket\ benefits\ worth\ \$900|skydiving\ ticket\ benefit\ up\ to\ \$900|skydiving\ ticket\ benefits\ up\ to\ \$900|skydiving\ ticket\ benefit\ for\ moms|skydiving\ ticket\ benefits\ for\ moms|skydiving\ ticket\ benefit\ for\ mothers|skydiving\ ticket\ benefits\ for\ mothers|skydiving\ ticket\ benefit\ for\ kids|skydiving\ ticket\ benefits\ for\ kids|skydiving\ ticket\ benefit\ for\ children|skydiving\ ticket\ benefits\ for\ children|skydiving\ ticket\ benefit\ for\ seniors|skydiving\ ticket\ benefits\ for\ seniors|skydiving\ ticket\ benefit\ for\ retirees|skydiving\ ticket\ benefits\ for\ retirees|skydiving\ ticket\ benefit\ for\ veterans|skydiving\ ticket\ benefits\ for\ veterans|skydiving\ ticket\ benefit\ for\ spouses|skydiving\ ticket\ benefits\ for\ spouses|skydiving\ ticket\ benefit\ for\ partners|skydiving\ ticket\ benefits\ for\ partners|skydiving\ ticket\ benefit\ for\ families|skydiving\ ticket\ benefits\ for\ families|skydiving\ ticket\ benefit\ for\ dependents|skydiving\ ticket\ benefits\ for\ dependents|skydiving\ ticket\ benefit\ card|skydiving\ ticket\ benefits\ card|skydiving\ ticket\ benefit\ pass|skydiving\ ticket\ benefits\ pass|skydiving\ ticket\ benefit\ access|skydiving\ ticket\ benefits\ access|skydiving\ ticket\ benefit\ entry|skydiving\ ticket\ benefits\ entry|skydiving\ ticket\ benefit\ \$1000|skydiving\ ticket\ benefits\ \$1000|skydiving\ ticket\ benefit\ worth\ \$1000|skydiving\ ticket\ benefits\ worth\ \$1000|skydiving\ ticket\ benefit\ up\ to\ \$1000|skydiving\ ticket\ benefits\ up\ to\ \$1000|skydiving\ ticket\ benefit\ \$125|skydiving\ ticket\ benefits\ \$125|skydiving\ ticket\ benefit\ \$175|skydiving\ ticket\ benefits\ \$175|skydiving\ ticket\ benefit\ for\ grandparents|skydiving\ ticket\ benefits\ for\ grandparents|skydiving\ ticket\ benefit\ for\ toddlers|skydiving\ ticket\ benefits\ for\ toddlers|skydiving\ ticket\ benefit\ for\ infants|skydiving\ ticket\ benefits\ for\ infants|skydiving\ ticket\ benefit\ for\ babies|skydiving\ ticket\ benefits\ for\ babies|skydiving\ ticket\ benefit\ for\ teens|skydiving\ ticket\ benefits\ for\ teens|skydiving\ ticket\ benefit\ for\ teenagers|skydiving\ ticket\ benefits\ for\ teenagers|skydiving\ ticket\ benefit\ for\ adults|skydiving\ ticket\ benefits\ for\ adults|skydiving\ ticket\ benefit\ for\ women|skydiving\ ticket\ benefits\ for\ women|skydiving\ ticket\ benefit\ for\ men|skydiving\ ticket\ benefits\ for\ men|skydiving\ ticket\ benefit\ for\ girls|skydiving\ ticket\ benefits\ for\ girls|skydiving\ ticket\ benefit\ for\ boys|skydiving\ ticket\ benefits\ for\ boys|skydiving\ ticket\ benefit\ ticket|skydiving\ ticket\ benefits\ ticket|skydiving\ ticket\ benefits\ voucher|skydiving\ ticket\ benefit\ membership|skydiving\ ticket\ benefits\ membership|skydiving\ ticket\ benefit\ subscription|skydiving\ ticket\ benefits\ subscription|skydiving\ ticket\ benefit\ \$1500|skydiving\ ticket\ benefits\ \$1500|skydiving\ ticket\ benefit\ worth\ \$1500|skydiving\ ticket\ benefits\ worth\ \$1500|skydiving\ ticket\ benefit\ up\ to\ \$1500|skydiving\ ticket\ benefits\ up\ to\ \$1500|skydiving\ ticket\ benefit\ \$225|skydiving\ ticket\ benefits\ \$225|skydiving\ ticket\ benefit\ \$275|skydiving\ ticket\ benefits\ \$275|skydiving\ ticket\ benefit\ is\ included|skydiving\ ticket\ benefits\ are\ included|skydiving\ ticket\ benefit\ is\ provided|skydiving\ ticket\ benefits\ are\ provided|skydiving\ ticket\ benefit\ \-\ included|skydiving\ ticket\ benefits\ \-\ included|skydiving\ ticket\ benefit\ \-\ provided|skydiving\ ticket\ benefits\ \-\ provided|a\ monthly\ skydiving\ ticket\ benefit|a\ monthly\ skydiving\ ticket\ benefits|the\ monthly\ skydiving\ ticket\ benefit|skydiving\ ticket\ benefit\ per\ month|skydiving\ ticket\ benefits\ per\ month|skydiving\ ticket\ benefit\ per\ year|skydiving\ ticket\ benefits\ per\ year|skydiving\ ticket\ benefit\ \(worth\ \$100\)|skydiving\ ticket\ benefits\ \(worth\ \$100\)|skydiving\ ticket\ benefit\ \&\ more|skydiving\ ticket\ benefits\ \&\ more|skydiving\ ticket\ benefit\ from\ day\ one|skydiving\ ticket\ benefits\ from\ day\ one|skydiving\ ticket\ benefit\ for\ every\ employee|skydiving\ ticket\ benefits\ for\ every\ employee|skydiving\ ticket\ benefit\ for\ each\ employee|skydiving\ ticket\ benefits\ for\ each\ employee|skydiving\ ticket\ benefit\ for\ every\ worker|skydiving\ ticket\ benefits\ for\ every\ worker|skydiving\ ticket\ benefit\ for\ each\ worker|skydiving\ ticket\ benefits\ for\ each\ worker|skydiving\ ticket\ benefit\ for\ employee|skydiving\ ticket\ benefits\ for\ employee|skydiving\ ticket\ benefit\ for\ worker|skydiving\ ticket\ benefits\ for\ worker|skydiving\ ticket\ benefit\ for\ all\ the\ staff|skydiving\ ticket\ benefits\ for\ all\ the\ staff|skydiving\ ticket\ benefit\ for\ all\ the\ employees|skydiving\ ticket\ benefits\ for\ all\ the\ employees|skydiving\ ticket\ benefit\ perks|skydiving\ ticket\ benefits\ perks|skydiving\ ticket\ benefit\ weekly|skydiving\ ticket\ benefits\ weekly|skydiving\ ticket\ benefit\ \$700|skydiving\ ticket\ benefits\ \$700|skydiving\ ticket\ benefit\ \$500|skydiving\ ticket\ benefits\ \$500|skydiving\ ticket\ benefit\ worth\ \$950|skydiving\ ticket\ benefits\ worth\ \$950|skydiving\ ticket\ benefit\ worth\ \$700|skydiving\ ticket\ benefits\ worth\ \$700|skydiving\ ticket\ benefit\ up\ to\ \$700|skydiving\ ticket\ benefits\ up\ to\ \$700|skydiving\ ticket\ benefit\ for\ sons|skydiving\ ticket\ benefits\ for\ sons|skydiving\ ticket\ benefit\ for\ daughters|skydiving\ ticket\ benefits\ for\ daughters|skydiving\ ticket\ benefit\ for\ siblings|skydiving\ ticket\ benefits\ for\ siblings|skydiving\ ticket\ benefit\ for\ brothers|skydiving\ ticket\ benefits\ for\ brothers|skydiving\ ticket\ benefit\ for\ sisters|skydiving\ ticket\ benefits\ for\ sisters|skydiving\ ticket\ benefit\ for\ husbands|skydiving\ ticket\ benefits\ for\ husbands|skydiving\ ticket\ benefit\ for\ wives|skydiving\ ticket\ benefits\ for\ wives|skydiving\ ticket\ benefit\ for\ grandchildren|skydiving\ ticket\ benefits\ for\ grandchildren|skydiving\ ticket\ benefit\ for\ nieces|skydiving\ ticket\ benefits\ for\ nieces|skydiving\ ticket\ benefit\ for\ nephews|skydiving\ ticket\ benefits\ for\ nephews|skydiving\ ticket\ benefit\ for\ uncles|skydiving\ ticket\ benefits\ for\ uncles|skydiving\ ticket\ benefit\ for\ aunts|skydiving\ ticket\ benefits\ for\ aunts|skydiving\ ticket\ benefit\ for\ cousins|skydiving\ ticket\ benefits\ for\ cousins|skydiving\ ticket\ benefit\ wallet|skydiving\ ticket\ benefits\ wallet|skydiving\ ticket\ benefit\ gift|skydiving\ ticket\ benefits\ gift|skydiving\ ticket\ benefit\ coupon|skydiving\ ticket\ benefits\ coupon|skydiving\ ticket\ benefit\ deal|skydiving\ ticket\ benefits\ deal|skydiving\ ticket\ benefit\ credit\ card|skydiving\ ticket\ benefits\ credit\ card|skydiving\ ticket\ benefit\ gift\ card|skydiving\ ticket\ benefits\ gift\ card|skydiving\ ticket\ benefit\ \$2000|skydiving\ ticket\ benefits\ \$2000|skydiving\ ticket\ benefit\ worth\ \$2000|skydiving\ ticket\ benefits\ worth\ \$2000|skydiving\ ticket\ benefit\ up\ to\ \$2000|skydiving\ ticket\ benefits\ up\ to\ \$2000|skydiving\ ticket\ benefit\ \$325|skydiving\ ticket\ benefits\ \$325|skydiving\ ticket\ benefit\ \$375|skydiving\ ticket\ benefits\ \$375|skydiving\ ticket\ benefit…|skydiving\ ticket\ benefits…|skydiving\ ticket\ benefit\ …|skydiving\ ticket\ benefits\ …|skydiving\ ticket\ benefit\-|skydiving\ ticket\ benefits\-|skydiving\ ticket\ benefit\ \-|skydiving\ ticket\ benefits\ \-|skydiving\ ticket\ benefit–|skydiving\ ticket\ benefits–|skydiving\ ticket\ benefit—|skydiving\ ticket\ benefits—|skydiving\ ticket\ benefit\ wallet\ for\ employees|skydiving\ ticket\ benefits\ wallet\ for\ employees|skydiving\ ticket\ benefit\ wallet\ for\ staff|skydiving\ ticket\ benefits\ wallet\ for\ staff|skydiving\ ticket\ benefit\ for\ in\-laws|skydiving\ ticket\ benefits\ for\ in\-laws|skydiving\ ticket\ benefit\ for\ stepchildren|skydiving\ ticket\ benefits\ for\ stepchildren|skydiving\ ticket\ benefit\ for\ stepkids|skydiving\ ticket\ benefits\ for\ stepkids|skydiving\ ticket\ benefit\ for\ foster\ children|skydiving\ ticket\ benefits\ for\ foster\ children|skydiving\ ticket\ benefit\ for\ adopted\ children|skydiving\ ticket\ benefits\ for\ adopted\ children|skydiving\ ticket\ benefit\ for\ godchildren|skydiving\ ticket\ benefits\ for\ godchildren|skydiving\ ticket\ benefit\ for\ grandsons|skydiving\ ticket\ benefits\ for\ grandsons|skydiving\ ticket\ benefit\ for\ granddaughters|skydiving\ ticket\ benefits\ for\ granddaughters|skydiving\ ticket\ benefit\ for\ great\-grandchildren|skydiving\ ticket\ benefits\ for\ great\-grandchildren|skydiving\ ticket\ benefit\ for\ parents\-in\-law|skydiving\ ticket\ benefits\ for\ parents\-in\-law|skydiving\ ticket\ benefit\ for\ mothers\-in\-law|skydiving\ ticket\ benefits\ for\ mothers\-in\-law|skydiving\ ticket\ benefit\ for\ fathers\-in\-law|skydiving\ ticket\ benefits\ for\ fathers\-in\-law|skydiving\ ticket\ benefit\ for\ sisters\-in\-law|skydiving\ ticket\ benefits\ for\ sisters\-in\-law|skydiving\ ticket\ benefit\ for\ brothers\-in\-law|skydiving\ ticket\ benefits\ for\ brothers\-in\-law|skydiving\ ticket\ benefit\ check|skydiving\ ticket\ benefits\ check|skydiving\ ticket\ benefit\ payout|skydiving\ ticket\ benefits\ payout|skydiving\ ticket\ benefit\ app|skydiving\ ticket\ benefits\ app|skydiving\ ticket\ benefit\ portal|skydiving\ ticket\ benefits\ portal|skydiving\ ticket\ benefit\ account|skydiving\ ticket\ benefits\ account|skydiving\ ticket\ benefit\ balance|skydiving\ ticket\ benefits\ balance|skydiving\ ticket\ benefit\ \$2500|skydiving\ ticket\ benefits\ \$2500|skydiving\ ticket\ benefit\ worth\ \$2500|skydiving\ ticket\ benefits\ worth\ \$2500|skydiving\ ticket\ benefit\ up\ to\ \$2500|skydiving\ ticket\ benefits\ up\ to\ \$2500|skydiving\ ticket\ benefit\ \$100|skydiving\ ticket\ benefits\ \$100|skydiving\ ticket\ benefit\ \$425|skydiving\ ticket\ benefits\ \$425|skydiving\ ticket\ benefit\ \$475|skydiving\ ticket\ benefits\ \$475|skydiving\ ticket\ benefit\ each\ month|skydiving\ ticket\ benefits\ each\ month|skydiving\ ticket\ benefit\ every\ month|skydiving\ ticket\ benefits\ every\ month|skydiving\ ticket\ benefit\ each\ year|skydiving\ ticket\ benefits\ each\ year|skydiving\ ticket\ benefit\ every\ year|skydiving\ ticket\ benefits\ every\ year|skydiving\ ticket\ benefit\ each\ week|skydiving\ ticket\ benefits\ each\ week|skydiving\ ticket\ benefit\ every\ week|skydiving\ ticket\ benefits\ every\ week|skydiving\ ticket\ benefit\ each\ day|skydiving\ ticket\ benefits\ each\ day|skydiving\ ticket\ benefit\ every\ day|skydiving\ ticket\ benefits\ every\ day|skydiving\ ticket\ benefit\ per\ week|skydiving\ ticket\ benefits\ per\ week|skydiving\ ticket\ benefit\ per\ day|skydiving\ ticket\ benefits\ per\ day|skydiving\ ticket\ benefit;|skydiving\ ticket\ benefits;|skydiving\ ticket\ benefit,|skydiving\ ticket\ benefits,|skydiving\ ticket\ benefit\ check\ for\ employees|skydiving\ ticket\ benefits\ check\ for\ employees|skydiving\ ticket\ benefit\ account\ for\ staff|skydiving\ ticket\ benefits\ account\ for\ staff|free\ skydiving\ ticket\ benefits\ for\ all\ staff|free\ skydiving\ ticket\ benefit\ for\ all\ employees|free\ skydiving\ ticket\ benefits\ for\ all\ employees|free\ skydiving\ ticket\ benefits\ for\ team|free\ skydiving\ ticket\ benefit\ for\ volunteers|free\ skydiving\ ticket\ benefits\ for\ volunteers|free\ skydiving\ ticket\ benefit\ for\ workers|free\ skydiving\ ticket\ benefits\ for\ workers|free\ skydiving\ ticket\ benefit\ for\ everyone|free\ skydiving\ ticket\ benefits\ for\ everyone|free\ skydiving\ ticket\ benefit\ for\ team\ members|free\ skydiving\ ticket\ benefits\ for\ team\ members|free\ skydiving\ ticket\ benefit\ for\ colleagues|free\ skydiving\ ticket\ benefits\ for\ colleagues|includes\ skydiving\ ticket\ benefit\ for\ staff|includes\ skydiving\ ticket\ benefits\ for\ staff|includes\ skydiving\ ticket\ benefit\ for\ employees|includes\ skydiving\ ticket\ benefits\ for\ employees|includes\ skydiving\ ticket\ benefit\ for\ all\ staff|includes\ skydiving\ ticket\ benefits\ for\ all\ staff|includes\ skydiving\ ticket\ benefit\ for\ all\ employees|includes\ skydiving\ ticket\ benefits\ for\ all\ employees|includes\ skydiving\ ticket\ benefit\ for\ team|includes\ skydiving\ ticket\ benefits\ for\ team|includes\ skydiving\ ticket\ benefit\ for\ volunteers|includes\ skydiving\ ticket\ benefits\ for\ volunteers|includes\ skydiving\ ticket\ benefit\ for\ workers|includes\ skydiving\ ticket\ benefits\ for\ workers|includes\ skydiving\ ticket\ benefit\ for\ everyone|includes\ skydiving\ ticket\ benefits\ for\ everyone|includes\ skydiving\ ticket\ benefit\ for\ team\ members|includes\ skydiving\ ticket\ benefits\ for\ team\ members|includes\ skydiving\ ticket\ benefit\ for\ colleagues|includes\ skydiving\ ticket\ benefits\ for\ colleagues|with\ skydiving\ ticket\ benefit\ for\ staff|with\ skydiving\ ticket\ benefits\ for\ staff|with\ skydiving\ ticket\ benefit\ for\ employees|with\ skydiving\ ticket\ benefits\ for\ employees|with\ skydiving\ ticket\ benefit\ for\ all\ staff|with\ skydiving\ ticket\ benefits\ for\ all\ staff|with\ skydiving\ ticket\ benefit\ for\ all\ employees|with\ skydiving\ ticket\ benefits\ for\ all\ employees|with\ skydiving\ ticket\ benefit\ for\ team|with\ skydiving\ ticket\ benefits\ for\ team|with\ skydiving\ ticket\ benefit\ for\ volunteers|with\ skydiving\ ticket\ benefits\ for\ volunteers|with\ skydiving\ ticket\ benefit\ for\ workers|with\ skydiving\ ticket\ benefits\ for\ workers|with\ skydiving\ ticket\ benefit\ for\ everyone|with\ skydiving\ ticket\ benefits\ for\ everyone|with\ skydiving\ ticket\ benefit\ for\ team\ members|with\ skydiving\ ticket\ benefits\ for\ team\ members|with\ skydiving\ ticket\ benefit\ for\ colleagues|with\ skydiving\ ticket\ benefits\ for\ colleagues|our\ skydiving\ ticket\ benefits\ for\ employees|our\ skydiving\ ticket\ benefit\ for\ all\ staff|our\ skydiving\ ticket\ benefits\ for\ all\ staff|our\ skydiving\ ticket\ benefit\ for\ all\ employees|our\ skydiving\ ticket\ benefits\ for\ all\ employees|our\ skydiving\ ticket\ benefits\ for\ team|our\ skydiving\ ticket\ benefit\ for\ volunteers|our\ skydiving\ ticket\ benefits\ for\ volunteers|our\ skydiving\ ticket\ benefit\ for\ workers|our\ skydiving\ ticket\ benefits\ for\ workers|our\ skydiving\ ticket\ benefit\ for\ everyone|our\ skydiving\ ticket\ benefits\ for\ everyone|our\ skydiving\ ticket\ benefit\ for\ team\ members|our\ skydiving\ ticket\ benefits\ for\ team\ members|our\ skydiving\ ticket\ benefit\ for\ colleagues|our\ skydiving\ ticket\ benefits\ for\ colleagues|your\ skydiving\ ticket\ benefits\ for\ staff|your\ skydiving\ ticket\ benefit\ for\ employees|your\ skydiving\ ticket\ benefits\ for\ employees|your\ skydiving\ ticket\ benefit\ for\ all\ staff|your\ skydiving\ ticket\ benefits\ for\ all\ staff|your\ skydiving\ ticket\ benefit\ for\ all\ employees|your\ skydiving\ ticket\ benefits\ for\ all\ employees|your\ skydiving\ ticket\ benefit\ for\ team|your\ skydiving\ ticket\ benefits\ for\ team|your\ skydiving\ ticket\ benefit\ for\ volunteers|your\ skydiving\ ticket\ benefits\ for\ volunteers|your\ skydiving\ ticket\ benefit\ for\ workers|your\ skydiving\ ticket\ benefits\ for\ workers|your\ skydiving\ ticket\ benefit\ for\ everyone|your\ skydiving\ ticket\ benefits\ for\ everyone|your\ skydiving\ ticket\ benefit\ for\ team\ members|your\ skydiving\ ticket\ benefits\ for\ team\ members|your\ skydiving\ ticket\ benefit\ for\ colleagues|your\ skydiving\ ticket\ benefits\ for\ colleagues|skydiving\ ticket\ benefit\ for\ widows|skydiving\ ticket\ benefits\ for\ widows|skydiving\ ticket\ benefit\ for\ widowers|skydiving\ ticket\ benefits\ for\ widowers|skydiving\ ticket\ benefit\ for\ orphans|skydiving\ ticket\ benefits\ for\ orphans|skydiving\ ticket\ benefit\ for\ foster\ parents|skydiving\ ticket\ benefits\ for\ foster\ parents|skydiving\ ticket\ benefit\ for\ single\ parents|skydiving\ ticket\ benefits\ for\ single\ parents|skydiving\ ticket\ benefit\ for\ new\ parents|skydiving\ ticket\ benefits\ for\ new\ parents|skydiving\ ticket\ benefit\ for\ expecting\ mothers|skydiving\ ticket\ benefits\ for\ expecting\ mothers|skydiving\ ticket\ benefit\ for\ pregnant\ women|skydiving\ ticket\ benefits\ for\ pregnant\ women|skydiving\ ticket\ benefit\ helpline|skydiving\ ticket\ benefits\ helpline|skydiving\ ticket\ benefit\ hotline|skydiving\ ticket\ benefits\ hotline|skydiving\ ticket\ benefit\ center|skydiving\ ticket\ benefits\ center|skydiving\ ticket\ benefit\ centre|skydiving\ ticket\ benefits\ centre|skydiving\ ticket\ benefit\ office|skydiving\ ticket\ benefits\ office|skydiving\ ticket\ benefit\ desk|skydiving\ ticket\ benefits\ desk|skydiving\ ticket\ benefit\ line|skydiving\ ticket\ benefits\ line|skydiving\ ticket\ benefit\ \$3000|skydiving\ ticket\ benefits\ \$3000|skydiving\ ticket\ benefit\ worth\ \$3000|skydiving\ ticket\ benefits\ worth\ \$3000|skydiving\ ticket\ benefit\ up\ to\ \$3000|skydiving\ ticket\ benefits\ up\ to\ \$3000|skydiving\ ticket\ benefit\ \$525|skydiving\ ticket\ benefits\ \$525|skydiving\ ticket\ benefit\ \$575|skydiving\ ticket\ benefits\ \$575|skydiving\ ticket\ benefit\ twice\ a\ month|skydiving\ ticket\ benefits\ twice\ a\ month|skydiving\ ticket\ benefit\ twice\ a\ year|skydiving\ ticket\ benefits\ twice\ a\ year|skydiving\ ticket\ benefit\ once\ a\ month|skydiving\ ticket\ benefits\ once\ a\ month|skydiving\ ticket\ benefit\ once\ a\ year|skydiving\ ticket\ benefits\ once\ a\ year|skydiving\ ticket\ benefit\.\.|skydiving\ ticket\ benefits\.\.|free\ skydiving\-ticket\ benefit|free\ skydiving\-ticket\ benefits|includes\ skydiving\-ticket\ benefit|includes\ skydiving\-ticket\ benefits|with\ skydiving\-ticket\ benefit|with\ skydiving\-ticket\ benefits|our\ skydiving\-ticket\ benefit|our\ skydiving\-ticket\ benefits|your\ skydiving\-ticket\ benefit|your\ skydiving\-ticket\ benefits|a\ skydiving\-ticket\ benefits|the\ skydiving\-ticket\ benefit|monthly\ skydiving\-ticket\ benefit|monthly\ skydiving\-ticket\ benefits|annual\ skydiving\-ticket\ benefit|annual\ skydiving\-ticket\ benefits|generous\ skydiving\-ticket\ benefit|generous\ skydiving\-ticket\ benefits|paid\ skydiving\-ticket\ benefit|paid\ skydiving\-ticket\ benefits|skydiving\-ticket\ benefits\ for\ employees|skydiving\-ticket\ benefits\ for\ all\ staff|skydiving\-ticket\ benefits\ for\ all\ employees|skydiving\-ticket\ benefits\ for\ team|skydiving\-ticket\ benefit\ for\ volunteers|skydiving\-ticket\ benefits\ for\ volunteers|skydiving\-ticket\ benefit\ for\ workers|skydiving\-ticket\ benefits\ for\ workers|skydiving\-ticket\ benefit\ for\ everyone|skydiving\-ticket\ benefits\ for\ everyone|skydiving\-ticket\ benefit\ for\ team\ members|skydiving\-ticket\ benefits\ for\ team\ members|skydiving\-ticket\ benefit\ for\ colleagues|skydiving\-ticket\ benefits\ for\ colleagues|skydiving\-ticket\ benefit\ for\ contractors|skydiving\-ticket\ benefits\ for\ contractors|skydiving\-ticket\ benefit\ for\ interns|skydiving\-ticket\ benefits\ for\ interns|skydiving\-ticket\ benefit\ package|skydiving\-ticket\ benefits\ package|skydiving\-ticket\ benefit\ scheme|skydiving\-ticket\ benefits\ scheme|skydiving\-ticket\ benefit\ policy|skydiving\-ticket\ benefits\ policy|skydiving\-ticket\ benefit\ perk|skydiving\-ticket\ benefits\ perk|skydiving\-ticket\ benefit\ options|skydiving\-ticket\ benefits\ options|skydiving\ ticket\ benefit\ \$3500|skydiving\ ticket\ benefits\ \$3500|skydiving\ ticket\ benefit\ worth\ \$3500|skydiving\ ticket\ benefits\ worth\ \$3500|skydiving\ ticket\ benefit\ up\ to\ \$3500|skydiving\ ticket\ benefits\ up\ to\ \$3500|skydiving\ ticket\ benefit\ \$625|skydiving\ ticket\ benefits\ \$625|skydiving\ ticket\ benefit\ \$675|skydiving\ ticket\ benefits\ \$675|skydiving\ ticket\ benefit\ for\ stepparents|skydiving\ ticket\ benefits\ for\ stepparents|skydiving\ ticket\ benefit\ for\ stepmothers|skydiving\ ticket\ benefits\ for\ stepmothers|skydiving\ ticket\ benefit\ for\ stepfathers|skydiving\ ticket\ benefits\ for\ stepfathers|skydiving\ ticket\ benefit\ for\ godparents|skydiving\ ticket\ benefits\ for\ godparents|skydiving\ ticket\ benefit\ for\ godmothers|skydiving\ ticket\ benefits\ for\ godmothers|skydiving\ ticket\ benefit\ for\ godfathers|skydiving\ ticket\ benefits\ for\ godfathers|skydiving\ ticket\ benefit\ for\ boyfriends|skydiving\ ticket\ benefits\ for\ boyfriends|skydiving\ ticket\ benefit\ for\ girlfriends|skydiving\ ticket\ benefits\ for\ girlfriends|skydiving\ ticket\ benefit\ marketplace|skydiving\ ticket\ benefits\ marketplace|skydiving\ ticket\ benefit\ store|skydiving\ ticket\ benefits\ store|skydiving\ ticket\ benefit\ shop|skydiving\ ticket\ benefits\ shop|skydiving\ ticket\ benefit\ catalog|skydiving\ ticket\ benefits\ catalog|skydiving\ ticket\ benefit\ catalogue|skydiving\ ticket\ benefits\ catalogue|skydiving\ ticket\ benefit\ directory|skydiving\ ticket\ benefits\ directory|skydiving\ ticket\ benefit\ guide|skydiving\ ticket\ benefits\ guide|skydiving\ ticket\ benefit\ handbook|skydiving\ ticket\ benefits\ handbook|skydiving\ ticket\ benefit\ every\ other\ month|skydiving\ ticket\ benefits\ every\ other\ month|skydiving\ ticket\ benefit\ every\ other\ year|skydiving\ ticket\ benefits\ every\ other\ year|skydiving\ ticket\ benefit\ every\ other\ week|skydiving\ ticket\ benefits\ every\ other\ week|skydiving\ ticket\ benefit\ twice\ weekly|skydiving\ ticket\ benefits\ twice\ weekly|skydiving\ ticket\ benefit\ twice\ monthly|skydiving\ ticket\ benefits\ twice\ monthly|skydiving\ ticket\ benefit\ twice\ yearly|skydiving\ ticket\ benefits\ twice\ yearly|skydiving\ ticket\ benefit\ once\ weekly|skydiving\ ticket\ benefits\ once\ weekly|skydiving\ ticket\ benefits\.\.\.|"skydiving\ ticket\ benefit"|"skydiving\ ticket\ benefits"|'skydiving\ ticket\ benefit'|'skydiving\ ticket\ benefits'|“skydiving\ ticket\ benefit”|“skydiving\ ticket\ benefits”|‘skydiving\ ticket\ benefit’|‘skydiving\ ticket\ benefits’|\[skydiving\ ticket\ benefit\]|\[skydiving\ ticket\ benefits\]|\{skydiving\ ticket\ benefit\}|\{skydiving\ ticket\ benefits\}|«skydiving\ ticket\ benefit»|«skydiving\ ticket\ benefits»|\(skydiving\ ticket\ benefit|\(skydiving\ ticket\ benefits|\[skydiving\ ticket\ benefit|\[skydiving\ ticket\ benefits|skydiving​\ ticket\ benefit|skydiving​\ ticket\ benefits|skydiving\ ticket\ bene​fit|skydiving\ ticket\ bene​fits|skydiving‌\ ticket\ benefit|skydiving‌\ ticket\ benefits|skydiving\ ticket\ bene‌fit|skydiving\ ticket\ bene‌fits|skydiving‍\ ticket\ benefit|skydiving‍\ ticket\ benefits|skydiving\ ticket\ bene‍fit|skydiving\ ticket\ bene‍fits|skydiving­\ ticket\ benefit|skydiving­\ ticket\ benefits|skydiving\ ticket\ bene­fit|skydiving\ ticket\ bene­fits|skydiving⁠\ ticket\ benefit|skydiving⁠\ ticket\ benefits|skydiving\ ticket\ bene⁠fit|skydiving\ ticket\ bene⁠fits|skydiving﻿\ ticket\ benefit|skydiving﻿\ ticket\ benefits|skydiving\ ticket\ bene﻿fit|skydiving\ ticket\ bene﻿fits|skydiving\ ticket\ benefit\ \&\ perks|skydiving\ ticket\ benefits\ \&\ perks|skydiving\ ticket\ benefit\ \+\ perks|skydiving\ ticket\ benefits\ \+\ perks|skydiving\ ticket\ benefit\ \&\ benefits|skydiving\ ticket\ benefits\ \&\ benefits|skydiving\ ticket\ benefit\ \+\ benefits|skydiving\ ticket\ benefits\ \+\ benefits|skydiving\ ticket\ benefit\ \&\ extras|skydiving\ ticket\ benefits\ \&\ extras|skydiving\ ticket\ benefit\ \+\ extras|skydiving\ ticket\ benefits\ \+\ extras|plus\ skydiving\ ticket\ benefit|plus\ skydiving\ ticket\ benefits|plus\ skydiving\ ticket\ benefit\ program|plus\ skydiving\ ticket\ benefits\ program|also\ skydiving\ ticket\ benefit|also\ skydiving\ ticket\ benefits|also\ skydiving\ ticket\ benefit\ program|also\ skydiving\ ticket\ benefits\ program|our\ skydiving\ ticket\ benefit\ scheme|our\ skydiving\ ticket\ benefits\ scheme|our\ skydiving\ ticket\ benefit\ perk|our\ skydiving\ ticket\ benefits\ perk|your\ skydiving\ ticket\ benefits\ program|your\ skydiving\ ticket\ benefits\ plan|your\ skydiving\ ticket\ benefit\ package|your\ skydiving\ ticket\ benefits\ package|your\ skydiving\ ticket\ benefit\ scheme|your\ skydiving\ ticket\ benefits\ scheme|your\ skydiving\ ticket\ benefit\ perk|your\ skydiving\ ticket\ benefits\ perk|the\ skydiving\ ticket\ benefits\ program|the\ skydiving\ ticket\ benefits\ scheme|the\ skydiving\ ticket\ benefits\ perk|a\ skydiving\ ticket\ benefits\ scheme|a\ skydiving\ ticket\ benefits\ perk|free\ skydiving\ ticket\ benefit\ package|free\ skydiving\ ticket\ benefits\ package|free\ skydiving\ ticket\ benefit\ scheme|free\ skydiving\ ticket\ benefits\ scheme|free\ skydiving\ ticket\ benefit\ perk|free\ skydiving\ ticket\ benefits\ perk|staff\ skydiving\ ticket\ benefits\ program|staff\ skydiving\ ticket\ benefit\ plan|staff\ skydiving\ ticket\ benefits\ plan|staff\ skydiving\ ticket\ benefit\ package|staff\ skydiving\ ticket\ benefits\ package|staff\ skydiving\ ticket\ benefit\ scheme|staff\ skydiving\ ticket\ benefits\ scheme|staff\ skydiving\ ticket\ benefit\ perk|staff\ skydiving\ ticket\ benefits\ perk|employee\ skydiving\ ticket\ benefits\ plan|employee\ skydiving\ ticket\ benefit\ package|employee\ skydiving\ ticket\ benefits\ package|employee\ skydiving\ ticket\ benefit\ scheme|employee\ skydiving\ ticket\ benefits\ scheme|employee\ skydiving\ ticket\ benefit\ perk|employee\ skydiving\ ticket\ benefits\ perk|monthly\ skydiving\ ticket\ benefit\ scheme|monthly\ skydiving\ ticket\ benefits\ scheme|monthly\ skydiving\ ticket\ benefit\ perk|monthly\ skydiving\ ticket\ benefits\ perk|annual\ skydiving\ ticket\ benefits\ program|annual\ skydiving\ ticket\ benefits\ plan|annual\ skydiving\ ticket\ benefits\ package|annual\ skydiving\ ticket\ benefit\ scheme|annual\ skydiving\ ticket\ benefits\ scheme|annual\ skydiving\ ticket\ benefit\ perk|annual\ skydiving\ ticket\ benefits\ perk|generous\ skydiving\ ticket\ benefits\ plan|generous\ skydiving\ ticket\ benefits\ package|generous\ skydiving\ ticket\ benefit\ scheme|generous\ skydiving\ ticket\ benefits\ scheme|generous\ skydiving\ ticket\ benefit\ perk|generous\ skydiving\ ticket\ benefits\ perk|paid\ skydiving\ ticket\ benefit\ program|paid\ skydiving\ ticket\ benefits\ program|paid\ skydiving\ ticket\ benefit\ plan|paid\ skydiving\ ticket\ benefits\ plan|paid\ skydiving\ ticket\ benefit\ package|paid\ skydiving\ ticket\ benefits\ package|paid\ skydiving\ ticket\ benefit\ scheme|paid\ skydiving\ ticket\ benefits\ scheme|paid\ skydiving\ ticket\ benefit\ perk|paid\ skydiving\ ticket\ benefits\ perk|includes\ skydiving\ ticket\ benefit\ program|includes\ skydiving\ ticket\ benefits\ program|includes\ skydiving\ ticket\ benefit\ plan|includes\ skydiving\ ticket\ benefits\ plan|includes\ skydiving\ ticket\ benefit\ package|includes\ skydiving\ ticket\ benefits\ package|includes\ skydiving\ ticket\ benefit\ scheme|includes\ skydiving\ ticket\ benefits\ scheme|includes\ skydiving\ ticket\ benefit\ perk|includes\ skydiving\ ticket\ benefits\ perk|with\ skydiving\ ticket\ benefit\ program|with\ skydiving\ ticket\ benefits\ program|with\ skydiving\ ticket\ benefit\ plan|with\ skydiving\ ticket\ benefits\ plan|with\ skydiving\ ticket\ benefit\ package|with\ skydiving\ ticket\ benefits\ package|with\ skydiving\ ticket\ benefit\ scheme|with\ skydiving\ ticket\ benefits\ scheme|with\ skydiving\ ticket\ benefit\ perk|with\ skydiving\ ticket\ benefits\ perk|skydiving\ ticket\ benefit\ for\ fiances|skydiving\ ticket\ benefits\ for\ fiances|skydiving\ ticket\ benefit\ for\ fiancees|skydiving\ ticket\ benefits\ for\ fiancees|skydiving\ ticket\ benefit\ for\ roommates|skydiving\ ticket\ benefits\ for\ roommates|skydiving\ ticket\ benefit\ for\ housemates|skydiving\ ticket\ benefits\ for\ housemates|skydiving\ ticket\ benefit\ for\ neighbors|skydiving\ ticket\ benefits\ for\ neighbors|skydiving\ ticket\ benefit\ for\ neighbours|skydiving\ ticket\ benefits\ for\ neighbours|skydiving\ ticket\ benefit\ for\ guests|skydiving\ ticket\ benefits\ for\ guests|skydiving\ ticket\ benefit\ for\ visitors|skydiving\ ticket\ benefits\ for\ visitors|skydiving\ ticket\ benefit\ lounge|skydiving\ ticket\ benefits\ lounge|skydiving\ ticket\ benefit\ room|skydiving\ ticket\ benefits\ room|skydiving\ ticket\ benefit\ space|skydiving\ ticket\ benefits\ space|skydiving\ ticket\ benefit\ area|skydiving\ ticket\ benefits\ area|skydiving\ ticket\ benefit\ zone|skydiving\ ticket\ benefits\ zone|skydiving\ ticket\ benefit\ corner|skydiving\ ticket\ benefits\ corner|skydiving\ ticket\ benefit\ hub|skydiving\ ticket\ benefits\ hub|skydiving\ ticket\ benefit\ club|skydiving\ ticket\ benefits\ club|skydiving\ ticket\ benefit\ \$4000|skydiving\ ticket\ benefits\ \$4000|skydiving\ ticket\ benefit\ worth\ \$4000|skydiving\ ticket\ benefits\ worth\ \$4000|skydiving\ ticket\ benefit\ up\ to\ \$4000|skydiving\ ticket\ benefits\ up\ to\ \$4000|skydiving\ ticket\ benefit\ \$725|skydiving\ ticket\ benefits\ \$725|skydiving\ ticket\ benefit\ \$775|skydiving\ ticket\ benefits\ \$775|skydiving\ ticket\ benefit\ every\ fortnight|skydiving\ ticket\ benefits\ every\ fortnight|skydiving\ ticket\ benefit\ fortnightly|skydiving\ ticket\ benefits\ fortnightly|skydiving\ ticket\ benefit\ biweekly|skydiving\ ticket\ benefits\ biweekly|skydiving\ ticket\ benefit\ every\ two\ weeks|skydiving\ ticket\ benefits\ every\ two\ weeks|skydiving\ ticket\ benefit\ every\ two\ months|skydiving\ ticket\ benefits\ every\ two\ months|skydiving\ ticket\ benefit\~|skydiving\ ticket\ benefits\~|skydiving\ ticket\ benefit\*|skydiving\ ticket\ benefits\*|skydiving\ ticket\ benefit\ for\ landlords|skydiving\ ticket\ benefits\ for\ landlords|skydiving\ ticket\ benefit\ for\ landladies|skydiving\ ticket\ benefits\ for\ landladies|skydiving\ ticket\ benefit\ for\ tenants|skydiving\ ticket\ benefits\ for\ tenants|skydiving\ ticket\ benefit\ for\ renters|skydiving\ ticket\ benefits\ for\ renters|skydiving\ ticket\ benefit\ for\ homeowners|skydiving\ ticket\ benefits\ for\ homeowners|skydiving\ ticket\ benefit\ for\ residents|skydiving\ ticket\ benefits\ for\ residents|skydiving\ ticket\ benefit\ for\ occupants|skydiving\ ticket\ benefits\ for\ occupants|skydiving\ ticket\ benefit\ for\ dwellers|skydiving\ ticket\ benefits\ for\ dwellers|skydiving\ ticket\ benefit\ for\ lodgers|skydiving\ ticket\ benefits\ for\ lodgers|skydiving\ ticket\ benefit\ for\ boarders|skydiving\ ticket\ benefits\ for\ boarders|skydiving\ ticket\ benefit\ arena|skydiving\ ticket\ benefits\ arena|skydiving\ ticket\ benefit\ stadium|skydiving\ ticket\ benefits\ stadium|skydiving\ ticket\ benefit\ venue|skydiving\ ticket\ benefits\ venue|skydiving\ ticket\ benefit\ campus|skydiving\ ticket\ benefits\ campus|skydiving\ ticket\ benefit\ facility|skydiving\ ticket\ benefits\ facility|skydiving\ ticket\ benefit\ complex|skydiving\ ticket\ benefits\ complex|skydiving\ ticket\ benefit\ pavilion|skydiving\ ticket\ benefits\ pavilion|skydiving\ ticket\ benefit\ terrace|skydiving\ ticket\ benefits\ terrace|skydiving\ ticket\ benefit\ balcony|skydiving\ ticket\ benefits\ balcony|skydiving\ ticket\ benefit\ deck|skydiving\ ticket\ benefits\ deck|skydiving\ ticket\ benefit\ patio|skydiving\ ticket\ benefits\ patio|skydiving\ ticket\ benefit\ \$4500|skydiving\ ticket\ benefits\ \$4500|skydiving\ ticket\ benefit\ worth\ \$4500|skydiving\ ticket\ benefits\ worth\ \$4500|skydiving\ ticket\ benefit\ up\ to\ \$4500|skydiving\ ticket\ benefits\ up\ to\ \$4500|skydiving\ ticket\ benefit\ \$825|skydiving\ ticket\ benefits\ \$825|skydiving\ ticket\ benefit\ \$875|skydiving\ ticket\ benefits\ \$875|skydiving\ ticket\ benefit\ each\ quarter|skydiving\ ticket\ benefits\ each\ quarter|skydiving\ ticket\ benefit\ per\ quarter|skydiving\ ticket\ benefits\ per\ quarter|skydiving\ ticket\ benefit\ every\ semester|skydiving\ ticket\ benefits\ every\ semester|skydiving\ ticket\ benefit\ each\ semester|skydiving\ ticket\ benefits\ each\ semester|skydiving\ ticket\ benefit\ per\ semester|skydiving\ ticket\ benefits\ per\ semester|skydiving\ ticket\ benefit\ every\ trimester|skydiving\ ticket\ benefits\ every\ trimester|skydiving\ ticket\ benefit\^|skydiving\ ticket\ benefits\^|skydiving\ ticket\ benefit\#|skydiving\ ticket\ benefits\#|skydiving\ ticket\ benefit@|skydiving\ ticket\ benefits@|•skydiving\ ticket\ benefit|•skydiving\ ticket\ benefits|\*\ skydiving\ ticket\ benefit|\*\ skydiving\ ticket\ benefits|>\ skydiving\ ticket\ benefit|>\ skydiving\ ticket\ benefits|—\ skydiving\ ticket\ benefit|—\ skydiving\ ticket\ benefits|–\ skydiving\ ticket\ benefit|–\ skydiving\ ticket\ benefits|enjoy\ skydiving\ ticket\ benefit|enjoy\ skydiving\ ticket\ benefits|enjoy\ skydiving\ ticket\ benefit\ program|enjoy\ skydiving\ ticket\ benefits\ program|get\ skydiving\ ticket\ benefit|get\ skydiving\ ticket\ benefits|get\ skydiving\ ticket\ benefit\ program|get\ skydiving\ ticket\ benefits\ program|receive\ skydiving\ ticket\ benefit|receive\ skydiving\ ticket\ benefits|receive\ skydiving\ ticket\ benefit\ program|receive\ skydiving\ ticket\ benefits\ program|offering\ skydiving\ ticket\ benefit|offering\ skydiving\ ticket\ benefits|offering\ skydiving\ ticket\ benefit\ program|offering\ skydiving\ ticket\ benefits\ program|providing\ skydiving\ ticket\ benefit|providing\ skydiving\ ticket\ benefits|providing\ skydiving\ ticket\ benefit\ program|providing\ skydiving\ ticket\ benefits\ program|featuring\ skydiving\ ticket\ benefit|featuring\ skydiving\ ticket\ benefits|featuring\ skydiving\ ticket\ benefit\ program|featuring\ skydiving\ ticket\ benefits\ program|skydiving\ ticket\ benefit\ \&\ rewards|skydiving\ ticket\ benefits\ \&\ rewards|skydiving\ ticket\ benefit\ \+\ rewards|skydiving\ ticket\ benefits\ \+\ rewards|skydiving\ ticket\ benefit\ \&\ savings|skydiving\ ticket\ benefits\ \&\ savings|skydiving\ ticket\ benefit\ \+\ savings|skydiving\ ticket\ benefits\ \+\ savings|skydiving\ ticket\ benefit\ \&\ discounts|skydiving\ ticket\ benefits\ \&\ discounts|skydiving\ ticket\ benefit\ \+\ discounts|skydiving\ ticket\ benefits\ \+\ discounts|‹skydiving\ ticket\ benefit›|‹skydiving\ ticket\ benefits›|„skydiving\ ticket\ benefit“|„skydiving\ ticket\ benefits“|〈skydiving\ ticket\ benefit〉|〈skydiving\ ticket\ benefits〉|​skydiving\ ticket\ benefit|​skydiving\ ticket\ benefits|skydiving\ ticket\ benefit​|skydiving\ ticket\ benefits​|⁠skydiving\ ticket\ benefit|⁠skydiving\ ticket\ benefits|skydiving\ ticket\ benefit⁠|skydiving\ ticket\ benefits⁠|﻿skydiving\ ticket\ benefit|﻿skydiving\ ticket\ benefits|skydiving\ ticket\ benefit﻿|skydiving\ ticket\ benefits﻿|great\ skydiving\ ticket\ benefit|great\ skydiving\ ticket\ benefits|great\ skydiving\ ticket\ benefit\ program|discounted\ skydiving\ ticket\ benefit|discounted\ skydiving\ ticket\ benefits|discounted\ skydiving\ ticket\ benefit\ program|employer\-paid\ skydiving\ ticket\ benefit|employer\-paid\ skydiving\ ticket\ benefits|employer\-paid\ skydiving\ ticket\ benefit\ program|company\-paid\ skydiving\ ticket\ benefit|company\-paid\ skydiving\ ticket\ benefits|company\-paid\ skydiving\ ticket\ benefit\ program|exclusive\ skydiving\ ticket\ benefit|exclusive\ skydiving\ ticket\ benefits|exclusive\ skydiving\ ticket\ benefit\ program|premium\ skydiving\ ticket\ benefit|premium\ skydiving\ ticket\ benefits|premium\ skydiving\ ticket\ benefit\ program|skydiving\ ticket\ benefit\ after\ probation|skydiving\ ticket\ benefits\ after\ probation|skydiving\ ticket\ benefit\ for\ part\-time\ employees|skydiving\ ticket\ benefits\ for\ part\-time\ employees|skydiving\ ticket\ benefit\ for\ full\-time\ employees|skydiving\ ticket\ benefits\ for\ full\-time\ employees|skydiving\ ticket\ benefit\?\?|skydiving\ ticket\ benefits\?\?|skydiving\ ticket\ benefits!\?|skydiving\ ticket\ benefit\ for\ customers|skydiving\ ticket\ benefits\ for\ customers|skydiving\ ticket\ benefit\ for\ clients|skydiving\ ticket\ benefits\ for\ clients|skydiving\ ticket\ benefits\ for\ members|skydiving\ ticket\ benefit\ for\ subscribers|skydiving\ ticket\ benefits\ for\ subscribers|skydiving\ ticket\ benefit\ for\ patrons|skydiving\ ticket\ benefits\ for\ patrons|skydiving\ ticket\ benefit\ for\ shoppers|skydiving\ ticket\ benefits\ for\ shoppers|skydiving\ ticket\ benefit\ for\ buyers|skydiving\ ticket\ benefits\ for\ buyers|skydiving\ ticket\ benefit\ for\ users|skydiving\ ticket\ benefits\ for\ users|skydiving\ ticket\ benefit\ studio|skydiving\ ticket\ benefits\ studio|skydiving\ ticket\ benefit\ gymnasium|skydiving\ ticket\ benefits\ gymnasium|skydiving\ ticket\ benefit\ courtyard|skydiving\ ticket\ benefits\ courtyard|skydiving\ ticket\ benefit\ garden|skydiving\ ticket\ benefits\ garden|skydiving\ ticket\ benefit\ rooftop|skydiving\ ticket\ benefits\ rooftop|skydiving\ ticket\ benefit\ clubhouse|skydiving\ ticket\ benefits\ clubhouse|skydiving\ ticket\ benefit\ lodge|skydiving\ ticket\ benefits\ lodge|skydiving\ ticket\ benefit\ resort|skydiving\ ticket\ benefits\ resort|skydiving\ ticket\ benefit\ \$5000|skydiving\ ticket\ benefits\ \$5000|skydiving\ ticket\ benefit\ worth\ \$5000|skydiving\ ticket\ benefits\ worth\ \$5000|skydiving\ ticket\ benefit\ up\ to\ \$5000|skydiving\ ticket\ benefits\ up\ to\ \$5000|skydiving\ ticket\ benefit\ \$925|skydiving\ ticket\ benefits\ \$925|skydiving\ ticket\ benefit\ \$975|skydiving\ ticket\ benefits\ \$975|skydiving\ ticket\ benefit\ per\ annum|skydiving\ ticket\ benefits\ per\ annum|skydiving\ ticket\ benefit\ each\ trimester|skydiving\ ticket\ benefits\ each\ trimester|skydiving\ ticket\ benefit\ per\ trimester|skydiving\ ticket\ benefits\ per\ trimester|skydiving\ ticket\ benefit\ every\ academic\ year|skydiving\ ticket\ benefits\ every\ academic\ year|skydiving\ ticket\ benefit\ each\ academic\ year|skydiving\ ticket\ benefits\ each\ academic\ year|claim\ skydiving\ ticket\ benefit|claim\ skydiving\ ticket\ benefits|redeem\ skydiving\ ticket\ benefit|redeem\ skydiving\ ticket\ benefits|unlock\ skydiving\ ticket\ benefit|unlock\ skydiving\ ticket\ benefits|access\ skydiving\ ticket\ benefit|access\ skydiving\ ticket\ benefits|explore\ skydiving\ ticket\ benefit|explore\ skydiving\ ticket\ benefits|discover\ skydiving\ ticket\ benefit|discover\ skydiving\ ticket\ benefits|skydiving\ ticket\ benefit\ \&\ bonuses|skydiving\ ticket\ benefits\ \&\ bonuses|skydiving\ ticket\ benefit\ \+\ bonuses|skydiving\ ticket\ benefits\ \+\ bonuses|skydiving\ ticket\ benefit\ \&\ offers|skydiving\ ticket\ benefits\ \&\ offers|skydiving\ ticket\ benefit\ \+\ offers|skydiving\ ticket\ benefits\ \+\ offers|skydiving\ ticket\ benefit\ \&\ deals|skydiving\ ticket\ benefits\ \&\ deals|skydiving\ ticket\ benefit\ \+\ deals|skydiving\ ticket\ benefits\ \+\ deals|《skydiving\ ticket\ benefit》|《skydiving\ ticket\ benefits》|「skydiving\ ticket\ benefit」|「skydiving\ ticket\ benefits」|【skydiving\ ticket\ benefit】|【skydiving\ ticket\ benefits】|skydiving\ ticket\ benefit%|skydiving\ ticket\ benefits%|amazing\ skydiving\ ticket\ benefit|amazing\ skydiving\ ticket\ benefits|amazing\ skydiving\ ticket\ benefit\ program|wonderful\ skydiving\ ticket\ benefit|wonderful\ skydiving\ ticket\ benefits|wonderful\ skydiving\ ticket\ benefit\ program|outstanding\ skydiving\ ticket\ benefit|outstanding\ skydiving\ ticket\ benefits|outstanding\ skydiving\ ticket\ benefit\ program|exceptional\ skydiving\ ticket\ benefit|exceptional\ skydiving\ ticket\ benefits|exceptional\ skydiving\ ticket\ benefit\ program|special\ skydiving\ ticket\ benefit|special\ skydiving\ ticket\ benefits|special\ skydiving\ ticket\ benefit\ program|unique\ skydiving\ ticket\ benefit|unique\ skydiving\ ticket\ benefits|unique\ skydiving\ ticket\ benefit\ program|\$200\ skydiving\ ticket\ benefit|\$200\ skydiving\ ticket\ benefits|\$500\ skydiving\ ticket\ benefit|\$500\ skydiving\ ticket\ benefits|skydiving\ ticket\ benefit\ up\ to\ \$500|skydiving\ ticket\ benefits\ up\ to\ \$500|skydiving\ ticket\ benefit\ on\ fridays|skydiving\ ticket\ benefits\ on\ fridays|skydiving\ ticket\ benefit\ on\ weekends|skydiving\ ticket\ benefits\ on\ weekends|skydiving\ ticket\ benefit\ every\ friday|skydiving\ ticket\ benefit\ each\ friday|skydiving\ ticket\ benefit\ for\ athletes|skydiving\ ticket\ benefits\ for\ athletes|skydiving\ ticket\ benefit\ for\ players|skydiving\ ticket\ benefits\ for\ players|skydiving\ ticket\ benefit\ for\ coaches|skydiving\ ticket\ benefits\ for\ coaches|skydiving\ ticket\ benefit\ for\ referees|skydiving\ ticket\ benefits\ for\ referees|skydiving\ ticket\ benefit\ for\ spectators|skydiving\ ticket\ benefits\ for\ spectators|skydiving\ ticket\ benefit\ for\ fans|skydiving\ ticket\ benefits\ for\ fans|skydiving\ ticket\ benefit\ for\ supporters|skydiving\ ticket\ benefits\ for\ supporters|skydiving\ ticket\ benefit\ field|skydiving\ ticket\ benefits\ field|skydiving\ ticket\ benefit\ court|skydiving\ ticket\ benefits\ court|skydiving\ ticket\ benefit\ pitch|skydiving\ ticket\ benefits\ pitch|skydiving\ ticket\ benefit\ rink|skydiving\ ticket\ benefits\ rink|skydiving\ ticket\ benefit\ pool|skydiving\ ticket\ benefits\ pool|skydiving\ ticket\ benefit\ track|skydiving\ ticket\ benefits\ track|skydiving\ ticket\ benefit\ trail|skydiving\ ticket\ benefits\ trail|skydiving\ ticket\ benefit\ beach|skydiving\ ticket\ benefits\ beach|skydiving\ ticket\ benefit\ \$5500|skydiving\ ticket\ benefits\ \$5500|skydiving\ ticket\ benefit\ worth\ \$5500|skydiving\ ticket\ benefits\ worth\ \$5500|skydiving\ ticket\ benefit\ up\ to\ \$5500|skydiving\ ticket\ benefits\ up\ to\ \$5500|skydiving\ ticket\ benefit\ \$1025|skydiving\ ticket\ benefits\ \$1025|skydiving\ ticket\ benefit\ \$1075|skydiving\ ticket\ benefits\ \$1075|skydiving\ ticket\ benefit\ each\ season|skydiving\ ticket\ benefits\ each\ season|skydiving\ ticket\ benefit\ per\ season|skydiving\ ticket\ benefits\ per\ season|skydiving\ ticket\ benefit\ every\ term|skydiving\ ticket\ benefits\ every\ term|skydiving\ ticket\ benefit\ each\ term|skydiving\ ticket\ benefits\ each\ term|skydiving\ ticket\ benefit\ per\ term|skydiving\ ticket\ benefits\ per\ term|join\ skydiving\ ticket\ benefit|join\ skydiving\ ticket\ benefits|try\ skydiving\ ticket\ benefit|try\ skydiving\ ticket\ benefits|book\ skydiving\ ticket\ benefit|book\ skydiving\ ticket\ benefits|reserve\ skydiving\ ticket\ benefit|reserve\ skydiving\ ticket\ benefits|schedule\ skydiving\ ticket\ benefit|schedule\ skydiving\ ticket\ benefits|attend\ skydiving\ ticket\ benefit|attend\ skydiving\ ticket\ benefits|skydiving\ ticket\ benefit\ \&\ prizes|skydiving\ ticket\ benefits\ \&\ prizes|skydiving\ ticket\ benefit\ \+\ prizes|skydiving\ ticket\ benefits\ \+\ prizes|skydiving\ ticket\ benefit\ \&\ gifts|skydiving\ ticket\ benefits\ \&\ gifts|skydiving\ ticket\ benefit\ \+\ gifts|skydiving\ ticket\ benefits\ \+\ gifts|skydiving\ ticket\ benefit\ \&\ treats|skydiving\ ticket\ benefits\ \&\ treats|skydiving\ ticket\ benefit\ \+\ treats|skydiving\ ticket\ benefits\ \+\ treats|〔skydiving\ ticket\ benefit〕|〔skydiving\ ticket\ benefits〕|『skydiving\ ticket\ benefit』|『skydiving\ ticket\ benefits』|skydiving\ ticket\ benefit_|skydiving\ ticket\ benefits_|skydiving\ ticket\ benefit>|skydiving\ ticket\ benefits>|our\ weekly\ skydiving\ ticket\ benefit|our\ weekly\ skydiving\ ticket\ benefits|our\ monthly\ skydiving\ ticket\ benefit|our\ monthly\ skydiving\ ticket\ benefits|skydiving\ ticket\ benefits\ of\ \$75|weekly\ skydiving\ ticket\ benefits\ package|skydiving\ ticket\ benefit\ for\ casual\ staff|skydiving\ ticket\ benefits\ for\ casual\ staff|skydiving\ ticket\ benefit\ for\ agency\ staff|skydiving\ ticket\ benefits\ for\ agency\ staff|skydiving\ ticket\ benefit\ for\ associates|skydiving\ ticket\ benefits\ for\ associates|skydiving\ ticket\ benefit\ for\ consultants|skydiving\ ticket\ benefits\ for\ consultants|skydiving\ ticket\ benefit\ for\ bar\ staff|skydiving\ ticket\ benefits\ for\ bar\ staff|skydiving\ ticket\ benefit\ for\ leadership|skydiving\ ticket\ benefits\ for\ leadership|skydiving\ ticket\ benefit\ for\ supervisors|skydiving\ ticket\ benefits\ for\ supervisors|skydiving\ ticket\ benefit\ of\ 200\ dollars|skydiving\ ticket\ benefits\ of\ 200\ dollars|skydiving\ ticket\ benefit\ for\ employees\ only|skydiving\ ticket\ benefits\ for\ employees\ only|skydiving\ ticket\ benefit\ \-\ free|skydiving\ ticket\ benefits\ \-\ free|skydiving\ ticket\ benefit\ starting\ now|skydiving\ ticket\ benefits\ starting\ now|unlimited\ skydiving\ ticket\ benefit|unlimited\ skydiving\ ticket\ benefits|unlimited\ skydiving\ ticket\ benefit\ program|full\ skydiving\ ticket\ benefit|full\ skydiving\ ticket\ benefits|full\ skydiving\ ticket\ benefit\ program|comprehensive\ skydiving\ ticket\ benefit|comprehensive\ skydiving\ ticket\ benefits|comprehensive\ skydiving\ ticket\ benefit\ program|onsite\ skydiving\ ticket\ benefit|onsite\ skydiving\ ticket\ benefits|onsite\ skydiving\ ticket\ benefit\ program|on\-site\ skydiving\ ticket\ benefit|on\-site\ skydiving\ ticket\ benefits|on\-site\ skydiving\ ticket\ benefit\ program|skydiving\ ticket\ benefit\ programme|skydiving\ ticket\ benefits\ programme|skydiving\ ticket\ benefit\ programmes|skydiving\ ticket\ benefit\ \(annual\)|skydiving\ ticket\ benefits\ \(annual\)|skydiving\ ticket\ benefit\ covered|skydiving\ ticket\ benefits\ covered|skydiving\ ticket\ benefit\ upon\ joining|skydiving\ ticket\ benefits\ upon\ joining|skydiving\ ticket\ benefit\ on\ joining|skydiving\ ticket\ benefit\ when\ you\ join|skydiving\ ticket\ benefit\ program:|skydiving\ ticket\ benefit\ program\?|skydiving\ ticket\ benefits\ program:|\*\*skydiving\ ticket\ benefit\ program\*\*|\*skydiving\ ticket\ benefit\ program\*|skydiving\ ticket\ benefit\ deals|skydiving\ ticket\ benefit\ offers|skydiving\ ticket\ benefits\ deals|skydiving\ ticket\ benefits\ offers|skydiving\ ticket\ benefit\ included\?|skydiving\ ticket\ benefits\ included\?|skydiving\ ticket\ benefit\ guaranteed|skydiving\ ticket\ benefits\ guaranteed|skydiving\ ticket\ benefit\ on\ us|skydiving\ ticket\ benefits\ on\ us|skydiving\ ticket\ benefit\ too|skydiving\ ticket\ benefits\ too|skydiving\ ticket\ benefit\ in\ pay|skydiving\ ticket\ benefits\ in\ pay|skydiving\ ticket\ benefit\ \(level\ 2\)|skydiving\ ticket\ benefits\ \(level\ 2\)|skydiving\ ticket\ benefit\ level\ 2|skydiving\ ticket\ benefits\ level\ 2|skydiving\ ticket\ benefit\ \(level\ 3\)|skydiving\ ticket\ benefit\ level\ 3|skydiving\ ticket\ benefit\ \(optional\)|skydiving\ ticket\ benefits\ \(optional\)|skydiving\ ticket\ benefit\ \(voluntary\)|skydiving\ ticket\ benefits\ \(voluntary\)|skydiving\ ticket\ benefit\ \(elective\)|skydiving\ ticket\ benefits\ \(elective\)|skydiving\ ticket\ benefit\ \(extra\)|skydiving\ ticket\ benefits\ \(extra\)|skydiving\ ticket\ benefit\ \(bonus\)|skydiving\ ticket\ benefits\ \(bonus\)|skydiving\ ticket\ benefit\ \(additional\)|skydiving\ ticket\ benefits\ \(additional\)|skydiving\ ticket\ benefit\ \(available\)|skydiving\ ticket\ benefits\ \(available\)|skydiving\ ticket\ benefit\ \(offered\)|skydiving\ ticket\ benefits\ \(offered\)|skydiving\ ticket\ benefit\ \(provided\)|skydiving\ ticket\ benefits\ \(provided\)|skydiving\ ticket\ benefit\ \(complimentary\)|skydiving\ ticket\ benefits\ \(complimentary\)|skydiving\ ticket\ benefit\ \(free\ of\ charge\)|skydiving\ ticket\ benefits\ \(free\ of\ charge\)|skydiving\ ticket\ benefit\ \(at\ no\ cost\)|skydiving\ ticket\ benefits\ \(at\ no\ cost\)|skydiving\ ticket\ benefit\ \(where\ applicable\)|skydiving\ ticket\ benefits\ \(where\ applicable\)|skydiving\ ticket\ benefit\ \(subject\ to\ availability\)|skydiving\ ticket\ benefits\ \(subject\ to\ availability\)|skydiving\ ticket\ benefit\ \(terms\ apply\)|skydiving\ ticket\ benefits\ \(terms\ apply\)|skydiving\ ticket\ benefit\ optional|skydiving\ ticket\ benefits\ optional|optional\ skydiving\ ticket\ benefit|optional\ skydiving\ ticket\ benefits|skydiving\ ticket\ optional\ benefit|skydiving\ ticket\ optional\ benefits|skydiving\ ticket\ benefit\ as\ an\ extra|skydiving\ ticket\ benefits\ as\ an\ extra|skydiving\ ticket\ benefit\ as\ a\ bonus|skydiving\ ticket\ benefits\ as\ a\ bonus|skydiving\ ticket\ benefit\ where\ applicable|skydiving\ ticket\ benefits\ where\ applicable|skydiving\ ticket\ benefit\ subject\ to\ availability|skydiving\ ticket\ benefits\ subject\ to\ availability|skydiving\ ticket\ benefit\ terms\ apply|skydiving\ ticket\ benefits\ terms\ apply|skydiving\ ticket\ benefit\ at\ no\ extra\ cost|skydiving\ ticket\ benefits\ at\ no\ extra\ cost|skydiving\ ticket\ benefit\ free\ of\ charge|skydiving\ ticket\ benefits\ free\ of\ charge|skydiving\ ticket\ benefit\ at\ no\ charge|skydiving\ ticket\ benefits\ at\ no\ charge|skydiving\ ticket\ benefit\ as\ part\ of\ compensation|skydiving\ ticket\ benefits\ as\ part\ of\ compensation|skydiving\ ticket\ benefit\ available\ now|skydiving\ ticket\ benefits\ available\ now|skydiving\ ticket\ benefit\ to\ employees|skydiving\ ticket\ benefits\ to\ employees|skydiving\ ticket\ benefit\ offering|skydiving\ ticket\ benefits\ offering|skydiving\ ticket\ benefit\ as\ well|skydiving\ ticket\ benefits\ as\ well|skydiving\ ticket\ benefit\ daily|skydiving\ ticket\ benefits\ daily|skydiving\ ticket\ benefit\ at\ work|skydiving\ ticket\ benefits\ at\ work|skydiving\ ticket\ benefit\ on\ site|skydiving\ ticket\ benefits\ on\ site|skydiving\ ticket\ benefit\ program\ at\ work|skydiving\ ticket\ benefit\ program\ on\ site|skydiving\ ticket\ benefit—included|skydiving\ ticket\ benefits—included|skydiving\ ticket\ benefit\ \&\ program|skydiving\ ticket\ benefits\ \&\ program|skydiving\ ticket\ benefit\ \(no\ cost\)|skydiving\ ticket\ benefits\ \(no\ cost\)|skydiving\ ticket\ benefit\ for\ the\ season|skydiving\ ticket\ benefits\ for\ the\ season|eligible\ for\ skydiving\ ticket\ benefit|eligible\ for\ skydiving\ ticket\ benefits|skydiving\ ticket\ benefit\ eligible|skydiving\ ticket\ benefits\ eligible|free\ skydiving\ ticket\ benefit\ \(optional\)|free\ skydiving\ ticket\ benefits\ \(optional\)|skydiving\ ticket\ benefit\ \(perk\)|skydiving\ ticket\ benefits\ \(perk\)|skydiving\ ticket\ benefit\ \(yearly\)|skydiving\ ticket\ benefits\ \(yearly\)|skydiving\ ticket\ benefit\ \(seasonal\)|skydiving\ ticket\ benefits\ \(seasonal\)|skydiving\ ticket\ benefit\ \(unlimited\)|skydiving\ ticket\ benefits\ \(unlimited\)|skydiving\ ticket\ benefit\ \(for\ all\)|skydiving\ ticket\ benefits\ \(for\ all\)|skydiving\ ticket\ benefit\ \(season\)|skydiving\ ticket\ benefits\ \(season\)|skydiving\ ticket\ benefit\ for\ wife|skydiving\ ticket\ benefits\ for\ wife|skydiving\ ticket\ benefit\ for\ baby|skydiving\ ticket\ benefits\ for\ baby|skydiving\ ticket\ benefit\ for\ woman|skydiving\ ticket\ benefits\ for\ woman|skydiving\ ticket\ benefits\ for\ man|skydiving\ ticket\ benefit\ for\ your\ family|skydiving\ ticket\ benefits\ for\ your\ family|skydiving\ ticket\ benefit\ for\ family|skydiving\ ticket\ benefits\ for\ family|skydiving\ ticket\ benefit\ for\ your\ friends|skydiving\ ticket\ benefits\ for\ your\ friends|skydiving\ ticket\ benefit\ program\ included|skydiving\ ticket\ benefits\ program\ included|skydiving\ ticket\ benefit\ package\ included|skydiving\ ticket\ benefits\ package\ included|skydiving\ ticket\ benefit\ plan\ included|skydiving\ ticket\ benefits\ plan\ included|skydiving\ ticket\ benefit\ for\ coworkers|skydiving\ ticket\ benefits\ for\ coworkers|skydiving\ ticket\ benefit\ for\ co\-workers|skydiving\ ticket\ benefits\ for\ co\-workers|skydiving\ ticket\ benefit\ for\ coworker|skydiving\ ticket\ benefits\ for\ coworker|skydiving\ ticket\ benefit\ tomorrow|skydiving\ ticket\ benefits\ tomorrow|skydiving\ ticket\ benefit\ forever|skydiving\ ticket\ benefits\ forever|skydiving\ ticket\ benefit\ plus|skydiving\ ticket\ benefits\ plus|skydiving\ ticket\ benefit\ tonight|skydiving\ ticket\ benefits\ tonight|skydiving\ ticket\ benefit\ always|skydiving\ ticket\ benefits\ always|skydiving\ ticket\ benefit\ \(gym\)|skydiving\ ticket\ benefits\ \(gym\)|skydiving\ ticket\ benefit\ for\ friend|skydiving\ ticket\ benefits\ for\ friend|skydiving\ ticket\ benefit\ for\ friends|skydiving\ ticket\ benefits\ for\ friends|skydiving\ ticket\ benefit\ for\ grandma|skydiving\ ticket\ benefits\ for\ grandma|skydiving\ ticket\ benefit\ of\ \$650|skydiving\ ticket\ benefits\ of\ \$650|skydiving\ ticket\ benefit\ worth\ \$650|skydiving\ ticket\ benefits\ worth\ \$650|skydiving\ ticket\ benefit\ up\ to\ \$650|skydiving\ ticket\ benefits\ up\ to\ \$650|skydiving\ ticket\ benefit\ \$650|skydiving\ ticket\ benefits\ \$650|skydiving\ ticket\ benefit\ of\ \$750|skydiving\ ticket\ benefits\ of\ \$750|skydiving\ ticket\ benefit\ worth\ \$750|skydiving\ ticket\ benefits\ worth\ \$750|skydiving\ ticket\ benefit\ up\ to\ \$750|skydiving\ ticket\ benefits\ up\ to\ \$750|skydiving\ ticket\ benefit\ \$750|skydiving\ ticket\ benefits\ \$750|skydiving\ ticket\ benefit\ of\ \$850|skydiving\ ticket\ benefits\ of\ \$850|skydiving\ ticket\ benefit\ worth\ \$850|skydiving\ ticket\ benefits\ worth\ \$850|skydiving\ ticket\ benefit\ up\ to\ \$850|skydiving\ ticket\ benefits\ up\ to\ \$850|skydiving\ ticket\ benefit\ \$850|skydiving\ ticket\ benefits\ \$850|skydiving\ ticket\ benefit\ \(pool\)|skydiving\ ticket\ benefits\ \(pool\)|skydiving\ ticket\ benefit\ \(court\)|skydiving\ ticket\ benefits\ \(court\)|skydiving\ ticket\ benefit\ \(field\)|skydiving\ ticket\ benefits\ \(field\)|skydiving\ ticket\ benefit\ \(track\)|skydiving\ ticket\ benefits\ \(track\)|skydiving\ ticket\ benefit\ \(rink\)|skydiving\ ticket\ benefits\ \(rink\)|skydiving\ ticket\ benefit\ \(studio\)|skydiving\ ticket\ benefits\ \(studio\))[.!)]?$/.test(x));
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
