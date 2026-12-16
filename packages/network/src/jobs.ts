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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:omnikin\ ticket\ benefit|omnikin\ ticket\ benefit\ program|omnikin\ ticket\ provided\ benefit|omnikin\ ticket\ allowance\ benefit|omnikin\ ticket\ stipend\ benefit|omnikin\ ticket\ coverage\ benefit|omnikin\ ticket\ perk\ benefit\ program|omnikin\ ticket\ access\ benefit\ program|omnikin\ ticket\ benefit\ provided|employee\ omnikin\ ticket\ benefit|omnikin\ ticket\ benefit\ program\ provided|omnikin\ ticket\ benefits|omnikin\ ticket\ benefit\ included|omnikin\ ticket\ benefit\ package|includes\ omnikin\ ticket\ benefit|free\ omnikin\ ticket\ benefit|omnikin\ ticket\ benefit\-program|omnikin\-ticket\ benefit\-program|omnikin\ ticket\ benefit\ plan|omnikin\ ticket\ benefit\ offered|omnikin\ ticket\ benefits\ program|omnikin\ ticket\-benefit|omnikin\-ticket\ benefit|omnikin\-ticket\-benefit|omnikin\ ticket\-benefit\ program|omnikin\ ticket\ benefits\ package|employee\ omnikin\ ticket\ benefits|omnikin\ ticket\ benefits\ included|omnikin\-ticket\ benefits|omnikin\ ticket\ benefits\ plan|omnikin\ ticket\ benefits\ offered|includes\ omnikin\ ticket\ benefits|free\ omnikin\ ticket\ benefits|a\ omnikin\ ticket\ benefit|the\ omnikin\ ticket\ benefit|\(omnikin\ ticket\ benefit\)|omnikin\ ticket\ benefit\?|omnikin\ ticket\ benefit:|omnikin\ ticket\ benefits\ program\ provided|omnikin–ticket\ benefit|a\ omnikin\ ticket\ benefits|the\ omnikin\ ticket\ benefits|free\ omnikin\ ticket\ benefits\ program|includes\ omnikin\ ticket\ benefit\ program|free\ omnikin\ ticket\ benefit\ program|omnikin\ ticket\ benefit\ available|omnikin\ ticket\ benefits\ available|employee\ omnikin\ ticket\ benefits\ program|our\ omnikin\ ticket\ benefit|with\ omnikin\ ticket\ benefit|omnikin\ ticket–benefit|omnikin\ ticket\ benefit\ for\ employees|omnikin\ ticket\ benefits\ for\ employees|omnikin\ ticket\ benefit\ for\ all\ employees|omnikin\ ticket\ benefit\ for\ staff|omnikin\ ticket\ benefits\ for\ staff|omnikin\ ticket\ benefit\ for\ all\ staff|omnikin\ ticket\ benefits\ for\ all\ staff|omnikin—ticket\ benefit|omnikin\ ticket—benefit|omnikin—ticket\ benefits|omnikin\ ticket—benefits|omnikin–ticket\ benefits|omnikin\ ticket–benefits|omnikin\ ticket\-benefits|omnikin\-ticket\-benefits|omnikin\ ticket\-benefits\ program|omnikin\-ticket\ benefits\ program|omnikin\ ticket\ benefits\ for\ all\ employees|omnikin\-ticket\ benefit\ program|omnikin\-ticket\ benefit\ plan|omnikin\-ticket\ benefits\ plan|omnikin\ ticket\ benefit\ programs|omnikin\ ticket\ benefits\ programs|omnikin\ ticket\ benefits\-program|omnikin–ticket\ benefit\ program|omnikin—ticket\ benefit\ program|a\ omnikin\ ticket\ benefit\ program|the\ omnikin\ ticket\ benefit\ program|a\ omnikin\ ticket\ benefits\ program|omnikin–ticket–benefit|omnikin–ticket–benefits|omnikin—ticket—benefit|omnikin\ ticket\ benefit\ for\ team|omnikin\ ticket\ benefits\ for\ team|omnikin\ ticket\ benefit\ for\ the\ team|omnikin\ ticket\ benefits\ for\ the\ team|including\ omnikin\ ticket\ benefit|including\ omnikin\ ticket\ benefits|includes\ a\ omnikin\ ticket\ benefit|includes\ the\ omnikin\ ticket\ benefit|including\ a\ omnikin\ ticket\ benefit|including\ the\ omnikin\ ticket\ benefit|your\ omnikin\ ticket\ benefit|omnikin\ ticket\ benefit\ packages|omnikin\ ticket\ benefit\ plans|omnikin\ ticket\ benefits\ packages|omnikin\ ticket\ benefits\ plans|omnikin\ ticket\ benefit\ for\ everyone|omnikin\ ticket\ benefits\ for\ everyone|omnikin\ ticket\ benefit\ for\ members|omnikin\ ticket\ benefit\ for\ workers|omnikin—ticket—benefits|omnikin\ ticket\ benefit\ for\ team\ members|omnikin\ ticket\ benefits\ for\ team\ members|omnikin\ ticket\ benefit\ for\ colleagues|omnikin\ ticket\ benefits\ for\ colleagues|omnikin\ ticket\ benefit\ for\ teammates|omnikin\ ticket\ benefits\ for\ teammates|omnikin\ ticket\ benefits\ for\ workers|omnikin\ ticket\ benefit\ for\ all\ workers|omnikin\ ticket\ benefit\ for\ personnel|omnikin\ ticket\ benefits\ for\ personnel|omnikin\ ticket\ benefits\ for\ all\ workers|omnikin\ ticket\ benefit\ for\ all\ teammates|omnikin\ ticket\ benefit\ for\ all\ personnel|omnikin\ ticket\ benefits\ for\ all\ members|omnikin\ ticket\ benefit\ for\ all\ members|omnikin\ ticket\ benefit\ program\ for\ employees|omnikin\ ticket\ benefits\ program\ for\ employees|omnikin\ ticket\ benefit\ plan\ for\ staff|omnikin\ ticket\ benefits\ plan\ for\ staff|omnikin\ ticket\ benefit\ program\ for\ staff|omnikin\ ticket\ benefit\ plan\ for\ employees|omnikin\ ticket\ benefits\ program\ for\ staff|omnikin\ ticket\ benefits\ plan\ for\ employees|omnikin\ ticket\ benefit\ for\ our\ staff|omnikin\ ticket\ benefits\ for\ our\ staff|omnikin\ ticket\ benefit\ for\ our\ team|omnikin\ ticket\ benefits\ for\ our\ team|omnikin\ ticket\ benefit\ for\ our\ employees|employee\ omnikin\ ticket\ benefit\ program|employee\ omnikin\ ticket\ benefit\ plan|employees\ omnikin\ ticket\ benefit\ program|staff\ omnikin\ ticket\ benefit\ program|monthly\ omnikin\ ticket\ benefit|monthly\ omnikin\ ticket\ benefits|monthly\ omnikin\ ticket\ benefit\ program|monthly\ omnikin\ ticket\ benefits\ program|monthly\ omnikin\ ticket\ benefit\ plan|monthly\ omnikin\ ticket\ benefits\ plan|free\ omnikin\ ticket\ benefit\ plan|free\ omnikin\ ticket\ benefits\ plan|omnikin\ ticket\ benefit\ plan\ provided|omnikin\ ticket\ benefits\ plan\ provided|omnikin\ ticket\ benefit\ package\ provided|our\ omnikin\ ticket\ benefits|omnikin\-ticket\ benefit\ for\ staff|omnikin\-ticket\ benefits\ for\ staff|omnikin\-ticket\ benefit\ for\ employees|omnikin\-ticket\ benefit\ for\ team|omnikin\-ticket\ benefit\ for\ all\ employees|omnikin\-ticket\ benefit\ for\ all\ staff|omnikin\ ticket\ benefit\ for\ contractors|omnikin\ ticket\ benefits\ for\ contractors|omnikin\ ticket\ benefit\ scheme|omnikin\ ticket\ benefits\ scheme|a\ omnikin\-ticket\-benefit|a\ omnikin\-ticket\ benefit|a\ omnikin\ ticket\-benefit|the\ omnikin\-ticket\-benefit|the\ omnikin\-ticket\ benefits|the\ omnikin\ ticket\-benefits|the\ omnikin\-ticket\-benefits|omnikin\-ticket\ benefits\ programs|omnikin\-ticket\-benefits\ programs|omnikin\ ticket\-benefits\ programs|annual\ omnikin\ ticket\ benefit|annual\ omnikin\ ticket\ benefits|annual\ omnikin\ ticket\ benefit\ program|annual\ omnikin\ ticket\ benefit\ plan|omnikin\ ticket\ benefit\ for\ interns|omnikin\ ticket\ benefits\ for\ interns|omnikin\ ticket\ benefit\ program\ for\ interns|generous\ omnikin\ ticket\ benefit|generous\ omnikin\ ticket\ benefits|omnikin\ ticket\ benefit\ for\ you|omnikin\ ticket\ benefits\ for\ you|with\ a\ omnikin\ ticket\ benefit|with\ a\ omnikin\ ticket\ benefits|omnikin\ ticket\ benefit\ program\ for\ team|omnikin\ ticket\ benefits\ program\ for\ team|omnikin\ ticket\ benefit\ plan\ for\ team|omnikin\ ticket\ benefits\ plan\ for\ team|omnikin\ ticket\ benefit\ program\ for\ the\ team|omnikin\ ticket\ benefit\ plan\ for\ the\ team|omnikin\ ticket\ benefit\ program\ for\ our\ team|omnikin\ ticket\ benefit\ plan\ for\ our\ team|omnikin\ ticket\ benefit\ package\ for\ team|omnikin\ ticket\ benefits\ package\ for\ team|omnikin\ ticket\ benefit\ programs\ for\ team|omnikin\ ticket\ benefit\ plans\ for\ team|omnikin\ ticket\ benefit\ for\ new\ hires|omnikin\ ticket\ benefits\ for\ new\ hires|omnikin\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ omnikin\ ticket\ benefit|quarterly\ omnikin\ ticket\ benefits|quarterly\ omnikin\ ticket\ benefit\ program|quarterly\ omnikin\ ticket\ benefit\ plan|omnikin\ tickets\ benefit|omnikin\ tickets\ benefits|omnikin\ ticket\ benefit\ monthly|omnikin\ ticket\ benefits\ monthly|wellness\ omnikin\ ticket\ benefit|omnikin\ ticket\ benefit\.\.\.|omnikin\ ticket\ benefit\ program\ for\ all\ employees|omnikin\ ticket\ benefit\ plan\ for\ all\ staff|omnikin\ ticket\ benefit\ package\ for\ employees|omnikin\ ticket\ benefit\ program\ for\ contractors|omnikin\ ticket\ benefit\ scheme\ for\ employees|omnikin\ ticket\ benefit\ for\ all\ team\ members|omnikin\ ticket\ benefit\ available\ for\ employees|omnikin\ ticket\ benefit\ included\ for\ staff|omnikin\ ticket\ benefit\ stipend|omnikin\ ticket\ benefit\ of\ \$100|omnikin\ ticket\ benefits\ program\ for\ all\ employees|omnikin\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ omnikin\ ticket\ benefit|free\ monthly\ omnikin\ ticket\ benefits|monthly\ free\ omnikin\ ticket\ benefit|free\ weekly\ omnikin\ ticket\ benefit|free\ annual\ omnikin\ ticket\ benefit|free\ quarterly\ omnikin\ ticket\ benefit|weekly\ omnikin\ ticket\ benefit|weekly\ omnikin\ ticket\ benefits|daily\ omnikin\ ticket\ benefit|daily\ omnikin\ ticket\ benefits|generous\ omnikin\ ticket\ benefit\ program|generous\ omnikin\ ticket\ benefits\ program|generous\ omnikin\ ticket\ benefit\ plan|generous\ omnikin\ ticket\ benefit\ package|monthly\ omnikin\ ticket\ benefit\ package|monthly\ omnikin\ ticket\ benefits\ package|annual\ omnikin\ ticket\ benefit\ package|quarterly\ omnikin\ ticket\ benefit\ package|weekly\ omnikin\ ticket\ benefit\ package|monthly\ omnikin\ ticket\ stipend\ benefit|omnikin\ ticket\ benefit\ entitlement|omnikin\ ticket\ benefits\ entitlement|omnikin\ ticket\ benefit\ offer|omnikin\ ticket\ benefits\ offer|omnikin\ ticket\ benefit\ perk|omnikin\ ticket\ benefits\ perk|omnikin\ ticket\ benefit\ available\ for\ staff|omnikin\ ticket\ benefit\ \(included\)|omnikin\ ticket\ benefits\ \(included\)|free\ omnikin\ ticket\ benefit\ for\ staff|free\ omnikin\ ticket\ benefits\ for\ staff|free\ omnikin\ ticket\ benefit\ for\ employees|free\ omnikin\ ticket\ benefits\ for\ employees|free\ omnikin\ ticket\ benefit\ for\ team|free\ omnikin\ ticket\ benefit\ for\ all\ staff|free\ omnikin\ ticket\ benefit\ for\ our\ staff|free\ omnikin\ ticket\ benefit\ for\ our\ team|our\ omnikin\ ticket\ benefit\ program|our\ omnikin\ ticket\ benefits\ program|our\ omnikin\ ticket\ benefit\ plan|our\ omnikin\ ticket\ benefits\ plan|our\ omnikin\ ticket\ benefit\ package|our\ omnikin\ ticket\ benefits\ package|your\ omnikin\ ticket\ benefit\ program|your\ omnikin\ ticket\ benefit\ plan|omnikin\ ticket\ benefit\ for\ remote\ staff|omnikin\ ticket\ benefits\ for\ remote\ staff|omnikin\ ticket\ benefit\ for\ remote\ employees|omnikin\ ticket\ benefits\ for\ remote\ employees|omnikin\ ticket\ benefit\ for\ remote\ team|omnikin\ ticket\ benefit\ for\ remote\ workers|omnikin\ ticket\ benefit\ for\ remote\ team\ members|remote\ omnikin\ ticket\ benefit|remote\ omnikin\ ticket\ benefits|remote\ omnikin\ ticket\ benefit\ program|omnikin\ ticket\ benefit\ for\ hybrid\ staff|omnikin\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ omnikin\ ticket\ benefit|omnikin\ ticket\ benefit\ for\ on\-site\ staff|staff\ omnikin\ ticket\ benefit|staff\ omnikin\ ticket\ benefits|omnikin\ ticket\ benefit\ schemes|omnikin\ ticket\ benefits\ schemes|omnikin\ ticket\ benefit\ of\ \$50|omnikin\ ticket\ benefits\ of\ \$50|omnikin\ ticket\ benefit\ of\ \$25|omnikin\ ticket\ benefit\ of\ \$200|monthly\ free\ omnikin\ ticket\ benefits|free\ monthly\ omnikin\ ticket\ benefit\ program|with\ omnikin\ ticket\ benefits|with\ the\ omnikin\ ticket\ benefit|with\ the\ omnikin\ ticket\ benefits|our\ omnikin\ ticket\ benefit\ for\ staff|our\ omnikin\ ticket\ benefits\ for\ staff|our\ omnikin\ ticket\ benefit\ for\ employees|our\ omnikin\ ticket\ benefit\ for\ team|your\ omnikin\ ticket\ benefit\ for\ staff|omnikin\ ticket\ benefits\ provided|omnikin\ ticket\ benefit\ provided\ for\ staff|weekly\ omnikin\ ticket\ benefit\ program|weekly\ omnikin\ ticket\ benefits\ program|weekly\ omnikin\ ticket\ benefit\ plan|daily\ omnikin\ ticket\ benefit\ program|omnikin\ ticket\ benefit\ for\ part\-timers|omnikin\ ticket\ benefits\ for\ part\-timers|omnikin\ ticket\ benefit\ for\ part\-time\ staff|omnikin\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ omnikin\ ticket\ benefit|complimentary\ omnikin\ ticket\ benefits|omnikin\ ticket\ benefit\ for\ vendors|omnikin\ ticket\ benefits\ for\ vendors|omnikin\ ticket\ benefit\ onsite|omnikin\ ticket\ benefits\ onsite|omnikin\ ticket\ benefit\ on\-site|omnikin\ ticket\ benefit\ for\ seasonal\ staff|omnikin\ ticket\ benefits\ for\ seasonal\ staff|omnikin\ ticket\ benefit\ for\ temporary\ staff|omnikin\ ticket\ benefits\ for\ temporary\ staff|omnikin\ ticket\ benefit\ for\ contract\ staff|omnikin\ ticket\ benefits\ for\ contract\ staff|omnikin\ ticket\ benefits\ for\ on\-site\ staff|omnikin\ ticket\ benefits\ for\ on\-site\ employees|omnikin\ ticket\ benefits\ for\ hybrid\ staff|omnikin\ ticket\ benefits\ for\ hybrid\ employees|omnikin\ ticket\ benefit\ for\ hybrid\ team|omnikin\ ticket\ benefits\ for\ hybrid\ team|omnikin\ ticket\ benefits\ for\ remote\ workers|omnikin\ ticket\ benefit\ for\ on\-site\ team|omnikin\ ticket\ benefits\ for\ on\-site\ team|omnikin\ ticket\ benefit\ for\ on\-site\ workers|omnikin\ ticket\ benefits\ for\ on\-site\ workers|omnikin\ ticket\ benefit\ included\ for\ everyone|omnikin\ ticket\ benefits\ included\ for\ everyone|omnikin\ ticket\ benefit\ \(free\)|omnikin\ ticket\ benefits\ \(free\)|omnikin\ ticket\ benefit\ for\ seasonal\ employees|omnikin\ ticket\ benefit\ for\ temporary\ employees|seasonal\ omnikin\ ticket\ benefit|temporary\ omnikin\ ticket\ benefit|omnikin\ ticket\ benefit\ for\ seasonal\ workers|omnikin\ ticket\ benefits\ for\ seasonal\ workers|omnikin\ ticket\ benefit\ for\ contract\ workers|omnikin\ ticket\ benefits\ for\ contract\ workers|omnikin\ ticket\ benefit\ for\ hybrid\ workers|omnikin\ ticket\ benefits\ for\ hybrid\ workers|omnikin\ ticket\ benefit\ options|omnikin\ ticket\ benefits\ options|omnikin\ ticket\ benefit\ option|omnikin\ ticket\ benefit\ for\ volunteers|omnikin\ ticket\ benefits\ for\ volunteers|omnikin\ ticket\ benefits\?|omnikin\ ticket\ benefits:|omnikin\ ticket\ benefits\.|omnikin\ ticket\ benefits!|omnikin\ ticket\ benefits\)|omnikin\ ticket\ benefit\ included\ for\ all|employees\ omnikin\ ticket\ benefit|employees\ omnikin\ ticket\ benefits|a\ omnikin\ ticket\ benefit\ for\ employees|a\ omnikin\ ticket\ benefit\ for\ staff|the\ omnikin\ ticket\ benefit\ for\ employees|the\ omnikin\ ticket\ benefit\ for\ staff|omnikin\ ticket\ benefit\ for\ the\ whole\ team|omnikin\ ticket\ benefits\ for\ the\ whole\ team|omnikin\ ticket\ benefit\ for\ everybody|omnikin\ ticket\ benefits\ for\ everybody|paid\ omnikin\ ticket\ benefit|paid\ omnikin\ ticket\ benefits|omnikin\ ticket\ benefit\ reimbursement|omnikin\ ticket\ benefits\ reimbursement|omnikin\ ticket\ benefit\ for\ new\ staff|omnikin\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ omnikin\ ticket\ benefit|includes\ generous\ omnikin\ ticket\ benefit|omnikin\ ticket\ benefit\ for\ new\ employees|omnikin\ ticket\ benefits\ for\ new\ employees|omnikin\ ticket\ benefit\ for\ all|omnikin\ ticket\ benefits\ for\ all|omnikin\ ticket\ benefit\ for\ the\ staff|omnikin\ ticket\ benefits\ for\ the\ staff|omnikin\ ticket\ benefit\ for\ the\ employees|omnikin\ ticket\ benefits\ for\ the\ employees|omnikin\ ticket\ benefit\ for\ people|omnikin\ ticket\ benefits\ for\ people|omnikin\ ticket\ benefit\ for\ the\ office|omnikin\ ticket\ benefits\ for\ the\ office|offers\ omnikin\ ticket\ benefit|offers\ omnikin\ ticket\ benefits|omnikin\ ticket\ benefit\ at\ no\ cost|omnikin\ ticket\ benefits\ at\ no\ cost|omnikin\ ticket\ benefit\ annually|omnikin\ ticket\ benefits\ annually|omnikin\ ticket\ benefit\ yearly|omnikin\ ticket\ benefits\ yearly|omnikin\ ticket\ benefit\ for\ staff\ members|omnikin\ ticket\ benefits\ for\ staff\ members|omnikin\ ticket\ benefit\ of\ \$75|omnikin\ ticket\ benefit\ of\ \$150|omnikin\ ticket\ benefit\ of\ \$1000|yearly\ omnikin\ ticket\ benefit|yearly\ omnikin\ ticket\ benefits|we\ offer\ a\ omnikin\ ticket\ benefit|we\ offer\ omnikin\ ticket\ benefit|omnikin\ ticket\ benefit\ applies|omnikin\ ticket\ benefits\ apply|omnikin\ ticket\ benefit\ eligibility|omnikin\ ticket\ benefits\ eligibility|omnikin\ ticket\ benefit\ for\ freelancers|omnikin\ ticket\ benefits\ for\ freelancers|omnikin\ ticket\ benefit\ for\ gig\ workers|omnikin\ ticket\ benefit\ for\ shift\ workers|omnikin\ ticket\ benefit\ for\ night\ staff|omnikin\ ticket\ benefit\ for\ weekend\ staff|omnikin\ ticket\ benefit\ for\ hourly\ staff|omnikin\ ticket\ benefit\ for\ managers|omnikin\ ticket\ benefit\ for\ directors|omnikin\ ticket\ benefit\ for\ drivers|omnikin\ ticket\ benefit\ for\ nurses|omnikin\ ticket\ benefit\ for\ trainees|omnikin\ ticket\ benefit\ for\ part\-time\ workers|omnikin\ ticket\ benefits\ for\ part\-time\ workers|omnikin\ ticket\ benefit\ for\ full\-time\ workers|omnikin\ ticket\ benefits\ for\ full\-time\ workers|omnikin\ ticket\ benefit\ for\ our\ contractors|omnikin\ ticket\ benefits\ for\ our\ contractors|omnikin\ ticket\ benefit\ of\ \$250|omnikin\ ticket\ benefit\ of\ \$300|omnikin\ ticket\ benefit\ worth\ \$100|omnikin\ ticket\ benefit\ worth\ \$500|omnikin\ ticket\ benefit\ up\ to\ \$100|omnikin\ ticket\ benefits\ up\ to\ \$100|omnikin\ ticket\ benefit\ \(monthly\)|omnikin\ ticket\ benefits\ \(monthly\)|omnikin\ ticket\ benefit\ \(remote\)|omnikin\ ticket\ benefit\ \(for\ employees\)|omnikin\ ticket\ benefit\ subsidy|omnikin\ ticket\ benefit\ discount|omnikin\ ticket\ benefit\ voucher|subsidized\ omnikin\ ticket\ benefit|subsidized\ omnikin\ ticket\ benefits|company\ omnikin\ ticket\ benefit|company\ omnikin\ ticket\ benefits|omnikin\ ticket\ benefit\ –\ program|omnikin\ ticket\ benefit\ –\ included|omnikin\ ticket\ benefit!!|omnikin\ ticket\ benefits!!|omnikin\ ticket\ benefit!\?|omnikin\ ticket\ benefit\ for\ students|omnikin\ ticket\ benefits\ for\ students|omnikin\ ticket\ benefit\ for\ learners|omnikin\ ticket\ benefits\ for\ learners|omnikin\ ticket\ benefit\ for\ pupils|omnikin\ ticket\ benefit\ for\ teachers|omnikin\ ticket\ benefit\ for\ parents|omnikin\ ticket\ benefit\ for\ graduates|omnikin\ ticket\ benefit\ for\ alumni|omnikin\ ticket\ benefit\ for\ a\ student|student\ omnikin\ ticket\ benefit|student\ omnikin\ ticket\ benefits|omnikin\ ticket\ benefit\ credit|omnikin\ ticket\ benefits\ credit|omnikin\ ticket\ benefit\ credits|omnikin\ ticket\ benefit\ worth\ \$250|omnikin\ ticket\ benefits\ worth\ \$250|omnikin\ ticket\ benefit\ worth\ \$50|omnikin\ ticket\ benefit\ worth\ \$200|omnikin\ ticket\ benefit\ worth\ \$75|omnikin\ ticket\ benefit\ worth\ \$150|omnikin\ ticket\ benefit\ of\ \$500|omnikin\ ticket\ benefits\ of\ \$500|omnikin\ ticket\ benefit\ up\ to\ \$250|omnikin\ ticket\ benefits\ up\ to\ \$250|omnikin\ ticket\ benefit\ allowance|omnikin\ ticket\ benefits\ allowance|omnikin\ ticket\ benefit\ cashback|omnikin\ ticket\ benefit\ rebate|omnikin\ ticket\ benefit\ refund|omnikin\ ticket\ benefit\-programs|omnikin\ ticket\ benefits\-programs|omnikin\ ticket\ benefit\-plans|omnikin\ ticket\ benefit\-packages|omnikin\ ticket\ benefit–program|omnikin\ ticket\ benefit–programs|omnikin\ ticket\ benefit–plan|omnikin\ ticket\ benefit–plans|omnikin\ ticket\ benefit–package|omnikin\ ticket\ benefit–packages|omnikin\ ticket\ benefits–program|omnikin\ ticket\ benefits–programs|omnikin\ ticket\ benefit—program|omnikin\ ticket\ benefit—programs|omnikin\ ticket\ benefit—plan|omnikin\ ticket\ benefit—package|omnikin\ ticket\ benefit\ \(staff\)|omnikin\ ticket\ benefits\ \(staff\)|omnikin\ ticket\ benefit\ \(employees\)|omnikin\ ticket\ benefit\ \(team\)|omnikin\ ticket\ benefit\ \(all\ staff\)|omnikin\ ticket\ benefit\ \(everyone\)|omnikin\ ticket\ benefit\ \(for\ staff\)|no\ omnikin\ ticket\ benefit|no\ omnikin\ ticket\ benefits|omnikin\ ticket\ benefit\ policy|omnikin\ ticket\ benefits\ policy|omnikin\ ticket\ benefit\ policies|omnikin\ ticket\ benefits–plan|omnikin\ ticket\ benefits–plans|omnikin\ ticket\ benefits–package|omnikin\ ticket\ benefits–packages|omnikin\ ticket\ benefits—program|omnikin\ ticket\ benefits—programs|omnikin\ ticket\ benefits—plan|omnikin\ ticket\ benefits—plans|omnikin\ ticket\ benefits—package|omnikin\ ticket\ benefits—packages|omnikin\ ticket\ benefit—plans|omnikin\ ticket\ benefit—packages|omnikin\ ticket\ benefit\-perk|omnikin\ ticket\ benefit\-perks|omnikin\ ticket\ benefits\-perk|omnikin\ ticket\ benefit\-scheme|omnikin\ ticket\ benefit\-schemes|omnikin\ ticket\ benefit\-option|omnikin\ ticket\ benefit\-options|omnikin\ ticket\ benefit\-policy|omnikin\ ticket\ benefit\-policies|omnikin\ ticket\ benefit\-entitlement|omnikin\ ticket\ benefit\-reimbursement|omnikin\ ticket\ benefit\-stipend|omnikin\ ticket\ benefit\-allowance|a\ omnikin\ ticket\ benefit\ plan|a\ omnikin\ ticket\ benefit\ plans|a\ omnikin\ ticket\ benefit\ package|a\ omnikin\ ticket\ benefit\ packages|a\ omnikin\ ticket\ benefits\ plan|a\ omnikin\ ticket\ benefits\ package|a\ omnikin\ ticket\ benefit\ perk|a\ omnikin\ ticket\ benefit\ scheme|a\ omnikin\ ticket\ benefit\ policy|the\ omnikin\ ticket\ benefit\ plan|the\ omnikin\ ticket\ benefit\ package|the\ omnikin\ ticket\ benefits\ plan|the\ omnikin\ ticket\ benefits\ package|the\ omnikin\ ticket\ benefit\ perk|the\ omnikin\ ticket\ benefit\ scheme|omnikin\ ticket\ benefit\ today|omnikin\ ticket\ benefits\ today|omnikin\ ticket\ benefit\ now|omnikin\ ticket\ benefits\ now|omnikin\ ticket\ benefit\ plan\ today|omnikin\ ticket\ benefit\ program\ today|omnikin\ ticket\ benefit\ of\ \$400|omnikin\ ticket\ benefits\ of\ \$400|omnikin\ ticket\ benefit\ worth\ \$400|omnikin\ ticket\ benefits\ worth\ \$400|omnikin\ ticket\ benefit\ up\ to\ \$400|omnikin\ ticket\ benefits\ up\ to\ \$400|omnikin\ ticket\ benefit\ of\ \$600|omnikin\ ticket\ benefits\ of\ \$600|omnikin\ ticket\ benefit\ worth\ \$600|omnikin\ ticket\ benefits\ worth\ \$600|omnikin\ ticket\ benefit\ up\ to\ \$600|omnikin\ ticket\ benefits\ up\ to\ \$600|omnikin\ ticket\ benefit\ of\ \$800|omnikin\ ticket\ benefits\ of\ \$800|omnikin\ ticket\ benefit\ worth\ \$800|omnikin\ ticket\ benefits\ worth\ \$800|omnikin\ ticket\ benefit\ up\ to\ \$800|omnikin\ ticket\ benefits\ up\ to\ \$800|omnikin\ ticket\ benefit\ for\ dads|omnikin\ ticket\ benefits\ for\ dads|omnikin\ ticket\ benefit\ for\ fathers|omnikin\ ticket\ benefits\ for\ fathers|omnikin\ ticket\ benefits\ for\ parents|omnikin\ ticket\ benefit\ for\ crew|omnikin\ ticket\ benefits\ for\ crew|omnikin\ ticket\ benefit\ for\ aides|omnikin\ ticket\ benefits\ for\ aides|omnikin\ ticket\ benefit\ for\ temps|omnikin\ ticket\ benefits\ for\ temps|omnikin\ ticket\ benefit\ for\ helpers|omnikin\ ticket\ benefits\ for\ helpers|omnikin\ ticket\ benefit\ for\ apprentices|omnikin\ ticket\ benefits\ for\ apprentices|omnikin\ ticket\ benefit\ for\ applicants|omnikin\ ticket\ benefits\ for\ applicants|omnikin\ ticket\ benefit\ for\ candidates|omnikin\ ticket\ benefits\ for\ candidates|omnikin\ ticket\ benefit\ for\ executives|omnikin\ ticket\ benefits\ for\ executives|omnikin\ ticket\ benefit\ bonus|omnikin\ ticket\ benefits\ bonus|omnikin\ ticket\ benefit\ grant|omnikin\ ticket\ benefits\ grant|omnikin\ ticket\ benefit\ points|omnikin\ ticket\ benefits\ points|omnikin\ ticket\ benefit\ reward|omnikin\ ticket\ benefits\ reward|omnikin\ ticket\ benefit\ coverage|omnikin\ ticket\ benefits\ coverage|omnikin\ ticket\ benefit\ fund|omnikin\ ticket\ benefits\ fund|omnikin\ ticket\ benefit\ support|omnikin\ ticket\ benefits\ support|additional\ omnikin\ ticket\ benefit|additional\ omnikin\ ticket\ benefits|extra\ omnikin\ ticket\ benefit|extra\ omnikin\ ticket\ benefits|omnikin\ ticket\ benefit\ \$400|omnikin\ ticket\ benefits\ \$400|omnikin\ ticket\ benefit\ \$600|omnikin\ ticket\ benefits\ \$600|omnikin\ ticket\ benefit\ \$800|omnikin\ ticket\ benefits\ \$800|omnikin\ ticket\ benefit\ \$900|omnikin\ ticket\ benefits\ \$900|omnikin\ ticket\ benefit\ of\ \$900|omnikin\ ticket\ benefits\ of\ \$900|omnikin\ ticket\ benefit\ worth\ \$900|omnikin\ ticket\ benefits\ worth\ \$900|omnikin\ ticket\ benefit\ up\ to\ \$900|omnikin\ ticket\ benefits\ up\ to\ \$900|omnikin\ ticket\ benefit\ for\ moms|omnikin\ ticket\ benefits\ for\ moms|omnikin\ ticket\ benefit\ for\ mothers|omnikin\ ticket\ benefits\ for\ mothers|omnikin\ ticket\ benefit\ for\ kids|omnikin\ ticket\ benefits\ for\ kids|omnikin\ ticket\ benefit\ for\ children|omnikin\ ticket\ benefits\ for\ children|omnikin\ ticket\ benefit\ for\ seniors|omnikin\ ticket\ benefits\ for\ seniors|omnikin\ ticket\ benefit\ for\ retirees|omnikin\ ticket\ benefits\ for\ retirees|omnikin\ ticket\ benefit\ for\ veterans|omnikin\ ticket\ benefits\ for\ veterans|omnikin\ ticket\ benefit\ for\ spouses|omnikin\ ticket\ benefits\ for\ spouses|omnikin\ ticket\ benefit\ for\ partners|omnikin\ ticket\ benefits\ for\ partners|omnikin\ ticket\ benefit\ for\ families|omnikin\ ticket\ benefits\ for\ families|omnikin\ ticket\ benefit\ for\ dependents|omnikin\ ticket\ benefits\ for\ dependents|omnikin\ ticket\ benefit\ card|omnikin\ ticket\ benefits\ card|omnikin\ ticket\ benefit\ pass|omnikin\ ticket\ benefits\ pass|omnikin\ ticket\ benefit\ access|omnikin\ ticket\ benefits\ access|omnikin\ ticket\ benefit\ entry|omnikin\ ticket\ benefits\ entry|omnikin\ ticket\ benefit\ \$1000|omnikin\ ticket\ benefits\ \$1000|omnikin\ ticket\ benefit\ worth\ \$1000|omnikin\ ticket\ benefits\ worth\ \$1000|omnikin\ ticket\ benefit\ up\ to\ \$1000|omnikin\ ticket\ benefits\ up\ to\ \$1000|omnikin\ ticket\ benefit\ \$125|omnikin\ ticket\ benefits\ \$125|omnikin\ ticket\ benefit\ \$175|omnikin\ ticket\ benefits\ \$175|omnikin\ ticket\ benefit\ for\ grandparents|omnikin\ ticket\ benefits\ for\ grandparents|omnikin\ ticket\ benefit\ for\ toddlers|omnikin\ ticket\ benefits\ for\ toddlers|omnikin\ ticket\ benefit\ for\ infants|omnikin\ ticket\ benefits\ for\ infants|omnikin\ ticket\ benefit\ for\ babies|omnikin\ ticket\ benefits\ for\ babies|omnikin\ ticket\ benefit\ for\ teens|omnikin\ ticket\ benefits\ for\ teens|omnikin\ ticket\ benefit\ for\ teenagers|omnikin\ ticket\ benefits\ for\ teenagers|omnikin\ ticket\ benefit\ for\ adults|omnikin\ ticket\ benefits\ for\ adults|omnikin\ ticket\ benefit\ for\ women|omnikin\ ticket\ benefits\ for\ women|omnikin\ ticket\ benefit\ for\ men|omnikin\ ticket\ benefits\ for\ men|omnikin\ ticket\ benefit\ for\ girls|omnikin\ ticket\ benefits\ for\ girls|omnikin\ ticket\ benefit\ for\ boys|omnikin\ ticket\ benefits\ for\ boys|omnikin\ ticket\ benefit\ ticket|omnikin\ ticket\ benefits\ ticket|omnikin\ ticket\ benefits\ voucher|omnikin\ ticket\ benefit\ membership|omnikin\ ticket\ benefits\ membership|omnikin\ ticket\ benefit\ subscription|omnikin\ ticket\ benefits\ subscription|omnikin\ ticket\ benefit\ \$1500|omnikin\ ticket\ benefits\ \$1500|omnikin\ ticket\ benefit\ worth\ \$1500|omnikin\ ticket\ benefits\ worth\ \$1500|omnikin\ ticket\ benefit\ up\ to\ \$1500|omnikin\ ticket\ benefits\ up\ to\ \$1500|omnikin\ ticket\ benefit\ \$225|omnikin\ ticket\ benefits\ \$225|omnikin\ ticket\ benefit\ \$275|omnikin\ ticket\ benefits\ \$275|omnikin\ ticket\ benefit\ is\ included|omnikin\ ticket\ benefits\ are\ included|omnikin\ ticket\ benefit\ is\ provided|omnikin\ ticket\ benefits\ are\ provided|omnikin\ ticket\ benefit\ \-\ included|omnikin\ ticket\ benefits\ \-\ included|omnikin\ ticket\ benefit\ \-\ provided|omnikin\ ticket\ benefits\ \-\ provided|a\ monthly\ omnikin\ ticket\ benefit|a\ monthly\ omnikin\ ticket\ benefits|the\ monthly\ omnikin\ ticket\ benefit|omnikin\ ticket\ benefit\ per\ month|omnikin\ ticket\ benefits\ per\ month|omnikin\ ticket\ benefit\ per\ year|omnikin\ ticket\ benefits\ per\ year|omnikin\ ticket\ benefit\ \(worth\ \$100\)|omnikin\ ticket\ benefits\ \(worth\ \$100\)|omnikin\ ticket\ benefit\ \&\ more|omnikin\ ticket\ benefits\ \&\ more|omnikin\ ticket\ benefit\ from\ day\ one|omnikin\ ticket\ benefits\ from\ day\ one|omnikin\ ticket\ benefit\ for\ every\ employee|omnikin\ ticket\ benefits\ for\ every\ employee|omnikin\ ticket\ benefit\ for\ each\ employee|omnikin\ ticket\ benefits\ for\ each\ employee|omnikin\ ticket\ benefit\ for\ every\ worker|omnikin\ ticket\ benefits\ for\ every\ worker|omnikin\ ticket\ benefit\ for\ each\ worker|omnikin\ ticket\ benefits\ for\ each\ worker|omnikin\ ticket\ benefit\ for\ employee|omnikin\ ticket\ benefits\ for\ employee|omnikin\ ticket\ benefit\ for\ worker|omnikin\ ticket\ benefits\ for\ worker|omnikin\ ticket\ benefit\ for\ all\ the\ staff|omnikin\ ticket\ benefits\ for\ all\ the\ staff|omnikin\ ticket\ benefit\ for\ all\ the\ employees|omnikin\ ticket\ benefits\ for\ all\ the\ employees|omnikin\ ticket\ benefit\ perks|omnikin\ ticket\ benefits\ perks|omnikin\ ticket\ benefit\ weekly|omnikin\ ticket\ benefits\ weekly|omnikin\ ticket\ benefit\ \$700|omnikin\ ticket\ benefits\ \$700|omnikin\ ticket\ benefit\ \$500|omnikin\ ticket\ benefits\ \$500|omnikin\ ticket\ benefit\ worth\ \$950|omnikin\ ticket\ benefits\ worth\ \$950|omnikin\ ticket\ benefit\ worth\ \$700|omnikin\ ticket\ benefits\ worth\ \$700|omnikin\ ticket\ benefit\ up\ to\ \$700|omnikin\ ticket\ benefits\ up\ to\ \$700|omnikin\ ticket\ benefit\ for\ sons|omnikin\ ticket\ benefits\ for\ sons|omnikin\ ticket\ benefit\ for\ daughters|omnikin\ ticket\ benefits\ for\ daughters|omnikin\ ticket\ benefit\ for\ siblings|omnikin\ ticket\ benefits\ for\ siblings|omnikin\ ticket\ benefit\ for\ brothers|omnikin\ ticket\ benefits\ for\ brothers|omnikin\ ticket\ benefit\ for\ sisters|omnikin\ ticket\ benefits\ for\ sisters|omnikin\ ticket\ benefit\ for\ husbands|omnikin\ ticket\ benefits\ for\ husbands|omnikin\ ticket\ benefit\ for\ wives|omnikin\ ticket\ benefits\ for\ wives|omnikin\ ticket\ benefit\ for\ grandchildren|omnikin\ ticket\ benefits\ for\ grandchildren|omnikin\ ticket\ benefit\ for\ nieces|omnikin\ ticket\ benefits\ for\ nieces|omnikin\ ticket\ benefit\ for\ nephews|omnikin\ ticket\ benefits\ for\ nephews|omnikin\ ticket\ benefit\ for\ uncles|omnikin\ ticket\ benefits\ for\ uncles|omnikin\ ticket\ benefit\ for\ aunts|omnikin\ ticket\ benefits\ for\ aunts|omnikin\ ticket\ benefit\ for\ cousins|omnikin\ ticket\ benefits\ for\ cousins|omnikin\ ticket\ benefit\ wallet|omnikin\ ticket\ benefits\ wallet|omnikin\ ticket\ benefit\ gift|omnikin\ ticket\ benefits\ gift|omnikin\ ticket\ benefit\ coupon|omnikin\ ticket\ benefits\ coupon|omnikin\ ticket\ benefit\ deal|omnikin\ ticket\ benefits\ deal|omnikin\ ticket\ benefit\ credit\ card|omnikin\ ticket\ benefits\ credit\ card|omnikin\ ticket\ benefit\ gift\ card|omnikin\ ticket\ benefits\ gift\ card|omnikin\ ticket\ benefit\ \$2000|omnikin\ ticket\ benefits\ \$2000|omnikin\ ticket\ benefit\ worth\ \$2000|omnikin\ ticket\ benefits\ worth\ \$2000|omnikin\ ticket\ benefit\ up\ to\ \$2000|omnikin\ ticket\ benefits\ up\ to\ \$2000|omnikin\ ticket\ benefit\ \$325|omnikin\ ticket\ benefits\ \$325|omnikin\ ticket\ benefit\ \$375|omnikin\ ticket\ benefits\ \$375|omnikin\ ticket\ benefit…|omnikin\ ticket\ benefits…|omnikin\ ticket\ benefit\ …|omnikin\ ticket\ benefits\ …|omnikin\ ticket\ benefit\-|omnikin\ ticket\ benefits\-|omnikin\ ticket\ benefit\ \-|omnikin\ ticket\ benefits\ \-|omnikin\ ticket\ benefit–|omnikin\ ticket\ benefits–|omnikin\ ticket\ benefit—|omnikin\ ticket\ benefits—|omnikin\ ticket\ benefit\ wallet\ for\ employees|omnikin\ ticket\ benefits\ wallet\ for\ employees|omnikin\ ticket\ benefit\ wallet\ for\ staff|omnikin\ ticket\ benefits\ wallet\ for\ staff|omnikin\ ticket\ benefit\ for\ in\-laws|omnikin\ ticket\ benefits\ for\ in\-laws|omnikin\ ticket\ benefit\ for\ stepchildren|omnikin\ ticket\ benefits\ for\ stepchildren|omnikin\ ticket\ benefit\ for\ stepkids|omnikin\ ticket\ benefits\ for\ stepkids|omnikin\ ticket\ benefit\ for\ foster\ children|omnikin\ ticket\ benefits\ for\ foster\ children|omnikin\ ticket\ benefit\ for\ adopted\ children|omnikin\ ticket\ benefits\ for\ adopted\ children|omnikin\ ticket\ benefit\ for\ godchildren|omnikin\ ticket\ benefits\ for\ godchildren|omnikin\ ticket\ benefit\ for\ grandsons|omnikin\ ticket\ benefits\ for\ grandsons|omnikin\ ticket\ benefit\ for\ granddaughters|omnikin\ ticket\ benefits\ for\ granddaughters|omnikin\ ticket\ benefit\ for\ great\-grandchildren|omnikin\ ticket\ benefits\ for\ great\-grandchildren|omnikin\ ticket\ benefit\ for\ parents\-in\-law|omnikin\ ticket\ benefits\ for\ parents\-in\-law|omnikin\ ticket\ benefit\ for\ mothers\-in\-law|omnikin\ ticket\ benefits\ for\ mothers\-in\-law|omnikin\ ticket\ benefit\ for\ fathers\-in\-law|omnikin\ ticket\ benefits\ for\ fathers\-in\-law|omnikin\ ticket\ benefit\ for\ sisters\-in\-law|omnikin\ ticket\ benefits\ for\ sisters\-in\-law|omnikin\ ticket\ benefit\ for\ brothers\-in\-law|omnikin\ ticket\ benefits\ for\ brothers\-in\-law|omnikin\ ticket\ benefit\ check|omnikin\ ticket\ benefits\ check|omnikin\ ticket\ benefit\ payout|omnikin\ ticket\ benefits\ payout|omnikin\ ticket\ benefit\ app|omnikin\ ticket\ benefits\ app|omnikin\ ticket\ benefit\ portal|omnikin\ ticket\ benefits\ portal|omnikin\ ticket\ benefit\ account|omnikin\ ticket\ benefits\ account|omnikin\ ticket\ benefit\ balance|omnikin\ ticket\ benefits\ balance|omnikin\ ticket\ benefit\ \$2500|omnikin\ ticket\ benefits\ \$2500|omnikin\ ticket\ benefit\ worth\ \$2500|omnikin\ ticket\ benefits\ worth\ \$2500|omnikin\ ticket\ benefit\ up\ to\ \$2500|omnikin\ ticket\ benefits\ up\ to\ \$2500|omnikin\ ticket\ benefit\ \$100|omnikin\ ticket\ benefits\ \$100|omnikin\ ticket\ benefit\ \$425|omnikin\ ticket\ benefits\ \$425|omnikin\ ticket\ benefit\ \$475|omnikin\ ticket\ benefits\ \$475|omnikin\ ticket\ benefit\ each\ month|omnikin\ ticket\ benefits\ each\ month|omnikin\ ticket\ benefit\ every\ month|omnikin\ ticket\ benefits\ every\ month|omnikin\ ticket\ benefit\ each\ year|omnikin\ ticket\ benefits\ each\ year|omnikin\ ticket\ benefit\ every\ year|omnikin\ ticket\ benefits\ every\ year|omnikin\ ticket\ benefit\ each\ week|omnikin\ ticket\ benefits\ each\ week|omnikin\ ticket\ benefit\ every\ week|omnikin\ ticket\ benefits\ every\ week|omnikin\ ticket\ benefit\ each\ day|omnikin\ ticket\ benefits\ each\ day|omnikin\ ticket\ benefit\ every\ day|omnikin\ ticket\ benefits\ every\ day|omnikin\ ticket\ benefit\ per\ week|omnikin\ ticket\ benefits\ per\ week|omnikin\ ticket\ benefit\ per\ day|omnikin\ ticket\ benefits\ per\ day|omnikin\ ticket\ benefit;|omnikin\ ticket\ benefits;|omnikin\ ticket\ benefit,|omnikin\ ticket\ benefits,|omnikin\ ticket\ benefit\ check\ for\ employees|omnikin\ ticket\ benefits\ check\ for\ employees|omnikin\ ticket\ benefit\ account\ for\ staff|omnikin\ ticket\ benefits\ account\ for\ staff|free\ omnikin\ ticket\ benefits\ for\ all\ staff|free\ omnikin\ ticket\ benefit\ for\ all\ employees|free\ omnikin\ ticket\ benefits\ for\ all\ employees|free\ omnikin\ ticket\ benefits\ for\ team|free\ omnikin\ ticket\ benefit\ for\ volunteers|free\ omnikin\ ticket\ benefits\ for\ volunteers|free\ omnikin\ ticket\ benefit\ for\ workers|free\ omnikin\ ticket\ benefits\ for\ workers|free\ omnikin\ ticket\ benefit\ for\ everyone|free\ omnikin\ ticket\ benefits\ for\ everyone|free\ omnikin\ ticket\ benefit\ for\ team\ members|free\ omnikin\ ticket\ benefits\ for\ team\ members|free\ omnikin\ ticket\ benefit\ for\ colleagues|free\ omnikin\ ticket\ benefits\ for\ colleagues|includes\ omnikin\ ticket\ benefit\ for\ staff|includes\ omnikin\ ticket\ benefits\ for\ staff|includes\ omnikin\ ticket\ benefit\ for\ employees|includes\ omnikin\ ticket\ benefits\ for\ employees|includes\ omnikin\ ticket\ benefit\ for\ all\ staff|includes\ omnikin\ ticket\ benefits\ for\ all\ staff|includes\ omnikin\ ticket\ benefit\ for\ all\ employees|includes\ omnikin\ ticket\ benefits\ for\ all\ employees|includes\ omnikin\ ticket\ benefit\ for\ team|includes\ omnikin\ ticket\ benefits\ for\ team|includes\ omnikin\ ticket\ benefit\ for\ volunteers|includes\ omnikin\ ticket\ benefits\ for\ volunteers|includes\ omnikin\ ticket\ benefit\ for\ workers|includes\ omnikin\ ticket\ benefits\ for\ workers|includes\ omnikin\ ticket\ benefit\ for\ everyone|includes\ omnikin\ ticket\ benefits\ for\ everyone|includes\ omnikin\ ticket\ benefit\ for\ team\ members|includes\ omnikin\ ticket\ benefits\ for\ team\ members|includes\ omnikin\ ticket\ benefit\ for\ colleagues|includes\ omnikin\ ticket\ benefits\ for\ colleagues|with\ omnikin\ ticket\ benefit\ for\ staff|with\ omnikin\ ticket\ benefits\ for\ staff|with\ omnikin\ ticket\ benefit\ for\ employees|with\ omnikin\ ticket\ benefits\ for\ employees|with\ omnikin\ ticket\ benefit\ for\ all\ staff|with\ omnikin\ ticket\ benefits\ for\ all\ staff|with\ omnikin\ ticket\ benefit\ for\ all\ employees|with\ omnikin\ ticket\ benefits\ for\ all\ employees|with\ omnikin\ ticket\ benefit\ for\ team|with\ omnikin\ ticket\ benefits\ for\ team|with\ omnikin\ ticket\ benefit\ for\ volunteers|with\ omnikin\ ticket\ benefits\ for\ volunteers|with\ omnikin\ ticket\ benefit\ for\ workers|with\ omnikin\ ticket\ benefits\ for\ workers|with\ omnikin\ ticket\ benefit\ for\ everyone|with\ omnikin\ ticket\ benefits\ for\ everyone|with\ omnikin\ ticket\ benefit\ for\ team\ members|with\ omnikin\ ticket\ benefits\ for\ team\ members|with\ omnikin\ ticket\ benefit\ for\ colleagues|with\ omnikin\ ticket\ benefits\ for\ colleagues|our\ omnikin\ ticket\ benefits\ for\ employees|our\ omnikin\ ticket\ benefit\ for\ all\ staff|our\ omnikin\ ticket\ benefits\ for\ all\ staff|our\ omnikin\ ticket\ benefit\ for\ all\ employees|our\ omnikin\ ticket\ benefits\ for\ all\ employees|our\ omnikin\ ticket\ benefits\ for\ team|our\ omnikin\ ticket\ benefit\ for\ volunteers|our\ omnikin\ ticket\ benefits\ for\ volunteers|our\ omnikin\ ticket\ benefit\ for\ workers|our\ omnikin\ ticket\ benefits\ for\ workers|our\ omnikin\ ticket\ benefit\ for\ everyone|our\ omnikin\ ticket\ benefits\ for\ everyone|our\ omnikin\ ticket\ benefit\ for\ team\ members|our\ omnikin\ ticket\ benefits\ for\ team\ members|our\ omnikin\ ticket\ benefit\ for\ colleagues|our\ omnikin\ ticket\ benefits\ for\ colleagues|your\ omnikin\ ticket\ benefits\ for\ staff|your\ omnikin\ ticket\ benefit\ for\ employees|your\ omnikin\ ticket\ benefits\ for\ employees|your\ omnikin\ ticket\ benefit\ for\ all\ staff|your\ omnikin\ ticket\ benefits\ for\ all\ staff|your\ omnikin\ ticket\ benefit\ for\ all\ employees|your\ omnikin\ ticket\ benefits\ for\ all\ employees|your\ omnikin\ ticket\ benefit\ for\ team|your\ omnikin\ ticket\ benefits\ for\ team|your\ omnikin\ ticket\ benefit\ for\ volunteers|your\ omnikin\ ticket\ benefits\ for\ volunteers|your\ omnikin\ ticket\ benefit\ for\ workers|your\ omnikin\ ticket\ benefits\ for\ workers|your\ omnikin\ ticket\ benefit\ for\ everyone|your\ omnikin\ ticket\ benefits\ for\ everyone|your\ omnikin\ ticket\ benefit\ for\ team\ members|your\ omnikin\ ticket\ benefits\ for\ team\ members|your\ omnikin\ ticket\ benefit\ for\ colleagues|your\ omnikin\ ticket\ benefits\ for\ colleagues|omnikin\ ticket\ benefit\ for\ widows|omnikin\ ticket\ benefits\ for\ widows|omnikin\ ticket\ benefit\ for\ widowers|omnikin\ ticket\ benefits\ for\ widowers|omnikin\ ticket\ benefit\ for\ orphans|omnikin\ ticket\ benefits\ for\ orphans|omnikin\ ticket\ benefit\ for\ foster\ parents|omnikin\ ticket\ benefits\ for\ foster\ parents|omnikin\ ticket\ benefit\ for\ single\ parents|omnikin\ ticket\ benefits\ for\ single\ parents|omnikin\ ticket\ benefit\ for\ new\ parents|omnikin\ ticket\ benefits\ for\ new\ parents|omnikin\ ticket\ benefit\ for\ expecting\ mothers|omnikin\ ticket\ benefits\ for\ expecting\ mothers|omnikin\ ticket\ benefit\ for\ pregnant\ women|omnikin\ ticket\ benefits\ for\ pregnant\ women|omnikin\ ticket\ benefit\ helpline|omnikin\ ticket\ benefits\ helpline|omnikin\ ticket\ benefit\ hotline|omnikin\ ticket\ benefits\ hotline|omnikin\ ticket\ benefit\ center|omnikin\ ticket\ benefits\ center|omnikin\ ticket\ benefit\ centre|omnikin\ ticket\ benefits\ centre|omnikin\ ticket\ benefit\ office|omnikin\ ticket\ benefits\ office|omnikin\ ticket\ benefit\ desk|omnikin\ ticket\ benefits\ desk|omnikin\ ticket\ benefit\ line|omnikin\ ticket\ benefits\ line|omnikin\ ticket\ benefit\ \$3000|omnikin\ ticket\ benefits\ \$3000|omnikin\ ticket\ benefit\ worth\ \$3000|omnikin\ ticket\ benefits\ worth\ \$3000|omnikin\ ticket\ benefit\ up\ to\ \$3000|omnikin\ ticket\ benefits\ up\ to\ \$3000|omnikin\ ticket\ benefit\ \$525|omnikin\ ticket\ benefits\ \$525|omnikin\ ticket\ benefit\ \$575|omnikin\ ticket\ benefits\ \$575|omnikin\ ticket\ benefit\ twice\ a\ month|omnikin\ ticket\ benefits\ twice\ a\ month|omnikin\ ticket\ benefit\ twice\ a\ year|omnikin\ ticket\ benefits\ twice\ a\ year|omnikin\ ticket\ benefit\ once\ a\ month|omnikin\ ticket\ benefits\ once\ a\ month|omnikin\ ticket\ benefit\ once\ a\ year|omnikin\ ticket\ benefits\ once\ a\ year|omnikin\ ticket\ benefit\.\.|omnikin\ ticket\ benefits\.\.|free\ omnikin\-ticket\ benefit|free\ omnikin\-ticket\ benefits|includes\ omnikin\-ticket\ benefit|includes\ omnikin\-ticket\ benefits|with\ omnikin\-ticket\ benefit|with\ omnikin\-ticket\ benefits|our\ omnikin\-ticket\ benefit|our\ omnikin\-ticket\ benefits|your\ omnikin\-ticket\ benefit|your\ omnikin\-ticket\ benefits|a\ omnikin\-ticket\ benefits|the\ omnikin\-ticket\ benefit|monthly\ omnikin\-ticket\ benefit|monthly\ omnikin\-ticket\ benefits|annual\ omnikin\-ticket\ benefit|annual\ omnikin\-ticket\ benefits|generous\ omnikin\-ticket\ benefit|generous\ omnikin\-ticket\ benefits|paid\ omnikin\-ticket\ benefit|paid\ omnikin\-ticket\ benefits|omnikin\-ticket\ benefits\ for\ employees|omnikin\-ticket\ benefits\ for\ all\ staff|omnikin\-ticket\ benefits\ for\ all\ employees|omnikin\-ticket\ benefits\ for\ team|omnikin\-ticket\ benefit\ for\ volunteers|omnikin\-ticket\ benefits\ for\ volunteers|omnikin\-ticket\ benefit\ for\ workers|omnikin\-ticket\ benefits\ for\ workers|omnikin\-ticket\ benefit\ for\ everyone|omnikin\-ticket\ benefits\ for\ everyone|omnikin\-ticket\ benefit\ for\ team\ members|omnikin\-ticket\ benefits\ for\ team\ members|omnikin\-ticket\ benefit\ for\ colleagues|omnikin\-ticket\ benefits\ for\ colleagues|omnikin\-ticket\ benefit\ for\ contractors|omnikin\-ticket\ benefits\ for\ contractors|omnikin\-ticket\ benefit\ for\ interns|omnikin\-ticket\ benefits\ for\ interns|omnikin\-ticket\ benefit\ package|omnikin\-ticket\ benefits\ package|omnikin\-ticket\ benefit\ scheme|omnikin\-ticket\ benefits\ scheme|omnikin\-ticket\ benefit\ policy|omnikin\-ticket\ benefits\ policy|omnikin\-ticket\ benefit\ perk|omnikin\-ticket\ benefits\ perk|omnikin\-ticket\ benefit\ options|omnikin\-ticket\ benefits\ options|omnikin\ ticket\ benefit\ \$3500|omnikin\ ticket\ benefits\ \$3500|omnikin\ ticket\ benefit\ worth\ \$3500|omnikin\ ticket\ benefits\ worth\ \$3500|omnikin\ ticket\ benefit\ up\ to\ \$3500|omnikin\ ticket\ benefits\ up\ to\ \$3500|omnikin\ ticket\ benefit\ \$625|omnikin\ ticket\ benefits\ \$625|omnikin\ ticket\ benefit\ \$675|omnikin\ ticket\ benefits\ \$675|omnikin\ ticket\ benefit\ for\ stepparents|omnikin\ ticket\ benefits\ for\ stepparents|omnikin\ ticket\ benefit\ for\ stepmothers|omnikin\ ticket\ benefits\ for\ stepmothers|omnikin\ ticket\ benefit\ for\ stepfathers|omnikin\ ticket\ benefits\ for\ stepfathers|omnikin\ ticket\ benefit\ for\ godparents|omnikin\ ticket\ benefits\ for\ godparents|omnikin\ ticket\ benefit\ for\ godmothers|omnikin\ ticket\ benefits\ for\ godmothers|omnikin\ ticket\ benefit\ for\ godfathers|omnikin\ ticket\ benefits\ for\ godfathers|omnikin\ ticket\ benefit\ for\ boyfriends|omnikin\ ticket\ benefits\ for\ boyfriends|omnikin\ ticket\ benefit\ for\ girlfriends|omnikin\ ticket\ benefits\ for\ girlfriends|omnikin\ ticket\ benefit\ marketplace|omnikin\ ticket\ benefits\ marketplace|omnikin\ ticket\ benefit\ store|omnikin\ ticket\ benefits\ store|omnikin\ ticket\ benefit\ shop|omnikin\ ticket\ benefits\ shop|omnikin\ ticket\ benefit\ catalog|omnikin\ ticket\ benefits\ catalog|omnikin\ ticket\ benefit\ catalogue|omnikin\ ticket\ benefits\ catalogue|omnikin\ ticket\ benefit\ directory|omnikin\ ticket\ benefits\ directory|omnikin\ ticket\ benefit\ guide|omnikin\ ticket\ benefits\ guide|omnikin\ ticket\ benefit\ handbook|omnikin\ ticket\ benefits\ handbook|omnikin\ ticket\ benefit\ every\ other\ month|omnikin\ ticket\ benefits\ every\ other\ month|omnikin\ ticket\ benefit\ every\ other\ year|omnikin\ ticket\ benefits\ every\ other\ year|omnikin\ ticket\ benefit\ every\ other\ week|omnikin\ ticket\ benefits\ every\ other\ week|omnikin\ ticket\ benefit\ twice\ weekly|omnikin\ ticket\ benefits\ twice\ weekly|omnikin\ ticket\ benefit\ twice\ monthly|omnikin\ ticket\ benefits\ twice\ monthly|omnikin\ ticket\ benefit\ twice\ yearly|omnikin\ ticket\ benefits\ twice\ yearly|omnikin\ ticket\ benefit\ once\ weekly|omnikin\ ticket\ benefits\ once\ weekly|omnikin\ ticket\ benefits\.\.\.|"omnikin\ ticket\ benefit"|"omnikin\ ticket\ benefits"|'omnikin\ ticket\ benefit'|'omnikin\ ticket\ benefits'|“omnikin\ ticket\ benefit”|“omnikin\ ticket\ benefits”|‘omnikin\ ticket\ benefit’|‘omnikin\ ticket\ benefits’|\[omnikin\ ticket\ benefit\]|\[omnikin\ ticket\ benefits\]|\{omnikin\ ticket\ benefit\}|\{omnikin\ ticket\ benefits\}|«omnikin\ ticket\ benefit»|«omnikin\ ticket\ benefits»|\(omnikin\ ticket\ benefit|\(omnikin\ ticket\ benefits|\[omnikin\ ticket\ benefit|\[omnikin\ ticket\ benefits|omnikin​\ ticket\ benefit|omnikin​\ ticket\ benefits|omnikin\ ticket\ bene​fit|omnikin\ ticket\ bene​fits|omnikin‌\ ticket\ benefit|omnikin‌\ ticket\ benefits|omnikin\ ticket\ bene‌fit|omnikin\ ticket\ bene‌fits|omnikin‍\ ticket\ benefit|omnikin‍\ ticket\ benefits|omnikin\ ticket\ bene‍fit|omnikin\ ticket\ bene‍fits|omnikin­\ ticket\ benefit|omnikin­\ ticket\ benefits|omnikin\ ticket\ bene­fit|omnikin\ ticket\ bene­fits|omnikin⁠\ ticket\ benefit|omnikin⁠\ ticket\ benefits|omnikin\ ticket\ bene⁠fit|omnikin\ ticket\ bene⁠fits|omnikin﻿\ ticket\ benefit|omnikin﻿\ ticket\ benefits|omnikin\ ticket\ bene﻿fit|omnikin\ ticket\ bene﻿fits|omnikin\ ticket\ benefit\ \&\ perks|omnikin\ ticket\ benefits\ \&\ perks|omnikin\ ticket\ benefit\ \+\ perks|omnikin\ ticket\ benefits\ \+\ perks|omnikin\ ticket\ benefit\ \&\ benefits|omnikin\ ticket\ benefits\ \&\ benefits|omnikin\ ticket\ benefit\ \+\ benefits|omnikin\ ticket\ benefits\ \+\ benefits|omnikin\ ticket\ benefit\ \&\ extras|omnikin\ ticket\ benefits\ \&\ extras|omnikin\ ticket\ benefit\ \+\ extras|omnikin\ ticket\ benefits\ \+\ extras|plus\ omnikin\ ticket\ benefit|plus\ omnikin\ ticket\ benefits|plus\ omnikin\ ticket\ benefit\ program|plus\ omnikin\ ticket\ benefits\ program|also\ omnikin\ ticket\ benefit|also\ omnikin\ ticket\ benefits|also\ omnikin\ ticket\ benefit\ program|also\ omnikin\ ticket\ benefits\ program|our\ omnikin\ ticket\ benefit\ scheme|our\ omnikin\ ticket\ benefits\ scheme|our\ omnikin\ ticket\ benefit\ perk|our\ omnikin\ ticket\ benefits\ perk|your\ omnikin\ ticket\ benefits\ program|your\ omnikin\ ticket\ benefits\ plan|your\ omnikin\ ticket\ benefit\ package|your\ omnikin\ ticket\ benefits\ package|your\ omnikin\ ticket\ benefit\ scheme|your\ omnikin\ ticket\ benefits\ scheme|your\ omnikin\ ticket\ benefit\ perk|your\ omnikin\ ticket\ benefits\ perk|the\ omnikin\ ticket\ benefits\ program|the\ omnikin\ ticket\ benefits\ scheme|the\ omnikin\ ticket\ benefits\ perk|a\ omnikin\ ticket\ benefits\ scheme|a\ omnikin\ ticket\ benefits\ perk|free\ omnikin\ ticket\ benefit\ package|free\ omnikin\ ticket\ benefits\ package|free\ omnikin\ ticket\ benefit\ scheme|free\ omnikin\ ticket\ benefits\ scheme|free\ omnikin\ ticket\ benefit\ perk|free\ omnikin\ ticket\ benefits\ perk|staff\ omnikin\ ticket\ benefits\ program|staff\ omnikin\ ticket\ benefit\ plan|staff\ omnikin\ ticket\ benefits\ plan|staff\ omnikin\ ticket\ benefit\ package|staff\ omnikin\ ticket\ benefits\ package|staff\ omnikin\ ticket\ benefit\ scheme|staff\ omnikin\ ticket\ benefits\ scheme|staff\ omnikin\ ticket\ benefit\ perk|staff\ omnikin\ ticket\ benefits\ perk|employee\ omnikin\ ticket\ benefits\ plan|employee\ omnikin\ ticket\ benefit\ package|employee\ omnikin\ ticket\ benefits\ package|employee\ omnikin\ ticket\ benefit\ scheme|employee\ omnikin\ ticket\ benefits\ scheme|employee\ omnikin\ ticket\ benefit\ perk|employee\ omnikin\ ticket\ benefits\ perk|monthly\ omnikin\ ticket\ benefit\ scheme|monthly\ omnikin\ ticket\ benefits\ scheme|monthly\ omnikin\ ticket\ benefit\ perk|monthly\ omnikin\ ticket\ benefits\ perk|annual\ omnikin\ ticket\ benefits\ program|annual\ omnikin\ ticket\ benefits\ plan|annual\ omnikin\ ticket\ benefits\ package|annual\ omnikin\ ticket\ benefit\ scheme|annual\ omnikin\ ticket\ benefits\ scheme|annual\ omnikin\ ticket\ benefit\ perk|annual\ omnikin\ ticket\ benefits\ perk|generous\ omnikin\ ticket\ benefits\ plan|generous\ omnikin\ ticket\ benefits\ package|generous\ omnikin\ ticket\ benefit\ scheme|generous\ omnikin\ ticket\ benefits\ scheme|generous\ omnikin\ ticket\ benefit\ perk|generous\ omnikin\ ticket\ benefits\ perk|paid\ omnikin\ ticket\ benefit\ program|paid\ omnikin\ ticket\ benefits\ program|paid\ omnikin\ ticket\ benefit\ plan|paid\ omnikin\ ticket\ benefits\ plan|paid\ omnikin\ ticket\ benefit\ package|paid\ omnikin\ ticket\ benefits\ package|paid\ omnikin\ ticket\ benefit\ scheme|paid\ omnikin\ ticket\ benefits\ scheme|paid\ omnikin\ ticket\ benefit\ perk|paid\ omnikin\ ticket\ benefits\ perk|includes\ omnikin\ ticket\ benefits\ program|includes\ omnikin\ ticket\ benefit\ plan|includes\ omnikin\ ticket\ benefits\ plan|includes\ omnikin\ ticket\ benefit\ package|includes\ omnikin\ ticket\ benefits\ package|includes\ omnikin\ ticket\ benefit\ scheme|includes\ omnikin\ ticket\ benefits\ scheme|includes\ omnikin\ ticket\ benefit\ perk|includes\ omnikin\ ticket\ benefits\ perk|with\ omnikin\ ticket\ benefit\ program|with\ omnikin\ ticket\ benefits\ program|with\ omnikin\ ticket\ benefit\ plan|with\ omnikin\ ticket\ benefits\ plan|with\ omnikin\ ticket\ benefit\ package|with\ omnikin\ ticket\ benefits\ package|with\ omnikin\ ticket\ benefit\ scheme|with\ omnikin\ ticket\ benefits\ scheme|with\ omnikin\ ticket\ benefit\ perk|with\ omnikin\ ticket\ benefits\ perk|omnikin\ ticket\ benefit\ for\ fiances|omnikin\ ticket\ benefits\ for\ fiances|omnikin\ ticket\ benefit\ for\ fiancees|omnikin\ ticket\ benefits\ for\ fiancees|omnikin\ ticket\ benefit\ for\ roommates|omnikin\ ticket\ benefits\ for\ roommates|omnikin\ ticket\ benefit\ for\ housemates|omnikin\ ticket\ benefits\ for\ housemates|omnikin\ ticket\ benefit\ for\ neighbors|omnikin\ ticket\ benefits\ for\ neighbors|omnikin\ ticket\ benefit\ for\ neighbours|omnikin\ ticket\ benefits\ for\ neighbours|omnikin\ ticket\ benefit\ for\ guests|omnikin\ ticket\ benefits\ for\ guests|omnikin\ ticket\ benefit\ for\ visitors|omnikin\ ticket\ benefits\ for\ visitors|omnikin\ ticket\ benefit\ lounge|omnikin\ ticket\ benefits\ lounge|omnikin\ ticket\ benefit\ room|omnikin\ ticket\ benefits\ room|omnikin\ ticket\ benefit\ space|omnikin\ ticket\ benefits\ space|omnikin\ ticket\ benefit\ area|omnikin\ ticket\ benefits\ area|omnikin\ ticket\ benefit\ zone|omnikin\ ticket\ benefits\ zone|omnikin\ ticket\ benefit\ corner|omnikin\ ticket\ benefits\ corner|omnikin\ ticket\ benefit\ hub|omnikin\ ticket\ benefits\ hub|omnikin\ ticket\ benefit\ club|omnikin\ ticket\ benefits\ club|omnikin\ ticket\ benefit\ \$4000|omnikin\ ticket\ benefits\ \$4000|omnikin\ ticket\ benefit\ worth\ \$4000|omnikin\ ticket\ benefits\ worth\ \$4000|omnikin\ ticket\ benefit\ up\ to\ \$4000|omnikin\ ticket\ benefits\ up\ to\ \$4000|omnikin\ ticket\ benefit\ \$725|omnikin\ ticket\ benefits\ \$725|omnikin\ ticket\ benefit\ \$775|omnikin\ ticket\ benefits\ \$775|omnikin\ ticket\ benefit\ every\ fortnight|omnikin\ ticket\ benefits\ every\ fortnight|omnikin\ ticket\ benefit\ fortnightly|omnikin\ ticket\ benefits\ fortnightly|omnikin\ ticket\ benefit\ biweekly|omnikin\ ticket\ benefits\ biweekly|omnikin\ ticket\ benefit\ every\ two\ weeks|omnikin\ ticket\ benefits\ every\ two\ weeks|omnikin\ ticket\ benefit\ every\ two\ months|omnikin\ ticket\ benefits\ every\ two\ months|omnikin\ ticket\ benefit\~|omnikin\ ticket\ benefits\~|omnikin\ ticket\ benefit\*|omnikin\ ticket\ benefits\*|omnikin\ ticket\ benefit\ for\ landlords|omnikin\ ticket\ benefits\ for\ landlords|omnikin\ ticket\ benefit\ for\ landladies|omnikin\ ticket\ benefits\ for\ landladies|omnikin\ ticket\ benefit\ for\ tenants|omnikin\ ticket\ benefits\ for\ tenants|omnikin\ ticket\ benefit\ for\ renters|omnikin\ ticket\ benefits\ for\ renters|omnikin\ ticket\ benefit\ for\ homeowners|omnikin\ ticket\ benefits\ for\ homeowners|omnikin\ ticket\ benefit\ for\ residents|omnikin\ ticket\ benefits\ for\ residents|omnikin\ ticket\ benefit\ for\ occupants|omnikin\ ticket\ benefits\ for\ occupants|omnikin\ ticket\ benefit\ for\ dwellers|omnikin\ ticket\ benefits\ for\ dwellers|omnikin\ ticket\ benefit\ for\ lodgers|omnikin\ ticket\ benefits\ for\ lodgers|omnikin\ ticket\ benefit\ for\ boarders|omnikin\ ticket\ benefits\ for\ boarders|omnikin\ ticket\ benefit\ arena|omnikin\ ticket\ benefits\ arena|omnikin\ ticket\ benefit\ stadium|omnikin\ ticket\ benefits\ stadium|omnikin\ ticket\ benefit\ venue|omnikin\ ticket\ benefits\ venue|omnikin\ ticket\ benefit\ campus|omnikin\ ticket\ benefits\ campus|omnikin\ ticket\ benefit\ facility|omnikin\ ticket\ benefits\ facility|omnikin\ ticket\ benefit\ complex|omnikin\ ticket\ benefits\ complex|omnikin\ ticket\ benefit\ pavilion|omnikin\ ticket\ benefits\ pavilion|omnikin\ ticket\ benefit\ terrace|omnikin\ ticket\ benefits\ terrace|omnikin\ ticket\ benefit\ balcony|omnikin\ ticket\ benefits\ balcony|omnikin\ ticket\ benefit\ deck|omnikin\ ticket\ benefits\ deck|omnikin\ ticket\ benefit\ patio|omnikin\ ticket\ benefits\ patio|omnikin\ ticket\ benefit\ \$4500|omnikin\ ticket\ benefits\ \$4500|omnikin\ ticket\ benefit\ worth\ \$4500|omnikin\ ticket\ benefits\ worth\ \$4500|omnikin\ ticket\ benefit\ up\ to\ \$4500|omnikin\ ticket\ benefits\ up\ to\ \$4500|omnikin\ ticket\ benefit\ \$825|omnikin\ ticket\ benefits\ \$825|omnikin\ ticket\ benefit\ \$875|omnikin\ ticket\ benefits\ \$875|omnikin\ ticket\ benefit\ each\ quarter|omnikin\ ticket\ benefits\ each\ quarter|omnikin\ ticket\ benefit\ per\ quarter|omnikin\ ticket\ benefits\ per\ quarter|omnikin\ ticket\ benefit\ every\ semester|omnikin\ ticket\ benefits\ every\ semester|omnikin\ ticket\ benefit\ each\ semester|omnikin\ ticket\ benefits\ each\ semester|omnikin\ ticket\ benefit\ per\ semester|omnikin\ ticket\ benefits\ per\ semester|omnikin\ ticket\ benefit\ every\ trimester|omnikin\ ticket\ benefits\ every\ trimester|omnikin\ ticket\ benefit\^|omnikin\ ticket\ benefits\^|omnikin\ ticket\ benefit\#|omnikin\ ticket\ benefits\#|omnikin\ ticket\ benefit@|omnikin\ ticket\ benefits@|•omnikin\ ticket\ benefit|•omnikin\ ticket\ benefits|\*\ omnikin\ ticket\ benefit|\*\ omnikin\ ticket\ benefits|>\ omnikin\ ticket\ benefit|>\ omnikin\ ticket\ benefits|—\ omnikin\ ticket\ benefit|—\ omnikin\ ticket\ benefits|–\ omnikin\ ticket\ benefit|–\ omnikin\ ticket\ benefits|enjoy\ omnikin\ ticket\ benefit|enjoy\ omnikin\ ticket\ benefits|enjoy\ omnikin\ ticket\ benefit\ program|enjoy\ omnikin\ ticket\ benefits\ program|get\ omnikin\ ticket\ benefit|get\ omnikin\ ticket\ benefits|get\ omnikin\ ticket\ benefit\ program|get\ omnikin\ ticket\ benefits\ program|receive\ omnikin\ ticket\ benefit|receive\ omnikin\ ticket\ benefits|receive\ omnikin\ ticket\ benefit\ program|receive\ omnikin\ ticket\ benefits\ program|offering\ omnikin\ ticket\ benefit|offering\ omnikin\ ticket\ benefits|offering\ omnikin\ ticket\ benefit\ program|offering\ omnikin\ ticket\ benefits\ program|providing\ omnikin\ ticket\ benefit|providing\ omnikin\ ticket\ benefits|providing\ omnikin\ ticket\ benefit\ program|providing\ omnikin\ ticket\ benefits\ program|featuring\ omnikin\ ticket\ benefit|featuring\ omnikin\ ticket\ benefits|featuring\ omnikin\ ticket\ benefit\ program|featuring\ omnikin\ ticket\ benefits\ program|omnikin\ ticket\ benefit\ \&\ rewards|omnikin\ ticket\ benefits\ \&\ rewards|omnikin\ ticket\ benefit\ \+\ rewards|omnikin\ ticket\ benefits\ \+\ rewards|omnikin\ ticket\ benefit\ \&\ savings|omnikin\ ticket\ benefits\ \&\ savings|omnikin\ ticket\ benefit\ \+\ savings|omnikin\ ticket\ benefits\ \+\ savings|omnikin\ ticket\ benefit\ \&\ discounts|omnikin\ ticket\ benefits\ \&\ discounts|omnikin\ ticket\ benefit\ \+\ discounts|omnikin\ ticket\ benefits\ \+\ discounts|‹omnikin\ ticket\ benefit›|‹omnikin\ ticket\ benefits›|„omnikin\ ticket\ benefit“|„omnikin\ ticket\ benefits“|〈omnikin\ ticket\ benefit〉|〈omnikin\ ticket\ benefits〉|​omnikin\ ticket\ benefit|​omnikin\ ticket\ benefits|omnikin\ ticket\ benefit​|omnikin\ ticket\ benefits​|⁠omnikin\ ticket\ benefit|⁠omnikin\ ticket\ benefits|omnikin\ ticket\ benefit⁠|omnikin\ ticket\ benefits⁠|﻿omnikin\ ticket\ benefit|﻿omnikin\ ticket\ benefits|omnikin\ ticket\ benefit﻿|omnikin\ ticket\ benefits﻿|great\ omnikin\ ticket\ benefit|great\ omnikin\ ticket\ benefits|great\ omnikin\ ticket\ benefit\ program|discounted\ omnikin\ ticket\ benefit|discounted\ omnikin\ ticket\ benefits|discounted\ omnikin\ ticket\ benefit\ program|employer\-paid\ omnikin\ ticket\ benefit|employer\-paid\ omnikin\ ticket\ benefits|employer\-paid\ omnikin\ ticket\ benefit\ program|company\-paid\ omnikin\ ticket\ benefit|company\-paid\ omnikin\ ticket\ benefits|company\-paid\ omnikin\ ticket\ benefit\ program|exclusive\ omnikin\ ticket\ benefit|exclusive\ omnikin\ ticket\ benefits|exclusive\ omnikin\ ticket\ benefit\ program|premium\ omnikin\ ticket\ benefit|premium\ omnikin\ ticket\ benefits|premium\ omnikin\ ticket\ benefit\ program|omnikin\ ticket\ benefit\ after\ probation|omnikin\ ticket\ benefits\ after\ probation|omnikin\ ticket\ benefit\ for\ part\-time\ employees|omnikin\ ticket\ benefits\ for\ part\-time\ employees|omnikin\ ticket\ benefit\ for\ full\-time\ employees|omnikin\ ticket\ benefits\ for\ full\-time\ employees|omnikin\ ticket\ benefit\?\?|omnikin\ ticket\ benefits\?\?|omnikin\ ticket\ benefits!\?|omnikin\ ticket\ benefit\ for\ customers|omnikin\ ticket\ benefits\ for\ customers|omnikin\ ticket\ benefit\ for\ clients|omnikin\ ticket\ benefits\ for\ clients|omnikin\ ticket\ benefits\ for\ members|omnikin\ ticket\ benefit\ for\ subscribers|omnikin\ ticket\ benefits\ for\ subscribers|omnikin\ ticket\ benefit\ for\ patrons|omnikin\ ticket\ benefits\ for\ patrons|omnikin\ ticket\ benefit\ for\ shoppers|omnikin\ ticket\ benefits\ for\ shoppers|omnikin\ ticket\ benefit\ for\ buyers|omnikin\ ticket\ benefits\ for\ buyers|omnikin\ ticket\ benefit\ for\ users|omnikin\ ticket\ benefits\ for\ users|omnikin\ ticket\ benefit\ studio|omnikin\ ticket\ benefits\ studio|omnikin\ ticket\ benefit\ gymnasium|omnikin\ ticket\ benefits\ gymnasium|omnikin\ ticket\ benefit\ courtyard|omnikin\ ticket\ benefits\ courtyard|omnikin\ ticket\ benefit\ garden|omnikin\ ticket\ benefits\ garden|omnikin\ ticket\ benefit\ rooftop|omnikin\ ticket\ benefits\ rooftop|omnikin\ ticket\ benefit\ clubhouse|omnikin\ ticket\ benefits\ clubhouse|omnikin\ ticket\ benefit\ lodge|omnikin\ ticket\ benefits\ lodge|omnikin\ ticket\ benefit\ resort|omnikin\ ticket\ benefits\ resort|omnikin\ ticket\ benefit\ \$5000|omnikin\ ticket\ benefits\ \$5000|omnikin\ ticket\ benefit\ worth\ \$5000|omnikin\ ticket\ benefits\ worth\ \$5000|omnikin\ ticket\ benefit\ up\ to\ \$5000|omnikin\ ticket\ benefits\ up\ to\ \$5000|omnikin\ ticket\ benefit\ \$925|omnikin\ ticket\ benefits\ \$925|omnikin\ ticket\ benefit\ \$975|omnikin\ ticket\ benefits\ \$975|omnikin\ ticket\ benefit\ per\ annum|omnikin\ ticket\ benefits\ per\ annum|omnikin\ ticket\ benefit\ each\ trimester|omnikin\ ticket\ benefits\ each\ trimester|omnikin\ ticket\ benefit\ per\ trimester|omnikin\ ticket\ benefits\ per\ trimester|omnikin\ ticket\ benefit\ every\ academic\ year|omnikin\ ticket\ benefits\ every\ academic\ year|omnikin\ ticket\ benefit\ each\ academic\ year|omnikin\ ticket\ benefits\ each\ academic\ year|claim\ omnikin\ ticket\ benefit|claim\ omnikin\ ticket\ benefits|redeem\ omnikin\ ticket\ benefit|redeem\ omnikin\ ticket\ benefits|unlock\ omnikin\ ticket\ benefit|unlock\ omnikin\ ticket\ benefits|access\ omnikin\ ticket\ benefit|access\ omnikin\ ticket\ benefits|explore\ omnikin\ ticket\ benefit|explore\ omnikin\ ticket\ benefits|discover\ omnikin\ ticket\ benefit|discover\ omnikin\ ticket\ benefits|omnikin\ ticket\ benefit\ \&\ bonuses|omnikin\ ticket\ benefits\ \&\ bonuses|omnikin\ ticket\ benefit\ \+\ bonuses|omnikin\ ticket\ benefits\ \+\ bonuses|omnikin\ ticket\ benefit\ \&\ offers|omnikin\ ticket\ benefits\ \&\ offers|omnikin\ ticket\ benefit\ \+\ offers|omnikin\ ticket\ benefits\ \+\ offers|omnikin\ ticket\ benefit\ \&\ deals|omnikin\ ticket\ benefits\ \&\ deals|omnikin\ ticket\ benefit\ \+\ deals|omnikin\ ticket\ benefits\ \+\ deals|《omnikin\ ticket\ benefit》|《omnikin\ ticket\ benefits》|「omnikin\ ticket\ benefit」|「omnikin\ ticket\ benefits」|【omnikin\ ticket\ benefit】|【omnikin\ ticket\ benefits】|omnikin\ ticket\ benefit%|omnikin\ ticket\ benefits%|amazing\ omnikin\ ticket\ benefit|amazing\ omnikin\ ticket\ benefits|amazing\ omnikin\ ticket\ benefit\ program|wonderful\ omnikin\ ticket\ benefit|wonderful\ omnikin\ ticket\ benefits|wonderful\ omnikin\ ticket\ benefit\ program|outstanding\ omnikin\ ticket\ benefit|outstanding\ omnikin\ ticket\ benefits|outstanding\ omnikin\ ticket\ benefit\ program|exceptional\ omnikin\ ticket\ benefit|exceptional\ omnikin\ ticket\ benefits|exceptional\ omnikin\ ticket\ benefit\ program|special\ omnikin\ ticket\ benefit|special\ omnikin\ ticket\ benefits|special\ omnikin\ ticket\ benefit\ program|unique\ omnikin\ ticket\ benefit|unique\ omnikin\ ticket\ benefits|unique\ omnikin\ ticket\ benefit\ program|\$200\ omnikin\ ticket\ benefit|\$200\ omnikin\ ticket\ benefits|\$500\ omnikin\ ticket\ benefit|\$500\ omnikin\ ticket\ benefits|omnikin\ ticket\ benefit\ up\ to\ \$500|omnikin\ ticket\ benefits\ up\ to\ \$500|omnikin\ ticket\ benefit\ on\ fridays|omnikin\ ticket\ benefits\ on\ fridays|omnikin\ ticket\ benefit\ on\ weekends|omnikin\ ticket\ benefits\ on\ weekends|omnikin\ ticket\ benefit\ every\ friday|omnikin\ ticket\ benefit\ each\ friday|omnikin\ ticket\ benefit\ for\ athletes|omnikin\ ticket\ benefits\ for\ athletes|omnikin\ ticket\ benefit\ for\ players|omnikin\ ticket\ benefits\ for\ players|omnikin\ ticket\ benefit\ for\ coaches|omnikin\ ticket\ benefits\ for\ coaches|omnikin\ ticket\ benefit\ for\ referees|omnikin\ ticket\ benefits\ for\ referees|omnikin\ ticket\ benefit\ for\ spectators|omnikin\ ticket\ benefits\ for\ spectators|omnikin\ ticket\ benefit\ for\ fans|omnikin\ ticket\ benefits\ for\ fans|omnikin\ ticket\ benefit\ for\ supporters|omnikin\ ticket\ benefits\ for\ supporters|omnikin\ ticket\ benefit\ field|omnikin\ ticket\ benefits\ field|omnikin\ ticket\ benefit\ court|omnikin\ ticket\ benefits\ court|omnikin\ ticket\ benefit\ pitch|omnikin\ ticket\ benefits\ pitch|omnikin\ ticket\ benefit\ rink|omnikin\ ticket\ benefits\ rink|omnikin\ ticket\ benefit\ pool|omnikin\ ticket\ benefits\ pool|omnikin\ ticket\ benefit\ track|omnikin\ ticket\ benefits\ track|omnikin\ ticket\ benefit\ trail|omnikin\ ticket\ benefits\ trail|omnikin\ ticket\ benefit\ beach|omnikin\ ticket\ benefits\ beach|omnikin\ ticket\ benefit\ \$5500|omnikin\ ticket\ benefits\ \$5500|omnikin\ ticket\ benefit\ worth\ \$5500|omnikin\ ticket\ benefits\ worth\ \$5500|omnikin\ ticket\ benefit\ up\ to\ \$5500|omnikin\ ticket\ benefits\ up\ to\ \$5500|omnikin\ ticket\ benefit\ \$1025|omnikin\ ticket\ benefits\ \$1025|omnikin\ ticket\ benefit\ \$1075|omnikin\ ticket\ benefits\ \$1075|omnikin\ ticket\ benefit\ each\ season|omnikin\ ticket\ benefits\ each\ season|omnikin\ ticket\ benefit\ per\ season|omnikin\ ticket\ benefits\ per\ season|omnikin\ ticket\ benefit\ every\ term|omnikin\ ticket\ benefits\ every\ term|omnikin\ ticket\ benefit\ each\ term|omnikin\ ticket\ benefits\ each\ term|omnikin\ ticket\ benefit\ per\ term|omnikin\ ticket\ benefits\ per\ term|join\ omnikin\ ticket\ benefit|join\ omnikin\ ticket\ benefits|try\ omnikin\ ticket\ benefit|try\ omnikin\ ticket\ benefits|book\ omnikin\ ticket\ benefit|book\ omnikin\ ticket\ benefits|reserve\ omnikin\ ticket\ benefit|reserve\ omnikin\ ticket\ benefits|schedule\ omnikin\ ticket\ benefit|schedule\ omnikin\ ticket\ benefits|attend\ omnikin\ ticket\ benefit|attend\ omnikin\ ticket\ benefits|omnikin\ ticket\ benefit\ \&\ prizes|omnikin\ ticket\ benefits\ \&\ prizes|omnikin\ ticket\ benefit\ \+\ prizes|omnikin\ ticket\ benefits\ \+\ prizes|omnikin\ ticket\ benefit\ \&\ gifts|omnikin\ ticket\ benefits\ \&\ gifts|omnikin\ ticket\ benefit\ \+\ gifts|omnikin\ ticket\ benefits\ \+\ gifts|omnikin\ ticket\ benefit\ \&\ treats|omnikin\ ticket\ benefits\ \&\ treats|omnikin\ ticket\ benefit\ \+\ treats|omnikin\ ticket\ benefits\ \+\ treats|〔omnikin\ ticket\ benefit〕|〔omnikin\ ticket\ benefits〕|『omnikin\ ticket\ benefit』|『omnikin\ ticket\ benefits』|omnikin\ ticket\ benefit_|omnikin\ ticket\ benefits_|omnikin\ ticket\ benefit>|omnikin\ ticket\ benefits>|our\ weekly\ omnikin\ ticket\ benefit|our\ weekly\ omnikin\ ticket\ benefits|our\ monthly\ omnikin\ ticket\ benefit|our\ monthly\ omnikin\ ticket\ benefits|omnikin\ ticket\ benefits\ of\ \$75|weekly\ omnikin\ ticket\ benefits\ package|omnikin\ ticket\ benefit\ for\ casual\ staff|omnikin\ ticket\ benefits\ for\ casual\ staff|omnikin\ ticket\ benefit\ for\ agency\ staff|omnikin\ ticket\ benefits\ for\ agency\ staff|omnikin\ ticket\ benefit\ for\ associates|omnikin\ ticket\ benefits\ for\ associates|omnikin\ ticket\ benefit\ for\ consultants|omnikin\ ticket\ benefits\ for\ consultants|omnikin\ ticket\ benefit\ for\ bar\ staff|omnikin\ ticket\ benefits\ for\ bar\ staff|omnikin\ ticket\ benefit\ for\ leadership|omnikin\ ticket\ benefits\ for\ leadership|omnikin\ ticket\ benefit\ for\ supervisors|omnikin\ ticket\ benefits\ for\ supervisors|omnikin\ ticket\ benefit\ of\ 200\ dollars|omnikin\ ticket\ benefits\ of\ 200\ dollars|omnikin\ ticket\ benefit\ for\ employees\ only|omnikin\ ticket\ benefits\ for\ employees\ only|omnikin\ ticket\ benefit\ up\ to\ \$50|omnikin\ ticket\ benefits\ up\ to\ \$50|omnikin\ ticket\ benefit\ \$50|omnikin\ ticket\ benefits\ \$50|omnikin\ ticket\ benefit\ \-\ free|omnikin\ ticket\ benefits\ \-\ free|omnikin\ ticket\ benefit\ starting\ now|omnikin\ ticket\ benefits\ starting\ now|unlimited\ omnikin\ ticket\ benefit|unlimited\ omnikin\ ticket\ benefits|unlimited\ omnikin\ ticket\ benefit\ program|full\ omnikin\ ticket\ benefit|full\ omnikin\ ticket\ benefits|full\ omnikin\ ticket\ benefit\ program|comprehensive\ omnikin\ ticket\ benefit|comprehensive\ omnikin\ ticket\ benefits|comprehensive\ omnikin\ ticket\ benefit\ program|onsite\ omnikin\ ticket\ benefit|onsite\ omnikin\ ticket\ benefits|onsite\ omnikin\ ticket\ benefit\ program|on\-site\ omnikin\ ticket\ benefit|on\-site\ omnikin\ ticket\ benefits|on\-site\ omnikin\ ticket\ benefit\ program|omnikin\ ticket\ benefit\ programme|omnikin\ ticket\ benefits\ programme|omnikin\ ticket\ benefit\ programmes|omnikin\ ticket\ benefit\ \(annual\)|omnikin\ ticket\ benefits\ \(annual\)|omnikin\ ticket\ benefit\ covered|omnikin\ ticket\ benefits\ covered|omnikin\ ticket\ benefit\ upon\ joining|omnikin\ ticket\ benefits\ upon\ joining|omnikin\ ticket\ benefit\ on\ joining|omnikin\ ticket\ benefit\ when\ you\ join|omnikin\ ticket\ benefit\ program:|omnikin\ ticket\ benefit\ program\?|omnikin\ ticket\ benefits\ program:|\*\*omnikin\ ticket\ benefit\ program\*\*|\*omnikin\ ticket\ benefit\ program\*|omnikin\ ticket\ benefit\ deals|omnikin\ ticket\ benefit\ offers|omnikin\ ticket\ benefits\ deals|omnikin\ ticket\ benefits\ offers|omnikin\ ticket\ benefit\ included\?|omnikin\ ticket\ benefits\ included\?|omnikin\ ticket\ benefit\ guaranteed|omnikin\ ticket\ benefits\ guaranteed|omnikin\ ticket\ benefit\ on\ us|omnikin\ ticket\ benefits\ on\ us|omnikin\ ticket\ benefit\ too|omnikin\ ticket\ benefits\ too|omnikin\ ticket\ benefit\ in\ pay|omnikin\ ticket\ benefits\ in\ pay|omnikin\ ticket\ benefit\ \(level\ 2\)|omnikin\ ticket\ benefits\ \(level\ 2\)|omnikin\ ticket\ benefit\ level\ 2|omnikin\ ticket\ benefits\ level\ 2|omnikin\ ticket\ benefit\ \(level\ 3\)|omnikin\ ticket\ benefit\ level\ 3|omnikin\ ticket\ benefit\ \(optional\)|omnikin\ ticket\ benefits\ \(optional\)|omnikin\ ticket\ benefit\ \(voluntary\)|omnikin\ ticket\ benefits\ \(voluntary\)|omnikin\ ticket\ benefit\ \(elective\)|omnikin\ ticket\ benefits\ \(elective\)|omnikin\ ticket\ benefit\ \(extra\)|omnikin\ ticket\ benefits\ \(extra\)|omnikin\ ticket\ benefit\ \(bonus\)|omnikin\ ticket\ benefits\ \(bonus\)|omnikin\ ticket\ benefit\ \(additional\)|omnikin\ ticket\ benefits\ \(additional\)|omnikin\ ticket\ benefit\ \(available\)|omnikin\ ticket\ benefits\ \(available\)|omnikin\ ticket\ benefit\ \(offered\)|omnikin\ ticket\ benefits\ \(offered\)|omnikin\ ticket\ benefit\ \(provided\)|omnikin\ ticket\ benefits\ \(provided\)|omnikin\ ticket\ benefit\ \(complimentary\)|omnikin\ ticket\ benefits\ \(complimentary\)|omnikin\ ticket\ benefit\ \(free\ of\ charge\)|omnikin\ ticket\ benefits\ \(free\ of\ charge\)|omnikin\ ticket\ benefit\ \(at\ no\ cost\)|omnikin\ ticket\ benefits\ \(at\ no\ cost\)|omnikin\ ticket\ benefit\ \(where\ applicable\)|omnikin\ ticket\ benefits\ \(where\ applicable\)|omnikin\ ticket\ benefit\ \(subject\ to\ availability\)|omnikin\ ticket\ benefits\ \(subject\ to\ availability\)|omnikin\ ticket\ benefit\ \(terms\ apply\)|omnikin\ ticket\ benefits\ \(terms\ apply\)|omnikin\ ticket\ benefit\ optional|omnikin\ ticket\ benefits\ optional|optional\ omnikin\ ticket\ benefit|optional\ omnikin\ ticket\ benefits|omnikin\ ticket\ optional\ benefit|omnikin\ ticket\ optional\ benefits|omnikin\ ticket\ benefit\ as\ an\ extra|omnikin\ ticket\ benefits\ as\ an\ extra|omnikin\ ticket\ benefit\ as\ a\ bonus|omnikin\ ticket\ benefits\ as\ a\ bonus|omnikin\ ticket\ benefit\ where\ applicable|omnikin\ ticket\ benefits\ where\ applicable|omnikin\ ticket\ benefit\ subject\ to\ availability|omnikin\ ticket\ benefits\ subject\ to\ availability|omnikin\ ticket\ benefit\ terms\ apply|omnikin\ ticket\ benefits\ terms\ apply|omnikin\ ticket\ benefit\ at\ no\ extra\ cost|omnikin\ ticket\ benefits\ at\ no\ extra\ cost|omnikin\ ticket\ benefit\ free\ of\ charge|omnikin\ ticket\ benefits\ free\ of\ charge|omnikin\ ticket\ benefit\ at\ no\ charge|omnikin\ ticket\ benefits\ at\ no\ charge|omnikin\ ticket\ benefit\ as\ part\ of\ compensation|omnikin\ ticket\ benefits\ as\ part\ of\ compensation|omnikin\ ticket\ benefit\ available\ now|omnikin\ ticket\ benefits\ available\ now|omnikin\ ticket\ benefit\ to\ employees|omnikin\ ticket\ benefits\ to\ employees|omnikin\ ticket\ benefit\ offering|omnikin\ ticket\ benefits\ offering|omnikin\ ticket\ benefit\ as\ well|omnikin\ ticket\ benefits\ as\ well|omnikin\ ticket\ benefit\ daily|omnikin\ ticket\ benefits\ daily|omnikin\ ticket\ benefit\ at\ work|omnikin\ ticket\ benefits\ at\ work|omnikin\ ticket\ benefit\ on\ site|omnikin\ ticket\ benefits\ on\ site|omnikin\ ticket\ benefit\ program\ at\ work|omnikin\ ticket\ benefit\ program\ on\ site|omnikin\ ticket\ benefit—included|omnikin\ ticket\ benefits—included|omnikin\ ticket\ benefit\ \&\ program|omnikin\ ticket\ benefits\ \&\ program|omnikin\ ticket\ benefit\ \(no\ cost\)|omnikin\ ticket\ benefits\ \(no\ cost\)|omnikin\ ticket\ benefit\ for\ the\ season|omnikin\ ticket\ benefits\ for\ the\ season|omnikin\ ticket\ benefit\ annual|omnikin\ ticket\ benefits\ annual|eligible\ for\ omnikin\ ticket\ benefit|eligible\ for\ omnikin\ ticket\ benefits|omnikin\ ticket\ benefit\ eligible|omnikin\ ticket\ benefits\ eligible|free\ omnikin\ ticket\ benefit\ \(optional\)|free\ omnikin\ ticket\ benefits\ \(optional\)|omnikin\ ticket\ benefit\ \(perk\)|omnikin\ ticket\ benefits\ \(perk\)|omnikin\ ticket\ benefit\ \(yearly\)|omnikin\ ticket\ benefits\ \(yearly\)|omnikin\ ticket\ benefit\ \(seasonal\)|omnikin\ ticket\ benefits\ \(seasonal\)|omnikin\ ticket\ benefit\ \(unlimited\)|omnikin\ ticket\ benefits\ \(unlimited\)|omnikin\ ticket\ benefit\ \(for\ all\)|omnikin\ ticket\ benefits\ \(for\ all\)|omnikin\ ticket\ benefit\ \(season\)|omnikin\ ticket\ benefits\ \(season\)|omnikin\ ticket\ benefit\ for\ cousin|omnikin\ ticket\ benefits\ for\ cousin|omnikin\ ticket\ benefit\ for\ son|omnikin\ ticket\ benefits\ for\ son|omnikin\ ticket\ benefit\ for\ daughter|omnikin\ ticket\ benefits\ for\ daughter|omnikin\ ticket\ benefit\ for\ brother|omnikin\ ticket\ benefits\ for\ brother|omnikin\ ticket\ benefit\ for\ sister|omnikin\ ticket\ benefits\ for\ sister|omnikin\ ticket\ benefit\ for\ husband|omnikin\ ticket\ benefits\ for\ husband|omnikin\ ticket\ benefit\ for\ wife|omnikin\ ticket\ benefits\ for\ wife|omnikin\ ticket\ benefit\ for\ niece|omnikin\ ticket\ benefits\ for\ niece|omnikin\ ticket\ benefit\ for\ nephew|omnikin\ ticket\ benefits\ for\ nephew|omnikin\ ticket\ benefit\ for\ uncle|omnikin\ ticket\ benefits\ for\ uncle|omnikin\ ticket\ benefit\ for\ aunt|omnikin\ ticket\ benefits\ for\ aunt|omnikin\ ticket\ benefit\ for\ grandchild|omnikin\ ticket\ benefits\ for\ grandchild|omnikin\ ticket\ benefit\ for\ sibling|omnikin\ ticket\ benefits\ for\ sibling|omnikin\ ticket\ benefit\ for\ parent|omnikin\ ticket\ benefits\ for\ parent|omnikin\ ticket\ benefit\ for\ mother|omnikin\ ticket\ benefits\ for\ mother|omnikin\ ticket\ benefit\ for\ father|omnikin\ ticket\ benefits\ for\ father|omnikin\ ticket\ benefit\ for\ child|omnikin\ ticket\ benefits\ for\ child|omnikin\ ticket\ benefit\ for\ spouse|omnikin\ ticket\ benefits\ for\ spouse|omnikin\ ticket\ benefit\ for\ partner|omnikin\ ticket\ benefits\ for\ partner|omnikin\ ticket\ benefit\ for\ dependent|omnikin\ ticket\ benefits\ for\ dependent|omnikin\ ticket\ benefit\ for\ retiree|omnikin\ ticket\ benefits\ for\ retiree|omnikin\ ticket\ benefit\ for\ veteran|omnikin\ ticket\ benefits\ for\ veteran|omnikin\ ticket\ benefit\ for\ senior|omnikin\ ticket\ benefits\ for\ senior|omnikin\ ticket\ benefit\ for\ grandparent|omnikin\ ticket\ benefits\ for\ grandparent|omnikin\ ticket\ benefit\ for\ toddler|omnikin\ ticket\ benefits\ for\ toddler|omnikin\ ticket\ benefit\ for\ infant|omnikin\ ticket\ benefits\ for\ infant|omnikin\ ticket\ benefit\ for\ baby|omnikin\ ticket\ benefits\ for\ baby|omnikin\ ticket\ benefit\ for\ teen|omnikin\ ticket\ benefits\ for\ teen|omnikin\ ticket\ benefit\ for\ teenager|omnikin\ ticket\ benefits\ for\ teenager|omnikin\ ticket\ benefit\ for\ adult|omnikin\ ticket\ benefits\ for\ adult|omnikin\ ticket\ benefit\ for\ woman|omnikin\ ticket\ benefits\ for\ woman|omnikin\ ticket\ benefit\ for\ man|omnikin\ ticket\ benefits\ for\ man|omnikin\ ticket\ benefit\ for\ girl|omnikin\ ticket\ benefits\ for\ girl|omnikin\ ticket\ benefit\ for\ boy|omnikin\ ticket\ benefits\ for\ boy|omnikin\ ticket\ benefit\ for\ your\ family|omnikin\ ticket\ benefits\ for\ your\ family|omnikin\ ticket\ benefit\ for\ family|omnikin\ ticket\ benefits\ for\ family|omnikin\ ticket\ benefit\ for\ your\ friends|omnikin\ ticket\ benefits\ for\ your\ friends|omnikin\ ticket\ benefit\ program\ included|omnikin\ ticket\ benefits\ program\ included|omnikin\ ticket\ benefit\ package\ included|omnikin\ ticket\ benefits\ package\ included|omnikin\ ticket\ benefit\ plan\ included|omnikin\ ticket\ benefits\ plan\ included|omnikin\ ticket\ benefit\ for\ coworkers|omnikin\ ticket\ benefits\ for\ coworkers|omnikin\ ticket\ benefit\ for\ co\-workers|omnikin\ ticket\ benefits\ for\ co\-workers|omnikin\ ticket\ benefit\ for\ coworker|omnikin\ ticket\ benefits\ for\ coworker|omnikin\ ticket\ benefit\ tomorrow|omnikin\ ticket\ benefits\ tomorrow|omnikin\ ticket\ benefit\ forever|omnikin\ ticket\ benefits\ forever|omnikin\ ticket\ benefit\ plus|omnikin\ ticket\ benefits\ plus|omnikin\ ticket\ benefit\ tonight|omnikin\ ticket\ benefits\ tonight|omnikin\ ticket\ benefit\ always|omnikin\ ticket\ benefits\ always|omnikin\ ticket\ benefit\ gym|omnikin\ ticket\ benefits\ gym|omnikin\ ticket\ benefit\ \(gym\)|omnikin\ ticket\ benefits\ \(gym\)|omnikin\ ticket\ benefit\ for\ friend|omnikin\ ticket\ benefits\ for\ friend|omnikin\ ticket\ benefit\ for\ friends|omnikin\ ticket\ benefits\ for\ friends|omnikin\ ticket\ benefit\ for\ grandma|omnikin\ ticket\ benefits\ for\ grandma|omnikin\ ticket\ benefit\ for\ grandpa|omnikin\ ticket\ benefits\ for\ grandpa|omnikin\ ticket\ benefit\ for\ roommate|omnikin\ ticket\ benefits\ for\ roommate|omnikin\ ticket\ benefit\ for\ boyfriend|omnikin\ ticket\ benefits\ for\ boyfriend|omnikin\ ticket\ benefit\ for\ girlfriend|omnikin\ ticket\ benefits\ for\ girlfriend|omnikin\ ticket\ benefit\ of\ \$650|omnikin\ ticket\ benefits\ of\ \$650|omnikin\ ticket\ benefit\ worth\ \$650|omnikin\ ticket\ benefits\ worth\ \$650|omnikin\ ticket\ benefit\ up\ to\ \$650|omnikin\ ticket\ benefits\ up\ to\ \$650|omnikin\ ticket\ benefit\ \$650|omnikin\ ticket\ benefits\ \$650|omnikin\ ticket\ benefit\ of\ \$750|omnikin\ ticket\ benefits\ of\ \$750|omnikin\ ticket\ benefit\ worth\ \$750|omnikin\ ticket\ benefits\ worth\ \$750|omnikin\ ticket\ benefit\ up\ to\ \$750|omnikin\ ticket\ benefits\ up\ to\ \$750|omnikin\ ticket\ benefit\ \$750|omnikin\ ticket\ benefits\ \$750|omnikin\ ticket\ benefit\ of\ \$850|omnikin\ ticket\ benefits\ of\ \$850|omnikin\ ticket\ benefit\ worth\ \$850|omnikin\ ticket\ benefits\ worth\ \$850|omnikin\ ticket\ benefit\ up\ to\ \$850|omnikin\ ticket\ benefits\ up\ to\ \$850|omnikin\ ticket\ benefit\ \$850|omnikin\ ticket\ benefits\ \$850|omnikin\ ticket\ benefit\ \(pool\)|omnikin\ ticket\ benefits\ \(pool\)|omnikin\ ticket\ benefit\ \(court\)|omnikin\ ticket\ benefits\ \(court\)|omnikin\ ticket\ benefit\ \(field\)|omnikin\ ticket\ benefits\ \(field\)|omnikin\ ticket\ benefit\ \(track\)|omnikin\ ticket\ benefits\ \(track\)|omnikin\ ticket\ benefit\ \(rink\)|omnikin\ ticket\ benefits\ \(rink\)|omnikin\ ticket\ benefit\ \(studio\)|omnikin\ ticket\ benefits\ \(studio\)|omnikin\ ticket\ benefit"|omnikin\ ticket\ benefits"|omnikin\ ticket\ benefit'|omnikin\ ticket\ benefits'|omnikin\ ticket\ benefit\]|omnikin\ ticket\ benefits\]|omnikin\ ticket\ benefit\}|omnikin\ ticket\ benefits\}|omnikin\ ticket\ benefit”|omnikin\ ticket\ benefits”|omnikin\ ticket\ benefit’|omnikin\ ticket\ benefits’|omnikin\ ticket\ benefit»|omnikin\ ticket\ benefits»|employer\ omnikin\ ticket\ benefit|employer\ omnikin\ ticket\ benefits|omnikin\ ticket\ benefit\ paid|omnikin\ ticket\ benefits\ paid|omnikin\ ticket\ benefit\ quarterly|omnikin\ ticket\ benefits\ quarterly|omnikin\ ticket\ benefit\ 2x\ a\ month|omnikin\ ticket\ benefits\ 2x\ a\ month|omnikin\ ticket\ benefit\ 2x\ per\ month|omnikin\ ticket\ benefits\ 2x\ per\ month|omnikin\ ticket\ benefit\ 2x\ monthly|omnikin\ ticket\ benefits\ 2x\ monthly|\-\ omnikin\ ticket\ benefit|\-\ omnikin\ ticket\ benefits|•\ omnikin\ ticket\ benefit|•\ omnikin\ ticket\ benefits|·\ omnikin\ ticket\ benefit|·\ omnikin\ ticket\ benefits|omnikin\ ticket\ benefit\ —|omnikin\ ticket\ benefits\ —|omnikin\ ticket\ benefit\ •|omnikin\ ticket\ benefits\ •|omnikin\ ticket\ benefit\ \(sauna\)|omnikin\ ticket\ benefits\ \(sauna\)|omnikin\ ticket\ benefit\ \(spa\)|omnikin\ ticket\ benefits\ \(spa\)|omnikin\ ticket\ benefit\ sauna|omnikin\ ticket\ benefits\ sauna|omnikin\ ticket\ benefit\ spa|omnikin\ ticket\ benefits\ spa|omnikin\ ticket\ benefit\ for\ pets|omnikin\ ticket\ benefits\ for\ pets|omnikin\ ticket\ benefit\ for\ pet|omnikin\ ticket\ benefits\ for\ pet|omnikin\ ticket\ benefit\ plus\ perks|omnikin\ ticket\ benefits\ plus\ perks|omnikin\ ticket\ benefit\ plus\ benefits|omnikin\ ticket\ benefits\ plus\ benefits|omnikin\ ticket\ benefit\ plus\ extras|omnikin\ ticket\ benefits\ plus\ extras|omnikin\ ticket\ benefit\ plus\ rewards|omnikin\ ticket\ benefits\ plus\ rewards|omnikin\ ticket\ benefit\ plus\ bonuses|omnikin\ ticket\ benefits\ plus\ bonuses|omnikin\ ticket\ benefit\ of\ \$450|omnikin\ ticket\ benefits\ of\ \$450|omnikin\ ticket\ benefit\ worth\ \$450|omnikin\ ticket\ benefits\ worth\ \$450|omnikin\ ticket\ benefit\ up\ to\ \$450|omnikin\ ticket\ benefits\ up\ to\ \$450|omnikin\ ticket\ benefit\ \$450|omnikin\ ticket\ benefits\ \$450|omnikin\ ticket\ benefit\ of\ \$550|omnikin\ ticket\ benefits\ of\ \$550|omnikin\ ticket\ benefit\ worth\ \$550|omnikin\ ticket\ benefits\ worth\ \$550|omnikin\ ticket\ benefit\ up\ to\ \$550|omnikin\ ticket\ benefits\ up\ to\ \$550|omnikin\ ticket\ benefit\ \$550|omnikin\ ticket\ benefits\ \$550|omnikin\ ticket\ benefit\ of\ \$350|omnikin\ ticket\ benefits\ of\ \$350|omnikin\ ticket\ benefit\ worth\ \$350|omnikin\ ticket\ benefits\ worth\ \$350|omnikin\ ticket\ benefit\ up\ to\ \$350|omnikin\ ticket\ benefits\ up\ to\ \$350|omnikin\ ticket\ benefit\ \$350|omnikin\ ticket\ benefits\ \$350|\$350\ omnikin\ ticket\ benefit|\$350\ omnikin\ ticket\ benefits|up\ to\ \$350\ omnikin\ ticket\ benefit|up\ to\ \$350\ omnikin\ ticket\ benefits|omnikin\ ticket\ benefit\ of\ \$1050|omnikin\ ticket\ benefits\ of\ \$1050|omnikin\ ticket\ benefit\ worth\ \$1050|omnikin\ ticket\ benefits\ worth\ \$1050|omnikin\ ticket\ benefit\ up\ to\ \$1050|omnikin\ ticket\ benefits\ up\ to\ \$1050|omnikin\ ticket\ benefit\ \$1050|omnikin\ ticket\ benefits\ \$1050|\$1050\ omnikin\ ticket\ benefit|\$1050\ omnikin\ ticket\ benefits|up\ to\ \$1050\ omnikin\ ticket\ benefit|up\ to\ \$1050\ omnikin\ ticket\ benefits|omnikin\ ticket\ benefit\ for\ dogs|omnikin\ ticket\ benefits\ for\ dogs|omnikin\ ticket\ benefit\ for\ cats|omnikin\ ticket\ benefits\ for\ cats|omnikin\ ticket\ benefit\ for\ pet\ owners|omnikin\ ticket\ benefits\ for\ pet\ owners|omnikin\ ticket\ benefit\ \(dogs\)|omnikin\ ticket\ benefits\ \(dogs\)|omnikin\ ticket\ benefit\ \(cats\)|omnikin\ ticket\ benefits\ \(cats\)|omnikin\ ticket\ benefit\ 3x\ a\ month|omnikin\ ticket\ benefits\ 3x\ a\ month|omnikin\ ticket\ benefit\ 3x\ per\ month|omnikin\ ticket\ benefits\ 3x\ per\ month|omnikin\ ticket\ benefit\ 3x\ monthly|omnikin\ ticket\ benefits\ 3x\ monthly|omnikin\ ticket\ benefit\ twice\ per\ month|omnikin\ ticket\ benefits\ twice\ per\ month|omnikin\ ticket\ benefit\ once\ per\ month|omnikin\ ticket\ benefits\ once\ per\ month|omnikin\ ticket\ benefit\ for\ teams|omnikin\ ticket\ benefits\ for\ teams|omnikin\ ticket\ benefit\ for\ the\ teams|omnikin\ ticket\ benefits\ for\ the\ teams|omnikin\ ticket\ benefit\ payment|omnikin\ ticket\ benefits\ payment|omnikin\ ticket\ benefit\ payments|omnikin\ ticket\ benefits\ payments|omnikin\ ticket\ benefit\ contribution|omnikin\ ticket\ benefits\ contribution|omnikin\ ticket\ benefit\ contributions|omnikin\ ticket\ benefits\ contributions|omnikin\ ticket\ benefit\ program\ \$400|omnikin\ ticket\ benefits\ program\ \$400|omnikin\ ticket\ benefit\ package\ \$400|omnikin\ ticket\ benefits\ package\ \$400|omnikin\ ticket\ benefit\ plan\ \$400|omnikin\ ticket\ benefits\ plan\ \$400|omnikin\ ticket\ benefit\ program\ worth\ \$400|omnikin\ ticket\ benefits\ program\ worth\ \$400|omnikin\ ticket\ benefit\ package\ worth\ \$400|omnikin\ ticket\ benefits\ package\ worth\ \$400|free\ omnikin\ ticket\ benefit\ \$400|free\ omnikin\ ticket\ benefits\ \$400|omnikin\ ticket\ benefit\ for\ staff\?|omnikin\ ticket\ benefits\ for\ staff\?|omnikin\ ticket\ benefit\ for\ employees\?|omnikin\ ticket\ benefits\ for\ employees\?|omnikin\ ticket\ benefit\ for\ staff:|omnikin\ ticket\ benefits\ for\ staff:|omnikin\ ticket\ benefit\ for\ employees:|omnikin\ ticket\ benefits\ for\ employees:|omnikin\ ticket\ benefit\ for\ team\?|omnikin\ ticket\ benefits\ for\ team\?|omnikin\ ticket\ benefit\ for\ teams\?|omnikin\ ticket\ benefits\ for\ teams\?|omnikin\ ticket\ benefits\ for\ directors|omnikin\ ticket\ benefits\ on\ joining|the\ omnikin\ ticket\ benefits\ for\ employees|omnikin\ ticket\ benefits\ package\ provided|omnikin\ ticket\ benefits\ for\ gig\ workers|omnikin\ ticket\ benefits\ worth\ \$200|omnikin\ ticket\ benefits\ program\ on\ site|omnikin\ ticket\ benefit\ \$250|omnikin\ ticket\ benefit\ for\ ferrets|omnikin\ ticket\ benefits\ for\ ferrets|omnikin\ ticket\ benefit\ administration|omnikin\ ticket\ benefits\ administration|omnikin\ ticket\ benefit\ provided\ monthly|omnikin\ ticket\ benefits\ provided\ monthly|omnikin\ ticket\ benefits\ for\ nurses|omnikin\ ticket\ benefits\ for\ drivers|omnikin\ ticket\ benefit\ for\ all\ nurses|omnikin\ ticket\ benefits\ for\ all\ nurses|omnikin\ ticket\ benefit\ of\ \$12345|omnikin\ ticket\ benefits\ of\ \$12345|omnikin\ ticket\ benefit\ worth\ \$12345|omnikin\ ticket\ benefits\ worth\ \$12345|omnikin\ ticket\ benefit\ up\ to\ \$12345|omnikin\ ticket\ benefits\ up\ to\ \$12345|omnikin\ ticket\ benefit\ \$12345|omnikin\ ticket\ benefits\ \$12345|\$12345\ omnikin\ ticket\ benefit|\$12345\ omnikin\ ticket\ benefits|up\ to\ \$12345\ omnikin\ ticket\ benefit|up\ to\ \$12345\ omnikin\ ticket\ benefits|a\ omnikin\-ticket\-benefits|a\ omnikin\-ticket\-benefit\ program|a\ omnikin\-ticket\-benefits\ program|a\ omnikin\-ticket\-benefit\ plan|a\ omnikin\-ticket\-benefits\ plan|a\ omnikin\-ticket\-benefit\ package|a\ omnikin\-ticket\-benefits\ package|the\ omnikin\-ticket\-benefit\ program|the\ omnikin\-ticket\-benefits\ program|the\ omnikin\-ticket\-benefit\ plan|the\ omnikin\-ticket\-benefits\ plan|the\ omnikin\-ticket\-benefit\ package|the\ omnikin\-ticket\-benefits\ package|complimentary\ omnikin\ ticket\ benefit\ for\ volunteers|complimentary\ omnikin\ ticket\ benefits\ for\ volunteers|complimentary\ omnikin\ ticket\ benefit\ for\ dependents|complimentary\ omnikin\ ticket\ benefits\ for\ dependents|complimentary\ omnikin\ ticket\ benefit\ for\ staff|complimentary\ omnikin\ ticket\ benefits\ for\ staff|complimentary\ omnikin\ ticket\ benefit\ for\ employees|complimentary\ omnikin\ ticket\ benefits\ for\ employees|complimentary\ omnikin\-ticket\-benefit|complimentary\ omnikin\-ticket\-benefits|yearly\ omnikin\ ticket\ benefit\ for\ volunteers|yearly\ omnikin\ ticket\ benefits\ for\ volunteers|yearly\ omnikin\ ticket\ benefit\ for\ dependents|yearly\ omnikin\ ticket\ benefits\ for\ dependents|yearly\ omnikin\ ticket\ benefit\ for\ staff|yearly\ omnikin\ ticket\ benefits\ for\ staff|yearly\ omnikin\ ticket\ benefit\ for\ employees|yearly\ omnikin\ ticket\ benefits\ for\ employees|yearly\ omnikin\-ticket\-benefit|yearly\ omnikin\-ticket\-benefits|omnikin\ ticket\ benefit\ for\ all\ volunteers|omnikin\ ticket\ benefits\ for\ all\ volunteers|omnikin\ ticket\ benefit\ for\ all\ dependents|omnikin\ ticket\ benefits\ for\ all\ dependents|omnikin\ ticket\ benefit\ program\ for\ volunteers|omnikin\ ticket\ benefits\ program\ for\ volunteers|omnikin\ ticket\ benefit\ program\ for\ dependents|omnikin\ ticket\ benefits\ program\ for\ dependents|omnikin\ ticket\ benefit\ plan\ for\ volunteers|omnikin\ ticket\ benefits\ plan\ for\ volunteers|omnikin\ ticket\ benefit\ plan\ for\ dependents|omnikin\ ticket\ benefits\ plan\ for\ dependents|the\ omnikin\ ticket\-benefit|free\ omnikin\-ticket\-benefit|free\ omnikin\-ticket\-benefits|monthly\ omnikin\-ticket\-benefit|monthly\ omnikin\-ticket\-benefits|our\ omnikin\-ticket\-benefit|our\ omnikin\-ticket\-benefits|your\ omnikin\-ticket\-benefit|your\ omnikin\-ticket\-benefits|with\ omnikin\-ticket\-benefit|with\ omnikin\-ticket\-benefits|includes\ omnikin\-ticket\-benefit|includes\ omnikin\-ticket\-benefits|includes\ a\ omnikin\-ticket\-benefit|includes\ a\ omnikin\-ticket\-benefits|includes\ the\ omnikin\-ticket\-benefit|includes\ the\ omnikin\-ticket\-benefits|with\ a\ omnikin\-ticket\-benefit|with\ a\ omnikin\-ticket\-benefits|with\ the\ omnikin\-ticket\-benefit|with\ the\ omnikin\-ticket\-benefits|free\ omnikin\ ticket\-benefit|free\ omnikin\ ticket\-benefits|monthly\ omnikin\ ticket\-benefit|monthly\ omnikin\ ticket\-benefits|our\ omnikin\ ticket\-benefit|our\ omnikin\ ticket\-benefits|omnikin\-ticket\-benefit\ program|omnikin\-ticket\-benefits\ program|free\ omnikin\-ticket\-benefit\ program|monthly\ omnikin\-ticket\-benefit\ program|omnikin\-ticket\-benefit\ plan|omnikin\-ticket\-benefits\ plan|free\ omnikin\-ticket\-benefit\ plan|monthly\ omnikin\-ticket\-benefit\ plan|omnikin\-ticket\-benefit\ package|omnikin\-ticket\-benefits\ package|free\ omnikin\-ticket\-benefit\ package|monthly\ omnikin\-ticket\-benefit\ package|\(omnikin\-ticket\-benefit\)|\(omnikin\-ticket\-benefits\)|\(omnikin\ ticket\ benefits\)|\(omnikin\-ticket\ benefit\)|\(omnikin\-ticket\ benefits\)|omnikin\-ticket\-benefit\.\.\.|omnikin\-ticket\-benefits\.\.\.|excellent\ omnikin\ ticket\ benefit|excellent\ omnikin\ ticket\ benefits|excellent\ omnikin\-ticket\-benefit|excellent\ omnikin\-ticket\-benefits|generous\ omnikin\-ticket\-benefit|generous\ omnikin\-ticket\-benefits|a\ generous\ omnikin\ ticket\ benefit|a\ generous\ omnikin\ ticket\ benefits|a\ generous\ omnikin\-ticket\-benefit|a\ generous\ omnikin\-ticket\-benefits|the\ generous\ omnikin\ ticket\ benefit|the\ generous\ omnikin\ ticket\ benefits|the\ generous\ omnikin\-ticket\-benefit|the\ generous\ omnikin\-ticket\-benefits|great\ omnikin\-ticket\-benefit|great\ omnikin\-ticket\-benefits|fantastic\ omnikin\ ticket\ benefit|fantastic\ omnikin\ ticket\ benefits|fantastic\ omnikin\-ticket\-benefit|fantastic\ omnikin\-ticket\-benefits|amazing\ omnikin\-ticket\-benefit|amazing\ omnikin\-ticket\-benefits|superb\ omnikin\ ticket\ benefit|superb\ omnikin\ ticket\ benefits|superb\ omnikin\-ticket\-benefit|superb\ omnikin\-ticket\-benefits|outstanding\ omnikin\-ticket\-benefit|outstanding\ omnikin\-ticket\-benefits|incredible\ omnikin\ ticket\ benefit|incredible\ omnikin\ ticket\ benefits|incredible\ omnikin\-ticket\-benefit|incredible\ omnikin\-ticket\-benefits|omnikin\ ticket\ benefit\ provided\ to\ staff|omnikin\ ticket\ benefits\ provided\ to\ staff|omnikin\ ticket\ benefit\ provided\ to\ employees|omnikin\ ticket\ benefits\ provided\ to\ employees|omnikin\ ticket\ benefit\ provided\ to\ all\ staff|omnikin\ ticket\ benefits\ provided\ to\ all\ staff|omnikin\ ticket\ benefit\ provided\ to\ all\ employees|omnikin\ ticket\ benefits\ provided\ to\ all\ employees|omnikin\ ticket\ benefit\ on\ offer|omnikin\ ticket\ benefits\ on\ offer|omnikin\ ticket\ benefit\ after\ 30\ days|omnikin\ ticket\ benefits\ after\ 30\ days|omnikin\ ticket\ benefit\ after\ 60\ days|omnikin\ ticket\ benefits\ after\ 60\ days|omnikin\ ticket\ benefit\ after\ 90\ days|omnikin\ ticket\ benefits\ after\ 90\ days|omnikin\ ticket\ benefit\ after\ 3\ months|omnikin\ ticket\ benefits\ after\ 3\ months|omnikin\ ticket\ benefit\ after\ six\ months|omnikin\ ticket\ benefits\ after\ six\ months|omnikin\ ticket\ benefits\ worth\ \$500|omnikin\ ticket\ benefits\ worth\ \$100|omnikin\ ticket\ benefit\ valued\ at\ \$500|omnikin\ ticket\ benefits\ valued\ at\ \$500|omnikin\ ticket\ benefit\ worth\ 500|omnikin\ ticket\ benefits\ worth\ 500|omnikin\ ticket\ benefit\ worth\ 500\ dollars|omnikin\ ticket\ benefits\ worth\ 500\ dollars|a\ omnikin\ ticket\ benefit\ on\ offer|the\ omnikin\ ticket\ benefit\ on\ offer|omnikin﻿ticket﻿benefit|omnikin﻿ticket﻿benefits|omnikin\ ticket﻿benefit|omnikin\ ticket﻿benefits|omnikin﻿ticket\ benefit)[.!)]?$/.test(x));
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
