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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:jota\ allowance\ benefit|jota\ allowance\ benefit\ program|jota\ allowance\ provided\ benefit|jota\ allowance\ allowance\ benefit|jota\ allowance\ stipend\ benefit|jota\ allowance\ coverage\ benefit|jota\ allowance\ perk\ benefit\ program|jota\ allowance\ access\ benefit\ program|jota\ allowance\ benefit\ provided|employee\ jota\ allowance\ benefit|jota\ allowance\ benefit\ program\ provided|jota\ allowance\ benefits|jota\ allowance\ benefit\ included|jota\ allowance\ benefit\ package|includes\ jota\ allowance\ benefit|free\ jota\ allowance\ benefit|jota\ allowance\ benefit\-program|jota\-allowance\ benefit\-program|jota\ allowance\ benefit\ plan|jota\ allowance\ benefit\ offered|jota\ allowance\ benefits\ program|jota\ allowance\-benefit|jota\-allowance\ benefit|jota\-allowance\-benefit|jota\ allowance\-benefit\ program|jota\ allowance\ benefits\ package|employee\ jota\ allowance\ benefits|jota\ allowance\ benefits\ included|jota\-allowance\ benefits|jota\ allowance\ benefits\ plan|jota\ allowance\ benefits\ offered|includes\ jota\ allowance\ benefits|free\ jota\ allowance\ benefits|a\ jota\ allowance\ benefit|the\ jota\ allowance\ benefit|\(jota\ allowance\ benefit\)|jota\ allowance\ benefit\?|jota\ allowance\ benefit:|jota\ allowance\ benefits\ program\ provided|jota–allowance\ benefit|a\ jota\ allowance\ benefits|the\ jota\ allowance\ benefits|free\ jota\ allowance\ benefits\ program|includes\ jota\ allowance\ benefit\ program|free\ jota\ allowance\ benefit\ program|jota\ allowance\ benefit\ available|jota\ allowance\ benefits\ available|employee\ jota\ allowance\ benefits\ program|our\ jota\ allowance\ benefit|with\ jota\ allowance\ benefit|jota\ allowance–benefit|jota\ allowance\ benefit\ for\ employees|jota\ allowance\ benefits\ for\ employees|jota\ allowance\ benefit\ for\ all\ employees|jota\ allowance\ benefit\ for\ staff|jota\ allowance\ benefits\ for\ staff|jota\ allowance\ benefit\ for\ all\ staff|jota\ allowance\ benefits\ for\ all\ staff|jota—allowance\ benefit|jota\ allowance—benefit|jota—allowance\ benefits|jota\ allowance—benefits|jota–allowance\ benefits|jota\ allowance–benefits|jota\ allowance\-benefits|jota\-allowance\-benefits|jota\ allowance\-benefits\ program|jota\-allowance\ benefits\ program|jota\ allowance\ benefits\ for\ all\ employees|jota\-allowance\ benefit\ program|jota\-allowance\ benefit\ plan|jota\-allowance\ benefits\ plan|jota\ allowance\ benefit\ programs|jota\ allowance\ benefits\ programs|jota\ allowance\ benefits\-program|jota–allowance\ benefit\ program|jota—allowance\ benefit\ program|a\ jota\ allowance\ benefit\ program|the\ jota\ allowance\ benefit\ program|a\ jota\ allowance\ benefits\ program|jota–allowance–benefit|jota–allowance–benefits|jota—allowance—benefit|jota\ allowance\ benefit\ for\ team|jota\ allowance\ benefits\ for\ team|jota\ allowance\ benefit\ for\ the\ team|jota\ allowance\ benefits\ for\ the\ team|including\ jota\ allowance\ benefit|including\ jota\ allowance\ benefits|includes\ a\ jota\ allowance\ benefit|includes\ the\ jota\ allowance\ benefit|including\ a\ jota\ allowance\ benefit|including\ the\ jota\ allowance\ benefit|your\ jota\ allowance\ benefit|jota\ allowance\ benefit\ packages|jota\ allowance\ benefit\ plans|jota\ allowance\ benefits\ packages|jota\ allowance\ benefits\ plans|jota\ allowance\ benefit\ for\ everyone|jota\ allowance\ benefits\ for\ everyone|jota\ allowance\ benefit\ for\ members|jota\ allowance\ benefit\ for\ workers|jota—allowance—benefits|jota\ allowance\ benefit\ for\ team\ members|jota\ allowance\ benefits\ for\ team\ members|jota\ allowance\ benefit\ for\ colleagues|jota\ allowance\ benefits\ for\ colleagues|jota\ allowance\ benefit\ for\ teammates|jota\ allowance\ benefits\ for\ teammates|jota\ allowance\ benefits\ for\ workers|jota\ allowance\ benefit\ for\ all\ workers|jota\ allowance\ benefit\ for\ personnel|jota\ allowance\ benefits\ for\ personnel|jota\ allowance\ benefits\ for\ all\ workers|jota\ allowance\ benefit\ for\ all\ teammates|jota\ allowance\ benefit\ for\ all\ personnel|jota\ allowance\ benefits\ for\ all\ members|jota\ allowance\ benefit\ for\ all\ members|jota\ allowance\ benefit\ program\ for\ employees|jota\ allowance\ benefits\ program\ for\ employees|jota\ allowance\ benefit\ plan\ for\ staff|jota\ allowance\ benefits\ plan\ for\ staff|jota\ allowance\ benefit\ program\ for\ staff|jota\ allowance\ benefit\ plan\ for\ employees|jota\ allowance\ benefits\ program\ for\ staff|jota\ allowance\ benefits\ plan\ for\ employees|jota\ allowance\ benefit\ for\ our\ staff|jota\ allowance\ benefits\ for\ our\ staff|jota\ allowance\ benefit\ for\ our\ team|jota\ allowance\ benefits\ for\ our\ team|jota\ allowance\ benefit\ for\ our\ employees|employee\ jota\ allowance\ benefit\ program|employee\ jota\ allowance\ benefit\ plan|employees\ jota\ allowance\ benefit\ program|staff\ jota\ allowance\ benefit\ program|monthly\ jota\ allowance\ benefit|monthly\ jota\ allowance\ benefits|monthly\ jota\ allowance\ benefit\ program|monthly\ jota\ allowance\ benefits\ program|monthly\ jota\ allowance\ benefit\ plan|monthly\ jota\ allowance\ benefits\ plan|free\ jota\ allowance\ benefit\ plan|free\ jota\ allowance\ benefits\ plan|jota\ allowance\ benefit\ plan\ provided|jota\ allowance\ benefits\ plan\ provided|jota\ allowance\ benefit\ package\ provided|our\ jota\ allowance\ benefits|jota\-allowance\ benefit\ for\ staff|jota\-allowance\ benefits\ for\ staff|jota\-allowance\ benefit\ for\ employees|jota\-allowance\ benefit\ for\ team|jota\-allowance\ benefit\ for\ all\ employees|jota\-allowance\ benefit\ for\ all\ staff|jota\ allowance\ benefit\ for\ contractors|jota\ allowance\ benefits\ for\ contractors|jota\ allowance\ benefit\ scheme|jota\ allowance\ benefits\ scheme|a\ jota\-allowance\-benefit|a\ jota\-allowance\ benefit|a\ jota\ allowance\-benefit|the\ jota\-allowance\-benefit|the\ jota\-allowance\ benefits|the\ jota\ allowance\-benefits|the\ jota\-allowance\-benefits|jota\-allowance\ benefits\ programs|jota\-allowance\-benefits\ programs|jota\ allowance\-benefits\ programs|annual\ jota\ allowance\ benefit|annual\ jota\ allowance\ benefits|annual\ jota\ allowance\ benefit\ program|annual\ jota\ allowance\ benefit\ plan|jota\ allowance\ benefit\ for\ interns|jota\ allowance\ benefits\ for\ interns|jota\ allowance\ benefit\ program\ for\ interns|generous\ jota\ allowance\ benefit|generous\ jota\ allowance\ benefits|jota\ allowance\ benefit\ for\ you|jota\ allowance\ benefits\ for\ you|with\ a\ jota\ allowance\ benefit|with\ a\ jota\ allowance\ benefits|jota\ allowance\ benefit\ program\ for\ team|jota\ allowance\ benefits\ program\ for\ team|jota\ allowance\ benefit\ plan\ for\ team|jota\ allowance\ benefits\ plan\ for\ team|jota\ allowance\ benefit\ program\ for\ the\ team|jota\ allowance\ benefit\ plan\ for\ the\ team|jota\ allowance\ benefit\ program\ for\ our\ team|jota\ allowance\ benefit\ plan\ for\ our\ team|jota\ allowance\ benefit\ package\ for\ team|jota\ allowance\ benefits\ package\ for\ team|jota\ allowance\ benefit\ programs\ for\ team|jota\ allowance\ benefit\ plans\ for\ team|jota\ allowance\ benefit\ for\ new\ hires|jota\ allowance\ benefits\ for\ new\ hires|jota\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ jota\ allowance\ benefit|quarterly\ jota\ allowance\ benefits|quarterly\ jota\ allowance\ benefit\ program|quarterly\ jota\ allowance\ benefit\ plan|jota\ allowances\ benefit|jota\ allowances\ benefits|jota\ allowance\ benefit\ monthly|jota\ allowance\ benefits\ monthly|wellness\ jota\ allowance\ benefit|jota\ allowance\ benefit\.\.\.|jota\ allowance\ benefit\ program\ for\ all\ employees|jota\ allowance\ benefit\ plan\ for\ all\ staff|jota\ allowance\ benefit\ package\ for\ employees|jota\ allowance\ benefit\ program\ for\ contractors|jota\ allowance\ benefit\ scheme\ for\ employees|jota\ allowance\ benefit\ for\ all\ team\ members|jota\ allowance\ benefit\ available\ for\ employees|jota\ allowance\ benefit\ included\ for\ staff|jota\ allowance\ benefit\ stipend|jota\ allowance\ benefit\ of\ \$100|jota\ allowance\ benefits\ program\ for\ all\ employees|jota\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ jota\ allowance\ benefit|free\ monthly\ jota\ allowance\ benefits|monthly\ free\ jota\ allowance\ benefit|free\ weekly\ jota\ allowance\ benefit|free\ annual\ jota\ allowance\ benefit|free\ quarterly\ jota\ allowance\ benefit|weekly\ jota\ allowance\ benefit|weekly\ jota\ allowance\ benefits|daily\ jota\ allowance\ benefit|daily\ jota\ allowance\ benefits|generous\ jota\ allowance\ benefit\ program|generous\ jota\ allowance\ benefits\ program|generous\ jota\ allowance\ benefit\ plan|generous\ jota\ allowance\ benefit\ package|monthly\ jota\ allowance\ benefit\ package|monthly\ jota\ allowance\ benefits\ package|annual\ jota\ allowance\ benefit\ package|quarterly\ jota\ allowance\ benefit\ package|weekly\ jota\ allowance\ benefit\ package|monthly\ jota\ allowance\ stipend\ benefit|jota\ allowance\ benefit\ entitlement|jota\ allowance\ benefits\ entitlement|jota\ allowance\ benefit\ offer|jota\ allowance\ benefits\ offer|jota\ allowance\ benefit\ perk|jota\ allowance\ benefits\ perk|jota\ allowance\ benefit\ available\ for\ staff|jota\ allowance\ benefit\ \(included\)|jota\ allowance\ benefits\ \(included\)|free\ jota\ allowance\ benefit\ for\ staff|free\ jota\ allowance\ benefits\ for\ staff|free\ jota\ allowance\ benefit\ for\ employees|free\ jota\ allowance\ benefits\ for\ employees|free\ jota\ allowance\ benefit\ for\ team|free\ jota\ allowance\ benefit\ for\ all\ staff|free\ jota\ allowance\ benefit\ for\ our\ staff|free\ jota\ allowance\ benefit\ for\ our\ team|our\ jota\ allowance\ benefit\ program|our\ jota\ allowance\ benefits\ program|our\ jota\ allowance\ benefit\ plan|our\ jota\ allowance\ benefits\ plan|our\ jota\ allowance\ benefit\ package|our\ jota\ allowance\ benefits\ package|your\ jota\ allowance\ benefit\ program|your\ jota\ allowance\ benefit\ plan|jota\ allowance\ benefit\ for\ remote\ staff|jota\ allowance\ benefits\ for\ remote\ staff|jota\ allowance\ benefit\ for\ remote\ employees|jota\ allowance\ benefits\ for\ remote\ employees|jota\ allowance\ benefit\ for\ remote\ team|jota\ allowance\ benefit\ for\ remote\ workers|jota\ allowance\ benefit\ for\ remote\ team\ members|remote\ jota\ allowance\ benefit|remote\ jota\ allowance\ benefits|remote\ jota\ allowance\ benefit\ program|jota\ allowance\ benefit\ for\ hybrid\ staff|jota\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ jota\ allowance\ benefit|jota\ allowance\ benefit\ for\ on\-site\ staff|staff\ jota\ allowance\ benefit|staff\ jota\ allowance\ benefits|jota\ allowance\ benefit\ schemes|jota\ allowance\ benefits\ schemes|jota\ allowance\ benefit\ of\ \$50|jota\ allowance\ benefits\ of\ \$50|jota\ allowance\ benefit\ of\ \$25|jota\ allowance\ benefit\ of\ \$200|monthly\ free\ jota\ allowance\ benefits|free\ monthly\ jota\ allowance\ benefit\ program|with\ jota\ allowance\ benefits|with\ the\ jota\ allowance\ benefit|with\ the\ jota\ allowance\ benefits|our\ jota\ allowance\ benefit\ for\ staff|our\ jota\ allowance\ benefits\ for\ staff|our\ jota\ allowance\ benefit\ for\ employees|our\ jota\ allowance\ benefit\ for\ team|your\ jota\ allowance\ benefit\ for\ staff|jota\ allowance\ benefits\ provided|jota\ allowance\ benefit\ provided\ for\ staff|weekly\ jota\ allowance\ benefit\ program|weekly\ jota\ allowance\ benefits\ program|weekly\ jota\ allowance\ benefit\ plan|daily\ jota\ allowance\ benefit\ program|jota\ allowance\ benefit\ for\ part\-timers|jota\ allowance\ benefits\ for\ part\-timers|jota\ allowance\ benefit\ for\ part\-time\ staff|jota\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ jota\ allowance\ benefit|complimentary\ jota\ allowance\ benefits|jota\ allowance\ benefit\ for\ vendors|jota\ allowance\ benefits\ for\ vendors|jota\ allowance\ benefit\ onsite|jota\ allowance\ benefits\ onsite|jota\ allowance\ benefit\ on\-site|jota\ allowance\ benefit\ for\ seasonal\ staff|jota\ allowance\ benefits\ for\ seasonal\ staff|jota\ allowance\ benefit\ for\ temporary\ staff|jota\ allowance\ benefits\ for\ temporary\ staff|jota\ allowance\ benefit\ for\ contract\ staff|jota\ allowance\ benefits\ for\ contract\ staff|jota\ allowance\ benefits\ for\ on\-site\ staff|jota\ allowance\ benefits\ for\ on\-site\ employees|jota\ allowance\ benefits\ for\ hybrid\ staff|jota\ allowance\ benefits\ for\ hybrid\ employees|jota\ allowance\ benefit\ for\ hybrid\ team|jota\ allowance\ benefits\ for\ hybrid\ team|jota\ allowance\ benefits\ for\ remote\ workers|jota\ allowance\ benefit\ for\ on\-site\ team|jota\ allowance\ benefits\ for\ on\-site\ team|jota\ allowance\ benefit\ for\ on\-site\ workers|jota\ allowance\ benefits\ for\ on\-site\ workers|jota\ allowance\ benefit\ included\ for\ everyone|jota\ allowance\ benefits\ included\ for\ everyone|jota\ allowance\ benefit\ \(free\)|jota\ allowance\ benefits\ \(free\)|jota\ allowance\ benefit\ for\ seasonal\ employees|jota\ allowance\ benefit\ for\ temporary\ employees|seasonal\ jota\ allowance\ benefit|temporary\ jota\ allowance\ benefit|jota\ allowance\ benefit\ for\ seasonal\ workers|jota\ allowance\ benefits\ for\ seasonal\ workers|jota\ allowance\ benefit\ for\ contract\ workers|jota\ allowance\ benefits\ for\ contract\ workers|jota\ allowance\ benefit\ for\ hybrid\ workers|jota\ allowance\ benefits\ for\ hybrid\ workers|jota\ allowance\ benefit\ options|jota\ allowance\ benefits\ options|jota\ allowance\ benefit\ option|jota\ allowance\ benefit\ for\ volunteers|jota\ allowance\ benefits\ for\ volunteers|jota\ allowance\ benefits\?|jota\ allowance\ benefits:|jota\ allowance\ benefits\.|jota\ allowance\ benefits!|jota\ allowance\ benefits\)|jota\ allowance\ benefit\ included\ for\ all|employees\ jota\ allowance\ benefit|employees\ jota\ allowance\ benefits|a\ jota\ allowance\ benefit\ for\ employees|a\ jota\ allowance\ benefit\ for\ staff|the\ jota\ allowance\ benefit\ for\ employees|the\ jota\ allowance\ benefit\ for\ staff|jota\ allowance\ benefit\ for\ the\ whole\ team|jota\ allowance\ benefits\ for\ the\ whole\ team|jota\ allowance\ benefit\ for\ everybody|jota\ allowance\ benefits\ for\ everybody|paid\ jota\ allowance\ benefit|paid\ jota\ allowance\ benefits|jota\ allowance\ benefit\ reimbursement|jota\ allowance\ benefits\ reimbursement|jota\ allowance\ benefit\ for\ new\ staff|jota\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ jota\ allowance\ benefit|includes\ generous\ jota\ allowance\ benefit|jota\ allowance\ benefit\ for\ new\ employees|jota\ allowance\ benefits\ for\ new\ employees|jota\ allowance\ benefit\ for\ all|jota\ allowance\ benefits\ for\ all|jota\ allowance\ benefit\ for\ the\ staff|jota\ allowance\ benefits\ for\ the\ staff|jota\ allowance\ benefit\ for\ the\ employees|jota\ allowance\ benefits\ for\ the\ employees|jota\ allowance\ benefit\ for\ people|jota\ allowance\ benefits\ for\ people|jota\ allowance\ benefit\ for\ the\ office|jota\ allowance\ benefits\ for\ the\ office|offers\ jota\ allowance\ benefit|offers\ jota\ allowance\ benefits|jota\ allowance\ benefit\ at\ no\ cost|jota\ allowance\ benefits\ at\ no\ cost|jota\ allowance\ benefit\ annually|jota\ allowance\ benefits\ annually|jota\ allowance\ benefit\ yearly|jota\ allowance\ benefits\ yearly|jota\ allowance\ benefit\ for\ staff\ members|jota\ allowance\ benefits\ for\ staff\ members|jota\ allowance\ benefit\ of\ \$75|jota\ allowance\ benefit\ of\ \$150|jota\ allowance\ benefit\ of\ \$1000|yearly\ jota\ allowance\ benefit|yearly\ jota\ allowance\ benefits|we\ offer\ a\ jota\ allowance\ benefit|we\ offer\ jota\ allowance\ benefit|jota\ allowance\ benefit\ applies|jota\ allowance\ benefits\ apply|jota\ allowance\ benefit\ eligibility|jota\ allowance\ benefits\ eligibility|jota\ allowance\ benefit\ for\ freelancers|jota\ allowance\ benefits\ for\ freelancers|jota\ allowance\ benefit\ for\ gig\ workers|jota\ allowance\ benefit\ for\ shift\ workers|jota\ allowance\ benefit\ for\ night\ staff|jota\ allowance\ benefit\ for\ weekend\ staff|jota\ allowance\ benefit\ for\ hourly\ staff|jota\ allowance\ benefit\ for\ managers|jota\ allowance\ benefit\ for\ directors|jota\ allowance\ benefit\ for\ drivers|jota\ allowance\ benefit\ for\ nurses|jota\ allowance\ benefit\ for\ trainees|jota\ allowance\ benefit\ for\ part\-time\ workers|jota\ allowance\ benefits\ for\ part\-time\ workers|jota\ allowance\ benefit\ for\ full\-time\ workers|jota\ allowance\ benefits\ for\ full\-time\ workers|jota\ allowance\ benefit\ for\ our\ contractors|jota\ allowance\ benefits\ for\ our\ contractors|jota\ allowance\ benefit\ of\ \$250|jota\ allowance\ benefit\ of\ \$300|jota\ allowance\ benefit\ worth\ \$100|jota\ allowance\ benefit\ worth\ \$500|jota\ allowance\ benefit\ up\ to\ \$100|jota\ allowance\ benefits\ up\ to\ \$100|jota\ allowance\ benefit\ \(monthly\)|jota\ allowance\ benefits\ \(monthly\)|jota\ allowance\ benefit\ \(remote\)|jota\ allowance\ benefit\ \(for\ employees\)|jota\ allowance\ benefit\ subsidy|jota\ allowance\ benefit\ discount|jota\ allowance\ benefit\ voucher|subsidized\ jota\ allowance\ benefit|subsidized\ jota\ allowance\ benefits|company\ jota\ allowance\ benefit|company\ jota\ allowance\ benefits|jota\ allowance\ benefit\ –\ program|jota\ allowance\ benefit\ –\ included|jota\ allowance\ benefit!!|jota\ allowance\ benefits!!|jota\ allowance\ benefit!\?|jota\ allowance\ benefit\ for\ students|jota\ allowance\ benefits\ for\ students|jota\ allowance\ benefit\ for\ learners|jota\ allowance\ benefits\ for\ learners|jota\ allowance\ benefit\ for\ pupils|jota\ allowance\ benefit\ for\ teachers|jota\ allowance\ benefit\ for\ parents|jota\ allowance\ benefit\ for\ graduates|jota\ allowance\ benefit\ for\ alumni|jota\ allowance\ benefit\ for\ a\ student|student\ jota\ allowance\ benefit|student\ jota\ allowance\ benefits|jota\ allowance\ benefit\ credit|jota\ allowance\ benefits\ credit|jota\ allowance\ benefit\ credits|jota\ allowance\ benefit\ worth\ \$250|jota\ allowance\ benefits\ worth\ \$250|jota\ allowance\ benefit\ worth\ \$50|jota\ allowance\ benefit\ worth\ \$200|jota\ allowance\ benefit\ worth\ \$75|jota\ allowance\ benefit\ worth\ \$150|jota\ allowance\ benefit\ of\ \$500|jota\ allowance\ benefits\ of\ \$500|jota\ allowance\ benefit\ up\ to\ \$250|jota\ allowance\ benefits\ up\ to\ \$250|jota\ allowance\ benefit\ allowance|jota\ allowance\ benefits\ allowance|jota\ allowance\ benefit\ cashback|jota\ allowance\ benefit\ rebate|jota\ allowance\ benefit\ refund|jota\ allowance\ benefit\-programs|jota\ allowance\ benefits\-programs|jota\ allowance\ benefit\-plans|jota\ allowance\ benefit\-packages|jota\ allowance\ benefit–program|jota\ allowance\ benefit–programs|jota\ allowance\ benefit–plan|jota\ allowance\ benefit–plans|jota\ allowance\ benefit–package|jota\ allowance\ benefit–packages|jota\ allowance\ benefits–program|jota\ allowance\ benefits–programs|jota\ allowance\ benefit—program|jota\ allowance\ benefit—programs|jota\ allowance\ benefit—plan|jota\ allowance\ benefit—package|jota\ allowance\ benefit\ \(staff\)|jota\ allowance\ benefits\ \(staff\)|jota\ allowance\ benefit\ \(employees\)|jota\ allowance\ benefit\ \(team\)|jota\ allowance\ benefit\ \(all\ staff\)|jota\ allowance\ benefit\ \(everyone\)|jota\ allowance\ benefit\ \(for\ staff\)|no\ jota\ allowance\ benefit|no\ jota\ allowance\ benefits|jota\ allowance\ benefit\ policy|jota\ allowance\ benefits\ policy|jota\ allowance\ benefit\ policies|jota\ allowance\ benefits–plan|jota\ allowance\ benefits–plans|jota\ allowance\ benefits–package|jota\ allowance\ benefits–packages|jota\ allowance\ benefits—program|jota\ allowance\ benefits—programs|jota\ allowance\ benefits—plan|jota\ allowance\ benefits—plans|jota\ allowance\ benefits—package|jota\ allowance\ benefits—packages|jota\ allowance\ benefit—plans|jota\ allowance\ benefit—packages|jota\ allowance\ benefit\-perk|jota\ allowance\ benefit\-perks|jota\ allowance\ benefits\-perk|jota\ allowance\ benefit\-scheme|jota\ allowance\ benefit\-schemes|jota\ allowance\ benefit\-option|jota\ allowance\ benefit\-options|jota\ allowance\ benefit\-policy|jota\ allowance\ benefit\-policies|jota\ allowance\ benefit\-entitlement|jota\ allowance\ benefit\-reimbursement|jota\ allowance\ benefit\-stipend|jota\ allowance\ benefit\-allowance|a\ jota\ allowance\ benefit\ plan|a\ jota\ allowance\ benefit\ plans|a\ jota\ allowance\ benefit\ package|a\ jota\ allowance\ benefit\ packages|a\ jota\ allowance\ benefits\ plan|a\ jota\ allowance\ benefits\ package|a\ jota\ allowance\ benefit\ perk|a\ jota\ allowance\ benefit\ scheme|a\ jota\ allowance\ benefit\ policy|the\ jota\ allowance\ benefit\ plan|the\ jota\ allowance\ benefit\ package|the\ jota\ allowance\ benefits\ plan|the\ jota\ allowance\ benefits\ package|the\ jota\ allowance\ benefit\ perk|the\ jota\ allowance\ benefit\ scheme|jota\ allowance\ benefit\ today|jota\ allowance\ benefits\ today|jota\ allowance\ benefit\ now|jota\ allowance\ benefits\ now|jota\ allowance\ benefit\ plan\ today|jota\ allowance\ benefit\ program\ today|jota\ allowance\ benefit\ of\ \$400|jota\ allowance\ benefits\ of\ \$400|jota\ allowance\ benefit\ worth\ \$400|jota\ allowance\ benefits\ worth\ \$400|jota\ allowance\ benefit\ up\ to\ \$400|jota\ allowance\ benefits\ up\ to\ \$400|jota\ allowance\ benefit\ of\ \$600|jota\ allowance\ benefits\ of\ \$600|jota\ allowance\ benefit\ worth\ \$600|jota\ allowance\ benefits\ worth\ \$600|jota\ allowance\ benefit\ up\ to\ \$600|jota\ allowance\ benefits\ up\ to\ \$600|jota\ allowance\ benefit\ of\ \$800|jota\ allowance\ benefits\ of\ \$800|jota\ allowance\ benefit\ worth\ \$800|jota\ allowance\ benefits\ worth\ \$800|jota\ allowance\ benefit\ up\ to\ \$800|jota\ allowance\ benefits\ up\ to\ \$800|jota\ allowance\ benefit\ for\ dads|jota\ allowance\ benefits\ for\ dads|jota\ allowance\ benefit\ for\ fathers|jota\ allowance\ benefits\ for\ fathers|jota\ allowance\ benefits\ for\ parents|jota\ allowance\ benefit\ for\ crew|jota\ allowance\ benefits\ for\ crew|jota\ allowance\ benefit\ for\ aides|jota\ allowance\ benefits\ for\ aides|jota\ allowance\ benefit\ for\ temps|jota\ allowance\ benefits\ for\ temps|jota\ allowance\ benefit\ for\ helpers|jota\ allowance\ benefits\ for\ helpers|jota\ allowance\ benefit\ for\ apprentices|jota\ allowance\ benefits\ for\ apprentices|jota\ allowance\ benefit\ for\ applicants|jota\ allowance\ benefits\ for\ applicants|jota\ allowance\ benefit\ for\ candidates|jota\ allowance\ benefits\ for\ candidates|jota\ allowance\ benefit\ for\ executives|jota\ allowance\ benefits\ for\ executives|jota\ allowance\ benefit\ bonus|jota\ allowance\ benefits\ bonus|jota\ allowance\ benefit\ grant|jota\ allowance\ benefits\ grant|jota\ allowance\ benefit\ points|jota\ allowance\ benefits\ points|jota\ allowance\ benefit\ reward|jota\ allowance\ benefits\ reward|jota\ allowance\ benefit\ coverage|jota\ allowance\ benefits\ coverage|jota\ allowance\ benefit\ fund|jota\ allowance\ benefits\ fund|jota\ allowance\ benefit\ support|jota\ allowance\ benefits\ support|additional\ jota\ allowance\ benefit|additional\ jota\ allowance\ benefits|extra\ jota\ allowance\ benefit|extra\ jota\ allowance\ benefits|jota\ allowance\ benefit\ \$400|jota\ allowance\ benefits\ \$400|jota\ allowance\ benefit\ \$600|jota\ allowance\ benefits\ \$600|jota\ allowance\ benefit\ \$800|jota\ allowance\ benefits\ \$800|jota\ allowance\ benefit\ \$900|jota\ allowance\ benefits\ \$900|jota\ allowance\ benefit\ of\ \$900|jota\ allowance\ benefits\ of\ \$900|jota\ allowance\ benefit\ worth\ \$900|jota\ allowance\ benefits\ worth\ \$900|jota\ allowance\ benefit\ up\ to\ \$900|jota\ allowance\ benefits\ up\ to\ \$900|jota\ allowance\ benefit\ for\ moms|jota\ allowance\ benefits\ for\ moms|jota\ allowance\ benefit\ for\ mothers|jota\ allowance\ benefits\ for\ mothers|jota\ allowance\ benefit\ for\ kids|jota\ allowance\ benefits\ for\ kids|jota\ allowance\ benefit\ for\ children|jota\ allowance\ benefits\ for\ children|jota\ allowance\ benefit\ for\ seniors|jota\ allowance\ benefits\ for\ seniors|jota\ allowance\ benefit\ for\ retirees|jota\ allowance\ benefits\ for\ retirees|jota\ allowance\ benefit\ for\ veterans|jota\ allowance\ benefits\ for\ veterans|jota\ allowance\ benefit\ for\ spouses|jota\ allowance\ benefits\ for\ spouses|jota\ allowance\ benefit\ for\ partners|jota\ allowance\ benefits\ for\ partners|jota\ allowance\ benefit\ for\ families|jota\ allowance\ benefits\ for\ families|jota\ allowance\ benefit\ for\ dependents|jota\ allowance\ benefits\ for\ dependents|jota\ allowance\ benefit\ card|jota\ allowance\ benefits\ card|jota\ allowance\ benefit\ pass|jota\ allowance\ benefits\ pass|jota\ allowance\ benefit\ access|jota\ allowance\ benefits\ access|jota\ allowance\ benefit\ entry|jota\ allowance\ benefits\ entry|jota\ allowance\ benefit\ \$1000|jota\ allowance\ benefits\ \$1000|jota\ allowance\ benefit\ worth\ \$1000|jota\ allowance\ benefits\ worth\ \$1000|jota\ allowance\ benefit\ up\ to\ \$1000|jota\ allowance\ benefits\ up\ to\ \$1000|jota\ allowance\ benefit\ \$125|jota\ allowance\ benefits\ \$125|jota\ allowance\ benefit\ \$175|jota\ allowance\ benefits\ \$175|jota\ allowance\ benefit\ for\ grandparents|jota\ allowance\ benefits\ for\ grandparents|jota\ allowance\ benefit\ for\ toddlers|jota\ allowance\ benefits\ for\ toddlers|jota\ allowance\ benefit\ for\ infants|jota\ allowance\ benefits\ for\ infants|jota\ allowance\ benefit\ for\ babies|jota\ allowance\ benefits\ for\ babies|jota\ allowance\ benefit\ for\ teens|jota\ allowance\ benefits\ for\ teens|jota\ allowance\ benefit\ for\ teenagers|jota\ allowance\ benefits\ for\ teenagers|jota\ allowance\ benefit\ for\ adults|jota\ allowance\ benefits\ for\ adults|jota\ allowance\ benefit\ for\ women|jota\ allowance\ benefits\ for\ women|jota\ allowance\ benefit\ for\ men|jota\ allowance\ benefits\ for\ men|jota\ allowance\ benefit\ for\ girls|jota\ allowance\ benefits\ for\ girls|jota\ allowance\ benefit\ for\ boys|jota\ allowance\ benefits\ for\ boys|jota\ allowance\ benefit\ ticket|jota\ allowance\ benefits\ ticket|jota\ allowance\ benefits\ voucher|jota\ allowance\ benefit\ membership|jota\ allowance\ benefits\ membership|jota\ allowance\ benefit\ subscription|jota\ allowance\ benefits\ subscription|jota\ allowance\ benefit\ \$1500|jota\ allowance\ benefits\ \$1500|jota\ allowance\ benefit\ worth\ \$1500|jota\ allowance\ benefits\ worth\ \$1500|jota\ allowance\ benefit\ up\ to\ \$1500|jota\ allowance\ benefits\ up\ to\ \$1500|jota\ allowance\ benefit\ \$225|jota\ allowance\ benefits\ \$225|jota\ allowance\ benefit\ \$275|jota\ allowance\ benefits\ \$275|jota\ allowance\ benefit\ is\ included|jota\ allowance\ benefits\ are\ included|jota\ allowance\ benefit\ is\ provided|jota\ allowance\ benefits\ are\ provided|jota\ allowance\ benefit\ \-\ included|jota\ allowance\ benefits\ \-\ included|jota\ allowance\ benefit\ \-\ provided|jota\ allowance\ benefits\ \-\ provided|a\ monthly\ jota\ allowance\ benefit|a\ monthly\ jota\ allowance\ benefits|the\ monthly\ jota\ allowance\ benefit|jota\ allowance\ benefit\ per\ month|jota\ allowance\ benefits\ per\ month|jota\ allowance\ benefit\ per\ year|jota\ allowance\ benefits\ per\ year|jota\ allowance\ benefit\ \(worth\ \$100\)|jota\ allowance\ benefits\ \(worth\ \$100\)|jota\ allowance\ benefit\ \&\ more|jota\ allowance\ benefits\ \&\ more|jota\ allowance\ benefit\ from\ day\ one|jota\ allowance\ benefits\ from\ day\ one|jota\ allowance\ benefit\ for\ every\ employee|jota\ allowance\ benefits\ for\ every\ employee|jota\ allowance\ benefit\ for\ each\ employee|jota\ allowance\ benefits\ for\ each\ employee|jota\ allowance\ benefit\ for\ every\ worker|jota\ allowance\ benefits\ for\ every\ worker|jota\ allowance\ benefit\ for\ each\ worker|jota\ allowance\ benefits\ for\ each\ worker|jota\ allowance\ benefit\ for\ employee|jota\ allowance\ benefits\ for\ employee|jota\ allowance\ benefit\ for\ worker|jota\ allowance\ benefits\ for\ worker|jota\ allowance\ benefit\ for\ all\ the\ staff|jota\ allowance\ benefits\ for\ all\ the\ staff|jota\ allowance\ benefit\ for\ all\ the\ employees|jota\ allowance\ benefits\ for\ all\ the\ employees|jota\ allowance\ benefit\ perks|jota\ allowance\ benefits\ perks|jota\ allowance\ benefit\ weekly|jota\ allowance\ benefits\ weekly|jota\ allowance\ benefit\ \$700|jota\ allowance\ benefits\ \$700|jota\ allowance\ benefit\ \$500|jota\ allowance\ benefits\ \$500|jota\ allowance\ benefit\ worth\ \$950|jota\ allowance\ benefits\ worth\ \$950|jota\ allowance\ benefit\ worth\ \$700|jota\ allowance\ benefits\ worth\ \$700|jota\ allowance\ benefit\ up\ to\ \$700|jota\ allowance\ benefits\ up\ to\ \$700|jota\ allowance\ benefit\ for\ sons|jota\ allowance\ benefits\ for\ sons|jota\ allowance\ benefit\ for\ daughters|jota\ allowance\ benefits\ for\ daughters|jota\ allowance\ benefit\ for\ siblings|jota\ allowance\ benefits\ for\ siblings|jota\ allowance\ benefit\ for\ brothers|jota\ allowance\ benefits\ for\ brothers|jota\ allowance\ benefit\ for\ sisters|jota\ allowance\ benefits\ for\ sisters|jota\ allowance\ benefit\ for\ husbands|jota\ allowance\ benefits\ for\ husbands|jota\ allowance\ benefit\ for\ wives|jota\ allowance\ benefits\ for\ wives|jota\ allowance\ benefit\ for\ grandchildren|jota\ allowance\ benefits\ for\ grandchildren|jota\ allowance\ benefit\ for\ nieces|jota\ allowance\ benefits\ for\ nieces|jota\ allowance\ benefit\ for\ nephews|jota\ allowance\ benefits\ for\ nephews|jota\ allowance\ benefit\ for\ uncles|jota\ allowance\ benefits\ for\ uncles|jota\ allowance\ benefit\ for\ aunts|jota\ allowance\ benefits\ for\ aunts|jota\ allowance\ benefit\ for\ cousins|jota\ allowance\ benefits\ for\ cousins|jota\ allowance\ benefit\ wallet|jota\ allowance\ benefits\ wallet|jota\ allowance\ benefit\ gift|jota\ allowance\ benefits\ gift|jota\ allowance\ benefit\ coupon|jota\ allowance\ benefits\ coupon|jota\ allowance\ benefit\ deal|jota\ allowance\ benefits\ deal|jota\ allowance\ benefit\ credit\ card|jota\ allowance\ benefits\ credit\ card|jota\ allowance\ benefit\ gift\ card|jota\ allowance\ benefits\ gift\ card|jota\ allowance\ benefit\ \$2000|jota\ allowance\ benefits\ \$2000|jota\ allowance\ benefit\ worth\ \$2000|jota\ allowance\ benefits\ worth\ \$2000|jota\ allowance\ benefit\ up\ to\ \$2000|jota\ allowance\ benefits\ up\ to\ \$2000|jota\ allowance\ benefit\ \$325|jota\ allowance\ benefits\ \$325|jota\ allowance\ benefit\ \$375|jota\ allowance\ benefits\ \$375|jota\ allowance\ benefit…|jota\ allowance\ benefits…|jota\ allowance\ benefit\ …|jota\ allowance\ benefits\ …|jota\ allowance\ benefit\-|jota\ allowance\ benefits\-|jota\ allowance\ benefit\ \-|jota\ allowance\ benefits\ \-|jota\ allowance\ benefit–|jota\ allowance\ benefits–|jota\ allowance\ benefit—|jota\ allowance\ benefits—|jota\ allowance\ benefit\ wallet\ for\ employees|jota\ allowance\ benefits\ wallet\ for\ employees|jota\ allowance\ benefit\ wallet\ for\ staff|jota\ allowance\ benefits\ wallet\ for\ staff|jota\ allowance\ benefit\ for\ in\-laws|jota\ allowance\ benefits\ for\ in\-laws|jota\ allowance\ benefit\ for\ stepchildren|jota\ allowance\ benefits\ for\ stepchildren|jota\ allowance\ benefit\ for\ stepkids|jota\ allowance\ benefits\ for\ stepkids|jota\ allowance\ benefit\ for\ foster\ children|jota\ allowance\ benefits\ for\ foster\ children|jota\ allowance\ benefit\ for\ adopted\ children|jota\ allowance\ benefits\ for\ adopted\ children|jota\ allowance\ benefit\ for\ godchildren|jota\ allowance\ benefits\ for\ godchildren|jota\ allowance\ benefit\ for\ grandsons|jota\ allowance\ benefits\ for\ grandsons|jota\ allowance\ benefit\ for\ granddaughters|jota\ allowance\ benefits\ for\ granddaughters|jota\ allowance\ benefit\ for\ great\-grandchildren|jota\ allowance\ benefits\ for\ great\-grandchildren|jota\ allowance\ benefit\ for\ parents\-in\-law|jota\ allowance\ benefits\ for\ parents\-in\-law|jota\ allowance\ benefit\ for\ mothers\-in\-law|jota\ allowance\ benefits\ for\ mothers\-in\-law|jota\ allowance\ benefit\ for\ fathers\-in\-law|jota\ allowance\ benefits\ for\ fathers\-in\-law|jota\ allowance\ benefit\ for\ sisters\-in\-law|jota\ allowance\ benefits\ for\ sisters\-in\-law|jota\ allowance\ benefit\ for\ brothers\-in\-law|jota\ allowance\ benefits\ for\ brothers\-in\-law|jota\ allowance\ benefit\ check|jota\ allowance\ benefits\ check|jota\ allowance\ benefit\ payout|jota\ allowance\ benefits\ payout|jota\ allowance\ benefit\ app|jota\ allowance\ benefits\ app|jota\ allowance\ benefit\ portal|jota\ allowance\ benefits\ portal|jota\ allowance\ benefit\ account|jota\ allowance\ benefits\ account|jota\ allowance\ benefit\ balance|jota\ allowance\ benefits\ balance|jota\ allowance\ benefit\ \$2500|jota\ allowance\ benefits\ \$2500|jota\ allowance\ benefit\ worth\ \$2500|jota\ allowance\ benefits\ worth\ \$2500|jota\ allowance\ benefit\ up\ to\ \$2500|jota\ allowance\ benefits\ up\ to\ \$2500|jota\ allowance\ benefit\ \$100|jota\ allowance\ benefits\ \$100|jota\ allowance\ benefit\ \$425|jota\ allowance\ benefits\ \$425|jota\ allowance\ benefit\ \$475|jota\ allowance\ benefits\ \$475|jota\ allowance\ benefit\ each\ month|jota\ allowance\ benefits\ each\ month|jota\ allowance\ benefit\ every\ month|jota\ allowance\ benefits\ every\ month|jota\ allowance\ benefit\ each\ year|jota\ allowance\ benefits\ each\ year|jota\ allowance\ benefit\ every\ year|jota\ allowance\ benefits\ every\ year|jota\ allowance\ benefit\ each\ week|jota\ allowance\ benefits\ each\ week|jota\ allowance\ benefit\ every\ week|jota\ allowance\ benefits\ every\ week|jota\ allowance\ benefit\ each\ day|jota\ allowance\ benefits\ each\ day|jota\ allowance\ benefit\ every\ day|jota\ allowance\ benefits\ every\ day|jota\ allowance\ benefit\ per\ week|jota\ allowance\ benefits\ per\ week|jota\ allowance\ benefit\ per\ day|jota\ allowance\ benefits\ per\ day|jota\ allowance\ benefit;|jota\ allowance\ benefits;|jota\ allowance\ benefit,|jota\ allowance\ benefits,|jota\ allowance\ benefit\ check\ for\ employees|jota\ allowance\ benefits\ check\ for\ employees|jota\ allowance\ benefit\ account\ for\ staff|jota\ allowance\ benefits\ account\ for\ staff|free\ jota\ allowance\ benefits\ for\ all\ staff|free\ jota\ allowance\ benefit\ for\ all\ employees|free\ jota\ allowance\ benefits\ for\ all\ employees|free\ jota\ allowance\ benefits\ for\ team|free\ jota\ allowance\ benefit\ for\ volunteers|free\ jota\ allowance\ benefits\ for\ volunteers|free\ jota\ allowance\ benefit\ for\ workers|free\ jota\ allowance\ benefits\ for\ workers|free\ jota\ allowance\ benefit\ for\ everyone|free\ jota\ allowance\ benefits\ for\ everyone|free\ jota\ allowance\ benefit\ for\ team\ members|free\ jota\ allowance\ benefits\ for\ team\ members|free\ jota\ allowance\ benefit\ for\ colleagues|free\ jota\ allowance\ benefits\ for\ colleagues|includes\ jota\ allowance\ benefit\ for\ staff|includes\ jota\ allowance\ benefits\ for\ staff|includes\ jota\ allowance\ benefit\ for\ employees|includes\ jota\ allowance\ benefits\ for\ employees|includes\ jota\ allowance\ benefit\ for\ all\ staff|includes\ jota\ allowance\ benefits\ for\ all\ staff|includes\ jota\ allowance\ benefit\ for\ all\ employees|includes\ jota\ allowance\ benefits\ for\ all\ employees|includes\ jota\ allowance\ benefit\ for\ team|includes\ jota\ allowance\ benefits\ for\ team|includes\ jota\ allowance\ benefit\ for\ volunteers|includes\ jota\ allowance\ benefits\ for\ volunteers|includes\ jota\ allowance\ benefit\ for\ workers|includes\ jota\ allowance\ benefits\ for\ workers|includes\ jota\ allowance\ benefit\ for\ everyone|includes\ jota\ allowance\ benefits\ for\ everyone|includes\ jota\ allowance\ benefit\ for\ team\ members|includes\ jota\ allowance\ benefits\ for\ team\ members|includes\ jota\ allowance\ benefit\ for\ colleagues|includes\ jota\ allowance\ benefits\ for\ colleagues|with\ jota\ allowance\ benefit\ for\ staff|with\ jota\ allowance\ benefits\ for\ staff|with\ jota\ allowance\ benefit\ for\ employees|with\ jota\ allowance\ benefits\ for\ employees|with\ jota\ allowance\ benefit\ for\ all\ staff|with\ jota\ allowance\ benefits\ for\ all\ staff|with\ jota\ allowance\ benefit\ for\ all\ employees|with\ jota\ allowance\ benefits\ for\ all\ employees|with\ jota\ allowance\ benefit\ for\ team|with\ jota\ allowance\ benefits\ for\ team|with\ jota\ allowance\ benefit\ for\ volunteers|with\ jota\ allowance\ benefits\ for\ volunteers|with\ jota\ allowance\ benefit\ for\ workers|with\ jota\ allowance\ benefits\ for\ workers|with\ jota\ allowance\ benefit\ for\ everyone|with\ jota\ allowance\ benefits\ for\ everyone|with\ jota\ allowance\ benefit\ for\ team\ members|with\ jota\ allowance\ benefits\ for\ team\ members|with\ jota\ allowance\ benefit\ for\ colleagues|with\ jota\ allowance\ benefits\ for\ colleagues|our\ jota\ allowance\ benefits\ for\ employees|our\ jota\ allowance\ benefit\ for\ all\ staff|our\ jota\ allowance\ benefits\ for\ all\ staff|our\ jota\ allowance\ benefit\ for\ all\ employees|our\ jota\ allowance\ benefits\ for\ all\ employees|our\ jota\ allowance\ benefits\ for\ team|our\ jota\ allowance\ benefit\ for\ volunteers|our\ jota\ allowance\ benefits\ for\ volunteers|our\ jota\ allowance\ benefit\ for\ workers|our\ jota\ allowance\ benefits\ for\ workers|our\ jota\ allowance\ benefit\ for\ everyone|our\ jota\ allowance\ benefits\ for\ everyone|our\ jota\ allowance\ benefit\ for\ team\ members|our\ jota\ allowance\ benefits\ for\ team\ members|our\ jota\ allowance\ benefit\ for\ colleagues|our\ jota\ allowance\ benefits\ for\ colleagues|your\ jota\ allowance\ benefits\ for\ staff|your\ jota\ allowance\ benefit\ for\ employees|your\ jota\ allowance\ benefits\ for\ employees|your\ jota\ allowance\ benefit\ for\ all\ staff|your\ jota\ allowance\ benefits\ for\ all\ staff|your\ jota\ allowance\ benefit\ for\ all\ employees|your\ jota\ allowance\ benefits\ for\ all\ employees|your\ jota\ allowance\ benefit\ for\ team|your\ jota\ allowance\ benefits\ for\ team|your\ jota\ allowance\ benefit\ for\ volunteers|your\ jota\ allowance\ benefits\ for\ volunteers|your\ jota\ allowance\ benefit\ for\ workers|your\ jota\ allowance\ benefits\ for\ workers|your\ jota\ allowance\ benefit\ for\ everyone|your\ jota\ allowance\ benefits\ for\ everyone|your\ jota\ allowance\ benefit\ for\ team\ members|your\ jota\ allowance\ benefits\ for\ team\ members|your\ jota\ allowance\ benefit\ for\ colleagues|your\ jota\ allowance\ benefits\ for\ colleagues|jota\ allowance\ benefit\ for\ widows|jota\ allowance\ benefits\ for\ widows|jota\ allowance\ benefit\ for\ widowers|jota\ allowance\ benefits\ for\ widowers|jota\ allowance\ benefit\ for\ orphans|jota\ allowance\ benefits\ for\ orphans|jota\ allowance\ benefit\ for\ foster\ parents|jota\ allowance\ benefits\ for\ foster\ parents|jota\ allowance\ benefit\ for\ single\ parents|jota\ allowance\ benefits\ for\ single\ parents|jota\ allowance\ benefit\ for\ new\ parents|jota\ allowance\ benefits\ for\ new\ parents|jota\ allowance\ benefit\ for\ expecting\ mothers|jota\ allowance\ benefits\ for\ expecting\ mothers|jota\ allowance\ benefit\ for\ pregnant\ women|jota\ allowance\ benefits\ for\ pregnant\ women|jota\ allowance\ benefit\ helpline|jota\ allowance\ benefits\ helpline|jota\ allowance\ benefit\ hotline|jota\ allowance\ benefits\ hotline|jota\ allowance\ benefit\ center|jota\ allowance\ benefits\ center|jota\ allowance\ benefit\ centre|jota\ allowance\ benefits\ centre|jota\ allowance\ benefit\ office|jota\ allowance\ benefits\ office|jota\ allowance\ benefit\ desk|jota\ allowance\ benefits\ desk|jota\ allowance\ benefit\ line|jota\ allowance\ benefits\ line|jota\ allowance\ benefit\ \$3000|jota\ allowance\ benefits\ \$3000|jota\ allowance\ benefit\ worth\ \$3000|jota\ allowance\ benefits\ worth\ \$3000|jota\ allowance\ benefit\ up\ to\ \$3000|jota\ allowance\ benefits\ up\ to\ \$3000|jota\ allowance\ benefit\ \$525|jota\ allowance\ benefits\ \$525|jota\ allowance\ benefit\ \$575|jota\ allowance\ benefits\ \$575|jota\ allowance\ benefit\ twice\ a\ month|jota\ allowance\ benefits\ twice\ a\ month|jota\ allowance\ benefit\ twice\ a\ year|jota\ allowance\ benefits\ twice\ a\ year|jota\ allowance\ benefit\ once\ a\ month|jota\ allowance\ benefits\ once\ a\ month|jota\ allowance\ benefit\ once\ a\ year|jota\ allowance\ benefits\ once\ a\ year|jota\ allowance\ benefit\.\.|jota\ allowance\ benefits\.\.|free\ jota\-allowance\ benefit|free\ jota\-allowance\ benefits|includes\ jota\-allowance\ benefit|includes\ jota\-allowance\ benefits|with\ jota\-allowance\ benefit|with\ jota\-allowance\ benefits|our\ jota\-allowance\ benefit|our\ jota\-allowance\ benefits|your\ jota\-allowance\ benefit|your\ jota\-allowance\ benefits|a\ jota\-allowance\ benefits|the\ jota\-allowance\ benefit|monthly\ jota\-allowance\ benefit|monthly\ jota\-allowance\ benefits|annual\ jota\-allowance\ benefit|annual\ jota\-allowance\ benefits|generous\ jota\-allowance\ benefit|generous\ jota\-allowance\ benefits|paid\ jota\-allowance\ benefit|paid\ jota\-allowance\ benefits|jota\-allowance\ benefits\ for\ employees|jota\-allowance\ benefits\ for\ all\ staff|jota\-allowance\ benefits\ for\ all\ employees|jota\-allowance\ benefits\ for\ team|jota\-allowance\ benefit\ for\ volunteers|jota\-allowance\ benefits\ for\ volunteers|jota\-allowance\ benefit\ for\ workers|jota\-allowance\ benefits\ for\ workers|jota\-allowance\ benefit\ for\ everyone|jota\-allowance\ benefits\ for\ everyone|jota\-allowance\ benefit\ for\ team\ members|jota\-allowance\ benefits\ for\ team\ members|jota\-allowance\ benefit\ for\ colleagues|jota\-allowance\ benefits\ for\ colleagues|jota\-allowance\ benefit\ for\ contractors|jota\-allowance\ benefits\ for\ contractors|jota\-allowance\ benefit\ for\ interns|jota\-allowance\ benefits\ for\ interns|jota\-allowance\ benefit\ package|jota\-allowance\ benefits\ package|jota\-allowance\ benefit\ scheme|jota\-allowance\ benefits\ scheme|jota\-allowance\ benefit\ policy|jota\-allowance\ benefits\ policy|jota\-allowance\ benefit\ perk|jota\-allowance\ benefits\ perk|jota\-allowance\ benefit\ options|jota\-allowance\ benefits\ options|jota\ allowance\ benefit\ \$3500|jota\ allowance\ benefits\ \$3500|jota\ allowance\ benefit\ worth\ \$3500|jota\ allowance\ benefits\ worth\ \$3500|jota\ allowance\ benefit\ up\ to\ \$3500|jota\ allowance\ benefits\ up\ to\ \$3500|jota\ allowance\ benefit\ \$625|jota\ allowance\ benefits\ \$625|jota\ allowance\ benefit\ \$675|jota\ allowance\ benefits\ \$675|jota\ allowance\ benefit\ for\ stepparents|jota\ allowance\ benefits\ for\ stepparents|jota\ allowance\ benefit\ for\ stepmothers|jota\ allowance\ benefits\ for\ stepmothers|jota\ allowance\ benefit\ for\ stepfathers|jota\ allowance\ benefits\ for\ stepfathers|jota\ allowance\ benefit\ for\ godparents|jota\ allowance\ benefits\ for\ godparents|jota\ allowance\ benefit\ for\ godmothers|jota\ allowance\ benefits\ for\ godmothers|jota\ allowance\ benefit\ for\ godfathers|jota\ allowance\ benefits\ for\ godfathers|jota\ allowance\ benefit\ for\ boyfriends|jota\ allowance\ benefits\ for\ boyfriends|jota\ allowance\ benefit\ for\ girlfriends|jota\ allowance\ benefits\ for\ girlfriends|jota\ allowance\ benefit\ marketplace|jota\ allowance\ benefits\ marketplace|jota\ allowance\ benefit\ store|jota\ allowance\ benefits\ store|jota\ allowance\ benefit\ shop|jota\ allowance\ benefits\ shop|jota\ allowance\ benefit\ catalog|jota\ allowance\ benefits\ catalog|jota\ allowance\ benefit\ catalogue|jota\ allowance\ benefits\ catalogue|jota\ allowance\ benefit\ directory|jota\ allowance\ benefits\ directory|jota\ allowance\ benefit\ guide|jota\ allowance\ benefits\ guide|jota\ allowance\ benefit\ handbook|jota\ allowance\ benefits\ handbook|jota\ allowance\ benefit\ every\ other\ month|jota\ allowance\ benefits\ every\ other\ month|jota\ allowance\ benefit\ every\ other\ year|jota\ allowance\ benefits\ every\ other\ year|jota\ allowance\ benefit\ every\ other\ week|jota\ allowance\ benefits\ every\ other\ week|jota\ allowance\ benefit\ twice\ weekly|jota\ allowance\ benefits\ twice\ weekly|jota\ allowance\ benefit\ twice\ monthly|jota\ allowance\ benefits\ twice\ monthly|jota\ allowance\ benefit\ twice\ yearly|jota\ allowance\ benefits\ twice\ yearly|jota\ allowance\ benefit\ once\ weekly|jota\ allowance\ benefits\ once\ weekly|jota\ allowance\ benefits\.\.\.|"jota\ allowance\ benefit"|"jota\ allowance\ benefits"|'jota\ allowance\ benefit'|'jota\ allowance\ benefits'|“jota\ allowance\ benefit”|“jota\ allowance\ benefits”|‘jota\ allowance\ benefit’|‘jota\ allowance\ benefits’|\[jota\ allowance\ benefit\]|\[jota\ allowance\ benefits\]|\{jota\ allowance\ benefit\}|\{jota\ allowance\ benefits\}|«jota\ allowance\ benefit»|«jota\ allowance\ benefits»|\(jota\ allowance\ benefit|\(jota\ allowance\ benefits|\[jota\ allowance\ benefit|\[jota\ allowance\ benefits|jota​\ allowance\ benefit|jota​\ allowance\ benefits|jota\ allowance\ bene​fit|jota\ allowance\ bene​fits|jota‌\ allowance\ benefit|jota‌\ allowance\ benefits|jota\ allowance\ bene‌fit|jota\ allowance\ bene‌fits|jota‍\ allowance\ benefit|jota‍\ allowance\ benefits|jota\ allowance\ bene‍fit|jota\ allowance\ bene‍fits|jota­\ allowance\ benefit|jota­\ allowance\ benefits|jota\ allowance\ bene­fit|jota\ allowance\ bene­fits|jota⁠\ allowance\ benefit|jota⁠\ allowance\ benefits|jota\ allowance\ bene⁠fit|jota\ allowance\ bene⁠fits|jota﻿\ allowance\ benefit|jota﻿\ allowance\ benefits|jota\ allowance\ bene﻿fit|jota\ allowance\ bene﻿fits|jota\ allowance\ benefit\ \&\ perks|jota\ allowance\ benefits\ \&\ perks|jota\ allowance\ benefit\ \+\ perks|jota\ allowance\ benefits\ \+\ perks|jota\ allowance\ benefit\ \&\ benefits|jota\ allowance\ benefits\ \&\ benefits|jota\ allowance\ benefit\ \+\ benefits|jota\ allowance\ benefits\ \+\ benefits|jota\ allowance\ benefit\ \&\ extras|jota\ allowance\ benefits\ \&\ extras|jota\ allowance\ benefit\ \+\ extras|jota\ allowance\ benefits\ \+\ extras|plus\ jota\ allowance\ benefit|plus\ jota\ allowance\ benefits|plus\ jota\ allowance\ benefit\ program|plus\ jota\ allowance\ benefits\ program|also\ jota\ allowance\ benefit|also\ jota\ allowance\ benefits|also\ jota\ allowance\ benefit\ program|also\ jota\ allowance\ benefits\ program|our\ jota\ allowance\ benefit\ scheme|our\ jota\ allowance\ benefits\ scheme|our\ jota\ allowance\ benefit\ perk|our\ jota\ allowance\ benefits\ perk|your\ jota\ allowance\ benefits\ program|your\ jota\ allowance\ benefits\ plan|your\ jota\ allowance\ benefit\ package|your\ jota\ allowance\ benefits\ package|your\ jota\ allowance\ benefit\ scheme|your\ jota\ allowance\ benefits\ scheme|your\ jota\ allowance\ benefit\ perk|your\ jota\ allowance\ benefits\ perk|the\ jota\ allowance\ benefits\ program|the\ jota\ allowance\ benefits\ scheme|the\ jota\ allowance\ benefits\ perk|a\ jota\ allowance\ benefits\ scheme|a\ jota\ allowance\ benefits\ perk|free\ jota\ allowance\ benefit\ package|free\ jota\ allowance\ benefits\ package|free\ jota\ allowance\ benefit\ scheme|free\ jota\ allowance\ benefits\ scheme|free\ jota\ allowance\ benefit\ perk|free\ jota\ allowance\ benefits\ perk|staff\ jota\ allowance\ benefits\ program|staff\ jota\ allowance\ benefit\ plan|staff\ jota\ allowance\ benefits\ plan|staff\ jota\ allowance\ benefit\ package|staff\ jota\ allowance\ benefits\ package|staff\ jota\ allowance\ benefit\ scheme|staff\ jota\ allowance\ benefits\ scheme|staff\ jota\ allowance\ benefit\ perk|staff\ jota\ allowance\ benefits\ perk|employee\ jota\ allowance\ benefits\ plan|employee\ jota\ allowance\ benefit\ package|employee\ jota\ allowance\ benefits\ package|employee\ jota\ allowance\ benefit\ scheme|employee\ jota\ allowance\ benefits\ scheme|employee\ jota\ allowance\ benefit\ perk|employee\ jota\ allowance\ benefits\ perk|monthly\ jota\ allowance\ benefit\ scheme|monthly\ jota\ allowance\ benefits\ scheme|monthly\ jota\ allowance\ benefit\ perk|monthly\ jota\ allowance\ benefits\ perk|annual\ jota\ allowance\ benefits\ program|annual\ jota\ allowance\ benefits\ plan|annual\ jota\ allowance\ benefits\ package|annual\ jota\ allowance\ benefit\ scheme|annual\ jota\ allowance\ benefits\ scheme|annual\ jota\ allowance\ benefit\ perk|annual\ jota\ allowance\ benefits\ perk|generous\ jota\ allowance\ benefits\ plan|generous\ jota\ allowance\ benefits\ package|generous\ jota\ allowance\ benefit\ scheme|generous\ jota\ allowance\ benefits\ scheme|generous\ jota\ allowance\ benefit\ perk|generous\ jota\ allowance\ benefits\ perk|paid\ jota\ allowance\ benefit\ program|paid\ jota\ allowance\ benefits\ program|paid\ jota\ allowance\ benefit\ plan|paid\ jota\ allowance\ benefits\ plan|paid\ jota\ allowance\ benefit\ package|paid\ jota\ allowance\ benefits\ package|paid\ jota\ allowance\ benefit\ scheme|paid\ jota\ allowance\ benefits\ scheme|paid\ jota\ allowance\ benefit\ perk|paid\ jota\ allowance\ benefits\ perk|includes\ jota\ allowance\ benefits\ program|includes\ jota\ allowance\ benefit\ plan|includes\ jota\ allowance\ benefits\ plan|includes\ jota\ allowance\ benefit\ package|includes\ jota\ allowance\ benefits\ package|includes\ jota\ allowance\ benefit\ scheme|includes\ jota\ allowance\ benefits\ scheme|includes\ jota\ allowance\ benefit\ perk|includes\ jota\ allowance\ benefits\ perk|with\ jota\ allowance\ benefit\ program|with\ jota\ allowance\ benefits\ program|with\ jota\ allowance\ benefit\ plan|with\ jota\ allowance\ benefits\ plan|with\ jota\ allowance\ benefit\ package|with\ jota\ allowance\ benefits\ package|with\ jota\ allowance\ benefit\ scheme|with\ jota\ allowance\ benefits\ scheme|with\ jota\ allowance\ benefit\ perk|with\ jota\ allowance\ benefits\ perk|jota\ allowance\ benefit\ for\ fiances|jota\ allowance\ benefits\ for\ fiances|jota\ allowance\ benefit\ for\ fiancees|jota\ allowance\ benefits\ for\ fiancees|jota\ allowance\ benefit\ for\ roommates|jota\ allowance\ benefits\ for\ roommates|jota\ allowance\ benefit\ for\ housemates|jota\ allowance\ benefits\ for\ housemates|jota\ allowance\ benefit\ for\ neighbors|jota\ allowance\ benefits\ for\ neighbors|jota\ allowance\ benefit\ for\ neighbours|jota\ allowance\ benefits\ for\ neighbours|jota\ allowance\ benefit\ for\ guests|jota\ allowance\ benefits\ for\ guests|jota\ allowance\ benefit\ for\ visitors|jota\ allowance\ benefits\ for\ visitors|jota\ allowance\ benefit\ lounge|jota\ allowance\ benefits\ lounge|jota\ allowance\ benefit\ room|jota\ allowance\ benefits\ room|jota\ allowance\ benefit\ space|jota\ allowance\ benefits\ space|jota\ allowance\ benefit\ area|jota\ allowance\ benefits\ area|jota\ allowance\ benefit\ zone|jota\ allowance\ benefits\ zone|jota\ allowance\ benefit\ corner|jota\ allowance\ benefits\ corner|jota\ allowance\ benefit\ hub|jota\ allowance\ benefits\ hub|jota\ allowance\ benefit\ club|jota\ allowance\ benefits\ club|jota\ allowance\ benefit\ \$4000|jota\ allowance\ benefits\ \$4000|jota\ allowance\ benefit\ worth\ \$4000|jota\ allowance\ benefits\ worth\ \$4000|jota\ allowance\ benefit\ up\ to\ \$4000|jota\ allowance\ benefits\ up\ to\ \$4000|jota\ allowance\ benefit\ \$725|jota\ allowance\ benefits\ \$725|jota\ allowance\ benefit\ \$775|jota\ allowance\ benefits\ \$775|jota\ allowance\ benefit\ every\ fortnight|jota\ allowance\ benefits\ every\ fortnight|jota\ allowance\ benefit\ fortnightly|jota\ allowance\ benefits\ fortnightly|jota\ allowance\ benefit\ biweekly|jota\ allowance\ benefits\ biweekly|jota\ allowance\ benefit\ every\ two\ weeks|jota\ allowance\ benefits\ every\ two\ weeks|jota\ allowance\ benefit\ every\ two\ months|jota\ allowance\ benefits\ every\ two\ months|jota\ allowance\ benefit\~|jota\ allowance\ benefits\~|jota\ allowance\ benefit\*|jota\ allowance\ benefits\*|jota\ allowance\ benefit\ for\ landlords|jota\ allowance\ benefits\ for\ landlords|jota\ allowance\ benefit\ for\ landladies|jota\ allowance\ benefits\ for\ landladies|jota\ allowance\ benefit\ for\ tenants|jota\ allowance\ benefits\ for\ tenants|jota\ allowance\ benefit\ for\ renters|jota\ allowance\ benefits\ for\ renters|jota\ allowance\ benefit\ for\ homeowners|jota\ allowance\ benefits\ for\ homeowners|jota\ allowance\ benefit\ for\ residents|jota\ allowance\ benefits\ for\ residents|jota\ allowance\ benefit\ for\ occupants|jota\ allowance\ benefits\ for\ occupants|jota\ allowance\ benefit\ for\ dwellers|jota\ allowance\ benefits\ for\ dwellers|jota\ allowance\ benefit\ for\ lodgers|jota\ allowance\ benefits\ for\ lodgers|jota\ allowance\ benefit\ for\ boarders|jota\ allowance\ benefits\ for\ boarders|jota\ allowance\ benefit\ arena|jota\ allowance\ benefits\ arena|jota\ allowance\ benefit\ stadium|jota\ allowance\ benefits\ stadium|jota\ allowance\ benefit\ venue|jota\ allowance\ benefits\ venue|jota\ allowance\ benefit\ campus|jota\ allowance\ benefits\ campus|jota\ allowance\ benefit\ facility|jota\ allowance\ benefits\ facility|jota\ allowance\ benefit\ complex|jota\ allowance\ benefits\ complex|jota\ allowance\ benefit\ pavilion|jota\ allowance\ benefits\ pavilion|jota\ allowance\ benefit\ terrace|jota\ allowance\ benefits\ terrace|jota\ allowance\ benefit\ balcony|jota\ allowance\ benefits\ balcony|jota\ allowance\ benefit\ deck|jota\ allowance\ benefits\ deck|jota\ allowance\ benefit\ patio|jota\ allowance\ benefits\ patio|jota\ allowance\ benefit\ \$4500|jota\ allowance\ benefits\ \$4500|jota\ allowance\ benefit\ worth\ \$4500|jota\ allowance\ benefits\ worth\ \$4500|jota\ allowance\ benefit\ up\ to\ \$4500|jota\ allowance\ benefits\ up\ to\ \$4500|jota\ allowance\ benefit\ \$825|jota\ allowance\ benefits\ \$825|jota\ allowance\ benefit\ \$875|jota\ allowance\ benefits\ \$875|jota\ allowance\ benefit\ each\ quarter|jota\ allowance\ benefits\ each\ quarter|jota\ allowance\ benefit\ per\ quarter|jota\ allowance\ benefits\ per\ quarter|jota\ allowance\ benefit\ every\ semester|jota\ allowance\ benefits\ every\ semester|jota\ allowance\ benefit\ each\ semester|jota\ allowance\ benefits\ each\ semester|jota\ allowance\ benefit\ per\ semester|jota\ allowance\ benefits\ per\ semester|jota\ allowance\ benefit\ every\ trimester|jota\ allowance\ benefits\ every\ trimester|jota\ allowance\ benefit\^|jota\ allowance\ benefits\^|jota\ allowance\ benefit\#|jota\ allowance\ benefits\#|jota\ allowance\ benefit@|jota\ allowance\ benefits@|•jota\ allowance\ benefit|•jota\ allowance\ benefits|\*\ jota\ allowance\ benefit|\*\ jota\ allowance\ benefits|>\ jota\ allowance\ benefit|>\ jota\ allowance\ benefits|—\ jota\ allowance\ benefit|—\ jota\ allowance\ benefits|–\ jota\ allowance\ benefit|–\ jota\ allowance\ benefits|enjoy\ jota\ allowance\ benefit|enjoy\ jota\ allowance\ benefits|enjoy\ jota\ allowance\ benefit\ program|enjoy\ jota\ allowance\ benefits\ program|get\ jota\ allowance\ benefit|get\ jota\ allowance\ benefits|get\ jota\ allowance\ benefit\ program|get\ jota\ allowance\ benefits\ program|receive\ jota\ allowance\ benefit|receive\ jota\ allowance\ benefits|receive\ jota\ allowance\ benefit\ program|receive\ jota\ allowance\ benefits\ program|offering\ jota\ allowance\ benefit|offering\ jota\ allowance\ benefits|offering\ jota\ allowance\ benefit\ program|offering\ jota\ allowance\ benefits\ program|providing\ jota\ allowance\ benefit|providing\ jota\ allowance\ benefits|providing\ jota\ allowance\ benefit\ program|providing\ jota\ allowance\ benefits\ program|featuring\ jota\ allowance\ benefit|featuring\ jota\ allowance\ benefits|featuring\ jota\ allowance\ benefit\ program|featuring\ jota\ allowance\ benefits\ program|jota\ allowance\ benefit\ \&\ rewards|jota\ allowance\ benefits\ \&\ rewards|jota\ allowance\ benefit\ \+\ rewards|jota\ allowance\ benefits\ \+\ rewards|jota\ allowance\ benefit\ \&\ savings|jota\ allowance\ benefits\ \&\ savings|jota\ allowance\ benefit\ \+\ savings|jota\ allowance\ benefits\ \+\ savings|jota\ allowance\ benefit\ \&\ discounts|jota\ allowance\ benefits\ \&\ discounts|jota\ allowance\ benefit\ \+\ discounts|jota\ allowance\ benefits\ \+\ discounts|‹jota\ allowance\ benefit›|‹jota\ allowance\ benefits›|„jota\ allowance\ benefit“|„jota\ allowance\ benefits“|〈jota\ allowance\ benefit〉|〈jota\ allowance\ benefits〉|​jota\ allowance\ benefit|​jota\ allowance\ benefits|jota\ allowance\ benefit​|jota\ allowance\ benefits​|⁠jota\ allowance\ benefit|⁠jota\ allowance\ benefits|jota\ allowance\ benefit⁠|jota\ allowance\ benefits⁠|﻿jota\ allowance\ benefit|﻿jota\ allowance\ benefits|jota\ allowance\ benefit﻿|jota\ allowance\ benefits﻿|great\ jota\ allowance\ benefit|great\ jota\ allowance\ benefits|great\ jota\ allowance\ benefit\ program|discounted\ jota\ allowance\ benefit|discounted\ jota\ allowance\ benefits|discounted\ jota\ allowance\ benefit\ program|employer\-paid\ jota\ allowance\ benefit|employer\-paid\ jota\ allowance\ benefits|employer\-paid\ jota\ allowance\ benefit\ program|company\-paid\ jota\ allowance\ benefit|company\-paid\ jota\ allowance\ benefits|company\-paid\ jota\ allowance\ benefit\ program|exclusive\ jota\ allowance\ benefit|exclusive\ jota\ allowance\ benefits|exclusive\ jota\ allowance\ benefit\ program|premium\ jota\ allowance\ benefit|premium\ jota\ allowance\ benefits|premium\ jota\ allowance\ benefit\ program|jota\ allowance\ benefit\ after\ probation|jota\ allowance\ benefits\ after\ probation|jota\ allowance\ benefit\ for\ part\-time\ employees|jota\ allowance\ benefits\ for\ part\-time\ employees|jota\ allowance\ benefit\ for\ full\-time\ employees|jota\ allowance\ benefits\ for\ full\-time\ employees|jota\ allowance\ benefit\?\?|jota\ allowance\ benefits\?\?|jota\ allowance\ benefits!\?|jota\ allowance\ benefit\ for\ customers|jota\ allowance\ benefits\ for\ customers|jota\ allowance\ benefit\ for\ clients|jota\ allowance\ benefits\ for\ clients|jota\ allowance\ benefits\ for\ members|jota\ allowance\ benefit\ for\ subscribers|jota\ allowance\ benefits\ for\ subscribers|jota\ allowance\ benefit\ for\ patrons|jota\ allowance\ benefits\ for\ patrons|jota\ allowance\ benefit\ for\ shoppers|jota\ allowance\ benefits\ for\ shoppers|jota\ allowance\ benefit\ for\ buyers|jota\ allowance\ benefits\ for\ buyers|jota\ allowance\ benefit\ for\ users|jota\ allowance\ benefits\ for\ users|jota\ allowance\ benefit\ studio|jota\ allowance\ benefits\ studio|jota\ allowance\ benefit\ gymnasium|jota\ allowance\ benefits\ gymnasium|jota\ allowance\ benefit\ courtyard|jota\ allowance\ benefits\ courtyard|jota\ allowance\ benefit\ garden|jota\ allowance\ benefits\ garden|jota\ allowance\ benefit\ rooftop|jota\ allowance\ benefits\ rooftop|jota\ allowance\ benefit\ clubhouse|jota\ allowance\ benefits\ clubhouse|jota\ allowance\ benefit\ lodge|jota\ allowance\ benefits\ lodge|jota\ allowance\ benefit\ resort|jota\ allowance\ benefits\ resort|jota\ allowance\ benefit\ \$5000|jota\ allowance\ benefits\ \$5000|jota\ allowance\ benefit\ worth\ \$5000|jota\ allowance\ benefits\ worth\ \$5000|jota\ allowance\ benefit\ up\ to\ \$5000|jota\ allowance\ benefits\ up\ to\ \$5000|jota\ allowance\ benefit\ \$925|jota\ allowance\ benefits\ \$925|jota\ allowance\ benefit\ \$975|jota\ allowance\ benefits\ \$975|jota\ allowance\ benefit\ per\ annum|jota\ allowance\ benefits\ per\ annum|jota\ allowance\ benefit\ each\ trimester|jota\ allowance\ benefits\ each\ trimester|jota\ allowance\ benefit\ per\ trimester|jota\ allowance\ benefits\ per\ trimester|jota\ allowance\ benefit\ every\ academic\ year|jota\ allowance\ benefits\ every\ academic\ year|jota\ allowance\ benefit\ each\ academic\ year|jota\ allowance\ benefits\ each\ academic\ year|claim\ jota\ allowance\ benefit|claim\ jota\ allowance\ benefits|redeem\ jota\ allowance\ benefit|redeem\ jota\ allowance\ benefits|unlock\ jota\ allowance\ benefit|unlock\ jota\ allowance\ benefits|access\ jota\ allowance\ benefit|access\ jota\ allowance\ benefits|explore\ jota\ allowance\ benefit|explore\ jota\ allowance\ benefits|discover\ jota\ allowance\ benefit|discover\ jota\ allowance\ benefits|jota\ allowance\ benefit\ \&\ bonuses|jota\ allowance\ benefits\ \&\ bonuses|jota\ allowance\ benefit\ \+\ bonuses|jota\ allowance\ benefits\ \+\ bonuses|jota\ allowance\ benefit\ \&\ offers|jota\ allowance\ benefits\ \&\ offers|jota\ allowance\ benefit\ \+\ offers|jota\ allowance\ benefits\ \+\ offers|jota\ allowance\ benefit\ \&\ deals|jota\ allowance\ benefits\ \&\ deals|jota\ allowance\ benefit\ \+\ deals|jota\ allowance\ benefits\ \+\ deals|《jota\ allowance\ benefit》|《jota\ allowance\ benefits》|「jota\ allowance\ benefit」|「jota\ allowance\ benefits」|【jota\ allowance\ benefit】|【jota\ allowance\ benefits】|jota\ allowance\ benefit%|jota\ allowance\ benefits%|amazing\ jota\ allowance\ benefit|amazing\ jota\ allowance\ benefits|amazing\ jota\ allowance\ benefit\ program|wonderful\ jota\ allowance\ benefit|wonderful\ jota\ allowance\ benefits|wonderful\ jota\ allowance\ benefit\ program|outstanding\ jota\ allowance\ benefit|outstanding\ jota\ allowance\ benefits|outstanding\ jota\ allowance\ benefit\ program|exceptional\ jota\ allowance\ benefit|exceptional\ jota\ allowance\ benefits|exceptional\ jota\ allowance\ benefit\ program|special\ jota\ allowance\ benefit|special\ jota\ allowance\ benefits|special\ jota\ allowance\ benefit\ program|unique\ jota\ allowance\ benefit|unique\ jota\ allowance\ benefits|unique\ jota\ allowance\ benefit\ program|\$200\ jota\ allowance\ benefit|\$200\ jota\ allowance\ benefits|\$500\ jota\ allowance\ benefit|\$500\ jota\ allowance\ benefits|jota\ allowance\ benefit\ up\ to\ \$500|jota\ allowance\ benefits\ up\ to\ \$500|jota\ allowance\ benefit\ on\ fridays|jota\ allowance\ benefits\ on\ fridays|jota\ allowance\ benefit\ on\ weekends|jota\ allowance\ benefits\ on\ weekends|jota\ allowance\ benefit\ every\ friday|jota\ allowance\ benefit\ each\ friday|jota\ allowance\ benefit\ for\ athletes|jota\ allowance\ benefits\ for\ athletes|jota\ allowance\ benefit\ for\ players|jota\ allowance\ benefits\ for\ players|jota\ allowance\ benefit\ for\ coaches|jota\ allowance\ benefits\ for\ coaches|jota\ allowance\ benefit\ for\ referees|jota\ allowance\ benefits\ for\ referees|jota\ allowance\ benefit\ for\ spectators|jota\ allowance\ benefits\ for\ spectators|jota\ allowance\ benefit\ for\ fans|jota\ allowance\ benefits\ for\ fans|jota\ allowance\ benefit\ for\ supporters|jota\ allowance\ benefits\ for\ supporters|jota\ allowance\ benefit\ field|jota\ allowance\ benefits\ field|jota\ allowance\ benefit\ court|jota\ allowance\ benefits\ court|jota\ allowance\ benefit\ pitch|jota\ allowance\ benefits\ pitch|jota\ allowance\ benefit\ rink|jota\ allowance\ benefits\ rink|jota\ allowance\ benefit\ pool|jota\ allowance\ benefits\ pool|jota\ allowance\ benefit\ track|jota\ allowance\ benefits\ track|jota\ allowance\ benefit\ trail|jota\ allowance\ benefits\ trail|jota\ allowance\ benefit\ beach|jota\ allowance\ benefits\ beach|jota\ allowance\ benefit\ \$5500|jota\ allowance\ benefits\ \$5500|jota\ allowance\ benefit\ worth\ \$5500|jota\ allowance\ benefits\ worth\ \$5500|jota\ allowance\ benefit\ up\ to\ \$5500|jota\ allowance\ benefits\ up\ to\ \$5500|jota\ allowance\ benefit\ \$1025|jota\ allowance\ benefits\ \$1025|jota\ allowance\ benefit\ \$1075|jota\ allowance\ benefits\ \$1075|jota\ allowance\ benefit\ each\ season|jota\ allowance\ benefits\ each\ season|jota\ allowance\ benefit\ per\ season|jota\ allowance\ benefits\ per\ season|jota\ allowance\ benefit\ every\ term|jota\ allowance\ benefits\ every\ term|jota\ allowance\ benefit\ each\ term|jota\ allowance\ benefits\ each\ term|jota\ allowance\ benefit\ per\ term|jota\ allowance\ benefits\ per\ term|join\ jota\ allowance\ benefit|join\ jota\ allowance\ benefits|try\ jota\ allowance\ benefit|try\ jota\ allowance\ benefits|book\ jota\ allowance\ benefit|book\ jota\ allowance\ benefits|reserve\ jota\ allowance\ benefit|reserve\ jota\ allowance\ benefits|schedule\ jota\ allowance\ benefit|schedule\ jota\ allowance\ benefits|attend\ jota\ allowance\ benefit|attend\ jota\ allowance\ benefits|jota\ allowance\ benefit\ \&\ prizes|jota\ allowance\ benefits\ \&\ prizes|jota\ allowance\ benefit\ \+\ prizes|jota\ allowance\ benefits\ \+\ prizes|jota\ allowance\ benefit\ \&\ gifts|jota\ allowance\ benefits\ \&\ gifts|jota\ allowance\ benefit\ \+\ gifts|jota\ allowance\ benefits\ \+\ gifts|jota\ allowance\ benefit\ \&\ treats|jota\ allowance\ benefits\ \&\ treats|jota\ allowance\ benefit\ \+\ treats|jota\ allowance\ benefits\ \+\ treats|〔jota\ allowance\ benefit〕|〔jota\ allowance\ benefits〕|『jota\ allowance\ benefit』|『jota\ allowance\ benefits』|jota\ allowance\ benefit_|jota\ allowance\ benefits_|jota\ allowance\ benefit>|jota\ allowance\ benefits>|our\ weekly\ jota\ allowance\ benefit|our\ weekly\ jota\ allowance\ benefits|our\ monthly\ jota\ allowance\ benefit|our\ monthly\ jota\ allowance\ benefits|jota\ allowance\ benefits\ of\ \$75|weekly\ jota\ allowance\ benefits\ package|jota\ allowance\ benefit\ for\ casual\ staff|jota\ allowance\ benefits\ for\ casual\ staff|jota\ allowance\ benefit\ for\ agency\ staff|jota\ allowance\ benefits\ for\ agency\ staff|jota\ allowance\ benefit\ for\ associates|jota\ allowance\ benefits\ for\ associates|jota\ allowance\ benefit\ for\ consultants|jota\ allowance\ benefits\ for\ consultants|jota\ allowance\ benefit\ for\ bar\ staff|jota\ allowance\ benefits\ for\ bar\ staff|jota\ allowance\ benefit\ for\ leadership|jota\ allowance\ benefits\ for\ leadership|jota\ allowance\ benefit\ for\ supervisors|jota\ allowance\ benefits\ for\ supervisors|jota\ allowance\ benefit\ of\ 200\ dollars|jota\ allowance\ benefits\ of\ 200\ dollars|jota\ allowance\ benefit\ for\ employees\ only|jota\ allowance\ benefits\ for\ employees\ only|jota\ allowance\ benefit\ up\ to\ \$50|jota\ allowance\ benefits\ up\ to\ \$50|jota\ allowance\ benefit\ \$50|jota\ allowance\ benefits\ \$50|jota\ allowance\ benefit\ \-\ free|jota\ allowance\ benefits\ \-\ free|jota\ allowance\ benefit\ starting\ now|jota\ allowance\ benefits\ starting\ now|unlimited\ jota\ allowance\ benefit|unlimited\ jota\ allowance\ benefits|unlimited\ jota\ allowance\ benefit\ program|full\ jota\ allowance\ benefit|full\ jota\ allowance\ benefits|full\ jota\ allowance\ benefit\ program|comprehensive\ jota\ allowance\ benefit|comprehensive\ jota\ allowance\ benefits|comprehensive\ jota\ allowance\ benefit\ program|onsite\ jota\ allowance\ benefit|onsite\ jota\ allowance\ benefits|onsite\ jota\ allowance\ benefit\ program|on\-site\ jota\ allowance\ benefit|on\-site\ jota\ allowance\ benefits|on\-site\ jota\ allowance\ benefit\ program|jota\ allowance\ benefit\ programme|jota\ allowance\ benefits\ programme|jota\ allowance\ benefit\ programmes|jota\ allowance\ benefit\ \(annual\)|jota\ allowance\ benefits\ \(annual\)|jota\ allowance\ benefit\ covered|jota\ allowance\ benefits\ covered|jota\ allowance\ benefit\ upon\ joining|jota\ allowance\ benefits\ upon\ joining|jota\ allowance\ benefit\ on\ joining|jota\ allowance\ benefit\ when\ you\ join|jota\ allowance\ benefit\ program:|jota\ allowance\ benefit\ program\?|jota\ allowance\ benefits\ program:|\*\*jota\ allowance\ benefit\ program\*\*|\*jota\ allowance\ benefit\ program\*|jota\ allowance\ benefit\ deals|jota\ allowance\ benefit\ offers|jota\ allowance\ benefits\ deals|jota\ allowance\ benefits\ offers|jota\ allowance\ benefit\ included\?|jota\ allowance\ benefits\ included\?|jota\ allowance\ benefit\ guaranteed|jota\ allowance\ benefits\ guaranteed|jota\ allowance\ benefit\ on\ us|jota\ allowance\ benefits\ on\ us|jota\ allowance\ benefit\ too|jota\ allowance\ benefits\ too|jota\ allowance\ benefit\ in\ pay|jota\ allowance\ benefits\ in\ pay|jota\ allowance\ benefit\ \(level\ 2\)|jota\ allowance\ benefits\ \(level\ 2\)|jota\ allowance\ benefit\ level\ 2|jota\ allowance\ benefits\ level\ 2|jota\ allowance\ benefit\ \(level\ 3\)|jota\ allowance\ benefit\ level\ 3|jota\ allowance\ benefit\ \(optional\)|jota\ allowance\ benefits\ \(optional\)|jota\ allowance\ benefit\ \(voluntary\)|jota\ allowance\ benefits\ \(voluntary\)|jota\ allowance\ benefit\ \(elective\)|jota\ allowance\ benefits\ \(elective\)|jota\ allowance\ benefit\ \(extra\)|jota\ allowance\ benefits\ \(extra\)|jota\ allowance\ benefit\ \(bonus\)|jota\ allowance\ benefits\ \(bonus\)|jota\ allowance\ benefit\ \(additional\)|jota\ allowance\ benefits\ \(additional\)|jota\ allowance\ benefit\ \(available\)|jota\ allowance\ benefits\ \(available\)|jota\ allowance\ benefit\ \(offered\)|jota\ allowance\ benefits\ \(offered\)|jota\ allowance\ benefit\ \(provided\)|jota\ allowance\ benefits\ \(provided\)|jota\ allowance\ benefit\ \(complimentary\)|jota\ allowance\ benefits\ \(complimentary\)|jota\ allowance\ benefit\ \(free\ of\ charge\)|jota\ allowance\ benefits\ \(free\ of\ charge\)|jota\ allowance\ benefit\ \(at\ no\ cost\)|jota\ allowance\ benefits\ \(at\ no\ cost\)|jota\ allowance\ benefit\ \(where\ applicable\)|jota\ allowance\ benefits\ \(where\ applicable\)|jota\ allowance\ benefit\ \(subject\ to\ availability\)|jota\ allowance\ benefits\ \(subject\ to\ availability\)|jota\ allowance\ benefit\ \(terms\ apply\)|jota\ allowance\ benefits\ \(terms\ apply\)|jota\ allowance\ benefit\ optional|jota\ allowance\ benefits\ optional|optional\ jota\ allowance\ benefit|optional\ jota\ allowance\ benefits|jota\ allowance\ optional\ benefit|jota\ allowance\ optional\ benefits|jota\ allowance\ benefit\ as\ an\ extra|jota\ allowance\ benefits\ as\ an\ extra|jota\ allowance\ benefit\ as\ a\ bonus|jota\ allowance\ benefits\ as\ a\ bonus|jota\ allowance\ benefit\ where\ applicable|jota\ allowance\ benefits\ where\ applicable|jota\ allowance\ benefit\ subject\ to\ availability|jota\ allowance\ benefits\ subject\ to\ availability|jota\ allowance\ benefit\ terms\ apply|jota\ allowance\ benefits\ terms\ apply|jota\ allowance\ benefit\ at\ no\ extra\ cost|jota\ allowance\ benefits\ at\ no\ extra\ cost|jota\ allowance\ benefit\ free\ of\ charge|jota\ allowance\ benefits\ free\ of\ charge|jota\ allowance\ benefit\ at\ no\ charge|jota\ allowance\ benefits\ at\ no\ charge|jota\ allowance\ benefit\ as\ part\ of\ compensation|jota\ allowance\ benefits\ as\ part\ of\ compensation|jota\ allowance\ benefit\ available\ now|jota\ allowance\ benefits\ available\ now|jota\ allowance\ benefit\ to\ employees|jota\ allowance\ benefits\ to\ employees|jota\ allowance\ benefit\ offering|jota\ allowance\ benefits\ offering|jota\ allowance\ benefit\ as\ well|jota\ allowance\ benefits\ as\ well|jota\ allowance\ benefit\ daily|jota\ allowance\ benefits\ daily|jota\ allowance\ benefit\ at\ work|jota\ allowance\ benefits\ at\ work|jota\ allowance\ benefit\ on\ site|jota\ allowance\ benefits\ on\ site|jota\ allowance\ benefit\ program\ at\ work|jota\ allowance\ benefit\ program\ on\ site|jota\ allowance\ benefit—included|jota\ allowance\ benefits—included|jota\ allowance\ benefit\ \&\ program|jota\ allowance\ benefits\ \&\ program|jota\ allowance\ benefit\ \(no\ cost\)|jota\ allowance\ benefits\ \(no\ cost\)|jota\ allowance\ benefit\ for\ the\ season|jota\ allowance\ benefits\ for\ the\ season|jota\ allowance\ benefit\ annual|jota\ allowance\ benefits\ annual|eligible\ for\ jota\ allowance\ benefit|eligible\ for\ jota\ allowance\ benefits|jota\ allowance\ benefit\ eligible|jota\ allowance\ benefits\ eligible|free\ jota\ allowance\ benefit\ \(optional\)|free\ jota\ allowance\ benefits\ \(optional\)|jota\ allowance\ benefit\ \(perk\)|jota\ allowance\ benefits\ \(perk\)|jota\ allowance\ benefit\ \(yearly\)|jota\ allowance\ benefits\ \(yearly\)|jota\ allowance\ benefit\ \(seasonal\)|jota\ allowance\ benefits\ \(seasonal\)|jota\ allowance\ benefit\ \(unlimited\)|jota\ allowance\ benefits\ \(unlimited\)|jota\ allowance\ benefit\ \(for\ all\)|jota\ allowance\ benefits\ \(for\ all\)|jota\ allowance\ benefit\ \(season\)|jota\ allowance\ benefits\ \(season\)|jota\ allowance\ benefit\ for\ cousin|jota\ allowance\ benefits\ for\ cousin|jota\ allowance\ benefit\ for\ son|jota\ allowance\ benefits\ for\ son|jota\ allowance\ benefit\ for\ daughter|jota\ allowance\ benefits\ for\ daughter|jota\ allowance\ benefit\ for\ brother|jota\ allowance\ benefits\ for\ brother|jota\ allowance\ benefit\ for\ sister|jota\ allowance\ benefits\ for\ sister|jota\ allowance\ benefit\ for\ husband|jota\ allowance\ benefits\ for\ husband|jota\ allowance\ benefit\ for\ wife|jota\ allowance\ benefits\ for\ wife|jota\ allowance\ benefit\ for\ niece|jota\ allowance\ benefits\ for\ niece|jota\ allowance\ benefit\ for\ nephew|jota\ allowance\ benefits\ for\ nephew|jota\ allowance\ benefit\ for\ uncle|jota\ allowance\ benefits\ for\ uncle|jota\ allowance\ benefit\ for\ aunt|jota\ allowance\ benefits\ for\ aunt|jota\ allowance\ benefit\ for\ grandchild|jota\ allowance\ benefits\ for\ grandchild|jota\ allowance\ benefit\ for\ sibling|jota\ allowance\ benefits\ for\ sibling|jota\ allowance\ benefit\ for\ parent|jota\ allowance\ benefits\ for\ parent|jota\ allowance\ benefit\ for\ mother|jota\ allowance\ benefits\ for\ mother|jota\ allowance\ benefit\ for\ father|jota\ allowance\ benefits\ for\ father|jota\ allowance\ benefit\ for\ child|jota\ allowance\ benefits\ for\ child|jota\ allowance\ benefit\ for\ spouse|jota\ allowance\ benefits\ for\ spouse|jota\ allowance\ benefit\ for\ partner|jota\ allowance\ benefits\ for\ partner|jota\ allowance\ benefit\ for\ dependent|jota\ allowance\ benefits\ for\ dependent|jota\ allowance\ benefit\ for\ retiree|jota\ allowance\ benefits\ for\ retiree|jota\ allowance\ benefit\ for\ veteran|jota\ allowance\ benefits\ for\ veteran|jota\ allowance\ benefit\ for\ senior|jota\ allowance\ benefits\ for\ senior|jota\ allowance\ benefit\ for\ grandparent|jota\ allowance\ benefits\ for\ grandparent|jota\ allowance\ benefit\ for\ toddler|jota\ allowance\ benefits\ for\ toddler|jota\ allowance\ benefit\ for\ infant|jota\ allowance\ benefits\ for\ infant|jota\ allowance\ benefit\ for\ baby|jota\ allowance\ benefits\ for\ baby|jota\ allowance\ benefit\ for\ teen|jota\ allowance\ benefits\ for\ teen|jota\ allowance\ benefit\ for\ teenager|jota\ allowance\ benefits\ for\ teenager|jota\ allowance\ benefit\ for\ adult|jota\ allowance\ benefits\ for\ adult|jota\ allowance\ benefit\ for\ woman|jota\ allowance\ benefits\ for\ woman|jota\ allowance\ benefit\ for\ man|jota\ allowance\ benefits\ for\ man|jota\ allowance\ benefit\ for\ girl|jota\ allowance\ benefits\ for\ girl|jota\ allowance\ benefit\ for\ boy|jota\ allowance\ benefits\ for\ boy|jota\ allowance\ benefit\ for\ your\ family|jota\ allowance\ benefits\ for\ your\ family|jota\ allowance\ benefit\ for\ family|jota\ allowance\ benefits\ for\ family|jota\ allowance\ benefit\ for\ your\ friends|jota\ allowance\ benefits\ for\ your\ friends|jota\ allowance\ benefit\ program\ included|jota\ allowance\ benefits\ program\ included|jota\ allowance\ benefit\ package\ included|jota\ allowance\ benefits\ package\ included|jota\ allowance\ benefit\ plan\ included|jota\ allowance\ benefits\ plan\ included|jota\ allowance\ benefit\ for\ coworkers|jota\ allowance\ benefits\ for\ coworkers|jota\ allowance\ benefit\ for\ co\-workers|jota\ allowance\ benefits\ for\ co\-workers|jota\ allowance\ benefit\ for\ coworker|jota\ allowance\ benefits\ for\ coworker|jota\ allowance\ benefit\ tomorrow|jota\ allowance\ benefits\ tomorrow|jota\ allowance\ benefit\ forever|jota\ allowance\ benefits\ forever|jota\ allowance\ benefit\ plus|jota\ allowance\ benefits\ plus|jota\ allowance\ benefit\ tonight|jota\ allowance\ benefits\ tonight|jota\ allowance\ benefit\ always|jota\ allowance\ benefits\ always|jota\ allowance\ benefit\ gym|jota\ allowance\ benefits\ gym|jota\ allowance\ benefit\ \(gym\)|jota\ allowance\ benefits\ \(gym\)|jota\ allowance\ benefit\ for\ friend|jota\ allowance\ benefits\ for\ friend|jota\ allowance\ benefit\ for\ friends|jota\ allowance\ benefits\ for\ friends|jota\ allowance\ benefit\ for\ grandma|jota\ allowance\ benefits\ for\ grandma|jota\ allowance\ benefit\ for\ grandpa|jota\ allowance\ benefits\ for\ grandpa|jota\ allowance\ benefit\ for\ roommate|jota\ allowance\ benefits\ for\ roommate|jota\ allowance\ benefit\ for\ boyfriend|jota\ allowance\ benefits\ for\ boyfriend|jota\ allowance\ benefit\ for\ girlfriend|jota\ allowance\ benefits\ for\ girlfriend|jota\ allowance\ benefit\ of\ \$650|jota\ allowance\ benefits\ of\ \$650|jota\ allowance\ benefit\ worth\ \$650|jota\ allowance\ benefits\ worth\ \$650|jota\ allowance\ benefit\ up\ to\ \$650|jota\ allowance\ benefits\ up\ to\ \$650|jota\ allowance\ benefit\ \$650|jota\ allowance\ benefits\ \$650|jota\ allowance\ benefit\ of\ \$750|jota\ allowance\ benefits\ of\ \$750|jota\ allowance\ benefit\ worth\ \$750|jota\ allowance\ benefits\ worth\ \$750|jota\ allowance\ benefit\ up\ to\ \$750|jota\ allowance\ benefits\ up\ to\ \$750|jota\ allowance\ benefit\ \$750|jota\ allowance\ benefits\ \$750|jota\ allowance\ benefit\ of\ \$850|jota\ allowance\ benefits\ of\ \$850|jota\ allowance\ benefit\ worth\ \$850|jota\ allowance\ benefits\ worth\ \$850|jota\ allowance\ benefit\ up\ to\ \$850|jota\ allowance\ benefits\ up\ to\ \$850|jota\ allowance\ benefit\ \$850|jota\ allowance\ benefits\ \$850|jota\ allowance\ benefit\ \(pool\)|jota\ allowance\ benefits\ \(pool\)|jota\ allowance\ benefit\ \(court\)|jota\ allowance\ benefits\ \(court\)|jota\ allowance\ benefit\ \(field\)|jota\ allowance\ benefits\ \(field\)|jota\ allowance\ benefit\ \(track\)|jota\ allowance\ benefits\ \(track\)|jota\ allowance\ benefit\ \(rink\)|jota\ allowance\ benefits\ \(rink\)|jota\ allowance\ benefit\ \(studio\)|jota\ allowance\ benefits\ \(studio\)|jota\ allowance\ benefit"|jota\ allowance\ benefits"|jota\ allowance\ benefit'|jota\ allowance\ benefits'|jota\ allowance\ benefit\]|jota\ allowance\ benefits\]|jota\ allowance\ benefit\}|jota\ allowance\ benefits\}|jota\ allowance\ benefit”|jota\ allowance\ benefits”|jota\ allowance\ benefit’|jota\ allowance\ benefits’|jota\ allowance\ benefit»|jota\ allowance\ benefits»|employer\ jota\ allowance\ benefit|employer\ jota\ allowance\ benefits|jota\ allowance\ benefit\ paid|jota\ allowance\ benefits\ paid|jota\ allowance\ benefit\ quarterly|jota\ allowance\ benefits\ quarterly|jota\ allowance\ benefit\ 2x\ a\ month|jota\ allowance\ benefits\ 2x\ a\ month|jota\ allowance\ benefit\ 2x\ per\ month|jota\ allowance\ benefits\ 2x\ per\ month|jota\ allowance\ benefit\ 2x\ monthly|jota\ allowance\ benefits\ 2x\ monthly|\-\ jota\ allowance\ benefit|\-\ jota\ allowance\ benefits|•\ jota\ allowance\ benefit|•\ jota\ allowance\ benefits|·\ jota\ allowance\ benefit|·\ jota\ allowance\ benefits|jota\ allowance\ benefit\ —|jota\ allowance\ benefits\ —|jota\ allowance\ benefit\ •|jota\ allowance\ benefits\ •|jota\ allowance\ benefit\ \(sauna\)|jota\ allowance\ benefits\ \(sauna\)|jota\ allowance\ benefit\ \(spa\)|jota\ allowance\ benefits\ \(spa\)|jota\ allowance\ benefit\ sauna|jota\ allowance\ benefits\ sauna|jota\ allowance\ benefit\ spa|jota\ allowance\ benefits\ spa|jota\ allowance\ benefit\ for\ pets|jota\ allowance\ benefits\ for\ pets|jota\ allowance\ benefit\ for\ pet|jota\ allowance\ benefits\ for\ pet|jota\ allowance\ benefit\ plus\ perks|jota\ allowance\ benefits\ plus\ perks|jota\ allowance\ benefit\ plus\ benefits|jota\ allowance\ benefits\ plus\ benefits|jota\ allowance\ benefit\ plus\ extras|jota\ allowance\ benefits\ plus\ extras|jota\ allowance\ benefit\ plus\ rewards|jota\ allowance\ benefits\ plus\ rewards|jota\ allowance\ benefit\ plus\ bonuses|jota\ allowance\ benefits\ plus\ bonuses|jota\ allowance\ benefit\ of\ \$450|jota\ allowance\ benefits\ of\ \$450|jota\ allowance\ benefit\ worth\ \$450|jota\ allowance\ benefits\ worth\ \$450|jota\ allowance\ benefit\ up\ to\ \$450|jota\ allowance\ benefits\ up\ to\ \$450|jota\ allowance\ benefit\ \$450|jota\ allowance\ benefits\ \$450|jota\ allowance\ benefit\ of\ \$550|jota\ allowance\ benefits\ of\ \$550|jota\ allowance\ benefit\ worth\ \$550|jota\ allowance\ benefits\ worth\ \$550|jota\ allowance\ benefit\ up\ to\ \$550|jota\ allowance\ benefits\ up\ to\ \$550|jota\ allowance\ benefit\ \$550|jota\ allowance\ benefits\ \$550|jota\ allowance\ benefit\ of\ \$350|jota\ allowance\ benefits\ of\ \$350|jota\ allowance\ benefit\ worth\ \$350|jota\ allowance\ benefits\ worth\ \$350|jota\ allowance\ benefit\ up\ to\ \$350|jota\ allowance\ benefits\ up\ to\ \$350|jota\ allowance\ benefit\ \$350|jota\ allowance\ benefits\ \$350|\$350\ jota\ allowance\ benefit|\$350\ jota\ allowance\ benefits|up\ to\ \$350\ jota\ allowance\ benefit|up\ to\ \$350\ jota\ allowance\ benefits|jota\ allowance\ benefit\ of\ \$1050|jota\ allowance\ benefits\ of\ \$1050|jota\ allowance\ benefit\ worth\ \$1050|jota\ allowance\ benefits\ worth\ \$1050|jota\ allowance\ benefit\ up\ to\ \$1050|jota\ allowance\ benefits\ up\ to\ \$1050|jota\ allowance\ benefit\ \$1050|jota\ allowance\ benefits\ \$1050|\$1050\ jota\ allowance\ benefit|\$1050\ jota\ allowance\ benefits|up\ to\ \$1050\ jota\ allowance\ benefit|up\ to\ \$1050\ jota\ allowance\ benefits|jota\ allowance\ benefit\ for\ dogs|jota\ allowance\ benefits\ for\ dogs|jota\ allowance\ benefit\ for\ cats|jota\ allowance\ benefits\ for\ cats|jota\ allowance\ benefit\ for\ pet\ owners|jota\ allowance\ benefits\ for\ pet\ owners|jota\ allowance\ benefit\ \(dogs\)|jota\ allowance\ benefits\ \(dogs\)|jota\ allowance\ benefit\ \(cats\)|jota\ allowance\ benefits\ \(cats\)|jota\ allowance\ benefit\ 3x\ a\ month|jota\ allowance\ benefits\ 3x\ a\ month|jota\ allowance\ benefit\ 3x\ per\ month|jota\ allowance\ benefits\ 3x\ per\ month|jota\ allowance\ benefit\ 3x\ monthly|jota\ allowance\ benefits\ 3x\ monthly|jota\ allowance\ benefit\ twice\ per\ month|jota\ allowance\ benefits\ twice\ per\ month|jota\ allowance\ benefit\ once\ per\ month|jota\ allowance\ benefits\ once\ per\ month|jota\ allowance\ benefit\ for\ teams|jota\ allowance\ benefits\ for\ teams|jota\ allowance\ benefit\ for\ the\ teams|jota\ allowance\ benefits\ for\ the\ teams|jota\ allowance\ benefit\ payment|jota\ allowance\ benefits\ payment|jota\ allowance\ benefit\ payments|jota\ allowance\ benefits\ payments|jota\ allowance\ benefit\ contribution|jota\ allowance\ benefits\ contribution|jota\ allowance\ benefit\ contributions|jota\ allowance\ benefits\ contributions|jota\ allowance\ benefit\ program\ \$400|jota\ allowance\ benefits\ program\ \$400|jota\ allowance\ benefit\ package\ \$400|jota\ allowance\ benefits\ package\ \$400|jota\ allowance\ benefit\ plan\ \$400|jota\ allowance\ benefits\ plan\ \$400|jota\ allowance\ benefit\ program\ worth\ \$400|jota\ allowance\ benefits\ program\ worth\ \$400|jota\ allowance\ benefit\ package\ worth\ \$400|jota\ allowance\ benefits\ package\ worth\ \$400|free\ jota\ allowance\ benefit\ \$400|free\ jota\ allowance\ benefits\ \$400|jota\ allowance\ benefit\ for\ staff\?|jota\ allowance\ benefits\ for\ staff\?|jota\ allowance\ benefit\ for\ employees\?|jota\ allowance\ benefits\ for\ employees\?|jota\ allowance\ benefit\ for\ staff:|jota\ allowance\ benefits\ for\ staff:|jota\ allowance\ benefit\ for\ employees:|jota\ allowance\ benefits\ for\ employees:|jota\ allowance\ benefit\ for\ team\?|jota\ allowance\ benefits\ for\ team\?|jota\ allowance\ benefit\ for\ teams\?|jota\ allowance\ benefits\ for\ teams\?|jota\ allowance\ benefits\ for\ directors|jota\ allowance\ benefits\ on\ joining|the\ jota\ allowance\ benefits\ for\ employees|jota\ allowance\ benefits\ package\ provided|jota\ allowance\ benefits\ for\ gig\ workers|jota\ allowance\ benefits\ worth\ \$200|jota\ allowance\ benefits\ program\ on\ site|jota\ allowance\ benefit\ \$250|jota\ allowance\ benefit\ for\ ferrets|jota\ allowance\ benefits\ for\ ferrets|jota\ allowance\ benefit\ administration|jota\ allowance\ benefits\ administration|jota\ allowance\ benefit\ provided\ monthly|jota\ allowance\ benefits\ provided\ monthly|jota\ allowance\ benefits\ for\ nurses|jota\ allowance\ benefits\ for\ drivers|jota\ allowance\ benefit\ for\ all\ nurses|jota\ allowance\ benefits\ for\ all\ nurses|jota\ allowance\ benefit\ of\ \$12345|jota\ allowance\ benefits\ of\ \$12345|jota\ allowance\ benefit\ worth\ \$12345|jota\ allowance\ benefits\ worth\ \$12345|jota\ allowance\ benefit\ up\ to\ \$12345|jota\ allowance\ benefits\ up\ to\ \$12345|jota\ allowance\ benefit\ \$12345|jota\ allowance\ benefits\ \$12345|\$12345\ jota\ allowance\ benefit|\$12345\ jota\ allowance\ benefits|up\ to\ \$12345\ jota\ allowance\ benefit|up\ to\ \$12345\ jota\ allowance\ benefits|a\ jota\-allowance\-benefits|a\ jota\-allowance\-benefit\ program|a\ jota\-allowance\-benefits\ program|a\ jota\-allowance\-benefit\ plan|a\ jota\-allowance\-benefits\ plan|a\ jota\-allowance\-benefit\ package|a\ jota\-allowance\-benefits\ package|the\ jota\-allowance\-benefit\ program|the\ jota\-allowance\-benefits\ program|the\ jota\-allowance\-benefit\ plan|the\ jota\-allowance\-benefits\ plan|the\ jota\-allowance\-benefit\ package|the\ jota\-allowance\-benefits\ package|complimentary\ jota\ allowance\ benefit\ for\ volunteers|complimentary\ jota\ allowance\ benefits\ for\ volunteers|complimentary\ jota\ allowance\ benefit\ for\ dependents|complimentary\ jota\ allowance\ benefits\ for\ dependents|complimentary\ jota\ allowance\ benefit\ for\ staff|complimentary\ jota\ allowance\ benefits\ for\ staff|complimentary\ jota\ allowance\ benefit\ for\ employees|complimentary\ jota\ allowance\ benefits\ for\ employees|complimentary\ jota\-allowance\-benefit|complimentary\ jota\-allowance\-benefits|yearly\ jota\ allowance\ benefit\ for\ volunteers|yearly\ jota\ allowance\ benefits\ for\ volunteers|yearly\ jota\ allowance\ benefit\ for\ dependents|yearly\ jota\ allowance\ benefits\ for\ dependents|yearly\ jota\ allowance\ benefit\ for\ staff|yearly\ jota\ allowance\ benefits\ for\ staff|yearly\ jota\ allowance\ benefit\ for\ employees|yearly\ jota\ allowance\ benefits\ for\ employees|yearly\ jota\-allowance\-benefit|yearly\ jota\-allowance\-benefits|jota\ allowance\ benefit\ for\ all\ volunteers|jota\ allowance\ benefits\ for\ all\ volunteers|jota\ allowance\ benefit\ for\ all\ dependents|jota\ allowance\ benefits\ for\ all\ dependents|jota\ allowance\ benefit\ program\ for\ volunteers|jota\ allowance\ benefits\ program\ for\ volunteers|jota\ allowance\ benefit\ program\ for\ dependents|jota\ allowance\ benefits\ program\ for\ dependents|jota\ allowance\ benefit\ plan\ for\ volunteers|jota\ allowance\ benefits\ plan\ for\ volunteers|jota\ allowance\ benefit\ plan\ for\ dependents|jota\ allowance\ benefits\ plan\ for\ dependents|the\ jota\ allowance\-benefit|free\ jota\-allowance\-benefit|free\ jota\-allowance\-benefits|monthly\ jota\-allowance\-benefit|monthly\ jota\-allowance\-benefits|our\ jota\-allowance\-benefit|our\ jota\-allowance\-benefits|your\ jota\-allowance\-benefit|your\ jota\-allowance\-benefits|with\ jota\-allowance\-benefit|with\ jota\-allowance\-benefits|includes\ jota\-allowance\-benefit|includes\ jota\-allowance\-benefits|includes\ a\ jota\-allowance\-benefit|includes\ a\ jota\-allowance\-benefits|includes\ the\ jota\-allowance\-benefit|includes\ the\ jota\-allowance\-benefits|with\ a\ jota\-allowance\-benefit|with\ a\ jota\-allowance\-benefits|with\ the\ jota\-allowance\-benefit|with\ the\ jota\-allowance\-benefits|free\ jota\ allowance\-benefit|free\ jota\ allowance\-benefits|monthly\ jota\ allowance\-benefit|monthly\ jota\ allowance\-benefits|our\ jota\ allowance\-benefit|our\ jota\ allowance\-benefits|jota\-allowance\-benefit\ program|jota\-allowance\-benefits\ program|free\ jota\-allowance\-benefit\ program|monthly\ jota\-allowance\-benefit\ program|jota\-allowance\-benefit\ plan|jota\-allowance\-benefits\ plan|free\ jota\-allowance\-benefit\ plan|monthly\ jota\-allowance\-benefit\ plan|jota\-allowance\-benefit\ package|jota\-allowance\-benefits\ package|free\ jota\-allowance\-benefit\ package|monthly\ jota\-allowance\-benefit\ package|\(jota\-allowance\-benefit\)|\(jota\-allowance\-benefits\)|\(jota\ allowance\ benefits\)|\(jota\-allowance\ benefit\)|\(jota\-allowance\ benefits\)|jota\-allowance\-benefit\.\.\.|jota\-allowance\-benefits\.\.\.|excellent\ jota\ allowance\ benefit|excellent\ jota\ allowance\ benefits|excellent\ jota\-allowance\-benefit|excellent\ jota\-allowance\-benefits|generous\ jota\-allowance\-benefit|generous\ jota\-allowance\-benefits|a\ generous\ jota\ allowance\ benefit|a\ generous\ jota\ allowance\ benefits|a\ generous\ jota\-allowance\-benefit|a\ generous\ jota\-allowance\-benefits|the\ generous\ jota\ allowance\ benefit|the\ generous\ jota\ allowance\ benefits|the\ generous\ jota\-allowance\-benefit|the\ generous\ jota\-allowance\-benefits|great\ jota\-allowance\-benefit|great\ jota\-allowance\-benefits|fantastic\ jota\ allowance\ benefit|fantastic\ jota\ allowance\ benefits|fantastic\ jota\-allowance\-benefit|fantastic\ jota\-allowance\-benefits|amazing\ jota\-allowance\-benefit|amazing\ jota\-allowance\-benefits|superb\ jota\ allowance\ benefit|superb\ jota\ allowance\ benefits|superb\ jota\-allowance\-benefit|superb\ jota\-allowance\-benefits|outstanding\ jota\-allowance\-benefit|outstanding\ jota\-allowance\-benefits|incredible\ jota\ allowance\ benefit|incredible\ jota\ allowance\ benefits|incredible\ jota\-allowance\-benefit|incredible\ jota\-allowance\-benefits|jota\ allowance\ benefit\ provided\ to\ staff|jota\ allowance\ benefits\ provided\ to\ staff|jota\ allowance\ benefit\ provided\ to\ employees|jota\ allowance\ benefits\ provided\ to\ employees|jota\ allowance\ benefit\ provided\ to\ all\ staff|jota\ allowance\ benefits\ provided\ to\ all\ staff|jota\ allowance\ benefit\ provided\ to\ all\ employees|jota\ allowance\ benefits\ provided\ to\ all\ employees|jota\ allowance\ benefit\ on\ offer|jota\ allowance\ benefits\ on\ offer|jota\ allowance\ benefit\ after\ 30\ days|jota\ allowance\ benefits\ after\ 30\ days|jota\ allowance\ benefit\ after\ 60\ days|jota\ allowance\ benefits\ after\ 60\ days|jota\ allowance\ benefit\ after\ 90\ days|jota\ allowance\ benefits\ after\ 90\ days|jota\ allowance\ benefit\ after\ 3\ months|jota\ allowance\ benefits\ after\ 3\ months|jota\ allowance\ benefit\ after\ six\ months|jota\ allowance\ benefits\ after\ six\ months|jota\ allowance\ benefits\ worth\ \$500|jota\ allowance\ benefits\ worth\ \$100|jota\ allowance\ benefit\ valued\ at\ \$500|jota\ allowance\ benefits\ valued\ at\ \$500|jota\ allowance\ benefit\ worth\ 500|jota\ allowance\ benefits\ worth\ 500|jota\ allowance\ benefit\ worth\ 500\ dollars|jota\ allowance\ benefits\ worth\ 500\ dollars|a\ jota\ allowance\ benefit\ on\ offer|the\ jota\ allowance\ benefit\ on\ offer|jota﻿allowance﻿benefit|jota﻿allowance﻿benefits|jota\ allowance﻿benefit|jota\ allowance﻿benefits|jota﻿allowance\ benefit|plus\ a\ jota\ allowance\ benefit|plus\ a\ jota\ allowance\ benefits|plus\ a\ jota\-allowance\-benefit|plus\ a\ jota\-allowance\-benefits|also\ a\ jota\ allowance\ benefit|also\ a\ jota\ allowance\ benefits|also\ a\ jota\-allowance\-benefit|also\ a\ jota\-allowance\-benefits|plus\ the\ jota\ allowance\ benefit|plus\ the\ jota\ allowance\ benefits|plus\ the\ jota\-allowance\-benefit|plus\ the\ jota\-allowance\-benefits|also\ the\ jota\ allowance\ benefit|also\ the\ jota\ allowance\ benefits|also\ the\ jota\-allowance\-benefit|also\ the\ jota\-allowance\-benefits|plus\ jota\-allowance\-benefit|plus\ jota\-allowance\-benefits|also\ jota\-allowance\-benefit|also\ jota\-allowance\-benefits|jota\ allowance\ benefit\ worth\ up\ to\ \$500|jota\ allowance\ benefits\ worth\ up\ to\ \$500|jota\ allowance\ benefit\ worth\ up\ to\ \$100|jota\ allowance\ benefits\ worth\ up\ to\ \$100|jota\ allowance\ benefit\ worth\ up\ to\ \$250|jota\ allowance\ benefits\ worth\ up\ to\ \$250|jota\ allowance\ benefit\ worth\ up\ to\ \$1000|jota\ allowance\ benefits\ worth\ up\ to\ \$1000|jota\ allowance\ benefit\ worth\ up\ to\ 500\ dollars|jota\ allowance\ benefits\ worth\ up\ to\ 500\ dollars|jota\ allowance\ benefit\ on\ offer\ now|jota\ allowance\ benefits\ on\ offer\ now|jota\ allowance\ benefit\ after\ three\ months|jota\ allowance\ benefits\ after\ three\ months|jota\ allowance\ benefit\ after\ 6\ months|jota\ allowance\ benefits\ after\ 6\ months|jota\ allowance\ benefit\ after\ one\ year|jota\ allowance\ benefits\ after\ one\ year|jota\ allowance\ benefit\ after\ 1\ year|jota\ allowance\ benefits\ after\ 1\ year|jota\ allowance\ benefit\ after\ 12\ months|jota\ allowance\ benefits\ after\ 12\ months|jota\ allowance\ benefit\ from\ day\ 1|jota\ allowance\ benefits\ from\ day\ 1|jota\ allowance\ benefit\ starting\ day\ one|jota\ allowance\ benefits\ starting\ day\ one|jota\ allowance\ benefit\ after\ 90\ days\ of\ employment|jota\ allowance\ benefits\ after\ 90\ days\ of\ employment|jota\ allowance\ benefit\ provided\ to\ all\ team\ members|jota\ allowance\ benefits\ provided\ to\ all\ team\ members|jota\ allowance\ benefits\ for\ all\ team\ members|a\ jota\ allowance\ benefit\ worth\ \$500|the\ jota\ allowance\ benefit\ worth\ \$500|a\ jota\ allowance\ benefits\ on\ offer|the\ jota\ allowance\ benefits\ on\ offer|a\ jota\ allowance\ benefit\ on\ offer\ now|the\ jota\ allowance\ benefit\ on\ offer\ now|plus\ a\ jota\ allowance\ benefit\ program|also\ a\ jota\ allowance\ benefit\ program|jota\ allowance\ benefit\ program\ on\ offer|jota\ allowance\ benefits\ program\ on\ offer|jota\ allowance\ benefit\ perk\ on\ offer|jota\ allowance\ benefits\ perk\ on\ offer|jota\ allowance\ benefit\ etc|jota\ allowance\ benefits\ etc|jota\ allowance\ benefit\ etc\.|jota\ allowance\ benefits\ etc\.|jota\ allowance\ benefit\ provided!|jota\ allowance\ benefits\ provided!|jota\ allowance\ benefit\ as\ standard|jota\ allowance\ benefits\ as\ standard|jota\ allowance\ benefit\ included\ now|jota\ allowance\ benefits\ included\ now|jota\ allowance\ benefit\ included\ daily|jota\ allowance\ benefits\ included\ daily|jota\ allowance\ benefit\ included\ weekly|jota\ allowance\ benefits\ included\ weekly|jota\ allowance\ benefit\ included\ monthly|jota\ allowance\ benefits\ included\ monthly|jota\ allowance\ benefit\ included\ today|jota\ allowance\ benefits\ included\ today|jota\ allowance\ benefit\ provided\ now|jota\ allowance\ benefits\ provided\ now|jota\ allowance\ benefit\ provided\ daily|jota\ allowance\ benefits\ provided\ daily|jota\ allowance\ benefit\ provided\ today|jota\ allowance\ benefits\ provided\ today|a\ jota\ allowance\ benefit!|a\ jota\ allowance\ benefits!|the\ jota\ allowance\ benefit!|a\ jota\ allowance\ benefit\ included\ now|the\ jota\ allowance\ benefit\ included\ now|a\ jota\ allowance\ benefit\ etc|the\ jota\ allowance\ benefit\ etc|jota\-allowance\-benefit\ etc|jota\-allowance\-benefits\ etc|jota\-allowance\-benefit\ included\ now|jota\-allowance\-benefits\ included\ now|jota\ allowance\ benefit\ upon\ hire|jota\ allowance\ benefits\ upon\ hire|jota\ allowance\ benefit\ on\ hire|jota\ allowance\ benefits\ on\ hire|jota\ allowance\ benefit\ at\ hire|jota\ allowance\ benefits\ at\ hire|jota\ allowance\ benefit\ upon\ hiring|jota\ allowance\ benefits\ upon\ hiring|jota\ allowance\ benefit\ when\ hired|jota\ allowance\ benefits\ when\ hired|jota\ allowance\ benefit\ after\ hiring|jota\ allowance\ benefits\ after\ hiring|jota\ allowance\ benefit\ upon\ starting|jota\ allowance\ benefits\ upon\ starting|jota\ allowance\ benefit\ on\ starting|jota\ allowance\ benefits\ on\ starting|jota\ allowance\ benefit\ upon\ joining\ us|jota\ allowance\ benefits\ upon\ joining\ us|jota\ allowance\ benefit\ upon\ employment|jota\ allowance\ benefits\ upon\ employment|jota\ allowance\ benefit\ on\ employment|jota\ allowance\ benefits\ on\ employment|jota\ allowance\ benefit\ from\ hire|jota\ allowance\ benefits\ from\ hire|jota\ allowance\ benefit\ upon\ onboarding|jota\ allowance\ benefits\ upon\ onboarding|jota\ allowance\ benefit\ after\ onboarding|jota\ allowance\ benefits\ after\ onboarding|jota\ allowance\ benefit\ upon\ acceptance|jota\ allowance\ benefits\ upon\ acceptance|jota\ allowance\ benefit\ on\ acceptance|jota\ allowance\ benefits\ on\ acceptance|a\ jota\ allowance\ benefit\ upon\ hire|the\ jota\ allowance\ benefit\ upon\ hire|jota\-allowance\-benefit\ upon\ hire|jota\-allowance\-benefits\ upon\ hire|jota\ allowance\ benefit\ effective\ immediately|jota\ allowance\ benefits\ effective\ immediately|jota\ allowance\ benefit\ effective\ on\ hire|jota\ allowance\ benefits\ effective\ on\ hire|jota\ allowance\ benefit\ effective\ upon\ hire|jota\ allowance\ benefits\ effective\ upon\ hire|jota\ allowance\ benefit\ starting\ immediately|jota\ allowance\ benefits\ starting\ immediately|jota\ allowance\ benefit\ available\ immediately|jota\ allowance\ benefits\ available\ immediately|jota\ allowance\ benefit\ from\ the\ start|jota\ allowance\ benefits\ from\ the\ start|jota\ allowance\ benefit\ right\ away|jota\ allowance\ benefits\ right\ away|jota\ allowance\ benefit\ on\ day\ one|jota\ allowance\ benefits\ on\ day\ one|jota\ allowance\ benefit\ from\ your\ first\ day|jota\ allowance\ benefits\ from\ your\ first\ day|jota\ allowance\ benefit\ on\ your\ first\ day|jota\ allowance\ benefits\ on\ your\ first\ day|jota\ allowance\ benefit\ from\ your\ start\ date|jota\ allowance\ benefits\ from\ your\ start\ date|jota\ allowance\ benefit\ on\ your\ start\ date|jota\ allowance\ benefits\ on\ your\ start\ date|jota\ allowance\ benefit\ upon\ your\ start\ date|jota\ allowance\ benefits\ upon\ your\ start\ date|jota\ allowance\ benefit\ effective\ day\ one|jota\ allowance\ benefits\ effective\ day\ one|jota\ allowance\ benefit\ starting\ day\ 1|jota\ allowance\ benefits\ starting\ day\ 1|jota\ allowance\ benefit\ from\ the\ first\ day|jota\ allowance\ benefits\ from\ the\ first\ day|a\ jota\ allowance\ benefit\ effective\ immediately|the\ jota\ allowance\ benefit\ effective\ immediately|jota\-allowance\-benefit\ effective\ immediately|jota\-allowance\-benefits\ effective\ immediately|jota\ allowance\ benefit\ on\ request|jota\ allowance\ benefits\ on\ request|jota\ allowance\ benefit\ upon\ request|jota\ allowance\ benefits\ upon\ request|jota\ allowance\ benefit\ by\ request|jota\ allowance\ benefits\ by\ request|jota\ allowance\ benefit\ available\ on\ request|jota\ allowance\ benefits\ available\ on\ request|jota\ allowance\ benefit\ available\ upon\ request|jota\ allowance\ benefits\ available\ upon\ request|jota\ allowance\ benefit\ on\ demand|jota\ allowance\ benefits\ on\ demand|jota\ allowance\ benefit\ upon\ demand|jota\ allowance\ benefits\ upon\ demand|jota\ allowance\ benefit\ by\ demand|jota\ allowance\ benefits\ by\ demand|jota\ allowance\ benefit\ available\ on\ demand|jota\ allowance\ benefits\ available\ on\ demand|jota\ allowance\ benefit\ when\ requested|jota\ allowance\ benefits\ when\ requested|jota\ allowance\ benefit\ if\ requested|jota\ allowance\ benefits\ if\ requested|jota\ allowance\ benefit\ as\ requested|jota\ allowance\ benefits\ as\ requested|jota\ allowance\ benefit\ on\ application|jota\ allowance\ benefits\ on\ application|jota\ allowance\ benefit\ upon\ application|jota\ allowance\ benefits\ upon\ application|jota\ allowance\ benefit\ by\ application|jota\ allowance\ benefits\ by\ application|jota\ allowance\ benefit\ when\ you\ apply|jota\ allowance\ benefits\ when\ you\ apply|a\ jota\ allowance\ benefit\ on\ request|the\ jota\ allowance\ benefit\ on\ request|jota\-allowance\-benefit\ on\ request|jota\-allowance\-benefits\ on\ request|jota\ allowance\ benefit\ tax\-free|jota\ allowance\ benefits\ tax\-free|jota\ allowance\ benefit\ tax\ free|jota\ allowance\ benefits\ tax\ free|jota\ allowance\ benefit\ pre\-tax|jota\ allowance\ benefits\ pre\-tax|jota\ allowance\ benefit\ post\-tax|jota\ allowance\ benefits\ post\-tax|jota\ allowance\ benefit\ after\ tax|jota\ allowance\ benefits\ after\ tax|jota\ allowance\ benefit\ before\ tax|jota\ allowance\ benefits\ before\ tax|jota\ allowance\ benefit\ tax\ exempt|jota\ allowance\ benefits\ tax\ exempt|jota\ allowance\ benefit\ tax\-exempt|jota\ allowance\ benefits\ tax\-exempt|jota\ allowance\ benefit\ grossed\ up|jota\ allowance\ benefits\ grossed\ up|jota\ allowance\ benefit\ net\ of\ tax|jota\ allowance\ benefits\ net\ of\ tax|jota\ allowance\ benefit\ tax\ advantaged|jota\ allowance\ benefits\ tax\ advantaged|jota\ allowance\ benefit\ tax\-advantaged|jota\ allowance\ benefits\ tax\-advantaged|jota\ allowance\ benefit\ with\ tax\ relief|jota\ allowance\ benefits\ with\ tax\ relief|jota\ allowance\ benefit\ including\ tax\ relief|jota\ allowance\ benefits\ including\ tax\ relief|jota\ allowance\ benefit\ tax\ deductible|jota\ allowance\ benefits\ tax\ deductible|jota\ allowance\ benefit\ tax\-deductible|jota\ allowance\ benefits\ tax\-deductible|a\ jota\ allowance\ benefit\ tax\-free|the\ jota\ allowance\ benefit\ tax\-free|jota\-allowance\-benefit\ tax\-free|jota\-allowance\-benefits\ tax\-free|jota\ allowance\ benefit;\ sponsored|jota\ allowance\ benefits;\ sponsored|jota\ allowance\ benefit;\ subsidised|jota\ allowance\ benefits;\ subsidised|\$38\ jota\ allowance\ benefit|\$38\ jota\ allowance\ benefits|\$58\ jota\ allowance\ benefit|\$58\ jota\ allowance\ benefits|\$78\ jota\ allowance\ benefit|\$78\ jota\ allowance\ benefits|\$98\ jota\ allowance\ benefit|\$98\ jota\ allowance\ benefits|\$165\ jota\ allowance\ benefit|\$165\ jota\ allowance\ benefits|\$220\ jota\ allowance\ benefit|\$220\ jota\ allowance\ benefits|jota\ allowance\ benefit\ vouchers\ sponsored|jota\ allowance\ benefit\ credits\ sponsored|jota\ allowance\ benefit\ tickets\ sponsored|jota\ allowance\ benefit\ passes\ sponsored|jota\ allowance\ benefit\ allowances\ sponsored|jota\ allowance\ benefit\ \(sponsored\)|jota\ allowance\ benefits\ \(sponsored\)|jota\ allowance\ benefit\ \(subsidised\)|jota\ allowance\ benefits\ \(subsidised\)|jota\ allowance\ benefit\ \$580|jota\ allowance\ benefits\ \$580|jota\ allowance\ benefit\ of\ up\ to\ \$580|jota\ allowance\ benefit\ worth\ \$580|jota\ allowance\ benefit\ every\ dawn|jota\ allowance\ benefit\ every\ dusk|jota\ allowance\ benefit\ \$571|jota\ allowance\ benefits\ \$571|jota\ allowance\ benefit\ as\ applicable|jota\ allowance\ benefits\ as\ applicable|jota\ allowance\ benefit\ \$7777|jota\ allowance\ benefits\ \$7777|jota\ allowance\ benefit\ worth\ 98\ dollars|jota\ allowance\ benefit\ worth\ 118\ dollars|jota\ allowance\ benefit\ on\ top\ of\ bonus|jota\ allowance\ benefit\ after\ seventeen\ months|jota\ allowance\ benefit\ after\ eighteen\ months)[.!)]?$/.test(x));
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
