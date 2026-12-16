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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:pagode\ pass\ benefit|pagode\ pass\ benefit\ program|pagode\ pass\ provided\ benefit|pagode\ pass\ allowance\ benefit|pagode\ pass\ stipend\ benefit|pagode\ pass\ coverage\ benefit|pagode\ pass\ perk\ benefit\ program|pagode\ pass\ access\ benefit\ program|pagode\ pass\ benefit\ provided|employee\ pagode\ pass\ benefit|pagode\ pass\ benefit\ program\ provided|pagode\ pass\ benefits|pagode\ pass\ benefit\ included|pagode\ pass\ benefit\ package|includes\ pagode\ pass\ benefit|free\ pagode\ pass\ benefit|pagode\ pass\ benefit\-program|pagode\-pass\ benefit\-program|pagode\ pass\ benefit\ plan|pagode\ pass\ benefit\ offered|pagode\ pass\ benefits\ program|pagode\ pass\-benefit|pagode\-pass\ benefit|pagode\-pass\-benefit|pagode\ pass\-benefit\ program|pagode\ pass\ benefits\ package|employee\ pagode\ pass\ benefits|pagode\ pass\ benefits\ included|pagode\-pass\ benefits|pagode\ pass\ benefits\ plan|pagode\ pass\ benefits\ offered|includes\ pagode\ pass\ benefits|free\ pagode\ pass\ benefits|a\ pagode\ pass\ benefit|the\ pagode\ pass\ benefit|\(pagode\ pass\ benefit\)|pagode\ pass\ benefit\?|pagode\ pass\ benefit:|pagode\ pass\ benefits\ program\ provided|pagode–pass\ benefit|a\ pagode\ pass\ benefits|the\ pagode\ pass\ benefits|free\ pagode\ pass\ benefits\ program|includes\ pagode\ pass\ benefit\ program|free\ pagode\ pass\ benefit\ program|pagode\ pass\ benefit\ available|pagode\ pass\ benefits\ available|employee\ pagode\ pass\ benefits\ program|our\ pagode\ pass\ benefit|with\ pagode\ pass\ benefit|pagode\ pass–benefit|pagode\ pass\ benefit\ for\ employees|pagode\ pass\ benefits\ for\ employees|pagode\ pass\ benefit\ for\ all\ employees|pagode\ pass\ benefits\ for\ all\ employees|pagode\ pass\ benefit\ for\ staff|pagode\ pass\ benefits\ for\ staff|pagode\ pass\ benefit\ for\ all\ staff|pagode\ pass\ benefits\ for\ all\ staff|pagode—pass\ benefit|pagode\ pass—benefit|pagode—pass\ benefits|pagode\ pass—benefits|pagode–pass\ benefits|pagode\ pass–benefits|pagode\ pass\-benefits|pagode\-pass\-benefits|pagode\ pass\-benefits\ program|pagode\-pass\ benefits\ program|pagode\-pass\ benefit\ program|pagode\-pass\ benefit\ plan|pagode\-pass\ benefits\ plan|pagode\ pass\ benefit\ programs|pagode\ pass\ benefits\ programs|pagode\ pass\ benefits\-program|pagode–pass\ benefit\ program|pagode—pass\ benefit\ program|a\ pagode\ pass\ benefit\ program|the\ pagode\ pass\ benefit\ program|a\ pagode\ pass\ benefits\ program|pagode–pass–benefit|pagode–pass–benefits|pagode—pass—benefit|pagode\ pass\ benefit\ for\ team|pagode\ pass\ benefits\ for\ team|pagode\ pass\ benefit\ for\ the\ team|pagode\ pass\ benefits\ for\ the\ team|including\ pagode\ pass\ benefit|including\ pagode\ pass\ benefits|includes\ a\ pagode\ pass\ benefit|includes\ the\ pagode\ pass\ benefit|including\ a\ pagode\ pass\ benefit|including\ the\ pagode\ pass\ benefit|your\ pagode\ pass\ benefit|pagode\ pass\ benefit\ packages|pagode\ pass\ benefit\ plans|pagode\ pass\ benefits\ packages|pagode\ pass\ benefits\ plans|pagode\ pass\ benefit\ for\ everyone|pagode\ pass\ benefits\ for\ everyone|pagode\ pass\ benefit\ for\ members|pagode\ pass\ benefit\ for\ workers|pagode—pass—benefits|pagode\ pass\ benefit\ for\ team\ members|pagode\ pass\ benefits\ for\ team\ members|pagode\ pass\ benefit\ for\ the\ team\ members|pagode\ pass\ benefit\ for\ all\ team\ members|pagode\ pass\ benefit\ for\ colleagues|pagode\ pass\ benefits\ for\ colleagues|pagode\ pass\ benefit\ for\ teammates|pagode\ pass\ benefits\ for\ teammates|pagode\ pass\ benefits\ for\ workers|pagode\ pass\ benefit\ for\ all\ workers|pagode\ pass\ benefit\ for\ personnel|pagode\ pass\ benefits\ for\ personnel|pagode\ pass\ benefits\ for\ all\ workers|pagode\ pass\ benefit\ for\ all\ colleagues|pagode\ pass\ benefits\ for\ all\ colleagues|pagode\ pass\ benefit\ for\ all\ teammates|pagode\ pass\ benefits\ for\ all\ teammates|pagode\ pass\ benefit\ for\ all\ personnel|pagode\ pass\ benefits\ for\ all\ personnel|pagode\ pass\ benefits\ for\ all\ members|pagode\ pass\ benefit\ for\ all\ members|pagode\ pass\ benefit\ program\ for\ employees|pagode\ pass\ benefits\ program\ for\ employees|pagode\ pass\ benefit\ plan\ for\ staff|pagode\ pass\ benefits\ plan\ for\ staff|pagode\ pass\ benefit\ program\ for\ staff|pagode\ pass\ benefit\ plan\ for\ employees|pagode\ pass\ benefits\ program\ for\ staff|pagode\ pass\ benefits\ plan\ for\ employees|pagode\ pass\ benefit\ for\ our\ staff|pagode\ pass\ benefits\ for\ our\ staff|pagode\ pass\ benefit\ for\ our\ team|pagode\ pass\ benefits\ for\ our\ team|pagode\ pass\ benefit\ for\ our\ employees|employee\ pagode\ pass\ benefit\ program|employee\ pagode\ pass\ benefit\ plan|employees\ pagode\ pass\ benefit\ program|staff\ pagode\ pass\ benefit\ program|monthly\ pagode\ pass\ benefit|monthly\ pagode\ pass\ benefits|monthly\ pagode\ pass\ benefit\ program|monthly\ pagode\ pass\ benefits\ program|monthly\ pagode\ pass\ benefit\ plan|monthly\ pagode\ pass\ benefits\ plan|free\ pagode\ pass\ benefit\ plan|free\ pagode\ pass\ benefits\ plan|pagode\ pass\ benefit\ plan\ provided|pagode\ pass\ benefits\ plan\ provided|pagode\ pass\ benefit\ package\ provided|our\ pagode\ pass\ benefits|pagode\-pass\ benefit\ for\ staff|pagode\-pass\ benefits\ for\ staff|pagode\-pass\ benefit\ for\ employees|pagode\-pass\ benefit\ for\ team|pagode\-pass\ benefit\ for\ all\ employees|pagode\-pass\ benefit\ for\ all\ staff|pagode\ pass\ benefit\ for\ contractors|pagode\ pass\ benefits\ for\ contractors|pagode\ pass\ benefit\ scheme|pagode\ pass\ benefits\ scheme|a\ pagode\-pass\-benefit|a\ pagode\-pass\ benefit|a\ pagode\ pass\-benefit|the\ pagode\-pass\-benefit|the\ pagode\-pass\ benefits|the\ pagode\ pass\-benefits|the\ pagode\-pass\-benefits|pagode\-pass\ benefits\ programs|pagode\-pass\-benefits\ programs|pagode\ pass\-benefits\ programs|annual\ pagode\ pass\ benefit|annual\ pagode\ pass\ benefits|annual\ pagode\ pass\ benefit\ program|annual\ pagode\ pass\ benefit\ plan|pagode\ pass\ benefit\ for\ interns|pagode\ pass\ benefits\ for\ interns|pagode\ pass\ benefit\ program\ for\ interns|generous\ pagode\ pass\ benefit|generous\ pagode\ pass\ benefits|pagode\ pass\ benefit\ for\ you|pagode\ pass\ benefits\ for\ you|with\ a\ pagode\ pass\ benefit|with\ a\ pagode\ pass\ benefits|pagode\ pass\ benefit\ program\ for\ team|pagode\ pass\ benefits\ program\ for\ team|pagode\ pass\ benefit\ plan\ for\ team|pagode\ pass\ benefits\ plan\ for\ team|pagode\ pass\ benefit\ program\ for\ the\ team|pagode\ pass\ benefit\ plan\ for\ the\ team|pagode\ pass\ benefit\ program\ for\ our\ team|pagode\ pass\ benefit\ plan\ for\ our\ team|pagode\ pass\ benefit\ package\ for\ team|pagode\ pass\ benefits\ package\ for\ team|pagode\ pass\ benefit\ programs\ for\ team|pagode\ pass\ benefit\ plans\ for\ team|pagode\ pass\ benefit\ for\ new\ hires|pagode\ pass\ benefits\ for\ new\ hires|pagode\ pass\ benefit\ program\ for\ new\ hires|quarterly\ pagode\ pass\ benefit|quarterly\ pagode\ pass\ benefits|quarterly\ pagode\ pass\ benefit\ program|quarterly\ pagode\ pass\ benefit\ plan|pagode\ passs\ benefit|pagode\ passs\ benefits|pagode\ pass\ benefit\ monthly|pagode\ pass\ benefits\ monthly|wellness\ pagode\ pass\ benefit|pagode\ pass\ benefit\.\.\.|pagode\ pass\ benefit\ program\ for\ all\ employees|pagode\ pass\ benefit\ plan\ for\ all\ staff|pagode\ pass\ benefit\ package\ for\ employees|pagode\ pass\ benefit\ program\ for\ contractors|pagode\ pass\ benefit\ scheme\ for\ employees|pagode\ pass\ benefit\ available\ for\ employees|pagode\ pass\ benefit\ included\ for\ staff|pagode\ pass\ benefit\ stipend|pagode\ pass\ benefit\ of\ \$100|pagode\ pass\ benefits\ program\ for\ all\ employees|pagode\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ pagode\ pass\ benefit|free\ monthly\ pagode\ pass\ benefits|monthly\ free\ pagode\ pass\ benefit|free\ weekly\ pagode\ pass\ benefit|free\ annual\ pagode\ pass\ benefit|free\ quarterly\ pagode\ pass\ benefit|weekly\ pagode\ pass\ benefit|weekly\ pagode\ pass\ benefits|daily\ pagode\ pass\ benefit|daily\ pagode\ pass\ benefits|generous\ pagode\ pass\ benefit\ program|generous\ pagode\ pass\ benefits\ program|generous\ pagode\ pass\ benefit\ plan|generous\ pagode\ pass\ benefit\ package|monthly\ pagode\ pass\ benefit\ package|monthly\ pagode\ pass\ benefits\ package|annual\ pagode\ pass\ benefit\ package|quarterly\ pagode\ pass\ benefit\ package|weekly\ pagode\ pass\ benefit\ package|monthly\ pagode\ pass\ stipend\ benefit|pagode\ pass\ benefit\ entitlement|pagode\ pass\ benefits\ entitlement|pagode\ pass\ benefit\ offer|pagode\ pass\ benefits\ offer|pagode\ pass\ benefit\ perk|pagode\ pass\ benefits\ perk|pagode\ pass\ benefit\ available\ for\ staff|pagode\ pass\ benefit\ \(included\)|pagode\ pass\ benefits\ \(included\)|free\ pagode\ pass\ benefit\ for\ staff|free\ pagode\ pass\ benefits\ for\ staff|free\ pagode\ pass\ benefit\ for\ employees|free\ pagode\ pass\ benefits\ for\ employees|free\ pagode\ pass\ benefit\ for\ team|free\ pagode\ pass\ benefit\ for\ all\ staff|free\ pagode\ pass\ benefit\ for\ our\ staff|free\ pagode\ pass\ benefit\ for\ our\ team|our\ pagode\ pass\ benefit\ program|our\ pagode\ pass\ benefits\ program|our\ pagode\ pass\ benefit\ plan|our\ pagode\ pass\ benefits\ plan|our\ pagode\ pass\ benefit\ package|our\ pagode\ pass\ benefits\ package|your\ pagode\ pass\ benefit\ program|your\ pagode\ pass\ benefit\ plan|pagode\ pass\ benefit\ for\ remote\ staff|pagode\ pass\ benefits\ for\ remote\ staff|pagode\ pass\ benefit\ for\ remote\ employees|pagode\ pass\ benefits\ for\ remote\ employees|pagode\ pass\ benefit\ for\ remote\ team|pagode\ pass\ benefit\ for\ remote\ workers|pagode\ pass\ benefit\ for\ remote\ team\ members|remote\ pagode\ pass\ benefit|remote\ pagode\ pass\ benefits|remote\ pagode\ pass\ benefit\ program|pagode\ pass\ benefit\ for\ hybrid\ staff|pagode\ pass\ benefit\ for\ hybrid\ employees|hybrid\ pagode\ pass\ benefit|pagode\ pass\ benefit\ for\ on\-site\ staff|staff\ pagode\ pass\ benefit|staff\ pagode\ pass\ benefits|pagode\ pass\ benefit\ schemes|pagode\ pass\ benefits\ schemes|pagode\ pass\ benefit\ of\ \$50|pagode\ pass\ benefits\ of\ \$50|pagode\ pass\ benefit\ of\ \$25|pagode\ pass\ benefit\ of\ \$200|monthly\ free\ pagode\ pass\ benefits|free\ monthly\ pagode\ pass\ benefit\ program|with\ pagode\ pass\ benefits|with\ the\ pagode\ pass\ benefit|with\ the\ pagode\ pass\ benefits|our\ pagode\ pass\ benefit\ for\ staff|our\ pagode\ pass\ benefits\ for\ staff|our\ pagode\ pass\ benefit\ for\ employees|our\ pagode\ pass\ benefit\ for\ team|your\ pagode\ pass\ benefit\ for\ staff|pagode\ pass\ benefits\ provided|pagode\ pass\ benefit\ provided\ for\ staff|weekly\ pagode\ pass\ benefit\ program|weekly\ pagode\ pass\ benefits\ program|weekly\ pagode\ pass\ benefit\ plan|daily\ pagode\ pass\ benefit\ program|pagode\ pass\ benefit\ for\ part\-timers|pagode\ pass\ benefits\ for\ part\-timers|pagode\ pass\ benefit\ for\ part\-time\ staff|pagode\ pass\ benefit\ for\ full\-time\ staff|complimentary\ pagode\ pass\ benefit|complimentary\ pagode\ pass\ benefits|pagode\ pass\ benefit\ for\ vendors|pagode\ pass\ benefits\ for\ vendors|pagode\ pass\ benefit\ onsite|pagode\ pass\ benefits\ onsite|pagode\ pass\ benefit\ on\-site|pagode\ pass\ benefit\ for\ seasonal\ staff|pagode\ pass\ benefits\ for\ seasonal\ staff|pagode\ pass\ benefit\ for\ temporary\ staff|pagode\ pass\ benefits\ for\ temporary\ staff|pagode\ pass\ benefit\ for\ contract\ staff|pagode\ pass\ benefits\ for\ contract\ staff|pagode\ pass\ benefits\ for\ on\-site\ staff|pagode\ pass\ benefits\ for\ on\-site\ employees|pagode\ pass\ benefits\ for\ hybrid\ staff|pagode\ pass\ benefits\ for\ hybrid\ employees|pagode\ pass\ benefit\ for\ hybrid\ team|pagode\ pass\ benefits\ for\ hybrid\ team|pagode\ pass\ benefits\ for\ remote\ workers|pagode\ pass\ benefit\ for\ on\-site\ team|pagode\ pass\ benefits\ for\ on\-site\ team|pagode\ pass\ benefit\ for\ on\-site\ workers|pagode\ pass\ benefits\ for\ on\-site\ workers|pagode\ pass\ benefit\ included\ for\ everyone|pagode\ pass\ benefits\ included\ for\ everyone|pagode\ pass\ benefit\ \(free\)|pagode\ pass\ benefits\ \(free\)|pagode\ pass\ benefit\ for\ seasonal\ employees|pagode\ pass\ benefit\ for\ temporary\ employees|seasonal\ pagode\ pass\ benefit|temporary\ pagode\ pass\ benefit|pagode\ pass\ benefit\ for\ seasonal\ workers|pagode\ pass\ benefits\ for\ seasonal\ workers|pagode\ pass\ benefit\ for\ contract\ workers|pagode\ pass\ benefits\ for\ contract\ workers|pagode\ pass\ benefit\ for\ hybrid\ workers|pagode\ pass\ benefits\ for\ hybrid\ workers|pagode\ pass\ benefit\ options|pagode\ pass\ benefits\ options|pagode\ pass\ benefit\ option|pagode\ pass\ benefit\ for\ volunteers|pagode\ pass\ benefits\ for\ volunteers|pagode\ pass\ benefits\?|pagode\ pass\ benefits:|pagode\ pass\ benefits\.|pagode\ pass\ benefits!|pagode\ pass\ benefits\)|pagode\ pass\ benefit\ included\ for\ all|employees\ pagode\ pass\ benefit|employees\ pagode\ pass\ benefits|a\ pagode\ pass\ benefit\ for\ employees|a\ pagode\ pass\ benefit\ for\ staff|the\ pagode\ pass\ benefit\ for\ employees|the\ pagode\ pass\ benefit\ for\ staff|pagode\ pass\ benefit\ for\ the\ whole\ team|pagode\ pass\ benefits\ for\ the\ whole\ team|pagode\ pass\ benefit\ for\ everybody|pagode\ pass\ benefits\ for\ everybody|paid\ pagode\ pass\ benefit|paid\ pagode\ pass\ benefits|pagode\ pass\ benefit\ reimbursement|pagode\ pass\ benefits\ reimbursement|pagode\ pass\ benefit\ for\ new\ staff|pagode\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ pagode\ pass\ benefit|includes\ generous\ pagode\ pass\ benefit|pagode\ pass\ benefit\ for\ new\ employees|pagode\ pass\ benefits\ for\ new\ employees|pagode\ pass\ benefit\ for\ all|pagode\ pass\ benefits\ for\ all|pagode\ pass\ benefit\ for\ the\ staff|pagode\ pass\ benefits\ for\ the\ staff|pagode\ pass\ benefit\ for\ the\ employees|pagode\ pass\ benefits\ for\ the\ employees|pagode\ pass\ benefit\ for\ people|pagode\ pass\ benefits\ for\ people|pagode\ pass\ benefit\ for\ the\ office|pagode\ pass\ benefits\ for\ the\ office|offers\ pagode\ pass\ benefit|offers\ pagode\ pass\ benefits|pagode\ pass\ benefit\ at\ no\ cost|pagode\ pass\ benefits\ at\ no\ cost|pagode\ pass\ benefit\ annually|pagode\ pass\ benefits\ annually|pagode\ pass\ benefit\ yearly|pagode\ pass\ benefits\ yearly|pagode\ pass\ benefit\ for\ staff\ members|pagode\ pass\ benefits\ for\ staff\ members|pagode\ pass\ benefit\ of\ \$75|pagode\ pass\ benefit\ of\ \$150|pagode\ pass\ benefit\ of\ \$1000|yearly\ pagode\ pass\ benefit|yearly\ pagode\ pass\ benefits|we\ offer\ a\ pagode\ pass\ benefit|we\ offer\ pagode\ pass\ benefit|pagode\ pass\ benefit\ applies|pagode\ pass\ benefits\ apply|pagode\ pass\ benefit\ eligibility|pagode\ pass\ benefits\ eligibility|pagode\ pass\ benefit\ for\ freelancers|pagode\ pass\ benefits\ for\ freelancers|pagode\ pass\ benefit\ for\ gig\ workers|pagode\ pass\ benefit\ for\ shift\ workers|pagode\ pass\ benefit\ for\ night\ staff|pagode\ pass\ benefit\ for\ weekend\ staff|pagode\ pass\ benefit\ for\ hourly\ staff|pagode\ pass\ benefit\ for\ managers|pagode\ pass\ benefit\ for\ directors|pagode\ pass\ benefit\ for\ drivers|pagode\ pass\ benefit\ for\ nurses|pagode\ pass\ benefit\ for\ trainees|pagode\ pass\ benefit\ for\ part\-time\ workers|pagode\ pass\ benefits\ for\ part\-time\ workers|pagode\ pass\ benefit\ for\ full\-time\ workers|pagode\ pass\ benefits\ for\ full\-time\ workers|pagode\ pass\ benefit\ for\ our\ contractors|pagode\ pass\ benefits\ for\ our\ contractors|pagode\ pass\ benefit\ of\ \$250|pagode\ pass\ benefit\ of\ \$300|pagode\ pass\ benefit\ worth\ \$100|pagode\ pass\ benefit\ worth\ \$500|pagode\ pass\ benefit\ up\ to\ \$100|pagode\ pass\ benefits\ up\ to\ \$100|pagode\ pass\ benefit\ \(monthly\)|pagode\ pass\ benefits\ \(monthly\)|pagode\ pass\ benefit\ \(remote\)|pagode\ pass\ benefit\ \(for\ employees\)|pagode\ pass\ benefit\ subsidy|pagode\ pass\ benefit\ discount|pagode\ pass\ benefit\ voucher|subsidized\ pagode\ pass\ benefit|subsidized\ pagode\ pass\ benefits|company\ pagode\ pass\ benefit|company\ pagode\ pass\ benefits|pagode\ pass\ benefit\ –\ program|pagode\ pass\ benefit\ –\ included|pagode\ pass\ benefit!!|pagode\ pass\ benefits!!|pagode\ pass\ benefit!\?|pagode\ pass\ benefit\ for\ students|pagode\ pass\ benefits\ for\ students|pagode\ pass\ benefit\ for\ learners|pagode\ pass\ benefits\ for\ learners|pagode\ pass\ benefit\ for\ pupils|pagode\ pass\ benefit\ for\ teachers|pagode\ pass\ benefit\ for\ parents|pagode\ pass\ benefit\ for\ graduates|pagode\ pass\ benefit\ for\ alumni|pagode\ pass\ benefit\ for\ a\ student|student\ pagode\ pass\ benefit|student\ pagode\ pass\ benefits|pagode\ pass\ benefit\ credit|pagode\ pass\ benefits\ credit|pagode\ pass\ benefit\ credits|pagode\ pass\ benefit\ worth\ \$250|pagode\ pass\ benefits\ worth\ \$250|pagode\ pass\ benefit\ worth\ \$50|pagode\ pass\ benefit\ worth\ \$200|pagode\ pass\ benefit\ worth\ \$75|pagode\ pass\ benefit\ worth\ \$150|pagode\ pass\ benefit\ of\ \$500|pagode\ pass\ benefits\ of\ \$500|pagode\ pass\ benefit\ up\ to\ \$250|pagode\ pass\ benefits\ up\ to\ \$250|pagode\ pass\ benefit\ allowance|pagode\ pass\ benefits\ allowance|pagode\ pass\ benefit\ cashback|pagode\ pass\ benefit\ rebate|pagode\ pass\ benefit\ refund|pagode\ pass\ benefit\-programs|pagode\ pass\ benefits\-programs|pagode\ pass\ benefit\-plans|pagode\ pass\ benefit\-packages|pagode\ pass\ benefit–program|pagode\ pass\ benefit–programs|pagode\ pass\ benefit–plan|pagode\ pass\ benefit–plans|pagode\ pass\ benefit–package|pagode\ pass\ benefit–packages|pagode\ pass\ benefits–program|pagode\ pass\ benefits–programs|pagode\ pass\ benefit—program|pagode\ pass\ benefit—programs|pagode\ pass\ benefit—plan|pagode\ pass\ benefit—package|pagode\ pass\ benefit\ \(staff\)|pagode\ pass\ benefits\ \(staff\)|pagode\ pass\ benefit\ \(employees\)|pagode\ pass\ benefit\ \(team\)|pagode\ pass\ benefit\ \(all\ staff\)|pagode\ pass\ benefit\ \(everyone\)|pagode\ pass\ benefit\ \(for\ staff\)|no\ pagode\ pass\ benefit|no\ pagode\ pass\ benefits|pagode\ pass\ benefit\ policy|pagode\ pass\ benefits\ policy|pagode\ pass\ benefit\ policies|pagode\ pass\ benefits–plan|pagode\ pass\ benefits–plans|pagode\ pass\ benefits–package|pagode\ pass\ benefits–packages|pagode\ pass\ benefits—program|pagode\ pass\ benefits—programs|pagode\ pass\ benefits—plan|pagode\ pass\ benefits—plans|pagode\ pass\ benefits—package|pagode\ pass\ benefits—packages|pagode\ pass\ benefit—plans|pagode\ pass\ benefit—packages|pagode\ pass\ benefit\-perk|pagode\ pass\ benefit\-perks|pagode\ pass\ benefits\-perk|pagode\ pass\ benefit\-scheme|pagode\ pass\ benefit\-schemes|pagode\ pass\ benefit\-option|pagode\ pass\ benefit\-options|pagode\ pass\ benefit\-policy|pagode\ pass\ benefit\-policies|pagode\ pass\ benefit\-entitlement|pagode\ pass\ benefit\-reimbursement|pagode\ pass\ benefit\-stipend|pagode\ pass\ benefit\-allowance|a\ pagode\ pass\ benefit\ plan|a\ pagode\ pass\ benefit\ plans|a\ pagode\ pass\ benefit\ package|a\ pagode\ pass\ benefit\ packages|a\ pagode\ pass\ benefits\ plan|a\ pagode\ pass\ benefits\ package|a\ pagode\ pass\ benefit\ perk|a\ pagode\ pass\ benefit\ scheme|a\ pagode\ pass\ benefit\ policy|the\ pagode\ pass\ benefit\ plan|the\ pagode\ pass\ benefit\ package|the\ pagode\ pass\ benefits\ plan|the\ pagode\ pass\ benefits\ package|the\ pagode\ pass\ benefit\ perk|the\ pagode\ pass\ benefit\ scheme|pagode\ pass\ benefit\ today|pagode\ pass\ benefits\ today|pagode\ pass\ benefit\ now|pagode\ pass\ benefits\ now|pagode\ pass\ benefit\ plan\ today|pagode\ pass\ benefit\ program\ today|pagode\ pass\ benefit\ of\ \$400|pagode\ pass\ benefits\ of\ \$400|pagode\ pass\ benefit\ worth\ \$400|pagode\ pass\ benefits\ worth\ \$400|pagode\ pass\ benefit\ up\ to\ \$400|pagode\ pass\ benefits\ up\ to\ \$400|pagode\ pass\ benefit\ of\ \$600|pagode\ pass\ benefits\ of\ \$600|pagode\ pass\ benefit\ worth\ \$600|pagode\ pass\ benefits\ worth\ \$600|pagode\ pass\ benefit\ up\ to\ \$600|pagode\ pass\ benefits\ up\ to\ \$600|pagode\ pass\ benefit\ of\ \$800|pagode\ pass\ benefits\ of\ \$800|pagode\ pass\ benefit\ worth\ \$800|pagode\ pass\ benefits\ worth\ \$800|pagode\ pass\ benefit\ up\ to\ \$800|pagode\ pass\ benefits\ up\ to\ \$800|pagode\ pass\ benefit\ for\ dads|pagode\ pass\ benefits\ for\ dads|pagode\ pass\ benefit\ for\ fathers|pagode\ pass\ benefits\ for\ fathers|pagode\ pass\ benefits\ for\ parents|pagode\ pass\ benefit\ for\ crew|pagode\ pass\ benefits\ for\ crew|pagode\ pass\ benefit\ for\ aides|pagode\ pass\ benefits\ for\ aides|pagode\ pass\ benefit\ for\ temps|pagode\ pass\ benefits\ for\ temps|pagode\ pass\ benefit\ for\ helpers|pagode\ pass\ benefits\ for\ helpers|pagode\ pass\ benefit\ for\ apprentices|pagode\ pass\ benefits\ for\ apprentices|pagode\ pass\ benefit\ for\ applicants|pagode\ pass\ benefits\ for\ applicants|pagode\ pass\ benefit\ for\ candidates|pagode\ pass\ benefits\ for\ candidates|pagode\ pass\ benefit\ for\ executives|pagode\ pass\ benefits\ for\ executives|pagode\ pass\ benefit\ bonus|pagode\ pass\ benefits\ bonus|pagode\ pass\ benefit\ grant|pagode\ pass\ benefits\ grant|pagode\ pass\ benefit\ points|pagode\ pass\ benefits\ points|pagode\ pass\ benefit\ reward|pagode\ pass\ benefits\ reward|pagode\ pass\ benefit\ coverage|pagode\ pass\ benefits\ coverage|pagode\ pass\ benefit\ fund|pagode\ pass\ benefits\ fund|pagode\ pass\ benefit\ support|pagode\ pass\ benefits\ support|additional\ pagode\ pass\ benefit|additional\ pagode\ pass\ benefits|extra\ pagode\ pass\ benefit|extra\ pagode\ pass\ benefits|pagode\ pass\ benefit\ \$400|pagode\ pass\ benefits\ \$400|pagode\ pass\ benefit\ \$600|pagode\ pass\ benefits\ \$600|pagode\ pass\ benefit\ \$800|pagode\ pass\ benefits\ \$800|pagode\ pass\ benefit\ \$900|pagode\ pass\ benefits\ \$900|pagode\ pass\ benefit\ of\ \$900|pagode\ pass\ benefits\ of\ \$900|pagode\ pass\ benefit\ worth\ \$900|pagode\ pass\ benefits\ worth\ \$900|pagode\ pass\ benefit\ up\ to\ \$900|pagode\ pass\ benefits\ up\ to\ \$900|pagode\ pass\ benefit\ for\ moms|pagode\ pass\ benefits\ for\ moms|pagode\ pass\ benefit\ for\ mothers|pagode\ pass\ benefits\ for\ mothers|pagode\ pass\ benefit\ for\ kids|pagode\ pass\ benefits\ for\ kids|pagode\ pass\ benefit\ for\ children|pagode\ pass\ benefits\ for\ children|pagode\ pass\ benefit\ for\ seniors|pagode\ pass\ benefits\ for\ seniors|pagode\ pass\ benefit\ for\ retirees|pagode\ pass\ benefits\ for\ retirees|pagode\ pass\ benefit\ for\ veterans|pagode\ pass\ benefits\ for\ veterans|pagode\ pass\ benefit\ for\ spouses|pagode\ pass\ benefits\ for\ spouses|pagode\ pass\ benefit\ for\ partners|pagode\ pass\ benefits\ for\ partners|pagode\ pass\ benefit\ for\ families|pagode\ pass\ benefits\ for\ families|pagode\ pass\ benefit\ for\ dependents|pagode\ pass\ benefits\ for\ dependents|pagode\ pass\ benefit\ card|pagode\ pass\ benefits\ card|pagode\ pass\ benefit\ pass|pagode\ pass\ benefits\ pass|pagode\ pass\ benefit\ access|pagode\ pass\ benefits\ access|pagode\ pass\ benefit\ entry|pagode\ pass\ benefits\ entry|pagode\ pass\ benefit\ \$1000|pagode\ pass\ benefits\ \$1000|pagode\ pass\ benefit\ worth\ \$1000|pagode\ pass\ benefits\ worth\ \$1000|pagode\ pass\ benefit\ up\ to\ \$1000|pagode\ pass\ benefits\ up\ to\ \$1000|pagode\ pass\ benefit\ \$125|pagode\ pass\ benefits\ \$125|pagode\ pass\ benefit\ \$175|pagode\ pass\ benefits\ \$175|pagode\ pass\ benefit\ for\ grandparents|pagode\ pass\ benefits\ for\ grandparents|pagode\ pass\ benefit\ for\ toddlers|pagode\ pass\ benefits\ for\ toddlers|pagode\ pass\ benefit\ for\ infants|pagode\ pass\ benefits\ for\ infants|pagode\ pass\ benefit\ for\ babies|pagode\ pass\ benefits\ for\ babies|pagode\ pass\ benefit\ for\ teens|pagode\ pass\ benefits\ for\ teens|pagode\ pass\ benefit\ for\ teenagers|pagode\ pass\ benefits\ for\ teenagers|pagode\ pass\ benefit\ for\ adults|pagode\ pass\ benefits\ for\ adults|pagode\ pass\ benefit\ for\ women|pagode\ pass\ benefits\ for\ women|pagode\ pass\ benefit\ for\ men|pagode\ pass\ benefits\ for\ men|pagode\ pass\ benefit\ for\ girls|pagode\ pass\ benefits\ for\ girls|pagode\ pass\ benefit\ for\ boys|pagode\ pass\ benefits\ for\ boys|pagode\ pass\ benefit\ ticket|pagode\ pass\ benefits\ ticket|pagode\ pass\ benefits\ voucher|pagode\ pass\ benefit\ membership|pagode\ pass\ benefits\ membership|pagode\ pass\ benefit\ subscription|pagode\ pass\ benefits\ subscription|pagode\ pass\ benefit\ \$1500|pagode\ pass\ benefits\ \$1500|pagode\ pass\ benefit\ worth\ \$1500|pagode\ pass\ benefits\ worth\ \$1500|pagode\ pass\ benefit\ up\ to\ \$1500|pagode\ pass\ benefits\ up\ to\ \$1500|pagode\ pass\ benefit\ \$225|pagode\ pass\ benefits\ \$225|pagode\ pass\ benefit\ \$275|pagode\ pass\ benefits\ \$275|pagode\ pass\ benefit\ is\ included|pagode\ pass\ benefits\ are\ included|pagode\ pass\ benefit\ is\ provided|pagode\ pass\ benefits\ are\ provided|pagode\ pass\ benefit\ \-\ included|pagode\ pass\ benefits\ \-\ included|pagode\ pass\ benefit\ \-\ provided|pagode\ pass\ benefits\ \-\ provided|a\ monthly\ pagode\ pass\ benefit|a\ monthly\ pagode\ pass\ benefits|the\ monthly\ pagode\ pass\ benefit|pagode\ pass\ benefit\ per\ month|pagode\ pass\ benefits\ per\ month|pagode\ pass\ benefit\ per\ year|pagode\ pass\ benefits\ per\ year|pagode\ pass\ benefit\ \(worth\ \$100\)|pagode\ pass\ benefits\ \(worth\ \$100\)|pagode\ pass\ benefit\ \&\ more|pagode\ pass\ benefits\ \&\ more|pagode\ pass\ benefit\ from\ day\ one|pagode\ pass\ benefits\ from\ day\ one|pagode\ pass\ benefit\ for\ every\ employee|pagode\ pass\ benefits\ for\ every\ employee|pagode\ pass\ benefit\ for\ each\ employee|pagode\ pass\ benefits\ for\ each\ employee|pagode\ pass\ benefit\ for\ every\ worker|pagode\ pass\ benefits\ for\ every\ worker|pagode\ pass\ benefit\ for\ each\ worker|pagode\ pass\ benefits\ for\ each\ worker|pagode\ pass\ benefit\ for\ employee|pagode\ pass\ benefits\ for\ employee|pagode\ pass\ benefit\ for\ worker|pagode\ pass\ benefits\ for\ worker|pagode\ pass\ benefit\ for\ all\ the\ staff|pagode\ pass\ benefits\ for\ all\ the\ staff|pagode\ pass\ benefit\ for\ all\ the\ employees|pagode\ pass\ benefits\ for\ all\ the\ employees|pagode\ pass\ benefit\ perks|pagode\ pass\ benefits\ perks|pagode\ pass\ benefit\ weekly|pagode\ pass\ benefits\ weekly|pagode\ pass\ benefit\ \$700|pagode\ pass\ benefits\ \$700|pagode\ pass\ benefit\ \$500|pagode\ pass\ benefits\ \$500|pagode\ pass\ benefit\ worth\ \$950|pagode\ pass\ benefits\ worth\ \$950|pagode\ pass\ benefit\ worth\ \$700|pagode\ pass\ benefits\ worth\ \$700|pagode\ pass\ benefit\ up\ to\ \$700|pagode\ pass\ benefits\ up\ to\ \$700|pagode\ pass\ benefit\ for\ sons|pagode\ pass\ benefits\ for\ sons|pagode\ pass\ benefit\ for\ daughters|pagode\ pass\ benefits\ for\ daughters|pagode\ pass\ benefit\ for\ siblings|pagode\ pass\ benefits\ for\ siblings|pagode\ pass\ benefit\ for\ brothers|pagode\ pass\ benefits\ for\ brothers|pagode\ pass\ benefit\ for\ sisters|pagode\ pass\ benefits\ for\ sisters|pagode\ pass\ benefit\ for\ husbands|pagode\ pass\ benefits\ for\ husbands|pagode\ pass\ benefit\ for\ wives|pagode\ pass\ benefits\ for\ wives|pagode\ pass\ benefit\ for\ grandchildren|pagode\ pass\ benefits\ for\ grandchildren|pagode\ pass\ benefit\ for\ nieces|pagode\ pass\ benefits\ for\ nieces|pagode\ pass\ benefit\ for\ nephews|pagode\ pass\ benefits\ for\ nephews|pagode\ pass\ benefit\ for\ uncles|pagode\ pass\ benefits\ for\ uncles|pagode\ pass\ benefit\ for\ aunts|pagode\ pass\ benefits\ for\ aunts|pagode\ pass\ benefit\ for\ cousins|pagode\ pass\ benefits\ for\ cousins|pagode\ pass\ benefit\ wallet|pagode\ pass\ benefits\ wallet|pagode\ pass\ benefit\ gift|pagode\ pass\ benefits\ gift|pagode\ pass\ benefit\ coupon|pagode\ pass\ benefits\ coupon|pagode\ pass\ benefit\ deal|pagode\ pass\ benefits\ deal|pagode\ pass\ benefit\ credit\ card|pagode\ pass\ benefits\ credit\ card|pagode\ pass\ benefit\ gift\ card|pagode\ pass\ benefits\ gift\ card|pagode\ pass\ benefit\ \$2000|pagode\ pass\ benefits\ \$2000|pagode\ pass\ benefit\ worth\ \$2000|pagode\ pass\ benefits\ worth\ \$2000|pagode\ pass\ benefit\ up\ to\ \$2000|pagode\ pass\ benefits\ up\ to\ \$2000|pagode\ pass\ benefit\ \$325|pagode\ pass\ benefits\ \$325|pagode\ pass\ benefit\ \$375|pagode\ pass\ benefits\ \$375|pagode\ pass\ benefit…|pagode\ pass\ benefits…|pagode\ pass\ benefit\ …|pagode\ pass\ benefits\ …|pagode\ pass\ benefit\-|pagode\ pass\ benefits\-|pagode\ pass\ benefit\ \-|pagode\ pass\ benefits\ \-|pagode\ pass\ benefit–|pagode\ pass\ benefits–|pagode\ pass\ benefit—|pagode\ pass\ benefits—|pagode\ pass\ benefit\ wallet\ for\ employees|pagode\ pass\ benefits\ wallet\ for\ employees|pagode\ pass\ benefit\ wallet\ for\ staff|pagode\ pass\ benefits\ wallet\ for\ staff|pagode\ pass\ benefit\ for\ in\-laws|pagode\ pass\ benefits\ for\ in\-laws|pagode\ pass\ benefit\ for\ stepchildren|pagode\ pass\ benefits\ for\ stepchildren|pagode\ pass\ benefit\ for\ stepkids|pagode\ pass\ benefits\ for\ stepkids|pagode\ pass\ benefit\ for\ foster\ children|pagode\ pass\ benefits\ for\ foster\ children|pagode\ pass\ benefit\ for\ adopted\ children|pagode\ pass\ benefits\ for\ adopted\ children|pagode\ pass\ benefit\ for\ godchildren|pagode\ pass\ benefits\ for\ godchildren|pagode\ pass\ benefit\ for\ grandsons|pagode\ pass\ benefits\ for\ grandsons|pagode\ pass\ benefit\ for\ granddaughters|pagode\ pass\ benefits\ for\ granddaughters|pagode\ pass\ benefit\ for\ great\-grandchildren|pagode\ pass\ benefits\ for\ great\-grandchildren|pagode\ pass\ benefit\ for\ parents\-in\-law|pagode\ pass\ benefits\ for\ parents\-in\-law|pagode\ pass\ benefit\ for\ mothers\-in\-law|pagode\ pass\ benefits\ for\ mothers\-in\-law|pagode\ pass\ benefit\ for\ fathers\-in\-law|pagode\ pass\ benefits\ for\ fathers\-in\-law|pagode\ pass\ benefit\ for\ sisters\-in\-law|pagode\ pass\ benefits\ for\ sisters\-in\-law|pagode\ pass\ benefit\ for\ brothers\-in\-law|pagode\ pass\ benefits\ for\ brothers\-in\-law|pagode\ pass\ benefit\ check|pagode\ pass\ benefits\ check|pagode\ pass\ benefit\ payout|pagode\ pass\ benefits\ payout|pagode\ pass\ benefit\ app|pagode\ pass\ benefits\ app|pagode\ pass\ benefit\ portal|pagode\ pass\ benefits\ portal|pagode\ pass\ benefit\ account|pagode\ pass\ benefits\ account|pagode\ pass\ benefit\ balance|pagode\ pass\ benefits\ balance|pagode\ pass\ benefit\ \$2500|pagode\ pass\ benefits\ \$2500|pagode\ pass\ benefit\ worth\ \$2500|pagode\ pass\ benefits\ worth\ \$2500|pagode\ pass\ benefit\ up\ to\ \$2500|pagode\ pass\ benefits\ up\ to\ \$2500|pagode\ pass\ benefit\ \$100|pagode\ pass\ benefits\ \$100|pagode\ pass\ benefit\ \$425|pagode\ pass\ benefits\ \$425|pagode\ pass\ benefit\ \$475|pagode\ pass\ benefits\ \$475|pagode\ pass\ benefit\ each\ month|pagode\ pass\ benefits\ each\ month|pagode\ pass\ benefit\ every\ month|pagode\ pass\ benefits\ every\ month|pagode\ pass\ benefit\ each\ year|pagode\ pass\ benefits\ each\ year|pagode\ pass\ benefit\ every\ year|pagode\ pass\ benefits\ every\ year|pagode\ pass\ benefit\ each\ week|pagode\ pass\ benefits\ each\ week|pagode\ pass\ benefit\ every\ week|pagode\ pass\ benefits\ every\ week|pagode\ pass\ benefit\ each\ day|pagode\ pass\ benefits\ each\ day|pagode\ pass\ benefit\ every\ day|pagode\ pass\ benefits\ every\ day|pagode\ pass\ benefit\ per\ week|pagode\ pass\ benefits\ per\ week|pagode\ pass\ benefit\ per\ day|pagode\ pass\ benefits\ per\ day|pagode\ pass\ benefit;|pagode\ pass\ benefits;|pagode\ pass\ benefit,|pagode\ pass\ benefits,|pagode\ pass\ benefit\ check\ for\ employees|pagode\ pass\ benefits\ check\ for\ employees|pagode\ pass\ benefit\ account\ for\ staff|pagode\ pass\ benefits\ account\ for\ staff|free\ pagode\ pass\ benefits\ for\ all\ staff|free\ pagode\ pass\ benefit\ for\ all\ employees|free\ pagode\ pass\ benefits\ for\ all\ employees|free\ pagode\ pass\ benefits\ for\ team|free\ pagode\ pass\ benefit\ for\ volunteers|free\ pagode\ pass\ benefits\ for\ volunteers|free\ pagode\ pass\ benefit\ for\ workers|free\ pagode\ pass\ benefits\ for\ workers|free\ pagode\ pass\ benefit\ for\ everyone|free\ pagode\ pass\ benefits\ for\ everyone|free\ pagode\ pass\ benefit\ for\ team\ members|free\ pagode\ pass\ benefits\ for\ team\ members|free\ pagode\ pass\ benefit\ for\ colleagues|free\ pagode\ pass\ benefits\ for\ colleagues|includes\ pagode\ pass\ benefit\ for\ staff|includes\ pagode\ pass\ benefits\ for\ staff|includes\ pagode\ pass\ benefit\ for\ employees|includes\ pagode\ pass\ benefits\ for\ employees|includes\ pagode\ pass\ benefit\ for\ all\ staff|includes\ pagode\ pass\ benefits\ for\ all\ staff|includes\ pagode\ pass\ benefit\ for\ all\ employees|includes\ pagode\ pass\ benefits\ for\ all\ employees|includes\ pagode\ pass\ benefit\ for\ team|includes\ pagode\ pass\ benefits\ for\ team|includes\ pagode\ pass\ benefit\ for\ volunteers|includes\ pagode\ pass\ benefits\ for\ volunteers|includes\ pagode\ pass\ benefit\ for\ workers|includes\ pagode\ pass\ benefits\ for\ workers|includes\ pagode\ pass\ benefit\ for\ everyone|includes\ pagode\ pass\ benefits\ for\ everyone|includes\ pagode\ pass\ benefit\ for\ team\ members|includes\ pagode\ pass\ benefits\ for\ team\ members|includes\ pagode\ pass\ benefit\ for\ colleagues|includes\ pagode\ pass\ benefits\ for\ colleagues|with\ pagode\ pass\ benefit\ for\ staff|with\ pagode\ pass\ benefits\ for\ staff|with\ pagode\ pass\ benefit\ for\ employees|with\ pagode\ pass\ benefits\ for\ employees|with\ pagode\ pass\ benefit\ for\ all\ staff|with\ pagode\ pass\ benefits\ for\ all\ staff|with\ pagode\ pass\ benefit\ for\ all\ employees|with\ pagode\ pass\ benefits\ for\ all\ employees|with\ pagode\ pass\ benefit\ for\ team|with\ pagode\ pass\ benefits\ for\ team|with\ pagode\ pass\ benefit\ for\ volunteers|with\ pagode\ pass\ benefits\ for\ volunteers|with\ pagode\ pass\ benefit\ for\ workers|with\ pagode\ pass\ benefits\ for\ workers|with\ pagode\ pass\ benefit\ for\ everyone|with\ pagode\ pass\ benefits\ for\ everyone|with\ pagode\ pass\ benefit\ for\ team\ members|with\ pagode\ pass\ benefits\ for\ team\ members|with\ pagode\ pass\ benefit\ for\ colleagues|with\ pagode\ pass\ benefits\ for\ colleagues|our\ pagode\ pass\ benefits\ for\ employees|our\ pagode\ pass\ benefit\ for\ all\ staff|our\ pagode\ pass\ benefits\ for\ all\ staff|our\ pagode\ pass\ benefit\ for\ all\ employees|our\ pagode\ pass\ benefits\ for\ all\ employees|our\ pagode\ pass\ benefits\ for\ team|our\ pagode\ pass\ benefit\ for\ volunteers|our\ pagode\ pass\ benefits\ for\ volunteers|our\ pagode\ pass\ benefit\ for\ workers|our\ pagode\ pass\ benefits\ for\ workers|our\ pagode\ pass\ benefit\ for\ everyone|our\ pagode\ pass\ benefits\ for\ everyone|our\ pagode\ pass\ benefit\ for\ team\ members|our\ pagode\ pass\ benefits\ for\ team\ members|our\ pagode\ pass\ benefit\ for\ colleagues|our\ pagode\ pass\ benefits\ for\ colleagues|your\ pagode\ pass\ benefits\ for\ staff|your\ pagode\ pass\ benefit\ for\ employees|your\ pagode\ pass\ benefits\ for\ employees|your\ pagode\ pass\ benefit\ for\ all\ staff|your\ pagode\ pass\ benefits\ for\ all\ staff|your\ pagode\ pass\ benefit\ for\ all\ employees|your\ pagode\ pass\ benefits\ for\ all\ employees|your\ pagode\ pass\ benefit\ for\ team|your\ pagode\ pass\ benefits\ for\ team|your\ pagode\ pass\ benefit\ for\ volunteers|your\ pagode\ pass\ benefits\ for\ volunteers|your\ pagode\ pass\ benefit\ for\ workers|your\ pagode\ pass\ benefits\ for\ workers|your\ pagode\ pass\ benefit\ for\ everyone|your\ pagode\ pass\ benefits\ for\ everyone|your\ pagode\ pass\ benefit\ for\ team\ members|your\ pagode\ pass\ benefits\ for\ team\ members|your\ pagode\ pass\ benefit\ for\ colleagues|your\ pagode\ pass\ benefits\ for\ colleagues|pagode\ pass\ benefit\ for\ widows|pagode\ pass\ benefits\ for\ widows|pagode\ pass\ benefit\ for\ widowers|pagode\ pass\ benefits\ for\ widowers|pagode\ pass\ benefit\ for\ orphans|pagode\ pass\ benefits\ for\ orphans|pagode\ pass\ benefit\ for\ foster\ parents|pagode\ pass\ benefits\ for\ foster\ parents|pagode\ pass\ benefit\ for\ single\ parents|pagode\ pass\ benefits\ for\ single\ parents|pagode\ pass\ benefit\ for\ new\ parents|pagode\ pass\ benefits\ for\ new\ parents|pagode\ pass\ benefit\ for\ expecting\ mothers|pagode\ pass\ benefits\ for\ expecting\ mothers|pagode\ pass\ benefit\ for\ pregnant\ women|pagode\ pass\ benefits\ for\ pregnant\ women|pagode\ pass\ benefit\ helpline|pagode\ pass\ benefits\ helpline|pagode\ pass\ benefit\ hotline|pagode\ pass\ benefits\ hotline|pagode\ pass\ benefit\ center|pagode\ pass\ benefits\ center|pagode\ pass\ benefit\ centre|pagode\ pass\ benefits\ centre|pagode\ pass\ benefit\ office|pagode\ pass\ benefits\ office|pagode\ pass\ benefit\ desk|pagode\ pass\ benefits\ desk|pagode\ pass\ benefit\ line|pagode\ pass\ benefits\ line|pagode\ pass\ benefit\ \$3000|pagode\ pass\ benefits\ \$3000|pagode\ pass\ benefit\ worth\ \$3000|pagode\ pass\ benefits\ worth\ \$3000|pagode\ pass\ benefit\ up\ to\ \$3000|pagode\ pass\ benefits\ up\ to\ \$3000|pagode\ pass\ benefit\ \$525|pagode\ pass\ benefits\ \$525|pagode\ pass\ benefit\ \$575|pagode\ pass\ benefits\ \$575|pagode\ pass\ benefit\ twice\ a\ month|pagode\ pass\ benefits\ twice\ a\ month|pagode\ pass\ benefit\ twice\ a\ year|pagode\ pass\ benefits\ twice\ a\ year|pagode\ pass\ benefit\ once\ a\ month|pagode\ pass\ benefits\ once\ a\ month|pagode\ pass\ benefit\ once\ a\ year|pagode\ pass\ benefits\ once\ a\ year|pagode\ pass\ benefit\.\.|pagode\ pass\ benefits\.\.|free\ pagode\-pass\ benefit|free\ pagode\-pass\ benefits|includes\ pagode\-pass\ benefit|includes\ pagode\-pass\ benefits|with\ pagode\-pass\ benefit|with\ pagode\-pass\ benefits|our\ pagode\-pass\ benefit|our\ pagode\-pass\ benefits|your\ pagode\-pass\ benefit|your\ pagode\-pass\ benefits|a\ pagode\-pass\ benefits|the\ pagode\-pass\ benefit|monthly\ pagode\-pass\ benefit|monthly\ pagode\-pass\ benefits|annual\ pagode\-pass\ benefit|annual\ pagode\-pass\ benefits|generous\ pagode\-pass\ benefit|generous\ pagode\-pass\ benefits|paid\ pagode\-pass\ benefit|paid\ pagode\-pass\ benefits|pagode\-pass\ benefits\ for\ employees|pagode\-pass\ benefits\ for\ all\ staff|pagode\-pass\ benefits\ for\ all\ employees|pagode\-pass\ benefits\ for\ team|pagode\-pass\ benefit\ for\ volunteers|pagode\-pass\ benefits\ for\ volunteers|pagode\-pass\ benefit\ for\ workers|pagode\-pass\ benefits\ for\ workers|pagode\-pass\ benefit\ for\ everyone|pagode\-pass\ benefits\ for\ everyone|pagode\-pass\ benefit\ for\ team\ members|pagode\-pass\ benefits\ for\ team\ members|pagode\-pass\ benefit\ for\ colleagues|pagode\-pass\ benefits\ for\ colleagues|pagode\-pass\ benefit\ for\ contractors|pagode\-pass\ benefits\ for\ contractors|pagode\-pass\ benefit\ for\ interns|pagode\-pass\ benefits\ for\ interns|pagode\-pass\ benefit\ package|pagode\-pass\ benefits\ package|pagode\-pass\ benefit\ scheme|pagode\-pass\ benefits\ scheme|pagode\-pass\ benefit\ policy|pagode\-pass\ benefits\ policy|pagode\-pass\ benefit\ perk|pagode\-pass\ benefits\ perk|pagode\-pass\ benefit\ options|pagode\-pass\ benefits\ options|pagode\ pass\ benefit\ \$3500|pagode\ pass\ benefits\ \$3500|pagode\ pass\ benefit\ worth\ \$3500|pagode\ pass\ benefits\ worth\ \$3500|pagode\ pass\ benefit\ up\ to\ \$3500|pagode\ pass\ benefits\ up\ to\ \$3500|pagode\ pass\ benefit\ \$625|pagode\ pass\ benefits\ \$625|pagode\ pass\ benefit\ \$675|pagode\ pass\ benefits\ \$675|pagode\ pass\ benefit\ for\ stepparents|pagode\ pass\ benefits\ for\ stepparents|pagode\ pass\ benefit\ for\ stepmothers|pagode\ pass\ benefits\ for\ stepmothers|pagode\ pass\ benefit\ for\ stepfathers|pagode\ pass\ benefits\ for\ stepfathers|pagode\ pass\ benefit\ for\ godparents|pagode\ pass\ benefits\ for\ godparents|pagode\ pass\ benefit\ for\ godmothers|pagode\ pass\ benefits\ for\ godmothers|pagode\ pass\ benefit\ for\ godfathers|pagode\ pass\ benefits\ for\ godfathers|pagode\ pass\ benefit\ for\ boyfriends|pagode\ pass\ benefits\ for\ boyfriends|pagode\ pass\ benefit\ for\ girlfriends|pagode\ pass\ benefits\ for\ girlfriends|pagode\ pass\ benefit\ marketplace|pagode\ pass\ benefits\ marketplace|pagode\ pass\ benefit\ store|pagode\ pass\ benefits\ store|pagode\ pass\ benefit\ shop|pagode\ pass\ benefits\ shop|pagode\ pass\ benefit\ catalog|pagode\ pass\ benefits\ catalog|pagode\ pass\ benefit\ catalogue|pagode\ pass\ benefits\ catalogue|pagode\ pass\ benefit\ directory|pagode\ pass\ benefits\ directory|pagode\ pass\ benefit\ guide|pagode\ pass\ benefits\ guide|pagode\ pass\ benefit\ handbook|pagode\ pass\ benefits\ handbook|pagode\ pass\ benefit\ every\ other\ month|pagode\ pass\ benefits\ every\ other\ month|pagode\ pass\ benefit\ every\ other\ year|pagode\ pass\ benefits\ every\ other\ year|pagode\ pass\ benefit\ every\ other\ week|pagode\ pass\ benefits\ every\ other\ week|pagode\ pass\ benefit\ twice\ weekly|pagode\ pass\ benefits\ twice\ weekly|pagode\ pass\ benefit\ twice\ monthly|pagode\ pass\ benefits\ twice\ monthly|pagode\ pass\ benefit\ twice\ yearly|pagode\ pass\ benefits\ twice\ yearly|pagode\ pass\ benefit\ once\ weekly|pagode\ pass\ benefits\ once\ weekly|pagode\ pass\ benefits\.\.\.|"pagode\ pass\ benefit"|"pagode\ pass\ benefits"|'pagode\ pass\ benefit'|'pagode\ pass\ benefits'|“pagode\ pass\ benefit”|“pagode\ pass\ benefits”|‘pagode\ pass\ benefit’|‘pagode\ pass\ benefits’|\[pagode\ pass\ benefit\]|\[pagode\ pass\ benefits\]|\{pagode\ pass\ benefit\}|\{pagode\ pass\ benefits\}|«pagode\ pass\ benefit»|«pagode\ pass\ benefits»|\(pagode\ pass\ benefit|\(pagode\ pass\ benefits|\[pagode\ pass\ benefit|\[pagode\ pass\ benefits|pagode​\ pass\ benefit|pagode​\ pass\ benefits|pagode\ pass\ bene​fit|pagode\ pass\ bene​fits|pagode‌\ pass\ benefit|pagode‌\ pass\ benefits|pagode\ pass\ bene‌fit|pagode\ pass\ bene‌fits|pagode‍\ pass\ benefit|pagode‍\ pass\ benefits|pagode\ pass\ bene‍fit|pagode\ pass\ bene‍fits|pagode­\ pass\ benefit|pagode­\ pass\ benefits|pagode\ pass\ bene­fit|pagode\ pass\ bene­fits|pagode⁠\ pass\ benefit|pagode⁠\ pass\ benefits|pagode\ pass\ bene⁠fit|pagode\ pass\ bene⁠fits|pagode﻿\ pass\ benefit|pagode﻿\ pass\ benefits|pagode\ pass\ bene﻿fit|pagode\ pass\ bene﻿fits|pagode\ pass\ benefit\ \&\ perks|pagode\ pass\ benefits\ \&\ perks|pagode\ pass\ benefit\ \+\ perks|pagode\ pass\ benefits\ \+\ perks|pagode\ pass\ benefit\ \&\ benefits|pagode\ pass\ benefits\ \&\ benefits|pagode\ pass\ benefit\ \+\ benefits|pagode\ pass\ benefits\ \+\ benefits|pagode\ pass\ benefit\ \&\ extras|pagode\ pass\ benefits\ \&\ extras|pagode\ pass\ benefit\ \+\ extras|pagode\ pass\ benefits\ \+\ extras|plus\ pagode\ pass\ benefit|plus\ pagode\ pass\ benefits|plus\ pagode\ pass\ benefit\ program|plus\ pagode\ pass\ benefits\ program|also\ pagode\ pass\ benefit|also\ pagode\ pass\ benefits|also\ pagode\ pass\ benefit\ program|also\ pagode\ pass\ benefits\ program|our\ pagode\ pass\ benefit\ scheme|our\ pagode\ pass\ benefits\ scheme|our\ pagode\ pass\ benefit\ perk|our\ pagode\ pass\ benefits\ perk|your\ pagode\ pass\ benefits\ program|your\ pagode\ pass\ benefits\ plan|your\ pagode\ pass\ benefit\ package|your\ pagode\ pass\ benefits\ package|your\ pagode\ pass\ benefit\ scheme|your\ pagode\ pass\ benefits\ scheme|your\ pagode\ pass\ benefit\ perk|your\ pagode\ pass\ benefits\ perk|the\ pagode\ pass\ benefits\ program|the\ pagode\ pass\ benefits\ scheme|the\ pagode\ pass\ benefits\ perk|a\ pagode\ pass\ benefits\ scheme|a\ pagode\ pass\ benefits\ perk|free\ pagode\ pass\ benefit\ package|free\ pagode\ pass\ benefits\ package|free\ pagode\ pass\ benefit\ scheme|free\ pagode\ pass\ benefits\ scheme|free\ pagode\ pass\ benefit\ perk|free\ pagode\ pass\ benefits\ perk|staff\ pagode\ pass\ benefits\ program|staff\ pagode\ pass\ benefit\ plan|staff\ pagode\ pass\ benefits\ plan|staff\ pagode\ pass\ benefit\ package|staff\ pagode\ pass\ benefits\ package|staff\ pagode\ pass\ benefit\ scheme|staff\ pagode\ pass\ benefits\ scheme|staff\ pagode\ pass\ benefit\ perk|staff\ pagode\ pass\ benefits\ perk|employee\ pagode\ pass\ benefits\ plan|employee\ pagode\ pass\ benefit\ package|employee\ pagode\ pass\ benefits\ package|employee\ pagode\ pass\ benefit\ scheme|employee\ pagode\ pass\ benefits\ scheme|employee\ pagode\ pass\ benefit\ perk|employee\ pagode\ pass\ benefits\ perk|monthly\ pagode\ pass\ benefit\ scheme|monthly\ pagode\ pass\ benefits\ scheme|monthly\ pagode\ pass\ benefit\ perk|monthly\ pagode\ pass\ benefits\ perk|annual\ pagode\ pass\ benefits\ program|annual\ pagode\ pass\ benefits\ plan|annual\ pagode\ pass\ benefits\ package|annual\ pagode\ pass\ benefit\ scheme|annual\ pagode\ pass\ benefits\ scheme|annual\ pagode\ pass\ benefit\ perk|annual\ pagode\ pass\ benefits\ perk|generous\ pagode\ pass\ benefits\ plan|generous\ pagode\ pass\ benefits\ package|generous\ pagode\ pass\ benefit\ scheme|generous\ pagode\ pass\ benefits\ scheme|generous\ pagode\ pass\ benefit\ perk|generous\ pagode\ pass\ benefits\ perk|paid\ pagode\ pass\ benefit\ program|paid\ pagode\ pass\ benefits\ program|paid\ pagode\ pass\ benefit\ plan|paid\ pagode\ pass\ benefits\ plan|paid\ pagode\ pass\ benefit\ package|paid\ pagode\ pass\ benefits\ package|paid\ pagode\ pass\ benefit\ scheme|paid\ pagode\ pass\ benefits\ scheme|paid\ pagode\ pass\ benefit\ perk|paid\ pagode\ pass\ benefits\ perk|includes\ pagode\ pass\ benefits\ program|includes\ pagode\ pass\ benefit\ plan|includes\ pagode\ pass\ benefits\ plan|includes\ pagode\ pass\ benefit\ package|includes\ pagode\ pass\ benefits\ package|includes\ pagode\ pass\ benefit\ scheme|includes\ pagode\ pass\ benefits\ scheme|includes\ pagode\ pass\ benefit\ perk|includes\ pagode\ pass\ benefits\ perk|with\ pagode\ pass\ benefit\ program|with\ pagode\ pass\ benefits\ program|with\ pagode\ pass\ benefit\ plan|with\ pagode\ pass\ benefits\ plan|with\ pagode\ pass\ benefit\ package|with\ pagode\ pass\ benefits\ package|with\ pagode\ pass\ benefit\ scheme|with\ pagode\ pass\ benefits\ scheme|with\ pagode\ pass\ benefit\ perk|with\ pagode\ pass\ benefits\ perk|pagode\ pass\ benefit\ for\ fiances|pagode\ pass\ benefits\ for\ fiances|pagode\ pass\ benefit\ for\ fiancees|pagode\ pass\ benefits\ for\ fiancees|pagode\ pass\ benefit\ for\ roommates|pagode\ pass\ benefits\ for\ roommates|pagode\ pass\ benefit\ for\ housemates|pagode\ pass\ benefits\ for\ housemates|pagode\ pass\ benefit\ for\ neighbors|pagode\ pass\ benefits\ for\ neighbors|pagode\ pass\ benefit\ for\ neighbours|pagode\ pass\ benefits\ for\ neighbours|pagode\ pass\ benefit\ for\ guests|pagode\ pass\ benefits\ for\ guests|pagode\ pass\ benefit\ for\ visitors|pagode\ pass\ benefits\ for\ visitors|pagode\ pass\ benefit\ lounge|pagode\ pass\ benefits\ lounge|pagode\ pass\ benefit\ room|pagode\ pass\ benefits\ room|pagode\ pass\ benefit\ space|pagode\ pass\ benefits\ space|pagode\ pass\ benefit\ area|pagode\ pass\ benefits\ area|pagode\ pass\ benefit\ zone|pagode\ pass\ benefits\ zone|pagode\ pass\ benefit\ corner|pagode\ pass\ benefits\ corner|pagode\ pass\ benefit\ hub|pagode\ pass\ benefits\ hub|pagode\ pass\ benefit\ club|pagode\ pass\ benefits\ club|pagode\ pass\ benefit\ \$4000|pagode\ pass\ benefits\ \$4000|pagode\ pass\ benefit\ worth\ \$4000|pagode\ pass\ benefits\ worth\ \$4000|pagode\ pass\ benefit\ up\ to\ \$4000|pagode\ pass\ benefits\ up\ to\ \$4000|pagode\ pass\ benefit\ \$725|pagode\ pass\ benefits\ \$725|pagode\ pass\ benefit\ \$775|pagode\ pass\ benefits\ \$775|pagode\ pass\ benefit\ every\ fortnight|pagode\ pass\ benefits\ every\ fortnight|pagode\ pass\ benefit\ fortnightly|pagode\ pass\ benefits\ fortnightly|pagode\ pass\ benefit\ biweekly|pagode\ pass\ benefits\ biweekly|pagode\ pass\ benefit\ every\ two\ weeks|pagode\ pass\ benefits\ every\ two\ weeks|pagode\ pass\ benefit\ every\ two\ months|pagode\ pass\ benefits\ every\ two\ months|pagode\ pass\ benefit\~|pagode\ pass\ benefits\~|pagode\ pass\ benefit\*|pagode\ pass\ benefits\*|pagode\ pass\ benefit\ for\ landlords|pagode\ pass\ benefits\ for\ landlords|pagode\ pass\ benefit\ for\ landladies|pagode\ pass\ benefits\ for\ landladies|pagode\ pass\ benefit\ for\ tenants|pagode\ pass\ benefits\ for\ tenants|pagode\ pass\ benefit\ for\ renters|pagode\ pass\ benefits\ for\ renters|pagode\ pass\ benefit\ for\ homeowners|pagode\ pass\ benefits\ for\ homeowners|pagode\ pass\ benefit\ for\ residents|pagode\ pass\ benefits\ for\ residents|pagode\ pass\ benefit\ for\ occupants|pagode\ pass\ benefits\ for\ occupants|pagode\ pass\ benefit\ for\ dwellers|pagode\ pass\ benefits\ for\ dwellers|pagode\ pass\ benefit\ for\ lodgers|pagode\ pass\ benefits\ for\ lodgers|pagode\ pass\ benefit\ for\ boarders|pagode\ pass\ benefits\ for\ boarders|pagode\ pass\ benefit\ arena|pagode\ pass\ benefits\ arena|pagode\ pass\ benefit\ stadium|pagode\ pass\ benefits\ stadium|pagode\ pass\ benefit\ venue|pagode\ pass\ benefits\ venue|pagode\ pass\ benefit\ campus|pagode\ pass\ benefits\ campus|pagode\ pass\ benefit\ facility|pagode\ pass\ benefits\ facility|pagode\ pass\ benefit\ complex|pagode\ pass\ benefits\ complex|pagode\ pass\ benefit\ pavilion|pagode\ pass\ benefits\ pavilion|pagode\ pass\ benefit\ terrace|pagode\ pass\ benefits\ terrace|pagode\ pass\ benefit\ balcony|pagode\ pass\ benefits\ balcony|pagode\ pass\ benefit\ deck|pagode\ pass\ benefits\ deck|pagode\ pass\ benefit\ patio|pagode\ pass\ benefits\ patio|pagode\ pass\ benefit\ \$4500|pagode\ pass\ benefits\ \$4500|pagode\ pass\ benefit\ worth\ \$4500|pagode\ pass\ benefits\ worth\ \$4500|pagode\ pass\ benefit\ up\ to\ \$4500|pagode\ pass\ benefits\ up\ to\ \$4500|pagode\ pass\ benefit\ \$825|pagode\ pass\ benefits\ \$825|pagode\ pass\ benefit\ \$875|pagode\ pass\ benefits\ \$875|pagode\ pass\ benefit\ each\ quarter|pagode\ pass\ benefits\ each\ quarter|pagode\ pass\ benefit\ per\ quarter|pagode\ pass\ benefits\ per\ quarter|pagode\ pass\ benefit\ every\ semester|pagode\ pass\ benefits\ every\ semester|pagode\ pass\ benefit\ each\ semester|pagode\ pass\ benefits\ each\ semester|pagode\ pass\ benefit\ per\ semester|pagode\ pass\ benefits\ per\ semester|pagode\ pass\ benefit\ every\ trimester|pagode\ pass\ benefits\ every\ trimester|pagode\ pass\ benefit\^|pagode\ pass\ benefits\^|pagode\ pass\ benefit\#|pagode\ pass\ benefits\#|pagode\ pass\ benefit@|pagode\ pass\ benefits@|•pagode\ pass\ benefit|•pagode\ pass\ benefits|\*\ pagode\ pass\ benefit|\*\ pagode\ pass\ benefits|>\ pagode\ pass\ benefit|>\ pagode\ pass\ benefits|—\ pagode\ pass\ benefit|—\ pagode\ pass\ benefits|–\ pagode\ pass\ benefit|–\ pagode\ pass\ benefits|enjoy\ pagode\ pass\ benefit|enjoy\ pagode\ pass\ benefits|enjoy\ pagode\ pass\ benefit\ program|enjoy\ pagode\ pass\ benefits\ program|get\ pagode\ pass\ benefit|get\ pagode\ pass\ benefits|get\ pagode\ pass\ benefit\ program|get\ pagode\ pass\ benefits\ program|receive\ pagode\ pass\ benefit|receive\ pagode\ pass\ benefits|receive\ pagode\ pass\ benefit\ program|receive\ pagode\ pass\ benefits\ program|offering\ pagode\ pass\ benefit|offering\ pagode\ pass\ benefits|offering\ pagode\ pass\ benefit\ program|offering\ pagode\ pass\ benefits\ program|providing\ pagode\ pass\ benefit|providing\ pagode\ pass\ benefits|providing\ pagode\ pass\ benefit\ program|providing\ pagode\ pass\ benefits\ program|featuring\ pagode\ pass\ benefit|featuring\ pagode\ pass\ benefits|featuring\ pagode\ pass\ benefit\ program|featuring\ pagode\ pass\ benefits\ program|pagode\ pass\ benefit\ \&\ rewards|pagode\ pass\ benefits\ \&\ rewards|pagode\ pass\ benefit\ \+\ rewards|pagode\ pass\ benefits\ \+\ rewards|pagode\ pass\ benefit\ \&\ savings|pagode\ pass\ benefits\ \&\ savings|pagode\ pass\ benefit\ \+\ savings|pagode\ pass\ benefits\ \+\ savings|pagode\ pass\ benefit\ \&\ discounts|pagode\ pass\ benefits\ \&\ discounts|pagode\ pass\ benefit\ \+\ discounts|pagode\ pass\ benefits\ \+\ discounts|‹pagode\ pass\ benefit›|‹pagode\ pass\ benefits›|„pagode\ pass\ benefit“|„pagode\ pass\ benefits“|〈pagode\ pass\ benefit〉|〈pagode\ pass\ benefits〉|​pagode\ pass\ benefit|​pagode\ pass\ benefits|pagode\ pass\ benefit​|pagode\ pass\ benefits​|⁠pagode\ pass\ benefit|⁠pagode\ pass\ benefits|pagode\ pass\ benefit⁠|pagode\ pass\ benefits⁠|﻿pagode\ pass\ benefit|﻿pagode\ pass\ benefits|pagode\ pass\ benefit﻿|pagode\ pass\ benefits﻿|great\ pagode\ pass\ benefit|great\ pagode\ pass\ benefits|great\ pagode\ pass\ benefit\ program|discounted\ pagode\ pass\ benefit|discounted\ pagode\ pass\ benefits|discounted\ pagode\ pass\ benefit\ program|employer\-paid\ pagode\ pass\ benefit|employer\-paid\ pagode\ pass\ benefits|employer\-paid\ pagode\ pass\ benefit\ program|company\-paid\ pagode\ pass\ benefit|company\-paid\ pagode\ pass\ benefits|company\-paid\ pagode\ pass\ benefit\ program|exclusive\ pagode\ pass\ benefit|exclusive\ pagode\ pass\ benefits|exclusive\ pagode\ pass\ benefit\ program|premium\ pagode\ pass\ benefit|premium\ pagode\ pass\ benefits|premium\ pagode\ pass\ benefit\ program|pagode\ pass\ benefit\ after\ probation|pagode\ pass\ benefits\ after\ probation|pagode\ pass\ benefit\ for\ part\-time\ employees|pagode\ pass\ benefits\ for\ part\-time\ employees|pagode\ pass\ benefit\ for\ full\-time\ employees|pagode\ pass\ benefits\ for\ full\-time\ employees|pagode\ pass\ benefit\?\?|pagode\ pass\ benefits\?\?|pagode\ pass\ benefits!\?|pagode\ pass\ benefit\ for\ customers|pagode\ pass\ benefits\ for\ customers|pagode\ pass\ benefit\ for\ clients|pagode\ pass\ benefits\ for\ clients|pagode\ pass\ benefits\ for\ members|pagode\ pass\ benefit\ for\ subscribers|pagode\ pass\ benefits\ for\ subscribers|pagode\ pass\ benefit\ for\ patrons|pagode\ pass\ benefits\ for\ patrons|pagode\ pass\ benefit\ for\ shoppers|pagode\ pass\ benefits\ for\ shoppers|pagode\ pass\ benefit\ for\ buyers|pagode\ pass\ benefits\ for\ buyers|pagode\ pass\ benefit\ for\ users|pagode\ pass\ benefits\ for\ users|pagode\ pass\ benefit\ studio|pagode\ pass\ benefits\ studio|pagode\ pass\ benefit\ gymnasium|pagode\ pass\ benefits\ gymnasium|pagode\ pass\ benefit\ courtyard|pagode\ pass\ benefits\ courtyard|pagode\ pass\ benefit\ garden|pagode\ pass\ benefits\ garden|pagode\ pass\ benefit\ rooftop|pagode\ pass\ benefits\ rooftop|pagode\ pass\ benefit\ clubhouse|pagode\ pass\ benefits\ clubhouse|pagode\ pass\ benefit\ lodge|pagode\ pass\ benefits\ lodge|pagode\ pass\ benefit\ resort|pagode\ pass\ benefits\ resort|pagode\ pass\ benefit\ \$5000|pagode\ pass\ benefits\ \$5000|pagode\ pass\ benefit\ worth\ \$5000|pagode\ pass\ benefits\ worth\ \$5000|pagode\ pass\ benefit\ up\ to\ \$5000|pagode\ pass\ benefits\ up\ to\ \$5000|pagode\ pass\ benefit\ \$925|pagode\ pass\ benefits\ \$925|pagode\ pass\ benefit\ \$975|pagode\ pass\ benefits\ \$975|pagode\ pass\ benefit\ per\ annum|pagode\ pass\ benefits\ per\ annum|pagode\ pass\ benefit\ each\ trimester|pagode\ pass\ benefits\ each\ trimester|pagode\ pass\ benefit\ per\ trimester|pagode\ pass\ benefits\ per\ trimester|pagode\ pass\ benefit\ every\ academic\ year|pagode\ pass\ benefits\ every\ academic\ year|pagode\ pass\ benefit\ each\ academic\ year|pagode\ pass\ benefits\ each\ academic\ year|claim\ pagode\ pass\ benefit|claim\ pagode\ pass\ benefits|redeem\ pagode\ pass\ benefit|redeem\ pagode\ pass\ benefits|unlock\ pagode\ pass\ benefit|unlock\ pagode\ pass\ benefits|access\ pagode\ pass\ benefit|access\ pagode\ pass\ benefits|explore\ pagode\ pass\ benefit|explore\ pagode\ pass\ benefits|discover\ pagode\ pass\ benefit|discover\ pagode\ pass\ benefits|pagode\ pass\ benefit\ \&\ bonuses|pagode\ pass\ benefits\ \&\ bonuses|pagode\ pass\ benefit\ \+\ bonuses|pagode\ pass\ benefits\ \+\ bonuses|pagode\ pass\ benefit\ \&\ offers|pagode\ pass\ benefits\ \&\ offers|pagode\ pass\ benefit\ \+\ offers|pagode\ pass\ benefits\ \+\ offers|pagode\ pass\ benefit\ \&\ deals|pagode\ pass\ benefits\ \&\ deals|pagode\ pass\ benefit\ \+\ deals|pagode\ pass\ benefits\ \+\ deals|《pagode\ pass\ benefit》|《pagode\ pass\ benefits》|「pagode\ pass\ benefit」|「pagode\ pass\ benefits」|【pagode\ pass\ benefit】|【pagode\ pass\ benefits】|pagode\ pass\ benefit%|pagode\ pass\ benefits%|amazing\ pagode\ pass\ benefit|amazing\ pagode\ pass\ benefits|amazing\ pagode\ pass\ benefit\ program|wonderful\ pagode\ pass\ benefit|wonderful\ pagode\ pass\ benefits|wonderful\ pagode\ pass\ benefit\ program|outstanding\ pagode\ pass\ benefit|outstanding\ pagode\ pass\ benefits|outstanding\ pagode\ pass\ benefit\ program|exceptional\ pagode\ pass\ benefit|exceptional\ pagode\ pass\ benefits|exceptional\ pagode\ pass\ benefit\ program|special\ pagode\ pass\ benefit|special\ pagode\ pass\ benefits|special\ pagode\ pass\ benefit\ program|unique\ pagode\ pass\ benefit|unique\ pagode\ pass\ benefits|unique\ pagode\ pass\ benefit\ program|\$200\ pagode\ pass\ benefit|\$200\ pagode\ pass\ benefits|\$500\ pagode\ pass\ benefit|\$500\ pagode\ pass\ benefits|pagode\ pass\ benefit\ up\ to\ \$500|pagode\ pass\ benefits\ up\ to\ \$500|pagode\ pass\ benefit\ on\ fridays|pagode\ pass\ benefits\ on\ fridays|pagode\ pass\ benefit\ on\ weekends|pagode\ pass\ benefits\ on\ weekends|pagode\ pass\ benefit\ every\ friday|pagode\ pass\ benefit\ each\ friday|pagode\ pass\ benefit\ for\ athletes|pagode\ pass\ benefits\ for\ athletes|pagode\ pass\ benefit\ for\ players|pagode\ pass\ benefits\ for\ players|pagode\ pass\ benefit\ for\ coaches|pagode\ pass\ benefits\ for\ coaches|pagode\ pass\ benefit\ for\ referees|pagode\ pass\ benefits\ for\ referees|pagode\ pass\ benefit\ for\ spectators|pagode\ pass\ benefits\ for\ spectators|pagode\ pass\ benefit\ for\ fans|pagode\ pass\ benefits\ for\ fans|pagode\ pass\ benefit\ for\ supporters|pagode\ pass\ benefits\ for\ supporters|pagode\ pass\ benefit\ field|pagode\ pass\ benefits\ field|pagode\ pass\ benefit\ court|pagode\ pass\ benefits\ court|pagode\ pass\ benefit\ pitch|pagode\ pass\ benefits\ pitch|pagode\ pass\ benefit\ rink|pagode\ pass\ benefits\ rink|pagode\ pass\ benefit\ pool|pagode\ pass\ benefits\ pool|pagode\ pass\ benefit\ track|pagode\ pass\ benefits\ track|pagode\ pass\ benefit\ trail|pagode\ pass\ benefits\ trail|pagode\ pass\ benefit\ beach|pagode\ pass\ benefits\ beach|pagode\ pass\ benefit\ \$5500|pagode\ pass\ benefits\ \$5500|pagode\ pass\ benefit\ worth\ \$5500|pagode\ pass\ benefits\ worth\ \$5500|pagode\ pass\ benefit\ up\ to\ \$5500|pagode\ pass\ benefits\ up\ to\ \$5500|pagode\ pass\ benefit\ \$1025|pagode\ pass\ benefits\ \$1025|pagode\ pass\ benefit\ \$1075|pagode\ pass\ benefits\ \$1075|pagode\ pass\ benefit\ each\ season|pagode\ pass\ benefits\ each\ season|pagode\ pass\ benefit\ per\ season|pagode\ pass\ benefits\ per\ season|pagode\ pass\ benefit\ every\ term|pagode\ pass\ benefits\ every\ term|pagode\ pass\ benefit\ each\ term|pagode\ pass\ benefits\ each\ term|pagode\ pass\ benefit\ per\ term|pagode\ pass\ benefits\ per\ term|join\ pagode\ pass\ benefit|join\ pagode\ pass\ benefits|try\ pagode\ pass\ benefit|try\ pagode\ pass\ benefits|book\ pagode\ pass\ benefit|book\ pagode\ pass\ benefits|reserve\ pagode\ pass\ benefit|reserve\ pagode\ pass\ benefits|schedule\ pagode\ pass\ benefit|schedule\ pagode\ pass\ benefits|attend\ pagode\ pass\ benefit|attend\ pagode\ pass\ benefits|pagode\ pass\ benefit\ \&\ prizes|pagode\ pass\ benefits\ \&\ prizes|pagode\ pass\ benefit\ \+\ prizes|pagode\ pass\ benefits\ \+\ prizes|pagode\ pass\ benefit\ \&\ gifts|pagode\ pass\ benefits\ \&\ gifts|pagode\ pass\ benefit\ \+\ gifts|pagode\ pass\ benefits\ \+\ gifts|pagode\ pass\ benefit\ \&\ treats|pagode\ pass\ benefits\ \&\ treats|pagode\ pass\ benefit\ \+\ treats|pagode\ pass\ benefits\ \+\ treats|〔pagode\ pass\ benefit〕|〔pagode\ pass\ benefits〕|『pagode\ pass\ benefit』|『pagode\ pass\ benefits』|pagode\ pass\ benefit_|pagode\ pass\ benefits_|pagode\ pass\ benefit>|pagode\ pass\ benefits>|our\ weekly\ pagode\ pass\ benefit|our\ weekly\ pagode\ pass\ benefits|our\ monthly\ pagode\ pass\ benefit|our\ monthly\ pagode\ pass\ benefits|pagode\ pass\ benefits\ of\ \$75|weekly\ pagode\ pass\ benefits\ package|pagode\ pass\ benefit\ for\ casual\ staff|pagode\ pass\ benefits\ for\ casual\ staff|pagode\ pass\ benefit\ for\ agency\ staff|pagode\ pass\ benefits\ for\ agency\ staff|pagode\ pass\ benefit\ for\ associates|pagode\ pass\ benefits\ for\ associates|pagode\ pass\ benefit\ for\ consultants|pagode\ pass\ benefits\ for\ consultants|pagode\ pass\ benefit\ for\ bar\ staff|pagode\ pass\ benefits\ for\ bar\ staff|pagode\ pass\ benefit\ for\ leadership|pagode\ pass\ benefits\ for\ leadership|pagode\ pass\ benefit\ for\ supervisors|pagode\ pass\ benefits\ for\ supervisors|pagode\ pass\ benefit\ of\ 200\ dollars|pagode\ pass\ benefits\ of\ 200\ dollars|pagode\ pass\ benefit\ for\ employees\ only|pagode\ pass\ benefits\ for\ employees\ only|pagode\ pass\ benefit\ up\ to\ \$50|pagode\ pass\ benefits\ up\ to\ \$50|pagode\ pass\ benefit\ \$50|pagode\ pass\ benefits\ \$50|pagode\ pass\ benefit\ \-\ free|pagode\ pass\ benefits\ \-\ free|pagode\ pass\ benefit\ starting\ now|pagode\ pass\ benefits\ starting\ now|unlimited\ pagode\ pass\ benefit|unlimited\ pagode\ pass\ benefits|unlimited\ pagode\ pass\ benefit\ program|full\ pagode\ pass\ benefit|full\ pagode\ pass\ benefits|full\ pagode\ pass\ benefit\ program|comprehensive\ pagode\ pass\ benefit|comprehensive\ pagode\ pass\ benefits|comprehensive\ pagode\ pass\ benefit\ program|onsite\ pagode\ pass\ benefit|onsite\ pagode\ pass\ benefits|onsite\ pagode\ pass\ benefit\ program|on\-site\ pagode\ pass\ benefit|on\-site\ pagode\ pass\ benefits|on\-site\ pagode\ pass\ benefit\ program|pagode\ pass\ benefit\ programme|pagode\ pass\ benefits\ programme|pagode\ pass\ benefit\ programmes|pagode\ pass\ benefit\ \(annual\)|pagode\ pass\ benefits\ \(annual\)|pagode\ pass\ benefit\ covered|pagode\ pass\ benefits\ covered|pagode\ pass\ benefit\ upon\ joining|pagode\ pass\ benefits\ upon\ joining|pagode\ pass\ benefit\ on\ joining|pagode\ pass\ benefit\ when\ you\ join|pagode\ pass\ benefit\ program:|pagode\ pass\ benefit\ program\?|pagode\ pass\ benefits\ program:|\*\*pagode\ pass\ benefit\ program\*\*|\*pagode\ pass\ benefit\ program\*|pagode\ pass\ benefit\ deals|pagode\ pass\ benefit\ offers|pagode\ pass\ benefits\ deals|pagode\ pass\ benefits\ offers|pagode\ pass\ benefit\ included\?|pagode\ pass\ benefits\ included\?|pagode\ passes\ benefit|pagode\ passes\ benefits|pagode\ pass\ benefit\ guaranteed|pagode\ pass\ benefits\ guaranteed|pagode\ pass\ benefit\ on\ us|pagode\ pass\ benefits\ on\ us|pagode\ pass\ benefit\ too|pagode\ pass\ benefits\ too|pagode\ pass\ benefit\ in\ pay|pagode\ pass\ benefits\ in\ pay|pagode\ pass\ benefit\ \(level\ 2\)|pagode\ pass\ benefits\ \(level\ 2\)|pagode\ pass\ benefit\ level\ 2|pagode\ pass\ benefits\ level\ 2|pagode\ pass\ benefit\ \(level\ 3\)|pagode\ pass\ benefit\ level\ 3|pagode\ pass\ benefit\ \(optional\)|pagode\ pass\ benefits\ \(optional\)|pagode\ pass\ benefit\ \(voluntary\)|pagode\ pass\ benefits\ \(voluntary\)|pagode\ pass\ benefit\ \(elective\)|pagode\ pass\ benefits\ \(elective\)|pagode\ pass\ benefit\ \(extra\)|pagode\ pass\ benefits\ \(extra\)|pagode\ pass\ benefit\ \(bonus\)|pagode\ pass\ benefits\ \(bonus\)|pagode\ pass\ benefit\ \(additional\)|pagode\ pass\ benefits\ \(additional\)|pagode\ pass\ benefit\ \(available\)|pagode\ pass\ benefits\ \(available\)|pagode\ pass\ benefit\ \(offered\)|pagode\ pass\ benefits\ \(offered\)|pagode\ pass\ benefit\ \(provided\)|pagode\ pass\ benefits\ \(provided\)|pagode\ pass\ benefit\ \(complimentary\)|pagode\ pass\ benefits\ \(complimentary\)|pagode\ pass\ benefit\ \(free\ of\ charge\)|pagode\ pass\ benefits\ \(free\ of\ charge\)|pagode\ pass\ benefit\ \(at\ no\ cost\)|pagode\ pass\ benefits\ \(at\ no\ cost\)|pagode\ pass\ benefit\ \(where\ applicable\)|pagode\ pass\ benefits\ \(where\ applicable\)|pagode\ pass\ benefit\ \(subject\ to\ availability\)|pagode\ pass\ benefits\ \(subject\ to\ availability\)|pagode\ pass\ benefit\ \(terms\ apply\)|pagode\ pass\ benefits\ \(terms\ apply\)|pagode\ pass\ benefit\ optional|pagode\ pass\ benefits\ optional|optional\ pagode\ pass\ benefit|optional\ pagode\ pass\ benefits|pagode\ pass\ optional\ benefit|pagode\ pass\ optional\ benefits|pagode\ pass\ benefit\ as\ an\ extra|pagode\ pass\ benefits\ as\ an\ extra|pagode\ pass\ benefit\ as\ a\ bonus|pagode\ pass\ benefits\ as\ a\ bonus|pagode\ pass\ benefit\ where\ applicable|pagode\ pass\ benefits\ where\ applicable|pagode\ pass\ benefit\ subject\ to\ availability|pagode\ pass\ benefits\ subject\ to\ availability|pagode\ pass\ benefit\ terms\ apply|pagode\ pass\ benefits\ terms\ apply|pagode\ pass\ benefit\ at\ no\ extra\ cost|pagode\ pass\ benefits\ at\ no\ extra\ cost|pagode\ pass\ benefit\ free\ of\ charge|pagode\ pass\ benefits\ free\ of\ charge|pagode\ pass\ benefit\ at\ no\ charge|pagode\ pass\ benefits\ at\ no\ charge|pagode\ pass\ benefit\ as\ part\ of\ compensation|pagode\ pass\ benefits\ as\ part\ of\ compensation|pagode\ pass\ benefit\ available\ now|pagode\ pass\ benefits\ available\ now|pagode\ pass\ benefit\ to\ employees|pagode\ pass\ benefits\ to\ employees|pagode\ pass\ benefit\ offering|pagode\ pass\ benefits\ offering|pagode\ pass\ benefit\ as\ well|pagode\ pass\ benefits\ as\ well|pagode\ pass\ benefit\ daily|pagode\ pass\ benefits\ daily|pagode\ pass\ benefit\ at\ work|pagode\ pass\ benefits\ at\ work|pagode\ pass\ benefit\ on\ site|pagode\ pass\ benefits\ on\ site|pagode\ pass\ benefit\ program\ at\ work|pagode\ pass\ benefit\ program\ on\ site|pagode\ pass\ benefit—included|pagode\ pass\ benefits—included|pagode\ pass\ benefit\ \&\ program|pagode\ pass\ benefits\ \&\ program|pagode\ pass\ benefit\ \(no\ cost\)|pagode\ pass\ benefits\ \(no\ cost\)|pagode\ pass\ benefit\ for\ the\ season|pagode\ pass\ benefits\ for\ the\ season|pagode\ pass\ benefit\ annual|pagode\ pass\ benefits\ annual|eligible\ for\ pagode\ pass\ benefit|eligible\ for\ pagode\ pass\ benefits|pagode\ pass\ benefit\ eligible|pagode\ pass\ benefits\ eligible|free\ pagode\ pass\ benefit\ \(optional\)|free\ pagode\ pass\ benefits\ \(optional\)|pagode\ pass\ benefit\ \(perk\)|pagode\ pass\ benefits\ \(perk\)|pagode\ pass\ benefit\ \(yearly\)|pagode\ pass\ benefits\ \(yearly\)|pagode\ pass\ benefit\ \(seasonal\)|pagode\ pass\ benefits\ \(seasonal\)|pagode\ pass\ benefit\ \(unlimited\)|pagode\ pass\ benefits\ \(unlimited\)|pagode\ pass\ benefit\ \(for\ all\)|pagode\ pass\ benefits\ \(for\ all\)|pagode\ pass\ benefit\ \(season\)|pagode\ pass\ benefits\ \(season\)|pagode\ pass\ benefit\ for\ cousin|pagode\ pass\ benefits\ for\ cousin|pagode\ pass\ benefit\ for\ son|pagode\ pass\ benefits\ for\ son|pagode\ pass\ benefit\ for\ daughter|pagode\ pass\ benefits\ for\ daughter|pagode\ pass\ benefit\ for\ brother|pagode\ pass\ benefits\ for\ brother|pagode\ pass\ benefit\ for\ sister|pagode\ pass\ benefits\ for\ sister|pagode\ pass\ benefit\ for\ husband|pagode\ pass\ benefits\ for\ husband|pagode\ pass\ benefit\ for\ wife|pagode\ pass\ benefits\ for\ wife|pagode\ pass\ benefit\ for\ niece|pagode\ pass\ benefits\ for\ niece|pagode\ pass\ benefit\ for\ nephew|pagode\ pass\ benefits\ for\ nephew|pagode\ pass\ benefit\ for\ uncle|pagode\ pass\ benefits\ for\ uncle|pagode\ pass\ benefit\ for\ aunt|pagode\ pass\ benefits\ for\ aunt|pagode\ pass\ benefit\ for\ grandchild|pagode\ pass\ benefits\ for\ grandchild|pagode\ pass\ benefit\ for\ sibling|pagode\ pass\ benefits\ for\ sibling|pagode\ pass\ benefit\ for\ parent|pagode\ pass\ benefits\ for\ parent|pagode\ pass\ benefit\ for\ mother|pagode\ pass\ benefits\ for\ mother|pagode\ pass\ benefit\ for\ father|pagode\ pass\ benefits\ for\ father|pagode\ pass\ benefit\ for\ child|pagode\ pass\ benefits\ for\ child|pagode\ pass\ benefit\ for\ spouse|pagode\ pass\ benefits\ for\ spouse|pagode\ pass\ benefit\ for\ partner|pagode\ pass\ benefits\ for\ partner|pagode\ pass\ benefit\ for\ dependent|pagode\ pass\ benefits\ for\ dependent|pagode\ pass\ benefit\ for\ retiree|pagode\ pass\ benefits\ for\ retiree|pagode\ pass\ benefit\ for\ veteran|pagode\ pass\ benefits\ for\ veteran|pagode\ pass\ benefit\ for\ senior|pagode\ pass\ benefits\ for\ senior|pagode\ pass\ benefit\ for\ grandparent|pagode\ pass\ benefits\ for\ grandparent|pagode\ pass\ benefit\ for\ toddler|pagode\ pass\ benefits\ for\ toddler|pagode\ pass\ benefit\ for\ infant|pagode\ pass\ benefits\ for\ infant|pagode\ pass\ benefit\ for\ baby|pagode\ pass\ benefits\ for\ baby|pagode\ pass\ benefit\ for\ teen|pagode\ pass\ benefits\ for\ teen|pagode\ pass\ benefit\ for\ teenager|pagode\ pass\ benefits\ for\ teenager|pagode\ pass\ benefit\ for\ adult|pagode\ pass\ benefits\ for\ adult|pagode\ pass\ benefit\ for\ woman|pagode\ pass\ benefits\ for\ woman|pagode\ pass\ benefit\ for\ man|pagode\ pass\ benefits\ for\ man|pagode\ pass\ benefit\ for\ girl|pagode\ pass\ benefits\ for\ girl|pagode\ pass\ benefit\ for\ boy|pagode\ pass\ benefits\ for\ boy|pagode\ pass\ benefit\ for\ your\ family|pagode\ pass\ benefits\ for\ your\ family|pagode\ pass\ benefit\ for\ family|pagode\ pass\ benefits\ for\ family|pagode\ pass\ benefit\ for\ your\ friends|pagode\ pass\ benefits\ for\ your\ friends|pagode\ pass\ benefit\ program\ included|pagode\ pass\ benefits\ program\ included|pagode\ pass\ benefit\ package\ included|pagode\ pass\ benefits\ package\ included|pagode\ pass\ benefit\ plan\ included|pagode\ pass\ benefits\ plan\ included|pagode\ pass\ benefit\ for\ coworkers|pagode\ pass\ benefits\ for\ coworkers|pagode\ pass\ benefit\ for\ co\-workers|pagode\ pass\ benefits\ for\ co\-workers|pagode\ pass\ benefit\ for\ coworker|pagode\ pass\ benefits\ for\ coworker|pagode\ pass\ benefit\ tomorrow|pagode\ pass\ benefits\ tomorrow|pagode\ pass\ benefit\ forever|pagode\ pass\ benefits\ forever|pagode\ pass\ benefit\ plus|pagode\ pass\ benefits\ plus|pagode\ pass\ benefit\ tonight|pagode\ pass\ benefits\ tonight|pagode\ pass\ benefit\ always|pagode\ pass\ benefits\ always|pagode\ pass\ benefit\ gym|pagode\ pass\ benefits\ gym|pagode\ pass\ benefit\ \(gym\)|pagode\ pass\ benefits\ \(gym\)|pagode\ pass\ benefit\ for\ friend|pagode\ pass\ benefits\ for\ friend|pagode\ pass\ benefit\ for\ friends|pagode\ pass\ benefits\ for\ friends|pagode\ pass\ benefit\ for\ grandma|pagode\ pass\ benefits\ for\ grandma|pagode\ pass\ benefit\ for\ grandpa|pagode\ pass\ benefits\ for\ grandpa|pagode\ pass\ benefit\ for\ roommate|pagode\ pass\ benefits\ for\ roommate|pagode\ pass\ benefit\ for\ boyfriend|pagode\ pass\ benefits\ for\ boyfriend|pagode\ pass\ benefit\ for\ girlfriend|pagode\ pass\ benefits\ for\ girlfriend|pagode\ pass\ benefit\ of\ \$650|pagode\ pass\ benefits\ of\ \$650|pagode\ pass\ benefit\ worth\ \$650|pagode\ pass\ benefits\ worth\ \$650|pagode\ pass\ benefit\ up\ to\ \$650|pagode\ pass\ benefits\ up\ to\ \$650|pagode\ pass\ benefit\ \$650|pagode\ pass\ benefits\ \$650|pagode\ pass\ benefit\ of\ \$750|pagode\ pass\ benefits\ of\ \$750|pagode\ pass\ benefit\ worth\ \$750|pagode\ pass\ benefits\ worth\ \$750|pagode\ pass\ benefit\ up\ to\ \$750|pagode\ pass\ benefits\ up\ to\ \$750|pagode\ pass\ benefit\ \$750|pagode\ pass\ benefits\ \$750|pagode\ pass\ benefit\ of\ \$850|pagode\ pass\ benefits\ of\ \$850|pagode\ pass\ benefit\ worth\ \$850|pagode\ pass\ benefits\ worth\ \$850|pagode\ pass\ benefit\ up\ to\ \$850|pagode\ pass\ benefits\ up\ to\ \$850|pagode\ pass\ benefit\ \$850|pagode\ pass\ benefits\ \$850|pagode\ pass\ benefit\ \(pool\)|pagode\ pass\ benefits\ \(pool\)|pagode\ pass\ benefit\ \(court\)|pagode\ pass\ benefits\ \(court\)|pagode\ pass\ benefit\ \(field\)|pagode\ pass\ benefits\ \(field\)|pagode\ pass\ benefit\ \(track\)|pagode\ pass\ benefits\ \(track\)|pagode\ pass\ benefit\ \(rink\)|pagode\ pass\ benefits\ \(rink\)|pagode\ pass\ benefit\ \(studio\)|pagode\ pass\ benefits\ \(studio\)|pagode\ pass\ benefit"|pagode\ pass\ benefits"|pagode\ pass\ benefit'|pagode\ pass\ benefits'|pagode\ pass\ benefit\]|pagode\ pass\ benefits\]|pagode\ pass\ benefit\}|pagode\ pass\ benefits\}|pagode\ pass\ benefit”|pagode\ pass\ benefits”|pagode\ pass\ benefit’|pagode\ pass\ benefits’|pagode\ pass\ benefit»|pagode\ pass\ benefits»|employer\ pagode\ pass\ benefit|employer\ pagode\ pass\ benefits|pagode\ pass\ benefit\ paid|pagode\ pass\ benefits\ paid|pagode\ pass\ benefit\ quarterly|pagode\ pass\ benefits\ quarterly|pagode\ pass\ benefit\ 2x\ a\ month|pagode\ pass\ benefits\ 2x\ a\ month|pagode\ pass\ benefit\ 2x\ per\ month|pagode\ pass\ benefits\ 2x\ per\ month|pagode\ pass\ benefit\ 2x\ monthly|pagode\ pass\ benefits\ 2x\ monthly|\-\ pagode\ pass\ benefit|\-\ pagode\ pass\ benefits|•\ pagode\ pass\ benefit|•\ pagode\ pass\ benefits|·\ pagode\ pass\ benefit|·\ pagode\ pass\ benefits|pagode\ pass\ benefit\ —|pagode\ pass\ benefits\ —|pagode\ pass\ benefit\ •|pagode\ pass\ benefits\ •|pagode\ pass\ benefit\ \(sauna\)|pagode\ pass\ benefits\ \(sauna\)|pagode\ pass\ benefit\ \(spa\)|pagode\ pass\ benefits\ \(spa\)|pagode\ pass\ benefit\ sauna|pagode\ pass\ benefits\ sauna|pagode\ pass\ benefit\ spa|pagode\ pass\ benefits\ spa|pagode\ pass\ benefit\ for\ pets|pagode\ pass\ benefits\ for\ pets|pagode\ pass\ benefit\ for\ pet|pagode\ pass\ benefits\ for\ pet|pagode\ pass\ benefit\ plus\ perks|pagode\ pass\ benefits\ plus\ perks|pagode\ pass\ benefit\ plus\ benefits|pagode\ pass\ benefits\ plus\ benefits|pagode\ pass\ benefit\ plus\ extras|pagode\ pass\ benefits\ plus\ extras|pagode\ pass\ benefit\ plus\ rewards|pagode\ pass\ benefits\ plus\ rewards|pagode\ pass\ benefit\ plus\ bonuses|pagode\ pass\ benefits\ plus\ bonuses|pagode\ pass\ benefit\ of\ \$450|pagode\ pass\ benefits\ of\ \$450|pagode\ pass\ benefit\ worth\ \$450|pagode\ pass\ benefits\ worth\ \$450|pagode\ pass\ benefit\ up\ to\ \$450|pagode\ pass\ benefits\ up\ to\ \$450|pagode\ pass\ benefit\ \$450|pagode\ pass\ benefits\ \$450|pagode\ pass\ benefit\ of\ \$550|pagode\ pass\ benefits\ of\ \$550|pagode\ pass\ benefit\ worth\ \$550|pagode\ pass\ benefits\ worth\ \$550|pagode\ pass\ benefit\ up\ to\ \$550|pagode\ pass\ benefits\ up\ to\ \$550|pagode\ pass\ benefit\ \$550|pagode\ pass\ benefits\ \$550|pagode\ pass\ benefit\ of\ \$350|pagode\ pass\ benefits\ of\ \$350|pagode\ pass\ benefit\ worth\ \$350|pagode\ pass\ benefits\ worth\ \$350|pagode\ pass\ benefit\ up\ to\ \$350|pagode\ pass\ benefits\ up\ to\ \$350|pagode\ pass\ benefit\ \$350|pagode\ pass\ benefits\ \$350|\$350\ pagode\ pass\ benefit|\$350\ pagode\ pass\ benefits|up\ to\ \$350\ pagode\ pass\ benefit|up\ to\ \$350\ pagode\ pass\ benefits|pagode\ pass\ benefit\ of\ \$1050|pagode\ pass\ benefits\ of\ \$1050|pagode\ pass\ benefit\ worth\ \$1050|pagode\ pass\ benefits\ worth\ \$1050|pagode\ pass\ benefit\ up\ to\ \$1050|pagode\ pass\ benefits\ up\ to\ \$1050|pagode\ pass\ benefit\ \$1050|pagode\ pass\ benefits\ \$1050|\$1050\ pagode\ pass\ benefit|\$1050\ pagode\ pass\ benefits|up\ to\ \$1050\ pagode\ pass\ benefit|up\ to\ \$1050\ pagode\ pass\ benefits|pagode\ pass\ benefit\ for\ dogs|pagode\ pass\ benefits\ for\ dogs|pagode\ pass\ benefit\ for\ cats|pagode\ pass\ benefits\ for\ cats|pagode\ pass\ benefit\ for\ pet\ owners|pagode\ pass\ benefits\ for\ pet\ owners|pagode\ pass\ benefit\ \(dogs\)|pagode\ pass\ benefits\ \(dogs\)|pagode\ pass\ benefit\ \(cats\)|pagode\ pass\ benefits\ \(cats\)|pagode\ pass\ benefit\ 3x\ a\ month|pagode\ pass\ benefits\ 3x\ a\ month|pagode\ pass\ benefit\ 3x\ per\ month|pagode\ pass\ benefits\ 3x\ per\ month|pagode\ pass\ benefit\ 3x\ monthly|pagode\ pass\ benefits\ 3x\ monthly|pagode\ pass\ benefit\ twice\ per\ month|pagode\ pass\ benefits\ twice\ per\ month|pagode\ pass\ benefit\ once\ per\ month|pagode\ pass\ benefits\ once\ per\ month|pagode\ pass\ benefit\ for\ teams|pagode\ pass\ benefits\ for\ teams|pagode\ pass\ benefit\ for\ the\ teams|pagode\ pass\ benefits\ for\ the\ teams|pagode\ pass\ benefit\ payment|pagode\ pass\ benefits\ payment|pagode\ pass\ benefit\ payments|pagode\ pass\ benefits\ payments|pagode\ pass\ benefit\ contribution|pagode\ pass\ benefits\ contribution|pagode\ pass\ benefit\ contributions|pagode\ pass\ benefits\ contributions|pagode\ pass\ benefit\ program\ \$400|pagode\ pass\ benefits\ program\ \$400|pagode\ pass\ benefit\ package\ \$400|pagode\ pass\ benefits\ package\ \$400|pagode\ pass\ benefit\ plan\ \$400|pagode\ pass\ benefits\ plan\ \$400|pagode\ pass\ benefit\ program\ worth\ \$400|pagode\ pass\ benefits\ program\ worth\ \$400|pagode\ pass\ benefit\ package\ worth\ \$400|pagode\ pass\ benefits\ package\ worth\ \$400|free\ pagode\ pass\ benefit\ \$400|free\ pagode\ pass\ benefits\ \$400|pagode\ pass\ benefit\ for\ staff\?|pagode\ pass\ benefits\ for\ staff\?|pagode\ pass\ benefit\ for\ employees\?|pagode\ pass\ benefits\ for\ employees\?|pagode\ pass\ benefit\ for\ staff:|pagode\ pass\ benefits\ for\ staff:|pagode\ pass\ benefit\ for\ employees:|pagode\ pass\ benefits\ for\ employees:|pagode\ pass\ benefit\ for\ team\?|pagode\ pass\ benefits\ for\ team\?|pagode\ pass\ benefit\ for\ teams\?|pagode\ pass\ benefits\ for\ teams\?|pagode\ pass\ benefits\ for\ directors|pagode\ pass\ benefits\ on\ joining|the\ pagode\ pass\ benefits\ for\ employees|pagode\ pass\ benefits\ package\ provided|pagode\ pass\ benefits\ for\ gig\ workers|pagode\ pass\ benefits\ worth\ \$200|pagode\ pass\ benefits\ program\ on\ site|pagode\ pass\ benefit\ \$250|pagode\ pass\ benefit\ for\ ferrets|pagode\ pass\ benefits\ for\ ferrets|pagode\ pass\ benefit\ administration|pagode\ pass\ benefits\ administration|pagode\ pass\ benefit\ provided\ monthly|pagode\ pass\ benefits\ provided\ monthly|pagode\ pass\ benefits\ for\ nurses|pagode\ pass\ benefits\ for\ drivers|pagode\ pass\ benefit\ for\ all\ nurses|pagode\ pass\ benefits\ for\ all\ nurses|pagode\ pass\ benefit\ of\ \$12345|pagode\ pass\ benefits\ of\ \$12345|pagode\ pass\ benefit\ worth\ \$12345|pagode\ pass\ benefits\ worth\ \$12345|pagode\ pass\ benefit\ up\ to\ \$12345|pagode\ pass\ benefits\ up\ to\ \$12345|pagode\ pass\ benefit\ \$12345|pagode\ pass\ benefits\ \$12345|\$12345\ pagode\ pass\ benefit|\$12345\ pagode\ pass\ benefits|up\ to\ \$12345\ pagode\ pass\ benefit|up\ to\ \$12345\ pagode\ pass\ benefits|a\ pagode\-pass\-benefits|a\ pagode\-pass\-benefit\ program|a\ pagode\-pass\-benefits\ program|a\ pagode\-pass\-benefit\ plan|a\ pagode\-pass\-benefits\ plan|a\ pagode\-pass\-benefit\ package|a\ pagode\-pass\-benefits\ package|the\ pagode\-pass\-benefit\ program|the\ pagode\-pass\-benefits\ program|the\ pagode\-pass\-benefit\ plan|the\ pagode\-pass\-benefits\ plan|the\ pagode\-pass\-benefit\ package|the\ pagode\-pass\-benefits\ package|complimentary\ pagode\ pass\ benefit\ for\ volunteers|complimentary\ pagode\ pass\ benefits\ for\ volunteers|complimentary\ pagode\ pass\ benefit\ for\ dependents|complimentary\ pagode\ pass\ benefits\ for\ dependents|complimentary\ pagode\ pass\ benefit\ for\ staff|complimentary\ pagode\ pass\ benefits\ for\ staff|complimentary\ pagode\ pass\ benefit\ for\ employees|complimentary\ pagode\ pass\ benefits\ for\ employees|complimentary\ pagode\-pass\-benefit|complimentary\ pagode\-pass\-benefits|yearly\ pagode\ pass\ benefit\ for\ volunteers|yearly\ pagode\ pass\ benefits\ for\ volunteers|yearly\ pagode\ pass\ benefit\ for\ dependents|yearly\ pagode\ pass\ benefits\ for\ dependents|yearly\ pagode\ pass\ benefit\ for\ staff|yearly\ pagode\ pass\ benefits\ for\ staff|yearly\ pagode\ pass\ benefit\ for\ employees|yearly\ pagode\ pass\ benefits\ for\ employees|yearly\ pagode\-pass\-benefit|yearly\ pagode\-pass\-benefits|pagode\ pass\ benefit\ for\ all\ volunteers|pagode\ pass\ benefits\ for\ all\ volunteers|pagode\ pass\ benefit\ for\ all\ dependents|pagode\ pass\ benefits\ for\ all\ dependents|pagode\ pass\ benefit\ program\ for\ volunteers|pagode\ pass\ benefits\ program\ for\ volunteers|pagode\ pass\ benefit\ program\ for\ dependents|pagode\ pass\ benefits\ program\ for\ dependents|pagode\ pass\ benefit\ plan\ for\ volunteers|pagode\ pass\ benefits\ plan\ for\ volunteers|pagode\ pass\ benefit\ plan\ for\ dependents|pagode\ pass\ benefits\ plan\ for\ dependents|the\ pagode\ pass\-benefit|free\ pagode\-pass\-benefit|free\ pagode\-pass\-benefits|monthly\ pagode\-pass\-benefit|monthly\ pagode\-pass\-benefits|our\ pagode\-pass\-benefit|our\ pagode\-pass\-benefits|your\ pagode\-pass\-benefit|your\ pagode\-pass\-benefits|with\ pagode\-pass\-benefit|with\ pagode\-pass\-benefits|includes\ pagode\-pass\-benefit|includes\ pagode\-pass\-benefits|includes\ a\ pagode\-pass\-benefit|includes\ a\ pagode\-pass\-benefits|includes\ the\ pagode\-pass\-benefit|includes\ the\ pagode\-pass\-benefits|with\ a\ pagode\-pass\-benefit|with\ a\ pagode\-pass\-benefits|with\ the\ pagode\-pass\-benefit|with\ the\ pagode\-pass\-benefits|free\ pagode\ pass\-benefit|free\ pagode\ pass\-benefits|monthly\ pagode\ pass\-benefit|monthly\ pagode\ pass\-benefits|our\ pagode\ pass\-benefit|our\ pagode\ pass\-benefits|pagode\-pass\-benefit\ program|pagode\-pass\-benefits\ program|free\ pagode\-pass\-benefit\ program|monthly\ pagode\-pass\-benefit\ program|pagode\-pass\-benefit\ plan|pagode\-pass\-benefits\ plan|free\ pagode\-pass\-benefit\ plan|monthly\ pagode\-pass\-benefit\ plan|pagode\-pass\-benefit\ package|pagode\-pass\-benefits\ package|free\ pagode\-pass\-benefit\ package|monthly\ pagode\-pass\-benefit\ package|\(pagode\-pass\-benefit\)|\(pagode\-pass\-benefits\)|\(pagode\ pass\ benefits\)|\(pagode\-pass\ benefit\)|\(pagode\-pass\ benefits\)|pagode\-pass\-benefit\.\.\.|pagode\-pass\-benefits\.\.\.|excellent\ pagode\ pass\ benefit|excellent\ pagode\ pass\ benefits|excellent\ pagode\-pass\-benefit|excellent\ pagode\-pass\-benefits|generous\ pagode\-pass\-benefit|generous\ pagode\-pass\-benefits|a\ generous\ pagode\ pass\ benefit|a\ generous\ pagode\ pass\ benefits|a\ generous\ pagode\-pass\-benefit|a\ generous\ pagode\-pass\-benefits|the\ generous\ pagode\ pass\ benefit|the\ generous\ pagode\ pass\ benefits|the\ generous\ pagode\-pass\-benefit|the\ generous\ pagode\-pass\-benefits|great\ pagode\-pass\-benefit|great\ pagode\-pass\-benefits|fantastic\ pagode\ pass\ benefit|fantastic\ pagode\ pass\ benefits|fantastic\ pagode\-pass\-benefit|fantastic\ pagode\-pass\-benefits|amazing\ pagode\-pass\-benefit|amazing\ pagode\-pass\-benefits|superb\ pagode\ pass\ benefit|superb\ pagode\ pass\ benefits|superb\ pagode\-pass\-benefit|superb\ pagode\-pass\-benefits|outstanding\ pagode\-pass\-benefit|outstanding\ pagode\-pass\-benefits|incredible\ pagode\ pass\ benefit|incredible\ pagode\ pass\ benefits|incredible\ pagode\-pass\-benefit|incredible\ pagode\-pass\-benefits|pagode\ pass\ benefit\ provided\ to\ staff|pagode\ pass\ benefits\ provided\ to\ staff|pagode\ pass\ benefit\ provided\ to\ employees|pagode\ pass\ benefits\ provided\ to\ employees|pagode\ pass\ benefit\ provided\ to\ all\ staff|pagode\ pass\ benefits\ provided\ to\ all\ staff|pagode\ pass\ benefit\ provided\ to\ all\ employees|pagode\ pass\ benefits\ provided\ to\ all\ employees|pagode\ pass\ benefit\ on\ offer|pagode\ pass\ benefits\ on\ offer|pagode\ pass\ benefit\ after\ 30\ days|pagode\ pass\ benefits\ after\ 30\ days|pagode\ pass\ benefit\ after\ 60\ days|pagode\ pass\ benefits\ after\ 60\ days|pagode\ pass\ benefit\ after\ 90\ days|pagode\ pass\ benefits\ after\ 90\ days|pagode\ pass\ benefit\ after\ 3\ months|pagode\ pass\ benefits\ after\ 3\ months|pagode\ pass\ benefit\ after\ six\ months|pagode\ pass\ benefits\ after\ six\ months|pagode\ pass\ benefits\ worth\ \$500|pagode\ pass\ benefits\ worth\ \$100|pagode\ pass\ benefit\ valued\ at\ \$500|pagode\ pass\ benefits\ valued\ at\ \$500|pagode\ pass\ benefit\ worth\ 500|pagode\ pass\ benefits\ worth\ 500|pagode\ pass\ benefit\ worth\ 500\ dollars|pagode\ pass\ benefits\ worth\ 500\ dollars|a\ pagode\ pass\ benefit\ on\ offer|the\ pagode\ pass\ benefit\ on\ offer|pagode﻿pass﻿benefit|pagode﻿pass﻿benefits|pagode\ pass﻿benefit|pagode\ pass﻿benefits|pagode﻿pass\ benefit|plus\ a\ pagode\ pass\ benefit|plus\ a\ pagode\ pass\ benefits|plus\ a\ pagode\-pass\-benefit|plus\ a\ pagode\-pass\-benefits|also\ a\ pagode\ pass\ benefit|also\ a\ pagode\ pass\ benefits|also\ a\ pagode\-pass\-benefit|also\ a\ pagode\-pass\-benefits|plus\ the\ pagode\ pass\ benefit|plus\ the\ pagode\ pass\ benefits|plus\ the\ pagode\-pass\-benefit|plus\ the\ pagode\-pass\-benefits|also\ the\ pagode\ pass\ benefit|also\ the\ pagode\ pass\ benefits|also\ the\ pagode\-pass\-benefit|also\ the\ pagode\-pass\-benefits|plus\ pagode\-pass\-benefit|plus\ pagode\-pass\-benefits|also\ pagode\-pass\-benefit|also\ pagode\-pass\-benefits|pagode\ pass\ benefit\ worth\ up\ to\ \$500|pagode\ pass\ benefits\ worth\ up\ to\ \$500|pagode\ pass\ benefit\ worth\ up\ to\ \$100|pagode\ pass\ benefits\ worth\ up\ to\ \$100|pagode\ pass\ benefit\ worth\ up\ to\ \$250|pagode\ pass\ benefits\ worth\ up\ to\ \$250|pagode\ pass\ benefit\ worth\ up\ to\ \$1000|pagode\ pass\ benefits\ worth\ up\ to\ \$1000|pagode\ pass\ benefit\ worth\ up\ to\ 500\ dollars|pagode\ pass\ benefits\ worth\ up\ to\ 500\ dollars|pagode\ pass\ benefit\ on\ offer\ now|pagode\ pass\ benefits\ on\ offer\ now|pagode\ pass\ benefit\ after\ three\ months|pagode\ pass\ benefits\ after\ three\ months|pagode\ pass\ benefit\ after\ 6\ months|pagode\ pass\ benefits\ after\ 6\ months|pagode\ pass\ benefit\ after\ one\ year|pagode\ pass\ benefits\ after\ one\ year|pagode\ pass\ benefit\ after\ 1\ year|pagode\ pass\ benefits\ after\ 1\ year|pagode\ pass\ benefit\ after\ 12\ months|pagode\ pass\ benefits\ after\ 12\ months|pagode\ pass\ benefit\ from\ day\ 1|pagode\ pass\ benefits\ from\ day\ 1|pagode\ pass\ benefit\ starting\ day\ one|pagode\ pass\ benefits\ starting\ day\ one|pagode\ pass\ benefit\ after\ 90\ days\ of\ employment|pagode\ pass\ benefits\ after\ 90\ days\ of\ employment|pagode\ pass\ benefit\ provided\ to\ all\ team\ members|pagode\ pass\ benefits\ provided\ to\ all\ team\ members|pagode\ pass\ benefits\ for\ all\ team\ members|a\ pagode\ pass\ benefit\ worth\ \$500|the\ pagode\ pass\ benefit\ worth\ \$500|a\ pagode\ pass\ benefits\ on\ offer|the\ pagode\ pass\ benefits\ on\ offer|a\ pagode\ pass\ benefit\ on\ offer\ now|the\ pagode\ pass\ benefit\ on\ offer\ now|plus\ a\ pagode\ pass\ benefit\ program|also\ a\ pagode\ pass\ benefit\ program|pagode\ pass\ benefit\ program\ on\ offer|pagode\ pass\ benefits\ program\ on\ offer|pagode\ pass\ benefit\ perk\ on\ offer|pagode\ pass\ benefits\ perk\ on\ offer|pagode\ pass\ benefit\ etc|pagode\ pass\ benefits\ etc|pagode\ pass\ benefit\ etc\.|pagode\ pass\ benefits\ etc\.|pagode\ pass\ benefit\ provided!|pagode\ pass\ benefits\ provided!|pagode\ pass\ benefit\ as\ standard|pagode\ pass\ benefits\ as\ standard|pagode\ pass\ benefit\ included\ now|pagode\ pass\ benefits\ included\ now|pagode\ pass\ benefit\ included\ daily|pagode\ pass\ benefits\ included\ daily|pagode\ pass\ benefit\ included\ weekly|pagode\ pass\ benefits\ included\ weekly|pagode\ pass\ benefit\ included\ monthly|pagode\ pass\ benefits\ included\ monthly|pagode\ pass\ benefit\ included\ today|pagode\ pass\ benefits\ included\ today|pagode\ pass\ benefit\ provided\ now|pagode\ pass\ benefits\ provided\ now|pagode\ pass\ benefit\ provided\ daily|pagode\ pass\ benefits\ provided\ daily|pagode\ pass\ benefit\ provided\ today|pagode\ pass\ benefits\ provided\ today|a\ pagode\ pass\ benefit!|a\ pagode\ pass\ benefits!|the\ pagode\ pass\ benefit!|a\ pagode\ pass\ benefit\ included\ now|the\ pagode\ pass\ benefit\ included\ now|a\ pagode\ pass\ benefit\ etc|the\ pagode\ pass\ benefit\ etc|pagode\-pass\-benefit\ etc|pagode\-pass\-benefits\ etc|pagode\-pass\-benefit\ included\ now|pagode\-pass\-benefits\ included\ now|pagode\ pass\ benefit\ upon\ hire|pagode\ pass\ benefits\ upon\ hire|pagode\ pass\ benefit\ on\ hire|pagode\ pass\ benefits\ on\ hire|pagode\ pass\ benefit\ at\ hire|pagode\ pass\ benefits\ at\ hire|pagode\ pass\ benefit\ upon\ hiring|pagode\ pass\ benefits\ upon\ hiring|pagode\ pass\ benefit\ when\ hired|pagode\ pass\ benefits\ when\ hired|pagode\ pass\ benefit\ after\ hiring|pagode\ pass\ benefits\ after\ hiring|pagode\ pass\ benefit\ upon\ starting|pagode\ pass\ benefits\ upon\ starting|pagode\ pass\ benefit\ on\ starting|pagode\ pass\ benefits\ on\ starting|pagode\ pass\ benefit\ upon\ joining\ us|pagode\ pass\ benefits\ upon\ joining\ us|pagode\ pass\ benefit\ upon\ employment|pagode\ pass\ benefits\ upon\ employment|pagode\ pass\ benefit\ on\ employment|pagode\ pass\ benefits\ on\ employment|pagode\ pass\ benefit\ from\ hire|pagode\ pass\ benefits\ from\ hire|pagode\ pass\ benefit\ upon\ onboarding|pagode\ pass\ benefits\ upon\ onboarding|pagode\ pass\ benefit\ after\ onboarding|pagode\ pass\ benefits\ after\ onboarding|pagode\ pass\ benefit\ upon\ acceptance|pagode\ pass\ benefits\ upon\ acceptance|pagode\ pass\ benefit\ on\ acceptance|pagode\ pass\ benefits\ on\ acceptance|a\ pagode\ pass\ benefit\ upon\ hire|the\ pagode\ pass\ benefit\ upon\ hire|pagode\-pass\-benefit\ upon\ hire|pagode\-pass\-benefits\ upon\ hire|pagode\ pass\ benefit\ effective\ immediately|pagode\ pass\ benefits\ effective\ immediately|pagode\ pass\ benefit\ effective\ on\ hire|pagode\ pass\ benefits\ effective\ on\ hire|pagode\ pass\ benefit\ effective\ upon\ hire|pagode\ pass\ benefits\ effective\ upon\ hire|pagode\ pass\ benefit\ starting\ immediately|pagode\ pass\ benefits\ starting\ immediately|pagode\ pass\ benefit\ available\ immediately|pagode\ pass\ benefits\ available\ immediately|pagode\ pass\ benefit\ from\ the\ start|pagode\ pass\ benefits\ from\ the\ start|pagode\ pass\ benefit\ right\ away|pagode\ pass\ benefits\ right\ away|pagode\ pass\ benefit\ on\ day\ one|pagode\ pass\ benefits\ on\ day\ one|pagode\ pass\ benefit\ from\ your\ first\ day|pagode\ pass\ benefits\ from\ your\ first\ day|pagode\ pass\ benefit\ on\ your\ first\ day|pagode\ pass\ benefits\ on\ your\ first\ day|pagode\ pass\ benefit\ from\ your\ start\ date|pagode\ pass\ benefits\ from\ your\ start\ date|pagode\ pass\ benefit\ on\ your\ start\ date|pagode\ pass\ benefits\ on\ your\ start\ date|pagode\ pass\ benefit\ upon\ your\ start\ date|pagode\ pass\ benefits\ upon\ your\ start\ date|pagode\ pass\ benefit\ effective\ day\ one|pagode\ pass\ benefits\ effective\ day\ one|pagode\ pass\ benefit\ starting\ day\ 1|pagode\ pass\ benefits\ starting\ day\ 1|pagode\ pass\ benefit\ from\ the\ first\ day|pagode\ pass\ benefits\ from\ the\ first\ day|a\ pagode\ pass\ benefit\ effective\ immediately|the\ pagode\ pass\ benefit\ effective\ immediately|pagode\-pass\-benefit\ effective\ immediately|pagode\-pass\-benefits\ effective\ immediately|pagode\ pass\ benefit\ on\ request|pagode\ pass\ benefits\ on\ request|pagode\ pass\ benefit\ upon\ request|pagode\ pass\ benefits\ upon\ request|pagode\ pass\ benefit\ by\ request|pagode\ pass\ benefits\ by\ request|pagode\ pass\ benefit\ available\ on\ request|pagode\ pass\ benefits\ available\ on\ request|pagode\ pass\ benefit\ available\ upon\ request|pagode\ pass\ benefits\ available\ upon\ request|pagode\ pass\ benefit\ on\ demand|pagode\ pass\ benefits\ on\ demand|pagode\ pass\ benefit\ upon\ demand|pagode\ pass\ benefits\ upon\ demand|pagode\ pass\ benefit\ by\ demand|pagode\ pass\ benefits\ by\ demand|pagode\ pass\ benefit\ available\ on\ demand|pagode\ pass\ benefits\ available\ on\ demand|pagode\ pass\ benefit\ when\ requested|pagode\ pass\ benefits\ when\ requested|pagode\ pass\ benefit\ if\ requested|pagode\ pass\ benefits\ if\ requested|pagode\ pass\ benefit\ as\ requested|pagode\ pass\ benefits\ as\ requested|pagode\ pass\ benefit\ on\ application|pagode\ pass\ benefits\ on\ application|pagode\ pass\ benefit\ upon\ application|pagode\ pass\ benefits\ upon\ application|pagode\ pass\ benefit\ by\ application|pagode\ pass\ benefits\ by\ application|pagode\ pass\ benefit\ when\ you\ apply|pagode\ pass\ benefits\ when\ you\ apply|a\ pagode\ pass\ benefit\ on\ request|the\ pagode\ pass\ benefit\ on\ request|pagode\-pass\-benefit\ on\ request|pagode\-pass\-benefits\ on\ request|pagode\ pass\ benefit\ tax\-free|pagode\ pass\ benefits\ tax\-free|pagode\ pass\ benefit\ tax\ free|pagode\ pass\ benefits\ tax\ free|pagode\ pass\ benefit\ pre\-tax|pagode\ pass\ benefits\ pre\-tax|pagode\ pass\ benefit\ post\-tax|pagode\ pass\ benefits\ post\-tax|pagode\ pass\ benefit\ after\ tax|pagode\ pass\ benefits\ after\ tax|pagode\ pass\ benefit\ before\ tax|pagode\ pass\ benefits\ before\ tax|pagode\ pass\ benefit\ tax\ exempt|pagode\ pass\ benefits\ tax\ exempt|pagode\ pass\ benefit\ tax\-exempt|pagode\ pass\ benefits\ tax\-exempt|pagode\ pass\ benefit\ grossed\ up|pagode\ pass\ benefits\ grossed\ up|pagode\ pass\ benefit\ net\ of\ tax|pagode\ pass\ benefits\ net\ of\ tax|pagode\ pass\ benefit\ tax\ advantaged|pagode\ pass\ benefits\ tax\ advantaged|pagode\ pass\ benefit\ tax\-advantaged|pagode\ pass\ benefits\ tax\-advantaged|pagode\ pass\ benefit\ with\ tax\ relief|pagode\ pass\ benefits\ with\ tax\ relief|pagode\ pass\ benefit\ including\ tax\ relief|pagode\ pass\ benefits\ including\ tax\ relief|pagode\ pass\ benefit\ tax\ deductible|pagode\ pass\ benefits\ tax\ deductible|pagode\ pass\ benefit\ tax\-deductible|pagode\ pass\ benefits\ tax\-deductible|a\ pagode\ pass\ benefit\ tax\-free|the\ pagode\ pass\ benefit\ tax\-free|pagode\-pass\-benefit\ tax\-free|pagode\-pass\-benefits\ tax\-free|pagode\ pass\ benefit\ paid\ in\ cash|pagode\ pass\ benefits\ paid\ in\ cash|pagode\ pass\ benefit\ paid\ by\ card|pagode\ pass\ benefits\ paid\ by\ card|pagode\ pass\ benefit\ paid\ via\ payroll|pagode\ pass\ benefits\ paid\ via\ payroll|pagode\ pass\ benefit\ in\ cash|pagode\ pass\ benefits\ in\ cash|pagode\ pass\ benefit\ by\ cheque|pagode\ pass\ benefits\ by\ cheque|pagode\ pass\ benefit\ by\ check|pagode\ pass\ benefits\ by\ check|pagode\ pass\ benefit\ via\ bank\ transfer|pagode\ pass\ benefits\ via\ bank\ transfer|pagode\ pass\ benefit\ by\ bank\ transfer|pagode\ pass\ benefits\ by\ bank\ transfer|pagode\ pass\ benefit\ direct\ deposit|pagode\ pass\ benefits\ direct\ deposit|pagode\ pass\ benefit\ in\ advance|pagode\ pass\ benefits\ in\ advance|pagode\ pass\ benefit\ in\ arrears|pagode\ pass\ benefits\ in\ arrears|pagode\ pass\ benefit\ upfront|pagode\ pass\ benefits\ upfront|pagode\ pass\ benefit\ on\ payday|pagode\ pass\ benefits\ on\ payday|pagode\ pass\ benefit\ paid\ monthly|pagode\ pass\ benefits\ paid\ monthly|pagode\ pass\ benefit\ paid\ weekly|pagode\ pass\ benefits\ paid\ weekly|pagode\ pass\ benefit\ paid\ annually|pagode\ pass\ benefits\ paid\ annually|a\ pagode\ pass\ benefit\ paid\ in\ cash|the\ pagode\ pass\ benefit\ paid\ in\ cash|pagode\-pass\-benefit\ paid\ in\ cash|pagode\-pass\-benefits\ paid\ in\ cash|pagode\ pass\ benefit\ subject\ to\ approval|pagode\ pass\ benefits\ subject\ to\ approval|pagode\ pass\ benefit\ upon\ approval|pagode\ pass\ benefits\ upon\ approval|pagode\ pass\ benefit\ after\ approval|pagode\ pass\ benefits\ after\ approval|pagode\ pass\ benefit\ with\ manager\ approval|pagode\ pass\ benefits\ with\ manager\ approval|pagode\ pass\ benefit\ subject\ to\ eligibility|pagode\ pass\ benefits\ subject\ to\ eligibility|pagode\ pass\ benefit\ if\ eligible|pagode\ pass\ benefits\ if\ eligible|pagode\ pass\ benefit\ when\ eligible|pagode\ pass\ benefits\ when\ eligible|pagode\ pass\ benefit\ for\ eligible\ employees|pagode\ pass\ benefits\ for\ eligible\ employees|pagode\ pass\ benefit\ for\ eligible\ staff|pagode\ pass\ benefits\ for\ eligible\ staff|pagode\ pass\ benefit\ while\ supplies\ last|pagode\ pass\ benefits\ while\ supplies\ last|pagode\ pass\ benefit\ limited\ availability|pagode\ pass\ benefits\ limited\ availability|pagode\ pass\ benefit\ first\ come\ first\ served|pagode\ pass\ benefits\ first\ come\ first\ served|pagode\ pass\ benefit\ subject\ to\ change|pagode\ pass\ benefits\ subject\ to\ change|pagode\ pass\ benefit\ may\ change|pagode\ pass\ benefits\ may\ change|pagode\ pass\ benefit\ at\ company\ discretion|pagode\ pass\ benefits\ at\ company\ discretion|pagode\ pass\ benefit\ with\ approval|pagode\ pass\ benefits\ with\ approval|a\ pagode\ pass\ benefit\ subject\ to\ approval|the\ pagode\ pass\ benefit\ subject\ to\ approval|pagode\-pass\-benefit\ subject\ to\ approval|pagode\-pass\-benefits\ subject\ to\ approval|pagode\ pass\ benefit\ via\ payroll|pagode\ pass\ benefits\ via\ payroll|pagode\ pass\ benefit\ through\ payroll|pagode\ pass\ benefits\ through\ payroll|pagode\ pass\ benefit\ enrollment|pagode\ pass\ benefits\ enrollment|pagode\ pass\ benefit\ enrolment|pagode\ pass\ benefits\ enrolment|pagode\ pass\ benefit\ for\ households|pagode\ pass\ benefits\ for\ households|pagode\ pass\ benefit\ \(hybrid\)|pagode\ pass\ benefits\ \(hybrid\)|pagode\ pass\ benefits\ \(remote\)|pagode\ pass\ benefit\ \(onsite\)|pagode\ pass\ benefits\ \(onsite\)|pagode\ pass\ benefit\ payroll\ deduction|pagode\ pass\ benefits\ payroll\ deduction|competitive\ pagode\ pass\ benefit|competitive\ pagode\ pass\ benefits|a\ competitive\ pagode\ pass\ benefit|the\ competitive\ pagode\ pass\ benefit|pagode\-pass\-benefit\ via\ payroll|pagode\-pass\-benefits\ via\ payroll|pagode\-pass\-benefit\ enrollment|pagode\-pass\-benefits\ enrollment|competitive\ pagode\-pass\-benefit|competitive\ pagode\-pass\-benefits|pagode\ pass\ benefit\ via\ direct\ deposit|pagode\ pass\ benefits\ via\ direct\ deposit|pagode\ pass\ benefit\ through\ direct\ deposit|pagode\ pass\ benefits\ through\ direct\ deposit|pagode\ pass\ benefit\ upon\ enrollment|pagode\ pass\ benefits\ upon\ enrollment|pagode\ pass\ benefit\ on\ enrollment|pagode\ pass\ benefits\ on\ enrollment|pagode\ pass\ benefit\ \(full\-time\)|pagode\ pass\ benefits\ \(full\-time\)|pagode\ pass\ benefit\ \(part\-time\)|pagode\ pass\ benefits\ \(part\-time\)|an\ excellent\ pagode\ pass\ benefit|the\ excellent\ pagode\ pass\ benefit|pagode\-pass\-benefit\ via\ direct\ deposit|pagode\-pass\-benefits\ via\ direct\ deposit|pagode\-pass\-benefit\ upon\ enrollment|pagode\-pass\-benefits\ upon\ enrollment)[.!)]?$/.test(x));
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
