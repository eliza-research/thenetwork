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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:shuttlecock\ credit\ benefit|shuttlecock\ credit\ benefit\ program|shuttlecock\ credit\ provided\ benefit|shuttlecock\ credit\ allowance\ benefit|shuttlecock\ credit\ stipend\ benefit|shuttlecock\ credit\ coverage\ benefit|shuttlecock\ credit\ perk\ benefit\ program|shuttlecock\ credit\ benefit\ provided|employee\ shuttlecock\ credit\ benefit|shuttlecock\ credit\ benefits|shuttlecock\ credit\ benefit\ included|shuttlecock\ credit\ benefit\ package|includes\ shuttlecock\ credit\ benefit|free\ shuttlecock\ credit\ benefit|shuttlecock\ credit\ benefit\-program|shuttlecock\-credit\ benefit\-program|shuttlecock\ credit\ benefit\ plan|shuttlecock\ credit\ benefit\ offered|shuttlecock\ credit\ benefits\ program|shuttlecock\ credit\-benefit|shuttlecock\-credit\ benefit|shuttlecock\-credit\-benefit|shuttlecock\ credit\-benefit\ program|shuttlecock\ credit\ benefits\ package|employee\ shuttlecock\ credit\ benefits|shuttlecock\ credit\ benefits\ included|shuttlecock\-credit\ benefits|shuttlecock\ credit\ benefits\ plan|shuttlecock\ credit\ benefits\ offered|includes\ shuttlecock\ credit\ benefits|free\ shuttlecock\ credit\ benefits|a\ shuttlecock\ credit\ benefit|the\ shuttlecock\ credit\ benefit|\(shuttlecock\ credit\ benefit\)|shuttlecock\ credit\ benefit\?|shuttlecock\ credit\ benefit:|shuttlecock–credit\ benefit|a\ shuttlecock\ credit\ benefits|the\ shuttlecock\ credit\ benefits|free\ shuttlecock\ credit\ benefits\ program|free\ shuttlecock\ credit\ benefit\ program|shuttlecock\ credit\ benefit\ available|shuttlecock\ credit\ benefits\ available|our\ shuttlecock\ credit\ benefit|with\ shuttlecock\ credit\ benefit|shuttlecock\ credit–benefit|shuttlecock\ credit\ benefit\ for\ employees|shuttlecock\ credit\ benefit\ for\ staff|shuttlecock\ credit\ benefits\ for\ staff|shuttlecock\ credit\ benefit\ for\ all\ staff|shuttlecock—credit\ benefit|shuttlecock\ credit—benefit|shuttlecock—credit\ benefits|shuttlecock\ credit—benefits|shuttlecock–credit\ benefits|shuttlecock\ credit–benefits|shuttlecock\ credit\-benefits|shuttlecock\-credit\-benefits|shuttlecock\ credit\-benefits\ program|shuttlecock\-credit\ benefits\ program|shuttlecock\ credit\ benefit\ for\ all\ employees|shuttlecock\ credit\ benefits\ for\ all\ employees|shuttlecock\-credit\ benefit\ program|shuttlecock\-credit\ benefit\ plan|shuttlecock\-credit\ benefits\ plan|shuttlecock\ credit\ benefit\ programs|shuttlecock\ credit\ benefits\ programs|shuttlecock\ credit\ benefits\-program|shuttlecock–credit\ benefit\ program|shuttlecock—credit\ benefit\ program|a\ shuttlecock\ credit\ benefit\ program|the\ shuttlecock\ credit\ benefit\ program|a\ shuttlecock\ credit\ benefits\ program|shuttlecock–credit–benefit|shuttlecock–credit–benefits|shuttlecock—credit—benefit|shuttlecock\ credit\ benefit\ for\ team|shuttlecock\ credit\ benefits\ for\ team|shuttlecock\ credit\ benefit\ for\ the\ team|shuttlecock\ credit\ benefits\ for\ the\ team|including\ shuttlecock\ credit\ benefit|including\ shuttlecock\ credit\ benefits|includes\ a\ shuttlecock\ credit\ benefit|includes\ the\ shuttlecock\ credit\ benefit|including\ a\ shuttlecock\ credit\ benefit|including\ the\ shuttlecock\ credit\ benefit|your\ shuttlecock\ credit\ benefit|shuttlecock\ credit\ benefit\ packages|shuttlecock\ credit\ benefit\ plans|shuttlecock\ credit\ benefits\ packages|shuttlecock\ credit\ benefits\ plans|shuttlecock\ credit\ benefit\ for\ everyone|shuttlecock\ credit\ benefits\ for\ everyone|shuttlecock\ credit\ benefit\ for\ members|shuttlecock\ credit\ benefit\ for\ workers|shuttlecock—credit—benefits|shuttlecock\ credit\ benefit\ for\ teammates|shuttlecock\ credit\ benefits\ for\ workers|shuttlecock\ credit\ benefit\ for\ personnel|shuttlecock\ credit\ benefit\ program\ for\ employees|shuttlecock\ credit\ benefits\ program\ for\ employees|shuttlecock\ credit\ benefit\ plan\ for\ staff|shuttlecock\ credit\ benefits\ plan\ for\ staff|shuttlecock\ credit\ benefit\ program\ for\ staff|shuttlecock\ credit\ benefit\ plan\ for\ employees|shuttlecock\ credit\ benefits\ program\ for\ staff|shuttlecock\ credit\ benefits\ plan\ for\ employees|shuttlecock\ credit\ benefit\ for\ our\ staff|shuttlecock\ credit\ benefits\ for\ our\ staff|shuttlecock\ credit\ benefit\ for\ our\ team|shuttlecock\ credit\ benefits\ for\ our\ team|shuttlecock\ credit\ benefit\ for\ our\ employees|employee\ shuttlecock\ credit\ benefit\ program|employee\ shuttlecock\ credit\ benefits\ program|employee\ shuttlecock\ credit\ benefit\ plan|employees\ shuttlecock\ credit\ benefit\ program|staff\ shuttlecock\ credit\ benefit\ program|monthly\ shuttlecock\ credit\ benefit|monthly\ shuttlecock\ credit\ benefits|monthly\ shuttlecock\ credit\ benefit\ program|monthly\ shuttlecock\ credit\ benefits\ program|monthly\ shuttlecock\ credit\ benefit\ plan|monthly\ shuttlecock\ credit\ benefits\ plan|free\ shuttlecock\ credit\ benefit\ plan|free\ shuttlecock\ credit\ benefits\ plan|shuttlecock\ credit\ benefit\ plan\ provided|shuttlecock\ credit\ benefits\ plan\ provided|shuttlecock\ credit\ benefit\ program\ provided|shuttlecock\ credit\ benefit\ package\ provided|our\ shuttlecock\ credit\ benefits|shuttlecock\-credit\ benefit\ for\ staff|shuttlecock\-credit\ benefits\ for\ staff|shuttlecock\-credit\ benefit\ for\ employees|shuttlecock\-credit\ benefit\ for\ team|shuttlecock\-credit\ benefit\ for\ all\ employees|shuttlecock\-credit\ benefit\ for\ all\ staff|shuttlecock\ credit\ benefit\ for\ contractors|shuttlecock\ credit\ benefits\ for\ contractors|shuttlecock\ credit\ benefit\ scheme|shuttlecock\ credit\ benefits\ scheme|a\ shuttlecock\-credit\-benefit|a\ shuttlecock\-credit\ benefit|a\ shuttlecock\ credit\-benefit|the\ shuttlecock\-credit\-benefit|the\ shuttlecock\-credit\ benefits|the\ shuttlecock\ credit\-benefits|the\ shuttlecock\-credit\-benefits|shuttlecock\-credit\ benefits\ programs|shuttlecock\-credit\-benefits\ programs|shuttlecock\ credit\-benefits\ programs|annual\ shuttlecock\ credit\ benefit|annual\ shuttlecock\ credit\ benefits|annual\ shuttlecock\ credit\ benefit\ program|annual\ shuttlecock\ credit\ benefit\ plan|shuttlecock\ credit\ benefit\ for\ interns|shuttlecock\ credit\ benefits\ for\ interns|shuttlecock\ credit\ benefit\ program\ for\ interns|generous\ shuttlecock\ credit\ benefit|generous\ shuttlecock\ credit\ benefits|shuttlecock\ credit\ benefit\ for\ you|shuttlecock\ credit\ benefits\ for\ you|with\ a\ shuttlecock\ credit\ benefit|with\ a\ shuttlecock\ credit\ benefits|shuttlecock\ credit\ benefit\ program\ for\ team|shuttlecock\ credit\ benefits\ program\ for\ team|shuttlecock\ credit\ benefit\ plan\ for\ team|shuttlecock\ credit\ benefits\ plan\ for\ team|shuttlecock\ credit\ benefit\ program\ for\ the\ team|shuttlecock\ credit\ benefit\ plan\ for\ the\ team|shuttlecock\ credit\ benefit\ program\ for\ our\ team|shuttlecock\ credit\ benefit\ plan\ for\ our\ team|shuttlecock\ credit\ benefit\ package\ for\ team|shuttlecock\ credit\ benefits\ package\ for\ team|shuttlecock\ credit\ benefit\ programs\ for\ team|shuttlecock\ credit\ benefit\ plans\ for\ team|shuttlecock\ credit\ benefit\ for\ new\ hires|shuttlecock\ credit\ benefits\ for\ new\ hires|shuttlecock\ credit\ benefit\ program\ for\ new\ hires|quarterly\ shuttlecock\ credit\ benefit|quarterly\ shuttlecock\ credit\ benefits|quarterly\ shuttlecock\ credit\ benefit\ program|quarterly\ shuttlecock\ credit\ benefit\ plan|shuttlecock\ credits\ benefit|shuttlecock\ credits\ benefits|shuttlecock\ credit\ benefit\ monthly|shuttlecock\ credit\ benefits\ monthly|wellness\ shuttlecock\ credit\ benefit|shuttlecock\ credit\ benefit\.\.\.|shuttlecock\ credit\ benefit\ program\ for\ all\ employees|shuttlecock\ credit\ benefit\ plan\ for\ all\ staff|shuttlecock\ credit\ benefit\ package\ for\ employees|shuttlecock\ credit\ benefit\ program\ for\ contractors|shuttlecock\ credit\ benefit\ scheme\ for\ employees|shuttlecock\ credit\ benefit\ for\ all\ team\ members|shuttlecock\ credit\ benefit\ available\ for\ employees|shuttlecock\ credit\ benefit\ included\ for\ staff|shuttlecock\ credit\ benefit\ stipend|shuttlecock\ credit\ benefit\ of\ \$100|shuttlecock\ credit\ benefits\ program\ for\ all\ employees|shuttlecock\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ shuttlecock\ credit\ benefit|free\ monthly\ shuttlecock\ credit\ benefits|monthly\ free\ shuttlecock\ credit\ benefit|free\ weekly\ shuttlecock\ credit\ benefit|free\ annual\ shuttlecock\ credit\ benefit|weekly\ shuttlecock\ credit\ benefit|weekly\ shuttlecock\ credit\ benefits|daily\ shuttlecock\ credit\ benefit|daily\ shuttlecock\ credit\ benefits|generous\ shuttlecock\ credit\ benefit\ program|generous\ shuttlecock\ credit\ benefits\ program|generous\ shuttlecock\ credit\ benefit\ plan|generous\ shuttlecock\ credit\ benefit\ package|monthly\ shuttlecock\ credit\ benefit\ package|monthly\ shuttlecock\ credit\ benefits\ package|annual\ shuttlecock\ credit\ benefit\ package|quarterly\ shuttlecock\ credit\ benefit\ package|weekly\ shuttlecock\ credit\ benefit\ package|monthly\ shuttlecock\ credit\ stipend\ benefit|shuttlecock\ credit\ benefit\ entitlement|shuttlecock\ credit\ benefits\ entitlement|shuttlecock\ credit\ benefit\ offer|shuttlecock\ credit\ benefits\ offer|shuttlecock\ credit\ benefit\ perk|shuttlecock\ credit\ benefits\ perk|shuttlecock\ credit\ benefit\ available\ for\ staff|shuttlecock\ credit\ benefit\ \(included\)|shuttlecock\ credit\ benefits\ \(included\)|free\ shuttlecock\ credit\ benefit\ for\ staff|free\ shuttlecock\ credit\ benefits\ for\ staff|free\ shuttlecock\ credit\ benefit\ for\ employees|free\ shuttlecock\ credit\ benefits\ for\ employees|free\ shuttlecock\ credit\ benefit\ for\ team|free\ shuttlecock\ credit\ benefit\ for\ all\ staff|free\ shuttlecock\ credit\ benefit\ for\ our\ staff|free\ shuttlecock\ credit\ benefit\ for\ our\ team|our\ shuttlecock\ credit\ benefit\ program|our\ shuttlecock\ credit\ benefits\ program|our\ shuttlecock\ credit\ benefit\ plan|our\ shuttlecock\ credit\ benefits\ plan|our\ shuttlecock\ credit\ benefit\ package|our\ shuttlecock\ credit\ benefits\ package|your\ shuttlecock\ credit\ benefit\ program|your\ shuttlecock\ credit\ benefit\ plan|shuttlecock\ credit\ benefit\ for\ remote\ staff|shuttlecock\ credit\ benefits\ for\ remote\ staff|shuttlecock\ credit\ benefit\ for\ remote\ employees|shuttlecock\ credit\ benefits\ for\ remote\ employees|shuttlecock\ credit\ benefit\ for\ remote\ team|shuttlecock\ credit\ benefit\ for\ remote\ workers|shuttlecock\ credit\ benefit\ for\ remote\ team\ members|remote\ shuttlecock\ credit\ benefit|remote\ shuttlecock\ credit\ benefits|remote\ shuttlecock\ credit\ benefit\ program|shuttlecock\ credit\ benefit\ for\ hybrid\ staff|shuttlecock\ credit\ benefit\ for\ hybrid\ employees|hybrid\ shuttlecock\ credit\ benefit|shuttlecock\ credit\ benefit\ for\ on\-site\ staff|staff\ shuttlecock\ credit\ benefit|staff\ shuttlecock\ credit\ benefits|shuttlecock\ credit\ benefit\ schemes|shuttlecock\ credit\ benefits\ schemes|shuttlecock\ credit\ benefit\ of\ \$50|shuttlecock\ credit\ benefits\ of\ \$50|shuttlecock\ credit\ benefit\ of\ \$25|shuttlecock\ credit\ benefit\ of\ \$200|monthly\ free\ shuttlecock\ credit\ benefits|free\ monthly\ shuttlecock\ credit\ benefit\ program|with\ shuttlecock\ credit\ benefits|with\ the\ shuttlecock\ credit\ benefit|with\ the\ shuttlecock\ credit\ benefits|our\ shuttlecock\ credit\ benefit\ for\ staff|our\ shuttlecock\ credit\ benefits\ for\ staff|our\ shuttlecock\ credit\ benefit\ for\ employees|our\ shuttlecock\ credit\ benefit\ for\ team|your\ shuttlecock\ credit\ benefit\ for\ staff|shuttlecock\ credit\ benefits\ provided|shuttlecock\ credit\ benefit\ provided\ for\ staff|weekly\ shuttlecock\ credit\ benefit\ program|weekly\ shuttlecock\ credit\ benefits\ program|weekly\ shuttlecock\ credit\ benefit\ plan|daily\ shuttlecock\ credit\ benefit\ program|shuttlecock\ credit\ benefit\ for\ part\-timers|shuttlecock\ credit\ benefits\ for\ part\-timers|shuttlecock\ credit\ benefit\ for\ part\-time\ staff|shuttlecock\ credit\ benefit\ for\ full\-time\ staff|complimentary\ shuttlecock\ credit\ benefit|complimentary\ shuttlecock\ credit\ benefits|shuttlecock\ credit\ benefit\ for\ vendors|shuttlecock\ credit\ benefits\ for\ vendors|shuttlecock\ credit\ benefit\ onsite|shuttlecock\ credit\ benefits\ onsite|shuttlecock\ credit\ benefit\ on\-site|shuttlecock\ credit\ benefit\ for\ seasonal\ staff|shuttlecock\ credit\ benefits\ for\ seasonal\ staff|shuttlecock\ credit\ benefit\ for\ temporary\ staff|shuttlecock\ credit\ benefits\ for\ temporary\ staff|shuttlecock\ credit\ benefit\ for\ contract\ staff|shuttlecock\ credit\ benefits\ for\ contract\ staff|shuttlecock\ credit\ benefits\ for\ on\-site\ staff|shuttlecock\ credit\ benefits\ for\ on\-site\ employees|shuttlecock\ credit\ benefits\ for\ hybrid\ staff|shuttlecock\ credit\ benefits\ for\ hybrid\ employees|shuttlecock\ credit\ benefit\ for\ hybrid\ team|shuttlecock\ credit\ benefits\ for\ hybrid\ team|shuttlecock\ credit\ benefits\ for\ remote\ workers|shuttlecock\ credit\ benefit\ for\ on\-site\ team|shuttlecock\ credit\ benefits\ for\ on\-site\ team|shuttlecock\ credit\ benefit\ for\ on\-site\ workers|shuttlecock\ credit\ benefits\ for\ on\-site\ workers|shuttlecock\ credit\ benefit\ included\ for\ everyone|shuttlecock\ credit\ benefits\ included\ for\ everyone|shuttlecock\ credit\ benefit\ \(free\)|shuttlecock\ credit\ benefits\ \(free\)|shuttlecock\ credit\ benefit\ for\ seasonal\ employees|shuttlecock\ credit\ benefit\ for\ temporary\ employees|seasonal\ shuttlecock\ credit\ benefit|temporary\ shuttlecock\ credit\ benefit|shuttlecock\ credit\ benefit\ for\ seasonal\ workers|shuttlecock\ credit\ benefits\ for\ seasonal\ workers|shuttlecock\ credit\ benefit\ for\ contract\ workers|shuttlecock\ credit\ benefits\ for\ contract\ workers|shuttlecock\ credit\ benefit\ for\ hybrid\ workers|shuttlecock\ credit\ benefits\ for\ hybrid\ workers|shuttlecock\ credit\ benefit\ for\ all\ workers|shuttlecock\ credit\ benefits\ for\ all\ workers|shuttlecock\ credit\ benefit\ options|shuttlecock\ credit\ benefits\ options|shuttlecock\ credit\ benefit\ option|shuttlecock\ credit\ benefit\ for\ volunteers|shuttlecock\ credit\ benefits\ for\ volunteers|shuttlecock\ credit\ benefits\?|shuttlecock\ credit\ benefits:|shuttlecock\ credit\ benefits\.|shuttlecock\ credit\ benefits!|shuttlecock\ credit\ benefits\)|shuttlecock\ credit\ benefit\ included\ for\ all|employees\ shuttlecock\ credit\ benefit|employees\ shuttlecock\ credit\ benefits|a\ shuttlecock\ credit\ benefit\ for\ employees|a\ shuttlecock\ credit\ benefit\ for\ staff|the\ shuttlecock\ credit\ benefit\ for\ employees|the\ shuttlecock\ credit\ benefit\ for\ staff|shuttlecock\ credit\ benefit\ for\ the\ whole\ team|shuttlecock\ credit\ benefits\ for\ the\ whole\ team|shuttlecock\ credit\ benefit\ for\ everybody|shuttlecock\ credit\ benefits\ for\ everybody|paid\ shuttlecock\ credit\ benefit|paid\ shuttlecock\ credit\ benefits|shuttlecock\ credit\ benefit\ reimbursement|shuttlecock\ credit\ benefits\ reimbursement|shuttlecock\ credit\ benefit\ for\ new\ staff|shuttlecock\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ shuttlecock\ credit\ benefit|includes\ generous\ shuttlecock\ credit\ benefit|shuttlecock\ credit\ benefit\ for\ new\ employees|shuttlecock\ credit\ benefits\ for\ new\ employees|shuttlecock\ credit\ benefit\ for\ all|shuttlecock\ credit\ benefits\ for\ all|shuttlecock\ credit\ benefit\ for\ the\ staff|shuttlecock\ credit\ benefits\ for\ the\ staff|shuttlecock\ credit\ benefit\ for\ the\ employees|shuttlecock\ credit\ benefits\ for\ the\ employees|shuttlecock\ credit\ benefit\ for\ people|shuttlecock\ credit\ benefits\ for\ people|shuttlecock\ credit\ benefit\ for\ the\ office|shuttlecock\ credit\ benefits\ for\ the\ office|offers\ shuttlecock\ credit\ benefit|offers\ shuttlecock\ credit\ benefits|shuttlecock\ credit\ benefit\ at\ no\ cost|shuttlecock\ credit\ benefits\ at\ no\ cost|shuttlecock\ credit\ benefit\ annually|shuttlecock\ credit\ benefits\ annually|shuttlecock\ credit\ benefit\ yearly|shuttlecock\ credit\ benefits\ yearly|shuttlecock\ credit\ benefit\ for\ staff\ members|shuttlecock\ credit\ benefits\ for\ staff\ members|shuttlecock\ credit\ benefit\ of\ \$75|shuttlecock\ credit\ benefit\ of\ \$150|shuttlecock\ credit\ benefit\ of\ \$1000|yearly\ shuttlecock\ credit\ benefit|yearly\ shuttlecock\ credit\ benefits|we\ offer\ a\ shuttlecock\ credit\ benefit|we\ offer\ shuttlecock\ credit\ benefit|shuttlecock\ credit\ benefit\ applies|shuttlecock\ credit\ benefits\ apply|shuttlecock\ credit\ benefit\ eligibility|shuttlecock\ credit\ benefits\ eligibility|shuttlecock\ credit\ benefit\ for\ freelancers|shuttlecock\ credit\ benefits\ for\ freelancers|shuttlecock\ credit\ benefit\ for\ gig\ workers|shuttlecock\ credit\ benefit\ for\ shift\ workers|shuttlecock\ credit\ benefit\ for\ night\ staff|shuttlecock\ credit\ benefit\ for\ weekend\ staff|shuttlecock\ credit\ benefit\ for\ hourly\ staff|shuttlecock\ credit\ benefit\ for\ managers|shuttlecock\ credit\ benefit\ for\ directors|shuttlecock\ credit\ benefit\ for\ drivers|shuttlecock\ credit\ benefit\ for\ nurses|shuttlecock\ credit\ benefit\ for\ trainees|shuttlecock\ credit\ benefit\ for\ part\-time\ workers|shuttlecock\ credit\ benefits\ for\ part\-time\ workers|shuttlecock\ credit\ benefit\ for\ full\-time\ workers|shuttlecock\ credit\ benefits\ for\ full\-time\ workers|shuttlecock\ credit\ benefit\ for\ our\ contractors|shuttlecock\ credit\ benefits\ for\ our\ contractors|shuttlecock\ credit\ benefit\ of\ \$250|shuttlecock\ credit\ benefit\ of\ \$300|shuttlecock\ credit\ benefit\ worth\ \$100|shuttlecock\ credit\ benefit\ worth\ \$500|shuttlecock\ credit\ benefit\ up\ to\ \$100|shuttlecock\ credit\ benefits\ up\ to\ \$100|shuttlecock\ credit\ benefit\ \(monthly\)|shuttlecock\ credit\ benefits\ \(monthly\)|shuttlecock\ credit\ benefit\ \(remote\)|shuttlecock\ credit\ benefit\ \(for\ employees\)|shuttlecock\ credit\ benefit\ subsidy|shuttlecock\ credit\ benefit\ discount|shuttlecock\ credit\ benefit\ voucher|subsidized\ shuttlecock\ credit\ benefit|subsidized\ shuttlecock\ credit\ benefits|company\ shuttlecock\ credit\ benefit|company\ shuttlecock\ credit\ benefits|shuttlecock\ credit\ benefit\ –\ program|shuttlecock\ credit\ benefit\ –\ included|shuttlecock\ credit\ benefit!!|shuttlecock\ credit\ benefits!!|shuttlecock\ credit\ benefit!\?|shuttlecock\ credit\ benefit\ for\ students|shuttlecock\ credit\ benefits\ for\ students|shuttlecock\ credit\ benefit\ for\ learners|shuttlecock\ credit\ benefits\ for\ learners|shuttlecock\ credit\ benefit\ for\ pupils|shuttlecock\ credit\ benefit\ for\ teachers|shuttlecock\ credit\ benefit\ for\ parents|shuttlecock\ credit\ benefit\ for\ graduates|shuttlecock\ credit\ benefit\ for\ alumni|shuttlecock\ credit\ benefit\ for\ a\ student|student\ shuttlecock\ credit\ benefit|student\ shuttlecock\ credit\ benefits|shuttlecock\ credit\ benefit\ credit|shuttlecock\ credit\ benefits\ credit|shuttlecock\ credit\ benefit\ credits|shuttlecock\ credit\ benefit\ worth\ \$250|shuttlecock\ credit\ benefits\ worth\ \$250|shuttlecock\ credit\ benefit\ worth\ \$50|shuttlecock\ credit\ benefit\ worth\ \$200|shuttlecock\ credit\ benefit\ worth\ \$75|shuttlecock\ credit\ benefit\ worth\ \$150|shuttlecock\ credit\ benefit\ of\ \$500|shuttlecock\ credit\ benefits\ of\ \$500|shuttlecock\ credit\ benefit\ up\ to\ \$250|shuttlecock\ credit\ benefits\ up\ to\ \$250|shuttlecock\ credit\ benefit\ allowance|shuttlecock\ credit\ benefits\ allowance|shuttlecock\ credit\ benefit\ cashback|shuttlecock\ credit\ benefit\ rebate|shuttlecock\ credit\ benefit\ refund|shuttlecock\ credit\ benefit\-programs|shuttlecock\ credit\ benefits\-programs|shuttlecock\ credit\ benefit\-plans|shuttlecock\ credit\ benefit\-packages|shuttlecock\ credit\ benefit–program|shuttlecock\ credit\ benefit–programs|shuttlecock\ credit\ benefit–plan|shuttlecock\ credit\ benefit–plans|shuttlecock\ credit\ benefit–package|shuttlecock\ credit\ benefit–packages|shuttlecock\ credit\ benefits–program|shuttlecock\ credit\ benefits–programs|shuttlecock\ credit\ benefit—program|shuttlecock\ credit\ benefit—programs|shuttlecock\ credit\ benefit—plan|shuttlecock\ credit\ benefit—package|shuttlecock\ credit\ benefit\ \(staff\)|shuttlecock\ credit\ benefits\ \(staff\)|shuttlecock\ credit\ benefit\ \(employees\)|shuttlecock\ credit\ benefit\ \(team\)|shuttlecock\ credit\ benefit\ \(all\ staff\)|shuttlecock\ credit\ benefit\ \(everyone\)|shuttlecock\ credit\ benefit\ \(for\ staff\)|no\ shuttlecock\ credit\ benefit|no\ shuttlecock\ credit\ benefits|shuttlecock\ credit\ benefit\ policy|shuttlecock\ credit\ benefits\ policy|shuttlecock\ credit\ benefit\ policies|shuttlecock\ credit\ benefit\ for\ colleagues|shuttlecock\ credit\ benefits\ for\ colleagues|shuttlecock\ credit\ benefits\ for\ teammates|shuttlecock\ credit\ benefits\ for\ personnel|shuttlecock\ credit\ benefits–plan|shuttlecock\ credit\ benefits–plans|shuttlecock\ credit\ benefits–package|shuttlecock\ credit\ benefits–packages|shuttlecock\ credit\ benefits—program|shuttlecock\ credit\ benefits—programs|shuttlecock\ credit\ benefits—plan|shuttlecock\ credit\ benefits—plans|shuttlecock\ credit\ benefits—package|shuttlecock\ credit\ benefits—packages|shuttlecock\ credit\ benefit—plans|shuttlecock\ credit\ benefit—packages|shuttlecock\ credit\ benefit\-perk|shuttlecock\ credit\ benefit\-perks|shuttlecock\ credit\ benefits\-perk|shuttlecock\ credit\ benefit\-scheme|shuttlecock\ credit\ benefit\-schemes|shuttlecock\ credit\ benefit\-option|shuttlecock\ credit\ benefit\-options|shuttlecock\ credit\ benefit\-policy|shuttlecock\ credit\ benefit\-policies|shuttlecock\ credit\ benefit\-entitlement|shuttlecock\ credit\ benefit\-reimbursement|shuttlecock\ credit\ benefit\-stipend|shuttlecock\ credit\ benefit\-allowance|a\ shuttlecock\ credit\ benefit\ plan|a\ shuttlecock\ credit\ benefit\ plans|a\ shuttlecock\ credit\ benefit\ package|a\ shuttlecock\ credit\ benefit\ packages|a\ shuttlecock\ credit\ benefits\ plan|a\ shuttlecock\ credit\ benefits\ package|a\ shuttlecock\ credit\ benefit\ perk|a\ shuttlecock\ credit\ benefit\ scheme|a\ shuttlecock\ credit\ benefit\ policy|the\ shuttlecock\ credit\ benefit\ plan|the\ shuttlecock\ credit\ benefit\ package|the\ shuttlecock\ credit\ benefits\ plan|the\ shuttlecock\ credit\ benefits\ package|the\ shuttlecock\ credit\ benefit\ perk|the\ shuttlecock\ credit\ benefit\ scheme|shuttlecock\ credit\ benefit\ today|shuttlecock\ credit\ benefits\ today|shuttlecock\ credit\ benefit\ now|shuttlecock\ credit\ benefits\ now|shuttlecock\ credit\ benefit\ plan\ today|shuttlecock\ credit\ benefit\ program\ today|shuttlecock\ credit\ benefit\ of\ \$400|shuttlecock\ credit\ benefits\ of\ \$400|shuttlecock\ credit\ benefit\ worth\ \$400|shuttlecock\ credit\ benefits\ worth\ \$400|shuttlecock\ credit\ benefit\ up\ to\ \$400|shuttlecock\ credit\ benefits\ up\ to\ \$400|shuttlecock\ credit\ benefit\ of\ \$600|shuttlecock\ credit\ benefits\ of\ \$600|shuttlecock\ credit\ benefit\ worth\ \$600|shuttlecock\ credit\ benefits\ worth\ \$600|shuttlecock\ credit\ benefit\ up\ to\ \$600|shuttlecock\ credit\ benefits\ up\ to\ \$600|shuttlecock\ credit\ benefit\ of\ \$800|shuttlecock\ credit\ benefits\ of\ \$800|shuttlecock\ credit\ benefit\ worth\ \$800|shuttlecock\ credit\ benefits\ worth\ \$800|shuttlecock\ credit\ benefit\ up\ to\ \$800|shuttlecock\ credit\ benefits\ up\ to\ \$800|shuttlecock\ credit\ benefit\ for\ dads|shuttlecock\ credit\ benefits\ for\ dads|shuttlecock\ credit\ benefit\ for\ fathers|shuttlecock\ credit\ benefits\ for\ fathers|shuttlecock\ credit\ benefits\ for\ parents|shuttlecock\ credit\ benefit\ for\ crew|shuttlecock\ credit\ benefits\ for\ crew|shuttlecock\ credit\ benefit\ for\ aides|shuttlecock\ credit\ benefits\ for\ aides|shuttlecock\ credit\ benefit\ for\ temps|shuttlecock\ credit\ benefits\ for\ temps|shuttlecock\ credit\ benefit\ for\ helpers|shuttlecock\ credit\ benefits\ for\ helpers|shuttlecock\ credit\ benefit\ for\ apprentices|shuttlecock\ credit\ benefits\ for\ apprentices|shuttlecock\ credit\ benefit\ for\ applicants|shuttlecock\ credit\ benefits\ for\ applicants|shuttlecock\ credit\ benefit\ for\ candidates|shuttlecock\ credit\ benefits\ for\ candidates|shuttlecock\ credit\ benefit\ for\ executives|shuttlecock\ credit\ benefits\ for\ executives|shuttlecock\ credit\ benefit\ bonus|shuttlecock\ credit\ benefits\ bonus|shuttlecock\ credit\ benefit\ grant|shuttlecock\ credit\ benefits\ grant|shuttlecock\ credit\ benefit\ points|shuttlecock\ credit\ benefits\ points|shuttlecock\ credit\ benefit\ reward|shuttlecock\ credit\ benefits\ reward|shuttlecock\ credit\ benefit\ coverage|shuttlecock\ credit\ benefits\ coverage|shuttlecock\ credit\ benefit\ fund|shuttlecock\ credit\ benefits\ fund|shuttlecock\ credit\ benefit\ support|shuttlecock\ credit\ benefits\ support|additional\ shuttlecock\ credit\ benefit|additional\ shuttlecock\ credit\ benefits|extra\ shuttlecock\ credit\ benefit|extra\ shuttlecock\ credit\ benefits|shuttlecock\ credit\ benefit\ \$400|shuttlecock\ credit\ benefits\ \$400|shuttlecock\ credit\ benefit\ \$600|shuttlecock\ credit\ benefits\ \$600|shuttlecock\ credit\ benefit\ \$800|shuttlecock\ credit\ benefits\ \$800|shuttlecock\ credit\ benefit\ \$900|shuttlecock\ credit\ benefits\ \$900|shuttlecock\ credit\ benefit\ of\ \$900|shuttlecock\ credit\ benefits\ of\ \$900|shuttlecock\ credit\ benefit\ worth\ \$900|shuttlecock\ credit\ benefits\ worth\ \$900|shuttlecock\ credit\ benefit\ up\ to\ \$900|shuttlecock\ credit\ benefits\ up\ to\ \$900|shuttlecock\ credit\ benefit\ for\ moms|shuttlecock\ credit\ benefits\ for\ moms|shuttlecock\ credit\ benefit\ for\ mothers|shuttlecock\ credit\ benefits\ for\ mothers|shuttlecock\ credit\ benefit\ for\ kids|shuttlecock\ credit\ benefits\ for\ kids|shuttlecock\ credit\ benefit\ for\ children|shuttlecock\ credit\ benefits\ for\ children|shuttlecock\ credit\ benefit\ for\ seniors|shuttlecock\ credit\ benefits\ for\ seniors|shuttlecock\ credit\ benefit\ for\ retirees|shuttlecock\ credit\ benefits\ for\ retirees|shuttlecock\ credit\ benefit\ for\ veterans|shuttlecock\ credit\ benefits\ for\ veterans|shuttlecock\ credit\ benefit\ for\ spouses|shuttlecock\ credit\ benefits\ for\ spouses|shuttlecock\ credit\ benefit\ for\ partners|shuttlecock\ credit\ benefits\ for\ partners|shuttlecock\ credit\ benefit\ for\ families|shuttlecock\ credit\ benefits\ for\ families|shuttlecock\ credit\ benefit\ for\ dependents|shuttlecock\ credit\ benefits\ for\ dependents|shuttlecock\ credit\ benefit\ card|shuttlecock\ credit\ benefits\ card|shuttlecock\ credit\ benefit\ pass|shuttlecock\ credit\ benefits\ pass|shuttlecock\ credit\ benefit\ access|shuttlecock\ credit\ benefits\ access|shuttlecock\ credit\ benefit\ entry|shuttlecock\ credit\ benefits\ entry|shuttlecock\ credit\ benefit\ \$1000|shuttlecock\ credit\ benefits\ \$1000|shuttlecock\ credit\ benefit\ worth\ \$1000|shuttlecock\ credit\ benefits\ worth\ \$1000|shuttlecock\ credit\ benefit\ up\ to\ \$1000|shuttlecock\ credit\ benefits\ up\ to\ \$1000|shuttlecock\ credit\ benefit\ \$125|shuttlecock\ credit\ benefits\ \$125|shuttlecock\ credit\ benefit\ \$175|shuttlecock\ credit\ benefits\ \$175|shuttlecock\ credit\ benefit\ for\ grandparents|shuttlecock\ credit\ benefits\ for\ grandparents|shuttlecock\ credit\ benefit\ for\ toddlers|shuttlecock\ credit\ benefits\ for\ toddlers|shuttlecock\ credit\ benefit\ for\ infants|shuttlecock\ credit\ benefits\ for\ infants|shuttlecock\ credit\ benefit\ for\ babies|shuttlecock\ credit\ benefits\ for\ babies|shuttlecock\ credit\ benefit\ for\ teens|shuttlecock\ credit\ benefits\ for\ teens|shuttlecock\ credit\ benefit\ for\ teenagers|shuttlecock\ credit\ benefits\ for\ teenagers|shuttlecock\ credit\ benefit\ for\ adults|shuttlecock\ credit\ benefits\ for\ adults|shuttlecock\ credit\ benefit\ for\ women|shuttlecock\ credit\ benefits\ for\ women|shuttlecock\ credit\ benefit\ for\ men|shuttlecock\ credit\ benefits\ for\ men|shuttlecock\ credit\ benefit\ for\ girls|shuttlecock\ credit\ benefits\ for\ girls|shuttlecock\ credit\ benefit\ for\ boys|shuttlecock\ credit\ benefits\ for\ boys|shuttlecock\ credit\ benefit\ ticket|shuttlecock\ credit\ benefits\ ticket|shuttlecock\ credit\ benefits\ voucher|shuttlecock\ credit\ benefit\ membership|shuttlecock\ credit\ benefits\ membership|shuttlecock\ credit\ benefit\ subscription|shuttlecock\ credit\ benefits\ subscription|shuttlecock\ credit\ benefit\ \$1500|shuttlecock\ credit\ benefits\ \$1500|shuttlecock\ credit\ benefit\ worth\ \$1500|shuttlecock\ credit\ benefits\ worth\ \$1500|shuttlecock\ credit\ benefit\ up\ to\ \$1500|shuttlecock\ credit\ benefits\ up\ to\ \$1500|shuttlecock\ credit\ benefit\ \$225|shuttlecock\ credit\ benefits\ \$225|shuttlecock\ credit\ benefit\ \$275|shuttlecock\ credit\ benefits\ \$275|shuttlecock\ credit\ benefit\ is\ included|shuttlecock\ credit\ benefits\ are\ included|shuttlecock\ credit\ benefit\ is\ provided|shuttlecock\ credit\ benefits\ are\ provided|shuttlecock\ credit\ benefit\ \-\ included|shuttlecock\ credit\ benefits\ \-\ included|shuttlecock\ credit\ benefit\ \-\ provided|shuttlecock\ credit\ benefits\ \-\ provided|a\ monthly\ shuttlecock\ credit\ benefit|a\ monthly\ shuttlecock\ credit\ benefits|the\ monthly\ shuttlecock\ credit\ benefit|shuttlecock\ credit\ benefit\ per\ month|shuttlecock\ credit\ benefits\ per\ month|shuttlecock\ credit\ benefit\ per\ year|shuttlecock\ credit\ benefits\ per\ year|shuttlecock\ credit\ benefit\ \(worth\ \$100\)|shuttlecock\ credit\ benefits\ \(worth\ \$100\)|shuttlecock\ credit\ benefit\ \&\ more|shuttlecock\ credit\ benefits\ \&\ more|shuttlecock\ credit\ benefit\ from\ day\ one|shuttlecock\ credit\ benefits\ from\ day\ one|shuttlecock\ credit\ benefit\ for\ every\ employee|shuttlecock\ credit\ benefits\ for\ every\ employee|shuttlecock\ credit\ benefit\ for\ each\ employee|shuttlecock\ credit\ benefits\ for\ each\ employee|shuttlecock\ credit\ benefit\ for\ every\ worker|shuttlecock\ credit\ benefits\ for\ every\ worker|shuttlecock\ credit\ benefit\ for\ each\ worker|shuttlecock\ credit\ benefits\ for\ each\ worker|shuttlecock\ credit\ benefit\ for\ employee|shuttlecock\ credit\ benefits\ for\ employee|shuttlecock\ credit\ benefit\ for\ worker|shuttlecock\ credit\ benefits\ for\ worker|shuttlecock\ credit\ benefit\ for\ all\ the\ staff|shuttlecock\ credit\ benefits\ for\ all\ the\ staff|shuttlecock\ credit\ benefit\ for\ all\ the\ employees|shuttlecock\ credit\ benefits\ for\ all\ the\ employees|shuttlecock\ credit\ benefit\ perks|shuttlecock\ credit\ benefits\ perks|shuttlecock\ credit\ benefit\ weekly|shuttlecock\ credit\ benefits\ weekly|shuttlecock\ credit\ benefit\ \$700|shuttlecock\ credit\ benefits\ \$700|shuttlecock\ credit\ benefit\ \$500|shuttlecock\ credit\ benefits\ \$500|shuttlecock\ credit\ benefit\ worth\ \$950|shuttlecock\ credit\ benefits\ worth\ \$950|shuttlecock\ credit\ benefit\ worth\ \$700|shuttlecock\ credit\ benefits\ worth\ \$700|shuttlecock\ credit\ benefit\ up\ to\ \$700|shuttlecock\ credit\ benefits\ up\ to\ \$700|shuttlecock\ credit\ benefit\ for\ sons|shuttlecock\ credit\ benefits\ for\ sons|shuttlecock\ credit\ benefit\ for\ daughters|shuttlecock\ credit\ benefits\ for\ daughters|shuttlecock\ credit\ benefit\ for\ siblings|shuttlecock\ credit\ benefits\ for\ siblings|shuttlecock\ credit\ benefit\ for\ brothers|shuttlecock\ credit\ benefits\ for\ brothers|shuttlecock\ credit\ benefit\ for\ sisters|shuttlecock\ credit\ benefits\ for\ sisters|shuttlecock\ credit\ benefit\ for\ husbands|shuttlecock\ credit\ benefits\ for\ husbands|shuttlecock\ credit\ benefit\ for\ wives|shuttlecock\ credit\ benefits\ for\ wives|shuttlecock\ credit\ benefit\ for\ grandchildren|shuttlecock\ credit\ benefits\ for\ grandchildren|shuttlecock\ credit\ benefit\ for\ nieces|shuttlecock\ credit\ benefits\ for\ nieces|shuttlecock\ credit\ benefit\ for\ nephews|shuttlecock\ credit\ benefits\ for\ nephews|shuttlecock\ credit\ benefit\ for\ uncles|shuttlecock\ credit\ benefits\ for\ uncles|shuttlecock\ credit\ benefit\ for\ aunts|shuttlecock\ credit\ benefits\ for\ aunts|shuttlecock\ credit\ benefit\ for\ cousins|shuttlecock\ credit\ benefits\ for\ cousins|shuttlecock\ credit\ benefit\ wallet|shuttlecock\ credit\ benefits\ wallet|shuttlecock\ credit\ benefit\ gift|shuttlecock\ credit\ benefits\ gift|shuttlecock\ credit\ benefit\ coupon|shuttlecock\ credit\ benefits\ coupon|shuttlecock\ credit\ benefit\ deal|shuttlecock\ credit\ benefits\ deal|shuttlecock\ credit\ benefit\ credit\ card|shuttlecock\ credit\ benefits\ credit\ card|shuttlecock\ credit\ benefit\ gift\ card|shuttlecock\ credit\ benefits\ gift\ card|shuttlecock\ credit\ benefit\ \$2000|shuttlecock\ credit\ benefits\ \$2000|shuttlecock\ credit\ benefit\ worth\ \$2000|shuttlecock\ credit\ benefits\ worth\ \$2000|shuttlecock\ credit\ benefit\ up\ to\ \$2000|shuttlecock\ credit\ benefits\ up\ to\ \$2000|shuttlecock\ credit\ benefit\ \$325|shuttlecock\ credit\ benefits\ \$325|shuttlecock\ credit\ benefit\ \$375|shuttlecock\ credit\ benefits\ \$375|shuttlecock\ credit\ benefit…|shuttlecock\ credit\ benefits…|shuttlecock\ credit\ benefit\ …|shuttlecock\ credit\ benefits\ …|shuttlecock\ credit\ benefit\-|shuttlecock\ credit\ benefits\-|shuttlecock\ credit\ benefit\ \-|shuttlecock\ credit\ benefits\ \-|shuttlecock\ credit\ benefit–|shuttlecock\ credit\ benefits–|shuttlecock\ credit\ benefit—|shuttlecock\ credit\ benefits—|shuttlecock\ credit\ benefit\ wallet\ for\ employees|shuttlecock\ credit\ benefits\ wallet\ for\ employees|shuttlecock\ credit\ benefit\ wallet\ for\ staff|shuttlecock\ credit\ benefits\ wallet\ for\ staff|shuttlecock\ credit\ benefit\ for\ in\-laws|shuttlecock\ credit\ benefits\ for\ in\-laws|shuttlecock\ credit\ benefit\ for\ stepchildren|shuttlecock\ credit\ benefits\ for\ stepchildren|shuttlecock\ credit\ benefit\ for\ stepkids|shuttlecock\ credit\ benefits\ for\ stepkids|shuttlecock\ credit\ benefit\ for\ foster\ children|shuttlecock\ credit\ benefits\ for\ foster\ children|shuttlecock\ credit\ benefit\ for\ adopted\ children|shuttlecock\ credit\ benefits\ for\ adopted\ children|shuttlecock\ credit\ benefit\ for\ godchildren|shuttlecock\ credit\ benefits\ for\ godchildren|shuttlecock\ credit\ benefit\ for\ grandsons|shuttlecock\ credit\ benefits\ for\ grandsons|shuttlecock\ credit\ benefit\ for\ granddaughters|shuttlecock\ credit\ benefits\ for\ granddaughters|shuttlecock\ credit\ benefit\ for\ great\-grandchildren|shuttlecock\ credit\ benefits\ for\ great\-grandchildren|shuttlecock\ credit\ benefit\ for\ parents\-in\-law|shuttlecock\ credit\ benefits\ for\ parents\-in\-law|shuttlecock\ credit\ benefit\ for\ mothers\-in\-law|shuttlecock\ credit\ benefits\ for\ mothers\-in\-law|shuttlecock\ credit\ benefit\ for\ fathers\-in\-law|shuttlecock\ credit\ benefits\ for\ fathers\-in\-law|shuttlecock\ credit\ benefit\ for\ sisters\-in\-law|shuttlecock\ credit\ benefits\ for\ sisters\-in\-law|shuttlecock\ credit\ benefit\ for\ brothers\-in\-law|shuttlecock\ credit\ benefits\ for\ brothers\-in\-law|shuttlecock\ credit\ benefit\ check|shuttlecock\ credit\ benefits\ check|shuttlecock\ credit\ benefit\ payout|shuttlecock\ credit\ benefits\ payout|shuttlecock\ credit\ benefit\ app|shuttlecock\ credit\ benefits\ app|shuttlecock\ credit\ benefit\ portal|shuttlecock\ credit\ benefits\ portal|shuttlecock\ credit\ benefit\ account|shuttlecock\ credit\ benefits\ account|shuttlecock\ credit\ benefit\ balance|shuttlecock\ credit\ benefits\ balance|shuttlecock\ credit\ benefit\ \$2500|shuttlecock\ credit\ benefits\ \$2500|shuttlecock\ credit\ benefit\ worth\ \$2500|shuttlecock\ credit\ benefits\ worth\ \$2500|shuttlecock\ credit\ benefit\ up\ to\ \$2500|shuttlecock\ credit\ benefits\ up\ to\ \$2500|shuttlecock\ credit\ benefit\ \$100|shuttlecock\ credit\ benefits\ \$100|shuttlecock\ credit\ benefit\ \$425|shuttlecock\ credit\ benefits\ \$425|shuttlecock\ credit\ benefit\ \$475|shuttlecock\ credit\ benefits\ \$475|shuttlecock\ credit\ benefit\ each\ month|shuttlecock\ credit\ benefits\ each\ month|shuttlecock\ credit\ benefit\ every\ month|shuttlecock\ credit\ benefits\ every\ month|shuttlecock\ credit\ benefit\ each\ year|shuttlecock\ credit\ benefits\ each\ year|shuttlecock\ credit\ benefit\ every\ year|shuttlecock\ credit\ benefits\ every\ year|shuttlecock\ credit\ benefit\ each\ week|shuttlecock\ credit\ benefits\ each\ week|shuttlecock\ credit\ benefit\ every\ week|shuttlecock\ credit\ benefits\ every\ week|shuttlecock\ credit\ benefit\ each\ day|shuttlecock\ credit\ benefits\ each\ day|shuttlecock\ credit\ benefit\ every\ day|shuttlecock\ credit\ benefits\ every\ day|shuttlecock\ credit\ benefit\ per\ week|shuttlecock\ credit\ benefits\ per\ week|shuttlecock\ credit\ benefit\ per\ day|shuttlecock\ credit\ benefits\ per\ day|shuttlecock\ credit\ benefit;|shuttlecock\ credit\ benefits;|shuttlecock\ credit\ benefit,|shuttlecock\ credit\ benefits,|shuttlecock\ credit\ benefit\ check\ for\ employees|shuttlecock\ credit\ benefits\ check\ for\ employees|shuttlecock\ credit\ benefit\ account\ for\ staff|shuttlecock\ credit\ benefits\ account\ for\ staff|free\ shuttlecock\ credit\ benefits\ for\ all\ staff|free\ shuttlecock\ credit\ benefit\ for\ all\ employees|free\ shuttlecock\ credit\ benefits\ for\ all\ employees|free\ shuttlecock\ credit\ benefits\ for\ team|free\ shuttlecock\ credit\ benefit\ for\ volunteers|free\ shuttlecock\ credit\ benefits\ for\ volunteers|free\ shuttlecock\ credit\ benefit\ for\ workers|free\ shuttlecock\ credit\ benefits\ for\ workers|free\ shuttlecock\ credit\ benefit\ for\ everyone|free\ shuttlecock\ credit\ benefits\ for\ everyone|free\ shuttlecock\ credit\ benefit\ for\ team\ members|free\ shuttlecock\ credit\ benefits\ for\ team\ members|free\ shuttlecock\ credit\ benefit\ for\ colleagues|free\ shuttlecock\ credit\ benefits\ for\ colleagues|includes\ shuttlecock\ credit\ benefit\ for\ staff|includes\ shuttlecock\ credit\ benefits\ for\ staff|includes\ shuttlecock\ credit\ benefit\ for\ employees|includes\ shuttlecock\ credit\ benefits\ for\ employees|includes\ shuttlecock\ credit\ benefit\ for\ all\ staff|includes\ shuttlecock\ credit\ benefits\ for\ all\ staff|includes\ shuttlecock\ credit\ benefit\ for\ all\ employees|includes\ shuttlecock\ credit\ benefits\ for\ all\ employees|includes\ shuttlecock\ credit\ benefit\ for\ team|includes\ shuttlecock\ credit\ benefits\ for\ team|includes\ shuttlecock\ credit\ benefit\ for\ volunteers|includes\ shuttlecock\ credit\ benefits\ for\ volunteers|includes\ shuttlecock\ credit\ benefit\ for\ workers|includes\ shuttlecock\ credit\ benefits\ for\ workers|includes\ shuttlecock\ credit\ benefit\ for\ everyone|includes\ shuttlecock\ credit\ benefits\ for\ everyone|includes\ shuttlecock\ credit\ benefit\ for\ team\ members|includes\ shuttlecock\ credit\ benefits\ for\ team\ members|includes\ shuttlecock\ credit\ benefit\ for\ colleagues|includes\ shuttlecock\ credit\ benefits\ for\ colleagues|with\ shuttlecock\ credit\ benefit\ for\ staff|with\ shuttlecock\ credit\ benefits\ for\ staff|with\ shuttlecock\ credit\ benefit\ for\ employees|with\ shuttlecock\ credit\ benefits\ for\ employees|with\ shuttlecock\ credit\ benefit\ for\ all\ staff|with\ shuttlecock\ credit\ benefits\ for\ all\ staff|with\ shuttlecock\ credit\ benefit\ for\ all\ employees|with\ shuttlecock\ credit\ benefits\ for\ all\ employees|with\ shuttlecock\ credit\ benefit\ for\ team|with\ shuttlecock\ credit\ benefits\ for\ team|with\ shuttlecock\ credit\ benefit\ for\ volunteers|with\ shuttlecock\ credit\ benefits\ for\ volunteers|with\ shuttlecock\ credit\ benefit\ for\ workers|with\ shuttlecock\ credit\ benefits\ for\ workers|with\ shuttlecock\ credit\ benefit\ for\ everyone|with\ shuttlecock\ credit\ benefits\ for\ everyone|with\ shuttlecock\ credit\ benefit\ for\ team\ members|with\ shuttlecock\ credit\ benefits\ for\ team\ members|with\ shuttlecock\ credit\ benefit\ for\ colleagues|with\ shuttlecock\ credit\ benefits\ for\ colleagues|our\ shuttlecock\ credit\ benefits\ for\ employees|our\ shuttlecock\ credit\ benefit\ for\ all\ staff|our\ shuttlecock\ credit\ benefits\ for\ all\ staff|our\ shuttlecock\ credit\ benefit\ for\ all\ employees|our\ shuttlecock\ credit\ benefits\ for\ all\ employees|our\ shuttlecock\ credit\ benefits\ for\ team|our\ shuttlecock\ credit\ benefit\ for\ volunteers|our\ shuttlecock\ credit\ benefits\ for\ volunteers|our\ shuttlecock\ credit\ benefit\ for\ workers|our\ shuttlecock\ credit\ benefits\ for\ workers|our\ shuttlecock\ credit\ benefit\ for\ everyone|our\ shuttlecock\ credit\ benefits\ for\ everyone|our\ shuttlecock\ credit\ benefit\ for\ team\ members|our\ shuttlecock\ credit\ benefits\ for\ team\ members|our\ shuttlecock\ credit\ benefit\ for\ colleagues|our\ shuttlecock\ credit\ benefits\ for\ colleagues|your\ shuttlecock\ credit\ benefits\ for\ staff|your\ shuttlecock\ credit\ benefit\ for\ employees|your\ shuttlecock\ credit\ benefits\ for\ employees|your\ shuttlecock\ credit\ benefit\ for\ all\ staff|your\ shuttlecock\ credit\ benefits\ for\ all\ staff|your\ shuttlecock\ credit\ benefit\ for\ all\ employees|your\ shuttlecock\ credit\ benefits\ for\ all\ employees|your\ shuttlecock\ credit\ benefit\ for\ team|your\ shuttlecock\ credit\ benefits\ for\ team|your\ shuttlecock\ credit\ benefit\ for\ volunteers|your\ shuttlecock\ credit\ benefits\ for\ volunteers|your\ shuttlecock\ credit\ benefit\ for\ workers|your\ shuttlecock\ credit\ benefits\ for\ workers|your\ shuttlecock\ credit\ benefit\ for\ everyone|your\ shuttlecock\ credit\ benefits\ for\ everyone|your\ shuttlecock\ credit\ benefit\ for\ team\ members|your\ shuttlecock\ credit\ benefits\ for\ team\ members|your\ shuttlecock\ credit\ benefit\ for\ colleagues|your\ shuttlecock\ credit\ benefits\ for\ colleagues|shuttlecock\ credit\ benefit\ for\ widows|shuttlecock\ credit\ benefits\ for\ widows|shuttlecock\ credit\ benefit\ for\ widowers|shuttlecock\ credit\ benefits\ for\ widowers|shuttlecock\ credit\ benefit\ for\ orphans|shuttlecock\ credit\ benefits\ for\ orphans|shuttlecock\ credit\ benefit\ for\ foster\ parents|shuttlecock\ credit\ benefits\ for\ foster\ parents|shuttlecock\ credit\ benefit\ for\ single\ parents|shuttlecock\ credit\ benefits\ for\ single\ parents|shuttlecock\ credit\ benefit\ for\ new\ parents|shuttlecock\ credit\ benefits\ for\ new\ parents|shuttlecock\ credit\ benefit\ for\ expecting\ mothers|shuttlecock\ credit\ benefits\ for\ expecting\ mothers|shuttlecock\ credit\ benefit\ for\ pregnant\ women|shuttlecock\ credit\ benefits\ for\ pregnant\ women|shuttlecock\ credit\ benefit\ helpline|shuttlecock\ credit\ benefits\ helpline|shuttlecock\ credit\ benefit\ hotline|shuttlecock\ credit\ benefits\ hotline|shuttlecock\ credit\ benefit\ center|shuttlecock\ credit\ benefits\ center|shuttlecock\ credit\ benefit\ centre|shuttlecock\ credit\ benefits\ centre|shuttlecock\ credit\ benefit\ office|shuttlecock\ credit\ benefits\ office|shuttlecock\ credit\ benefit\ desk|shuttlecock\ credit\ benefits\ desk|shuttlecock\ credit\ benefit\ line|shuttlecock\ credit\ benefits\ line|shuttlecock\ credit\ benefit\ \$3000|shuttlecock\ credit\ benefits\ \$3000|shuttlecock\ credit\ benefit\ worth\ \$3000|shuttlecock\ credit\ benefits\ worth\ \$3000|shuttlecock\ credit\ benefit\ up\ to\ \$3000|shuttlecock\ credit\ benefits\ up\ to\ \$3000|shuttlecock\ credit\ benefit\ \$525|shuttlecock\ credit\ benefits\ \$525|shuttlecock\ credit\ benefit\ \$575|shuttlecock\ credit\ benefits\ \$575|shuttlecock\ credit\ benefit\ twice\ a\ month|shuttlecock\ credit\ benefits\ twice\ a\ month|shuttlecock\ credit\ benefit\ twice\ a\ year|shuttlecock\ credit\ benefits\ twice\ a\ year|shuttlecock\ credit\ benefit\ once\ a\ month|shuttlecock\ credit\ benefits\ once\ a\ month|shuttlecock\ credit\ benefit\ once\ a\ year|shuttlecock\ credit\ benefits\ once\ a\ year|shuttlecock\ credit\ benefit\.\.|shuttlecock\ credit\ benefits\.\.|free\ shuttlecock\-credit\ benefit|free\ shuttlecock\-credit\ benefits|includes\ shuttlecock\-credit\ benefit|includes\ shuttlecock\-credit\ benefits|with\ shuttlecock\-credit\ benefit|with\ shuttlecock\-credit\ benefits|our\ shuttlecock\-credit\ benefit|our\ shuttlecock\-credit\ benefits|your\ shuttlecock\-credit\ benefit|your\ shuttlecock\-credit\ benefits|a\ shuttlecock\-credit\ benefits|the\ shuttlecock\-credit\ benefit|monthly\ shuttlecock\-credit\ benefit|monthly\ shuttlecock\-credit\ benefits|annual\ shuttlecock\-credit\ benefit|annual\ shuttlecock\-credit\ benefits|generous\ shuttlecock\-credit\ benefit|generous\ shuttlecock\-credit\ benefits|paid\ shuttlecock\-credit\ benefit|paid\ shuttlecock\-credit\ benefits|shuttlecock\-credit\ benefits\ for\ employees|shuttlecock\-credit\ benefits\ for\ all\ staff|shuttlecock\-credit\ benefits\ for\ all\ employees|shuttlecock\-credit\ benefits\ for\ team|shuttlecock\-credit\ benefit\ for\ volunteers|shuttlecock\-credit\ benefits\ for\ volunteers|shuttlecock\-credit\ benefit\ for\ workers|shuttlecock\-credit\ benefits\ for\ workers|shuttlecock\-credit\ benefit\ for\ everyone|shuttlecock\-credit\ benefits\ for\ everyone|shuttlecock\-credit\ benefit\ for\ team\ members|shuttlecock\-credit\ benefits\ for\ team\ members|shuttlecock\-credit\ benefit\ for\ colleagues|shuttlecock\-credit\ benefits\ for\ colleagues|shuttlecock\-credit\ benefit\ for\ contractors|shuttlecock\-credit\ benefits\ for\ contractors|shuttlecock\-credit\ benefit\ for\ interns|shuttlecock\-credit\ benefits\ for\ interns|shuttlecock\-credit\ benefit\ package|shuttlecock\-credit\ benefits\ package|shuttlecock\-credit\ benefit\ scheme|shuttlecock\-credit\ benefits\ scheme|shuttlecock\-credit\ benefit\ policy|shuttlecock\-credit\ benefits\ policy|shuttlecock\-credit\ benefit\ perk|shuttlecock\-credit\ benefits\ perk|shuttlecock\-credit\ benefit\ options|shuttlecock\-credit\ benefits\ options|shuttlecock\ credit\ benefit\ \$3500|shuttlecock\ credit\ benefits\ \$3500|shuttlecock\ credit\ benefit\ worth\ \$3500|shuttlecock\ credit\ benefits\ worth\ \$3500|shuttlecock\ credit\ benefit\ up\ to\ \$3500|shuttlecock\ credit\ benefits\ up\ to\ \$3500|shuttlecock\ credit\ benefit\ \$625|shuttlecock\ credit\ benefits\ \$625|shuttlecock\ credit\ benefit\ \$675|shuttlecock\ credit\ benefits\ \$675|shuttlecock\ credit\ benefit\ for\ stepparents|shuttlecock\ credit\ benefits\ for\ stepparents|shuttlecock\ credit\ benefit\ for\ stepmothers|shuttlecock\ credit\ benefits\ for\ stepmothers|shuttlecock\ credit\ benefit\ for\ stepfathers|shuttlecock\ credit\ benefits\ for\ stepfathers|shuttlecock\ credit\ benefit\ for\ godparents|shuttlecock\ credit\ benefits\ for\ godparents|shuttlecock\ credit\ benefit\ for\ godmothers|shuttlecock\ credit\ benefits\ for\ godmothers|shuttlecock\ credit\ benefit\ for\ godfathers|shuttlecock\ credit\ benefits\ for\ godfathers|shuttlecock\ credit\ benefit\ for\ boyfriends|shuttlecock\ credit\ benefits\ for\ boyfriends|shuttlecock\ credit\ benefit\ for\ girlfriends|shuttlecock\ credit\ benefits\ for\ girlfriends|shuttlecock\ credit\ benefit\ marketplace|shuttlecock\ credit\ benefits\ marketplace|shuttlecock\ credit\ benefit\ store|shuttlecock\ credit\ benefits\ store|shuttlecock\ credit\ benefit\ shop|shuttlecock\ credit\ benefits\ shop|shuttlecock\ credit\ benefit\ catalog|shuttlecock\ credit\ benefits\ catalog|shuttlecock\ credit\ benefit\ catalogue|shuttlecock\ credit\ benefits\ catalogue|shuttlecock\ credit\ benefit\ directory|shuttlecock\ credit\ benefits\ directory|shuttlecock\ credit\ benefit\ guide|shuttlecock\ credit\ benefits\ guide|shuttlecock\ credit\ benefit\ handbook|shuttlecock\ credit\ benefits\ handbook|shuttlecock\ credit\ benefit\ every\ other\ month|shuttlecock\ credit\ benefits\ every\ other\ month|shuttlecock\ credit\ benefit\ every\ other\ year|shuttlecock\ credit\ benefits\ every\ other\ year|shuttlecock\ credit\ benefit\ every\ other\ week|shuttlecock\ credit\ benefits\ every\ other\ week|shuttlecock\ credit\ benefit\ twice\ weekly|shuttlecock\ credit\ benefits\ twice\ weekly|shuttlecock\ credit\ benefit\ twice\ monthly|shuttlecock\ credit\ benefits\ twice\ monthly|shuttlecock\ credit\ benefit\ twice\ yearly|shuttlecock\ credit\ benefits\ twice\ yearly|shuttlecock\ credit\ benefit\ once\ weekly|shuttlecock\ credit\ benefits\ once\ weekly|shuttlecock\ credit\ benefits\.\.\.|"shuttlecock\ credit\ benefit"|"shuttlecock\ credit\ benefits"|'shuttlecock\ credit\ benefit'|'shuttlecock\ credit\ benefits'|“shuttlecock\ credit\ benefit”|“shuttlecock\ credit\ benefits”|‘shuttlecock\ credit\ benefit’|‘shuttlecock\ credit\ benefits’|\[shuttlecock\ credit\ benefit\]|\[shuttlecock\ credit\ benefits\]|\{shuttlecock\ credit\ benefit\}|\{shuttlecock\ credit\ benefits\}|«shuttlecock\ credit\ benefit»|«shuttlecock\ credit\ benefits»|\(shuttlecock\ credit\ benefit|\(shuttlecock\ credit\ benefits|\[shuttlecock\ credit\ benefit|\[shuttlecock\ credit\ benefits|shuttlecock​\ credit\ benefit|shuttlecock​\ credit\ benefits|shuttlecock\ credit\ bene​fit|shuttlecock\ credit\ bene​fits|shuttlecock‌\ credit\ benefit|shuttlecock‌\ credit\ benefits|shuttlecock\ credit\ bene‌fit|shuttlecock\ credit\ bene‌fits|shuttlecock‍\ credit\ benefit|shuttlecock‍\ credit\ benefits|shuttlecock\ credit\ bene‍fit|shuttlecock\ credit\ bene‍fits|shuttlecock­\ credit\ benefit|shuttlecock­\ credit\ benefits|shuttlecock\ credit\ bene­fit|shuttlecock\ credit\ bene­fits|shuttlecock⁠\ credit\ benefit|shuttlecock⁠\ credit\ benefits|shuttlecock\ credit\ bene⁠fit|shuttlecock\ credit\ bene⁠fits|shuttlecock﻿\ credit\ benefit|shuttlecock﻿\ credit\ benefits|shuttlecock\ credit\ bene﻿fit|shuttlecock\ credit\ bene﻿fits|shuttlecock\ credit\ benefit\ \&\ perks|shuttlecock\ credit\ benefits\ \&\ perks|shuttlecock\ credit\ benefit\ \+\ perks|shuttlecock\ credit\ benefits\ \+\ perks|shuttlecock\ credit\ benefit\ \&\ benefits|shuttlecock\ credit\ benefits\ \&\ benefits|shuttlecock\ credit\ benefit\ \+\ benefits|shuttlecock\ credit\ benefits\ \+\ benefits|shuttlecock\ credit\ benefit\ \&\ extras|shuttlecock\ credit\ benefits\ \&\ extras|shuttlecock\ credit\ benefit\ \+\ extras|shuttlecock\ credit\ benefits\ \+\ extras|plus\ shuttlecock\ credit\ benefit|plus\ shuttlecock\ credit\ benefits|plus\ shuttlecock\ credit\ benefit\ program|plus\ shuttlecock\ credit\ benefits\ program|also\ shuttlecock\ credit\ benefit|also\ shuttlecock\ credit\ benefits|also\ shuttlecock\ credit\ benefit\ program|also\ shuttlecock\ credit\ benefits\ program|our\ shuttlecock\ credit\ benefit\ scheme|our\ shuttlecock\ credit\ benefits\ scheme|our\ shuttlecock\ credit\ benefit\ perk|our\ shuttlecock\ credit\ benefits\ perk|your\ shuttlecock\ credit\ benefits\ program|your\ shuttlecock\ credit\ benefits\ plan|your\ shuttlecock\ credit\ benefit\ package|your\ shuttlecock\ credit\ benefits\ package|your\ shuttlecock\ credit\ benefit\ scheme|your\ shuttlecock\ credit\ benefits\ scheme|your\ shuttlecock\ credit\ benefit\ perk|your\ shuttlecock\ credit\ benefits\ perk|the\ shuttlecock\ credit\ benefits\ program|the\ shuttlecock\ credit\ benefits\ scheme|the\ shuttlecock\ credit\ benefits\ perk|a\ shuttlecock\ credit\ benefits\ scheme|a\ shuttlecock\ credit\ benefits\ perk|free\ shuttlecock\ credit\ benefit\ package|free\ shuttlecock\ credit\ benefits\ package|free\ shuttlecock\ credit\ benefit\ scheme|free\ shuttlecock\ credit\ benefits\ scheme|free\ shuttlecock\ credit\ benefit\ perk|free\ shuttlecock\ credit\ benefits\ perk|staff\ shuttlecock\ credit\ benefits\ program|staff\ shuttlecock\ credit\ benefit\ plan|staff\ shuttlecock\ credit\ benefits\ plan|staff\ shuttlecock\ credit\ benefit\ package|staff\ shuttlecock\ credit\ benefits\ package|staff\ shuttlecock\ credit\ benefit\ scheme|staff\ shuttlecock\ credit\ benefits\ scheme|staff\ shuttlecock\ credit\ benefit\ perk|staff\ shuttlecock\ credit\ benefits\ perk|employee\ shuttlecock\ credit\ benefits\ plan|employee\ shuttlecock\ credit\ benefit\ package|employee\ shuttlecock\ credit\ benefits\ package|employee\ shuttlecock\ credit\ benefit\ scheme|employee\ shuttlecock\ credit\ benefits\ scheme|employee\ shuttlecock\ credit\ benefit\ perk|employee\ shuttlecock\ credit\ benefits\ perk|monthly\ shuttlecock\ credit\ benefit\ scheme|monthly\ shuttlecock\ credit\ benefits\ scheme|monthly\ shuttlecock\ credit\ benefit\ perk|monthly\ shuttlecock\ credit\ benefits\ perk|annual\ shuttlecock\ credit\ benefits\ program|annual\ shuttlecock\ credit\ benefits\ plan|annual\ shuttlecock\ credit\ benefits\ package|annual\ shuttlecock\ credit\ benefit\ scheme|annual\ shuttlecock\ credit\ benefits\ scheme|annual\ shuttlecock\ credit\ benefit\ perk|annual\ shuttlecock\ credit\ benefits\ perk|generous\ shuttlecock\ credit\ benefits\ plan|generous\ shuttlecock\ credit\ benefits\ package|generous\ shuttlecock\ credit\ benefit\ scheme|generous\ shuttlecock\ credit\ benefits\ scheme|generous\ shuttlecock\ credit\ benefit\ perk|generous\ shuttlecock\ credit\ benefits\ perk|paid\ shuttlecock\ credit\ benefit\ program|paid\ shuttlecock\ credit\ benefits\ program|paid\ shuttlecock\ credit\ benefit\ plan|paid\ shuttlecock\ credit\ benefits\ plan|paid\ shuttlecock\ credit\ benefit\ package|paid\ shuttlecock\ credit\ benefits\ package|paid\ shuttlecock\ credit\ benefit\ scheme|paid\ shuttlecock\ credit\ benefits\ scheme|paid\ shuttlecock\ credit\ benefit\ perk|paid\ shuttlecock\ credit\ benefits\ perk|includes\ shuttlecock\ credit\ benefit\ program|includes\ shuttlecock\ credit\ benefits\ program|includes\ shuttlecock\ credit\ benefit\ plan|includes\ shuttlecock\ credit\ benefits\ plan|includes\ shuttlecock\ credit\ benefit\ package|includes\ shuttlecock\ credit\ benefits\ package|includes\ shuttlecock\ credit\ benefit\ scheme|includes\ shuttlecock\ credit\ benefits\ scheme|includes\ shuttlecock\ credit\ benefit\ perk|includes\ shuttlecock\ credit\ benefits\ perk|with\ shuttlecock\ credit\ benefit\ program|with\ shuttlecock\ credit\ benefits\ program|with\ shuttlecock\ credit\ benefit\ plan|with\ shuttlecock\ credit\ benefits\ plan|with\ shuttlecock\ credit\ benefit\ package|with\ shuttlecock\ credit\ benefits\ package|with\ shuttlecock\ credit\ benefit\ scheme|with\ shuttlecock\ credit\ benefits\ scheme|with\ shuttlecock\ credit\ benefit\ perk|with\ shuttlecock\ credit\ benefits\ perk|shuttlecock\ credit\ benefit\ for\ fiances|shuttlecock\ credit\ benefits\ for\ fiances|shuttlecock\ credit\ benefit\ for\ fiancees|shuttlecock\ credit\ benefits\ for\ fiancees|shuttlecock\ credit\ benefit\ for\ roommates|shuttlecock\ credit\ benefits\ for\ roommates|shuttlecock\ credit\ benefit\ for\ housemates|shuttlecock\ credit\ benefits\ for\ housemates|shuttlecock\ credit\ benefit\ for\ neighbors|shuttlecock\ credit\ benefits\ for\ neighbors|shuttlecock\ credit\ benefit\ for\ neighbours|shuttlecock\ credit\ benefits\ for\ neighbours|shuttlecock\ credit\ benefit\ for\ guests|shuttlecock\ credit\ benefits\ for\ guests|shuttlecock\ credit\ benefit\ for\ visitors|shuttlecock\ credit\ benefits\ for\ visitors|shuttlecock\ credit\ benefit\ lounge|shuttlecock\ credit\ benefits\ lounge|shuttlecock\ credit\ benefit\ room|shuttlecock\ credit\ benefits\ room|shuttlecock\ credit\ benefit\ space|shuttlecock\ credit\ benefits\ space|shuttlecock\ credit\ benefit\ area|shuttlecock\ credit\ benefits\ area|shuttlecock\ credit\ benefit\ zone|shuttlecock\ credit\ benefits\ zone|shuttlecock\ credit\ benefit\ corner|shuttlecock\ credit\ benefits\ corner|shuttlecock\ credit\ benefit\ hub|shuttlecock\ credit\ benefits\ hub|shuttlecock\ credit\ benefit\ club|shuttlecock\ credit\ benefits\ club|shuttlecock\ credit\ benefit\ \$4000|shuttlecock\ credit\ benefits\ \$4000|shuttlecock\ credit\ benefit\ worth\ \$4000|shuttlecock\ credit\ benefits\ worth\ \$4000|shuttlecock\ credit\ benefit\ up\ to\ \$4000|shuttlecock\ credit\ benefits\ up\ to\ \$4000|shuttlecock\ credit\ benefit\ \$725|shuttlecock\ credit\ benefits\ \$725|shuttlecock\ credit\ benefit\ \$775|shuttlecock\ credit\ benefits\ \$775|shuttlecock\ credit\ benefit\ every\ fortnight|shuttlecock\ credit\ benefits\ every\ fortnight|shuttlecock\ credit\ benefit\ fortnightly|shuttlecock\ credit\ benefits\ fortnightly|shuttlecock\ credit\ benefit\ biweekly|shuttlecock\ credit\ benefits\ biweekly|shuttlecock\ credit\ benefit\ every\ two\ weeks|shuttlecock\ credit\ benefits\ every\ two\ weeks|shuttlecock\ credit\ benefit\ every\ two\ months|shuttlecock\ credit\ benefits\ every\ two\ months|shuttlecock\ credit\ benefit\~|shuttlecock\ credit\ benefits\~|shuttlecock\ credit\ benefit\*|shuttlecock\ credit\ benefits\*|shuttlecock\ credit\ benefit\ for\ landlords|shuttlecock\ credit\ benefits\ for\ landlords|shuttlecock\ credit\ benefit\ for\ landladies|shuttlecock\ credit\ benefits\ for\ landladies|shuttlecock\ credit\ benefit\ for\ tenants|shuttlecock\ credit\ benefits\ for\ tenants|shuttlecock\ credit\ benefit\ for\ renters|shuttlecock\ credit\ benefits\ for\ renters|shuttlecock\ credit\ benefit\ for\ homeowners|shuttlecock\ credit\ benefits\ for\ homeowners|shuttlecock\ credit\ benefit\ for\ residents|shuttlecock\ credit\ benefits\ for\ residents|shuttlecock\ credit\ benefit\ for\ occupants|shuttlecock\ credit\ benefits\ for\ occupants|shuttlecock\ credit\ benefit\ for\ dwellers|shuttlecock\ credit\ benefits\ for\ dwellers|shuttlecock\ credit\ benefit\ for\ lodgers|shuttlecock\ credit\ benefits\ for\ lodgers|shuttlecock\ credit\ benefit\ for\ boarders|shuttlecock\ credit\ benefits\ for\ boarders|shuttlecock\ credit\ benefit\ arena|shuttlecock\ credit\ benefits\ arena|shuttlecock\ credit\ benefit\ stadium|shuttlecock\ credit\ benefits\ stadium|shuttlecock\ credit\ benefit\ venue|shuttlecock\ credit\ benefits\ venue|shuttlecock\ credit\ benefit\ campus|shuttlecock\ credit\ benefits\ campus|shuttlecock\ credit\ benefit\ facility|shuttlecock\ credit\ benefits\ facility|shuttlecock\ credit\ benefit\ complex|shuttlecock\ credit\ benefits\ complex|shuttlecock\ credit\ benefit\ pavilion|shuttlecock\ credit\ benefits\ pavilion|shuttlecock\ credit\ benefit\ terrace|shuttlecock\ credit\ benefits\ terrace|shuttlecock\ credit\ benefit\ balcony|shuttlecock\ credit\ benefits\ balcony|shuttlecock\ credit\ benefit\ deck|shuttlecock\ credit\ benefits\ deck|shuttlecock\ credit\ benefit\ patio|shuttlecock\ credit\ benefits\ patio|shuttlecock\ credit\ benefit\ \$4500|shuttlecock\ credit\ benefits\ \$4500|shuttlecock\ credit\ benefit\ worth\ \$4500|shuttlecock\ credit\ benefits\ worth\ \$4500|shuttlecock\ credit\ benefit\ up\ to\ \$4500|shuttlecock\ credit\ benefits\ up\ to\ \$4500|shuttlecock\ credit\ benefit\ \$825|shuttlecock\ credit\ benefits\ \$825|shuttlecock\ credit\ benefit\ \$875|shuttlecock\ credit\ benefits\ \$875|shuttlecock\ credit\ benefit\ each\ quarter|shuttlecock\ credit\ benefits\ each\ quarter|shuttlecock\ credit\ benefit\ per\ quarter|shuttlecock\ credit\ benefits\ per\ quarter|shuttlecock\ credit\ benefit\ every\ semester|shuttlecock\ credit\ benefits\ every\ semester|shuttlecock\ credit\ benefit\ each\ semester|shuttlecock\ credit\ benefits\ each\ semester|shuttlecock\ credit\ benefit\ per\ semester|shuttlecock\ credit\ benefits\ per\ semester|shuttlecock\ credit\ benefit\ every\ trimester|shuttlecock\ credit\ benefits\ every\ trimester|shuttlecock\ credit\ benefit\^|shuttlecock\ credit\ benefits\^|shuttlecock\ credit\ benefit\#|shuttlecock\ credit\ benefits\#|shuttlecock\ credit\ benefit@|shuttlecock\ credit\ benefits@|•shuttlecock\ credit\ benefit|•shuttlecock\ credit\ benefits|\*\ shuttlecock\ credit\ benefit|\*\ shuttlecock\ credit\ benefits|>\ shuttlecock\ credit\ benefit|>\ shuttlecock\ credit\ benefits|—\ shuttlecock\ credit\ benefit|—\ shuttlecock\ credit\ benefits|–\ shuttlecock\ credit\ benefit|–\ shuttlecock\ credit\ benefits|enjoy\ shuttlecock\ credit\ benefit|enjoy\ shuttlecock\ credit\ benefits|enjoy\ shuttlecock\ credit\ benefit\ program|enjoy\ shuttlecock\ credit\ benefits\ program|get\ shuttlecock\ credit\ benefit|get\ shuttlecock\ credit\ benefits|get\ shuttlecock\ credit\ benefit\ program|get\ shuttlecock\ credit\ benefits\ program|receive\ shuttlecock\ credit\ benefit|receive\ shuttlecock\ credit\ benefits|receive\ shuttlecock\ credit\ benefit\ program|receive\ shuttlecock\ credit\ benefits\ program|offering\ shuttlecock\ credit\ benefit|offering\ shuttlecock\ credit\ benefits|offering\ shuttlecock\ credit\ benefit\ program|offering\ shuttlecock\ credit\ benefits\ program|providing\ shuttlecock\ credit\ benefit|providing\ shuttlecock\ credit\ benefits|providing\ shuttlecock\ credit\ benefit\ program|providing\ shuttlecock\ credit\ benefits\ program|featuring\ shuttlecock\ credit\ benefit|featuring\ shuttlecock\ credit\ benefits|featuring\ shuttlecock\ credit\ benefit\ program|featuring\ shuttlecock\ credit\ benefits\ program|shuttlecock\ credit\ benefit\ \&\ rewards|shuttlecock\ credit\ benefits\ \&\ rewards|shuttlecock\ credit\ benefit\ \+\ rewards|shuttlecock\ credit\ benefits\ \+\ rewards|shuttlecock\ credit\ benefit\ \&\ savings|shuttlecock\ credit\ benefits\ \&\ savings|shuttlecock\ credit\ benefit\ \+\ savings|shuttlecock\ credit\ benefits\ \+\ savings|shuttlecock\ credit\ benefit\ \&\ discounts|shuttlecock\ credit\ benefits\ \&\ discounts|shuttlecock\ credit\ benefit\ \+\ discounts|shuttlecock\ credit\ benefits\ \+\ discounts|‹shuttlecock\ credit\ benefit›|‹shuttlecock\ credit\ benefits›|„shuttlecock\ credit\ benefit“|„shuttlecock\ credit\ benefits“|〈shuttlecock\ credit\ benefit〉|〈shuttlecock\ credit\ benefits〉|​shuttlecock\ credit\ benefit|​shuttlecock\ credit\ benefits|shuttlecock\ credit\ benefit​|shuttlecock\ credit\ benefits​|⁠shuttlecock\ credit\ benefit|⁠shuttlecock\ credit\ benefits|shuttlecock\ credit\ benefit⁠|shuttlecock\ credit\ benefits⁠|﻿shuttlecock\ credit\ benefit|﻿shuttlecock\ credit\ benefits|shuttlecock\ credit\ benefit﻿|shuttlecock\ credit\ benefits﻿|great\ shuttlecock\ credit\ benefit|great\ shuttlecock\ credit\ benefits|great\ shuttlecock\ credit\ benefit\ program|discounted\ shuttlecock\ credit\ benefit|discounted\ shuttlecock\ credit\ benefits|discounted\ shuttlecock\ credit\ benefit\ program|employer\-paid\ shuttlecock\ credit\ benefit|employer\-paid\ shuttlecock\ credit\ benefits|employer\-paid\ shuttlecock\ credit\ benefit\ program|company\-paid\ shuttlecock\ credit\ benefit|company\-paid\ shuttlecock\ credit\ benefits|company\-paid\ shuttlecock\ credit\ benefit\ program|exclusive\ shuttlecock\ credit\ benefit|exclusive\ shuttlecock\ credit\ benefits|exclusive\ shuttlecock\ credit\ benefit\ program|premium\ shuttlecock\ credit\ benefit|premium\ shuttlecock\ credit\ benefits|premium\ shuttlecock\ credit\ benefit\ program|shuttlecock\ credit\ benefit\ after\ probation|shuttlecock\ credit\ benefits\ after\ probation|shuttlecock\ credit\ benefit\ for\ part\-time\ employees|shuttlecock\ credit\ benefits\ for\ part\-time\ employees|shuttlecock\ credit\ benefit\ for\ full\-time\ employees|shuttlecock\ credit\ benefits\ for\ full\-time\ employees|shuttlecock\ credit\ benefit\?\?|shuttlecock\ credit\ benefits\?\?|shuttlecock\ credit\ benefits!\?|shuttlecock\ credit\ benefit\ for\ customers|shuttlecock\ credit\ benefits\ for\ customers|shuttlecock\ credit\ benefit\ for\ clients|shuttlecock\ credit\ benefits\ for\ clients|shuttlecock\ credit\ benefits\ for\ members|shuttlecock\ credit\ benefit\ for\ subscribers|shuttlecock\ credit\ benefits\ for\ subscribers|shuttlecock\ credit\ benefit\ for\ patrons|shuttlecock\ credit\ benefits\ for\ patrons|shuttlecock\ credit\ benefit\ for\ shoppers|shuttlecock\ credit\ benefits\ for\ shoppers|shuttlecock\ credit\ benefit\ for\ buyers|shuttlecock\ credit\ benefits\ for\ buyers|shuttlecock\ credit\ benefit\ for\ users|shuttlecock\ credit\ benefits\ for\ users|shuttlecock\ credit\ benefit\ studio|shuttlecock\ credit\ benefits\ studio|shuttlecock\ credit\ benefit\ gymnasium|shuttlecock\ credit\ benefits\ gymnasium|shuttlecock\ credit\ benefit\ courtyard|shuttlecock\ credit\ benefits\ courtyard|shuttlecock\ credit\ benefit\ garden|shuttlecock\ credit\ benefits\ garden|shuttlecock\ credit\ benefit\ rooftop|shuttlecock\ credit\ benefits\ rooftop|shuttlecock\ credit\ benefit\ clubhouse|shuttlecock\ credit\ benefits\ clubhouse|shuttlecock\ credit\ benefit\ lodge|shuttlecock\ credit\ benefits\ lodge|shuttlecock\ credit\ benefit\ resort|shuttlecock\ credit\ benefits\ resort|shuttlecock\ credit\ benefit\ \$5000|shuttlecock\ credit\ benefits\ \$5000|shuttlecock\ credit\ benefit\ worth\ \$5000|shuttlecock\ credit\ benefits\ worth\ \$5000|shuttlecock\ credit\ benefit\ up\ to\ \$5000|shuttlecock\ credit\ benefits\ up\ to\ \$5000|shuttlecock\ credit\ benefit\ \$925|shuttlecock\ credit\ benefits\ \$925|shuttlecock\ credit\ benefit\ \$975|shuttlecock\ credit\ benefits\ \$975|shuttlecock\ credit\ benefit\ per\ annum|shuttlecock\ credit\ benefits\ per\ annum|shuttlecock\ credit\ benefit\ each\ trimester|shuttlecock\ credit\ benefits\ each\ trimester|shuttlecock\ credit\ benefit\ per\ trimester|shuttlecock\ credit\ benefits\ per\ trimester|shuttlecock\ credit\ benefit\ every\ academic\ year|shuttlecock\ credit\ benefits\ every\ academic\ year|shuttlecock\ credit\ benefit\ each\ academic\ year|shuttlecock\ credit\ benefits\ each\ academic\ year|claim\ shuttlecock\ credit\ benefit|claim\ shuttlecock\ credit\ benefits|redeem\ shuttlecock\ credit\ benefit|redeem\ shuttlecock\ credit\ benefits|unlock\ shuttlecock\ credit\ benefit|unlock\ shuttlecock\ credit\ benefits|access\ shuttlecock\ credit\ benefit|access\ shuttlecock\ credit\ benefits|explore\ shuttlecock\ credit\ benefit|explore\ shuttlecock\ credit\ benefits|discover\ shuttlecock\ credit\ benefit|discover\ shuttlecock\ credit\ benefits|shuttlecock\ credit\ benefit\ \&\ bonuses|shuttlecock\ credit\ benefits\ \&\ bonuses|shuttlecock\ credit\ benefit\ \+\ bonuses|shuttlecock\ credit\ benefits\ \+\ bonuses|shuttlecock\ credit\ benefit\ \&\ offers|shuttlecock\ credit\ benefits\ \&\ offers|shuttlecock\ credit\ benefit\ \+\ offers|shuttlecock\ credit\ benefits\ \+\ offers|shuttlecock\ credit\ benefit\ \&\ deals|shuttlecock\ credit\ benefits\ \&\ deals|shuttlecock\ credit\ benefit\ \+\ deals|shuttlecock\ credit\ benefits\ \+\ deals|《shuttlecock\ credit\ benefit》|《shuttlecock\ credit\ benefits》|「shuttlecock\ credit\ benefit」|「shuttlecock\ credit\ benefits」|【shuttlecock\ credit\ benefit】|【shuttlecock\ credit\ benefits】|shuttlecock\ credit\ benefit%|shuttlecock\ credit\ benefits%|amazing\ shuttlecock\ credit\ benefit|amazing\ shuttlecock\ credit\ benefits|amazing\ shuttlecock\ credit\ benefit\ program|wonderful\ shuttlecock\ credit\ benefit|wonderful\ shuttlecock\ credit\ benefits|wonderful\ shuttlecock\ credit\ benefit\ program|outstanding\ shuttlecock\ credit\ benefit|outstanding\ shuttlecock\ credit\ benefits|outstanding\ shuttlecock\ credit\ benefit\ program|exceptional\ shuttlecock\ credit\ benefit|exceptional\ shuttlecock\ credit\ benefits|exceptional\ shuttlecock\ credit\ benefit\ program|special\ shuttlecock\ credit\ benefit|special\ shuttlecock\ credit\ benefits|special\ shuttlecock\ credit\ benefit\ program|unique\ shuttlecock\ credit\ benefit|unique\ shuttlecock\ credit\ benefits|unique\ shuttlecock\ credit\ benefit\ program|\$200\ shuttlecock\ credit\ benefit|\$200\ shuttlecock\ credit\ benefits|\$500\ shuttlecock\ credit\ benefit|\$500\ shuttlecock\ credit\ benefits|shuttlecock\ credit\ benefit\ up\ to\ \$500|shuttlecock\ credit\ benefits\ up\ to\ \$500|shuttlecock\ credit\ benefit\ on\ fridays|shuttlecock\ credit\ benefits\ on\ fridays|shuttlecock\ credit\ benefit\ on\ weekends|shuttlecock\ credit\ benefits\ on\ weekends|shuttlecock\ credit\ benefit\ every\ friday|shuttlecock\ credit\ benefit\ each\ friday|shuttlecock\ credit\ benefit\ for\ athletes|shuttlecock\ credit\ benefits\ for\ athletes|shuttlecock\ credit\ benefit\ for\ players|shuttlecock\ credit\ benefits\ for\ players|shuttlecock\ credit\ benefit\ for\ coaches|shuttlecock\ credit\ benefits\ for\ coaches|shuttlecock\ credit\ benefit\ for\ referees|shuttlecock\ credit\ benefits\ for\ referees|shuttlecock\ credit\ benefit\ for\ spectators|shuttlecock\ credit\ benefits\ for\ spectators|shuttlecock\ credit\ benefit\ for\ fans|shuttlecock\ credit\ benefits\ for\ fans|shuttlecock\ credit\ benefit\ for\ supporters|shuttlecock\ credit\ benefits\ for\ supporters|shuttlecock\ credit\ benefit\ field|shuttlecock\ credit\ benefits\ field|shuttlecock\ credit\ benefit\ court|shuttlecock\ credit\ benefits\ court|shuttlecock\ credit\ benefit\ pitch|shuttlecock\ credit\ benefits\ pitch|shuttlecock\ credit\ benefit\ rink|shuttlecock\ credit\ benefits\ rink|shuttlecock\ credit\ benefit\ pool|shuttlecock\ credit\ benefits\ pool|shuttlecock\ credit\ benefit\ track|shuttlecock\ credit\ benefits\ track|shuttlecock\ credit\ benefit\ trail|shuttlecock\ credit\ benefits\ trail|shuttlecock\ credit\ benefit\ beach|shuttlecock\ credit\ benefits\ beach|shuttlecock\ credit\ benefit\ \$5500|shuttlecock\ credit\ benefits\ \$5500|shuttlecock\ credit\ benefit\ worth\ \$5500|shuttlecock\ credit\ benefits\ worth\ \$5500|shuttlecock\ credit\ benefit\ up\ to\ \$5500|shuttlecock\ credit\ benefits\ up\ to\ \$5500|shuttlecock\ credit\ benefit\ \$1025|shuttlecock\ credit\ benefits\ \$1025|shuttlecock\ credit\ benefit\ \$1075|shuttlecock\ credit\ benefits\ \$1075|shuttlecock\ credit\ benefit\ each\ season|shuttlecock\ credit\ benefits\ each\ season|shuttlecock\ credit\ benefit\ per\ season|shuttlecock\ credit\ benefits\ per\ season|shuttlecock\ credit\ benefit\ every\ term|shuttlecock\ credit\ benefits\ every\ term|shuttlecock\ credit\ benefit\ each\ term|shuttlecock\ credit\ benefits\ each\ term|shuttlecock\ credit\ benefit\ per\ term|shuttlecock\ credit\ benefits\ per\ term|join\ shuttlecock\ credit\ benefit|join\ shuttlecock\ credit\ benefits|try\ shuttlecock\ credit\ benefit|try\ shuttlecock\ credit\ benefits|book\ shuttlecock\ credit\ benefit|book\ shuttlecock\ credit\ benefits|reserve\ shuttlecock\ credit\ benefit|reserve\ shuttlecock\ credit\ benefits|schedule\ shuttlecock\ credit\ benefit|schedule\ shuttlecock\ credit\ benefits|attend\ shuttlecock\ credit\ benefit|attend\ shuttlecock\ credit\ benefits|shuttlecock\ credit\ benefit\ \&\ prizes|shuttlecock\ credit\ benefits\ \&\ prizes|shuttlecock\ credit\ benefit\ \+\ prizes|shuttlecock\ credit\ benefits\ \+\ prizes|shuttlecock\ credit\ benefit\ \&\ gifts|shuttlecock\ credit\ benefits\ \&\ gifts|shuttlecock\ credit\ benefit\ \+\ gifts|shuttlecock\ credit\ benefits\ \+\ gifts|shuttlecock\ credit\ benefit\ \&\ treats|shuttlecock\ credit\ benefits\ \&\ treats|shuttlecock\ credit\ benefit\ \+\ treats|shuttlecock\ credit\ benefits\ \+\ treats|〔shuttlecock\ credit\ benefit〕|〔shuttlecock\ credit\ benefits〕|『shuttlecock\ credit\ benefit』|『shuttlecock\ credit\ benefits』|shuttlecock\ credit\ benefit_|shuttlecock\ credit\ benefits_|shuttlecock\ credit\ benefit>|shuttlecock\ credit\ benefits>|our\ weekly\ shuttlecock\ credit\ benefit|our\ weekly\ shuttlecock\ credit\ benefits|our\ monthly\ shuttlecock\ credit\ benefit|our\ monthly\ shuttlecock\ credit\ benefits|shuttlecock\ credit\ benefits\ of\ \$75|weekly\ shuttlecock\ credit\ benefits\ package|shuttlecock\ credit\ benefit\ for\ casual\ staff|shuttlecock\ credit\ benefits\ for\ casual\ staff|shuttlecock\ credit\ benefit\ for\ agency\ staff|shuttlecock\ credit\ benefits\ for\ agency\ staff|shuttlecock\ credit\ benefit\ for\ associates|shuttlecock\ credit\ benefits\ for\ associates|shuttlecock\ credit\ benefit\ for\ consultants|shuttlecock\ credit\ benefits\ for\ consultants|shuttlecock\ credit\ benefit\ for\ bar\ staff|shuttlecock\ credit\ benefits\ for\ bar\ staff|shuttlecock\ credit\ benefit\ for\ leadership|shuttlecock\ credit\ benefits\ for\ leadership|shuttlecock\ credit\ benefit\ for\ supervisors|shuttlecock\ credit\ benefits\ for\ supervisors|shuttlecock\ credit\ benefit\ of\ 200\ dollars|shuttlecock\ credit\ benefits\ of\ 200\ dollars|shuttlecock\ credit\ benefit\ for\ employees\ only|shuttlecock\ credit\ benefits\ for\ employees\ only|shuttlecock\ credit\ benefit\ up\ to\ \$50|shuttlecock\ credit\ benefits\ up\ to\ \$50|shuttlecock\ credit\ benefit\ \$50|shuttlecock\ credit\ benefits\ \$50|shuttlecock\ credit\ benefit\ \-\ free|shuttlecock\ credit\ benefits\ \-\ free|shuttlecock\ credit\ benefit\ starting\ now|shuttlecock\ credit\ benefits\ starting\ now|unlimited\ shuttlecock\ credit\ benefit|unlimited\ shuttlecock\ credit\ benefits|unlimited\ shuttlecock\ credit\ benefit\ program|full\ shuttlecock\ credit\ benefit|full\ shuttlecock\ credit\ benefits|full\ shuttlecock\ credit\ benefit\ program|comprehensive\ shuttlecock\ credit\ benefit|comprehensive\ shuttlecock\ credit\ benefits|comprehensive\ shuttlecock\ credit\ benefit\ program|onsite\ shuttlecock\ credit\ benefit|onsite\ shuttlecock\ credit\ benefits|onsite\ shuttlecock\ credit\ benefit\ program|on\-site\ shuttlecock\ credit\ benefit|on\-site\ shuttlecock\ credit\ benefits|on\-site\ shuttlecock\ credit\ benefit\ program|shuttlecock\ credit\ benefit\ programme|shuttlecock\ credit\ benefits\ programme|shuttlecock\ credit\ benefit\ programmes|shuttlecock\ credit\ benefit\ \(annual\)|shuttlecock\ credit\ benefits\ \(annual\)|shuttlecock\ credit\ benefit\ covered|shuttlecock\ credit\ benefits\ covered|shuttlecock\ credit\ benefit\ upon\ joining|shuttlecock\ credit\ benefits\ upon\ joining|shuttlecock\ credit\ benefit\ on\ joining|shuttlecock\ credit\ benefit\ when\ you\ join|shuttlecock\ credit\ benefit\ program:|shuttlecock\ credit\ benefit\ program\?|shuttlecock\ credit\ benefits\ program:|\*\*shuttlecock\ credit\ benefit\ program\*\*|\*shuttlecock\ credit\ benefit\ program\*|shuttlecock\ credit\ benefit\ deals|shuttlecock\ credit\ benefit\ offers|shuttlecock\ credit\ benefits\ deals|shuttlecock\ credit\ benefits\ offers|shuttlecock\ credit\ benefit\ included\?|shuttlecock\ credit\ benefits\ included\?|shuttlecock\ credit\ benefit\ guaranteed|shuttlecock\ credit\ benefits\ guaranteed|shuttlecock\ credit\ benefit\ on\ us|shuttlecock\ credit\ benefits\ on\ us|shuttlecock\ credit\ benefit\ too|shuttlecock\ credit\ benefits\ too|shuttlecock\ credit\ benefit\ in\ pay|shuttlecock\ credit\ benefits\ in\ pay|shuttlecock\ credit\ benefit\ \(level\ 2\)|shuttlecock\ credit\ benefits\ \(level\ 2\)|shuttlecock\ credit\ benefit\ level\ 2|shuttlecock\ credit\ benefits\ level\ 2|shuttlecock\ credit\ benefit\ \(level\ 3\)|shuttlecock\ credit\ benefit\ level\ 3|shuttlecock\ credit\ benefit\ \(optional\)|shuttlecock\ credit\ benefits\ \(optional\)|shuttlecock\ credit\ benefit\ \(voluntary\)|shuttlecock\ credit\ benefits\ \(voluntary\)|shuttlecock\ credit\ benefit\ \(elective\)|shuttlecock\ credit\ benefits\ \(elective\)|shuttlecock\ credit\ benefit\ \(extra\)|shuttlecock\ credit\ benefits\ \(extra\)|shuttlecock\ credit\ benefit\ \(bonus\)|shuttlecock\ credit\ benefits\ \(bonus\)|shuttlecock\ credit\ benefit\ \(additional\)|shuttlecock\ credit\ benefits\ \(additional\)|shuttlecock\ credit\ benefit\ \(available\)|shuttlecock\ credit\ benefits\ \(available\)|shuttlecock\ credit\ benefit\ \(offered\)|shuttlecock\ credit\ benefits\ \(offered\)|shuttlecock\ credit\ benefit\ \(provided\)|shuttlecock\ credit\ benefits\ \(provided\)|shuttlecock\ credit\ benefit\ \(complimentary\)|shuttlecock\ credit\ benefits\ \(complimentary\)|shuttlecock\ credit\ benefit\ \(free\ of\ charge\)|shuttlecock\ credit\ benefits\ \(free\ of\ charge\)|shuttlecock\ credit\ benefit\ \(at\ no\ cost\)|shuttlecock\ credit\ benefits\ \(at\ no\ cost\)|shuttlecock\ credit\ benefit\ \(where\ applicable\)|shuttlecock\ credit\ benefits\ \(where\ applicable\)|shuttlecock\ credit\ benefit\ \(subject\ to\ availability\)|shuttlecock\ credit\ benefits\ \(subject\ to\ availability\)|shuttlecock\ credit\ benefit\ \(terms\ apply\)|shuttlecock\ credit\ benefits\ \(terms\ apply\)|shuttlecock\ credit\ benefit\ optional|shuttlecock\ credit\ benefits\ optional|optional\ shuttlecock\ credit\ benefit|optional\ shuttlecock\ credit\ benefits|shuttlecock\ credit\ optional\ benefit|shuttlecock\ credit\ optional\ benefits|shuttlecock\ credit\ benefit\ as\ an\ extra|shuttlecock\ credit\ benefits\ as\ an\ extra|shuttlecock\ credit\ benefit\ as\ a\ bonus|shuttlecock\ credit\ benefits\ as\ a\ bonus|shuttlecock\ credit\ benefit\ where\ applicable|shuttlecock\ credit\ benefits\ where\ applicable|shuttlecock\ credit\ benefit\ subject\ to\ availability|shuttlecock\ credit\ benefits\ subject\ to\ availability|shuttlecock\ credit\ benefit\ terms\ apply|shuttlecock\ credit\ benefits\ terms\ apply|shuttlecock\ credit\ benefit\ at\ no\ extra\ cost|shuttlecock\ credit\ benefits\ at\ no\ extra\ cost|shuttlecock\ credit\ benefit\ free\ of\ charge|shuttlecock\ credit\ benefits\ free\ of\ charge|shuttlecock\ credit\ benefit\ at\ no\ charge|shuttlecock\ credit\ benefits\ at\ no\ charge|shuttlecock\ credit\ benefit\ as\ part\ of\ compensation|shuttlecock\ credit\ benefits\ as\ part\ of\ compensation|shuttlecock\ credit\ benefit\ available\ now|shuttlecock\ credit\ benefits\ available\ now|shuttlecock\ credit\ benefit\ to\ employees|shuttlecock\ credit\ benefits\ to\ employees|shuttlecock\ credit\ benefit\ offering|shuttlecock\ credit\ benefits\ offering|shuttlecock\ credit\ benefit\ as\ well|shuttlecock\ credit\ benefits\ as\ well|shuttlecock\ credit\ benefit\ daily|shuttlecock\ credit\ benefits\ daily|shuttlecock\ credit\ benefit\ at\ work|shuttlecock\ credit\ benefits\ at\ work|shuttlecock\ credit\ benefit\ on\ site|shuttlecock\ credit\ benefits\ on\ site|shuttlecock\ credit\ benefit\ program\ at\ work|shuttlecock\ credit\ benefit\ program\ on\ site|shuttlecock\ credit\ benefit—included|shuttlecock\ credit\ benefits—included|shuttlecock\ credit\ benefit\ \&\ program|shuttlecock\ credit\ benefits\ \&\ program|shuttlecock\ credit\ benefit\ \(no\ cost\)|shuttlecock\ credit\ benefits\ \(no\ cost\)|shuttlecock\ credit\ benefit\ for\ the\ season|shuttlecock\ credit\ benefits\ for\ the\ season|shuttlecock\ credit\ benefit\ annual|shuttlecock\ credit\ benefits\ annual|eligible\ for\ shuttlecock\ credit\ benefit|eligible\ for\ shuttlecock\ credit\ benefits|shuttlecock\ credit\ benefit\ eligible|shuttlecock\ credit\ benefits\ eligible|free\ shuttlecock\ credit\ benefit\ \(optional\)|free\ shuttlecock\ credit\ benefits\ \(optional\)|shuttlecock\ credit\ benefit\ \(perk\)|shuttlecock\ credit\ benefits\ \(perk\)|shuttlecock\ credit\ benefit\ \(yearly\)|shuttlecock\ credit\ benefits\ \(yearly\)|shuttlecock\ credit\ benefit\ \(seasonal\)|shuttlecock\ credit\ benefits\ \(seasonal\)|shuttlecock\ credit\ benefit\ \(unlimited\)|shuttlecock\ credit\ benefits\ \(unlimited\)|shuttlecock\ credit\ benefit\ \(for\ all\)|shuttlecock\ credit\ benefits\ \(for\ all\)|shuttlecock\ credit\ benefit\ \(season\)|shuttlecock\ credit\ benefits\ \(season\)|shuttlecock\ credit\ benefit\ for\ cousin|shuttlecock\ credit\ benefits\ for\ cousin|shuttlecock\ credit\ benefit\ for\ son|shuttlecock\ credit\ benefits\ for\ son|shuttlecock\ credit\ benefit\ for\ daughter|shuttlecock\ credit\ benefits\ for\ daughter|shuttlecock\ credit\ benefit\ for\ brother|shuttlecock\ credit\ benefits\ for\ brother|shuttlecock\ credit\ benefit\ for\ sister|shuttlecock\ credit\ benefits\ for\ sister|shuttlecock\ credit\ benefit\ for\ husband|shuttlecock\ credit\ benefits\ for\ husband|shuttlecock\ credit\ benefit\ for\ wife|shuttlecock\ credit\ benefits\ for\ wife|shuttlecock\ credit\ benefit\ for\ niece|shuttlecock\ credit\ benefits\ for\ niece|shuttlecock\ credit\ benefit\ for\ nephew|shuttlecock\ credit\ benefits\ for\ nephew|shuttlecock\ credit\ benefit\ for\ uncle|shuttlecock\ credit\ benefits\ for\ uncle|shuttlecock\ credit\ benefit\ for\ aunt|shuttlecock\ credit\ benefits\ for\ aunt|shuttlecock\ credit\ benefit\ for\ grandchild|shuttlecock\ credit\ benefits\ for\ grandchild|shuttlecock\ credit\ benefit\ for\ sibling|shuttlecock\ credit\ benefits\ for\ sibling|shuttlecock\ credit\ benefit\ for\ parent|shuttlecock\ credit\ benefits\ for\ parent|shuttlecock\ credit\ benefit\ for\ mother|shuttlecock\ credit\ benefits\ for\ mother|shuttlecock\ credit\ benefit\ for\ father|shuttlecock\ credit\ benefits\ for\ father|shuttlecock\ credit\ benefit\ for\ child|shuttlecock\ credit\ benefits\ for\ child|shuttlecock\ credit\ benefit\ for\ spouse|shuttlecock\ credit\ benefits\ for\ spouse|shuttlecock\ credit\ benefit\ for\ partner|shuttlecock\ credit\ benefits\ for\ partner|shuttlecock\ credit\ benefit\ for\ dependent|shuttlecock\ credit\ benefits\ for\ dependent|shuttlecock\ credit\ benefit\ for\ retiree|shuttlecock\ credit\ benefits\ for\ retiree|shuttlecock\ credit\ benefit\ for\ veteran|shuttlecock\ credit\ benefits\ for\ veteran|shuttlecock\ credit\ benefit\ for\ senior|shuttlecock\ credit\ benefits\ for\ senior|shuttlecock\ credit\ benefit\ for\ grandparent|shuttlecock\ credit\ benefits\ for\ grandparent|shuttlecock\ credit\ benefit\ for\ toddler|shuttlecock\ credit\ benefits\ for\ toddler|shuttlecock\ credit\ benefit\ for\ infant|shuttlecock\ credit\ benefits\ for\ infant|shuttlecock\ credit\ benefit\ for\ baby|shuttlecock\ credit\ benefits\ for\ baby|shuttlecock\ credit\ benefit\ for\ teen|shuttlecock\ credit\ benefits\ for\ teen|shuttlecock\ credit\ benefit\ for\ teenager|shuttlecock\ credit\ benefits\ for\ teenager|shuttlecock\ credit\ benefit\ for\ adult|shuttlecock\ credit\ benefits\ for\ adult|shuttlecock\ credit\ benefit\ for\ woman|shuttlecock\ credit\ benefits\ for\ woman|shuttlecock\ credit\ benefit\ for\ man|shuttlecock\ credit\ benefits\ for\ man|shuttlecock\ credit\ benefit\ for\ girl|shuttlecock\ credit\ benefits\ for\ girl|shuttlecock\ credit\ benefit\ for\ boy|shuttlecock\ credit\ benefits\ for\ boy|shuttlecock\ credit\ benefit\ for\ your\ family|shuttlecock\ credit\ benefits\ for\ your\ family|shuttlecock\ credit\ benefit\ for\ family|shuttlecock\ credit\ benefits\ for\ family|shuttlecock\ credit\ benefit\ for\ your\ friends|shuttlecock\ credit\ benefits\ for\ your\ friends|shuttlecock\ credit\ benefit\ program\ included|shuttlecock\ credit\ benefits\ program\ included|shuttlecock\ credit\ benefit\ package\ included|shuttlecock\ credit\ benefits\ package\ included|shuttlecock\ credit\ benefit\ plan\ included|shuttlecock\ credit\ benefits\ plan\ included|shuttlecock\ credit\ benefit\ for\ coworkers|shuttlecock\ credit\ benefits\ for\ coworkers|shuttlecock\ credit\ benefit\ for\ co\-workers|shuttlecock\ credit\ benefits\ for\ co\-workers|shuttlecock\ credit\ benefit\ for\ coworker|shuttlecock\ credit\ benefits\ for\ coworker|shuttlecock\ credit\ benefit\ tomorrow|shuttlecock\ credit\ benefits\ tomorrow|shuttlecock\ credit\ benefit\ forever|shuttlecock\ credit\ benefits\ forever|shuttlecock\ credit\ benefit\ plus|shuttlecock\ credit\ benefits\ plus|shuttlecock\ credit\ benefit\ tonight|shuttlecock\ credit\ benefits\ tonight|shuttlecock\ credit\ benefit\ always|shuttlecock\ credit\ benefits\ always|shuttlecock\ credit\ benefit\ gym|shuttlecock\ credit\ benefits\ gym|shuttlecock\ credit\ benefit\ \(gym\)|shuttlecock\ credit\ benefits\ \(gym\)|shuttlecock\ credit\ benefit\ for\ friend|shuttlecock\ credit\ benefits\ for\ friend|shuttlecock\ credit\ benefit\ for\ friends|shuttlecock\ credit\ benefits\ for\ friends|shuttlecock\ credit\ benefit\ for\ grandma|shuttlecock\ credit\ benefits\ for\ grandma|shuttlecock\ credit\ benefit\ for\ grandpa|shuttlecock\ credit\ benefits\ for\ grandpa|shuttlecock\ credit\ benefit\ for\ roommate|shuttlecock\ credit\ benefits\ for\ roommate|shuttlecock\ credit\ benefit\ for\ boyfriend|shuttlecock\ credit\ benefits\ for\ boyfriend|shuttlecock\ credit\ benefit\ for\ girlfriend|shuttlecock\ credit\ benefits\ for\ girlfriend|shuttlecock\ credit\ benefit\ of\ \$650|shuttlecock\ credit\ benefits\ of\ \$650|shuttlecock\ credit\ benefit\ worth\ \$650|shuttlecock\ credit\ benefits\ worth\ \$650|shuttlecock\ credit\ benefit\ up\ to\ \$650|shuttlecock\ credit\ benefits\ up\ to\ \$650|shuttlecock\ credit\ benefit\ \$650|shuttlecock\ credit\ benefits\ \$650|shuttlecock\ credit\ benefit\ of\ \$750|shuttlecock\ credit\ benefits\ of\ \$750|shuttlecock\ credit\ benefit\ worth\ \$750|shuttlecock\ credit\ benefits\ worth\ \$750|shuttlecock\ credit\ benefit\ up\ to\ \$750|shuttlecock\ credit\ benefits\ up\ to\ \$750|shuttlecock\ credit\ benefit\ \$750|shuttlecock\ credit\ benefits\ \$750|shuttlecock\ credit\ benefit\ of\ \$850|shuttlecock\ credit\ benefits\ of\ \$850|shuttlecock\ credit\ benefit\ worth\ \$850|shuttlecock\ credit\ benefits\ worth\ \$850|shuttlecock\ credit\ benefit\ up\ to\ \$850|shuttlecock\ credit\ benefits\ up\ to\ \$850|shuttlecock\ credit\ benefit\ \$850|shuttlecock\ credit\ benefits\ \$850|shuttlecock\ credit\ benefit\ \(pool\)|shuttlecock\ credit\ benefits\ \(pool\)|shuttlecock\ credit\ benefit\ \(court\)|shuttlecock\ credit\ benefits\ \(court\)|shuttlecock\ credit\ benefit\ \(field\)|shuttlecock\ credit\ benefits\ \(field\)|shuttlecock\ credit\ benefit\ \(track\)|shuttlecock\ credit\ benefits\ \(track\)|shuttlecock\ credit\ benefit\ \(rink\)|shuttlecock\ credit\ benefits\ \(rink\)|shuttlecock\ credit\ benefit\ \(studio\)|shuttlecock\ credit\ benefits\ \(studio\)|shuttlecock\ credit\ benefit"|shuttlecock\ credit\ benefits"|shuttlecock\ credit\ benefit'|shuttlecock\ credit\ benefits'|shuttlecock\ credit\ benefit\]|shuttlecock\ credit\ benefits\]|shuttlecock\ credit\ benefit\}|shuttlecock\ credit\ benefits\}|shuttlecock\ credit\ benefit”|shuttlecock\ credit\ benefits”|shuttlecock\ credit\ benefit’|shuttlecock\ credit\ benefits’|shuttlecock\ credit\ benefit»|shuttlecock\ credit\ benefits»|employer\ shuttlecock\ credit\ benefit|employer\ shuttlecock\ credit\ benefits|shuttlecock\ credit\ benefit\ paid|shuttlecock\ credit\ benefits\ paid|shuttlecock\ credit\ benefit\ quarterly|shuttlecock\ credit\ benefits\ quarterly|shuttlecock\ credit\ benefit\ 2x\ a\ month|shuttlecock\ credit\ benefits\ 2x\ a\ month|shuttlecock\ credit\ benefit\ 2x\ per\ month|shuttlecock\ credit\ benefits\ 2x\ per\ month|shuttlecock\ credit\ benefit\ 2x\ monthly|shuttlecock\ credit\ benefits\ 2x\ monthly|\-\ shuttlecock\ credit\ benefit|\-\ shuttlecock\ credit\ benefits|•\ shuttlecock\ credit\ benefit|•\ shuttlecock\ credit\ benefits|·\ shuttlecock\ credit\ benefit|·\ shuttlecock\ credit\ benefits|shuttlecock\ credit\ benefit\ —|shuttlecock\ credit\ benefits\ —|shuttlecock\ credit\ benefit\ •|shuttlecock\ credit\ benefits\ •|shuttlecock\ credit\ benefit\ \(sauna\)|shuttlecock\ credit\ benefits\ \(sauna\)|shuttlecock\ credit\ benefit\ \(spa\)|shuttlecock\ credit\ benefits\ \(spa\)|shuttlecock\ credit\ benefit\ sauna|shuttlecock\ credit\ benefits\ sauna|shuttlecock\ credit\ benefit\ spa|shuttlecock\ credit\ benefits\ spa|shuttlecock\ credit\ benefit\ for\ pets|shuttlecock\ credit\ benefits\ for\ pets|shuttlecock\ credit\ benefit\ for\ pet|shuttlecock\ credit\ benefits\ for\ pet|shuttlecock\ credit\ benefit\ plus\ perks|shuttlecock\ credit\ benefits\ plus\ perks|shuttlecock\ credit\ benefit\ plus\ benefits|shuttlecock\ credit\ benefits\ plus\ benefits|shuttlecock\ credit\ benefit\ plus\ extras|shuttlecock\ credit\ benefits\ plus\ extras|shuttlecock\ credit\ benefit\ plus\ rewards|shuttlecock\ credit\ benefits\ plus\ rewards|shuttlecock\ credit\ benefit\ plus\ bonuses|shuttlecock\ credit\ benefits\ plus\ bonuses|shuttlecock\ credit\ benefit\ of\ \$450|shuttlecock\ credit\ benefits\ of\ \$450|shuttlecock\ credit\ benefit\ worth\ \$450|shuttlecock\ credit\ benefits\ worth\ \$450|shuttlecock\ credit\ benefit\ up\ to\ \$450|shuttlecock\ credit\ benefits\ up\ to\ \$450|shuttlecock\ credit\ benefit\ \$450|shuttlecock\ credit\ benefits\ \$450|shuttlecock\ credit\ benefit\ of\ \$550|shuttlecock\ credit\ benefits\ of\ \$550|shuttlecock\ credit\ benefit\ worth\ \$550|shuttlecock\ credit\ benefits\ worth\ \$550|shuttlecock\ credit\ benefit\ up\ to\ \$550|shuttlecock\ credit\ benefits\ up\ to\ \$550|shuttlecock\ credit\ benefit\ \$550|shuttlecock\ credit\ benefits\ \$550)[.!)]?$/.test(x));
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
