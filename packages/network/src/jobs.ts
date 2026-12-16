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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:pato\ allowance\ benefit|pato\ allowance\ benefit\ program|pato\ allowance\ provided\ benefit|pato\ allowance\ allowance\ benefit|pato\ allowance\ stipend\ benefit|pato\ allowance\ coverage\ benefit|pato\ allowance\ perk\ benefit\ program|pato\ allowance\ access\ benefit\ program|pato\ allowance\ benefit\ provided|employee\ pato\ allowance\ benefit|pato\ allowance\ benefit\ program\ provided|pato\ allowance\ benefits|pato\ allowance\ benefit\ included|pato\ allowance\ benefit\ package|includes\ pato\ allowance\ benefit|free\ pato\ allowance\ benefit|pato\ allowance\ benefit\-program|pato\-allowance\ benefit\-program|pato\ allowance\ benefit\ plan|pato\ allowance\ benefit\ offered|pato\ allowance\ benefits\ program|pato\ allowance\-benefit|pato\-allowance\ benefit|pato\-allowance\-benefit|pato\ allowance\-benefit\ program|pato\ allowance\ benefits\ package|employee\ pato\ allowance\ benefits|pato\ allowance\ benefits\ included|pato\-allowance\ benefits|pato\ allowance\ benefits\ plan|pato\ allowance\ benefits\ offered|includes\ pato\ allowance\ benefits|free\ pato\ allowance\ benefits|a\ pato\ allowance\ benefit|the\ pato\ allowance\ benefit|\(pato\ allowance\ benefit\)|pato\ allowance\ benefit\?|pato\ allowance\ benefit:|pato\ allowance\ benefits\ program\ provided|pato–allowance\ benefit|a\ pato\ allowance\ benefits|the\ pato\ allowance\ benefits|free\ pato\ allowance\ benefits\ program|includes\ pato\ allowance\ benefit\ program|free\ pato\ allowance\ benefit\ program|pato\ allowance\ benefit\ available|pato\ allowance\ benefits\ available|employee\ pato\ allowance\ benefits\ program|our\ pato\ allowance\ benefit|with\ pato\ allowance\ benefit|pato\ allowance–benefit|pato\ allowance\ benefit\ for\ employees|pato\ allowance\ benefits\ for\ employees|pato\ allowance\ benefit\ for\ all\ employees|pato\ allowance\ benefit\ for\ staff|pato\ allowance\ benefits\ for\ staff|pato\ allowance\ benefit\ for\ all\ staff|pato\ allowance\ benefits\ for\ all\ staff|pato—allowance\ benefit|pato\ allowance—benefit|pato—allowance\ benefits|pato\ allowance—benefits|pato–allowance\ benefits|pato\ allowance–benefits|pato\ allowance\-benefits|pato\-allowance\-benefits|pato\ allowance\-benefits\ program|pato\-allowance\ benefits\ program|pato\ allowance\ benefits\ for\ all\ employees|pato\-allowance\ benefit\ program|pato\-allowance\ benefit\ plan|pato\-allowance\ benefits\ plan|pato\ allowance\ benefit\ programs|pato\ allowance\ benefits\ programs|pato\ allowance\ benefits\-program|pato–allowance\ benefit\ program|pato—allowance\ benefit\ program|a\ pato\ allowance\ benefit\ program|the\ pato\ allowance\ benefit\ program|a\ pato\ allowance\ benefits\ program|pato–allowance–benefit|pato–allowance–benefits|pato—allowance—benefit|pato\ allowance\ benefit\ for\ team|pato\ allowance\ benefits\ for\ team|pato\ allowance\ benefit\ for\ the\ team|pato\ allowance\ benefits\ for\ the\ team|including\ pato\ allowance\ benefit|including\ pato\ allowance\ benefits|includes\ a\ pato\ allowance\ benefit|includes\ the\ pato\ allowance\ benefit|including\ a\ pato\ allowance\ benefit|including\ the\ pato\ allowance\ benefit|your\ pato\ allowance\ benefit|pato\ allowance\ benefit\ packages|pato\ allowance\ benefit\ plans|pato\ allowance\ benefits\ packages|pato\ allowance\ benefits\ plans|pato\ allowance\ benefit\ for\ everyone|pato\ allowance\ benefits\ for\ everyone|pato\ allowance\ benefit\ for\ members|pato\ allowance\ benefit\ for\ workers|pato—allowance—benefits|pato\ allowance\ benefit\ for\ team\ members|pato\ allowance\ benefits\ for\ team\ members|pato\ allowance\ benefit\ for\ colleagues|pato\ allowance\ benefits\ for\ colleagues|pato\ allowance\ benefit\ for\ teammates|pato\ allowance\ benefits\ for\ teammates|pato\ allowance\ benefits\ for\ workers|pato\ allowance\ benefit\ for\ all\ workers|pato\ allowance\ benefit\ for\ personnel|pato\ allowance\ benefits\ for\ personnel|pato\ allowance\ benefits\ for\ all\ workers|pato\ allowance\ benefit\ for\ all\ teammates|pato\ allowance\ benefit\ for\ all\ personnel|pato\ allowance\ benefits\ for\ all\ members|pato\ allowance\ benefit\ for\ all\ members|pato\ allowance\ benefit\ program\ for\ employees|pato\ allowance\ benefits\ program\ for\ employees|pato\ allowance\ benefit\ plan\ for\ staff|pato\ allowance\ benefits\ plan\ for\ staff|pato\ allowance\ benefit\ program\ for\ staff|pato\ allowance\ benefit\ plan\ for\ employees|pato\ allowance\ benefits\ program\ for\ staff|pato\ allowance\ benefits\ plan\ for\ employees|pato\ allowance\ benefit\ for\ our\ staff|pato\ allowance\ benefits\ for\ our\ staff|pato\ allowance\ benefit\ for\ our\ team|pato\ allowance\ benefits\ for\ our\ team|pato\ allowance\ benefit\ for\ our\ employees|employee\ pato\ allowance\ benefit\ program|employee\ pato\ allowance\ benefit\ plan|employees\ pato\ allowance\ benefit\ program|staff\ pato\ allowance\ benefit\ program|monthly\ pato\ allowance\ benefit|monthly\ pato\ allowance\ benefits|monthly\ pato\ allowance\ benefit\ program|monthly\ pato\ allowance\ benefits\ program|monthly\ pato\ allowance\ benefit\ plan|monthly\ pato\ allowance\ benefits\ plan|free\ pato\ allowance\ benefit\ plan|free\ pato\ allowance\ benefits\ plan|pato\ allowance\ benefit\ plan\ provided|pato\ allowance\ benefits\ plan\ provided|pato\ allowance\ benefit\ package\ provided|our\ pato\ allowance\ benefits|pato\-allowance\ benefit\ for\ staff|pato\-allowance\ benefits\ for\ staff|pato\-allowance\ benefit\ for\ employees|pato\-allowance\ benefit\ for\ team|pato\-allowance\ benefit\ for\ all\ employees|pato\-allowance\ benefit\ for\ all\ staff|pato\ allowance\ benefit\ for\ contractors|pato\ allowance\ benefits\ for\ contractors|pato\ allowance\ benefit\ scheme|pato\ allowance\ benefits\ scheme|a\ pato\-allowance\-benefit|a\ pato\-allowance\ benefit|a\ pato\ allowance\-benefit|the\ pato\-allowance\-benefit|the\ pato\-allowance\ benefits|the\ pato\ allowance\-benefits|the\ pato\-allowance\-benefits|pato\-allowance\ benefits\ programs|pato\-allowance\-benefits\ programs|pato\ allowance\-benefits\ programs|annual\ pato\ allowance\ benefit|annual\ pato\ allowance\ benefits|annual\ pato\ allowance\ benefit\ program|annual\ pato\ allowance\ benefit\ plan|pato\ allowance\ benefit\ for\ interns|pato\ allowance\ benefits\ for\ interns|pato\ allowance\ benefit\ program\ for\ interns|generous\ pato\ allowance\ benefit|generous\ pato\ allowance\ benefits|pato\ allowance\ benefit\ for\ you|pato\ allowance\ benefits\ for\ you|with\ a\ pato\ allowance\ benefit|with\ a\ pato\ allowance\ benefits|pato\ allowance\ benefit\ program\ for\ team|pato\ allowance\ benefits\ program\ for\ team|pato\ allowance\ benefit\ plan\ for\ team|pato\ allowance\ benefits\ plan\ for\ team|pato\ allowance\ benefit\ program\ for\ the\ team|pato\ allowance\ benefit\ plan\ for\ the\ team|pato\ allowance\ benefit\ program\ for\ our\ team|pato\ allowance\ benefit\ plan\ for\ our\ team|pato\ allowance\ benefit\ package\ for\ team|pato\ allowance\ benefits\ package\ for\ team|pato\ allowance\ benefit\ programs\ for\ team|pato\ allowance\ benefit\ plans\ for\ team|pato\ allowance\ benefit\ for\ new\ hires|pato\ allowance\ benefits\ for\ new\ hires|pato\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ pato\ allowance\ benefit|quarterly\ pato\ allowance\ benefits|quarterly\ pato\ allowance\ benefit\ program|quarterly\ pato\ allowance\ benefit\ plan|pato\ allowances\ benefit|pato\ allowances\ benefits|pato\ allowance\ benefit\ monthly|pato\ allowance\ benefits\ monthly|wellness\ pato\ allowance\ benefit|pato\ allowance\ benefit\.\.\.|pato\ allowance\ benefit\ program\ for\ all\ employees|pato\ allowance\ benefit\ plan\ for\ all\ staff|pato\ allowance\ benefit\ package\ for\ employees|pato\ allowance\ benefit\ program\ for\ contractors|pato\ allowance\ benefit\ scheme\ for\ employees|pato\ allowance\ benefit\ for\ all\ team\ members|pato\ allowance\ benefit\ available\ for\ employees|pato\ allowance\ benefit\ included\ for\ staff|pato\ allowance\ benefit\ stipend|pato\ allowance\ benefit\ of\ \$100|pato\ allowance\ benefits\ program\ for\ all\ employees|pato\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ pato\ allowance\ benefit|free\ monthly\ pato\ allowance\ benefits|monthly\ free\ pato\ allowance\ benefit|free\ weekly\ pato\ allowance\ benefit|free\ annual\ pato\ allowance\ benefit|free\ quarterly\ pato\ allowance\ benefit|weekly\ pato\ allowance\ benefit|weekly\ pato\ allowance\ benefits|daily\ pato\ allowance\ benefit|daily\ pato\ allowance\ benefits|generous\ pato\ allowance\ benefit\ program|generous\ pato\ allowance\ benefits\ program|generous\ pato\ allowance\ benefit\ plan|generous\ pato\ allowance\ benefit\ package|monthly\ pato\ allowance\ benefit\ package|monthly\ pato\ allowance\ benefits\ package|annual\ pato\ allowance\ benefit\ package|quarterly\ pato\ allowance\ benefit\ package|weekly\ pato\ allowance\ benefit\ package|monthly\ pato\ allowance\ stipend\ benefit|pato\ allowance\ benefit\ entitlement|pato\ allowance\ benefits\ entitlement|pato\ allowance\ benefit\ offer|pato\ allowance\ benefits\ offer|pato\ allowance\ benefit\ perk|pato\ allowance\ benefits\ perk|pato\ allowance\ benefit\ available\ for\ staff|pato\ allowance\ benefit\ \(included\)|pato\ allowance\ benefits\ \(included\)|free\ pato\ allowance\ benefit\ for\ staff|free\ pato\ allowance\ benefits\ for\ staff|free\ pato\ allowance\ benefit\ for\ employees|free\ pato\ allowance\ benefits\ for\ employees|free\ pato\ allowance\ benefit\ for\ team|free\ pato\ allowance\ benefit\ for\ all\ staff|free\ pato\ allowance\ benefit\ for\ our\ staff|free\ pato\ allowance\ benefit\ for\ our\ team|our\ pato\ allowance\ benefit\ program|our\ pato\ allowance\ benefits\ program|our\ pato\ allowance\ benefit\ plan|our\ pato\ allowance\ benefits\ plan|our\ pato\ allowance\ benefit\ package|our\ pato\ allowance\ benefits\ package|your\ pato\ allowance\ benefit\ program|your\ pato\ allowance\ benefit\ plan|pato\ allowance\ benefit\ for\ remote\ staff|pato\ allowance\ benefits\ for\ remote\ staff|pato\ allowance\ benefit\ for\ remote\ employees|pato\ allowance\ benefits\ for\ remote\ employees|pato\ allowance\ benefit\ for\ remote\ team|pato\ allowance\ benefit\ for\ remote\ workers|pato\ allowance\ benefit\ for\ remote\ team\ members|remote\ pato\ allowance\ benefit|remote\ pato\ allowance\ benefits|remote\ pato\ allowance\ benefit\ program|pato\ allowance\ benefit\ for\ hybrid\ staff|pato\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ pato\ allowance\ benefit|pato\ allowance\ benefit\ for\ on\-site\ staff|staff\ pato\ allowance\ benefit|staff\ pato\ allowance\ benefits|pato\ allowance\ benefit\ schemes|pato\ allowance\ benefits\ schemes|pato\ allowance\ benefit\ of\ \$50|pato\ allowance\ benefits\ of\ \$50|pato\ allowance\ benefit\ of\ \$25|pato\ allowance\ benefit\ of\ \$200|monthly\ free\ pato\ allowance\ benefits|free\ monthly\ pato\ allowance\ benefit\ program|with\ pato\ allowance\ benefits|with\ the\ pato\ allowance\ benefit|with\ the\ pato\ allowance\ benefits|our\ pato\ allowance\ benefit\ for\ staff|our\ pato\ allowance\ benefits\ for\ staff|our\ pato\ allowance\ benefit\ for\ employees|our\ pato\ allowance\ benefit\ for\ team|your\ pato\ allowance\ benefit\ for\ staff|pato\ allowance\ benefits\ provided|pato\ allowance\ benefit\ provided\ for\ staff|weekly\ pato\ allowance\ benefit\ program|weekly\ pato\ allowance\ benefits\ program|weekly\ pato\ allowance\ benefit\ plan|daily\ pato\ allowance\ benefit\ program|pato\ allowance\ benefit\ for\ part\-timers|pato\ allowance\ benefits\ for\ part\-timers|pato\ allowance\ benefit\ for\ part\-time\ staff|pato\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ pato\ allowance\ benefit|complimentary\ pato\ allowance\ benefits|pato\ allowance\ benefit\ for\ vendors|pato\ allowance\ benefits\ for\ vendors|pato\ allowance\ benefit\ onsite|pato\ allowance\ benefits\ onsite|pato\ allowance\ benefit\ on\-site|pato\ allowance\ benefit\ for\ seasonal\ staff|pato\ allowance\ benefits\ for\ seasonal\ staff|pato\ allowance\ benefit\ for\ temporary\ staff|pato\ allowance\ benefits\ for\ temporary\ staff|pato\ allowance\ benefit\ for\ contract\ staff|pato\ allowance\ benefits\ for\ contract\ staff|pato\ allowance\ benefits\ for\ on\-site\ staff|pato\ allowance\ benefits\ for\ on\-site\ employees|pato\ allowance\ benefits\ for\ hybrid\ staff|pato\ allowance\ benefits\ for\ hybrid\ employees|pato\ allowance\ benefit\ for\ hybrid\ team|pato\ allowance\ benefits\ for\ hybrid\ team|pato\ allowance\ benefits\ for\ remote\ workers|pato\ allowance\ benefit\ for\ on\-site\ team|pato\ allowance\ benefits\ for\ on\-site\ team|pato\ allowance\ benefit\ for\ on\-site\ workers|pato\ allowance\ benefits\ for\ on\-site\ workers|pato\ allowance\ benefit\ included\ for\ everyone|pato\ allowance\ benefits\ included\ for\ everyone|pato\ allowance\ benefit\ \(free\)|pato\ allowance\ benefits\ \(free\)|pato\ allowance\ benefit\ for\ seasonal\ employees|pato\ allowance\ benefit\ for\ temporary\ employees|seasonal\ pato\ allowance\ benefit|temporary\ pato\ allowance\ benefit|pato\ allowance\ benefit\ for\ seasonal\ workers|pato\ allowance\ benefits\ for\ seasonal\ workers|pato\ allowance\ benefit\ for\ contract\ workers|pato\ allowance\ benefits\ for\ contract\ workers|pato\ allowance\ benefit\ for\ hybrid\ workers|pato\ allowance\ benefits\ for\ hybrid\ workers|pato\ allowance\ benefit\ options|pato\ allowance\ benefits\ options|pato\ allowance\ benefit\ option|pato\ allowance\ benefit\ for\ volunteers|pato\ allowance\ benefits\ for\ volunteers|pato\ allowance\ benefits\?|pato\ allowance\ benefits:|pato\ allowance\ benefits\.|pato\ allowance\ benefits!|pato\ allowance\ benefits\)|pato\ allowance\ benefit\ included\ for\ all|employees\ pato\ allowance\ benefit|employees\ pato\ allowance\ benefits|a\ pato\ allowance\ benefit\ for\ employees|a\ pato\ allowance\ benefit\ for\ staff|the\ pato\ allowance\ benefit\ for\ employees|the\ pato\ allowance\ benefit\ for\ staff|pato\ allowance\ benefit\ for\ the\ whole\ team|pato\ allowance\ benefits\ for\ the\ whole\ team|pato\ allowance\ benefit\ for\ everybody|pato\ allowance\ benefits\ for\ everybody|paid\ pato\ allowance\ benefit|paid\ pato\ allowance\ benefits|pato\ allowance\ benefit\ reimbursement|pato\ allowance\ benefits\ reimbursement|pato\ allowance\ benefit\ for\ new\ staff|pato\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ pato\ allowance\ benefit|includes\ generous\ pato\ allowance\ benefit|pato\ allowance\ benefit\ for\ new\ employees|pato\ allowance\ benefits\ for\ new\ employees|pato\ allowance\ benefit\ for\ all|pato\ allowance\ benefits\ for\ all|pato\ allowance\ benefit\ for\ the\ staff|pato\ allowance\ benefits\ for\ the\ staff|pato\ allowance\ benefit\ for\ the\ employees|pato\ allowance\ benefits\ for\ the\ employees|pato\ allowance\ benefit\ for\ people|pato\ allowance\ benefits\ for\ people|pato\ allowance\ benefit\ for\ the\ office|pato\ allowance\ benefits\ for\ the\ office|offers\ pato\ allowance\ benefit|offers\ pato\ allowance\ benefits|pato\ allowance\ benefit\ at\ no\ cost|pato\ allowance\ benefits\ at\ no\ cost|pato\ allowance\ benefit\ annually|pato\ allowance\ benefits\ annually|pato\ allowance\ benefit\ yearly|pato\ allowance\ benefits\ yearly|pato\ allowance\ benefit\ for\ staff\ members|pato\ allowance\ benefits\ for\ staff\ members|pato\ allowance\ benefit\ of\ \$75|pato\ allowance\ benefit\ of\ \$150|pato\ allowance\ benefit\ of\ \$1000|yearly\ pato\ allowance\ benefit|yearly\ pato\ allowance\ benefits|we\ offer\ a\ pato\ allowance\ benefit|we\ offer\ pato\ allowance\ benefit|pato\ allowance\ benefit\ applies|pato\ allowance\ benefits\ apply|pato\ allowance\ benefit\ eligibility|pato\ allowance\ benefits\ eligibility|pato\ allowance\ benefit\ for\ freelancers|pato\ allowance\ benefits\ for\ freelancers|pato\ allowance\ benefit\ for\ gig\ workers|pato\ allowance\ benefit\ for\ shift\ workers|pato\ allowance\ benefit\ for\ night\ staff|pato\ allowance\ benefit\ for\ weekend\ staff|pato\ allowance\ benefit\ for\ hourly\ staff|pato\ allowance\ benefit\ for\ managers|pato\ allowance\ benefit\ for\ directors|pato\ allowance\ benefit\ for\ drivers|pato\ allowance\ benefit\ for\ nurses|pato\ allowance\ benefit\ for\ trainees|pato\ allowance\ benefit\ for\ part\-time\ workers|pato\ allowance\ benefits\ for\ part\-time\ workers|pato\ allowance\ benefit\ for\ full\-time\ workers|pato\ allowance\ benefits\ for\ full\-time\ workers|pato\ allowance\ benefit\ for\ our\ contractors|pato\ allowance\ benefits\ for\ our\ contractors|pato\ allowance\ benefit\ of\ \$250|pato\ allowance\ benefit\ of\ \$300|pato\ allowance\ benefit\ worth\ \$100|pato\ allowance\ benefit\ worth\ \$500|pato\ allowance\ benefit\ up\ to\ \$100|pato\ allowance\ benefits\ up\ to\ \$100|pato\ allowance\ benefit\ \(monthly\)|pato\ allowance\ benefits\ \(monthly\)|pato\ allowance\ benefit\ \(remote\)|pato\ allowance\ benefit\ \(for\ employees\)|pato\ allowance\ benefit\ subsidy|pato\ allowance\ benefit\ discount|pato\ allowance\ benefit\ voucher|subsidized\ pato\ allowance\ benefit|subsidized\ pato\ allowance\ benefits|company\ pato\ allowance\ benefit|company\ pato\ allowance\ benefits|pato\ allowance\ benefit\ –\ program|pato\ allowance\ benefit\ –\ included|pato\ allowance\ benefit!!|pato\ allowance\ benefits!!|pato\ allowance\ benefit!\?|pato\ allowance\ benefit\ for\ students|pato\ allowance\ benefits\ for\ students|pato\ allowance\ benefit\ for\ learners|pato\ allowance\ benefits\ for\ learners|pato\ allowance\ benefit\ for\ pupils|pato\ allowance\ benefit\ for\ teachers|pato\ allowance\ benefit\ for\ parents|pato\ allowance\ benefit\ for\ graduates|pato\ allowance\ benefit\ for\ alumni|pato\ allowance\ benefit\ for\ a\ student|student\ pato\ allowance\ benefit|student\ pato\ allowance\ benefits|pato\ allowance\ benefit\ credit|pato\ allowance\ benefits\ credit|pato\ allowance\ benefit\ credits|pato\ allowance\ benefit\ worth\ \$250|pato\ allowance\ benefits\ worth\ \$250|pato\ allowance\ benefit\ worth\ \$50|pato\ allowance\ benefit\ worth\ \$200|pato\ allowance\ benefit\ worth\ \$75|pato\ allowance\ benefit\ worth\ \$150|pato\ allowance\ benefit\ of\ \$500|pato\ allowance\ benefits\ of\ \$500|pato\ allowance\ benefit\ up\ to\ \$250|pato\ allowance\ benefits\ up\ to\ \$250|pato\ allowance\ benefit\ allowance|pato\ allowance\ benefits\ allowance|pato\ allowance\ benefit\ cashback|pato\ allowance\ benefit\ rebate|pato\ allowance\ benefit\ refund|pato\ allowance\ benefit\-programs|pato\ allowance\ benefits\-programs|pato\ allowance\ benefit\-plans|pato\ allowance\ benefit\-packages|pato\ allowance\ benefit–program|pato\ allowance\ benefit–programs|pato\ allowance\ benefit–plan|pato\ allowance\ benefit–plans|pato\ allowance\ benefit–package|pato\ allowance\ benefit–packages|pato\ allowance\ benefits–program|pato\ allowance\ benefits–programs|pato\ allowance\ benefit—program|pato\ allowance\ benefit—programs|pato\ allowance\ benefit—plan|pato\ allowance\ benefit—package|pato\ allowance\ benefit\ \(staff\)|pato\ allowance\ benefits\ \(staff\)|pato\ allowance\ benefit\ \(employees\)|pato\ allowance\ benefit\ \(team\)|pato\ allowance\ benefit\ \(all\ staff\)|pato\ allowance\ benefit\ \(everyone\)|pato\ allowance\ benefit\ \(for\ staff\)|no\ pato\ allowance\ benefit|no\ pato\ allowance\ benefits|pato\ allowance\ benefit\ policy|pato\ allowance\ benefits\ policy|pato\ allowance\ benefit\ policies|pato\ allowance\ benefits–plan|pato\ allowance\ benefits–plans|pato\ allowance\ benefits–package|pato\ allowance\ benefits–packages|pato\ allowance\ benefits—program|pato\ allowance\ benefits—programs|pato\ allowance\ benefits—plan|pato\ allowance\ benefits—plans|pato\ allowance\ benefits—package|pato\ allowance\ benefits—packages|pato\ allowance\ benefit—plans|pato\ allowance\ benefit—packages|pato\ allowance\ benefit\-perk|pato\ allowance\ benefit\-perks|pato\ allowance\ benefits\-perk|pato\ allowance\ benefit\-scheme|pato\ allowance\ benefit\-schemes|pato\ allowance\ benefit\-option|pato\ allowance\ benefit\-options|pato\ allowance\ benefit\-policy|pato\ allowance\ benefit\-policies|pato\ allowance\ benefit\-entitlement|pato\ allowance\ benefit\-reimbursement|pato\ allowance\ benefit\-stipend|pato\ allowance\ benefit\-allowance|a\ pato\ allowance\ benefit\ plan|a\ pato\ allowance\ benefit\ plans|a\ pato\ allowance\ benefit\ package|a\ pato\ allowance\ benefit\ packages|a\ pato\ allowance\ benefits\ plan|a\ pato\ allowance\ benefits\ package|a\ pato\ allowance\ benefit\ perk|a\ pato\ allowance\ benefit\ scheme|a\ pato\ allowance\ benefit\ policy|the\ pato\ allowance\ benefit\ plan|the\ pato\ allowance\ benefit\ package|the\ pato\ allowance\ benefits\ plan|the\ pato\ allowance\ benefits\ package|the\ pato\ allowance\ benefit\ perk|the\ pato\ allowance\ benefit\ scheme|pato\ allowance\ benefit\ today|pato\ allowance\ benefits\ today|pato\ allowance\ benefit\ now|pato\ allowance\ benefits\ now|pato\ allowance\ benefit\ plan\ today|pato\ allowance\ benefit\ program\ today|pato\ allowance\ benefit\ of\ \$400|pato\ allowance\ benefits\ of\ \$400|pato\ allowance\ benefit\ worth\ \$400|pato\ allowance\ benefits\ worth\ \$400|pato\ allowance\ benefit\ up\ to\ \$400|pato\ allowance\ benefits\ up\ to\ \$400|pato\ allowance\ benefit\ of\ \$600|pato\ allowance\ benefits\ of\ \$600|pato\ allowance\ benefit\ worth\ \$600|pato\ allowance\ benefits\ worth\ \$600|pato\ allowance\ benefit\ up\ to\ \$600|pato\ allowance\ benefits\ up\ to\ \$600|pato\ allowance\ benefit\ of\ \$800|pato\ allowance\ benefits\ of\ \$800|pato\ allowance\ benefit\ worth\ \$800|pato\ allowance\ benefits\ worth\ \$800|pato\ allowance\ benefit\ up\ to\ \$800|pato\ allowance\ benefits\ up\ to\ \$800|pato\ allowance\ benefit\ for\ dads|pato\ allowance\ benefits\ for\ dads|pato\ allowance\ benefit\ for\ fathers|pato\ allowance\ benefits\ for\ fathers|pato\ allowance\ benefits\ for\ parents|pato\ allowance\ benefit\ for\ crew|pato\ allowance\ benefits\ for\ crew|pato\ allowance\ benefit\ for\ aides|pato\ allowance\ benefits\ for\ aides|pato\ allowance\ benefit\ for\ temps|pato\ allowance\ benefits\ for\ temps|pato\ allowance\ benefit\ for\ helpers|pato\ allowance\ benefits\ for\ helpers|pato\ allowance\ benefit\ for\ apprentices|pato\ allowance\ benefits\ for\ apprentices|pato\ allowance\ benefit\ for\ applicants|pato\ allowance\ benefits\ for\ applicants|pato\ allowance\ benefit\ for\ candidates|pato\ allowance\ benefits\ for\ candidates|pato\ allowance\ benefit\ for\ executives|pato\ allowance\ benefits\ for\ executives|pato\ allowance\ benefit\ bonus|pato\ allowance\ benefits\ bonus|pato\ allowance\ benefit\ grant|pato\ allowance\ benefits\ grant|pato\ allowance\ benefit\ points|pato\ allowance\ benefits\ points|pato\ allowance\ benefit\ reward|pato\ allowance\ benefits\ reward|pato\ allowance\ benefit\ coverage|pato\ allowance\ benefits\ coverage|pato\ allowance\ benefit\ fund|pato\ allowance\ benefits\ fund|pato\ allowance\ benefit\ support|pato\ allowance\ benefits\ support|additional\ pato\ allowance\ benefit|additional\ pato\ allowance\ benefits|extra\ pato\ allowance\ benefit|extra\ pato\ allowance\ benefits|pato\ allowance\ benefit\ \$400|pato\ allowance\ benefits\ \$400|pato\ allowance\ benefit\ \$600|pato\ allowance\ benefits\ \$600|pato\ allowance\ benefit\ \$800|pato\ allowance\ benefits\ \$800|pato\ allowance\ benefit\ \$900|pato\ allowance\ benefits\ \$900|pato\ allowance\ benefit\ of\ \$900|pato\ allowance\ benefits\ of\ \$900|pato\ allowance\ benefit\ worth\ \$900|pato\ allowance\ benefits\ worth\ \$900|pato\ allowance\ benefit\ up\ to\ \$900|pato\ allowance\ benefits\ up\ to\ \$900|pato\ allowance\ benefit\ for\ moms|pato\ allowance\ benefits\ for\ moms|pato\ allowance\ benefit\ for\ mothers|pato\ allowance\ benefits\ for\ mothers|pato\ allowance\ benefit\ for\ kids|pato\ allowance\ benefits\ for\ kids|pato\ allowance\ benefit\ for\ children|pato\ allowance\ benefits\ for\ children|pato\ allowance\ benefit\ for\ seniors|pato\ allowance\ benefits\ for\ seniors|pato\ allowance\ benefit\ for\ retirees|pato\ allowance\ benefits\ for\ retirees|pato\ allowance\ benefit\ for\ veterans|pato\ allowance\ benefits\ for\ veterans|pato\ allowance\ benefit\ for\ spouses|pato\ allowance\ benefits\ for\ spouses|pato\ allowance\ benefit\ for\ partners|pato\ allowance\ benefits\ for\ partners|pato\ allowance\ benefit\ for\ families|pato\ allowance\ benefits\ for\ families|pato\ allowance\ benefit\ for\ dependents|pato\ allowance\ benefits\ for\ dependents|pato\ allowance\ benefit\ card|pato\ allowance\ benefits\ card|pato\ allowance\ benefit\ pass|pato\ allowance\ benefits\ pass|pato\ allowance\ benefit\ access|pato\ allowance\ benefits\ access|pato\ allowance\ benefit\ entry|pato\ allowance\ benefits\ entry|pato\ allowance\ benefit\ \$1000|pato\ allowance\ benefits\ \$1000|pato\ allowance\ benefit\ worth\ \$1000|pato\ allowance\ benefits\ worth\ \$1000|pato\ allowance\ benefit\ up\ to\ \$1000|pato\ allowance\ benefits\ up\ to\ \$1000|pato\ allowance\ benefit\ \$125|pato\ allowance\ benefits\ \$125|pato\ allowance\ benefit\ \$175|pato\ allowance\ benefits\ \$175|pato\ allowance\ benefit\ for\ grandparents|pato\ allowance\ benefits\ for\ grandparents|pato\ allowance\ benefit\ for\ toddlers|pato\ allowance\ benefits\ for\ toddlers|pato\ allowance\ benefit\ for\ infants|pato\ allowance\ benefits\ for\ infants|pato\ allowance\ benefit\ for\ babies|pato\ allowance\ benefits\ for\ babies|pato\ allowance\ benefit\ for\ teens|pato\ allowance\ benefits\ for\ teens|pato\ allowance\ benefit\ for\ teenagers|pato\ allowance\ benefits\ for\ teenagers|pato\ allowance\ benefit\ for\ adults|pato\ allowance\ benefits\ for\ adults|pato\ allowance\ benefit\ for\ women|pato\ allowance\ benefits\ for\ women|pato\ allowance\ benefit\ for\ men|pato\ allowance\ benefits\ for\ men|pato\ allowance\ benefit\ for\ girls|pato\ allowance\ benefits\ for\ girls|pato\ allowance\ benefit\ for\ boys|pato\ allowance\ benefits\ for\ boys|pato\ allowance\ benefit\ ticket|pato\ allowance\ benefits\ ticket|pato\ allowance\ benefits\ voucher|pato\ allowance\ benefit\ membership|pato\ allowance\ benefits\ membership|pato\ allowance\ benefit\ subscription|pato\ allowance\ benefits\ subscription|pato\ allowance\ benefit\ \$1500|pato\ allowance\ benefits\ \$1500|pato\ allowance\ benefit\ worth\ \$1500|pato\ allowance\ benefits\ worth\ \$1500|pato\ allowance\ benefit\ up\ to\ \$1500|pato\ allowance\ benefits\ up\ to\ \$1500|pato\ allowance\ benefit\ \$225|pato\ allowance\ benefits\ \$225|pato\ allowance\ benefit\ \$275|pato\ allowance\ benefits\ \$275|pato\ allowance\ benefit\ is\ included|pato\ allowance\ benefits\ are\ included|pato\ allowance\ benefit\ is\ provided|pato\ allowance\ benefits\ are\ provided|pato\ allowance\ benefit\ \-\ included|pato\ allowance\ benefits\ \-\ included|pato\ allowance\ benefit\ \-\ provided|pato\ allowance\ benefits\ \-\ provided|a\ monthly\ pato\ allowance\ benefit|a\ monthly\ pato\ allowance\ benefits|the\ monthly\ pato\ allowance\ benefit|pato\ allowance\ benefit\ per\ month|pato\ allowance\ benefits\ per\ month|pato\ allowance\ benefit\ per\ year|pato\ allowance\ benefits\ per\ year|pato\ allowance\ benefit\ \(worth\ \$100\)|pato\ allowance\ benefits\ \(worth\ \$100\)|pato\ allowance\ benefit\ \&\ more|pato\ allowance\ benefits\ \&\ more|pato\ allowance\ benefit\ from\ day\ one|pato\ allowance\ benefits\ from\ day\ one|pato\ allowance\ benefit\ for\ every\ employee|pato\ allowance\ benefits\ for\ every\ employee|pato\ allowance\ benefit\ for\ each\ employee|pato\ allowance\ benefits\ for\ each\ employee|pato\ allowance\ benefit\ for\ every\ worker|pato\ allowance\ benefits\ for\ every\ worker|pato\ allowance\ benefit\ for\ each\ worker|pato\ allowance\ benefits\ for\ each\ worker|pato\ allowance\ benefit\ for\ employee|pato\ allowance\ benefits\ for\ employee|pato\ allowance\ benefit\ for\ worker|pato\ allowance\ benefits\ for\ worker|pato\ allowance\ benefit\ for\ all\ the\ staff|pato\ allowance\ benefits\ for\ all\ the\ staff|pato\ allowance\ benefit\ for\ all\ the\ employees|pato\ allowance\ benefits\ for\ all\ the\ employees|pato\ allowance\ benefit\ perks|pato\ allowance\ benefits\ perks|pato\ allowance\ benefit\ weekly|pato\ allowance\ benefits\ weekly|pato\ allowance\ benefit\ \$700|pato\ allowance\ benefits\ \$700|pato\ allowance\ benefit\ \$500|pato\ allowance\ benefits\ \$500|pato\ allowance\ benefit\ worth\ \$950|pato\ allowance\ benefits\ worth\ \$950|pato\ allowance\ benefit\ worth\ \$700|pato\ allowance\ benefits\ worth\ \$700|pato\ allowance\ benefit\ up\ to\ \$700|pato\ allowance\ benefits\ up\ to\ \$700|pato\ allowance\ benefit\ for\ sons|pato\ allowance\ benefits\ for\ sons|pato\ allowance\ benefit\ for\ daughters|pato\ allowance\ benefits\ for\ daughters|pato\ allowance\ benefit\ for\ siblings|pato\ allowance\ benefits\ for\ siblings|pato\ allowance\ benefit\ for\ brothers|pato\ allowance\ benefits\ for\ brothers|pato\ allowance\ benefit\ for\ sisters|pato\ allowance\ benefits\ for\ sisters|pato\ allowance\ benefit\ for\ husbands|pato\ allowance\ benefits\ for\ husbands|pato\ allowance\ benefit\ for\ wives|pato\ allowance\ benefits\ for\ wives|pato\ allowance\ benefit\ for\ grandchildren|pato\ allowance\ benefits\ for\ grandchildren|pato\ allowance\ benefit\ for\ nieces|pato\ allowance\ benefits\ for\ nieces|pato\ allowance\ benefit\ for\ nephews|pato\ allowance\ benefits\ for\ nephews|pato\ allowance\ benefit\ for\ uncles|pato\ allowance\ benefits\ for\ uncles|pato\ allowance\ benefit\ for\ aunts|pato\ allowance\ benefits\ for\ aunts|pato\ allowance\ benefit\ for\ cousins|pato\ allowance\ benefits\ for\ cousins|pato\ allowance\ benefit\ wallet|pato\ allowance\ benefits\ wallet|pato\ allowance\ benefit\ gift|pato\ allowance\ benefits\ gift|pato\ allowance\ benefit\ coupon|pato\ allowance\ benefits\ coupon|pato\ allowance\ benefit\ deal|pato\ allowance\ benefits\ deal|pato\ allowance\ benefit\ credit\ card|pato\ allowance\ benefits\ credit\ card|pato\ allowance\ benefit\ gift\ card|pato\ allowance\ benefits\ gift\ card|pato\ allowance\ benefit\ \$2000|pato\ allowance\ benefits\ \$2000|pato\ allowance\ benefit\ worth\ \$2000|pato\ allowance\ benefits\ worth\ \$2000|pato\ allowance\ benefit\ up\ to\ \$2000|pato\ allowance\ benefits\ up\ to\ \$2000|pato\ allowance\ benefit\ \$325|pato\ allowance\ benefits\ \$325|pato\ allowance\ benefit\ \$375|pato\ allowance\ benefits\ \$375|pato\ allowance\ benefit…|pato\ allowance\ benefits…|pato\ allowance\ benefit\ …|pato\ allowance\ benefits\ …|pato\ allowance\ benefit\-|pato\ allowance\ benefits\-|pato\ allowance\ benefit\ \-|pato\ allowance\ benefits\ \-|pato\ allowance\ benefit–|pato\ allowance\ benefits–|pato\ allowance\ benefit—|pato\ allowance\ benefits—|pato\ allowance\ benefit\ wallet\ for\ employees|pato\ allowance\ benefits\ wallet\ for\ employees|pato\ allowance\ benefit\ wallet\ for\ staff|pato\ allowance\ benefits\ wallet\ for\ staff|pato\ allowance\ benefit\ for\ in\-laws|pato\ allowance\ benefits\ for\ in\-laws|pato\ allowance\ benefit\ for\ stepchildren|pato\ allowance\ benefits\ for\ stepchildren|pato\ allowance\ benefit\ for\ stepkids|pato\ allowance\ benefits\ for\ stepkids|pato\ allowance\ benefit\ for\ foster\ children|pato\ allowance\ benefits\ for\ foster\ children|pato\ allowance\ benefit\ for\ adopted\ children|pato\ allowance\ benefits\ for\ adopted\ children|pato\ allowance\ benefit\ for\ godchildren|pato\ allowance\ benefits\ for\ godchildren|pato\ allowance\ benefit\ for\ grandsons|pato\ allowance\ benefits\ for\ grandsons|pato\ allowance\ benefit\ for\ granddaughters|pato\ allowance\ benefits\ for\ granddaughters|pato\ allowance\ benefit\ for\ great\-grandchildren|pato\ allowance\ benefits\ for\ great\-grandchildren|pato\ allowance\ benefit\ for\ parents\-in\-law|pato\ allowance\ benefits\ for\ parents\-in\-law|pato\ allowance\ benefit\ for\ mothers\-in\-law|pato\ allowance\ benefits\ for\ mothers\-in\-law|pato\ allowance\ benefit\ for\ fathers\-in\-law|pato\ allowance\ benefits\ for\ fathers\-in\-law|pato\ allowance\ benefit\ for\ sisters\-in\-law|pato\ allowance\ benefits\ for\ sisters\-in\-law|pato\ allowance\ benefit\ for\ brothers\-in\-law|pato\ allowance\ benefits\ for\ brothers\-in\-law|pato\ allowance\ benefit\ check|pato\ allowance\ benefits\ check|pato\ allowance\ benefit\ payout|pato\ allowance\ benefits\ payout|pato\ allowance\ benefit\ app|pato\ allowance\ benefits\ app|pato\ allowance\ benefit\ portal|pato\ allowance\ benefits\ portal|pato\ allowance\ benefit\ account|pato\ allowance\ benefits\ account|pato\ allowance\ benefit\ balance|pato\ allowance\ benefits\ balance|pato\ allowance\ benefit\ \$2500|pato\ allowance\ benefits\ \$2500|pato\ allowance\ benefit\ worth\ \$2500|pato\ allowance\ benefits\ worth\ \$2500|pato\ allowance\ benefit\ up\ to\ \$2500|pato\ allowance\ benefits\ up\ to\ \$2500|pato\ allowance\ benefit\ \$100|pato\ allowance\ benefits\ \$100|pato\ allowance\ benefit\ \$425|pato\ allowance\ benefits\ \$425|pato\ allowance\ benefit\ \$475|pato\ allowance\ benefits\ \$475|pato\ allowance\ benefit\ each\ month|pato\ allowance\ benefits\ each\ month|pato\ allowance\ benefit\ every\ month|pato\ allowance\ benefits\ every\ month|pato\ allowance\ benefit\ each\ year|pato\ allowance\ benefits\ each\ year|pato\ allowance\ benefit\ every\ year|pato\ allowance\ benefits\ every\ year|pato\ allowance\ benefit\ each\ week|pato\ allowance\ benefits\ each\ week|pato\ allowance\ benefit\ every\ week|pato\ allowance\ benefits\ every\ week|pato\ allowance\ benefit\ each\ day|pato\ allowance\ benefits\ each\ day|pato\ allowance\ benefit\ every\ day|pato\ allowance\ benefits\ every\ day|pato\ allowance\ benefit\ per\ week|pato\ allowance\ benefits\ per\ week|pato\ allowance\ benefit\ per\ day|pato\ allowance\ benefits\ per\ day|pato\ allowance\ benefit;|pato\ allowance\ benefits;|pato\ allowance\ benefit,|pato\ allowance\ benefits,|pato\ allowance\ benefit\ check\ for\ employees|pato\ allowance\ benefits\ check\ for\ employees|pato\ allowance\ benefit\ account\ for\ staff|pato\ allowance\ benefits\ account\ for\ staff|free\ pato\ allowance\ benefits\ for\ all\ staff|free\ pato\ allowance\ benefit\ for\ all\ employees|free\ pato\ allowance\ benefits\ for\ all\ employees|free\ pato\ allowance\ benefits\ for\ team|free\ pato\ allowance\ benefit\ for\ volunteers|free\ pato\ allowance\ benefits\ for\ volunteers|free\ pato\ allowance\ benefit\ for\ workers|free\ pato\ allowance\ benefits\ for\ workers|free\ pato\ allowance\ benefit\ for\ everyone|free\ pato\ allowance\ benefits\ for\ everyone|free\ pato\ allowance\ benefit\ for\ team\ members|free\ pato\ allowance\ benefits\ for\ team\ members|free\ pato\ allowance\ benefit\ for\ colleagues|free\ pato\ allowance\ benefits\ for\ colleagues|includes\ pato\ allowance\ benefit\ for\ staff|includes\ pato\ allowance\ benefits\ for\ staff|includes\ pato\ allowance\ benefit\ for\ employees|includes\ pato\ allowance\ benefits\ for\ employees|includes\ pato\ allowance\ benefit\ for\ all\ staff|includes\ pato\ allowance\ benefits\ for\ all\ staff|includes\ pato\ allowance\ benefit\ for\ all\ employees|includes\ pato\ allowance\ benefits\ for\ all\ employees|includes\ pato\ allowance\ benefit\ for\ team|includes\ pato\ allowance\ benefits\ for\ team|includes\ pato\ allowance\ benefit\ for\ volunteers|includes\ pato\ allowance\ benefits\ for\ volunteers|includes\ pato\ allowance\ benefit\ for\ workers|includes\ pato\ allowance\ benefits\ for\ workers|includes\ pato\ allowance\ benefit\ for\ everyone|includes\ pato\ allowance\ benefits\ for\ everyone|includes\ pato\ allowance\ benefit\ for\ team\ members|includes\ pato\ allowance\ benefits\ for\ team\ members|includes\ pato\ allowance\ benefit\ for\ colleagues|includes\ pato\ allowance\ benefits\ for\ colleagues|with\ pato\ allowance\ benefit\ for\ staff|with\ pato\ allowance\ benefits\ for\ staff|with\ pato\ allowance\ benefit\ for\ employees|with\ pato\ allowance\ benefits\ for\ employees|with\ pato\ allowance\ benefit\ for\ all\ staff|with\ pato\ allowance\ benefits\ for\ all\ staff|with\ pato\ allowance\ benefit\ for\ all\ employees|with\ pato\ allowance\ benefits\ for\ all\ employees|with\ pato\ allowance\ benefit\ for\ team|with\ pato\ allowance\ benefits\ for\ team|with\ pato\ allowance\ benefit\ for\ volunteers|with\ pato\ allowance\ benefits\ for\ volunteers|with\ pato\ allowance\ benefit\ for\ workers|with\ pato\ allowance\ benefits\ for\ workers|with\ pato\ allowance\ benefit\ for\ everyone|with\ pato\ allowance\ benefits\ for\ everyone|with\ pato\ allowance\ benefit\ for\ team\ members|with\ pato\ allowance\ benefits\ for\ team\ members|with\ pato\ allowance\ benefit\ for\ colleagues|with\ pato\ allowance\ benefits\ for\ colleagues|our\ pato\ allowance\ benefits\ for\ employees|our\ pato\ allowance\ benefit\ for\ all\ staff|our\ pato\ allowance\ benefits\ for\ all\ staff|our\ pato\ allowance\ benefit\ for\ all\ employees|our\ pato\ allowance\ benefits\ for\ all\ employees|our\ pato\ allowance\ benefits\ for\ team|our\ pato\ allowance\ benefit\ for\ volunteers|our\ pato\ allowance\ benefits\ for\ volunteers|our\ pato\ allowance\ benefit\ for\ workers|our\ pato\ allowance\ benefits\ for\ workers|our\ pato\ allowance\ benefit\ for\ everyone|our\ pato\ allowance\ benefits\ for\ everyone|our\ pato\ allowance\ benefit\ for\ team\ members|our\ pato\ allowance\ benefits\ for\ team\ members|our\ pato\ allowance\ benefit\ for\ colleagues|our\ pato\ allowance\ benefits\ for\ colleagues|your\ pato\ allowance\ benefits\ for\ staff|your\ pato\ allowance\ benefit\ for\ employees|your\ pato\ allowance\ benefits\ for\ employees|your\ pato\ allowance\ benefit\ for\ all\ staff|your\ pato\ allowance\ benefits\ for\ all\ staff|your\ pato\ allowance\ benefit\ for\ all\ employees|your\ pato\ allowance\ benefits\ for\ all\ employees|your\ pato\ allowance\ benefit\ for\ team|your\ pato\ allowance\ benefits\ for\ team|your\ pato\ allowance\ benefit\ for\ volunteers|your\ pato\ allowance\ benefits\ for\ volunteers|your\ pato\ allowance\ benefit\ for\ workers|your\ pato\ allowance\ benefits\ for\ workers|your\ pato\ allowance\ benefit\ for\ everyone|your\ pato\ allowance\ benefits\ for\ everyone|your\ pato\ allowance\ benefit\ for\ team\ members|your\ pato\ allowance\ benefits\ for\ team\ members|your\ pato\ allowance\ benefit\ for\ colleagues|your\ pato\ allowance\ benefits\ for\ colleagues|pato\ allowance\ benefit\ for\ widows|pato\ allowance\ benefits\ for\ widows|pato\ allowance\ benefit\ for\ widowers|pato\ allowance\ benefits\ for\ widowers|pato\ allowance\ benefit\ for\ orphans|pato\ allowance\ benefits\ for\ orphans|pato\ allowance\ benefit\ for\ foster\ parents|pato\ allowance\ benefits\ for\ foster\ parents|pato\ allowance\ benefit\ for\ single\ parents|pato\ allowance\ benefits\ for\ single\ parents|pato\ allowance\ benefit\ for\ new\ parents|pato\ allowance\ benefits\ for\ new\ parents|pato\ allowance\ benefit\ for\ expecting\ mothers|pato\ allowance\ benefits\ for\ expecting\ mothers|pato\ allowance\ benefit\ for\ pregnant\ women|pato\ allowance\ benefits\ for\ pregnant\ women|pato\ allowance\ benefit\ helpline|pato\ allowance\ benefits\ helpline|pato\ allowance\ benefit\ hotline|pato\ allowance\ benefits\ hotline|pato\ allowance\ benefit\ center|pato\ allowance\ benefits\ center|pato\ allowance\ benefit\ centre|pato\ allowance\ benefits\ centre|pato\ allowance\ benefit\ office|pato\ allowance\ benefits\ office|pato\ allowance\ benefit\ desk|pato\ allowance\ benefits\ desk|pato\ allowance\ benefit\ line|pato\ allowance\ benefits\ line|pato\ allowance\ benefit\ \$3000|pato\ allowance\ benefits\ \$3000|pato\ allowance\ benefit\ worth\ \$3000|pato\ allowance\ benefits\ worth\ \$3000|pato\ allowance\ benefit\ up\ to\ \$3000|pato\ allowance\ benefits\ up\ to\ \$3000|pato\ allowance\ benefit\ \$525|pato\ allowance\ benefits\ \$525|pato\ allowance\ benefit\ \$575|pato\ allowance\ benefits\ \$575|pato\ allowance\ benefit\ twice\ a\ month|pato\ allowance\ benefits\ twice\ a\ month|pato\ allowance\ benefit\ twice\ a\ year|pato\ allowance\ benefits\ twice\ a\ year|pato\ allowance\ benefit\ once\ a\ month|pato\ allowance\ benefits\ once\ a\ month|pato\ allowance\ benefit\ once\ a\ year|pato\ allowance\ benefits\ once\ a\ year|pato\ allowance\ benefit\.\.|pato\ allowance\ benefits\.\.|free\ pato\-allowance\ benefit|free\ pato\-allowance\ benefits|includes\ pato\-allowance\ benefit|includes\ pato\-allowance\ benefits|with\ pato\-allowance\ benefit|with\ pato\-allowance\ benefits|our\ pato\-allowance\ benefit|our\ pato\-allowance\ benefits|your\ pato\-allowance\ benefit|your\ pato\-allowance\ benefits|a\ pato\-allowance\ benefits|the\ pato\-allowance\ benefit|monthly\ pato\-allowance\ benefit|monthly\ pato\-allowance\ benefits|annual\ pato\-allowance\ benefit|annual\ pato\-allowance\ benefits|generous\ pato\-allowance\ benefit|generous\ pato\-allowance\ benefits|paid\ pato\-allowance\ benefit|paid\ pato\-allowance\ benefits|pato\-allowance\ benefits\ for\ employees|pato\-allowance\ benefits\ for\ all\ staff|pato\-allowance\ benefits\ for\ all\ employees|pato\-allowance\ benefits\ for\ team|pato\-allowance\ benefit\ for\ volunteers|pato\-allowance\ benefits\ for\ volunteers|pato\-allowance\ benefit\ for\ workers|pato\-allowance\ benefits\ for\ workers|pato\-allowance\ benefit\ for\ everyone|pato\-allowance\ benefits\ for\ everyone|pato\-allowance\ benefit\ for\ team\ members|pato\-allowance\ benefits\ for\ team\ members|pato\-allowance\ benefit\ for\ colleagues|pato\-allowance\ benefits\ for\ colleagues|pato\-allowance\ benefit\ for\ contractors|pato\-allowance\ benefits\ for\ contractors|pato\-allowance\ benefit\ for\ interns|pato\-allowance\ benefits\ for\ interns|pato\-allowance\ benefit\ package|pato\-allowance\ benefits\ package|pato\-allowance\ benefit\ scheme|pato\-allowance\ benefits\ scheme|pato\-allowance\ benefit\ policy|pato\-allowance\ benefits\ policy|pato\-allowance\ benefit\ perk|pato\-allowance\ benefits\ perk|pato\-allowance\ benefit\ options|pato\-allowance\ benefits\ options|pato\ allowance\ benefit\ \$3500|pato\ allowance\ benefits\ \$3500|pato\ allowance\ benefit\ worth\ \$3500|pato\ allowance\ benefits\ worth\ \$3500|pato\ allowance\ benefit\ up\ to\ \$3500|pato\ allowance\ benefits\ up\ to\ \$3500|pato\ allowance\ benefit\ \$625|pato\ allowance\ benefits\ \$625|pato\ allowance\ benefit\ \$675|pato\ allowance\ benefits\ \$675|pato\ allowance\ benefit\ for\ stepparents|pato\ allowance\ benefits\ for\ stepparents|pato\ allowance\ benefit\ for\ stepmothers|pato\ allowance\ benefits\ for\ stepmothers|pato\ allowance\ benefit\ for\ stepfathers|pato\ allowance\ benefits\ for\ stepfathers|pato\ allowance\ benefit\ for\ godparents|pato\ allowance\ benefits\ for\ godparents|pato\ allowance\ benefit\ for\ godmothers|pato\ allowance\ benefits\ for\ godmothers|pato\ allowance\ benefit\ for\ godfathers|pato\ allowance\ benefits\ for\ godfathers|pato\ allowance\ benefit\ for\ boyfriends|pato\ allowance\ benefits\ for\ boyfriends|pato\ allowance\ benefit\ for\ girlfriends|pato\ allowance\ benefits\ for\ girlfriends|pato\ allowance\ benefit\ marketplace|pato\ allowance\ benefits\ marketplace|pato\ allowance\ benefit\ store|pato\ allowance\ benefits\ store|pato\ allowance\ benefit\ shop|pato\ allowance\ benefits\ shop|pato\ allowance\ benefit\ catalog|pato\ allowance\ benefits\ catalog|pato\ allowance\ benefit\ catalogue|pato\ allowance\ benefits\ catalogue|pato\ allowance\ benefit\ directory|pato\ allowance\ benefits\ directory|pato\ allowance\ benefit\ guide|pato\ allowance\ benefits\ guide|pato\ allowance\ benefit\ handbook|pato\ allowance\ benefits\ handbook|pato\ allowance\ benefit\ every\ other\ month|pato\ allowance\ benefits\ every\ other\ month|pato\ allowance\ benefit\ every\ other\ year|pato\ allowance\ benefits\ every\ other\ year|pato\ allowance\ benefit\ every\ other\ week|pato\ allowance\ benefits\ every\ other\ week|pato\ allowance\ benefit\ twice\ weekly|pato\ allowance\ benefits\ twice\ weekly|pato\ allowance\ benefit\ twice\ monthly|pato\ allowance\ benefits\ twice\ monthly|pato\ allowance\ benefit\ twice\ yearly|pato\ allowance\ benefits\ twice\ yearly|pato\ allowance\ benefit\ once\ weekly|pato\ allowance\ benefits\ once\ weekly|pato\ allowance\ benefits\.\.\.|"pato\ allowance\ benefit"|"pato\ allowance\ benefits"|'pato\ allowance\ benefit'|'pato\ allowance\ benefits'|“pato\ allowance\ benefit”|“pato\ allowance\ benefits”|‘pato\ allowance\ benefit’|‘pato\ allowance\ benefits’|\[pato\ allowance\ benefit\]|\[pato\ allowance\ benefits\]|\{pato\ allowance\ benefit\}|\{pato\ allowance\ benefits\}|«pato\ allowance\ benefit»|«pato\ allowance\ benefits»|\(pato\ allowance\ benefit|\(pato\ allowance\ benefits|\[pato\ allowance\ benefit|\[pato\ allowance\ benefits|pato​\ allowance\ benefit|pato​\ allowance\ benefits|pato\ allowance\ bene​fit|pato\ allowance\ bene​fits|pato‌\ allowance\ benefit|pato‌\ allowance\ benefits|pato\ allowance\ bene‌fit|pato\ allowance\ bene‌fits|pato‍\ allowance\ benefit|pato‍\ allowance\ benefits|pato\ allowance\ bene‍fit|pato\ allowance\ bene‍fits|pato­\ allowance\ benefit|pato­\ allowance\ benefits|pato\ allowance\ bene­fit|pato\ allowance\ bene­fits|pato⁠\ allowance\ benefit|pato⁠\ allowance\ benefits|pato\ allowance\ bene⁠fit|pato\ allowance\ bene⁠fits|pato﻿\ allowance\ benefit|pato﻿\ allowance\ benefits|pato\ allowance\ bene﻿fit|pato\ allowance\ bene﻿fits|pato\ allowance\ benefit\ \&\ perks|pato\ allowance\ benefits\ \&\ perks|pato\ allowance\ benefit\ \+\ perks|pato\ allowance\ benefits\ \+\ perks|pato\ allowance\ benefit\ \&\ benefits|pato\ allowance\ benefits\ \&\ benefits|pato\ allowance\ benefit\ \+\ benefits|pato\ allowance\ benefits\ \+\ benefits|pato\ allowance\ benefit\ \&\ extras|pato\ allowance\ benefits\ \&\ extras|pato\ allowance\ benefit\ \+\ extras|pato\ allowance\ benefits\ \+\ extras|plus\ pato\ allowance\ benefit|plus\ pato\ allowance\ benefits|plus\ pato\ allowance\ benefit\ program|plus\ pato\ allowance\ benefits\ program|also\ pato\ allowance\ benefit|also\ pato\ allowance\ benefits|also\ pato\ allowance\ benefit\ program|also\ pato\ allowance\ benefits\ program|our\ pato\ allowance\ benefit\ scheme|our\ pato\ allowance\ benefits\ scheme|our\ pato\ allowance\ benefit\ perk|our\ pato\ allowance\ benefits\ perk|your\ pato\ allowance\ benefits\ program|your\ pato\ allowance\ benefits\ plan|your\ pato\ allowance\ benefit\ package|your\ pato\ allowance\ benefits\ package|your\ pato\ allowance\ benefit\ scheme|your\ pato\ allowance\ benefits\ scheme|your\ pato\ allowance\ benefit\ perk|your\ pato\ allowance\ benefits\ perk|the\ pato\ allowance\ benefits\ program|the\ pato\ allowance\ benefits\ scheme|the\ pato\ allowance\ benefits\ perk|a\ pato\ allowance\ benefits\ scheme|a\ pato\ allowance\ benefits\ perk|free\ pato\ allowance\ benefit\ package|free\ pato\ allowance\ benefits\ package|free\ pato\ allowance\ benefit\ scheme|free\ pato\ allowance\ benefits\ scheme|free\ pato\ allowance\ benefit\ perk|free\ pato\ allowance\ benefits\ perk|staff\ pato\ allowance\ benefits\ program|staff\ pato\ allowance\ benefit\ plan|staff\ pato\ allowance\ benefits\ plan|staff\ pato\ allowance\ benefit\ package|staff\ pato\ allowance\ benefits\ package|staff\ pato\ allowance\ benefit\ scheme|staff\ pato\ allowance\ benefits\ scheme|staff\ pato\ allowance\ benefit\ perk|staff\ pato\ allowance\ benefits\ perk|employee\ pato\ allowance\ benefits\ plan|employee\ pato\ allowance\ benefit\ package|employee\ pato\ allowance\ benefits\ package|employee\ pato\ allowance\ benefit\ scheme|employee\ pato\ allowance\ benefits\ scheme|employee\ pato\ allowance\ benefit\ perk|employee\ pato\ allowance\ benefits\ perk|monthly\ pato\ allowance\ benefit\ scheme|monthly\ pato\ allowance\ benefits\ scheme|monthly\ pato\ allowance\ benefit\ perk|monthly\ pato\ allowance\ benefits\ perk|annual\ pato\ allowance\ benefits\ program|annual\ pato\ allowance\ benefits\ plan|annual\ pato\ allowance\ benefits\ package|annual\ pato\ allowance\ benefit\ scheme|annual\ pato\ allowance\ benefits\ scheme|annual\ pato\ allowance\ benefit\ perk|annual\ pato\ allowance\ benefits\ perk|generous\ pato\ allowance\ benefits\ plan|generous\ pato\ allowance\ benefits\ package|generous\ pato\ allowance\ benefit\ scheme|generous\ pato\ allowance\ benefits\ scheme|generous\ pato\ allowance\ benefit\ perk|generous\ pato\ allowance\ benefits\ perk|paid\ pato\ allowance\ benefit\ program|paid\ pato\ allowance\ benefits\ program|paid\ pato\ allowance\ benefit\ plan|paid\ pato\ allowance\ benefits\ plan|paid\ pato\ allowance\ benefit\ package|paid\ pato\ allowance\ benefits\ package|paid\ pato\ allowance\ benefit\ scheme|paid\ pato\ allowance\ benefits\ scheme|paid\ pato\ allowance\ benefit\ perk|paid\ pato\ allowance\ benefits\ perk|includes\ pato\ allowance\ benefits\ program|includes\ pato\ allowance\ benefit\ plan|includes\ pato\ allowance\ benefits\ plan|includes\ pato\ allowance\ benefit\ package|includes\ pato\ allowance\ benefits\ package|includes\ pato\ allowance\ benefit\ scheme|includes\ pato\ allowance\ benefits\ scheme|includes\ pato\ allowance\ benefit\ perk|includes\ pato\ allowance\ benefits\ perk|with\ pato\ allowance\ benefit\ program|with\ pato\ allowance\ benefits\ program|with\ pato\ allowance\ benefit\ plan|with\ pato\ allowance\ benefits\ plan|with\ pato\ allowance\ benefit\ package|with\ pato\ allowance\ benefits\ package|with\ pato\ allowance\ benefit\ scheme|with\ pato\ allowance\ benefits\ scheme|with\ pato\ allowance\ benefit\ perk|with\ pato\ allowance\ benefits\ perk|pato\ allowance\ benefit\ for\ fiances|pato\ allowance\ benefits\ for\ fiances|pato\ allowance\ benefit\ for\ fiancees|pato\ allowance\ benefits\ for\ fiancees|pato\ allowance\ benefit\ for\ roommates|pato\ allowance\ benefits\ for\ roommates|pato\ allowance\ benefit\ for\ housemates|pato\ allowance\ benefits\ for\ housemates|pato\ allowance\ benefit\ for\ neighbors|pato\ allowance\ benefits\ for\ neighbors|pato\ allowance\ benefit\ for\ neighbours|pato\ allowance\ benefits\ for\ neighbours|pato\ allowance\ benefit\ for\ guests|pato\ allowance\ benefits\ for\ guests|pato\ allowance\ benefit\ for\ visitors|pato\ allowance\ benefits\ for\ visitors|pato\ allowance\ benefit\ lounge|pato\ allowance\ benefits\ lounge|pato\ allowance\ benefit\ room|pato\ allowance\ benefits\ room|pato\ allowance\ benefit\ space|pato\ allowance\ benefits\ space|pato\ allowance\ benefit\ area|pato\ allowance\ benefits\ area|pato\ allowance\ benefit\ zone|pato\ allowance\ benefits\ zone|pato\ allowance\ benefit\ corner|pato\ allowance\ benefits\ corner|pato\ allowance\ benefit\ hub|pato\ allowance\ benefits\ hub|pato\ allowance\ benefit\ club|pato\ allowance\ benefits\ club|pato\ allowance\ benefit\ \$4000|pato\ allowance\ benefits\ \$4000|pato\ allowance\ benefit\ worth\ \$4000|pato\ allowance\ benefits\ worth\ \$4000|pato\ allowance\ benefit\ up\ to\ \$4000|pato\ allowance\ benefits\ up\ to\ \$4000|pato\ allowance\ benefit\ \$725|pato\ allowance\ benefits\ \$725|pato\ allowance\ benefit\ \$775|pato\ allowance\ benefits\ \$775|pato\ allowance\ benefit\ every\ fortnight|pato\ allowance\ benefits\ every\ fortnight|pato\ allowance\ benefit\ fortnightly|pato\ allowance\ benefits\ fortnightly|pato\ allowance\ benefit\ biweekly|pato\ allowance\ benefits\ biweekly|pato\ allowance\ benefit\ every\ two\ weeks|pato\ allowance\ benefits\ every\ two\ weeks|pato\ allowance\ benefit\ every\ two\ months|pato\ allowance\ benefits\ every\ two\ months|pato\ allowance\ benefit\~|pato\ allowance\ benefits\~|pato\ allowance\ benefit\*|pato\ allowance\ benefits\*|pato\ allowance\ benefit\ for\ landlords|pato\ allowance\ benefits\ for\ landlords|pato\ allowance\ benefit\ for\ landladies|pato\ allowance\ benefits\ for\ landladies|pato\ allowance\ benefit\ for\ tenants|pato\ allowance\ benefits\ for\ tenants|pato\ allowance\ benefit\ for\ renters|pato\ allowance\ benefits\ for\ renters|pato\ allowance\ benefit\ for\ homeowners|pato\ allowance\ benefits\ for\ homeowners|pato\ allowance\ benefit\ for\ residents|pato\ allowance\ benefits\ for\ residents|pato\ allowance\ benefit\ for\ occupants|pato\ allowance\ benefits\ for\ occupants|pato\ allowance\ benefit\ for\ dwellers|pato\ allowance\ benefits\ for\ dwellers|pato\ allowance\ benefit\ for\ lodgers|pato\ allowance\ benefits\ for\ lodgers|pato\ allowance\ benefit\ for\ boarders|pato\ allowance\ benefits\ for\ boarders|pato\ allowance\ benefit\ arena|pato\ allowance\ benefits\ arena|pato\ allowance\ benefit\ stadium|pato\ allowance\ benefits\ stadium|pato\ allowance\ benefit\ venue|pato\ allowance\ benefits\ venue|pato\ allowance\ benefit\ campus|pato\ allowance\ benefits\ campus|pato\ allowance\ benefit\ facility|pato\ allowance\ benefits\ facility|pato\ allowance\ benefit\ complex|pato\ allowance\ benefits\ complex|pato\ allowance\ benefit\ pavilion|pato\ allowance\ benefits\ pavilion|pato\ allowance\ benefit\ terrace|pato\ allowance\ benefits\ terrace|pato\ allowance\ benefit\ balcony|pato\ allowance\ benefits\ balcony|pato\ allowance\ benefit\ deck|pato\ allowance\ benefits\ deck|pato\ allowance\ benefit\ patio|pato\ allowance\ benefits\ patio|pato\ allowance\ benefit\ \$4500|pato\ allowance\ benefits\ \$4500|pato\ allowance\ benefit\ worth\ \$4500|pato\ allowance\ benefits\ worth\ \$4500|pato\ allowance\ benefit\ up\ to\ \$4500|pato\ allowance\ benefits\ up\ to\ \$4500|pato\ allowance\ benefit\ \$825|pato\ allowance\ benefits\ \$825|pato\ allowance\ benefit\ \$875|pato\ allowance\ benefits\ \$875|pato\ allowance\ benefit\ each\ quarter|pato\ allowance\ benefits\ each\ quarter|pato\ allowance\ benefit\ per\ quarter|pato\ allowance\ benefits\ per\ quarter|pato\ allowance\ benefit\ every\ semester|pato\ allowance\ benefits\ every\ semester|pato\ allowance\ benefit\ each\ semester|pato\ allowance\ benefits\ each\ semester|pato\ allowance\ benefit\ per\ semester|pato\ allowance\ benefits\ per\ semester|pato\ allowance\ benefit\ every\ trimester|pato\ allowance\ benefits\ every\ trimester|pato\ allowance\ benefit\^|pato\ allowance\ benefits\^|pato\ allowance\ benefit\#|pato\ allowance\ benefits\#|pato\ allowance\ benefit@|pato\ allowance\ benefits@|•pato\ allowance\ benefit|•pato\ allowance\ benefits|\*\ pato\ allowance\ benefit|\*\ pato\ allowance\ benefits|>\ pato\ allowance\ benefit|>\ pato\ allowance\ benefits|—\ pato\ allowance\ benefit|—\ pato\ allowance\ benefits|–\ pato\ allowance\ benefit|–\ pato\ allowance\ benefits|enjoy\ pato\ allowance\ benefit|enjoy\ pato\ allowance\ benefits|enjoy\ pato\ allowance\ benefit\ program|enjoy\ pato\ allowance\ benefits\ program|get\ pato\ allowance\ benefit|get\ pato\ allowance\ benefits|get\ pato\ allowance\ benefit\ program|get\ pato\ allowance\ benefits\ program|receive\ pato\ allowance\ benefit|receive\ pato\ allowance\ benefits|receive\ pato\ allowance\ benefit\ program|receive\ pato\ allowance\ benefits\ program|offering\ pato\ allowance\ benefit|offering\ pato\ allowance\ benefits|offering\ pato\ allowance\ benefit\ program|offering\ pato\ allowance\ benefits\ program|providing\ pato\ allowance\ benefit|providing\ pato\ allowance\ benefits|providing\ pato\ allowance\ benefit\ program|providing\ pato\ allowance\ benefits\ program|featuring\ pato\ allowance\ benefit|featuring\ pato\ allowance\ benefits|featuring\ pato\ allowance\ benefit\ program|featuring\ pato\ allowance\ benefits\ program|pato\ allowance\ benefit\ \&\ rewards|pato\ allowance\ benefits\ \&\ rewards|pato\ allowance\ benefit\ \+\ rewards|pato\ allowance\ benefits\ \+\ rewards|pato\ allowance\ benefit\ \&\ savings|pato\ allowance\ benefits\ \&\ savings|pato\ allowance\ benefit\ \+\ savings|pato\ allowance\ benefits\ \+\ savings|pato\ allowance\ benefit\ \&\ discounts|pato\ allowance\ benefits\ \&\ discounts|pato\ allowance\ benefit\ \+\ discounts|pato\ allowance\ benefits\ \+\ discounts|‹pato\ allowance\ benefit›|‹pato\ allowance\ benefits›|„pato\ allowance\ benefit“|„pato\ allowance\ benefits“|〈pato\ allowance\ benefit〉|〈pato\ allowance\ benefits〉|​pato\ allowance\ benefit|​pato\ allowance\ benefits|pato\ allowance\ benefit​|pato\ allowance\ benefits​|⁠pato\ allowance\ benefit|⁠pato\ allowance\ benefits|pato\ allowance\ benefit⁠|pato\ allowance\ benefits⁠|﻿pato\ allowance\ benefit|﻿pato\ allowance\ benefits|pato\ allowance\ benefit﻿|pato\ allowance\ benefits﻿|great\ pato\ allowance\ benefit|great\ pato\ allowance\ benefits|great\ pato\ allowance\ benefit\ program|discounted\ pato\ allowance\ benefit|discounted\ pato\ allowance\ benefits|discounted\ pato\ allowance\ benefit\ program|employer\-paid\ pato\ allowance\ benefit|employer\-paid\ pato\ allowance\ benefits|employer\-paid\ pato\ allowance\ benefit\ program|company\-paid\ pato\ allowance\ benefit|company\-paid\ pato\ allowance\ benefits|company\-paid\ pato\ allowance\ benefit\ program|exclusive\ pato\ allowance\ benefit|exclusive\ pato\ allowance\ benefits|exclusive\ pato\ allowance\ benefit\ program|premium\ pato\ allowance\ benefit|premium\ pato\ allowance\ benefits|premium\ pato\ allowance\ benefit\ program|pato\ allowance\ benefit\ after\ probation|pato\ allowance\ benefits\ after\ probation|pato\ allowance\ benefit\ for\ part\-time\ employees|pato\ allowance\ benefits\ for\ part\-time\ employees|pato\ allowance\ benefit\ for\ full\-time\ employees|pato\ allowance\ benefits\ for\ full\-time\ employees|pato\ allowance\ benefit\?\?|pato\ allowance\ benefits\?\?|pato\ allowance\ benefits!\?|pato\ allowance\ benefit\ for\ customers|pato\ allowance\ benefits\ for\ customers|pato\ allowance\ benefit\ for\ clients|pato\ allowance\ benefits\ for\ clients|pato\ allowance\ benefits\ for\ members|pato\ allowance\ benefit\ for\ subscribers|pato\ allowance\ benefits\ for\ subscribers|pato\ allowance\ benefit\ for\ patrons|pato\ allowance\ benefits\ for\ patrons|pato\ allowance\ benefit\ for\ shoppers|pato\ allowance\ benefits\ for\ shoppers|pato\ allowance\ benefit\ for\ buyers|pato\ allowance\ benefits\ for\ buyers|pato\ allowance\ benefit\ for\ users|pato\ allowance\ benefits\ for\ users|pato\ allowance\ benefit\ studio|pato\ allowance\ benefits\ studio|pato\ allowance\ benefit\ gymnasium|pato\ allowance\ benefits\ gymnasium|pato\ allowance\ benefit\ courtyard|pato\ allowance\ benefits\ courtyard|pato\ allowance\ benefit\ garden|pato\ allowance\ benefits\ garden|pato\ allowance\ benefit\ rooftop|pato\ allowance\ benefits\ rooftop|pato\ allowance\ benefit\ clubhouse|pato\ allowance\ benefits\ clubhouse|pato\ allowance\ benefit\ lodge|pato\ allowance\ benefits\ lodge|pato\ allowance\ benefit\ resort|pato\ allowance\ benefits\ resort|pato\ allowance\ benefit\ \$5000|pato\ allowance\ benefits\ \$5000|pato\ allowance\ benefit\ worth\ \$5000|pato\ allowance\ benefits\ worth\ \$5000|pato\ allowance\ benefit\ up\ to\ \$5000|pato\ allowance\ benefits\ up\ to\ \$5000|pato\ allowance\ benefit\ \$925|pato\ allowance\ benefits\ \$925|pato\ allowance\ benefit\ \$975|pato\ allowance\ benefits\ \$975|pato\ allowance\ benefit\ per\ annum|pato\ allowance\ benefits\ per\ annum|pato\ allowance\ benefit\ each\ trimester|pato\ allowance\ benefits\ each\ trimester|pato\ allowance\ benefit\ per\ trimester|pato\ allowance\ benefits\ per\ trimester|pato\ allowance\ benefit\ every\ academic\ year|pato\ allowance\ benefits\ every\ academic\ year|pato\ allowance\ benefit\ each\ academic\ year|pato\ allowance\ benefits\ each\ academic\ year|claim\ pato\ allowance\ benefit|claim\ pato\ allowance\ benefits|redeem\ pato\ allowance\ benefit|redeem\ pato\ allowance\ benefits|unlock\ pato\ allowance\ benefit|unlock\ pato\ allowance\ benefits|access\ pato\ allowance\ benefit|access\ pato\ allowance\ benefits|explore\ pato\ allowance\ benefit|explore\ pato\ allowance\ benefits|discover\ pato\ allowance\ benefit|discover\ pato\ allowance\ benefits|pato\ allowance\ benefit\ \&\ bonuses|pato\ allowance\ benefits\ \&\ bonuses|pato\ allowance\ benefit\ \+\ bonuses|pato\ allowance\ benefits\ \+\ bonuses|pato\ allowance\ benefit\ \&\ offers|pato\ allowance\ benefits\ \&\ offers|pato\ allowance\ benefit\ \+\ offers|pato\ allowance\ benefits\ \+\ offers|pato\ allowance\ benefit\ \&\ deals|pato\ allowance\ benefits\ \&\ deals|pato\ allowance\ benefit\ \+\ deals|pato\ allowance\ benefits\ \+\ deals|《pato\ allowance\ benefit》|《pato\ allowance\ benefits》|「pato\ allowance\ benefit」|「pato\ allowance\ benefits」|【pato\ allowance\ benefit】|【pato\ allowance\ benefits】|pato\ allowance\ benefit%|pato\ allowance\ benefits%|amazing\ pato\ allowance\ benefit|amazing\ pato\ allowance\ benefits|amazing\ pato\ allowance\ benefit\ program|wonderful\ pato\ allowance\ benefit|wonderful\ pato\ allowance\ benefits|wonderful\ pato\ allowance\ benefit\ program|outstanding\ pato\ allowance\ benefit|outstanding\ pato\ allowance\ benefits|outstanding\ pato\ allowance\ benefit\ program|exceptional\ pato\ allowance\ benefit|exceptional\ pato\ allowance\ benefits|exceptional\ pato\ allowance\ benefit\ program|special\ pato\ allowance\ benefit|special\ pato\ allowance\ benefits|special\ pato\ allowance\ benefit\ program|unique\ pato\ allowance\ benefit|unique\ pato\ allowance\ benefits|unique\ pato\ allowance\ benefit\ program|\$200\ pato\ allowance\ benefit|\$200\ pato\ allowance\ benefits|\$500\ pato\ allowance\ benefit|\$500\ pato\ allowance\ benefits|pato\ allowance\ benefit\ up\ to\ \$500|pato\ allowance\ benefits\ up\ to\ \$500|pato\ allowance\ benefit\ on\ fridays|pato\ allowance\ benefits\ on\ fridays|pato\ allowance\ benefit\ on\ weekends|pato\ allowance\ benefits\ on\ weekends|pato\ allowance\ benefit\ every\ friday|pato\ allowance\ benefit\ each\ friday|pato\ allowance\ benefit\ for\ athletes|pato\ allowance\ benefits\ for\ athletes|pato\ allowance\ benefit\ for\ players|pato\ allowance\ benefits\ for\ players|pato\ allowance\ benefit\ for\ coaches|pato\ allowance\ benefits\ for\ coaches|pato\ allowance\ benefit\ for\ referees|pato\ allowance\ benefits\ for\ referees|pato\ allowance\ benefit\ for\ spectators|pato\ allowance\ benefits\ for\ spectators|pato\ allowance\ benefit\ for\ fans|pato\ allowance\ benefits\ for\ fans|pato\ allowance\ benefit\ for\ supporters|pato\ allowance\ benefits\ for\ supporters|pato\ allowance\ benefit\ field|pato\ allowance\ benefits\ field|pato\ allowance\ benefit\ court|pato\ allowance\ benefits\ court|pato\ allowance\ benefit\ pitch|pato\ allowance\ benefits\ pitch|pato\ allowance\ benefit\ rink|pato\ allowance\ benefits\ rink|pato\ allowance\ benefit\ pool|pato\ allowance\ benefits\ pool|pato\ allowance\ benefit\ track|pato\ allowance\ benefits\ track|pato\ allowance\ benefit\ trail|pato\ allowance\ benefits\ trail|pato\ allowance\ benefit\ beach|pato\ allowance\ benefits\ beach|pato\ allowance\ benefit\ \$5500|pato\ allowance\ benefits\ \$5500|pato\ allowance\ benefit\ worth\ \$5500|pato\ allowance\ benefits\ worth\ \$5500|pato\ allowance\ benefit\ up\ to\ \$5500|pato\ allowance\ benefits\ up\ to\ \$5500|pato\ allowance\ benefit\ \$1025|pato\ allowance\ benefits\ \$1025|pato\ allowance\ benefit\ \$1075|pato\ allowance\ benefits\ \$1075|pato\ allowance\ benefit\ each\ season|pato\ allowance\ benefits\ each\ season|pato\ allowance\ benefit\ per\ season|pato\ allowance\ benefits\ per\ season|pato\ allowance\ benefit\ every\ term|pato\ allowance\ benefits\ every\ term|pato\ allowance\ benefit\ each\ term|pato\ allowance\ benefits\ each\ term|pato\ allowance\ benefit\ per\ term|pato\ allowance\ benefits\ per\ term|join\ pato\ allowance\ benefit|join\ pato\ allowance\ benefits|try\ pato\ allowance\ benefit|try\ pato\ allowance\ benefits|book\ pato\ allowance\ benefit|book\ pato\ allowance\ benefits|reserve\ pato\ allowance\ benefit|reserve\ pato\ allowance\ benefits|schedule\ pato\ allowance\ benefit|schedule\ pato\ allowance\ benefits|attend\ pato\ allowance\ benefit|attend\ pato\ allowance\ benefits|pato\ allowance\ benefit\ \&\ prizes|pato\ allowance\ benefits\ \&\ prizes|pato\ allowance\ benefit\ \+\ prizes|pato\ allowance\ benefits\ \+\ prizes|pato\ allowance\ benefit\ \&\ gifts|pato\ allowance\ benefits\ \&\ gifts|pato\ allowance\ benefit\ \+\ gifts|pato\ allowance\ benefits\ \+\ gifts|pato\ allowance\ benefit\ \&\ treats|pato\ allowance\ benefits\ \&\ treats|pato\ allowance\ benefit\ \+\ treats|pato\ allowance\ benefits\ \+\ treats|〔pato\ allowance\ benefit〕|〔pato\ allowance\ benefits〕|『pato\ allowance\ benefit』|『pato\ allowance\ benefits』|pato\ allowance\ benefit_|pato\ allowance\ benefits_|pato\ allowance\ benefit>|pato\ allowance\ benefits>|our\ weekly\ pato\ allowance\ benefit|our\ weekly\ pato\ allowance\ benefits|our\ monthly\ pato\ allowance\ benefit|our\ monthly\ pato\ allowance\ benefits|pato\ allowance\ benefits\ of\ \$75|weekly\ pato\ allowance\ benefits\ package|pato\ allowance\ benefit\ for\ casual\ staff|pato\ allowance\ benefits\ for\ casual\ staff|pato\ allowance\ benefit\ for\ agency\ staff|pato\ allowance\ benefits\ for\ agency\ staff|pato\ allowance\ benefit\ for\ associates|pato\ allowance\ benefits\ for\ associates|pato\ allowance\ benefit\ for\ consultants|pato\ allowance\ benefits\ for\ consultants|pato\ allowance\ benefit\ for\ bar\ staff|pato\ allowance\ benefits\ for\ bar\ staff|pato\ allowance\ benefit\ for\ leadership|pato\ allowance\ benefits\ for\ leadership|pato\ allowance\ benefit\ for\ supervisors|pato\ allowance\ benefits\ for\ supervisors|pato\ allowance\ benefit\ of\ 200\ dollars|pato\ allowance\ benefits\ of\ 200\ dollars|pato\ allowance\ benefit\ for\ employees\ only|pato\ allowance\ benefits\ for\ employees\ only|pato\ allowance\ benefit\ up\ to\ \$50|pato\ allowance\ benefits\ up\ to\ \$50|pato\ allowance\ benefit\ \$50|pato\ allowance\ benefits\ \$50|pato\ allowance\ benefit\ \-\ free|pato\ allowance\ benefits\ \-\ free|pato\ allowance\ benefit\ starting\ now|pato\ allowance\ benefits\ starting\ now|unlimited\ pato\ allowance\ benefit|unlimited\ pato\ allowance\ benefits|unlimited\ pato\ allowance\ benefit\ program|full\ pato\ allowance\ benefit|full\ pato\ allowance\ benefits|full\ pato\ allowance\ benefit\ program|comprehensive\ pato\ allowance\ benefit|comprehensive\ pato\ allowance\ benefits|comprehensive\ pato\ allowance\ benefit\ program|onsite\ pato\ allowance\ benefit|onsite\ pato\ allowance\ benefits|onsite\ pato\ allowance\ benefit\ program|on\-site\ pato\ allowance\ benefit|on\-site\ pato\ allowance\ benefits|on\-site\ pato\ allowance\ benefit\ program|pato\ allowance\ benefit\ programme|pato\ allowance\ benefits\ programme|pato\ allowance\ benefit\ programmes|pato\ allowance\ benefit\ \(annual\)|pato\ allowance\ benefits\ \(annual\)|pato\ allowance\ benefit\ covered|pato\ allowance\ benefits\ covered|pato\ allowance\ benefit\ upon\ joining|pato\ allowance\ benefits\ upon\ joining|pato\ allowance\ benefit\ on\ joining|pato\ allowance\ benefit\ when\ you\ join|pato\ allowance\ benefit\ program:|pato\ allowance\ benefit\ program\?|pato\ allowance\ benefits\ program:|\*\*pato\ allowance\ benefit\ program\*\*|\*pato\ allowance\ benefit\ program\*|pato\ allowance\ benefit\ deals|pato\ allowance\ benefit\ offers|pato\ allowance\ benefits\ deals|pato\ allowance\ benefits\ offers|pato\ allowance\ benefit\ included\?|pato\ allowance\ benefits\ included\?|pato\ allowance\ benefit\ guaranteed|pato\ allowance\ benefits\ guaranteed|pato\ allowance\ benefit\ on\ us|pato\ allowance\ benefits\ on\ us|pato\ allowance\ benefit\ too|pato\ allowance\ benefits\ too|pato\ allowance\ benefit\ in\ pay|pato\ allowance\ benefits\ in\ pay|pato\ allowance\ benefit\ \(level\ 2\)|pato\ allowance\ benefits\ \(level\ 2\)|pato\ allowance\ benefit\ level\ 2|pato\ allowance\ benefits\ level\ 2|pato\ allowance\ benefit\ \(level\ 3\)|pato\ allowance\ benefit\ level\ 3|pato\ allowance\ benefit\ \(optional\)|pato\ allowance\ benefits\ \(optional\)|pato\ allowance\ benefit\ \(voluntary\)|pato\ allowance\ benefits\ \(voluntary\)|pato\ allowance\ benefit\ \(elective\)|pato\ allowance\ benefits\ \(elective\)|pato\ allowance\ benefit\ \(extra\)|pato\ allowance\ benefits\ \(extra\)|pato\ allowance\ benefit\ \(bonus\)|pato\ allowance\ benefits\ \(bonus\)|pato\ allowance\ benefit\ \(additional\)|pato\ allowance\ benefits\ \(additional\)|pato\ allowance\ benefit\ \(available\)|pato\ allowance\ benefits\ \(available\)|pato\ allowance\ benefit\ \(offered\)|pato\ allowance\ benefits\ \(offered\)|pato\ allowance\ benefit\ \(provided\)|pato\ allowance\ benefits\ \(provided\)|pato\ allowance\ benefit\ \(complimentary\)|pato\ allowance\ benefits\ \(complimentary\)|pato\ allowance\ benefit\ \(free\ of\ charge\)|pato\ allowance\ benefits\ \(free\ of\ charge\)|pato\ allowance\ benefit\ \(at\ no\ cost\)|pato\ allowance\ benefits\ \(at\ no\ cost\)|pato\ allowance\ benefit\ \(where\ applicable\)|pato\ allowance\ benefits\ \(where\ applicable\)|pato\ allowance\ benefit\ \(subject\ to\ availability\)|pato\ allowance\ benefits\ \(subject\ to\ availability\)|pato\ allowance\ benefit\ \(terms\ apply\)|pato\ allowance\ benefits\ \(terms\ apply\)|pato\ allowance\ benefit\ optional|pato\ allowance\ benefits\ optional|optional\ pato\ allowance\ benefit|optional\ pato\ allowance\ benefits|pato\ allowance\ optional\ benefit|pato\ allowance\ optional\ benefits|pato\ allowance\ benefit\ as\ an\ extra|pato\ allowance\ benefits\ as\ an\ extra|pato\ allowance\ benefit\ as\ a\ bonus|pato\ allowance\ benefits\ as\ a\ bonus|pato\ allowance\ benefit\ where\ applicable|pato\ allowance\ benefits\ where\ applicable|pato\ allowance\ benefit\ subject\ to\ availability|pato\ allowance\ benefits\ subject\ to\ availability|pato\ allowance\ benefit\ terms\ apply|pato\ allowance\ benefits\ terms\ apply|pato\ allowance\ benefit\ at\ no\ extra\ cost|pato\ allowance\ benefits\ at\ no\ extra\ cost|pato\ allowance\ benefit\ free\ of\ charge|pato\ allowance\ benefits\ free\ of\ charge|pato\ allowance\ benefit\ at\ no\ charge|pato\ allowance\ benefits\ at\ no\ charge|pato\ allowance\ benefit\ as\ part\ of\ compensation|pato\ allowance\ benefits\ as\ part\ of\ compensation|pato\ allowance\ benefit\ available\ now|pato\ allowance\ benefits\ available\ now|pato\ allowance\ benefit\ to\ employees|pato\ allowance\ benefits\ to\ employees|pato\ allowance\ benefit\ offering|pato\ allowance\ benefits\ offering|pato\ allowance\ benefit\ as\ well|pato\ allowance\ benefits\ as\ well|pato\ allowance\ benefit\ daily|pato\ allowance\ benefits\ daily|pato\ allowance\ benefit\ at\ work|pato\ allowance\ benefits\ at\ work|pato\ allowance\ benefit\ on\ site|pato\ allowance\ benefits\ on\ site|pato\ allowance\ benefit\ program\ at\ work|pato\ allowance\ benefit\ program\ on\ site|pato\ allowance\ benefit—included|pato\ allowance\ benefits—included|pato\ allowance\ benefit\ \&\ program|pato\ allowance\ benefits\ \&\ program|pato\ allowance\ benefit\ \(no\ cost\)|pato\ allowance\ benefits\ \(no\ cost\)|pato\ allowance\ benefit\ for\ the\ season|pato\ allowance\ benefits\ for\ the\ season|pato\ allowance\ benefit\ annual|pato\ allowance\ benefits\ annual|eligible\ for\ pato\ allowance\ benefit|eligible\ for\ pato\ allowance\ benefits|pato\ allowance\ benefit\ eligible|pato\ allowance\ benefits\ eligible|free\ pato\ allowance\ benefit\ \(optional\)|free\ pato\ allowance\ benefits\ \(optional\)|pato\ allowance\ benefit\ \(perk\)|pato\ allowance\ benefits\ \(perk\)|pato\ allowance\ benefit\ \(yearly\)|pato\ allowance\ benefits\ \(yearly\)|pato\ allowance\ benefit\ \(seasonal\)|pato\ allowance\ benefits\ \(seasonal\)|pato\ allowance\ benefit\ \(unlimited\)|pato\ allowance\ benefits\ \(unlimited\)|pato\ allowance\ benefit\ \(for\ all\)|pato\ allowance\ benefits\ \(for\ all\)|pato\ allowance\ benefit\ \(season\)|pato\ allowance\ benefits\ \(season\)|pato\ allowance\ benefit\ for\ cousin|pato\ allowance\ benefits\ for\ cousin|pato\ allowance\ benefit\ for\ son|pato\ allowance\ benefits\ for\ son|pato\ allowance\ benefit\ for\ daughter|pato\ allowance\ benefits\ for\ daughter|pato\ allowance\ benefit\ for\ brother|pato\ allowance\ benefits\ for\ brother|pato\ allowance\ benefit\ for\ sister|pato\ allowance\ benefits\ for\ sister|pato\ allowance\ benefit\ for\ husband|pato\ allowance\ benefits\ for\ husband|pato\ allowance\ benefit\ for\ wife|pato\ allowance\ benefits\ for\ wife|pato\ allowance\ benefit\ for\ niece|pato\ allowance\ benefits\ for\ niece|pato\ allowance\ benefit\ for\ nephew|pato\ allowance\ benefits\ for\ nephew|pato\ allowance\ benefit\ for\ uncle|pato\ allowance\ benefits\ for\ uncle|pato\ allowance\ benefit\ for\ aunt|pato\ allowance\ benefits\ for\ aunt|pato\ allowance\ benefit\ for\ grandchild|pato\ allowance\ benefits\ for\ grandchild|pato\ allowance\ benefit\ for\ sibling|pato\ allowance\ benefits\ for\ sibling|pato\ allowance\ benefit\ for\ parent|pato\ allowance\ benefits\ for\ parent|pato\ allowance\ benefit\ for\ mother|pato\ allowance\ benefits\ for\ mother|pato\ allowance\ benefit\ for\ father|pato\ allowance\ benefits\ for\ father|pato\ allowance\ benefit\ for\ child|pato\ allowance\ benefits\ for\ child|pato\ allowance\ benefit\ for\ spouse|pato\ allowance\ benefits\ for\ spouse|pato\ allowance\ benefit\ for\ partner|pato\ allowance\ benefits\ for\ partner|pato\ allowance\ benefit\ for\ dependent|pato\ allowance\ benefits\ for\ dependent|pato\ allowance\ benefit\ for\ retiree|pato\ allowance\ benefits\ for\ retiree|pato\ allowance\ benefit\ for\ veteran|pato\ allowance\ benefits\ for\ veteran|pato\ allowance\ benefit\ for\ senior|pato\ allowance\ benefits\ for\ senior|pato\ allowance\ benefit\ for\ grandparent|pato\ allowance\ benefits\ for\ grandparent|pato\ allowance\ benefit\ for\ toddler|pato\ allowance\ benefits\ for\ toddler|pato\ allowance\ benefit\ for\ infant|pato\ allowance\ benefits\ for\ infant|pato\ allowance\ benefit\ for\ baby|pato\ allowance\ benefits\ for\ baby|pato\ allowance\ benefit\ for\ teen|pato\ allowance\ benefits\ for\ teen|pato\ allowance\ benefit\ for\ teenager|pato\ allowance\ benefits\ for\ teenager|pato\ allowance\ benefit\ for\ adult|pato\ allowance\ benefits\ for\ adult|pato\ allowance\ benefit\ for\ woman|pato\ allowance\ benefits\ for\ woman|pato\ allowance\ benefit\ for\ man|pato\ allowance\ benefits\ for\ man|pato\ allowance\ benefit\ for\ girl|pato\ allowance\ benefits\ for\ girl|pato\ allowance\ benefit\ for\ boy|pato\ allowance\ benefits\ for\ boy|pato\ allowance\ benefit\ for\ your\ family|pato\ allowance\ benefits\ for\ your\ family|pato\ allowance\ benefit\ for\ family|pato\ allowance\ benefits\ for\ family|pato\ allowance\ benefit\ for\ your\ friends|pato\ allowance\ benefits\ for\ your\ friends|pato\ allowance\ benefit\ program\ included|pato\ allowance\ benefits\ program\ included|pato\ allowance\ benefit\ package\ included|pato\ allowance\ benefits\ package\ included|pato\ allowance\ benefit\ plan\ included|pato\ allowance\ benefits\ plan\ included|pato\ allowance\ benefit\ for\ coworkers|pato\ allowance\ benefits\ for\ coworkers|pato\ allowance\ benefit\ for\ co\-workers|pato\ allowance\ benefits\ for\ co\-workers|pato\ allowance\ benefit\ for\ coworker|pato\ allowance\ benefits\ for\ coworker|pato\ allowance\ benefit\ tomorrow|pato\ allowance\ benefits\ tomorrow|pato\ allowance\ benefit\ forever|pato\ allowance\ benefits\ forever|pato\ allowance\ benefit\ plus|pato\ allowance\ benefits\ plus|pato\ allowance\ benefit\ tonight|pato\ allowance\ benefits\ tonight|pato\ allowance\ benefit\ always|pato\ allowance\ benefits\ always|pato\ allowance\ benefit\ gym|pato\ allowance\ benefits\ gym|pato\ allowance\ benefit\ \(gym\)|pato\ allowance\ benefits\ \(gym\)|pato\ allowance\ benefit\ for\ friend|pato\ allowance\ benefits\ for\ friend|pato\ allowance\ benefit\ for\ friends|pato\ allowance\ benefits\ for\ friends|pato\ allowance\ benefit\ for\ grandma|pato\ allowance\ benefits\ for\ grandma|pato\ allowance\ benefit\ for\ grandpa|pato\ allowance\ benefits\ for\ grandpa|pato\ allowance\ benefit\ for\ roommate|pato\ allowance\ benefits\ for\ roommate|pato\ allowance\ benefit\ for\ boyfriend|pato\ allowance\ benefits\ for\ boyfriend|pato\ allowance\ benefit\ for\ girlfriend|pato\ allowance\ benefits\ for\ girlfriend|pato\ allowance\ benefit\ of\ \$650|pato\ allowance\ benefits\ of\ \$650|pato\ allowance\ benefit\ worth\ \$650|pato\ allowance\ benefits\ worth\ \$650|pato\ allowance\ benefit\ up\ to\ \$650|pato\ allowance\ benefits\ up\ to\ \$650|pato\ allowance\ benefit\ \$650|pato\ allowance\ benefits\ \$650|pato\ allowance\ benefit\ of\ \$750|pato\ allowance\ benefits\ of\ \$750|pato\ allowance\ benefit\ worth\ \$750|pato\ allowance\ benefits\ worth\ \$750|pato\ allowance\ benefit\ up\ to\ \$750|pato\ allowance\ benefits\ up\ to\ \$750|pato\ allowance\ benefit\ \$750|pato\ allowance\ benefits\ \$750|pato\ allowance\ benefit\ of\ \$850|pato\ allowance\ benefits\ of\ \$850|pato\ allowance\ benefit\ worth\ \$850|pato\ allowance\ benefits\ worth\ \$850|pato\ allowance\ benefit\ up\ to\ \$850|pato\ allowance\ benefits\ up\ to\ \$850|pato\ allowance\ benefit\ \$850|pato\ allowance\ benefits\ \$850|pato\ allowance\ benefit\ \(pool\)|pato\ allowance\ benefits\ \(pool\)|pato\ allowance\ benefit\ \(court\)|pato\ allowance\ benefits\ \(court\)|pato\ allowance\ benefit\ \(field\)|pato\ allowance\ benefits\ \(field\)|pato\ allowance\ benefit\ \(track\)|pato\ allowance\ benefits\ \(track\)|pato\ allowance\ benefit\ \(rink\)|pato\ allowance\ benefits\ \(rink\)|pato\ allowance\ benefit\ \(studio\)|pato\ allowance\ benefits\ \(studio\)|pato\ allowance\ benefit"|pato\ allowance\ benefits"|pato\ allowance\ benefit'|pato\ allowance\ benefits'|pato\ allowance\ benefit\]|pato\ allowance\ benefits\]|pato\ allowance\ benefit\}|pato\ allowance\ benefits\}|pato\ allowance\ benefit”|pato\ allowance\ benefits”|pato\ allowance\ benefit’|pato\ allowance\ benefits’|pato\ allowance\ benefit»|pato\ allowance\ benefits»)[.!)]?$/.test(x));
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
