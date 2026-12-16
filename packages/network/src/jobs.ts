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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:balboa\ credit\ benefit|balboa\ credit\ benefit\ program|balboa\ credit\ provided\ benefit|balboa\ credit\ allowance\ benefit|balboa\ credit\ stipend\ benefit|balboa\ credit\ coverage\ benefit|balboa\ credit\ perk\ benefit\ program|balboa\ credit\ access\ benefit\ program|balboa\ credit\ benefit\ provided|employee\ balboa\ credit\ benefit|balboa\ credit\ benefit\ program\ provided|balboa\ credit\ benefits|balboa\ credit\ benefit\ included|balboa\ credit\ benefit\ package|includes\ balboa\ credit\ benefit|free\ balboa\ credit\ benefit|balboa\ credit\ benefit\-program|balboa\-credit\ benefit\-program|balboa\ credit\ benefit\ plan|balboa\ credit\ benefit\ offered|balboa\ credit\ benefits\ program|balboa\ credit\-benefit|balboa\-credit\ benefit|balboa\-credit\-benefit|balboa\ credit\-benefit\ program|balboa\ credit\ benefits\ package|employee\ balboa\ credit\ benefits|balboa\ credit\ benefits\ included|balboa\-credit\ benefits|balboa\ credit\ benefits\ plan|balboa\ credit\ benefits\ offered|includes\ balboa\ credit\ benefits|free\ balboa\ credit\ benefits|a\ balboa\ credit\ benefit|the\ balboa\ credit\ benefit|\(balboa\ credit\ benefit\)|balboa\ credit\ benefit\?|balboa\ credit\ benefit:|balboa\ credit\ benefits\ program\ provided|balboa–credit\ benefit|a\ balboa\ credit\ benefits|the\ balboa\ credit\ benefits|free\ balboa\ credit\ benefits\ program|includes\ balboa\ credit\ benefit\ program|free\ balboa\ credit\ benefit\ program|balboa\ credit\ benefit\ available|balboa\ credit\ benefits\ available|employee\ balboa\ credit\ benefits\ program|our\ balboa\ credit\ benefit|with\ balboa\ credit\ benefit|balboa\ credit–benefit|balboa\ credit\ benefit\ for\ employees|balboa\ credit\ benefits\ for\ employees|balboa\ credit\ benefit\ for\ all\ employees|balboa\ credit\ benefits\ for\ all\ employees|balboa\ credit\ benefit\ for\ staff|balboa\ credit\ benefits\ for\ staff|balboa\ credit\ benefit\ for\ all\ staff|balboa\ credit\ benefits\ for\ all\ staff|balboa—credit\ benefit|balboa\ credit—benefit|balboa—credit\ benefits|balboa\ credit—benefits|balboa–credit\ benefits|balboa\ credit–benefits|balboa\ credit\-benefits|balboa\-credit\-benefits|balboa\ credit\-benefits\ program|balboa\-credit\ benefits\ program|balboa\-credit\ benefit\ program|balboa\-credit\ benefit\ plan|balboa\-credit\ benefits\ plan|balboa\ credit\ benefit\ programs|balboa\ credit\ benefits\ programs|balboa\ credit\ benefits\-program|balboa–credit\ benefit\ program|balboa—credit\ benefit\ program|a\ balboa\ credit\ benefit\ program|the\ balboa\ credit\ benefit\ program|a\ balboa\ credit\ benefits\ program|balboa–credit–benefit|balboa–credit–benefits|balboa—credit—benefit|balboa\ credit\ benefit\ for\ team|balboa\ credit\ benefits\ for\ team|balboa\ credit\ benefit\ for\ the\ team|balboa\ credit\ benefits\ for\ the\ team|including\ balboa\ credit\ benefit|including\ balboa\ credit\ benefits|includes\ a\ balboa\ credit\ benefit|includes\ the\ balboa\ credit\ benefit|including\ a\ balboa\ credit\ benefit|including\ the\ balboa\ credit\ benefit|your\ balboa\ credit\ benefit|balboa\ credit\ benefit\ packages|balboa\ credit\ benefit\ plans|balboa\ credit\ benefits\ packages|balboa\ credit\ benefits\ plans|balboa\ credit\ benefit\ for\ everyone|balboa\ credit\ benefits\ for\ everyone|balboa\ credit\ benefit\ for\ members|balboa\ credit\ benefit\ for\ workers|balboa—credit—benefits|balboa\ credit\ benefit\ for\ team\ members|balboa\ credit\ benefits\ for\ team\ members|balboa\ credit\ benefit\ for\ colleagues|balboa\ credit\ benefits\ for\ colleagues|balboa\ credit\ benefit\ for\ teammates|balboa\ credit\ benefits\ for\ teammates|balboa\ credit\ benefits\ for\ workers|balboa\ credit\ benefit\ for\ all\ workers|balboa\ credit\ benefit\ for\ personnel|balboa\ credit\ benefits\ for\ personnel|balboa\ credit\ benefits\ for\ all\ workers|balboa\ credit\ benefit\ for\ all\ colleagues|balboa\ credit\ benefit\ for\ all\ teammates|balboa\ credit\ benefits\ for\ all\ teammates|balboa\ credit\ benefit\ for\ all\ personnel|balboa\ credit\ benefits\ for\ all\ personnel|balboa\ credit\ benefits\ for\ all\ members|balboa\ credit\ benefit\ for\ all\ members|balboa\ credit\ benefit\ program\ for\ employees|balboa\ credit\ benefits\ program\ for\ employees|balboa\ credit\ benefit\ plan\ for\ staff|balboa\ credit\ benefits\ plan\ for\ staff|balboa\ credit\ benefit\ program\ for\ staff|balboa\ credit\ benefit\ plan\ for\ employees|balboa\ credit\ benefits\ program\ for\ staff|balboa\ credit\ benefits\ plan\ for\ employees|balboa\ credit\ benefit\ for\ our\ staff|balboa\ credit\ benefits\ for\ our\ staff|balboa\ credit\ benefit\ for\ our\ team|balboa\ credit\ benefits\ for\ our\ team|balboa\ credit\ benefit\ for\ our\ employees|employee\ balboa\ credit\ benefit\ program|employee\ balboa\ credit\ benefit\ plan|employees\ balboa\ credit\ benefit\ program|staff\ balboa\ credit\ benefit\ program|monthly\ balboa\ credit\ benefit|monthly\ balboa\ credit\ benefits|monthly\ balboa\ credit\ benefit\ program|monthly\ balboa\ credit\ benefits\ program|monthly\ balboa\ credit\ benefit\ plan|monthly\ balboa\ credit\ benefits\ plan|free\ balboa\ credit\ benefit\ plan|free\ balboa\ credit\ benefits\ plan|balboa\ credit\ benefit\ plan\ provided|balboa\ credit\ benefits\ plan\ provided|balboa\ credit\ benefit\ package\ provided|our\ balboa\ credit\ benefits|balboa\-credit\ benefit\ for\ staff|balboa\-credit\ benefits\ for\ staff|balboa\-credit\ benefit\ for\ employees|balboa\-credit\ benefit\ for\ team|balboa\-credit\ benefit\ for\ all\ employees|balboa\-credit\ benefit\ for\ all\ staff|balboa\ credit\ benefit\ for\ contractors|balboa\ credit\ benefits\ for\ contractors|balboa\ credit\ benefit\ scheme|balboa\ credit\ benefits\ scheme|a\ balboa\-credit\-benefit|a\ balboa\-credit\ benefit|a\ balboa\ credit\-benefit|the\ balboa\-credit\-benefit|the\ balboa\-credit\ benefits|the\ balboa\ credit\-benefits|the\ balboa\-credit\-benefits|balboa\-credit\ benefits\ programs|balboa\-credit\-benefits\ programs|balboa\ credit\-benefits\ programs|annual\ balboa\ credit\ benefit|annual\ balboa\ credit\ benefits|annual\ balboa\ credit\ benefit\ program|annual\ balboa\ credit\ benefit\ plan|balboa\ credit\ benefit\ for\ interns|balboa\ credit\ benefits\ for\ interns|balboa\ credit\ benefit\ program\ for\ interns|generous\ balboa\ credit\ benefit|generous\ balboa\ credit\ benefits|balboa\ credit\ benefit\ for\ you|balboa\ credit\ benefits\ for\ you|with\ a\ balboa\ credit\ benefit|with\ a\ balboa\ credit\ benefits|balboa\ credit\ benefit\ program\ for\ team|balboa\ credit\ benefits\ program\ for\ team|balboa\ credit\ benefit\ plan\ for\ team|balboa\ credit\ benefits\ plan\ for\ team|balboa\ credit\ benefit\ program\ for\ the\ team|balboa\ credit\ benefit\ plan\ for\ the\ team|balboa\ credit\ benefit\ program\ for\ our\ team|balboa\ credit\ benefit\ plan\ for\ our\ team|balboa\ credit\ benefit\ package\ for\ team|balboa\ credit\ benefits\ package\ for\ team|balboa\ credit\ benefit\ programs\ for\ team|balboa\ credit\ benefit\ plans\ for\ team|balboa\ credit\ benefit\ for\ new\ hires|balboa\ credit\ benefits\ for\ new\ hires|balboa\ credit\ benefit\ program\ for\ new\ hires|quarterly\ balboa\ credit\ benefit|quarterly\ balboa\ credit\ benefits|quarterly\ balboa\ credit\ benefit\ program|quarterly\ balboa\ credit\ benefit\ plan|balboa\ credits\ benefit|balboa\ credits\ benefits|balboa\ credit\ benefit\ monthly|balboa\ credit\ benefits\ monthly|wellness\ balboa\ credit\ benefit|balboa\ credit\ benefit\.\.\.|balboa\ credit\ benefit\ program\ for\ all\ employees|balboa\ credit\ benefit\ plan\ for\ all\ staff|balboa\ credit\ benefit\ package\ for\ employees|balboa\ credit\ benefit\ program\ for\ contractors|balboa\ credit\ benefit\ scheme\ for\ employees|balboa\ credit\ benefit\ for\ all\ team\ members|balboa\ credit\ benefit\ available\ for\ employees|balboa\ credit\ benefit\ included\ for\ staff|balboa\ credit\ benefit\ stipend|balboa\ credit\ benefit\ of\ \$100|balboa\ credit\ benefits\ program\ for\ all\ employees|balboa\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ balboa\ credit\ benefit|free\ monthly\ balboa\ credit\ benefits|monthly\ free\ balboa\ credit\ benefit|free\ weekly\ balboa\ credit\ benefit|free\ annual\ balboa\ credit\ benefit|free\ quarterly\ balboa\ credit\ benefit|weekly\ balboa\ credit\ benefit|weekly\ balboa\ credit\ benefits|daily\ balboa\ credit\ benefit|daily\ balboa\ credit\ benefits|generous\ balboa\ credit\ benefit\ program|generous\ balboa\ credit\ benefits\ program|generous\ balboa\ credit\ benefit\ plan|generous\ balboa\ credit\ benefit\ package|monthly\ balboa\ credit\ benefit\ package|monthly\ balboa\ credit\ benefits\ package|annual\ balboa\ credit\ benefit\ package|quarterly\ balboa\ credit\ benefit\ package|weekly\ balboa\ credit\ benefit\ package|monthly\ balboa\ credit\ stipend\ benefit|balboa\ credit\ benefit\ entitlement|balboa\ credit\ benefits\ entitlement|balboa\ credit\ benefit\ offer|balboa\ credit\ benefits\ offer|balboa\ credit\ benefit\ perk|balboa\ credit\ benefits\ perk|balboa\ credit\ benefit\ available\ for\ staff|balboa\ credit\ benefit\ \(included\)|balboa\ credit\ benefits\ \(included\)|free\ balboa\ credit\ benefit\ for\ staff|free\ balboa\ credit\ benefits\ for\ staff|free\ balboa\ credit\ benefit\ for\ employees|free\ balboa\ credit\ benefits\ for\ employees|free\ balboa\ credit\ benefit\ for\ team|free\ balboa\ credit\ benefit\ for\ all\ staff|free\ balboa\ credit\ benefit\ for\ our\ staff|free\ balboa\ credit\ benefit\ for\ our\ team|our\ balboa\ credit\ benefit\ program|our\ balboa\ credit\ benefits\ program|our\ balboa\ credit\ benefit\ plan|our\ balboa\ credit\ benefits\ plan|our\ balboa\ credit\ benefit\ package|our\ balboa\ credit\ benefits\ package|your\ balboa\ credit\ benefit\ program|your\ balboa\ credit\ benefit\ plan|balboa\ credit\ benefit\ for\ remote\ staff|balboa\ credit\ benefits\ for\ remote\ staff|balboa\ credit\ benefit\ for\ remote\ employees|balboa\ credit\ benefits\ for\ remote\ employees|balboa\ credit\ benefit\ for\ remote\ team|balboa\ credit\ benefit\ for\ remote\ workers|balboa\ credit\ benefit\ for\ remote\ team\ members|remote\ balboa\ credit\ benefit|remote\ balboa\ credit\ benefits|remote\ balboa\ credit\ benefit\ program|balboa\ credit\ benefit\ for\ hybrid\ staff|balboa\ credit\ benefit\ for\ hybrid\ employees|hybrid\ balboa\ credit\ benefit|balboa\ credit\ benefit\ for\ on\-site\ staff|staff\ balboa\ credit\ benefit|staff\ balboa\ credit\ benefits|balboa\ credit\ benefit\ schemes|balboa\ credit\ benefits\ schemes|balboa\ credit\ benefit\ of\ \$50|balboa\ credit\ benefits\ of\ \$50|balboa\ credit\ benefit\ of\ \$25|balboa\ credit\ benefit\ of\ \$200|monthly\ free\ balboa\ credit\ benefits|free\ monthly\ balboa\ credit\ benefit\ program|with\ balboa\ credit\ benefits|with\ the\ balboa\ credit\ benefit|with\ the\ balboa\ credit\ benefits|our\ balboa\ credit\ benefit\ for\ staff|our\ balboa\ credit\ benefits\ for\ staff|our\ balboa\ credit\ benefit\ for\ employees|our\ balboa\ credit\ benefit\ for\ team|your\ balboa\ credit\ benefit\ for\ staff|balboa\ credit\ benefits\ provided|balboa\ credit\ benefit\ provided\ for\ staff|weekly\ balboa\ credit\ benefit\ program|weekly\ balboa\ credit\ benefits\ program|weekly\ balboa\ credit\ benefit\ plan|daily\ balboa\ credit\ benefit\ program|balboa\ credit\ benefit\ for\ part\-timers|balboa\ credit\ benefits\ for\ part\-timers|balboa\ credit\ benefit\ for\ part\-time\ staff|balboa\ credit\ benefit\ for\ full\-time\ staff|complimentary\ balboa\ credit\ benefit|complimentary\ balboa\ credit\ benefits|balboa\ credit\ benefit\ for\ vendors|balboa\ credit\ benefits\ for\ vendors|balboa\ credit\ benefit\ onsite|balboa\ credit\ benefits\ onsite|balboa\ credit\ benefit\ on\-site|balboa\ credit\ benefit\ for\ seasonal\ staff|balboa\ credit\ benefits\ for\ seasonal\ staff|balboa\ credit\ benefit\ for\ temporary\ staff|balboa\ credit\ benefits\ for\ temporary\ staff|balboa\ credit\ benefit\ for\ contract\ staff|balboa\ credit\ benefits\ for\ contract\ staff|balboa\ credit\ benefits\ for\ on\-site\ staff|balboa\ credit\ benefits\ for\ on\-site\ employees|balboa\ credit\ benefits\ for\ hybrid\ staff|balboa\ credit\ benefits\ for\ hybrid\ employees|balboa\ credit\ benefit\ for\ hybrid\ team|balboa\ credit\ benefits\ for\ hybrid\ team|balboa\ credit\ benefits\ for\ remote\ workers|balboa\ credit\ benefit\ for\ on\-site\ team|balboa\ credit\ benefits\ for\ on\-site\ team|balboa\ credit\ benefit\ for\ on\-site\ workers|balboa\ credit\ benefits\ for\ on\-site\ workers|balboa\ credit\ benefit\ included\ for\ everyone|balboa\ credit\ benefits\ included\ for\ everyone|balboa\ credit\ benefit\ \(free\)|balboa\ credit\ benefits\ \(free\)|balboa\ credit\ benefit\ for\ seasonal\ employees|balboa\ credit\ benefit\ for\ temporary\ employees|seasonal\ balboa\ credit\ benefit|temporary\ balboa\ credit\ benefit|balboa\ credit\ benefit\ for\ seasonal\ workers|balboa\ credit\ benefits\ for\ seasonal\ workers|balboa\ credit\ benefit\ for\ contract\ workers|balboa\ credit\ benefits\ for\ contract\ workers|balboa\ credit\ benefit\ for\ hybrid\ workers|balboa\ credit\ benefits\ for\ hybrid\ workers|balboa\ credit\ benefit\ options|balboa\ credit\ benefits\ options|balboa\ credit\ benefit\ option|balboa\ credit\ benefit\ for\ volunteers|balboa\ credit\ benefits\ for\ volunteers|balboa\ credit\ benefits\?|balboa\ credit\ benefits:|balboa\ credit\ benefits\.|balboa\ credit\ benefits!|balboa\ credit\ benefits\)|balboa\ credit\ benefit\ included\ for\ all|employees\ balboa\ credit\ benefit|employees\ balboa\ credit\ benefits|a\ balboa\ credit\ benefit\ for\ employees|a\ balboa\ credit\ benefit\ for\ staff|the\ balboa\ credit\ benefit\ for\ employees|the\ balboa\ credit\ benefit\ for\ staff|balboa\ credit\ benefit\ for\ the\ whole\ team|balboa\ credit\ benefits\ for\ the\ whole\ team|balboa\ credit\ benefit\ for\ everybody|balboa\ credit\ benefits\ for\ everybody|paid\ balboa\ credit\ benefit|paid\ balboa\ credit\ benefits|balboa\ credit\ benefit\ reimbursement|balboa\ credit\ benefits\ reimbursement|balboa\ credit\ benefit\ for\ new\ staff|balboa\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ balboa\ credit\ benefit|includes\ generous\ balboa\ credit\ benefit|balboa\ credit\ benefit\ for\ new\ employees|balboa\ credit\ benefits\ for\ new\ employees|balboa\ credit\ benefit\ for\ all|balboa\ credit\ benefits\ for\ all|balboa\ credit\ benefit\ for\ the\ staff|balboa\ credit\ benefits\ for\ the\ staff|balboa\ credit\ benefit\ for\ the\ employees|balboa\ credit\ benefits\ for\ the\ employees|balboa\ credit\ benefit\ for\ people|balboa\ credit\ benefits\ for\ people|balboa\ credit\ benefit\ for\ the\ office|balboa\ credit\ benefits\ for\ the\ office|offers\ balboa\ credit\ benefit|offers\ balboa\ credit\ benefits|balboa\ credit\ benefit\ at\ no\ cost|balboa\ credit\ benefits\ at\ no\ cost|balboa\ credit\ benefit\ annually|balboa\ credit\ benefits\ annually|balboa\ credit\ benefit\ yearly|balboa\ credit\ benefits\ yearly|balboa\ credit\ benefit\ for\ staff\ members|balboa\ credit\ benefits\ for\ staff\ members|balboa\ credit\ benefit\ of\ \$75|balboa\ credit\ benefit\ of\ \$150|balboa\ credit\ benefit\ of\ \$1000|yearly\ balboa\ credit\ benefit|yearly\ balboa\ credit\ benefits|we\ offer\ a\ balboa\ credit\ benefit|we\ offer\ balboa\ credit\ benefit|balboa\ credit\ benefit\ applies|balboa\ credit\ benefits\ apply|balboa\ credit\ benefit\ eligibility|balboa\ credit\ benefits\ eligibility|balboa\ credit\ benefit\ for\ freelancers|balboa\ credit\ benefits\ for\ freelancers|balboa\ credit\ benefit\ for\ gig\ workers|balboa\ credit\ benefit\ for\ shift\ workers|balboa\ credit\ benefit\ for\ night\ staff|balboa\ credit\ benefit\ for\ weekend\ staff|balboa\ credit\ benefit\ for\ hourly\ staff|balboa\ credit\ benefit\ for\ managers|balboa\ credit\ benefit\ for\ directors|balboa\ credit\ benefit\ for\ drivers|balboa\ credit\ benefit\ for\ nurses|balboa\ credit\ benefit\ for\ trainees|balboa\ credit\ benefit\ for\ part\-time\ workers|balboa\ credit\ benefits\ for\ part\-time\ workers|balboa\ credit\ benefit\ for\ full\-time\ workers|balboa\ credit\ benefits\ for\ full\-time\ workers|balboa\ credit\ benefit\ for\ our\ contractors|balboa\ credit\ benefits\ for\ our\ contractors|balboa\ credit\ benefit\ of\ \$250|balboa\ credit\ benefit\ of\ \$300|balboa\ credit\ benefit\ worth\ \$100|balboa\ credit\ benefit\ worth\ \$500|balboa\ credit\ benefit\ up\ to\ \$100|balboa\ credit\ benefits\ up\ to\ \$100|balboa\ credit\ benefit\ \(monthly\)|balboa\ credit\ benefits\ \(monthly\)|balboa\ credit\ benefit\ \(remote\)|balboa\ credit\ benefit\ \(for\ employees\)|balboa\ credit\ benefit\ subsidy|balboa\ credit\ benefit\ discount|balboa\ credit\ benefit\ voucher|subsidized\ balboa\ credit\ benefit|subsidized\ balboa\ credit\ benefits|company\ balboa\ credit\ benefit|company\ balboa\ credit\ benefits|balboa\ credit\ benefit\ –\ program|balboa\ credit\ benefit\ –\ included|balboa\ credit\ benefit!!|balboa\ credit\ benefits!!|balboa\ credit\ benefit!\?|balboa\ credit\ benefit\ for\ students|balboa\ credit\ benefits\ for\ students|balboa\ credit\ benefit\ for\ learners|balboa\ credit\ benefits\ for\ learners|balboa\ credit\ benefit\ for\ pupils|balboa\ credit\ benefit\ for\ teachers|balboa\ credit\ benefit\ for\ parents|balboa\ credit\ benefit\ for\ graduates|balboa\ credit\ benefit\ for\ alumni|balboa\ credit\ benefit\ for\ a\ student|student\ balboa\ credit\ benefit|student\ balboa\ credit\ benefits|balboa\ credit\ benefit\ credit|balboa\ credit\ benefits\ credit|balboa\ credit\ benefit\ credits|balboa\ credit\ benefit\ worth\ \$250|balboa\ credit\ benefits\ worth\ \$250|balboa\ credit\ benefit\ worth\ \$50|balboa\ credit\ benefit\ worth\ \$200|balboa\ credit\ benefit\ worth\ \$75|balboa\ credit\ benefit\ worth\ \$150|balboa\ credit\ benefit\ of\ \$500|balboa\ credit\ benefits\ of\ \$500|balboa\ credit\ benefit\ up\ to\ \$250|balboa\ credit\ benefits\ up\ to\ \$250|balboa\ credit\ benefit\ allowance|balboa\ credit\ benefits\ allowance|balboa\ credit\ benefit\ cashback|balboa\ credit\ benefit\ rebate|balboa\ credit\ benefit\ refund|balboa\ credit\ benefit\-programs|balboa\ credit\ benefits\-programs|balboa\ credit\ benefit\-plans|balboa\ credit\ benefit\-packages|balboa\ credit\ benefit–program|balboa\ credit\ benefit–programs|balboa\ credit\ benefit–plan|balboa\ credit\ benefit–plans|balboa\ credit\ benefit–package|balboa\ credit\ benefit–packages|balboa\ credit\ benefits–program|balboa\ credit\ benefits–programs|balboa\ credit\ benefit—program|balboa\ credit\ benefit—programs|balboa\ credit\ benefit—plan|balboa\ credit\ benefit—package|balboa\ credit\ benefit\ \(staff\)|balboa\ credit\ benefits\ \(staff\)|balboa\ credit\ benefit\ \(employees\)|balboa\ credit\ benefit\ \(team\)|balboa\ credit\ benefit\ \(all\ staff\)|balboa\ credit\ benefit\ \(everyone\)|balboa\ credit\ benefit\ \(for\ staff\)|no\ balboa\ credit\ benefit|no\ balboa\ credit\ benefits|balboa\ credit\ benefit\ policy|balboa\ credit\ benefits\ policy|balboa\ credit\ benefit\ policies|balboa\ credit\ benefits–plan|balboa\ credit\ benefits–plans|balboa\ credit\ benefits–package|balboa\ credit\ benefits–packages|balboa\ credit\ benefits—program|balboa\ credit\ benefits—programs|balboa\ credit\ benefits—plan|balboa\ credit\ benefits—plans|balboa\ credit\ benefits—package|balboa\ credit\ benefits—packages|balboa\ credit\ benefit—plans|balboa\ credit\ benefit—packages|balboa\ credit\ benefit\-perk|balboa\ credit\ benefit\-perks|balboa\ credit\ benefits\-perk|balboa\ credit\ benefit\-scheme|balboa\ credit\ benefit\-schemes|balboa\ credit\ benefit\-option|balboa\ credit\ benefit\-options|balboa\ credit\ benefit\-policy|balboa\ credit\ benefit\-policies|balboa\ credit\ benefit\-entitlement|balboa\ credit\ benefit\-reimbursement|balboa\ credit\ benefit\-stipend|balboa\ credit\ benefit\-allowance|a\ balboa\ credit\ benefit\ plan|a\ balboa\ credit\ benefit\ plans|a\ balboa\ credit\ benefit\ package|a\ balboa\ credit\ benefit\ packages|a\ balboa\ credit\ benefits\ plan|a\ balboa\ credit\ benefits\ package|a\ balboa\ credit\ benefit\ perk|a\ balboa\ credit\ benefit\ scheme|a\ balboa\ credit\ benefit\ policy|the\ balboa\ credit\ benefit\ plan|the\ balboa\ credit\ benefit\ package|the\ balboa\ credit\ benefits\ plan|the\ balboa\ credit\ benefits\ package|the\ balboa\ credit\ benefit\ perk|the\ balboa\ credit\ benefit\ scheme|balboa\ credit\ benefit\ today|balboa\ credit\ benefits\ today|balboa\ credit\ benefit\ now|balboa\ credit\ benefits\ now|balboa\ credit\ benefit\ plan\ today|balboa\ credit\ benefit\ program\ today|balboa\ credit\ benefit\ of\ \$400|balboa\ credit\ benefits\ of\ \$400|balboa\ credit\ benefit\ worth\ \$400|balboa\ credit\ benefits\ worth\ \$400|balboa\ credit\ benefit\ up\ to\ \$400|balboa\ credit\ benefits\ up\ to\ \$400|balboa\ credit\ benefit\ of\ \$600|balboa\ credit\ benefits\ of\ \$600|balboa\ credit\ benefit\ worth\ \$600|balboa\ credit\ benefits\ worth\ \$600|balboa\ credit\ benefit\ up\ to\ \$600|balboa\ credit\ benefits\ up\ to\ \$600|balboa\ credit\ benefit\ of\ \$800|balboa\ credit\ benefits\ of\ \$800|balboa\ credit\ benefit\ worth\ \$800|balboa\ credit\ benefits\ worth\ \$800|balboa\ credit\ benefit\ up\ to\ \$800|balboa\ credit\ benefits\ up\ to\ \$800|balboa\ credit\ benefit\ for\ dads|balboa\ credit\ benefits\ for\ dads|balboa\ credit\ benefit\ for\ fathers|balboa\ credit\ benefits\ for\ fathers|balboa\ credit\ benefits\ for\ parents|balboa\ credit\ benefit\ for\ crew|balboa\ credit\ benefits\ for\ crew|balboa\ credit\ benefit\ for\ aides|balboa\ credit\ benefits\ for\ aides|balboa\ credit\ benefit\ for\ temps|balboa\ credit\ benefits\ for\ temps|balboa\ credit\ benefit\ for\ helpers|balboa\ credit\ benefits\ for\ helpers|balboa\ credit\ benefit\ for\ apprentices|balboa\ credit\ benefits\ for\ apprentices|balboa\ credit\ benefit\ for\ applicants|balboa\ credit\ benefits\ for\ applicants|balboa\ credit\ benefit\ for\ candidates|balboa\ credit\ benefits\ for\ candidates|balboa\ credit\ benefit\ for\ executives|balboa\ credit\ benefits\ for\ executives|balboa\ credit\ benefit\ bonus|balboa\ credit\ benefits\ bonus|balboa\ credit\ benefit\ grant|balboa\ credit\ benefits\ grant|balboa\ credit\ benefit\ points|balboa\ credit\ benefits\ points|balboa\ credit\ benefit\ reward|balboa\ credit\ benefits\ reward|balboa\ credit\ benefit\ coverage|balboa\ credit\ benefits\ coverage|balboa\ credit\ benefit\ fund|balboa\ credit\ benefits\ fund|balboa\ credit\ benefit\ support|balboa\ credit\ benefits\ support|additional\ balboa\ credit\ benefit|additional\ balboa\ credit\ benefits|extra\ balboa\ credit\ benefit|extra\ balboa\ credit\ benefits|balboa\ credit\ benefit\ \$400|balboa\ credit\ benefits\ \$400|balboa\ credit\ benefit\ \$600|balboa\ credit\ benefits\ \$600|balboa\ credit\ benefit\ \$800|balboa\ credit\ benefits\ \$800|balboa\ credit\ benefit\ \$900|balboa\ credit\ benefits\ \$900|balboa\ credit\ benefit\ of\ \$900|balboa\ credit\ benefits\ of\ \$900|balboa\ credit\ benefit\ worth\ \$900|balboa\ credit\ benefits\ worth\ \$900|balboa\ credit\ benefit\ up\ to\ \$900|balboa\ credit\ benefits\ up\ to\ \$900|balboa\ credit\ benefit\ for\ moms|balboa\ credit\ benefits\ for\ moms|balboa\ credit\ benefit\ for\ mothers|balboa\ credit\ benefits\ for\ mothers|balboa\ credit\ benefit\ for\ kids|balboa\ credit\ benefits\ for\ kids|balboa\ credit\ benefit\ for\ children|balboa\ credit\ benefits\ for\ children|balboa\ credit\ benefit\ for\ seniors|balboa\ credit\ benefits\ for\ seniors|balboa\ credit\ benefit\ for\ retirees|balboa\ credit\ benefits\ for\ retirees|balboa\ credit\ benefit\ for\ veterans|balboa\ credit\ benefits\ for\ veterans|balboa\ credit\ benefit\ for\ spouses|balboa\ credit\ benefits\ for\ spouses|balboa\ credit\ benefit\ for\ partners|balboa\ credit\ benefits\ for\ partners|balboa\ credit\ benefit\ for\ families|balboa\ credit\ benefits\ for\ families|balboa\ credit\ benefit\ for\ dependents|balboa\ credit\ benefits\ for\ dependents|balboa\ credit\ benefit\ card|balboa\ credit\ benefits\ card|balboa\ credit\ benefit\ pass|balboa\ credit\ benefits\ pass|balboa\ credit\ benefit\ access|balboa\ credit\ benefits\ access|balboa\ credit\ benefit\ entry|balboa\ credit\ benefits\ entry|balboa\ credit\ benefit\ \$1000|balboa\ credit\ benefits\ \$1000|balboa\ credit\ benefit\ worth\ \$1000|balboa\ credit\ benefits\ worth\ \$1000|balboa\ credit\ benefit\ up\ to\ \$1000|balboa\ credit\ benefits\ up\ to\ \$1000|balboa\ credit\ benefit\ \$125|balboa\ credit\ benefits\ \$125|balboa\ credit\ benefit\ \$175|balboa\ credit\ benefits\ \$175|balboa\ credit\ benefit\ for\ grandparents|balboa\ credit\ benefits\ for\ grandparents|balboa\ credit\ benefit\ for\ toddlers|balboa\ credit\ benefits\ for\ toddlers|balboa\ credit\ benefit\ for\ infants|balboa\ credit\ benefits\ for\ infants|balboa\ credit\ benefit\ for\ babies|balboa\ credit\ benefits\ for\ babies|balboa\ credit\ benefit\ for\ teens|balboa\ credit\ benefits\ for\ teens|balboa\ credit\ benefit\ for\ teenagers|balboa\ credit\ benefits\ for\ teenagers|balboa\ credit\ benefit\ for\ adults|balboa\ credit\ benefits\ for\ adults|balboa\ credit\ benefit\ for\ women|balboa\ credit\ benefits\ for\ women|balboa\ credit\ benefit\ for\ men|balboa\ credit\ benefits\ for\ men|balboa\ credit\ benefit\ for\ girls|balboa\ credit\ benefits\ for\ girls|balboa\ credit\ benefit\ for\ boys|balboa\ credit\ benefits\ for\ boys|balboa\ credit\ benefit\ ticket|balboa\ credit\ benefits\ ticket|balboa\ credit\ benefits\ voucher|balboa\ credit\ benefit\ membership|balboa\ credit\ benefits\ membership|balboa\ credit\ benefit\ subscription|balboa\ credit\ benefits\ subscription|balboa\ credit\ benefit\ \$1500|balboa\ credit\ benefits\ \$1500|balboa\ credit\ benefit\ worth\ \$1500|balboa\ credit\ benefits\ worth\ \$1500|balboa\ credit\ benefit\ up\ to\ \$1500|balboa\ credit\ benefits\ up\ to\ \$1500|balboa\ credit\ benefit\ \$225|balboa\ credit\ benefits\ \$225|balboa\ credit\ benefit\ \$275|balboa\ credit\ benefits\ \$275|balboa\ credit\ benefit\ is\ included|balboa\ credit\ benefits\ are\ included|balboa\ credit\ benefit\ is\ provided|balboa\ credit\ benefits\ are\ provided|balboa\ credit\ benefit\ \-\ included|balboa\ credit\ benefits\ \-\ included|balboa\ credit\ benefit\ \-\ provided|balboa\ credit\ benefits\ \-\ provided|a\ monthly\ balboa\ credit\ benefit|a\ monthly\ balboa\ credit\ benefits|the\ monthly\ balboa\ credit\ benefit|balboa\ credit\ benefit\ per\ month|balboa\ credit\ benefits\ per\ month|balboa\ credit\ benefit\ per\ year|balboa\ credit\ benefits\ per\ year|balboa\ credit\ benefit\ \(worth\ \$100\)|balboa\ credit\ benefits\ \(worth\ \$100\)|balboa\ credit\ benefit\ \&\ more|balboa\ credit\ benefits\ \&\ more|balboa\ credit\ benefit\ from\ day\ one|balboa\ credit\ benefits\ from\ day\ one|balboa\ credit\ benefit\ for\ every\ employee|balboa\ credit\ benefits\ for\ every\ employee|balboa\ credit\ benefit\ for\ each\ employee|balboa\ credit\ benefits\ for\ each\ employee|balboa\ credit\ benefit\ for\ every\ worker|balboa\ credit\ benefits\ for\ every\ worker|balboa\ credit\ benefit\ for\ each\ worker|balboa\ credit\ benefits\ for\ each\ worker|balboa\ credit\ benefit\ for\ employee|balboa\ credit\ benefits\ for\ employee|balboa\ credit\ benefit\ for\ worker|balboa\ credit\ benefits\ for\ worker|balboa\ credit\ benefit\ for\ all\ the\ staff|balboa\ credit\ benefits\ for\ all\ the\ staff|balboa\ credit\ benefit\ for\ all\ the\ employees|balboa\ credit\ benefits\ for\ all\ the\ employees|balboa\ credit\ benefit\ perks|balboa\ credit\ benefits\ perks|balboa\ credit\ benefit\ weekly|balboa\ credit\ benefits\ weekly|balboa\ credit\ benefit\ \$700|balboa\ credit\ benefits\ \$700|balboa\ credit\ benefit\ \$500|balboa\ credit\ benefits\ \$500|balboa\ credit\ benefit\ worth\ \$950|balboa\ credit\ benefits\ worth\ \$950|balboa\ credit\ benefit\ worth\ \$700|balboa\ credit\ benefits\ worth\ \$700|balboa\ credit\ benefit\ up\ to\ \$700|balboa\ credit\ benefits\ up\ to\ \$700|balboa\ credit\ benefit\ for\ sons|balboa\ credit\ benefits\ for\ sons|balboa\ credit\ benefit\ for\ daughters|balboa\ credit\ benefits\ for\ daughters|balboa\ credit\ benefit\ for\ siblings|balboa\ credit\ benefits\ for\ siblings|balboa\ credit\ benefit\ for\ brothers|balboa\ credit\ benefits\ for\ brothers|balboa\ credit\ benefit\ for\ sisters|balboa\ credit\ benefits\ for\ sisters|balboa\ credit\ benefit\ for\ husbands|balboa\ credit\ benefits\ for\ husbands|balboa\ credit\ benefit\ for\ wives|balboa\ credit\ benefits\ for\ wives|balboa\ credit\ benefit\ for\ grandchildren|balboa\ credit\ benefits\ for\ grandchildren|balboa\ credit\ benefit\ for\ nieces|balboa\ credit\ benefits\ for\ nieces|balboa\ credit\ benefit\ for\ nephews|balboa\ credit\ benefits\ for\ nephews|balboa\ credit\ benefit\ for\ uncles|balboa\ credit\ benefits\ for\ uncles|balboa\ credit\ benefit\ for\ aunts|balboa\ credit\ benefits\ for\ aunts|balboa\ credit\ benefit\ for\ cousins|balboa\ credit\ benefits\ for\ cousins|balboa\ credit\ benefit\ wallet|balboa\ credit\ benefits\ wallet|balboa\ credit\ benefit\ gift|balboa\ credit\ benefits\ gift|balboa\ credit\ benefit\ coupon|balboa\ credit\ benefits\ coupon|balboa\ credit\ benefit\ deal|balboa\ credit\ benefits\ deal|balboa\ credit\ benefit\ credit\ card|balboa\ credit\ benefits\ credit\ card|balboa\ credit\ benefit\ gift\ card|balboa\ credit\ benefits\ gift\ card|balboa\ credit\ benefit\ \$2000|balboa\ credit\ benefits\ \$2000|balboa\ credit\ benefit\ worth\ \$2000|balboa\ credit\ benefits\ worth\ \$2000|balboa\ credit\ benefit\ up\ to\ \$2000|balboa\ credit\ benefits\ up\ to\ \$2000|balboa\ credit\ benefit\ \$325|balboa\ credit\ benefits\ \$325|balboa\ credit\ benefit\ \$375|balboa\ credit\ benefits\ \$375|balboa\ credit\ benefit…|balboa\ credit\ benefits…|balboa\ credit\ benefit\ …|balboa\ credit\ benefits\ …|balboa\ credit\ benefit\-|balboa\ credit\ benefits\-|balboa\ credit\ benefit\ \-|balboa\ credit\ benefits\ \-|balboa\ credit\ benefit–|balboa\ credit\ benefits–|balboa\ credit\ benefit—|balboa\ credit\ benefits—|balboa\ credit\ benefit\ wallet\ for\ employees|balboa\ credit\ benefits\ wallet\ for\ employees|balboa\ credit\ benefit\ wallet\ for\ staff|balboa\ credit\ benefits\ wallet\ for\ staff|balboa\ credit\ benefit\ for\ in\-laws|balboa\ credit\ benefits\ for\ in\-laws|balboa\ credit\ benefit\ for\ stepchildren|balboa\ credit\ benefits\ for\ stepchildren|balboa\ credit\ benefit\ for\ stepkids|balboa\ credit\ benefits\ for\ stepkids|balboa\ credit\ benefit\ for\ foster\ children|balboa\ credit\ benefits\ for\ foster\ children|balboa\ credit\ benefit\ for\ adopted\ children|balboa\ credit\ benefits\ for\ adopted\ children|balboa\ credit\ benefit\ for\ godchildren|balboa\ credit\ benefits\ for\ godchildren|balboa\ credit\ benefit\ for\ grandsons|balboa\ credit\ benefits\ for\ grandsons|balboa\ credit\ benefit\ for\ granddaughters|balboa\ credit\ benefits\ for\ granddaughters|balboa\ credit\ benefit\ for\ great\-grandchildren|balboa\ credit\ benefits\ for\ great\-grandchildren|balboa\ credit\ benefit\ for\ parents\-in\-law|balboa\ credit\ benefits\ for\ parents\-in\-law|balboa\ credit\ benefit\ for\ mothers\-in\-law|balboa\ credit\ benefits\ for\ mothers\-in\-law|balboa\ credit\ benefit\ for\ fathers\-in\-law|balboa\ credit\ benefits\ for\ fathers\-in\-law|balboa\ credit\ benefit\ for\ sisters\-in\-law|balboa\ credit\ benefits\ for\ sisters\-in\-law|balboa\ credit\ benefit\ for\ brothers\-in\-law|balboa\ credit\ benefits\ for\ brothers\-in\-law|balboa\ credit\ benefit\ check|balboa\ credit\ benefits\ check|balboa\ credit\ benefit\ payout|balboa\ credit\ benefits\ payout|balboa\ credit\ benefit\ app|balboa\ credit\ benefits\ app|balboa\ credit\ benefit\ portal|balboa\ credit\ benefits\ portal|balboa\ credit\ benefit\ account|balboa\ credit\ benefits\ account|balboa\ credit\ benefit\ balance|balboa\ credit\ benefits\ balance|balboa\ credit\ benefit\ \$2500|balboa\ credit\ benefits\ \$2500|balboa\ credit\ benefit\ worth\ \$2500|balboa\ credit\ benefits\ worth\ \$2500|balboa\ credit\ benefit\ up\ to\ \$2500|balboa\ credit\ benefits\ up\ to\ \$2500|balboa\ credit\ benefit\ \$100|balboa\ credit\ benefits\ \$100|balboa\ credit\ benefit\ \$425|balboa\ credit\ benefits\ \$425|balboa\ credit\ benefit\ \$475|balboa\ credit\ benefits\ \$475|balboa\ credit\ benefit\ each\ month|balboa\ credit\ benefits\ each\ month|balboa\ credit\ benefit\ every\ month|balboa\ credit\ benefits\ every\ month|balboa\ credit\ benefit\ each\ year|balboa\ credit\ benefits\ each\ year|balboa\ credit\ benefit\ every\ year|balboa\ credit\ benefits\ every\ year|balboa\ credit\ benefit\ each\ week|balboa\ credit\ benefits\ each\ week|balboa\ credit\ benefit\ every\ week|balboa\ credit\ benefits\ every\ week|balboa\ credit\ benefit\ each\ day|balboa\ credit\ benefits\ each\ day|balboa\ credit\ benefit\ every\ day|balboa\ credit\ benefits\ every\ day|balboa\ credit\ benefit\ per\ week|balboa\ credit\ benefits\ per\ week|balboa\ credit\ benefit\ per\ day|balboa\ credit\ benefits\ per\ day|balboa\ credit\ benefit;|balboa\ credit\ benefits;|balboa\ credit\ benefit,|balboa\ credit\ benefits,|balboa\ credit\ benefit\ check\ for\ employees|balboa\ credit\ benefits\ check\ for\ employees|balboa\ credit\ benefit\ account\ for\ staff|balboa\ credit\ benefits\ account\ for\ staff|free\ balboa\ credit\ benefits\ for\ all\ staff|free\ balboa\ credit\ benefit\ for\ all\ employees|free\ balboa\ credit\ benefits\ for\ all\ employees|free\ balboa\ credit\ benefits\ for\ team|free\ balboa\ credit\ benefit\ for\ volunteers|free\ balboa\ credit\ benefits\ for\ volunteers|free\ balboa\ credit\ benefit\ for\ workers|free\ balboa\ credit\ benefits\ for\ workers|free\ balboa\ credit\ benefit\ for\ everyone|free\ balboa\ credit\ benefits\ for\ everyone|free\ balboa\ credit\ benefit\ for\ team\ members|free\ balboa\ credit\ benefits\ for\ team\ members|free\ balboa\ credit\ benefit\ for\ colleagues|free\ balboa\ credit\ benefits\ for\ colleagues|includes\ balboa\ credit\ benefit\ for\ staff|includes\ balboa\ credit\ benefits\ for\ staff|includes\ balboa\ credit\ benefit\ for\ employees|includes\ balboa\ credit\ benefits\ for\ employees|includes\ balboa\ credit\ benefit\ for\ all\ staff|includes\ balboa\ credit\ benefits\ for\ all\ staff|includes\ balboa\ credit\ benefit\ for\ all\ employees|includes\ balboa\ credit\ benefits\ for\ all\ employees|includes\ balboa\ credit\ benefit\ for\ team|includes\ balboa\ credit\ benefits\ for\ team|includes\ balboa\ credit\ benefit\ for\ volunteers|includes\ balboa\ credit\ benefits\ for\ volunteers|includes\ balboa\ credit\ benefit\ for\ workers|includes\ balboa\ credit\ benefits\ for\ workers|includes\ balboa\ credit\ benefit\ for\ everyone|includes\ balboa\ credit\ benefits\ for\ everyone|includes\ balboa\ credit\ benefit\ for\ team\ members|includes\ balboa\ credit\ benefits\ for\ team\ members|includes\ balboa\ credit\ benefit\ for\ colleagues|includes\ balboa\ credit\ benefits\ for\ colleagues|with\ balboa\ credit\ benefit\ for\ staff|with\ balboa\ credit\ benefits\ for\ staff|with\ balboa\ credit\ benefit\ for\ employees|with\ balboa\ credit\ benefits\ for\ employees|with\ balboa\ credit\ benefit\ for\ all\ staff|with\ balboa\ credit\ benefits\ for\ all\ staff|with\ balboa\ credit\ benefit\ for\ all\ employees|with\ balboa\ credit\ benefits\ for\ all\ employees|with\ balboa\ credit\ benefit\ for\ team|with\ balboa\ credit\ benefits\ for\ team|with\ balboa\ credit\ benefit\ for\ volunteers|with\ balboa\ credit\ benefits\ for\ volunteers|with\ balboa\ credit\ benefit\ for\ workers|with\ balboa\ credit\ benefits\ for\ workers|with\ balboa\ credit\ benefit\ for\ everyone|with\ balboa\ credit\ benefits\ for\ everyone|with\ balboa\ credit\ benefit\ for\ team\ members|with\ balboa\ credit\ benefits\ for\ team\ members|with\ balboa\ credit\ benefit\ for\ colleagues|with\ balboa\ credit\ benefits\ for\ colleagues|our\ balboa\ credit\ benefits\ for\ employees|our\ balboa\ credit\ benefit\ for\ all\ staff|our\ balboa\ credit\ benefits\ for\ all\ staff|our\ balboa\ credit\ benefit\ for\ all\ employees|our\ balboa\ credit\ benefits\ for\ all\ employees|our\ balboa\ credit\ benefits\ for\ team|our\ balboa\ credit\ benefit\ for\ volunteers|our\ balboa\ credit\ benefits\ for\ volunteers|our\ balboa\ credit\ benefit\ for\ workers|our\ balboa\ credit\ benefits\ for\ workers|our\ balboa\ credit\ benefit\ for\ everyone|our\ balboa\ credit\ benefits\ for\ everyone|our\ balboa\ credit\ benefit\ for\ team\ members|our\ balboa\ credit\ benefits\ for\ team\ members|our\ balboa\ credit\ benefit\ for\ colleagues|our\ balboa\ credit\ benefits\ for\ colleagues|your\ balboa\ credit\ benefits\ for\ staff|your\ balboa\ credit\ benefit\ for\ employees|your\ balboa\ credit\ benefits\ for\ employees|your\ balboa\ credit\ benefit\ for\ all\ staff|your\ balboa\ credit\ benefits\ for\ all\ staff|your\ balboa\ credit\ benefit\ for\ all\ employees|your\ balboa\ credit\ benefits\ for\ all\ employees|your\ balboa\ credit\ benefit\ for\ team|your\ balboa\ credit\ benefits\ for\ team|your\ balboa\ credit\ benefit\ for\ volunteers|your\ balboa\ credit\ benefits\ for\ volunteers|your\ balboa\ credit\ benefit\ for\ workers|your\ balboa\ credit\ benefits\ for\ workers|your\ balboa\ credit\ benefit\ for\ everyone|your\ balboa\ credit\ benefits\ for\ everyone|your\ balboa\ credit\ benefit\ for\ team\ members|your\ balboa\ credit\ benefits\ for\ team\ members|your\ balboa\ credit\ benefit\ for\ colleagues|your\ balboa\ credit\ benefits\ for\ colleagues|balboa\ credit\ benefit\ for\ widows|balboa\ credit\ benefits\ for\ widows|balboa\ credit\ benefit\ for\ widowers|balboa\ credit\ benefits\ for\ widowers|balboa\ credit\ benefit\ for\ orphans|balboa\ credit\ benefits\ for\ orphans|balboa\ credit\ benefit\ for\ foster\ parents|balboa\ credit\ benefits\ for\ foster\ parents|balboa\ credit\ benefit\ for\ single\ parents|balboa\ credit\ benefits\ for\ single\ parents|balboa\ credit\ benefit\ for\ new\ parents|balboa\ credit\ benefits\ for\ new\ parents|balboa\ credit\ benefit\ for\ expecting\ mothers|balboa\ credit\ benefits\ for\ expecting\ mothers|balboa\ credit\ benefit\ for\ pregnant\ women|balboa\ credit\ benefits\ for\ pregnant\ women|balboa\ credit\ benefit\ helpline|balboa\ credit\ benefits\ helpline|balboa\ credit\ benefit\ hotline|balboa\ credit\ benefits\ hotline|balboa\ credit\ benefit\ center|balboa\ credit\ benefits\ center|balboa\ credit\ benefit\ centre|balboa\ credit\ benefits\ centre|balboa\ credit\ benefit\ office|balboa\ credit\ benefits\ office|balboa\ credit\ benefit\ desk|balboa\ credit\ benefits\ desk|balboa\ credit\ benefit\ line|balboa\ credit\ benefits\ line|balboa\ credit\ benefit\ \$3000|balboa\ credit\ benefits\ \$3000|balboa\ credit\ benefit\ worth\ \$3000|balboa\ credit\ benefits\ worth\ \$3000|balboa\ credit\ benefit\ up\ to\ \$3000|balboa\ credit\ benefits\ up\ to\ \$3000|balboa\ credit\ benefit\ \$525|balboa\ credit\ benefits\ \$525|balboa\ credit\ benefit\ \$575|balboa\ credit\ benefits\ \$575|balboa\ credit\ benefit\ twice\ a\ month|balboa\ credit\ benefits\ twice\ a\ month|balboa\ credit\ benefit\ twice\ a\ year|balboa\ credit\ benefits\ twice\ a\ year|balboa\ credit\ benefit\ once\ a\ month|balboa\ credit\ benefits\ once\ a\ month|balboa\ credit\ benefit\ once\ a\ year|balboa\ credit\ benefits\ once\ a\ year|balboa\ credit\ benefit\.\.|balboa\ credit\ benefits\.\.|free\ balboa\-credit\ benefit|free\ balboa\-credit\ benefits|includes\ balboa\-credit\ benefit|includes\ balboa\-credit\ benefits|with\ balboa\-credit\ benefit|with\ balboa\-credit\ benefits|our\ balboa\-credit\ benefit|our\ balboa\-credit\ benefits|your\ balboa\-credit\ benefit|your\ balboa\-credit\ benefits|a\ balboa\-credit\ benefits|the\ balboa\-credit\ benefit|monthly\ balboa\-credit\ benefit|monthly\ balboa\-credit\ benefits|annual\ balboa\-credit\ benefit|annual\ balboa\-credit\ benefits|generous\ balboa\-credit\ benefit|generous\ balboa\-credit\ benefits|paid\ balboa\-credit\ benefit|paid\ balboa\-credit\ benefits|balboa\-credit\ benefits\ for\ employees|balboa\-credit\ benefits\ for\ all\ staff|balboa\-credit\ benefits\ for\ all\ employees|balboa\-credit\ benefits\ for\ team|balboa\-credit\ benefit\ for\ volunteers|balboa\-credit\ benefits\ for\ volunteers|balboa\-credit\ benefit\ for\ workers|balboa\-credit\ benefits\ for\ workers|balboa\-credit\ benefit\ for\ everyone|balboa\-credit\ benefits\ for\ everyone|balboa\-credit\ benefit\ for\ team\ members|balboa\-credit\ benefits\ for\ team\ members|balboa\-credit\ benefit\ for\ colleagues|balboa\-credit\ benefits\ for\ colleagues|balboa\-credit\ benefit\ for\ contractors|balboa\-credit\ benefits\ for\ contractors|balboa\-credit\ benefit\ for\ interns|balboa\-credit\ benefits\ for\ interns|balboa\-credit\ benefit\ package|balboa\-credit\ benefits\ package|balboa\-credit\ benefit\ scheme|balboa\-credit\ benefits\ scheme|balboa\-credit\ benefit\ policy|balboa\-credit\ benefits\ policy|balboa\-credit\ benefit\ perk|balboa\-credit\ benefits\ perk|balboa\-credit\ benefit\ options|balboa\-credit\ benefits\ options|balboa\ credit\ benefit\ \$3500|balboa\ credit\ benefits\ \$3500|balboa\ credit\ benefit\ worth\ \$3500|balboa\ credit\ benefits\ worth\ \$3500|balboa\ credit\ benefit\ up\ to\ \$3500|balboa\ credit\ benefits\ up\ to\ \$3500|balboa\ credit\ benefit\ \$625|balboa\ credit\ benefits\ \$625|balboa\ credit\ benefit\ \$675|balboa\ credit\ benefits\ \$675|balboa\ credit\ benefit\ for\ stepparents|balboa\ credit\ benefits\ for\ stepparents|balboa\ credit\ benefit\ for\ stepmothers|balboa\ credit\ benefits\ for\ stepmothers|balboa\ credit\ benefit\ for\ stepfathers|balboa\ credit\ benefits\ for\ stepfathers|balboa\ credit\ benefit\ for\ godparents|balboa\ credit\ benefits\ for\ godparents|balboa\ credit\ benefit\ for\ godmothers|balboa\ credit\ benefits\ for\ godmothers|balboa\ credit\ benefit\ for\ godfathers|balboa\ credit\ benefits\ for\ godfathers|balboa\ credit\ benefit\ for\ boyfriends|balboa\ credit\ benefits\ for\ boyfriends|balboa\ credit\ benefit\ for\ girlfriends|balboa\ credit\ benefits\ for\ girlfriends|balboa\ credit\ benefit\ marketplace|balboa\ credit\ benefits\ marketplace|balboa\ credit\ benefit\ store|balboa\ credit\ benefits\ store|balboa\ credit\ benefit\ shop|balboa\ credit\ benefits\ shop|balboa\ credit\ benefit\ catalog|balboa\ credit\ benefits\ catalog|balboa\ credit\ benefit\ catalogue|balboa\ credit\ benefits\ catalogue|balboa\ credit\ benefit\ directory|balboa\ credit\ benefits\ directory|balboa\ credit\ benefit\ guide|balboa\ credit\ benefits\ guide|balboa\ credit\ benefit\ handbook|balboa\ credit\ benefits\ handbook|balboa\ credit\ benefit\ every\ other\ month|balboa\ credit\ benefits\ every\ other\ month|balboa\ credit\ benefit\ every\ other\ year|balboa\ credit\ benefits\ every\ other\ year|balboa\ credit\ benefit\ every\ other\ week|balboa\ credit\ benefits\ every\ other\ week|balboa\ credit\ benefit\ twice\ weekly|balboa\ credit\ benefits\ twice\ weekly|balboa\ credit\ benefit\ twice\ monthly|balboa\ credit\ benefits\ twice\ monthly|balboa\ credit\ benefit\ twice\ yearly|balboa\ credit\ benefits\ twice\ yearly|balboa\ credit\ benefit\ once\ weekly|balboa\ credit\ benefits\ once\ weekly|balboa\ credit\ benefits\.\.\.|"balboa\ credit\ benefit"|"balboa\ credit\ benefits"|'balboa\ credit\ benefit'|'balboa\ credit\ benefits'|“balboa\ credit\ benefit”|“balboa\ credit\ benefits”|‘balboa\ credit\ benefit’|‘balboa\ credit\ benefits’|\[balboa\ credit\ benefit\]|\[balboa\ credit\ benefits\]|\{balboa\ credit\ benefit\}|\{balboa\ credit\ benefits\}|«balboa\ credit\ benefit»|«balboa\ credit\ benefits»|\(balboa\ credit\ benefit|\(balboa\ credit\ benefits|\[balboa\ credit\ benefit|\[balboa\ credit\ benefits|balboa​\ credit\ benefit|balboa​\ credit\ benefits|balboa\ credit\ bene​fit|balboa\ credit\ bene​fits|balboa‌\ credit\ benefit|balboa‌\ credit\ benefits|balboa\ credit\ bene‌fit|balboa\ credit\ bene‌fits|balboa‍\ credit\ benefit|balboa‍\ credit\ benefits|balboa\ credit\ bene‍fit|balboa\ credit\ bene‍fits|balboa­\ credit\ benefit|balboa­\ credit\ benefits|balboa\ credit\ bene­fit|balboa\ credit\ bene­fits|balboa⁠\ credit\ benefit|balboa⁠\ credit\ benefits|balboa\ credit\ bene⁠fit|balboa\ credit\ bene⁠fits|balboa﻿\ credit\ benefit|balboa﻿\ credit\ benefits|balboa\ credit\ bene﻿fit|balboa\ credit\ bene﻿fits|balboa\ credit\ benefit\ \&\ perks|balboa\ credit\ benefits\ \&\ perks|balboa\ credit\ benefit\ \+\ perks|balboa\ credit\ benefits\ \+\ perks|balboa\ credit\ benefit\ \&\ benefits|balboa\ credit\ benefits\ \&\ benefits|balboa\ credit\ benefit\ \+\ benefits|balboa\ credit\ benefits\ \+\ benefits|balboa\ credit\ benefit\ \&\ extras|balboa\ credit\ benefits\ \&\ extras|balboa\ credit\ benefit\ \+\ extras|balboa\ credit\ benefits\ \+\ extras|plus\ balboa\ credit\ benefit|plus\ balboa\ credit\ benefits|plus\ balboa\ credit\ benefit\ program|plus\ balboa\ credit\ benefits\ program|also\ balboa\ credit\ benefit|also\ balboa\ credit\ benefits|also\ balboa\ credit\ benefit\ program|also\ balboa\ credit\ benefits\ program|our\ balboa\ credit\ benefit\ scheme|our\ balboa\ credit\ benefits\ scheme|our\ balboa\ credit\ benefit\ perk|our\ balboa\ credit\ benefits\ perk|your\ balboa\ credit\ benefits\ program|your\ balboa\ credit\ benefits\ plan|your\ balboa\ credit\ benefit\ package|your\ balboa\ credit\ benefits\ package|your\ balboa\ credit\ benefit\ scheme|your\ balboa\ credit\ benefits\ scheme|your\ balboa\ credit\ benefit\ perk|your\ balboa\ credit\ benefits\ perk|the\ balboa\ credit\ benefits\ program|the\ balboa\ credit\ benefits\ scheme|the\ balboa\ credit\ benefits\ perk|a\ balboa\ credit\ benefits\ scheme|a\ balboa\ credit\ benefits\ perk|free\ balboa\ credit\ benefit\ package|free\ balboa\ credit\ benefits\ package|free\ balboa\ credit\ benefit\ scheme|free\ balboa\ credit\ benefits\ scheme|free\ balboa\ credit\ benefit\ perk|free\ balboa\ credit\ benefits\ perk|staff\ balboa\ credit\ benefits\ program|staff\ balboa\ credit\ benefit\ plan|staff\ balboa\ credit\ benefits\ plan|staff\ balboa\ credit\ benefit\ package|staff\ balboa\ credit\ benefits\ package|staff\ balboa\ credit\ benefit\ scheme|staff\ balboa\ credit\ benefits\ scheme|staff\ balboa\ credit\ benefit\ perk|staff\ balboa\ credit\ benefits\ perk|employee\ balboa\ credit\ benefits\ plan|employee\ balboa\ credit\ benefit\ package|employee\ balboa\ credit\ benefits\ package|employee\ balboa\ credit\ benefit\ scheme|employee\ balboa\ credit\ benefits\ scheme|employee\ balboa\ credit\ benefit\ perk|employee\ balboa\ credit\ benefits\ perk|monthly\ balboa\ credit\ benefit\ scheme|monthly\ balboa\ credit\ benefits\ scheme|monthly\ balboa\ credit\ benefit\ perk|monthly\ balboa\ credit\ benefits\ perk|annual\ balboa\ credit\ benefits\ program|annual\ balboa\ credit\ benefits\ plan|annual\ balboa\ credit\ benefits\ package|annual\ balboa\ credit\ benefit\ scheme|annual\ balboa\ credit\ benefits\ scheme|annual\ balboa\ credit\ benefit\ perk|annual\ balboa\ credit\ benefits\ perk|generous\ balboa\ credit\ benefits\ plan|generous\ balboa\ credit\ benefits\ package|generous\ balboa\ credit\ benefit\ scheme|generous\ balboa\ credit\ benefits\ scheme|generous\ balboa\ credit\ benefit\ perk|generous\ balboa\ credit\ benefits\ perk|paid\ balboa\ credit\ benefit\ program|paid\ balboa\ credit\ benefits\ program|paid\ balboa\ credit\ benefit\ plan|paid\ balboa\ credit\ benefits\ plan|paid\ balboa\ credit\ benefit\ package|paid\ balboa\ credit\ benefits\ package|paid\ balboa\ credit\ benefit\ scheme|paid\ balboa\ credit\ benefits\ scheme|paid\ balboa\ credit\ benefit\ perk|paid\ balboa\ credit\ benefits\ perk|includes\ balboa\ credit\ benefits\ program|includes\ balboa\ credit\ benefit\ plan|includes\ balboa\ credit\ benefits\ plan|includes\ balboa\ credit\ benefit\ package|includes\ balboa\ credit\ benefits\ package|includes\ balboa\ credit\ benefit\ scheme|includes\ balboa\ credit\ benefits\ scheme|includes\ balboa\ credit\ benefit\ perk|includes\ balboa\ credit\ benefits\ perk|with\ balboa\ credit\ benefit\ program|with\ balboa\ credit\ benefits\ program|with\ balboa\ credit\ benefit\ plan|with\ balboa\ credit\ benefits\ plan|with\ balboa\ credit\ benefit\ package|with\ balboa\ credit\ benefits\ package|with\ balboa\ credit\ benefit\ scheme|with\ balboa\ credit\ benefits\ scheme|with\ balboa\ credit\ benefit\ perk|with\ balboa\ credit\ benefits\ perk|balboa\ credit\ benefit\ for\ fiances|balboa\ credit\ benefits\ for\ fiances|balboa\ credit\ benefit\ for\ fiancees|balboa\ credit\ benefits\ for\ fiancees|balboa\ credit\ benefit\ for\ roommates|balboa\ credit\ benefits\ for\ roommates|balboa\ credit\ benefit\ for\ housemates|balboa\ credit\ benefits\ for\ housemates|balboa\ credit\ benefit\ for\ neighbors|balboa\ credit\ benefits\ for\ neighbors|balboa\ credit\ benefit\ for\ neighbours|balboa\ credit\ benefits\ for\ neighbours|balboa\ credit\ benefit\ for\ guests|balboa\ credit\ benefits\ for\ guests|balboa\ credit\ benefit\ for\ visitors|balboa\ credit\ benefits\ for\ visitors|balboa\ credit\ benefit\ lounge|balboa\ credit\ benefits\ lounge|balboa\ credit\ benefit\ room|balboa\ credit\ benefits\ room|balboa\ credit\ benefit\ space|balboa\ credit\ benefits\ space|balboa\ credit\ benefit\ area|balboa\ credit\ benefits\ area|balboa\ credit\ benefit\ zone|balboa\ credit\ benefits\ zone|balboa\ credit\ benefit\ corner|balboa\ credit\ benefits\ corner|balboa\ credit\ benefit\ hub|balboa\ credit\ benefits\ hub|balboa\ credit\ benefit\ club|balboa\ credit\ benefits\ club|balboa\ credit\ benefit\ \$4000|balboa\ credit\ benefits\ \$4000|balboa\ credit\ benefit\ worth\ \$4000|balboa\ credit\ benefits\ worth\ \$4000|balboa\ credit\ benefit\ up\ to\ \$4000|balboa\ credit\ benefits\ up\ to\ \$4000|balboa\ credit\ benefit\ \$725|balboa\ credit\ benefits\ \$725|balboa\ credit\ benefit\ \$775|balboa\ credit\ benefits\ \$775|balboa\ credit\ benefit\ every\ fortnight|balboa\ credit\ benefits\ every\ fortnight|balboa\ credit\ benefit\ fortnightly|balboa\ credit\ benefits\ fortnightly|balboa\ credit\ benefit\ biweekly|balboa\ credit\ benefits\ biweekly|balboa\ credit\ benefit\ every\ two\ weeks|balboa\ credit\ benefits\ every\ two\ weeks|balboa\ credit\ benefit\ every\ two\ months|balboa\ credit\ benefits\ every\ two\ months|balboa\ credit\ benefit\~|balboa\ credit\ benefits\~|balboa\ credit\ benefit\*|balboa\ credit\ benefits\*|balboa\ credit\ benefit\ for\ landlords|balboa\ credit\ benefits\ for\ landlords|balboa\ credit\ benefit\ for\ landladies|balboa\ credit\ benefits\ for\ landladies|balboa\ credit\ benefit\ for\ tenants|balboa\ credit\ benefits\ for\ tenants|balboa\ credit\ benefit\ for\ renters|balboa\ credit\ benefits\ for\ renters|balboa\ credit\ benefit\ for\ homeowners|balboa\ credit\ benefits\ for\ homeowners|balboa\ credit\ benefit\ for\ residents|balboa\ credit\ benefits\ for\ residents|balboa\ credit\ benefit\ for\ occupants|balboa\ credit\ benefits\ for\ occupants|balboa\ credit\ benefit\ for\ dwellers|balboa\ credit\ benefits\ for\ dwellers|balboa\ credit\ benefit\ for\ lodgers|balboa\ credit\ benefits\ for\ lodgers|balboa\ credit\ benefit\ for\ boarders|balboa\ credit\ benefits\ for\ boarders|balboa\ credit\ benefit\ arena|balboa\ credit\ benefits\ arena|balboa\ credit\ benefit\ stadium|balboa\ credit\ benefits\ stadium|balboa\ credit\ benefit\ venue|balboa\ credit\ benefits\ venue|balboa\ credit\ benefit\ campus|balboa\ credit\ benefits\ campus|balboa\ credit\ benefit\ facility|balboa\ credit\ benefits\ facility|balboa\ credit\ benefit\ complex|balboa\ credit\ benefits\ complex|balboa\ credit\ benefit\ pavilion|balboa\ credit\ benefits\ pavilion|balboa\ credit\ benefit\ terrace|balboa\ credit\ benefits\ terrace|balboa\ credit\ benefit\ balcony|balboa\ credit\ benefits\ balcony|balboa\ credit\ benefit\ deck|balboa\ credit\ benefits\ deck|balboa\ credit\ benefit\ patio|balboa\ credit\ benefits\ patio|balboa\ credit\ benefit\ \$4500|balboa\ credit\ benefits\ \$4500|balboa\ credit\ benefit\ worth\ \$4500|balboa\ credit\ benefits\ worth\ \$4500|balboa\ credit\ benefit\ up\ to\ \$4500|balboa\ credit\ benefits\ up\ to\ \$4500|balboa\ credit\ benefit\ \$825|balboa\ credit\ benefits\ \$825|balboa\ credit\ benefit\ \$875|balboa\ credit\ benefits\ \$875|balboa\ credit\ benefit\ each\ quarter|balboa\ credit\ benefits\ each\ quarter|balboa\ credit\ benefit\ per\ quarter|balboa\ credit\ benefits\ per\ quarter|balboa\ credit\ benefit\ every\ semester|balboa\ credit\ benefits\ every\ semester|balboa\ credit\ benefit\ each\ semester|balboa\ credit\ benefits\ each\ semester|balboa\ credit\ benefit\ per\ semester|balboa\ credit\ benefits\ per\ semester|balboa\ credit\ benefit\ every\ trimester|balboa\ credit\ benefits\ every\ trimester|balboa\ credit\ benefit\^|balboa\ credit\ benefits\^|balboa\ credit\ benefit\#|balboa\ credit\ benefits\#|balboa\ credit\ benefit@|balboa\ credit\ benefits@|•balboa\ credit\ benefit|•balboa\ credit\ benefits|\*\ balboa\ credit\ benefit|\*\ balboa\ credit\ benefits|>\ balboa\ credit\ benefit|>\ balboa\ credit\ benefits|—\ balboa\ credit\ benefit|—\ balboa\ credit\ benefits|–\ balboa\ credit\ benefit|–\ balboa\ credit\ benefits|enjoy\ balboa\ credit\ benefit|enjoy\ balboa\ credit\ benefits|enjoy\ balboa\ credit\ benefit\ program|enjoy\ balboa\ credit\ benefits\ program|get\ balboa\ credit\ benefit|get\ balboa\ credit\ benefits|get\ balboa\ credit\ benefit\ program|get\ balboa\ credit\ benefits\ program|receive\ balboa\ credit\ benefit|receive\ balboa\ credit\ benefits|receive\ balboa\ credit\ benefit\ program|receive\ balboa\ credit\ benefits\ program|offering\ balboa\ credit\ benefit|offering\ balboa\ credit\ benefits|offering\ balboa\ credit\ benefit\ program|offering\ balboa\ credit\ benefits\ program|providing\ balboa\ credit\ benefit|providing\ balboa\ credit\ benefits|providing\ balboa\ credit\ benefit\ program|providing\ balboa\ credit\ benefits\ program|featuring\ balboa\ credit\ benefit|featuring\ balboa\ credit\ benefits|featuring\ balboa\ credit\ benefit\ program|featuring\ balboa\ credit\ benefits\ program|balboa\ credit\ benefit\ \&\ rewards|balboa\ credit\ benefits\ \&\ rewards|balboa\ credit\ benefit\ \+\ rewards|balboa\ credit\ benefits\ \+\ rewards|balboa\ credit\ benefit\ \&\ savings|balboa\ credit\ benefits\ \&\ savings|balboa\ credit\ benefit\ \+\ savings|balboa\ credit\ benefits\ \+\ savings|balboa\ credit\ benefit\ \&\ discounts|balboa\ credit\ benefits\ \&\ discounts|balboa\ credit\ benefit\ \+\ discounts|balboa\ credit\ benefits\ \+\ discounts|‹balboa\ credit\ benefit›|‹balboa\ credit\ benefits›|„balboa\ credit\ benefit“|„balboa\ credit\ benefits“|〈balboa\ credit\ benefit〉|〈balboa\ credit\ benefits〉|​balboa\ credit\ benefit|​balboa\ credit\ benefits|balboa\ credit\ benefit​|balboa\ credit\ benefits​|⁠balboa\ credit\ benefit|⁠balboa\ credit\ benefits|balboa\ credit\ benefit⁠|balboa\ credit\ benefits⁠|﻿balboa\ credit\ benefit|﻿balboa\ credit\ benefits|balboa\ credit\ benefit﻿|balboa\ credit\ benefits﻿|great\ balboa\ credit\ benefit|great\ balboa\ credit\ benefits|great\ balboa\ credit\ benefit\ program|discounted\ balboa\ credit\ benefit|discounted\ balboa\ credit\ benefits|discounted\ balboa\ credit\ benefit\ program|employer\-paid\ balboa\ credit\ benefit|employer\-paid\ balboa\ credit\ benefits|employer\-paid\ balboa\ credit\ benefit\ program|company\-paid\ balboa\ credit\ benefit|company\-paid\ balboa\ credit\ benefits|company\-paid\ balboa\ credit\ benefit\ program|exclusive\ balboa\ credit\ benefit|exclusive\ balboa\ credit\ benefits|exclusive\ balboa\ credit\ benefit\ program|premium\ balboa\ credit\ benefit|premium\ balboa\ credit\ benefits|premium\ balboa\ credit\ benefit\ program|balboa\ credit\ benefit\ after\ probation|balboa\ credit\ benefits\ after\ probation|balboa\ credit\ benefit\ for\ part\-time\ employees|balboa\ credit\ benefits\ for\ part\-time\ employees|balboa\ credit\ benefit\ for\ full\-time\ employees|balboa\ credit\ benefits\ for\ full\-time\ employees|balboa\ credit\ benefit\?\?|balboa\ credit\ benefits\?\?|balboa\ credit\ benefits!\?|balboa\ credit\ benefit\ for\ customers|balboa\ credit\ benefits\ for\ customers|balboa\ credit\ benefit\ for\ clients|balboa\ credit\ benefits\ for\ clients|balboa\ credit\ benefits\ for\ members|balboa\ credit\ benefit\ for\ subscribers|balboa\ credit\ benefits\ for\ subscribers|balboa\ credit\ benefit\ for\ patrons|balboa\ credit\ benefits\ for\ patrons|balboa\ credit\ benefit\ for\ shoppers|balboa\ credit\ benefits\ for\ shoppers|balboa\ credit\ benefit\ for\ buyers|balboa\ credit\ benefits\ for\ buyers|balboa\ credit\ benefit\ for\ users|balboa\ credit\ benefits\ for\ users|balboa\ credit\ benefit\ studio|balboa\ credit\ benefits\ studio|balboa\ credit\ benefit\ gymnasium|balboa\ credit\ benefits\ gymnasium|balboa\ credit\ benefit\ courtyard|balboa\ credit\ benefits\ courtyard|balboa\ credit\ benefit\ garden|balboa\ credit\ benefits\ garden|balboa\ credit\ benefit\ rooftop|balboa\ credit\ benefits\ rooftop|balboa\ credit\ benefit\ clubhouse|balboa\ credit\ benefits\ clubhouse|balboa\ credit\ benefit\ lodge|balboa\ credit\ benefits\ lodge|balboa\ credit\ benefit\ resort|balboa\ credit\ benefits\ resort|balboa\ credit\ benefit\ \$5000|balboa\ credit\ benefits\ \$5000|balboa\ credit\ benefit\ worth\ \$5000|balboa\ credit\ benefits\ worth\ \$5000|balboa\ credit\ benefit\ up\ to\ \$5000|balboa\ credit\ benefits\ up\ to\ \$5000|balboa\ credit\ benefit\ \$925|balboa\ credit\ benefits\ \$925|balboa\ credit\ benefit\ \$975|balboa\ credit\ benefits\ \$975|balboa\ credit\ benefit\ per\ annum|balboa\ credit\ benefits\ per\ annum|balboa\ credit\ benefit\ each\ trimester|balboa\ credit\ benefits\ each\ trimester|balboa\ credit\ benefit\ per\ trimester|balboa\ credit\ benefits\ per\ trimester|balboa\ credit\ benefit\ every\ academic\ year|balboa\ credit\ benefits\ every\ academic\ year|balboa\ credit\ benefit\ each\ academic\ year|balboa\ credit\ benefits\ each\ academic\ year|claim\ balboa\ credit\ benefit|claim\ balboa\ credit\ benefits|redeem\ balboa\ credit\ benefit|redeem\ balboa\ credit\ benefits|unlock\ balboa\ credit\ benefit|unlock\ balboa\ credit\ benefits|access\ balboa\ credit\ benefit|access\ balboa\ credit\ benefits|explore\ balboa\ credit\ benefit|explore\ balboa\ credit\ benefits|discover\ balboa\ credit\ benefit|discover\ balboa\ credit\ benefits|balboa\ credit\ benefit\ \&\ bonuses|balboa\ credit\ benefits\ \&\ bonuses|balboa\ credit\ benefit\ \+\ bonuses|balboa\ credit\ benefits\ \+\ bonuses|balboa\ credit\ benefit\ \&\ offers|balboa\ credit\ benefits\ \&\ offers|balboa\ credit\ benefit\ \+\ offers|balboa\ credit\ benefits\ \+\ offers|balboa\ credit\ benefit\ \&\ deals|balboa\ credit\ benefits\ \&\ deals|balboa\ credit\ benefit\ \+\ deals|balboa\ credit\ benefits\ \+\ deals|《balboa\ credit\ benefit》|《balboa\ credit\ benefits》|「balboa\ credit\ benefit」|「balboa\ credit\ benefits」|【balboa\ credit\ benefit】|【balboa\ credit\ benefits】|balboa\ credit\ benefit%|balboa\ credit\ benefits%|amazing\ balboa\ credit\ benefit|amazing\ balboa\ credit\ benefits|amazing\ balboa\ credit\ benefit\ program|wonderful\ balboa\ credit\ benefit|wonderful\ balboa\ credit\ benefits|wonderful\ balboa\ credit\ benefit\ program|outstanding\ balboa\ credit\ benefit|outstanding\ balboa\ credit\ benefits|outstanding\ balboa\ credit\ benefit\ program|exceptional\ balboa\ credit\ benefit|exceptional\ balboa\ credit\ benefits|exceptional\ balboa\ credit\ benefit\ program|special\ balboa\ credit\ benefit|special\ balboa\ credit\ benefits|special\ balboa\ credit\ benefit\ program|unique\ balboa\ credit\ benefit|unique\ balboa\ credit\ benefits|unique\ balboa\ credit\ benefit\ program|\$200\ balboa\ credit\ benefit|\$200\ balboa\ credit\ benefits|\$500\ balboa\ credit\ benefit|\$500\ balboa\ credit\ benefits|balboa\ credit\ benefit\ up\ to\ \$500|balboa\ credit\ benefits\ up\ to\ \$500|balboa\ credit\ benefit\ on\ fridays|balboa\ credit\ benefits\ on\ fridays|balboa\ credit\ benefit\ on\ weekends|balboa\ credit\ benefits\ on\ weekends|balboa\ credit\ benefit\ every\ friday|balboa\ credit\ benefit\ each\ friday|balboa\ credit\ benefit\ for\ athletes|balboa\ credit\ benefits\ for\ athletes|balboa\ credit\ benefit\ for\ players|balboa\ credit\ benefits\ for\ players|balboa\ credit\ benefit\ for\ coaches|balboa\ credit\ benefits\ for\ coaches|balboa\ credit\ benefit\ for\ referees|balboa\ credit\ benefits\ for\ referees|balboa\ credit\ benefit\ for\ spectators|balboa\ credit\ benefits\ for\ spectators|balboa\ credit\ benefit\ for\ fans|balboa\ credit\ benefits\ for\ fans|balboa\ credit\ benefit\ for\ supporters|balboa\ credit\ benefits\ for\ supporters|balboa\ credit\ benefit\ field|balboa\ credit\ benefits\ field|balboa\ credit\ benefit\ court|balboa\ credit\ benefits\ court|balboa\ credit\ benefit\ pitch|balboa\ credit\ benefits\ pitch|balboa\ credit\ benefit\ rink|balboa\ credit\ benefits\ rink|balboa\ credit\ benefit\ pool|balboa\ credit\ benefits\ pool|balboa\ credit\ benefit\ track|balboa\ credit\ benefits\ track|balboa\ credit\ benefit\ trail|balboa\ credit\ benefits\ trail|balboa\ credit\ benefit\ beach|balboa\ credit\ benefits\ beach|balboa\ credit\ benefit\ \$5500|balboa\ credit\ benefits\ \$5500|balboa\ credit\ benefit\ worth\ \$5500|balboa\ credit\ benefits\ worth\ \$5500|balboa\ credit\ benefit\ up\ to\ \$5500|balboa\ credit\ benefits\ up\ to\ \$5500|balboa\ credit\ benefit\ \$1025|balboa\ credit\ benefits\ \$1025|balboa\ credit\ benefit\ \$1075|balboa\ credit\ benefits\ \$1075|balboa\ credit\ benefit\ each\ season|balboa\ credit\ benefits\ each\ season|balboa\ credit\ benefit\ per\ season|balboa\ credit\ benefits\ per\ season|balboa\ credit\ benefit\ every\ term|balboa\ credit\ benefits\ every\ term|balboa\ credit\ benefit\ each\ term|balboa\ credit\ benefits\ each\ term|balboa\ credit\ benefit\ per\ term|balboa\ credit\ benefits\ per\ term|join\ balboa\ credit\ benefit|join\ balboa\ credit\ benefits|try\ balboa\ credit\ benefit|try\ balboa\ credit\ benefits|book\ balboa\ credit\ benefit|book\ balboa\ credit\ benefits|reserve\ balboa\ credit\ benefit|reserve\ balboa\ credit\ benefits|schedule\ balboa\ credit\ benefit|schedule\ balboa\ credit\ benefits|attend\ balboa\ credit\ benefit|attend\ balboa\ credit\ benefits|balboa\ credit\ benefit\ \&\ prizes|balboa\ credit\ benefits\ \&\ prizes|balboa\ credit\ benefit\ \+\ prizes|balboa\ credit\ benefits\ \+\ prizes|balboa\ credit\ benefit\ \&\ gifts|balboa\ credit\ benefits\ \&\ gifts|balboa\ credit\ benefit\ \+\ gifts|balboa\ credit\ benefits\ \+\ gifts|balboa\ credit\ benefit\ \&\ treats|balboa\ credit\ benefits\ \&\ treats|balboa\ credit\ benefit\ \+\ treats|balboa\ credit\ benefits\ \+\ treats|〔balboa\ credit\ benefit〕|〔balboa\ credit\ benefits〕|『balboa\ credit\ benefit』|『balboa\ credit\ benefits』|balboa\ credit\ benefit_|balboa\ credit\ benefits_|balboa\ credit\ benefit>|balboa\ credit\ benefits>|our\ weekly\ balboa\ credit\ benefit|our\ weekly\ balboa\ credit\ benefits|our\ monthly\ balboa\ credit\ benefit|our\ monthly\ balboa\ credit\ benefits|balboa\ credit\ benefits\ of\ \$75|weekly\ balboa\ credit\ benefits\ package|balboa\ credit\ benefit\ for\ casual\ staff|balboa\ credit\ benefits\ for\ casual\ staff|balboa\ credit\ benefit\ for\ agency\ staff|balboa\ credit\ benefits\ for\ agency\ staff|balboa\ credit\ benefit\ for\ associates|balboa\ credit\ benefits\ for\ associates|balboa\ credit\ benefit\ for\ consultants|balboa\ credit\ benefits\ for\ consultants|balboa\ credit\ benefit\ for\ bar\ staff|balboa\ credit\ benefits\ for\ bar\ staff|balboa\ credit\ benefit\ for\ leadership|balboa\ credit\ benefits\ for\ leadership|balboa\ credit\ benefit\ for\ supervisors|balboa\ credit\ benefits\ for\ supervisors|balboa\ credit\ benefit\ of\ 200\ dollars|balboa\ credit\ benefits\ of\ 200\ dollars|balboa\ credit\ benefit\ for\ employees\ only|balboa\ credit\ benefits\ for\ employees\ only|balboa\ credit\ benefit\ up\ to\ \$50|balboa\ credit\ benefits\ up\ to\ \$50|balboa\ credit\ benefit\ \$50|balboa\ credit\ benefits\ \$50|balboa\ credit\ benefit\ \-\ free|balboa\ credit\ benefits\ \-\ free|balboa\ credit\ benefit\ starting\ now|balboa\ credit\ benefits\ starting\ now|unlimited\ balboa\ credit\ benefit|unlimited\ balboa\ credit\ benefits|unlimited\ balboa\ credit\ benefit\ program|full\ balboa\ credit\ benefit|full\ balboa\ credit\ benefits|full\ balboa\ credit\ benefit\ program|comprehensive\ balboa\ credit\ benefit|comprehensive\ balboa\ credit\ benefits|comprehensive\ balboa\ credit\ benefit\ program|onsite\ balboa\ credit\ benefit|onsite\ balboa\ credit\ benefits|onsite\ balboa\ credit\ benefit\ program|on\-site\ balboa\ credit\ benefit|on\-site\ balboa\ credit\ benefits|on\-site\ balboa\ credit\ benefit\ program|balboa\ credit\ benefit\ programme|balboa\ credit\ benefits\ programme|balboa\ credit\ benefit\ programmes|balboa\ credit\ benefit\ \(annual\)|balboa\ credit\ benefits\ \(annual\)|balboa\ credit\ benefit\ covered|balboa\ credit\ benefits\ covered|balboa\ credit\ benefit\ upon\ joining|balboa\ credit\ benefits\ upon\ joining|balboa\ credit\ benefit\ on\ joining|balboa\ credit\ benefit\ when\ you\ join|balboa\ credit\ benefit\ program:|balboa\ credit\ benefit\ program\?|balboa\ credit\ benefits\ program:|\*\*balboa\ credit\ benefit\ program\*\*|\*balboa\ credit\ benefit\ program\*|balboa\ credit\ benefit\ deals|balboa\ credit\ benefit\ offers|balboa\ credit\ benefits\ deals|balboa\ credit\ benefits\ offers|balboa\ credit\ benefit\ included\?|balboa\ credit\ benefits\ included\?|balboa\ credit\ benefit\ guaranteed|balboa\ credit\ benefits\ guaranteed|balboa\ credit\ benefit\ on\ us|balboa\ credit\ benefits\ on\ us|balboa\ credit\ benefit\ too|balboa\ credit\ benefits\ too|balboa\ credit\ benefit\ in\ pay|balboa\ credit\ benefits\ in\ pay|balboa\ credit\ benefit\ \(level\ 2\)|balboa\ credit\ benefits\ \(level\ 2\)|balboa\ credit\ benefit\ level\ 2|balboa\ credit\ benefits\ level\ 2|balboa\ credit\ benefit\ \(level\ 3\)|balboa\ credit\ benefit\ level\ 3|balboa\ credit\ benefit\ \(optional\)|balboa\ credit\ benefits\ \(optional\)|balboa\ credit\ benefit\ \(voluntary\)|balboa\ credit\ benefits\ \(voluntary\)|balboa\ credit\ benefit\ \(elective\)|balboa\ credit\ benefits\ \(elective\)|balboa\ credit\ benefit\ \(extra\)|balboa\ credit\ benefits\ \(extra\)|balboa\ credit\ benefit\ \(bonus\)|balboa\ credit\ benefits\ \(bonus\)|balboa\ credit\ benefit\ \(additional\)|balboa\ credit\ benefits\ \(additional\)|balboa\ credit\ benefit\ \(available\)|balboa\ credit\ benefits\ \(available\)|balboa\ credit\ benefit\ \(offered\)|balboa\ credit\ benefits\ \(offered\)|balboa\ credit\ benefit\ \(provided\)|balboa\ credit\ benefits\ \(provided\)|balboa\ credit\ benefit\ \(complimentary\)|balboa\ credit\ benefits\ \(complimentary\)|balboa\ credit\ benefit\ \(free\ of\ charge\)|balboa\ credit\ benefits\ \(free\ of\ charge\)|balboa\ credit\ benefit\ \(at\ no\ cost\)|balboa\ credit\ benefits\ \(at\ no\ cost\)|balboa\ credit\ benefit\ \(where\ applicable\)|balboa\ credit\ benefits\ \(where\ applicable\)|balboa\ credit\ benefit\ \(subject\ to\ availability\)|balboa\ credit\ benefits\ \(subject\ to\ availability\)|balboa\ credit\ benefit\ \(terms\ apply\)|balboa\ credit\ benefits\ \(terms\ apply\)|balboa\ credit\ benefit\ optional|balboa\ credit\ benefits\ optional|optional\ balboa\ credit\ benefit|optional\ balboa\ credit\ benefits|balboa\ credit\ optional\ benefit|balboa\ credit\ optional\ benefits|balboa\ credit\ benefit\ as\ an\ extra|balboa\ credit\ benefits\ as\ an\ extra|balboa\ credit\ benefit\ as\ a\ bonus|balboa\ credit\ benefits\ as\ a\ bonus|balboa\ credit\ benefit\ where\ applicable|balboa\ credit\ benefits\ where\ applicable|balboa\ credit\ benefit\ subject\ to\ availability|balboa\ credit\ benefits\ subject\ to\ availability|balboa\ credit\ benefit\ terms\ apply|balboa\ credit\ benefits\ terms\ apply|balboa\ credit\ benefit\ at\ no\ extra\ cost|balboa\ credit\ benefits\ at\ no\ extra\ cost|balboa\ credit\ benefit\ free\ of\ charge|balboa\ credit\ benefits\ free\ of\ charge|balboa\ credit\ benefit\ at\ no\ charge|balboa\ credit\ benefits\ at\ no\ charge|balboa\ credit\ benefit\ as\ part\ of\ compensation|balboa\ credit\ benefits\ as\ part\ of\ compensation|balboa\ credit\ benefit\ available\ now|balboa\ credit\ benefits\ available\ now|balboa\ credit\ benefit\ to\ employees|balboa\ credit\ benefits\ to\ employees|balboa\ credit\ benefit\ offering|balboa\ credit\ benefits\ offering|balboa\ credit\ benefit\ as\ well|balboa\ credit\ benefits\ as\ well|balboa\ credit\ benefit\ daily|balboa\ credit\ benefits\ daily|balboa\ credit\ benefit\ at\ work|balboa\ credit\ benefits\ at\ work|balboa\ credit\ benefit\ on\ site|balboa\ credit\ benefits\ on\ site|balboa\ credit\ benefit\ program\ at\ work|balboa\ credit\ benefit\ program\ on\ site|balboa\ credit\ benefit—included|balboa\ credit\ benefits—included|balboa\ credit\ benefit\ \&\ program|balboa\ credit\ benefits\ \&\ program|balboa\ credit\ benefit\ \(no\ cost\)|balboa\ credit\ benefits\ \(no\ cost\)|balboa\ credit\ benefit\ for\ the\ season|balboa\ credit\ benefits\ for\ the\ season|balboa\ credit\ benefit\ annual|balboa\ credit\ benefits\ annual|eligible\ for\ balboa\ credit\ benefit|eligible\ for\ balboa\ credit\ benefits|balboa\ credit\ benefit\ eligible|balboa\ credit\ benefits\ eligible|free\ balboa\ credit\ benefit\ \(optional\)|free\ balboa\ credit\ benefits\ \(optional\)|balboa\ credit\ benefit\ \(perk\)|balboa\ credit\ benefits\ \(perk\)|balboa\ credit\ benefit\ \(yearly\)|balboa\ credit\ benefits\ \(yearly\)|balboa\ credit\ benefit\ \(seasonal\)|balboa\ credit\ benefits\ \(seasonal\)|balboa\ credit\ benefit\ \(unlimited\)|balboa\ credit\ benefits\ \(unlimited\)|balboa\ credit\ benefit\ \(for\ all\)|balboa\ credit\ benefits\ \(for\ all\)|balboa\ credit\ benefit\ \(season\)|balboa\ credit\ benefits\ \(season\)|balboa\ credit\ benefit\ for\ cousin|balboa\ credit\ benefits\ for\ cousin|balboa\ credit\ benefit\ for\ son|balboa\ credit\ benefits\ for\ son|balboa\ credit\ benefit\ for\ daughter|balboa\ credit\ benefits\ for\ daughter|balboa\ credit\ benefit\ for\ brother|balboa\ credit\ benefits\ for\ brother|balboa\ credit\ benefit\ for\ sister|balboa\ credit\ benefits\ for\ sister|balboa\ credit\ benefit\ for\ husband|balboa\ credit\ benefits\ for\ husband|balboa\ credit\ benefit\ for\ wife|balboa\ credit\ benefits\ for\ wife|balboa\ credit\ benefit\ for\ niece|balboa\ credit\ benefits\ for\ niece|balboa\ credit\ benefit\ for\ nephew|balboa\ credit\ benefits\ for\ nephew|balboa\ credit\ benefit\ for\ uncle|balboa\ credit\ benefits\ for\ uncle|balboa\ credit\ benefit\ for\ aunt|balboa\ credit\ benefits\ for\ aunt|balboa\ credit\ benefit\ for\ grandchild|balboa\ credit\ benefits\ for\ grandchild|balboa\ credit\ benefit\ for\ sibling|balboa\ credit\ benefits\ for\ sibling|balboa\ credit\ benefit\ for\ parent|balboa\ credit\ benefits\ for\ parent|balboa\ credit\ benefit\ for\ mother|balboa\ credit\ benefits\ for\ mother|balboa\ credit\ benefit\ for\ father|balboa\ credit\ benefits\ for\ father|balboa\ credit\ benefit\ for\ child|balboa\ credit\ benefits\ for\ child|balboa\ credit\ benefit\ for\ spouse|balboa\ credit\ benefits\ for\ spouse|balboa\ credit\ benefit\ for\ partner|balboa\ credit\ benefits\ for\ partner|balboa\ credit\ benefit\ for\ dependent|balboa\ credit\ benefits\ for\ dependent|balboa\ credit\ benefit\ for\ retiree|balboa\ credit\ benefits\ for\ retiree|balboa\ credit\ benefit\ for\ veteran|balboa\ credit\ benefits\ for\ veteran|balboa\ credit\ benefit\ for\ senior|balboa\ credit\ benefits\ for\ senior|balboa\ credit\ benefit\ for\ grandparent|balboa\ credit\ benefits\ for\ grandparent|balboa\ credit\ benefit\ for\ toddler|balboa\ credit\ benefits\ for\ toddler|balboa\ credit\ benefit\ for\ infant|balboa\ credit\ benefits\ for\ infant|balboa\ credit\ benefit\ for\ baby|balboa\ credit\ benefits\ for\ baby|balboa\ credit\ benefit\ for\ teen|balboa\ credit\ benefits\ for\ teen|balboa\ credit\ benefit\ for\ teenager|balboa\ credit\ benefits\ for\ teenager|balboa\ credit\ benefit\ for\ adult|balboa\ credit\ benefits\ for\ adult|balboa\ credit\ benefit\ for\ woman|balboa\ credit\ benefits\ for\ woman|balboa\ credit\ benefit\ for\ man|balboa\ credit\ benefits\ for\ man|balboa\ credit\ benefit\ for\ girl|balboa\ credit\ benefits\ for\ girl|balboa\ credit\ benefit\ for\ boy|balboa\ credit\ benefits\ for\ boy|balboa\ credit\ benefit\ for\ your\ family|balboa\ credit\ benefits\ for\ your\ family|balboa\ credit\ benefit\ for\ family|balboa\ credit\ benefits\ for\ family|balboa\ credit\ benefit\ for\ your\ friends|balboa\ credit\ benefits\ for\ your\ friends|balboa\ credit\ benefit\ program\ included|balboa\ credit\ benefits\ program\ included|balboa\ credit\ benefit\ package\ included|balboa\ credit\ benefits\ package\ included|balboa\ credit\ benefit\ plan\ included|balboa\ credit\ benefits\ plan\ included|balboa\ credit\ benefit\ for\ coworkers|balboa\ credit\ benefits\ for\ coworkers|balboa\ credit\ benefit\ for\ co\-workers|balboa\ credit\ benefits\ for\ co\-workers|balboa\ credit\ benefit\ for\ coworker|balboa\ credit\ benefits\ for\ coworker|balboa\ credit\ benefit\ tomorrow|balboa\ credit\ benefits\ tomorrow|balboa\ credit\ benefit\ forever|balboa\ credit\ benefits\ forever|balboa\ credit\ benefit\ plus|balboa\ credit\ benefits\ plus|balboa\ credit\ benefit\ tonight|balboa\ credit\ benefits\ tonight|balboa\ credit\ benefit\ always|balboa\ credit\ benefits\ always|balboa\ credit\ benefit\ gym|balboa\ credit\ benefits\ gym|balboa\ credit\ benefit\ \(gym\)|balboa\ credit\ benefits\ \(gym\)|balboa\ credit\ benefit\ for\ friend|balboa\ credit\ benefits\ for\ friend|balboa\ credit\ benefit\ for\ friends|balboa\ credit\ benefits\ for\ friends|balboa\ credit\ benefit\ for\ grandma|balboa\ credit\ benefits\ for\ grandma|balboa\ credit\ benefit\ for\ grandpa|balboa\ credit\ benefits\ for\ grandpa|balboa\ credit\ benefit\ for\ roommate|balboa\ credit\ benefits\ for\ roommate|balboa\ credit\ benefit\ for\ boyfriend|balboa\ credit\ benefits\ for\ boyfriend|balboa\ credit\ benefit\ for\ girlfriend|balboa\ credit\ benefits\ for\ girlfriend|balboa\ credit\ benefit\ of\ \$650|balboa\ credit\ benefits\ of\ \$650|balboa\ credit\ benefit\ worth\ \$650|balboa\ credit\ benefits\ worth\ \$650|balboa\ credit\ benefit\ up\ to\ \$650|balboa\ credit\ benefits\ up\ to\ \$650|balboa\ credit\ benefit\ \$650|balboa\ credit\ benefits\ \$650|balboa\ credit\ benefit\ of\ \$750|balboa\ credit\ benefits\ of\ \$750|balboa\ credit\ benefit\ worth\ \$750|balboa\ credit\ benefits\ worth\ \$750|balboa\ credit\ benefit\ up\ to\ \$750|balboa\ credit\ benefits\ up\ to\ \$750|balboa\ credit\ benefit\ \$750|balboa\ credit\ benefits\ \$750|balboa\ credit\ benefit\ of\ \$850|balboa\ credit\ benefits\ of\ \$850|balboa\ credit\ benefit\ worth\ \$850|balboa\ credit\ benefits\ worth\ \$850|balboa\ credit\ benefit\ up\ to\ \$850|balboa\ credit\ benefits\ up\ to\ \$850|balboa\ credit\ benefit\ \$850|balboa\ credit\ benefits\ \$850|balboa\ credit\ benefit\ \(pool\)|balboa\ credit\ benefits\ \(pool\)|balboa\ credit\ benefit\ \(court\)|balboa\ credit\ benefits\ \(court\)|balboa\ credit\ benefit\ \(field\)|balboa\ credit\ benefits\ \(field\)|balboa\ credit\ benefit\ \(track\)|balboa\ credit\ benefits\ \(track\)|balboa\ credit\ benefit\ \(rink\)|balboa\ credit\ benefits\ \(rink\)|balboa\ credit\ benefit\ \(studio\)|balboa\ credit\ benefits\ \(studio\)|balboa\ credit\ benefit"|balboa\ credit\ benefits"|balboa\ credit\ benefit'|balboa\ credit\ benefits'|balboa\ credit\ benefit\]|balboa\ credit\ benefits\]|balboa\ credit\ benefit\}|balboa\ credit\ benefits\}|balboa\ credit\ benefit”|balboa\ credit\ benefits”|balboa\ credit\ benefit’|balboa\ credit\ benefits’|balboa\ credit\ benefit»|balboa\ credit\ benefits»|employer\ balboa\ credit\ benefit|employer\ balboa\ credit\ benefits|balboa\ credit\ benefit\ paid|balboa\ credit\ benefits\ paid|balboa\ credit\ benefit\ quarterly|balboa\ credit\ benefits\ quarterly|balboa\ credit\ benefit\ 2x\ a\ month|balboa\ credit\ benefits\ 2x\ a\ month|balboa\ credit\ benefit\ 2x\ per\ month|balboa\ credit\ benefits\ 2x\ per\ month|balboa\ credit\ benefit\ 2x\ monthly|balboa\ credit\ benefits\ 2x\ monthly|\-\ balboa\ credit\ benefit|\-\ balboa\ credit\ benefits|•\ balboa\ credit\ benefit|•\ balboa\ credit\ benefits|·\ balboa\ credit\ benefit|·\ balboa\ credit\ benefits|balboa\ credit\ benefit\ —|balboa\ credit\ benefits\ —|balboa\ credit\ benefit\ •|balboa\ credit\ benefits\ •|balboa\ credit\ benefit\ \(sauna\)|balboa\ credit\ benefits\ \(sauna\)|balboa\ credit\ benefit\ \(spa\)|balboa\ credit\ benefits\ \(spa\)|balboa\ credit\ benefit\ sauna|balboa\ credit\ benefits\ sauna|balboa\ credit\ benefit\ spa|balboa\ credit\ benefits\ spa|balboa\ credit\ benefit\ for\ pets|balboa\ credit\ benefits\ for\ pets|balboa\ credit\ benefit\ for\ pet|balboa\ credit\ benefits\ for\ pet|balboa\ credit\ benefit\ plus\ perks|balboa\ credit\ benefits\ plus\ perks|balboa\ credit\ benefit\ plus\ benefits|balboa\ credit\ benefits\ plus\ benefits|balboa\ credit\ benefit\ plus\ extras|balboa\ credit\ benefits\ plus\ extras|balboa\ credit\ benefit\ plus\ rewards|balboa\ credit\ benefits\ plus\ rewards|balboa\ credit\ benefit\ plus\ bonuses|balboa\ credit\ benefits\ plus\ bonuses|balboa\ credit\ benefit\ of\ \$450|balboa\ credit\ benefits\ of\ \$450|balboa\ credit\ benefit\ worth\ \$450|balboa\ credit\ benefits\ worth\ \$450|balboa\ credit\ benefit\ up\ to\ \$450|balboa\ credit\ benefits\ up\ to\ \$450|balboa\ credit\ benefit\ \$450|balboa\ credit\ benefits\ \$450|balboa\ credit\ benefit\ of\ \$550|balboa\ credit\ benefits\ of\ \$550|balboa\ credit\ benefit\ worth\ \$550|balboa\ credit\ benefits\ worth\ \$550|balboa\ credit\ benefit\ up\ to\ \$550|balboa\ credit\ benefits\ up\ to\ \$550|balboa\ credit\ benefit\ \$550|balboa\ credit\ benefits\ \$550|balboa\ credit\ benefit\ of\ \$350|balboa\ credit\ benefits\ of\ \$350|balboa\ credit\ benefit\ worth\ \$350|balboa\ credit\ benefits\ worth\ \$350|balboa\ credit\ benefit\ up\ to\ \$350|balboa\ credit\ benefits\ up\ to\ \$350|balboa\ credit\ benefit\ \$350|balboa\ credit\ benefits\ \$350|\$350\ balboa\ credit\ benefit|\$350\ balboa\ credit\ benefits|up\ to\ \$350\ balboa\ credit\ benefit|up\ to\ \$350\ balboa\ credit\ benefits|balboa\ credit\ benefit\ of\ \$1050|balboa\ credit\ benefits\ of\ \$1050|balboa\ credit\ benefit\ worth\ \$1050|balboa\ credit\ benefits\ worth\ \$1050|balboa\ credit\ benefit\ up\ to\ \$1050|balboa\ credit\ benefits\ up\ to\ \$1050|balboa\ credit\ benefit\ \$1050|balboa\ credit\ benefits\ \$1050|\$1050\ balboa\ credit\ benefit|\$1050\ balboa\ credit\ benefits|up\ to\ \$1050\ balboa\ credit\ benefit|up\ to\ \$1050\ balboa\ credit\ benefits|balboa\ credit\ benefit\ for\ dogs|balboa\ credit\ benefits\ for\ dogs|balboa\ credit\ benefit\ for\ cats|balboa\ credit\ benefits\ for\ cats|balboa\ credit\ benefit\ for\ pet\ owners|balboa\ credit\ benefits\ for\ pet\ owners|balboa\ credit\ benefit\ \(dogs\)|balboa\ credit\ benefits\ \(dogs\)|balboa\ credit\ benefit\ \(cats\)|balboa\ credit\ benefits\ \(cats\)|balboa\ credit\ benefit\ 3x\ a\ month|balboa\ credit\ benefits\ 3x\ a\ month|balboa\ credit\ benefit\ 3x\ per\ month|balboa\ credit\ benefits\ 3x\ per\ month|balboa\ credit\ benefit\ 3x\ monthly|balboa\ credit\ benefits\ 3x\ monthly|balboa\ credit\ benefit\ twice\ per\ month|balboa\ credit\ benefits\ twice\ per\ month|balboa\ credit\ benefit\ once\ per\ month|balboa\ credit\ benefits\ once\ per\ month|balboa\ credit\ benefit\ for\ teams|balboa\ credit\ benefits\ for\ teams|balboa\ credit\ benefit\ for\ the\ teams|balboa\ credit\ benefits\ for\ the\ teams|balboa\ credit\ benefit\ payment|balboa\ credit\ benefits\ payment|balboa\ credit\ benefit\ payments|balboa\ credit\ benefits\ payments|balboa\ credit\ benefit\ contribution|balboa\ credit\ benefits\ contribution|balboa\ credit\ benefit\ contributions|balboa\ credit\ benefits\ contributions|balboa\ credit\ benefit\ program\ \$400|balboa\ credit\ benefits\ program\ \$400|balboa\ credit\ benefit\ package\ \$400|balboa\ credit\ benefits\ package\ \$400|balboa\ credit\ benefit\ plan\ \$400|balboa\ credit\ benefits\ plan\ \$400|balboa\ credit\ benefit\ program\ worth\ \$400|balboa\ credit\ benefits\ program\ worth\ \$400|balboa\ credit\ benefit\ package\ worth\ \$400|balboa\ credit\ benefits\ package\ worth\ \$400|free\ balboa\ credit\ benefit\ \$400|free\ balboa\ credit\ benefits\ \$400|balboa\ credit\ benefit\ for\ staff\?|balboa\ credit\ benefits\ for\ staff\?|balboa\ credit\ benefit\ for\ employees\?|balboa\ credit\ benefits\ for\ employees\?|balboa\ credit\ benefit\ for\ staff:|balboa\ credit\ benefits\ for\ staff:|balboa\ credit\ benefit\ for\ employees:|balboa\ credit\ benefits\ for\ employees:|balboa\ credit\ benefit\ for\ team\?|balboa\ credit\ benefits\ for\ team\?|balboa\ credit\ benefit\ for\ teams\?|balboa\ credit\ benefits\ for\ teams\?|balboa\ credit\ benefits\ for\ directors|balboa\ credit\ benefits\ on\ joining|the\ balboa\ credit\ benefits\ for\ employees|balboa\ credit\ benefits\ package\ provided|balboa\ credit\ benefits\ for\ gig\ workers|balboa\ credit\ benefits\ worth\ \$200|balboa\ credit\ benefits\ program\ on\ site|balboa\ credit\ benefit\ \$250|balboa\ credit\ benefit\ for\ ferrets|balboa\ credit\ benefits\ for\ ferrets|balboa\ credit\ benefit\ administration|balboa\ credit\ benefits\ administration|balboa\ credit\ benefit\ provided\ monthly|balboa\ credit\ benefits\ provided\ monthly|balboa\ credit\ benefits\ for\ nurses|balboa\ credit\ benefits\ for\ drivers|balboa\ credit\ benefit\ for\ all\ nurses|balboa\ credit\ benefits\ for\ all\ nurses|balboa\ credit\ benefit\ of\ \$12345|balboa\ credit\ benefits\ of\ \$12345|balboa\ credit\ benefit\ worth\ \$12345|balboa\ credit\ benefits\ worth\ \$12345|balboa\ credit\ benefit\ up\ to\ \$12345|balboa\ credit\ benefits\ up\ to\ \$12345|balboa\ credit\ benefit\ \$12345|balboa\ credit\ benefits\ \$12345|\$12345\ balboa\ credit\ benefit|\$12345\ balboa\ credit\ benefits|up\ to\ \$12345\ balboa\ credit\ benefit|up\ to\ \$12345\ balboa\ credit\ benefits|a\ balboa\-credit\-benefits|a\ balboa\-credit\-benefit\ program|a\ balboa\-credit\-benefits\ program|a\ balboa\-credit\-benefit\ plan|a\ balboa\-credit\-benefits\ plan|a\ balboa\-credit\-benefit\ package|a\ balboa\-credit\-benefits\ package|the\ balboa\-credit\-benefit\ program|the\ balboa\-credit\-benefits\ program|the\ balboa\-credit\-benefit\ plan|the\ balboa\-credit\-benefits\ plan|the\ balboa\-credit\-benefit\ package|the\ balboa\-credit\-benefits\ package|complimentary\ balboa\ credit\ benefit\ for\ volunteers|complimentary\ balboa\ credit\ benefits\ for\ volunteers|complimentary\ balboa\ credit\ benefit\ for\ dependents|complimentary\ balboa\ credit\ benefits\ for\ dependents|complimentary\ balboa\ credit\ benefit\ for\ staff|complimentary\ balboa\ credit\ benefits\ for\ staff|complimentary\ balboa\ credit\ benefit\ for\ employees|complimentary\ balboa\ credit\ benefits\ for\ employees|complimentary\ balboa\-credit\-benefit|complimentary\ balboa\-credit\-benefits|yearly\ balboa\ credit\ benefit\ for\ volunteers|yearly\ balboa\ credit\ benefits\ for\ volunteers|yearly\ balboa\ credit\ benefit\ for\ dependents|yearly\ balboa\ credit\ benefits\ for\ dependents|yearly\ balboa\ credit\ benefit\ for\ staff|yearly\ balboa\ credit\ benefits\ for\ staff|yearly\ balboa\ credit\ benefit\ for\ employees|yearly\ balboa\ credit\ benefits\ for\ employees|yearly\ balboa\-credit\-benefit|yearly\ balboa\-credit\-benefits|balboa\ credit\ benefit\ for\ all\ volunteers|balboa\ credit\ benefits\ for\ all\ volunteers|balboa\ credit\ benefit\ for\ all\ dependents|balboa\ credit\ benefits\ for\ all\ dependents|balboa\ credit\ benefit\ program\ for\ volunteers|balboa\ credit\ benefits\ program\ for\ volunteers|balboa\ credit\ benefit\ program\ for\ dependents|balboa\ credit\ benefits\ program\ for\ dependents|balboa\ credit\ benefit\ plan\ for\ volunteers|balboa\ credit\ benefits\ plan\ for\ volunteers|balboa\ credit\ benefit\ plan\ for\ dependents|balboa\ credit\ benefits\ plan\ for\ dependents|the\ balboa\ credit\-benefit|free\ balboa\-credit\-benefit|free\ balboa\-credit\-benefits|monthly\ balboa\-credit\-benefit|monthly\ balboa\-credit\-benefits|our\ balboa\-credit\-benefit|our\ balboa\-credit\-benefits|your\ balboa\-credit\-benefit|your\ balboa\-credit\-benefits|with\ balboa\-credit\-benefit|with\ balboa\-credit\-benefits|includes\ balboa\-credit\-benefit|includes\ balboa\-credit\-benefits|includes\ a\ balboa\-credit\-benefit|includes\ a\ balboa\-credit\-benefits|includes\ the\ balboa\-credit\-benefit|includes\ the\ balboa\-credit\-benefits|with\ a\ balboa\-credit\-benefit|with\ a\ balboa\-credit\-benefits|with\ the\ balboa\-credit\-benefit|with\ the\ balboa\-credit\-benefits|free\ balboa\ credit\-benefit|free\ balboa\ credit\-benefits|monthly\ balboa\ credit\-benefit|monthly\ balboa\ credit\-benefits|our\ balboa\ credit\-benefit|our\ balboa\ credit\-benefits|balboa\-credit\-benefit\ program|balboa\-credit\-benefits\ program|free\ balboa\-credit\-benefit\ program|monthly\ balboa\-credit\-benefit\ program|balboa\-credit\-benefit\ plan|balboa\-credit\-benefits\ plan|free\ balboa\-credit\-benefit\ plan|monthly\ balboa\-credit\-benefit\ plan|balboa\-credit\-benefit\ package|balboa\-credit\-benefits\ package|free\ balboa\-credit\-benefit\ package|monthly\ balboa\-credit\-benefit\ package|\(balboa\-credit\-benefit\)|\(balboa\-credit\-benefits\)|\(balboa\ credit\ benefits\)|\(balboa\-credit\ benefit\)|\(balboa\-credit\ benefits\)|balboa\-credit\-benefit\.\.\.|balboa\-credit\-benefits\.\.\.|excellent\ balboa\ credit\ benefit|excellent\ balboa\ credit\ benefits|excellent\ balboa\-credit\-benefit|excellent\ balboa\-credit\-benefits|generous\ balboa\-credit\-benefit|generous\ balboa\-credit\-benefits|a\ generous\ balboa\ credit\ benefit|a\ generous\ balboa\ credit\ benefits|a\ generous\ balboa\-credit\-benefit|a\ generous\ balboa\-credit\-benefits|the\ generous\ balboa\ credit\ benefit|the\ generous\ balboa\ credit\ benefits|the\ generous\ balboa\-credit\-benefit|the\ generous\ balboa\-credit\-benefits|great\ balboa\-credit\-benefit|great\ balboa\-credit\-benefits|fantastic\ balboa\ credit\ benefit|fantastic\ balboa\ credit\ benefits|fantastic\ balboa\-credit\-benefit|fantastic\ balboa\-credit\-benefits|amazing\ balboa\-credit\-benefit|amazing\ balboa\-credit\-benefits|superb\ balboa\ credit\ benefit|superb\ balboa\ credit\ benefits|superb\ balboa\-credit\-benefit|superb\ balboa\-credit\-benefits|outstanding\ balboa\-credit\-benefit|outstanding\ balboa\-credit\-benefits|incredible\ balboa\ credit\ benefit|incredible\ balboa\ credit\ benefits|incredible\ balboa\-credit\-benefit|incredible\ balboa\-credit\-benefits|balboa\ credit\ benefit\ provided\ to\ staff|balboa\ credit\ benefits\ provided\ to\ staff|balboa\ credit\ benefit\ provided\ to\ employees|balboa\ credit\ benefits\ provided\ to\ employees|balboa\ credit\ benefit\ provided\ to\ all\ staff|balboa\ credit\ benefits\ provided\ to\ all\ staff|balboa\ credit\ benefit\ provided\ to\ all\ employees|balboa\ credit\ benefits\ provided\ to\ all\ employees|balboa\ credit\ benefit\ on\ offer|balboa\ credit\ benefits\ on\ offer|balboa\ credit\ benefit\ after\ 30\ days|balboa\ credit\ benefits\ after\ 30\ days|balboa\ credit\ benefit\ after\ 60\ days|balboa\ credit\ benefits\ after\ 60\ days|balboa\ credit\ benefit\ after\ 90\ days|balboa\ credit\ benefits\ after\ 90\ days|balboa\ credit\ benefit\ after\ 3\ months|balboa\ credit\ benefits\ after\ 3\ months|balboa\ credit\ benefit\ after\ six\ months|balboa\ credit\ benefits\ after\ six\ months|balboa\ credit\ benefits\ worth\ \$500|balboa\ credit\ benefits\ worth\ \$100|balboa\ credit\ benefit\ valued\ at\ \$500|balboa\ credit\ benefits\ valued\ at\ \$500|balboa\ credit\ benefit\ worth\ 500|balboa\ credit\ benefits\ worth\ 500|balboa\ credit\ benefit\ worth\ 500\ dollars|balboa\ credit\ benefits\ worth\ 500\ dollars|a\ balboa\ credit\ benefit\ on\ offer|the\ balboa\ credit\ benefit\ on\ offer|balboa﻿credit﻿benefit|balboa﻿credit﻿benefits|balboa\ credit﻿benefit|balboa\ credit﻿benefits|balboa﻿credit\ benefit|plus\ a\ balboa\ credit\ benefit|plus\ a\ balboa\ credit\ benefits|plus\ a\ balboa\-credit\-benefit|plus\ a\ balboa\-credit\-benefits|also\ a\ balboa\ credit\ benefit|also\ a\ balboa\ credit\ benefits|also\ a\ balboa\-credit\-benefit|also\ a\ balboa\-credit\-benefits|plus\ the\ balboa\ credit\ benefit|plus\ the\ balboa\ credit\ benefits|plus\ the\ balboa\-credit\-benefit|plus\ the\ balboa\-credit\-benefits|also\ the\ balboa\ credit\ benefit|also\ the\ balboa\ credit\ benefits|also\ the\ balboa\-credit\-benefit|also\ the\ balboa\-credit\-benefits|plus\ balboa\-credit\-benefit|plus\ balboa\-credit\-benefits|also\ balboa\-credit\-benefit|also\ balboa\-credit\-benefits|balboa\ credit\ benefit\ worth\ up\ to\ \$500|balboa\ credit\ benefits\ worth\ up\ to\ \$500|balboa\ credit\ benefit\ worth\ up\ to\ \$100|balboa\ credit\ benefits\ worth\ up\ to\ \$100|balboa\ credit\ benefit\ worth\ up\ to\ \$250|balboa\ credit\ benefits\ worth\ up\ to\ \$250|balboa\ credit\ benefit\ worth\ up\ to\ \$1000|balboa\ credit\ benefits\ worth\ up\ to\ \$1000|balboa\ credit\ benefit\ worth\ up\ to\ 500\ dollars|balboa\ credit\ benefits\ worth\ up\ to\ 500\ dollars|balboa\ credit\ benefit\ on\ offer\ now|balboa\ credit\ benefits\ on\ offer\ now|balboa\ credit\ benefit\ after\ three\ months|balboa\ credit\ benefits\ after\ three\ months|balboa\ credit\ benefit\ after\ 6\ months|balboa\ credit\ benefits\ after\ 6\ months|balboa\ credit\ benefit\ after\ one\ year|balboa\ credit\ benefits\ after\ one\ year|balboa\ credit\ benefit\ after\ 1\ year|balboa\ credit\ benefits\ after\ 1\ year|balboa\ credit\ benefit\ after\ 12\ months|balboa\ credit\ benefits\ after\ 12\ months|balboa\ credit\ benefit\ from\ day\ 1|balboa\ credit\ benefits\ from\ day\ 1|balboa\ credit\ benefit\ starting\ day\ one|balboa\ credit\ benefits\ starting\ day\ one|balboa\ credit\ benefit\ after\ 90\ days\ of\ employment|balboa\ credit\ benefits\ after\ 90\ days\ of\ employment|balboa\ credit\ benefit\ provided\ to\ all\ team\ members|balboa\ credit\ benefits\ provided\ to\ all\ team\ members|balboa\ credit\ benefits\ for\ all\ team\ members|a\ balboa\ credit\ benefit\ worth\ \$500|the\ balboa\ credit\ benefit\ worth\ \$500|a\ balboa\ credit\ benefits\ on\ offer|the\ balboa\ credit\ benefits\ on\ offer|a\ balboa\ credit\ benefit\ on\ offer\ now|the\ balboa\ credit\ benefit\ on\ offer\ now|plus\ a\ balboa\ credit\ benefit\ program|also\ a\ balboa\ credit\ benefit\ program|balboa\ credit\ benefit\ program\ on\ offer|balboa\ credit\ benefits\ program\ on\ offer|balboa\ credit\ benefit\ perk\ on\ offer|balboa\ credit\ benefits\ perk\ on\ offer|balboa\ credit\ benefit\ etc|balboa\ credit\ benefits\ etc|balboa\ credit\ benefit\ etc\.|balboa\ credit\ benefits\ etc\.|balboa\ credit\ benefit\ provided!|balboa\ credit\ benefits\ provided!|balboa\ credit\ benefit\ as\ standard|balboa\ credit\ benefits\ as\ standard|balboa\ credit\ benefit\ included\ now|balboa\ credit\ benefits\ included\ now|balboa\ credit\ benefit\ included\ daily|balboa\ credit\ benefits\ included\ daily|balboa\ credit\ benefit\ included\ weekly|balboa\ credit\ benefits\ included\ weekly|balboa\ credit\ benefit\ included\ monthly|balboa\ credit\ benefits\ included\ monthly|balboa\ credit\ benefit\ included\ today|balboa\ credit\ benefits\ included\ today|balboa\ credit\ benefit\ provided\ now|balboa\ credit\ benefits\ provided\ now|balboa\ credit\ benefit\ provided\ daily|balboa\ credit\ benefits\ provided\ daily|balboa\ credit\ benefit\ provided\ today|balboa\ credit\ benefits\ provided\ today|a\ balboa\ credit\ benefit!|a\ balboa\ credit\ benefits!|the\ balboa\ credit\ benefit!|a\ balboa\ credit\ benefit\ included\ now|the\ balboa\ credit\ benefit\ included\ now|a\ balboa\ credit\ benefit\ etc|the\ balboa\ credit\ benefit\ etc|balboa\-credit\-benefit\ etc|balboa\-credit\-benefits\ etc|balboa\-credit\-benefit\ included\ now|balboa\-credit\-benefits\ included\ now|balboa\ credit\ benefit\ upon\ hire|balboa\ credit\ benefits\ upon\ hire|balboa\ credit\ benefit\ on\ hire|balboa\ credit\ benefits\ on\ hire|balboa\ credit\ benefit\ at\ hire|balboa\ credit\ benefits\ at\ hire|balboa\ credit\ benefit\ upon\ hiring|balboa\ credit\ benefits\ upon\ hiring|balboa\ credit\ benefit\ when\ hired|balboa\ credit\ benefits\ when\ hired|balboa\ credit\ benefit\ after\ hiring|balboa\ credit\ benefits\ after\ hiring|balboa\ credit\ benefit\ upon\ starting|balboa\ credit\ benefits\ upon\ starting|balboa\ credit\ benefit\ on\ starting|balboa\ credit\ benefits\ on\ starting|balboa\ credit\ benefit\ upon\ joining\ us|balboa\ credit\ benefits\ upon\ joining\ us|balboa\ credit\ benefit\ upon\ employment|balboa\ credit\ benefits\ upon\ employment|balboa\ credit\ benefit\ on\ employment|balboa\ credit\ benefits\ on\ employment|balboa\ credit\ benefit\ from\ hire|balboa\ credit\ benefits\ from\ hire|balboa\ credit\ benefit\ upon\ onboarding|balboa\ credit\ benefits\ upon\ onboarding|balboa\ credit\ benefit\ after\ onboarding|balboa\ credit\ benefits\ after\ onboarding|balboa\ credit\ benefit\ upon\ acceptance|balboa\ credit\ benefits\ upon\ acceptance|balboa\ credit\ benefit\ on\ acceptance|balboa\ credit\ benefits\ on\ acceptance|a\ balboa\ credit\ benefit\ upon\ hire|the\ balboa\ credit\ benefit\ upon\ hire|balboa\-credit\-benefit\ upon\ hire|balboa\-credit\-benefits\ upon\ hire|balboa\ credit\ benefit\ effective\ immediately|balboa\ credit\ benefits\ effective\ immediately|balboa\ credit\ benefit\ effective\ on\ hire|balboa\ credit\ benefits\ effective\ on\ hire|balboa\ credit\ benefit\ effective\ upon\ hire|balboa\ credit\ benefits\ effective\ upon\ hire|balboa\ credit\ benefit\ starting\ immediately|balboa\ credit\ benefits\ starting\ immediately|balboa\ credit\ benefit\ available\ immediately|balboa\ credit\ benefits\ available\ immediately|balboa\ credit\ benefit\ from\ the\ start|balboa\ credit\ benefits\ from\ the\ start|balboa\ credit\ benefit\ right\ away|balboa\ credit\ benefits\ right\ away|balboa\ credit\ benefit\ on\ day\ one|balboa\ credit\ benefits\ on\ day\ one|balboa\ credit\ benefit\ from\ your\ first\ day|balboa\ credit\ benefits\ from\ your\ first\ day|balboa\ credit\ benefit\ on\ your\ first\ day|balboa\ credit\ benefits\ on\ your\ first\ day|balboa\ credit\ benefit\ from\ your\ start\ date|balboa\ credit\ benefits\ from\ your\ start\ date|balboa\ credit\ benefit\ on\ your\ start\ date|balboa\ credit\ benefits\ on\ your\ start\ date|balboa\ credit\ benefit\ upon\ your\ start\ date|balboa\ credit\ benefits\ upon\ your\ start\ date|balboa\ credit\ benefit\ effective\ day\ one|balboa\ credit\ benefits\ effective\ day\ one|balboa\ credit\ benefit\ starting\ day\ 1|balboa\ credit\ benefits\ starting\ day\ 1|balboa\ credit\ benefit\ from\ the\ first\ day|balboa\ credit\ benefits\ from\ the\ first\ day|a\ balboa\ credit\ benefit\ effective\ immediately|the\ balboa\ credit\ benefit\ effective\ immediately|balboa\-credit\-benefit\ effective\ immediately|balboa\-credit\-benefits\ effective\ immediately|balboa\ credit\ benefit\ on\ request|balboa\ credit\ benefits\ on\ request|balboa\ credit\ benefit\ upon\ request|balboa\ credit\ benefits\ upon\ request|balboa\ credit\ benefit\ by\ request|balboa\ credit\ benefits\ by\ request|balboa\ credit\ benefit\ available\ on\ request|balboa\ credit\ benefits\ available\ on\ request|balboa\ credit\ benefit\ available\ upon\ request|balboa\ credit\ benefits\ available\ upon\ request|balboa\ credit\ benefit\ on\ demand|balboa\ credit\ benefits\ on\ demand|balboa\ credit\ benefit\ upon\ demand|balboa\ credit\ benefits\ upon\ demand|balboa\ credit\ benefit\ by\ demand|balboa\ credit\ benefits\ by\ demand|balboa\ credit\ benefit\ available\ on\ demand|balboa\ credit\ benefits\ available\ on\ demand|balboa\ credit\ benefit\ when\ requested|balboa\ credit\ benefits\ when\ requested|balboa\ credit\ benefit\ if\ requested|balboa\ credit\ benefits\ if\ requested|balboa\ credit\ benefit\ as\ requested|balboa\ credit\ benefits\ as\ requested|balboa\ credit\ benefit\ on\ application|balboa\ credit\ benefits\ on\ application|balboa\ credit\ benefit\ upon\ application|balboa\ credit\ benefits\ upon\ application|balboa\ credit\ benefit\ by\ application|balboa\ credit\ benefits\ by\ application|balboa\ credit\ benefit\ when\ you\ apply|balboa\ credit\ benefits\ when\ you\ apply|a\ balboa\ credit\ benefit\ on\ request|the\ balboa\ credit\ benefit\ on\ request|balboa\-credit\-benefit\ on\ request|balboa\-credit\-benefits\ on\ request|balboa\ credit\ benefit\ tax\-free|balboa\ credit\ benefits\ tax\-free|balboa\ credit\ benefit\ tax\ free|balboa\ credit\ benefits\ tax\ free|balboa\ credit\ benefit\ pre\-tax|balboa\ credit\ benefits\ pre\-tax|balboa\ credit\ benefit\ post\-tax|balboa\ credit\ benefits\ post\-tax|balboa\ credit\ benefit\ after\ tax|balboa\ credit\ benefits\ after\ tax|balboa\ credit\ benefit\ before\ tax|balboa\ credit\ benefits\ before\ tax|balboa\ credit\ benefit\ tax\ exempt|balboa\ credit\ benefits\ tax\ exempt|balboa\ credit\ benefit\ tax\-exempt|balboa\ credit\ benefits\ tax\-exempt|balboa\ credit\ benefit\ grossed\ up|balboa\ credit\ benefits\ grossed\ up|balboa\ credit\ benefit\ net\ of\ tax|balboa\ credit\ benefits\ net\ of\ tax|balboa\ credit\ benefit\ tax\ advantaged|balboa\ credit\ benefits\ tax\ advantaged|balboa\ credit\ benefit\ tax\-advantaged|balboa\ credit\ benefits\ tax\-advantaged|balboa\ credit\ benefit\ with\ tax\ relief|balboa\ credit\ benefits\ with\ tax\ relief|balboa\ credit\ benefit\ including\ tax\ relief|balboa\ credit\ benefits\ including\ tax\ relief|balboa\ credit\ benefit\ tax\ deductible|balboa\ credit\ benefits\ tax\ deductible|balboa\ credit\ benefit\ tax\-deductible|balboa\ credit\ benefits\ tax\-deductible|a\ balboa\ credit\ benefit\ tax\-free|the\ balboa\ credit\ benefit\ tax\-free|balboa\-credit\-benefit\ tax\-free|balboa\-credit\-benefits\ tax\-free|balboa\ credit\ benefit\ paid\ in\ cash|balboa\ credit\ benefits\ paid\ in\ cash|balboa\ credit\ benefit\ paid\ by\ card|balboa\ credit\ benefits\ paid\ by\ card|balboa\ credit\ benefit\ paid\ via\ payroll|balboa\ credit\ benefits\ paid\ via\ payroll|balboa\ credit\ benefit\ in\ cash|balboa\ credit\ benefits\ in\ cash|balboa\ credit\ benefit\ by\ cheque|balboa\ credit\ benefits\ by\ cheque|balboa\ credit\ benefit\ by\ check|balboa\ credit\ benefits\ by\ check|balboa\ credit\ benefit\ via\ bank\ transfer|balboa\ credit\ benefits\ via\ bank\ transfer|balboa\ credit\ benefit\ by\ bank\ transfer|balboa\ credit\ benefits\ by\ bank\ transfer|balboa\ credit\ benefit\ direct\ deposit|balboa\ credit\ benefits\ direct\ deposit|balboa\ credit\ benefit\ in\ advance|balboa\ credit\ benefits\ in\ advance|balboa\ credit\ benefit\ in\ arrears|balboa\ credit\ benefits\ in\ arrears|balboa\ credit\ benefit\ upfront|balboa\ credit\ benefits\ upfront|balboa\ credit\ benefit\ on\ payday|balboa\ credit\ benefits\ on\ payday|balboa\ credit\ benefit\ paid\ monthly|balboa\ credit\ benefits\ paid\ monthly|balboa\ credit\ benefit\ paid\ weekly|balboa\ credit\ benefits\ paid\ weekly|balboa\ credit\ benefit\ paid\ annually|balboa\ credit\ benefits\ paid\ annually|a\ balboa\ credit\ benefit\ paid\ in\ cash|the\ balboa\ credit\ benefit\ paid\ in\ cash|balboa\-credit\-benefit\ paid\ in\ cash|balboa\-credit\-benefits\ paid\ in\ cash|balboa\ credit\ benefit\ subject\ to\ approval|balboa\ credit\ benefits\ subject\ to\ approval|balboa\ credit\ benefit\ upon\ approval|balboa\ credit\ benefits\ upon\ approval|balboa\ credit\ benefit\ after\ approval|balboa\ credit\ benefits\ after\ approval|balboa\ credit\ benefit\ with\ manager\ approval|balboa\ credit\ benefits\ with\ manager\ approval|balboa\ credit\ benefit\ subject\ to\ eligibility|balboa\ credit\ benefits\ subject\ to\ eligibility|balboa\ credit\ benefit\ if\ eligible|balboa\ credit\ benefits\ if\ eligible|balboa\ credit\ benefit\ when\ eligible|balboa\ credit\ benefits\ when\ eligible|balboa\ credit\ benefit\ for\ eligible\ employees|balboa\ credit\ benefits\ for\ eligible\ employees|balboa\ credit\ benefit\ for\ eligible\ staff|balboa\ credit\ benefits\ for\ eligible\ staff|balboa\ credit\ benefit\ while\ supplies\ last|balboa\ credit\ benefits\ while\ supplies\ last|balboa\ credit\ benefit\ limited\ availability|balboa\ credit\ benefits\ limited\ availability|balboa\ credit\ benefit\ first\ come\ first\ served|balboa\ credit\ benefits\ first\ come\ first\ served|balboa\ credit\ benefit\ subject\ to\ change|balboa\ credit\ benefits\ subject\ to\ change|balboa\ credit\ benefit\ may\ change|balboa\ credit\ benefits\ may\ change|balboa\ credit\ benefit\ at\ company\ discretion|balboa\ credit\ benefits\ at\ company\ discretion|balboa\ credit\ benefit\ with\ approval|balboa\ credit\ benefits\ with\ approval|a\ balboa\ credit\ benefit\ subject\ to\ approval|the\ balboa\ credit\ benefit\ subject\ to\ approval|balboa\-credit\-benefit\ subject\ to\ approval|balboa\-credit\-benefits\ subject\ to\ approval|balboa\ credit\ benefit\ via\ payroll|balboa\ credit\ benefits\ via\ payroll|balboa\ credit\ benefit\ through\ payroll|balboa\ credit\ benefits\ through\ payroll|balboa\ credit\ benefit\ enrollment|balboa\ credit\ benefits\ enrollment|balboa\ credit\ benefit\ enrolment|balboa\ credit\ benefits\ enrolment|balboa\ credit\ benefit\ for\ households|balboa\ credit\ benefits\ for\ households|balboa\ credit\ benefit\ \(hybrid\)|balboa\ credit\ benefits\ \(hybrid\)|balboa\ credit\ benefits\ \(remote\)|balboa\ credit\ benefit\ \(onsite\)|balboa\ credit\ benefits\ \(onsite\)|balboa\ credit\ benefit\ payroll\ deduction|balboa\ credit\ benefits\ payroll\ deduction|competitive\ balboa\ credit\ benefit|competitive\ balboa\ credit\ benefits|a\ competitive\ balboa\ credit\ benefit|the\ competitive\ balboa\ credit\ benefit|balboa\-credit\-benefit\ via\ payroll|balboa\-credit\-benefits\ via\ payroll|balboa\-credit\-benefit\ enrollment|balboa\-credit\-benefits\ enrollment|competitive\ balboa\-credit\-benefit|competitive\ balboa\-credit\-benefits)[.!)]?$/.test(x));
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
