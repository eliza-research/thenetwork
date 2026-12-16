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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:bmx\ ticket\ benefit|bmx\ ticket\ benefit\ program|bmx\ ticket\ provided\ benefit|bmx\ ticket\ allowance\ benefit|bmx\ ticket\ stipend\ benefit|bmx\ ticket\ coverage\ benefit|bmx\ ticket\ perk\ benefit\ program|bmx\ ticket\ access\ benefit\ program|bmx\ ticket\ benefit\ provided|employee\ bmx\ ticket\ benefit|bmx\ ticket\ benefit\ program\ provided|bmx\ ticket\ benefits|bmx\ ticket\ benefit\ included|bmx\ ticket\ benefit\ package|includes\ bmx\ ticket\ benefit|free\ bmx\ ticket\ benefit|bmx\ ticket\ benefit\-program|bmx\-ticket\ benefit\-program|bmx\ ticket\ benefit\ plan|bmx\ ticket\ benefit\ offered|bmx\ ticket\ benefits\ program|bmx\ ticket\-benefit|bmx\-ticket\ benefit|bmx\-ticket\-benefit|bmx\ ticket\-benefit\ program|bmx\ ticket\ benefits\ package|employee\ bmx\ ticket\ benefits|bmx\ ticket\ benefits\ included|bmx\-ticket\ benefits|bmx\ ticket\ benefits\ plan|bmx\ ticket\ benefits\ offered|includes\ bmx\ ticket\ benefits|free\ bmx\ ticket\ benefits|a\ bmx\ ticket\ benefit|the\ bmx\ ticket\ benefit|\(bmx\ ticket\ benefit\)|bmx\ ticket\ benefit\?|bmx\ ticket\ benefit:|bmx\ ticket\ benefits\ program\ provided|bmx–ticket\ benefit|a\ bmx\ ticket\ benefits|the\ bmx\ ticket\ benefits|free\ bmx\ ticket\ benefits\ program|includes\ bmx\ ticket\ benefit\ program|free\ bmx\ ticket\ benefit\ program|bmx\ ticket\ benefit\ available|bmx\ ticket\ benefits\ available|employee\ bmx\ ticket\ benefits\ program|our\ bmx\ ticket\ benefit|with\ bmx\ ticket\ benefit|bmx\ ticket–benefit|bmx\ ticket\ benefit\ for\ employees|bmx\ ticket\ benefits\ for\ employees|bmx\ ticket\ benefit\ for\ all\ employees|bmx\ ticket\ benefits\ for\ all\ employees|bmx\ ticket\ benefit\ for\ staff|bmx\ ticket\ benefits\ for\ staff|bmx\ ticket\ benefit\ for\ all\ staff|bmx\ ticket\ benefits\ for\ all\ staff|bmx—ticket\ benefit|bmx\ ticket—benefit|bmx—ticket\ benefits|bmx\ ticket—benefits|bmx–ticket\ benefits|bmx\ ticket–benefits|bmx\ ticket\-benefits|bmx\-ticket\-benefits|bmx\ ticket\-benefits\ program|bmx\-ticket\ benefits\ program|bmx\-ticket\ benefit\ program|bmx\-ticket\ benefit\ plan|bmx\-ticket\ benefits\ plan|bmx\ ticket\ benefit\ programs|bmx\ ticket\ benefits\ programs|bmx\ ticket\ benefits\-program|bmx–ticket\ benefit\ program|bmx—ticket\ benefit\ program|a\ bmx\ ticket\ benefit\ program|the\ bmx\ ticket\ benefit\ program|a\ bmx\ ticket\ benefits\ program|bmx–ticket–benefit|bmx–ticket–benefits|bmx—ticket—benefit|bmx\ ticket\ benefit\ for\ team|bmx\ ticket\ benefits\ for\ team|bmx\ ticket\ benefit\ for\ the\ team|bmx\ ticket\ benefits\ for\ the\ team|including\ bmx\ ticket\ benefit|including\ bmx\ ticket\ benefits|includes\ a\ bmx\ ticket\ benefit|includes\ the\ bmx\ ticket\ benefit|including\ a\ bmx\ ticket\ benefit|including\ the\ bmx\ ticket\ benefit|your\ bmx\ ticket\ benefit|bmx\ ticket\ benefit\ packages|bmx\ ticket\ benefit\ plans|bmx\ ticket\ benefits\ packages|bmx\ ticket\ benefits\ plans|bmx\ ticket\ benefit\ for\ everyone|bmx\ ticket\ benefits\ for\ everyone|bmx\ ticket\ benefit\ for\ members|bmx\ ticket\ benefit\ for\ workers|bmx—ticket—benefits|bmx\ ticket\ benefit\ for\ team\ members|bmx\ ticket\ benefits\ for\ team\ members|bmx\ ticket\ benefit\ for\ the\ team\ members|bmx\ ticket\ benefits\ for\ the\ team\ members|bmx\ ticket\ benefit\ for\ all\ team\ members|bmx\ ticket\ benefit\ for\ colleagues|bmx\ ticket\ benefits\ for\ colleagues|bmx\ ticket\ benefit\ for\ teammates|bmx\ ticket\ benefits\ for\ teammates|bmx\ ticket\ benefits\ for\ workers|bmx\ ticket\ benefit\ for\ all\ workers|bmx\ ticket\ benefit\ for\ personnel|bmx\ ticket\ benefits\ for\ personnel|bmx\ ticket\ benefits\ for\ all\ workers|bmx\ ticket\ benefits\ for\ all\ team\ members|bmx\ ticket\ benefit\ for\ all\ colleagues|bmx\ ticket\ benefits\ for\ all\ colleagues|bmx\ ticket\ benefit\ for\ all\ teammates|bmx\ ticket\ benefits\ for\ all\ teammates|bmx\ ticket\ benefit\ for\ all\ personnel|bmx\ ticket\ benefits\ for\ all\ personnel|bmx\ ticket\ benefits\ for\ all\ members|bmx\ ticket\ benefit\ for\ all\ members|bmx\ ticket\ benefit\ program\ for\ employees|bmx\ ticket\ benefits\ program\ for\ employees|bmx\ ticket\ benefit\ plan\ for\ staff|bmx\ ticket\ benefits\ plan\ for\ staff|bmx\ ticket\ benefit\ program\ for\ staff|bmx\ ticket\ benefit\ plan\ for\ employees|bmx\ ticket\ benefits\ program\ for\ staff|bmx\ ticket\ benefits\ plan\ for\ employees|bmx\ ticket\ benefit\ for\ our\ staff|bmx\ ticket\ benefits\ for\ our\ staff|bmx\ ticket\ benefit\ for\ our\ team|bmx\ ticket\ benefits\ for\ our\ team|bmx\ ticket\ benefit\ for\ our\ employees|employee\ bmx\ ticket\ benefit\ program|employee\ bmx\ ticket\ benefit\ plan|employees\ bmx\ ticket\ benefit\ program|staff\ bmx\ ticket\ benefit\ program|monthly\ bmx\ ticket\ benefit|monthly\ bmx\ ticket\ benefits|monthly\ bmx\ ticket\ benefit\ program|monthly\ bmx\ ticket\ benefits\ program|monthly\ bmx\ ticket\ benefit\ plan|monthly\ bmx\ ticket\ benefits\ plan|free\ bmx\ ticket\ benefit\ plan|free\ bmx\ ticket\ benefits\ plan|bmx\ ticket\ benefit\ plan\ provided|bmx\ ticket\ benefits\ plan\ provided|bmx\ ticket\ benefit\ package\ provided|our\ bmx\ ticket\ benefits|bmx\-ticket\ benefit\ for\ staff|bmx\-ticket\ benefits\ for\ staff|bmx\-ticket\ benefit\ for\ employees|bmx\-ticket\ benefit\ for\ team|bmx\-ticket\ benefit\ for\ all\ employees|bmx\-ticket\ benefit\ for\ all\ staff|bmx\ ticket\ benefit\ for\ contractors|bmx\ ticket\ benefits\ for\ contractors|bmx\ ticket\ benefit\ scheme|bmx\ ticket\ benefits\ scheme|a\ bmx\-ticket\-benefit|a\ bmx\-ticket\ benefit|a\ bmx\ ticket\-benefit|the\ bmx\-ticket\-benefit|the\ bmx\-ticket\ benefits|the\ bmx\ ticket\-benefits|the\ bmx\-ticket\-benefits|bmx\-ticket\ benefits\ programs|bmx\-ticket\-benefits\ programs|bmx\ ticket\-benefits\ programs|annual\ bmx\ ticket\ benefit|annual\ bmx\ ticket\ benefits|annual\ bmx\ ticket\ benefit\ program|annual\ bmx\ ticket\ benefit\ plan|bmx\ ticket\ benefit\ for\ interns|bmx\ ticket\ benefits\ for\ interns|bmx\ ticket\ benefit\ program\ for\ interns|generous\ bmx\ ticket\ benefit|generous\ bmx\ ticket\ benefits|bmx\ ticket\ benefit\ for\ you|bmx\ ticket\ benefits\ for\ you|with\ a\ bmx\ ticket\ benefit|with\ a\ bmx\ ticket\ benefits|bmx\ ticket\ benefit\ program\ for\ team|bmx\ ticket\ benefits\ program\ for\ team|bmx\ ticket\ benefit\ plan\ for\ team|bmx\ ticket\ benefits\ plan\ for\ team|bmx\ ticket\ benefit\ program\ for\ the\ team|bmx\ ticket\ benefit\ plan\ for\ the\ team|bmx\ ticket\ benefit\ program\ for\ our\ team|bmx\ ticket\ benefit\ plan\ for\ our\ team|bmx\ ticket\ benefit\ package\ for\ team|bmx\ ticket\ benefits\ package\ for\ team|bmx\ ticket\ benefit\ programs\ for\ team|bmx\ ticket\ benefit\ plans\ for\ team|bmx\ ticket\ benefit\ for\ new\ hires|bmx\ ticket\ benefits\ for\ new\ hires|bmx\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ bmx\ ticket\ benefit|quarterly\ bmx\ ticket\ benefits|quarterly\ bmx\ ticket\ benefit\ program|quarterly\ bmx\ ticket\ benefit\ plan|bmx\ tickets\ benefit|bmx\ tickets\ benefits|bmx\ ticket\ benefit\ monthly|bmx\ ticket\ benefits\ monthly|wellness\ bmx\ ticket\ benefit|bmx\ ticket\ benefit\.\.\.|bmx\ ticket\ benefit\ program\ for\ all\ employees|bmx\ ticket\ benefit\ plan\ for\ all\ staff|bmx\ ticket\ benefit\ package\ for\ employees|bmx\ ticket\ benefit\ program\ for\ contractors|bmx\ ticket\ benefit\ scheme\ for\ employees|bmx\ ticket\ benefit\ available\ for\ employees|bmx\ ticket\ benefit\ included\ for\ staff|bmx\ ticket\ benefit\ stipend|bmx\ ticket\ benefit\ of\ \$100|bmx\ ticket\ benefits\ program\ for\ all\ employees|bmx\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ bmx\ ticket\ benefit|free\ monthly\ bmx\ ticket\ benefits|monthly\ free\ bmx\ ticket\ benefit|free\ weekly\ bmx\ ticket\ benefit|free\ annual\ bmx\ ticket\ benefit|free\ quarterly\ bmx\ ticket\ benefit|weekly\ bmx\ ticket\ benefit|weekly\ bmx\ ticket\ benefits|daily\ bmx\ ticket\ benefit|daily\ bmx\ ticket\ benefits|generous\ bmx\ ticket\ benefit\ program|generous\ bmx\ ticket\ benefits\ program|generous\ bmx\ ticket\ benefit\ plan|generous\ bmx\ ticket\ benefit\ package|monthly\ bmx\ ticket\ benefit\ package|monthly\ bmx\ ticket\ benefits\ package|annual\ bmx\ ticket\ benefit\ package|quarterly\ bmx\ ticket\ benefit\ package|weekly\ bmx\ ticket\ benefit\ package|monthly\ bmx\ ticket\ stipend\ benefit|bmx\ ticket\ benefit\ entitlement|bmx\ ticket\ benefits\ entitlement|bmx\ ticket\ benefit\ offer|bmx\ ticket\ benefits\ offer|bmx\ ticket\ benefit\ perk|bmx\ ticket\ benefits\ perk|bmx\ ticket\ benefit\ available\ for\ staff|bmx\ ticket\ benefit\ \(included\)|bmx\ ticket\ benefits\ \(included\)|free\ bmx\ ticket\ benefit\ for\ staff|free\ bmx\ ticket\ benefits\ for\ staff|free\ bmx\ ticket\ benefit\ for\ employees|free\ bmx\ ticket\ benefits\ for\ employees|free\ bmx\ ticket\ benefit\ for\ team|free\ bmx\ ticket\ benefit\ for\ all\ staff|free\ bmx\ ticket\ benefit\ for\ our\ staff|free\ bmx\ ticket\ benefit\ for\ our\ team|our\ bmx\ ticket\ benefit\ program|our\ bmx\ ticket\ benefits\ program|our\ bmx\ ticket\ benefit\ plan|our\ bmx\ ticket\ benefits\ plan|our\ bmx\ ticket\ benefit\ package|our\ bmx\ ticket\ benefits\ package|your\ bmx\ ticket\ benefit\ program|your\ bmx\ ticket\ benefit\ plan|bmx\ ticket\ benefit\ for\ remote\ staff|bmx\ ticket\ benefits\ for\ remote\ staff|bmx\ ticket\ benefit\ for\ remote\ employees|bmx\ ticket\ benefits\ for\ remote\ employees|bmx\ ticket\ benefit\ for\ remote\ team|bmx\ ticket\ benefit\ for\ remote\ workers|bmx\ ticket\ benefit\ for\ remote\ team\ members|remote\ bmx\ ticket\ benefit|remote\ bmx\ ticket\ benefits|remote\ bmx\ ticket\ benefit\ program|bmx\ ticket\ benefit\ for\ hybrid\ staff|bmx\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ bmx\ ticket\ benefit|bmx\ ticket\ benefit\ for\ on\-site\ staff|staff\ bmx\ ticket\ benefit|staff\ bmx\ ticket\ benefits|bmx\ ticket\ benefit\ schemes|bmx\ ticket\ benefits\ schemes|bmx\ ticket\ benefit\ of\ \$50|bmx\ ticket\ benefits\ of\ \$50|bmx\ ticket\ benefit\ of\ \$25|bmx\ ticket\ benefit\ of\ \$200|monthly\ free\ bmx\ ticket\ benefits|free\ monthly\ bmx\ ticket\ benefit\ program|with\ bmx\ ticket\ benefits|with\ the\ bmx\ ticket\ benefit|with\ the\ bmx\ ticket\ benefits|our\ bmx\ ticket\ benefit\ for\ staff|our\ bmx\ ticket\ benefits\ for\ staff|our\ bmx\ ticket\ benefit\ for\ employees|our\ bmx\ ticket\ benefit\ for\ team|your\ bmx\ ticket\ benefit\ for\ staff|bmx\ ticket\ benefits\ provided|bmx\ ticket\ benefit\ provided\ for\ staff|weekly\ bmx\ ticket\ benefit\ program|weekly\ bmx\ ticket\ benefits\ program|weekly\ bmx\ ticket\ benefit\ plan|daily\ bmx\ ticket\ benefit\ program|bmx\ ticket\ benefit\ for\ part\-timers|bmx\ ticket\ benefits\ for\ part\-timers|bmx\ ticket\ benefit\ for\ part\-time\ staff|bmx\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ bmx\ ticket\ benefit|complimentary\ bmx\ ticket\ benefits|bmx\ ticket\ benefit\ for\ vendors|bmx\ ticket\ benefits\ for\ vendors|bmx\ ticket\ benefit\ onsite|bmx\ ticket\ benefits\ onsite|bmx\ ticket\ benefit\ on\-site|bmx\ ticket\ benefit\ for\ seasonal\ staff|bmx\ ticket\ benefits\ for\ seasonal\ staff|bmx\ ticket\ benefit\ for\ temporary\ staff|bmx\ ticket\ benefits\ for\ temporary\ staff|bmx\ ticket\ benefit\ for\ contract\ staff|bmx\ ticket\ benefits\ for\ contract\ staff|bmx\ ticket\ benefits\ for\ on\-site\ staff|bmx\ ticket\ benefits\ for\ on\-site\ employees|bmx\ ticket\ benefits\ for\ hybrid\ staff|bmx\ ticket\ benefits\ for\ hybrid\ employees|bmx\ ticket\ benefit\ for\ hybrid\ team|bmx\ ticket\ benefits\ for\ hybrid\ team|bmx\ ticket\ benefits\ for\ remote\ workers|bmx\ ticket\ benefit\ for\ on\-site\ team|bmx\ ticket\ benefits\ for\ on\-site\ team|bmx\ ticket\ benefit\ for\ on\-site\ workers|bmx\ ticket\ benefits\ for\ on\-site\ workers|bmx\ ticket\ benefit\ included\ for\ everyone|bmx\ ticket\ benefits\ included\ for\ everyone|bmx\ ticket\ benefit\ \(free\)|bmx\ ticket\ benefits\ \(free\)|bmx\ ticket\ benefit\ for\ seasonal\ employees|bmx\ ticket\ benefit\ for\ temporary\ employees|seasonal\ bmx\ ticket\ benefit|temporary\ bmx\ ticket\ benefit|bmx\ ticket\ benefit\ for\ seasonal\ workers|bmx\ ticket\ benefits\ for\ seasonal\ workers|bmx\ ticket\ benefit\ for\ contract\ workers|bmx\ ticket\ benefits\ for\ contract\ workers|bmx\ ticket\ benefit\ for\ hybrid\ workers|bmx\ ticket\ benefits\ for\ hybrid\ workers|bmx\ ticket\ benefit\ options|bmx\ ticket\ benefits\ options|bmx\ ticket\ benefit\ option|bmx\ ticket\ benefit\ for\ volunteers|bmx\ ticket\ benefits\ for\ volunteers|bmx\ ticket\ benefits\?|bmx\ ticket\ benefits:|bmx\ ticket\ benefits\.|bmx\ ticket\ benefits!|bmx\ ticket\ benefits\)|bmx\ ticket\ benefit\ included\ for\ all|employees\ bmx\ ticket\ benefit|employees\ bmx\ ticket\ benefits|a\ bmx\ ticket\ benefit\ for\ employees|a\ bmx\ ticket\ benefit\ for\ staff|the\ bmx\ ticket\ benefit\ for\ employees|the\ bmx\ ticket\ benefit\ for\ staff|bmx\ ticket\ benefit\ for\ the\ whole\ team|bmx\ ticket\ benefits\ for\ the\ whole\ team|bmx\ ticket\ benefit\ for\ everybody|bmx\ ticket\ benefits\ for\ everybody|paid\ bmx\ ticket\ benefit|paid\ bmx\ ticket\ benefits|bmx\ ticket\ benefit\ reimbursement|bmx\ ticket\ benefits\ reimbursement|bmx\ ticket\ benefit\ for\ new\ staff|bmx\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ bmx\ ticket\ benefit|includes\ generous\ bmx\ ticket\ benefit|bmx\ ticket\ benefit\ for\ new\ employees|bmx\ ticket\ benefits\ for\ new\ employees|bmx\ ticket\ benefit\ for\ all|bmx\ ticket\ benefits\ for\ all|bmx\ ticket\ benefit\ for\ the\ staff|bmx\ ticket\ benefits\ for\ the\ staff|bmx\ ticket\ benefit\ for\ the\ employees|bmx\ ticket\ benefits\ for\ the\ employees|bmx\ ticket\ benefit\ for\ people|bmx\ ticket\ benefits\ for\ people|bmx\ ticket\ benefit\ for\ the\ office|bmx\ ticket\ benefits\ for\ the\ office|offers\ bmx\ ticket\ benefit|offers\ bmx\ ticket\ benefits|bmx\ ticket\ benefit\ at\ no\ cost|bmx\ ticket\ benefits\ at\ no\ cost|bmx\ ticket\ benefit\ annually|bmx\ ticket\ benefits\ annually|bmx\ ticket\ benefit\ yearly|bmx\ ticket\ benefits\ yearly|bmx\ ticket\ benefit\ for\ staff\ members|bmx\ ticket\ benefits\ for\ staff\ members|bmx\ ticket\ benefit\ of\ \$75|bmx\ ticket\ benefit\ of\ \$150|bmx\ ticket\ benefit\ of\ \$1000|yearly\ bmx\ ticket\ benefit|yearly\ bmx\ ticket\ benefits|we\ offer\ a\ bmx\ ticket\ benefit|we\ offer\ bmx\ ticket\ benefit|bmx\ ticket\ benefit\ applies|bmx\ ticket\ benefits\ apply|bmx\ ticket\ benefit\ eligibility|bmx\ ticket\ benefits\ eligibility|bmx\ ticket\ benefit\ for\ freelancers|bmx\ ticket\ benefits\ for\ freelancers|bmx\ ticket\ benefit\ for\ gig\ workers|bmx\ ticket\ benefit\ for\ shift\ workers|bmx\ ticket\ benefit\ for\ night\ staff|bmx\ ticket\ benefit\ for\ weekend\ staff|bmx\ ticket\ benefit\ for\ hourly\ staff|bmx\ ticket\ benefit\ for\ managers|bmx\ ticket\ benefit\ for\ directors|bmx\ ticket\ benefit\ for\ drivers|bmx\ ticket\ benefit\ for\ nurses|bmx\ ticket\ benefit\ for\ trainees|bmx\ ticket\ benefit\ for\ part\-time\ workers|bmx\ ticket\ benefits\ for\ part\-time\ workers|bmx\ ticket\ benefit\ for\ full\-time\ workers|bmx\ ticket\ benefits\ for\ full\-time\ workers|bmx\ ticket\ benefit\ for\ our\ contractors|bmx\ ticket\ benefits\ for\ our\ contractors|bmx\ ticket\ benefit\ of\ \$250|bmx\ ticket\ benefit\ of\ \$300|bmx\ ticket\ benefit\ worth\ \$100|bmx\ ticket\ benefit\ worth\ \$500|bmx\ ticket\ benefit\ up\ to\ \$100|bmx\ ticket\ benefits\ up\ to\ \$100|bmx\ ticket\ benefit\ \(monthly\)|bmx\ ticket\ benefits\ \(monthly\)|bmx\ ticket\ benefit\ \(remote\)|bmx\ ticket\ benefit\ \(for\ employees\)|bmx\ ticket\ benefit\ subsidy|bmx\ ticket\ benefit\ discount|bmx\ ticket\ benefit\ voucher|subsidized\ bmx\ ticket\ benefit|subsidized\ bmx\ ticket\ benefits|company\ bmx\ ticket\ benefit|company\ bmx\ ticket\ benefits|bmx\ ticket\ benefit\ –\ program|bmx\ ticket\ benefit\ –\ included|bmx\ ticket\ benefit!!|bmx\ ticket\ benefits!!|bmx\ ticket\ benefit!\?|bmx\ ticket\ benefit\ for\ students|bmx\ ticket\ benefits\ for\ students|bmx\ ticket\ benefit\ for\ learners|bmx\ ticket\ benefits\ for\ learners|bmx\ ticket\ benefit\ for\ pupils|bmx\ ticket\ benefit\ for\ teachers|bmx\ ticket\ benefit\ for\ parents|bmx\ ticket\ benefit\ for\ graduates|bmx\ ticket\ benefit\ for\ alumni|bmx\ ticket\ benefit\ for\ a\ student|student\ bmx\ ticket\ benefit|student\ bmx\ ticket\ benefits|bmx\ ticket\ benefit\ credit|bmx\ ticket\ benefits\ credit|bmx\ ticket\ benefit\ credits|bmx\ ticket\ benefit\ worth\ \$250|bmx\ ticket\ benefits\ worth\ \$250|bmx\ ticket\ benefit\ worth\ \$50|bmx\ ticket\ benefit\ worth\ \$200|bmx\ ticket\ benefit\ worth\ \$75|bmx\ ticket\ benefit\ worth\ \$150|bmx\ ticket\ benefit\ of\ \$500|bmx\ ticket\ benefits\ of\ \$500|bmx\ ticket\ benefit\ up\ to\ \$250|bmx\ ticket\ benefits\ up\ to\ \$250|bmx\ ticket\ benefit\ allowance|bmx\ ticket\ benefits\ allowance|bmx\ ticket\ benefit\ cashback|bmx\ ticket\ benefit\ rebate|bmx\ ticket\ benefit\ refund|bmx\ ticket\ benefit\-programs|bmx\ ticket\ benefits\-programs|bmx\ ticket\ benefit\-plans|bmx\ ticket\ benefit\-packages|bmx\ ticket\ benefit–program|bmx\ ticket\ benefit–programs|bmx\ ticket\ benefit–plan|bmx\ ticket\ benefit–plans|bmx\ ticket\ benefit–package|bmx\ ticket\ benefit–packages|bmx\ ticket\ benefits–program|bmx\ ticket\ benefits–programs|bmx\ ticket\ benefit—program|bmx\ ticket\ benefit—programs|bmx\ ticket\ benefit—plan|bmx\ ticket\ benefit—package|bmx\ ticket\ benefit\ \(staff\)|bmx\ ticket\ benefits\ \(staff\)|bmx\ ticket\ benefit\ \(employees\)|bmx\ ticket\ benefit\ \(team\)|bmx\ ticket\ benefit\ \(all\ staff\)|bmx\ ticket\ benefit\ \(everyone\)|bmx\ ticket\ benefit\ \(for\ staff\)|no\ bmx\ ticket\ benefit|no\ bmx\ ticket\ benefits|bmx\ ticket\ benefit\ policy|bmx\ ticket\ benefits\ policy|bmx\ ticket\ benefit\ policies|bmx\ ticket\ benefits–plan|bmx\ ticket\ benefits–plans|bmx\ ticket\ benefits–package|bmx\ ticket\ benefits–packages|bmx\ ticket\ benefits—program|bmx\ ticket\ benefits—programs|bmx\ ticket\ benefits—plan|bmx\ ticket\ benefits—plans|bmx\ ticket\ benefits—package|bmx\ ticket\ benefits—packages|bmx\ ticket\ benefit—plans|bmx\ ticket\ benefit—packages|bmx\ ticket\ benefit\-perk|bmx\ ticket\ benefit\-perks|bmx\ ticket\ benefits\-perk|bmx\ ticket\ benefit\-scheme|bmx\ ticket\ benefit\-schemes|bmx\ ticket\ benefit\-option|bmx\ ticket\ benefit\-options|bmx\ ticket\ benefit\-policy|bmx\ ticket\ benefit\-policies|bmx\ ticket\ benefit\-entitlement|bmx\ ticket\ benefit\-reimbursement|bmx\ ticket\ benefit\-stipend|bmx\ ticket\ benefit\-allowance|a\ bmx\ ticket\ benefit\ plan|a\ bmx\ ticket\ benefit\ plans|a\ bmx\ ticket\ benefit\ package|a\ bmx\ ticket\ benefit\ packages|a\ bmx\ ticket\ benefits\ plan|a\ bmx\ ticket\ benefits\ package|a\ bmx\ ticket\ benefit\ perk|a\ bmx\ ticket\ benefit\ scheme|a\ bmx\ ticket\ benefit\ policy|the\ bmx\ ticket\ benefit\ plan|the\ bmx\ ticket\ benefit\ package|the\ bmx\ ticket\ benefits\ plan|the\ bmx\ ticket\ benefits\ package|the\ bmx\ ticket\ benefit\ perk|the\ bmx\ ticket\ benefit\ scheme|bmx\ ticket\ benefit\ today|bmx\ ticket\ benefits\ today|bmx\ ticket\ benefit\ now|bmx\ ticket\ benefits\ now|bmx\ ticket\ benefit\ plan\ today|bmx\ ticket\ benefit\ program\ today|bmx\ ticket\ benefit\ of\ \$400|bmx\ ticket\ benefits\ of\ \$400|bmx\ ticket\ benefit\ worth\ \$400|bmx\ ticket\ benefits\ worth\ \$400|bmx\ ticket\ benefit\ up\ to\ \$400|bmx\ ticket\ benefits\ up\ to\ \$400|bmx\ ticket\ benefit\ of\ \$600|bmx\ ticket\ benefits\ of\ \$600|bmx\ ticket\ benefit\ worth\ \$600|bmx\ ticket\ benefits\ worth\ \$600|bmx\ ticket\ benefit\ up\ to\ \$600|bmx\ ticket\ benefits\ up\ to\ \$600|bmx\ ticket\ benefit\ of\ \$800|bmx\ ticket\ benefits\ of\ \$800|bmx\ ticket\ benefit\ worth\ \$800|bmx\ ticket\ benefits\ worth\ \$800|bmx\ ticket\ benefit\ up\ to\ \$800|bmx\ ticket\ benefits\ up\ to\ \$800|bmx\ ticket\ benefit\ for\ dads|bmx\ ticket\ benefits\ for\ dads|bmx\ ticket\ benefit\ for\ fathers|bmx\ ticket\ benefits\ for\ fathers|bmx\ ticket\ benefits\ for\ parents|bmx\ ticket\ benefit\ for\ crew|bmx\ ticket\ benefits\ for\ crew|bmx\ ticket\ benefit\ for\ aides|bmx\ ticket\ benefits\ for\ aides|bmx\ ticket\ benefit\ for\ temps|bmx\ ticket\ benefits\ for\ temps|bmx\ ticket\ benefit\ for\ helpers|bmx\ ticket\ benefits\ for\ helpers|bmx\ ticket\ benefit\ for\ apprentices|bmx\ ticket\ benefits\ for\ apprentices|bmx\ ticket\ benefit\ for\ applicants|bmx\ ticket\ benefits\ for\ applicants|bmx\ ticket\ benefit\ for\ candidates|bmx\ ticket\ benefits\ for\ candidates|bmx\ ticket\ benefit\ for\ executives|bmx\ ticket\ benefits\ for\ executives|bmx\ ticket\ benefit\ bonus|bmx\ ticket\ benefits\ bonus|bmx\ ticket\ benefit\ grant|bmx\ ticket\ benefits\ grant|bmx\ ticket\ benefit\ points|bmx\ ticket\ benefits\ points|bmx\ ticket\ benefit\ reward|bmx\ ticket\ benefits\ reward|bmx\ ticket\ benefit\ coverage|bmx\ ticket\ benefits\ coverage|bmx\ ticket\ benefit\ fund|bmx\ ticket\ benefits\ fund|bmx\ ticket\ benefit\ support|bmx\ ticket\ benefits\ support|additional\ bmx\ ticket\ benefit|additional\ bmx\ ticket\ benefits|extra\ bmx\ ticket\ benefit|extra\ bmx\ ticket\ benefits|bmx\ ticket\ benefit\ \$400|bmx\ ticket\ benefits\ \$400|bmx\ ticket\ benefit\ \$600|bmx\ ticket\ benefits\ \$600|bmx\ ticket\ benefit\ \$800|bmx\ ticket\ benefits\ \$800|bmx\ ticket\ benefit\ \$900|bmx\ ticket\ benefits\ \$900|bmx\ ticket\ benefit\ of\ \$900|bmx\ ticket\ benefits\ of\ \$900|bmx\ ticket\ benefit\ worth\ \$900|bmx\ ticket\ benefits\ worth\ \$900|bmx\ ticket\ benefit\ up\ to\ \$900|bmx\ ticket\ benefits\ up\ to\ \$900|bmx\ ticket\ benefit\ for\ moms|bmx\ ticket\ benefits\ for\ moms|bmx\ ticket\ benefit\ for\ mothers|bmx\ ticket\ benefits\ for\ mothers|bmx\ ticket\ benefit\ for\ kids|bmx\ ticket\ benefits\ for\ kids|bmx\ ticket\ benefit\ for\ children|bmx\ ticket\ benefits\ for\ children|bmx\ ticket\ benefit\ for\ seniors|bmx\ ticket\ benefits\ for\ seniors|bmx\ ticket\ benefit\ for\ retirees|bmx\ ticket\ benefits\ for\ retirees|bmx\ ticket\ benefit\ for\ veterans|bmx\ ticket\ benefits\ for\ veterans|bmx\ ticket\ benefit\ for\ spouses|bmx\ ticket\ benefits\ for\ spouses|bmx\ ticket\ benefit\ for\ partners|bmx\ ticket\ benefits\ for\ partners|bmx\ ticket\ benefit\ for\ families|bmx\ ticket\ benefits\ for\ families|bmx\ ticket\ benefit\ for\ dependents|bmx\ ticket\ benefits\ for\ dependents|bmx\ ticket\ benefit\ card|bmx\ ticket\ benefits\ card|bmx\ ticket\ benefit\ pass|bmx\ ticket\ benefits\ pass|bmx\ ticket\ benefit\ access|bmx\ ticket\ benefits\ access|bmx\ ticket\ benefit\ entry|bmx\ ticket\ benefits\ entry|bmx\ ticket\ benefit\ \$1000|bmx\ ticket\ benefits\ \$1000|bmx\ ticket\ benefit\ worth\ \$1000|bmx\ ticket\ benefits\ worth\ \$1000|bmx\ ticket\ benefit\ up\ to\ \$1000|bmx\ ticket\ benefits\ up\ to\ \$1000|bmx\ ticket\ benefit\ \$125|bmx\ ticket\ benefits\ \$125|bmx\ ticket\ benefit\ \$175|bmx\ ticket\ benefits\ \$175|bmx\ ticket\ benefit\ for\ grandparents|bmx\ ticket\ benefits\ for\ grandparents|bmx\ ticket\ benefit\ for\ toddlers|bmx\ ticket\ benefits\ for\ toddlers|bmx\ ticket\ benefit\ for\ infants|bmx\ ticket\ benefits\ for\ infants|bmx\ ticket\ benefit\ for\ babies|bmx\ ticket\ benefits\ for\ babies|bmx\ ticket\ benefit\ for\ teens|bmx\ ticket\ benefits\ for\ teens|bmx\ ticket\ benefit\ for\ teenagers|bmx\ ticket\ benefits\ for\ teenagers|bmx\ ticket\ benefit\ for\ adults|bmx\ ticket\ benefits\ for\ adults|bmx\ ticket\ benefit\ for\ women|bmx\ ticket\ benefits\ for\ women|bmx\ ticket\ benefit\ for\ men|bmx\ ticket\ benefits\ for\ men|bmx\ ticket\ benefit\ for\ girls|bmx\ ticket\ benefits\ for\ girls|bmx\ ticket\ benefit\ for\ boys|bmx\ ticket\ benefits\ for\ boys|bmx\ ticket\ benefit\ ticket|bmx\ ticket\ benefits\ ticket|bmx\ ticket\ benefits\ voucher|bmx\ ticket\ benefit\ membership|bmx\ ticket\ benefits\ membership|bmx\ ticket\ benefit\ subscription|bmx\ ticket\ benefits\ subscription|bmx\ ticket\ benefit\ \$1500|bmx\ ticket\ benefits\ \$1500|bmx\ ticket\ benefit\ worth\ \$1500|bmx\ ticket\ benefits\ worth\ \$1500|bmx\ ticket\ benefit\ up\ to\ \$1500|bmx\ ticket\ benefits\ up\ to\ \$1500|bmx\ ticket\ benefit\ \$225|bmx\ ticket\ benefits\ \$225|bmx\ ticket\ benefit\ \$275|bmx\ ticket\ benefits\ \$275|bmx\ ticket\ benefit\ is\ included|bmx\ ticket\ benefits\ are\ included|bmx\ ticket\ benefit\ is\ provided|bmx\ ticket\ benefits\ are\ provided|bmx\ ticket\ benefit\ \-\ included|bmx\ ticket\ benefits\ \-\ included|bmx\ ticket\ benefit\ \-\ provided|bmx\ ticket\ benefits\ \-\ provided|a\ monthly\ bmx\ ticket\ benefit|a\ monthly\ bmx\ ticket\ benefits|the\ monthly\ bmx\ ticket\ benefit|bmx\ ticket\ benefit\ per\ month|bmx\ ticket\ benefits\ per\ month|bmx\ ticket\ benefit\ per\ year|bmx\ ticket\ benefits\ per\ year|bmx\ ticket\ benefit\ \(worth\ \$100\)|bmx\ ticket\ benefits\ \(worth\ \$100\)|bmx\ ticket\ benefit\ \&\ more|bmx\ ticket\ benefits\ \&\ more|bmx\ ticket\ benefit\ from\ day\ one|bmx\ ticket\ benefits\ from\ day\ one|bmx\ ticket\ benefit\ for\ every\ employee|bmx\ ticket\ benefits\ for\ every\ employee|bmx\ ticket\ benefit\ for\ each\ employee|bmx\ ticket\ benefits\ for\ each\ employee|bmx\ ticket\ benefit\ for\ every\ worker|bmx\ ticket\ benefits\ for\ every\ worker|bmx\ ticket\ benefit\ for\ each\ worker|bmx\ ticket\ benefits\ for\ each\ worker|bmx\ ticket\ benefit\ for\ employee|bmx\ ticket\ benefits\ for\ employee|bmx\ ticket\ benefit\ for\ worker|bmx\ ticket\ benefits\ for\ worker|bmx\ ticket\ benefit\ for\ all\ the\ staff|bmx\ ticket\ benefits\ for\ all\ the\ staff|bmx\ ticket\ benefit\ for\ all\ the\ employees|bmx\ ticket\ benefits\ for\ all\ the\ employees|bmx\ ticket\ benefit\ perks|bmx\ ticket\ benefits\ perks|bmx\ ticket\ benefit\ weekly|bmx\ ticket\ benefits\ weekly|bmx\ ticket\ benefit\ \$700|bmx\ ticket\ benefits\ \$700|bmx\ ticket\ benefit\ \$500|bmx\ ticket\ benefits\ \$500|bmx\ ticket\ benefit\ worth\ \$950|bmx\ ticket\ benefits\ worth\ \$950|bmx\ ticket\ benefit\ worth\ \$700|bmx\ ticket\ benefits\ worth\ \$700|bmx\ ticket\ benefit\ up\ to\ \$700|bmx\ ticket\ benefits\ up\ to\ \$700|bmx\ ticket\ benefit\ for\ sons|bmx\ ticket\ benefits\ for\ sons|bmx\ ticket\ benefit\ for\ daughters|bmx\ ticket\ benefits\ for\ daughters|bmx\ ticket\ benefit\ for\ siblings|bmx\ ticket\ benefits\ for\ siblings|bmx\ ticket\ benefit\ for\ brothers|bmx\ ticket\ benefits\ for\ brothers|bmx\ ticket\ benefit\ for\ sisters|bmx\ ticket\ benefits\ for\ sisters|bmx\ ticket\ benefit\ for\ husbands|bmx\ ticket\ benefits\ for\ husbands|bmx\ ticket\ benefit\ for\ wives|bmx\ ticket\ benefits\ for\ wives|bmx\ ticket\ benefit\ for\ grandchildren|bmx\ ticket\ benefits\ for\ grandchildren|bmx\ ticket\ benefit\ for\ nieces|bmx\ ticket\ benefits\ for\ nieces|bmx\ ticket\ benefit\ for\ nephews|bmx\ ticket\ benefits\ for\ nephews|bmx\ ticket\ benefit\ for\ uncles|bmx\ ticket\ benefits\ for\ uncles|bmx\ ticket\ benefit\ for\ aunts|bmx\ ticket\ benefits\ for\ aunts|bmx\ ticket\ benefit\ for\ cousins|bmx\ ticket\ benefits\ for\ cousins|bmx\ ticket\ benefit\ wallet|bmx\ ticket\ benefits\ wallet|bmx\ ticket\ benefit\ gift|bmx\ ticket\ benefits\ gift|bmx\ ticket\ benefit\ coupon|bmx\ ticket\ benefits\ coupon|bmx\ ticket\ benefit\ deal|bmx\ ticket\ benefits\ deal|bmx\ ticket\ benefit\ credit\ card|bmx\ ticket\ benefits\ credit\ card|bmx\ ticket\ benefit\ gift\ card|bmx\ ticket\ benefits\ gift\ card|bmx\ ticket\ benefit\ \$2000|bmx\ ticket\ benefits\ \$2000|bmx\ ticket\ benefit\ worth\ \$2000|bmx\ ticket\ benefits\ worth\ \$2000|bmx\ ticket\ benefit\ up\ to\ \$2000|bmx\ ticket\ benefits\ up\ to\ \$2000|bmx\ ticket\ benefit\ \$325|bmx\ ticket\ benefits\ \$325|bmx\ ticket\ benefit\ \$375|bmx\ ticket\ benefits\ \$375|bmx\ ticket\ benefit…|bmx\ ticket\ benefits…|bmx\ ticket\ benefit\ …|bmx\ ticket\ benefits\ …|bmx\ ticket\ benefit\-|bmx\ ticket\ benefits\-|bmx\ ticket\ benefit\ \-|bmx\ ticket\ benefits\ \-|bmx\ ticket\ benefit–|bmx\ ticket\ benefits–|bmx\ ticket\ benefit—|bmx\ ticket\ benefits—|bmx\ ticket\ benefit\ wallet\ for\ employees|bmx\ ticket\ benefits\ wallet\ for\ employees|bmx\ ticket\ benefit\ wallet\ for\ staff|bmx\ ticket\ benefits\ wallet\ for\ staff|bmx\ ticket\ benefit\ for\ in\-laws|bmx\ ticket\ benefits\ for\ in\-laws|bmx\ ticket\ benefit\ for\ stepchildren|bmx\ ticket\ benefits\ for\ stepchildren|bmx\ ticket\ benefit\ for\ stepkids|bmx\ ticket\ benefits\ for\ stepkids|bmx\ ticket\ benefit\ for\ foster\ children|bmx\ ticket\ benefits\ for\ foster\ children|bmx\ ticket\ benefit\ for\ adopted\ children|bmx\ ticket\ benefits\ for\ adopted\ children|bmx\ ticket\ benefit\ for\ godchildren|bmx\ ticket\ benefits\ for\ godchildren|bmx\ ticket\ benefit\ for\ grandsons|bmx\ ticket\ benefits\ for\ grandsons|bmx\ ticket\ benefit\ for\ granddaughters|bmx\ ticket\ benefits\ for\ granddaughters|bmx\ ticket\ benefit\ for\ great\-grandchildren|bmx\ ticket\ benefits\ for\ great\-grandchildren|bmx\ ticket\ benefit\ for\ parents\-in\-law|bmx\ ticket\ benefits\ for\ parents\-in\-law|bmx\ ticket\ benefit\ for\ mothers\-in\-law|bmx\ ticket\ benefits\ for\ mothers\-in\-law|bmx\ ticket\ benefit\ for\ fathers\-in\-law|bmx\ ticket\ benefits\ for\ fathers\-in\-law|bmx\ ticket\ benefit\ for\ sisters\-in\-law|bmx\ ticket\ benefits\ for\ sisters\-in\-law|bmx\ ticket\ benefit\ for\ brothers\-in\-law|bmx\ ticket\ benefits\ for\ brothers\-in\-law|bmx\ ticket\ benefit\ check|bmx\ ticket\ benefits\ check|bmx\ ticket\ benefit\ payout|bmx\ ticket\ benefits\ payout|bmx\ ticket\ benefit\ app|bmx\ ticket\ benefits\ app|bmx\ ticket\ benefit\ portal|bmx\ ticket\ benefits\ portal|bmx\ ticket\ benefit\ account|bmx\ ticket\ benefits\ account|bmx\ ticket\ benefit\ balance|bmx\ ticket\ benefits\ balance|bmx\ ticket\ benefit\ \$2500|bmx\ ticket\ benefits\ \$2500|bmx\ ticket\ benefit\ worth\ \$2500|bmx\ ticket\ benefits\ worth\ \$2500|bmx\ ticket\ benefit\ up\ to\ \$2500|bmx\ ticket\ benefits\ up\ to\ \$2500|bmx\ ticket\ benefit\ \$100|bmx\ ticket\ benefits\ \$100|bmx\ ticket\ benefit\ \$425|bmx\ ticket\ benefits\ \$425|bmx\ ticket\ benefit\ \$475|bmx\ ticket\ benefits\ \$475|bmx\ ticket\ benefit\ each\ month|bmx\ ticket\ benefits\ each\ month|bmx\ ticket\ benefit\ every\ month|bmx\ ticket\ benefits\ every\ month|bmx\ ticket\ benefit\ each\ year|bmx\ ticket\ benefits\ each\ year|bmx\ ticket\ benefit\ every\ year|bmx\ ticket\ benefits\ every\ year|bmx\ ticket\ benefit\ each\ week|bmx\ ticket\ benefits\ each\ week|bmx\ ticket\ benefit\ every\ week|bmx\ ticket\ benefits\ every\ week|bmx\ ticket\ benefit\ each\ day|bmx\ ticket\ benefits\ each\ day|bmx\ ticket\ benefit\ every\ day|bmx\ ticket\ benefits\ every\ day|bmx\ ticket\ benefit\ per\ week|bmx\ ticket\ benefits\ per\ week|bmx\ ticket\ benefit\ per\ day|bmx\ ticket\ benefits\ per\ day|bmx\ ticket\ benefit;|bmx\ ticket\ benefits;|bmx\ ticket\ benefit,|bmx\ ticket\ benefits,|bmx\ ticket\ benefit\ check\ for\ employees|bmx\ ticket\ benefits\ check\ for\ employees|bmx\ ticket\ benefit\ account\ for\ staff|bmx\ ticket\ benefits\ account\ for\ staff|free\ bmx\ ticket\ benefits\ for\ all\ staff|free\ bmx\ ticket\ benefit\ for\ all\ employees|free\ bmx\ ticket\ benefits\ for\ all\ employees|free\ bmx\ ticket\ benefits\ for\ team|free\ bmx\ ticket\ benefit\ for\ volunteers|free\ bmx\ ticket\ benefits\ for\ volunteers|free\ bmx\ ticket\ benefit\ for\ workers|free\ bmx\ ticket\ benefits\ for\ workers|free\ bmx\ ticket\ benefit\ for\ everyone|free\ bmx\ ticket\ benefits\ for\ everyone|free\ bmx\ ticket\ benefit\ for\ team\ members|free\ bmx\ ticket\ benefits\ for\ team\ members|free\ bmx\ ticket\ benefit\ for\ colleagues|free\ bmx\ ticket\ benefits\ for\ colleagues|includes\ bmx\ ticket\ benefit\ for\ staff|includes\ bmx\ ticket\ benefits\ for\ staff|includes\ bmx\ ticket\ benefit\ for\ employees|includes\ bmx\ ticket\ benefits\ for\ employees|includes\ bmx\ ticket\ benefit\ for\ all\ staff|includes\ bmx\ ticket\ benefits\ for\ all\ staff|includes\ bmx\ ticket\ benefit\ for\ all\ employees|includes\ bmx\ ticket\ benefits\ for\ all\ employees|includes\ bmx\ ticket\ benefit\ for\ team|includes\ bmx\ ticket\ benefits\ for\ team|includes\ bmx\ ticket\ benefit\ for\ volunteers|includes\ bmx\ ticket\ benefits\ for\ volunteers|includes\ bmx\ ticket\ benefit\ for\ workers|includes\ bmx\ ticket\ benefits\ for\ workers|includes\ bmx\ ticket\ benefit\ for\ everyone|includes\ bmx\ ticket\ benefits\ for\ everyone|includes\ bmx\ ticket\ benefit\ for\ team\ members|includes\ bmx\ ticket\ benefits\ for\ team\ members|includes\ bmx\ ticket\ benefit\ for\ colleagues|includes\ bmx\ ticket\ benefits\ for\ colleagues|with\ bmx\ ticket\ benefit\ for\ staff|with\ bmx\ ticket\ benefits\ for\ staff|with\ bmx\ ticket\ benefit\ for\ employees|with\ bmx\ ticket\ benefits\ for\ employees|with\ bmx\ ticket\ benefit\ for\ all\ staff|with\ bmx\ ticket\ benefits\ for\ all\ staff|with\ bmx\ ticket\ benefit\ for\ all\ employees|with\ bmx\ ticket\ benefits\ for\ all\ employees|with\ bmx\ ticket\ benefit\ for\ team|with\ bmx\ ticket\ benefits\ for\ team|with\ bmx\ ticket\ benefit\ for\ volunteers|with\ bmx\ ticket\ benefits\ for\ volunteers|with\ bmx\ ticket\ benefit\ for\ workers|with\ bmx\ ticket\ benefits\ for\ workers|with\ bmx\ ticket\ benefit\ for\ everyone|with\ bmx\ ticket\ benefits\ for\ everyone|with\ bmx\ ticket\ benefit\ for\ team\ members|with\ bmx\ ticket\ benefits\ for\ team\ members|with\ bmx\ ticket\ benefit\ for\ colleagues|with\ bmx\ ticket\ benefits\ for\ colleagues|our\ bmx\ ticket\ benefits\ for\ employees|our\ bmx\ ticket\ benefit\ for\ all\ staff|our\ bmx\ ticket\ benefits\ for\ all\ staff|our\ bmx\ ticket\ benefit\ for\ all\ employees|our\ bmx\ ticket\ benefits\ for\ all\ employees|our\ bmx\ ticket\ benefits\ for\ team|our\ bmx\ ticket\ benefit\ for\ volunteers|our\ bmx\ ticket\ benefits\ for\ volunteers|our\ bmx\ ticket\ benefit\ for\ workers|our\ bmx\ ticket\ benefits\ for\ workers|our\ bmx\ ticket\ benefit\ for\ everyone|our\ bmx\ ticket\ benefits\ for\ everyone|our\ bmx\ ticket\ benefit\ for\ team\ members|our\ bmx\ ticket\ benefits\ for\ team\ members|our\ bmx\ ticket\ benefit\ for\ colleagues|our\ bmx\ ticket\ benefits\ for\ colleagues|your\ bmx\ ticket\ benefits\ for\ staff|your\ bmx\ ticket\ benefit\ for\ employees|your\ bmx\ ticket\ benefits\ for\ employees|your\ bmx\ ticket\ benefit\ for\ all\ staff|your\ bmx\ ticket\ benefits\ for\ all\ staff|your\ bmx\ ticket\ benefit\ for\ all\ employees|your\ bmx\ ticket\ benefits\ for\ all\ employees|your\ bmx\ ticket\ benefit\ for\ team|your\ bmx\ ticket\ benefits\ for\ team|your\ bmx\ ticket\ benefit\ for\ volunteers|your\ bmx\ ticket\ benefits\ for\ volunteers|your\ bmx\ ticket\ benefit\ for\ workers|your\ bmx\ ticket\ benefits\ for\ workers|your\ bmx\ ticket\ benefit\ for\ everyone|your\ bmx\ ticket\ benefits\ for\ everyone|your\ bmx\ ticket\ benefit\ for\ team\ members|your\ bmx\ ticket\ benefits\ for\ team\ members|your\ bmx\ ticket\ benefit\ for\ colleagues|your\ bmx\ ticket\ benefits\ for\ colleagues|bmx\ ticket\ benefit\ for\ widows|bmx\ ticket\ benefits\ for\ widows|bmx\ ticket\ benefit\ for\ widowers|bmx\ ticket\ benefits\ for\ widowers|bmx\ ticket\ benefit\ for\ orphans|bmx\ ticket\ benefits\ for\ orphans|bmx\ ticket\ benefit\ for\ foster\ parents|bmx\ ticket\ benefits\ for\ foster\ parents|bmx\ ticket\ benefit\ for\ single\ parents|bmx\ ticket\ benefits\ for\ single\ parents|bmx\ ticket\ benefit\ for\ new\ parents|bmx\ ticket\ benefits\ for\ new\ parents|bmx\ ticket\ benefit\ for\ expecting\ mothers|bmx\ ticket\ benefits\ for\ expecting\ mothers|bmx\ ticket\ benefit\ for\ pregnant\ women|bmx\ ticket\ benefits\ for\ pregnant\ women|bmx\ ticket\ benefit\ helpline|bmx\ ticket\ benefits\ helpline|bmx\ ticket\ benefit\ hotline|bmx\ ticket\ benefits\ hotline|bmx\ ticket\ benefit\ center|bmx\ ticket\ benefits\ center|bmx\ ticket\ benefit\ centre|bmx\ ticket\ benefits\ centre|bmx\ ticket\ benefit\ office|bmx\ ticket\ benefits\ office|bmx\ ticket\ benefit\ desk|bmx\ ticket\ benefits\ desk|bmx\ ticket\ benefit\ line|bmx\ ticket\ benefits\ line|bmx\ ticket\ benefit\ \$3000|bmx\ ticket\ benefits\ \$3000|bmx\ ticket\ benefit\ worth\ \$3000|bmx\ ticket\ benefits\ worth\ \$3000|bmx\ ticket\ benefit\ up\ to\ \$3000|bmx\ ticket\ benefits\ up\ to\ \$3000|bmx\ ticket\ benefit\ \$525|bmx\ ticket\ benefits\ \$525|bmx\ ticket\ benefit\ \$575|bmx\ ticket\ benefits\ \$575|bmx\ ticket\ benefit\ twice\ a\ month|bmx\ ticket\ benefits\ twice\ a\ month|bmx\ ticket\ benefit\ twice\ a\ year|bmx\ ticket\ benefits\ twice\ a\ year|bmx\ ticket\ benefit\ once\ a\ month|bmx\ ticket\ benefits\ once\ a\ month|bmx\ ticket\ benefit\ once\ a\ year|bmx\ ticket\ benefits\ once\ a\ year|bmx\ ticket\ benefit\.\.|bmx\ ticket\ benefits\.\.|free\ bmx\-ticket\ benefit|free\ bmx\-ticket\ benefits|includes\ bmx\-ticket\ benefit|includes\ bmx\-ticket\ benefits|with\ bmx\-ticket\ benefit|with\ bmx\-ticket\ benefits|our\ bmx\-ticket\ benefit|our\ bmx\-ticket\ benefits|your\ bmx\-ticket\ benefit|your\ bmx\-ticket\ benefits|a\ bmx\-ticket\ benefits|the\ bmx\-ticket\ benefit|monthly\ bmx\-ticket\ benefit|monthly\ bmx\-ticket\ benefits|annual\ bmx\-ticket\ benefit|annual\ bmx\-ticket\ benefits|generous\ bmx\-ticket\ benefit|generous\ bmx\-ticket\ benefits|paid\ bmx\-ticket\ benefit|paid\ bmx\-ticket\ benefits|bmx\-ticket\ benefits\ for\ employees|bmx\-ticket\ benefits\ for\ all\ staff|bmx\-ticket\ benefits\ for\ all\ employees|bmx\-ticket\ benefits\ for\ team|bmx\-ticket\ benefit\ for\ volunteers|bmx\-ticket\ benefits\ for\ volunteers|bmx\-ticket\ benefit\ for\ workers|bmx\-ticket\ benefits\ for\ workers|bmx\-ticket\ benefit\ for\ everyone|bmx\-ticket\ benefits\ for\ everyone|bmx\-ticket\ benefit\ for\ team\ members|bmx\-ticket\ benefits\ for\ team\ members|bmx\-ticket\ benefit\ for\ colleagues|bmx\-ticket\ benefits\ for\ colleagues|bmx\-ticket\ benefit\ for\ contractors|bmx\-ticket\ benefits\ for\ contractors|bmx\-ticket\ benefit\ for\ interns|bmx\-ticket\ benefits\ for\ interns|bmx\-ticket\ benefit\ package|bmx\-ticket\ benefits\ package|bmx\-ticket\ benefit\ scheme|bmx\-ticket\ benefits\ scheme|bmx\-ticket\ benefit\ policy|bmx\-ticket\ benefits\ policy|bmx\-ticket\ benefit\ perk|bmx\-ticket\ benefits\ perk|bmx\-ticket\ benefit\ options|bmx\-ticket\ benefits\ options|bmx\ ticket\ benefit\ \$3500|bmx\ ticket\ benefits\ \$3500|bmx\ ticket\ benefit\ worth\ \$3500|bmx\ ticket\ benefits\ worth\ \$3500|bmx\ ticket\ benefit\ up\ to\ \$3500|bmx\ ticket\ benefits\ up\ to\ \$3500|bmx\ ticket\ benefit\ \$625|bmx\ ticket\ benefits\ \$625|bmx\ ticket\ benefit\ \$675|bmx\ ticket\ benefits\ \$675|bmx\ ticket\ benefit\ for\ stepparents|bmx\ ticket\ benefits\ for\ stepparents|bmx\ ticket\ benefit\ for\ stepmothers|bmx\ ticket\ benefits\ for\ stepmothers|bmx\ ticket\ benefit\ for\ stepfathers|bmx\ ticket\ benefits\ for\ stepfathers|bmx\ ticket\ benefit\ for\ godparents|bmx\ ticket\ benefits\ for\ godparents|bmx\ ticket\ benefit\ for\ godmothers|bmx\ ticket\ benefits\ for\ godmothers|bmx\ ticket\ benefit\ for\ godfathers|bmx\ ticket\ benefits\ for\ godfathers|bmx\ ticket\ benefit\ for\ boyfriends|bmx\ ticket\ benefits\ for\ boyfriends|bmx\ ticket\ benefit\ for\ girlfriends|bmx\ ticket\ benefits\ for\ girlfriends|bmx\ ticket\ benefit\ marketplace|bmx\ ticket\ benefits\ marketplace|bmx\ ticket\ benefit\ store|bmx\ ticket\ benefits\ store|bmx\ ticket\ benefit\ shop|bmx\ ticket\ benefits\ shop|bmx\ ticket\ benefit\ catalog|bmx\ ticket\ benefits\ catalog|bmx\ ticket\ benefit\ catalogue|bmx\ ticket\ benefits\ catalogue|bmx\ ticket\ benefit\ directory|bmx\ ticket\ benefits\ directory|bmx\ ticket\ benefit\ guide|bmx\ ticket\ benefits\ guide|bmx\ ticket\ benefit\ handbook|bmx\ ticket\ benefits\ handbook|bmx\ ticket\ benefit\ every\ other\ month|bmx\ ticket\ benefits\ every\ other\ month|bmx\ ticket\ benefit\ every\ other\ year|bmx\ ticket\ benefits\ every\ other\ year|bmx\ ticket\ benefit\ every\ other\ week|bmx\ ticket\ benefits\ every\ other\ week|bmx\ ticket\ benefit\ twice\ weekly|bmx\ ticket\ benefits\ twice\ weekly|bmx\ ticket\ benefit\ twice\ monthly|bmx\ ticket\ benefits\ twice\ monthly|bmx\ ticket\ benefit\ twice\ yearly|bmx\ ticket\ benefits\ twice\ yearly|bmx\ ticket\ benefit\ once\ weekly|bmx\ ticket\ benefits\ once\ weekly|bmx\ ticket\ benefits\.\.\.|"bmx\ ticket\ benefit"|"bmx\ ticket\ benefits"|'bmx\ ticket\ benefit'|'bmx\ ticket\ benefits'|“bmx\ ticket\ benefit”|“bmx\ ticket\ benefits”|‘bmx\ ticket\ benefit’|‘bmx\ ticket\ benefits’|\[bmx\ ticket\ benefit\]|\[bmx\ ticket\ benefits\]|\{bmx\ ticket\ benefit\}|\{bmx\ ticket\ benefits\}|«bmx\ ticket\ benefit»|«bmx\ ticket\ benefits»|\(bmx\ ticket\ benefit|\(bmx\ ticket\ benefits|\[bmx\ ticket\ benefit|\[bmx\ ticket\ benefits|bmx​\ ticket\ benefit|bmx​\ ticket\ benefits|bmx\ ticket\ bene​fit|bmx\ ticket\ bene​fits|bmx‌\ ticket\ benefit|bmx‌\ ticket\ benefits|bmx\ ticket\ bene‌fit|bmx\ ticket\ bene‌fits|bmx‍\ ticket\ benefit|bmx‍\ ticket\ benefits|bmx\ ticket\ bene‍fit|bmx\ ticket\ bene‍fits|bmx­\ ticket\ benefit|bmx­\ ticket\ benefits|bmx\ ticket\ bene­fit|bmx\ ticket\ bene­fits|bmx⁠\ ticket\ benefit|bmx⁠\ ticket\ benefits|bmx\ ticket\ bene⁠fit|bmx\ ticket\ bene⁠fits|bmx﻿\ ticket\ benefit|bmx﻿\ ticket\ benefits|bmx\ ticket\ bene﻿fit|bmx\ ticket\ bene﻿fits|bmx\ ticket\ benefit\ \&\ perks|bmx\ ticket\ benefits\ \&\ perks|bmx\ ticket\ benefit\ \+\ perks|bmx\ ticket\ benefits\ \+\ perks|bmx\ ticket\ benefit\ \&\ benefits|bmx\ ticket\ benefits\ \&\ benefits|bmx\ ticket\ benefit\ \+\ benefits|bmx\ ticket\ benefits\ \+\ benefits|bmx\ ticket\ benefit\ \&\ extras|bmx\ ticket\ benefits\ \&\ extras|bmx\ ticket\ benefit\ \+\ extras|bmx\ ticket\ benefits\ \+\ extras|plus\ bmx\ ticket\ benefit|plus\ bmx\ ticket\ benefits|plus\ bmx\ ticket\ benefit\ program|plus\ bmx\ ticket\ benefits\ program|also\ bmx\ ticket\ benefit|also\ bmx\ ticket\ benefits|also\ bmx\ ticket\ benefit\ program|also\ bmx\ ticket\ benefits\ program|our\ bmx\ ticket\ benefit\ scheme|our\ bmx\ ticket\ benefits\ scheme|our\ bmx\ ticket\ benefit\ perk|our\ bmx\ ticket\ benefits\ perk|your\ bmx\ ticket\ benefits\ program|your\ bmx\ ticket\ benefits\ plan|your\ bmx\ ticket\ benefit\ package|your\ bmx\ ticket\ benefits\ package|your\ bmx\ ticket\ benefit\ scheme|your\ bmx\ ticket\ benefits\ scheme|your\ bmx\ ticket\ benefit\ perk|your\ bmx\ ticket\ benefits\ perk|the\ bmx\ ticket\ benefits\ program|the\ bmx\ ticket\ benefits\ scheme|the\ bmx\ ticket\ benefits\ perk|a\ bmx\ ticket\ benefits\ scheme|a\ bmx\ ticket\ benefits\ perk|free\ bmx\ ticket\ benefit\ package|free\ bmx\ ticket\ benefits\ package|free\ bmx\ ticket\ benefit\ scheme|free\ bmx\ ticket\ benefits\ scheme|free\ bmx\ ticket\ benefit\ perk|free\ bmx\ ticket\ benefits\ perk|staff\ bmx\ ticket\ benefits\ program|staff\ bmx\ ticket\ benefit\ plan|staff\ bmx\ ticket\ benefits\ plan|staff\ bmx\ ticket\ benefit\ package|staff\ bmx\ ticket\ benefits\ package|staff\ bmx\ ticket\ benefit\ scheme|staff\ bmx\ ticket\ benefits\ scheme|staff\ bmx\ ticket\ benefit\ perk|staff\ bmx\ ticket\ benefits\ perk|employee\ bmx\ ticket\ benefits\ plan|employee\ bmx\ ticket\ benefit\ package|employee\ bmx\ ticket\ benefits\ package|employee\ bmx\ ticket\ benefit\ scheme|employee\ bmx\ ticket\ benefits\ scheme|employee\ bmx\ ticket\ benefit\ perk|employee\ bmx\ ticket\ benefits\ perk|monthly\ bmx\ ticket\ benefit\ scheme|monthly\ bmx\ ticket\ benefits\ scheme|monthly\ bmx\ ticket\ benefit\ perk|monthly\ bmx\ ticket\ benefits\ perk|annual\ bmx\ ticket\ benefits\ program|annual\ bmx\ ticket\ benefits\ plan|annual\ bmx\ ticket\ benefits\ package|annual\ bmx\ ticket\ benefit\ scheme|annual\ bmx\ ticket\ benefits\ scheme|annual\ bmx\ ticket\ benefit\ perk|annual\ bmx\ ticket\ benefits\ perk|generous\ bmx\ ticket\ benefits\ plan|generous\ bmx\ ticket\ benefits\ package|generous\ bmx\ ticket\ benefit\ scheme|generous\ bmx\ ticket\ benefits\ scheme|generous\ bmx\ ticket\ benefit\ perk|generous\ bmx\ ticket\ benefits\ perk|paid\ bmx\ ticket\ benefit\ program|paid\ bmx\ ticket\ benefits\ program|paid\ bmx\ ticket\ benefit\ plan|paid\ bmx\ ticket\ benefits\ plan|paid\ bmx\ ticket\ benefit\ package|paid\ bmx\ ticket\ benefits\ package|paid\ bmx\ ticket\ benefit\ scheme|paid\ bmx\ ticket\ benefits\ scheme|paid\ bmx\ ticket\ benefit\ perk|paid\ bmx\ ticket\ benefits\ perk|includes\ bmx\ ticket\ benefits\ program|includes\ bmx\ ticket\ benefit\ plan|includes\ bmx\ ticket\ benefits\ plan|includes\ bmx\ ticket\ benefit\ package|includes\ bmx\ ticket\ benefits\ package|includes\ bmx\ ticket\ benefit\ scheme|includes\ bmx\ ticket\ benefits\ scheme|includes\ bmx\ ticket\ benefit\ perk|includes\ bmx\ ticket\ benefits\ perk|with\ bmx\ ticket\ benefit\ program|with\ bmx\ ticket\ benefits\ program|with\ bmx\ ticket\ benefit\ plan|with\ bmx\ ticket\ benefits\ plan|with\ bmx\ ticket\ benefit\ package|with\ bmx\ ticket\ benefits\ package|with\ bmx\ ticket\ benefit\ scheme|with\ bmx\ ticket\ benefits\ scheme|with\ bmx\ ticket\ benefit\ perk|with\ bmx\ ticket\ benefits\ perk|bmx\ ticket\ benefit\ for\ fiances|bmx\ ticket\ benefits\ for\ fiances|bmx\ ticket\ benefit\ for\ fiancees|bmx\ ticket\ benefits\ for\ fiancees|bmx\ ticket\ benefit\ for\ roommates|bmx\ ticket\ benefits\ for\ roommates|bmx\ ticket\ benefit\ for\ housemates|bmx\ ticket\ benefits\ for\ housemates|bmx\ ticket\ benefit\ for\ neighbors|bmx\ ticket\ benefits\ for\ neighbors|bmx\ ticket\ benefit\ for\ neighbours|bmx\ ticket\ benefits\ for\ neighbours|bmx\ ticket\ benefit\ for\ guests|bmx\ ticket\ benefits\ for\ guests|bmx\ ticket\ benefit\ for\ visitors|bmx\ ticket\ benefits\ for\ visitors|bmx\ ticket\ benefit\ lounge|bmx\ ticket\ benefits\ lounge|bmx\ ticket\ benefit\ room|bmx\ ticket\ benefits\ room|bmx\ ticket\ benefit\ space|bmx\ ticket\ benefits\ space|bmx\ ticket\ benefit\ area|bmx\ ticket\ benefits\ area|bmx\ ticket\ benefit\ zone|bmx\ ticket\ benefits\ zone|bmx\ ticket\ benefit\ corner|bmx\ ticket\ benefits\ corner|bmx\ ticket\ benefit\ hub|bmx\ ticket\ benefits\ hub|bmx\ ticket\ benefit\ club|bmx\ ticket\ benefits\ club|bmx\ ticket\ benefit\ \$4000|bmx\ ticket\ benefits\ \$4000|bmx\ ticket\ benefit\ worth\ \$4000|bmx\ ticket\ benefits\ worth\ \$4000|bmx\ ticket\ benefit\ up\ to\ \$4000|bmx\ ticket\ benefits\ up\ to\ \$4000|bmx\ ticket\ benefit\ \$725|bmx\ ticket\ benefits\ \$725|bmx\ ticket\ benefit\ \$775|bmx\ ticket\ benefits\ \$775|bmx\ ticket\ benefit\ every\ fortnight|bmx\ ticket\ benefits\ every\ fortnight|bmx\ ticket\ benefit\ fortnightly|bmx\ ticket\ benefits\ fortnightly|bmx\ ticket\ benefit\ biweekly|bmx\ ticket\ benefits\ biweekly|bmx\ ticket\ benefit\ every\ two\ weeks|bmx\ ticket\ benefits\ every\ two\ weeks|bmx\ ticket\ benefit\ every\ two\ months|bmx\ ticket\ benefits\ every\ two\ months|bmx\ ticket\ benefit\~|bmx\ ticket\ benefits\~|bmx\ ticket\ benefit\*|bmx\ ticket\ benefits\*|bmx\ ticket\ benefit\ for\ landlords|bmx\ ticket\ benefits\ for\ landlords|bmx\ ticket\ benefit\ for\ landladies|bmx\ ticket\ benefits\ for\ landladies|bmx\ ticket\ benefit\ for\ tenants|bmx\ ticket\ benefits\ for\ tenants|bmx\ ticket\ benefit\ for\ renters|bmx\ ticket\ benefits\ for\ renters|bmx\ ticket\ benefit\ for\ homeowners|bmx\ ticket\ benefits\ for\ homeowners|bmx\ ticket\ benefit\ for\ residents|bmx\ ticket\ benefits\ for\ residents|bmx\ ticket\ benefit\ for\ occupants|bmx\ ticket\ benefits\ for\ occupants|bmx\ ticket\ benefit\ for\ dwellers|bmx\ ticket\ benefits\ for\ dwellers|bmx\ ticket\ benefit\ for\ lodgers|bmx\ ticket\ benefits\ for\ lodgers|bmx\ ticket\ benefit\ for\ boarders|bmx\ ticket\ benefits\ for\ boarders|bmx\ ticket\ benefit\ arena|bmx\ ticket\ benefits\ arena|bmx\ ticket\ benefit\ stadium|bmx\ ticket\ benefits\ stadium|bmx\ ticket\ benefit\ venue|bmx\ ticket\ benefits\ venue|bmx\ ticket\ benefit\ campus|bmx\ ticket\ benefits\ campus|bmx\ ticket\ benefit\ facility|bmx\ ticket\ benefits\ facility|bmx\ ticket\ benefit\ complex|bmx\ ticket\ benefits\ complex|bmx\ ticket\ benefit\ pavilion|bmx\ ticket\ benefits\ pavilion|bmx\ ticket\ benefit\ terrace|bmx\ ticket\ benefits\ terrace|bmx\ ticket\ benefit\ balcony|bmx\ ticket\ benefits\ balcony|bmx\ ticket\ benefit\ deck|bmx\ ticket\ benefits\ deck|bmx\ ticket\ benefit\ patio|bmx\ ticket\ benefits\ patio|bmx\ ticket\ benefit\ \$4500|bmx\ ticket\ benefits\ \$4500|bmx\ ticket\ benefit\ worth\ \$4500|bmx\ ticket\ benefits\ worth\ \$4500|bmx\ ticket\ benefit\ up\ to\ \$4500|bmx\ ticket\ benefits\ up\ to\ \$4500|bmx\ ticket\ benefit\ \$825|bmx\ ticket\ benefits\ \$825|bmx\ ticket\ benefit\ \$875|bmx\ ticket\ benefits\ \$875|bmx\ ticket\ benefit\ each\ quarter|bmx\ ticket\ benefits\ each\ quarter|bmx\ ticket\ benefit\ per\ quarter|bmx\ ticket\ benefits\ per\ quarter|bmx\ ticket\ benefit\ every\ semester|bmx\ ticket\ benefits\ every\ semester|bmx\ ticket\ benefit\ each\ semester|bmx\ ticket\ benefits\ each\ semester|bmx\ ticket\ benefit\ per\ semester|bmx\ ticket\ benefits\ per\ semester|bmx\ ticket\ benefit\ every\ trimester|bmx\ ticket\ benefits\ every\ trimester|bmx\ ticket\ benefit\^|bmx\ ticket\ benefits\^|bmx\ ticket\ benefit\#|bmx\ ticket\ benefits\#|bmx\ ticket\ benefit@|bmx\ ticket\ benefits@|•bmx\ ticket\ benefit|•bmx\ ticket\ benefits|\*\ bmx\ ticket\ benefit|\*\ bmx\ ticket\ benefits|>\ bmx\ ticket\ benefit|>\ bmx\ ticket\ benefits|—\ bmx\ ticket\ benefit|—\ bmx\ ticket\ benefits|–\ bmx\ ticket\ benefit|–\ bmx\ ticket\ benefits|enjoy\ bmx\ ticket\ benefit|enjoy\ bmx\ ticket\ benefits|enjoy\ bmx\ ticket\ benefit\ program|enjoy\ bmx\ ticket\ benefits\ program|get\ bmx\ ticket\ benefit|get\ bmx\ ticket\ benefits|get\ bmx\ ticket\ benefit\ program|get\ bmx\ ticket\ benefits\ program|receive\ bmx\ ticket\ benefit|receive\ bmx\ ticket\ benefits|receive\ bmx\ ticket\ benefit\ program|receive\ bmx\ ticket\ benefits\ program|offering\ bmx\ ticket\ benefit|offering\ bmx\ ticket\ benefits|offering\ bmx\ ticket\ benefit\ program|offering\ bmx\ ticket\ benefits\ program|providing\ bmx\ ticket\ benefit|providing\ bmx\ ticket\ benefits|providing\ bmx\ ticket\ benefit\ program|providing\ bmx\ ticket\ benefits\ program|featuring\ bmx\ ticket\ benefit|featuring\ bmx\ ticket\ benefits|featuring\ bmx\ ticket\ benefit\ program|featuring\ bmx\ ticket\ benefits\ program|bmx\ ticket\ benefit\ \&\ rewards|bmx\ ticket\ benefits\ \&\ rewards|bmx\ ticket\ benefit\ \+\ rewards|bmx\ ticket\ benefits\ \+\ rewards|bmx\ ticket\ benefit\ \&\ savings|bmx\ ticket\ benefits\ \&\ savings|bmx\ ticket\ benefit\ \+\ savings|bmx\ ticket\ benefits\ \+\ savings|bmx\ ticket\ benefit\ \&\ discounts|bmx\ ticket\ benefits\ \&\ discounts|bmx\ ticket\ benefit\ \+\ discounts|bmx\ ticket\ benefits\ \+\ discounts|‹bmx\ ticket\ benefit›|‹bmx\ ticket\ benefits›|„bmx\ ticket\ benefit“|„bmx\ ticket\ benefits“|〈bmx\ ticket\ benefit〉|〈bmx\ ticket\ benefits〉|​bmx\ ticket\ benefit|​bmx\ ticket\ benefits|bmx\ ticket\ benefit​|bmx\ ticket\ benefits​|⁠bmx\ ticket\ benefit|⁠bmx\ ticket\ benefits|bmx\ ticket\ benefit⁠|bmx\ ticket\ benefits⁠|﻿bmx\ ticket\ benefit|﻿bmx\ ticket\ benefits|bmx\ ticket\ benefit﻿|bmx\ ticket\ benefits﻿|great\ bmx\ ticket\ benefit|great\ bmx\ ticket\ benefits|great\ bmx\ ticket\ benefit\ program|discounted\ bmx\ ticket\ benefit|discounted\ bmx\ ticket\ benefits|discounted\ bmx\ ticket\ benefit\ program|employer\-paid\ bmx\ ticket\ benefit|employer\-paid\ bmx\ ticket\ benefits|employer\-paid\ bmx\ ticket\ benefit\ program|company\-paid\ bmx\ ticket\ benefit|company\-paid\ bmx\ ticket\ benefits|company\-paid\ bmx\ ticket\ benefit\ program|exclusive\ bmx\ ticket\ benefit|exclusive\ bmx\ ticket\ benefits|exclusive\ bmx\ ticket\ benefit\ program|premium\ bmx\ ticket\ benefit|premium\ bmx\ ticket\ benefits|premium\ bmx\ ticket\ benefit\ program|bmx\ ticket\ benefit\ after\ probation|bmx\ ticket\ benefits\ after\ probation|bmx\ ticket\ benefit\ for\ part\-time\ employees|bmx\ ticket\ benefits\ for\ part\-time\ employees|bmx\ ticket\ benefit\ for\ full\-time\ employees|bmx\ ticket\ benefits\ for\ full\-time\ employees|bmx\ ticket\ benefit\?\?|bmx\ ticket\ benefits\?\?|bmx\ ticket\ benefits!\?|bmx\ ticket\ benefit\ for\ customers|bmx\ ticket\ benefits\ for\ customers|bmx\ ticket\ benefit\ for\ clients|bmx\ ticket\ benefits\ for\ clients|bmx\ ticket\ benefits\ for\ members|bmx\ ticket\ benefit\ for\ subscribers|bmx\ ticket\ benefits\ for\ subscribers|bmx\ ticket\ benefit\ for\ patrons|bmx\ ticket\ benefits\ for\ patrons|bmx\ ticket\ benefit\ for\ shoppers|bmx\ ticket\ benefits\ for\ shoppers|bmx\ ticket\ benefit\ for\ buyers|bmx\ ticket\ benefits\ for\ buyers|bmx\ ticket\ benefit\ for\ users|bmx\ ticket\ benefits\ for\ users|bmx\ ticket\ benefit\ studio|bmx\ ticket\ benefits\ studio|bmx\ ticket\ benefit\ gymnasium|bmx\ ticket\ benefits\ gymnasium|bmx\ ticket\ benefit\ courtyard|bmx\ ticket\ benefits\ courtyard|bmx\ ticket\ benefit\ garden|bmx\ ticket\ benefits\ garden|bmx\ ticket\ benefit\ rooftop|bmx\ ticket\ benefits\ rooftop|bmx\ ticket\ benefit\ clubhouse|bmx\ ticket\ benefits\ clubhouse|bmx\ ticket\ benefit\ lodge|bmx\ ticket\ benefits\ lodge|bmx\ ticket\ benefit\ resort|bmx\ ticket\ benefits\ resort|bmx\ ticket\ benefit\ \$5000|bmx\ ticket\ benefits\ \$5000|bmx\ ticket\ benefit\ worth\ \$5000|bmx\ ticket\ benefits\ worth\ \$5000|bmx\ ticket\ benefit\ up\ to\ \$5000|bmx\ ticket\ benefits\ up\ to\ \$5000|bmx\ ticket\ benefit\ \$925|bmx\ ticket\ benefits\ \$925|bmx\ ticket\ benefit\ \$975|bmx\ ticket\ benefits\ \$975|bmx\ ticket\ benefit\ per\ annum|bmx\ ticket\ benefits\ per\ annum|bmx\ ticket\ benefit\ each\ trimester|bmx\ ticket\ benefits\ each\ trimester|bmx\ ticket\ benefit\ per\ trimester|bmx\ ticket\ benefits\ per\ trimester|bmx\ ticket\ benefit\ every\ academic\ year|bmx\ ticket\ benefits\ every\ academic\ year|bmx\ ticket\ benefit\ each\ academic\ year|bmx\ ticket\ benefits\ each\ academic\ year|claim\ bmx\ ticket\ benefit|claim\ bmx\ ticket\ benefits|redeem\ bmx\ ticket\ benefit|redeem\ bmx\ ticket\ benefits|unlock\ bmx\ ticket\ benefit|unlock\ bmx\ ticket\ benefits|access\ bmx\ ticket\ benefit|access\ bmx\ ticket\ benefits|explore\ bmx\ ticket\ benefit|explore\ bmx\ ticket\ benefits|discover\ bmx\ ticket\ benefit|discover\ bmx\ ticket\ benefits|bmx\ ticket\ benefit\ \&\ bonuses|bmx\ ticket\ benefits\ \&\ bonuses|bmx\ ticket\ benefit\ \+\ bonuses|bmx\ ticket\ benefits\ \+\ bonuses|bmx\ ticket\ benefit\ \&\ offers|bmx\ ticket\ benefits\ \&\ offers|bmx\ ticket\ benefit\ \+\ offers|bmx\ ticket\ benefits\ \+\ offers|bmx\ ticket\ benefit\ \&\ deals|bmx\ ticket\ benefits\ \&\ deals|bmx\ ticket\ benefit\ \+\ deals|bmx\ ticket\ benefits\ \+\ deals|《bmx\ ticket\ benefit》|《bmx\ ticket\ benefits》|「bmx\ ticket\ benefit」|「bmx\ ticket\ benefits」|【bmx\ ticket\ benefit】|【bmx\ ticket\ benefits】|bmx\ ticket\ benefit%|bmx\ ticket\ benefits%|amazing\ bmx\ ticket\ benefit|amazing\ bmx\ ticket\ benefits|amazing\ bmx\ ticket\ benefit\ program|wonderful\ bmx\ ticket\ benefit|wonderful\ bmx\ ticket\ benefits|wonderful\ bmx\ ticket\ benefit\ program|outstanding\ bmx\ ticket\ benefit|outstanding\ bmx\ ticket\ benefits|outstanding\ bmx\ ticket\ benefit\ program|exceptional\ bmx\ ticket\ benefit|exceptional\ bmx\ ticket\ benefits|exceptional\ bmx\ ticket\ benefit\ program|special\ bmx\ ticket\ benefit|special\ bmx\ ticket\ benefits|special\ bmx\ ticket\ benefit\ program|unique\ bmx\ ticket\ benefit|unique\ bmx\ ticket\ benefits|unique\ bmx\ ticket\ benefit\ program|\$200\ bmx\ ticket\ benefit|\$200\ bmx\ ticket\ benefits|\$500\ bmx\ ticket\ benefit|\$500\ bmx\ ticket\ benefits|bmx\ ticket\ benefit\ up\ to\ \$500|bmx\ ticket\ benefits\ up\ to\ \$500|bmx\ ticket\ benefit\ on\ fridays|bmx\ ticket\ benefits\ on\ fridays|bmx\ ticket\ benefit\ on\ weekends|bmx\ ticket\ benefits\ on\ weekends|bmx\ ticket\ benefit\ every\ friday|bmx\ ticket\ benefit\ each\ friday|bmx\ ticket\ benefit\ for\ athletes|bmx\ ticket\ benefits\ for\ athletes|bmx\ ticket\ benefit\ for\ players|bmx\ ticket\ benefits\ for\ players|bmx\ ticket\ benefit\ for\ coaches|bmx\ ticket\ benefits\ for\ coaches|bmx\ ticket\ benefit\ for\ referees|bmx\ ticket\ benefits\ for\ referees|bmx\ ticket\ benefit\ for\ spectators|bmx\ ticket\ benefits\ for\ spectators|bmx\ ticket\ benefit\ for\ fans|bmx\ ticket\ benefits\ for\ fans|bmx\ ticket\ benefit\ for\ supporters|bmx\ ticket\ benefits\ for\ supporters|bmx\ ticket\ benefit\ field|bmx\ ticket\ benefits\ field|bmx\ ticket\ benefit\ court|bmx\ ticket\ benefits\ court|bmx\ ticket\ benefit\ pitch|bmx\ ticket\ benefits\ pitch|bmx\ ticket\ benefit\ rink|bmx\ ticket\ benefits\ rink|bmx\ ticket\ benefit\ pool|bmx\ ticket\ benefits\ pool|bmx\ ticket\ benefit\ track|bmx\ ticket\ benefits\ track|bmx\ ticket\ benefit\ trail|bmx\ ticket\ benefits\ trail|bmx\ ticket\ benefit\ beach|bmx\ ticket\ benefits\ beach|bmx\ ticket\ benefit\ \$5500|bmx\ ticket\ benefits\ \$5500|bmx\ ticket\ benefit\ worth\ \$5500|bmx\ ticket\ benefits\ worth\ \$5500|bmx\ ticket\ benefit\ up\ to\ \$5500|bmx\ ticket\ benefits\ up\ to\ \$5500|bmx\ ticket\ benefit\ \$1025|bmx\ ticket\ benefits\ \$1025|bmx\ ticket\ benefit\ \$1075|bmx\ ticket\ benefits\ \$1075|bmx\ ticket\ benefit\ each\ season|bmx\ ticket\ benefits\ each\ season|bmx\ ticket\ benefit\ per\ season|bmx\ ticket\ benefits\ per\ season|bmx\ ticket\ benefit\ every\ term|bmx\ ticket\ benefits\ every\ term|bmx\ ticket\ benefit\ each\ term|bmx\ ticket\ benefits\ each\ term|bmx\ ticket\ benefit\ per\ term|bmx\ ticket\ benefits\ per\ term|join\ bmx\ ticket\ benefit|join\ bmx\ ticket\ benefits|try\ bmx\ ticket\ benefit|try\ bmx\ ticket\ benefits|book\ bmx\ ticket\ benefit|book\ bmx\ ticket\ benefits|reserve\ bmx\ ticket\ benefit|reserve\ bmx\ ticket\ benefits|schedule\ bmx\ ticket\ benefit|schedule\ bmx\ ticket\ benefits|attend\ bmx\ ticket\ benefit|attend\ bmx\ ticket\ benefits|bmx\ ticket\ benefit\ \&\ prizes|bmx\ ticket\ benefits\ \&\ prizes|bmx\ ticket\ benefit\ \+\ prizes|bmx\ ticket\ benefits\ \+\ prizes|bmx\ ticket\ benefit\ \&\ gifts|bmx\ ticket\ benefits\ \&\ gifts|bmx\ ticket\ benefit\ \+\ gifts|bmx\ ticket\ benefits\ \+\ gifts|bmx\ ticket\ benefit\ \&\ treats|bmx\ ticket\ benefits\ \&\ treats|bmx\ ticket\ benefit\ \+\ treats|bmx\ ticket\ benefits\ \+\ treats|〔bmx\ ticket\ benefit〕|〔bmx\ ticket\ benefits〕|『bmx\ ticket\ benefit』|『bmx\ ticket\ benefits』|bmx\ ticket\ benefit_|bmx\ ticket\ benefits_|bmx\ ticket\ benefit>|bmx\ ticket\ benefits>|our\ weekly\ bmx\ ticket\ benefit|our\ weekly\ bmx\ ticket\ benefits|our\ monthly\ bmx\ ticket\ benefit|our\ monthly\ bmx\ ticket\ benefits|bmx\ ticket\ benefits\ of\ \$75|weekly\ bmx\ ticket\ benefits\ package|bmx\ ticket\ benefit\ for\ casual\ staff|bmx\ ticket\ benefits\ for\ casual\ staff|bmx\ ticket\ benefit\ for\ agency\ staff|bmx\ ticket\ benefits\ for\ agency\ staff|bmx\ ticket\ benefit\ for\ associates|bmx\ ticket\ benefits\ for\ associates|bmx\ ticket\ benefit\ for\ consultants|bmx\ ticket\ benefits\ for\ consultants|bmx\ ticket\ benefit\ for\ bar\ staff|bmx\ ticket\ benefits\ for\ bar\ staff|bmx\ ticket\ benefit\ for\ leadership|bmx\ ticket\ benefits\ for\ leadership|bmx\ ticket\ benefit\ for\ supervisors|bmx\ ticket\ benefits\ for\ supervisors|bmx\ ticket\ benefit\ of\ 200\ dollars|bmx\ ticket\ benefits\ of\ 200\ dollars|bmx\ ticket\ benefit\ for\ employees\ only|bmx\ ticket\ benefits\ for\ employees\ only|bmx\ ticket\ benefit\ up\ to\ \$50|bmx\ ticket\ benefits\ up\ to\ \$50|bmx\ ticket\ benefit\ \$50|bmx\ ticket\ benefits\ \$50|bmx\ ticket\ benefit\ \-\ free|bmx\ ticket\ benefits\ \-\ free|bmx\ ticket\ benefit\ starting\ now|bmx\ ticket\ benefits\ starting\ now|unlimited\ bmx\ ticket\ benefit|unlimited\ bmx\ ticket\ benefits|unlimited\ bmx\ ticket\ benefit\ program|full\ bmx\ ticket\ benefit|full\ bmx\ ticket\ benefits|full\ bmx\ ticket\ benefit\ program|comprehensive\ bmx\ ticket\ benefit|comprehensive\ bmx\ ticket\ benefits|comprehensive\ bmx\ ticket\ benefit\ program|onsite\ bmx\ ticket\ benefit|onsite\ bmx\ ticket\ benefits|onsite\ bmx\ ticket\ benefit\ program|on\-site\ bmx\ ticket\ benefit|on\-site\ bmx\ ticket\ benefits|on\-site\ bmx\ ticket\ benefit\ program|bmx\ ticket\ benefit\ programme|bmx\ ticket\ benefits\ programme|bmx\ ticket\ benefit\ programmes|bmx\ ticket\ benefit\ \(annual\)|bmx\ ticket\ benefits\ \(annual\)|bmx\ ticket\ benefit\ covered|bmx\ ticket\ benefits\ covered|bmx\ ticket\ benefit\ upon\ joining|bmx\ ticket\ benefits\ upon\ joining|bmx\ ticket\ benefit\ on\ joining|bmx\ ticket\ benefit\ when\ you\ join|bmx\ ticket\ benefit\ program:|bmx\ ticket\ benefit\ program\?|bmx\ ticket\ benefits\ program:|\*\*bmx\ ticket\ benefit\ program\*\*|\*bmx\ ticket\ benefit\ program\*|bmx\ ticket\ benefit\ deals|bmx\ ticket\ benefit\ offers|bmx\ ticket\ benefits\ deals|bmx\ ticket\ benefits\ offers|bmx\ ticket\ benefit\ included\?|bmx\ ticket\ benefits\ included\?|bmx\ ticket\ benefit\ guaranteed|bmx\ ticket\ benefits\ guaranteed|bmx\ ticket\ benefit\ on\ us|bmx\ ticket\ benefits\ on\ us|bmx\ ticket\ benefit\ too|bmx\ ticket\ benefits\ too|bmx\ ticket\ benefit\ in\ pay|bmx\ ticket\ benefits\ in\ pay|bmx\ ticket\ benefit\ \(level\ 2\)|bmx\ ticket\ benefits\ \(level\ 2\)|bmx\ ticket\ benefit\ level\ 2|bmx\ ticket\ benefits\ level\ 2|bmx\ ticket\ benefit\ \(level\ 3\)|bmx\ ticket\ benefit\ level\ 3|bmx\ ticket\ benefit\ \(optional\)|bmx\ ticket\ benefits\ \(optional\)|bmx\ ticket\ benefit\ \(voluntary\)|bmx\ ticket\ benefits\ \(voluntary\)|bmx\ ticket\ benefit\ \(elective\)|bmx\ ticket\ benefits\ \(elective\)|bmx\ ticket\ benefit\ \(extra\)|bmx\ ticket\ benefits\ \(extra\)|bmx\ ticket\ benefit\ \(bonus\)|bmx\ ticket\ benefits\ \(bonus\)|bmx\ ticket\ benefit\ \(additional\)|bmx\ ticket\ benefits\ \(additional\)|bmx\ ticket\ benefit\ \(available\)|bmx\ ticket\ benefits\ \(available\)|bmx\ ticket\ benefit\ \(offered\)|bmx\ ticket\ benefits\ \(offered\)|bmx\ ticket\ benefit\ \(provided\)|bmx\ ticket\ benefits\ \(provided\)|bmx\ ticket\ benefit\ \(complimentary\)|bmx\ ticket\ benefits\ \(complimentary\)|bmx\ ticket\ benefit\ \(free\ of\ charge\)|bmx\ ticket\ benefits\ \(free\ of\ charge\)|bmx\ ticket\ benefit\ \(at\ no\ cost\)|bmx\ ticket\ benefits\ \(at\ no\ cost\)|bmx\ ticket\ benefit\ \(where\ applicable\)|bmx\ ticket\ benefits\ \(where\ applicable\)|bmx\ ticket\ benefit\ \(subject\ to\ availability\)|bmx\ ticket\ benefits\ \(subject\ to\ availability\)|bmx\ ticket\ benefit\ \(terms\ apply\)|bmx\ ticket\ benefits\ \(terms\ apply\)|bmx\ ticket\ benefit\ optional|bmx\ ticket\ benefits\ optional|optional\ bmx\ ticket\ benefit|optional\ bmx\ ticket\ benefits|bmx\ ticket\ optional\ benefit|bmx\ ticket\ optional\ benefits|bmx\ ticket\ benefit\ as\ an\ extra|bmx\ ticket\ benefits\ as\ an\ extra|bmx\ ticket\ benefit\ as\ a\ bonus|bmx\ ticket\ benefits\ as\ a\ bonus|bmx\ ticket\ benefit\ where\ applicable|bmx\ ticket\ benefits\ where\ applicable|bmx\ ticket\ benefit\ subject\ to\ availability|bmx\ ticket\ benefits\ subject\ to\ availability|bmx\ ticket\ benefit\ terms\ apply|bmx\ ticket\ benefits\ terms\ apply|bmx\ ticket\ benefit\ at\ no\ extra\ cost|bmx\ ticket\ benefits\ at\ no\ extra\ cost|bmx\ ticket\ benefit\ free\ of\ charge|bmx\ ticket\ benefits\ free\ of\ charge|bmx\ ticket\ benefit\ at\ no\ charge|bmx\ ticket\ benefits\ at\ no\ charge|bmx\ ticket\ benefit\ as\ part\ of\ compensation|bmx\ ticket\ benefits\ as\ part\ of\ compensation|bmx\ ticket\ benefit\ available\ now|bmx\ ticket\ benefits\ available\ now|bmx\ ticket\ benefit\ to\ employees|bmx\ ticket\ benefits\ to\ employees|bmx\ ticket\ benefit\ offering|bmx\ ticket\ benefits\ offering|bmx\ ticket\ benefit\ as\ well|bmx\ ticket\ benefits\ as\ well|bmx\ ticket\ benefit\ daily|bmx\ ticket\ benefits\ daily|bmx\ ticket\ benefit\ at\ work|bmx\ ticket\ benefits\ at\ work|bmx\ ticket\ benefit\ on\ site|bmx\ ticket\ benefits\ on\ site|bmx\ ticket\ benefit\ program\ at\ work|bmx\ ticket\ benefit\ program\ on\ site|bmx\ ticket\ benefit—included|bmx\ ticket\ benefits—included|bmx\ ticket\ benefit\ \&\ program|bmx\ ticket\ benefits\ \&\ program|bmx\ ticket\ benefit\ \(no\ cost\)|bmx\ ticket\ benefits\ \(no\ cost\)|bmx\ ticket\ benefit\ for\ the\ season|bmx\ ticket\ benefits\ for\ the\ season|bmx\ ticket\ benefit\ annual|bmx\ ticket\ benefits\ annual|eligible\ for\ bmx\ ticket\ benefit|eligible\ for\ bmx\ ticket\ benefits|bmx\ ticket\ benefit\ eligible|bmx\ ticket\ benefits\ eligible|free\ bmx\ ticket\ benefit\ \(optional\)|free\ bmx\ ticket\ benefits\ \(optional\)|bmx\ ticket\ benefit\ \(perk\)|bmx\ ticket\ benefits\ \(perk\)|bmx\ ticket\ benefit\ \(yearly\)|bmx\ ticket\ benefits\ \(yearly\)|bmx\ ticket\ benefit\ \(seasonal\)|bmx\ ticket\ benefits\ \(seasonal\)|bmx\ ticket\ benefit\ \(unlimited\)|bmx\ ticket\ benefits\ \(unlimited\)|bmx\ ticket\ benefit\ \(for\ all\)|bmx\ ticket\ benefits\ \(for\ all\)|bmx\ ticket\ benefit\ \(season\)|bmx\ ticket\ benefits\ \(season\)|bmx\ ticket\ benefit\ for\ cousin|bmx\ ticket\ benefits\ for\ cousin|bmx\ ticket\ benefit\ for\ son|bmx\ ticket\ benefits\ for\ son|bmx\ ticket\ benefit\ for\ daughter|bmx\ ticket\ benefits\ for\ daughter|bmx\ ticket\ benefit\ for\ brother|bmx\ ticket\ benefits\ for\ brother|bmx\ ticket\ benefit\ for\ sister|bmx\ ticket\ benefits\ for\ sister|bmx\ ticket\ benefit\ for\ husband|bmx\ ticket\ benefits\ for\ husband|bmx\ ticket\ benefit\ for\ wife|bmx\ ticket\ benefits\ for\ wife|bmx\ ticket\ benefit\ for\ niece|bmx\ ticket\ benefits\ for\ niece|bmx\ ticket\ benefit\ for\ nephew|bmx\ ticket\ benefits\ for\ nephew|bmx\ ticket\ benefit\ for\ uncle|bmx\ ticket\ benefits\ for\ uncle|bmx\ ticket\ benefit\ for\ aunt|bmx\ ticket\ benefits\ for\ aunt|bmx\ ticket\ benefit\ for\ grandchild|bmx\ ticket\ benefits\ for\ grandchild|bmx\ ticket\ benefit\ for\ sibling|bmx\ ticket\ benefits\ for\ sibling|bmx\ ticket\ benefit\ for\ parent|bmx\ ticket\ benefits\ for\ parent|bmx\ ticket\ benefit\ for\ mother|bmx\ ticket\ benefits\ for\ mother|bmx\ ticket\ benefit\ for\ father|bmx\ ticket\ benefits\ for\ father|bmx\ ticket\ benefit\ for\ child|bmx\ ticket\ benefits\ for\ child|bmx\ ticket\ benefit\ for\ spouse|bmx\ ticket\ benefits\ for\ spouse|bmx\ ticket\ benefit\ for\ partner|bmx\ ticket\ benefits\ for\ partner|bmx\ ticket\ benefit\ for\ dependent|bmx\ ticket\ benefits\ for\ dependent|bmx\ ticket\ benefit\ for\ retiree|bmx\ ticket\ benefits\ for\ retiree|bmx\ ticket\ benefit\ for\ veteran|bmx\ ticket\ benefits\ for\ veteran|bmx\ ticket\ benefit\ for\ senior|bmx\ ticket\ benefits\ for\ senior|bmx\ ticket\ benefit\ for\ grandparent|bmx\ ticket\ benefits\ for\ grandparent|bmx\ ticket\ benefit\ for\ toddler|bmx\ ticket\ benefits\ for\ toddler|bmx\ ticket\ benefit\ for\ infant|bmx\ ticket\ benefits\ for\ infant|bmx\ ticket\ benefit\ for\ baby|bmx\ ticket\ benefits\ for\ baby|bmx\ ticket\ benefit\ for\ teen|bmx\ ticket\ benefits\ for\ teen|bmx\ ticket\ benefit\ for\ teenager|bmx\ ticket\ benefits\ for\ teenager|bmx\ ticket\ benefit\ for\ adult|bmx\ ticket\ benefits\ for\ adult|bmx\ ticket\ benefit\ for\ woman|bmx\ ticket\ benefits\ for\ woman|bmx\ ticket\ benefit\ for\ man|bmx\ ticket\ benefits\ for\ man|bmx\ ticket\ benefit\ for\ girl|bmx\ ticket\ benefits\ for\ girl|bmx\ ticket\ benefit\ for\ boy|bmx\ ticket\ benefits\ for\ boy|bmx\ ticket\ benefit\ for\ your\ family|bmx\ ticket\ benefits\ for\ your\ family|bmx\ ticket\ benefit\ for\ family|bmx\ ticket\ benefits\ for\ family|bmx\ ticket\ benefit\ for\ your\ friends|bmx\ ticket\ benefits\ for\ your\ friends|bmx\ ticket\ benefit\ program\ included|bmx\ ticket\ benefits\ program\ included|bmx\ ticket\ benefit\ package\ included|bmx\ ticket\ benefits\ package\ included|bmx\ ticket\ benefit\ plan\ included|bmx\ ticket\ benefits\ plan\ included|bmx\ ticket\ benefit\ for\ coworkers|bmx\ ticket\ benefits\ for\ coworkers|bmx\ ticket\ benefit\ for\ co\-workers|bmx\ ticket\ benefits\ for\ co\-workers|bmx\ ticket\ benefit\ for\ coworker|bmx\ ticket\ benefits\ for\ coworker|bmx\ ticket\ benefit\ tomorrow|bmx\ ticket\ benefits\ tomorrow|bmx\ ticket\ benefit\ forever|bmx\ ticket\ benefits\ forever|bmx\ ticket\ benefit\ plus|bmx\ ticket\ benefits\ plus|bmx\ ticket\ benefit\ tonight|bmx\ ticket\ benefits\ tonight|bmx\ ticket\ benefit\ always|bmx\ ticket\ benefits\ always|bmx\ ticket\ benefit\ gym|bmx\ ticket\ benefits\ gym|bmx\ ticket\ benefit\ \(gym\)|bmx\ ticket\ benefits\ \(gym\)|bmx\ ticket\ benefit\ for\ friend|bmx\ ticket\ benefits\ for\ friend|bmx\ ticket\ benefit\ for\ friends|bmx\ ticket\ benefits\ for\ friends|bmx\ ticket\ benefit\ for\ grandma|bmx\ ticket\ benefits\ for\ grandma|bmx\ ticket\ benefit\ for\ grandpa|bmx\ ticket\ benefits\ for\ grandpa|bmx\ ticket\ benefit\ for\ roommate|bmx\ ticket\ benefits\ for\ roommate|bmx\ ticket\ benefit\ for\ boyfriend|bmx\ ticket\ benefits\ for\ boyfriend|bmx\ ticket\ benefit\ for\ girlfriend|bmx\ ticket\ benefits\ for\ girlfriend|bmx\ ticket\ benefit\ of\ \$650|bmx\ ticket\ benefits\ of\ \$650|bmx\ ticket\ benefit\ worth\ \$650|bmx\ ticket\ benefits\ worth\ \$650|bmx\ ticket\ benefit\ up\ to\ \$650|bmx\ ticket\ benefits\ up\ to\ \$650|bmx\ ticket\ benefit\ \$650|bmx\ ticket\ benefits\ \$650|bmx\ ticket\ benefit\ of\ \$750|bmx\ ticket\ benefits\ of\ \$750|bmx\ ticket\ benefit\ worth\ \$750|bmx\ ticket\ benefits\ worth\ \$750|bmx\ ticket\ benefit\ up\ to\ \$750|bmx\ ticket\ benefits\ up\ to\ \$750|bmx\ ticket\ benefit\ \$750|bmx\ ticket\ benefits\ \$750|bmx\ ticket\ benefit\ of\ \$850|bmx\ ticket\ benefits\ of\ \$850|bmx\ ticket\ benefit\ worth\ \$850|bmx\ ticket\ benefits\ worth\ \$850|bmx\ ticket\ benefit\ up\ to\ \$850|bmx\ ticket\ benefits\ up\ to\ \$850|bmx\ ticket\ benefit\ \$850|bmx\ ticket\ benefits\ \$850|bmx\ ticket\ benefit\ \(pool\)|bmx\ ticket\ benefits\ \(pool\)|bmx\ ticket\ benefit\ \(court\)|bmx\ ticket\ benefits\ \(court\)|bmx\ ticket\ benefit\ \(field\)|bmx\ ticket\ benefits\ \(field\)|bmx\ ticket\ benefit\ \(track\)|bmx\ ticket\ benefits\ \(track\)|bmx\ ticket\ benefit\ \(rink\)|bmx\ ticket\ benefits\ \(rink\)|bmx\ ticket\ benefit\ \(studio\)|bmx\ ticket\ benefits\ \(studio\)|bmx\ ticket\ benefit"|bmx\ ticket\ benefits"|bmx\ ticket\ benefit'|bmx\ ticket\ benefits'|bmx\ ticket\ benefit\]|bmx\ ticket\ benefits\]|bmx\ ticket\ benefit\}|bmx\ ticket\ benefits\}|bmx\ ticket\ benefit”|bmx\ ticket\ benefits”|bmx\ ticket\ benefit’|bmx\ ticket\ benefits’|bmx\ ticket\ benefit»|bmx\ ticket\ benefits»|employer\ bmx\ ticket\ benefit|employer\ bmx\ ticket\ benefits|bmx\ ticket\ benefit\ paid|bmx\ ticket\ benefits\ paid|bmx\ ticket\ benefit\ quarterly|bmx\ ticket\ benefits\ quarterly|bmx\ ticket\ benefit\ 2x\ a\ month|bmx\ ticket\ benefits\ 2x\ a\ month|bmx\ ticket\ benefit\ 2x\ per\ month|bmx\ ticket\ benefits\ 2x\ per\ month|bmx\ ticket\ benefit\ 2x\ monthly|bmx\ ticket\ benefits\ 2x\ monthly|\-\ bmx\ ticket\ benefit|\-\ bmx\ ticket\ benefits|•\ bmx\ ticket\ benefit|•\ bmx\ ticket\ benefits|·\ bmx\ ticket\ benefit|·\ bmx\ ticket\ benefits|bmx\ ticket\ benefit\ —|bmx\ ticket\ benefits\ —|bmx\ ticket\ benefit\ •|bmx\ ticket\ benefits\ •|bmx\ ticket\ benefit\ \(sauna\)|bmx\ ticket\ benefits\ \(sauna\)|bmx\ ticket\ benefit\ \(spa\)|bmx\ ticket\ benefits\ \(spa\)|bmx\ ticket\ benefit\ sauna|bmx\ ticket\ benefits\ sauna|bmx\ ticket\ benefit\ spa|bmx\ ticket\ benefits\ spa|bmx\ ticket\ benefit\ for\ pets|bmx\ ticket\ benefits\ for\ pets|bmx\ ticket\ benefit\ for\ pet|bmx\ ticket\ benefits\ for\ pet|bmx\ ticket\ benefit\ plus\ perks|bmx\ ticket\ benefits\ plus\ perks|bmx\ ticket\ benefit\ plus\ benefits|bmx\ ticket\ benefits\ plus\ benefits|bmx\ ticket\ benefit\ plus\ extras|bmx\ ticket\ benefits\ plus\ extras|bmx\ ticket\ benefit\ plus\ rewards|bmx\ ticket\ benefits\ plus\ rewards|bmx\ ticket\ benefit\ plus\ bonuses|bmx\ ticket\ benefits\ plus\ bonuses|bmx\ ticket\ benefit\ of\ \$450|bmx\ ticket\ benefits\ of\ \$450|bmx\ ticket\ benefit\ worth\ \$450|bmx\ ticket\ benefits\ worth\ \$450|bmx\ ticket\ benefit\ up\ to\ \$450|bmx\ ticket\ benefits\ up\ to\ \$450|bmx\ ticket\ benefit\ \$450|bmx\ ticket\ benefits\ \$450|bmx\ ticket\ benefit\ of\ \$550|bmx\ ticket\ benefits\ of\ \$550|bmx\ ticket\ benefit\ worth\ \$550|bmx\ ticket\ benefits\ worth\ \$550|bmx\ ticket\ benefit\ up\ to\ \$550|bmx\ ticket\ benefits\ up\ to\ \$550|bmx\ ticket\ benefit\ \$550|bmx\ ticket\ benefits\ \$550|bmx\ ticket\ benefit\ of\ \$350|bmx\ ticket\ benefits\ of\ \$350|bmx\ ticket\ benefit\ worth\ \$350|bmx\ ticket\ benefits\ worth\ \$350|bmx\ ticket\ benefit\ up\ to\ \$350|bmx\ ticket\ benefits\ up\ to\ \$350|bmx\ ticket\ benefit\ \$350|bmx\ ticket\ benefits\ \$350|\$350\ bmx\ ticket\ benefit|\$350\ bmx\ ticket\ benefits|up\ to\ \$350\ bmx\ ticket\ benefit|up\ to\ \$350\ bmx\ ticket\ benefits|bmx\ ticket\ benefit\ of\ \$1050|bmx\ ticket\ benefits\ of\ \$1050|bmx\ ticket\ benefit\ worth\ \$1050|bmx\ ticket\ benefits\ worth\ \$1050|bmx\ ticket\ benefit\ up\ to\ \$1050|bmx\ ticket\ benefits\ up\ to\ \$1050|bmx\ ticket\ benefit\ \$1050|bmx\ ticket\ benefits\ \$1050|\$1050\ bmx\ ticket\ benefit|\$1050\ bmx\ ticket\ benefits|up\ to\ \$1050\ bmx\ ticket\ benefit|up\ to\ \$1050\ bmx\ ticket\ benefits|bmx\ ticket\ benefit\ for\ dogs|bmx\ ticket\ benefits\ for\ dogs|bmx\ ticket\ benefit\ for\ cats|bmx\ ticket\ benefits\ for\ cats|bmx\ ticket\ benefit\ for\ pet\ owners|bmx\ ticket\ benefits\ for\ pet\ owners|bmx\ ticket\ benefit\ \(dogs\)|bmx\ ticket\ benefits\ \(dogs\)|bmx\ ticket\ benefit\ \(cats\)|bmx\ ticket\ benefits\ \(cats\)|bmx\ ticket\ benefit\ 3x\ a\ month|bmx\ ticket\ benefits\ 3x\ a\ month|bmx\ ticket\ benefit\ 3x\ per\ month|bmx\ ticket\ benefits\ 3x\ per\ month|bmx\ ticket\ benefit\ 3x\ monthly|bmx\ ticket\ benefits\ 3x\ monthly|bmx\ ticket\ benefit\ twice\ per\ month|bmx\ ticket\ benefits\ twice\ per\ month|bmx\ ticket\ benefit\ once\ per\ month|bmx\ ticket\ benefits\ once\ per\ month|bmx\ ticket\ benefit\ for\ teams|bmx\ ticket\ benefits\ for\ teams|bmx\ ticket\ benefit\ for\ the\ teams|bmx\ ticket\ benefits\ for\ the\ teams|bmx\ ticket\ benefit\ payment|bmx\ ticket\ benefits\ payment|bmx\ ticket\ benefit\ payments|bmx\ ticket\ benefits\ payments|bmx\ ticket\ benefit\ contribution|bmx\ ticket\ benefits\ contribution|bmx\ ticket\ benefit\ contributions|bmx\ ticket\ benefits\ contributions|bmx\ ticket\ benefit\ program\ \$400|bmx\ ticket\ benefits\ program\ \$400|bmx\ ticket\ benefit\ package\ \$400|bmx\ ticket\ benefits\ package\ \$400|bmx\ ticket\ benefit\ plan\ \$400|bmx\ ticket\ benefits\ plan\ \$400|bmx\ ticket\ benefit\ program\ worth\ \$400|bmx\ ticket\ benefits\ program\ worth\ \$400|bmx\ ticket\ benefit\ package\ worth\ \$400|bmx\ ticket\ benefits\ package\ worth\ \$400|free\ bmx\ ticket\ benefit\ \$400|free\ bmx\ ticket\ benefits\ \$400|bmx\ ticket\ benefit\ for\ staff\?|bmx\ ticket\ benefits\ for\ staff\?|bmx\ ticket\ benefit\ for\ employees\?|bmx\ ticket\ benefits\ for\ employees\?|bmx\ ticket\ benefit\ for\ staff:|bmx\ ticket\ benefits\ for\ staff:|bmx\ ticket\ benefit\ for\ employees:|bmx\ ticket\ benefits\ for\ employees:|bmx\ ticket\ benefit\ for\ team\?|bmx\ ticket\ benefits\ for\ team\?|bmx\ ticket\ benefit\ for\ teams\?|bmx\ ticket\ benefits\ for\ teams\?|bmx\ ticket\ benefits\ for\ directors|bmx\ ticket\ benefits\ on\ joining|the\ bmx\ ticket\ benefits\ for\ employees|bmx\ ticket\ benefits\ package\ provided|bmx\ ticket\ benefits\ for\ gig\ workers|bmx\ ticket\ benefits\ worth\ \$200|bmx\ ticket\ benefits\ program\ on\ site|bmx\ ticket\ benefit\ \$250|bmx\ ticket\ benefit\ for\ ferrets|bmx\ ticket\ benefits\ for\ ferrets|bmx\ ticket\ benefit\ administration|bmx\ ticket\ benefits\ administration|bmx\ ticket\ benefit\ provided\ monthly|bmx\ ticket\ benefits\ provided\ monthly|bmx\ ticket\ benefits\ for\ nurses|bmx\ ticket\ benefits\ for\ drivers|bmx\ ticket\ benefit\ for\ all\ nurses|bmx\ ticket\ benefits\ for\ all\ nurses|bmx\ ticket\ benefit\ of\ \$12345|bmx\ ticket\ benefits\ of\ \$12345|bmx\ ticket\ benefit\ worth\ \$12345|bmx\ ticket\ benefits\ worth\ \$12345|bmx\ ticket\ benefit\ up\ to\ \$12345|bmx\ ticket\ benefits\ up\ to\ \$12345|bmx\ ticket\ benefit\ \$12345|bmx\ ticket\ benefits\ \$12345|\$12345\ bmx\ ticket\ benefit|\$12345\ bmx\ ticket\ benefits|up\ to\ \$12345\ bmx\ ticket\ benefit|up\ to\ \$12345\ bmx\ ticket\ benefits|a\ bmx\-ticket\-benefits|a\ bmx\-ticket\-benefit\ program|a\ bmx\-ticket\-benefits\ program|a\ bmx\-ticket\-benefit\ plan|a\ bmx\-ticket\-benefits\ plan|a\ bmx\-ticket\-benefit\ package|a\ bmx\-ticket\-benefits\ package|the\ bmx\-ticket\-benefit\ program|the\ bmx\-ticket\-benefits\ program|the\ bmx\-ticket\-benefit\ plan|the\ bmx\-ticket\-benefits\ plan|the\ bmx\-ticket\-benefit\ package|the\ bmx\-ticket\-benefits\ package|complimentary\ bmx\ ticket\ benefit\ for\ volunteers|complimentary\ bmx\ ticket\ benefits\ for\ volunteers|complimentary\ bmx\ ticket\ benefit\ for\ dependents|complimentary\ bmx\ ticket\ benefits\ for\ dependents|complimentary\ bmx\ ticket\ benefit\ for\ staff|complimentary\ bmx\ ticket\ benefits\ for\ staff|complimentary\ bmx\ ticket\ benefit\ for\ employees|complimentary\ bmx\ ticket\ benefits\ for\ employees|complimentary\ bmx\-ticket\-benefit|complimentary\ bmx\-ticket\-benefits|yearly\ bmx\ ticket\ benefit\ for\ volunteers|yearly\ bmx\ ticket\ benefits\ for\ volunteers|yearly\ bmx\ ticket\ benefit\ for\ dependents|yearly\ bmx\ ticket\ benefits\ for\ dependents|yearly\ bmx\ ticket\ benefit\ for\ staff|yearly\ bmx\ ticket\ benefits\ for\ staff|yearly\ bmx\ ticket\ benefit\ for\ employees|yearly\ bmx\ ticket\ benefits\ for\ employees|yearly\ bmx\-ticket\-benefit|yearly\ bmx\-ticket\-benefits|bmx\ ticket\ benefit\ for\ all\ volunteers|bmx\ ticket\ benefits\ for\ all\ volunteers|bmx\ ticket\ benefit\ for\ all\ dependents|bmx\ ticket\ benefits\ for\ all\ dependents|bmx\ ticket\ benefit\ program\ for\ volunteers|bmx\ ticket\ benefits\ program\ for\ volunteers|bmx\ ticket\ benefit\ program\ for\ dependents|bmx\ ticket\ benefits\ program\ for\ dependents|bmx\ ticket\ benefit\ plan\ for\ volunteers|bmx\ ticket\ benefits\ plan\ for\ volunteers|bmx\ ticket\ benefit\ plan\ for\ dependents|bmx\ ticket\ benefits\ plan\ for\ dependents|the\ bmx\ ticket\-benefit|free\ bmx\-ticket\-benefit|free\ bmx\-ticket\-benefits|monthly\ bmx\-ticket\-benefit|monthly\ bmx\-ticket\-benefits|our\ bmx\-ticket\-benefit|our\ bmx\-ticket\-benefits|your\ bmx\-ticket\-benefit|your\ bmx\-ticket\-benefits|with\ bmx\-ticket\-benefit|with\ bmx\-ticket\-benefits|includes\ bmx\-ticket\-benefit|includes\ bmx\-ticket\-benefits|includes\ a\ bmx\-ticket\-benefit|includes\ a\ bmx\-ticket\-benefits|includes\ the\ bmx\-ticket\-benefit|includes\ the\ bmx\-ticket\-benefits|with\ a\ bmx\-ticket\-benefit|with\ a\ bmx\-ticket\-benefits|with\ the\ bmx\-ticket\-benefit|with\ the\ bmx\-ticket\-benefits|free\ bmx\ ticket\-benefit|free\ bmx\ ticket\-benefits|monthly\ bmx\ ticket\-benefit|monthly\ bmx\ ticket\-benefits|our\ bmx\ ticket\-benefit|our\ bmx\ ticket\-benefits|bmx\-ticket\-benefit\ program|bmx\-ticket\-benefits\ program|free\ bmx\-ticket\-benefit\ program|monthly\ bmx\-ticket\-benefit\ program|bmx\-ticket\-benefit\ plan|bmx\-ticket\-benefits\ plan|free\ bmx\-ticket\-benefit\ plan|monthly\ bmx\-ticket\-benefit\ plan|bmx\-ticket\-benefit\ package|bmx\-ticket\-benefits\ package|free\ bmx\-ticket\-benefit\ package|monthly\ bmx\-ticket\-benefit\ package|\(bmx\-ticket\-benefit\)|\(bmx\-ticket\-benefits\)|\(bmx\ ticket\ benefits\)|\(bmx\-ticket\ benefit\)|\(bmx\-ticket\ benefits\)|bmx\-ticket\-benefit\.\.\.|bmx\-ticket\-benefits\.\.\.|excellent\ bmx\ ticket\ benefit|excellent\ bmx\ ticket\ benefits|excellent\ bmx\-ticket\-benefit|excellent\ bmx\-ticket\-benefits|generous\ bmx\-ticket\-benefit|generous\ bmx\-ticket\-benefits|a\ generous\ bmx\ ticket\ benefit|a\ generous\ bmx\ ticket\ benefits|a\ generous\ bmx\-ticket\-benefit|a\ generous\ bmx\-ticket\-benefits|the\ generous\ bmx\ ticket\ benefit|the\ generous\ bmx\ ticket\ benefits|the\ generous\ bmx\-ticket\-benefit|the\ generous\ bmx\-ticket\-benefits|great\ bmx\-ticket\-benefit|great\ bmx\-ticket\-benefits|fantastic\ bmx\ ticket\ benefit|fantastic\ bmx\ ticket\ benefits|fantastic\ bmx\-ticket\-benefit|fantastic\ bmx\-ticket\-benefits|amazing\ bmx\-ticket\-benefit|amazing\ bmx\-ticket\-benefits|superb\ bmx\ ticket\ benefit|superb\ bmx\ ticket\ benefits|superb\ bmx\-ticket\-benefit|superb\ bmx\-ticket\-benefits|outstanding\ bmx\-ticket\-benefit|outstanding\ bmx\-ticket\-benefits|incredible\ bmx\ ticket\ benefit|incredible\ bmx\ ticket\ benefits|incredible\ bmx\-ticket\-benefit|incredible\ bmx\-ticket\-benefits|bmx\ ticket\ benefit\ provided\ to\ staff|bmx\ ticket\ benefits\ provided\ to\ staff|bmx\ ticket\ benefit\ provided\ to\ employees|bmx\ ticket\ benefits\ provided\ to\ employees|bmx\ ticket\ benefit\ provided\ to\ all\ staff|bmx\ ticket\ benefits\ provided\ to\ all\ staff|bmx\ ticket\ benefit\ provided\ to\ all\ employees|bmx\ ticket\ benefits\ provided\ to\ all\ employees|bmx\ ticket\ benefit\ on\ offer|bmx\ ticket\ benefits\ on\ offer|bmx\ ticket\ benefit\ after\ 30\ days|bmx\ ticket\ benefits\ after\ 30\ days|bmx\ ticket\ benefit\ after\ 60\ days|bmx\ ticket\ benefits\ after\ 60\ days|bmx\ ticket\ benefit\ after\ 90\ days|bmx\ ticket\ benefits\ after\ 90\ days|bmx\ ticket\ benefit\ after\ 3\ months|bmx\ ticket\ benefits\ after\ 3\ months|bmx\ ticket\ benefit\ after\ six\ months|bmx\ ticket\ benefits\ after\ six\ months|bmx\ ticket\ benefits\ worth\ \$500|bmx\ ticket\ benefits\ worth\ \$100|bmx\ ticket\ benefit\ valued\ at\ \$500|bmx\ ticket\ benefits\ valued\ at\ \$500|bmx\ ticket\ benefit\ worth\ 500|bmx\ ticket\ benefits\ worth\ 500|bmx\ ticket\ benefit\ worth\ 500\ dollars|bmx\ ticket\ benefits\ worth\ 500\ dollars|a\ bmx\ ticket\ benefit\ on\ offer|the\ bmx\ ticket\ benefit\ on\ offer|bmx﻿ticket﻿benefit|bmx﻿ticket﻿benefits|bmx\ ticket﻿benefit|bmx\ ticket﻿benefits|bmx﻿ticket\ benefit|plus\ a\ bmx\ ticket\ benefit|plus\ a\ bmx\ ticket\ benefits|plus\ a\ bmx\-ticket\-benefit|plus\ a\ bmx\-ticket\-benefits|also\ a\ bmx\ ticket\ benefit|also\ a\ bmx\ ticket\ benefits|also\ a\ bmx\-ticket\-benefit|also\ a\ bmx\-ticket\-benefits|plus\ the\ bmx\ ticket\ benefit|plus\ the\ bmx\ ticket\ benefits|plus\ the\ bmx\-ticket\-benefit|plus\ the\ bmx\-ticket\-benefits|also\ the\ bmx\ ticket\ benefit|also\ the\ bmx\ ticket\ benefits|also\ the\ bmx\-ticket\-benefit|also\ the\ bmx\-ticket\-benefits|plus\ bmx\-ticket\-benefit|plus\ bmx\-ticket\-benefits|also\ bmx\-ticket\-benefit|also\ bmx\-ticket\-benefits|bmx\ ticket\ benefit\ worth\ up\ to\ \$500|bmx\ ticket\ benefits\ worth\ up\ to\ \$500|bmx\ ticket\ benefit\ worth\ up\ to\ \$100|bmx\ ticket\ benefits\ worth\ up\ to\ \$100|bmx\ ticket\ benefit\ worth\ up\ to\ \$250|bmx\ ticket\ benefits\ worth\ up\ to\ \$250|bmx\ ticket\ benefit\ worth\ up\ to\ \$1000|bmx\ ticket\ benefits\ worth\ up\ to\ \$1000|bmx\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|bmx\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|bmx\ ticket\ benefit\ on\ offer\ now|bmx\ ticket\ benefits\ on\ offer\ now|bmx\ ticket\ benefit\ after\ three\ months|bmx\ ticket\ benefits\ after\ three\ months|bmx\ ticket\ benefit\ after\ 6\ months|bmx\ ticket\ benefits\ after\ 6\ months|bmx\ ticket\ benefit\ after\ one\ year|bmx\ ticket\ benefits\ after\ one\ year|bmx\ ticket\ benefit\ after\ 1\ year|bmx\ ticket\ benefits\ after\ 1\ year|bmx\ ticket\ benefit\ after\ 12\ months|bmx\ ticket\ benefits\ after\ 12\ months|bmx\ ticket\ benefit\ from\ day\ 1|bmx\ ticket\ benefits\ from\ day\ 1|bmx\ ticket\ benefit\ starting\ day\ one|bmx\ ticket\ benefits\ starting\ day\ one|bmx\ ticket\ benefit\ after\ 90\ days\ of\ employment|bmx\ ticket\ benefits\ after\ 90\ days\ of\ employment|bmx\ ticket\ benefit\ provided\ to\ all\ team\ members|bmx\ ticket\ benefits\ provided\ to\ all\ team\ members|a\ bmx\ ticket\ benefit\ worth\ \$500|the\ bmx\ ticket\ benefit\ worth\ \$500|a\ bmx\ ticket\ benefits\ on\ offer|the\ bmx\ ticket\ benefits\ on\ offer|a\ bmx\ ticket\ benefit\ on\ offer\ now|the\ bmx\ ticket\ benefit\ on\ offer\ now|plus\ a\ bmx\ ticket\ benefit\ program|also\ a\ bmx\ ticket\ benefit\ program|bmx\ ticket\ benefit\ program\ on\ offer|bmx\ ticket\ benefits\ program\ on\ offer|bmx\ ticket\ benefit\ perk\ on\ offer|bmx\ ticket\ benefits\ perk\ on\ offer)[.!)]?$/.test(x));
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
