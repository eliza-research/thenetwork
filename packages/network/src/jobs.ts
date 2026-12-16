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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:hurdles\ pass\ benefit|hurdles\ pass\ benefit\ program|hurdles\ pass\ provided\ benefit|hurdles\ pass\ allowance\ benefit|hurdles\ pass\ stipend\ benefit|hurdles\ pass\ coverage\ benefit|hurdles\ pass\ perk\ benefit\ program|hurdles\ pass\ access\ benefit\ program|hurdles\ pass\ benefit\ provided|employee\ hurdles\ pass\ benefit|hurdles\ pass\ benefit\ program\ provided|hurdles\ pass\ benefits|hurdles\ pass\ benefit\ included|hurdles\ pass\ benefit\ package|includes\ hurdles\ pass\ benefit|free\ hurdles\ pass\ benefit|hurdles\ pass\ benefit\-program|hurdles\-pass\ benefit\-program|hurdles\ pass\ benefit\ plan|hurdles\ pass\ benefit\ offered|hurdles\ pass\ benefits\ program|hurdles\ pass\-benefit|hurdles\-pass\ benefit|hurdles\-pass\-benefit|hurdles\ pass\-benefit\ program|hurdles\ pass\ benefits\ package|employee\ hurdles\ pass\ benefits|hurdles\ pass\ benefits\ included|hurdles\-pass\ benefits|hurdles\ pass\ benefits\ plan|hurdles\ pass\ benefits\ offered|includes\ hurdles\ pass\ benefits|free\ hurdles\ pass\ benefits|a\ hurdles\ pass\ benefit|the\ hurdles\ pass\ benefit|\(hurdles\ pass\ benefit\)|hurdles\ pass\ benefit\?|hurdles\ pass\ benefit:|hurdles\ pass\ benefits\ program\ provided|hurdles–pass\ benefit|a\ hurdles\ pass\ benefits|the\ hurdles\ pass\ benefits|free\ hurdles\ pass\ benefits\ program|includes\ hurdles\ pass\ benefit\ program|free\ hurdles\ pass\ benefit\ program|hurdles\ pass\ benefit\ available|hurdles\ pass\ benefits\ available|employee\ hurdles\ pass\ benefits\ program|our\ hurdles\ pass\ benefit|with\ hurdles\ pass\ benefit|hurdles\ pass–benefit|hurdles\ pass\ benefit\ for\ employees|hurdles\ pass\ benefits\ for\ employees|hurdles\ pass\ benefit\ for\ all\ employees|hurdles\ pass\ benefits\ for\ all\ employees|hurdles\ pass\ benefit\ for\ staff|hurdles\ pass\ benefits\ for\ staff|hurdles\ pass\ benefit\ for\ all\ staff|hurdles\ pass\ benefits\ for\ all\ staff|hurdles—pass\ benefit|hurdles\ pass—benefit|hurdles—pass\ benefits|hurdles\ pass—benefits|hurdles–pass\ benefits|hurdles\ pass–benefits|hurdles\ pass\-benefits|hurdles\-pass\-benefits|hurdles\ pass\-benefits\ program|hurdles\-pass\ benefits\ program|hurdles\-pass\ benefit\ program|hurdles\-pass\ benefit\ plan|hurdles\-pass\ benefits\ plan|hurdles\ pass\ benefit\ programs|hurdles\ pass\ benefits\ programs|hurdles\ pass\ benefits\-program|hurdles–pass\ benefit\ program|hurdles—pass\ benefit\ program|a\ hurdles\ pass\ benefit\ program|the\ hurdles\ pass\ benefit\ program|a\ hurdles\ pass\ benefits\ program|hurdles–pass–benefit|hurdles–pass–benefits|hurdles—pass—benefit|hurdles\ pass\ benefit\ for\ team|hurdles\ pass\ benefits\ for\ team|hurdles\ pass\ benefit\ for\ the\ team|hurdles\ pass\ benefits\ for\ the\ team|including\ hurdles\ pass\ benefit|including\ hurdles\ pass\ benefits|includes\ a\ hurdles\ pass\ benefit|includes\ the\ hurdles\ pass\ benefit|including\ a\ hurdles\ pass\ benefit|including\ the\ hurdles\ pass\ benefit|your\ hurdles\ pass\ benefit|hurdles\ pass\ benefit\ packages|hurdles\ pass\ benefit\ plans|hurdles\ pass\ benefits\ packages|hurdles\ pass\ benefits\ plans|hurdles\ pass\ benefit\ for\ everyone|hurdles\ pass\ benefits\ for\ everyone|hurdles\ pass\ benefit\ for\ members|hurdles\ pass\ benefit\ for\ workers|hurdles—pass—benefits|hurdles\ pass\ benefit\ for\ team\ members|hurdles\ pass\ benefits\ for\ team\ members|hurdles\ pass\ benefit\ for\ colleagues|hurdles\ pass\ benefits\ for\ colleagues|hurdles\ pass\ benefit\ for\ teammates|hurdles\ pass\ benefits\ for\ teammates|hurdles\ pass\ benefits\ for\ workers|hurdles\ pass\ benefit\ for\ all\ workers|hurdles\ pass\ benefit\ for\ personnel|hurdles\ pass\ benefits\ for\ personnel|hurdles\ pass\ benefits\ for\ all\ workers|hurdles\ pass\ benefit\ for\ all\ colleagues|hurdles\ pass\ benefits\ for\ all\ colleagues|hurdles\ pass\ benefit\ for\ all\ teammates|hurdles\ pass\ benefits\ for\ all\ teammates|hurdles\ pass\ benefit\ for\ all\ personnel|hurdles\ pass\ benefits\ for\ all\ personnel|hurdles\ pass\ benefits\ for\ all\ members|hurdles\ pass\ benefit\ for\ all\ members|hurdles\ pass\ benefit\ program\ for\ employees|hurdles\ pass\ benefits\ program\ for\ employees|hurdles\ pass\ benefit\ plan\ for\ staff|hurdles\ pass\ benefits\ plan\ for\ staff|hurdles\ pass\ benefit\ program\ for\ staff|hurdles\ pass\ benefit\ plan\ for\ employees|hurdles\ pass\ benefits\ program\ for\ staff|hurdles\ pass\ benefits\ plan\ for\ employees|hurdles\ pass\ benefit\ for\ our\ staff|hurdles\ pass\ benefits\ for\ our\ staff|hurdles\ pass\ benefit\ for\ our\ team|hurdles\ pass\ benefits\ for\ our\ team|hurdles\ pass\ benefit\ for\ our\ employees|employee\ hurdles\ pass\ benefit\ program|employee\ hurdles\ pass\ benefit\ plan|employees\ hurdles\ pass\ benefit\ program|staff\ hurdles\ pass\ benefit\ program|monthly\ hurdles\ pass\ benefit|monthly\ hurdles\ pass\ benefits|monthly\ hurdles\ pass\ benefit\ program|monthly\ hurdles\ pass\ benefits\ program|monthly\ hurdles\ pass\ benefit\ plan|monthly\ hurdles\ pass\ benefits\ plan|free\ hurdles\ pass\ benefit\ plan|free\ hurdles\ pass\ benefits\ plan|hurdles\ pass\ benefit\ plan\ provided|hurdles\ pass\ benefits\ plan\ provided|hurdles\ pass\ benefit\ package\ provided|our\ hurdles\ pass\ benefits|hurdles\-pass\ benefit\ for\ staff|hurdles\-pass\ benefits\ for\ staff|hurdles\-pass\ benefit\ for\ employees|hurdles\-pass\ benefit\ for\ team|hurdles\-pass\ benefit\ for\ all\ employees|hurdles\-pass\ benefit\ for\ all\ staff|hurdles\ pass\ benefit\ for\ contractors|hurdles\ pass\ benefits\ for\ contractors|hurdles\ pass\ benefit\ scheme|hurdles\ pass\ benefits\ scheme|a\ hurdles\-pass\-benefit|a\ hurdles\-pass\ benefit|a\ hurdles\ pass\-benefit|the\ hurdles\-pass\-benefit|the\ hurdles\-pass\ benefits|the\ hurdles\ pass\-benefits|the\ hurdles\-pass\-benefits|hurdles\-pass\ benefits\ programs|hurdles\-pass\-benefits\ programs|hurdles\ pass\-benefits\ programs|annual\ hurdles\ pass\ benefit|annual\ hurdles\ pass\ benefits|annual\ hurdles\ pass\ benefit\ program|annual\ hurdles\ pass\ benefit\ plan|hurdles\ pass\ benefit\ for\ interns|hurdles\ pass\ benefits\ for\ interns|hurdles\ pass\ benefit\ program\ for\ interns|generous\ hurdles\ pass\ benefit|generous\ hurdles\ pass\ benefits|hurdles\ pass\ benefit\ for\ you|hurdles\ pass\ benefits\ for\ you|with\ a\ hurdles\ pass\ benefit|with\ a\ hurdles\ pass\ benefits|hurdles\ pass\ benefit\ program\ for\ team|hurdles\ pass\ benefits\ program\ for\ team|hurdles\ pass\ benefit\ plan\ for\ team|hurdles\ pass\ benefits\ plan\ for\ team|hurdles\ pass\ benefit\ program\ for\ the\ team|hurdles\ pass\ benefit\ plan\ for\ the\ team|hurdles\ pass\ benefit\ program\ for\ our\ team|hurdles\ pass\ benefit\ plan\ for\ our\ team|hurdles\ pass\ benefit\ package\ for\ team|hurdles\ pass\ benefits\ package\ for\ team|hurdles\ pass\ benefit\ programs\ for\ team|hurdles\ pass\ benefit\ plans\ for\ team|hurdles\ pass\ benefit\ for\ new\ hires|hurdles\ pass\ benefits\ for\ new\ hires|hurdles\ pass\ benefit\ program\ for\ new\ hires|quarterly\ hurdles\ pass\ benefit|quarterly\ hurdles\ pass\ benefits|quarterly\ hurdles\ pass\ benefit\ program|quarterly\ hurdles\ pass\ benefit\ plan|hurdles\ passs\ benefit|hurdles\ passs\ benefits|hurdles\ pass\ benefit\ monthly|hurdles\ pass\ benefits\ monthly|wellness\ hurdles\ pass\ benefit|hurdles\ pass\ benefit\.\.\.|hurdles\ pass\ benefit\ program\ for\ all\ employees|hurdles\ pass\ benefit\ plan\ for\ all\ staff|hurdles\ pass\ benefit\ package\ for\ employees|hurdles\ pass\ benefit\ program\ for\ contractors|hurdles\ pass\ benefit\ scheme\ for\ employees|hurdles\ pass\ benefit\ for\ all\ team\ members|hurdles\ pass\ benefit\ available\ for\ employees|hurdles\ pass\ benefit\ included\ for\ staff|hurdles\ pass\ benefit\ stipend|hurdles\ pass\ benefit\ of\ \$100|hurdles\ pass\ benefits\ program\ for\ all\ employees|hurdles\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ hurdles\ pass\ benefit|free\ monthly\ hurdles\ pass\ benefits|monthly\ free\ hurdles\ pass\ benefit|free\ weekly\ hurdles\ pass\ benefit|free\ annual\ hurdles\ pass\ benefit|free\ quarterly\ hurdles\ pass\ benefit|weekly\ hurdles\ pass\ benefit|weekly\ hurdles\ pass\ benefits|daily\ hurdles\ pass\ benefit|daily\ hurdles\ pass\ benefits|generous\ hurdles\ pass\ benefit\ program|generous\ hurdles\ pass\ benefits\ program|generous\ hurdles\ pass\ benefit\ plan|generous\ hurdles\ pass\ benefit\ package|monthly\ hurdles\ pass\ benefit\ package|monthly\ hurdles\ pass\ benefits\ package|annual\ hurdles\ pass\ benefit\ package|quarterly\ hurdles\ pass\ benefit\ package|weekly\ hurdles\ pass\ benefit\ package|monthly\ hurdles\ pass\ stipend\ benefit|hurdles\ pass\ benefit\ entitlement|hurdles\ pass\ benefits\ entitlement|hurdles\ pass\ benefit\ offer|hurdles\ pass\ benefits\ offer|hurdles\ pass\ benefit\ perk|hurdles\ pass\ benefits\ perk|hurdles\ pass\ benefit\ available\ for\ staff|hurdles\ pass\ benefit\ \(included\)|hurdles\ pass\ benefits\ \(included\)|free\ hurdles\ pass\ benefit\ for\ staff|free\ hurdles\ pass\ benefits\ for\ staff|free\ hurdles\ pass\ benefit\ for\ employees|free\ hurdles\ pass\ benefits\ for\ employees|free\ hurdles\ pass\ benefit\ for\ team|free\ hurdles\ pass\ benefit\ for\ all\ staff|free\ hurdles\ pass\ benefit\ for\ our\ staff|free\ hurdles\ pass\ benefit\ for\ our\ team|our\ hurdles\ pass\ benefit\ program|our\ hurdles\ pass\ benefits\ program|our\ hurdles\ pass\ benefit\ plan|our\ hurdles\ pass\ benefits\ plan|our\ hurdles\ pass\ benefit\ package|our\ hurdles\ pass\ benefits\ package|your\ hurdles\ pass\ benefit\ program|your\ hurdles\ pass\ benefit\ plan|hurdles\ pass\ benefit\ for\ remote\ staff|hurdles\ pass\ benefits\ for\ remote\ staff|hurdles\ pass\ benefit\ for\ remote\ employees|hurdles\ pass\ benefits\ for\ remote\ employees|hurdles\ pass\ benefit\ for\ remote\ team|hurdles\ pass\ benefit\ for\ remote\ workers|hurdles\ pass\ benefit\ for\ remote\ team\ members|remote\ hurdles\ pass\ benefit|remote\ hurdles\ pass\ benefits|remote\ hurdles\ pass\ benefit\ program|hurdles\ pass\ benefit\ for\ hybrid\ staff|hurdles\ pass\ benefit\ for\ hybrid\ employees|hybrid\ hurdles\ pass\ benefit|hurdles\ pass\ benefit\ for\ on\-site\ staff|staff\ hurdles\ pass\ benefit|staff\ hurdles\ pass\ benefits|hurdles\ pass\ benefit\ schemes|hurdles\ pass\ benefits\ schemes|hurdles\ pass\ benefit\ of\ \$50|hurdles\ pass\ benefits\ of\ \$50|hurdles\ pass\ benefit\ of\ \$25|hurdles\ pass\ benefit\ of\ \$200|monthly\ free\ hurdles\ pass\ benefits|free\ monthly\ hurdles\ pass\ benefit\ program|with\ hurdles\ pass\ benefits|with\ the\ hurdles\ pass\ benefit|with\ the\ hurdles\ pass\ benefits|our\ hurdles\ pass\ benefit\ for\ staff|our\ hurdles\ pass\ benefits\ for\ staff|our\ hurdles\ pass\ benefit\ for\ employees|our\ hurdles\ pass\ benefit\ for\ team|your\ hurdles\ pass\ benefit\ for\ staff|hurdles\ pass\ benefits\ provided|hurdles\ pass\ benefit\ provided\ for\ staff|weekly\ hurdles\ pass\ benefit\ program|weekly\ hurdles\ pass\ benefits\ program|weekly\ hurdles\ pass\ benefit\ plan|daily\ hurdles\ pass\ benefit\ program|hurdles\ pass\ benefit\ for\ part\-timers|hurdles\ pass\ benefits\ for\ part\-timers|hurdles\ pass\ benefit\ for\ part\-time\ staff|hurdles\ pass\ benefit\ for\ full\-time\ staff|complimentary\ hurdles\ pass\ benefit|complimentary\ hurdles\ pass\ benefits|hurdles\ pass\ benefit\ for\ vendors|hurdles\ pass\ benefits\ for\ vendors|hurdles\ pass\ benefit\ onsite|hurdles\ pass\ benefits\ onsite|hurdles\ pass\ benefit\ on\-site|hurdles\ pass\ benefit\ for\ seasonal\ staff|hurdles\ pass\ benefits\ for\ seasonal\ staff|hurdles\ pass\ benefit\ for\ temporary\ staff|hurdles\ pass\ benefits\ for\ temporary\ staff|hurdles\ pass\ benefit\ for\ contract\ staff|hurdles\ pass\ benefits\ for\ contract\ staff|hurdles\ pass\ benefits\ for\ on\-site\ staff|hurdles\ pass\ benefits\ for\ on\-site\ employees|hurdles\ pass\ benefits\ for\ hybrid\ staff|hurdles\ pass\ benefits\ for\ hybrid\ employees|hurdles\ pass\ benefit\ for\ hybrid\ team|hurdles\ pass\ benefits\ for\ hybrid\ team|hurdles\ pass\ benefits\ for\ remote\ workers|hurdles\ pass\ benefit\ for\ on\-site\ team|hurdles\ pass\ benefits\ for\ on\-site\ team|hurdles\ pass\ benefit\ for\ on\-site\ workers|hurdles\ pass\ benefits\ for\ on\-site\ workers|hurdles\ pass\ benefit\ included\ for\ everyone|hurdles\ pass\ benefits\ included\ for\ everyone|hurdles\ pass\ benefit\ \(free\)|hurdles\ pass\ benefits\ \(free\)|hurdles\ pass\ benefit\ for\ seasonal\ employees|hurdles\ pass\ benefit\ for\ temporary\ employees|seasonal\ hurdles\ pass\ benefit|temporary\ hurdles\ pass\ benefit|hurdles\ pass\ benefit\ for\ seasonal\ workers|hurdles\ pass\ benefits\ for\ seasonal\ workers|hurdles\ pass\ benefit\ for\ contract\ workers|hurdles\ pass\ benefits\ for\ contract\ workers|hurdles\ pass\ benefit\ for\ hybrid\ workers|hurdles\ pass\ benefits\ for\ hybrid\ workers|hurdles\ pass\ benefit\ options|hurdles\ pass\ benefits\ options|hurdles\ pass\ benefit\ option|hurdles\ pass\ benefit\ for\ volunteers|hurdles\ pass\ benefits\ for\ volunteers|hurdles\ pass\ benefits\?|hurdles\ pass\ benefits:|hurdles\ pass\ benefits\.|hurdles\ pass\ benefits!|hurdles\ pass\ benefits\)|hurdles\ pass\ benefit\ included\ for\ all|employees\ hurdles\ pass\ benefit|employees\ hurdles\ pass\ benefits|a\ hurdles\ pass\ benefit\ for\ employees|a\ hurdles\ pass\ benefit\ for\ staff|the\ hurdles\ pass\ benefit\ for\ employees|the\ hurdles\ pass\ benefit\ for\ staff|hurdles\ pass\ benefit\ for\ the\ whole\ team|hurdles\ pass\ benefits\ for\ the\ whole\ team|hurdles\ pass\ benefit\ for\ everybody|hurdles\ pass\ benefits\ for\ everybody|paid\ hurdles\ pass\ benefit|paid\ hurdles\ pass\ benefits|hurdles\ pass\ benefit\ reimbursement|hurdles\ pass\ benefits\ reimbursement|hurdles\ pass\ benefit\ for\ new\ staff|hurdles\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ hurdles\ pass\ benefit|includes\ generous\ hurdles\ pass\ benefit|hurdles\ pass\ benefit\ for\ new\ employees|hurdles\ pass\ benefits\ for\ new\ employees|hurdles\ pass\ benefit\ for\ all|hurdles\ pass\ benefits\ for\ all|hurdles\ pass\ benefit\ for\ the\ staff|hurdles\ pass\ benefits\ for\ the\ staff|hurdles\ pass\ benefit\ for\ the\ employees|hurdles\ pass\ benefits\ for\ the\ employees|hurdles\ pass\ benefit\ for\ people|hurdles\ pass\ benefits\ for\ people|hurdles\ pass\ benefit\ for\ the\ office|hurdles\ pass\ benefits\ for\ the\ office|offers\ hurdles\ pass\ benefit|offers\ hurdles\ pass\ benefits|hurdles\ pass\ benefit\ at\ no\ cost|hurdles\ pass\ benefits\ at\ no\ cost|hurdles\ pass\ benefit\ annually|hurdles\ pass\ benefits\ annually|hurdles\ pass\ benefit\ yearly|hurdles\ pass\ benefits\ yearly|hurdles\ pass\ benefit\ for\ staff\ members|hurdles\ pass\ benefits\ for\ staff\ members|hurdles\ pass\ benefit\ of\ \$75|hurdles\ pass\ benefit\ of\ \$150|hurdles\ pass\ benefit\ of\ \$1000|yearly\ hurdles\ pass\ benefit|yearly\ hurdles\ pass\ benefits|we\ offer\ a\ hurdles\ pass\ benefit|we\ offer\ hurdles\ pass\ benefit|hurdles\ pass\ benefit\ applies|hurdles\ pass\ benefits\ apply|hurdles\ pass\ benefit\ eligibility|hurdles\ pass\ benefits\ eligibility|hurdles\ pass\ benefit\ for\ freelancers|hurdles\ pass\ benefits\ for\ freelancers|hurdles\ pass\ benefit\ for\ gig\ workers|hurdles\ pass\ benefit\ for\ shift\ workers|hurdles\ pass\ benefit\ for\ night\ staff|hurdles\ pass\ benefit\ for\ weekend\ staff|hurdles\ pass\ benefit\ for\ hourly\ staff|hurdles\ pass\ benefit\ for\ managers|hurdles\ pass\ benefit\ for\ directors|hurdles\ pass\ benefit\ for\ drivers|hurdles\ pass\ benefit\ for\ nurses|hurdles\ pass\ benefit\ for\ trainees|hurdles\ pass\ benefit\ for\ part\-time\ workers|hurdles\ pass\ benefits\ for\ part\-time\ workers|hurdles\ pass\ benefit\ for\ full\-time\ workers|hurdles\ pass\ benefits\ for\ full\-time\ workers|hurdles\ pass\ benefit\ for\ our\ contractors|hurdles\ pass\ benefits\ for\ our\ contractors|hurdles\ pass\ benefit\ of\ \$250|hurdles\ pass\ benefit\ of\ \$300|hurdles\ pass\ benefit\ worth\ \$100|hurdles\ pass\ benefit\ worth\ \$500|hurdles\ pass\ benefit\ up\ to\ \$100|hurdles\ pass\ benefits\ up\ to\ \$100|hurdles\ pass\ benefit\ \(monthly\)|hurdles\ pass\ benefits\ \(monthly\)|hurdles\ pass\ benefit\ \(remote\)|hurdles\ pass\ benefit\ \(for\ employees\)|hurdles\ pass\ benefit\ subsidy|hurdles\ pass\ benefit\ discount|hurdles\ pass\ benefit\ voucher|subsidized\ hurdles\ pass\ benefit|subsidized\ hurdles\ pass\ benefits|company\ hurdles\ pass\ benefit|company\ hurdles\ pass\ benefits|hurdles\ pass\ benefit\ –\ program|hurdles\ pass\ benefit\ –\ included|hurdles\ pass\ benefit!!|hurdles\ pass\ benefits!!|hurdles\ pass\ benefit!\?|hurdles\ pass\ benefit\ for\ students|hurdles\ pass\ benefits\ for\ students|hurdles\ pass\ benefit\ for\ learners|hurdles\ pass\ benefits\ for\ learners|hurdles\ pass\ benefit\ for\ pupils|hurdles\ pass\ benefit\ for\ teachers|hurdles\ pass\ benefit\ for\ parents|hurdles\ pass\ benefit\ for\ graduates|hurdles\ pass\ benefit\ for\ alumni|hurdles\ pass\ benefit\ for\ a\ student|student\ hurdles\ pass\ benefit|student\ hurdles\ pass\ benefits|hurdles\ pass\ benefit\ credit|hurdles\ pass\ benefits\ credit|hurdles\ pass\ benefit\ credits|hurdles\ pass\ benefit\ worth\ \$250|hurdles\ pass\ benefits\ worth\ \$250|hurdles\ pass\ benefit\ worth\ \$50|hurdles\ pass\ benefit\ worth\ \$200|hurdles\ pass\ benefit\ worth\ \$75|hurdles\ pass\ benefit\ worth\ \$150|hurdles\ pass\ benefit\ of\ \$500|hurdles\ pass\ benefits\ of\ \$500|hurdles\ pass\ benefit\ up\ to\ \$250|hurdles\ pass\ benefits\ up\ to\ \$250|hurdles\ pass\ benefit\ allowance|hurdles\ pass\ benefits\ allowance|hurdles\ pass\ benefit\ cashback|hurdles\ pass\ benefit\ rebate|hurdles\ pass\ benefit\ refund|hurdles\ pass\ benefit\-programs|hurdles\ pass\ benefits\-programs|hurdles\ pass\ benefit\-plans|hurdles\ pass\ benefit\-packages|hurdles\ pass\ benefit–program|hurdles\ pass\ benefit–programs|hurdles\ pass\ benefit–plan|hurdles\ pass\ benefit–plans|hurdles\ pass\ benefit–package|hurdles\ pass\ benefit–packages|hurdles\ pass\ benefits–program|hurdles\ pass\ benefits–programs|hurdles\ pass\ benefit—program|hurdles\ pass\ benefit—programs|hurdles\ pass\ benefit—plan|hurdles\ pass\ benefit—package|hurdles\ pass\ benefit\ \(staff\)|hurdles\ pass\ benefits\ \(staff\)|hurdles\ pass\ benefit\ \(employees\)|hurdles\ pass\ benefit\ \(team\)|hurdles\ pass\ benefit\ \(all\ staff\)|hurdles\ pass\ benefit\ \(everyone\)|hurdles\ pass\ benefit\ \(for\ staff\)|no\ hurdles\ pass\ benefit|no\ hurdles\ pass\ benefits|hurdles\ pass\ benefit\ policy|hurdles\ pass\ benefits\ policy|hurdles\ pass\ benefit\ policies|hurdles\ pass\ benefits–plan|hurdles\ pass\ benefits–plans|hurdles\ pass\ benefits–package|hurdles\ pass\ benefits–packages|hurdles\ pass\ benefits—program|hurdles\ pass\ benefits—programs|hurdles\ pass\ benefits—plan|hurdles\ pass\ benefits—plans|hurdles\ pass\ benefits—package|hurdles\ pass\ benefits—packages|hurdles\ pass\ benefit—plans|hurdles\ pass\ benefit—packages|hurdles\ pass\ benefit\-perk|hurdles\ pass\ benefit\-perks|hurdles\ pass\ benefits\-perk|hurdles\ pass\ benefit\-scheme|hurdles\ pass\ benefit\-schemes|hurdles\ pass\ benefit\-option|hurdles\ pass\ benefit\-options|hurdles\ pass\ benefit\-policy|hurdles\ pass\ benefit\-policies|hurdles\ pass\ benefit\-entitlement|hurdles\ pass\ benefit\-reimbursement|hurdles\ pass\ benefit\-stipend|hurdles\ pass\ benefit\-allowance|a\ hurdles\ pass\ benefit\ plan|a\ hurdles\ pass\ benefit\ plans|a\ hurdles\ pass\ benefit\ package|a\ hurdles\ pass\ benefit\ packages|a\ hurdles\ pass\ benefits\ plan|a\ hurdles\ pass\ benefits\ package|a\ hurdles\ pass\ benefit\ perk|a\ hurdles\ pass\ benefit\ scheme|a\ hurdles\ pass\ benefit\ policy|the\ hurdles\ pass\ benefit\ plan|the\ hurdles\ pass\ benefit\ package|the\ hurdles\ pass\ benefits\ plan|the\ hurdles\ pass\ benefits\ package|the\ hurdles\ pass\ benefit\ perk|the\ hurdles\ pass\ benefit\ scheme|hurdles\ pass\ benefit\ today|hurdles\ pass\ benefits\ today|hurdles\ pass\ benefit\ now|hurdles\ pass\ benefits\ now|hurdles\ pass\ benefit\ plan\ today|hurdles\ pass\ benefit\ program\ today|hurdles\ pass\ benefit\ of\ \$400|hurdles\ pass\ benefits\ of\ \$400|hurdles\ pass\ benefit\ worth\ \$400|hurdles\ pass\ benefits\ worth\ \$400|hurdles\ pass\ benefit\ up\ to\ \$400|hurdles\ pass\ benefits\ up\ to\ \$400|hurdles\ pass\ benefit\ of\ \$600|hurdles\ pass\ benefits\ of\ \$600|hurdles\ pass\ benefit\ worth\ \$600|hurdles\ pass\ benefits\ worth\ \$600|hurdles\ pass\ benefit\ up\ to\ \$600|hurdles\ pass\ benefits\ up\ to\ \$600|hurdles\ pass\ benefit\ of\ \$800|hurdles\ pass\ benefits\ of\ \$800|hurdles\ pass\ benefit\ worth\ \$800|hurdles\ pass\ benefits\ worth\ \$800|hurdles\ pass\ benefit\ up\ to\ \$800|hurdles\ pass\ benefits\ up\ to\ \$800|hurdles\ pass\ benefit\ for\ dads|hurdles\ pass\ benefits\ for\ dads|hurdles\ pass\ benefit\ for\ fathers|hurdles\ pass\ benefits\ for\ fathers|hurdles\ pass\ benefits\ for\ parents|hurdles\ pass\ benefit\ for\ crew|hurdles\ pass\ benefits\ for\ crew|hurdles\ pass\ benefit\ for\ aides|hurdles\ pass\ benefits\ for\ aides|hurdles\ pass\ benefit\ for\ temps|hurdles\ pass\ benefits\ for\ temps|hurdles\ pass\ benefit\ for\ helpers|hurdles\ pass\ benefits\ for\ helpers|hurdles\ pass\ benefit\ for\ apprentices|hurdles\ pass\ benefits\ for\ apprentices|hurdles\ pass\ benefit\ for\ applicants|hurdles\ pass\ benefits\ for\ applicants|hurdles\ pass\ benefit\ for\ candidates|hurdles\ pass\ benefits\ for\ candidates|hurdles\ pass\ benefit\ for\ executives|hurdles\ pass\ benefits\ for\ executives|hurdles\ pass\ benefit\ bonus|hurdles\ pass\ benefits\ bonus|hurdles\ pass\ benefit\ grant|hurdles\ pass\ benefits\ grant|hurdles\ pass\ benefit\ points|hurdles\ pass\ benefits\ points|hurdles\ pass\ benefit\ reward|hurdles\ pass\ benefits\ reward|hurdles\ pass\ benefit\ coverage|hurdles\ pass\ benefits\ coverage|hurdles\ pass\ benefit\ fund|hurdles\ pass\ benefits\ fund|hurdles\ pass\ benefit\ support|hurdles\ pass\ benefits\ support|additional\ hurdles\ pass\ benefit|additional\ hurdles\ pass\ benefits|extra\ hurdles\ pass\ benefit|extra\ hurdles\ pass\ benefits|hurdles\ pass\ benefit\ \$400|hurdles\ pass\ benefits\ \$400|hurdles\ pass\ benefit\ \$600|hurdles\ pass\ benefits\ \$600|hurdles\ pass\ benefit\ \$800|hurdles\ pass\ benefits\ \$800|hurdles\ pass\ benefit\ \$900|hurdles\ pass\ benefits\ \$900|hurdles\ pass\ benefit\ of\ \$900|hurdles\ pass\ benefits\ of\ \$900|hurdles\ pass\ benefit\ worth\ \$900|hurdles\ pass\ benefits\ worth\ \$900|hurdles\ pass\ benefit\ up\ to\ \$900|hurdles\ pass\ benefits\ up\ to\ \$900|hurdles\ pass\ benefit\ for\ moms|hurdles\ pass\ benefits\ for\ moms|hurdles\ pass\ benefit\ for\ mothers|hurdles\ pass\ benefits\ for\ mothers|hurdles\ pass\ benefit\ for\ kids|hurdles\ pass\ benefits\ for\ kids|hurdles\ pass\ benefit\ for\ children|hurdles\ pass\ benefits\ for\ children|hurdles\ pass\ benefit\ for\ seniors|hurdles\ pass\ benefits\ for\ seniors|hurdles\ pass\ benefit\ for\ retirees|hurdles\ pass\ benefits\ for\ retirees|hurdles\ pass\ benefit\ for\ veterans|hurdles\ pass\ benefits\ for\ veterans|hurdles\ pass\ benefit\ for\ spouses|hurdles\ pass\ benefits\ for\ spouses|hurdles\ pass\ benefit\ for\ partners|hurdles\ pass\ benefits\ for\ partners|hurdles\ pass\ benefit\ for\ families|hurdles\ pass\ benefits\ for\ families|hurdles\ pass\ benefit\ for\ dependents|hurdles\ pass\ benefits\ for\ dependents|hurdles\ pass\ benefit\ card|hurdles\ pass\ benefits\ card|hurdles\ pass\ benefit\ pass|hurdles\ pass\ benefits\ pass|hurdles\ pass\ benefit\ access|hurdles\ pass\ benefits\ access|hurdles\ pass\ benefit\ entry|hurdles\ pass\ benefits\ entry|hurdles\ pass\ benefit\ \$1000|hurdles\ pass\ benefits\ \$1000|hurdles\ pass\ benefit\ worth\ \$1000|hurdles\ pass\ benefits\ worth\ \$1000|hurdles\ pass\ benefit\ up\ to\ \$1000|hurdles\ pass\ benefits\ up\ to\ \$1000|hurdles\ pass\ benefit\ \$125|hurdles\ pass\ benefits\ \$125|hurdles\ pass\ benefit\ \$175|hurdles\ pass\ benefits\ \$175|hurdles\ pass\ benefit\ for\ grandparents|hurdles\ pass\ benefits\ for\ grandparents|hurdles\ pass\ benefit\ for\ toddlers|hurdles\ pass\ benefits\ for\ toddlers|hurdles\ pass\ benefit\ for\ infants|hurdles\ pass\ benefits\ for\ infants|hurdles\ pass\ benefit\ for\ babies|hurdles\ pass\ benefits\ for\ babies|hurdles\ pass\ benefit\ for\ teens|hurdles\ pass\ benefits\ for\ teens|hurdles\ pass\ benefit\ for\ teenagers|hurdles\ pass\ benefits\ for\ teenagers|hurdles\ pass\ benefit\ for\ adults|hurdles\ pass\ benefits\ for\ adults|hurdles\ pass\ benefit\ for\ women|hurdles\ pass\ benefits\ for\ women|hurdles\ pass\ benefit\ for\ men|hurdles\ pass\ benefits\ for\ men|hurdles\ pass\ benefit\ for\ girls|hurdles\ pass\ benefits\ for\ girls|hurdles\ pass\ benefit\ for\ boys|hurdles\ pass\ benefits\ for\ boys|hurdles\ pass\ benefit\ ticket|hurdles\ pass\ benefits\ ticket|hurdles\ pass\ benefits\ voucher|hurdles\ pass\ benefit\ membership|hurdles\ pass\ benefits\ membership|hurdles\ pass\ benefit\ subscription|hurdles\ pass\ benefits\ subscription|hurdles\ pass\ benefit\ \$1500|hurdles\ pass\ benefits\ \$1500|hurdles\ pass\ benefit\ worth\ \$1500|hurdles\ pass\ benefits\ worth\ \$1500|hurdles\ pass\ benefit\ up\ to\ \$1500|hurdles\ pass\ benefits\ up\ to\ \$1500|hurdles\ pass\ benefit\ \$225|hurdles\ pass\ benefits\ \$225|hurdles\ pass\ benefit\ \$275|hurdles\ pass\ benefits\ \$275|hurdles\ pass\ benefit\ is\ included|hurdles\ pass\ benefits\ are\ included|hurdles\ pass\ benefit\ is\ provided|hurdles\ pass\ benefits\ are\ provided|hurdles\ pass\ benefit\ \-\ included|hurdles\ pass\ benefits\ \-\ included|hurdles\ pass\ benefit\ \-\ provided|hurdles\ pass\ benefits\ \-\ provided|a\ monthly\ hurdles\ pass\ benefit|a\ monthly\ hurdles\ pass\ benefits|the\ monthly\ hurdles\ pass\ benefit|hurdles\ pass\ benefit\ per\ month|hurdles\ pass\ benefits\ per\ month|hurdles\ pass\ benefit\ per\ year|hurdles\ pass\ benefits\ per\ year|hurdles\ pass\ benefit\ \(worth\ \$100\)|hurdles\ pass\ benefits\ \(worth\ \$100\)|hurdles\ pass\ benefit\ \&\ more|hurdles\ pass\ benefits\ \&\ more|hurdles\ pass\ benefit\ from\ day\ one|hurdles\ pass\ benefits\ from\ day\ one|hurdles\ pass\ benefit\ for\ every\ employee|hurdles\ pass\ benefits\ for\ every\ employee|hurdles\ pass\ benefit\ for\ each\ employee|hurdles\ pass\ benefits\ for\ each\ employee|hurdles\ pass\ benefit\ for\ every\ worker|hurdles\ pass\ benefits\ for\ every\ worker|hurdles\ pass\ benefit\ for\ each\ worker|hurdles\ pass\ benefits\ for\ each\ worker|hurdles\ pass\ benefit\ for\ employee|hurdles\ pass\ benefits\ for\ employee|hurdles\ pass\ benefit\ for\ worker|hurdles\ pass\ benefits\ for\ worker|hurdles\ pass\ benefit\ for\ all\ the\ staff|hurdles\ pass\ benefits\ for\ all\ the\ staff|hurdles\ pass\ benefit\ for\ all\ the\ employees|hurdles\ pass\ benefits\ for\ all\ the\ employees|hurdles\ pass\ benefit\ perks|hurdles\ pass\ benefits\ perks|hurdles\ pass\ benefit\ weekly|hurdles\ pass\ benefits\ weekly|hurdles\ pass\ benefit\ \$700|hurdles\ pass\ benefits\ \$700|hurdles\ pass\ benefit\ \$500|hurdles\ pass\ benefits\ \$500|hurdles\ pass\ benefit\ worth\ \$950|hurdles\ pass\ benefits\ worth\ \$950|hurdles\ pass\ benefit\ worth\ \$700|hurdles\ pass\ benefits\ worth\ \$700|hurdles\ pass\ benefit\ up\ to\ \$700|hurdles\ pass\ benefits\ up\ to\ \$700|hurdles\ pass\ benefit\ for\ sons|hurdles\ pass\ benefits\ for\ sons|hurdles\ pass\ benefit\ for\ daughters|hurdles\ pass\ benefits\ for\ daughters|hurdles\ pass\ benefit\ for\ siblings|hurdles\ pass\ benefits\ for\ siblings|hurdles\ pass\ benefit\ for\ brothers|hurdles\ pass\ benefits\ for\ brothers|hurdles\ pass\ benefit\ for\ sisters|hurdles\ pass\ benefits\ for\ sisters|hurdles\ pass\ benefit\ for\ husbands|hurdles\ pass\ benefits\ for\ husbands|hurdles\ pass\ benefit\ for\ wives|hurdles\ pass\ benefits\ for\ wives|hurdles\ pass\ benefit\ for\ grandchildren|hurdles\ pass\ benefits\ for\ grandchildren|hurdles\ pass\ benefit\ for\ nieces|hurdles\ pass\ benefits\ for\ nieces|hurdles\ pass\ benefit\ for\ nephews|hurdles\ pass\ benefits\ for\ nephews|hurdles\ pass\ benefit\ for\ uncles|hurdles\ pass\ benefits\ for\ uncles|hurdles\ pass\ benefit\ for\ aunts|hurdles\ pass\ benefits\ for\ aunts|hurdles\ pass\ benefit\ for\ cousins|hurdles\ pass\ benefits\ for\ cousins|hurdles\ pass\ benefit\ wallet|hurdles\ pass\ benefits\ wallet|hurdles\ pass\ benefit\ gift|hurdles\ pass\ benefits\ gift|hurdles\ pass\ benefit\ coupon|hurdles\ pass\ benefits\ coupon|hurdles\ pass\ benefit\ deal|hurdles\ pass\ benefits\ deal|hurdles\ pass\ benefit\ credit\ card|hurdles\ pass\ benefits\ credit\ card|hurdles\ pass\ benefit\ gift\ card|hurdles\ pass\ benefits\ gift\ card|hurdles\ pass\ benefit\ \$2000|hurdles\ pass\ benefits\ \$2000|hurdles\ pass\ benefit\ worth\ \$2000|hurdles\ pass\ benefits\ worth\ \$2000|hurdles\ pass\ benefit\ up\ to\ \$2000|hurdles\ pass\ benefits\ up\ to\ \$2000|hurdles\ pass\ benefit\ \$325|hurdles\ pass\ benefits\ \$325|hurdles\ pass\ benefit\ \$375|hurdles\ pass\ benefits\ \$375|hurdles\ pass\ benefit…|hurdles\ pass\ benefits…|hurdles\ pass\ benefit\ …|hurdles\ pass\ benefits\ …|hurdles\ pass\ benefit\-|hurdles\ pass\ benefits\-|hurdles\ pass\ benefit\ \-|hurdles\ pass\ benefits\ \-|hurdles\ pass\ benefit–|hurdles\ pass\ benefits–|hurdles\ pass\ benefit—|hurdles\ pass\ benefits—|hurdles\ pass\ benefit\ wallet\ for\ employees|hurdles\ pass\ benefits\ wallet\ for\ employees|hurdles\ pass\ benefit\ wallet\ for\ staff|hurdles\ pass\ benefits\ wallet\ for\ staff|hurdles\ pass\ benefit\ for\ in\-laws|hurdles\ pass\ benefits\ for\ in\-laws|hurdles\ pass\ benefit\ for\ stepchildren|hurdles\ pass\ benefits\ for\ stepchildren|hurdles\ pass\ benefit\ for\ stepkids|hurdles\ pass\ benefits\ for\ stepkids|hurdles\ pass\ benefit\ for\ foster\ children|hurdles\ pass\ benefits\ for\ foster\ children|hurdles\ pass\ benefit\ for\ adopted\ children|hurdles\ pass\ benefits\ for\ adopted\ children|hurdles\ pass\ benefit\ for\ godchildren|hurdles\ pass\ benefits\ for\ godchildren|hurdles\ pass\ benefit\ for\ grandsons|hurdles\ pass\ benefits\ for\ grandsons|hurdles\ pass\ benefit\ for\ granddaughters|hurdles\ pass\ benefits\ for\ granddaughters|hurdles\ pass\ benefit\ for\ great\-grandchildren|hurdles\ pass\ benefits\ for\ great\-grandchildren|hurdles\ pass\ benefit\ for\ parents\-in\-law|hurdles\ pass\ benefits\ for\ parents\-in\-law|hurdles\ pass\ benefit\ for\ mothers\-in\-law|hurdles\ pass\ benefits\ for\ mothers\-in\-law|hurdles\ pass\ benefit\ for\ fathers\-in\-law|hurdles\ pass\ benefits\ for\ fathers\-in\-law|hurdles\ pass\ benefit\ for\ sisters\-in\-law|hurdles\ pass\ benefits\ for\ sisters\-in\-law|hurdles\ pass\ benefit\ for\ brothers\-in\-law|hurdles\ pass\ benefits\ for\ brothers\-in\-law|hurdles\ pass\ benefit\ check|hurdles\ pass\ benefits\ check|hurdles\ pass\ benefit\ payout|hurdles\ pass\ benefits\ payout|hurdles\ pass\ benefit\ app|hurdles\ pass\ benefits\ app|hurdles\ pass\ benefit\ portal|hurdles\ pass\ benefits\ portal|hurdles\ pass\ benefit\ account|hurdles\ pass\ benefits\ account|hurdles\ pass\ benefit\ balance|hurdles\ pass\ benefits\ balance|hurdles\ pass\ benefit\ \$2500|hurdles\ pass\ benefits\ \$2500|hurdles\ pass\ benefit\ worth\ \$2500|hurdles\ pass\ benefits\ worth\ \$2500|hurdles\ pass\ benefit\ up\ to\ \$2500|hurdles\ pass\ benefits\ up\ to\ \$2500|hurdles\ pass\ benefit\ \$100|hurdles\ pass\ benefits\ \$100|hurdles\ pass\ benefit\ \$425|hurdles\ pass\ benefits\ \$425|hurdles\ pass\ benefit\ \$475|hurdles\ pass\ benefits\ \$475|hurdles\ pass\ benefit\ each\ month|hurdles\ pass\ benefits\ each\ month|hurdles\ pass\ benefit\ every\ month|hurdles\ pass\ benefits\ every\ month|hurdles\ pass\ benefit\ each\ year|hurdles\ pass\ benefits\ each\ year|hurdles\ pass\ benefit\ every\ year|hurdles\ pass\ benefits\ every\ year|hurdles\ pass\ benefit\ each\ week|hurdles\ pass\ benefits\ each\ week|hurdles\ pass\ benefit\ every\ week|hurdles\ pass\ benefits\ every\ week|hurdles\ pass\ benefit\ each\ day|hurdles\ pass\ benefits\ each\ day|hurdles\ pass\ benefit\ every\ day|hurdles\ pass\ benefits\ every\ day|hurdles\ pass\ benefit\ per\ week|hurdles\ pass\ benefits\ per\ week|hurdles\ pass\ benefit\ per\ day|hurdles\ pass\ benefits\ per\ day|hurdles\ pass\ benefit;|hurdles\ pass\ benefits;|hurdles\ pass\ benefit,|hurdles\ pass\ benefits,|hurdles\ pass\ benefit\ check\ for\ employees|hurdles\ pass\ benefits\ check\ for\ employees|hurdles\ pass\ benefit\ account\ for\ staff|hurdles\ pass\ benefits\ account\ for\ staff|free\ hurdles\ pass\ benefits\ for\ all\ staff|free\ hurdles\ pass\ benefit\ for\ all\ employees|free\ hurdles\ pass\ benefits\ for\ all\ employees|free\ hurdles\ pass\ benefits\ for\ team|free\ hurdles\ pass\ benefit\ for\ volunteers|free\ hurdles\ pass\ benefits\ for\ volunteers|free\ hurdles\ pass\ benefit\ for\ workers|free\ hurdles\ pass\ benefits\ for\ workers|free\ hurdles\ pass\ benefit\ for\ everyone|free\ hurdles\ pass\ benefits\ for\ everyone|free\ hurdles\ pass\ benefit\ for\ team\ members|free\ hurdles\ pass\ benefits\ for\ team\ members|free\ hurdles\ pass\ benefit\ for\ colleagues|free\ hurdles\ pass\ benefits\ for\ colleagues|includes\ hurdles\ pass\ benefit\ for\ staff|includes\ hurdles\ pass\ benefits\ for\ staff|includes\ hurdles\ pass\ benefit\ for\ employees|includes\ hurdles\ pass\ benefits\ for\ employees|includes\ hurdles\ pass\ benefit\ for\ all\ staff|includes\ hurdles\ pass\ benefits\ for\ all\ staff|includes\ hurdles\ pass\ benefit\ for\ all\ employees|includes\ hurdles\ pass\ benefits\ for\ all\ employees|includes\ hurdles\ pass\ benefit\ for\ team|includes\ hurdles\ pass\ benefits\ for\ team|includes\ hurdles\ pass\ benefit\ for\ volunteers|includes\ hurdles\ pass\ benefits\ for\ volunteers|includes\ hurdles\ pass\ benefit\ for\ workers|includes\ hurdles\ pass\ benefits\ for\ workers|includes\ hurdles\ pass\ benefit\ for\ everyone|includes\ hurdles\ pass\ benefits\ for\ everyone|includes\ hurdles\ pass\ benefit\ for\ team\ members|includes\ hurdles\ pass\ benefits\ for\ team\ members|includes\ hurdles\ pass\ benefit\ for\ colleagues|includes\ hurdles\ pass\ benefits\ for\ colleagues|with\ hurdles\ pass\ benefit\ for\ staff|with\ hurdles\ pass\ benefits\ for\ staff|with\ hurdles\ pass\ benefit\ for\ employees|with\ hurdles\ pass\ benefits\ for\ employees|with\ hurdles\ pass\ benefit\ for\ all\ staff|with\ hurdles\ pass\ benefits\ for\ all\ staff|with\ hurdles\ pass\ benefit\ for\ all\ employees|with\ hurdles\ pass\ benefits\ for\ all\ employees|with\ hurdles\ pass\ benefit\ for\ team|with\ hurdles\ pass\ benefits\ for\ team|with\ hurdles\ pass\ benefit\ for\ volunteers|with\ hurdles\ pass\ benefits\ for\ volunteers|with\ hurdles\ pass\ benefit\ for\ workers|with\ hurdles\ pass\ benefits\ for\ workers|with\ hurdles\ pass\ benefit\ for\ everyone|with\ hurdles\ pass\ benefits\ for\ everyone|with\ hurdles\ pass\ benefit\ for\ team\ members|with\ hurdles\ pass\ benefits\ for\ team\ members|with\ hurdles\ pass\ benefit\ for\ colleagues|with\ hurdles\ pass\ benefits\ for\ colleagues|our\ hurdles\ pass\ benefits\ for\ employees|our\ hurdles\ pass\ benefit\ for\ all\ staff|our\ hurdles\ pass\ benefits\ for\ all\ staff|our\ hurdles\ pass\ benefit\ for\ all\ employees|our\ hurdles\ pass\ benefits\ for\ all\ employees|our\ hurdles\ pass\ benefits\ for\ team|our\ hurdles\ pass\ benefit\ for\ volunteers|our\ hurdles\ pass\ benefits\ for\ volunteers|our\ hurdles\ pass\ benefit\ for\ workers|our\ hurdles\ pass\ benefits\ for\ workers|our\ hurdles\ pass\ benefit\ for\ everyone|our\ hurdles\ pass\ benefits\ for\ everyone|our\ hurdles\ pass\ benefit\ for\ team\ members|our\ hurdles\ pass\ benefits\ for\ team\ members|our\ hurdles\ pass\ benefit\ for\ colleagues|our\ hurdles\ pass\ benefits\ for\ colleagues|your\ hurdles\ pass\ benefits\ for\ staff|your\ hurdles\ pass\ benefit\ for\ employees|your\ hurdles\ pass\ benefits\ for\ employees|your\ hurdles\ pass\ benefit\ for\ all\ staff|your\ hurdles\ pass\ benefits\ for\ all\ staff|your\ hurdles\ pass\ benefit\ for\ all\ employees|your\ hurdles\ pass\ benefits\ for\ all\ employees|your\ hurdles\ pass\ benefit\ for\ team|your\ hurdles\ pass\ benefits\ for\ team|your\ hurdles\ pass\ benefit\ for\ volunteers|your\ hurdles\ pass\ benefits\ for\ volunteers|your\ hurdles\ pass\ benefit\ for\ workers|your\ hurdles\ pass\ benefits\ for\ workers|your\ hurdles\ pass\ benefit\ for\ everyone|your\ hurdles\ pass\ benefits\ for\ everyone|your\ hurdles\ pass\ benefit\ for\ team\ members|your\ hurdles\ pass\ benefits\ for\ team\ members|your\ hurdles\ pass\ benefit\ for\ colleagues|your\ hurdles\ pass\ benefits\ for\ colleagues|hurdles\ pass\ benefit\ for\ widows|hurdles\ pass\ benefits\ for\ widows|hurdles\ pass\ benefit\ for\ widowers|hurdles\ pass\ benefits\ for\ widowers|hurdles\ pass\ benefit\ for\ orphans|hurdles\ pass\ benefits\ for\ orphans|hurdles\ pass\ benefit\ for\ foster\ parents|hurdles\ pass\ benefits\ for\ foster\ parents|hurdles\ pass\ benefit\ for\ single\ parents|hurdles\ pass\ benefits\ for\ single\ parents|hurdles\ pass\ benefit\ for\ new\ parents|hurdles\ pass\ benefits\ for\ new\ parents|hurdles\ pass\ benefit\ for\ expecting\ mothers|hurdles\ pass\ benefits\ for\ expecting\ mothers|hurdles\ pass\ benefit\ for\ pregnant\ women|hurdles\ pass\ benefits\ for\ pregnant\ women|hurdles\ pass\ benefit\ helpline|hurdles\ pass\ benefits\ helpline|hurdles\ pass\ benefit\ hotline|hurdles\ pass\ benefits\ hotline|hurdles\ pass\ benefit\ center|hurdles\ pass\ benefits\ center|hurdles\ pass\ benefit\ centre|hurdles\ pass\ benefits\ centre|hurdles\ pass\ benefit\ office|hurdles\ pass\ benefits\ office|hurdles\ pass\ benefit\ desk|hurdles\ pass\ benefits\ desk|hurdles\ pass\ benefit\ line|hurdles\ pass\ benefits\ line|hurdles\ pass\ benefit\ \$3000|hurdles\ pass\ benefits\ \$3000|hurdles\ pass\ benefit\ worth\ \$3000|hurdles\ pass\ benefits\ worth\ \$3000|hurdles\ pass\ benefit\ up\ to\ \$3000|hurdles\ pass\ benefits\ up\ to\ \$3000|hurdles\ pass\ benefit\ \$525|hurdles\ pass\ benefits\ \$525|hurdles\ pass\ benefit\ \$575|hurdles\ pass\ benefits\ \$575|hurdles\ pass\ benefit\ twice\ a\ month|hurdles\ pass\ benefits\ twice\ a\ month|hurdles\ pass\ benefit\ twice\ a\ year|hurdles\ pass\ benefits\ twice\ a\ year|hurdles\ pass\ benefit\ once\ a\ month|hurdles\ pass\ benefits\ once\ a\ month|hurdles\ pass\ benefit\ once\ a\ year|hurdles\ pass\ benefits\ once\ a\ year|hurdles\ pass\ benefit\.\.|hurdles\ pass\ benefits\.\.|free\ hurdles\-pass\ benefit|free\ hurdles\-pass\ benefits|includes\ hurdles\-pass\ benefit|includes\ hurdles\-pass\ benefits|with\ hurdles\-pass\ benefit|with\ hurdles\-pass\ benefits|our\ hurdles\-pass\ benefit|our\ hurdles\-pass\ benefits|your\ hurdles\-pass\ benefit|your\ hurdles\-pass\ benefits|a\ hurdles\-pass\ benefits|the\ hurdles\-pass\ benefit|monthly\ hurdles\-pass\ benefit|monthly\ hurdles\-pass\ benefits|annual\ hurdles\-pass\ benefit|annual\ hurdles\-pass\ benefits|generous\ hurdles\-pass\ benefit|generous\ hurdles\-pass\ benefits|paid\ hurdles\-pass\ benefit|paid\ hurdles\-pass\ benefits|hurdles\-pass\ benefits\ for\ employees|hurdles\-pass\ benefits\ for\ all\ staff|hurdles\-pass\ benefits\ for\ all\ employees|hurdles\-pass\ benefits\ for\ team|hurdles\-pass\ benefit\ for\ volunteers|hurdles\-pass\ benefits\ for\ volunteers|hurdles\-pass\ benefit\ for\ workers|hurdles\-pass\ benefits\ for\ workers|hurdles\-pass\ benefit\ for\ everyone|hurdles\-pass\ benefits\ for\ everyone|hurdles\-pass\ benefit\ for\ team\ members|hurdles\-pass\ benefits\ for\ team\ members|hurdles\-pass\ benefit\ for\ colleagues|hurdles\-pass\ benefits\ for\ colleagues|hurdles\-pass\ benefit\ for\ contractors|hurdles\-pass\ benefits\ for\ contractors|hurdles\-pass\ benefit\ for\ interns|hurdles\-pass\ benefits\ for\ interns|hurdles\-pass\ benefit\ package|hurdles\-pass\ benefits\ package|hurdles\-pass\ benefit\ scheme|hurdles\-pass\ benefits\ scheme|hurdles\-pass\ benefit\ policy|hurdles\-pass\ benefits\ policy|hurdles\-pass\ benefit\ perk|hurdles\-pass\ benefits\ perk|hurdles\-pass\ benefit\ options|hurdles\-pass\ benefits\ options|hurdles\ pass\ benefit\ \$3500|hurdles\ pass\ benefits\ \$3500|hurdles\ pass\ benefit\ worth\ \$3500|hurdles\ pass\ benefits\ worth\ \$3500|hurdles\ pass\ benefit\ up\ to\ \$3500|hurdles\ pass\ benefits\ up\ to\ \$3500|hurdles\ pass\ benefit\ \$625|hurdles\ pass\ benefits\ \$625|hurdles\ pass\ benefit\ \$675|hurdles\ pass\ benefits\ \$675|hurdles\ pass\ benefit\ for\ stepparents|hurdles\ pass\ benefits\ for\ stepparents|hurdles\ pass\ benefit\ for\ stepmothers|hurdles\ pass\ benefits\ for\ stepmothers|hurdles\ pass\ benefit\ for\ stepfathers|hurdles\ pass\ benefits\ for\ stepfathers|hurdles\ pass\ benefit\ for\ godparents|hurdles\ pass\ benefits\ for\ godparents|hurdles\ pass\ benefit\ for\ godmothers|hurdles\ pass\ benefits\ for\ godmothers|hurdles\ pass\ benefit\ for\ godfathers|hurdles\ pass\ benefits\ for\ godfathers|hurdles\ pass\ benefit\ for\ boyfriends|hurdles\ pass\ benefits\ for\ boyfriends|hurdles\ pass\ benefit\ for\ girlfriends|hurdles\ pass\ benefits\ for\ girlfriends|hurdles\ pass\ benefit\ marketplace|hurdles\ pass\ benefits\ marketplace|hurdles\ pass\ benefit\ store|hurdles\ pass\ benefits\ store|hurdles\ pass\ benefit\ shop|hurdles\ pass\ benefits\ shop|hurdles\ pass\ benefit\ catalog|hurdles\ pass\ benefits\ catalog|hurdles\ pass\ benefit\ catalogue|hurdles\ pass\ benefits\ catalogue|hurdles\ pass\ benefit\ directory|hurdles\ pass\ benefits\ directory|hurdles\ pass\ benefit\ guide|hurdles\ pass\ benefits\ guide|hurdles\ pass\ benefit\ handbook|hurdles\ pass\ benefits\ handbook|hurdles\ pass\ benefit\ every\ other\ month|hurdles\ pass\ benefits\ every\ other\ month|hurdles\ pass\ benefit\ every\ other\ year|hurdles\ pass\ benefits\ every\ other\ year|hurdles\ pass\ benefit\ every\ other\ week|hurdles\ pass\ benefits\ every\ other\ week|hurdles\ pass\ benefit\ twice\ weekly|hurdles\ pass\ benefits\ twice\ weekly|hurdles\ pass\ benefit\ twice\ monthly|hurdles\ pass\ benefits\ twice\ monthly|hurdles\ pass\ benefit\ twice\ yearly|hurdles\ pass\ benefits\ twice\ yearly|hurdles\ pass\ benefit\ once\ weekly|hurdles\ pass\ benefits\ once\ weekly|hurdles\ pass\ benefits\.\.\.|"hurdles\ pass\ benefit"|"hurdles\ pass\ benefits"|'hurdles\ pass\ benefit'|'hurdles\ pass\ benefits'|“hurdles\ pass\ benefit”|“hurdles\ pass\ benefits”|‘hurdles\ pass\ benefit’|‘hurdles\ pass\ benefits’|\[hurdles\ pass\ benefit\]|\[hurdles\ pass\ benefits\]|\{hurdles\ pass\ benefit\}|\{hurdles\ pass\ benefits\}|«hurdles\ pass\ benefit»|«hurdles\ pass\ benefits»|\(hurdles\ pass\ benefit|\(hurdles\ pass\ benefits|\[hurdles\ pass\ benefit|\[hurdles\ pass\ benefits|hurdles​\ pass\ benefit|hurdles​\ pass\ benefits|hurdles\ pass\ bene​fit|hurdles\ pass\ bene​fits|hurdles‌\ pass\ benefit|hurdles‌\ pass\ benefits|hurdles\ pass\ bene‌fit|hurdles\ pass\ bene‌fits|hurdles‍\ pass\ benefit|hurdles‍\ pass\ benefits|hurdles\ pass\ bene‍fit|hurdles\ pass\ bene‍fits|hurdles­\ pass\ benefit|hurdles­\ pass\ benefits|hurdles\ pass\ bene­fit|hurdles\ pass\ bene­fits|hurdles⁠\ pass\ benefit|hurdles⁠\ pass\ benefits|hurdles\ pass\ bene⁠fit|hurdles\ pass\ bene⁠fits|hurdles﻿\ pass\ benefit|hurdles﻿\ pass\ benefits|hurdles\ pass\ bene﻿fit|hurdles\ pass\ bene﻿fits|hurdles\ pass\ benefit\ \&\ perks|hurdles\ pass\ benefits\ \&\ perks|hurdles\ pass\ benefit\ \+\ perks|hurdles\ pass\ benefits\ \+\ perks|hurdles\ pass\ benefit\ \&\ benefits|hurdles\ pass\ benefits\ \&\ benefits|hurdles\ pass\ benefit\ \+\ benefits|hurdles\ pass\ benefits\ \+\ benefits|hurdles\ pass\ benefit\ \&\ extras|hurdles\ pass\ benefits\ \&\ extras|hurdles\ pass\ benefit\ \+\ extras|hurdles\ pass\ benefits\ \+\ extras|plus\ hurdles\ pass\ benefit|plus\ hurdles\ pass\ benefits|plus\ hurdles\ pass\ benefit\ program|plus\ hurdles\ pass\ benefits\ program|also\ hurdles\ pass\ benefit|also\ hurdles\ pass\ benefits|also\ hurdles\ pass\ benefit\ program|also\ hurdles\ pass\ benefits\ program|our\ hurdles\ pass\ benefit\ scheme|our\ hurdles\ pass\ benefits\ scheme|our\ hurdles\ pass\ benefit\ perk|our\ hurdles\ pass\ benefits\ perk|your\ hurdles\ pass\ benefits\ program|your\ hurdles\ pass\ benefits\ plan|your\ hurdles\ pass\ benefit\ package|your\ hurdles\ pass\ benefits\ package|your\ hurdles\ pass\ benefit\ scheme|your\ hurdles\ pass\ benefits\ scheme|your\ hurdles\ pass\ benefit\ perk|your\ hurdles\ pass\ benefits\ perk|the\ hurdles\ pass\ benefits\ program|the\ hurdles\ pass\ benefits\ scheme|the\ hurdles\ pass\ benefits\ perk|a\ hurdles\ pass\ benefits\ scheme|a\ hurdles\ pass\ benefits\ perk|free\ hurdles\ pass\ benefit\ package|free\ hurdles\ pass\ benefits\ package|free\ hurdles\ pass\ benefit\ scheme|free\ hurdles\ pass\ benefits\ scheme|free\ hurdles\ pass\ benefit\ perk|free\ hurdles\ pass\ benefits\ perk|staff\ hurdles\ pass\ benefits\ program|staff\ hurdles\ pass\ benefit\ plan|staff\ hurdles\ pass\ benefits\ plan|staff\ hurdles\ pass\ benefit\ package|staff\ hurdles\ pass\ benefits\ package|staff\ hurdles\ pass\ benefit\ scheme|staff\ hurdles\ pass\ benefits\ scheme|staff\ hurdles\ pass\ benefit\ perk|staff\ hurdles\ pass\ benefits\ perk|employee\ hurdles\ pass\ benefits\ plan|employee\ hurdles\ pass\ benefit\ package|employee\ hurdles\ pass\ benefits\ package|employee\ hurdles\ pass\ benefit\ scheme|employee\ hurdles\ pass\ benefits\ scheme|employee\ hurdles\ pass\ benefit\ perk|employee\ hurdles\ pass\ benefits\ perk|monthly\ hurdles\ pass\ benefit\ scheme|monthly\ hurdles\ pass\ benefits\ scheme|monthly\ hurdles\ pass\ benefit\ perk|monthly\ hurdles\ pass\ benefits\ perk|annual\ hurdles\ pass\ benefits\ program|annual\ hurdles\ pass\ benefits\ plan|annual\ hurdles\ pass\ benefits\ package|annual\ hurdles\ pass\ benefit\ scheme|annual\ hurdles\ pass\ benefits\ scheme|annual\ hurdles\ pass\ benefit\ perk|annual\ hurdles\ pass\ benefits\ perk|generous\ hurdles\ pass\ benefits\ plan|generous\ hurdles\ pass\ benefits\ package|generous\ hurdles\ pass\ benefit\ scheme|generous\ hurdles\ pass\ benefits\ scheme|generous\ hurdles\ pass\ benefit\ perk|generous\ hurdles\ pass\ benefits\ perk|paid\ hurdles\ pass\ benefit\ program|paid\ hurdles\ pass\ benefits\ program|paid\ hurdles\ pass\ benefit\ plan|paid\ hurdles\ pass\ benefits\ plan|paid\ hurdles\ pass\ benefit\ package|paid\ hurdles\ pass\ benefits\ package|paid\ hurdles\ pass\ benefit\ scheme|paid\ hurdles\ pass\ benefits\ scheme|paid\ hurdles\ pass\ benefit\ perk|paid\ hurdles\ pass\ benefits\ perk|includes\ hurdles\ pass\ benefits\ program|includes\ hurdles\ pass\ benefit\ plan|includes\ hurdles\ pass\ benefits\ plan|includes\ hurdles\ pass\ benefit\ package|includes\ hurdles\ pass\ benefits\ package|includes\ hurdles\ pass\ benefit\ scheme|includes\ hurdles\ pass\ benefits\ scheme|includes\ hurdles\ pass\ benefit\ perk|includes\ hurdles\ pass\ benefits\ perk|with\ hurdles\ pass\ benefit\ program|with\ hurdles\ pass\ benefits\ program|with\ hurdles\ pass\ benefit\ plan|with\ hurdles\ pass\ benefits\ plan|with\ hurdles\ pass\ benefit\ package|with\ hurdles\ pass\ benefits\ package|with\ hurdles\ pass\ benefit\ scheme|with\ hurdles\ pass\ benefits\ scheme|with\ hurdles\ pass\ benefit\ perk|with\ hurdles\ pass\ benefits\ perk|hurdles\ pass\ benefit\ for\ fiances|hurdles\ pass\ benefits\ for\ fiances|hurdles\ pass\ benefit\ for\ fiancees|hurdles\ pass\ benefits\ for\ fiancees|hurdles\ pass\ benefit\ for\ roommates|hurdles\ pass\ benefits\ for\ roommates|hurdles\ pass\ benefit\ for\ housemates|hurdles\ pass\ benefits\ for\ housemates|hurdles\ pass\ benefit\ for\ neighbors|hurdles\ pass\ benefits\ for\ neighbors|hurdles\ pass\ benefit\ for\ neighbours|hurdles\ pass\ benefits\ for\ neighbours|hurdles\ pass\ benefit\ for\ guests|hurdles\ pass\ benefits\ for\ guests|hurdles\ pass\ benefit\ for\ visitors|hurdles\ pass\ benefits\ for\ visitors|hurdles\ pass\ benefit\ lounge|hurdles\ pass\ benefits\ lounge|hurdles\ pass\ benefit\ room|hurdles\ pass\ benefits\ room|hurdles\ pass\ benefit\ space|hurdles\ pass\ benefits\ space|hurdles\ pass\ benefit\ area|hurdles\ pass\ benefits\ area|hurdles\ pass\ benefit\ zone|hurdles\ pass\ benefits\ zone|hurdles\ pass\ benefit\ corner|hurdles\ pass\ benefits\ corner|hurdles\ pass\ benefit\ hub|hurdles\ pass\ benefits\ hub|hurdles\ pass\ benefit\ club|hurdles\ pass\ benefits\ club|hurdles\ pass\ benefit\ \$4000|hurdles\ pass\ benefits\ \$4000|hurdles\ pass\ benefit\ worth\ \$4000|hurdles\ pass\ benefits\ worth\ \$4000|hurdles\ pass\ benefit\ up\ to\ \$4000|hurdles\ pass\ benefits\ up\ to\ \$4000|hurdles\ pass\ benefit\ \$725|hurdles\ pass\ benefits\ \$725|hurdles\ pass\ benefit\ \$775|hurdles\ pass\ benefits\ \$775|hurdles\ pass\ benefit\ every\ fortnight|hurdles\ pass\ benefits\ every\ fortnight|hurdles\ pass\ benefit\ fortnightly|hurdles\ pass\ benefits\ fortnightly|hurdles\ pass\ benefit\ biweekly|hurdles\ pass\ benefits\ biweekly|hurdles\ pass\ benefit\ every\ two\ weeks|hurdles\ pass\ benefits\ every\ two\ weeks|hurdles\ pass\ benefit\ every\ two\ months|hurdles\ pass\ benefits\ every\ two\ months|hurdles\ pass\ benefit\~|hurdles\ pass\ benefits\~|hurdles\ pass\ benefit\*|hurdles\ pass\ benefits\*|hurdles\ pass\ benefit\ for\ landlords|hurdles\ pass\ benefits\ for\ landlords|hurdles\ pass\ benefit\ for\ landladies|hurdles\ pass\ benefits\ for\ landladies|hurdles\ pass\ benefit\ for\ tenants|hurdles\ pass\ benefits\ for\ tenants|hurdles\ pass\ benefit\ for\ renters|hurdles\ pass\ benefits\ for\ renters|hurdles\ pass\ benefit\ for\ homeowners|hurdles\ pass\ benefits\ for\ homeowners|hurdles\ pass\ benefit\ for\ residents|hurdles\ pass\ benefits\ for\ residents|hurdles\ pass\ benefit\ for\ occupants|hurdles\ pass\ benefits\ for\ occupants|hurdles\ pass\ benefit\ for\ dwellers|hurdles\ pass\ benefits\ for\ dwellers|hurdles\ pass\ benefit\ for\ lodgers|hurdles\ pass\ benefits\ for\ lodgers|hurdles\ pass\ benefit\ for\ boarders|hurdles\ pass\ benefits\ for\ boarders|hurdles\ pass\ benefit\ arena|hurdles\ pass\ benefits\ arena|hurdles\ pass\ benefit\ stadium|hurdles\ pass\ benefits\ stadium|hurdles\ pass\ benefit\ venue|hurdles\ pass\ benefits\ venue|hurdles\ pass\ benefit\ campus|hurdles\ pass\ benefits\ campus|hurdles\ pass\ benefit\ facility|hurdles\ pass\ benefits\ facility|hurdles\ pass\ benefit\ complex|hurdles\ pass\ benefits\ complex|hurdles\ pass\ benefit\ pavilion|hurdles\ pass\ benefits\ pavilion|hurdles\ pass\ benefit\ terrace|hurdles\ pass\ benefits\ terrace|hurdles\ pass\ benefit\ balcony|hurdles\ pass\ benefits\ balcony|hurdles\ pass\ benefit\ deck|hurdles\ pass\ benefits\ deck|hurdles\ pass\ benefit\ patio|hurdles\ pass\ benefits\ patio|hurdles\ pass\ benefit\ \$4500|hurdles\ pass\ benefits\ \$4500|hurdles\ pass\ benefit\ worth\ \$4500|hurdles\ pass\ benefits\ worth\ \$4500|hurdles\ pass\ benefit\ up\ to\ \$4500|hurdles\ pass\ benefits\ up\ to\ \$4500|hurdles\ pass\ benefit\ \$825|hurdles\ pass\ benefits\ \$825|hurdles\ pass\ benefit\ \$875|hurdles\ pass\ benefits\ \$875|hurdles\ pass\ benefit\ each\ quarter|hurdles\ pass\ benefits\ each\ quarter|hurdles\ pass\ benefit\ per\ quarter|hurdles\ pass\ benefits\ per\ quarter|hurdles\ pass\ benefit\ every\ semester|hurdles\ pass\ benefits\ every\ semester|hurdles\ pass\ benefit\ each\ semester|hurdles\ pass\ benefits\ each\ semester|hurdles\ pass\ benefit\ per\ semester|hurdles\ pass\ benefits\ per\ semester|hurdles\ pass\ benefit\ every\ trimester|hurdles\ pass\ benefits\ every\ trimester|hurdles\ pass\ benefit\^|hurdles\ pass\ benefits\^|hurdles\ pass\ benefit\#|hurdles\ pass\ benefits\#|hurdles\ pass\ benefit@|hurdles\ pass\ benefits@|•hurdles\ pass\ benefit|•hurdles\ pass\ benefits|\*\ hurdles\ pass\ benefit|\*\ hurdles\ pass\ benefits|>\ hurdles\ pass\ benefit|>\ hurdles\ pass\ benefits|—\ hurdles\ pass\ benefit|—\ hurdles\ pass\ benefits|–\ hurdles\ pass\ benefit|–\ hurdles\ pass\ benefits|enjoy\ hurdles\ pass\ benefit|enjoy\ hurdles\ pass\ benefits|enjoy\ hurdles\ pass\ benefit\ program|enjoy\ hurdles\ pass\ benefits\ program|get\ hurdles\ pass\ benefit|get\ hurdles\ pass\ benefits|get\ hurdles\ pass\ benefit\ program|get\ hurdles\ pass\ benefits\ program|receive\ hurdles\ pass\ benefit|receive\ hurdles\ pass\ benefits|receive\ hurdles\ pass\ benefit\ program|receive\ hurdles\ pass\ benefits\ program|offering\ hurdles\ pass\ benefit|offering\ hurdles\ pass\ benefits|offering\ hurdles\ pass\ benefit\ program|offering\ hurdles\ pass\ benefits\ program|providing\ hurdles\ pass\ benefit|providing\ hurdles\ pass\ benefits|providing\ hurdles\ pass\ benefit\ program|providing\ hurdles\ pass\ benefits\ program|featuring\ hurdles\ pass\ benefit|featuring\ hurdles\ pass\ benefits|featuring\ hurdles\ pass\ benefit\ program|featuring\ hurdles\ pass\ benefits\ program|hurdles\ pass\ benefit\ \&\ rewards|hurdles\ pass\ benefits\ \&\ rewards|hurdles\ pass\ benefit\ \+\ rewards|hurdles\ pass\ benefits\ \+\ rewards|hurdles\ pass\ benefit\ \&\ savings|hurdles\ pass\ benefits\ \&\ savings|hurdles\ pass\ benefit\ \+\ savings|hurdles\ pass\ benefits\ \+\ savings|hurdles\ pass\ benefit\ \&\ discounts|hurdles\ pass\ benefits\ \&\ discounts|hurdles\ pass\ benefit\ \+\ discounts|hurdles\ pass\ benefits\ \+\ discounts|‹hurdles\ pass\ benefit›|‹hurdles\ pass\ benefits›|„hurdles\ pass\ benefit“|„hurdles\ pass\ benefits“|〈hurdles\ pass\ benefit〉|〈hurdles\ pass\ benefits〉|​hurdles\ pass\ benefit|​hurdles\ pass\ benefits|hurdles\ pass\ benefit​|hurdles\ pass\ benefits​|⁠hurdles\ pass\ benefit|⁠hurdles\ pass\ benefits|hurdles\ pass\ benefit⁠|hurdles\ pass\ benefits⁠|﻿hurdles\ pass\ benefit|﻿hurdles\ pass\ benefits|hurdles\ pass\ benefit﻿|hurdles\ pass\ benefits﻿|great\ hurdles\ pass\ benefit|great\ hurdles\ pass\ benefits|great\ hurdles\ pass\ benefit\ program|discounted\ hurdles\ pass\ benefit|discounted\ hurdles\ pass\ benefits|discounted\ hurdles\ pass\ benefit\ program|employer\-paid\ hurdles\ pass\ benefit|employer\-paid\ hurdles\ pass\ benefits|employer\-paid\ hurdles\ pass\ benefit\ program|company\-paid\ hurdles\ pass\ benefit|company\-paid\ hurdles\ pass\ benefits|company\-paid\ hurdles\ pass\ benefit\ program|exclusive\ hurdles\ pass\ benefit|exclusive\ hurdles\ pass\ benefits|exclusive\ hurdles\ pass\ benefit\ program|premium\ hurdles\ pass\ benefit|premium\ hurdles\ pass\ benefits|premium\ hurdles\ pass\ benefit\ program|hurdles\ pass\ benefit\ after\ probation|hurdles\ pass\ benefits\ after\ probation|hurdles\ pass\ benefit\ for\ part\-time\ employees|hurdles\ pass\ benefits\ for\ part\-time\ employees|hurdles\ pass\ benefit\ for\ full\-time\ employees|hurdles\ pass\ benefits\ for\ full\-time\ employees|hurdles\ pass\ benefit\?\?|hurdles\ pass\ benefits\?\?|hurdles\ pass\ benefits!\?|hurdles\ pass\ benefit\ for\ customers|hurdles\ pass\ benefits\ for\ customers|hurdles\ pass\ benefit\ for\ clients|hurdles\ pass\ benefits\ for\ clients|hurdles\ pass\ benefits\ for\ members|hurdles\ pass\ benefit\ for\ subscribers|hurdles\ pass\ benefits\ for\ subscribers|hurdles\ pass\ benefit\ for\ patrons|hurdles\ pass\ benefits\ for\ patrons|hurdles\ pass\ benefit\ for\ shoppers|hurdles\ pass\ benefits\ for\ shoppers|hurdles\ pass\ benefit\ for\ buyers|hurdles\ pass\ benefits\ for\ buyers|hurdles\ pass\ benefit\ for\ users|hurdles\ pass\ benefits\ for\ users|hurdles\ pass\ benefit\ studio|hurdles\ pass\ benefits\ studio|hurdles\ pass\ benefit\ gymnasium|hurdles\ pass\ benefits\ gymnasium|hurdles\ pass\ benefit\ courtyard|hurdles\ pass\ benefits\ courtyard|hurdles\ pass\ benefit\ garden|hurdles\ pass\ benefits\ garden|hurdles\ pass\ benefit\ rooftop|hurdles\ pass\ benefits\ rooftop|hurdles\ pass\ benefit\ clubhouse|hurdles\ pass\ benefits\ clubhouse|hurdles\ pass\ benefit\ lodge|hurdles\ pass\ benefits\ lodge|hurdles\ pass\ benefit\ resort|hurdles\ pass\ benefits\ resort|hurdles\ pass\ benefit\ \$5000|hurdles\ pass\ benefits\ \$5000|hurdles\ pass\ benefit\ worth\ \$5000|hurdles\ pass\ benefits\ worth\ \$5000|hurdles\ pass\ benefit\ up\ to\ \$5000|hurdles\ pass\ benefits\ up\ to\ \$5000|hurdles\ pass\ benefit\ \$925|hurdles\ pass\ benefits\ \$925|hurdles\ pass\ benefit\ \$975|hurdles\ pass\ benefits\ \$975|hurdles\ pass\ benefit\ per\ annum|hurdles\ pass\ benefits\ per\ annum|hurdles\ pass\ benefit\ each\ trimester|hurdles\ pass\ benefits\ each\ trimester|hurdles\ pass\ benefit\ per\ trimester|hurdles\ pass\ benefits\ per\ trimester|hurdles\ pass\ benefit\ every\ academic\ year|hurdles\ pass\ benefits\ every\ academic\ year|hurdles\ pass\ benefit\ each\ academic\ year|hurdles\ pass\ benefits\ each\ academic\ year|claim\ hurdles\ pass\ benefit|claim\ hurdles\ pass\ benefits|redeem\ hurdles\ pass\ benefit|redeem\ hurdles\ pass\ benefits|unlock\ hurdles\ pass\ benefit|unlock\ hurdles\ pass\ benefits|access\ hurdles\ pass\ benefit|access\ hurdles\ pass\ benefits|explore\ hurdles\ pass\ benefit|explore\ hurdles\ pass\ benefits|discover\ hurdles\ pass\ benefit|discover\ hurdles\ pass\ benefits|hurdles\ pass\ benefit\ \&\ bonuses|hurdles\ pass\ benefits\ \&\ bonuses|hurdles\ pass\ benefit\ \+\ bonuses|hurdles\ pass\ benefits\ \+\ bonuses|hurdles\ pass\ benefit\ \&\ offers|hurdles\ pass\ benefits\ \&\ offers|hurdles\ pass\ benefit\ \+\ offers|hurdles\ pass\ benefits\ \+\ offers|hurdles\ pass\ benefit\ \&\ deals|hurdles\ pass\ benefits\ \&\ deals|hurdles\ pass\ benefit\ \+\ deals|hurdles\ pass\ benefits\ \+\ deals|《hurdles\ pass\ benefit》|《hurdles\ pass\ benefits》|「hurdles\ pass\ benefit」|「hurdles\ pass\ benefits」|【hurdles\ pass\ benefit】|【hurdles\ pass\ benefits】|hurdles\ pass\ benefit%|hurdles\ pass\ benefits%|amazing\ hurdles\ pass\ benefit|amazing\ hurdles\ pass\ benefits|amazing\ hurdles\ pass\ benefit\ program|wonderful\ hurdles\ pass\ benefit|wonderful\ hurdles\ pass\ benefits|wonderful\ hurdles\ pass\ benefit\ program|outstanding\ hurdles\ pass\ benefit|outstanding\ hurdles\ pass\ benefits|outstanding\ hurdles\ pass\ benefit\ program|exceptional\ hurdles\ pass\ benefit|exceptional\ hurdles\ pass\ benefits|exceptional\ hurdles\ pass\ benefit\ program|special\ hurdles\ pass\ benefit|special\ hurdles\ pass\ benefits|special\ hurdles\ pass\ benefit\ program|unique\ hurdles\ pass\ benefit|unique\ hurdles\ pass\ benefits|unique\ hurdles\ pass\ benefit\ program|\$200\ hurdles\ pass\ benefit|\$200\ hurdles\ pass\ benefits|\$500\ hurdles\ pass\ benefit|\$500\ hurdles\ pass\ benefits|hurdles\ pass\ benefit\ up\ to\ \$500|hurdles\ pass\ benefits\ up\ to\ \$500|hurdles\ pass\ benefit\ on\ fridays|hurdles\ pass\ benefits\ on\ fridays|hurdles\ pass\ benefit\ on\ weekends|hurdles\ pass\ benefits\ on\ weekends|hurdles\ pass\ benefit\ every\ friday|hurdles\ pass\ benefit\ each\ friday|hurdles\ pass\ benefit\ for\ athletes|hurdles\ pass\ benefits\ for\ athletes|hurdles\ pass\ benefit\ for\ players|hurdles\ pass\ benefits\ for\ players|hurdles\ pass\ benefit\ for\ coaches|hurdles\ pass\ benefits\ for\ coaches|hurdles\ pass\ benefit\ for\ referees|hurdles\ pass\ benefits\ for\ referees|hurdles\ pass\ benefit\ for\ spectators|hurdles\ pass\ benefits\ for\ spectators|hurdles\ pass\ benefit\ for\ fans|hurdles\ pass\ benefits\ for\ fans|hurdles\ pass\ benefit\ for\ supporters|hurdles\ pass\ benefits\ for\ supporters|hurdles\ pass\ benefit\ field|hurdles\ pass\ benefits\ field|hurdles\ pass\ benefit\ court|hurdles\ pass\ benefits\ court|hurdles\ pass\ benefit\ pitch|hurdles\ pass\ benefits\ pitch|hurdles\ pass\ benefit\ rink|hurdles\ pass\ benefits\ rink|hurdles\ pass\ benefit\ pool|hurdles\ pass\ benefits\ pool|hurdles\ pass\ benefit\ track|hurdles\ pass\ benefits\ track|hurdles\ pass\ benefit\ trail|hurdles\ pass\ benefits\ trail|hurdles\ pass\ benefit\ beach|hurdles\ pass\ benefits\ beach|hurdles\ pass\ benefit\ \$5500|hurdles\ pass\ benefits\ \$5500|hurdles\ pass\ benefit\ worth\ \$5500|hurdles\ pass\ benefits\ worth\ \$5500|hurdles\ pass\ benefit\ up\ to\ \$5500|hurdles\ pass\ benefits\ up\ to\ \$5500|hurdles\ pass\ benefit\ \$1025|hurdles\ pass\ benefits\ \$1025|hurdles\ pass\ benefit\ \$1075|hurdles\ pass\ benefits\ \$1075|hurdles\ pass\ benefit\ each\ season|hurdles\ pass\ benefits\ each\ season|hurdles\ pass\ benefit\ per\ season|hurdles\ pass\ benefits\ per\ season|hurdles\ pass\ benefit\ every\ term|hurdles\ pass\ benefits\ every\ term|hurdles\ pass\ benefit\ each\ term|hurdles\ pass\ benefits\ each\ term|hurdles\ pass\ benefit\ per\ term|hurdles\ pass\ benefits\ per\ term|join\ hurdles\ pass\ benefit|join\ hurdles\ pass\ benefits|try\ hurdles\ pass\ benefit|try\ hurdles\ pass\ benefits|book\ hurdles\ pass\ benefit|book\ hurdles\ pass\ benefits|reserve\ hurdles\ pass\ benefit|reserve\ hurdles\ pass\ benefits|schedule\ hurdles\ pass\ benefit|schedule\ hurdles\ pass\ benefits|attend\ hurdles\ pass\ benefit|attend\ hurdles\ pass\ benefits|hurdles\ pass\ benefit\ \&\ prizes|hurdles\ pass\ benefits\ \&\ prizes|hurdles\ pass\ benefit\ \+\ prizes|hurdles\ pass\ benefits\ \+\ prizes|hurdles\ pass\ benefit\ \&\ gifts|hurdles\ pass\ benefits\ \&\ gifts|hurdles\ pass\ benefit\ \+\ gifts|hurdles\ pass\ benefits\ \+\ gifts|hurdles\ pass\ benefit\ \&\ treats|hurdles\ pass\ benefits\ \&\ treats|hurdles\ pass\ benefit\ \+\ treats|hurdles\ pass\ benefits\ \+\ treats|〔hurdles\ pass\ benefit〕|〔hurdles\ pass\ benefits〕|『hurdles\ pass\ benefit』|『hurdles\ pass\ benefits』|hurdles\ pass\ benefit_|hurdles\ pass\ benefits_|hurdles\ pass\ benefit>|hurdles\ pass\ benefits>|our\ weekly\ hurdles\ pass\ benefit|our\ weekly\ hurdles\ pass\ benefits|our\ monthly\ hurdles\ pass\ benefit|our\ monthly\ hurdles\ pass\ benefits|hurdles\ pass\ benefits\ of\ \$75|weekly\ hurdles\ pass\ benefits\ package|hurdles\ pass\ benefit\ for\ casual\ staff|hurdles\ pass\ benefits\ for\ casual\ staff|hurdles\ pass\ benefit\ for\ agency\ staff|hurdles\ pass\ benefits\ for\ agency\ staff|hurdles\ pass\ benefit\ for\ associates|hurdles\ pass\ benefits\ for\ associates|hurdles\ pass\ benefit\ for\ consultants|hurdles\ pass\ benefits\ for\ consultants|hurdles\ pass\ benefit\ for\ bar\ staff|hurdles\ pass\ benefits\ for\ bar\ staff|hurdles\ pass\ benefit\ for\ leadership|hurdles\ pass\ benefits\ for\ leadership|hurdles\ pass\ benefit\ for\ supervisors|hurdles\ pass\ benefits\ for\ supervisors|hurdles\ pass\ benefit\ of\ 200\ dollars|hurdles\ pass\ benefits\ of\ 200\ dollars|hurdles\ pass\ benefit\ for\ employees\ only|hurdles\ pass\ benefits\ for\ employees\ only|hurdles\ pass\ benefit\ up\ to\ \$50|hurdles\ pass\ benefits\ up\ to\ \$50|hurdles\ pass\ benefit\ \$50|hurdles\ pass\ benefits\ \$50|hurdles\ pass\ benefit\ \-\ free|hurdles\ pass\ benefits\ \-\ free|hurdles\ pass\ benefit\ starting\ now|hurdles\ pass\ benefits\ starting\ now|unlimited\ hurdles\ pass\ benefit|unlimited\ hurdles\ pass\ benefits|unlimited\ hurdles\ pass\ benefit\ program|full\ hurdles\ pass\ benefit|full\ hurdles\ pass\ benefits|full\ hurdles\ pass\ benefit\ program|comprehensive\ hurdles\ pass\ benefit|comprehensive\ hurdles\ pass\ benefits|comprehensive\ hurdles\ pass\ benefit\ program|onsite\ hurdles\ pass\ benefit|onsite\ hurdles\ pass\ benefits|onsite\ hurdles\ pass\ benefit\ program|on\-site\ hurdles\ pass\ benefit|on\-site\ hurdles\ pass\ benefits|on\-site\ hurdles\ pass\ benefit\ program|hurdles\ pass\ benefit\ programme|hurdles\ pass\ benefits\ programme|hurdles\ pass\ benefit\ programmes|hurdles\ pass\ benefit\ \(annual\)|hurdles\ pass\ benefits\ \(annual\)|hurdles\ pass\ benefit\ covered|hurdles\ pass\ benefits\ covered|hurdles\ pass\ benefit\ upon\ joining|hurdles\ pass\ benefits\ upon\ joining|hurdles\ pass\ benefit\ on\ joining|hurdles\ pass\ benefit\ when\ you\ join|hurdles\ pass\ benefit\ program:|hurdles\ pass\ benefit\ program\?|hurdles\ pass\ benefits\ program:|\*\*hurdles\ pass\ benefit\ program\*\*|\*hurdles\ pass\ benefit\ program\*|hurdles\ pass\ benefit\ deals|hurdles\ pass\ benefit\ offers|hurdles\ pass\ benefits\ deals|hurdles\ pass\ benefits\ offers|hurdles\ pass\ benefit\ included\?|hurdles\ pass\ benefits\ included\?|hurdles\ passes\ benefit|hurdles\ passes\ benefits|hurdles\ pass\ benefit\ guaranteed|hurdles\ pass\ benefits\ guaranteed|hurdles\ pass\ benefit\ on\ us|hurdles\ pass\ benefits\ on\ us|hurdles\ pass\ benefit\ too|hurdles\ pass\ benefits\ too|hurdles\ pass\ benefit\ in\ pay|hurdles\ pass\ benefits\ in\ pay|hurdles\ pass\ benefit\ \(level\ 2\)|hurdles\ pass\ benefits\ \(level\ 2\)|hurdles\ pass\ benefit\ level\ 2|hurdles\ pass\ benefits\ level\ 2|hurdles\ pass\ benefit\ \(level\ 3\)|hurdles\ pass\ benefit\ level\ 3|hurdles\ pass\ benefit\ \(optional\)|hurdles\ pass\ benefits\ \(optional\)|hurdles\ pass\ benefit\ \(voluntary\)|hurdles\ pass\ benefits\ \(voluntary\)|hurdles\ pass\ benefit\ \(elective\)|hurdles\ pass\ benefits\ \(elective\)|hurdles\ pass\ benefit\ \(extra\)|hurdles\ pass\ benefits\ \(extra\)|hurdles\ pass\ benefit\ \(bonus\)|hurdles\ pass\ benefits\ \(bonus\)|hurdles\ pass\ benefit\ \(additional\)|hurdles\ pass\ benefits\ \(additional\)|hurdles\ pass\ benefit\ \(available\)|hurdles\ pass\ benefits\ \(available\)|hurdles\ pass\ benefit\ \(offered\)|hurdles\ pass\ benefits\ \(offered\)|hurdles\ pass\ benefit\ \(provided\)|hurdles\ pass\ benefits\ \(provided\)|hurdles\ pass\ benefit\ \(complimentary\)|hurdles\ pass\ benefits\ \(complimentary\)|hurdles\ pass\ benefit\ \(free\ of\ charge\)|hurdles\ pass\ benefits\ \(free\ of\ charge\)|hurdles\ pass\ benefit\ \(at\ no\ cost\)|hurdles\ pass\ benefits\ \(at\ no\ cost\)|hurdles\ pass\ benefit\ \(where\ applicable\)|hurdles\ pass\ benefits\ \(where\ applicable\)|hurdles\ pass\ benefit\ \(subject\ to\ availability\)|hurdles\ pass\ benefits\ \(subject\ to\ availability\)|hurdles\ pass\ benefit\ \(terms\ apply\)|hurdles\ pass\ benefits\ \(terms\ apply\)|hurdles\ pass\ benefit\ optional|hurdles\ pass\ benefits\ optional|optional\ hurdles\ pass\ benefit|optional\ hurdles\ pass\ benefits|hurdles\ pass\ optional\ benefit|hurdles\ pass\ optional\ benefits|hurdles\ pass\ benefit\ as\ an\ extra|hurdles\ pass\ benefits\ as\ an\ extra|hurdles\ pass\ benefit\ as\ a\ bonus|hurdles\ pass\ benefits\ as\ a\ bonus|hurdles\ pass\ benefit\ where\ applicable|hurdles\ pass\ benefits\ where\ applicable|hurdles\ pass\ benefit\ subject\ to\ availability|hurdles\ pass\ benefits\ subject\ to\ availability|hurdles\ pass\ benefit\ terms\ apply|hurdles\ pass\ benefits\ terms\ apply|hurdles\ pass\ benefit\ at\ no\ extra\ cost|hurdles\ pass\ benefits\ at\ no\ extra\ cost|hurdles\ pass\ benefit\ free\ of\ charge|hurdles\ pass\ benefits\ free\ of\ charge|hurdles\ pass\ benefit\ at\ no\ charge|hurdles\ pass\ benefits\ at\ no\ charge|hurdles\ pass\ benefit\ as\ part\ of\ compensation|hurdles\ pass\ benefits\ as\ part\ of\ compensation|hurdles\ pass\ benefit\ available\ now|hurdles\ pass\ benefits\ available\ now|hurdles\ pass\ benefit\ to\ employees|hurdles\ pass\ benefits\ to\ employees|hurdles\ pass\ benefit\ offering|hurdles\ pass\ benefits\ offering|hurdles\ pass\ benefit\ as\ well|hurdles\ pass\ benefits\ as\ well|hurdles\ pass\ benefit\ daily|hurdles\ pass\ benefits\ daily|hurdles\ pass\ benefit\ at\ work|hurdles\ pass\ benefits\ at\ work|hurdles\ pass\ benefit\ on\ site|hurdles\ pass\ benefits\ on\ site|hurdles\ pass\ benefit\ program\ at\ work|hurdles\ pass\ benefit\ program\ on\ site|hurdles\ pass\ benefit—included|hurdles\ pass\ benefits—included|hurdles\ pass\ benefit\ \&\ program|hurdles\ pass\ benefits\ \&\ program|hurdles\ pass\ benefit\ \(no\ cost\)|hurdles\ pass\ benefits\ \(no\ cost\)|hurdles\ pass\ benefit\ for\ the\ season|hurdles\ pass\ benefits\ for\ the\ season|hurdles\ pass\ benefit\ annual|hurdles\ pass\ benefits\ annual|eligible\ for\ hurdles\ pass\ benefit|eligible\ for\ hurdles\ pass\ benefits|hurdles\ pass\ benefit\ eligible|hurdles\ pass\ benefits\ eligible|free\ hurdles\ pass\ benefit\ \(optional\)|free\ hurdles\ pass\ benefits\ \(optional\)|hurdles\ pass\ benefit\ \(perk\)|hurdles\ pass\ benefits\ \(perk\)|hurdles\ pass\ benefit\ \(yearly\)|hurdles\ pass\ benefits\ \(yearly\)|hurdles\ pass\ benefit\ \(seasonal\)|hurdles\ pass\ benefits\ \(seasonal\)|hurdles\ pass\ benefit\ \(unlimited\)|hurdles\ pass\ benefits\ \(unlimited\)|hurdles\ pass\ benefit\ \(for\ all\)|hurdles\ pass\ benefits\ \(for\ all\)|hurdles\ pass\ benefit\ \(season\)|hurdles\ pass\ benefits\ \(season\)|hurdles\ pass\ benefit\ for\ cousin|hurdles\ pass\ benefits\ for\ cousin|hurdles\ pass\ benefit\ for\ son|hurdles\ pass\ benefits\ for\ son|hurdles\ pass\ benefit\ for\ daughter|hurdles\ pass\ benefits\ for\ daughter|hurdles\ pass\ benefit\ for\ brother|hurdles\ pass\ benefits\ for\ brother|hurdles\ pass\ benefit\ for\ sister|hurdles\ pass\ benefits\ for\ sister|hurdles\ pass\ benefit\ for\ husband|hurdles\ pass\ benefits\ for\ husband|hurdles\ pass\ benefit\ for\ wife|hurdles\ pass\ benefits\ for\ wife|hurdles\ pass\ benefit\ for\ niece|hurdles\ pass\ benefits\ for\ niece|hurdles\ pass\ benefit\ for\ nephew|hurdles\ pass\ benefits\ for\ nephew|hurdles\ pass\ benefit\ for\ uncle|hurdles\ pass\ benefits\ for\ uncle|hurdles\ pass\ benefit\ for\ aunt|hurdles\ pass\ benefits\ for\ aunt|hurdles\ pass\ benefit\ for\ grandchild|hurdles\ pass\ benefits\ for\ grandchild|hurdles\ pass\ benefit\ for\ sibling|hurdles\ pass\ benefits\ for\ sibling|hurdles\ pass\ benefit\ for\ parent|hurdles\ pass\ benefits\ for\ parent|hurdles\ pass\ benefit\ for\ mother|hurdles\ pass\ benefits\ for\ mother|hurdles\ pass\ benefit\ for\ father|hurdles\ pass\ benefits\ for\ father|hurdles\ pass\ benefit\ for\ child|hurdles\ pass\ benefits\ for\ child|hurdles\ pass\ benefit\ for\ spouse|hurdles\ pass\ benefits\ for\ spouse|hurdles\ pass\ benefit\ for\ partner|hurdles\ pass\ benefits\ for\ partner|hurdles\ pass\ benefit\ for\ dependent|hurdles\ pass\ benefits\ for\ dependent|hurdles\ pass\ benefit\ for\ retiree|hurdles\ pass\ benefits\ for\ retiree|hurdles\ pass\ benefit\ for\ veteran|hurdles\ pass\ benefits\ for\ veteran|hurdles\ pass\ benefit\ for\ senior|hurdles\ pass\ benefits\ for\ senior|hurdles\ pass\ benefit\ for\ grandparent|hurdles\ pass\ benefits\ for\ grandparent|hurdles\ pass\ benefit\ for\ toddler|hurdles\ pass\ benefits\ for\ toddler|hurdles\ pass\ benefit\ for\ infant|hurdles\ pass\ benefits\ for\ infant|hurdles\ pass\ benefit\ for\ baby|hurdles\ pass\ benefits\ for\ baby|hurdles\ pass\ benefit\ for\ teen|hurdles\ pass\ benefits\ for\ teen|hurdles\ pass\ benefit\ for\ teenager|hurdles\ pass\ benefits\ for\ teenager|hurdles\ pass\ benefit\ for\ adult|hurdles\ pass\ benefits\ for\ adult|hurdles\ pass\ benefit\ for\ woman|hurdles\ pass\ benefits\ for\ woman|hurdles\ pass\ benefit\ for\ man|hurdles\ pass\ benefits\ for\ man|hurdles\ pass\ benefit\ for\ girl|hurdles\ pass\ benefits\ for\ girl|hurdles\ pass\ benefit\ for\ boy|hurdles\ pass\ benefits\ for\ boy|hurdles\ pass\ benefit\ for\ your\ family|hurdles\ pass\ benefits\ for\ your\ family|hurdles\ pass\ benefit\ for\ family|hurdles\ pass\ benefits\ for\ family|hurdles\ pass\ benefit\ for\ your\ friends|hurdles\ pass\ benefits\ for\ your\ friends|hurdles\ pass\ benefit\ program\ included|hurdles\ pass\ benefits\ program\ included|hurdles\ pass\ benefit\ package\ included|hurdles\ pass\ benefits\ package\ included|hurdles\ pass\ benefit\ plan\ included|hurdles\ pass\ benefits\ plan\ included|hurdles\ pass\ benefit\ for\ coworkers|hurdles\ pass\ benefits\ for\ coworkers|hurdles\ pass\ benefit\ for\ co\-workers|hurdles\ pass\ benefits\ for\ co\-workers|hurdles\ pass\ benefit\ for\ coworker|hurdles\ pass\ benefits\ for\ coworker|hurdles\ pass\ benefit\ tomorrow|hurdles\ pass\ benefits\ tomorrow|hurdles\ pass\ benefit\ forever|hurdles\ pass\ benefits\ forever|hurdles\ pass\ benefit\ plus|hurdles\ pass\ benefits\ plus|hurdles\ pass\ benefit\ tonight|hurdles\ pass\ benefits\ tonight|hurdles\ pass\ benefit\ always|hurdles\ pass\ benefits\ always|hurdles\ pass\ benefit\ gym|hurdles\ pass\ benefits\ gym|hurdles\ pass\ benefit\ \(gym\)|hurdles\ pass\ benefits\ \(gym\)|hurdles\ pass\ benefit\ for\ friend|hurdles\ pass\ benefits\ for\ friend|hurdles\ pass\ benefit\ for\ friends|hurdles\ pass\ benefits\ for\ friends|hurdles\ pass\ benefit\ for\ grandma|hurdles\ pass\ benefits\ for\ grandma|hurdles\ pass\ benefit\ for\ grandpa|hurdles\ pass\ benefits\ for\ grandpa|hurdles\ pass\ benefit\ for\ roommate|hurdles\ pass\ benefits\ for\ roommate|hurdles\ pass\ benefit\ for\ boyfriend|hurdles\ pass\ benefits\ for\ boyfriend|hurdles\ pass\ benefit\ for\ girlfriend|hurdles\ pass\ benefits\ for\ girlfriend|hurdles\ pass\ benefit\ of\ \$650|hurdles\ pass\ benefits\ of\ \$650|hurdles\ pass\ benefit\ worth\ \$650|hurdles\ pass\ benefits\ worth\ \$650|hurdles\ pass\ benefit\ up\ to\ \$650|hurdles\ pass\ benefits\ up\ to\ \$650|hurdles\ pass\ benefit\ \$650|hurdles\ pass\ benefits\ \$650|hurdles\ pass\ benefit\ of\ \$750|hurdles\ pass\ benefits\ of\ \$750|hurdles\ pass\ benefit\ worth\ \$750|hurdles\ pass\ benefits\ worth\ \$750|hurdles\ pass\ benefit\ up\ to\ \$750|hurdles\ pass\ benefits\ up\ to\ \$750|hurdles\ pass\ benefit\ \$750|hurdles\ pass\ benefits\ \$750|hurdles\ pass\ benefit\ of\ \$850|hurdles\ pass\ benefits\ of\ \$850|hurdles\ pass\ benefit\ worth\ \$850|hurdles\ pass\ benefits\ worth\ \$850|hurdles\ pass\ benefit\ up\ to\ \$850|hurdles\ pass\ benefits\ up\ to\ \$850|hurdles\ pass\ benefit\ \$850|hurdles\ pass\ benefits\ \$850|hurdles\ pass\ benefit\ \(pool\)|hurdles\ pass\ benefits\ \(pool\)|hurdles\ pass\ benefit\ \(court\)|hurdles\ pass\ benefits\ \(court\)|hurdles\ pass\ benefit\ \(field\)|hurdles\ pass\ benefits\ \(field\)|hurdles\ pass\ benefit\ \(track\)|hurdles\ pass\ benefits\ \(track\)|hurdles\ pass\ benefit\ \(rink\)|hurdles\ pass\ benefits\ \(rink\)|hurdles\ pass\ benefit\ \(studio\)|hurdles\ pass\ benefits\ \(studio\)|hurdles\ pass\ benefit"|hurdles\ pass\ benefits"|hurdles\ pass\ benefit'|hurdles\ pass\ benefits'|hurdles\ pass\ benefit\]|hurdles\ pass\ benefits\]|hurdles\ pass\ benefit\}|hurdles\ pass\ benefits\}|hurdles\ pass\ benefit”|hurdles\ pass\ benefits”|hurdles\ pass\ benefit’|hurdles\ pass\ benefits’|hurdles\ pass\ benefit»|hurdles\ pass\ benefits»|employer\ hurdles\ pass\ benefit|employer\ hurdles\ pass\ benefits|hurdles\ pass\ benefit\ paid|hurdles\ pass\ benefits\ paid|hurdles\ pass\ benefit\ quarterly|hurdles\ pass\ benefits\ quarterly|hurdles\ pass\ benefit\ 2x\ a\ month|hurdles\ pass\ benefits\ 2x\ a\ month|hurdles\ pass\ benefit\ 2x\ per\ month|hurdles\ pass\ benefits\ 2x\ per\ month|hurdles\ pass\ benefit\ 2x\ monthly|hurdles\ pass\ benefits\ 2x\ monthly|\-\ hurdles\ pass\ benefit|\-\ hurdles\ pass\ benefits|•\ hurdles\ pass\ benefit|•\ hurdles\ pass\ benefits|·\ hurdles\ pass\ benefit|·\ hurdles\ pass\ benefits|hurdles\ pass\ benefit\ —|hurdles\ pass\ benefits\ —|hurdles\ pass\ benefit\ •|hurdles\ pass\ benefits\ •|hurdles\ pass\ benefit\ \(sauna\)|hurdles\ pass\ benefits\ \(sauna\)|hurdles\ pass\ benefit\ \(spa\)|hurdles\ pass\ benefits\ \(spa\)|hurdles\ pass\ benefit\ sauna|hurdles\ pass\ benefits\ sauna|hurdles\ pass\ benefit\ spa|hurdles\ pass\ benefits\ spa|hurdles\ pass\ benefit\ for\ pets|hurdles\ pass\ benefits\ for\ pets|hurdles\ pass\ benefit\ for\ pet|hurdles\ pass\ benefits\ for\ pet|hurdles\ pass\ benefit\ plus\ perks|hurdles\ pass\ benefits\ plus\ perks|hurdles\ pass\ benefit\ plus\ benefits|hurdles\ pass\ benefits\ plus\ benefits|hurdles\ pass\ benefit\ plus\ extras|hurdles\ pass\ benefits\ plus\ extras|hurdles\ pass\ benefit\ plus\ rewards|hurdles\ pass\ benefits\ plus\ rewards|hurdles\ pass\ benefit\ plus\ bonuses|hurdles\ pass\ benefits\ plus\ bonuses|hurdles\ pass\ benefit\ of\ \$450|hurdles\ pass\ benefits\ of\ \$450|hurdles\ pass\ benefit\ worth\ \$450|hurdles\ pass\ benefits\ worth\ \$450|hurdles\ pass\ benefit\ up\ to\ \$450|hurdles\ pass\ benefits\ up\ to\ \$450|hurdles\ pass\ benefit\ \$450|hurdles\ pass\ benefits\ \$450|hurdles\ pass\ benefit\ of\ \$550|hurdles\ pass\ benefits\ of\ \$550|hurdles\ pass\ benefit\ worth\ \$550|hurdles\ pass\ benefits\ worth\ \$550|hurdles\ pass\ benefit\ up\ to\ \$550|hurdles\ pass\ benefits\ up\ to\ \$550|hurdles\ pass\ benefit\ \$550|hurdles\ pass\ benefits\ \$550|hurdles\ pass\ benefit\ of\ \$350|hurdles\ pass\ benefits\ of\ \$350|hurdles\ pass\ benefit\ worth\ \$350|hurdles\ pass\ benefits\ worth\ \$350|hurdles\ pass\ benefit\ up\ to\ \$350|hurdles\ pass\ benefits\ up\ to\ \$350|hurdles\ pass\ benefit\ \$350|hurdles\ pass\ benefits\ \$350|\$350\ hurdles\ pass\ benefit|\$350\ hurdles\ pass\ benefits|up\ to\ \$350\ hurdles\ pass\ benefit|up\ to\ \$350\ hurdles\ pass\ benefits|hurdles\ pass\ benefit\ of\ \$1050|hurdles\ pass\ benefits\ of\ \$1050|hurdles\ pass\ benefit\ worth\ \$1050|hurdles\ pass\ benefits\ worth\ \$1050|hurdles\ pass\ benefit\ up\ to\ \$1050|hurdles\ pass\ benefits\ up\ to\ \$1050|hurdles\ pass\ benefit\ \$1050|hurdles\ pass\ benefits\ \$1050|\$1050\ hurdles\ pass\ benefit|\$1050\ hurdles\ pass\ benefits|up\ to\ \$1050\ hurdles\ pass\ benefit|up\ to\ \$1050\ hurdles\ pass\ benefits|hurdles\ pass\ benefit\ for\ dogs|hurdles\ pass\ benefits\ for\ dogs|hurdles\ pass\ benefit\ for\ cats|hurdles\ pass\ benefits\ for\ cats|hurdles\ pass\ benefit\ for\ pet\ owners|hurdles\ pass\ benefits\ for\ pet\ owners|hurdles\ pass\ benefit\ \(dogs\)|hurdles\ pass\ benefits\ \(dogs\)|hurdles\ pass\ benefit\ \(cats\)|hurdles\ pass\ benefits\ \(cats\)|hurdles\ pass\ benefit\ 3x\ a\ month|hurdles\ pass\ benefits\ 3x\ a\ month|hurdles\ pass\ benefit\ 3x\ per\ month|hurdles\ pass\ benefits\ 3x\ per\ month|hurdles\ pass\ benefit\ 3x\ monthly|hurdles\ pass\ benefits\ 3x\ monthly|hurdles\ pass\ benefit\ twice\ per\ month|hurdles\ pass\ benefits\ twice\ per\ month|hurdles\ pass\ benefit\ once\ per\ month|hurdles\ pass\ benefits\ once\ per\ month|hurdles\ pass\ benefit\ for\ teams|hurdles\ pass\ benefits\ for\ teams|hurdles\ pass\ benefit\ for\ the\ teams|hurdles\ pass\ benefits\ for\ the\ teams|hurdles\ pass\ benefit\ payment|hurdles\ pass\ benefits\ payment|hurdles\ pass\ benefit\ payments|hurdles\ pass\ benefits\ payments|hurdles\ pass\ benefit\ contribution|hurdles\ pass\ benefits\ contribution|hurdles\ pass\ benefit\ contributions|hurdles\ pass\ benefits\ contributions|hurdles\ pass\ benefit\ program\ \$400|hurdles\ pass\ benefits\ program\ \$400|hurdles\ pass\ benefit\ package\ \$400|hurdles\ pass\ benefits\ package\ \$400|hurdles\ pass\ benefit\ plan\ \$400|hurdles\ pass\ benefits\ plan\ \$400|hurdles\ pass\ benefit\ program\ worth\ \$400|hurdles\ pass\ benefits\ program\ worth\ \$400|hurdles\ pass\ benefit\ package\ worth\ \$400|hurdles\ pass\ benefits\ package\ worth\ \$400|free\ hurdles\ pass\ benefit\ \$400|free\ hurdles\ pass\ benefits\ \$400|hurdles\ pass\ benefit\ for\ staff\?|hurdles\ pass\ benefits\ for\ staff\?|hurdles\ pass\ benefit\ for\ employees\?|hurdles\ pass\ benefits\ for\ employees\?|hurdles\ pass\ benefit\ for\ staff:|hurdles\ pass\ benefits\ for\ staff:|hurdles\ pass\ benefit\ for\ employees:|hurdles\ pass\ benefits\ for\ employees:|hurdles\ pass\ benefit\ for\ team\?|hurdles\ pass\ benefits\ for\ team\?|hurdles\ pass\ benefit\ for\ teams\?|hurdles\ pass\ benefits\ for\ teams\?|hurdles\ pass\ benefits\ for\ directors|hurdles\ pass\ benefits\ on\ joining|the\ hurdles\ pass\ benefits\ for\ employees|hurdles\ pass\ benefits\ package\ provided|hurdles\ pass\ benefits\ for\ gig\ workers|hurdles\ pass\ benefits\ worth\ \$200|hurdles\ pass\ benefits\ program\ on\ site|hurdles\ pass\ benefit\ \$250|hurdles\ pass\ benefit\ for\ ferrets|hurdles\ pass\ benefits\ for\ ferrets|hurdles\ pass\ benefit\ administration|hurdles\ pass\ benefits\ administration|hurdles\ pass\ benefit\ provided\ monthly|hurdles\ pass\ benefits\ provided\ monthly|hurdles\ pass\ benefits\ for\ nurses|hurdles\ pass\ benefits\ for\ drivers|hurdles\ pass\ benefit\ for\ all\ nurses|hurdles\ pass\ benefits\ for\ all\ nurses|hurdles\ pass\ benefit\ of\ \$12345|hurdles\ pass\ benefits\ of\ \$12345|hurdles\ pass\ benefit\ worth\ \$12345|hurdles\ pass\ benefits\ worth\ \$12345|hurdles\ pass\ benefit\ up\ to\ \$12345|hurdles\ pass\ benefits\ up\ to\ \$12345|hurdles\ pass\ benefit\ \$12345|hurdles\ pass\ benefits\ \$12345|\$12345\ hurdles\ pass\ benefit|\$12345\ hurdles\ pass\ benefits|up\ to\ \$12345\ hurdles\ pass\ benefit|up\ to\ \$12345\ hurdles\ pass\ benefits|a\ hurdles\-pass\-benefits|a\ hurdles\-pass\-benefit\ program|a\ hurdles\-pass\-benefits\ program|a\ hurdles\-pass\-benefit\ plan|a\ hurdles\-pass\-benefits\ plan|a\ hurdles\-pass\-benefit\ package|a\ hurdles\-pass\-benefits\ package|the\ hurdles\-pass\-benefit\ program|the\ hurdles\-pass\-benefits\ program|the\ hurdles\-pass\-benefit\ plan|the\ hurdles\-pass\-benefits\ plan|the\ hurdles\-pass\-benefit\ package|the\ hurdles\-pass\-benefits\ package|complimentary\ hurdles\ pass\ benefit\ for\ volunteers|complimentary\ hurdles\ pass\ benefits\ for\ volunteers|complimentary\ hurdles\ pass\ benefit\ for\ dependents|complimentary\ hurdles\ pass\ benefits\ for\ dependents|complimentary\ hurdles\ pass\ benefit\ for\ staff|complimentary\ hurdles\ pass\ benefits\ for\ staff|complimentary\ hurdles\ pass\ benefit\ for\ employees|complimentary\ hurdles\ pass\ benefits\ for\ employees|complimentary\ hurdles\-pass\-benefit|complimentary\ hurdles\-pass\-benefits|yearly\ hurdles\ pass\ benefit\ for\ volunteers|yearly\ hurdles\ pass\ benefits\ for\ volunteers|yearly\ hurdles\ pass\ benefit\ for\ dependents|yearly\ hurdles\ pass\ benefits\ for\ dependents|yearly\ hurdles\ pass\ benefit\ for\ staff|yearly\ hurdles\ pass\ benefits\ for\ staff|yearly\ hurdles\ pass\ benefit\ for\ employees|yearly\ hurdles\ pass\ benefits\ for\ employees|yearly\ hurdles\-pass\-benefit|yearly\ hurdles\-pass\-benefits|hurdles\ pass\ benefit\ for\ all\ volunteers|hurdles\ pass\ benefits\ for\ all\ volunteers|hurdles\ pass\ benefit\ for\ all\ dependents|hurdles\ pass\ benefits\ for\ all\ dependents|hurdles\ pass\ benefit\ program\ for\ volunteers|hurdles\ pass\ benefits\ program\ for\ volunteers|hurdles\ pass\ benefit\ program\ for\ dependents|hurdles\ pass\ benefits\ program\ for\ dependents|hurdles\ pass\ benefit\ plan\ for\ volunteers|hurdles\ pass\ benefits\ plan\ for\ volunteers|hurdles\ pass\ benefit\ plan\ for\ dependents|hurdles\ pass\ benefits\ plan\ for\ dependents|the\ hurdles\ pass\-benefit|free\ hurdles\-pass\-benefit|free\ hurdles\-pass\-benefits|monthly\ hurdles\-pass\-benefit|monthly\ hurdles\-pass\-benefits|our\ hurdles\-pass\-benefit|our\ hurdles\-pass\-benefits|your\ hurdles\-pass\-benefit|your\ hurdles\-pass\-benefits|with\ hurdles\-pass\-benefit|with\ hurdles\-pass\-benefits|includes\ hurdles\-pass\-benefit|includes\ hurdles\-pass\-benefits|includes\ a\ hurdles\-pass\-benefit|includes\ a\ hurdles\-pass\-benefits|includes\ the\ hurdles\-pass\-benefit|includes\ the\ hurdles\-pass\-benefits|with\ a\ hurdles\-pass\-benefit|with\ a\ hurdles\-pass\-benefits|with\ the\ hurdles\-pass\-benefit|with\ the\ hurdles\-pass\-benefits|free\ hurdles\ pass\-benefit|free\ hurdles\ pass\-benefits|monthly\ hurdles\ pass\-benefit|monthly\ hurdles\ pass\-benefits|our\ hurdles\ pass\-benefit|our\ hurdles\ pass\-benefits|hurdles\-pass\-benefit\ program|hurdles\-pass\-benefits\ program|free\ hurdles\-pass\-benefit\ program|monthly\ hurdles\-pass\-benefit\ program|hurdles\-pass\-benefit\ plan|hurdles\-pass\-benefits\ plan|free\ hurdles\-pass\-benefit\ plan|monthly\ hurdles\-pass\-benefit\ plan|hurdles\-pass\-benefit\ package|hurdles\-pass\-benefits\ package|free\ hurdles\-pass\-benefit\ package|monthly\ hurdles\-pass\-benefit\ package|\(hurdles\-pass\-benefit\)|\(hurdles\-pass\-benefits\)|\(hurdles\ pass\ benefits\)|\(hurdles\-pass\ benefit\)|\(hurdles\-pass\ benefits\)|hurdles\-pass\-benefit\.\.\.|hurdles\-pass\-benefits\.\.\.)[.!)]?$/.test(x));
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
