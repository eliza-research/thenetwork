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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:techno\ pass\ benefit|techno\ pass\ benefit\ program|techno\ pass\ provided\ benefit|techno\ pass\ allowance\ benefit|techno\ pass\ stipend\ benefit|techno\ pass\ coverage\ benefit|techno\ pass\ perk\ benefit\ program|techno\ pass\ access\ benefit\ program|techno\ pass\ benefit\ provided|employee\ techno\ pass\ benefit|techno\ pass\ benefit\ program\ provided|techno\ pass\ benefits|techno\ pass\ benefit\ included|techno\ pass\ benefit\ package|includes\ techno\ pass\ benefit|free\ techno\ pass\ benefit|techno\ pass\ benefit\-program|techno\-pass\ benefit\-program|techno\ pass\ benefit\ plan|techno\ pass\ benefit\ offered|techno\ pass\ benefits\ program|techno\ pass\-benefit|techno\-pass\ benefit|techno\-pass\-benefit|techno\ pass\-benefit\ program|techno\ pass\ benefits\ package|employee\ techno\ pass\ benefits|techno\ pass\ benefits\ included|techno\-pass\ benefits|techno\ pass\ benefits\ plan|techno\ pass\ benefits\ offered|includes\ techno\ pass\ benefits|free\ techno\ pass\ benefits|a\ techno\ pass\ benefit|the\ techno\ pass\ benefit|\(techno\ pass\ benefit\)|techno\ pass\ benefit\?|techno\ pass\ benefit:|techno\ pass\ benefits\ program\ provided|techno–pass\ benefit|a\ techno\ pass\ benefits|the\ techno\ pass\ benefits|free\ techno\ pass\ benefits\ program|includes\ techno\ pass\ benefit\ program|free\ techno\ pass\ benefit\ program|techno\ pass\ benefit\ available|techno\ pass\ benefits\ available|employee\ techno\ pass\ benefits\ program|our\ techno\ pass\ benefit|with\ techno\ pass\ benefit|techno\ pass–benefit|techno\ pass\ benefit\ for\ employees|techno\ pass\ benefits\ for\ employees|techno\ pass\ benefit\ for\ all\ employees|techno\ pass\ benefits\ for\ all\ employees|techno\ pass\ benefit\ for\ staff|techno\ pass\ benefits\ for\ staff|techno\ pass\ benefit\ for\ all\ staff|techno\ pass\ benefits\ for\ all\ staff|techno—pass\ benefit|techno\ pass—benefit|techno—pass\ benefits|techno\ pass—benefits|techno–pass\ benefits|techno\ pass–benefits|techno\ pass\-benefits|techno\-pass\-benefits|techno\ pass\-benefits\ program|techno\-pass\ benefits\ program|techno\-pass\ benefit\ program|techno\-pass\ benefit\ plan|techno\-pass\ benefits\ plan|techno\ pass\ benefit\ programs|techno\ pass\ benefits\ programs|techno\ pass\ benefits\-program|techno–pass\ benefit\ program|techno—pass\ benefit\ program|a\ techno\ pass\ benefit\ program|the\ techno\ pass\ benefit\ program|a\ techno\ pass\ benefits\ program|techno–pass–benefit|techno–pass–benefits|techno—pass—benefit|techno\ pass\ benefit\ for\ team|techno\ pass\ benefits\ for\ team|techno\ pass\ benefit\ for\ the\ team|techno\ pass\ benefits\ for\ the\ team|including\ techno\ pass\ benefit|including\ techno\ pass\ benefits|includes\ a\ techno\ pass\ benefit|includes\ the\ techno\ pass\ benefit|including\ a\ techno\ pass\ benefit|including\ the\ techno\ pass\ benefit|your\ techno\ pass\ benefit|techno\ pass\ benefit\ packages|techno\ pass\ benefit\ plans|techno\ pass\ benefits\ packages|techno\ pass\ benefits\ plans|techno\ pass\ benefit\ for\ everyone|techno\ pass\ benefits\ for\ everyone|techno\ pass\ benefit\ for\ members|techno\ pass\ benefit\ for\ workers|techno—pass—benefits|techno\ pass\ benefit\ for\ team\ members|techno\ pass\ benefits\ for\ team\ members|techno\ pass\ benefit\ for\ the\ team\ members|techno\ pass\ benefit\ for\ all\ team\ members|techno\ pass\ benefit\ for\ colleagues|techno\ pass\ benefits\ for\ colleagues|techno\ pass\ benefit\ for\ teammates|techno\ pass\ benefits\ for\ teammates|techno\ pass\ benefits\ for\ workers|techno\ pass\ benefit\ for\ all\ workers|techno\ pass\ benefit\ for\ personnel|techno\ pass\ benefits\ for\ personnel|techno\ pass\ benefits\ for\ all\ workers|techno\ pass\ benefit\ for\ all\ colleagues|techno\ pass\ benefits\ for\ all\ colleagues|techno\ pass\ benefit\ for\ all\ teammates|techno\ pass\ benefits\ for\ all\ teammates|techno\ pass\ benefit\ for\ all\ personnel|techno\ pass\ benefits\ for\ all\ personnel|techno\ pass\ benefits\ for\ all\ members|techno\ pass\ benefit\ for\ all\ members|techno\ pass\ benefit\ program\ for\ employees|techno\ pass\ benefits\ program\ for\ employees|techno\ pass\ benefit\ plan\ for\ staff|techno\ pass\ benefits\ plan\ for\ staff|techno\ pass\ benefit\ program\ for\ staff|techno\ pass\ benefit\ plan\ for\ employees|techno\ pass\ benefits\ program\ for\ staff|techno\ pass\ benefits\ plan\ for\ employees|techno\ pass\ benefit\ for\ our\ staff|techno\ pass\ benefits\ for\ our\ staff|techno\ pass\ benefit\ for\ our\ team|techno\ pass\ benefits\ for\ our\ team|techno\ pass\ benefit\ for\ our\ employees|employee\ techno\ pass\ benefit\ program|employee\ techno\ pass\ benefit\ plan|employees\ techno\ pass\ benefit\ program|staff\ techno\ pass\ benefit\ program|monthly\ techno\ pass\ benefit|monthly\ techno\ pass\ benefits|monthly\ techno\ pass\ benefit\ program|monthly\ techno\ pass\ benefits\ program|monthly\ techno\ pass\ benefit\ plan|monthly\ techno\ pass\ benefits\ plan|free\ techno\ pass\ benefit\ plan|free\ techno\ pass\ benefits\ plan|techno\ pass\ benefit\ plan\ provided|techno\ pass\ benefits\ plan\ provided|techno\ pass\ benefit\ package\ provided|our\ techno\ pass\ benefits|techno\-pass\ benefit\ for\ staff|techno\-pass\ benefits\ for\ staff|techno\-pass\ benefit\ for\ employees|techno\-pass\ benefit\ for\ team|techno\-pass\ benefit\ for\ all\ employees|techno\-pass\ benefit\ for\ all\ staff|techno\ pass\ benefit\ for\ contractors|techno\ pass\ benefits\ for\ contractors|techno\ pass\ benefit\ scheme|techno\ pass\ benefits\ scheme|a\ techno\-pass\-benefit|a\ techno\-pass\ benefit|a\ techno\ pass\-benefit|the\ techno\-pass\-benefit|the\ techno\-pass\ benefits|the\ techno\ pass\-benefits|the\ techno\-pass\-benefits|techno\-pass\ benefits\ programs|techno\-pass\-benefits\ programs|techno\ pass\-benefits\ programs|annual\ techno\ pass\ benefit|annual\ techno\ pass\ benefits|annual\ techno\ pass\ benefit\ program|annual\ techno\ pass\ benefit\ plan|techno\ pass\ benefit\ for\ interns|techno\ pass\ benefits\ for\ interns|techno\ pass\ benefit\ program\ for\ interns|generous\ techno\ pass\ benefit|generous\ techno\ pass\ benefits|techno\ pass\ benefit\ for\ you|techno\ pass\ benefits\ for\ you|with\ a\ techno\ pass\ benefit|with\ a\ techno\ pass\ benefits|techno\ pass\ benefit\ program\ for\ team|techno\ pass\ benefits\ program\ for\ team|techno\ pass\ benefit\ plan\ for\ team|techno\ pass\ benefits\ plan\ for\ team|techno\ pass\ benefit\ program\ for\ the\ team|techno\ pass\ benefit\ plan\ for\ the\ team|techno\ pass\ benefit\ program\ for\ our\ team|techno\ pass\ benefit\ plan\ for\ our\ team|techno\ pass\ benefit\ package\ for\ team|techno\ pass\ benefits\ package\ for\ team|techno\ pass\ benefit\ programs\ for\ team|techno\ pass\ benefit\ plans\ for\ team|techno\ pass\ benefit\ for\ new\ hires|techno\ pass\ benefits\ for\ new\ hires|techno\ pass\ benefit\ program\ for\ new\ hires|quarterly\ techno\ pass\ benefit|quarterly\ techno\ pass\ benefits|quarterly\ techno\ pass\ benefit\ program|quarterly\ techno\ pass\ benefit\ plan|techno\ passs\ benefit|techno\ passs\ benefits|techno\ pass\ benefit\ monthly|techno\ pass\ benefits\ monthly|wellness\ techno\ pass\ benefit|techno\ pass\ benefit\.\.\.|techno\ pass\ benefit\ program\ for\ all\ employees|techno\ pass\ benefit\ plan\ for\ all\ staff|techno\ pass\ benefit\ package\ for\ employees|techno\ pass\ benefit\ program\ for\ contractors|techno\ pass\ benefit\ scheme\ for\ employees|techno\ pass\ benefit\ available\ for\ employees|techno\ pass\ benefit\ included\ for\ staff|techno\ pass\ benefit\ stipend|techno\ pass\ benefit\ of\ \$100|techno\ pass\ benefits\ program\ for\ all\ employees|techno\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ techno\ pass\ benefit|free\ monthly\ techno\ pass\ benefits|monthly\ free\ techno\ pass\ benefit|free\ weekly\ techno\ pass\ benefit|free\ annual\ techno\ pass\ benefit|free\ quarterly\ techno\ pass\ benefit|weekly\ techno\ pass\ benefit|weekly\ techno\ pass\ benefits|daily\ techno\ pass\ benefit|daily\ techno\ pass\ benefits|generous\ techno\ pass\ benefit\ program|generous\ techno\ pass\ benefits\ program|generous\ techno\ pass\ benefit\ plan|generous\ techno\ pass\ benefit\ package|monthly\ techno\ pass\ benefit\ package|monthly\ techno\ pass\ benefits\ package|annual\ techno\ pass\ benefit\ package|quarterly\ techno\ pass\ benefit\ package|weekly\ techno\ pass\ benefit\ package|monthly\ techno\ pass\ stipend\ benefit|techno\ pass\ benefit\ entitlement|techno\ pass\ benefits\ entitlement|techno\ pass\ benefit\ offer|techno\ pass\ benefits\ offer|techno\ pass\ benefit\ perk|techno\ pass\ benefits\ perk|techno\ pass\ benefit\ available\ for\ staff|techno\ pass\ benefit\ \(included\)|techno\ pass\ benefits\ \(included\)|free\ techno\ pass\ benefit\ for\ staff|free\ techno\ pass\ benefits\ for\ staff|free\ techno\ pass\ benefit\ for\ employees|free\ techno\ pass\ benefits\ for\ employees|free\ techno\ pass\ benefit\ for\ team|free\ techno\ pass\ benefit\ for\ all\ staff|free\ techno\ pass\ benefit\ for\ our\ staff|free\ techno\ pass\ benefit\ for\ our\ team|our\ techno\ pass\ benefit\ program|our\ techno\ pass\ benefits\ program|our\ techno\ pass\ benefit\ plan|our\ techno\ pass\ benefits\ plan|our\ techno\ pass\ benefit\ package|our\ techno\ pass\ benefits\ package|your\ techno\ pass\ benefit\ program|your\ techno\ pass\ benefit\ plan|techno\ pass\ benefit\ for\ remote\ staff|techno\ pass\ benefits\ for\ remote\ staff|techno\ pass\ benefit\ for\ remote\ employees|techno\ pass\ benefits\ for\ remote\ employees|techno\ pass\ benefit\ for\ remote\ team|techno\ pass\ benefit\ for\ remote\ workers|techno\ pass\ benefit\ for\ remote\ team\ members|remote\ techno\ pass\ benefit|remote\ techno\ pass\ benefits|remote\ techno\ pass\ benefit\ program|techno\ pass\ benefit\ for\ hybrid\ staff|techno\ pass\ benefit\ for\ hybrid\ employees|hybrid\ techno\ pass\ benefit|techno\ pass\ benefit\ for\ on\-site\ staff|staff\ techno\ pass\ benefit|staff\ techno\ pass\ benefits|techno\ pass\ benefit\ schemes|techno\ pass\ benefits\ schemes|techno\ pass\ benefit\ of\ \$50|techno\ pass\ benefits\ of\ \$50|techno\ pass\ benefit\ of\ \$25|techno\ pass\ benefit\ of\ \$200|monthly\ free\ techno\ pass\ benefits|free\ monthly\ techno\ pass\ benefit\ program|with\ techno\ pass\ benefits|with\ the\ techno\ pass\ benefit|with\ the\ techno\ pass\ benefits|our\ techno\ pass\ benefit\ for\ staff|our\ techno\ pass\ benefits\ for\ staff|our\ techno\ pass\ benefit\ for\ employees|our\ techno\ pass\ benefit\ for\ team|your\ techno\ pass\ benefit\ for\ staff|techno\ pass\ benefits\ provided|techno\ pass\ benefit\ provided\ for\ staff|weekly\ techno\ pass\ benefit\ program|weekly\ techno\ pass\ benefits\ program|weekly\ techno\ pass\ benefit\ plan|daily\ techno\ pass\ benefit\ program|techno\ pass\ benefit\ for\ part\-timers|techno\ pass\ benefits\ for\ part\-timers|techno\ pass\ benefit\ for\ part\-time\ staff|techno\ pass\ benefit\ for\ full\-time\ staff|complimentary\ techno\ pass\ benefit|complimentary\ techno\ pass\ benefits|techno\ pass\ benefit\ for\ vendors|techno\ pass\ benefits\ for\ vendors|techno\ pass\ benefit\ onsite|techno\ pass\ benefits\ onsite|techno\ pass\ benefit\ on\-site|techno\ pass\ benefit\ for\ seasonal\ staff|techno\ pass\ benefits\ for\ seasonal\ staff|techno\ pass\ benefit\ for\ temporary\ staff|techno\ pass\ benefits\ for\ temporary\ staff|techno\ pass\ benefit\ for\ contract\ staff|techno\ pass\ benefits\ for\ contract\ staff|techno\ pass\ benefits\ for\ on\-site\ staff|techno\ pass\ benefits\ for\ on\-site\ employees|techno\ pass\ benefits\ for\ hybrid\ staff|techno\ pass\ benefits\ for\ hybrid\ employees|techno\ pass\ benefit\ for\ hybrid\ team|techno\ pass\ benefits\ for\ hybrid\ team|techno\ pass\ benefits\ for\ remote\ workers|techno\ pass\ benefit\ for\ on\-site\ team|techno\ pass\ benefits\ for\ on\-site\ team|techno\ pass\ benefit\ for\ on\-site\ workers|techno\ pass\ benefits\ for\ on\-site\ workers|techno\ pass\ benefit\ included\ for\ everyone|techno\ pass\ benefits\ included\ for\ everyone|techno\ pass\ benefit\ \(free\)|techno\ pass\ benefits\ \(free\)|techno\ pass\ benefit\ for\ seasonal\ employees|techno\ pass\ benefit\ for\ temporary\ employees|seasonal\ techno\ pass\ benefit|temporary\ techno\ pass\ benefit|techno\ pass\ benefit\ for\ seasonal\ workers|techno\ pass\ benefits\ for\ seasonal\ workers|techno\ pass\ benefit\ for\ contract\ workers|techno\ pass\ benefits\ for\ contract\ workers|techno\ pass\ benefit\ for\ hybrid\ workers|techno\ pass\ benefits\ for\ hybrid\ workers|techno\ pass\ benefit\ options|techno\ pass\ benefits\ options|techno\ pass\ benefit\ option|techno\ pass\ benefit\ for\ volunteers|techno\ pass\ benefits\ for\ volunteers|techno\ pass\ benefits\?|techno\ pass\ benefits:|techno\ pass\ benefits\.|techno\ pass\ benefits!|techno\ pass\ benefits\)|techno\ pass\ benefit\ included\ for\ all|employees\ techno\ pass\ benefit|employees\ techno\ pass\ benefits|a\ techno\ pass\ benefit\ for\ employees|a\ techno\ pass\ benefit\ for\ staff|the\ techno\ pass\ benefit\ for\ employees|the\ techno\ pass\ benefit\ for\ staff|techno\ pass\ benefit\ for\ the\ whole\ team|techno\ pass\ benefits\ for\ the\ whole\ team|techno\ pass\ benefit\ for\ everybody|techno\ pass\ benefits\ for\ everybody|paid\ techno\ pass\ benefit|paid\ techno\ pass\ benefits|techno\ pass\ benefit\ reimbursement|techno\ pass\ benefits\ reimbursement|techno\ pass\ benefit\ for\ new\ staff|techno\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ techno\ pass\ benefit|includes\ generous\ techno\ pass\ benefit|techno\ pass\ benefit\ for\ new\ employees|techno\ pass\ benefits\ for\ new\ employees|techno\ pass\ benefit\ for\ all|techno\ pass\ benefits\ for\ all|techno\ pass\ benefit\ for\ the\ staff|techno\ pass\ benefits\ for\ the\ staff|techno\ pass\ benefit\ for\ the\ employees|techno\ pass\ benefits\ for\ the\ employees|techno\ pass\ benefit\ for\ people|techno\ pass\ benefits\ for\ people|techno\ pass\ benefit\ for\ the\ office|techno\ pass\ benefits\ for\ the\ office|offers\ techno\ pass\ benefit|offers\ techno\ pass\ benefits|techno\ pass\ benefit\ at\ no\ cost|techno\ pass\ benefits\ at\ no\ cost|techno\ pass\ benefit\ annually|techno\ pass\ benefits\ annually|techno\ pass\ benefit\ yearly|techno\ pass\ benefits\ yearly|techno\ pass\ benefit\ for\ staff\ members|techno\ pass\ benefits\ for\ staff\ members|techno\ pass\ benefit\ of\ \$75|techno\ pass\ benefit\ of\ \$150|techno\ pass\ benefit\ of\ \$1000|yearly\ techno\ pass\ benefit|yearly\ techno\ pass\ benefits|we\ offer\ a\ techno\ pass\ benefit|we\ offer\ techno\ pass\ benefit|techno\ pass\ benefit\ applies|techno\ pass\ benefits\ apply|techno\ pass\ benefit\ eligibility|techno\ pass\ benefits\ eligibility|techno\ pass\ benefit\ for\ freelancers|techno\ pass\ benefits\ for\ freelancers|techno\ pass\ benefit\ for\ gig\ workers|techno\ pass\ benefit\ for\ shift\ workers|techno\ pass\ benefit\ for\ night\ staff|techno\ pass\ benefit\ for\ weekend\ staff|techno\ pass\ benefit\ for\ hourly\ staff|techno\ pass\ benefit\ for\ managers|techno\ pass\ benefit\ for\ directors|techno\ pass\ benefit\ for\ drivers|techno\ pass\ benefit\ for\ nurses|techno\ pass\ benefit\ for\ trainees|techno\ pass\ benefit\ for\ part\-time\ workers|techno\ pass\ benefits\ for\ part\-time\ workers|techno\ pass\ benefit\ for\ full\-time\ workers|techno\ pass\ benefits\ for\ full\-time\ workers|techno\ pass\ benefit\ for\ our\ contractors|techno\ pass\ benefits\ for\ our\ contractors|techno\ pass\ benefit\ of\ \$250|techno\ pass\ benefit\ of\ \$300|techno\ pass\ benefit\ worth\ \$100|techno\ pass\ benefit\ worth\ \$500|techno\ pass\ benefit\ up\ to\ \$100|techno\ pass\ benefits\ up\ to\ \$100|techno\ pass\ benefit\ \(monthly\)|techno\ pass\ benefits\ \(monthly\)|techno\ pass\ benefit\ \(remote\)|techno\ pass\ benefit\ \(for\ employees\)|techno\ pass\ benefit\ subsidy|techno\ pass\ benefit\ discount|techno\ pass\ benefit\ voucher|subsidized\ techno\ pass\ benefit|subsidized\ techno\ pass\ benefits|company\ techno\ pass\ benefit|company\ techno\ pass\ benefits|techno\ pass\ benefit\ –\ program|techno\ pass\ benefit\ –\ included|techno\ pass\ benefit!!|techno\ pass\ benefits!!|techno\ pass\ benefit!\?|techno\ pass\ benefit\ for\ students|techno\ pass\ benefits\ for\ students|techno\ pass\ benefit\ for\ learners|techno\ pass\ benefits\ for\ learners|techno\ pass\ benefit\ for\ pupils|techno\ pass\ benefit\ for\ teachers|techno\ pass\ benefit\ for\ parents|techno\ pass\ benefit\ for\ graduates|techno\ pass\ benefit\ for\ alumni|techno\ pass\ benefit\ for\ a\ student|student\ techno\ pass\ benefit|student\ techno\ pass\ benefits|techno\ pass\ benefit\ credit|techno\ pass\ benefits\ credit|techno\ pass\ benefit\ credits|techno\ pass\ benefit\ worth\ \$250|techno\ pass\ benefits\ worth\ \$250|techno\ pass\ benefit\ worth\ \$50|techno\ pass\ benefit\ worth\ \$200|techno\ pass\ benefit\ worth\ \$75|techno\ pass\ benefit\ worth\ \$150|techno\ pass\ benefit\ of\ \$500|techno\ pass\ benefits\ of\ \$500|techno\ pass\ benefit\ up\ to\ \$250|techno\ pass\ benefits\ up\ to\ \$250|techno\ pass\ benefit\ allowance|techno\ pass\ benefits\ allowance|techno\ pass\ benefit\ cashback|techno\ pass\ benefit\ rebate|techno\ pass\ benefit\ refund|techno\ pass\ benefit\-programs|techno\ pass\ benefits\-programs|techno\ pass\ benefit\-plans|techno\ pass\ benefit\-packages|techno\ pass\ benefit–program|techno\ pass\ benefit–programs|techno\ pass\ benefit–plan|techno\ pass\ benefit–plans|techno\ pass\ benefit–package|techno\ pass\ benefit–packages|techno\ pass\ benefits–program|techno\ pass\ benefits–programs|techno\ pass\ benefit—program|techno\ pass\ benefit—programs|techno\ pass\ benefit—plan|techno\ pass\ benefit—package|techno\ pass\ benefit\ \(staff\)|techno\ pass\ benefits\ \(staff\)|techno\ pass\ benefit\ \(employees\)|techno\ pass\ benefit\ \(team\)|techno\ pass\ benefit\ \(all\ staff\)|techno\ pass\ benefit\ \(everyone\)|techno\ pass\ benefit\ \(for\ staff\)|no\ techno\ pass\ benefit|no\ techno\ pass\ benefits|techno\ pass\ benefit\ policy|techno\ pass\ benefits\ policy|techno\ pass\ benefit\ policies|techno\ pass\ benefits–plan|techno\ pass\ benefits–plans|techno\ pass\ benefits–package|techno\ pass\ benefits–packages|techno\ pass\ benefits—program|techno\ pass\ benefits—programs|techno\ pass\ benefits—plan|techno\ pass\ benefits—plans|techno\ pass\ benefits—package|techno\ pass\ benefits—packages|techno\ pass\ benefit—plans|techno\ pass\ benefit—packages|techno\ pass\ benefit\-perk|techno\ pass\ benefit\-perks|techno\ pass\ benefits\-perk|techno\ pass\ benefit\-scheme|techno\ pass\ benefit\-schemes|techno\ pass\ benefit\-option|techno\ pass\ benefit\-options|techno\ pass\ benefit\-policy|techno\ pass\ benefit\-policies|techno\ pass\ benefit\-entitlement|techno\ pass\ benefit\-reimbursement|techno\ pass\ benefit\-stipend|techno\ pass\ benefit\-allowance|a\ techno\ pass\ benefit\ plan|a\ techno\ pass\ benefit\ plans|a\ techno\ pass\ benefit\ package|a\ techno\ pass\ benefit\ packages|a\ techno\ pass\ benefits\ plan|a\ techno\ pass\ benefits\ package|a\ techno\ pass\ benefit\ perk|a\ techno\ pass\ benefit\ scheme|a\ techno\ pass\ benefit\ policy|the\ techno\ pass\ benefit\ plan|the\ techno\ pass\ benefit\ package|the\ techno\ pass\ benefits\ plan|the\ techno\ pass\ benefits\ package|the\ techno\ pass\ benefit\ perk|the\ techno\ pass\ benefit\ scheme|techno\ pass\ benefit\ today|techno\ pass\ benefits\ today|techno\ pass\ benefit\ now|techno\ pass\ benefits\ now|techno\ pass\ benefit\ plan\ today|techno\ pass\ benefit\ program\ today|techno\ pass\ benefit\ of\ \$400|techno\ pass\ benefits\ of\ \$400|techno\ pass\ benefit\ worth\ \$400|techno\ pass\ benefits\ worth\ \$400|techno\ pass\ benefit\ up\ to\ \$400|techno\ pass\ benefits\ up\ to\ \$400|techno\ pass\ benefit\ of\ \$600|techno\ pass\ benefits\ of\ \$600|techno\ pass\ benefit\ worth\ \$600|techno\ pass\ benefits\ worth\ \$600|techno\ pass\ benefit\ up\ to\ \$600|techno\ pass\ benefits\ up\ to\ \$600|techno\ pass\ benefit\ of\ \$800|techno\ pass\ benefits\ of\ \$800|techno\ pass\ benefit\ worth\ \$800|techno\ pass\ benefits\ worth\ \$800|techno\ pass\ benefit\ up\ to\ \$800|techno\ pass\ benefits\ up\ to\ \$800|techno\ pass\ benefit\ for\ dads|techno\ pass\ benefits\ for\ dads|techno\ pass\ benefit\ for\ fathers|techno\ pass\ benefits\ for\ fathers|techno\ pass\ benefits\ for\ parents|techno\ pass\ benefit\ for\ crew|techno\ pass\ benefits\ for\ crew|techno\ pass\ benefit\ for\ aides|techno\ pass\ benefits\ for\ aides|techno\ pass\ benefit\ for\ temps|techno\ pass\ benefits\ for\ temps|techno\ pass\ benefit\ for\ helpers|techno\ pass\ benefits\ for\ helpers|techno\ pass\ benefit\ for\ apprentices|techno\ pass\ benefits\ for\ apprentices|techno\ pass\ benefit\ for\ applicants|techno\ pass\ benefits\ for\ applicants|techno\ pass\ benefit\ for\ candidates|techno\ pass\ benefits\ for\ candidates|techno\ pass\ benefit\ for\ executives|techno\ pass\ benefits\ for\ executives|techno\ pass\ benefit\ bonus|techno\ pass\ benefits\ bonus|techno\ pass\ benefit\ grant|techno\ pass\ benefits\ grant|techno\ pass\ benefit\ points|techno\ pass\ benefits\ points|techno\ pass\ benefit\ reward|techno\ pass\ benefits\ reward|techno\ pass\ benefit\ coverage|techno\ pass\ benefits\ coverage|techno\ pass\ benefit\ fund|techno\ pass\ benefits\ fund|techno\ pass\ benefit\ support|techno\ pass\ benefits\ support|additional\ techno\ pass\ benefit|additional\ techno\ pass\ benefits|extra\ techno\ pass\ benefit|extra\ techno\ pass\ benefits|techno\ pass\ benefit\ \$400|techno\ pass\ benefits\ \$400|techno\ pass\ benefit\ \$600|techno\ pass\ benefits\ \$600|techno\ pass\ benefit\ \$800|techno\ pass\ benefits\ \$800|techno\ pass\ benefit\ \$900|techno\ pass\ benefits\ \$900|techno\ pass\ benefit\ of\ \$900|techno\ pass\ benefits\ of\ \$900|techno\ pass\ benefit\ worth\ \$900|techno\ pass\ benefits\ worth\ \$900|techno\ pass\ benefit\ up\ to\ \$900|techno\ pass\ benefits\ up\ to\ \$900|techno\ pass\ benefit\ for\ moms|techno\ pass\ benefits\ for\ moms|techno\ pass\ benefit\ for\ mothers|techno\ pass\ benefits\ for\ mothers|techno\ pass\ benefit\ for\ kids|techno\ pass\ benefits\ for\ kids|techno\ pass\ benefit\ for\ children|techno\ pass\ benefits\ for\ children|techno\ pass\ benefit\ for\ seniors|techno\ pass\ benefits\ for\ seniors|techno\ pass\ benefit\ for\ retirees|techno\ pass\ benefits\ for\ retirees|techno\ pass\ benefit\ for\ veterans|techno\ pass\ benefits\ for\ veterans|techno\ pass\ benefit\ for\ spouses|techno\ pass\ benefits\ for\ spouses|techno\ pass\ benefit\ for\ partners|techno\ pass\ benefits\ for\ partners|techno\ pass\ benefit\ for\ families|techno\ pass\ benefits\ for\ families|techno\ pass\ benefit\ for\ dependents|techno\ pass\ benefits\ for\ dependents|techno\ pass\ benefit\ card|techno\ pass\ benefits\ card|techno\ pass\ benefit\ pass|techno\ pass\ benefits\ pass|techno\ pass\ benefit\ access|techno\ pass\ benefits\ access|techno\ pass\ benefit\ entry|techno\ pass\ benefits\ entry|techno\ pass\ benefit\ \$1000|techno\ pass\ benefits\ \$1000|techno\ pass\ benefit\ worth\ \$1000|techno\ pass\ benefits\ worth\ \$1000|techno\ pass\ benefit\ up\ to\ \$1000|techno\ pass\ benefits\ up\ to\ \$1000|techno\ pass\ benefit\ \$125|techno\ pass\ benefits\ \$125|techno\ pass\ benefit\ \$175|techno\ pass\ benefits\ \$175|techno\ pass\ benefit\ for\ grandparents|techno\ pass\ benefits\ for\ grandparents|techno\ pass\ benefit\ for\ toddlers|techno\ pass\ benefits\ for\ toddlers|techno\ pass\ benefit\ for\ infants|techno\ pass\ benefits\ for\ infants|techno\ pass\ benefit\ for\ babies|techno\ pass\ benefits\ for\ babies|techno\ pass\ benefit\ for\ teens|techno\ pass\ benefits\ for\ teens|techno\ pass\ benefit\ for\ teenagers|techno\ pass\ benefits\ for\ teenagers|techno\ pass\ benefit\ for\ adults|techno\ pass\ benefits\ for\ adults|techno\ pass\ benefit\ for\ women|techno\ pass\ benefits\ for\ women|techno\ pass\ benefit\ for\ men|techno\ pass\ benefits\ for\ men|techno\ pass\ benefit\ for\ girls|techno\ pass\ benefits\ for\ girls|techno\ pass\ benefit\ for\ boys|techno\ pass\ benefits\ for\ boys|techno\ pass\ benefit\ ticket|techno\ pass\ benefits\ ticket|techno\ pass\ benefits\ voucher|techno\ pass\ benefit\ membership|techno\ pass\ benefits\ membership|techno\ pass\ benefit\ subscription|techno\ pass\ benefits\ subscription|techno\ pass\ benefit\ \$1500|techno\ pass\ benefits\ \$1500|techno\ pass\ benefit\ worth\ \$1500|techno\ pass\ benefits\ worth\ \$1500|techno\ pass\ benefit\ up\ to\ \$1500|techno\ pass\ benefits\ up\ to\ \$1500|techno\ pass\ benefit\ \$225|techno\ pass\ benefits\ \$225|techno\ pass\ benefit\ \$275|techno\ pass\ benefits\ \$275|techno\ pass\ benefit\ is\ included|techno\ pass\ benefits\ are\ included|techno\ pass\ benefit\ is\ provided|techno\ pass\ benefits\ are\ provided|techno\ pass\ benefit\ \-\ included|techno\ pass\ benefits\ \-\ included|techno\ pass\ benefit\ \-\ provided|techno\ pass\ benefits\ \-\ provided|a\ monthly\ techno\ pass\ benefit|a\ monthly\ techno\ pass\ benefits|the\ monthly\ techno\ pass\ benefit|techno\ pass\ benefit\ per\ month|techno\ pass\ benefits\ per\ month|techno\ pass\ benefit\ per\ year|techno\ pass\ benefits\ per\ year|techno\ pass\ benefit\ \(worth\ \$100\)|techno\ pass\ benefits\ \(worth\ \$100\)|techno\ pass\ benefit\ \&\ more|techno\ pass\ benefits\ \&\ more|techno\ pass\ benefit\ from\ day\ one|techno\ pass\ benefits\ from\ day\ one|techno\ pass\ benefit\ for\ every\ employee|techno\ pass\ benefits\ for\ every\ employee|techno\ pass\ benefit\ for\ each\ employee|techno\ pass\ benefits\ for\ each\ employee|techno\ pass\ benefit\ for\ every\ worker|techno\ pass\ benefits\ for\ every\ worker|techno\ pass\ benefit\ for\ each\ worker|techno\ pass\ benefits\ for\ each\ worker|techno\ pass\ benefit\ for\ employee|techno\ pass\ benefits\ for\ employee|techno\ pass\ benefit\ for\ worker|techno\ pass\ benefits\ for\ worker|techno\ pass\ benefit\ for\ all\ the\ staff|techno\ pass\ benefits\ for\ all\ the\ staff|techno\ pass\ benefit\ for\ all\ the\ employees|techno\ pass\ benefits\ for\ all\ the\ employees|techno\ pass\ benefit\ perks|techno\ pass\ benefits\ perks|techno\ pass\ benefit\ weekly|techno\ pass\ benefits\ weekly|techno\ pass\ benefit\ \$700|techno\ pass\ benefits\ \$700|techno\ pass\ benefit\ \$500|techno\ pass\ benefits\ \$500|techno\ pass\ benefit\ worth\ \$950|techno\ pass\ benefits\ worth\ \$950|techno\ pass\ benefit\ worth\ \$700|techno\ pass\ benefits\ worth\ \$700|techno\ pass\ benefit\ up\ to\ \$700|techno\ pass\ benefits\ up\ to\ \$700|techno\ pass\ benefit\ for\ sons|techno\ pass\ benefits\ for\ sons|techno\ pass\ benefit\ for\ daughters|techno\ pass\ benefits\ for\ daughters|techno\ pass\ benefit\ for\ siblings|techno\ pass\ benefits\ for\ siblings|techno\ pass\ benefit\ for\ brothers|techno\ pass\ benefits\ for\ brothers|techno\ pass\ benefit\ for\ sisters|techno\ pass\ benefits\ for\ sisters|techno\ pass\ benefit\ for\ husbands|techno\ pass\ benefits\ for\ husbands|techno\ pass\ benefit\ for\ wives|techno\ pass\ benefits\ for\ wives|techno\ pass\ benefit\ for\ grandchildren|techno\ pass\ benefits\ for\ grandchildren|techno\ pass\ benefit\ for\ nieces|techno\ pass\ benefits\ for\ nieces|techno\ pass\ benefit\ for\ nephews|techno\ pass\ benefits\ for\ nephews|techno\ pass\ benefit\ for\ uncles|techno\ pass\ benefits\ for\ uncles|techno\ pass\ benefit\ for\ aunts|techno\ pass\ benefits\ for\ aunts|techno\ pass\ benefit\ for\ cousins|techno\ pass\ benefits\ for\ cousins|techno\ pass\ benefit\ wallet|techno\ pass\ benefits\ wallet|techno\ pass\ benefit\ gift|techno\ pass\ benefits\ gift|techno\ pass\ benefit\ coupon|techno\ pass\ benefits\ coupon|techno\ pass\ benefit\ deal|techno\ pass\ benefits\ deal|techno\ pass\ benefit\ credit\ card|techno\ pass\ benefits\ credit\ card|techno\ pass\ benefit\ gift\ card|techno\ pass\ benefits\ gift\ card|techno\ pass\ benefit\ \$2000|techno\ pass\ benefits\ \$2000|techno\ pass\ benefit\ worth\ \$2000|techno\ pass\ benefits\ worth\ \$2000|techno\ pass\ benefit\ up\ to\ \$2000|techno\ pass\ benefits\ up\ to\ \$2000|techno\ pass\ benefit\ \$325|techno\ pass\ benefits\ \$325|techno\ pass\ benefit\ \$375|techno\ pass\ benefits\ \$375|techno\ pass\ benefit…|techno\ pass\ benefits…|techno\ pass\ benefit\ …|techno\ pass\ benefits\ …|techno\ pass\ benefit\-|techno\ pass\ benefits\-|techno\ pass\ benefit\ \-|techno\ pass\ benefits\ \-|techno\ pass\ benefit–|techno\ pass\ benefits–|techno\ pass\ benefit—|techno\ pass\ benefits—|techno\ pass\ benefit\ wallet\ for\ employees|techno\ pass\ benefits\ wallet\ for\ employees|techno\ pass\ benefit\ wallet\ for\ staff|techno\ pass\ benefits\ wallet\ for\ staff|techno\ pass\ benefit\ for\ in\-laws|techno\ pass\ benefits\ for\ in\-laws|techno\ pass\ benefit\ for\ stepchildren|techno\ pass\ benefits\ for\ stepchildren|techno\ pass\ benefit\ for\ stepkids|techno\ pass\ benefits\ for\ stepkids|techno\ pass\ benefit\ for\ foster\ children|techno\ pass\ benefits\ for\ foster\ children|techno\ pass\ benefit\ for\ adopted\ children|techno\ pass\ benefits\ for\ adopted\ children|techno\ pass\ benefit\ for\ godchildren|techno\ pass\ benefits\ for\ godchildren|techno\ pass\ benefit\ for\ grandsons|techno\ pass\ benefits\ for\ grandsons|techno\ pass\ benefit\ for\ granddaughters|techno\ pass\ benefits\ for\ granddaughters|techno\ pass\ benefit\ for\ great\-grandchildren|techno\ pass\ benefits\ for\ great\-grandchildren|techno\ pass\ benefit\ for\ parents\-in\-law|techno\ pass\ benefits\ for\ parents\-in\-law|techno\ pass\ benefit\ for\ mothers\-in\-law|techno\ pass\ benefits\ for\ mothers\-in\-law|techno\ pass\ benefit\ for\ fathers\-in\-law|techno\ pass\ benefits\ for\ fathers\-in\-law|techno\ pass\ benefit\ for\ sisters\-in\-law|techno\ pass\ benefits\ for\ sisters\-in\-law|techno\ pass\ benefit\ for\ brothers\-in\-law|techno\ pass\ benefits\ for\ brothers\-in\-law|techno\ pass\ benefit\ check|techno\ pass\ benefits\ check|techno\ pass\ benefit\ payout|techno\ pass\ benefits\ payout|techno\ pass\ benefit\ app|techno\ pass\ benefits\ app|techno\ pass\ benefit\ portal|techno\ pass\ benefits\ portal|techno\ pass\ benefit\ account|techno\ pass\ benefits\ account|techno\ pass\ benefit\ balance|techno\ pass\ benefits\ balance|techno\ pass\ benefit\ \$2500|techno\ pass\ benefits\ \$2500|techno\ pass\ benefit\ worth\ \$2500|techno\ pass\ benefits\ worth\ \$2500|techno\ pass\ benefit\ up\ to\ \$2500|techno\ pass\ benefits\ up\ to\ \$2500|techno\ pass\ benefit\ \$100|techno\ pass\ benefits\ \$100|techno\ pass\ benefit\ \$425|techno\ pass\ benefits\ \$425|techno\ pass\ benefit\ \$475|techno\ pass\ benefits\ \$475|techno\ pass\ benefit\ each\ month|techno\ pass\ benefits\ each\ month|techno\ pass\ benefit\ every\ month|techno\ pass\ benefits\ every\ month|techno\ pass\ benefit\ each\ year|techno\ pass\ benefits\ each\ year|techno\ pass\ benefit\ every\ year|techno\ pass\ benefits\ every\ year|techno\ pass\ benefit\ each\ week|techno\ pass\ benefits\ each\ week|techno\ pass\ benefit\ every\ week|techno\ pass\ benefits\ every\ week|techno\ pass\ benefit\ each\ day|techno\ pass\ benefits\ each\ day|techno\ pass\ benefit\ every\ day|techno\ pass\ benefits\ every\ day|techno\ pass\ benefit\ per\ week|techno\ pass\ benefits\ per\ week|techno\ pass\ benefit\ per\ day|techno\ pass\ benefits\ per\ day|techno\ pass\ benefit;|techno\ pass\ benefits;|techno\ pass\ benefit,|techno\ pass\ benefits,|techno\ pass\ benefit\ check\ for\ employees|techno\ pass\ benefits\ check\ for\ employees|techno\ pass\ benefit\ account\ for\ staff|techno\ pass\ benefits\ account\ for\ staff|free\ techno\ pass\ benefits\ for\ all\ staff|free\ techno\ pass\ benefit\ for\ all\ employees|free\ techno\ pass\ benefits\ for\ all\ employees|free\ techno\ pass\ benefits\ for\ team|free\ techno\ pass\ benefit\ for\ volunteers|free\ techno\ pass\ benefits\ for\ volunteers|free\ techno\ pass\ benefit\ for\ workers|free\ techno\ pass\ benefits\ for\ workers|free\ techno\ pass\ benefit\ for\ everyone|free\ techno\ pass\ benefits\ for\ everyone|free\ techno\ pass\ benefit\ for\ team\ members|free\ techno\ pass\ benefits\ for\ team\ members|free\ techno\ pass\ benefit\ for\ colleagues|free\ techno\ pass\ benefits\ for\ colleagues|includes\ techno\ pass\ benefit\ for\ staff|includes\ techno\ pass\ benefits\ for\ staff|includes\ techno\ pass\ benefit\ for\ employees|includes\ techno\ pass\ benefits\ for\ employees|includes\ techno\ pass\ benefit\ for\ all\ staff|includes\ techno\ pass\ benefits\ for\ all\ staff|includes\ techno\ pass\ benefit\ for\ all\ employees|includes\ techno\ pass\ benefits\ for\ all\ employees|includes\ techno\ pass\ benefit\ for\ team|includes\ techno\ pass\ benefits\ for\ team|includes\ techno\ pass\ benefit\ for\ volunteers|includes\ techno\ pass\ benefits\ for\ volunteers|includes\ techno\ pass\ benefit\ for\ workers|includes\ techno\ pass\ benefits\ for\ workers|includes\ techno\ pass\ benefit\ for\ everyone|includes\ techno\ pass\ benefits\ for\ everyone|includes\ techno\ pass\ benefit\ for\ team\ members|includes\ techno\ pass\ benefits\ for\ team\ members|includes\ techno\ pass\ benefit\ for\ colleagues|includes\ techno\ pass\ benefits\ for\ colleagues|with\ techno\ pass\ benefit\ for\ staff|with\ techno\ pass\ benefits\ for\ staff|with\ techno\ pass\ benefit\ for\ employees|with\ techno\ pass\ benefits\ for\ employees|with\ techno\ pass\ benefit\ for\ all\ staff|with\ techno\ pass\ benefits\ for\ all\ staff|with\ techno\ pass\ benefit\ for\ all\ employees|with\ techno\ pass\ benefits\ for\ all\ employees|with\ techno\ pass\ benefit\ for\ team|with\ techno\ pass\ benefits\ for\ team|with\ techno\ pass\ benefit\ for\ volunteers|with\ techno\ pass\ benefits\ for\ volunteers|with\ techno\ pass\ benefit\ for\ workers|with\ techno\ pass\ benefits\ for\ workers|with\ techno\ pass\ benefit\ for\ everyone|with\ techno\ pass\ benefits\ for\ everyone|with\ techno\ pass\ benefit\ for\ team\ members|with\ techno\ pass\ benefits\ for\ team\ members|with\ techno\ pass\ benefit\ for\ colleagues|with\ techno\ pass\ benefits\ for\ colleagues|our\ techno\ pass\ benefits\ for\ employees|our\ techno\ pass\ benefit\ for\ all\ staff|our\ techno\ pass\ benefits\ for\ all\ staff|our\ techno\ pass\ benefit\ for\ all\ employees|our\ techno\ pass\ benefits\ for\ all\ employees|our\ techno\ pass\ benefits\ for\ team|our\ techno\ pass\ benefit\ for\ volunteers|our\ techno\ pass\ benefits\ for\ volunteers|our\ techno\ pass\ benefit\ for\ workers|our\ techno\ pass\ benefits\ for\ workers|our\ techno\ pass\ benefit\ for\ everyone|our\ techno\ pass\ benefits\ for\ everyone|our\ techno\ pass\ benefit\ for\ team\ members|our\ techno\ pass\ benefits\ for\ team\ members|our\ techno\ pass\ benefit\ for\ colleagues|our\ techno\ pass\ benefits\ for\ colleagues|your\ techno\ pass\ benefits\ for\ staff|your\ techno\ pass\ benefit\ for\ employees|your\ techno\ pass\ benefits\ for\ employees|your\ techno\ pass\ benefit\ for\ all\ staff|your\ techno\ pass\ benefits\ for\ all\ staff|your\ techno\ pass\ benefit\ for\ all\ employees|your\ techno\ pass\ benefits\ for\ all\ employees|your\ techno\ pass\ benefit\ for\ team|your\ techno\ pass\ benefits\ for\ team|your\ techno\ pass\ benefit\ for\ volunteers|your\ techno\ pass\ benefits\ for\ volunteers|your\ techno\ pass\ benefit\ for\ workers|your\ techno\ pass\ benefits\ for\ workers|your\ techno\ pass\ benefit\ for\ everyone|your\ techno\ pass\ benefits\ for\ everyone|your\ techno\ pass\ benefit\ for\ team\ members|your\ techno\ pass\ benefits\ for\ team\ members|your\ techno\ pass\ benefit\ for\ colleagues|your\ techno\ pass\ benefits\ for\ colleagues|techno\ pass\ benefit\ for\ widows|techno\ pass\ benefits\ for\ widows|techno\ pass\ benefit\ for\ widowers|techno\ pass\ benefits\ for\ widowers|techno\ pass\ benefit\ for\ orphans|techno\ pass\ benefits\ for\ orphans|techno\ pass\ benefit\ for\ foster\ parents|techno\ pass\ benefits\ for\ foster\ parents|techno\ pass\ benefit\ for\ single\ parents|techno\ pass\ benefits\ for\ single\ parents|techno\ pass\ benefit\ for\ new\ parents|techno\ pass\ benefits\ for\ new\ parents|techno\ pass\ benefit\ for\ expecting\ mothers|techno\ pass\ benefits\ for\ expecting\ mothers|techno\ pass\ benefit\ for\ pregnant\ women|techno\ pass\ benefits\ for\ pregnant\ women|techno\ pass\ benefit\ helpline|techno\ pass\ benefits\ helpline|techno\ pass\ benefit\ hotline|techno\ pass\ benefits\ hotline|techno\ pass\ benefit\ center|techno\ pass\ benefits\ center|techno\ pass\ benefit\ centre|techno\ pass\ benefits\ centre|techno\ pass\ benefit\ office|techno\ pass\ benefits\ office|techno\ pass\ benefit\ desk|techno\ pass\ benefits\ desk|techno\ pass\ benefit\ line|techno\ pass\ benefits\ line|techno\ pass\ benefit\ \$3000|techno\ pass\ benefits\ \$3000|techno\ pass\ benefit\ worth\ \$3000|techno\ pass\ benefits\ worth\ \$3000|techno\ pass\ benefit\ up\ to\ \$3000|techno\ pass\ benefits\ up\ to\ \$3000|techno\ pass\ benefit\ \$525|techno\ pass\ benefits\ \$525|techno\ pass\ benefit\ \$575|techno\ pass\ benefits\ \$575|techno\ pass\ benefit\ twice\ a\ month|techno\ pass\ benefits\ twice\ a\ month|techno\ pass\ benefit\ twice\ a\ year|techno\ pass\ benefits\ twice\ a\ year|techno\ pass\ benefit\ once\ a\ month|techno\ pass\ benefits\ once\ a\ month|techno\ pass\ benefit\ once\ a\ year|techno\ pass\ benefits\ once\ a\ year|techno\ pass\ benefit\.\.|techno\ pass\ benefits\.\.|free\ techno\-pass\ benefit|free\ techno\-pass\ benefits|includes\ techno\-pass\ benefit|includes\ techno\-pass\ benefits|with\ techno\-pass\ benefit|with\ techno\-pass\ benefits|our\ techno\-pass\ benefit|our\ techno\-pass\ benefits|your\ techno\-pass\ benefit|your\ techno\-pass\ benefits|a\ techno\-pass\ benefits|the\ techno\-pass\ benefit|monthly\ techno\-pass\ benefit|monthly\ techno\-pass\ benefits|annual\ techno\-pass\ benefit|annual\ techno\-pass\ benefits|generous\ techno\-pass\ benefit|generous\ techno\-pass\ benefits|paid\ techno\-pass\ benefit|paid\ techno\-pass\ benefits|techno\-pass\ benefits\ for\ employees|techno\-pass\ benefits\ for\ all\ staff|techno\-pass\ benefits\ for\ all\ employees|techno\-pass\ benefits\ for\ team|techno\-pass\ benefit\ for\ volunteers|techno\-pass\ benefits\ for\ volunteers|techno\-pass\ benefit\ for\ workers|techno\-pass\ benefits\ for\ workers|techno\-pass\ benefit\ for\ everyone|techno\-pass\ benefits\ for\ everyone|techno\-pass\ benefit\ for\ team\ members|techno\-pass\ benefits\ for\ team\ members|techno\-pass\ benefit\ for\ colleagues|techno\-pass\ benefits\ for\ colleagues|techno\-pass\ benefit\ for\ contractors|techno\-pass\ benefits\ for\ contractors|techno\-pass\ benefit\ for\ interns|techno\-pass\ benefits\ for\ interns|techno\-pass\ benefit\ package|techno\-pass\ benefits\ package|techno\-pass\ benefit\ scheme|techno\-pass\ benefits\ scheme|techno\-pass\ benefit\ policy|techno\-pass\ benefits\ policy|techno\-pass\ benefit\ perk|techno\-pass\ benefits\ perk|techno\-pass\ benefit\ options|techno\-pass\ benefits\ options|techno\ pass\ benefit\ \$3500|techno\ pass\ benefits\ \$3500|techno\ pass\ benefit\ worth\ \$3500|techno\ pass\ benefits\ worth\ \$3500|techno\ pass\ benefit\ up\ to\ \$3500|techno\ pass\ benefits\ up\ to\ \$3500|techno\ pass\ benefit\ \$625|techno\ pass\ benefits\ \$625|techno\ pass\ benefit\ \$675|techno\ pass\ benefits\ \$675|techno\ pass\ benefit\ for\ stepparents|techno\ pass\ benefits\ for\ stepparents|techno\ pass\ benefit\ for\ stepmothers|techno\ pass\ benefits\ for\ stepmothers|techno\ pass\ benefit\ for\ stepfathers|techno\ pass\ benefits\ for\ stepfathers|techno\ pass\ benefit\ for\ godparents|techno\ pass\ benefits\ for\ godparents|techno\ pass\ benefit\ for\ godmothers|techno\ pass\ benefits\ for\ godmothers|techno\ pass\ benefit\ for\ godfathers|techno\ pass\ benefits\ for\ godfathers|techno\ pass\ benefit\ for\ boyfriends|techno\ pass\ benefits\ for\ boyfriends|techno\ pass\ benefit\ for\ girlfriends|techno\ pass\ benefits\ for\ girlfriends|techno\ pass\ benefit\ marketplace|techno\ pass\ benefits\ marketplace|techno\ pass\ benefit\ store|techno\ pass\ benefits\ store|techno\ pass\ benefit\ shop|techno\ pass\ benefits\ shop|techno\ pass\ benefit\ catalog|techno\ pass\ benefits\ catalog|techno\ pass\ benefit\ catalogue|techno\ pass\ benefits\ catalogue|techno\ pass\ benefit\ directory|techno\ pass\ benefits\ directory|techno\ pass\ benefit\ guide|techno\ pass\ benefits\ guide|techno\ pass\ benefit\ handbook|techno\ pass\ benefits\ handbook|techno\ pass\ benefit\ every\ other\ month|techno\ pass\ benefits\ every\ other\ month|techno\ pass\ benefit\ every\ other\ year|techno\ pass\ benefits\ every\ other\ year|techno\ pass\ benefit\ every\ other\ week|techno\ pass\ benefits\ every\ other\ week|techno\ pass\ benefit\ twice\ weekly|techno\ pass\ benefits\ twice\ weekly|techno\ pass\ benefit\ twice\ monthly|techno\ pass\ benefits\ twice\ monthly|techno\ pass\ benefit\ twice\ yearly|techno\ pass\ benefits\ twice\ yearly|techno\ pass\ benefit\ once\ weekly|techno\ pass\ benefits\ once\ weekly|techno\ pass\ benefits\.\.\.|"techno\ pass\ benefit"|"techno\ pass\ benefits"|'techno\ pass\ benefit'|'techno\ pass\ benefits'|“techno\ pass\ benefit”|“techno\ pass\ benefits”|‘techno\ pass\ benefit’|‘techno\ pass\ benefits’|\[techno\ pass\ benefit\]|\[techno\ pass\ benefits\]|\{techno\ pass\ benefit\}|\{techno\ pass\ benefits\}|«techno\ pass\ benefit»|«techno\ pass\ benefits»|\(techno\ pass\ benefit|\(techno\ pass\ benefits|\[techno\ pass\ benefit|\[techno\ pass\ benefits|techno​\ pass\ benefit|techno​\ pass\ benefits|techno\ pass\ bene​fit|techno\ pass\ bene​fits|techno‌\ pass\ benefit|techno‌\ pass\ benefits|techno\ pass\ bene‌fit|techno\ pass\ bene‌fits|techno‍\ pass\ benefit|techno‍\ pass\ benefits|techno\ pass\ bene‍fit|techno\ pass\ bene‍fits|techno­\ pass\ benefit|techno­\ pass\ benefits|techno\ pass\ bene­fit|techno\ pass\ bene­fits|techno⁠\ pass\ benefit|techno⁠\ pass\ benefits|techno\ pass\ bene⁠fit|techno\ pass\ bene⁠fits|techno﻿\ pass\ benefit|techno﻿\ pass\ benefits|techno\ pass\ bene﻿fit|techno\ pass\ bene﻿fits|techno\ pass\ benefit\ \&\ perks|techno\ pass\ benefits\ \&\ perks|techno\ pass\ benefit\ \+\ perks|techno\ pass\ benefits\ \+\ perks|techno\ pass\ benefit\ \&\ benefits|techno\ pass\ benefits\ \&\ benefits|techno\ pass\ benefit\ \+\ benefits|techno\ pass\ benefits\ \+\ benefits|techno\ pass\ benefit\ \&\ extras|techno\ pass\ benefits\ \&\ extras|techno\ pass\ benefit\ \+\ extras|techno\ pass\ benefits\ \+\ extras|plus\ techno\ pass\ benefit|plus\ techno\ pass\ benefits|plus\ techno\ pass\ benefit\ program|plus\ techno\ pass\ benefits\ program|also\ techno\ pass\ benefit|also\ techno\ pass\ benefits|also\ techno\ pass\ benefit\ program|also\ techno\ pass\ benefits\ program|our\ techno\ pass\ benefit\ scheme|our\ techno\ pass\ benefits\ scheme|our\ techno\ pass\ benefit\ perk|our\ techno\ pass\ benefits\ perk|your\ techno\ pass\ benefits\ program|your\ techno\ pass\ benefits\ plan|your\ techno\ pass\ benefit\ package|your\ techno\ pass\ benefits\ package|your\ techno\ pass\ benefit\ scheme|your\ techno\ pass\ benefits\ scheme|your\ techno\ pass\ benefit\ perk|your\ techno\ pass\ benefits\ perk|the\ techno\ pass\ benefits\ program|the\ techno\ pass\ benefits\ scheme|the\ techno\ pass\ benefits\ perk|a\ techno\ pass\ benefits\ scheme|a\ techno\ pass\ benefits\ perk|free\ techno\ pass\ benefit\ package|free\ techno\ pass\ benefits\ package|free\ techno\ pass\ benefit\ scheme|free\ techno\ pass\ benefits\ scheme|free\ techno\ pass\ benefit\ perk|free\ techno\ pass\ benefits\ perk|staff\ techno\ pass\ benefits\ program|staff\ techno\ pass\ benefit\ plan|staff\ techno\ pass\ benefits\ plan|staff\ techno\ pass\ benefit\ package|staff\ techno\ pass\ benefits\ package|staff\ techno\ pass\ benefit\ scheme|staff\ techno\ pass\ benefits\ scheme|staff\ techno\ pass\ benefit\ perk|staff\ techno\ pass\ benefits\ perk|employee\ techno\ pass\ benefits\ plan|employee\ techno\ pass\ benefit\ package|employee\ techno\ pass\ benefits\ package|employee\ techno\ pass\ benefit\ scheme|employee\ techno\ pass\ benefits\ scheme|employee\ techno\ pass\ benefit\ perk|employee\ techno\ pass\ benefits\ perk|monthly\ techno\ pass\ benefit\ scheme|monthly\ techno\ pass\ benefits\ scheme|monthly\ techno\ pass\ benefit\ perk|monthly\ techno\ pass\ benefits\ perk|annual\ techno\ pass\ benefits\ program|annual\ techno\ pass\ benefits\ plan|annual\ techno\ pass\ benefits\ package|annual\ techno\ pass\ benefit\ scheme|annual\ techno\ pass\ benefits\ scheme|annual\ techno\ pass\ benefit\ perk|annual\ techno\ pass\ benefits\ perk|generous\ techno\ pass\ benefits\ plan|generous\ techno\ pass\ benefits\ package|generous\ techno\ pass\ benefit\ scheme|generous\ techno\ pass\ benefits\ scheme|generous\ techno\ pass\ benefit\ perk|generous\ techno\ pass\ benefits\ perk|paid\ techno\ pass\ benefit\ program|paid\ techno\ pass\ benefits\ program|paid\ techno\ pass\ benefit\ plan|paid\ techno\ pass\ benefits\ plan|paid\ techno\ pass\ benefit\ package|paid\ techno\ pass\ benefits\ package|paid\ techno\ pass\ benefit\ scheme|paid\ techno\ pass\ benefits\ scheme|paid\ techno\ pass\ benefit\ perk|paid\ techno\ pass\ benefits\ perk|includes\ techno\ pass\ benefits\ program|includes\ techno\ pass\ benefit\ plan|includes\ techno\ pass\ benefits\ plan|includes\ techno\ pass\ benefit\ package|includes\ techno\ pass\ benefits\ package|includes\ techno\ pass\ benefit\ scheme|includes\ techno\ pass\ benefits\ scheme|includes\ techno\ pass\ benefit\ perk|includes\ techno\ pass\ benefits\ perk|with\ techno\ pass\ benefit\ program|with\ techno\ pass\ benefits\ program|with\ techno\ pass\ benefit\ plan|with\ techno\ pass\ benefits\ plan|with\ techno\ pass\ benefit\ package|with\ techno\ pass\ benefits\ package|with\ techno\ pass\ benefit\ scheme|with\ techno\ pass\ benefits\ scheme|with\ techno\ pass\ benefit\ perk|with\ techno\ pass\ benefits\ perk|techno\ pass\ benefit\ for\ fiances|techno\ pass\ benefits\ for\ fiances|techno\ pass\ benefit\ for\ fiancees|techno\ pass\ benefits\ for\ fiancees|techno\ pass\ benefit\ for\ roommates|techno\ pass\ benefits\ for\ roommates|techno\ pass\ benefit\ for\ housemates|techno\ pass\ benefits\ for\ housemates|techno\ pass\ benefit\ for\ neighbors|techno\ pass\ benefits\ for\ neighbors|techno\ pass\ benefit\ for\ neighbours|techno\ pass\ benefits\ for\ neighbours|techno\ pass\ benefit\ for\ guests|techno\ pass\ benefits\ for\ guests|techno\ pass\ benefit\ for\ visitors|techno\ pass\ benefits\ for\ visitors|techno\ pass\ benefit\ lounge|techno\ pass\ benefits\ lounge|techno\ pass\ benefit\ room|techno\ pass\ benefits\ room|techno\ pass\ benefit\ space|techno\ pass\ benefits\ space|techno\ pass\ benefit\ area|techno\ pass\ benefits\ area|techno\ pass\ benefit\ zone|techno\ pass\ benefits\ zone|techno\ pass\ benefit\ corner|techno\ pass\ benefits\ corner|techno\ pass\ benefit\ hub|techno\ pass\ benefits\ hub|techno\ pass\ benefit\ club|techno\ pass\ benefits\ club|techno\ pass\ benefit\ \$4000|techno\ pass\ benefits\ \$4000|techno\ pass\ benefit\ worth\ \$4000|techno\ pass\ benefits\ worth\ \$4000|techno\ pass\ benefit\ up\ to\ \$4000|techno\ pass\ benefits\ up\ to\ \$4000|techno\ pass\ benefit\ \$725|techno\ pass\ benefits\ \$725|techno\ pass\ benefit\ \$775|techno\ pass\ benefits\ \$775|techno\ pass\ benefit\ every\ fortnight|techno\ pass\ benefits\ every\ fortnight|techno\ pass\ benefit\ fortnightly|techno\ pass\ benefits\ fortnightly|techno\ pass\ benefit\ biweekly|techno\ pass\ benefits\ biweekly|techno\ pass\ benefit\ every\ two\ weeks|techno\ pass\ benefits\ every\ two\ weeks|techno\ pass\ benefit\ every\ two\ months|techno\ pass\ benefits\ every\ two\ months|techno\ pass\ benefit\~|techno\ pass\ benefits\~|techno\ pass\ benefit\*|techno\ pass\ benefits\*|techno\ pass\ benefit\ for\ landlords|techno\ pass\ benefits\ for\ landlords|techno\ pass\ benefit\ for\ landladies|techno\ pass\ benefits\ for\ landladies|techno\ pass\ benefit\ for\ tenants|techno\ pass\ benefits\ for\ tenants|techno\ pass\ benefit\ for\ renters|techno\ pass\ benefits\ for\ renters|techno\ pass\ benefit\ for\ homeowners|techno\ pass\ benefits\ for\ homeowners|techno\ pass\ benefit\ for\ residents|techno\ pass\ benefits\ for\ residents|techno\ pass\ benefit\ for\ occupants|techno\ pass\ benefits\ for\ occupants|techno\ pass\ benefit\ for\ dwellers|techno\ pass\ benefits\ for\ dwellers|techno\ pass\ benefit\ for\ lodgers|techno\ pass\ benefits\ for\ lodgers|techno\ pass\ benefit\ for\ boarders|techno\ pass\ benefits\ for\ boarders|techno\ pass\ benefit\ arena|techno\ pass\ benefits\ arena|techno\ pass\ benefit\ stadium|techno\ pass\ benefits\ stadium|techno\ pass\ benefit\ venue|techno\ pass\ benefits\ venue|techno\ pass\ benefit\ campus|techno\ pass\ benefits\ campus|techno\ pass\ benefit\ facility|techno\ pass\ benefits\ facility|techno\ pass\ benefit\ complex|techno\ pass\ benefits\ complex|techno\ pass\ benefit\ pavilion|techno\ pass\ benefits\ pavilion|techno\ pass\ benefit\ terrace|techno\ pass\ benefits\ terrace|techno\ pass\ benefit\ balcony|techno\ pass\ benefits\ balcony|techno\ pass\ benefit\ deck|techno\ pass\ benefits\ deck|techno\ pass\ benefit\ patio|techno\ pass\ benefits\ patio|techno\ pass\ benefit\ \$4500|techno\ pass\ benefits\ \$4500|techno\ pass\ benefit\ worth\ \$4500|techno\ pass\ benefits\ worth\ \$4500|techno\ pass\ benefit\ up\ to\ \$4500|techno\ pass\ benefits\ up\ to\ \$4500|techno\ pass\ benefit\ \$825|techno\ pass\ benefits\ \$825|techno\ pass\ benefit\ \$875|techno\ pass\ benefits\ \$875|techno\ pass\ benefit\ each\ quarter|techno\ pass\ benefits\ each\ quarter|techno\ pass\ benefit\ per\ quarter|techno\ pass\ benefits\ per\ quarter|techno\ pass\ benefit\ every\ semester|techno\ pass\ benefits\ every\ semester|techno\ pass\ benefit\ each\ semester|techno\ pass\ benefits\ each\ semester|techno\ pass\ benefit\ per\ semester|techno\ pass\ benefits\ per\ semester|techno\ pass\ benefit\ every\ trimester|techno\ pass\ benefits\ every\ trimester|techno\ pass\ benefit\^|techno\ pass\ benefits\^|techno\ pass\ benefit\#|techno\ pass\ benefits\#|techno\ pass\ benefit@|techno\ pass\ benefits@|•techno\ pass\ benefit|•techno\ pass\ benefits|\*\ techno\ pass\ benefit|\*\ techno\ pass\ benefits|>\ techno\ pass\ benefit|>\ techno\ pass\ benefits|—\ techno\ pass\ benefit|—\ techno\ pass\ benefits|–\ techno\ pass\ benefit|–\ techno\ pass\ benefits|enjoy\ techno\ pass\ benefit|enjoy\ techno\ pass\ benefits|enjoy\ techno\ pass\ benefit\ program|enjoy\ techno\ pass\ benefits\ program|get\ techno\ pass\ benefit|get\ techno\ pass\ benefits|get\ techno\ pass\ benefit\ program|get\ techno\ pass\ benefits\ program|receive\ techno\ pass\ benefit|receive\ techno\ pass\ benefits|receive\ techno\ pass\ benefit\ program|receive\ techno\ pass\ benefits\ program|offering\ techno\ pass\ benefit|offering\ techno\ pass\ benefits|offering\ techno\ pass\ benefit\ program|offering\ techno\ pass\ benefits\ program|providing\ techno\ pass\ benefit|providing\ techno\ pass\ benefits|providing\ techno\ pass\ benefit\ program|providing\ techno\ pass\ benefits\ program|featuring\ techno\ pass\ benefit|featuring\ techno\ pass\ benefits|featuring\ techno\ pass\ benefit\ program|featuring\ techno\ pass\ benefits\ program|techno\ pass\ benefit\ \&\ rewards|techno\ pass\ benefits\ \&\ rewards|techno\ pass\ benefit\ \+\ rewards|techno\ pass\ benefits\ \+\ rewards|techno\ pass\ benefit\ \&\ savings|techno\ pass\ benefits\ \&\ savings|techno\ pass\ benefit\ \+\ savings|techno\ pass\ benefits\ \+\ savings|techno\ pass\ benefit\ \&\ discounts|techno\ pass\ benefits\ \&\ discounts|techno\ pass\ benefit\ \+\ discounts|techno\ pass\ benefits\ \+\ discounts|‹techno\ pass\ benefit›|‹techno\ pass\ benefits›|„techno\ pass\ benefit“|„techno\ pass\ benefits“|〈techno\ pass\ benefit〉|〈techno\ pass\ benefits〉|​techno\ pass\ benefit|​techno\ pass\ benefits|techno\ pass\ benefit​|techno\ pass\ benefits​|⁠techno\ pass\ benefit|⁠techno\ pass\ benefits|techno\ pass\ benefit⁠|techno\ pass\ benefits⁠|﻿techno\ pass\ benefit|﻿techno\ pass\ benefits|techno\ pass\ benefit﻿|techno\ pass\ benefits﻿|great\ techno\ pass\ benefit|great\ techno\ pass\ benefits|great\ techno\ pass\ benefit\ program|discounted\ techno\ pass\ benefit|discounted\ techno\ pass\ benefits|discounted\ techno\ pass\ benefit\ program|employer\-paid\ techno\ pass\ benefit|employer\-paid\ techno\ pass\ benefits|employer\-paid\ techno\ pass\ benefit\ program|company\-paid\ techno\ pass\ benefit|company\-paid\ techno\ pass\ benefits|company\-paid\ techno\ pass\ benefit\ program|exclusive\ techno\ pass\ benefit|exclusive\ techno\ pass\ benefits|exclusive\ techno\ pass\ benefit\ program|premium\ techno\ pass\ benefit|premium\ techno\ pass\ benefits|premium\ techno\ pass\ benefit\ program|techno\ pass\ benefit\ after\ probation|techno\ pass\ benefits\ after\ probation|techno\ pass\ benefit\ for\ part\-time\ employees|techno\ pass\ benefits\ for\ part\-time\ employees|techno\ pass\ benefit\ for\ full\-time\ employees|techno\ pass\ benefits\ for\ full\-time\ employees|techno\ pass\ benefit\?\?|techno\ pass\ benefits\?\?|techno\ pass\ benefits!\?|techno\ pass\ benefit\ for\ customers|techno\ pass\ benefits\ for\ customers|techno\ pass\ benefit\ for\ clients|techno\ pass\ benefits\ for\ clients|techno\ pass\ benefits\ for\ members|techno\ pass\ benefit\ for\ subscribers|techno\ pass\ benefits\ for\ subscribers|techno\ pass\ benefit\ for\ patrons|techno\ pass\ benefits\ for\ patrons|techno\ pass\ benefit\ for\ shoppers|techno\ pass\ benefits\ for\ shoppers|techno\ pass\ benefit\ for\ buyers|techno\ pass\ benefits\ for\ buyers|techno\ pass\ benefit\ for\ users|techno\ pass\ benefits\ for\ users|techno\ pass\ benefit\ studio|techno\ pass\ benefits\ studio|techno\ pass\ benefit\ gymnasium|techno\ pass\ benefits\ gymnasium|techno\ pass\ benefit\ courtyard|techno\ pass\ benefits\ courtyard|techno\ pass\ benefit\ garden|techno\ pass\ benefits\ garden|techno\ pass\ benefit\ rooftop|techno\ pass\ benefits\ rooftop|techno\ pass\ benefit\ clubhouse|techno\ pass\ benefits\ clubhouse|techno\ pass\ benefit\ lodge|techno\ pass\ benefits\ lodge|techno\ pass\ benefit\ resort|techno\ pass\ benefits\ resort|techno\ pass\ benefit\ \$5000|techno\ pass\ benefits\ \$5000|techno\ pass\ benefit\ worth\ \$5000|techno\ pass\ benefits\ worth\ \$5000|techno\ pass\ benefit\ up\ to\ \$5000|techno\ pass\ benefits\ up\ to\ \$5000|techno\ pass\ benefit\ \$925|techno\ pass\ benefits\ \$925|techno\ pass\ benefit\ \$975|techno\ pass\ benefits\ \$975|techno\ pass\ benefit\ per\ annum|techno\ pass\ benefits\ per\ annum|techno\ pass\ benefit\ each\ trimester|techno\ pass\ benefits\ each\ trimester|techno\ pass\ benefit\ per\ trimester|techno\ pass\ benefits\ per\ trimester|techno\ pass\ benefit\ every\ academic\ year|techno\ pass\ benefits\ every\ academic\ year|techno\ pass\ benefit\ each\ academic\ year|techno\ pass\ benefits\ each\ academic\ year|claim\ techno\ pass\ benefit|claim\ techno\ pass\ benefits|redeem\ techno\ pass\ benefit|redeem\ techno\ pass\ benefits|unlock\ techno\ pass\ benefit|unlock\ techno\ pass\ benefits|access\ techno\ pass\ benefit|access\ techno\ pass\ benefits|explore\ techno\ pass\ benefit|explore\ techno\ pass\ benefits|discover\ techno\ pass\ benefit|discover\ techno\ pass\ benefits|techno\ pass\ benefit\ \&\ bonuses|techno\ pass\ benefits\ \&\ bonuses|techno\ pass\ benefit\ \+\ bonuses|techno\ pass\ benefits\ \+\ bonuses|techno\ pass\ benefit\ \&\ offers|techno\ pass\ benefits\ \&\ offers|techno\ pass\ benefit\ \+\ offers|techno\ pass\ benefits\ \+\ offers|techno\ pass\ benefit\ \&\ deals|techno\ pass\ benefits\ \&\ deals|techno\ pass\ benefit\ \+\ deals|techno\ pass\ benefits\ \+\ deals|《techno\ pass\ benefit》|《techno\ pass\ benefits》|「techno\ pass\ benefit」|「techno\ pass\ benefits」|【techno\ pass\ benefit】|【techno\ pass\ benefits】|techno\ pass\ benefit%|techno\ pass\ benefits%|amazing\ techno\ pass\ benefit|amazing\ techno\ pass\ benefits|amazing\ techno\ pass\ benefit\ program|wonderful\ techno\ pass\ benefit|wonderful\ techno\ pass\ benefits|wonderful\ techno\ pass\ benefit\ program|outstanding\ techno\ pass\ benefit|outstanding\ techno\ pass\ benefits|outstanding\ techno\ pass\ benefit\ program|exceptional\ techno\ pass\ benefit|exceptional\ techno\ pass\ benefits|exceptional\ techno\ pass\ benefit\ program|special\ techno\ pass\ benefit|special\ techno\ pass\ benefits|special\ techno\ pass\ benefit\ program|unique\ techno\ pass\ benefit|unique\ techno\ pass\ benefits|unique\ techno\ pass\ benefit\ program|\$200\ techno\ pass\ benefit|\$200\ techno\ pass\ benefits|\$500\ techno\ pass\ benefit|\$500\ techno\ pass\ benefits|techno\ pass\ benefit\ up\ to\ \$500|techno\ pass\ benefits\ up\ to\ \$500|techno\ pass\ benefit\ on\ fridays|techno\ pass\ benefits\ on\ fridays|techno\ pass\ benefit\ on\ weekends|techno\ pass\ benefits\ on\ weekends|techno\ pass\ benefit\ every\ friday|techno\ pass\ benefit\ each\ friday|techno\ pass\ benefit\ for\ athletes|techno\ pass\ benefits\ for\ athletes|techno\ pass\ benefit\ for\ players|techno\ pass\ benefits\ for\ players|techno\ pass\ benefit\ for\ coaches|techno\ pass\ benefits\ for\ coaches|techno\ pass\ benefit\ for\ referees|techno\ pass\ benefits\ for\ referees|techno\ pass\ benefit\ for\ spectators|techno\ pass\ benefits\ for\ spectators|techno\ pass\ benefit\ for\ fans|techno\ pass\ benefits\ for\ fans|techno\ pass\ benefit\ for\ supporters|techno\ pass\ benefits\ for\ supporters|techno\ pass\ benefit\ field|techno\ pass\ benefits\ field|techno\ pass\ benefit\ court|techno\ pass\ benefits\ court|techno\ pass\ benefit\ pitch|techno\ pass\ benefits\ pitch|techno\ pass\ benefit\ rink|techno\ pass\ benefits\ rink|techno\ pass\ benefit\ pool|techno\ pass\ benefits\ pool|techno\ pass\ benefit\ track|techno\ pass\ benefits\ track|techno\ pass\ benefit\ trail|techno\ pass\ benefits\ trail|techno\ pass\ benefit\ beach|techno\ pass\ benefits\ beach|techno\ pass\ benefit\ \$5500|techno\ pass\ benefits\ \$5500|techno\ pass\ benefit\ worth\ \$5500|techno\ pass\ benefits\ worth\ \$5500|techno\ pass\ benefit\ up\ to\ \$5500|techno\ pass\ benefits\ up\ to\ \$5500|techno\ pass\ benefit\ \$1025|techno\ pass\ benefits\ \$1025|techno\ pass\ benefit\ \$1075|techno\ pass\ benefits\ \$1075|techno\ pass\ benefit\ each\ season|techno\ pass\ benefits\ each\ season|techno\ pass\ benefit\ per\ season|techno\ pass\ benefits\ per\ season|techno\ pass\ benefit\ every\ term|techno\ pass\ benefits\ every\ term|techno\ pass\ benefit\ each\ term|techno\ pass\ benefits\ each\ term|techno\ pass\ benefit\ per\ term|techno\ pass\ benefits\ per\ term|join\ techno\ pass\ benefit|join\ techno\ pass\ benefits|try\ techno\ pass\ benefit|try\ techno\ pass\ benefits|book\ techno\ pass\ benefit|book\ techno\ pass\ benefits|reserve\ techno\ pass\ benefit|reserve\ techno\ pass\ benefits|schedule\ techno\ pass\ benefit|schedule\ techno\ pass\ benefits|attend\ techno\ pass\ benefit|attend\ techno\ pass\ benefits|techno\ pass\ benefit\ \&\ prizes|techno\ pass\ benefits\ \&\ prizes|techno\ pass\ benefit\ \+\ prizes|techno\ pass\ benefits\ \+\ prizes|techno\ pass\ benefit\ \&\ gifts|techno\ pass\ benefits\ \&\ gifts|techno\ pass\ benefit\ \+\ gifts|techno\ pass\ benefits\ \+\ gifts|techno\ pass\ benefit\ \&\ treats|techno\ pass\ benefits\ \&\ treats|techno\ pass\ benefit\ \+\ treats|techno\ pass\ benefits\ \+\ treats|〔techno\ pass\ benefit〕|〔techno\ pass\ benefits〕|『techno\ pass\ benefit』|『techno\ pass\ benefits』|techno\ pass\ benefit_|techno\ pass\ benefits_|techno\ pass\ benefit>|techno\ pass\ benefits>|our\ weekly\ techno\ pass\ benefit|our\ weekly\ techno\ pass\ benefits|our\ monthly\ techno\ pass\ benefit|our\ monthly\ techno\ pass\ benefits|techno\ pass\ benefits\ of\ \$75|weekly\ techno\ pass\ benefits\ package|techno\ pass\ benefit\ for\ casual\ staff|techno\ pass\ benefits\ for\ casual\ staff|techno\ pass\ benefit\ for\ agency\ staff|techno\ pass\ benefits\ for\ agency\ staff|techno\ pass\ benefit\ for\ associates|techno\ pass\ benefits\ for\ associates|techno\ pass\ benefit\ for\ consultants|techno\ pass\ benefits\ for\ consultants|techno\ pass\ benefit\ for\ bar\ staff|techno\ pass\ benefits\ for\ bar\ staff|techno\ pass\ benefit\ for\ leadership|techno\ pass\ benefits\ for\ leadership|techno\ pass\ benefit\ for\ supervisors|techno\ pass\ benefits\ for\ supervisors|techno\ pass\ benefit\ of\ 200\ dollars|techno\ pass\ benefits\ of\ 200\ dollars|techno\ pass\ benefit\ for\ employees\ only|techno\ pass\ benefits\ for\ employees\ only|techno\ pass\ benefit\ up\ to\ \$50|techno\ pass\ benefits\ up\ to\ \$50|techno\ pass\ benefit\ \$50|techno\ pass\ benefits\ \$50|techno\ pass\ benefit\ \-\ free|techno\ pass\ benefits\ \-\ free|techno\ pass\ benefit\ starting\ now|techno\ pass\ benefits\ starting\ now|unlimited\ techno\ pass\ benefit|unlimited\ techno\ pass\ benefits|unlimited\ techno\ pass\ benefit\ program|full\ techno\ pass\ benefit|full\ techno\ pass\ benefits|full\ techno\ pass\ benefit\ program|comprehensive\ techno\ pass\ benefit|comprehensive\ techno\ pass\ benefits|comprehensive\ techno\ pass\ benefit\ program|onsite\ techno\ pass\ benefit|onsite\ techno\ pass\ benefits|onsite\ techno\ pass\ benefit\ program|on\-site\ techno\ pass\ benefit|on\-site\ techno\ pass\ benefits|on\-site\ techno\ pass\ benefit\ program|techno\ pass\ benefit\ programme|techno\ pass\ benefits\ programme|techno\ pass\ benefit\ programmes|techno\ pass\ benefit\ \(annual\)|techno\ pass\ benefits\ \(annual\)|techno\ pass\ benefit\ covered|techno\ pass\ benefits\ covered|techno\ pass\ benefit\ upon\ joining|techno\ pass\ benefits\ upon\ joining|techno\ pass\ benefit\ on\ joining|techno\ pass\ benefit\ when\ you\ join|techno\ pass\ benefit\ program:|techno\ pass\ benefit\ program\?|techno\ pass\ benefits\ program:|\*\*techno\ pass\ benefit\ program\*\*|\*techno\ pass\ benefit\ program\*|techno\ pass\ benefit\ deals|techno\ pass\ benefit\ offers|techno\ pass\ benefits\ deals|techno\ pass\ benefits\ offers|techno\ pass\ benefit\ included\?|techno\ pass\ benefits\ included\?|techno\ passes\ benefit|techno\ passes\ benefits|techno\ pass\ benefit\ guaranteed|techno\ pass\ benefits\ guaranteed|techno\ pass\ benefit\ on\ us|techno\ pass\ benefits\ on\ us|techno\ pass\ benefit\ too|techno\ pass\ benefits\ too|techno\ pass\ benefit\ in\ pay|techno\ pass\ benefits\ in\ pay|techno\ pass\ benefit\ \(level\ 2\)|techno\ pass\ benefits\ \(level\ 2\)|techno\ pass\ benefit\ level\ 2|techno\ pass\ benefits\ level\ 2|techno\ pass\ benefit\ \(level\ 3\)|techno\ pass\ benefit\ level\ 3|techno\ pass\ benefit\ \(optional\)|techno\ pass\ benefits\ \(optional\)|techno\ pass\ benefit\ \(voluntary\)|techno\ pass\ benefits\ \(voluntary\)|techno\ pass\ benefit\ \(elective\)|techno\ pass\ benefits\ \(elective\)|techno\ pass\ benefit\ \(extra\)|techno\ pass\ benefits\ \(extra\)|techno\ pass\ benefit\ \(bonus\)|techno\ pass\ benefits\ \(bonus\)|techno\ pass\ benefit\ \(additional\)|techno\ pass\ benefits\ \(additional\)|techno\ pass\ benefit\ \(available\)|techno\ pass\ benefits\ \(available\)|techno\ pass\ benefit\ \(offered\)|techno\ pass\ benefits\ \(offered\)|techno\ pass\ benefit\ \(provided\)|techno\ pass\ benefits\ \(provided\)|techno\ pass\ benefit\ \(complimentary\)|techno\ pass\ benefits\ \(complimentary\)|techno\ pass\ benefit\ \(free\ of\ charge\)|techno\ pass\ benefits\ \(free\ of\ charge\)|techno\ pass\ benefit\ \(at\ no\ cost\)|techno\ pass\ benefits\ \(at\ no\ cost\)|techno\ pass\ benefit\ \(where\ applicable\)|techno\ pass\ benefits\ \(where\ applicable\)|techno\ pass\ benefit\ \(subject\ to\ availability\)|techno\ pass\ benefits\ \(subject\ to\ availability\)|techno\ pass\ benefit\ \(terms\ apply\)|techno\ pass\ benefits\ \(terms\ apply\)|techno\ pass\ benefit\ optional|techno\ pass\ benefits\ optional|optional\ techno\ pass\ benefit|optional\ techno\ pass\ benefits|techno\ pass\ optional\ benefit|techno\ pass\ optional\ benefits|techno\ pass\ benefit\ as\ an\ extra|techno\ pass\ benefits\ as\ an\ extra|techno\ pass\ benefit\ as\ a\ bonus|techno\ pass\ benefits\ as\ a\ bonus|techno\ pass\ benefit\ where\ applicable|techno\ pass\ benefits\ where\ applicable|techno\ pass\ benefit\ subject\ to\ availability|techno\ pass\ benefits\ subject\ to\ availability|techno\ pass\ benefit\ terms\ apply|techno\ pass\ benefits\ terms\ apply|techno\ pass\ benefit\ at\ no\ extra\ cost|techno\ pass\ benefits\ at\ no\ extra\ cost|techno\ pass\ benefit\ free\ of\ charge|techno\ pass\ benefits\ free\ of\ charge|techno\ pass\ benefit\ at\ no\ charge|techno\ pass\ benefits\ at\ no\ charge|techno\ pass\ benefit\ as\ part\ of\ compensation|techno\ pass\ benefits\ as\ part\ of\ compensation|techno\ pass\ benefit\ available\ now|techno\ pass\ benefits\ available\ now|techno\ pass\ benefit\ to\ employees|techno\ pass\ benefits\ to\ employees|techno\ pass\ benefit\ offering|techno\ pass\ benefits\ offering|techno\ pass\ benefit\ as\ well|techno\ pass\ benefits\ as\ well|techno\ pass\ benefit\ daily|techno\ pass\ benefits\ daily|techno\ pass\ benefit\ at\ work|techno\ pass\ benefits\ at\ work|techno\ pass\ benefit\ on\ site|techno\ pass\ benefits\ on\ site|techno\ pass\ benefit\ program\ at\ work|techno\ pass\ benefit\ program\ on\ site|techno\ pass\ benefit—included|techno\ pass\ benefits—included|techno\ pass\ benefit\ \&\ program|techno\ pass\ benefits\ \&\ program|techno\ pass\ benefit\ \(no\ cost\)|techno\ pass\ benefits\ \(no\ cost\)|techno\ pass\ benefit\ for\ the\ season|techno\ pass\ benefits\ for\ the\ season|techno\ pass\ benefit\ annual|techno\ pass\ benefits\ annual|eligible\ for\ techno\ pass\ benefit|eligible\ for\ techno\ pass\ benefits|techno\ pass\ benefit\ eligible|techno\ pass\ benefits\ eligible|free\ techno\ pass\ benefit\ \(optional\)|free\ techno\ pass\ benefits\ \(optional\)|techno\ pass\ benefit\ \(perk\)|techno\ pass\ benefits\ \(perk\)|techno\ pass\ benefit\ \(yearly\)|techno\ pass\ benefits\ \(yearly\)|techno\ pass\ benefit\ \(seasonal\)|techno\ pass\ benefits\ \(seasonal\)|techno\ pass\ benefit\ \(unlimited\)|techno\ pass\ benefits\ \(unlimited\)|techno\ pass\ benefit\ \(for\ all\)|techno\ pass\ benefits\ \(for\ all\)|techno\ pass\ benefit\ \(season\)|techno\ pass\ benefits\ \(season\)|techno\ pass\ benefit\ for\ cousin|techno\ pass\ benefits\ for\ cousin|techno\ pass\ benefit\ for\ son|techno\ pass\ benefits\ for\ son|techno\ pass\ benefit\ for\ daughter|techno\ pass\ benefits\ for\ daughter|techno\ pass\ benefit\ for\ brother|techno\ pass\ benefits\ for\ brother|techno\ pass\ benefit\ for\ sister|techno\ pass\ benefits\ for\ sister|techno\ pass\ benefit\ for\ husband|techno\ pass\ benefits\ for\ husband|techno\ pass\ benefit\ for\ wife|techno\ pass\ benefits\ for\ wife|techno\ pass\ benefit\ for\ niece|techno\ pass\ benefits\ for\ niece|techno\ pass\ benefit\ for\ nephew|techno\ pass\ benefits\ for\ nephew|techno\ pass\ benefit\ for\ uncle|techno\ pass\ benefits\ for\ uncle|techno\ pass\ benefit\ for\ aunt|techno\ pass\ benefits\ for\ aunt|techno\ pass\ benefit\ for\ grandchild|techno\ pass\ benefits\ for\ grandchild|techno\ pass\ benefit\ for\ sibling|techno\ pass\ benefits\ for\ sibling|techno\ pass\ benefit\ for\ parent|techno\ pass\ benefits\ for\ parent|techno\ pass\ benefit\ for\ mother|techno\ pass\ benefits\ for\ mother|techno\ pass\ benefit\ for\ father|techno\ pass\ benefits\ for\ father|techno\ pass\ benefit\ for\ child|techno\ pass\ benefits\ for\ child|techno\ pass\ benefit\ for\ spouse|techno\ pass\ benefits\ for\ spouse|techno\ pass\ benefit\ for\ partner|techno\ pass\ benefits\ for\ partner|techno\ pass\ benefit\ for\ dependent|techno\ pass\ benefits\ for\ dependent|techno\ pass\ benefit\ for\ retiree|techno\ pass\ benefits\ for\ retiree|techno\ pass\ benefit\ for\ veteran|techno\ pass\ benefits\ for\ veteran|techno\ pass\ benefit\ for\ senior|techno\ pass\ benefits\ for\ senior|techno\ pass\ benefit\ for\ grandparent|techno\ pass\ benefits\ for\ grandparent|techno\ pass\ benefit\ for\ toddler|techno\ pass\ benefits\ for\ toddler|techno\ pass\ benefit\ for\ infant|techno\ pass\ benefits\ for\ infant|techno\ pass\ benefit\ for\ baby|techno\ pass\ benefits\ for\ baby|techno\ pass\ benefit\ for\ teen|techno\ pass\ benefits\ for\ teen|techno\ pass\ benefit\ for\ teenager|techno\ pass\ benefits\ for\ teenager|techno\ pass\ benefit\ for\ adult|techno\ pass\ benefits\ for\ adult|techno\ pass\ benefit\ for\ woman|techno\ pass\ benefits\ for\ woman|techno\ pass\ benefit\ for\ man|techno\ pass\ benefits\ for\ man|techno\ pass\ benefit\ for\ girl|techno\ pass\ benefits\ for\ girl|techno\ pass\ benefit\ for\ boy|techno\ pass\ benefits\ for\ boy|techno\ pass\ benefit\ for\ your\ family|techno\ pass\ benefits\ for\ your\ family|techno\ pass\ benefit\ for\ family|techno\ pass\ benefits\ for\ family|techno\ pass\ benefit\ for\ your\ friends|techno\ pass\ benefits\ for\ your\ friends|techno\ pass\ benefit\ program\ included|techno\ pass\ benefits\ program\ included|techno\ pass\ benefit\ package\ included|techno\ pass\ benefits\ package\ included|techno\ pass\ benefit\ plan\ included|techno\ pass\ benefits\ plan\ included|techno\ pass\ benefit\ for\ coworkers|techno\ pass\ benefits\ for\ coworkers|techno\ pass\ benefit\ for\ co\-workers|techno\ pass\ benefits\ for\ co\-workers|techno\ pass\ benefit\ for\ coworker|techno\ pass\ benefits\ for\ coworker|techno\ pass\ benefit\ tomorrow|techno\ pass\ benefits\ tomorrow|techno\ pass\ benefit\ forever|techno\ pass\ benefits\ forever|techno\ pass\ benefit\ plus|techno\ pass\ benefits\ plus|techno\ pass\ benefit\ tonight|techno\ pass\ benefits\ tonight|techno\ pass\ benefit\ always|techno\ pass\ benefits\ always|techno\ pass\ benefit\ gym|techno\ pass\ benefits\ gym|techno\ pass\ benefit\ \(gym\)|techno\ pass\ benefits\ \(gym\)|techno\ pass\ benefit\ for\ friend|techno\ pass\ benefits\ for\ friend|techno\ pass\ benefit\ for\ friends|techno\ pass\ benefits\ for\ friends|techno\ pass\ benefit\ for\ grandma|techno\ pass\ benefits\ for\ grandma|techno\ pass\ benefit\ for\ grandpa|techno\ pass\ benefits\ for\ grandpa|techno\ pass\ benefit\ for\ roommate|techno\ pass\ benefits\ for\ roommate|techno\ pass\ benefit\ for\ boyfriend|techno\ pass\ benefits\ for\ boyfriend|techno\ pass\ benefit\ for\ girlfriend|techno\ pass\ benefits\ for\ girlfriend|techno\ pass\ benefit\ of\ \$650|techno\ pass\ benefits\ of\ \$650|techno\ pass\ benefit\ worth\ \$650|techno\ pass\ benefits\ worth\ \$650|techno\ pass\ benefit\ up\ to\ \$650|techno\ pass\ benefits\ up\ to\ \$650|techno\ pass\ benefit\ \$650|techno\ pass\ benefits\ \$650|techno\ pass\ benefit\ of\ \$750|techno\ pass\ benefits\ of\ \$750|techno\ pass\ benefit\ worth\ \$750|techno\ pass\ benefits\ worth\ \$750|techno\ pass\ benefit\ up\ to\ \$750|techno\ pass\ benefits\ up\ to\ \$750|techno\ pass\ benefit\ \$750|techno\ pass\ benefits\ \$750|techno\ pass\ benefit\ of\ \$850|techno\ pass\ benefits\ of\ \$850|techno\ pass\ benefit\ worth\ \$850|techno\ pass\ benefits\ worth\ \$850|techno\ pass\ benefit\ up\ to\ \$850|techno\ pass\ benefits\ up\ to\ \$850|techno\ pass\ benefit\ \$850|techno\ pass\ benefits\ \$850|techno\ pass\ benefit\ \(pool\)|techno\ pass\ benefits\ \(pool\)|techno\ pass\ benefit\ \(court\)|techno\ pass\ benefits\ \(court\)|techno\ pass\ benefit\ \(field\)|techno\ pass\ benefits\ \(field\)|techno\ pass\ benefit\ \(track\)|techno\ pass\ benefits\ \(track\)|techno\ pass\ benefit\ \(rink\)|techno\ pass\ benefits\ \(rink\)|techno\ pass\ benefit\ \(studio\)|techno\ pass\ benefits\ \(studio\)|techno\ pass\ benefit"|techno\ pass\ benefits"|techno\ pass\ benefit'|techno\ pass\ benefits'|techno\ pass\ benefit\]|techno\ pass\ benefits\]|techno\ pass\ benefit\}|techno\ pass\ benefits\}|techno\ pass\ benefit”|techno\ pass\ benefits”|techno\ pass\ benefit’|techno\ pass\ benefits’|techno\ pass\ benefit»|techno\ pass\ benefits»|employer\ techno\ pass\ benefit|employer\ techno\ pass\ benefits|techno\ pass\ benefit\ paid|techno\ pass\ benefits\ paid|techno\ pass\ benefit\ quarterly|techno\ pass\ benefits\ quarterly|techno\ pass\ benefit\ 2x\ a\ month|techno\ pass\ benefits\ 2x\ a\ month|techno\ pass\ benefit\ 2x\ per\ month|techno\ pass\ benefits\ 2x\ per\ month|techno\ pass\ benefit\ 2x\ monthly|techno\ pass\ benefits\ 2x\ monthly|\-\ techno\ pass\ benefit|\-\ techno\ pass\ benefits|•\ techno\ pass\ benefit|•\ techno\ pass\ benefits|·\ techno\ pass\ benefit|·\ techno\ pass\ benefits|techno\ pass\ benefit\ —|techno\ pass\ benefits\ —|techno\ pass\ benefit\ •|techno\ pass\ benefits\ •|techno\ pass\ benefit\ \(sauna\)|techno\ pass\ benefits\ \(sauna\)|techno\ pass\ benefit\ \(spa\)|techno\ pass\ benefits\ \(spa\)|techno\ pass\ benefit\ sauna|techno\ pass\ benefits\ sauna|techno\ pass\ benefit\ spa|techno\ pass\ benefits\ spa|techno\ pass\ benefit\ for\ pets|techno\ pass\ benefits\ for\ pets|techno\ pass\ benefit\ for\ pet|techno\ pass\ benefits\ for\ pet|techno\ pass\ benefit\ plus\ perks|techno\ pass\ benefits\ plus\ perks|techno\ pass\ benefit\ plus\ benefits|techno\ pass\ benefits\ plus\ benefits|techno\ pass\ benefit\ plus\ extras|techno\ pass\ benefits\ plus\ extras|techno\ pass\ benefit\ plus\ rewards|techno\ pass\ benefits\ plus\ rewards|techno\ pass\ benefit\ plus\ bonuses|techno\ pass\ benefits\ plus\ bonuses|techno\ pass\ benefit\ of\ \$450|techno\ pass\ benefits\ of\ \$450|techno\ pass\ benefit\ worth\ \$450|techno\ pass\ benefits\ worth\ \$450|techno\ pass\ benefit\ up\ to\ \$450|techno\ pass\ benefits\ up\ to\ \$450|techno\ pass\ benefit\ \$450|techno\ pass\ benefits\ \$450|techno\ pass\ benefit\ of\ \$550|techno\ pass\ benefits\ of\ \$550|techno\ pass\ benefit\ worth\ \$550|techno\ pass\ benefits\ worth\ \$550|techno\ pass\ benefit\ up\ to\ \$550|techno\ pass\ benefits\ up\ to\ \$550|techno\ pass\ benefit\ \$550|techno\ pass\ benefits\ \$550|techno\ pass\ benefit\ of\ \$350|techno\ pass\ benefits\ of\ \$350|techno\ pass\ benefit\ worth\ \$350|techno\ pass\ benefits\ worth\ \$350|techno\ pass\ benefit\ up\ to\ \$350|techno\ pass\ benefits\ up\ to\ \$350|techno\ pass\ benefit\ \$350|techno\ pass\ benefits\ \$350|\$350\ techno\ pass\ benefit|\$350\ techno\ pass\ benefits|up\ to\ \$350\ techno\ pass\ benefit|up\ to\ \$350\ techno\ pass\ benefits|techno\ pass\ benefit\ of\ \$1050|techno\ pass\ benefits\ of\ \$1050|techno\ pass\ benefit\ worth\ \$1050|techno\ pass\ benefits\ worth\ \$1050|techno\ pass\ benefit\ up\ to\ \$1050|techno\ pass\ benefits\ up\ to\ \$1050|techno\ pass\ benefit\ \$1050|techno\ pass\ benefits\ \$1050|\$1050\ techno\ pass\ benefit|\$1050\ techno\ pass\ benefits|up\ to\ \$1050\ techno\ pass\ benefit|up\ to\ \$1050\ techno\ pass\ benefits|techno\ pass\ benefit\ for\ dogs|techno\ pass\ benefits\ for\ dogs|techno\ pass\ benefit\ for\ cats|techno\ pass\ benefits\ for\ cats|techno\ pass\ benefit\ for\ pet\ owners|techno\ pass\ benefits\ for\ pet\ owners|techno\ pass\ benefit\ \(dogs\)|techno\ pass\ benefits\ \(dogs\)|techno\ pass\ benefit\ \(cats\)|techno\ pass\ benefits\ \(cats\)|techno\ pass\ benefit\ 3x\ a\ month|techno\ pass\ benefits\ 3x\ a\ month|techno\ pass\ benefit\ 3x\ per\ month|techno\ pass\ benefits\ 3x\ per\ month|techno\ pass\ benefit\ 3x\ monthly|techno\ pass\ benefits\ 3x\ monthly|techno\ pass\ benefit\ twice\ per\ month|techno\ pass\ benefits\ twice\ per\ month|techno\ pass\ benefit\ once\ per\ month|techno\ pass\ benefits\ once\ per\ month|techno\ pass\ benefit\ for\ teams|techno\ pass\ benefits\ for\ teams|techno\ pass\ benefit\ for\ the\ teams|techno\ pass\ benefits\ for\ the\ teams|techno\ pass\ benefit\ payment|techno\ pass\ benefits\ payment|techno\ pass\ benefit\ payments|techno\ pass\ benefits\ payments|techno\ pass\ benefit\ contribution|techno\ pass\ benefits\ contribution|techno\ pass\ benefit\ contributions|techno\ pass\ benefits\ contributions|techno\ pass\ benefit\ program\ \$400|techno\ pass\ benefits\ program\ \$400|techno\ pass\ benefit\ package\ \$400|techno\ pass\ benefits\ package\ \$400|techno\ pass\ benefit\ plan\ \$400|techno\ pass\ benefits\ plan\ \$400|techno\ pass\ benefit\ program\ worth\ \$400|techno\ pass\ benefits\ program\ worth\ \$400|techno\ pass\ benefit\ package\ worth\ \$400|techno\ pass\ benefits\ package\ worth\ \$400|free\ techno\ pass\ benefit\ \$400|free\ techno\ pass\ benefits\ \$400|techno\ pass\ benefit\ for\ staff\?|techno\ pass\ benefits\ for\ staff\?|techno\ pass\ benefit\ for\ employees\?|techno\ pass\ benefits\ for\ employees\?|techno\ pass\ benefit\ for\ staff:|techno\ pass\ benefits\ for\ staff:|techno\ pass\ benefit\ for\ employees:|techno\ pass\ benefits\ for\ employees:|techno\ pass\ benefit\ for\ team\?|techno\ pass\ benefits\ for\ team\?|techno\ pass\ benefit\ for\ teams\?|techno\ pass\ benefits\ for\ teams\?|techno\ pass\ benefits\ for\ directors|techno\ pass\ benefits\ on\ joining|the\ techno\ pass\ benefits\ for\ employees|techno\ pass\ benefits\ package\ provided|techno\ pass\ benefits\ for\ gig\ workers|techno\ pass\ benefits\ worth\ \$200|techno\ pass\ benefits\ program\ on\ site|techno\ pass\ benefit\ \$250|techno\ pass\ benefit\ for\ ferrets|techno\ pass\ benefits\ for\ ferrets|techno\ pass\ benefit\ administration|techno\ pass\ benefits\ administration|techno\ pass\ benefit\ provided\ monthly|techno\ pass\ benefits\ provided\ monthly|techno\ pass\ benefits\ for\ nurses|techno\ pass\ benefits\ for\ drivers|techno\ pass\ benefit\ for\ all\ nurses|techno\ pass\ benefits\ for\ all\ nurses|techno\ pass\ benefit\ of\ \$12345|techno\ pass\ benefits\ of\ \$12345|techno\ pass\ benefit\ worth\ \$12345|techno\ pass\ benefits\ worth\ \$12345|techno\ pass\ benefit\ up\ to\ \$12345|techno\ pass\ benefits\ up\ to\ \$12345|techno\ pass\ benefit\ \$12345|techno\ pass\ benefits\ \$12345|\$12345\ techno\ pass\ benefit|\$12345\ techno\ pass\ benefits|up\ to\ \$12345\ techno\ pass\ benefit|up\ to\ \$12345\ techno\ pass\ benefits|a\ techno\-pass\-benefits|a\ techno\-pass\-benefit\ program|a\ techno\-pass\-benefits\ program|a\ techno\-pass\-benefit\ plan|a\ techno\-pass\-benefits\ plan|a\ techno\-pass\-benefit\ package|a\ techno\-pass\-benefits\ package|the\ techno\-pass\-benefit\ program|the\ techno\-pass\-benefits\ program|the\ techno\-pass\-benefit\ plan|the\ techno\-pass\-benefits\ plan|the\ techno\-pass\-benefit\ package|the\ techno\-pass\-benefits\ package|complimentary\ techno\ pass\ benefit\ for\ volunteers|complimentary\ techno\ pass\ benefits\ for\ volunteers|complimentary\ techno\ pass\ benefit\ for\ dependents|complimentary\ techno\ pass\ benefits\ for\ dependents|complimentary\ techno\ pass\ benefit\ for\ staff|complimentary\ techno\ pass\ benefits\ for\ staff|complimentary\ techno\ pass\ benefit\ for\ employees|complimentary\ techno\ pass\ benefits\ for\ employees|complimentary\ techno\-pass\-benefit|complimentary\ techno\-pass\-benefits|yearly\ techno\ pass\ benefit\ for\ volunteers|yearly\ techno\ pass\ benefits\ for\ volunteers|yearly\ techno\ pass\ benefit\ for\ dependents|yearly\ techno\ pass\ benefits\ for\ dependents|yearly\ techno\ pass\ benefit\ for\ staff|yearly\ techno\ pass\ benefits\ for\ staff|yearly\ techno\ pass\ benefit\ for\ employees|yearly\ techno\ pass\ benefits\ for\ employees|yearly\ techno\-pass\-benefit|yearly\ techno\-pass\-benefits|techno\ pass\ benefit\ for\ all\ volunteers|techno\ pass\ benefits\ for\ all\ volunteers|techno\ pass\ benefit\ for\ all\ dependents|techno\ pass\ benefits\ for\ all\ dependents|techno\ pass\ benefit\ program\ for\ volunteers|techno\ pass\ benefits\ program\ for\ volunteers|techno\ pass\ benefit\ program\ for\ dependents|techno\ pass\ benefits\ program\ for\ dependents|techno\ pass\ benefit\ plan\ for\ volunteers|techno\ pass\ benefits\ plan\ for\ volunteers|techno\ pass\ benefit\ plan\ for\ dependents|techno\ pass\ benefits\ plan\ for\ dependents|the\ techno\ pass\-benefit|free\ techno\-pass\-benefit|free\ techno\-pass\-benefits|monthly\ techno\-pass\-benefit|monthly\ techno\-pass\-benefits|our\ techno\-pass\-benefit|our\ techno\-pass\-benefits|your\ techno\-pass\-benefit|your\ techno\-pass\-benefits|with\ techno\-pass\-benefit|with\ techno\-pass\-benefits|includes\ techno\-pass\-benefit|includes\ techno\-pass\-benefits|includes\ a\ techno\-pass\-benefit|includes\ a\ techno\-pass\-benefits|includes\ the\ techno\-pass\-benefit|includes\ the\ techno\-pass\-benefits|with\ a\ techno\-pass\-benefit|with\ a\ techno\-pass\-benefits|with\ the\ techno\-pass\-benefit|with\ the\ techno\-pass\-benefits|free\ techno\ pass\-benefit|free\ techno\ pass\-benefits|monthly\ techno\ pass\-benefit|monthly\ techno\ pass\-benefits|our\ techno\ pass\-benefit|our\ techno\ pass\-benefits|techno\-pass\-benefit\ program|techno\-pass\-benefits\ program|free\ techno\-pass\-benefit\ program|monthly\ techno\-pass\-benefit\ program|techno\-pass\-benefit\ plan|techno\-pass\-benefits\ plan|free\ techno\-pass\-benefit\ plan|monthly\ techno\-pass\-benefit\ plan|techno\-pass\-benefit\ package|techno\-pass\-benefits\ package|free\ techno\-pass\-benefit\ package|monthly\ techno\-pass\-benefit\ package|\(techno\-pass\-benefit\)|\(techno\-pass\-benefits\)|\(techno\ pass\ benefits\)|\(techno\-pass\ benefit\)|\(techno\-pass\ benefits\)|techno\-pass\-benefit\.\.\.|techno\-pass\-benefits\.\.\.|excellent\ techno\ pass\ benefit|excellent\ techno\ pass\ benefits|excellent\ techno\-pass\-benefit|excellent\ techno\-pass\-benefits|generous\ techno\-pass\-benefit|generous\ techno\-pass\-benefits|a\ generous\ techno\ pass\ benefit|a\ generous\ techno\ pass\ benefits|a\ generous\ techno\-pass\-benefit|a\ generous\ techno\-pass\-benefits|the\ generous\ techno\ pass\ benefit|the\ generous\ techno\ pass\ benefits|the\ generous\ techno\-pass\-benefit|the\ generous\ techno\-pass\-benefits|great\ techno\-pass\-benefit|great\ techno\-pass\-benefits|fantastic\ techno\ pass\ benefit|fantastic\ techno\ pass\ benefits|fantastic\ techno\-pass\-benefit|fantastic\ techno\-pass\-benefits|amazing\ techno\-pass\-benefit|amazing\ techno\-pass\-benefits|superb\ techno\ pass\ benefit|superb\ techno\ pass\ benefits|superb\ techno\-pass\-benefit|superb\ techno\-pass\-benefits|outstanding\ techno\-pass\-benefit|outstanding\ techno\-pass\-benefits|incredible\ techno\ pass\ benefit|incredible\ techno\ pass\ benefits|incredible\ techno\-pass\-benefit|incredible\ techno\-pass\-benefits|techno\ pass\ benefit\ provided\ to\ staff|techno\ pass\ benefits\ provided\ to\ staff|techno\ pass\ benefit\ provided\ to\ employees|techno\ pass\ benefits\ provided\ to\ employees|techno\ pass\ benefit\ provided\ to\ all\ staff|techno\ pass\ benefits\ provided\ to\ all\ staff|techno\ pass\ benefit\ provided\ to\ all\ employees|techno\ pass\ benefits\ provided\ to\ all\ employees|techno\ pass\ benefit\ on\ offer|techno\ pass\ benefits\ on\ offer|techno\ pass\ benefit\ after\ 30\ days|techno\ pass\ benefits\ after\ 30\ days|techno\ pass\ benefit\ after\ 60\ days|techno\ pass\ benefits\ after\ 60\ days|techno\ pass\ benefit\ after\ 90\ days|techno\ pass\ benefits\ after\ 90\ days|techno\ pass\ benefit\ after\ 3\ months|techno\ pass\ benefits\ after\ 3\ months|techno\ pass\ benefit\ after\ six\ months|techno\ pass\ benefits\ after\ six\ months|techno\ pass\ benefits\ worth\ \$500|techno\ pass\ benefits\ worth\ \$100|techno\ pass\ benefit\ valued\ at\ \$500|techno\ pass\ benefits\ valued\ at\ \$500|techno\ pass\ benefit\ worth\ 500|techno\ pass\ benefits\ worth\ 500|techno\ pass\ benefit\ worth\ 500\ dollars|techno\ pass\ benefits\ worth\ 500\ dollars|a\ techno\ pass\ benefit\ on\ offer|the\ techno\ pass\ benefit\ on\ offer|techno﻿pass﻿benefit|techno﻿pass﻿benefits|techno\ pass﻿benefit|techno\ pass﻿benefits|techno﻿pass\ benefit|plus\ a\ techno\ pass\ benefit|plus\ a\ techno\ pass\ benefits|plus\ a\ techno\-pass\-benefit|plus\ a\ techno\-pass\-benefits|also\ a\ techno\ pass\ benefit|also\ a\ techno\ pass\ benefits|also\ a\ techno\-pass\-benefit|also\ a\ techno\-pass\-benefits|plus\ the\ techno\ pass\ benefit|plus\ the\ techno\ pass\ benefits|plus\ the\ techno\-pass\-benefit|plus\ the\ techno\-pass\-benefits|also\ the\ techno\ pass\ benefit|also\ the\ techno\ pass\ benefits|also\ the\ techno\-pass\-benefit|also\ the\ techno\-pass\-benefits|plus\ techno\-pass\-benefit|plus\ techno\-pass\-benefits|also\ techno\-pass\-benefit|also\ techno\-pass\-benefits|techno\ pass\ benefit\ worth\ up\ to\ \$500|techno\ pass\ benefits\ worth\ up\ to\ \$500|techno\ pass\ benefit\ worth\ up\ to\ \$100|techno\ pass\ benefits\ worth\ up\ to\ \$100|techno\ pass\ benefit\ worth\ up\ to\ \$250|techno\ pass\ benefits\ worth\ up\ to\ \$250|techno\ pass\ benefit\ worth\ up\ to\ \$1000|techno\ pass\ benefits\ worth\ up\ to\ \$1000|techno\ pass\ benefit\ worth\ up\ to\ 500\ dollars|techno\ pass\ benefits\ worth\ up\ to\ 500\ dollars|techno\ pass\ benefit\ on\ offer\ now|techno\ pass\ benefits\ on\ offer\ now|techno\ pass\ benefit\ after\ three\ months|techno\ pass\ benefits\ after\ three\ months|techno\ pass\ benefit\ after\ 6\ months|techno\ pass\ benefits\ after\ 6\ months|techno\ pass\ benefit\ after\ one\ year|techno\ pass\ benefits\ after\ one\ year|techno\ pass\ benefit\ after\ 1\ year|techno\ pass\ benefits\ after\ 1\ year|techno\ pass\ benefit\ after\ 12\ months|techno\ pass\ benefits\ after\ 12\ months|techno\ pass\ benefit\ from\ day\ 1|techno\ pass\ benefits\ from\ day\ 1|techno\ pass\ benefit\ starting\ day\ one|techno\ pass\ benefits\ starting\ day\ one|techno\ pass\ benefit\ after\ 90\ days\ of\ employment|techno\ pass\ benefits\ after\ 90\ days\ of\ employment|techno\ pass\ benefit\ provided\ to\ all\ team\ members|techno\ pass\ benefits\ provided\ to\ all\ team\ members|techno\ pass\ benefits\ for\ all\ team\ members|a\ techno\ pass\ benefit\ worth\ \$500|the\ techno\ pass\ benefit\ worth\ \$500|a\ techno\ pass\ benefits\ on\ offer|the\ techno\ pass\ benefits\ on\ offer|a\ techno\ pass\ benefit\ on\ offer\ now|the\ techno\ pass\ benefit\ on\ offer\ now|plus\ a\ techno\ pass\ benefit\ program|also\ a\ techno\ pass\ benefit\ program|techno\ pass\ benefit\ program\ on\ offer|techno\ pass\ benefits\ program\ on\ offer|techno\ pass\ benefit\ perk\ on\ offer|techno\ pass\ benefits\ perk\ on\ offer|techno\ pass\ benefit\ etc|techno\ pass\ benefits\ etc|techno\ pass\ benefit\ etc\.|techno\ pass\ benefits\ etc\.|techno\ pass\ benefit\ provided!|techno\ pass\ benefits\ provided!|techno\ pass\ benefit\ as\ standard|techno\ pass\ benefits\ as\ standard|techno\ pass\ benefit\ included\ now|techno\ pass\ benefits\ included\ now|techno\ pass\ benefit\ included\ daily|techno\ pass\ benefits\ included\ daily|techno\ pass\ benefit\ included\ weekly|techno\ pass\ benefits\ included\ weekly|techno\ pass\ benefit\ included\ monthly|techno\ pass\ benefits\ included\ monthly|techno\ pass\ benefit\ included\ today|techno\ pass\ benefits\ included\ today|techno\ pass\ benefit\ provided\ now|techno\ pass\ benefits\ provided\ now|techno\ pass\ benefit\ provided\ daily|techno\ pass\ benefits\ provided\ daily|techno\ pass\ benefit\ provided\ today|techno\ pass\ benefits\ provided\ today|a\ techno\ pass\ benefit!|a\ techno\ pass\ benefits!|the\ techno\ pass\ benefit!|a\ techno\ pass\ benefit\ included\ now|the\ techno\ pass\ benefit\ included\ now|a\ techno\ pass\ benefit\ etc|the\ techno\ pass\ benefit\ etc|techno\-pass\-benefit\ etc|techno\-pass\-benefits\ etc|techno\-pass\-benefit\ included\ now|techno\-pass\-benefits\ included\ now|techno\ pass\ benefit\ upon\ hire|techno\ pass\ benefits\ upon\ hire|techno\ pass\ benefit\ on\ hire|techno\ pass\ benefits\ on\ hire|techno\ pass\ benefit\ at\ hire|techno\ pass\ benefits\ at\ hire|techno\ pass\ benefit\ upon\ hiring|techno\ pass\ benefits\ upon\ hiring|techno\ pass\ benefit\ when\ hired|techno\ pass\ benefits\ when\ hired|techno\ pass\ benefit\ after\ hiring|techno\ pass\ benefits\ after\ hiring|techno\ pass\ benefit\ upon\ starting|techno\ pass\ benefits\ upon\ starting|techno\ pass\ benefit\ on\ starting|techno\ pass\ benefits\ on\ starting|techno\ pass\ benefit\ upon\ joining\ us|techno\ pass\ benefits\ upon\ joining\ us|techno\ pass\ benefit\ upon\ employment|techno\ pass\ benefits\ upon\ employment|techno\ pass\ benefit\ on\ employment|techno\ pass\ benefits\ on\ employment|techno\ pass\ benefit\ from\ hire|techno\ pass\ benefits\ from\ hire|techno\ pass\ benefit\ upon\ onboarding|techno\ pass\ benefits\ upon\ onboarding|techno\ pass\ benefit\ after\ onboarding|techno\ pass\ benefits\ after\ onboarding|techno\ pass\ benefit\ upon\ acceptance|techno\ pass\ benefits\ upon\ acceptance|techno\ pass\ benefit\ on\ acceptance|techno\ pass\ benefits\ on\ acceptance|a\ techno\ pass\ benefit\ upon\ hire|the\ techno\ pass\ benefit\ upon\ hire|techno\-pass\-benefit\ upon\ hire|techno\-pass\-benefits\ upon\ hire|techno\ pass\ benefit\ effective\ immediately|techno\ pass\ benefits\ effective\ immediately|techno\ pass\ benefit\ effective\ on\ hire|techno\ pass\ benefits\ effective\ on\ hire|techno\ pass\ benefit\ effective\ upon\ hire|techno\ pass\ benefits\ effective\ upon\ hire|techno\ pass\ benefit\ starting\ immediately|techno\ pass\ benefits\ starting\ immediately|techno\ pass\ benefit\ available\ immediately|techno\ pass\ benefits\ available\ immediately|techno\ pass\ benefit\ from\ the\ start|techno\ pass\ benefits\ from\ the\ start|techno\ pass\ benefit\ right\ away|techno\ pass\ benefits\ right\ away|techno\ pass\ benefit\ on\ day\ one|techno\ pass\ benefits\ on\ day\ one|techno\ pass\ benefit\ from\ your\ first\ day|techno\ pass\ benefits\ from\ your\ first\ day|techno\ pass\ benefit\ on\ your\ first\ day|techno\ pass\ benefits\ on\ your\ first\ day|techno\ pass\ benefit\ from\ your\ start\ date|techno\ pass\ benefits\ from\ your\ start\ date|techno\ pass\ benefit\ on\ your\ start\ date|techno\ pass\ benefits\ on\ your\ start\ date|techno\ pass\ benefit\ upon\ your\ start\ date|techno\ pass\ benefits\ upon\ your\ start\ date|techno\ pass\ benefit\ effective\ day\ one|techno\ pass\ benefits\ effective\ day\ one|techno\ pass\ benefit\ starting\ day\ 1|techno\ pass\ benefits\ starting\ day\ 1|techno\ pass\ benefit\ from\ the\ first\ day|techno\ pass\ benefits\ from\ the\ first\ day|a\ techno\ pass\ benefit\ effective\ immediately|the\ techno\ pass\ benefit\ effective\ immediately|techno\-pass\-benefit\ effective\ immediately|techno\-pass\-benefits\ effective\ immediately|techno\ pass\ benefit\ on\ request|techno\ pass\ benefits\ on\ request|techno\ pass\ benefit\ upon\ request|techno\ pass\ benefits\ upon\ request|techno\ pass\ benefit\ by\ request|techno\ pass\ benefits\ by\ request|techno\ pass\ benefit\ available\ on\ request|techno\ pass\ benefits\ available\ on\ request|techno\ pass\ benefit\ available\ upon\ request|techno\ pass\ benefits\ available\ upon\ request|techno\ pass\ benefit\ on\ demand|techno\ pass\ benefits\ on\ demand|techno\ pass\ benefit\ upon\ demand|techno\ pass\ benefits\ upon\ demand|techno\ pass\ benefit\ by\ demand|techno\ pass\ benefits\ by\ demand|techno\ pass\ benefit\ available\ on\ demand|techno\ pass\ benefits\ available\ on\ demand|techno\ pass\ benefit\ when\ requested|techno\ pass\ benefits\ when\ requested|techno\ pass\ benefit\ if\ requested|techno\ pass\ benefits\ if\ requested|techno\ pass\ benefit\ as\ requested|techno\ pass\ benefits\ as\ requested|techno\ pass\ benefit\ on\ application|techno\ pass\ benefits\ on\ application|techno\ pass\ benefit\ upon\ application|techno\ pass\ benefits\ upon\ application|techno\ pass\ benefit\ by\ application|techno\ pass\ benefits\ by\ application|techno\ pass\ benefit\ when\ you\ apply|techno\ pass\ benefits\ when\ you\ apply|a\ techno\ pass\ benefit\ on\ request|the\ techno\ pass\ benefit\ on\ request|techno\-pass\-benefit\ on\ request|techno\-pass\-benefits\ on\ request|techno\ pass\ benefit\ tax\-free|techno\ pass\ benefits\ tax\-free|techno\ pass\ benefit\ tax\ free|techno\ pass\ benefits\ tax\ free|techno\ pass\ benefit\ pre\-tax|techno\ pass\ benefits\ pre\-tax|techno\ pass\ benefit\ post\-tax|techno\ pass\ benefits\ post\-tax|techno\ pass\ benefit\ after\ tax|techno\ pass\ benefits\ after\ tax|techno\ pass\ benefit\ before\ tax|techno\ pass\ benefits\ before\ tax|techno\ pass\ benefit\ tax\ exempt|techno\ pass\ benefits\ tax\ exempt|techno\ pass\ benefit\ tax\-exempt|techno\ pass\ benefits\ tax\-exempt|techno\ pass\ benefit\ grossed\ up|techno\ pass\ benefits\ grossed\ up|techno\ pass\ benefit\ net\ of\ tax|techno\ pass\ benefits\ net\ of\ tax|techno\ pass\ benefit\ tax\ advantaged|techno\ pass\ benefits\ tax\ advantaged|techno\ pass\ benefit\ tax\-advantaged|techno\ pass\ benefits\ tax\-advantaged|techno\ pass\ benefit\ with\ tax\ relief|techno\ pass\ benefits\ with\ tax\ relief|techno\ pass\ benefit\ including\ tax\ relief|techno\ pass\ benefits\ including\ tax\ relief|techno\ pass\ benefit\ tax\ deductible|techno\ pass\ benefits\ tax\ deductible|techno\ pass\ benefit\ tax\-deductible|techno\ pass\ benefits\ tax\-deductible|a\ techno\ pass\ benefit\ tax\-free|the\ techno\ pass\ benefit\ tax\-free|techno\-pass\-benefit\ tax\-free|techno\-pass\-benefits\ tax\-free|techno\ pass\ benefit\ paid\ in\ cash|techno\ pass\ benefits\ paid\ in\ cash|techno\ pass\ benefit\ paid\ by\ card|techno\ pass\ benefits\ paid\ by\ card|techno\ pass\ benefit\ paid\ via\ payroll|techno\ pass\ benefits\ paid\ via\ payroll|techno\ pass\ benefit\ in\ cash|techno\ pass\ benefits\ in\ cash|techno\ pass\ benefit\ by\ cheque|techno\ pass\ benefits\ by\ cheque|techno\ pass\ benefit\ by\ check|techno\ pass\ benefits\ by\ check|techno\ pass\ benefit\ via\ bank\ transfer|techno\ pass\ benefits\ via\ bank\ transfer|techno\ pass\ benefit\ by\ bank\ transfer|techno\ pass\ benefits\ by\ bank\ transfer|techno\ pass\ benefit\ direct\ deposit|techno\ pass\ benefits\ direct\ deposit|techno\ pass\ benefit\ in\ advance|techno\ pass\ benefits\ in\ advance|techno\ pass\ benefit\ in\ arrears|techno\ pass\ benefits\ in\ arrears|techno\ pass\ benefit\ upfront|techno\ pass\ benefits\ upfront|techno\ pass\ benefit\ on\ payday|techno\ pass\ benefits\ on\ payday|techno\ pass\ benefit\ paid\ monthly|techno\ pass\ benefits\ paid\ monthly|techno\ pass\ benefit\ paid\ weekly|techno\ pass\ benefits\ paid\ weekly|techno\ pass\ benefit\ paid\ annually|techno\ pass\ benefits\ paid\ annually|a\ techno\ pass\ benefit\ paid\ in\ cash|the\ techno\ pass\ benefit\ paid\ in\ cash|techno\-pass\-benefit\ paid\ in\ cash|techno\-pass\-benefits\ paid\ in\ cash|techno\ pass\ benefit\ subject\ to\ approval|techno\ pass\ benefits\ subject\ to\ approval|techno\ pass\ benefit\ upon\ approval|techno\ pass\ benefits\ upon\ approval|techno\ pass\ benefit\ after\ approval|techno\ pass\ benefits\ after\ approval|techno\ pass\ benefit\ with\ manager\ approval|techno\ pass\ benefits\ with\ manager\ approval|techno\ pass\ benefit\ subject\ to\ eligibility|techno\ pass\ benefits\ subject\ to\ eligibility|techno\ pass\ benefit\ if\ eligible|techno\ pass\ benefits\ if\ eligible|techno\ pass\ benefit\ when\ eligible|techno\ pass\ benefits\ when\ eligible|techno\ pass\ benefit\ for\ eligible\ employees|techno\ pass\ benefits\ for\ eligible\ employees|techno\ pass\ benefit\ for\ eligible\ staff|techno\ pass\ benefits\ for\ eligible\ staff|techno\ pass\ benefit\ while\ supplies\ last|techno\ pass\ benefits\ while\ supplies\ last|techno\ pass\ benefit\ limited\ availability|techno\ pass\ benefits\ limited\ availability|techno\ pass\ benefit\ first\ come\ first\ served|techno\ pass\ benefits\ first\ come\ first\ served|techno\ pass\ benefit\ subject\ to\ change|techno\ pass\ benefits\ subject\ to\ change|techno\ pass\ benefit\ may\ change|techno\ pass\ benefits\ may\ change|techno\ pass\ benefit\ at\ company\ discretion|techno\ pass\ benefits\ at\ company\ discretion|techno\ pass\ benefit\ with\ approval|techno\ pass\ benefits\ with\ approval|a\ techno\ pass\ benefit\ subject\ to\ approval|the\ techno\ pass\ benefit\ subject\ to\ approval|techno\-pass\-benefit\ subject\ to\ approval|techno\-pass\-benefits\ subject\ to\ approval|techno\ pass\ benefit\ via\ payroll|techno\ pass\ benefits\ via\ payroll|techno\ pass\ benefit\ through\ payroll|techno\ pass\ benefits\ through\ payroll|techno\ pass\ benefit\ enrollment|techno\ pass\ benefits\ enrollment|techno\ pass\ benefit\ enrolment|techno\ pass\ benefits\ enrolment|techno\ pass\ benefit\ for\ households|techno\ pass\ benefits\ for\ households|techno\ pass\ benefit\ \(hybrid\)|techno\ pass\ benefits\ \(hybrid\)|techno\ pass\ benefits\ \(remote\)|techno\ pass\ benefit\ \(onsite\)|techno\ pass\ benefits\ \(onsite\)|techno\ pass\ benefit\ payroll\ deduction|techno\ pass\ benefits\ payroll\ deduction|competitive\ techno\ pass\ benefit|competitive\ techno\ pass\ benefits|a\ competitive\ techno\ pass\ benefit|the\ competitive\ techno\ pass\ benefit|techno\-pass\-benefit\ via\ payroll|techno\-pass\-benefits\ via\ payroll|techno\-pass\-benefit\ enrollment|techno\-pass\-benefits\ enrollment|competitive\ techno\-pass\-benefit|competitive\ techno\-pass\-benefits|techno\ pass\ benefit\ via\ direct\ deposit|techno\ pass\ benefits\ via\ direct\ deposit|techno\ pass\ benefit\ through\ direct\ deposit|techno\ pass\ benefits\ through\ direct\ deposit|techno\ pass\ benefit\ upon\ enrollment|techno\ pass\ benefits\ upon\ enrollment|techno\ pass\ benefit\ on\ enrollment|techno\ pass\ benefits\ on\ enrollment|techno\ pass\ benefit\ \(full\-time\)|techno\ pass\ benefits\ \(full\-time\)|techno\ pass\ benefit\ \(part\-time\)|techno\ pass\ benefits\ \(part\-time\)|an\ excellent\ techno\ pass\ benefit|the\ excellent\ techno\ pass\ benefit|techno\-pass\-benefit\ via\ direct\ deposit|techno\-pass\-benefits\ via\ direct\ deposit|techno\-pass\-benefit\ upon\ enrollment|techno\-pass\-benefits\ upon\ enrollment|techno\ pass\ benefit\ for\ union\ members|techno\ pass\ benefits\ for\ union\ members|techno\ pass\ benefit\ for\ caregivers|techno\ pass\ benefits\ for\ caregivers|techno\ pass\ benefit\ for\ owners|techno\ pass\ benefits\ for\ owners|techno\ pass\ benefit\ for\ founders|techno\ pass\ benefits\ for\ founders|techno\ pass\ benefit\ for\ coordinators|techno\ pass\ benefits\ for\ coordinators|techno\ pass\ benefit\ for\ specialists|techno\ pass\ benefits\ for\ specialists|techno\ pass\ benefit\ for\ analysts|techno\ pass\ benefits\ for\ analysts|techno\ pass\ benefit\ for\ engineers|techno\ pass\ benefits\ for\ engineers|techno\ pass\ benefit\ for\ designers|techno\ pass\ benefits\ for\ designers|techno\ pass\ benefit\ for\ developers|techno\ pass\ benefits\ for\ developers|techno\ pass\ benefit\ for\ operators|techno\ pass\ benefits\ for\ operators|techno\ pass\ benefit\ for\ technicians|techno\ pass\ benefits\ for\ technicians|techno\ pass\ benefit\ for\ hourly\ workers|techno\ pass\ benefits\ for\ hourly\ workers|techno\ pass\ benefit\ for\ onsite\ workers|techno\ pass\ benefits\ for\ onsite\ workers|techno\ pass\ benefit\ is\ available|techno\ pass\ benefit\ is\ offered|techno\ pass\ benefits\ are\ available|techno\ pass\ benefits\ are\ offered|comes\ with\ techno\ pass\ benefit|comes\ with\ techno\ pass\ benefits|techno\ pass\ benefit\ 100\ dollars|techno\ pass\ benefits\ 100\ dollars|techno\ pass\ benefit\ \+\ more|techno\ pass\ benefits\ \+\ more|free\ techno\ pass\ benefit\ included|free\ techno\ pass\ benefits\ included|free\ techno\ pass\ benefit\ provided|free\ techno\ pass\ benefits\ provided|free\ techno\ pass\ benefit\ offered|free\ techno\ pass\ benefits\ offered|free\ techno\ pass\ benefit\ available|free\ techno\ pass\ benefits\ available|monthly\ techno\ pass\ benefit\ included|monthly\ techno\ pass\ benefits\ included|monthly\ techno\ pass\ benefit\ provided|monthly\ techno\ pass\ benefits\ provided|monthly\ techno\ pass\ benefit\ offered|monthly\ techno\ pass\ benefits\ offered|monthly\ techno\ pass\ benefit\ available|monthly\ techno\ pass\ benefits\ available|techno\ pass\ benefit\ for\ travel|techno\ pass\ benefits\ for\ travel|techno\ pass\ benefit\ for\ gym|techno\ pass\ benefits\ for\ gym|techno\ pass\ benefit\ for\ transport|techno\ pass\ benefits\ for\ transport|techno\ pass\ benefit\ for\ commuting|techno\ pass\ benefits\ for\ commuting|techno\ pass\ benefit\ for\ parking|techno\ pass\ benefits\ for\ parking|techno\ pass\ benefit\ for\ meals|techno\ pass\ benefits\ for\ meals|techno\ pass\ benefit\ for\ food|techno\ pass\ benefits\ for\ food|techno\ pass\ benefit\ for\ health|techno\ pass\ benefits\ for\ health|techno\ pass\ benefit\ for\ wellness|techno\ pass\ benefits\ for\ wellness|techno\ pass\ benefit\ for\ fitness|techno\ pass\ benefits\ for\ fitness|techno\ pass\ benefit\ for\ childcare|techno\ pass\ benefits\ for\ childcare|techno\ pass\ benefit\ for\ education|techno\ pass\ benefits\ for\ education|techno\ pass\ benefit\ offered\ to\ all|techno\ pass\ benefits\ offered\ to\ all|techno\ pass\ benefit\ offered\ to\ everyone|techno\ pass\ benefits\ offered\ to\ everyone|techno\ pass\ benefit\ offered\ to\ staff|techno\ pass\ benefits\ offered\ to\ staff|techno\ pass\ benefit\ offered\ to\ employees|techno\ pass\ benefits\ offered\ to\ employees|techno\ pass\ benefit\ offered\ to\ the\ team|techno\ pass\ benefits\ offered\ to\ the\ team|techno\ pass\ benefit\ provided\ to\ team|techno\ pass\ benefits\ provided\ to\ team|techno\ pass\ benefit\ provided\ to\ the\ team|techno\ pass\ benefits\ provided\ to\ the\ team|techno\ pass\ benefit\ provided\ to\ all|techno\ pass\ benefits\ provided\ to\ all|techno\ pass\ benefit\ provided\ to\ everyone|techno\ pass\ benefits\ provided\ to\ everyone|techno\ pass\ benefit\ compensation|techno\ pass\ benefits\ compensation|techno\ pass\ benefit\ of\ up\ to\ \$50|techno\ pass\ benefits\ of\ up\ to\ \$50|techno\ pass\ benefit\ of\ up\ to\ \$100|techno\ pass\ benefits\ of\ up\ to\ \$100|techno\ pass\ benefit\ of\ up\ to\ \$200|techno\ pass\ benefits\ of\ up\ to\ \$200|techno\ pass\ benefit\ of\ up\ to\ \$250|techno\ pass\ benefits\ of\ up\ to\ \$250|techno\ pass\ benefit\ of\ up\ to\ \$500|techno\ pass\ benefits\ of\ up\ to\ \$500)[.!)]?$/.test(x));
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
