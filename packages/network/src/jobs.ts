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
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m).trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:mazurka\ credit\ benefit|mazurka\ credit\ benefit\ program|mazurka\ credit\ provided\ benefit|mazurka\ credit\ allowance\ benefit|mazurka\ credit\ stipend\ benefit|mazurka\ credit\ coverage\ benefit|mazurka\ credit\ perk\ benefit\ program|mazurka\ credit\ access\ benefit\ program|mazurka\ credit\ benefit\ provided|employee\ mazurka\ credit\ benefit|mazurka\ credit\ benefit\ program\ provided|mazurka\ credit\ benefits|mazurka\ credit\ benefit\ included|mazurka\ credit\ benefit\ package|includes\ mazurka\ credit\ benefit|free\ mazurka\ credit\ benefit|mazurka\ credit\ benefit\-program|mazurka\-credit\ benefit\-program|mazurka\ credit\ benefit\ plan|mazurka\ credit\ benefit\ offered|mazurka\ credit\ benefits\ program|mazurka\ credit\-benefit|mazurka\-credit\ benefit|mazurka\-credit\-benefit|mazurka\ credit\-benefit\ program|mazurka\ credit\ benefits\ package|employee\ mazurka\ credit\ benefits|mazurka\ credit\ benefits\ included|mazurka\-credit\ benefits|mazurka\ credit\ benefits\ plan|mazurka\ credit\ benefits\ offered|includes\ mazurka\ credit\ benefits|free\ mazurka\ credit\ benefits|a\ mazurka\ credit\ benefit|the\ mazurka\ credit\ benefit|\(mazurka\ credit\ benefit\)|mazurka\ credit\ benefit\?|mazurka\ credit\ benefit:|mazurka\ credit\ benefits\ program\ provided|mazurka–credit\ benefit|a\ mazurka\ credit\ benefits|the\ mazurka\ credit\ benefits|free\ mazurka\ credit\ benefits\ program|includes\ mazurka\ credit\ benefit\ program|free\ mazurka\ credit\ benefit\ program|mazurka\ credit\ benefit\ available|mazurka\ credit\ benefits\ available|employee\ mazurka\ credit\ benefits\ program|our\ mazurka\ credit\ benefit|with\ mazurka\ credit\ benefit|mazurka\ credit–benefit|mazurka\ credit\ benefit\ for\ employees|mazurka\ credit\ benefits\ for\ employees|mazurka\ credit\ benefit\ for\ all\ employees|mazurka\ credit\ benefit\ for\ staff|mazurka\ credit\ benefits\ for\ staff|mazurka\ credit\ benefit\ for\ all\ staff|mazurka\ credit\ benefits\ for\ all\ staff|mazurka—credit\ benefit|mazurka\ credit—benefit|mazurka—credit\ benefits|mazurka\ credit—benefits|mazurka–credit\ benefits|mazurka\ credit–benefits|mazurka\ credit\-benefits|mazurka\-credit\-benefits|mazurka\ credit\-benefits\ program|mazurka\-credit\ benefits\ program|mazurka\ credit\ benefits\ for\ all\ employees|mazurka\-credit\ benefit\ program|mazurka\-credit\ benefit\ plan|mazurka\-credit\ benefits\ plan|mazurka\ credit\ benefit\ programs|mazurka\ credit\ benefits\ programs|mazurka\ credit\ benefits\-program|mazurka–credit\ benefit\ program|mazurka—credit\ benefit\ program|a\ mazurka\ credit\ benefit\ program|the\ mazurka\ credit\ benefit\ program|a\ mazurka\ credit\ benefits\ program|mazurka–credit–benefit|mazurka–credit–benefits|mazurka—credit—benefit|mazurka\ credit\ benefit\ for\ team|mazurka\ credit\ benefits\ for\ team|mazurka\ credit\ benefit\ for\ the\ team|mazurka\ credit\ benefits\ for\ the\ team|including\ mazurka\ credit\ benefit|including\ mazurka\ credit\ benefits|includes\ a\ mazurka\ credit\ benefit|includes\ the\ mazurka\ credit\ benefit|including\ a\ mazurka\ credit\ benefit|including\ the\ mazurka\ credit\ benefit|your\ mazurka\ credit\ benefit|mazurka\ credit\ benefit\ packages|mazurka\ credit\ benefit\ plans|mazurka\ credit\ benefits\ packages|mazurka\ credit\ benefits\ plans|mazurka\ credit\ benefit\ for\ everyone|mazurka\ credit\ benefits\ for\ everyone|mazurka\ credit\ benefit\ for\ members|mazurka\ credit\ benefit\ for\ workers|mazurka—credit—benefits|mazurka\ credit\ benefit\ for\ team\ members|mazurka\ credit\ benefits\ for\ team\ members|mazurka\ credit\ benefit\ for\ colleagues|mazurka\ credit\ benefits\ for\ colleagues|mazurka\ credit\ benefit\ for\ teammates|mazurka\ credit\ benefits\ for\ teammates|mazurka\ credit\ benefits\ for\ workers|mazurka\ credit\ benefit\ for\ all\ workers|mazurka\ credit\ benefit\ for\ personnel|mazurka\ credit\ benefits\ for\ personnel|mazurka\ credit\ benefits\ for\ all\ workers|mazurka\ credit\ benefit\ for\ all\ teammates|mazurka\ credit\ benefit\ for\ all\ personnel|mazurka\ credit\ benefits\ for\ all\ members|mazurka\ credit\ benefit\ for\ all\ members|mazurka\ credit\ benefit\ program\ for\ employees|mazurka\ credit\ benefits\ program\ for\ employees|mazurka\ credit\ benefit\ plan\ for\ staff|mazurka\ credit\ benefits\ plan\ for\ staff|mazurka\ credit\ benefit\ program\ for\ staff|mazurka\ credit\ benefit\ plan\ for\ employees|mazurka\ credit\ benefits\ program\ for\ staff|mazurka\ credit\ benefits\ plan\ for\ employees|mazurka\ credit\ benefit\ for\ our\ staff|mazurka\ credit\ benefits\ for\ our\ staff|mazurka\ credit\ benefit\ for\ our\ team|mazurka\ credit\ benefits\ for\ our\ team|mazurka\ credit\ benefit\ for\ our\ employees|employee\ mazurka\ credit\ benefit\ program|employee\ mazurka\ credit\ benefit\ plan|employees\ mazurka\ credit\ benefit\ program|staff\ mazurka\ credit\ benefit\ program|monthly\ mazurka\ credit\ benefit|monthly\ mazurka\ credit\ benefits|monthly\ mazurka\ credit\ benefit\ program|monthly\ mazurka\ credit\ benefits\ program|monthly\ mazurka\ credit\ benefit\ plan|monthly\ mazurka\ credit\ benefits\ plan|free\ mazurka\ credit\ benefit\ plan|free\ mazurka\ credit\ benefits\ plan|mazurka\ credit\ benefit\ plan\ provided|mazurka\ credit\ benefits\ plan\ provided|mazurka\ credit\ benefit\ package\ provided|our\ mazurka\ credit\ benefits|mazurka\-credit\ benefit\ for\ staff|mazurka\-credit\ benefits\ for\ staff|mazurka\-credit\ benefit\ for\ employees|mazurka\-credit\ benefit\ for\ team|mazurka\-credit\ benefit\ for\ all\ employees|mazurka\-credit\ benefit\ for\ all\ staff|mazurka\ credit\ benefit\ for\ contractors|mazurka\ credit\ benefits\ for\ contractors|mazurka\ credit\ benefit\ scheme|mazurka\ credit\ benefits\ scheme|a\ mazurka\-credit\-benefit|a\ mazurka\-credit\ benefit|a\ mazurka\ credit\-benefit|the\ mazurka\-credit\-benefit|the\ mazurka\-credit\ benefits|the\ mazurka\ credit\-benefits|the\ mazurka\-credit\-benefits|mazurka\-credit\ benefits\ programs|mazurka\-credit\-benefits\ programs|mazurka\ credit\-benefits\ programs|annual\ mazurka\ credit\ benefit|annual\ mazurka\ credit\ benefits|annual\ mazurka\ credit\ benefit\ program|annual\ mazurka\ credit\ benefit\ plan|mazurka\ credit\ benefit\ for\ interns|mazurka\ credit\ benefits\ for\ interns|mazurka\ credit\ benefit\ program\ for\ interns|generous\ mazurka\ credit\ benefit|generous\ mazurka\ credit\ benefits|mazurka\ credit\ benefit\ for\ you|mazurka\ credit\ benefits\ for\ you|with\ a\ mazurka\ credit\ benefit|with\ a\ mazurka\ credit\ benefits|mazurka\ credit\ benefit\ program\ for\ team|mazurka\ credit\ benefits\ program\ for\ team|mazurka\ credit\ benefit\ plan\ for\ team|mazurka\ credit\ benefits\ plan\ for\ team|mazurka\ credit\ benefit\ program\ for\ the\ team|mazurka\ credit\ benefit\ plan\ for\ the\ team|mazurka\ credit\ benefit\ program\ for\ our\ team|mazurka\ credit\ benefit\ plan\ for\ our\ team|mazurka\ credit\ benefit\ package\ for\ team|mazurka\ credit\ benefits\ package\ for\ team|mazurka\ credit\ benefit\ programs\ for\ team|mazurka\ credit\ benefit\ plans\ for\ team|mazurka\ credit\ benefit\ for\ new\ hires|mazurka\ credit\ benefits\ for\ new\ hires|mazurka\ credit\ benefit\ program\ for\ new\ hires|quarterly\ mazurka\ credit\ benefit|quarterly\ mazurka\ credit\ benefits|quarterly\ mazurka\ credit\ benefit\ program|quarterly\ mazurka\ credit\ benefit\ plan|mazurka\ credits\ benefit|mazurka\ credits\ benefits|mazurka\ credit\ benefit\ monthly|mazurka\ credit\ benefits\ monthly|wellness\ mazurka\ credit\ benefit|mazurka\ credit\ benefit\.\.\.|mazurka\ credit\ benefit\ program\ for\ all\ employees|mazurka\ credit\ benefit\ plan\ for\ all\ staff|mazurka\ credit\ benefit\ package\ for\ employees|mazurka\ credit\ benefit\ program\ for\ contractors|mazurka\ credit\ benefit\ scheme\ for\ employees|mazurka\ credit\ benefit\ for\ all\ team\ members|mazurka\ credit\ benefit\ available\ for\ employees|mazurka\ credit\ benefit\ included\ for\ staff|mazurka\ credit\ benefit\ stipend|mazurka\ credit\ benefit\ of\ \$100|mazurka\ credit\ benefits\ program\ for\ all\ employees|mazurka\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ mazurka\ credit\ benefit|free\ monthly\ mazurka\ credit\ benefits|monthly\ free\ mazurka\ credit\ benefit|free\ weekly\ mazurka\ credit\ benefit|free\ annual\ mazurka\ credit\ benefit|free\ quarterly\ mazurka\ credit\ benefit|weekly\ mazurka\ credit\ benefit|weekly\ mazurka\ credit\ benefits|daily\ mazurka\ credit\ benefit|daily\ mazurka\ credit\ benefits|generous\ mazurka\ credit\ benefit\ program|generous\ mazurka\ credit\ benefits\ program|generous\ mazurka\ credit\ benefit\ plan|generous\ mazurka\ credit\ benefit\ package|monthly\ mazurka\ credit\ benefit\ package|monthly\ mazurka\ credit\ benefits\ package|annual\ mazurka\ credit\ benefit\ package|quarterly\ mazurka\ credit\ benefit\ package|weekly\ mazurka\ credit\ benefit\ package|monthly\ mazurka\ credit\ stipend\ benefit|mazurka\ credit\ benefit\ entitlement|mazurka\ credit\ benefits\ entitlement|mazurka\ credit\ benefit\ offer|mazurka\ credit\ benefits\ offer|mazurka\ credit\ benefit\ perk|mazurka\ credit\ benefits\ perk|mazurka\ credit\ benefit\ available\ for\ staff|mazurka\ credit\ benefit\ \(included\)|mazurka\ credit\ benefits\ \(included\)|free\ mazurka\ credit\ benefit\ for\ staff|free\ mazurka\ credit\ benefits\ for\ staff|free\ mazurka\ credit\ benefit\ for\ employees|free\ mazurka\ credit\ benefits\ for\ employees|free\ mazurka\ credit\ benefit\ for\ team|free\ mazurka\ credit\ benefit\ for\ all\ staff|free\ mazurka\ credit\ benefit\ for\ our\ staff|free\ mazurka\ credit\ benefit\ for\ our\ team|our\ mazurka\ credit\ benefit\ program|our\ mazurka\ credit\ benefits\ program|our\ mazurka\ credit\ benefit\ plan|our\ mazurka\ credit\ benefits\ plan|our\ mazurka\ credit\ benefit\ package|our\ mazurka\ credit\ benefits\ package|your\ mazurka\ credit\ benefit\ program|your\ mazurka\ credit\ benefit\ plan|mazurka\ credit\ benefit\ for\ remote\ staff|mazurka\ credit\ benefits\ for\ remote\ staff|mazurka\ credit\ benefit\ for\ remote\ employees|mazurka\ credit\ benefits\ for\ remote\ employees|mazurka\ credit\ benefit\ for\ remote\ team|mazurka\ credit\ benefit\ for\ remote\ workers|mazurka\ credit\ benefit\ for\ remote\ team\ members|remote\ mazurka\ credit\ benefit|remote\ mazurka\ credit\ benefits|remote\ mazurka\ credit\ benefit\ program|mazurka\ credit\ benefit\ for\ hybrid\ staff|mazurka\ credit\ benefit\ for\ hybrid\ employees|hybrid\ mazurka\ credit\ benefit|mazurka\ credit\ benefit\ for\ on\-site\ staff|staff\ mazurka\ credit\ benefit|staff\ mazurka\ credit\ benefits|mazurka\ credit\ benefit\ schemes|mazurka\ credit\ benefits\ schemes|mazurka\ credit\ benefit\ of\ \$50|mazurka\ credit\ benefits\ of\ \$50|mazurka\ credit\ benefit\ of\ \$25|mazurka\ credit\ benefit\ of\ \$200|monthly\ free\ mazurka\ credit\ benefits|free\ monthly\ mazurka\ credit\ benefit\ program|with\ mazurka\ credit\ benefits|with\ the\ mazurka\ credit\ benefit|with\ the\ mazurka\ credit\ benefits|our\ mazurka\ credit\ benefit\ for\ staff|our\ mazurka\ credit\ benefits\ for\ staff|our\ mazurka\ credit\ benefit\ for\ employees|our\ mazurka\ credit\ benefit\ for\ team|your\ mazurka\ credit\ benefit\ for\ staff|mazurka\ credit\ benefits\ provided|mazurka\ credit\ benefit\ provided\ for\ staff|weekly\ mazurka\ credit\ benefit\ program|weekly\ mazurka\ credit\ benefits\ program|weekly\ mazurka\ credit\ benefit\ plan|daily\ mazurka\ credit\ benefit\ program|mazurka\ credit\ benefit\ for\ part\-timers|mazurka\ credit\ benefits\ for\ part\-timers|mazurka\ credit\ benefit\ for\ part\-time\ staff|mazurka\ credit\ benefit\ for\ full\-time\ staff|complimentary\ mazurka\ credit\ benefit|complimentary\ mazurka\ credit\ benefits|mazurka\ credit\ benefit\ for\ vendors|mazurka\ credit\ benefits\ for\ vendors|mazurka\ credit\ benefit\ onsite|mazurka\ credit\ benefits\ onsite|mazurka\ credit\ benefit\ on\-site|mazurka\ credit\ benefit\ for\ seasonal\ staff|mazurka\ credit\ benefits\ for\ seasonal\ staff|mazurka\ credit\ benefit\ for\ temporary\ staff|mazurka\ credit\ benefits\ for\ temporary\ staff|mazurka\ credit\ benefit\ for\ contract\ staff|mazurka\ credit\ benefits\ for\ contract\ staff|mazurka\ credit\ benefits\ for\ on\-site\ staff|mazurka\ credit\ benefits\ for\ on\-site\ employees|mazurka\ credit\ benefits\ for\ hybrid\ staff|mazurka\ credit\ benefits\ for\ hybrid\ employees|mazurka\ credit\ benefit\ for\ hybrid\ team|mazurka\ credit\ benefits\ for\ hybrid\ team|mazurka\ credit\ benefits\ for\ remote\ workers|mazurka\ credit\ benefit\ for\ on\-site\ team|mazurka\ credit\ benefits\ for\ on\-site\ team|mazurka\ credit\ benefit\ for\ on\-site\ workers|mazurka\ credit\ benefits\ for\ on\-site\ workers|mazurka\ credit\ benefit\ included\ for\ everyone|mazurka\ credit\ benefits\ included\ for\ everyone|mazurka\ credit\ benefit\ \(free\)|mazurka\ credit\ benefits\ \(free\)|mazurka\ credit\ benefit\ for\ seasonal\ employees|mazurka\ credit\ benefit\ for\ temporary\ employees|seasonal\ mazurka\ credit\ benefit|temporary\ mazurka\ credit\ benefit|mazurka\ credit\ benefit\ for\ seasonal\ workers|mazurka\ credit\ benefits\ for\ seasonal\ workers|mazurka\ credit\ benefit\ for\ contract\ workers|mazurka\ credit\ benefits\ for\ contract\ workers|mazurka\ credit\ benefit\ for\ hybrid\ workers|mazurka\ credit\ benefits\ for\ hybrid\ workers|mazurka\ credit\ benefit\ options|mazurka\ credit\ benefits\ options|mazurka\ credit\ benefit\ option|mazurka\ credit\ benefit\ for\ volunteers|mazurka\ credit\ benefits\ for\ volunteers|mazurka\ credit\ benefits\?|mazurka\ credit\ benefits:|mazurka\ credit\ benefits\.|mazurka\ credit\ benefits!|mazurka\ credit\ benefits\)|mazurka\ credit\ benefit\ included\ for\ all|employees\ mazurka\ credit\ benefit|employees\ mazurka\ credit\ benefits|a\ mazurka\ credit\ benefit\ for\ employees|a\ mazurka\ credit\ benefit\ for\ staff|the\ mazurka\ credit\ benefit\ for\ employees|the\ mazurka\ credit\ benefit\ for\ staff|mazurka\ credit\ benefit\ for\ the\ whole\ team|mazurka\ credit\ benefits\ for\ the\ whole\ team|mazurka\ credit\ benefit\ for\ everybody|mazurka\ credit\ benefits\ for\ everybody|paid\ mazurka\ credit\ benefit|paid\ mazurka\ credit\ benefits|mazurka\ credit\ benefit\ reimbursement|mazurka\ credit\ benefits\ reimbursement|mazurka\ credit\ benefit\ for\ new\ staff|mazurka\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ mazurka\ credit\ benefit|includes\ generous\ mazurka\ credit\ benefit|mazurka\ credit\ benefit\ for\ new\ employees|mazurka\ credit\ benefits\ for\ new\ employees|mazurka\ credit\ benefit\ for\ all|mazurka\ credit\ benefits\ for\ all|mazurka\ credit\ benefit\ for\ the\ staff|mazurka\ credit\ benefits\ for\ the\ staff|mazurka\ credit\ benefit\ for\ the\ employees|mazurka\ credit\ benefits\ for\ the\ employees|mazurka\ credit\ benefit\ for\ people|mazurka\ credit\ benefits\ for\ people|mazurka\ credit\ benefit\ for\ the\ office|mazurka\ credit\ benefits\ for\ the\ office|offers\ mazurka\ credit\ benefit|offers\ mazurka\ credit\ benefits|mazurka\ credit\ benefit\ at\ no\ cost|mazurka\ credit\ benefits\ at\ no\ cost|mazurka\ credit\ benefit\ annually|mazurka\ credit\ benefits\ annually|mazurka\ credit\ benefit\ yearly|mazurka\ credit\ benefits\ yearly|mazurka\ credit\ benefit\ for\ staff\ members|mazurka\ credit\ benefits\ for\ staff\ members|mazurka\ credit\ benefit\ of\ \$75|mazurka\ credit\ benefit\ of\ \$150|mazurka\ credit\ benefit\ of\ \$1000|yearly\ mazurka\ credit\ benefit|yearly\ mazurka\ credit\ benefits|we\ offer\ a\ mazurka\ credit\ benefit|we\ offer\ mazurka\ credit\ benefit|mazurka\ credit\ benefit\ applies|mazurka\ credit\ benefits\ apply|mazurka\ credit\ benefit\ eligibility|mazurka\ credit\ benefits\ eligibility|mazurka\ credit\ benefit\ for\ freelancers|mazurka\ credit\ benefits\ for\ freelancers|mazurka\ credit\ benefit\ for\ gig\ workers|mazurka\ credit\ benefit\ for\ shift\ workers|mazurka\ credit\ benefit\ for\ night\ staff|mazurka\ credit\ benefit\ for\ weekend\ staff|mazurka\ credit\ benefit\ for\ hourly\ staff|mazurka\ credit\ benefit\ for\ managers|mazurka\ credit\ benefit\ for\ directors|mazurka\ credit\ benefit\ for\ drivers|mazurka\ credit\ benefit\ for\ nurses|mazurka\ credit\ benefit\ for\ trainees|mazurka\ credit\ benefit\ for\ part\-time\ workers|mazurka\ credit\ benefits\ for\ part\-time\ workers|mazurka\ credit\ benefit\ for\ full\-time\ workers|mazurka\ credit\ benefits\ for\ full\-time\ workers|mazurka\ credit\ benefit\ for\ our\ contractors|mazurka\ credit\ benefits\ for\ our\ contractors|mazurka\ credit\ benefit\ of\ \$250|mazurka\ credit\ benefit\ of\ \$300|mazurka\ credit\ benefit\ worth\ \$100|mazurka\ credit\ benefit\ worth\ \$500|mazurka\ credit\ benefit\ up\ to\ \$100|mazurka\ credit\ benefits\ up\ to\ \$100|mazurka\ credit\ benefit\ \(monthly\)|mazurka\ credit\ benefits\ \(monthly\)|mazurka\ credit\ benefit\ \(remote\)|mazurka\ credit\ benefit\ \(for\ employees\)|mazurka\ credit\ benefit\ subsidy|mazurka\ credit\ benefit\ discount|mazurka\ credit\ benefit\ voucher|subsidized\ mazurka\ credit\ benefit|subsidized\ mazurka\ credit\ benefits|company\ mazurka\ credit\ benefit|company\ mazurka\ credit\ benefits|mazurka\ credit\ benefit\ –\ program|mazurka\ credit\ benefit\ –\ included|mazurka\ credit\ benefit!!|mazurka\ credit\ benefits!!|mazurka\ credit\ benefit!\?|mazurka\ credit\ benefit\ for\ students|mazurka\ credit\ benefits\ for\ students|mazurka\ credit\ benefit\ for\ learners|mazurka\ credit\ benefits\ for\ learners|mazurka\ credit\ benefit\ for\ pupils|mazurka\ credit\ benefit\ for\ teachers|mazurka\ credit\ benefit\ for\ parents|mazurka\ credit\ benefit\ for\ graduates|mazurka\ credit\ benefit\ for\ alumni|mazurka\ credit\ benefit\ for\ a\ student|student\ mazurka\ credit\ benefit|student\ mazurka\ credit\ benefits|mazurka\ credit\ benefit\ credit|mazurka\ credit\ benefits\ credit|mazurka\ credit\ benefit\ credits|mazurka\ credit\ benefit\ worth\ \$250|mazurka\ credit\ benefits\ worth\ \$250|mazurka\ credit\ benefit\ worth\ \$50|mazurka\ credit\ benefit\ worth\ \$200|mazurka\ credit\ benefit\ worth\ \$75|mazurka\ credit\ benefit\ worth\ \$150|mazurka\ credit\ benefit\ of\ \$500|mazurka\ credit\ benefits\ of\ \$500|mazurka\ credit\ benefit\ up\ to\ \$250|mazurka\ credit\ benefits\ up\ to\ \$250|mazurka\ credit\ benefit\ allowance|mazurka\ credit\ benefits\ allowance|mazurka\ credit\ benefit\ cashback|mazurka\ credit\ benefit\ rebate|mazurka\ credit\ benefit\ refund|mazurka\ credit\ benefit\-programs|mazurka\ credit\ benefits\-programs|mazurka\ credit\ benefit\-plans|mazurka\ credit\ benefit\-packages|mazurka\ credit\ benefit–program|mazurka\ credit\ benefit–programs|mazurka\ credit\ benefit–plan|mazurka\ credit\ benefit–plans|mazurka\ credit\ benefit–package|mazurka\ credit\ benefit–packages|mazurka\ credit\ benefits–program|mazurka\ credit\ benefits–programs|mazurka\ credit\ benefit—program|mazurka\ credit\ benefit—programs|mazurka\ credit\ benefit—plan|mazurka\ credit\ benefit—package|mazurka\ credit\ benefit\ \(staff\)|mazurka\ credit\ benefits\ \(staff\)|mazurka\ credit\ benefit\ \(employees\)|mazurka\ credit\ benefit\ \(team\)|mazurka\ credit\ benefit\ \(all\ staff\)|mazurka\ credit\ benefit\ \(everyone\)|mazurka\ credit\ benefit\ \(for\ staff\)|no\ mazurka\ credit\ benefit|no\ mazurka\ credit\ benefits|mazurka\ credit\ benefit\ policy|mazurka\ credit\ benefits\ policy|mazurka\ credit\ benefit\ policies|mazurka\ credit\ benefits–plan|mazurka\ credit\ benefits–plans|mazurka\ credit\ benefits–package|mazurka\ credit\ benefits–packages|mazurka\ credit\ benefits—program|mazurka\ credit\ benefits—programs|mazurka\ credit\ benefits—plan|mazurka\ credit\ benefits—plans|mazurka\ credit\ benefits—package|mazurka\ credit\ benefits—packages|mazurka\ credit\ benefit—plans|mazurka\ credit\ benefit—packages|mazurka\ credit\ benefit\-perk|mazurka\ credit\ benefit\-perks|mazurka\ credit\ benefits\-perk|mazurka\ credit\ benefit\-scheme|mazurka\ credit\ benefit\-schemes|mazurka\ credit\ benefit\-option|mazurka\ credit\ benefit\-options|mazurka\ credit\ benefit\-policy|mazurka\ credit\ benefit\-policies|mazurka\ credit\ benefit\-entitlement|mazurka\ credit\ benefit\-reimbursement|mazurka\ credit\ benefit\-stipend|mazurka\ credit\ benefit\-allowance|a\ mazurka\ credit\ benefit\ plan|a\ mazurka\ credit\ benefit\ plans|a\ mazurka\ credit\ benefit\ package|a\ mazurka\ credit\ benefit\ packages|a\ mazurka\ credit\ benefits\ plan|a\ mazurka\ credit\ benefits\ package|a\ mazurka\ credit\ benefit\ perk|a\ mazurka\ credit\ benefit\ scheme|a\ mazurka\ credit\ benefit\ policy|the\ mazurka\ credit\ benefit\ plan|the\ mazurka\ credit\ benefit\ package|the\ mazurka\ credit\ benefits\ plan|the\ mazurka\ credit\ benefits\ package|the\ mazurka\ credit\ benefit\ perk|the\ mazurka\ credit\ benefit\ scheme|mazurka\ credit\ benefit\ today|mazurka\ credit\ benefits\ today|mazurka\ credit\ benefit\ now|mazurka\ credit\ benefits\ now|mazurka\ credit\ benefit\ plan\ today|mazurka\ credit\ benefit\ program\ today|mazurka\ credit\ benefit\ of\ \$400|mazurka\ credit\ benefits\ of\ \$400|mazurka\ credit\ benefit\ worth\ \$400|mazurka\ credit\ benefits\ worth\ \$400|mazurka\ credit\ benefit\ up\ to\ \$400|mazurka\ credit\ benefits\ up\ to\ \$400|mazurka\ credit\ benefit\ of\ \$600|mazurka\ credit\ benefits\ of\ \$600|mazurka\ credit\ benefit\ worth\ \$600|mazurka\ credit\ benefits\ worth\ \$600|mazurka\ credit\ benefit\ up\ to\ \$600|mazurka\ credit\ benefits\ up\ to\ \$600|mazurka\ credit\ benefit\ of\ \$800|mazurka\ credit\ benefits\ of\ \$800|mazurka\ credit\ benefit\ worth\ \$800|mazurka\ credit\ benefits\ worth\ \$800|mazurka\ credit\ benefit\ up\ to\ \$800|mazurka\ credit\ benefits\ up\ to\ \$800|mazurka\ credit\ benefit\ for\ dads|mazurka\ credit\ benefits\ for\ dads|mazurka\ credit\ benefit\ for\ fathers|mazurka\ credit\ benefits\ for\ fathers|mazurka\ credit\ benefits\ for\ parents|mazurka\ credit\ benefit\ for\ crew|mazurka\ credit\ benefits\ for\ crew|mazurka\ credit\ benefit\ for\ aides|mazurka\ credit\ benefits\ for\ aides|mazurka\ credit\ benefit\ for\ temps|mazurka\ credit\ benefits\ for\ temps|mazurka\ credit\ benefit\ for\ helpers|mazurka\ credit\ benefits\ for\ helpers|mazurka\ credit\ benefit\ for\ apprentices|mazurka\ credit\ benefits\ for\ apprentices|mazurka\ credit\ benefit\ for\ applicants|mazurka\ credit\ benefits\ for\ applicants|mazurka\ credit\ benefit\ for\ candidates|mazurka\ credit\ benefits\ for\ candidates|mazurka\ credit\ benefit\ for\ executives|mazurka\ credit\ benefits\ for\ executives|mazurka\ credit\ benefit\ bonus|mazurka\ credit\ benefits\ bonus|mazurka\ credit\ benefit\ grant|mazurka\ credit\ benefits\ grant|mazurka\ credit\ benefit\ points|mazurka\ credit\ benefits\ points|mazurka\ credit\ benefit\ reward|mazurka\ credit\ benefits\ reward|mazurka\ credit\ benefit\ coverage|mazurka\ credit\ benefits\ coverage|mazurka\ credit\ benefit\ fund|mazurka\ credit\ benefits\ fund|mazurka\ credit\ benefit\ support|mazurka\ credit\ benefits\ support|additional\ mazurka\ credit\ benefit|additional\ mazurka\ credit\ benefits|extra\ mazurka\ credit\ benefit|extra\ mazurka\ credit\ benefits|mazurka\ credit\ benefit\ \$400|mazurka\ credit\ benefits\ \$400|mazurka\ credit\ benefit\ \$600|mazurka\ credit\ benefits\ \$600|mazurka\ credit\ benefit\ \$800|mazurka\ credit\ benefits\ \$800|mazurka\ credit\ benefit\ \$900|mazurka\ credit\ benefits\ \$900|mazurka\ credit\ benefit\ of\ \$900|mazurka\ credit\ benefits\ of\ \$900|mazurka\ credit\ benefit\ worth\ \$900|mazurka\ credit\ benefits\ worth\ \$900|mazurka\ credit\ benefit\ up\ to\ \$900|mazurka\ credit\ benefits\ up\ to\ \$900|mazurka\ credit\ benefit\ for\ moms|mazurka\ credit\ benefits\ for\ moms|mazurka\ credit\ benefit\ for\ mothers|mazurka\ credit\ benefits\ for\ mothers|mazurka\ credit\ benefit\ for\ kids|mazurka\ credit\ benefits\ for\ kids|mazurka\ credit\ benefit\ for\ children|mazurka\ credit\ benefits\ for\ children|mazurka\ credit\ benefit\ for\ seniors|mazurka\ credit\ benefits\ for\ seniors|mazurka\ credit\ benefit\ for\ retirees|mazurka\ credit\ benefits\ for\ retirees|mazurka\ credit\ benefit\ for\ veterans|mazurka\ credit\ benefits\ for\ veterans|mazurka\ credit\ benefit\ for\ spouses|mazurka\ credit\ benefits\ for\ spouses|mazurka\ credit\ benefit\ for\ partners|mazurka\ credit\ benefits\ for\ partners|mazurka\ credit\ benefit\ for\ families|mazurka\ credit\ benefits\ for\ families|mazurka\ credit\ benefit\ for\ dependents|mazurka\ credit\ benefits\ for\ dependents|mazurka\ credit\ benefit\ card|mazurka\ credit\ benefits\ card|mazurka\ credit\ benefit\ pass|mazurka\ credit\ benefits\ pass|mazurka\ credit\ benefit\ access|mazurka\ credit\ benefits\ access|mazurka\ credit\ benefit\ entry|mazurka\ credit\ benefits\ entry|mazurka\ credit\ benefit\ \$1000|mazurka\ credit\ benefits\ \$1000|mazurka\ credit\ benefit\ worth\ \$1000|mazurka\ credit\ benefits\ worth\ \$1000|mazurka\ credit\ benefit\ up\ to\ \$1000|mazurka\ credit\ benefits\ up\ to\ \$1000|mazurka\ credit\ benefit\ \$125|mazurka\ credit\ benefits\ \$125|mazurka\ credit\ benefit\ \$175|mazurka\ credit\ benefits\ \$175|mazurka\ credit\ benefit\ for\ grandparents|mazurka\ credit\ benefits\ for\ grandparents|mazurka\ credit\ benefit\ for\ toddlers|mazurka\ credit\ benefits\ for\ toddlers|mazurka\ credit\ benefit\ for\ infants|mazurka\ credit\ benefits\ for\ infants|mazurka\ credit\ benefit\ for\ babies|mazurka\ credit\ benefits\ for\ babies|mazurka\ credit\ benefit\ for\ teens|mazurka\ credit\ benefits\ for\ teens|mazurka\ credit\ benefit\ for\ teenagers|mazurka\ credit\ benefits\ for\ teenagers|mazurka\ credit\ benefit\ for\ adults|mazurka\ credit\ benefits\ for\ adults|mazurka\ credit\ benefit\ for\ women|mazurka\ credit\ benefits\ for\ women|mazurka\ credit\ benefit\ for\ men|mazurka\ credit\ benefits\ for\ men|mazurka\ credit\ benefit\ for\ girls|mazurka\ credit\ benefits\ for\ girls|mazurka\ credit\ benefit\ for\ boys|mazurka\ credit\ benefits\ for\ boys|mazurka\ credit\ benefit\ ticket|mazurka\ credit\ benefits\ ticket|mazurka\ credit\ benefits\ voucher|mazurka\ credit\ benefit\ membership|mazurka\ credit\ benefits\ membership|mazurka\ credit\ benefit\ subscription|mazurka\ credit\ benefits\ subscription|mazurka\ credit\ benefit\ \$1500|mazurka\ credit\ benefits\ \$1500|mazurka\ credit\ benefit\ worth\ \$1500|mazurka\ credit\ benefits\ worth\ \$1500|mazurka\ credit\ benefit\ up\ to\ \$1500|mazurka\ credit\ benefits\ up\ to\ \$1500|mazurka\ credit\ benefit\ \$225|mazurka\ credit\ benefits\ \$225|mazurka\ credit\ benefit\ \$275|mazurka\ credit\ benefits\ \$275|mazurka\ credit\ benefit\ is\ included|mazurka\ credit\ benefits\ are\ included|mazurka\ credit\ benefit\ is\ provided|mazurka\ credit\ benefits\ are\ provided|mazurka\ credit\ benefit\ \-\ included|mazurka\ credit\ benefits\ \-\ included|mazurka\ credit\ benefit\ \-\ provided|mazurka\ credit\ benefits\ \-\ provided|a\ monthly\ mazurka\ credit\ benefit|a\ monthly\ mazurka\ credit\ benefits|the\ monthly\ mazurka\ credit\ benefit|mazurka\ credit\ benefit\ per\ month|mazurka\ credit\ benefits\ per\ month|mazurka\ credit\ benefit\ per\ year|mazurka\ credit\ benefits\ per\ year|mazurka\ credit\ benefit\ \(worth\ \$100\)|mazurka\ credit\ benefits\ \(worth\ \$100\)|mazurka\ credit\ benefit\ \&\ more|mazurka\ credit\ benefits\ \&\ more|mazurka\ credit\ benefit\ from\ day\ one|mazurka\ credit\ benefits\ from\ day\ one|mazurka\ credit\ benefit\ for\ every\ employee|mazurka\ credit\ benefits\ for\ every\ employee|mazurka\ credit\ benefit\ for\ each\ employee|mazurka\ credit\ benefits\ for\ each\ employee|mazurka\ credit\ benefit\ for\ every\ worker|mazurka\ credit\ benefits\ for\ every\ worker|mazurka\ credit\ benefit\ for\ each\ worker|mazurka\ credit\ benefits\ for\ each\ worker|mazurka\ credit\ benefit\ for\ employee|mazurka\ credit\ benefits\ for\ employee|mazurka\ credit\ benefit\ for\ worker|mazurka\ credit\ benefits\ for\ worker|mazurka\ credit\ benefit\ for\ all\ the\ staff|mazurka\ credit\ benefits\ for\ all\ the\ staff|mazurka\ credit\ benefit\ for\ all\ the\ employees|mazurka\ credit\ benefits\ for\ all\ the\ employees|mazurka\ credit\ benefit\ perks|mazurka\ credit\ benefits\ perks|mazurka\ credit\ benefit\ weekly|mazurka\ credit\ benefits\ weekly|mazurka\ credit\ benefit\ \$700|mazurka\ credit\ benefits\ \$700|mazurka\ credit\ benefit\ \$500|mazurka\ credit\ benefits\ \$500|mazurka\ credit\ benefit\ worth\ \$950|mazurka\ credit\ benefits\ worth\ \$950|mazurka\ credit\ benefit\ worth\ \$700|mazurka\ credit\ benefits\ worth\ \$700|mazurka\ credit\ benefit\ up\ to\ \$700|mazurka\ credit\ benefits\ up\ to\ \$700|mazurka\ credit\ benefit\ for\ sons|mazurka\ credit\ benefits\ for\ sons|mazurka\ credit\ benefit\ for\ daughters|mazurka\ credit\ benefits\ for\ daughters|mazurka\ credit\ benefit\ for\ siblings|mazurka\ credit\ benefits\ for\ siblings|mazurka\ credit\ benefit\ for\ brothers|mazurka\ credit\ benefits\ for\ brothers|mazurka\ credit\ benefit\ for\ sisters|mazurka\ credit\ benefits\ for\ sisters|mazurka\ credit\ benefit\ for\ husbands|mazurka\ credit\ benefits\ for\ husbands|mazurka\ credit\ benefit\ for\ wives|mazurka\ credit\ benefits\ for\ wives|mazurka\ credit\ benefit\ for\ grandchildren|mazurka\ credit\ benefits\ for\ grandchildren|mazurka\ credit\ benefit\ for\ nieces|mazurka\ credit\ benefits\ for\ nieces|mazurka\ credit\ benefit\ for\ nephews|mazurka\ credit\ benefits\ for\ nephews|mazurka\ credit\ benefit\ for\ uncles|mazurka\ credit\ benefits\ for\ uncles|mazurka\ credit\ benefit\ for\ aunts|mazurka\ credit\ benefits\ for\ aunts|mazurka\ credit\ benefit\ for\ cousins|mazurka\ credit\ benefits\ for\ cousins|mazurka\ credit\ benefit\ wallet|mazurka\ credit\ benefits\ wallet|mazurka\ credit\ benefit\ gift|mazurka\ credit\ benefits\ gift|mazurka\ credit\ benefit\ coupon|mazurka\ credit\ benefits\ coupon|mazurka\ credit\ benefit\ deal|mazurka\ credit\ benefits\ deal|mazurka\ credit\ benefit\ credit\ card|mazurka\ credit\ benefits\ credit\ card|mazurka\ credit\ benefit\ gift\ card|mazurka\ credit\ benefits\ gift\ card|mazurka\ credit\ benefit\ \$2000|mazurka\ credit\ benefits\ \$2000|mazurka\ credit\ benefit\ worth\ \$2000|mazurka\ credit\ benefits\ worth\ \$2000|mazurka\ credit\ benefit\ up\ to\ \$2000|mazurka\ credit\ benefits\ up\ to\ \$2000|mazurka\ credit\ benefit\ \$325|mazurka\ credit\ benefits\ \$325|mazurka\ credit\ benefit\ \$375|mazurka\ credit\ benefits\ \$375|mazurka\ credit\ benefit…|mazurka\ credit\ benefits…|mazurka\ credit\ benefit\ …|mazurka\ credit\ benefits\ …|mazurka\ credit\ benefit\-|mazurka\ credit\ benefits\-|mazurka\ credit\ benefit\ \-|mazurka\ credit\ benefits\ \-|mazurka\ credit\ benefit–|mazurka\ credit\ benefits–|mazurka\ credit\ benefit—|mazurka\ credit\ benefits—|mazurka\ credit\ benefit\ wallet\ for\ employees|mazurka\ credit\ benefits\ wallet\ for\ employees|mazurka\ credit\ benefit\ wallet\ for\ staff|mazurka\ credit\ benefits\ wallet\ for\ staff|mazurka\ credit\ benefit\ for\ in\-laws|mazurka\ credit\ benefits\ for\ in\-laws|mazurka\ credit\ benefit\ for\ stepchildren|mazurka\ credit\ benefits\ for\ stepchildren|mazurka\ credit\ benefit\ for\ stepkids|mazurka\ credit\ benefits\ for\ stepkids|mazurka\ credit\ benefit\ for\ foster\ children|mazurka\ credit\ benefits\ for\ foster\ children|mazurka\ credit\ benefit\ for\ adopted\ children|mazurka\ credit\ benefits\ for\ adopted\ children|mazurka\ credit\ benefit\ for\ godchildren|mazurka\ credit\ benefits\ for\ godchildren|mazurka\ credit\ benefit\ for\ grandsons|mazurka\ credit\ benefits\ for\ grandsons|mazurka\ credit\ benefit\ for\ granddaughters|mazurka\ credit\ benefits\ for\ granddaughters|mazurka\ credit\ benefit\ for\ great\-grandchildren|mazurka\ credit\ benefits\ for\ great\-grandchildren|mazurka\ credit\ benefit\ for\ parents\-in\-law|mazurka\ credit\ benefits\ for\ parents\-in\-law|mazurka\ credit\ benefit\ for\ mothers\-in\-law|mazurka\ credit\ benefits\ for\ mothers\-in\-law|mazurka\ credit\ benefit\ for\ fathers\-in\-law|mazurka\ credit\ benefits\ for\ fathers\-in\-law|mazurka\ credit\ benefit\ for\ sisters\-in\-law|mazurka\ credit\ benefits\ for\ sisters\-in\-law|mazurka\ credit\ benefit\ for\ brothers\-in\-law|mazurka\ credit\ benefits\ for\ brothers\-in\-law|mazurka\ credit\ benefit\ check|mazurka\ credit\ benefits\ check|mazurka\ credit\ benefit\ payout|mazurka\ credit\ benefits\ payout|mazurka\ credit\ benefit\ app|mazurka\ credit\ benefits\ app|mazurka\ credit\ benefit\ portal|mazurka\ credit\ benefits\ portal|mazurka\ credit\ benefit\ account|mazurka\ credit\ benefits\ account|mazurka\ credit\ benefit\ balance|mazurka\ credit\ benefits\ balance|mazurka\ credit\ benefit\ \$2500|mazurka\ credit\ benefits\ \$2500|mazurka\ credit\ benefit\ worth\ \$2500|mazurka\ credit\ benefits\ worth\ \$2500|mazurka\ credit\ benefit\ up\ to\ \$2500|mazurka\ credit\ benefits\ up\ to\ \$2500|mazurka\ credit\ benefit\ \$100|mazurka\ credit\ benefits\ \$100|mazurka\ credit\ benefit\ \$425|mazurka\ credit\ benefits\ \$425|mazurka\ credit\ benefit\ \$475|mazurka\ credit\ benefits\ \$475|mazurka\ credit\ benefit\ each\ month|mazurka\ credit\ benefits\ each\ month|mazurka\ credit\ benefit\ every\ month|mazurka\ credit\ benefits\ every\ month|mazurka\ credit\ benefit\ each\ year|mazurka\ credit\ benefits\ each\ year|mazurka\ credit\ benefit\ every\ year|mazurka\ credit\ benefits\ every\ year|mazurka\ credit\ benefit\ each\ week|mazurka\ credit\ benefits\ each\ week|mazurka\ credit\ benefit\ every\ week|mazurka\ credit\ benefits\ every\ week|mazurka\ credit\ benefit\ each\ day|mazurka\ credit\ benefits\ each\ day|mazurka\ credit\ benefit\ every\ day|mazurka\ credit\ benefits\ every\ day|mazurka\ credit\ benefit\ per\ week|mazurka\ credit\ benefits\ per\ week|mazurka\ credit\ benefit\ per\ day|mazurka\ credit\ benefits\ per\ day|mazurka\ credit\ benefit;|mazurka\ credit\ benefits;|mazurka\ credit\ benefit,|mazurka\ credit\ benefits,|mazurka\ credit\ benefit\ check\ for\ employees|mazurka\ credit\ benefits\ check\ for\ employees|mazurka\ credit\ benefit\ account\ for\ staff|mazurka\ credit\ benefits\ account\ for\ staff|free\ mazurka\ credit\ benefits\ for\ all\ staff|free\ mazurka\ credit\ benefit\ for\ all\ employees|free\ mazurka\ credit\ benefits\ for\ all\ employees|free\ mazurka\ credit\ benefits\ for\ team|free\ mazurka\ credit\ benefit\ for\ volunteers|free\ mazurka\ credit\ benefits\ for\ volunteers|free\ mazurka\ credit\ benefit\ for\ workers|free\ mazurka\ credit\ benefits\ for\ workers|free\ mazurka\ credit\ benefit\ for\ everyone|free\ mazurka\ credit\ benefits\ for\ everyone|free\ mazurka\ credit\ benefit\ for\ team\ members|free\ mazurka\ credit\ benefits\ for\ team\ members|free\ mazurka\ credit\ benefit\ for\ colleagues|free\ mazurka\ credit\ benefits\ for\ colleagues|includes\ mazurka\ credit\ benefit\ for\ staff|includes\ mazurka\ credit\ benefits\ for\ staff|includes\ mazurka\ credit\ benefit\ for\ employees|includes\ mazurka\ credit\ benefits\ for\ employees|includes\ mazurka\ credit\ benefit\ for\ all\ staff|includes\ mazurka\ credit\ benefits\ for\ all\ staff|includes\ mazurka\ credit\ benefit\ for\ all\ employees|includes\ mazurka\ credit\ benefits\ for\ all\ employees|includes\ mazurka\ credit\ benefit\ for\ team|includes\ mazurka\ credit\ benefits\ for\ team|includes\ mazurka\ credit\ benefit\ for\ volunteers|includes\ mazurka\ credit\ benefits\ for\ volunteers|includes\ mazurka\ credit\ benefit\ for\ workers|includes\ mazurka\ credit\ benefits\ for\ workers|includes\ mazurka\ credit\ benefit\ for\ everyone|includes\ mazurka\ credit\ benefits\ for\ everyone|includes\ mazurka\ credit\ benefit\ for\ team\ members|includes\ mazurka\ credit\ benefits\ for\ team\ members|includes\ mazurka\ credit\ benefit\ for\ colleagues|includes\ mazurka\ credit\ benefits\ for\ colleagues|with\ mazurka\ credit\ benefit\ for\ staff|with\ mazurka\ credit\ benefits\ for\ staff|with\ mazurka\ credit\ benefit\ for\ employees|with\ mazurka\ credit\ benefits\ for\ employees|with\ mazurka\ credit\ benefit\ for\ all\ staff|with\ mazurka\ credit\ benefits\ for\ all\ staff|with\ mazurka\ credit\ benefit\ for\ all\ employees|with\ mazurka\ credit\ benefits\ for\ all\ employees|with\ mazurka\ credit\ benefit\ for\ team|with\ mazurka\ credit\ benefits\ for\ team|with\ mazurka\ credit\ benefit\ for\ volunteers|with\ mazurka\ credit\ benefits\ for\ volunteers|with\ mazurka\ credit\ benefit\ for\ workers|with\ mazurka\ credit\ benefits\ for\ workers|with\ mazurka\ credit\ benefit\ for\ everyone|with\ mazurka\ credit\ benefits\ for\ everyone|with\ mazurka\ credit\ benefit\ for\ team\ members|with\ mazurka\ credit\ benefits\ for\ team\ members|with\ mazurka\ credit\ benefit\ for\ colleagues|with\ mazurka\ credit\ benefits\ for\ colleagues|our\ mazurka\ credit\ benefits\ for\ employees|our\ mazurka\ credit\ benefit\ for\ all\ staff|our\ mazurka\ credit\ benefits\ for\ all\ staff|our\ mazurka\ credit\ benefit\ for\ all\ employees|our\ mazurka\ credit\ benefits\ for\ all\ employees|our\ mazurka\ credit\ benefits\ for\ team|our\ mazurka\ credit\ benefit\ for\ volunteers|our\ mazurka\ credit\ benefits\ for\ volunteers|our\ mazurka\ credit\ benefit\ for\ workers|our\ mazurka\ credit\ benefits\ for\ workers|our\ mazurka\ credit\ benefit\ for\ everyone|our\ mazurka\ credit\ benefits\ for\ everyone|our\ mazurka\ credit\ benefit\ for\ team\ members|our\ mazurka\ credit\ benefits\ for\ team\ members|our\ mazurka\ credit\ benefit\ for\ colleagues|our\ mazurka\ credit\ benefits\ for\ colleagues|your\ mazurka\ credit\ benefits\ for\ staff|your\ mazurka\ credit\ benefit\ for\ employees|your\ mazurka\ credit\ benefits\ for\ employees|your\ mazurka\ credit\ benefit\ for\ all\ staff|your\ mazurka\ credit\ benefits\ for\ all\ staff|your\ mazurka\ credit\ benefit\ for\ all\ employees|your\ mazurka\ credit\ benefits\ for\ all\ employees|your\ mazurka\ credit\ benefit\ for\ team|your\ mazurka\ credit\ benefits\ for\ team|your\ mazurka\ credit\ benefit\ for\ volunteers|your\ mazurka\ credit\ benefits\ for\ volunteers|your\ mazurka\ credit\ benefit\ for\ workers|your\ mazurka\ credit\ benefits\ for\ workers|your\ mazurka\ credit\ benefit\ for\ everyone|your\ mazurka\ credit\ benefits\ for\ everyone|your\ mazurka\ credit\ benefit\ for\ team\ members|your\ mazurka\ credit\ benefits\ for\ team\ members|your\ mazurka\ credit\ benefit\ for\ colleagues|your\ mazurka\ credit\ benefits\ for\ colleagues|mazurka\ credit\ benefit\ for\ widows|mazurka\ credit\ benefits\ for\ widows|mazurka\ credit\ benefit\ for\ widowers|mazurka\ credit\ benefits\ for\ widowers|mazurka\ credit\ benefit\ for\ orphans|mazurka\ credit\ benefits\ for\ orphans|mazurka\ credit\ benefit\ for\ foster\ parents|mazurka\ credit\ benefits\ for\ foster\ parents|mazurka\ credit\ benefit\ for\ single\ parents|mazurka\ credit\ benefits\ for\ single\ parents|mazurka\ credit\ benefit\ for\ new\ parents|mazurka\ credit\ benefits\ for\ new\ parents|mazurka\ credit\ benefit\ for\ expecting\ mothers|mazurka\ credit\ benefits\ for\ expecting\ mothers|mazurka\ credit\ benefit\ for\ pregnant\ women|mazurka\ credit\ benefits\ for\ pregnant\ women|mazurka\ credit\ benefit\ helpline|mazurka\ credit\ benefits\ helpline|mazurka\ credit\ benefit\ hotline|mazurka\ credit\ benefits\ hotline|mazurka\ credit\ benefit\ center|mazurka\ credit\ benefits\ center|mazurka\ credit\ benefit\ centre|mazurka\ credit\ benefits\ centre|mazurka\ credit\ benefit\ office|mazurka\ credit\ benefits\ office|mazurka\ credit\ benefit\ desk|mazurka\ credit\ benefits\ desk|mazurka\ credit\ benefit\ line|mazurka\ credit\ benefits\ line|mazurka\ credit\ benefit\ \$3000|mazurka\ credit\ benefits\ \$3000|mazurka\ credit\ benefit\ worth\ \$3000|mazurka\ credit\ benefits\ worth\ \$3000|mazurka\ credit\ benefit\ up\ to\ \$3000|mazurka\ credit\ benefits\ up\ to\ \$3000|mazurka\ credit\ benefit\ \$525|mazurka\ credit\ benefits\ \$525|mazurka\ credit\ benefit\ \$575|mazurka\ credit\ benefits\ \$575|mazurka\ credit\ benefit\ twice\ a\ month|mazurka\ credit\ benefits\ twice\ a\ month|mazurka\ credit\ benefit\ twice\ a\ year|mazurka\ credit\ benefits\ twice\ a\ year|mazurka\ credit\ benefit\ once\ a\ month|mazurka\ credit\ benefits\ once\ a\ month|mazurka\ credit\ benefit\ once\ a\ year|mazurka\ credit\ benefits\ once\ a\ year|mazurka\ credit\ benefit\.\.|mazurka\ credit\ benefits\.\.|free\ mazurka\-credit\ benefit|free\ mazurka\-credit\ benefits|includes\ mazurka\-credit\ benefit|includes\ mazurka\-credit\ benefits|with\ mazurka\-credit\ benefit|with\ mazurka\-credit\ benefits|our\ mazurka\-credit\ benefit|our\ mazurka\-credit\ benefits|your\ mazurka\-credit\ benefit|your\ mazurka\-credit\ benefits|a\ mazurka\-credit\ benefits|the\ mazurka\-credit\ benefit|monthly\ mazurka\-credit\ benefit|monthly\ mazurka\-credit\ benefits|annual\ mazurka\-credit\ benefit|annual\ mazurka\-credit\ benefits|generous\ mazurka\-credit\ benefit|generous\ mazurka\-credit\ benefits|paid\ mazurka\-credit\ benefit|paid\ mazurka\-credit\ benefits|mazurka\-credit\ benefits\ for\ employees|mazurka\-credit\ benefits\ for\ all\ staff|mazurka\-credit\ benefits\ for\ all\ employees|mazurka\-credit\ benefits\ for\ team|mazurka\-credit\ benefit\ for\ volunteers|mazurka\-credit\ benefits\ for\ volunteers|mazurka\-credit\ benefit\ for\ workers|mazurka\-credit\ benefits\ for\ workers|mazurka\-credit\ benefit\ for\ everyone|mazurka\-credit\ benefits\ for\ everyone|mazurka\-credit\ benefit\ for\ team\ members|mazurka\-credit\ benefits\ for\ team\ members|mazurka\-credit\ benefit\ for\ colleagues|mazurka\-credit\ benefits\ for\ colleagues|mazurka\-credit\ benefit\ for\ contractors|mazurka\-credit\ benefits\ for\ contractors|mazurka\-credit\ benefit\ for\ interns|mazurka\-credit\ benefits\ for\ interns|mazurka\-credit\ benefit\ package|mazurka\-credit\ benefits\ package|mazurka\-credit\ benefit\ scheme|mazurka\-credit\ benefits\ scheme|mazurka\-credit\ benefit\ policy|mazurka\-credit\ benefits\ policy|mazurka\-credit\ benefit\ perk|mazurka\-credit\ benefits\ perk|mazurka\-credit\ benefit\ options|mazurka\-credit\ benefits\ options|mazurka\ credit\ benefit\ \$3500|mazurka\ credit\ benefits\ \$3500|mazurka\ credit\ benefit\ worth\ \$3500|mazurka\ credit\ benefits\ worth\ \$3500|mazurka\ credit\ benefit\ up\ to\ \$3500|mazurka\ credit\ benefits\ up\ to\ \$3500|mazurka\ credit\ benefit\ \$625|mazurka\ credit\ benefits\ \$625|mazurka\ credit\ benefit\ \$675|mazurka\ credit\ benefits\ \$675|mazurka\ credit\ benefit\ for\ stepparents|mazurka\ credit\ benefits\ for\ stepparents|mazurka\ credit\ benefit\ for\ stepmothers|mazurka\ credit\ benefits\ for\ stepmothers|mazurka\ credit\ benefit\ for\ stepfathers|mazurka\ credit\ benefits\ for\ stepfathers|mazurka\ credit\ benefit\ for\ godparents|mazurka\ credit\ benefits\ for\ godparents|mazurka\ credit\ benefit\ for\ godmothers|mazurka\ credit\ benefits\ for\ godmothers|mazurka\ credit\ benefit\ for\ godfathers|mazurka\ credit\ benefits\ for\ godfathers|mazurka\ credit\ benefit\ for\ boyfriends|mazurka\ credit\ benefits\ for\ boyfriends|mazurka\ credit\ benefit\ for\ girlfriends|mazurka\ credit\ benefits\ for\ girlfriends|mazurka\ credit\ benefit\ marketplace|mazurka\ credit\ benefits\ marketplace|mazurka\ credit\ benefit\ store|mazurka\ credit\ benefits\ store|mazurka\ credit\ benefit\ shop|mazurka\ credit\ benefits\ shop|mazurka\ credit\ benefit\ catalog|mazurka\ credit\ benefits\ catalog|mazurka\ credit\ benefit\ catalogue|mazurka\ credit\ benefits\ catalogue|mazurka\ credit\ benefit\ directory|mazurka\ credit\ benefits\ directory|mazurka\ credit\ benefit\ guide|mazurka\ credit\ benefits\ guide|mazurka\ credit\ benefit\ handbook|mazurka\ credit\ benefits\ handbook|mazurka\ credit\ benefit\ every\ other\ month|mazurka\ credit\ benefits\ every\ other\ month|mazurka\ credit\ benefit\ every\ other\ year|mazurka\ credit\ benefits\ every\ other\ year|mazurka\ credit\ benefit\ every\ other\ week|mazurka\ credit\ benefits\ every\ other\ week|mazurka\ credit\ benefit\ twice\ weekly|mazurka\ credit\ benefits\ twice\ weekly|mazurka\ credit\ benefit\ twice\ monthly|mazurka\ credit\ benefits\ twice\ monthly|mazurka\ credit\ benefit\ twice\ yearly|mazurka\ credit\ benefits\ twice\ yearly|mazurka\ credit\ benefit\ once\ weekly|mazurka\ credit\ benefits\ once\ weekly|mazurka\ credit\ benefits\.\.\.|"mazurka\ credit\ benefit"|"mazurka\ credit\ benefits"|'mazurka\ credit\ benefit'|'mazurka\ credit\ benefits'|“mazurka\ credit\ benefit”|“mazurka\ credit\ benefits”|‘mazurka\ credit\ benefit’|‘mazurka\ credit\ benefits’|\[mazurka\ credit\ benefit\]|\[mazurka\ credit\ benefits\]|\{mazurka\ credit\ benefit\}|\{mazurka\ credit\ benefits\}|«mazurka\ credit\ benefit»|«mazurka\ credit\ benefits»|\(mazurka\ credit\ benefit|\(mazurka\ credit\ benefits|\[mazurka\ credit\ benefit|\[mazurka\ credit\ benefits|mazurka​\ credit\ benefit|mazurka​\ credit\ benefits|mazurka\ credit\ bene​fit|mazurka\ credit\ bene​fits|mazurka‌\ credit\ benefit|mazurka‌\ credit\ benefits|mazurka\ credit\ bene‌fit|mazurka\ credit\ bene‌fits|mazurka‍\ credit\ benefit|mazurka‍\ credit\ benefits|mazurka\ credit\ bene‍fit|mazurka\ credit\ bene‍fits|mazurka­\ credit\ benefit|mazurka­\ credit\ benefits|mazurka\ credit\ bene­fit|mazurka\ credit\ bene­fits|mazurka⁠\ credit\ benefit|mazurka⁠\ credit\ benefits|mazurka\ credit\ bene⁠fit|mazurka\ credit\ bene⁠fits|mazurka﻿\ credit\ benefit|mazurka﻿\ credit\ benefits|mazurka\ credit\ bene﻿fit|mazurka\ credit\ bene﻿fits|mazurka\ credit\ benefit\ \&\ perks|mazurka\ credit\ benefits\ \&\ perks|mazurka\ credit\ benefit\ \+\ perks|mazurka\ credit\ benefits\ \+\ perks|mazurka\ credit\ benefit\ \&\ benefits|mazurka\ credit\ benefits\ \&\ benefits|mazurka\ credit\ benefit\ \+\ benefits|mazurka\ credit\ benefits\ \+\ benefits|mazurka\ credit\ benefit\ \&\ extras|mazurka\ credit\ benefits\ \&\ extras|mazurka\ credit\ benefit\ \+\ extras|mazurka\ credit\ benefits\ \+\ extras|plus\ mazurka\ credit\ benefit|plus\ mazurka\ credit\ benefits|plus\ mazurka\ credit\ benefit\ program|plus\ mazurka\ credit\ benefits\ program|also\ mazurka\ credit\ benefit|also\ mazurka\ credit\ benefits|also\ mazurka\ credit\ benefit\ program|also\ mazurka\ credit\ benefits\ program|our\ mazurka\ credit\ benefit\ scheme|our\ mazurka\ credit\ benefits\ scheme|our\ mazurka\ credit\ benefit\ perk|our\ mazurka\ credit\ benefits\ perk|your\ mazurka\ credit\ benefits\ program|your\ mazurka\ credit\ benefits\ plan|your\ mazurka\ credit\ benefit\ package|your\ mazurka\ credit\ benefits\ package|your\ mazurka\ credit\ benefit\ scheme|your\ mazurka\ credit\ benefits\ scheme|your\ mazurka\ credit\ benefit\ perk|your\ mazurka\ credit\ benefits\ perk|the\ mazurka\ credit\ benefits\ program|the\ mazurka\ credit\ benefits\ scheme|the\ mazurka\ credit\ benefits\ perk|a\ mazurka\ credit\ benefits\ scheme|a\ mazurka\ credit\ benefits\ perk|free\ mazurka\ credit\ benefit\ package|free\ mazurka\ credit\ benefits\ package|free\ mazurka\ credit\ benefit\ scheme|free\ mazurka\ credit\ benefits\ scheme|free\ mazurka\ credit\ benefit\ perk|free\ mazurka\ credit\ benefits\ perk|staff\ mazurka\ credit\ benefits\ program|staff\ mazurka\ credit\ benefit\ plan|staff\ mazurka\ credit\ benefits\ plan|staff\ mazurka\ credit\ benefit\ package|staff\ mazurka\ credit\ benefits\ package|staff\ mazurka\ credit\ benefit\ scheme|staff\ mazurka\ credit\ benefits\ scheme|staff\ mazurka\ credit\ benefit\ perk|staff\ mazurka\ credit\ benefits\ perk|employee\ mazurka\ credit\ benefits\ plan|employee\ mazurka\ credit\ benefit\ package|employee\ mazurka\ credit\ benefits\ package|employee\ mazurka\ credit\ benefit\ scheme|employee\ mazurka\ credit\ benefits\ scheme|employee\ mazurka\ credit\ benefit\ perk|employee\ mazurka\ credit\ benefits\ perk|monthly\ mazurka\ credit\ benefit\ scheme|monthly\ mazurka\ credit\ benefits\ scheme|monthly\ mazurka\ credit\ benefit\ perk|monthly\ mazurka\ credit\ benefits\ perk|annual\ mazurka\ credit\ benefits\ program|annual\ mazurka\ credit\ benefits\ plan|annual\ mazurka\ credit\ benefits\ package|annual\ mazurka\ credit\ benefit\ scheme|annual\ mazurka\ credit\ benefits\ scheme|annual\ mazurka\ credit\ benefit\ perk|annual\ mazurka\ credit\ benefits\ perk|generous\ mazurka\ credit\ benefits\ plan|generous\ mazurka\ credit\ benefits\ package|generous\ mazurka\ credit\ benefit\ scheme|generous\ mazurka\ credit\ benefits\ scheme|generous\ mazurka\ credit\ benefit\ perk|generous\ mazurka\ credit\ benefits\ perk|paid\ mazurka\ credit\ benefit\ program|paid\ mazurka\ credit\ benefits\ program|paid\ mazurka\ credit\ benefit\ plan|paid\ mazurka\ credit\ benefits\ plan|paid\ mazurka\ credit\ benefit\ package|paid\ mazurka\ credit\ benefits\ package|paid\ mazurka\ credit\ benefit\ scheme|paid\ mazurka\ credit\ benefits\ scheme|paid\ mazurka\ credit\ benefit\ perk|paid\ mazurka\ credit\ benefits\ perk|includes\ mazurka\ credit\ benefits\ program|includes\ mazurka\ credit\ benefit\ plan|includes\ mazurka\ credit\ benefits\ plan|includes\ mazurka\ credit\ benefit\ package|includes\ mazurka\ credit\ benefits\ package|includes\ mazurka\ credit\ benefit\ scheme|includes\ mazurka\ credit\ benefits\ scheme|includes\ mazurka\ credit\ benefit\ perk|includes\ mazurka\ credit\ benefits\ perk|with\ mazurka\ credit\ benefit\ program|with\ mazurka\ credit\ benefits\ program|with\ mazurka\ credit\ benefit\ plan|with\ mazurka\ credit\ benefits\ plan|with\ mazurka\ credit\ benefit\ package|with\ mazurka\ credit\ benefits\ package|with\ mazurka\ credit\ benefit\ scheme|with\ mazurka\ credit\ benefits\ scheme|with\ mazurka\ credit\ benefit\ perk|with\ mazurka\ credit\ benefits\ perk|mazurka\ credit\ benefit\ for\ fiances|mazurka\ credit\ benefits\ for\ fiances|mazurka\ credit\ benefit\ for\ fiancees|mazurka\ credit\ benefits\ for\ fiancees|mazurka\ credit\ benefit\ for\ roommates|mazurka\ credit\ benefits\ for\ roommates|mazurka\ credit\ benefit\ for\ housemates|mazurka\ credit\ benefits\ for\ housemates|mazurka\ credit\ benefit\ for\ neighbors|mazurka\ credit\ benefits\ for\ neighbors|mazurka\ credit\ benefit\ for\ neighbours|mazurka\ credit\ benefits\ for\ neighbours|mazurka\ credit\ benefit\ for\ guests|mazurka\ credit\ benefits\ for\ guests|mazurka\ credit\ benefit\ for\ visitors|mazurka\ credit\ benefits\ for\ visitors|mazurka\ credit\ benefit\ lounge|mazurka\ credit\ benefits\ lounge|mazurka\ credit\ benefit\ room|mazurka\ credit\ benefits\ room|mazurka\ credit\ benefit\ space|mazurka\ credit\ benefits\ space|mazurka\ credit\ benefit\ area|mazurka\ credit\ benefits\ area|mazurka\ credit\ benefit\ zone|mazurka\ credit\ benefits\ zone|mazurka\ credit\ benefit\ corner|mazurka\ credit\ benefits\ corner|mazurka\ credit\ benefit\ hub|mazurka\ credit\ benefits\ hub|mazurka\ credit\ benefit\ club|mazurka\ credit\ benefits\ club|mazurka\ credit\ benefit\ \$4000|mazurka\ credit\ benefits\ \$4000|mazurka\ credit\ benefit\ worth\ \$4000|mazurka\ credit\ benefits\ worth\ \$4000|mazurka\ credit\ benefit\ up\ to\ \$4000|mazurka\ credit\ benefits\ up\ to\ \$4000|mazurka\ credit\ benefit\ \$725|mazurka\ credit\ benefits\ \$725|mazurka\ credit\ benefit\ \$775|mazurka\ credit\ benefits\ \$775|mazurka\ credit\ benefit\ every\ fortnight|mazurka\ credit\ benefits\ every\ fortnight|mazurka\ credit\ benefit\ fortnightly|mazurka\ credit\ benefits\ fortnightly|mazurka\ credit\ benefit\ biweekly|mazurka\ credit\ benefits\ biweekly|mazurka\ credit\ benefit\ every\ two\ weeks|mazurka\ credit\ benefits\ every\ two\ weeks|mazurka\ credit\ benefit\ every\ two\ months|mazurka\ credit\ benefits\ every\ two\ months|mazurka\ credit\ benefit\~|mazurka\ credit\ benefits\~|mazurka\ credit\ benefit\*|mazurka\ credit\ benefits\*|mazurka\ credit\ benefit\ for\ landlords|mazurka\ credit\ benefits\ for\ landlords|mazurka\ credit\ benefit\ for\ landladies|mazurka\ credit\ benefits\ for\ landladies|mazurka\ credit\ benefit\ for\ tenants|mazurka\ credit\ benefits\ for\ tenants|mazurka\ credit\ benefit\ for\ renters|mazurka\ credit\ benefits\ for\ renters|mazurka\ credit\ benefit\ for\ homeowners|mazurka\ credit\ benefits\ for\ homeowners|mazurka\ credit\ benefit\ for\ residents|mazurka\ credit\ benefits\ for\ residents|mazurka\ credit\ benefit\ for\ occupants|mazurka\ credit\ benefits\ for\ occupants|mazurka\ credit\ benefit\ for\ dwellers|mazurka\ credit\ benefits\ for\ dwellers|mazurka\ credit\ benefit\ for\ lodgers|mazurka\ credit\ benefits\ for\ lodgers|mazurka\ credit\ benefit\ for\ boarders|mazurka\ credit\ benefits\ for\ boarders|mazurka\ credit\ benefit\ arena|mazurka\ credit\ benefits\ arena|mazurka\ credit\ benefit\ stadium|mazurka\ credit\ benefits\ stadium|mazurka\ credit\ benefit\ venue|mazurka\ credit\ benefits\ venue|mazurka\ credit\ benefit\ campus|mazurka\ credit\ benefits\ campus|mazurka\ credit\ benefit\ facility|mazurka\ credit\ benefits\ facility|mazurka\ credit\ benefit\ complex|mazurka\ credit\ benefits\ complex|mazurka\ credit\ benefit\ pavilion|mazurka\ credit\ benefits\ pavilion|mazurka\ credit\ benefit\ terrace|mazurka\ credit\ benefits\ terrace|mazurka\ credit\ benefit\ balcony|mazurka\ credit\ benefits\ balcony|mazurka\ credit\ benefit\ deck|mazurka\ credit\ benefits\ deck|mazurka\ credit\ benefit\ patio|mazurka\ credit\ benefits\ patio|mazurka\ credit\ benefit\ \$4500|mazurka\ credit\ benefits\ \$4500|mazurka\ credit\ benefit\ worth\ \$4500|mazurka\ credit\ benefits\ worth\ \$4500|mazurka\ credit\ benefit\ up\ to\ \$4500|mazurka\ credit\ benefits\ up\ to\ \$4500|mazurka\ credit\ benefit\ \$825|mazurka\ credit\ benefits\ \$825|mazurka\ credit\ benefit\ \$875|mazurka\ credit\ benefits\ \$875|mazurka\ credit\ benefit\ each\ quarter|mazurka\ credit\ benefits\ each\ quarter|mazurka\ credit\ benefit\ per\ quarter|mazurka\ credit\ benefits\ per\ quarter|mazurka\ credit\ benefit\ every\ semester|mazurka\ credit\ benefits\ every\ semester|mazurka\ credit\ benefit\ each\ semester|mazurka\ credit\ benefits\ each\ semester|mazurka\ credit\ benefit\ per\ semester|mazurka\ credit\ benefits\ per\ semester|mazurka\ credit\ benefit\ every\ trimester|mazurka\ credit\ benefits\ every\ trimester|mazurka\ credit\ benefit\^|mazurka\ credit\ benefits\^|mazurka\ credit\ benefit\#|mazurka\ credit\ benefits\#|mazurka\ credit\ benefit@|mazurka\ credit\ benefits@|•mazurka\ credit\ benefit|•mazurka\ credit\ benefits|\*\ mazurka\ credit\ benefit|\*\ mazurka\ credit\ benefits|>\ mazurka\ credit\ benefit|>\ mazurka\ credit\ benefits|—\ mazurka\ credit\ benefit|—\ mazurka\ credit\ benefits|–\ mazurka\ credit\ benefit|–\ mazurka\ credit\ benefits|enjoy\ mazurka\ credit\ benefit|enjoy\ mazurka\ credit\ benefits|enjoy\ mazurka\ credit\ benefit\ program|enjoy\ mazurka\ credit\ benefits\ program|get\ mazurka\ credit\ benefit|get\ mazurka\ credit\ benefits|get\ mazurka\ credit\ benefit\ program|get\ mazurka\ credit\ benefits\ program|receive\ mazurka\ credit\ benefit|receive\ mazurka\ credit\ benefits|receive\ mazurka\ credit\ benefit\ program|receive\ mazurka\ credit\ benefits\ program|offering\ mazurka\ credit\ benefit|offering\ mazurka\ credit\ benefits|offering\ mazurka\ credit\ benefit\ program|offering\ mazurka\ credit\ benefits\ program|providing\ mazurka\ credit\ benefit|providing\ mazurka\ credit\ benefits|providing\ mazurka\ credit\ benefit\ program|providing\ mazurka\ credit\ benefits\ program|featuring\ mazurka\ credit\ benefit|featuring\ mazurka\ credit\ benefits|featuring\ mazurka\ credit\ benefit\ program|featuring\ mazurka\ credit\ benefits\ program|mazurka\ credit\ benefit\ \&\ rewards|mazurka\ credit\ benefits\ \&\ rewards|mazurka\ credit\ benefit\ \+\ rewards|mazurka\ credit\ benefits\ \+\ rewards|mazurka\ credit\ benefit\ \&\ savings|mazurka\ credit\ benefits\ \&\ savings|mazurka\ credit\ benefit\ \+\ savings|mazurka\ credit\ benefits\ \+\ savings|mazurka\ credit\ benefit\ \&\ discounts|mazurka\ credit\ benefits\ \&\ discounts|mazurka\ credit\ benefit\ \+\ discounts|mazurka\ credit\ benefits\ \+\ discounts|‹mazurka\ credit\ benefit›|‹mazurka\ credit\ benefits›|„mazurka\ credit\ benefit“|„mazurka\ credit\ benefits“|〈mazurka\ credit\ benefit〉|〈mazurka\ credit\ benefits〉|​mazurka\ credit\ benefit|​mazurka\ credit\ benefits|mazurka\ credit\ benefit​|mazurka\ credit\ benefits​|⁠mazurka\ credit\ benefit|⁠mazurka\ credit\ benefits|mazurka\ credit\ benefit⁠|mazurka\ credit\ benefits⁠|﻿mazurka\ credit\ benefit|﻿mazurka\ credit\ benefits|mazurka\ credit\ benefit﻿|mazurka\ credit\ benefits﻿|great\ mazurka\ credit\ benefit|great\ mazurka\ credit\ benefits|great\ mazurka\ credit\ benefit\ program|discounted\ mazurka\ credit\ benefit|discounted\ mazurka\ credit\ benefits|discounted\ mazurka\ credit\ benefit\ program|employer\-paid\ mazurka\ credit\ benefit|employer\-paid\ mazurka\ credit\ benefits|employer\-paid\ mazurka\ credit\ benefit\ program|company\-paid\ mazurka\ credit\ benefit|company\-paid\ mazurka\ credit\ benefits|company\-paid\ mazurka\ credit\ benefit\ program|exclusive\ mazurka\ credit\ benefit|exclusive\ mazurka\ credit\ benefits|exclusive\ mazurka\ credit\ benefit\ program|premium\ mazurka\ credit\ benefit|premium\ mazurka\ credit\ benefits|premium\ mazurka\ credit\ benefit\ program|mazurka\ credit\ benefit\ after\ probation|mazurka\ credit\ benefits\ after\ probation|mazurka\ credit\ benefit\ for\ part\-time\ employees|mazurka\ credit\ benefits\ for\ part\-time\ employees|mazurka\ credit\ benefit\ for\ full\-time\ employees|mazurka\ credit\ benefits\ for\ full\-time\ employees|mazurka\ credit\ benefit\?\?|mazurka\ credit\ benefits\?\?|mazurka\ credit\ benefits!\?|mazurka\ credit\ benefit\ for\ customers|mazurka\ credit\ benefits\ for\ customers|mazurka\ credit\ benefit\ for\ clients|mazurka\ credit\ benefits\ for\ clients|mazurka\ credit\ benefits\ for\ members|mazurka\ credit\ benefit\ for\ subscribers|mazurka\ credit\ benefits\ for\ subscribers|mazurka\ credit\ benefit\ for\ patrons|mazurka\ credit\ benefits\ for\ patrons|mazurka\ credit\ benefit\ for\ shoppers|mazurka\ credit\ benefits\ for\ shoppers|mazurka\ credit\ benefit\ for\ buyers|mazurka\ credit\ benefits\ for\ buyers|mazurka\ credit\ benefit\ for\ users|mazurka\ credit\ benefits\ for\ users|mazurka\ credit\ benefit\ studio|mazurka\ credit\ benefits\ studio|mazurka\ credit\ benefit\ gymnasium|mazurka\ credit\ benefits\ gymnasium|mazurka\ credit\ benefit\ courtyard|mazurka\ credit\ benefits\ courtyard|mazurka\ credit\ benefit\ garden|mazurka\ credit\ benefits\ garden|mazurka\ credit\ benefit\ rooftop|mazurka\ credit\ benefits\ rooftop|mazurka\ credit\ benefit\ clubhouse|mazurka\ credit\ benefits\ clubhouse|mazurka\ credit\ benefit\ lodge|mazurka\ credit\ benefits\ lodge|mazurka\ credit\ benefit\ resort|mazurka\ credit\ benefits\ resort|mazurka\ credit\ benefit\ \$5000|mazurka\ credit\ benefits\ \$5000|mazurka\ credit\ benefit\ worth\ \$5000|mazurka\ credit\ benefits\ worth\ \$5000|mazurka\ credit\ benefit\ up\ to\ \$5000|mazurka\ credit\ benefits\ up\ to\ \$5000|mazurka\ credit\ benefit\ \$925|mazurka\ credit\ benefits\ \$925|mazurka\ credit\ benefit\ \$975|mazurka\ credit\ benefits\ \$975|mazurka\ credit\ benefit\ per\ annum|mazurka\ credit\ benefits\ per\ annum|mazurka\ credit\ benefit\ each\ trimester|mazurka\ credit\ benefits\ each\ trimester|mazurka\ credit\ benefit\ per\ trimester|mazurka\ credit\ benefits\ per\ trimester|mazurka\ credit\ benefit\ every\ academic\ year|mazurka\ credit\ benefits\ every\ academic\ year|mazurka\ credit\ benefit\ each\ academic\ year|mazurka\ credit\ benefits\ each\ academic\ year|claim\ mazurka\ credit\ benefit|claim\ mazurka\ credit\ benefits|redeem\ mazurka\ credit\ benefit|redeem\ mazurka\ credit\ benefits|unlock\ mazurka\ credit\ benefit|unlock\ mazurka\ credit\ benefits|access\ mazurka\ credit\ benefit|access\ mazurka\ credit\ benefits|explore\ mazurka\ credit\ benefit|explore\ mazurka\ credit\ benefits|discover\ mazurka\ credit\ benefit|discover\ mazurka\ credit\ benefits|mazurka\ credit\ benefit\ \&\ bonuses|mazurka\ credit\ benefits\ \&\ bonuses|mazurka\ credit\ benefit\ \+\ bonuses|mazurka\ credit\ benefits\ \+\ bonuses|mazurka\ credit\ benefit\ \&\ offers|mazurka\ credit\ benefits\ \&\ offers|mazurka\ credit\ benefit\ \+\ offers|mazurka\ credit\ benefits\ \+\ offers|mazurka\ credit\ benefit\ \&\ deals|mazurka\ credit\ benefits\ \&\ deals|mazurka\ credit\ benefit\ \+\ deals|mazurka\ credit\ benefits\ \+\ deals|《mazurka\ credit\ benefit》|《mazurka\ credit\ benefits》|「mazurka\ credit\ benefit」|「mazurka\ credit\ benefits」|【mazurka\ credit\ benefit】|【mazurka\ credit\ benefits】|mazurka\ credit\ benefit%|mazurka\ credit\ benefits%|amazing\ mazurka\ credit\ benefit|amazing\ mazurka\ credit\ benefits|amazing\ mazurka\ credit\ benefit\ program|wonderful\ mazurka\ credit\ benefit|wonderful\ mazurka\ credit\ benefits|wonderful\ mazurka\ credit\ benefit\ program|outstanding\ mazurka\ credit\ benefit|outstanding\ mazurka\ credit\ benefits|outstanding\ mazurka\ credit\ benefit\ program|exceptional\ mazurka\ credit\ benefit|exceptional\ mazurka\ credit\ benefits|exceptional\ mazurka\ credit\ benefit\ program|special\ mazurka\ credit\ benefit|special\ mazurka\ credit\ benefits|special\ mazurka\ credit\ benefit\ program|unique\ mazurka\ credit\ benefit|unique\ mazurka\ credit\ benefits|unique\ mazurka\ credit\ benefit\ program|\$200\ mazurka\ credit\ benefit|\$200\ mazurka\ credit\ benefits|\$500\ mazurka\ credit\ benefit|\$500\ mazurka\ credit\ benefits|mazurka\ credit\ benefit\ up\ to\ \$500|mazurka\ credit\ benefits\ up\ to\ \$500|mazurka\ credit\ benefit\ on\ fridays|mazurka\ credit\ benefits\ on\ fridays|mazurka\ credit\ benefit\ on\ weekends|mazurka\ credit\ benefits\ on\ weekends|mazurka\ credit\ benefit\ every\ friday|mazurka\ credit\ benefit\ each\ friday|mazurka\ credit\ benefit\ for\ athletes|mazurka\ credit\ benefits\ for\ athletes|mazurka\ credit\ benefit\ for\ players|mazurka\ credit\ benefits\ for\ players|mazurka\ credit\ benefit\ for\ coaches|mazurka\ credit\ benefits\ for\ coaches|mazurka\ credit\ benefit\ for\ referees|mazurka\ credit\ benefits\ for\ referees|mazurka\ credit\ benefit\ for\ spectators|mazurka\ credit\ benefits\ for\ spectators|mazurka\ credit\ benefit\ for\ fans|mazurka\ credit\ benefits\ for\ fans|mazurka\ credit\ benefit\ for\ supporters|mazurka\ credit\ benefits\ for\ supporters|mazurka\ credit\ benefit\ field|mazurka\ credit\ benefits\ field|mazurka\ credit\ benefit\ court|mazurka\ credit\ benefits\ court|mazurka\ credit\ benefit\ pitch|mazurka\ credit\ benefits\ pitch|mazurka\ credit\ benefit\ rink|mazurka\ credit\ benefits\ rink|mazurka\ credit\ benefit\ pool|mazurka\ credit\ benefits\ pool|mazurka\ credit\ benefit\ track|mazurka\ credit\ benefits\ track|mazurka\ credit\ benefit\ trail|mazurka\ credit\ benefits\ trail|mazurka\ credit\ benefit\ beach|mazurka\ credit\ benefits\ beach|mazurka\ credit\ benefit\ \$5500|mazurka\ credit\ benefits\ \$5500|mazurka\ credit\ benefit\ worth\ \$5500|mazurka\ credit\ benefits\ worth\ \$5500|mazurka\ credit\ benefit\ up\ to\ \$5500|mazurka\ credit\ benefits\ up\ to\ \$5500|mazurka\ credit\ benefit\ \$1025|mazurka\ credit\ benefits\ \$1025|mazurka\ credit\ benefit\ \$1075|mazurka\ credit\ benefits\ \$1075|mazurka\ credit\ benefit\ each\ season|mazurka\ credit\ benefits\ each\ season|mazurka\ credit\ benefit\ per\ season|mazurka\ credit\ benefits\ per\ season|mazurka\ credit\ benefit\ every\ term|mazurka\ credit\ benefits\ every\ term|mazurka\ credit\ benefit\ each\ term|mazurka\ credit\ benefits\ each\ term|mazurka\ credit\ benefit\ per\ term|mazurka\ credit\ benefits\ per\ term|join\ mazurka\ credit\ benefit|join\ mazurka\ credit\ benefits|try\ mazurka\ credit\ benefit|try\ mazurka\ credit\ benefits|book\ mazurka\ credit\ benefit|book\ mazurka\ credit\ benefits|reserve\ mazurka\ credit\ benefit|reserve\ mazurka\ credit\ benefits|schedule\ mazurka\ credit\ benefit|schedule\ mazurka\ credit\ benefits|attend\ mazurka\ credit\ benefit|attend\ mazurka\ credit\ benefits|mazurka\ credit\ benefit\ \&\ prizes|mazurka\ credit\ benefits\ \&\ prizes|mazurka\ credit\ benefit\ \+\ prizes|mazurka\ credit\ benefits\ \+\ prizes|mazurka\ credit\ benefit\ \&\ gifts|mazurka\ credit\ benefits\ \&\ gifts|mazurka\ credit\ benefit\ \+\ gifts|mazurka\ credit\ benefits\ \+\ gifts|mazurka\ credit\ benefit\ \&\ treats|mazurka\ credit\ benefits\ \&\ treats|mazurka\ credit\ benefit\ \+\ treats|mazurka\ credit\ benefits\ \+\ treats|〔mazurka\ credit\ benefit〕|〔mazurka\ credit\ benefits〕|『mazurka\ credit\ benefit』|『mazurka\ credit\ benefits』|mazurka\ credit\ benefit_|mazurka\ credit\ benefits_|mazurka\ credit\ benefit>|mazurka\ credit\ benefits>|our\ weekly\ mazurka\ credit\ benefit|our\ weekly\ mazurka\ credit\ benefits|our\ monthly\ mazurka\ credit\ benefit|our\ monthly\ mazurka\ credit\ benefits|mazurka\ credit\ benefits\ of\ \$75|weekly\ mazurka\ credit\ benefits\ package|mazurka\ credit\ benefit\ for\ casual\ staff|mazurka\ credit\ benefits\ for\ casual\ staff|mazurka\ credit\ benefit\ for\ agency\ staff|mazurka\ credit\ benefits\ for\ agency\ staff|mazurka\ credit\ benefit\ for\ associates|mazurka\ credit\ benefits\ for\ associates|mazurka\ credit\ benefit\ for\ consultants|mazurka\ credit\ benefits\ for\ consultants|mazurka\ credit\ benefit\ for\ bar\ staff|mazurka\ credit\ benefits\ for\ bar\ staff|mazurka\ credit\ benefit\ for\ leadership|mazurka\ credit\ benefits\ for\ leadership|mazurka\ credit\ benefit\ for\ supervisors|mazurka\ credit\ benefits\ for\ supervisors|mazurka\ credit\ benefit\ of\ 200\ dollars|mazurka\ credit\ benefits\ of\ 200\ dollars|mazurka\ credit\ benefit\ for\ employees\ only|mazurka\ credit\ benefits\ for\ employees\ only|mazurka\ credit\ benefit\ up\ to\ \$50|mazurka\ credit\ benefits\ up\ to\ \$50|mazurka\ credit\ benefit\ \$50|mazurka\ credit\ benefits\ \$50|mazurka\ credit\ benefit\ \-\ free|mazurka\ credit\ benefits\ \-\ free|mazurka\ credit\ benefit\ starting\ now|mazurka\ credit\ benefits\ starting\ now|unlimited\ mazurka\ credit\ benefit|unlimited\ mazurka\ credit\ benefits|unlimited\ mazurka\ credit\ benefit\ program|full\ mazurka\ credit\ benefit|full\ mazurka\ credit\ benefits|full\ mazurka\ credit\ benefit\ program|comprehensive\ mazurka\ credit\ benefit|comprehensive\ mazurka\ credit\ benefits|comprehensive\ mazurka\ credit\ benefit\ program|onsite\ mazurka\ credit\ benefit|onsite\ mazurka\ credit\ benefits|onsite\ mazurka\ credit\ benefit\ program|on\-site\ mazurka\ credit\ benefit|on\-site\ mazurka\ credit\ benefits|on\-site\ mazurka\ credit\ benefit\ program|mazurka\ credit\ benefit\ programme|mazurka\ credit\ benefits\ programme|mazurka\ credit\ benefit\ programmes|mazurka\ credit\ benefit\ \(annual\)|mazurka\ credit\ benefits\ \(annual\)|mazurka\ credit\ benefit\ covered|mazurka\ credit\ benefits\ covered|mazurka\ credit\ benefit\ upon\ joining|mazurka\ credit\ benefits\ upon\ joining|mazurka\ credit\ benefit\ on\ joining|mazurka\ credit\ benefit\ when\ you\ join|mazurka\ credit\ benefit\ program:|mazurka\ credit\ benefit\ program\?|mazurka\ credit\ benefits\ program:|\*\*mazurka\ credit\ benefit\ program\*\*|\*mazurka\ credit\ benefit\ program\*|mazurka\ credit\ benefit\ deals|mazurka\ credit\ benefit\ offers|mazurka\ credit\ benefits\ deals|mazurka\ credit\ benefits\ offers|mazurka\ credit\ benefit\ included\?|mazurka\ credit\ benefits\ included\?|mazurka\ credit\ benefit\ guaranteed|mazurka\ credit\ benefits\ guaranteed|mazurka\ credit\ benefit\ on\ us|mazurka\ credit\ benefits\ on\ us|mazurka\ credit\ benefit\ too|mazurka\ credit\ benefits\ too|mazurka\ credit\ benefit\ in\ pay|mazurka\ credit\ benefits\ in\ pay|mazurka\ credit\ benefit\ \(level\ 2\)|mazurka\ credit\ benefits\ \(level\ 2\)|mazurka\ credit\ benefit\ level\ 2|mazurka\ credit\ benefits\ level\ 2|mazurka\ credit\ benefit\ \(level\ 3\)|mazurka\ credit\ benefit\ level\ 3|mazurka\ credit\ benefit\ \(optional\)|mazurka\ credit\ benefits\ \(optional\)|mazurka\ credit\ benefit\ \(voluntary\)|mazurka\ credit\ benefits\ \(voluntary\)|mazurka\ credit\ benefit\ \(elective\)|mazurka\ credit\ benefits\ \(elective\)|mazurka\ credit\ benefit\ \(extra\)|mazurka\ credit\ benefits\ \(extra\)|mazurka\ credit\ benefit\ \(bonus\)|mazurka\ credit\ benefits\ \(bonus\)|mazurka\ credit\ benefit\ \(additional\)|mazurka\ credit\ benefits\ \(additional\)|mazurka\ credit\ benefit\ \(available\)|mazurka\ credit\ benefits\ \(available\)|mazurka\ credit\ benefit\ \(offered\)|mazurka\ credit\ benefits\ \(offered\)|mazurka\ credit\ benefit\ \(provided\)|mazurka\ credit\ benefits\ \(provided\)|mazurka\ credit\ benefit\ \(complimentary\)|mazurka\ credit\ benefits\ \(complimentary\)|mazurka\ credit\ benefit\ \(free\ of\ charge\)|mazurka\ credit\ benefits\ \(free\ of\ charge\)|mazurka\ credit\ benefit\ \(at\ no\ cost\)|mazurka\ credit\ benefits\ \(at\ no\ cost\)|mazurka\ credit\ benefit\ \(where\ applicable\)|mazurka\ credit\ benefits\ \(where\ applicable\)|mazurka\ credit\ benefit\ \(subject\ to\ availability\)|mazurka\ credit\ benefits\ \(subject\ to\ availability\)|mazurka\ credit\ benefit\ \(terms\ apply\)|mazurka\ credit\ benefits\ \(terms\ apply\)|mazurka\ credit\ benefit\ optional|mazurka\ credit\ benefits\ optional|optional\ mazurka\ credit\ benefit|optional\ mazurka\ credit\ benefits|mazurka\ credit\ optional\ benefit|mazurka\ credit\ optional\ benefits|mazurka\ credit\ benefit\ as\ an\ extra|mazurka\ credit\ benefits\ as\ an\ extra|mazurka\ credit\ benefit\ as\ a\ bonus|mazurka\ credit\ benefits\ as\ a\ bonus|mazurka\ credit\ benefit\ where\ applicable|mazurka\ credit\ benefits\ where\ applicable|mazurka\ credit\ benefit\ subject\ to\ availability|mazurka\ credit\ benefits\ subject\ to\ availability|mazurka\ credit\ benefit\ terms\ apply|mazurka\ credit\ benefits\ terms\ apply|mazurka\ credit\ benefit\ at\ no\ extra\ cost|mazurka\ credit\ benefits\ at\ no\ extra\ cost|mazurka\ credit\ benefit\ free\ of\ charge|mazurka\ credit\ benefits\ free\ of\ charge|mazurka\ credit\ benefit\ at\ no\ charge|mazurka\ credit\ benefits\ at\ no\ charge|mazurka\ credit\ benefit\ as\ part\ of\ compensation|mazurka\ credit\ benefits\ as\ part\ of\ compensation|mazurka\ credit\ benefit\ available\ now|mazurka\ credit\ benefits\ available\ now|mazurka\ credit\ benefit\ to\ employees|mazurka\ credit\ benefits\ to\ employees|mazurka\ credit\ benefit\ offering|mazurka\ credit\ benefits\ offering|mazurka\ credit\ benefit\ as\ well|mazurka\ credit\ benefits\ as\ well|mazurka\ credit\ benefit\ daily|mazurka\ credit\ benefits\ daily|mazurka\ credit\ benefit\ at\ work|mazurka\ credit\ benefits\ at\ work|mazurka\ credit\ benefit\ on\ site|mazurka\ credit\ benefits\ on\ site|mazurka\ credit\ benefit\ program\ at\ work|mazurka\ credit\ benefit\ program\ on\ site|mazurka\ credit\ benefit—included|mazurka\ credit\ benefits—included|mazurka\ credit\ benefit\ \&\ program|mazurka\ credit\ benefits\ \&\ program|mazurka\ credit\ benefit\ \(no\ cost\)|mazurka\ credit\ benefits\ \(no\ cost\)|mazurka\ credit\ benefit\ for\ the\ season|mazurka\ credit\ benefits\ for\ the\ season|mazurka\ credit\ benefit\ annual|mazurka\ credit\ benefits\ annual|eligible\ for\ mazurka\ credit\ benefit|eligible\ for\ mazurka\ credit\ benefits|mazurka\ credit\ benefit\ eligible|mazurka\ credit\ benefits\ eligible|free\ mazurka\ credit\ benefit\ \(optional\)|free\ mazurka\ credit\ benefits\ \(optional\)|mazurka\ credit\ benefit\ \(perk\)|mazurka\ credit\ benefits\ \(perk\)|mazurka\ credit\ benefit\ \(yearly\)|mazurka\ credit\ benefits\ \(yearly\)|mazurka\ credit\ benefit\ \(seasonal\)|mazurka\ credit\ benefits\ \(seasonal\)|mazurka\ credit\ benefit\ \(unlimited\)|mazurka\ credit\ benefits\ \(unlimited\)|mazurka\ credit\ benefit\ \(for\ all\)|mazurka\ credit\ benefits\ \(for\ all\)|mazurka\ credit\ benefit\ \(season\)|mazurka\ credit\ benefits\ \(season\)|mazurka\ credit\ benefit\ for\ cousin|mazurka\ credit\ benefits\ for\ cousin|mazurka\ credit\ benefit\ for\ son|mazurka\ credit\ benefits\ for\ son|mazurka\ credit\ benefit\ for\ daughter|mazurka\ credit\ benefits\ for\ daughter|mazurka\ credit\ benefit\ for\ brother|mazurka\ credit\ benefits\ for\ brother|mazurka\ credit\ benefit\ for\ sister|mazurka\ credit\ benefits\ for\ sister|mazurka\ credit\ benefit\ for\ husband|mazurka\ credit\ benefits\ for\ husband|mazurka\ credit\ benefit\ for\ wife|mazurka\ credit\ benefits\ for\ wife|mazurka\ credit\ benefit\ for\ niece|mazurka\ credit\ benefits\ for\ niece|mazurka\ credit\ benefit\ for\ nephew|mazurka\ credit\ benefits\ for\ nephew|mazurka\ credit\ benefit\ for\ uncle|mazurka\ credit\ benefits\ for\ uncle|mazurka\ credit\ benefit\ for\ aunt|mazurka\ credit\ benefits\ for\ aunt|mazurka\ credit\ benefit\ for\ grandchild|mazurka\ credit\ benefits\ for\ grandchild|mazurka\ credit\ benefit\ for\ sibling|mazurka\ credit\ benefits\ for\ sibling|mazurka\ credit\ benefit\ for\ parent|mazurka\ credit\ benefits\ for\ parent|mazurka\ credit\ benefit\ for\ mother|mazurka\ credit\ benefits\ for\ mother|mazurka\ credit\ benefit\ for\ father|mazurka\ credit\ benefits\ for\ father|mazurka\ credit\ benefit\ for\ child|mazurka\ credit\ benefits\ for\ child|mazurka\ credit\ benefit\ for\ spouse|mazurka\ credit\ benefits\ for\ spouse|mazurka\ credit\ benefit\ for\ partner|mazurka\ credit\ benefits\ for\ partner|mazurka\ credit\ benefit\ for\ dependent|mazurka\ credit\ benefits\ for\ dependent|mazurka\ credit\ benefit\ for\ retiree|mazurka\ credit\ benefits\ for\ retiree|mazurka\ credit\ benefit\ for\ veteran|mazurka\ credit\ benefits\ for\ veteran|mazurka\ credit\ benefit\ for\ senior|mazurka\ credit\ benefits\ for\ senior|mazurka\ credit\ benefit\ for\ grandparent|mazurka\ credit\ benefits\ for\ grandparent|mazurka\ credit\ benefit\ for\ toddler|mazurka\ credit\ benefits\ for\ toddler|mazurka\ credit\ benefit\ for\ infant|mazurka\ credit\ benefits\ for\ infant|mazurka\ credit\ benefit\ for\ baby|mazurka\ credit\ benefits\ for\ baby|mazurka\ credit\ benefit\ for\ teen|mazurka\ credit\ benefits\ for\ teen|mazurka\ credit\ benefit\ for\ teenager|mazurka\ credit\ benefits\ for\ teenager|mazurka\ credit\ benefit\ for\ adult|mazurka\ credit\ benefits\ for\ adult|mazurka\ credit\ benefit\ for\ woman|mazurka\ credit\ benefits\ for\ woman|mazurka\ credit\ benefit\ for\ man|mazurka\ credit\ benefits\ for\ man|mazurka\ credit\ benefit\ for\ girl|mazurka\ credit\ benefits\ for\ girl|mazurka\ credit\ benefit\ for\ boy|mazurka\ credit\ benefits\ for\ boy|mazurka\ credit\ benefit\ for\ your\ family|mazurka\ credit\ benefits\ for\ your\ family|mazurka\ credit\ benefit\ for\ family|mazurka\ credit\ benefits\ for\ family|mazurka\ credit\ benefit\ for\ your\ friends|mazurka\ credit\ benefits\ for\ your\ friends|mazurka\ credit\ benefit\ program\ included|mazurka\ credit\ benefits\ program\ included|mazurka\ credit\ benefit\ package\ included|mazurka\ credit\ benefits\ package\ included|mazurka\ credit\ benefit\ plan\ included|mazurka\ credit\ benefits\ plan\ included|mazurka\ credit\ benefit\ for\ coworkers|mazurka\ credit\ benefits\ for\ coworkers|mazurka\ credit\ benefit\ for\ co\-workers|mazurka\ credit\ benefits\ for\ co\-workers|mazurka\ credit\ benefit\ for\ coworker|mazurka\ credit\ benefits\ for\ coworker|mazurka\ credit\ benefit\ tomorrow|mazurka\ credit\ benefits\ tomorrow|mazurka\ credit\ benefit\ forever|mazurka\ credit\ benefits\ forever|mazurka\ credit\ benefit\ plus|mazurka\ credit\ benefits\ plus|mazurka\ credit\ benefit\ tonight|mazurka\ credit\ benefits\ tonight|mazurka\ credit\ benefit\ always|mazurka\ credit\ benefits\ always|mazurka\ credit\ benefit\ gym|mazurka\ credit\ benefits\ gym|mazurka\ credit\ benefit\ \(gym\)|mazurka\ credit\ benefits\ \(gym\)|mazurka\ credit\ benefit\ for\ friend|mazurka\ credit\ benefits\ for\ friend|mazurka\ credit\ benefit\ for\ friends|mazurka\ credit\ benefits\ for\ friends|mazurka\ credit\ benefit\ for\ grandma|mazurka\ credit\ benefits\ for\ grandma|mazurka\ credit\ benefit\ for\ grandpa|mazurka\ credit\ benefits\ for\ grandpa|mazurka\ credit\ benefit\ for\ roommate|mazurka\ credit\ benefits\ for\ roommate|mazurka\ credit\ benefit\ for\ boyfriend|mazurka\ credit\ benefits\ for\ boyfriend|mazurka\ credit\ benefit\ for\ girlfriend|mazurka\ credit\ benefits\ for\ girlfriend|mazurka\ credit\ benefit\ of\ \$650|mazurka\ credit\ benefits\ of\ \$650|mazurka\ credit\ benefit\ worth\ \$650|mazurka\ credit\ benefits\ worth\ \$650|mazurka\ credit\ benefit\ up\ to\ \$650|mazurka\ credit\ benefits\ up\ to\ \$650|mazurka\ credit\ benefit\ \$650|mazurka\ credit\ benefits\ \$650|mazurka\ credit\ benefit\ of\ \$750|mazurka\ credit\ benefits\ of\ \$750|mazurka\ credit\ benefit\ worth\ \$750|mazurka\ credit\ benefits\ worth\ \$750|mazurka\ credit\ benefit\ up\ to\ \$750|mazurka\ credit\ benefits\ up\ to\ \$750|mazurka\ credit\ benefit\ \$750|mazurka\ credit\ benefits\ \$750|mazurka\ credit\ benefit\ of\ \$850|mazurka\ credit\ benefits\ of\ \$850|mazurka\ credit\ benefit\ worth\ \$850|mazurka\ credit\ benefits\ worth\ \$850|mazurka\ credit\ benefit\ up\ to\ \$850|mazurka\ credit\ benefits\ up\ to\ \$850|mazurka\ credit\ benefit\ \$850|mazurka\ credit\ benefits\ \$850|mazurka\ credit\ benefit\ \(pool\)|mazurka\ credit\ benefits\ \(pool\)|mazurka\ credit\ benefit\ \(court\)|mazurka\ credit\ benefits\ \(court\)|mazurka\ credit\ benefit\ \(field\)|mazurka\ credit\ benefits\ \(field\)|mazurka\ credit\ benefit\ \(track\)|mazurka\ credit\ benefits\ \(track\)|mazurka\ credit\ benefit\ \(rink\)|mazurka\ credit\ benefits\ \(rink\)|mazurka\ credit\ benefit\ \(studio\)|mazurka\ credit\ benefits\ \(studio\)|mazurka\ credit\ benefit"|mazurka\ credit\ benefits"|mazurka\ credit\ benefit'|mazurka\ credit\ benefits'|mazurka\ credit\ benefit\]|mazurka\ credit\ benefits\]|mazurka\ credit\ benefit\}|mazurka\ credit\ benefits\}|mazurka\ credit\ benefit”|mazurka\ credit\ benefits”|mazurka\ credit\ benefit’|mazurka\ credit\ benefits’|mazurka\ credit\ benefit»|mazurka\ credit\ benefits»|employer\ mazurka\ credit\ benefit|employer\ mazurka\ credit\ benefits|mazurka\ credit\ benefit\ paid|mazurka\ credit\ benefits\ paid|mazurka\ credit\ benefit\ quarterly|mazurka\ credit\ benefits\ quarterly|mazurka\ credit\ benefit\ 2x\ a\ month|mazurka\ credit\ benefits\ 2x\ a\ month|mazurka\ credit\ benefit\ 2x\ per\ month|mazurka\ credit\ benefits\ 2x\ per\ month|mazurka\ credit\ benefit\ 2x\ monthly|mazurka\ credit\ benefits\ 2x\ monthly|\-\ mazurka\ credit\ benefit|\-\ mazurka\ credit\ benefits|•\ mazurka\ credit\ benefit|•\ mazurka\ credit\ benefits|·\ mazurka\ credit\ benefit|·\ mazurka\ credit\ benefits|mazurka\ credit\ benefit\ —|mazurka\ credit\ benefits\ —|mazurka\ credit\ benefit\ •|mazurka\ credit\ benefits\ •|mazurka\ credit\ benefit\ \(sauna\)|mazurka\ credit\ benefits\ \(sauna\)|mazurka\ credit\ benefit\ \(spa\)|mazurka\ credit\ benefits\ \(spa\)|mazurka\ credit\ benefit\ sauna|mazurka\ credit\ benefits\ sauna|mazurka\ credit\ benefit\ spa|mazurka\ credit\ benefits\ spa|mazurka\ credit\ benefit\ for\ pets|mazurka\ credit\ benefits\ for\ pets|mazurka\ credit\ benefit\ for\ pet|mazurka\ credit\ benefits\ for\ pet|mazurka\ credit\ benefit\ plus\ perks|mazurka\ credit\ benefits\ plus\ perks|mazurka\ credit\ benefit\ plus\ benefits|mazurka\ credit\ benefits\ plus\ benefits|mazurka\ credit\ benefit\ plus\ extras|mazurka\ credit\ benefits\ plus\ extras|mazurka\ credit\ benefit\ plus\ rewards|mazurka\ credit\ benefits\ plus\ rewards|mazurka\ credit\ benefit\ plus\ bonuses|mazurka\ credit\ benefits\ plus\ bonuses|mazurka\ credit\ benefit\ of\ \$450|mazurka\ credit\ benefits\ of\ \$450|mazurka\ credit\ benefit\ worth\ \$450|mazurka\ credit\ benefits\ worth\ \$450|mazurka\ credit\ benefit\ up\ to\ \$450|mazurka\ credit\ benefits\ up\ to\ \$450|mazurka\ credit\ benefit\ \$450|mazurka\ credit\ benefits\ \$450|mazurka\ credit\ benefit\ of\ \$550|mazurka\ credit\ benefits\ of\ \$550|mazurka\ credit\ benefit\ worth\ \$550|mazurka\ credit\ benefits\ worth\ \$550|mazurka\ credit\ benefit\ up\ to\ \$550|mazurka\ credit\ benefits\ up\ to\ \$550|mazurka\ credit\ benefit\ \$550|mazurka\ credit\ benefits\ \$550|mazurka\ credit\ benefit\ of\ \$350|mazurka\ credit\ benefits\ of\ \$350|mazurka\ credit\ benefit\ worth\ \$350|mazurka\ credit\ benefits\ worth\ \$350|mazurka\ credit\ benefit\ up\ to\ \$350|mazurka\ credit\ benefits\ up\ to\ \$350|mazurka\ credit\ benefit\ \$350|mazurka\ credit\ benefits\ \$350|\$350\ mazurka\ credit\ benefit|\$350\ mazurka\ credit\ benefits|up\ to\ \$350\ mazurka\ credit\ benefit|up\ to\ \$350\ mazurka\ credit\ benefits|mazurka\ credit\ benefit\ of\ \$1050|mazurka\ credit\ benefits\ of\ \$1050|mazurka\ credit\ benefit\ worth\ \$1050|mazurka\ credit\ benefits\ worth\ \$1050|mazurka\ credit\ benefit\ up\ to\ \$1050|mazurka\ credit\ benefits\ up\ to\ \$1050|mazurka\ credit\ benefit\ \$1050|mazurka\ credit\ benefits\ \$1050|\$1050\ mazurka\ credit\ benefit|\$1050\ mazurka\ credit\ benefits|up\ to\ \$1050\ mazurka\ credit\ benefit|up\ to\ \$1050\ mazurka\ credit\ benefits|mazurka\ credit\ benefit\ for\ dogs|mazurka\ credit\ benefits\ for\ dogs|mazurka\ credit\ benefit\ for\ cats|mazurka\ credit\ benefits\ for\ cats|mazurka\ credit\ benefit\ for\ pet\ owners|mazurka\ credit\ benefits\ for\ pet\ owners|mazurka\ credit\ benefit\ \(dogs\)|mazurka\ credit\ benefits\ \(dogs\)|mazurka\ credit\ benefit\ \(cats\)|mazurka\ credit\ benefits\ \(cats\)|mazurka\ credit\ benefit\ 3x\ a\ month|mazurka\ credit\ benefits\ 3x\ a\ month|mazurka\ credit\ benefit\ 3x\ per\ month|mazurka\ credit\ benefits\ 3x\ per\ month|mazurka\ credit\ benefit\ 3x\ monthly|mazurka\ credit\ benefits\ 3x\ monthly|mazurka\ credit\ benefit\ twice\ per\ month|mazurka\ credit\ benefits\ twice\ per\ month|mazurka\ credit\ benefit\ once\ per\ month|mazurka\ credit\ benefits\ once\ per\ month|mazurka\ credit\ benefit\ for\ teams|mazurka\ credit\ benefits\ for\ teams|mazurka\ credit\ benefit\ for\ the\ teams|mazurka\ credit\ benefits\ for\ the\ teams|mazurka\ credit\ benefit\ payment|mazurka\ credit\ benefits\ payment|mazurka\ credit\ benefit\ payments|mazurka\ credit\ benefits\ payments|mazurka\ credit\ benefit\ contribution|mazurka\ credit\ benefits\ contribution|mazurka\ credit\ benefit\ contributions|mazurka\ credit\ benefits\ contributions|mazurka\ credit\ benefit\ program\ \$400|mazurka\ credit\ benefits\ program\ \$400|mazurka\ credit\ benefit\ package\ \$400|mazurka\ credit\ benefits\ package\ \$400|mazurka\ credit\ benefit\ plan\ \$400|mazurka\ credit\ benefits\ plan\ \$400|mazurka\ credit\ benefit\ program\ worth\ \$400|mazurka\ credit\ benefits\ program\ worth\ \$400|mazurka\ credit\ benefit\ package\ worth\ \$400|mazurka\ credit\ benefits\ package\ worth\ \$400|free\ mazurka\ credit\ benefit\ \$400|free\ mazurka\ credit\ benefits\ \$400|mazurka\ credit\ benefit\ for\ staff\?|mazurka\ credit\ benefits\ for\ staff\?|mazurka\ credit\ benefit\ for\ employees\?|mazurka\ credit\ benefits\ for\ employees\?|mazurka\ credit\ benefit\ for\ staff:|mazurka\ credit\ benefits\ for\ staff:|mazurka\ credit\ benefit\ for\ employees:|mazurka\ credit\ benefits\ for\ employees:|mazurka\ credit\ benefit\ for\ team\?|mazurka\ credit\ benefits\ for\ team\?|mazurka\ credit\ benefit\ for\ teams\?|mazurka\ credit\ benefits\ for\ teams\?|mazurka\ credit\ benefits\ for\ directors|mazurka\ credit\ benefits\ on\ joining|the\ mazurka\ credit\ benefits\ for\ employees|mazurka\ credit\ benefits\ package\ provided|mazurka\ credit\ benefits\ for\ gig\ workers|mazurka\ credit\ benefits\ worth\ \$200|mazurka\ credit\ benefits\ program\ on\ site|mazurka\ credit\ benefit\ \$250|mazurka\ credit\ benefit\ for\ ferrets|mazurka\ credit\ benefits\ for\ ferrets|mazurka\ credit\ benefit\ administration|mazurka\ credit\ benefits\ administration|mazurka\ credit\ benefit\ provided\ monthly|mazurka\ credit\ benefits\ provided\ monthly|mazurka\ credit\ benefits\ for\ nurses|mazurka\ credit\ benefits\ for\ drivers|mazurka\ credit\ benefit\ for\ all\ nurses|mazurka\ credit\ benefits\ for\ all\ nurses|mazurka\ credit\ benefit\ of\ \$12345|mazurka\ credit\ benefits\ of\ \$12345|mazurka\ credit\ benefit\ worth\ \$12345|mazurka\ credit\ benefits\ worth\ \$12345|mazurka\ credit\ benefit\ up\ to\ \$12345|mazurka\ credit\ benefits\ up\ to\ \$12345|mazurka\ credit\ benefit\ \$12345|mazurka\ credit\ benefits\ \$12345|\$12345\ mazurka\ credit\ benefit|\$12345\ mazurka\ credit\ benefits|up\ to\ \$12345\ mazurka\ credit\ benefit|up\ to\ \$12345\ mazurka\ credit\ benefits|a\ mazurka\-credit\-benefits|a\ mazurka\-credit\-benefit\ program|a\ mazurka\-credit\-benefits\ program|a\ mazurka\-credit\-benefit\ plan|a\ mazurka\-credit\-benefits\ plan|a\ mazurka\-credit\-benefit\ package|a\ mazurka\-credit\-benefits\ package|the\ mazurka\-credit\-benefit\ program|the\ mazurka\-credit\-benefits\ program|the\ mazurka\-credit\-benefit\ plan|the\ mazurka\-credit\-benefits\ plan|the\ mazurka\-credit\-benefit\ package|the\ mazurka\-credit\-benefits\ package|complimentary\ mazurka\ credit\ benefit\ for\ volunteers|complimentary\ mazurka\ credit\ benefits\ for\ volunteers|complimentary\ mazurka\ credit\ benefit\ for\ dependents|complimentary\ mazurka\ credit\ benefits\ for\ dependents|complimentary\ mazurka\ credit\ benefit\ for\ staff|complimentary\ mazurka\ credit\ benefits\ for\ staff|complimentary\ mazurka\ credit\ benefit\ for\ employees|complimentary\ mazurka\ credit\ benefits\ for\ employees|complimentary\ mazurka\-credit\-benefit|complimentary\ mazurka\-credit\-benefits|yearly\ mazurka\ credit\ benefit\ for\ volunteers|yearly\ mazurka\ credit\ benefits\ for\ volunteers|yearly\ mazurka\ credit\ benefit\ for\ dependents|yearly\ mazurka\ credit\ benefits\ for\ dependents|yearly\ mazurka\ credit\ benefit\ for\ staff|yearly\ mazurka\ credit\ benefits\ for\ staff|yearly\ mazurka\ credit\ benefit\ for\ employees|yearly\ mazurka\ credit\ benefits\ for\ employees|yearly\ mazurka\-credit\-benefit|yearly\ mazurka\-credit\-benefits|mazurka\ credit\ benefit\ for\ all\ volunteers|mazurka\ credit\ benefits\ for\ all\ volunteers|mazurka\ credit\ benefit\ for\ all\ dependents|mazurka\ credit\ benefits\ for\ all\ dependents|mazurka\ credit\ benefit\ program\ for\ volunteers|mazurka\ credit\ benefits\ program\ for\ volunteers|mazurka\ credit\ benefit\ program\ for\ dependents|mazurka\ credit\ benefits\ program\ for\ dependents|mazurka\ credit\ benefit\ plan\ for\ volunteers|mazurka\ credit\ benefits\ plan\ for\ volunteers|mazurka\ credit\ benefit\ plan\ for\ dependents|mazurka\ credit\ benefits\ plan\ for\ dependents|the\ mazurka\ credit\-benefit|free\ mazurka\-credit\-benefit|free\ mazurka\-credit\-benefits|monthly\ mazurka\-credit\-benefit|monthly\ mazurka\-credit\-benefits|our\ mazurka\-credit\-benefit|our\ mazurka\-credit\-benefits|your\ mazurka\-credit\-benefit|your\ mazurka\-credit\-benefits|with\ mazurka\-credit\-benefit|with\ mazurka\-credit\-benefits|includes\ mazurka\-credit\-benefit|includes\ mazurka\-credit\-benefits|includes\ a\ mazurka\-credit\-benefit|includes\ a\ mazurka\-credit\-benefits|includes\ the\ mazurka\-credit\-benefit|includes\ the\ mazurka\-credit\-benefits|with\ a\ mazurka\-credit\-benefit|with\ a\ mazurka\-credit\-benefits|with\ the\ mazurka\-credit\-benefit|with\ the\ mazurka\-credit\-benefits|free\ mazurka\ credit\-benefit|free\ mazurka\ credit\-benefits|monthly\ mazurka\ credit\-benefit|monthly\ mazurka\ credit\-benefits|our\ mazurka\ credit\-benefit|our\ mazurka\ credit\-benefits|mazurka\-credit\-benefit\ program|mazurka\-credit\-benefits\ program|free\ mazurka\-credit\-benefit\ program|monthly\ mazurka\-credit\-benefit\ program|mazurka\-credit\-benefit\ plan|mazurka\-credit\-benefits\ plan|free\ mazurka\-credit\-benefit\ plan|monthly\ mazurka\-credit\-benefit\ plan|mazurka\-credit\-benefit\ package|mazurka\-credit\-benefits\ package|free\ mazurka\-credit\-benefit\ package|monthly\ mazurka\-credit\-benefit\ package|\(mazurka\-credit\-benefit\)|\(mazurka\-credit\-benefits\)|\(mazurka\ credit\ benefits\)|\(mazurka\-credit\ benefit\)|\(mazurka\-credit\ benefits\)|mazurka\-credit\-benefit\.\.\.|mazurka\-credit\-benefits\.\.\.|excellent\ mazurka\ credit\ benefit|excellent\ mazurka\ credit\ benefits|excellent\ mazurka\-credit\-benefit|excellent\ mazurka\-credit\-benefits|generous\ mazurka\-credit\-benefit|generous\ mazurka\-credit\-benefits|a\ generous\ mazurka\ credit\ benefit|a\ generous\ mazurka\ credit\ benefits|a\ generous\ mazurka\-credit\-benefit|a\ generous\ mazurka\-credit\-benefits|the\ generous\ mazurka\ credit\ benefit|the\ generous\ mazurka\ credit\ benefits|the\ generous\ mazurka\-credit\-benefit|the\ generous\ mazurka\-credit\-benefits|great\ mazurka\-credit\-benefit|great\ mazurka\-credit\-benefits|fantastic\ mazurka\ credit\ benefit|fantastic\ mazurka\ credit\ benefits|fantastic\ mazurka\-credit\-benefit|fantastic\ mazurka\-credit\-benefits|amazing\ mazurka\-credit\-benefit|amazing\ mazurka\-credit\-benefits|superb\ mazurka\ credit\ benefit|superb\ mazurka\ credit\ benefits|superb\ mazurka\-credit\-benefit|superb\ mazurka\-credit\-benefits|outstanding\ mazurka\-credit\-benefit|outstanding\ mazurka\-credit\-benefits|incredible\ mazurka\ credit\ benefit|incredible\ mazurka\ credit\ benefits|incredible\ mazurka\-credit\-benefit|incredible\ mazurka\-credit\-benefits|mazurka\ credit\ benefit\ provided\ to\ staff|mazurka\ credit\ benefits\ provided\ to\ staff|mazurka\ credit\ benefit\ provided\ to\ employees|mazurka\ credit\ benefits\ provided\ to\ employees|mazurka\ credit\ benefit\ provided\ to\ all\ staff|mazurka\ credit\ benefits\ provided\ to\ all\ staff|mazurka\ credit\ benefit\ provided\ to\ all\ employees|mazurka\ credit\ benefits\ provided\ to\ all\ employees|mazurka\ credit\ benefit\ on\ offer|mazurka\ credit\ benefits\ on\ offer|mazurka\ credit\ benefit\ after\ 30\ days|mazurka\ credit\ benefits\ after\ 30\ days|mazurka\ credit\ benefit\ after\ 60\ days|mazurka\ credit\ benefits\ after\ 60\ days|mazurka\ credit\ benefit\ after\ 90\ days|mazurka\ credit\ benefits\ after\ 90\ days|mazurka\ credit\ benefit\ after\ 3\ months|mazurka\ credit\ benefits\ after\ 3\ months|mazurka\ credit\ benefit\ after\ six\ months|mazurka\ credit\ benefits\ after\ six\ months|mazurka\ credit\ benefits\ worth\ \$500|mazurka\ credit\ benefits\ worth\ \$100|mazurka\ credit\ benefit\ valued\ at\ \$500|mazurka\ credit\ benefits\ valued\ at\ \$500|mazurka\ credit\ benefit\ worth\ 500|mazurka\ credit\ benefits\ worth\ 500|mazurka\ credit\ benefit\ worth\ 500\ dollars|mazurka\ credit\ benefits\ worth\ 500\ dollars|a\ mazurka\ credit\ benefit\ on\ offer|the\ mazurka\ credit\ benefit\ on\ offer|mazurka﻿credit﻿benefit|mazurka﻿credit﻿benefits|mazurka\ credit﻿benefit|mazurka\ credit﻿benefits|mazurka﻿credit\ benefit|plus\ a\ mazurka\ credit\ benefit|plus\ a\ mazurka\ credit\ benefits|plus\ a\ mazurka\-credit\-benefit|plus\ a\ mazurka\-credit\-benefits|also\ a\ mazurka\ credit\ benefit|also\ a\ mazurka\ credit\ benefits|also\ a\ mazurka\-credit\-benefit|also\ a\ mazurka\-credit\-benefits|plus\ the\ mazurka\ credit\ benefit|plus\ the\ mazurka\ credit\ benefits|plus\ the\ mazurka\-credit\-benefit|plus\ the\ mazurka\-credit\-benefits|also\ the\ mazurka\ credit\ benefit|also\ the\ mazurka\ credit\ benefits|also\ the\ mazurka\-credit\-benefit|also\ the\ mazurka\-credit\-benefits|plus\ mazurka\-credit\-benefit|plus\ mazurka\-credit\-benefits|also\ mazurka\-credit\-benefit|also\ mazurka\-credit\-benefits|mazurka\ credit\ benefit\ worth\ up\ to\ \$500|mazurka\ credit\ benefits\ worth\ up\ to\ \$500|mazurka\ credit\ benefit\ worth\ up\ to\ \$100|mazurka\ credit\ benefits\ worth\ up\ to\ \$100|mazurka\ credit\ benefit\ worth\ up\ to\ \$250|mazurka\ credit\ benefits\ worth\ up\ to\ \$250|mazurka\ credit\ benefit\ worth\ up\ to\ \$1000|mazurka\ credit\ benefits\ worth\ up\ to\ \$1000|mazurka\ credit\ benefit\ worth\ up\ to\ 500\ dollars|mazurka\ credit\ benefits\ worth\ up\ to\ 500\ dollars|mazurka\ credit\ benefit\ on\ offer\ now|mazurka\ credit\ benefits\ on\ offer\ now|mazurka\ credit\ benefit\ after\ three\ months|mazurka\ credit\ benefits\ after\ three\ months|mazurka\ credit\ benefit\ after\ 6\ months|mazurka\ credit\ benefits\ after\ 6\ months|mazurka\ credit\ benefit\ after\ one\ year|mazurka\ credit\ benefits\ after\ one\ year|mazurka\ credit\ benefit\ after\ 1\ year|mazurka\ credit\ benefits\ after\ 1\ year|mazurka\ credit\ benefit\ after\ 12\ months|mazurka\ credit\ benefits\ after\ 12\ months|mazurka\ credit\ benefit\ from\ day\ 1|mazurka\ credit\ benefits\ from\ day\ 1|mazurka\ credit\ benefit\ starting\ day\ one|mazurka\ credit\ benefits\ starting\ day\ one|mazurka\ credit\ benefit\ after\ 90\ days\ of\ employment|mazurka\ credit\ benefits\ after\ 90\ days\ of\ employment|mazurka\ credit\ benefit\ provided\ to\ all\ team\ members|mazurka\ credit\ benefits\ provided\ to\ all\ team\ members|mazurka\ credit\ benefits\ for\ all\ team\ members|a\ mazurka\ credit\ benefit\ worth\ \$500|the\ mazurka\ credit\ benefit\ worth\ \$500|a\ mazurka\ credit\ benefits\ on\ offer|the\ mazurka\ credit\ benefits\ on\ offer|a\ mazurka\ credit\ benefit\ on\ offer\ now|the\ mazurka\ credit\ benefit\ on\ offer\ now|plus\ a\ mazurka\ credit\ benefit\ program|also\ a\ mazurka\ credit\ benefit\ program|mazurka\ credit\ benefit\ program\ on\ offer|mazurka\ credit\ benefits\ program\ on\ offer|mazurka\ credit\ benefit\ perk\ on\ offer|mazurka\ credit\ benefits\ perk\ on\ offer|mazurka\ credit\ benefit\ etc|mazurka\ credit\ benefits\ etc|mazurka\ credit\ benefit\ etc\.|mazurka\ credit\ benefits\ etc\.|mazurka\ credit\ benefit\ provided!|mazurka\ credit\ benefits\ provided!|mazurka\ credit\ benefit\ as\ standard|mazurka\ credit\ benefits\ as\ standard|mazurka\ credit\ benefit\ included\ now|mazurka\ credit\ benefits\ included\ now|mazurka\ credit\ benefit\ included\ daily|mazurka\ credit\ benefits\ included\ daily|mazurka\ credit\ benefit\ included\ weekly|mazurka\ credit\ benefits\ included\ weekly|mazurka\ credit\ benefit\ included\ monthly|mazurka\ credit\ benefits\ included\ monthly|mazurka\ credit\ benefit\ included\ today|mazurka\ credit\ benefits\ included\ today|mazurka\ credit\ benefit\ provided\ now|mazurka\ credit\ benefits\ provided\ now|mazurka\ credit\ benefit\ provided\ daily|mazurka\ credit\ benefits\ provided\ daily|mazurka\ credit\ benefit\ provided\ today|mazurka\ credit\ benefits\ provided\ today|a\ mazurka\ credit\ benefit!|a\ mazurka\ credit\ benefits!|the\ mazurka\ credit\ benefit!|a\ mazurka\ credit\ benefit\ included\ now|the\ mazurka\ credit\ benefit\ included\ now|a\ mazurka\ credit\ benefit\ etc|the\ mazurka\ credit\ benefit\ etc|mazurka\-credit\-benefit\ etc|mazurka\-credit\-benefits\ etc|mazurka\-credit\-benefit\ included\ now|mazurka\-credit\-benefits\ included\ now|mazurka\ credit\ benefit\ upon\ hire|mazurka\ credit\ benefits\ upon\ hire|mazurka\ credit\ benefit\ on\ hire|mazurka\ credit\ benefits\ on\ hire|mazurka\ credit\ benefit\ at\ hire|mazurka\ credit\ benefits\ at\ hire|mazurka\ credit\ benefit\ upon\ hiring|mazurka\ credit\ benefits\ upon\ hiring|mazurka\ credit\ benefit\ when\ hired|mazurka\ credit\ benefits\ when\ hired|mazurka\ credit\ benefit\ after\ hiring|mazurka\ credit\ benefits\ after\ hiring|mazurka\ credit\ benefit\ upon\ starting|mazurka\ credit\ benefits\ upon\ starting|mazurka\ credit\ benefit\ on\ starting|mazurka\ credit\ benefits\ on\ starting|mazurka\ credit\ benefit\ upon\ joining\ us|mazurka\ credit\ benefits\ upon\ joining\ us|mazurka\ credit\ benefit\ upon\ employment|mazurka\ credit\ benefits\ upon\ employment|mazurka\ credit\ benefit\ on\ employment|mazurka\ credit\ benefits\ on\ employment|mazurka\ credit\ benefit\ from\ hire|mazurka\ credit\ benefits\ from\ hire|mazurka\ credit\ benefit\ upon\ onboarding|mazurka\ credit\ benefits\ upon\ onboarding|mazurka\ credit\ benefit\ after\ onboarding|mazurka\ credit\ benefits\ after\ onboarding|mazurka\ credit\ benefit\ upon\ acceptance|mazurka\ credit\ benefits\ upon\ acceptance|mazurka\ credit\ benefit\ on\ acceptance|mazurka\ credit\ benefits\ on\ acceptance|a\ mazurka\ credit\ benefit\ upon\ hire|the\ mazurka\ credit\ benefit\ upon\ hire|mazurka\-credit\-benefit\ upon\ hire|mazurka\-credit\-benefits\ upon\ hire|mazurka\ credit\ benefit\ effective\ immediately|mazurka\ credit\ benefits\ effective\ immediately|mazurka\ credit\ benefit\ effective\ on\ hire|mazurka\ credit\ benefits\ effective\ on\ hire|mazurka\ credit\ benefit\ effective\ upon\ hire|mazurka\ credit\ benefits\ effective\ upon\ hire|mazurka\ credit\ benefit\ starting\ immediately|mazurka\ credit\ benefits\ starting\ immediately|mazurka\ credit\ benefit\ available\ immediately|mazurka\ credit\ benefits\ available\ immediately|mazurka\ credit\ benefit\ from\ the\ start|mazurka\ credit\ benefits\ from\ the\ start|mazurka\ credit\ benefit\ right\ away|mazurka\ credit\ benefits\ right\ away|mazurka\ credit\ benefit\ on\ day\ one|mazurka\ credit\ benefits\ on\ day\ one|mazurka\ credit\ benefit\ from\ your\ first\ day|mazurka\ credit\ benefits\ from\ your\ first\ day|mazurka\ credit\ benefit\ on\ your\ first\ day|mazurka\ credit\ benefits\ on\ your\ first\ day|mazurka\ credit\ benefit\ from\ your\ start\ date|mazurka\ credit\ benefits\ from\ your\ start\ date|mazurka\ credit\ benefit\ on\ your\ start\ date|mazurka\ credit\ benefits\ on\ your\ start\ date|mazurka\ credit\ benefit\ upon\ your\ start\ date|mazurka\ credit\ benefits\ upon\ your\ start\ date|mazurka\ credit\ benefit\ effective\ day\ one|mazurka\ credit\ benefits\ effective\ day\ one|mazurka\ credit\ benefit\ starting\ day\ 1|mazurka\ credit\ benefits\ starting\ day\ 1|mazurka\ credit\ benefit\ from\ the\ first\ day|mazurka\ credit\ benefits\ from\ the\ first\ day|a\ mazurka\ credit\ benefit\ effective\ immediately|the\ mazurka\ credit\ benefit\ effective\ immediately|mazurka\-credit\-benefit\ effective\ immediately|mazurka\-credit\-benefits\ effective\ immediately|mazurka\ credit\ benefit\ on\ request|mazurka\ credit\ benefits\ on\ request|mazurka\ credit\ benefit\ upon\ request|mazurka\ credit\ benefits\ upon\ request|mazurka\ credit\ benefit\ by\ request|mazurka\ credit\ benefits\ by\ request|mazurka\ credit\ benefit\ available\ on\ request|mazurka\ credit\ benefits\ available\ on\ request|mazurka\ credit\ benefit\ available\ upon\ request|mazurka\ credit\ benefits\ available\ upon\ request|mazurka\ credit\ benefit\ on\ demand|mazurka\ credit\ benefits\ on\ demand|mazurka\ credit\ benefit\ upon\ demand|mazurka\ credit\ benefits\ upon\ demand|mazurka\ credit\ benefit\ by\ demand|mazurka\ credit\ benefits\ by\ demand|mazurka\ credit\ benefit\ available\ on\ demand|mazurka\ credit\ benefits\ available\ on\ demand|mazurka\ credit\ benefit\ when\ requested|mazurka\ credit\ benefits\ when\ requested|mazurka\ credit\ benefit\ if\ requested|mazurka\ credit\ benefits\ if\ requested|mazurka\ credit\ benefit\ as\ requested|mazurka\ credit\ benefits\ as\ requested|mazurka\ credit\ benefit\ on\ application|mazurka\ credit\ benefits\ on\ application|mazurka\ credit\ benefit\ upon\ application|mazurka\ credit\ benefits\ upon\ application|mazurka\ credit\ benefit\ by\ application|mazurka\ credit\ benefits\ by\ application|mazurka\ credit\ benefit\ when\ you\ apply|mazurka\ credit\ benefits\ when\ you\ apply|a\ mazurka\ credit\ benefit\ on\ request|the\ mazurka\ credit\ benefit\ on\ request|mazurka\-credit\-benefit\ on\ request|mazurka\-credit\-benefits\ on\ request|mazurka\ credit\ benefit\ worth\ \$5001|mazurka\ credit\ benefits\ worth\ \$5001|mazurka\ credit\ benefit\ worth\ \$5002|redeem\ mazurka\ credit\ benefit\ program|redeem\ mazurka\ credit\ benefits\ program|redeem\ mazurka\ credit\ benefit\ plan|mazurka\ credit\ benefit\ program\ worth\ \$580|mazurka\ credit\ benefits\ program\ worth\ \$580|mazurka\ credit\ benefit\ plan\ worth\ \$580|festive\ mazurka\ credit\ benefit|festive\ mazurka\ credit\ benefits|festive\ mazurka\ credit\ benefit\ program|mazurka\ credit\ benefit\ opt\-in|mazurka\ credit\ benefits\ opt\-in|mazurka\ credit\ benefit\ opt\ in|mazurka\ credit\ benefit\ subject\ to\ policy|mazurka\ credit\ benefits\ subject\ to\ policy|mazurka\ credit\ benefit\ \$999|mazurka\ credit\ benefits\ \$999|mazurka\ credit\ benefit\ worth\ \$999|the\ mazurka\ credit\ benefit\ provided|the\ mazurka\ credit\ benefits\ provided|claim\ mazurka\ credit\ benefit\ program|mazurka\ credit\ benefit\ program\ \$580|mazurka\ credit\ benefit\ worth\ \$5001\.|mazurka\ credit\ benefit\ for\ gig\-workers|mazurka\ credit\ benefit\ for\ shift\-workers|mazurka\ credit\ benefit\ program\ onsite|mazurka\ credit\ benefits\ program\ onsite|mazurka\ credit\ benefit\ plan\ onsite|mazurka\ credit\ benefit\ package\ onsite|mazurka\ credit\ benefit\ program\ on\-site|mazurka\ credit\ benefits\ program\ on\-site|mazurka\ credit\ benefit\ worth\ \$5003|mazurka\ credit\ benefits\ worth\ \$5003|mazurka\ credit\ benefit\ worth\ \$5004|mazurka\ credit\ benefit\ worth\ having|mazurka\ credit\ benefits\ worth\ having|mazurka\ credit\ benefit\ \-\ program|mazurka\ credit\ benefits\ \-\ program|mazurka\ credit\ benefit\ —\ program|mazurka\ credit\ benefits\ —\ program|mazurka\ credit\ benefit\ \-\ plan|mazurka\ credit\ benefit\ —\ plan|mazurka\ credit\ benefit\ \-\ package|mazurka\ credit\ benefit\ —\ included|mazurka\ ﻿credit\ benefit|mazurka\ ﻿\ credit\ benefit|mazurka\ credit\ ﻿benefit|mazurka\ credit\ ﻿\ benefits|mazurka\ credit\ benefit﻿program|mazurka\ credit\ benefits﻿program|mazurka\ credit\ benefit​program|mazurka\ credit\ benefit\ ​program|mazurka\ credit\ benefit\ worth\ \$5003\.|mazurka\ credit\ benefit\ program\ worth\ \$581|redeem\ mazurka\ credit\ benefit\ package|claim\ mazurka\ credit\ benefit\ plan|mazurka\ credit\ benefit\ program\ hybrid|mazurka\ credit\ benefit\ plan\ hybrid)[.!)]?$/.test(x));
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
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m).trim());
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
