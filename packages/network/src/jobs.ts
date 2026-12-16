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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kizomba\ allowance\ benefit|kizomba\ allowance\ benefit\ program|kizomba\ allowance\ provided\ benefit|kizomba\ allowance\ allowance\ benefit|kizomba\ allowance\ stipend\ benefit|kizomba\ allowance\ coverage\ benefit|kizomba\ allowance\ perk\ benefit\ program|kizomba\ allowance\ access\ benefit\ program|kizomba\ allowance\ benefit\ provided|employee\ kizomba\ allowance\ benefit|kizomba\ allowance\ benefits|kizomba\ allowance\ benefit\ included|kizomba\ allowance\ benefit\ package|includes\ kizomba\ allowance\ benefit|free\ kizomba\ allowance\ benefit|kizomba\ allowance\ benefit\-program|kizomba\-allowance\ benefit\-program|kizomba\ allowance\ benefit\ plan|kizomba\ allowance\ benefit\ offered|kizomba\ allowance\ benefits\ program|kizomba\ allowance\-benefit|kizomba\-allowance\ benefit|kizomba\-allowance\-benefit|kizomba\ allowance\-benefit\ program|kizomba\ allowance\ benefits\ package|employee\ kizomba\ allowance\ benefits|kizomba\ allowance\ benefits\ included|kizomba\-allowance\ benefits|kizomba\ allowance\ benefits\ plan|kizomba\ allowance\ benefits\ offered|includes\ kizomba\ allowance\ benefits|free\ kizomba\ allowance\ benefits|a\ kizomba\ allowance\ benefit|the\ kizomba\ allowance\ benefit|\(kizomba\ allowance\ benefit\)|kizomba\ allowance\ benefit\?|kizomba\ allowance\ benefit:|kizomba–allowance\ benefit|a\ kizomba\ allowance\ benefits|the\ kizomba\ allowance\ benefits|free\ kizomba\ allowance\ benefits\ program|free\ kizomba\ allowance\ benefit\ program|kizomba\ allowance\ benefit\ available|kizomba\ allowance\ benefits\ available|our\ kizomba\ allowance\ benefit|with\ kizomba\ allowance\ benefit|kizomba\ allowance–benefit|kizomba\ allowance\ benefit\ for\ employees|kizomba\ allowance\ benefits\ for\ employees|kizomba\ allowance\ benefit\ for\ staff|kizomba\ allowance\ benefits\ for\ staff|kizomba\ allowance\ benefit\ for\ all\ staff|kizomba\ allowance\ benefits\ for\ all\ staff|kizomba—allowance\ benefit|kizomba\ allowance—benefit|kizomba—allowance\ benefits|kizomba\ allowance—benefits|kizomba–allowance\ benefits|kizomba\ allowance–benefits|kizomba\ allowance\-benefits|kizomba\-allowance\-benefits|kizomba\ allowance\-benefits\ program|kizomba\-allowance\ benefits\ program|kizomba\ allowance\ benefit\ for\ all\ employees|kizomba\ allowance\ benefits\ for\ all\ employees|kizomba\-allowance\ benefit\ program|kizomba\-allowance\ benefit\ plan|kizomba\-allowance\ benefits\ plan|kizomba\ allowance\ benefit\ programs|kizomba\ allowance\ benefits\ programs|kizomba\ allowance\ benefits\-program|kizomba–allowance\ benefit\ program|kizomba—allowance\ benefit\ program|a\ kizomba\ allowance\ benefit\ program|the\ kizomba\ allowance\ benefit\ program|a\ kizomba\ allowance\ benefits\ program|kizomba–allowance–benefit|kizomba–allowance–benefits|kizomba—allowance—benefit|kizomba\ allowance\ benefit\ for\ team|kizomba\ allowance\ benefits\ for\ team|kizomba\ allowance\ benefit\ for\ the\ team|kizomba\ allowance\ benefits\ for\ the\ team|including\ kizomba\ allowance\ benefit|including\ kizomba\ allowance\ benefits|includes\ a\ kizomba\ allowance\ benefit|includes\ the\ kizomba\ allowance\ benefit|including\ a\ kizomba\ allowance\ benefit|including\ the\ kizomba\ allowance\ benefit|your\ kizomba\ allowance\ benefit|kizomba\ allowance\ benefit\ packages|kizomba\ allowance\ benefit\ plans|kizomba\ allowance\ benefits\ packages|kizomba\ allowance\ benefits\ plans|kizomba\ allowance\ benefit\ for\ everyone|kizomba\ allowance\ benefits\ for\ everyone|kizomba\ allowance\ benefit\ for\ members|kizomba\ allowance\ benefit\ for\ workers|kizomba—allowance—benefits|kizomba\ allowance\ benefit\ for\ colleagues|kizomba\ allowance\ benefit\ for\ teammates|kizomba\ allowance\ benefits\ for\ teammates|kizomba\ allowance\ benefits\ for\ workers|kizomba\ allowance\ benefit\ for\ personnel|kizomba\ allowance\ benefits\ for\ personnel|kizomba\ allowance\ benefit\ program\ for\ employees|kizomba\ allowance\ benefits\ program\ for\ employees|kizomba\ allowance\ benefit\ plan\ for\ staff|kizomba\ allowance\ benefits\ plan\ for\ staff|kizomba\ allowance\ benefit\ program\ for\ staff|kizomba\ allowance\ benefit\ plan\ for\ employees|kizomba\ allowance\ benefits\ program\ for\ staff|kizomba\ allowance\ benefits\ plan\ for\ employees|kizomba\ allowance\ benefit\ for\ our\ staff|kizomba\ allowance\ benefits\ for\ our\ staff|kizomba\ allowance\ benefit\ for\ our\ team|kizomba\ allowance\ benefits\ for\ our\ team|kizomba\ allowance\ benefit\ for\ our\ employees|employee\ kizomba\ allowance\ benefit\ program|employee\ kizomba\ allowance\ benefits\ program|employee\ kizomba\ allowance\ benefit\ plan|employees\ kizomba\ allowance\ benefit\ program|staff\ kizomba\ allowance\ benefit\ program|monthly\ kizomba\ allowance\ benefit|monthly\ kizomba\ allowance\ benefits|monthly\ kizomba\ allowance\ benefit\ program|monthly\ kizomba\ allowance\ benefits\ program|monthly\ kizomba\ allowance\ benefit\ plan|monthly\ kizomba\ allowance\ benefits\ plan|free\ kizomba\ allowance\ benefit\ plan|free\ kizomba\ allowance\ benefits\ plan|kizomba\ allowance\ benefit\ plan\ provided|kizomba\ allowance\ benefits\ plan\ provided|kizomba\ allowance\ benefit\ program\ provided|kizomba\ allowance\ benefit\ package\ provided|our\ kizomba\ allowance\ benefits|kizomba\-allowance\ benefit\ for\ staff|kizomba\-allowance\ benefits\ for\ staff|kizomba\-allowance\ benefit\ for\ employees|kizomba\-allowance\ benefit\ for\ team|kizomba\-allowance\ benefit\ for\ all\ employees|kizomba\-allowance\ benefit\ for\ all\ staff|kizomba\ allowance\ benefit\ for\ contractors|kizomba\ allowance\ benefits\ for\ contractors|kizomba\ allowance\ benefit\ scheme|kizomba\ allowance\ benefits\ scheme|a\ kizomba\-allowance\-benefit|a\ kizomba\-allowance\ benefit|a\ kizomba\ allowance\-benefit|the\ kizomba\-allowance\-benefit|the\ kizomba\-allowance\ benefits|the\ kizomba\ allowance\-benefits|the\ kizomba\-allowance\-benefits|kizomba\-allowance\ benefits\ programs|kizomba\-allowance\-benefits\ programs|kizomba\ allowance\-benefits\ programs|annual\ kizomba\ allowance\ benefit|annual\ kizomba\ allowance\ benefits|annual\ kizomba\ allowance\ benefit\ program|annual\ kizomba\ allowance\ benefit\ plan|kizomba\ allowance\ benefit\ for\ interns|kizomba\ allowance\ benefits\ for\ interns|kizomba\ allowance\ benefit\ program\ for\ interns|generous\ kizomba\ allowance\ benefit|generous\ kizomba\ allowance\ benefits|kizomba\ allowance\ benefit\ for\ you|kizomba\ allowance\ benefits\ for\ you|with\ a\ kizomba\ allowance\ benefit|with\ a\ kizomba\ allowance\ benefits|kizomba\ allowance\ benefit\ program\ for\ team|kizomba\ allowance\ benefits\ program\ for\ team|kizomba\ allowance\ benefit\ plan\ for\ team|kizomba\ allowance\ benefits\ plan\ for\ team|kizomba\ allowance\ benefit\ program\ for\ the\ team|kizomba\ allowance\ benefit\ plan\ for\ the\ team|kizomba\ allowance\ benefit\ program\ for\ our\ team|kizomba\ allowance\ benefit\ plan\ for\ our\ team|kizomba\ allowance\ benefit\ package\ for\ team|kizomba\ allowance\ benefits\ package\ for\ team|kizomba\ allowance\ benefit\ programs\ for\ team|kizomba\ allowance\ benefit\ plans\ for\ team|kizomba\ allowance\ benefit\ for\ new\ hires|kizomba\ allowance\ benefits\ for\ new\ hires|kizomba\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ kizomba\ allowance\ benefit|quarterly\ kizomba\ allowance\ benefits|quarterly\ kizomba\ allowance\ benefit\ program|quarterly\ kizomba\ allowance\ benefit\ plan|kizomba\ allowances\ benefit|kizomba\ allowances\ benefits|kizomba\ allowance\ benefit\ monthly|kizomba\ allowance\ benefits\ monthly|wellness\ kizomba\ allowance\ benefit|kizomba\ allowance\ benefit\.\.\.|kizomba\ allowance\ benefit\ program\ for\ all\ employees|kizomba\ allowance\ benefit\ plan\ for\ all\ staff|kizomba\ allowance\ benefit\ package\ for\ employees|kizomba\ allowance\ benefit\ program\ for\ contractors|kizomba\ allowance\ benefit\ scheme\ for\ employees|kizomba\ allowance\ benefit\ for\ all\ team\ members|kizomba\ allowance\ benefit\ available\ for\ employees|kizomba\ allowance\ benefit\ included\ for\ staff|kizomba\ allowance\ benefit\ stipend|kizomba\ allowance\ benefit\ of\ \$100|kizomba\ allowance\ benefits\ program\ for\ all\ employees|kizomba\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ kizomba\ allowance\ benefit|free\ monthly\ kizomba\ allowance\ benefits|monthly\ free\ kizomba\ allowance\ benefit|free\ weekly\ kizomba\ allowance\ benefit|free\ annual\ kizomba\ allowance\ benefit|free\ quarterly\ kizomba\ allowance\ benefit|weekly\ kizomba\ allowance\ benefit|weekly\ kizomba\ allowance\ benefits|daily\ kizomba\ allowance\ benefit|daily\ kizomba\ allowance\ benefits|generous\ kizomba\ allowance\ benefit\ program|generous\ kizomba\ allowance\ benefits\ program|generous\ kizomba\ allowance\ benefit\ plan|generous\ kizomba\ allowance\ benefit\ package|monthly\ kizomba\ allowance\ benefit\ package|monthly\ kizomba\ allowance\ benefits\ package|annual\ kizomba\ allowance\ benefit\ package|quarterly\ kizomba\ allowance\ benefit\ package|weekly\ kizomba\ allowance\ benefit\ package|monthly\ kizomba\ allowance\ stipend\ benefit|kizomba\ allowance\ benefit\ entitlement|kizomba\ allowance\ benefits\ entitlement|kizomba\ allowance\ benefit\ offer|kizomba\ allowance\ benefits\ offer|kizomba\ allowance\ benefit\ perk|kizomba\ allowance\ benefits\ perk|kizomba\ allowance\ benefit\ available\ for\ staff|kizomba\ allowance\ benefit\ \(included\)|kizomba\ allowance\ benefits\ \(included\)|free\ kizomba\ allowance\ benefit\ for\ staff|free\ kizomba\ allowance\ benefits\ for\ staff|free\ kizomba\ allowance\ benefit\ for\ employees|free\ kizomba\ allowance\ benefits\ for\ employees|free\ kizomba\ allowance\ benefit\ for\ team|free\ kizomba\ allowance\ benefit\ for\ all\ staff|free\ kizomba\ allowance\ benefit\ for\ our\ staff|free\ kizomba\ allowance\ benefit\ for\ our\ team|our\ kizomba\ allowance\ benefit\ program|our\ kizomba\ allowance\ benefits\ program|our\ kizomba\ allowance\ benefit\ plan|our\ kizomba\ allowance\ benefits\ plan|our\ kizomba\ allowance\ benefit\ package|our\ kizomba\ allowance\ benefits\ package|your\ kizomba\ allowance\ benefit\ program|your\ kizomba\ allowance\ benefit\ plan|kizomba\ allowance\ benefit\ for\ remote\ staff|kizomba\ allowance\ benefits\ for\ remote\ staff|kizomba\ allowance\ benefit\ for\ remote\ employees|kizomba\ allowance\ benefits\ for\ remote\ employees|kizomba\ allowance\ benefit\ for\ remote\ team|kizomba\ allowance\ benefit\ for\ remote\ workers|kizomba\ allowance\ benefit\ for\ remote\ team\ members|remote\ kizomba\ allowance\ benefit|remote\ kizomba\ allowance\ benefits|remote\ kizomba\ allowance\ benefit\ program|kizomba\ allowance\ benefit\ for\ hybrid\ staff|kizomba\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ kizomba\ allowance\ benefit|kizomba\ allowance\ benefit\ for\ on\-site\ staff|staff\ kizomba\ allowance\ benefit|staff\ kizomba\ allowance\ benefits|kizomba\ allowance\ benefit\ schemes|kizomba\ allowance\ benefits\ schemes|kizomba\ allowance\ benefit\ of\ \$50|kizomba\ allowance\ benefits\ of\ \$50|kizomba\ allowance\ benefit\ of\ \$25|kizomba\ allowance\ benefit\ of\ \$200|monthly\ free\ kizomba\ allowance\ benefits|free\ monthly\ kizomba\ allowance\ benefit\ program|with\ kizomba\ allowance\ benefits|with\ the\ kizomba\ allowance\ benefit|with\ the\ kizomba\ allowance\ benefits|our\ kizomba\ allowance\ benefit\ for\ staff|our\ kizomba\ allowance\ benefits\ for\ staff|our\ kizomba\ allowance\ benefit\ for\ employees|our\ kizomba\ allowance\ benefit\ for\ team|your\ kizomba\ allowance\ benefit\ for\ staff|kizomba\ allowance\ benefits\ provided|kizomba\ allowance\ benefit\ provided\ for\ staff|weekly\ kizomba\ allowance\ benefit\ program|weekly\ kizomba\ allowance\ benefits\ program|weekly\ kizomba\ allowance\ benefit\ plan|daily\ kizomba\ allowance\ benefit\ program|kizomba\ allowance\ benefit\ for\ part\-timers|kizomba\ allowance\ benefits\ for\ part\-timers|kizomba\ allowance\ benefit\ for\ part\-time\ staff|kizomba\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ kizomba\ allowance\ benefit|complimentary\ kizomba\ allowance\ benefits|kizomba\ allowance\ benefit\ for\ vendors|kizomba\ allowance\ benefits\ for\ vendors|kizomba\ allowance\ benefit\ onsite|kizomba\ allowance\ benefits\ onsite|kizomba\ allowance\ benefit\ on\-site|kizomba\ allowance\ benefit\ for\ seasonal\ staff|kizomba\ allowance\ benefits\ for\ seasonal\ staff|kizomba\ allowance\ benefit\ for\ temporary\ staff|kizomba\ allowance\ benefits\ for\ temporary\ staff|kizomba\ allowance\ benefit\ for\ contract\ staff|kizomba\ allowance\ benefits\ for\ contract\ staff|kizomba\ allowance\ benefits\ for\ on\-site\ staff|kizomba\ allowance\ benefits\ for\ on\-site\ employees|kizomba\ allowance\ benefits\ for\ hybrid\ staff|kizomba\ allowance\ benefits\ for\ hybrid\ employees|kizomba\ allowance\ benefit\ for\ hybrid\ team|kizomba\ allowance\ benefits\ for\ hybrid\ team|kizomba\ allowance\ benefits\ for\ remote\ workers|kizomba\ allowance\ benefit\ for\ on\-site\ team|kizomba\ allowance\ benefits\ for\ on\-site\ team|kizomba\ allowance\ benefit\ for\ on\-site\ workers|kizomba\ allowance\ benefits\ for\ on\-site\ workers|kizomba\ allowance\ benefit\ included\ for\ everyone|kizomba\ allowance\ benefits\ included\ for\ everyone|kizomba\ allowance\ benefit\ \(free\)|kizomba\ allowance\ benefits\ \(free\)|kizomba\ allowance\ benefit\ for\ seasonal\ employees|kizomba\ allowance\ benefit\ for\ temporary\ employees|seasonal\ kizomba\ allowance\ benefit|temporary\ kizomba\ allowance\ benefit|kizomba\ allowance\ benefit\ for\ seasonal\ workers|kizomba\ allowance\ benefits\ for\ seasonal\ workers|kizomba\ allowance\ benefit\ for\ contract\ workers|kizomba\ allowance\ benefits\ for\ contract\ workers|kizomba\ allowance\ benefit\ for\ hybrid\ workers|kizomba\ allowance\ benefits\ for\ hybrid\ workers|kizomba\ allowance\ benefit\ for\ all\ workers|kizomba\ allowance\ benefits\ for\ all\ workers|kizomba\ allowance\ benefit\ options|kizomba\ allowance\ benefits\ options|kizomba\ allowance\ benefit\ option|kizomba\ allowance\ benefit\ for\ volunteers|kizomba\ allowance\ benefits\ for\ volunteers|kizomba\ allowance\ benefits\?|kizomba\ allowance\ benefits:|kizomba\ allowance\ benefits\.|kizomba\ allowance\ benefits!|kizomba\ allowance\ benefits\)|kizomba\ allowance\ benefit\ included\ for\ all|employees\ kizomba\ allowance\ benefit|employees\ kizomba\ allowance\ benefits|a\ kizomba\ allowance\ benefit\ for\ employees|a\ kizomba\ allowance\ benefit\ for\ staff|the\ kizomba\ allowance\ benefit\ for\ employees|the\ kizomba\ allowance\ benefit\ for\ staff|kizomba\ allowance\ benefit\ for\ the\ whole\ team|kizomba\ allowance\ benefits\ for\ the\ whole\ team|kizomba\ allowance\ benefit\ for\ everybody|kizomba\ allowance\ benefits\ for\ everybody|paid\ kizomba\ allowance\ benefit|paid\ kizomba\ allowance\ benefits|kizomba\ allowance\ benefit\ reimbursement|kizomba\ allowance\ benefits\ reimbursement|kizomba\ allowance\ benefit\ for\ new\ staff|kizomba\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ kizomba\ allowance\ benefit|includes\ generous\ kizomba\ allowance\ benefit|kizomba\ allowance\ benefit\ for\ new\ employees|kizomba\ allowance\ benefits\ for\ new\ employees|kizomba\ allowance\ benefit\ for\ all|kizomba\ allowance\ benefits\ for\ all|kizomba\ allowance\ benefit\ for\ the\ staff|kizomba\ allowance\ benefits\ for\ the\ staff|kizomba\ allowance\ benefit\ for\ the\ employees|kizomba\ allowance\ benefits\ for\ the\ employees|kizomba\ allowance\ benefit\ for\ people|kizomba\ allowance\ benefits\ for\ people|kizomba\ allowance\ benefit\ for\ the\ office|kizomba\ allowance\ benefits\ for\ the\ office|offers\ kizomba\ allowance\ benefit|offers\ kizomba\ allowance\ benefits|kizomba\ allowance\ benefit\ at\ no\ cost|kizomba\ allowance\ benefits\ at\ no\ cost|kizomba\ allowance\ benefit\ annually|kizomba\ allowance\ benefits\ annually|kizomba\ allowance\ benefit\ yearly|kizomba\ allowance\ benefits\ yearly|kizomba\ allowance\ benefit\ for\ staff\ members|kizomba\ allowance\ benefits\ for\ staff\ members|kizomba\ allowance\ benefit\ of\ \$75|kizomba\ allowance\ benefit\ of\ \$150|kizomba\ allowance\ benefit\ of\ \$1000|yearly\ kizomba\ allowance\ benefit|yearly\ kizomba\ allowance\ benefits|we\ offer\ a\ kizomba\ allowance\ benefit|we\ offer\ kizomba\ allowance\ benefit|kizomba\ allowance\ benefit\ applies|kizomba\ allowance\ benefits\ apply|kizomba\ allowance\ benefit\ eligibility|kizomba\ allowance\ benefits\ eligibility|kizomba\ allowance\ benefit\ for\ freelancers|kizomba\ allowance\ benefits\ for\ freelancers|kizomba\ allowance\ benefit\ for\ gig\ workers|kizomba\ allowance\ benefit\ for\ shift\ workers|kizomba\ allowance\ benefit\ for\ night\ staff|kizomba\ allowance\ benefit\ for\ weekend\ staff|kizomba\ allowance\ benefit\ for\ hourly\ staff|kizomba\ allowance\ benefit\ for\ managers|kizomba\ allowance\ benefit\ for\ directors|kizomba\ allowance\ benefit\ for\ drivers|kizomba\ allowance\ benefit\ for\ nurses|kizomba\ allowance\ benefit\ for\ trainees|kizomba\ allowance\ benefit\ for\ part\-time\ workers|kizomba\ allowance\ benefits\ for\ part\-time\ workers|kizomba\ allowance\ benefit\ for\ full\-time\ workers|kizomba\ allowance\ benefits\ for\ full\-time\ workers|kizomba\ allowance\ benefit\ for\ our\ contractors|kizomba\ allowance\ benefits\ for\ our\ contractors|kizomba\ allowance\ benefit\ of\ \$250|kizomba\ allowance\ benefit\ of\ \$300|kizomba\ allowance\ benefit\ worth\ \$100|kizomba\ allowance\ benefit\ worth\ \$500|kizomba\ allowance\ benefit\ up\ to\ \$100|kizomba\ allowance\ benefits\ up\ to\ \$100|kizomba\ allowance\ benefit\ \(monthly\)|kizomba\ allowance\ benefits\ \(monthly\)|kizomba\ allowance\ benefit\ \(remote\)|kizomba\ allowance\ benefit\ \(for\ employees\)|kizomba\ allowance\ benefit\ subsidy|kizomba\ allowance\ benefit\ discount|kizomba\ allowance\ benefit\ voucher|subsidized\ kizomba\ allowance\ benefit|subsidized\ kizomba\ allowance\ benefits|company\ kizomba\ allowance\ benefit|company\ kizomba\ allowance\ benefits|kizomba\ allowance\ benefit\ –\ program|kizomba\ allowance\ benefit\ –\ included|kizomba\ allowance\ benefit!!|kizomba\ allowance\ benefits!!|kizomba\ allowance\ benefit!\?|kizomba\ allowance\ benefit\ for\ students|kizomba\ allowance\ benefits\ for\ students|kizomba\ allowance\ benefit\ for\ learners|kizomba\ allowance\ benefits\ for\ learners|kizomba\ allowance\ benefit\ for\ pupils|kizomba\ allowance\ benefit\ for\ teachers|kizomba\ allowance\ benefit\ for\ parents|kizomba\ allowance\ benefit\ for\ graduates|kizomba\ allowance\ benefit\ for\ alumni|kizomba\ allowance\ benefit\ for\ a\ student|student\ kizomba\ allowance\ benefit|student\ kizomba\ allowance\ benefits|kizomba\ allowance\ benefit\ credit|kizomba\ allowance\ benefits\ credit|kizomba\ allowance\ benefit\ credits|kizomba\ allowance\ benefit\ worth\ \$250|kizomba\ allowance\ benefits\ worth\ \$250|kizomba\ allowance\ benefit\ worth\ \$50|kizomba\ allowance\ benefit\ worth\ \$200|kizomba\ allowance\ benefit\ worth\ \$75|kizomba\ allowance\ benefit\ worth\ \$150|kizomba\ allowance\ benefit\ of\ \$500|kizomba\ allowance\ benefits\ of\ \$500|kizomba\ allowance\ benefit\ up\ to\ \$250|kizomba\ allowance\ benefits\ up\ to\ \$250|kizomba\ allowance\ benefit\ allowance|kizomba\ allowance\ benefits\ allowance|kizomba\ allowance\ benefit\ cashback|kizomba\ allowance\ benefit\ rebate|kizomba\ allowance\ benefit\ refund|kizomba\ allowance\ benefit\-programs|kizomba\ allowance\ benefits\-programs|kizomba\ allowance\ benefit\-plans|kizomba\ allowance\ benefit\-packages|kizomba\ allowance\ benefit–program|kizomba\ allowance\ benefit–programs|kizomba\ allowance\ benefit–plan|kizomba\ allowance\ benefit–plans|kizomba\ allowance\ benefit–package|kizomba\ allowance\ benefit–packages|kizomba\ allowance\ benefits–program|kizomba\ allowance\ benefits–programs|kizomba\ allowance\ benefit—program|kizomba\ allowance\ benefit—programs|kizomba\ allowance\ benefit—plan|kizomba\ allowance\ benefit—package|kizomba\ allowance\ benefit\ \(staff\)|kizomba\ allowance\ benefits\ \(staff\)|kizomba\ allowance\ benefit\ \(employees\)|kizomba\ allowance\ benefit\ \(team\)|kizomba\ allowance\ benefit\ \(all\ staff\)|kizomba\ allowance\ benefit\ \(everyone\)|kizomba\ allowance\ benefit\ \(for\ staff\)|no\ kizomba\ allowance\ benefit|no\ kizomba\ allowance\ benefits|kizomba\ allowance\ benefit\ policy|kizomba\ allowance\ benefits\ policy|kizomba\ allowance\ benefit\ policies|kizomba\ allowance\ benefits\ for\ colleagues|kizomba\ allowance\ benefits–plan|kizomba\ allowance\ benefits–plans|kizomba\ allowance\ benefits–package|kizomba\ allowance\ benefits–packages|kizomba\ allowance\ benefits—program|kizomba\ allowance\ benefits—programs|kizomba\ allowance\ benefits—plan|kizomba\ allowance\ benefits—plans|kizomba\ allowance\ benefits—package|kizomba\ allowance\ benefits—packages|kizomba\ allowance\ benefit—plans|kizomba\ allowance\ benefit—packages|kizomba\ allowance\ benefit\-perk|kizomba\ allowance\ benefit\-perks|kizomba\ allowance\ benefits\-perk|kizomba\ allowance\ benefit\-scheme|kizomba\ allowance\ benefit\-schemes|kizomba\ allowance\ benefit\-option|kizomba\ allowance\ benefit\-options|kizomba\ allowance\ benefit\-policy|kizomba\ allowance\ benefit\-policies|kizomba\ allowance\ benefit\-entitlement|kizomba\ allowance\ benefit\-reimbursement|kizomba\ allowance\ benefit\-stipend|kizomba\ allowance\ benefit\-allowance|a\ kizomba\ allowance\ benefit\ plan|a\ kizomba\ allowance\ benefit\ plans|a\ kizomba\ allowance\ benefit\ package|a\ kizomba\ allowance\ benefit\ packages|a\ kizomba\ allowance\ benefits\ plan|a\ kizomba\ allowance\ benefits\ package|a\ kizomba\ allowance\ benefit\ perk|a\ kizomba\ allowance\ benefit\ scheme|a\ kizomba\ allowance\ benefit\ policy|the\ kizomba\ allowance\ benefit\ plan|the\ kizomba\ allowance\ benefit\ package|the\ kizomba\ allowance\ benefits\ plan|the\ kizomba\ allowance\ benefits\ package|the\ kizomba\ allowance\ benefit\ perk|the\ kizomba\ allowance\ benefit\ scheme|kizomba\ allowance\ benefit\ today|kizomba\ allowance\ benefits\ today|kizomba\ allowance\ benefit\ now|kizomba\ allowance\ benefits\ now|kizomba\ allowance\ benefit\ plan\ today|kizomba\ allowance\ benefit\ program\ today|kizomba\ allowance\ benefit\ of\ \$400|kizomba\ allowance\ benefits\ of\ \$400|kizomba\ allowance\ benefit\ worth\ \$400|kizomba\ allowance\ benefits\ worth\ \$400|kizomba\ allowance\ benefit\ up\ to\ \$400|kizomba\ allowance\ benefits\ up\ to\ \$400|kizomba\ allowance\ benefit\ of\ \$600|kizomba\ allowance\ benefits\ of\ \$600|kizomba\ allowance\ benefit\ worth\ \$600|kizomba\ allowance\ benefits\ worth\ \$600|kizomba\ allowance\ benefit\ up\ to\ \$600|kizomba\ allowance\ benefits\ up\ to\ \$600|kizomba\ allowance\ benefit\ of\ \$800|kizomba\ allowance\ benefits\ of\ \$800|kizomba\ allowance\ benefit\ worth\ \$800|kizomba\ allowance\ benefits\ worth\ \$800|kizomba\ allowance\ benefit\ up\ to\ \$800|kizomba\ allowance\ benefits\ up\ to\ \$800|kizomba\ allowance\ benefit\ for\ dads|kizomba\ allowance\ benefits\ for\ dads|kizomba\ allowance\ benefit\ for\ fathers|kizomba\ allowance\ benefits\ for\ fathers|kizomba\ allowance\ benefits\ for\ parents|kizomba\ allowance\ benefit\ for\ crew|kizomba\ allowance\ benefits\ for\ crew|kizomba\ allowance\ benefit\ for\ aides|kizomba\ allowance\ benefits\ for\ aides|kizomba\ allowance\ benefit\ for\ temps|kizomba\ allowance\ benefits\ for\ temps|kizomba\ allowance\ benefit\ for\ helpers|kizomba\ allowance\ benefits\ for\ helpers|kizomba\ allowance\ benefit\ for\ apprentices|kizomba\ allowance\ benefits\ for\ apprentices|kizomba\ allowance\ benefit\ for\ applicants|kizomba\ allowance\ benefits\ for\ applicants|kizomba\ allowance\ benefit\ for\ candidates|kizomba\ allowance\ benefits\ for\ candidates|kizomba\ allowance\ benefit\ for\ executives|kizomba\ allowance\ benefits\ for\ executives|kizomba\ allowance\ benefit\ bonus|kizomba\ allowance\ benefits\ bonus|kizomba\ allowance\ benefit\ grant|kizomba\ allowance\ benefits\ grant|kizomba\ allowance\ benefit\ points|kizomba\ allowance\ benefits\ points|kizomba\ allowance\ benefit\ reward|kizomba\ allowance\ benefits\ reward|kizomba\ allowance\ benefit\ coverage|kizomba\ allowance\ benefits\ coverage|kizomba\ allowance\ benefit\ fund|kizomba\ allowance\ benefits\ fund|kizomba\ allowance\ benefit\ support|kizomba\ allowance\ benefits\ support|additional\ kizomba\ allowance\ benefit|additional\ kizomba\ allowance\ benefits|extra\ kizomba\ allowance\ benefit|extra\ kizomba\ allowance\ benefits|kizomba\ allowance\ benefit\ \$400|kizomba\ allowance\ benefits\ \$400|kizomba\ allowance\ benefit\ \$600|kizomba\ allowance\ benefits\ \$600|kizomba\ allowance\ benefit\ \$800|kizomba\ allowance\ benefits\ \$800|kizomba\ allowance\ benefit\ \$900|kizomba\ allowance\ benefits\ \$900|kizomba\ allowance\ benefit\ of\ \$900|kizomba\ allowance\ benefits\ of\ \$900|kizomba\ allowance\ benefit\ worth\ \$900|kizomba\ allowance\ benefits\ worth\ \$900|kizomba\ allowance\ benefit\ up\ to\ \$900|kizomba\ allowance\ benefits\ up\ to\ \$900|kizomba\ allowance\ benefit\ for\ moms|kizomba\ allowance\ benefits\ for\ moms|kizomba\ allowance\ benefit\ for\ mothers|kizomba\ allowance\ benefits\ for\ mothers|kizomba\ allowance\ benefit\ for\ kids|kizomba\ allowance\ benefits\ for\ kids|kizomba\ allowance\ benefit\ for\ children|kizomba\ allowance\ benefits\ for\ children|kizomba\ allowance\ benefit\ for\ seniors|kizomba\ allowance\ benefits\ for\ seniors|kizomba\ allowance\ benefit\ for\ retirees|kizomba\ allowance\ benefits\ for\ retirees|kizomba\ allowance\ benefit\ for\ veterans|kizomba\ allowance\ benefits\ for\ veterans|kizomba\ allowance\ benefit\ for\ spouses|kizomba\ allowance\ benefits\ for\ spouses|kizomba\ allowance\ benefit\ for\ partners|kizomba\ allowance\ benefits\ for\ partners|kizomba\ allowance\ benefit\ for\ families|kizomba\ allowance\ benefits\ for\ families|kizomba\ allowance\ benefit\ for\ dependents|kizomba\ allowance\ benefits\ for\ dependents|kizomba\ allowance\ benefit\ card|kizomba\ allowance\ benefits\ card|kizomba\ allowance\ benefit\ pass|kizomba\ allowance\ benefits\ pass|kizomba\ allowance\ benefit\ access|kizomba\ allowance\ benefits\ access|kizomba\ allowance\ benefit\ entry|kizomba\ allowance\ benefits\ entry|kizomba\ allowance\ benefit\ \$1000|kizomba\ allowance\ benefits\ \$1000|kizomba\ allowance\ benefit\ worth\ \$1000|kizomba\ allowance\ benefits\ worth\ \$1000|kizomba\ allowance\ benefit\ up\ to\ \$1000|kizomba\ allowance\ benefits\ up\ to\ \$1000|kizomba\ allowance\ benefit\ \$125|kizomba\ allowance\ benefits\ \$125|kizomba\ allowance\ benefit\ \$175|kizomba\ allowance\ benefits\ \$175|kizomba\ allowance\ benefit\ for\ grandparents|kizomba\ allowance\ benefits\ for\ grandparents|kizomba\ allowance\ benefit\ for\ toddlers|kizomba\ allowance\ benefits\ for\ toddlers|kizomba\ allowance\ benefit\ for\ infants|kizomba\ allowance\ benefits\ for\ infants|kizomba\ allowance\ benefit\ for\ babies|kizomba\ allowance\ benefits\ for\ babies|kizomba\ allowance\ benefit\ for\ teens|kizomba\ allowance\ benefits\ for\ teens|kizomba\ allowance\ benefit\ for\ teenagers|kizomba\ allowance\ benefits\ for\ teenagers|kizomba\ allowance\ benefit\ for\ adults|kizomba\ allowance\ benefits\ for\ adults|kizomba\ allowance\ benefit\ for\ women|kizomba\ allowance\ benefits\ for\ women|kizomba\ allowance\ benefit\ for\ men|kizomba\ allowance\ benefits\ for\ men|kizomba\ allowance\ benefit\ for\ girls|kizomba\ allowance\ benefits\ for\ girls|kizomba\ allowance\ benefit\ for\ boys|kizomba\ allowance\ benefits\ for\ boys|kizomba\ allowance\ benefit\ ticket|kizomba\ allowance\ benefits\ ticket|kizomba\ allowance\ benefits\ voucher|kizomba\ allowance\ benefit\ membership|kizomba\ allowance\ benefits\ membership|kizomba\ allowance\ benefit\ subscription|kizomba\ allowance\ benefits\ subscription|kizomba\ allowance\ benefit\ \$1500|kizomba\ allowance\ benefits\ \$1500|kizomba\ allowance\ benefit\ worth\ \$1500|kizomba\ allowance\ benefits\ worth\ \$1500|kizomba\ allowance\ benefit\ up\ to\ \$1500|kizomba\ allowance\ benefits\ up\ to\ \$1500|kizomba\ allowance\ benefit\ \$225|kizomba\ allowance\ benefits\ \$225|kizomba\ allowance\ benefit\ \$275|kizomba\ allowance\ benefits\ \$275|kizomba\ allowance\ benefit\ is\ included|kizomba\ allowance\ benefits\ are\ included|kizomba\ allowance\ benefit\ is\ provided|kizomba\ allowance\ benefits\ are\ provided|kizomba\ allowance\ benefit\ \-\ included|kizomba\ allowance\ benefits\ \-\ included|kizomba\ allowance\ benefit\ \-\ provided|kizomba\ allowance\ benefits\ \-\ provided|a\ monthly\ kizomba\ allowance\ benefit|a\ monthly\ kizomba\ allowance\ benefits|the\ monthly\ kizomba\ allowance\ benefit|kizomba\ allowance\ benefit\ per\ month|kizomba\ allowance\ benefits\ per\ month|kizomba\ allowance\ benefit\ per\ year|kizomba\ allowance\ benefits\ per\ year|kizomba\ allowance\ benefit\ \(worth\ \$100\)|kizomba\ allowance\ benefits\ \(worth\ \$100\)|kizomba\ allowance\ benefit\ \&\ more|kizomba\ allowance\ benefits\ \&\ more|kizomba\ allowance\ benefit\ from\ day\ one|kizomba\ allowance\ benefits\ from\ day\ one|kizomba\ allowance\ benefit\ for\ every\ employee|kizomba\ allowance\ benefits\ for\ every\ employee|kizomba\ allowance\ benefit\ for\ each\ employee|kizomba\ allowance\ benefits\ for\ each\ employee|kizomba\ allowance\ benefit\ for\ every\ worker|kizomba\ allowance\ benefits\ for\ every\ worker|kizomba\ allowance\ benefit\ for\ each\ worker|kizomba\ allowance\ benefits\ for\ each\ worker|kizomba\ allowance\ benefit\ for\ employee|kizomba\ allowance\ benefits\ for\ employee|kizomba\ allowance\ benefit\ for\ worker|kizomba\ allowance\ benefits\ for\ worker|kizomba\ allowance\ benefit\ for\ all\ the\ staff|kizomba\ allowance\ benefits\ for\ all\ the\ staff|kizomba\ allowance\ benefit\ for\ all\ the\ employees|kizomba\ allowance\ benefits\ for\ all\ the\ employees|kizomba\ allowance\ benefit\ perks|kizomba\ allowance\ benefits\ perks|kizomba\ allowance\ benefit\ weekly|kizomba\ allowance\ benefits\ weekly|kizomba\ allowance\ benefit\ \$700|kizomba\ allowance\ benefits\ \$700|kizomba\ allowance\ benefit\ \$500|kizomba\ allowance\ benefits\ \$500|kizomba\ allowance\ benefit\ worth\ \$950|kizomba\ allowance\ benefits\ worth\ \$950|kizomba\ allowance\ benefit\ worth\ \$700|kizomba\ allowance\ benefits\ worth\ \$700|kizomba\ allowance\ benefit\ up\ to\ \$700|kizomba\ allowance\ benefits\ up\ to\ \$700|kizomba\ allowance\ benefit\ for\ sons|kizomba\ allowance\ benefits\ for\ sons|kizomba\ allowance\ benefit\ for\ daughters|kizomba\ allowance\ benefits\ for\ daughters|kizomba\ allowance\ benefit\ for\ siblings|kizomba\ allowance\ benefits\ for\ siblings|kizomba\ allowance\ benefit\ for\ brothers|kizomba\ allowance\ benefits\ for\ brothers|kizomba\ allowance\ benefit\ for\ sisters|kizomba\ allowance\ benefits\ for\ sisters|kizomba\ allowance\ benefit\ for\ husbands|kizomba\ allowance\ benefits\ for\ husbands|kizomba\ allowance\ benefit\ for\ wives|kizomba\ allowance\ benefits\ for\ wives|kizomba\ allowance\ benefit\ for\ grandchildren|kizomba\ allowance\ benefits\ for\ grandchildren|kizomba\ allowance\ benefit\ for\ nieces|kizomba\ allowance\ benefits\ for\ nieces|kizomba\ allowance\ benefit\ for\ nephews|kizomba\ allowance\ benefits\ for\ nephews|kizomba\ allowance\ benefit\ for\ uncles|kizomba\ allowance\ benefits\ for\ uncles|kizomba\ allowance\ benefit\ for\ aunts|kizomba\ allowance\ benefits\ for\ aunts|kizomba\ allowance\ benefit\ for\ cousins|kizomba\ allowance\ benefits\ for\ cousins|kizomba\ allowance\ benefit\ wallet|kizomba\ allowance\ benefits\ wallet|kizomba\ allowance\ benefit\ gift|kizomba\ allowance\ benefits\ gift|kizomba\ allowance\ benefit\ coupon|kizomba\ allowance\ benefits\ coupon|kizomba\ allowance\ benefit\ deal|kizomba\ allowance\ benefits\ deal|kizomba\ allowance\ benefit\ credit\ card|kizomba\ allowance\ benefits\ credit\ card|kizomba\ allowance\ benefit\ gift\ card|kizomba\ allowance\ benefits\ gift\ card|kizomba\ allowance\ benefit\ \$2000|kizomba\ allowance\ benefits\ \$2000|kizomba\ allowance\ benefit\ worth\ \$2000|kizomba\ allowance\ benefits\ worth\ \$2000|kizomba\ allowance\ benefit\ up\ to\ \$2000|kizomba\ allowance\ benefits\ up\ to\ \$2000|kizomba\ allowance\ benefit\ \$325|kizomba\ allowance\ benefits\ \$325|kizomba\ allowance\ benefit\ \$375|kizomba\ allowance\ benefits\ \$375|kizomba\ allowance\ benefit…|kizomba\ allowance\ benefits…|kizomba\ allowance\ benefit\ …|kizomba\ allowance\ benefits\ …|kizomba\ allowance\ benefit\-|kizomba\ allowance\ benefits\-|kizomba\ allowance\ benefit\ \-|kizomba\ allowance\ benefits\ \-|kizomba\ allowance\ benefit–|kizomba\ allowance\ benefits–|kizomba\ allowance\ benefit—|kizomba\ allowance\ benefits—|kizomba\ allowance\ benefit\ wallet\ for\ employees|kizomba\ allowance\ benefits\ wallet\ for\ employees|kizomba\ allowance\ benefit\ wallet\ for\ staff|kizomba\ allowance\ benefits\ wallet\ for\ staff|kizomba\ allowance\ benefit\ for\ in\-laws|kizomba\ allowance\ benefits\ for\ in\-laws|kizomba\ allowance\ benefit\ for\ stepchildren|kizomba\ allowance\ benefits\ for\ stepchildren|kizomba\ allowance\ benefit\ for\ stepkids|kizomba\ allowance\ benefits\ for\ stepkids|kizomba\ allowance\ benefit\ for\ foster\ children|kizomba\ allowance\ benefits\ for\ foster\ children|kizomba\ allowance\ benefit\ for\ adopted\ children|kizomba\ allowance\ benefits\ for\ adopted\ children|kizomba\ allowance\ benefit\ for\ godchildren|kizomba\ allowance\ benefits\ for\ godchildren|kizomba\ allowance\ benefit\ for\ grandsons|kizomba\ allowance\ benefits\ for\ grandsons|kizomba\ allowance\ benefit\ for\ granddaughters|kizomba\ allowance\ benefits\ for\ granddaughters|kizomba\ allowance\ benefit\ for\ great\-grandchildren|kizomba\ allowance\ benefits\ for\ great\-grandchildren|kizomba\ allowance\ benefit\ for\ parents\-in\-law|kizomba\ allowance\ benefits\ for\ parents\-in\-law|kizomba\ allowance\ benefit\ for\ mothers\-in\-law|kizomba\ allowance\ benefits\ for\ mothers\-in\-law|kizomba\ allowance\ benefit\ for\ fathers\-in\-law|kizomba\ allowance\ benefits\ for\ fathers\-in\-law|kizomba\ allowance\ benefit\ for\ sisters\-in\-law|kizomba\ allowance\ benefits\ for\ sisters\-in\-law|kizomba\ allowance\ benefit\ for\ brothers\-in\-law|kizomba\ allowance\ benefits\ for\ brothers\-in\-law|kizomba\ allowance\ benefit\ check|kizomba\ allowance\ benefits\ check|kizomba\ allowance\ benefit\ payout|kizomba\ allowance\ benefits\ payout|kizomba\ allowance\ benefit\ app|kizomba\ allowance\ benefits\ app|kizomba\ allowance\ benefit\ portal|kizomba\ allowance\ benefits\ portal|kizomba\ allowance\ benefit\ account|kizomba\ allowance\ benefits\ account|kizomba\ allowance\ benefit\ balance|kizomba\ allowance\ benefits\ balance|kizomba\ allowance\ benefit\ \$2500|kizomba\ allowance\ benefits\ \$2500|kizomba\ allowance\ benefit\ worth\ \$2500|kizomba\ allowance\ benefits\ worth\ \$2500|kizomba\ allowance\ benefit\ up\ to\ \$2500|kizomba\ allowance\ benefits\ up\ to\ \$2500|kizomba\ allowance\ benefit\ \$100|kizomba\ allowance\ benefits\ \$100|kizomba\ allowance\ benefit\ \$425|kizomba\ allowance\ benefits\ \$425|kizomba\ allowance\ benefit\ \$475|kizomba\ allowance\ benefits\ \$475|kizomba\ allowance\ benefit\ each\ month|kizomba\ allowance\ benefits\ each\ month|kizomba\ allowance\ benefit\ every\ month|kizomba\ allowance\ benefits\ every\ month|kizomba\ allowance\ benefit\ each\ year|kizomba\ allowance\ benefits\ each\ year|kizomba\ allowance\ benefit\ every\ year|kizomba\ allowance\ benefits\ every\ year|kizomba\ allowance\ benefit\ each\ week|kizomba\ allowance\ benefits\ each\ week|kizomba\ allowance\ benefit\ every\ week|kizomba\ allowance\ benefits\ every\ week|kizomba\ allowance\ benefit\ each\ day|kizomba\ allowance\ benefits\ each\ day|kizomba\ allowance\ benefit\ every\ day|kizomba\ allowance\ benefits\ every\ day|kizomba\ allowance\ benefit\ per\ week|kizomba\ allowance\ benefits\ per\ week|kizomba\ allowance\ benefit\ per\ day|kizomba\ allowance\ benefits\ per\ day|kizomba\ allowance\ benefit;|kizomba\ allowance\ benefits;|kizomba\ allowance\ benefit,|kizomba\ allowance\ benefits,|kizomba\ allowance\ benefit\ check\ for\ employees|kizomba\ allowance\ benefits\ check\ for\ employees|kizomba\ allowance\ benefit\ account\ for\ staff|kizomba\ allowance\ benefits\ account\ for\ staff|free\ kizomba\ allowance\ benefits\ for\ all\ staff|free\ kizomba\ allowance\ benefit\ for\ all\ employees|free\ kizomba\ allowance\ benefits\ for\ all\ employees|free\ kizomba\ allowance\ benefits\ for\ team|free\ kizomba\ allowance\ benefit\ for\ volunteers|free\ kizomba\ allowance\ benefits\ for\ volunteers|free\ kizomba\ allowance\ benefit\ for\ workers|free\ kizomba\ allowance\ benefits\ for\ workers|free\ kizomba\ allowance\ benefit\ for\ everyone|free\ kizomba\ allowance\ benefits\ for\ everyone|free\ kizomba\ allowance\ benefit\ for\ team\ members|free\ kizomba\ allowance\ benefits\ for\ team\ members|free\ kizomba\ allowance\ benefit\ for\ colleagues|free\ kizomba\ allowance\ benefits\ for\ colleagues|includes\ kizomba\ allowance\ benefit\ for\ staff|includes\ kizomba\ allowance\ benefits\ for\ staff|includes\ kizomba\ allowance\ benefit\ for\ employees|includes\ kizomba\ allowance\ benefits\ for\ employees|includes\ kizomba\ allowance\ benefit\ for\ all\ staff|includes\ kizomba\ allowance\ benefits\ for\ all\ staff|includes\ kizomba\ allowance\ benefit\ for\ all\ employees|includes\ kizomba\ allowance\ benefits\ for\ all\ employees|includes\ kizomba\ allowance\ benefit\ for\ team|includes\ kizomba\ allowance\ benefits\ for\ team|includes\ kizomba\ allowance\ benefit\ for\ volunteers|includes\ kizomba\ allowance\ benefits\ for\ volunteers|includes\ kizomba\ allowance\ benefit\ for\ workers|includes\ kizomba\ allowance\ benefits\ for\ workers|includes\ kizomba\ allowance\ benefit\ for\ everyone|includes\ kizomba\ allowance\ benefits\ for\ everyone|includes\ kizomba\ allowance\ benefit\ for\ team\ members|includes\ kizomba\ allowance\ benefits\ for\ team\ members|includes\ kizomba\ allowance\ benefit\ for\ colleagues|includes\ kizomba\ allowance\ benefits\ for\ colleagues|with\ kizomba\ allowance\ benefit\ for\ staff|with\ kizomba\ allowance\ benefits\ for\ staff|with\ kizomba\ allowance\ benefit\ for\ employees|with\ kizomba\ allowance\ benefits\ for\ employees|with\ kizomba\ allowance\ benefit\ for\ all\ staff|with\ kizomba\ allowance\ benefits\ for\ all\ staff|with\ kizomba\ allowance\ benefit\ for\ all\ employees|with\ kizomba\ allowance\ benefits\ for\ all\ employees|with\ kizomba\ allowance\ benefit\ for\ team|with\ kizomba\ allowance\ benefits\ for\ team|with\ kizomba\ allowance\ benefit\ for\ volunteers|with\ kizomba\ allowance\ benefits\ for\ volunteers|with\ kizomba\ allowance\ benefit\ for\ workers|with\ kizomba\ allowance\ benefits\ for\ workers|with\ kizomba\ allowance\ benefit\ for\ everyone|with\ kizomba\ allowance\ benefits\ for\ everyone|with\ kizomba\ allowance\ benefit\ for\ team\ members|with\ kizomba\ allowance\ benefits\ for\ team\ members|with\ kizomba\ allowance\ benefit\ for\ colleagues|with\ kizomba\ allowance\ benefits\ for\ colleagues|our\ kizomba\ allowance\ benefits\ for\ employees|our\ kizomba\ allowance\ benefit\ for\ all\ staff|our\ kizomba\ allowance\ benefits\ for\ all\ staff|our\ kizomba\ allowance\ benefit\ for\ all\ employees|our\ kizomba\ allowance\ benefits\ for\ all\ employees|our\ kizomba\ allowance\ benefits\ for\ team|our\ kizomba\ allowance\ benefit\ for\ volunteers|our\ kizomba\ allowance\ benefits\ for\ volunteers|our\ kizomba\ allowance\ benefit\ for\ workers|our\ kizomba\ allowance\ benefits\ for\ workers|our\ kizomba\ allowance\ benefit\ for\ everyone|our\ kizomba\ allowance\ benefits\ for\ everyone|our\ kizomba\ allowance\ benefit\ for\ team\ members|our\ kizomba\ allowance\ benefits\ for\ team\ members|our\ kizomba\ allowance\ benefit\ for\ colleagues|our\ kizomba\ allowance\ benefits\ for\ colleagues|your\ kizomba\ allowance\ benefits\ for\ staff|your\ kizomba\ allowance\ benefit\ for\ employees|your\ kizomba\ allowance\ benefits\ for\ employees|your\ kizomba\ allowance\ benefit\ for\ all\ staff|your\ kizomba\ allowance\ benefits\ for\ all\ staff|your\ kizomba\ allowance\ benefit\ for\ all\ employees|your\ kizomba\ allowance\ benefits\ for\ all\ employees|your\ kizomba\ allowance\ benefit\ for\ team|your\ kizomba\ allowance\ benefits\ for\ team|your\ kizomba\ allowance\ benefit\ for\ volunteers|your\ kizomba\ allowance\ benefits\ for\ volunteers|your\ kizomba\ allowance\ benefit\ for\ workers|your\ kizomba\ allowance\ benefits\ for\ workers|your\ kizomba\ allowance\ benefit\ for\ everyone|your\ kizomba\ allowance\ benefits\ for\ everyone|your\ kizomba\ allowance\ benefit\ for\ team\ members|your\ kizomba\ allowance\ benefits\ for\ team\ members|your\ kizomba\ allowance\ benefit\ for\ colleagues|your\ kizomba\ allowance\ benefits\ for\ colleagues|kizomba\ allowance\ benefit\ for\ widows|kizomba\ allowance\ benefits\ for\ widows|kizomba\ allowance\ benefit\ for\ widowers|kizomba\ allowance\ benefits\ for\ widowers|kizomba\ allowance\ benefit\ for\ orphans|kizomba\ allowance\ benefits\ for\ orphans|kizomba\ allowance\ benefit\ for\ foster\ parents|kizomba\ allowance\ benefits\ for\ foster\ parents|kizomba\ allowance\ benefit\ for\ single\ parents|kizomba\ allowance\ benefits\ for\ single\ parents|kizomba\ allowance\ benefit\ for\ new\ parents|kizomba\ allowance\ benefits\ for\ new\ parents|kizomba\ allowance\ benefit\ for\ expecting\ mothers|kizomba\ allowance\ benefits\ for\ expecting\ mothers|kizomba\ allowance\ benefit\ for\ pregnant\ women|kizomba\ allowance\ benefits\ for\ pregnant\ women|kizomba\ allowance\ benefit\ helpline|kizomba\ allowance\ benefits\ helpline|kizomba\ allowance\ benefit\ hotline|kizomba\ allowance\ benefits\ hotline|kizomba\ allowance\ benefit\ center|kizomba\ allowance\ benefits\ center|kizomba\ allowance\ benefit\ centre|kizomba\ allowance\ benefits\ centre|kizomba\ allowance\ benefit\ office|kizomba\ allowance\ benefits\ office|kizomba\ allowance\ benefit\ desk|kizomba\ allowance\ benefits\ desk|kizomba\ allowance\ benefit\ line|kizomba\ allowance\ benefits\ line|kizomba\ allowance\ benefit\ \$3000|kizomba\ allowance\ benefits\ \$3000|kizomba\ allowance\ benefit\ worth\ \$3000|kizomba\ allowance\ benefits\ worth\ \$3000|kizomba\ allowance\ benefit\ up\ to\ \$3000|kizomba\ allowance\ benefits\ up\ to\ \$3000|kizomba\ allowance\ benefit\ \$525|kizomba\ allowance\ benefits\ \$525|kizomba\ allowance\ benefit\ \$575|kizomba\ allowance\ benefits\ \$575|kizomba\ allowance\ benefit\ twice\ a\ month|kizomba\ allowance\ benefits\ twice\ a\ month|kizomba\ allowance\ benefit\ twice\ a\ year|kizomba\ allowance\ benefits\ twice\ a\ year|kizomba\ allowance\ benefit\ once\ a\ month|kizomba\ allowance\ benefits\ once\ a\ month|kizomba\ allowance\ benefit\ once\ a\ year|kizomba\ allowance\ benefits\ once\ a\ year|kizomba\ allowance\ benefit\.\.|kizomba\ allowance\ benefits\.\.|free\ kizomba\-allowance\ benefit|free\ kizomba\-allowance\ benefits|includes\ kizomba\-allowance\ benefit|includes\ kizomba\-allowance\ benefits|with\ kizomba\-allowance\ benefit|with\ kizomba\-allowance\ benefits|our\ kizomba\-allowance\ benefit|our\ kizomba\-allowance\ benefits|your\ kizomba\-allowance\ benefit|your\ kizomba\-allowance\ benefits|a\ kizomba\-allowance\ benefits|the\ kizomba\-allowance\ benefit|monthly\ kizomba\-allowance\ benefit|monthly\ kizomba\-allowance\ benefits|annual\ kizomba\-allowance\ benefit|annual\ kizomba\-allowance\ benefits|generous\ kizomba\-allowance\ benefit|generous\ kizomba\-allowance\ benefits|paid\ kizomba\-allowance\ benefit|paid\ kizomba\-allowance\ benefits|kizomba\-allowance\ benefits\ for\ employees|kizomba\-allowance\ benefits\ for\ all\ staff|kizomba\-allowance\ benefits\ for\ all\ employees|kizomba\-allowance\ benefits\ for\ team|kizomba\-allowance\ benefit\ for\ volunteers|kizomba\-allowance\ benefits\ for\ volunteers|kizomba\-allowance\ benefit\ for\ workers|kizomba\-allowance\ benefits\ for\ workers|kizomba\-allowance\ benefit\ for\ everyone|kizomba\-allowance\ benefits\ for\ everyone|kizomba\-allowance\ benefit\ for\ team\ members|kizomba\-allowance\ benefits\ for\ team\ members|kizomba\-allowance\ benefit\ for\ colleagues|kizomba\-allowance\ benefits\ for\ colleagues|kizomba\-allowance\ benefit\ for\ contractors|kizomba\-allowance\ benefits\ for\ contractors|kizomba\-allowance\ benefit\ for\ interns|kizomba\-allowance\ benefits\ for\ interns|kizomba\-allowance\ benefit\ package|kizomba\-allowance\ benefits\ package|kizomba\-allowance\ benefit\ scheme|kizomba\-allowance\ benefits\ scheme|kizomba\-allowance\ benefit\ policy|kizomba\-allowance\ benefits\ policy|kizomba\-allowance\ benefit\ perk|kizomba\-allowance\ benefits\ perk|kizomba\-allowance\ benefit\ options|kizomba\-allowance\ benefits\ options|kizomba\ allowance\ benefit\ \$3500|kizomba\ allowance\ benefits\ \$3500|kizomba\ allowance\ benefit\ worth\ \$3500|kizomba\ allowance\ benefits\ worth\ \$3500|kizomba\ allowance\ benefit\ up\ to\ \$3500|kizomba\ allowance\ benefits\ up\ to\ \$3500|kizomba\ allowance\ benefit\ \$625|kizomba\ allowance\ benefits\ \$625|kizomba\ allowance\ benefit\ \$675|kizomba\ allowance\ benefits\ \$675|kizomba\ allowance\ benefit\ for\ stepparents|kizomba\ allowance\ benefits\ for\ stepparents|kizomba\ allowance\ benefit\ for\ stepmothers|kizomba\ allowance\ benefits\ for\ stepmothers|kizomba\ allowance\ benefit\ for\ stepfathers|kizomba\ allowance\ benefits\ for\ stepfathers|kizomba\ allowance\ benefit\ for\ godparents|kizomba\ allowance\ benefits\ for\ godparents|kizomba\ allowance\ benefit\ for\ godmothers|kizomba\ allowance\ benefits\ for\ godmothers|kizomba\ allowance\ benefit\ for\ godfathers|kizomba\ allowance\ benefits\ for\ godfathers|kizomba\ allowance\ benefit\ for\ boyfriends|kizomba\ allowance\ benefits\ for\ boyfriends|kizomba\ allowance\ benefit\ for\ girlfriends|kizomba\ allowance\ benefits\ for\ girlfriends|kizomba\ allowance\ benefit\ marketplace|kizomba\ allowance\ benefits\ marketplace|kizomba\ allowance\ benefit\ store|kizomba\ allowance\ benefits\ store|kizomba\ allowance\ benefit\ shop|kizomba\ allowance\ benefits\ shop|kizomba\ allowance\ benefit\ catalog|kizomba\ allowance\ benefits\ catalog|kizomba\ allowance\ benefit\ catalogue|kizomba\ allowance\ benefits\ catalogue|kizomba\ allowance\ benefit\ directory|kizomba\ allowance\ benefits\ directory|kizomba\ allowance\ benefit\ guide|kizomba\ allowance\ benefits\ guide|kizomba\ allowance\ benefit\ handbook|kizomba\ allowance\ benefits\ handbook|kizomba\ allowance\ benefit\ every\ other\ month|kizomba\ allowance\ benefits\ every\ other\ month|kizomba\ allowance\ benefit\ every\ other\ year|kizomba\ allowance\ benefits\ every\ other\ year|kizomba\ allowance\ benefit\ every\ other\ week|kizomba\ allowance\ benefits\ every\ other\ week|kizomba\ allowance\ benefit\ twice\ weekly|kizomba\ allowance\ benefits\ twice\ weekly|kizomba\ allowance\ benefit\ twice\ monthly|kizomba\ allowance\ benefits\ twice\ monthly|kizomba\ allowance\ benefit\ twice\ yearly|kizomba\ allowance\ benefits\ twice\ yearly|kizomba\ allowance\ benefit\ once\ weekly|kizomba\ allowance\ benefits\ once\ weekly|kizomba\ allowance\ benefits\.\.\.|"kizomba\ allowance\ benefit"|"kizomba\ allowance\ benefits"|'kizomba\ allowance\ benefit'|'kizomba\ allowance\ benefits'|“kizomba\ allowance\ benefit”|“kizomba\ allowance\ benefits”|‘kizomba\ allowance\ benefit’|‘kizomba\ allowance\ benefits’|\[kizomba\ allowance\ benefit\]|\[kizomba\ allowance\ benefits\]|\{kizomba\ allowance\ benefit\}|\{kizomba\ allowance\ benefits\}|«kizomba\ allowance\ benefit»|«kizomba\ allowance\ benefits»|\(kizomba\ allowance\ benefit|\(kizomba\ allowance\ benefits|\[kizomba\ allowance\ benefit|\[kizomba\ allowance\ benefits|kizomba​\ allowance\ benefit|kizomba​\ allowance\ benefits|kizomba\ allowance\ bene​fit|kizomba\ allowance\ bene​fits|kizomba‌\ allowance\ benefit|kizomba‌\ allowance\ benefits|kizomba\ allowance\ bene‌fit|kizomba\ allowance\ bene‌fits|kizomba‍\ allowance\ benefit|kizomba‍\ allowance\ benefits|kizomba\ allowance\ bene‍fit|kizomba\ allowance\ bene‍fits|kizomba­\ allowance\ benefit|kizomba­\ allowance\ benefits|kizomba\ allowance\ bene­fit|kizomba\ allowance\ bene­fits|kizomba⁠\ allowance\ benefit|kizomba⁠\ allowance\ benefits|kizomba\ allowance\ bene⁠fit|kizomba\ allowance\ bene⁠fits|kizomba﻿\ allowance\ benefit|kizomba﻿\ allowance\ benefits|kizomba\ allowance\ bene﻿fit|kizomba\ allowance\ bene﻿fits|kizomba\ allowance\ benefit\ \&\ perks|kizomba\ allowance\ benefits\ \&\ perks|kizomba\ allowance\ benefit\ \+\ perks|kizomba\ allowance\ benefits\ \+\ perks|kizomba\ allowance\ benefit\ \&\ benefits|kizomba\ allowance\ benefits\ \&\ benefits|kizomba\ allowance\ benefit\ \+\ benefits|kizomba\ allowance\ benefits\ \+\ benefits|kizomba\ allowance\ benefit\ \&\ extras|kizomba\ allowance\ benefits\ \&\ extras|kizomba\ allowance\ benefit\ \+\ extras|kizomba\ allowance\ benefits\ \+\ extras|plus\ kizomba\ allowance\ benefit|plus\ kizomba\ allowance\ benefits|plus\ kizomba\ allowance\ benefit\ program|plus\ kizomba\ allowance\ benefits\ program|also\ kizomba\ allowance\ benefit|also\ kizomba\ allowance\ benefits|also\ kizomba\ allowance\ benefit\ program|also\ kizomba\ allowance\ benefits\ program|our\ kizomba\ allowance\ benefit\ scheme|our\ kizomba\ allowance\ benefits\ scheme|our\ kizomba\ allowance\ benefit\ perk|our\ kizomba\ allowance\ benefits\ perk|your\ kizomba\ allowance\ benefits\ program|your\ kizomba\ allowance\ benefits\ plan|your\ kizomba\ allowance\ benefit\ package|your\ kizomba\ allowance\ benefits\ package|your\ kizomba\ allowance\ benefit\ scheme|your\ kizomba\ allowance\ benefits\ scheme|your\ kizomba\ allowance\ benefit\ perk|your\ kizomba\ allowance\ benefits\ perk|the\ kizomba\ allowance\ benefits\ program|the\ kizomba\ allowance\ benefits\ scheme|the\ kizomba\ allowance\ benefits\ perk|a\ kizomba\ allowance\ benefits\ scheme|a\ kizomba\ allowance\ benefits\ perk|free\ kizomba\ allowance\ benefit\ package|free\ kizomba\ allowance\ benefits\ package|free\ kizomba\ allowance\ benefit\ scheme|free\ kizomba\ allowance\ benefits\ scheme|free\ kizomba\ allowance\ benefit\ perk|free\ kizomba\ allowance\ benefits\ perk|staff\ kizomba\ allowance\ benefits\ program|staff\ kizomba\ allowance\ benefit\ plan|staff\ kizomba\ allowance\ benefits\ plan|staff\ kizomba\ allowance\ benefit\ package|staff\ kizomba\ allowance\ benefits\ package|staff\ kizomba\ allowance\ benefit\ scheme|staff\ kizomba\ allowance\ benefits\ scheme|staff\ kizomba\ allowance\ benefit\ perk|staff\ kizomba\ allowance\ benefits\ perk|employee\ kizomba\ allowance\ benefits\ plan|employee\ kizomba\ allowance\ benefit\ package|employee\ kizomba\ allowance\ benefits\ package|employee\ kizomba\ allowance\ benefit\ scheme|employee\ kizomba\ allowance\ benefits\ scheme|employee\ kizomba\ allowance\ benefit\ perk|employee\ kizomba\ allowance\ benefits\ perk|monthly\ kizomba\ allowance\ benefit\ scheme|monthly\ kizomba\ allowance\ benefits\ scheme|monthly\ kizomba\ allowance\ benefit\ perk|monthly\ kizomba\ allowance\ benefits\ perk|annual\ kizomba\ allowance\ benefits\ program|annual\ kizomba\ allowance\ benefits\ plan|annual\ kizomba\ allowance\ benefits\ package|annual\ kizomba\ allowance\ benefit\ scheme|annual\ kizomba\ allowance\ benefits\ scheme|annual\ kizomba\ allowance\ benefit\ perk|annual\ kizomba\ allowance\ benefits\ perk|generous\ kizomba\ allowance\ benefits\ plan|generous\ kizomba\ allowance\ benefits\ package|generous\ kizomba\ allowance\ benefit\ scheme|generous\ kizomba\ allowance\ benefits\ scheme|generous\ kizomba\ allowance\ benefit\ perk|generous\ kizomba\ allowance\ benefits\ perk|paid\ kizomba\ allowance\ benefit\ program|paid\ kizomba\ allowance\ benefits\ program|paid\ kizomba\ allowance\ benefit\ plan|paid\ kizomba\ allowance\ benefits\ plan|paid\ kizomba\ allowance\ benefit\ package|paid\ kizomba\ allowance\ benefits\ package|paid\ kizomba\ allowance\ benefit\ scheme|paid\ kizomba\ allowance\ benefits\ scheme|paid\ kizomba\ allowance\ benefit\ perk|paid\ kizomba\ allowance\ benefits\ perk|includes\ kizomba\ allowance\ benefit\ program|includes\ kizomba\ allowance\ benefits\ program|includes\ kizomba\ allowance\ benefit\ plan|includes\ kizomba\ allowance\ benefits\ plan|includes\ kizomba\ allowance\ benefit\ package|includes\ kizomba\ allowance\ benefits\ package|includes\ kizomba\ allowance\ benefit\ scheme|includes\ kizomba\ allowance\ benefits\ scheme|includes\ kizomba\ allowance\ benefit\ perk|includes\ kizomba\ allowance\ benefits\ perk|with\ kizomba\ allowance\ benefit\ program|with\ kizomba\ allowance\ benefits\ program|with\ kizomba\ allowance\ benefit\ plan|with\ kizomba\ allowance\ benefits\ plan|with\ kizomba\ allowance\ benefit\ package|with\ kizomba\ allowance\ benefits\ package|with\ kizomba\ allowance\ benefit\ scheme|with\ kizomba\ allowance\ benefits\ scheme|with\ kizomba\ allowance\ benefit\ perk|with\ kizomba\ allowance\ benefits\ perk|kizomba\ allowance\ benefit\ for\ fiances|kizomba\ allowance\ benefits\ for\ fiances|kizomba\ allowance\ benefit\ for\ fiancees|kizomba\ allowance\ benefits\ for\ fiancees|kizomba\ allowance\ benefit\ for\ roommates|kizomba\ allowance\ benefits\ for\ roommates|kizomba\ allowance\ benefit\ for\ housemates|kizomba\ allowance\ benefits\ for\ housemates|kizomba\ allowance\ benefit\ for\ neighbors|kizomba\ allowance\ benefits\ for\ neighbors|kizomba\ allowance\ benefit\ for\ neighbours|kizomba\ allowance\ benefits\ for\ neighbours|kizomba\ allowance\ benefit\ for\ guests|kizomba\ allowance\ benefits\ for\ guests|kizomba\ allowance\ benefit\ for\ visitors|kizomba\ allowance\ benefits\ for\ visitors|kizomba\ allowance\ benefit\ lounge|kizomba\ allowance\ benefits\ lounge|kizomba\ allowance\ benefit\ room|kizomba\ allowance\ benefits\ room|kizomba\ allowance\ benefit\ space|kizomba\ allowance\ benefits\ space|kizomba\ allowance\ benefit\ area|kizomba\ allowance\ benefits\ area|kizomba\ allowance\ benefit\ zone|kizomba\ allowance\ benefits\ zone|kizomba\ allowance\ benefit\ corner|kizomba\ allowance\ benefits\ corner|kizomba\ allowance\ benefit\ hub|kizomba\ allowance\ benefits\ hub|kizomba\ allowance\ benefit\ club|kizomba\ allowance\ benefits\ club|kizomba\ allowance\ benefit\ \$4000|kizomba\ allowance\ benefits\ \$4000|kizomba\ allowance\ benefit\ worth\ \$4000|kizomba\ allowance\ benefits\ worth\ \$4000|kizomba\ allowance\ benefit\ up\ to\ \$4000|kizomba\ allowance\ benefits\ up\ to\ \$4000|kizomba\ allowance\ benefit\ \$725|kizomba\ allowance\ benefits\ \$725|kizomba\ allowance\ benefit\ \$775|kizomba\ allowance\ benefits\ \$775|kizomba\ allowance\ benefit\ every\ fortnight|kizomba\ allowance\ benefits\ every\ fortnight|kizomba\ allowance\ benefit\ fortnightly|kizomba\ allowance\ benefits\ fortnightly|kizomba\ allowance\ benefit\ biweekly|kizomba\ allowance\ benefits\ biweekly|kizomba\ allowance\ benefit\ every\ two\ weeks|kizomba\ allowance\ benefits\ every\ two\ weeks|kizomba\ allowance\ benefit\ every\ two\ months|kizomba\ allowance\ benefits\ every\ two\ months|kizomba\ allowance\ benefit\~|kizomba\ allowance\ benefits\~|kizomba\ allowance\ benefit\*|kizomba\ allowance\ benefits\*|kizomba\ allowance\ benefit\ for\ landlords|kizomba\ allowance\ benefits\ for\ landlords|kizomba\ allowance\ benefit\ for\ landladies|kizomba\ allowance\ benefits\ for\ landladies|kizomba\ allowance\ benefit\ for\ tenants|kizomba\ allowance\ benefits\ for\ tenants|kizomba\ allowance\ benefit\ for\ renters|kizomba\ allowance\ benefits\ for\ renters|kizomba\ allowance\ benefit\ for\ homeowners|kizomba\ allowance\ benefits\ for\ homeowners|kizomba\ allowance\ benefit\ for\ residents|kizomba\ allowance\ benefits\ for\ residents|kizomba\ allowance\ benefit\ for\ occupants|kizomba\ allowance\ benefits\ for\ occupants|kizomba\ allowance\ benefit\ for\ dwellers|kizomba\ allowance\ benefits\ for\ dwellers|kizomba\ allowance\ benefit\ for\ lodgers|kizomba\ allowance\ benefits\ for\ lodgers|kizomba\ allowance\ benefit\ for\ boarders|kizomba\ allowance\ benefits\ for\ boarders|kizomba\ allowance\ benefit\ arena|kizomba\ allowance\ benefits\ arena|kizomba\ allowance\ benefit\ stadium|kizomba\ allowance\ benefits\ stadium|kizomba\ allowance\ benefit\ venue|kizomba\ allowance\ benefits\ venue|kizomba\ allowance\ benefit\ campus|kizomba\ allowance\ benefits\ campus|kizomba\ allowance\ benefit\ facility|kizomba\ allowance\ benefits\ facility|kizomba\ allowance\ benefit\ complex|kizomba\ allowance\ benefits\ complex|kizomba\ allowance\ benefit\ pavilion|kizomba\ allowance\ benefits\ pavilion|kizomba\ allowance\ benefit\ terrace|kizomba\ allowance\ benefits\ terrace|kizomba\ allowance\ benefit\ balcony|kizomba\ allowance\ benefits\ balcony|kizomba\ allowance\ benefit\ deck|kizomba\ allowance\ benefits\ deck|kizomba\ allowance\ benefit\ patio|kizomba\ allowance\ benefits\ patio|kizomba\ allowance\ benefit\ \$4500|kizomba\ allowance\ benefits\ \$4500|kizomba\ allowance\ benefit\ worth\ \$4500|kizomba\ allowance\ benefits\ worth\ \$4500|kizomba\ allowance\ benefit\ up\ to\ \$4500|kizomba\ allowance\ benefits\ up\ to\ \$4500|kizomba\ allowance\ benefit\ \$825|kizomba\ allowance\ benefits\ \$825|kizomba\ allowance\ benefit\ \$875|kizomba\ allowance\ benefits\ \$875|kizomba\ allowance\ benefit\ each\ quarter|kizomba\ allowance\ benefits\ each\ quarter|kizomba\ allowance\ benefit\ per\ quarter|kizomba\ allowance\ benefits\ per\ quarter|kizomba\ allowance\ benefit\ every\ semester|kizomba\ allowance\ benefits\ every\ semester|kizomba\ allowance\ benefit\ each\ semester|kizomba\ allowance\ benefits\ each\ semester|kizomba\ allowance\ benefit\ per\ semester|kizomba\ allowance\ benefits\ per\ semester|kizomba\ allowance\ benefit\ every\ trimester|kizomba\ allowance\ benefits\ every\ trimester|kizomba\ allowance\ benefit\^|kizomba\ allowance\ benefits\^|kizomba\ allowance\ benefit\#|kizomba\ allowance\ benefits\#|kizomba\ allowance\ benefit@|kizomba\ allowance\ benefits@|•kizomba\ allowance\ benefit|•kizomba\ allowance\ benefits|\*\ kizomba\ allowance\ benefit|\*\ kizomba\ allowance\ benefits|>\ kizomba\ allowance\ benefit|>\ kizomba\ allowance\ benefits|—\ kizomba\ allowance\ benefit|—\ kizomba\ allowance\ benefits|–\ kizomba\ allowance\ benefit|–\ kizomba\ allowance\ benefits|enjoy\ kizomba\ allowance\ benefit|enjoy\ kizomba\ allowance\ benefits|enjoy\ kizomba\ allowance\ benefit\ program|enjoy\ kizomba\ allowance\ benefits\ program|get\ kizomba\ allowance\ benefit|get\ kizomba\ allowance\ benefits|get\ kizomba\ allowance\ benefit\ program|get\ kizomba\ allowance\ benefits\ program|receive\ kizomba\ allowance\ benefit|receive\ kizomba\ allowance\ benefits|receive\ kizomba\ allowance\ benefit\ program|receive\ kizomba\ allowance\ benefits\ program|offering\ kizomba\ allowance\ benefit|offering\ kizomba\ allowance\ benefits|offering\ kizomba\ allowance\ benefit\ program|offering\ kizomba\ allowance\ benefits\ program|providing\ kizomba\ allowance\ benefit|providing\ kizomba\ allowance\ benefits|providing\ kizomba\ allowance\ benefit\ program|providing\ kizomba\ allowance\ benefits\ program|featuring\ kizomba\ allowance\ benefit|featuring\ kizomba\ allowance\ benefits|featuring\ kizomba\ allowance\ benefit\ program|featuring\ kizomba\ allowance\ benefits\ program|kizomba\ allowance\ benefit\ \&\ rewards|kizomba\ allowance\ benefits\ \&\ rewards|kizomba\ allowance\ benefit\ \+\ rewards|kizomba\ allowance\ benefits\ \+\ rewards|kizomba\ allowance\ benefit\ \&\ savings|kizomba\ allowance\ benefits\ \&\ savings|kizomba\ allowance\ benefit\ \+\ savings|kizomba\ allowance\ benefits\ \+\ savings|kizomba\ allowance\ benefit\ \&\ discounts|kizomba\ allowance\ benefits\ \&\ discounts|kizomba\ allowance\ benefit\ \+\ discounts|kizomba\ allowance\ benefits\ \+\ discounts|‹kizomba\ allowance\ benefit›|‹kizomba\ allowance\ benefits›|„kizomba\ allowance\ benefit“|„kizomba\ allowance\ benefits“|〈kizomba\ allowance\ benefit〉|〈kizomba\ allowance\ benefits〉|​kizomba\ allowance\ benefit|​kizomba\ allowance\ benefits|kizomba\ allowance\ benefit​|kizomba\ allowance\ benefits​|⁠kizomba\ allowance\ benefit|⁠kizomba\ allowance\ benefits|kizomba\ allowance\ benefit⁠|kizomba\ allowance\ benefits⁠|﻿kizomba\ allowance\ benefit|﻿kizomba\ allowance\ benefits|kizomba\ allowance\ benefit﻿|kizomba\ allowance\ benefits﻿|great\ kizomba\ allowance\ benefit|great\ kizomba\ allowance\ benefits|great\ kizomba\ allowance\ benefit\ program|discounted\ kizomba\ allowance\ benefit|discounted\ kizomba\ allowance\ benefits|discounted\ kizomba\ allowance\ benefit\ program|employer\-paid\ kizomba\ allowance\ benefit|employer\-paid\ kizomba\ allowance\ benefits|employer\-paid\ kizomba\ allowance\ benefit\ program|company\-paid\ kizomba\ allowance\ benefit|company\-paid\ kizomba\ allowance\ benefits|company\-paid\ kizomba\ allowance\ benefit\ program|exclusive\ kizomba\ allowance\ benefit|exclusive\ kizomba\ allowance\ benefits|exclusive\ kizomba\ allowance\ benefit\ program|premium\ kizomba\ allowance\ benefit|premium\ kizomba\ allowance\ benefits|premium\ kizomba\ allowance\ benefit\ program|kizomba\ allowance\ benefit\ after\ probation|kizomba\ allowance\ benefits\ after\ probation|kizomba\ allowance\ benefit\ for\ part\-time\ employees|kizomba\ allowance\ benefits\ for\ part\-time\ employees|kizomba\ allowance\ benefit\ for\ full\-time\ employees|kizomba\ allowance\ benefits\ for\ full\-time\ employees|kizomba\ allowance\ benefit\?\?|kizomba\ allowance\ benefits\?\?|kizomba\ allowance\ benefits!\?|kizomba\ allowance\ benefit\ for\ customers|kizomba\ allowance\ benefits\ for\ customers|kizomba\ allowance\ benefit\ for\ clients|kizomba\ allowance\ benefits\ for\ clients|kizomba\ allowance\ benefits\ for\ members|kizomba\ allowance\ benefit\ for\ subscribers|kizomba\ allowance\ benefits\ for\ subscribers|kizomba\ allowance\ benefit\ for\ patrons|kizomba\ allowance\ benefits\ for\ patrons|kizomba\ allowance\ benefit\ for\ shoppers|kizomba\ allowance\ benefits\ for\ shoppers|kizomba\ allowance\ benefit\ for\ buyers|kizomba\ allowance\ benefits\ for\ buyers|kizomba\ allowance\ benefit\ for\ users|kizomba\ allowance\ benefits\ for\ users|kizomba\ allowance\ benefit\ studio|kizomba\ allowance\ benefits\ studio|kizomba\ allowance\ benefit\ gymnasium|kizomba\ allowance\ benefits\ gymnasium|kizomba\ allowance\ benefit\ courtyard|kizomba\ allowance\ benefits\ courtyard|kizomba\ allowance\ benefit\ garden|kizomba\ allowance\ benefits\ garden|kizomba\ allowance\ benefit\ rooftop|kizomba\ allowance\ benefits\ rooftop|kizomba\ allowance\ benefit\ clubhouse|kizomba\ allowance\ benefits\ clubhouse|kizomba\ allowance\ benefit\ lodge|kizomba\ allowance\ benefits\ lodge|kizomba\ allowance\ benefit\ resort|kizomba\ allowance\ benefits\ resort|kizomba\ allowance\ benefit\ \$5000|kizomba\ allowance\ benefits\ \$5000|kizomba\ allowance\ benefit\ worth\ \$5000|kizomba\ allowance\ benefits\ worth\ \$5000|kizomba\ allowance\ benefit\ up\ to\ \$5000|kizomba\ allowance\ benefits\ up\ to\ \$5000|kizomba\ allowance\ benefit\ \$925|kizomba\ allowance\ benefits\ \$925|kizomba\ allowance\ benefit\ \$975|kizomba\ allowance\ benefits\ \$975|kizomba\ allowance\ benefit\ per\ annum|kizomba\ allowance\ benefits\ per\ annum|kizomba\ allowance\ benefit\ each\ trimester|kizomba\ allowance\ benefits\ each\ trimester|kizomba\ allowance\ benefit\ per\ trimester|kizomba\ allowance\ benefits\ per\ trimester|kizomba\ allowance\ benefit\ every\ academic\ year|kizomba\ allowance\ benefits\ every\ academic\ year|kizomba\ allowance\ benefit\ each\ academic\ year|kizomba\ allowance\ benefits\ each\ academic\ year|claim\ kizomba\ allowance\ benefit|claim\ kizomba\ allowance\ benefits|redeem\ kizomba\ allowance\ benefit|redeem\ kizomba\ allowance\ benefits|unlock\ kizomba\ allowance\ benefit|unlock\ kizomba\ allowance\ benefits|access\ kizomba\ allowance\ benefit|access\ kizomba\ allowance\ benefits|explore\ kizomba\ allowance\ benefit|explore\ kizomba\ allowance\ benefits|discover\ kizomba\ allowance\ benefit|discover\ kizomba\ allowance\ benefits|kizomba\ allowance\ benefit\ \&\ bonuses|kizomba\ allowance\ benefits\ \&\ bonuses|kizomba\ allowance\ benefit\ \+\ bonuses|kizomba\ allowance\ benefits\ \+\ bonuses|kizomba\ allowance\ benefit\ \&\ offers|kizomba\ allowance\ benefits\ \&\ offers|kizomba\ allowance\ benefit\ \+\ offers|kizomba\ allowance\ benefits\ \+\ offers|kizomba\ allowance\ benefit\ \&\ deals|kizomba\ allowance\ benefits\ \&\ deals|kizomba\ allowance\ benefit\ \+\ deals|kizomba\ allowance\ benefits\ \+\ deals|《kizomba\ allowance\ benefit》|《kizomba\ allowance\ benefits》|「kizomba\ allowance\ benefit」|「kizomba\ allowance\ benefits」|【kizomba\ allowance\ benefit】|【kizomba\ allowance\ benefits】|kizomba\ allowance\ benefit%|kizomba\ allowance\ benefits%|amazing\ kizomba\ allowance\ benefit|amazing\ kizomba\ allowance\ benefits|amazing\ kizomba\ allowance\ benefit\ program|wonderful\ kizomba\ allowance\ benefit|wonderful\ kizomba\ allowance\ benefits|wonderful\ kizomba\ allowance\ benefit\ program|outstanding\ kizomba\ allowance\ benefit|outstanding\ kizomba\ allowance\ benefits|outstanding\ kizomba\ allowance\ benefit\ program|exceptional\ kizomba\ allowance\ benefit|exceptional\ kizomba\ allowance\ benefits|exceptional\ kizomba\ allowance\ benefit\ program|special\ kizomba\ allowance\ benefit|special\ kizomba\ allowance\ benefits|special\ kizomba\ allowance\ benefit\ program|unique\ kizomba\ allowance\ benefit|unique\ kizomba\ allowance\ benefits|unique\ kizomba\ allowance\ benefit\ program|\$200\ kizomba\ allowance\ benefit|\$200\ kizomba\ allowance\ benefits|\$500\ kizomba\ allowance\ benefit|\$500\ kizomba\ allowance\ benefits|kizomba\ allowance\ benefit\ up\ to\ \$500|kizomba\ allowance\ benefits\ up\ to\ \$500|kizomba\ allowance\ benefit\ on\ fridays|kizomba\ allowance\ benefits\ on\ fridays|kizomba\ allowance\ benefit\ on\ weekends|kizomba\ allowance\ benefits\ on\ weekends|kizomba\ allowance\ benefit\ every\ friday|kizomba\ allowance\ benefit\ each\ friday|kizomba\ allowance\ benefit\ for\ athletes|kizomba\ allowance\ benefits\ for\ athletes|kizomba\ allowance\ benefit\ for\ players|kizomba\ allowance\ benefits\ for\ players|kizomba\ allowance\ benefit\ for\ coaches|kizomba\ allowance\ benefits\ for\ coaches|kizomba\ allowance\ benefit\ for\ referees|kizomba\ allowance\ benefits\ for\ referees|kizomba\ allowance\ benefit\ for\ spectators|kizomba\ allowance\ benefits\ for\ spectators|kizomba\ allowance\ benefit\ for\ fans|kizomba\ allowance\ benefits\ for\ fans|kizomba\ allowance\ benefit\ for\ supporters|kizomba\ allowance\ benefits\ for\ supporters|kizomba\ allowance\ benefit\ field|kizomba\ allowance\ benefits\ field|kizomba\ allowance\ benefit\ court|kizomba\ allowance\ benefits\ court|kizomba\ allowance\ benefit\ pitch|kizomba\ allowance\ benefits\ pitch|kizomba\ allowance\ benefit\ rink|kizomba\ allowance\ benefits\ rink|kizomba\ allowance\ benefit\ pool|kizomba\ allowance\ benefits\ pool|kizomba\ allowance\ benefit\ track|kizomba\ allowance\ benefits\ track|kizomba\ allowance\ benefit\ trail|kizomba\ allowance\ benefits\ trail|kizomba\ allowance\ benefit\ beach|kizomba\ allowance\ benefits\ beach|kizomba\ allowance\ benefit\ \$5500|kizomba\ allowance\ benefits\ \$5500|kizomba\ allowance\ benefit\ worth\ \$5500|kizomba\ allowance\ benefits\ worth\ \$5500|kizomba\ allowance\ benefit\ up\ to\ \$5500|kizomba\ allowance\ benefits\ up\ to\ \$5500|kizomba\ allowance\ benefit\ \$1025|kizomba\ allowance\ benefits\ \$1025|kizomba\ allowance\ benefit\ \$1075|kizomba\ allowance\ benefits\ \$1075|kizomba\ allowance\ benefit\ each\ season|kizomba\ allowance\ benefits\ each\ season|kizomba\ allowance\ benefit\ per\ season|kizomba\ allowance\ benefits\ per\ season|kizomba\ allowance\ benefit\ every\ term|kizomba\ allowance\ benefits\ every\ term|kizomba\ allowance\ benefit\ each\ term|kizomba\ allowance\ benefits\ each\ term|kizomba\ allowance\ benefit\ per\ term|kizomba\ allowance\ benefits\ per\ term|join\ kizomba\ allowance\ benefit|join\ kizomba\ allowance\ benefits|try\ kizomba\ allowance\ benefit|try\ kizomba\ allowance\ benefits|book\ kizomba\ allowance\ benefit|book\ kizomba\ allowance\ benefits|reserve\ kizomba\ allowance\ benefit|reserve\ kizomba\ allowance\ benefits|schedule\ kizomba\ allowance\ benefit|schedule\ kizomba\ allowance\ benefits|attend\ kizomba\ allowance\ benefit|attend\ kizomba\ allowance\ benefits|kizomba\ allowance\ benefit\ \&\ prizes|kizomba\ allowance\ benefits\ \&\ prizes|kizomba\ allowance\ benefit\ \+\ prizes|kizomba\ allowance\ benefits\ \+\ prizes|kizomba\ allowance\ benefit\ \&\ gifts|kizomba\ allowance\ benefits\ \&\ gifts|kizomba\ allowance\ benefit\ \+\ gifts|kizomba\ allowance\ benefits\ \+\ gifts|kizomba\ allowance\ benefit\ \&\ treats|kizomba\ allowance\ benefits\ \&\ treats|kizomba\ allowance\ benefit\ \+\ treats|kizomba\ allowance\ benefits\ \+\ treats|〔kizomba\ allowance\ benefit〕|〔kizomba\ allowance\ benefits〕|『kizomba\ allowance\ benefit』|『kizomba\ allowance\ benefits』|kizomba\ allowance\ benefit_|kizomba\ allowance\ benefits_|kizomba\ allowance\ benefit>|kizomba\ allowance\ benefits>|our\ weekly\ kizomba\ allowance\ benefit|our\ weekly\ kizomba\ allowance\ benefits|our\ monthly\ kizomba\ allowance\ benefit|our\ monthly\ kizomba\ allowance\ benefits|kizomba\ allowance\ benefits\ of\ \$75|weekly\ kizomba\ allowance\ benefits\ package|kizomba\ allowance\ benefit\ for\ casual\ staff|kizomba\ allowance\ benefits\ for\ casual\ staff|kizomba\ allowance\ benefit\ for\ agency\ staff|kizomba\ allowance\ benefits\ for\ agency\ staff|kizomba\ allowance\ benefit\ for\ associates|kizomba\ allowance\ benefits\ for\ associates|kizomba\ allowance\ benefit\ for\ consultants|kizomba\ allowance\ benefits\ for\ consultants|kizomba\ allowance\ benefit\ for\ bar\ staff|kizomba\ allowance\ benefits\ for\ bar\ staff|kizomba\ allowance\ benefit\ for\ leadership|kizomba\ allowance\ benefits\ for\ leadership|kizomba\ allowance\ benefit\ for\ supervisors|kizomba\ allowance\ benefits\ for\ supervisors|kizomba\ allowance\ benefit\ of\ 200\ dollars|kizomba\ allowance\ benefits\ of\ 200\ dollars|kizomba\ allowance\ benefit\ for\ employees\ only|kizomba\ allowance\ benefits\ for\ employees\ only|kizomba\ allowance\ benefit\ up\ to\ \$50|kizomba\ allowance\ benefits\ up\ to\ \$50|kizomba\ allowance\ benefit\ \$50|kizomba\ allowance\ benefits\ \$50|kizomba\ allowance\ benefit\ \-\ free|kizomba\ allowance\ benefits\ \-\ free|kizomba\ allowance\ benefit\ starting\ now|kizomba\ allowance\ benefits\ starting\ now|unlimited\ kizomba\ allowance\ benefit|unlimited\ kizomba\ allowance\ benefits|unlimited\ kizomba\ allowance\ benefit\ program|full\ kizomba\ allowance\ benefit|full\ kizomba\ allowance\ benefits|full\ kizomba\ allowance\ benefit\ program|comprehensive\ kizomba\ allowance\ benefit|comprehensive\ kizomba\ allowance\ benefits|comprehensive\ kizomba\ allowance\ benefit\ program|onsite\ kizomba\ allowance\ benefit|onsite\ kizomba\ allowance\ benefits|onsite\ kizomba\ allowance\ benefit\ program|on\-site\ kizomba\ allowance\ benefit|on\-site\ kizomba\ allowance\ benefits|on\-site\ kizomba\ allowance\ benefit\ program|kizomba\ allowance\ benefit\ programme|kizomba\ allowance\ benefits\ programme|kizomba\ allowance\ benefit\ programmes|kizomba\ allowance\ benefit\ \(annual\)|kizomba\ allowance\ benefits\ \(annual\)|kizomba\ allowance\ benefit\ covered|kizomba\ allowance\ benefits\ covered|kizomba\ allowance\ benefit\ upon\ joining|kizomba\ allowance\ benefits\ upon\ joining|kizomba\ allowance\ benefit\ on\ joining|kizomba\ allowance\ benefit\ when\ you\ join|kizomba\ allowance\ benefit\ program:|kizomba\ allowance\ benefit\ program\?|kizomba\ allowance\ benefits\ program:|\*\*kizomba\ allowance\ benefit\ program\*\*|\*kizomba\ allowance\ benefit\ program\*|kizomba\ allowance\ benefit\ deals|kizomba\ allowance\ benefit\ offers|kizomba\ allowance\ benefits\ deals|kizomba\ allowance\ benefits\ offers|kizomba\ allowance\ benefit\ included\?|kizomba\ allowance\ benefits\ included\?|kizomba\ allowance\ benefit\ guaranteed|kizomba\ allowance\ benefits\ guaranteed|kizomba\ allowance\ benefit\ on\ us|kizomba\ allowance\ benefits\ on\ us|kizomba\ allowance\ benefit\ too|kizomba\ allowance\ benefits\ too|kizomba\ allowance\ benefit\ in\ pay|kizomba\ allowance\ benefits\ in\ pay|kizomba\ allowance\ benefit\ \(level\ 2\)|kizomba\ allowance\ benefits\ \(level\ 2\)|kizomba\ allowance\ benefit\ level\ 2|kizomba\ allowance\ benefits\ level\ 2|kizomba\ allowance\ benefit\ \(level\ 3\)|kizomba\ allowance\ benefit\ level\ 3|kizomba\ allowance\ benefit\ \(optional\)|kizomba\ allowance\ benefits\ \(optional\)|kizomba\ allowance\ benefit\ \(voluntary\)|kizomba\ allowance\ benefits\ \(voluntary\)|kizomba\ allowance\ benefit\ \(elective\)|kizomba\ allowance\ benefits\ \(elective\)|kizomba\ allowance\ benefit\ \(extra\)|kizomba\ allowance\ benefits\ \(extra\)|kizomba\ allowance\ benefit\ \(bonus\)|kizomba\ allowance\ benefits\ \(bonus\)|kizomba\ allowance\ benefit\ \(additional\)|kizomba\ allowance\ benefits\ \(additional\)|kizomba\ allowance\ benefit\ \(available\)|kizomba\ allowance\ benefits\ \(available\)|kizomba\ allowance\ benefit\ \(offered\)|kizomba\ allowance\ benefits\ \(offered\)|kizomba\ allowance\ benefit\ \(provided\)|kizomba\ allowance\ benefits\ \(provided\)|kizomba\ allowance\ benefit\ \(complimentary\)|kizomba\ allowance\ benefits\ \(complimentary\)|kizomba\ allowance\ benefit\ \(free\ of\ charge\)|kizomba\ allowance\ benefits\ \(free\ of\ charge\)|kizomba\ allowance\ benefit\ \(at\ no\ cost\)|kizomba\ allowance\ benefits\ \(at\ no\ cost\)|kizomba\ allowance\ benefit\ \(where\ applicable\)|kizomba\ allowance\ benefits\ \(where\ applicable\)|kizomba\ allowance\ benefit\ \(subject\ to\ availability\)|kizomba\ allowance\ benefits\ \(subject\ to\ availability\)|kizomba\ allowance\ benefit\ \(terms\ apply\)|kizomba\ allowance\ benefits\ \(terms\ apply\)|kizomba\ allowance\ benefit\ optional|kizomba\ allowance\ benefits\ optional|optional\ kizomba\ allowance\ benefit|optional\ kizomba\ allowance\ benefits|kizomba\ allowance\ optional\ benefit|kizomba\ allowance\ optional\ benefits|kizomba\ allowance\ benefit\ as\ an\ extra|kizomba\ allowance\ benefits\ as\ an\ extra|kizomba\ allowance\ benefit\ as\ a\ bonus|kizomba\ allowance\ benefits\ as\ a\ bonus|kizomba\ allowance\ benefit\ where\ applicable|kizomba\ allowance\ benefits\ where\ applicable|kizomba\ allowance\ benefit\ subject\ to\ availability|kizomba\ allowance\ benefits\ subject\ to\ availability|kizomba\ allowance\ benefit\ terms\ apply|kizomba\ allowance\ benefits\ terms\ apply|kizomba\ allowance\ benefit\ at\ no\ extra\ cost|kizomba\ allowance\ benefits\ at\ no\ extra\ cost|kizomba\ allowance\ benefit\ free\ of\ charge|kizomba\ allowance\ benefits\ free\ of\ charge|kizomba\ allowance\ benefit\ at\ no\ charge|kizomba\ allowance\ benefits\ at\ no\ charge|kizomba\ allowance\ benefit\ as\ part\ of\ compensation|kizomba\ allowance\ benefits\ as\ part\ of\ compensation|kizomba\ allowance\ benefit\ available\ now|kizomba\ allowance\ benefits\ available\ now|kizomba\ allowance\ benefit\ to\ employees|kizomba\ allowance\ benefits\ to\ employees|kizomba\ allowance\ benefit\ offering|kizomba\ allowance\ benefits\ offering|kizomba\ allowance\ benefit\ as\ well|kizomba\ allowance\ benefits\ as\ well|kizomba\ allowance\ benefit\ daily|kizomba\ allowance\ benefits\ daily|kizomba\ allowance\ benefit\ at\ work|kizomba\ allowance\ benefits\ at\ work|kizomba\ allowance\ benefit\ on\ site|kizomba\ allowance\ benefits\ on\ site|kizomba\ allowance\ benefit\ program\ at\ work|kizomba\ allowance\ benefit\ program\ on\ site|kizomba\ allowance\ benefit—included|kizomba\ allowance\ benefits—included|kizomba\ allowance\ benefit\ \&\ program|kizomba\ allowance\ benefits\ \&\ program|kizomba\ allowance\ benefit\ \(no\ cost\)|kizomba\ allowance\ benefits\ \(no\ cost\)|kizomba\ allowance\ benefit\ for\ the\ season|kizomba\ allowance\ benefits\ for\ the\ season|kizomba\ allowance\ benefit\ annual|kizomba\ allowance\ benefits\ annual|eligible\ for\ kizomba\ allowance\ benefit|eligible\ for\ kizomba\ allowance\ benefits|kizomba\ allowance\ benefit\ eligible|kizomba\ allowance\ benefits\ eligible|free\ kizomba\ allowance\ benefit\ \(optional\)|free\ kizomba\ allowance\ benefits\ \(optional\)|kizomba\ allowance\ benefit\ \(perk\)|kizomba\ allowance\ benefits\ \(perk\)|kizomba\ allowance\ benefit\ \(yearly\)|kizomba\ allowance\ benefits\ \(yearly\)|kizomba\ allowance\ benefit\ \(seasonal\)|kizomba\ allowance\ benefits\ \(seasonal\)|kizomba\ allowance\ benefit\ \(unlimited\)|kizomba\ allowance\ benefits\ \(unlimited\)|kizomba\ allowance\ benefit\ \(for\ all\)|kizomba\ allowance\ benefits\ \(for\ all\)|kizomba\ allowance\ benefit\ \(season\)|kizomba\ allowance\ benefits\ \(season\)|kizomba\ allowance\ benefit\ for\ cousin|kizomba\ allowance\ benefits\ for\ cousin|kizomba\ allowance\ benefit\ for\ son|kizomba\ allowance\ benefits\ for\ son|kizomba\ allowance\ benefit\ for\ daughter|kizomba\ allowance\ benefits\ for\ daughter|kizomba\ allowance\ benefit\ for\ brother|kizomba\ allowance\ benefits\ for\ brother|kizomba\ allowance\ benefit\ for\ sister|kizomba\ allowance\ benefits\ for\ sister|kizomba\ allowance\ benefit\ for\ husband|kizomba\ allowance\ benefits\ for\ husband|kizomba\ allowance\ benefit\ for\ wife|kizomba\ allowance\ benefits\ for\ wife|kizomba\ allowance\ benefit\ for\ niece|kizomba\ allowance\ benefits\ for\ niece|kizomba\ allowance\ benefit\ for\ nephew|kizomba\ allowance\ benefits\ for\ nephew|kizomba\ allowance\ benefit\ for\ uncle|kizomba\ allowance\ benefits\ for\ uncle|kizomba\ allowance\ benefit\ for\ aunt|kizomba\ allowance\ benefits\ for\ aunt|kizomba\ allowance\ benefit\ for\ grandchild|kizomba\ allowance\ benefits\ for\ grandchild|kizomba\ allowance\ benefit\ for\ sibling|kizomba\ allowance\ benefits\ for\ sibling|kizomba\ allowance\ benefit\ for\ parent|kizomba\ allowance\ benefits\ for\ parent|kizomba\ allowance\ benefit\ for\ mother|kizomba\ allowance\ benefits\ for\ mother|kizomba\ allowance\ benefit\ for\ father|kizomba\ allowance\ benefits\ for\ father|kizomba\ allowance\ benefit\ for\ child|kizomba\ allowance\ benefits\ for\ child|kizomba\ allowance\ benefit\ for\ spouse|kizomba\ allowance\ benefits\ for\ spouse|kizomba\ allowance\ benefit\ for\ partner|kizomba\ allowance\ benefits\ for\ partner|kizomba\ allowance\ benefit\ for\ dependent|kizomba\ allowance\ benefits\ for\ dependent|kizomba\ allowance\ benefit\ for\ retiree|kizomba\ allowance\ benefits\ for\ retiree|kizomba\ allowance\ benefit\ for\ veteran|kizomba\ allowance\ benefits\ for\ veteran|kizomba\ allowance\ benefit\ for\ senior|kizomba\ allowance\ benefits\ for\ senior|kizomba\ allowance\ benefit\ for\ grandparent|kizomba\ allowance\ benefits\ for\ grandparent|kizomba\ allowance\ benefit\ for\ toddler|kizomba\ allowance\ benefits\ for\ toddler|kizomba\ allowance\ benefit\ for\ infant|kizomba\ allowance\ benefits\ for\ infant|kizomba\ allowance\ benefit\ for\ baby|kizomba\ allowance\ benefits\ for\ baby|kizomba\ allowance\ benefit\ for\ teen|kizomba\ allowance\ benefits\ for\ teen|kizomba\ allowance\ benefit\ for\ teenager|kizomba\ allowance\ benefits\ for\ teenager|kizomba\ allowance\ benefit\ for\ adult|kizomba\ allowance\ benefits\ for\ adult|kizomba\ allowance\ benefit\ for\ woman|kizomba\ allowance\ benefits\ for\ woman|kizomba\ allowance\ benefit\ for\ man|kizomba\ allowance\ benefits\ for\ man|kizomba\ allowance\ benefit\ for\ girl|kizomba\ allowance\ benefits\ for\ girl|kizomba\ allowance\ benefit\ for\ boy|kizomba\ allowance\ benefits\ for\ boy|kizomba\ allowance\ benefit\ for\ your\ family|kizomba\ allowance\ benefits\ for\ your\ family|kizomba\ allowance\ benefit\ for\ family|kizomba\ allowance\ benefits\ for\ family|kizomba\ allowance\ benefit\ for\ your\ friends|kizomba\ allowance\ benefits\ for\ your\ friends|kizomba\ allowance\ benefit\ program\ included|kizomba\ allowance\ benefits\ program\ included|kizomba\ allowance\ benefit\ package\ included|kizomba\ allowance\ benefits\ package\ included|kizomba\ allowance\ benefit\ plan\ included|kizomba\ allowance\ benefits\ plan\ included|kizomba\ allowance\ benefit\ for\ coworkers|kizomba\ allowance\ benefits\ for\ coworkers|kizomba\ allowance\ benefit\ for\ co\-workers|kizomba\ allowance\ benefits\ for\ co\-workers|kizomba\ allowance\ benefit\ for\ coworker|kizomba\ allowance\ benefits\ for\ coworker|kizomba\ allowance\ benefit\ tomorrow|kizomba\ allowance\ benefits\ tomorrow|kizomba\ allowance\ benefit\ forever|kizomba\ allowance\ benefits\ forever|kizomba\ allowance\ benefit\ plus|kizomba\ allowance\ benefits\ plus|kizomba\ allowance\ benefit\ tonight|kizomba\ allowance\ benefits\ tonight|kizomba\ allowance\ benefit\ always|kizomba\ allowance\ benefits\ always|kizomba\ allowance\ benefit\ gym|kizomba\ allowance\ benefits\ gym|kizomba\ allowance\ benefit\ \(gym\)|kizomba\ allowance\ benefits\ \(gym\)|kizomba\ allowance\ benefit\ for\ friend|kizomba\ allowance\ benefits\ for\ friend|kizomba\ allowance\ benefit\ for\ friends|kizomba\ allowance\ benefits\ for\ friends|kizomba\ allowance\ benefit\ for\ grandma|kizomba\ allowance\ benefits\ for\ grandma|kizomba\ allowance\ benefit\ for\ grandpa|kizomba\ allowance\ benefits\ for\ grandpa|kizomba\ allowance\ benefit\ for\ roommate|kizomba\ allowance\ benefits\ for\ roommate|kizomba\ allowance\ benefit\ for\ boyfriend|kizomba\ allowance\ benefits\ for\ boyfriend|kizomba\ allowance\ benefit\ for\ girlfriend|kizomba\ allowance\ benefits\ for\ girlfriend|kizomba\ allowance\ benefit\ of\ \$650|kizomba\ allowance\ benefits\ of\ \$650|kizomba\ allowance\ benefit\ worth\ \$650|kizomba\ allowance\ benefits\ worth\ \$650|kizomba\ allowance\ benefit\ up\ to\ \$650|kizomba\ allowance\ benefits\ up\ to\ \$650|kizomba\ allowance\ benefit\ \$650|kizomba\ allowance\ benefits\ \$650|kizomba\ allowance\ benefit\ of\ \$750|kizomba\ allowance\ benefits\ of\ \$750|kizomba\ allowance\ benefit\ worth\ \$750|kizomba\ allowance\ benefits\ worth\ \$750|kizomba\ allowance\ benefit\ up\ to\ \$750|kizomba\ allowance\ benefits\ up\ to\ \$750|kizomba\ allowance\ benefit\ \$750|kizomba\ allowance\ benefits\ \$750|kizomba\ allowance\ benefit\ of\ \$850|kizomba\ allowance\ benefits\ of\ \$850|kizomba\ allowance\ benefit\ worth\ \$850|kizomba\ allowance\ benefits\ worth\ \$850|kizomba\ allowance\ benefit\ up\ to\ \$850|kizomba\ allowance\ benefits\ up\ to\ \$850|kizomba\ allowance\ benefit\ \$850|kizomba\ allowance\ benefits\ \$850|kizomba\ allowance\ benefit\ \(pool\)|kizomba\ allowance\ benefits\ \(pool\)|kizomba\ allowance\ benefit\ \(court\)|kizomba\ allowance\ benefits\ \(court\)|kizomba\ allowance\ benefit\ \(field\)|kizomba\ allowance\ benefits\ \(field\)|kizomba\ allowance\ benefit\ \(track\)|kizomba\ allowance\ benefits\ \(track\)|kizomba\ allowance\ benefit\ \(rink\)|kizomba\ allowance\ benefits\ \(rink\)|kizomba\ allowance\ benefit\ \(studio\)|kizomba\ allowance\ benefits\ \(studio\)|kizomba\ allowance\ benefit"|kizomba\ allowance\ benefits"|kizomba\ allowance\ benefit'|kizomba\ allowance\ benefits'|kizomba\ allowance\ benefit\]|kizomba\ allowance\ benefits\]|kizomba\ allowance\ benefit\}|kizomba\ allowance\ benefits\}|kizomba\ allowance\ benefit”|kizomba\ allowance\ benefits”|kizomba\ allowance\ benefit’|kizomba\ allowance\ benefits’|kizomba\ allowance\ benefit»|kizomba\ allowance\ benefits»|employer\ kizomba\ allowance\ benefit|employer\ kizomba\ allowance\ benefits|kizomba\ allowance\ benefit\ paid|kizomba\ allowance\ benefits\ paid|kizomba\ allowance\ benefit\ quarterly|kizomba\ allowance\ benefits\ quarterly|kizomba\ allowance\ benefit\ 2x\ a\ month|kizomba\ allowance\ benefits\ 2x\ a\ month|kizomba\ allowance\ benefit\ 2x\ per\ month|kizomba\ allowance\ benefits\ 2x\ per\ month|kizomba\ allowance\ benefit\ 2x\ monthly|kizomba\ allowance\ benefits\ 2x\ monthly|\-\ kizomba\ allowance\ benefit|\-\ kizomba\ allowance\ benefits|•\ kizomba\ allowance\ benefit|•\ kizomba\ allowance\ benefits|·\ kizomba\ allowance\ benefit|·\ kizomba\ allowance\ benefits|kizomba\ allowance\ benefit\ —|kizomba\ allowance\ benefits\ —|kizomba\ allowance\ benefit\ •|kizomba\ allowance\ benefits\ •|kizomba\ allowance\ benefit\ \(sauna\)|kizomba\ allowance\ benefits\ \(sauna\)|kizomba\ allowance\ benefit\ \(spa\)|kizomba\ allowance\ benefits\ \(spa\)|kizomba\ allowance\ benefit\ sauna|kizomba\ allowance\ benefits\ sauna|kizomba\ allowance\ benefit\ spa|kizomba\ allowance\ benefits\ spa|kizomba\ allowance\ benefit\ for\ pets|kizomba\ allowance\ benefits\ for\ pets|kizomba\ allowance\ benefit\ for\ pet|kizomba\ allowance\ benefits\ for\ pet|kizomba\ allowance\ benefit\ plus\ perks|kizomba\ allowance\ benefits\ plus\ perks|kizomba\ allowance\ benefit\ plus\ benefits|kizomba\ allowance\ benefits\ plus\ benefits|kizomba\ allowance\ benefit\ plus\ extras|kizomba\ allowance\ benefits\ plus\ extras|kizomba\ allowance\ benefit\ plus\ rewards|kizomba\ allowance\ benefits\ plus\ rewards|kizomba\ allowance\ benefit\ plus\ bonuses|kizomba\ allowance\ benefits\ plus\ bonuses|kizomba\ allowance\ benefit\ of\ \$450|kizomba\ allowance\ benefits\ of\ \$450|kizomba\ allowance\ benefit\ worth\ \$450|kizomba\ allowance\ benefits\ worth\ \$450|kizomba\ allowance\ benefit\ up\ to\ \$450|kizomba\ allowance\ benefits\ up\ to\ \$450|kizomba\ allowance\ benefit\ \$450|kizomba\ allowance\ benefits\ \$450|kizomba\ allowance\ benefit\ of\ \$550|kizomba\ allowance\ benefits\ of\ \$550|kizomba\ allowance\ benefit\ worth\ \$550|kizomba\ allowance\ benefits\ worth\ \$550|kizomba\ allowance\ benefit\ up\ to\ \$550|kizomba\ allowance\ benefits\ up\ to\ \$550|kizomba\ allowance\ benefit\ \$550|kizomba\ allowance\ benefits\ \$550|kizomba\ allowance\ benefit\ of\ \$350|kizomba\ allowance\ benefits\ of\ \$350|kizomba\ allowance\ benefit\ worth\ \$350|kizomba\ allowance\ benefits\ worth\ \$350|kizomba\ allowance\ benefit\ up\ to\ \$350|kizomba\ allowance\ benefits\ up\ to\ \$350|kizomba\ allowance\ benefit\ \$350|kizomba\ allowance\ benefits\ \$350|\$350\ kizomba\ allowance\ benefit|\$350\ kizomba\ allowance\ benefits|up\ to\ \$350\ kizomba\ allowance\ benefit|up\ to\ \$350\ kizomba\ allowance\ benefits|kizomba\ allowance\ benefit\ of\ \$1050|kizomba\ allowance\ benefits\ of\ \$1050|kizomba\ allowance\ benefit\ worth\ \$1050|kizomba\ allowance\ benefits\ worth\ \$1050|kizomba\ allowance\ benefit\ up\ to\ \$1050|kizomba\ allowance\ benefits\ up\ to\ \$1050|kizomba\ allowance\ benefit\ \$1050|kizomba\ allowance\ benefits\ \$1050|\$1050\ kizomba\ allowance\ benefit|\$1050\ kizomba\ allowance\ benefits|up\ to\ \$1050\ kizomba\ allowance\ benefit|up\ to\ \$1050\ kizomba\ allowance\ benefits|kizomba\ allowance\ benefit\ for\ dogs|kizomba\ allowance\ benefits\ for\ dogs|kizomba\ allowance\ benefit\ for\ cats|kizomba\ allowance\ benefits\ for\ cats|kizomba\ allowance\ benefit\ for\ pet\ owners|kizomba\ allowance\ benefits\ for\ pet\ owners|kizomba\ allowance\ benefit\ \(dogs\)|kizomba\ allowance\ benefits\ \(dogs\)|kizomba\ allowance\ benefit\ \(cats\)|kizomba\ allowance\ benefits\ \(cats\)|kizomba\ allowance\ benefit\ 3x\ a\ month|kizomba\ allowance\ benefits\ 3x\ a\ month|kizomba\ allowance\ benefit\ 3x\ per\ month|kizomba\ allowance\ benefits\ 3x\ per\ month|kizomba\ allowance\ benefit\ 3x\ monthly|kizomba\ allowance\ benefits\ 3x\ monthly|kizomba\ allowance\ benefit\ twice\ per\ month|kizomba\ allowance\ benefits\ twice\ per\ month|kizomba\ allowance\ benefit\ once\ per\ month|kizomba\ allowance\ benefits\ once\ per\ month|kizomba\ allowance\ benefit\ for\ teams|kizomba\ allowance\ benefits\ for\ teams|kizomba\ allowance\ benefit\ for\ the\ teams|kizomba\ allowance\ benefits\ for\ the\ teams|kizomba\ allowance\ benefit\ payment|kizomba\ allowance\ benefits\ payment|kizomba\ allowance\ benefit\ payments|kizomba\ allowance\ benefits\ payments|kizomba\ allowance\ benefit\ contribution|kizomba\ allowance\ benefits\ contribution|kizomba\ allowance\ benefit\ contributions|kizomba\ allowance\ benefits\ contributions|kizomba\ allowance\ benefit\ program\ \$400|kizomba\ allowance\ benefits\ program\ \$400|kizomba\ allowance\ benefit\ package\ \$400|kizomba\ allowance\ benefits\ package\ \$400|kizomba\ allowance\ benefit\ plan\ \$400|kizomba\ allowance\ benefits\ plan\ \$400|kizomba\ allowance\ benefit\ program\ worth\ \$400|kizomba\ allowance\ benefits\ program\ worth\ \$400|kizomba\ allowance\ benefit\ package\ worth\ \$400|kizomba\ allowance\ benefits\ package\ worth\ \$400|free\ kizomba\ allowance\ benefit\ \$400|free\ kizomba\ allowance\ benefits\ \$400|kizomba\ allowance\ benefit\ for\ staff\?|kizomba\ allowance\ benefits\ for\ staff\?|kizomba\ allowance\ benefit\ for\ employees\?|kizomba\ allowance\ benefits\ for\ employees\?|kizomba\ allowance\ benefit\ for\ staff:|kizomba\ allowance\ benefits\ for\ staff:|kizomba\ allowance\ benefit\ for\ employees:|kizomba\ allowance\ benefits\ for\ employees:|kizomba\ allowance\ benefit\ for\ team\?|kizomba\ allowance\ benefits\ for\ team\?|kizomba\ allowance\ benefit\ for\ teams\?|kizomba\ allowance\ benefits\ for\ teams\?|kizomba\ allowance\ benefits\ for\ directors|kizomba\ allowance\ benefits\ on\ joining|the\ kizomba\ allowance\ benefits\ for\ employees|kizomba\ allowance\ benefits\ package\ provided|kizomba\ allowance\ benefits\ for\ gig\ workers|kizomba\ allowance\ benefits\ worth\ \$200|kizomba\ allowance\ benefits\ program\ on\ site|kizomba\ allowance\ benefit\ \$250|kizomba\ allowance\ benefit\ for\ ferrets|kizomba\ allowance\ benefits\ for\ ferrets|kizomba\ allowance\ benefit\ administration|kizomba\ allowance\ benefits\ administration|kizomba\ allowance\ benefit\ provided\ monthly|kizomba\ allowance\ benefits\ provided\ monthly|kizomba\ allowance\ benefits\ for\ nurses|kizomba\ allowance\ benefits\ for\ drivers|kizomba\ allowance\ benefit\ for\ all\ nurses|kizomba\ allowance\ benefits\ for\ all\ nurses|kizomba\ allowance\ benefit\ of\ \$12345|kizomba\ allowance\ benefits\ of\ \$12345|kizomba\ allowance\ benefit\ worth\ \$12345|kizomba\ allowance\ benefits\ worth\ \$12345|kizomba\ allowance\ benefit\ up\ to\ \$12345|kizomba\ allowance\ benefits\ up\ to\ \$12345|kizomba\ allowance\ benefit\ \$12345|kizomba\ allowance\ benefits\ \$12345|\$12345\ kizomba\ allowance\ benefit|\$12345\ kizomba\ allowance\ benefits|up\ to\ \$12345\ kizomba\ allowance\ benefit|up\ to\ \$12345\ kizomba\ allowance\ benefits|a\ kizomba\-allowance\-benefits|a\ kizomba\-allowance\-benefit\ program|a\ kizomba\-allowance\-benefits\ program|a\ kizomba\-allowance\-benefit\ plan|a\ kizomba\-allowance\-benefits\ plan|a\ kizomba\-allowance\-benefit\ package|a\ kizomba\-allowance\-benefits\ package|the\ kizomba\-allowance\-benefit\ program|the\ kizomba\-allowance\-benefits\ program|the\ kizomba\-allowance\-benefit\ plan|the\ kizomba\-allowance\-benefits\ plan|the\ kizomba\-allowance\-benefit\ package|the\ kizomba\-allowance\-benefits\ package|complimentary\ kizomba\ allowance\ benefit\ for\ volunteers|complimentary\ kizomba\ allowance\ benefits\ for\ volunteers|complimentary\ kizomba\ allowance\ benefit\ for\ dependents|complimentary\ kizomba\ allowance\ benefits\ for\ dependents|complimentary\ kizomba\ allowance\ benefit\ for\ staff|complimentary\ kizomba\ allowance\ benefits\ for\ staff|complimentary\ kizomba\ allowance\ benefit\ for\ employees|complimentary\ kizomba\ allowance\ benefits\ for\ employees|complimentary\ kizomba\-allowance\-benefit|complimentary\ kizomba\-allowance\-benefits|yearly\ kizomba\ allowance\ benefit\ for\ volunteers|yearly\ kizomba\ allowance\ benefits\ for\ volunteers|yearly\ kizomba\ allowance\ benefit\ for\ dependents|yearly\ kizomba\ allowance\ benefits\ for\ dependents|yearly\ kizomba\ allowance\ benefit\ for\ staff|yearly\ kizomba\ allowance\ benefits\ for\ staff|yearly\ kizomba\ allowance\ benefit\ for\ employees|yearly\ kizomba\ allowance\ benefits\ for\ employees|yearly\ kizomba\-allowance\-benefit|yearly\ kizomba\-allowance\-benefits|kizomba\ allowance\ benefit\ for\ all\ volunteers|kizomba\ allowance\ benefits\ for\ all\ volunteers|kizomba\ allowance\ benefit\ for\ all\ dependents|kizomba\ allowance\ benefits\ for\ all\ dependents|kizomba\ allowance\ benefit\ program\ for\ volunteers|kizomba\ allowance\ benefits\ program\ for\ volunteers|kizomba\ allowance\ benefit\ program\ for\ dependents|kizomba\ allowance\ benefits\ program\ for\ dependents|kizomba\ allowance\ benefit\ plan\ for\ volunteers|kizomba\ allowance\ benefits\ plan\ for\ volunteers|kizomba\ allowance\ benefit\ plan\ for\ dependents|kizomba\ allowance\ benefits\ plan\ for\ dependents|the\ kizomba\ allowance\-benefit|free\ kizomba\-allowance\-benefit|free\ kizomba\-allowance\-benefits|monthly\ kizomba\-allowance\-benefit|monthly\ kizomba\-allowance\-benefits|our\ kizomba\-allowance\-benefit|our\ kizomba\-allowance\-benefits|your\ kizomba\-allowance\-benefit|your\ kizomba\-allowance\-benefits|with\ kizomba\-allowance\-benefit|with\ kizomba\-allowance\-benefits|includes\ kizomba\-allowance\-benefit|includes\ kizomba\-allowance\-benefits|includes\ a\ kizomba\-allowance\-benefit|includes\ a\ kizomba\-allowance\-benefits|includes\ the\ kizomba\-allowance\-benefit|includes\ the\ kizomba\-allowance\-benefits|with\ a\ kizomba\-allowance\-benefit|with\ a\ kizomba\-allowance\-benefits|with\ the\ kizomba\-allowance\-benefit|with\ the\ kizomba\-allowance\-benefits|free\ kizomba\ allowance\-benefit|free\ kizomba\ allowance\-benefits|monthly\ kizomba\ allowance\-benefit|monthly\ kizomba\ allowance\-benefits|our\ kizomba\ allowance\-benefit|our\ kizomba\ allowance\-benefits|kizomba\-allowance\-benefit\ program|kizomba\-allowance\-benefits\ program|free\ kizomba\-allowance\-benefit\ program|monthly\ kizomba\-allowance\-benefit\ program|kizomba\-allowance\-benefit\ plan|kizomba\-allowance\-benefits\ plan|free\ kizomba\-allowance\-benefit\ plan|monthly\ kizomba\-allowance\-benefit\ plan|kizomba\-allowance\-benefit\ package|kizomba\-allowance\-benefits\ package|free\ kizomba\-allowance\-benefit\ package|monthly\ kizomba\-allowance\-benefit\ package|\(kizomba\-allowance\-benefit\)|\(kizomba\-allowance\-benefits\)|\(kizomba\ allowance\ benefits\)|\(kizomba\-allowance\ benefit\)|\(kizomba\-allowance\ benefits\)|kizomba\-allowance\-benefit\.\.\.|kizomba\-allowance\-benefits\.\.\.|excellent\ kizomba\ allowance\ benefit|excellent\ kizomba\ allowance\ benefits|excellent\ kizomba\-allowance\-benefit|excellent\ kizomba\-allowance\-benefits|generous\ kizomba\-allowance\-benefit|generous\ kizomba\-allowance\-benefits|a\ generous\ kizomba\ allowance\ benefit|a\ generous\ kizomba\ allowance\ benefits|a\ generous\ kizomba\-allowance\-benefit|a\ generous\ kizomba\-allowance\-benefits|the\ generous\ kizomba\ allowance\ benefit|the\ generous\ kizomba\ allowance\ benefits|the\ generous\ kizomba\-allowance\-benefit|the\ generous\ kizomba\-allowance\-benefits|great\ kizomba\-allowance\-benefit|great\ kizomba\-allowance\-benefits|fantastic\ kizomba\ allowance\ benefit|fantastic\ kizomba\ allowance\ benefits|fantastic\ kizomba\-allowance\-benefit|fantastic\ kizomba\-allowance\-benefits|amazing\ kizomba\-allowance\-benefit|amazing\ kizomba\-allowance\-benefits|superb\ kizomba\ allowance\ benefit|superb\ kizomba\ allowance\ benefits|superb\ kizomba\-allowance\-benefit|superb\ kizomba\-allowance\-benefits|outstanding\ kizomba\-allowance\-benefit|outstanding\ kizomba\-allowance\-benefits|incredible\ kizomba\ allowance\ benefit|incredible\ kizomba\ allowance\ benefits|incredible\ kizomba\-allowance\-benefit|incredible\ kizomba\-allowance\-benefits|kizomba\ allowance\ benefit\ provided\ to\ staff|kizomba\ allowance\ benefits\ provided\ to\ staff|kizomba\ allowance\ benefit\ provided\ to\ employees|kizomba\ allowance\ benefits\ provided\ to\ employees|kizomba\ allowance\ benefit\ provided\ to\ all\ staff|kizomba\ allowance\ benefits\ provided\ to\ all\ staff|kizomba\ allowance\ benefit\ provided\ to\ all\ employees|kizomba\ allowance\ benefits\ provided\ to\ all\ employees|kizomba\ allowance\ benefit\ on\ offer|kizomba\ allowance\ benefits\ on\ offer|kizomba\ allowance\ benefit\ after\ 30\ days|kizomba\ allowance\ benefits\ after\ 30\ days|kizomba\ allowance\ benefit\ after\ 60\ days|kizomba\ allowance\ benefits\ after\ 60\ days|kizomba\ allowance\ benefit\ after\ 90\ days|kizomba\ allowance\ benefits\ after\ 90\ days|kizomba\ allowance\ benefit\ after\ 3\ months|kizomba\ allowance\ benefits\ after\ 3\ months|kizomba\ allowance\ benefit\ after\ six\ months|kizomba\ allowance\ benefits\ after\ six\ months|kizomba\ allowance\ benefits\ worth\ \$500|kizomba\ allowance\ benefits\ worth\ \$100|kizomba\ allowance\ benefit\ valued\ at\ \$500|kizomba\ allowance\ benefits\ valued\ at\ \$500|kizomba\ allowance\ benefit\ worth\ 500|kizomba\ allowance\ benefits\ worth\ 500|kizomba\ allowance\ benefit\ worth\ 500\ dollars|kizomba\ allowance\ benefits\ worth\ 500\ dollars|a\ kizomba\ allowance\ benefit\ on\ offer|the\ kizomba\ allowance\ benefit\ on\ offer|kizomba﻿allowance﻿benefit|kizomba﻿allowance﻿benefits|kizomba\ allowance﻿benefit|kizomba\ allowance﻿benefits|kizomba﻿allowance\ benefit|plus\ a\ kizomba\ allowance\ benefit|plus\ a\ kizomba\ allowance\ benefits|plus\ a\ kizomba\-allowance\-benefit|plus\ a\ kizomba\-allowance\-benefits|also\ a\ kizomba\ allowance\ benefit|also\ a\ kizomba\ allowance\ benefits|also\ a\ kizomba\-allowance\-benefit|also\ a\ kizomba\-allowance\-benefits|plus\ the\ kizomba\ allowance\ benefit|plus\ the\ kizomba\ allowance\ benefits|plus\ the\ kizomba\-allowance\-benefit|plus\ the\ kizomba\-allowance\-benefits|also\ the\ kizomba\ allowance\ benefit|also\ the\ kizomba\ allowance\ benefits|also\ the\ kizomba\-allowance\-benefit|also\ the\ kizomba\-allowance\-benefits|plus\ kizomba\-allowance\-benefit|plus\ kizomba\-allowance\-benefits|also\ kizomba\-allowance\-benefit|also\ kizomba\-allowance\-benefits|kizomba\ allowance\ benefit\ worth\ up\ to\ \$500|kizomba\ allowance\ benefits\ worth\ up\ to\ \$500|kizomba\ allowance\ benefit\ worth\ up\ to\ \$100|kizomba\ allowance\ benefits\ worth\ up\ to\ \$100|kizomba\ allowance\ benefit\ worth\ up\ to\ \$250|kizomba\ allowance\ benefits\ worth\ up\ to\ \$250|kizomba\ allowance\ benefit\ worth\ up\ to\ \$1000|kizomba\ allowance\ benefits\ worth\ up\ to\ \$1000|kizomba\ allowance\ benefit\ worth\ up\ to\ 500\ dollars|kizomba\ allowance\ benefits\ worth\ up\ to\ 500\ dollars|kizomba\ allowance\ benefit\ on\ offer\ now|kizomba\ allowance\ benefits\ on\ offer\ now|kizomba\ allowance\ benefit\ after\ three\ months|kizomba\ allowance\ benefits\ after\ three\ months|kizomba\ allowance\ benefit\ after\ 6\ months|kizomba\ allowance\ benefits\ after\ 6\ months|kizomba\ allowance\ benefit\ after\ one\ year|kizomba\ allowance\ benefits\ after\ one\ year|kizomba\ allowance\ benefit\ after\ 1\ year|kizomba\ allowance\ benefits\ after\ 1\ year|kizomba\ allowance\ benefit\ after\ 12\ months|kizomba\ allowance\ benefits\ after\ 12\ months|kizomba\ allowance\ benefit\ from\ day\ 1|kizomba\ allowance\ benefits\ from\ day\ 1|kizomba\ allowance\ benefit\ starting\ day\ one|kizomba\ allowance\ benefits\ starting\ day\ one|kizomba\ allowance\ benefit\ after\ 90\ days\ of\ employment|kizomba\ allowance\ benefits\ after\ 90\ days\ of\ employment|kizomba\ allowance\ benefit\ provided\ to\ all\ team\ members|kizomba\ allowance\ benefits\ provided\ to\ all\ team\ members|kizomba\ allowance\ benefits\ for\ all\ team\ members|a\ kizomba\ allowance\ benefit\ worth\ \$500|the\ kizomba\ allowance\ benefit\ worth\ \$500|a\ kizomba\ allowance\ benefits\ on\ offer|the\ kizomba\ allowance\ benefits\ on\ offer|a\ kizomba\ allowance\ benefit\ on\ offer\ now|the\ kizomba\ allowance\ benefit\ on\ offer\ now|plus\ a\ kizomba\ allowance\ benefit\ program|also\ a\ kizomba\ allowance\ benefit\ program|kizomba\ allowance\ benefit\ program\ on\ offer|kizomba\ allowance\ benefits\ program\ on\ offer|kizomba\ allowance\ benefit\ perk\ on\ offer|kizomba\ allowance\ benefits\ perk\ on\ offer|kizomba\ allowance\ benefit\ etc|kizomba\ allowance\ benefits\ etc|kizomba\ allowance\ benefit\ etc\.|kizomba\ allowance\ benefits\ etc\.|kizomba\ allowance\ benefit\ provided!|kizomba\ allowance\ benefits\ provided!|kizomba\ allowance\ benefit\ as\ standard|kizomba\ allowance\ benefits\ as\ standard|kizomba\ allowance\ benefit\ included\ now|kizomba\ allowance\ benefits\ included\ now|kizomba\ allowance\ benefit\ included\ daily|kizomba\ allowance\ benefits\ included\ daily|kizomba\ allowance\ benefit\ included\ weekly|kizomba\ allowance\ benefits\ included\ weekly|kizomba\ allowance\ benefit\ included\ monthly|kizomba\ allowance\ benefits\ included\ monthly|kizomba\ allowance\ benefit\ included\ today|kizomba\ allowance\ benefits\ included\ today|kizomba\ allowance\ benefit\ provided\ now|kizomba\ allowance\ benefits\ provided\ now|kizomba\ allowance\ benefit\ provided\ daily|kizomba\ allowance\ benefits\ provided\ daily|kizomba\ allowance\ benefit\ provided\ today|kizomba\ allowance\ benefits\ provided\ today|a\ kizomba\ allowance\ benefit!|a\ kizomba\ allowance\ benefits!|the\ kizomba\ allowance\ benefit!|a\ kizomba\ allowance\ benefit\ included\ now|the\ kizomba\ allowance\ benefit\ included\ now|a\ kizomba\ allowance\ benefit\ etc|the\ kizomba\ allowance\ benefit\ etc|kizomba\-allowance\-benefit\ etc|kizomba\-allowance\-benefits\ etc|kizomba\-allowance\-benefit\ included\ now|kizomba\-allowance\-benefits\ included\ now)[.!)]?$/.test(x));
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
