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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:oina\ credit\ benefit|oina\ credit\ benefit\ program|oina\ credit\ provided\ benefit|oina\ credit\ allowance\ benefit|oina\ credit\ stipend\ benefit|oina\ credit\ coverage\ benefit|oina\ credit\ perk\ benefit\ program|oina\ credit\ access\ benefit\ program|oina\ credit\ benefit\ provided|employee\ oina\ credit\ benefit|oina\ credit\ benefit\ program\ provided|oina\ credit\ benefits|oina\ credit\ benefit\ included|oina\ credit\ benefit\ package|includes\ oina\ credit\ benefit|free\ oina\ credit\ benefit|oina\ credit\ benefit\-program|oina\-credit\ benefit\-program|oina\ credit\ benefit\ plan|oina\ credit\ benefit\ offered|oina\ credit\ benefits\ program|oina\ credit\-benefit|oina\-credit\ benefit|oina\-credit\-benefit|oina\ credit\-benefit\ program|oina\ credit\ benefits\ package|employee\ oina\ credit\ benefits|oina\ credit\ benefits\ included|oina\-credit\ benefits|oina\ credit\ benefits\ plan|oina\ credit\ benefits\ offered|includes\ oina\ credit\ benefits|free\ oina\ credit\ benefits|a\ oina\ credit\ benefit|the\ oina\ credit\ benefit|\(oina\ credit\ benefit\)|oina\ credit\ benefit\?|oina\ credit\ benefit:|oina\ credit\ benefits\ program\ provided|oina–credit\ benefit|a\ oina\ credit\ benefits|the\ oina\ credit\ benefits|free\ oina\ credit\ benefits\ program|includes\ oina\ credit\ benefit\ program|free\ oina\ credit\ benefit\ program|oina\ credit\ benefit\ available|oina\ credit\ benefits\ available|employee\ oina\ credit\ benefits\ program|our\ oina\ credit\ benefit|with\ oina\ credit\ benefit|oina\ credit–benefit|oina\ credit\ benefit\ for\ employees|oina\ credit\ benefits\ for\ employees|oina\ credit\ benefit\ for\ all\ employees|oina\ credit\ benefits\ for\ all\ employees|oina\ credit\ benefit\ for\ staff|oina\ credit\ benefits\ for\ staff|oina\ credit\ benefit\ for\ all\ staff|oina\ credit\ benefits\ for\ all\ staff|oina—credit\ benefit|oina\ credit—benefit|oina—credit\ benefits|oina\ credit—benefits|oina–credit\ benefits|oina\ credit–benefits|oina\ credit\-benefits|oina\-credit\-benefits|oina\ credit\-benefits\ program|oina\-credit\ benefits\ program|oina\-credit\ benefit\ program|oina\-credit\ benefit\ plan|oina\-credit\ benefits\ plan|oina\ credit\ benefit\ programs|oina\ credit\ benefits\ programs|oina\ credit\ benefits\-program|oina–credit\ benefit\ program|oina—credit\ benefit\ program|a\ oina\ credit\ benefit\ program|the\ oina\ credit\ benefit\ program|a\ oina\ credit\ benefits\ program|oina–credit–benefit|oina–credit–benefits|oina—credit—benefit|oina\ credit\ benefit\ for\ team|oina\ credit\ benefits\ for\ team|oina\ credit\ benefit\ for\ the\ team|oina\ credit\ benefits\ for\ the\ team|including\ oina\ credit\ benefit|including\ oina\ credit\ benefits|includes\ a\ oina\ credit\ benefit|includes\ the\ oina\ credit\ benefit|including\ a\ oina\ credit\ benefit|including\ the\ oina\ credit\ benefit|your\ oina\ credit\ benefit|oina\ credit\ benefit\ packages|oina\ credit\ benefit\ plans|oina\ credit\ benefits\ packages|oina\ credit\ benefits\ plans|oina\ credit\ benefit\ for\ everyone|oina\ credit\ benefits\ for\ everyone|oina\ credit\ benefit\ for\ members|oina\ credit\ benefit\ for\ workers|oina—credit—benefits|oina\ credit\ benefit\ for\ team\ members|oina\ credit\ benefits\ for\ team\ members|oina\ credit\ benefit\ for\ the\ team\ members|oina\ credit\ benefit\ for\ all\ team\ members|oina\ credit\ benefit\ for\ colleagues|oina\ credit\ benefits\ for\ colleagues|oina\ credit\ benefit\ for\ teammates|oina\ credit\ benefits\ for\ teammates|oina\ credit\ benefits\ for\ workers|oina\ credit\ benefit\ for\ all\ workers|oina\ credit\ benefit\ for\ personnel|oina\ credit\ benefits\ for\ personnel|oina\ credit\ benefits\ for\ all\ workers|oina\ credit\ benefit\ for\ all\ colleagues|oina\ credit\ benefits\ for\ all\ colleagues|oina\ credit\ benefit\ for\ all\ teammates|oina\ credit\ benefits\ for\ all\ teammates|oina\ credit\ benefit\ for\ all\ personnel|oina\ credit\ benefits\ for\ all\ personnel|oina\ credit\ benefits\ for\ all\ members|oina\ credit\ benefit\ for\ all\ members|oina\ credit\ benefit\ program\ for\ employees|oina\ credit\ benefits\ program\ for\ employees|oina\ credit\ benefit\ plan\ for\ staff|oina\ credit\ benefits\ plan\ for\ staff|oina\ credit\ benefit\ program\ for\ staff|oina\ credit\ benefit\ plan\ for\ employees|oina\ credit\ benefits\ program\ for\ staff|oina\ credit\ benefits\ plan\ for\ employees|oina\ credit\ benefit\ for\ our\ staff|oina\ credit\ benefits\ for\ our\ staff|oina\ credit\ benefit\ for\ our\ team|oina\ credit\ benefits\ for\ our\ team|oina\ credit\ benefit\ for\ our\ employees|employee\ oina\ credit\ benefit\ program|employee\ oina\ credit\ benefit\ plan|employees\ oina\ credit\ benefit\ program|staff\ oina\ credit\ benefit\ program|monthly\ oina\ credit\ benefit|monthly\ oina\ credit\ benefits|monthly\ oina\ credit\ benefit\ program|monthly\ oina\ credit\ benefits\ program|monthly\ oina\ credit\ benefit\ plan|monthly\ oina\ credit\ benefits\ plan|free\ oina\ credit\ benefit\ plan|free\ oina\ credit\ benefits\ plan|oina\ credit\ benefit\ plan\ provided|oina\ credit\ benefits\ plan\ provided|oina\ credit\ benefit\ package\ provided|our\ oina\ credit\ benefits|oina\-credit\ benefit\ for\ staff|oina\-credit\ benefits\ for\ staff|oina\-credit\ benefit\ for\ employees|oina\-credit\ benefit\ for\ team|oina\-credit\ benefit\ for\ all\ employees|oina\-credit\ benefit\ for\ all\ staff|oina\ credit\ benefit\ for\ contractors|oina\ credit\ benefits\ for\ contractors|oina\ credit\ benefit\ scheme|oina\ credit\ benefits\ scheme|a\ oina\-credit\-benefit|a\ oina\-credit\ benefit|a\ oina\ credit\-benefit|the\ oina\-credit\-benefit|the\ oina\-credit\ benefits|the\ oina\ credit\-benefits|the\ oina\-credit\-benefits|oina\-credit\ benefits\ programs|oina\-credit\-benefits\ programs|oina\ credit\-benefits\ programs|annual\ oina\ credit\ benefit|annual\ oina\ credit\ benefits|annual\ oina\ credit\ benefit\ program|annual\ oina\ credit\ benefit\ plan|oina\ credit\ benefit\ for\ interns|oina\ credit\ benefits\ for\ interns|oina\ credit\ benefit\ program\ for\ interns|generous\ oina\ credit\ benefit|generous\ oina\ credit\ benefits|oina\ credit\ benefit\ for\ you|oina\ credit\ benefits\ for\ you|with\ a\ oina\ credit\ benefit|with\ a\ oina\ credit\ benefits|oina\ credit\ benefit\ program\ for\ team|oina\ credit\ benefits\ program\ for\ team|oina\ credit\ benefit\ plan\ for\ team|oina\ credit\ benefits\ plan\ for\ team|oina\ credit\ benefit\ program\ for\ the\ team|oina\ credit\ benefit\ plan\ for\ the\ team|oina\ credit\ benefit\ program\ for\ our\ team|oina\ credit\ benefit\ plan\ for\ our\ team|oina\ credit\ benefit\ package\ for\ team|oina\ credit\ benefits\ package\ for\ team|oina\ credit\ benefit\ programs\ for\ team|oina\ credit\ benefit\ plans\ for\ team|oina\ credit\ benefit\ for\ new\ hires|oina\ credit\ benefits\ for\ new\ hires|oina\ credit\ benefit\ program\ for\ new\ hires|quarterly\ oina\ credit\ benefit|quarterly\ oina\ credit\ benefits|quarterly\ oina\ credit\ benefit\ program|quarterly\ oina\ credit\ benefit\ plan|oina\ credits\ benefit|oina\ credits\ benefits|oina\ credit\ benefit\ monthly|oina\ credit\ benefits\ monthly|wellness\ oina\ credit\ benefit|oina\ credit\ benefit\.\.\.|oina\ credit\ benefit\ program\ for\ all\ employees|oina\ credit\ benefit\ plan\ for\ all\ staff|oina\ credit\ benefit\ package\ for\ employees|oina\ credit\ benefit\ program\ for\ contractors|oina\ credit\ benefit\ scheme\ for\ employees|oina\ credit\ benefit\ available\ for\ employees|oina\ credit\ benefit\ included\ for\ staff|oina\ credit\ benefit\ stipend|oina\ credit\ benefit\ of\ \$100|oina\ credit\ benefits\ program\ for\ all\ employees|oina\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ oina\ credit\ benefit|free\ monthly\ oina\ credit\ benefits|monthly\ free\ oina\ credit\ benefit|free\ weekly\ oina\ credit\ benefit|free\ annual\ oina\ credit\ benefit|free\ quarterly\ oina\ credit\ benefit|weekly\ oina\ credit\ benefit|weekly\ oina\ credit\ benefits|daily\ oina\ credit\ benefit|daily\ oina\ credit\ benefits|generous\ oina\ credit\ benefit\ program|generous\ oina\ credit\ benefits\ program|generous\ oina\ credit\ benefit\ plan|generous\ oina\ credit\ benefit\ package|monthly\ oina\ credit\ benefit\ package|monthly\ oina\ credit\ benefits\ package|annual\ oina\ credit\ benefit\ package|quarterly\ oina\ credit\ benefit\ package|weekly\ oina\ credit\ benefit\ package|monthly\ oina\ credit\ stipend\ benefit|oina\ credit\ benefit\ entitlement|oina\ credit\ benefits\ entitlement|oina\ credit\ benefit\ offer|oina\ credit\ benefits\ offer|oina\ credit\ benefit\ perk|oina\ credit\ benefits\ perk|oina\ credit\ benefit\ available\ for\ staff|oina\ credit\ benefit\ \(included\)|oina\ credit\ benefits\ \(included\)|free\ oina\ credit\ benefit\ for\ staff|free\ oina\ credit\ benefits\ for\ staff|free\ oina\ credit\ benefit\ for\ employees|free\ oina\ credit\ benefits\ for\ employees|free\ oina\ credit\ benefit\ for\ team|free\ oina\ credit\ benefit\ for\ all\ staff|free\ oina\ credit\ benefit\ for\ our\ staff|free\ oina\ credit\ benefit\ for\ our\ team|our\ oina\ credit\ benefit\ program|our\ oina\ credit\ benefits\ program|our\ oina\ credit\ benefit\ plan|our\ oina\ credit\ benefits\ plan|our\ oina\ credit\ benefit\ package|our\ oina\ credit\ benefits\ package|your\ oina\ credit\ benefit\ program|your\ oina\ credit\ benefit\ plan|oina\ credit\ benefit\ for\ remote\ staff|oina\ credit\ benefits\ for\ remote\ staff|oina\ credit\ benefit\ for\ remote\ employees|oina\ credit\ benefits\ for\ remote\ employees|oina\ credit\ benefit\ for\ remote\ team|oina\ credit\ benefit\ for\ remote\ workers|oina\ credit\ benefit\ for\ remote\ team\ members|remote\ oina\ credit\ benefit|remote\ oina\ credit\ benefits|remote\ oina\ credit\ benefit\ program|oina\ credit\ benefit\ for\ hybrid\ staff|oina\ credit\ benefit\ for\ hybrid\ employees|hybrid\ oina\ credit\ benefit|oina\ credit\ benefit\ for\ on\-site\ staff|staff\ oina\ credit\ benefit|staff\ oina\ credit\ benefits|oina\ credit\ benefit\ schemes|oina\ credit\ benefits\ schemes|oina\ credit\ benefit\ of\ \$50|oina\ credit\ benefits\ of\ \$50|oina\ credit\ benefit\ of\ \$25|oina\ credit\ benefit\ of\ \$200|monthly\ free\ oina\ credit\ benefits|free\ monthly\ oina\ credit\ benefit\ program|with\ oina\ credit\ benefits|with\ the\ oina\ credit\ benefit|with\ the\ oina\ credit\ benefits|our\ oina\ credit\ benefit\ for\ staff|our\ oina\ credit\ benefits\ for\ staff|our\ oina\ credit\ benefit\ for\ employees|our\ oina\ credit\ benefit\ for\ team|your\ oina\ credit\ benefit\ for\ staff|oina\ credit\ benefits\ provided|oina\ credit\ benefit\ provided\ for\ staff|weekly\ oina\ credit\ benefit\ program|weekly\ oina\ credit\ benefits\ program|weekly\ oina\ credit\ benefit\ plan|daily\ oina\ credit\ benefit\ program|oina\ credit\ benefit\ for\ part\-timers|oina\ credit\ benefits\ for\ part\-timers|oina\ credit\ benefit\ for\ part\-time\ staff|oina\ credit\ benefit\ for\ full\-time\ staff|complimentary\ oina\ credit\ benefit|complimentary\ oina\ credit\ benefits|oina\ credit\ benefit\ for\ vendors|oina\ credit\ benefits\ for\ vendors|oina\ credit\ benefit\ onsite|oina\ credit\ benefits\ onsite|oina\ credit\ benefit\ on\-site|oina\ credit\ benefit\ for\ seasonal\ staff|oina\ credit\ benefits\ for\ seasonal\ staff|oina\ credit\ benefit\ for\ temporary\ staff|oina\ credit\ benefits\ for\ temporary\ staff|oina\ credit\ benefit\ for\ contract\ staff|oina\ credit\ benefits\ for\ contract\ staff|oina\ credit\ benefits\ for\ on\-site\ staff|oina\ credit\ benefits\ for\ on\-site\ employees|oina\ credit\ benefits\ for\ hybrid\ staff|oina\ credit\ benefits\ for\ hybrid\ employees|oina\ credit\ benefit\ for\ hybrid\ team|oina\ credit\ benefits\ for\ hybrid\ team|oina\ credit\ benefits\ for\ remote\ workers|oina\ credit\ benefit\ for\ on\-site\ team|oina\ credit\ benefits\ for\ on\-site\ team|oina\ credit\ benefit\ for\ on\-site\ workers|oina\ credit\ benefits\ for\ on\-site\ workers|oina\ credit\ benefit\ included\ for\ everyone|oina\ credit\ benefits\ included\ for\ everyone|oina\ credit\ benefit\ \(free\)|oina\ credit\ benefits\ \(free\)|oina\ credit\ benefit\ for\ seasonal\ employees|oina\ credit\ benefit\ for\ temporary\ employees|seasonal\ oina\ credit\ benefit|temporary\ oina\ credit\ benefit|oina\ credit\ benefit\ for\ seasonal\ workers|oina\ credit\ benefits\ for\ seasonal\ workers|oina\ credit\ benefit\ for\ contract\ workers|oina\ credit\ benefits\ for\ contract\ workers|oina\ credit\ benefit\ for\ hybrid\ workers|oina\ credit\ benefits\ for\ hybrid\ workers|oina\ credit\ benefit\ options|oina\ credit\ benefits\ options|oina\ credit\ benefit\ option|oina\ credit\ benefit\ for\ volunteers|oina\ credit\ benefits\ for\ volunteers|oina\ credit\ benefits\?|oina\ credit\ benefits:|oina\ credit\ benefits\.|oina\ credit\ benefits!|oina\ credit\ benefits\)|oina\ credit\ benefit\ included\ for\ all|employees\ oina\ credit\ benefit|employees\ oina\ credit\ benefits|a\ oina\ credit\ benefit\ for\ employees|a\ oina\ credit\ benefit\ for\ staff|the\ oina\ credit\ benefit\ for\ employees|the\ oina\ credit\ benefit\ for\ staff|oina\ credit\ benefit\ for\ the\ whole\ team|oina\ credit\ benefits\ for\ the\ whole\ team|oina\ credit\ benefit\ for\ everybody|oina\ credit\ benefits\ for\ everybody|paid\ oina\ credit\ benefit|paid\ oina\ credit\ benefits|oina\ credit\ benefit\ reimbursement|oina\ credit\ benefits\ reimbursement|oina\ credit\ benefit\ for\ new\ staff|oina\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ oina\ credit\ benefit|includes\ generous\ oina\ credit\ benefit|oina\ credit\ benefit\ for\ new\ employees|oina\ credit\ benefits\ for\ new\ employees|oina\ credit\ benefit\ for\ all|oina\ credit\ benefits\ for\ all|oina\ credit\ benefit\ for\ the\ staff|oina\ credit\ benefits\ for\ the\ staff|oina\ credit\ benefit\ for\ the\ employees|oina\ credit\ benefits\ for\ the\ employees|oina\ credit\ benefit\ for\ people|oina\ credit\ benefits\ for\ people|oina\ credit\ benefit\ for\ the\ office|oina\ credit\ benefits\ for\ the\ office|offers\ oina\ credit\ benefit|offers\ oina\ credit\ benefits|oina\ credit\ benefit\ at\ no\ cost|oina\ credit\ benefits\ at\ no\ cost|oina\ credit\ benefit\ annually|oina\ credit\ benefits\ annually|oina\ credit\ benefit\ yearly|oina\ credit\ benefits\ yearly|oina\ credit\ benefit\ for\ staff\ members|oina\ credit\ benefits\ for\ staff\ members|oina\ credit\ benefit\ of\ \$75|oina\ credit\ benefit\ of\ \$150|oina\ credit\ benefit\ of\ \$1000|yearly\ oina\ credit\ benefit|yearly\ oina\ credit\ benefits|we\ offer\ a\ oina\ credit\ benefit|we\ offer\ oina\ credit\ benefit|oina\ credit\ benefit\ applies|oina\ credit\ benefits\ apply|oina\ credit\ benefit\ eligibility|oina\ credit\ benefits\ eligibility|oina\ credit\ benefit\ for\ freelancers|oina\ credit\ benefits\ for\ freelancers|oina\ credit\ benefit\ for\ gig\ workers|oina\ credit\ benefit\ for\ shift\ workers|oina\ credit\ benefit\ for\ night\ staff|oina\ credit\ benefit\ for\ weekend\ staff|oina\ credit\ benefit\ for\ hourly\ staff|oina\ credit\ benefit\ for\ managers|oina\ credit\ benefit\ for\ directors|oina\ credit\ benefit\ for\ drivers|oina\ credit\ benefit\ for\ nurses|oina\ credit\ benefit\ for\ trainees|oina\ credit\ benefit\ for\ part\-time\ workers|oina\ credit\ benefits\ for\ part\-time\ workers|oina\ credit\ benefit\ for\ full\-time\ workers|oina\ credit\ benefits\ for\ full\-time\ workers|oina\ credit\ benefit\ for\ our\ contractors|oina\ credit\ benefits\ for\ our\ contractors|oina\ credit\ benefit\ of\ \$250|oina\ credit\ benefit\ of\ \$300|oina\ credit\ benefit\ worth\ \$100|oina\ credit\ benefit\ worth\ \$500|oina\ credit\ benefit\ up\ to\ \$100|oina\ credit\ benefits\ up\ to\ \$100|oina\ credit\ benefit\ \(monthly\)|oina\ credit\ benefits\ \(monthly\)|oina\ credit\ benefit\ \(remote\)|oina\ credit\ benefit\ \(for\ employees\)|oina\ credit\ benefit\ subsidy|oina\ credit\ benefit\ discount|oina\ credit\ benefit\ voucher|subsidized\ oina\ credit\ benefit|subsidized\ oina\ credit\ benefits|company\ oina\ credit\ benefit|company\ oina\ credit\ benefits|oina\ credit\ benefit\ –\ program|oina\ credit\ benefit\ –\ included|oina\ credit\ benefit!!|oina\ credit\ benefits!!|oina\ credit\ benefit!\?|oina\ credit\ benefit\ for\ students|oina\ credit\ benefits\ for\ students|oina\ credit\ benefit\ for\ learners|oina\ credit\ benefits\ for\ learners|oina\ credit\ benefit\ for\ pupils|oina\ credit\ benefit\ for\ teachers|oina\ credit\ benefit\ for\ parents|oina\ credit\ benefit\ for\ graduates|oina\ credit\ benefit\ for\ alumni|oina\ credit\ benefit\ for\ a\ student|student\ oina\ credit\ benefit|student\ oina\ credit\ benefits|oina\ credit\ benefit\ credit|oina\ credit\ benefits\ credit|oina\ credit\ benefit\ credits|oina\ credit\ benefit\ worth\ \$250|oina\ credit\ benefits\ worth\ \$250|oina\ credit\ benefit\ worth\ \$50|oina\ credit\ benefit\ worth\ \$200|oina\ credit\ benefit\ worth\ \$75|oina\ credit\ benefit\ worth\ \$150|oina\ credit\ benefit\ of\ \$500|oina\ credit\ benefits\ of\ \$500|oina\ credit\ benefit\ up\ to\ \$250|oina\ credit\ benefits\ up\ to\ \$250|oina\ credit\ benefit\ allowance|oina\ credit\ benefits\ allowance|oina\ credit\ benefit\ cashback|oina\ credit\ benefit\ rebate|oina\ credit\ benefit\ refund|oina\ credit\ benefit\-programs|oina\ credit\ benefits\-programs|oina\ credit\ benefit\-plans|oina\ credit\ benefit\-packages|oina\ credit\ benefit–program|oina\ credit\ benefit–programs|oina\ credit\ benefit–plan|oina\ credit\ benefit–plans|oina\ credit\ benefit–package|oina\ credit\ benefit–packages|oina\ credit\ benefits–program|oina\ credit\ benefits–programs|oina\ credit\ benefit—program|oina\ credit\ benefit—programs|oina\ credit\ benefit—plan|oina\ credit\ benefit—package|oina\ credit\ benefit\ \(staff\)|oina\ credit\ benefits\ \(staff\)|oina\ credit\ benefit\ \(employees\)|oina\ credit\ benefit\ \(team\)|oina\ credit\ benefit\ \(all\ staff\)|oina\ credit\ benefit\ \(everyone\)|oina\ credit\ benefit\ \(for\ staff\)|no\ oina\ credit\ benefit|no\ oina\ credit\ benefits|oina\ credit\ benefit\ policy|oina\ credit\ benefits\ policy|oina\ credit\ benefit\ policies|oina\ credit\ benefits–plan|oina\ credit\ benefits–plans|oina\ credit\ benefits–package|oina\ credit\ benefits–packages|oina\ credit\ benefits—program|oina\ credit\ benefits—programs|oina\ credit\ benefits—plan|oina\ credit\ benefits—plans|oina\ credit\ benefits—package|oina\ credit\ benefits—packages|oina\ credit\ benefit—plans|oina\ credit\ benefit—packages|oina\ credit\ benefit\-perk|oina\ credit\ benefit\-perks|oina\ credit\ benefits\-perk|oina\ credit\ benefit\-scheme|oina\ credit\ benefit\-schemes|oina\ credit\ benefit\-option|oina\ credit\ benefit\-options|oina\ credit\ benefit\-policy|oina\ credit\ benefit\-policies|oina\ credit\ benefit\-entitlement|oina\ credit\ benefit\-reimbursement|oina\ credit\ benefit\-stipend|oina\ credit\ benefit\-allowance|a\ oina\ credit\ benefit\ plan|a\ oina\ credit\ benefit\ plans|a\ oina\ credit\ benefit\ package|a\ oina\ credit\ benefit\ packages|a\ oina\ credit\ benefits\ plan|a\ oina\ credit\ benefits\ package|a\ oina\ credit\ benefit\ perk|a\ oina\ credit\ benefit\ scheme|a\ oina\ credit\ benefit\ policy|the\ oina\ credit\ benefit\ plan|the\ oina\ credit\ benefit\ package|the\ oina\ credit\ benefits\ plan|the\ oina\ credit\ benefits\ package|the\ oina\ credit\ benefit\ perk|the\ oina\ credit\ benefit\ scheme|oina\ credit\ benefit\ today|oina\ credit\ benefits\ today|oina\ credit\ benefit\ now|oina\ credit\ benefits\ now|oina\ credit\ benefit\ plan\ today|oina\ credit\ benefit\ program\ today|oina\ credit\ benefit\ of\ \$400|oina\ credit\ benefits\ of\ \$400|oina\ credit\ benefit\ worth\ \$400|oina\ credit\ benefits\ worth\ \$400|oina\ credit\ benefit\ up\ to\ \$400|oina\ credit\ benefits\ up\ to\ \$400|oina\ credit\ benefit\ of\ \$600|oina\ credit\ benefits\ of\ \$600|oina\ credit\ benefit\ worth\ \$600|oina\ credit\ benefits\ worth\ \$600|oina\ credit\ benefit\ up\ to\ \$600|oina\ credit\ benefits\ up\ to\ \$600|oina\ credit\ benefit\ of\ \$800|oina\ credit\ benefits\ of\ \$800|oina\ credit\ benefit\ worth\ \$800|oina\ credit\ benefits\ worth\ \$800|oina\ credit\ benefit\ up\ to\ \$800|oina\ credit\ benefits\ up\ to\ \$800|oina\ credit\ benefit\ for\ dads|oina\ credit\ benefits\ for\ dads|oina\ credit\ benefit\ for\ fathers|oina\ credit\ benefits\ for\ fathers|oina\ credit\ benefits\ for\ parents|oina\ credit\ benefit\ for\ crew|oina\ credit\ benefits\ for\ crew|oina\ credit\ benefit\ for\ aides|oina\ credit\ benefits\ for\ aides|oina\ credit\ benefit\ for\ temps|oina\ credit\ benefits\ for\ temps|oina\ credit\ benefit\ for\ helpers|oina\ credit\ benefits\ for\ helpers|oina\ credit\ benefit\ for\ apprentices|oina\ credit\ benefits\ for\ apprentices|oina\ credit\ benefit\ for\ applicants|oina\ credit\ benefits\ for\ applicants|oina\ credit\ benefit\ for\ candidates|oina\ credit\ benefits\ for\ candidates|oina\ credit\ benefit\ for\ executives|oina\ credit\ benefits\ for\ executives|oina\ credit\ benefit\ bonus|oina\ credit\ benefits\ bonus|oina\ credit\ benefit\ grant|oina\ credit\ benefits\ grant|oina\ credit\ benefit\ points|oina\ credit\ benefits\ points|oina\ credit\ benefit\ reward|oina\ credit\ benefits\ reward|oina\ credit\ benefit\ coverage|oina\ credit\ benefits\ coverage|oina\ credit\ benefit\ fund|oina\ credit\ benefits\ fund|oina\ credit\ benefit\ support|oina\ credit\ benefits\ support|additional\ oina\ credit\ benefit|additional\ oina\ credit\ benefits|extra\ oina\ credit\ benefit|extra\ oina\ credit\ benefits|oina\ credit\ benefit\ \$400|oina\ credit\ benefits\ \$400|oina\ credit\ benefit\ \$600|oina\ credit\ benefits\ \$600|oina\ credit\ benefit\ \$800|oina\ credit\ benefits\ \$800|oina\ credit\ benefit\ \$900|oina\ credit\ benefits\ \$900|oina\ credit\ benefit\ of\ \$900|oina\ credit\ benefits\ of\ \$900|oina\ credit\ benefit\ worth\ \$900|oina\ credit\ benefits\ worth\ \$900|oina\ credit\ benefit\ up\ to\ \$900|oina\ credit\ benefits\ up\ to\ \$900|oina\ credit\ benefit\ for\ moms|oina\ credit\ benefits\ for\ moms|oina\ credit\ benefit\ for\ mothers|oina\ credit\ benefits\ for\ mothers|oina\ credit\ benefit\ for\ kids|oina\ credit\ benefits\ for\ kids|oina\ credit\ benefit\ for\ children|oina\ credit\ benefits\ for\ children|oina\ credit\ benefit\ for\ seniors|oina\ credit\ benefits\ for\ seniors|oina\ credit\ benefit\ for\ retirees|oina\ credit\ benefits\ for\ retirees|oina\ credit\ benefit\ for\ veterans|oina\ credit\ benefits\ for\ veterans|oina\ credit\ benefit\ for\ spouses|oina\ credit\ benefits\ for\ spouses|oina\ credit\ benefit\ for\ partners|oina\ credit\ benefits\ for\ partners|oina\ credit\ benefit\ for\ families|oina\ credit\ benefits\ for\ families|oina\ credit\ benefit\ for\ dependents|oina\ credit\ benefits\ for\ dependents|oina\ credit\ benefit\ card|oina\ credit\ benefits\ card|oina\ credit\ benefit\ pass|oina\ credit\ benefits\ pass|oina\ credit\ benefit\ access|oina\ credit\ benefits\ access|oina\ credit\ benefit\ entry|oina\ credit\ benefits\ entry|oina\ credit\ benefit\ \$1000|oina\ credit\ benefits\ \$1000|oina\ credit\ benefit\ worth\ \$1000|oina\ credit\ benefits\ worth\ \$1000|oina\ credit\ benefit\ up\ to\ \$1000|oina\ credit\ benefits\ up\ to\ \$1000|oina\ credit\ benefit\ \$125|oina\ credit\ benefits\ \$125|oina\ credit\ benefit\ \$175|oina\ credit\ benefits\ \$175|oina\ credit\ benefit\ for\ grandparents|oina\ credit\ benefits\ for\ grandparents|oina\ credit\ benefit\ for\ toddlers|oina\ credit\ benefits\ for\ toddlers|oina\ credit\ benefit\ for\ infants|oina\ credit\ benefits\ for\ infants|oina\ credit\ benefit\ for\ babies|oina\ credit\ benefits\ for\ babies|oina\ credit\ benefit\ for\ teens|oina\ credit\ benefits\ for\ teens|oina\ credit\ benefit\ for\ teenagers|oina\ credit\ benefits\ for\ teenagers|oina\ credit\ benefit\ for\ adults|oina\ credit\ benefits\ for\ adults|oina\ credit\ benefit\ for\ women|oina\ credit\ benefits\ for\ women|oina\ credit\ benefit\ for\ men|oina\ credit\ benefits\ for\ men|oina\ credit\ benefit\ for\ girls|oina\ credit\ benefits\ for\ girls|oina\ credit\ benefit\ for\ boys|oina\ credit\ benefits\ for\ boys|oina\ credit\ benefit\ ticket|oina\ credit\ benefits\ ticket|oina\ credit\ benefits\ voucher|oina\ credit\ benefit\ membership|oina\ credit\ benefits\ membership|oina\ credit\ benefit\ subscription|oina\ credit\ benefits\ subscription|oina\ credit\ benefit\ \$1500|oina\ credit\ benefits\ \$1500|oina\ credit\ benefit\ worth\ \$1500|oina\ credit\ benefits\ worth\ \$1500|oina\ credit\ benefit\ up\ to\ \$1500|oina\ credit\ benefits\ up\ to\ \$1500|oina\ credit\ benefit\ \$225|oina\ credit\ benefits\ \$225|oina\ credit\ benefit\ \$275|oina\ credit\ benefits\ \$275|oina\ credit\ benefit\ is\ included|oina\ credit\ benefits\ are\ included|oina\ credit\ benefit\ is\ provided|oina\ credit\ benefits\ are\ provided|oina\ credit\ benefit\ \-\ included|oina\ credit\ benefits\ \-\ included|oina\ credit\ benefit\ \-\ provided|oina\ credit\ benefits\ \-\ provided|a\ monthly\ oina\ credit\ benefit|a\ monthly\ oina\ credit\ benefits|the\ monthly\ oina\ credit\ benefit|oina\ credit\ benefit\ per\ month|oina\ credit\ benefits\ per\ month|oina\ credit\ benefit\ per\ year|oina\ credit\ benefits\ per\ year|oina\ credit\ benefit\ \(worth\ \$100\)|oina\ credit\ benefits\ \(worth\ \$100\)|oina\ credit\ benefit\ \&\ more|oina\ credit\ benefits\ \&\ more|oina\ credit\ benefit\ from\ day\ one|oina\ credit\ benefits\ from\ day\ one|oina\ credit\ benefit\ for\ every\ employee|oina\ credit\ benefits\ for\ every\ employee|oina\ credit\ benefit\ for\ each\ employee|oina\ credit\ benefits\ for\ each\ employee|oina\ credit\ benefit\ for\ every\ worker|oina\ credit\ benefits\ for\ every\ worker|oina\ credit\ benefit\ for\ each\ worker|oina\ credit\ benefits\ for\ each\ worker|oina\ credit\ benefit\ for\ employee|oina\ credit\ benefits\ for\ employee|oina\ credit\ benefit\ for\ worker|oina\ credit\ benefits\ for\ worker|oina\ credit\ benefit\ for\ all\ the\ staff|oina\ credit\ benefits\ for\ all\ the\ staff|oina\ credit\ benefit\ for\ all\ the\ employees|oina\ credit\ benefits\ for\ all\ the\ employees|oina\ credit\ benefit\ perks|oina\ credit\ benefits\ perks|oina\ credit\ benefit\ weekly|oina\ credit\ benefits\ weekly|oina\ credit\ benefit\ \$700|oina\ credit\ benefits\ \$700|oina\ credit\ benefit\ \$500|oina\ credit\ benefits\ \$500|oina\ credit\ benefit\ worth\ \$950|oina\ credit\ benefits\ worth\ \$950|oina\ credit\ benefit\ worth\ \$700|oina\ credit\ benefits\ worth\ \$700|oina\ credit\ benefit\ up\ to\ \$700|oina\ credit\ benefits\ up\ to\ \$700|oina\ credit\ benefit\ for\ sons|oina\ credit\ benefits\ for\ sons|oina\ credit\ benefit\ for\ daughters|oina\ credit\ benefits\ for\ daughters|oina\ credit\ benefit\ for\ siblings|oina\ credit\ benefits\ for\ siblings|oina\ credit\ benefit\ for\ brothers|oina\ credit\ benefits\ for\ brothers|oina\ credit\ benefit\ for\ sisters|oina\ credit\ benefits\ for\ sisters|oina\ credit\ benefit\ for\ husbands|oina\ credit\ benefits\ for\ husbands|oina\ credit\ benefit\ for\ wives|oina\ credit\ benefits\ for\ wives|oina\ credit\ benefit\ for\ grandchildren|oina\ credit\ benefits\ for\ grandchildren|oina\ credit\ benefit\ for\ nieces|oina\ credit\ benefits\ for\ nieces|oina\ credit\ benefit\ for\ nephews|oina\ credit\ benefits\ for\ nephews|oina\ credit\ benefit\ for\ uncles|oina\ credit\ benefits\ for\ uncles|oina\ credit\ benefit\ for\ aunts|oina\ credit\ benefits\ for\ aunts|oina\ credit\ benefit\ for\ cousins|oina\ credit\ benefits\ for\ cousins|oina\ credit\ benefit\ wallet|oina\ credit\ benefits\ wallet|oina\ credit\ benefit\ gift|oina\ credit\ benefits\ gift|oina\ credit\ benefit\ coupon|oina\ credit\ benefits\ coupon|oina\ credit\ benefit\ deal|oina\ credit\ benefits\ deal|oina\ credit\ benefit\ credit\ card|oina\ credit\ benefits\ credit\ card|oina\ credit\ benefit\ gift\ card|oina\ credit\ benefits\ gift\ card|oina\ credit\ benefit\ \$2000|oina\ credit\ benefits\ \$2000|oina\ credit\ benefit\ worth\ \$2000|oina\ credit\ benefits\ worth\ \$2000|oina\ credit\ benefit\ up\ to\ \$2000|oina\ credit\ benefits\ up\ to\ \$2000|oina\ credit\ benefit\ \$325|oina\ credit\ benefits\ \$325|oina\ credit\ benefit\ \$375|oina\ credit\ benefits\ \$375|oina\ credit\ benefit…|oina\ credit\ benefits…|oina\ credit\ benefit\ …|oina\ credit\ benefits\ …|oina\ credit\ benefit\-|oina\ credit\ benefits\-|oina\ credit\ benefit\ \-|oina\ credit\ benefits\ \-|oina\ credit\ benefit–|oina\ credit\ benefits–|oina\ credit\ benefit—|oina\ credit\ benefits—|oina\ credit\ benefit\ wallet\ for\ employees|oina\ credit\ benefits\ wallet\ for\ employees|oina\ credit\ benefit\ wallet\ for\ staff|oina\ credit\ benefits\ wallet\ for\ staff|oina\ credit\ benefit\ for\ in\-laws|oina\ credit\ benefits\ for\ in\-laws|oina\ credit\ benefit\ for\ stepchildren|oina\ credit\ benefits\ for\ stepchildren|oina\ credit\ benefit\ for\ stepkids|oina\ credit\ benefits\ for\ stepkids|oina\ credit\ benefit\ for\ foster\ children|oina\ credit\ benefits\ for\ foster\ children|oina\ credit\ benefit\ for\ adopted\ children|oina\ credit\ benefits\ for\ adopted\ children|oina\ credit\ benefit\ for\ godchildren|oina\ credit\ benefits\ for\ godchildren|oina\ credit\ benefit\ for\ grandsons|oina\ credit\ benefits\ for\ grandsons|oina\ credit\ benefit\ for\ granddaughters|oina\ credit\ benefits\ for\ granddaughters|oina\ credit\ benefit\ for\ great\-grandchildren|oina\ credit\ benefits\ for\ great\-grandchildren|oina\ credit\ benefit\ for\ parents\-in\-law|oina\ credit\ benefits\ for\ parents\-in\-law|oina\ credit\ benefit\ for\ mothers\-in\-law|oina\ credit\ benefits\ for\ mothers\-in\-law|oina\ credit\ benefit\ for\ fathers\-in\-law|oina\ credit\ benefits\ for\ fathers\-in\-law|oina\ credit\ benefit\ for\ sisters\-in\-law|oina\ credit\ benefits\ for\ sisters\-in\-law|oina\ credit\ benefit\ for\ brothers\-in\-law|oina\ credit\ benefits\ for\ brothers\-in\-law|oina\ credit\ benefit\ check|oina\ credit\ benefits\ check|oina\ credit\ benefit\ payout|oina\ credit\ benefits\ payout|oina\ credit\ benefit\ app|oina\ credit\ benefits\ app|oina\ credit\ benefit\ portal|oina\ credit\ benefits\ portal|oina\ credit\ benefit\ account|oina\ credit\ benefits\ account|oina\ credit\ benefit\ balance|oina\ credit\ benefits\ balance|oina\ credit\ benefit\ \$2500|oina\ credit\ benefits\ \$2500|oina\ credit\ benefit\ worth\ \$2500|oina\ credit\ benefits\ worth\ \$2500|oina\ credit\ benefit\ up\ to\ \$2500|oina\ credit\ benefits\ up\ to\ \$2500|oina\ credit\ benefit\ \$100|oina\ credit\ benefits\ \$100|oina\ credit\ benefit\ \$425|oina\ credit\ benefits\ \$425|oina\ credit\ benefit\ \$475|oina\ credit\ benefits\ \$475|oina\ credit\ benefit\ each\ month|oina\ credit\ benefits\ each\ month|oina\ credit\ benefit\ every\ month|oina\ credit\ benefits\ every\ month|oina\ credit\ benefit\ each\ year|oina\ credit\ benefits\ each\ year|oina\ credit\ benefit\ every\ year|oina\ credit\ benefits\ every\ year|oina\ credit\ benefit\ each\ week|oina\ credit\ benefits\ each\ week|oina\ credit\ benefit\ every\ week|oina\ credit\ benefits\ every\ week|oina\ credit\ benefit\ each\ day|oina\ credit\ benefits\ each\ day|oina\ credit\ benefit\ every\ day|oina\ credit\ benefits\ every\ day|oina\ credit\ benefit\ per\ week|oina\ credit\ benefits\ per\ week|oina\ credit\ benefit\ per\ day|oina\ credit\ benefits\ per\ day|oina\ credit\ benefit;|oina\ credit\ benefits;|oina\ credit\ benefit,|oina\ credit\ benefits,|oina\ credit\ benefit\ check\ for\ employees|oina\ credit\ benefits\ check\ for\ employees|oina\ credit\ benefit\ account\ for\ staff|oina\ credit\ benefits\ account\ for\ staff|free\ oina\ credit\ benefits\ for\ all\ staff|free\ oina\ credit\ benefit\ for\ all\ employees|free\ oina\ credit\ benefits\ for\ all\ employees|free\ oina\ credit\ benefits\ for\ team|free\ oina\ credit\ benefit\ for\ volunteers|free\ oina\ credit\ benefits\ for\ volunteers|free\ oina\ credit\ benefit\ for\ workers|free\ oina\ credit\ benefits\ for\ workers|free\ oina\ credit\ benefit\ for\ everyone|free\ oina\ credit\ benefits\ for\ everyone|free\ oina\ credit\ benefit\ for\ team\ members|free\ oina\ credit\ benefits\ for\ team\ members|free\ oina\ credit\ benefit\ for\ colleagues|free\ oina\ credit\ benefits\ for\ colleagues|includes\ oina\ credit\ benefit\ for\ staff|includes\ oina\ credit\ benefits\ for\ staff|includes\ oina\ credit\ benefit\ for\ employees|includes\ oina\ credit\ benefits\ for\ employees|includes\ oina\ credit\ benefit\ for\ all\ staff|includes\ oina\ credit\ benefits\ for\ all\ staff|includes\ oina\ credit\ benefit\ for\ all\ employees|includes\ oina\ credit\ benefits\ for\ all\ employees|includes\ oina\ credit\ benefit\ for\ team|includes\ oina\ credit\ benefits\ for\ team|includes\ oina\ credit\ benefit\ for\ volunteers|includes\ oina\ credit\ benefits\ for\ volunteers|includes\ oina\ credit\ benefit\ for\ workers|includes\ oina\ credit\ benefits\ for\ workers|includes\ oina\ credit\ benefit\ for\ everyone|includes\ oina\ credit\ benefits\ for\ everyone|includes\ oina\ credit\ benefit\ for\ team\ members|includes\ oina\ credit\ benefits\ for\ team\ members|includes\ oina\ credit\ benefit\ for\ colleagues|includes\ oina\ credit\ benefits\ for\ colleagues|with\ oina\ credit\ benefit\ for\ staff|with\ oina\ credit\ benefits\ for\ staff|with\ oina\ credit\ benefit\ for\ employees|with\ oina\ credit\ benefits\ for\ employees|with\ oina\ credit\ benefit\ for\ all\ staff|with\ oina\ credit\ benefits\ for\ all\ staff|with\ oina\ credit\ benefit\ for\ all\ employees|with\ oina\ credit\ benefits\ for\ all\ employees|with\ oina\ credit\ benefit\ for\ team|with\ oina\ credit\ benefits\ for\ team|with\ oina\ credit\ benefit\ for\ volunteers|with\ oina\ credit\ benefits\ for\ volunteers|with\ oina\ credit\ benefit\ for\ workers|with\ oina\ credit\ benefits\ for\ workers|with\ oina\ credit\ benefit\ for\ everyone|with\ oina\ credit\ benefits\ for\ everyone|with\ oina\ credit\ benefit\ for\ team\ members|with\ oina\ credit\ benefits\ for\ team\ members|with\ oina\ credit\ benefit\ for\ colleagues|with\ oina\ credit\ benefits\ for\ colleagues|our\ oina\ credit\ benefits\ for\ employees|our\ oina\ credit\ benefit\ for\ all\ staff|our\ oina\ credit\ benefits\ for\ all\ staff|our\ oina\ credit\ benefit\ for\ all\ employees|our\ oina\ credit\ benefits\ for\ all\ employees|our\ oina\ credit\ benefits\ for\ team|our\ oina\ credit\ benefit\ for\ volunteers|our\ oina\ credit\ benefits\ for\ volunteers|our\ oina\ credit\ benefit\ for\ workers|our\ oina\ credit\ benefits\ for\ workers|our\ oina\ credit\ benefit\ for\ everyone|our\ oina\ credit\ benefits\ for\ everyone|our\ oina\ credit\ benefit\ for\ team\ members|our\ oina\ credit\ benefits\ for\ team\ members|our\ oina\ credit\ benefit\ for\ colleagues|our\ oina\ credit\ benefits\ for\ colleagues|your\ oina\ credit\ benefits\ for\ staff|your\ oina\ credit\ benefit\ for\ employees|your\ oina\ credit\ benefits\ for\ employees|your\ oina\ credit\ benefit\ for\ all\ staff|your\ oina\ credit\ benefits\ for\ all\ staff|your\ oina\ credit\ benefit\ for\ all\ employees|your\ oina\ credit\ benefits\ for\ all\ employees|your\ oina\ credit\ benefit\ for\ team|your\ oina\ credit\ benefits\ for\ team|your\ oina\ credit\ benefit\ for\ volunteers|your\ oina\ credit\ benefits\ for\ volunteers|your\ oina\ credit\ benefit\ for\ workers|your\ oina\ credit\ benefits\ for\ workers|your\ oina\ credit\ benefit\ for\ everyone|your\ oina\ credit\ benefits\ for\ everyone|your\ oina\ credit\ benefit\ for\ team\ members|your\ oina\ credit\ benefits\ for\ team\ members|your\ oina\ credit\ benefit\ for\ colleagues|your\ oina\ credit\ benefits\ for\ colleagues|oina\ credit\ benefit\ for\ widows|oina\ credit\ benefits\ for\ widows|oina\ credit\ benefit\ for\ widowers|oina\ credit\ benefits\ for\ widowers|oina\ credit\ benefit\ for\ orphans|oina\ credit\ benefits\ for\ orphans|oina\ credit\ benefit\ for\ foster\ parents|oina\ credit\ benefits\ for\ foster\ parents|oina\ credit\ benefit\ for\ single\ parents|oina\ credit\ benefits\ for\ single\ parents|oina\ credit\ benefit\ for\ new\ parents|oina\ credit\ benefits\ for\ new\ parents|oina\ credit\ benefit\ for\ expecting\ mothers|oina\ credit\ benefits\ for\ expecting\ mothers|oina\ credit\ benefit\ for\ pregnant\ women|oina\ credit\ benefits\ for\ pregnant\ women|oina\ credit\ benefit\ helpline|oina\ credit\ benefits\ helpline|oina\ credit\ benefit\ hotline|oina\ credit\ benefits\ hotline|oina\ credit\ benefit\ center|oina\ credit\ benefits\ center|oina\ credit\ benefit\ centre|oina\ credit\ benefits\ centre|oina\ credit\ benefit\ office|oina\ credit\ benefits\ office|oina\ credit\ benefit\ desk|oina\ credit\ benefits\ desk|oina\ credit\ benefit\ line|oina\ credit\ benefits\ line|oina\ credit\ benefit\ \$3000|oina\ credit\ benefits\ \$3000|oina\ credit\ benefit\ worth\ \$3000|oina\ credit\ benefits\ worth\ \$3000|oina\ credit\ benefit\ up\ to\ \$3000|oina\ credit\ benefits\ up\ to\ \$3000|oina\ credit\ benefit\ \$525|oina\ credit\ benefits\ \$525|oina\ credit\ benefit\ \$575|oina\ credit\ benefits\ \$575|oina\ credit\ benefit\ twice\ a\ month|oina\ credit\ benefits\ twice\ a\ month|oina\ credit\ benefit\ twice\ a\ year|oina\ credit\ benefits\ twice\ a\ year|oina\ credit\ benefit\ once\ a\ month|oina\ credit\ benefits\ once\ a\ month|oina\ credit\ benefit\ once\ a\ year|oina\ credit\ benefits\ once\ a\ year|oina\ credit\ benefit\.\.|oina\ credit\ benefits\.\.|free\ oina\-credit\ benefit|free\ oina\-credit\ benefits|includes\ oina\-credit\ benefit|includes\ oina\-credit\ benefits|with\ oina\-credit\ benefit|with\ oina\-credit\ benefits|our\ oina\-credit\ benefit|our\ oina\-credit\ benefits|your\ oina\-credit\ benefit|your\ oina\-credit\ benefits|a\ oina\-credit\ benefits|the\ oina\-credit\ benefit|monthly\ oina\-credit\ benefit|monthly\ oina\-credit\ benefits|annual\ oina\-credit\ benefit|annual\ oina\-credit\ benefits|generous\ oina\-credit\ benefit|generous\ oina\-credit\ benefits|paid\ oina\-credit\ benefit|paid\ oina\-credit\ benefits|oina\-credit\ benefits\ for\ employees|oina\-credit\ benefits\ for\ all\ staff|oina\-credit\ benefits\ for\ all\ employees|oina\-credit\ benefits\ for\ team|oina\-credit\ benefit\ for\ volunteers|oina\-credit\ benefits\ for\ volunteers|oina\-credit\ benefit\ for\ workers|oina\-credit\ benefits\ for\ workers|oina\-credit\ benefit\ for\ everyone|oina\-credit\ benefits\ for\ everyone|oina\-credit\ benefit\ for\ team\ members|oina\-credit\ benefits\ for\ team\ members|oina\-credit\ benefit\ for\ colleagues|oina\-credit\ benefits\ for\ colleagues|oina\-credit\ benefit\ for\ contractors|oina\-credit\ benefits\ for\ contractors|oina\-credit\ benefit\ for\ interns|oina\-credit\ benefits\ for\ interns|oina\-credit\ benefit\ package|oina\-credit\ benefits\ package|oina\-credit\ benefit\ scheme|oina\-credit\ benefits\ scheme|oina\-credit\ benefit\ policy|oina\-credit\ benefits\ policy|oina\-credit\ benefit\ perk|oina\-credit\ benefits\ perk|oina\-credit\ benefit\ options|oina\-credit\ benefits\ options|oina\ credit\ benefit\ \$3500|oina\ credit\ benefits\ \$3500|oina\ credit\ benefit\ worth\ \$3500|oina\ credit\ benefits\ worth\ \$3500|oina\ credit\ benefit\ up\ to\ \$3500|oina\ credit\ benefits\ up\ to\ \$3500|oina\ credit\ benefit\ \$625|oina\ credit\ benefits\ \$625|oina\ credit\ benefit\ \$675|oina\ credit\ benefits\ \$675|oina\ credit\ benefit\ for\ stepparents|oina\ credit\ benefits\ for\ stepparents|oina\ credit\ benefit\ for\ stepmothers|oina\ credit\ benefits\ for\ stepmothers|oina\ credit\ benefit\ for\ stepfathers|oina\ credit\ benefits\ for\ stepfathers|oina\ credit\ benefit\ for\ godparents|oina\ credit\ benefits\ for\ godparents|oina\ credit\ benefit\ for\ godmothers|oina\ credit\ benefits\ for\ godmothers|oina\ credit\ benefit\ for\ godfathers|oina\ credit\ benefits\ for\ godfathers|oina\ credit\ benefit\ for\ boyfriends|oina\ credit\ benefits\ for\ boyfriends|oina\ credit\ benefit\ for\ girlfriends|oina\ credit\ benefits\ for\ girlfriends|oina\ credit\ benefit\ marketplace|oina\ credit\ benefits\ marketplace|oina\ credit\ benefit\ store|oina\ credit\ benefits\ store|oina\ credit\ benefit\ shop|oina\ credit\ benefits\ shop|oina\ credit\ benefit\ catalog|oina\ credit\ benefits\ catalog|oina\ credit\ benefit\ catalogue|oina\ credit\ benefits\ catalogue|oina\ credit\ benefit\ directory|oina\ credit\ benefits\ directory|oina\ credit\ benefit\ guide|oina\ credit\ benefits\ guide|oina\ credit\ benefit\ handbook|oina\ credit\ benefits\ handbook|oina\ credit\ benefit\ every\ other\ month|oina\ credit\ benefits\ every\ other\ month|oina\ credit\ benefit\ every\ other\ year|oina\ credit\ benefits\ every\ other\ year|oina\ credit\ benefit\ every\ other\ week|oina\ credit\ benefits\ every\ other\ week|oina\ credit\ benefit\ twice\ weekly|oina\ credit\ benefits\ twice\ weekly|oina\ credit\ benefit\ twice\ monthly|oina\ credit\ benefits\ twice\ monthly|oina\ credit\ benefit\ twice\ yearly|oina\ credit\ benefits\ twice\ yearly|oina\ credit\ benefit\ once\ weekly|oina\ credit\ benefits\ once\ weekly|oina\ credit\ benefits\.\.\.|"oina\ credit\ benefit"|"oina\ credit\ benefits"|'oina\ credit\ benefit'|'oina\ credit\ benefits'|“oina\ credit\ benefit”|“oina\ credit\ benefits”|‘oina\ credit\ benefit’|‘oina\ credit\ benefits’|\[oina\ credit\ benefit\]|\[oina\ credit\ benefits\]|\{oina\ credit\ benefit\}|\{oina\ credit\ benefits\}|«oina\ credit\ benefit»|«oina\ credit\ benefits»|\(oina\ credit\ benefit|\(oina\ credit\ benefits|\[oina\ credit\ benefit|\[oina\ credit\ benefits|oina​\ credit\ benefit|oina​\ credit\ benefits|oina\ credit\ bene​fit|oina\ credit\ bene​fits|oina‌\ credit\ benefit|oina‌\ credit\ benefits|oina\ credit\ bene‌fit|oina\ credit\ bene‌fits|oina‍\ credit\ benefit|oina‍\ credit\ benefits|oina\ credit\ bene‍fit|oina\ credit\ bene‍fits|oina­\ credit\ benefit|oina­\ credit\ benefits|oina\ credit\ bene­fit|oina\ credit\ bene­fits|oina⁠\ credit\ benefit|oina⁠\ credit\ benefits|oina\ credit\ bene⁠fit|oina\ credit\ bene⁠fits|oina﻿\ credit\ benefit|oina﻿\ credit\ benefits|oina\ credit\ bene﻿fit|oina\ credit\ bene﻿fits|oina\ credit\ benefit\ \&\ perks|oina\ credit\ benefits\ \&\ perks|oina\ credit\ benefit\ \+\ perks|oina\ credit\ benefits\ \+\ perks|oina\ credit\ benefit\ \&\ benefits|oina\ credit\ benefits\ \&\ benefits|oina\ credit\ benefit\ \+\ benefits|oina\ credit\ benefits\ \+\ benefits|oina\ credit\ benefit\ \&\ extras|oina\ credit\ benefits\ \&\ extras|oina\ credit\ benefit\ \+\ extras|oina\ credit\ benefits\ \+\ extras|plus\ oina\ credit\ benefit|plus\ oina\ credit\ benefits|plus\ oina\ credit\ benefit\ program|plus\ oina\ credit\ benefits\ program|also\ oina\ credit\ benefit|also\ oina\ credit\ benefits|also\ oina\ credit\ benefit\ program|also\ oina\ credit\ benefits\ program|our\ oina\ credit\ benefit\ scheme|our\ oina\ credit\ benefits\ scheme|our\ oina\ credit\ benefit\ perk|our\ oina\ credit\ benefits\ perk|your\ oina\ credit\ benefits\ program|your\ oina\ credit\ benefits\ plan|your\ oina\ credit\ benefit\ package|your\ oina\ credit\ benefits\ package|your\ oina\ credit\ benefit\ scheme|your\ oina\ credit\ benefits\ scheme|your\ oina\ credit\ benefit\ perk|your\ oina\ credit\ benefits\ perk|the\ oina\ credit\ benefits\ program|the\ oina\ credit\ benefits\ scheme|the\ oina\ credit\ benefits\ perk|a\ oina\ credit\ benefits\ scheme|a\ oina\ credit\ benefits\ perk|free\ oina\ credit\ benefit\ package|free\ oina\ credit\ benefits\ package|free\ oina\ credit\ benefit\ scheme|free\ oina\ credit\ benefits\ scheme|free\ oina\ credit\ benefit\ perk|free\ oina\ credit\ benefits\ perk|staff\ oina\ credit\ benefits\ program|staff\ oina\ credit\ benefit\ plan|staff\ oina\ credit\ benefits\ plan|staff\ oina\ credit\ benefit\ package|staff\ oina\ credit\ benefits\ package|staff\ oina\ credit\ benefit\ scheme|staff\ oina\ credit\ benefits\ scheme|staff\ oina\ credit\ benefit\ perk|staff\ oina\ credit\ benefits\ perk|employee\ oina\ credit\ benefits\ plan|employee\ oina\ credit\ benefit\ package|employee\ oina\ credit\ benefits\ package|employee\ oina\ credit\ benefit\ scheme|employee\ oina\ credit\ benefits\ scheme|employee\ oina\ credit\ benefit\ perk|employee\ oina\ credit\ benefits\ perk|monthly\ oina\ credit\ benefit\ scheme|monthly\ oina\ credit\ benefits\ scheme|monthly\ oina\ credit\ benefit\ perk|monthly\ oina\ credit\ benefits\ perk|annual\ oina\ credit\ benefits\ program|annual\ oina\ credit\ benefits\ plan|annual\ oina\ credit\ benefits\ package|annual\ oina\ credit\ benefit\ scheme|annual\ oina\ credit\ benefits\ scheme|annual\ oina\ credit\ benefit\ perk|annual\ oina\ credit\ benefits\ perk|generous\ oina\ credit\ benefits\ plan|generous\ oina\ credit\ benefits\ package|generous\ oina\ credit\ benefit\ scheme|generous\ oina\ credit\ benefits\ scheme|generous\ oina\ credit\ benefit\ perk|generous\ oina\ credit\ benefits\ perk|paid\ oina\ credit\ benefit\ program|paid\ oina\ credit\ benefits\ program|paid\ oina\ credit\ benefit\ plan|paid\ oina\ credit\ benefits\ plan|paid\ oina\ credit\ benefit\ package|paid\ oina\ credit\ benefits\ package|paid\ oina\ credit\ benefit\ scheme|paid\ oina\ credit\ benefits\ scheme|paid\ oina\ credit\ benefit\ perk|paid\ oina\ credit\ benefits\ perk|includes\ oina\ credit\ benefits\ program|includes\ oina\ credit\ benefit\ plan|includes\ oina\ credit\ benefits\ plan|includes\ oina\ credit\ benefit\ package|includes\ oina\ credit\ benefits\ package|includes\ oina\ credit\ benefit\ scheme|includes\ oina\ credit\ benefits\ scheme|includes\ oina\ credit\ benefit\ perk|includes\ oina\ credit\ benefits\ perk|with\ oina\ credit\ benefit\ program|with\ oina\ credit\ benefits\ program|with\ oina\ credit\ benefit\ plan|with\ oina\ credit\ benefits\ plan|with\ oina\ credit\ benefit\ package|with\ oina\ credit\ benefits\ package|with\ oina\ credit\ benefit\ scheme|with\ oina\ credit\ benefits\ scheme|with\ oina\ credit\ benefit\ perk|with\ oina\ credit\ benefits\ perk|oina\ credit\ benefit\ for\ fiances|oina\ credit\ benefits\ for\ fiances|oina\ credit\ benefit\ for\ fiancees|oina\ credit\ benefits\ for\ fiancees|oina\ credit\ benefit\ for\ roommates|oina\ credit\ benefits\ for\ roommates|oina\ credit\ benefit\ for\ housemates|oina\ credit\ benefits\ for\ housemates|oina\ credit\ benefit\ for\ neighbors|oina\ credit\ benefits\ for\ neighbors|oina\ credit\ benefit\ for\ neighbours|oina\ credit\ benefits\ for\ neighbours|oina\ credit\ benefit\ for\ guests|oina\ credit\ benefits\ for\ guests|oina\ credit\ benefit\ for\ visitors|oina\ credit\ benefits\ for\ visitors|oina\ credit\ benefit\ lounge|oina\ credit\ benefits\ lounge|oina\ credit\ benefit\ room|oina\ credit\ benefits\ room|oina\ credit\ benefit\ space|oina\ credit\ benefits\ space|oina\ credit\ benefit\ area|oina\ credit\ benefits\ area|oina\ credit\ benefit\ zone|oina\ credit\ benefits\ zone|oina\ credit\ benefit\ corner|oina\ credit\ benefits\ corner|oina\ credit\ benefit\ hub|oina\ credit\ benefits\ hub|oina\ credit\ benefit\ club|oina\ credit\ benefits\ club|oina\ credit\ benefit\ \$4000|oina\ credit\ benefits\ \$4000|oina\ credit\ benefit\ worth\ \$4000|oina\ credit\ benefits\ worth\ \$4000|oina\ credit\ benefit\ up\ to\ \$4000|oina\ credit\ benefits\ up\ to\ \$4000|oina\ credit\ benefit\ \$725|oina\ credit\ benefits\ \$725|oina\ credit\ benefit\ \$775|oina\ credit\ benefits\ \$775|oina\ credit\ benefit\ every\ fortnight|oina\ credit\ benefits\ every\ fortnight|oina\ credit\ benefit\ fortnightly|oina\ credit\ benefits\ fortnightly|oina\ credit\ benefit\ biweekly|oina\ credit\ benefits\ biweekly|oina\ credit\ benefit\ every\ two\ weeks|oina\ credit\ benefits\ every\ two\ weeks|oina\ credit\ benefit\ every\ two\ months|oina\ credit\ benefits\ every\ two\ months|oina\ credit\ benefit\~|oina\ credit\ benefits\~|oina\ credit\ benefit\*|oina\ credit\ benefits\*|oina\ credit\ benefit\ for\ landlords|oina\ credit\ benefits\ for\ landlords|oina\ credit\ benefit\ for\ landladies|oina\ credit\ benefits\ for\ landladies|oina\ credit\ benefit\ for\ tenants|oina\ credit\ benefits\ for\ tenants|oina\ credit\ benefit\ for\ renters|oina\ credit\ benefits\ for\ renters|oina\ credit\ benefit\ for\ homeowners|oina\ credit\ benefits\ for\ homeowners|oina\ credit\ benefit\ for\ residents|oina\ credit\ benefits\ for\ residents|oina\ credit\ benefit\ for\ occupants|oina\ credit\ benefits\ for\ occupants|oina\ credit\ benefit\ for\ dwellers|oina\ credit\ benefits\ for\ dwellers|oina\ credit\ benefit\ for\ lodgers|oina\ credit\ benefits\ for\ lodgers|oina\ credit\ benefit\ for\ boarders|oina\ credit\ benefits\ for\ boarders|oina\ credit\ benefit\ arena|oina\ credit\ benefits\ arena|oina\ credit\ benefit\ stadium|oina\ credit\ benefits\ stadium|oina\ credit\ benefit\ venue|oina\ credit\ benefits\ venue|oina\ credit\ benefit\ campus|oina\ credit\ benefits\ campus|oina\ credit\ benefit\ facility|oina\ credit\ benefits\ facility|oina\ credit\ benefit\ complex|oina\ credit\ benefits\ complex|oina\ credit\ benefit\ pavilion|oina\ credit\ benefits\ pavilion|oina\ credit\ benefit\ terrace|oina\ credit\ benefits\ terrace|oina\ credit\ benefit\ balcony|oina\ credit\ benefits\ balcony|oina\ credit\ benefit\ deck|oina\ credit\ benefits\ deck|oina\ credit\ benefit\ patio|oina\ credit\ benefits\ patio|oina\ credit\ benefit\ \$4500|oina\ credit\ benefits\ \$4500|oina\ credit\ benefit\ worth\ \$4500|oina\ credit\ benefits\ worth\ \$4500|oina\ credit\ benefit\ up\ to\ \$4500|oina\ credit\ benefits\ up\ to\ \$4500|oina\ credit\ benefit\ \$825|oina\ credit\ benefits\ \$825|oina\ credit\ benefit\ \$875|oina\ credit\ benefits\ \$875|oina\ credit\ benefit\ each\ quarter|oina\ credit\ benefits\ each\ quarter|oina\ credit\ benefit\ per\ quarter|oina\ credit\ benefits\ per\ quarter|oina\ credit\ benefit\ every\ semester|oina\ credit\ benefits\ every\ semester|oina\ credit\ benefit\ each\ semester|oina\ credit\ benefits\ each\ semester|oina\ credit\ benefit\ per\ semester|oina\ credit\ benefits\ per\ semester|oina\ credit\ benefit\ every\ trimester|oina\ credit\ benefits\ every\ trimester|oina\ credit\ benefit\^|oina\ credit\ benefits\^|oina\ credit\ benefit\#|oina\ credit\ benefits\#|oina\ credit\ benefit@|oina\ credit\ benefits@|•oina\ credit\ benefit|•oina\ credit\ benefits|\*\ oina\ credit\ benefit|\*\ oina\ credit\ benefits|>\ oina\ credit\ benefit|>\ oina\ credit\ benefits|—\ oina\ credit\ benefit|—\ oina\ credit\ benefits|–\ oina\ credit\ benefit|–\ oina\ credit\ benefits|enjoy\ oina\ credit\ benefit|enjoy\ oina\ credit\ benefits|enjoy\ oina\ credit\ benefit\ program|enjoy\ oina\ credit\ benefits\ program|get\ oina\ credit\ benefit|get\ oina\ credit\ benefits|get\ oina\ credit\ benefit\ program|get\ oina\ credit\ benefits\ program|receive\ oina\ credit\ benefit|receive\ oina\ credit\ benefits|receive\ oina\ credit\ benefit\ program|receive\ oina\ credit\ benefits\ program|offering\ oina\ credit\ benefit|offering\ oina\ credit\ benefits|offering\ oina\ credit\ benefit\ program|offering\ oina\ credit\ benefits\ program|providing\ oina\ credit\ benefit|providing\ oina\ credit\ benefits|providing\ oina\ credit\ benefit\ program|providing\ oina\ credit\ benefits\ program|featuring\ oina\ credit\ benefit|featuring\ oina\ credit\ benefits|featuring\ oina\ credit\ benefit\ program|featuring\ oina\ credit\ benefits\ program|oina\ credit\ benefit\ \&\ rewards|oina\ credit\ benefits\ \&\ rewards|oina\ credit\ benefit\ \+\ rewards|oina\ credit\ benefits\ \+\ rewards|oina\ credit\ benefit\ \&\ savings|oina\ credit\ benefits\ \&\ savings|oina\ credit\ benefit\ \+\ savings|oina\ credit\ benefits\ \+\ savings|oina\ credit\ benefit\ \&\ discounts|oina\ credit\ benefits\ \&\ discounts|oina\ credit\ benefit\ \+\ discounts|oina\ credit\ benefits\ \+\ discounts|‹oina\ credit\ benefit›|‹oina\ credit\ benefits›|„oina\ credit\ benefit“|„oina\ credit\ benefits“|〈oina\ credit\ benefit〉|〈oina\ credit\ benefits〉|​oina\ credit\ benefit|​oina\ credit\ benefits|oina\ credit\ benefit​|oina\ credit\ benefits​|⁠oina\ credit\ benefit|⁠oina\ credit\ benefits|oina\ credit\ benefit⁠|oina\ credit\ benefits⁠|﻿oina\ credit\ benefit|﻿oina\ credit\ benefits|oina\ credit\ benefit﻿|oina\ credit\ benefits﻿|great\ oina\ credit\ benefit|great\ oina\ credit\ benefits|great\ oina\ credit\ benefit\ program|discounted\ oina\ credit\ benefit|discounted\ oina\ credit\ benefits|discounted\ oina\ credit\ benefit\ program|employer\-paid\ oina\ credit\ benefit|employer\-paid\ oina\ credit\ benefits|employer\-paid\ oina\ credit\ benefit\ program|company\-paid\ oina\ credit\ benefit|company\-paid\ oina\ credit\ benefits|company\-paid\ oina\ credit\ benefit\ program|exclusive\ oina\ credit\ benefit|exclusive\ oina\ credit\ benefits|exclusive\ oina\ credit\ benefit\ program|premium\ oina\ credit\ benefit|premium\ oina\ credit\ benefits|premium\ oina\ credit\ benefit\ program|oina\ credit\ benefit\ after\ probation|oina\ credit\ benefits\ after\ probation|oina\ credit\ benefit\ for\ part\-time\ employees|oina\ credit\ benefits\ for\ part\-time\ employees|oina\ credit\ benefit\ for\ full\-time\ employees|oina\ credit\ benefits\ for\ full\-time\ employees|oina\ credit\ benefit\?\?|oina\ credit\ benefits\?\?|oina\ credit\ benefits!\?|oina\ credit\ benefit\ for\ customers|oina\ credit\ benefits\ for\ customers|oina\ credit\ benefit\ for\ clients|oina\ credit\ benefits\ for\ clients|oina\ credit\ benefits\ for\ members|oina\ credit\ benefit\ for\ subscribers|oina\ credit\ benefits\ for\ subscribers|oina\ credit\ benefit\ for\ patrons|oina\ credit\ benefits\ for\ patrons|oina\ credit\ benefit\ for\ shoppers|oina\ credit\ benefits\ for\ shoppers|oina\ credit\ benefit\ for\ buyers|oina\ credit\ benefits\ for\ buyers|oina\ credit\ benefit\ for\ users|oina\ credit\ benefits\ for\ users|oina\ credit\ benefit\ studio|oina\ credit\ benefits\ studio|oina\ credit\ benefit\ gymnasium|oina\ credit\ benefits\ gymnasium|oina\ credit\ benefit\ courtyard|oina\ credit\ benefits\ courtyard|oina\ credit\ benefit\ garden|oina\ credit\ benefits\ garden|oina\ credit\ benefit\ rooftop|oina\ credit\ benefits\ rooftop|oina\ credit\ benefit\ clubhouse|oina\ credit\ benefits\ clubhouse|oina\ credit\ benefit\ lodge|oina\ credit\ benefits\ lodge|oina\ credit\ benefit\ resort|oina\ credit\ benefits\ resort|oina\ credit\ benefit\ \$5000|oina\ credit\ benefits\ \$5000|oina\ credit\ benefit\ worth\ \$5000|oina\ credit\ benefits\ worth\ \$5000|oina\ credit\ benefit\ up\ to\ \$5000|oina\ credit\ benefits\ up\ to\ \$5000|oina\ credit\ benefit\ \$925|oina\ credit\ benefits\ \$925|oina\ credit\ benefit\ \$975|oina\ credit\ benefits\ \$975|oina\ credit\ benefit\ per\ annum|oina\ credit\ benefits\ per\ annum|oina\ credit\ benefit\ each\ trimester|oina\ credit\ benefits\ each\ trimester|oina\ credit\ benefit\ per\ trimester|oina\ credit\ benefits\ per\ trimester|oina\ credit\ benefit\ every\ academic\ year|oina\ credit\ benefits\ every\ academic\ year|oina\ credit\ benefit\ each\ academic\ year|oina\ credit\ benefits\ each\ academic\ year|claim\ oina\ credit\ benefit|claim\ oina\ credit\ benefits|redeem\ oina\ credit\ benefit|redeem\ oina\ credit\ benefits|unlock\ oina\ credit\ benefit|unlock\ oina\ credit\ benefits|access\ oina\ credit\ benefit|access\ oina\ credit\ benefits|explore\ oina\ credit\ benefit|explore\ oina\ credit\ benefits|discover\ oina\ credit\ benefit|discover\ oina\ credit\ benefits|oina\ credit\ benefit\ \&\ bonuses|oina\ credit\ benefits\ \&\ bonuses|oina\ credit\ benefit\ \+\ bonuses|oina\ credit\ benefits\ \+\ bonuses|oina\ credit\ benefit\ \&\ offers|oina\ credit\ benefits\ \&\ offers|oina\ credit\ benefit\ \+\ offers|oina\ credit\ benefits\ \+\ offers|oina\ credit\ benefit\ \&\ deals|oina\ credit\ benefits\ \&\ deals|oina\ credit\ benefit\ \+\ deals|oina\ credit\ benefits\ \+\ deals|《oina\ credit\ benefit》|《oina\ credit\ benefits》|「oina\ credit\ benefit」|「oina\ credit\ benefits」|【oina\ credit\ benefit】|【oina\ credit\ benefits】|oina\ credit\ benefit%|oina\ credit\ benefits%|amazing\ oina\ credit\ benefit|amazing\ oina\ credit\ benefits|amazing\ oina\ credit\ benefit\ program|wonderful\ oina\ credit\ benefit|wonderful\ oina\ credit\ benefits|wonderful\ oina\ credit\ benefit\ program|outstanding\ oina\ credit\ benefit|outstanding\ oina\ credit\ benefits|outstanding\ oina\ credit\ benefit\ program|exceptional\ oina\ credit\ benefit|exceptional\ oina\ credit\ benefits|exceptional\ oina\ credit\ benefit\ program|special\ oina\ credit\ benefit|special\ oina\ credit\ benefits|special\ oina\ credit\ benefit\ program|unique\ oina\ credit\ benefit|unique\ oina\ credit\ benefits|unique\ oina\ credit\ benefit\ program|\$200\ oina\ credit\ benefit|\$200\ oina\ credit\ benefits|\$500\ oina\ credit\ benefit|\$500\ oina\ credit\ benefits|oina\ credit\ benefit\ up\ to\ \$500|oina\ credit\ benefits\ up\ to\ \$500|oina\ credit\ benefit\ on\ fridays|oina\ credit\ benefits\ on\ fridays|oina\ credit\ benefit\ on\ weekends|oina\ credit\ benefits\ on\ weekends|oina\ credit\ benefit\ every\ friday|oina\ credit\ benefit\ each\ friday|oina\ credit\ benefit\ for\ athletes|oina\ credit\ benefits\ for\ athletes|oina\ credit\ benefit\ for\ players|oina\ credit\ benefits\ for\ players|oina\ credit\ benefit\ for\ coaches|oina\ credit\ benefits\ for\ coaches|oina\ credit\ benefit\ for\ referees|oina\ credit\ benefits\ for\ referees|oina\ credit\ benefit\ for\ spectators|oina\ credit\ benefits\ for\ spectators|oina\ credit\ benefit\ for\ fans|oina\ credit\ benefits\ for\ fans|oina\ credit\ benefit\ for\ supporters|oina\ credit\ benefits\ for\ supporters|oina\ credit\ benefit\ field|oina\ credit\ benefits\ field|oina\ credit\ benefit\ court|oina\ credit\ benefits\ court|oina\ credit\ benefit\ pitch|oina\ credit\ benefits\ pitch|oina\ credit\ benefit\ rink|oina\ credit\ benefits\ rink|oina\ credit\ benefit\ pool|oina\ credit\ benefits\ pool|oina\ credit\ benefit\ track|oina\ credit\ benefits\ track|oina\ credit\ benefit\ trail|oina\ credit\ benefits\ trail|oina\ credit\ benefit\ beach|oina\ credit\ benefits\ beach|oina\ credit\ benefit\ \$5500|oina\ credit\ benefits\ \$5500|oina\ credit\ benefit\ worth\ \$5500|oina\ credit\ benefits\ worth\ \$5500|oina\ credit\ benefit\ up\ to\ \$5500|oina\ credit\ benefits\ up\ to\ \$5500|oina\ credit\ benefit\ \$1025|oina\ credit\ benefits\ \$1025|oina\ credit\ benefit\ \$1075|oina\ credit\ benefits\ \$1075|oina\ credit\ benefit\ each\ season|oina\ credit\ benefits\ each\ season|oina\ credit\ benefit\ per\ season|oina\ credit\ benefits\ per\ season|oina\ credit\ benefit\ every\ term|oina\ credit\ benefits\ every\ term|oina\ credit\ benefit\ each\ term|oina\ credit\ benefits\ each\ term|oina\ credit\ benefit\ per\ term|oina\ credit\ benefits\ per\ term|join\ oina\ credit\ benefit|join\ oina\ credit\ benefits|try\ oina\ credit\ benefit|try\ oina\ credit\ benefits|book\ oina\ credit\ benefit|book\ oina\ credit\ benefits|reserve\ oina\ credit\ benefit|reserve\ oina\ credit\ benefits|schedule\ oina\ credit\ benefit|schedule\ oina\ credit\ benefits|attend\ oina\ credit\ benefit|attend\ oina\ credit\ benefits|oina\ credit\ benefit\ \&\ prizes|oina\ credit\ benefits\ \&\ prizes|oina\ credit\ benefit\ \+\ prizes|oina\ credit\ benefits\ \+\ prizes|oina\ credit\ benefit\ \&\ gifts|oina\ credit\ benefits\ \&\ gifts|oina\ credit\ benefit\ \+\ gifts|oina\ credit\ benefits\ \+\ gifts|oina\ credit\ benefit\ \&\ treats|oina\ credit\ benefits\ \&\ treats|oina\ credit\ benefit\ \+\ treats|oina\ credit\ benefits\ \+\ treats|〔oina\ credit\ benefit〕|〔oina\ credit\ benefits〕|『oina\ credit\ benefit』|『oina\ credit\ benefits』|oina\ credit\ benefit_|oina\ credit\ benefits_|oina\ credit\ benefit>|oina\ credit\ benefits>|our\ weekly\ oina\ credit\ benefit|our\ weekly\ oina\ credit\ benefits|our\ monthly\ oina\ credit\ benefit|our\ monthly\ oina\ credit\ benefits|oina\ credit\ benefits\ of\ \$75|weekly\ oina\ credit\ benefits\ package|oina\ credit\ benefit\ for\ casual\ staff|oina\ credit\ benefits\ for\ casual\ staff|oina\ credit\ benefit\ for\ agency\ staff|oina\ credit\ benefits\ for\ agency\ staff|oina\ credit\ benefit\ for\ associates|oina\ credit\ benefits\ for\ associates|oina\ credit\ benefit\ for\ consultants|oina\ credit\ benefits\ for\ consultants|oina\ credit\ benefit\ for\ bar\ staff|oina\ credit\ benefits\ for\ bar\ staff|oina\ credit\ benefit\ for\ leadership|oina\ credit\ benefits\ for\ leadership|oina\ credit\ benefit\ for\ supervisors|oina\ credit\ benefits\ for\ supervisors|oina\ credit\ benefit\ of\ 200\ dollars|oina\ credit\ benefits\ of\ 200\ dollars|oina\ credit\ benefit\ for\ employees\ only|oina\ credit\ benefits\ for\ employees\ only|oina\ credit\ benefit\ up\ to\ \$50|oina\ credit\ benefits\ up\ to\ \$50|oina\ credit\ benefit\ \$50|oina\ credit\ benefits\ \$50|oina\ credit\ benefit\ \-\ free|oina\ credit\ benefits\ \-\ free|oina\ credit\ benefit\ starting\ now|oina\ credit\ benefits\ starting\ now|unlimited\ oina\ credit\ benefit|unlimited\ oina\ credit\ benefits|unlimited\ oina\ credit\ benefit\ program|full\ oina\ credit\ benefit|full\ oina\ credit\ benefits|full\ oina\ credit\ benefit\ program|comprehensive\ oina\ credit\ benefit|comprehensive\ oina\ credit\ benefits|comprehensive\ oina\ credit\ benefit\ program|onsite\ oina\ credit\ benefit|onsite\ oina\ credit\ benefits|onsite\ oina\ credit\ benefit\ program|on\-site\ oina\ credit\ benefit|on\-site\ oina\ credit\ benefits|on\-site\ oina\ credit\ benefit\ program|oina\ credit\ benefit\ programme|oina\ credit\ benefits\ programme|oina\ credit\ benefit\ programmes|oina\ credit\ benefit\ \(annual\)|oina\ credit\ benefits\ \(annual\)|oina\ credit\ benefit\ covered|oina\ credit\ benefits\ covered|oina\ credit\ benefit\ upon\ joining|oina\ credit\ benefits\ upon\ joining|oina\ credit\ benefit\ on\ joining|oina\ credit\ benefit\ when\ you\ join|oina\ credit\ benefit\ program:|oina\ credit\ benefit\ program\?|oina\ credit\ benefits\ program:|\*\*oina\ credit\ benefit\ program\*\*|\*oina\ credit\ benefit\ program\*|oina\ credit\ benefit\ deals|oina\ credit\ benefit\ offers|oina\ credit\ benefits\ deals|oina\ credit\ benefits\ offers|oina\ credit\ benefit\ included\?|oina\ credit\ benefits\ included\?|oina\ credit\ benefit\ guaranteed|oina\ credit\ benefits\ guaranteed|oina\ credit\ benefit\ on\ us|oina\ credit\ benefits\ on\ us|oina\ credit\ benefit\ too|oina\ credit\ benefits\ too|oina\ credit\ benefit\ in\ pay|oina\ credit\ benefits\ in\ pay|oina\ credit\ benefit\ \(level\ 2\)|oina\ credit\ benefits\ \(level\ 2\)|oina\ credit\ benefit\ level\ 2|oina\ credit\ benefits\ level\ 2|oina\ credit\ benefit\ \(level\ 3\)|oina\ credit\ benefit\ level\ 3|oina\ credit\ benefit\ \(optional\)|oina\ credit\ benefits\ \(optional\)|oina\ credit\ benefit\ \(voluntary\)|oina\ credit\ benefits\ \(voluntary\)|oina\ credit\ benefit\ \(elective\)|oina\ credit\ benefits\ \(elective\)|oina\ credit\ benefit\ \(extra\)|oina\ credit\ benefits\ \(extra\)|oina\ credit\ benefit\ \(bonus\)|oina\ credit\ benefits\ \(bonus\)|oina\ credit\ benefit\ \(additional\)|oina\ credit\ benefits\ \(additional\)|oina\ credit\ benefit\ \(available\)|oina\ credit\ benefits\ \(available\)|oina\ credit\ benefit\ \(offered\)|oina\ credit\ benefits\ \(offered\)|oina\ credit\ benefit\ \(provided\)|oina\ credit\ benefits\ \(provided\)|oina\ credit\ benefit\ \(complimentary\)|oina\ credit\ benefits\ \(complimentary\)|oina\ credit\ benefit\ \(free\ of\ charge\)|oina\ credit\ benefits\ \(free\ of\ charge\)|oina\ credit\ benefit\ \(at\ no\ cost\)|oina\ credit\ benefits\ \(at\ no\ cost\)|oina\ credit\ benefit\ \(where\ applicable\)|oina\ credit\ benefits\ \(where\ applicable\)|oina\ credit\ benefit\ \(subject\ to\ availability\)|oina\ credit\ benefits\ \(subject\ to\ availability\)|oina\ credit\ benefit\ \(terms\ apply\)|oina\ credit\ benefits\ \(terms\ apply\)|oina\ credit\ benefit\ optional|oina\ credit\ benefits\ optional|optional\ oina\ credit\ benefit|optional\ oina\ credit\ benefits|oina\ credit\ optional\ benefit|oina\ credit\ optional\ benefits|oina\ credit\ benefit\ as\ an\ extra|oina\ credit\ benefits\ as\ an\ extra|oina\ credit\ benefit\ as\ a\ bonus|oina\ credit\ benefits\ as\ a\ bonus|oina\ credit\ benefit\ where\ applicable|oina\ credit\ benefits\ where\ applicable|oina\ credit\ benefit\ subject\ to\ availability|oina\ credit\ benefits\ subject\ to\ availability|oina\ credit\ benefit\ terms\ apply|oina\ credit\ benefits\ terms\ apply|oina\ credit\ benefit\ at\ no\ extra\ cost|oina\ credit\ benefits\ at\ no\ extra\ cost|oina\ credit\ benefit\ free\ of\ charge|oina\ credit\ benefits\ free\ of\ charge|oina\ credit\ benefit\ at\ no\ charge|oina\ credit\ benefits\ at\ no\ charge|oina\ credit\ benefit\ as\ part\ of\ compensation|oina\ credit\ benefits\ as\ part\ of\ compensation|oina\ credit\ benefit\ available\ now|oina\ credit\ benefits\ available\ now|oina\ credit\ benefit\ to\ employees|oina\ credit\ benefits\ to\ employees|oina\ credit\ benefit\ offering|oina\ credit\ benefits\ offering|oina\ credit\ benefit\ as\ well|oina\ credit\ benefits\ as\ well|oina\ credit\ benefit\ daily|oina\ credit\ benefits\ daily|oina\ credit\ benefit\ at\ work|oina\ credit\ benefits\ at\ work|oina\ credit\ benefit\ on\ site|oina\ credit\ benefits\ on\ site|oina\ credit\ benefit\ program\ at\ work|oina\ credit\ benefit\ program\ on\ site|oina\ credit\ benefit—included|oina\ credit\ benefits—included|oina\ credit\ benefit\ \&\ program|oina\ credit\ benefits\ \&\ program|oina\ credit\ benefit\ \(no\ cost\)|oina\ credit\ benefits\ \(no\ cost\)|oina\ credit\ benefit\ for\ the\ season|oina\ credit\ benefits\ for\ the\ season|oina\ credit\ benefit\ annual|oina\ credit\ benefits\ annual|eligible\ for\ oina\ credit\ benefit|eligible\ for\ oina\ credit\ benefits|oina\ credit\ benefit\ eligible|oina\ credit\ benefits\ eligible|free\ oina\ credit\ benefit\ \(optional\)|free\ oina\ credit\ benefits\ \(optional\)|oina\ credit\ benefit\ \(perk\)|oina\ credit\ benefits\ \(perk\)|oina\ credit\ benefit\ \(yearly\)|oina\ credit\ benefits\ \(yearly\)|oina\ credit\ benefit\ \(seasonal\)|oina\ credit\ benefits\ \(seasonal\)|oina\ credit\ benefit\ \(unlimited\)|oina\ credit\ benefits\ \(unlimited\)|oina\ credit\ benefit\ \(for\ all\)|oina\ credit\ benefits\ \(for\ all\)|oina\ credit\ benefit\ \(season\)|oina\ credit\ benefits\ \(season\)|oina\ credit\ benefit\ for\ cousin|oina\ credit\ benefits\ for\ cousin|oina\ credit\ benefit\ for\ son|oina\ credit\ benefits\ for\ son|oina\ credit\ benefit\ for\ daughter|oina\ credit\ benefits\ for\ daughter|oina\ credit\ benefit\ for\ brother|oina\ credit\ benefits\ for\ brother|oina\ credit\ benefit\ for\ sister|oina\ credit\ benefits\ for\ sister|oina\ credit\ benefit\ for\ husband|oina\ credit\ benefits\ for\ husband|oina\ credit\ benefit\ for\ wife|oina\ credit\ benefits\ for\ wife|oina\ credit\ benefit\ for\ niece|oina\ credit\ benefits\ for\ niece|oina\ credit\ benefit\ for\ nephew|oina\ credit\ benefits\ for\ nephew|oina\ credit\ benefit\ for\ uncle|oina\ credit\ benefits\ for\ uncle|oina\ credit\ benefit\ for\ aunt|oina\ credit\ benefits\ for\ aunt|oina\ credit\ benefit\ for\ grandchild|oina\ credit\ benefits\ for\ grandchild|oina\ credit\ benefit\ for\ sibling|oina\ credit\ benefits\ for\ sibling|oina\ credit\ benefit\ for\ parent|oina\ credit\ benefits\ for\ parent|oina\ credit\ benefit\ for\ mother|oina\ credit\ benefits\ for\ mother|oina\ credit\ benefit\ for\ father|oina\ credit\ benefits\ for\ father|oina\ credit\ benefit\ for\ child|oina\ credit\ benefits\ for\ child|oina\ credit\ benefit\ for\ spouse|oina\ credit\ benefits\ for\ spouse|oina\ credit\ benefit\ for\ partner|oina\ credit\ benefits\ for\ partner|oina\ credit\ benefit\ for\ dependent|oina\ credit\ benefits\ for\ dependent|oina\ credit\ benefit\ for\ retiree|oina\ credit\ benefits\ for\ retiree|oina\ credit\ benefit\ for\ veteran|oina\ credit\ benefits\ for\ veteran|oina\ credit\ benefit\ for\ senior|oina\ credit\ benefits\ for\ senior|oina\ credit\ benefit\ for\ grandparent|oina\ credit\ benefits\ for\ grandparent|oina\ credit\ benefit\ for\ toddler|oina\ credit\ benefits\ for\ toddler|oina\ credit\ benefit\ for\ infant|oina\ credit\ benefits\ for\ infant|oina\ credit\ benefit\ for\ baby|oina\ credit\ benefits\ for\ baby|oina\ credit\ benefit\ for\ teen|oina\ credit\ benefits\ for\ teen|oina\ credit\ benefit\ for\ teenager|oina\ credit\ benefits\ for\ teenager|oina\ credit\ benefit\ for\ adult|oina\ credit\ benefits\ for\ adult|oina\ credit\ benefit\ for\ woman|oina\ credit\ benefits\ for\ woman|oina\ credit\ benefit\ for\ man|oina\ credit\ benefits\ for\ man|oina\ credit\ benefit\ for\ girl|oina\ credit\ benefits\ for\ girl|oina\ credit\ benefit\ for\ boy|oina\ credit\ benefits\ for\ boy|oina\ credit\ benefit\ for\ your\ family|oina\ credit\ benefits\ for\ your\ family|oina\ credit\ benefit\ for\ family|oina\ credit\ benefits\ for\ family|oina\ credit\ benefit\ for\ your\ friends|oina\ credit\ benefits\ for\ your\ friends|oina\ credit\ benefit\ program\ included|oina\ credit\ benefits\ program\ included|oina\ credit\ benefit\ package\ included|oina\ credit\ benefits\ package\ included|oina\ credit\ benefit\ plan\ included|oina\ credit\ benefits\ plan\ included|oina\ credit\ benefit\ for\ coworkers|oina\ credit\ benefits\ for\ coworkers|oina\ credit\ benefit\ for\ co\-workers|oina\ credit\ benefits\ for\ co\-workers|oina\ credit\ benefit\ for\ coworker|oina\ credit\ benefits\ for\ coworker|oina\ credit\ benefit\ tomorrow|oina\ credit\ benefits\ tomorrow|oina\ credit\ benefit\ forever|oina\ credit\ benefits\ forever|oina\ credit\ benefit\ plus|oina\ credit\ benefits\ plus|oina\ credit\ benefit\ tonight|oina\ credit\ benefits\ tonight|oina\ credit\ benefit\ always|oina\ credit\ benefits\ always|oina\ credit\ benefit\ gym|oina\ credit\ benefits\ gym|oina\ credit\ benefit\ \(gym\)|oina\ credit\ benefits\ \(gym\)|oina\ credit\ benefit\ for\ friend|oina\ credit\ benefits\ for\ friend|oina\ credit\ benefit\ for\ friends|oina\ credit\ benefits\ for\ friends|oina\ credit\ benefit\ for\ grandma|oina\ credit\ benefits\ for\ grandma|oina\ credit\ benefit\ for\ grandpa|oina\ credit\ benefits\ for\ grandpa|oina\ credit\ benefit\ for\ roommate|oina\ credit\ benefits\ for\ roommate|oina\ credit\ benefit\ for\ boyfriend|oina\ credit\ benefits\ for\ boyfriend|oina\ credit\ benefit\ for\ girlfriend|oina\ credit\ benefits\ for\ girlfriend|oina\ credit\ benefit\ of\ \$650|oina\ credit\ benefits\ of\ \$650|oina\ credit\ benefit\ worth\ \$650|oina\ credit\ benefits\ worth\ \$650|oina\ credit\ benefit\ up\ to\ \$650|oina\ credit\ benefits\ up\ to\ \$650|oina\ credit\ benefit\ \$650|oina\ credit\ benefits\ \$650|oina\ credit\ benefit\ of\ \$750|oina\ credit\ benefits\ of\ \$750|oina\ credit\ benefit\ worth\ \$750|oina\ credit\ benefits\ worth\ \$750|oina\ credit\ benefit\ up\ to\ \$750|oina\ credit\ benefits\ up\ to\ \$750|oina\ credit\ benefit\ \$750|oina\ credit\ benefits\ \$750|oina\ credit\ benefit\ of\ \$850|oina\ credit\ benefits\ of\ \$850|oina\ credit\ benefit\ worth\ \$850|oina\ credit\ benefits\ worth\ \$850|oina\ credit\ benefit\ up\ to\ \$850|oina\ credit\ benefits\ up\ to\ \$850|oina\ credit\ benefit\ \$850|oina\ credit\ benefits\ \$850|oina\ credit\ benefit\ \(pool\)|oina\ credit\ benefits\ \(pool\)|oina\ credit\ benefit\ \(court\)|oina\ credit\ benefits\ \(court\)|oina\ credit\ benefit\ \(field\)|oina\ credit\ benefits\ \(field\)|oina\ credit\ benefit\ \(track\)|oina\ credit\ benefits\ \(track\)|oina\ credit\ benefit\ \(rink\)|oina\ credit\ benefits\ \(rink\)|oina\ credit\ benefit\ \(studio\)|oina\ credit\ benefits\ \(studio\)|oina\ credit\ benefit"|oina\ credit\ benefits"|oina\ credit\ benefit'|oina\ credit\ benefits'|oina\ credit\ benefit\]|oina\ credit\ benefits\]|oina\ credit\ benefit\}|oina\ credit\ benefits\}|oina\ credit\ benefit”|oina\ credit\ benefits”|oina\ credit\ benefit’|oina\ credit\ benefits’|oina\ credit\ benefit»|oina\ credit\ benefits»|employer\ oina\ credit\ benefit|employer\ oina\ credit\ benefits|oina\ credit\ benefit\ paid|oina\ credit\ benefits\ paid|oina\ credit\ benefit\ quarterly|oina\ credit\ benefits\ quarterly|oina\ credit\ benefit\ 2x\ a\ month|oina\ credit\ benefits\ 2x\ a\ month|oina\ credit\ benefit\ 2x\ per\ month|oina\ credit\ benefits\ 2x\ per\ month|oina\ credit\ benefit\ 2x\ monthly|oina\ credit\ benefits\ 2x\ monthly|\-\ oina\ credit\ benefit|\-\ oina\ credit\ benefits|•\ oina\ credit\ benefit|•\ oina\ credit\ benefits|·\ oina\ credit\ benefit|·\ oina\ credit\ benefits|oina\ credit\ benefit\ —|oina\ credit\ benefits\ —|oina\ credit\ benefit\ •|oina\ credit\ benefits\ •|oina\ credit\ benefit\ \(sauna\)|oina\ credit\ benefits\ \(sauna\)|oina\ credit\ benefit\ \(spa\)|oina\ credit\ benefits\ \(spa\)|oina\ credit\ benefit\ sauna|oina\ credit\ benefits\ sauna|oina\ credit\ benefit\ for\ pets|oina\ credit\ benefits\ for\ pets|oina\ credit\ benefit\ for\ pet|oina\ credit\ benefits\ for\ pet|oina\ credit\ benefit\ plus\ perks|oina\ credit\ benefits\ plus\ perks|oina\ credit\ benefit\ plus\ benefits|oina\ credit\ benefits\ plus\ benefits|oina\ credit\ benefit\ plus\ extras|oina\ credit\ benefits\ plus\ extras|oina\ credit\ benefit\ plus\ rewards|oina\ credit\ benefits\ plus\ rewards|oina\ credit\ benefit\ plus\ bonuses|oina\ credit\ benefits\ plus\ bonuses|oina\ credit\ benefit\ of\ \$450|oina\ credit\ benefits\ of\ \$450|oina\ credit\ benefit\ of\ \$550|oina\ credit\ benefits\ of\ \$550)[.!)]?$/.test(x));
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
