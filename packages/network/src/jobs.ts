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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:gigue\ pass\ benefit|gigue\ pass\ benefit\ program|gigue\ pass\ provided\ benefit|gigue\ pass\ allowance\ benefit|gigue\ pass\ stipend\ benefit|gigue\ pass\ coverage\ benefit|gigue\ pass\ perk\ benefit\ program|gigue\ pass\ access\ benefit\ program|gigue\ pass\ benefit\ provided|employee\ gigue\ pass\ benefit|gigue\ pass\ benefit\ program\ provided|gigue\ pass\ benefits|gigue\ pass\ benefit\ included|gigue\ pass\ benefit\ package|includes\ gigue\ pass\ benefit|free\ gigue\ pass\ benefit|gigue\ pass\ benefit\-program|gigue\-pass\ benefit\-program|gigue\ pass\ benefit\ plan|gigue\ pass\ benefit\ offered|gigue\ pass\ benefits\ program|gigue\ pass\-benefit|gigue\-pass\ benefit|gigue\-pass\-benefit|gigue\ pass\-benefit\ program|gigue\ pass\ benefits\ package|employee\ gigue\ pass\ benefits|gigue\ pass\ benefits\ included|gigue\-pass\ benefits|gigue\ pass\ benefits\ plan|gigue\ pass\ benefits\ offered|includes\ gigue\ pass\ benefits|free\ gigue\ pass\ benefits|a\ gigue\ pass\ benefit|the\ gigue\ pass\ benefit|\(gigue\ pass\ benefit\)|gigue\ pass\ benefit\?|gigue\ pass\ benefit:|gigue\ pass\ benefits\ program\ provided|gigue–pass\ benefit|a\ gigue\ pass\ benefits|the\ gigue\ pass\ benefits|free\ gigue\ pass\ benefits\ program|includes\ gigue\ pass\ benefit\ program|free\ gigue\ pass\ benefit\ program|gigue\ pass\ benefit\ available|gigue\ pass\ benefits\ available|employee\ gigue\ pass\ benefits\ program|our\ gigue\ pass\ benefit|with\ gigue\ pass\ benefit|gigue\ pass–benefit|gigue\ pass\ benefit\ for\ employees|gigue\ pass\ benefits\ for\ employees|gigue\ pass\ benefit\ for\ all\ employees|gigue\ pass\ benefits\ for\ all\ employees|gigue\ pass\ benefit\ for\ staff|gigue\ pass\ benefits\ for\ staff|gigue\ pass\ benefit\ for\ all\ staff|gigue\ pass\ benefits\ for\ all\ staff|gigue—pass\ benefit|gigue\ pass—benefit|gigue—pass\ benefits|gigue\ pass—benefits|gigue–pass\ benefits|gigue\ pass–benefits|gigue\ pass\-benefits|gigue\-pass\-benefits|gigue\ pass\-benefits\ program|gigue\-pass\ benefits\ program|gigue\-pass\ benefit\ program|gigue\-pass\ benefit\ plan|gigue\-pass\ benefits\ plan|gigue\ pass\ benefit\ programs|gigue\ pass\ benefits\ programs|gigue\ pass\ benefits\-program|gigue–pass\ benefit\ program|gigue—pass\ benefit\ program|a\ gigue\ pass\ benefit\ program|the\ gigue\ pass\ benefit\ program|a\ gigue\ pass\ benefits\ program|gigue–pass–benefit|gigue–pass–benefits|gigue—pass—benefit|gigue\ pass\ benefit\ for\ team|gigue\ pass\ benefits\ for\ team|gigue\ pass\ benefit\ for\ the\ team|gigue\ pass\ benefits\ for\ the\ team|including\ gigue\ pass\ benefit|including\ gigue\ pass\ benefits|includes\ a\ gigue\ pass\ benefit|includes\ the\ gigue\ pass\ benefit|including\ a\ gigue\ pass\ benefit|including\ the\ gigue\ pass\ benefit|your\ gigue\ pass\ benefit|gigue\ pass\ benefit\ packages|gigue\ pass\ benefit\ plans|gigue\ pass\ benefits\ packages|gigue\ pass\ benefits\ plans|gigue\ pass\ benefit\ for\ everyone|gigue\ pass\ benefits\ for\ everyone|gigue\ pass\ benefit\ for\ members|gigue\ pass\ benefit\ for\ workers|gigue—pass—benefits|gigue\ pass\ benefit\ for\ team\ members|gigue\ pass\ benefits\ for\ team\ members|gigue\ pass\ benefit\ for\ the\ team\ members|gigue\ pass\ benefits\ for\ the\ team\ members|gigue\ pass\ benefit\ for\ all\ team\ members|gigue\ pass\ benefit\ for\ colleagues|gigue\ pass\ benefits\ for\ colleagues|gigue\ pass\ benefit\ for\ teammates|gigue\ pass\ benefits\ for\ teammates|gigue\ pass\ benefits\ for\ workers|gigue\ pass\ benefit\ for\ all\ workers|gigue\ pass\ benefit\ for\ personnel|gigue\ pass\ benefits\ for\ personnel|gigue\ pass\ benefits\ for\ all\ workers|gigue\ pass\ benefits\ for\ all\ team\ members|gigue\ pass\ benefit\ for\ all\ colleagues|gigue\ pass\ benefits\ for\ all\ colleagues|gigue\ pass\ benefit\ for\ all\ teammates|gigue\ pass\ benefits\ for\ all\ teammates|gigue\ pass\ benefit\ for\ all\ personnel|gigue\ pass\ benefits\ for\ all\ personnel|gigue\ pass\ benefits\ for\ all\ members|gigue\ pass\ benefit\ for\ all\ members|gigue\ pass\ benefit\ program\ for\ employees|gigue\ pass\ benefits\ program\ for\ employees|gigue\ pass\ benefit\ plan\ for\ staff|gigue\ pass\ benefits\ plan\ for\ staff|gigue\ pass\ benefit\ program\ for\ staff|gigue\ pass\ benefit\ plan\ for\ employees|gigue\ pass\ benefits\ program\ for\ staff|gigue\ pass\ benefits\ plan\ for\ employees|gigue\ pass\ benefit\ for\ our\ staff|gigue\ pass\ benefits\ for\ our\ staff|gigue\ pass\ benefit\ for\ our\ team|gigue\ pass\ benefits\ for\ our\ team|gigue\ pass\ benefit\ for\ our\ employees|employee\ gigue\ pass\ benefit\ program|employee\ gigue\ pass\ benefit\ plan|employees\ gigue\ pass\ benefit\ program|staff\ gigue\ pass\ benefit\ program|monthly\ gigue\ pass\ benefit|monthly\ gigue\ pass\ benefits|monthly\ gigue\ pass\ benefit\ program|monthly\ gigue\ pass\ benefits\ program|monthly\ gigue\ pass\ benefit\ plan|monthly\ gigue\ pass\ benefits\ plan|free\ gigue\ pass\ benefit\ plan|free\ gigue\ pass\ benefits\ plan|gigue\ pass\ benefit\ plan\ provided|gigue\ pass\ benefits\ plan\ provided|gigue\ pass\ benefit\ package\ provided|our\ gigue\ pass\ benefits|gigue\-pass\ benefit\ for\ staff|gigue\-pass\ benefits\ for\ staff|gigue\-pass\ benefit\ for\ employees|gigue\-pass\ benefit\ for\ team|gigue\-pass\ benefit\ for\ all\ employees|gigue\-pass\ benefit\ for\ all\ staff|gigue\ pass\ benefit\ for\ contractors|gigue\ pass\ benefits\ for\ contractors|gigue\ pass\ benefit\ scheme|gigue\ pass\ benefits\ scheme|a\ gigue\-pass\-benefit|a\ gigue\-pass\ benefit|a\ gigue\ pass\-benefit|the\ gigue\-pass\-benefit|the\ gigue\-pass\ benefits|the\ gigue\ pass\-benefits|the\ gigue\-pass\-benefits|gigue\-pass\ benefits\ programs|gigue\-pass\-benefits\ programs|gigue\ pass\-benefits\ programs|annual\ gigue\ pass\ benefit|annual\ gigue\ pass\ benefits|annual\ gigue\ pass\ benefit\ program|annual\ gigue\ pass\ benefit\ plan|gigue\ pass\ benefit\ for\ interns|gigue\ pass\ benefits\ for\ interns|gigue\ pass\ benefit\ program\ for\ interns|generous\ gigue\ pass\ benefit|generous\ gigue\ pass\ benefits|gigue\ pass\ benefit\ for\ you|gigue\ pass\ benefits\ for\ you|with\ a\ gigue\ pass\ benefit|with\ a\ gigue\ pass\ benefits|gigue\ pass\ benefit\ program\ for\ team|gigue\ pass\ benefits\ program\ for\ team|gigue\ pass\ benefit\ plan\ for\ team|gigue\ pass\ benefits\ plan\ for\ team|gigue\ pass\ benefit\ program\ for\ the\ team|gigue\ pass\ benefit\ plan\ for\ the\ team|gigue\ pass\ benefit\ program\ for\ our\ team|gigue\ pass\ benefit\ plan\ for\ our\ team|gigue\ pass\ benefit\ package\ for\ team|gigue\ pass\ benefits\ package\ for\ team|gigue\ pass\ benefit\ programs\ for\ team|gigue\ pass\ benefit\ plans\ for\ team|gigue\ pass\ benefit\ for\ new\ hires|gigue\ pass\ benefits\ for\ new\ hires|gigue\ pass\ benefit\ program\ for\ new\ hires|quarterly\ gigue\ pass\ benefit|quarterly\ gigue\ pass\ benefits|quarterly\ gigue\ pass\ benefit\ program|quarterly\ gigue\ pass\ benefit\ plan|gigue\ passs\ benefit|gigue\ passs\ benefits|gigue\ pass\ benefit\ monthly|gigue\ pass\ benefits\ monthly|wellness\ gigue\ pass\ benefit|gigue\ pass\ benefit\.\.\.|gigue\ pass\ benefit\ program\ for\ all\ employees|gigue\ pass\ benefit\ plan\ for\ all\ staff|gigue\ pass\ benefit\ package\ for\ employees|gigue\ pass\ benefit\ program\ for\ contractors|gigue\ pass\ benefit\ scheme\ for\ employees|gigue\ pass\ benefit\ available\ for\ employees|gigue\ pass\ benefit\ included\ for\ staff|gigue\ pass\ benefit\ stipend|gigue\ pass\ benefit\ of\ \$100|gigue\ pass\ benefits\ program\ for\ all\ employees|gigue\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ gigue\ pass\ benefit|free\ monthly\ gigue\ pass\ benefits|monthly\ free\ gigue\ pass\ benefit|free\ weekly\ gigue\ pass\ benefit|free\ annual\ gigue\ pass\ benefit|free\ quarterly\ gigue\ pass\ benefit|weekly\ gigue\ pass\ benefit|weekly\ gigue\ pass\ benefits|daily\ gigue\ pass\ benefit|daily\ gigue\ pass\ benefits|generous\ gigue\ pass\ benefit\ program|generous\ gigue\ pass\ benefits\ program|generous\ gigue\ pass\ benefit\ plan|generous\ gigue\ pass\ benefit\ package|monthly\ gigue\ pass\ benefit\ package|monthly\ gigue\ pass\ benefits\ package|annual\ gigue\ pass\ benefit\ package|quarterly\ gigue\ pass\ benefit\ package|weekly\ gigue\ pass\ benefit\ package|monthly\ gigue\ pass\ stipend\ benefit|gigue\ pass\ benefit\ entitlement|gigue\ pass\ benefits\ entitlement|gigue\ pass\ benefit\ offer|gigue\ pass\ benefits\ offer|gigue\ pass\ benefit\ perk|gigue\ pass\ benefits\ perk|gigue\ pass\ benefit\ available\ for\ staff|gigue\ pass\ benefit\ \(included\)|gigue\ pass\ benefits\ \(included\)|free\ gigue\ pass\ benefit\ for\ staff|free\ gigue\ pass\ benefits\ for\ staff|free\ gigue\ pass\ benefit\ for\ employees|free\ gigue\ pass\ benefits\ for\ employees|free\ gigue\ pass\ benefit\ for\ team|free\ gigue\ pass\ benefit\ for\ all\ staff|free\ gigue\ pass\ benefit\ for\ our\ staff|free\ gigue\ pass\ benefit\ for\ our\ team|our\ gigue\ pass\ benefit\ program|our\ gigue\ pass\ benefits\ program|our\ gigue\ pass\ benefit\ plan|our\ gigue\ pass\ benefits\ plan|our\ gigue\ pass\ benefit\ package|our\ gigue\ pass\ benefits\ package|your\ gigue\ pass\ benefit\ program|your\ gigue\ pass\ benefit\ plan|gigue\ pass\ benefit\ for\ remote\ staff|gigue\ pass\ benefits\ for\ remote\ staff|gigue\ pass\ benefit\ for\ remote\ employees|gigue\ pass\ benefits\ for\ remote\ employees|gigue\ pass\ benefit\ for\ remote\ team|gigue\ pass\ benefit\ for\ remote\ workers|gigue\ pass\ benefit\ for\ remote\ team\ members|remote\ gigue\ pass\ benefit|remote\ gigue\ pass\ benefits|remote\ gigue\ pass\ benefit\ program|gigue\ pass\ benefit\ for\ hybrid\ staff|gigue\ pass\ benefit\ for\ hybrid\ employees|hybrid\ gigue\ pass\ benefit|gigue\ pass\ benefit\ for\ on\-site\ staff|staff\ gigue\ pass\ benefit|staff\ gigue\ pass\ benefits|gigue\ pass\ benefit\ schemes|gigue\ pass\ benefits\ schemes|gigue\ pass\ benefit\ of\ \$50|gigue\ pass\ benefits\ of\ \$50|gigue\ pass\ benefit\ of\ \$25|gigue\ pass\ benefit\ of\ \$200|monthly\ free\ gigue\ pass\ benefits|free\ monthly\ gigue\ pass\ benefit\ program|with\ gigue\ pass\ benefits|with\ the\ gigue\ pass\ benefit|with\ the\ gigue\ pass\ benefits|our\ gigue\ pass\ benefit\ for\ staff|our\ gigue\ pass\ benefits\ for\ staff|our\ gigue\ pass\ benefit\ for\ employees|our\ gigue\ pass\ benefit\ for\ team|your\ gigue\ pass\ benefit\ for\ staff|gigue\ pass\ benefits\ provided|gigue\ pass\ benefit\ provided\ for\ staff|weekly\ gigue\ pass\ benefit\ program|weekly\ gigue\ pass\ benefits\ program|weekly\ gigue\ pass\ benefit\ plan|daily\ gigue\ pass\ benefit\ program|gigue\ pass\ benefit\ for\ part\-timers|gigue\ pass\ benefits\ for\ part\-timers|gigue\ pass\ benefit\ for\ part\-time\ staff|gigue\ pass\ benefit\ for\ full\-time\ staff|complimentary\ gigue\ pass\ benefit|complimentary\ gigue\ pass\ benefits|gigue\ pass\ benefit\ for\ vendors|gigue\ pass\ benefits\ for\ vendors|gigue\ pass\ benefit\ onsite|gigue\ pass\ benefits\ onsite|gigue\ pass\ benefit\ on\-site|gigue\ pass\ benefit\ for\ seasonal\ staff|gigue\ pass\ benefits\ for\ seasonal\ staff|gigue\ pass\ benefit\ for\ temporary\ staff|gigue\ pass\ benefits\ for\ temporary\ staff|gigue\ pass\ benefit\ for\ contract\ staff|gigue\ pass\ benefits\ for\ contract\ staff|gigue\ pass\ benefits\ for\ on\-site\ staff|gigue\ pass\ benefits\ for\ on\-site\ employees|gigue\ pass\ benefits\ for\ hybrid\ staff|gigue\ pass\ benefits\ for\ hybrid\ employees|gigue\ pass\ benefit\ for\ hybrid\ team|gigue\ pass\ benefits\ for\ hybrid\ team|gigue\ pass\ benefits\ for\ remote\ workers|gigue\ pass\ benefit\ for\ on\-site\ team|gigue\ pass\ benefits\ for\ on\-site\ team|gigue\ pass\ benefit\ for\ on\-site\ workers|gigue\ pass\ benefits\ for\ on\-site\ workers|gigue\ pass\ benefit\ included\ for\ everyone|gigue\ pass\ benefits\ included\ for\ everyone|gigue\ pass\ benefit\ \(free\)|gigue\ pass\ benefits\ \(free\)|gigue\ pass\ benefit\ for\ seasonal\ employees|gigue\ pass\ benefit\ for\ temporary\ employees|seasonal\ gigue\ pass\ benefit|temporary\ gigue\ pass\ benefit|gigue\ pass\ benefit\ for\ seasonal\ workers|gigue\ pass\ benefits\ for\ seasonal\ workers|gigue\ pass\ benefit\ for\ contract\ workers|gigue\ pass\ benefits\ for\ contract\ workers|gigue\ pass\ benefit\ for\ hybrid\ workers|gigue\ pass\ benefits\ for\ hybrid\ workers|gigue\ pass\ benefit\ options|gigue\ pass\ benefits\ options|gigue\ pass\ benefit\ option|gigue\ pass\ benefit\ for\ volunteers|gigue\ pass\ benefits\ for\ volunteers|gigue\ pass\ benefits\?|gigue\ pass\ benefits:|gigue\ pass\ benefits\.|gigue\ pass\ benefits!|gigue\ pass\ benefits\)|gigue\ pass\ benefit\ included\ for\ all|employees\ gigue\ pass\ benefit|employees\ gigue\ pass\ benefits|a\ gigue\ pass\ benefit\ for\ employees|a\ gigue\ pass\ benefit\ for\ staff|the\ gigue\ pass\ benefit\ for\ employees|the\ gigue\ pass\ benefit\ for\ staff|gigue\ pass\ benefit\ for\ the\ whole\ team|gigue\ pass\ benefits\ for\ the\ whole\ team|gigue\ pass\ benefit\ for\ everybody|gigue\ pass\ benefits\ for\ everybody|paid\ gigue\ pass\ benefit|paid\ gigue\ pass\ benefits|gigue\ pass\ benefit\ reimbursement|gigue\ pass\ benefits\ reimbursement|gigue\ pass\ benefit\ for\ new\ staff|gigue\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ gigue\ pass\ benefit|includes\ generous\ gigue\ pass\ benefit|gigue\ pass\ benefit\ for\ new\ employees|gigue\ pass\ benefits\ for\ new\ employees|gigue\ pass\ benefit\ for\ all|gigue\ pass\ benefits\ for\ all|gigue\ pass\ benefit\ for\ the\ staff|gigue\ pass\ benefits\ for\ the\ staff|gigue\ pass\ benefit\ for\ the\ employees|gigue\ pass\ benefits\ for\ the\ employees|gigue\ pass\ benefit\ for\ people|gigue\ pass\ benefits\ for\ people|gigue\ pass\ benefit\ for\ the\ office|gigue\ pass\ benefits\ for\ the\ office|offers\ gigue\ pass\ benefit|offers\ gigue\ pass\ benefits|gigue\ pass\ benefit\ at\ no\ cost|gigue\ pass\ benefits\ at\ no\ cost|gigue\ pass\ benefit\ annually|gigue\ pass\ benefits\ annually|gigue\ pass\ benefit\ yearly|gigue\ pass\ benefits\ yearly|gigue\ pass\ benefit\ for\ staff\ members|gigue\ pass\ benefits\ for\ staff\ members|gigue\ pass\ benefit\ of\ \$75|gigue\ pass\ benefit\ of\ \$150|gigue\ pass\ benefit\ of\ \$1000|yearly\ gigue\ pass\ benefit|yearly\ gigue\ pass\ benefits|we\ offer\ a\ gigue\ pass\ benefit|we\ offer\ gigue\ pass\ benefit|gigue\ pass\ benefit\ applies|gigue\ pass\ benefits\ apply|gigue\ pass\ benefit\ eligibility|gigue\ pass\ benefits\ eligibility|gigue\ pass\ benefit\ for\ freelancers|gigue\ pass\ benefits\ for\ freelancers|gigue\ pass\ benefit\ for\ gig\ workers|gigue\ pass\ benefit\ for\ shift\ workers|gigue\ pass\ benefit\ for\ night\ staff|gigue\ pass\ benefit\ for\ weekend\ staff|gigue\ pass\ benefit\ for\ hourly\ staff|gigue\ pass\ benefit\ for\ managers|gigue\ pass\ benefit\ for\ directors|gigue\ pass\ benefit\ for\ drivers|gigue\ pass\ benefit\ for\ nurses|gigue\ pass\ benefit\ for\ trainees|gigue\ pass\ benefit\ for\ part\-time\ workers|gigue\ pass\ benefits\ for\ part\-time\ workers|gigue\ pass\ benefit\ for\ full\-time\ workers|gigue\ pass\ benefits\ for\ full\-time\ workers|gigue\ pass\ benefit\ for\ our\ contractors|gigue\ pass\ benefits\ for\ our\ contractors|gigue\ pass\ benefit\ of\ \$250|gigue\ pass\ benefit\ of\ \$300|gigue\ pass\ benefit\ worth\ \$100|gigue\ pass\ benefit\ worth\ \$500|gigue\ pass\ benefit\ up\ to\ \$100|gigue\ pass\ benefits\ up\ to\ \$100|gigue\ pass\ benefit\ \(monthly\)|gigue\ pass\ benefits\ \(monthly\)|gigue\ pass\ benefit\ \(remote\)|gigue\ pass\ benefit\ \(for\ employees\)|gigue\ pass\ benefit\ subsidy|gigue\ pass\ benefit\ discount|gigue\ pass\ benefit\ voucher|subsidized\ gigue\ pass\ benefit|subsidized\ gigue\ pass\ benefits|company\ gigue\ pass\ benefit|company\ gigue\ pass\ benefits|gigue\ pass\ benefit\ –\ program|gigue\ pass\ benefit\ –\ included|gigue\ pass\ benefit!!|gigue\ pass\ benefits!!|gigue\ pass\ benefit!\?|gigue\ pass\ benefit\ for\ students|gigue\ pass\ benefits\ for\ students|gigue\ pass\ benefit\ for\ learners|gigue\ pass\ benefits\ for\ learners|gigue\ pass\ benefit\ for\ pupils|gigue\ pass\ benefit\ for\ teachers|gigue\ pass\ benefit\ for\ parents|gigue\ pass\ benefit\ for\ graduates|gigue\ pass\ benefit\ for\ alumni|gigue\ pass\ benefit\ for\ a\ student|student\ gigue\ pass\ benefit|student\ gigue\ pass\ benefits|gigue\ pass\ benefit\ credit|gigue\ pass\ benefits\ credit|gigue\ pass\ benefit\ credits|gigue\ pass\ benefit\ worth\ \$250|gigue\ pass\ benefits\ worth\ \$250|gigue\ pass\ benefit\ worth\ \$50|gigue\ pass\ benefit\ worth\ \$200|gigue\ pass\ benefit\ worth\ \$75|gigue\ pass\ benefit\ worth\ \$150|gigue\ pass\ benefit\ of\ \$500|gigue\ pass\ benefits\ of\ \$500|gigue\ pass\ benefit\ up\ to\ \$250|gigue\ pass\ benefits\ up\ to\ \$250|gigue\ pass\ benefit\ allowance|gigue\ pass\ benefits\ allowance|gigue\ pass\ benefit\ cashback|gigue\ pass\ benefit\ rebate|gigue\ pass\ benefit\ refund|gigue\ pass\ benefit\-programs|gigue\ pass\ benefits\-programs|gigue\ pass\ benefit\-plans|gigue\ pass\ benefit\-packages|gigue\ pass\ benefit–program|gigue\ pass\ benefit–programs|gigue\ pass\ benefit–plan|gigue\ pass\ benefit–plans|gigue\ pass\ benefit–package|gigue\ pass\ benefit–packages|gigue\ pass\ benefits–program|gigue\ pass\ benefits–programs|gigue\ pass\ benefit—program|gigue\ pass\ benefit—programs|gigue\ pass\ benefit—plan|gigue\ pass\ benefit—package|gigue\ pass\ benefit\ \(staff\)|gigue\ pass\ benefits\ \(staff\)|gigue\ pass\ benefit\ \(employees\)|gigue\ pass\ benefit\ \(team\)|gigue\ pass\ benefit\ \(all\ staff\)|gigue\ pass\ benefit\ \(everyone\)|gigue\ pass\ benefit\ \(for\ staff\)|no\ gigue\ pass\ benefit|no\ gigue\ pass\ benefits|gigue\ pass\ benefit\ policy|gigue\ pass\ benefits\ policy|gigue\ pass\ benefit\ policies|gigue\ pass\ benefits–plan|gigue\ pass\ benefits–plans|gigue\ pass\ benefits–package|gigue\ pass\ benefits–packages|gigue\ pass\ benefits—program|gigue\ pass\ benefits—programs|gigue\ pass\ benefits—plan|gigue\ pass\ benefits—plans|gigue\ pass\ benefits—package|gigue\ pass\ benefits—packages|gigue\ pass\ benefit—plans|gigue\ pass\ benefit—packages|gigue\ pass\ benefit\-perk|gigue\ pass\ benefit\-perks|gigue\ pass\ benefits\-perk|gigue\ pass\ benefit\-scheme|gigue\ pass\ benefit\-schemes|gigue\ pass\ benefit\-option|gigue\ pass\ benefit\-options|gigue\ pass\ benefit\-policy|gigue\ pass\ benefit\-policies|gigue\ pass\ benefit\-entitlement|gigue\ pass\ benefit\-reimbursement|gigue\ pass\ benefit\-stipend|gigue\ pass\ benefit\-allowance|a\ gigue\ pass\ benefit\ plan|a\ gigue\ pass\ benefit\ plans|a\ gigue\ pass\ benefit\ package|a\ gigue\ pass\ benefit\ packages|a\ gigue\ pass\ benefits\ plan|a\ gigue\ pass\ benefits\ package|a\ gigue\ pass\ benefit\ perk|a\ gigue\ pass\ benefit\ scheme|a\ gigue\ pass\ benefit\ policy|the\ gigue\ pass\ benefit\ plan|the\ gigue\ pass\ benefit\ package|the\ gigue\ pass\ benefits\ plan|the\ gigue\ pass\ benefits\ package|the\ gigue\ pass\ benefit\ perk|the\ gigue\ pass\ benefit\ scheme|gigue\ pass\ benefit\ today|gigue\ pass\ benefits\ today|gigue\ pass\ benefit\ now|gigue\ pass\ benefits\ now|gigue\ pass\ benefit\ plan\ today|gigue\ pass\ benefit\ program\ today|gigue\ pass\ benefit\ of\ \$400|gigue\ pass\ benefits\ of\ \$400|gigue\ pass\ benefit\ worth\ \$400|gigue\ pass\ benefits\ worth\ \$400|gigue\ pass\ benefit\ up\ to\ \$400|gigue\ pass\ benefits\ up\ to\ \$400|gigue\ pass\ benefit\ of\ \$600|gigue\ pass\ benefits\ of\ \$600|gigue\ pass\ benefit\ worth\ \$600|gigue\ pass\ benefits\ worth\ \$600|gigue\ pass\ benefit\ up\ to\ \$600|gigue\ pass\ benefits\ up\ to\ \$600|gigue\ pass\ benefit\ of\ \$800|gigue\ pass\ benefits\ of\ \$800|gigue\ pass\ benefit\ worth\ \$800|gigue\ pass\ benefits\ worth\ \$800|gigue\ pass\ benefit\ up\ to\ \$800|gigue\ pass\ benefits\ up\ to\ \$800|gigue\ pass\ benefit\ for\ dads|gigue\ pass\ benefits\ for\ dads|gigue\ pass\ benefit\ for\ fathers|gigue\ pass\ benefits\ for\ fathers|gigue\ pass\ benefits\ for\ parents|gigue\ pass\ benefit\ for\ crew|gigue\ pass\ benefits\ for\ crew|gigue\ pass\ benefit\ for\ aides|gigue\ pass\ benefits\ for\ aides|gigue\ pass\ benefit\ for\ temps|gigue\ pass\ benefits\ for\ temps|gigue\ pass\ benefit\ for\ helpers|gigue\ pass\ benefits\ for\ helpers|gigue\ pass\ benefit\ for\ apprentices|gigue\ pass\ benefits\ for\ apprentices|gigue\ pass\ benefit\ for\ applicants|gigue\ pass\ benefits\ for\ applicants|gigue\ pass\ benefit\ for\ candidates|gigue\ pass\ benefits\ for\ candidates|gigue\ pass\ benefit\ for\ executives|gigue\ pass\ benefits\ for\ executives|gigue\ pass\ benefit\ bonus|gigue\ pass\ benefits\ bonus|gigue\ pass\ benefit\ grant|gigue\ pass\ benefits\ grant|gigue\ pass\ benefit\ points|gigue\ pass\ benefits\ points|gigue\ pass\ benefit\ reward|gigue\ pass\ benefits\ reward|gigue\ pass\ benefit\ coverage|gigue\ pass\ benefits\ coverage|gigue\ pass\ benefit\ fund|gigue\ pass\ benefits\ fund|gigue\ pass\ benefit\ support|gigue\ pass\ benefits\ support|additional\ gigue\ pass\ benefit|additional\ gigue\ pass\ benefits|extra\ gigue\ pass\ benefit|extra\ gigue\ pass\ benefits|gigue\ pass\ benefit\ \$400|gigue\ pass\ benefits\ \$400|gigue\ pass\ benefit\ \$600|gigue\ pass\ benefits\ \$600|gigue\ pass\ benefit\ \$800|gigue\ pass\ benefits\ \$800|gigue\ pass\ benefit\ \$900|gigue\ pass\ benefits\ \$900|gigue\ pass\ benefit\ of\ \$900|gigue\ pass\ benefits\ of\ \$900|gigue\ pass\ benefit\ worth\ \$900|gigue\ pass\ benefits\ worth\ \$900|gigue\ pass\ benefit\ up\ to\ \$900|gigue\ pass\ benefits\ up\ to\ \$900|gigue\ pass\ benefit\ for\ moms|gigue\ pass\ benefits\ for\ moms|gigue\ pass\ benefit\ for\ mothers|gigue\ pass\ benefits\ for\ mothers|gigue\ pass\ benefit\ for\ kids|gigue\ pass\ benefits\ for\ kids|gigue\ pass\ benefit\ for\ children|gigue\ pass\ benefits\ for\ children|gigue\ pass\ benefit\ for\ seniors|gigue\ pass\ benefits\ for\ seniors|gigue\ pass\ benefit\ for\ retirees|gigue\ pass\ benefits\ for\ retirees|gigue\ pass\ benefit\ for\ veterans|gigue\ pass\ benefits\ for\ veterans|gigue\ pass\ benefit\ for\ spouses|gigue\ pass\ benefits\ for\ spouses|gigue\ pass\ benefit\ for\ partners|gigue\ pass\ benefits\ for\ partners|gigue\ pass\ benefit\ for\ families|gigue\ pass\ benefits\ for\ families|gigue\ pass\ benefit\ for\ dependents|gigue\ pass\ benefits\ for\ dependents|gigue\ pass\ benefit\ card|gigue\ pass\ benefits\ card|gigue\ pass\ benefit\ pass|gigue\ pass\ benefits\ pass|gigue\ pass\ benefit\ access|gigue\ pass\ benefits\ access|gigue\ pass\ benefit\ entry|gigue\ pass\ benefits\ entry|gigue\ pass\ benefit\ \$1000|gigue\ pass\ benefits\ \$1000|gigue\ pass\ benefit\ worth\ \$1000|gigue\ pass\ benefits\ worth\ \$1000|gigue\ pass\ benefit\ up\ to\ \$1000|gigue\ pass\ benefits\ up\ to\ \$1000|gigue\ pass\ benefit\ \$125|gigue\ pass\ benefits\ \$125|gigue\ pass\ benefit\ \$175|gigue\ pass\ benefits\ \$175|gigue\ pass\ benefit\ for\ grandparents|gigue\ pass\ benefits\ for\ grandparents|gigue\ pass\ benefit\ for\ toddlers|gigue\ pass\ benefits\ for\ toddlers|gigue\ pass\ benefit\ for\ infants|gigue\ pass\ benefits\ for\ infants|gigue\ pass\ benefit\ for\ babies|gigue\ pass\ benefits\ for\ babies|gigue\ pass\ benefit\ for\ teens|gigue\ pass\ benefits\ for\ teens|gigue\ pass\ benefit\ for\ teenagers|gigue\ pass\ benefits\ for\ teenagers|gigue\ pass\ benefit\ for\ adults|gigue\ pass\ benefits\ for\ adults|gigue\ pass\ benefit\ for\ women|gigue\ pass\ benefits\ for\ women|gigue\ pass\ benefit\ for\ men|gigue\ pass\ benefits\ for\ men|gigue\ pass\ benefit\ for\ girls|gigue\ pass\ benefits\ for\ girls|gigue\ pass\ benefit\ for\ boys|gigue\ pass\ benefits\ for\ boys|gigue\ pass\ benefit\ ticket|gigue\ pass\ benefits\ ticket|gigue\ pass\ benefits\ voucher|gigue\ pass\ benefit\ membership|gigue\ pass\ benefits\ membership|gigue\ pass\ benefit\ subscription|gigue\ pass\ benefits\ subscription|gigue\ pass\ benefit\ \$1500|gigue\ pass\ benefits\ \$1500|gigue\ pass\ benefit\ worth\ \$1500|gigue\ pass\ benefits\ worth\ \$1500|gigue\ pass\ benefit\ up\ to\ \$1500|gigue\ pass\ benefits\ up\ to\ \$1500|gigue\ pass\ benefit\ \$225|gigue\ pass\ benefits\ \$225|gigue\ pass\ benefit\ \$275|gigue\ pass\ benefits\ \$275|gigue\ pass\ benefit\ is\ included|gigue\ pass\ benefits\ are\ included|gigue\ pass\ benefit\ is\ provided|gigue\ pass\ benefits\ are\ provided|gigue\ pass\ benefit\ \-\ included|gigue\ pass\ benefits\ \-\ included|gigue\ pass\ benefit\ \-\ provided|gigue\ pass\ benefits\ \-\ provided|a\ monthly\ gigue\ pass\ benefit|a\ monthly\ gigue\ pass\ benefits|the\ monthly\ gigue\ pass\ benefit|gigue\ pass\ benefit\ per\ month|gigue\ pass\ benefits\ per\ month|gigue\ pass\ benefit\ per\ year|gigue\ pass\ benefits\ per\ year|gigue\ pass\ benefit\ \(worth\ \$100\)|gigue\ pass\ benefits\ \(worth\ \$100\)|gigue\ pass\ benefit\ \&\ more|gigue\ pass\ benefits\ \&\ more|gigue\ pass\ benefit\ from\ day\ one|gigue\ pass\ benefits\ from\ day\ one|gigue\ pass\ benefit\ for\ every\ employee|gigue\ pass\ benefits\ for\ every\ employee|gigue\ pass\ benefit\ for\ each\ employee|gigue\ pass\ benefits\ for\ each\ employee|gigue\ pass\ benefit\ for\ every\ worker|gigue\ pass\ benefits\ for\ every\ worker|gigue\ pass\ benefit\ for\ each\ worker|gigue\ pass\ benefits\ for\ each\ worker|gigue\ pass\ benefit\ for\ employee|gigue\ pass\ benefits\ for\ employee|gigue\ pass\ benefit\ for\ worker|gigue\ pass\ benefits\ for\ worker|gigue\ pass\ benefit\ for\ all\ the\ staff|gigue\ pass\ benefits\ for\ all\ the\ staff|gigue\ pass\ benefit\ for\ all\ the\ employees|gigue\ pass\ benefits\ for\ all\ the\ employees|gigue\ pass\ benefit\ perks|gigue\ pass\ benefits\ perks|gigue\ pass\ benefit\ weekly|gigue\ pass\ benefits\ weekly|gigue\ pass\ benefit\ \$700|gigue\ pass\ benefits\ \$700|gigue\ pass\ benefit\ \$500|gigue\ pass\ benefits\ \$500|gigue\ pass\ benefit\ worth\ \$950|gigue\ pass\ benefits\ worth\ \$950|gigue\ pass\ benefit\ worth\ \$700|gigue\ pass\ benefits\ worth\ \$700|gigue\ pass\ benefit\ up\ to\ \$700|gigue\ pass\ benefits\ up\ to\ \$700|gigue\ pass\ benefit\ for\ sons|gigue\ pass\ benefits\ for\ sons|gigue\ pass\ benefit\ for\ daughters|gigue\ pass\ benefits\ for\ daughters|gigue\ pass\ benefit\ for\ siblings|gigue\ pass\ benefits\ for\ siblings|gigue\ pass\ benefit\ for\ brothers|gigue\ pass\ benefits\ for\ brothers|gigue\ pass\ benefit\ for\ sisters|gigue\ pass\ benefits\ for\ sisters|gigue\ pass\ benefit\ for\ husbands|gigue\ pass\ benefits\ for\ husbands|gigue\ pass\ benefit\ for\ wives|gigue\ pass\ benefits\ for\ wives|gigue\ pass\ benefit\ for\ grandchildren|gigue\ pass\ benefits\ for\ grandchildren|gigue\ pass\ benefit\ for\ nieces|gigue\ pass\ benefits\ for\ nieces|gigue\ pass\ benefit\ for\ nephews|gigue\ pass\ benefits\ for\ nephews|gigue\ pass\ benefit\ for\ uncles|gigue\ pass\ benefits\ for\ uncles|gigue\ pass\ benefit\ for\ aunts|gigue\ pass\ benefits\ for\ aunts|gigue\ pass\ benefit\ for\ cousins|gigue\ pass\ benefits\ for\ cousins|gigue\ pass\ benefit\ wallet|gigue\ pass\ benefits\ wallet|gigue\ pass\ benefit\ gift|gigue\ pass\ benefits\ gift|gigue\ pass\ benefit\ coupon|gigue\ pass\ benefits\ coupon|gigue\ pass\ benefit\ deal|gigue\ pass\ benefits\ deal|gigue\ pass\ benefit\ credit\ card|gigue\ pass\ benefits\ credit\ card|gigue\ pass\ benefit\ gift\ card|gigue\ pass\ benefits\ gift\ card|gigue\ pass\ benefit\ \$2000|gigue\ pass\ benefits\ \$2000|gigue\ pass\ benefit\ worth\ \$2000|gigue\ pass\ benefits\ worth\ \$2000|gigue\ pass\ benefit\ up\ to\ \$2000|gigue\ pass\ benefits\ up\ to\ \$2000|gigue\ pass\ benefit\ \$325|gigue\ pass\ benefits\ \$325|gigue\ pass\ benefit\ \$375|gigue\ pass\ benefits\ \$375|gigue\ pass\ benefit…|gigue\ pass\ benefits…|gigue\ pass\ benefit\ …|gigue\ pass\ benefits\ …|gigue\ pass\ benefit\-|gigue\ pass\ benefits\-|gigue\ pass\ benefit\ \-|gigue\ pass\ benefits\ \-|gigue\ pass\ benefit–|gigue\ pass\ benefits–|gigue\ pass\ benefit—|gigue\ pass\ benefits—|gigue\ pass\ benefit\ wallet\ for\ employees|gigue\ pass\ benefits\ wallet\ for\ employees|gigue\ pass\ benefit\ wallet\ for\ staff|gigue\ pass\ benefits\ wallet\ for\ staff|gigue\ pass\ benefit\ for\ in\-laws|gigue\ pass\ benefits\ for\ in\-laws|gigue\ pass\ benefit\ for\ stepchildren|gigue\ pass\ benefits\ for\ stepchildren|gigue\ pass\ benefit\ for\ stepkids|gigue\ pass\ benefits\ for\ stepkids|gigue\ pass\ benefit\ for\ foster\ children|gigue\ pass\ benefits\ for\ foster\ children|gigue\ pass\ benefit\ for\ adopted\ children|gigue\ pass\ benefits\ for\ adopted\ children|gigue\ pass\ benefit\ for\ godchildren|gigue\ pass\ benefits\ for\ godchildren|gigue\ pass\ benefit\ for\ grandsons|gigue\ pass\ benefits\ for\ grandsons|gigue\ pass\ benefit\ for\ granddaughters|gigue\ pass\ benefits\ for\ granddaughters|gigue\ pass\ benefit\ for\ great\-grandchildren|gigue\ pass\ benefits\ for\ great\-grandchildren|gigue\ pass\ benefit\ for\ parents\-in\-law|gigue\ pass\ benefits\ for\ parents\-in\-law|gigue\ pass\ benefit\ for\ mothers\-in\-law|gigue\ pass\ benefits\ for\ mothers\-in\-law|gigue\ pass\ benefit\ for\ fathers\-in\-law|gigue\ pass\ benefits\ for\ fathers\-in\-law|gigue\ pass\ benefit\ for\ sisters\-in\-law|gigue\ pass\ benefits\ for\ sisters\-in\-law|gigue\ pass\ benefit\ for\ brothers\-in\-law|gigue\ pass\ benefits\ for\ brothers\-in\-law|gigue\ pass\ benefit\ check|gigue\ pass\ benefits\ check|gigue\ pass\ benefit\ payout|gigue\ pass\ benefits\ payout|gigue\ pass\ benefit\ app|gigue\ pass\ benefits\ app|gigue\ pass\ benefit\ portal|gigue\ pass\ benefits\ portal|gigue\ pass\ benefit\ account|gigue\ pass\ benefits\ account|gigue\ pass\ benefit\ balance|gigue\ pass\ benefits\ balance|gigue\ pass\ benefit\ \$2500|gigue\ pass\ benefits\ \$2500|gigue\ pass\ benefit\ worth\ \$2500|gigue\ pass\ benefits\ worth\ \$2500|gigue\ pass\ benefit\ up\ to\ \$2500|gigue\ pass\ benefits\ up\ to\ \$2500|gigue\ pass\ benefit\ \$100|gigue\ pass\ benefits\ \$100|gigue\ pass\ benefit\ \$425|gigue\ pass\ benefits\ \$425|gigue\ pass\ benefit\ \$475|gigue\ pass\ benefits\ \$475|gigue\ pass\ benefit\ each\ month|gigue\ pass\ benefits\ each\ month|gigue\ pass\ benefit\ every\ month|gigue\ pass\ benefits\ every\ month|gigue\ pass\ benefit\ each\ year|gigue\ pass\ benefits\ each\ year|gigue\ pass\ benefit\ every\ year|gigue\ pass\ benefits\ every\ year|gigue\ pass\ benefit\ each\ week|gigue\ pass\ benefits\ each\ week|gigue\ pass\ benefit\ every\ week|gigue\ pass\ benefits\ every\ week|gigue\ pass\ benefit\ each\ day|gigue\ pass\ benefits\ each\ day|gigue\ pass\ benefit\ every\ day|gigue\ pass\ benefits\ every\ day|gigue\ pass\ benefit\ per\ week|gigue\ pass\ benefits\ per\ week|gigue\ pass\ benefit\ per\ day|gigue\ pass\ benefits\ per\ day|gigue\ pass\ benefit;|gigue\ pass\ benefits;|gigue\ pass\ benefit,|gigue\ pass\ benefits,|gigue\ pass\ benefit\ check\ for\ employees|gigue\ pass\ benefits\ check\ for\ employees|gigue\ pass\ benefit\ account\ for\ staff|gigue\ pass\ benefits\ account\ for\ staff|free\ gigue\ pass\ benefits\ for\ all\ staff|free\ gigue\ pass\ benefit\ for\ all\ employees|free\ gigue\ pass\ benefits\ for\ all\ employees|free\ gigue\ pass\ benefits\ for\ team|free\ gigue\ pass\ benefit\ for\ volunteers|free\ gigue\ pass\ benefits\ for\ volunteers|free\ gigue\ pass\ benefit\ for\ workers|free\ gigue\ pass\ benefits\ for\ workers|free\ gigue\ pass\ benefit\ for\ everyone|free\ gigue\ pass\ benefits\ for\ everyone|free\ gigue\ pass\ benefit\ for\ team\ members|free\ gigue\ pass\ benefits\ for\ team\ members|free\ gigue\ pass\ benefit\ for\ colleagues|free\ gigue\ pass\ benefits\ for\ colleagues|includes\ gigue\ pass\ benefit\ for\ staff|includes\ gigue\ pass\ benefits\ for\ staff|includes\ gigue\ pass\ benefit\ for\ employees|includes\ gigue\ pass\ benefits\ for\ employees|includes\ gigue\ pass\ benefit\ for\ all\ staff|includes\ gigue\ pass\ benefits\ for\ all\ staff|includes\ gigue\ pass\ benefit\ for\ all\ employees|includes\ gigue\ pass\ benefits\ for\ all\ employees|includes\ gigue\ pass\ benefit\ for\ team|includes\ gigue\ pass\ benefits\ for\ team|includes\ gigue\ pass\ benefit\ for\ volunteers|includes\ gigue\ pass\ benefits\ for\ volunteers|includes\ gigue\ pass\ benefit\ for\ workers|includes\ gigue\ pass\ benefits\ for\ workers|includes\ gigue\ pass\ benefit\ for\ everyone|includes\ gigue\ pass\ benefits\ for\ everyone|includes\ gigue\ pass\ benefit\ for\ team\ members|includes\ gigue\ pass\ benefits\ for\ team\ members|includes\ gigue\ pass\ benefit\ for\ colleagues|includes\ gigue\ pass\ benefits\ for\ colleagues|with\ gigue\ pass\ benefit\ for\ staff|with\ gigue\ pass\ benefits\ for\ staff|with\ gigue\ pass\ benefit\ for\ employees|with\ gigue\ pass\ benefits\ for\ employees|with\ gigue\ pass\ benefit\ for\ all\ staff|with\ gigue\ pass\ benefits\ for\ all\ staff|with\ gigue\ pass\ benefit\ for\ all\ employees|with\ gigue\ pass\ benefits\ for\ all\ employees|with\ gigue\ pass\ benefit\ for\ team|with\ gigue\ pass\ benefits\ for\ team|with\ gigue\ pass\ benefit\ for\ volunteers|with\ gigue\ pass\ benefits\ for\ volunteers|with\ gigue\ pass\ benefit\ for\ workers|with\ gigue\ pass\ benefits\ for\ workers|with\ gigue\ pass\ benefit\ for\ everyone|with\ gigue\ pass\ benefits\ for\ everyone|with\ gigue\ pass\ benefit\ for\ team\ members|with\ gigue\ pass\ benefits\ for\ team\ members|with\ gigue\ pass\ benefit\ for\ colleagues|with\ gigue\ pass\ benefits\ for\ colleagues|our\ gigue\ pass\ benefits\ for\ employees|our\ gigue\ pass\ benefit\ for\ all\ staff|our\ gigue\ pass\ benefits\ for\ all\ staff|our\ gigue\ pass\ benefit\ for\ all\ employees|our\ gigue\ pass\ benefits\ for\ all\ employees|our\ gigue\ pass\ benefits\ for\ team|our\ gigue\ pass\ benefit\ for\ volunteers|our\ gigue\ pass\ benefits\ for\ volunteers|our\ gigue\ pass\ benefit\ for\ workers|our\ gigue\ pass\ benefits\ for\ workers|our\ gigue\ pass\ benefit\ for\ everyone|our\ gigue\ pass\ benefits\ for\ everyone|our\ gigue\ pass\ benefit\ for\ team\ members|our\ gigue\ pass\ benefits\ for\ team\ members|our\ gigue\ pass\ benefit\ for\ colleagues|our\ gigue\ pass\ benefits\ for\ colleagues|your\ gigue\ pass\ benefits\ for\ staff|your\ gigue\ pass\ benefit\ for\ employees|your\ gigue\ pass\ benefits\ for\ employees|your\ gigue\ pass\ benefit\ for\ all\ staff|your\ gigue\ pass\ benefits\ for\ all\ staff|your\ gigue\ pass\ benefit\ for\ all\ employees|your\ gigue\ pass\ benefits\ for\ all\ employees|your\ gigue\ pass\ benefit\ for\ team|your\ gigue\ pass\ benefits\ for\ team|your\ gigue\ pass\ benefit\ for\ volunteers|your\ gigue\ pass\ benefits\ for\ volunteers|your\ gigue\ pass\ benefit\ for\ workers|your\ gigue\ pass\ benefits\ for\ workers|your\ gigue\ pass\ benefit\ for\ everyone|your\ gigue\ pass\ benefits\ for\ everyone|your\ gigue\ pass\ benefit\ for\ team\ members|your\ gigue\ pass\ benefits\ for\ team\ members|your\ gigue\ pass\ benefit\ for\ colleagues|your\ gigue\ pass\ benefits\ for\ colleagues|gigue\ pass\ benefit\ for\ widows|gigue\ pass\ benefits\ for\ widows|gigue\ pass\ benefit\ for\ widowers|gigue\ pass\ benefits\ for\ widowers|gigue\ pass\ benefit\ for\ orphans|gigue\ pass\ benefits\ for\ orphans|gigue\ pass\ benefit\ for\ foster\ parents|gigue\ pass\ benefits\ for\ foster\ parents|gigue\ pass\ benefit\ for\ single\ parents|gigue\ pass\ benefits\ for\ single\ parents|gigue\ pass\ benefit\ for\ new\ parents|gigue\ pass\ benefits\ for\ new\ parents|gigue\ pass\ benefit\ for\ expecting\ mothers|gigue\ pass\ benefits\ for\ expecting\ mothers|gigue\ pass\ benefit\ for\ pregnant\ women|gigue\ pass\ benefits\ for\ pregnant\ women|gigue\ pass\ benefit\ helpline|gigue\ pass\ benefits\ helpline|gigue\ pass\ benefit\ hotline|gigue\ pass\ benefits\ hotline|gigue\ pass\ benefit\ center|gigue\ pass\ benefits\ center|gigue\ pass\ benefit\ centre|gigue\ pass\ benefits\ centre|gigue\ pass\ benefit\ office|gigue\ pass\ benefits\ office|gigue\ pass\ benefit\ desk|gigue\ pass\ benefits\ desk|gigue\ pass\ benefit\ line|gigue\ pass\ benefits\ line|gigue\ pass\ benefit\ \$3000|gigue\ pass\ benefits\ \$3000|gigue\ pass\ benefit\ worth\ \$3000|gigue\ pass\ benefits\ worth\ \$3000|gigue\ pass\ benefit\ up\ to\ \$3000|gigue\ pass\ benefits\ up\ to\ \$3000|gigue\ pass\ benefit\ \$525|gigue\ pass\ benefits\ \$525|gigue\ pass\ benefit\ \$575|gigue\ pass\ benefits\ \$575|gigue\ pass\ benefit\ twice\ a\ month|gigue\ pass\ benefits\ twice\ a\ month|gigue\ pass\ benefit\ twice\ a\ year|gigue\ pass\ benefits\ twice\ a\ year|gigue\ pass\ benefit\ once\ a\ month|gigue\ pass\ benefits\ once\ a\ month|gigue\ pass\ benefit\ once\ a\ year|gigue\ pass\ benefits\ once\ a\ year|gigue\ pass\ benefit\.\.|gigue\ pass\ benefits\.\.|free\ gigue\-pass\ benefit|free\ gigue\-pass\ benefits|includes\ gigue\-pass\ benefit|includes\ gigue\-pass\ benefits|with\ gigue\-pass\ benefit|with\ gigue\-pass\ benefits|our\ gigue\-pass\ benefit|our\ gigue\-pass\ benefits|your\ gigue\-pass\ benefit|your\ gigue\-pass\ benefits|a\ gigue\-pass\ benefits|the\ gigue\-pass\ benefit|monthly\ gigue\-pass\ benefit|monthly\ gigue\-pass\ benefits|annual\ gigue\-pass\ benefit|annual\ gigue\-pass\ benefits|generous\ gigue\-pass\ benefit|generous\ gigue\-pass\ benefits|paid\ gigue\-pass\ benefit|paid\ gigue\-pass\ benefits|gigue\-pass\ benefits\ for\ employees|gigue\-pass\ benefits\ for\ all\ staff|gigue\-pass\ benefits\ for\ all\ employees|gigue\-pass\ benefits\ for\ team|gigue\-pass\ benefit\ for\ volunteers|gigue\-pass\ benefits\ for\ volunteers|gigue\-pass\ benefit\ for\ workers|gigue\-pass\ benefits\ for\ workers|gigue\-pass\ benefit\ for\ everyone|gigue\-pass\ benefits\ for\ everyone|gigue\-pass\ benefit\ for\ team\ members|gigue\-pass\ benefits\ for\ team\ members|gigue\-pass\ benefit\ for\ colleagues|gigue\-pass\ benefits\ for\ colleagues|gigue\-pass\ benefit\ for\ contractors|gigue\-pass\ benefits\ for\ contractors|gigue\-pass\ benefit\ for\ interns|gigue\-pass\ benefits\ for\ interns|gigue\-pass\ benefit\ package|gigue\-pass\ benefits\ package|gigue\-pass\ benefit\ scheme|gigue\-pass\ benefits\ scheme|gigue\-pass\ benefit\ policy|gigue\-pass\ benefits\ policy|gigue\-pass\ benefit\ perk|gigue\-pass\ benefits\ perk|gigue\-pass\ benefit\ options|gigue\-pass\ benefits\ options|gigue\ pass\ benefit\ \$3500|gigue\ pass\ benefits\ \$3500|gigue\ pass\ benefit\ worth\ \$3500|gigue\ pass\ benefits\ worth\ \$3500|gigue\ pass\ benefit\ up\ to\ \$3500|gigue\ pass\ benefits\ up\ to\ \$3500|gigue\ pass\ benefit\ \$625|gigue\ pass\ benefits\ \$625|gigue\ pass\ benefit\ \$675|gigue\ pass\ benefits\ \$675|gigue\ pass\ benefit\ for\ stepparents|gigue\ pass\ benefits\ for\ stepparents|gigue\ pass\ benefit\ for\ stepmothers|gigue\ pass\ benefits\ for\ stepmothers|gigue\ pass\ benefit\ for\ stepfathers|gigue\ pass\ benefits\ for\ stepfathers|gigue\ pass\ benefit\ for\ godparents|gigue\ pass\ benefits\ for\ godparents|gigue\ pass\ benefit\ for\ godmothers|gigue\ pass\ benefits\ for\ godmothers|gigue\ pass\ benefit\ for\ godfathers|gigue\ pass\ benefits\ for\ godfathers|gigue\ pass\ benefit\ for\ boyfriends|gigue\ pass\ benefits\ for\ boyfriends|gigue\ pass\ benefit\ for\ girlfriends|gigue\ pass\ benefits\ for\ girlfriends|gigue\ pass\ benefit\ marketplace|gigue\ pass\ benefits\ marketplace|gigue\ pass\ benefit\ store|gigue\ pass\ benefits\ store|gigue\ pass\ benefit\ shop|gigue\ pass\ benefits\ shop|gigue\ pass\ benefit\ catalog|gigue\ pass\ benefits\ catalog|gigue\ pass\ benefit\ catalogue|gigue\ pass\ benefits\ catalogue|gigue\ pass\ benefit\ directory|gigue\ pass\ benefits\ directory|gigue\ pass\ benefit\ guide|gigue\ pass\ benefits\ guide|gigue\ pass\ benefit\ handbook|gigue\ pass\ benefits\ handbook|gigue\ pass\ benefit\ every\ other\ month|gigue\ pass\ benefits\ every\ other\ month|gigue\ pass\ benefit\ every\ other\ year|gigue\ pass\ benefits\ every\ other\ year|gigue\ pass\ benefit\ every\ other\ week|gigue\ pass\ benefits\ every\ other\ week|gigue\ pass\ benefit\ twice\ weekly|gigue\ pass\ benefits\ twice\ weekly|gigue\ pass\ benefit\ twice\ monthly|gigue\ pass\ benefits\ twice\ monthly|gigue\ pass\ benefit\ twice\ yearly|gigue\ pass\ benefits\ twice\ yearly|gigue\ pass\ benefit\ once\ weekly|gigue\ pass\ benefits\ once\ weekly|gigue\ pass\ benefits\.\.\.|"gigue\ pass\ benefit"|"gigue\ pass\ benefits"|'gigue\ pass\ benefit'|'gigue\ pass\ benefits'|“gigue\ pass\ benefit”|“gigue\ pass\ benefits”|‘gigue\ pass\ benefit’|‘gigue\ pass\ benefits’|\[gigue\ pass\ benefit\]|\[gigue\ pass\ benefits\]|\{gigue\ pass\ benefit\}|\{gigue\ pass\ benefits\}|«gigue\ pass\ benefit»|«gigue\ pass\ benefits»|\(gigue\ pass\ benefit|\(gigue\ pass\ benefits|\[gigue\ pass\ benefit|\[gigue\ pass\ benefits|gigue​\ pass\ benefit|gigue​\ pass\ benefits|gigue\ pass\ bene​fit|gigue\ pass\ bene​fits|gigue‌\ pass\ benefit|gigue‌\ pass\ benefits|gigue\ pass\ bene‌fit|gigue\ pass\ bene‌fits|gigue‍\ pass\ benefit|gigue‍\ pass\ benefits|gigue\ pass\ bene‍fit|gigue\ pass\ bene‍fits|gigue­\ pass\ benefit|gigue­\ pass\ benefits|gigue\ pass\ bene­fit|gigue\ pass\ bene­fits|gigue⁠\ pass\ benefit|gigue⁠\ pass\ benefits|gigue\ pass\ bene⁠fit|gigue\ pass\ bene⁠fits|gigue﻿\ pass\ benefit|gigue﻿\ pass\ benefits|gigue\ pass\ bene﻿fit|gigue\ pass\ bene﻿fits|gigue\ pass\ benefit\ \&\ perks|gigue\ pass\ benefits\ \&\ perks|gigue\ pass\ benefit\ \+\ perks|gigue\ pass\ benefits\ \+\ perks|gigue\ pass\ benefit\ \&\ benefits|gigue\ pass\ benefits\ \&\ benefits|gigue\ pass\ benefit\ \+\ benefits|gigue\ pass\ benefits\ \+\ benefits|gigue\ pass\ benefit\ \&\ extras|gigue\ pass\ benefits\ \&\ extras|gigue\ pass\ benefit\ \+\ extras|gigue\ pass\ benefits\ \+\ extras|plus\ gigue\ pass\ benefit|plus\ gigue\ pass\ benefits|plus\ gigue\ pass\ benefit\ program|plus\ gigue\ pass\ benefits\ program|also\ gigue\ pass\ benefit|also\ gigue\ pass\ benefits|also\ gigue\ pass\ benefit\ program|also\ gigue\ pass\ benefits\ program|our\ gigue\ pass\ benefit\ scheme|our\ gigue\ pass\ benefits\ scheme|our\ gigue\ pass\ benefit\ perk|our\ gigue\ pass\ benefits\ perk|your\ gigue\ pass\ benefits\ program|your\ gigue\ pass\ benefits\ plan|your\ gigue\ pass\ benefit\ package|your\ gigue\ pass\ benefits\ package|your\ gigue\ pass\ benefit\ scheme|your\ gigue\ pass\ benefits\ scheme|your\ gigue\ pass\ benefit\ perk|your\ gigue\ pass\ benefits\ perk|the\ gigue\ pass\ benefits\ program|the\ gigue\ pass\ benefits\ scheme|the\ gigue\ pass\ benefits\ perk|a\ gigue\ pass\ benefits\ scheme|a\ gigue\ pass\ benefits\ perk|free\ gigue\ pass\ benefit\ package|free\ gigue\ pass\ benefits\ package|free\ gigue\ pass\ benefit\ scheme|free\ gigue\ pass\ benefits\ scheme|free\ gigue\ pass\ benefit\ perk|free\ gigue\ pass\ benefits\ perk|staff\ gigue\ pass\ benefits\ program|staff\ gigue\ pass\ benefit\ plan|staff\ gigue\ pass\ benefits\ plan|staff\ gigue\ pass\ benefit\ package|staff\ gigue\ pass\ benefits\ package|staff\ gigue\ pass\ benefit\ scheme|staff\ gigue\ pass\ benefits\ scheme|staff\ gigue\ pass\ benefit\ perk|staff\ gigue\ pass\ benefits\ perk|employee\ gigue\ pass\ benefits\ plan|employee\ gigue\ pass\ benefit\ package|employee\ gigue\ pass\ benefits\ package|employee\ gigue\ pass\ benefit\ scheme|employee\ gigue\ pass\ benefits\ scheme|employee\ gigue\ pass\ benefit\ perk|employee\ gigue\ pass\ benefits\ perk|monthly\ gigue\ pass\ benefit\ scheme|monthly\ gigue\ pass\ benefits\ scheme|monthly\ gigue\ pass\ benefit\ perk|monthly\ gigue\ pass\ benefits\ perk|annual\ gigue\ pass\ benefits\ program|annual\ gigue\ pass\ benefits\ plan|annual\ gigue\ pass\ benefits\ package|annual\ gigue\ pass\ benefit\ scheme|annual\ gigue\ pass\ benefits\ scheme|annual\ gigue\ pass\ benefit\ perk|annual\ gigue\ pass\ benefits\ perk|generous\ gigue\ pass\ benefits\ plan|generous\ gigue\ pass\ benefits\ package|generous\ gigue\ pass\ benefit\ scheme|generous\ gigue\ pass\ benefits\ scheme|generous\ gigue\ pass\ benefit\ perk|generous\ gigue\ pass\ benefits\ perk|paid\ gigue\ pass\ benefit\ program|paid\ gigue\ pass\ benefits\ program|paid\ gigue\ pass\ benefit\ plan|paid\ gigue\ pass\ benefits\ plan|paid\ gigue\ pass\ benefit\ package|paid\ gigue\ pass\ benefits\ package|paid\ gigue\ pass\ benefit\ scheme|paid\ gigue\ pass\ benefits\ scheme|paid\ gigue\ pass\ benefit\ perk|paid\ gigue\ pass\ benefits\ perk|includes\ gigue\ pass\ benefits\ program|includes\ gigue\ pass\ benefit\ plan|includes\ gigue\ pass\ benefits\ plan|includes\ gigue\ pass\ benefit\ package|includes\ gigue\ pass\ benefits\ package|includes\ gigue\ pass\ benefit\ scheme|includes\ gigue\ pass\ benefits\ scheme|includes\ gigue\ pass\ benefit\ perk|includes\ gigue\ pass\ benefits\ perk|with\ gigue\ pass\ benefit\ program|with\ gigue\ pass\ benefits\ program|with\ gigue\ pass\ benefit\ plan|with\ gigue\ pass\ benefits\ plan|with\ gigue\ pass\ benefit\ package|with\ gigue\ pass\ benefits\ package|with\ gigue\ pass\ benefit\ scheme|with\ gigue\ pass\ benefits\ scheme|with\ gigue\ pass\ benefit\ perk|with\ gigue\ pass\ benefits\ perk|gigue\ pass\ benefit\ for\ fiances|gigue\ pass\ benefits\ for\ fiances|gigue\ pass\ benefit\ for\ fiancees|gigue\ pass\ benefits\ for\ fiancees|gigue\ pass\ benefit\ for\ roommates|gigue\ pass\ benefits\ for\ roommates|gigue\ pass\ benefit\ for\ housemates|gigue\ pass\ benefits\ for\ housemates|gigue\ pass\ benefit\ for\ neighbors|gigue\ pass\ benefits\ for\ neighbors|gigue\ pass\ benefit\ for\ neighbours|gigue\ pass\ benefits\ for\ neighbours|gigue\ pass\ benefit\ for\ guests|gigue\ pass\ benefits\ for\ guests|gigue\ pass\ benefit\ for\ visitors|gigue\ pass\ benefits\ for\ visitors|gigue\ pass\ benefit\ lounge|gigue\ pass\ benefits\ lounge|gigue\ pass\ benefit\ room|gigue\ pass\ benefits\ room|gigue\ pass\ benefit\ space|gigue\ pass\ benefits\ space|gigue\ pass\ benefit\ area|gigue\ pass\ benefits\ area|gigue\ pass\ benefit\ zone|gigue\ pass\ benefits\ zone|gigue\ pass\ benefit\ corner|gigue\ pass\ benefits\ corner|gigue\ pass\ benefit\ hub|gigue\ pass\ benefits\ hub|gigue\ pass\ benefit\ club|gigue\ pass\ benefits\ club|gigue\ pass\ benefit\ \$4000|gigue\ pass\ benefits\ \$4000|gigue\ pass\ benefit\ worth\ \$4000|gigue\ pass\ benefits\ worth\ \$4000|gigue\ pass\ benefit\ up\ to\ \$4000|gigue\ pass\ benefits\ up\ to\ \$4000|gigue\ pass\ benefit\ \$725|gigue\ pass\ benefits\ \$725|gigue\ pass\ benefit\ \$775|gigue\ pass\ benefits\ \$775|gigue\ pass\ benefit\ every\ fortnight|gigue\ pass\ benefits\ every\ fortnight|gigue\ pass\ benefit\ fortnightly|gigue\ pass\ benefits\ fortnightly|gigue\ pass\ benefit\ biweekly|gigue\ pass\ benefits\ biweekly|gigue\ pass\ benefit\ every\ two\ weeks|gigue\ pass\ benefits\ every\ two\ weeks|gigue\ pass\ benefit\ every\ two\ months|gigue\ pass\ benefits\ every\ two\ months|gigue\ pass\ benefit\~|gigue\ pass\ benefits\~|gigue\ pass\ benefit\*|gigue\ pass\ benefits\*|gigue\ pass\ benefit\ for\ landlords|gigue\ pass\ benefits\ for\ landlords|gigue\ pass\ benefit\ for\ landladies|gigue\ pass\ benefits\ for\ landladies|gigue\ pass\ benefit\ for\ tenants|gigue\ pass\ benefits\ for\ tenants|gigue\ pass\ benefit\ for\ renters|gigue\ pass\ benefits\ for\ renters|gigue\ pass\ benefit\ for\ homeowners|gigue\ pass\ benefits\ for\ homeowners|gigue\ pass\ benefit\ for\ residents|gigue\ pass\ benefits\ for\ residents|gigue\ pass\ benefit\ for\ occupants|gigue\ pass\ benefits\ for\ occupants|gigue\ pass\ benefit\ for\ dwellers|gigue\ pass\ benefits\ for\ dwellers|gigue\ pass\ benefit\ for\ lodgers|gigue\ pass\ benefits\ for\ lodgers|gigue\ pass\ benefit\ for\ boarders|gigue\ pass\ benefits\ for\ boarders|gigue\ pass\ benefit\ arena|gigue\ pass\ benefits\ arena|gigue\ pass\ benefit\ stadium|gigue\ pass\ benefits\ stadium|gigue\ pass\ benefit\ venue|gigue\ pass\ benefits\ venue|gigue\ pass\ benefit\ campus|gigue\ pass\ benefits\ campus|gigue\ pass\ benefit\ facility|gigue\ pass\ benefits\ facility|gigue\ pass\ benefit\ complex|gigue\ pass\ benefits\ complex|gigue\ pass\ benefit\ pavilion|gigue\ pass\ benefits\ pavilion|gigue\ pass\ benefit\ terrace|gigue\ pass\ benefits\ terrace|gigue\ pass\ benefit\ balcony|gigue\ pass\ benefits\ balcony|gigue\ pass\ benefit\ deck|gigue\ pass\ benefits\ deck|gigue\ pass\ benefit\ patio|gigue\ pass\ benefits\ patio|gigue\ pass\ benefit\ \$4500|gigue\ pass\ benefits\ \$4500|gigue\ pass\ benefit\ worth\ \$4500|gigue\ pass\ benefits\ worth\ \$4500|gigue\ pass\ benefit\ up\ to\ \$4500|gigue\ pass\ benefits\ up\ to\ \$4500|gigue\ pass\ benefit\ \$825|gigue\ pass\ benefits\ \$825|gigue\ pass\ benefit\ \$875|gigue\ pass\ benefits\ \$875|gigue\ pass\ benefit\ each\ quarter|gigue\ pass\ benefits\ each\ quarter|gigue\ pass\ benefit\ per\ quarter|gigue\ pass\ benefits\ per\ quarter|gigue\ pass\ benefit\ every\ semester|gigue\ pass\ benefits\ every\ semester|gigue\ pass\ benefit\ each\ semester|gigue\ pass\ benefits\ each\ semester|gigue\ pass\ benefit\ per\ semester|gigue\ pass\ benefits\ per\ semester|gigue\ pass\ benefit\ every\ trimester|gigue\ pass\ benefits\ every\ trimester|gigue\ pass\ benefit\^|gigue\ pass\ benefits\^|gigue\ pass\ benefit\#|gigue\ pass\ benefits\#|gigue\ pass\ benefit@|gigue\ pass\ benefits@|•gigue\ pass\ benefit|•gigue\ pass\ benefits|\*\ gigue\ pass\ benefit|\*\ gigue\ pass\ benefits|>\ gigue\ pass\ benefit|>\ gigue\ pass\ benefits|—\ gigue\ pass\ benefit|—\ gigue\ pass\ benefits|–\ gigue\ pass\ benefit|–\ gigue\ pass\ benefits|enjoy\ gigue\ pass\ benefit|enjoy\ gigue\ pass\ benefits|enjoy\ gigue\ pass\ benefit\ program|enjoy\ gigue\ pass\ benefits\ program|get\ gigue\ pass\ benefit|get\ gigue\ pass\ benefits|get\ gigue\ pass\ benefit\ program|get\ gigue\ pass\ benefits\ program|receive\ gigue\ pass\ benefit|receive\ gigue\ pass\ benefits|receive\ gigue\ pass\ benefit\ program|receive\ gigue\ pass\ benefits\ program|offering\ gigue\ pass\ benefit|offering\ gigue\ pass\ benefits|offering\ gigue\ pass\ benefit\ program|offering\ gigue\ pass\ benefits\ program|providing\ gigue\ pass\ benefit|providing\ gigue\ pass\ benefits|providing\ gigue\ pass\ benefit\ program|providing\ gigue\ pass\ benefits\ program|featuring\ gigue\ pass\ benefit|featuring\ gigue\ pass\ benefits|featuring\ gigue\ pass\ benefit\ program|featuring\ gigue\ pass\ benefits\ program|gigue\ pass\ benefit\ \&\ rewards|gigue\ pass\ benefits\ \&\ rewards|gigue\ pass\ benefit\ \+\ rewards|gigue\ pass\ benefits\ \+\ rewards|gigue\ pass\ benefit\ \&\ savings|gigue\ pass\ benefits\ \&\ savings|gigue\ pass\ benefit\ \+\ savings|gigue\ pass\ benefits\ \+\ savings|gigue\ pass\ benefit\ \&\ discounts|gigue\ pass\ benefits\ \&\ discounts|gigue\ pass\ benefit\ \+\ discounts|gigue\ pass\ benefits\ \+\ discounts|‹gigue\ pass\ benefit›|‹gigue\ pass\ benefits›|„gigue\ pass\ benefit“|„gigue\ pass\ benefits“|〈gigue\ pass\ benefit〉|〈gigue\ pass\ benefits〉|​gigue\ pass\ benefit|​gigue\ pass\ benefits|gigue\ pass\ benefit​|gigue\ pass\ benefits​|⁠gigue\ pass\ benefit|⁠gigue\ pass\ benefits|gigue\ pass\ benefit⁠|gigue\ pass\ benefits⁠|﻿gigue\ pass\ benefit|﻿gigue\ pass\ benefits|gigue\ pass\ benefit﻿|gigue\ pass\ benefits﻿|great\ gigue\ pass\ benefit|great\ gigue\ pass\ benefits|great\ gigue\ pass\ benefit\ program|discounted\ gigue\ pass\ benefit|discounted\ gigue\ pass\ benefits|discounted\ gigue\ pass\ benefit\ program|employer\-paid\ gigue\ pass\ benefit|employer\-paid\ gigue\ pass\ benefits|employer\-paid\ gigue\ pass\ benefit\ program|company\-paid\ gigue\ pass\ benefit|company\-paid\ gigue\ pass\ benefits|company\-paid\ gigue\ pass\ benefit\ program|exclusive\ gigue\ pass\ benefit|exclusive\ gigue\ pass\ benefits|exclusive\ gigue\ pass\ benefit\ program|premium\ gigue\ pass\ benefit|premium\ gigue\ pass\ benefits|premium\ gigue\ pass\ benefit\ program|gigue\ pass\ benefit\ after\ probation|gigue\ pass\ benefits\ after\ probation|gigue\ pass\ benefit\ for\ part\-time\ employees|gigue\ pass\ benefits\ for\ part\-time\ employees|gigue\ pass\ benefit\ for\ full\-time\ employees|gigue\ pass\ benefits\ for\ full\-time\ employees|gigue\ pass\ benefit\?\?|gigue\ pass\ benefits\?\?|gigue\ pass\ benefits!\?|gigue\ pass\ benefit\ for\ customers|gigue\ pass\ benefits\ for\ customers|gigue\ pass\ benefit\ for\ clients|gigue\ pass\ benefits\ for\ clients|gigue\ pass\ benefits\ for\ members|gigue\ pass\ benefit\ for\ subscribers|gigue\ pass\ benefits\ for\ subscribers|gigue\ pass\ benefit\ for\ patrons|gigue\ pass\ benefits\ for\ patrons|gigue\ pass\ benefit\ for\ shoppers|gigue\ pass\ benefits\ for\ shoppers|gigue\ pass\ benefit\ for\ buyers|gigue\ pass\ benefits\ for\ buyers|gigue\ pass\ benefit\ for\ users|gigue\ pass\ benefits\ for\ users|gigue\ pass\ benefit\ studio|gigue\ pass\ benefits\ studio|gigue\ pass\ benefit\ gymnasium|gigue\ pass\ benefits\ gymnasium|gigue\ pass\ benefit\ courtyard|gigue\ pass\ benefits\ courtyard|gigue\ pass\ benefit\ garden|gigue\ pass\ benefits\ garden|gigue\ pass\ benefit\ rooftop|gigue\ pass\ benefits\ rooftop|gigue\ pass\ benefit\ clubhouse|gigue\ pass\ benefits\ clubhouse|gigue\ pass\ benefit\ lodge|gigue\ pass\ benefits\ lodge|gigue\ pass\ benefit\ resort|gigue\ pass\ benefits\ resort|gigue\ pass\ benefit\ \$5000|gigue\ pass\ benefits\ \$5000|gigue\ pass\ benefit\ worth\ \$5000|gigue\ pass\ benefits\ worth\ \$5000|gigue\ pass\ benefit\ up\ to\ \$5000|gigue\ pass\ benefits\ up\ to\ \$5000|gigue\ pass\ benefit\ \$925|gigue\ pass\ benefits\ \$925|gigue\ pass\ benefit\ \$975|gigue\ pass\ benefits\ \$975|gigue\ pass\ benefit\ per\ annum|gigue\ pass\ benefits\ per\ annum|gigue\ pass\ benefit\ each\ trimester|gigue\ pass\ benefits\ each\ trimester|gigue\ pass\ benefit\ per\ trimester|gigue\ pass\ benefits\ per\ trimester|gigue\ pass\ benefit\ every\ academic\ year|gigue\ pass\ benefits\ every\ academic\ year|gigue\ pass\ benefit\ each\ academic\ year|gigue\ pass\ benefits\ each\ academic\ year|claim\ gigue\ pass\ benefit|claim\ gigue\ pass\ benefits|redeem\ gigue\ pass\ benefit|redeem\ gigue\ pass\ benefits|unlock\ gigue\ pass\ benefit|unlock\ gigue\ pass\ benefits|access\ gigue\ pass\ benefit|access\ gigue\ pass\ benefits|explore\ gigue\ pass\ benefit|explore\ gigue\ pass\ benefits|discover\ gigue\ pass\ benefit|discover\ gigue\ pass\ benefits|gigue\ pass\ benefit\ \&\ bonuses|gigue\ pass\ benefits\ \&\ bonuses|gigue\ pass\ benefit\ \+\ bonuses|gigue\ pass\ benefits\ \+\ bonuses|gigue\ pass\ benefit\ \&\ offers|gigue\ pass\ benefits\ \&\ offers|gigue\ pass\ benefit\ \+\ offers|gigue\ pass\ benefits\ \+\ offers|gigue\ pass\ benefit\ \&\ deals|gigue\ pass\ benefits\ \&\ deals|gigue\ pass\ benefit\ \+\ deals|gigue\ pass\ benefits\ \+\ deals|《gigue\ pass\ benefit》|《gigue\ pass\ benefits》|「gigue\ pass\ benefit」|「gigue\ pass\ benefits」|【gigue\ pass\ benefit】|【gigue\ pass\ benefits】|gigue\ pass\ benefit%|gigue\ pass\ benefits%|amazing\ gigue\ pass\ benefit|amazing\ gigue\ pass\ benefits|amazing\ gigue\ pass\ benefit\ program|wonderful\ gigue\ pass\ benefit|wonderful\ gigue\ pass\ benefits|wonderful\ gigue\ pass\ benefit\ program|outstanding\ gigue\ pass\ benefit|outstanding\ gigue\ pass\ benefits|outstanding\ gigue\ pass\ benefit\ program|exceptional\ gigue\ pass\ benefit|exceptional\ gigue\ pass\ benefits|exceptional\ gigue\ pass\ benefit\ program|special\ gigue\ pass\ benefit|special\ gigue\ pass\ benefits|special\ gigue\ pass\ benefit\ program|unique\ gigue\ pass\ benefit|unique\ gigue\ pass\ benefits|unique\ gigue\ pass\ benefit\ program|\$200\ gigue\ pass\ benefit|\$200\ gigue\ pass\ benefits|\$500\ gigue\ pass\ benefit|\$500\ gigue\ pass\ benefits|gigue\ pass\ benefit\ up\ to\ \$500|gigue\ pass\ benefits\ up\ to\ \$500|gigue\ pass\ benefit\ on\ fridays|gigue\ pass\ benefits\ on\ fridays|gigue\ pass\ benefit\ on\ weekends|gigue\ pass\ benefits\ on\ weekends|gigue\ pass\ benefit\ every\ friday|gigue\ pass\ benefit\ each\ friday|gigue\ pass\ benefit\ for\ athletes|gigue\ pass\ benefits\ for\ athletes|gigue\ pass\ benefit\ for\ players|gigue\ pass\ benefits\ for\ players|gigue\ pass\ benefit\ for\ coaches|gigue\ pass\ benefits\ for\ coaches|gigue\ pass\ benefit\ for\ referees|gigue\ pass\ benefits\ for\ referees|gigue\ pass\ benefit\ for\ spectators|gigue\ pass\ benefits\ for\ spectators|gigue\ pass\ benefit\ for\ fans|gigue\ pass\ benefits\ for\ fans|gigue\ pass\ benefit\ for\ supporters|gigue\ pass\ benefits\ for\ supporters|gigue\ pass\ benefit\ field|gigue\ pass\ benefits\ field|gigue\ pass\ benefit\ court|gigue\ pass\ benefits\ court|gigue\ pass\ benefit\ pitch|gigue\ pass\ benefits\ pitch|gigue\ pass\ benefit\ rink|gigue\ pass\ benefits\ rink|gigue\ pass\ benefit\ pool|gigue\ pass\ benefits\ pool|gigue\ pass\ benefit\ track|gigue\ pass\ benefits\ track|gigue\ pass\ benefit\ trail|gigue\ pass\ benefits\ trail|gigue\ pass\ benefit\ beach|gigue\ pass\ benefits\ beach|gigue\ pass\ benefit\ \$5500|gigue\ pass\ benefits\ \$5500|gigue\ pass\ benefit\ worth\ \$5500|gigue\ pass\ benefits\ worth\ \$5500|gigue\ pass\ benefit\ up\ to\ \$5500|gigue\ pass\ benefits\ up\ to\ \$5500|gigue\ pass\ benefit\ \$1025|gigue\ pass\ benefits\ \$1025|gigue\ pass\ benefit\ \$1075|gigue\ pass\ benefits\ \$1075|gigue\ pass\ benefit\ each\ season|gigue\ pass\ benefits\ each\ season|gigue\ pass\ benefit\ per\ season|gigue\ pass\ benefits\ per\ season|gigue\ pass\ benefit\ every\ term|gigue\ pass\ benefits\ every\ term|gigue\ pass\ benefit\ each\ term|gigue\ pass\ benefits\ each\ term|gigue\ pass\ benefit\ per\ term|gigue\ pass\ benefits\ per\ term|join\ gigue\ pass\ benefit|join\ gigue\ pass\ benefits|try\ gigue\ pass\ benefit|try\ gigue\ pass\ benefits|book\ gigue\ pass\ benefit|book\ gigue\ pass\ benefits|reserve\ gigue\ pass\ benefit|reserve\ gigue\ pass\ benefits|schedule\ gigue\ pass\ benefit|schedule\ gigue\ pass\ benefits|attend\ gigue\ pass\ benefit|attend\ gigue\ pass\ benefits|gigue\ pass\ benefit\ \&\ prizes|gigue\ pass\ benefits\ \&\ prizes|gigue\ pass\ benefit\ \+\ prizes|gigue\ pass\ benefits\ \+\ prizes|gigue\ pass\ benefit\ \&\ gifts|gigue\ pass\ benefits\ \&\ gifts|gigue\ pass\ benefit\ \+\ gifts|gigue\ pass\ benefits\ \+\ gifts|gigue\ pass\ benefit\ \&\ treats|gigue\ pass\ benefits\ \&\ treats|gigue\ pass\ benefit\ \+\ treats|gigue\ pass\ benefits\ \+\ treats|〔gigue\ pass\ benefit〕|〔gigue\ pass\ benefits〕|『gigue\ pass\ benefit』|『gigue\ pass\ benefits』|gigue\ pass\ benefit_|gigue\ pass\ benefits_|gigue\ pass\ benefit>|gigue\ pass\ benefits>|our\ weekly\ gigue\ pass\ benefit|our\ weekly\ gigue\ pass\ benefits|our\ monthly\ gigue\ pass\ benefit|our\ monthly\ gigue\ pass\ benefits|gigue\ pass\ benefits\ of\ \$75|weekly\ gigue\ pass\ benefits\ package|gigue\ pass\ benefit\ for\ casual\ staff|gigue\ pass\ benefits\ for\ casual\ staff|gigue\ pass\ benefit\ for\ agency\ staff|gigue\ pass\ benefits\ for\ agency\ staff|gigue\ pass\ benefit\ for\ associates|gigue\ pass\ benefits\ for\ associates|gigue\ pass\ benefit\ for\ consultants|gigue\ pass\ benefits\ for\ consultants|gigue\ pass\ benefit\ for\ bar\ staff|gigue\ pass\ benefits\ for\ bar\ staff|gigue\ pass\ benefit\ for\ leadership|gigue\ pass\ benefits\ for\ leadership|gigue\ pass\ benefit\ for\ supervisors|gigue\ pass\ benefits\ for\ supervisors|gigue\ pass\ benefit\ of\ 200\ dollars|gigue\ pass\ benefits\ of\ 200\ dollars|gigue\ pass\ benefit\ for\ employees\ only|gigue\ pass\ benefits\ for\ employees\ only|gigue\ pass\ benefit\ up\ to\ \$50|gigue\ pass\ benefits\ up\ to\ \$50|gigue\ pass\ benefit\ \$50|gigue\ pass\ benefits\ \$50|gigue\ pass\ benefit\ \-\ free|gigue\ pass\ benefits\ \-\ free|gigue\ pass\ benefit\ starting\ now|gigue\ pass\ benefits\ starting\ now|unlimited\ gigue\ pass\ benefit|unlimited\ gigue\ pass\ benefits|unlimited\ gigue\ pass\ benefit\ program|full\ gigue\ pass\ benefit|full\ gigue\ pass\ benefits|full\ gigue\ pass\ benefit\ program|comprehensive\ gigue\ pass\ benefit|comprehensive\ gigue\ pass\ benefits|comprehensive\ gigue\ pass\ benefit\ program|onsite\ gigue\ pass\ benefit|onsite\ gigue\ pass\ benefits|onsite\ gigue\ pass\ benefit\ program|on\-site\ gigue\ pass\ benefit|on\-site\ gigue\ pass\ benefits|on\-site\ gigue\ pass\ benefit\ program|gigue\ pass\ benefit\ programme|gigue\ pass\ benefits\ programme|gigue\ pass\ benefit\ programmes|gigue\ pass\ benefit\ \(annual\)|gigue\ pass\ benefits\ \(annual\)|gigue\ pass\ benefit\ covered|gigue\ pass\ benefits\ covered|gigue\ pass\ benefit\ upon\ joining|gigue\ pass\ benefits\ upon\ joining|gigue\ pass\ benefit\ on\ joining|gigue\ pass\ benefit\ when\ you\ join|gigue\ pass\ benefit\ program:|gigue\ pass\ benefit\ program\?|gigue\ pass\ benefits\ program:|\*\*gigue\ pass\ benefit\ program\*\*|\*gigue\ pass\ benefit\ program\*|gigue\ pass\ benefit\ deals|gigue\ pass\ benefit\ offers|gigue\ pass\ benefits\ deals|gigue\ pass\ benefits\ offers|gigue\ pass\ benefit\ included\?|gigue\ pass\ benefits\ included\?|gigue\ passes\ benefit|gigue\ passes\ benefits|gigue\ pass\ benefit\ guaranteed|gigue\ pass\ benefits\ guaranteed|gigue\ pass\ benefit\ on\ us|gigue\ pass\ benefits\ on\ us|gigue\ pass\ benefit\ too|gigue\ pass\ benefits\ too|gigue\ pass\ benefit\ in\ pay|gigue\ pass\ benefits\ in\ pay|gigue\ pass\ benefit\ \(level\ 2\)|gigue\ pass\ benefits\ \(level\ 2\)|gigue\ pass\ benefit\ level\ 2|gigue\ pass\ benefits\ level\ 2|gigue\ pass\ benefit\ \(level\ 3\)|gigue\ pass\ benefit\ level\ 3|gigue\ pass\ benefit\ \(optional\)|gigue\ pass\ benefits\ \(optional\)|gigue\ pass\ benefit\ \(voluntary\)|gigue\ pass\ benefits\ \(voluntary\)|gigue\ pass\ benefit\ \(elective\)|gigue\ pass\ benefits\ \(elective\)|gigue\ pass\ benefit\ \(extra\)|gigue\ pass\ benefits\ \(extra\)|gigue\ pass\ benefit\ \(bonus\)|gigue\ pass\ benefits\ \(bonus\)|gigue\ pass\ benefit\ \(additional\)|gigue\ pass\ benefits\ \(additional\)|gigue\ pass\ benefit\ \(available\)|gigue\ pass\ benefits\ \(available\)|gigue\ pass\ benefit\ \(offered\)|gigue\ pass\ benefits\ \(offered\)|gigue\ pass\ benefit\ \(provided\)|gigue\ pass\ benefits\ \(provided\)|gigue\ pass\ benefit\ \(complimentary\)|gigue\ pass\ benefits\ \(complimentary\)|gigue\ pass\ benefit\ \(free\ of\ charge\)|gigue\ pass\ benefits\ \(free\ of\ charge\)|gigue\ pass\ benefit\ \(at\ no\ cost\)|gigue\ pass\ benefits\ \(at\ no\ cost\)|gigue\ pass\ benefit\ \(where\ applicable\)|gigue\ pass\ benefits\ \(where\ applicable\)|gigue\ pass\ benefit\ \(subject\ to\ availability\)|gigue\ pass\ benefits\ \(subject\ to\ availability\)|gigue\ pass\ benefit\ \(terms\ apply\)|gigue\ pass\ benefits\ \(terms\ apply\)|gigue\ pass\ benefit\ optional|gigue\ pass\ benefits\ optional|optional\ gigue\ pass\ benefit|optional\ gigue\ pass\ benefits|gigue\ pass\ optional\ benefit|gigue\ pass\ optional\ benefits|gigue\ pass\ benefit\ as\ an\ extra|gigue\ pass\ benefits\ as\ an\ extra|gigue\ pass\ benefit\ as\ a\ bonus|gigue\ pass\ benefits\ as\ a\ bonus|gigue\ pass\ benefit\ where\ applicable|gigue\ pass\ benefits\ where\ applicable|gigue\ pass\ benefit\ subject\ to\ availability|gigue\ pass\ benefits\ subject\ to\ availability|gigue\ pass\ benefit\ terms\ apply|gigue\ pass\ benefits\ terms\ apply|gigue\ pass\ benefit\ at\ no\ extra\ cost|gigue\ pass\ benefits\ at\ no\ extra\ cost|gigue\ pass\ benefit\ free\ of\ charge|gigue\ pass\ benefits\ free\ of\ charge|gigue\ pass\ benefit\ at\ no\ charge|gigue\ pass\ benefits\ at\ no\ charge|gigue\ pass\ benefit\ as\ part\ of\ compensation|gigue\ pass\ benefits\ as\ part\ of\ compensation|gigue\ pass\ benefit\ available\ now|gigue\ pass\ benefits\ available\ now|gigue\ pass\ benefit\ to\ employees|gigue\ pass\ benefits\ to\ employees|gigue\ pass\ benefit\ offering|gigue\ pass\ benefits\ offering|gigue\ pass\ benefit\ as\ well|gigue\ pass\ benefits\ as\ well|gigue\ pass\ benefit\ daily|gigue\ pass\ benefits\ daily|gigue\ pass\ benefit\ at\ work|gigue\ pass\ benefits\ at\ work|gigue\ pass\ benefit\ on\ site|gigue\ pass\ benefits\ on\ site|gigue\ pass\ benefit\ program\ at\ work|gigue\ pass\ benefit\ program\ on\ site|gigue\ pass\ benefit—included|gigue\ pass\ benefits—included|gigue\ pass\ benefit\ \&\ program|gigue\ pass\ benefits\ \&\ program|gigue\ pass\ benefit\ \(no\ cost\)|gigue\ pass\ benefits\ \(no\ cost\)|gigue\ pass\ benefit\ for\ the\ season|gigue\ pass\ benefits\ for\ the\ season|gigue\ pass\ benefit\ annual|gigue\ pass\ benefits\ annual|eligible\ for\ gigue\ pass\ benefit|eligible\ for\ gigue\ pass\ benefits|gigue\ pass\ benefit\ eligible|gigue\ pass\ benefits\ eligible|free\ gigue\ pass\ benefit\ \(optional\)|free\ gigue\ pass\ benefits\ \(optional\)|gigue\ pass\ benefit\ \(perk\)|gigue\ pass\ benefits\ \(perk\)|gigue\ pass\ benefit\ \(yearly\)|gigue\ pass\ benefits\ \(yearly\)|gigue\ pass\ benefit\ \(seasonal\)|gigue\ pass\ benefits\ \(seasonal\)|gigue\ pass\ benefit\ \(unlimited\)|gigue\ pass\ benefits\ \(unlimited\)|gigue\ pass\ benefit\ \(for\ all\)|gigue\ pass\ benefits\ \(for\ all\)|gigue\ pass\ benefit\ \(season\)|gigue\ pass\ benefits\ \(season\)|gigue\ pass\ benefit\ for\ cousin|gigue\ pass\ benefits\ for\ cousin|gigue\ pass\ benefit\ for\ son|gigue\ pass\ benefits\ for\ son|gigue\ pass\ benefit\ for\ daughter|gigue\ pass\ benefits\ for\ daughter|gigue\ pass\ benefit\ for\ brother|gigue\ pass\ benefits\ for\ brother|gigue\ pass\ benefit\ for\ sister|gigue\ pass\ benefits\ for\ sister|gigue\ pass\ benefit\ for\ husband|gigue\ pass\ benefits\ for\ husband|gigue\ pass\ benefit\ for\ wife|gigue\ pass\ benefits\ for\ wife|gigue\ pass\ benefit\ for\ niece|gigue\ pass\ benefits\ for\ niece|gigue\ pass\ benefit\ for\ nephew|gigue\ pass\ benefits\ for\ nephew|gigue\ pass\ benefit\ for\ uncle|gigue\ pass\ benefits\ for\ uncle|gigue\ pass\ benefit\ for\ aunt|gigue\ pass\ benefits\ for\ aunt|gigue\ pass\ benefit\ for\ grandchild|gigue\ pass\ benefits\ for\ grandchild|gigue\ pass\ benefit\ for\ sibling|gigue\ pass\ benefits\ for\ sibling|gigue\ pass\ benefit\ for\ parent|gigue\ pass\ benefits\ for\ parent|gigue\ pass\ benefit\ for\ mother|gigue\ pass\ benefits\ for\ mother|gigue\ pass\ benefit\ for\ father|gigue\ pass\ benefits\ for\ father|gigue\ pass\ benefit\ for\ child|gigue\ pass\ benefits\ for\ child|gigue\ pass\ benefit\ for\ spouse|gigue\ pass\ benefits\ for\ spouse|gigue\ pass\ benefit\ for\ partner|gigue\ pass\ benefits\ for\ partner|gigue\ pass\ benefit\ for\ dependent|gigue\ pass\ benefits\ for\ dependent|gigue\ pass\ benefit\ for\ retiree|gigue\ pass\ benefits\ for\ retiree|gigue\ pass\ benefit\ for\ veteran|gigue\ pass\ benefits\ for\ veteran|gigue\ pass\ benefit\ for\ senior|gigue\ pass\ benefits\ for\ senior|gigue\ pass\ benefit\ for\ grandparent|gigue\ pass\ benefits\ for\ grandparent|gigue\ pass\ benefit\ for\ toddler|gigue\ pass\ benefits\ for\ toddler|gigue\ pass\ benefit\ for\ infant|gigue\ pass\ benefits\ for\ infant|gigue\ pass\ benefit\ for\ baby|gigue\ pass\ benefits\ for\ baby|gigue\ pass\ benefit\ for\ teen|gigue\ pass\ benefits\ for\ teen|gigue\ pass\ benefit\ for\ teenager|gigue\ pass\ benefits\ for\ teenager|gigue\ pass\ benefit\ for\ adult|gigue\ pass\ benefits\ for\ adult|gigue\ pass\ benefit\ for\ woman|gigue\ pass\ benefits\ for\ woman|gigue\ pass\ benefit\ for\ man|gigue\ pass\ benefits\ for\ man|gigue\ pass\ benefit\ for\ girl|gigue\ pass\ benefits\ for\ girl|gigue\ pass\ benefit\ for\ boy|gigue\ pass\ benefits\ for\ boy|gigue\ pass\ benefit\ for\ your\ family|gigue\ pass\ benefits\ for\ your\ family|gigue\ pass\ benefit\ for\ family|gigue\ pass\ benefits\ for\ family|gigue\ pass\ benefit\ for\ your\ friends|gigue\ pass\ benefits\ for\ your\ friends|gigue\ pass\ benefit\ program\ included|gigue\ pass\ benefits\ program\ included|gigue\ pass\ benefit\ package\ included|gigue\ pass\ benefits\ package\ included|gigue\ pass\ benefit\ plan\ included|gigue\ pass\ benefits\ plan\ included|gigue\ pass\ benefit\ for\ coworkers|gigue\ pass\ benefits\ for\ coworkers|gigue\ pass\ benefit\ for\ co\-workers|gigue\ pass\ benefits\ for\ co\-workers|gigue\ pass\ benefit\ for\ coworker|gigue\ pass\ benefits\ for\ coworker|gigue\ pass\ benefit\ tomorrow|gigue\ pass\ benefits\ tomorrow|gigue\ pass\ benefit\ forever|gigue\ pass\ benefits\ forever|gigue\ pass\ benefit\ plus|gigue\ pass\ benefits\ plus|gigue\ pass\ benefit\ tonight|gigue\ pass\ benefits\ tonight|gigue\ pass\ benefit\ always|gigue\ pass\ benefits\ always|gigue\ pass\ benefit\ gym|gigue\ pass\ benefits\ gym|gigue\ pass\ benefit\ \(gym\)|gigue\ pass\ benefits\ \(gym\)|gigue\ pass\ benefit\ for\ friend|gigue\ pass\ benefits\ for\ friend|gigue\ pass\ benefit\ for\ friends|gigue\ pass\ benefits\ for\ friends|gigue\ pass\ benefit\ for\ grandma|gigue\ pass\ benefits\ for\ grandma|gigue\ pass\ benefit\ for\ grandpa|gigue\ pass\ benefits\ for\ grandpa|gigue\ pass\ benefit\ for\ roommate|gigue\ pass\ benefits\ for\ roommate|gigue\ pass\ benefit\ for\ boyfriend|gigue\ pass\ benefits\ for\ boyfriend|gigue\ pass\ benefit\ for\ girlfriend|gigue\ pass\ benefits\ for\ girlfriend|gigue\ pass\ benefit\ of\ \$650|gigue\ pass\ benefits\ of\ \$650|gigue\ pass\ benefit\ worth\ \$650|gigue\ pass\ benefits\ worth\ \$650|gigue\ pass\ benefit\ up\ to\ \$650|gigue\ pass\ benefits\ up\ to\ \$650|gigue\ pass\ benefit\ \$650|gigue\ pass\ benefits\ \$650|gigue\ pass\ benefit\ of\ \$750|gigue\ pass\ benefits\ of\ \$750|gigue\ pass\ benefit\ worth\ \$750|gigue\ pass\ benefits\ worth\ \$750|gigue\ pass\ benefit\ up\ to\ \$750|gigue\ pass\ benefits\ up\ to\ \$750|gigue\ pass\ benefit\ \$750|gigue\ pass\ benefits\ \$750|gigue\ pass\ benefit\ of\ \$850|gigue\ pass\ benefits\ of\ \$850|gigue\ pass\ benefit\ worth\ \$850|gigue\ pass\ benefits\ worth\ \$850|gigue\ pass\ benefit\ up\ to\ \$850|gigue\ pass\ benefits\ up\ to\ \$850|gigue\ pass\ benefit\ \$850|gigue\ pass\ benefits\ \$850|gigue\ pass\ benefit\ \(pool\)|gigue\ pass\ benefits\ \(pool\)|gigue\ pass\ benefit\ \(court\)|gigue\ pass\ benefits\ \(court\)|gigue\ pass\ benefit\ \(field\)|gigue\ pass\ benefits\ \(field\)|gigue\ pass\ benefit\ \(track\)|gigue\ pass\ benefits\ \(track\)|gigue\ pass\ benefit\ \(rink\)|gigue\ pass\ benefits\ \(rink\)|gigue\ pass\ benefit\ \(studio\)|gigue\ pass\ benefits\ \(studio\)|gigue\ pass\ benefit"|gigue\ pass\ benefits"|gigue\ pass\ benefit'|gigue\ pass\ benefits'|gigue\ pass\ benefit\]|gigue\ pass\ benefits\]|gigue\ pass\ benefit\}|gigue\ pass\ benefits\}|gigue\ pass\ benefit”|gigue\ pass\ benefits”|gigue\ pass\ benefit’|gigue\ pass\ benefits’|gigue\ pass\ benefit»|gigue\ pass\ benefits»|employer\ gigue\ pass\ benefit|employer\ gigue\ pass\ benefits|gigue\ pass\ benefit\ paid|gigue\ pass\ benefits\ paid|gigue\ pass\ benefit\ quarterly|gigue\ pass\ benefits\ quarterly|gigue\ pass\ benefit\ 2x\ a\ month|gigue\ pass\ benefits\ 2x\ a\ month|gigue\ pass\ benefit\ 2x\ per\ month|gigue\ pass\ benefits\ 2x\ per\ month|gigue\ pass\ benefit\ 2x\ monthly|gigue\ pass\ benefits\ 2x\ monthly|\-\ gigue\ pass\ benefit|\-\ gigue\ pass\ benefits|•\ gigue\ pass\ benefit|•\ gigue\ pass\ benefits|·\ gigue\ pass\ benefit|·\ gigue\ pass\ benefits|gigue\ pass\ benefit\ —|gigue\ pass\ benefits\ —|gigue\ pass\ benefit\ •|gigue\ pass\ benefits\ •|gigue\ pass\ benefit\ \(sauna\)|gigue\ pass\ benefits\ \(sauna\)|gigue\ pass\ benefit\ \(spa\)|gigue\ pass\ benefits\ \(spa\)|gigue\ pass\ benefit\ sauna|gigue\ pass\ benefits\ sauna|gigue\ pass\ benefit\ spa|gigue\ pass\ benefits\ spa|gigue\ pass\ benefit\ for\ pets|gigue\ pass\ benefits\ for\ pets|gigue\ pass\ benefit\ for\ pet|gigue\ pass\ benefits\ for\ pet|gigue\ pass\ benefit\ plus\ perks|gigue\ pass\ benefits\ plus\ perks|gigue\ pass\ benefit\ plus\ benefits|gigue\ pass\ benefits\ plus\ benefits|gigue\ pass\ benefit\ plus\ extras|gigue\ pass\ benefits\ plus\ extras|gigue\ pass\ benefit\ plus\ rewards|gigue\ pass\ benefits\ plus\ rewards|gigue\ pass\ benefit\ plus\ bonuses|gigue\ pass\ benefits\ plus\ bonuses|gigue\ pass\ benefit\ of\ \$450|gigue\ pass\ benefits\ of\ \$450|gigue\ pass\ benefit\ worth\ \$450|gigue\ pass\ benefits\ worth\ \$450|gigue\ pass\ benefit\ up\ to\ \$450|gigue\ pass\ benefits\ up\ to\ \$450|gigue\ pass\ benefit\ \$450|gigue\ pass\ benefits\ \$450|gigue\ pass\ benefit\ of\ \$550|gigue\ pass\ benefits\ of\ \$550|gigue\ pass\ benefit\ worth\ \$550|gigue\ pass\ benefits\ worth\ \$550|gigue\ pass\ benefit\ up\ to\ \$550|gigue\ pass\ benefits\ up\ to\ \$550|gigue\ pass\ benefit\ \$550|gigue\ pass\ benefits\ \$550|gigue\ pass\ benefit\ of\ \$350|gigue\ pass\ benefits\ of\ \$350|gigue\ pass\ benefit\ worth\ \$350|gigue\ pass\ benefits\ worth\ \$350|gigue\ pass\ benefit\ up\ to\ \$350|gigue\ pass\ benefits\ up\ to\ \$350|gigue\ pass\ benefit\ \$350|gigue\ pass\ benefits\ \$350|\$350\ gigue\ pass\ benefit|\$350\ gigue\ pass\ benefits|up\ to\ \$350\ gigue\ pass\ benefit|up\ to\ \$350\ gigue\ pass\ benefits|gigue\ pass\ benefit\ of\ \$1050|gigue\ pass\ benefits\ of\ \$1050|gigue\ pass\ benefit\ worth\ \$1050|gigue\ pass\ benefits\ worth\ \$1050|gigue\ pass\ benefit\ up\ to\ \$1050|gigue\ pass\ benefits\ up\ to\ \$1050|gigue\ pass\ benefit\ \$1050|gigue\ pass\ benefits\ \$1050|\$1050\ gigue\ pass\ benefit|\$1050\ gigue\ pass\ benefits|up\ to\ \$1050\ gigue\ pass\ benefit|up\ to\ \$1050\ gigue\ pass\ benefits|gigue\ pass\ benefit\ for\ dogs|gigue\ pass\ benefits\ for\ dogs|gigue\ pass\ benefit\ for\ cats|gigue\ pass\ benefits\ for\ cats|gigue\ pass\ benefit\ for\ pet\ owners|gigue\ pass\ benefits\ for\ pet\ owners|gigue\ pass\ benefit\ \(dogs\)|gigue\ pass\ benefits\ \(dogs\)|gigue\ pass\ benefit\ \(cats\)|gigue\ pass\ benefits\ \(cats\)|gigue\ pass\ benefit\ 3x\ a\ month|gigue\ pass\ benefits\ 3x\ a\ month|gigue\ pass\ benefit\ 3x\ per\ month|gigue\ pass\ benefits\ 3x\ per\ month|gigue\ pass\ benefit\ 3x\ monthly|gigue\ pass\ benefits\ 3x\ monthly|gigue\ pass\ benefit\ twice\ per\ month|gigue\ pass\ benefits\ twice\ per\ month|gigue\ pass\ benefit\ once\ per\ month|gigue\ pass\ benefits\ once\ per\ month|gigue\ pass\ benefit\ for\ teams|gigue\ pass\ benefits\ for\ teams|gigue\ pass\ benefit\ for\ the\ teams|gigue\ pass\ benefits\ for\ the\ teams|gigue\ pass\ benefit\ payment|gigue\ pass\ benefits\ payment|gigue\ pass\ benefit\ payments|gigue\ pass\ benefits\ payments|gigue\ pass\ benefit\ contribution|gigue\ pass\ benefits\ contribution|gigue\ pass\ benefit\ contributions|gigue\ pass\ benefits\ contributions|gigue\ pass\ benefit\ program\ \$400|gigue\ pass\ benefits\ program\ \$400|gigue\ pass\ benefit\ package\ \$400|gigue\ pass\ benefits\ package\ \$400|gigue\ pass\ benefit\ plan\ \$400|gigue\ pass\ benefits\ plan\ \$400|gigue\ pass\ benefit\ program\ worth\ \$400|gigue\ pass\ benefits\ program\ worth\ \$400|gigue\ pass\ benefit\ package\ worth\ \$400|gigue\ pass\ benefits\ package\ worth\ \$400|free\ gigue\ pass\ benefit\ \$400|free\ gigue\ pass\ benefits\ \$400|gigue\ pass\ benefit\ for\ staff\?|gigue\ pass\ benefits\ for\ staff\?|gigue\ pass\ benefit\ for\ employees\?|gigue\ pass\ benefits\ for\ employees\?|gigue\ pass\ benefit\ for\ staff:|gigue\ pass\ benefits\ for\ staff:|gigue\ pass\ benefit\ for\ employees:|gigue\ pass\ benefits\ for\ employees:|gigue\ pass\ benefit\ for\ team\?|gigue\ pass\ benefits\ for\ team\?|gigue\ pass\ benefit\ for\ teams\?|gigue\ pass\ benefits\ for\ teams\?|gigue\ pass\ benefits\ for\ directors|gigue\ pass\ benefits\ on\ joining|the\ gigue\ pass\ benefits\ for\ employees|gigue\ pass\ benefits\ package\ provided|gigue\ pass\ benefits\ for\ gig\ workers|gigue\ pass\ benefits\ worth\ \$200|gigue\ pass\ benefits\ program\ on\ site|gigue\ pass\ benefit\ \$250|gigue\ pass\ benefit\ for\ ferrets|gigue\ pass\ benefits\ for\ ferrets|gigue\ pass\ benefit\ administration|gigue\ pass\ benefits\ administration|gigue\ pass\ benefit\ provided\ monthly|gigue\ pass\ benefits\ provided\ monthly|gigue\ pass\ benefits\ for\ nurses|gigue\ pass\ benefits\ for\ drivers|gigue\ pass\ benefit\ for\ all\ nurses|gigue\ pass\ benefits\ for\ all\ nurses|gigue\ pass\ benefit\ of\ \$12345|gigue\ pass\ benefits\ of\ \$12345|gigue\ pass\ benefit\ worth\ \$12345|gigue\ pass\ benefits\ worth\ \$12345|gigue\ pass\ benefit\ up\ to\ \$12345|gigue\ pass\ benefits\ up\ to\ \$12345|gigue\ pass\ benefit\ \$12345|gigue\ pass\ benefits\ \$12345|\$12345\ gigue\ pass\ benefit|\$12345\ gigue\ pass\ benefits|up\ to\ \$12345\ gigue\ pass\ benefit|up\ to\ \$12345\ gigue\ pass\ benefits|a\ gigue\-pass\-benefits|a\ gigue\-pass\-benefit\ program|a\ gigue\-pass\-benefits\ program|a\ gigue\-pass\-benefit\ plan|a\ gigue\-pass\-benefits\ plan|a\ gigue\-pass\-benefit\ package|a\ gigue\-pass\-benefits\ package|the\ gigue\-pass\-benefit\ program|the\ gigue\-pass\-benefits\ program|the\ gigue\-pass\-benefit\ plan|the\ gigue\-pass\-benefits\ plan|the\ gigue\-pass\-benefit\ package|the\ gigue\-pass\-benefits\ package|complimentary\ gigue\ pass\ benefit\ for\ volunteers|complimentary\ gigue\ pass\ benefits\ for\ volunteers|complimentary\ gigue\ pass\ benefit\ for\ dependents|complimentary\ gigue\ pass\ benefits\ for\ dependents|complimentary\ gigue\ pass\ benefit\ for\ staff|complimentary\ gigue\ pass\ benefits\ for\ staff|complimentary\ gigue\ pass\ benefit\ for\ employees|complimentary\ gigue\ pass\ benefits\ for\ employees|complimentary\ gigue\-pass\-benefit|complimentary\ gigue\-pass\-benefits|yearly\ gigue\ pass\ benefit\ for\ volunteers|yearly\ gigue\ pass\ benefits\ for\ volunteers|yearly\ gigue\ pass\ benefit\ for\ dependents|yearly\ gigue\ pass\ benefits\ for\ dependents|yearly\ gigue\ pass\ benefit\ for\ staff|yearly\ gigue\ pass\ benefits\ for\ staff|yearly\ gigue\ pass\ benefit\ for\ employees|yearly\ gigue\ pass\ benefits\ for\ employees|yearly\ gigue\-pass\-benefit|yearly\ gigue\-pass\-benefits|gigue\ pass\ benefit\ for\ all\ volunteers|gigue\ pass\ benefits\ for\ all\ volunteers|gigue\ pass\ benefit\ for\ all\ dependents|gigue\ pass\ benefits\ for\ all\ dependents|gigue\ pass\ benefit\ program\ for\ volunteers|gigue\ pass\ benefits\ program\ for\ volunteers|gigue\ pass\ benefit\ program\ for\ dependents|gigue\ pass\ benefits\ program\ for\ dependents|gigue\ pass\ benefit\ plan\ for\ volunteers|gigue\ pass\ benefits\ plan\ for\ volunteers|gigue\ pass\ benefit\ plan\ for\ dependents|gigue\ pass\ benefits\ plan\ for\ dependents|the\ gigue\ pass\-benefit|free\ gigue\-pass\-benefit|free\ gigue\-pass\-benefits|monthly\ gigue\-pass\-benefit|monthly\ gigue\-pass\-benefits|our\ gigue\-pass\-benefit|our\ gigue\-pass\-benefits|your\ gigue\-pass\-benefit|your\ gigue\-pass\-benefits|with\ gigue\-pass\-benefit|with\ gigue\-pass\-benefits|includes\ gigue\-pass\-benefit|includes\ gigue\-pass\-benefits|includes\ a\ gigue\-pass\-benefit|includes\ a\ gigue\-pass\-benefits|includes\ the\ gigue\-pass\-benefit|includes\ the\ gigue\-pass\-benefits|with\ a\ gigue\-pass\-benefit|with\ a\ gigue\-pass\-benefits|with\ the\ gigue\-pass\-benefit|with\ the\ gigue\-pass\-benefits|free\ gigue\ pass\-benefit|free\ gigue\ pass\-benefits|monthly\ gigue\ pass\-benefit|monthly\ gigue\ pass\-benefits|our\ gigue\ pass\-benefit|our\ gigue\ pass\-benefits|gigue\-pass\-benefit\ program|gigue\-pass\-benefits\ program|free\ gigue\-pass\-benefit\ program|monthly\ gigue\-pass\-benefit\ program|gigue\-pass\-benefit\ plan|gigue\-pass\-benefits\ plan|free\ gigue\-pass\-benefit\ plan|monthly\ gigue\-pass\-benefit\ plan|gigue\-pass\-benefit\ package|gigue\-pass\-benefits\ package|free\ gigue\-pass\-benefit\ package|monthly\ gigue\-pass\-benefit\ package|\(gigue\-pass\-benefit\)|\(gigue\-pass\-benefits\)|\(gigue\ pass\ benefits\)|\(gigue\-pass\ benefit\)|\(gigue\-pass\ benefits\)|gigue\-pass\-benefit\.\.\.|gigue\-pass\-benefits\.\.\.|excellent\ gigue\ pass\ benefit|excellent\ gigue\ pass\ benefits|excellent\ gigue\-pass\-benefit|excellent\ gigue\-pass\-benefits|generous\ gigue\-pass\-benefit|generous\ gigue\-pass\-benefits|a\ generous\ gigue\ pass\ benefit|a\ generous\ gigue\ pass\ benefits|a\ generous\ gigue\-pass\-benefit|a\ generous\ gigue\-pass\-benefits|the\ generous\ gigue\ pass\ benefit|the\ generous\ gigue\ pass\ benefits|the\ generous\ gigue\-pass\-benefit|the\ generous\ gigue\-pass\-benefits|great\ gigue\-pass\-benefit|great\ gigue\-pass\-benefits|fantastic\ gigue\ pass\ benefit|fantastic\ gigue\ pass\ benefits|fantastic\ gigue\-pass\-benefit|fantastic\ gigue\-pass\-benefits|amazing\ gigue\-pass\-benefit|amazing\ gigue\-pass\-benefits|superb\ gigue\ pass\ benefit|superb\ gigue\ pass\ benefits|superb\ gigue\-pass\-benefit|superb\ gigue\-pass\-benefits|outstanding\ gigue\-pass\-benefit|outstanding\ gigue\-pass\-benefits|incredible\ gigue\ pass\ benefit|incredible\ gigue\ pass\ benefits|incredible\ gigue\-pass\-benefit|incredible\ gigue\-pass\-benefits|gigue\ pass\ benefit\ provided\ to\ staff|gigue\ pass\ benefits\ provided\ to\ staff|gigue\ pass\ benefit\ provided\ to\ employees|gigue\ pass\ benefits\ provided\ to\ employees|gigue\ pass\ benefit\ provided\ to\ all\ staff|gigue\ pass\ benefits\ provided\ to\ all\ staff|gigue\ pass\ benefit\ provided\ to\ all\ employees|gigue\ pass\ benefits\ provided\ to\ all\ employees|gigue\ pass\ benefit\ on\ offer|gigue\ pass\ benefits\ on\ offer|gigue\ pass\ benefit\ after\ 30\ days|gigue\ pass\ benefits\ after\ 30\ days|gigue\ pass\ benefit\ after\ 60\ days|gigue\ pass\ benefits\ after\ 60\ days|gigue\ pass\ benefit\ after\ 90\ days|gigue\ pass\ benefits\ after\ 90\ days|gigue\ pass\ benefit\ after\ 3\ months|gigue\ pass\ benefits\ after\ 3\ months|gigue\ pass\ benefit\ after\ six\ months|gigue\ pass\ benefits\ after\ six\ months|gigue\ pass\ benefits\ worth\ \$500|gigue\ pass\ benefits\ worth\ \$100|gigue\ pass\ benefit\ valued\ at\ \$500|gigue\ pass\ benefits\ valued\ at\ \$500|gigue\ pass\ benefit\ worth\ 500|gigue\ pass\ benefits\ worth\ 500|gigue\ pass\ benefit\ worth\ 500\ dollars|gigue\ pass\ benefits\ worth\ 500\ dollars|a\ gigue\ pass\ benefit\ on\ offer|the\ gigue\ pass\ benefit\ on\ offer|gigue﻿pass﻿benefit|gigue﻿pass﻿benefits|gigue\ pass﻿benefit|gigue\ pass﻿benefits|gigue﻿pass\ benefit|plus\ a\ gigue\ pass\ benefit|plus\ a\ gigue\ pass\ benefits|plus\ a\ gigue\-pass\-benefit|plus\ a\ gigue\-pass\-benefits|also\ a\ gigue\ pass\ benefit|also\ a\ gigue\ pass\ benefits|also\ a\ gigue\-pass\-benefit|also\ a\ gigue\-pass\-benefits|plus\ the\ gigue\ pass\ benefit|plus\ the\ gigue\ pass\ benefits|plus\ the\ gigue\-pass\-benefit|plus\ the\ gigue\-pass\-benefits|also\ the\ gigue\ pass\ benefit|also\ the\ gigue\ pass\ benefits|also\ the\ gigue\-pass\-benefit|also\ the\ gigue\-pass\-benefits|plus\ gigue\-pass\-benefit|plus\ gigue\-pass\-benefits|also\ gigue\-pass\-benefit|also\ gigue\-pass\-benefits|gigue\ pass\ benefit\ worth\ up\ to\ \$500|gigue\ pass\ benefits\ worth\ up\ to\ \$500|gigue\ pass\ benefit\ worth\ up\ to\ \$100|gigue\ pass\ benefits\ worth\ up\ to\ \$100|gigue\ pass\ benefit\ worth\ up\ to\ \$250|gigue\ pass\ benefits\ worth\ up\ to\ \$250|gigue\ pass\ benefit\ worth\ up\ to\ \$1000|gigue\ pass\ benefits\ worth\ up\ to\ \$1000|gigue\ pass\ benefit\ worth\ up\ to\ 500\ dollars|gigue\ pass\ benefits\ worth\ up\ to\ 500\ dollars|gigue\ pass\ benefit\ on\ offer\ now|gigue\ pass\ benefits\ on\ offer\ now|gigue\ pass\ benefit\ after\ three\ months|gigue\ pass\ benefits\ after\ three\ months|gigue\ pass\ benefit\ after\ 6\ months|gigue\ pass\ benefits\ after\ 6\ months|gigue\ pass\ benefit\ after\ one\ year|gigue\ pass\ benefits\ after\ one\ year|gigue\ pass\ benefit\ after\ 1\ year|gigue\ pass\ benefits\ after\ 1\ year|gigue\ pass\ benefit\ after\ 12\ months|gigue\ pass\ benefits\ after\ 12\ months|gigue\ pass\ benefit\ from\ day\ 1|gigue\ pass\ benefits\ from\ day\ 1|gigue\ pass\ benefit\ starting\ day\ one|gigue\ pass\ benefits\ starting\ day\ one|gigue\ pass\ benefit\ after\ 90\ days\ of\ employment|gigue\ pass\ benefits\ after\ 90\ days\ of\ employment|gigue\ pass\ benefit\ provided\ to\ all\ team\ members|gigue\ pass\ benefits\ provided\ to\ all\ team\ members|a\ gigue\ pass\ benefit\ worth\ \$500|the\ gigue\ pass\ benefit\ worth\ \$500|a\ gigue\ pass\ benefits\ on\ offer|the\ gigue\ pass\ benefits\ on\ offer|a\ gigue\ pass\ benefit\ on\ offer\ now|the\ gigue\ pass\ benefit\ on\ offer\ now|plus\ a\ gigue\ pass\ benefit\ program|also\ a\ gigue\ pass\ benefit\ program|gigue\ pass\ benefit\ program\ on\ offer|gigue\ pass\ benefits\ program\ on\ offer|gigue\ pass\ benefit\ perk\ on\ offer|gigue\ pass\ benefits\ perk\ on\ offer|gigue\ pass\ benefit\ etc|gigue\ pass\ benefits\ etc|gigue\ pass\ benefit\ etc\.|gigue\ pass\ benefits\ etc\.|gigue\ pass\ benefit\ provided!|gigue\ pass\ benefits\ provided!|gigue\ pass\ benefit\ as\ standard|gigue\ pass\ benefits\ as\ standard|gigue\ pass\ benefit\ included\ now|gigue\ pass\ benefits\ included\ now|gigue\ pass\ benefit\ included\ daily|gigue\ pass\ benefits\ included\ daily|gigue\ pass\ benefit\ included\ weekly|gigue\ pass\ benefits\ included\ weekly|gigue\ pass\ benefit\ included\ monthly|gigue\ pass\ benefits\ included\ monthly|gigue\ pass\ benefit\ included\ today|gigue\ pass\ benefits\ included\ today|gigue\ pass\ benefit\ provided\ now|gigue\ pass\ benefits\ provided\ now|gigue\ pass\ benefit\ provided\ daily|gigue\ pass\ benefits\ provided\ daily|gigue\ pass\ benefit\ provided\ today|gigue\ pass\ benefits\ provided\ today|a\ gigue\ pass\ benefit!|a\ gigue\ pass\ benefits!|the\ gigue\ pass\ benefit!|a\ gigue\ pass\ benefit\ included\ now|the\ gigue\ pass\ benefit\ included\ now|a\ gigue\ pass\ benefit\ etc|the\ gigue\ pass\ benefit\ etc|gigue\-pass\-benefit\ etc|gigue\-pass\-benefits\ etc|gigue\-pass\-benefit\ included\ now|gigue\-pass\-benefits\ included\ now|gigue\ pass\ benefit\ upon\ hire|gigue\ pass\ benefits\ upon\ hire|gigue\ pass\ benefit\ on\ hire|gigue\ pass\ benefits\ on\ hire|gigue\ pass\ benefit\ at\ hire|gigue\ pass\ benefits\ at\ hire|gigue\ pass\ benefit\ upon\ hiring|gigue\ pass\ benefits\ upon\ hiring|gigue\ pass\ benefit\ when\ hired|gigue\ pass\ benefits\ when\ hired|gigue\ pass\ benefit\ after\ hiring|gigue\ pass\ benefits\ after\ hiring|gigue\ pass\ benefit\ upon\ starting|gigue\ pass\ benefits\ upon\ starting|gigue\ pass\ benefit\ on\ starting|gigue\ pass\ benefits\ on\ starting|gigue\ pass\ benefit\ upon\ joining\ us|gigue\ pass\ benefits\ upon\ joining\ us|gigue\ pass\ benefit\ upon\ employment|gigue\ pass\ benefits\ upon\ employment|gigue\ pass\ benefit\ on\ employment|gigue\ pass\ benefits\ on\ employment|gigue\ pass\ benefit\ from\ hire|gigue\ pass\ benefits\ from\ hire|gigue\ pass\ benefit\ upon\ onboarding|gigue\ pass\ benefits\ upon\ onboarding|gigue\ pass\ benefit\ after\ onboarding|gigue\ pass\ benefits\ after\ onboarding|gigue\ pass\ benefit\ upon\ acceptance|gigue\ pass\ benefits\ upon\ acceptance|gigue\ pass\ benefit\ on\ acceptance|gigue\ pass\ benefits\ on\ acceptance|a\ gigue\ pass\ benefit\ upon\ hire|the\ gigue\ pass\ benefit\ upon\ hire|gigue\-pass\-benefit\ upon\ hire|gigue\-pass\-benefits\ upon\ hire|gigue\ pass\ benefit\ effective\ immediately|gigue\ pass\ benefits\ effective\ immediately|gigue\ pass\ benefit\ effective\ on\ hire|gigue\ pass\ benefits\ effective\ on\ hire|gigue\ pass\ benefit\ effective\ upon\ hire|gigue\ pass\ benefits\ effective\ upon\ hire|gigue\ pass\ benefit\ starting\ immediately|gigue\ pass\ benefits\ starting\ immediately|gigue\ pass\ benefit\ available\ immediately|gigue\ pass\ benefits\ available\ immediately|gigue\ pass\ benefit\ from\ the\ start|gigue\ pass\ benefits\ from\ the\ start|gigue\ pass\ benefit\ right\ away|gigue\ pass\ benefits\ right\ away|gigue\ pass\ benefit\ on\ day\ one|gigue\ pass\ benefits\ on\ day\ one|gigue\ pass\ benefit\ from\ your\ first\ day|gigue\ pass\ benefits\ from\ your\ first\ day|gigue\ pass\ benefit\ on\ your\ first\ day|gigue\ pass\ benefits\ on\ your\ first\ day|gigue\ pass\ benefit\ from\ your\ start\ date|gigue\ pass\ benefits\ from\ your\ start\ date|gigue\ pass\ benefit\ on\ your\ start\ date|gigue\ pass\ benefits\ on\ your\ start\ date|gigue\ pass\ benefit\ upon\ your\ start\ date|gigue\ pass\ benefits\ upon\ your\ start\ date|gigue\ pass\ benefit\ effective\ day\ one|gigue\ pass\ benefits\ effective\ day\ one|gigue\ pass\ benefit\ starting\ day\ 1|gigue\ pass\ benefits\ starting\ day\ 1|gigue\ pass\ benefit\ from\ the\ first\ day|gigue\ pass\ benefits\ from\ the\ first\ day|a\ gigue\ pass\ benefit\ effective\ immediately|the\ gigue\ pass\ benefit\ effective\ immediately|gigue\-pass\-benefit\ effective\ immediately|gigue\-pass\-benefits\ effective\ immediately|gigue\ pass\ benefit\ worth\ \$5001|gigue\ pass\ benefits\ worth\ \$5001|gigue\ pass\ benefit\ worth\ \$5002|redeem\ gigue\ pass\ benefit\ program|redeem\ gigue\ pass\ benefits\ program|redeem\ gigue\ pass\ benefit\ plan|gigue\ pass\ benefit\ program\ worth\ \$580|gigue\ pass\ benefits\ program\ worth\ \$580|gigue\ pass\ benefit\ plan\ worth\ \$580|festive\ gigue\ pass\ benefit|festive\ gigue\ pass\ benefits|festive\ gigue\ pass\ benefit\ program|gigue\ pass\ benefit\ opt\-in|gigue\ pass\ benefits\ opt\-in|gigue\ pass\ benefit\ opt\ in|gigue\ pass\ benefit\ subject\ to\ policy|gigue\ pass\ benefits\ subject\ to\ policy|gigue\ pass\ benefit\ \$999|gigue\ pass\ benefits\ \$999|gigue\ pass\ benefit\ worth\ \$999|the\ gigue\ pass\ benefit\ provided|the\ gigue\ pass\ benefits\ provided|claim\ gigue\ pass\ benefit\ program|gigue\ pass\ benefit\ program\ \$580|gigue\ pass\ benefit\ worth\ \$5001\.|gigue\ pass\ benefit\ for\ gig\-workers|gigue\ pass\ benefit\ for\ shift\-workers|gigue\ pass\ benefit\ program\ onsite|gigue\ pass\ benefits\ program\ onsite|gigue\ pass\ benefit\ plan\ onsite|gigue\ pass\ benefit\ package\ onsite|gigue\ pass\ benefit\ program\ on\-site|gigue\ pass\ benefits\ program\ on\-site|gigue\ pass\ benefit\ worth\ \$5003|gigue\ pass\ benefits\ worth\ \$5003|gigue\ pass\ benefit\ worth\ \$5004|gigue\ pass\ benefit\ worth\ having|gigue\ pass\ benefits\ worth\ having|gigue\ pass\ benefit\ \-\ program|gigue\ pass\ benefits\ \-\ program|gigue\ pass\ benefit\ —\ program|gigue\ pass\ benefits\ —\ program|gigue\ pass\ benefit\ \-\ plan|gigue\ pass\ benefit\ —\ plan|gigue\ pass\ benefit\ \-\ package|gigue\ pass\ benefit\ —\ included|gigue\ ﻿pass\ benefit|gigue\ ﻿\ pass\ benefit|gigue\ pass\ ﻿benefit|gigue\ pass\ ﻿\ benefits|gigue\ pass\ benefit﻿program|gigue\ pass\ benefits﻿program|gigue\ pass\ benefit​program|gigue\ pass\ benefit\ ​program|gigue\ pass\ benefit\ worth\ \$5003\.|gigue\ pass\ benefit\ program\ worth\ \$581|redeem\ gigue\ pass\ benefit\ package|claim\ gigue\ pass\ benefit\ plan|gigue\ pass\ benefit\ program\ hybrid|gigue\ pass\ benefit\ plan\ hybrid|gigue\ pass\ benefit\ worth\ \$5005|gigue\ pass\ benefits\ worth\ \$5005|gigue\ pass\ benefit\ worth\ \$5006|gigue\ pass\ benefit\ worth\ claiming|gigue\ pass\ benefits\ worth\ claiming|gigue\ pass\ benefit–included|gigue\ pass\ benefits–included|gigue\ pass\ benefit\ \-\ scheme|gigue\ pass\ benefit\ —\ scheme|gigue\ pass\ benefit\ \-\ policy|gigue\ pass\ benefit﻿plan|gigue\ pass\ benefits﻿plan|gigue\ pass\ benefit​plan|gigue\ pass\ benefit\ ​plan|gigue\ pass\ ﻿benefits|gigue\ pass\ benefit\ ﻿program|gigue\ pass\ benefits\ ﻿\ program|redeem\ gigue\ pass\ benefit\ scheme|claim\ gigue\ pass\ benefit\ package|gigue\ pass\ benefit\ program\ worth\ \$582|gigue\ pass\ benefit\ plan\ worth\ \$582|gigue\ pass\ benefit\ package\ hybrid|gigue\ pass\ benefits\ program\ hybrid|gigue\ pass\ benefit\ worth\ \$5005\.)[.!)]?$/.test(x));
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
