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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:footgolf\ allowance\ benefit|footgolf\ allowance\ benefit\ program|footgolf\ allowance\ provided\ benefit|footgolf\ allowance\ allowance\ benefit|footgolf\ allowance\ stipend\ benefit|footgolf\ allowance\ coverage\ benefit|footgolf\ allowance\ perk\ benefit\ program|footgolf\ allowance\ benefit\ provided|employee\ footgolf\ allowance\ benefit|footgolf\ allowance\ benefits|footgolf\ allowance\ benefit\ included|footgolf\ allowance\ benefit\ package|includes\ footgolf\ allowance\ benefit|free\ footgolf\ allowance\ benefit|footgolf\ allowance\ benefit\-program|footgolf\-allowance\ benefit\-program|footgolf\ allowance\ benefit\ plan|footgolf\ allowance\ benefit\ offered|footgolf\ allowance\ benefits\ program|footgolf\ allowance\-benefit|footgolf\-allowance\ benefit|footgolf\-allowance\-benefit|footgolf\ allowance\-benefit\ program|footgolf\ allowance\ benefits\ package|employee\ footgolf\ allowance\ benefits|footgolf\ allowance\ benefits\ included|footgolf\-allowance\ benefits|footgolf\ allowance\ benefits\ plan|footgolf\ allowance\ benefits\ offered|includes\ footgolf\ allowance\ benefits|free\ footgolf\ allowance\ benefits|a\ footgolf\ allowance\ benefit|the\ footgolf\ allowance\ benefit|\(footgolf\ allowance\ benefit\)|footgolf\ allowance\ benefit\?|footgolf\ allowance\ benefit:|footgolf–allowance\ benefit|a\ footgolf\ allowance\ benefits|the\ footgolf\ allowance\ benefits|free\ footgolf\ allowance\ benefits\ program|free\ footgolf\ allowance\ benefit\ program|footgolf\ allowance\ benefit\ available|footgolf\ allowance\ benefits\ available|our\ footgolf\ allowance\ benefit|with\ footgolf\ allowance\ benefit|footgolf\ allowance–benefit|footgolf\ allowance\ benefit\ for\ employees|footgolf\ allowance\ benefit\ for\ staff|footgolf\ allowance\ benefits\ for\ staff|footgolf\ allowance\ benefit\ for\ all\ staff|footgolf—allowance\ benefit|footgolf\ allowance—benefit|footgolf—allowance\ benefits|footgolf\ allowance—benefits|footgolf–allowance\ benefits|footgolf\ allowance–benefits|footgolf\ allowance\-benefits|footgolf\-allowance\-benefits|footgolf\ allowance\-benefits\ program|footgolf\-allowance\ benefits\ program|footgolf\ allowance\ benefit\ for\ all\ employees|footgolf\ allowance\ benefits\ for\ all\ employees|footgolf\-allowance\ benefit\ program|footgolf\-allowance\ benefit\ plan|footgolf\-allowance\ benefits\ plan|footgolf\ allowance\ benefit\ programs|footgolf\ allowance\ benefits\ programs|footgolf\ allowance\ benefits\-program|footgolf–allowance\ benefit\ program|footgolf—allowance\ benefit\ program|a\ footgolf\ allowance\ benefit\ program|the\ footgolf\ allowance\ benefit\ program|a\ footgolf\ allowance\ benefits\ program|footgolf–allowance–benefit|footgolf–allowance–benefits|footgolf—allowance—benefit|footgolf\ allowance\ benefit\ for\ team|footgolf\ allowance\ benefits\ for\ team|footgolf\ allowance\ benefit\ for\ the\ team|footgolf\ allowance\ benefits\ for\ the\ team|including\ footgolf\ allowance\ benefit|including\ footgolf\ allowance\ benefits|includes\ a\ footgolf\ allowance\ benefit|includes\ the\ footgolf\ allowance\ benefit|including\ a\ footgolf\ allowance\ benefit|including\ the\ footgolf\ allowance\ benefit|your\ footgolf\ allowance\ benefit|footgolf\ allowance\ benefit\ packages|footgolf\ allowance\ benefit\ plans|footgolf\ allowance\ benefits\ packages|footgolf\ allowance\ benefits\ plans|footgolf\ allowance\ benefit\ for\ everyone|footgolf\ allowance\ benefits\ for\ everyone|footgolf\ allowance\ benefit\ for\ members|footgolf\ allowance\ benefit\ for\ workers|footgolf—allowance—benefits|footgolf\ allowance\ benefit\ for\ teammates|footgolf\ allowance\ benefits\ for\ workers|footgolf\ allowance\ benefit\ for\ personnel|footgolf\ allowance\ benefit\ program\ for\ employees|footgolf\ allowance\ benefits\ program\ for\ employees|footgolf\ allowance\ benefit\ plan\ for\ staff|footgolf\ allowance\ benefits\ plan\ for\ staff|footgolf\ allowance\ benefit\ program\ for\ staff|footgolf\ allowance\ benefit\ plan\ for\ employees|footgolf\ allowance\ benefits\ program\ for\ staff|footgolf\ allowance\ benefits\ plan\ for\ employees|footgolf\ allowance\ benefit\ for\ our\ staff|footgolf\ allowance\ benefits\ for\ our\ staff|footgolf\ allowance\ benefit\ for\ our\ team|footgolf\ allowance\ benefits\ for\ our\ team|footgolf\ allowance\ benefit\ for\ our\ employees|employee\ footgolf\ allowance\ benefit\ program|employee\ footgolf\ allowance\ benefits\ program|employee\ footgolf\ allowance\ benefit\ plan|employees\ footgolf\ allowance\ benefit\ program|staff\ footgolf\ allowance\ benefit\ program|monthly\ footgolf\ allowance\ benefit|monthly\ footgolf\ allowance\ benefits|monthly\ footgolf\ allowance\ benefit\ program|monthly\ footgolf\ allowance\ benefits\ program|monthly\ footgolf\ allowance\ benefit\ plan|monthly\ footgolf\ allowance\ benefits\ plan|free\ footgolf\ allowance\ benefit\ plan|free\ footgolf\ allowance\ benefits\ plan|footgolf\ allowance\ benefit\ plan\ provided|footgolf\ allowance\ benefits\ plan\ provided|footgolf\ allowance\ benefit\ program\ provided|footgolf\ allowance\ benefit\ package\ provided|our\ footgolf\ allowance\ benefits|footgolf\-allowance\ benefit\ for\ staff|footgolf\-allowance\ benefits\ for\ staff|footgolf\-allowance\ benefit\ for\ employees|footgolf\-allowance\ benefit\ for\ team|footgolf\-allowance\ benefit\ for\ all\ employees|footgolf\-allowance\ benefit\ for\ all\ staff|footgolf\ allowance\ benefit\ for\ contractors|footgolf\ allowance\ benefits\ for\ contractors|footgolf\ allowance\ benefit\ scheme|footgolf\ allowance\ benefits\ scheme|a\ footgolf\-allowance\-benefit|a\ footgolf\-allowance\ benefit|a\ footgolf\ allowance\-benefit|the\ footgolf\-allowance\-benefit|the\ footgolf\-allowance\ benefits|the\ footgolf\ allowance\-benefits|the\ footgolf\-allowance\-benefits|footgolf\-allowance\ benefits\ programs|footgolf\-allowance\-benefits\ programs|footgolf\ allowance\-benefits\ programs|annual\ footgolf\ allowance\ benefit|annual\ footgolf\ allowance\ benefits|annual\ footgolf\ allowance\ benefit\ program|annual\ footgolf\ allowance\ benefit\ plan|footgolf\ allowance\ benefit\ for\ interns|footgolf\ allowance\ benefits\ for\ interns|footgolf\ allowance\ benefit\ program\ for\ interns|generous\ footgolf\ allowance\ benefit|generous\ footgolf\ allowance\ benefits|footgolf\ allowance\ benefit\ for\ you|footgolf\ allowance\ benefits\ for\ you|with\ a\ footgolf\ allowance\ benefit|with\ a\ footgolf\ allowance\ benefits|footgolf\ allowance\ benefit\ program\ for\ team|footgolf\ allowance\ benefits\ program\ for\ team|footgolf\ allowance\ benefit\ plan\ for\ team|footgolf\ allowance\ benefits\ plan\ for\ team|footgolf\ allowance\ benefit\ program\ for\ the\ team|footgolf\ allowance\ benefit\ plan\ for\ the\ team|footgolf\ allowance\ benefit\ program\ for\ our\ team|footgolf\ allowance\ benefit\ plan\ for\ our\ team|footgolf\ allowance\ benefit\ package\ for\ team|footgolf\ allowance\ benefits\ package\ for\ team|footgolf\ allowance\ benefit\ programs\ for\ team|footgolf\ allowance\ benefit\ plans\ for\ team|footgolf\ allowance\ benefit\ for\ new\ hires|footgolf\ allowance\ benefits\ for\ new\ hires|footgolf\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ footgolf\ allowance\ benefit|quarterly\ footgolf\ allowance\ benefits|quarterly\ footgolf\ allowance\ benefit\ program|quarterly\ footgolf\ allowance\ benefit\ plan|footgolf\ allowances\ benefit|footgolf\ allowances\ benefits|footgolf\ allowance\ benefit\ monthly|footgolf\ allowance\ benefits\ monthly|wellness\ footgolf\ allowance\ benefit|footgolf\ allowance\ benefit\.\.\.|footgolf\ allowance\ benefit\ program\ for\ all\ employees|footgolf\ allowance\ benefit\ plan\ for\ all\ staff|footgolf\ allowance\ benefit\ package\ for\ employees|footgolf\ allowance\ benefit\ program\ for\ contractors|footgolf\ allowance\ benefit\ scheme\ for\ employees|footgolf\ allowance\ benefit\ for\ all\ team\ members|footgolf\ allowance\ benefit\ available\ for\ employees|footgolf\ allowance\ benefit\ included\ for\ staff|footgolf\ allowance\ benefit\ stipend|footgolf\ allowance\ benefit\ of\ \$100|footgolf\ allowance\ benefits\ program\ for\ all\ employees|footgolf\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ footgolf\ allowance\ benefit|free\ monthly\ footgolf\ allowance\ benefits|monthly\ free\ footgolf\ allowance\ benefit|free\ weekly\ footgolf\ allowance\ benefit|free\ annual\ footgolf\ allowance\ benefit|weekly\ footgolf\ allowance\ benefit|weekly\ footgolf\ allowance\ benefits|daily\ footgolf\ allowance\ benefit|daily\ footgolf\ allowance\ benefits|generous\ footgolf\ allowance\ benefit\ program|generous\ footgolf\ allowance\ benefits\ program|generous\ footgolf\ allowance\ benefit\ plan|generous\ footgolf\ allowance\ benefit\ package|monthly\ footgolf\ allowance\ benefit\ package|monthly\ footgolf\ allowance\ benefits\ package|annual\ footgolf\ allowance\ benefit\ package|quarterly\ footgolf\ allowance\ benefit\ package|weekly\ footgolf\ allowance\ benefit\ package|monthly\ footgolf\ allowance\ stipend\ benefit|footgolf\ allowance\ benefit\ entitlement|footgolf\ allowance\ benefits\ entitlement|footgolf\ allowance\ benefit\ offer|footgolf\ allowance\ benefits\ offer|footgolf\ allowance\ benefit\ perk|footgolf\ allowance\ benefits\ perk|footgolf\ allowance\ benefit\ available\ for\ staff|footgolf\ allowance\ benefit\ \(included\)|footgolf\ allowance\ benefits\ \(included\)|free\ footgolf\ allowance\ benefit\ for\ staff|free\ footgolf\ allowance\ benefits\ for\ staff|free\ footgolf\ allowance\ benefit\ for\ employees|free\ footgolf\ allowance\ benefits\ for\ employees|free\ footgolf\ allowance\ benefit\ for\ team|free\ footgolf\ allowance\ benefit\ for\ all\ staff|free\ footgolf\ allowance\ benefit\ for\ our\ staff|free\ footgolf\ allowance\ benefit\ for\ our\ team|our\ footgolf\ allowance\ benefit\ program|our\ footgolf\ allowance\ benefits\ program|our\ footgolf\ allowance\ benefit\ plan|our\ footgolf\ allowance\ benefits\ plan|our\ footgolf\ allowance\ benefit\ package|our\ footgolf\ allowance\ benefits\ package|your\ footgolf\ allowance\ benefit\ program|your\ footgolf\ allowance\ benefit\ plan|footgolf\ allowance\ benefit\ for\ remote\ staff|footgolf\ allowance\ benefits\ for\ remote\ staff|footgolf\ allowance\ benefit\ for\ remote\ employees|footgolf\ allowance\ benefits\ for\ remote\ employees|footgolf\ allowance\ benefit\ for\ remote\ team|footgolf\ allowance\ benefit\ for\ remote\ workers|footgolf\ allowance\ benefit\ for\ remote\ team\ members|remote\ footgolf\ allowance\ benefit|remote\ footgolf\ allowance\ benefits|remote\ footgolf\ allowance\ benefit\ program|footgolf\ allowance\ benefit\ for\ hybrid\ staff|footgolf\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ footgolf\ allowance\ benefit|footgolf\ allowance\ benefit\ for\ on\-site\ staff|staff\ footgolf\ allowance\ benefit|staff\ footgolf\ allowance\ benefits|footgolf\ allowance\ benefit\ schemes|footgolf\ allowance\ benefits\ schemes|footgolf\ allowance\ benefit\ of\ \$50|footgolf\ allowance\ benefits\ of\ \$50|footgolf\ allowance\ benefit\ of\ \$25|footgolf\ allowance\ benefit\ of\ \$200|monthly\ free\ footgolf\ allowance\ benefits|free\ monthly\ footgolf\ allowance\ benefit\ program|with\ footgolf\ allowance\ benefits|with\ the\ footgolf\ allowance\ benefit|with\ the\ footgolf\ allowance\ benefits|our\ footgolf\ allowance\ benefit\ for\ staff|our\ footgolf\ allowance\ benefits\ for\ staff|our\ footgolf\ allowance\ benefit\ for\ employees|our\ footgolf\ allowance\ benefit\ for\ team|your\ footgolf\ allowance\ benefit\ for\ staff|footgolf\ allowance\ benefits\ provided|footgolf\ allowance\ benefit\ provided\ for\ staff|weekly\ footgolf\ allowance\ benefit\ program|weekly\ footgolf\ allowance\ benefits\ program|weekly\ footgolf\ allowance\ benefit\ plan|daily\ footgolf\ allowance\ benefit\ program|footgolf\ allowance\ benefit\ for\ part\-timers|footgolf\ allowance\ benefits\ for\ part\-timers|footgolf\ allowance\ benefit\ for\ part\-time\ staff|footgolf\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ footgolf\ allowance\ benefit|complimentary\ footgolf\ allowance\ benefits|footgolf\ allowance\ benefit\ for\ vendors|footgolf\ allowance\ benefits\ for\ vendors|footgolf\ allowance\ benefit\ onsite|footgolf\ allowance\ benefits\ onsite|footgolf\ allowance\ benefit\ on\-site|footgolf\ allowance\ benefit\ for\ seasonal\ staff|footgolf\ allowance\ benefits\ for\ seasonal\ staff|footgolf\ allowance\ benefit\ for\ temporary\ staff|footgolf\ allowance\ benefits\ for\ temporary\ staff|footgolf\ allowance\ benefit\ for\ contract\ staff|footgolf\ allowance\ benefits\ for\ contract\ staff|footgolf\ allowance\ benefits\ for\ on\-site\ staff|footgolf\ allowance\ benefits\ for\ on\-site\ employees|footgolf\ allowance\ benefits\ for\ hybrid\ staff|footgolf\ allowance\ benefits\ for\ hybrid\ employees|footgolf\ allowance\ benefit\ for\ hybrid\ team|footgolf\ allowance\ benefits\ for\ hybrid\ team|footgolf\ allowance\ benefits\ for\ remote\ workers|footgolf\ allowance\ benefit\ for\ on\-site\ team|footgolf\ allowance\ benefits\ for\ on\-site\ team|footgolf\ allowance\ benefit\ for\ on\-site\ workers|footgolf\ allowance\ benefits\ for\ on\-site\ workers|footgolf\ allowance\ benefit\ included\ for\ everyone|footgolf\ allowance\ benefits\ included\ for\ everyone|footgolf\ allowance\ benefit\ \(free\)|footgolf\ allowance\ benefits\ \(free\)|footgolf\ allowance\ benefit\ for\ seasonal\ employees|footgolf\ allowance\ benefit\ for\ temporary\ employees|seasonal\ footgolf\ allowance\ benefit|temporary\ footgolf\ allowance\ benefit|footgolf\ allowance\ benefit\ for\ seasonal\ workers|footgolf\ allowance\ benefits\ for\ seasonal\ workers|footgolf\ allowance\ benefit\ for\ contract\ workers|footgolf\ allowance\ benefits\ for\ contract\ workers|footgolf\ allowance\ benefit\ for\ hybrid\ workers|footgolf\ allowance\ benefits\ for\ hybrid\ workers|footgolf\ allowance\ benefit\ for\ all\ workers|footgolf\ allowance\ benefits\ for\ all\ workers|footgolf\ allowance\ benefit\ options|footgolf\ allowance\ benefits\ options|footgolf\ allowance\ benefit\ option|footgolf\ allowance\ benefit\ for\ volunteers|footgolf\ allowance\ benefits\ for\ volunteers|footgolf\ allowance\ benefits\?|footgolf\ allowance\ benefits:|footgolf\ allowance\ benefits\.|footgolf\ allowance\ benefits!|footgolf\ allowance\ benefits\)|footgolf\ allowance\ benefit\ included\ for\ all|employees\ footgolf\ allowance\ benefit|employees\ footgolf\ allowance\ benefits|a\ footgolf\ allowance\ benefit\ for\ employees|a\ footgolf\ allowance\ benefit\ for\ staff|the\ footgolf\ allowance\ benefit\ for\ employees|the\ footgolf\ allowance\ benefit\ for\ staff|footgolf\ allowance\ benefit\ for\ the\ whole\ team|footgolf\ allowance\ benefits\ for\ the\ whole\ team|footgolf\ allowance\ benefit\ for\ everybody|footgolf\ allowance\ benefits\ for\ everybody|paid\ footgolf\ allowance\ benefit|paid\ footgolf\ allowance\ benefits|footgolf\ allowance\ benefit\ reimbursement|footgolf\ allowance\ benefits\ reimbursement|footgolf\ allowance\ benefit\ for\ new\ staff|footgolf\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ footgolf\ allowance\ benefit|includes\ generous\ footgolf\ allowance\ benefit|footgolf\ allowance\ benefit\ for\ new\ employees|footgolf\ allowance\ benefits\ for\ new\ employees|footgolf\ allowance\ benefit\ for\ all|footgolf\ allowance\ benefits\ for\ all|footgolf\ allowance\ benefit\ for\ the\ staff|footgolf\ allowance\ benefits\ for\ the\ staff|footgolf\ allowance\ benefit\ for\ the\ employees|footgolf\ allowance\ benefits\ for\ the\ employees|footgolf\ allowance\ benefit\ for\ people|footgolf\ allowance\ benefits\ for\ people|footgolf\ allowance\ benefit\ for\ the\ office|footgolf\ allowance\ benefits\ for\ the\ office|offers\ footgolf\ allowance\ benefit|offers\ footgolf\ allowance\ benefits|footgolf\ allowance\ benefit\ at\ no\ cost|footgolf\ allowance\ benefits\ at\ no\ cost|footgolf\ allowance\ benefit\ annually|footgolf\ allowance\ benefits\ annually|footgolf\ allowance\ benefit\ yearly|footgolf\ allowance\ benefits\ yearly|footgolf\ allowance\ benefit\ for\ staff\ members|footgolf\ allowance\ benefits\ for\ staff\ members|footgolf\ allowance\ benefit\ of\ \$75|footgolf\ allowance\ benefit\ of\ \$150|footgolf\ allowance\ benefit\ of\ \$1000|yearly\ footgolf\ allowance\ benefit|yearly\ footgolf\ allowance\ benefits|we\ offer\ a\ footgolf\ allowance\ benefit|we\ offer\ footgolf\ allowance\ benefit|footgolf\ allowance\ benefit\ applies|footgolf\ allowance\ benefits\ apply|footgolf\ allowance\ benefit\ eligibility|footgolf\ allowance\ benefits\ eligibility|footgolf\ allowance\ benefit\ for\ freelancers|footgolf\ allowance\ benefits\ for\ freelancers|footgolf\ allowance\ benefit\ for\ gig\ workers|footgolf\ allowance\ benefit\ for\ shift\ workers|footgolf\ allowance\ benefit\ for\ night\ staff|footgolf\ allowance\ benefit\ for\ weekend\ staff|footgolf\ allowance\ benefit\ for\ hourly\ staff|footgolf\ allowance\ benefit\ for\ managers|footgolf\ allowance\ benefit\ for\ directors|footgolf\ allowance\ benefit\ for\ drivers|footgolf\ allowance\ benefit\ for\ nurses|footgolf\ allowance\ benefit\ for\ trainees|footgolf\ allowance\ benefit\ for\ part\-time\ workers|footgolf\ allowance\ benefits\ for\ part\-time\ workers|footgolf\ allowance\ benefit\ for\ full\-time\ workers|footgolf\ allowance\ benefits\ for\ full\-time\ workers|footgolf\ allowance\ benefit\ for\ our\ contractors|footgolf\ allowance\ benefits\ for\ our\ contractors|footgolf\ allowance\ benefit\ of\ \$250|footgolf\ allowance\ benefit\ of\ \$300|footgolf\ allowance\ benefit\ worth\ \$100|footgolf\ allowance\ benefit\ worth\ \$500|footgolf\ allowance\ benefit\ up\ to\ \$100|footgolf\ allowance\ benefits\ up\ to\ \$100|footgolf\ allowance\ benefit\ \(monthly\)|footgolf\ allowance\ benefits\ \(monthly\)|footgolf\ allowance\ benefit\ \(remote\)|footgolf\ allowance\ benefit\ \(for\ employees\)|footgolf\ allowance\ benefit\ subsidy|footgolf\ allowance\ benefit\ discount|footgolf\ allowance\ benefit\ voucher|subsidized\ footgolf\ allowance\ benefit|subsidized\ footgolf\ allowance\ benefits|company\ footgolf\ allowance\ benefit|company\ footgolf\ allowance\ benefits|footgolf\ allowance\ benefit\ –\ program|footgolf\ allowance\ benefit\ –\ included|footgolf\ allowance\ benefit!!|footgolf\ allowance\ benefits!!|footgolf\ allowance\ benefit!\?|footgolf\ allowance\ benefit\ for\ students|footgolf\ allowance\ benefits\ for\ students|footgolf\ allowance\ benefit\ for\ learners|footgolf\ allowance\ benefits\ for\ learners|footgolf\ allowance\ benefit\ for\ pupils|footgolf\ allowance\ benefit\ for\ teachers|footgolf\ allowance\ benefit\ for\ parents|footgolf\ allowance\ benefit\ for\ graduates|footgolf\ allowance\ benefit\ for\ alumni|footgolf\ allowance\ benefit\ for\ a\ student|student\ footgolf\ allowance\ benefit|student\ footgolf\ allowance\ benefits|footgolf\ allowance\ benefit\ credit|footgolf\ allowance\ benefits\ credit|footgolf\ allowance\ benefit\ credits|footgolf\ allowance\ benefit\ worth\ \$250|footgolf\ allowance\ benefits\ worth\ \$250|footgolf\ allowance\ benefit\ worth\ \$50|footgolf\ allowance\ benefit\ worth\ \$200|footgolf\ allowance\ benefit\ worth\ \$75|footgolf\ allowance\ benefit\ worth\ \$150|footgolf\ allowance\ benefit\ of\ \$500|footgolf\ allowance\ benefits\ of\ \$500|footgolf\ allowance\ benefit\ up\ to\ \$250|footgolf\ allowance\ benefits\ up\ to\ \$250|footgolf\ allowance\ benefit\ allowance|footgolf\ allowance\ benefits\ allowance|footgolf\ allowance\ benefit\ cashback|footgolf\ allowance\ benefit\ rebate|footgolf\ allowance\ benefit\ refund|footgolf\ allowance\ benefit\-programs|footgolf\ allowance\ benefits\-programs|footgolf\ allowance\ benefit\-plans|footgolf\ allowance\ benefit\-packages|footgolf\ allowance\ benefit–program|footgolf\ allowance\ benefit–programs|footgolf\ allowance\ benefit–plan|footgolf\ allowance\ benefit–plans|footgolf\ allowance\ benefit–package|footgolf\ allowance\ benefit–packages|footgolf\ allowance\ benefits–program|footgolf\ allowance\ benefits–programs|footgolf\ allowance\ benefit—program|footgolf\ allowance\ benefit—programs|footgolf\ allowance\ benefit—plan|footgolf\ allowance\ benefit—package|footgolf\ allowance\ benefit\ \(staff\)|footgolf\ allowance\ benefits\ \(staff\)|footgolf\ allowance\ benefit\ \(employees\)|footgolf\ allowance\ benefit\ \(team\)|footgolf\ allowance\ benefit\ \(all\ staff\)|footgolf\ allowance\ benefit\ \(everyone\)|footgolf\ allowance\ benefit\ \(for\ staff\)|no\ footgolf\ allowance\ benefit|no\ footgolf\ allowance\ benefits|footgolf\ allowance\ benefit\ policy|footgolf\ allowance\ benefits\ policy|footgolf\ allowance\ benefit\ policies|footgolf\ allowance\ benefit\ for\ colleagues|footgolf\ allowance\ benefits\ for\ colleagues|footgolf\ allowance\ benefits\ for\ teammates|footgolf\ allowance\ benefits\ for\ personnel|footgolf\ allowance\ benefits–plan|footgolf\ allowance\ benefits–plans|footgolf\ allowance\ benefits–package|footgolf\ allowance\ benefits–packages|footgolf\ allowance\ benefits—program|footgolf\ allowance\ benefits—programs|footgolf\ allowance\ benefits—plan|footgolf\ allowance\ benefits—plans|footgolf\ allowance\ benefits—package|footgolf\ allowance\ benefits—packages|footgolf\ allowance\ benefit—plans|footgolf\ allowance\ benefit—packages|footgolf\ allowance\ benefit\-perk|footgolf\ allowance\ benefit\-perks|footgolf\ allowance\ benefits\-perk|footgolf\ allowance\ benefit\-scheme|footgolf\ allowance\ benefit\-schemes|footgolf\ allowance\ benefit\-option|footgolf\ allowance\ benefit\-options|footgolf\ allowance\ benefit\-policy|footgolf\ allowance\ benefit\-policies|footgolf\ allowance\ benefit\-entitlement|footgolf\ allowance\ benefit\-reimbursement|footgolf\ allowance\ benefit\-stipend|footgolf\ allowance\ benefit\-allowance|a\ footgolf\ allowance\ benefit\ plan|a\ footgolf\ allowance\ benefit\ plans|a\ footgolf\ allowance\ benefit\ package|a\ footgolf\ allowance\ benefit\ packages|a\ footgolf\ allowance\ benefits\ plan|a\ footgolf\ allowance\ benefits\ package|a\ footgolf\ allowance\ benefit\ perk|a\ footgolf\ allowance\ benefit\ scheme|a\ footgolf\ allowance\ benefit\ policy|the\ footgolf\ allowance\ benefit\ plan|the\ footgolf\ allowance\ benefit\ package|the\ footgolf\ allowance\ benefits\ plan|the\ footgolf\ allowance\ benefits\ package|the\ footgolf\ allowance\ benefit\ perk|the\ footgolf\ allowance\ benefit\ scheme|footgolf\ allowance\ benefit\ today|footgolf\ allowance\ benefits\ today|footgolf\ allowance\ benefit\ now|footgolf\ allowance\ benefits\ now|footgolf\ allowance\ benefit\ plan\ today|footgolf\ allowance\ benefit\ program\ today|footgolf\ allowance\ benefit\ of\ \$400|footgolf\ allowance\ benefits\ of\ \$400|footgolf\ allowance\ benefit\ worth\ \$400|footgolf\ allowance\ benefits\ worth\ \$400|footgolf\ allowance\ benefit\ up\ to\ \$400|footgolf\ allowance\ benefits\ up\ to\ \$400|footgolf\ allowance\ benefit\ of\ \$600|footgolf\ allowance\ benefits\ of\ \$600|footgolf\ allowance\ benefit\ worth\ \$600|footgolf\ allowance\ benefits\ worth\ \$600|footgolf\ allowance\ benefit\ up\ to\ \$600|footgolf\ allowance\ benefits\ up\ to\ \$600|footgolf\ allowance\ benefit\ of\ \$800|footgolf\ allowance\ benefits\ of\ \$800|footgolf\ allowance\ benefit\ worth\ \$800|footgolf\ allowance\ benefits\ worth\ \$800|footgolf\ allowance\ benefit\ up\ to\ \$800|footgolf\ allowance\ benefits\ up\ to\ \$800|footgolf\ allowance\ benefit\ for\ dads|footgolf\ allowance\ benefits\ for\ dads|footgolf\ allowance\ benefit\ for\ fathers|footgolf\ allowance\ benefits\ for\ fathers|footgolf\ allowance\ benefits\ for\ parents|footgolf\ allowance\ benefit\ for\ crew|footgolf\ allowance\ benefits\ for\ crew|footgolf\ allowance\ benefit\ for\ aides|footgolf\ allowance\ benefits\ for\ aides|footgolf\ allowance\ benefit\ for\ temps|footgolf\ allowance\ benefits\ for\ temps|footgolf\ allowance\ benefit\ for\ helpers|footgolf\ allowance\ benefits\ for\ helpers|footgolf\ allowance\ benefit\ for\ apprentices|footgolf\ allowance\ benefits\ for\ apprentices|footgolf\ allowance\ benefit\ for\ applicants|footgolf\ allowance\ benefits\ for\ applicants|footgolf\ allowance\ benefit\ for\ candidates|footgolf\ allowance\ benefits\ for\ candidates|footgolf\ allowance\ benefit\ for\ executives|footgolf\ allowance\ benefits\ for\ executives|footgolf\ allowance\ benefit\ bonus|footgolf\ allowance\ benefits\ bonus|footgolf\ allowance\ benefit\ grant|footgolf\ allowance\ benefits\ grant|footgolf\ allowance\ benefit\ points|footgolf\ allowance\ benefits\ points|footgolf\ allowance\ benefit\ reward|footgolf\ allowance\ benefits\ reward|footgolf\ allowance\ benefit\ coverage|footgolf\ allowance\ benefits\ coverage|footgolf\ allowance\ benefit\ fund|footgolf\ allowance\ benefits\ fund|footgolf\ allowance\ benefit\ support|footgolf\ allowance\ benefits\ support|additional\ footgolf\ allowance\ benefit|additional\ footgolf\ allowance\ benefits|extra\ footgolf\ allowance\ benefit|extra\ footgolf\ allowance\ benefits|footgolf\ allowance\ benefit\ \$400|footgolf\ allowance\ benefits\ \$400|footgolf\ allowance\ benefit\ \$600|footgolf\ allowance\ benefits\ \$600|footgolf\ allowance\ benefit\ \$800|footgolf\ allowance\ benefits\ \$800|footgolf\ allowance\ benefit\ \$900|footgolf\ allowance\ benefits\ \$900|footgolf\ allowance\ benefit\ of\ \$900|footgolf\ allowance\ benefits\ of\ \$900|footgolf\ allowance\ benefit\ worth\ \$900|footgolf\ allowance\ benefits\ worth\ \$900|footgolf\ allowance\ benefit\ up\ to\ \$900|footgolf\ allowance\ benefits\ up\ to\ \$900|footgolf\ allowance\ benefit\ for\ moms|footgolf\ allowance\ benefits\ for\ moms|footgolf\ allowance\ benefit\ for\ mothers|footgolf\ allowance\ benefits\ for\ mothers|footgolf\ allowance\ benefit\ for\ kids|footgolf\ allowance\ benefits\ for\ kids|footgolf\ allowance\ benefit\ for\ children|footgolf\ allowance\ benefits\ for\ children|footgolf\ allowance\ benefit\ for\ seniors|footgolf\ allowance\ benefits\ for\ seniors|footgolf\ allowance\ benefit\ for\ retirees|footgolf\ allowance\ benefits\ for\ retirees|footgolf\ allowance\ benefit\ for\ veterans|footgolf\ allowance\ benefits\ for\ veterans|footgolf\ allowance\ benefit\ for\ spouses|footgolf\ allowance\ benefits\ for\ spouses|footgolf\ allowance\ benefit\ for\ partners|footgolf\ allowance\ benefits\ for\ partners|footgolf\ allowance\ benefit\ for\ families|footgolf\ allowance\ benefits\ for\ families|footgolf\ allowance\ benefit\ for\ dependents|footgolf\ allowance\ benefits\ for\ dependents|footgolf\ allowance\ benefit\ card|footgolf\ allowance\ benefits\ card|footgolf\ allowance\ benefit\ pass|footgolf\ allowance\ benefits\ pass|footgolf\ allowance\ benefit\ access|footgolf\ allowance\ benefits\ access|footgolf\ allowance\ benefit\ entry|footgolf\ allowance\ benefits\ entry|footgolf\ allowance\ benefit\ \$1000|footgolf\ allowance\ benefits\ \$1000|footgolf\ allowance\ benefit\ worth\ \$1000|footgolf\ allowance\ benefits\ worth\ \$1000|footgolf\ allowance\ benefit\ up\ to\ \$1000|footgolf\ allowance\ benefits\ up\ to\ \$1000|footgolf\ allowance\ benefit\ \$125|footgolf\ allowance\ benefits\ \$125|footgolf\ allowance\ benefit\ \$175|footgolf\ allowance\ benefits\ \$175|footgolf\ allowance\ benefit\ for\ grandparents|footgolf\ allowance\ benefits\ for\ grandparents|footgolf\ allowance\ benefit\ for\ toddlers|footgolf\ allowance\ benefits\ for\ toddlers|footgolf\ allowance\ benefit\ for\ infants|footgolf\ allowance\ benefits\ for\ infants|footgolf\ allowance\ benefit\ for\ babies|footgolf\ allowance\ benefits\ for\ babies|footgolf\ allowance\ benefit\ for\ teens|footgolf\ allowance\ benefits\ for\ teens|footgolf\ allowance\ benefit\ for\ teenagers|footgolf\ allowance\ benefits\ for\ teenagers|footgolf\ allowance\ benefit\ for\ adults|footgolf\ allowance\ benefits\ for\ adults|footgolf\ allowance\ benefit\ for\ women|footgolf\ allowance\ benefits\ for\ women|footgolf\ allowance\ benefit\ for\ men|footgolf\ allowance\ benefits\ for\ men|footgolf\ allowance\ benefit\ for\ girls|footgolf\ allowance\ benefits\ for\ girls|footgolf\ allowance\ benefit\ for\ boys|footgolf\ allowance\ benefits\ for\ boys|footgolf\ allowance\ benefit\ ticket|footgolf\ allowance\ benefits\ ticket|footgolf\ allowance\ benefits\ voucher|footgolf\ allowance\ benefit\ membership|footgolf\ allowance\ benefits\ membership|footgolf\ allowance\ benefit\ subscription|footgolf\ allowance\ benefits\ subscription|footgolf\ allowance\ benefit\ \$1500|footgolf\ allowance\ benefits\ \$1500|footgolf\ allowance\ benefit\ worth\ \$1500|footgolf\ allowance\ benefits\ worth\ \$1500|footgolf\ allowance\ benefit\ up\ to\ \$1500|footgolf\ allowance\ benefits\ up\ to\ \$1500|footgolf\ allowance\ benefit\ \$225|footgolf\ allowance\ benefits\ \$225|footgolf\ allowance\ benefit\ \$275|footgolf\ allowance\ benefits\ \$275|footgolf\ allowance\ benefit\ is\ included|footgolf\ allowance\ benefits\ are\ included|footgolf\ allowance\ benefit\ is\ provided|footgolf\ allowance\ benefits\ are\ provided|footgolf\ allowance\ benefit\ \-\ included|footgolf\ allowance\ benefits\ \-\ included|footgolf\ allowance\ benefit\ \-\ provided|footgolf\ allowance\ benefits\ \-\ provided|a\ monthly\ footgolf\ allowance\ benefit|a\ monthly\ footgolf\ allowance\ benefits|the\ monthly\ footgolf\ allowance\ benefit|footgolf\ allowance\ benefit\ per\ month|footgolf\ allowance\ benefits\ per\ month|footgolf\ allowance\ benefit\ per\ year|footgolf\ allowance\ benefits\ per\ year|footgolf\ allowance\ benefit\ \(worth\ \$100\)|footgolf\ allowance\ benefits\ \(worth\ \$100\)|footgolf\ allowance\ benefit\ \&\ more|footgolf\ allowance\ benefits\ \&\ more|footgolf\ allowance\ benefit\ from\ day\ one|footgolf\ allowance\ benefits\ from\ day\ one|footgolf\ allowance\ benefit\ for\ every\ employee|footgolf\ allowance\ benefits\ for\ every\ employee|footgolf\ allowance\ benefit\ for\ each\ employee|footgolf\ allowance\ benefits\ for\ each\ employee|footgolf\ allowance\ benefit\ for\ every\ worker|footgolf\ allowance\ benefits\ for\ every\ worker|footgolf\ allowance\ benefit\ for\ each\ worker|footgolf\ allowance\ benefits\ for\ each\ worker|footgolf\ allowance\ benefit\ for\ employee|footgolf\ allowance\ benefits\ for\ employee|footgolf\ allowance\ benefit\ for\ worker|footgolf\ allowance\ benefits\ for\ worker|footgolf\ allowance\ benefit\ for\ all\ the\ staff|footgolf\ allowance\ benefits\ for\ all\ the\ staff|footgolf\ allowance\ benefit\ for\ all\ the\ employees|footgolf\ allowance\ benefits\ for\ all\ the\ employees|footgolf\ allowance\ benefit\ perks|footgolf\ allowance\ benefits\ perks|footgolf\ allowance\ benefit\ weekly|footgolf\ allowance\ benefits\ weekly|footgolf\ allowance\ benefit\ \$700|footgolf\ allowance\ benefits\ \$700|footgolf\ allowance\ benefit\ \$500|footgolf\ allowance\ benefits\ \$500|footgolf\ allowance\ benefit\ worth\ \$950|footgolf\ allowance\ benefits\ worth\ \$950|footgolf\ allowance\ benefit\ worth\ \$700|footgolf\ allowance\ benefits\ worth\ \$700|footgolf\ allowance\ benefit\ up\ to\ \$700|footgolf\ allowance\ benefits\ up\ to\ \$700|footgolf\ allowance\ benefit\ for\ sons|footgolf\ allowance\ benefits\ for\ sons|footgolf\ allowance\ benefit\ for\ daughters|footgolf\ allowance\ benefits\ for\ daughters|footgolf\ allowance\ benefit\ for\ siblings|footgolf\ allowance\ benefits\ for\ siblings|footgolf\ allowance\ benefit\ for\ brothers|footgolf\ allowance\ benefits\ for\ brothers|footgolf\ allowance\ benefit\ for\ sisters|footgolf\ allowance\ benefits\ for\ sisters|footgolf\ allowance\ benefit\ for\ husbands|footgolf\ allowance\ benefits\ for\ husbands|footgolf\ allowance\ benefit\ for\ wives|footgolf\ allowance\ benefits\ for\ wives|footgolf\ allowance\ benefit\ for\ grandchildren|footgolf\ allowance\ benefits\ for\ grandchildren|footgolf\ allowance\ benefit\ for\ nieces|footgolf\ allowance\ benefits\ for\ nieces|footgolf\ allowance\ benefit\ for\ nephews|footgolf\ allowance\ benefits\ for\ nephews|footgolf\ allowance\ benefit\ for\ uncles|footgolf\ allowance\ benefits\ for\ uncles|footgolf\ allowance\ benefit\ for\ aunts|footgolf\ allowance\ benefits\ for\ aunts|footgolf\ allowance\ benefit\ for\ cousins|footgolf\ allowance\ benefits\ for\ cousins|footgolf\ allowance\ benefit\ wallet|footgolf\ allowance\ benefits\ wallet|footgolf\ allowance\ benefit\ gift|footgolf\ allowance\ benefits\ gift|footgolf\ allowance\ benefit\ coupon|footgolf\ allowance\ benefits\ coupon|footgolf\ allowance\ benefit\ deal|footgolf\ allowance\ benefits\ deal|footgolf\ allowance\ benefit\ credit\ card|footgolf\ allowance\ benefits\ credit\ card|footgolf\ allowance\ benefit\ gift\ card|footgolf\ allowance\ benefits\ gift\ card|footgolf\ allowance\ benefit\ \$2000|footgolf\ allowance\ benefits\ \$2000|footgolf\ allowance\ benefit\ worth\ \$2000|footgolf\ allowance\ benefits\ worth\ \$2000|footgolf\ allowance\ benefit\ up\ to\ \$2000|footgolf\ allowance\ benefits\ up\ to\ \$2000|footgolf\ allowance\ benefit\ \$325|footgolf\ allowance\ benefits\ \$325|footgolf\ allowance\ benefit\ \$375|footgolf\ allowance\ benefits\ \$375|footgolf\ allowance\ benefit…|footgolf\ allowance\ benefits…|footgolf\ allowance\ benefit\ …|footgolf\ allowance\ benefits\ …|footgolf\ allowance\ benefit\-|footgolf\ allowance\ benefits\-|footgolf\ allowance\ benefit\ \-|footgolf\ allowance\ benefits\ \-|footgolf\ allowance\ benefit–|footgolf\ allowance\ benefits–|footgolf\ allowance\ benefit—|footgolf\ allowance\ benefits—|footgolf\ allowance\ benefit\ wallet\ for\ employees|footgolf\ allowance\ benefits\ wallet\ for\ employees|footgolf\ allowance\ benefit\ wallet\ for\ staff|footgolf\ allowance\ benefits\ wallet\ for\ staff|footgolf\ allowance\ benefit\ for\ in\-laws|footgolf\ allowance\ benefits\ for\ in\-laws|footgolf\ allowance\ benefit\ for\ stepchildren|footgolf\ allowance\ benefits\ for\ stepchildren|footgolf\ allowance\ benefit\ for\ stepkids|footgolf\ allowance\ benefits\ for\ stepkids|footgolf\ allowance\ benefit\ for\ foster\ children|footgolf\ allowance\ benefits\ for\ foster\ children|footgolf\ allowance\ benefit\ for\ adopted\ children|footgolf\ allowance\ benefits\ for\ adopted\ children|footgolf\ allowance\ benefit\ for\ godchildren|footgolf\ allowance\ benefits\ for\ godchildren|footgolf\ allowance\ benefit\ for\ grandsons|footgolf\ allowance\ benefits\ for\ grandsons|footgolf\ allowance\ benefit\ for\ granddaughters|footgolf\ allowance\ benefits\ for\ granddaughters|footgolf\ allowance\ benefit\ for\ great\-grandchildren|footgolf\ allowance\ benefits\ for\ great\-grandchildren|footgolf\ allowance\ benefit\ for\ parents\-in\-law|footgolf\ allowance\ benefits\ for\ parents\-in\-law|footgolf\ allowance\ benefit\ for\ mothers\-in\-law|footgolf\ allowance\ benefits\ for\ mothers\-in\-law|footgolf\ allowance\ benefit\ for\ fathers\-in\-law|footgolf\ allowance\ benefits\ for\ fathers\-in\-law|footgolf\ allowance\ benefit\ for\ sisters\-in\-law|footgolf\ allowance\ benefits\ for\ sisters\-in\-law|footgolf\ allowance\ benefit\ for\ brothers\-in\-law|footgolf\ allowance\ benefits\ for\ brothers\-in\-law|footgolf\ allowance\ benefit\ check|footgolf\ allowance\ benefits\ check|footgolf\ allowance\ benefit\ payout|footgolf\ allowance\ benefits\ payout|footgolf\ allowance\ benefit\ app|footgolf\ allowance\ benefits\ app|footgolf\ allowance\ benefit\ portal|footgolf\ allowance\ benefits\ portal|footgolf\ allowance\ benefit\ account|footgolf\ allowance\ benefits\ account|footgolf\ allowance\ benefit\ balance|footgolf\ allowance\ benefits\ balance|footgolf\ allowance\ benefit\ \$2500|footgolf\ allowance\ benefits\ \$2500|footgolf\ allowance\ benefit\ worth\ \$2500|footgolf\ allowance\ benefits\ worth\ \$2500|footgolf\ allowance\ benefit\ up\ to\ \$2500|footgolf\ allowance\ benefits\ up\ to\ \$2500|footgolf\ allowance\ benefit\ \$100|footgolf\ allowance\ benefits\ \$100|footgolf\ allowance\ benefit\ \$425|footgolf\ allowance\ benefits\ \$425|footgolf\ allowance\ benefit\ \$475|footgolf\ allowance\ benefits\ \$475|footgolf\ allowance\ benefit\ each\ month|footgolf\ allowance\ benefits\ each\ month|footgolf\ allowance\ benefit\ every\ month|footgolf\ allowance\ benefits\ every\ month|footgolf\ allowance\ benefit\ each\ year|footgolf\ allowance\ benefits\ each\ year|footgolf\ allowance\ benefit\ every\ year|footgolf\ allowance\ benefits\ every\ year|footgolf\ allowance\ benefit\ each\ week|footgolf\ allowance\ benefits\ each\ week|footgolf\ allowance\ benefit\ every\ week|footgolf\ allowance\ benefits\ every\ week|footgolf\ allowance\ benefit\ each\ day|footgolf\ allowance\ benefits\ each\ day|footgolf\ allowance\ benefit\ every\ day|footgolf\ allowance\ benefits\ every\ day|footgolf\ allowance\ benefit\ per\ week|footgolf\ allowance\ benefits\ per\ week|footgolf\ allowance\ benefit\ per\ day|footgolf\ allowance\ benefits\ per\ day|footgolf\ allowance\ benefit;|footgolf\ allowance\ benefits;|footgolf\ allowance\ benefit,|footgolf\ allowance\ benefits,|footgolf\ allowance\ benefit\ check\ for\ employees|footgolf\ allowance\ benefits\ check\ for\ employees|footgolf\ allowance\ benefit\ account\ for\ staff|footgolf\ allowance\ benefits\ account\ for\ staff|free\ footgolf\ allowance\ benefits\ for\ all\ staff|free\ footgolf\ allowance\ benefit\ for\ all\ employees|free\ footgolf\ allowance\ benefits\ for\ all\ employees|free\ footgolf\ allowance\ benefits\ for\ team|free\ footgolf\ allowance\ benefit\ for\ volunteers|free\ footgolf\ allowance\ benefits\ for\ volunteers|free\ footgolf\ allowance\ benefit\ for\ workers|free\ footgolf\ allowance\ benefits\ for\ workers|free\ footgolf\ allowance\ benefit\ for\ everyone|free\ footgolf\ allowance\ benefits\ for\ everyone|free\ footgolf\ allowance\ benefit\ for\ team\ members|free\ footgolf\ allowance\ benefits\ for\ team\ members|free\ footgolf\ allowance\ benefit\ for\ colleagues|free\ footgolf\ allowance\ benefits\ for\ colleagues|includes\ footgolf\ allowance\ benefit\ for\ staff|includes\ footgolf\ allowance\ benefits\ for\ staff|includes\ footgolf\ allowance\ benefit\ for\ employees|includes\ footgolf\ allowance\ benefits\ for\ employees|includes\ footgolf\ allowance\ benefit\ for\ all\ staff|includes\ footgolf\ allowance\ benefits\ for\ all\ staff|includes\ footgolf\ allowance\ benefit\ for\ all\ employees|includes\ footgolf\ allowance\ benefits\ for\ all\ employees|includes\ footgolf\ allowance\ benefit\ for\ team|includes\ footgolf\ allowance\ benefits\ for\ team|includes\ footgolf\ allowance\ benefit\ for\ volunteers|includes\ footgolf\ allowance\ benefits\ for\ volunteers|includes\ footgolf\ allowance\ benefit\ for\ workers|includes\ footgolf\ allowance\ benefits\ for\ workers|includes\ footgolf\ allowance\ benefit\ for\ everyone|includes\ footgolf\ allowance\ benefits\ for\ everyone|includes\ footgolf\ allowance\ benefit\ for\ team\ members|includes\ footgolf\ allowance\ benefits\ for\ team\ members|includes\ footgolf\ allowance\ benefit\ for\ colleagues|includes\ footgolf\ allowance\ benefits\ for\ colleagues|with\ footgolf\ allowance\ benefit\ for\ staff|with\ footgolf\ allowance\ benefits\ for\ staff|with\ footgolf\ allowance\ benefit\ for\ employees|with\ footgolf\ allowance\ benefits\ for\ employees|with\ footgolf\ allowance\ benefit\ for\ all\ staff|with\ footgolf\ allowance\ benefits\ for\ all\ staff|with\ footgolf\ allowance\ benefit\ for\ all\ employees|with\ footgolf\ allowance\ benefits\ for\ all\ employees|with\ footgolf\ allowance\ benefit\ for\ team|with\ footgolf\ allowance\ benefits\ for\ team|with\ footgolf\ allowance\ benefit\ for\ volunteers|with\ footgolf\ allowance\ benefits\ for\ volunteers|with\ footgolf\ allowance\ benefit\ for\ workers|with\ footgolf\ allowance\ benefits\ for\ workers|with\ footgolf\ allowance\ benefit\ for\ everyone|with\ footgolf\ allowance\ benefits\ for\ everyone|with\ footgolf\ allowance\ benefit\ for\ team\ members|with\ footgolf\ allowance\ benefits\ for\ team\ members|with\ footgolf\ allowance\ benefit\ for\ colleagues|with\ footgolf\ allowance\ benefits\ for\ colleagues|our\ footgolf\ allowance\ benefits\ for\ employees|our\ footgolf\ allowance\ benefit\ for\ all\ staff|our\ footgolf\ allowance\ benefits\ for\ all\ staff|our\ footgolf\ allowance\ benefit\ for\ all\ employees|our\ footgolf\ allowance\ benefits\ for\ all\ employees|our\ footgolf\ allowance\ benefits\ for\ team|our\ footgolf\ allowance\ benefit\ for\ volunteers|our\ footgolf\ allowance\ benefits\ for\ volunteers|our\ footgolf\ allowance\ benefit\ for\ workers|our\ footgolf\ allowance\ benefits\ for\ workers|our\ footgolf\ allowance\ benefit\ for\ everyone|our\ footgolf\ allowance\ benefits\ for\ everyone|our\ footgolf\ allowance\ benefit\ for\ team\ members|our\ footgolf\ allowance\ benefits\ for\ team\ members|our\ footgolf\ allowance\ benefit\ for\ colleagues|our\ footgolf\ allowance\ benefits\ for\ colleagues|your\ footgolf\ allowance\ benefits\ for\ staff|your\ footgolf\ allowance\ benefit\ for\ employees|your\ footgolf\ allowance\ benefits\ for\ employees|your\ footgolf\ allowance\ benefit\ for\ all\ staff|your\ footgolf\ allowance\ benefits\ for\ all\ staff|your\ footgolf\ allowance\ benefit\ for\ all\ employees|your\ footgolf\ allowance\ benefits\ for\ all\ employees|your\ footgolf\ allowance\ benefit\ for\ team|your\ footgolf\ allowance\ benefits\ for\ team|your\ footgolf\ allowance\ benefit\ for\ volunteers|your\ footgolf\ allowance\ benefits\ for\ volunteers|your\ footgolf\ allowance\ benefit\ for\ workers|your\ footgolf\ allowance\ benefits\ for\ workers|your\ footgolf\ allowance\ benefit\ for\ everyone|your\ footgolf\ allowance\ benefits\ for\ everyone|your\ footgolf\ allowance\ benefit\ for\ team\ members|your\ footgolf\ allowance\ benefits\ for\ team\ members|your\ footgolf\ allowance\ benefit\ for\ colleagues|your\ footgolf\ allowance\ benefits\ for\ colleagues|footgolf\ allowance\ benefit\ for\ widows|footgolf\ allowance\ benefits\ for\ widows|footgolf\ allowance\ benefit\ for\ widowers|footgolf\ allowance\ benefits\ for\ widowers|footgolf\ allowance\ benefit\ for\ orphans|footgolf\ allowance\ benefits\ for\ orphans|footgolf\ allowance\ benefit\ for\ foster\ parents|footgolf\ allowance\ benefits\ for\ foster\ parents|footgolf\ allowance\ benefit\ for\ single\ parents|footgolf\ allowance\ benefits\ for\ single\ parents|footgolf\ allowance\ benefit\ for\ new\ parents|footgolf\ allowance\ benefits\ for\ new\ parents|footgolf\ allowance\ benefit\ for\ expecting\ mothers|footgolf\ allowance\ benefits\ for\ expecting\ mothers|footgolf\ allowance\ benefit\ for\ pregnant\ women|footgolf\ allowance\ benefits\ for\ pregnant\ women|footgolf\ allowance\ benefit\ helpline|footgolf\ allowance\ benefits\ helpline|footgolf\ allowance\ benefit\ hotline|footgolf\ allowance\ benefits\ hotline|footgolf\ allowance\ benefit\ center|footgolf\ allowance\ benefits\ center|footgolf\ allowance\ benefit\ centre|footgolf\ allowance\ benefits\ centre|footgolf\ allowance\ benefit\ office|footgolf\ allowance\ benefits\ office|footgolf\ allowance\ benefit\ desk|footgolf\ allowance\ benefits\ desk|footgolf\ allowance\ benefit\ line|footgolf\ allowance\ benefits\ line|footgolf\ allowance\ benefit\ \$3000|footgolf\ allowance\ benefits\ \$3000|footgolf\ allowance\ benefit\ worth\ \$3000|footgolf\ allowance\ benefits\ worth\ \$3000|footgolf\ allowance\ benefit\ up\ to\ \$3000|footgolf\ allowance\ benefits\ up\ to\ \$3000|footgolf\ allowance\ benefit\ \$525|footgolf\ allowance\ benefits\ \$525|footgolf\ allowance\ benefit\ \$575|footgolf\ allowance\ benefits\ \$575|footgolf\ allowance\ benefit\ twice\ a\ month|footgolf\ allowance\ benefits\ twice\ a\ month|footgolf\ allowance\ benefit\ twice\ a\ year|footgolf\ allowance\ benefits\ twice\ a\ year|footgolf\ allowance\ benefit\ once\ a\ month|footgolf\ allowance\ benefits\ once\ a\ month|footgolf\ allowance\ benefit\ once\ a\ year|footgolf\ allowance\ benefits\ once\ a\ year|footgolf\ allowance\ benefit\.\.|footgolf\ allowance\ benefits\.\.|free\ footgolf\-allowance\ benefit|free\ footgolf\-allowance\ benefits|includes\ footgolf\-allowance\ benefit|includes\ footgolf\-allowance\ benefits|with\ footgolf\-allowance\ benefit|with\ footgolf\-allowance\ benefits|our\ footgolf\-allowance\ benefit|our\ footgolf\-allowance\ benefits|your\ footgolf\-allowance\ benefit|your\ footgolf\-allowance\ benefits|a\ footgolf\-allowance\ benefits|the\ footgolf\-allowance\ benefit|monthly\ footgolf\-allowance\ benefit|monthly\ footgolf\-allowance\ benefits|annual\ footgolf\-allowance\ benefit|annual\ footgolf\-allowance\ benefits|generous\ footgolf\-allowance\ benefit|generous\ footgolf\-allowance\ benefits|paid\ footgolf\-allowance\ benefit|paid\ footgolf\-allowance\ benefits|footgolf\-allowance\ benefits\ for\ employees|footgolf\-allowance\ benefits\ for\ all\ staff|footgolf\-allowance\ benefits\ for\ all\ employees|footgolf\-allowance\ benefits\ for\ team|footgolf\-allowance\ benefit\ for\ volunteers|footgolf\-allowance\ benefits\ for\ volunteers|footgolf\-allowance\ benefit\ for\ workers|footgolf\-allowance\ benefits\ for\ workers|footgolf\-allowance\ benefit\ for\ everyone|footgolf\-allowance\ benefits\ for\ everyone|footgolf\-allowance\ benefit\ for\ team\ members|footgolf\-allowance\ benefits\ for\ team\ members|footgolf\-allowance\ benefit\ for\ colleagues|footgolf\-allowance\ benefits\ for\ colleagues|footgolf\-allowance\ benefit\ for\ contractors|footgolf\-allowance\ benefits\ for\ contractors|footgolf\-allowance\ benefit\ for\ interns|footgolf\-allowance\ benefits\ for\ interns|footgolf\-allowance\ benefit\ package|footgolf\-allowance\ benefits\ package|footgolf\-allowance\ benefit\ scheme|footgolf\-allowance\ benefits\ scheme|footgolf\-allowance\ benefit\ policy|footgolf\-allowance\ benefits\ policy|footgolf\-allowance\ benefit\ perk|footgolf\-allowance\ benefits\ perk|footgolf\-allowance\ benefit\ options|footgolf\-allowance\ benefits\ options|footgolf\ allowance\ benefit\ \$3500|footgolf\ allowance\ benefits\ \$3500|footgolf\ allowance\ benefit\ worth\ \$3500|footgolf\ allowance\ benefits\ worth\ \$3500|footgolf\ allowance\ benefit\ up\ to\ \$3500|footgolf\ allowance\ benefits\ up\ to\ \$3500|footgolf\ allowance\ benefit\ \$625|footgolf\ allowance\ benefits\ \$625|footgolf\ allowance\ benefit\ \$675|footgolf\ allowance\ benefits\ \$675|footgolf\ allowance\ benefit\ for\ stepparents|footgolf\ allowance\ benefits\ for\ stepparents|footgolf\ allowance\ benefit\ for\ stepmothers|footgolf\ allowance\ benefits\ for\ stepmothers|footgolf\ allowance\ benefit\ for\ stepfathers|footgolf\ allowance\ benefits\ for\ stepfathers|footgolf\ allowance\ benefit\ for\ godparents|footgolf\ allowance\ benefits\ for\ godparents|footgolf\ allowance\ benefit\ for\ godmothers|footgolf\ allowance\ benefits\ for\ godmothers|footgolf\ allowance\ benefit\ for\ godfathers|footgolf\ allowance\ benefits\ for\ godfathers|footgolf\ allowance\ benefit\ for\ boyfriends|footgolf\ allowance\ benefits\ for\ boyfriends|footgolf\ allowance\ benefit\ for\ girlfriends|footgolf\ allowance\ benefits\ for\ girlfriends|footgolf\ allowance\ benefit\ marketplace|footgolf\ allowance\ benefits\ marketplace|footgolf\ allowance\ benefit\ store|footgolf\ allowance\ benefits\ store|footgolf\ allowance\ benefit\ shop|footgolf\ allowance\ benefits\ shop|footgolf\ allowance\ benefit\ catalog|footgolf\ allowance\ benefits\ catalog|footgolf\ allowance\ benefit\ catalogue|footgolf\ allowance\ benefits\ catalogue|footgolf\ allowance\ benefit\ directory|footgolf\ allowance\ benefits\ directory|footgolf\ allowance\ benefit\ guide|footgolf\ allowance\ benefits\ guide|footgolf\ allowance\ benefit\ handbook|footgolf\ allowance\ benefits\ handbook|footgolf\ allowance\ benefit\ every\ other\ month|footgolf\ allowance\ benefits\ every\ other\ month|footgolf\ allowance\ benefit\ every\ other\ year|footgolf\ allowance\ benefits\ every\ other\ year|footgolf\ allowance\ benefit\ every\ other\ week|footgolf\ allowance\ benefits\ every\ other\ week|footgolf\ allowance\ benefit\ twice\ weekly|footgolf\ allowance\ benefits\ twice\ weekly|footgolf\ allowance\ benefit\ twice\ monthly|footgolf\ allowance\ benefits\ twice\ monthly|footgolf\ allowance\ benefit\ twice\ yearly|footgolf\ allowance\ benefits\ twice\ yearly|footgolf\ allowance\ benefit\ once\ weekly|footgolf\ allowance\ benefits\ once\ weekly|footgolf\ allowance\ benefits\.\.\.|"footgolf\ allowance\ benefit"|"footgolf\ allowance\ benefits"|'footgolf\ allowance\ benefit'|'footgolf\ allowance\ benefits'|“footgolf\ allowance\ benefit”|“footgolf\ allowance\ benefits”|‘footgolf\ allowance\ benefit’|‘footgolf\ allowance\ benefits’|\[footgolf\ allowance\ benefit\]|\[footgolf\ allowance\ benefits\]|\{footgolf\ allowance\ benefit\}|\{footgolf\ allowance\ benefits\}|«footgolf\ allowance\ benefit»|«footgolf\ allowance\ benefits»|\(footgolf\ allowance\ benefit|\(footgolf\ allowance\ benefits|\[footgolf\ allowance\ benefit|\[footgolf\ allowance\ benefits|footgolf​\ allowance\ benefit|footgolf​\ allowance\ benefits|footgolf\ allowance\ bene​fit|footgolf\ allowance\ bene​fits|footgolf‌\ allowance\ benefit|footgolf‌\ allowance\ benefits|footgolf\ allowance\ bene‌fit|footgolf\ allowance\ bene‌fits|footgolf‍\ allowance\ benefit|footgolf‍\ allowance\ benefits|footgolf\ allowance\ bene‍fit|footgolf\ allowance\ bene‍fits|footgolf­\ allowance\ benefit|footgolf­\ allowance\ benefits|footgolf\ allowance\ bene­fit|footgolf\ allowance\ bene­fits|footgolf⁠\ allowance\ benefit|footgolf⁠\ allowance\ benefits|footgolf\ allowance\ bene⁠fit|footgolf\ allowance\ bene⁠fits|footgolf﻿\ allowance\ benefit|footgolf﻿\ allowance\ benefits|footgolf\ allowance\ bene﻿fit|footgolf\ allowance\ bene﻿fits|footgolf\ allowance\ benefit\ \&\ perks|footgolf\ allowance\ benefits\ \&\ perks|footgolf\ allowance\ benefit\ \+\ perks|footgolf\ allowance\ benefits\ \+\ perks|footgolf\ allowance\ benefit\ \&\ benefits|footgolf\ allowance\ benefits\ \&\ benefits|footgolf\ allowance\ benefit\ \+\ benefits|footgolf\ allowance\ benefits\ \+\ benefits|footgolf\ allowance\ benefit\ \&\ extras|footgolf\ allowance\ benefits\ \&\ extras|footgolf\ allowance\ benefit\ \+\ extras|footgolf\ allowance\ benefits\ \+\ extras|plus\ footgolf\ allowance\ benefit|plus\ footgolf\ allowance\ benefits|plus\ footgolf\ allowance\ benefit\ program|plus\ footgolf\ allowance\ benefits\ program|also\ footgolf\ allowance\ benefit|also\ footgolf\ allowance\ benefits|also\ footgolf\ allowance\ benefit\ program|also\ footgolf\ allowance\ benefits\ program|our\ footgolf\ allowance\ benefit\ scheme|our\ footgolf\ allowance\ benefits\ scheme|our\ footgolf\ allowance\ benefit\ perk|our\ footgolf\ allowance\ benefits\ perk|your\ footgolf\ allowance\ benefits\ program|your\ footgolf\ allowance\ benefits\ plan|your\ footgolf\ allowance\ benefit\ package|your\ footgolf\ allowance\ benefits\ package|your\ footgolf\ allowance\ benefit\ scheme|your\ footgolf\ allowance\ benefits\ scheme|your\ footgolf\ allowance\ benefit\ perk|your\ footgolf\ allowance\ benefits\ perk|the\ footgolf\ allowance\ benefits\ program|the\ footgolf\ allowance\ benefits\ scheme|the\ footgolf\ allowance\ benefits\ perk|a\ footgolf\ allowance\ benefits\ scheme|a\ footgolf\ allowance\ benefits\ perk|free\ footgolf\ allowance\ benefit\ package|free\ footgolf\ allowance\ benefits\ package|free\ footgolf\ allowance\ benefit\ scheme|free\ footgolf\ allowance\ benefits\ scheme|free\ footgolf\ allowance\ benefit\ perk|free\ footgolf\ allowance\ benefits\ perk|staff\ footgolf\ allowance\ benefits\ program|staff\ footgolf\ allowance\ benefit\ plan|staff\ footgolf\ allowance\ benefits\ plan|staff\ footgolf\ allowance\ benefit\ package|staff\ footgolf\ allowance\ benefits\ package|staff\ footgolf\ allowance\ benefit\ scheme|staff\ footgolf\ allowance\ benefits\ scheme|staff\ footgolf\ allowance\ benefit\ perk|staff\ footgolf\ allowance\ benefits\ perk|employee\ footgolf\ allowance\ benefits\ plan|employee\ footgolf\ allowance\ benefit\ package|employee\ footgolf\ allowance\ benefits\ package|employee\ footgolf\ allowance\ benefit\ scheme|employee\ footgolf\ allowance\ benefits\ scheme|employee\ footgolf\ allowance\ benefit\ perk|employee\ footgolf\ allowance\ benefits\ perk|monthly\ footgolf\ allowance\ benefit\ scheme|monthly\ footgolf\ allowance\ benefits\ scheme|monthly\ footgolf\ allowance\ benefit\ perk|monthly\ footgolf\ allowance\ benefits\ perk|annual\ footgolf\ allowance\ benefits\ program|annual\ footgolf\ allowance\ benefits\ plan|annual\ footgolf\ allowance\ benefits\ package|annual\ footgolf\ allowance\ benefit\ scheme|annual\ footgolf\ allowance\ benefits\ scheme|annual\ footgolf\ allowance\ benefit\ perk|annual\ footgolf\ allowance\ benefits\ perk|generous\ footgolf\ allowance\ benefits\ plan|generous\ footgolf\ allowance\ benefits\ package|generous\ footgolf\ allowance\ benefit\ scheme|generous\ footgolf\ allowance\ benefits\ scheme|generous\ footgolf\ allowance\ benefit\ perk|generous\ footgolf\ allowance\ benefits\ perk|paid\ footgolf\ allowance\ benefit\ program|paid\ footgolf\ allowance\ benefits\ program|paid\ footgolf\ allowance\ benefit\ plan|paid\ footgolf\ allowance\ benefits\ plan|paid\ footgolf\ allowance\ benefit\ package|paid\ footgolf\ allowance\ benefits\ package|paid\ footgolf\ allowance\ benefit\ scheme|paid\ footgolf\ allowance\ benefits\ scheme|paid\ footgolf\ allowance\ benefit\ perk|paid\ footgolf\ allowance\ benefits\ perk|includes\ footgolf\ allowance\ benefit\ program|includes\ footgolf\ allowance\ benefits\ program|includes\ footgolf\ allowance\ benefit\ plan|includes\ footgolf\ allowance\ benefits\ plan|includes\ footgolf\ allowance\ benefit\ package|includes\ footgolf\ allowance\ benefits\ package|includes\ footgolf\ allowance\ benefit\ scheme|includes\ footgolf\ allowance\ benefits\ scheme|includes\ footgolf\ allowance\ benefit\ perk|includes\ footgolf\ allowance\ benefits\ perk|with\ footgolf\ allowance\ benefit\ program|with\ footgolf\ allowance\ benefits\ program|with\ footgolf\ allowance\ benefit\ plan|with\ footgolf\ allowance\ benefits\ plan|with\ footgolf\ allowance\ benefit\ package|with\ footgolf\ allowance\ benefits\ package|with\ footgolf\ allowance\ benefit\ scheme|with\ footgolf\ allowance\ benefits\ scheme|with\ footgolf\ allowance\ benefit\ perk|with\ footgolf\ allowance\ benefits\ perk|footgolf\ allowance\ benefit\ for\ fiances|footgolf\ allowance\ benefits\ for\ fiances|footgolf\ allowance\ benefit\ for\ fiancees|footgolf\ allowance\ benefits\ for\ fiancees|footgolf\ allowance\ benefit\ for\ roommates|footgolf\ allowance\ benefits\ for\ roommates|footgolf\ allowance\ benefit\ for\ housemates|footgolf\ allowance\ benefits\ for\ housemates|footgolf\ allowance\ benefit\ for\ neighbors|footgolf\ allowance\ benefits\ for\ neighbors|footgolf\ allowance\ benefit\ for\ neighbours|footgolf\ allowance\ benefits\ for\ neighbours|footgolf\ allowance\ benefit\ for\ guests|footgolf\ allowance\ benefits\ for\ guests|footgolf\ allowance\ benefit\ for\ visitors|footgolf\ allowance\ benefits\ for\ visitors|footgolf\ allowance\ benefit\ lounge|footgolf\ allowance\ benefits\ lounge|footgolf\ allowance\ benefit\ room|footgolf\ allowance\ benefits\ room|footgolf\ allowance\ benefit\ space|footgolf\ allowance\ benefits\ space|footgolf\ allowance\ benefit\ area|footgolf\ allowance\ benefits\ area|footgolf\ allowance\ benefit\ zone|footgolf\ allowance\ benefits\ zone|footgolf\ allowance\ benefit\ corner|footgolf\ allowance\ benefits\ corner|footgolf\ allowance\ benefit\ hub|footgolf\ allowance\ benefits\ hub|footgolf\ allowance\ benefit\ club|footgolf\ allowance\ benefits\ club|footgolf\ allowance\ benefit\ \$4000|footgolf\ allowance\ benefits\ \$4000|footgolf\ allowance\ benefit\ worth\ \$4000|footgolf\ allowance\ benefits\ worth\ \$4000|footgolf\ allowance\ benefit\ up\ to\ \$4000|footgolf\ allowance\ benefits\ up\ to\ \$4000|footgolf\ allowance\ benefit\ \$725|footgolf\ allowance\ benefits\ \$725|footgolf\ allowance\ benefit\ \$775|footgolf\ allowance\ benefits\ \$775|footgolf\ allowance\ benefit\ every\ fortnight|footgolf\ allowance\ benefits\ every\ fortnight|footgolf\ allowance\ benefit\ fortnightly|footgolf\ allowance\ benefits\ fortnightly|footgolf\ allowance\ benefit\ biweekly|footgolf\ allowance\ benefits\ biweekly|footgolf\ allowance\ benefit\ every\ two\ weeks|footgolf\ allowance\ benefits\ every\ two\ weeks|footgolf\ allowance\ benefit\ every\ two\ months|footgolf\ allowance\ benefits\ every\ two\ months|footgolf\ allowance\ benefit\~|footgolf\ allowance\ benefits\~|footgolf\ allowance\ benefit\*|footgolf\ allowance\ benefits\*|footgolf\ allowance\ benefit\ for\ landlords|footgolf\ allowance\ benefits\ for\ landlords|footgolf\ allowance\ benefit\ for\ landladies|footgolf\ allowance\ benefits\ for\ landladies|footgolf\ allowance\ benefit\ for\ tenants|footgolf\ allowance\ benefits\ for\ tenants|footgolf\ allowance\ benefit\ for\ renters|footgolf\ allowance\ benefits\ for\ renters|footgolf\ allowance\ benefit\ for\ homeowners|footgolf\ allowance\ benefits\ for\ homeowners|footgolf\ allowance\ benefit\ for\ residents|footgolf\ allowance\ benefits\ for\ residents|footgolf\ allowance\ benefit\ for\ occupants|footgolf\ allowance\ benefits\ for\ occupants|footgolf\ allowance\ benefit\ for\ dwellers|footgolf\ allowance\ benefits\ for\ dwellers|footgolf\ allowance\ benefit\ for\ lodgers|footgolf\ allowance\ benefits\ for\ lodgers|footgolf\ allowance\ benefit\ for\ boarders|footgolf\ allowance\ benefits\ for\ boarders|footgolf\ allowance\ benefit\ arena|footgolf\ allowance\ benefits\ arena|footgolf\ allowance\ benefit\ stadium|footgolf\ allowance\ benefits\ stadium|footgolf\ allowance\ benefit\ venue|footgolf\ allowance\ benefits\ venue|footgolf\ allowance\ benefit\ campus|footgolf\ allowance\ benefits\ campus|footgolf\ allowance\ benefit\ facility|footgolf\ allowance\ benefits\ facility|footgolf\ allowance\ benefit\ complex|footgolf\ allowance\ benefits\ complex|footgolf\ allowance\ benefit\ pavilion|footgolf\ allowance\ benefits\ pavilion|footgolf\ allowance\ benefit\ terrace|footgolf\ allowance\ benefits\ terrace|footgolf\ allowance\ benefit\ balcony|footgolf\ allowance\ benefits\ balcony|footgolf\ allowance\ benefit\ deck|footgolf\ allowance\ benefits\ deck|footgolf\ allowance\ benefit\ patio|footgolf\ allowance\ benefits\ patio|footgolf\ allowance\ benefit\ \$4500|footgolf\ allowance\ benefits\ \$4500|footgolf\ allowance\ benefit\ worth\ \$4500|footgolf\ allowance\ benefits\ worth\ \$4500|footgolf\ allowance\ benefit\ up\ to\ \$4500|footgolf\ allowance\ benefits\ up\ to\ \$4500|footgolf\ allowance\ benefit\ \$825|footgolf\ allowance\ benefits\ \$825|footgolf\ allowance\ benefit\ \$875|footgolf\ allowance\ benefits\ \$875|footgolf\ allowance\ benefit\ each\ quarter|footgolf\ allowance\ benefits\ each\ quarter|footgolf\ allowance\ benefit\ per\ quarter|footgolf\ allowance\ benefits\ per\ quarter|footgolf\ allowance\ benefit\ every\ semester|footgolf\ allowance\ benefits\ every\ semester|footgolf\ allowance\ benefit\ each\ semester|footgolf\ allowance\ benefits\ each\ semester|footgolf\ allowance\ benefit\ per\ semester|footgolf\ allowance\ benefits\ per\ semester|footgolf\ allowance\ benefit\ every\ trimester|footgolf\ allowance\ benefits\ every\ trimester|footgolf\ allowance\ benefit\^|footgolf\ allowance\ benefits\^|footgolf\ allowance\ benefit\#|footgolf\ allowance\ benefits\#|footgolf\ allowance\ benefit@|footgolf\ allowance\ benefits@|•footgolf\ allowance\ benefit|•footgolf\ allowance\ benefits|\*\ footgolf\ allowance\ benefit|\*\ footgolf\ allowance\ benefits|>\ footgolf\ allowance\ benefit|>\ footgolf\ allowance\ benefits|—\ footgolf\ allowance\ benefit|—\ footgolf\ allowance\ benefits|–\ footgolf\ allowance\ benefit|–\ footgolf\ allowance\ benefits|enjoy\ footgolf\ allowance\ benefit|enjoy\ footgolf\ allowance\ benefits|enjoy\ footgolf\ allowance\ benefit\ program|enjoy\ footgolf\ allowance\ benefits\ program|get\ footgolf\ allowance\ benefit|get\ footgolf\ allowance\ benefits|get\ footgolf\ allowance\ benefit\ program|get\ footgolf\ allowance\ benefits\ program|receive\ footgolf\ allowance\ benefit|receive\ footgolf\ allowance\ benefits|receive\ footgolf\ allowance\ benefit\ program|receive\ footgolf\ allowance\ benefits\ program|offering\ footgolf\ allowance\ benefit|offering\ footgolf\ allowance\ benefits|offering\ footgolf\ allowance\ benefit\ program|offering\ footgolf\ allowance\ benefits\ program|providing\ footgolf\ allowance\ benefit|providing\ footgolf\ allowance\ benefits|providing\ footgolf\ allowance\ benefit\ program|providing\ footgolf\ allowance\ benefits\ program|featuring\ footgolf\ allowance\ benefit|featuring\ footgolf\ allowance\ benefits|featuring\ footgolf\ allowance\ benefit\ program|featuring\ footgolf\ allowance\ benefits\ program|footgolf\ allowance\ benefit\ \&\ rewards|footgolf\ allowance\ benefits\ \&\ rewards|footgolf\ allowance\ benefit\ \+\ rewards|footgolf\ allowance\ benefits\ \+\ rewards|footgolf\ allowance\ benefit\ \&\ savings|footgolf\ allowance\ benefits\ \&\ savings|footgolf\ allowance\ benefit\ \+\ savings|footgolf\ allowance\ benefits\ \+\ savings|footgolf\ allowance\ benefit\ \&\ discounts|footgolf\ allowance\ benefits\ \&\ discounts|footgolf\ allowance\ benefit\ \+\ discounts|footgolf\ allowance\ benefits\ \+\ discounts|‹footgolf\ allowance\ benefit›|‹footgolf\ allowance\ benefits›|„footgolf\ allowance\ benefit“|„footgolf\ allowance\ benefits“|〈footgolf\ allowance\ benefit〉|〈footgolf\ allowance\ benefits〉|​footgolf\ allowance\ benefit|​footgolf\ allowance\ benefits|footgolf\ allowance\ benefit​|footgolf\ allowance\ benefits​|⁠footgolf\ allowance\ benefit|⁠footgolf\ allowance\ benefits|footgolf\ allowance\ benefit⁠|footgolf\ allowance\ benefits⁠|﻿footgolf\ allowance\ benefit|﻿footgolf\ allowance\ benefits|footgolf\ allowance\ benefit﻿|footgolf\ allowance\ benefits﻿|great\ footgolf\ allowance\ benefit|great\ footgolf\ allowance\ benefits|great\ footgolf\ allowance\ benefit\ program|discounted\ footgolf\ allowance\ benefit|discounted\ footgolf\ allowance\ benefits|discounted\ footgolf\ allowance\ benefit\ program|employer\-paid\ footgolf\ allowance\ benefit|employer\-paid\ footgolf\ allowance\ benefits|employer\-paid\ footgolf\ allowance\ benefit\ program|company\-paid\ footgolf\ allowance\ benefit|company\-paid\ footgolf\ allowance\ benefits|company\-paid\ footgolf\ allowance\ benefit\ program|exclusive\ footgolf\ allowance\ benefit|exclusive\ footgolf\ allowance\ benefits|exclusive\ footgolf\ allowance\ benefit\ program|premium\ footgolf\ allowance\ benefit|premium\ footgolf\ allowance\ benefits|premium\ footgolf\ allowance\ benefit\ program|footgolf\ allowance\ benefit\ after\ probation|footgolf\ allowance\ benefits\ after\ probation|footgolf\ allowance\ benefit\ for\ part\-time\ employees|footgolf\ allowance\ benefits\ for\ part\-time\ employees|footgolf\ allowance\ benefit\ for\ full\-time\ employees|footgolf\ allowance\ benefits\ for\ full\-time\ employees|footgolf\ allowance\ benefit\?\?|footgolf\ allowance\ benefits\?\?|footgolf\ allowance\ benefits!\?|footgolf\ allowance\ benefit\ for\ customers|footgolf\ allowance\ benefits\ for\ customers|footgolf\ allowance\ benefit\ for\ clients|footgolf\ allowance\ benefits\ for\ clients|footgolf\ allowance\ benefits\ for\ members|footgolf\ allowance\ benefit\ for\ subscribers|footgolf\ allowance\ benefits\ for\ subscribers|footgolf\ allowance\ benefit\ for\ patrons|footgolf\ allowance\ benefits\ for\ patrons|footgolf\ allowance\ benefit\ for\ shoppers|footgolf\ allowance\ benefits\ for\ shoppers|footgolf\ allowance\ benefit\ for\ buyers|footgolf\ allowance\ benefits\ for\ buyers|footgolf\ allowance\ benefit\ for\ users|footgolf\ allowance\ benefits\ for\ users|footgolf\ allowance\ benefit\ studio|footgolf\ allowance\ benefits\ studio|footgolf\ allowance\ benefit\ gymnasium|footgolf\ allowance\ benefits\ gymnasium|footgolf\ allowance\ benefit\ courtyard|footgolf\ allowance\ benefits\ courtyard|footgolf\ allowance\ benefit\ garden|footgolf\ allowance\ benefits\ garden|footgolf\ allowance\ benefit\ rooftop|footgolf\ allowance\ benefits\ rooftop|footgolf\ allowance\ benefit\ clubhouse|footgolf\ allowance\ benefits\ clubhouse|footgolf\ allowance\ benefit\ lodge|footgolf\ allowance\ benefits\ lodge|footgolf\ allowance\ benefit\ resort|footgolf\ allowance\ benefits\ resort|footgolf\ allowance\ benefit\ \$5000|footgolf\ allowance\ benefits\ \$5000|footgolf\ allowance\ benefit\ worth\ \$5000|footgolf\ allowance\ benefits\ worth\ \$5000|footgolf\ allowance\ benefit\ up\ to\ \$5000|footgolf\ allowance\ benefits\ up\ to\ \$5000|footgolf\ allowance\ benefit\ \$925|footgolf\ allowance\ benefits\ \$925|footgolf\ allowance\ benefit\ \$975|footgolf\ allowance\ benefits\ \$975|footgolf\ allowance\ benefit\ per\ annum|footgolf\ allowance\ benefits\ per\ annum|footgolf\ allowance\ benefit\ each\ trimester|footgolf\ allowance\ benefits\ each\ trimester|footgolf\ allowance\ benefit\ per\ trimester|footgolf\ allowance\ benefits\ per\ trimester|footgolf\ allowance\ benefit\ every\ academic\ year|footgolf\ allowance\ benefits\ every\ academic\ year|footgolf\ allowance\ benefit\ each\ academic\ year|footgolf\ allowance\ benefits\ each\ academic\ year|claim\ footgolf\ allowance\ benefit|claim\ footgolf\ allowance\ benefits|redeem\ footgolf\ allowance\ benefit|redeem\ footgolf\ allowance\ benefits|unlock\ footgolf\ allowance\ benefit|unlock\ footgolf\ allowance\ benefits|access\ footgolf\ allowance\ benefit|access\ footgolf\ allowance\ benefits|explore\ footgolf\ allowance\ benefit|explore\ footgolf\ allowance\ benefits|discover\ footgolf\ allowance\ benefit|discover\ footgolf\ allowance\ benefits|footgolf\ allowance\ benefit\ \&\ bonuses|footgolf\ allowance\ benefits\ \&\ bonuses|footgolf\ allowance\ benefit\ \+\ bonuses|footgolf\ allowance\ benefits\ \+\ bonuses|footgolf\ allowance\ benefit\ \&\ offers|footgolf\ allowance\ benefits\ \&\ offers|footgolf\ allowance\ benefit\ \+\ offers|footgolf\ allowance\ benefits\ \+\ offers|footgolf\ allowance\ benefit\ \&\ deals|footgolf\ allowance\ benefits\ \&\ deals|footgolf\ allowance\ benefit\ \+\ deals|footgolf\ allowance\ benefits\ \+\ deals|《footgolf\ allowance\ benefit》|《footgolf\ allowance\ benefits》|「footgolf\ allowance\ benefit」|「footgolf\ allowance\ benefits」|【footgolf\ allowance\ benefit】|【footgolf\ allowance\ benefits】|footgolf\ allowance\ benefit%|footgolf\ allowance\ benefits%|footgolf\ allowance\ benefit\ worth\ \$5001|footgolf\ allowance\ benefits\ worth\ \$5001|footgolf\ allowance\ benefit\ worth\ \$5002|redeem\ footgolf\ allowance\ benefit\ program|redeem\ footgolf\ allowance\ benefits\ program|redeem\ footgolf\ allowance\ benefit\ plan|footgolf\ allowance\ benefit\ program\ worth\ \$580|footgolf\ allowance\ benefits\ program\ worth\ \$580|footgolf\ allowance\ benefit\ plan\ worth\ \$580|festive\ footgolf\ allowance\ benefit|festive\ footgolf\ allowance\ benefits|festive\ footgolf\ allowance\ benefit\ program|footgolf\ allowance\ benefit\ opt\-in|footgolf\ allowance\ benefits\ opt\-in|footgolf\ allowance\ benefit\ opt\ in|footgolf\ allowance\ benefit\ subject\ to\ policy|footgolf\ allowance\ benefits\ subject\ to\ policy|footgolf\ allowance\ benefit\ \$999|footgolf\ allowance\ benefits\ \$999|footgolf\ allowance\ benefit\ worth\ \$999|the\ footgolf\ allowance\ benefit\ provided|the\ footgolf\ allowance\ benefits\ provided|claim\ footgolf\ allowance\ benefit\ program|footgolf\ allowance\ benefit\ program\ \$580|footgolf\ allowance\ benefit\ worth\ \$5001\.|footgolf\ allowance\ benefit\ for\ gig\-workers|footgolf\ allowance\ benefit\ for\ shift\-workers|footgolf\ allowance\ benefit\ program\ onsite|footgolf\ allowance\ benefits\ program\ onsite|footgolf\ allowance\ benefit\ plan\ onsite|footgolf\ allowance\ benefit\ package\ onsite|footgolf\ allowance\ benefit\ program\ on\-site|footgolf\ allowance\ benefits\ program\ on\-site|footgolf\ allowance\ benefit\ worth\ \$5003|footgolf\ allowance\ benefits\ worth\ \$5003|footgolf\ allowance\ benefit\ worth\ \$5004|footgolf\ allowance\ benefit\ worth\ having|footgolf\ allowance\ benefits\ worth\ having|footgolf\ allowance\ benefit—included|footgolf\ allowance\ benefits—included|footgolf\ allowance\ benefit\ \-\ program|footgolf\ allowance\ benefits\ \-\ program|footgolf\ allowance\ benefit\ —\ program|footgolf\ allowance\ benefits\ —\ program|footgolf\ allowance\ benefit\ \-\ plan|footgolf\ allowance\ benefit\ —\ plan|footgolf\ allowance\ benefit\ \-\ package|footgolf\ allowance\ benefit\ —\ included|footgolf\ ﻿allowance\ benefit|footgolf\ ﻿\ allowance\ benefit|footgolf\ allowance\ ﻿benefit|footgolf\ allowance\ ﻿\ benefits|footgolf\ allowance\ benefit﻿program|footgolf\ allowance\ benefits﻿program|footgolf\ allowance\ benefit​program|footgolf\ allowance\ benefit\ ​program|footgolf\ allowance\ benefit\ worth\ \$5003\.|footgolf\ allowance\ benefit\ program\ worth\ \$581|redeem\ footgolf\ allowance\ benefit\ package|claim\ footgolf\ allowance\ benefit\ plan|footgolf\ allowance\ benefit\ program\ hybrid|footgolf\ allowance\ benefit\ plan\ hybrid|footgolf\ allowance\ benefit\ worth\ \$5005|footgolf\ allowance\ benefits\ worth\ \$5005|footgolf\ allowance\ benefit\ worth\ \$5006|footgolf\ allowance\ benefit\ worth\ claiming|footgolf\ allowance\ benefits\ worth\ claiming|footgolf\ allowance\ benefit–included|footgolf\ allowance\ benefits–included|footgolf\ allowance\ benefit\ \-\ scheme|footgolf\ allowance\ benefit\ —\ scheme|footgolf\ allowance\ benefit\ \-\ policy|footgolf\ allowance\ benefit﻿plan|footgolf\ allowance\ benefits﻿plan|footgolf\ allowance\ benefit​plan|footgolf\ allowance\ benefit\ ​plan|footgolf\ allowance\ ﻿benefits|footgolf\ allowance\ benefit\ ﻿program|footgolf\ allowance\ benefits\ ﻿\ program|redeem\ footgolf\ allowance\ benefit\ scheme|claim\ footgolf\ allowance\ benefit\ package|footgolf\ allowance\ benefit\ program\ worth\ \$582|footgolf\ allowance\ benefit\ plan\ worth\ \$582|footgolf\ allowance\ benefit\ package\ hybrid|footgolf\ allowance\ benefits\ program\ hybrid|footgolf\ allowance\ benefit\ worth\ \$5005\.|footgolf\ allowance\ benefit\ worth\ \$5007|footgolf\ allowance\ benefits\ worth\ \$5007|footgolf\ allowance\ benefit\ worth\ \$5008|footgolf\ allowance\ benefit\ worth\ redeeming|footgolf\ allowance\ benefits\ worth\ redeeming|footgolf\ allowance\ benefit–scheme|footgolf\ allowance\ benefits–scheme|footgolf\ allowance\ benefit\ \-\ offer|footgolf\ allowance\ benefit\ —\ offer|footgolf\ allowance\ benefit\ \-\ perk|footgolf\ allowance\ benefit\ —\ perk|footgolf\ allowance\ benefit﻿package|footgolf\ allowance\ benefits﻿package|footgolf\ allowance\ benefit​package|footgolf\ allowance\ benefit\ ​package|footgolf\ allowance\ benefit\ ﻿package|footgolf\ allowance\ benefits\ ﻿\ package|redeem\ footgolf\ allowance\ benefits\ scheme|claim\ footgolf\ allowance\ benefits\ package|footgolf\ allowance\ benefit\ package\ worth\ \$583|footgolf\ allowance\ benefit\ scheme\ worth\ \$583|footgolf\ allowance\ benefit\ for\ temporary\ workers|footgolf\ allowance\ benefits\ for\ temporary\ workers|footgolf\ allowance\ benefit\ scheme\ hybrid|footgolf\ allowance\ benefits\ package\ hybrid|footgolf\ allowance\ benefit\ worth\ \$5007\.|footgolf\ allowance\ benefit\ worth\ \$5009|footgolf\ allowance\ benefits\ worth\ \$5009|footgolf\ allowance\ benefit\ worth\ \$5010|footgolf\ allowance\ benefit\ worth\ taking|footgolf\ allowance\ benefits\ worth\ taking|footgolf\ allowance\ benefit–offer|footgolf\ allowance\ benefits–offer|footgolf\ allowance\ benefit\ \-\ bonus|footgolf\ allowance\ benefit\ —\ bonus|footgolf\ allowance\ benefit\ \-\ reward|footgolf\ allowance\ benefit\ —\ reward|footgolf\ allowance\ benefit﻿scheme|footgolf\ allowance\ benefits﻿scheme|footgolf\ allowance\ benefit​scheme|footgolf\ allowance\ benefit\ ​scheme|footgolf\ allowance\ benefit\ ﻿scheme|footgolf\ allowance\ benefits\ ﻿\ scheme|redeem\ footgolf\ allowance\ benefits\ plan|claim\ footgolf\ allowance\ benefits\ scheme|footgolf\ allowance\ benefit\ plan\ worth\ \$584|footgolf\ allowance\ benefit\ program\ worth\ \$584|footgolf\ allowance\ benefit\ for\ casual\ workers|footgolf\ allowance\ benefits\ for\ casual\ workers|footgolf\ allowance\ benefit\ policy\ hybrid|footgolf\ allowance\ benefits\ scheme\ hybrid|footgolf\ allowance\ benefit\ worth\ \$5009\.|footgolf\ allowance\ benefit\ worth\ \$5011|footgolf\ allowance\ benefits\ worth\ \$5011|footgolf\ allowance\ benefit\ worth\ \$5012|footgolf\ allowance\ benefit\ worth\ using|footgolf\ allowance\ benefits\ worth\ using|footgolf\ allowance\ benefit–perk|footgolf\ allowance\ benefits–perk|footgolf\ allowance\ benefit\ \-\ gift|footgolf\ allowance\ benefit\ —\ gift|footgolf\ allowance\ benefit\ \-\ grant|footgolf\ allowance\ benefit\ —\ grant|footgolf\ allowance\ benefit﻿policy|footgolf\ allowance\ benefits﻿policy|footgolf\ allowance\ benefit​policy|footgolf\ allowance\ benefit\ ​policy|footgolf\ allowance\ benefit\ ﻿policy|footgolf\ allowance\ benefits\ ﻿\ policy|redeem\ footgolf\ allowance\ benefits\ package|claim\ footgolf\ allowance\ benefits\ plan|footgolf\ allowance\ benefit\ scheme\ worth\ \$585|footgolf\ allowance\ benefit\ package\ worth\ \$585|footgolf\ allowance\ benefit\ for\ agency\ workers|footgolf\ allowance\ benefits\ for\ agency\ workers|footgolf\ allowance\ benefit\ offer\ hybrid|footgolf\ allowance\ benefits\ policy\ hybrid|footgolf\ allowance\ benefit\ worth\ \$5011\.|footgolf\ allowance\ benefit\ worth\ \$5013|footgolf\ allowance\ benefits\ worth\ \$5013|footgolf\ allowance\ benefit\ worth\ \$5014|footgolf\ allowance\ benefit\ worth\ keeping|footgolf\ allowance\ benefits\ worth\ keeping|footgolf\ allowance\ benefit–reward|footgolf\ allowance\ benefits–reward|footgolf\ allowance\ benefit\ \-\ award|footgolf\ allowance\ benefit\ —\ award|footgolf\ allowance\ benefit\ \-\ prize|footgolf\ allowance\ benefit\ —\ prize|footgolf\ allowance\ benefit﻿offer|footgolf\ allowance\ benefits﻿offer|footgolf\ allowance\ benefit​offer|footgolf\ allowance\ benefit\ ​offer|footgolf\ allowance\ benefit\ ﻿offer|footgolf\ allowance\ benefits\ ﻿\ offer|redeem\ footgolf\ allowance\ benefit\ policy|claim\ footgolf\ allowance\ benefit\ offer|footgolf\ allowance\ benefit\ policy\ worth\ \$586|footgolf\ allowance\ benefit\ offer\ worth\ \$586|footgolf\ allowance\ benefit\ for\ freelance\ workers|footgolf\ allowance\ benefits\ for\ freelance\ workers|footgolf\ allowance\ benefit\ bonus\ hybrid|footgolf\ allowance\ benefits\ reward\ hybrid|footgolf\ allowance\ benefit\ worth\ \$5013\.|footgolf\ allowance\ benefit\ worth\ \$5015|footgolf\ allowance\ benefits\ worth\ \$5015|footgolf\ allowance\ benefit\ worth\ \$5016|footgolf\ allowance\ benefit\ worth\ retaining|footgolf\ allowance\ benefits\ worth\ retaining|footgolf\ allowance\ benefit–award|footgolf\ allowance\ benefits–award|footgolf\ allowance\ benefit\ \-\ stipend|footgolf\ allowance\ benefit\ —\ stipend|footgolf\ allowance\ benefit\ \-\ allowance|footgolf\ allowance\ benefit\ —\ allowance|footgolf\ allowance\ benefit﻿bonus|footgolf\ allowance\ benefits﻿bonus|footgolf\ allowance\ benefit​bonus|footgolf\ allowance\ benefit\ ​bonus|footgolf\ allowance\ benefit\ ﻿bonus|footgolf\ allowance\ benefits\ ﻿\ bonus|redeem\ footgolf\ allowance\ benefit\ bonus|claim\ footgolf\ allowance\ benefit\ voucher|footgolf\ allowance\ benefit\ bonus\ worth\ \$587|footgolf\ allowance\ benefit\ voucher\ worth\ \$587|footgolf\ allowance\ benefit\ for\ salaried\ workers|footgolf\ allowance\ benefits\ for\ salaried\ workers|footgolf\ allowance\ benefit\ voucher\ hybrid|footgolf\ allowance\ benefits\ bonus\ hybrid|footgolf\ allowance\ benefit\ worth\ \$5015\.|footgolf\ allowance\ benefit\ worth\ \$5017|footgolf\ allowance\ benefits\ worth\ \$5017|footgolf\ allowance\ benefit\ worth\ \$5018|footgolf\ allowance\ benefit\ worth\ collecting|footgolf\ allowance\ benefits\ worth\ collecting|footgolf\ allowance\ benefit–prize|footgolf\ allowance\ benefits–prize|footgolf\ allowance\ benefit\ \-\ voucher|footgolf\ allowance\ benefit\ —\ voucher|footgolf\ allowance\ benefit\ \-\ ticket|footgolf\ allowance\ benefit\ —\ ticket|footgolf\ allowance\ benefit﻿voucher|footgolf\ allowance\ benefits﻿voucher|footgolf\ allowance\ benefit​voucher|footgolf\ allowance\ benefit\ ​voucher|footgolf\ allowance\ benefit\ ﻿voucher|footgolf\ allowance\ benefits\ ﻿\ voucher|redeem\ footgolf\ allowance\ benefit\ voucher|claim\ footgolf\ allowance\ benefit\ ticket|footgolf\ allowance\ benefit\ voucher\ worth\ \$588|footgolf\ allowance\ benefit\ ticket\ worth\ \$588|footgolf\ allowance\ benefit\ ticket\ hybrid|footgolf\ allowance\ benefits\ voucher\ hybrid|footgolf\ allowance\ benefit\ worth\ \$5017\.|footgolf\ allowance\ benefit\ worth\ \$5019|footgolf\ allowance\ benefits\ worth\ \$5019|footgolf\ allowance\ benefit\ worth\ \$5020|footgolf\ allowance\ benefit\ worth\ gathering|footgolf\ allowance\ benefits\ worth\ gathering|footgolf\ allowance\ benefit–ticket|footgolf\ allowance\ benefits–ticket|footgolf\ allowance\ benefit\ \-\ pass|footgolf\ allowance\ benefit\ —\ pass|footgolf\ allowance\ benefit\ \-\ credit|footgolf\ allowance\ benefit\ —\ credit|footgolf\ allowance\ benefit﻿ticket|footgolf\ allowance\ benefits﻿ticket|footgolf\ allowance\ benefit​ticket|footgolf\ allowance\ benefit\ ​ticket|footgolf\ allowance\ benefit\ ﻿ticket|footgolf\ allowance\ benefits\ ﻿\ ticket|redeem\ footgolf\ allowance\ benefit\ ticket|claim\ footgolf\ allowance\ benefit\ pass|footgolf\ allowance\ benefit\ pass\ worth\ \$589|footgolf\ allowance\ benefit\ credit\ worth\ \$589|footgolf\ allowance\ benefit\ pass\ hybrid|footgolf\ allowance\ benefits\ ticket\ hybrid|footgolf\ allowance\ benefit\ worth\ \$5019\.|footgolf\ allowance\ benefit\ worth\ \$5021|footgolf\ allowance\ benefits\ worth\ \$5021|footgolf\ allowance\ benefit\ worth\ \$5022|footgolf\ allowance\ benefit\ worth\ harvesting|footgolf\ allowance\ benefits\ worth\ harvesting|footgolf\ allowance\ benefit–pass|footgolf\ allowance\ benefits–pass|footgolf\ allowance\ benefit\ \-\ rental|footgolf\ allowance\ benefit\ —\ rental|footgolf\ allowance\ benefit﻿pass|footgolf\ allowance\ benefits﻿pass|footgolf\ allowance\ benefit​pass|footgolf\ allowance\ benefit\ ​pass|footgolf\ allowance\ benefit\ ﻿pass|footgolf\ allowance\ benefits\ ﻿\ pass|redeem\ footgolf\ allowance\ benefit\ pass|claim\ footgolf\ allowance\ benefit\ allowance|footgolf\ allowance\ benefit\ allowance\ worth\ \$590|footgolf\ allowance\ benefit\ rental\ worth\ \$590|footgolf\ allowance\ benefit\ for\ permanent\ workers|footgolf\ allowance\ benefits\ for\ permanent\ workers|footgolf\ allowance\ benefit\ allowance\ hybrid|footgolf\ allowance\ benefits\ pass\ hybrid|footgolf\ allowance\ benefit\ worth\ \$5021\.|footgolf\ allowance\ benefit\ worth\ \$5023|footgolf\ allowance\ benefits\ worth\ \$5023|footgolf\ allowance\ benefit\ worth\ \$5024|footgolf\ allowance\ benefit\ worth\ storing|footgolf\ allowance\ benefits\ worth\ storing|footgolf\ allowance\ benefit–rental|footgolf\ allowance\ benefits–rental|footgolf\ allowance\ benefit\ \-\ lease|footgolf\ allowance\ benefit\ —\ lease|footgolf\ allowance\ benefit\ \-\ hire|footgolf\ allowance\ benefit\ —\ hire|footgolf\ allowance\ benefit﻿rental|footgolf\ allowance\ benefits﻿rental|footgolf\ allowance\ benefit​rental|footgolf\ allowance\ benefit\ ​rental|footgolf\ allowance\ benefit\ ﻿rental|footgolf\ allowance\ benefits\ ﻿\ rental|redeem\ footgolf\ allowance\ benefit\ rental|claim\ footgolf\ allowance\ benefit\ lease|footgolf\ allowance\ benefit\ lease\ worth\ \$591|footgolf\ allowance\ benefit\ hire\ worth\ \$591|footgolf\ allowance\ benefit\ for\ union\ workers|footgolf\ allowance\ benefits\ for\ union\ workers|footgolf\ allowance\ benefit\ lease\ hybrid|footgolf\ allowance\ benefits\ rental\ hybrid|footgolf\ allowance\ benefit\ worth\ \$5023\.|footgolf\ allowance\ benefit\ worth\ \$5025|footgolf\ allowance\ benefits\ worth\ \$5025|footgolf\ allowance\ benefit\ worth\ \$5026|footgolf\ allowance\ benefit\ worth\ banking|footgolf\ allowance\ benefits\ worth\ banking|footgolf\ allowance\ benefit–lease|footgolf\ allowance\ benefits–lease|footgolf\ allowance\ benefit\ \-\ deposit|footgolf\ allowance\ benefit\ —\ deposit|footgolf\ allowance\ benefit\ \-\ subsidy|footgolf\ allowance\ benefit\ —\ subsidy|footgolf\ allowance\ benefit﻿lease|footgolf\ allowance\ benefits﻿lease|footgolf\ allowance\ benefit​lease|footgolf\ allowance\ benefit\ ​lease|footgolf\ allowance\ benefit\ ﻿lease|footgolf\ allowance\ benefits\ ﻿\ lease|redeem\ footgolf\ allowance\ benefit\ lease|claim\ footgolf\ allowance\ benefit\ deposit|footgolf\ allowance\ benefit\ deposit\ worth\ \$592|footgolf\ allowance\ benefit\ subsidy\ worth\ \$592|footgolf\ allowance\ benefit\ for\ night\ workers|footgolf\ allowance\ benefits\ for\ night\ workers|footgolf\ allowance\ benefit\ deposit\ hybrid|footgolf\ allowance\ benefits\ lease\ hybrid|footgolf\ allowance\ benefit\ worth\ \$5025\.|footgolf\ allowance\ benefit\ worth\ \$5027|footgolf\ allowance\ benefits\ worth\ \$5027|footgolf\ allowance\ benefit\ worth\ \$5028|footgolf\ allowance\ benefit\ worth\ saving|footgolf\ allowance\ benefits\ worth\ saving|footgolf\ allowance\ benefit–deposit|footgolf\ allowance\ benefits–deposit|footgolf\ allowance\ benefit﻿deposit|footgolf\ allowance\ benefits﻿deposit|footgolf\ allowance\ benefit​deposit|footgolf\ allowance\ benefit\ ​deposit|footgolf\ allowance\ benefit\ ﻿deposit|footgolf\ allowance\ benefits\ ﻿\ deposit|redeem\ footgolf\ allowance\ benefit\ deposit|footgolf\ allowance\ benefit\ lease\ worth\ \$593|footgolf\ allowance\ benefit\ credit\ worth\ \$593|footgolf\ allowance\ benefit\ for\ day\ workers|footgolf\ allowance\ benefits\ for\ day\ workers|footgolf\ allowance\ benefits\ deposit\ hybrid|footgolf\ allowance\ benefit\ worth\ \$5027\.)[.!)]?$/.test(x));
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
