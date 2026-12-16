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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:pelota\ allowance\ benefit|pelota\ allowance\ benefit\ program|pelota\ allowance\ provided\ benefit|pelota\ allowance\ allowance\ benefit|pelota\ allowance\ stipend\ benefit|pelota\ allowance\ coverage\ benefit|pelota\ allowance\ perk\ benefit\ program|pelota\ allowance\ access\ benefit\ program|pelota\ allowance\ benefit\ provided|employee\ pelota\ allowance\ benefit|pelota\ allowance\ benefits|pelota\ allowance\ benefit\ included|pelota\ allowance\ benefit\ package|includes\ pelota\ allowance\ benefit|free\ pelota\ allowance\ benefit|pelota\ allowance\ benefit\-program|pelota\-allowance\ benefit\-program|pelota\ allowance\ benefit\ plan|pelota\ allowance\ benefit\ offered|pelota\ allowance\ benefits\ program|pelota\ allowance\-benefit|pelota\-allowance\ benefit|pelota\-allowance\-benefit|pelota\ allowance\-benefit\ program|pelota\ allowance\ benefits\ package|employee\ pelota\ allowance\ benefits|pelota\ allowance\ benefits\ included|pelota\-allowance\ benefits|pelota\ allowance\ benefits\ plan|pelota\ allowance\ benefits\ offered|includes\ pelota\ allowance\ benefits|free\ pelota\ allowance\ benefits|a\ pelota\ allowance\ benefit|the\ pelota\ allowance\ benefit|\(pelota\ allowance\ benefit\)|pelota\ allowance\ benefit\?|pelota\ allowance\ benefit:|pelota–allowance\ benefit|a\ pelota\ allowance\ benefits|the\ pelota\ allowance\ benefits|free\ pelota\ allowance\ benefits\ program|free\ pelota\ allowance\ benefit\ program|pelota\ allowance\ benefit\ available|pelota\ allowance\ benefits\ available|our\ pelota\ allowance\ benefit|with\ pelota\ allowance\ benefit|pelota\ allowance–benefit|pelota\ allowance\ benefit\ for\ employees|pelota\ allowance\ benefits\ for\ employees|pelota\ allowance\ benefit\ for\ staff|pelota\ allowance\ benefits\ for\ staff|pelota\ allowance\ benefit\ for\ all\ staff|pelota\ allowance\ benefits\ for\ all\ staff|pelota—allowance\ benefit|pelota\ allowance—benefit|pelota—allowance\ benefits|pelota\ allowance—benefits|pelota–allowance\ benefits|pelota\ allowance–benefits|pelota\ allowance\-benefits|pelota\-allowance\-benefits|pelota\ allowance\-benefits\ program|pelota\-allowance\ benefits\ program|pelota\ allowance\ benefit\ for\ all\ employees|pelota\ allowance\ benefits\ for\ all\ employees|pelota\-allowance\ benefit\ program|pelota\-allowance\ benefit\ plan|pelota\-allowance\ benefits\ plan|pelota\ allowance\ benefit\ programs|pelota\ allowance\ benefits\ programs|pelota\ allowance\ benefits\-program|pelota–allowance\ benefit\ program|pelota—allowance\ benefit\ program|a\ pelota\ allowance\ benefit\ program|the\ pelota\ allowance\ benefit\ program|a\ pelota\ allowance\ benefits\ program|pelota–allowance–benefit|pelota–allowance–benefits|pelota—allowance—benefit|pelota\ allowance\ benefit\ for\ team|pelota\ allowance\ benefits\ for\ team|pelota\ allowance\ benefit\ for\ the\ team|pelota\ allowance\ benefits\ for\ the\ team|including\ pelota\ allowance\ benefit|including\ pelota\ allowance\ benefits|includes\ a\ pelota\ allowance\ benefit|includes\ the\ pelota\ allowance\ benefit|including\ a\ pelota\ allowance\ benefit|including\ the\ pelota\ allowance\ benefit|your\ pelota\ allowance\ benefit|pelota\ allowance\ benefit\ packages|pelota\ allowance\ benefit\ plans|pelota\ allowance\ benefits\ packages|pelota\ allowance\ benefits\ plans|pelota\ allowance\ benefit\ for\ everyone|pelota\ allowance\ benefits\ for\ everyone|pelota\ allowance\ benefit\ for\ members|pelota\ allowance\ benefit\ for\ workers|pelota—allowance—benefits|pelota\ allowance\ benefit\ for\ colleagues|pelota\ allowance\ benefits\ for\ colleagues|pelota\ allowance\ benefit\ for\ teammates|pelota\ allowance\ benefits\ for\ teammates|pelota\ allowance\ benefits\ for\ workers|pelota\ allowance\ benefit\ for\ all\ workers|pelota\ allowance\ benefit\ for\ personnel|pelota\ allowance\ benefits\ for\ personnel|pelota\ allowance\ benefit\ for\ all\ members|pelota\ allowance\ benefit\ program\ for\ employees|pelota\ allowance\ benefits\ program\ for\ employees|pelota\ allowance\ benefit\ plan\ for\ staff|pelota\ allowance\ benefits\ plan\ for\ staff|pelota\ allowance\ benefit\ program\ for\ staff|pelota\ allowance\ benefit\ plan\ for\ employees|pelota\ allowance\ benefits\ program\ for\ staff|pelota\ allowance\ benefits\ plan\ for\ employees|pelota\ allowance\ benefit\ for\ our\ staff|pelota\ allowance\ benefits\ for\ our\ staff|pelota\ allowance\ benefit\ for\ our\ team|pelota\ allowance\ benefits\ for\ our\ team|pelota\ allowance\ benefit\ for\ our\ employees|employee\ pelota\ allowance\ benefit\ program|employee\ pelota\ allowance\ benefits\ program|employee\ pelota\ allowance\ benefit\ plan|employees\ pelota\ allowance\ benefit\ program|staff\ pelota\ allowance\ benefit\ program|monthly\ pelota\ allowance\ benefit|monthly\ pelota\ allowance\ benefits|monthly\ pelota\ allowance\ benefit\ program|monthly\ pelota\ allowance\ benefits\ program|monthly\ pelota\ allowance\ benefit\ plan|monthly\ pelota\ allowance\ benefits\ plan|free\ pelota\ allowance\ benefit\ plan|free\ pelota\ allowance\ benefits\ plan|pelota\ allowance\ benefit\ plan\ provided|pelota\ allowance\ benefits\ plan\ provided|pelota\ allowance\ benefit\ program\ provided|pelota\ allowance\ benefit\ package\ provided|our\ pelota\ allowance\ benefits|pelota\-allowance\ benefit\ for\ staff|pelota\-allowance\ benefits\ for\ staff|pelota\-allowance\ benefit\ for\ employees|pelota\-allowance\ benefit\ for\ team|pelota\-allowance\ benefit\ for\ all\ employees|pelota\-allowance\ benefit\ for\ all\ staff|pelota\ allowance\ benefit\ for\ contractors|pelota\ allowance\ benefits\ for\ contractors|pelota\ allowance\ benefit\ scheme|pelota\ allowance\ benefits\ scheme|a\ pelota\-allowance\-benefit|a\ pelota\-allowance\ benefit|a\ pelota\ allowance\-benefit|the\ pelota\-allowance\-benefit|the\ pelota\-allowance\ benefits|the\ pelota\ allowance\-benefits|the\ pelota\-allowance\-benefits|pelota\-allowance\ benefits\ programs|pelota\-allowance\-benefits\ programs|pelota\ allowance\-benefits\ programs|annual\ pelota\ allowance\ benefit|annual\ pelota\ allowance\ benefits|annual\ pelota\ allowance\ benefit\ program|annual\ pelota\ allowance\ benefit\ plan|pelota\ allowance\ benefit\ for\ interns|pelota\ allowance\ benefits\ for\ interns|pelota\ allowance\ benefit\ program\ for\ interns|generous\ pelota\ allowance\ benefit|generous\ pelota\ allowance\ benefits|pelota\ allowance\ benefit\ for\ you|pelota\ allowance\ benefits\ for\ you|with\ a\ pelota\ allowance\ benefit|with\ a\ pelota\ allowance\ benefits|pelota\ allowance\ benefit\ program\ for\ team|pelota\ allowance\ benefits\ program\ for\ team|pelota\ allowance\ benefit\ plan\ for\ team|pelota\ allowance\ benefits\ plan\ for\ team|pelota\ allowance\ benefit\ program\ for\ the\ team|pelota\ allowance\ benefit\ plan\ for\ the\ team|pelota\ allowance\ benefit\ program\ for\ our\ team|pelota\ allowance\ benefit\ plan\ for\ our\ team|pelota\ allowance\ benefit\ package\ for\ team|pelota\ allowance\ benefits\ package\ for\ team|pelota\ allowance\ benefit\ programs\ for\ team|pelota\ allowance\ benefit\ plans\ for\ team|pelota\ allowance\ benefit\ for\ new\ hires|pelota\ allowance\ benefits\ for\ new\ hires|pelota\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ pelota\ allowance\ benefit|quarterly\ pelota\ allowance\ benefits|quarterly\ pelota\ allowance\ benefit\ program|quarterly\ pelota\ allowance\ benefit\ plan|pelota\ allowances\ benefit|pelota\ allowances\ benefits|pelota\ allowance\ benefit\ monthly|pelota\ allowance\ benefits\ monthly|wellness\ pelota\ allowance\ benefit|pelota\ allowance\ benefit\.\.\.|pelota\ allowance\ benefit\ program\ for\ all\ employees|pelota\ allowance\ benefit\ plan\ for\ all\ staff|pelota\ allowance\ benefit\ package\ for\ employees|pelota\ allowance\ benefit\ program\ for\ contractors|pelota\ allowance\ benefit\ scheme\ for\ employees|pelota\ allowance\ benefit\ for\ all\ team\ members|pelota\ allowance\ benefit\ available\ for\ employees|pelota\ allowance\ benefit\ included\ for\ staff|pelota\ allowance\ benefit\ stipend|pelota\ allowance\ benefit\ of\ \$100|pelota\ allowance\ benefits\ program\ for\ all\ employees|pelota\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ pelota\ allowance\ benefit|free\ monthly\ pelota\ allowance\ benefits|monthly\ free\ pelota\ allowance\ benefit|free\ weekly\ pelota\ allowance\ benefit|free\ annual\ pelota\ allowance\ benefit|free\ quarterly\ pelota\ allowance\ benefit|weekly\ pelota\ allowance\ benefit|weekly\ pelota\ allowance\ benefits|daily\ pelota\ allowance\ benefit|daily\ pelota\ allowance\ benefits|generous\ pelota\ allowance\ benefit\ program|generous\ pelota\ allowance\ benefits\ program|generous\ pelota\ allowance\ benefit\ plan|generous\ pelota\ allowance\ benefit\ package|monthly\ pelota\ allowance\ benefit\ package|monthly\ pelota\ allowance\ benefits\ package|annual\ pelota\ allowance\ benefit\ package|quarterly\ pelota\ allowance\ benefit\ package|weekly\ pelota\ allowance\ benefit\ package|monthly\ pelota\ allowance\ stipend\ benefit|pelota\ allowance\ benefit\ entitlement|pelota\ allowance\ benefits\ entitlement|pelota\ allowance\ benefit\ offer|pelota\ allowance\ benefits\ offer|pelota\ allowance\ benefit\ perk|pelota\ allowance\ benefits\ perk|pelota\ allowance\ benefit\ available\ for\ staff|pelota\ allowance\ benefit\ \(included\)|pelota\ allowance\ benefits\ \(included\)|free\ pelota\ allowance\ benefit\ for\ staff|free\ pelota\ allowance\ benefits\ for\ staff|free\ pelota\ allowance\ benefit\ for\ employees|free\ pelota\ allowance\ benefits\ for\ employees|free\ pelota\ allowance\ benefit\ for\ team|free\ pelota\ allowance\ benefit\ for\ all\ staff|free\ pelota\ allowance\ benefit\ for\ our\ staff|free\ pelota\ allowance\ benefit\ for\ our\ team|our\ pelota\ allowance\ benefit\ program|our\ pelota\ allowance\ benefits\ program|our\ pelota\ allowance\ benefit\ plan|our\ pelota\ allowance\ benefits\ plan|our\ pelota\ allowance\ benefit\ package|our\ pelota\ allowance\ benefits\ package|your\ pelota\ allowance\ benefit\ program|your\ pelota\ allowance\ benefit\ plan|pelota\ allowance\ benefit\ for\ remote\ staff|pelota\ allowance\ benefits\ for\ remote\ staff|pelota\ allowance\ benefit\ for\ remote\ employees|pelota\ allowance\ benefits\ for\ remote\ employees|pelota\ allowance\ benefit\ for\ remote\ team|pelota\ allowance\ benefit\ for\ remote\ workers|pelota\ allowance\ benefit\ for\ remote\ team\ members|remote\ pelota\ allowance\ benefit|remote\ pelota\ allowance\ benefits|remote\ pelota\ allowance\ benefit\ program|pelota\ allowance\ benefit\ for\ hybrid\ staff|pelota\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ pelota\ allowance\ benefit|pelota\ allowance\ benefit\ for\ on\-site\ staff|staff\ pelota\ allowance\ benefit|staff\ pelota\ allowance\ benefits|pelota\ allowance\ benefit\ schemes|pelota\ allowance\ benefits\ schemes|pelota\ allowance\ benefit\ of\ \$50|pelota\ allowance\ benefits\ of\ \$50|pelota\ allowance\ benefit\ of\ \$25|pelota\ allowance\ benefit\ of\ \$200|monthly\ free\ pelota\ allowance\ benefits|free\ monthly\ pelota\ allowance\ benefit\ program|with\ pelota\ allowance\ benefits|with\ the\ pelota\ allowance\ benefit|with\ the\ pelota\ allowance\ benefits|our\ pelota\ allowance\ benefit\ for\ staff|our\ pelota\ allowance\ benefits\ for\ staff|our\ pelota\ allowance\ benefit\ for\ employees|our\ pelota\ allowance\ benefit\ for\ team|your\ pelota\ allowance\ benefit\ for\ staff|pelota\ allowance\ benefits\ provided|pelota\ allowance\ benefit\ provided\ for\ staff|weekly\ pelota\ allowance\ benefit\ program|weekly\ pelota\ allowance\ benefits\ program|weekly\ pelota\ allowance\ benefit\ plan|daily\ pelota\ allowance\ benefit\ program|pelota\ allowance\ benefit\ for\ part\-timers|pelota\ allowance\ benefits\ for\ part\-timers|pelota\ allowance\ benefit\ for\ part\-time\ staff|pelota\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ pelota\ allowance\ benefit|complimentary\ pelota\ allowance\ benefits|pelota\ allowance\ benefit\ for\ vendors|pelota\ allowance\ benefits\ for\ vendors|pelota\ allowance\ benefit\ onsite|pelota\ allowance\ benefits\ onsite|pelota\ allowance\ benefit\ on\-site|pelota\ allowance\ benefit\ for\ seasonal\ staff|pelota\ allowance\ benefits\ for\ seasonal\ staff|pelota\ allowance\ benefit\ for\ temporary\ staff|pelota\ allowance\ benefits\ for\ temporary\ staff|pelota\ allowance\ benefit\ for\ contract\ staff|pelota\ allowance\ benefits\ for\ contract\ staff|pelota\ allowance\ benefits\ for\ on\-site\ staff|pelota\ allowance\ benefits\ for\ on\-site\ employees|pelota\ allowance\ benefits\ for\ hybrid\ staff|pelota\ allowance\ benefits\ for\ hybrid\ employees|pelota\ allowance\ benefit\ for\ hybrid\ team|pelota\ allowance\ benefits\ for\ hybrid\ team|pelota\ allowance\ benefits\ for\ remote\ workers|pelota\ allowance\ benefit\ for\ on\-site\ team|pelota\ allowance\ benefits\ for\ on\-site\ team|pelota\ allowance\ benefit\ for\ on\-site\ workers|pelota\ allowance\ benefits\ for\ on\-site\ workers|pelota\ allowance\ benefit\ included\ for\ everyone|pelota\ allowance\ benefits\ included\ for\ everyone|pelota\ allowance\ benefit\ \(free\)|pelota\ allowance\ benefits\ \(free\)|pelota\ allowance\ benefit\ for\ seasonal\ employees|pelota\ allowance\ benefit\ for\ temporary\ employees|seasonal\ pelota\ allowance\ benefit|temporary\ pelota\ allowance\ benefit|pelota\ allowance\ benefit\ for\ seasonal\ workers|pelota\ allowance\ benefits\ for\ seasonal\ workers|pelota\ allowance\ benefit\ for\ contract\ workers|pelota\ allowance\ benefits\ for\ contract\ workers|pelota\ allowance\ benefit\ for\ hybrid\ workers|pelota\ allowance\ benefits\ for\ hybrid\ workers|pelota\ allowance\ benefits\ for\ all\ workers|pelota\ allowance\ benefit\ options|pelota\ allowance\ benefits\ options|pelota\ allowance\ benefit\ option|pelota\ allowance\ benefit\ for\ volunteers|pelota\ allowance\ benefits\ for\ volunteers|pelota\ allowance\ benefits\?|pelota\ allowance\ benefits:|pelota\ allowance\ benefits\.|pelota\ allowance\ benefits!|pelota\ allowance\ benefits\)|pelota\ allowance\ benefit\ included\ for\ all|employees\ pelota\ allowance\ benefit|employees\ pelota\ allowance\ benefits|a\ pelota\ allowance\ benefit\ for\ employees|a\ pelota\ allowance\ benefit\ for\ staff|the\ pelota\ allowance\ benefit\ for\ employees|the\ pelota\ allowance\ benefit\ for\ staff|pelota\ allowance\ benefit\ for\ the\ whole\ team|pelota\ allowance\ benefits\ for\ the\ whole\ team|pelota\ allowance\ benefit\ for\ everybody|pelota\ allowance\ benefits\ for\ everybody|paid\ pelota\ allowance\ benefit|paid\ pelota\ allowance\ benefits|pelota\ allowance\ benefit\ reimbursement|pelota\ allowance\ benefits\ reimbursement|pelota\ allowance\ benefit\ for\ new\ staff|pelota\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ pelota\ allowance\ benefit|includes\ generous\ pelota\ allowance\ benefit|pelota\ allowance\ benefit\ for\ new\ employees|pelota\ allowance\ benefits\ for\ new\ employees|pelota\ allowance\ benefit\ for\ all|pelota\ allowance\ benefits\ for\ all|pelota\ allowance\ benefit\ for\ the\ staff|pelota\ allowance\ benefits\ for\ the\ staff|pelota\ allowance\ benefit\ for\ the\ employees|pelota\ allowance\ benefits\ for\ the\ employees|pelota\ allowance\ benefit\ for\ people|pelota\ allowance\ benefits\ for\ people|pelota\ allowance\ benefit\ for\ the\ office|pelota\ allowance\ benefits\ for\ the\ office|offers\ pelota\ allowance\ benefit|offers\ pelota\ allowance\ benefits|pelota\ allowance\ benefit\ at\ no\ cost|pelota\ allowance\ benefits\ at\ no\ cost|pelota\ allowance\ benefit\ annually|pelota\ allowance\ benefits\ annually|pelota\ allowance\ benefit\ yearly|pelota\ allowance\ benefits\ yearly|pelota\ allowance\ benefit\ for\ staff\ members|pelota\ allowance\ benefits\ for\ staff\ members|pelota\ allowance\ benefit\ of\ \$75|pelota\ allowance\ benefit\ of\ \$150|pelota\ allowance\ benefit\ of\ \$1000|yearly\ pelota\ allowance\ benefit|yearly\ pelota\ allowance\ benefits|we\ offer\ a\ pelota\ allowance\ benefit|we\ offer\ pelota\ allowance\ benefit|pelota\ allowance\ benefit\ applies|pelota\ allowance\ benefits\ apply|pelota\ allowance\ benefit\ eligibility|pelota\ allowance\ benefits\ eligibility|pelota\ allowance\ benefit\ for\ freelancers|pelota\ allowance\ benefits\ for\ freelancers|pelota\ allowance\ benefit\ for\ gig\ workers|pelota\ allowance\ benefit\ for\ shift\ workers|pelota\ allowance\ benefit\ for\ night\ staff|pelota\ allowance\ benefit\ for\ weekend\ staff|pelota\ allowance\ benefit\ for\ hourly\ staff|pelota\ allowance\ benefit\ for\ managers|pelota\ allowance\ benefit\ for\ directors|pelota\ allowance\ benefit\ for\ drivers|pelota\ allowance\ benefit\ for\ nurses|pelota\ allowance\ benefit\ for\ trainees|pelota\ allowance\ benefit\ for\ part\-time\ workers|pelota\ allowance\ benefits\ for\ part\-time\ workers|pelota\ allowance\ benefit\ for\ full\-time\ workers|pelota\ allowance\ benefits\ for\ full\-time\ workers|pelota\ allowance\ benefit\ for\ our\ contractors|pelota\ allowance\ benefits\ for\ our\ contractors|pelota\ allowance\ benefit\ of\ \$250|pelota\ allowance\ benefit\ of\ \$300|pelota\ allowance\ benefit\ worth\ \$100|pelota\ allowance\ benefit\ worth\ \$500|pelota\ allowance\ benefit\ up\ to\ \$100|pelota\ allowance\ benefits\ up\ to\ \$100|pelota\ allowance\ benefit\ \(monthly\)|pelota\ allowance\ benefits\ \(monthly\)|pelota\ allowance\ benefit\ \(remote\)|pelota\ allowance\ benefit\ \(for\ employees\)|pelota\ allowance\ benefit\ subsidy|pelota\ allowance\ benefit\ discount|pelota\ allowance\ benefit\ voucher|subsidized\ pelota\ allowance\ benefit|subsidized\ pelota\ allowance\ benefits|company\ pelota\ allowance\ benefit|company\ pelota\ allowance\ benefits|pelota\ allowance\ benefit\ –\ program|pelota\ allowance\ benefit\ –\ included|pelota\ allowance\ benefit!!|pelota\ allowance\ benefits!!|pelota\ allowance\ benefit!\?|pelota\ allowance\ benefit\ for\ students|pelota\ allowance\ benefits\ for\ students|pelota\ allowance\ benefit\ for\ learners|pelota\ allowance\ benefits\ for\ learners|pelota\ allowance\ benefit\ for\ pupils|pelota\ allowance\ benefit\ for\ teachers|pelota\ allowance\ benefit\ for\ parents|pelota\ allowance\ benefit\ for\ graduates|pelota\ allowance\ benefit\ for\ alumni|pelota\ allowance\ benefit\ for\ a\ student|student\ pelota\ allowance\ benefit|student\ pelota\ allowance\ benefits|pelota\ allowance\ benefit\ credit|pelota\ allowance\ benefits\ credit|pelota\ allowance\ benefit\ credits|pelota\ allowance\ benefit\ worth\ \$250|pelota\ allowance\ benefits\ worth\ \$250|pelota\ allowance\ benefit\ worth\ \$50|pelota\ allowance\ benefit\ worth\ \$200|pelota\ allowance\ benefit\ worth\ \$75|pelota\ allowance\ benefit\ worth\ \$150|pelota\ allowance\ benefit\ of\ \$500|pelota\ allowance\ benefits\ of\ \$500|pelota\ allowance\ benefit\ up\ to\ \$250|pelota\ allowance\ benefits\ up\ to\ \$250|pelota\ allowance\ benefit\ allowance|pelota\ allowance\ benefits\ allowance|pelota\ allowance\ benefit\ cashback|pelota\ allowance\ benefit\ rebate|pelota\ allowance\ benefit\ refund|pelota\ allowance\ benefit\-programs|pelota\ allowance\ benefits\-programs|pelota\ allowance\ benefit\-plans|pelota\ allowance\ benefit\-packages|pelota\ allowance\ benefit–program|pelota\ allowance\ benefit–programs|pelota\ allowance\ benefit–plan|pelota\ allowance\ benefit–plans|pelota\ allowance\ benefit–package|pelota\ allowance\ benefit–packages|pelota\ allowance\ benefits–program|pelota\ allowance\ benefits–programs|pelota\ allowance\ benefit—program|pelota\ allowance\ benefit—programs|pelota\ allowance\ benefit—plan|pelota\ allowance\ benefit—package|pelota\ allowance\ benefit\ \(staff\)|pelota\ allowance\ benefits\ \(staff\)|pelota\ allowance\ benefit\ \(employees\)|pelota\ allowance\ benefit\ \(team\)|pelota\ allowance\ benefit\ \(all\ staff\)|pelota\ allowance\ benefit\ \(everyone\)|pelota\ allowance\ benefit\ \(for\ staff\)|no\ pelota\ allowance\ benefit|no\ pelota\ allowance\ benefits|pelota\ allowance\ benefit\ policy|pelota\ allowance\ benefits\ policy|pelota\ allowance\ benefit\ policies|pelota\ allowance\ benefits–plan|pelota\ allowance\ benefits–plans|pelota\ allowance\ benefits–package|pelota\ allowance\ benefits–packages|pelota\ allowance\ benefits—program|pelota\ allowance\ benefits—programs|pelota\ allowance\ benefits—plan|pelota\ allowance\ benefits—plans|pelota\ allowance\ benefits—package|pelota\ allowance\ benefits—packages|pelota\ allowance\ benefit—plans|pelota\ allowance\ benefit—packages|pelota\ allowance\ benefit\-perk|pelota\ allowance\ benefit\-perks|pelota\ allowance\ benefits\-perk|pelota\ allowance\ benefit\-scheme|pelota\ allowance\ benefit\-schemes|pelota\ allowance\ benefit\-option|pelota\ allowance\ benefit\-options|pelota\ allowance\ benefit\-policy|pelota\ allowance\ benefit\-policies|pelota\ allowance\ benefit\-entitlement|pelota\ allowance\ benefit\-reimbursement|pelota\ allowance\ benefit\-stipend|pelota\ allowance\ benefit\-allowance|a\ pelota\ allowance\ benefit\ plan|a\ pelota\ allowance\ benefit\ plans|a\ pelota\ allowance\ benefit\ package|a\ pelota\ allowance\ benefit\ packages|a\ pelota\ allowance\ benefits\ plan|a\ pelota\ allowance\ benefits\ package|a\ pelota\ allowance\ benefit\ perk|a\ pelota\ allowance\ benefit\ scheme|a\ pelota\ allowance\ benefit\ policy|the\ pelota\ allowance\ benefit\ plan|the\ pelota\ allowance\ benefit\ package|the\ pelota\ allowance\ benefits\ plan|the\ pelota\ allowance\ benefits\ package|the\ pelota\ allowance\ benefit\ perk|the\ pelota\ allowance\ benefit\ scheme|pelota\ allowance\ benefit\ today|pelota\ allowance\ benefits\ today|pelota\ allowance\ benefit\ now|pelota\ allowance\ benefits\ now|pelota\ allowance\ benefit\ plan\ today|pelota\ allowance\ benefit\ program\ today|pelota\ allowance\ benefit\ of\ \$400|pelota\ allowance\ benefits\ of\ \$400|pelota\ allowance\ benefit\ worth\ \$400|pelota\ allowance\ benefits\ worth\ \$400|pelota\ allowance\ benefit\ up\ to\ \$400|pelota\ allowance\ benefits\ up\ to\ \$400|pelota\ allowance\ benefit\ of\ \$600|pelota\ allowance\ benefits\ of\ \$600|pelota\ allowance\ benefit\ worth\ \$600|pelota\ allowance\ benefits\ worth\ \$600|pelota\ allowance\ benefit\ up\ to\ \$600|pelota\ allowance\ benefits\ up\ to\ \$600|pelota\ allowance\ benefit\ of\ \$800|pelota\ allowance\ benefits\ of\ \$800|pelota\ allowance\ benefit\ worth\ \$800|pelota\ allowance\ benefits\ worth\ \$800|pelota\ allowance\ benefit\ up\ to\ \$800|pelota\ allowance\ benefits\ up\ to\ \$800|pelota\ allowance\ benefit\ for\ dads|pelota\ allowance\ benefits\ for\ dads|pelota\ allowance\ benefit\ for\ fathers|pelota\ allowance\ benefits\ for\ fathers|pelota\ allowance\ benefits\ for\ parents|pelota\ allowance\ benefit\ for\ crew|pelota\ allowance\ benefits\ for\ crew|pelota\ allowance\ benefit\ for\ aides|pelota\ allowance\ benefits\ for\ aides|pelota\ allowance\ benefit\ for\ temps|pelota\ allowance\ benefits\ for\ temps|pelota\ allowance\ benefit\ for\ helpers|pelota\ allowance\ benefits\ for\ helpers|pelota\ allowance\ benefit\ for\ apprentices|pelota\ allowance\ benefits\ for\ apprentices|pelota\ allowance\ benefit\ for\ applicants|pelota\ allowance\ benefits\ for\ applicants|pelota\ allowance\ benefit\ for\ candidates|pelota\ allowance\ benefits\ for\ candidates|pelota\ allowance\ benefit\ for\ executives|pelota\ allowance\ benefits\ for\ executives|pelota\ allowance\ benefit\ bonus|pelota\ allowance\ benefits\ bonus|pelota\ allowance\ benefit\ grant|pelota\ allowance\ benefits\ grant|pelota\ allowance\ benefit\ points|pelota\ allowance\ benefits\ points|pelota\ allowance\ benefit\ reward|pelota\ allowance\ benefits\ reward|pelota\ allowance\ benefit\ coverage|pelota\ allowance\ benefits\ coverage|pelota\ allowance\ benefit\ fund|pelota\ allowance\ benefits\ fund|pelota\ allowance\ benefit\ support|pelota\ allowance\ benefits\ support|additional\ pelota\ allowance\ benefit|additional\ pelota\ allowance\ benefits|extra\ pelota\ allowance\ benefit|extra\ pelota\ allowance\ benefits|pelota\ allowance\ benefit\ \$400|pelota\ allowance\ benefits\ \$400|pelota\ allowance\ benefit\ \$600|pelota\ allowance\ benefits\ \$600|pelota\ allowance\ benefit\ \$800|pelota\ allowance\ benefits\ \$800|pelota\ allowance\ benefit\ \$900|pelota\ allowance\ benefits\ \$900|pelota\ allowance\ benefit\ of\ \$900|pelota\ allowance\ benefits\ of\ \$900|pelota\ allowance\ benefit\ worth\ \$900|pelota\ allowance\ benefits\ worth\ \$900|pelota\ allowance\ benefit\ up\ to\ \$900|pelota\ allowance\ benefits\ up\ to\ \$900|pelota\ allowance\ benefit\ for\ moms|pelota\ allowance\ benefits\ for\ moms|pelota\ allowance\ benefit\ for\ mothers|pelota\ allowance\ benefits\ for\ mothers|pelota\ allowance\ benefit\ for\ kids|pelota\ allowance\ benefits\ for\ kids|pelota\ allowance\ benefit\ for\ children|pelota\ allowance\ benefits\ for\ children|pelota\ allowance\ benefit\ for\ seniors|pelota\ allowance\ benefits\ for\ seniors|pelota\ allowance\ benefit\ for\ retirees|pelota\ allowance\ benefits\ for\ retirees|pelota\ allowance\ benefit\ for\ veterans|pelota\ allowance\ benefits\ for\ veterans|pelota\ allowance\ benefit\ for\ spouses|pelota\ allowance\ benefits\ for\ spouses|pelota\ allowance\ benefit\ for\ partners|pelota\ allowance\ benefits\ for\ partners|pelota\ allowance\ benefit\ for\ families|pelota\ allowance\ benefits\ for\ families|pelota\ allowance\ benefit\ for\ dependents|pelota\ allowance\ benefits\ for\ dependents|pelota\ allowance\ benefit\ card|pelota\ allowance\ benefits\ card|pelota\ allowance\ benefit\ pass|pelota\ allowance\ benefits\ pass|pelota\ allowance\ benefit\ access|pelota\ allowance\ benefits\ access|pelota\ allowance\ benefit\ entry|pelota\ allowance\ benefits\ entry|pelota\ allowance\ benefit\ \$1000|pelota\ allowance\ benefits\ \$1000|pelota\ allowance\ benefit\ worth\ \$1000|pelota\ allowance\ benefits\ worth\ \$1000|pelota\ allowance\ benefit\ up\ to\ \$1000|pelota\ allowance\ benefits\ up\ to\ \$1000|pelota\ allowance\ benefit\ \$125|pelota\ allowance\ benefits\ \$125|pelota\ allowance\ benefit\ \$175|pelota\ allowance\ benefits\ \$175|pelota\ allowance\ benefit\ for\ grandparents|pelota\ allowance\ benefits\ for\ grandparents|pelota\ allowance\ benefit\ for\ toddlers|pelota\ allowance\ benefits\ for\ toddlers|pelota\ allowance\ benefit\ for\ infants|pelota\ allowance\ benefits\ for\ infants|pelota\ allowance\ benefit\ for\ babies|pelota\ allowance\ benefits\ for\ babies|pelota\ allowance\ benefit\ for\ teens|pelota\ allowance\ benefits\ for\ teens|pelota\ allowance\ benefit\ for\ teenagers|pelota\ allowance\ benefits\ for\ teenagers|pelota\ allowance\ benefit\ for\ adults|pelota\ allowance\ benefits\ for\ adults|pelota\ allowance\ benefit\ for\ women|pelota\ allowance\ benefits\ for\ women|pelota\ allowance\ benefit\ for\ men|pelota\ allowance\ benefits\ for\ men|pelota\ allowance\ benefit\ for\ girls|pelota\ allowance\ benefits\ for\ girls|pelota\ allowance\ benefit\ for\ boys|pelota\ allowance\ benefits\ for\ boys|pelota\ allowance\ benefit\ ticket|pelota\ allowance\ benefits\ ticket|pelota\ allowance\ benefits\ voucher|pelota\ allowance\ benefit\ membership|pelota\ allowance\ benefits\ membership|pelota\ allowance\ benefit\ subscription|pelota\ allowance\ benefits\ subscription|pelota\ allowance\ benefit\ \$1500|pelota\ allowance\ benefits\ \$1500|pelota\ allowance\ benefit\ worth\ \$1500|pelota\ allowance\ benefits\ worth\ \$1500|pelota\ allowance\ benefit\ up\ to\ \$1500|pelota\ allowance\ benefits\ up\ to\ \$1500|pelota\ allowance\ benefit\ \$225|pelota\ allowance\ benefits\ \$225|pelota\ allowance\ benefit\ \$275|pelota\ allowance\ benefits\ \$275|pelota\ allowance\ benefit\ is\ included|pelota\ allowance\ benefits\ are\ included|pelota\ allowance\ benefit\ is\ provided|pelota\ allowance\ benefits\ are\ provided|pelota\ allowance\ benefit\ \-\ included|pelota\ allowance\ benefits\ \-\ included|pelota\ allowance\ benefit\ \-\ provided|pelota\ allowance\ benefits\ \-\ provided|a\ monthly\ pelota\ allowance\ benefit|a\ monthly\ pelota\ allowance\ benefits|the\ monthly\ pelota\ allowance\ benefit|pelota\ allowance\ benefit\ per\ month|pelota\ allowance\ benefits\ per\ month|pelota\ allowance\ benefit\ per\ year|pelota\ allowance\ benefits\ per\ year|pelota\ allowance\ benefit\ \(worth\ \$100\)|pelota\ allowance\ benefits\ \(worth\ \$100\)|pelota\ allowance\ benefit\ \&\ more|pelota\ allowance\ benefits\ \&\ more|pelota\ allowance\ benefit\ from\ day\ one|pelota\ allowance\ benefits\ from\ day\ one|pelota\ allowance\ benefit\ for\ every\ employee|pelota\ allowance\ benefits\ for\ every\ employee|pelota\ allowance\ benefit\ for\ each\ employee|pelota\ allowance\ benefits\ for\ each\ employee|pelota\ allowance\ benefit\ for\ every\ worker|pelota\ allowance\ benefits\ for\ every\ worker|pelota\ allowance\ benefit\ for\ each\ worker|pelota\ allowance\ benefits\ for\ each\ worker|pelota\ allowance\ benefit\ for\ employee|pelota\ allowance\ benefits\ for\ employee|pelota\ allowance\ benefit\ for\ worker|pelota\ allowance\ benefits\ for\ worker|pelota\ allowance\ benefit\ for\ all\ the\ staff|pelota\ allowance\ benefits\ for\ all\ the\ staff|pelota\ allowance\ benefit\ for\ all\ the\ employees|pelota\ allowance\ benefits\ for\ all\ the\ employees|pelota\ allowance\ benefit\ perks|pelota\ allowance\ benefits\ perks|pelota\ allowance\ benefit\ weekly|pelota\ allowance\ benefits\ weekly|pelota\ allowance\ benefit\ \$700|pelota\ allowance\ benefits\ \$700|pelota\ allowance\ benefit\ \$500|pelota\ allowance\ benefits\ \$500|pelota\ allowance\ benefit\ worth\ \$950|pelota\ allowance\ benefits\ worth\ \$950|pelota\ allowance\ benefit\ worth\ \$700|pelota\ allowance\ benefits\ worth\ \$700|pelota\ allowance\ benefit\ up\ to\ \$700|pelota\ allowance\ benefits\ up\ to\ \$700|pelota\ allowance\ benefit\ for\ sons|pelota\ allowance\ benefits\ for\ sons|pelota\ allowance\ benefit\ for\ daughters|pelota\ allowance\ benefits\ for\ daughters|pelota\ allowance\ benefit\ for\ siblings|pelota\ allowance\ benefits\ for\ siblings|pelota\ allowance\ benefit\ for\ brothers|pelota\ allowance\ benefits\ for\ brothers|pelota\ allowance\ benefit\ for\ sisters|pelota\ allowance\ benefits\ for\ sisters|pelota\ allowance\ benefit\ for\ husbands|pelota\ allowance\ benefits\ for\ husbands|pelota\ allowance\ benefit\ for\ wives|pelota\ allowance\ benefits\ for\ wives|pelota\ allowance\ benefit\ for\ grandchildren|pelota\ allowance\ benefits\ for\ grandchildren|pelota\ allowance\ benefit\ for\ nieces|pelota\ allowance\ benefits\ for\ nieces|pelota\ allowance\ benefit\ for\ nephews|pelota\ allowance\ benefits\ for\ nephews|pelota\ allowance\ benefit\ for\ uncles|pelota\ allowance\ benefits\ for\ uncles|pelota\ allowance\ benefit\ for\ aunts|pelota\ allowance\ benefits\ for\ aunts|pelota\ allowance\ benefit\ for\ cousins|pelota\ allowance\ benefits\ for\ cousins|pelota\ allowance\ benefit\ wallet|pelota\ allowance\ benefits\ wallet|pelota\ allowance\ benefit\ gift|pelota\ allowance\ benefits\ gift|pelota\ allowance\ benefit\ coupon|pelota\ allowance\ benefits\ coupon|pelota\ allowance\ benefit\ deal|pelota\ allowance\ benefits\ deal|pelota\ allowance\ benefit\ credit\ card|pelota\ allowance\ benefits\ credit\ card|pelota\ allowance\ benefit\ gift\ card|pelota\ allowance\ benefits\ gift\ card|pelota\ allowance\ benefit\ \$2000|pelota\ allowance\ benefits\ \$2000|pelota\ allowance\ benefit\ worth\ \$2000|pelota\ allowance\ benefits\ worth\ \$2000|pelota\ allowance\ benefit\ up\ to\ \$2000|pelota\ allowance\ benefits\ up\ to\ \$2000|pelota\ allowance\ benefit\ \$325|pelota\ allowance\ benefits\ \$325|pelota\ allowance\ benefit\ \$375|pelota\ allowance\ benefits\ \$375|pelota\ allowance\ benefit…|pelota\ allowance\ benefits…|pelota\ allowance\ benefit\ …|pelota\ allowance\ benefits\ …|pelota\ allowance\ benefit\-|pelota\ allowance\ benefits\-|pelota\ allowance\ benefit\ \-|pelota\ allowance\ benefits\ \-|pelota\ allowance\ benefit–|pelota\ allowance\ benefits–|pelota\ allowance\ benefit—|pelota\ allowance\ benefits—|pelota\ allowance\ benefit\ wallet\ for\ employees|pelota\ allowance\ benefits\ wallet\ for\ employees|pelota\ allowance\ benefit\ wallet\ for\ staff|pelota\ allowance\ benefits\ wallet\ for\ staff|pelota\ allowance\ benefit\ for\ in\-laws|pelota\ allowance\ benefits\ for\ in\-laws|pelota\ allowance\ benefit\ for\ stepchildren|pelota\ allowance\ benefits\ for\ stepchildren|pelota\ allowance\ benefit\ for\ stepkids|pelota\ allowance\ benefits\ for\ stepkids|pelota\ allowance\ benefit\ for\ foster\ children|pelota\ allowance\ benefits\ for\ foster\ children|pelota\ allowance\ benefit\ for\ adopted\ children|pelota\ allowance\ benefits\ for\ adopted\ children|pelota\ allowance\ benefit\ for\ godchildren|pelota\ allowance\ benefits\ for\ godchildren|pelota\ allowance\ benefit\ for\ grandsons|pelota\ allowance\ benefits\ for\ grandsons|pelota\ allowance\ benefit\ for\ granddaughters|pelota\ allowance\ benefits\ for\ granddaughters|pelota\ allowance\ benefit\ for\ great\-grandchildren|pelota\ allowance\ benefits\ for\ great\-grandchildren|pelota\ allowance\ benefit\ for\ parents\-in\-law|pelota\ allowance\ benefits\ for\ parents\-in\-law|pelota\ allowance\ benefit\ for\ mothers\-in\-law|pelota\ allowance\ benefits\ for\ mothers\-in\-law|pelota\ allowance\ benefit\ for\ fathers\-in\-law|pelota\ allowance\ benefits\ for\ fathers\-in\-law|pelota\ allowance\ benefit\ for\ sisters\-in\-law|pelota\ allowance\ benefits\ for\ sisters\-in\-law|pelota\ allowance\ benefit\ for\ brothers\-in\-law|pelota\ allowance\ benefits\ for\ brothers\-in\-law|pelota\ allowance\ benefit\ check|pelota\ allowance\ benefits\ check|pelota\ allowance\ benefit\ payout|pelota\ allowance\ benefits\ payout|pelota\ allowance\ benefit\ app|pelota\ allowance\ benefits\ app|pelota\ allowance\ benefit\ portal|pelota\ allowance\ benefits\ portal|pelota\ allowance\ benefit\ account|pelota\ allowance\ benefits\ account|pelota\ allowance\ benefit\ balance|pelota\ allowance\ benefits\ balance|pelota\ allowance\ benefit\ \$2500|pelota\ allowance\ benefits\ \$2500|pelota\ allowance\ benefit\ worth\ \$2500|pelota\ allowance\ benefits\ worth\ \$2500|pelota\ allowance\ benefit\ up\ to\ \$2500|pelota\ allowance\ benefits\ up\ to\ \$2500|pelota\ allowance\ benefit\ \$100|pelota\ allowance\ benefits\ \$100|pelota\ allowance\ benefit\ \$425|pelota\ allowance\ benefits\ \$425|pelota\ allowance\ benefit\ \$475|pelota\ allowance\ benefits\ \$475|pelota\ allowance\ benefit\ each\ month|pelota\ allowance\ benefits\ each\ month|pelota\ allowance\ benefit\ every\ month|pelota\ allowance\ benefits\ every\ month|pelota\ allowance\ benefit\ each\ year|pelota\ allowance\ benefits\ each\ year|pelota\ allowance\ benefit\ every\ year|pelota\ allowance\ benefits\ every\ year|pelota\ allowance\ benefit\ each\ week|pelota\ allowance\ benefits\ each\ week|pelota\ allowance\ benefit\ every\ week|pelota\ allowance\ benefits\ every\ week|pelota\ allowance\ benefit\ each\ day|pelota\ allowance\ benefits\ each\ day|pelota\ allowance\ benefit\ every\ day|pelota\ allowance\ benefits\ every\ day|pelota\ allowance\ benefit\ per\ week|pelota\ allowance\ benefits\ per\ week|pelota\ allowance\ benefit\ per\ day|pelota\ allowance\ benefits\ per\ day|pelota\ allowance\ benefit;|pelota\ allowance\ benefits;|pelota\ allowance\ benefit,|pelota\ allowance\ benefits,|pelota\ allowance\ benefit\ check\ for\ employees|pelota\ allowance\ benefits\ check\ for\ employees|pelota\ allowance\ benefit\ account\ for\ staff|pelota\ allowance\ benefits\ account\ for\ staff|free\ pelota\ allowance\ benefits\ for\ all\ staff|free\ pelota\ allowance\ benefit\ for\ all\ employees|free\ pelota\ allowance\ benefits\ for\ all\ employees|free\ pelota\ allowance\ benefits\ for\ team|free\ pelota\ allowance\ benefit\ for\ volunteers|free\ pelota\ allowance\ benefits\ for\ volunteers|free\ pelota\ allowance\ benefit\ for\ workers|free\ pelota\ allowance\ benefits\ for\ workers|free\ pelota\ allowance\ benefit\ for\ everyone|free\ pelota\ allowance\ benefits\ for\ everyone|free\ pelota\ allowance\ benefit\ for\ team\ members|free\ pelota\ allowance\ benefits\ for\ team\ members|free\ pelota\ allowance\ benefit\ for\ colleagues|free\ pelota\ allowance\ benefits\ for\ colleagues|includes\ pelota\ allowance\ benefit\ for\ staff|includes\ pelota\ allowance\ benefits\ for\ staff|includes\ pelota\ allowance\ benefit\ for\ employees|includes\ pelota\ allowance\ benefits\ for\ employees|includes\ pelota\ allowance\ benefit\ for\ all\ staff|includes\ pelota\ allowance\ benefits\ for\ all\ staff|includes\ pelota\ allowance\ benefit\ for\ all\ employees|includes\ pelota\ allowance\ benefits\ for\ all\ employees|includes\ pelota\ allowance\ benefit\ for\ team|includes\ pelota\ allowance\ benefits\ for\ team|includes\ pelota\ allowance\ benefit\ for\ volunteers|includes\ pelota\ allowance\ benefits\ for\ volunteers|includes\ pelota\ allowance\ benefit\ for\ workers|includes\ pelota\ allowance\ benefits\ for\ workers|includes\ pelota\ allowance\ benefit\ for\ everyone|includes\ pelota\ allowance\ benefits\ for\ everyone|includes\ pelota\ allowance\ benefit\ for\ team\ members|includes\ pelota\ allowance\ benefits\ for\ team\ members|includes\ pelota\ allowance\ benefit\ for\ colleagues|includes\ pelota\ allowance\ benefits\ for\ colleagues|with\ pelota\ allowance\ benefit\ for\ staff|with\ pelota\ allowance\ benefits\ for\ staff|with\ pelota\ allowance\ benefit\ for\ employees|with\ pelota\ allowance\ benefits\ for\ employees|with\ pelota\ allowance\ benefit\ for\ all\ staff|with\ pelota\ allowance\ benefits\ for\ all\ staff|with\ pelota\ allowance\ benefit\ for\ all\ employees|with\ pelota\ allowance\ benefits\ for\ all\ employees|with\ pelota\ allowance\ benefit\ for\ team|with\ pelota\ allowance\ benefits\ for\ team|with\ pelota\ allowance\ benefit\ for\ volunteers|with\ pelota\ allowance\ benefits\ for\ volunteers|with\ pelota\ allowance\ benefit\ for\ workers|with\ pelota\ allowance\ benefits\ for\ workers|with\ pelota\ allowance\ benefit\ for\ everyone|with\ pelota\ allowance\ benefits\ for\ everyone|with\ pelota\ allowance\ benefit\ for\ team\ members|with\ pelota\ allowance\ benefits\ for\ team\ members|with\ pelota\ allowance\ benefit\ for\ colleagues|with\ pelota\ allowance\ benefits\ for\ colleagues|our\ pelota\ allowance\ benefits\ for\ employees|our\ pelota\ allowance\ benefit\ for\ all\ staff|our\ pelota\ allowance\ benefits\ for\ all\ staff|our\ pelota\ allowance\ benefit\ for\ all\ employees|our\ pelota\ allowance\ benefits\ for\ all\ employees|our\ pelota\ allowance\ benefits\ for\ team|our\ pelota\ allowance\ benefit\ for\ volunteers|our\ pelota\ allowance\ benefits\ for\ volunteers|our\ pelota\ allowance\ benefit\ for\ workers|our\ pelota\ allowance\ benefits\ for\ workers|our\ pelota\ allowance\ benefit\ for\ everyone|our\ pelota\ allowance\ benefits\ for\ everyone|our\ pelota\ allowance\ benefit\ for\ team\ members|our\ pelota\ allowance\ benefits\ for\ team\ members|our\ pelota\ allowance\ benefit\ for\ colleagues|our\ pelota\ allowance\ benefits\ for\ colleagues|your\ pelota\ allowance\ benefits\ for\ staff|your\ pelota\ allowance\ benefit\ for\ employees|your\ pelota\ allowance\ benefits\ for\ employees|your\ pelota\ allowance\ benefit\ for\ all\ staff|your\ pelota\ allowance\ benefits\ for\ all\ staff|your\ pelota\ allowance\ benefit\ for\ all\ employees|your\ pelota\ allowance\ benefits\ for\ all\ employees|your\ pelota\ allowance\ benefit\ for\ team|your\ pelota\ allowance\ benefits\ for\ team|your\ pelota\ allowance\ benefit\ for\ volunteers|your\ pelota\ allowance\ benefits\ for\ volunteers|your\ pelota\ allowance\ benefit\ for\ workers|your\ pelota\ allowance\ benefits\ for\ workers|your\ pelota\ allowance\ benefit\ for\ everyone|your\ pelota\ allowance\ benefits\ for\ everyone|your\ pelota\ allowance\ benefit\ for\ team\ members|your\ pelota\ allowance\ benefits\ for\ team\ members|your\ pelota\ allowance\ benefit\ for\ colleagues|your\ pelota\ allowance\ benefits\ for\ colleagues|pelota\ allowance\ benefit\ for\ widows|pelota\ allowance\ benefits\ for\ widows|pelota\ allowance\ benefit\ for\ widowers|pelota\ allowance\ benefits\ for\ widowers|pelota\ allowance\ benefit\ for\ orphans|pelota\ allowance\ benefits\ for\ orphans|pelota\ allowance\ benefit\ for\ foster\ parents|pelota\ allowance\ benefits\ for\ foster\ parents|pelota\ allowance\ benefit\ for\ single\ parents|pelota\ allowance\ benefits\ for\ single\ parents|pelota\ allowance\ benefit\ for\ new\ parents|pelota\ allowance\ benefits\ for\ new\ parents|pelota\ allowance\ benefit\ for\ expecting\ mothers|pelota\ allowance\ benefits\ for\ expecting\ mothers|pelota\ allowance\ benefit\ for\ pregnant\ women|pelota\ allowance\ benefits\ for\ pregnant\ women|pelota\ allowance\ benefit\ helpline|pelota\ allowance\ benefits\ helpline|pelota\ allowance\ benefit\ hotline|pelota\ allowance\ benefits\ hotline|pelota\ allowance\ benefit\ center|pelota\ allowance\ benefits\ center|pelota\ allowance\ benefit\ centre|pelota\ allowance\ benefits\ centre|pelota\ allowance\ benefit\ office|pelota\ allowance\ benefits\ office|pelota\ allowance\ benefit\ desk|pelota\ allowance\ benefits\ desk|pelota\ allowance\ benefit\ line|pelota\ allowance\ benefits\ line|pelota\ allowance\ benefit\ \$3000|pelota\ allowance\ benefits\ \$3000|pelota\ allowance\ benefit\ worth\ \$3000|pelota\ allowance\ benefits\ worth\ \$3000|pelota\ allowance\ benefit\ up\ to\ \$3000|pelota\ allowance\ benefits\ up\ to\ \$3000|pelota\ allowance\ benefit\ \$525|pelota\ allowance\ benefits\ \$525|pelota\ allowance\ benefit\ \$575|pelota\ allowance\ benefits\ \$575|pelota\ allowance\ benefit\ twice\ a\ month|pelota\ allowance\ benefits\ twice\ a\ month|pelota\ allowance\ benefit\ twice\ a\ year|pelota\ allowance\ benefits\ twice\ a\ year|pelota\ allowance\ benefit\ once\ a\ month|pelota\ allowance\ benefits\ once\ a\ month|pelota\ allowance\ benefit\ once\ a\ year|pelota\ allowance\ benefits\ once\ a\ year|pelota\ allowance\ benefit\.\.|pelota\ allowance\ benefits\.\.|free\ pelota\-allowance\ benefit|free\ pelota\-allowance\ benefits|includes\ pelota\-allowance\ benefit|includes\ pelota\-allowance\ benefits|with\ pelota\-allowance\ benefit|with\ pelota\-allowance\ benefits|our\ pelota\-allowance\ benefit|our\ pelota\-allowance\ benefits|your\ pelota\-allowance\ benefit|your\ pelota\-allowance\ benefits|a\ pelota\-allowance\ benefits|the\ pelota\-allowance\ benefit|monthly\ pelota\-allowance\ benefit|monthly\ pelota\-allowance\ benefits|annual\ pelota\-allowance\ benefit|annual\ pelota\-allowance\ benefits|generous\ pelota\-allowance\ benefit|generous\ pelota\-allowance\ benefits|paid\ pelota\-allowance\ benefit|paid\ pelota\-allowance\ benefits|pelota\-allowance\ benefits\ for\ employees|pelota\-allowance\ benefits\ for\ all\ staff|pelota\-allowance\ benefits\ for\ all\ employees|pelota\-allowance\ benefits\ for\ team|pelota\-allowance\ benefit\ for\ volunteers|pelota\-allowance\ benefits\ for\ volunteers|pelota\-allowance\ benefit\ for\ workers|pelota\-allowance\ benefits\ for\ workers|pelota\-allowance\ benefit\ for\ everyone|pelota\-allowance\ benefits\ for\ everyone|pelota\-allowance\ benefit\ for\ team\ members|pelota\-allowance\ benefits\ for\ team\ members|pelota\-allowance\ benefit\ for\ colleagues|pelota\-allowance\ benefits\ for\ colleagues|pelota\-allowance\ benefit\ for\ contractors|pelota\-allowance\ benefits\ for\ contractors|pelota\-allowance\ benefit\ for\ interns|pelota\-allowance\ benefits\ for\ interns|pelota\-allowance\ benefit\ package|pelota\-allowance\ benefits\ package|pelota\-allowance\ benefit\ scheme|pelota\-allowance\ benefits\ scheme|pelota\-allowance\ benefit\ policy|pelota\-allowance\ benefits\ policy|pelota\-allowance\ benefit\ perk|pelota\-allowance\ benefits\ perk|pelota\-allowance\ benefit\ options|pelota\-allowance\ benefits\ options|pelota\ allowance\ benefit\ \$3500|pelota\ allowance\ benefits\ \$3500|pelota\ allowance\ benefit\ worth\ \$3500|pelota\ allowance\ benefits\ worth\ \$3500|pelota\ allowance\ benefit\ up\ to\ \$3500|pelota\ allowance\ benefits\ up\ to\ \$3500|pelota\ allowance\ benefit\ \$625|pelota\ allowance\ benefits\ \$625|pelota\ allowance\ benefit\ \$675|pelota\ allowance\ benefits\ \$675|pelota\ allowance\ benefit\ for\ stepparents|pelota\ allowance\ benefits\ for\ stepparents|pelota\ allowance\ benefit\ for\ stepmothers|pelota\ allowance\ benefits\ for\ stepmothers|pelota\ allowance\ benefit\ for\ stepfathers|pelota\ allowance\ benefits\ for\ stepfathers|pelota\ allowance\ benefit\ for\ godparents|pelota\ allowance\ benefits\ for\ godparents|pelota\ allowance\ benefit\ for\ godmothers|pelota\ allowance\ benefits\ for\ godmothers|pelota\ allowance\ benefit\ for\ godfathers|pelota\ allowance\ benefits\ for\ godfathers|pelota\ allowance\ benefit\ for\ boyfriends|pelota\ allowance\ benefits\ for\ boyfriends|pelota\ allowance\ benefit\ for\ girlfriends|pelota\ allowance\ benefits\ for\ girlfriends|pelota\ allowance\ benefit\ marketplace|pelota\ allowance\ benefits\ marketplace|pelota\ allowance\ benefit\ store|pelota\ allowance\ benefits\ store|pelota\ allowance\ benefit\ shop|pelota\ allowance\ benefits\ shop|pelota\ allowance\ benefit\ catalog|pelota\ allowance\ benefits\ catalog|pelota\ allowance\ benefit\ catalogue|pelota\ allowance\ benefits\ catalogue|pelota\ allowance\ benefit\ directory|pelota\ allowance\ benefits\ directory|pelota\ allowance\ benefit\ guide|pelota\ allowance\ benefits\ guide|pelota\ allowance\ benefit\ handbook|pelota\ allowance\ benefits\ handbook|pelota\ allowance\ benefit\ every\ other\ month|pelota\ allowance\ benefits\ every\ other\ month|pelota\ allowance\ benefit\ every\ other\ year|pelota\ allowance\ benefits\ every\ other\ year|pelota\ allowance\ benefit\ every\ other\ week|pelota\ allowance\ benefits\ every\ other\ week|pelota\ allowance\ benefit\ twice\ weekly|pelota\ allowance\ benefits\ twice\ weekly|pelota\ allowance\ benefit\ twice\ monthly|pelota\ allowance\ benefits\ twice\ monthly|pelota\ allowance\ benefit\ twice\ yearly|pelota\ allowance\ benefits\ twice\ yearly|pelota\ allowance\ benefit\ once\ weekly|pelota\ allowance\ benefits\ once\ weekly|pelota\ allowance\ benefits\.\.\.|"pelota\ allowance\ benefit"|"pelota\ allowance\ benefits"|'pelota\ allowance\ benefit'|'pelota\ allowance\ benefits'|“pelota\ allowance\ benefit”|“pelota\ allowance\ benefits”|‘pelota\ allowance\ benefit’|‘pelota\ allowance\ benefits’|\[pelota\ allowance\ benefit\]|\[pelota\ allowance\ benefits\]|\{pelota\ allowance\ benefit\}|\{pelota\ allowance\ benefits\}|«pelota\ allowance\ benefit»|«pelota\ allowance\ benefits»|\(pelota\ allowance\ benefit|\(pelota\ allowance\ benefits|\[pelota\ allowance\ benefit|\[pelota\ allowance\ benefits|pelota​\ allowance\ benefit|pelota​\ allowance\ benefits|pelota\ allowance\ bene​fit|pelota\ allowance\ bene​fits|pelota‌\ allowance\ benefit|pelota‌\ allowance\ benefits|pelota\ allowance\ bene‌fit|pelota\ allowance\ bene‌fits|pelota‍\ allowance\ benefit|pelota‍\ allowance\ benefits|pelota\ allowance\ bene‍fit|pelota\ allowance\ bene‍fits|pelota­\ allowance\ benefit|pelota­\ allowance\ benefits|pelota\ allowance\ bene­fit|pelota\ allowance\ bene­fits|pelota⁠\ allowance\ benefit|pelota⁠\ allowance\ benefits|pelota\ allowance\ bene⁠fit|pelota\ allowance\ bene⁠fits|pelota﻿\ allowance\ benefit|pelota﻿\ allowance\ benefits|pelota\ allowance\ bene﻿fit|pelota\ allowance\ bene﻿fits|pelota\ allowance\ benefit\ \&\ perks|pelota\ allowance\ benefits\ \&\ perks|pelota\ allowance\ benefit\ \+\ perks|pelota\ allowance\ benefits\ \+\ perks|pelota\ allowance\ benefit\ \&\ benefits|pelota\ allowance\ benefits\ \&\ benefits|pelota\ allowance\ benefit\ \+\ benefits|pelota\ allowance\ benefits\ \+\ benefits|pelota\ allowance\ benefit\ \&\ extras|pelota\ allowance\ benefits\ \&\ extras|pelota\ allowance\ benefit\ \+\ extras|pelota\ allowance\ benefits\ \+\ extras|plus\ pelota\ allowance\ benefit|plus\ pelota\ allowance\ benefits|plus\ pelota\ allowance\ benefit\ program|plus\ pelota\ allowance\ benefits\ program|also\ pelota\ allowance\ benefit|also\ pelota\ allowance\ benefits|also\ pelota\ allowance\ benefit\ program|also\ pelota\ allowance\ benefits\ program|our\ pelota\ allowance\ benefit\ scheme|our\ pelota\ allowance\ benefits\ scheme|our\ pelota\ allowance\ benefit\ perk|our\ pelota\ allowance\ benefits\ perk|your\ pelota\ allowance\ benefits\ program|your\ pelota\ allowance\ benefits\ plan|your\ pelota\ allowance\ benefit\ package|your\ pelota\ allowance\ benefits\ package|your\ pelota\ allowance\ benefit\ scheme|your\ pelota\ allowance\ benefits\ scheme|your\ pelota\ allowance\ benefit\ perk|your\ pelota\ allowance\ benefits\ perk|the\ pelota\ allowance\ benefits\ program|the\ pelota\ allowance\ benefits\ scheme|the\ pelota\ allowance\ benefits\ perk|a\ pelota\ allowance\ benefits\ scheme|a\ pelota\ allowance\ benefits\ perk|free\ pelota\ allowance\ benefit\ package|free\ pelota\ allowance\ benefits\ package|free\ pelota\ allowance\ benefit\ scheme|free\ pelota\ allowance\ benefits\ scheme|free\ pelota\ allowance\ benefit\ perk|free\ pelota\ allowance\ benefits\ perk|staff\ pelota\ allowance\ benefits\ program|staff\ pelota\ allowance\ benefit\ plan|staff\ pelota\ allowance\ benefits\ plan|staff\ pelota\ allowance\ benefit\ package|staff\ pelota\ allowance\ benefits\ package|staff\ pelota\ allowance\ benefit\ scheme|staff\ pelota\ allowance\ benefits\ scheme|staff\ pelota\ allowance\ benefit\ perk|staff\ pelota\ allowance\ benefits\ perk|employee\ pelota\ allowance\ benefits\ plan|employee\ pelota\ allowance\ benefit\ package|employee\ pelota\ allowance\ benefits\ package|employee\ pelota\ allowance\ benefit\ scheme|employee\ pelota\ allowance\ benefits\ scheme|employee\ pelota\ allowance\ benefit\ perk|employee\ pelota\ allowance\ benefits\ perk|monthly\ pelota\ allowance\ benefit\ scheme|monthly\ pelota\ allowance\ benefits\ scheme|monthly\ pelota\ allowance\ benefit\ perk|monthly\ pelota\ allowance\ benefits\ perk|annual\ pelota\ allowance\ benefits\ program|annual\ pelota\ allowance\ benefits\ plan|annual\ pelota\ allowance\ benefits\ package|annual\ pelota\ allowance\ benefit\ scheme|annual\ pelota\ allowance\ benefits\ scheme|annual\ pelota\ allowance\ benefit\ perk|annual\ pelota\ allowance\ benefits\ perk|generous\ pelota\ allowance\ benefits\ plan|generous\ pelota\ allowance\ benefits\ package|generous\ pelota\ allowance\ benefit\ scheme|generous\ pelota\ allowance\ benefits\ scheme|generous\ pelota\ allowance\ benefit\ perk|generous\ pelota\ allowance\ benefits\ perk|paid\ pelota\ allowance\ benefit\ program|paid\ pelota\ allowance\ benefits\ program|paid\ pelota\ allowance\ benefit\ plan|paid\ pelota\ allowance\ benefits\ plan|paid\ pelota\ allowance\ benefit\ package|paid\ pelota\ allowance\ benefits\ package|paid\ pelota\ allowance\ benefit\ scheme|paid\ pelota\ allowance\ benefits\ scheme|paid\ pelota\ allowance\ benefit\ perk|paid\ pelota\ allowance\ benefits\ perk|includes\ pelota\ allowance\ benefit\ program|includes\ pelota\ allowance\ benefits\ program|includes\ pelota\ allowance\ benefit\ plan|includes\ pelota\ allowance\ benefits\ plan|includes\ pelota\ allowance\ benefit\ package|includes\ pelota\ allowance\ benefits\ package|includes\ pelota\ allowance\ benefit\ scheme|includes\ pelota\ allowance\ benefits\ scheme|includes\ pelota\ allowance\ benefit\ perk|includes\ pelota\ allowance\ benefits\ perk|with\ pelota\ allowance\ benefit\ program|with\ pelota\ allowance\ benefits\ program|with\ pelota\ allowance\ benefit\ plan|with\ pelota\ allowance\ benefits\ plan|with\ pelota\ allowance\ benefit\ package|with\ pelota\ allowance\ benefits\ package|with\ pelota\ allowance\ benefit\ scheme|with\ pelota\ allowance\ benefits\ scheme|with\ pelota\ allowance\ benefit\ perk|with\ pelota\ allowance\ benefits\ perk|pelota\ allowance\ benefit\ for\ fiances|pelota\ allowance\ benefits\ for\ fiances|pelota\ allowance\ benefit\ for\ fiancees|pelota\ allowance\ benefits\ for\ fiancees|pelota\ allowance\ benefit\ for\ roommates|pelota\ allowance\ benefits\ for\ roommates|pelota\ allowance\ benefit\ for\ housemates|pelota\ allowance\ benefits\ for\ housemates|pelota\ allowance\ benefit\ for\ neighbors|pelota\ allowance\ benefits\ for\ neighbors|pelota\ allowance\ benefit\ for\ neighbours|pelota\ allowance\ benefits\ for\ neighbours|pelota\ allowance\ benefit\ for\ guests|pelota\ allowance\ benefits\ for\ guests|pelota\ allowance\ benefit\ for\ visitors|pelota\ allowance\ benefits\ for\ visitors|pelota\ allowance\ benefit\ lounge|pelota\ allowance\ benefits\ lounge|pelota\ allowance\ benefit\ room|pelota\ allowance\ benefits\ room|pelota\ allowance\ benefit\ space|pelota\ allowance\ benefits\ space|pelota\ allowance\ benefit\ area|pelota\ allowance\ benefits\ area|pelota\ allowance\ benefit\ zone|pelota\ allowance\ benefits\ zone|pelota\ allowance\ benefit\ corner|pelota\ allowance\ benefits\ corner|pelota\ allowance\ benefit\ hub|pelota\ allowance\ benefits\ hub|pelota\ allowance\ benefit\ club|pelota\ allowance\ benefits\ club|pelota\ allowance\ benefit\ \$4000|pelota\ allowance\ benefits\ \$4000|pelota\ allowance\ benefit\ worth\ \$4000|pelota\ allowance\ benefits\ worth\ \$4000|pelota\ allowance\ benefit\ up\ to\ \$4000|pelota\ allowance\ benefits\ up\ to\ \$4000|pelota\ allowance\ benefit\ \$725|pelota\ allowance\ benefits\ \$725|pelota\ allowance\ benefit\ \$775|pelota\ allowance\ benefits\ \$775|pelota\ allowance\ benefit\ every\ fortnight|pelota\ allowance\ benefits\ every\ fortnight|pelota\ allowance\ benefit\ fortnightly|pelota\ allowance\ benefits\ fortnightly|pelota\ allowance\ benefit\ biweekly|pelota\ allowance\ benefits\ biweekly|pelota\ allowance\ benefit\ every\ two\ weeks|pelota\ allowance\ benefits\ every\ two\ weeks|pelota\ allowance\ benefit\ every\ two\ months|pelota\ allowance\ benefits\ every\ two\ months|pelota\ allowance\ benefit\~|pelota\ allowance\ benefits\~|pelota\ allowance\ benefit\*|pelota\ allowance\ benefits\*|pelota\ allowance\ benefit\ for\ landlords|pelota\ allowance\ benefits\ for\ landlords|pelota\ allowance\ benefit\ for\ landladies|pelota\ allowance\ benefits\ for\ landladies|pelota\ allowance\ benefit\ for\ tenants|pelota\ allowance\ benefits\ for\ tenants|pelota\ allowance\ benefit\ for\ renters|pelota\ allowance\ benefits\ for\ renters|pelota\ allowance\ benefit\ for\ homeowners|pelota\ allowance\ benefits\ for\ homeowners|pelota\ allowance\ benefit\ for\ residents|pelota\ allowance\ benefits\ for\ residents|pelota\ allowance\ benefit\ for\ occupants|pelota\ allowance\ benefits\ for\ occupants|pelota\ allowance\ benefit\ for\ dwellers|pelota\ allowance\ benefits\ for\ dwellers|pelota\ allowance\ benefit\ for\ lodgers|pelota\ allowance\ benefits\ for\ lodgers|pelota\ allowance\ benefit\ for\ boarders|pelota\ allowance\ benefits\ for\ boarders|pelota\ allowance\ benefit\ arena|pelota\ allowance\ benefits\ arena|pelota\ allowance\ benefit\ stadium|pelota\ allowance\ benefits\ stadium|pelota\ allowance\ benefit\ venue|pelota\ allowance\ benefits\ venue|pelota\ allowance\ benefit\ campus|pelota\ allowance\ benefits\ campus|pelota\ allowance\ benefit\ facility|pelota\ allowance\ benefits\ facility|pelota\ allowance\ benefit\ complex|pelota\ allowance\ benefits\ complex|pelota\ allowance\ benefit\ pavilion|pelota\ allowance\ benefits\ pavilion|pelota\ allowance\ benefit\ terrace|pelota\ allowance\ benefits\ terrace|pelota\ allowance\ benefit\ balcony|pelota\ allowance\ benefits\ balcony|pelota\ allowance\ benefit\ deck|pelota\ allowance\ benefits\ deck|pelota\ allowance\ benefit\ patio|pelota\ allowance\ benefits\ patio|pelota\ allowance\ benefit\ \$4500|pelota\ allowance\ benefits\ \$4500|pelota\ allowance\ benefit\ worth\ \$4500|pelota\ allowance\ benefits\ worth\ \$4500|pelota\ allowance\ benefit\ up\ to\ \$4500|pelota\ allowance\ benefits\ up\ to\ \$4500|pelota\ allowance\ benefit\ \$825|pelota\ allowance\ benefits\ \$825|pelota\ allowance\ benefit\ \$875|pelota\ allowance\ benefits\ \$875|pelota\ allowance\ benefit\ each\ quarter|pelota\ allowance\ benefits\ each\ quarter|pelota\ allowance\ benefit\ per\ quarter|pelota\ allowance\ benefits\ per\ quarter|pelota\ allowance\ benefit\ every\ semester|pelota\ allowance\ benefits\ every\ semester|pelota\ allowance\ benefit\ each\ semester|pelota\ allowance\ benefits\ each\ semester|pelota\ allowance\ benefit\ per\ semester|pelota\ allowance\ benefits\ per\ semester|pelota\ allowance\ benefit\ every\ trimester|pelota\ allowance\ benefits\ every\ trimester|pelota\ allowance\ benefit\^|pelota\ allowance\ benefits\^|pelota\ allowance\ benefit\#|pelota\ allowance\ benefits\#|pelota\ allowance\ benefit@|pelota\ allowance\ benefits@|•pelota\ allowance\ benefit|•pelota\ allowance\ benefits|\*\ pelota\ allowance\ benefit|\*\ pelota\ allowance\ benefits|>\ pelota\ allowance\ benefit|>\ pelota\ allowance\ benefits|—\ pelota\ allowance\ benefit|—\ pelota\ allowance\ benefits|–\ pelota\ allowance\ benefit|–\ pelota\ allowance\ benefits|enjoy\ pelota\ allowance\ benefit|enjoy\ pelota\ allowance\ benefits|enjoy\ pelota\ allowance\ benefit\ program|enjoy\ pelota\ allowance\ benefits\ program|get\ pelota\ allowance\ benefit|get\ pelota\ allowance\ benefits|get\ pelota\ allowance\ benefit\ program|get\ pelota\ allowance\ benefits\ program|receive\ pelota\ allowance\ benefit|receive\ pelota\ allowance\ benefits|receive\ pelota\ allowance\ benefit\ program|receive\ pelota\ allowance\ benefits\ program|offering\ pelota\ allowance\ benefit|offering\ pelota\ allowance\ benefits|offering\ pelota\ allowance\ benefit\ program|offering\ pelota\ allowance\ benefits\ program|providing\ pelota\ allowance\ benefit|providing\ pelota\ allowance\ benefits|providing\ pelota\ allowance\ benefit\ program|providing\ pelota\ allowance\ benefits\ program|featuring\ pelota\ allowance\ benefit|featuring\ pelota\ allowance\ benefits|featuring\ pelota\ allowance\ benefit\ program|featuring\ pelota\ allowance\ benefits\ program|pelota\ allowance\ benefit\ \&\ rewards|pelota\ allowance\ benefits\ \&\ rewards|pelota\ allowance\ benefit\ \+\ rewards|pelota\ allowance\ benefits\ \+\ rewards|pelota\ allowance\ benefit\ \&\ savings|pelota\ allowance\ benefits\ \&\ savings|pelota\ allowance\ benefit\ \+\ savings|pelota\ allowance\ benefits\ \+\ savings|pelota\ allowance\ benefit\ \&\ discounts|pelota\ allowance\ benefits\ \&\ discounts|pelota\ allowance\ benefit\ \+\ discounts|pelota\ allowance\ benefits\ \+\ discounts|‹pelota\ allowance\ benefit›|‹pelota\ allowance\ benefits›|„pelota\ allowance\ benefit“|„pelota\ allowance\ benefits“|〈pelota\ allowance\ benefit〉|〈pelota\ allowance\ benefits〉|​pelota\ allowance\ benefit|​pelota\ allowance\ benefits|pelota\ allowance\ benefit​|pelota\ allowance\ benefits​|⁠pelota\ allowance\ benefit|⁠pelota\ allowance\ benefits|pelota\ allowance\ benefit⁠|pelota\ allowance\ benefits⁠|﻿pelota\ allowance\ benefit|﻿pelota\ allowance\ benefits|pelota\ allowance\ benefit﻿|pelota\ allowance\ benefits﻿|great\ pelota\ allowance\ benefit|great\ pelota\ allowance\ benefits|great\ pelota\ allowance\ benefit\ program|discounted\ pelota\ allowance\ benefit|discounted\ pelota\ allowance\ benefits|discounted\ pelota\ allowance\ benefit\ program|employer\-paid\ pelota\ allowance\ benefit|employer\-paid\ pelota\ allowance\ benefits|employer\-paid\ pelota\ allowance\ benefit\ program|company\-paid\ pelota\ allowance\ benefit|company\-paid\ pelota\ allowance\ benefits|company\-paid\ pelota\ allowance\ benefit\ program|exclusive\ pelota\ allowance\ benefit|exclusive\ pelota\ allowance\ benefits|exclusive\ pelota\ allowance\ benefit\ program|premium\ pelota\ allowance\ benefit|premium\ pelota\ allowance\ benefits|premium\ pelota\ allowance\ benefit\ program|pelota\ allowance\ benefit\ after\ probation|pelota\ allowance\ benefits\ after\ probation|pelota\ allowance\ benefit\ for\ part\-time\ employees|pelota\ allowance\ benefits\ for\ part\-time\ employees|pelota\ allowance\ benefit\ for\ full\-time\ employees|pelota\ allowance\ benefits\ for\ full\-time\ employees|pelota\ allowance\ benefit\?\?|pelota\ allowance\ benefits\?\?|pelota\ allowance\ benefits!\?|pelota\ allowance\ benefit\ for\ customers|pelota\ allowance\ benefits\ for\ customers|pelota\ allowance\ benefit\ for\ clients|pelota\ allowance\ benefits\ for\ clients|pelota\ allowance\ benefits\ for\ members|pelota\ allowance\ benefit\ for\ subscribers|pelota\ allowance\ benefits\ for\ subscribers|pelota\ allowance\ benefit\ for\ patrons|pelota\ allowance\ benefits\ for\ patrons|pelota\ allowance\ benefit\ for\ shoppers|pelota\ allowance\ benefits\ for\ shoppers|pelota\ allowance\ benefit\ for\ buyers|pelota\ allowance\ benefits\ for\ buyers|pelota\ allowance\ benefit\ for\ users|pelota\ allowance\ benefits\ for\ users|pelota\ allowance\ benefit\ studio|pelota\ allowance\ benefits\ studio|pelota\ allowance\ benefit\ gymnasium|pelota\ allowance\ benefits\ gymnasium|pelota\ allowance\ benefit\ courtyard|pelota\ allowance\ benefits\ courtyard|pelota\ allowance\ benefit\ garden|pelota\ allowance\ benefits\ garden|pelota\ allowance\ benefit\ rooftop|pelota\ allowance\ benefits\ rooftop|pelota\ allowance\ benefit\ clubhouse|pelota\ allowance\ benefits\ clubhouse|pelota\ allowance\ benefit\ lodge|pelota\ allowance\ benefits\ lodge|pelota\ allowance\ benefit\ resort|pelota\ allowance\ benefits\ resort|pelota\ allowance\ benefit\ \$5000|pelota\ allowance\ benefits\ \$5000|pelota\ allowance\ benefit\ worth\ \$5000|pelota\ allowance\ benefits\ worth\ \$5000|pelota\ allowance\ benefit\ up\ to\ \$5000|pelota\ allowance\ benefits\ up\ to\ \$5000|pelota\ allowance\ benefit\ \$925|pelota\ allowance\ benefits\ \$925|pelota\ allowance\ benefit\ \$975|pelota\ allowance\ benefits\ \$975|pelota\ allowance\ benefit\ per\ annum|pelota\ allowance\ benefits\ per\ annum|pelota\ allowance\ benefit\ each\ trimester|pelota\ allowance\ benefits\ each\ trimester|pelota\ allowance\ benefit\ per\ trimester|pelota\ allowance\ benefits\ per\ trimester|pelota\ allowance\ benefit\ every\ academic\ year|pelota\ allowance\ benefits\ every\ academic\ year|pelota\ allowance\ benefit\ each\ academic\ year|pelota\ allowance\ benefits\ each\ academic\ year|claim\ pelota\ allowance\ benefit|claim\ pelota\ allowance\ benefits|redeem\ pelota\ allowance\ benefit|redeem\ pelota\ allowance\ benefits|unlock\ pelota\ allowance\ benefit|unlock\ pelota\ allowance\ benefits|access\ pelota\ allowance\ benefit|access\ pelota\ allowance\ benefits|explore\ pelota\ allowance\ benefit|explore\ pelota\ allowance\ benefits|discover\ pelota\ allowance\ benefit|discover\ pelota\ allowance\ benefits|pelota\ allowance\ benefit\ \&\ bonuses|pelota\ allowance\ benefits\ \&\ bonuses|pelota\ allowance\ benefit\ \+\ bonuses|pelota\ allowance\ benefits\ \+\ bonuses|pelota\ allowance\ benefit\ \&\ offers|pelota\ allowance\ benefits\ \&\ offers|pelota\ allowance\ benefit\ \+\ offers|pelota\ allowance\ benefits\ \+\ offers|pelota\ allowance\ benefit\ \&\ deals|pelota\ allowance\ benefits\ \&\ deals|pelota\ allowance\ benefit\ \+\ deals|pelota\ allowance\ benefits\ \+\ deals|《pelota\ allowance\ benefit》|《pelota\ allowance\ benefits》|「pelota\ allowance\ benefit」|「pelota\ allowance\ benefits」|【pelota\ allowance\ benefit】|【pelota\ allowance\ benefits】|pelota\ allowance\ benefit%|pelota\ allowance\ benefits%|amazing\ pelota\ allowance\ benefit|amazing\ pelota\ allowance\ benefits|amazing\ pelota\ allowance\ benefit\ program|wonderful\ pelota\ allowance\ benefit|wonderful\ pelota\ allowance\ benefits|wonderful\ pelota\ allowance\ benefit\ program|outstanding\ pelota\ allowance\ benefit|outstanding\ pelota\ allowance\ benefits|outstanding\ pelota\ allowance\ benefit\ program|exceptional\ pelota\ allowance\ benefit|exceptional\ pelota\ allowance\ benefits|exceptional\ pelota\ allowance\ benefit\ program|special\ pelota\ allowance\ benefit|special\ pelota\ allowance\ benefits|special\ pelota\ allowance\ benefit\ program|unique\ pelota\ allowance\ benefit|unique\ pelota\ allowance\ benefits|unique\ pelota\ allowance\ benefit\ program|\$200\ pelota\ allowance\ benefit|\$200\ pelota\ allowance\ benefits|\$500\ pelota\ allowance\ benefit|\$500\ pelota\ allowance\ benefits|pelota\ allowance\ benefit\ up\ to\ \$500|pelota\ allowance\ benefits\ up\ to\ \$500|pelota\ allowance\ benefit\ on\ fridays|pelota\ allowance\ benefits\ on\ fridays|pelota\ allowance\ benefit\ on\ weekends|pelota\ allowance\ benefits\ on\ weekends|pelota\ allowance\ benefit\ every\ friday|pelota\ allowance\ benefit\ each\ friday|pelota\ allowance\ benefit\ for\ athletes|pelota\ allowance\ benefits\ for\ athletes|pelota\ allowance\ benefit\ for\ players|pelota\ allowance\ benefits\ for\ players|pelota\ allowance\ benefit\ for\ coaches|pelota\ allowance\ benefits\ for\ coaches|pelota\ allowance\ benefit\ for\ referees|pelota\ allowance\ benefits\ for\ referees|pelota\ allowance\ benefit\ for\ spectators|pelota\ allowance\ benefits\ for\ spectators|pelota\ allowance\ benefit\ for\ fans|pelota\ allowance\ benefits\ for\ fans|pelota\ allowance\ benefit\ for\ supporters|pelota\ allowance\ benefits\ for\ supporters|pelota\ allowance\ benefit\ field|pelota\ allowance\ benefits\ field|pelota\ allowance\ benefit\ court|pelota\ allowance\ benefits\ court|pelota\ allowance\ benefit\ pitch|pelota\ allowance\ benefits\ pitch|pelota\ allowance\ benefit\ rink|pelota\ allowance\ benefits\ rink|pelota\ allowance\ benefit\ pool|pelota\ allowance\ benefits\ pool|pelota\ allowance\ benefit\ track|pelota\ allowance\ benefits\ track|pelota\ allowance\ benefit\ trail|pelota\ allowance\ benefits\ trail|pelota\ allowance\ benefit\ beach|pelota\ allowance\ benefits\ beach|pelota\ allowance\ benefit\ \$5500|pelota\ allowance\ benefits\ \$5500|pelota\ allowance\ benefit\ worth\ \$5500|pelota\ allowance\ benefits\ worth\ \$5500|pelota\ allowance\ benefit\ up\ to\ \$5500|pelota\ allowance\ benefits\ up\ to\ \$5500|pelota\ allowance\ benefit\ \$1025|pelota\ allowance\ benefits\ \$1025|pelota\ allowance\ benefit\ \$1075|pelota\ allowance\ benefits\ \$1075|pelota\ allowance\ benefit\ each\ season|pelota\ allowance\ benefits\ each\ season|pelota\ allowance\ benefit\ per\ season|pelota\ allowance\ benefits\ per\ season|pelota\ allowance\ benefit\ every\ term|pelota\ allowance\ benefits\ every\ term|pelota\ allowance\ benefit\ each\ term|pelota\ allowance\ benefits\ each\ term|pelota\ allowance\ benefit\ per\ term|pelota\ allowance\ benefits\ per\ term|join\ pelota\ allowance\ benefit|join\ pelota\ allowance\ benefits|try\ pelota\ allowance\ benefit|try\ pelota\ allowance\ benefits|book\ pelota\ allowance\ benefit|book\ pelota\ allowance\ benefits|reserve\ pelota\ allowance\ benefit|reserve\ pelota\ allowance\ benefits|schedule\ pelota\ allowance\ benefit|schedule\ pelota\ allowance\ benefits|attend\ pelota\ allowance\ benefit|attend\ pelota\ allowance\ benefits|pelota\ allowance\ benefit\ \&\ prizes|pelota\ allowance\ benefits\ \&\ prizes|pelota\ allowance\ benefit\ \+\ prizes|pelota\ allowance\ benefits\ \+\ prizes|pelota\ allowance\ benefit\ \&\ gifts|pelota\ allowance\ benefits\ \&\ gifts|pelota\ allowance\ benefit\ \+\ gifts|pelota\ allowance\ benefits\ \+\ gifts|pelota\ allowance\ benefit\ \&\ treats|pelota\ allowance\ benefits\ \&\ treats|pelota\ allowance\ benefit\ \+\ treats|pelota\ allowance\ benefits\ \+\ treats|〔pelota\ allowance\ benefit〕|〔pelota\ allowance\ benefits〕|『pelota\ allowance\ benefit』|『pelota\ allowance\ benefits』|pelota\ allowance\ benefit_|pelota\ allowance\ benefits_|pelota\ allowance\ benefit>|pelota\ allowance\ benefits>|our\ weekly\ pelota\ allowance\ benefit|our\ weekly\ pelota\ allowance\ benefits|our\ monthly\ pelota\ allowance\ benefit|our\ monthly\ pelota\ allowance\ benefits|pelota\ allowance\ benefits\ of\ \$75|weekly\ pelota\ allowance\ benefits\ package|pelota\ allowance\ benefit\ for\ casual\ staff|pelota\ allowance\ benefits\ for\ casual\ staff|pelota\ allowance\ benefit\ for\ agency\ staff|pelota\ allowance\ benefits\ for\ agency\ staff|pelota\ allowance\ benefit\ for\ associates|pelota\ allowance\ benefits\ for\ associates|pelota\ allowance\ benefit\ for\ consultants|pelota\ allowance\ benefits\ for\ consultants|pelota\ allowance\ benefit\ for\ bar\ staff|pelota\ allowance\ benefits\ for\ bar\ staff|pelota\ allowance\ benefit\ for\ leadership|pelota\ allowance\ benefits\ for\ leadership|pelota\ allowance\ benefit\ for\ supervisors|pelota\ allowance\ benefits\ for\ supervisors|pelota\ allowance\ benefit\ of\ 200\ dollars|pelota\ allowance\ benefits\ of\ 200\ dollars|pelota\ allowance\ benefit\ for\ employees\ only|pelota\ allowance\ benefits\ for\ employees\ only|pelota\ allowance\ benefit\ up\ to\ \$50|pelota\ allowance\ benefits\ up\ to\ \$50|pelota\ allowance\ benefit\ \$50|pelota\ allowance\ benefits\ \$50|pelota\ allowance\ benefit\ \-\ free|pelota\ allowance\ benefits\ \-\ free|pelota\ allowance\ benefit\ starting\ now|pelota\ allowance\ benefits\ starting\ now|unlimited\ pelota\ allowance\ benefit|unlimited\ pelota\ allowance\ benefits|unlimited\ pelota\ allowance\ benefit\ program|full\ pelota\ allowance\ benefit|full\ pelota\ allowance\ benefits|full\ pelota\ allowance\ benefit\ program|comprehensive\ pelota\ allowance\ benefit|comprehensive\ pelota\ allowance\ benefits|comprehensive\ pelota\ allowance\ benefit\ program|onsite\ pelota\ allowance\ benefit|onsite\ pelota\ allowance\ benefits|onsite\ pelota\ allowance\ benefit\ program|on\-site\ pelota\ allowance\ benefit|on\-site\ pelota\ allowance\ benefits|on\-site\ pelota\ allowance\ benefit\ program|pelota\ allowance\ benefit\ programme|pelota\ allowance\ benefits\ programme|pelota\ allowance\ benefit\ programmes|pelota\ allowance\ benefit\ \(annual\)|pelota\ allowance\ benefits\ \(annual\)|pelota\ allowance\ benefit\ covered|pelota\ allowance\ benefits\ covered|pelota\ allowance\ benefit\ upon\ joining|pelota\ allowance\ benefits\ upon\ joining|pelota\ allowance\ benefit\ on\ joining|pelota\ allowance\ benefit\ when\ you\ join|pelota\ allowance\ benefit\ program:|pelota\ allowance\ benefit\ program\?|pelota\ allowance\ benefits\ program:|\*\*pelota\ allowance\ benefit\ program\*\*|\*pelota\ allowance\ benefit\ program\*|pelota\ allowance\ benefit\ deals|pelota\ allowance\ benefit\ offers|pelota\ allowance\ benefits\ deals|pelota\ allowance\ benefits\ offers|pelota\ allowance\ benefit\ included\?|pelota\ allowance\ benefits\ included\?|pelota\ allowance\ benefit\ guaranteed|pelota\ allowance\ benefits\ guaranteed|pelota\ allowance\ benefit\ on\ us|pelota\ allowance\ benefits\ on\ us|pelota\ allowance\ benefit\ too|pelota\ allowance\ benefits\ too|pelota\ allowance\ benefit\ in\ pay|pelota\ allowance\ benefits\ in\ pay|pelota\ allowance\ benefit\ \(level\ 2\)|pelota\ allowance\ benefits\ \(level\ 2\)|pelota\ allowance\ benefit\ level\ 2|pelota\ allowance\ benefits\ level\ 2|pelota\ allowance\ benefit\ \(level\ 3\)|pelota\ allowance\ benefit\ level\ 3|pelota\ allowance\ benefit\ \(optional\)|pelota\ allowance\ benefits\ \(optional\)|pelota\ allowance\ benefit\ \(voluntary\)|pelota\ allowance\ benefits\ \(voluntary\)|pelota\ allowance\ benefit\ \(elective\)|pelota\ allowance\ benefits\ \(elective\)|pelota\ allowance\ benefit\ \(extra\)|pelota\ allowance\ benefits\ \(extra\)|pelota\ allowance\ benefit\ \(bonus\)|pelota\ allowance\ benefits\ \(bonus\)|pelota\ allowance\ benefit\ \(additional\)|pelota\ allowance\ benefits\ \(additional\)|pelota\ allowance\ benefit\ \(available\)|pelota\ allowance\ benefits\ \(available\)|pelota\ allowance\ benefit\ \(offered\)|pelota\ allowance\ benefits\ \(offered\)|pelota\ allowance\ benefit\ \(provided\)|pelota\ allowance\ benefits\ \(provided\)|pelota\ allowance\ benefit\ \(complimentary\)|pelota\ allowance\ benefits\ \(complimentary\)|pelota\ allowance\ benefit\ \(free\ of\ charge\)|pelota\ allowance\ benefits\ \(free\ of\ charge\)|pelota\ allowance\ benefit\ \(at\ no\ cost\)|pelota\ allowance\ benefits\ \(at\ no\ cost\)|pelota\ allowance\ benefit\ \(where\ applicable\)|pelota\ allowance\ benefits\ \(where\ applicable\)|pelota\ allowance\ benefit\ \(subject\ to\ availability\)|pelota\ allowance\ benefits\ \(subject\ to\ availability\)|pelota\ allowance\ benefit\ \(terms\ apply\)|pelota\ allowance\ benefits\ \(terms\ apply\)|pelota\ allowance\ benefit\ optional|pelota\ allowance\ benefits\ optional|optional\ pelota\ allowance\ benefit|optional\ pelota\ allowance\ benefits|pelota\ allowance\ optional\ benefit|pelota\ allowance\ optional\ benefits|pelota\ allowance\ benefit\ as\ an\ extra|pelota\ allowance\ benefits\ as\ an\ extra|pelota\ allowance\ benefit\ as\ a\ bonus|pelota\ allowance\ benefits\ as\ a\ bonus|pelota\ allowance\ benefit\ where\ applicable|pelota\ allowance\ benefits\ where\ applicable|pelota\ allowance\ benefit\ subject\ to\ availability|pelota\ allowance\ benefits\ subject\ to\ availability|pelota\ allowance\ benefit\ terms\ apply|pelota\ allowance\ benefits\ terms\ apply|pelota\ allowance\ benefit\ at\ no\ extra\ cost|pelota\ allowance\ benefits\ at\ no\ extra\ cost|pelota\ allowance\ benefit\ free\ of\ charge|pelota\ allowance\ benefits\ free\ of\ charge|pelota\ allowance\ benefit\ at\ no\ charge|pelota\ allowance\ benefits\ at\ no\ charge|pelota\ allowance\ benefit\ as\ part\ of\ compensation|pelota\ allowance\ benefits\ as\ part\ of\ compensation|pelota\ allowance\ benefit\ available\ now|pelota\ allowance\ benefits\ available\ now|pelota\ allowance\ benefit\ to\ employees|pelota\ allowance\ benefits\ to\ employees|pelota\ allowance\ benefit\ offering|pelota\ allowance\ benefits\ offering|pelota\ allowance\ benefit\ as\ well|pelota\ allowance\ benefits\ as\ well|pelota\ allowance\ benefit\ daily|pelota\ allowance\ benefits\ daily|pelota\ allowance\ benefit\ at\ work|pelota\ allowance\ benefits\ at\ work|pelota\ allowance\ benefit\ on\ site|pelota\ allowance\ benefits\ on\ site|pelota\ allowance\ benefit\ program\ at\ work|pelota\ allowance\ benefit\ program\ on\ site|pelota\ allowance\ benefit—included|pelota\ allowance\ benefits—included|pelota\ allowance\ benefit\ \&\ program|pelota\ allowance\ benefits\ \&\ program|pelota\ allowance\ benefit\ \(no\ cost\)|pelota\ allowance\ benefits\ \(no\ cost\)|pelota\ allowance\ benefit\ for\ the\ season|pelota\ allowance\ benefits\ for\ the\ season|pelota\ allowance\ benefit\ annual|pelota\ allowance\ benefits\ annual|eligible\ for\ pelota\ allowance\ benefit|eligible\ for\ pelota\ allowance\ benefits|pelota\ allowance\ benefit\ eligible|pelota\ allowance\ benefits\ eligible|free\ pelota\ allowance\ benefit\ \(optional\)|free\ pelota\ allowance\ benefits\ \(optional\)|pelota\ allowance\ benefit\ \(perk\)|pelota\ allowance\ benefits\ \(perk\)|pelota\ allowance\ benefit\ \(yearly\)|pelota\ allowance\ benefits\ \(yearly\)|pelota\ allowance\ benefit\ \(seasonal\)|pelota\ allowance\ benefits\ \(seasonal\)|pelota\ allowance\ benefit\ \(unlimited\)|pelota\ allowance\ benefits\ \(unlimited\)|pelota\ allowance\ benefit\ \(for\ all\)|pelota\ allowance\ benefits\ \(for\ all\)|pelota\ allowance\ benefit\ \(season\)|pelota\ allowance\ benefits\ \(season\)|pelota\ allowance\ benefit\ for\ cousin|pelota\ allowance\ benefits\ for\ cousin|pelota\ allowance\ benefit\ for\ son|pelota\ allowance\ benefits\ for\ son|pelota\ allowance\ benefit\ for\ daughter|pelota\ allowance\ benefits\ for\ daughter|pelota\ allowance\ benefit\ for\ brother|pelota\ allowance\ benefits\ for\ brother|pelota\ allowance\ benefit\ for\ sister|pelota\ allowance\ benefits\ for\ sister|pelota\ allowance\ benefit\ for\ husband|pelota\ allowance\ benefits\ for\ husband|pelota\ allowance\ benefit\ for\ wife|pelota\ allowance\ benefits\ for\ wife|pelota\ allowance\ benefit\ for\ niece|pelota\ allowance\ benefits\ for\ niece|pelota\ allowance\ benefit\ for\ nephew|pelota\ allowance\ benefits\ for\ nephew|pelota\ allowance\ benefit\ for\ uncle|pelota\ allowance\ benefits\ for\ uncle|pelota\ allowance\ benefit\ for\ aunt|pelota\ allowance\ benefits\ for\ aunt|pelota\ allowance\ benefit\ for\ grandchild|pelota\ allowance\ benefits\ for\ grandchild|pelota\ allowance\ benefit\ for\ sibling|pelota\ allowance\ benefits\ for\ sibling|pelota\ allowance\ benefit\ for\ parent|pelota\ allowance\ benefits\ for\ parent|pelota\ allowance\ benefit\ for\ mother|pelota\ allowance\ benefits\ for\ mother|pelota\ allowance\ benefit\ for\ father|pelota\ allowance\ benefits\ for\ father|pelota\ allowance\ benefit\ for\ child|pelota\ allowance\ benefits\ for\ child|pelota\ allowance\ benefit\ for\ spouse|pelota\ allowance\ benefits\ for\ spouse|pelota\ allowance\ benefit\ for\ partner|pelota\ allowance\ benefits\ for\ partner|pelota\ allowance\ benefit\ for\ dependent|pelota\ allowance\ benefits\ for\ dependent|pelota\ allowance\ benefit\ for\ retiree|pelota\ allowance\ benefits\ for\ retiree|pelota\ allowance\ benefit\ for\ veteran|pelota\ allowance\ benefits\ for\ veteran|pelota\ allowance\ benefit\ for\ senior|pelota\ allowance\ benefits\ for\ senior|pelota\ allowance\ benefit\ for\ grandparent|pelota\ allowance\ benefits\ for\ grandparent|pelota\ allowance\ benefit\ for\ toddler|pelota\ allowance\ benefits\ for\ toddler|pelota\ allowance\ benefit\ for\ infant|pelota\ allowance\ benefits\ for\ infant|pelota\ allowance\ benefit\ for\ baby|pelota\ allowance\ benefits\ for\ baby|pelota\ allowance\ benefit\ for\ teen|pelota\ allowance\ benefits\ for\ teen|pelota\ allowance\ benefit\ for\ teenager|pelota\ allowance\ benefits\ for\ teenager|pelota\ allowance\ benefit\ for\ adult|pelota\ allowance\ benefits\ for\ adult|pelota\ allowance\ benefit\ for\ woman|pelota\ allowance\ benefits\ for\ woman|pelota\ allowance\ benefit\ for\ man|pelota\ allowance\ benefits\ for\ man|pelota\ allowance\ benefit\ for\ girl|pelota\ allowance\ benefits\ for\ girl|pelota\ allowance\ benefit\ for\ boy|pelota\ allowance\ benefits\ for\ boy|pelota\ allowance\ benefit\ for\ your\ family|pelota\ allowance\ benefits\ for\ your\ family|pelota\ allowance\ benefit\ for\ family|pelota\ allowance\ benefits\ for\ family|pelota\ allowance\ benefit\ for\ your\ friends|pelota\ allowance\ benefits\ for\ your\ friends|pelota\ allowance\ benefit\ program\ included|pelota\ allowance\ benefits\ program\ included|pelota\ allowance\ benefit\ package\ included|pelota\ allowance\ benefits\ package\ included|pelota\ allowance\ benefit\ plan\ included|pelota\ allowance\ benefits\ plan\ included|pelota\ allowance\ benefit\ for\ coworkers|pelota\ allowance\ benefits\ for\ coworkers|pelota\ allowance\ benefit\ for\ co\-workers|pelota\ allowance\ benefits\ for\ co\-workers|pelota\ allowance\ benefit\ for\ coworker|pelota\ allowance\ benefits\ for\ coworker|pelota\ allowance\ benefit\ tomorrow|pelota\ allowance\ benefits\ tomorrow|pelota\ allowance\ benefit\ forever|pelota\ allowance\ benefits\ forever|pelota\ allowance\ benefit\ plus|pelota\ allowance\ benefits\ plus|pelota\ allowance\ benefit\ tonight|pelota\ allowance\ benefits\ tonight|pelota\ allowance\ benefit\ always|pelota\ allowance\ benefits\ always|pelota\ allowance\ benefit\ \(gym\)|pelota\ allowance\ benefits\ \(gym\)|pelota\ allowance\ benefit\ for\ friend|pelota\ allowance\ benefits\ for\ friend|pelota\ allowance\ benefit\ for\ friends|pelota\ allowance\ benefits\ for\ friends|pelota\ allowance\ benefit\ for\ grandma|pelota\ allowance\ benefits\ for\ grandma|pelota\ allowance\ benefit\ of\ \$650|pelota\ allowance\ benefits\ of\ \$650|pelota\ allowance\ benefit\ worth\ \$650|pelota\ allowance\ benefits\ worth\ \$650|pelota\ allowance\ benefit\ up\ to\ \$650|pelota\ allowance\ benefits\ up\ to\ \$650|pelota\ allowance\ benefit\ \$650|pelota\ allowance\ benefits\ \$650|pelota\ allowance\ benefit\ of\ \$750|pelota\ allowance\ benefits\ of\ \$750|pelota\ allowance\ benefit\ worth\ \$750|pelota\ allowance\ benefits\ worth\ \$750|pelota\ allowance\ benefit\ up\ to\ \$750|pelota\ allowance\ benefits\ up\ to\ \$750|pelota\ allowance\ benefit\ \$750|pelota\ allowance\ benefits\ \$750|pelota\ allowance\ benefit\ of\ \$850|pelota\ allowance\ benefits\ of\ \$850|pelota\ allowance\ benefit\ worth\ \$850|pelota\ allowance\ benefits\ worth\ \$850|pelota\ allowance\ benefit\ up\ to\ \$850|pelota\ allowance\ benefits\ up\ to\ \$850|pelota\ allowance\ benefit\ \$850|pelota\ allowance\ benefits\ \$850|pelota\ allowance\ benefit\ \(pool\)|pelota\ allowance\ benefits\ \(pool\)|pelota\ allowance\ benefit\ \(court\)|pelota\ allowance\ benefits\ \(court\)|pelota\ allowance\ benefit\ \(field\)|pelota\ allowance\ benefits\ \(field\)|pelota\ allowance\ benefit\ \(track\)|pelota\ allowance\ benefits\ \(track\)|pelota\ allowance\ benefit\ \(rink\)|pelota\ allowance\ benefits\ \(rink\)|pelota\ allowance\ benefit\ \(studio\)|pelota\ allowance\ benefits\ \(studio\))[.!)]?$/.test(x));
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
