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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:futsal\ voucher\ benefit|futsal\ voucher\ benefit\ program|futsal\ voucher\ provided\ benefit|futsal\ voucher\ allowance\ benefit|futsal\ voucher\ stipend\ benefit|futsal\ voucher\ coverage\ benefit|futsal\ voucher\ perk\ benefit\ program|futsal\ voucher\ access\ benefit\ program|futsal\ voucher\ benefit\ provided|employee\ futsal\ voucher\ benefit|futsal\ voucher\ benefit\ program\ provided|futsal\ voucher\ benefits|futsal\ voucher\ benefit\ included|futsal\ voucher\ benefit\ package|includes\ futsal\ voucher\ benefit|free\ futsal\ voucher\ benefit|futsal\ voucher\ benefit\-program|futsal\-voucher\ benefit\-program|futsal\ voucher\ benefit\ plan|futsal\ voucher\ benefit\ offered|futsal\ voucher\ benefits\ program|futsal\ voucher\-benefit|futsal\-voucher\ benefit|futsal\-voucher\-benefit|futsal\ voucher\-benefit\ program|futsal\ voucher\ benefits\ package|employee\ futsal\ voucher\ benefits|futsal\ voucher\ benefits\ included|futsal\-voucher\ benefits|futsal\ voucher\ benefits\ plan|futsal\ voucher\ benefits\ offered|includes\ futsal\ voucher\ benefits|free\ futsal\ voucher\ benefits|a\ futsal\ voucher\ benefit|the\ futsal\ voucher\ benefit|\(futsal\ voucher\ benefit\)|futsal\ voucher\ benefit\?|futsal\ voucher\ benefit:|futsal\ voucher\ benefits\ program\ provided|futsal–voucher\ benefit|a\ futsal\ voucher\ benefits|the\ futsal\ voucher\ benefits|free\ futsal\ voucher\ benefits\ program|includes\ futsal\ voucher\ benefit\ program|free\ futsal\ voucher\ benefit\ program|futsal\ voucher\ benefit\ available|futsal\ voucher\ benefits\ available|employee\ futsal\ voucher\ benefits\ program|our\ futsal\ voucher\ benefit|with\ futsal\ voucher\ benefit|futsal\ voucher–benefit|futsal\ voucher\ benefit\ for\ employees|futsal\ voucher\ benefits\ for\ employees|futsal\ voucher\ benefit\ for\ all\ employees|futsal\ voucher\ benefit\ for\ staff|futsal\ voucher\ benefits\ for\ staff|futsal\ voucher\ benefit\ for\ all\ staff|futsal\ voucher\ benefits\ for\ all\ staff|futsal—voucher\ benefit|futsal\ voucher—benefit|futsal—voucher\ benefits|futsal\ voucher—benefits|futsal–voucher\ benefits|futsal\ voucher–benefits|futsal\ voucher\-benefits|futsal\-voucher\-benefits|futsal\ voucher\-benefits\ program|futsal\-voucher\ benefits\ program|futsal\ voucher\ benefits\ for\ all\ employees|futsal\-voucher\ benefit\ program|futsal\-voucher\ benefit\ plan|futsal\-voucher\ benefits\ plan|futsal\ voucher\ benefit\ programs|futsal\ voucher\ benefits\ programs|futsal\ voucher\ benefits\-program|futsal–voucher\ benefit\ program|futsal—voucher\ benefit\ program|a\ futsal\ voucher\ benefit\ program|the\ futsal\ voucher\ benefit\ program|a\ futsal\ voucher\ benefits\ program|futsal–voucher–benefit|futsal–voucher–benefits|futsal—voucher—benefit|futsal\ voucher\ benefit\ for\ team|futsal\ voucher\ benefits\ for\ team|futsal\ voucher\ benefit\ for\ the\ team|futsal\ voucher\ benefits\ for\ the\ team|including\ futsal\ voucher\ benefit|including\ futsal\ voucher\ benefits|includes\ a\ futsal\ voucher\ benefit|includes\ the\ futsal\ voucher\ benefit|including\ a\ futsal\ voucher\ benefit|including\ the\ futsal\ voucher\ benefit|your\ futsal\ voucher\ benefit|futsal\ voucher\ benefit\ packages|futsal\ voucher\ benefit\ plans|futsal\ voucher\ benefits\ packages|futsal\ voucher\ benefits\ plans|futsal\ voucher\ benefit\ for\ everyone|futsal\ voucher\ benefits\ for\ everyone|futsal\ voucher\ benefit\ for\ members|futsal\ voucher\ benefit\ for\ workers|futsal—voucher—benefits|futsal\ voucher\ benefit\ for\ team\ members|futsal\ voucher\ benefits\ for\ team\ members|futsal\ voucher\ benefit\ for\ colleagues|futsal\ voucher\ benefits\ for\ colleagues|futsal\ voucher\ benefit\ for\ teammates|futsal\ voucher\ benefits\ for\ teammates|futsal\ voucher\ benefits\ for\ workers|futsal\ voucher\ benefit\ for\ all\ workers|futsal\ voucher\ benefit\ for\ personnel|futsal\ voucher\ benefits\ for\ personnel|futsal\ voucher\ benefits\ for\ all\ workers|futsal\ voucher\ benefit\ for\ all\ teammates|futsal\ voucher\ benefit\ for\ all\ personnel|futsal\ voucher\ benefits\ for\ all\ members|futsal\ voucher\ benefit\ for\ all\ members|futsal\ voucher\ benefit\ program\ for\ employees|futsal\ voucher\ benefits\ program\ for\ employees|futsal\ voucher\ benefit\ plan\ for\ staff|futsal\ voucher\ benefits\ plan\ for\ staff|futsal\ voucher\ benefit\ program\ for\ staff|futsal\ voucher\ benefit\ plan\ for\ employees|futsal\ voucher\ benefits\ program\ for\ staff|futsal\ voucher\ benefits\ plan\ for\ employees|futsal\ voucher\ benefit\ for\ our\ staff|futsal\ voucher\ benefits\ for\ our\ staff|futsal\ voucher\ benefit\ for\ our\ team|futsal\ voucher\ benefits\ for\ our\ team|futsal\ voucher\ benefit\ for\ our\ employees|employee\ futsal\ voucher\ benefit\ program|employee\ futsal\ voucher\ benefit\ plan|employees\ futsal\ voucher\ benefit\ program|staff\ futsal\ voucher\ benefit\ program|monthly\ futsal\ voucher\ benefit|monthly\ futsal\ voucher\ benefits|monthly\ futsal\ voucher\ benefit\ program|monthly\ futsal\ voucher\ benefits\ program|monthly\ futsal\ voucher\ benefit\ plan|monthly\ futsal\ voucher\ benefits\ plan|free\ futsal\ voucher\ benefit\ plan|free\ futsal\ voucher\ benefits\ plan|futsal\ voucher\ benefit\ plan\ provided|futsal\ voucher\ benefits\ plan\ provided|futsal\ voucher\ benefit\ package\ provided|our\ futsal\ voucher\ benefits|futsal\-voucher\ benefit\ for\ staff|futsal\-voucher\ benefits\ for\ staff|futsal\-voucher\ benefit\ for\ employees|futsal\-voucher\ benefit\ for\ team|futsal\-voucher\ benefit\ for\ all\ employees|futsal\-voucher\ benefit\ for\ all\ staff|futsal\ voucher\ benefit\ for\ contractors|futsal\ voucher\ benefits\ for\ contractors|futsal\ voucher\ benefit\ scheme|futsal\ voucher\ benefits\ scheme|a\ futsal\-voucher\-benefit|a\ futsal\-voucher\ benefit|a\ futsal\ voucher\-benefit|the\ futsal\-voucher\-benefit|the\ futsal\-voucher\ benefits|the\ futsal\ voucher\-benefits|the\ futsal\-voucher\-benefits|futsal\-voucher\ benefits\ programs|futsal\-voucher\-benefits\ programs|futsal\ voucher\-benefits\ programs|annual\ futsal\ voucher\ benefit|annual\ futsal\ voucher\ benefits|annual\ futsal\ voucher\ benefit\ program|annual\ futsal\ voucher\ benefit\ plan|futsal\ voucher\ benefit\ for\ interns|futsal\ voucher\ benefits\ for\ interns|futsal\ voucher\ benefit\ program\ for\ interns|generous\ futsal\ voucher\ benefit|generous\ futsal\ voucher\ benefits|futsal\ voucher\ benefit\ for\ you|futsal\ voucher\ benefits\ for\ you|with\ a\ futsal\ voucher\ benefit|with\ a\ futsal\ voucher\ benefits|futsal\ voucher\ benefit\ program\ for\ team|futsal\ voucher\ benefits\ program\ for\ team|futsal\ voucher\ benefit\ plan\ for\ team|futsal\ voucher\ benefits\ plan\ for\ team|futsal\ voucher\ benefit\ program\ for\ the\ team|futsal\ voucher\ benefit\ plan\ for\ the\ team|futsal\ voucher\ benefit\ program\ for\ our\ team|futsal\ voucher\ benefit\ plan\ for\ our\ team|futsal\ voucher\ benefit\ package\ for\ team|futsal\ voucher\ benefits\ package\ for\ team|futsal\ voucher\ benefit\ programs\ for\ team|futsal\ voucher\ benefit\ plans\ for\ team|futsal\ voucher\ benefit\ for\ new\ hires|futsal\ voucher\ benefits\ for\ new\ hires|futsal\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ futsal\ voucher\ benefit|quarterly\ futsal\ voucher\ benefits|quarterly\ futsal\ voucher\ benefit\ program|quarterly\ futsal\ voucher\ benefit\ plan|futsal\ vouchers\ benefit|futsal\ vouchers\ benefits|futsal\ voucher\ benefit\ monthly|futsal\ voucher\ benefits\ monthly|wellness\ futsal\ voucher\ benefit|futsal\ voucher\ benefit\.\.\.|futsal\ voucher\ benefit\ program\ for\ all\ employees|futsal\ voucher\ benefit\ plan\ for\ all\ staff|futsal\ voucher\ benefit\ package\ for\ employees|futsal\ voucher\ benefit\ program\ for\ contractors|futsal\ voucher\ benefit\ scheme\ for\ employees|futsal\ voucher\ benefit\ for\ all\ team\ members|futsal\ voucher\ benefit\ available\ for\ employees|futsal\ voucher\ benefit\ included\ for\ staff|futsal\ voucher\ benefit\ stipend|futsal\ voucher\ benefit\ of\ \$100|futsal\ voucher\ benefits\ program\ for\ all\ employees|futsal\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ futsal\ voucher\ benefit|free\ monthly\ futsal\ voucher\ benefits|monthly\ free\ futsal\ voucher\ benefit|free\ weekly\ futsal\ voucher\ benefit|free\ annual\ futsal\ voucher\ benefit|free\ quarterly\ futsal\ voucher\ benefit|weekly\ futsal\ voucher\ benefit|weekly\ futsal\ voucher\ benefits|daily\ futsal\ voucher\ benefit|daily\ futsal\ voucher\ benefits|generous\ futsal\ voucher\ benefit\ program|generous\ futsal\ voucher\ benefits\ program|generous\ futsal\ voucher\ benefit\ plan|generous\ futsal\ voucher\ benefit\ package|monthly\ futsal\ voucher\ benefit\ package|monthly\ futsal\ voucher\ benefits\ package|annual\ futsal\ voucher\ benefit\ package|quarterly\ futsal\ voucher\ benefit\ package|weekly\ futsal\ voucher\ benefit\ package|monthly\ futsal\ voucher\ stipend\ benefit|futsal\ voucher\ benefit\ entitlement|futsal\ voucher\ benefits\ entitlement|futsal\ voucher\ benefit\ offer|futsal\ voucher\ benefits\ offer|futsal\ voucher\ benefit\ perk|futsal\ voucher\ benefits\ perk|futsal\ voucher\ benefit\ available\ for\ staff|futsal\ voucher\ benefit\ \(included\)|futsal\ voucher\ benefits\ \(included\)|free\ futsal\ voucher\ benefit\ for\ staff|free\ futsal\ voucher\ benefits\ for\ staff|free\ futsal\ voucher\ benefit\ for\ employees|free\ futsal\ voucher\ benefits\ for\ employees|free\ futsal\ voucher\ benefit\ for\ team|free\ futsal\ voucher\ benefit\ for\ all\ staff|free\ futsal\ voucher\ benefit\ for\ our\ staff|free\ futsal\ voucher\ benefit\ for\ our\ team|our\ futsal\ voucher\ benefit\ program|our\ futsal\ voucher\ benefits\ program|our\ futsal\ voucher\ benefit\ plan|our\ futsal\ voucher\ benefits\ plan|our\ futsal\ voucher\ benefit\ package|our\ futsal\ voucher\ benefits\ package|your\ futsal\ voucher\ benefit\ program|your\ futsal\ voucher\ benefit\ plan|futsal\ voucher\ benefit\ for\ remote\ staff|futsal\ voucher\ benefits\ for\ remote\ staff|futsal\ voucher\ benefit\ for\ remote\ employees|futsal\ voucher\ benefits\ for\ remote\ employees|futsal\ voucher\ benefit\ for\ remote\ team|futsal\ voucher\ benefit\ for\ remote\ workers|futsal\ voucher\ benefit\ for\ remote\ team\ members|remote\ futsal\ voucher\ benefit|remote\ futsal\ voucher\ benefits|remote\ futsal\ voucher\ benefit\ program|futsal\ voucher\ benefit\ for\ hybrid\ staff|futsal\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ futsal\ voucher\ benefit|futsal\ voucher\ benefit\ for\ on\-site\ staff|staff\ futsal\ voucher\ benefit|staff\ futsal\ voucher\ benefits|futsal\ voucher\ benefit\ schemes|futsal\ voucher\ benefits\ schemes|futsal\ voucher\ benefit\ of\ \$50|futsal\ voucher\ benefits\ of\ \$50|futsal\ voucher\ benefit\ of\ \$25|futsal\ voucher\ benefit\ of\ \$200|monthly\ free\ futsal\ voucher\ benefits|free\ monthly\ futsal\ voucher\ benefit\ program|with\ futsal\ voucher\ benefits|with\ the\ futsal\ voucher\ benefit|with\ the\ futsal\ voucher\ benefits|our\ futsal\ voucher\ benefit\ for\ staff|our\ futsal\ voucher\ benefits\ for\ staff|our\ futsal\ voucher\ benefit\ for\ employees|our\ futsal\ voucher\ benefit\ for\ team|your\ futsal\ voucher\ benefit\ for\ staff|futsal\ voucher\ benefits\ provided|futsal\ voucher\ benefit\ provided\ for\ staff|weekly\ futsal\ voucher\ benefit\ program|weekly\ futsal\ voucher\ benefits\ program|weekly\ futsal\ voucher\ benefit\ plan|daily\ futsal\ voucher\ benefit\ program|futsal\ voucher\ benefit\ for\ part\-timers|futsal\ voucher\ benefits\ for\ part\-timers|futsal\ voucher\ benefit\ for\ part\-time\ staff|futsal\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ futsal\ voucher\ benefit|complimentary\ futsal\ voucher\ benefits|futsal\ voucher\ benefit\ for\ vendors|futsal\ voucher\ benefits\ for\ vendors|futsal\ voucher\ benefit\ onsite|futsal\ voucher\ benefits\ onsite|futsal\ voucher\ benefit\ on\-site|futsal\ voucher\ benefit\ for\ seasonal\ staff|futsal\ voucher\ benefits\ for\ seasonal\ staff|futsal\ voucher\ benefit\ for\ temporary\ staff|futsal\ voucher\ benefits\ for\ temporary\ staff|futsal\ voucher\ benefit\ for\ contract\ staff|futsal\ voucher\ benefits\ for\ contract\ staff|futsal\ voucher\ benefits\ for\ on\-site\ staff|futsal\ voucher\ benefits\ for\ on\-site\ employees|futsal\ voucher\ benefits\ for\ hybrid\ staff|futsal\ voucher\ benefits\ for\ hybrid\ employees|futsal\ voucher\ benefit\ for\ hybrid\ team|futsal\ voucher\ benefits\ for\ hybrid\ team|futsal\ voucher\ benefits\ for\ remote\ workers|futsal\ voucher\ benefit\ for\ on\-site\ team|futsal\ voucher\ benefits\ for\ on\-site\ team|futsal\ voucher\ benefit\ for\ on\-site\ workers|futsal\ voucher\ benefits\ for\ on\-site\ workers|futsal\ voucher\ benefit\ included\ for\ everyone|futsal\ voucher\ benefits\ included\ for\ everyone|futsal\ voucher\ benefit\ \(free\)|futsal\ voucher\ benefits\ \(free\)|futsal\ voucher\ benefit\ for\ seasonal\ employees|futsal\ voucher\ benefit\ for\ temporary\ employees|seasonal\ futsal\ voucher\ benefit|temporary\ futsal\ voucher\ benefit|futsal\ voucher\ benefit\ for\ seasonal\ workers|futsal\ voucher\ benefits\ for\ seasonal\ workers|futsal\ voucher\ benefit\ for\ contract\ workers|futsal\ voucher\ benefits\ for\ contract\ workers|futsal\ voucher\ benefit\ for\ hybrid\ workers|futsal\ voucher\ benefits\ for\ hybrid\ workers|futsal\ voucher\ benefit\ options|futsal\ voucher\ benefits\ options|futsal\ voucher\ benefit\ option|futsal\ voucher\ benefit\ for\ volunteers|futsal\ voucher\ benefits\ for\ volunteers|futsal\ voucher\ benefits\?|futsal\ voucher\ benefits:|futsal\ voucher\ benefits\.|futsal\ voucher\ benefits!|futsal\ voucher\ benefits\)|futsal\ voucher\ benefit\ included\ for\ all|employees\ futsal\ voucher\ benefit|employees\ futsal\ voucher\ benefits|a\ futsal\ voucher\ benefit\ for\ employees|a\ futsal\ voucher\ benefit\ for\ staff|the\ futsal\ voucher\ benefit\ for\ employees|the\ futsal\ voucher\ benefit\ for\ staff|futsal\ voucher\ benefit\ for\ the\ whole\ team|futsal\ voucher\ benefits\ for\ the\ whole\ team|futsal\ voucher\ benefit\ for\ everybody|futsal\ voucher\ benefits\ for\ everybody|paid\ futsal\ voucher\ benefit|paid\ futsal\ voucher\ benefits|futsal\ voucher\ benefit\ reimbursement|futsal\ voucher\ benefits\ reimbursement|futsal\ voucher\ benefit\ for\ new\ staff|futsal\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ futsal\ voucher\ benefit|includes\ generous\ futsal\ voucher\ benefit|futsal\ voucher\ benefit\ for\ new\ employees|futsal\ voucher\ benefits\ for\ new\ employees|futsal\ voucher\ benefit\ for\ all|futsal\ voucher\ benefits\ for\ all|futsal\ voucher\ benefit\ for\ the\ staff|futsal\ voucher\ benefits\ for\ the\ staff|futsal\ voucher\ benefit\ for\ the\ employees|futsal\ voucher\ benefits\ for\ the\ employees|futsal\ voucher\ benefit\ for\ people|futsal\ voucher\ benefits\ for\ people|futsal\ voucher\ benefit\ for\ the\ office|futsal\ voucher\ benefits\ for\ the\ office|offers\ futsal\ voucher\ benefit|offers\ futsal\ voucher\ benefits|futsal\ voucher\ benefit\ at\ no\ cost|futsal\ voucher\ benefits\ at\ no\ cost|futsal\ voucher\ benefit\ annually|futsal\ voucher\ benefits\ annually|futsal\ voucher\ benefit\ yearly|futsal\ voucher\ benefits\ yearly|futsal\ voucher\ benefit\ for\ staff\ members|futsal\ voucher\ benefits\ for\ staff\ members|futsal\ voucher\ benefit\ of\ \$75|futsal\ voucher\ benefit\ of\ \$150|futsal\ voucher\ benefit\ of\ \$1000|yearly\ futsal\ voucher\ benefit|yearly\ futsal\ voucher\ benefits|we\ offer\ a\ futsal\ voucher\ benefit|we\ offer\ futsal\ voucher\ benefit|futsal\ voucher\ benefit\ applies|futsal\ voucher\ benefits\ apply|futsal\ voucher\ benefit\ eligibility|futsal\ voucher\ benefits\ eligibility|futsal\ voucher\ benefit\ for\ freelancers|futsal\ voucher\ benefits\ for\ freelancers|futsal\ voucher\ benefit\ for\ gig\ workers|futsal\ voucher\ benefit\ for\ shift\ workers|futsal\ voucher\ benefit\ for\ night\ staff|futsal\ voucher\ benefit\ for\ weekend\ staff|futsal\ voucher\ benefit\ for\ hourly\ staff|futsal\ voucher\ benefit\ for\ managers|futsal\ voucher\ benefit\ for\ directors|futsal\ voucher\ benefit\ for\ drivers|futsal\ voucher\ benefit\ for\ nurses|futsal\ voucher\ benefit\ for\ trainees|futsal\ voucher\ benefit\ for\ part\-time\ workers|futsal\ voucher\ benefits\ for\ part\-time\ workers|futsal\ voucher\ benefit\ for\ full\-time\ workers|futsal\ voucher\ benefits\ for\ full\-time\ workers|futsal\ voucher\ benefit\ for\ our\ contractors|futsal\ voucher\ benefits\ for\ our\ contractors|futsal\ voucher\ benefit\ of\ \$250|futsal\ voucher\ benefit\ of\ \$300|futsal\ voucher\ benefit\ worth\ \$100|futsal\ voucher\ benefit\ worth\ \$500|futsal\ voucher\ benefit\ up\ to\ \$100|futsal\ voucher\ benefits\ up\ to\ \$100|futsal\ voucher\ benefit\ \(monthly\)|futsal\ voucher\ benefits\ \(monthly\)|futsal\ voucher\ benefit\ \(remote\)|futsal\ voucher\ benefit\ \(for\ employees\)|futsal\ voucher\ benefit\ subsidy|futsal\ voucher\ benefit\ discount|futsal\ voucher\ benefit\ voucher|subsidized\ futsal\ voucher\ benefit|subsidized\ futsal\ voucher\ benefits|company\ futsal\ voucher\ benefit|company\ futsal\ voucher\ benefits|futsal\ voucher\ benefit\ –\ program|futsal\ voucher\ benefit\ –\ included|futsal\ voucher\ benefit!!|futsal\ voucher\ benefits!!|futsal\ voucher\ benefit!\?|futsal\ voucher\ benefit\ for\ students|futsal\ voucher\ benefits\ for\ students|futsal\ voucher\ benefit\ for\ learners|futsal\ voucher\ benefits\ for\ learners|futsal\ voucher\ benefit\ for\ pupils|futsal\ voucher\ benefit\ for\ teachers|futsal\ voucher\ benefit\ for\ parents|futsal\ voucher\ benefit\ for\ graduates|futsal\ voucher\ benefit\ for\ alumni|futsal\ voucher\ benefit\ for\ a\ student|student\ futsal\ voucher\ benefit|student\ futsal\ voucher\ benefits|futsal\ voucher\ benefit\ credit|futsal\ voucher\ benefits\ credit|futsal\ voucher\ benefit\ credits|futsal\ voucher\ benefit\ worth\ \$250|futsal\ voucher\ benefits\ worth\ \$250|futsal\ voucher\ benefit\ worth\ \$50|futsal\ voucher\ benefit\ worth\ \$200|futsal\ voucher\ benefit\ worth\ \$75|futsal\ voucher\ benefit\ worth\ \$150|futsal\ voucher\ benefit\ of\ \$500|futsal\ voucher\ benefits\ of\ \$500|futsal\ voucher\ benefit\ up\ to\ \$250|futsal\ voucher\ benefits\ up\ to\ \$250|futsal\ voucher\ benefit\ allowance|futsal\ voucher\ benefits\ allowance|futsal\ voucher\ benefit\ cashback|futsal\ voucher\ benefit\ rebate|futsal\ voucher\ benefit\ refund|futsal\ voucher\ benefit\-programs|futsal\ voucher\ benefits\-programs|futsal\ voucher\ benefit\-plans|futsal\ voucher\ benefit\-packages|futsal\ voucher\ benefit–program|futsal\ voucher\ benefit–programs|futsal\ voucher\ benefit–plan|futsal\ voucher\ benefit–plans|futsal\ voucher\ benefit–package|futsal\ voucher\ benefit–packages|futsal\ voucher\ benefits–program|futsal\ voucher\ benefits–programs|futsal\ voucher\ benefit—program|futsal\ voucher\ benefit—programs|futsal\ voucher\ benefit—plan|futsal\ voucher\ benefit—package|futsal\ voucher\ benefit\ \(staff\)|futsal\ voucher\ benefits\ \(staff\)|futsal\ voucher\ benefit\ \(employees\)|futsal\ voucher\ benefit\ \(team\)|futsal\ voucher\ benefit\ \(all\ staff\)|futsal\ voucher\ benefit\ \(everyone\)|futsal\ voucher\ benefit\ \(for\ staff\)|no\ futsal\ voucher\ benefit|no\ futsal\ voucher\ benefits|futsal\ voucher\ benefit\ policy|futsal\ voucher\ benefits\ policy|futsal\ voucher\ benefit\ policies|futsal\ voucher\ benefits–plan|futsal\ voucher\ benefits–plans|futsal\ voucher\ benefits–package|futsal\ voucher\ benefits–packages|futsal\ voucher\ benefits—program|futsal\ voucher\ benefits—programs|futsal\ voucher\ benefits—plan|futsal\ voucher\ benefits—plans|futsal\ voucher\ benefits—package|futsal\ voucher\ benefits—packages|futsal\ voucher\ benefit—plans|futsal\ voucher\ benefit—packages|futsal\ voucher\ benefit\-perk|futsal\ voucher\ benefit\-perks|futsal\ voucher\ benefits\-perk|futsal\ voucher\ benefit\-scheme|futsal\ voucher\ benefit\-schemes|futsal\ voucher\ benefit\-option|futsal\ voucher\ benefit\-options|futsal\ voucher\ benefit\-policy|futsal\ voucher\ benefit\-policies|futsal\ voucher\ benefit\-entitlement|futsal\ voucher\ benefit\-reimbursement|futsal\ voucher\ benefit\-stipend|futsal\ voucher\ benefit\-allowance|a\ futsal\ voucher\ benefit\ plan|a\ futsal\ voucher\ benefit\ plans|a\ futsal\ voucher\ benefit\ package|a\ futsal\ voucher\ benefit\ packages|a\ futsal\ voucher\ benefits\ plan|a\ futsal\ voucher\ benefits\ package|a\ futsal\ voucher\ benefit\ perk|a\ futsal\ voucher\ benefit\ scheme|a\ futsal\ voucher\ benefit\ policy|the\ futsal\ voucher\ benefit\ plan|the\ futsal\ voucher\ benefit\ package|the\ futsal\ voucher\ benefits\ plan|the\ futsal\ voucher\ benefits\ package|the\ futsal\ voucher\ benefit\ perk|the\ futsal\ voucher\ benefit\ scheme|futsal\ voucher\ benefit\ today|futsal\ voucher\ benefits\ today|futsal\ voucher\ benefit\ now|futsal\ voucher\ benefits\ now|futsal\ voucher\ benefit\ plan\ today|futsal\ voucher\ benefit\ program\ today|futsal\ voucher\ benefit\ of\ \$400|futsal\ voucher\ benefits\ of\ \$400|futsal\ voucher\ benefit\ worth\ \$400|futsal\ voucher\ benefits\ worth\ \$400|futsal\ voucher\ benefit\ up\ to\ \$400|futsal\ voucher\ benefits\ up\ to\ \$400|futsal\ voucher\ benefit\ of\ \$600|futsal\ voucher\ benefits\ of\ \$600|futsal\ voucher\ benefit\ worth\ \$600|futsal\ voucher\ benefits\ worth\ \$600|futsal\ voucher\ benefit\ up\ to\ \$600|futsal\ voucher\ benefits\ up\ to\ \$600|futsal\ voucher\ benefit\ of\ \$800|futsal\ voucher\ benefits\ of\ \$800|futsal\ voucher\ benefit\ worth\ \$800|futsal\ voucher\ benefits\ worth\ \$800|futsal\ voucher\ benefit\ up\ to\ \$800|futsal\ voucher\ benefits\ up\ to\ \$800|futsal\ voucher\ benefit\ for\ dads|futsal\ voucher\ benefits\ for\ dads|futsal\ voucher\ benefit\ for\ fathers|futsal\ voucher\ benefits\ for\ fathers|futsal\ voucher\ benefits\ for\ parents|futsal\ voucher\ benefit\ for\ crew|futsal\ voucher\ benefits\ for\ crew|futsal\ voucher\ benefit\ for\ aides|futsal\ voucher\ benefits\ for\ aides|futsal\ voucher\ benefit\ for\ temps|futsal\ voucher\ benefits\ for\ temps|futsal\ voucher\ benefit\ for\ helpers|futsal\ voucher\ benefits\ for\ helpers|futsal\ voucher\ benefit\ for\ apprentices|futsal\ voucher\ benefits\ for\ apprentices|futsal\ voucher\ benefit\ for\ applicants|futsal\ voucher\ benefits\ for\ applicants|futsal\ voucher\ benefit\ for\ candidates|futsal\ voucher\ benefits\ for\ candidates|futsal\ voucher\ benefit\ for\ executives|futsal\ voucher\ benefits\ for\ executives|futsal\ voucher\ benefit\ bonus|futsal\ voucher\ benefits\ bonus|futsal\ voucher\ benefit\ grant|futsal\ voucher\ benefits\ grant|futsal\ voucher\ benefit\ points|futsal\ voucher\ benefits\ points|futsal\ voucher\ benefit\ reward|futsal\ voucher\ benefits\ reward|futsal\ voucher\ benefit\ coverage|futsal\ voucher\ benefits\ coverage|futsal\ voucher\ benefit\ fund|futsal\ voucher\ benefits\ fund|futsal\ voucher\ benefit\ support|futsal\ voucher\ benefits\ support|additional\ futsal\ voucher\ benefit|additional\ futsal\ voucher\ benefits|extra\ futsal\ voucher\ benefit|extra\ futsal\ voucher\ benefits|futsal\ voucher\ benefit\ \$400|futsal\ voucher\ benefits\ \$400|futsal\ voucher\ benefit\ \$600|futsal\ voucher\ benefits\ \$600|futsal\ voucher\ benefit\ \$800|futsal\ voucher\ benefits\ \$800|futsal\ voucher\ benefit\ \$900|futsal\ voucher\ benefits\ \$900|futsal\ voucher\ benefit\ of\ \$900|futsal\ voucher\ benefits\ of\ \$900|futsal\ voucher\ benefit\ worth\ \$900|futsal\ voucher\ benefits\ worth\ \$900|futsal\ voucher\ benefit\ up\ to\ \$900|futsal\ voucher\ benefits\ up\ to\ \$900|futsal\ voucher\ benefit\ for\ moms|futsal\ voucher\ benefits\ for\ moms|futsal\ voucher\ benefit\ for\ mothers|futsal\ voucher\ benefits\ for\ mothers|futsal\ voucher\ benefit\ for\ kids|futsal\ voucher\ benefits\ for\ kids|futsal\ voucher\ benefit\ for\ children|futsal\ voucher\ benefits\ for\ children|futsal\ voucher\ benefit\ for\ seniors|futsal\ voucher\ benefits\ for\ seniors|futsal\ voucher\ benefit\ for\ retirees|futsal\ voucher\ benefits\ for\ retirees|futsal\ voucher\ benefit\ for\ veterans|futsal\ voucher\ benefits\ for\ veterans|futsal\ voucher\ benefit\ for\ spouses|futsal\ voucher\ benefits\ for\ spouses|futsal\ voucher\ benefit\ for\ partners|futsal\ voucher\ benefits\ for\ partners|futsal\ voucher\ benefit\ for\ families|futsal\ voucher\ benefits\ for\ families|futsal\ voucher\ benefit\ for\ dependents|futsal\ voucher\ benefits\ for\ dependents|futsal\ voucher\ benefit\ card|futsal\ voucher\ benefits\ card|futsal\ voucher\ benefit\ pass|futsal\ voucher\ benefits\ pass|futsal\ voucher\ benefit\ access|futsal\ voucher\ benefits\ access|futsal\ voucher\ benefit\ entry|futsal\ voucher\ benefits\ entry|futsal\ voucher\ benefit\ \$1000|futsal\ voucher\ benefits\ \$1000|futsal\ voucher\ benefit\ worth\ \$1000|futsal\ voucher\ benefits\ worth\ \$1000|futsal\ voucher\ benefit\ up\ to\ \$1000|futsal\ voucher\ benefits\ up\ to\ \$1000|futsal\ voucher\ benefit\ \$125|futsal\ voucher\ benefits\ \$125|futsal\ voucher\ benefit\ \$175|futsal\ voucher\ benefits\ \$175|futsal\ voucher\ benefit\ for\ grandparents|futsal\ voucher\ benefits\ for\ grandparents|futsal\ voucher\ benefit\ for\ toddlers|futsal\ voucher\ benefits\ for\ toddlers|futsal\ voucher\ benefit\ for\ infants|futsal\ voucher\ benefits\ for\ infants|futsal\ voucher\ benefit\ for\ babies|futsal\ voucher\ benefits\ for\ babies|futsal\ voucher\ benefit\ for\ teens|futsal\ voucher\ benefits\ for\ teens|futsal\ voucher\ benefit\ for\ teenagers|futsal\ voucher\ benefits\ for\ teenagers|futsal\ voucher\ benefit\ for\ adults|futsal\ voucher\ benefits\ for\ adults|futsal\ voucher\ benefit\ for\ women|futsal\ voucher\ benefits\ for\ women|futsal\ voucher\ benefit\ for\ men|futsal\ voucher\ benefits\ for\ men|futsal\ voucher\ benefit\ for\ girls|futsal\ voucher\ benefits\ for\ girls|futsal\ voucher\ benefit\ for\ boys|futsal\ voucher\ benefits\ for\ boys|futsal\ voucher\ benefit\ ticket|futsal\ voucher\ benefits\ ticket|futsal\ voucher\ benefits\ voucher|futsal\ voucher\ benefit\ membership|futsal\ voucher\ benefits\ membership|futsal\ voucher\ benefit\ subscription|futsal\ voucher\ benefits\ subscription|futsal\ voucher\ benefit\ \$1500|futsal\ voucher\ benefits\ \$1500|futsal\ voucher\ benefit\ worth\ \$1500|futsal\ voucher\ benefits\ worth\ \$1500|futsal\ voucher\ benefit\ up\ to\ \$1500|futsal\ voucher\ benefits\ up\ to\ \$1500|futsal\ voucher\ benefit\ \$225|futsal\ voucher\ benefits\ \$225|futsal\ voucher\ benefit\ \$275|futsal\ voucher\ benefits\ \$275|futsal\ voucher\ benefit\ is\ included|futsal\ voucher\ benefits\ are\ included|futsal\ voucher\ benefit\ is\ provided|futsal\ voucher\ benefits\ are\ provided|futsal\ voucher\ benefit\ \-\ included|futsal\ voucher\ benefits\ \-\ included|futsal\ voucher\ benefit\ \-\ provided|futsal\ voucher\ benefits\ \-\ provided|a\ monthly\ futsal\ voucher\ benefit|a\ monthly\ futsal\ voucher\ benefits|the\ monthly\ futsal\ voucher\ benefit|futsal\ voucher\ benefit\ per\ month|futsal\ voucher\ benefits\ per\ month|futsal\ voucher\ benefit\ per\ year|futsal\ voucher\ benefits\ per\ year|futsal\ voucher\ benefit\ \(worth\ \$100\)|futsal\ voucher\ benefits\ \(worth\ \$100\)|futsal\ voucher\ benefit\ \&\ more|futsal\ voucher\ benefits\ \&\ more|futsal\ voucher\ benefit\ from\ day\ one|futsal\ voucher\ benefits\ from\ day\ one|futsal\ voucher\ benefit\ for\ every\ employee|futsal\ voucher\ benefits\ for\ every\ employee|futsal\ voucher\ benefit\ for\ each\ employee|futsal\ voucher\ benefits\ for\ each\ employee|futsal\ voucher\ benefit\ for\ every\ worker|futsal\ voucher\ benefits\ for\ every\ worker|futsal\ voucher\ benefit\ for\ each\ worker|futsal\ voucher\ benefits\ for\ each\ worker|futsal\ voucher\ benefit\ for\ employee|futsal\ voucher\ benefits\ for\ employee|futsal\ voucher\ benefit\ for\ worker|futsal\ voucher\ benefits\ for\ worker|futsal\ voucher\ benefit\ for\ all\ the\ staff|futsal\ voucher\ benefits\ for\ all\ the\ staff|futsal\ voucher\ benefit\ for\ all\ the\ employees|futsal\ voucher\ benefits\ for\ all\ the\ employees|futsal\ voucher\ benefit\ perks|futsal\ voucher\ benefits\ perks|futsal\ voucher\ benefit\ weekly|futsal\ voucher\ benefits\ weekly|futsal\ voucher\ benefit\ \$700|futsal\ voucher\ benefits\ \$700|futsal\ voucher\ benefit\ \$500|futsal\ voucher\ benefits\ \$500|futsal\ voucher\ benefit\ worth\ \$950|futsal\ voucher\ benefits\ worth\ \$950|futsal\ voucher\ benefit\ worth\ \$700|futsal\ voucher\ benefits\ worth\ \$700|futsal\ voucher\ benefit\ up\ to\ \$700|futsal\ voucher\ benefits\ up\ to\ \$700|futsal\ voucher\ benefit\ for\ sons|futsal\ voucher\ benefits\ for\ sons|futsal\ voucher\ benefit\ for\ daughters|futsal\ voucher\ benefits\ for\ daughters|futsal\ voucher\ benefit\ for\ siblings|futsal\ voucher\ benefits\ for\ siblings|futsal\ voucher\ benefit\ for\ brothers|futsal\ voucher\ benefits\ for\ brothers|futsal\ voucher\ benefit\ for\ sisters|futsal\ voucher\ benefits\ for\ sisters|futsal\ voucher\ benefit\ for\ husbands|futsal\ voucher\ benefits\ for\ husbands|futsal\ voucher\ benefit\ for\ wives|futsal\ voucher\ benefits\ for\ wives|futsal\ voucher\ benefit\ for\ grandchildren|futsal\ voucher\ benefits\ for\ grandchildren|futsal\ voucher\ benefit\ for\ nieces|futsal\ voucher\ benefits\ for\ nieces|futsal\ voucher\ benefit\ for\ nephews|futsal\ voucher\ benefits\ for\ nephews|futsal\ voucher\ benefit\ for\ uncles|futsal\ voucher\ benefits\ for\ uncles|futsal\ voucher\ benefit\ for\ aunts|futsal\ voucher\ benefits\ for\ aunts|futsal\ voucher\ benefit\ for\ cousins|futsal\ voucher\ benefits\ for\ cousins|futsal\ voucher\ benefit\ wallet|futsal\ voucher\ benefits\ wallet|futsal\ voucher\ benefit\ gift|futsal\ voucher\ benefits\ gift|futsal\ voucher\ benefit\ coupon|futsal\ voucher\ benefits\ coupon|futsal\ voucher\ benefit\ deal|futsal\ voucher\ benefits\ deal|futsal\ voucher\ benefit\ credit\ card|futsal\ voucher\ benefits\ credit\ card|futsal\ voucher\ benefit\ gift\ card|futsal\ voucher\ benefits\ gift\ card|futsal\ voucher\ benefit\ \$2000|futsal\ voucher\ benefits\ \$2000|futsal\ voucher\ benefit\ worth\ \$2000|futsal\ voucher\ benefits\ worth\ \$2000|futsal\ voucher\ benefit\ up\ to\ \$2000|futsal\ voucher\ benefits\ up\ to\ \$2000|futsal\ voucher\ benefit\ \$325|futsal\ voucher\ benefits\ \$325|futsal\ voucher\ benefit\ \$375|futsal\ voucher\ benefits\ \$375|futsal\ voucher\ benefit…|futsal\ voucher\ benefits…|futsal\ voucher\ benefit\ …|futsal\ voucher\ benefits\ …|futsal\ voucher\ benefit\-|futsal\ voucher\ benefits\-|futsal\ voucher\ benefit\ \-|futsal\ voucher\ benefits\ \-|futsal\ voucher\ benefit–|futsal\ voucher\ benefits–|futsal\ voucher\ benefit—|futsal\ voucher\ benefits—|futsal\ voucher\ benefit\ wallet\ for\ employees|futsal\ voucher\ benefits\ wallet\ for\ employees|futsal\ voucher\ benefit\ wallet\ for\ staff|futsal\ voucher\ benefits\ wallet\ for\ staff|futsal\ voucher\ benefit\ for\ in\-laws|futsal\ voucher\ benefits\ for\ in\-laws|futsal\ voucher\ benefit\ for\ stepchildren|futsal\ voucher\ benefits\ for\ stepchildren|futsal\ voucher\ benefit\ for\ stepkids|futsal\ voucher\ benefits\ for\ stepkids|futsal\ voucher\ benefit\ for\ foster\ children|futsal\ voucher\ benefits\ for\ foster\ children|futsal\ voucher\ benefit\ for\ adopted\ children|futsal\ voucher\ benefits\ for\ adopted\ children|futsal\ voucher\ benefit\ for\ godchildren|futsal\ voucher\ benefits\ for\ godchildren|futsal\ voucher\ benefit\ for\ grandsons|futsal\ voucher\ benefits\ for\ grandsons|futsal\ voucher\ benefit\ for\ granddaughters|futsal\ voucher\ benefits\ for\ granddaughters|futsal\ voucher\ benefit\ for\ great\-grandchildren|futsal\ voucher\ benefits\ for\ great\-grandchildren|futsal\ voucher\ benefit\ for\ parents\-in\-law|futsal\ voucher\ benefits\ for\ parents\-in\-law|futsal\ voucher\ benefit\ for\ mothers\-in\-law|futsal\ voucher\ benefits\ for\ mothers\-in\-law|futsal\ voucher\ benefit\ for\ fathers\-in\-law|futsal\ voucher\ benefits\ for\ fathers\-in\-law|futsal\ voucher\ benefit\ for\ sisters\-in\-law|futsal\ voucher\ benefits\ for\ sisters\-in\-law|futsal\ voucher\ benefit\ for\ brothers\-in\-law|futsal\ voucher\ benefits\ for\ brothers\-in\-law|futsal\ voucher\ benefit\ check|futsal\ voucher\ benefits\ check|futsal\ voucher\ benefit\ payout|futsal\ voucher\ benefits\ payout|futsal\ voucher\ benefit\ app|futsal\ voucher\ benefits\ app|futsal\ voucher\ benefit\ portal|futsal\ voucher\ benefits\ portal|futsal\ voucher\ benefit\ account|futsal\ voucher\ benefits\ account|futsal\ voucher\ benefit\ balance|futsal\ voucher\ benefits\ balance|futsal\ voucher\ benefit\ \$2500|futsal\ voucher\ benefits\ \$2500|futsal\ voucher\ benefit\ worth\ \$2500|futsal\ voucher\ benefits\ worth\ \$2500|futsal\ voucher\ benefit\ up\ to\ \$2500|futsal\ voucher\ benefits\ up\ to\ \$2500|futsal\ voucher\ benefit\ \$100|futsal\ voucher\ benefits\ \$100|futsal\ voucher\ benefit\ \$425|futsal\ voucher\ benefits\ \$425|futsal\ voucher\ benefit\ \$475|futsal\ voucher\ benefits\ \$475|futsal\ voucher\ benefit\ each\ month|futsal\ voucher\ benefits\ each\ month|futsal\ voucher\ benefit\ every\ month|futsal\ voucher\ benefits\ every\ month|futsal\ voucher\ benefit\ each\ year|futsal\ voucher\ benefits\ each\ year|futsal\ voucher\ benefit\ every\ year|futsal\ voucher\ benefits\ every\ year|futsal\ voucher\ benefit\ each\ week|futsal\ voucher\ benefits\ each\ week|futsal\ voucher\ benefit\ every\ week|futsal\ voucher\ benefits\ every\ week|futsal\ voucher\ benefit\ each\ day|futsal\ voucher\ benefits\ each\ day|futsal\ voucher\ benefit\ every\ day|futsal\ voucher\ benefits\ every\ day|futsal\ voucher\ benefit\ per\ week|futsal\ voucher\ benefits\ per\ week|futsal\ voucher\ benefit\ per\ day|futsal\ voucher\ benefits\ per\ day|futsal\ voucher\ benefit;|futsal\ voucher\ benefits;|futsal\ voucher\ benefit,|futsal\ voucher\ benefits,|futsal\ voucher\ benefit\ check\ for\ employees|futsal\ voucher\ benefits\ check\ for\ employees|futsal\ voucher\ benefit\ account\ for\ staff|futsal\ voucher\ benefits\ account\ for\ staff|free\ futsal\ voucher\ benefits\ for\ all\ staff|free\ futsal\ voucher\ benefit\ for\ all\ employees|free\ futsal\ voucher\ benefits\ for\ all\ employees|free\ futsal\ voucher\ benefits\ for\ team|free\ futsal\ voucher\ benefit\ for\ volunteers|free\ futsal\ voucher\ benefits\ for\ volunteers|free\ futsal\ voucher\ benefit\ for\ workers|free\ futsal\ voucher\ benefits\ for\ workers|free\ futsal\ voucher\ benefit\ for\ everyone|free\ futsal\ voucher\ benefits\ for\ everyone|free\ futsal\ voucher\ benefit\ for\ team\ members|free\ futsal\ voucher\ benefits\ for\ team\ members|free\ futsal\ voucher\ benefit\ for\ colleagues|free\ futsal\ voucher\ benefits\ for\ colleagues|includes\ futsal\ voucher\ benefit\ for\ staff|includes\ futsal\ voucher\ benefits\ for\ staff|includes\ futsal\ voucher\ benefit\ for\ employees|includes\ futsal\ voucher\ benefits\ for\ employees|includes\ futsal\ voucher\ benefit\ for\ all\ staff|includes\ futsal\ voucher\ benefits\ for\ all\ staff|includes\ futsal\ voucher\ benefit\ for\ all\ employees|includes\ futsal\ voucher\ benefits\ for\ all\ employees|includes\ futsal\ voucher\ benefit\ for\ team|includes\ futsal\ voucher\ benefits\ for\ team|includes\ futsal\ voucher\ benefit\ for\ volunteers|includes\ futsal\ voucher\ benefits\ for\ volunteers|includes\ futsal\ voucher\ benefit\ for\ workers|includes\ futsal\ voucher\ benefits\ for\ workers|includes\ futsal\ voucher\ benefit\ for\ everyone|includes\ futsal\ voucher\ benefits\ for\ everyone|includes\ futsal\ voucher\ benefit\ for\ team\ members|includes\ futsal\ voucher\ benefits\ for\ team\ members|includes\ futsal\ voucher\ benefit\ for\ colleagues|includes\ futsal\ voucher\ benefits\ for\ colleagues|with\ futsal\ voucher\ benefit\ for\ staff|with\ futsal\ voucher\ benefits\ for\ staff|with\ futsal\ voucher\ benefit\ for\ employees|with\ futsal\ voucher\ benefits\ for\ employees|with\ futsal\ voucher\ benefit\ for\ all\ staff|with\ futsal\ voucher\ benefits\ for\ all\ staff|with\ futsal\ voucher\ benefit\ for\ all\ employees|with\ futsal\ voucher\ benefits\ for\ all\ employees|with\ futsal\ voucher\ benefit\ for\ team|with\ futsal\ voucher\ benefits\ for\ team|with\ futsal\ voucher\ benefit\ for\ volunteers|with\ futsal\ voucher\ benefits\ for\ volunteers|with\ futsal\ voucher\ benefit\ for\ workers|with\ futsal\ voucher\ benefits\ for\ workers|with\ futsal\ voucher\ benefit\ for\ everyone|with\ futsal\ voucher\ benefits\ for\ everyone|with\ futsal\ voucher\ benefit\ for\ team\ members|with\ futsal\ voucher\ benefits\ for\ team\ members|with\ futsal\ voucher\ benefit\ for\ colleagues|with\ futsal\ voucher\ benefits\ for\ colleagues|our\ futsal\ voucher\ benefits\ for\ employees|our\ futsal\ voucher\ benefit\ for\ all\ staff|our\ futsal\ voucher\ benefits\ for\ all\ staff|our\ futsal\ voucher\ benefit\ for\ all\ employees|our\ futsal\ voucher\ benefits\ for\ all\ employees|our\ futsal\ voucher\ benefits\ for\ team|our\ futsal\ voucher\ benefit\ for\ volunteers|our\ futsal\ voucher\ benefits\ for\ volunteers|our\ futsal\ voucher\ benefit\ for\ workers|our\ futsal\ voucher\ benefits\ for\ workers|our\ futsal\ voucher\ benefit\ for\ everyone|our\ futsal\ voucher\ benefits\ for\ everyone|our\ futsal\ voucher\ benefit\ for\ team\ members|our\ futsal\ voucher\ benefits\ for\ team\ members|our\ futsal\ voucher\ benefit\ for\ colleagues|our\ futsal\ voucher\ benefits\ for\ colleagues|your\ futsal\ voucher\ benefits\ for\ staff|your\ futsal\ voucher\ benefit\ for\ employees|your\ futsal\ voucher\ benefits\ for\ employees|your\ futsal\ voucher\ benefit\ for\ all\ staff|your\ futsal\ voucher\ benefits\ for\ all\ staff|your\ futsal\ voucher\ benefit\ for\ all\ employees|your\ futsal\ voucher\ benefits\ for\ all\ employees|your\ futsal\ voucher\ benefit\ for\ team|your\ futsal\ voucher\ benefits\ for\ team|your\ futsal\ voucher\ benefit\ for\ volunteers|your\ futsal\ voucher\ benefits\ for\ volunteers|your\ futsal\ voucher\ benefit\ for\ workers|your\ futsal\ voucher\ benefits\ for\ workers|your\ futsal\ voucher\ benefit\ for\ everyone|your\ futsal\ voucher\ benefits\ for\ everyone|your\ futsal\ voucher\ benefit\ for\ team\ members|your\ futsal\ voucher\ benefits\ for\ team\ members|your\ futsal\ voucher\ benefit\ for\ colleagues|your\ futsal\ voucher\ benefits\ for\ colleagues|futsal\ voucher\ benefit\ for\ widows|futsal\ voucher\ benefits\ for\ widows|futsal\ voucher\ benefit\ for\ widowers|futsal\ voucher\ benefits\ for\ widowers|futsal\ voucher\ benefit\ for\ orphans|futsal\ voucher\ benefits\ for\ orphans|futsal\ voucher\ benefit\ for\ foster\ parents|futsal\ voucher\ benefits\ for\ foster\ parents|futsal\ voucher\ benefit\ for\ single\ parents|futsal\ voucher\ benefits\ for\ single\ parents|futsal\ voucher\ benefit\ for\ new\ parents|futsal\ voucher\ benefits\ for\ new\ parents|futsal\ voucher\ benefit\ for\ expecting\ mothers|futsal\ voucher\ benefits\ for\ expecting\ mothers|futsal\ voucher\ benefit\ for\ pregnant\ women|futsal\ voucher\ benefits\ for\ pregnant\ women|futsal\ voucher\ benefit\ helpline|futsal\ voucher\ benefits\ helpline|futsal\ voucher\ benefit\ hotline|futsal\ voucher\ benefits\ hotline|futsal\ voucher\ benefit\ center|futsal\ voucher\ benefits\ center|futsal\ voucher\ benefit\ centre|futsal\ voucher\ benefits\ centre|futsal\ voucher\ benefit\ office|futsal\ voucher\ benefits\ office|futsal\ voucher\ benefit\ desk|futsal\ voucher\ benefits\ desk|futsal\ voucher\ benefit\ line|futsal\ voucher\ benefits\ line|futsal\ voucher\ benefit\ \$3000|futsal\ voucher\ benefits\ \$3000|futsal\ voucher\ benefit\ worth\ \$3000|futsal\ voucher\ benefits\ worth\ \$3000|futsal\ voucher\ benefit\ up\ to\ \$3000|futsal\ voucher\ benefits\ up\ to\ \$3000|futsal\ voucher\ benefit\ \$525|futsal\ voucher\ benefits\ \$525|futsal\ voucher\ benefit\ \$575|futsal\ voucher\ benefits\ \$575|futsal\ voucher\ benefit\ twice\ a\ month|futsal\ voucher\ benefits\ twice\ a\ month|futsal\ voucher\ benefit\ twice\ a\ year|futsal\ voucher\ benefits\ twice\ a\ year|futsal\ voucher\ benefit\ once\ a\ month|futsal\ voucher\ benefits\ once\ a\ month|futsal\ voucher\ benefit\ once\ a\ year|futsal\ voucher\ benefits\ once\ a\ year|futsal\ voucher\ benefit\.\.|futsal\ voucher\ benefits\.\.|free\ futsal\-voucher\ benefit|free\ futsal\-voucher\ benefits|includes\ futsal\-voucher\ benefit|includes\ futsal\-voucher\ benefits|with\ futsal\-voucher\ benefit|with\ futsal\-voucher\ benefits|our\ futsal\-voucher\ benefit|our\ futsal\-voucher\ benefits|your\ futsal\-voucher\ benefit|your\ futsal\-voucher\ benefits|a\ futsal\-voucher\ benefits|the\ futsal\-voucher\ benefit|monthly\ futsal\-voucher\ benefit|monthly\ futsal\-voucher\ benefits|annual\ futsal\-voucher\ benefit|annual\ futsal\-voucher\ benefits|generous\ futsal\-voucher\ benefit|generous\ futsal\-voucher\ benefits|paid\ futsal\-voucher\ benefit|paid\ futsal\-voucher\ benefits|futsal\-voucher\ benefits\ for\ employees|futsal\-voucher\ benefits\ for\ all\ staff|futsal\-voucher\ benefits\ for\ all\ employees|futsal\-voucher\ benefits\ for\ team|futsal\-voucher\ benefit\ for\ volunteers|futsal\-voucher\ benefits\ for\ volunteers|futsal\-voucher\ benefit\ for\ workers|futsal\-voucher\ benefits\ for\ workers|futsal\-voucher\ benefit\ for\ everyone|futsal\-voucher\ benefits\ for\ everyone|futsal\-voucher\ benefit\ for\ team\ members|futsal\-voucher\ benefits\ for\ team\ members|futsal\-voucher\ benefit\ for\ colleagues|futsal\-voucher\ benefits\ for\ colleagues|futsal\-voucher\ benefit\ for\ contractors|futsal\-voucher\ benefits\ for\ contractors|futsal\-voucher\ benefit\ for\ interns|futsal\-voucher\ benefits\ for\ interns|futsal\-voucher\ benefit\ package|futsal\-voucher\ benefits\ package|futsal\-voucher\ benefit\ scheme|futsal\-voucher\ benefits\ scheme|futsal\-voucher\ benefit\ policy|futsal\-voucher\ benefits\ policy|futsal\-voucher\ benefit\ perk|futsal\-voucher\ benefits\ perk|futsal\-voucher\ benefit\ options|futsal\-voucher\ benefits\ options|futsal\ voucher\ benefit\ \$3500|futsal\ voucher\ benefits\ \$3500|futsal\ voucher\ benefit\ worth\ \$3500|futsal\ voucher\ benefits\ worth\ \$3500|futsal\ voucher\ benefit\ up\ to\ \$3500|futsal\ voucher\ benefits\ up\ to\ \$3500|futsal\ voucher\ benefit\ \$625|futsal\ voucher\ benefits\ \$625|futsal\ voucher\ benefit\ \$675|futsal\ voucher\ benefits\ \$675|futsal\ voucher\ benefit\ for\ stepparents|futsal\ voucher\ benefits\ for\ stepparents|futsal\ voucher\ benefit\ for\ stepmothers|futsal\ voucher\ benefits\ for\ stepmothers|futsal\ voucher\ benefit\ for\ stepfathers|futsal\ voucher\ benefits\ for\ stepfathers|futsal\ voucher\ benefit\ for\ godparents|futsal\ voucher\ benefits\ for\ godparents|futsal\ voucher\ benefit\ for\ godmothers|futsal\ voucher\ benefits\ for\ godmothers|futsal\ voucher\ benefit\ for\ godfathers|futsal\ voucher\ benefits\ for\ godfathers|futsal\ voucher\ benefit\ for\ boyfriends|futsal\ voucher\ benefits\ for\ boyfriends|futsal\ voucher\ benefit\ for\ girlfriends|futsal\ voucher\ benefits\ for\ girlfriends|futsal\ voucher\ benefit\ marketplace|futsal\ voucher\ benefits\ marketplace|futsal\ voucher\ benefit\ store|futsal\ voucher\ benefits\ store|futsal\ voucher\ benefit\ shop|futsal\ voucher\ benefits\ shop|futsal\ voucher\ benefit\ catalog|futsal\ voucher\ benefits\ catalog|futsal\ voucher\ benefit\ catalogue|futsal\ voucher\ benefits\ catalogue|futsal\ voucher\ benefit\ directory|futsal\ voucher\ benefits\ directory|futsal\ voucher\ benefit\ guide|futsal\ voucher\ benefits\ guide|futsal\ voucher\ benefit\ handbook|futsal\ voucher\ benefits\ handbook|futsal\ voucher\ benefit\ every\ other\ month|futsal\ voucher\ benefits\ every\ other\ month|futsal\ voucher\ benefit\ every\ other\ year|futsal\ voucher\ benefits\ every\ other\ year|futsal\ voucher\ benefit\ every\ other\ week|futsal\ voucher\ benefits\ every\ other\ week|futsal\ voucher\ benefit\ twice\ weekly|futsal\ voucher\ benefits\ twice\ weekly|futsal\ voucher\ benefit\ twice\ monthly|futsal\ voucher\ benefits\ twice\ monthly|futsal\ voucher\ benefit\ twice\ yearly|futsal\ voucher\ benefits\ twice\ yearly|futsal\ voucher\ benefit\ once\ weekly|futsal\ voucher\ benefits\ once\ weekly|futsal\ voucher\ benefits\.\.\.|"futsal\ voucher\ benefit"|"futsal\ voucher\ benefits"|'futsal\ voucher\ benefit'|'futsal\ voucher\ benefits'|“futsal\ voucher\ benefit”|“futsal\ voucher\ benefits”|‘futsal\ voucher\ benefit’|‘futsal\ voucher\ benefits’|\[futsal\ voucher\ benefit\]|\[futsal\ voucher\ benefits\]|\{futsal\ voucher\ benefit\}|\{futsal\ voucher\ benefits\}|«futsal\ voucher\ benefit»|«futsal\ voucher\ benefits»|\(futsal\ voucher\ benefit|\(futsal\ voucher\ benefits|\[futsal\ voucher\ benefit|\[futsal\ voucher\ benefits|futsal​\ voucher\ benefit|futsal​\ voucher\ benefits|futsal\ voucher\ bene​fit|futsal\ voucher\ bene​fits|futsal‌\ voucher\ benefit|futsal‌\ voucher\ benefits|futsal\ voucher\ bene‌fit|futsal\ voucher\ bene‌fits|futsal‍\ voucher\ benefit|futsal‍\ voucher\ benefits|futsal\ voucher\ bene‍fit|futsal\ voucher\ bene‍fits|futsal­\ voucher\ benefit|futsal­\ voucher\ benefits|futsal\ voucher\ bene­fit|futsal\ voucher\ bene­fits|futsal⁠\ voucher\ benefit|futsal⁠\ voucher\ benefits|futsal\ voucher\ bene⁠fit|futsal\ voucher\ bene⁠fits|futsal﻿\ voucher\ benefit|futsal﻿\ voucher\ benefits|futsal\ voucher\ bene﻿fit|futsal\ voucher\ bene﻿fits|futsal\ voucher\ benefit\ \&\ perks|futsal\ voucher\ benefits\ \&\ perks|futsal\ voucher\ benefit\ \+\ perks|futsal\ voucher\ benefits\ \+\ perks|futsal\ voucher\ benefit\ \&\ benefits|futsal\ voucher\ benefits\ \&\ benefits|futsal\ voucher\ benefit\ \+\ benefits|futsal\ voucher\ benefits\ \+\ benefits|futsal\ voucher\ benefit\ \&\ extras|futsal\ voucher\ benefits\ \&\ extras|futsal\ voucher\ benefit\ \+\ extras|futsal\ voucher\ benefits\ \+\ extras|plus\ futsal\ voucher\ benefit|plus\ futsal\ voucher\ benefits|plus\ futsal\ voucher\ benefit\ program|plus\ futsal\ voucher\ benefits\ program|also\ futsal\ voucher\ benefit|also\ futsal\ voucher\ benefits|also\ futsal\ voucher\ benefit\ program|also\ futsal\ voucher\ benefits\ program|our\ futsal\ voucher\ benefit\ scheme|our\ futsal\ voucher\ benefits\ scheme|our\ futsal\ voucher\ benefit\ perk|our\ futsal\ voucher\ benefits\ perk|your\ futsal\ voucher\ benefits\ program|your\ futsal\ voucher\ benefits\ plan|your\ futsal\ voucher\ benefit\ package|your\ futsal\ voucher\ benefits\ package|your\ futsal\ voucher\ benefit\ scheme|your\ futsal\ voucher\ benefits\ scheme|your\ futsal\ voucher\ benefit\ perk|your\ futsal\ voucher\ benefits\ perk|the\ futsal\ voucher\ benefits\ program|the\ futsal\ voucher\ benefits\ scheme|the\ futsal\ voucher\ benefits\ perk|a\ futsal\ voucher\ benefits\ scheme|a\ futsal\ voucher\ benefits\ perk|free\ futsal\ voucher\ benefit\ package|free\ futsal\ voucher\ benefits\ package|free\ futsal\ voucher\ benefit\ scheme|free\ futsal\ voucher\ benefits\ scheme|free\ futsal\ voucher\ benefit\ perk|free\ futsal\ voucher\ benefits\ perk|staff\ futsal\ voucher\ benefits\ program|staff\ futsal\ voucher\ benefit\ plan|staff\ futsal\ voucher\ benefits\ plan|staff\ futsal\ voucher\ benefit\ package|staff\ futsal\ voucher\ benefits\ package|staff\ futsal\ voucher\ benefit\ scheme|staff\ futsal\ voucher\ benefits\ scheme|staff\ futsal\ voucher\ benefit\ perk|staff\ futsal\ voucher\ benefits\ perk|employee\ futsal\ voucher\ benefits\ plan|employee\ futsal\ voucher\ benefit\ package|employee\ futsal\ voucher\ benefits\ package|employee\ futsal\ voucher\ benefit\ scheme|employee\ futsal\ voucher\ benefits\ scheme|employee\ futsal\ voucher\ benefit\ perk|employee\ futsal\ voucher\ benefits\ perk|monthly\ futsal\ voucher\ benefit\ scheme|monthly\ futsal\ voucher\ benefits\ scheme|monthly\ futsal\ voucher\ benefit\ perk|monthly\ futsal\ voucher\ benefits\ perk|annual\ futsal\ voucher\ benefits\ program|annual\ futsal\ voucher\ benefits\ plan|annual\ futsal\ voucher\ benefits\ package|annual\ futsal\ voucher\ benefit\ scheme|annual\ futsal\ voucher\ benefits\ scheme|annual\ futsal\ voucher\ benefit\ perk|annual\ futsal\ voucher\ benefits\ perk|generous\ futsal\ voucher\ benefits\ plan|generous\ futsal\ voucher\ benefits\ package|generous\ futsal\ voucher\ benefit\ scheme|generous\ futsal\ voucher\ benefits\ scheme|generous\ futsal\ voucher\ benefit\ perk|generous\ futsal\ voucher\ benefits\ perk|paid\ futsal\ voucher\ benefit\ program|paid\ futsal\ voucher\ benefits\ program|paid\ futsal\ voucher\ benefit\ plan|paid\ futsal\ voucher\ benefits\ plan|paid\ futsal\ voucher\ benefit\ package|paid\ futsal\ voucher\ benefits\ package|paid\ futsal\ voucher\ benefit\ scheme|paid\ futsal\ voucher\ benefits\ scheme|paid\ futsal\ voucher\ benefit\ perk|paid\ futsal\ voucher\ benefits\ perk|includes\ futsal\ voucher\ benefits\ program|includes\ futsal\ voucher\ benefit\ plan|includes\ futsal\ voucher\ benefits\ plan|includes\ futsal\ voucher\ benefit\ package|includes\ futsal\ voucher\ benefits\ package|includes\ futsal\ voucher\ benefit\ scheme|includes\ futsal\ voucher\ benefits\ scheme|includes\ futsal\ voucher\ benefit\ perk|includes\ futsal\ voucher\ benefits\ perk|with\ futsal\ voucher\ benefit\ program|with\ futsal\ voucher\ benefits\ program|with\ futsal\ voucher\ benefit\ plan|with\ futsal\ voucher\ benefits\ plan|with\ futsal\ voucher\ benefit\ package|with\ futsal\ voucher\ benefits\ package|with\ futsal\ voucher\ benefit\ scheme|with\ futsal\ voucher\ benefits\ scheme|with\ futsal\ voucher\ benefit\ perk|with\ futsal\ voucher\ benefits\ perk|futsal\ voucher\ benefit\ for\ fiances|futsal\ voucher\ benefits\ for\ fiances|futsal\ voucher\ benefit\ for\ fiancees|futsal\ voucher\ benefits\ for\ fiancees|futsal\ voucher\ benefit\ for\ roommates|futsal\ voucher\ benefits\ for\ roommates|futsal\ voucher\ benefit\ for\ housemates|futsal\ voucher\ benefits\ for\ housemates|futsal\ voucher\ benefit\ for\ neighbors|futsal\ voucher\ benefits\ for\ neighbors|futsal\ voucher\ benefit\ for\ neighbours|futsal\ voucher\ benefits\ for\ neighbours|futsal\ voucher\ benefit\ for\ guests|futsal\ voucher\ benefits\ for\ guests|futsal\ voucher\ benefit\ for\ visitors|futsal\ voucher\ benefits\ for\ visitors|futsal\ voucher\ benefit\ lounge|futsal\ voucher\ benefits\ lounge|futsal\ voucher\ benefit\ room|futsal\ voucher\ benefits\ room|futsal\ voucher\ benefit\ space|futsal\ voucher\ benefits\ space|futsal\ voucher\ benefit\ area|futsal\ voucher\ benefits\ area|futsal\ voucher\ benefit\ zone|futsal\ voucher\ benefits\ zone|futsal\ voucher\ benefit\ corner|futsal\ voucher\ benefits\ corner|futsal\ voucher\ benefit\ hub|futsal\ voucher\ benefits\ hub|futsal\ voucher\ benefit\ club|futsal\ voucher\ benefits\ club|futsal\ voucher\ benefit\ \$4000|futsal\ voucher\ benefits\ \$4000|futsal\ voucher\ benefit\ worth\ \$4000|futsal\ voucher\ benefits\ worth\ \$4000|futsal\ voucher\ benefit\ up\ to\ \$4000|futsal\ voucher\ benefits\ up\ to\ \$4000|futsal\ voucher\ benefit\ \$725|futsal\ voucher\ benefits\ \$725|futsal\ voucher\ benefit\ \$775|futsal\ voucher\ benefits\ \$775|futsal\ voucher\ benefit\ every\ fortnight|futsal\ voucher\ benefits\ every\ fortnight|futsal\ voucher\ benefit\ fortnightly|futsal\ voucher\ benefits\ fortnightly|futsal\ voucher\ benefit\ biweekly|futsal\ voucher\ benefits\ biweekly|futsal\ voucher\ benefit\ every\ two\ weeks|futsal\ voucher\ benefits\ every\ two\ weeks|futsal\ voucher\ benefit\ every\ two\ months|futsal\ voucher\ benefits\ every\ two\ months|futsal\ voucher\ benefit\~|futsal\ voucher\ benefits\~|futsal\ voucher\ benefit\*|futsal\ voucher\ benefits\*|futsal\ voucher\ benefit\ for\ landlords|futsal\ voucher\ benefits\ for\ landlords|futsal\ voucher\ benefit\ for\ landladies|futsal\ voucher\ benefits\ for\ landladies|futsal\ voucher\ benefit\ for\ tenants|futsal\ voucher\ benefits\ for\ tenants|futsal\ voucher\ benefit\ for\ renters|futsal\ voucher\ benefits\ for\ renters|futsal\ voucher\ benefit\ for\ homeowners|futsal\ voucher\ benefits\ for\ homeowners|futsal\ voucher\ benefit\ for\ residents|futsal\ voucher\ benefits\ for\ residents|futsal\ voucher\ benefit\ for\ occupants|futsal\ voucher\ benefits\ for\ occupants|futsal\ voucher\ benefit\ for\ dwellers|futsal\ voucher\ benefits\ for\ dwellers|futsal\ voucher\ benefit\ for\ lodgers|futsal\ voucher\ benefits\ for\ lodgers|futsal\ voucher\ benefit\ for\ boarders|futsal\ voucher\ benefits\ for\ boarders|futsal\ voucher\ benefit\ arena|futsal\ voucher\ benefits\ arena|futsal\ voucher\ benefit\ stadium|futsal\ voucher\ benefits\ stadium|futsal\ voucher\ benefit\ venue|futsal\ voucher\ benefits\ venue|futsal\ voucher\ benefit\ campus|futsal\ voucher\ benefits\ campus|futsal\ voucher\ benefit\ facility|futsal\ voucher\ benefits\ facility|futsal\ voucher\ benefit\ complex|futsal\ voucher\ benefits\ complex|futsal\ voucher\ benefit\ pavilion|futsal\ voucher\ benefits\ pavilion|futsal\ voucher\ benefit\ terrace|futsal\ voucher\ benefits\ terrace|futsal\ voucher\ benefit\ balcony|futsal\ voucher\ benefits\ balcony|futsal\ voucher\ benefit\ deck|futsal\ voucher\ benefits\ deck|futsal\ voucher\ benefit\ patio|futsal\ voucher\ benefits\ patio|futsal\ voucher\ benefit\ \$4500|futsal\ voucher\ benefits\ \$4500|futsal\ voucher\ benefit\ worth\ \$4500|futsal\ voucher\ benefits\ worth\ \$4500|futsal\ voucher\ benefit\ up\ to\ \$4500|futsal\ voucher\ benefits\ up\ to\ \$4500|futsal\ voucher\ benefit\ \$825|futsal\ voucher\ benefits\ \$825|futsal\ voucher\ benefit\ \$875|futsal\ voucher\ benefits\ \$875|futsal\ voucher\ benefit\ each\ quarter|futsal\ voucher\ benefits\ each\ quarter|futsal\ voucher\ benefit\ per\ quarter|futsal\ voucher\ benefits\ per\ quarter|futsal\ voucher\ benefit\ every\ semester|futsal\ voucher\ benefits\ every\ semester|futsal\ voucher\ benefit\ each\ semester|futsal\ voucher\ benefits\ each\ semester|futsal\ voucher\ benefit\ per\ semester|futsal\ voucher\ benefits\ per\ semester|futsal\ voucher\ benefit\ every\ trimester|futsal\ voucher\ benefits\ every\ trimester|futsal\ voucher\ benefit\^|futsal\ voucher\ benefits\^|futsal\ voucher\ benefit\#|futsal\ voucher\ benefits\#|futsal\ voucher\ benefit@|futsal\ voucher\ benefits@|•futsal\ voucher\ benefit|•futsal\ voucher\ benefits|\*\ futsal\ voucher\ benefit|\*\ futsal\ voucher\ benefits|>\ futsal\ voucher\ benefit|>\ futsal\ voucher\ benefits|—\ futsal\ voucher\ benefit|—\ futsal\ voucher\ benefits|–\ futsal\ voucher\ benefit|–\ futsal\ voucher\ benefits|enjoy\ futsal\ voucher\ benefit|enjoy\ futsal\ voucher\ benefits|enjoy\ futsal\ voucher\ benefit\ program|enjoy\ futsal\ voucher\ benefits\ program|get\ futsal\ voucher\ benefit|get\ futsal\ voucher\ benefits|get\ futsal\ voucher\ benefit\ program|get\ futsal\ voucher\ benefits\ program|receive\ futsal\ voucher\ benefit|receive\ futsal\ voucher\ benefits|receive\ futsal\ voucher\ benefit\ program|receive\ futsal\ voucher\ benefits\ program|offering\ futsal\ voucher\ benefit|offering\ futsal\ voucher\ benefits|offering\ futsal\ voucher\ benefit\ program|offering\ futsal\ voucher\ benefits\ program|providing\ futsal\ voucher\ benefit|providing\ futsal\ voucher\ benefits|providing\ futsal\ voucher\ benefit\ program|providing\ futsal\ voucher\ benefits\ program|featuring\ futsal\ voucher\ benefit|featuring\ futsal\ voucher\ benefits|featuring\ futsal\ voucher\ benefit\ program|featuring\ futsal\ voucher\ benefits\ program|futsal\ voucher\ benefit\ \&\ rewards|futsal\ voucher\ benefits\ \&\ rewards|futsal\ voucher\ benefit\ \+\ rewards|futsal\ voucher\ benefits\ \+\ rewards|futsal\ voucher\ benefit\ \&\ savings|futsal\ voucher\ benefits\ \&\ savings|futsal\ voucher\ benefit\ \+\ savings|futsal\ voucher\ benefits\ \+\ savings|futsal\ voucher\ benefit\ \&\ discounts|futsal\ voucher\ benefits\ \&\ discounts|futsal\ voucher\ benefit\ \+\ discounts|futsal\ voucher\ benefits\ \+\ discounts|‹futsal\ voucher\ benefit›|‹futsal\ voucher\ benefits›|„futsal\ voucher\ benefit“|„futsal\ voucher\ benefits“|〈futsal\ voucher\ benefit〉|〈futsal\ voucher\ benefits〉|​futsal\ voucher\ benefit|​futsal\ voucher\ benefits|futsal\ voucher\ benefit​|futsal\ voucher\ benefits​|⁠futsal\ voucher\ benefit|⁠futsal\ voucher\ benefits|futsal\ voucher\ benefit⁠|futsal\ voucher\ benefits⁠|﻿futsal\ voucher\ benefit|﻿futsal\ voucher\ benefits|futsal\ voucher\ benefit﻿|futsal\ voucher\ benefits﻿|great\ futsal\ voucher\ benefit|great\ futsal\ voucher\ benefits|great\ futsal\ voucher\ benefit\ program|discounted\ futsal\ voucher\ benefit|discounted\ futsal\ voucher\ benefits|discounted\ futsal\ voucher\ benefit\ program|employer\-paid\ futsal\ voucher\ benefit|employer\-paid\ futsal\ voucher\ benefits|employer\-paid\ futsal\ voucher\ benefit\ program|company\-paid\ futsal\ voucher\ benefit|company\-paid\ futsal\ voucher\ benefits|company\-paid\ futsal\ voucher\ benefit\ program|exclusive\ futsal\ voucher\ benefit|exclusive\ futsal\ voucher\ benefits|exclusive\ futsal\ voucher\ benefit\ program|premium\ futsal\ voucher\ benefit|premium\ futsal\ voucher\ benefits|premium\ futsal\ voucher\ benefit\ program|futsal\ voucher\ benefit\ after\ probation|futsal\ voucher\ benefits\ after\ probation|futsal\ voucher\ benefit\ for\ part\-time\ employees|futsal\ voucher\ benefits\ for\ part\-time\ employees|futsal\ voucher\ benefit\ for\ full\-time\ employees|futsal\ voucher\ benefits\ for\ full\-time\ employees|futsal\ voucher\ benefit\?\?|futsal\ voucher\ benefits\?\?|futsal\ voucher\ benefits!\?|futsal\ voucher\ benefit\ for\ customers|futsal\ voucher\ benefits\ for\ customers|futsal\ voucher\ benefit\ for\ clients|futsal\ voucher\ benefits\ for\ clients|futsal\ voucher\ benefits\ for\ members|futsal\ voucher\ benefit\ for\ subscribers|futsal\ voucher\ benefits\ for\ subscribers|futsal\ voucher\ benefit\ for\ patrons|futsal\ voucher\ benefits\ for\ patrons|futsal\ voucher\ benefit\ for\ shoppers|futsal\ voucher\ benefits\ for\ shoppers|futsal\ voucher\ benefit\ for\ buyers|futsal\ voucher\ benefits\ for\ buyers|futsal\ voucher\ benefit\ for\ users|futsal\ voucher\ benefits\ for\ users|futsal\ voucher\ benefit\ studio|futsal\ voucher\ benefits\ studio|futsal\ voucher\ benefit\ gymnasium|futsal\ voucher\ benefits\ gymnasium|futsal\ voucher\ benefit\ courtyard|futsal\ voucher\ benefits\ courtyard|futsal\ voucher\ benefit\ garden|futsal\ voucher\ benefits\ garden|futsal\ voucher\ benefit\ rooftop|futsal\ voucher\ benefits\ rooftop|futsal\ voucher\ benefit\ clubhouse|futsal\ voucher\ benefits\ clubhouse|futsal\ voucher\ benefit\ lodge|futsal\ voucher\ benefits\ lodge|futsal\ voucher\ benefit\ resort|futsal\ voucher\ benefits\ resort|futsal\ voucher\ benefit\ \$5000|futsal\ voucher\ benefits\ \$5000|futsal\ voucher\ benefit\ worth\ \$5000|futsal\ voucher\ benefits\ worth\ \$5000|futsal\ voucher\ benefit\ up\ to\ \$5000|futsal\ voucher\ benefits\ up\ to\ \$5000|futsal\ voucher\ benefit\ \$925|futsal\ voucher\ benefits\ \$925|futsal\ voucher\ benefit\ \$975|futsal\ voucher\ benefits\ \$975|futsal\ voucher\ benefit\ per\ annum|futsal\ voucher\ benefits\ per\ annum|futsal\ voucher\ benefit\ each\ trimester|futsal\ voucher\ benefits\ each\ trimester|futsal\ voucher\ benefit\ per\ trimester|futsal\ voucher\ benefits\ per\ trimester|futsal\ voucher\ benefit\ every\ academic\ year|futsal\ voucher\ benefits\ every\ academic\ year|futsal\ voucher\ benefit\ each\ academic\ year|futsal\ voucher\ benefits\ each\ academic\ year|claim\ futsal\ voucher\ benefit|claim\ futsal\ voucher\ benefits|redeem\ futsal\ voucher\ benefit|redeem\ futsal\ voucher\ benefits|unlock\ futsal\ voucher\ benefit|unlock\ futsal\ voucher\ benefits|access\ futsal\ voucher\ benefit|access\ futsal\ voucher\ benefits|explore\ futsal\ voucher\ benefit|explore\ futsal\ voucher\ benefits|discover\ futsal\ voucher\ benefit|discover\ futsal\ voucher\ benefits|futsal\ voucher\ benefit\ \&\ bonuses|futsal\ voucher\ benefits\ \&\ bonuses|futsal\ voucher\ benefit\ \+\ bonuses|futsal\ voucher\ benefits\ \+\ bonuses|futsal\ voucher\ benefit\ \&\ offers|futsal\ voucher\ benefits\ \&\ offers|futsal\ voucher\ benefit\ \+\ offers|futsal\ voucher\ benefits\ \+\ offers|futsal\ voucher\ benefit\ \&\ deals|futsal\ voucher\ benefits\ \&\ deals|futsal\ voucher\ benefit\ \+\ deals|futsal\ voucher\ benefits\ \+\ deals|《futsal\ voucher\ benefit》|《futsal\ voucher\ benefits》|「futsal\ voucher\ benefit」|「futsal\ voucher\ benefits」|【futsal\ voucher\ benefit】|【futsal\ voucher\ benefits】|futsal\ voucher\ benefit%|futsal\ voucher\ benefits%|amazing\ futsal\ voucher\ benefit|amazing\ futsal\ voucher\ benefits|amazing\ futsal\ voucher\ benefit\ program|wonderful\ futsal\ voucher\ benefit|wonderful\ futsal\ voucher\ benefits|wonderful\ futsal\ voucher\ benefit\ program|outstanding\ futsal\ voucher\ benefit|outstanding\ futsal\ voucher\ benefits|outstanding\ futsal\ voucher\ benefit\ program|exceptional\ futsal\ voucher\ benefit|exceptional\ futsal\ voucher\ benefits|exceptional\ futsal\ voucher\ benefit\ program|special\ futsal\ voucher\ benefit|special\ futsal\ voucher\ benefits|special\ futsal\ voucher\ benefit\ program|unique\ futsal\ voucher\ benefit|unique\ futsal\ voucher\ benefits|unique\ futsal\ voucher\ benefit\ program|\$200\ futsal\ voucher\ benefit|\$200\ futsal\ voucher\ benefits|\$500\ futsal\ voucher\ benefit|\$500\ futsal\ voucher\ benefits|futsal\ voucher\ benefit\ up\ to\ \$500|futsal\ voucher\ benefits\ up\ to\ \$500|futsal\ voucher\ benefit\ on\ fridays|futsal\ voucher\ benefits\ on\ fridays|futsal\ voucher\ benefit\ on\ weekends|futsal\ voucher\ benefits\ on\ weekends|futsal\ voucher\ benefit\ every\ friday|futsal\ voucher\ benefit\ each\ friday|futsal\ voucher\ benefit\ for\ athletes|futsal\ voucher\ benefits\ for\ athletes|futsal\ voucher\ benefit\ for\ players|futsal\ voucher\ benefits\ for\ players|futsal\ voucher\ benefit\ for\ coaches|futsal\ voucher\ benefits\ for\ coaches|futsal\ voucher\ benefit\ for\ referees|futsal\ voucher\ benefits\ for\ referees|futsal\ voucher\ benefit\ for\ spectators|futsal\ voucher\ benefits\ for\ spectators|futsal\ voucher\ benefit\ for\ fans|futsal\ voucher\ benefits\ for\ fans|futsal\ voucher\ benefit\ for\ supporters|futsal\ voucher\ benefits\ for\ supporters|futsal\ voucher\ benefit\ field|futsal\ voucher\ benefits\ field|futsal\ voucher\ benefit\ court|futsal\ voucher\ benefits\ court|futsal\ voucher\ benefit\ pitch|futsal\ voucher\ benefits\ pitch|futsal\ voucher\ benefit\ rink|futsal\ voucher\ benefits\ rink|futsal\ voucher\ benefit\ pool|futsal\ voucher\ benefits\ pool|futsal\ voucher\ benefit\ track|futsal\ voucher\ benefits\ track|futsal\ voucher\ benefit\ trail|futsal\ voucher\ benefits\ trail|futsal\ voucher\ benefit\ beach|futsal\ voucher\ benefits\ beach|futsal\ voucher\ benefit\ \$5500|futsal\ voucher\ benefits\ \$5500|futsal\ voucher\ benefit\ worth\ \$5500|futsal\ voucher\ benefits\ worth\ \$5500|futsal\ voucher\ benefit\ up\ to\ \$5500|futsal\ voucher\ benefits\ up\ to\ \$5500|futsal\ voucher\ benefit\ \$1025|futsal\ voucher\ benefits\ \$1025|futsal\ voucher\ benefit\ \$1075|futsal\ voucher\ benefits\ \$1075|futsal\ voucher\ benefit\ each\ season|futsal\ voucher\ benefits\ each\ season|futsal\ voucher\ benefit\ per\ season|futsal\ voucher\ benefits\ per\ season|futsal\ voucher\ benefit\ every\ term|futsal\ voucher\ benefits\ every\ term|futsal\ voucher\ benefit\ each\ term|futsal\ voucher\ benefits\ each\ term|futsal\ voucher\ benefit\ per\ term|futsal\ voucher\ benefits\ per\ term|join\ futsal\ voucher\ benefit|join\ futsal\ voucher\ benefits|try\ futsal\ voucher\ benefit|try\ futsal\ voucher\ benefits|book\ futsal\ voucher\ benefit|book\ futsal\ voucher\ benefits|reserve\ futsal\ voucher\ benefit|reserve\ futsal\ voucher\ benefits|schedule\ futsal\ voucher\ benefit|schedule\ futsal\ voucher\ benefits|attend\ futsal\ voucher\ benefit|attend\ futsal\ voucher\ benefits|futsal\ voucher\ benefit\ \&\ prizes|futsal\ voucher\ benefits\ \&\ prizes|futsal\ voucher\ benefit\ \+\ prizes|futsal\ voucher\ benefits\ \+\ prizes|futsal\ voucher\ benefit\ \&\ gifts|futsal\ voucher\ benefits\ \&\ gifts|futsal\ voucher\ benefit\ \+\ gifts|futsal\ voucher\ benefits\ \+\ gifts|futsal\ voucher\ benefit\ \&\ treats|futsal\ voucher\ benefits\ \&\ treats|futsal\ voucher\ benefit\ \+\ treats|futsal\ voucher\ benefits\ \+\ treats|〔futsal\ voucher\ benefit〕|〔futsal\ voucher\ benefits〕|『futsal\ voucher\ benefit』|『futsal\ voucher\ benefits』|futsal\ voucher\ benefit_|futsal\ voucher\ benefits_|futsal\ voucher\ benefit>|futsal\ voucher\ benefits>|our\ weekly\ futsal\ voucher\ benefit|our\ weekly\ futsal\ voucher\ benefits|our\ monthly\ futsal\ voucher\ benefit|our\ monthly\ futsal\ voucher\ benefits|futsal\ voucher\ benefits\ of\ \$75|weekly\ futsal\ voucher\ benefits\ package|futsal\ voucher\ benefit\ for\ casual\ staff|futsal\ voucher\ benefits\ for\ casual\ staff|futsal\ voucher\ benefit\ for\ agency\ staff|futsal\ voucher\ benefits\ for\ agency\ staff|futsal\ voucher\ benefit\ for\ associates|futsal\ voucher\ benefits\ for\ associates|futsal\ voucher\ benefit\ for\ consultants|futsal\ voucher\ benefits\ for\ consultants|futsal\ voucher\ benefit\ for\ bar\ staff|futsal\ voucher\ benefits\ for\ bar\ staff|futsal\ voucher\ benefit\ for\ leadership|futsal\ voucher\ benefits\ for\ leadership|futsal\ voucher\ benefit\ for\ supervisors|futsal\ voucher\ benefits\ for\ supervisors|futsal\ voucher\ benefit\ of\ 200\ dollars|futsal\ voucher\ benefits\ of\ 200\ dollars|futsal\ voucher\ benefit\ for\ employees\ only|futsal\ voucher\ benefits\ for\ employees\ only|futsal\ voucher\ benefit\ up\ to\ \$50|futsal\ voucher\ benefits\ up\ to\ \$50|futsal\ voucher\ benefit\ \$50|futsal\ voucher\ benefits\ \$50|futsal\ voucher\ benefit\ \-\ free|futsal\ voucher\ benefits\ \-\ free|futsal\ voucher\ benefit\ starting\ now|futsal\ voucher\ benefits\ starting\ now|unlimited\ futsal\ voucher\ benefit|unlimited\ futsal\ voucher\ benefits|unlimited\ futsal\ voucher\ benefit\ program|full\ futsal\ voucher\ benefit|full\ futsal\ voucher\ benefits|full\ futsal\ voucher\ benefit\ program|comprehensive\ futsal\ voucher\ benefit|comprehensive\ futsal\ voucher\ benefits|comprehensive\ futsal\ voucher\ benefit\ program|onsite\ futsal\ voucher\ benefit|onsite\ futsal\ voucher\ benefits|onsite\ futsal\ voucher\ benefit\ program|on\-site\ futsal\ voucher\ benefit|on\-site\ futsal\ voucher\ benefits|on\-site\ futsal\ voucher\ benefit\ program|futsal\ voucher\ benefit\ programme|futsal\ voucher\ benefits\ programme|futsal\ voucher\ benefit\ programmes|futsal\ voucher\ benefit\ \(annual\)|futsal\ voucher\ benefits\ \(annual\)|futsal\ voucher\ benefit\ covered|futsal\ voucher\ benefits\ covered|futsal\ voucher\ benefit\ upon\ joining|futsal\ voucher\ benefits\ upon\ joining|futsal\ voucher\ benefit\ on\ joining|futsal\ voucher\ benefit\ when\ you\ join|futsal\ voucher\ benefit\ program:|futsal\ voucher\ benefit\ program\?|futsal\ voucher\ benefits\ program:|\*\*futsal\ voucher\ benefit\ program\*\*|\*futsal\ voucher\ benefit\ program\*|futsal\ voucher\ benefit\ deals|futsal\ voucher\ benefit\ offers|futsal\ voucher\ benefits\ deals|futsal\ voucher\ benefits\ offers|futsal\ voucher\ benefit\ included\?|futsal\ voucher\ benefits\ included\?|futsal\ voucher\ benefit\ guaranteed|futsal\ voucher\ benefits\ guaranteed|futsal\ voucher\ benefit\ on\ us|futsal\ voucher\ benefits\ on\ us|futsal\ voucher\ benefit\ too|futsal\ voucher\ benefits\ too|futsal\ voucher\ benefit\ in\ pay|futsal\ voucher\ benefits\ in\ pay|futsal\ voucher\ benefit\ \(level\ 2\)|futsal\ voucher\ benefits\ \(level\ 2\)|futsal\ voucher\ benefit\ level\ 2|futsal\ voucher\ benefits\ level\ 2|futsal\ voucher\ benefit\ \(level\ 3\)|futsal\ voucher\ benefit\ level\ 3|futsal\ voucher\ benefit\ \(optional\)|futsal\ voucher\ benefits\ \(optional\)|futsal\ voucher\ benefit\ \(voluntary\)|futsal\ voucher\ benefits\ \(voluntary\)|futsal\ voucher\ benefit\ \(elective\)|futsal\ voucher\ benefits\ \(elective\)|futsal\ voucher\ benefit\ \(extra\)|futsal\ voucher\ benefits\ \(extra\)|futsal\ voucher\ benefit\ \(bonus\)|futsal\ voucher\ benefits\ \(bonus\)|futsal\ voucher\ benefit\ \(additional\)|futsal\ voucher\ benefits\ \(additional\)|futsal\ voucher\ benefit\ \(available\)|futsal\ voucher\ benefits\ \(available\)|futsal\ voucher\ benefit\ \(offered\)|futsal\ voucher\ benefits\ \(offered\)|futsal\ voucher\ benefit\ \(provided\)|futsal\ voucher\ benefits\ \(provided\)|futsal\ voucher\ benefit\ \(complimentary\)|futsal\ voucher\ benefits\ \(complimentary\)|futsal\ voucher\ benefit\ \(free\ of\ charge\)|futsal\ voucher\ benefits\ \(free\ of\ charge\)|futsal\ voucher\ benefit\ \(at\ no\ cost\)|futsal\ voucher\ benefits\ \(at\ no\ cost\)|futsal\ voucher\ benefit\ \(where\ applicable\)|futsal\ voucher\ benefits\ \(where\ applicable\)|futsal\ voucher\ benefit\ \(subject\ to\ availability\)|futsal\ voucher\ benefits\ \(subject\ to\ availability\)|futsal\ voucher\ benefit\ \(terms\ apply\)|futsal\ voucher\ benefits\ \(terms\ apply\)|futsal\ voucher\ benefit\ optional|futsal\ voucher\ benefits\ optional|optional\ futsal\ voucher\ benefit|optional\ futsal\ voucher\ benefits|futsal\ voucher\ optional\ benefit|futsal\ voucher\ optional\ benefits|futsal\ voucher\ benefit\ as\ an\ extra|futsal\ voucher\ benefits\ as\ an\ extra|futsal\ voucher\ benefit\ as\ a\ bonus|futsal\ voucher\ benefits\ as\ a\ bonus|futsal\ voucher\ benefit\ where\ applicable|futsal\ voucher\ benefits\ where\ applicable|futsal\ voucher\ benefit\ subject\ to\ availability|futsal\ voucher\ benefits\ subject\ to\ availability|futsal\ voucher\ benefit\ terms\ apply|futsal\ voucher\ benefits\ terms\ apply|futsal\ voucher\ benefit\ at\ no\ extra\ cost|futsal\ voucher\ benefits\ at\ no\ extra\ cost|futsal\ voucher\ benefit\ free\ of\ charge|futsal\ voucher\ benefits\ free\ of\ charge|futsal\ voucher\ benefit\ at\ no\ charge|futsal\ voucher\ benefits\ at\ no\ charge|futsal\ voucher\ benefit\ as\ part\ of\ compensation|futsal\ voucher\ benefits\ as\ part\ of\ compensation|futsal\ voucher\ benefit\ available\ now|futsal\ voucher\ benefits\ available\ now|futsal\ voucher\ benefit\ to\ employees|futsal\ voucher\ benefits\ to\ employees|futsal\ voucher\ benefit\ offering|futsal\ voucher\ benefits\ offering|futsal\ voucher\ benefit\ as\ well|futsal\ voucher\ benefits\ as\ well|futsal\ voucher\ benefit\ daily|futsal\ voucher\ benefits\ daily|futsal\ voucher\ benefit\ at\ work|futsal\ voucher\ benefits\ at\ work|futsal\ voucher\ benefit\ on\ site|futsal\ voucher\ benefits\ on\ site|futsal\ voucher\ benefit\ program\ at\ work|futsal\ voucher\ benefit\ program\ on\ site|futsal\ voucher\ benefit—included|futsal\ voucher\ benefits—included|futsal\ voucher\ benefit\ \&\ program|futsal\ voucher\ benefits\ \&\ program|futsal\ voucher\ benefit\ \(no\ cost\)|futsal\ voucher\ benefits\ \(no\ cost\)|futsal\ voucher\ benefit\ for\ the\ season|futsal\ voucher\ benefits\ for\ the\ season|futsal\ voucher\ benefit\ annual|futsal\ voucher\ benefits\ annual|eligible\ for\ futsal\ voucher\ benefit|eligible\ for\ futsal\ voucher\ benefits|futsal\ voucher\ benefit\ eligible|futsal\ voucher\ benefits\ eligible|free\ futsal\ voucher\ benefit\ \(optional\)|free\ futsal\ voucher\ benefits\ \(optional\)|futsal\ voucher\ benefit\ \(perk\)|futsal\ voucher\ benefits\ \(perk\)|futsal\ voucher\ benefit\ \(yearly\)|futsal\ voucher\ benefits\ \(yearly\)|futsal\ voucher\ benefit\ \(seasonal\)|futsal\ voucher\ benefits\ \(seasonal\)|futsal\ voucher\ benefit\ \(unlimited\)|futsal\ voucher\ benefits\ \(unlimited\)|futsal\ voucher\ benefit\ \(for\ all\)|futsal\ voucher\ benefits\ \(for\ all\)|futsal\ voucher\ benefit\ \(season\)|futsal\ voucher\ benefits\ \(season\)|futsal\ voucher\ benefit\ for\ cousin|futsal\ voucher\ benefits\ for\ cousin|futsal\ voucher\ benefit\ for\ son|futsal\ voucher\ benefits\ for\ son|futsal\ voucher\ benefit\ for\ daughter|futsal\ voucher\ benefits\ for\ daughter|futsal\ voucher\ benefit\ for\ brother|futsal\ voucher\ benefits\ for\ brother|futsal\ voucher\ benefit\ for\ sister|futsal\ voucher\ benefits\ for\ sister|futsal\ voucher\ benefit\ for\ husband|futsal\ voucher\ benefits\ for\ husband|futsal\ voucher\ benefit\ for\ wife|futsal\ voucher\ benefits\ for\ wife|futsal\ voucher\ benefit\ for\ niece|futsal\ voucher\ benefits\ for\ niece|futsal\ voucher\ benefit\ for\ nephew|futsal\ voucher\ benefits\ for\ nephew|futsal\ voucher\ benefit\ for\ uncle|futsal\ voucher\ benefits\ for\ uncle|futsal\ voucher\ benefit\ for\ aunt|futsal\ voucher\ benefits\ for\ aunt|futsal\ voucher\ benefit\ for\ grandchild|futsal\ voucher\ benefits\ for\ grandchild|futsal\ voucher\ benefit\ for\ sibling|futsal\ voucher\ benefits\ for\ sibling|futsal\ voucher\ benefit\ for\ parent|futsal\ voucher\ benefits\ for\ parent|futsal\ voucher\ benefit\ for\ mother|futsal\ voucher\ benefits\ for\ mother|futsal\ voucher\ benefit\ for\ father|futsal\ voucher\ benefits\ for\ father|futsal\ voucher\ benefit\ for\ child|futsal\ voucher\ benefits\ for\ child|futsal\ voucher\ benefit\ for\ spouse|futsal\ voucher\ benefits\ for\ spouse|futsal\ voucher\ benefit\ for\ partner|futsal\ voucher\ benefits\ for\ partner|futsal\ voucher\ benefit\ for\ dependent|futsal\ voucher\ benefits\ for\ dependent|futsal\ voucher\ benefit\ for\ retiree|futsal\ voucher\ benefits\ for\ retiree|futsal\ voucher\ benefit\ for\ veteran|futsal\ voucher\ benefits\ for\ veteran|futsal\ voucher\ benefit\ for\ senior|futsal\ voucher\ benefits\ for\ senior|futsal\ voucher\ benefit\ for\ grandparent|futsal\ voucher\ benefits\ for\ grandparent|futsal\ voucher\ benefit\ for\ toddler|futsal\ voucher\ benefits\ for\ toddler|futsal\ voucher\ benefit\ for\ infant|futsal\ voucher\ benefits\ for\ infant|futsal\ voucher\ benefit\ for\ baby|futsal\ voucher\ benefits\ for\ baby|futsal\ voucher\ benefit\ for\ teen|futsal\ voucher\ benefits\ for\ teen|futsal\ voucher\ benefit\ for\ teenager|futsal\ voucher\ benefits\ for\ teenager|futsal\ voucher\ benefit\ for\ adult|futsal\ voucher\ benefits\ for\ adult|futsal\ voucher\ benefit\ for\ woman|futsal\ voucher\ benefits\ for\ woman|futsal\ voucher\ benefit\ for\ man|futsal\ voucher\ benefits\ for\ man|futsal\ voucher\ benefit\ for\ girl|futsal\ voucher\ benefits\ for\ girl|futsal\ voucher\ benefit\ for\ boy|futsal\ voucher\ benefits\ for\ boy|futsal\ voucher\ benefit\ for\ your\ family|futsal\ voucher\ benefits\ for\ your\ family|futsal\ voucher\ benefit\ for\ family|futsal\ voucher\ benefits\ for\ family|futsal\ voucher\ benefit\ for\ your\ friends|futsal\ voucher\ benefits\ for\ your\ friends|futsal\ voucher\ benefit\ program\ included|futsal\ voucher\ benefits\ program\ included|futsal\ voucher\ benefit\ package\ included|futsal\ voucher\ benefits\ package\ included|futsal\ voucher\ benefit\ plan\ included|futsal\ voucher\ benefits\ plan\ included|futsal\ voucher\ benefit\ for\ coworkers|futsal\ voucher\ benefits\ for\ coworkers|futsal\ voucher\ benefit\ for\ co\-workers|futsal\ voucher\ benefits\ for\ co\-workers|futsal\ voucher\ benefit\ for\ coworker|futsal\ voucher\ benefits\ for\ coworker|futsal\ voucher\ benefit\ tomorrow|futsal\ voucher\ benefits\ tomorrow|futsal\ voucher\ benefit\ forever|futsal\ voucher\ benefits\ forever|futsal\ voucher\ benefit\ plus|futsal\ voucher\ benefits\ plus|futsal\ voucher\ benefit\ tonight|futsal\ voucher\ benefits\ tonight|futsal\ voucher\ benefit\ always|futsal\ voucher\ benefits\ always|futsal\ voucher\ benefit\ gym|futsal\ voucher\ benefits\ gym|futsal\ voucher\ benefit\ \(gym\)|futsal\ voucher\ benefits\ \(gym\)|futsal\ voucher\ benefit\ for\ friend|futsal\ voucher\ benefits\ for\ friend|futsal\ voucher\ benefit\ for\ friends|futsal\ voucher\ benefits\ for\ friends|futsal\ voucher\ benefit\ for\ grandma|futsal\ voucher\ benefits\ for\ grandma|futsal\ voucher\ benefit\ for\ grandpa|futsal\ voucher\ benefits\ for\ grandpa|futsal\ voucher\ benefit\ for\ roommate|futsal\ voucher\ benefits\ for\ roommate|futsal\ voucher\ benefit\ for\ boyfriend|futsal\ voucher\ benefits\ for\ boyfriend|futsal\ voucher\ benefit\ for\ girlfriend|futsal\ voucher\ benefits\ for\ girlfriend|futsal\ voucher\ benefit\ of\ \$650|futsal\ voucher\ benefits\ of\ \$650|futsal\ voucher\ benefit\ worth\ \$650|futsal\ voucher\ benefits\ worth\ \$650|futsal\ voucher\ benefit\ up\ to\ \$650|futsal\ voucher\ benefits\ up\ to\ \$650|futsal\ voucher\ benefit\ \$650|futsal\ voucher\ benefits\ \$650|futsal\ voucher\ benefit\ of\ \$750|futsal\ voucher\ benefits\ of\ \$750|futsal\ voucher\ benefit\ worth\ \$750|futsal\ voucher\ benefits\ worth\ \$750|futsal\ voucher\ benefit\ up\ to\ \$750|futsal\ voucher\ benefits\ up\ to\ \$750|futsal\ voucher\ benefit\ \$750|futsal\ voucher\ benefits\ \$750|futsal\ voucher\ benefit\ of\ \$850|futsal\ voucher\ benefits\ of\ \$850|futsal\ voucher\ benefit\ worth\ \$850|futsal\ voucher\ benefits\ worth\ \$850|futsal\ voucher\ benefit\ up\ to\ \$850|futsal\ voucher\ benefits\ up\ to\ \$850|futsal\ voucher\ benefit\ \$850|futsal\ voucher\ benefits\ \$850|futsal\ voucher\ benefit\ \(pool\)|futsal\ voucher\ benefits\ \(pool\)|futsal\ voucher\ benefit\ \(court\)|futsal\ voucher\ benefits\ \(court\)|futsal\ voucher\ benefit\ \(field\)|futsal\ voucher\ benefits\ \(field\)|futsal\ voucher\ benefit\ \(track\)|futsal\ voucher\ benefits\ \(track\)|futsal\ voucher\ benefit\ \(rink\)|futsal\ voucher\ benefits\ \(rink\)|futsal\ voucher\ benefit\ \(studio\)|futsal\ voucher\ benefits\ \(studio\)|futsal\ voucher\ benefit"|futsal\ voucher\ benefits"|futsal\ voucher\ benefit'|futsal\ voucher\ benefits'|futsal\ voucher\ benefit\]|futsal\ voucher\ benefits\]|futsal\ voucher\ benefit\}|futsal\ voucher\ benefits\}|futsal\ voucher\ benefit”|futsal\ voucher\ benefits”|futsal\ voucher\ benefit’|futsal\ voucher\ benefits’|futsal\ voucher\ benefit»|futsal\ voucher\ benefits»|employer\ futsal\ voucher\ benefit|employer\ futsal\ voucher\ benefits|futsal\ voucher\ benefit\ paid|futsal\ voucher\ benefits\ paid|futsal\ voucher\ benefit\ quarterly|futsal\ voucher\ benefits\ quarterly|futsal\ voucher\ benefit\ 2x\ a\ month|futsal\ voucher\ benefits\ 2x\ a\ month|futsal\ voucher\ benefit\ 2x\ per\ month|futsal\ voucher\ benefits\ 2x\ per\ month|futsal\ voucher\ benefit\ 2x\ monthly|futsal\ voucher\ benefits\ 2x\ monthly|\-\ futsal\ voucher\ benefit|\-\ futsal\ voucher\ benefits|•\ futsal\ voucher\ benefit|•\ futsal\ voucher\ benefits|·\ futsal\ voucher\ benefit|·\ futsal\ voucher\ benefits|futsal\ voucher\ benefit\ —|futsal\ voucher\ benefits\ —|futsal\ voucher\ benefit\ •|futsal\ voucher\ benefits\ •|futsal\ voucher\ benefit\ \(sauna\)|futsal\ voucher\ benefits\ \(sauna\)|futsal\ voucher\ benefit\ \(spa\)|futsal\ voucher\ benefits\ \(spa\)|futsal\ voucher\ benefit\ sauna|futsal\ voucher\ benefits\ sauna|futsal\ voucher\ benefit\ spa|futsal\ voucher\ benefits\ spa|futsal\ voucher\ benefit\ for\ pets|futsal\ voucher\ benefits\ for\ pets|futsal\ voucher\ benefit\ for\ pet|futsal\ voucher\ benefits\ for\ pet|futsal\ voucher\ benefit\ plus\ perks|futsal\ voucher\ benefits\ plus\ perks|futsal\ voucher\ benefit\ plus\ benefits|futsal\ voucher\ benefits\ plus\ benefits|futsal\ voucher\ benefit\ plus\ extras|futsal\ voucher\ benefits\ plus\ extras|futsal\ voucher\ benefit\ plus\ rewards|futsal\ voucher\ benefits\ plus\ rewards|futsal\ voucher\ benefit\ plus\ bonuses|futsal\ voucher\ benefits\ plus\ bonuses|futsal\ voucher\ benefit\ of\ \$450|futsal\ voucher\ benefits\ of\ \$450|futsal\ voucher\ benefit\ worth\ \$450|futsal\ voucher\ benefits\ worth\ \$450|futsal\ voucher\ benefit\ up\ to\ \$450|futsal\ voucher\ benefits\ up\ to\ \$450|futsal\ voucher\ benefit\ \$450|futsal\ voucher\ benefits\ \$450|futsal\ voucher\ benefit\ of\ \$550|futsal\ voucher\ benefits\ of\ \$550|futsal\ voucher\ benefit\ worth\ \$550|futsal\ voucher\ benefits\ worth\ \$550|futsal\ voucher\ benefit\ up\ to\ \$550|futsal\ voucher\ benefits\ up\ to\ \$550|futsal\ voucher\ benefit\ \$550|futsal\ voucher\ benefits\ \$550|futsal\ voucher\ benefit\ of\ \$350|futsal\ voucher\ benefits\ of\ \$350|futsal\ voucher\ benefit\ worth\ \$350|futsal\ voucher\ benefits\ worth\ \$350|futsal\ voucher\ benefit\ up\ to\ \$350|futsal\ voucher\ benefits\ up\ to\ \$350|futsal\ voucher\ benefit\ \$350|futsal\ voucher\ benefits\ \$350|\$350\ futsal\ voucher\ benefit|\$350\ futsal\ voucher\ benefits|up\ to\ \$350\ futsal\ voucher\ benefit|up\ to\ \$350\ futsal\ voucher\ benefits|futsal\ voucher\ benefit\ of\ \$1050|futsal\ voucher\ benefits\ of\ \$1050|futsal\ voucher\ benefit\ worth\ \$1050|futsal\ voucher\ benefits\ worth\ \$1050|futsal\ voucher\ benefit\ up\ to\ \$1050|futsal\ voucher\ benefits\ up\ to\ \$1050|futsal\ voucher\ benefit\ \$1050|futsal\ voucher\ benefits\ \$1050|\$1050\ futsal\ voucher\ benefit|\$1050\ futsal\ voucher\ benefits|up\ to\ \$1050\ futsal\ voucher\ benefit|up\ to\ \$1050\ futsal\ voucher\ benefits|futsal\ voucher\ benefit\ for\ dogs|futsal\ voucher\ benefits\ for\ dogs|futsal\ voucher\ benefit\ for\ cats|futsal\ voucher\ benefits\ for\ cats|futsal\ voucher\ benefit\ for\ pet\ owners|futsal\ voucher\ benefits\ for\ pet\ owners|futsal\ voucher\ benefit\ \(dogs\)|futsal\ voucher\ benefits\ \(dogs\)|futsal\ voucher\ benefit\ \(cats\)|futsal\ voucher\ benefits\ \(cats\)|futsal\ voucher\ benefit\ 3x\ a\ month|futsal\ voucher\ benefits\ 3x\ a\ month|futsal\ voucher\ benefit\ 3x\ per\ month|futsal\ voucher\ benefits\ 3x\ per\ month|futsal\ voucher\ benefit\ 3x\ monthly|futsal\ voucher\ benefits\ 3x\ monthly|futsal\ voucher\ benefit\ twice\ per\ month|futsal\ voucher\ benefits\ twice\ per\ month|futsal\ voucher\ benefit\ once\ per\ month|futsal\ voucher\ benefits\ once\ per\ month)[.!)]?$/.test(x));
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
