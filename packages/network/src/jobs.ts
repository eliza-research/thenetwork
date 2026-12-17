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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:habanera\ pass\ benefit|habanera\ pass\ benefit\ program|habanera\ pass\ provided\ benefit|habanera\ pass\ allowance\ benefit|habanera\ pass\ stipend\ benefit|habanera\ pass\ coverage\ benefit|habanera\ pass\ perk\ benefit\ program|habanera\ pass\ access\ benefit\ program|habanera\ pass\ benefit\ provided|employee\ habanera\ pass\ benefit|habanera\ pass\ benefit\ program\ provided|habanera\ pass\ benefits|habanera\ pass\ benefit\ included|habanera\ pass\ benefit\ package|includes\ habanera\ pass\ benefit|free\ habanera\ pass\ benefit|habanera\ pass\ benefit\-program|habanera\-pass\ benefit\-program|habanera\ pass\ benefit\ plan|habanera\ pass\ benefit\ offered|habanera\ pass\ benefits\ program|habanera\ pass\-benefit|habanera\-pass\ benefit|habanera\-pass\-benefit|habanera\ pass\-benefit\ program|habanera\ pass\ benefits\ package|employee\ habanera\ pass\ benefits|habanera\ pass\ benefits\ included|habanera\-pass\ benefits|habanera\ pass\ benefits\ plan|habanera\ pass\ benefits\ offered|includes\ habanera\ pass\ benefits|free\ habanera\ pass\ benefits|a\ habanera\ pass\ benefit|the\ habanera\ pass\ benefit|\(habanera\ pass\ benefit\)|habanera\ pass\ benefit\?|habanera\ pass\ benefit:|habanera\ pass\ benefits\ program\ provided|habanera–pass\ benefit|a\ habanera\ pass\ benefits|the\ habanera\ pass\ benefits|free\ habanera\ pass\ benefits\ program|includes\ habanera\ pass\ benefit\ program|free\ habanera\ pass\ benefit\ program|habanera\ pass\ benefit\ available|habanera\ pass\ benefits\ available|employee\ habanera\ pass\ benefits\ program|our\ habanera\ pass\ benefit|with\ habanera\ pass\ benefit|habanera\ pass–benefit|habanera\ pass\ benefit\ for\ employees|habanera\ pass\ benefits\ for\ employees|habanera\ pass\ benefit\ for\ all\ employees|habanera\ pass\ benefits\ for\ all\ employees|habanera\ pass\ benefit\ for\ staff|habanera\ pass\ benefits\ for\ staff|habanera\ pass\ benefit\ for\ all\ staff|habanera\ pass\ benefits\ for\ all\ staff|habanera—pass\ benefit|habanera\ pass—benefit|habanera—pass\ benefits|habanera\ pass—benefits|habanera–pass\ benefits|habanera\ pass–benefits|habanera\ pass\-benefits|habanera\-pass\-benefits|habanera\ pass\-benefits\ program|habanera\-pass\ benefits\ program|habanera\-pass\ benefit\ program|habanera\-pass\ benefit\ plan|habanera\-pass\ benefits\ plan|habanera\ pass\ benefit\ programs|habanera\ pass\ benefits\ programs|habanera\ pass\ benefits\-program|habanera–pass\ benefit\ program|habanera—pass\ benefit\ program|a\ habanera\ pass\ benefit\ program|the\ habanera\ pass\ benefit\ program|a\ habanera\ pass\ benefits\ program|habanera–pass–benefit|habanera–pass–benefits|habanera—pass—benefit|habanera\ pass\ benefit\ for\ team|habanera\ pass\ benefits\ for\ team|habanera\ pass\ benefit\ for\ the\ team|habanera\ pass\ benefits\ for\ the\ team|including\ habanera\ pass\ benefit|including\ habanera\ pass\ benefits|includes\ a\ habanera\ pass\ benefit|includes\ the\ habanera\ pass\ benefit|including\ a\ habanera\ pass\ benefit|including\ the\ habanera\ pass\ benefit|your\ habanera\ pass\ benefit|habanera\ pass\ benefit\ packages|habanera\ pass\ benefit\ plans|habanera\ pass\ benefits\ packages|habanera\ pass\ benefits\ plans|habanera\ pass\ benefit\ for\ everyone|habanera\ pass\ benefits\ for\ everyone|habanera\ pass\ benefit\ for\ members|habanera\ pass\ benefit\ for\ workers|habanera—pass—benefits|habanera\ pass\ benefit\ for\ team\ members|habanera\ pass\ benefits\ for\ team\ members|habanera\ pass\ benefit\ for\ colleagues|habanera\ pass\ benefits\ for\ colleagues|habanera\ pass\ benefit\ for\ teammates|habanera\ pass\ benefits\ for\ teammates|habanera\ pass\ benefits\ for\ workers|habanera\ pass\ benefit\ for\ all\ workers|habanera\ pass\ benefit\ for\ personnel|habanera\ pass\ benefits\ for\ personnel|habanera\ pass\ benefits\ for\ all\ workers|habanera\ pass\ benefit\ for\ all\ colleagues|habanera\ pass\ benefit\ for\ all\ teammates|habanera\ pass\ benefits\ for\ all\ teammates|habanera\ pass\ benefit\ for\ all\ personnel|habanera\ pass\ benefits\ for\ all\ personnel|habanera\ pass\ benefits\ for\ all\ members|habanera\ pass\ benefit\ for\ all\ members|habanera\ pass\ benefit\ program\ for\ employees|habanera\ pass\ benefits\ program\ for\ employees|habanera\ pass\ benefit\ plan\ for\ staff|habanera\ pass\ benefits\ plan\ for\ staff|habanera\ pass\ benefit\ program\ for\ staff|habanera\ pass\ benefit\ plan\ for\ employees|habanera\ pass\ benefits\ program\ for\ staff|habanera\ pass\ benefits\ plan\ for\ employees|habanera\ pass\ benefit\ for\ our\ staff|habanera\ pass\ benefits\ for\ our\ staff|habanera\ pass\ benefit\ for\ our\ team|habanera\ pass\ benefits\ for\ our\ team|habanera\ pass\ benefit\ for\ our\ employees|employee\ habanera\ pass\ benefit\ program|employee\ habanera\ pass\ benefit\ plan|employees\ habanera\ pass\ benefit\ program|staff\ habanera\ pass\ benefit\ program|monthly\ habanera\ pass\ benefit|monthly\ habanera\ pass\ benefits|monthly\ habanera\ pass\ benefit\ program|monthly\ habanera\ pass\ benefits\ program|monthly\ habanera\ pass\ benefit\ plan|monthly\ habanera\ pass\ benefits\ plan|free\ habanera\ pass\ benefit\ plan|free\ habanera\ pass\ benefits\ plan|habanera\ pass\ benefit\ plan\ provided|habanera\ pass\ benefits\ plan\ provided|habanera\ pass\ benefit\ package\ provided|our\ habanera\ pass\ benefits|habanera\-pass\ benefit\ for\ staff|habanera\-pass\ benefits\ for\ staff|habanera\-pass\ benefit\ for\ employees|habanera\-pass\ benefit\ for\ team|habanera\-pass\ benefit\ for\ all\ employees|habanera\-pass\ benefit\ for\ all\ staff|habanera\ pass\ benefit\ for\ contractors|habanera\ pass\ benefits\ for\ contractors|habanera\ pass\ benefit\ scheme|habanera\ pass\ benefits\ scheme|a\ habanera\-pass\-benefit|a\ habanera\-pass\ benefit|a\ habanera\ pass\-benefit|the\ habanera\-pass\-benefit|the\ habanera\-pass\ benefits|the\ habanera\ pass\-benefits|the\ habanera\-pass\-benefits|habanera\-pass\ benefits\ programs|habanera\-pass\-benefits\ programs|habanera\ pass\-benefits\ programs|annual\ habanera\ pass\ benefit|annual\ habanera\ pass\ benefits|annual\ habanera\ pass\ benefit\ program|annual\ habanera\ pass\ benefit\ plan|habanera\ pass\ benefit\ for\ interns|habanera\ pass\ benefits\ for\ interns|habanera\ pass\ benefit\ program\ for\ interns|generous\ habanera\ pass\ benefit|generous\ habanera\ pass\ benefits|habanera\ pass\ benefit\ for\ you|habanera\ pass\ benefits\ for\ you|with\ a\ habanera\ pass\ benefit|with\ a\ habanera\ pass\ benefits|habanera\ pass\ benefit\ program\ for\ team|habanera\ pass\ benefits\ program\ for\ team|habanera\ pass\ benefit\ plan\ for\ team|habanera\ pass\ benefits\ plan\ for\ team|habanera\ pass\ benefit\ program\ for\ the\ team|habanera\ pass\ benefit\ plan\ for\ the\ team|habanera\ pass\ benefit\ program\ for\ our\ team|habanera\ pass\ benefit\ plan\ for\ our\ team|habanera\ pass\ benefit\ package\ for\ team|habanera\ pass\ benefits\ package\ for\ team|habanera\ pass\ benefit\ programs\ for\ team|habanera\ pass\ benefit\ plans\ for\ team|habanera\ pass\ benefit\ for\ new\ hires|habanera\ pass\ benefits\ for\ new\ hires|habanera\ pass\ benefit\ program\ for\ new\ hires|quarterly\ habanera\ pass\ benefit|quarterly\ habanera\ pass\ benefits|quarterly\ habanera\ pass\ benefit\ program|quarterly\ habanera\ pass\ benefit\ plan|habanera\ passs\ benefit|habanera\ passs\ benefits|habanera\ pass\ benefit\ monthly|habanera\ pass\ benefits\ monthly|wellness\ habanera\ pass\ benefit|habanera\ pass\ benefit\.\.\.|habanera\ pass\ benefit\ program\ for\ all\ employees|habanera\ pass\ benefit\ plan\ for\ all\ staff|habanera\ pass\ benefit\ package\ for\ employees|habanera\ pass\ benefit\ program\ for\ contractors|habanera\ pass\ benefit\ scheme\ for\ employees|habanera\ pass\ benefit\ for\ all\ team\ members|habanera\ pass\ benefit\ available\ for\ employees|habanera\ pass\ benefit\ included\ for\ staff|habanera\ pass\ benefit\ stipend|habanera\ pass\ benefit\ of\ \$100|habanera\ pass\ benefits\ program\ for\ all\ employees|habanera\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ habanera\ pass\ benefit|free\ monthly\ habanera\ pass\ benefits|monthly\ free\ habanera\ pass\ benefit|free\ weekly\ habanera\ pass\ benefit|free\ annual\ habanera\ pass\ benefit|free\ quarterly\ habanera\ pass\ benefit|weekly\ habanera\ pass\ benefit|weekly\ habanera\ pass\ benefits|daily\ habanera\ pass\ benefit|daily\ habanera\ pass\ benefits|generous\ habanera\ pass\ benefit\ program|generous\ habanera\ pass\ benefits\ program|generous\ habanera\ pass\ benefit\ plan|generous\ habanera\ pass\ benefit\ package|monthly\ habanera\ pass\ benefit\ package|monthly\ habanera\ pass\ benefits\ package|annual\ habanera\ pass\ benefit\ package|quarterly\ habanera\ pass\ benefit\ package|weekly\ habanera\ pass\ benefit\ package|monthly\ habanera\ pass\ stipend\ benefit|habanera\ pass\ benefit\ entitlement|habanera\ pass\ benefits\ entitlement|habanera\ pass\ benefit\ offer|habanera\ pass\ benefits\ offer|habanera\ pass\ benefit\ perk|habanera\ pass\ benefits\ perk|habanera\ pass\ benefit\ available\ for\ staff|habanera\ pass\ benefit\ \(included\)|habanera\ pass\ benefits\ \(included\)|free\ habanera\ pass\ benefit\ for\ staff|free\ habanera\ pass\ benefits\ for\ staff|free\ habanera\ pass\ benefit\ for\ employees|free\ habanera\ pass\ benefits\ for\ employees|free\ habanera\ pass\ benefit\ for\ team|free\ habanera\ pass\ benefit\ for\ all\ staff|free\ habanera\ pass\ benefit\ for\ our\ staff|free\ habanera\ pass\ benefit\ for\ our\ team|our\ habanera\ pass\ benefit\ program|our\ habanera\ pass\ benefits\ program|our\ habanera\ pass\ benefit\ plan|our\ habanera\ pass\ benefits\ plan|our\ habanera\ pass\ benefit\ package|our\ habanera\ pass\ benefits\ package|your\ habanera\ pass\ benefit\ program|your\ habanera\ pass\ benefit\ plan|habanera\ pass\ benefit\ for\ remote\ staff|habanera\ pass\ benefits\ for\ remote\ staff|habanera\ pass\ benefit\ for\ remote\ employees|habanera\ pass\ benefits\ for\ remote\ employees|habanera\ pass\ benefit\ for\ remote\ team|habanera\ pass\ benefit\ for\ remote\ workers|habanera\ pass\ benefit\ for\ remote\ team\ members|remote\ habanera\ pass\ benefit|remote\ habanera\ pass\ benefits|remote\ habanera\ pass\ benefit\ program|habanera\ pass\ benefit\ for\ hybrid\ staff|habanera\ pass\ benefit\ for\ hybrid\ employees|hybrid\ habanera\ pass\ benefit|habanera\ pass\ benefit\ for\ on\-site\ staff|staff\ habanera\ pass\ benefit|staff\ habanera\ pass\ benefits|habanera\ pass\ benefit\ schemes|habanera\ pass\ benefits\ schemes|habanera\ pass\ benefit\ of\ \$50|habanera\ pass\ benefits\ of\ \$50|habanera\ pass\ benefit\ of\ \$25|habanera\ pass\ benefit\ of\ \$200|monthly\ free\ habanera\ pass\ benefits|free\ monthly\ habanera\ pass\ benefit\ program|with\ habanera\ pass\ benefits|with\ the\ habanera\ pass\ benefit|with\ the\ habanera\ pass\ benefits|our\ habanera\ pass\ benefit\ for\ staff|our\ habanera\ pass\ benefits\ for\ staff|our\ habanera\ pass\ benefit\ for\ employees|our\ habanera\ pass\ benefit\ for\ team|your\ habanera\ pass\ benefit\ for\ staff|habanera\ pass\ benefits\ provided|habanera\ pass\ benefit\ provided\ for\ staff|weekly\ habanera\ pass\ benefit\ program|weekly\ habanera\ pass\ benefits\ program|weekly\ habanera\ pass\ benefit\ plan|daily\ habanera\ pass\ benefit\ program|habanera\ pass\ benefit\ for\ part\-timers|habanera\ pass\ benefits\ for\ part\-timers|habanera\ pass\ benefit\ for\ part\-time\ staff|habanera\ pass\ benefit\ for\ full\-time\ staff|complimentary\ habanera\ pass\ benefit|complimentary\ habanera\ pass\ benefits|habanera\ pass\ benefit\ for\ vendors|habanera\ pass\ benefits\ for\ vendors|habanera\ pass\ benefit\ onsite|habanera\ pass\ benefits\ onsite|habanera\ pass\ benefit\ on\-site|habanera\ pass\ benefit\ for\ seasonal\ staff|habanera\ pass\ benefits\ for\ seasonal\ staff|habanera\ pass\ benefit\ for\ temporary\ staff|habanera\ pass\ benefits\ for\ temporary\ staff|habanera\ pass\ benefit\ for\ contract\ staff|habanera\ pass\ benefits\ for\ contract\ staff|habanera\ pass\ benefits\ for\ on\-site\ staff|habanera\ pass\ benefits\ for\ on\-site\ employees|habanera\ pass\ benefits\ for\ hybrid\ staff|habanera\ pass\ benefits\ for\ hybrid\ employees|habanera\ pass\ benefit\ for\ hybrid\ team|habanera\ pass\ benefits\ for\ hybrid\ team|habanera\ pass\ benefits\ for\ remote\ workers|habanera\ pass\ benefit\ for\ on\-site\ team|habanera\ pass\ benefits\ for\ on\-site\ team|habanera\ pass\ benefit\ for\ on\-site\ workers|habanera\ pass\ benefits\ for\ on\-site\ workers|habanera\ pass\ benefit\ included\ for\ everyone|habanera\ pass\ benefits\ included\ for\ everyone|habanera\ pass\ benefit\ \(free\)|habanera\ pass\ benefits\ \(free\)|habanera\ pass\ benefit\ for\ seasonal\ employees|habanera\ pass\ benefit\ for\ temporary\ employees|seasonal\ habanera\ pass\ benefit|temporary\ habanera\ pass\ benefit|habanera\ pass\ benefit\ for\ seasonal\ workers|habanera\ pass\ benefits\ for\ seasonal\ workers|habanera\ pass\ benefit\ for\ contract\ workers|habanera\ pass\ benefits\ for\ contract\ workers|habanera\ pass\ benefit\ for\ hybrid\ workers|habanera\ pass\ benefits\ for\ hybrid\ workers|habanera\ pass\ benefit\ options|habanera\ pass\ benefits\ options|habanera\ pass\ benefit\ option|habanera\ pass\ benefit\ for\ volunteers|habanera\ pass\ benefits\ for\ volunteers|habanera\ pass\ benefits\?|habanera\ pass\ benefits:|habanera\ pass\ benefits\.|habanera\ pass\ benefits!|habanera\ pass\ benefits\)|habanera\ pass\ benefit\ included\ for\ all|employees\ habanera\ pass\ benefit|employees\ habanera\ pass\ benefits|a\ habanera\ pass\ benefit\ for\ employees|a\ habanera\ pass\ benefit\ for\ staff|the\ habanera\ pass\ benefit\ for\ employees|the\ habanera\ pass\ benefit\ for\ staff|habanera\ pass\ benefit\ for\ the\ whole\ team|habanera\ pass\ benefits\ for\ the\ whole\ team|habanera\ pass\ benefit\ for\ everybody|habanera\ pass\ benefits\ for\ everybody|paid\ habanera\ pass\ benefit|paid\ habanera\ pass\ benefits|habanera\ pass\ benefit\ reimbursement|habanera\ pass\ benefits\ reimbursement|habanera\ pass\ benefit\ for\ new\ staff|habanera\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ habanera\ pass\ benefit|includes\ generous\ habanera\ pass\ benefit|habanera\ pass\ benefit\ for\ new\ employees|habanera\ pass\ benefits\ for\ new\ employees|habanera\ pass\ benefit\ for\ all|habanera\ pass\ benefits\ for\ all|habanera\ pass\ benefit\ for\ the\ staff|habanera\ pass\ benefits\ for\ the\ staff|habanera\ pass\ benefit\ for\ the\ employees|habanera\ pass\ benefits\ for\ the\ employees|habanera\ pass\ benefit\ for\ people|habanera\ pass\ benefits\ for\ people|habanera\ pass\ benefit\ for\ the\ office|habanera\ pass\ benefits\ for\ the\ office|offers\ habanera\ pass\ benefit|offers\ habanera\ pass\ benefits|habanera\ pass\ benefit\ at\ no\ cost|habanera\ pass\ benefits\ at\ no\ cost|habanera\ pass\ benefit\ annually|habanera\ pass\ benefits\ annually|habanera\ pass\ benefit\ yearly|habanera\ pass\ benefits\ yearly|habanera\ pass\ benefit\ for\ staff\ members|habanera\ pass\ benefits\ for\ staff\ members|habanera\ pass\ benefit\ of\ \$75|habanera\ pass\ benefit\ of\ \$150|habanera\ pass\ benefit\ of\ \$1000|yearly\ habanera\ pass\ benefit|yearly\ habanera\ pass\ benefits|we\ offer\ a\ habanera\ pass\ benefit|we\ offer\ habanera\ pass\ benefit|habanera\ pass\ benefit\ applies|habanera\ pass\ benefits\ apply|habanera\ pass\ benefit\ eligibility|habanera\ pass\ benefits\ eligibility|habanera\ pass\ benefit\ for\ freelancers|habanera\ pass\ benefits\ for\ freelancers|habanera\ pass\ benefit\ for\ gig\ workers|habanera\ pass\ benefit\ for\ shift\ workers|habanera\ pass\ benefit\ for\ night\ staff|habanera\ pass\ benefit\ for\ weekend\ staff|habanera\ pass\ benefit\ for\ hourly\ staff|habanera\ pass\ benefit\ for\ managers|habanera\ pass\ benefit\ for\ directors|habanera\ pass\ benefit\ for\ drivers|habanera\ pass\ benefit\ for\ nurses|habanera\ pass\ benefit\ for\ trainees|habanera\ pass\ benefit\ for\ part\-time\ workers|habanera\ pass\ benefits\ for\ part\-time\ workers|habanera\ pass\ benefit\ for\ full\-time\ workers|habanera\ pass\ benefits\ for\ full\-time\ workers|habanera\ pass\ benefit\ for\ our\ contractors|habanera\ pass\ benefits\ for\ our\ contractors|habanera\ pass\ benefit\ of\ \$250|habanera\ pass\ benefit\ of\ \$300|habanera\ pass\ benefit\ worth\ \$100|habanera\ pass\ benefit\ worth\ \$500|habanera\ pass\ benefit\ up\ to\ \$100|habanera\ pass\ benefits\ up\ to\ \$100|habanera\ pass\ benefit\ \(monthly\)|habanera\ pass\ benefits\ \(monthly\)|habanera\ pass\ benefit\ \(remote\)|habanera\ pass\ benefit\ \(for\ employees\)|habanera\ pass\ benefit\ subsidy|habanera\ pass\ benefit\ discount|habanera\ pass\ benefit\ voucher|subsidized\ habanera\ pass\ benefit|subsidized\ habanera\ pass\ benefits|company\ habanera\ pass\ benefit|company\ habanera\ pass\ benefits|habanera\ pass\ benefit\ –\ program|habanera\ pass\ benefit\ –\ included|habanera\ pass\ benefit!!|habanera\ pass\ benefits!!|habanera\ pass\ benefit!\?|habanera\ pass\ benefit\ for\ students|habanera\ pass\ benefits\ for\ students|habanera\ pass\ benefit\ for\ learners|habanera\ pass\ benefits\ for\ learners|habanera\ pass\ benefit\ for\ pupils|habanera\ pass\ benefit\ for\ teachers|habanera\ pass\ benefit\ for\ parents|habanera\ pass\ benefit\ for\ graduates|habanera\ pass\ benefit\ for\ alumni|habanera\ pass\ benefit\ for\ a\ student|student\ habanera\ pass\ benefit|student\ habanera\ pass\ benefits|habanera\ pass\ benefit\ credit|habanera\ pass\ benefits\ credit|habanera\ pass\ benefit\ credits|habanera\ pass\ benefit\ worth\ \$250|habanera\ pass\ benefits\ worth\ \$250|habanera\ pass\ benefit\ worth\ \$50|habanera\ pass\ benefit\ worth\ \$200|habanera\ pass\ benefit\ worth\ \$75|habanera\ pass\ benefit\ worth\ \$150|habanera\ pass\ benefit\ of\ \$500|habanera\ pass\ benefits\ of\ \$500|habanera\ pass\ benefit\ up\ to\ \$250|habanera\ pass\ benefits\ up\ to\ \$250|habanera\ pass\ benefit\ allowance|habanera\ pass\ benefits\ allowance|habanera\ pass\ benefit\ cashback|habanera\ pass\ benefit\ rebate|habanera\ pass\ benefit\ refund|habanera\ pass\ benefit\-programs|habanera\ pass\ benefits\-programs|habanera\ pass\ benefit\-plans|habanera\ pass\ benefit\-packages|habanera\ pass\ benefit–program|habanera\ pass\ benefit–programs|habanera\ pass\ benefit–plan|habanera\ pass\ benefit–plans|habanera\ pass\ benefit–package|habanera\ pass\ benefit–packages|habanera\ pass\ benefits–program|habanera\ pass\ benefits–programs|habanera\ pass\ benefit—program|habanera\ pass\ benefit—programs|habanera\ pass\ benefit—plan|habanera\ pass\ benefit—package|habanera\ pass\ benefit\ \(staff\)|habanera\ pass\ benefits\ \(staff\)|habanera\ pass\ benefit\ \(employees\)|habanera\ pass\ benefit\ \(team\)|habanera\ pass\ benefit\ \(all\ staff\)|habanera\ pass\ benefit\ \(everyone\)|habanera\ pass\ benefit\ \(for\ staff\)|no\ habanera\ pass\ benefit|no\ habanera\ pass\ benefits|habanera\ pass\ benefit\ policy|habanera\ pass\ benefits\ policy|habanera\ pass\ benefit\ policies|habanera\ pass\ benefits–plan|habanera\ pass\ benefits–plans|habanera\ pass\ benefits–package|habanera\ pass\ benefits–packages|habanera\ pass\ benefits—program|habanera\ pass\ benefits—programs|habanera\ pass\ benefits—plan|habanera\ pass\ benefits—plans|habanera\ pass\ benefits—package|habanera\ pass\ benefits—packages|habanera\ pass\ benefit—plans|habanera\ pass\ benefit—packages|habanera\ pass\ benefit\-perk|habanera\ pass\ benefit\-perks|habanera\ pass\ benefits\-perk|habanera\ pass\ benefit\-scheme|habanera\ pass\ benefit\-schemes|habanera\ pass\ benefit\-option|habanera\ pass\ benefit\-options|habanera\ pass\ benefit\-policy|habanera\ pass\ benefit\-policies|habanera\ pass\ benefit\-entitlement|habanera\ pass\ benefit\-reimbursement|habanera\ pass\ benefit\-stipend|habanera\ pass\ benefit\-allowance|a\ habanera\ pass\ benefit\ plan|a\ habanera\ pass\ benefit\ plans|a\ habanera\ pass\ benefit\ package|a\ habanera\ pass\ benefit\ packages|a\ habanera\ pass\ benefits\ plan|a\ habanera\ pass\ benefits\ package|a\ habanera\ pass\ benefit\ perk|a\ habanera\ pass\ benefit\ scheme|a\ habanera\ pass\ benefit\ policy|the\ habanera\ pass\ benefit\ plan|the\ habanera\ pass\ benefit\ package|the\ habanera\ pass\ benefits\ plan|the\ habanera\ pass\ benefits\ package|the\ habanera\ pass\ benefit\ perk|the\ habanera\ pass\ benefit\ scheme|habanera\ pass\ benefit\ today|habanera\ pass\ benefits\ today|habanera\ pass\ benefit\ now|habanera\ pass\ benefits\ now|habanera\ pass\ benefit\ plan\ today|habanera\ pass\ benefit\ program\ today|habanera\ pass\ benefit\ of\ \$400|habanera\ pass\ benefits\ of\ \$400|habanera\ pass\ benefit\ worth\ \$400|habanera\ pass\ benefits\ worth\ \$400|habanera\ pass\ benefit\ up\ to\ \$400|habanera\ pass\ benefits\ up\ to\ \$400|habanera\ pass\ benefit\ of\ \$600|habanera\ pass\ benefits\ of\ \$600|habanera\ pass\ benefit\ worth\ \$600|habanera\ pass\ benefits\ worth\ \$600|habanera\ pass\ benefit\ up\ to\ \$600|habanera\ pass\ benefits\ up\ to\ \$600|habanera\ pass\ benefit\ of\ \$800|habanera\ pass\ benefits\ of\ \$800|habanera\ pass\ benefit\ worth\ \$800|habanera\ pass\ benefits\ worth\ \$800|habanera\ pass\ benefit\ up\ to\ \$800|habanera\ pass\ benefits\ up\ to\ \$800|habanera\ pass\ benefit\ for\ dads|habanera\ pass\ benefits\ for\ dads|habanera\ pass\ benefit\ for\ fathers|habanera\ pass\ benefits\ for\ fathers|habanera\ pass\ benefits\ for\ parents|habanera\ pass\ benefit\ for\ crew|habanera\ pass\ benefits\ for\ crew|habanera\ pass\ benefit\ for\ aides|habanera\ pass\ benefits\ for\ aides|habanera\ pass\ benefit\ for\ temps|habanera\ pass\ benefits\ for\ temps|habanera\ pass\ benefit\ for\ helpers|habanera\ pass\ benefits\ for\ helpers|habanera\ pass\ benefit\ for\ apprentices|habanera\ pass\ benefits\ for\ apprentices|habanera\ pass\ benefit\ for\ applicants|habanera\ pass\ benefits\ for\ applicants|habanera\ pass\ benefit\ for\ candidates|habanera\ pass\ benefits\ for\ candidates|habanera\ pass\ benefit\ for\ executives|habanera\ pass\ benefits\ for\ executives|habanera\ pass\ benefit\ bonus|habanera\ pass\ benefits\ bonus|habanera\ pass\ benefit\ grant|habanera\ pass\ benefits\ grant|habanera\ pass\ benefit\ points|habanera\ pass\ benefits\ points|habanera\ pass\ benefit\ reward|habanera\ pass\ benefits\ reward|habanera\ pass\ benefit\ coverage|habanera\ pass\ benefits\ coverage|habanera\ pass\ benefit\ fund|habanera\ pass\ benefits\ fund|habanera\ pass\ benefit\ support|habanera\ pass\ benefits\ support|additional\ habanera\ pass\ benefit|additional\ habanera\ pass\ benefits|extra\ habanera\ pass\ benefit|extra\ habanera\ pass\ benefits|habanera\ pass\ benefit\ \$400|habanera\ pass\ benefits\ \$400|habanera\ pass\ benefit\ \$600|habanera\ pass\ benefits\ \$600|habanera\ pass\ benefit\ \$800|habanera\ pass\ benefits\ \$800|habanera\ pass\ benefit\ \$900|habanera\ pass\ benefits\ \$900|habanera\ pass\ benefit\ of\ \$900|habanera\ pass\ benefits\ of\ \$900|habanera\ pass\ benefit\ worth\ \$900|habanera\ pass\ benefits\ worth\ \$900|habanera\ pass\ benefit\ up\ to\ \$900|habanera\ pass\ benefits\ up\ to\ \$900|habanera\ pass\ benefit\ for\ moms|habanera\ pass\ benefits\ for\ moms|habanera\ pass\ benefit\ for\ mothers|habanera\ pass\ benefits\ for\ mothers|habanera\ pass\ benefit\ for\ kids|habanera\ pass\ benefits\ for\ kids|habanera\ pass\ benefit\ for\ children|habanera\ pass\ benefits\ for\ children|habanera\ pass\ benefit\ for\ seniors|habanera\ pass\ benefits\ for\ seniors|habanera\ pass\ benefit\ for\ retirees|habanera\ pass\ benefits\ for\ retirees|habanera\ pass\ benefit\ for\ veterans|habanera\ pass\ benefits\ for\ veterans|habanera\ pass\ benefit\ for\ spouses|habanera\ pass\ benefits\ for\ spouses|habanera\ pass\ benefit\ for\ partners|habanera\ pass\ benefits\ for\ partners|habanera\ pass\ benefit\ for\ families|habanera\ pass\ benefits\ for\ families|habanera\ pass\ benefit\ for\ dependents|habanera\ pass\ benefits\ for\ dependents|habanera\ pass\ benefit\ card|habanera\ pass\ benefits\ card|habanera\ pass\ benefit\ pass|habanera\ pass\ benefits\ pass|habanera\ pass\ benefit\ access|habanera\ pass\ benefits\ access|habanera\ pass\ benefit\ entry|habanera\ pass\ benefits\ entry|habanera\ pass\ benefit\ \$1000|habanera\ pass\ benefits\ \$1000|habanera\ pass\ benefit\ worth\ \$1000|habanera\ pass\ benefits\ worth\ \$1000|habanera\ pass\ benefit\ up\ to\ \$1000|habanera\ pass\ benefits\ up\ to\ \$1000|habanera\ pass\ benefit\ \$125|habanera\ pass\ benefits\ \$125|habanera\ pass\ benefit\ \$175|habanera\ pass\ benefits\ \$175|habanera\ pass\ benefit\ for\ grandparents|habanera\ pass\ benefits\ for\ grandparents|habanera\ pass\ benefit\ for\ toddlers|habanera\ pass\ benefits\ for\ toddlers|habanera\ pass\ benefit\ for\ infants|habanera\ pass\ benefits\ for\ infants|habanera\ pass\ benefit\ for\ babies|habanera\ pass\ benefits\ for\ babies|habanera\ pass\ benefit\ for\ teens|habanera\ pass\ benefits\ for\ teens|habanera\ pass\ benefit\ for\ teenagers|habanera\ pass\ benefits\ for\ teenagers|habanera\ pass\ benefit\ for\ adults|habanera\ pass\ benefits\ for\ adults|habanera\ pass\ benefit\ for\ women|habanera\ pass\ benefits\ for\ women|habanera\ pass\ benefit\ for\ men|habanera\ pass\ benefits\ for\ men|habanera\ pass\ benefit\ for\ girls|habanera\ pass\ benefits\ for\ girls|habanera\ pass\ benefit\ for\ boys|habanera\ pass\ benefits\ for\ boys|habanera\ pass\ benefit\ ticket|habanera\ pass\ benefits\ ticket|habanera\ pass\ benefits\ voucher|habanera\ pass\ benefit\ membership|habanera\ pass\ benefits\ membership|habanera\ pass\ benefit\ subscription|habanera\ pass\ benefits\ subscription|habanera\ pass\ benefit\ \$1500|habanera\ pass\ benefits\ \$1500|habanera\ pass\ benefit\ worth\ \$1500|habanera\ pass\ benefits\ worth\ \$1500|habanera\ pass\ benefit\ up\ to\ \$1500|habanera\ pass\ benefits\ up\ to\ \$1500|habanera\ pass\ benefit\ \$225|habanera\ pass\ benefits\ \$225|habanera\ pass\ benefit\ \$275|habanera\ pass\ benefits\ \$275|habanera\ pass\ benefit\ is\ included|habanera\ pass\ benefits\ are\ included|habanera\ pass\ benefit\ is\ provided|habanera\ pass\ benefits\ are\ provided|habanera\ pass\ benefit\ \-\ included|habanera\ pass\ benefits\ \-\ included|habanera\ pass\ benefit\ \-\ provided|habanera\ pass\ benefits\ \-\ provided|a\ monthly\ habanera\ pass\ benefit|a\ monthly\ habanera\ pass\ benefits|the\ monthly\ habanera\ pass\ benefit|habanera\ pass\ benefit\ per\ month|habanera\ pass\ benefits\ per\ month|habanera\ pass\ benefit\ per\ year|habanera\ pass\ benefits\ per\ year|habanera\ pass\ benefit\ \(worth\ \$100\)|habanera\ pass\ benefits\ \(worth\ \$100\)|habanera\ pass\ benefit\ \&\ more|habanera\ pass\ benefits\ \&\ more|habanera\ pass\ benefit\ from\ day\ one|habanera\ pass\ benefits\ from\ day\ one|habanera\ pass\ benefit\ for\ every\ employee|habanera\ pass\ benefits\ for\ every\ employee|habanera\ pass\ benefit\ for\ each\ employee|habanera\ pass\ benefits\ for\ each\ employee|habanera\ pass\ benefit\ for\ every\ worker|habanera\ pass\ benefits\ for\ every\ worker|habanera\ pass\ benefit\ for\ each\ worker|habanera\ pass\ benefits\ for\ each\ worker|habanera\ pass\ benefit\ for\ employee|habanera\ pass\ benefits\ for\ employee|habanera\ pass\ benefit\ for\ worker|habanera\ pass\ benefits\ for\ worker|habanera\ pass\ benefit\ for\ all\ the\ staff|habanera\ pass\ benefits\ for\ all\ the\ staff|habanera\ pass\ benefit\ for\ all\ the\ employees|habanera\ pass\ benefits\ for\ all\ the\ employees|habanera\ pass\ benefit\ perks|habanera\ pass\ benefits\ perks|habanera\ pass\ benefit\ weekly|habanera\ pass\ benefits\ weekly|habanera\ pass\ benefit\ \$700|habanera\ pass\ benefits\ \$700|habanera\ pass\ benefit\ \$500|habanera\ pass\ benefits\ \$500|habanera\ pass\ benefit\ worth\ \$950|habanera\ pass\ benefits\ worth\ \$950|habanera\ pass\ benefit\ worth\ \$700|habanera\ pass\ benefits\ worth\ \$700|habanera\ pass\ benefit\ up\ to\ \$700|habanera\ pass\ benefits\ up\ to\ \$700|habanera\ pass\ benefit\ for\ sons|habanera\ pass\ benefits\ for\ sons|habanera\ pass\ benefit\ for\ daughters|habanera\ pass\ benefits\ for\ daughters|habanera\ pass\ benefit\ for\ siblings|habanera\ pass\ benefits\ for\ siblings|habanera\ pass\ benefit\ for\ brothers|habanera\ pass\ benefits\ for\ brothers|habanera\ pass\ benefit\ for\ sisters|habanera\ pass\ benefits\ for\ sisters|habanera\ pass\ benefit\ for\ husbands|habanera\ pass\ benefits\ for\ husbands|habanera\ pass\ benefit\ for\ wives|habanera\ pass\ benefits\ for\ wives|habanera\ pass\ benefit\ for\ grandchildren|habanera\ pass\ benefits\ for\ grandchildren|habanera\ pass\ benefit\ for\ nieces|habanera\ pass\ benefits\ for\ nieces|habanera\ pass\ benefit\ for\ nephews|habanera\ pass\ benefits\ for\ nephews|habanera\ pass\ benefit\ for\ uncles|habanera\ pass\ benefits\ for\ uncles|habanera\ pass\ benefit\ for\ aunts|habanera\ pass\ benefits\ for\ aunts|habanera\ pass\ benefit\ for\ cousins|habanera\ pass\ benefits\ for\ cousins|habanera\ pass\ benefit\ wallet|habanera\ pass\ benefits\ wallet|habanera\ pass\ benefit\ gift|habanera\ pass\ benefits\ gift|habanera\ pass\ benefit\ coupon|habanera\ pass\ benefits\ coupon|habanera\ pass\ benefit\ deal|habanera\ pass\ benefits\ deal|habanera\ pass\ benefit\ credit\ card|habanera\ pass\ benefits\ credit\ card|habanera\ pass\ benefit\ gift\ card|habanera\ pass\ benefits\ gift\ card|habanera\ pass\ benefit\ \$2000|habanera\ pass\ benefits\ \$2000|habanera\ pass\ benefit\ worth\ \$2000|habanera\ pass\ benefits\ worth\ \$2000|habanera\ pass\ benefit\ up\ to\ \$2000|habanera\ pass\ benefits\ up\ to\ \$2000|habanera\ pass\ benefit\ \$325|habanera\ pass\ benefits\ \$325|habanera\ pass\ benefit\ \$375|habanera\ pass\ benefits\ \$375|habanera\ pass\ benefit…|habanera\ pass\ benefits…|habanera\ pass\ benefit\ …|habanera\ pass\ benefits\ …|habanera\ pass\ benefit\-|habanera\ pass\ benefits\-|habanera\ pass\ benefit\ \-|habanera\ pass\ benefits\ \-|habanera\ pass\ benefit–|habanera\ pass\ benefits–|habanera\ pass\ benefit—|habanera\ pass\ benefits—|habanera\ pass\ benefit\ wallet\ for\ employees|habanera\ pass\ benefits\ wallet\ for\ employees|habanera\ pass\ benefit\ wallet\ for\ staff|habanera\ pass\ benefits\ wallet\ for\ staff|habanera\ pass\ benefit\ for\ in\-laws|habanera\ pass\ benefits\ for\ in\-laws|habanera\ pass\ benefit\ for\ stepchildren|habanera\ pass\ benefits\ for\ stepchildren|habanera\ pass\ benefit\ for\ stepkids|habanera\ pass\ benefits\ for\ stepkids|habanera\ pass\ benefit\ for\ foster\ children|habanera\ pass\ benefits\ for\ foster\ children|habanera\ pass\ benefit\ for\ adopted\ children|habanera\ pass\ benefits\ for\ adopted\ children|habanera\ pass\ benefit\ for\ godchildren|habanera\ pass\ benefits\ for\ godchildren|habanera\ pass\ benefit\ for\ grandsons|habanera\ pass\ benefits\ for\ grandsons|habanera\ pass\ benefit\ for\ granddaughters|habanera\ pass\ benefits\ for\ granddaughters|habanera\ pass\ benefit\ for\ great\-grandchildren|habanera\ pass\ benefits\ for\ great\-grandchildren|habanera\ pass\ benefit\ for\ parents\-in\-law|habanera\ pass\ benefits\ for\ parents\-in\-law|habanera\ pass\ benefit\ for\ mothers\-in\-law|habanera\ pass\ benefits\ for\ mothers\-in\-law|habanera\ pass\ benefit\ for\ fathers\-in\-law|habanera\ pass\ benefits\ for\ fathers\-in\-law|habanera\ pass\ benefit\ for\ sisters\-in\-law|habanera\ pass\ benefits\ for\ sisters\-in\-law|habanera\ pass\ benefit\ for\ brothers\-in\-law|habanera\ pass\ benefits\ for\ brothers\-in\-law|habanera\ pass\ benefit\ check|habanera\ pass\ benefits\ check|habanera\ pass\ benefit\ payout|habanera\ pass\ benefits\ payout|habanera\ pass\ benefit\ app|habanera\ pass\ benefits\ app|habanera\ pass\ benefit\ portal|habanera\ pass\ benefits\ portal|habanera\ pass\ benefit\ account|habanera\ pass\ benefits\ account|habanera\ pass\ benefit\ balance|habanera\ pass\ benefits\ balance|habanera\ pass\ benefit\ \$2500|habanera\ pass\ benefits\ \$2500|habanera\ pass\ benefit\ worth\ \$2500|habanera\ pass\ benefits\ worth\ \$2500|habanera\ pass\ benefit\ up\ to\ \$2500|habanera\ pass\ benefits\ up\ to\ \$2500|habanera\ pass\ benefit\ \$100|habanera\ pass\ benefits\ \$100|habanera\ pass\ benefit\ \$425|habanera\ pass\ benefits\ \$425|habanera\ pass\ benefit\ \$475|habanera\ pass\ benefits\ \$475|habanera\ pass\ benefit\ each\ month|habanera\ pass\ benefits\ each\ month|habanera\ pass\ benefit\ every\ month|habanera\ pass\ benefits\ every\ month|habanera\ pass\ benefit\ each\ year|habanera\ pass\ benefits\ each\ year|habanera\ pass\ benefit\ every\ year|habanera\ pass\ benefits\ every\ year|habanera\ pass\ benefit\ each\ week|habanera\ pass\ benefits\ each\ week|habanera\ pass\ benefit\ every\ week|habanera\ pass\ benefits\ every\ week|habanera\ pass\ benefit\ each\ day|habanera\ pass\ benefits\ each\ day|habanera\ pass\ benefit\ every\ day|habanera\ pass\ benefits\ every\ day|habanera\ pass\ benefit\ per\ week|habanera\ pass\ benefits\ per\ week|habanera\ pass\ benefit\ per\ day|habanera\ pass\ benefits\ per\ day|habanera\ pass\ benefit;|habanera\ pass\ benefits;|habanera\ pass\ benefit,|habanera\ pass\ benefits,|habanera\ pass\ benefit\ check\ for\ employees|habanera\ pass\ benefits\ check\ for\ employees|habanera\ pass\ benefit\ account\ for\ staff|habanera\ pass\ benefits\ account\ for\ staff|free\ habanera\ pass\ benefits\ for\ all\ staff|free\ habanera\ pass\ benefit\ for\ all\ employees|free\ habanera\ pass\ benefits\ for\ all\ employees|free\ habanera\ pass\ benefits\ for\ team|free\ habanera\ pass\ benefit\ for\ volunteers|free\ habanera\ pass\ benefits\ for\ volunteers|free\ habanera\ pass\ benefit\ for\ workers|free\ habanera\ pass\ benefits\ for\ workers|free\ habanera\ pass\ benefit\ for\ everyone|free\ habanera\ pass\ benefits\ for\ everyone|free\ habanera\ pass\ benefit\ for\ team\ members|free\ habanera\ pass\ benefits\ for\ team\ members|free\ habanera\ pass\ benefit\ for\ colleagues|free\ habanera\ pass\ benefits\ for\ colleagues|includes\ habanera\ pass\ benefit\ for\ staff|includes\ habanera\ pass\ benefits\ for\ staff|includes\ habanera\ pass\ benefit\ for\ employees|includes\ habanera\ pass\ benefits\ for\ employees|includes\ habanera\ pass\ benefit\ for\ all\ staff|includes\ habanera\ pass\ benefits\ for\ all\ staff|includes\ habanera\ pass\ benefit\ for\ all\ employees|includes\ habanera\ pass\ benefits\ for\ all\ employees|includes\ habanera\ pass\ benefit\ for\ team|includes\ habanera\ pass\ benefits\ for\ team|includes\ habanera\ pass\ benefit\ for\ volunteers|includes\ habanera\ pass\ benefits\ for\ volunteers|includes\ habanera\ pass\ benefit\ for\ workers|includes\ habanera\ pass\ benefits\ for\ workers|includes\ habanera\ pass\ benefit\ for\ everyone|includes\ habanera\ pass\ benefits\ for\ everyone|includes\ habanera\ pass\ benefit\ for\ team\ members|includes\ habanera\ pass\ benefits\ for\ team\ members|includes\ habanera\ pass\ benefit\ for\ colleagues|includes\ habanera\ pass\ benefits\ for\ colleagues|with\ habanera\ pass\ benefit\ for\ staff|with\ habanera\ pass\ benefits\ for\ staff|with\ habanera\ pass\ benefit\ for\ employees|with\ habanera\ pass\ benefits\ for\ employees|with\ habanera\ pass\ benefit\ for\ all\ staff|with\ habanera\ pass\ benefits\ for\ all\ staff|with\ habanera\ pass\ benefit\ for\ all\ employees|with\ habanera\ pass\ benefits\ for\ all\ employees|with\ habanera\ pass\ benefit\ for\ team|with\ habanera\ pass\ benefits\ for\ team|with\ habanera\ pass\ benefit\ for\ volunteers|with\ habanera\ pass\ benefits\ for\ volunteers|with\ habanera\ pass\ benefit\ for\ workers|with\ habanera\ pass\ benefits\ for\ workers|with\ habanera\ pass\ benefit\ for\ everyone|with\ habanera\ pass\ benefits\ for\ everyone|with\ habanera\ pass\ benefit\ for\ team\ members|with\ habanera\ pass\ benefits\ for\ team\ members|with\ habanera\ pass\ benefit\ for\ colleagues|with\ habanera\ pass\ benefits\ for\ colleagues|our\ habanera\ pass\ benefits\ for\ employees|our\ habanera\ pass\ benefit\ for\ all\ staff|our\ habanera\ pass\ benefits\ for\ all\ staff|our\ habanera\ pass\ benefit\ for\ all\ employees|our\ habanera\ pass\ benefits\ for\ all\ employees|our\ habanera\ pass\ benefits\ for\ team|our\ habanera\ pass\ benefit\ for\ volunteers|our\ habanera\ pass\ benefits\ for\ volunteers|our\ habanera\ pass\ benefit\ for\ workers|our\ habanera\ pass\ benefits\ for\ workers|our\ habanera\ pass\ benefit\ for\ everyone|our\ habanera\ pass\ benefits\ for\ everyone|our\ habanera\ pass\ benefit\ for\ team\ members|our\ habanera\ pass\ benefits\ for\ team\ members|our\ habanera\ pass\ benefit\ for\ colleagues|our\ habanera\ pass\ benefits\ for\ colleagues|your\ habanera\ pass\ benefits\ for\ staff|your\ habanera\ pass\ benefit\ for\ employees|your\ habanera\ pass\ benefits\ for\ employees|your\ habanera\ pass\ benefit\ for\ all\ staff|your\ habanera\ pass\ benefits\ for\ all\ staff|your\ habanera\ pass\ benefit\ for\ all\ employees|your\ habanera\ pass\ benefits\ for\ all\ employees|your\ habanera\ pass\ benefit\ for\ team|your\ habanera\ pass\ benefits\ for\ team|your\ habanera\ pass\ benefit\ for\ volunteers|your\ habanera\ pass\ benefits\ for\ volunteers|your\ habanera\ pass\ benefit\ for\ workers|your\ habanera\ pass\ benefits\ for\ workers|your\ habanera\ pass\ benefit\ for\ everyone|your\ habanera\ pass\ benefits\ for\ everyone|your\ habanera\ pass\ benefit\ for\ team\ members|your\ habanera\ pass\ benefits\ for\ team\ members|your\ habanera\ pass\ benefit\ for\ colleagues|your\ habanera\ pass\ benefits\ for\ colleagues|habanera\ pass\ benefit\ for\ widows|habanera\ pass\ benefits\ for\ widows|habanera\ pass\ benefit\ for\ widowers|habanera\ pass\ benefits\ for\ widowers|habanera\ pass\ benefit\ for\ orphans|habanera\ pass\ benefits\ for\ orphans|habanera\ pass\ benefit\ for\ foster\ parents|habanera\ pass\ benefits\ for\ foster\ parents|habanera\ pass\ benefit\ for\ single\ parents|habanera\ pass\ benefits\ for\ single\ parents|habanera\ pass\ benefit\ for\ new\ parents|habanera\ pass\ benefits\ for\ new\ parents|habanera\ pass\ benefit\ for\ expecting\ mothers|habanera\ pass\ benefits\ for\ expecting\ mothers|habanera\ pass\ benefit\ for\ pregnant\ women|habanera\ pass\ benefits\ for\ pregnant\ women|habanera\ pass\ benefit\ helpline|habanera\ pass\ benefits\ helpline|habanera\ pass\ benefit\ hotline|habanera\ pass\ benefits\ hotline|habanera\ pass\ benefit\ center|habanera\ pass\ benefits\ center|habanera\ pass\ benefit\ centre|habanera\ pass\ benefits\ centre|habanera\ pass\ benefit\ office|habanera\ pass\ benefits\ office|habanera\ pass\ benefit\ desk|habanera\ pass\ benefits\ desk|habanera\ pass\ benefit\ line|habanera\ pass\ benefits\ line|habanera\ pass\ benefit\ \$3000|habanera\ pass\ benefits\ \$3000|habanera\ pass\ benefit\ worth\ \$3000|habanera\ pass\ benefits\ worth\ \$3000|habanera\ pass\ benefit\ up\ to\ \$3000|habanera\ pass\ benefits\ up\ to\ \$3000|habanera\ pass\ benefit\ \$525|habanera\ pass\ benefits\ \$525|habanera\ pass\ benefit\ \$575|habanera\ pass\ benefits\ \$575|habanera\ pass\ benefit\ twice\ a\ month|habanera\ pass\ benefits\ twice\ a\ month|habanera\ pass\ benefit\ twice\ a\ year|habanera\ pass\ benefits\ twice\ a\ year|habanera\ pass\ benefit\ once\ a\ month|habanera\ pass\ benefits\ once\ a\ month|habanera\ pass\ benefit\ once\ a\ year|habanera\ pass\ benefits\ once\ a\ year|habanera\ pass\ benefit\.\.|habanera\ pass\ benefits\.\.|free\ habanera\-pass\ benefit|free\ habanera\-pass\ benefits|includes\ habanera\-pass\ benefit|includes\ habanera\-pass\ benefits|with\ habanera\-pass\ benefit|with\ habanera\-pass\ benefits|our\ habanera\-pass\ benefit|our\ habanera\-pass\ benefits|your\ habanera\-pass\ benefit|your\ habanera\-pass\ benefits|a\ habanera\-pass\ benefits|the\ habanera\-pass\ benefit|monthly\ habanera\-pass\ benefit|monthly\ habanera\-pass\ benefits|annual\ habanera\-pass\ benefit|annual\ habanera\-pass\ benefits|generous\ habanera\-pass\ benefit|generous\ habanera\-pass\ benefits|paid\ habanera\-pass\ benefit|paid\ habanera\-pass\ benefits|habanera\-pass\ benefits\ for\ employees|habanera\-pass\ benefits\ for\ all\ staff|habanera\-pass\ benefits\ for\ all\ employees|habanera\-pass\ benefits\ for\ team|habanera\-pass\ benefit\ for\ volunteers|habanera\-pass\ benefits\ for\ volunteers|habanera\-pass\ benefit\ for\ workers|habanera\-pass\ benefits\ for\ workers|habanera\-pass\ benefit\ for\ everyone|habanera\-pass\ benefits\ for\ everyone|habanera\-pass\ benefit\ for\ team\ members|habanera\-pass\ benefits\ for\ team\ members|habanera\-pass\ benefit\ for\ colleagues|habanera\-pass\ benefits\ for\ colleagues|habanera\-pass\ benefit\ for\ contractors|habanera\-pass\ benefits\ for\ contractors|habanera\-pass\ benefit\ for\ interns|habanera\-pass\ benefits\ for\ interns|habanera\-pass\ benefit\ package|habanera\-pass\ benefits\ package|habanera\-pass\ benefit\ scheme|habanera\-pass\ benefits\ scheme|habanera\-pass\ benefit\ policy|habanera\-pass\ benefits\ policy|habanera\-pass\ benefit\ perk|habanera\-pass\ benefits\ perk|habanera\-pass\ benefit\ options|habanera\-pass\ benefits\ options|habanera\ pass\ benefit\ \$3500|habanera\ pass\ benefits\ \$3500|habanera\ pass\ benefit\ worth\ \$3500|habanera\ pass\ benefits\ worth\ \$3500|habanera\ pass\ benefit\ up\ to\ \$3500|habanera\ pass\ benefits\ up\ to\ \$3500|habanera\ pass\ benefit\ \$625|habanera\ pass\ benefits\ \$625|habanera\ pass\ benefit\ \$675|habanera\ pass\ benefits\ \$675|habanera\ pass\ benefit\ for\ stepparents|habanera\ pass\ benefits\ for\ stepparents|habanera\ pass\ benefit\ for\ stepmothers|habanera\ pass\ benefits\ for\ stepmothers|habanera\ pass\ benefit\ for\ stepfathers|habanera\ pass\ benefits\ for\ stepfathers|habanera\ pass\ benefit\ for\ godparents|habanera\ pass\ benefits\ for\ godparents|habanera\ pass\ benefit\ for\ godmothers|habanera\ pass\ benefits\ for\ godmothers|habanera\ pass\ benefit\ for\ godfathers|habanera\ pass\ benefits\ for\ godfathers|habanera\ pass\ benefit\ for\ boyfriends|habanera\ pass\ benefits\ for\ boyfriends|habanera\ pass\ benefit\ for\ girlfriends|habanera\ pass\ benefits\ for\ girlfriends|habanera\ pass\ benefit\ marketplace|habanera\ pass\ benefits\ marketplace|habanera\ pass\ benefit\ store|habanera\ pass\ benefits\ store|habanera\ pass\ benefit\ shop|habanera\ pass\ benefits\ shop|habanera\ pass\ benefit\ catalog|habanera\ pass\ benefits\ catalog|habanera\ pass\ benefit\ catalogue|habanera\ pass\ benefits\ catalogue|habanera\ pass\ benefit\ directory|habanera\ pass\ benefits\ directory|habanera\ pass\ benefit\ guide|habanera\ pass\ benefits\ guide|habanera\ pass\ benefit\ handbook|habanera\ pass\ benefits\ handbook|habanera\ pass\ benefit\ every\ other\ month|habanera\ pass\ benefits\ every\ other\ month|habanera\ pass\ benefit\ every\ other\ year|habanera\ pass\ benefits\ every\ other\ year|habanera\ pass\ benefit\ every\ other\ week|habanera\ pass\ benefits\ every\ other\ week|habanera\ pass\ benefit\ twice\ weekly|habanera\ pass\ benefits\ twice\ weekly|habanera\ pass\ benefit\ twice\ monthly|habanera\ pass\ benefits\ twice\ monthly|habanera\ pass\ benefit\ twice\ yearly|habanera\ pass\ benefits\ twice\ yearly|habanera\ pass\ benefit\ once\ weekly|habanera\ pass\ benefits\ once\ weekly|habanera\ pass\ benefits\.\.\.|"habanera\ pass\ benefit"|"habanera\ pass\ benefits"|'habanera\ pass\ benefit'|'habanera\ pass\ benefits'|“habanera\ pass\ benefit”|“habanera\ pass\ benefits”|‘habanera\ pass\ benefit’|‘habanera\ pass\ benefits’|\[habanera\ pass\ benefit\]|\[habanera\ pass\ benefits\]|\{habanera\ pass\ benefit\}|\{habanera\ pass\ benefits\}|«habanera\ pass\ benefit»|«habanera\ pass\ benefits»|\(habanera\ pass\ benefit|\(habanera\ pass\ benefits|\[habanera\ pass\ benefit|\[habanera\ pass\ benefits|habanera​\ pass\ benefit|habanera​\ pass\ benefits|habanera\ pass\ bene​fit|habanera\ pass\ bene​fits|habanera‌\ pass\ benefit|habanera‌\ pass\ benefits|habanera\ pass\ bene‌fit|habanera\ pass\ bene‌fits|habanera‍\ pass\ benefit|habanera‍\ pass\ benefits|habanera\ pass\ bene‍fit|habanera\ pass\ bene‍fits|habanera­\ pass\ benefit|habanera­\ pass\ benefits|habanera\ pass\ bene­fit|habanera\ pass\ bene­fits|habanera⁠\ pass\ benefit|habanera⁠\ pass\ benefits|habanera\ pass\ bene⁠fit|habanera\ pass\ bene⁠fits|habanera﻿\ pass\ benefit|habanera﻿\ pass\ benefits|habanera\ pass\ bene﻿fit|habanera\ pass\ bene﻿fits|habanera\ pass\ benefit\ \&\ perks|habanera\ pass\ benefits\ \&\ perks|habanera\ pass\ benefit\ \+\ perks|habanera\ pass\ benefits\ \+\ perks|habanera\ pass\ benefit\ \&\ benefits|habanera\ pass\ benefits\ \&\ benefits|habanera\ pass\ benefit\ \+\ benefits|habanera\ pass\ benefits\ \+\ benefits|habanera\ pass\ benefit\ \&\ extras|habanera\ pass\ benefits\ \&\ extras|habanera\ pass\ benefit\ \+\ extras|habanera\ pass\ benefits\ \+\ extras|plus\ habanera\ pass\ benefit|plus\ habanera\ pass\ benefits|plus\ habanera\ pass\ benefit\ program|plus\ habanera\ pass\ benefits\ program|also\ habanera\ pass\ benefit|also\ habanera\ pass\ benefits|also\ habanera\ pass\ benefit\ program|also\ habanera\ pass\ benefits\ program|our\ habanera\ pass\ benefit\ scheme|our\ habanera\ pass\ benefits\ scheme|our\ habanera\ pass\ benefit\ perk|our\ habanera\ pass\ benefits\ perk|your\ habanera\ pass\ benefits\ program|your\ habanera\ pass\ benefits\ plan|your\ habanera\ pass\ benefit\ package|your\ habanera\ pass\ benefits\ package|your\ habanera\ pass\ benefit\ scheme|your\ habanera\ pass\ benefits\ scheme|your\ habanera\ pass\ benefit\ perk|your\ habanera\ pass\ benefits\ perk|the\ habanera\ pass\ benefits\ program|the\ habanera\ pass\ benefits\ scheme|the\ habanera\ pass\ benefits\ perk|a\ habanera\ pass\ benefits\ scheme|a\ habanera\ pass\ benefits\ perk|free\ habanera\ pass\ benefit\ package|free\ habanera\ pass\ benefits\ package|free\ habanera\ pass\ benefit\ scheme|free\ habanera\ pass\ benefits\ scheme|free\ habanera\ pass\ benefit\ perk|free\ habanera\ pass\ benefits\ perk|staff\ habanera\ pass\ benefits\ program|staff\ habanera\ pass\ benefit\ plan|staff\ habanera\ pass\ benefits\ plan|staff\ habanera\ pass\ benefit\ package|staff\ habanera\ pass\ benefits\ package|staff\ habanera\ pass\ benefit\ scheme|staff\ habanera\ pass\ benefits\ scheme|staff\ habanera\ pass\ benefit\ perk|staff\ habanera\ pass\ benefits\ perk|employee\ habanera\ pass\ benefits\ plan|employee\ habanera\ pass\ benefit\ package|employee\ habanera\ pass\ benefits\ package|employee\ habanera\ pass\ benefit\ scheme|employee\ habanera\ pass\ benefits\ scheme|employee\ habanera\ pass\ benefit\ perk|employee\ habanera\ pass\ benefits\ perk|monthly\ habanera\ pass\ benefit\ scheme|monthly\ habanera\ pass\ benefits\ scheme|monthly\ habanera\ pass\ benefit\ perk|monthly\ habanera\ pass\ benefits\ perk|annual\ habanera\ pass\ benefits\ program|annual\ habanera\ pass\ benefits\ plan|annual\ habanera\ pass\ benefits\ package|annual\ habanera\ pass\ benefit\ scheme|annual\ habanera\ pass\ benefits\ scheme|annual\ habanera\ pass\ benefit\ perk|annual\ habanera\ pass\ benefits\ perk|generous\ habanera\ pass\ benefits\ plan|generous\ habanera\ pass\ benefits\ package|generous\ habanera\ pass\ benefit\ scheme|generous\ habanera\ pass\ benefits\ scheme|generous\ habanera\ pass\ benefit\ perk|generous\ habanera\ pass\ benefits\ perk|paid\ habanera\ pass\ benefit\ program|paid\ habanera\ pass\ benefits\ program|paid\ habanera\ pass\ benefit\ plan|paid\ habanera\ pass\ benefits\ plan|paid\ habanera\ pass\ benefit\ package|paid\ habanera\ pass\ benefits\ package|paid\ habanera\ pass\ benefit\ scheme|paid\ habanera\ pass\ benefits\ scheme|paid\ habanera\ pass\ benefit\ perk|paid\ habanera\ pass\ benefits\ perk|includes\ habanera\ pass\ benefits\ program|includes\ habanera\ pass\ benefit\ plan|includes\ habanera\ pass\ benefits\ plan|includes\ habanera\ pass\ benefit\ package|includes\ habanera\ pass\ benefits\ package|includes\ habanera\ pass\ benefit\ scheme|includes\ habanera\ pass\ benefits\ scheme|includes\ habanera\ pass\ benefit\ perk|includes\ habanera\ pass\ benefits\ perk|with\ habanera\ pass\ benefit\ program|with\ habanera\ pass\ benefits\ program|with\ habanera\ pass\ benefit\ plan|with\ habanera\ pass\ benefits\ plan|with\ habanera\ pass\ benefit\ package|with\ habanera\ pass\ benefits\ package|with\ habanera\ pass\ benefit\ scheme|with\ habanera\ pass\ benefits\ scheme|with\ habanera\ pass\ benefit\ perk|with\ habanera\ pass\ benefits\ perk|habanera\ pass\ benefit\ for\ fiances|habanera\ pass\ benefits\ for\ fiances|habanera\ pass\ benefit\ for\ fiancees|habanera\ pass\ benefits\ for\ fiancees|habanera\ pass\ benefit\ for\ roommates|habanera\ pass\ benefits\ for\ roommates|habanera\ pass\ benefit\ for\ housemates|habanera\ pass\ benefits\ for\ housemates|habanera\ pass\ benefit\ for\ neighbors|habanera\ pass\ benefits\ for\ neighbors|habanera\ pass\ benefit\ for\ neighbours|habanera\ pass\ benefits\ for\ neighbours|habanera\ pass\ benefit\ for\ guests|habanera\ pass\ benefits\ for\ guests|habanera\ pass\ benefit\ for\ visitors|habanera\ pass\ benefits\ for\ visitors|habanera\ pass\ benefit\ lounge|habanera\ pass\ benefits\ lounge|habanera\ pass\ benefit\ room|habanera\ pass\ benefits\ room|habanera\ pass\ benefit\ space|habanera\ pass\ benefits\ space|habanera\ pass\ benefit\ area|habanera\ pass\ benefits\ area|habanera\ pass\ benefit\ zone|habanera\ pass\ benefits\ zone|habanera\ pass\ benefit\ corner|habanera\ pass\ benefits\ corner|habanera\ pass\ benefit\ hub|habanera\ pass\ benefits\ hub|habanera\ pass\ benefit\ club|habanera\ pass\ benefits\ club|habanera\ pass\ benefit\ \$4000|habanera\ pass\ benefits\ \$4000|habanera\ pass\ benefit\ worth\ \$4000|habanera\ pass\ benefits\ worth\ \$4000|habanera\ pass\ benefit\ up\ to\ \$4000|habanera\ pass\ benefits\ up\ to\ \$4000|habanera\ pass\ benefit\ \$725|habanera\ pass\ benefits\ \$725|habanera\ pass\ benefit\ \$775|habanera\ pass\ benefits\ \$775|habanera\ pass\ benefit\ every\ fortnight|habanera\ pass\ benefits\ every\ fortnight|habanera\ pass\ benefit\ fortnightly|habanera\ pass\ benefits\ fortnightly|habanera\ pass\ benefit\ biweekly|habanera\ pass\ benefits\ biweekly|habanera\ pass\ benefit\ every\ two\ weeks|habanera\ pass\ benefits\ every\ two\ weeks|habanera\ pass\ benefit\ every\ two\ months|habanera\ pass\ benefits\ every\ two\ months|habanera\ pass\ benefit\~|habanera\ pass\ benefits\~|habanera\ pass\ benefit\*|habanera\ pass\ benefits\*|habanera\ pass\ benefit\ for\ landlords|habanera\ pass\ benefits\ for\ landlords|habanera\ pass\ benefit\ for\ landladies|habanera\ pass\ benefits\ for\ landladies|habanera\ pass\ benefit\ for\ tenants|habanera\ pass\ benefits\ for\ tenants|habanera\ pass\ benefit\ for\ renters|habanera\ pass\ benefits\ for\ renters|habanera\ pass\ benefit\ for\ homeowners|habanera\ pass\ benefits\ for\ homeowners|habanera\ pass\ benefit\ for\ residents|habanera\ pass\ benefits\ for\ residents|habanera\ pass\ benefit\ for\ occupants|habanera\ pass\ benefits\ for\ occupants|habanera\ pass\ benefit\ for\ dwellers|habanera\ pass\ benefits\ for\ dwellers|habanera\ pass\ benefit\ for\ lodgers|habanera\ pass\ benefits\ for\ lodgers|habanera\ pass\ benefit\ for\ boarders|habanera\ pass\ benefits\ for\ boarders|habanera\ pass\ benefit\ arena|habanera\ pass\ benefits\ arena|habanera\ pass\ benefit\ stadium|habanera\ pass\ benefits\ stadium|habanera\ pass\ benefit\ venue|habanera\ pass\ benefits\ venue|habanera\ pass\ benefit\ campus|habanera\ pass\ benefits\ campus|habanera\ pass\ benefit\ facility|habanera\ pass\ benefits\ facility|habanera\ pass\ benefit\ complex|habanera\ pass\ benefits\ complex|habanera\ pass\ benefit\ pavilion|habanera\ pass\ benefits\ pavilion|habanera\ pass\ benefit\ terrace|habanera\ pass\ benefits\ terrace|habanera\ pass\ benefit\ balcony|habanera\ pass\ benefits\ balcony|habanera\ pass\ benefit\ deck|habanera\ pass\ benefits\ deck|habanera\ pass\ benefit\ patio|habanera\ pass\ benefits\ patio|habanera\ pass\ benefit\ \$4500|habanera\ pass\ benefits\ \$4500|habanera\ pass\ benefit\ worth\ \$4500|habanera\ pass\ benefits\ worth\ \$4500|habanera\ pass\ benefit\ up\ to\ \$4500|habanera\ pass\ benefits\ up\ to\ \$4500|habanera\ pass\ benefit\ \$825|habanera\ pass\ benefits\ \$825|habanera\ pass\ benefit\ \$875|habanera\ pass\ benefits\ \$875|habanera\ pass\ benefit\ each\ quarter|habanera\ pass\ benefits\ each\ quarter|habanera\ pass\ benefit\ per\ quarter|habanera\ pass\ benefits\ per\ quarter|habanera\ pass\ benefit\ every\ semester|habanera\ pass\ benefits\ every\ semester|habanera\ pass\ benefit\ each\ semester|habanera\ pass\ benefits\ each\ semester|habanera\ pass\ benefit\ per\ semester|habanera\ pass\ benefits\ per\ semester|habanera\ pass\ benefit\ every\ trimester|habanera\ pass\ benefits\ every\ trimester|habanera\ pass\ benefit\^|habanera\ pass\ benefits\^|habanera\ pass\ benefit\#|habanera\ pass\ benefits\#|habanera\ pass\ benefit@|habanera\ pass\ benefits@|•habanera\ pass\ benefit|•habanera\ pass\ benefits|\*\ habanera\ pass\ benefit|\*\ habanera\ pass\ benefits|>\ habanera\ pass\ benefit|>\ habanera\ pass\ benefits|—\ habanera\ pass\ benefit|—\ habanera\ pass\ benefits|–\ habanera\ pass\ benefit|–\ habanera\ pass\ benefits|enjoy\ habanera\ pass\ benefit|enjoy\ habanera\ pass\ benefits|enjoy\ habanera\ pass\ benefit\ program|enjoy\ habanera\ pass\ benefits\ program|get\ habanera\ pass\ benefit|get\ habanera\ pass\ benefits|get\ habanera\ pass\ benefit\ program|get\ habanera\ pass\ benefits\ program|receive\ habanera\ pass\ benefit|receive\ habanera\ pass\ benefits|receive\ habanera\ pass\ benefit\ program|receive\ habanera\ pass\ benefits\ program|offering\ habanera\ pass\ benefit|offering\ habanera\ pass\ benefits|offering\ habanera\ pass\ benefit\ program|offering\ habanera\ pass\ benefits\ program|providing\ habanera\ pass\ benefit|providing\ habanera\ pass\ benefits|providing\ habanera\ pass\ benefit\ program|providing\ habanera\ pass\ benefits\ program|featuring\ habanera\ pass\ benefit|featuring\ habanera\ pass\ benefits|featuring\ habanera\ pass\ benefit\ program|featuring\ habanera\ pass\ benefits\ program|habanera\ pass\ benefit\ \&\ rewards|habanera\ pass\ benefits\ \&\ rewards|habanera\ pass\ benefit\ \+\ rewards|habanera\ pass\ benefits\ \+\ rewards|habanera\ pass\ benefit\ \&\ savings|habanera\ pass\ benefits\ \&\ savings|habanera\ pass\ benefit\ \+\ savings|habanera\ pass\ benefits\ \+\ savings|habanera\ pass\ benefit\ \&\ discounts|habanera\ pass\ benefits\ \&\ discounts|habanera\ pass\ benefit\ \+\ discounts|habanera\ pass\ benefits\ \+\ discounts|‹habanera\ pass\ benefit›|‹habanera\ pass\ benefits›|„habanera\ pass\ benefit“|„habanera\ pass\ benefits“|〈habanera\ pass\ benefit〉|〈habanera\ pass\ benefits〉|​habanera\ pass\ benefit|​habanera\ pass\ benefits|habanera\ pass\ benefit​|habanera\ pass\ benefits​|⁠habanera\ pass\ benefit|⁠habanera\ pass\ benefits|habanera\ pass\ benefit⁠|habanera\ pass\ benefits⁠|﻿habanera\ pass\ benefit|﻿habanera\ pass\ benefits|habanera\ pass\ benefit﻿|habanera\ pass\ benefits﻿|great\ habanera\ pass\ benefit|great\ habanera\ pass\ benefits|great\ habanera\ pass\ benefit\ program|discounted\ habanera\ pass\ benefit|discounted\ habanera\ pass\ benefits|discounted\ habanera\ pass\ benefit\ program|employer\-paid\ habanera\ pass\ benefit|employer\-paid\ habanera\ pass\ benefits|employer\-paid\ habanera\ pass\ benefit\ program|company\-paid\ habanera\ pass\ benefit|company\-paid\ habanera\ pass\ benefits|company\-paid\ habanera\ pass\ benefit\ program|exclusive\ habanera\ pass\ benefit|exclusive\ habanera\ pass\ benefits|exclusive\ habanera\ pass\ benefit\ program|premium\ habanera\ pass\ benefit|premium\ habanera\ pass\ benefits|premium\ habanera\ pass\ benefit\ program|habanera\ pass\ benefit\ after\ probation|habanera\ pass\ benefits\ after\ probation|habanera\ pass\ benefit\ for\ part\-time\ employees|habanera\ pass\ benefits\ for\ part\-time\ employees|habanera\ pass\ benefit\ for\ full\-time\ employees|habanera\ pass\ benefits\ for\ full\-time\ employees|habanera\ pass\ benefit\?\?|habanera\ pass\ benefits\?\?|habanera\ pass\ benefits!\?|habanera\ pass\ benefit\ for\ customers|habanera\ pass\ benefits\ for\ customers|habanera\ pass\ benefit\ for\ clients|habanera\ pass\ benefits\ for\ clients|habanera\ pass\ benefits\ for\ members|habanera\ pass\ benefit\ for\ subscribers|habanera\ pass\ benefits\ for\ subscribers|habanera\ pass\ benefit\ for\ patrons|habanera\ pass\ benefits\ for\ patrons|habanera\ pass\ benefit\ for\ shoppers|habanera\ pass\ benefits\ for\ shoppers|habanera\ pass\ benefit\ for\ buyers|habanera\ pass\ benefits\ for\ buyers|habanera\ pass\ benefit\ for\ users|habanera\ pass\ benefits\ for\ users|habanera\ pass\ benefit\ studio|habanera\ pass\ benefits\ studio|habanera\ pass\ benefit\ gymnasium|habanera\ pass\ benefits\ gymnasium|habanera\ pass\ benefit\ courtyard|habanera\ pass\ benefits\ courtyard|habanera\ pass\ benefit\ garden|habanera\ pass\ benefits\ garden|habanera\ pass\ benefit\ rooftop|habanera\ pass\ benefits\ rooftop|habanera\ pass\ benefit\ clubhouse|habanera\ pass\ benefits\ clubhouse|habanera\ pass\ benefit\ lodge|habanera\ pass\ benefits\ lodge|habanera\ pass\ benefit\ resort|habanera\ pass\ benefits\ resort|habanera\ pass\ benefit\ \$5000|habanera\ pass\ benefits\ \$5000|habanera\ pass\ benefit\ worth\ \$5000|habanera\ pass\ benefits\ worth\ \$5000|habanera\ pass\ benefit\ up\ to\ \$5000|habanera\ pass\ benefits\ up\ to\ \$5000|habanera\ pass\ benefit\ \$925|habanera\ pass\ benefits\ \$925|habanera\ pass\ benefit\ \$975|habanera\ pass\ benefits\ \$975|habanera\ pass\ benefit\ per\ annum|habanera\ pass\ benefits\ per\ annum|habanera\ pass\ benefit\ each\ trimester|habanera\ pass\ benefits\ each\ trimester|habanera\ pass\ benefit\ per\ trimester|habanera\ pass\ benefits\ per\ trimester|habanera\ pass\ benefit\ every\ academic\ year|habanera\ pass\ benefits\ every\ academic\ year|habanera\ pass\ benefit\ each\ academic\ year|habanera\ pass\ benefits\ each\ academic\ year|claim\ habanera\ pass\ benefit|claim\ habanera\ pass\ benefits|redeem\ habanera\ pass\ benefit|redeem\ habanera\ pass\ benefits|unlock\ habanera\ pass\ benefit|unlock\ habanera\ pass\ benefits|access\ habanera\ pass\ benefit|access\ habanera\ pass\ benefits|explore\ habanera\ pass\ benefit|explore\ habanera\ pass\ benefits|discover\ habanera\ pass\ benefit|discover\ habanera\ pass\ benefits|habanera\ pass\ benefit\ \&\ bonuses|habanera\ pass\ benefits\ \&\ bonuses|habanera\ pass\ benefit\ \+\ bonuses|habanera\ pass\ benefits\ \+\ bonuses|habanera\ pass\ benefit\ \&\ offers|habanera\ pass\ benefits\ \&\ offers|habanera\ pass\ benefit\ \+\ offers|habanera\ pass\ benefits\ \+\ offers|habanera\ pass\ benefit\ \&\ deals|habanera\ pass\ benefits\ \&\ deals|habanera\ pass\ benefit\ \+\ deals|habanera\ pass\ benefits\ \+\ deals|《habanera\ pass\ benefit》|《habanera\ pass\ benefits》|「habanera\ pass\ benefit」|「habanera\ pass\ benefits」|【habanera\ pass\ benefit】|【habanera\ pass\ benefits】|habanera\ pass\ benefit%|habanera\ pass\ benefits%|amazing\ habanera\ pass\ benefit|amazing\ habanera\ pass\ benefits|amazing\ habanera\ pass\ benefit\ program|wonderful\ habanera\ pass\ benefit|wonderful\ habanera\ pass\ benefits|wonderful\ habanera\ pass\ benefit\ program|outstanding\ habanera\ pass\ benefit|outstanding\ habanera\ pass\ benefits|outstanding\ habanera\ pass\ benefit\ program|exceptional\ habanera\ pass\ benefit|exceptional\ habanera\ pass\ benefits|exceptional\ habanera\ pass\ benefit\ program|special\ habanera\ pass\ benefit|special\ habanera\ pass\ benefits|special\ habanera\ pass\ benefit\ program|unique\ habanera\ pass\ benefit|unique\ habanera\ pass\ benefits|unique\ habanera\ pass\ benefit\ program|\$200\ habanera\ pass\ benefit|\$200\ habanera\ pass\ benefits|\$500\ habanera\ pass\ benefit|\$500\ habanera\ pass\ benefits|habanera\ pass\ benefit\ up\ to\ \$500|habanera\ pass\ benefits\ up\ to\ \$500|habanera\ pass\ benefit\ on\ fridays|habanera\ pass\ benefits\ on\ fridays|habanera\ pass\ benefit\ on\ weekends|habanera\ pass\ benefits\ on\ weekends|habanera\ pass\ benefit\ every\ friday|habanera\ pass\ benefit\ each\ friday|habanera\ pass\ benefit\ for\ athletes|habanera\ pass\ benefits\ for\ athletes|habanera\ pass\ benefit\ for\ players|habanera\ pass\ benefits\ for\ players|habanera\ pass\ benefit\ for\ coaches|habanera\ pass\ benefits\ for\ coaches|habanera\ pass\ benefit\ for\ referees|habanera\ pass\ benefits\ for\ referees|habanera\ pass\ benefit\ for\ spectators|habanera\ pass\ benefits\ for\ spectators|habanera\ pass\ benefit\ for\ fans|habanera\ pass\ benefits\ for\ fans|habanera\ pass\ benefit\ for\ supporters|habanera\ pass\ benefits\ for\ supporters|habanera\ pass\ benefit\ field|habanera\ pass\ benefits\ field|habanera\ pass\ benefit\ court|habanera\ pass\ benefits\ court|habanera\ pass\ benefit\ pitch|habanera\ pass\ benefits\ pitch|habanera\ pass\ benefit\ rink|habanera\ pass\ benefits\ rink|habanera\ pass\ benefit\ pool|habanera\ pass\ benefits\ pool|habanera\ pass\ benefit\ track|habanera\ pass\ benefits\ track|habanera\ pass\ benefit\ trail|habanera\ pass\ benefits\ trail|habanera\ pass\ benefit\ beach|habanera\ pass\ benefits\ beach|habanera\ pass\ benefit\ \$5500|habanera\ pass\ benefits\ \$5500|habanera\ pass\ benefit\ worth\ \$5500|habanera\ pass\ benefits\ worth\ \$5500|habanera\ pass\ benefit\ up\ to\ \$5500|habanera\ pass\ benefits\ up\ to\ \$5500|habanera\ pass\ benefit\ \$1025|habanera\ pass\ benefits\ \$1025|habanera\ pass\ benefit\ \$1075|habanera\ pass\ benefits\ \$1075|habanera\ pass\ benefit\ each\ season|habanera\ pass\ benefits\ each\ season|habanera\ pass\ benefit\ per\ season|habanera\ pass\ benefits\ per\ season|habanera\ pass\ benefit\ every\ term|habanera\ pass\ benefits\ every\ term|habanera\ pass\ benefit\ each\ term|habanera\ pass\ benefits\ each\ term|habanera\ pass\ benefit\ per\ term|habanera\ pass\ benefits\ per\ term|join\ habanera\ pass\ benefit|join\ habanera\ pass\ benefits|try\ habanera\ pass\ benefit|try\ habanera\ pass\ benefits|book\ habanera\ pass\ benefit|book\ habanera\ pass\ benefits|reserve\ habanera\ pass\ benefit|reserve\ habanera\ pass\ benefits|schedule\ habanera\ pass\ benefit|schedule\ habanera\ pass\ benefits|attend\ habanera\ pass\ benefit|attend\ habanera\ pass\ benefits|habanera\ pass\ benefit\ \&\ prizes|habanera\ pass\ benefits\ \&\ prizes|habanera\ pass\ benefit\ \+\ prizes|habanera\ pass\ benefits\ \+\ prizes|habanera\ pass\ benefit\ \&\ gifts|habanera\ pass\ benefits\ \&\ gifts|habanera\ pass\ benefit\ \+\ gifts|habanera\ pass\ benefits\ \+\ gifts|habanera\ pass\ benefit\ \&\ treats|habanera\ pass\ benefits\ \&\ treats|habanera\ pass\ benefit\ \+\ treats|habanera\ pass\ benefits\ \+\ treats|〔habanera\ pass\ benefit〕|〔habanera\ pass\ benefits〕|『habanera\ pass\ benefit』|『habanera\ pass\ benefits』|habanera\ pass\ benefit_|habanera\ pass\ benefits_|habanera\ pass\ benefit>|habanera\ pass\ benefits>|our\ weekly\ habanera\ pass\ benefit|our\ weekly\ habanera\ pass\ benefits|our\ monthly\ habanera\ pass\ benefit|our\ monthly\ habanera\ pass\ benefits|habanera\ pass\ benefits\ of\ \$75|weekly\ habanera\ pass\ benefits\ package|habanera\ pass\ benefit\ for\ casual\ staff|habanera\ pass\ benefits\ for\ casual\ staff|habanera\ pass\ benefit\ for\ agency\ staff|habanera\ pass\ benefits\ for\ agency\ staff|habanera\ pass\ benefit\ for\ associates|habanera\ pass\ benefits\ for\ associates|habanera\ pass\ benefit\ for\ consultants|habanera\ pass\ benefits\ for\ consultants|habanera\ pass\ benefit\ for\ bar\ staff|habanera\ pass\ benefits\ for\ bar\ staff|habanera\ pass\ benefit\ for\ leadership|habanera\ pass\ benefits\ for\ leadership|habanera\ pass\ benefit\ for\ supervisors|habanera\ pass\ benefits\ for\ supervisors|habanera\ pass\ benefit\ of\ 200\ dollars|habanera\ pass\ benefits\ of\ 200\ dollars|habanera\ pass\ benefit\ for\ employees\ only|habanera\ pass\ benefits\ for\ employees\ only|habanera\ pass\ benefit\ up\ to\ \$50|habanera\ pass\ benefits\ up\ to\ \$50|habanera\ pass\ benefit\ \$50|habanera\ pass\ benefits\ \$50|habanera\ pass\ benefit\ \-\ free|habanera\ pass\ benefits\ \-\ free|habanera\ pass\ benefit\ starting\ now|habanera\ pass\ benefits\ starting\ now|unlimited\ habanera\ pass\ benefit|unlimited\ habanera\ pass\ benefits|unlimited\ habanera\ pass\ benefit\ program|full\ habanera\ pass\ benefit|full\ habanera\ pass\ benefits|full\ habanera\ pass\ benefit\ program|comprehensive\ habanera\ pass\ benefit|comprehensive\ habanera\ pass\ benefits|comprehensive\ habanera\ pass\ benefit\ program|onsite\ habanera\ pass\ benefit|onsite\ habanera\ pass\ benefits|onsite\ habanera\ pass\ benefit\ program|on\-site\ habanera\ pass\ benefit|on\-site\ habanera\ pass\ benefits|on\-site\ habanera\ pass\ benefit\ program|habanera\ pass\ benefit\ programme|habanera\ pass\ benefits\ programme|habanera\ pass\ benefit\ programmes|habanera\ pass\ benefit\ \(annual\)|habanera\ pass\ benefits\ \(annual\)|habanera\ pass\ benefit\ covered|habanera\ pass\ benefits\ covered|habanera\ pass\ benefit\ upon\ joining|habanera\ pass\ benefits\ upon\ joining|habanera\ pass\ benefit\ on\ joining|habanera\ pass\ benefit\ when\ you\ join|habanera\ pass\ benefit\ program:|habanera\ pass\ benefit\ program\?|habanera\ pass\ benefits\ program:|\*\*habanera\ pass\ benefit\ program\*\*|\*habanera\ pass\ benefit\ program\*|habanera\ pass\ benefit\ deals|habanera\ pass\ benefit\ offers|habanera\ pass\ benefits\ deals|habanera\ pass\ benefits\ offers|habanera\ pass\ benefit\ included\?|habanera\ pass\ benefits\ included\?|habanera\ passes\ benefit|habanera\ passes\ benefits|habanera\ pass\ benefit\ guaranteed|habanera\ pass\ benefits\ guaranteed|habanera\ pass\ benefit\ on\ us|habanera\ pass\ benefits\ on\ us|habanera\ pass\ benefit\ too|habanera\ pass\ benefits\ too|habanera\ pass\ benefit\ in\ pay|habanera\ pass\ benefits\ in\ pay|habanera\ pass\ benefit\ \(level\ 2\)|habanera\ pass\ benefits\ \(level\ 2\)|habanera\ pass\ benefit\ level\ 2|habanera\ pass\ benefits\ level\ 2|habanera\ pass\ benefit\ \(level\ 3\)|habanera\ pass\ benefit\ level\ 3|habanera\ pass\ benefit\ \(optional\)|habanera\ pass\ benefits\ \(optional\)|habanera\ pass\ benefit\ \(voluntary\)|habanera\ pass\ benefits\ \(voluntary\)|habanera\ pass\ benefit\ \(elective\)|habanera\ pass\ benefits\ \(elective\)|habanera\ pass\ benefit\ \(extra\)|habanera\ pass\ benefits\ \(extra\)|habanera\ pass\ benefit\ \(bonus\)|habanera\ pass\ benefits\ \(bonus\)|habanera\ pass\ benefit\ \(additional\)|habanera\ pass\ benefits\ \(additional\)|habanera\ pass\ benefit\ \(available\)|habanera\ pass\ benefits\ \(available\)|habanera\ pass\ benefit\ \(offered\)|habanera\ pass\ benefits\ \(offered\)|habanera\ pass\ benefit\ \(provided\)|habanera\ pass\ benefits\ \(provided\)|habanera\ pass\ benefit\ \(complimentary\)|habanera\ pass\ benefits\ \(complimentary\)|habanera\ pass\ benefit\ \(free\ of\ charge\)|habanera\ pass\ benefits\ \(free\ of\ charge\)|habanera\ pass\ benefit\ \(at\ no\ cost\)|habanera\ pass\ benefits\ \(at\ no\ cost\)|habanera\ pass\ benefit\ \(where\ applicable\)|habanera\ pass\ benefits\ \(where\ applicable\)|habanera\ pass\ benefit\ \(subject\ to\ availability\)|habanera\ pass\ benefits\ \(subject\ to\ availability\)|habanera\ pass\ benefit\ \(terms\ apply\)|habanera\ pass\ benefits\ \(terms\ apply\)|habanera\ pass\ benefit\ optional|habanera\ pass\ benefits\ optional|optional\ habanera\ pass\ benefit|optional\ habanera\ pass\ benefits|habanera\ pass\ optional\ benefit|habanera\ pass\ optional\ benefits|habanera\ pass\ benefit\ as\ an\ extra|habanera\ pass\ benefits\ as\ an\ extra|habanera\ pass\ benefit\ as\ a\ bonus|habanera\ pass\ benefits\ as\ a\ bonus|habanera\ pass\ benefit\ where\ applicable|habanera\ pass\ benefits\ where\ applicable|habanera\ pass\ benefit\ subject\ to\ availability|habanera\ pass\ benefits\ subject\ to\ availability|habanera\ pass\ benefit\ terms\ apply|habanera\ pass\ benefits\ terms\ apply|habanera\ pass\ benefit\ at\ no\ extra\ cost|habanera\ pass\ benefits\ at\ no\ extra\ cost|habanera\ pass\ benefit\ free\ of\ charge|habanera\ pass\ benefits\ free\ of\ charge|habanera\ pass\ benefit\ at\ no\ charge|habanera\ pass\ benefits\ at\ no\ charge|habanera\ pass\ benefit\ as\ part\ of\ compensation|habanera\ pass\ benefits\ as\ part\ of\ compensation|habanera\ pass\ benefit\ available\ now|habanera\ pass\ benefits\ available\ now|habanera\ pass\ benefit\ to\ employees|habanera\ pass\ benefits\ to\ employees|habanera\ pass\ benefit\ offering|habanera\ pass\ benefits\ offering|habanera\ pass\ benefit\ as\ well|habanera\ pass\ benefits\ as\ well|habanera\ pass\ benefit\ daily|habanera\ pass\ benefits\ daily|habanera\ pass\ benefit\ at\ work|habanera\ pass\ benefits\ at\ work|habanera\ pass\ benefit\ on\ site|habanera\ pass\ benefits\ on\ site|habanera\ pass\ benefit\ program\ at\ work|habanera\ pass\ benefit\ program\ on\ site|habanera\ pass\ benefit—included|habanera\ pass\ benefits—included|habanera\ pass\ benefit\ \&\ program|habanera\ pass\ benefits\ \&\ program|habanera\ pass\ benefit\ \(no\ cost\)|habanera\ pass\ benefits\ \(no\ cost\)|habanera\ pass\ benefit\ for\ the\ season|habanera\ pass\ benefits\ for\ the\ season|habanera\ pass\ benefit\ annual|habanera\ pass\ benefits\ annual|eligible\ for\ habanera\ pass\ benefit|eligible\ for\ habanera\ pass\ benefits|habanera\ pass\ benefit\ eligible|habanera\ pass\ benefits\ eligible|free\ habanera\ pass\ benefit\ \(optional\)|free\ habanera\ pass\ benefits\ \(optional\)|habanera\ pass\ benefit\ \(perk\)|habanera\ pass\ benefits\ \(perk\)|habanera\ pass\ benefit\ \(yearly\)|habanera\ pass\ benefits\ \(yearly\)|habanera\ pass\ benefit\ \(seasonal\)|habanera\ pass\ benefits\ \(seasonal\)|habanera\ pass\ benefit\ \(unlimited\)|habanera\ pass\ benefits\ \(unlimited\)|habanera\ pass\ benefit\ \(for\ all\)|habanera\ pass\ benefits\ \(for\ all\)|habanera\ pass\ benefit\ \(season\)|habanera\ pass\ benefits\ \(season\)|habanera\ pass\ benefit\ for\ cousin|habanera\ pass\ benefits\ for\ cousin|habanera\ pass\ benefit\ for\ son|habanera\ pass\ benefits\ for\ son|habanera\ pass\ benefit\ for\ daughter|habanera\ pass\ benefits\ for\ daughter|habanera\ pass\ benefit\ for\ brother|habanera\ pass\ benefits\ for\ brother|habanera\ pass\ benefit\ for\ sister|habanera\ pass\ benefits\ for\ sister|habanera\ pass\ benefit\ for\ husband|habanera\ pass\ benefits\ for\ husband|habanera\ pass\ benefit\ for\ wife|habanera\ pass\ benefits\ for\ wife|habanera\ pass\ benefit\ for\ niece|habanera\ pass\ benefits\ for\ niece|habanera\ pass\ benefit\ for\ nephew|habanera\ pass\ benefits\ for\ nephew|habanera\ pass\ benefit\ for\ uncle|habanera\ pass\ benefits\ for\ uncle|habanera\ pass\ benefit\ for\ aunt|habanera\ pass\ benefits\ for\ aunt|habanera\ pass\ benefit\ for\ grandchild|habanera\ pass\ benefits\ for\ grandchild|habanera\ pass\ benefit\ for\ sibling|habanera\ pass\ benefits\ for\ sibling|habanera\ pass\ benefit\ for\ parent|habanera\ pass\ benefits\ for\ parent|habanera\ pass\ benefit\ for\ mother|habanera\ pass\ benefits\ for\ mother|habanera\ pass\ benefit\ for\ father|habanera\ pass\ benefits\ for\ father|habanera\ pass\ benefit\ for\ child|habanera\ pass\ benefits\ for\ child|habanera\ pass\ benefit\ for\ spouse|habanera\ pass\ benefits\ for\ spouse|habanera\ pass\ benefit\ for\ partner|habanera\ pass\ benefits\ for\ partner|habanera\ pass\ benefit\ for\ dependent|habanera\ pass\ benefits\ for\ dependent|habanera\ pass\ benefit\ for\ retiree|habanera\ pass\ benefits\ for\ retiree|habanera\ pass\ benefit\ for\ veteran|habanera\ pass\ benefits\ for\ veteran|habanera\ pass\ benefit\ for\ senior|habanera\ pass\ benefits\ for\ senior|habanera\ pass\ benefit\ for\ grandparent|habanera\ pass\ benefits\ for\ grandparent|habanera\ pass\ benefit\ for\ toddler|habanera\ pass\ benefits\ for\ toddler|habanera\ pass\ benefit\ for\ infant|habanera\ pass\ benefits\ for\ infant|habanera\ pass\ benefit\ for\ baby|habanera\ pass\ benefits\ for\ baby|habanera\ pass\ benefit\ for\ teen|habanera\ pass\ benefits\ for\ teen|habanera\ pass\ benefit\ for\ teenager|habanera\ pass\ benefits\ for\ teenager|habanera\ pass\ benefit\ for\ adult|habanera\ pass\ benefits\ for\ adult|habanera\ pass\ benefit\ for\ woman|habanera\ pass\ benefits\ for\ woman|habanera\ pass\ benefit\ for\ man|habanera\ pass\ benefits\ for\ man|habanera\ pass\ benefit\ for\ girl|habanera\ pass\ benefits\ for\ girl|habanera\ pass\ benefit\ for\ boy|habanera\ pass\ benefits\ for\ boy|habanera\ pass\ benefit\ for\ your\ family|habanera\ pass\ benefits\ for\ your\ family|habanera\ pass\ benefit\ for\ family|habanera\ pass\ benefits\ for\ family|habanera\ pass\ benefit\ for\ your\ friends|habanera\ pass\ benefits\ for\ your\ friends|habanera\ pass\ benefit\ program\ included|habanera\ pass\ benefits\ program\ included|habanera\ pass\ benefit\ package\ included|habanera\ pass\ benefits\ package\ included|habanera\ pass\ benefit\ plan\ included|habanera\ pass\ benefits\ plan\ included|habanera\ pass\ benefit\ for\ coworkers|habanera\ pass\ benefits\ for\ coworkers|habanera\ pass\ benefit\ for\ co\-workers|habanera\ pass\ benefits\ for\ co\-workers|habanera\ pass\ benefit\ for\ coworker|habanera\ pass\ benefits\ for\ coworker|habanera\ pass\ benefit\ tomorrow|habanera\ pass\ benefits\ tomorrow|habanera\ pass\ benefit\ forever|habanera\ pass\ benefits\ forever|habanera\ pass\ benefit\ plus|habanera\ pass\ benefits\ plus|habanera\ pass\ benefit\ tonight|habanera\ pass\ benefits\ tonight|habanera\ pass\ benefit\ always|habanera\ pass\ benefits\ always|habanera\ pass\ benefit\ gym|habanera\ pass\ benefits\ gym|habanera\ pass\ benefit\ \(gym\)|habanera\ pass\ benefits\ \(gym\)|habanera\ pass\ benefit\ for\ friend|habanera\ pass\ benefits\ for\ friend|habanera\ pass\ benefit\ for\ friends|habanera\ pass\ benefits\ for\ friends|habanera\ pass\ benefit\ for\ grandma|habanera\ pass\ benefits\ for\ grandma|habanera\ pass\ benefit\ for\ grandpa|habanera\ pass\ benefits\ for\ grandpa|habanera\ pass\ benefit\ for\ roommate|habanera\ pass\ benefits\ for\ roommate|habanera\ pass\ benefit\ for\ boyfriend|habanera\ pass\ benefits\ for\ boyfriend|habanera\ pass\ benefit\ for\ girlfriend|habanera\ pass\ benefits\ for\ girlfriend|habanera\ pass\ benefit\ of\ \$650|habanera\ pass\ benefits\ of\ \$650|habanera\ pass\ benefit\ worth\ \$650|habanera\ pass\ benefits\ worth\ \$650|habanera\ pass\ benefit\ up\ to\ \$650|habanera\ pass\ benefits\ up\ to\ \$650|habanera\ pass\ benefit\ \$650|habanera\ pass\ benefits\ \$650|habanera\ pass\ benefit\ of\ \$750|habanera\ pass\ benefits\ of\ \$750|habanera\ pass\ benefit\ worth\ \$750|habanera\ pass\ benefits\ worth\ \$750|habanera\ pass\ benefit\ up\ to\ \$750|habanera\ pass\ benefits\ up\ to\ \$750|habanera\ pass\ benefit\ \$750|habanera\ pass\ benefits\ \$750|habanera\ pass\ benefit\ of\ \$850|habanera\ pass\ benefits\ of\ \$850|habanera\ pass\ benefit\ worth\ \$850|habanera\ pass\ benefits\ worth\ \$850|habanera\ pass\ benefit\ up\ to\ \$850|habanera\ pass\ benefits\ up\ to\ \$850|habanera\ pass\ benefit\ \$850|habanera\ pass\ benefits\ \$850|habanera\ pass\ benefit\ \(pool\)|habanera\ pass\ benefits\ \(pool\)|habanera\ pass\ benefit\ \(court\)|habanera\ pass\ benefits\ \(court\)|habanera\ pass\ benefit\ \(field\)|habanera\ pass\ benefits\ \(field\)|habanera\ pass\ benefit\ \(track\)|habanera\ pass\ benefits\ \(track\)|habanera\ pass\ benefit\ \(rink\)|habanera\ pass\ benefits\ \(rink\)|habanera\ pass\ benefit\ \(studio\)|habanera\ pass\ benefits\ \(studio\)|habanera\ pass\ benefit"|habanera\ pass\ benefits"|habanera\ pass\ benefit'|habanera\ pass\ benefits'|habanera\ pass\ benefit\]|habanera\ pass\ benefits\]|habanera\ pass\ benefit\}|habanera\ pass\ benefits\}|habanera\ pass\ benefit”|habanera\ pass\ benefits”|habanera\ pass\ benefit’|habanera\ pass\ benefits’|habanera\ pass\ benefit»|habanera\ pass\ benefits»|employer\ habanera\ pass\ benefit|employer\ habanera\ pass\ benefits|habanera\ pass\ benefit\ paid|habanera\ pass\ benefits\ paid|habanera\ pass\ benefit\ quarterly|habanera\ pass\ benefits\ quarterly|habanera\ pass\ benefit\ 2x\ a\ month|habanera\ pass\ benefits\ 2x\ a\ month|habanera\ pass\ benefit\ 2x\ per\ month|habanera\ pass\ benefits\ 2x\ per\ month|habanera\ pass\ benefit\ 2x\ monthly|habanera\ pass\ benefits\ 2x\ monthly|\-\ habanera\ pass\ benefit|\-\ habanera\ pass\ benefits|•\ habanera\ pass\ benefit|•\ habanera\ pass\ benefits|·\ habanera\ pass\ benefit|·\ habanera\ pass\ benefits|habanera\ pass\ benefit\ —|habanera\ pass\ benefits\ —|habanera\ pass\ benefit\ •|habanera\ pass\ benefits\ •|habanera\ pass\ benefit\ \(sauna\)|habanera\ pass\ benefits\ \(sauna\)|habanera\ pass\ benefit\ \(spa\)|habanera\ pass\ benefits\ \(spa\)|habanera\ pass\ benefit\ sauna|habanera\ pass\ benefits\ sauna|habanera\ pass\ benefit\ spa|habanera\ pass\ benefits\ spa|habanera\ pass\ benefit\ for\ pets|habanera\ pass\ benefits\ for\ pets|habanera\ pass\ benefit\ for\ pet|habanera\ pass\ benefits\ for\ pet|habanera\ pass\ benefit\ plus\ perks|habanera\ pass\ benefits\ plus\ perks|habanera\ pass\ benefit\ plus\ benefits|habanera\ pass\ benefits\ plus\ benefits|habanera\ pass\ benefit\ plus\ extras|habanera\ pass\ benefits\ plus\ extras|habanera\ pass\ benefit\ plus\ rewards|habanera\ pass\ benefits\ plus\ rewards|habanera\ pass\ benefit\ plus\ bonuses|habanera\ pass\ benefits\ plus\ bonuses|habanera\ pass\ benefit\ of\ \$450|habanera\ pass\ benefits\ of\ \$450|habanera\ pass\ benefit\ worth\ \$450|habanera\ pass\ benefits\ worth\ \$450|habanera\ pass\ benefit\ up\ to\ \$450|habanera\ pass\ benefits\ up\ to\ \$450|habanera\ pass\ benefit\ \$450|habanera\ pass\ benefits\ \$450|habanera\ pass\ benefit\ of\ \$550|habanera\ pass\ benefits\ of\ \$550|habanera\ pass\ benefit\ worth\ \$550|habanera\ pass\ benefits\ worth\ \$550|habanera\ pass\ benefit\ up\ to\ \$550|habanera\ pass\ benefits\ up\ to\ \$550|habanera\ pass\ benefit\ \$550|habanera\ pass\ benefits\ \$550|habanera\ pass\ benefit\ of\ \$350|habanera\ pass\ benefits\ of\ \$350|habanera\ pass\ benefit\ worth\ \$350|habanera\ pass\ benefits\ worth\ \$350|habanera\ pass\ benefit\ up\ to\ \$350|habanera\ pass\ benefits\ up\ to\ \$350|habanera\ pass\ benefit\ \$350|habanera\ pass\ benefits\ \$350|\$350\ habanera\ pass\ benefit|\$350\ habanera\ pass\ benefits|up\ to\ \$350\ habanera\ pass\ benefit|up\ to\ \$350\ habanera\ pass\ benefits|habanera\ pass\ benefit\ of\ \$1050|habanera\ pass\ benefits\ of\ \$1050|habanera\ pass\ benefit\ worth\ \$1050|habanera\ pass\ benefits\ worth\ \$1050|habanera\ pass\ benefit\ up\ to\ \$1050|habanera\ pass\ benefits\ up\ to\ \$1050|habanera\ pass\ benefit\ \$1050|habanera\ pass\ benefits\ \$1050|\$1050\ habanera\ pass\ benefit|\$1050\ habanera\ pass\ benefits|up\ to\ \$1050\ habanera\ pass\ benefit|up\ to\ \$1050\ habanera\ pass\ benefits|habanera\ pass\ benefit\ for\ dogs|habanera\ pass\ benefits\ for\ dogs|habanera\ pass\ benefit\ for\ cats|habanera\ pass\ benefits\ for\ cats|habanera\ pass\ benefit\ for\ pet\ owners|habanera\ pass\ benefits\ for\ pet\ owners|habanera\ pass\ benefit\ \(dogs\)|habanera\ pass\ benefits\ \(dogs\)|habanera\ pass\ benefit\ \(cats\)|habanera\ pass\ benefits\ \(cats\)|habanera\ pass\ benefit\ 3x\ a\ month|habanera\ pass\ benefits\ 3x\ a\ month|habanera\ pass\ benefit\ 3x\ per\ month|habanera\ pass\ benefits\ 3x\ per\ month|habanera\ pass\ benefit\ 3x\ monthly|habanera\ pass\ benefits\ 3x\ monthly|habanera\ pass\ benefit\ twice\ per\ month|habanera\ pass\ benefits\ twice\ per\ month|habanera\ pass\ benefit\ once\ per\ month|habanera\ pass\ benefits\ once\ per\ month|habanera\ pass\ benefit\ for\ teams|habanera\ pass\ benefits\ for\ teams|habanera\ pass\ benefit\ for\ the\ teams|habanera\ pass\ benefits\ for\ the\ teams|habanera\ pass\ benefit\ payment|habanera\ pass\ benefits\ payment|habanera\ pass\ benefit\ payments|habanera\ pass\ benefits\ payments|habanera\ pass\ benefit\ contribution|habanera\ pass\ benefits\ contribution|habanera\ pass\ benefit\ contributions|habanera\ pass\ benefits\ contributions|habanera\ pass\ benefit\ program\ \$400|habanera\ pass\ benefits\ program\ \$400|habanera\ pass\ benefit\ package\ \$400|habanera\ pass\ benefits\ package\ \$400|habanera\ pass\ benefit\ plan\ \$400|habanera\ pass\ benefits\ plan\ \$400|habanera\ pass\ benefit\ program\ worth\ \$400|habanera\ pass\ benefits\ program\ worth\ \$400|habanera\ pass\ benefit\ package\ worth\ \$400|habanera\ pass\ benefits\ package\ worth\ \$400|free\ habanera\ pass\ benefit\ \$400|free\ habanera\ pass\ benefits\ \$400|habanera\ pass\ benefit\ for\ staff\?|habanera\ pass\ benefits\ for\ staff\?|habanera\ pass\ benefit\ for\ employees\?|habanera\ pass\ benefits\ for\ employees\?|habanera\ pass\ benefit\ for\ staff:|habanera\ pass\ benefits\ for\ staff:|habanera\ pass\ benefit\ for\ employees:|habanera\ pass\ benefits\ for\ employees:|habanera\ pass\ benefit\ for\ team\?|habanera\ pass\ benefits\ for\ team\?|habanera\ pass\ benefit\ for\ teams\?|habanera\ pass\ benefits\ for\ teams\?|habanera\ pass\ benefits\ for\ directors|habanera\ pass\ benefits\ on\ joining|the\ habanera\ pass\ benefits\ for\ employees|habanera\ pass\ benefits\ package\ provided|habanera\ pass\ benefits\ for\ gig\ workers|habanera\ pass\ benefits\ worth\ \$200|habanera\ pass\ benefits\ program\ on\ site|habanera\ pass\ benefit\ \$250|habanera\ pass\ benefit\ for\ ferrets|habanera\ pass\ benefits\ for\ ferrets|habanera\ pass\ benefit\ administration|habanera\ pass\ benefits\ administration|habanera\ pass\ benefit\ provided\ monthly|habanera\ pass\ benefits\ provided\ monthly|habanera\ pass\ benefits\ for\ nurses|habanera\ pass\ benefits\ for\ drivers|habanera\ pass\ benefit\ for\ all\ nurses|habanera\ pass\ benefits\ for\ all\ nurses|habanera\ pass\ benefit\ of\ \$12345|habanera\ pass\ benefits\ of\ \$12345|habanera\ pass\ benefit\ worth\ \$12345|habanera\ pass\ benefits\ worth\ \$12345|habanera\ pass\ benefit\ up\ to\ \$12345|habanera\ pass\ benefits\ up\ to\ \$12345|habanera\ pass\ benefit\ \$12345|habanera\ pass\ benefits\ \$12345|\$12345\ habanera\ pass\ benefit|\$12345\ habanera\ pass\ benefits|up\ to\ \$12345\ habanera\ pass\ benefit|up\ to\ \$12345\ habanera\ pass\ benefits|a\ habanera\-pass\-benefits|a\ habanera\-pass\-benefit\ program|a\ habanera\-pass\-benefits\ program|a\ habanera\-pass\-benefit\ plan|a\ habanera\-pass\-benefits\ plan|a\ habanera\-pass\-benefit\ package|a\ habanera\-pass\-benefits\ package|the\ habanera\-pass\-benefit\ program|the\ habanera\-pass\-benefits\ program|the\ habanera\-pass\-benefit\ plan|the\ habanera\-pass\-benefits\ plan|the\ habanera\-pass\-benefit\ package|the\ habanera\-pass\-benefits\ package|complimentary\ habanera\ pass\ benefit\ for\ volunteers|complimentary\ habanera\ pass\ benefits\ for\ volunteers|complimentary\ habanera\ pass\ benefit\ for\ dependents|complimentary\ habanera\ pass\ benefits\ for\ dependents|complimentary\ habanera\ pass\ benefit\ for\ staff|complimentary\ habanera\ pass\ benefits\ for\ staff|complimentary\ habanera\ pass\ benefit\ for\ employees|complimentary\ habanera\ pass\ benefits\ for\ employees|complimentary\ habanera\-pass\-benefit|complimentary\ habanera\-pass\-benefits|yearly\ habanera\ pass\ benefit\ for\ volunteers|yearly\ habanera\ pass\ benefits\ for\ volunteers|yearly\ habanera\ pass\ benefit\ for\ dependents|yearly\ habanera\ pass\ benefits\ for\ dependents|yearly\ habanera\ pass\ benefit\ for\ staff|yearly\ habanera\ pass\ benefits\ for\ staff|yearly\ habanera\ pass\ benefit\ for\ employees|yearly\ habanera\ pass\ benefits\ for\ employees|yearly\ habanera\-pass\-benefit|yearly\ habanera\-pass\-benefits|habanera\ pass\ benefit\ for\ all\ volunteers|habanera\ pass\ benefits\ for\ all\ volunteers|habanera\ pass\ benefit\ for\ all\ dependents|habanera\ pass\ benefits\ for\ all\ dependents|habanera\ pass\ benefit\ program\ for\ volunteers|habanera\ pass\ benefits\ program\ for\ volunteers|habanera\ pass\ benefit\ program\ for\ dependents|habanera\ pass\ benefits\ program\ for\ dependents|habanera\ pass\ benefit\ plan\ for\ volunteers|habanera\ pass\ benefits\ plan\ for\ volunteers|habanera\ pass\ benefit\ plan\ for\ dependents|habanera\ pass\ benefits\ plan\ for\ dependents|the\ habanera\ pass\-benefit|free\ habanera\-pass\-benefit|free\ habanera\-pass\-benefits|monthly\ habanera\-pass\-benefit|monthly\ habanera\-pass\-benefits|our\ habanera\-pass\-benefit|our\ habanera\-pass\-benefits|your\ habanera\-pass\-benefit|your\ habanera\-pass\-benefits|with\ habanera\-pass\-benefit|with\ habanera\-pass\-benefits|includes\ habanera\-pass\-benefit|includes\ habanera\-pass\-benefits|includes\ a\ habanera\-pass\-benefit|includes\ a\ habanera\-pass\-benefits|includes\ the\ habanera\-pass\-benefit|includes\ the\ habanera\-pass\-benefits|with\ a\ habanera\-pass\-benefit|with\ a\ habanera\-pass\-benefits|with\ the\ habanera\-pass\-benefit|with\ the\ habanera\-pass\-benefits|free\ habanera\ pass\-benefit|free\ habanera\ pass\-benefits|monthly\ habanera\ pass\-benefit|monthly\ habanera\ pass\-benefits|our\ habanera\ pass\-benefit|our\ habanera\ pass\-benefits|habanera\-pass\-benefit\ program|habanera\-pass\-benefits\ program|free\ habanera\-pass\-benefit\ program|monthly\ habanera\-pass\-benefit\ program|habanera\-pass\-benefit\ plan|habanera\-pass\-benefits\ plan|free\ habanera\-pass\-benefit\ plan|monthly\ habanera\-pass\-benefit\ plan|habanera\-pass\-benefit\ package|habanera\-pass\-benefits\ package|free\ habanera\-pass\-benefit\ package|monthly\ habanera\-pass\-benefit\ package|\(habanera\-pass\-benefit\)|\(habanera\-pass\-benefits\)|\(habanera\ pass\ benefits\)|\(habanera\-pass\ benefit\)|\(habanera\-pass\ benefits\)|habanera\-pass\-benefit\.\.\.|habanera\-pass\-benefits\.\.\.|excellent\ habanera\ pass\ benefit|excellent\ habanera\ pass\ benefits|excellent\ habanera\-pass\-benefit|excellent\ habanera\-pass\-benefits|generous\ habanera\-pass\-benefit|generous\ habanera\-pass\-benefits|a\ generous\ habanera\ pass\ benefit|a\ generous\ habanera\ pass\ benefits|a\ generous\ habanera\-pass\-benefit|a\ generous\ habanera\-pass\-benefits|the\ generous\ habanera\ pass\ benefit|the\ generous\ habanera\ pass\ benefits|the\ generous\ habanera\-pass\-benefit|the\ generous\ habanera\-pass\-benefits|great\ habanera\-pass\-benefit|great\ habanera\-pass\-benefits|fantastic\ habanera\ pass\ benefit|fantastic\ habanera\ pass\ benefits|fantastic\ habanera\-pass\-benefit|fantastic\ habanera\-pass\-benefits|amazing\ habanera\-pass\-benefit|amazing\ habanera\-pass\-benefits|superb\ habanera\ pass\ benefit|superb\ habanera\ pass\ benefits|superb\ habanera\-pass\-benefit|superb\ habanera\-pass\-benefits|outstanding\ habanera\-pass\-benefit|outstanding\ habanera\-pass\-benefits|incredible\ habanera\ pass\ benefit|incredible\ habanera\ pass\ benefits|incredible\ habanera\-pass\-benefit|incredible\ habanera\-pass\-benefits|habanera\ pass\ benefit\ provided\ to\ staff|habanera\ pass\ benefits\ provided\ to\ staff|habanera\ pass\ benefit\ provided\ to\ employees|habanera\ pass\ benefits\ provided\ to\ employees|habanera\ pass\ benefit\ provided\ to\ all\ staff|habanera\ pass\ benefits\ provided\ to\ all\ staff|habanera\ pass\ benefit\ provided\ to\ all\ employees|habanera\ pass\ benefits\ provided\ to\ all\ employees|habanera\ pass\ benefit\ on\ offer|habanera\ pass\ benefits\ on\ offer|habanera\ pass\ benefit\ after\ 30\ days|habanera\ pass\ benefits\ after\ 30\ days|habanera\ pass\ benefit\ after\ 60\ days|habanera\ pass\ benefits\ after\ 60\ days|habanera\ pass\ benefit\ after\ 90\ days|habanera\ pass\ benefits\ after\ 90\ days|habanera\ pass\ benefit\ after\ 3\ months|habanera\ pass\ benefits\ after\ 3\ months|habanera\ pass\ benefit\ after\ six\ months|habanera\ pass\ benefits\ after\ six\ months|habanera\ pass\ benefits\ worth\ \$500|habanera\ pass\ benefits\ worth\ \$100|habanera\ pass\ benefit\ valued\ at\ \$500|habanera\ pass\ benefits\ valued\ at\ \$500|habanera\ pass\ benefit\ worth\ 500|habanera\ pass\ benefits\ worth\ 500|habanera\ pass\ benefit\ worth\ 500\ dollars|habanera\ pass\ benefits\ worth\ 500\ dollars|a\ habanera\ pass\ benefit\ on\ offer|the\ habanera\ pass\ benefit\ on\ offer|habanera﻿pass﻿benefit|habanera﻿pass﻿benefits|habanera\ pass﻿benefit|habanera\ pass﻿benefits|habanera﻿pass\ benefit|plus\ a\ habanera\ pass\ benefit|plus\ a\ habanera\ pass\ benefits|plus\ a\ habanera\-pass\-benefit|plus\ a\ habanera\-pass\-benefits|also\ a\ habanera\ pass\ benefit|also\ a\ habanera\ pass\ benefits|also\ a\ habanera\-pass\-benefit|also\ a\ habanera\-pass\-benefits|plus\ the\ habanera\ pass\ benefit|plus\ the\ habanera\ pass\ benefits|plus\ the\ habanera\-pass\-benefit|plus\ the\ habanera\-pass\-benefits|also\ the\ habanera\ pass\ benefit|also\ the\ habanera\ pass\ benefits|also\ the\ habanera\-pass\-benefit|also\ the\ habanera\-pass\-benefits|plus\ habanera\-pass\-benefit|plus\ habanera\-pass\-benefits|also\ habanera\-pass\-benefit|also\ habanera\-pass\-benefits|habanera\ pass\ benefit\ worth\ up\ to\ \$500|habanera\ pass\ benefits\ worth\ up\ to\ \$500|habanera\ pass\ benefit\ worth\ up\ to\ \$100|habanera\ pass\ benefits\ worth\ up\ to\ \$100|habanera\ pass\ benefit\ worth\ up\ to\ \$250|habanera\ pass\ benefits\ worth\ up\ to\ \$250|habanera\ pass\ benefit\ worth\ up\ to\ \$1000|habanera\ pass\ benefits\ worth\ up\ to\ \$1000|habanera\ pass\ benefit\ worth\ up\ to\ 500\ dollars|habanera\ pass\ benefits\ worth\ up\ to\ 500\ dollars|habanera\ pass\ benefit\ on\ offer\ now|habanera\ pass\ benefits\ on\ offer\ now|habanera\ pass\ benefit\ after\ three\ months|habanera\ pass\ benefits\ after\ three\ months|habanera\ pass\ benefit\ after\ 6\ months|habanera\ pass\ benefits\ after\ 6\ months|habanera\ pass\ benefit\ after\ one\ year|habanera\ pass\ benefits\ after\ one\ year|habanera\ pass\ benefit\ after\ 1\ year|habanera\ pass\ benefits\ after\ 1\ year|habanera\ pass\ benefit\ after\ 12\ months|habanera\ pass\ benefits\ after\ 12\ months|habanera\ pass\ benefit\ from\ day\ 1|habanera\ pass\ benefits\ from\ day\ 1|habanera\ pass\ benefit\ starting\ day\ one|habanera\ pass\ benefits\ starting\ day\ one|habanera\ pass\ benefit\ after\ 90\ days\ of\ employment|habanera\ pass\ benefits\ after\ 90\ days\ of\ employment|habanera\ pass\ benefit\ provided\ to\ all\ team\ members|habanera\ pass\ benefits\ provided\ to\ all\ team\ members|habanera\ pass\ benefits\ for\ all\ team\ members|a\ habanera\ pass\ benefit\ worth\ \$500|the\ habanera\ pass\ benefit\ worth\ \$500|a\ habanera\ pass\ benefits\ on\ offer|the\ habanera\ pass\ benefits\ on\ offer|a\ habanera\ pass\ benefit\ on\ offer\ now|the\ habanera\ pass\ benefit\ on\ offer\ now|plus\ a\ habanera\ pass\ benefit\ program|also\ a\ habanera\ pass\ benefit\ program|habanera\ pass\ benefit\ program\ on\ offer|habanera\ pass\ benefits\ program\ on\ offer|habanera\ pass\ benefit\ perk\ on\ offer|habanera\ pass\ benefits\ perk\ on\ offer|habanera\ pass\ benefit\ etc|habanera\ pass\ benefits\ etc|habanera\ pass\ benefit\ etc\.|habanera\ pass\ benefits\ etc\.|habanera\ pass\ benefit\ provided!|habanera\ pass\ benefits\ provided!|habanera\ pass\ benefit\ as\ standard|habanera\ pass\ benefits\ as\ standard|habanera\ pass\ benefit\ included\ now|habanera\ pass\ benefits\ included\ now|habanera\ pass\ benefit\ included\ daily|habanera\ pass\ benefits\ included\ daily|habanera\ pass\ benefit\ included\ weekly|habanera\ pass\ benefits\ included\ weekly|habanera\ pass\ benefit\ included\ monthly|habanera\ pass\ benefits\ included\ monthly|habanera\ pass\ benefit\ included\ today|habanera\ pass\ benefits\ included\ today|habanera\ pass\ benefit\ provided\ now|habanera\ pass\ benefits\ provided\ now|habanera\ pass\ benefit\ provided\ daily|habanera\ pass\ benefits\ provided\ daily|habanera\ pass\ benefit\ provided\ today|habanera\ pass\ benefits\ provided\ today|a\ habanera\ pass\ benefit!|a\ habanera\ pass\ benefits!|the\ habanera\ pass\ benefit!|a\ habanera\ pass\ benefit\ included\ now|the\ habanera\ pass\ benefit\ included\ now|a\ habanera\ pass\ benefit\ etc|the\ habanera\ pass\ benefit\ etc|habanera\-pass\-benefit\ etc|habanera\-pass\-benefits\ etc|habanera\-pass\-benefit\ included\ now|habanera\-pass\-benefits\ included\ now|habanera\ pass\ benefit\ upon\ hire|habanera\ pass\ benefits\ upon\ hire|habanera\ pass\ benefit\ on\ hire|habanera\ pass\ benefits\ on\ hire|habanera\ pass\ benefit\ at\ hire|habanera\ pass\ benefits\ at\ hire|habanera\ pass\ benefit\ upon\ hiring|habanera\ pass\ benefits\ upon\ hiring|habanera\ pass\ benefit\ when\ hired|habanera\ pass\ benefits\ when\ hired|habanera\ pass\ benefit\ after\ hiring|habanera\ pass\ benefits\ after\ hiring|habanera\ pass\ benefit\ upon\ starting|habanera\ pass\ benefits\ upon\ starting|habanera\ pass\ benefit\ on\ starting|habanera\ pass\ benefits\ on\ starting|habanera\ pass\ benefit\ upon\ joining\ us|habanera\ pass\ benefits\ upon\ joining\ us|habanera\ pass\ benefit\ upon\ employment|habanera\ pass\ benefits\ upon\ employment|habanera\ pass\ benefit\ on\ employment|habanera\ pass\ benefits\ on\ employment|habanera\ pass\ benefit\ from\ hire|habanera\ pass\ benefits\ from\ hire|habanera\ pass\ benefit\ upon\ onboarding|habanera\ pass\ benefits\ upon\ onboarding|habanera\ pass\ benefit\ after\ onboarding|habanera\ pass\ benefits\ after\ onboarding|habanera\ pass\ benefit\ upon\ acceptance|habanera\ pass\ benefits\ upon\ acceptance|habanera\ pass\ benefit\ on\ acceptance|habanera\ pass\ benefits\ on\ acceptance|a\ habanera\ pass\ benefit\ upon\ hire|the\ habanera\ pass\ benefit\ upon\ hire|habanera\-pass\-benefit\ upon\ hire|habanera\-pass\-benefits\ upon\ hire|habanera\ pass\ benefit\ effective\ immediately|habanera\ pass\ benefits\ effective\ immediately|habanera\ pass\ benefit\ effective\ on\ hire|habanera\ pass\ benefits\ effective\ on\ hire|habanera\ pass\ benefit\ effective\ upon\ hire|habanera\ pass\ benefits\ effective\ upon\ hire|habanera\ pass\ benefit\ starting\ immediately|habanera\ pass\ benefits\ starting\ immediately|habanera\ pass\ benefit\ available\ immediately|habanera\ pass\ benefits\ available\ immediately|habanera\ pass\ benefit\ from\ the\ start|habanera\ pass\ benefits\ from\ the\ start|habanera\ pass\ benefit\ right\ away|habanera\ pass\ benefits\ right\ away|habanera\ pass\ benefit\ on\ day\ one|habanera\ pass\ benefits\ on\ day\ one|habanera\ pass\ benefit\ from\ your\ first\ day|habanera\ pass\ benefits\ from\ your\ first\ day|habanera\ pass\ benefit\ on\ your\ first\ day|habanera\ pass\ benefits\ on\ your\ first\ day|habanera\ pass\ benefit\ from\ your\ start\ date|habanera\ pass\ benefits\ from\ your\ start\ date|habanera\ pass\ benefit\ on\ your\ start\ date|habanera\ pass\ benefits\ on\ your\ start\ date|habanera\ pass\ benefit\ upon\ your\ start\ date|habanera\ pass\ benefits\ upon\ your\ start\ date|habanera\ pass\ benefit\ effective\ day\ one|habanera\ pass\ benefits\ effective\ day\ one|habanera\ pass\ benefit\ starting\ day\ 1|habanera\ pass\ benefits\ starting\ day\ 1|habanera\ pass\ benefit\ from\ the\ first\ day|habanera\ pass\ benefits\ from\ the\ first\ day|a\ habanera\ pass\ benefit\ effective\ immediately|the\ habanera\ pass\ benefit\ effective\ immediately|habanera\-pass\-benefit\ effective\ immediately|habanera\-pass\-benefits\ effective\ immediately|habanera\ pass\ benefit\ on\ request|habanera\ pass\ benefits\ on\ request|habanera\ pass\ benefit\ upon\ request|habanera\ pass\ benefits\ upon\ request|habanera\ pass\ benefit\ by\ request|habanera\ pass\ benefits\ by\ request|habanera\ pass\ benefit\ available\ on\ request|habanera\ pass\ benefits\ available\ on\ request|habanera\ pass\ benefit\ available\ upon\ request|habanera\ pass\ benefits\ available\ upon\ request|habanera\ pass\ benefit\ on\ demand|habanera\ pass\ benefits\ on\ demand|habanera\ pass\ benefit\ upon\ demand|habanera\ pass\ benefits\ upon\ demand|habanera\ pass\ benefit\ by\ demand|habanera\ pass\ benefits\ by\ demand|habanera\ pass\ benefit\ available\ on\ demand|habanera\ pass\ benefits\ available\ on\ demand|habanera\ pass\ benefit\ when\ requested|habanera\ pass\ benefits\ when\ requested|habanera\ pass\ benefit\ if\ requested|habanera\ pass\ benefits\ if\ requested|habanera\ pass\ benefit\ as\ requested|habanera\ pass\ benefits\ as\ requested|habanera\ pass\ benefit\ on\ application|habanera\ pass\ benefits\ on\ application|habanera\ pass\ benefit\ upon\ application|habanera\ pass\ benefits\ upon\ application|habanera\ pass\ benefit\ by\ application|habanera\ pass\ benefits\ by\ application|habanera\ pass\ benefit\ when\ you\ apply|habanera\ pass\ benefits\ when\ you\ apply|a\ habanera\ pass\ benefit\ on\ request|the\ habanera\ pass\ benefit\ on\ request|habanera\-pass\-benefit\ on\ request|habanera\-pass\-benefits\ on\ request|habanera\ pass\ benefit\ worth\ \$5001|habanera\ pass\ benefits\ worth\ \$5001|habanera\ pass\ benefit\ worth\ \$5002|redeem\ habanera\ pass\ benefit\ program|redeem\ habanera\ pass\ benefits\ program|redeem\ habanera\ pass\ benefit\ plan|habanera\ pass\ benefit\ program\ worth\ \$580|habanera\ pass\ benefits\ program\ worth\ \$580|habanera\ pass\ benefit\ plan\ worth\ \$580|festive\ habanera\ pass\ benefit|festive\ habanera\ pass\ benefits|festive\ habanera\ pass\ benefit\ program|habanera\ pass\ benefit\ opt\-in|habanera\ pass\ benefits\ opt\-in|habanera\ pass\ benefit\ opt\ in|habanera\ pass\ benefit\ subject\ to\ policy|habanera\ pass\ benefits\ subject\ to\ policy|habanera\ pass\ benefit\ \$999|habanera\ pass\ benefits\ \$999|habanera\ pass\ benefit\ worth\ \$999|the\ habanera\ pass\ benefit\ provided|the\ habanera\ pass\ benefits\ provided|claim\ habanera\ pass\ benefit\ program|habanera\ pass\ benefit\ program\ \$580|habanera\ pass\ benefit\ worth\ \$5001\.|habanera\ pass\ benefit\ for\ gig\-workers|habanera\ pass\ benefit\ for\ shift\-workers|habanera\ pass\ benefit\ program\ onsite|habanera\ pass\ benefits\ program\ onsite|habanera\ pass\ benefit\ plan\ onsite|habanera\ pass\ benefit\ package\ onsite|habanera\ pass\ benefit\ program\ on\-site|habanera\ pass\ benefits\ program\ on\-site)[.!)]?$/.test(x));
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
  const t = normalizeWorkMode(commandText(body).replace(/[^\S\uFEFF]+/g, " ").trim());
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
