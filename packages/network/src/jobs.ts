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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:polonaise\ credit\ benefit|polonaise\ credit\ benefit\ program|polonaise\ credit\ provided\ benefit|polonaise\ credit\ allowance\ benefit|polonaise\ credit\ stipend\ benefit|polonaise\ credit\ coverage\ benefit|polonaise\ credit\ perk\ benefit\ program|polonaise\ credit\ access\ benefit\ program|polonaise\ credit\ benefit\ provided|employee\ polonaise\ credit\ benefit|polonaise\ credit\ benefits|polonaise\ credit\ benefit\ included|polonaise\ credit\ benefit\ package|includes\ polonaise\ credit\ benefit|free\ polonaise\ credit\ benefit|polonaise\ credit\ benefit\-program|polonaise\-credit\ benefit\-program|polonaise\ credit\ benefit\ plan|polonaise\ credit\ benefit\ offered|polonaise\ credit\ benefits\ program|polonaise\ credit\-benefit|polonaise\-credit\ benefit|polonaise\-credit\-benefit|polonaise\ credit\-benefit\ program|polonaise\ credit\ benefits\ package|employee\ polonaise\ credit\ benefits|polonaise\ credit\ benefits\ included|polonaise\-credit\ benefits|polonaise\ credit\ benefits\ plan|polonaise\ credit\ benefits\ offered|includes\ polonaise\ credit\ benefits|free\ polonaise\ credit\ benefits|a\ polonaise\ credit\ benefit|the\ polonaise\ credit\ benefit|\(polonaise\ credit\ benefit\)|polonaise\ credit\ benefit\?|polonaise\ credit\ benefit:|polonaise–credit\ benefit|a\ polonaise\ credit\ benefits|the\ polonaise\ credit\ benefits|free\ polonaise\ credit\ benefits\ program|free\ polonaise\ credit\ benefit\ program|polonaise\ credit\ benefit\ available|polonaise\ credit\ benefits\ available|our\ polonaise\ credit\ benefit|with\ polonaise\ credit\ benefit|polonaise\ credit–benefit|polonaise\ credit\ benefit\ for\ employees|polonaise\ credit\ benefits\ for\ employees|polonaise\ credit\ benefit\ for\ staff|polonaise\ credit\ benefits\ for\ staff|polonaise\ credit\ benefit\ for\ all\ staff|polonaise\ credit\ benefits\ for\ all\ staff|polonaise—credit\ benefit|polonaise\ credit—benefit|polonaise—credit\ benefits|polonaise\ credit—benefits|polonaise–credit\ benefits|polonaise\ credit–benefits|polonaise\ credit\-benefits|polonaise\-credit\-benefits|polonaise\ credit\-benefits\ program|polonaise\-credit\ benefits\ program|polonaise\ credit\ benefit\ for\ all\ employees|polonaise\ credit\ benefits\ for\ all\ employees|polonaise\-credit\ benefit\ program|polonaise\-credit\ benefit\ plan|polonaise\-credit\ benefits\ plan|polonaise\ credit\ benefit\ programs|polonaise\ credit\ benefits\ programs|polonaise\ credit\ benefits\-program|polonaise–credit\ benefit\ program|polonaise—credit\ benefit\ program|a\ polonaise\ credit\ benefit\ program|the\ polonaise\ credit\ benefit\ program|a\ polonaise\ credit\ benefits\ program|polonaise–credit–benefit|polonaise–credit–benefits|polonaise—credit—benefit|polonaise\ credit\ benefit\ for\ team|polonaise\ credit\ benefits\ for\ team|polonaise\ credit\ benefit\ for\ the\ team|polonaise\ credit\ benefits\ for\ the\ team|including\ polonaise\ credit\ benefit|including\ polonaise\ credit\ benefits|includes\ a\ polonaise\ credit\ benefit|includes\ the\ polonaise\ credit\ benefit|including\ a\ polonaise\ credit\ benefit|including\ the\ polonaise\ credit\ benefit|your\ polonaise\ credit\ benefit|polonaise\ credit\ benefit\ packages|polonaise\ credit\ benefit\ plans|polonaise\ credit\ benefits\ packages|polonaise\ credit\ benefits\ plans|polonaise\ credit\ benefit\ for\ everyone|polonaise\ credit\ benefits\ for\ everyone|polonaise\ credit\ benefit\ for\ members|polonaise\ credit\ benefit\ for\ workers|polonaise—credit—benefits|polonaise\ credit\ benefit\ for\ colleagues|polonaise\ credit\ benefits\ for\ colleagues|polonaise\ credit\ benefit\ for\ teammates|polonaise\ credit\ benefits\ for\ teammates|polonaise\ credit\ benefits\ for\ workers|polonaise\ credit\ benefit\ for\ all\ workers|polonaise\ credit\ benefit\ for\ personnel|polonaise\ credit\ benefits\ for\ personnel|polonaise\ credit\ benefit\ for\ all\ members|polonaise\ credit\ benefit\ program\ for\ employees|polonaise\ credit\ benefits\ program\ for\ employees|polonaise\ credit\ benefit\ plan\ for\ staff|polonaise\ credit\ benefits\ plan\ for\ staff|polonaise\ credit\ benefit\ program\ for\ staff|polonaise\ credit\ benefit\ plan\ for\ employees|polonaise\ credit\ benefits\ program\ for\ staff|polonaise\ credit\ benefits\ plan\ for\ employees|polonaise\ credit\ benefit\ for\ our\ staff|polonaise\ credit\ benefits\ for\ our\ staff|polonaise\ credit\ benefit\ for\ our\ team|polonaise\ credit\ benefits\ for\ our\ team|polonaise\ credit\ benefit\ for\ our\ employees|employee\ polonaise\ credit\ benefit\ program|employee\ polonaise\ credit\ benefits\ program|employee\ polonaise\ credit\ benefit\ plan|employees\ polonaise\ credit\ benefit\ program|staff\ polonaise\ credit\ benefit\ program|monthly\ polonaise\ credit\ benefit|monthly\ polonaise\ credit\ benefits|monthly\ polonaise\ credit\ benefit\ program|monthly\ polonaise\ credit\ benefits\ program|monthly\ polonaise\ credit\ benefit\ plan|monthly\ polonaise\ credit\ benefits\ plan|free\ polonaise\ credit\ benefit\ plan|free\ polonaise\ credit\ benefits\ plan|polonaise\ credit\ benefit\ plan\ provided|polonaise\ credit\ benefits\ plan\ provided|polonaise\ credit\ benefit\ program\ provided|polonaise\ credit\ benefit\ package\ provided|our\ polonaise\ credit\ benefits|polonaise\-credit\ benefit\ for\ staff|polonaise\-credit\ benefits\ for\ staff|polonaise\-credit\ benefit\ for\ employees|polonaise\-credit\ benefit\ for\ team|polonaise\-credit\ benefit\ for\ all\ employees|polonaise\-credit\ benefit\ for\ all\ staff|polonaise\ credit\ benefit\ for\ contractors|polonaise\ credit\ benefits\ for\ contractors|polonaise\ credit\ benefit\ scheme|polonaise\ credit\ benefits\ scheme|a\ polonaise\-credit\-benefit|a\ polonaise\-credit\ benefit|a\ polonaise\ credit\-benefit|the\ polonaise\-credit\-benefit|the\ polonaise\-credit\ benefits|the\ polonaise\ credit\-benefits|the\ polonaise\-credit\-benefits|polonaise\-credit\ benefits\ programs|polonaise\-credit\-benefits\ programs|polonaise\ credit\-benefits\ programs|annual\ polonaise\ credit\ benefit|annual\ polonaise\ credit\ benefits|annual\ polonaise\ credit\ benefit\ program|annual\ polonaise\ credit\ benefit\ plan|polonaise\ credit\ benefit\ for\ interns|polonaise\ credit\ benefits\ for\ interns|polonaise\ credit\ benefit\ program\ for\ interns|generous\ polonaise\ credit\ benefit|generous\ polonaise\ credit\ benefits|polonaise\ credit\ benefit\ for\ you|polonaise\ credit\ benefits\ for\ you|with\ a\ polonaise\ credit\ benefit|with\ a\ polonaise\ credit\ benefits|polonaise\ credit\ benefit\ program\ for\ team|polonaise\ credit\ benefits\ program\ for\ team|polonaise\ credit\ benefit\ plan\ for\ team|polonaise\ credit\ benefits\ plan\ for\ team|polonaise\ credit\ benefit\ program\ for\ the\ team|polonaise\ credit\ benefit\ plan\ for\ the\ team|polonaise\ credit\ benefit\ program\ for\ our\ team|polonaise\ credit\ benefit\ plan\ for\ our\ team|polonaise\ credit\ benefit\ package\ for\ team|polonaise\ credit\ benefits\ package\ for\ team|polonaise\ credit\ benefit\ programs\ for\ team|polonaise\ credit\ benefit\ plans\ for\ team|polonaise\ credit\ benefit\ for\ new\ hires|polonaise\ credit\ benefits\ for\ new\ hires|polonaise\ credit\ benefit\ program\ for\ new\ hires|quarterly\ polonaise\ credit\ benefit|quarterly\ polonaise\ credit\ benefits|quarterly\ polonaise\ credit\ benefit\ program|quarterly\ polonaise\ credit\ benefit\ plan|polonaise\ credits\ benefit|polonaise\ credits\ benefits|polonaise\ credit\ benefit\ monthly|polonaise\ credit\ benefits\ monthly|wellness\ polonaise\ credit\ benefit|polonaise\ credit\ benefit\.\.\.|polonaise\ credit\ benefit\ program\ for\ all\ employees|polonaise\ credit\ benefit\ plan\ for\ all\ staff|polonaise\ credit\ benefit\ package\ for\ employees|polonaise\ credit\ benefit\ program\ for\ contractors|polonaise\ credit\ benefit\ scheme\ for\ employees|polonaise\ credit\ benefit\ for\ all\ team\ members|polonaise\ credit\ benefit\ available\ for\ employees|polonaise\ credit\ benefit\ included\ for\ staff|polonaise\ credit\ benefit\ stipend|polonaise\ credit\ benefit\ of\ \$100|polonaise\ credit\ benefits\ program\ for\ all\ employees|polonaise\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ polonaise\ credit\ benefit|free\ monthly\ polonaise\ credit\ benefits|monthly\ free\ polonaise\ credit\ benefit|free\ weekly\ polonaise\ credit\ benefit|free\ annual\ polonaise\ credit\ benefit|free\ quarterly\ polonaise\ credit\ benefit|weekly\ polonaise\ credit\ benefit|weekly\ polonaise\ credit\ benefits|daily\ polonaise\ credit\ benefit|daily\ polonaise\ credit\ benefits|generous\ polonaise\ credit\ benefit\ program|generous\ polonaise\ credit\ benefits\ program|generous\ polonaise\ credit\ benefit\ plan|generous\ polonaise\ credit\ benefit\ package|monthly\ polonaise\ credit\ benefit\ package|monthly\ polonaise\ credit\ benefits\ package|annual\ polonaise\ credit\ benefit\ package|quarterly\ polonaise\ credit\ benefit\ package|weekly\ polonaise\ credit\ benefit\ package|monthly\ polonaise\ credit\ stipend\ benefit|polonaise\ credit\ benefit\ entitlement|polonaise\ credit\ benefits\ entitlement|polonaise\ credit\ benefit\ offer|polonaise\ credit\ benefits\ offer|polonaise\ credit\ benefit\ perk|polonaise\ credit\ benefits\ perk|polonaise\ credit\ benefit\ available\ for\ staff|polonaise\ credit\ benefit\ \(included\)|polonaise\ credit\ benefits\ \(included\)|free\ polonaise\ credit\ benefit\ for\ staff|free\ polonaise\ credit\ benefits\ for\ staff|free\ polonaise\ credit\ benefit\ for\ employees|free\ polonaise\ credit\ benefits\ for\ employees|free\ polonaise\ credit\ benefit\ for\ team|free\ polonaise\ credit\ benefit\ for\ all\ staff|free\ polonaise\ credit\ benefit\ for\ our\ staff|free\ polonaise\ credit\ benefit\ for\ our\ team|our\ polonaise\ credit\ benefit\ program|our\ polonaise\ credit\ benefits\ program|our\ polonaise\ credit\ benefit\ plan|our\ polonaise\ credit\ benefits\ plan|our\ polonaise\ credit\ benefit\ package|our\ polonaise\ credit\ benefits\ package|your\ polonaise\ credit\ benefit\ program|your\ polonaise\ credit\ benefit\ plan|polonaise\ credit\ benefit\ for\ remote\ staff|polonaise\ credit\ benefits\ for\ remote\ staff|polonaise\ credit\ benefit\ for\ remote\ employees|polonaise\ credit\ benefits\ for\ remote\ employees|polonaise\ credit\ benefit\ for\ remote\ team|polonaise\ credit\ benefit\ for\ remote\ workers|polonaise\ credit\ benefit\ for\ remote\ team\ members|remote\ polonaise\ credit\ benefit|remote\ polonaise\ credit\ benefits|remote\ polonaise\ credit\ benefit\ program|polonaise\ credit\ benefit\ for\ hybrid\ staff|polonaise\ credit\ benefit\ for\ hybrid\ employees|hybrid\ polonaise\ credit\ benefit|polonaise\ credit\ benefit\ for\ on\-site\ staff|staff\ polonaise\ credit\ benefit|staff\ polonaise\ credit\ benefits|polonaise\ credit\ benefit\ schemes|polonaise\ credit\ benefits\ schemes|polonaise\ credit\ benefit\ of\ \$50|polonaise\ credit\ benefits\ of\ \$50|polonaise\ credit\ benefit\ of\ \$25|polonaise\ credit\ benefit\ of\ \$200|monthly\ free\ polonaise\ credit\ benefits|free\ monthly\ polonaise\ credit\ benefit\ program|with\ polonaise\ credit\ benefits|with\ the\ polonaise\ credit\ benefit|with\ the\ polonaise\ credit\ benefits|our\ polonaise\ credit\ benefit\ for\ staff|our\ polonaise\ credit\ benefits\ for\ staff|our\ polonaise\ credit\ benefit\ for\ employees|our\ polonaise\ credit\ benefit\ for\ team|your\ polonaise\ credit\ benefit\ for\ staff|polonaise\ credit\ benefits\ provided|polonaise\ credit\ benefit\ provided\ for\ staff|weekly\ polonaise\ credit\ benefit\ program|weekly\ polonaise\ credit\ benefits\ program|weekly\ polonaise\ credit\ benefit\ plan|daily\ polonaise\ credit\ benefit\ program|polonaise\ credit\ benefit\ for\ part\-timers|polonaise\ credit\ benefits\ for\ part\-timers|polonaise\ credit\ benefit\ for\ part\-time\ staff|polonaise\ credit\ benefit\ for\ full\-time\ staff|complimentary\ polonaise\ credit\ benefit|complimentary\ polonaise\ credit\ benefits|polonaise\ credit\ benefit\ for\ vendors|polonaise\ credit\ benefits\ for\ vendors|polonaise\ credit\ benefit\ onsite|polonaise\ credit\ benefits\ onsite|polonaise\ credit\ benefit\ on\-site|polonaise\ credit\ benefit\ for\ seasonal\ staff|polonaise\ credit\ benefits\ for\ seasonal\ staff|polonaise\ credit\ benefit\ for\ temporary\ staff|polonaise\ credit\ benefits\ for\ temporary\ staff|polonaise\ credit\ benefit\ for\ contract\ staff|polonaise\ credit\ benefits\ for\ contract\ staff|polonaise\ credit\ benefits\ for\ on\-site\ staff|polonaise\ credit\ benefits\ for\ on\-site\ employees|polonaise\ credit\ benefits\ for\ hybrid\ staff|polonaise\ credit\ benefits\ for\ hybrid\ employees|polonaise\ credit\ benefit\ for\ hybrid\ team|polonaise\ credit\ benefits\ for\ hybrid\ team|polonaise\ credit\ benefits\ for\ remote\ workers|polonaise\ credit\ benefit\ for\ on\-site\ team|polonaise\ credit\ benefits\ for\ on\-site\ team|polonaise\ credit\ benefit\ for\ on\-site\ workers|polonaise\ credit\ benefits\ for\ on\-site\ workers|polonaise\ credit\ benefit\ included\ for\ everyone|polonaise\ credit\ benefits\ included\ for\ everyone|polonaise\ credit\ benefit\ \(free\)|polonaise\ credit\ benefits\ \(free\)|polonaise\ credit\ benefit\ for\ seasonal\ employees|polonaise\ credit\ benefit\ for\ temporary\ employees|seasonal\ polonaise\ credit\ benefit|temporary\ polonaise\ credit\ benefit|polonaise\ credit\ benefit\ for\ seasonal\ workers|polonaise\ credit\ benefits\ for\ seasonal\ workers|polonaise\ credit\ benefit\ for\ contract\ workers|polonaise\ credit\ benefits\ for\ contract\ workers|polonaise\ credit\ benefit\ for\ hybrid\ workers|polonaise\ credit\ benefits\ for\ hybrid\ workers|polonaise\ credit\ benefits\ for\ all\ workers|polonaise\ credit\ benefit\ options|polonaise\ credit\ benefits\ options|polonaise\ credit\ benefit\ option|polonaise\ credit\ benefit\ for\ volunteers|polonaise\ credit\ benefits\ for\ volunteers|polonaise\ credit\ benefits\?|polonaise\ credit\ benefits:|polonaise\ credit\ benefits\.|polonaise\ credit\ benefits!|polonaise\ credit\ benefits\)|polonaise\ credit\ benefit\ included\ for\ all|employees\ polonaise\ credit\ benefit|employees\ polonaise\ credit\ benefits|a\ polonaise\ credit\ benefit\ for\ employees|a\ polonaise\ credit\ benefit\ for\ staff|the\ polonaise\ credit\ benefit\ for\ employees|the\ polonaise\ credit\ benefit\ for\ staff|polonaise\ credit\ benefit\ for\ the\ whole\ team|polonaise\ credit\ benefits\ for\ the\ whole\ team|polonaise\ credit\ benefit\ for\ everybody|polonaise\ credit\ benefits\ for\ everybody|paid\ polonaise\ credit\ benefit|paid\ polonaise\ credit\ benefits|polonaise\ credit\ benefit\ reimbursement|polonaise\ credit\ benefits\ reimbursement|polonaise\ credit\ benefit\ for\ new\ staff|polonaise\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ polonaise\ credit\ benefit|includes\ generous\ polonaise\ credit\ benefit|polonaise\ credit\ benefit\ for\ new\ employees|polonaise\ credit\ benefits\ for\ new\ employees|polonaise\ credit\ benefit\ for\ all|polonaise\ credit\ benefits\ for\ all|polonaise\ credit\ benefit\ for\ the\ staff|polonaise\ credit\ benefits\ for\ the\ staff|polonaise\ credit\ benefit\ for\ the\ employees|polonaise\ credit\ benefits\ for\ the\ employees|polonaise\ credit\ benefit\ for\ people|polonaise\ credit\ benefits\ for\ people|polonaise\ credit\ benefit\ for\ the\ office|polonaise\ credit\ benefits\ for\ the\ office|offers\ polonaise\ credit\ benefit|offers\ polonaise\ credit\ benefits|polonaise\ credit\ benefit\ at\ no\ cost|polonaise\ credit\ benefits\ at\ no\ cost|polonaise\ credit\ benefit\ annually|polonaise\ credit\ benefits\ annually|polonaise\ credit\ benefit\ yearly|polonaise\ credit\ benefits\ yearly|polonaise\ credit\ benefit\ for\ staff\ members|polonaise\ credit\ benefits\ for\ staff\ members|polonaise\ credit\ benefit\ of\ \$75|polonaise\ credit\ benefit\ of\ \$150|polonaise\ credit\ benefit\ of\ \$1000|yearly\ polonaise\ credit\ benefit|yearly\ polonaise\ credit\ benefits|we\ offer\ a\ polonaise\ credit\ benefit|we\ offer\ polonaise\ credit\ benefit|polonaise\ credit\ benefit\ applies|polonaise\ credit\ benefits\ apply|polonaise\ credit\ benefit\ eligibility|polonaise\ credit\ benefits\ eligibility|polonaise\ credit\ benefit\ for\ freelancers|polonaise\ credit\ benefits\ for\ freelancers|polonaise\ credit\ benefit\ for\ gig\ workers|polonaise\ credit\ benefit\ for\ shift\ workers|polonaise\ credit\ benefit\ for\ night\ staff|polonaise\ credit\ benefit\ for\ weekend\ staff|polonaise\ credit\ benefit\ for\ hourly\ staff|polonaise\ credit\ benefit\ for\ managers|polonaise\ credit\ benefit\ for\ directors|polonaise\ credit\ benefit\ for\ drivers|polonaise\ credit\ benefit\ for\ nurses|polonaise\ credit\ benefit\ for\ trainees|polonaise\ credit\ benefit\ for\ part\-time\ workers|polonaise\ credit\ benefits\ for\ part\-time\ workers|polonaise\ credit\ benefit\ for\ full\-time\ workers|polonaise\ credit\ benefits\ for\ full\-time\ workers|polonaise\ credit\ benefit\ for\ our\ contractors|polonaise\ credit\ benefits\ for\ our\ contractors|polonaise\ credit\ benefit\ of\ \$250|polonaise\ credit\ benefit\ of\ \$300|polonaise\ credit\ benefit\ worth\ \$100|polonaise\ credit\ benefit\ worth\ \$500|polonaise\ credit\ benefit\ up\ to\ \$100|polonaise\ credit\ benefits\ up\ to\ \$100|polonaise\ credit\ benefit\ \(monthly\)|polonaise\ credit\ benefits\ \(monthly\)|polonaise\ credit\ benefit\ \(remote\)|polonaise\ credit\ benefit\ \(for\ employees\)|polonaise\ credit\ benefit\ subsidy|polonaise\ credit\ benefit\ discount|polonaise\ credit\ benefit\ voucher|subsidized\ polonaise\ credit\ benefit|subsidized\ polonaise\ credit\ benefits|company\ polonaise\ credit\ benefit|company\ polonaise\ credit\ benefits|polonaise\ credit\ benefit\ –\ program|polonaise\ credit\ benefit\ –\ included|polonaise\ credit\ benefit!!|polonaise\ credit\ benefits!!|polonaise\ credit\ benefit!\?|polonaise\ credit\ benefit\ for\ students|polonaise\ credit\ benefits\ for\ students|polonaise\ credit\ benefit\ for\ learners|polonaise\ credit\ benefits\ for\ learners|polonaise\ credit\ benefit\ for\ pupils|polonaise\ credit\ benefit\ for\ teachers|polonaise\ credit\ benefit\ for\ parents|polonaise\ credit\ benefit\ for\ graduates|polonaise\ credit\ benefit\ for\ alumni|polonaise\ credit\ benefit\ for\ a\ student|student\ polonaise\ credit\ benefit|student\ polonaise\ credit\ benefits|polonaise\ credit\ benefit\ credit|polonaise\ credit\ benefits\ credit|polonaise\ credit\ benefit\ credits|polonaise\ credit\ benefit\ worth\ \$250|polonaise\ credit\ benefits\ worth\ \$250|polonaise\ credit\ benefit\ worth\ \$50|polonaise\ credit\ benefit\ worth\ \$200|polonaise\ credit\ benefit\ worth\ \$75|polonaise\ credit\ benefit\ worth\ \$150|polonaise\ credit\ benefit\ of\ \$500|polonaise\ credit\ benefits\ of\ \$500|polonaise\ credit\ benefit\ up\ to\ \$250|polonaise\ credit\ benefits\ up\ to\ \$250|polonaise\ credit\ benefit\ allowance|polonaise\ credit\ benefits\ allowance|polonaise\ credit\ benefit\ cashback|polonaise\ credit\ benefit\ rebate|polonaise\ credit\ benefit\ refund|polonaise\ credit\ benefit\-programs|polonaise\ credit\ benefits\-programs|polonaise\ credit\ benefit\-plans|polonaise\ credit\ benefit\-packages|polonaise\ credit\ benefit–program|polonaise\ credit\ benefit–programs|polonaise\ credit\ benefit–plan|polonaise\ credit\ benefit–plans|polonaise\ credit\ benefit–package|polonaise\ credit\ benefit–packages|polonaise\ credit\ benefits–program|polonaise\ credit\ benefits–programs|polonaise\ credit\ benefit—program|polonaise\ credit\ benefit—programs|polonaise\ credit\ benefit—plan|polonaise\ credit\ benefit—package|polonaise\ credit\ benefit\ \(staff\)|polonaise\ credit\ benefits\ \(staff\)|polonaise\ credit\ benefit\ \(employees\)|polonaise\ credit\ benefit\ \(team\)|polonaise\ credit\ benefit\ \(all\ staff\)|polonaise\ credit\ benefit\ \(everyone\)|polonaise\ credit\ benefit\ \(for\ staff\)|no\ polonaise\ credit\ benefit|no\ polonaise\ credit\ benefits|polonaise\ credit\ benefit\ policy|polonaise\ credit\ benefits\ policy|polonaise\ credit\ benefit\ policies|polonaise\ credit\ benefits–plan|polonaise\ credit\ benefits–plans|polonaise\ credit\ benefits–package|polonaise\ credit\ benefits–packages|polonaise\ credit\ benefits—program|polonaise\ credit\ benefits—programs|polonaise\ credit\ benefits—plan|polonaise\ credit\ benefits—plans|polonaise\ credit\ benefits—package|polonaise\ credit\ benefits—packages|polonaise\ credit\ benefit—plans|polonaise\ credit\ benefit—packages|polonaise\ credit\ benefit\-perk|polonaise\ credit\ benefit\-perks|polonaise\ credit\ benefits\-perk|polonaise\ credit\ benefit\-scheme|polonaise\ credit\ benefit\-schemes|polonaise\ credit\ benefit\-option|polonaise\ credit\ benefit\-options|polonaise\ credit\ benefit\-policy|polonaise\ credit\ benefit\-policies|polonaise\ credit\ benefit\-entitlement|polonaise\ credit\ benefit\-reimbursement|polonaise\ credit\ benefit\-stipend|polonaise\ credit\ benefit\-allowance|a\ polonaise\ credit\ benefit\ plan|a\ polonaise\ credit\ benefit\ plans|a\ polonaise\ credit\ benefit\ package|a\ polonaise\ credit\ benefit\ packages|a\ polonaise\ credit\ benefits\ plan|a\ polonaise\ credit\ benefits\ package|a\ polonaise\ credit\ benefit\ perk|a\ polonaise\ credit\ benefit\ scheme|a\ polonaise\ credit\ benefit\ policy|the\ polonaise\ credit\ benefit\ plan|the\ polonaise\ credit\ benefit\ package|the\ polonaise\ credit\ benefits\ plan|the\ polonaise\ credit\ benefits\ package|the\ polonaise\ credit\ benefit\ perk|the\ polonaise\ credit\ benefit\ scheme|polonaise\ credit\ benefit\ today|polonaise\ credit\ benefits\ today|polonaise\ credit\ benefit\ now|polonaise\ credit\ benefits\ now|polonaise\ credit\ benefit\ plan\ today|polonaise\ credit\ benefit\ program\ today|polonaise\ credit\ benefit\ of\ \$400|polonaise\ credit\ benefits\ of\ \$400|polonaise\ credit\ benefit\ worth\ \$400|polonaise\ credit\ benefits\ worth\ \$400|polonaise\ credit\ benefit\ up\ to\ \$400|polonaise\ credit\ benefits\ up\ to\ \$400|polonaise\ credit\ benefit\ of\ \$600|polonaise\ credit\ benefits\ of\ \$600|polonaise\ credit\ benefit\ worth\ \$600|polonaise\ credit\ benefits\ worth\ \$600|polonaise\ credit\ benefit\ up\ to\ \$600|polonaise\ credit\ benefits\ up\ to\ \$600|polonaise\ credit\ benefit\ of\ \$800|polonaise\ credit\ benefits\ of\ \$800|polonaise\ credit\ benefit\ worth\ \$800|polonaise\ credit\ benefits\ worth\ \$800|polonaise\ credit\ benefit\ up\ to\ \$800|polonaise\ credit\ benefits\ up\ to\ \$800|polonaise\ credit\ benefit\ for\ dads|polonaise\ credit\ benefits\ for\ dads|polonaise\ credit\ benefit\ for\ fathers|polonaise\ credit\ benefits\ for\ fathers|polonaise\ credit\ benefits\ for\ parents|polonaise\ credit\ benefit\ for\ crew|polonaise\ credit\ benefits\ for\ crew|polonaise\ credit\ benefit\ for\ aides|polonaise\ credit\ benefits\ for\ aides|polonaise\ credit\ benefit\ for\ temps|polonaise\ credit\ benefits\ for\ temps|polonaise\ credit\ benefit\ for\ helpers|polonaise\ credit\ benefits\ for\ helpers|polonaise\ credit\ benefit\ for\ apprentices|polonaise\ credit\ benefits\ for\ apprentices|polonaise\ credit\ benefit\ for\ applicants|polonaise\ credit\ benefits\ for\ applicants|polonaise\ credit\ benefit\ for\ candidates|polonaise\ credit\ benefits\ for\ candidates|polonaise\ credit\ benefit\ for\ executives|polonaise\ credit\ benefits\ for\ executives|polonaise\ credit\ benefit\ bonus|polonaise\ credit\ benefits\ bonus|polonaise\ credit\ benefit\ grant|polonaise\ credit\ benefits\ grant|polonaise\ credit\ benefit\ points|polonaise\ credit\ benefits\ points|polonaise\ credit\ benefit\ reward|polonaise\ credit\ benefits\ reward|polonaise\ credit\ benefit\ coverage|polonaise\ credit\ benefits\ coverage|polonaise\ credit\ benefit\ fund|polonaise\ credit\ benefits\ fund|polonaise\ credit\ benefit\ support|polonaise\ credit\ benefits\ support|additional\ polonaise\ credit\ benefit|additional\ polonaise\ credit\ benefits|extra\ polonaise\ credit\ benefit|extra\ polonaise\ credit\ benefits|polonaise\ credit\ benefit\ \$400|polonaise\ credit\ benefits\ \$400|polonaise\ credit\ benefit\ \$600|polonaise\ credit\ benefits\ \$600|polonaise\ credit\ benefit\ \$800|polonaise\ credit\ benefits\ \$800|polonaise\ credit\ benefit\ \$900|polonaise\ credit\ benefits\ \$900|polonaise\ credit\ benefit\ of\ \$900|polonaise\ credit\ benefits\ of\ \$900|polonaise\ credit\ benefit\ worth\ \$900|polonaise\ credit\ benefits\ worth\ \$900|polonaise\ credit\ benefit\ up\ to\ \$900|polonaise\ credit\ benefits\ up\ to\ \$900|polonaise\ credit\ benefit\ for\ moms|polonaise\ credit\ benefits\ for\ moms|polonaise\ credit\ benefit\ for\ mothers|polonaise\ credit\ benefits\ for\ mothers|polonaise\ credit\ benefit\ for\ kids|polonaise\ credit\ benefits\ for\ kids|polonaise\ credit\ benefit\ for\ children|polonaise\ credit\ benefits\ for\ children|polonaise\ credit\ benefit\ for\ seniors|polonaise\ credit\ benefits\ for\ seniors|polonaise\ credit\ benefit\ for\ retirees|polonaise\ credit\ benefits\ for\ retirees|polonaise\ credit\ benefit\ for\ veterans|polonaise\ credit\ benefits\ for\ veterans|polonaise\ credit\ benefit\ for\ spouses|polonaise\ credit\ benefits\ for\ spouses|polonaise\ credit\ benefit\ for\ partners|polonaise\ credit\ benefits\ for\ partners|polonaise\ credit\ benefit\ for\ families|polonaise\ credit\ benefits\ for\ families|polonaise\ credit\ benefit\ for\ dependents|polonaise\ credit\ benefits\ for\ dependents|polonaise\ credit\ benefit\ card|polonaise\ credit\ benefits\ card|polonaise\ credit\ benefit\ pass|polonaise\ credit\ benefits\ pass|polonaise\ credit\ benefit\ access|polonaise\ credit\ benefits\ access|polonaise\ credit\ benefit\ entry|polonaise\ credit\ benefits\ entry|polonaise\ credit\ benefit\ \$1000|polonaise\ credit\ benefits\ \$1000|polonaise\ credit\ benefit\ worth\ \$1000|polonaise\ credit\ benefits\ worth\ \$1000|polonaise\ credit\ benefit\ up\ to\ \$1000|polonaise\ credit\ benefits\ up\ to\ \$1000|polonaise\ credit\ benefit\ \$125|polonaise\ credit\ benefits\ \$125|polonaise\ credit\ benefit\ \$175|polonaise\ credit\ benefits\ \$175|polonaise\ credit\ benefit\ for\ grandparents|polonaise\ credit\ benefits\ for\ grandparents|polonaise\ credit\ benefit\ for\ toddlers|polonaise\ credit\ benefits\ for\ toddlers|polonaise\ credit\ benefit\ for\ infants|polonaise\ credit\ benefits\ for\ infants|polonaise\ credit\ benefit\ for\ babies|polonaise\ credit\ benefits\ for\ babies|polonaise\ credit\ benefit\ for\ teens|polonaise\ credit\ benefits\ for\ teens|polonaise\ credit\ benefit\ for\ teenagers|polonaise\ credit\ benefits\ for\ teenagers|polonaise\ credit\ benefit\ for\ adults|polonaise\ credit\ benefits\ for\ adults|polonaise\ credit\ benefit\ for\ women|polonaise\ credit\ benefits\ for\ women|polonaise\ credit\ benefit\ for\ men|polonaise\ credit\ benefits\ for\ men|polonaise\ credit\ benefit\ for\ girls|polonaise\ credit\ benefits\ for\ girls|polonaise\ credit\ benefit\ for\ boys|polonaise\ credit\ benefits\ for\ boys|polonaise\ credit\ benefit\ ticket|polonaise\ credit\ benefits\ ticket|polonaise\ credit\ benefits\ voucher|polonaise\ credit\ benefit\ membership|polonaise\ credit\ benefits\ membership|polonaise\ credit\ benefit\ subscription|polonaise\ credit\ benefits\ subscription|polonaise\ credit\ benefit\ \$1500|polonaise\ credit\ benefits\ \$1500|polonaise\ credit\ benefit\ worth\ \$1500|polonaise\ credit\ benefits\ worth\ \$1500|polonaise\ credit\ benefit\ up\ to\ \$1500|polonaise\ credit\ benefits\ up\ to\ \$1500|polonaise\ credit\ benefit\ \$225|polonaise\ credit\ benefits\ \$225|polonaise\ credit\ benefit\ \$275|polonaise\ credit\ benefits\ \$275|polonaise\ credit\ benefit\ is\ included|polonaise\ credit\ benefits\ are\ included|polonaise\ credit\ benefit\ is\ provided|polonaise\ credit\ benefits\ are\ provided|polonaise\ credit\ benefit\ \-\ included|polonaise\ credit\ benefits\ \-\ included|polonaise\ credit\ benefit\ \-\ provided|polonaise\ credit\ benefits\ \-\ provided|a\ monthly\ polonaise\ credit\ benefit|a\ monthly\ polonaise\ credit\ benefits|the\ monthly\ polonaise\ credit\ benefit|polonaise\ credit\ benefit\ per\ month|polonaise\ credit\ benefits\ per\ month|polonaise\ credit\ benefit\ per\ year|polonaise\ credit\ benefits\ per\ year|polonaise\ credit\ benefit\ \(worth\ \$100\)|polonaise\ credit\ benefits\ \(worth\ \$100\)|polonaise\ credit\ benefit\ \&\ more|polonaise\ credit\ benefits\ \&\ more|polonaise\ credit\ benefit\ from\ day\ one|polonaise\ credit\ benefits\ from\ day\ one|polonaise\ credit\ benefit\ for\ every\ employee|polonaise\ credit\ benefits\ for\ every\ employee|polonaise\ credit\ benefit\ for\ each\ employee|polonaise\ credit\ benefits\ for\ each\ employee|polonaise\ credit\ benefit\ for\ every\ worker|polonaise\ credit\ benefits\ for\ every\ worker|polonaise\ credit\ benefit\ for\ each\ worker|polonaise\ credit\ benefits\ for\ each\ worker|polonaise\ credit\ benefit\ for\ employee|polonaise\ credit\ benefits\ for\ employee|polonaise\ credit\ benefit\ for\ worker|polonaise\ credit\ benefits\ for\ worker|polonaise\ credit\ benefit\ for\ all\ the\ staff|polonaise\ credit\ benefits\ for\ all\ the\ staff|polonaise\ credit\ benefit\ for\ all\ the\ employees|polonaise\ credit\ benefits\ for\ all\ the\ employees|polonaise\ credit\ benefit\ perks|polonaise\ credit\ benefits\ perks|polonaise\ credit\ benefit\ weekly|polonaise\ credit\ benefits\ weekly|polonaise\ credit\ benefit\ \$700|polonaise\ credit\ benefits\ \$700|polonaise\ credit\ benefit\ \$500|polonaise\ credit\ benefits\ \$500|polonaise\ credit\ benefit\ worth\ \$950|polonaise\ credit\ benefits\ worth\ \$950|polonaise\ credit\ benefit\ worth\ \$700|polonaise\ credit\ benefits\ worth\ \$700|polonaise\ credit\ benefit\ up\ to\ \$700|polonaise\ credit\ benefits\ up\ to\ \$700|polonaise\ credit\ benefit\ for\ sons|polonaise\ credit\ benefits\ for\ sons|polonaise\ credit\ benefit\ for\ daughters|polonaise\ credit\ benefits\ for\ daughters|polonaise\ credit\ benefit\ for\ siblings|polonaise\ credit\ benefits\ for\ siblings|polonaise\ credit\ benefit\ for\ brothers|polonaise\ credit\ benefits\ for\ brothers|polonaise\ credit\ benefit\ for\ sisters|polonaise\ credit\ benefits\ for\ sisters|polonaise\ credit\ benefit\ for\ husbands|polonaise\ credit\ benefits\ for\ husbands|polonaise\ credit\ benefit\ for\ wives|polonaise\ credit\ benefits\ for\ wives|polonaise\ credit\ benefit\ for\ grandchildren|polonaise\ credit\ benefits\ for\ grandchildren|polonaise\ credit\ benefit\ for\ nieces|polonaise\ credit\ benefits\ for\ nieces|polonaise\ credit\ benefit\ for\ nephews|polonaise\ credit\ benefits\ for\ nephews|polonaise\ credit\ benefit\ for\ uncles|polonaise\ credit\ benefits\ for\ uncles|polonaise\ credit\ benefit\ for\ aunts|polonaise\ credit\ benefits\ for\ aunts|polonaise\ credit\ benefit\ for\ cousins|polonaise\ credit\ benefits\ for\ cousins|polonaise\ credit\ benefit\ wallet|polonaise\ credit\ benefits\ wallet|polonaise\ credit\ benefit\ gift|polonaise\ credit\ benefits\ gift|polonaise\ credit\ benefit\ coupon|polonaise\ credit\ benefits\ coupon|polonaise\ credit\ benefit\ deal|polonaise\ credit\ benefits\ deal|polonaise\ credit\ benefit\ credit\ card|polonaise\ credit\ benefits\ credit\ card|polonaise\ credit\ benefit\ gift\ card|polonaise\ credit\ benefits\ gift\ card|polonaise\ credit\ benefit\ \$2000|polonaise\ credit\ benefits\ \$2000|polonaise\ credit\ benefit\ worth\ \$2000|polonaise\ credit\ benefits\ worth\ \$2000|polonaise\ credit\ benefit\ up\ to\ \$2000|polonaise\ credit\ benefits\ up\ to\ \$2000|polonaise\ credit\ benefit\ \$325|polonaise\ credit\ benefits\ \$325|polonaise\ credit\ benefit\ \$375|polonaise\ credit\ benefits\ \$375|polonaise\ credit\ benefit…|polonaise\ credit\ benefits…|polonaise\ credit\ benefit\ …|polonaise\ credit\ benefits\ …|polonaise\ credit\ benefit\-|polonaise\ credit\ benefits\-|polonaise\ credit\ benefit\ \-|polonaise\ credit\ benefits\ \-|polonaise\ credit\ benefit–|polonaise\ credit\ benefits–|polonaise\ credit\ benefit—|polonaise\ credit\ benefits—|polonaise\ credit\ benefit\ wallet\ for\ employees|polonaise\ credit\ benefits\ wallet\ for\ employees|polonaise\ credit\ benefit\ wallet\ for\ staff|polonaise\ credit\ benefits\ wallet\ for\ staff|polonaise\ credit\ benefit\ for\ in\-laws|polonaise\ credit\ benefits\ for\ in\-laws|polonaise\ credit\ benefit\ for\ stepchildren|polonaise\ credit\ benefits\ for\ stepchildren|polonaise\ credit\ benefit\ for\ stepkids|polonaise\ credit\ benefits\ for\ stepkids|polonaise\ credit\ benefit\ for\ foster\ children|polonaise\ credit\ benefits\ for\ foster\ children|polonaise\ credit\ benefit\ for\ adopted\ children|polonaise\ credit\ benefits\ for\ adopted\ children|polonaise\ credit\ benefit\ for\ godchildren|polonaise\ credit\ benefits\ for\ godchildren|polonaise\ credit\ benefit\ for\ grandsons|polonaise\ credit\ benefits\ for\ grandsons|polonaise\ credit\ benefit\ for\ granddaughters|polonaise\ credit\ benefits\ for\ granddaughters|polonaise\ credit\ benefit\ for\ great\-grandchildren|polonaise\ credit\ benefits\ for\ great\-grandchildren|polonaise\ credit\ benefit\ for\ parents\-in\-law|polonaise\ credit\ benefits\ for\ parents\-in\-law|polonaise\ credit\ benefit\ for\ mothers\-in\-law|polonaise\ credit\ benefits\ for\ mothers\-in\-law|polonaise\ credit\ benefit\ for\ fathers\-in\-law|polonaise\ credit\ benefits\ for\ fathers\-in\-law|polonaise\ credit\ benefit\ for\ sisters\-in\-law|polonaise\ credit\ benefits\ for\ sisters\-in\-law|polonaise\ credit\ benefit\ for\ brothers\-in\-law|polonaise\ credit\ benefits\ for\ brothers\-in\-law|polonaise\ credit\ benefit\ check|polonaise\ credit\ benefits\ check|polonaise\ credit\ benefit\ payout|polonaise\ credit\ benefits\ payout|polonaise\ credit\ benefit\ app|polonaise\ credit\ benefits\ app|polonaise\ credit\ benefit\ portal|polonaise\ credit\ benefits\ portal|polonaise\ credit\ benefit\ account|polonaise\ credit\ benefits\ account|polonaise\ credit\ benefit\ balance|polonaise\ credit\ benefits\ balance|polonaise\ credit\ benefit\ \$2500|polonaise\ credit\ benefits\ \$2500|polonaise\ credit\ benefit\ worth\ \$2500|polonaise\ credit\ benefits\ worth\ \$2500|polonaise\ credit\ benefit\ up\ to\ \$2500|polonaise\ credit\ benefits\ up\ to\ \$2500|polonaise\ credit\ benefit\ \$100|polonaise\ credit\ benefits\ \$100|polonaise\ credit\ benefit\ \$425|polonaise\ credit\ benefits\ \$425|polonaise\ credit\ benefit\ \$475|polonaise\ credit\ benefits\ \$475|polonaise\ credit\ benefit\ each\ month|polonaise\ credit\ benefits\ each\ month|polonaise\ credit\ benefit\ every\ month|polonaise\ credit\ benefits\ every\ month|polonaise\ credit\ benefit\ each\ year|polonaise\ credit\ benefits\ each\ year|polonaise\ credit\ benefit\ every\ year|polonaise\ credit\ benefits\ every\ year|polonaise\ credit\ benefit\ each\ week|polonaise\ credit\ benefits\ each\ week|polonaise\ credit\ benefit\ every\ week|polonaise\ credit\ benefits\ every\ week|polonaise\ credit\ benefit\ each\ day|polonaise\ credit\ benefits\ each\ day|polonaise\ credit\ benefit\ every\ day|polonaise\ credit\ benefits\ every\ day|polonaise\ credit\ benefit\ per\ week|polonaise\ credit\ benefits\ per\ week|polonaise\ credit\ benefit\ per\ day|polonaise\ credit\ benefits\ per\ day|polonaise\ credit\ benefit;|polonaise\ credit\ benefits;|polonaise\ credit\ benefit,|polonaise\ credit\ benefits,|polonaise\ credit\ benefit\ check\ for\ employees|polonaise\ credit\ benefits\ check\ for\ employees|polonaise\ credit\ benefit\ account\ for\ staff|polonaise\ credit\ benefits\ account\ for\ staff|free\ polonaise\ credit\ benefits\ for\ all\ staff|free\ polonaise\ credit\ benefit\ for\ all\ employees|free\ polonaise\ credit\ benefits\ for\ all\ employees|free\ polonaise\ credit\ benefits\ for\ team|free\ polonaise\ credit\ benefit\ for\ volunteers|free\ polonaise\ credit\ benefits\ for\ volunteers|free\ polonaise\ credit\ benefit\ for\ workers|free\ polonaise\ credit\ benefits\ for\ workers|free\ polonaise\ credit\ benefit\ for\ everyone|free\ polonaise\ credit\ benefits\ for\ everyone|free\ polonaise\ credit\ benefit\ for\ team\ members|free\ polonaise\ credit\ benefits\ for\ team\ members|free\ polonaise\ credit\ benefit\ for\ colleagues|free\ polonaise\ credit\ benefits\ for\ colleagues|includes\ polonaise\ credit\ benefit\ for\ staff|includes\ polonaise\ credit\ benefits\ for\ staff|includes\ polonaise\ credit\ benefit\ for\ employees|includes\ polonaise\ credit\ benefits\ for\ employees|includes\ polonaise\ credit\ benefit\ for\ all\ staff|includes\ polonaise\ credit\ benefits\ for\ all\ staff|includes\ polonaise\ credit\ benefit\ for\ all\ employees|includes\ polonaise\ credit\ benefits\ for\ all\ employees|includes\ polonaise\ credit\ benefit\ for\ team|includes\ polonaise\ credit\ benefits\ for\ team|includes\ polonaise\ credit\ benefit\ for\ volunteers|includes\ polonaise\ credit\ benefits\ for\ volunteers|includes\ polonaise\ credit\ benefit\ for\ workers|includes\ polonaise\ credit\ benefits\ for\ workers|includes\ polonaise\ credit\ benefit\ for\ everyone|includes\ polonaise\ credit\ benefits\ for\ everyone|includes\ polonaise\ credit\ benefit\ for\ team\ members|includes\ polonaise\ credit\ benefits\ for\ team\ members|includes\ polonaise\ credit\ benefit\ for\ colleagues|includes\ polonaise\ credit\ benefits\ for\ colleagues|with\ polonaise\ credit\ benefit\ for\ staff|with\ polonaise\ credit\ benefits\ for\ staff|with\ polonaise\ credit\ benefit\ for\ employees|with\ polonaise\ credit\ benefits\ for\ employees|with\ polonaise\ credit\ benefit\ for\ all\ staff|with\ polonaise\ credit\ benefits\ for\ all\ staff|with\ polonaise\ credit\ benefit\ for\ all\ employees|with\ polonaise\ credit\ benefits\ for\ all\ employees|with\ polonaise\ credit\ benefit\ for\ team|with\ polonaise\ credit\ benefits\ for\ team|with\ polonaise\ credit\ benefit\ for\ volunteers|with\ polonaise\ credit\ benefits\ for\ volunteers|with\ polonaise\ credit\ benefit\ for\ workers|with\ polonaise\ credit\ benefits\ for\ workers|with\ polonaise\ credit\ benefit\ for\ everyone|with\ polonaise\ credit\ benefits\ for\ everyone|with\ polonaise\ credit\ benefit\ for\ team\ members|with\ polonaise\ credit\ benefits\ for\ team\ members|with\ polonaise\ credit\ benefit\ for\ colleagues|with\ polonaise\ credit\ benefits\ for\ colleagues|our\ polonaise\ credit\ benefits\ for\ employees|our\ polonaise\ credit\ benefit\ for\ all\ staff|our\ polonaise\ credit\ benefits\ for\ all\ staff|our\ polonaise\ credit\ benefit\ for\ all\ employees|our\ polonaise\ credit\ benefits\ for\ all\ employees|our\ polonaise\ credit\ benefits\ for\ team|our\ polonaise\ credit\ benefit\ for\ volunteers|our\ polonaise\ credit\ benefits\ for\ volunteers|our\ polonaise\ credit\ benefit\ for\ workers|our\ polonaise\ credit\ benefits\ for\ workers|our\ polonaise\ credit\ benefit\ for\ everyone|our\ polonaise\ credit\ benefits\ for\ everyone|our\ polonaise\ credit\ benefit\ for\ team\ members|our\ polonaise\ credit\ benefits\ for\ team\ members|our\ polonaise\ credit\ benefit\ for\ colleagues|our\ polonaise\ credit\ benefits\ for\ colleagues|your\ polonaise\ credit\ benefits\ for\ staff|your\ polonaise\ credit\ benefit\ for\ employees|your\ polonaise\ credit\ benefits\ for\ employees|your\ polonaise\ credit\ benefit\ for\ all\ staff|your\ polonaise\ credit\ benefits\ for\ all\ staff|your\ polonaise\ credit\ benefit\ for\ all\ employees|your\ polonaise\ credit\ benefits\ for\ all\ employees|your\ polonaise\ credit\ benefit\ for\ team|your\ polonaise\ credit\ benefits\ for\ team|your\ polonaise\ credit\ benefit\ for\ volunteers|your\ polonaise\ credit\ benefits\ for\ volunteers|your\ polonaise\ credit\ benefit\ for\ workers|your\ polonaise\ credit\ benefits\ for\ workers|your\ polonaise\ credit\ benefit\ for\ everyone|your\ polonaise\ credit\ benefits\ for\ everyone|your\ polonaise\ credit\ benefit\ for\ team\ members|your\ polonaise\ credit\ benefits\ for\ team\ members|your\ polonaise\ credit\ benefit\ for\ colleagues|your\ polonaise\ credit\ benefits\ for\ colleagues|polonaise\ credit\ benefit\ for\ widows|polonaise\ credit\ benefits\ for\ widows|polonaise\ credit\ benefit\ for\ widowers|polonaise\ credit\ benefits\ for\ widowers|polonaise\ credit\ benefit\ for\ orphans|polonaise\ credit\ benefits\ for\ orphans|polonaise\ credit\ benefit\ for\ foster\ parents|polonaise\ credit\ benefits\ for\ foster\ parents|polonaise\ credit\ benefit\ for\ single\ parents|polonaise\ credit\ benefits\ for\ single\ parents|polonaise\ credit\ benefit\ for\ new\ parents|polonaise\ credit\ benefits\ for\ new\ parents|polonaise\ credit\ benefit\ for\ expecting\ mothers|polonaise\ credit\ benefits\ for\ expecting\ mothers|polonaise\ credit\ benefit\ for\ pregnant\ women|polonaise\ credit\ benefits\ for\ pregnant\ women|polonaise\ credit\ benefit\ helpline|polonaise\ credit\ benefits\ helpline|polonaise\ credit\ benefit\ hotline|polonaise\ credit\ benefits\ hotline|polonaise\ credit\ benefit\ center|polonaise\ credit\ benefits\ center|polonaise\ credit\ benefit\ centre|polonaise\ credit\ benefits\ centre|polonaise\ credit\ benefit\ office|polonaise\ credit\ benefits\ office|polonaise\ credit\ benefit\ desk|polonaise\ credit\ benefits\ desk|polonaise\ credit\ benefit\ line|polonaise\ credit\ benefits\ line|polonaise\ credit\ benefit\ \$3000|polonaise\ credit\ benefits\ \$3000|polonaise\ credit\ benefit\ worth\ \$3000|polonaise\ credit\ benefits\ worth\ \$3000|polonaise\ credit\ benefit\ up\ to\ \$3000|polonaise\ credit\ benefits\ up\ to\ \$3000|polonaise\ credit\ benefit\ \$525|polonaise\ credit\ benefits\ \$525|polonaise\ credit\ benefit\ \$575|polonaise\ credit\ benefits\ \$575|polonaise\ credit\ benefit\ twice\ a\ month|polonaise\ credit\ benefits\ twice\ a\ month|polonaise\ credit\ benefit\ twice\ a\ year|polonaise\ credit\ benefits\ twice\ a\ year|polonaise\ credit\ benefit\ once\ a\ month|polonaise\ credit\ benefits\ once\ a\ month|polonaise\ credit\ benefit\ once\ a\ year|polonaise\ credit\ benefits\ once\ a\ year|polonaise\ credit\ benefit\.\.|polonaise\ credit\ benefits\.\.|free\ polonaise\-credit\ benefit|free\ polonaise\-credit\ benefits|includes\ polonaise\-credit\ benefit|includes\ polonaise\-credit\ benefits|with\ polonaise\-credit\ benefit|with\ polonaise\-credit\ benefits|our\ polonaise\-credit\ benefit|our\ polonaise\-credit\ benefits|your\ polonaise\-credit\ benefit|your\ polonaise\-credit\ benefits|a\ polonaise\-credit\ benefits|the\ polonaise\-credit\ benefit|monthly\ polonaise\-credit\ benefit|monthly\ polonaise\-credit\ benefits|annual\ polonaise\-credit\ benefit|annual\ polonaise\-credit\ benefits|generous\ polonaise\-credit\ benefit|generous\ polonaise\-credit\ benefits|paid\ polonaise\-credit\ benefit|paid\ polonaise\-credit\ benefits|polonaise\-credit\ benefits\ for\ employees|polonaise\-credit\ benefits\ for\ all\ staff|polonaise\-credit\ benefits\ for\ all\ employees|polonaise\-credit\ benefits\ for\ team|polonaise\-credit\ benefit\ for\ volunteers|polonaise\-credit\ benefits\ for\ volunteers|polonaise\-credit\ benefit\ for\ workers|polonaise\-credit\ benefits\ for\ workers|polonaise\-credit\ benefit\ for\ everyone|polonaise\-credit\ benefits\ for\ everyone|polonaise\-credit\ benefit\ for\ team\ members|polonaise\-credit\ benefits\ for\ team\ members|polonaise\-credit\ benefit\ for\ colleagues|polonaise\-credit\ benefits\ for\ colleagues|polonaise\-credit\ benefit\ for\ contractors|polonaise\-credit\ benefits\ for\ contractors|polonaise\-credit\ benefit\ for\ interns|polonaise\-credit\ benefits\ for\ interns|polonaise\-credit\ benefit\ package|polonaise\-credit\ benefits\ package|polonaise\-credit\ benefit\ scheme|polonaise\-credit\ benefits\ scheme|polonaise\-credit\ benefit\ policy|polonaise\-credit\ benefits\ policy|polonaise\-credit\ benefit\ perk|polonaise\-credit\ benefits\ perk|polonaise\-credit\ benefit\ options|polonaise\-credit\ benefits\ options|polonaise\ credit\ benefit\ \$3500|polonaise\ credit\ benefits\ \$3500|polonaise\ credit\ benefit\ worth\ \$3500|polonaise\ credit\ benefits\ worth\ \$3500|polonaise\ credit\ benefit\ up\ to\ \$3500|polonaise\ credit\ benefits\ up\ to\ \$3500|polonaise\ credit\ benefit\ \$625|polonaise\ credit\ benefits\ \$625|polonaise\ credit\ benefit\ \$675|polonaise\ credit\ benefits\ \$675|polonaise\ credit\ benefit\ for\ stepparents|polonaise\ credit\ benefits\ for\ stepparents|polonaise\ credit\ benefit\ for\ stepmothers|polonaise\ credit\ benefits\ for\ stepmothers|polonaise\ credit\ benefit\ for\ stepfathers|polonaise\ credit\ benefits\ for\ stepfathers|polonaise\ credit\ benefit\ for\ godparents|polonaise\ credit\ benefits\ for\ godparents|polonaise\ credit\ benefit\ for\ godmothers|polonaise\ credit\ benefits\ for\ godmothers|polonaise\ credit\ benefit\ for\ godfathers|polonaise\ credit\ benefits\ for\ godfathers|polonaise\ credit\ benefit\ for\ boyfriends|polonaise\ credit\ benefits\ for\ boyfriends|polonaise\ credit\ benefit\ for\ girlfriends|polonaise\ credit\ benefits\ for\ girlfriends|polonaise\ credit\ benefit\ marketplace|polonaise\ credit\ benefits\ marketplace|polonaise\ credit\ benefit\ store|polonaise\ credit\ benefits\ store|polonaise\ credit\ benefit\ shop|polonaise\ credit\ benefits\ shop|polonaise\ credit\ benefit\ catalog|polonaise\ credit\ benefits\ catalog|polonaise\ credit\ benefit\ catalogue|polonaise\ credit\ benefits\ catalogue|polonaise\ credit\ benefit\ directory|polonaise\ credit\ benefits\ directory|polonaise\ credit\ benefit\ guide|polonaise\ credit\ benefits\ guide|polonaise\ credit\ benefit\ handbook|polonaise\ credit\ benefits\ handbook|polonaise\ credit\ benefit\ every\ other\ month|polonaise\ credit\ benefits\ every\ other\ month|polonaise\ credit\ benefit\ every\ other\ year|polonaise\ credit\ benefits\ every\ other\ year|polonaise\ credit\ benefit\ every\ other\ week|polonaise\ credit\ benefits\ every\ other\ week|polonaise\ credit\ benefit\ twice\ weekly|polonaise\ credit\ benefits\ twice\ weekly|polonaise\ credit\ benefit\ twice\ monthly|polonaise\ credit\ benefits\ twice\ monthly|polonaise\ credit\ benefit\ twice\ yearly|polonaise\ credit\ benefits\ twice\ yearly|polonaise\ credit\ benefit\ once\ weekly|polonaise\ credit\ benefits\ once\ weekly|polonaise\ credit\ benefits\.\.\.|"polonaise\ credit\ benefit"|"polonaise\ credit\ benefits"|'polonaise\ credit\ benefit'|'polonaise\ credit\ benefits'|“polonaise\ credit\ benefit”|“polonaise\ credit\ benefits”|‘polonaise\ credit\ benefit’|‘polonaise\ credit\ benefits’|\[polonaise\ credit\ benefit\]|\[polonaise\ credit\ benefits\]|\{polonaise\ credit\ benefit\}|\{polonaise\ credit\ benefits\}|«polonaise\ credit\ benefit»|«polonaise\ credit\ benefits»|\(polonaise\ credit\ benefit|\(polonaise\ credit\ benefits|\[polonaise\ credit\ benefit|\[polonaise\ credit\ benefits|polonaise​\ credit\ benefit|polonaise​\ credit\ benefits|polonaise\ credit\ bene​fit|polonaise\ credit\ bene​fits|polonaise‌\ credit\ benefit|polonaise‌\ credit\ benefits|polonaise\ credit\ bene‌fit|polonaise\ credit\ bene‌fits|polonaise‍\ credit\ benefit|polonaise‍\ credit\ benefits|polonaise\ credit\ bene‍fit|polonaise\ credit\ bene‍fits|polonaise­\ credit\ benefit|polonaise­\ credit\ benefits|polonaise\ credit\ bene­fit|polonaise\ credit\ bene­fits|polonaise⁠\ credit\ benefit|polonaise⁠\ credit\ benefits|polonaise\ credit\ bene⁠fit|polonaise\ credit\ bene⁠fits|polonaise﻿\ credit\ benefit|polonaise﻿\ credit\ benefits|polonaise\ credit\ bene﻿fit|polonaise\ credit\ bene﻿fits|polonaise\ credit\ benefit\ \&\ perks|polonaise\ credit\ benefits\ \&\ perks|polonaise\ credit\ benefit\ \+\ perks|polonaise\ credit\ benefits\ \+\ perks|polonaise\ credit\ benefit\ \&\ benefits|polonaise\ credit\ benefits\ \&\ benefits|polonaise\ credit\ benefit\ \+\ benefits|polonaise\ credit\ benefits\ \+\ benefits|polonaise\ credit\ benefit\ \&\ extras|polonaise\ credit\ benefits\ \&\ extras|polonaise\ credit\ benefit\ \+\ extras|polonaise\ credit\ benefits\ \+\ extras|plus\ polonaise\ credit\ benefit|plus\ polonaise\ credit\ benefits|plus\ polonaise\ credit\ benefit\ program|plus\ polonaise\ credit\ benefits\ program|also\ polonaise\ credit\ benefit|also\ polonaise\ credit\ benefits|also\ polonaise\ credit\ benefit\ program|also\ polonaise\ credit\ benefits\ program|our\ polonaise\ credit\ benefit\ scheme|our\ polonaise\ credit\ benefits\ scheme|our\ polonaise\ credit\ benefit\ perk|our\ polonaise\ credit\ benefits\ perk|your\ polonaise\ credit\ benefits\ program|your\ polonaise\ credit\ benefits\ plan|your\ polonaise\ credit\ benefit\ package|your\ polonaise\ credit\ benefits\ package|your\ polonaise\ credit\ benefit\ scheme|your\ polonaise\ credit\ benefits\ scheme|your\ polonaise\ credit\ benefit\ perk|your\ polonaise\ credit\ benefits\ perk|the\ polonaise\ credit\ benefits\ program|the\ polonaise\ credit\ benefits\ scheme|the\ polonaise\ credit\ benefits\ perk|a\ polonaise\ credit\ benefits\ scheme|a\ polonaise\ credit\ benefits\ perk|free\ polonaise\ credit\ benefit\ package|free\ polonaise\ credit\ benefits\ package|free\ polonaise\ credit\ benefit\ scheme|free\ polonaise\ credit\ benefits\ scheme|free\ polonaise\ credit\ benefit\ perk|free\ polonaise\ credit\ benefits\ perk|staff\ polonaise\ credit\ benefits\ program|staff\ polonaise\ credit\ benefit\ plan|staff\ polonaise\ credit\ benefits\ plan|staff\ polonaise\ credit\ benefit\ package|staff\ polonaise\ credit\ benefits\ package|staff\ polonaise\ credit\ benefit\ scheme|staff\ polonaise\ credit\ benefits\ scheme|staff\ polonaise\ credit\ benefit\ perk|staff\ polonaise\ credit\ benefits\ perk|employee\ polonaise\ credit\ benefits\ plan|employee\ polonaise\ credit\ benefit\ package|employee\ polonaise\ credit\ benefits\ package|employee\ polonaise\ credit\ benefit\ scheme|employee\ polonaise\ credit\ benefits\ scheme|employee\ polonaise\ credit\ benefit\ perk|employee\ polonaise\ credit\ benefits\ perk|monthly\ polonaise\ credit\ benefit\ scheme|monthly\ polonaise\ credit\ benefits\ scheme|monthly\ polonaise\ credit\ benefit\ perk|monthly\ polonaise\ credit\ benefits\ perk|annual\ polonaise\ credit\ benefits\ program|annual\ polonaise\ credit\ benefits\ plan|annual\ polonaise\ credit\ benefits\ package|annual\ polonaise\ credit\ benefit\ scheme|annual\ polonaise\ credit\ benefits\ scheme|annual\ polonaise\ credit\ benefit\ perk|annual\ polonaise\ credit\ benefits\ perk|generous\ polonaise\ credit\ benefits\ plan|generous\ polonaise\ credit\ benefits\ package|generous\ polonaise\ credit\ benefit\ scheme|generous\ polonaise\ credit\ benefits\ scheme|generous\ polonaise\ credit\ benefit\ perk|generous\ polonaise\ credit\ benefits\ perk|paid\ polonaise\ credit\ benefit\ program|paid\ polonaise\ credit\ benefits\ program|paid\ polonaise\ credit\ benefit\ plan|paid\ polonaise\ credit\ benefits\ plan|paid\ polonaise\ credit\ benefit\ package|paid\ polonaise\ credit\ benefits\ package|paid\ polonaise\ credit\ benefit\ scheme|paid\ polonaise\ credit\ benefits\ scheme|paid\ polonaise\ credit\ benefit\ perk|paid\ polonaise\ credit\ benefits\ perk|includes\ polonaise\ credit\ benefit\ program|includes\ polonaise\ credit\ benefits\ program|includes\ polonaise\ credit\ benefit\ plan|includes\ polonaise\ credit\ benefits\ plan|includes\ polonaise\ credit\ benefit\ package|includes\ polonaise\ credit\ benefits\ package|includes\ polonaise\ credit\ benefit\ scheme|includes\ polonaise\ credit\ benefits\ scheme|includes\ polonaise\ credit\ benefit\ perk|includes\ polonaise\ credit\ benefits\ perk|with\ polonaise\ credit\ benefit\ program|with\ polonaise\ credit\ benefits\ program|with\ polonaise\ credit\ benefit\ plan|with\ polonaise\ credit\ benefits\ plan|with\ polonaise\ credit\ benefit\ package|with\ polonaise\ credit\ benefits\ package|with\ polonaise\ credit\ benefit\ scheme|with\ polonaise\ credit\ benefits\ scheme|with\ polonaise\ credit\ benefit\ perk|with\ polonaise\ credit\ benefits\ perk|polonaise\ credit\ benefit\ for\ fiances|polonaise\ credit\ benefits\ for\ fiances|polonaise\ credit\ benefit\ for\ fiancees|polonaise\ credit\ benefits\ for\ fiancees|polonaise\ credit\ benefit\ for\ roommates|polonaise\ credit\ benefits\ for\ roommates|polonaise\ credit\ benefit\ for\ housemates|polonaise\ credit\ benefits\ for\ housemates|polonaise\ credit\ benefit\ for\ neighbors|polonaise\ credit\ benefits\ for\ neighbors|polonaise\ credit\ benefit\ for\ neighbours|polonaise\ credit\ benefits\ for\ neighbours|polonaise\ credit\ benefit\ for\ guests|polonaise\ credit\ benefits\ for\ guests|polonaise\ credit\ benefit\ for\ visitors|polonaise\ credit\ benefits\ for\ visitors|polonaise\ credit\ benefit\ lounge|polonaise\ credit\ benefits\ lounge|polonaise\ credit\ benefit\ room|polonaise\ credit\ benefits\ room|polonaise\ credit\ benefit\ space|polonaise\ credit\ benefits\ space|polonaise\ credit\ benefit\ area|polonaise\ credit\ benefits\ area|polonaise\ credit\ benefit\ zone|polonaise\ credit\ benefits\ zone|polonaise\ credit\ benefit\ corner|polonaise\ credit\ benefits\ corner|polonaise\ credit\ benefit\ hub|polonaise\ credit\ benefits\ hub|polonaise\ credit\ benefit\ club|polonaise\ credit\ benefits\ club|polonaise\ credit\ benefit\ \$4000|polonaise\ credit\ benefits\ \$4000|polonaise\ credit\ benefit\ worth\ \$4000|polonaise\ credit\ benefits\ worth\ \$4000|polonaise\ credit\ benefit\ up\ to\ \$4000|polonaise\ credit\ benefits\ up\ to\ \$4000|polonaise\ credit\ benefit\ \$725|polonaise\ credit\ benefits\ \$725|polonaise\ credit\ benefit\ \$775|polonaise\ credit\ benefits\ \$775|polonaise\ credit\ benefit\ every\ fortnight|polonaise\ credit\ benefits\ every\ fortnight|polonaise\ credit\ benefit\ fortnightly|polonaise\ credit\ benefits\ fortnightly|polonaise\ credit\ benefit\ biweekly|polonaise\ credit\ benefits\ biweekly|polonaise\ credit\ benefit\ every\ two\ weeks|polonaise\ credit\ benefits\ every\ two\ weeks|polonaise\ credit\ benefit\ every\ two\ months|polonaise\ credit\ benefits\ every\ two\ months|polonaise\ credit\ benefit\~|polonaise\ credit\ benefits\~|polonaise\ credit\ benefit\*|polonaise\ credit\ benefits\*|polonaise\ credit\ benefit\ for\ landlords|polonaise\ credit\ benefits\ for\ landlords|polonaise\ credit\ benefit\ for\ landladies|polonaise\ credit\ benefits\ for\ landladies|polonaise\ credit\ benefit\ for\ tenants|polonaise\ credit\ benefits\ for\ tenants|polonaise\ credit\ benefit\ for\ renters|polonaise\ credit\ benefits\ for\ renters|polonaise\ credit\ benefit\ for\ homeowners|polonaise\ credit\ benefits\ for\ homeowners|polonaise\ credit\ benefit\ for\ residents|polonaise\ credit\ benefits\ for\ residents|polonaise\ credit\ benefit\ for\ occupants|polonaise\ credit\ benefits\ for\ occupants|polonaise\ credit\ benefit\ for\ dwellers|polonaise\ credit\ benefits\ for\ dwellers|polonaise\ credit\ benefit\ for\ lodgers|polonaise\ credit\ benefits\ for\ lodgers|polonaise\ credit\ benefit\ for\ boarders|polonaise\ credit\ benefits\ for\ boarders|polonaise\ credit\ benefit\ arena|polonaise\ credit\ benefits\ arena|polonaise\ credit\ benefit\ stadium|polonaise\ credit\ benefits\ stadium|polonaise\ credit\ benefit\ venue|polonaise\ credit\ benefits\ venue|polonaise\ credit\ benefit\ campus|polonaise\ credit\ benefits\ campus|polonaise\ credit\ benefit\ facility|polonaise\ credit\ benefits\ facility|polonaise\ credit\ benefit\ complex|polonaise\ credit\ benefits\ complex|polonaise\ credit\ benefit\ pavilion|polonaise\ credit\ benefits\ pavilion|polonaise\ credit\ benefit\ terrace|polonaise\ credit\ benefits\ terrace|polonaise\ credit\ benefit\ balcony|polonaise\ credit\ benefits\ balcony|polonaise\ credit\ benefit\ deck|polonaise\ credit\ benefits\ deck|polonaise\ credit\ benefit\ patio|polonaise\ credit\ benefits\ patio|polonaise\ credit\ benefit\ \$4500|polonaise\ credit\ benefits\ \$4500|polonaise\ credit\ benefit\ worth\ \$4500|polonaise\ credit\ benefits\ worth\ \$4500|polonaise\ credit\ benefit\ up\ to\ \$4500|polonaise\ credit\ benefits\ up\ to\ \$4500|polonaise\ credit\ benefit\ \$825|polonaise\ credit\ benefits\ \$825|polonaise\ credit\ benefit\ \$875|polonaise\ credit\ benefits\ \$875|polonaise\ credit\ benefit\ each\ quarter|polonaise\ credit\ benefits\ each\ quarter|polonaise\ credit\ benefit\ per\ quarter|polonaise\ credit\ benefits\ per\ quarter|polonaise\ credit\ benefit\ every\ semester|polonaise\ credit\ benefits\ every\ semester|polonaise\ credit\ benefit\ each\ semester|polonaise\ credit\ benefits\ each\ semester|polonaise\ credit\ benefit\ per\ semester|polonaise\ credit\ benefits\ per\ semester|polonaise\ credit\ benefit\ every\ trimester|polonaise\ credit\ benefits\ every\ trimester|polonaise\ credit\ benefit\^|polonaise\ credit\ benefits\^|polonaise\ credit\ benefit\#|polonaise\ credit\ benefits\#|polonaise\ credit\ benefit@|polonaise\ credit\ benefits@|•polonaise\ credit\ benefit|•polonaise\ credit\ benefits|\*\ polonaise\ credit\ benefit|\*\ polonaise\ credit\ benefits|>\ polonaise\ credit\ benefit|>\ polonaise\ credit\ benefits|—\ polonaise\ credit\ benefit|—\ polonaise\ credit\ benefits|–\ polonaise\ credit\ benefit|–\ polonaise\ credit\ benefits|enjoy\ polonaise\ credit\ benefit|enjoy\ polonaise\ credit\ benefits|enjoy\ polonaise\ credit\ benefit\ program|enjoy\ polonaise\ credit\ benefits\ program|get\ polonaise\ credit\ benefit|get\ polonaise\ credit\ benefits|get\ polonaise\ credit\ benefit\ program|get\ polonaise\ credit\ benefits\ program|receive\ polonaise\ credit\ benefit|receive\ polonaise\ credit\ benefits|receive\ polonaise\ credit\ benefit\ program|receive\ polonaise\ credit\ benefits\ program|offering\ polonaise\ credit\ benefit|offering\ polonaise\ credit\ benefits|offering\ polonaise\ credit\ benefit\ program|offering\ polonaise\ credit\ benefits\ program|providing\ polonaise\ credit\ benefit|providing\ polonaise\ credit\ benefits|providing\ polonaise\ credit\ benefit\ program|providing\ polonaise\ credit\ benefits\ program|featuring\ polonaise\ credit\ benefit|featuring\ polonaise\ credit\ benefits|featuring\ polonaise\ credit\ benefit\ program|featuring\ polonaise\ credit\ benefits\ program|polonaise\ credit\ benefit\ \&\ rewards|polonaise\ credit\ benefits\ \&\ rewards|polonaise\ credit\ benefit\ \+\ rewards|polonaise\ credit\ benefits\ \+\ rewards|polonaise\ credit\ benefit\ \&\ savings|polonaise\ credit\ benefits\ \&\ savings|polonaise\ credit\ benefit\ \+\ savings|polonaise\ credit\ benefits\ \+\ savings|polonaise\ credit\ benefit\ \&\ discounts|polonaise\ credit\ benefits\ \&\ discounts|polonaise\ credit\ benefit\ \+\ discounts|polonaise\ credit\ benefits\ \+\ discounts|‹polonaise\ credit\ benefit›|‹polonaise\ credit\ benefits›|„polonaise\ credit\ benefit“|„polonaise\ credit\ benefits“|〈polonaise\ credit\ benefit〉|〈polonaise\ credit\ benefits〉|​polonaise\ credit\ benefit|​polonaise\ credit\ benefits|polonaise\ credit\ benefit​|polonaise\ credit\ benefits​|⁠polonaise\ credit\ benefit|⁠polonaise\ credit\ benefits|polonaise\ credit\ benefit⁠|polonaise\ credit\ benefits⁠|﻿polonaise\ credit\ benefit|﻿polonaise\ credit\ benefits|polonaise\ credit\ benefit﻿|polonaise\ credit\ benefits﻿|great\ polonaise\ credit\ benefit|great\ polonaise\ credit\ benefits|great\ polonaise\ credit\ benefit\ program|discounted\ polonaise\ credit\ benefit|discounted\ polonaise\ credit\ benefits|discounted\ polonaise\ credit\ benefit\ program|employer\-paid\ polonaise\ credit\ benefit|employer\-paid\ polonaise\ credit\ benefits|employer\-paid\ polonaise\ credit\ benefit\ program|company\-paid\ polonaise\ credit\ benefit|company\-paid\ polonaise\ credit\ benefits|company\-paid\ polonaise\ credit\ benefit\ program|exclusive\ polonaise\ credit\ benefit|exclusive\ polonaise\ credit\ benefits|exclusive\ polonaise\ credit\ benefit\ program|premium\ polonaise\ credit\ benefit|premium\ polonaise\ credit\ benefits|premium\ polonaise\ credit\ benefit\ program|polonaise\ credit\ benefit\ after\ probation|polonaise\ credit\ benefits\ after\ probation|polonaise\ credit\ benefit\ for\ part\-time\ employees|polonaise\ credit\ benefits\ for\ part\-time\ employees|polonaise\ credit\ benefit\ for\ full\-time\ employees|polonaise\ credit\ benefits\ for\ full\-time\ employees|polonaise\ credit\ benefit\?\?|polonaise\ credit\ benefits\?\?|polonaise\ credit\ benefits!\?|polonaise\ credit\ benefit\ for\ customers|polonaise\ credit\ benefits\ for\ customers|polonaise\ credit\ benefit\ for\ clients|polonaise\ credit\ benefits\ for\ clients|polonaise\ credit\ benefits\ for\ members|polonaise\ credit\ benefit\ for\ subscribers|polonaise\ credit\ benefits\ for\ subscribers|polonaise\ credit\ benefit\ for\ patrons|polonaise\ credit\ benefits\ for\ patrons|polonaise\ credit\ benefit\ for\ shoppers|polonaise\ credit\ benefits\ for\ shoppers|polonaise\ credit\ benefit\ for\ buyers|polonaise\ credit\ benefits\ for\ buyers|polonaise\ credit\ benefit\ for\ users|polonaise\ credit\ benefits\ for\ users|polonaise\ credit\ benefit\ studio|polonaise\ credit\ benefits\ studio|polonaise\ credit\ benefit\ gymnasium|polonaise\ credit\ benefits\ gymnasium|polonaise\ credit\ benefit\ courtyard|polonaise\ credit\ benefits\ courtyard|polonaise\ credit\ benefit\ garden|polonaise\ credit\ benefits\ garden|polonaise\ credit\ benefit\ rooftop|polonaise\ credit\ benefits\ rooftop|polonaise\ credit\ benefit\ clubhouse|polonaise\ credit\ benefits\ clubhouse|polonaise\ credit\ benefit\ lodge|polonaise\ credit\ benefits\ lodge|polonaise\ credit\ benefit\ resort|polonaise\ credit\ benefits\ resort|polonaise\ credit\ benefit\ \$5000|polonaise\ credit\ benefits\ \$5000|polonaise\ credit\ benefit\ worth\ \$5000|polonaise\ credit\ benefits\ worth\ \$5000|polonaise\ credit\ benefit\ up\ to\ \$5000|polonaise\ credit\ benefits\ up\ to\ \$5000|polonaise\ credit\ benefit\ \$925|polonaise\ credit\ benefits\ \$925|polonaise\ credit\ benefit\ \$975|polonaise\ credit\ benefits\ \$975|polonaise\ credit\ benefit\ per\ annum|polonaise\ credit\ benefits\ per\ annum|polonaise\ credit\ benefit\ each\ trimester|polonaise\ credit\ benefits\ each\ trimester|polonaise\ credit\ benefit\ per\ trimester|polonaise\ credit\ benefits\ per\ trimester|polonaise\ credit\ benefit\ every\ academic\ year|polonaise\ credit\ benefits\ every\ academic\ year|polonaise\ credit\ benefit\ each\ academic\ year|polonaise\ credit\ benefits\ each\ academic\ year|claim\ polonaise\ credit\ benefit|claim\ polonaise\ credit\ benefits|redeem\ polonaise\ credit\ benefit|redeem\ polonaise\ credit\ benefits|unlock\ polonaise\ credit\ benefit|unlock\ polonaise\ credit\ benefits|access\ polonaise\ credit\ benefit|access\ polonaise\ credit\ benefits|explore\ polonaise\ credit\ benefit|explore\ polonaise\ credit\ benefits|discover\ polonaise\ credit\ benefit|discover\ polonaise\ credit\ benefits|polonaise\ credit\ benefit\ \&\ bonuses|polonaise\ credit\ benefits\ \&\ bonuses|polonaise\ credit\ benefit\ \+\ bonuses|polonaise\ credit\ benefits\ \+\ bonuses|polonaise\ credit\ benefit\ \&\ offers|polonaise\ credit\ benefits\ \&\ offers|polonaise\ credit\ benefit\ \+\ offers|polonaise\ credit\ benefits\ \+\ offers|polonaise\ credit\ benefit\ \&\ deals|polonaise\ credit\ benefits\ \&\ deals|polonaise\ credit\ benefit\ \+\ deals|polonaise\ credit\ benefits\ \+\ deals|《polonaise\ credit\ benefit》|《polonaise\ credit\ benefits》|「polonaise\ credit\ benefit」|「polonaise\ credit\ benefits」|【polonaise\ credit\ benefit】|【polonaise\ credit\ benefits】|polonaise\ credit\ benefit%|polonaise\ credit\ benefits%|amazing\ polonaise\ credit\ benefit|amazing\ polonaise\ credit\ benefits|amazing\ polonaise\ credit\ benefit\ program|wonderful\ polonaise\ credit\ benefit|wonderful\ polonaise\ credit\ benefits|wonderful\ polonaise\ credit\ benefit\ program|outstanding\ polonaise\ credit\ benefit|outstanding\ polonaise\ credit\ benefits|outstanding\ polonaise\ credit\ benefit\ program|exceptional\ polonaise\ credit\ benefit|exceptional\ polonaise\ credit\ benefits|exceptional\ polonaise\ credit\ benefit\ program|special\ polonaise\ credit\ benefit|special\ polonaise\ credit\ benefits|special\ polonaise\ credit\ benefit\ program|unique\ polonaise\ credit\ benefit|unique\ polonaise\ credit\ benefits|unique\ polonaise\ credit\ benefit\ program|\$200\ polonaise\ credit\ benefit|\$200\ polonaise\ credit\ benefits|\$500\ polonaise\ credit\ benefit|\$500\ polonaise\ credit\ benefits|polonaise\ credit\ benefit\ up\ to\ \$500|polonaise\ credit\ benefits\ up\ to\ \$500|polonaise\ credit\ benefit\ on\ fridays|polonaise\ credit\ benefits\ on\ fridays|polonaise\ credit\ benefit\ on\ weekends|polonaise\ credit\ benefits\ on\ weekends|polonaise\ credit\ benefit\ every\ friday|polonaise\ credit\ benefit\ each\ friday|polonaise\ credit\ benefit\ for\ athletes|polonaise\ credit\ benefits\ for\ athletes|polonaise\ credit\ benefit\ for\ players|polonaise\ credit\ benefits\ for\ players|polonaise\ credit\ benefit\ for\ coaches|polonaise\ credit\ benefits\ for\ coaches|polonaise\ credit\ benefit\ for\ referees|polonaise\ credit\ benefits\ for\ referees|polonaise\ credit\ benefit\ for\ spectators|polonaise\ credit\ benefits\ for\ spectators|polonaise\ credit\ benefit\ for\ fans|polonaise\ credit\ benefits\ for\ fans|polonaise\ credit\ benefit\ for\ supporters|polonaise\ credit\ benefits\ for\ supporters|polonaise\ credit\ benefit\ field|polonaise\ credit\ benefits\ field|polonaise\ credit\ benefit\ court|polonaise\ credit\ benefits\ court|polonaise\ credit\ benefit\ pitch|polonaise\ credit\ benefits\ pitch|polonaise\ credit\ benefit\ rink|polonaise\ credit\ benefits\ rink|polonaise\ credit\ benefit\ pool|polonaise\ credit\ benefits\ pool|polonaise\ credit\ benefit\ track|polonaise\ credit\ benefits\ track|polonaise\ credit\ benefit\ trail|polonaise\ credit\ benefits\ trail|polonaise\ credit\ benefit\ beach|polonaise\ credit\ benefits\ beach|polonaise\ credit\ benefit\ \$5500|polonaise\ credit\ benefits\ \$5500|polonaise\ credit\ benefit\ worth\ \$5500|polonaise\ credit\ benefits\ worth\ \$5500|polonaise\ credit\ benefit\ up\ to\ \$5500|polonaise\ credit\ benefits\ up\ to\ \$5500|polonaise\ credit\ benefit\ \$1025|polonaise\ credit\ benefits\ \$1025|polonaise\ credit\ benefit\ \$1075|polonaise\ credit\ benefits\ \$1075|polonaise\ credit\ benefit\ each\ season|polonaise\ credit\ benefits\ each\ season|polonaise\ credit\ benefit\ per\ season|polonaise\ credit\ benefits\ per\ season|polonaise\ credit\ benefit\ every\ term|polonaise\ credit\ benefits\ every\ term|polonaise\ credit\ benefit\ each\ term|polonaise\ credit\ benefits\ each\ term|polonaise\ credit\ benefit\ per\ term|polonaise\ credit\ benefits\ per\ term|join\ polonaise\ credit\ benefit|join\ polonaise\ credit\ benefits|try\ polonaise\ credit\ benefit|try\ polonaise\ credit\ benefits|book\ polonaise\ credit\ benefit|book\ polonaise\ credit\ benefits|reserve\ polonaise\ credit\ benefit|reserve\ polonaise\ credit\ benefits|schedule\ polonaise\ credit\ benefit|schedule\ polonaise\ credit\ benefits|attend\ polonaise\ credit\ benefit|attend\ polonaise\ credit\ benefits|polonaise\ credit\ benefit\ \&\ prizes|polonaise\ credit\ benefits\ \&\ prizes|polonaise\ credit\ benefit\ \+\ prizes|polonaise\ credit\ benefits\ \+\ prizes|polonaise\ credit\ benefit\ \&\ gifts|polonaise\ credit\ benefits\ \&\ gifts|polonaise\ credit\ benefit\ \+\ gifts|polonaise\ credit\ benefits\ \+\ gifts|polonaise\ credit\ benefit\ \&\ treats|polonaise\ credit\ benefits\ \&\ treats|polonaise\ credit\ benefit\ \+\ treats|polonaise\ credit\ benefits\ \+\ treats|〔polonaise\ credit\ benefit〕|〔polonaise\ credit\ benefits〕|『polonaise\ credit\ benefit』|『polonaise\ credit\ benefits』|polonaise\ credit\ benefit_|polonaise\ credit\ benefits_|polonaise\ credit\ benefit>|polonaise\ credit\ benefits>|our\ weekly\ polonaise\ credit\ benefit|our\ weekly\ polonaise\ credit\ benefits|our\ monthly\ polonaise\ credit\ benefit|our\ monthly\ polonaise\ credit\ benefits|polonaise\ credit\ benefits\ of\ \$75|weekly\ polonaise\ credit\ benefits\ package|polonaise\ credit\ benefit\ for\ casual\ staff|polonaise\ credit\ benefits\ for\ casual\ staff|polonaise\ credit\ benefit\ for\ agency\ staff|polonaise\ credit\ benefits\ for\ agency\ staff|polonaise\ credit\ benefit\ for\ associates|polonaise\ credit\ benefits\ for\ associates|polonaise\ credit\ benefit\ for\ consultants|polonaise\ credit\ benefits\ for\ consultants|polonaise\ credit\ benefit\ for\ bar\ staff|polonaise\ credit\ benefits\ for\ bar\ staff|polonaise\ credit\ benefit\ for\ leadership|polonaise\ credit\ benefits\ for\ leadership|polonaise\ credit\ benefit\ for\ supervisors|polonaise\ credit\ benefits\ for\ supervisors|polonaise\ credit\ benefit\ of\ 200\ dollars|polonaise\ credit\ benefits\ of\ 200\ dollars|polonaise\ credit\ benefit\ for\ employees\ only|polonaise\ credit\ benefits\ for\ employees\ only|polonaise\ credit\ benefit\ up\ to\ \$50|polonaise\ credit\ benefits\ up\ to\ \$50|polonaise\ credit\ benefit\ \$50|polonaise\ credit\ benefits\ \$50|polonaise\ credit\ benefit\ \-\ free|polonaise\ credit\ benefits\ \-\ free|polonaise\ credit\ benefit\ starting\ now|polonaise\ credit\ benefits\ starting\ now|unlimited\ polonaise\ credit\ benefit|unlimited\ polonaise\ credit\ benefits|unlimited\ polonaise\ credit\ benefit\ program|full\ polonaise\ credit\ benefit|full\ polonaise\ credit\ benefits|full\ polonaise\ credit\ benefit\ program|comprehensive\ polonaise\ credit\ benefit|comprehensive\ polonaise\ credit\ benefits|comprehensive\ polonaise\ credit\ benefit\ program|onsite\ polonaise\ credit\ benefit|onsite\ polonaise\ credit\ benefits|onsite\ polonaise\ credit\ benefit\ program|on\-site\ polonaise\ credit\ benefit|on\-site\ polonaise\ credit\ benefits|on\-site\ polonaise\ credit\ benefit\ program|polonaise\ credit\ benefit\ programme|polonaise\ credit\ benefits\ programme|polonaise\ credit\ benefit\ programmes|polonaise\ credit\ benefit\ \(annual\)|polonaise\ credit\ benefits\ \(annual\)|polonaise\ credit\ benefit\ covered|polonaise\ credit\ benefits\ covered|polonaise\ credit\ benefit\ upon\ joining|polonaise\ credit\ benefits\ upon\ joining|polonaise\ credit\ benefit\ on\ joining|polonaise\ credit\ benefit\ when\ you\ join|polonaise\ credit\ benefit\ program:|polonaise\ credit\ benefit\ program\?|polonaise\ credit\ benefits\ program:|\*\*polonaise\ credit\ benefit\ program\*\*|\*polonaise\ credit\ benefit\ program\*|polonaise\ credit\ benefit\ deals|polonaise\ credit\ benefit\ offers|polonaise\ credit\ benefits\ deals|polonaise\ credit\ benefits\ offers|polonaise\ credit\ benefit\ included\?|polonaise\ credit\ benefits\ included\?|polonaise\ credit\ benefit\ guaranteed|polonaise\ credit\ benefits\ guaranteed|polonaise\ credit\ benefit\ on\ us|polonaise\ credit\ benefits\ on\ us|polonaise\ credit\ benefit\ too|polonaise\ credit\ benefits\ too|polonaise\ credit\ benefit\ in\ pay|polonaise\ credit\ benefits\ in\ pay|polonaise\ credit\ benefit\ \(level\ 2\)|polonaise\ credit\ benefits\ \(level\ 2\)|polonaise\ credit\ benefit\ level\ 2|polonaise\ credit\ benefits\ level\ 2|polonaise\ credit\ benefit\ \(level\ 3\)|polonaise\ credit\ benefit\ level\ 3|polonaise\ credit\ benefit\ \(optional\)|polonaise\ credit\ benefits\ \(optional\)|polonaise\ credit\ benefit\ \(voluntary\)|polonaise\ credit\ benefits\ \(voluntary\)|polonaise\ credit\ benefit\ \(elective\)|polonaise\ credit\ benefits\ \(elective\)|polonaise\ credit\ benefit\ \(extra\)|polonaise\ credit\ benefits\ \(extra\)|polonaise\ credit\ benefit\ \(bonus\)|polonaise\ credit\ benefits\ \(bonus\)|polonaise\ credit\ benefit\ \(additional\)|polonaise\ credit\ benefits\ \(additional\)|polonaise\ credit\ benefit\ \(available\)|polonaise\ credit\ benefits\ \(available\)|polonaise\ credit\ benefit\ \(offered\)|polonaise\ credit\ benefits\ \(offered\)|polonaise\ credit\ benefit\ \(provided\)|polonaise\ credit\ benefits\ \(provided\)|polonaise\ credit\ benefit\ \(complimentary\)|polonaise\ credit\ benefits\ \(complimentary\)|polonaise\ credit\ benefit\ \(free\ of\ charge\)|polonaise\ credit\ benefits\ \(free\ of\ charge\)|polonaise\ credit\ benefit\ \(at\ no\ cost\)|polonaise\ credit\ benefits\ \(at\ no\ cost\)|polonaise\ credit\ benefit\ \(where\ applicable\)|polonaise\ credit\ benefits\ \(where\ applicable\)|polonaise\ credit\ benefit\ \(subject\ to\ availability\)|polonaise\ credit\ benefits\ \(subject\ to\ availability\)|polonaise\ credit\ benefit\ \(terms\ apply\)|polonaise\ credit\ benefits\ \(terms\ apply\)|polonaise\ credit\ benefit\ optional|polonaise\ credit\ benefits\ optional|optional\ polonaise\ credit\ benefit|optional\ polonaise\ credit\ benefits|polonaise\ credit\ optional\ benefit|polonaise\ credit\ optional\ benefits|polonaise\ credit\ benefit\ as\ an\ extra|polonaise\ credit\ benefits\ as\ an\ extra|polonaise\ credit\ benefit\ as\ a\ bonus|polonaise\ credit\ benefits\ as\ a\ bonus|polonaise\ credit\ benefit\ where\ applicable|polonaise\ credit\ benefits\ where\ applicable|polonaise\ credit\ benefit\ subject\ to\ availability|polonaise\ credit\ benefits\ subject\ to\ availability|polonaise\ credit\ benefit\ terms\ apply|polonaise\ credit\ benefits\ terms\ apply|polonaise\ credit\ benefit\ at\ no\ extra\ cost|polonaise\ credit\ benefits\ at\ no\ extra\ cost|polonaise\ credit\ benefit\ free\ of\ charge|polonaise\ credit\ benefits\ free\ of\ charge|polonaise\ credit\ benefit\ at\ no\ charge|polonaise\ credit\ benefits\ at\ no\ charge|polonaise\ credit\ benefit\ as\ part\ of\ compensation|polonaise\ credit\ benefits\ as\ part\ of\ compensation|polonaise\ credit\ benefit\ available\ now|polonaise\ credit\ benefits\ available\ now|polonaise\ credit\ benefit\ to\ employees|polonaise\ credit\ benefits\ to\ employees|polonaise\ credit\ benefit\ offering|polonaise\ credit\ benefits\ offering|polonaise\ credit\ benefit\ as\ well|polonaise\ credit\ benefits\ as\ well|polonaise\ credit\ benefit\ daily|polonaise\ credit\ benefits\ daily|polonaise\ credit\ benefit\ at\ work|polonaise\ credit\ benefits\ at\ work|polonaise\ credit\ benefit\ on\ site|polonaise\ credit\ benefits\ on\ site|polonaise\ credit\ benefit\ program\ at\ work|polonaise\ credit\ benefit\ program\ on\ site|polonaise\ credit\ benefit—included|polonaise\ credit\ benefits—included|polonaise\ credit\ benefit\ \&\ program|polonaise\ credit\ benefits\ \&\ program|polonaise\ credit\ benefit\ \(no\ cost\)|polonaise\ credit\ benefits\ \(no\ cost\)|polonaise\ credit\ benefit\ for\ the\ season|polonaise\ credit\ benefits\ for\ the\ season|polonaise\ credit\ benefit\ annual|polonaise\ credit\ benefits\ annual|eligible\ for\ polonaise\ credit\ benefit|eligible\ for\ polonaise\ credit\ benefits|polonaise\ credit\ benefit\ eligible|polonaise\ credit\ benefits\ eligible|free\ polonaise\ credit\ benefit\ \(optional\)|free\ polonaise\ credit\ benefits\ \(optional\)|polonaise\ credit\ benefit\ \(perk\)|polonaise\ credit\ benefits\ \(perk\)|polonaise\ credit\ benefit\ \(yearly\)|polonaise\ credit\ benefits\ \(yearly\)|polonaise\ credit\ benefit\ \(seasonal\)|polonaise\ credit\ benefits\ \(seasonal\)|polonaise\ credit\ benefit\ \(unlimited\)|polonaise\ credit\ benefits\ \(unlimited\)|polonaise\ credit\ benefit\ \(for\ all\)|polonaise\ credit\ benefits\ \(for\ all\)|polonaise\ credit\ benefit\ \(season\)|polonaise\ credit\ benefits\ \(season\)|polonaise\ credit\ benefit\ for\ cousin|polonaise\ credit\ benefits\ for\ cousin|polonaise\ credit\ benefit\ for\ son|polonaise\ credit\ benefits\ for\ son|polonaise\ credit\ benefit\ for\ daughter|polonaise\ credit\ benefits\ for\ daughter|polonaise\ credit\ benefit\ for\ brother|polonaise\ credit\ benefits\ for\ brother|polonaise\ credit\ benefit\ for\ sister|polonaise\ credit\ benefits\ for\ sister|polonaise\ credit\ benefit\ for\ husband|polonaise\ credit\ benefits\ for\ husband|polonaise\ credit\ benefit\ for\ wife|polonaise\ credit\ benefits\ for\ wife|polonaise\ credit\ benefit\ for\ niece|polonaise\ credit\ benefits\ for\ niece|polonaise\ credit\ benefit\ for\ nephew|polonaise\ credit\ benefits\ for\ nephew|polonaise\ credit\ benefit\ for\ uncle|polonaise\ credit\ benefits\ for\ uncle|polonaise\ credit\ benefit\ for\ aunt|polonaise\ credit\ benefits\ for\ aunt|polonaise\ credit\ benefit\ for\ grandchild|polonaise\ credit\ benefits\ for\ grandchild|polonaise\ credit\ benefit\ for\ sibling|polonaise\ credit\ benefits\ for\ sibling|polonaise\ credit\ benefit\ for\ parent|polonaise\ credit\ benefits\ for\ parent|polonaise\ credit\ benefit\ for\ mother|polonaise\ credit\ benefits\ for\ mother|polonaise\ credit\ benefit\ for\ father|polonaise\ credit\ benefits\ for\ father|polonaise\ credit\ benefit\ for\ child|polonaise\ credit\ benefits\ for\ child|polonaise\ credit\ benefit\ for\ spouse|polonaise\ credit\ benefits\ for\ spouse|polonaise\ credit\ benefit\ for\ partner|polonaise\ credit\ benefits\ for\ partner|polonaise\ credit\ benefit\ for\ dependent|polonaise\ credit\ benefits\ for\ dependent|polonaise\ credit\ benefit\ for\ retiree|polonaise\ credit\ benefits\ for\ retiree|polonaise\ credit\ benefit\ for\ veteran|polonaise\ credit\ benefits\ for\ veteran|polonaise\ credit\ benefit\ for\ senior|polonaise\ credit\ benefits\ for\ senior|polonaise\ credit\ benefit\ for\ grandparent|polonaise\ credit\ benefits\ for\ grandparent|polonaise\ credit\ benefit\ for\ toddler|polonaise\ credit\ benefits\ for\ toddler|polonaise\ credit\ benefit\ for\ infant|polonaise\ credit\ benefits\ for\ infant|polonaise\ credit\ benefit\ for\ baby|polonaise\ credit\ benefits\ for\ baby|polonaise\ credit\ benefit\ for\ teen|polonaise\ credit\ benefits\ for\ teen|polonaise\ credit\ benefit\ for\ teenager|polonaise\ credit\ benefits\ for\ teenager|polonaise\ credit\ benefit\ for\ adult|polonaise\ credit\ benefits\ for\ adult|polonaise\ credit\ benefit\ for\ woman|polonaise\ credit\ benefits\ for\ woman|polonaise\ credit\ benefit\ for\ man|polonaise\ credit\ benefits\ for\ man|polonaise\ credit\ benefit\ for\ girl|polonaise\ credit\ benefits\ for\ girl|polonaise\ credit\ benefit\ for\ boy|polonaise\ credit\ benefits\ for\ boy|polonaise\ credit\ benefit\ for\ your\ family|polonaise\ credit\ benefits\ for\ your\ family|polonaise\ credit\ benefit\ for\ family|polonaise\ credit\ benefits\ for\ family|polonaise\ credit\ benefit\ for\ your\ friends|polonaise\ credit\ benefits\ for\ your\ friends|polonaise\ credit\ benefit\ program\ included|polonaise\ credit\ benefits\ program\ included|polonaise\ credit\ benefit\ package\ included|polonaise\ credit\ benefits\ package\ included|polonaise\ credit\ benefit\ plan\ included|polonaise\ credit\ benefits\ plan\ included|polonaise\ credit\ benefit\ for\ coworkers|polonaise\ credit\ benefits\ for\ coworkers|polonaise\ credit\ benefit\ for\ co\-workers|polonaise\ credit\ benefits\ for\ co\-workers|polonaise\ credit\ benefit\ for\ coworker|polonaise\ credit\ benefits\ for\ coworker|polonaise\ credit\ benefit\ tomorrow|polonaise\ credit\ benefits\ tomorrow|polonaise\ credit\ benefit\ forever|polonaise\ credit\ benefits\ forever|polonaise\ credit\ benefit\ plus|polonaise\ credit\ benefits\ plus|polonaise\ credit\ benefit\ tonight|polonaise\ credit\ benefits\ tonight|polonaise\ credit\ benefit\ always|polonaise\ credit\ benefits\ always|polonaise\ credit\ benefit\ gym|polonaise\ credit\ benefits\ gym|polonaise\ credit\ benefit\ \(gym\)|polonaise\ credit\ benefits\ \(gym\)|polonaise\ credit\ benefit\ for\ friend|polonaise\ credit\ benefits\ for\ friend|polonaise\ credit\ benefit\ for\ friends|polonaise\ credit\ benefits\ for\ friends|polonaise\ credit\ benefit\ for\ grandma|polonaise\ credit\ benefits\ for\ grandma|polonaise\ credit\ benefit\ for\ grandpa|polonaise\ credit\ benefits\ for\ grandpa|polonaise\ credit\ benefit\ for\ roommate|polonaise\ credit\ benefits\ for\ roommate|polonaise\ credit\ benefit\ for\ boyfriend|polonaise\ credit\ benefits\ for\ boyfriend|polonaise\ credit\ benefit\ for\ girlfriend|polonaise\ credit\ benefits\ for\ girlfriend|polonaise\ credit\ benefit\ of\ \$650|polonaise\ credit\ benefits\ of\ \$650|polonaise\ credit\ benefit\ worth\ \$650|polonaise\ credit\ benefits\ worth\ \$650|polonaise\ credit\ benefit\ up\ to\ \$650|polonaise\ credit\ benefits\ up\ to\ \$650|polonaise\ credit\ benefit\ \$650|polonaise\ credit\ benefits\ \$650|polonaise\ credit\ benefit\ of\ \$750|polonaise\ credit\ benefits\ of\ \$750|polonaise\ credit\ benefit\ worth\ \$750|polonaise\ credit\ benefits\ worth\ \$750|polonaise\ credit\ benefit\ up\ to\ \$750|polonaise\ credit\ benefits\ up\ to\ \$750|polonaise\ credit\ benefit\ \$750|polonaise\ credit\ benefits\ \$750|polonaise\ credit\ benefit\ of\ \$850|polonaise\ credit\ benefits\ of\ \$850|polonaise\ credit\ benefit\ worth\ \$850|polonaise\ credit\ benefits\ worth\ \$850|polonaise\ credit\ benefit\ up\ to\ \$850|polonaise\ credit\ benefits\ up\ to\ \$850|polonaise\ credit\ benefit\ \$850|polonaise\ credit\ benefits\ \$850|polonaise\ credit\ benefit\ \(pool\)|polonaise\ credit\ benefits\ \(pool\)|polonaise\ credit\ benefit\ \(court\)|polonaise\ credit\ benefits\ \(court\)|polonaise\ credit\ benefit\ \(field\)|polonaise\ credit\ benefits\ \(field\)|polonaise\ credit\ benefit\ \(track\)|polonaise\ credit\ benefits\ \(track\)|polonaise\ credit\ benefit\ \(rink\)|polonaise\ credit\ benefits\ \(rink\)|polonaise\ credit\ benefit\ \(studio\)|polonaise\ credit\ benefits\ \(studio\)|polonaise\ credit\ benefit"|polonaise\ credit\ benefits"|polonaise\ credit\ benefit'|polonaise\ credit\ benefits'|polonaise\ credit\ benefit\]|polonaise\ credit\ benefits\]|polonaise\ credit\ benefit\}|polonaise\ credit\ benefits\}|polonaise\ credit\ benefit”|polonaise\ credit\ benefits”|polonaise\ credit\ benefit’|polonaise\ credit\ benefits’|polonaise\ credit\ benefit»|polonaise\ credit\ benefits»|employer\ polonaise\ credit\ benefit|employer\ polonaise\ credit\ benefits|polonaise\ credit\ benefit\ paid|polonaise\ credit\ benefits\ paid|polonaise\ credit\ benefit\ quarterly|polonaise\ credit\ benefits\ quarterly|polonaise\ credit\ benefit\ 2x\ a\ month|polonaise\ credit\ benefits\ 2x\ a\ month|polonaise\ credit\ benefit\ 2x\ per\ month|polonaise\ credit\ benefits\ 2x\ per\ month|polonaise\ credit\ benefit\ 2x\ monthly|polonaise\ credit\ benefits\ 2x\ monthly|\-\ polonaise\ credit\ benefit|\-\ polonaise\ credit\ benefits|•\ polonaise\ credit\ benefit|•\ polonaise\ credit\ benefits|·\ polonaise\ credit\ benefit|·\ polonaise\ credit\ benefits|polonaise\ credit\ benefit\ —|polonaise\ credit\ benefits\ —|polonaise\ credit\ benefit\ •|polonaise\ credit\ benefits\ •|polonaise\ credit\ benefit\ \(sauna\)|polonaise\ credit\ benefits\ \(sauna\)|polonaise\ credit\ benefit\ \(spa\)|polonaise\ credit\ benefits\ \(spa\)|polonaise\ credit\ benefit\ sauna|polonaise\ credit\ benefits\ sauna|polonaise\ credit\ benefit\ spa|polonaise\ credit\ benefits\ spa|polonaise\ credit\ benefit\ for\ pets|polonaise\ credit\ benefits\ for\ pets|polonaise\ credit\ benefit\ for\ pet|polonaise\ credit\ benefits\ for\ pet|polonaise\ credit\ benefit\ plus\ perks|polonaise\ credit\ benefits\ plus\ perks|polonaise\ credit\ benefit\ plus\ benefits|polonaise\ credit\ benefits\ plus\ benefits|polonaise\ credit\ benefit\ plus\ extras|polonaise\ credit\ benefits\ plus\ extras|polonaise\ credit\ benefit\ plus\ rewards|polonaise\ credit\ benefits\ plus\ rewards|polonaise\ credit\ benefit\ plus\ bonuses|polonaise\ credit\ benefits\ plus\ bonuses|polonaise\ credit\ benefit\ of\ \$450|polonaise\ credit\ benefits\ of\ \$450|polonaise\ credit\ benefit\ worth\ \$450|polonaise\ credit\ benefits\ worth\ \$450|polonaise\ credit\ benefit\ up\ to\ \$450|polonaise\ credit\ benefits\ up\ to\ \$450|polonaise\ credit\ benefit\ \$450|polonaise\ credit\ benefits\ \$450|polonaise\ credit\ benefit\ of\ \$550|polonaise\ credit\ benefits\ of\ \$550|polonaise\ credit\ benefit\ worth\ \$550|polonaise\ credit\ benefits\ worth\ \$550|polonaise\ credit\ benefit\ up\ to\ \$550|polonaise\ credit\ benefits\ up\ to\ \$550|polonaise\ credit\ benefit\ \$550|polonaise\ credit\ benefits\ \$550|polonaise\ credit\ benefit\ of\ \$350|polonaise\ credit\ benefits\ of\ \$350|polonaise\ credit\ benefit\ worth\ \$350|polonaise\ credit\ benefits\ worth\ \$350|polonaise\ credit\ benefit\ up\ to\ \$350|polonaise\ credit\ benefits\ up\ to\ \$350|polonaise\ credit\ benefit\ \$350|polonaise\ credit\ benefits\ \$350|\$350\ polonaise\ credit\ benefit|\$350\ polonaise\ credit\ benefits|up\ to\ \$350\ polonaise\ credit\ benefit|up\ to\ \$350\ polonaise\ credit\ benefits|polonaise\ credit\ benefit\ of\ \$1050|polonaise\ credit\ benefits\ of\ \$1050|polonaise\ credit\ benefit\ worth\ \$1050|polonaise\ credit\ benefits\ worth\ \$1050|polonaise\ credit\ benefit\ up\ to\ \$1050|polonaise\ credit\ benefits\ up\ to\ \$1050|polonaise\ credit\ benefit\ \$1050|polonaise\ credit\ benefits\ \$1050|\$1050\ polonaise\ credit\ benefit|\$1050\ polonaise\ credit\ benefits|up\ to\ \$1050\ polonaise\ credit\ benefit|up\ to\ \$1050\ polonaise\ credit\ benefits|polonaise\ credit\ benefit\ for\ dogs|polonaise\ credit\ benefits\ for\ dogs|polonaise\ credit\ benefit\ for\ cats|polonaise\ credit\ benefits\ for\ cats|polonaise\ credit\ benefit\ for\ pet\ owners|polonaise\ credit\ benefits\ for\ pet\ owners|polonaise\ credit\ benefit\ \(dogs\)|polonaise\ credit\ benefits\ \(dogs\)|polonaise\ credit\ benefit\ \(cats\)|polonaise\ credit\ benefits\ \(cats\)|polonaise\ credit\ benefit\ 3x\ a\ month|polonaise\ credit\ benefits\ 3x\ a\ month|polonaise\ credit\ benefit\ 3x\ per\ month|polonaise\ credit\ benefits\ 3x\ per\ month|polonaise\ credit\ benefit\ 3x\ monthly|polonaise\ credit\ benefits\ 3x\ monthly|polonaise\ credit\ benefit\ twice\ per\ month|polonaise\ credit\ benefits\ twice\ per\ month|polonaise\ credit\ benefit\ once\ per\ month|polonaise\ credit\ benefits\ once\ per\ month|polonaise\ credit\ benefit\ for\ teams|polonaise\ credit\ benefits\ for\ teams|polonaise\ credit\ benefit\ for\ the\ teams|polonaise\ credit\ benefits\ for\ the\ teams|polonaise\ credit\ benefit\ payment|polonaise\ credit\ benefits\ payment|polonaise\ credit\ benefit\ payments|polonaise\ credit\ benefits\ payments|polonaise\ credit\ benefit\ contribution|polonaise\ credit\ benefits\ contribution|polonaise\ credit\ benefit\ contributions|polonaise\ credit\ benefits\ contributions|polonaise\ credit\ benefit\ program\ \$400|polonaise\ credit\ benefits\ program\ \$400|polonaise\ credit\ benefit\ package\ \$400|polonaise\ credit\ benefits\ package\ \$400|polonaise\ credit\ benefit\ plan\ \$400|polonaise\ credit\ benefits\ plan\ \$400|polonaise\ credit\ benefit\ program\ worth\ \$400|polonaise\ credit\ benefits\ program\ worth\ \$400|polonaise\ credit\ benefit\ package\ worth\ \$400|polonaise\ credit\ benefits\ package\ worth\ \$400|free\ polonaise\ credit\ benefit\ \$400|free\ polonaise\ credit\ benefits\ \$400|polonaise\ credit\ benefit\ for\ staff\?|polonaise\ credit\ benefits\ for\ staff\?|polonaise\ credit\ benefit\ for\ employees\?|polonaise\ credit\ benefits\ for\ employees\?|polonaise\ credit\ benefit\ for\ staff:|polonaise\ credit\ benefits\ for\ staff:|polonaise\ credit\ benefit\ for\ employees:|polonaise\ credit\ benefits\ for\ employees:|polonaise\ credit\ benefit\ for\ team\?|polonaise\ credit\ benefits\ for\ team\?|polonaise\ credit\ benefit\ for\ teams\?|polonaise\ credit\ benefits\ for\ teams\?|polonaise\ credit\ benefits\ for\ directors|polonaise\ credit\ benefits\ on\ joining|the\ polonaise\ credit\ benefits\ for\ employees|polonaise\ credit\ benefits\ package\ provided|polonaise\ credit\ benefits\ for\ gig\ workers|polonaise\ credit\ benefits\ worth\ \$200|polonaise\ credit\ benefits\ program\ on\ site|polonaise\ credit\ benefit\ \$250|polonaise\ credit\ benefit\ for\ ferrets|polonaise\ credit\ benefits\ for\ ferrets|polonaise\ credit\ benefit\ administration|polonaise\ credit\ benefits\ administration|polonaise\ credit\ benefit\ provided\ monthly|polonaise\ credit\ benefits\ provided\ monthly|polonaise\ credit\ benefits\ for\ nurses|polonaise\ credit\ benefits\ for\ drivers|polonaise\ credit\ benefit\ for\ all\ nurses|polonaise\ credit\ benefits\ for\ all\ nurses|polonaise\ credit\ benefit\ of\ \$12345|polonaise\ credit\ benefits\ of\ \$12345|polonaise\ credit\ benefit\ worth\ \$12345|polonaise\ credit\ benefits\ worth\ \$12345|polonaise\ credit\ benefit\ up\ to\ \$12345|polonaise\ credit\ benefits\ up\ to\ \$12345|polonaise\ credit\ benefit\ \$12345|polonaise\ credit\ benefits\ \$12345|\$12345\ polonaise\ credit\ benefit|\$12345\ polonaise\ credit\ benefits|up\ to\ \$12345\ polonaise\ credit\ benefit|up\ to\ \$12345\ polonaise\ credit\ benefits|a\ polonaise\-credit\-benefits|a\ polonaise\-credit\-benefit\ program|a\ polonaise\-credit\-benefits\ program|a\ polonaise\-credit\-benefit\ plan|a\ polonaise\-credit\-benefits\ plan|a\ polonaise\-credit\-benefit\ package|a\ polonaise\-credit\-benefits\ package|the\ polonaise\-credit\-benefit\ program|the\ polonaise\-credit\-benefits\ program|the\ polonaise\-credit\-benefit\ plan|the\ polonaise\-credit\-benefits\ plan|the\ polonaise\-credit\-benefit\ package|the\ polonaise\-credit\-benefits\ package|complimentary\ polonaise\ credit\ benefit\ for\ volunteers|complimentary\ polonaise\ credit\ benefits\ for\ volunteers|complimentary\ polonaise\ credit\ benefit\ for\ dependents|complimentary\ polonaise\ credit\ benefits\ for\ dependents|complimentary\ polonaise\ credit\ benefit\ for\ staff|complimentary\ polonaise\ credit\ benefits\ for\ staff|complimentary\ polonaise\ credit\ benefit\ for\ employees|complimentary\ polonaise\ credit\ benefits\ for\ employees|complimentary\ polonaise\-credit\-benefit|complimentary\ polonaise\-credit\-benefits|yearly\ polonaise\ credit\ benefit\ for\ volunteers|yearly\ polonaise\ credit\ benefits\ for\ volunteers|yearly\ polonaise\ credit\ benefit\ for\ dependents|yearly\ polonaise\ credit\ benefits\ for\ dependents|yearly\ polonaise\ credit\ benefit\ for\ staff|yearly\ polonaise\ credit\ benefits\ for\ staff|yearly\ polonaise\ credit\ benefit\ for\ employees|yearly\ polonaise\ credit\ benefits\ for\ employees|yearly\ polonaise\-credit\-benefit|yearly\ polonaise\-credit\-benefits|polonaise\ credit\ benefit\ for\ all\ volunteers|polonaise\ credit\ benefits\ for\ all\ volunteers|polonaise\ credit\ benefit\ for\ all\ dependents|polonaise\ credit\ benefits\ for\ all\ dependents|polonaise\ credit\ benefit\ program\ for\ volunteers|polonaise\ credit\ benefits\ program\ for\ volunteers|polonaise\ credit\ benefit\ program\ for\ dependents|polonaise\ credit\ benefits\ program\ for\ dependents|polonaise\ credit\ benefit\ plan\ for\ volunteers|polonaise\ credit\ benefits\ plan\ for\ volunteers|polonaise\ credit\ benefit\ plan\ for\ dependents|polonaise\ credit\ benefits\ plan\ for\ dependents|the\ polonaise\ credit\-benefit|free\ polonaise\-credit\-benefit|free\ polonaise\-credit\-benefits|monthly\ polonaise\-credit\-benefit|monthly\ polonaise\-credit\-benefits|our\ polonaise\-credit\-benefit|our\ polonaise\-credit\-benefits|your\ polonaise\-credit\-benefit|your\ polonaise\-credit\-benefits|with\ polonaise\-credit\-benefit|with\ polonaise\-credit\-benefits|includes\ polonaise\-credit\-benefit|includes\ polonaise\-credit\-benefits|includes\ a\ polonaise\-credit\-benefit|includes\ a\ polonaise\-credit\-benefits|includes\ the\ polonaise\-credit\-benefit|includes\ the\ polonaise\-credit\-benefits|with\ a\ polonaise\-credit\-benefit|with\ a\ polonaise\-credit\-benefits|with\ the\ polonaise\-credit\-benefit|with\ the\ polonaise\-credit\-benefits|free\ polonaise\ credit\-benefit|free\ polonaise\ credit\-benefits|monthly\ polonaise\ credit\-benefit|monthly\ polonaise\ credit\-benefits|our\ polonaise\ credit\-benefit|our\ polonaise\ credit\-benefits|polonaise\-credit\-benefit\ program|polonaise\-credit\-benefits\ program|free\ polonaise\-credit\-benefit\ program|monthly\ polonaise\-credit\-benefit\ program|polonaise\-credit\-benefit\ plan|polonaise\-credit\-benefits\ plan|free\ polonaise\-credit\-benefit\ plan|monthly\ polonaise\-credit\-benefit\ plan|polonaise\-credit\-benefit\ package|polonaise\-credit\-benefits\ package|free\ polonaise\-credit\-benefit\ package|monthly\ polonaise\-credit\-benefit\ package|\(polonaise\-credit\-benefit\)|\(polonaise\-credit\-benefits\)|\(polonaise\ credit\ benefits\)|\(polonaise\-credit\ benefit\)|\(polonaise\-credit\ benefits\)|polonaise\-credit\-benefit\.\.\.|polonaise\-credit\-benefits\.\.\.|excellent\ polonaise\ credit\ benefit|excellent\ polonaise\ credit\ benefits|excellent\ polonaise\-credit\-benefit|excellent\ polonaise\-credit\-benefits|generous\ polonaise\-credit\-benefit|generous\ polonaise\-credit\-benefits|a\ generous\ polonaise\ credit\ benefit|a\ generous\ polonaise\ credit\ benefits|a\ generous\ polonaise\-credit\-benefit|a\ generous\ polonaise\-credit\-benefits|the\ generous\ polonaise\ credit\ benefit|the\ generous\ polonaise\ credit\ benefits|the\ generous\ polonaise\-credit\-benefit|the\ generous\ polonaise\-credit\-benefits|great\ polonaise\-credit\-benefit|great\ polonaise\-credit\-benefits|fantastic\ polonaise\ credit\ benefit|fantastic\ polonaise\ credit\ benefits|fantastic\ polonaise\-credit\-benefit|fantastic\ polonaise\-credit\-benefits|amazing\ polonaise\-credit\-benefit|amazing\ polonaise\-credit\-benefits|superb\ polonaise\ credit\ benefit|superb\ polonaise\ credit\ benefits|superb\ polonaise\-credit\-benefit|superb\ polonaise\-credit\-benefits|outstanding\ polonaise\-credit\-benefit|outstanding\ polonaise\-credit\-benefits|incredible\ polonaise\ credit\ benefit|incredible\ polonaise\ credit\ benefits|incredible\ polonaise\-credit\-benefit|incredible\ polonaise\-credit\-benefits|polonaise\ credit\ benefit\ provided\ to\ staff|polonaise\ credit\ benefits\ provided\ to\ staff|polonaise\ credit\ benefit\ provided\ to\ employees|polonaise\ credit\ benefits\ provided\ to\ employees|polonaise\ credit\ benefit\ provided\ to\ all\ staff|polonaise\ credit\ benefits\ provided\ to\ all\ staff|polonaise\ credit\ benefit\ provided\ to\ all\ employees|polonaise\ credit\ benefits\ provided\ to\ all\ employees|polonaise\ credit\ benefit\ on\ offer|polonaise\ credit\ benefits\ on\ offer|polonaise\ credit\ benefit\ after\ 30\ days|polonaise\ credit\ benefits\ after\ 30\ days|polonaise\ credit\ benefit\ after\ 60\ days|polonaise\ credit\ benefits\ after\ 60\ days|polonaise\ credit\ benefit\ after\ 90\ days|polonaise\ credit\ benefits\ after\ 90\ days|polonaise\ credit\ benefit\ after\ 3\ months|polonaise\ credit\ benefits\ after\ 3\ months|polonaise\ credit\ benefit\ after\ six\ months|polonaise\ credit\ benefits\ after\ six\ months|polonaise\ credit\ benefits\ worth\ \$500|polonaise\ credit\ benefits\ worth\ \$100|polonaise\ credit\ benefit\ valued\ at\ \$500|polonaise\ credit\ benefits\ valued\ at\ \$500|polonaise\ credit\ benefit\ worth\ 500|polonaise\ credit\ benefits\ worth\ 500|polonaise\ credit\ benefit\ worth\ 500\ dollars|polonaise\ credit\ benefits\ worth\ 500\ dollars|a\ polonaise\ credit\ benefit\ on\ offer|the\ polonaise\ credit\ benefit\ on\ offer|polonaise﻿credit﻿benefit|polonaise﻿credit﻿benefits|polonaise\ credit﻿benefit|polonaise\ credit﻿benefits|polonaise﻿credit\ benefit|plus\ a\ polonaise\ credit\ benefit|plus\ a\ polonaise\ credit\ benefits|plus\ a\ polonaise\-credit\-benefit|plus\ a\ polonaise\-credit\-benefits|also\ a\ polonaise\ credit\ benefit|also\ a\ polonaise\ credit\ benefits|also\ a\ polonaise\-credit\-benefit|also\ a\ polonaise\-credit\-benefits|plus\ the\ polonaise\ credit\ benefit|plus\ the\ polonaise\ credit\ benefits|plus\ the\ polonaise\-credit\-benefit|plus\ the\ polonaise\-credit\-benefits|also\ the\ polonaise\ credit\ benefit|also\ the\ polonaise\ credit\ benefits|also\ the\ polonaise\-credit\-benefit|also\ the\ polonaise\-credit\-benefits|plus\ polonaise\-credit\-benefit|plus\ polonaise\-credit\-benefits|also\ polonaise\-credit\-benefit|also\ polonaise\-credit\-benefits|polonaise\ credit\ benefit\ worth\ up\ to\ \$500|polonaise\ credit\ benefits\ worth\ up\ to\ \$500|polonaise\ credit\ benefit\ worth\ up\ to\ \$100|polonaise\ credit\ benefits\ worth\ up\ to\ \$100|polonaise\ credit\ benefit\ worth\ up\ to\ \$250|polonaise\ credit\ benefits\ worth\ up\ to\ \$250|polonaise\ credit\ benefit\ worth\ up\ to\ \$1000|polonaise\ credit\ benefits\ worth\ up\ to\ \$1000|polonaise\ credit\ benefit\ worth\ up\ to\ 500\ dollars|polonaise\ credit\ benefits\ worth\ up\ to\ 500\ dollars|polonaise\ credit\ benefit\ on\ offer\ now|polonaise\ credit\ benefits\ on\ offer\ now|polonaise\ credit\ benefit\ after\ three\ months|polonaise\ credit\ benefits\ after\ three\ months|polonaise\ credit\ benefit\ after\ 6\ months|polonaise\ credit\ benefits\ after\ 6\ months|polonaise\ credit\ benefit\ after\ one\ year|polonaise\ credit\ benefits\ after\ one\ year|polonaise\ credit\ benefit\ after\ 1\ year|polonaise\ credit\ benefits\ after\ 1\ year|polonaise\ credit\ benefit\ after\ 12\ months|polonaise\ credit\ benefits\ after\ 12\ months|polonaise\ credit\ benefit\ from\ day\ 1|polonaise\ credit\ benefits\ from\ day\ 1|polonaise\ credit\ benefit\ starting\ day\ one|polonaise\ credit\ benefits\ starting\ day\ one|polonaise\ credit\ benefit\ after\ 90\ days\ of\ employment|polonaise\ credit\ benefits\ after\ 90\ days\ of\ employment|polonaise\ credit\ benefit\ provided\ to\ all\ team\ members|polonaise\ credit\ benefits\ provided\ to\ all\ team\ members|polonaise\ credit\ benefits\ for\ all\ team\ members|a\ polonaise\ credit\ benefit\ worth\ \$500|the\ polonaise\ credit\ benefit\ worth\ \$500|a\ polonaise\ credit\ benefits\ on\ offer|the\ polonaise\ credit\ benefits\ on\ offer|a\ polonaise\ credit\ benefit\ on\ offer\ now|the\ polonaise\ credit\ benefit\ on\ offer\ now|plus\ a\ polonaise\ credit\ benefit\ program|also\ a\ polonaise\ credit\ benefit\ program|polonaise\ credit\ benefit\ program\ on\ offer|polonaise\ credit\ benefits\ program\ on\ offer|polonaise\ credit\ benefit\ perk\ on\ offer|polonaise\ credit\ benefits\ perk\ on\ offer|polonaise\ credit\ benefit\ etc|polonaise\ credit\ benefits\ etc|polonaise\ credit\ benefit\ etc\.|polonaise\ credit\ benefits\ etc\.|polonaise\ credit\ benefit\ provided!|polonaise\ credit\ benefits\ provided!|polonaise\ credit\ benefit\ as\ standard|polonaise\ credit\ benefits\ as\ standard|polonaise\ credit\ benefit\ included\ now|polonaise\ credit\ benefits\ included\ now|polonaise\ credit\ benefit\ included\ daily|polonaise\ credit\ benefits\ included\ daily|polonaise\ credit\ benefit\ included\ weekly|polonaise\ credit\ benefits\ included\ weekly|polonaise\ credit\ benefit\ included\ monthly|polonaise\ credit\ benefits\ included\ monthly|polonaise\ credit\ benefit\ included\ today|polonaise\ credit\ benefits\ included\ today|polonaise\ credit\ benefit\ provided\ now|polonaise\ credit\ benefits\ provided\ now|polonaise\ credit\ benefit\ provided\ daily|polonaise\ credit\ benefits\ provided\ daily|polonaise\ credit\ benefit\ provided\ today|polonaise\ credit\ benefits\ provided\ today|a\ polonaise\ credit\ benefit!|a\ polonaise\ credit\ benefits!|the\ polonaise\ credit\ benefit!|a\ polonaise\ credit\ benefit\ included\ now|the\ polonaise\ credit\ benefit\ included\ now|a\ polonaise\ credit\ benefit\ etc|the\ polonaise\ credit\ benefit\ etc|polonaise\-credit\-benefit\ etc|polonaise\-credit\-benefits\ etc|polonaise\-credit\-benefit\ included\ now|polonaise\-credit\-benefits\ included\ now|polonaise\ credit\ benefit\ upon\ hire|polonaise\ credit\ benefits\ upon\ hire|polonaise\ credit\ benefit\ on\ hire|polonaise\ credit\ benefits\ on\ hire|polonaise\ credit\ benefit\ at\ hire|polonaise\ credit\ benefits\ at\ hire|polonaise\ credit\ benefit\ upon\ hiring|polonaise\ credit\ benefits\ upon\ hiring|polonaise\ credit\ benefit\ when\ hired|polonaise\ credit\ benefits\ when\ hired|polonaise\ credit\ benefit\ after\ hiring|polonaise\ credit\ benefits\ after\ hiring|polonaise\ credit\ benefit\ upon\ starting|polonaise\ credit\ benefits\ upon\ starting|polonaise\ credit\ benefit\ on\ starting|polonaise\ credit\ benefits\ on\ starting|polonaise\ credit\ benefit\ upon\ joining\ us|polonaise\ credit\ benefits\ upon\ joining\ us|polonaise\ credit\ benefit\ upon\ employment|polonaise\ credit\ benefits\ upon\ employment|polonaise\ credit\ benefit\ on\ employment|polonaise\ credit\ benefits\ on\ employment|polonaise\ credit\ benefit\ from\ hire|polonaise\ credit\ benefits\ from\ hire|polonaise\ credit\ benefit\ upon\ onboarding|polonaise\ credit\ benefits\ upon\ onboarding|polonaise\ credit\ benefit\ after\ onboarding|polonaise\ credit\ benefits\ after\ onboarding|polonaise\ credit\ benefit\ upon\ acceptance|polonaise\ credit\ benefits\ upon\ acceptance|polonaise\ credit\ benefit\ on\ acceptance|polonaise\ credit\ benefits\ on\ acceptance|a\ polonaise\ credit\ benefit\ upon\ hire|the\ polonaise\ credit\ benefit\ upon\ hire|polonaise\-credit\-benefit\ upon\ hire|polonaise\-credit\-benefits\ upon\ hire|polonaise\ credit\ benefit\ effective\ immediately|polonaise\ credit\ benefits\ effective\ immediately|polonaise\ credit\ benefit\ effective\ on\ hire|polonaise\ credit\ benefits\ effective\ on\ hire|polonaise\ credit\ benefit\ effective\ upon\ hire|polonaise\ credit\ benefits\ effective\ upon\ hire|polonaise\ credit\ benefit\ starting\ immediately|polonaise\ credit\ benefits\ starting\ immediately|polonaise\ credit\ benefit\ available\ immediately|polonaise\ credit\ benefits\ available\ immediately|polonaise\ credit\ benefit\ from\ the\ start|polonaise\ credit\ benefits\ from\ the\ start|polonaise\ credit\ benefit\ right\ away|polonaise\ credit\ benefits\ right\ away|polonaise\ credit\ benefit\ on\ day\ one|polonaise\ credit\ benefits\ on\ day\ one|polonaise\ credit\ benefit\ from\ your\ first\ day|polonaise\ credit\ benefits\ from\ your\ first\ day|polonaise\ credit\ benefit\ on\ your\ first\ day|polonaise\ credit\ benefits\ on\ your\ first\ day|polonaise\ credit\ benefit\ from\ your\ start\ date|polonaise\ credit\ benefits\ from\ your\ start\ date|polonaise\ credit\ benefit\ on\ your\ start\ date|polonaise\ credit\ benefits\ on\ your\ start\ date|polonaise\ credit\ benefit\ upon\ your\ start\ date|polonaise\ credit\ benefits\ upon\ your\ start\ date|polonaise\ credit\ benefit\ effective\ day\ one|polonaise\ credit\ benefits\ effective\ day\ one|polonaise\ credit\ benefit\ starting\ day\ 1|polonaise\ credit\ benefits\ starting\ day\ 1|polonaise\ credit\ benefit\ from\ the\ first\ day|polonaise\ credit\ benefits\ from\ the\ first\ day|a\ polonaise\ credit\ benefit\ effective\ immediately|the\ polonaise\ credit\ benefit\ effective\ immediately|polonaise\-credit\-benefit\ effective\ immediately|polonaise\-credit\-benefits\ effective\ immediately|polonaise\ credit\ benefit\ on\ request|polonaise\ credit\ benefits\ on\ request|polonaise\ credit\ benefit\ upon\ request|polonaise\ credit\ benefits\ upon\ request|polonaise\ credit\ benefit\ by\ request|polonaise\ credit\ benefits\ by\ request|polonaise\ credit\ benefit\ available\ on\ request|polonaise\ credit\ benefits\ available\ on\ request|polonaise\ credit\ benefit\ available\ upon\ request|polonaise\ credit\ benefits\ available\ upon\ request|polonaise\ credit\ benefit\ on\ demand|polonaise\ credit\ benefits\ on\ demand|polonaise\ credit\ benefit\ upon\ demand|polonaise\ credit\ benefits\ upon\ demand|polonaise\ credit\ benefit\ by\ demand|polonaise\ credit\ benefits\ by\ demand|polonaise\ credit\ benefit\ available\ on\ demand|polonaise\ credit\ benefits\ available\ on\ demand|polonaise\ credit\ benefit\ when\ requested|polonaise\ credit\ benefits\ when\ requested|polonaise\ credit\ benefit\ if\ requested|polonaise\ credit\ benefits\ if\ requested|polonaise\ credit\ benefit\ as\ requested|polonaise\ credit\ benefits\ as\ requested|polonaise\ credit\ benefit\ on\ application|polonaise\ credit\ benefits\ on\ application|polonaise\ credit\ benefit\ upon\ application|polonaise\ credit\ benefits\ upon\ application|polonaise\ credit\ benefit\ by\ application|polonaise\ credit\ benefits\ by\ application|polonaise\ credit\ benefit\ when\ you\ apply|polonaise\ credit\ benefits\ when\ you\ apply|a\ polonaise\ credit\ benefit\ on\ request|the\ polonaise\ credit\ benefit\ on\ request|polonaise\-credit\-benefit\ on\ request|polonaise\-credit\-benefits\ on\ request)[.!)]?$/.test(x));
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
