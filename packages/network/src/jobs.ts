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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:cosplay\ voucher\ benefit|cosplay\ voucher\ benefit\ program|cosplay\ voucher\ provided\ benefit|cosplay\ voucher\ allowance\ benefit|cosplay\ voucher\ stipend\ benefit|cosplay\ voucher\ coverage\ benefit|cosplay\ voucher\ perk\ benefit\ program|cosplay\ voucher\ access\ benefit\ program|cosplay\ voucher\ benefit\ provided|employee\ cosplay\ voucher\ benefit|cosplay\ voucher\ benefit\ program\ provided|cosplay\ voucher\ benefits|cosplay\ voucher\ benefit\ included|cosplay\ voucher\ benefit\ package|includes\ cosplay\ voucher\ benefit|free\ cosplay\ voucher\ benefit|cosplay\ voucher\ benefit\-program|cosplay\-voucher\ benefit\-program|cosplay\ voucher\ benefit\ plan|cosplay\ voucher\ benefit\ offered|cosplay\ voucher\ benefits\ program|cosplay\ voucher\-benefit|cosplay\-voucher\ benefit|cosplay\-voucher\-benefit|cosplay\ voucher\-benefit\ program|cosplay\ voucher\ benefits\ package|employee\ cosplay\ voucher\ benefits|cosplay\ voucher\ benefits\ included|cosplay\-voucher\ benefits|cosplay\ voucher\ benefits\ plan|cosplay\ voucher\ benefits\ offered|includes\ cosplay\ voucher\ benefits|free\ cosplay\ voucher\ benefits|a\ cosplay\ voucher\ benefit|the\ cosplay\ voucher\ benefit|\(cosplay\ voucher\ benefit\)|cosplay\ voucher\ benefit\?|cosplay\ voucher\ benefit:|cosplay–voucher\ benefit|a\ cosplay\ voucher\ benefits|the\ cosplay\ voucher\ benefits|free\ cosplay\ voucher\ benefits\ program|includes\ cosplay\ voucher\ benefit\ program|free\ cosplay\ voucher\ benefit\ program|cosplay\ voucher\ benefit\ available|cosplay\ voucher\ benefits\ available|our\ cosplay\ voucher\ benefit|with\ cosplay\ voucher\ benefit|cosplay\ voucher–benefit|cosplay\ voucher\ benefit\ for\ employees|cosplay\ voucher\ benefits\ for\ employees|cosplay\ voucher\ benefit\ for\ staff|cosplay\ voucher\ benefits\ for\ staff|cosplay\ voucher\ benefit\ for\ all\ staff|cosplay\ voucher\ benefits\ for\ all\ staff|cosplay—voucher\ benefit|cosplay\ voucher—benefit|cosplay—voucher\ benefits|cosplay\ voucher—benefits|cosplay–voucher\ benefits|cosplay\ voucher–benefits|cosplay\ voucher\-benefits|cosplay\-voucher\-benefits|cosplay\ voucher\-benefits\ program|cosplay\-voucher\ benefits\ program|cosplay\ voucher\ benefit\ for\ all\ employees|cosplay\ voucher\ benefits\ for\ all\ employees|cosplay\-voucher\ benefit\ program|cosplay\-voucher\ benefit\ plan|cosplay\-voucher\ benefits\ plan|cosplay\ voucher\ benefit\ programs|cosplay\ voucher\ benefits\ programs|cosplay\ voucher\ benefits\-program|cosplay–voucher\ benefit\ program|cosplay—voucher\ benefit\ program|a\ cosplay\ voucher\ benefit\ program|the\ cosplay\ voucher\ benefit\ program|a\ cosplay\ voucher\ benefits\ program|cosplay–voucher–benefit|cosplay–voucher–benefits|cosplay—voucher—benefit|cosplay\ voucher\ benefit\ for\ team|cosplay\ voucher\ benefits\ for\ team|cosplay\ voucher\ benefit\ for\ the\ team|cosplay\ voucher\ benefits\ for\ the\ team|including\ cosplay\ voucher\ benefit|including\ cosplay\ voucher\ benefits|includes\ a\ cosplay\ voucher\ benefit|includes\ the\ cosplay\ voucher\ benefit|including\ a\ cosplay\ voucher\ benefit|including\ the\ cosplay\ voucher\ benefit|your\ cosplay\ voucher\ benefit|cosplay\ voucher\ benefit\ packages|cosplay\ voucher\ benefit\ plans|cosplay\ voucher\ benefits\ packages|cosplay\ voucher\ benefits\ plans|cosplay\ voucher\ benefit\ for\ everyone|cosplay\ voucher\ benefits\ for\ everyone|cosplay\ voucher\ benefit\ for\ members|cosplay\ voucher\ benefit\ for\ workers|cosplay—voucher—benefits|cosplay\ voucher\ benefit\ for\ team\ members|cosplay\ voucher\ benefit\ for\ colleagues|cosplay\ voucher\ benefits\ for\ colleagues|cosplay\ voucher\ benefit\ for\ teammates|cosplay\ voucher\ benefits\ for\ teammates|cosplay\ voucher\ benefits\ for\ workers|cosplay\ voucher\ benefit\ for\ all\ workers|cosplay\ voucher\ benefit\ for\ personnel|cosplay\ voucher\ benefits\ for\ personnel|cosplay\ voucher\ benefits\ for\ all\ workers|cosplay\ voucher\ benefits\ for\ all\ members|cosplay\ voucher\ benefit\ for\ all\ members|cosplay\ voucher\ benefit\ program\ for\ employees|cosplay\ voucher\ benefits\ program\ for\ employees|cosplay\ voucher\ benefit\ plan\ for\ staff|cosplay\ voucher\ benefits\ plan\ for\ staff|cosplay\ voucher\ benefit\ program\ for\ staff|cosplay\ voucher\ benefit\ plan\ for\ employees|cosplay\ voucher\ benefits\ program\ for\ staff|cosplay\ voucher\ benefits\ plan\ for\ employees|cosplay\ voucher\ benefit\ for\ our\ staff|cosplay\ voucher\ benefits\ for\ our\ staff|cosplay\ voucher\ benefit\ for\ our\ team|cosplay\ voucher\ benefits\ for\ our\ team|cosplay\ voucher\ benefit\ for\ our\ employees|employee\ cosplay\ voucher\ benefit\ program|employee\ cosplay\ voucher\ benefits\ program|employee\ cosplay\ voucher\ benefit\ plan|employees\ cosplay\ voucher\ benefit\ program|staff\ cosplay\ voucher\ benefit\ program|monthly\ cosplay\ voucher\ benefit|monthly\ cosplay\ voucher\ benefits|monthly\ cosplay\ voucher\ benefit\ program|monthly\ cosplay\ voucher\ benefits\ program|monthly\ cosplay\ voucher\ benefit\ plan|monthly\ cosplay\ voucher\ benefits\ plan|free\ cosplay\ voucher\ benefit\ plan|free\ cosplay\ voucher\ benefits\ plan|cosplay\ voucher\ benefit\ plan\ provided|cosplay\ voucher\ benefits\ plan\ provided|cosplay\ voucher\ benefit\ package\ provided|our\ cosplay\ voucher\ benefits|cosplay\-voucher\ benefit\ for\ staff|cosplay\-voucher\ benefits\ for\ staff|cosplay\-voucher\ benefit\ for\ employees|cosplay\-voucher\ benefit\ for\ team|cosplay\-voucher\ benefit\ for\ all\ employees|cosplay\-voucher\ benefit\ for\ all\ staff|cosplay\ voucher\ benefit\ for\ contractors|cosplay\ voucher\ benefits\ for\ contractors|cosplay\ voucher\ benefit\ scheme|cosplay\ voucher\ benefits\ scheme|a\ cosplay\-voucher\-benefit|a\ cosplay\-voucher\ benefit|a\ cosplay\ voucher\-benefit|the\ cosplay\-voucher\-benefit|the\ cosplay\-voucher\ benefits|the\ cosplay\ voucher\-benefits|the\ cosplay\-voucher\-benefits|cosplay\-voucher\ benefits\ programs|cosplay\-voucher\-benefits\ programs|cosplay\ voucher\-benefits\ programs|annual\ cosplay\ voucher\ benefit|annual\ cosplay\ voucher\ benefits|annual\ cosplay\ voucher\ benefit\ program|annual\ cosplay\ voucher\ benefit\ plan|cosplay\ voucher\ benefit\ for\ interns|cosplay\ voucher\ benefits\ for\ interns|cosplay\ voucher\ benefit\ program\ for\ interns|generous\ cosplay\ voucher\ benefit|generous\ cosplay\ voucher\ benefits|cosplay\ voucher\ benefit\ for\ you|cosplay\ voucher\ benefits\ for\ you|with\ a\ cosplay\ voucher\ benefit|with\ a\ cosplay\ voucher\ benefits|cosplay\ voucher\ benefit\ program\ for\ team|cosplay\ voucher\ benefits\ program\ for\ team|cosplay\ voucher\ benefit\ plan\ for\ team|cosplay\ voucher\ benefits\ plan\ for\ team|cosplay\ voucher\ benefit\ program\ for\ the\ team|cosplay\ voucher\ benefit\ plan\ for\ the\ team|cosplay\ voucher\ benefit\ program\ for\ our\ team|cosplay\ voucher\ benefit\ plan\ for\ our\ team|cosplay\ voucher\ benefit\ package\ for\ team|cosplay\ voucher\ benefits\ package\ for\ team|cosplay\ voucher\ benefit\ programs\ for\ team|cosplay\ voucher\ benefit\ plans\ for\ team|cosplay\ voucher\ benefit\ for\ new\ hires|cosplay\ voucher\ benefits\ for\ new\ hires|cosplay\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ cosplay\ voucher\ benefit|quarterly\ cosplay\ voucher\ benefits|quarterly\ cosplay\ voucher\ benefit\ program|quarterly\ cosplay\ voucher\ benefit\ plan|cosplay\ vouchers\ benefit|cosplay\ vouchers\ benefits|cosplay\ voucher\ benefit\ monthly|cosplay\ voucher\ benefits\ monthly|wellness\ cosplay\ voucher\ benefit|cosplay\ voucher\ benefit\.\.\.|cosplay\ voucher\ benefit\ program\ for\ all\ employees|cosplay\ voucher\ benefit\ plan\ for\ all\ staff|cosplay\ voucher\ benefit\ package\ for\ employees|cosplay\ voucher\ benefit\ program\ for\ contractors|cosplay\ voucher\ benefit\ scheme\ for\ employees|cosplay\ voucher\ benefit\ for\ all\ team\ members|cosplay\ voucher\ benefit\ available\ for\ employees|cosplay\ voucher\ benefit\ included\ for\ staff|cosplay\ voucher\ benefit\ stipend|cosplay\ voucher\ benefit\ of\ \$100|cosplay\ voucher\ benefits\ program\ for\ all\ employees|cosplay\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ cosplay\ voucher\ benefit|free\ monthly\ cosplay\ voucher\ benefits|monthly\ free\ cosplay\ voucher\ benefit|free\ weekly\ cosplay\ voucher\ benefit|free\ annual\ cosplay\ voucher\ benefit|free\ quarterly\ cosplay\ voucher\ benefit|weekly\ cosplay\ voucher\ benefit|weekly\ cosplay\ voucher\ benefits|daily\ cosplay\ voucher\ benefit|daily\ cosplay\ voucher\ benefits|generous\ cosplay\ voucher\ benefit\ program|generous\ cosplay\ voucher\ benefits\ program|generous\ cosplay\ voucher\ benefit\ plan|generous\ cosplay\ voucher\ benefit\ package|monthly\ cosplay\ voucher\ benefit\ package|monthly\ cosplay\ voucher\ benefits\ package|annual\ cosplay\ voucher\ benefit\ package|quarterly\ cosplay\ voucher\ benefit\ package|weekly\ cosplay\ voucher\ benefit\ package|monthly\ cosplay\ voucher\ stipend\ benefit|cosplay\ voucher\ benefit\ entitlement|cosplay\ voucher\ benefits\ entitlement|cosplay\ voucher\ benefit\ offer|cosplay\ voucher\ benefits\ offer|cosplay\ voucher\ benefit\ perk|cosplay\ voucher\ benefits\ perk|cosplay\ voucher\ benefit\ available\ for\ staff|cosplay\ voucher\ benefit\ \(included\)|cosplay\ voucher\ benefits\ \(included\)|free\ cosplay\ voucher\ benefit\ for\ staff|free\ cosplay\ voucher\ benefits\ for\ staff|free\ cosplay\ voucher\ benefit\ for\ employees|free\ cosplay\ voucher\ benefits\ for\ employees|free\ cosplay\ voucher\ benefit\ for\ team|free\ cosplay\ voucher\ benefit\ for\ all\ staff|free\ cosplay\ voucher\ benefit\ for\ our\ staff|free\ cosplay\ voucher\ benefit\ for\ our\ team|our\ cosplay\ voucher\ benefit\ program|our\ cosplay\ voucher\ benefits\ program|our\ cosplay\ voucher\ benefit\ plan|our\ cosplay\ voucher\ benefits\ plan|our\ cosplay\ voucher\ benefit\ package|our\ cosplay\ voucher\ benefits\ package|your\ cosplay\ voucher\ benefit\ program|your\ cosplay\ voucher\ benefit\ plan|cosplay\ voucher\ benefit\ for\ remote\ staff|cosplay\ voucher\ benefits\ for\ remote\ staff|cosplay\ voucher\ benefit\ for\ remote\ employees|cosplay\ voucher\ benefits\ for\ remote\ employees|cosplay\ voucher\ benefit\ for\ remote\ team|cosplay\ voucher\ benefit\ for\ remote\ workers|cosplay\ voucher\ benefit\ for\ remote\ team\ members|remote\ cosplay\ voucher\ benefit|remote\ cosplay\ voucher\ benefits|remote\ cosplay\ voucher\ benefit\ program|cosplay\ voucher\ benefit\ for\ hybrid\ staff|cosplay\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ cosplay\ voucher\ benefit|cosplay\ voucher\ benefit\ for\ on\-site\ staff|staff\ cosplay\ voucher\ benefit|staff\ cosplay\ voucher\ benefits|cosplay\ voucher\ benefit\ schemes|cosplay\ voucher\ benefits\ schemes|cosplay\ voucher\ benefit\ of\ \$50|cosplay\ voucher\ benefits\ of\ \$50|cosplay\ voucher\ benefit\ of\ \$25|cosplay\ voucher\ benefit\ of\ \$200|monthly\ free\ cosplay\ voucher\ benefits|free\ monthly\ cosplay\ voucher\ benefit\ program|with\ cosplay\ voucher\ benefits|with\ the\ cosplay\ voucher\ benefit|with\ the\ cosplay\ voucher\ benefits|our\ cosplay\ voucher\ benefit\ for\ staff|our\ cosplay\ voucher\ benefits\ for\ staff|our\ cosplay\ voucher\ benefit\ for\ employees|our\ cosplay\ voucher\ benefit\ for\ team|your\ cosplay\ voucher\ benefit\ for\ staff|cosplay\ voucher\ benefits\ provided|cosplay\ voucher\ benefit\ provided\ for\ staff|weekly\ cosplay\ voucher\ benefit\ program|weekly\ cosplay\ voucher\ benefits\ program|weekly\ cosplay\ voucher\ benefit\ plan|daily\ cosplay\ voucher\ benefit\ program|cosplay\ voucher\ benefit\ for\ part\-timers|cosplay\ voucher\ benefits\ for\ part\-timers|cosplay\ voucher\ benefit\ for\ part\-time\ staff|cosplay\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ cosplay\ voucher\ benefit|complimentary\ cosplay\ voucher\ benefits|cosplay\ voucher\ benefit\ for\ vendors|cosplay\ voucher\ benefits\ for\ vendors|cosplay\ voucher\ benefit\ onsite|cosplay\ voucher\ benefits\ onsite|cosplay\ voucher\ benefit\ on\-site|cosplay\ voucher\ benefit\ for\ seasonal\ staff|cosplay\ voucher\ benefits\ for\ seasonal\ staff|cosplay\ voucher\ benefit\ for\ temporary\ staff|cosplay\ voucher\ benefits\ for\ temporary\ staff|cosplay\ voucher\ benefit\ for\ contract\ staff|cosplay\ voucher\ benefits\ for\ contract\ staff|cosplay\ voucher\ benefits\ for\ on\-site\ staff|cosplay\ voucher\ benefits\ for\ on\-site\ employees|cosplay\ voucher\ benefits\ for\ hybrid\ staff|cosplay\ voucher\ benefits\ for\ hybrid\ employees|cosplay\ voucher\ benefit\ for\ hybrid\ team|cosplay\ voucher\ benefits\ for\ hybrid\ team|cosplay\ voucher\ benefits\ for\ remote\ workers|cosplay\ voucher\ benefit\ for\ on\-site\ team|cosplay\ voucher\ benefits\ for\ on\-site\ team|cosplay\ voucher\ benefit\ for\ on\-site\ workers|cosplay\ voucher\ benefits\ for\ on\-site\ workers|cosplay\ voucher\ benefit\ included\ for\ everyone|cosplay\ voucher\ benefits\ included\ for\ everyone|cosplay\ voucher\ benefit\ \(free\)|cosplay\ voucher\ benefits\ \(free\)|cosplay\ voucher\ benefit\ for\ seasonal\ employees|cosplay\ voucher\ benefit\ for\ temporary\ employees|seasonal\ cosplay\ voucher\ benefit|temporary\ cosplay\ voucher\ benefit|cosplay\ voucher\ benefit\ for\ seasonal\ workers|cosplay\ voucher\ benefits\ for\ seasonal\ workers|cosplay\ voucher\ benefit\ for\ contract\ workers|cosplay\ voucher\ benefits\ for\ contract\ workers|cosplay\ voucher\ benefit\ for\ hybrid\ workers|cosplay\ voucher\ benefits\ for\ hybrid\ workers|cosplay\ voucher\ benefit\ options|cosplay\ voucher\ benefits\ options|cosplay\ voucher\ benefit\ option|cosplay\ voucher\ benefit\ for\ volunteers|cosplay\ voucher\ benefits\ for\ volunteers|cosplay\ voucher\ benefits\?|cosplay\ voucher\ benefits:|cosplay\ voucher\ benefits\.|cosplay\ voucher\ benefits!|cosplay\ voucher\ benefits\)|cosplay\ voucher\ benefit\ included\ for\ all|employees\ cosplay\ voucher\ benefit|employees\ cosplay\ voucher\ benefits|a\ cosplay\ voucher\ benefit\ for\ employees|a\ cosplay\ voucher\ benefit\ for\ staff|the\ cosplay\ voucher\ benefit\ for\ employees|the\ cosplay\ voucher\ benefit\ for\ staff|cosplay\ voucher\ benefit\ for\ the\ whole\ team|cosplay\ voucher\ benefits\ for\ the\ whole\ team|cosplay\ voucher\ benefit\ for\ everybody|cosplay\ voucher\ benefits\ for\ everybody|paid\ cosplay\ voucher\ benefit|paid\ cosplay\ voucher\ benefits|cosplay\ voucher\ benefit\ reimbursement|cosplay\ voucher\ benefits\ reimbursement|cosplay\ voucher\ benefit\ for\ new\ staff|cosplay\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ cosplay\ voucher\ benefit|includes\ generous\ cosplay\ voucher\ benefit|cosplay\ voucher\ benefit\ for\ new\ employees|cosplay\ voucher\ benefits\ for\ new\ employees|cosplay\ voucher\ benefit\ for\ all|cosplay\ voucher\ benefits\ for\ all|cosplay\ voucher\ benefit\ for\ the\ staff|cosplay\ voucher\ benefits\ for\ the\ staff|cosplay\ voucher\ benefit\ for\ the\ employees|cosplay\ voucher\ benefits\ for\ the\ employees|cosplay\ voucher\ benefit\ for\ people|cosplay\ voucher\ benefits\ for\ people|cosplay\ voucher\ benefit\ for\ the\ office|cosplay\ voucher\ benefits\ for\ the\ office|offers\ cosplay\ voucher\ benefit|offers\ cosplay\ voucher\ benefits|cosplay\ voucher\ benefit\ at\ no\ cost|cosplay\ voucher\ benefits\ at\ no\ cost|cosplay\ voucher\ benefit\ annually|cosplay\ voucher\ benefits\ annually|cosplay\ voucher\ benefit\ yearly|cosplay\ voucher\ benefits\ yearly|cosplay\ voucher\ benefit\ for\ staff\ members|cosplay\ voucher\ benefits\ for\ staff\ members|cosplay\ voucher\ benefit\ of\ \$75|cosplay\ voucher\ benefit\ of\ \$150|cosplay\ voucher\ benefit\ of\ \$1000|yearly\ cosplay\ voucher\ benefit|yearly\ cosplay\ voucher\ benefits|we\ offer\ a\ cosplay\ voucher\ benefit|we\ offer\ cosplay\ voucher\ benefit|cosplay\ voucher\ benefit\ applies|cosplay\ voucher\ benefits\ apply|cosplay\ voucher\ benefit\ eligibility|cosplay\ voucher\ benefits\ eligibility|cosplay\ voucher\ benefit\ for\ freelancers|cosplay\ voucher\ benefits\ for\ freelancers|cosplay\ voucher\ benefit\ for\ gig\ workers|cosplay\ voucher\ benefit\ for\ shift\ workers|cosplay\ voucher\ benefit\ for\ night\ staff|cosplay\ voucher\ benefit\ for\ weekend\ staff|cosplay\ voucher\ benefit\ for\ hourly\ staff|cosplay\ voucher\ benefit\ for\ managers|cosplay\ voucher\ benefit\ for\ directors|cosplay\ voucher\ benefit\ for\ drivers|cosplay\ voucher\ benefit\ for\ nurses|cosplay\ voucher\ benefit\ for\ trainees|cosplay\ voucher\ benefit\ for\ part\-time\ workers|cosplay\ voucher\ benefits\ for\ part\-time\ workers|cosplay\ voucher\ benefit\ for\ full\-time\ workers|cosplay\ voucher\ benefits\ for\ full\-time\ workers|cosplay\ voucher\ benefit\ for\ our\ contractors|cosplay\ voucher\ benefits\ for\ our\ contractors|cosplay\ voucher\ benefit\ of\ \$250|cosplay\ voucher\ benefit\ of\ \$300|cosplay\ voucher\ benefit\ worth\ \$100|cosplay\ voucher\ benefit\ worth\ \$500|cosplay\ voucher\ benefit\ up\ to\ \$100|cosplay\ voucher\ benefits\ up\ to\ \$100|cosplay\ voucher\ benefit\ \(monthly\)|cosplay\ voucher\ benefits\ \(monthly\)|cosplay\ voucher\ benefit\ \(remote\)|cosplay\ voucher\ benefit\ \(for\ employees\)|cosplay\ voucher\ benefit\ subsidy|cosplay\ voucher\ benefit\ discount|cosplay\ voucher\ benefit\ voucher|subsidized\ cosplay\ voucher\ benefit|subsidized\ cosplay\ voucher\ benefits|company\ cosplay\ voucher\ benefit|company\ cosplay\ voucher\ benefits|cosplay\ voucher\ benefit\ –\ program|cosplay\ voucher\ benefit\ –\ included|cosplay\ voucher\ benefit!!|cosplay\ voucher\ benefits!!|cosplay\ voucher\ benefit!\?|cosplay\ voucher\ benefit\ for\ students|cosplay\ voucher\ benefits\ for\ students|cosplay\ voucher\ benefit\ for\ learners|cosplay\ voucher\ benefits\ for\ learners|cosplay\ voucher\ benefit\ for\ pupils|cosplay\ voucher\ benefit\ for\ teachers|cosplay\ voucher\ benefit\ for\ parents|cosplay\ voucher\ benefit\ for\ graduates|cosplay\ voucher\ benefit\ for\ alumni|cosplay\ voucher\ benefit\ for\ a\ student|student\ cosplay\ voucher\ benefit|student\ cosplay\ voucher\ benefits|cosplay\ voucher\ benefit\ credit|cosplay\ voucher\ benefits\ credit|cosplay\ voucher\ benefit\ credits|cosplay\ voucher\ benefit\ worth\ \$250|cosplay\ voucher\ benefits\ worth\ \$250|cosplay\ voucher\ benefit\ worth\ \$50|cosplay\ voucher\ benefit\ worth\ \$200|cosplay\ voucher\ benefit\ worth\ \$75|cosplay\ voucher\ benefit\ worth\ \$150|cosplay\ voucher\ benefit\ of\ \$500|cosplay\ voucher\ benefits\ of\ \$500|cosplay\ voucher\ benefit\ up\ to\ \$250|cosplay\ voucher\ benefits\ up\ to\ \$250|cosplay\ voucher\ benefit\ allowance|cosplay\ voucher\ benefits\ allowance|cosplay\ voucher\ benefit\ cashback|cosplay\ voucher\ benefit\ rebate|cosplay\ voucher\ benefit\ refund|cosplay\ voucher\ benefit\-programs|cosplay\ voucher\ benefits\-programs|cosplay\ voucher\ benefit\-plans|cosplay\ voucher\ benefit\-packages|cosplay\ voucher\ benefit–program|cosplay\ voucher\ benefit–programs|cosplay\ voucher\ benefit–plan|cosplay\ voucher\ benefit–plans|cosplay\ voucher\ benefit–package|cosplay\ voucher\ benefit–packages|cosplay\ voucher\ benefits–program|cosplay\ voucher\ benefits–programs|cosplay\ voucher\ benefit—program|cosplay\ voucher\ benefit—programs|cosplay\ voucher\ benefit—plan|cosplay\ voucher\ benefit—package|cosplay\ voucher\ benefit\ \(staff\)|cosplay\ voucher\ benefits\ \(staff\)|cosplay\ voucher\ benefit\ \(employees\)|cosplay\ voucher\ benefit\ \(team\)|cosplay\ voucher\ benefit\ \(all\ staff\)|cosplay\ voucher\ benefit\ \(everyone\)|cosplay\ voucher\ benefit\ \(for\ staff\)|no\ cosplay\ voucher\ benefit|no\ cosplay\ voucher\ benefits|cosplay\ voucher\ benefit\ policy|cosplay\ voucher\ benefits\ policy|cosplay\ voucher\ benefit\ policies|cosplay\ voucher\ benefits–plan|cosplay\ voucher\ benefits–plans|cosplay\ voucher\ benefits–package|cosplay\ voucher\ benefits–packages|cosplay\ voucher\ benefits—program|cosplay\ voucher\ benefits—programs|cosplay\ voucher\ benefits—plan|cosplay\ voucher\ benefits—plans|cosplay\ voucher\ benefits—package|cosplay\ voucher\ benefits—packages|cosplay\ voucher\ benefit—plans|cosplay\ voucher\ benefit—packages|cosplay\ voucher\ benefit\-perk|cosplay\ voucher\ benefit\-perks|cosplay\ voucher\ benefits\-perk|cosplay\ voucher\ benefit\-scheme|cosplay\ voucher\ benefit\-schemes|cosplay\ voucher\ benefit\-option|cosplay\ voucher\ benefit\-options|cosplay\ voucher\ benefit\-policy|cosplay\ voucher\ benefit\-policies|cosplay\ voucher\ benefit\-entitlement|cosplay\ voucher\ benefit\-reimbursement|cosplay\ voucher\ benefit\-stipend|cosplay\ voucher\ benefit\-allowance|a\ cosplay\ voucher\ benefit\ plan|a\ cosplay\ voucher\ benefit\ plans|a\ cosplay\ voucher\ benefit\ package|a\ cosplay\ voucher\ benefit\ packages|a\ cosplay\ voucher\ benefits\ plan|a\ cosplay\ voucher\ benefits\ package|a\ cosplay\ voucher\ benefit\ perk|a\ cosplay\ voucher\ benefit\ scheme|a\ cosplay\ voucher\ benefit\ policy|the\ cosplay\ voucher\ benefit\ plan|the\ cosplay\ voucher\ benefit\ package|the\ cosplay\ voucher\ benefits\ plan|the\ cosplay\ voucher\ benefits\ package|the\ cosplay\ voucher\ benefit\ perk|the\ cosplay\ voucher\ benefit\ scheme|cosplay\ voucher\ benefit\ today|cosplay\ voucher\ benefits\ today|cosplay\ voucher\ benefit\ now|cosplay\ voucher\ benefits\ now|cosplay\ voucher\ benefit\ plan\ today|cosplay\ voucher\ benefit\ program\ today|cosplay\ voucher\ benefit\ of\ \$400|cosplay\ voucher\ benefits\ of\ \$400|cosplay\ voucher\ benefit\ worth\ \$400|cosplay\ voucher\ benefits\ worth\ \$400|cosplay\ voucher\ benefit\ up\ to\ \$400|cosplay\ voucher\ benefits\ up\ to\ \$400|cosplay\ voucher\ benefit\ of\ \$600|cosplay\ voucher\ benefits\ of\ \$600|cosplay\ voucher\ benefit\ worth\ \$600|cosplay\ voucher\ benefits\ worth\ \$600|cosplay\ voucher\ benefit\ up\ to\ \$600|cosplay\ voucher\ benefits\ up\ to\ \$600|cosplay\ voucher\ benefit\ of\ \$800|cosplay\ voucher\ benefits\ of\ \$800|cosplay\ voucher\ benefit\ worth\ \$800|cosplay\ voucher\ benefits\ worth\ \$800|cosplay\ voucher\ benefit\ up\ to\ \$800|cosplay\ voucher\ benefits\ up\ to\ \$800|cosplay\ voucher\ benefit\ for\ dads|cosplay\ voucher\ benefits\ for\ dads|cosplay\ voucher\ benefit\ for\ fathers|cosplay\ voucher\ benefits\ for\ fathers|cosplay\ voucher\ benefits\ for\ parents|cosplay\ voucher\ benefit\ for\ crew|cosplay\ voucher\ benefits\ for\ crew|cosplay\ voucher\ benefit\ for\ aides|cosplay\ voucher\ benefits\ for\ aides|cosplay\ voucher\ benefit\ for\ temps|cosplay\ voucher\ benefits\ for\ temps|cosplay\ voucher\ benefit\ for\ helpers|cosplay\ voucher\ benefits\ for\ helpers|cosplay\ voucher\ benefit\ for\ apprentices|cosplay\ voucher\ benefits\ for\ apprentices|cosplay\ voucher\ benefit\ for\ applicants|cosplay\ voucher\ benefits\ for\ applicants|cosplay\ voucher\ benefit\ for\ candidates|cosplay\ voucher\ benefits\ for\ candidates|cosplay\ voucher\ benefit\ for\ executives|cosplay\ voucher\ benefits\ for\ executives|cosplay\ voucher\ benefit\ bonus|cosplay\ voucher\ benefits\ bonus|cosplay\ voucher\ benefit\ grant|cosplay\ voucher\ benefits\ grant|cosplay\ voucher\ benefit\ points|cosplay\ voucher\ benefits\ points|cosplay\ voucher\ benefit\ reward|cosplay\ voucher\ benefits\ reward|cosplay\ voucher\ benefit\ coverage|cosplay\ voucher\ benefits\ coverage|cosplay\ voucher\ benefit\ fund|cosplay\ voucher\ benefits\ fund|cosplay\ voucher\ benefit\ support|cosplay\ voucher\ benefits\ support|additional\ cosplay\ voucher\ benefit|additional\ cosplay\ voucher\ benefits|extra\ cosplay\ voucher\ benefit|extra\ cosplay\ voucher\ benefits|cosplay\ voucher\ benefit\ \$400|cosplay\ voucher\ benefits\ \$400|cosplay\ voucher\ benefit\ \$600|cosplay\ voucher\ benefits\ \$600|cosplay\ voucher\ benefit\ \$800|cosplay\ voucher\ benefits\ \$800|cosplay\ voucher\ benefit\ \$900|cosplay\ voucher\ benefits\ \$900|cosplay\ voucher\ benefit\ of\ \$900|cosplay\ voucher\ benefits\ of\ \$900|cosplay\ voucher\ benefit\ worth\ \$900|cosplay\ voucher\ benefits\ worth\ \$900|cosplay\ voucher\ benefit\ up\ to\ \$900|cosplay\ voucher\ benefits\ up\ to\ \$900|cosplay\ voucher\ benefit\ for\ moms|cosplay\ voucher\ benefits\ for\ moms|cosplay\ voucher\ benefit\ for\ mothers|cosplay\ voucher\ benefits\ for\ mothers|cosplay\ voucher\ benefit\ for\ kids|cosplay\ voucher\ benefits\ for\ kids|cosplay\ voucher\ benefit\ for\ children|cosplay\ voucher\ benefits\ for\ children|cosplay\ voucher\ benefit\ for\ seniors|cosplay\ voucher\ benefits\ for\ seniors|cosplay\ voucher\ benefit\ for\ retirees|cosplay\ voucher\ benefits\ for\ retirees|cosplay\ voucher\ benefit\ for\ veterans|cosplay\ voucher\ benefits\ for\ veterans|cosplay\ voucher\ benefit\ for\ spouses|cosplay\ voucher\ benefits\ for\ spouses|cosplay\ voucher\ benefit\ for\ partners|cosplay\ voucher\ benefits\ for\ partners|cosplay\ voucher\ benefit\ for\ families|cosplay\ voucher\ benefits\ for\ families|cosplay\ voucher\ benefit\ for\ dependents|cosplay\ voucher\ benefits\ for\ dependents|cosplay\ voucher\ benefit\ card|cosplay\ voucher\ benefits\ card|cosplay\ voucher\ benefit\ pass|cosplay\ voucher\ benefits\ pass|cosplay\ voucher\ benefit\ access|cosplay\ voucher\ benefits\ access|cosplay\ voucher\ benefit\ entry|cosplay\ voucher\ benefits\ entry|cosplay\ voucher\ benefit\ \$1000|cosplay\ voucher\ benefits\ \$1000|cosplay\ voucher\ benefit\ worth\ \$1000|cosplay\ voucher\ benefits\ worth\ \$1000|cosplay\ voucher\ benefit\ up\ to\ \$1000|cosplay\ voucher\ benefits\ up\ to\ \$1000|cosplay\ voucher\ benefit\ \$125|cosplay\ voucher\ benefits\ \$125|cosplay\ voucher\ benefit\ \$175|cosplay\ voucher\ benefits\ \$175|cosplay\ voucher\ benefit\ for\ grandparents|cosplay\ voucher\ benefits\ for\ grandparents|cosplay\ voucher\ benefit\ for\ toddlers|cosplay\ voucher\ benefits\ for\ toddlers|cosplay\ voucher\ benefit\ for\ infants|cosplay\ voucher\ benefits\ for\ infants|cosplay\ voucher\ benefit\ for\ babies|cosplay\ voucher\ benefits\ for\ babies|cosplay\ voucher\ benefit\ for\ teens|cosplay\ voucher\ benefits\ for\ teens|cosplay\ voucher\ benefit\ for\ teenagers|cosplay\ voucher\ benefits\ for\ teenagers|cosplay\ voucher\ benefit\ for\ adults|cosplay\ voucher\ benefits\ for\ adults|cosplay\ voucher\ benefit\ for\ women|cosplay\ voucher\ benefits\ for\ women|cosplay\ voucher\ benefit\ for\ men|cosplay\ voucher\ benefits\ for\ men|cosplay\ voucher\ benefit\ for\ girls|cosplay\ voucher\ benefits\ for\ girls|cosplay\ voucher\ benefit\ for\ boys|cosplay\ voucher\ benefits\ for\ boys|cosplay\ voucher\ benefit\ ticket|cosplay\ voucher\ benefits\ ticket|cosplay\ voucher\ benefits\ voucher|cosplay\ voucher\ benefit\ membership|cosplay\ voucher\ benefits\ membership|cosplay\ voucher\ benefit\ subscription|cosplay\ voucher\ benefits\ subscription|cosplay\ voucher\ benefit\ \$1500|cosplay\ voucher\ benefits\ \$1500|cosplay\ voucher\ benefit\ worth\ \$1500|cosplay\ voucher\ benefits\ worth\ \$1500|cosplay\ voucher\ benefit\ up\ to\ \$1500|cosplay\ voucher\ benefits\ up\ to\ \$1500|cosplay\ voucher\ benefit\ \$225|cosplay\ voucher\ benefits\ \$225|cosplay\ voucher\ benefit\ \$275|cosplay\ voucher\ benefits\ \$275|cosplay\ voucher\ benefit\ is\ included|cosplay\ voucher\ benefits\ are\ included|cosplay\ voucher\ benefit\ is\ provided|cosplay\ voucher\ benefits\ are\ provided|cosplay\ voucher\ benefit\ \-\ included|cosplay\ voucher\ benefits\ \-\ included|cosplay\ voucher\ benefit\ \-\ provided|cosplay\ voucher\ benefits\ \-\ provided|a\ monthly\ cosplay\ voucher\ benefit|a\ monthly\ cosplay\ voucher\ benefits|the\ monthly\ cosplay\ voucher\ benefit|cosplay\ voucher\ benefit\ per\ month|cosplay\ voucher\ benefits\ per\ month|cosplay\ voucher\ benefit\ per\ year|cosplay\ voucher\ benefits\ per\ year|cosplay\ voucher\ benefit\ \(worth\ \$100\)|cosplay\ voucher\ benefits\ \(worth\ \$100\)|cosplay\ voucher\ benefit\ \&\ more|cosplay\ voucher\ benefits\ \&\ more|cosplay\ voucher\ benefit\ from\ day\ one|cosplay\ voucher\ benefits\ from\ day\ one|cosplay\ voucher\ benefit\ for\ every\ employee|cosplay\ voucher\ benefits\ for\ every\ employee|cosplay\ voucher\ benefit\ for\ each\ employee|cosplay\ voucher\ benefits\ for\ each\ employee|cosplay\ voucher\ benefit\ for\ every\ worker|cosplay\ voucher\ benefits\ for\ every\ worker|cosplay\ voucher\ benefit\ for\ each\ worker|cosplay\ voucher\ benefits\ for\ each\ worker|cosplay\ voucher\ benefit\ for\ employee|cosplay\ voucher\ benefits\ for\ employee|cosplay\ voucher\ benefit\ for\ worker|cosplay\ voucher\ benefits\ for\ worker|cosplay\ voucher\ benefit\ for\ all\ the\ staff|cosplay\ voucher\ benefits\ for\ all\ the\ staff|cosplay\ voucher\ benefit\ for\ all\ the\ employees|cosplay\ voucher\ benefits\ for\ all\ the\ employees|cosplay\ voucher\ benefit\ perks|cosplay\ voucher\ benefits\ perks|cosplay\ voucher\ benefit\ weekly|cosplay\ voucher\ benefits\ weekly|cosplay\ voucher\ benefit\ \$700|cosplay\ voucher\ benefits\ \$700|cosplay\ voucher\ benefit\ \$500|cosplay\ voucher\ benefits\ \$500|cosplay\ voucher\ benefit\ worth\ \$950|cosplay\ voucher\ benefits\ worth\ \$950|cosplay\ voucher\ benefit\ worth\ \$700|cosplay\ voucher\ benefits\ worth\ \$700|cosplay\ voucher\ benefit\ up\ to\ \$700|cosplay\ voucher\ benefits\ up\ to\ \$700|cosplay\ voucher\ benefit\ for\ sons|cosplay\ voucher\ benefits\ for\ sons|cosplay\ voucher\ benefit\ for\ daughters|cosplay\ voucher\ benefits\ for\ daughters|cosplay\ voucher\ benefit\ for\ siblings|cosplay\ voucher\ benefits\ for\ siblings|cosplay\ voucher\ benefit\ for\ brothers|cosplay\ voucher\ benefits\ for\ brothers|cosplay\ voucher\ benefit\ for\ sisters|cosplay\ voucher\ benefits\ for\ sisters|cosplay\ voucher\ benefit\ for\ husbands|cosplay\ voucher\ benefits\ for\ husbands|cosplay\ voucher\ benefit\ for\ wives|cosplay\ voucher\ benefits\ for\ wives|cosplay\ voucher\ benefit\ for\ grandchildren|cosplay\ voucher\ benefits\ for\ grandchildren|cosplay\ voucher\ benefit\ for\ nieces|cosplay\ voucher\ benefits\ for\ nieces|cosplay\ voucher\ benefit\ for\ nephews|cosplay\ voucher\ benefits\ for\ nephews|cosplay\ voucher\ benefit\ for\ uncles|cosplay\ voucher\ benefits\ for\ uncles|cosplay\ voucher\ benefit\ for\ aunts|cosplay\ voucher\ benefits\ for\ aunts|cosplay\ voucher\ benefit\ for\ cousins|cosplay\ voucher\ benefits\ for\ cousins|cosplay\ voucher\ benefit\ wallet|cosplay\ voucher\ benefits\ wallet|cosplay\ voucher\ benefit\ gift|cosplay\ voucher\ benefits\ gift|cosplay\ voucher\ benefit\ coupon|cosplay\ voucher\ benefits\ coupon|cosplay\ voucher\ benefit\ deal|cosplay\ voucher\ benefits\ deal|cosplay\ voucher\ benefit\ credit\ card|cosplay\ voucher\ benefits\ credit\ card|cosplay\ voucher\ benefit\ gift\ card|cosplay\ voucher\ benefits\ gift\ card|cosplay\ voucher\ benefit\ \$2000|cosplay\ voucher\ benefits\ \$2000|cosplay\ voucher\ benefit\ worth\ \$2000|cosplay\ voucher\ benefits\ worth\ \$2000|cosplay\ voucher\ benefit\ up\ to\ \$2000|cosplay\ voucher\ benefits\ up\ to\ \$2000|cosplay\ voucher\ benefit\ \$325|cosplay\ voucher\ benefits\ \$325|cosplay\ voucher\ benefit\ \$375|cosplay\ voucher\ benefits\ \$375|cosplay\ voucher\ benefit…|cosplay\ voucher\ benefits…|cosplay\ voucher\ benefit\ …|cosplay\ voucher\ benefits\ …|cosplay\ voucher\ benefit\-|cosplay\ voucher\ benefits\-|cosplay\ voucher\ benefit\ \-|cosplay\ voucher\ benefits\ \-|cosplay\ voucher\ benefit–|cosplay\ voucher\ benefits–|cosplay\ voucher\ benefit—|cosplay\ voucher\ benefits—|cosplay\ voucher\ benefit\ wallet\ for\ employees|cosplay\ voucher\ benefits\ wallet\ for\ employees|cosplay\ voucher\ benefit\ wallet\ for\ staff|cosplay\ voucher\ benefits\ wallet\ for\ staff|cosplay\ voucher\ benefit\ for\ in\-laws|cosplay\ voucher\ benefits\ for\ in\-laws|cosplay\ voucher\ benefit\ for\ stepchildren|cosplay\ voucher\ benefits\ for\ stepchildren|cosplay\ voucher\ benefit\ for\ stepkids|cosplay\ voucher\ benefits\ for\ stepkids|cosplay\ voucher\ benefit\ for\ foster\ children|cosplay\ voucher\ benefits\ for\ foster\ children|cosplay\ voucher\ benefit\ for\ adopted\ children|cosplay\ voucher\ benefits\ for\ adopted\ children|cosplay\ voucher\ benefit\ for\ godchildren|cosplay\ voucher\ benefits\ for\ godchildren|cosplay\ voucher\ benefit\ for\ grandsons|cosplay\ voucher\ benefits\ for\ grandsons|cosplay\ voucher\ benefit\ for\ granddaughters|cosplay\ voucher\ benefits\ for\ granddaughters|cosplay\ voucher\ benefit\ for\ great\-grandchildren|cosplay\ voucher\ benefits\ for\ great\-grandchildren|cosplay\ voucher\ benefit\ for\ parents\-in\-law|cosplay\ voucher\ benefits\ for\ parents\-in\-law|cosplay\ voucher\ benefit\ for\ mothers\-in\-law|cosplay\ voucher\ benefits\ for\ mothers\-in\-law|cosplay\ voucher\ benefit\ for\ fathers\-in\-law|cosplay\ voucher\ benefits\ for\ fathers\-in\-law|cosplay\ voucher\ benefit\ for\ sisters\-in\-law|cosplay\ voucher\ benefits\ for\ sisters\-in\-law|cosplay\ voucher\ benefit\ for\ brothers\-in\-law|cosplay\ voucher\ benefits\ for\ brothers\-in\-law|cosplay\ voucher\ benefit\ check|cosplay\ voucher\ benefits\ check|cosplay\ voucher\ benefit\ payout|cosplay\ voucher\ benefits\ payout|cosplay\ voucher\ benefit\ app|cosplay\ voucher\ benefits\ app|cosplay\ voucher\ benefit\ portal|cosplay\ voucher\ benefits\ portal|cosplay\ voucher\ benefit\ account|cosplay\ voucher\ benefits\ account|cosplay\ voucher\ benefit\ balance|cosplay\ voucher\ benefits\ balance|cosplay\ voucher\ benefit\ \$2500|cosplay\ voucher\ benefits\ \$2500|cosplay\ voucher\ benefit\ worth\ \$2500|cosplay\ voucher\ benefits\ worth\ \$2500|cosplay\ voucher\ benefit\ up\ to\ \$2500|cosplay\ voucher\ benefits\ up\ to\ \$2500|cosplay\ voucher\ benefit\ \$100|cosplay\ voucher\ benefits\ \$100|cosplay\ voucher\ benefit\ \$425|cosplay\ voucher\ benefits\ \$425|cosplay\ voucher\ benefit\ \$475|cosplay\ voucher\ benefits\ \$475|cosplay\ voucher\ benefit\ each\ month|cosplay\ voucher\ benefits\ each\ month|cosplay\ voucher\ benefit\ every\ month|cosplay\ voucher\ benefits\ every\ month|cosplay\ voucher\ benefit\ each\ year|cosplay\ voucher\ benefits\ each\ year|cosplay\ voucher\ benefit\ every\ year|cosplay\ voucher\ benefits\ every\ year|cosplay\ voucher\ benefit\ each\ week|cosplay\ voucher\ benefits\ each\ week|cosplay\ voucher\ benefit\ every\ week|cosplay\ voucher\ benefits\ every\ week|cosplay\ voucher\ benefit\ each\ day|cosplay\ voucher\ benefits\ each\ day|cosplay\ voucher\ benefit\ every\ day|cosplay\ voucher\ benefits\ every\ day|cosplay\ voucher\ benefit\ per\ week|cosplay\ voucher\ benefits\ per\ week|cosplay\ voucher\ benefit\ per\ day|cosplay\ voucher\ benefits\ per\ day|cosplay\ voucher\ benefit;|cosplay\ voucher\ benefits;|cosplay\ voucher\ benefit,|cosplay\ voucher\ benefits,|cosplay\ voucher\ benefit\ check\ for\ employees|cosplay\ voucher\ benefits\ check\ for\ employees|cosplay\ voucher\ benefit\ account\ for\ staff|cosplay\ voucher\ benefits\ account\ for\ staff|free\ cosplay\ voucher\ benefits\ for\ all\ staff|free\ cosplay\ voucher\ benefit\ for\ all\ employees|free\ cosplay\ voucher\ benefits\ for\ all\ employees|free\ cosplay\ voucher\ benefits\ for\ team|free\ cosplay\ voucher\ benefit\ for\ volunteers|free\ cosplay\ voucher\ benefits\ for\ volunteers|free\ cosplay\ voucher\ benefit\ for\ workers|free\ cosplay\ voucher\ benefits\ for\ workers|free\ cosplay\ voucher\ benefit\ for\ everyone|free\ cosplay\ voucher\ benefits\ for\ everyone|free\ cosplay\ voucher\ benefit\ for\ team\ members|free\ cosplay\ voucher\ benefits\ for\ team\ members|free\ cosplay\ voucher\ benefit\ for\ colleagues|free\ cosplay\ voucher\ benefits\ for\ colleagues|includes\ cosplay\ voucher\ benefit\ for\ staff|includes\ cosplay\ voucher\ benefits\ for\ staff|includes\ cosplay\ voucher\ benefit\ for\ employees|includes\ cosplay\ voucher\ benefits\ for\ employees|includes\ cosplay\ voucher\ benefit\ for\ all\ staff|includes\ cosplay\ voucher\ benefits\ for\ all\ staff|includes\ cosplay\ voucher\ benefit\ for\ all\ employees|includes\ cosplay\ voucher\ benefits\ for\ all\ employees|includes\ cosplay\ voucher\ benefit\ for\ team|includes\ cosplay\ voucher\ benefits\ for\ team|includes\ cosplay\ voucher\ benefit\ for\ volunteers|includes\ cosplay\ voucher\ benefits\ for\ volunteers|includes\ cosplay\ voucher\ benefit\ for\ workers|includes\ cosplay\ voucher\ benefits\ for\ workers|includes\ cosplay\ voucher\ benefit\ for\ everyone|includes\ cosplay\ voucher\ benefits\ for\ everyone|includes\ cosplay\ voucher\ benefit\ for\ team\ members|includes\ cosplay\ voucher\ benefits\ for\ team\ members|includes\ cosplay\ voucher\ benefit\ for\ colleagues|includes\ cosplay\ voucher\ benefits\ for\ colleagues|with\ cosplay\ voucher\ benefit\ for\ staff|with\ cosplay\ voucher\ benefits\ for\ staff|with\ cosplay\ voucher\ benefit\ for\ employees|with\ cosplay\ voucher\ benefits\ for\ employees|with\ cosplay\ voucher\ benefit\ for\ all\ staff|with\ cosplay\ voucher\ benefits\ for\ all\ staff|with\ cosplay\ voucher\ benefit\ for\ all\ employees|with\ cosplay\ voucher\ benefits\ for\ all\ employees|with\ cosplay\ voucher\ benefit\ for\ team|with\ cosplay\ voucher\ benefits\ for\ team|with\ cosplay\ voucher\ benefit\ for\ volunteers|with\ cosplay\ voucher\ benefits\ for\ volunteers|with\ cosplay\ voucher\ benefit\ for\ workers|with\ cosplay\ voucher\ benefits\ for\ workers|with\ cosplay\ voucher\ benefit\ for\ everyone|with\ cosplay\ voucher\ benefits\ for\ everyone|with\ cosplay\ voucher\ benefit\ for\ team\ members|with\ cosplay\ voucher\ benefits\ for\ team\ members|with\ cosplay\ voucher\ benefit\ for\ colleagues|with\ cosplay\ voucher\ benefits\ for\ colleagues|our\ cosplay\ voucher\ benefits\ for\ employees|our\ cosplay\ voucher\ benefit\ for\ all\ staff|our\ cosplay\ voucher\ benefits\ for\ all\ staff|our\ cosplay\ voucher\ benefit\ for\ all\ employees|our\ cosplay\ voucher\ benefits\ for\ all\ employees|our\ cosplay\ voucher\ benefits\ for\ team|our\ cosplay\ voucher\ benefit\ for\ volunteers|our\ cosplay\ voucher\ benefits\ for\ volunteers|our\ cosplay\ voucher\ benefit\ for\ workers|our\ cosplay\ voucher\ benefits\ for\ workers|our\ cosplay\ voucher\ benefit\ for\ everyone|our\ cosplay\ voucher\ benefits\ for\ everyone|our\ cosplay\ voucher\ benefit\ for\ team\ members|our\ cosplay\ voucher\ benefits\ for\ team\ members|our\ cosplay\ voucher\ benefit\ for\ colleagues|our\ cosplay\ voucher\ benefits\ for\ colleagues|your\ cosplay\ voucher\ benefits\ for\ staff|your\ cosplay\ voucher\ benefit\ for\ employees|your\ cosplay\ voucher\ benefits\ for\ employees|your\ cosplay\ voucher\ benefit\ for\ all\ staff|your\ cosplay\ voucher\ benefits\ for\ all\ staff|your\ cosplay\ voucher\ benefit\ for\ all\ employees|your\ cosplay\ voucher\ benefits\ for\ all\ employees|your\ cosplay\ voucher\ benefit\ for\ team|your\ cosplay\ voucher\ benefits\ for\ team|your\ cosplay\ voucher\ benefit\ for\ volunteers|your\ cosplay\ voucher\ benefits\ for\ volunteers|your\ cosplay\ voucher\ benefit\ for\ workers|your\ cosplay\ voucher\ benefits\ for\ workers|your\ cosplay\ voucher\ benefit\ for\ everyone|your\ cosplay\ voucher\ benefits\ for\ everyone|your\ cosplay\ voucher\ benefit\ for\ team\ members|your\ cosplay\ voucher\ benefits\ for\ team\ members|your\ cosplay\ voucher\ benefit\ for\ colleagues|your\ cosplay\ voucher\ benefits\ for\ colleagues|cosplay\ voucher\ benefit\ for\ widows|cosplay\ voucher\ benefits\ for\ widows|cosplay\ voucher\ benefit\ for\ widowers|cosplay\ voucher\ benefits\ for\ widowers|cosplay\ voucher\ benefit\ for\ orphans|cosplay\ voucher\ benefits\ for\ orphans|cosplay\ voucher\ benefit\ for\ foster\ parents|cosplay\ voucher\ benefits\ for\ foster\ parents|cosplay\ voucher\ benefit\ for\ single\ parents|cosplay\ voucher\ benefits\ for\ single\ parents|cosplay\ voucher\ benefit\ for\ new\ parents|cosplay\ voucher\ benefits\ for\ new\ parents|cosplay\ voucher\ benefit\ for\ expecting\ mothers|cosplay\ voucher\ benefits\ for\ expecting\ mothers|cosplay\ voucher\ benefit\ for\ pregnant\ women|cosplay\ voucher\ benefits\ for\ pregnant\ women|cosplay\ voucher\ benefit\ helpline|cosplay\ voucher\ benefits\ helpline|cosplay\ voucher\ benefit\ hotline|cosplay\ voucher\ benefits\ hotline|cosplay\ voucher\ benefit\ center|cosplay\ voucher\ benefits\ center|cosplay\ voucher\ benefit\ centre|cosplay\ voucher\ benefits\ centre|cosplay\ voucher\ benefit\ office|cosplay\ voucher\ benefits\ office|cosplay\ voucher\ benefit\ desk|cosplay\ voucher\ benefits\ desk|cosplay\ voucher\ benefit\ line|cosplay\ voucher\ benefits\ line|cosplay\ voucher\ benefit\ \$3000|cosplay\ voucher\ benefits\ \$3000|cosplay\ voucher\ benefit\ worth\ \$3000|cosplay\ voucher\ benefits\ worth\ \$3000|cosplay\ voucher\ benefit\ up\ to\ \$3000|cosplay\ voucher\ benefits\ up\ to\ \$3000|cosplay\ voucher\ benefit\ \$525|cosplay\ voucher\ benefits\ \$525|cosplay\ voucher\ benefit\ \$575|cosplay\ voucher\ benefits\ \$575|cosplay\ voucher\ benefit\ twice\ a\ month|cosplay\ voucher\ benefits\ twice\ a\ month|cosplay\ voucher\ benefit\ twice\ a\ year|cosplay\ voucher\ benefits\ twice\ a\ year|cosplay\ voucher\ benefit\ once\ a\ month|cosplay\ voucher\ benefits\ once\ a\ month|cosplay\ voucher\ benefit\ once\ a\ year|cosplay\ voucher\ benefits\ once\ a\ year|cosplay\ voucher\ benefit\.\.|cosplay\ voucher\ benefits\.\.|free\ cosplay\-voucher\ benefit|free\ cosplay\-voucher\ benefits|includes\ cosplay\-voucher\ benefit|includes\ cosplay\-voucher\ benefits|with\ cosplay\-voucher\ benefit|with\ cosplay\-voucher\ benefits|our\ cosplay\-voucher\ benefit|our\ cosplay\-voucher\ benefits|your\ cosplay\-voucher\ benefit|your\ cosplay\-voucher\ benefits|a\ cosplay\-voucher\ benefits|the\ cosplay\-voucher\ benefit|monthly\ cosplay\-voucher\ benefit|monthly\ cosplay\-voucher\ benefits|annual\ cosplay\-voucher\ benefit|annual\ cosplay\-voucher\ benefits|generous\ cosplay\-voucher\ benefit|generous\ cosplay\-voucher\ benefits|paid\ cosplay\-voucher\ benefit|paid\ cosplay\-voucher\ benefits|cosplay\-voucher\ benefits\ for\ employees|cosplay\-voucher\ benefits\ for\ all\ staff|cosplay\-voucher\ benefits\ for\ all\ employees|cosplay\-voucher\ benefits\ for\ team|cosplay\-voucher\ benefit\ for\ volunteers|cosplay\-voucher\ benefits\ for\ volunteers|cosplay\-voucher\ benefit\ for\ workers|cosplay\-voucher\ benefits\ for\ workers|cosplay\-voucher\ benefit\ for\ everyone|cosplay\-voucher\ benefits\ for\ everyone|cosplay\-voucher\ benefit\ for\ team\ members|cosplay\-voucher\ benefits\ for\ team\ members|cosplay\-voucher\ benefit\ for\ colleagues|cosplay\-voucher\ benefits\ for\ colleagues|cosplay\-voucher\ benefit\ for\ contractors|cosplay\-voucher\ benefits\ for\ contractors|cosplay\-voucher\ benefit\ for\ interns|cosplay\-voucher\ benefits\ for\ interns|cosplay\-voucher\ benefit\ package|cosplay\-voucher\ benefits\ package|cosplay\-voucher\ benefit\ scheme|cosplay\-voucher\ benefits\ scheme|cosplay\-voucher\ benefit\ policy|cosplay\-voucher\ benefits\ policy|cosplay\-voucher\ benefit\ perk|cosplay\-voucher\ benefits\ perk|cosplay\-voucher\ benefit\ options|cosplay\-voucher\ benefits\ options|cosplay\ voucher\ benefit\ \$3500|cosplay\ voucher\ benefits\ \$3500|cosplay\ voucher\ benefit\ worth\ \$3500|cosplay\ voucher\ benefits\ worth\ \$3500|cosplay\ voucher\ benefit\ up\ to\ \$3500|cosplay\ voucher\ benefits\ up\ to\ \$3500|cosplay\ voucher\ benefit\ \$625|cosplay\ voucher\ benefits\ \$625|cosplay\ voucher\ benefit\ \$675|cosplay\ voucher\ benefits\ \$675|cosplay\ voucher\ benefit\ for\ stepparents|cosplay\ voucher\ benefits\ for\ stepparents|cosplay\ voucher\ benefit\ for\ stepmothers|cosplay\ voucher\ benefits\ for\ stepmothers|cosplay\ voucher\ benefit\ for\ stepfathers|cosplay\ voucher\ benefits\ for\ stepfathers|cosplay\ voucher\ benefit\ for\ godparents|cosplay\ voucher\ benefits\ for\ godparents|cosplay\ voucher\ benefit\ for\ godmothers|cosplay\ voucher\ benefits\ for\ godmothers|cosplay\ voucher\ benefit\ for\ godfathers|cosplay\ voucher\ benefits\ for\ godfathers|cosplay\ voucher\ benefit\ for\ boyfriends|cosplay\ voucher\ benefits\ for\ boyfriends|cosplay\ voucher\ benefit\ for\ girlfriends|cosplay\ voucher\ benefits\ for\ girlfriends|cosplay\ voucher\ benefit\ marketplace|cosplay\ voucher\ benefits\ marketplace|cosplay\ voucher\ benefit\ store|cosplay\ voucher\ benefits\ store|cosplay\ voucher\ benefit\ shop|cosplay\ voucher\ benefits\ shop|cosplay\ voucher\ benefit\ catalog|cosplay\ voucher\ benefits\ catalog|cosplay\ voucher\ benefit\ catalogue|cosplay\ voucher\ benefits\ catalogue|cosplay\ voucher\ benefit\ directory|cosplay\ voucher\ benefits\ directory|cosplay\ voucher\ benefit\ guide|cosplay\ voucher\ benefits\ guide|cosplay\ voucher\ benefit\ handbook|cosplay\ voucher\ benefits\ handbook|cosplay\ voucher\ benefit\ every\ other\ month|cosplay\ voucher\ benefits\ every\ other\ month|cosplay\ voucher\ benefit\ every\ other\ year|cosplay\ voucher\ benefits\ every\ other\ year|cosplay\ voucher\ benefit\ every\ other\ week|cosplay\ voucher\ benefits\ every\ other\ week|cosplay\ voucher\ benefit\ twice\ weekly|cosplay\ voucher\ benefits\ twice\ weekly|cosplay\ voucher\ benefit\ twice\ monthly|cosplay\ voucher\ benefits\ twice\ monthly|cosplay\ voucher\ benefit\ twice\ yearly|cosplay\ voucher\ benefits\ twice\ yearly|cosplay\ voucher\ benefit\ once\ weekly|cosplay\ voucher\ benefits\ once\ weekly|cosplay\ voucher\ benefits\.\.\.|"cosplay\ voucher\ benefit"|"cosplay\ voucher\ benefits"|'cosplay\ voucher\ benefit'|'cosplay\ voucher\ benefits'|“cosplay\ voucher\ benefit”|“cosplay\ voucher\ benefits”|‘cosplay\ voucher\ benefit’|‘cosplay\ voucher\ benefits’|\[cosplay\ voucher\ benefit\]|\[cosplay\ voucher\ benefits\]|\{cosplay\ voucher\ benefit\}|\{cosplay\ voucher\ benefits\}|«cosplay\ voucher\ benefit»|«cosplay\ voucher\ benefits»|\(cosplay\ voucher\ benefit|\(cosplay\ voucher\ benefits|\[cosplay\ voucher\ benefit|\[cosplay\ voucher\ benefits|cosplay​\ voucher\ benefit|cosplay​\ voucher\ benefits|cosplay\ voucher\ bene​fit|cosplay\ voucher\ bene​fits|cosplay‌\ voucher\ benefit|cosplay‌\ voucher\ benefits|cosplay\ voucher\ bene‌fit|cosplay\ voucher\ bene‌fits|cosplay‍\ voucher\ benefit|cosplay‍\ voucher\ benefits|cosplay\ voucher\ bene‍fit|cosplay\ voucher\ bene‍fits|cosplay­\ voucher\ benefit|cosplay­\ voucher\ benefits|cosplay\ voucher\ bene­fit|cosplay\ voucher\ bene­fits|cosplay⁠\ voucher\ benefit|cosplay⁠\ voucher\ benefits|cosplay\ voucher\ bene⁠fit|cosplay\ voucher\ bene⁠fits|cosplay﻿\ voucher\ benefit|cosplay﻿\ voucher\ benefits|cosplay\ voucher\ bene﻿fit|cosplay\ voucher\ bene﻿fits|cosplay\ voucher\ benefit\ \&\ perks|cosplay\ voucher\ benefits\ \&\ perks|cosplay\ voucher\ benefit\ \+\ perks|cosplay\ voucher\ benefits\ \+\ perks|cosplay\ voucher\ benefit\ \&\ benefits|cosplay\ voucher\ benefits\ \&\ benefits|cosplay\ voucher\ benefit\ \+\ benefits|cosplay\ voucher\ benefits\ \+\ benefits|cosplay\ voucher\ benefit\ \&\ extras|cosplay\ voucher\ benefits\ \&\ extras|cosplay\ voucher\ benefit\ \+\ extras|cosplay\ voucher\ benefits\ \+\ extras|plus\ cosplay\ voucher\ benefit|plus\ cosplay\ voucher\ benefits|plus\ cosplay\ voucher\ benefit\ program|plus\ cosplay\ voucher\ benefits\ program|also\ cosplay\ voucher\ benefit|also\ cosplay\ voucher\ benefits|also\ cosplay\ voucher\ benefit\ program|also\ cosplay\ voucher\ benefits\ program|our\ cosplay\ voucher\ benefit\ scheme|our\ cosplay\ voucher\ benefits\ scheme|our\ cosplay\ voucher\ benefit\ perk|our\ cosplay\ voucher\ benefits\ perk|your\ cosplay\ voucher\ benefits\ program|your\ cosplay\ voucher\ benefits\ plan|your\ cosplay\ voucher\ benefit\ package|your\ cosplay\ voucher\ benefits\ package|your\ cosplay\ voucher\ benefit\ scheme|your\ cosplay\ voucher\ benefits\ scheme|your\ cosplay\ voucher\ benefit\ perk|your\ cosplay\ voucher\ benefits\ perk|the\ cosplay\ voucher\ benefits\ program|the\ cosplay\ voucher\ benefits\ scheme|the\ cosplay\ voucher\ benefits\ perk|a\ cosplay\ voucher\ benefits\ scheme|a\ cosplay\ voucher\ benefits\ perk|free\ cosplay\ voucher\ benefit\ package|free\ cosplay\ voucher\ benefits\ package|free\ cosplay\ voucher\ benefit\ scheme|free\ cosplay\ voucher\ benefits\ scheme|free\ cosplay\ voucher\ benefit\ perk|free\ cosplay\ voucher\ benefits\ perk|staff\ cosplay\ voucher\ benefits\ program|staff\ cosplay\ voucher\ benefit\ plan|staff\ cosplay\ voucher\ benefits\ plan|staff\ cosplay\ voucher\ benefit\ package|staff\ cosplay\ voucher\ benefits\ package|staff\ cosplay\ voucher\ benefit\ scheme|staff\ cosplay\ voucher\ benefits\ scheme|staff\ cosplay\ voucher\ benefit\ perk|staff\ cosplay\ voucher\ benefits\ perk|employee\ cosplay\ voucher\ benefits\ plan|employee\ cosplay\ voucher\ benefit\ package|employee\ cosplay\ voucher\ benefits\ package|employee\ cosplay\ voucher\ benefit\ scheme|employee\ cosplay\ voucher\ benefits\ scheme|employee\ cosplay\ voucher\ benefit\ perk|employee\ cosplay\ voucher\ benefits\ perk|monthly\ cosplay\ voucher\ benefit\ scheme|monthly\ cosplay\ voucher\ benefits\ scheme|monthly\ cosplay\ voucher\ benefit\ perk|monthly\ cosplay\ voucher\ benefits\ perk|annual\ cosplay\ voucher\ benefits\ program|annual\ cosplay\ voucher\ benefits\ plan|annual\ cosplay\ voucher\ benefits\ package|annual\ cosplay\ voucher\ benefit\ scheme|annual\ cosplay\ voucher\ benefits\ scheme|annual\ cosplay\ voucher\ benefit\ perk|annual\ cosplay\ voucher\ benefits\ perk|generous\ cosplay\ voucher\ benefits\ plan|generous\ cosplay\ voucher\ benefits\ package|generous\ cosplay\ voucher\ benefit\ scheme|generous\ cosplay\ voucher\ benefits\ scheme|generous\ cosplay\ voucher\ benefit\ perk|generous\ cosplay\ voucher\ benefits\ perk|paid\ cosplay\ voucher\ benefit\ program|paid\ cosplay\ voucher\ benefits\ program|paid\ cosplay\ voucher\ benefit\ plan|paid\ cosplay\ voucher\ benefits\ plan|paid\ cosplay\ voucher\ benefit\ package|paid\ cosplay\ voucher\ benefits\ package|paid\ cosplay\ voucher\ benefit\ scheme|paid\ cosplay\ voucher\ benefits\ scheme|paid\ cosplay\ voucher\ benefit\ perk|paid\ cosplay\ voucher\ benefits\ perk|includes\ cosplay\ voucher\ benefits\ program|includes\ cosplay\ voucher\ benefit\ plan|includes\ cosplay\ voucher\ benefits\ plan|includes\ cosplay\ voucher\ benefit\ package|includes\ cosplay\ voucher\ benefits\ package|includes\ cosplay\ voucher\ benefit\ scheme|includes\ cosplay\ voucher\ benefits\ scheme|includes\ cosplay\ voucher\ benefit\ perk|includes\ cosplay\ voucher\ benefits\ perk|with\ cosplay\ voucher\ benefit\ program|with\ cosplay\ voucher\ benefits\ program|with\ cosplay\ voucher\ benefit\ plan|with\ cosplay\ voucher\ benefits\ plan|with\ cosplay\ voucher\ benefit\ package|with\ cosplay\ voucher\ benefits\ package|with\ cosplay\ voucher\ benefit\ scheme|with\ cosplay\ voucher\ benefits\ scheme|with\ cosplay\ voucher\ benefit\ perk|with\ cosplay\ voucher\ benefits\ perk|cosplay\ voucher\ benefit\ for\ fiances|cosplay\ voucher\ benefits\ for\ fiances|cosplay\ voucher\ benefit\ for\ fiancees|cosplay\ voucher\ benefits\ for\ fiancees|cosplay\ voucher\ benefit\ for\ roommates|cosplay\ voucher\ benefits\ for\ roommates|cosplay\ voucher\ benefit\ for\ housemates|cosplay\ voucher\ benefits\ for\ housemates|cosplay\ voucher\ benefit\ for\ neighbors|cosplay\ voucher\ benefits\ for\ neighbors|cosplay\ voucher\ benefit\ for\ neighbours|cosplay\ voucher\ benefits\ for\ neighbours|cosplay\ voucher\ benefit\ for\ guests|cosplay\ voucher\ benefits\ for\ guests|cosplay\ voucher\ benefit\ for\ visitors|cosplay\ voucher\ benefits\ for\ visitors|cosplay\ voucher\ benefit\ lounge|cosplay\ voucher\ benefits\ lounge|cosplay\ voucher\ benefit\ room|cosplay\ voucher\ benefits\ room|cosplay\ voucher\ benefit\ space|cosplay\ voucher\ benefits\ space|cosplay\ voucher\ benefit\ area|cosplay\ voucher\ benefits\ area|cosplay\ voucher\ benefit\ zone|cosplay\ voucher\ benefits\ zone|cosplay\ voucher\ benefit\ corner|cosplay\ voucher\ benefits\ corner|cosplay\ voucher\ benefit\ hub|cosplay\ voucher\ benefits\ hub|cosplay\ voucher\ benefit\ club|cosplay\ voucher\ benefits\ club|cosplay\ voucher\ benefit\ \$4000|cosplay\ voucher\ benefits\ \$4000|cosplay\ voucher\ benefit\ worth\ \$4000|cosplay\ voucher\ benefits\ worth\ \$4000|cosplay\ voucher\ benefit\ up\ to\ \$4000|cosplay\ voucher\ benefits\ up\ to\ \$4000|cosplay\ voucher\ benefit\ \$725|cosplay\ voucher\ benefits\ \$725|cosplay\ voucher\ benefit\ \$775|cosplay\ voucher\ benefits\ \$775|cosplay\ voucher\ benefit\ every\ fortnight|cosplay\ voucher\ benefits\ every\ fortnight|cosplay\ voucher\ benefit\ fortnightly|cosplay\ voucher\ benefits\ fortnightly|cosplay\ voucher\ benefit\ biweekly|cosplay\ voucher\ benefits\ biweekly|cosplay\ voucher\ benefit\ every\ two\ weeks|cosplay\ voucher\ benefits\ every\ two\ weeks|cosplay\ voucher\ benefit\ every\ two\ months|cosplay\ voucher\ benefits\ every\ two\ months|cosplay\ voucher\ benefit\~|cosplay\ voucher\ benefits\~|cosplay\ voucher\ benefit\*|cosplay\ voucher\ benefits\*|cosplay\ voucher\ benefit\ for\ landlords|cosplay\ voucher\ benefits\ for\ landlords|cosplay\ voucher\ benefit\ for\ landladies|cosplay\ voucher\ benefits\ for\ landladies|cosplay\ voucher\ benefit\ for\ tenants|cosplay\ voucher\ benefits\ for\ tenants|cosplay\ voucher\ benefit\ for\ renters|cosplay\ voucher\ benefits\ for\ renters|cosplay\ voucher\ benefit\ for\ homeowners|cosplay\ voucher\ benefits\ for\ homeowners|cosplay\ voucher\ benefit\ for\ residents|cosplay\ voucher\ benefits\ for\ residents|cosplay\ voucher\ benefit\ for\ occupants|cosplay\ voucher\ benefits\ for\ occupants|cosplay\ voucher\ benefit\ for\ dwellers|cosplay\ voucher\ benefits\ for\ dwellers|cosplay\ voucher\ benefit\ for\ lodgers|cosplay\ voucher\ benefits\ for\ lodgers|cosplay\ voucher\ benefit\ for\ boarders|cosplay\ voucher\ benefits\ for\ boarders|cosplay\ voucher\ benefit\ arena|cosplay\ voucher\ benefits\ arena|cosplay\ voucher\ benefit\ stadium|cosplay\ voucher\ benefits\ stadium|cosplay\ voucher\ benefit\ venue|cosplay\ voucher\ benefits\ venue|cosplay\ voucher\ benefit\ campus|cosplay\ voucher\ benefits\ campus|cosplay\ voucher\ benefit\ facility|cosplay\ voucher\ benefits\ facility|cosplay\ voucher\ benefit\ complex|cosplay\ voucher\ benefits\ complex|cosplay\ voucher\ benefit\ pavilion|cosplay\ voucher\ benefits\ pavilion|cosplay\ voucher\ benefit\ terrace|cosplay\ voucher\ benefits\ terrace|cosplay\ voucher\ benefit\ balcony|cosplay\ voucher\ benefits\ balcony|cosplay\ voucher\ benefit\ deck|cosplay\ voucher\ benefits\ deck|cosplay\ voucher\ benefit\ patio|cosplay\ voucher\ benefits\ patio|cosplay\ voucher\ benefit\ \$4500|cosplay\ voucher\ benefits\ \$4500|cosplay\ voucher\ benefit\ worth\ \$4500|cosplay\ voucher\ benefits\ worth\ \$4500|cosplay\ voucher\ benefit\ up\ to\ \$4500|cosplay\ voucher\ benefits\ up\ to\ \$4500|cosplay\ voucher\ benefit\ \$825|cosplay\ voucher\ benefits\ \$825|cosplay\ voucher\ benefit\ \$875|cosplay\ voucher\ benefits\ \$875|cosplay\ voucher\ benefit\ each\ quarter|cosplay\ voucher\ benefits\ each\ quarter|cosplay\ voucher\ benefit\ per\ quarter|cosplay\ voucher\ benefits\ per\ quarter|cosplay\ voucher\ benefit\ every\ semester|cosplay\ voucher\ benefits\ every\ semester|cosplay\ voucher\ benefit\ each\ semester|cosplay\ voucher\ benefits\ each\ semester|cosplay\ voucher\ benefit\ per\ semester|cosplay\ voucher\ benefits\ per\ semester|cosplay\ voucher\ benefit\ every\ trimester|cosplay\ voucher\ benefits\ every\ trimester|cosplay\ voucher\ benefit\^|cosplay\ voucher\ benefits\^|cosplay\ voucher\ benefit\#|cosplay\ voucher\ benefits\#|cosplay\ voucher\ benefit@|cosplay\ voucher\ benefits@|•cosplay\ voucher\ benefit|•cosplay\ voucher\ benefits|\*\ cosplay\ voucher\ benefit|\*\ cosplay\ voucher\ benefits|>\ cosplay\ voucher\ benefit|>\ cosplay\ voucher\ benefits|—\ cosplay\ voucher\ benefit|—\ cosplay\ voucher\ benefits|–\ cosplay\ voucher\ benefit|–\ cosplay\ voucher\ benefits|enjoy\ cosplay\ voucher\ benefit|enjoy\ cosplay\ voucher\ benefits|enjoy\ cosplay\ voucher\ benefit\ program|enjoy\ cosplay\ voucher\ benefits\ program|get\ cosplay\ voucher\ benefit|get\ cosplay\ voucher\ benefits|get\ cosplay\ voucher\ benefit\ program|get\ cosplay\ voucher\ benefits\ program|receive\ cosplay\ voucher\ benefit|receive\ cosplay\ voucher\ benefits|receive\ cosplay\ voucher\ benefit\ program|receive\ cosplay\ voucher\ benefits\ program|offering\ cosplay\ voucher\ benefit|offering\ cosplay\ voucher\ benefits|offering\ cosplay\ voucher\ benefit\ program|offering\ cosplay\ voucher\ benefits\ program|providing\ cosplay\ voucher\ benefit|providing\ cosplay\ voucher\ benefits|providing\ cosplay\ voucher\ benefit\ program|providing\ cosplay\ voucher\ benefits\ program|featuring\ cosplay\ voucher\ benefit|featuring\ cosplay\ voucher\ benefits|featuring\ cosplay\ voucher\ benefit\ program|featuring\ cosplay\ voucher\ benefits\ program|cosplay\ voucher\ benefit\ \&\ rewards|cosplay\ voucher\ benefits\ \&\ rewards|cosplay\ voucher\ benefit\ \+\ rewards|cosplay\ voucher\ benefits\ \+\ rewards|cosplay\ voucher\ benefit\ \&\ savings|cosplay\ voucher\ benefits\ \&\ savings|cosplay\ voucher\ benefit\ \+\ savings|cosplay\ voucher\ benefits\ \+\ savings|cosplay\ voucher\ benefit\ \&\ discounts|cosplay\ voucher\ benefits\ \&\ discounts|cosplay\ voucher\ benefit\ \+\ discounts|cosplay\ voucher\ benefits\ \+\ discounts|‹cosplay\ voucher\ benefit›|‹cosplay\ voucher\ benefits›|„cosplay\ voucher\ benefit“|„cosplay\ voucher\ benefits“|〈cosplay\ voucher\ benefit〉|〈cosplay\ voucher\ benefits〉|​cosplay\ voucher\ benefit|​cosplay\ voucher\ benefits|cosplay\ voucher\ benefit​|cosplay\ voucher\ benefits​|⁠cosplay\ voucher\ benefit|⁠cosplay\ voucher\ benefits|cosplay\ voucher\ benefit⁠|cosplay\ voucher\ benefits⁠|﻿cosplay\ voucher\ benefit|﻿cosplay\ voucher\ benefits|cosplay\ voucher\ benefit﻿|cosplay\ voucher\ benefits﻿|great\ cosplay\ voucher\ benefit|great\ cosplay\ voucher\ benefits|great\ cosplay\ voucher\ benefit\ program|discounted\ cosplay\ voucher\ benefit|discounted\ cosplay\ voucher\ benefits|discounted\ cosplay\ voucher\ benefit\ program|employer\-paid\ cosplay\ voucher\ benefit|employer\-paid\ cosplay\ voucher\ benefits|employer\-paid\ cosplay\ voucher\ benefit\ program|company\-paid\ cosplay\ voucher\ benefit|company\-paid\ cosplay\ voucher\ benefits|company\-paid\ cosplay\ voucher\ benefit\ program|exclusive\ cosplay\ voucher\ benefit|exclusive\ cosplay\ voucher\ benefits|exclusive\ cosplay\ voucher\ benefit\ program|premium\ cosplay\ voucher\ benefit|premium\ cosplay\ voucher\ benefits|premium\ cosplay\ voucher\ benefit\ program|cosplay\ voucher\ benefit\ after\ probation|cosplay\ voucher\ benefits\ after\ probation|cosplay\ voucher\ benefit\ for\ part\-time\ employees|cosplay\ voucher\ benefits\ for\ part\-time\ employees|cosplay\ voucher\ benefit\ for\ full\-time\ employees|cosplay\ voucher\ benefits\ for\ full\-time\ employees|cosplay\ voucher\ benefit\?\?|cosplay\ voucher\ benefits\?\?|cosplay\ voucher\ benefits!\?|cosplay\ voucher\ benefit\ for\ customers|cosplay\ voucher\ benefits\ for\ customers|cosplay\ voucher\ benefit\ for\ clients|cosplay\ voucher\ benefits\ for\ clients|cosplay\ voucher\ benefits\ for\ members|cosplay\ voucher\ benefit\ for\ subscribers|cosplay\ voucher\ benefits\ for\ subscribers|cosplay\ voucher\ benefit\ for\ patrons|cosplay\ voucher\ benefits\ for\ patrons|cosplay\ voucher\ benefit\ for\ shoppers|cosplay\ voucher\ benefits\ for\ shoppers|cosplay\ voucher\ benefit\ for\ buyers|cosplay\ voucher\ benefits\ for\ buyers|cosplay\ voucher\ benefit\ for\ users|cosplay\ voucher\ benefits\ for\ users|cosplay\ voucher\ benefit\ studio|cosplay\ voucher\ benefits\ studio|cosplay\ voucher\ benefit\ gymnasium|cosplay\ voucher\ benefits\ gymnasium|cosplay\ voucher\ benefit\ courtyard|cosplay\ voucher\ benefits\ courtyard|cosplay\ voucher\ benefit\ garden|cosplay\ voucher\ benefits\ garden|cosplay\ voucher\ benefit\ rooftop|cosplay\ voucher\ benefits\ rooftop|cosplay\ voucher\ benefit\ clubhouse|cosplay\ voucher\ benefits\ clubhouse|cosplay\ voucher\ benefit\ lodge|cosplay\ voucher\ benefits\ lodge|cosplay\ voucher\ benefit\ resort|cosplay\ voucher\ benefits\ resort|cosplay\ voucher\ benefit\ \$5000|cosplay\ voucher\ benefits\ \$5000|cosplay\ voucher\ benefit\ worth\ \$5000|cosplay\ voucher\ benefits\ worth\ \$5000|cosplay\ voucher\ benefit\ up\ to\ \$5000|cosplay\ voucher\ benefits\ up\ to\ \$5000|cosplay\ voucher\ benefit\ \$925|cosplay\ voucher\ benefits\ \$925|cosplay\ voucher\ benefit\ \$975|cosplay\ voucher\ benefits\ \$975|cosplay\ voucher\ benefit\ per\ annum|cosplay\ voucher\ benefits\ per\ annum|cosplay\ voucher\ benefit\ each\ trimester|cosplay\ voucher\ benefits\ each\ trimester|cosplay\ voucher\ benefit\ per\ trimester|cosplay\ voucher\ benefits\ per\ trimester|cosplay\ voucher\ benefit\ every\ academic\ year|cosplay\ voucher\ benefits\ every\ academic\ year|cosplay\ voucher\ benefit\ each\ academic\ year|cosplay\ voucher\ benefits\ each\ academic\ year|claim\ cosplay\ voucher\ benefit|claim\ cosplay\ voucher\ benefits|redeem\ cosplay\ voucher\ benefit|redeem\ cosplay\ voucher\ benefits|unlock\ cosplay\ voucher\ benefit|unlock\ cosplay\ voucher\ benefits|access\ cosplay\ voucher\ benefit|access\ cosplay\ voucher\ benefits|explore\ cosplay\ voucher\ benefit|explore\ cosplay\ voucher\ benefits|discover\ cosplay\ voucher\ benefit|discover\ cosplay\ voucher\ benefits|cosplay\ voucher\ benefit\ \&\ bonuses|cosplay\ voucher\ benefits\ \&\ bonuses|cosplay\ voucher\ benefit\ \+\ bonuses|cosplay\ voucher\ benefits\ \+\ bonuses|cosplay\ voucher\ benefit\ \&\ offers|cosplay\ voucher\ benefits\ \&\ offers|cosplay\ voucher\ benefit\ \+\ offers|cosplay\ voucher\ benefits\ \+\ offers|cosplay\ voucher\ benefit\ \&\ deals|cosplay\ voucher\ benefits\ \&\ deals|cosplay\ voucher\ benefit\ \+\ deals|cosplay\ voucher\ benefits\ \+\ deals|《cosplay\ voucher\ benefit》|《cosplay\ voucher\ benefits》|「cosplay\ voucher\ benefit」|「cosplay\ voucher\ benefits」|【cosplay\ voucher\ benefit】|【cosplay\ voucher\ benefits】|cosplay\ voucher\ benefit%|cosplay\ voucher\ benefits%|amazing\ cosplay\ voucher\ benefit|amazing\ cosplay\ voucher\ benefits|amazing\ cosplay\ voucher\ benefit\ program|wonderful\ cosplay\ voucher\ benefit|wonderful\ cosplay\ voucher\ benefits|wonderful\ cosplay\ voucher\ benefit\ program|outstanding\ cosplay\ voucher\ benefit|outstanding\ cosplay\ voucher\ benefits|outstanding\ cosplay\ voucher\ benefit\ program|exceptional\ cosplay\ voucher\ benefit|exceptional\ cosplay\ voucher\ benefits|exceptional\ cosplay\ voucher\ benefit\ program|special\ cosplay\ voucher\ benefit|special\ cosplay\ voucher\ benefits|special\ cosplay\ voucher\ benefit\ program|unique\ cosplay\ voucher\ benefit|unique\ cosplay\ voucher\ benefits|unique\ cosplay\ voucher\ benefit\ program|\$200\ cosplay\ voucher\ benefit|\$200\ cosplay\ voucher\ benefits|\$500\ cosplay\ voucher\ benefit|\$500\ cosplay\ voucher\ benefits|cosplay\ voucher\ benefit\ up\ to\ \$500|cosplay\ voucher\ benefits\ up\ to\ \$500|cosplay\ voucher\ benefit\ on\ fridays|cosplay\ voucher\ benefits\ on\ fridays|cosplay\ voucher\ benefit\ on\ weekends|cosplay\ voucher\ benefits\ on\ weekends|cosplay\ voucher\ benefit\ every\ friday|cosplay\ voucher\ benefit\ each\ friday|cosplay\ voucher\ benefit\ for\ athletes|cosplay\ voucher\ benefits\ for\ athletes|cosplay\ voucher\ benefit\ for\ players|cosplay\ voucher\ benefits\ for\ players|cosplay\ voucher\ benefit\ for\ coaches|cosplay\ voucher\ benefits\ for\ coaches|cosplay\ voucher\ benefit\ for\ referees|cosplay\ voucher\ benefits\ for\ referees|cosplay\ voucher\ benefit\ for\ spectators|cosplay\ voucher\ benefits\ for\ spectators|cosplay\ voucher\ benefit\ for\ fans|cosplay\ voucher\ benefits\ for\ fans|cosplay\ voucher\ benefit\ for\ supporters|cosplay\ voucher\ benefits\ for\ supporters|cosplay\ voucher\ benefit\ field|cosplay\ voucher\ benefits\ field|cosplay\ voucher\ benefit\ court|cosplay\ voucher\ benefits\ court|cosplay\ voucher\ benefit\ pitch|cosplay\ voucher\ benefits\ pitch|cosplay\ voucher\ benefit\ rink|cosplay\ voucher\ benefits\ rink|cosplay\ voucher\ benefit\ pool|cosplay\ voucher\ benefits\ pool|cosplay\ voucher\ benefit\ track|cosplay\ voucher\ benefits\ track|cosplay\ voucher\ benefit\ trail|cosplay\ voucher\ benefits\ trail|cosplay\ voucher\ benefit\ beach|cosplay\ voucher\ benefits\ beach|cosplay\ voucher\ benefit\ \$5500|cosplay\ voucher\ benefits\ \$5500|cosplay\ voucher\ benefit\ worth\ \$5500|cosplay\ voucher\ benefits\ worth\ \$5500|cosplay\ voucher\ benefit\ up\ to\ \$5500|cosplay\ voucher\ benefits\ up\ to\ \$5500|cosplay\ voucher\ benefit\ \$1025|cosplay\ voucher\ benefits\ \$1025|cosplay\ voucher\ benefit\ \$1075|cosplay\ voucher\ benefits\ \$1075|cosplay\ voucher\ benefit\ each\ season|cosplay\ voucher\ benefits\ each\ season|cosplay\ voucher\ benefit\ per\ season|cosplay\ voucher\ benefits\ per\ season|cosplay\ voucher\ benefit\ every\ term|cosplay\ voucher\ benefits\ every\ term|cosplay\ voucher\ benefit\ each\ term|cosplay\ voucher\ benefits\ each\ term|cosplay\ voucher\ benefit\ per\ term|cosplay\ voucher\ benefits\ per\ term|join\ cosplay\ voucher\ benefit|join\ cosplay\ voucher\ benefits|try\ cosplay\ voucher\ benefit|try\ cosplay\ voucher\ benefits|book\ cosplay\ voucher\ benefit|book\ cosplay\ voucher\ benefits|reserve\ cosplay\ voucher\ benefit|reserve\ cosplay\ voucher\ benefits|schedule\ cosplay\ voucher\ benefit|schedule\ cosplay\ voucher\ benefits|attend\ cosplay\ voucher\ benefit|attend\ cosplay\ voucher\ benefits|cosplay\ voucher\ benefit\ \&\ prizes|cosplay\ voucher\ benefits\ \&\ prizes|cosplay\ voucher\ benefit\ \+\ prizes|cosplay\ voucher\ benefits\ \+\ prizes|cosplay\ voucher\ benefit\ \&\ gifts|cosplay\ voucher\ benefits\ \&\ gifts|cosplay\ voucher\ benefit\ \+\ gifts|cosplay\ voucher\ benefits\ \+\ gifts|cosplay\ voucher\ benefit\ \&\ treats|cosplay\ voucher\ benefits\ \&\ treats|cosplay\ voucher\ benefit\ \+\ treats|cosplay\ voucher\ benefits\ \+\ treats|〔cosplay\ voucher\ benefit〕|〔cosplay\ voucher\ benefits〕|『cosplay\ voucher\ benefit』|『cosplay\ voucher\ benefits』|cosplay\ voucher\ benefit_|cosplay\ voucher\ benefits_|cosplay\ voucher\ benefit>|cosplay\ voucher\ benefits>|our\ weekly\ cosplay\ voucher\ benefit|our\ weekly\ cosplay\ voucher\ benefits|our\ monthly\ cosplay\ voucher\ benefit|our\ monthly\ cosplay\ voucher\ benefits|cosplay\ voucher\ benefits\ of\ \$75|weekly\ cosplay\ voucher\ benefits\ package|cosplay\ voucher\ benefit\ for\ casual\ staff|cosplay\ voucher\ benefits\ for\ casual\ staff|cosplay\ voucher\ benefit\ for\ agency\ staff|cosplay\ voucher\ benefits\ for\ agency\ staff|cosplay\ voucher\ benefit\ for\ associates|cosplay\ voucher\ benefits\ for\ associates|cosplay\ voucher\ benefit\ for\ consultants|cosplay\ voucher\ benefits\ for\ consultants|cosplay\ voucher\ benefit\ for\ bar\ staff|cosplay\ voucher\ benefits\ for\ bar\ staff|cosplay\ voucher\ benefit\ for\ leadership|cosplay\ voucher\ benefits\ for\ leadership|cosplay\ voucher\ benefit\ for\ supervisors|cosplay\ voucher\ benefits\ for\ supervisors|cosplay\ voucher\ benefit\ of\ 200\ dollars|cosplay\ voucher\ benefits\ of\ 200\ dollars|cosplay\ voucher\ benefit\ for\ employees\ only|cosplay\ voucher\ benefits\ for\ employees\ only|cosplay\ voucher\ benefit\ \-\ free|cosplay\ voucher\ benefits\ \-\ free|cosplay\ voucher\ benefit\ starting\ now|cosplay\ voucher\ benefits\ starting\ now|unlimited\ cosplay\ voucher\ benefit|unlimited\ cosplay\ voucher\ benefits|unlimited\ cosplay\ voucher\ benefit\ program|full\ cosplay\ voucher\ benefit|full\ cosplay\ voucher\ benefits|full\ cosplay\ voucher\ benefit\ program|comprehensive\ cosplay\ voucher\ benefit|comprehensive\ cosplay\ voucher\ benefits|comprehensive\ cosplay\ voucher\ benefit\ program|onsite\ cosplay\ voucher\ benefit|onsite\ cosplay\ voucher\ benefits|onsite\ cosplay\ voucher\ benefit\ program|on\-site\ cosplay\ voucher\ benefit|on\-site\ cosplay\ voucher\ benefits|on\-site\ cosplay\ voucher\ benefit\ program|cosplay\ voucher\ benefit\ programme|cosplay\ voucher\ benefits\ programme|cosplay\ voucher\ benefit\ programmes|cosplay\ voucher\ benefit\ \(annual\)|cosplay\ voucher\ benefits\ \(annual\)|cosplay\ voucher\ benefit\ covered|cosplay\ voucher\ benefits\ covered|cosplay\ voucher\ benefit\ upon\ joining|cosplay\ voucher\ benefits\ upon\ joining|cosplay\ voucher\ benefit\ on\ joining|cosplay\ voucher\ benefit\ when\ you\ join|cosplay\ voucher\ benefit\ program:|cosplay\ voucher\ benefit\ program\?|cosplay\ voucher\ benefits\ program:|\*\*cosplay\ voucher\ benefit\ program\*\*|\*cosplay\ voucher\ benefit\ program\*|cosplay\ voucher\ benefit\ deals|cosplay\ voucher\ benefit\ offers|cosplay\ voucher\ benefits\ deals|cosplay\ voucher\ benefits\ offers|cosplay\ voucher\ benefit\ included\?|cosplay\ voucher\ benefits\ included\?|cosplay\ voucher\ benefit\ guaranteed|cosplay\ voucher\ benefits\ guaranteed|cosplay\ voucher\ benefit\ on\ us|cosplay\ voucher\ benefits\ on\ us|cosplay\ voucher\ benefit\ too|cosplay\ voucher\ benefits\ too|cosplay\ voucher\ benefit\ in\ pay|cosplay\ voucher\ benefits\ in\ pay|cosplay\ voucher\ benefit\ \(level\ 2\)|cosplay\ voucher\ benefits\ \(level\ 2\)|cosplay\ voucher\ benefit\ level\ 2|cosplay\ voucher\ benefits\ level\ 2|cosplay\ voucher\ benefit\ \(level\ 3\)|cosplay\ voucher\ benefit\ level\ 3|cosplay\ voucher\ benefit\ \(optional\)|cosplay\ voucher\ benefits\ \(optional\)|cosplay\ voucher\ benefit\ \(voluntary\)|cosplay\ voucher\ benefits\ \(voluntary\)|cosplay\ voucher\ benefit\ \(elective\)|cosplay\ voucher\ benefits\ \(elective\)|cosplay\ voucher\ benefit\ \(extra\)|cosplay\ voucher\ benefits\ \(extra\)|cosplay\ voucher\ benefit\ \(bonus\)|cosplay\ voucher\ benefits\ \(bonus\)|cosplay\ voucher\ benefit\ \(additional\)|cosplay\ voucher\ benefits\ \(additional\)|cosplay\ voucher\ benefit\ \(available\)|cosplay\ voucher\ benefits\ \(available\)|cosplay\ voucher\ benefit\ \(offered\)|cosplay\ voucher\ benefits\ \(offered\)|cosplay\ voucher\ benefit\ \(provided\)|cosplay\ voucher\ benefits\ \(provided\)|cosplay\ voucher\ benefit\ \(complimentary\)|cosplay\ voucher\ benefits\ \(complimentary\)|cosplay\ voucher\ benefit\ \(free\ of\ charge\)|cosplay\ voucher\ benefits\ \(free\ of\ charge\)|cosplay\ voucher\ benefit\ \(at\ no\ cost\)|cosplay\ voucher\ benefits\ \(at\ no\ cost\)|cosplay\ voucher\ benefit\ \(where\ applicable\)|cosplay\ voucher\ benefits\ \(where\ applicable\)|cosplay\ voucher\ benefit\ \(subject\ to\ availability\)|cosplay\ voucher\ benefits\ \(subject\ to\ availability\)|cosplay\ voucher\ benefit\ \(terms\ apply\)|cosplay\ voucher\ benefits\ \(terms\ apply\)|cosplay\ voucher\ benefit\ optional|cosplay\ voucher\ benefits\ optional|optional\ cosplay\ voucher\ benefit|optional\ cosplay\ voucher\ benefits|cosplay\ voucher\ optional\ benefit|cosplay\ voucher\ optional\ benefits|cosplay\ voucher\ benefit\ as\ an\ extra|cosplay\ voucher\ benefits\ as\ an\ extra|cosplay\ voucher\ benefit\ as\ a\ bonus|cosplay\ voucher\ benefits\ as\ a\ bonus|cosplay\ voucher\ benefit\ where\ applicable|cosplay\ voucher\ benefits\ where\ applicable|cosplay\ voucher\ benefit\ subject\ to\ availability|cosplay\ voucher\ benefits\ subject\ to\ availability|cosplay\ voucher\ benefit\ terms\ apply|cosplay\ voucher\ benefits\ terms\ apply|cosplay\ voucher\ benefit\ at\ no\ extra\ cost|cosplay\ voucher\ benefits\ at\ no\ extra\ cost|cosplay\ voucher\ benefit\ free\ of\ charge|cosplay\ voucher\ benefits\ free\ of\ charge|cosplay\ voucher\ benefit\ at\ no\ charge|cosplay\ voucher\ benefits\ at\ no\ charge|cosplay\ voucher\ benefit\ as\ part\ of\ compensation|cosplay\ voucher\ benefits\ as\ part\ of\ compensation|cosplay\ voucher\ benefit\ available\ now|cosplay\ voucher\ benefits\ available\ now|cosplay\ voucher\ benefit\ to\ employees|cosplay\ voucher\ benefits\ to\ employees|cosplay\ voucher\ benefit\ offering|cosplay\ voucher\ benefits\ offering|cosplay\ voucher\ benefit\ as\ well|cosplay\ voucher\ benefits\ as\ well|cosplay\ voucher\ benefit\ daily|cosplay\ voucher\ benefits\ daily|cosplay\ voucher\ benefit\ at\ work|cosplay\ voucher\ benefits\ at\ work|cosplay\ voucher\ benefit\ on\ site|cosplay\ voucher\ benefits\ on\ site|cosplay\ voucher\ benefit\ program\ at\ work|cosplay\ voucher\ benefit\ program\ on\ site|cosplay\ voucher\ benefit—included|cosplay\ voucher\ benefits—included|cosplay\ voucher\ benefit\ \&\ program|cosplay\ voucher\ benefits\ \&\ program|cosplay\ voucher\ benefit\ \(no\ cost\)|cosplay\ voucher\ benefits\ \(no\ cost\)|cosplay\ voucher\ benefit\ for\ the\ season|cosplay\ voucher\ benefits\ for\ the\ season|eligible\ for\ cosplay\ voucher\ benefit|eligible\ for\ cosplay\ voucher\ benefits|cosplay\ voucher\ benefit\ eligible|cosplay\ voucher\ benefits\ eligible|free\ cosplay\ voucher\ benefit\ \(optional\)|free\ cosplay\ voucher\ benefits\ \(optional\)|cosplay\ voucher\ benefit\ \(perk\)|cosplay\ voucher\ benefits\ \(perk\)|cosplay\ voucher\ benefit\ \(yearly\)|cosplay\ voucher\ benefits\ \(yearly\)|cosplay\ voucher\ benefit\ \(seasonal\)|cosplay\ voucher\ benefits\ \(seasonal\)|cosplay\ voucher\ benefit\ \(unlimited\)|cosplay\ voucher\ benefits\ \(unlimited\)|cosplay\ voucher\ benefit\ \(for\ all\)|cosplay\ voucher\ benefits\ \(for\ all\)|cosplay\ voucher\ benefit\ \(season\)|cosplay\ voucher\ benefits\ \(season\)|cosplay\ voucher\ benefit\ for\ wife|cosplay\ voucher\ benefits\ for\ wife|cosplay\ voucher\ benefit\ for\ baby|cosplay\ voucher\ benefits\ for\ baby|cosplay\ voucher\ benefit\ for\ woman|cosplay\ voucher\ benefits\ for\ woman|cosplay\ voucher\ benefits\ for\ man)[.!)]?$/.test(x));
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
