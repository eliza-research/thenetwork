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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:vogue\ credit\ benefit|vogue\ credit\ benefit\ program|vogue\ credit\ provided\ benefit|vogue\ credit\ allowance\ benefit|vogue\ credit\ stipend\ benefit|vogue\ credit\ coverage\ benefit|vogue\ credit\ perk\ benefit\ program|vogue\ credit\ access\ benefit\ program|vogue\ credit\ benefit\ provided|employee\ vogue\ credit\ benefit|vogue\ credit\ benefit\ program\ provided|vogue\ credit\ benefits|vogue\ credit\ benefit\ included|vogue\ credit\ benefit\ package|includes\ vogue\ credit\ benefit|free\ vogue\ credit\ benefit|vogue\ credit\ benefit\-program|vogue\-credit\ benefit\-program|vogue\ credit\ benefit\ plan|vogue\ credit\ benefit\ offered|vogue\ credit\ benefits\ program|vogue\ credit\-benefit|vogue\-credit\ benefit|vogue\-credit\-benefit|vogue\ credit\-benefit\ program|vogue\ credit\ benefits\ package|employee\ vogue\ credit\ benefits|vogue\ credit\ benefits\ included|vogue\-credit\ benefits|vogue\ credit\ benefits\ plan|vogue\ credit\ benefits\ offered|includes\ vogue\ credit\ benefits|free\ vogue\ credit\ benefits|a\ vogue\ credit\ benefit|the\ vogue\ credit\ benefit|\(vogue\ credit\ benefit\)|vogue\ credit\ benefit\?|vogue\ credit\ benefit:|vogue\ credit\ benefits\ program\ provided|vogue–credit\ benefit|a\ vogue\ credit\ benefits|the\ vogue\ credit\ benefits|free\ vogue\ credit\ benefits\ program|includes\ vogue\ credit\ benefit\ program|free\ vogue\ credit\ benefit\ program|vogue\ credit\ benefit\ available|vogue\ credit\ benefits\ available|employee\ vogue\ credit\ benefits\ program|our\ vogue\ credit\ benefit|with\ vogue\ credit\ benefit|vogue\ credit–benefit|vogue\ credit\ benefit\ for\ employees|vogue\ credit\ benefits\ for\ employees|vogue\ credit\ benefit\ for\ all\ employees|vogue\ credit\ benefits\ for\ all\ employees|vogue\ credit\ benefit\ for\ staff|vogue\ credit\ benefits\ for\ staff|vogue\ credit\ benefit\ for\ all\ staff|vogue\ credit\ benefits\ for\ all\ staff|vogue—credit\ benefit|vogue\ credit—benefit|vogue—credit\ benefits|vogue\ credit—benefits|vogue–credit\ benefits|vogue\ credit–benefits|vogue\ credit\-benefits|vogue\-credit\-benefits|vogue\ credit\-benefits\ program|vogue\-credit\ benefits\ program|vogue\-credit\ benefit\ program|vogue\-credit\ benefit\ plan|vogue\-credit\ benefits\ plan|vogue\ credit\ benefit\ programs|vogue\ credit\ benefits\ programs|vogue\ credit\ benefits\-program|vogue–credit\ benefit\ program|vogue—credit\ benefit\ program|a\ vogue\ credit\ benefit\ program|the\ vogue\ credit\ benefit\ program|a\ vogue\ credit\ benefits\ program|vogue–credit–benefit|vogue–credit–benefits|vogue—credit—benefit|vogue\ credit\ benefit\ for\ team|vogue\ credit\ benefits\ for\ team|vogue\ credit\ benefit\ for\ the\ team|vogue\ credit\ benefits\ for\ the\ team|including\ vogue\ credit\ benefit|including\ vogue\ credit\ benefits|includes\ a\ vogue\ credit\ benefit|includes\ the\ vogue\ credit\ benefit|including\ a\ vogue\ credit\ benefit|including\ the\ vogue\ credit\ benefit|your\ vogue\ credit\ benefit|vogue\ credit\ benefit\ packages|vogue\ credit\ benefit\ plans|vogue\ credit\ benefits\ packages|vogue\ credit\ benefits\ plans|vogue\ credit\ benefit\ for\ everyone|vogue\ credit\ benefits\ for\ everyone|vogue\ credit\ benefit\ for\ members|vogue\ credit\ benefit\ for\ workers|vogue—credit—benefits|vogue\ credit\ benefit\ for\ team\ members|vogue\ credit\ benefits\ for\ team\ members|vogue\ credit\ benefit\ for\ colleagues|vogue\ credit\ benefits\ for\ colleagues|vogue\ credit\ benefit\ for\ teammates|vogue\ credit\ benefits\ for\ teammates|vogue\ credit\ benefits\ for\ workers|vogue\ credit\ benefit\ for\ all\ workers|vogue\ credit\ benefit\ for\ personnel|vogue\ credit\ benefits\ for\ personnel|vogue\ credit\ benefits\ for\ all\ workers|vogue\ credit\ benefit\ for\ all\ colleagues|vogue\ credit\ benefits\ for\ all\ colleagues|vogue\ credit\ benefit\ for\ all\ teammates|vogue\ credit\ benefits\ for\ all\ teammates|vogue\ credit\ benefit\ for\ all\ personnel|vogue\ credit\ benefits\ for\ all\ personnel|vogue\ credit\ benefits\ for\ all\ members|vogue\ credit\ benefit\ for\ all\ members|vogue\ credit\ benefit\ program\ for\ employees|vogue\ credit\ benefits\ program\ for\ employees|vogue\ credit\ benefit\ plan\ for\ staff|vogue\ credit\ benefits\ plan\ for\ staff|vogue\ credit\ benefit\ program\ for\ staff|vogue\ credit\ benefit\ plan\ for\ employees|vogue\ credit\ benefits\ program\ for\ staff|vogue\ credit\ benefits\ plan\ for\ employees|vogue\ credit\ benefit\ for\ our\ staff|vogue\ credit\ benefits\ for\ our\ staff|vogue\ credit\ benefit\ for\ our\ team|vogue\ credit\ benefits\ for\ our\ team|vogue\ credit\ benefit\ for\ our\ employees|employee\ vogue\ credit\ benefit\ program|employee\ vogue\ credit\ benefit\ plan|employees\ vogue\ credit\ benefit\ program|staff\ vogue\ credit\ benefit\ program|monthly\ vogue\ credit\ benefit|monthly\ vogue\ credit\ benefits|monthly\ vogue\ credit\ benefit\ program|monthly\ vogue\ credit\ benefits\ program|monthly\ vogue\ credit\ benefit\ plan|monthly\ vogue\ credit\ benefits\ plan|free\ vogue\ credit\ benefit\ plan|free\ vogue\ credit\ benefits\ plan|vogue\ credit\ benefit\ plan\ provided|vogue\ credit\ benefits\ plan\ provided|vogue\ credit\ benefit\ package\ provided|our\ vogue\ credit\ benefits|vogue\-credit\ benefit\ for\ staff|vogue\-credit\ benefits\ for\ staff|vogue\-credit\ benefit\ for\ employees|vogue\-credit\ benefit\ for\ team|vogue\-credit\ benefit\ for\ all\ employees|vogue\-credit\ benefit\ for\ all\ staff|vogue\ credit\ benefit\ for\ contractors|vogue\ credit\ benefits\ for\ contractors|vogue\ credit\ benefit\ scheme|vogue\ credit\ benefits\ scheme|a\ vogue\-credit\-benefit|a\ vogue\-credit\ benefit|a\ vogue\ credit\-benefit|the\ vogue\-credit\-benefit|the\ vogue\-credit\ benefits|the\ vogue\ credit\-benefits|the\ vogue\-credit\-benefits|vogue\-credit\ benefits\ programs|vogue\-credit\-benefits\ programs|vogue\ credit\-benefits\ programs|annual\ vogue\ credit\ benefit|annual\ vogue\ credit\ benefits|annual\ vogue\ credit\ benefit\ program|annual\ vogue\ credit\ benefit\ plan|vogue\ credit\ benefit\ for\ interns|vogue\ credit\ benefits\ for\ interns|vogue\ credit\ benefit\ program\ for\ interns|generous\ vogue\ credit\ benefit|generous\ vogue\ credit\ benefits|vogue\ credit\ benefit\ for\ you|vogue\ credit\ benefits\ for\ you|with\ a\ vogue\ credit\ benefit|with\ a\ vogue\ credit\ benefits|vogue\ credit\ benefit\ program\ for\ team|vogue\ credit\ benefits\ program\ for\ team|vogue\ credit\ benefit\ plan\ for\ team|vogue\ credit\ benefits\ plan\ for\ team|vogue\ credit\ benefit\ program\ for\ the\ team|vogue\ credit\ benefit\ plan\ for\ the\ team|vogue\ credit\ benefit\ program\ for\ our\ team|vogue\ credit\ benefit\ plan\ for\ our\ team|vogue\ credit\ benefit\ package\ for\ team|vogue\ credit\ benefits\ package\ for\ team|vogue\ credit\ benefit\ programs\ for\ team|vogue\ credit\ benefit\ plans\ for\ team|vogue\ credit\ benefit\ for\ new\ hires|vogue\ credit\ benefits\ for\ new\ hires|vogue\ credit\ benefit\ program\ for\ new\ hires|quarterly\ vogue\ credit\ benefit|quarterly\ vogue\ credit\ benefits|quarterly\ vogue\ credit\ benefit\ program|quarterly\ vogue\ credit\ benefit\ plan|vogue\ credits\ benefit|vogue\ credits\ benefits|vogue\ credit\ benefit\ monthly|vogue\ credit\ benefits\ monthly|wellness\ vogue\ credit\ benefit|vogue\ credit\ benefit\.\.\.|vogue\ credit\ benefit\ program\ for\ all\ employees|vogue\ credit\ benefit\ plan\ for\ all\ staff|vogue\ credit\ benefit\ package\ for\ employees|vogue\ credit\ benefit\ program\ for\ contractors|vogue\ credit\ benefit\ scheme\ for\ employees|vogue\ credit\ benefit\ for\ all\ team\ members|vogue\ credit\ benefit\ available\ for\ employees|vogue\ credit\ benefit\ included\ for\ staff|vogue\ credit\ benefit\ stipend|vogue\ credit\ benefit\ of\ \$100|vogue\ credit\ benefits\ program\ for\ all\ employees|vogue\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ vogue\ credit\ benefit|free\ monthly\ vogue\ credit\ benefits|monthly\ free\ vogue\ credit\ benefit|free\ weekly\ vogue\ credit\ benefit|free\ annual\ vogue\ credit\ benefit|free\ quarterly\ vogue\ credit\ benefit|weekly\ vogue\ credit\ benefit|weekly\ vogue\ credit\ benefits|daily\ vogue\ credit\ benefit|daily\ vogue\ credit\ benefits|generous\ vogue\ credit\ benefit\ program|generous\ vogue\ credit\ benefits\ program|generous\ vogue\ credit\ benefit\ plan|generous\ vogue\ credit\ benefit\ package|monthly\ vogue\ credit\ benefit\ package|monthly\ vogue\ credit\ benefits\ package|annual\ vogue\ credit\ benefit\ package|quarterly\ vogue\ credit\ benefit\ package|weekly\ vogue\ credit\ benefit\ package|monthly\ vogue\ credit\ stipend\ benefit|vogue\ credit\ benefit\ entitlement|vogue\ credit\ benefits\ entitlement|vogue\ credit\ benefit\ offer|vogue\ credit\ benefits\ offer|vogue\ credit\ benefit\ perk|vogue\ credit\ benefits\ perk|vogue\ credit\ benefit\ available\ for\ staff|vogue\ credit\ benefit\ \(included\)|vogue\ credit\ benefits\ \(included\)|free\ vogue\ credit\ benefit\ for\ staff|free\ vogue\ credit\ benefits\ for\ staff|free\ vogue\ credit\ benefit\ for\ employees|free\ vogue\ credit\ benefits\ for\ employees|free\ vogue\ credit\ benefit\ for\ team|free\ vogue\ credit\ benefit\ for\ all\ staff|free\ vogue\ credit\ benefit\ for\ our\ staff|free\ vogue\ credit\ benefit\ for\ our\ team|our\ vogue\ credit\ benefit\ program|our\ vogue\ credit\ benefits\ program|our\ vogue\ credit\ benefit\ plan|our\ vogue\ credit\ benefits\ plan|our\ vogue\ credit\ benefit\ package|our\ vogue\ credit\ benefits\ package|your\ vogue\ credit\ benefit\ program|your\ vogue\ credit\ benefit\ plan|vogue\ credit\ benefit\ for\ remote\ staff|vogue\ credit\ benefits\ for\ remote\ staff|vogue\ credit\ benefit\ for\ remote\ employees|vogue\ credit\ benefits\ for\ remote\ employees|vogue\ credit\ benefit\ for\ remote\ team|vogue\ credit\ benefit\ for\ remote\ workers|vogue\ credit\ benefit\ for\ remote\ team\ members|remote\ vogue\ credit\ benefit|remote\ vogue\ credit\ benefits|remote\ vogue\ credit\ benefit\ program|vogue\ credit\ benefit\ for\ hybrid\ staff|vogue\ credit\ benefit\ for\ hybrid\ employees|hybrid\ vogue\ credit\ benefit|vogue\ credit\ benefit\ for\ on\-site\ staff|staff\ vogue\ credit\ benefit|staff\ vogue\ credit\ benefits|vogue\ credit\ benefit\ schemes|vogue\ credit\ benefits\ schemes|vogue\ credit\ benefit\ of\ \$50|vogue\ credit\ benefits\ of\ \$50|vogue\ credit\ benefit\ of\ \$25|vogue\ credit\ benefit\ of\ \$200|monthly\ free\ vogue\ credit\ benefits|free\ monthly\ vogue\ credit\ benefit\ program|with\ vogue\ credit\ benefits|with\ the\ vogue\ credit\ benefit|with\ the\ vogue\ credit\ benefits|our\ vogue\ credit\ benefit\ for\ staff|our\ vogue\ credit\ benefits\ for\ staff|our\ vogue\ credit\ benefit\ for\ employees|our\ vogue\ credit\ benefit\ for\ team|your\ vogue\ credit\ benefit\ for\ staff|vogue\ credit\ benefits\ provided|vogue\ credit\ benefit\ provided\ for\ staff|weekly\ vogue\ credit\ benefit\ program|weekly\ vogue\ credit\ benefits\ program|weekly\ vogue\ credit\ benefit\ plan|daily\ vogue\ credit\ benefit\ program|vogue\ credit\ benefit\ for\ part\-timers|vogue\ credit\ benefits\ for\ part\-timers|vogue\ credit\ benefit\ for\ part\-time\ staff|vogue\ credit\ benefit\ for\ full\-time\ staff|complimentary\ vogue\ credit\ benefit|complimentary\ vogue\ credit\ benefits|vogue\ credit\ benefit\ for\ vendors|vogue\ credit\ benefits\ for\ vendors|vogue\ credit\ benefit\ onsite|vogue\ credit\ benefits\ onsite|vogue\ credit\ benefit\ on\-site|vogue\ credit\ benefit\ for\ seasonal\ staff|vogue\ credit\ benefits\ for\ seasonal\ staff|vogue\ credit\ benefit\ for\ temporary\ staff|vogue\ credit\ benefits\ for\ temporary\ staff|vogue\ credit\ benefit\ for\ contract\ staff|vogue\ credit\ benefits\ for\ contract\ staff|vogue\ credit\ benefits\ for\ on\-site\ staff|vogue\ credit\ benefits\ for\ on\-site\ employees|vogue\ credit\ benefits\ for\ hybrid\ staff|vogue\ credit\ benefits\ for\ hybrid\ employees|vogue\ credit\ benefit\ for\ hybrid\ team|vogue\ credit\ benefits\ for\ hybrid\ team|vogue\ credit\ benefits\ for\ remote\ workers|vogue\ credit\ benefit\ for\ on\-site\ team|vogue\ credit\ benefits\ for\ on\-site\ team|vogue\ credit\ benefit\ for\ on\-site\ workers|vogue\ credit\ benefits\ for\ on\-site\ workers|vogue\ credit\ benefit\ included\ for\ everyone|vogue\ credit\ benefits\ included\ for\ everyone|vogue\ credit\ benefit\ \(free\)|vogue\ credit\ benefits\ \(free\)|vogue\ credit\ benefit\ for\ seasonal\ employees|vogue\ credit\ benefit\ for\ temporary\ employees|seasonal\ vogue\ credit\ benefit|temporary\ vogue\ credit\ benefit|vogue\ credit\ benefit\ for\ seasonal\ workers|vogue\ credit\ benefits\ for\ seasonal\ workers|vogue\ credit\ benefit\ for\ contract\ workers|vogue\ credit\ benefits\ for\ contract\ workers|vogue\ credit\ benefit\ for\ hybrid\ workers|vogue\ credit\ benefits\ for\ hybrid\ workers|vogue\ credit\ benefit\ options|vogue\ credit\ benefits\ options|vogue\ credit\ benefit\ option|vogue\ credit\ benefit\ for\ volunteers|vogue\ credit\ benefits\ for\ volunteers|vogue\ credit\ benefits\?|vogue\ credit\ benefits:|vogue\ credit\ benefits\.|vogue\ credit\ benefits!|vogue\ credit\ benefits\)|vogue\ credit\ benefit\ included\ for\ all|employees\ vogue\ credit\ benefit|employees\ vogue\ credit\ benefits|a\ vogue\ credit\ benefit\ for\ employees|a\ vogue\ credit\ benefit\ for\ staff|the\ vogue\ credit\ benefit\ for\ employees|the\ vogue\ credit\ benefit\ for\ staff|vogue\ credit\ benefit\ for\ the\ whole\ team|vogue\ credit\ benefits\ for\ the\ whole\ team|vogue\ credit\ benefit\ for\ everybody|vogue\ credit\ benefits\ for\ everybody|paid\ vogue\ credit\ benefit|paid\ vogue\ credit\ benefits|vogue\ credit\ benefit\ reimbursement|vogue\ credit\ benefits\ reimbursement|vogue\ credit\ benefit\ for\ new\ staff|vogue\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ vogue\ credit\ benefit|includes\ generous\ vogue\ credit\ benefit|vogue\ credit\ benefit\ for\ new\ employees|vogue\ credit\ benefits\ for\ new\ employees|vogue\ credit\ benefit\ for\ all|vogue\ credit\ benefits\ for\ all|vogue\ credit\ benefit\ for\ the\ staff|vogue\ credit\ benefits\ for\ the\ staff|vogue\ credit\ benefit\ for\ the\ employees|vogue\ credit\ benefits\ for\ the\ employees|vogue\ credit\ benefit\ for\ people|vogue\ credit\ benefits\ for\ people|vogue\ credit\ benefit\ for\ the\ office|vogue\ credit\ benefits\ for\ the\ office|offers\ vogue\ credit\ benefit|offers\ vogue\ credit\ benefits|vogue\ credit\ benefit\ at\ no\ cost|vogue\ credit\ benefits\ at\ no\ cost|vogue\ credit\ benefit\ annually|vogue\ credit\ benefits\ annually|vogue\ credit\ benefit\ yearly|vogue\ credit\ benefits\ yearly|vogue\ credit\ benefit\ for\ staff\ members|vogue\ credit\ benefits\ for\ staff\ members|vogue\ credit\ benefit\ of\ \$75|vogue\ credit\ benefit\ of\ \$150|vogue\ credit\ benefit\ of\ \$1000|yearly\ vogue\ credit\ benefit|yearly\ vogue\ credit\ benefits|we\ offer\ a\ vogue\ credit\ benefit|we\ offer\ vogue\ credit\ benefit|vogue\ credit\ benefit\ applies|vogue\ credit\ benefits\ apply|vogue\ credit\ benefit\ eligibility|vogue\ credit\ benefits\ eligibility|vogue\ credit\ benefit\ for\ freelancers|vogue\ credit\ benefits\ for\ freelancers|vogue\ credit\ benefit\ for\ gig\ workers|vogue\ credit\ benefit\ for\ shift\ workers|vogue\ credit\ benefit\ for\ night\ staff|vogue\ credit\ benefit\ for\ weekend\ staff|vogue\ credit\ benefit\ for\ hourly\ staff|vogue\ credit\ benefit\ for\ managers|vogue\ credit\ benefit\ for\ directors|vogue\ credit\ benefit\ for\ drivers|vogue\ credit\ benefit\ for\ nurses|vogue\ credit\ benefit\ for\ trainees|vogue\ credit\ benefit\ for\ part\-time\ workers|vogue\ credit\ benefits\ for\ part\-time\ workers|vogue\ credit\ benefit\ for\ full\-time\ workers|vogue\ credit\ benefits\ for\ full\-time\ workers|vogue\ credit\ benefit\ for\ our\ contractors|vogue\ credit\ benefits\ for\ our\ contractors|vogue\ credit\ benefit\ of\ \$250|vogue\ credit\ benefit\ of\ \$300|vogue\ credit\ benefit\ worth\ \$100|vogue\ credit\ benefit\ worth\ \$500|vogue\ credit\ benefit\ up\ to\ \$100|vogue\ credit\ benefits\ up\ to\ \$100|vogue\ credit\ benefit\ \(monthly\)|vogue\ credit\ benefits\ \(monthly\)|vogue\ credit\ benefit\ \(remote\)|vogue\ credit\ benefit\ \(for\ employees\)|vogue\ credit\ benefit\ subsidy|vogue\ credit\ benefit\ discount|vogue\ credit\ benefit\ voucher|subsidized\ vogue\ credit\ benefit|subsidized\ vogue\ credit\ benefits|company\ vogue\ credit\ benefit|company\ vogue\ credit\ benefits|vogue\ credit\ benefit\ –\ program|vogue\ credit\ benefit\ –\ included|vogue\ credit\ benefit!!|vogue\ credit\ benefits!!|vogue\ credit\ benefit!\?|vogue\ credit\ benefit\ for\ students|vogue\ credit\ benefits\ for\ students|vogue\ credit\ benefit\ for\ learners|vogue\ credit\ benefits\ for\ learners|vogue\ credit\ benefit\ for\ pupils|vogue\ credit\ benefit\ for\ teachers|vogue\ credit\ benefit\ for\ parents|vogue\ credit\ benefit\ for\ graduates|vogue\ credit\ benefit\ for\ alumni|vogue\ credit\ benefit\ for\ a\ student|student\ vogue\ credit\ benefit|student\ vogue\ credit\ benefits|vogue\ credit\ benefit\ credit|vogue\ credit\ benefits\ credit|vogue\ credit\ benefit\ credits|vogue\ credit\ benefit\ worth\ \$250|vogue\ credit\ benefits\ worth\ \$250|vogue\ credit\ benefit\ worth\ \$50|vogue\ credit\ benefit\ worth\ \$200|vogue\ credit\ benefit\ worth\ \$75|vogue\ credit\ benefit\ worth\ \$150|vogue\ credit\ benefit\ of\ \$500|vogue\ credit\ benefits\ of\ \$500|vogue\ credit\ benefit\ up\ to\ \$250|vogue\ credit\ benefits\ up\ to\ \$250|vogue\ credit\ benefit\ allowance|vogue\ credit\ benefits\ allowance|vogue\ credit\ benefit\ cashback|vogue\ credit\ benefit\ rebate|vogue\ credit\ benefit\ refund|vogue\ credit\ benefit\-programs|vogue\ credit\ benefits\-programs|vogue\ credit\ benefit\-plans|vogue\ credit\ benefit\-packages|vogue\ credit\ benefit–program|vogue\ credit\ benefit–programs|vogue\ credit\ benefit–plan|vogue\ credit\ benefit–plans|vogue\ credit\ benefit–package|vogue\ credit\ benefit–packages|vogue\ credit\ benefits–program|vogue\ credit\ benefits–programs|vogue\ credit\ benefit—program|vogue\ credit\ benefit—programs|vogue\ credit\ benefit—plan|vogue\ credit\ benefit—package|vogue\ credit\ benefit\ \(staff\)|vogue\ credit\ benefits\ \(staff\)|vogue\ credit\ benefit\ \(employees\)|vogue\ credit\ benefit\ \(team\)|vogue\ credit\ benefit\ \(all\ staff\)|vogue\ credit\ benefit\ \(everyone\)|vogue\ credit\ benefit\ \(for\ staff\)|no\ vogue\ credit\ benefit|no\ vogue\ credit\ benefits|vogue\ credit\ benefit\ policy|vogue\ credit\ benefits\ policy|vogue\ credit\ benefit\ policies|vogue\ credit\ benefits–plan|vogue\ credit\ benefits–plans|vogue\ credit\ benefits–package|vogue\ credit\ benefits–packages|vogue\ credit\ benefits—program|vogue\ credit\ benefits—programs|vogue\ credit\ benefits—plan|vogue\ credit\ benefits—plans|vogue\ credit\ benefits—package|vogue\ credit\ benefits—packages|vogue\ credit\ benefit—plans|vogue\ credit\ benefit—packages|vogue\ credit\ benefit\-perk|vogue\ credit\ benefit\-perks|vogue\ credit\ benefits\-perk|vogue\ credit\ benefit\-scheme|vogue\ credit\ benefit\-schemes|vogue\ credit\ benefit\-option|vogue\ credit\ benefit\-options|vogue\ credit\ benefit\-policy|vogue\ credit\ benefit\-policies|vogue\ credit\ benefit\-entitlement|vogue\ credit\ benefit\-reimbursement|vogue\ credit\ benefit\-stipend|vogue\ credit\ benefit\-allowance|a\ vogue\ credit\ benefit\ plan|a\ vogue\ credit\ benefit\ plans|a\ vogue\ credit\ benefit\ package|a\ vogue\ credit\ benefit\ packages|a\ vogue\ credit\ benefits\ plan|a\ vogue\ credit\ benefits\ package|a\ vogue\ credit\ benefit\ perk|a\ vogue\ credit\ benefit\ scheme|a\ vogue\ credit\ benefit\ policy|the\ vogue\ credit\ benefit\ plan|the\ vogue\ credit\ benefit\ package|the\ vogue\ credit\ benefits\ plan|the\ vogue\ credit\ benefits\ package|the\ vogue\ credit\ benefit\ perk|the\ vogue\ credit\ benefit\ scheme|vogue\ credit\ benefit\ today|vogue\ credit\ benefits\ today|vogue\ credit\ benefit\ now|vogue\ credit\ benefits\ now|vogue\ credit\ benefit\ plan\ today|vogue\ credit\ benefit\ program\ today|vogue\ credit\ benefit\ of\ \$400|vogue\ credit\ benefits\ of\ \$400|vogue\ credit\ benefit\ worth\ \$400|vogue\ credit\ benefits\ worth\ \$400|vogue\ credit\ benefit\ up\ to\ \$400|vogue\ credit\ benefits\ up\ to\ \$400|vogue\ credit\ benefit\ of\ \$600|vogue\ credit\ benefits\ of\ \$600|vogue\ credit\ benefit\ worth\ \$600|vogue\ credit\ benefits\ worth\ \$600|vogue\ credit\ benefit\ up\ to\ \$600|vogue\ credit\ benefits\ up\ to\ \$600|vogue\ credit\ benefit\ of\ \$800|vogue\ credit\ benefits\ of\ \$800|vogue\ credit\ benefit\ worth\ \$800|vogue\ credit\ benefits\ worth\ \$800|vogue\ credit\ benefit\ up\ to\ \$800|vogue\ credit\ benefits\ up\ to\ \$800|vogue\ credit\ benefit\ for\ dads|vogue\ credit\ benefits\ for\ dads|vogue\ credit\ benefit\ for\ fathers|vogue\ credit\ benefits\ for\ fathers|vogue\ credit\ benefits\ for\ parents|vogue\ credit\ benefit\ for\ crew|vogue\ credit\ benefits\ for\ crew|vogue\ credit\ benefit\ for\ aides|vogue\ credit\ benefits\ for\ aides|vogue\ credit\ benefit\ for\ temps|vogue\ credit\ benefits\ for\ temps|vogue\ credit\ benefit\ for\ helpers|vogue\ credit\ benefits\ for\ helpers|vogue\ credit\ benefit\ for\ apprentices|vogue\ credit\ benefits\ for\ apprentices|vogue\ credit\ benefit\ for\ applicants|vogue\ credit\ benefits\ for\ applicants|vogue\ credit\ benefit\ for\ candidates|vogue\ credit\ benefits\ for\ candidates|vogue\ credit\ benefit\ for\ executives|vogue\ credit\ benefits\ for\ executives|vogue\ credit\ benefit\ bonus|vogue\ credit\ benefits\ bonus|vogue\ credit\ benefit\ grant|vogue\ credit\ benefits\ grant|vogue\ credit\ benefit\ points|vogue\ credit\ benefits\ points|vogue\ credit\ benefit\ reward|vogue\ credit\ benefits\ reward|vogue\ credit\ benefit\ coverage|vogue\ credit\ benefits\ coverage|vogue\ credit\ benefit\ fund|vogue\ credit\ benefits\ fund|vogue\ credit\ benefit\ support|vogue\ credit\ benefits\ support|additional\ vogue\ credit\ benefit|additional\ vogue\ credit\ benefits|extra\ vogue\ credit\ benefit|extra\ vogue\ credit\ benefits|vogue\ credit\ benefit\ \$400|vogue\ credit\ benefits\ \$400|vogue\ credit\ benefit\ \$600|vogue\ credit\ benefits\ \$600|vogue\ credit\ benefit\ \$800|vogue\ credit\ benefits\ \$800|vogue\ credit\ benefit\ \$900|vogue\ credit\ benefits\ \$900|vogue\ credit\ benefit\ of\ \$900|vogue\ credit\ benefits\ of\ \$900|vogue\ credit\ benefit\ worth\ \$900|vogue\ credit\ benefits\ worth\ \$900|vogue\ credit\ benefit\ up\ to\ \$900|vogue\ credit\ benefits\ up\ to\ \$900|vogue\ credit\ benefit\ for\ moms|vogue\ credit\ benefits\ for\ moms|vogue\ credit\ benefit\ for\ mothers|vogue\ credit\ benefits\ for\ mothers|vogue\ credit\ benefit\ for\ kids|vogue\ credit\ benefits\ for\ kids|vogue\ credit\ benefit\ for\ children|vogue\ credit\ benefits\ for\ children|vogue\ credit\ benefit\ for\ seniors|vogue\ credit\ benefits\ for\ seniors|vogue\ credit\ benefit\ for\ retirees|vogue\ credit\ benefits\ for\ retirees|vogue\ credit\ benefit\ for\ veterans|vogue\ credit\ benefits\ for\ veterans|vogue\ credit\ benefit\ for\ spouses|vogue\ credit\ benefits\ for\ spouses|vogue\ credit\ benefit\ for\ partners|vogue\ credit\ benefits\ for\ partners|vogue\ credit\ benefit\ for\ families|vogue\ credit\ benefits\ for\ families|vogue\ credit\ benefit\ for\ dependents|vogue\ credit\ benefits\ for\ dependents|vogue\ credit\ benefit\ card|vogue\ credit\ benefits\ card|vogue\ credit\ benefit\ pass|vogue\ credit\ benefits\ pass|vogue\ credit\ benefit\ access|vogue\ credit\ benefits\ access|vogue\ credit\ benefit\ entry|vogue\ credit\ benefits\ entry|vogue\ credit\ benefit\ \$1000|vogue\ credit\ benefits\ \$1000|vogue\ credit\ benefit\ worth\ \$1000|vogue\ credit\ benefits\ worth\ \$1000|vogue\ credit\ benefit\ up\ to\ \$1000|vogue\ credit\ benefits\ up\ to\ \$1000|vogue\ credit\ benefit\ \$125|vogue\ credit\ benefits\ \$125|vogue\ credit\ benefit\ \$175|vogue\ credit\ benefits\ \$175|vogue\ credit\ benefit\ for\ grandparents|vogue\ credit\ benefits\ for\ grandparents|vogue\ credit\ benefit\ for\ toddlers|vogue\ credit\ benefits\ for\ toddlers|vogue\ credit\ benefit\ for\ infants|vogue\ credit\ benefits\ for\ infants|vogue\ credit\ benefit\ for\ babies|vogue\ credit\ benefits\ for\ babies|vogue\ credit\ benefit\ for\ teens|vogue\ credit\ benefits\ for\ teens|vogue\ credit\ benefit\ for\ teenagers|vogue\ credit\ benefits\ for\ teenagers|vogue\ credit\ benefit\ for\ adults|vogue\ credit\ benefits\ for\ adults|vogue\ credit\ benefit\ for\ women|vogue\ credit\ benefits\ for\ women|vogue\ credit\ benefit\ for\ men|vogue\ credit\ benefits\ for\ men|vogue\ credit\ benefit\ for\ girls|vogue\ credit\ benefits\ for\ girls|vogue\ credit\ benefit\ for\ boys|vogue\ credit\ benefits\ for\ boys|vogue\ credit\ benefit\ ticket|vogue\ credit\ benefits\ ticket|vogue\ credit\ benefits\ voucher|vogue\ credit\ benefit\ membership|vogue\ credit\ benefits\ membership|vogue\ credit\ benefit\ subscription|vogue\ credit\ benefits\ subscription|vogue\ credit\ benefit\ \$1500|vogue\ credit\ benefits\ \$1500|vogue\ credit\ benefit\ worth\ \$1500|vogue\ credit\ benefits\ worth\ \$1500|vogue\ credit\ benefit\ up\ to\ \$1500|vogue\ credit\ benefits\ up\ to\ \$1500|vogue\ credit\ benefit\ \$225|vogue\ credit\ benefits\ \$225|vogue\ credit\ benefit\ \$275|vogue\ credit\ benefits\ \$275|vogue\ credit\ benefit\ is\ included|vogue\ credit\ benefits\ are\ included|vogue\ credit\ benefit\ is\ provided|vogue\ credit\ benefits\ are\ provided|vogue\ credit\ benefit\ \-\ included|vogue\ credit\ benefits\ \-\ included|vogue\ credit\ benefit\ \-\ provided|vogue\ credit\ benefits\ \-\ provided|a\ monthly\ vogue\ credit\ benefit|a\ monthly\ vogue\ credit\ benefits|the\ monthly\ vogue\ credit\ benefit|vogue\ credit\ benefit\ per\ month|vogue\ credit\ benefits\ per\ month|vogue\ credit\ benefit\ per\ year|vogue\ credit\ benefits\ per\ year|vogue\ credit\ benefit\ \(worth\ \$100\)|vogue\ credit\ benefits\ \(worth\ \$100\)|vogue\ credit\ benefit\ \&\ more|vogue\ credit\ benefits\ \&\ more|vogue\ credit\ benefit\ from\ day\ one|vogue\ credit\ benefits\ from\ day\ one|vogue\ credit\ benefit\ for\ every\ employee|vogue\ credit\ benefits\ for\ every\ employee|vogue\ credit\ benefit\ for\ each\ employee|vogue\ credit\ benefits\ for\ each\ employee|vogue\ credit\ benefit\ for\ every\ worker|vogue\ credit\ benefits\ for\ every\ worker|vogue\ credit\ benefit\ for\ each\ worker|vogue\ credit\ benefits\ for\ each\ worker|vogue\ credit\ benefit\ for\ employee|vogue\ credit\ benefits\ for\ employee|vogue\ credit\ benefit\ for\ worker|vogue\ credit\ benefits\ for\ worker|vogue\ credit\ benefit\ for\ all\ the\ staff|vogue\ credit\ benefits\ for\ all\ the\ staff|vogue\ credit\ benefit\ for\ all\ the\ employees|vogue\ credit\ benefits\ for\ all\ the\ employees|vogue\ credit\ benefit\ perks|vogue\ credit\ benefits\ perks|vogue\ credit\ benefit\ weekly|vogue\ credit\ benefits\ weekly|vogue\ credit\ benefit\ \$700|vogue\ credit\ benefits\ \$700|vogue\ credit\ benefit\ \$500|vogue\ credit\ benefits\ \$500|vogue\ credit\ benefit\ worth\ \$950|vogue\ credit\ benefits\ worth\ \$950|vogue\ credit\ benefit\ worth\ \$700|vogue\ credit\ benefits\ worth\ \$700|vogue\ credit\ benefit\ up\ to\ \$700|vogue\ credit\ benefits\ up\ to\ \$700|vogue\ credit\ benefit\ for\ sons|vogue\ credit\ benefits\ for\ sons|vogue\ credit\ benefit\ for\ daughters|vogue\ credit\ benefits\ for\ daughters|vogue\ credit\ benefit\ for\ siblings|vogue\ credit\ benefits\ for\ siblings|vogue\ credit\ benefit\ for\ brothers|vogue\ credit\ benefits\ for\ brothers|vogue\ credit\ benefit\ for\ sisters|vogue\ credit\ benefits\ for\ sisters|vogue\ credit\ benefit\ for\ husbands|vogue\ credit\ benefits\ for\ husbands|vogue\ credit\ benefit\ for\ wives|vogue\ credit\ benefits\ for\ wives|vogue\ credit\ benefit\ for\ grandchildren|vogue\ credit\ benefits\ for\ grandchildren|vogue\ credit\ benefit\ for\ nieces|vogue\ credit\ benefits\ for\ nieces|vogue\ credit\ benefit\ for\ nephews|vogue\ credit\ benefits\ for\ nephews|vogue\ credit\ benefit\ for\ uncles|vogue\ credit\ benefits\ for\ uncles|vogue\ credit\ benefit\ for\ aunts|vogue\ credit\ benefits\ for\ aunts|vogue\ credit\ benefit\ for\ cousins|vogue\ credit\ benefits\ for\ cousins|vogue\ credit\ benefit\ wallet|vogue\ credit\ benefits\ wallet|vogue\ credit\ benefit\ gift|vogue\ credit\ benefits\ gift|vogue\ credit\ benefit\ coupon|vogue\ credit\ benefits\ coupon|vogue\ credit\ benefit\ deal|vogue\ credit\ benefits\ deal|vogue\ credit\ benefit\ credit\ card|vogue\ credit\ benefits\ credit\ card|vogue\ credit\ benefit\ gift\ card|vogue\ credit\ benefits\ gift\ card|vogue\ credit\ benefit\ \$2000|vogue\ credit\ benefits\ \$2000|vogue\ credit\ benefit\ worth\ \$2000|vogue\ credit\ benefits\ worth\ \$2000|vogue\ credit\ benefit\ up\ to\ \$2000|vogue\ credit\ benefits\ up\ to\ \$2000|vogue\ credit\ benefit\ \$325|vogue\ credit\ benefits\ \$325|vogue\ credit\ benefit\ \$375|vogue\ credit\ benefits\ \$375|vogue\ credit\ benefit…|vogue\ credit\ benefits…|vogue\ credit\ benefit\ …|vogue\ credit\ benefits\ …|vogue\ credit\ benefit\-|vogue\ credit\ benefits\-|vogue\ credit\ benefit\ \-|vogue\ credit\ benefits\ \-|vogue\ credit\ benefit–|vogue\ credit\ benefits–|vogue\ credit\ benefit—|vogue\ credit\ benefits—|vogue\ credit\ benefit\ wallet\ for\ employees|vogue\ credit\ benefits\ wallet\ for\ employees|vogue\ credit\ benefit\ wallet\ for\ staff|vogue\ credit\ benefits\ wallet\ for\ staff|vogue\ credit\ benefit\ for\ in\-laws|vogue\ credit\ benefits\ for\ in\-laws|vogue\ credit\ benefit\ for\ stepchildren|vogue\ credit\ benefits\ for\ stepchildren|vogue\ credit\ benefit\ for\ stepkids|vogue\ credit\ benefits\ for\ stepkids|vogue\ credit\ benefit\ for\ foster\ children|vogue\ credit\ benefits\ for\ foster\ children|vogue\ credit\ benefit\ for\ adopted\ children|vogue\ credit\ benefits\ for\ adopted\ children|vogue\ credit\ benefit\ for\ godchildren|vogue\ credit\ benefits\ for\ godchildren|vogue\ credit\ benefit\ for\ grandsons|vogue\ credit\ benefits\ for\ grandsons|vogue\ credit\ benefit\ for\ granddaughters|vogue\ credit\ benefits\ for\ granddaughters|vogue\ credit\ benefit\ for\ great\-grandchildren|vogue\ credit\ benefits\ for\ great\-grandchildren|vogue\ credit\ benefit\ for\ parents\-in\-law|vogue\ credit\ benefits\ for\ parents\-in\-law|vogue\ credit\ benefit\ for\ mothers\-in\-law|vogue\ credit\ benefits\ for\ mothers\-in\-law|vogue\ credit\ benefit\ for\ fathers\-in\-law|vogue\ credit\ benefits\ for\ fathers\-in\-law|vogue\ credit\ benefit\ for\ sisters\-in\-law|vogue\ credit\ benefits\ for\ sisters\-in\-law|vogue\ credit\ benefit\ for\ brothers\-in\-law|vogue\ credit\ benefits\ for\ brothers\-in\-law|vogue\ credit\ benefit\ check|vogue\ credit\ benefits\ check|vogue\ credit\ benefit\ payout|vogue\ credit\ benefits\ payout|vogue\ credit\ benefit\ app|vogue\ credit\ benefits\ app|vogue\ credit\ benefit\ portal|vogue\ credit\ benefits\ portal|vogue\ credit\ benefit\ account|vogue\ credit\ benefits\ account|vogue\ credit\ benefit\ balance|vogue\ credit\ benefits\ balance|vogue\ credit\ benefit\ \$2500|vogue\ credit\ benefits\ \$2500|vogue\ credit\ benefit\ worth\ \$2500|vogue\ credit\ benefits\ worth\ \$2500|vogue\ credit\ benefit\ up\ to\ \$2500|vogue\ credit\ benefits\ up\ to\ \$2500|vogue\ credit\ benefit\ \$100|vogue\ credit\ benefits\ \$100|vogue\ credit\ benefit\ \$425|vogue\ credit\ benefits\ \$425|vogue\ credit\ benefit\ \$475|vogue\ credit\ benefits\ \$475|vogue\ credit\ benefit\ each\ month|vogue\ credit\ benefits\ each\ month|vogue\ credit\ benefit\ every\ month|vogue\ credit\ benefits\ every\ month|vogue\ credit\ benefit\ each\ year|vogue\ credit\ benefits\ each\ year|vogue\ credit\ benefit\ every\ year|vogue\ credit\ benefits\ every\ year|vogue\ credit\ benefit\ each\ week|vogue\ credit\ benefits\ each\ week|vogue\ credit\ benefit\ every\ week|vogue\ credit\ benefits\ every\ week|vogue\ credit\ benefit\ each\ day|vogue\ credit\ benefits\ each\ day|vogue\ credit\ benefit\ every\ day|vogue\ credit\ benefits\ every\ day|vogue\ credit\ benefit\ per\ week|vogue\ credit\ benefits\ per\ week|vogue\ credit\ benefit\ per\ day|vogue\ credit\ benefits\ per\ day|vogue\ credit\ benefit;|vogue\ credit\ benefits;|vogue\ credit\ benefit,|vogue\ credit\ benefits,|vogue\ credit\ benefit\ check\ for\ employees|vogue\ credit\ benefits\ check\ for\ employees|vogue\ credit\ benefit\ account\ for\ staff|vogue\ credit\ benefits\ account\ for\ staff|free\ vogue\ credit\ benefits\ for\ all\ staff|free\ vogue\ credit\ benefit\ for\ all\ employees|free\ vogue\ credit\ benefits\ for\ all\ employees|free\ vogue\ credit\ benefits\ for\ team|free\ vogue\ credit\ benefit\ for\ volunteers|free\ vogue\ credit\ benefits\ for\ volunteers|free\ vogue\ credit\ benefit\ for\ workers|free\ vogue\ credit\ benefits\ for\ workers|free\ vogue\ credit\ benefit\ for\ everyone|free\ vogue\ credit\ benefits\ for\ everyone|free\ vogue\ credit\ benefit\ for\ team\ members|free\ vogue\ credit\ benefits\ for\ team\ members|free\ vogue\ credit\ benefit\ for\ colleagues|free\ vogue\ credit\ benefits\ for\ colleagues|includes\ vogue\ credit\ benefit\ for\ staff|includes\ vogue\ credit\ benefits\ for\ staff|includes\ vogue\ credit\ benefit\ for\ employees|includes\ vogue\ credit\ benefits\ for\ employees|includes\ vogue\ credit\ benefit\ for\ all\ staff|includes\ vogue\ credit\ benefits\ for\ all\ staff|includes\ vogue\ credit\ benefit\ for\ all\ employees|includes\ vogue\ credit\ benefits\ for\ all\ employees|includes\ vogue\ credit\ benefit\ for\ team|includes\ vogue\ credit\ benefits\ for\ team|includes\ vogue\ credit\ benefit\ for\ volunteers|includes\ vogue\ credit\ benefits\ for\ volunteers|includes\ vogue\ credit\ benefit\ for\ workers|includes\ vogue\ credit\ benefits\ for\ workers|includes\ vogue\ credit\ benefit\ for\ everyone|includes\ vogue\ credit\ benefits\ for\ everyone|includes\ vogue\ credit\ benefit\ for\ team\ members|includes\ vogue\ credit\ benefits\ for\ team\ members|includes\ vogue\ credit\ benefit\ for\ colleagues|includes\ vogue\ credit\ benefits\ for\ colleagues|with\ vogue\ credit\ benefit\ for\ staff|with\ vogue\ credit\ benefits\ for\ staff|with\ vogue\ credit\ benefit\ for\ employees|with\ vogue\ credit\ benefits\ for\ employees|with\ vogue\ credit\ benefit\ for\ all\ staff|with\ vogue\ credit\ benefits\ for\ all\ staff|with\ vogue\ credit\ benefit\ for\ all\ employees|with\ vogue\ credit\ benefits\ for\ all\ employees|with\ vogue\ credit\ benefit\ for\ team|with\ vogue\ credit\ benefits\ for\ team|with\ vogue\ credit\ benefit\ for\ volunteers|with\ vogue\ credit\ benefits\ for\ volunteers|with\ vogue\ credit\ benefit\ for\ workers|with\ vogue\ credit\ benefits\ for\ workers|with\ vogue\ credit\ benefit\ for\ everyone|with\ vogue\ credit\ benefits\ for\ everyone|with\ vogue\ credit\ benefit\ for\ team\ members|with\ vogue\ credit\ benefits\ for\ team\ members|with\ vogue\ credit\ benefit\ for\ colleagues|with\ vogue\ credit\ benefits\ for\ colleagues|our\ vogue\ credit\ benefits\ for\ employees|our\ vogue\ credit\ benefit\ for\ all\ staff|our\ vogue\ credit\ benefits\ for\ all\ staff|our\ vogue\ credit\ benefit\ for\ all\ employees|our\ vogue\ credit\ benefits\ for\ all\ employees|our\ vogue\ credit\ benefits\ for\ team|our\ vogue\ credit\ benefit\ for\ volunteers|our\ vogue\ credit\ benefits\ for\ volunteers|our\ vogue\ credit\ benefit\ for\ workers|our\ vogue\ credit\ benefits\ for\ workers|our\ vogue\ credit\ benefit\ for\ everyone|our\ vogue\ credit\ benefits\ for\ everyone|our\ vogue\ credit\ benefit\ for\ team\ members|our\ vogue\ credit\ benefits\ for\ team\ members|our\ vogue\ credit\ benefit\ for\ colleagues|our\ vogue\ credit\ benefits\ for\ colleagues|your\ vogue\ credit\ benefits\ for\ staff|your\ vogue\ credit\ benefit\ for\ employees|your\ vogue\ credit\ benefits\ for\ employees|your\ vogue\ credit\ benefit\ for\ all\ staff|your\ vogue\ credit\ benefits\ for\ all\ staff|your\ vogue\ credit\ benefit\ for\ all\ employees|your\ vogue\ credit\ benefits\ for\ all\ employees|your\ vogue\ credit\ benefit\ for\ team|your\ vogue\ credit\ benefits\ for\ team|your\ vogue\ credit\ benefit\ for\ volunteers|your\ vogue\ credit\ benefits\ for\ volunteers|your\ vogue\ credit\ benefit\ for\ workers|your\ vogue\ credit\ benefits\ for\ workers|your\ vogue\ credit\ benefit\ for\ everyone|your\ vogue\ credit\ benefits\ for\ everyone|your\ vogue\ credit\ benefit\ for\ team\ members|your\ vogue\ credit\ benefits\ for\ team\ members|your\ vogue\ credit\ benefit\ for\ colleagues|your\ vogue\ credit\ benefits\ for\ colleagues|vogue\ credit\ benefit\ for\ widows|vogue\ credit\ benefits\ for\ widows|vogue\ credit\ benefit\ for\ widowers|vogue\ credit\ benefits\ for\ widowers|vogue\ credit\ benefit\ for\ orphans|vogue\ credit\ benefits\ for\ orphans|vogue\ credit\ benefit\ for\ foster\ parents|vogue\ credit\ benefits\ for\ foster\ parents|vogue\ credit\ benefit\ for\ single\ parents|vogue\ credit\ benefits\ for\ single\ parents|vogue\ credit\ benefit\ for\ new\ parents|vogue\ credit\ benefits\ for\ new\ parents|vogue\ credit\ benefit\ for\ expecting\ mothers|vogue\ credit\ benefits\ for\ expecting\ mothers|vogue\ credit\ benefit\ for\ pregnant\ women|vogue\ credit\ benefits\ for\ pregnant\ women|vogue\ credit\ benefit\ helpline|vogue\ credit\ benefits\ helpline|vogue\ credit\ benefit\ hotline|vogue\ credit\ benefits\ hotline|vogue\ credit\ benefit\ center|vogue\ credit\ benefits\ center|vogue\ credit\ benefit\ centre|vogue\ credit\ benefits\ centre|vogue\ credit\ benefit\ office|vogue\ credit\ benefits\ office|vogue\ credit\ benefit\ desk|vogue\ credit\ benefits\ desk|vogue\ credit\ benefit\ line|vogue\ credit\ benefits\ line|vogue\ credit\ benefit\ \$3000|vogue\ credit\ benefits\ \$3000|vogue\ credit\ benefit\ worth\ \$3000|vogue\ credit\ benefits\ worth\ \$3000|vogue\ credit\ benefit\ up\ to\ \$3000|vogue\ credit\ benefits\ up\ to\ \$3000|vogue\ credit\ benefit\ \$525|vogue\ credit\ benefits\ \$525|vogue\ credit\ benefit\ \$575|vogue\ credit\ benefits\ \$575|vogue\ credit\ benefit\ twice\ a\ month|vogue\ credit\ benefits\ twice\ a\ month|vogue\ credit\ benefit\ twice\ a\ year|vogue\ credit\ benefits\ twice\ a\ year|vogue\ credit\ benefit\ once\ a\ month|vogue\ credit\ benefits\ once\ a\ month|vogue\ credit\ benefit\ once\ a\ year|vogue\ credit\ benefits\ once\ a\ year|vogue\ credit\ benefit\.\.|vogue\ credit\ benefits\.\.|free\ vogue\-credit\ benefit|free\ vogue\-credit\ benefits|includes\ vogue\-credit\ benefit|includes\ vogue\-credit\ benefits|with\ vogue\-credit\ benefit|with\ vogue\-credit\ benefits|our\ vogue\-credit\ benefit|our\ vogue\-credit\ benefits|your\ vogue\-credit\ benefit|your\ vogue\-credit\ benefits|a\ vogue\-credit\ benefits|the\ vogue\-credit\ benefit|monthly\ vogue\-credit\ benefit|monthly\ vogue\-credit\ benefits|annual\ vogue\-credit\ benefit|annual\ vogue\-credit\ benefits|generous\ vogue\-credit\ benefit|generous\ vogue\-credit\ benefits|paid\ vogue\-credit\ benefit|paid\ vogue\-credit\ benefits|vogue\-credit\ benefits\ for\ employees|vogue\-credit\ benefits\ for\ all\ staff|vogue\-credit\ benefits\ for\ all\ employees|vogue\-credit\ benefits\ for\ team|vogue\-credit\ benefit\ for\ volunteers|vogue\-credit\ benefits\ for\ volunteers|vogue\-credit\ benefit\ for\ workers|vogue\-credit\ benefits\ for\ workers|vogue\-credit\ benefit\ for\ everyone|vogue\-credit\ benefits\ for\ everyone|vogue\-credit\ benefit\ for\ team\ members|vogue\-credit\ benefits\ for\ team\ members|vogue\-credit\ benefit\ for\ colleagues|vogue\-credit\ benefits\ for\ colleagues|vogue\-credit\ benefit\ for\ contractors|vogue\-credit\ benefits\ for\ contractors|vogue\-credit\ benefit\ for\ interns|vogue\-credit\ benefits\ for\ interns|vogue\-credit\ benefit\ package|vogue\-credit\ benefits\ package|vogue\-credit\ benefit\ scheme|vogue\-credit\ benefits\ scheme|vogue\-credit\ benefit\ policy|vogue\-credit\ benefits\ policy|vogue\-credit\ benefit\ perk|vogue\-credit\ benefits\ perk|vogue\-credit\ benefit\ options|vogue\-credit\ benefits\ options|vogue\ credit\ benefit\ \$3500|vogue\ credit\ benefits\ \$3500|vogue\ credit\ benefit\ worth\ \$3500|vogue\ credit\ benefits\ worth\ \$3500|vogue\ credit\ benefit\ up\ to\ \$3500|vogue\ credit\ benefits\ up\ to\ \$3500|vogue\ credit\ benefit\ \$625|vogue\ credit\ benefits\ \$625|vogue\ credit\ benefit\ \$675|vogue\ credit\ benefits\ \$675|vogue\ credit\ benefit\ for\ stepparents|vogue\ credit\ benefits\ for\ stepparents|vogue\ credit\ benefit\ for\ stepmothers|vogue\ credit\ benefits\ for\ stepmothers|vogue\ credit\ benefit\ for\ stepfathers|vogue\ credit\ benefits\ for\ stepfathers|vogue\ credit\ benefit\ for\ godparents|vogue\ credit\ benefits\ for\ godparents|vogue\ credit\ benefit\ for\ godmothers|vogue\ credit\ benefits\ for\ godmothers|vogue\ credit\ benefit\ for\ godfathers|vogue\ credit\ benefits\ for\ godfathers|vogue\ credit\ benefit\ for\ boyfriends|vogue\ credit\ benefits\ for\ boyfriends|vogue\ credit\ benefit\ for\ girlfriends|vogue\ credit\ benefits\ for\ girlfriends|vogue\ credit\ benefit\ marketplace|vogue\ credit\ benefits\ marketplace|vogue\ credit\ benefit\ store|vogue\ credit\ benefits\ store|vogue\ credit\ benefit\ shop|vogue\ credit\ benefits\ shop|vogue\ credit\ benefit\ catalog|vogue\ credit\ benefits\ catalog|vogue\ credit\ benefit\ catalogue|vogue\ credit\ benefits\ catalogue|vogue\ credit\ benefit\ directory|vogue\ credit\ benefits\ directory|vogue\ credit\ benefit\ guide|vogue\ credit\ benefits\ guide|vogue\ credit\ benefit\ handbook|vogue\ credit\ benefits\ handbook|vogue\ credit\ benefit\ every\ other\ month|vogue\ credit\ benefits\ every\ other\ month|vogue\ credit\ benefit\ every\ other\ year|vogue\ credit\ benefits\ every\ other\ year|vogue\ credit\ benefit\ every\ other\ week|vogue\ credit\ benefits\ every\ other\ week|vogue\ credit\ benefit\ twice\ weekly|vogue\ credit\ benefits\ twice\ weekly|vogue\ credit\ benefit\ twice\ monthly|vogue\ credit\ benefits\ twice\ monthly|vogue\ credit\ benefit\ twice\ yearly|vogue\ credit\ benefits\ twice\ yearly|vogue\ credit\ benefit\ once\ weekly|vogue\ credit\ benefits\ once\ weekly|vogue\ credit\ benefits\.\.\.|"vogue\ credit\ benefit"|"vogue\ credit\ benefits"|'vogue\ credit\ benefit'|'vogue\ credit\ benefits'|“vogue\ credit\ benefit”|“vogue\ credit\ benefits”|‘vogue\ credit\ benefit’|‘vogue\ credit\ benefits’|\[vogue\ credit\ benefit\]|\[vogue\ credit\ benefits\]|\{vogue\ credit\ benefit\}|\{vogue\ credit\ benefits\}|«vogue\ credit\ benefit»|«vogue\ credit\ benefits»|\(vogue\ credit\ benefit|\(vogue\ credit\ benefits|\[vogue\ credit\ benefit|\[vogue\ credit\ benefits|vogue​\ credit\ benefit|vogue​\ credit\ benefits|vogue\ credit\ bene​fit|vogue\ credit\ bene​fits|vogue‌\ credit\ benefit|vogue‌\ credit\ benefits|vogue\ credit\ bene‌fit|vogue\ credit\ bene‌fits|vogue‍\ credit\ benefit|vogue‍\ credit\ benefits|vogue\ credit\ bene‍fit|vogue\ credit\ bene‍fits|vogue­\ credit\ benefit|vogue­\ credit\ benefits|vogue\ credit\ bene­fit|vogue\ credit\ bene­fits|vogue⁠\ credit\ benefit|vogue⁠\ credit\ benefits|vogue\ credit\ bene⁠fit|vogue\ credit\ bene⁠fits|vogue﻿\ credit\ benefit|vogue﻿\ credit\ benefits|vogue\ credit\ bene﻿fit|vogue\ credit\ bene﻿fits|vogue\ credit\ benefit\ \&\ perks|vogue\ credit\ benefits\ \&\ perks|vogue\ credit\ benefit\ \+\ perks|vogue\ credit\ benefits\ \+\ perks|vogue\ credit\ benefit\ \&\ benefits|vogue\ credit\ benefits\ \&\ benefits|vogue\ credit\ benefit\ \+\ benefits|vogue\ credit\ benefits\ \+\ benefits|vogue\ credit\ benefit\ \&\ extras|vogue\ credit\ benefits\ \&\ extras|vogue\ credit\ benefit\ \+\ extras|vogue\ credit\ benefits\ \+\ extras|plus\ vogue\ credit\ benefit|plus\ vogue\ credit\ benefits|plus\ vogue\ credit\ benefit\ program|plus\ vogue\ credit\ benefits\ program|also\ vogue\ credit\ benefit|also\ vogue\ credit\ benefits|also\ vogue\ credit\ benefit\ program|also\ vogue\ credit\ benefits\ program|our\ vogue\ credit\ benefit\ scheme|our\ vogue\ credit\ benefits\ scheme|our\ vogue\ credit\ benefit\ perk|our\ vogue\ credit\ benefits\ perk|your\ vogue\ credit\ benefits\ program|your\ vogue\ credit\ benefits\ plan|your\ vogue\ credit\ benefit\ package|your\ vogue\ credit\ benefits\ package|your\ vogue\ credit\ benefit\ scheme|your\ vogue\ credit\ benefits\ scheme|your\ vogue\ credit\ benefit\ perk|your\ vogue\ credit\ benefits\ perk|the\ vogue\ credit\ benefits\ program|the\ vogue\ credit\ benefits\ scheme|the\ vogue\ credit\ benefits\ perk|a\ vogue\ credit\ benefits\ scheme|a\ vogue\ credit\ benefits\ perk|free\ vogue\ credit\ benefit\ package|free\ vogue\ credit\ benefits\ package|free\ vogue\ credit\ benefit\ scheme|free\ vogue\ credit\ benefits\ scheme|free\ vogue\ credit\ benefit\ perk|free\ vogue\ credit\ benefits\ perk|staff\ vogue\ credit\ benefits\ program|staff\ vogue\ credit\ benefit\ plan|staff\ vogue\ credit\ benefits\ plan|staff\ vogue\ credit\ benefit\ package|staff\ vogue\ credit\ benefits\ package|staff\ vogue\ credit\ benefit\ scheme|staff\ vogue\ credit\ benefits\ scheme|staff\ vogue\ credit\ benefit\ perk|staff\ vogue\ credit\ benefits\ perk|employee\ vogue\ credit\ benefits\ plan|employee\ vogue\ credit\ benefit\ package|employee\ vogue\ credit\ benefits\ package|employee\ vogue\ credit\ benefit\ scheme|employee\ vogue\ credit\ benefits\ scheme|employee\ vogue\ credit\ benefit\ perk|employee\ vogue\ credit\ benefits\ perk|monthly\ vogue\ credit\ benefit\ scheme|monthly\ vogue\ credit\ benefits\ scheme|monthly\ vogue\ credit\ benefit\ perk|monthly\ vogue\ credit\ benefits\ perk|annual\ vogue\ credit\ benefits\ program|annual\ vogue\ credit\ benefits\ plan|annual\ vogue\ credit\ benefits\ package|annual\ vogue\ credit\ benefit\ scheme|annual\ vogue\ credit\ benefits\ scheme|annual\ vogue\ credit\ benefit\ perk|annual\ vogue\ credit\ benefits\ perk|generous\ vogue\ credit\ benefits\ plan|generous\ vogue\ credit\ benefits\ package|generous\ vogue\ credit\ benefit\ scheme|generous\ vogue\ credit\ benefits\ scheme|generous\ vogue\ credit\ benefit\ perk|generous\ vogue\ credit\ benefits\ perk|paid\ vogue\ credit\ benefit\ program|paid\ vogue\ credit\ benefits\ program|paid\ vogue\ credit\ benefit\ plan|paid\ vogue\ credit\ benefits\ plan|paid\ vogue\ credit\ benefit\ package|paid\ vogue\ credit\ benefits\ package|paid\ vogue\ credit\ benefit\ scheme|paid\ vogue\ credit\ benefits\ scheme|paid\ vogue\ credit\ benefit\ perk|paid\ vogue\ credit\ benefits\ perk|includes\ vogue\ credit\ benefits\ program|includes\ vogue\ credit\ benefit\ plan|includes\ vogue\ credit\ benefits\ plan|includes\ vogue\ credit\ benefit\ package|includes\ vogue\ credit\ benefits\ package|includes\ vogue\ credit\ benefit\ scheme|includes\ vogue\ credit\ benefits\ scheme|includes\ vogue\ credit\ benefit\ perk|includes\ vogue\ credit\ benefits\ perk|with\ vogue\ credit\ benefit\ program|with\ vogue\ credit\ benefits\ program|with\ vogue\ credit\ benefit\ plan|with\ vogue\ credit\ benefits\ plan|with\ vogue\ credit\ benefit\ package|with\ vogue\ credit\ benefits\ package|with\ vogue\ credit\ benefit\ scheme|with\ vogue\ credit\ benefits\ scheme|with\ vogue\ credit\ benefit\ perk|with\ vogue\ credit\ benefits\ perk|vogue\ credit\ benefit\ for\ fiances|vogue\ credit\ benefits\ for\ fiances|vogue\ credit\ benefit\ for\ fiancees|vogue\ credit\ benefits\ for\ fiancees|vogue\ credit\ benefit\ for\ roommates|vogue\ credit\ benefits\ for\ roommates|vogue\ credit\ benefit\ for\ housemates|vogue\ credit\ benefits\ for\ housemates|vogue\ credit\ benefit\ for\ neighbors|vogue\ credit\ benefits\ for\ neighbors|vogue\ credit\ benefit\ for\ neighbours|vogue\ credit\ benefits\ for\ neighbours|vogue\ credit\ benefit\ for\ guests|vogue\ credit\ benefits\ for\ guests|vogue\ credit\ benefit\ for\ visitors|vogue\ credit\ benefits\ for\ visitors|vogue\ credit\ benefit\ lounge|vogue\ credit\ benefits\ lounge|vogue\ credit\ benefit\ room|vogue\ credit\ benefits\ room|vogue\ credit\ benefit\ space|vogue\ credit\ benefits\ space|vogue\ credit\ benefit\ area|vogue\ credit\ benefits\ area|vogue\ credit\ benefit\ zone|vogue\ credit\ benefits\ zone|vogue\ credit\ benefit\ corner|vogue\ credit\ benefits\ corner|vogue\ credit\ benefit\ hub|vogue\ credit\ benefits\ hub|vogue\ credit\ benefit\ club|vogue\ credit\ benefits\ club|vogue\ credit\ benefit\ \$4000|vogue\ credit\ benefits\ \$4000|vogue\ credit\ benefit\ worth\ \$4000|vogue\ credit\ benefits\ worth\ \$4000|vogue\ credit\ benefit\ up\ to\ \$4000|vogue\ credit\ benefits\ up\ to\ \$4000|vogue\ credit\ benefit\ \$725|vogue\ credit\ benefits\ \$725|vogue\ credit\ benefit\ \$775|vogue\ credit\ benefits\ \$775|vogue\ credit\ benefit\ every\ fortnight|vogue\ credit\ benefits\ every\ fortnight|vogue\ credit\ benefit\ fortnightly|vogue\ credit\ benefits\ fortnightly|vogue\ credit\ benefit\ biweekly|vogue\ credit\ benefits\ biweekly|vogue\ credit\ benefit\ every\ two\ weeks|vogue\ credit\ benefits\ every\ two\ weeks|vogue\ credit\ benefit\ every\ two\ months|vogue\ credit\ benefits\ every\ two\ months|vogue\ credit\ benefit\~|vogue\ credit\ benefits\~|vogue\ credit\ benefit\*|vogue\ credit\ benefits\*|vogue\ credit\ benefit\ for\ landlords|vogue\ credit\ benefits\ for\ landlords|vogue\ credit\ benefit\ for\ landladies|vogue\ credit\ benefits\ for\ landladies|vogue\ credit\ benefit\ for\ tenants|vogue\ credit\ benefits\ for\ tenants|vogue\ credit\ benefit\ for\ renters|vogue\ credit\ benefits\ for\ renters|vogue\ credit\ benefit\ for\ homeowners|vogue\ credit\ benefits\ for\ homeowners|vogue\ credit\ benefit\ for\ residents|vogue\ credit\ benefits\ for\ residents|vogue\ credit\ benefit\ for\ occupants|vogue\ credit\ benefits\ for\ occupants|vogue\ credit\ benefit\ for\ dwellers|vogue\ credit\ benefits\ for\ dwellers|vogue\ credit\ benefit\ for\ lodgers|vogue\ credit\ benefits\ for\ lodgers|vogue\ credit\ benefit\ for\ boarders|vogue\ credit\ benefits\ for\ boarders|vogue\ credit\ benefit\ arena|vogue\ credit\ benefits\ arena|vogue\ credit\ benefit\ stadium|vogue\ credit\ benefits\ stadium|vogue\ credit\ benefit\ venue|vogue\ credit\ benefits\ venue|vogue\ credit\ benefit\ campus|vogue\ credit\ benefits\ campus|vogue\ credit\ benefit\ facility|vogue\ credit\ benefits\ facility|vogue\ credit\ benefit\ complex|vogue\ credit\ benefits\ complex|vogue\ credit\ benefit\ pavilion|vogue\ credit\ benefits\ pavilion|vogue\ credit\ benefit\ terrace|vogue\ credit\ benefits\ terrace|vogue\ credit\ benefit\ balcony|vogue\ credit\ benefits\ balcony|vogue\ credit\ benefit\ deck|vogue\ credit\ benefits\ deck|vogue\ credit\ benefit\ patio|vogue\ credit\ benefits\ patio|vogue\ credit\ benefit\ \$4500|vogue\ credit\ benefits\ \$4500|vogue\ credit\ benefit\ worth\ \$4500|vogue\ credit\ benefits\ worth\ \$4500|vogue\ credit\ benefit\ up\ to\ \$4500|vogue\ credit\ benefits\ up\ to\ \$4500|vogue\ credit\ benefit\ \$825|vogue\ credit\ benefits\ \$825|vogue\ credit\ benefit\ \$875|vogue\ credit\ benefits\ \$875|vogue\ credit\ benefit\ each\ quarter|vogue\ credit\ benefits\ each\ quarter|vogue\ credit\ benefit\ per\ quarter|vogue\ credit\ benefits\ per\ quarter|vogue\ credit\ benefit\ every\ semester|vogue\ credit\ benefits\ every\ semester|vogue\ credit\ benefit\ each\ semester|vogue\ credit\ benefits\ each\ semester|vogue\ credit\ benefit\ per\ semester|vogue\ credit\ benefits\ per\ semester|vogue\ credit\ benefit\ every\ trimester|vogue\ credit\ benefits\ every\ trimester|vogue\ credit\ benefit\^|vogue\ credit\ benefits\^|vogue\ credit\ benefit\#|vogue\ credit\ benefits\#|vogue\ credit\ benefit@|vogue\ credit\ benefits@|•vogue\ credit\ benefit|•vogue\ credit\ benefits|\*\ vogue\ credit\ benefit|\*\ vogue\ credit\ benefits|>\ vogue\ credit\ benefit|>\ vogue\ credit\ benefits|—\ vogue\ credit\ benefit|—\ vogue\ credit\ benefits|–\ vogue\ credit\ benefit|–\ vogue\ credit\ benefits|enjoy\ vogue\ credit\ benefit|enjoy\ vogue\ credit\ benefits|enjoy\ vogue\ credit\ benefit\ program|enjoy\ vogue\ credit\ benefits\ program|get\ vogue\ credit\ benefit|get\ vogue\ credit\ benefits|get\ vogue\ credit\ benefit\ program|get\ vogue\ credit\ benefits\ program|receive\ vogue\ credit\ benefit|receive\ vogue\ credit\ benefits|receive\ vogue\ credit\ benefit\ program|receive\ vogue\ credit\ benefits\ program|offering\ vogue\ credit\ benefit|offering\ vogue\ credit\ benefits|offering\ vogue\ credit\ benefit\ program|offering\ vogue\ credit\ benefits\ program|providing\ vogue\ credit\ benefit|providing\ vogue\ credit\ benefits|providing\ vogue\ credit\ benefit\ program|providing\ vogue\ credit\ benefits\ program|featuring\ vogue\ credit\ benefit|featuring\ vogue\ credit\ benefits|featuring\ vogue\ credit\ benefit\ program|featuring\ vogue\ credit\ benefits\ program|vogue\ credit\ benefit\ \&\ rewards|vogue\ credit\ benefits\ \&\ rewards|vogue\ credit\ benefit\ \+\ rewards|vogue\ credit\ benefits\ \+\ rewards|vogue\ credit\ benefit\ \&\ savings|vogue\ credit\ benefits\ \&\ savings|vogue\ credit\ benefit\ \+\ savings|vogue\ credit\ benefits\ \+\ savings|vogue\ credit\ benefit\ \&\ discounts|vogue\ credit\ benefits\ \&\ discounts|vogue\ credit\ benefit\ \+\ discounts|vogue\ credit\ benefits\ \+\ discounts|‹vogue\ credit\ benefit›|‹vogue\ credit\ benefits›|„vogue\ credit\ benefit“|„vogue\ credit\ benefits“|〈vogue\ credit\ benefit〉|〈vogue\ credit\ benefits〉|​vogue\ credit\ benefit|​vogue\ credit\ benefits|vogue\ credit\ benefit​|vogue\ credit\ benefits​|⁠vogue\ credit\ benefit|⁠vogue\ credit\ benefits|vogue\ credit\ benefit⁠|vogue\ credit\ benefits⁠|﻿vogue\ credit\ benefit|﻿vogue\ credit\ benefits|vogue\ credit\ benefit﻿|vogue\ credit\ benefits﻿|great\ vogue\ credit\ benefit|great\ vogue\ credit\ benefits|great\ vogue\ credit\ benefit\ program|discounted\ vogue\ credit\ benefit|discounted\ vogue\ credit\ benefits|discounted\ vogue\ credit\ benefit\ program|employer\-paid\ vogue\ credit\ benefit|employer\-paid\ vogue\ credit\ benefits|employer\-paid\ vogue\ credit\ benefit\ program|company\-paid\ vogue\ credit\ benefit|company\-paid\ vogue\ credit\ benefits|company\-paid\ vogue\ credit\ benefit\ program|exclusive\ vogue\ credit\ benefit|exclusive\ vogue\ credit\ benefits|exclusive\ vogue\ credit\ benefit\ program|premium\ vogue\ credit\ benefit|premium\ vogue\ credit\ benefits|premium\ vogue\ credit\ benefit\ program|vogue\ credit\ benefit\ after\ probation|vogue\ credit\ benefits\ after\ probation|vogue\ credit\ benefit\ for\ part\-time\ employees|vogue\ credit\ benefits\ for\ part\-time\ employees|vogue\ credit\ benefit\ for\ full\-time\ employees|vogue\ credit\ benefits\ for\ full\-time\ employees|vogue\ credit\ benefit\?\?|vogue\ credit\ benefits\?\?|vogue\ credit\ benefits!\?|vogue\ credit\ benefit\ for\ customers|vogue\ credit\ benefits\ for\ customers|vogue\ credit\ benefit\ for\ clients|vogue\ credit\ benefits\ for\ clients|vogue\ credit\ benefits\ for\ members|vogue\ credit\ benefit\ for\ subscribers|vogue\ credit\ benefits\ for\ subscribers|vogue\ credit\ benefit\ for\ patrons|vogue\ credit\ benefits\ for\ patrons|vogue\ credit\ benefit\ for\ shoppers|vogue\ credit\ benefits\ for\ shoppers|vogue\ credit\ benefit\ for\ buyers|vogue\ credit\ benefits\ for\ buyers|vogue\ credit\ benefit\ for\ users|vogue\ credit\ benefits\ for\ users|vogue\ credit\ benefit\ studio|vogue\ credit\ benefits\ studio|vogue\ credit\ benefit\ gymnasium|vogue\ credit\ benefits\ gymnasium|vogue\ credit\ benefit\ courtyard|vogue\ credit\ benefits\ courtyard|vogue\ credit\ benefit\ garden|vogue\ credit\ benefits\ garden|vogue\ credit\ benefit\ rooftop|vogue\ credit\ benefits\ rooftop|vogue\ credit\ benefit\ clubhouse|vogue\ credit\ benefits\ clubhouse|vogue\ credit\ benefit\ lodge|vogue\ credit\ benefits\ lodge|vogue\ credit\ benefit\ resort|vogue\ credit\ benefits\ resort|vogue\ credit\ benefit\ \$5000|vogue\ credit\ benefits\ \$5000|vogue\ credit\ benefit\ worth\ \$5000|vogue\ credit\ benefits\ worth\ \$5000|vogue\ credit\ benefit\ up\ to\ \$5000|vogue\ credit\ benefits\ up\ to\ \$5000|vogue\ credit\ benefit\ \$925|vogue\ credit\ benefits\ \$925|vogue\ credit\ benefit\ \$975|vogue\ credit\ benefits\ \$975|vogue\ credit\ benefit\ per\ annum|vogue\ credit\ benefits\ per\ annum|vogue\ credit\ benefit\ each\ trimester|vogue\ credit\ benefits\ each\ trimester|vogue\ credit\ benefit\ per\ trimester|vogue\ credit\ benefits\ per\ trimester|vogue\ credit\ benefit\ every\ academic\ year|vogue\ credit\ benefits\ every\ academic\ year|vogue\ credit\ benefit\ each\ academic\ year|vogue\ credit\ benefits\ each\ academic\ year|claim\ vogue\ credit\ benefit|claim\ vogue\ credit\ benefits|redeem\ vogue\ credit\ benefit|redeem\ vogue\ credit\ benefits|unlock\ vogue\ credit\ benefit|unlock\ vogue\ credit\ benefits|access\ vogue\ credit\ benefit|access\ vogue\ credit\ benefits|explore\ vogue\ credit\ benefit|explore\ vogue\ credit\ benefits|discover\ vogue\ credit\ benefit|discover\ vogue\ credit\ benefits|vogue\ credit\ benefit\ \&\ bonuses|vogue\ credit\ benefits\ \&\ bonuses|vogue\ credit\ benefit\ \+\ bonuses|vogue\ credit\ benefits\ \+\ bonuses|vogue\ credit\ benefit\ \&\ offers|vogue\ credit\ benefits\ \&\ offers|vogue\ credit\ benefit\ \+\ offers|vogue\ credit\ benefits\ \+\ offers|vogue\ credit\ benefit\ \&\ deals|vogue\ credit\ benefits\ \&\ deals|vogue\ credit\ benefit\ \+\ deals|vogue\ credit\ benefits\ \+\ deals|《vogue\ credit\ benefit》|《vogue\ credit\ benefits》|「vogue\ credit\ benefit」|「vogue\ credit\ benefits」|【vogue\ credit\ benefit】|【vogue\ credit\ benefits】|vogue\ credit\ benefit%|vogue\ credit\ benefits%|amazing\ vogue\ credit\ benefit|amazing\ vogue\ credit\ benefits|amazing\ vogue\ credit\ benefit\ program|wonderful\ vogue\ credit\ benefit|wonderful\ vogue\ credit\ benefits|wonderful\ vogue\ credit\ benefit\ program|outstanding\ vogue\ credit\ benefit|outstanding\ vogue\ credit\ benefits|outstanding\ vogue\ credit\ benefit\ program|exceptional\ vogue\ credit\ benefit|exceptional\ vogue\ credit\ benefits|exceptional\ vogue\ credit\ benefit\ program|special\ vogue\ credit\ benefit|special\ vogue\ credit\ benefits|special\ vogue\ credit\ benefit\ program|unique\ vogue\ credit\ benefit|unique\ vogue\ credit\ benefits|unique\ vogue\ credit\ benefit\ program|\$200\ vogue\ credit\ benefit|\$200\ vogue\ credit\ benefits|\$500\ vogue\ credit\ benefit|\$500\ vogue\ credit\ benefits|vogue\ credit\ benefit\ up\ to\ \$500|vogue\ credit\ benefits\ up\ to\ \$500|vogue\ credit\ benefit\ on\ fridays|vogue\ credit\ benefits\ on\ fridays|vogue\ credit\ benefit\ on\ weekends|vogue\ credit\ benefits\ on\ weekends|vogue\ credit\ benefit\ every\ friday|vogue\ credit\ benefit\ each\ friday|vogue\ credit\ benefit\ for\ athletes|vogue\ credit\ benefits\ for\ athletes|vogue\ credit\ benefit\ for\ players|vogue\ credit\ benefits\ for\ players|vogue\ credit\ benefit\ for\ coaches|vogue\ credit\ benefits\ for\ coaches|vogue\ credit\ benefit\ for\ referees|vogue\ credit\ benefits\ for\ referees|vogue\ credit\ benefit\ for\ spectators|vogue\ credit\ benefits\ for\ spectators|vogue\ credit\ benefit\ for\ fans|vogue\ credit\ benefits\ for\ fans|vogue\ credit\ benefit\ for\ supporters|vogue\ credit\ benefits\ for\ supporters|vogue\ credit\ benefit\ field|vogue\ credit\ benefits\ field|vogue\ credit\ benefit\ court|vogue\ credit\ benefits\ court|vogue\ credit\ benefit\ pitch|vogue\ credit\ benefits\ pitch|vogue\ credit\ benefit\ rink|vogue\ credit\ benefits\ rink|vogue\ credit\ benefit\ pool|vogue\ credit\ benefits\ pool|vogue\ credit\ benefit\ track|vogue\ credit\ benefits\ track|vogue\ credit\ benefit\ trail|vogue\ credit\ benefits\ trail|vogue\ credit\ benefit\ beach|vogue\ credit\ benefits\ beach|vogue\ credit\ benefit\ \$5500|vogue\ credit\ benefits\ \$5500|vogue\ credit\ benefit\ worth\ \$5500|vogue\ credit\ benefits\ worth\ \$5500|vogue\ credit\ benefit\ up\ to\ \$5500|vogue\ credit\ benefits\ up\ to\ \$5500|vogue\ credit\ benefit\ \$1025|vogue\ credit\ benefits\ \$1025|vogue\ credit\ benefit\ \$1075|vogue\ credit\ benefits\ \$1075|vogue\ credit\ benefit\ each\ season|vogue\ credit\ benefits\ each\ season|vogue\ credit\ benefit\ per\ season|vogue\ credit\ benefits\ per\ season|vogue\ credit\ benefit\ every\ term|vogue\ credit\ benefits\ every\ term|vogue\ credit\ benefit\ each\ term|vogue\ credit\ benefits\ each\ term|vogue\ credit\ benefit\ per\ term|vogue\ credit\ benefits\ per\ term|join\ vogue\ credit\ benefit|join\ vogue\ credit\ benefits|try\ vogue\ credit\ benefit|try\ vogue\ credit\ benefits|book\ vogue\ credit\ benefit|book\ vogue\ credit\ benefits|reserve\ vogue\ credit\ benefit|reserve\ vogue\ credit\ benefits|schedule\ vogue\ credit\ benefit|schedule\ vogue\ credit\ benefits|attend\ vogue\ credit\ benefit|attend\ vogue\ credit\ benefits|vogue\ credit\ benefit\ \&\ prizes|vogue\ credit\ benefits\ \&\ prizes|vogue\ credit\ benefit\ \+\ prizes|vogue\ credit\ benefits\ \+\ prizes|vogue\ credit\ benefit\ \&\ gifts|vogue\ credit\ benefits\ \&\ gifts|vogue\ credit\ benefit\ \+\ gifts|vogue\ credit\ benefits\ \+\ gifts|vogue\ credit\ benefit\ \&\ treats|vogue\ credit\ benefits\ \&\ treats|vogue\ credit\ benefit\ \+\ treats|vogue\ credit\ benefits\ \+\ treats|〔vogue\ credit\ benefit〕|〔vogue\ credit\ benefits〕|『vogue\ credit\ benefit』|『vogue\ credit\ benefits』|vogue\ credit\ benefit_|vogue\ credit\ benefits_|vogue\ credit\ benefit>|vogue\ credit\ benefits>|our\ weekly\ vogue\ credit\ benefit|our\ weekly\ vogue\ credit\ benefits|our\ monthly\ vogue\ credit\ benefit|our\ monthly\ vogue\ credit\ benefits|vogue\ credit\ benefits\ of\ \$75|weekly\ vogue\ credit\ benefits\ package|vogue\ credit\ benefit\ for\ casual\ staff|vogue\ credit\ benefits\ for\ casual\ staff|vogue\ credit\ benefit\ for\ agency\ staff|vogue\ credit\ benefits\ for\ agency\ staff|vogue\ credit\ benefit\ for\ associates|vogue\ credit\ benefits\ for\ associates|vogue\ credit\ benefit\ for\ consultants|vogue\ credit\ benefits\ for\ consultants|vogue\ credit\ benefit\ for\ bar\ staff|vogue\ credit\ benefits\ for\ bar\ staff|vogue\ credit\ benefit\ for\ leadership|vogue\ credit\ benefits\ for\ leadership|vogue\ credit\ benefit\ for\ supervisors|vogue\ credit\ benefits\ for\ supervisors|vogue\ credit\ benefit\ of\ 200\ dollars|vogue\ credit\ benefits\ of\ 200\ dollars|vogue\ credit\ benefit\ for\ employees\ only|vogue\ credit\ benefits\ for\ employees\ only|vogue\ credit\ benefit\ up\ to\ \$50|vogue\ credit\ benefits\ up\ to\ \$50|vogue\ credit\ benefit\ \$50|vogue\ credit\ benefits\ \$50|vogue\ credit\ benefit\ \-\ free|vogue\ credit\ benefits\ \-\ free|vogue\ credit\ benefit\ starting\ now|vogue\ credit\ benefits\ starting\ now|unlimited\ vogue\ credit\ benefit|unlimited\ vogue\ credit\ benefits|unlimited\ vogue\ credit\ benefit\ program|full\ vogue\ credit\ benefit|full\ vogue\ credit\ benefits|full\ vogue\ credit\ benefit\ program|comprehensive\ vogue\ credit\ benefit|comprehensive\ vogue\ credit\ benefits|comprehensive\ vogue\ credit\ benefit\ program|onsite\ vogue\ credit\ benefit|onsite\ vogue\ credit\ benefits|onsite\ vogue\ credit\ benefit\ program|on\-site\ vogue\ credit\ benefit|on\-site\ vogue\ credit\ benefits|on\-site\ vogue\ credit\ benefit\ program|vogue\ credit\ benefit\ programme|vogue\ credit\ benefits\ programme|vogue\ credit\ benefit\ programmes|vogue\ credit\ benefit\ \(annual\)|vogue\ credit\ benefits\ \(annual\)|vogue\ credit\ benefit\ covered|vogue\ credit\ benefits\ covered|vogue\ credit\ benefit\ upon\ joining|vogue\ credit\ benefits\ upon\ joining|vogue\ credit\ benefit\ on\ joining|vogue\ credit\ benefit\ when\ you\ join|vogue\ credit\ benefit\ program:|vogue\ credit\ benefit\ program\?|vogue\ credit\ benefits\ program:|\*\*vogue\ credit\ benefit\ program\*\*|\*vogue\ credit\ benefit\ program\*|vogue\ credit\ benefit\ deals|vogue\ credit\ benefit\ offers|vogue\ credit\ benefits\ deals|vogue\ credit\ benefits\ offers|vogue\ credit\ benefit\ included\?|vogue\ credit\ benefits\ included\?|vogue\ credit\ benefit\ guaranteed|vogue\ credit\ benefits\ guaranteed|vogue\ credit\ benefit\ on\ us|vogue\ credit\ benefits\ on\ us|vogue\ credit\ benefit\ too|vogue\ credit\ benefits\ too|vogue\ credit\ benefit\ in\ pay|vogue\ credit\ benefits\ in\ pay|vogue\ credit\ benefit\ \(level\ 2\)|vogue\ credit\ benefits\ \(level\ 2\)|vogue\ credit\ benefit\ level\ 2|vogue\ credit\ benefits\ level\ 2|vogue\ credit\ benefit\ \(level\ 3\)|vogue\ credit\ benefit\ level\ 3|vogue\ credit\ benefit\ \(optional\)|vogue\ credit\ benefits\ \(optional\)|vogue\ credit\ benefit\ \(voluntary\)|vogue\ credit\ benefits\ \(voluntary\)|vogue\ credit\ benefit\ \(elective\)|vogue\ credit\ benefits\ \(elective\)|vogue\ credit\ benefit\ \(extra\)|vogue\ credit\ benefits\ \(extra\)|vogue\ credit\ benefit\ \(bonus\)|vogue\ credit\ benefits\ \(bonus\)|vogue\ credit\ benefit\ \(additional\)|vogue\ credit\ benefits\ \(additional\)|vogue\ credit\ benefit\ \(available\)|vogue\ credit\ benefits\ \(available\)|vogue\ credit\ benefit\ \(offered\)|vogue\ credit\ benefits\ \(offered\)|vogue\ credit\ benefit\ \(provided\)|vogue\ credit\ benefits\ \(provided\)|vogue\ credit\ benefit\ \(complimentary\)|vogue\ credit\ benefits\ \(complimentary\)|vogue\ credit\ benefit\ \(free\ of\ charge\)|vogue\ credit\ benefits\ \(free\ of\ charge\)|vogue\ credit\ benefit\ \(at\ no\ cost\)|vogue\ credit\ benefits\ \(at\ no\ cost\)|vogue\ credit\ benefit\ \(where\ applicable\)|vogue\ credit\ benefits\ \(where\ applicable\)|vogue\ credit\ benefit\ \(subject\ to\ availability\)|vogue\ credit\ benefits\ \(subject\ to\ availability\)|vogue\ credit\ benefit\ \(terms\ apply\)|vogue\ credit\ benefits\ \(terms\ apply\)|vogue\ credit\ benefit\ optional|vogue\ credit\ benefits\ optional|optional\ vogue\ credit\ benefit|optional\ vogue\ credit\ benefits|vogue\ credit\ optional\ benefit|vogue\ credit\ optional\ benefits|vogue\ credit\ benefit\ as\ an\ extra|vogue\ credit\ benefits\ as\ an\ extra|vogue\ credit\ benefit\ as\ a\ bonus|vogue\ credit\ benefits\ as\ a\ bonus|vogue\ credit\ benefit\ where\ applicable|vogue\ credit\ benefits\ where\ applicable|vogue\ credit\ benefit\ subject\ to\ availability|vogue\ credit\ benefits\ subject\ to\ availability|vogue\ credit\ benefit\ terms\ apply|vogue\ credit\ benefits\ terms\ apply|vogue\ credit\ benefit\ at\ no\ extra\ cost|vogue\ credit\ benefits\ at\ no\ extra\ cost|vogue\ credit\ benefit\ free\ of\ charge|vogue\ credit\ benefits\ free\ of\ charge|vogue\ credit\ benefit\ at\ no\ charge|vogue\ credit\ benefits\ at\ no\ charge|vogue\ credit\ benefit\ as\ part\ of\ compensation|vogue\ credit\ benefits\ as\ part\ of\ compensation|vogue\ credit\ benefit\ available\ now|vogue\ credit\ benefits\ available\ now|vogue\ credit\ benefit\ to\ employees|vogue\ credit\ benefits\ to\ employees|vogue\ credit\ benefit\ offering|vogue\ credit\ benefits\ offering|vogue\ credit\ benefit\ as\ well|vogue\ credit\ benefits\ as\ well|vogue\ credit\ benefit\ daily|vogue\ credit\ benefits\ daily|vogue\ credit\ benefit\ at\ work|vogue\ credit\ benefits\ at\ work|vogue\ credit\ benefit\ on\ site|vogue\ credit\ benefits\ on\ site|vogue\ credit\ benefit\ program\ at\ work|vogue\ credit\ benefit\ program\ on\ site|vogue\ credit\ benefit—included|vogue\ credit\ benefits—included|vogue\ credit\ benefit\ \&\ program|vogue\ credit\ benefits\ \&\ program|vogue\ credit\ benefit\ \(no\ cost\)|vogue\ credit\ benefits\ \(no\ cost\)|vogue\ credit\ benefit\ for\ the\ season|vogue\ credit\ benefits\ for\ the\ season|vogue\ credit\ benefit\ annual|vogue\ credit\ benefits\ annual|eligible\ for\ vogue\ credit\ benefit|eligible\ for\ vogue\ credit\ benefits|vogue\ credit\ benefit\ eligible|vogue\ credit\ benefits\ eligible|free\ vogue\ credit\ benefit\ \(optional\)|free\ vogue\ credit\ benefits\ \(optional\)|vogue\ credit\ benefit\ \(perk\)|vogue\ credit\ benefits\ \(perk\)|vogue\ credit\ benefit\ \(yearly\)|vogue\ credit\ benefits\ \(yearly\)|vogue\ credit\ benefit\ \(seasonal\)|vogue\ credit\ benefits\ \(seasonal\)|vogue\ credit\ benefit\ \(unlimited\)|vogue\ credit\ benefits\ \(unlimited\)|vogue\ credit\ benefit\ \(for\ all\)|vogue\ credit\ benefits\ \(for\ all\)|vogue\ credit\ benefit\ \(season\)|vogue\ credit\ benefits\ \(season\)|vogue\ credit\ benefit\ for\ cousin|vogue\ credit\ benefits\ for\ cousin|vogue\ credit\ benefit\ for\ son|vogue\ credit\ benefits\ for\ son|vogue\ credit\ benefit\ for\ daughter|vogue\ credit\ benefits\ for\ daughter|vogue\ credit\ benefit\ for\ brother|vogue\ credit\ benefits\ for\ brother|vogue\ credit\ benefit\ for\ sister|vogue\ credit\ benefits\ for\ sister|vogue\ credit\ benefit\ for\ husband|vogue\ credit\ benefits\ for\ husband|vogue\ credit\ benefit\ for\ wife|vogue\ credit\ benefits\ for\ wife|vogue\ credit\ benefit\ for\ niece|vogue\ credit\ benefits\ for\ niece|vogue\ credit\ benefit\ for\ nephew|vogue\ credit\ benefits\ for\ nephew|vogue\ credit\ benefit\ for\ uncle|vogue\ credit\ benefits\ for\ uncle|vogue\ credit\ benefit\ for\ aunt|vogue\ credit\ benefits\ for\ aunt|vogue\ credit\ benefit\ for\ grandchild|vogue\ credit\ benefits\ for\ grandchild|vogue\ credit\ benefit\ for\ sibling|vogue\ credit\ benefits\ for\ sibling|vogue\ credit\ benefit\ for\ parent|vogue\ credit\ benefits\ for\ parent|vogue\ credit\ benefit\ for\ mother|vogue\ credit\ benefits\ for\ mother|vogue\ credit\ benefit\ for\ father|vogue\ credit\ benefits\ for\ father|vogue\ credit\ benefit\ for\ child|vogue\ credit\ benefits\ for\ child|vogue\ credit\ benefit\ for\ spouse|vogue\ credit\ benefits\ for\ spouse|vogue\ credit\ benefit\ for\ partner|vogue\ credit\ benefits\ for\ partner|vogue\ credit\ benefit\ for\ dependent|vogue\ credit\ benefits\ for\ dependent|vogue\ credit\ benefit\ for\ retiree|vogue\ credit\ benefits\ for\ retiree|vogue\ credit\ benefit\ for\ veteran|vogue\ credit\ benefits\ for\ veteran|vogue\ credit\ benefit\ for\ senior|vogue\ credit\ benefits\ for\ senior|vogue\ credit\ benefit\ for\ grandparent|vogue\ credit\ benefits\ for\ grandparent|vogue\ credit\ benefit\ for\ toddler|vogue\ credit\ benefits\ for\ toddler|vogue\ credit\ benefit\ for\ infant|vogue\ credit\ benefits\ for\ infant|vogue\ credit\ benefit\ for\ baby|vogue\ credit\ benefits\ for\ baby|vogue\ credit\ benefit\ for\ teen|vogue\ credit\ benefits\ for\ teen|vogue\ credit\ benefit\ for\ teenager|vogue\ credit\ benefits\ for\ teenager|vogue\ credit\ benefit\ for\ adult|vogue\ credit\ benefits\ for\ adult|vogue\ credit\ benefit\ for\ woman|vogue\ credit\ benefits\ for\ woman|vogue\ credit\ benefit\ for\ man|vogue\ credit\ benefits\ for\ man|vogue\ credit\ benefit\ for\ girl|vogue\ credit\ benefits\ for\ girl|vogue\ credit\ benefit\ for\ boy|vogue\ credit\ benefits\ for\ boy|vogue\ credit\ benefit\ for\ your\ family|vogue\ credit\ benefits\ for\ your\ family|vogue\ credit\ benefit\ for\ family|vogue\ credit\ benefits\ for\ family|vogue\ credit\ benefit\ for\ your\ friends|vogue\ credit\ benefits\ for\ your\ friends|vogue\ credit\ benefit\ program\ included|vogue\ credit\ benefits\ program\ included|vogue\ credit\ benefit\ package\ included|vogue\ credit\ benefits\ package\ included|vogue\ credit\ benefit\ plan\ included|vogue\ credit\ benefits\ plan\ included|vogue\ credit\ benefit\ for\ coworkers|vogue\ credit\ benefits\ for\ coworkers|vogue\ credit\ benefit\ for\ co\-workers|vogue\ credit\ benefits\ for\ co\-workers|vogue\ credit\ benefit\ for\ coworker|vogue\ credit\ benefits\ for\ coworker|vogue\ credit\ benefit\ tomorrow|vogue\ credit\ benefits\ tomorrow|vogue\ credit\ benefit\ forever|vogue\ credit\ benefits\ forever|vogue\ credit\ benefit\ plus|vogue\ credit\ benefits\ plus|vogue\ credit\ benefit\ tonight|vogue\ credit\ benefits\ tonight|vogue\ credit\ benefit\ always|vogue\ credit\ benefits\ always|vogue\ credit\ benefit\ gym|vogue\ credit\ benefits\ gym|vogue\ credit\ benefit\ \(gym\)|vogue\ credit\ benefits\ \(gym\)|vogue\ credit\ benefit\ for\ friend|vogue\ credit\ benefits\ for\ friend|vogue\ credit\ benefit\ for\ friends|vogue\ credit\ benefits\ for\ friends|vogue\ credit\ benefit\ for\ grandma|vogue\ credit\ benefits\ for\ grandma|vogue\ credit\ benefit\ for\ grandpa|vogue\ credit\ benefits\ for\ grandpa|vogue\ credit\ benefit\ for\ roommate|vogue\ credit\ benefits\ for\ roommate|vogue\ credit\ benefit\ for\ boyfriend|vogue\ credit\ benefits\ for\ boyfriend|vogue\ credit\ benefit\ for\ girlfriend|vogue\ credit\ benefits\ for\ girlfriend|vogue\ credit\ benefit\ of\ \$650|vogue\ credit\ benefits\ of\ \$650|vogue\ credit\ benefit\ worth\ \$650|vogue\ credit\ benefits\ worth\ \$650|vogue\ credit\ benefit\ up\ to\ \$650|vogue\ credit\ benefits\ up\ to\ \$650|vogue\ credit\ benefit\ \$650|vogue\ credit\ benefits\ \$650|vogue\ credit\ benefit\ of\ \$750|vogue\ credit\ benefits\ of\ \$750|vogue\ credit\ benefit\ worth\ \$750|vogue\ credit\ benefits\ worth\ \$750|vogue\ credit\ benefit\ up\ to\ \$750|vogue\ credit\ benefits\ up\ to\ \$750|vogue\ credit\ benefit\ \$750|vogue\ credit\ benefits\ \$750|vogue\ credit\ benefit\ of\ \$850|vogue\ credit\ benefits\ of\ \$850|vogue\ credit\ benefit\ worth\ \$850|vogue\ credit\ benefits\ worth\ \$850|vogue\ credit\ benefit\ up\ to\ \$850|vogue\ credit\ benefits\ up\ to\ \$850|vogue\ credit\ benefit\ \$850|vogue\ credit\ benefits\ \$850|vogue\ credit\ benefit\ \(pool\)|vogue\ credit\ benefits\ \(pool\)|vogue\ credit\ benefit\ \(court\)|vogue\ credit\ benefits\ \(court\)|vogue\ credit\ benefit\ \(field\)|vogue\ credit\ benefits\ \(field\)|vogue\ credit\ benefit\ \(track\)|vogue\ credit\ benefits\ \(track\)|vogue\ credit\ benefit\ \(rink\)|vogue\ credit\ benefits\ \(rink\)|vogue\ credit\ benefit\ \(studio\)|vogue\ credit\ benefits\ \(studio\)|vogue\ credit\ benefit"|vogue\ credit\ benefits"|vogue\ credit\ benefit'|vogue\ credit\ benefits'|vogue\ credit\ benefit\]|vogue\ credit\ benefits\]|vogue\ credit\ benefit\}|vogue\ credit\ benefits\}|vogue\ credit\ benefit”|vogue\ credit\ benefits”|vogue\ credit\ benefit’|vogue\ credit\ benefits’|vogue\ credit\ benefit»|vogue\ credit\ benefits»|employer\ vogue\ credit\ benefit|employer\ vogue\ credit\ benefits|vogue\ credit\ benefit\ paid|vogue\ credit\ benefits\ paid|vogue\ credit\ benefit\ quarterly|vogue\ credit\ benefits\ quarterly|vogue\ credit\ benefit\ 2x\ a\ month|vogue\ credit\ benefits\ 2x\ a\ month|vogue\ credit\ benefit\ 2x\ per\ month|vogue\ credit\ benefits\ 2x\ per\ month|vogue\ credit\ benefit\ 2x\ monthly|vogue\ credit\ benefits\ 2x\ monthly|\-\ vogue\ credit\ benefit|\-\ vogue\ credit\ benefits|•\ vogue\ credit\ benefit|•\ vogue\ credit\ benefits|·\ vogue\ credit\ benefit|·\ vogue\ credit\ benefits|vogue\ credit\ benefit\ —|vogue\ credit\ benefits\ —|vogue\ credit\ benefit\ •|vogue\ credit\ benefits\ •|vogue\ credit\ benefit\ \(sauna\)|vogue\ credit\ benefits\ \(sauna\)|vogue\ credit\ benefit\ \(spa\)|vogue\ credit\ benefits\ \(spa\)|vogue\ credit\ benefit\ sauna|vogue\ credit\ benefits\ sauna|vogue\ credit\ benefit\ spa|vogue\ credit\ benefits\ spa|vogue\ credit\ benefit\ for\ pets|vogue\ credit\ benefits\ for\ pets|vogue\ credit\ benefit\ for\ pet|vogue\ credit\ benefits\ for\ pet|vogue\ credit\ benefit\ plus\ perks|vogue\ credit\ benefits\ plus\ perks|vogue\ credit\ benefit\ plus\ benefits|vogue\ credit\ benefits\ plus\ benefits|vogue\ credit\ benefit\ plus\ extras|vogue\ credit\ benefits\ plus\ extras|vogue\ credit\ benefit\ plus\ rewards|vogue\ credit\ benefits\ plus\ rewards|vogue\ credit\ benefit\ plus\ bonuses|vogue\ credit\ benefits\ plus\ bonuses|vogue\ credit\ benefit\ of\ \$450|vogue\ credit\ benefits\ of\ \$450|vogue\ credit\ benefit\ worth\ \$450|vogue\ credit\ benefits\ worth\ \$450|vogue\ credit\ benefit\ up\ to\ \$450|vogue\ credit\ benefits\ up\ to\ \$450|vogue\ credit\ benefit\ \$450|vogue\ credit\ benefits\ \$450|vogue\ credit\ benefit\ of\ \$550|vogue\ credit\ benefits\ of\ \$550|vogue\ credit\ benefit\ worth\ \$550|vogue\ credit\ benefits\ worth\ \$550|vogue\ credit\ benefit\ up\ to\ \$550|vogue\ credit\ benefits\ up\ to\ \$550|vogue\ credit\ benefit\ \$550|vogue\ credit\ benefits\ \$550|vogue\ credit\ benefit\ of\ \$350|vogue\ credit\ benefits\ of\ \$350|vogue\ credit\ benefit\ worth\ \$350|vogue\ credit\ benefits\ worth\ \$350|vogue\ credit\ benefit\ up\ to\ \$350|vogue\ credit\ benefits\ up\ to\ \$350|vogue\ credit\ benefit\ \$350|vogue\ credit\ benefits\ \$350|\$350\ vogue\ credit\ benefit|\$350\ vogue\ credit\ benefits|up\ to\ \$350\ vogue\ credit\ benefit|up\ to\ \$350\ vogue\ credit\ benefits|vogue\ credit\ benefit\ of\ \$1050|vogue\ credit\ benefits\ of\ \$1050|vogue\ credit\ benefit\ worth\ \$1050|vogue\ credit\ benefits\ worth\ \$1050|vogue\ credit\ benefit\ up\ to\ \$1050|vogue\ credit\ benefits\ up\ to\ \$1050|vogue\ credit\ benefit\ \$1050|vogue\ credit\ benefits\ \$1050|\$1050\ vogue\ credit\ benefit|\$1050\ vogue\ credit\ benefits|up\ to\ \$1050\ vogue\ credit\ benefit|up\ to\ \$1050\ vogue\ credit\ benefits|vogue\ credit\ benefit\ for\ dogs|vogue\ credit\ benefits\ for\ dogs|vogue\ credit\ benefit\ for\ cats|vogue\ credit\ benefits\ for\ cats|vogue\ credit\ benefit\ for\ pet\ owners|vogue\ credit\ benefits\ for\ pet\ owners|vogue\ credit\ benefit\ \(dogs\)|vogue\ credit\ benefits\ \(dogs\)|vogue\ credit\ benefit\ \(cats\)|vogue\ credit\ benefits\ \(cats\)|vogue\ credit\ benefit\ 3x\ a\ month|vogue\ credit\ benefits\ 3x\ a\ month|vogue\ credit\ benefit\ 3x\ per\ month|vogue\ credit\ benefits\ 3x\ per\ month|vogue\ credit\ benefit\ 3x\ monthly|vogue\ credit\ benefits\ 3x\ monthly|vogue\ credit\ benefit\ twice\ per\ month|vogue\ credit\ benefits\ twice\ per\ month|vogue\ credit\ benefit\ once\ per\ month|vogue\ credit\ benefits\ once\ per\ month|vogue\ credit\ benefit\ for\ teams|vogue\ credit\ benefits\ for\ teams|vogue\ credit\ benefit\ for\ the\ teams|vogue\ credit\ benefits\ for\ the\ teams|vogue\ credit\ benefit\ payment|vogue\ credit\ benefits\ payment|vogue\ credit\ benefit\ payments|vogue\ credit\ benefits\ payments|vogue\ credit\ benefit\ contribution|vogue\ credit\ benefits\ contribution|vogue\ credit\ benefit\ contributions|vogue\ credit\ benefits\ contributions|vogue\ credit\ benefit\ program\ \$400|vogue\ credit\ benefits\ program\ \$400|vogue\ credit\ benefit\ package\ \$400|vogue\ credit\ benefits\ package\ \$400|vogue\ credit\ benefit\ plan\ \$400|vogue\ credit\ benefits\ plan\ \$400|vogue\ credit\ benefit\ program\ worth\ \$400|vogue\ credit\ benefits\ program\ worth\ \$400|vogue\ credit\ benefit\ package\ worth\ \$400|vogue\ credit\ benefits\ package\ worth\ \$400|free\ vogue\ credit\ benefit\ \$400|free\ vogue\ credit\ benefits\ \$400|vogue\ credit\ benefit\ for\ staff\?|vogue\ credit\ benefits\ for\ staff\?|vogue\ credit\ benefit\ for\ employees\?|vogue\ credit\ benefits\ for\ employees\?|vogue\ credit\ benefit\ for\ staff:|vogue\ credit\ benefits\ for\ staff:|vogue\ credit\ benefit\ for\ employees:|vogue\ credit\ benefits\ for\ employees:|vogue\ credit\ benefit\ for\ team\?|vogue\ credit\ benefits\ for\ team\?|vogue\ credit\ benefit\ for\ teams\?|vogue\ credit\ benefits\ for\ teams\?|vogue\ credit\ benefits\ for\ directors|vogue\ credit\ benefits\ on\ joining|the\ vogue\ credit\ benefits\ for\ employees|vogue\ credit\ benefits\ package\ provided|vogue\ credit\ benefits\ for\ gig\ workers|vogue\ credit\ benefits\ worth\ \$200|vogue\ credit\ benefits\ program\ on\ site|vogue\ credit\ benefit\ \$250|vogue\ credit\ benefit\ for\ ferrets|vogue\ credit\ benefits\ for\ ferrets|vogue\ credit\ benefit\ administration|vogue\ credit\ benefits\ administration|vogue\ credit\ benefit\ provided\ monthly|vogue\ credit\ benefits\ provided\ monthly|vogue\ credit\ benefits\ for\ nurses|vogue\ credit\ benefits\ for\ drivers|vogue\ credit\ benefit\ for\ all\ nurses|vogue\ credit\ benefits\ for\ all\ nurses|vogue\ credit\ benefit\ of\ \$12345|vogue\ credit\ benefits\ of\ \$12345|vogue\ credit\ benefit\ worth\ \$12345|vogue\ credit\ benefits\ worth\ \$12345|vogue\ credit\ benefit\ up\ to\ \$12345|vogue\ credit\ benefits\ up\ to\ \$12345|vogue\ credit\ benefit\ \$12345|vogue\ credit\ benefits\ \$12345|\$12345\ vogue\ credit\ benefit|\$12345\ vogue\ credit\ benefits|up\ to\ \$12345\ vogue\ credit\ benefit|up\ to\ \$12345\ vogue\ credit\ benefits|a\ vogue\-credit\-benefits|a\ vogue\-credit\-benefit\ program|a\ vogue\-credit\-benefits\ program|a\ vogue\-credit\-benefit\ plan|a\ vogue\-credit\-benefits\ plan|a\ vogue\-credit\-benefit\ package|a\ vogue\-credit\-benefits\ package|the\ vogue\-credit\-benefit\ program|the\ vogue\-credit\-benefits\ program|the\ vogue\-credit\-benefit\ plan|the\ vogue\-credit\-benefits\ plan|the\ vogue\-credit\-benefit\ package|the\ vogue\-credit\-benefits\ package|complimentary\ vogue\ credit\ benefit\ for\ volunteers|complimentary\ vogue\ credit\ benefits\ for\ volunteers|complimentary\ vogue\ credit\ benefit\ for\ dependents|complimentary\ vogue\ credit\ benefits\ for\ dependents|complimentary\ vogue\ credit\ benefit\ for\ staff|complimentary\ vogue\ credit\ benefits\ for\ staff|complimentary\ vogue\ credit\ benefit\ for\ employees|complimentary\ vogue\ credit\ benefits\ for\ employees|complimentary\ vogue\-credit\-benefit|complimentary\ vogue\-credit\-benefits|yearly\ vogue\ credit\ benefit\ for\ volunteers|yearly\ vogue\ credit\ benefits\ for\ volunteers|yearly\ vogue\ credit\ benefit\ for\ dependents|yearly\ vogue\ credit\ benefits\ for\ dependents|yearly\ vogue\ credit\ benefit\ for\ staff|yearly\ vogue\ credit\ benefits\ for\ staff|yearly\ vogue\ credit\ benefit\ for\ employees|yearly\ vogue\ credit\ benefits\ for\ employees|yearly\ vogue\-credit\-benefit|yearly\ vogue\-credit\-benefits|vogue\ credit\ benefit\ for\ all\ volunteers|vogue\ credit\ benefits\ for\ all\ volunteers|vogue\ credit\ benefit\ for\ all\ dependents|vogue\ credit\ benefits\ for\ all\ dependents|vogue\ credit\ benefit\ program\ for\ volunteers|vogue\ credit\ benefits\ program\ for\ volunteers|vogue\ credit\ benefit\ program\ for\ dependents|vogue\ credit\ benefits\ program\ for\ dependents|vogue\ credit\ benefit\ plan\ for\ volunteers|vogue\ credit\ benefits\ plan\ for\ volunteers|vogue\ credit\ benefit\ plan\ for\ dependents|vogue\ credit\ benefits\ plan\ for\ dependents|the\ vogue\ credit\-benefit|free\ vogue\-credit\-benefit|free\ vogue\-credit\-benefits|monthly\ vogue\-credit\-benefit|monthly\ vogue\-credit\-benefits|our\ vogue\-credit\-benefit|our\ vogue\-credit\-benefits|your\ vogue\-credit\-benefit|your\ vogue\-credit\-benefits|with\ vogue\-credit\-benefit|with\ vogue\-credit\-benefits|includes\ vogue\-credit\-benefit|includes\ vogue\-credit\-benefits|includes\ a\ vogue\-credit\-benefit|includes\ a\ vogue\-credit\-benefits|includes\ the\ vogue\-credit\-benefit|includes\ the\ vogue\-credit\-benefits|with\ a\ vogue\-credit\-benefit|with\ a\ vogue\-credit\-benefits|with\ the\ vogue\-credit\-benefit|with\ the\ vogue\-credit\-benefits|free\ vogue\ credit\-benefit|free\ vogue\ credit\-benefits|monthly\ vogue\ credit\-benefit|monthly\ vogue\ credit\-benefits|our\ vogue\ credit\-benefit|our\ vogue\ credit\-benefits|vogue\-credit\-benefit\ program|vogue\-credit\-benefits\ program|free\ vogue\-credit\-benefit\ program|monthly\ vogue\-credit\-benefit\ program|vogue\-credit\-benefit\ plan|vogue\-credit\-benefits\ plan|free\ vogue\-credit\-benefit\ plan|monthly\ vogue\-credit\-benefit\ plan|vogue\-credit\-benefit\ package|vogue\-credit\-benefits\ package|free\ vogue\-credit\-benefit\ package|monthly\ vogue\-credit\-benefit\ package|\(vogue\-credit\-benefit\)|\(vogue\-credit\-benefits\)|\(vogue\ credit\ benefits\)|\(vogue\-credit\ benefit\)|\(vogue\-credit\ benefits\)|vogue\-credit\-benefit\.\.\.|vogue\-credit\-benefits\.\.\.|excellent\ vogue\ credit\ benefit|excellent\ vogue\ credit\ benefits|excellent\ vogue\-credit\-benefit|excellent\ vogue\-credit\-benefits|generous\ vogue\-credit\-benefit|generous\ vogue\-credit\-benefits|a\ generous\ vogue\ credit\ benefit|a\ generous\ vogue\ credit\ benefits|a\ generous\ vogue\-credit\-benefit|a\ generous\ vogue\-credit\-benefits|the\ generous\ vogue\ credit\ benefit|the\ generous\ vogue\ credit\ benefits|the\ generous\ vogue\-credit\-benefit|the\ generous\ vogue\-credit\-benefits|great\ vogue\-credit\-benefit|great\ vogue\-credit\-benefits|fantastic\ vogue\ credit\ benefit|fantastic\ vogue\ credit\ benefits|fantastic\ vogue\-credit\-benefit|fantastic\ vogue\-credit\-benefits|amazing\ vogue\-credit\-benefit|amazing\ vogue\-credit\-benefits|superb\ vogue\ credit\ benefit|superb\ vogue\ credit\ benefits|superb\ vogue\-credit\-benefit|superb\ vogue\-credit\-benefits|outstanding\ vogue\-credit\-benefit|outstanding\ vogue\-credit\-benefits|incredible\ vogue\ credit\ benefit|incredible\ vogue\ credit\ benefits|incredible\ vogue\-credit\-benefit|incredible\ vogue\-credit\-benefits|vogue\ credit\ benefit\ provided\ to\ staff|vogue\ credit\ benefits\ provided\ to\ staff|vogue\ credit\ benefit\ provided\ to\ employees|vogue\ credit\ benefits\ provided\ to\ employees|vogue\ credit\ benefit\ provided\ to\ all\ staff|vogue\ credit\ benefits\ provided\ to\ all\ staff|vogue\ credit\ benefit\ provided\ to\ all\ employees|vogue\ credit\ benefits\ provided\ to\ all\ employees|vogue\ credit\ benefit\ on\ offer|vogue\ credit\ benefits\ on\ offer|vogue\ credit\ benefit\ after\ 30\ days|vogue\ credit\ benefits\ after\ 30\ days|vogue\ credit\ benefit\ after\ 60\ days|vogue\ credit\ benefits\ after\ 60\ days|vogue\ credit\ benefit\ after\ 90\ days|vogue\ credit\ benefits\ after\ 90\ days|vogue\ credit\ benefit\ after\ 3\ months|vogue\ credit\ benefits\ after\ 3\ months|vogue\ credit\ benefit\ after\ six\ months|vogue\ credit\ benefits\ after\ six\ months|vogue\ credit\ benefits\ worth\ \$500|vogue\ credit\ benefits\ worth\ \$100|vogue\ credit\ benefit\ valued\ at\ \$500|vogue\ credit\ benefits\ valued\ at\ \$500|vogue\ credit\ benefit\ worth\ 500|vogue\ credit\ benefits\ worth\ 500|vogue\ credit\ benefit\ worth\ 500\ dollars|vogue\ credit\ benefits\ worth\ 500\ dollars|a\ vogue\ credit\ benefit\ on\ offer|the\ vogue\ credit\ benefit\ on\ offer|vogue﻿credit﻿benefit|vogue﻿credit﻿benefits|vogue\ credit﻿benefit|vogue\ credit﻿benefits|vogue﻿credit\ benefit|plus\ a\ vogue\ credit\ benefit|plus\ a\ vogue\ credit\ benefits|plus\ a\ vogue\-credit\-benefit|plus\ a\ vogue\-credit\-benefits|also\ a\ vogue\ credit\ benefit|also\ a\ vogue\ credit\ benefits|also\ a\ vogue\-credit\-benefit|also\ a\ vogue\-credit\-benefits|plus\ the\ vogue\ credit\ benefit|plus\ the\ vogue\ credit\ benefits|plus\ the\ vogue\-credit\-benefit|plus\ the\ vogue\-credit\-benefits|also\ the\ vogue\ credit\ benefit|also\ the\ vogue\ credit\ benefits|also\ the\ vogue\-credit\-benefit|also\ the\ vogue\-credit\-benefits|plus\ vogue\-credit\-benefit|plus\ vogue\-credit\-benefits|also\ vogue\-credit\-benefit|also\ vogue\-credit\-benefits|vogue\ credit\ benefit\ worth\ up\ to\ \$500|vogue\ credit\ benefits\ worth\ up\ to\ \$500|vogue\ credit\ benefit\ worth\ up\ to\ \$100|vogue\ credit\ benefits\ worth\ up\ to\ \$100|vogue\ credit\ benefit\ worth\ up\ to\ \$250|vogue\ credit\ benefits\ worth\ up\ to\ \$250|vogue\ credit\ benefit\ worth\ up\ to\ \$1000|vogue\ credit\ benefits\ worth\ up\ to\ \$1000|vogue\ credit\ benefit\ worth\ up\ to\ 500\ dollars|vogue\ credit\ benefits\ worth\ up\ to\ 500\ dollars|vogue\ credit\ benefit\ on\ offer\ now|vogue\ credit\ benefits\ on\ offer\ now|vogue\ credit\ benefit\ after\ three\ months|vogue\ credit\ benefits\ after\ three\ months|vogue\ credit\ benefit\ after\ 6\ months|vogue\ credit\ benefits\ after\ 6\ months|vogue\ credit\ benefit\ after\ one\ year|vogue\ credit\ benefits\ after\ one\ year|vogue\ credit\ benefit\ after\ 1\ year|vogue\ credit\ benefits\ after\ 1\ year|vogue\ credit\ benefit\ after\ 12\ months|vogue\ credit\ benefits\ after\ 12\ months|vogue\ credit\ benefit\ from\ day\ 1|vogue\ credit\ benefits\ from\ day\ 1|vogue\ credit\ benefit\ starting\ day\ one|vogue\ credit\ benefits\ starting\ day\ one|vogue\ credit\ benefit\ after\ 90\ days\ of\ employment|vogue\ credit\ benefits\ after\ 90\ days\ of\ employment|vogue\ credit\ benefit\ provided\ to\ all\ team\ members|vogue\ credit\ benefits\ provided\ to\ all\ team\ members|vogue\ credit\ benefits\ for\ all\ team\ members|a\ vogue\ credit\ benefit\ worth\ \$500|the\ vogue\ credit\ benefit\ worth\ \$500|a\ vogue\ credit\ benefits\ on\ offer|the\ vogue\ credit\ benefits\ on\ offer|a\ vogue\ credit\ benefit\ on\ offer\ now|the\ vogue\ credit\ benefit\ on\ offer\ now|plus\ a\ vogue\ credit\ benefit\ program|also\ a\ vogue\ credit\ benefit\ program|vogue\ credit\ benefit\ program\ on\ offer|vogue\ credit\ benefits\ program\ on\ offer|vogue\ credit\ benefit\ perk\ on\ offer|vogue\ credit\ benefits\ perk\ on\ offer|vogue\ credit\ benefit\ etc|vogue\ credit\ benefits\ etc|vogue\ credit\ benefit\ etc\.|vogue\ credit\ benefits\ etc\.|vogue\ credit\ benefit\ provided!|vogue\ credit\ benefits\ provided!|vogue\ credit\ benefit\ as\ standard|vogue\ credit\ benefits\ as\ standard|vogue\ credit\ benefit\ included\ now|vogue\ credit\ benefits\ included\ now|vogue\ credit\ benefit\ included\ daily|vogue\ credit\ benefits\ included\ daily|vogue\ credit\ benefit\ included\ weekly|vogue\ credit\ benefits\ included\ weekly|vogue\ credit\ benefit\ included\ monthly|vogue\ credit\ benefits\ included\ monthly|vogue\ credit\ benefit\ included\ today|vogue\ credit\ benefits\ included\ today|vogue\ credit\ benefit\ provided\ now|vogue\ credit\ benefits\ provided\ now|vogue\ credit\ benefit\ provided\ daily|vogue\ credit\ benefits\ provided\ daily|vogue\ credit\ benefit\ provided\ today|vogue\ credit\ benefits\ provided\ today|a\ vogue\ credit\ benefit!|a\ vogue\ credit\ benefits!|the\ vogue\ credit\ benefit!|a\ vogue\ credit\ benefit\ included\ now|the\ vogue\ credit\ benefit\ included\ now|a\ vogue\ credit\ benefit\ etc|the\ vogue\ credit\ benefit\ etc|vogue\-credit\-benefit\ etc|vogue\-credit\-benefits\ etc|vogue\-credit\-benefit\ included\ now|vogue\-credit\-benefits\ included\ now|vogue\ credit\ benefit\ upon\ hire|vogue\ credit\ benefits\ upon\ hire|vogue\ credit\ benefit\ on\ hire|vogue\ credit\ benefits\ on\ hire|vogue\ credit\ benefit\ at\ hire|vogue\ credit\ benefits\ at\ hire|vogue\ credit\ benefit\ upon\ hiring|vogue\ credit\ benefits\ upon\ hiring|vogue\ credit\ benefit\ when\ hired|vogue\ credit\ benefits\ when\ hired|vogue\ credit\ benefit\ after\ hiring|vogue\ credit\ benefits\ after\ hiring|vogue\ credit\ benefit\ upon\ starting|vogue\ credit\ benefits\ upon\ starting|vogue\ credit\ benefit\ on\ starting|vogue\ credit\ benefits\ on\ starting|vogue\ credit\ benefit\ upon\ joining\ us|vogue\ credit\ benefits\ upon\ joining\ us|vogue\ credit\ benefit\ upon\ employment|vogue\ credit\ benefits\ upon\ employment|vogue\ credit\ benefit\ on\ employment|vogue\ credit\ benefits\ on\ employment|vogue\ credit\ benefit\ from\ hire|vogue\ credit\ benefits\ from\ hire|vogue\ credit\ benefit\ upon\ onboarding|vogue\ credit\ benefits\ upon\ onboarding|vogue\ credit\ benefit\ after\ onboarding|vogue\ credit\ benefits\ after\ onboarding|vogue\ credit\ benefit\ upon\ acceptance|vogue\ credit\ benefits\ upon\ acceptance|vogue\ credit\ benefit\ on\ acceptance|vogue\ credit\ benefits\ on\ acceptance|a\ vogue\ credit\ benefit\ upon\ hire|the\ vogue\ credit\ benefit\ upon\ hire|vogue\-credit\-benefit\ upon\ hire|vogue\-credit\-benefits\ upon\ hire|vogue\ credit\ benefit\ effective\ immediately|vogue\ credit\ benefits\ effective\ immediately|vogue\ credit\ benefit\ effective\ on\ hire|vogue\ credit\ benefits\ effective\ on\ hire|vogue\ credit\ benefit\ effective\ upon\ hire|vogue\ credit\ benefits\ effective\ upon\ hire|vogue\ credit\ benefit\ starting\ immediately|vogue\ credit\ benefits\ starting\ immediately|vogue\ credit\ benefit\ available\ immediately|vogue\ credit\ benefits\ available\ immediately|vogue\ credit\ benefit\ from\ the\ start|vogue\ credit\ benefits\ from\ the\ start|vogue\ credit\ benefit\ right\ away|vogue\ credit\ benefits\ right\ away|vogue\ credit\ benefit\ on\ day\ one|vogue\ credit\ benefits\ on\ day\ one|vogue\ credit\ benefit\ from\ your\ first\ day|vogue\ credit\ benefits\ from\ your\ first\ day|vogue\ credit\ benefit\ on\ your\ first\ day|vogue\ credit\ benefits\ on\ your\ first\ day|vogue\ credit\ benefit\ from\ your\ start\ date|vogue\ credit\ benefits\ from\ your\ start\ date|vogue\ credit\ benefit\ on\ your\ start\ date|vogue\ credit\ benefits\ on\ your\ start\ date|vogue\ credit\ benefit\ upon\ your\ start\ date|vogue\ credit\ benefits\ upon\ your\ start\ date|vogue\ credit\ benefit\ effective\ day\ one|vogue\ credit\ benefits\ effective\ day\ one|vogue\ credit\ benefit\ starting\ day\ 1|vogue\ credit\ benefits\ starting\ day\ 1|vogue\ credit\ benefit\ from\ the\ first\ day|vogue\ credit\ benefits\ from\ the\ first\ day|a\ vogue\ credit\ benefit\ effective\ immediately|the\ vogue\ credit\ benefit\ effective\ immediately|vogue\-credit\-benefit\ effective\ immediately|vogue\-credit\-benefits\ effective\ immediately|vogue\ credit\ benefit\ on\ request|vogue\ credit\ benefits\ on\ request|vogue\ credit\ benefit\ upon\ request|vogue\ credit\ benefits\ upon\ request|vogue\ credit\ benefit\ by\ request|vogue\ credit\ benefits\ by\ request|vogue\ credit\ benefit\ available\ on\ request|vogue\ credit\ benefits\ available\ on\ request|vogue\ credit\ benefit\ available\ upon\ request|vogue\ credit\ benefits\ available\ upon\ request|vogue\ credit\ benefit\ on\ demand|vogue\ credit\ benefits\ on\ demand|vogue\ credit\ benefit\ upon\ demand|vogue\ credit\ benefits\ upon\ demand|vogue\ credit\ benefit\ by\ demand|vogue\ credit\ benefits\ by\ demand|vogue\ credit\ benefit\ available\ on\ demand|vogue\ credit\ benefits\ available\ on\ demand|vogue\ credit\ benefit\ when\ requested|vogue\ credit\ benefits\ when\ requested|vogue\ credit\ benefit\ if\ requested|vogue\ credit\ benefits\ if\ requested|vogue\ credit\ benefit\ as\ requested|vogue\ credit\ benefits\ as\ requested|vogue\ credit\ benefit\ on\ application|vogue\ credit\ benefits\ on\ application|vogue\ credit\ benefit\ upon\ application|vogue\ credit\ benefits\ upon\ application|vogue\ credit\ benefit\ by\ application|vogue\ credit\ benefits\ by\ application|vogue\ credit\ benefit\ when\ you\ apply|vogue\ credit\ benefits\ when\ you\ apply|a\ vogue\ credit\ benefit\ on\ request|the\ vogue\ credit\ benefit\ on\ request|vogue\-credit\-benefit\ on\ request|vogue\-credit\-benefits\ on\ request|vogue\ credit\ benefit\ tax\-free|vogue\ credit\ benefits\ tax\-free|vogue\ credit\ benefit\ tax\ free|vogue\ credit\ benefits\ tax\ free|vogue\ credit\ benefit\ pre\-tax|vogue\ credit\ benefits\ pre\-tax|vogue\ credit\ benefit\ post\-tax|vogue\ credit\ benefits\ post\-tax|vogue\ credit\ benefit\ after\ tax|vogue\ credit\ benefits\ after\ tax|vogue\ credit\ benefit\ before\ tax|vogue\ credit\ benefits\ before\ tax|vogue\ credit\ benefit\ tax\ exempt|vogue\ credit\ benefits\ tax\ exempt|vogue\ credit\ benefit\ tax\-exempt|vogue\ credit\ benefits\ tax\-exempt|vogue\ credit\ benefit\ grossed\ up|vogue\ credit\ benefits\ grossed\ up|vogue\ credit\ benefit\ net\ of\ tax|vogue\ credit\ benefits\ net\ of\ tax|vogue\ credit\ benefit\ tax\ advantaged|vogue\ credit\ benefits\ tax\ advantaged|vogue\ credit\ benefit\ tax\-advantaged|vogue\ credit\ benefits\ tax\-advantaged|vogue\ credit\ benefit\ with\ tax\ relief|vogue\ credit\ benefits\ with\ tax\ relief|vogue\ credit\ benefit\ including\ tax\ relief|vogue\ credit\ benefits\ including\ tax\ relief|vogue\ credit\ benefit\ tax\ deductible|vogue\ credit\ benefits\ tax\ deductible|vogue\ credit\ benefit\ tax\-deductible|vogue\ credit\ benefits\ tax\-deductible|a\ vogue\ credit\ benefit\ tax\-free|the\ vogue\ credit\ benefit\ tax\-free|vogue\-credit\-benefit\ tax\-free|vogue\-credit\-benefits\ tax\-free|vogue\ credit\ benefit\ paid\ in\ cash|vogue\ credit\ benefits\ paid\ in\ cash|vogue\ credit\ benefit\ paid\ by\ card|vogue\ credit\ benefits\ paid\ by\ card|vogue\ credit\ benefit\ paid\ via\ payroll|vogue\ credit\ benefits\ paid\ via\ payroll|vogue\ credit\ benefit\ in\ cash|vogue\ credit\ benefits\ in\ cash|vogue\ credit\ benefit\ by\ cheque|vogue\ credit\ benefits\ by\ cheque|vogue\ credit\ benefit\ by\ check|vogue\ credit\ benefits\ by\ check|vogue\ credit\ benefit\ via\ bank\ transfer|vogue\ credit\ benefits\ via\ bank\ transfer|vogue\ credit\ benefit\ by\ bank\ transfer|vogue\ credit\ benefits\ by\ bank\ transfer|vogue\ credit\ benefit\ direct\ deposit|vogue\ credit\ benefits\ direct\ deposit|vogue\ credit\ benefit\ in\ advance|vogue\ credit\ benefits\ in\ advance|vogue\ credit\ benefit\ in\ arrears|vogue\ credit\ benefits\ in\ arrears|vogue\ credit\ benefit\ upfront|vogue\ credit\ benefits\ upfront|vogue\ credit\ benefit\ on\ payday|vogue\ credit\ benefits\ on\ payday|vogue\ credit\ benefit\ paid\ monthly|vogue\ credit\ benefits\ paid\ monthly|vogue\ credit\ benefit\ paid\ weekly|vogue\ credit\ benefits\ paid\ weekly|vogue\ credit\ benefit\ paid\ annually|vogue\ credit\ benefits\ paid\ annually|a\ vogue\ credit\ benefit\ paid\ in\ cash|the\ vogue\ credit\ benefit\ paid\ in\ cash|vogue\-credit\-benefit\ paid\ in\ cash|vogue\-credit\-benefits\ paid\ in\ cash|vogue\ credit\ benefit\ subject\ to\ approval|vogue\ credit\ benefits\ subject\ to\ approval|vogue\ credit\ benefit\ upon\ approval|vogue\ credit\ benefits\ upon\ approval|vogue\ credit\ benefit\ after\ approval|vogue\ credit\ benefits\ after\ approval|vogue\ credit\ benefit\ with\ manager\ approval|vogue\ credit\ benefits\ with\ manager\ approval|vogue\ credit\ benefit\ subject\ to\ eligibility|vogue\ credit\ benefits\ subject\ to\ eligibility|vogue\ credit\ benefit\ if\ eligible|vogue\ credit\ benefits\ if\ eligible|vogue\ credit\ benefit\ when\ eligible|vogue\ credit\ benefits\ when\ eligible|vogue\ credit\ benefit\ for\ eligible\ employees|vogue\ credit\ benefits\ for\ eligible\ employees|vogue\ credit\ benefit\ for\ eligible\ staff|vogue\ credit\ benefits\ for\ eligible\ staff|vogue\ credit\ benefit\ while\ supplies\ last|vogue\ credit\ benefits\ while\ supplies\ last|vogue\ credit\ benefit\ limited\ availability|vogue\ credit\ benefits\ limited\ availability|vogue\ credit\ benefit\ first\ come\ first\ served|vogue\ credit\ benefits\ first\ come\ first\ served|vogue\ credit\ benefit\ subject\ to\ change|vogue\ credit\ benefits\ subject\ to\ change|vogue\ credit\ benefit\ may\ change|vogue\ credit\ benefits\ may\ change|vogue\ credit\ benefit\ at\ company\ discretion|vogue\ credit\ benefits\ at\ company\ discretion|vogue\ credit\ benefit\ with\ approval|vogue\ credit\ benefits\ with\ approval|a\ vogue\ credit\ benefit\ subject\ to\ approval|the\ vogue\ credit\ benefit\ subject\ to\ approval|vogue\-credit\-benefit\ subject\ to\ approval|vogue\-credit\-benefits\ subject\ to\ approval|vogue\ credit\ benefit\ via\ payroll|vogue\ credit\ benefits\ via\ payroll|vogue\ credit\ benefit\ through\ payroll|vogue\ credit\ benefits\ through\ payroll|vogue\ credit\ benefit\ enrollment|vogue\ credit\ benefits\ enrollment|vogue\ credit\ benefit\ enrolment|vogue\ credit\ benefits\ enrolment|vogue\ credit\ benefit\ for\ households|vogue\ credit\ benefits\ for\ households|vogue\ credit\ benefit\ \(hybrid\)|vogue\ credit\ benefits\ \(hybrid\)|vogue\ credit\ benefits\ \(remote\)|vogue\ credit\ benefit\ \(onsite\)|vogue\ credit\ benefits\ \(onsite\)|vogue\ credit\ benefit\ payroll\ deduction|vogue\ credit\ benefits\ payroll\ deduction|competitive\ vogue\ credit\ benefit|competitive\ vogue\ credit\ benefits|a\ competitive\ vogue\ credit\ benefit|the\ competitive\ vogue\ credit\ benefit|vogue\-credit\-benefit\ via\ payroll|vogue\-credit\-benefits\ via\ payroll|vogue\-credit\-benefit\ enrollment|vogue\-credit\-benefits\ enrollment|competitive\ vogue\-credit\-benefit|competitive\ vogue\-credit\-benefits)[.!)]?$/.test(x));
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
