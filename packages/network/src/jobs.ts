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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:waltz\ voucher\ benefit|waltz\ voucher\ benefit\ program|waltz\ voucher\ provided\ benefit|waltz\ voucher\ allowance\ benefit|waltz\ voucher\ stipend\ benefit|waltz\ voucher\ coverage\ benefit|waltz\ voucher\ perk\ benefit\ program|waltz\ voucher\ access\ benefit\ program|waltz\ voucher\ benefit\ provided|employee\ waltz\ voucher\ benefit|waltz\ voucher\ benefit\ program\ provided|waltz\ voucher\ benefits|waltz\ voucher\ benefit\ included|waltz\ voucher\ benefit\ package|includes\ waltz\ voucher\ benefit|free\ waltz\ voucher\ benefit|waltz\ voucher\ benefit\-program|waltz\-voucher\ benefit\-program|waltz\ voucher\ benefit\ plan|waltz\ voucher\ benefit\ offered|waltz\ voucher\ benefits\ program|waltz\ voucher\-benefit|waltz\-voucher\ benefit|waltz\-voucher\-benefit|waltz\ voucher\-benefit\ program|waltz\ voucher\ benefits\ package|employee\ waltz\ voucher\ benefits|waltz\ voucher\ benefits\ included|waltz\-voucher\ benefits|waltz\ voucher\ benefits\ plan|waltz\ voucher\ benefits\ offered|includes\ waltz\ voucher\ benefits|free\ waltz\ voucher\ benefits|a\ waltz\ voucher\ benefit|the\ waltz\ voucher\ benefit|\(waltz\ voucher\ benefit\)|waltz\ voucher\ benefit\?|waltz\ voucher\ benefit:|waltz\ voucher\ benefits\ program\ provided|waltz–voucher\ benefit|a\ waltz\ voucher\ benefits|the\ waltz\ voucher\ benefits|free\ waltz\ voucher\ benefits\ program|includes\ waltz\ voucher\ benefit\ program|free\ waltz\ voucher\ benefit\ program|waltz\ voucher\ benefit\ available|waltz\ voucher\ benefits\ available|employee\ waltz\ voucher\ benefits\ program|our\ waltz\ voucher\ benefit|with\ waltz\ voucher\ benefit|waltz\ voucher–benefit|waltz\ voucher\ benefit\ for\ employees|waltz\ voucher\ benefits\ for\ employees|waltz\ voucher\ benefit\ for\ all\ employees|waltz\ voucher\ benefits\ for\ all\ employees|waltz\ voucher\ benefit\ for\ staff|waltz\ voucher\ benefits\ for\ staff|waltz\ voucher\ benefit\ for\ all\ staff|waltz\ voucher\ benefits\ for\ all\ staff|waltz—voucher\ benefit|waltz\ voucher—benefit|waltz—voucher\ benefits|waltz\ voucher—benefits|waltz–voucher\ benefits|waltz\ voucher–benefits|waltz\ voucher\-benefits|waltz\-voucher\-benefits|waltz\ voucher\-benefits\ program|waltz\-voucher\ benefits\ program|waltz\-voucher\ benefit\ program|waltz\-voucher\ benefit\ plan|waltz\-voucher\ benefits\ plan|waltz\ voucher\ benefit\ programs|waltz\ voucher\ benefits\ programs|waltz\ voucher\ benefits\-program|waltz–voucher\ benefit\ program|waltz—voucher\ benefit\ program|a\ waltz\ voucher\ benefit\ program|the\ waltz\ voucher\ benefit\ program|a\ waltz\ voucher\ benefits\ program|waltz–voucher–benefit|waltz–voucher–benefits|waltz—voucher—benefit|waltz\ voucher\ benefit\ for\ team|waltz\ voucher\ benefits\ for\ team|waltz\ voucher\ benefit\ for\ the\ team|waltz\ voucher\ benefits\ for\ the\ team|including\ waltz\ voucher\ benefit|including\ waltz\ voucher\ benefits|includes\ a\ waltz\ voucher\ benefit|includes\ the\ waltz\ voucher\ benefit|including\ a\ waltz\ voucher\ benefit|including\ the\ waltz\ voucher\ benefit|your\ waltz\ voucher\ benefit|waltz\ voucher\ benefit\ packages|waltz\ voucher\ benefit\ plans|waltz\ voucher\ benefits\ packages|waltz\ voucher\ benefits\ plans|waltz\ voucher\ benefit\ for\ everyone|waltz\ voucher\ benefits\ for\ everyone|waltz\ voucher\ benefit\ for\ members|waltz\ voucher\ benefit\ for\ workers|waltz—voucher—benefits|waltz\ voucher\ benefit\ for\ team\ members|waltz\ voucher\ benefits\ for\ team\ members|waltz\ voucher\ benefit\ for\ colleagues|waltz\ voucher\ benefits\ for\ colleagues|waltz\ voucher\ benefit\ for\ teammates|waltz\ voucher\ benefits\ for\ teammates|waltz\ voucher\ benefits\ for\ workers|waltz\ voucher\ benefit\ for\ all\ workers|waltz\ voucher\ benefit\ for\ personnel|waltz\ voucher\ benefits\ for\ personnel|waltz\ voucher\ benefits\ for\ all\ workers|waltz\ voucher\ benefit\ for\ all\ colleagues|waltz\ voucher\ benefit\ for\ all\ teammates|waltz\ voucher\ benefits\ for\ all\ teammates|waltz\ voucher\ benefit\ for\ all\ personnel|waltz\ voucher\ benefits\ for\ all\ personnel|waltz\ voucher\ benefits\ for\ all\ members|waltz\ voucher\ benefit\ for\ all\ members|waltz\ voucher\ benefit\ program\ for\ employees|waltz\ voucher\ benefits\ program\ for\ employees|waltz\ voucher\ benefit\ plan\ for\ staff|waltz\ voucher\ benefits\ plan\ for\ staff|waltz\ voucher\ benefit\ program\ for\ staff|waltz\ voucher\ benefit\ plan\ for\ employees|waltz\ voucher\ benefits\ program\ for\ staff|waltz\ voucher\ benefits\ plan\ for\ employees|waltz\ voucher\ benefit\ for\ our\ staff|waltz\ voucher\ benefits\ for\ our\ staff|waltz\ voucher\ benefit\ for\ our\ team|waltz\ voucher\ benefits\ for\ our\ team|waltz\ voucher\ benefit\ for\ our\ employees|employee\ waltz\ voucher\ benefit\ program|employee\ waltz\ voucher\ benefit\ plan|employees\ waltz\ voucher\ benefit\ program|staff\ waltz\ voucher\ benefit\ program|monthly\ waltz\ voucher\ benefit|monthly\ waltz\ voucher\ benefits|monthly\ waltz\ voucher\ benefit\ program|monthly\ waltz\ voucher\ benefits\ program|monthly\ waltz\ voucher\ benefit\ plan|monthly\ waltz\ voucher\ benefits\ plan|free\ waltz\ voucher\ benefit\ plan|free\ waltz\ voucher\ benefits\ plan|waltz\ voucher\ benefit\ plan\ provided|waltz\ voucher\ benefits\ plan\ provided|waltz\ voucher\ benefit\ package\ provided|our\ waltz\ voucher\ benefits|waltz\-voucher\ benefit\ for\ staff|waltz\-voucher\ benefits\ for\ staff|waltz\-voucher\ benefit\ for\ employees|waltz\-voucher\ benefit\ for\ team|waltz\-voucher\ benefit\ for\ all\ employees|waltz\-voucher\ benefit\ for\ all\ staff|waltz\ voucher\ benefit\ for\ contractors|waltz\ voucher\ benefits\ for\ contractors|waltz\ voucher\ benefit\ scheme|waltz\ voucher\ benefits\ scheme|a\ waltz\-voucher\-benefit|a\ waltz\-voucher\ benefit|a\ waltz\ voucher\-benefit|the\ waltz\-voucher\-benefit|the\ waltz\-voucher\ benefits|the\ waltz\ voucher\-benefits|the\ waltz\-voucher\-benefits|waltz\-voucher\ benefits\ programs|waltz\-voucher\-benefits\ programs|waltz\ voucher\-benefits\ programs|annual\ waltz\ voucher\ benefit|annual\ waltz\ voucher\ benefits|annual\ waltz\ voucher\ benefit\ program|annual\ waltz\ voucher\ benefit\ plan|waltz\ voucher\ benefit\ for\ interns|waltz\ voucher\ benefits\ for\ interns|waltz\ voucher\ benefit\ program\ for\ interns|generous\ waltz\ voucher\ benefit|generous\ waltz\ voucher\ benefits|waltz\ voucher\ benefit\ for\ you|waltz\ voucher\ benefits\ for\ you|with\ a\ waltz\ voucher\ benefit|with\ a\ waltz\ voucher\ benefits|waltz\ voucher\ benefit\ program\ for\ team|waltz\ voucher\ benefits\ program\ for\ team|waltz\ voucher\ benefit\ plan\ for\ team|waltz\ voucher\ benefits\ plan\ for\ team|waltz\ voucher\ benefit\ program\ for\ the\ team|waltz\ voucher\ benefit\ plan\ for\ the\ team|waltz\ voucher\ benefit\ program\ for\ our\ team|waltz\ voucher\ benefit\ plan\ for\ our\ team|waltz\ voucher\ benefit\ package\ for\ team|waltz\ voucher\ benefits\ package\ for\ team|waltz\ voucher\ benefit\ programs\ for\ team|waltz\ voucher\ benefit\ plans\ for\ team|waltz\ voucher\ benefit\ for\ new\ hires|waltz\ voucher\ benefits\ for\ new\ hires|waltz\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ waltz\ voucher\ benefit|quarterly\ waltz\ voucher\ benefits|quarterly\ waltz\ voucher\ benefit\ program|quarterly\ waltz\ voucher\ benefit\ plan|waltz\ vouchers\ benefit|waltz\ vouchers\ benefits|waltz\ voucher\ benefit\ monthly|waltz\ voucher\ benefits\ monthly|wellness\ waltz\ voucher\ benefit|waltz\ voucher\ benefit\.\.\.|waltz\ voucher\ benefit\ program\ for\ all\ employees|waltz\ voucher\ benefit\ plan\ for\ all\ staff|waltz\ voucher\ benefit\ package\ for\ employees|waltz\ voucher\ benefit\ program\ for\ contractors|waltz\ voucher\ benefit\ scheme\ for\ employees|waltz\ voucher\ benefit\ for\ all\ team\ members|waltz\ voucher\ benefit\ available\ for\ employees|waltz\ voucher\ benefit\ included\ for\ staff|waltz\ voucher\ benefit\ stipend|waltz\ voucher\ benefit\ of\ \$100|waltz\ voucher\ benefits\ program\ for\ all\ employees|waltz\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ waltz\ voucher\ benefit|free\ monthly\ waltz\ voucher\ benefits|monthly\ free\ waltz\ voucher\ benefit|free\ weekly\ waltz\ voucher\ benefit|free\ annual\ waltz\ voucher\ benefit|free\ quarterly\ waltz\ voucher\ benefit|weekly\ waltz\ voucher\ benefit|weekly\ waltz\ voucher\ benefits|daily\ waltz\ voucher\ benefit|daily\ waltz\ voucher\ benefits|generous\ waltz\ voucher\ benefit\ program|generous\ waltz\ voucher\ benefits\ program|generous\ waltz\ voucher\ benefit\ plan|generous\ waltz\ voucher\ benefit\ package|monthly\ waltz\ voucher\ benefit\ package|monthly\ waltz\ voucher\ benefits\ package|annual\ waltz\ voucher\ benefit\ package|quarterly\ waltz\ voucher\ benefit\ package|weekly\ waltz\ voucher\ benefit\ package|monthly\ waltz\ voucher\ stipend\ benefit|waltz\ voucher\ benefit\ entitlement|waltz\ voucher\ benefits\ entitlement|waltz\ voucher\ benefit\ offer|waltz\ voucher\ benefits\ offer|waltz\ voucher\ benefit\ perk|waltz\ voucher\ benefits\ perk|waltz\ voucher\ benefit\ available\ for\ staff|waltz\ voucher\ benefit\ \(included\)|waltz\ voucher\ benefits\ \(included\)|free\ waltz\ voucher\ benefit\ for\ staff|free\ waltz\ voucher\ benefits\ for\ staff|free\ waltz\ voucher\ benefit\ for\ employees|free\ waltz\ voucher\ benefits\ for\ employees|free\ waltz\ voucher\ benefit\ for\ team|free\ waltz\ voucher\ benefit\ for\ all\ staff|free\ waltz\ voucher\ benefit\ for\ our\ staff|free\ waltz\ voucher\ benefit\ for\ our\ team|our\ waltz\ voucher\ benefit\ program|our\ waltz\ voucher\ benefits\ program|our\ waltz\ voucher\ benefit\ plan|our\ waltz\ voucher\ benefits\ plan|our\ waltz\ voucher\ benefit\ package|our\ waltz\ voucher\ benefits\ package|your\ waltz\ voucher\ benefit\ program|your\ waltz\ voucher\ benefit\ plan|waltz\ voucher\ benefit\ for\ remote\ staff|waltz\ voucher\ benefits\ for\ remote\ staff|waltz\ voucher\ benefit\ for\ remote\ employees|waltz\ voucher\ benefits\ for\ remote\ employees|waltz\ voucher\ benefit\ for\ remote\ team|waltz\ voucher\ benefit\ for\ remote\ workers|waltz\ voucher\ benefit\ for\ remote\ team\ members|remote\ waltz\ voucher\ benefit|remote\ waltz\ voucher\ benefits|remote\ waltz\ voucher\ benefit\ program|waltz\ voucher\ benefit\ for\ hybrid\ staff|waltz\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ waltz\ voucher\ benefit|waltz\ voucher\ benefit\ for\ on\-site\ staff|staff\ waltz\ voucher\ benefit|staff\ waltz\ voucher\ benefits|waltz\ voucher\ benefit\ schemes|waltz\ voucher\ benefits\ schemes|waltz\ voucher\ benefit\ of\ \$50|waltz\ voucher\ benefits\ of\ \$50|waltz\ voucher\ benefit\ of\ \$25|waltz\ voucher\ benefit\ of\ \$200|monthly\ free\ waltz\ voucher\ benefits|free\ monthly\ waltz\ voucher\ benefit\ program|with\ waltz\ voucher\ benefits|with\ the\ waltz\ voucher\ benefit|with\ the\ waltz\ voucher\ benefits|our\ waltz\ voucher\ benefit\ for\ staff|our\ waltz\ voucher\ benefits\ for\ staff|our\ waltz\ voucher\ benefit\ for\ employees|our\ waltz\ voucher\ benefit\ for\ team|your\ waltz\ voucher\ benefit\ for\ staff|waltz\ voucher\ benefits\ provided|waltz\ voucher\ benefit\ provided\ for\ staff|weekly\ waltz\ voucher\ benefit\ program|weekly\ waltz\ voucher\ benefits\ program|weekly\ waltz\ voucher\ benefit\ plan|daily\ waltz\ voucher\ benefit\ program|waltz\ voucher\ benefit\ for\ part\-timers|waltz\ voucher\ benefits\ for\ part\-timers|waltz\ voucher\ benefit\ for\ part\-time\ staff|waltz\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ waltz\ voucher\ benefit|complimentary\ waltz\ voucher\ benefits|waltz\ voucher\ benefit\ for\ vendors|waltz\ voucher\ benefits\ for\ vendors|waltz\ voucher\ benefit\ onsite|waltz\ voucher\ benefits\ onsite|waltz\ voucher\ benefit\ on\-site|waltz\ voucher\ benefit\ for\ seasonal\ staff|waltz\ voucher\ benefits\ for\ seasonal\ staff|waltz\ voucher\ benefit\ for\ temporary\ staff|waltz\ voucher\ benefits\ for\ temporary\ staff|waltz\ voucher\ benefit\ for\ contract\ staff|waltz\ voucher\ benefits\ for\ contract\ staff|waltz\ voucher\ benefits\ for\ on\-site\ staff|waltz\ voucher\ benefits\ for\ on\-site\ employees|waltz\ voucher\ benefits\ for\ hybrid\ staff|waltz\ voucher\ benefits\ for\ hybrid\ employees|waltz\ voucher\ benefit\ for\ hybrid\ team|waltz\ voucher\ benefits\ for\ hybrid\ team|waltz\ voucher\ benefits\ for\ remote\ workers|waltz\ voucher\ benefit\ for\ on\-site\ team|waltz\ voucher\ benefits\ for\ on\-site\ team|waltz\ voucher\ benefit\ for\ on\-site\ workers|waltz\ voucher\ benefits\ for\ on\-site\ workers|waltz\ voucher\ benefit\ included\ for\ everyone|waltz\ voucher\ benefits\ included\ for\ everyone|waltz\ voucher\ benefit\ \(free\)|waltz\ voucher\ benefits\ \(free\)|waltz\ voucher\ benefit\ for\ seasonal\ employees|waltz\ voucher\ benefit\ for\ temporary\ employees|seasonal\ waltz\ voucher\ benefit|temporary\ waltz\ voucher\ benefit|waltz\ voucher\ benefit\ for\ seasonal\ workers|waltz\ voucher\ benefits\ for\ seasonal\ workers|waltz\ voucher\ benefit\ for\ contract\ workers|waltz\ voucher\ benefits\ for\ contract\ workers|waltz\ voucher\ benefit\ for\ hybrid\ workers|waltz\ voucher\ benefits\ for\ hybrid\ workers|waltz\ voucher\ benefit\ options|waltz\ voucher\ benefits\ options|waltz\ voucher\ benefit\ option|waltz\ voucher\ benefit\ for\ volunteers|waltz\ voucher\ benefits\ for\ volunteers|waltz\ voucher\ benefits\?|waltz\ voucher\ benefits:|waltz\ voucher\ benefits\.|waltz\ voucher\ benefits!|waltz\ voucher\ benefits\)|waltz\ voucher\ benefit\ included\ for\ all|employees\ waltz\ voucher\ benefit|employees\ waltz\ voucher\ benefits|a\ waltz\ voucher\ benefit\ for\ employees|a\ waltz\ voucher\ benefit\ for\ staff|the\ waltz\ voucher\ benefit\ for\ employees|the\ waltz\ voucher\ benefit\ for\ staff|waltz\ voucher\ benefit\ for\ the\ whole\ team|waltz\ voucher\ benefits\ for\ the\ whole\ team|waltz\ voucher\ benefit\ for\ everybody|waltz\ voucher\ benefits\ for\ everybody|paid\ waltz\ voucher\ benefit|paid\ waltz\ voucher\ benefits|waltz\ voucher\ benefit\ reimbursement|waltz\ voucher\ benefits\ reimbursement|waltz\ voucher\ benefit\ for\ new\ staff|waltz\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ waltz\ voucher\ benefit|includes\ generous\ waltz\ voucher\ benefit|waltz\ voucher\ benefit\ for\ new\ employees|waltz\ voucher\ benefits\ for\ new\ employees|waltz\ voucher\ benefit\ for\ all|waltz\ voucher\ benefits\ for\ all|waltz\ voucher\ benefit\ for\ the\ staff|waltz\ voucher\ benefits\ for\ the\ staff|waltz\ voucher\ benefit\ for\ the\ employees|waltz\ voucher\ benefits\ for\ the\ employees|waltz\ voucher\ benefit\ for\ people|waltz\ voucher\ benefits\ for\ people|waltz\ voucher\ benefit\ for\ the\ office|waltz\ voucher\ benefits\ for\ the\ office|offers\ waltz\ voucher\ benefit|offers\ waltz\ voucher\ benefits|waltz\ voucher\ benefit\ at\ no\ cost|waltz\ voucher\ benefits\ at\ no\ cost|waltz\ voucher\ benefit\ annually|waltz\ voucher\ benefits\ annually|waltz\ voucher\ benefit\ yearly|waltz\ voucher\ benefits\ yearly|waltz\ voucher\ benefit\ for\ staff\ members|waltz\ voucher\ benefits\ for\ staff\ members|waltz\ voucher\ benefit\ of\ \$75|waltz\ voucher\ benefit\ of\ \$150|waltz\ voucher\ benefit\ of\ \$1000|yearly\ waltz\ voucher\ benefit|yearly\ waltz\ voucher\ benefits|we\ offer\ a\ waltz\ voucher\ benefit|we\ offer\ waltz\ voucher\ benefit|waltz\ voucher\ benefit\ applies|waltz\ voucher\ benefits\ apply|waltz\ voucher\ benefit\ eligibility|waltz\ voucher\ benefits\ eligibility|waltz\ voucher\ benefit\ for\ freelancers|waltz\ voucher\ benefits\ for\ freelancers|waltz\ voucher\ benefit\ for\ gig\ workers|waltz\ voucher\ benefit\ for\ shift\ workers|waltz\ voucher\ benefit\ for\ night\ staff|waltz\ voucher\ benefit\ for\ weekend\ staff|waltz\ voucher\ benefit\ for\ hourly\ staff|waltz\ voucher\ benefit\ for\ managers|waltz\ voucher\ benefit\ for\ directors|waltz\ voucher\ benefit\ for\ drivers|waltz\ voucher\ benefit\ for\ nurses|waltz\ voucher\ benefit\ for\ trainees|waltz\ voucher\ benefit\ for\ part\-time\ workers|waltz\ voucher\ benefits\ for\ part\-time\ workers|waltz\ voucher\ benefit\ for\ full\-time\ workers|waltz\ voucher\ benefits\ for\ full\-time\ workers|waltz\ voucher\ benefit\ for\ our\ contractors|waltz\ voucher\ benefits\ for\ our\ contractors|waltz\ voucher\ benefit\ of\ \$250|waltz\ voucher\ benefit\ of\ \$300|waltz\ voucher\ benefit\ worth\ \$100|waltz\ voucher\ benefit\ worth\ \$500|waltz\ voucher\ benefit\ up\ to\ \$100|waltz\ voucher\ benefits\ up\ to\ \$100|waltz\ voucher\ benefit\ \(monthly\)|waltz\ voucher\ benefits\ \(monthly\)|waltz\ voucher\ benefit\ \(remote\)|waltz\ voucher\ benefit\ \(for\ employees\)|waltz\ voucher\ benefit\ subsidy|waltz\ voucher\ benefit\ discount|waltz\ voucher\ benefit\ voucher|subsidized\ waltz\ voucher\ benefit|subsidized\ waltz\ voucher\ benefits|company\ waltz\ voucher\ benefit|company\ waltz\ voucher\ benefits|waltz\ voucher\ benefit\ –\ program|waltz\ voucher\ benefit\ –\ included|waltz\ voucher\ benefit!!|waltz\ voucher\ benefits!!|waltz\ voucher\ benefit!\?|waltz\ voucher\ benefit\ for\ students|waltz\ voucher\ benefits\ for\ students|waltz\ voucher\ benefit\ for\ learners|waltz\ voucher\ benefits\ for\ learners|waltz\ voucher\ benefit\ for\ pupils|waltz\ voucher\ benefit\ for\ teachers|waltz\ voucher\ benefit\ for\ parents|waltz\ voucher\ benefit\ for\ graduates|waltz\ voucher\ benefit\ for\ alumni|waltz\ voucher\ benefit\ for\ a\ student|student\ waltz\ voucher\ benefit|student\ waltz\ voucher\ benefits|waltz\ voucher\ benefit\ credit|waltz\ voucher\ benefits\ credit|waltz\ voucher\ benefit\ credits|waltz\ voucher\ benefit\ worth\ \$250|waltz\ voucher\ benefits\ worth\ \$250|waltz\ voucher\ benefit\ worth\ \$50|waltz\ voucher\ benefit\ worth\ \$200|waltz\ voucher\ benefit\ worth\ \$75|waltz\ voucher\ benefit\ worth\ \$150|waltz\ voucher\ benefit\ of\ \$500|waltz\ voucher\ benefits\ of\ \$500|waltz\ voucher\ benefit\ up\ to\ \$250|waltz\ voucher\ benefits\ up\ to\ \$250|waltz\ voucher\ benefit\ allowance|waltz\ voucher\ benefits\ allowance|waltz\ voucher\ benefit\ cashback|waltz\ voucher\ benefit\ rebate|waltz\ voucher\ benefit\ refund|waltz\ voucher\ benefit\-programs|waltz\ voucher\ benefits\-programs|waltz\ voucher\ benefit\-plans|waltz\ voucher\ benefit\-packages|waltz\ voucher\ benefit–program|waltz\ voucher\ benefit–programs|waltz\ voucher\ benefit–plan|waltz\ voucher\ benefit–plans|waltz\ voucher\ benefit–package|waltz\ voucher\ benefit–packages|waltz\ voucher\ benefits–program|waltz\ voucher\ benefits–programs|waltz\ voucher\ benefit—program|waltz\ voucher\ benefit—programs|waltz\ voucher\ benefit—plan|waltz\ voucher\ benefit—package|waltz\ voucher\ benefit\ \(staff\)|waltz\ voucher\ benefits\ \(staff\)|waltz\ voucher\ benefit\ \(employees\)|waltz\ voucher\ benefit\ \(team\)|waltz\ voucher\ benefit\ \(all\ staff\)|waltz\ voucher\ benefit\ \(everyone\)|waltz\ voucher\ benefit\ \(for\ staff\)|no\ waltz\ voucher\ benefit|no\ waltz\ voucher\ benefits|waltz\ voucher\ benefit\ policy|waltz\ voucher\ benefits\ policy|waltz\ voucher\ benefit\ policies|waltz\ voucher\ benefits–plan|waltz\ voucher\ benefits–plans|waltz\ voucher\ benefits–package|waltz\ voucher\ benefits–packages|waltz\ voucher\ benefits—program|waltz\ voucher\ benefits—programs|waltz\ voucher\ benefits—plan|waltz\ voucher\ benefits—plans|waltz\ voucher\ benefits—package|waltz\ voucher\ benefits—packages|waltz\ voucher\ benefit—plans|waltz\ voucher\ benefit—packages|waltz\ voucher\ benefit\-perk|waltz\ voucher\ benefit\-perks|waltz\ voucher\ benefits\-perk|waltz\ voucher\ benefit\-scheme|waltz\ voucher\ benefit\-schemes|waltz\ voucher\ benefit\-option|waltz\ voucher\ benefit\-options|waltz\ voucher\ benefit\-policy|waltz\ voucher\ benefit\-policies|waltz\ voucher\ benefit\-entitlement|waltz\ voucher\ benefit\-reimbursement|waltz\ voucher\ benefit\-stipend|waltz\ voucher\ benefit\-allowance|a\ waltz\ voucher\ benefit\ plan|a\ waltz\ voucher\ benefit\ plans|a\ waltz\ voucher\ benefit\ package|a\ waltz\ voucher\ benefit\ packages|a\ waltz\ voucher\ benefits\ plan|a\ waltz\ voucher\ benefits\ package|a\ waltz\ voucher\ benefit\ perk|a\ waltz\ voucher\ benefit\ scheme|a\ waltz\ voucher\ benefit\ policy|the\ waltz\ voucher\ benefit\ plan|the\ waltz\ voucher\ benefit\ package|the\ waltz\ voucher\ benefits\ plan|the\ waltz\ voucher\ benefits\ package|the\ waltz\ voucher\ benefit\ perk|the\ waltz\ voucher\ benefit\ scheme|waltz\ voucher\ benefit\ today|waltz\ voucher\ benefits\ today|waltz\ voucher\ benefit\ now|waltz\ voucher\ benefits\ now|waltz\ voucher\ benefit\ plan\ today|waltz\ voucher\ benefit\ program\ today|waltz\ voucher\ benefit\ of\ \$400|waltz\ voucher\ benefits\ of\ \$400|waltz\ voucher\ benefit\ worth\ \$400|waltz\ voucher\ benefits\ worth\ \$400|waltz\ voucher\ benefit\ up\ to\ \$400|waltz\ voucher\ benefits\ up\ to\ \$400|waltz\ voucher\ benefit\ of\ \$600|waltz\ voucher\ benefits\ of\ \$600|waltz\ voucher\ benefit\ worth\ \$600|waltz\ voucher\ benefits\ worth\ \$600|waltz\ voucher\ benefit\ up\ to\ \$600|waltz\ voucher\ benefits\ up\ to\ \$600|waltz\ voucher\ benefit\ of\ \$800|waltz\ voucher\ benefits\ of\ \$800|waltz\ voucher\ benefit\ worth\ \$800|waltz\ voucher\ benefits\ worth\ \$800|waltz\ voucher\ benefit\ up\ to\ \$800|waltz\ voucher\ benefits\ up\ to\ \$800|waltz\ voucher\ benefit\ for\ dads|waltz\ voucher\ benefits\ for\ dads|waltz\ voucher\ benefit\ for\ fathers|waltz\ voucher\ benefits\ for\ fathers|waltz\ voucher\ benefits\ for\ parents|waltz\ voucher\ benefit\ for\ crew|waltz\ voucher\ benefits\ for\ crew|waltz\ voucher\ benefit\ for\ aides|waltz\ voucher\ benefits\ for\ aides|waltz\ voucher\ benefit\ for\ temps|waltz\ voucher\ benefits\ for\ temps|waltz\ voucher\ benefit\ for\ helpers|waltz\ voucher\ benefits\ for\ helpers|waltz\ voucher\ benefit\ for\ apprentices|waltz\ voucher\ benefits\ for\ apprentices|waltz\ voucher\ benefit\ for\ applicants|waltz\ voucher\ benefits\ for\ applicants|waltz\ voucher\ benefit\ for\ candidates|waltz\ voucher\ benefits\ for\ candidates|waltz\ voucher\ benefit\ for\ executives|waltz\ voucher\ benefits\ for\ executives|waltz\ voucher\ benefit\ bonus|waltz\ voucher\ benefits\ bonus|waltz\ voucher\ benefit\ grant|waltz\ voucher\ benefits\ grant|waltz\ voucher\ benefit\ points|waltz\ voucher\ benefits\ points|waltz\ voucher\ benefit\ reward|waltz\ voucher\ benefits\ reward|waltz\ voucher\ benefit\ coverage|waltz\ voucher\ benefits\ coverage|waltz\ voucher\ benefit\ fund|waltz\ voucher\ benefits\ fund|waltz\ voucher\ benefit\ support|waltz\ voucher\ benefits\ support|additional\ waltz\ voucher\ benefit|additional\ waltz\ voucher\ benefits|extra\ waltz\ voucher\ benefit|extra\ waltz\ voucher\ benefits|waltz\ voucher\ benefit\ \$400|waltz\ voucher\ benefits\ \$400|waltz\ voucher\ benefit\ \$600|waltz\ voucher\ benefits\ \$600|waltz\ voucher\ benefit\ \$800|waltz\ voucher\ benefits\ \$800|waltz\ voucher\ benefit\ \$900|waltz\ voucher\ benefits\ \$900|waltz\ voucher\ benefit\ of\ \$900|waltz\ voucher\ benefits\ of\ \$900|waltz\ voucher\ benefit\ worth\ \$900|waltz\ voucher\ benefits\ worth\ \$900|waltz\ voucher\ benefit\ up\ to\ \$900|waltz\ voucher\ benefits\ up\ to\ \$900|waltz\ voucher\ benefit\ for\ moms|waltz\ voucher\ benefits\ for\ moms|waltz\ voucher\ benefit\ for\ mothers|waltz\ voucher\ benefits\ for\ mothers|waltz\ voucher\ benefit\ for\ kids|waltz\ voucher\ benefits\ for\ kids|waltz\ voucher\ benefit\ for\ children|waltz\ voucher\ benefits\ for\ children|waltz\ voucher\ benefit\ for\ seniors|waltz\ voucher\ benefits\ for\ seniors|waltz\ voucher\ benefit\ for\ retirees|waltz\ voucher\ benefits\ for\ retirees|waltz\ voucher\ benefit\ for\ veterans|waltz\ voucher\ benefits\ for\ veterans|waltz\ voucher\ benefit\ for\ spouses|waltz\ voucher\ benefits\ for\ spouses|waltz\ voucher\ benefit\ for\ partners|waltz\ voucher\ benefits\ for\ partners|waltz\ voucher\ benefit\ for\ families|waltz\ voucher\ benefits\ for\ families|waltz\ voucher\ benefit\ for\ dependents|waltz\ voucher\ benefits\ for\ dependents|waltz\ voucher\ benefit\ card|waltz\ voucher\ benefits\ card|waltz\ voucher\ benefit\ pass|waltz\ voucher\ benefits\ pass|waltz\ voucher\ benefit\ access|waltz\ voucher\ benefits\ access|waltz\ voucher\ benefit\ entry|waltz\ voucher\ benefits\ entry|waltz\ voucher\ benefit\ \$1000|waltz\ voucher\ benefits\ \$1000|waltz\ voucher\ benefit\ worth\ \$1000|waltz\ voucher\ benefits\ worth\ \$1000|waltz\ voucher\ benefit\ up\ to\ \$1000|waltz\ voucher\ benefits\ up\ to\ \$1000|waltz\ voucher\ benefit\ \$125|waltz\ voucher\ benefits\ \$125|waltz\ voucher\ benefit\ \$175|waltz\ voucher\ benefits\ \$175|waltz\ voucher\ benefit\ for\ grandparents|waltz\ voucher\ benefits\ for\ grandparents|waltz\ voucher\ benefit\ for\ toddlers|waltz\ voucher\ benefits\ for\ toddlers|waltz\ voucher\ benefit\ for\ infants|waltz\ voucher\ benefits\ for\ infants|waltz\ voucher\ benefit\ for\ babies|waltz\ voucher\ benefits\ for\ babies|waltz\ voucher\ benefit\ for\ teens|waltz\ voucher\ benefits\ for\ teens|waltz\ voucher\ benefit\ for\ teenagers|waltz\ voucher\ benefits\ for\ teenagers|waltz\ voucher\ benefit\ for\ adults|waltz\ voucher\ benefits\ for\ adults|waltz\ voucher\ benefit\ for\ women|waltz\ voucher\ benefits\ for\ women|waltz\ voucher\ benefit\ for\ men|waltz\ voucher\ benefits\ for\ men|waltz\ voucher\ benefit\ for\ girls|waltz\ voucher\ benefits\ for\ girls|waltz\ voucher\ benefit\ for\ boys|waltz\ voucher\ benefits\ for\ boys|waltz\ voucher\ benefit\ ticket|waltz\ voucher\ benefits\ ticket|waltz\ voucher\ benefits\ voucher|waltz\ voucher\ benefit\ membership|waltz\ voucher\ benefits\ membership|waltz\ voucher\ benefit\ subscription|waltz\ voucher\ benefits\ subscription|waltz\ voucher\ benefit\ \$1500|waltz\ voucher\ benefits\ \$1500|waltz\ voucher\ benefit\ worth\ \$1500|waltz\ voucher\ benefits\ worth\ \$1500|waltz\ voucher\ benefit\ up\ to\ \$1500|waltz\ voucher\ benefits\ up\ to\ \$1500|waltz\ voucher\ benefit\ \$225|waltz\ voucher\ benefits\ \$225|waltz\ voucher\ benefit\ \$275|waltz\ voucher\ benefits\ \$275|waltz\ voucher\ benefit\ is\ included|waltz\ voucher\ benefits\ are\ included|waltz\ voucher\ benefit\ is\ provided|waltz\ voucher\ benefits\ are\ provided|waltz\ voucher\ benefit\ \-\ included|waltz\ voucher\ benefits\ \-\ included|waltz\ voucher\ benefit\ \-\ provided|waltz\ voucher\ benefits\ \-\ provided|a\ monthly\ waltz\ voucher\ benefit|a\ monthly\ waltz\ voucher\ benefits|the\ monthly\ waltz\ voucher\ benefit|waltz\ voucher\ benefit\ per\ month|waltz\ voucher\ benefits\ per\ month|waltz\ voucher\ benefit\ per\ year|waltz\ voucher\ benefits\ per\ year|waltz\ voucher\ benefit\ \(worth\ \$100\)|waltz\ voucher\ benefits\ \(worth\ \$100\)|waltz\ voucher\ benefit\ \&\ more|waltz\ voucher\ benefits\ \&\ more|waltz\ voucher\ benefit\ from\ day\ one|waltz\ voucher\ benefits\ from\ day\ one|waltz\ voucher\ benefit\ for\ every\ employee|waltz\ voucher\ benefits\ for\ every\ employee|waltz\ voucher\ benefit\ for\ each\ employee|waltz\ voucher\ benefits\ for\ each\ employee|waltz\ voucher\ benefit\ for\ every\ worker|waltz\ voucher\ benefits\ for\ every\ worker|waltz\ voucher\ benefit\ for\ each\ worker|waltz\ voucher\ benefits\ for\ each\ worker|waltz\ voucher\ benefit\ for\ employee|waltz\ voucher\ benefits\ for\ employee|waltz\ voucher\ benefit\ for\ worker|waltz\ voucher\ benefits\ for\ worker|waltz\ voucher\ benefit\ for\ all\ the\ staff|waltz\ voucher\ benefits\ for\ all\ the\ staff|waltz\ voucher\ benefit\ for\ all\ the\ employees|waltz\ voucher\ benefits\ for\ all\ the\ employees|waltz\ voucher\ benefit\ perks|waltz\ voucher\ benefits\ perks|waltz\ voucher\ benefit\ weekly|waltz\ voucher\ benefits\ weekly|waltz\ voucher\ benefit\ \$700|waltz\ voucher\ benefits\ \$700|waltz\ voucher\ benefit\ \$500|waltz\ voucher\ benefits\ \$500|waltz\ voucher\ benefit\ worth\ \$950|waltz\ voucher\ benefits\ worth\ \$950|waltz\ voucher\ benefit\ worth\ \$700|waltz\ voucher\ benefits\ worth\ \$700|waltz\ voucher\ benefit\ up\ to\ \$700|waltz\ voucher\ benefits\ up\ to\ \$700|waltz\ voucher\ benefit\ for\ sons|waltz\ voucher\ benefits\ for\ sons|waltz\ voucher\ benefit\ for\ daughters|waltz\ voucher\ benefits\ for\ daughters|waltz\ voucher\ benefit\ for\ siblings|waltz\ voucher\ benefits\ for\ siblings|waltz\ voucher\ benefit\ for\ brothers|waltz\ voucher\ benefits\ for\ brothers|waltz\ voucher\ benefit\ for\ sisters|waltz\ voucher\ benefits\ for\ sisters|waltz\ voucher\ benefit\ for\ husbands|waltz\ voucher\ benefits\ for\ husbands|waltz\ voucher\ benefit\ for\ wives|waltz\ voucher\ benefits\ for\ wives|waltz\ voucher\ benefit\ for\ grandchildren|waltz\ voucher\ benefits\ for\ grandchildren|waltz\ voucher\ benefit\ for\ nieces|waltz\ voucher\ benefits\ for\ nieces|waltz\ voucher\ benefit\ for\ nephews|waltz\ voucher\ benefits\ for\ nephews|waltz\ voucher\ benefit\ for\ uncles|waltz\ voucher\ benefits\ for\ uncles|waltz\ voucher\ benefit\ for\ aunts|waltz\ voucher\ benefits\ for\ aunts|waltz\ voucher\ benefit\ for\ cousins|waltz\ voucher\ benefits\ for\ cousins|waltz\ voucher\ benefit\ wallet|waltz\ voucher\ benefits\ wallet|waltz\ voucher\ benefit\ gift|waltz\ voucher\ benefits\ gift|waltz\ voucher\ benefit\ coupon|waltz\ voucher\ benefits\ coupon|waltz\ voucher\ benefit\ deal|waltz\ voucher\ benefits\ deal|waltz\ voucher\ benefit\ credit\ card|waltz\ voucher\ benefits\ credit\ card|waltz\ voucher\ benefit\ gift\ card|waltz\ voucher\ benefits\ gift\ card|waltz\ voucher\ benefit\ \$2000|waltz\ voucher\ benefits\ \$2000|waltz\ voucher\ benefit\ worth\ \$2000|waltz\ voucher\ benefits\ worth\ \$2000|waltz\ voucher\ benefit\ up\ to\ \$2000|waltz\ voucher\ benefits\ up\ to\ \$2000|waltz\ voucher\ benefit\ \$325|waltz\ voucher\ benefits\ \$325|waltz\ voucher\ benefit\ \$375|waltz\ voucher\ benefits\ \$375|waltz\ voucher\ benefit…|waltz\ voucher\ benefits…|waltz\ voucher\ benefit\ …|waltz\ voucher\ benefits\ …|waltz\ voucher\ benefit\-|waltz\ voucher\ benefits\-|waltz\ voucher\ benefit\ \-|waltz\ voucher\ benefits\ \-|waltz\ voucher\ benefit–|waltz\ voucher\ benefits–|waltz\ voucher\ benefit—|waltz\ voucher\ benefits—|waltz\ voucher\ benefit\ wallet\ for\ employees|waltz\ voucher\ benefits\ wallet\ for\ employees|waltz\ voucher\ benefit\ wallet\ for\ staff|waltz\ voucher\ benefits\ wallet\ for\ staff|waltz\ voucher\ benefit\ for\ in\-laws|waltz\ voucher\ benefits\ for\ in\-laws|waltz\ voucher\ benefit\ for\ stepchildren|waltz\ voucher\ benefits\ for\ stepchildren|waltz\ voucher\ benefit\ for\ stepkids|waltz\ voucher\ benefits\ for\ stepkids|waltz\ voucher\ benefit\ for\ foster\ children|waltz\ voucher\ benefits\ for\ foster\ children|waltz\ voucher\ benefit\ for\ adopted\ children|waltz\ voucher\ benefits\ for\ adopted\ children|waltz\ voucher\ benefit\ for\ godchildren|waltz\ voucher\ benefits\ for\ godchildren|waltz\ voucher\ benefit\ for\ grandsons|waltz\ voucher\ benefits\ for\ grandsons|waltz\ voucher\ benefit\ for\ granddaughters|waltz\ voucher\ benefits\ for\ granddaughters|waltz\ voucher\ benefit\ for\ great\-grandchildren|waltz\ voucher\ benefits\ for\ great\-grandchildren|waltz\ voucher\ benefit\ for\ parents\-in\-law|waltz\ voucher\ benefits\ for\ parents\-in\-law|waltz\ voucher\ benefit\ for\ mothers\-in\-law|waltz\ voucher\ benefits\ for\ mothers\-in\-law|waltz\ voucher\ benefit\ for\ fathers\-in\-law|waltz\ voucher\ benefits\ for\ fathers\-in\-law|waltz\ voucher\ benefit\ for\ sisters\-in\-law|waltz\ voucher\ benefits\ for\ sisters\-in\-law|waltz\ voucher\ benefit\ for\ brothers\-in\-law|waltz\ voucher\ benefits\ for\ brothers\-in\-law|waltz\ voucher\ benefit\ check|waltz\ voucher\ benefits\ check|waltz\ voucher\ benefit\ payout|waltz\ voucher\ benefits\ payout|waltz\ voucher\ benefit\ app|waltz\ voucher\ benefits\ app|waltz\ voucher\ benefit\ portal|waltz\ voucher\ benefits\ portal|waltz\ voucher\ benefit\ account|waltz\ voucher\ benefits\ account|waltz\ voucher\ benefit\ balance|waltz\ voucher\ benefits\ balance|waltz\ voucher\ benefit\ \$2500|waltz\ voucher\ benefits\ \$2500|waltz\ voucher\ benefit\ worth\ \$2500|waltz\ voucher\ benefits\ worth\ \$2500|waltz\ voucher\ benefit\ up\ to\ \$2500|waltz\ voucher\ benefits\ up\ to\ \$2500|waltz\ voucher\ benefit\ \$100|waltz\ voucher\ benefits\ \$100|waltz\ voucher\ benefit\ \$425|waltz\ voucher\ benefits\ \$425|waltz\ voucher\ benefit\ \$475|waltz\ voucher\ benefits\ \$475|waltz\ voucher\ benefit\ each\ month|waltz\ voucher\ benefits\ each\ month|waltz\ voucher\ benefit\ every\ month|waltz\ voucher\ benefits\ every\ month|waltz\ voucher\ benefit\ each\ year|waltz\ voucher\ benefits\ each\ year|waltz\ voucher\ benefit\ every\ year|waltz\ voucher\ benefits\ every\ year|waltz\ voucher\ benefit\ each\ week|waltz\ voucher\ benefits\ each\ week|waltz\ voucher\ benefit\ every\ week|waltz\ voucher\ benefits\ every\ week|waltz\ voucher\ benefit\ each\ day|waltz\ voucher\ benefits\ each\ day|waltz\ voucher\ benefit\ every\ day|waltz\ voucher\ benefits\ every\ day|waltz\ voucher\ benefit\ per\ week|waltz\ voucher\ benefits\ per\ week|waltz\ voucher\ benefit\ per\ day|waltz\ voucher\ benefits\ per\ day|waltz\ voucher\ benefit;|waltz\ voucher\ benefits;|waltz\ voucher\ benefit,|waltz\ voucher\ benefits,|waltz\ voucher\ benefit\ check\ for\ employees|waltz\ voucher\ benefits\ check\ for\ employees|waltz\ voucher\ benefit\ account\ for\ staff|waltz\ voucher\ benefits\ account\ for\ staff|free\ waltz\ voucher\ benefits\ for\ all\ staff|free\ waltz\ voucher\ benefit\ for\ all\ employees|free\ waltz\ voucher\ benefits\ for\ all\ employees|free\ waltz\ voucher\ benefits\ for\ team|free\ waltz\ voucher\ benefit\ for\ volunteers|free\ waltz\ voucher\ benefits\ for\ volunteers|free\ waltz\ voucher\ benefit\ for\ workers|free\ waltz\ voucher\ benefits\ for\ workers|free\ waltz\ voucher\ benefit\ for\ everyone|free\ waltz\ voucher\ benefits\ for\ everyone|free\ waltz\ voucher\ benefit\ for\ team\ members|free\ waltz\ voucher\ benefits\ for\ team\ members|free\ waltz\ voucher\ benefit\ for\ colleagues|free\ waltz\ voucher\ benefits\ for\ colleagues|includes\ waltz\ voucher\ benefit\ for\ staff|includes\ waltz\ voucher\ benefits\ for\ staff|includes\ waltz\ voucher\ benefit\ for\ employees|includes\ waltz\ voucher\ benefits\ for\ employees|includes\ waltz\ voucher\ benefit\ for\ all\ staff|includes\ waltz\ voucher\ benefits\ for\ all\ staff|includes\ waltz\ voucher\ benefit\ for\ all\ employees|includes\ waltz\ voucher\ benefits\ for\ all\ employees|includes\ waltz\ voucher\ benefit\ for\ team|includes\ waltz\ voucher\ benefits\ for\ team|includes\ waltz\ voucher\ benefit\ for\ volunteers|includes\ waltz\ voucher\ benefits\ for\ volunteers|includes\ waltz\ voucher\ benefit\ for\ workers|includes\ waltz\ voucher\ benefits\ for\ workers|includes\ waltz\ voucher\ benefit\ for\ everyone|includes\ waltz\ voucher\ benefits\ for\ everyone|includes\ waltz\ voucher\ benefit\ for\ team\ members|includes\ waltz\ voucher\ benefits\ for\ team\ members|includes\ waltz\ voucher\ benefit\ for\ colleagues|includes\ waltz\ voucher\ benefits\ for\ colleagues|with\ waltz\ voucher\ benefit\ for\ staff|with\ waltz\ voucher\ benefits\ for\ staff|with\ waltz\ voucher\ benefit\ for\ employees|with\ waltz\ voucher\ benefits\ for\ employees|with\ waltz\ voucher\ benefit\ for\ all\ staff|with\ waltz\ voucher\ benefits\ for\ all\ staff|with\ waltz\ voucher\ benefit\ for\ all\ employees|with\ waltz\ voucher\ benefits\ for\ all\ employees|with\ waltz\ voucher\ benefit\ for\ team|with\ waltz\ voucher\ benefits\ for\ team|with\ waltz\ voucher\ benefit\ for\ volunteers|with\ waltz\ voucher\ benefits\ for\ volunteers|with\ waltz\ voucher\ benefit\ for\ workers|with\ waltz\ voucher\ benefits\ for\ workers|with\ waltz\ voucher\ benefit\ for\ everyone|with\ waltz\ voucher\ benefits\ for\ everyone|with\ waltz\ voucher\ benefit\ for\ team\ members|with\ waltz\ voucher\ benefits\ for\ team\ members|with\ waltz\ voucher\ benefit\ for\ colleagues|with\ waltz\ voucher\ benefits\ for\ colleagues|our\ waltz\ voucher\ benefits\ for\ employees|our\ waltz\ voucher\ benefit\ for\ all\ staff|our\ waltz\ voucher\ benefits\ for\ all\ staff|our\ waltz\ voucher\ benefit\ for\ all\ employees|our\ waltz\ voucher\ benefits\ for\ all\ employees|our\ waltz\ voucher\ benefits\ for\ team|our\ waltz\ voucher\ benefit\ for\ volunteers|our\ waltz\ voucher\ benefits\ for\ volunteers|our\ waltz\ voucher\ benefit\ for\ workers|our\ waltz\ voucher\ benefits\ for\ workers|our\ waltz\ voucher\ benefit\ for\ everyone|our\ waltz\ voucher\ benefits\ for\ everyone|our\ waltz\ voucher\ benefit\ for\ team\ members|our\ waltz\ voucher\ benefits\ for\ team\ members|our\ waltz\ voucher\ benefit\ for\ colleagues|our\ waltz\ voucher\ benefits\ for\ colleagues|your\ waltz\ voucher\ benefits\ for\ staff|your\ waltz\ voucher\ benefit\ for\ employees|your\ waltz\ voucher\ benefits\ for\ employees|your\ waltz\ voucher\ benefit\ for\ all\ staff|your\ waltz\ voucher\ benefits\ for\ all\ staff|your\ waltz\ voucher\ benefit\ for\ all\ employees|your\ waltz\ voucher\ benefits\ for\ all\ employees|your\ waltz\ voucher\ benefit\ for\ team|your\ waltz\ voucher\ benefits\ for\ team|your\ waltz\ voucher\ benefit\ for\ volunteers|your\ waltz\ voucher\ benefits\ for\ volunteers|your\ waltz\ voucher\ benefit\ for\ workers|your\ waltz\ voucher\ benefits\ for\ workers|your\ waltz\ voucher\ benefit\ for\ everyone|your\ waltz\ voucher\ benefits\ for\ everyone|your\ waltz\ voucher\ benefit\ for\ team\ members|your\ waltz\ voucher\ benefits\ for\ team\ members|your\ waltz\ voucher\ benefit\ for\ colleagues|your\ waltz\ voucher\ benefits\ for\ colleagues|waltz\ voucher\ benefit\ for\ widows|waltz\ voucher\ benefits\ for\ widows|waltz\ voucher\ benefit\ for\ widowers|waltz\ voucher\ benefits\ for\ widowers|waltz\ voucher\ benefit\ for\ orphans|waltz\ voucher\ benefits\ for\ orphans|waltz\ voucher\ benefit\ for\ foster\ parents|waltz\ voucher\ benefits\ for\ foster\ parents|waltz\ voucher\ benefit\ for\ single\ parents|waltz\ voucher\ benefits\ for\ single\ parents|waltz\ voucher\ benefit\ for\ new\ parents|waltz\ voucher\ benefits\ for\ new\ parents|waltz\ voucher\ benefit\ for\ expecting\ mothers|waltz\ voucher\ benefits\ for\ expecting\ mothers|waltz\ voucher\ benefit\ for\ pregnant\ women|waltz\ voucher\ benefits\ for\ pregnant\ women|waltz\ voucher\ benefit\ helpline|waltz\ voucher\ benefits\ helpline|waltz\ voucher\ benefit\ hotline|waltz\ voucher\ benefits\ hotline|waltz\ voucher\ benefit\ center|waltz\ voucher\ benefits\ center|waltz\ voucher\ benefit\ centre|waltz\ voucher\ benefits\ centre|waltz\ voucher\ benefit\ office|waltz\ voucher\ benefits\ office|waltz\ voucher\ benefit\ desk|waltz\ voucher\ benefits\ desk|waltz\ voucher\ benefit\ line|waltz\ voucher\ benefits\ line|waltz\ voucher\ benefit\ \$3000|waltz\ voucher\ benefits\ \$3000|waltz\ voucher\ benefit\ worth\ \$3000|waltz\ voucher\ benefits\ worth\ \$3000|waltz\ voucher\ benefit\ up\ to\ \$3000|waltz\ voucher\ benefits\ up\ to\ \$3000|waltz\ voucher\ benefit\ \$525|waltz\ voucher\ benefits\ \$525|waltz\ voucher\ benefit\ \$575|waltz\ voucher\ benefits\ \$575|waltz\ voucher\ benefit\ twice\ a\ month|waltz\ voucher\ benefits\ twice\ a\ month|waltz\ voucher\ benefit\ twice\ a\ year|waltz\ voucher\ benefits\ twice\ a\ year|waltz\ voucher\ benefit\ once\ a\ month|waltz\ voucher\ benefits\ once\ a\ month|waltz\ voucher\ benefit\ once\ a\ year|waltz\ voucher\ benefits\ once\ a\ year|waltz\ voucher\ benefit\.\.|waltz\ voucher\ benefits\.\.|free\ waltz\-voucher\ benefit|free\ waltz\-voucher\ benefits|includes\ waltz\-voucher\ benefit|includes\ waltz\-voucher\ benefits|with\ waltz\-voucher\ benefit|with\ waltz\-voucher\ benefits|our\ waltz\-voucher\ benefit|our\ waltz\-voucher\ benefits|your\ waltz\-voucher\ benefit|your\ waltz\-voucher\ benefits|a\ waltz\-voucher\ benefits|the\ waltz\-voucher\ benefit|monthly\ waltz\-voucher\ benefit|monthly\ waltz\-voucher\ benefits|annual\ waltz\-voucher\ benefit|annual\ waltz\-voucher\ benefits|generous\ waltz\-voucher\ benefit|generous\ waltz\-voucher\ benefits|paid\ waltz\-voucher\ benefit|paid\ waltz\-voucher\ benefits|waltz\-voucher\ benefits\ for\ employees|waltz\-voucher\ benefits\ for\ all\ staff|waltz\-voucher\ benefits\ for\ all\ employees|waltz\-voucher\ benefits\ for\ team|waltz\-voucher\ benefit\ for\ volunteers|waltz\-voucher\ benefits\ for\ volunteers|waltz\-voucher\ benefit\ for\ workers|waltz\-voucher\ benefits\ for\ workers|waltz\-voucher\ benefit\ for\ everyone|waltz\-voucher\ benefits\ for\ everyone|waltz\-voucher\ benefit\ for\ team\ members|waltz\-voucher\ benefits\ for\ team\ members|waltz\-voucher\ benefit\ for\ colleagues|waltz\-voucher\ benefits\ for\ colleagues|waltz\-voucher\ benefit\ for\ contractors|waltz\-voucher\ benefits\ for\ contractors|waltz\-voucher\ benefit\ for\ interns|waltz\-voucher\ benefits\ for\ interns|waltz\-voucher\ benefit\ package|waltz\-voucher\ benefits\ package|waltz\-voucher\ benefit\ scheme|waltz\-voucher\ benefits\ scheme|waltz\-voucher\ benefit\ policy|waltz\-voucher\ benefits\ policy|waltz\-voucher\ benefit\ perk|waltz\-voucher\ benefits\ perk|waltz\-voucher\ benefit\ options|waltz\-voucher\ benefits\ options|waltz\ voucher\ benefit\ \$3500|waltz\ voucher\ benefits\ \$3500|waltz\ voucher\ benefit\ worth\ \$3500|waltz\ voucher\ benefits\ worth\ \$3500|waltz\ voucher\ benefit\ up\ to\ \$3500|waltz\ voucher\ benefits\ up\ to\ \$3500|waltz\ voucher\ benefit\ \$625|waltz\ voucher\ benefits\ \$625|waltz\ voucher\ benefit\ \$675|waltz\ voucher\ benefits\ \$675|waltz\ voucher\ benefit\ for\ stepparents|waltz\ voucher\ benefits\ for\ stepparents|waltz\ voucher\ benefit\ for\ stepmothers|waltz\ voucher\ benefits\ for\ stepmothers|waltz\ voucher\ benefit\ for\ stepfathers|waltz\ voucher\ benefits\ for\ stepfathers|waltz\ voucher\ benefit\ for\ godparents|waltz\ voucher\ benefits\ for\ godparents|waltz\ voucher\ benefit\ for\ godmothers|waltz\ voucher\ benefits\ for\ godmothers|waltz\ voucher\ benefit\ for\ godfathers|waltz\ voucher\ benefits\ for\ godfathers|waltz\ voucher\ benefit\ for\ boyfriends|waltz\ voucher\ benefits\ for\ boyfriends|waltz\ voucher\ benefit\ for\ girlfriends|waltz\ voucher\ benefits\ for\ girlfriends|waltz\ voucher\ benefit\ marketplace|waltz\ voucher\ benefits\ marketplace|waltz\ voucher\ benefit\ store|waltz\ voucher\ benefits\ store|waltz\ voucher\ benefit\ shop|waltz\ voucher\ benefits\ shop|waltz\ voucher\ benefit\ catalog|waltz\ voucher\ benefits\ catalog|waltz\ voucher\ benefit\ catalogue|waltz\ voucher\ benefits\ catalogue|waltz\ voucher\ benefit\ directory|waltz\ voucher\ benefits\ directory|waltz\ voucher\ benefit\ guide|waltz\ voucher\ benefits\ guide|waltz\ voucher\ benefit\ handbook|waltz\ voucher\ benefits\ handbook|waltz\ voucher\ benefit\ every\ other\ month|waltz\ voucher\ benefits\ every\ other\ month|waltz\ voucher\ benefit\ every\ other\ year|waltz\ voucher\ benefits\ every\ other\ year|waltz\ voucher\ benefit\ every\ other\ week|waltz\ voucher\ benefits\ every\ other\ week|waltz\ voucher\ benefit\ twice\ weekly|waltz\ voucher\ benefits\ twice\ weekly|waltz\ voucher\ benefit\ twice\ monthly|waltz\ voucher\ benefits\ twice\ monthly|waltz\ voucher\ benefit\ twice\ yearly|waltz\ voucher\ benefits\ twice\ yearly|waltz\ voucher\ benefit\ once\ weekly|waltz\ voucher\ benefits\ once\ weekly|waltz\ voucher\ benefits\.\.\.|"waltz\ voucher\ benefit"|"waltz\ voucher\ benefits"|'waltz\ voucher\ benefit'|'waltz\ voucher\ benefits'|“waltz\ voucher\ benefit”|“waltz\ voucher\ benefits”|‘waltz\ voucher\ benefit’|‘waltz\ voucher\ benefits’|\[waltz\ voucher\ benefit\]|\[waltz\ voucher\ benefits\]|\{waltz\ voucher\ benefit\}|\{waltz\ voucher\ benefits\}|«waltz\ voucher\ benefit»|«waltz\ voucher\ benefits»|\(waltz\ voucher\ benefit|\(waltz\ voucher\ benefits|\[waltz\ voucher\ benefit|\[waltz\ voucher\ benefits|waltz​\ voucher\ benefit|waltz​\ voucher\ benefits|waltz\ voucher\ bene​fit|waltz\ voucher\ bene​fits|waltz‌\ voucher\ benefit|waltz‌\ voucher\ benefits|waltz\ voucher\ bene‌fit|waltz\ voucher\ bene‌fits|waltz‍\ voucher\ benefit|waltz‍\ voucher\ benefits|waltz\ voucher\ bene‍fit|waltz\ voucher\ bene‍fits|waltz­\ voucher\ benefit|waltz­\ voucher\ benefits|waltz\ voucher\ bene­fit|waltz\ voucher\ bene­fits|waltz⁠\ voucher\ benefit|waltz⁠\ voucher\ benefits|waltz\ voucher\ bene⁠fit|waltz\ voucher\ bene⁠fits|waltz﻿\ voucher\ benefit|waltz﻿\ voucher\ benefits|waltz\ voucher\ bene﻿fit|waltz\ voucher\ bene﻿fits|waltz\ voucher\ benefit\ \&\ perks|waltz\ voucher\ benefits\ \&\ perks|waltz\ voucher\ benefit\ \+\ perks|waltz\ voucher\ benefits\ \+\ perks|waltz\ voucher\ benefit\ \&\ benefits|waltz\ voucher\ benefits\ \&\ benefits|waltz\ voucher\ benefit\ \+\ benefits|waltz\ voucher\ benefits\ \+\ benefits|waltz\ voucher\ benefit\ \&\ extras|waltz\ voucher\ benefits\ \&\ extras|waltz\ voucher\ benefit\ \+\ extras|waltz\ voucher\ benefits\ \+\ extras|plus\ waltz\ voucher\ benefit|plus\ waltz\ voucher\ benefits|plus\ waltz\ voucher\ benefit\ program|plus\ waltz\ voucher\ benefits\ program|also\ waltz\ voucher\ benefit|also\ waltz\ voucher\ benefits|also\ waltz\ voucher\ benefit\ program|also\ waltz\ voucher\ benefits\ program|our\ waltz\ voucher\ benefit\ scheme|our\ waltz\ voucher\ benefits\ scheme|our\ waltz\ voucher\ benefit\ perk|our\ waltz\ voucher\ benefits\ perk|your\ waltz\ voucher\ benefits\ program|your\ waltz\ voucher\ benefits\ plan|your\ waltz\ voucher\ benefit\ package|your\ waltz\ voucher\ benefits\ package|your\ waltz\ voucher\ benefit\ scheme|your\ waltz\ voucher\ benefits\ scheme|your\ waltz\ voucher\ benefit\ perk|your\ waltz\ voucher\ benefits\ perk|the\ waltz\ voucher\ benefits\ program|the\ waltz\ voucher\ benefits\ scheme|the\ waltz\ voucher\ benefits\ perk|a\ waltz\ voucher\ benefits\ scheme|a\ waltz\ voucher\ benefits\ perk|free\ waltz\ voucher\ benefit\ package|free\ waltz\ voucher\ benefits\ package|free\ waltz\ voucher\ benefit\ scheme|free\ waltz\ voucher\ benefits\ scheme|free\ waltz\ voucher\ benefit\ perk|free\ waltz\ voucher\ benefits\ perk|staff\ waltz\ voucher\ benefits\ program|staff\ waltz\ voucher\ benefit\ plan|staff\ waltz\ voucher\ benefits\ plan|staff\ waltz\ voucher\ benefit\ package|staff\ waltz\ voucher\ benefits\ package|staff\ waltz\ voucher\ benefit\ scheme|staff\ waltz\ voucher\ benefits\ scheme|staff\ waltz\ voucher\ benefit\ perk|staff\ waltz\ voucher\ benefits\ perk|employee\ waltz\ voucher\ benefits\ plan|employee\ waltz\ voucher\ benefit\ package|employee\ waltz\ voucher\ benefits\ package|employee\ waltz\ voucher\ benefit\ scheme|employee\ waltz\ voucher\ benefits\ scheme|employee\ waltz\ voucher\ benefit\ perk|employee\ waltz\ voucher\ benefits\ perk|monthly\ waltz\ voucher\ benefit\ scheme|monthly\ waltz\ voucher\ benefits\ scheme|monthly\ waltz\ voucher\ benefit\ perk|monthly\ waltz\ voucher\ benefits\ perk|annual\ waltz\ voucher\ benefits\ program|annual\ waltz\ voucher\ benefits\ plan|annual\ waltz\ voucher\ benefits\ package|annual\ waltz\ voucher\ benefit\ scheme|annual\ waltz\ voucher\ benefits\ scheme|annual\ waltz\ voucher\ benefit\ perk|annual\ waltz\ voucher\ benefits\ perk|generous\ waltz\ voucher\ benefits\ plan|generous\ waltz\ voucher\ benefits\ package|generous\ waltz\ voucher\ benefit\ scheme|generous\ waltz\ voucher\ benefits\ scheme|generous\ waltz\ voucher\ benefit\ perk|generous\ waltz\ voucher\ benefits\ perk|paid\ waltz\ voucher\ benefit\ program|paid\ waltz\ voucher\ benefits\ program|paid\ waltz\ voucher\ benefit\ plan|paid\ waltz\ voucher\ benefits\ plan|paid\ waltz\ voucher\ benefit\ package|paid\ waltz\ voucher\ benefits\ package|paid\ waltz\ voucher\ benefit\ scheme|paid\ waltz\ voucher\ benefits\ scheme|paid\ waltz\ voucher\ benefit\ perk|paid\ waltz\ voucher\ benefits\ perk|includes\ waltz\ voucher\ benefits\ program|includes\ waltz\ voucher\ benefit\ plan|includes\ waltz\ voucher\ benefits\ plan|includes\ waltz\ voucher\ benefit\ package|includes\ waltz\ voucher\ benefits\ package|includes\ waltz\ voucher\ benefit\ scheme|includes\ waltz\ voucher\ benefits\ scheme|includes\ waltz\ voucher\ benefit\ perk|includes\ waltz\ voucher\ benefits\ perk|with\ waltz\ voucher\ benefit\ program|with\ waltz\ voucher\ benefits\ program|with\ waltz\ voucher\ benefit\ plan|with\ waltz\ voucher\ benefits\ plan|with\ waltz\ voucher\ benefit\ package|with\ waltz\ voucher\ benefits\ package|with\ waltz\ voucher\ benefit\ scheme|with\ waltz\ voucher\ benefits\ scheme|with\ waltz\ voucher\ benefit\ perk|with\ waltz\ voucher\ benefits\ perk|waltz\ voucher\ benefit\ for\ fiances|waltz\ voucher\ benefits\ for\ fiances|waltz\ voucher\ benefit\ for\ fiancees|waltz\ voucher\ benefits\ for\ fiancees|waltz\ voucher\ benefit\ for\ roommates|waltz\ voucher\ benefits\ for\ roommates|waltz\ voucher\ benefit\ for\ housemates|waltz\ voucher\ benefits\ for\ housemates|waltz\ voucher\ benefit\ for\ neighbors|waltz\ voucher\ benefits\ for\ neighbors|waltz\ voucher\ benefit\ for\ neighbours|waltz\ voucher\ benefits\ for\ neighbours|waltz\ voucher\ benefit\ for\ guests|waltz\ voucher\ benefits\ for\ guests|waltz\ voucher\ benefit\ for\ visitors|waltz\ voucher\ benefits\ for\ visitors|waltz\ voucher\ benefit\ lounge|waltz\ voucher\ benefits\ lounge|waltz\ voucher\ benefit\ room|waltz\ voucher\ benefits\ room|waltz\ voucher\ benefit\ space|waltz\ voucher\ benefits\ space|waltz\ voucher\ benefit\ area|waltz\ voucher\ benefits\ area|waltz\ voucher\ benefit\ zone|waltz\ voucher\ benefits\ zone|waltz\ voucher\ benefit\ corner|waltz\ voucher\ benefits\ corner|waltz\ voucher\ benefit\ hub|waltz\ voucher\ benefits\ hub|waltz\ voucher\ benefit\ club|waltz\ voucher\ benefits\ club|waltz\ voucher\ benefit\ \$4000|waltz\ voucher\ benefits\ \$4000|waltz\ voucher\ benefit\ worth\ \$4000|waltz\ voucher\ benefits\ worth\ \$4000|waltz\ voucher\ benefit\ up\ to\ \$4000|waltz\ voucher\ benefits\ up\ to\ \$4000|waltz\ voucher\ benefit\ \$725|waltz\ voucher\ benefits\ \$725|waltz\ voucher\ benefit\ \$775|waltz\ voucher\ benefits\ \$775|waltz\ voucher\ benefit\ every\ fortnight|waltz\ voucher\ benefits\ every\ fortnight|waltz\ voucher\ benefit\ fortnightly|waltz\ voucher\ benefits\ fortnightly|waltz\ voucher\ benefit\ biweekly|waltz\ voucher\ benefits\ biweekly|waltz\ voucher\ benefit\ every\ two\ weeks|waltz\ voucher\ benefits\ every\ two\ weeks|waltz\ voucher\ benefit\ every\ two\ months|waltz\ voucher\ benefits\ every\ two\ months|waltz\ voucher\ benefit\~|waltz\ voucher\ benefits\~|waltz\ voucher\ benefit\*|waltz\ voucher\ benefits\*|waltz\ voucher\ benefit\ for\ landlords|waltz\ voucher\ benefits\ for\ landlords|waltz\ voucher\ benefit\ for\ landladies|waltz\ voucher\ benefits\ for\ landladies|waltz\ voucher\ benefit\ for\ tenants|waltz\ voucher\ benefits\ for\ tenants|waltz\ voucher\ benefit\ for\ renters|waltz\ voucher\ benefits\ for\ renters|waltz\ voucher\ benefit\ for\ homeowners|waltz\ voucher\ benefits\ for\ homeowners|waltz\ voucher\ benefit\ for\ residents|waltz\ voucher\ benefits\ for\ residents|waltz\ voucher\ benefit\ for\ occupants|waltz\ voucher\ benefits\ for\ occupants|waltz\ voucher\ benefit\ for\ dwellers|waltz\ voucher\ benefits\ for\ dwellers|waltz\ voucher\ benefit\ for\ lodgers|waltz\ voucher\ benefits\ for\ lodgers|waltz\ voucher\ benefit\ for\ boarders|waltz\ voucher\ benefits\ for\ boarders|waltz\ voucher\ benefit\ arena|waltz\ voucher\ benefits\ arena|waltz\ voucher\ benefit\ stadium|waltz\ voucher\ benefits\ stadium|waltz\ voucher\ benefit\ venue|waltz\ voucher\ benefits\ venue|waltz\ voucher\ benefit\ campus|waltz\ voucher\ benefits\ campus|waltz\ voucher\ benefit\ facility|waltz\ voucher\ benefits\ facility|waltz\ voucher\ benefit\ complex|waltz\ voucher\ benefits\ complex|waltz\ voucher\ benefit\ pavilion|waltz\ voucher\ benefits\ pavilion|waltz\ voucher\ benefit\ terrace|waltz\ voucher\ benefits\ terrace|waltz\ voucher\ benefit\ balcony|waltz\ voucher\ benefits\ balcony|waltz\ voucher\ benefit\ deck|waltz\ voucher\ benefits\ deck|waltz\ voucher\ benefit\ patio|waltz\ voucher\ benefits\ patio|waltz\ voucher\ benefit\ \$4500|waltz\ voucher\ benefits\ \$4500|waltz\ voucher\ benefit\ worth\ \$4500|waltz\ voucher\ benefits\ worth\ \$4500|waltz\ voucher\ benefit\ up\ to\ \$4500|waltz\ voucher\ benefits\ up\ to\ \$4500|waltz\ voucher\ benefit\ \$825|waltz\ voucher\ benefits\ \$825|waltz\ voucher\ benefit\ \$875|waltz\ voucher\ benefits\ \$875|waltz\ voucher\ benefit\ each\ quarter|waltz\ voucher\ benefits\ each\ quarter|waltz\ voucher\ benefit\ per\ quarter|waltz\ voucher\ benefits\ per\ quarter|waltz\ voucher\ benefit\ every\ semester|waltz\ voucher\ benefits\ every\ semester|waltz\ voucher\ benefit\ each\ semester|waltz\ voucher\ benefits\ each\ semester|waltz\ voucher\ benefit\ per\ semester|waltz\ voucher\ benefits\ per\ semester|waltz\ voucher\ benefit\ every\ trimester|waltz\ voucher\ benefits\ every\ trimester|waltz\ voucher\ benefit\^|waltz\ voucher\ benefits\^|waltz\ voucher\ benefit\#|waltz\ voucher\ benefits\#|waltz\ voucher\ benefit@|waltz\ voucher\ benefits@|•waltz\ voucher\ benefit|•waltz\ voucher\ benefits|\*\ waltz\ voucher\ benefit|\*\ waltz\ voucher\ benefits|>\ waltz\ voucher\ benefit|>\ waltz\ voucher\ benefits|—\ waltz\ voucher\ benefit|—\ waltz\ voucher\ benefits|–\ waltz\ voucher\ benefit|–\ waltz\ voucher\ benefits|enjoy\ waltz\ voucher\ benefit|enjoy\ waltz\ voucher\ benefits|enjoy\ waltz\ voucher\ benefit\ program|enjoy\ waltz\ voucher\ benefits\ program|get\ waltz\ voucher\ benefit|get\ waltz\ voucher\ benefits|get\ waltz\ voucher\ benefit\ program|get\ waltz\ voucher\ benefits\ program|receive\ waltz\ voucher\ benefit|receive\ waltz\ voucher\ benefits|receive\ waltz\ voucher\ benefit\ program|receive\ waltz\ voucher\ benefits\ program|offering\ waltz\ voucher\ benefit|offering\ waltz\ voucher\ benefits|offering\ waltz\ voucher\ benefit\ program|offering\ waltz\ voucher\ benefits\ program|providing\ waltz\ voucher\ benefit|providing\ waltz\ voucher\ benefits|providing\ waltz\ voucher\ benefit\ program|providing\ waltz\ voucher\ benefits\ program|featuring\ waltz\ voucher\ benefit|featuring\ waltz\ voucher\ benefits|featuring\ waltz\ voucher\ benefit\ program|featuring\ waltz\ voucher\ benefits\ program|waltz\ voucher\ benefit\ \&\ rewards|waltz\ voucher\ benefits\ \&\ rewards|waltz\ voucher\ benefit\ \+\ rewards|waltz\ voucher\ benefits\ \+\ rewards|waltz\ voucher\ benefit\ \&\ savings|waltz\ voucher\ benefits\ \&\ savings|waltz\ voucher\ benefit\ \+\ savings|waltz\ voucher\ benefits\ \+\ savings|waltz\ voucher\ benefit\ \&\ discounts|waltz\ voucher\ benefits\ \&\ discounts|waltz\ voucher\ benefit\ \+\ discounts|waltz\ voucher\ benefits\ \+\ discounts|‹waltz\ voucher\ benefit›|‹waltz\ voucher\ benefits›|„waltz\ voucher\ benefit“|„waltz\ voucher\ benefits“|〈waltz\ voucher\ benefit〉|〈waltz\ voucher\ benefits〉|​waltz\ voucher\ benefit|​waltz\ voucher\ benefits|waltz\ voucher\ benefit​|waltz\ voucher\ benefits​|⁠waltz\ voucher\ benefit|⁠waltz\ voucher\ benefits|waltz\ voucher\ benefit⁠|waltz\ voucher\ benefits⁠|﻿waltz\ voucher\ benefit|﻿waltz\ voucher\ benefits|waltz\ voucher\ benefit﻿|waltz\ voucher\ benefits﻿|great\ waltz\ voucher\ benefit|great\ waltz\ voucher\ benefits|great\ waltz\ voucher\ benefit\ program|discounted\ waltz\ voucher\ benefit|discounted\ waltz\ voucher\ benefits|discounted\ waltz\ voucher\ benefit\ program|employer\-paid\ waltz\ voucher\ benefit|employer\-paid\ waltz\ voucher\ benefits|employer\-paid\ waltz\ voucher\ benefit\ program|company\-paid\ waltz\ voucher\ benefit|company\-paid\ waltz\ voucher\ benefits|company\-paid\ waltz\ voucher\ benefit\ program|exclusive\ waltz\ voucher\ benefit|exclusive\ waltz\ voucher\ benefits|exclusive\ waltz\ voucher\ benefit\ program|premium\ waltz\ voucher\ benefit|premium\ waltz\ voucher\ benefits|premium\ waltz\ voucher\ benefit\ program|waltz\ voucher\ benefit\ after\ probation|waltz\ voucher\ benefits\ after\ probation|waltz\ voucher\ benefit\ for\ part\-time\ employees|waltz\ voucher\ benefits\ for\ part\-time\ employees|waltz\ voucher\ benefit\ for\ full\-time\ employees|waltz\ voucher\ benefits\ for\ full\-time\ employees|waltz\ voucher\ benefit\?\?|waltz\ voucher\ benefits\?\?|waltz\ voucher\ benefits!\?|waltz\ voucher\ benefit\ for\ customers|waltz\ voucher\ benefits\ for\ customers|waltz\ voucher\ benefit\ for\ clients|waltz\ voucher\ benefits\ for\ clients|waltz\ voucher\ benefits\ for\ members|waltz\ voucher\ benefit\ for\ subscribers|waltz\ voucher\ benefits\ for\ subscribers|waltz\ voucher\ benefit\ for\ patrons|waltz\ voucher\ benefits\ for\ patrons|waltz\ voucher\ benefit\ for\ shoppers|waltz\ voucher\ benefits\ for\ shoppers|waltz\ voucher\ benefit\ for\ buyers|waltz\ voucher\ benefits\ for\ buyers|waltz\ voucher\ benefit\ for\ users|waltz\ voucher\ benefits\ for\ users|waltz\ voucher\ benefit\ studio|waltz\ voucher\ benefits\ studio|waltz\ voucher\ benefit\ gymnasium|waltz\ voucher\ benefits\ gymnasium|waltz\ voucher\ benefit\ courtyard|waltz\ voucher\ benefits\ courtyard|waltz\ voucher\ benefit\ garden|waltz\ voucher\ benefits\ garden|waltz\ voucher\ benefit\ rooftop|waltz\ voucher\ benefits\ rooftop|waltz\ voucher\ benefit\ clubhouse|waltz\ voucher\ benefits\ clubhouse|waltz\ voucher\ benefit\ lodge|waltz\ voucher\ benefits\ lodge|waltz\ voucher\ benefit\ resort|waltz\ voucher\ benefits\ resort|waltz\ voucher\ benefit\ \$5000|waltz\ voucher\ benefits\ \$5000|waltz\ voucher\ benefit\ worth\ \$5000|waltz\ voucher\ benefits\ worth\ \$5000|waltz\ voucher\ benefit\ up\ to\ \$5000|waltz\ voucher\ benefits\ up\ to\ \$5000|waltz\ voucher\ benefit\ \$925|waltz\ voucher\ benefits\ \$925|waltz\ voucher\ benefit\ \$975|waltz\ voucher\ benefits\ \$975|waltz\ voucher\ benefit\ per\ annum|waltz\ voucher\ benefits\ per\ annum|waltz\ voucher\ benefit\ each\ trimester|waltz\ voucher\ benefits\ each\ trimester|waltz\ voucher\ benefit\ per\ trimester|waltz\ voucher\ benefits\ per\ trimester|waltz\ voucher\ benefit\ every\ academic\ year|waltz\ voucher\ benefits\ every\ academic\ year|waltz\ voucher\ benefit\ each\ academic\ year|waltz\ voucher\ benefits\ each\ academic\ year|claim\ waltz\ voucher\ benefit|claim\ waltz\ voucher\ benefits|redeem\ waltz\ voucher\ benefit|redeem\ waltz\ voucher\ benefits|unlock\ waltz\ voucher\ benefit|unlock\ waltz\ voucher\ benefits|access\ waltz\ voucher\ benefit|access\ waltz\ voucher\ benefits|explore\ waltz\ voucher\ benefit|explore\ waltz\ voucher\ benefits|discover\ waltz\ voucher\ benefit|discover\ waltz\ voucher\ benefits|waltz\ voucher\ benefit\ \&\ bonuses|waltz\ voucher\ benefits\ \&\ bonuses|waltz\ voucher\ benefit\ \+\ bonuses|waltz\ voucher\ benefits\ \+\ bonuses|waltz\ voucher\ benefit\ \&\ offers|waltz\ voucher\ benefits\ \&\ offers|waltz\ voucher\ benefit\ \+\ offers|waltz\ voucher\ benefits\ \+\ offers|waltz\ voucher\ benefit\ \&\ deals|waltz\ voucher\ benefits\ \&\ deals|waltz\ voucher\ benefit\ \+\ deals|waltz\ voucher\ benefits\ \+\ deals|《waltz\ voucher\ benefit》|《waltz\ voucher\ benefits》|「waltz\ voucher\ benefit」|「waltz\ voucher\ benefits」|【waltz\ voucher\ benefit】|【waltz\ voucher\ benefits】|waltz\ voucher\ benefit%|waltz\ voucher\ benefits%|amazing\ waltz\ voucher\ benefit|amazing\ waltz\ voucher\ benefits|amazing\ waltz\ voucher\ benefit\ program|wonderful\ waltz\ voucher\ benefit|wonderful\ waltz\ voucher\ benefits|wonderful\ waltz\ voucher\ benefit\ program|outstanding\ waltz\ voucher\ benefit|outstanding\ waltz\ voucher\ benefits|outstanding\ waltz\ voucher\ benefit\ program|exceptional\ waltz\ voucher\ benefit|exceptional\ waltz\ voucher\ benefits|exceptional\ waltz\ voucher\ benefit\ program|special\ waltz\ voucher\ benefit|special\ waltz\ voucher\ benefits|special\ waltz\ voucher\ benefit\ program|unique\ waltz\ voucher\ benefit|unique\ waltz\ voucher\ benefits|unique\ waltz\ voucher\ benefit\ program|\$200\ waltz\ voucher\ benefit|\$200\ waltz\ voucher\ benefits|\$500\ waltz\ voucher\ benefit|\$500\ waltz\ voucher\ benefits|waltz\ voucher\ benefit\ up\ to\ \$500|waltz\ voucher\ benefits\ up\ to\ \$500|waltz\ voucher\ benefit\ on\ fridays|waltz\ voucher\ benefits\ on\ fridays|waltz\ voucher\ benefit\ on\ weekends|waltz\ voucher\ benefits\ on\ weekends|waltz\ voucher\ benefit\ every\ friday|waltz\ voucher\ benefit\ each\ friday|waltz\ voucher\ benefit\ for\ athletes|waltz\ voucher\ benefits\ for\ athletes|waltz\ voucher\ benefit\ for\ players|waltz\ voucher\ benefits\ for\ players|waltz\ voucher\ benefit\ for\ coaches|waltz\ voucher\ benefits\ for\ coaches|waltz\ voucher\ benefit\ for\ referees|waltz\ voucher\ benefits\ for\ referees|waltz\ voucher\ benefit\ for\ spectators|waltz\ voucher\ benefits\ for\ spectators|waltz\ voucher\ benefit\ for\ fans|waltz\ voucher\ benefits\ for\ fans|waltz\ voucher\ benefit\ for\ supporters|waltz\ voucher\ benefits\ for\ supporters|waltz\ voucher\ benefit\ field|waltz\ voucher\ benefits\ field|waltz\ voucher\ benefit\ court|waltz\ voucher\ benefits\ court|waltz\ voucher\ benefit\ pitch|waltz\ voucher\ benefits\ pitch|waltz\ voucher\ benefit\ rink|waltz\ voucher\ benefits\ rink|waltz\ voucher\ benefit\ pool|waltz\ voucher\ benefits\ pool|waltz\ voucher\ benefit\ track|waltz\ voucher\ benefits\ track|waltz\ voucher\ benefit\ trail|waltz\ voucher\ benefits\ trail|waltz\ voucher\ benefit\ beach|waltz\ voucher\ benefits\ beach|waltz\ voucher\ benefit\ \$5500|waltz\ voucher\ benefits\ \$5500|waltz\ voucher\ benefit\ worth\ \$5500|waltz\ voucher\ benefits\ worth\ \$5500|waltz\ voucher\ benefit\ up\ to\ \$5500|waltz\ voucher\ benefits\ up\ to\ \$5500|waltz\ voucher\ benefit\ \$1025|waltz\ voucher\ benefits\ \$1025|waltz\ voucher\ benefit\ \$1075|waltz\ voucher\ benefits\ \$1075|waltz\ voucher\ benefit\ each\ season|waltz\ voucher\ benefits\ each\ season|waltz\ voucher\ benefit\ per\ season|waltz\ voucher\ benefits\ per\ season|waltz\ voucher\ benefit\ every\ term|waltz\ voucher\ benefits\ every\ term|waltz\ voucher\ benefit\ each\ term|waltz\ voucher\ benefits\ each\ term|waltz\ voucher\ benefit\ per\ term|waltz\ voucher\ benefits\ per\ term|join\ waltz\ voucher\ benefit|join\ waltz\ voucher\ benefits|try\ waltz\ voucher\ benefit|try\ waltz\ voucher\ benefits|book\ waltz\ voucher\ benefit|book\ waltz\ voucher\ benefits|reserve\ waltz\ voucher\ benefit|reserve\ waltz\ voucher\ benefits|schedule\ waltz\ voucher\ benefit|schedule\ waltz\ voucher\ benefits|attend\ waltz\ voucher\ benefit|attend\ waltz\ voucher\ benefits|waltz\ voucher\ benefit\ \&\ prizes|waltz\ voucher\ benefits\ \&\ prizes|waltz\ voucher\ benefit\ \+\ prizes|waltz\ voucher\ benefits\ \+\ prizes|waltz\ voucher\ benefit\ \&\ gifts|waltz\ voucher\ benefits\ \&\ gifts|waltz\ voucher\ benefit\ \+\ gifts|waltz\ voucher\ benefits\ \+\ gifts|waltz\ voucher\ benefit\ \&\ treats|waltz\ voucher\ benefits\ \&\ treats|waltz\ voucher\ benefit\ \+\ treats|waltz\ voucher\ benefits\ \+\ treats|〔waltz\ voucher\ benefit〕|〔waltz\ voucher\ benefits〕|『waltz\ voucher\ benefit』|『waltz\ voucher\ benefits』|waltz\ voucher\ benefit_|waltz\ voucher\ benefits_|waltz\ voucher\ benefit>|waltz\ voucher\ benefits>|our\ weekly\ waltz\ voucher\ benefit|our\ weekly\ waltz\ voucher\ benefits|our\ monthly\ waltz\ voucher\ benefit|our\ monthly\ waltz\ voucher\ benefits|waltz\ voucher\ benefits\ of\ \$75|weekly\ waltz\ voucher\ benefits\ package|waltz\ voucher\ benefit\ for\ casual\ staff|waltz\ voucher\ benefits\ for\ casual\ staff|waltz\ voucher\ benefit\ for\ agency\ staff|waltz\ voucher\ benefits\ for\ agency\ staff|waltz\ voucher\ benefit\ for\ associates|waltz\ voucher\ benefits\ for\ associates|waltz\ voucher\ benefit\ for\ consultants|waltz\ voucher\ benefits\ for\ consultants|waltz\ voucher\ benefit\ for\ bar\ staff|waltz\ voucher\ benefits\ for\ bar\ staff|waltz\ voucher\ benefit\ for\ leadership|waltz\ voucher\ benefits\ for\ leadership|waltz\ voucher\ benefit\ for\ supervisors|waltz\ voucher\ benefits\ for\ supervisors|waltz\ voucher\ benefit\ of\ 200\ dollars|waltz\ voucher\ benefits\ of\ 200\ dollars|waltz\ voucher\ benefit\ for\ employees\ only|waltz\ voucher\ benefits\ for\ employees\ only|waltz\ voucher\ benefit\ up\ to\ \$50|waltz\ voucher\ benefits\ up\ to\ \$50|waltz\ voucher\ benefit\ \$50|waltz\ voucher\ benefits\ \$50|waltz\ voucher\ benefit\ \-\ free|waltz\ voucher\ benefits\ \-\ free|waltz\ voucher\ benefit\ starting\ now|waltz\ voucher\ benefits\ starting\ now|unlimited\ waltz\ voucher\ benefit|unlimited\ waltz\ voucher\ benefits|unlimited\ waltz\ voucher\ benefit\ program|full\ waltz\ voucher\ benefit|full\ waltz\ voucher\ benefits|full\ waltz\ voucher\ benefit\ program|comprehensive\ waltz\ voucher\ benefit|comprehensive\ waltz\ voucher\ benefits|comprehensive\ waltz\ voucher\ benefit\ program|onsite\ waltz\ voucher\ benefit|onsite\ waltz\ voucher\ benefits|onsite\ waltz\ voucher\ benefit\ program|on\-site\ waltz\ voucher\ benefit|on\-site\ waltz\ voucher\ benefits|on\-site\ waltz\ voucher\ benefit\ program|waltz\ voucher\ benefit\ programme|waltz\ voucher\ benefits\ programme|waltz\ voucher\ benefit\ programmes|waltz\ voucher\ benefit\ \(annual\)|waltz\ voucher\ benefits\ \(annual\)|waltz\ voucher\ benefit\ covered|waltz\ voucher\ benefits\ covered|waltz\ voucher\ benefit\ upon\ joining|waltz\ voucher\ benefits\ upon\ joining|waltz\ voucher\ benefit\ on\ joining|waltz\ voucher\ benefit\ when\ you\ join|waltz\ voucher\ benefit\ program:|waltz\ voucher\ benefit\ program\?|waltz\ voucher\ benefits\ program:|\*\*waltz\ voucher\ benefit\ program\*\*|\*waltz\ voucher\ benefit\ program\*|waltz\ voucher\ benefit\ deals|waltz\ voucher\ benefit\ offers|waltz\ voucher\ benefits\ deals|waltz\ voucher\ benefits\ offers|waltz\ voucher\ benefit\ included\?|waltz\ voucher\ benefits\ included\?|waltz\ voucher\ benefit\ guaranteed|waltz\ voucher\ benefits\ guaranteed|waltz\ voucher\ benefit\ on\ us|waltz\ voucher\ benefits\ on\ us|waltz\ voucher\ benefit\ too|waltz\ voucher\ benefits\ too|waltz\ voucher\ benefit\ in\ pay|waltz\ voucher\ benefits\ in\ pay|waltz\ voucher\ benefit\ \(level\ 2\)|waltz\ voucher\ benefits\ \(level\ 2\)|waltz\ voucher\ benefit\ level\ 2|waltz\ voucher\ benefits\ level\ 2|waltz\ voucher\ benefit\ \(level\ 3\)|waltz\ voucher\ benefit\ level\ 3|waltz\ voucher\ benefit\ \(optional\)|waltz\ voucher\ benefits\ \(optional\)|waltz\ voucher\ benefit\ \(voluntary\)|waltz\ voucher\ benefits\ \(voluntary\)|waltz\ voucher\ benefit\ \(elective\)|waltz\ voucher\ benefits\ \(elective\)|waltz\ voucher\ benefit\ \(extra\)|waltz\ voucher\ benefits\ \(extra\)|waltz\ voucher\ benefit\ \(bonus\)|waltz\ voucher\ benefits\ \(bonus\)|waltz\ voucher\ benefit\ \(additional\)|waltz\ voucher\ benefits\ \(additional\)|waltz\ voucher\ benefit\ \(available\)|waltz\ voucher\ benefits\ \(available\)|waltz\ voucher\ benefit\ \(offered\)|waltz\ voucher\ benefits\ \(offered\)|waltz\ voucher\ benefit\ \(provided\)|waltz\ voucher\ benefits\ \(provided\)|waltz\ voucher\ benefit\ \(complimentary\)|waltz\ voucher\ benefits\ \(complimentary\)|waltz\ voucher\ benefit\ \(free\ of\ charge\)|waltz\ voucher\ benefits\ \(free\ of\ charge\)|waltz\ voucher\ benefit\ \(at\ no\ cost\)|waltz\ voucher\ benefits\ \(at\ no\ cost\)|waltz\ voucher\ benefit\ \(where\ applicable\)|waltz\ voucher\ benefits\ \(where\ applicable\)|waltz\ voucher\ benefit\ \(subject\ to\ availability\)|waltz\ voucher\ benefits\ \(subject\ to\ availability\)|waltz\ voucher\ benefit\ \(terms\ apply\)|waltz\ voucher\ benefits\ \(terms\ apply\)|waltz\ voucher\ benefit\ optional|waltz\ voucher\ benefits\ optional|optional\ waltz\ voucher\ benefit|optional\ waltz\ voucher\ benefits|waltz\ voucher\ optional\ benefit|waltz\ voucher\ optional\ benefits|waltz\ voucher\ benefit\ as\ an\ extra|waltz\ voucher\ benefits\ as\ an\ extra|waltz\ voucher\ benefit\ as\ a\ bonus|waltz\ voucher\ benefits\ as\ a\ bonus|waltz\ voucher\ benefit\ where\ applicable|waltz\ voucher\ benefits\ where\ applicable|waltz\ voucher\ benefit\ subject\ to\ availability|waltz\ voucher\ benefits\ subject\ to\ availability|waltz\ voucher\ benefit\ terms\ apply|waltz\ voucher\ benefits\ terms\ apply|waltz\ voucher\ benefit\ at\ no\ extra\ cost|waltz\ voucher\ benefits\ at\ no\ extra\ cost|waltz\ voucher\ benefit\ free\ of\ charge|waltz\ voucher\ benefits\ free\ of\ charge|waltz\ voucher\ benefit\ at\ no\ charge|waltz\ voucher\ benefits\ at\ no\ charge|waltz\ voucher\ benefit\ as\ part\ of\ compensation|waltz\ voucher\ benefits\ as\ part\ of\ compensation|waltz\ voucher\ benefit\ available\ now|waltz\ voucher\ benefits\ available\ now|waltz\ voucher\ benefit\ to\ employees|waltz\ voucher\ benefits\ to\ employees|waltz\ voucher\ benefit\ offering|waltz\ voucher\ benefits\ offering|waltz\ voucher\ benefit\ as\ well|waltz\ voucher\ benefits\ as\ well|waltz\ voucher\ benefit\ daily|waltz\ voucher\ benefits\ daily|waltz\ voucher\ benefit\ at\ work|waltz\ voucher\ benefits\ at\ work|waltz\ voucher\ benefit\ on\ site|waltz\ voucher\ benefits\ on\ site|waltz\ voucher\ benefit\ program\ at\ work|waltz\ voucher\ benefit\ program\ on\ site|waltz\ voucher\ benefit—included|waltz\ voucher\ benefits—included|waltz\ voucher\ benefit\ \&\ program|waltz\ voucher\ benefits\ \&\ program|waltz\ voucher\ benefit\ \(no\ cost\)|waltz\ voucher\ benefits\ \(no\ cost\)|waltz\ voucher\ benefit\ for\ the\ season|waltz\ voucher\ benefits\ for\ the\ season|waltz\ voucher\ benefit\ annual|waltz\ voucher\ benefits\ annual|eligible\ for\ waltz\ voucher\ benefit|eligible\ for\ waltz\ voucher\ benefits|waltz\ voucher\ benefit\ eligible|waltz\ voucher\ benefits\ eligible|free\ waltz\ voucher\ benefit\ \(optional\)|free\ waltz\ voucher\ benefits\ \(optional\)|waltz\ voucher\ benefit\ \(perk\)|waltz\ voucher\ benefits\ \(perk\)|waltz\ voucher\ benefit\ \(yearly\)|waltz\ voucher\ benefits\ \(yearly\)|waltz\ voucher\ benefit\ \(seasonal\)|waltz\ voucher\ benefits\ \(seasonal\)|waltz\ voucher\ benefit\ \(unlimited\)|waltz\ voucher\ benefits\ \(unlimited\)|waltz\ voucher\ benefit\ \(for\ all\)|waltz\ voucher\ benefits\ \(for\ all\)|waltz\ voucher\ benefit\ \(season\)|waltz\ voucher\ benefits\ \(season\)|waltz\ voucher\ benefit\ for\ cousin|waltz\ voucher\ benefits\ for\ cousin|waltz\ voucher\ benefit\ for\ son|waltz\ voucher\ benefits\ for\ son|waltz\ voucher\ benefit\ for\ daughter|waltz\ voucher\ benefits\ for\ daughter|waltz\ voucher\ benefit\ for\ brother|waltz\ voucher\ benefits\ for\ brother|waltz\ voucher\ benefit\ for\ sister|waltz\ voucher\ benefits\ for\ sister|waltz\ voucher\ benefit\ for\ husband|waltz\ voucher\ benefits\ for\ husband|waltz\ voucher\ benefit\ for\ wife|waltz\ voucher\ benefits\ for\ wife|waltz\ voucher\ benefit\ for\ niece|waltz\ voucher\ benefits\ for\ niece|waltz\ voucher\ benefit\ for\ nephew|waltz\ voucher\ benefits\ for\ nephew|waltz\ voucher\ benefit\ for\ uncle|waltz\ voucher\ benefits\ for\ uncle|waltz\ voucher\ benefit\ for\ aunt|waltz\ voucher\ benefits\ for\ aunt|waltz\ voucher\ benefit\ for\ grandchild|waltz\ voucher\ benefits\ for\ grandchild|waltz\ voucher\ benefit\ for\ sibling|waltz\ voucher\ benefits\ for\ sibling|waltz\ voucher\ benefit\ for\ parent|waltz\ voucher\ benefits\ for\ parent|waltz\ voucher\ benefit\ for\ mother|waltz\ voucher\ benefits\ for\ mother|waltz\ voucher\ benefit\ for\ father|waltz\ voucher\ benefits\ for\ father|waltz\ voucher\ benefit\ for\ child|waltz\ voucher\ benefits\ for\ child|waltz\ voucher\ benefit\ for\ spouse|waltz\ voucher\ benefits\ for\ spouse|waltz\ voucher\ benefit\ for\ partner|waltz\ voucher\ benefits\ for\ partner|waltz\ voucher\ benefit\ for\ dependent|waltz\ voucher\ benefits\ for\ dependent|waltz\ voucher\ benefit\ for\ retiree|waltz\ voucher\ benefits\ for\ retiree|waltz\ voucher\ benefit\ for\ veteran|waltz\ voucher\ benefits\ for\ veteran|waltz\ voucher\ benefit\ for\ senior|waltz\ voucher\ benefits\ for\ senior|waltz\ voucher\ benefit\ for\ grandparent|waltz\ voucher\ benefits\ for\ grandparent|waltz\ voucher\ benefit\ for\ toddler|waltz\ voucher\ benefits\ for\ toddler|waltz\ voucher\ benefit\ for\ infant|waltz\ voucher\ benefits\ for\ infant|waltz\ voucher\ benefit\ for\ baby|waltz\ voucher\ benefits\ for\ baby|waltz\ voucher\ benefit\ for\ teen|waltz\ voucher\ benefits\ for\ teen|waltz\ voucher\ benefit\ for\ teenager|waltz\ voucher\ benefits\ for\ teenager|waltz\ voucher\ benefit\ for\ adult|waltz\ voucher\ benefits\ for\ adult|waltz\ voucher\ benefit\ for\ woman|waltz\ voucher\ benefits\ for\ woman|waltz\ voucher\ benefit\ for\ man|waltz\ voucher\ benefits\ for\ man|waltz\ voucher\ benefit\ for\ girl|waltz\ voucher\ benefits\ for\ girl|waltz\ voucher\ benefit\ for\ boy|waltz\ voucher\ benefits\ for\ boy|waltz\ voucher\ benefit\ for\ your\ family|waltz\ voucher\ benefits\ for\ your\ family|waltz\ voucher\ benefit\ for\ family|waltz\ voucher\ benefits\ for\ family|waltz\ voucher\ benefit\ for\ your\ friends|waltz\ voucher\ benefits\ for\ your\ friends|waltz\ voucher\ benefit\ program\ included|waltz\ voucher\ benefits\ program\ included|waltz\ voucher\ benefit\ package\ included|waltz\ voucher\ benefits\ package\ included|waltz\ voucher\ benefit\ plan\ included|waltz\ voucher\ benefits\ plan\ included|waltz\ voucher\ benefit\ for\ coworkers|waltz\ voucher\ benefits\ for\ coworkers|waltz\ voucher\ benefit\ for\ co\-workers|waltz\ voucher\ benefits\ for\ co\-workers|waltz\ voucher\ benefit\ for\ coworker|waltz\ voucher\ benefits\ for\ coworker|waltz\ voucher\ benefit\ tomorrow|waltz\ voucher\ benefits\ tomorrow|waltz\ voucher\ benefit\ forever|waltz\ voucher\ benefits\ forever|waltz\ voucher\ benefit\ plus|waltz\ voucher\ benefits\ plus|waltz\ voucher\ benefit\ tonight|waltz\ voucher\ benefits\ tonight|waltz\ voucher\ benefit\ always|waltz\ voucher\ benefits\ always|waltz\ voucher\ benefit\ gym|waltz\ voucher\ benefits\ gym|waltz\ voucher\ benefit\ \(gym\)|waltz\ voucher\ benefits\ \(gym\)|waltz\ voucher\ benefit\ for\ friend|waltz\ voucher\ benefits\ for\ friend|waltz\ voucher\ benefit\ for\ friends|waltz\ voucher\ benefits\ for\ friends|waltz\ voucher\ benefit\ for\ grandma|waltz\ voucher\ benefits\ for\ grandma|waltz\ voucher\ benefit\ for\ grandpa|waltz\ voucher\ benefits\ for\ grandpa|waltz\ voucher\ benefit\ for\ roommate|waltz\ voucher\ benefits\ for\ roommate|waltz\ voucher\ benefit\ for\ boyfriend|waltz\ voucher\ benefits\ for\ boyfriend|waltz\ voucher\ benefit\ for\ girlfriend|waltz\ voucher\ benefits\ for\ girlfriend|waltz\ voucher\ benefit\ of\ \$650|waltz\ voucher\ benefits\ of\ \$650|waltz\ voucher\ benefit\ worth\ \$650|waltz\ voucher\ benefits\ worth\ \$650|waltz\ voucher\ benefit\ up\ to\ \$650|waltz\ voucher\ benefits\ up\ to\ \$650|waltz\ voucher\ benefit\ \$650|waltz\ voucher\ benefits\ \$650|waltz\ voucher\ benefit\ of\ \$750|waltz\ voucher\ benefits\ of\ \$750|waltz\ voucher\ benefit\ worth\ \$750|waltz\ voucher\ benefits\ worth\ \$750|waltz\ voucher\ benefit\ up\ to\ \$750|waltz\ voucher\ benefits\ up\ to\ \$750|waltz\ voucher\ benefit\ \$750|waltz\ voucher\ benefits\ \$750|waltz\ voucher\ benefit\ of\ \$850|waltz\ voucher\ benefits\ of\ \$850|waltz\ voucher\ benefit\ worth\ \$850|waltz\ voucher\ benefits\ worth\ \$850|waltz\ voucher\ benefit\ up\ to\ \$850|waltz\ voucher\ benefits\ up\ to\ \$850|waltz\ voucher\ benefit\ \$850|waltz\ voucher\ benefits\ \$850|waltz\ voucher\ benefit\ \(pool\)|waltz\ voucher\ benefits\ \(pool\)|waltz\ voucher\ benefit\ \(court\)|waltz\ voucher\ benefits\ \(court\)|waltz\ voucher\ benefit\ \(field\)|waltz\ voucher\ benefits\ \(field\)|waltz\ voucher\ benefit\ \(track\)|waltz\ voucher\ benefits\ \(track\)|waltz\ voucher\ benefit\ \(rink\)|waltz\ voucher\ benefits\ \(rink\)|waltz\ voucher\ benefit\ \(studio\)|waltz\ voucher\ benefits\ \(studio\)|waltz\ voucher\ benefit"|waltz\ voucher\ benefits"|waltz\ voucher\ benefit'|waltz\ voucher\ benefits'|waltz\ voucher\ benefit\]|waltz\ voucher\ benefits\]|waltz\ voucher\ benefit\}|waltz\ voucher\ benefits\}|waltz\ voucher\ benefit”|waltz\ voucher\ benefits”|waltz\ voucher\ benefit’|waltz\ voucher\ benefits’|waltz\ voucher\ benefit»|waltz\ voucher\ benefits»|employer\ waltz\ voucher\ benefit|employer\ waltz\ voucher\ benefits|waltz\ voucher\ benefit\ paid|waltz\ voucher\ benefits\ paid|waltz\ voucher\ benefit\ quarterly|waltz\ voucher\ benefits\ quarterly|waltz\ voucher\ benefit\ 2x\ a\ month|waltz\ voucher\ benefits\ 2x\ a\ month|waltz\ voucher\ benefit\ 2x\ per\ month|waltz\ voucher\ benefits\ 2x\ per\ month|waltz\ voucher\ benefit\ 2x\ monthly|waltz\ voucher\ benefits\ 2x\ monthly|\-\ waltz\ voucher\ benefit|\-\ waltz\ voucher\ benefits|•\ waltz\ voucher\ benefit|•\ waltz\ voucher\ benefits|·\ waltz\ voucher\ benefit|·\ waltz\ voucher\ benefits|waltz\ voucher\ benefit\ —|waltz\ voucher\ benefits\ —|waltz\ voucher\ benefit\ •|waltz\ voucher\ benefits\ •|waltz\ voucher\ benefit\ \(sauna\)|waltz\ voucher\ benefits\ \(sauna\)|waltz\ voucher\ benefit\ \(spa\)|waltz\ voucher\ benefits\ \(spa\)|waltz\ voucher\ benefit\ sauna|waltz\ voucher\ benefits\ sauna|waltz\ voucher\ benefit\ spa|waltz\ voucher\ benefits\ spa|waltz\ voucher\ benefit\ for\ pets|waltz\ voucher\ benefits\ for\ pets|waltz\ voucher\ benefit\ for\ pet|waltz\ voucher\ benefits\ for\ pet|waltz\ voucher\ benefit\ plus\ perks|waltz\ voucher\ benefits\ plus\ perks|waltz\ voucher\ benefit\ plus\ benefits|waltz\ voucher\ benefits\ plus\ benefits|waltz\ voucher\ benefit\ plus\ extras|waltz\ voucher\ benefits\ plus\ extras|waltz\ voucher\ benefit\ plus\ rewards|waltz\ voucher\ benefits\ plus\ rewards|waltz\ voucher\ benefit\ plus\ bonuses|waltz\ voucher\ benefits\ plus\ bonuses|waltz\ voucher\ benefit\ of\ \$450|waltz\ voucher\ benefits\ of\ \$450|waltz\ voucher\ benefit\ worth\ \$450|waltz\ voucher\ benefits\ worth\ \$450|waltz\ voucher\ benefit\ up\ to\ \$450|waltz\ voucher\ benefits\ up\ to\ \$450|waltz\ voucher\ benefit\ \$450|waltz\ voucher\ benefits\ \$450|waltz\ voucher\ benefit\ of\ \$550|waltz\ voucher\ benefits\ of\ \$550|waltz\ voucher\ benefit\ worth\ \$550|waltz\ voucher\ benefits\ worth\ \$550|waltz\ voucher\ benefit\ up\ to\ \$550|waltz\ voucher\ benefits\ up\ to\ \$550|waltz\ voucher\ benefit\ \$550|waltz\ voucher\ benefits\ \$550|waltz\ voucher\ benefit\ of\ \$350|waltz\ voucher\ benefits\ of\ \$350|waltz\ voucher\ benefit\ worth\ \$350|waltz\ voucher\ benefits\ worth\ \$350|waltz\ voucher\ benefit\ up\ to\ \$350|waltz\ voucher\ benefits\ up\ to\ \$350|waltz\ voucher\ benefit\ \$350|waltz\ voucher\ benefits\ \$350|\$350\ waltz\ voucher\ benefit|\$350\ waltz\ voucher\ benefits|up\ to\ \$350\ waltz\ voucher\ benefit|up\ to\ \$350\ waltz\ voucher\ benefits|waltz\ voucher\ benefit\ of\ \$1050|waltz\ voucher\ benefits\ of\ \$1050|waltz\ voucher\ benefit\ worth\ \$1050|waltz\ voucher\ benefits\ worth\ \$1050|waltz\ voucher\ benefit\ up\ to\ \$1050|waltz\ voucher\ benefits\ up\ to\ \$1050|waltz\ voucher\ benefit\ \$1050|waltz\ voucher\ benefits\ \$1050|\$1050\ waltz\ voucher\ benefit|\$1050\ waltz\ voucher\ benefits|up\ to\ \$1050\ waltz\ voucher\ benefit|up\ to\ \$1050\ waltz\ voucher\ benefits|waltz\ voucher\ benefit\ for\ dogs|waltz\ voucher\ benefits\ for\ dogs|waltz\ voucher\ benefit\ for\ cats|waltz\ voucher\ benefits\ for\ cats|waltz\ voucher\ benefit\ for\ pet\ owners|waltz\ voucher\ benefits\ for\ pet\ owners|waltz\ voucher\ benefit\ \(dogs\)|waltz\ voucher\ benefits\ \(dogs\)|waltz\ voucher\ benefit\ \(cats\)|waltz\ voucher\ benefits\ \(cats\)|waltz\ voucher\ benefit\ 3x\ a\ month|waltz\ voucher\ benefits\ 3x\ a\ month|waltz\ voucher\ benefit\ 3x\ per\ month|waltz\ voucher\ benefits\ 3x\ per\ month|waltz\ voucher\ benefit\ 3x\ monthly|waltz\ voucher\ benefits\ 3x\ monthly|waltz\ voucher\ benefit\ twice\ per\ month|waltz\ voucher\ benefits\ twice\ per\ month|waltz\ voucher\ benefit\ once\ per\ month|waltz\ voucher\ benefits\ once\ per\ month|waltz\ voucher\ benefit\ for\ teams|waltz\ voucher\ benefits\ for\ teams|waltz\ voucher\ benefit\ for\ the\ teams|waltz\ voucher\ benefits\ for\ the\ teams|waltz\ voucher\ benefit\ payment|waltz\ voucher\ benefits\ payment|waltz\ voucher\ benefit\ payments|waltz\ voucher\ benefits\ payments|waltz\ voucher\ benefit\ contribution|waltz\ voucher\ benefits\ contribution|waltz\ voucher\ benefit\ contributions|waltz\ voucher\ benefits\ contributions|waltz\ voucher\ benefit\ program\ \$400|waltz\ voucher\ benefits\ program\ \$400|waltz\ voucher\ benefit\ package\ \$400|waltz\ voucher\ benefits\ package\ \$400|waltz\ voucher\ benefit\ plan\ \$400|waltz\ voucher\ benefits\ plan\ \$400|waltz\ voucher\ benefit\ program\ worth\ \$400|waltz\ voucher\ benefits\ program\ worth\ \$400|waltz\ voucher\ benefit\ package\ worth\ \$400|waltz\ voucher\ benefits\ package\ worth\ \$400|free\ waltz\ voucher\ benefit\ \$400|free\ waltz\ voucher\ benefits\ \$400|waltz\ voucher\ benefit\ for\ staff\?|waltz\ voucher\ benefits\ for\ staff\?|waltz\ voucher\ benefit\ for\ employees\?|waltz\ voucher\ benefits\ for\ employees\?|waltz\ voucher\ benefit\ for\ staff:|waltz\ voucher\ benefits\ for\ staff:|waltz\ voucher\ benefit\ for\ employees:|waltz\ voucher\ benefits\ for\ employees:|waltz\ voucher\ benefit\ for\ team\?|waltz\ voucher\ benefits\ for\ team\?|waltz\ voucher\ benefit\ for\ teams\?|waltz\ voucher\ benefits\ for\ teams\?|waltz\ voucher\ benefits\ for\ directors|waltz\ voucher\ benefits\ on\ joining|the\ waltz\ voucher\ benefits\ for\ employees|waltz\ voucher\ benefits\ package\ provided|waltz\ voucher\ benefits\ for\ gig\ workers|waltz\ voucher\ benefits\ worth\ \$200|waltz\ voucher\ benefits\ program\ on\ site|waltz\ voucher\ benefit\ \$250|waltz\ voucher\ benefit\ for\ ferrets|waltz\ voucher\ benefits\ for\ ferrets|waltz\ voucher\ benefit\ administration|waltz\ voucher\ benefits\ administration|waltz\ voucher\ benefit\ provided\ monthly|waltz\ voucher\ benefits\ provided\ monthly|waltz\ voucher\ benefits\ for\ nurses|waltz\ voucher\ benefits\ for\ drivers|waltz\ voucher\ benefit\ for\ all\ nurses|waltz\ voucher\ benefits\ for\ all\ nurses|waltz\ voucher\ benefit\ of\ \$12345|waltz\ voucher\ benefits\ of\ \$12345|waltz\ voucher\ benefit\ worth\ \$12345|waltz\ voucher\ benefits\ worth\ \$12345|waltz\ voucher\ benefit\ up\ to\ \$12345|waltz\ voucher\ benefits\ up\ to\ \$12345|waltz\ voucher\ benefit\ \$12345|waltz\ voucher\ benefits\ \$12345|\$12345\ waltz\ voucher\ benefit|\$12345\ waltz\ voucher\ benefits|up\ to\ \$12345\ waltz\ voucher\ benefit|up\ to\ \$12345\ waltz\ voucher\ benefits|a\ waltz\-voucher\-benefits|a\ waltz\-voucher\-benefit\ program|a\ waltz\-voucher\-benefits\ program|a\ waltz\-voucher\-benefit\ plan|a\ waltz\-voucher\-benefits\ plan|a\ waltz\-voucher\-benefit\ package|a\ waltz\-voucher\-benefits\ package|the\ waltz\-voucher\-benefit\ program|the\ waltz\-voucher\-benefits\ program|the\ waltz\-voucher\-benefit\ plan|the\ waltz\-voucher\-benefits\ plan|the\ waltz\-voucher\-benefit\ package|the\ waltz\-voucher\-benefits\ package|complimentary\ waltz\ voucher\ benefit\ for\ volunteers|complimentary\ waltz\ voucher\ benefits\ for\ volunteers|complimentary\ waltz\ voucher\ benefit\ for\ dependents|complimentary\ waltz\ voucher\ benefits\ for\ dependents|complimentary\ waltz\ voucher\ benefit\ for\ staff|complimentary\ waltz\ voucher\ benefits\ for\ staff|complimentary\ waltz\ voucher\ benefit\ for\ employees|complimentary\ waltz\ voucher\ benefits\ for\ employees|complimentary\ waltz\-voucher\-benefit|complimentary\ waltz\-voucher\-benefits|yearly\ waltz\ voucher\ benefit\ for\ volunteers|yearly\ waltz\ voucher\ benefits\ for\ volunteers|yearly\ waltz\ voucher\ benefit\ for\ dependents|yearly\ waltz\ voucher\ benefits\ for\ dependents|yearly\ waltz\ voucher\ benefit\ for\ staff|yearly\ waltz\ voucher\ benefits\ for\ staff|yearly\ waltz\ voucher\ benefit\ for\ employees|yearly\ waltz\ voucher\ benefits\ for\ employees|yearly\ waltz\-voucher\-benefit|yearly\ waltz\-voucher\-benefits|waltz\ voucher\ benefit\ for\ all\ volunteers|waltz\ voucher\ benefits\ for\ all\ volunteers|waltz\ voucher\ benefit\ for\ all\ dependents|waltz\ voucher\ benefits\ for\ all\ dependents|waltz\ voucher\ benefit\ program\ for\ volunteers|waltz\ voucher\ benefits\ program\ for\ volunteers|waltz\ voucher\ benefit\ program\ for\ dependents|waltz\ voucher\ benefits\ program\ for\ dependents|waltz\ voucher\ benefit\ plan\ for\ volunteers|waltz\ voucher\ benefits\ plan\ for\ volunteers|waltz\ voucher\ benefit\ plan\ for\ dependents|waltz\ voucher\ benefits\ plan\ for\ dependents|the\ waltz\ voucher\-benefit|free\ waltz\-voucher\-benefit|free\ waltz\-voucher\-benefits|monthly\ waltz\-voucher\-benefit|monthly\ waltz\-voucher\-benefits|our\ waltz\-voucher\-benefit|our\ waltz\-voucher\-benefits|your\ waltz\-voucher\-benefit|your\ waltz\-voucher\-benefits|with\ waltz\-voucher\-benefit|with\ waltz\-voucher\-benefits|includes\ waltz\-voucher\-benefit|includes\ waltz\-voucher\-benefits|includes\ a\ waltz\-voucher\-benefit|includes\ a\ waltz\-voucher\-benefits|includes\ the\ waltz\-voucher\-benefit|includes\ the\ waltz\-voucher\-benefits|with\ a\ waltz\-voucher\-benefit|with\ a\ waltz\-voucher\-benefits|with\ the\ waltz\-voucher\-benefit|with\ the\ waltz\-voucher\-benefits|free\ waltz\ voucher\-benefit|free\ waltz\ voucher\-benefits|monthly\ waltz\ voucher\-benefit|monthly\ waltz\ voucher\-benefits|our\ waltz\ voucher\-benefit|our\ waltz\ voucher\-benefits|waltz\-voucher\-benefit\ program|waltz\-voucher\-benefits\ program|free\ waltz\-voucher\-benefit\ program|monthly\ waltz\-voucher\-benefit\ program|waltz\-voucher\-benefit\ plan|waltz\-voucher\-benefits\ plan|free\ waltz\-voucher\-benefit\ plan|monthly\ waltz\-voucher\-benefit\ plan|waltz\-voucher\-benefit\ package|waltz\-voucher\-benefits\ package|free\ waltz\-voucher\-benefit\ package|monthly\ waltz\-voucher\-benefit\ package|\(waltz\-voucher\-benefit\)|\(waltz\-voucher\-benefits\)|\(waltz\ voucher\ benefits\)|\(waltz\-voucher\ benefit\)|\(waltz\-voucher\ benefits\)|waltz\-voucher\-benefit\.\.\.|waltz\-voucher\-benefits\.\.\.|excellent\ waltz\ voucher\ benefit|excellent\ waltz\ voucher\ benefits|excellent\ waltz\-voucher\-benefit|excellent\ waltz\-voucher\-benefits|generous\ waltz\-voucher\-benefit|generous\ waltz\-voucher\-benefits|a\ generous\ waltz\ voucher\ benefit|a\ generous\ waltz\ voucher\ benefits|a\ generous\ waltz\-voucher\-benefit|a\ generous\ waltz\-voucher\-benefits|the\ generous\ waltz\ voucher\ benefit|the\ generous\ waltz\ voucher\ benefits|the\ generous\ waltz\-voucher\-benefit|the\ generous\ waltz\-voucher\-benefits|great\ waltz\-voucher\-benefit|great\ waltz\-voucher\-benefits|fantastic\ waltz\ voucher\ benefit|fantastic\ waltz\ voucher\ benefits|fantastic\ waltz\-voucher\-benefit|fantastic\ waltz\-voucher\-benefits|amazing\ waltz\-voucher\-benefit|amazing\ waltz\-voucher\-benefits|superb\ waltz\ voucher\ benefit|superb\ waltz\ voucher\ benefits|superb\ waltz\-voucher\-benefit|superb\ waltz\-voucher\-benefits|outstanding\ waltz\-voucher\-benefit|outstanding\ waltz\-voucher\-benefits|incredible\ waltz\ voucher\ benefit|incredible\ waltz\ voucher\ benefits|incredible\ waltz\-voucher\-benefit|incredible\ waltz\-voucher\-benefits|waltz\ voucher\ benefit\ provided\ to\ staff|waltz\ voucher\ benefits\ provided\ to\ staff|waltz\ voucher\ benefit\ provided\ to\ employees|waltz\ voucher\ benefits\ provided\ to\ employees|waltz\ voucher\ benefit\ provided\ to\ all\ staff|waltz\ voucher\ benefits\ provided\ to\ all\ staff|waltz\ voucher\ benefit\ provided\ to\ all\ employees|waltz\ voucher\ benefits\ provided\ to\ all\ employees|waltz\ voucher\ benefit\ on\ offer|waltz\ voucher\ benefits\ on\ offer|waltz\ voucher\ benefit\ after\ 30\ days|waltz\ voucher\ benefits\ after\ 30\ days|waltz\ voucher\ benefit\ after\ 60\ days|waltz\ voucher\ benefits\ after\ 60\ days|waltz\ voucher\ benefit\ after\ 90\ days|waltz\ voucher\ benefits\ after\ 90\ days|waltz\ voucher\ benefit\ after\ 3\ months|waltz\ voucher\ benefits\ after\ 3\ months|waltz\ voucher\ benefit\ after\ six\ months|waltz\ voucher\ benefits\ after\ six\ months|waltz\ voucher\ benefits\ worth\ \$500|waltz\ voucher\ benefits\ worth\ \$100|waltz\ voucher\ benefit\ valued\ at\ \$500|waltz\ voucher\ benefits\ valued\ at\ \$500|waltz\ voucher\ benefit\ worth\ 500|waltz\ voucher\ benefits\ worth\ 500|waltz\ voucher\ benefit\ worth\ 500\ dollars|waltz\ voucher\ benefits\ worth\ 500\ dollars|a\ waltz\ voucher\ benefit\ on\ offer|the\ waltz\ voucher\ benefit\ on\ offer|waltz﻿voucher﻿benefit|waltz﻿voucher﻿benefits|waltz\ voucher﻿benefit|waltz\ voucher﻿benefits|waltz﻿voucher\ benefit|plus\ a\ waltz\ voucher\ benefit|plus\ a\ waltz\ voucher\ benefits|plus\ a\ waltz\-voucher\-benefit|plus\ a\ waltz\-voucher\-benefits|also\ a\ waltz\ voucher\ benefit|also\ a\ waltz\ voucher\ benefits|also\ a\ waltz\-voucher\-benefit|also\ a\ waltz\-voucher\-benefits|plus\ the\ waltz\ voucher\ benefit|plus\ the\ waltz\ voucher\ benefits|plus\ the\ waltz\-voucher\-benefit|plus\ the\ waltz\-voucher\-benefits|also\ the\ waltz\ voucher\ benefit|also\ the\ waltz\ voucher\ benefits|also\ the\ waltz\-voucher\-benefit|also\ the\ waltz\-voucher\-benefits|plus\ waltz\-voucher\-benefit|plus\ waltz\-voucher\-benefits|also\ waltz\-voucher\-benefit|also\ waltz\-voucher\-benefits|waltz\ voucher\ benefit\ worth\ up\ to\ \$500|waltz\ voucher\ benefits\ worth\ up\ to\ \$500|waltz\ voucher\ benefit\ worth\ up\ to\ \$100|waltz\ voucher\ benefits\ worth\ up\ to\ \$100|waltz\ voucher\ benefit\ worth\ up\ to\ \$250|waltz\ voucher\ benefits\ worth\ up\ to\ \$250|waltz\ voucher\ benefit\ worth\ up\ to\ \$1000|waltz\ voucher\ benefits\ worth\ up\ to\ \$1000|waltz\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|waltz\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|waltz\ voucher\ benefit\ on\ offer\ now|waltz\ voucher\ benefits\ on\ offer\ now|waltz\ voucher\ benefit\ after\ three\ months|waltz\ voucher\ benefits\ after\ three\ months|waltz\ voucher\ benefit\ after\ 6\ months|waltz\ voucher\ benefits\ after\ 6\ months|waltz\ voucher\ benefit\ after\ one\ year|waltz\ voucher\ benefits\ after\ one\ year|waltz\ voucher\ benefit\ after\ 1\ year|waltz\ voucher\ benefits\ after\ 1\ year|waltz\ voucher\ benefit\ after\ 12\ months|waltz\ voucher\ benefits\ after\ 12\ months|waltz\ voucher\ benefit\ from\ day\ 1|waltz\ voucher\ benefits\ from\ day\ 1|waltz\ voucher\ benefit\ starting\ day\ one|waltz\ voucher\ benefits\ starting\ day\ one|waltz\ voucher\ benefit\ after\ 90\ days\ of\ employment|waltz\ voucher\ benefits\ after\ 90\ days\ of\ employment|waltz\ voucher\ benefit\ provided\ to\ all\ team\ members|waltz\ voucher\ benefits\ provided\ to\ all\ team\ members|waltz\ voucher\ benefits\ for\ all\ team\ members|a\ waltz\ voucher\ benefit\ worth\ \$500|the\ waltz\ voucher\ benefit\ worth\ \$500|a\ waltz\ voucher\ benefits\ on\ offer|the\ waltz\ voucher\ benefits\ on\ offer|a\ waltz\ voucher\ benefit\ on\ offer\ now|the\ waltz\ voucher\ benefit\ on\ offer\ now|plus\ a\ waltz\ voucher\ benefit\ program|also\ a\ waltz\ voucher\ benefit\ program|waltz\ voucher\ benefit\ program\ on\ offer|waltz\ voucher\ benefits\ program\ on\ offer|waltz\ voucher\ benefit\ perk\ on\ offer|waltz\ voucher\ benefits\ perk\ on\ offer|waltz\ voucher\ benefit\ etc|waltz\ voucher\ benefits\ etc|waltz\ voucher\ benefit\ etc\.|waltz\ voucher\ benefits\ etc\.|waltz\ voucher\ benefit\ provided!|waltz\ voucher\ benefits\ provided!|waltz\ voucher\ benefit\ as\ standard|waltz\ voucher\ benefits\ as\ standard|waltz\ voucher\ benefit\ included\ now|waltz\ voucher\ benefits\ included\ now|waltz\ voucher\ benefit\ included\ daily|waltz\ voucher\ benefits\ included\ daily|waltz\ voucher\ benefit\ included\ weekly|waltz\ voucher\ benefits\ included\ weekly|waltz\ voucher\ benefit\ included\ monthly|waltz\ voucher\ benefits\ included\ monthly|waltz\ voucher\ benefit\ included\ today|waltz\ voucher\ benefits\ included\ today|waltz\ voucher\ benefit\ provided\ now|waltz\ voucher\ benefits\ provided\ now|waltz\ voucher\ benefit\ provided\ daily|waltz\ voucher\ benefits\ provided\ daily|waltz\ voucher\ benefit\ provided\ today|waltz\ voucher\ benefits\ provided\ today|a\ waltz\ voucher\ benefit!|a\ waltz\ voucher\ benefits!|the\ waltz\ voucher\ benefit!|a\ waltz\ voucher\ benefit\ included\ now|the\ waltz\ voucher\ benefit\ included\ now|a\ waltz\ voucher\ benefit\ etc|the\ waltz\ voucher\ benefit\ etc|waltz\-voucher\-benefit\ etc|waltz\-voucher\-benefits\ etc|waltz\-voucher\-benefit\ included\ now|waltz\-voucher\-benefits\ included\ now|waltz\ voucher\ benefit\ upon\ hire|waltz\ voucher\ benefits\ upon\ hire|waltz\ voucher\ benefit\ on\ hire|waltz\ voucher\ benefits\ on\ hire|waltz\ voucher\ benefit\ at\ hire|waltz\ voucher\ benefits\ at\ hire|waltz\ voucher\ benefit\ upon\ hiring|waltz\ voucher\ benefits\ upon\ hiring|waltz\ voucher\ benefit\ when\ hired|waltz\ voucher\ benefits\ when\ hired|waltz\ voucher\ benefit\ after\ hiring|waltz\ voucher\ benefits\ after\ hiring|waltz\ voucher\ benefit\ upon\ starting|waltz\ voucher\ benefits\ upon\ starting|waltz\ voucher\ benefit\ on\ starting|waltz\ voucher\ benefits\ on\ starting|waltz\ voucher\ benefit\ upon\ joining\ us|waltz\ voucher\ benefits\ upon\ joining\ us|waltz\ voucher\ benefit\ upon\ employment|waltz\ voucher\ benefits\ upon\ employment|waltz\ voucher\ benefit\ on\ employment|waltz\ voucher\ benefits\ on\ employment|waltz\ voucher\ benefit\ from\ hire|waltz\ voucher\ benefits\ from\ hire|waltz\ voucher\ benefit\ upon\ onboarding|waltz\ voucher\ benefits\ upon\ onboarding|waltz\ voucher\ benefit\ after\ onboarding|waltz\ voucher\ benefits\ after\ onboarding|waltz\ voucher\ benefit\ upon\ acceptance|waltz\ voucher\ benefits\ upon\ acceptance|waltz\ voucher\ benefit\ on\ acceptance|waltz\ voucher\ benefits\ on\ acceptance|a\ waltz\ voucher\ benefit\ upon\ hire|the\ waltz\ voucher\ benefit\ upon\ hire|waltz\-voucher\-benefit\ upon\ hire|waltz\-voucher\-benefits\ upon\ hire)[.!)]?$/.test(x));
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
